//! A small WebSocket client (RFC 6455) for the inspector of Node.
//!
//! - It connects only to 127.0.0.1, with a plain TCP connection.
//! - It sends masked text frames, answers pings, and joins fragments. A message larger than
//!   64 MB stops the connection.
//! - It does no compression and no sub-protocol.

use crate::util::base64;
use enigma_core::{EngineError, Result};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};

pub const MAX_PAYLOAD: usize = 64 * 1024 * 1024;

pub struct WsSender {
    half: tokio::sync::Mutex<OwnedWriteHalf>,
}

pub struct WsReader {
    half: OwnedReadHalf,
    buf: Vec<u8>,
    sender: std::sync::Arc<WsSender>,
    partial: Vec<u8>,
}

fn frame(opcode: u8, payload: &[u8]) -> Vec<u8> {
    let mask: [u8; 4] = enigma_core::store::random_bytes();
    let mut out = Vec::with_capacity(payload.len() + 14);
    out.push(0x80 | opcode);
    let len = payload.len();
    if len < 126 {
        out.push(0x80 | len as u8);
    } else if len <= 0xffff {
        out.push(0x80 | 126);
        out.extend_from_slice(&(len as u16).to_be_bytes());
    } else {
        out.push(0x80 | 127);
        out.extend_from_slice(&(len as u64).to_be_bytes());
    }
    out.extend_from_slice(&mask);
    out.extend(payload.iter().enumerate().map(|(i, b)| b ^ mask[i % 4]));
    out
}

impl WsSender {
    pub async fn send_text(&self, text: &str) -> std::io::Result<()> {
        let data = frame(0x1, text.as_bytes());
        let mut w = self.half.lock().await;
        w.write_all(&data).await
    }

    async fn send_raw(&self, opcode: u8, payload: &[u8]) -> std::io::Result<()> {
        let data = frame(opcode, payload);
        let mut w = self.half.lock().await;
        w.write_all(&data).await
    }

    pub async fn close(&self) {
        let _ = self.send_raw(0x8, &[]).await;
        let mut w = self.half.lock().await;
        let _ = w.shutdown().await;
    }
}

/// Open the WebSocket at `ws://127.0.0.1:<port><path>`.
pub async fn connect(port: u16, path: &str, limit: Duration) -> Result<(std::sync::Arc<WsSender>, WsReader)> {
    let fail = |m: String| EngineError::unavailable(format!("Moss could not connect to the program: {m}"));
    let attempt = async {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.map_err(|e| fail(e.to_string()))?;
        stream.set_nodelay(true).ok();
        let (mut rd, mut wr) = stream.into_split();
        let key = base64(&enigma_core::store::random_bytes::<16>(), false, true);
        let request = format!(
            "GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n"
        );
        wr.write_all(request.as_bytes()).await.map_err(|e| fail(e.to_string()))?;
        let mut head = Vec::new();
        let mut chunk = [0u8; 2048];
        let end = loop {
            if let Some(i) = head.windows(4).position(|w| w == b"\r\n\r\n") {
                break i + 4;
            }
            if head.len() > 16 * 1024 {
                return Err(fail("the answer is too long".into()));
            }
            let n = rd.read(&mut chunk).await.map_err(|e| fail(e.to_string()))?;
            if n == 0 {
                return Err(fail("the connection closed".into()));
            }
            head.extend_from_slice(&chunk[..n]);
        };
        let text = String::from_utf8_lossy(&head[..end]).into_owned();
        let status = text.lines().next().unwrap_or("");
        if !status.contains(" 101") {
            return Err(fail(format!("the program answered \"{}\"", status.chars().take(80).collect::<String>())));
        }
        let rest = head[end..].to_vec();
        let sender = std::sync::Arc::new(WsSender { half: tokio::sync::Mutex::new(wr) });
        Ok((sender.clone(), WsReader { half: rd, buf: rest, sender, partial: Vec::new() }))
    };
    match tokio::time::timeout(limit, attempt).await {
        Ok(r) => r,
        Err(_) => Err(EngineError::timeout("The program did not take the connection in time.")),
    }
}

impl WsReader {
    async fn fill(&mut self, need: usize) -> std::io::Result<bool> {
        let mut chunk = [0u8; 16 * 1024];
        while self.buf.len() < need {
            let n = self.half.read(&mut chunk).await?;
            if n == 0 {
                return Ok(false);
            }
            self.buf.extend_from_slice(&chunk[..n]);
        }
        Ok(true)
    }

    /// The next text message. None when the connection closed.
    pub async fn next_message(&mut self) -> Option<String> {
        loop {
            if !self.fill(2).await.ok()? {
                return None;
            }
            let b0 = self.buf[0];
            let b1 = self.buf[1];
            let fin = b0 & 0x80 != 0;
            let opcode = b0 & 0x0f;
            let masked = b1 & 0x80 != 0;
            let mut len = usize::from(b1 & 0x7f);
            let mut at = 2;
            if len == 126 {
                if !self.fill(4).await.ok()? {
                    return None;
                }
                len = usize::from(u16::from_be_bytes([self.buf[2], self.buf[3]]));
                at = 4;
            } else if len == 127 {
                if !self.fill(10).await.ok()? {
                    return None;
                }
                let mut b = [0u8; 8];
                b.copy_from_slice(&self.buf[2..10]);
                let n = u64::from_be_bytes(b);
                if n > MAX_PAYLOAD as u64 {
                    return None;
                }
                len = n as usize;
                at = 10;
            }
            if len > MAX_PAYLOAD || self.partial.len() + len > MAX_PAYLOAD {
                return None;
            }
            let key_len = if masked { 4 } else { 0 };
            if !self.fill(at + key_len + len).await.ok()? {
                return None;
            }
            let mut payload = self.buf[at + key_len..at + key_len + len].to_vec();
            if masked {
                let key = [self.buf[at], self.buf[at + 1], self.buf[at + 2], self.buf[at + 3]];
                for (i, b) in payload.iter_mut().enumerate() {
                    *b ^= key[i % 4];
                }
            }
            self.buf.drain(..at + key_len + len);
            match opcode {
                0x8 => return None,
                0x9 => {
                    let _ = self.sender.send_raw(0xA, &payload).await;
                }
                0xA => {}
                0x0..=0x2 => {
                    self.partial.extend_from_slice(&payload);
                    if fin {
                        let data = std::mem::take(&mut self.partial);
                        if opcode == 0x2 {
                            continue;
                        }
                        return Some(String::from_utf8_lossy(&data).into_owned());
                    }
                }
                _ => {}
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::net::TcpListener;

    /// A server that upgrades, then echoes each text message back (in two fragments).
    async fn echo_server() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut head = Vec::new();
            let mut b = [0u8; 1];
            while !head.ends_with(b"\r\n\r\n") {
                s.read_exact(&mut b).await.unwrap();
                head.push(b[0]);
            }
            s.write_all(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n").await.unwrap();
            loop {
                let mut h = [0u8; 2];
                if s.read_exact(&mut h).await.is_err() {
                    return;
                }
                let mut len = usize::from(h[1] & 0x7f);
                if len == 126 {
                    let mut l = [0u8; 2];
                    s.read_exact(&mut l).await.unwrap();
                    len = usize::from(u16::from_be_bytes(l));
                } else if len == 127 {
                    let mut l = [0u8; 8];
                    s.read_exact(&mut l).await.unwrap();
                    len = u64::from_be_bytes(l) as usize;
                }
                let mut key = [0u8; 4];
                s.read_exact(&mut key).await.unwrap();
                let mut payload = vec![0u8; len];
                s.read_exact(&mut payload).await.unwrap();
                for (i, p) in payload.iter_mut().enumerate() {
                    *p ^= key[i % 4];
                }
                // The pong of the client is not a message to echo.
                if h[0] & 0x0f != 0x1 {
                    continue;
                }
                // Send a ping, then the text in two unmasked fragments.
                s.write_all(&[0x89, 0]).await.unwrap();
                let half = payload.len() / 2;
                let (a, c) = payload.split_at(half);
                let mut out = vec![0x01];
                push_len(&mut out, a.len());
                out.extend_from_slice(a);
                out.push(0x80);
                push_len(&mut out, c.len());
                out.extend_from_slice(c);
                s.write_all(&out).await.unwrap();
            }
        });
        port
    }

    fn push_len(out: &mut Vec<u8>, len: usize) {
        if len < 126 {
            out.push(len as u8);
        } else {
            out.push(126);
            out.extend_from_slice(&(len as u16).to_be_bytes());
        }
    }

    #[tokio::test]
    async fn sends_and_receives_text() {
        let port = echo_server().await;
        let (tx, mut rx) = connect(port, "/x", Duration::from_secs(5)).await.unwrap();
        tx.send_text("hello").await.unwrap();
        assert_eq!(rx.next_message().await.as_deref(), Some("hello"));
        let big = "é".repeat(5000);
        tx.send_text(&big).await.unwrap();
        assert_eq!(rx.next_message().await.as_deref(), Some(big.as_str()));
        tx.close().await;
    }

    #[tokio::test]
    async fn refuses_an_answer_that_is_not_101() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let mut buf = [0u8; 512];
            let _ = s.read(&mut buf).await;
            let _ = s.write_all(b"HTTP/1.1 400 Bad Request\r\n\r\n").await;
        });
        let e = connect(port, "/", Duration::from_secs(5)).await.err().unwrap();
        assert_eq!(e.code, "E_UNAVAILABLE");
    }
}
