//! The debug adapter of Python. It starts the debug helper of Moss (`assets/python_helper.py`)
//! as the main program, and the helper runs the program of the user in the same process.
//!
//! - The helper uses only the standard library. Moss installs nothing.
//! - The adapter and the helper talk through two pipes (fd 3 and fd 4), with one JSON object on
//!   each line. Nothing listens on the network.
//! - The output of the program comes on its own stdout and stderr. The input goes straight to
//!   its stdin.
//! - The program runs in its own process group. `stop` ends the whole group: SIGTERM, then
//!   SIGKILL after 2 s.
//! - The program can write to the pipe of the helper too, so the adapter checks the form of each
//!   message and limits its size.
//! - Paths and values are raw here. The manager changes the paths to repo paths and masks the
//!   values.

use crate::proc::{self, Exit};
use crate::types::*;
use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::unix::pipe;
use tokio::process::ChildStdin;
use tokio::sync::{Notify, oneshot};

const REQUEST_MS: u64 = 10_000;
const START_MS: u64 = 15_000;
const LINE_MAX: usize = 64 * 1024 * 1024;
const TEXT_MAX: usize = 2_000;

pub const HELPER: &str = include_str!("../assets/python_helper.py");
pub const SAMPLER: &str = include_str!("../assets/python_sampler.py");

/// Write a helper file into `dir` (mode 0600) when its content differs, and give its path.
/// A link or another kind of file at that path is replaced.
pub fn write_private_file(dir: &Path, name: &str, content: &str) -> Result<PathBuf> {
    let path = dir.join(name);
    if let Ok(meta) = std::fs::symlink_metadata(&path)
        && meta.is_file() && std::fs::read_to_string(&path).is_ok_and(|c| c == content) {
            if meta.permissions().mode() & 0o777 != 0o600 {
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))?;
            }
            return Ok(path);
        }
    std::fs::create_dir_all(dir)?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).ok();
    // A new file and a rename: a run that reads the file never sees half of it.
    let tail: [u8; 6] = enigma_core::store::random_bytes();
    let temp = dir.join(format!(".{name}.{}.tmp", crate::util::hex(&tail)));
    let write = || -> std::io::Result<()> {
        use std::io::Write;
        let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
        f.write_all(content.as_bytes())?;
        drop(f);
        std::fs::rename(&temp, &path)
    };
    if let Err(e) = write() {
        let _ = std::fs::remove_file(&temp);
        return Err(e.into());
    }
    Ok(path)
}

fn text(v: &Value, max: usize) -> String {
    match v {
        Value::String(s) => clip(s, max),
        Value::Null => String::new(),
        other => clip(&other.to_string(), max),
    }
}

fn int(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0),
        _ => 0,
    }
}

fn num_opt(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|f| f.is_finite())
}

fn file_or_none(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).filter(|s| Path::new(s).is_absolute()).map(|s| clip(s, 4096))
}

fn to_frame(v: &Value) -> StackFrame {
    StackFrame {
        id: int(v.get("id")),
        name: text(v.get("name").unwrap_or(&Value::Null), 400),
        file: file_or_none(v.get("file")),
        line: int(v.get("line")),
        column: int(v.get("column")),
        internal: v.get("internal").and_then(Value::as_bool) == Some(true),
    }
}

fn to_variable(v: &Value) -> Variable {
    Variable {
        name: text(v.get("name").unwrap_or(&Value::Null), TEXT_MAX),
        value: text(v.get("value").unwrap_or(&Value::Null), TEXT_MAX),
        kind: v.get("type").and_then(Value::as_str).map(|t| clip(t, 200)),
        reference: int(v.get("ref")),
    }
}

fn to_deadlock(v: Option<&Value>) -> Option<Deadlock> {
    let cycle: Vec<DeadlockLink> = v
        .and_then(Value::as_array)?
        .iter()
        .map(|l| DeadlockLink {
            thread_id: int(l.get("threadId")),
            thread: text(l.get("thread").unwrap_or(&Value::Null), 200),
            waits_for: text(l.get("waitsFor").unwrap_or(&Value::Null), 400),
            held_by: int(l.get("heldBy")),
            file: file_or_none(l.get("file")),
            line: int(l.get("line")),
        })
        .collect();
    (!cycle.is_empty()).then_some(Deadlock { cycle })
}

fn ended_error() -> EngineError {
    EngineError::unavailable("The program ended.")
}

fn error_code(code: &str) -> &'static str {
    match code {
        "E_INVALID" => "E_INVALID",
        "E_NOT_FOUND" => "E_NOT_FOUND",
        "E_CONFLICT" => "E_CONFLICT",
        _ => "E_UNAVAILABLE",
    }
}

/// The version of a Python program (major, minor). Moss asks each program once.
async fn python_version(python: &Path, env: &std::collections::BTreeMap<String, String>) -> Result<(u32, u32)> {
    static CACHE: OnceLock<Mutex<HashMap<PathBuf, (u32, u32)>>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Some(v) = cache.lock().unwrap_or_else(|e| e.into_inner()).get(python) {
        return Ok(*v);
    }
    let fail = || EngineError::unavailable("Moss could not run Python on this computer.");
    let mut cmd = tokio::process::Command::new(python);
    cmd.args(["-c", "import sys;print(sys.version_info[:2])"]).env_clear().envs(env).kill_on_drop(true);
    cmd.stdin(std::process::Stdio::null());
    let out = tokio::time::timeout(Duration::from_secs(10), cmd.output()).await.map_err(|_| fail())?.map_err(|_| fail())?;
    let s = String::from_utf8_lossy(&out.stdout);
    let nums: Vec<u32> = s.split(|c: char| !c.is_ascii_digit()).filter(|p| !p.is_empty()).filter_map(|p| p.parse().ok()).collect();
    if !out.status.success() || nums.len() < 2 {
        return Err(fail());
    }
    let v = (nums[0], nums[1]);
    cache.lock().unwrap_or_else(|e| e.into_inner()).insert(python.to_owned(), v);
    Ok(v)
}

/// Two pipes for the helper: fd 3 (helper to engine) and fd 4 (engine to helper).
struct HelperPipes {
    /// The engine reads here.
    from_helper: OwnedFd,
    /// The engine writes here.
    to_helper: OwnedFd,
    /// The ends for the child (both at a number of 10 or more, with close-on-exec).
    child_out: OwnedFd,
    child_in: OwnedFd,
}

fn cloexec(fd: RawFd) -> std::io::Result<()> {
    // SAFETY: fcntl on a descriptor that this function owns.
    unsafe {
        let flags = libc::fcntl(fd, libc::F_GETFD);
        if flags < 0 || libc::fcntl(fd, libc::F_SETFD, flags | libc::FD_CLOEXEC) < 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}

fn high(fd: OwnedFd) -> std::io::Result<OwnedFd> {
    // SAFETY: F_DUPFD_CLOEXEC gives a new descriptor, which `OwnedFd` then owns.
    unsafe {
        let n = libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 10);
        if n < 0 {
            return Err(std::io::Error::last_os_error());
        }
        Ok(OwnedFd::from_raw_fd(n))
    }
}

fn pipe_pair() -> std::io::Result<(OwnedFd, OwnedFd)> {
    let mut fds = [0 as RawFd; 2];
    // SAFETY: `fds` has room for two descriptors.
    if unsafe { libc::pipe(fds.as_mut_ptr()) } != 0 {
        return Err(std::io::Error::last_os_error());
    }
    cloexec(fds[0])?;
    cloexec(fds[1])?;
    // SAFETY: pipe(2) gave these two descriptors, and nobody else owns them.
    Ok(unsafe { (OwnedFd::from_raw_fd(fds[0]), OwnedFd::from_raw_fd(fds[1])) })
}

impl HelperPipes {
    fn new() -> std::io::Result<Self> {
        let (r1, w1) = pipe_pair()?;
        let (r2, w2) = pipe_pair()?;
        Ok(Self { from_helper: r1, to_helper: w2, child_out: high(w1)?, child_in: high(r2)? })
    }
}

struct State {
    events: Option<Arc<dyn AdapterEvents>>,
    stop_on_entry: bool,
    pid: u32,
    exit: Option<tokio::sync::watch::Receiver<Option<Exit>>>,
    stdin: Option<Arc<tokio::sync::Mutex<ChildStdin>>>,
    to_helper: Option<Arc<tokio::sync::Mutex<pipe::Sender>>>,
    readers: Vec<tokio::task::JoinHandle<()>>,
    exit_code: Option<i32>,
}

pub struct PythonAdapter {
    state: Mutex<State>,
    /// True when the program ended or stops: each method fails.
    gone: AtomicBool,
    ended_sent: AtomicBool,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>,
    ready: Notify,
}

impl PythonAdapter {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                events: None,
                stop_on_entry: false,
                pid: 0,
                exit: None,
                stdin: None,
                to_helper: None,
                readers: Vec::new(),
                exit_code: None,
            }),
            gone: AtomicBool::new(false),
            ended_sent: AtomicBool::new(false),
            next_id: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            ready: Notify::new(),
        })
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn pending(&self) -> MutexGuard<'_, HashMap<u64, oneshot::Sender<Result<Value>>>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub async fn start(self: &Arc<Self>, launch: &Launch, events: Arc<dyn AdapterEvents>) -> Result<Option<u32>> {
        if self.st().pid != 0 {
            return Err(EngineError::conflict("This adapter runs a program already."));
        }
        let python = launch
            .tools
            .python
            .clone()
            .ok_or_else(|| EngineError::unavailable("Moss found no Python on this computer."))?;
        let mut env = launch.env.clone();
        env.insert("PYTHONUNBUFFERED".to_owned(), "1".to_owned());
        // Python would stay in its interactive mode after the program.
        env.remove("PYTHONINSPECT");
        let (major, minor) = python_version(&python, &env).await?;
        if major < 3 || (major == 3 && minor < 9) {
            return Err(EngineError::unavailable(format!("Moss needs Python 3.9 or newer (found {major}.{minor}).")));
        }
        let helper = write_private_file(&launch.runtime_dir, "moss_debug.py", HELPER)?;
        let watch = launch.watch || launch.mode == Mode::Watch;
        let mut args: Vec<String> = Vec::new();
        // Python 3.11 and newer: the modules of the standard library keep their files.
        if major > 3 || minor >= 11 {
            args.extend(["-X".to_owned(), "frozen_modules=off".to_owned()]);
        }
        args.push("-u".to_owned());
        args.push(helper.to_string_lossy().into_owned());
        if watch {
            args.push("--watch".to_owned());
        }
        if launch.mode == Mode::Debug {
            args.push("--debug".to_owned());
        }
        args.push("--".to_owned());
        if launch.module {
            args.push("-m".to_owned());
        }
        args.push(launch.program.clone());
        args.extend(launch.args.iter().cloned());

        let pipes = HelperPipes::new().map_err(|e| EngineError::unavailable(format!("Python did not start: {e}")))?;
        let mut cmd = proc::command(&python, &args, &launch.cwd, &env);
        let out_fd = pipes.child_out.as_raw_fd();
        let in_fd = pipes.child_in.as_raw_fd();
        // SAFETY: the closure runs between fork and exec. It calls only dup2, which is safe there.
        unsafe {
            cmd.pre_exec(move || {
                if libc::dup2(out_fd, 3) < 0 || libc::dup2(in_fd, 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let mut sp = proc::spawn(cmd, true).map_err(|e| EngineError::unavailable(format!("Python did not start: {e}")))?;
        let HelperPipes { from_helper, to_helper, child_out, child_in } = pipes;
        // The child has its ends now: close them here, so the end of the helper shows as the end of the stream.
        drop(child_out);
        drop(child_in);
        let from_helper = pipe::Receiver::from_owned_fd(from_helper)
            .map_err(|e| EngineError::unavailable(format!("Python did not start: {e}")))?;
        let to_helper = pipe::Sender::from_owned_fd(to_helper)
            .map_err(|e| EngineError::unavailable(format!("Python did not start: {e}")))?;
        {
            let mut st = self.st();
            st.events = Some(events);
            st.stop_on_entry = launch.stop_on_entry;
            st.pid = sp.pid;
            st.exit = Some(sp.exit.clone());
            st.to_helper = Some(Arc::new(tokio::sync::Mutex::new(to_helper)));
            if let Some(stdin) = sp.stdin.take() {
                st.stdin = Some(Arc::new(tokio::sync::Mutex::new(stdin)));
            }
        }
        if let Some(out) = sp.stdout.take() {
            let me = self.clone();
            let h = proc::read_text(out, move |t| me.output(Stream::Stdout, t));
            self.st().readers.push(h);
        }
        if let Some(err) = sp.stderr.take() {
            let me = self.clone();
            let h = proc::read_text(err, move |t| me.output(Stream::Stderr, t));
            self.st().readers.push(h);
        }
        {
            let me = self.clone();
            let h = tokio::spawn(async move { me.read_messages(from_helper).await });
            self.st().readers.push(h);
        }
        let me = self.clone();
        let mut exit_rx = sp.exit.clone();
        tokio::spawn(async move {
            proc::wait_exit(&mut exit_rx, Duration::from_secs(60 * 60 * 24 * 365)).await;
            let exit = *exit_rx.borrow();
            me.on_exit(exit.unwrap_or(Exit { code: None, signal: None })).await;
        });

        let mut exit = sp.exit.clone();
        let outcome = tokio::select! {
            _ = self.ready.notified() => Ok(()),
            _ = proc::wait_exit(&mut exit, Duration::from_millis(START_MS)) => {
                let e = *exit.borrow();
                match e {
                    Some(e) => {
                        let how = match e {
                            Exit { signal: Some(s), .. } => proc::signal_name(s),
                            Exit { code: Some(c), .. } => format!("exit code {c}"),
                            _ => "unknown end".to_owned(),
                        };
                        Err(EngineError::unavailable(format!("The program ended before the debugger connected ({how}).")))
                    }
                    None => Err(EngineError::timeout("The Python debug helper did not start in time.")),
                }
            }
        };
        if let Err(e) = outcome {
            self.stop().await;
            return Err(e);
        }
        Ok(Some(sp.pid))
    }

    fn output(&self, stream: Stream, text: String) {
        if self.ended_sent.load(Ordering::SeqCst) || text.is_empty() {
            return;
        }
        let ev = self.st().events.clone();
        if let Some(ev) = ev {
            ev.output(stream, text);
        }
    }

    fn emit(&self, f: impl FnOnce(&dyn AdapterEvents)) {
        if self.ended_sent.load(Ordering::SeqCst) {
            return;
        }
        let ev = self.st().events.clone();
        if let Some(ev) = ev {
            f(ev.as_ref());
        }
    }

    /// Read the JSON lines of the helper.
    async fn read_messages(self: Arc<Self>, mut rx: pipe::Receiver) {
        let mut buf: Vec<u8> = Vec::new();
        let mut chunk = vec![0u8; 64 * 1024];
        let mut dropping = false;
        loop {
            let n = match rx.read(&mut chunk).await {
                Ok(0) | Err(_) => return,
                Ok(n) => n,
            };
            let mut start = 0;
            while let Some(i) = chunk[start..n].iter().position(|b| *b == b'\n') {
                let end = start + i;
                if !dropping {
                    buf.extend_from_slice(&chunk[start..end]);
                    if let Ok(line) = std::str::from_utf8(&buf) {
                        self.on_line(line);
                    }
                }
                buf.clear();
                dropping = false;
                start = end + 1;
            }
            if start < n && !dropping {
                buf.extend_from_slice(&chunk[start..n]);
                // A line larger than the limit is dropped.
                if buf.len() > LINE_MAX {
                    buf.clear();
                    dropping = true;
                }
            }
        }
    }

    fn on_line(&self, line: &str) {
        let Ok(message) = serde_json::from_str::<Value>(line) else { return };
        if !message.is_object() {
            return;
        }
        if let Some(id) = message.get("id").and_then(Value::as_u64) {
            let tx = self.pending().remove(&id);
            if let Some(tx) = tx {
                let r = if message.get("ok").and_then(Value::as_bool) == Some(true) {
                    Ok(message.get("result").cloned().unwrap_or(Value::Null))
                } else {
                    let code = message.get("code").and_then(Value::as_str).unwrap_or("");
                    let text = text(message.get("error").unwrap_or(&Value::Null), 500);
                    Err(EngineError::new(error_code(code), if text.is_empty() { "The debug helper failed.".to_owned() } else { text }))
                };
                let _ = tx.send(r);
            }
            return;
        }
        match message.get("event").and_then(Value::as_str) {
            Some("ready") => self.ready.notify_one(),
            Some("paused") => {
                let Some(reason) = message.get("reason").and_then(Value::as_str).and_then(PauseReason::parse) else { return };
                if reason == PauseReason::Deadlock {
                    return;
                }
                let t = message.get("text").and_then(Value::as_str).map(|t| clip(t, TEXT_MAX)).filter(|t| !t.is_empty());
                let thread_id = int(message.get("threadId"));
                self.emit(|ev| ev.paused(PausedEvent { reason, thread_id, all_threads: false, text: t, deadlock: None }));
            }
            Some("resumed") => {
                let id = int(message.get("threadId"));
                self.emit(|ev| ev.resumed(Some(id)));
            }
            Some("threads") => self.emit(|ev| ev.threads_changed()),
            Some("deadlock") => {
                if let Some(d) = to_deadlock(message.get("cycle")) {
                    self.emit(|ev| ev.deadlock(d));
                }
            }
            Some("exited") => {
                self.st().exit_code = Some(int(message.get("code")) as i32);
            }
            _ => {}
        }
    }

    async fn on_exit(self: &Arc<Self>, exit: Exit) {
        if self.gone.load(Ordering::SeqCst) && self.ended_sent.load(Ordering::SeqCst) {
            return;
        }
        self.gone.store(true, Ordering::SeqCst);
        let drained: Vec<_> = self.pending().drain().collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(ended_error()));
        }
        let readers = std::mem::take(&mut self.st().readers);
        // Output can still be in the pipes after the exit: wait for their end, at most 1 s.
        proc::join_all(readers, Duration::from_secs(1)).await;
        let code = exit.code.or(self.st().exit_code);
        self.finish(code, exit.signal_text());
    }

    /// Tell the manager that the program ended. This happens once.
    fn finish(&self, code: Option<i32>, message: Option<String>) {
        if self.ended_sent.swap(true, Ordering::SeqCst) {
            return;
        }
        let ev = self.st().events.clone();
        if let Some(ev) = ev {
            ev.ended(code, message);
        }
    }

    /// Send one command to the helper and wait for its answer.
    async fn request(&self, cmd: &str, args: Value, timeout_ms: u64) -> Result<Value> {
        let out = self.st().to_helper.clone();
        let Some(out) = out else { return Err(ended_error()) };
        if self.gone.load(Ordering::SeqCst) {
            return Err(ended_error());
        }
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending().insert(id, tx);
        let mut message = match args {
            Value::Object(m) => m,
            _ => serde_json::Map::new(),
        };
        message.insert("id".into(), json!(id));
        message.insert("cmd".into(), json!(cmd));
        let line = format!("{}\n", Value::Object(message));
        let wrote = {
            let mut w = out.lock().await;
            w.write_all(line.as_bytes()).await
        };
        if wrote.is_err() {
            self.pending().remove(&id);
            return Err(ended_error());
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(ended_error()),
            Err(_) => {
                self.pending().remove(&id);
                Err(EngineError::timeout(format!("The program did not answer \"{cmd}\" in time.")))
            }
        }
    }

    pub async fn set_breakpoints(&self, file: &str, breakpoints: &[SourceBreakpoint]) -> Result<Vec<BreakpointResult>> {
        let list: Vec<Value> = breakpoints
            .iter()
            .map(|b| {
                let mut v = json!({ "line": b.line });
                if let Some(c) = b.condition.as_deref().filter(|c| !c.is_empty()) {
                    v["condition"] = json!(c);
                }
                if let Some(m) = b.log_message.as_deref().filter(|c| !c.is_empty()) {
                    v["logMessage"] = json!(m);
                }
                v
            })
            .collect();
        let r = self.request("setBreakpoints", json!({ "file": file, "breakpoints": list }), REQUEST_MS).await?;
        Ok(r.as_array()
            .map(|a| {
                a.iter()
                    .map(|r| BreakpointResult {
                        line: int(r.get("line")).max(0) as u32,
                        verified: r.get("verified").and_then(Value::as_bool) == Some(true),
                        message: r.get("message").and_then(Value::as_str).map(|m| clip(m, 500)),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn set_pause_on_exceptions(&self, mode: ExceptionMode) -> Result<()> {
        self.request("setPauseOnExceptions", json!({ "mode": mode.as_str() }), REQUEST_MS).await.map(|_| ())
    }

    pub async fn configuration_done(&self) -> Result<()> {
        let stop = self.st().stop_on_entry;
        self.request("configurationDone", json!({ "stopOnEntry": stop }), REQUEST_MS).await.map(|_| ())
    }

    pub async fn threads(&self) -> Result<Vec<DebugThread>> {
        let r = self.request("threads", json!({}), REQUEST_MS).await?;
        Ok(r.as_array()
            .map(|a| {
                a.iter()
                    .map(|t| {
                        let state = t.get("state").and_then(Value::as_str).unwrap_or("running");
                        let state = if ["running", "paused", "waiting", "blocked", "ended"].contains(&state) { state } else { "running" };
                        DebugThread {
                            id: int(t.get("id")),
                            name: text(t.get("name").unwrap_or(&Value::Null), 200),
                            state: state.to_owned(),
                            detail: t.get("detail").and_then(Value::as_str).map(|d| clip(d, 500)),
                        }
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn stack(&self, thread_id: i64, levels: usize) -> Result<Vec<StackFrame>> {
        let r = self.request("stack", json!({ "threadId": thread_id, "levels": levels }), REQUEST_MS).await?;
        Ok(r.as_array().map(|a| a.iter().map(to_frame).collect()).unwrap_or_default())
    }

    pub async fn scopes(&self, frame_id: i64) -> Result<Vec<Scope>> {
        let r = self.request("scopes", json!({ "frameId": frame_id }), REQUEST_MS).await?;
        Ok(r.as_array()
            .map(|a| {
                a.iter()
                    .map(|s| Scope {
                        name: text(s.get("name").unwrap_or(&Value::Null), 100),
                        reference: int(s.get("ref")),
                        expensive: s.get("expensive").and_then(Value::as_bool) == Some(true),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn variables(&self, reference: i64, max: usize) -> Result<Vec<Variable>> {
        let r = self.request("variables", json!({ "ref": reference, "max": max }), REQUEST_MS).await?;
        Ok(r.as_array().map(|a| a.iter().map(to_variable).collect()).unwrap_or_default())
    }

    pub async fn evaluate(&self, frame_id: Option<i64>, expression: &str) -> Result<Variable> {
        let r = self.request("evaluate", json!({ "frameId": frame_id, "expression": expression }), REQUEST_MS).await?;
        Ok(to_variable(&r))
    }

    pub async fn cont(&self, thread_id: Option<i64>) -> Result<()> {
        self.go_on("continue", thread_id).await
    }

    pub async fn next(&self, thread_id: i64) -> Result<()> {
        self.go_on("next", Some(thread_id)).await
    }

    pub async fn step_in(&self, thread_id: i64) -> Result<()> {
        self.go_on("stepIn", Some(thread_id)).await
    }

    pub async fn step_out(&self, thread_id: i64) -> Result<()> {
        self.go_on("stepOut", Some(thread_id)).await
    }

    /// Let a thread go on. When the program ends before the answer comes, the command did its
    /// work: it does not fail.
    async fn go_on(&self, cmd: &str, thread_id: Option<i64>) -> Result<()> {
        if self.gone.load(Ordering::SeqCst) {
            return Err(ended_error());
        }
        match self.request(cmd, json!({ "threadId": thread_id }), REQUEST_MS).await {
            Ok(_) => Ok(()),
            Err(e) => {
                if self.gone.load(Ordering::SeqCst) { Ok(()) } else { Err(e) }
            }
        }
    }

    pub async fn pause(&self, thread_id: Option<i64>) -> Result<()> {
        self.request("pause", json!({ "threadId": thread_id }), REQUEST_MS).await.map(|_| ())
    }

    pub async fn input(&self, line: &str) -> Result<()> {
        if self.gone.load(Ordering::SeqCst) {
            return Err(ended_error());
        }
        let stdin = self.st().stdin.clone();
        let Some(stdin) = stdin else {
            return Err(EngineError::unavailable("The program does not read its input now."));
        };
        let data = if line.ends_with('\n') { line.to_owned() } else { format!("{line}\n") };
        let write = async {
            let mut w = stdin.lock().await;
            w.write_all(data.as_bytes()).await?;
            w.flush().await
        };
        match tokio::time::timeout(Duration::from_millis(REQUEST_MS), write).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(EngineError::unavailable("The program closed its input.")),
            Err(_) => Err(EngineError::timeout("The program did not take the input in time.")),
        }
    }

    pub async fn deadlocks(&self) -> Result<Vec<Deadlock>> {
        let r = self.request("deadlocks", json!({}), REQUEST_MS).await?;
        Ok(r.as_array().map(|a| a.iter().filter_map(|d| to_deadlock(d.get("cycle"))).collect()).unwrap_or_default())
    }

    pub async fn metrics(&self) -> Option<RuntimeMetrics> {
        if self.gone.load(Ordering::SeqCst) {
            return None;
        }
        let m = self.request("metrics", json!({}), 5_000).await.ok()?;
        Some(RuntimeMetrics {
            loop_delay_ms: None,
            loop_use: None,
            gc_share: num_opt(m.get("gcShare")),
            heap_mb: num_opt(m.get("heapMb")),
            rss_mb: num_opt(m.get("rssMb")),
            threads: num_opt(m.get("threads")),
            requests: None,
            cpu_ms: num_opt(m.get("cpuMs")),
        })
    }

    pub async fn stop(&self) {
        self.gone.store(true, Ordering::SeqCst);
        let (pid, exit) = {
            let st = self.st();
            (st.pid, st.exit.clone())
        };
        if let Some(mut exit) = exit {
            proc::terminate(pid, &mut exit, Duration::from_millis(2_000)).await;
        }
        let out = self.st().to_helper.take();
        drop(out);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn helper_is_python() {
        assert!(HELPER.contains("The debug helper of Moss") || HELPER.contains("debug helper"));
        assert!(SAMPLER.contains("sampler"));
    }

    #[test]
    fn writes_the_helper_privately() {
        let dir = tempfile::tempdir().unwrap();
        let p = write_private_file(dir.path(), "x.py", "print(1)\n").unwrap();
        assert_eq!(std::fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        // The same content is kept, other content replaces it.
        let again = write_private_file(dir.path(), "x.py", "print(1)\n").unwrap();
        assert_eq!(p, again);
        write_private_file(dir.path(), "x.py", "print(2)\n").unwrap();
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "print(2)\n");
    }
}
