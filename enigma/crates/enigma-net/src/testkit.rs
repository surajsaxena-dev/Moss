//! An engine with the calls of this module, a project in a temporary folder, a vault in memory and a host that records its dialogs.

use crate::{Net, NetOptions, TlsOptions, VsCodeOptions, Vault};
use enigma_core::bus::EventFrame;
use enigma_core::host::{BoxFuture, Confirm, Host};
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, Registry, Repo, Scope};
use serde_json::Value;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::broadcast;

/// A host that records the dialogs and answers as it is set.
pub struct RecHost {
    pub allow: AtomicBool,
    pub asked: Mutex<Vec<Confirm>>,
    /// The file that the next file chooser gives.
    pub chosen: Mutex<Option<PathBuf>>,
}

impl RecHost {
    pub fn new(allow: bool) -> Arc<Self> {
        Arc::new(Self { allow: AtomicBool::new(allow), asked: Mutex::new(Vec::new()), chosen: Mutex::new(None) })
    }

    pub fn dialogs(&self) -> Vec<Confirm> {
        self.asked.lock().unwrap().clone()
    }
}

impl Host for RecHost {
    fn confirm(&self, ask: Confirm) -> BoxFuture<bool> {
        self.asked.lock().unwrap().push(ask);
        let allow = self.allow.load(Ordering::SeqCst);
        Box::pin(async move { allow })
    }

    fn choose_folder(&self, _message: String) -> BoxFuture<Option<PathBuf>> {
        Box::pin(async { None })
    }

    fn choose_file(&self, _message: String, _ending: Option<&'static str>) -> BoxFuture<Option<PathBuf>> {
        let chosen = self.chosen.lock().unwrap().take();
        Box::pin(async move { chosen })
    }
}

pub struct Kit {
    pub engine: Engine,
    pub core: Arc<Core>,
    pub net: Arc<Net>,
    pub conn: Arc<Conn>,
    pub repo: Repo,
    pub host: Arc<RecHost>,
    pub vault: Arc<crate::MemoryVault>,
    pub events: tokio::sync::Mutex<broadcast::Receiver<EventFrame>>,
    _dir: TempDir,
    _project: TempDir,
}

impl Kit {
    pub async fn new() -> Self {
        Self::with(|_| {}).await
    }

    /// A kit with options changed by `f`. The dialogs are answered yes.
    pub async fn with(f: impl FnOnce(&mut NetOptions)) -> Self {
        let project = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let host = RecHost::new(true);
        let core = Core::new(CoreOptions {
            data_dir: dir.path().join("enigma"),
            home: dir.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: host.clone(),
        })
        .unwrap();
        std::fs::create_dir_all(dir.path().join("home")).unwrap();
        let (repo, _) = core.repos.mount(project.path()).unwrap();
        let vault = Arc::new(crate::MemoryVault::new());
        let mut options = NetOptions {
            vault: Some(vault.clone() as Arc<dyn Vault>),
            own_ports: Vec::new(),
            tls: TlsOptions::default(),
            vscode: VsCodeOptions::default(),
        };
        f(&mut options);
        let mut r = Registry::new();
        let net = crate::register_with(&mut r, &core, options);
        let events = tokio::sync::Mutex::new(core.bus.subscribe());
        Self { engine: Engine::new(core.clone(), r), core, net, conn: Conn::new(), repo, host, vault, events, _dir: dir, _project: project }
    }

    pub fn id(&self) -> &str {
        &self.repo.id
    }

    pub fn allow_shell(&self) {
        self.core.repos.set(&self.repo.id, Scope::Shell, true).unwrap();
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(&self.conn, name, args).await
    }

    pub async fn call_on(&self, conn: &Arc<Conn>, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(conn, name, args).await
    }

    /// The next event with this name, or None after a few seconds.
    pub async fn event(&self, name: &str) -> Option<Value> {
        let mut rx = self.events.lock().await;
        let until = tokio::time::Instant::now() + Duration::from_secs(10);
        loop {
            match tokio::time::timeout_at(until, rx.recv()).await {
                Ok(Ok(f)) if f.event == name => return Some(f.data),
                Ok(Ok(_)) => continue,
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => continue,
                _ => return None,
            }
        }
    }

    /// The events that came so far, with no waiting.
    pub async fn events_now(&self) -> Vec<EventFrame> {
        let mut rx = self.events.lock().await;
        let mut out = Vec::new();
        while let Ok(f) = rx.try_recv() {
            out.push(f);
        }
        out
    }
}

// ---- a web server on 127.0.0.1 for the tests -------------------------------------------------

use std::collections::HashMap;
use std::net::SocketAddr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::sync::oneshot;

/// One request that the test server got.
#[derive(Debug, Clone)]
pub struct Seen {
    pub method: String,
    pub url: String,
    /// The headers, names in small letters.
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}

impl Seen {
    pub fn header(&self, name: &str) -> Option<&str> {
        self.headers.iter().find(|(n, _)| n == name).map(|(_, v)| v.as_str())
    }

    pub fn text(&self) -> String {
        String::from_utf8_lossy(&self.body).into_owned()
    }
}

pub struct TestServer {
    pub addr: SocketAddr,
    pub seen: Arc<Mutex<Vec<Seen>>>,
    held: Arc<Mutex<Vec<oneshot::Sender<()>>>>,
}

impl TestServer {
    pub async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let held = Arc::new(Mutex::new(Vec::new()));
        let (s2, h2) = (seen.clone(), held.clone());
        tokio::spawn(async move {
            loop {
                let Ok((sock, _)) = listener.accept().await else { return };
                let (s, h) = (s2.clone(), h2.clone());
                tokio::spawn(async move {
                    let _ = serve(sock, s, h).await;
                });
            }
        });
        Self { addr, seen, held }
    }

    /// The origin of the server, for example "http://127.0.0.1:54321".
    pub fn origin(&self) -> String {
        format!("http://{}", self.addr)
    }

    pub fn hits(&self) -> usize {
        self.seen.lock().unwrap().len()
    }

    pub fn last(&self) -> Seen {
        self.seen.lock().unwrap().last().cloned().unwrap()
    }

    pub fn held(&self) -> usize {
        self.held.lock().unwrap().len()
    }

    /// Let the held requests answer.
    pub fn release(&self) {
        for tx in self.held.lock().unwrap().drain(..) {
            let _ = tx.send(());
        }
    }
}

struct Reply {
    status: u16,
    reason: String,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

fn query_of(url: &str, key: &str) -> Option<String> {
    let q = url.split_once('?')?.1;
    q.split('&').find_map(|p| p.split_once('=').filter(|(k, _)| *k == key).map(|(_, v)| v.to_owned()))
}

async fn serve(mut sock: tokio::net::TcpStream, seen: Arc<Mutex<Vec<Seen>>>, held: Arc<Mutex<Vec<oneshot::Sender<()>>>>) -> std::io::Result<()> {
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = vec![0u8; 64 * 1024];
    let head_end = loop {
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            return Ok(());
        }
        buf.extend_from_slice(&chunk[..n]);
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let mut first = lines.next().unwrap_or("").split(' ');
    let method = first.next().unwrap_or("").to_owned();
    let url = first.next().unwrap_or("/").to_owned();
    let headers: Vec<(String, String)> = lines
        .filter_map(|l| l.split_once(':').map(|(n, v)| (n.trim().to_ascii_lowercase(), v.trim().to_owned())))
        .collect();
    let length: usize = headers.iter().find(|(n, _)| n == "content-length").and_then(|(_, v)| v.parse().ok()).unwrap_or(0);
    let mut body: Vec<u8> = buf[head_end + 4..].to_vec();
    while body.len() < length {
        let n = sock.read(&mut chunk).await?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&chunk[..n]);
    }
    let rec = Seen { method: method.clone(), url: url.clone(), headers: headers.clone(), body: body.clone() };
    seen.lock().unwrap().push(rec);
    let path = url.split('?').next().unwrap_or("/").to_owned();
    let hv: HashMap<&str, &str> = headers.iter().map(|(n, v)| (n.as_str(), v.as_str())).collect();
    let echo = serde_json::json!({
        "method": method,
        "url": url,
        "headers": headers.iter().cloned().collect::<HashMap<_, _>>(),
        "body": String::from_utf8_lossy(&body),
    })
    .to_string();
    let json = |status, reason: &str, body: Vec<u8>| Reply {
        status,
        reason: reason.to_owned(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body,
    };
    let reply = match path.as_str() {
        "/echo" => {
            // The words of the status line echo the token, as a server of a person could write them.
            let token = hv.get("x-token").copied().unwrap_or("none").to_owned();
            let mut r = json(200, &format!("OK {token}"), echo.clone().into_bytes());
            r.headers.push(("X-Echo".into(), token));
            r
        }
        "/slow" => {
            let ms: u64 = query_of(&url, "ms").and_then(|v| v.parse().ok()).unwrap_or(50);
            tokio::time::sleep(Duration::from_millis(ms)).await;
            Reply { status: 200, reason: "OK".into(), headers: vec![("Content-Type".into(), "text/plain".into())], body: b"slow".to_vec() }
        }
        "/hold" => {
            let (tx, rx) = oneshot::channel();
            held.lock().unwrap().push(tx);
            let _ = rx.await;
            Reply { status: 200, reason: "OK".into(), headers: vec![("Content-Type".into(), "text/plain".into())], body: b"done".to_vec() }
        }
        "/redirect" => Reply {
            status: 302,
            reason: "Found".into(),
            headers: vec![("Location".into(), "/echo?from=redirect".into())],
            body: Vec::new(),
        },
        "/cookie" => Reply {
            status: 200,
            reason: "OK".into(),
            headers: vec![("Set-Cookie".into(), "sid=abc123; Path=/".into()), ("Content-Type".into(), "text/plain".into())],
            body: b"cookie".to_vec(),
        },
        "/big" => Reply {
            status: 200,
            reason: "OK".into(),
            headers: vec![("Content-Type".into(), "text/plain".into())],
            body: vec![b'a'; 11 * 1024 * 1024],
        },
        "/bin" => {
            let mut b = vec![0u8, 159, 146, 150];
            b.extend_from_slice(&body);
            Reply { status: 200, reason: "OK".into(), headers: vec![("Content-Type".into(), "application/octet-stream".into())], body: b }
        }
        "/gzip" => {
            use async_compression::tokio::write::GzipEncoder;
            let mut enc = GzipEncoder::new(Vec::new());
            enc.write_all(echo.as_bytes()).await?;
            enc.shutdown().await?;
            let mut r = json(200, "OK", enc.into_inner());
            r.headers.push(("Content-Encoding".into(), "gzip".into()));
            r
        }
        "/bomb" => {
            // 60 MB of zeros in a few KB: Enigma reads 10 MB of it and no more.
            use async_compression::tokio::write::GzipEncoder;
            let mut enc = GzipEncoder::new(Vec::new());
            let zeros = vec![0u8; 1024 * 1024];
            for _ in 0..60 {
                enc.write_all(&zeros).await?;
            }
            enc.shutdown().await?;
            let mut r = Reply { status: 200, reason: "OK".into(), headers: vec![("Content-Type".into(), "text/plain".into())], body: enc.into_inner() };
            r.headers.push(("Content-Encoding".into(), "gzip".into()));
            r
        }
        "/badgzip" => {
            let mut r = json(200, "OK", b"this is not gzip data at all".to_vec());
            r.headers.push(("Content-Encoding".into(), "gzip".into()));
            r
        }
        "/size" => Reply { status: 200, reason: "OK".into(), headers: vec![("Content-Type".into(), "text/plain".into())], body: body.len().to_string().into_bytes() },
        "/latin" => Reply {
            status: 200,
            reason: "OK".into(),
            headers: vec![("Content-Type".into(), "text/plain; charset=iso-8859-1".into())],
            body: vec![0x63, 0x61, 0x66, 0xe9],
        },
        "/dup" => Reply {
            status: 200,
            reason: "OK".into(),
            headers: vec![("X-A".into(), "one".into()), ("X-A".into(), "two".into()), ("Content-Type".into(), "text/plain".into())],
            body: b"dup".to_vec(),
        },
        _ => Reply { status: 404, reason: "Not Found".into(), headers: vec![("Content-Type".into(), "text/plain".into())], body: b"not here".to_vec() },
    };
    let mut out = format!("HTTP/1.1 {} {}\r\n", reply.status, reply.reason).into_bytes();
    for (n, v) in &reply.headers {
        out.extend_from_slice(format!("{n}: {v}\r\n").as_bytes());
    }
    out.extend_from_slice(format!("Content-Length: {}\r\nConnection: close\r\n\r\n", reply.body.len()).as_bytes());
    // A client that stops reading (a cut answer) is no error of the test server.
    if sock.write_all(&out).await.is_err() || sock.write_all(&reply.body).await.is_err() {
        return Ok(());
    }
    let _ = sock.shutdown().await;
    Ok(())
}
