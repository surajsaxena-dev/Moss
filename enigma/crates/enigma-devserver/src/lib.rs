//! The dev and test server of Enigma.
//!
//! It serves the built screens of Moss (`dist`) to a browser, and carries the
//! calls and the events of Enigma over one local WebSocket, `/enigma`. It is
//! for the work on the screens and for the tests of the screens. Moss.app does
//! not use it: the app has its own channel (the Tauri command `enigma_call`).
//!
//! The wire protocol of the WebSocket:
//! - The first frame of the screens is `{"hello":{"token":"<token>"}}`. The
//!   server answers `{"hello":{"ok":true}}`, or closes the socket.
//! - Then each request is `{"id", "call", "args"}`, and each answer is
//!   `{"id", "ok":true, "result"}` or `{"id", "ok":false, "error":{"code","message","details"}}`.
//! - Each event is `{"event", "seq", "data"}`, for the topics that the
//!   connection subscribed to.
//! - Each socket is its own connection (`Conn`). When it closes, the modules
//!   of Enigma let go of what it held.
//!
//! What keeps a web page of another site away from the server:
//! - It listens on 127.0.0.1 only, and answers only requests with the Host
//!   `127.0.0.1:<port>` (so a rebound DNS name gets nothing).
//! - A socket needs the exact Origin `http://127.0.0.1:<port>` and the token of
//!   this run (compared in constant time). The token goes to the page in the
//!   fragment of the address (`#enigma=<token>`), which no server sees.
//! - The keys of the sealed store are in memory only. The server never
//!   touches the Keychain.

mod hooks;

pub use hooks::Hooks;

use axum::Router;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade, close_code};
use axum::extract::{Request, State};
use axum::http::header::{
    CACHE_CONTROL, CONTENT_SECURITY_POLICY, HOST, ORIGIN, REFERRER_POLICY, X_CONTENT_TYPE_OPTIONS,
    X_FRAME_OPTIONS,
};
use axum::http::{HeaderName, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use enigma::store::MemoryKey;
use enigma::{BoxFuture, Conn, Confirm, CoreOptions, Engine, EngineError, FixedHost, Host};
use serde::Deserialize;
use serde_json::{Value, json};
use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::net::TcpListener;
use tokio::sync::{Semaphore, mpsc, oneshot};
use tower_http::services::{ServeDir, ServeFile};
use tower_http::set_header::SetResponseHeaderLayer;

pub type Error = Box<dyn std::error::Error + Send + Sync>;

/// How long a new socket has to say its hello.
const HELLO_WAIT: Duration = Duration::from_secs(5);
/// Calls that one socket runs at the same time, at most.
const CALLS_AT_ONCE: usize = 64;
/// The biggest message of a socket: a file that the screens write goes in one message.
const MAX_MESSAGE: usize = 32 * 1024 * 1024;

pub struct Config {
    /// The built screens (`dist`). It needs an `index.html`.
    pub dist: PathBuf,
    /// The data folder of Enigma.
    pub data_dir: PathBuf,
    pub home: PathBuf,
    /// 0 takes a free port.
    pub port: u16,
    /// Answer yes to each confirm. Without it, each confirm is a no.
    pub allow: bool,
    /// A folder to open as a project at the start.
    pub folder: Option<PathBuf>,
    /// The native TypeScript compiler to use as the built-in TypeScript server (Moss.app ships one).
    pub tsc: Option<PathBuf>,
}

/// A server that runs.
pub struct Running {
    pub port: u16,
    pub token: String,
    pub engine: Engine,
    stop: Option<oneshot::Sender<()>>,
    task: tokio::task::JoinHandle<()>,
}

impl Running {
    /// The address of the page, with the token in its fragment.
    pub fn page_url(&self) -> String {
        format!("http://127.0.0.1:{}/#enigma={}", self.port, self.token)
    }

    /// Stop the server and wait until it has stopped. Every process that the modules started
    /// (terminals, language servers, kernels, debug runs) stops too: none outlives the server.
    pub async fn stop(mut self) {
        if let Some(stop) = self.stop.take() {
            let _ = stop.send(());
        }
        let _ = (&mut self.task).await;
        self.engine.core().shutdown(Duration::from_secs(5)).await;
    }
}

/// The token of a run. A candidate is compared in constant time: the token is signed with a
/// key of this run, and `ring::hmac::verify` compares the two signatures without a shortcut.
struct Token {
    key: ring::hmac::Key,
    tag: ring::hmac::Tag,
}

impl Token {
    fn new(token: &str) -> Self {
        let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, &enigma::store::random_bytes::<32>());
        let tag = ring::hmac::sign(&key, token.as_bytes());
        Self { key, tag }
    }

    fn matches(&self, candidate: &str) -> bool {
        ring::hmac::verify(&self.key, candidate.as_bytes(), self.tag.as_ref()).is_ok()
    }
}

struct Shared {
    engine: Engine,
    token: Token,
    origin: String,
    host: String,
}

/// The app of Moss: its Tauri config is the one place of the CSP (`app.security.csp`).
const APP_CONFIG: &str = include_str!("../../../../app/tauri.conf.json");

/// The CSP of the screens: the CSP of Moss.app (`app/tauri.conf.json`), but the page connects to
/// itself and to its own WebSocket instead of the Tauri channel (`connect-src`). To change
/// anything else (for example `frame-src` for VS Code), change the config of the app, and this
/// server follows.
pub fn csp(port: u16) -> Result<String, String> {
    csp_from(APP_CONFIG, port).map_err(|why| format!("app/tauri.conf.json: {why}"))
}

fn csp_from(config: &str, port: u16) -> Result<String, String> {
    let config: Value = serde_json::from_str(config).map_err(|e| e.to_string())?;
    let app_csp = config
        .pointer("/app/security/csp")
        .and_then(Value::as_str)
        .ok_or("app.security.csp is not a string")?;
    let connect = format!("connect-src 'self' ws://127.0.0.1:{port}");
    let mut found = false;
    let directives: Vec<String> = app_csp
        .split(';')
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(|d| {
            if d.starts_with("connect-src ") || d == "connect-src" {
                found = true;
                connect.clone()
            } else {
                d.to_owned()
            }
        })
        .collect();
    if !found {
        return Err("the CSP has no connect-src".into());
    }
    Ok(directives.join("; "))
}

/// The dialogs that the dev server remembers: the newest ones, at most.
const DIALOGS_KEPT: usize = 200;

/// The host of the dev server: a `FixedHost` that also keeps each dialog that Enigma asked, so a
/// test can tell which dialogs were shown (`devserver.dialogs`). A dialog has a title, a message and the
/// name of its button; it never has a secret value.
struct DevHost {
    fixed: Arc<FixedHost>,
    asked: Mutex<Vec<Value>>,
}

impl Host for DevHost {
    fn confirm(&self, ask: Confirm) -> BoxFuture<bool> {
        {
            let mut asked = self.asked.lock().unwrap_or_else(|e| e.into_inner());
            if asked.len() >= DIALOGS_KEPT {
                asked.remove(0);
            }
            asked.push(json!({ "title": ask.title, "message": ask.message, "action": ask.action }));
        }
        self.fixed.confirm(ask)
    }

    fn choose_folder(&self, message: String) -> BoxFuture<Option<PathBuf>> {
        self.fixed.choose_folder(message)
    }

    fn choose_file(&self, message: String, ending: Option<&'static str>) -> BoxFuture<Option<PathBuf>> {
        self.fixed.choose_file(message, ending)
    }
}

/// Start the server. It runs until `Running::stop` (or the end of the process).
pub async fn start(config: Config) -> Result<Running, Error> {
    start_with(config, Hooks::default()).await
}

/// Start the server with the test hooks of a file (`--test-hooks`): other options for some modules.
pub async fn start_with(config: Config, hooks: Hooks) -> Result<Running, Error> {
    let index = config.dist.join("index.html");
    if !index.is_file() {
        return Err(format!("{} has no index.html. Build the screens first.", config.dist.display()).into());
    }
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], config.port))).await?;
    let port = listener.local_addr()?.port();

    let fixed = Arc::new(FixedHost::new(config.allow));
    let host = Arc::new(DevHost { fixed, asked: Mutex::new(Vec::new()) });
    // Secrets stay in memory: the dev server never touches the Keychain.
    let vault: Arc<dyn enigma::Vault> = Arc::new(enigma::MemoryVault::new());
    let mut modules = enigma::Modules {
        tsc: config.tsc.clone(),
        vault: Some(vault.clone()),
        own_ports: vec![port],
        ..Default::default()
    };
    hooks.apply(&mut modules);
    let engine = enigma::build_with(
        CoreOptions {
            data_dir: config.data_dir,
            home: config.home,
            keys: Box::new(MemoryKey::random()),
            host: host.clone() as Arc<dyn Host>,
        },
        modules,
        |r, _core| register_host_calls(r, host, vault),
    )
    .map_err(|e| e.to_string())?;
    if let Some(folder) = &config.folder {
        enigma::sys::open_folder(engine.core(), folder).map_err(|e| e.to_string())?;
    }

    let token = hex(&enigma::store::random_bytes::<32>());
    let shared = Arc::new(Shared {
        engine: engine.clone(),
        token: Token::new(&token),
        origin: format!("http://127.0.0.1:{port}"),
        host: format!("127.0.0.1:{port}"),
    });
    let app = router(shared, &config.dist, &index, port)?;

    let (stop, stopped) = oneshot::channel::<()>();
    let task = tokio::spawn(async move {
        let served = axum::serve(listener, app)
            .with_graceful_shutdown(async move {
                let _ = stopped.await;
            })
            .await;
        if let Err(e) = served {
            tracing::error!("the dev server stopped: {e}");
        }
    });
    Ok(Running { port, token, engine, stop: Some(stop), task })
}

fn router(shared: Arc<Shared>, dist: &std::path::Path, index: &std::path::Path, port: u16) -> Result<Router, Error> {
    let header = |name: HeaderName, value: &str| -> Result<SetResponseHeaderLayer<HeaderValue>, Error> {
        Ok(SetResponseHeaderLayer::overriding(name, HeaderValue::from_str(value)?))
    };
    let files = ServeDir::new(dist).fallback(ServeFile::new(index));
    // The same headers on each file of the screens.
    let pages = Router::new()
        .fallback_service(files)
        .layer(header(CONTENT_SECURITY_POLICY, &csp(port)?)?)
        .layer(header(X_CONTENT_TYPE_OPTIONS, "nosniff")?)
        .layer(header(REFERRER_POLICY, "no-referrer")?)
        .layer(header(CACHE_CONTROL, "no-store")?)
        .layer(header(X_FRAME_OPTIONS, "DENY")?)
        .layer(header(HeaderName::from_static("cross-origin-resource-policy"), "same-origin")?);
    Ok(Router::new()
        .route("/enigma", get(socket_route))
        .merge(pages)
        .layer(middleware::from_fn_with_state(shared.clone(), only_this_host))
        .with_state(shared))
}

/// The calls of this host, besides the calls of Enigma.
fn register_host_calls(r: &mut enigma::Registry, host: Arc<DevHost>, vault: Arc<dyn enigma::Vault>) {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct OpenUrl {
        #[allow(dead_code)]
        url: String,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct ChooseNext {
        path: String,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Empty {}
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields, rename_all = "camelCase")]
    struct Grant {
        repo_id: String,
        scope: enigma::Scope,
    }
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct SetSecret {
        name: String,
        value: String,
    }

    // The dev server opens no link: a test must not start a browser.
    r.add("app.openUrl", |_ctx: enigma::Ctx, _a: OpenUrl| async { Ok(json!({ "opened": false })) });

    let dialogs = host.clone();
    // The folder that the next folder chooser gives, so a test can open a folder.
    r.add("devserver.chooseNext", move |_ctx: enigma::Ctx, a: ChooseNext| {
        let host = host.clone();
        async move {
            let path = PathBuf::from(&a.path);
            if !path.is_absolute() {
                return Err(EngineError::invalid("devserver.chooseNext: the path must be absolute."));
            }
            *host.fixed.folder.lock().unwrap_or_else(|e| e.into_inner()) = Some(path);
            Ok(json!({}))
        }
    });

    // A consent with no dialog, as the command line of the old kernel gave it: a test sets up a project
    // with it, and keeps the three dialogs of a minute for the dialogs that it is about.
    r.add("devserver.grant", |ctx: enigma::Ctx, a: Grant| async move {
        if !enigma::repos::valid_id(&a.repo_id) {
            return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
        }
        let (repo, _) = ctx.core.repos.set(&a.repo_id, a.scope, true)?;
        ctx.core.bus.publish("repo.access", repo.access());
        Ok(json!({ "access": repo.access() }))
    });

    // A secret in the vault of the dev server (in memory), with no dialog: for the setup of a test, before
    // the first request that needs the masks of the secrets (Enigma keeps the masks for a minute).
    r.add("devserver.secret", move |ctx: enigma::Ctx, a: SetSecret| {
        let vault = vault.clone();
        async move {
            vault.set(&a.name, a.value.as_bytes())?;
            ctx.core.bus.publish("secret.changed", json!({ "name": a.name, "action": "set" }));
            Ok(json!({ "name": a.name }))
        }
    });

    // The dialogs that Enigma asked since the start, oldest first (a test reads them to see which
    // consent it asked for). The dev server answers each one with its `--allow` setting.
    r.add("devserver.dialogs", move |_ctx: enigma::Ctx, _a: Empty| {
        let host = dialogs.clone();
        async move { Ok(json!({ "dialogs": host.asked.lock().unwrap_or_else(|e| e.into_inner()).clone() })) }
    });
}

/// Only requests that say `Host: 127.0.0.1:<port>`: a page on another name that points to this
/// computer (DNS rebinding) gets nothing, not even the files.
async fn only_this_host(State(s): State<Arc<Shared>>, req: Request, next: Next) -> Response {
    let host = req.headers().get(HOST).and_then(|h| h.to_str().ok());
    if host != Some(s.host.as_str()) {
        return (StatusCode::FORBIDDEN, "Moss dev server: wrong host.").into_response();
    }
    next.run(req).await
}

async fn socket_route(State(s): State<Arc<Shared>>, headers: axum::http::HeaderMap, ws: WebSocketUpgrade) -> Response {
    // A browser always sends the Origin of the page that opens a socket. A page of another
    // site cannot send ours, so it cannot get a socket.
    let origin = headers.get(ORIGIN).and_then(|o| o.to_str().ok());
    if origin != Some(s.origin.as_str()) {
        return (StatusCode::FORBIDDEN, "Moss dev server: wrong origin.").into_response();
    }
    ws.max_message_size(MAX_MESSAGE)
        .max_frame_size(MAX_MESSAGE)
        .on_upgrade(move |socket| serve_socket(s, socket))
        .into_response()
}

#[derive(Deserialize)]
struct Hello {
    hello: HelloBody,
}

#[derive(Deserialize)]
struct HelloBody {
    token: String,
}

/// True when the first frame is a hello with the token of this run.
fn hello_ok(token: &Token, frame: &str) -> bool {
    match serde_json::from_str::<Hello>(frame) {
        Ok(h) => token.matches(&h.hello.token),
        Err(_) => false,
    }
}

async fn refuse(mut socket: WebSocket) {
    let _ = socket
        .send(Message::Close(Some(CloseFrame { code: close_code::POLICY, reason: "no".into() })))
        .await;
}

async fn serve_socket(s: Arc<Shared>, mut socket: WebSocket) {
    // The hello comes first, and it comes soon.
    let first = tokio::time::timeout(HELLO_WAIT, socket.recv()).await;
    let welcome = match first {
        Ok(Some(Ok(Message::Text(text)))) => hello_ok(&s.token, text.as_str()),
        _ => false,
    };
    if !welcome {
        tracing::debug!("a socket was refused");
        return refuse(socket).await;
    }
    if socket.send(Message::Text(json!({ "hello": { "ok": true } }).to_string().into())).await.is_err() {
        return;
    }

    let conn = Conn::new();
    let mut events = s.engine.core().bus.subscribe();
    let (out_tx, mut out_rx) = mpsc::channel::<String>(256);
    let slots = Arc::new(Semaphore::new(CALLS_AT_ONCE));

    loop {
        let frame: String = tokio::select! {
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if let Some(answer) = request(&s, &conn, &slots, &out_tx, text.as_str()) {
                        answer
                    } else {
                        continue;
                    }
                }
                // Ping and pong are answered by the library. A binary frame is not part of the protocol.
                Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
                Some(Ok(Message::Binary(_))) => {
                    let _ = socket
                        .send(Message::Close(Some(CloseFrame { code: close_code::UNSUPPORTED, reason: "text only".into() })))
                        .await;
                    break;
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
            },
            event = events.recv() => match event {
                Ok(frame) => {
                    if !conn.wants(&frame) {
                        continue;
                    }
                    match serde_json::to_string(&frame) {
                        Ok(text) => text,
                        Err(_) => continue,
                    }
                }
                // A slow page loses old events: the bus keeps no more than 8192.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!("a socket missed {n} events");
                    continue;
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            },
            Some(answer) = out_rx.recv() => answer,
        };
        if socket.send(Message::Text(frame.into())).await.is_err() {
            break;
        }
    }
    // The page is gone: the terminals and the servers that this socket held stop.
    s.engine.disconnect(&conn);
}

/// Start a call. The answer comes later through `out`. An answer that is ready at once
/// (a bad request, or too many calls) is returned.
fn request(
    s: &Arc<Shared>,
    conn: &Arc<Conn>,
    slots: &Arc<Semaphore>,
    out: &mpsc::Sender<String>,
    text: &str,
) -> Option<String> {
    let parsed: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return Some(failure(Value::Null, EngineError::invalid("A request is a JSON object."))),
    };
    let id = parsed.get("id").cloned().unwrap_or(Value::Null);
    let Some(call) = parsed.get("call").and_then(Value::as_str).map(str::to_owned) else {
        return Some(failure(id, EngineError::invalid("A request has a \"call\" with the name of a call.")));
    };
    if id.is_null() {
        return Some(failure(id, EngineError::invalid("A request has an \"id\".")));
    }
    let args = parsed.get("args").cloned().unwrap_or(Value::Null);
    let Ok(permit) = slots.clone().try_acquire_owned() else {
        return Some(failure(id, EngineError::busy("Too many calls at once. Wait for one to finish.")));
    };
    let engine = s.engine.clone();
    let conn = conn.clone();
    let out = out.clone();
    tokio::spawn(async move {
        let answer = match engine.call(&conn, &call, args).await {
            Ok(result) => json!({ "id": id, "ok": true, "result": result }).to_string(),
            Err(error) => failure(id, error),
        };
        drop(permit);
        let _ = out.send(answer).await;
    });
    None
}

fn failure(id: Value, error: EngineError) -> String {
    json!({ "id": id, "ok": false, "error": error }).to_string()
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_needs_the_token() {
        let token = Token::new("abc");
        assert!(hello_ok(&token, r#"{"hello":{"token":"abc"}}"#));
        assert!(!hello_ok(&token, r#"{"hello":{"token":"abd"}}"#));
        assert!(!hello_ok(&token, r#"{"hello":{"token":"ab"}}"#));
        assert!(!hello_ok(&token, r#"{"hello":{"token":"abcd"}}"#));
        assert!(!hello_ok(&token, r#"{"hello":{"token":""}}"#));
        assert!(!hello_ok(&token, r#"{"hello":{}}"#));
        assert!(!hello_ok(&token, r#"{"id":1,"call":"engine.hello"}"#));
        assert!(!hello_ok(&token, "not json"));
    }

    #[test]
    fn csp_follows_the_app_and_only_connect_changes() {
        let csp = csp(4321).unwrap();
        assert!(csp.contains("connect-src 'self' ws://127.0.0.1:4321;"));
        assert!(!csp.contains("ipc:"));
        assert!(csp.contains("default-src 'none'"));
        // Frames show pages of this Mac only: your VS Code (127.0.0.1, ports 7340 to 7349) and the
        // app that Run locally starts (its localhost port). Nothing from elsewhere.
        assert!(csp.contains("frame-src http://127.0.0.1:* http://localhost:*;"));
        assert!(!csp.contains("frame-src 'none'") && !csp.contains("frame-src *"));
        assert!(!csp.contains("frame-src https:") && !csp.contains("frame-src http:;"));
        assert!(csp.contains("script-src 'self'; style-src 'self'"));
        assert!(csp.ends_with("trusted-types app dompurify"));
        // One directive of the app changes, and the dev server follows.
        let config = r#"{"app":{"security":{"csp":"default-src 'none'; connect-src ipc:; frame-src http://127.0.0.1:7340"}}}"#;
        assert_eq!(
            csp_from(config, 1).unwrap(),
            "default-src 'none'; connect-src 'self' ws://127.0.0.1:1; frame-src http://127.0.0.1:7340"
        );
        assert!(csp_from(r#"{"app":{"security":{"csp":"default-src 'none'"}}}"#, 1).is_err());
        assert!(csp_from("{}", 1).is_err());
    }
}
