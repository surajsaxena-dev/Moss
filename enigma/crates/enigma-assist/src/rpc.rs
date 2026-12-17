//! JSON-RPC over the stdio of a child process, one message per line. Codex (`codex app-server`)
//! speaks it, and leaves out the `"jsonrpc": "2.0"` field. The agents of the Agent Client
//! Protocol want the field: `spawn_jsonrpc` writes it.
//!
//! The child starts with no shell, a small environment and its own folder. A line longer than
//! `MAX_LINE` stops the child: Moss never keeps an unbounded buffer. A request of the child (an
//! approval) goes to `on_request`; a method that nobody answers gets the error -32601.

use crate::util::signal_group;
use enigma_core::{BoxFuture, EngineError, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{ChildStdin, Command};
use tokio::sync::{oneshot, watch};

const MAX_LINE: usize = 32 * 1024 * 1024;
const STDERR_TAIL: usize = 4096;

#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    pub data: Value,
}

impl RpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), data: Value::Null }
    }
}

pub type Notify = Arc<dyn Fn(String, Value) + Send + Sync>;
pub type Request = Arc<dyn Fn(String, Value) -> BoxFuture<std::result::Result<Value, RpcError>> + Send + Sync>;

type Pending = Mutex<HashMap<u64, oneshot::Sender<std::result::Result<Value, RpcError>>>>;

pub struct RpcChild {
    stdin: tokio::sync::Mutex<Option<ChildStdin>>,
    pending: Arc<Pending>,
    next: AtomicU64,
    stderr: Arc<Mutex<String>>,
    exited: watch::Receiver<Option<i32>>,
    pid: u32,
    /// Write `"jsonrpc": "2.0"` in each message.
    jsonrpc: bool,
    _tracked: crate::util::Tracked,
}

impl RpcChild {
    pub fn spawn(command: &std::path::Path, args: &[String], env: &[(String, String)], cwd: PathBuf, on_notify: Notify, on_request: Request) -> Result<Arc<Self>> {
        Self::start(command, args, env, cwd, on_notify, on_request, false)
    }

    /// The same, with `"jsonrpc": "2.0"` in each message (the Agent Client Protocol).
    pub fn spawn_jsonrpc(command: &std::path::Path, args: &[String], env: &[(String, String)], cwd: PathBuf, on_notify: Notify, on_request: Request) -> Result<Arc<Self>> {
        Self::start(command, args, env, cwd, on_notify, on_request, true)
    }

    fn start(
        command: &std::path::Path,
        args: &[String],
        env: &[(String, String)],
        cwd: PathBuf,
        on_notify: Notify,
        on_request: Request,
        jsonrpc: bool,
    ) -> Result<Arc<Self>> {
        let mut child = Command::new(command)
            .args(args)
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0)
            .spawn()
            .map_err(|e| EngineError::unavailable(format!("The program did not start: {e}")))?;
        let pid = child.id().unwrap_or(0);
        let stdin = child.stdin.take();
        let stdout = child.stdout.take().ok_or_else(|| EngineError::internal("The program has no output."))?;
        let stderr_pipe = child.stderr.take();
        let (exit_tx, exited) = watch::channel(None);
        tokio::spawn(async move {
            let code = child.wait().await.ok().and_then(|s| s.code()).unwrap_or(-1);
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
                    let mut t = tail.lock().unwrap_or_else(|e| e.into_inner());
                    t.push_str(&String::from_utf8_lossy(&buf[..n]));
                    let over = t.len().saturating_sub(STDERR_TAIL);
                    if over > 0 {
                        let cut = (over..t.len()).find(|i| t.is_char_boundary(*i)).unwrap_or(t.len());
                        t.drain(..cut);
                    }
                }
            });
        }
        let rpc = Arc::new(Self {
            stdin: tokio::sync::Mutex::new(stdin),
            pending: Arc::new(Mutex::new(HashMap::new())),
            next: AtomicU64::new(1),
            stderr,
            exited,
            pid,
            jsonrpc,
            _tracked: crate::util::track(pid),
        });
        let reader = rpc.clone();
        tokio::spawn(async move { reader.read(stdout, on_notify, on_request).await });
        Ok(rpc)
    }

    /// The end of what the child wrote to stderr, for an error message.
    pub fn stderr_tail(&self) -> String {
        self.stderr.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    pub fn alive(&self) -> bool {
        self.exited.borrow().is_none()
    }

    /// Completes when the child ends.
    pub async fn exited(&self) -> i32 {
        let mut rx = self.exited.clone();
        match rx.wait_for(Option::is_some).await {
            Ok(v) => (*v).unwrap_or(-1),
            Err(_) => -1,
        }
    }

    async fn read(self: Arc<Self>, stdout: tokio::process::ChildStdout, on_notify: Notify, on_request: Request) {
        let mut reader = BufReader::new(stdout);
        let mut line: Vec<u8> = Vec::new();
        loop {
            line.clear();
            let n = (&mut reader).take(MAX_LINE as u64 + 1).read_until(b'\n', &mut line).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            if line.len() > MAX_LINE && line.last() != Some(&b'\n') {
                tracing::warn!("a line of the program is too long; Moss stops it");
                self.kill();
                break;
            }
            let Ok(msg) = serde_json::from_slice::<Value>(line.trim_ascii()) else { continue };
            let id = msg.get("id").filter(|v| v.is_number() || v.is_string()).cloned();
            if let Some(method) = msg.get("method").and_then(Value::as_str) {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                match id {
                    Some(id) => {
                        let (me, handler, method) = (self.clone(), on_request.clone(), method.to_owned());
                        tokio::spawn(async move {
                            let reply = match handler(method, params).await {
                                Ok(result) => json!({ "id": id, "result": result }),
                                Err(e) => json!({ "id": id, "error": { "code": e.code, "message": e.message } }),
                            };
                            let _ = me.write(&reply).await;
                        });
                    }
                    None => on_notify(method.to_owned(), params),
                }
                continue;
            }
            let Some(id) = id.and_then(|v| v.as_u64()) else { continue };
            let waiting = self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            if let Some(tx) = waiting {
                let _ = tx.send(match msg.get("error") {
                    Some(e) if e.is_object() => Err(RpcError {
                        code: e["code"].as_i64().unwrap_or(-32603),
                        message: e["message"].as_str().unwrap_or("The program refused the request.").to_owned(),
                        data: e.get("data").cloned().unwrap_or(Value::Null),
                    }),
                    _ => Ok(msg.get("result").cloned().unwrap_or(Value::Null)),
                });
            }
        }
        // The child is gone: nothing answers the requests that wait.
        let message = self.exit_message();
        for (_, tx) in self.pending.lock().unwrap_or_else(|e| e.into_inner()).drain() {
            let _ = tx.send(Err(RpcError::new(-32000, message.clone())));
        }
    }

    fn exit_message(&self) -> String {
        let tail: String = self.stderr_tail().trim().lines().rev().take(3).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" ");
        let tail = crate::util::cut(&tail, 400);
        if tail.is_empty() { "The program stopped.".to_owned() } else { format!("The program stopped: {tail}") }
    }

    async fn write(&self, message: &Value) -> Result<()> {
        let mut message = message.clone();
        if self.jsonrpc
            && let Some(o) = message.as_object_mut()
        {
            o.insert("jsonrpc".to_owned(), json!("2.0"));
        }
        let mut text = serde_json::to_string(&message).map_err(|e| EngineError::internal(e.to_string()))?;
        text.push('\n');
        let mut guard = self.stdin.lock().await;
        let Some(stdin) = guard.as_mut() else { return Err(EngineError::unavailable("The program is not running.")) };
        stdin.write_all(text.as_bytes()).await.map_err(|_| EngineError::unavailable("The program is not running."))?;
        stdin.flush().await.map_err(|_| EngineError::unavailable("The program is not running."))
    }

    pub async fn request(&self, method: &str, params: Value, wait: Duration) -> std::result::Result<Value, RpcError> {
        if !self.alive() {
            return Err(RpcError::new(-32000, "The program is not running."));
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap_or_else(|e| e.into_inner()).insert(id, tx);
        if let Err(e) = self.write(&json!({ "id": id, "method": method, "params": params })).await {
            self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
            return Err(RpcError::new(-32000, e.message));
        }
        match tokio::time::timeout(wait, rx).await {
            Ok(Ok(out)) => out,
            Ok(Err(_)) => Err(RpcError::new(-32000, "The program stopped before it answered.")),
            Err(_) => {
                self.pending.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                Err(RpcError::new(-32000, format!("The program did not answer \"{method}\" in time.")))
            }
        }
    }

    pub async fn notify(&self, method: &str, params: Value) {
        let _ = self.write(&json!({ "method": method, "params": params })).await;
    }

    /// Stop the child: close its input, SIGTERM, then SIGKILL after 2 seconds.
    pub async fn close(&self) {
        if !self.alive() {
            return;
        }
        if let Some(mut s) = self.stdin.lock().await.take() {
            let _ = s.shutdown().await;
        }
        self.kill();
        let _ = tokio::time::timeout(Duration::from_secs(3), self.exited()).await;
    }

    fn kill(&self) {
        signal_group(self.pid, libc::SIGTERM);
        let (pid, mut exited) = (self.pid, self.exited.clone());
        tokio::spawn(async move {
            if tokio::time::timeout(Duration::from_secs(2), exited.wait_for(Option::is_some)).await.is_err() {
                signal_group(pid, libc::SIGKILL);
            }
        });
    }
}

impl Drop for RpcChild {
    fn drop(&mut self) {
        if self.exited.borrow().is_none() {
            signal_group(self.pid, libc::SIGKILL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn requests_notifications_and_requests_of_the_child() {
        // A shell script plays the child: it answers `ping`, sends a notification, and asks us a question.
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("child.sh");
        std::fs::write(
            &script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"ping"'*)
      printf '%s\n' '{"method":"note","params":{"n":1}}'
      printf '%s\n' '{"id":900,"method":"approve","params":{"what":"x"}}'
      printf '%s\n' '{"id":1,"result":{"pong":true}}' ;;
    *'"id":900'*) printf '%s\n' '{"method":"got","params":{"line":"ok"}}' ;;
    *'"method":"boom"'*) printf '%s\n' '{"id":2,"error":{"code":-5,"message":"no"}}' ;;
  esac
done
"#,
        )
        .unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let notes: Arc<Mutex<Vec<String>>> = Arc::default();
        let n2 = notes.clone();
        let on_notify: Notify = Arc::new(move |m, p| n2.lock().unwrap().push(format!("{m}:{p}")));
        let on_request: Request = Arc::new(|m, _| {
            Box::pin(async move {
                if m == "approve" { Ok(json!({ "decision": "accept" })) } else { Err(RpcError::new(-32601, "unknown")) }
            })
        });
        let rpc = RpcChild::spawn(&script, &[], &[("PATH".to_owned(), "/usr/bin:/bin".to_owned())], dir.path().to_path_buf(), on_notify, on_request).unwrap();
        let out = rpc.request("ping", json!({}), Duration::from_secs(5)).await.unwrap();
        assert_eq!(out["pong"], true);
        let err = rpc.request("boom", json!({}), Duration::from_secs(5)).await.unwrap_err();
        assert_eq!((err.code, err.message.as_str()), (-5, "no"));
        tokio::time::sleep(Duration::from_millis(200)).await;
        let seen = notes.lock().unwrap().clone();
        assert!(seen.iter().any(|n| n.starts_with("note:")), "{seen:?}");
        assert!(seen.iter().any(|n| n.starts_with("got:")), "the child got our answer: {seen:?}");
        rpc.close().await;
        assert!(!rpc.alive());
        assert!(rpc.request("ping", json!({}), Duration::from_secs(1)).await.is_err());
    }

    #[tokio::test]
    async fn a_child_that_dies_fails_the_requests() {
        let rpc = RpcChild::spawn(
            std::path::Path::new("/bin/sh"),
            &["-c".to_owned(), "echo oops >&2; exit 3".to_owned()],
            &[("PATH".to_owned(), "/usr/bin:/bin".to_owned())],
            std::env::temp_dir(),
            Arc::new(|_, _| {}),
            Arc::new(|_, _| Box::pin(async { Err(RpcError::new(-32601, "x")) })),
        )
        .unwrap();
        let err = rpc.request("ping", json!({}), Duration::from_secs(5)).await.unwrap_err();
        assert!(err.message.contains("stopped") || err.message.contains("not running"), "{}", err.message);
    }
}
