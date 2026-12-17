//! A small ZMTP 3.0 client: the wire protocol of ZeroMQ, as RFC 23 tells it.
//! Enigma uses it to talk to Jupyter kernels, so it needs no native library.
//!
//! - Only what a Jupyter client needs: the NULL mechanism, a DEALER socket
//!   (shell, control and stdin) and a SUB socket (iopub), one TCP connection
//!   for each socket, and messages of many frames.
//! - The kernel listens on 127.0.0.1 and signs each message with HMAC
//!   (`wire`), so the NULL mechanism is enough here.
//! - The socket does not connect again: a lost connection ends the session.
//! - Limits: a frame can have 64 MB, and a message can have 64 MB.

use enigma_core::{EngineError, Result};
use std::io::ErrorKind;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::mpsc;
use tokio::task::AbortHandle;

pub const MORE: u8 = 0x01;
pub const LONG: u8 = 0x02;
pub const COMMAND: u8 = 0x04;
pub const MAX_MESSAGE: usize = 64 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SocketType {
    Dealer,
    Sub,
}

impl SocketType {
    pub fn name(self) -> &'static str {
        match self {
            SocketType::Dealer => "DEALER",
            SocketType::Sub => "SUB",
        }
    }
}

/// The greeting of ZMTP 3.0 with the NULL mechanism, as a client.
pub fn greeting() -> [u8; 64] {
    let mut g = [0u8; 64];
    g[0] = 0xff;
    g[9] = 0x7f;
    g[10] = 3;
    g[11] = 0;
    g[12..16].copy_from_slice(b"NULL");
    // Byte 32 is "as-server": 0 for a client. The rest is filler.
    g[32] = 0;
    g
}

/// One frame: the flags, the size (1 or 8 bytes) and the body.
pub fn encode_frame(body: &[u8], flags: u8) -> Vec<u8> {
    let mut out = Vec::with_capacity(body.len() + 9);
    if body.len() > 255 {
        out.push(flags | LONG);
        out.extend_from_slice(&(body.len() as u64).to_be_bytes());
    } else {
        out.push(flags);
        out.push(body.len() as u8);
    }
    out.extend_from_slice(body);
    out
}

/// A command frame, for example READY with its properties. Names have at most 255 bytes.
pub fn encode_command(name: &str, props: &[(&str, &[u8])]) -> Vec<u8> {
    let mut body = Vec::new();
    body.push(name.len().min(255) as u8);
    body.extend_from_slice(&name.as_bytes()[..name.len().min(255)]);
    for (key, value) in props {
        body.push(key.len().min(255) as u8);
        body.extend_from_slice(&key.as_bytes()[..key.len().min(255)]);
        body.extend_from_slice(&(value.len() as u32).to_be_bytes());
        body.extend_from_slice(value);
    }
    encode_frame(&body, COMMAND)
}

/// The name and the properties of a command body. A broken tail is left out.
pub fn decode_command(body: &[u8]) -> (String, Vec<(String, Vec<u8>)>) {
    let n = usize::from(body.first().copied().unwrap_or(0));
    let name_end = (1 + n).min(body.len());
    let name = String::from_utf8_lossy(&body[1.min(body.len())..name_end]).into_owned();
    let mut props = Vec::new();
    let mut at = 1 + n;
    while at < body.len() {
        let kn = usize::from(body[at]);
        let key_end = at + 1 + kn;
        if key_end + 4 > body.len() {
            break;
        }
        let key = String::from_utf8_lossy(&body[at + 1..key_end]).into_owned();
        let vn = u32::from_be_bytes([body[key_end], body[key_end + 1], body[key_end + 2], body[key_end + 3]]) as usize;
        at = key_end + 4;
        let end = at.saturating_add(vn).min(body.len());
        props.push((key, body[at..end].to_vec()));
        at = end;
    }
    (name, props)
}

#[derive(Debug, PartialEq, Eq)]
pub struct Frame {
    pub flags: u8,
    pub body: Vec<u8>,
}

/// Frames from a byte stream.
#[derive(Default)]
pub struct FrameReader {
    buf: Vec<u8>,
    pos: usize,
}

impl FrameReader {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn push(&mut self, chunk: &[u8]) {
        if self.pos == self.buf.len() {
            self.buf.clear();
            self.pos = 0;
        } else if self.pos > 64 * 1024 {
            self.buf.drain(..self.pos);
            self.pos = 0;
        }
        self.buf.extend_from_slice(chunk);
    }

    fn avail(&self) -> usize {
        self.buf.len() - self.pos
    }

    /// Take n bytes, or None when they are not here yet.
    pub fn take(&mut self, n: usize) -> Option<Vec<u8>> {
        if self.avail() < n {
            return None;
        }
        let out = self.buf[self.pos..self.pos + n].to_vec();
        self.pos += n;
        Some(out)
    }

    /// The next frame, or None when it is not complete. A frame over 64 MB is `E_LIMIT`.
    pub fn frame(&mut self) -> Result<Option<Frame>> {
        let rest = &self.buf[self.pos..];
        if rest.len() < 2 {
            return Ok(None);
        }
        let flags = rest[0];
        let (head, size) = if flags & LONG != 0 {
            if rest.len() < 9 {
                return Ok(None);
            }
            let mut be = [0u8; 8];
            be.copy_from_slice(&rest[1..9]);
            let big = u64::from_be_bytes(be);
            if big > MAX_MESSAGE as u64 {
                return Err(EngineError::limit("A ZMTP frame is too large."));
            }
            (9, big as usize)
        } else {
            (2, usize::from(rest[1]))
        };
        if rest.len() < head + size {
            return Ok(None);
        }
        let body = rest[head..head + size].to_vec();
        self.pos += head + size;
        Ok(Some(Frame { flags, body }))
    }
}

/// Check the greeting of the peer, and say what it wants.
fn check_greeting(g: &[u8]) -> Result<()> {
    if g.len() < 64 || g[0] != 0xff || g[9] & 0x01 != 1 {
        return Err(EngineError::unavailable("The peer does not speak ZMTP."));
    }
    if g[10] < 3 {
        return Err(EngineError::unavailable("The peer speaks an old ZMTP version."));
    }
    let mech: String = g[12..32].iter().take_while(|b| **b != 0).map(|b| *b as char).collect();
    if mech != "NULL" {
        return Err(EngineError::unavailable(format!("The peer wants the security mechanism {mech}.")));
    }
    Ok(())
}

pub struct ZmtpOptions {
    pub host: String,
    pub port: u16,
    pub kind: SocketType,
    /// The routing id of a DEALER socket. The shell and stdin sockets of a Jupyter client share it.
    pub identity: Option<Vec<u8>>,
    pub handshake: Duration,
}

type OnMessage = Box<dyn Fn(Vec<Vec<u8>>) + Send + Sync>;
type OnClose = Box<dyn Fn(String) + Send + Sync>;

struct Inner {
    closed: AtomicBool,
    on_close: OnClose,
    tasks: Mutex<Vec<AbortHandle>>,
}

impl Inner {
    fn closed(&self, reason: &str) {
        if !self.closed.swap(true, Ordering::SeqCst) {
            (self.on_close)(reason.to_owned());
        }
    }
}

/// One ZMTP connection.
pub struct ZmtpSocket {
    tx: mpsc::UnboundedSender<Vec<u8>>,
    inner: Arc<Inner>,
}

impl ZmtpSocket {
    /// Connect to one socket of a kernel. Tries again while the port refuses (the kernel starts).
    /// `on_message` gets each message (its frames); `on_close` gets the reason when the connection ends.
    pub async fn open(
        o: ZmtpOptions,
        on_message: impl Fn(Vec<Vec<u8>>) + Send + Sync + 'static,
        on_close: impl Fn(String) + Send + Sync + 'static,
        deadline: Instant,
    ) -> Result<ZmtpSocket> {
        let stream = loop {
            match TcpStream::connect((o.host.as_str(), o.port)).await {
                Ok(s) => break s,
                Err(e) if matches!(e.kind(), ErrorKind::ConnectionRefused | ErrorKind::ConnectionReset) && Instant::now() <= deadline => {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
                Err(e) => {
                    return Err(EngineError::unavailable(format!("Moss could not connect to the Jupyter kernel: {e}")));
                }
            }
        };
        let _ = stream.set_nodelay(true);
        let mut stream = stream;
        let mut reader = FrameReader::new();
        match tokio::time::timeout(o.handshake, handshake(&mut stream, &mut reader, &o)).await {
            Ok(Ok(())) => {}
            // The mark says that a peer answered and the handshake failed: another program may have this port.
            Ok(Err(e)) => return Err(e.with_details(serde_json::json!({ "handshake": "failed" }))),
            Err(_) => return Err(EngineError::timeout("The Jupyter kernel did not answer the handshake.")),
        }
        let (mut rd, mut wr) = stream.into_split();
        let inner = Arc::new(Inner { closed: AtomicBool::new(false), on_close: Box::new(on_close), tasks: Mutex::new(Vec::new()) });
        let (tx, mut rx) = mpsc::unbounded_channel::<Vec<u8>>();

        let writer = {
            let inner = inner.clone();
            tokio::spawn(async move {
                while let Some(bytes) = rx.recv().await {
                    if let Err(e) = wr.write_all(&bytes).await {
                        inner.closed(&e.to_string());
                        return;
                    }
                }
            })
        };
        let on_message: OnMessage = Box::new(on_message);
        let reading = {
            let inner = inner.clone();
            tokio::spawn(async move {
                let mut frames: Vec<Vec<u8>> = Vec::new();
                let mut bytes = 0usize;
                let mut buf = vec![0u8; 64 * 1024];
                loop {
                    // The reader may hold frames from the handshake read already.
                    loop {
                        let f = match reader.frame() {
                            Ok(Some(f)) => f,
                            Ok(None) => break,
                            Err(e) => {
                                inner.closed(&e.message);
                                return;
                            }
                        };
                        // The commands after READY (for example PING of ZMTP 3.1) do not come to a 3.0 peer.
                        if f.flags & COMMAND != 0 {
                            continue;
                        }
                        bytes += f.body.len();
                        if bytes > MAX_MESSAGE {
                            inner.closed("A message of the Jupyter kernel is too large.");
                            return;
                        }
                        let last = f.flags & MORE == 0;
                        frames.push(f.body);
                        if last {
                            let message = std::mem::take(&mut frames);
                            bytes = 0;
                            on_message(message);
                        }
                    }
                    match rd.read(&mut buf).await {
                        Ok(0) => {
                            inner.closed("The connection closed.");
                            return;
                        }
                        Ok(n) => reader.push(&buf[..n]),
                        Err(e) => {
                            inner.closed(&e.to_string());
                            return;
                        }
                    }
                }
            })
        };
        inner.tasks.lock().unwrap_or_else(|e| e.into_inner()).extend([writer.abort_handle(), reading.abort_handle()]);
        Ok(ZmtpSocket { tx, inner })
    }

    /// Send one message of one or more frames.
    pub fn send(&self, frames: &[Vec<u8>]) -> Result<()> {
        if self.inner.closed.load(Ordering::SeqCst) {
            return Err(EngineError::unavailable("The Jupyter connection is closed."));
        }
        let mut out = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            out.extend_from_slice(&encode_frame(f, if i + 1 < frames.len() { MORE } else { 0 }));
        }
        self.tx.send(out).map_err(|_| EngineError::unavailable("The Jupyter connection is closed."))
    }

    /// SUB: receive the messages whose first frame starts with the prefix (empty for all).
    pub fn subscribe(&self, prefix: &[u8]) -> Result<()> {
        // ZMTP 3.0 sends a subscription as a message: the byte 1, then the prefix.
        let mut body = vec![1u8];
        body.extend_from_slice(prefix);
        self.send(&[body])
    }

    pub fn close(&self) {
        self.inner.closed("closed");
        for t in self.inner.tasks.lock().unwrap_or_else(|e| e.into_inner()).drain(..) {
            t.abort();
        }
    }
}

impl Drop for ZmtpSocket {
    fn drop(&mut self) {
        self.close();
    }
}

/// Read more bytes of the peer into the reader.
async fn fill(stream: &mut TcpStream, reader: &mut FrameReader) -> Result<()> {
    let mut buf = vec![0u8; 8192];
    let n = stream.read(&mut buf).await.map_err(|e| EngineError::unavailable(e.to_string()))?;
    if n == 0 {
        return Err(EngineError::unavailable("The connection to the Jupyter kernel closed."));
    }
    reader.push(&buf[..n]);
    Ok(())
}

/// The greeting, then READY on both sides.
async fn handshake(stream: &mut TcpStream, reader: &mut FrameReader, o: &ZmtpOptions) -> Result<()> {
    let io = |e: std::io::Error| EngineError::unavailable(e.to_string());
    stream.write_all(&greeting()).await.map_err(io)?;
    let peer = loop {
        if let Some(g) = reader.take(64) {
            break g;
        }
        fill(stream, reader).await?;
    };
    check_greeting(&peer)?;
    let mut props: Vec<(&str, &[u8])> = vec![("Socket-Type", o.kind.name().as_bytes())];
    if o.kind == SocketType::Dealer
        && let Some(id) = &o.identity
    {
        props.push(("Identity", id));
    }
    stream.write_all(&encode_command("READY", &props)).await.map_err(io)?;
    let frame = loop {
        if let Some(f) = reader.frame()? {
            break f;
        }
        fill(stream, reader).await?;
    };
    if frame.flags & COMMAND == 0 {
        return Err(EngineError::unavailable("The peer sent data before READY."));
    }
    match decode_command(&frame.body).0.as_str() {
        "READY" => Ok(()),
        "ERROR" => Err(EngineError::unavailable("The Jupyter kernel refused the connection.")),
        other => Err(EngineError::unavailable(format!("The peer sent {other} before READY."))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    #[test]
    fn greeting_vector() {
        // 10 bytes of signature (0xff, 8 zeros, 0x7f), version 3.0, "NULL" padded to 20 bytes,
        // as-server 0, and filler: 64 bytes.
        let want = format!("ff{}7f0300{}{}", "00".repeat(8), "4e554c4c", "00".repeat(48));
        assert_eq!(hex(&greeting()), want);
        assert_eq!(want.len(), 128);
    }

    #[test]
    fn frame_vectors() {
        assert_eq!(hex(&encode_frame(b"hello", MORE)), "010568656c6c6f");
        assert_eq!(hex(&encode_frame(b"", 0)), "0000");
        assert_eq!(hex(&encode_frame(&[1u8], 0)), "000101");
        let body = vec![0xabu8; 256];
        let long = encode_frame(&body, MORE);
        assert_eq!(hex(&long[..9]), "030000000000000100");
        assert_eq!(long.len(), 9 + 256);
        // 255 bytes is the longest short frame.
        assert_eq!(hex(&encode_frame(&[0u8; 255], 0)[..2]), "00ff");
    }

    #[test]
    fn command_vectors() {
        let ready = encode_command("READY", &[("Socket-Type", b"DEALER")]);
        assert_eq!(
            hex(&ready),
            // flags COMMAND, size 28, name, then the property: name, 4-byte size, value.
            "041c0552454144590b536f636b65742d54797065000000064445414c4552"
        );
        let (name, props) = decode_command(&ready[2..]);
        assert_eq!(name, "READY");
        assert_eq!(props, vec![("Socket-Type".to_owned(), b"DEALER".to_vec())]);
        let id = encode_command("READY", &[("Socket-Type", b"DEALER"), ("Identity", b"R0123")]);
        let (_, props) = decode_command(&id[2..]);
        assert_eq!(props[1], ("Identity".to_owned(), b"R0123".to_vec()));
        // A cut tail is left out and does not panic.
        let (name, props) = decode_command(&ready[2..ready.len() - 3]);
        assert_eq!(name, "READY");
        assert_eq!(props.len(), 1);
        assert_eq!(decode_command(&[]).0, "");
        assert_eq!(decode_command(&[9, b'a']).0, "a");
    }

    #[test]
    fn reader_in_pieces_and_many_frames() {
        let mut wire = Vec::new();
        wire.extend(encode_frame(b"one", MORE));
        wire.extend(encode_frame(&vec![7u8; 300], MORE));
        wire.extend(encode_frame(b"", 0));
        wire.extend(encode_command("READY", &[]));
        let mut r = FrameReader::new();
        let mut got = Vec::new();
        for b in &wire {
            r.push(&[*b]);
            while let Some(f) = r.frame().unwrap() {
                got.push(f);
            }
        }
        assert_eq!(got.len(), 4);
        assert_eq!(got[0], Frame { flags: MORE, body: b"one".to_vec() });
        assert_eq!(got[1].body.len(), 300);
        assert_eq!(got[1].flags, MORE | LONG);
        assert_eq!(got[2], Frame { flags: 0, body: Vec::new() });
        assert_eq!(got[3].flags, COMMAND);
        // The same bytes in one chunk give the same frames.
        let mut r = FrameReader::new();
        r.push(&wire);
        let mut n = 0;
        while r.frame().unwrap().is_some() {
            n += 1;
        }
        assert_eq!(n, 4);
    }

    #[test]
    fn reader_refuses_a_huge_frame() {
        let mut r = FrameReader::new();
        let mut head = vec![LONG];
        head.extend_from_slice(&(MAX_MESSAGE as u64 + 1).to_be_bytes());
        r.push(&head);
        assert_eq!(r.frame().unwrap_err().code, "E_LIMIT");
        // A frame of the limit itself waits for its body.
        let mut r = FrameReader::new();
        let mut head = vec![LONG];
        head.extend_from_slice(&(MAX_MESSAGE as u64).to_be_bytes());
        r.push(&head);
        assert!(r.frame().unwrap().is_none());
    }

    #[test]
    fn greeting_checks() {
        assert!(check_greeting(&greeting()).is_ok());
        let mut g = greeting();
        g[0] = 0;
        assert!(check_greeting(&g).is_err());
        let mut g = greeting();
        g[10] = 2;
        assert!(check_greeting(&g).unwrap_err().message.contains("old"));
        let mut g = greeting();
        g[12..16].copy_from_slice(b"PLAI");
        g[16] = b'N';
        assert!(check_greeting(&g).unwrap_err().message.contains("PLAIN"));
        assert!(check_greeting(&[0xff; 10]).is_err());
    }
}
