//! A small client of the Chrome DevTools Protocol over a pipe.
//!
//! Moss starts the Chrome that is on the computer with `--remote-debugging-pipe`. Chrome then
//! reads commands from file descriptor 3 and writes answers and events to file descriptor 4.
//! Each message is one JSON text that ends with a NUL byte. No port opens.

use crate::util::signal_group;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::pipe;
use tokio::sync::{Notify, broadcast, oneshot};

/// The largest message of Chrome (a screenshot comes as base64 in one message).
const MAX_MESSAGE: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone)]
pub(super) struct Event {
    pub method: String,
    pub params: Value,
    pub session_id: Option<String>,
}

type Pending = (String, oneshot::Sender<Result<Value, String>>);

pub(super) struct Cdp {
    writer: tokio::sync::Mutex<pipe::Sender>,
    next: AtomicU64,
    pending: Mutex<HashMap<u64, Pending>>,
    events: broadcast::Sender<Event>,
    pid: u32,
    alive: AtomicBool,
    closed: AtomicBool,
    /// True when `close` has done its work. A second `close` waits for the first.
    closing: tokio::sync::Mutex<bool>,
    exited: Notify,
    profile: PathBuf,
}

/// A pipe with both ends above file descriptor 9 and close-on-exec: the child gets its ends
/// at 3 and 4 with `dup2`, and nothing else leaks into Chrome.
fn make_pipe() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0i32; 2];
    // SAFETY: `fds` has room for the two descriptors that pipe(2) writes.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    let high = |fd: i32| -> std::io::Result<OwnedFd> {
        // SAFETY: `fd` is open, and `F_DUPFD_CLOEXEC` makes a new descriptor from it.
        let n = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 10) };
        // SAFETY: the first descriptor is ours and not used again.
        unsafe { libc::close(fd) };
        if n < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: `n` is a new open descriptor that nothing else owns.
        Ok(unsafe { OwnedFd::from_raw_fd(n) })
    };
    let read = high(fds[0]);
    let write = high(fds[1]);
    Ok((read?, write?))
}

impl Cdp {
    /// Start Chrome in a process group of its own. The first answer on the pipe tells that it works.
    pub async fn launch(binary: &std::path::Path, flags: &[String], profile: PathBuf, env: &[(String, String)]) -> Result<Arc<Self>, String> {
        let fail = |what: &str, e: &dyn std::fmt::Display| format!("Chrome did not start: {what} ({e}).");
        let (in_r, in_w) = make_pipe().map_err(|e| fail("pipe", &e))?;
        let (out_r, out_w) = make_pipe().map_err(|e| fail("pipe", &e))?;
        let (child_in, child_out) = (in_r.as_raw_fd(), out_w.as_raw_fd());
        let mut cmd = tokio::process::Command::new(binary);
        cmd.arg("--remote-debugging-pipe")
            .args(flags.iter().filter(|f| !f.starts_with("--user-data-dir=") && *f != "--remote-debugging-pipe"))
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("about:blank")
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k, v)))
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .process_group(0)
            .kill_on_drop(false);
        // SAFETY: only dup2 runs between fork and exec, and it is safe there.
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(child_in, 3) < 0 || libc::dup2(child_out, 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut child = cmd.spawn().map_err(|e| fail("spawn", &e))?;
        drop(in_r);
        drop(out_w);
        let pid = child.id().unwrap_or(0);
        let kill = |profile: &PathBuf| {
            signal_group(pid, libc::SIGKILL);
            let _ = std::fs::remove_dir_all(profile);
        };
        let (writer, mut reader) = match (pipe::Sender::from_owned_fd(in_w), pipe::Receiver::from_owned_fd(out_r)) {
            (Ok(w), Ok(r)) => (w, r),
            _ => {
                kill(&profile);
                return Err("Chrome did not open the pipe.".to_owned());
            }
        };
        let (events, _) = broadcast::channel(4096);
        let cdp = Arc::new(Self {
            writer: tokio::sync::Mutex::new(writer),
            next: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            events,
            pid,
            alive: AtomicBool::new(true),
            closed: AtomicBool::new(false),
            closing: tokio::sync::Mutex::new(false),
            exited: Notify::new(),
            profile,
        });
        // The reader: one message each NUL byte.
        let me = cdp.clone();
        tokio::spawn(async move {
            let mut buf = vec![0u8; 64 * 1024];
            let mut text: Vec<u8> = Vec::new();
            loop {
                let n = match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                text.extend_from_slice(&buf[..n]);
                while let Some(end) = text.iter().position(|b| *b == 0) {
                    let message: Vec<u8> = text.drain(..=end).collect();
                    me.receive(&message[..message.len() - 1]);
                }
                if text.len() > MAX_MESSAGE {
                    break;
                }
            }
            me.stopped();
        });
        // The exit of Chrome.
        let me = cdp.clone();
        tokio::spawn(async move {
            let _ = child.wait().await;
            me.stopped();
        });
        if let Err(e) = cdp.send("Browser.getVersion", json!({}), None, Duration::from_secs(15)).await {
            cdp.closed.store(true, Ordering::SeqCst);
            kill(&cdp.profile);
            return Err(e);
        }
        Ok(cdp)
    }

    fn stopped(&self) {
        self.alive.store(false, Ordering::SeqCst);
        self.exited.notify_waiters();
        let pending: Vec<Pending> = self.pending.lock().unwrap_or_else(|e| e.into_inner()).drain().map(|(_, p)| p).collect();
        for (_, tx) in pending {
            let _ = tx.send(Err("Chrome stopped.".to_owned()));
        }
    }

    fn receive(&self, bytes: &[u8]) {
        let Ok(message) = serde_json::from_slice::<Value>(bytes) else { return };
        if let Some(id) = message.get("id").and_then(Value::as_u64) {
            let pending = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            let Some((method, tx)) = pending else { return };
            let answer = match message.get("error") {
                Some(err) => Err(format!("{method}: {}", err.get("message").and_then(Value::as_str).unwrap_or("failed"))),
                None => Ok(message.get("result").cloned().unwrap_or_else(|| json!({}))),
            };
            let _ = tx.send(answer);
        } else if let Some(method) = message.get("method").and_then(Value::as_str) {
            let _ = self.events.send(Event {
                method: method.to_owned(),
                params: message.get("params").cloned().unwrap_or_else(|| json!({})),
                session_id: message.get("sessionId").and_then(Value::as_str).map(str::to_owned),
            });
        }
    }

    /// True while Chrome runs and the pipe works.
    pub fn alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst) && !self.closed.load(Ordering::SeqCst)
    }

    pub fn events(&self) -> broadcast::Receiver<Event> {
        self.events.subscribe()
    }

    /// Send a command. With a session id, the command goes to that page.
    pub async fn send(&self, method: &str, params: Value, session: Option<&str>, timeout: Duration) -> Result<Value, String> {
        if !self.alive() {
            return Err("Chrome is closed.".to_owned());
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, (method.to_owned(), tx));
        let mut message = json!({ "id": id, "method": method, "params": params });
        if let (Some(s), Some(o)) = (session, message.as_object_mut()) {
            o.insert("sessionId".to_owned(), json!(s));
        }
        let mut bytes = serde_json::to_vec(&message).unwrap_or_default();
        bytes.push(0);
        let written = self.writer.lock().await.write_all(&bytes).await;
        if let Err(e) = written {
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(format!("Chrome did not take {method}: {e}"));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(answer)) => answer,
            Ok(Err(_)) => Err("Chrome stopped.".to_owned()),
            Err(_) => {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                Err(format!("{method} took more than {} ms.", timeout.as_millis()))
            }
        }
    }

    /// Stop Chrome, its helpers and its profile folder.
    pub async fn close(&self) {
        let mut done = self.closing.lock().await;
        if *done {
            return;
        }
        *done = true;
        self.closed.store(true, Ordering::SeqCst);
        let mut bytes = serde_json::to_vec(&json!({ "id": self.next.fetch_add(1, Ordering::SeqCst), "method": "Browser.close" })).unwrap_or_default();
        bytes.push(0);
        let _ = self.writer.lock().await.write_all(&bytes).await;
        let exited = async {
            while self.alive.load(Ordering::SeqCst) {
                let wait = self.exited.notified();
                if !self.alive.load(Ordering::SeqCst) {
                    break;
                }
                let _ = tokio::time::timeout(Duration::from_millis(200), wait).await;
            }
        };
        if tokio::time::timeout(Duration::from_secs(3), exited).await.is_err() {
            signal_group(self.pid, libc::SIGKILL);
        }
        // The helper processes of Chrome are in its group.
        signal_group(self.pid, libc::SIGKILL);
        // The processes are gone, but the disk may need a moment to let go of their files.
        for _ in 0..5 {
            let profile = self.profile.clone();
            if crate::util::blocking(move || super::remove_tree(&profile)).await.is_ok() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }
}
