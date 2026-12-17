//! The other side of a ZMTP connection, for the tests: a socket of a kernel (ROUTER or PUB) that speaks the
//! greeting and READY as a server, and reads and writes messages.

use crate::zmtp::{COMMAND, Frame, FrameReader, MORE, decode_command, encode_command, encode_frame, greeting};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

pub struct Fake {
    stream: TcpStream,
    reader: FrameReader,
    /// The properties of the READY of the client.
    pub props: Vec<(String, Vec<u8>)>,
}

impl Fake {
    pub async fn bind() -> (TcpListener, u16) {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        (l, port)
    }

    /// Accept one client, and do the handshake as a socket of type `kind`.
    pub async fn accept(l: &TcpListener, kind: &str) -> Fake {
        let (stream, _) = l.accept().await.unwrap();
        Self::handshake(stream, kind).await
    }

    pub async fn handshake(mut stream: TcpStream, kind: &str) -> Fake {
        let mut g = greeting();
        g[32] = 1;
        stream.write_all(&g).await.unwrap();
        let mut f = Fake { stream, reader: FrameReader::new(), props: Vec::new() };
        let peer = loop {
            if let Some(g) = f.reader.take(64) {
                break g;
            }
            f.fill().await.expect("the client sent its greeting");
        };
        assert_eq!(peer[0], 0xff);
        assert_eq!(&peer[10..12], &[3, 0], "version 3.0");
        assert_eq!(&peer[12..16], b"NULL");
        f.stream.write_all(&encode_command("READY", &[("Socket-Type", kind.as_bytes())])).await.unwrap();
        loop {
            if let Some(Frame { flags, body }) = f.reader.frame().unwrap() {
                assert_eq!(flags, COMMAND, "READY is a command");
                let (name, props) = decode_command(&body);
                assert_eq!(name, "READY");
                f.props = props;
                return f;
            }
            f.fill().await.expect("the client sent READY");
        }
    }

    pub fn prop(&self, name: &str) -> Option<&[u8]> {
        self.props.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_slice())
    }

    async fn fill(&mut self) -> Option<()> {
        let mut buf = vec![0u8; 65536];
        match self.stream.read(&mut buf).await {
            Ok(0) | Err(_) => None,
            Ok(n) => {
                self.reader.push(&buf[..n]);
                Some(())
            }
        }
    }

    /// The next message (all its frames), or None when the client closed.
    pub async fn recv(&mut self) -> Option<Vec<Vec<u8>>> {
        let mut frames = Vec::new();
        loop {
            while let Some(f) = self.reader.frame().unwrap() {
                if f.flags & COMMAND != 0 {
                    continue;
                }
                let last = f.flags & MORE == 0;
                frames.push(f.body);
                if last {
                    return Some(frames);
                }
            }
            self.fill().await?;
        }
    }

    pub async fn send(&mut self, frames: &[Vec<u8>]) {
        let mut out = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            out.extend(encode_frame(f, if i + 1 < frames.len() { MORE } else { 0 }));
        }
        self.stream.write_all(&out).await.unwrap();
    }
}
