//! A Jupyter client: the messages of the Jupyter protocol (version 5.3) over
//! the ZMTP sockets of one kernel.
//!
//! - shell, control and stdin are DEALER sockets. shell and stdin share one
//!   routing id, so the kernel sends its input requests to this client.
//! - iopub is a SUB socket for all topics.
//! - Each message has a HMAC-SHA256 signature over its header, parent header,
//!   metadata and content. The client drops a message with a bad signature.
//! - The messages of iopub and stdin, and the loss of a connection, come as
//!   `ClientEvent`s, in the order that they came. A reply goes to the request
//!   that waits for it.

use crate::wire::{self, ConnectionInfo, JupyterMessage};
use crate::zmtp::{SocketType, ZmtpOptions, ZmtpSocket};
use enigma_core::store::random_bytes;
use enigma_core::time::now_iso;
use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{mpsc, oneshot};

/// The requests of Moss itself (kernel info, variables) that are kept in mind at most.
const MAX_INTERNAL: usize = 200;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Channel {
    Shell,
    Control,
}

pub enum ClientEvent {
    Iopub(JupyterMessage),
    Stdin(JupyterMessage),
    /// A socket closed: the session cannot go on.
    Closed(String),
}

pub fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// A random UUID (version 4), as Jupyter writes message ids.
pub fn uuid4() -> String {
    let mut b: [u8; 16] = random_bytes();
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    let h = wire::hex(&b);
    format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
}

struct Shared {
    session: String,
    key: Vec<u8>,
    tx: mpsc::UnboundedSender<ClientEvent>,
    pending: Mutex<HashMap<String, oneshot::Sender<JupyterMessage>>>,
    internal: Mutex<VecDeque<String>>,
    closed: AtomicBool,
    iopub_seen: AtomicU64,
}

impl Shared {
    fn receive(&self, channel: &str, frames: Vec<Vec<u8>>) {
        if self.closed.load(Ordering::SeqCst) {
            return;
        }
        let Some(msg) = wire::deserialize(&self.key, &frames) else { return };
        match channel {
            "iopub" => {
                self.iopub_seen.fetch_add(1, Ordering::SeqCst);
                let _ = self.tx.send(ClientEvent::Iopub(msg));
            }
            "stdin" => {
                let _ = self.tx.send(ClientEvent::Stdin(msg));
            }
            _ => {
                let id = msg.parent_id().to_owned();
                if let Some(p) = lock(&self.pending).remove(&id) {
                    let _ = p.send(msg);
                }
            }
        }
    }

    fn lost(&self, reason: String) {
        if !self.closed.load(Ordering::SeqCst) {
            let _ = self.tx.send(ClientEvent::Closed(reason));
        }
    }

    fn header(&self, msg_type: &str) -> Value {
        json!({
            "msg_id": uuid4(),
            "msg_type": msg_type,
            "session": self.session,
            "username": "moss",
            "date": now_iso(),
            "version": "5.3",
        })
    }
}

/// A request that went out, and the way to wait for its reply.
pub struct Sent {
    pub msg_id: String,
    msg_type: String,
    rx: oneshot::Receiver<JupyterMessage>,
}

pub struct JupyterClient {
    shared: Arc<Shared>,
    shell: ZmtpSocket,
    control: ZmtpSocket,
    stdin: ZmtpSocket,
    iopub: ZmtpSocket,
}

impl JupyterClient {
    /// Connect the four sockets of a kernel. Tries again while a port refuses (the kernel starts).
    pub async fn connect(info: &ConnectionInfo, tx: mpsc::UnboundedSender<ClientEvent>, deadline: Instant) -> Result<Self> {
        let shared = Arc::new(Shared {
            session: uuid4(),
            key: info.key.as_bytes().to_vec(),
            tx,
            pending: Mutex::new(HashMap::new()),
            internal: Mutex::new(VecDeque::new()),
            closed: AtomicBool::new(false),
            iopub_seen: AtomicU64::new(0),
        });
        let mut identity = vec![b'R'];
        identity.extend_from_slice(&random_bytes::<15>());
        let open = |port: u16, kind: SocketType, identity: Option<Vec<u8>>, channel: &'static str| {
            let (on_message, on_close) = (shared.clone(), shared.clone());
            ZmtpSocket::open(
                ZmtpOptions { host: info.ip.clone(), port, kind, identity, handshake: Duration::from_secs(10) },
                move |frames| on_message.receive(channel, frames),
                move |reason| on_close.lost(reason),
                deadline,
            )
        };
        // The first socket that fails ends the others (a socket closes when it is dropped).
        let (shell, control, stdin, iopub) = tokio::try_join!(
            open(info.shell_port, SocketType::Dealer, Some(identity.clone()), "shell"),
            open(info.control_port, SocketType::Dealer, None, "control"),
            open(info.stdin_port, SocketType::Dealer, Some(identity), "stdin"),
            open(info.iopub_port, SocketType::Sub, None, "iopub"),
        )?;
        iopub.subscribe(b"")?;
        Ok(Self { shared, shell, control, stdin, iopub })
    }

    /// The number of iopub messages so far (the start waits for the first).
    pub fn iopub_seen(&self) -> u64 {
        self.shared.iopub_seen.load(Ordering::SeqCst)
    }

    pub fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::SeqCst)
    }

    /// Is this the id of a request of Moss itself? Its status and output stay out.
    pub fn is_internal(&self, msg_id: &str) -> bool {
        lock(&self.shared.internal).iter().any(|i| i == msg_id)
    }

    pub fn forget_internal(&self, msg_id: &str) {
        lock(&self.shared.internal).retain(|i| i != msg_id);
    }

    /// Send a request. `internal` marks it before it goes out, so no answer can come first.
    pub fn request(&self, channel: Channel, msg_type: &str, content: Value, internal: bool) -> Result<Sent> {
        if self.is_closed() {
            return Err(EngineError::unavailable("The Jupyter kernel is not connected."));
        }
        let header = self.shared.header(msg_type);
        let msg_id = header["msg_id"].as_str().unwrap_or_default().to_owned();
        if internal {
            let mut list = lock(&self.shared.internal);
            list.push_back(msg_id.clone());
            if list.len() > MAX_INTERNAL {
                list.pop_front();
            }
        }
        let (tx, rx) = oneshot::channel();
        lock(&self.shared.pending).insert(msg_id.clone(), tx);
        let frames = wire::serialize(&self.shared.key, &header, &json!({}), &json!({}), &content);
        let socket = match channel {
            Channel::Shell => &self.shell,
            Channel::Control => &self.control,
        };
        if let Err(e) = socket.send(&frames) {
            lock(&self.shared.pending).remove(&msg_id);
            return Err(e);
        }
        Ok(Sent { msg_id, msg_type: msg_type.to_owned(), rx })
    }

    /// Wait for the reply of a request. A time limit of None waits for ever (the code of a cell can run for hours).
    pub async fn wait(&self, sent: Sent, limit: Option<Duration>) -> Result<JupyterMessage> {
        let Sent { msg_id, msg_type, rx } = sent;
        let ended = || EngineError::unavailable("The Jupyter session ended.");
        match limit {
            None => rx.await.map_err(|_| ended()),
            Some(d) => match tokio::time::timeout(d, rx).await {
                Ok(r) => r.map_err(|_| ended()),
                Err(_) => {
                    lock(&self.shared.pending).remove(&msg_id);
                    Err(EngineError::timeout(format!("The Jupyter kernel did not answer {msg_type} in time.")))
                }
            },
        }
    }

    /// Send a request and wait for its reply.
    pub async fn call(&self, channel: Channel, msg_type: &str, content: Value, limit: Duration, internal: bool) -> Result<JupyterMessage> {
        let sent = self.request(channel, msg_type, content, internal)?;
        self.wait(sent, Some(limit)).await
    }

    /// Answer an input request of the kernel. `parent` is the header of the request.
    pub fn input_reply(&self, parent: &Value, value: &str) -> Result<()> {
        if self.is_closed() {
            return Err(EngineError::unavailable("The Jupyter kernel is not connected."));
        }
        let frames = wire::serialize(
            &self.shared.key,
            &self.shared.header("input_reply"),
            parent,
            &json!({}),
            &json!({ "value": value }),
        );
        self.stdin.send(&frames)
    }

    pub fn close(&self) {
        if self.shared.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        for s in [&self.shell, &self.control, &self.stdin, &self.iopub] {
            s.close();
        }
        // The requests that wait get "the session ended": their senders go.
        lock(&self.shared.pending).clear();
    }
}

impl Drop for JupyterClient {
    fn drop(&mut self) {
        self.close();
    }
}
