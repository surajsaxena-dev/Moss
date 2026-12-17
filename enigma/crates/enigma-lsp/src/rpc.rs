//! JSON-RPC 2.0 over the standard streams of a language server, with the
//! "Content-Length" frames of the Language Server Protocol.
//!
//! - A frame larger than 32 MB stops the connection.
//! - Each request has a time limit. A late answer is dropped.
//! - The server can ask the client too (for example for its settings). The
//!   owner gives one handler for these requests.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{mpsc, oneshot};

pub const MAX_FRAME: usize = 32 * 1024 * 1024;
const MAX_HEADER: usize = 8192;

/// The code of a request that took too long, or that was cancelled.
pub const CANCELLED: i64 = -32800;
/// The code of a request that cannot finish because the connection is closed.
pub const CLOSED: i64 = -32099;

#[derive(Debug, Clone)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
}

impl RpcError {
    fn new(code: i64, message: impl Into<String>) -> Self {
        Self { code, message: message.into() }
    }
}

type Answer = std::result::Result<Value, RpcError>;

/// A notification of the server: its method and its params.
pub type OnNotify = Box<dyn Fn(&str, Value) + Send + Sync>;
/// A request of the server: its answer. A method that the owner does not know gets null.
pub type OnRequest = Box<dyn Fn(&str, Value) -> Value + Send + Sync>;

/// What the owner does with what the server sends first.
pub struct Handlers {
    pub on_notify: OnNotify,
    pub on_request: OnRequest,
}

pub struct Rpc {
    tx: Mutex<Option<mpsc::UnboundedSender<Vec<u8>>>>,
    pending: Mutex<HashMap<i64, oneshot::Sender<Answer>>>,
    next: AtomicI64,
    closed: AtomicBool,
}

/// Cancels a request that has no answer when its caller goes away.
struct Waiting<'a> {
    rpc: &'a Rpc,
    id: i64,
    armed: bool,
}

impl Drop for Waiting<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.rpc.lock_pending().remove(&self.id);
            self.rpc.notify("$/cancelRequest", json!({ "id": self.id }));
        }
    }
}

impl Rpc {
    /// Start the connection: one task reads the frames of `reader`, one writes the frames to `writer`.
    pub fn spawn<R, W>(reader: R, writer: W, handlers: Handlers) -> Arc<Self>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let (tx, rx) = mpsc::unbounded_channel();
        let rpc = Arc::new(Self {
            tx: Mutex::new(Some(tx)),
            pending: Mutex::new(HashMap::new()),
            next: AtomicI64::new(1),
            closed: AtomicBool::new(false),
        });
        tokio::spawn(write_loop(Arc::downgrade(&rpc), writer, rx));
        tokio::spawn(read_loop(rpc.clone(), reader, handlers));
        rpc
    }

    fn lock_pending(&self) -> std::sync::MutexGuard<'_, HashMap<i64, oneshot::Sender<Answer>>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self, message: &Value) {
        if self.closed.load(Ordering::Acquire) {
            return;
        }
        let Ok(body) = serde_json::to_vec(message) else { return };
        let tx = self.tx.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(tx) = tx.as_ref() {
            let _ = tx.send(body);
        }
    }

    /// Ask the server, and wait for its answer for `timeout` at most.
    pub async fn request(&self, method: &str, params: Value, timeout: Duration) -> Answer {
        if self.is_closed() {
            return Err(RpcError::new(CLOSED, "The language server is not running."));
        }
        let id = self.next.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.lock_pending().insert(id, tx);
        let mut waiting = Waiting { rpc: self, id, armed: true };
        self.write(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(answer)) => {
                waiting.armed = false;
                answer
            }
            Ok(Err(_)) => {
                waiting.armed = false;
                Err(RpcError::new(CLOSED, "The language server stopped."))
            }
            // The guard removes the request and tells the server to stop.
            Err(_) => Err(RpcError::new(CANCELLED, "The language server did not answer in time.")),
        }
    }

    pub fn notify(&self, method: &str, params: Value) {
        self.write(&json!({ "jsonrpc": "2.0", "method": method, "params": params }));
    }

    /// End the connection. Each request that waits fails with `reason`.
    pub fn close(&self, reason: &str) {
        if self.closed.swap(true, Ordering::AcqRel) {
            return;
        }
        let waiting: Vec<_> = self.lock_pending().drain().collect();
        for (_, tx) in waiting {
            let _ = tx.send(Err(RpcError::new(CLOSED, reason)));
        }
        // The writer ends after it wrote what is queued, and the server sees the end of its input.
        self.tx.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::Acquire)
    }

    fn dispatch(&self, message: Value, handlers: &Handlers) {
        let id = message.get("id").filter(|v| !v.is_null()).cloned();
        if let Some(method) = message.get("method").and_then(Value::as_str) {
            let params = message.get("params").cloned().unwrap_or(Value::Null);
            match id {
                None => (handlers.on_notify)(method, params),
                Some(id) => {
                    let result = (handlers.on_request)(method, params);
                    self.write(&json!({ "jsonrpc": "2.0", "id": id, "result": result }));
                }
            }
            return;
        }
        let Some(id) = id.and_then(|v| v.as_i64()) else { return };
        let Some(tx) = self.lock_pending().remove(&id) else { return };
        let answer = match message.get("error") {
            Some(error) if !error.is_null() => {
                let code = error.get("code").and_then(Value::as_i64).unwrap_or(-32603);
                let text = error.get("message").and_then(Value::as_str).unwrap_or("error");
                Err(RpcError::new(code, text.chars().take(500).collect::<String>()))
            }
            _ => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
        };
        let _ = tx.send(answer);
    }
}

async fn write_loop<W: AsyncWrite + Unpin>(
    rpc: std::sync::Weak<Rpc>,
    mut writer: W,
    mut rx: mpsc::UnboundedReceiver<Vec<u8>>,
) {
    while let Some(body) = rx.recv().await {
        let head = format!("Content-Length: {}\r\n\r\n", body.len());
        let wrote = async {
            writer.write_all(head.as_bytes()).await?;
            writer.write_all(&body).await?;
            writer.flush().await
        };
        if wrote.await.is_err() {
            if let Some(rpc) = rpc.upgrade() {
                rpc.close("The server closed its input.");
            }
            return;
        }
    }
    let _ = writer.shutdown().await;
}

/// Read the head of a frame: the length of its body. None when the stream ended; an error text for a bad head.
async fn read_head<R: AsyncRead + Unpin>(reader: &mut BufReader<R>) -> std::result::Result<Option<usize>, &'static str> {
    let mut length: Option<usize> = None;
    let mut total = 0usize;
    let mut first = true;
    let mut line = Vec::new();
    loop {
        line.clear();
        // A line of the head is short: stop reading when it is not.
        let read = (&mut *reader)
            .take((MAX_HEADER - total.min(MAX_HEADER) + 1) as u64)
            .read_until(b'\n', &mut line)
            .await
            .map_err(|_| "The server closed its output.")?;
        if read == 0 {
            return if first { Ok(None) } else { Err("The server closed its output.") };
        }
        first = false;
        total += read;
        if total > MAX_HEADER || !line.ends_with(b"\n") {
            return Err("The server sent a bad frame header.");
        }
        let text = String::from_utf8_lossy(&line);
        let text = text.trim_end_matches(['\r', '\n']);
        if text.is_empty() {
            return match length {
                Some(n) => Ok(Some(n)),
                None => Err("The server sent a frame without its length."),
            };
        }
        if let Some((name, value)) = text.split_once(':')
            && name.trim().eq_ignore_ascii_case("content-length")
        {
            let digits: String = value.trim().chars().take_while(char::is_ascii_digit).collect();
            length = digits.parse().ok().or(length);
        }
    }
}

async fn read_loop<R: AsyncRead + Unpin>(rpc: Arc<Rpc>, reader: R, handlers: Handlers) {
    let mut reader = BufReader::new(reader);
    loop {
        let length = match read_head(&mut reader).await {
            Ok(Some(n)) => n,
            Ok(None) => {
                rpc.close("The server closed its output.");
                return;
            }
            Err(reason) => {
                rpc.close(reason);
                return;
            }
        };
        if length > MAX_FRAME {
            rpc.close("The server sent a frame that is too large.");
            return;
        }
        let mut body = vec![0u8; length];
        if reader.read_exact(&mut body).await.is_err() {
            rpc.close("The server closed its output.");
            return;
        }
        // A body that is not JSON is dropped.
        if let Ok(message) = serde_json::from_slice::<Value>(&body)
            && message.is_object()
        {
            rpc.dispatch(message, &handlers);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::duplex;

    type Reader = BufReader<tokio::io::DuplexStream>;

    fn quiet() -> Handlers {
        Handlers { on_notify: Box::new(|_, _| {}), on_request: Box::new(|_, _| Value::Null) }
    }

    /// A rpc whose server side is the returned pipe ends: what the server reads, and what it writes.
    fn pair(handlers: Handlers) -> (Arc<Rpc>, tokio::io::DuplexStream, Reader) {
        let (out_server, out_client) = duplex(1 << 20);
        let (in_client, in_server) = duplex(1 << 20);
        (Rpc::spawn(out_client, in_client, handlers), out_server, BufReader::new(in_server))
    }

    async fn frame(stream: &mut tokio::io::DuplexStream, message: Value) {
        let body = serde_json::to_vec(&message).unwrap();
        stream.write_all(format!("Content-Length: {}\r\n\r\n", body.len()).as_bytes()).await.unwrap();
        stream.write_all(&body).await.unwrap();
    }

    async fn read_frame(reader: &mut Reader) -> Value {
        let length = read_head(reader).await.unwrap().unwrap();
        let mut body = vec![0u8; length];
        reader.read_exact(&mut body).await.unwrap();
        serde_json::from_slice(&body).unwrap()
    }

    #[tokio::test]
    async fn requests_get_their_answers_and_errors() {
        let (rpc, mut server_out, mut server_in) = pair(quiet());
        let asking = {
            let rpc = rpc.clone();
            tokio::spawn(async move { rpc.request("x/one", json!({ "a": 1 }), Duration::from_secs(5)).await })
        };
        let got = read_frame(&mut server_in).await;
        assert_eq!(got["method"], "x/one");
        assert_eq!(got["params"]["a"], 1);
        frame(&mut server_out, json!({ "jsonrpc": "2.0", "id": got["id"], "result": { "ok": true } })).await;
        assert_eq!(asking.await.unwrap().unwrap()["ok"], true);

        let asking = {
            let rpc = rpc.clone();
            tokio::spawn(async move { rpc.request("x/two", Value::Null, Duration::from_secs(5)).await })
        };
        let got = read_frame(&mut server_in).await;
        frame(
            &mut server_out,
            json!({ "jsonrpc": "2.0", "id": got["id"], "error": { "code": -32601, "message": "no" } }),
        )
        .await;
        let error = asking.await.unwrap().unwrap_err();
        assert_eq!((error.code, error.message.as_str()), (-32601, "no"));
    }

    #[tokio::test]
    async fn a_late_request_is_cancelled_and_a_frame_may_come_in_pieces() {
        let (rpc, mut server_out, mut server_in) = pair(quiet());
        let error = rpc.request("x/slow", Value::Null, Duration::from_millis(60)).await.unwrap_err();
        assert_eq!(error.code, CANCELLED);
        let first = read_frame(&mut server_in).await;
        assert_eq!(first["method"], "x/slow");
        let cancel = read_frame(&mut server_in).await;
        assert_eq!(cancel["method"], "$/cancelRequest");
        assert_eq!(cancel["params"]["id"], first["id"]);
        // The late answer is dropped; the next frame, sent in two pieces, still works.
        frame(&mut server_out, json!({ "jsonrpc": "2.0", "id": first["id"], "result": 1 })).await;
        let asking = {
            let rpc = rpc.clone();
            tokio::spawn(async move { rpc.request("x/next", Value::Null, Duration::from_secs(5)).await })
        };
        let got = read_frame(&mut server_in).await;
        let body = serde_json::to_vec(&json!({ "jsonrpc": "2.0", "id": got["id"], "result": "late" })).unwrap();
        let head = format!("Content-Length: {}\r\nContent-Type: application/vscode-jsonrpc; charset=utf-8\r\n\r\n", body.len());
        let all = [head.as_bytes(), &body].concat();
        for piece in all.chunks(7) {
            server_out.write_all(piece).await.unwrap();
            tokio::task::yield_now().await;
        }
        assert_eq!(asking.await.unwrap().unwrap(), "late");
    }

    #[tokio::test]
    async fn the_server_may_notify_and_ask() {
        let (seen_tx, mut seen_rx) = mpsc::unbounded_channel();
        let handlers = Handlers {
            on_notify: Box::new(move |m, p| {
                let _ = seen_tx.send((m.to_owned(), p));
            }),
            on_request: Box::new(|m, p| if m == "x/ask" { json!({ "echo": p }) } else { Value::Null }),
        };
        let (_rpc, mut server_out, mut server_in) = pair(handlers);
        frame(&mut server_out, json!({ "jsonrpc": "2.0", "method": "x/note", "params": [1, 2] })).await;
        let (method, params) = seen_rx.recv().await.unwrap();
        assert_eq!((method.as_str(), params), ("x/note", json!([1, 2])));
        frame(&mut server_out, json!({ "jsonrpc": "2.0", "id": "srv-1", "method": "x/ask", "params": 7 })).await;
        let answer = read_frame(&mut server_in).await;
        assert_eq!(answer["id"], "srv-1");
        assert_eq!(answer["result"]["echo"], 7);
        frame(&mut server_out, json!({ "jsonrpc": "2.0", "id": 9, "method": "x/unknown" })).await;
        let answer = read_frame(&mut server_in).await;
        assert_eq!(answer["result"], Value::Null);
    }

    #[tokio::test]
    async fn a_bad_head_or_a_large_frame_closes_it() {
        for bad in [
            b"Content-Type: text/plain\r\n\r\n{}".to_vec(),
            format!("Content-Length: {}\r\n\r\n", MAX_FRAME + 1).into_bytes(),
            vec![b'x'; MAX_HEADER + 10],
        ] {
            let (rpc, mut server_out, _server_in) = pair(quiet());
            server_out.write_all(&bad).await.unwrap();
            for _ in 0..100 {
                if rpc.is_closed() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(rpc.is_closed());
            let error = rpc.request("x/y", Value::Null, Duration::from_secs(1)).await.unwrap_err();
            assert_eq!(error.code, CLOSED);
        }
    }

    #[tokio::test]
    async fn closing_fails_the_requests_that_wait() {
        let (rpc, _server_out, _server_in) = pair(quiet());
        let asking = {
            let rpc = rpc.clone();
            tokio::spawn(async move { rpc.request("x/wait", Value::Null, Duration::from_secs(30)).await })
        };
        tokio::time::sleep(Duration::from_millis(30)).await;
        rpc.close("The language server stopped.");
        let error = asking.await.unwrap().unwrap_err();
        assert_eq!((error.code, error.message.as_str()), (CLOSED, "The language server stopped."));
    }
}
