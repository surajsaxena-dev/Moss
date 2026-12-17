//! A client of the Debug Adapter Protocol (DAP): over TCP, with the "Content-Length" frames of the
//! protocol, or through two channels to an adapter that another module holds (`types::Given`).
//!
//! - It connects only to 127.0.0.1.
//! - A frame larger than 32 MB stops the connection.
//! - Each request has a time limit (10 s unless the caller gives one). A late answer is dropped.
//! - The adapter can send requests too (reverse requests). Moss supports none of them, and it
//!   answers each one with an error.

use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::net::tcp::OwnedWriteHalf;
use tokio::sync::{mpsc, oneshot};

const MAX_FRAME: usize = 32 * 1024 * 1024;
pub const REQUEST_MS: u64 = 10_000;

/// A frame with its "Content-Length" header.
pub fn encode_message(message: &Value) -> Vec<u8> {
    let body = message.to_string().into_bytes();
    let mut out = format!("Content-Length: {}\r\n\r\n", body.len()).into_bytes();
    out.extend_from_slice(&body);
    out
}

/// Cuts a byte stream into DAP messages. A bad frame is an error.
#[derive(Default)]
pub struct FrameReader {
    buffer: Vec<u8>,
}

impl FrameReader {
    pub fn push(&mut self, chunk: &[u8]) -> std::result::Result<Vec<Value>, String> {
        self.buffer.extend_from_slice(chunk);
        let mut out = Vec::new();
        loop {
            let Some(head) = self.buffer.windows(4).position(|w| w == b"\r\n\r\n") else {
                if self.buffer.len() > 8192 {
                    return Err("The debug adapter sent a bad frame header.".into());
                }
                return Ok(out);
            };
            let header = String::from_utf8_lossy(&self.buffer[..head]).to_ascii_lowercase();
            let length = header
                .lines()
                .find_map(|l| l.trim().strip_prefix("content-length:").map(|v| v.trim().to_owned()))
                .and_then(|v| v.parse::<usize>().ok())
                .ok_or_else(|| "The debug adapter sent a frame without its length.".to_owned())?;
            if length > MAX_FRAME {
                return Err("The debug adapter sent a frame that is too large.".into());
            }
            let start = head + 4;
            if self.buffer.len() < start + length {
                return Ok(out);
            }
            let body: Vec<u8> = self.buffer[start..start + length].to_vec();
            self.buffer.drain(..start + length);
            // A frame that is not JSON is dropped.
            if let Ok(v) = serde_json::from_slice::<Value>(&body)
                && v.is_object() {
                    out.push(v);
                }
        }
    }
}

type Pending = (String, oneshot::Sender<Result<Value>>);

/// The way to the adapter.
enum Way {
    Tcp(tokio::sync::Mutex<OwnedWriteHalf>),
    /// None after the end: the module that holds the adapter then ends it.
    Given(Mutex<Option<mpsc::UnboundedSender<Value>>>),
}

pub struct DapClient {
    way: Way,
    seq: AtomicU64,
    pending: Mutex<HashMap<u64, Pending>>,
    closed: AtomicBool,
    on_close: Box<dyn Fn(String) + Send + Sync>,
}

impl DapClient {
    /// Connect to a debug adapter on 127.0.0.1. `on_event` gets each event (its name and its
    /// body), `on_close` the reason when the connection ends.
    pub async fn connect(
        port: u16,
        limit: Duration,
        on_event: impl Fn(String, Value) + Send + Sync + 'static,
        on_close: impl Fn(String) + Send + Sync + 'static,
    ) -> Result<Arc<Self>> {
        if port == 0 {
            return Err(EngineError::invalid("The port of the debug adapter is not valid."));
        }
        let stream = match tokio::time::timeout(limit, TcpStream::connect(("127.0.0.1", port))).await {
            Err(_) => return Err(EngineError::timeout("The debug adapter did not take the connection in time.")),
            Ok(Err(e)) => return Err(EngineError::unavailable(format!("Moss could not connect to the debug adapter: {e}"))),
            Ok(Ok(s)) => s,
        };
        stream.set_nodelay(true).ok();
        let (mut rd, wr) = stream.into_split();
        let client = Self::new(Way::Tcp(tokio::sync::Mutex::new(wr)), on_close);
        let c = client.clone();
        tokio::spawn(async move {
            let mut frames = FrameReader::default();
            let mut buf = vec![0u8; 64 * 1024];
            loop {
                let n = match rd.read(&mut buf).await {
                    Ok(0) | Err(_) => {
                        c.close("The connection to the debug adapter closed.");
                        return;
                    }
                    Ok(n) => n,
                };
                match frames.push(&buf[..n]) {
                    Err(m) => {
                        c.close(&m);
                        return;
                    }
                    Ok(messages) => {
                        for m in messages {
                            if c.is_closed() {
                                return;
                            }
                            c.dispatch(m, &on_event).await;
                        }
                    }
                }
            }
        });
        Ok(client)
    }

    /// Speak with an adapter that another module holds.
    pub fn over(
        to: mpsc::UnboundedSender<Value>,
        mut from: mpsc::UnboundedReceiver<Value>,
        on_event: impl Fn(String, Value) + Send + Sync + 'static,
        on_close: impl Fn(String) + Send + Sync + 'static,
    ) -> Arc<Self> {
        let client = Self::new(Way::Given(Mutex::new(Some(to))), on_close);
        let c = client.clone();
        tokio::spawn(async move {
            while let Some(m) = from.recv().await {
                if c.is_closed() {
                    return;
                }
                c.dispatch(m, &on_event).await;
            }
            c.close("The debug adapter ended.");
        });
        client
    }

    fn new(way: Way, on_close: impl Fn(String) + Send + Sync + 'static) -> Arc<Self> {
        Arc::new(Self {
            way,
            seq: AtomicU64::new(1),
            pending: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            on_close: Box::new(on_close),
        })
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn pending(&self) -> MutexGuard<'_, HashMap<u64, Pending>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    async fn dispatch(&self, m: Value, on_event: &(impl Fn(String, Value) + Send + Sync)) {
        let body = m.get("body").filter(|b| b.is_object()).cloned().unwrap_or_else(|| json!({}));
        match m.get("type").and_then(Value::as_str) {
            Some("response") => {
                let Some(seq) = m.get("request_seq").and_then(Value::as_u64) else { return };
                let Some((command, tx)) = self.pending().remove(&seq) else { return };
                if m.get("success").and_then(Value::as_bool) == Some(true) {
                    let _ = tx.send(Ok(body));
                } else {
                    let detail = body.get("error").and_then(|e| e.get("format")).and_then(Value::as_str);
                    let text = m.get("message").and_then(Value::as_str).or(detail).map(str::to_owned).unwrap_or_else(|| format!("{command} failed."));
                    let _ = tx.send(Err(EngineError::invalid(text.chars().take(500).collect::<String>())));
                }
            }
            Some("event") => {
                if let Some(name) = m.get("event").and_then(Value::as_str) {
                    on_event(name.to_owned(), body);
                }
            }
            Some("request") => {
                // Moss supports no reverse request (for example runInTerminal).
                let _ = self
                    .write(json!({
                        "type": "response",
                        "request_seq": m.get("seq"),
                        "command": m.get("command"),
                        "success": false,
                        "message": "Moss does not support this request.",
                    }))
                    .await;
            }
            _ => {}
        }
    }

    async fn write(&self, mut message: Value) -> std::io::Result<()> {
        if self.is_closed() {
            return Err(std::io::ErrorKind::NotConnected.into());
        }
        message["seq"] = json!(self.seq.fetch_add(1, Ordering::SeqCst));
        self.send(message).await
    }

    async fn send(&self, message: Value) -> std::io::Result<()> {
        match &self.way {
            Way::Tcp(w) => w.lock().await.write_all(&encode_message(&message)).await,
            Way::Given(to) => to
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .as_ref()
                .and_then(|to| to.send(message).ok())
                .ok_or_else(|| std::io::ErrorKind::NotConnected.into()),
        }
    }

    /// Send a request. The answer comes later: the body of the response.
    pub async fn begin(&self, command: &str, args: Option<Value>) -> Result<(u64, oneshot::Receiver<Result<Value>>)> {
        let gone = || EngineError::unavailable("The debug adapter is not connected.");
        if self.is_closed() {
            return Err(gone());
        }
        let (tx, rx) = oneshot::channel();
        let seq = self.seq.fetch_add(1, Ordering::SeqCst);
        self.pending().insert(seq, (command.to_owned(), tx));
        let mut message = json!({ "seq": seq, "type": "request", "command": command });
        if let Some(a) = args {
            message["arguments"] = a;
        }
        if self.send(message).await.is_err() {
            self.pending().remove(&seq);
            return Err(gone());
        }
        Ok((seq, rx))
    }

    /// Send a request, and wait for its answer.
    pub async fn request(&self, command: &str, args: Option<Value>, timeout_ms: u64) -> Result<Value> {
        let (seq, rx) = self.begin(command, args).await?;
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(EngineError::unavailable("The connection to the debug adapter closed.")),
            Err(_) => {
                self.pending().remove(&seq);
                Err(EngineError::timeout(format!("The debug adapter did not answer \"{command}\" in time.")))
            }
        }
    }

    pub fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let drained: Vec<_> = self.pending().drain().collect();
        for (_, (_, tx)) in drained {
            let _ = tx.send(Err(EngineError::unavailable(reason.to_owned())));
        }
        (self.on_close)(reason.to_owned());
        match &self.way {
            // The write half closes when the reader task drops the client; ask the socket to shut now.
            Way::Tcp(w) => {
                if let Ok(mut w) = w.try_lock() {
                    let _ = shutdown_socket(&mut w);
                }
            }
            Way::Given(to) => drop(to.lock().unwrap_or_else(|e| e.into_inner()).take()),
        }
    }
}

/// Shut the write side down without waiting.
fn shutdown_socket(w: &mut OwnedWriteHalf) -> std::io::Result<()> {
    use std::os::fd::AsRawFd;
    let fd = w.as_ref().as_raw_fd();
    // SAFETY: shutdown(2) on a socket that this half owns; it has no memory effects.
    let r = unsafe { libc::shutdown(fd, libc::SHUT_RDWR) };
    if r == 0 { Ok(()) } else { Err(std::io::Error::last_os_error()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn frames_in_pieces() {
        let a = encode_message(&json!({ "type": "event", "event": "x" }));
        let b = encode_message(&json!({ "type": "event", "event": "y" }));
        let all: Vec<u8> = a.iter().chain(b.iter()).copied().collect();
        let mut r = FrameReader::default();
        let mut got = Vec::new();
        for chunk in all.chunks(7) {
            got.extend(r.push(chunk).unwrap());
        }
        assert_eq!(got.len(), 2);
        assert_eq!(got[1]["event"], "y");
    }

    #[test]
    fn bad_frames() {
        let mut r = FrameReader::default();
        assert!(r.push(b"Content-Length: 99999999999\r\n\r\n").is_err());
        let mut r = FrameReader::default();
        assert!(r.push(b"Foo: 1\r\n\r\n").is_err());
        let mut r = FrameReader::default();
        assert!(r.push(&[b'x'; 9000]).is_err());
        // A body that is not JSON is dropped.
        let mut r = FrameReader::default();
        assert!(r.push(b"Content-Length: 3\r\n\r\nabc").unwrap().is_empty());
    }
}
