//! The process of Claude Code and its control protocol, as the Claude Agent SDK speaks it:
//!
//! - The program runs with `--input-format stream-json --output-format stream-json`: one JSON
//!   message on each line, in both directions.
//! - The host sends `user` messages and `control_request`s (`initialize`, `interrupt`,
//!   `set_model`). The program answers each one with a `control_response`.
//! - The program sends its own `control_request`s to the host: `can_use_tool` (a permission
//!   question), `hook_callback` (a hook that the host registered at `initialize`) and
//!   `mcp_message` (a JSON-RPC message for an MCP server that the host runs in process). The host
//!   answers each one with a `control_response`; a `control_cancel_request` stops the work on one.
//! - Everything else (`system`, `stream_event`, `assistant`, `user`, `rate_limit_event`,
//!   `result`) goes to the turn.

use crate::util::{Cancel, signal_group};
use enigma_core::{BoxFuture, EngineError, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{mpsc, oneshot, watch};

/// A line longer than this stops the program: Moss never keeps an unbounded buffer.
const MAX_LINE: usize = 32 * 1024 * 1024;
const STDERR_TAIL: usize = 4096;

/// The answer to one control request of the program: a value, or no answer at all (None).
pub type ControlResult = std::result::Result<Option<Value>, String>;
pub type ControlHandler = Arc<dyn Fn(Value, Cancel) -> BoxFuture<ControlResult> + Send + Sync>;

pub struct ProcOptions {
    pub path: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    pub cwd: PathBuf,
}

type Pending = Mutex<HashMap<String, oneshot::Sender<std::result::Result<Value, String>>>>;

pub struct Proc {
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Arc<Pending>,
    pid: u32,
    stderr: Arc<Mutex<String>>,
    exited: watch::Receiver<Option<Option<i32>>>,
    counter: AtomicU64,
    stopped: AtomicU32,
    _tracked: crate::util::Tracked,
}

/// The answer to a control request that is on its way.
pub struct Waiting {
    id: String,
    rx: oneshot::Receiver<std::result::Result<Value, String>>,
    pending: Arc<Pending>,
}

impl Waiting {
    pub async fn answer(self, wait: Duration) -> std::result::Result<Value, String> {
        match tokio::time::timeout(wait, self.rx).await {
            Ok(Ok(out)) => out,
            Ok(Err(_)) => Err("Claude Code stopped before it answered.".to_owned()),
            Err(_) => {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&self.id);
                Err("Claude Code did not answer in time.".to_owned())
            }
        }
    }
}

pub struct Spawned {
    pub proc: Arc<Proc>,
    /// The messages of the program that are no control message.
    pub messages: mpsc::UnboundedReceiver<Value>,
}

impl Proc {
    pub fn spawn(o: ProcOptions, handler: ControlHandler) -> Result<Spawned> {
        let mut cmd = Command::new(&o.path);
        cmd.args(&o.args)
            .env_clear()
            .envs(o.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .current_dir(&o.cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        let mut child = cmd
            .spawn()
            .map_err(|e| EngineError::unavailable(format!("The program did not start: {e}")))?;
        let pid = child.id().unwrap_or(0);
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| EngineError::internal("The program has no output."))?;
        let stderr_pipe = child.stderr.take();
        let (exit_tx, exited) = watch::channel(None);
        tokio::spawn(async move {
            let code = match child.wait().await {
                Ok(status) => Some(status.code().unwrap_or(-1)),
                Err(_) => Some(-1),
            };
            exit_tx.send_replace(Some(code));
        });
        let stderr = Arc::new(Mutex::new(String::new()));
        if let Some(mut pipe) = stderr_pipe {
            let tail = stderr.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                while let Ok(n) = pipe.read(&mut buf).await {
                    if n == 0 {
                        break;
                    }
                    let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                    let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
                    t.push_str(&text);
                    let over = t.len().saturating_sub(STDERR_TAIL);
                    if over > 0 {
                        let cut = (over..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(t.len());
                        t.drain(..cut);
                    }
                }
            });
        }
        let proc = Arc::new(Proc {
            stdin: tokio::sync::Mutex::new(stdin),
            pending: Arc::new(Mutex::new(HashMap::new())),
            pid,
            stderr,
            exited,
            counter: AtomicU64::new(0),
            stopped: AtomicU32::new(0),
            _tracked: crate::util::track(pid),
        });
        let (tx, messages) = mpsc::unbounded_channel();
        let reader = proc.clone();
        tokio::spawn(async move { reader.read(stdout, handler, tx).await });
        Ok(Spawned { proc, messages })
    }

    pub fn pid(&self) -> u32 {
        self.pid
    }

    /// The end of what the program wrote to stderr, for an error message.
    pub fn stderr_tail(&self) -> String {
        self.stderr.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Wait for the end of the program: its exit code (-1 for a signal).
    pub async fn exit(&self) -> i32 {
        let mut rx = self.exited.clone();
        match rx.wait_for(Option::is_some).await {
            Ok(v) => v.flatten().unwrap_or(-1),
            Err(_) => -1,
        }
    }

    pub fn has_exited(&self) -> bool {
        self.exited.borrow().is_some()
    }

    async fn read(self: Arc<Self>, stdout: tokio::process::ChildStdout, handler: ControlHandler, tx: mpsc::UnboundedSender<Value>) {
        let mut reader = BufReader::new(stdout);
        let cancels: Arc<Mutex<HashMap<String, Cancel>>> = Arc::new(Mutex::new(HashMap::new()));
        let mut line: Vec<u8> = Vec::new();
        loop {
            line.clear();
            let n = match (&mut reader).take(MAX_LINE as u64 + 1).read_until(b'\n', &mut line).await {
                Ok(n) => n,
                Err(_) => break,
            };
            if n == 0 {
                break;
            }
            if line.len() > MAX_LINE && line.last() != Some(&b'\n') {
                tracing::warn!("a line of Claude Code is too long; Moss stops it");
                self.kill();
                break;
            }
            let Ok(msg) = serde_json::from_slice::<Value>(line.trim_ascii()) else { continue };
            match msg.get("type").and_then(Value::as_str) {
                Some("control_response") => {
                    let response = &msg["response"];
                    let id = response["request_id"].as_str().unwrap_or("").to_owned();
                    let waiting = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                    if let Some(tx) = waiting {
                        let out = if response["subtype"] == "success" {
                            Ok(response["response"].clone())
                        } else {
                            Err(response["error"].as_str().unwrap_or("The program refused the request.").to_owned())
                        };
                        let _ = tx.send(out);
                    }
                }
                Some("control_request") => {
                    let id = msg["request_id"].as_str().unwrap_or("").to_owned();
                    let request = msg["request"].clone();
                    let cancel = Cancel::new();
                    {
                        let mut map = cancels.lock().unwrap_or_else(|e| e.into_inner());
                        if map.contains_key(&id) {
                            // The same request twice: the first one answers.
                            continue;
                        }
                        map.insert(id.clone(), cancel.clone());
                    }
                    let me = self.clone();
                    let handler = handler.clone();
                    let cancels = cancels.clone();
                    tokio::spawn(async move {
                        let out = handler(request, cancel).await;
                        cancels.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                        let response = match out {
                            Ok(Some(v)) => json!({ "subtype": "success", "request_id": id, "response": v }),
                            Ok(None) => return,
                            Err(error) => json!({ "subtype": "error", "request_id": id, "error": error }),
                        };
                        let _ = me.send(&json!({ "type": "control_response", "response": response })).await;
                    });
                }
                Some("control_cancel_request") => {
                    let id = msg["request_id"].as_str().unwrap_or("");
                    if let Some(c) = cancels.lock().unwrap_or_else(|e| e.into_inner()).get(id) {
                        c.cancel();
                    }
                }
                Some("keep_alive" | "transcript_mirror") => {}
                _ => {
                    if tx.send(msg).is_err() {
                        break;
                    }
                }
            }
        }
        // The program is gone: nothing answers the requests that wait.
        for (_, w) in self.pending.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            let _ = w.send(Err("Claude Code stopped before it answered.".to_owned()));
        }
        for (_, c) in cancels.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            c.cancel();
        }
    }

    /// Write one message (a line) to the program.
    pub async fn send(&self, message: &Value) -> Result<()> {
        let mut text = serde_json::to_string(message).map_err(|e| EngineError::internal(e.to_string()))?;
        text.push('\n');
        let mut guard = self.stdin.lock().await;
        let Some(stdin) = guard.as_mut() else {
            return Err(EngineError::unavailable("Claude Code does not take input any more."));
        };
        stdin
            .write_all(text.as_bytes())
            .await
            .map_err(|_| EngineError::unavailable("Claude Code stopped before it took the message."))?;
        stdin.flush().await.map_err(|_| EngineError::unavailable("Claude Code stopped before it took the message."))
    }

    /// Write a control request, and give back what waits for its answer. The request is on its way
    /// when this returns: a message that is written after it comes after it (the SDK writes
    /// `initialize` before the first message of the user, and so does Moss).
    pub async fn start_request(&self, request: Value) -> std::result::Result<Waiting, String> {
        let id = format!("req_{}_{}", self.counter.fetch_add(1, Ordering::Relaxed) + 1, crate::util::new_id("x", 6));
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
        if let Err(e) = self.send(&json!({ "type": "control_request", "request_id": id, "request": request })).await {
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(e.message);
        }
        Ok(Waiting { id, rx, pending: self.pending.clone() })
    }

    /// A control request to the program, and its answer (`response.response`).
    pub async fn request(&self, request: Value, wait: Duration) -> std::result::Result<Value, String> {
        self.start_request(request).await?.answer(wait).await
    }

    /// Close the input: Claude Code ends when its work is done.
    pub async fn end_input(&self) {
        let mut guard = self.stdin.lock().await;
        if let Some(mut s) = guard.take() {
            let _ = s.shutdown().await;
        }
    }

    /// Stop the program and everything that it started: SIGTERM, then SIGKILL after 3 seconds.
    pub fn kill(&self) {
        if self.stopped.fetch_add(1, Ordering::SeqCst) > 0 || self.has_exited() {
            return;
        }
        signal_group(self.pid, libc::SIGTERM);
        let pid = self.pid;
        let mut exited = self.exited.clone();
        tokio::spawn(async move {
            let done = tokio::time::timeout(Duration::from_secs(3), exited.wait_for(Option::is_some)).await;
            if done.is_err() {
                signal_group(pid, libc::SIGKILL);
            }
        });
    }
}

impl Drop for Proc {
    fn drop(&mut self) {
        if !self.has_exited() {
            signal_group(self.pid, libc::SIGKILL);
        }
    }
}
