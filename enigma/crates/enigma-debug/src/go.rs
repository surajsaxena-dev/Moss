//! Delve (`dlv dap`), the debugger of Go. `dapadapter.rs` talks to it with the Debug Adapter Protocol.
//!
//! - Delve listens only on 127.0.0.1, on a port that it picks itself. Moss reads the port from
//!   the first line of Delve, checks the host, and connects at once.
//! - Delve builds the program with the go command of this computer. Enigma turns off toolchain
//!   downloads (GOTOOLCHAIN=local) and module downloads (GOPROXY=off).
//! - Delve runs in its own process group. A stop ends the whole group.

use crate::dapadapter::DapAdapter;
use crate::proc::{self, Exit};
use crate::types::*;
use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tokio::sync::{oneshot, watch};

/// The process of Delve.
#[derive(Default)]
pub(crate) struct Delve {
    pub(crate) pid: u32,
    pub(crate) exit: Option<watch::Receiver<Option<Exit>>>,
    stderr_tail: String,
    readers: Vec<tokio::task::JoinHandle<()>>,
    port_tx: Option<oneshot::Sender<Result<u16>>>,
    head: String,
    port_found: bool,
}

/// "DAP server listening at: 127.0.0.1:41234" in the first output of Delve: the host, the port,
/// and the text before and after the line.
fn parse_listen(head: &str) -> Option<(String, u16, String)> {
    let key = "DAP server listening at: ";
    let at = head.find(key)?;
    let rest = &head[at + key.len()..];
    let end = rest.find('\n')?;
    let line = rest[..end].trim_end_matches('\r');
    let (host, port) = line.rsplit_once(':')?;
    let port: u16 = port.trim().parse().ok()?;
    let before = &head[..at];
    let after = &rest[end + 1..];
    Some((host.to_owned(), port, format!("{before}{after}")))
}

/// What Delve starts. It builds the program before it answers.
pub(crate) fn launch_arguments(launch: &Launch) -> Value {
    json!({
        "mode": "debug",
        "program": launch.program,
        "args": launch.args,
        "cwd": launch.cwd,
        "env": launch.env,
        "stopOnEntry": launch.stop_on_entry,
    })
}

impl DapAdapter {
    /// Start Delve and read its port.
    pub(crate) async fn spawn_delve(self: &Arc<Self>, launch: &Launch, limit: Duration) -> Result<u16> {
        let dlv = launch
            .tools
            .dlv
            .clone()
            .filter(|d| d.is_absolute())
            .ok_or_else(|| EngineError::unavailable("Moss found no Delve (dlv) on this computer."))?;
        if !launch.cwd.is_absolute() || !Path::new(&launch.program).is_absolute() {
            return Err(EngineError::invalid("A Go program needs the absolute path of a package folder."));
        }
        let mut env = launch.env.clone();
        env.insert("GOTOOLCHAIN".into(), "local".into());
        env.insert("GOPROXY".into(), "off".into());
        let args = vec!["dap".to_owned(), "--listen=127.0.0.1:0".to_owned()];
        let cmd = proc::command(&dlv, &args, &launch.cwd, &env);
        let mut sp = proc::spawn(cmd, true).map_err(|e| EngineError::unavailable(format!("Delve did not start: {e}")))?;
        let (tx, rx) = oneshot::channel();
        {
            let delve = &mut self.st().delve;
            delve.pid = sp.pid;
            delve.exit = Some(sp.exit.clone());
            delve.port_tx = Some(tx);
        }
        if let Some(err) = sp.stderr.take() {
            let me = self.clone();
            let h = proc::read_text(err, move |t| {
                {
                    let tail = &mut me.st().delve.stderr_tail;
                    tail.push_str(&t);
                    let len = tail.len();
                    if len > 2_000 {
                        let cut = (len - 2_000..len).find(|i| tail.is_char_boundary(*i)).unwrap_or(len);
                        tail.drain(..cut);
                    }
                }
                me.output(Stream::Stderr, t);
            });
            self.st().delve.readers.push(h);
        }
        if let Some(out) = sp.stdout.take() {
            let me = self.clone();
            let h = proc::read_text(out, move |t| me.on_stdout(t));
            self.st().delve.readers.push(h);
        }
        let me = self.clone();
        let mut exit_rx = sp.exit.clone();
        tokio::spawn(async move {
            proc::wait_exit(&mut exit_rx, Duration::from_secs(60 * 60 * 24 * 365)).await;
            let exit = (*exit_rx.borrow()).unwrap_or(Exit { code: None, signal: None });
            me.on_exit(exit).await;
        });
        match tokio::time::timeout(limit, rx).await {
            Err(_) => Err(EngineError::timeout("Delve did not start in time.")),
            Ok(Err(_)) => Err(EngineError::unavailable("Delve stopped before it was ready.")),
            Ok(Ok(r)) => r,
        }
    }

    fn on_stdout(&self, text: String) {
        let mut found: Option<Result<u16>> = None;
        let mut show = String::new();
        {
            let delve = &mut self.st().delve;
            if delve.port_found {
                // The program writes to the output of Delve.
                show = text;
            } else {
                delve.head.push_str(&text);
                match parse_listen(&delve.head) {
                    None => {
                        if delve.head.len() > 64_000 {
                            found = Some(Err(EngineError::unavailable("Delve did not tell its port.")));
                            delve.port_found = true;
                        }
                    }
                    Some((host, port, rest)) => {
                        delve.port_found = true;
                        delve.head.clear();
                        if host != "127.0.0.1" {
                            found = Some(Err(EngineError::denied("Delve listens on an address other than 127.0.0.1.")));
                        } else {
                            if !rest.trim().is_empty() {
                                show = rest;
                            }
                            found = Some(Ok(port));
                        }
                    }
                }
            }
        }
        if let Some(r) = found
            && let Some(tx) = self.st().delve.port_tx.take() {
                let _ = tx.send(r);
            }
        if !show.is_empty() {
            self.output(Stream::Stdout, show);
        }
    }

    async fn on_exit(self: &Arc<Self>, exit: Exit) {
        let (readers, tx) = {
            let delve = &mut self.st().delve;
            (std::mem::take(&mut delve.readers), delve.port_tx.take())
        };
        if let Some(tx) = tx {
            let tail = self.st().delve.stderr_tail.trim().to_owned();
            let lines: Vec<&str> = tail.lines().collect();
            let tail: String = lines[lines.len().saturating_sub(3)..].join(" ").chars().take(300).collect();
            let _ = tx.send(Err(EngineError::unavailable(format!("Delve stopped before it was ready.{}", if tail.is_empty() { String::new() } else { format!(" {tail}") }))));
        }
        proc::join_all(readers, Duration::from_secs(1)).await;
        let (skip, code) = {
            let st = self.st();
            (self.done.load(Ordering::SeqCst) || st.starting || st.stopping, st.exit_code)
        };
        if skip {
            return;
        }
        let message = if code.is_none() { Some(format!("Delve stopped (exit code {}).", exit.code.map_or("none".to_owned(), |c| c.to_string()))) } else { None };
        self.close("Delve stopped.");
        self.finish(code, message);
        self.kill_delve();
    }

    pub(crate) fn kill_delve(&self) {
        let pid = self.st().delve.pid;
        if pid != 0 {
            proc::kill_group(pid, libc::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_listen_line() {
        let (h, p, rest) = parse_listen("DAP server listening at: 127.0.0.1:41234\r\nhello\n").unwrap();
        assert_eq!((h.as_str(), p, rest.as_str()), ("127.0.0.1", 41234, "hello\n"));
        let (h, _, _) = parse_listen("warn\nDAP server listening at: [::1]:5000\n").unwrap();
        assert_eq!(h, "[::1]");
        assert!(parse_listen("DAP server listening at: 127.0.0.1:41").is_none());
        assert!(parse_listen("nothing").is_none());
    }
}
