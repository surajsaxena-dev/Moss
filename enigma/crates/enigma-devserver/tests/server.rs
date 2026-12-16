//! The dev server, with real sockets: it serves the page, answers the calls of
//! Enigma over `/enigma`, delivers the events of the topics that a socket
//! subscribed to, and refuses what it must refuse.

use enigma_devserver::{Config, Hooks, Running, start, start_with};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;

type Socket = tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<TcpStream>>;

struct Fixture {
    /// Keeps the folders alive.
    dir: tempfile::TempDir,
    server: Running,
}

impl Fixture {
    fn path(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }
}

async fn fixture_with(allow: bool, folder: Option<&str>) -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(dist.join("assets")).unwrap();
    std::fs::write(dist.join("index.html"), "<!doctype html><title>Moss</title><div id=root></div>").unwrap();
    std::fs::write(dist.join("assets/app.js"), "console.log('moss')").unwrap();
    std::fs::create_dir_all(dir.path().join("home")).unwrap();
    std::fs::create_dir_all(dir.path().join("project")).unwrap();
    std::fs::write(dir.path().join("project/readme.txt"), "hello").unwrap();
    let server = start(Config {
        dist,
        data_dir: dir.path().join("data"),
        home: dir.path().join("home"),
        port: 0,
        allow,
        folder: folder.map(|f| dir.path().join(f)),
        tsc: None,
    })
    .await
    .unwrap();
    Fixture { dir, server }
}

async fn fixture() -> Fixture {
    fixture_with(false, None).await
}

/// One plain HTTP request. It gives the status line and the headers (lower case), and the body.
async fn http(port: u16, path: &str, host: &str) -> (u16, String, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let request = format!("GET {path} HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await.unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).await.unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status = head.split(' ').nth(1).and_then(|s| s.parse().ok()).unwrap();
    (status, head.to_lowercase(), body.to_owned())
}

/// Open a socket with an Origin (or none).
async fn connect(port: u16, origin: Option<&str>) -> Result<Socket, tokio_tungstenite::tungstenite::Error> {
    let mut request = format!("ws://127.0.0.1:{port}/enigma").into_client_request().unwrap();
    if let Some(origin) = origin {
        request.headers_mut().insert("Origin", HeaderValue::from_str(origin).unwrap());
    }
    tokio_tungstenite::connect_async(request).await.map(|(socket, _)| socket)
}

fn own_origin(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

async fn send(socket: &mut Socket, value: Value) {
    socket.send(Message::text(value.to_string())).await.unwrap();
}

/// The next text frame as JSON. None when the socket closed.
async fn next(socket: &mut Socket) -> Option<Value> {
    loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), socket.next()).await.expect("no frame in 10 s");
        match frame {
            Some(Ok(Message::Text(text))) => return Some(serde_json::from_str(text.as_str()).unwrap()),
            Some(Ok(Message::Ping(_) | Message::Pong(_))) => continue,
            Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return None,
            Some(Ok(other)) => panic!("unexpected frame {other:?}"),
        }
    }
}

/// A socket that said hello with the token.
async fn welcomed(f: &Fixture) -> Socket {
    let port = f.server.port;
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    send(&mut socket, json!({ "hello": { "token": f.server.token } })).await;
    assert_eq!(next(&mut socket).await.unwrap(), json!({ "hello": { "ok": true } }));
    socket
}

/// The answer of a call, and the events that came before it.
async fn call_and_events(socket: &mut Socket, id: u64, name: &str, args: Value) -> (Value, Vec<Value>) {
    send(socket, json!({ "id": id, "call": name, "args": args })).await;
    let mut events = Vec::new();
    loop {
        let frame = next(socket).await.expect("the socket closed");
        if frame.get("id") == Some(&json!(id)) {
            return (frame, events);
        }
        events.push(frame);
    }
}

async fn call(socket: &mut Socket, id: u64, name: &str, args: Value) -> Value {
    call_and_events(socket, id, name, args).await.0
}

fn result(answer: &Value) -> &Value {
    assert_eq!(answer["ok"], json!(true), "{answer}");
    &answer["result"]
}

#[tokio::test]
async fn serves_the_page_with_the_csp_and_falls_back_to_index() {
    let f = fixture().await;
    let port = f.server.port;
    let host = format!("127.0.0.1:{port}");

    let (status, head, body) = http(port, "/", &host).await;
    assert_eq!(status, 200);
    assert!(body.contains("<div id=root>"));
    assert!(head.contains(&format!("connect-src 'self' ws://127.0.0.1:{port};")), "{head}");
    assert!(head.contains("content-security-policy: default-src 'none'; script-src 'self'; style-src 'self'"));
    assert!(head.contains("require-trusted-types-for 'script'; trusted-types app dompurify"));
    assert!(head.contains("x-content-type-options: nosniff"));
    assert!(head.contains("cache-control: no-store"));

    let (status, head, body) = http(port, "/assets/app.js", &host).await;
    assert_eq!((status, body.as_str()), (200, "console.log('moss')"));
    assert!(head.contains("javascript"), "{head}");
    assert!(head.contains("content-security-policy"));

    // A path that is a route of the page gives the page.
    let (status, _, body) = http(port, "/rooms/soul", &host).await;
    assert_eq!(status, 200);
    assert!(body.contains("<div id=root>"));

    // A path that leaves dist gives the page, not a file.
    let (_, _, body) = http(port, "/../../etc/passwd", &host).await;
    assert!(!body.contains("root:"));
    f.server.stop().await;
}

#[tokio::test]
async fn refuses_a_request_for_another_host_name() {
    let f = fixture().await;
    let port = f.server.port;
    // DNS rebinding: a name of an attacker that points to 127.0.0.1.
    for host in ["evil.example", &format!("evil.example:{port}"), &format!("localhost:{port}"), "127.0.0.1"] {
        let (status, _, body) = http(port, "/", host).await;
        assert_eq!(status, 403, "{host}");
        assert!(!body.contains("<div id=root>"));
    }
    f.server.stop().await;
}

#[tokio::test]
async fn refuses_a_wrong_origin_with_no_socket() {
    let f = fixture().await;
    let port = f.server.port;
    for origin in [
        None,
        Some("http://evil.example".to_owned()),
        Some("http://localhost:".to_owned() + &port.to_string()),
        Some("https://127.0.0.1:".to_owned() + &port.to_string()),
        Some(format!("http://127.0.0.1:{}", port.wrapping_add(1))),
        Some(format!("{}/", own_origin(port))),
        Some("null".to_owned()),
    ] {
        let refused = connect(port, origin.as_deref()).await;
        assert!(refused.is_err(), "origin {origin:?} got a socket");
    }
    // And the right origin gets one.
    assert!(connect(port, Some(&own_origin(port))).await.is_ok());
    f.server.stop().await;
}

#[tokio::test]
async fn refuses_a_wrong_token_and_a_request_before_the_hello() {
    let f = fixture().await;
    let port = f.server.port;

    // A wrong token: no hello answer, the socket closes.
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    send(&mut socket, json!({ "hello": { "token": "not-the-token" } })).await;
    assert!(next(&mut socket).await.is_none());

    // A token of the right length that is wrong.
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    send(&mut socket, json!({ "hello": { "token": "0".repeat(f.server.token.len()) } })).await;
    assert!(next(&mut socket).await.is_none());

    // A request before the hello: no answer, the socket closes, and nothing ran.
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    send(&mut socket, json!({ "id": 1, "call": "engine.hello", "args": {} })).await;
    assert!(next(&mut socket).await.is_none());

    // A first frame that is not JSON.
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    socket.send(Message::text("hello")).await.unwrap();
    assert!(next(&mut socket).await.is_none());

    // A first frame that is binary.
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    socket.send(Message::binary(vec![1, 2, 3])).await.unwrap();
    assert!(next(&mut socket).await.is_none());
    f.server.stop().await;
}

#[tokio::test]
async fn answers_calls_and_delivers_the_events_of_the_topics() {
    let f = fixture().await;
    let mut socket = welcomed(&f).await;

    let hello = call(&mut socket, 1, "engine.hello", json!({})).await;
    assert_eq!(result(&hello)["name"], "Enigma");
    assert_eq!(hello["id"], 1);

    // A string id comes back as it was.
    send(&mut socket, json!({ "id": "abc", "call": "engine.hello" })).await;
    let answer = next(&mut socket).await.unwrap();
    assert_eq!((answer["id"].clone(), answer["ok"].clone()), (json!("abc"), json!(true)));

    // An error carries code, message and details.
    let bad = call(&mut socket, 2, "bus.subscribe", json!({ "topics": ["te*rm"] })).await;
    assert_eq!(bad["ok"], json!(false));
    assert_eq!(bad["error"]["code"], "E_INVALID");
    assert!(bad["error"]["message"].is_string());
    let missing = call(&mut socket, 3, "repo.access", json!({ "repoId": "r_missing01" })).await;
    assert_eq!(missing["error"]["code"], "E_NOT_FOUND");
    let unknown = call(&mut socket, 4, "no.such.call", json!({})).await;
    assert_eq!(unknown["error"]["code"], "E_UNAVAILABLE");
    let denied_args = call(&mut socket, 5, "engine.hello", json!({ "extra": 1 })).await;
    assert_eq!(denied_args["error"]["code"], "E_INVALID");

    // A request with no id or no call is an error with a null id; the socket stays open.
    send(&mut socket, json!({ "call": "engine.hello" })).await;
    let answer = next(&mut socket).await.unwrap();
    assert_eq!((answer["id"].clone(), answer["error"]["code"].clone()), (Value::Null, json!("E_INVALID")));
    send(&mut socket, json!({ "id": 9 })).await;
    assert_eq!(next(&mut socket).await.unwrap()["error"]["code"], "E_INVALID");
    socket.send(Message::text("{not json")).await.unwrap();
    assert_eq!(next(&mut socket).await.unwrap()["error"]["code"], "E_INVALID");

    // Events: nothing before a subscription, then only the topics asked for.
    let bus = &f.server.engine.core().bus;
    bus.publish("repo.before", json!({ "n": 0 }));
    let repo_sub = call(&mut socket, 6, "bus.subscribe", json!({ "topics": ["repo.*"] })).await;
    assert_eq!(result(&repo_sub)["topics"], json!(["repo.*"]));
    let fs_sub = call(&mut socket, 7, "bus.subscribe", json!({ "topics": ["fs.changed"] })).await;
    assert_ne!(result(&repo_sub)["subscriptionId"], result(&fs_sub)["subscriptionId"]);
    bus.publish("git.changed", json!({ "skipped": true }));
    bus.publish("repo.mounted", json!({ "n": 1 }));
    bus.publish("fs.changed", json!({ "n": 2 }));
    bus.publish("fs.other", json!({ "skipped": true }));
    let first = next(&mut socket).await.unwrap();
    assert_eq!((first["event"].clone(), first["data"].clone()), (json!("repo.mounted"), json!({ "n": 1 })));
    let second = next(&mut socket).await.unwrap();
    assert_eq!((second["event"].clone(), second["data"].clone()), (json!("fs.changed"), json!({ "n": 2 })));
    assert!(second["seq"].as_u64().unwrap() > first["seq"].as_u64().unwrap());
    // The frame has the three fields of the protocol and nothing else (`to` never reaches the page).
    assert_eq!(second.as_object().unwrap().keys().cloned().collect::<std::collections::BTreeSet<_>>(), ["data", "event", "seq"].map(String::from).into());

    // Unsubscribe ends one subscription: its topic stops, the other stays.
    let closed = call(&mut socket, 8, "bus.unsubscribe", json!({ "subscriptionId": result(&fs_sub)["subscriptionId"] })).await;
    assert_eq!(result(&closed)["closed"], true);
    bus.publish("fs.changed", json!({ "skipped": true }));
    bus.publish("repo.unmounted", json!({ "n": 3 }));
    let third = next(&mut socket).await.unwrap();
    assert_eq!(third["event"], "repo.unmounted");
    f.server.stop().await;
}

#[tokio::test]
async fn each_socket_is_its_own_connection() {
    let f = fixture().await;
    let mut a = welcomed(&f).await;
    let mut b = welcomed(&f).await;
    let _ = call(&mut a, 1, "bus.subscribe", json!({ "topics": ["repo.*"] })).await;
    let _ = call(&mut b, 1, "bus.subscribe", json!({ "topics": ["fs.*"] })).await;
    // The limit of subscriptions is for each connection: b has used one, a can use all ten.
    for i in 2..=10 {
        let ok = call(&mut a, i, "bus.subscribe", json!({ "topics": [format!("x{i}.*")] })).await;
        assert_eq!(ok["ok"], json!(true), "{ok}");
    }
    let over = call(&mut a, 11, "bus.subscribe", json!({ "topics": ["x11.*"] })).await;
    assert_eq!(over["error"]["code"], "E_LIMIT");
    let still = call(&mut b, 2, "bus.subscribe", json!({ "topics": ["git.*"] })).await;
    assert_eq!(still["ok"], json!(true));
    let bus = &f.server.engine.core().bus;
    bus.publish("repo.mounted", json!({ "for": "a" }));
    bus.publish("fs.changed", json!({ "for": "b" }));
    assert_eq!(next(&mut a).await.unwrap()["data"]["for"], "a");
    assert_eq!(next(&mut b).await.unwrap()["data"]["for"], "b");
    f.server.stop().await;
}

#[tokio::test]
async fn closing_a_socket_disconnects_its_connection() {
    let f = fixture().await;
    let ended = Arc::new(AtomicUsize::new(0));
    let seen = ended.clone();
    f.server.engine.core().on_disconnect(move |_| {
        seen.fetch_add(1, Ordering::SeqCst);
    });
    let mut socket = welcomed(&f).await;
    let _ = call(&mut socket, 1, "engine.hello", json!({})).await;
    assert_eq!(ended.load(Ordering::SeqCst), 0);
    socket.close(None).await.unwrap();
    drop(socket);
    for _ in 0..100 {
        if ended.load(Ordering::SeqCst) == 1 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ended.load(Ordering::SeqCst), 1);

    // A socket that dies without a close frame ends its connection too.
    let socket = welcomed(&f).await;
    drop(socket);
    for _ in 0..100 {
        if ended.load(Ordering::SeqCst) == 2 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(ended.load(Ordering::SeqCst), 2);

    // A socket that was refused never was a connection.
    let port = f.server.port;
    let mut refused = connect(port, Some(&own_origin(port))).await.unwrap();
    send(&mut refused, json!({ "hello": { "token": "wrong" } })).await;
    assert!(next(&mut refused).await.is_none());
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(ended.load(Ordering::SeqCst), 2);
    f.server.stop().await;
}

#[tokio::test]
async fn host_calls_open_url_and_choose_next() {
    let f = fixture().await;
    let mut socket = welcomed(&f).await;

    // The dev server opens no link.
    let opened = call(&mut socket, 1, "app.openUrl", json!({ "url": "https://example.com/" })).await;
    assert_eq!(result(&opened), &json!({ "opened": false }));
    let bad = call(&mut socket, 2, "app.openUrl", json!({ "link": "https://example.com/" })).await;
    assert_eq!(bad["error"]["code"], "E_INVALID");

    // The folder chooser gives no folder until a test sets one.
    let none = call(&mut socket, 3, "repo.open", json!({})).await;
    assert_eq!(result(&none), &json!({ "repo": null, "created": false }));

    let _ = call(&mut socket, 4, "bus.subscribe", json!({ "topics": ["repo.*"] })).await;
    let project = f.path("project");
    let set = call(&mut socket, 5, "devserver.chooseNext", json!({ "path": project.to_string_lossy() })).await;
    assert_eq!(result(&set), &json!({}));
    let (open, events) = call_and_events(&mut socket, 6, "repo.open", json!({})).await;
    assert_eq!(result(&open)["created"], true);
    assert_eq!(result(&open)["repo"]["name"], "project");
    let repo_id = result(&open)["repo"]["id"].as_str().unwrap().to_owned();
    // The event of the new project came before the answer.
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["event"], "repo.mounted");
    assert_eq!(events[0]["data"]["repo"]["id"], repo_id.as_str());

    // The choice is used once.
    let again = call(&mut socket, 7, "repo.open", json!({})).await;
    assert_eq!(result(&again)["repo"], Value::Null);

    // dialog.folder uses the same chooser.
    let _ = call(&mut socket, 8, "devserver.chooseNext", json!({ "path": project.to_string_lossy() })).await;
    let dialog = call(&mut socket, 9, "dialog.folder", json!({})).await;
    assert_eq!(result(&dialog)["path"], project.to_string_lossy().as_ref());

    // A relative path is refused.
    let relative = call(&mut socket, 10, "devserver.chooseNext", json!({ "path": "project" })).await;
    assert_eq!(relative["error"]["code"], "E_INVALID");
    let extra = call(&mut socket, 11, "devserver.chooseNext", json!({ "path": "/tmp", "x": 1 })).await;
    assert_eq!(extra["error"]["code"], "E_INVALID");

    let list = call(&mut socket, 12, "repo.list", json!({})).await;
    assert_eq!(result(&list)["repos"].as_array().unwrap().len(), 1);
    f.server.stop().await;
}

#[tokio::test]
async fn confirms_are_no_unless_allowed() {
    for allow in [false, true] {
        let f = fixture_with(allow, Some("project")).await;
        let mut socket = welcomed(&f).await;
        let list = call(&mut socket, 1, "repo.list", json!({})).await;
        let repo_id = result(&list)["repos"][0]["id"].as_str().unwrap().to_owned();
        let asked = call(&mut socket, 2, "repo.allow", json!({ "repoId": repo_id, "scope": "write" })).await;
        if allow {
            assert_eq!(result(&asked)["access"]["write"], true);
        } else {
            assert_eq!(asked["error"]["code"], "E_CONFIRM_DENIED");
            let access = call(&mut socket, 3, "repo.access", json!({ "repoId": repo_id })).await;
            assert_eq!(result(&access)["access"][0]["write"], false);
        }
        f.server.stop().await;
    }
}

#[tokio::test]
async fn the_dialogs_that_were_asked_are_listed_for_a_test() {
    for allow in [false, true] {
        let f = fixture_with(allow, Some("project")).await;
        let mut socket = welcomed(&f).await;
        let none = call(&mut socket, 1, "devserver.dialogs", json!({})).await;
        assert_eq!(result(&none), &json!({ "dialogs": [] }));
        let list = call(&mut socket, 2, "repo.list", json!({})).await;
        let repo_id = result(&list)["repos"][0]["id"].as_str().unwrap().to_owned();
        let _ = call(&mut socket, 3, "repo.allow", json!({ "repoId": repo_id, "scope": "write" })).await;
        // The dialog is listed whether the answer was yes or no.
        let asked = call(&mut socket, 4, "devserver.dialogs", json!({})).await;
        let dialogs = result(&asked)["dialogs"].as_array().unwrap();
        assert_eq!(dialogs.len(), 1, "{dialogs:?}");
        assert!(dialogs[0]["title"].is_string() && dialogs[0]["message"].is_string() && dialogs[0]["action"].is_string());
        let extra = call(&mut socket, 5, "devserver.dialogs", json!({ "x": 1 })).await;
        assert_eq!(extra["error"]["code"], "E_INVALID");
        f.server.stop().await;
    }
}

#[tokio::test]
async fn a_test_gives_a_consent_and_a_secret_with_no_dialog() {
    let f = fixture_with(false, Some("project")).await;
    let mut socket = welcomed(&f).await;
    let list = call(&mut socket, 1, "repo.list", json!({})).await;
    let repo_id = result(&list)["repos"][0]["id"].as_str().unwrap().to_owned();
    // With no --allow the dialog is a no ...
    let asked = call(&mut socket, 2, "repo.allow", json!({ "repoId": repo_id, "scope": "shell" })).await;
    assert_eq!(asked["error"]["code"], "E_CONFIRM_DENIED");
    // ... and the hook gives the consent anyway, and the screens hear of it.
    let _ = call(&mut socket, 3, "bus.subscribe", json!({ "topics": ["repo.*", "secret.*"] })).await;
    let (granted, events) = call_and_events(&mut socket, 4, "devserver.grant", json!({ "repoId": repo_id, "scope": "shell" })).await;
    assert_eq!(result(&granted)["access"]["shell"], true);
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["event"], "repo.access");
    let bad = call(&mut socket, 5, "devserver.grant", json!({ "repoId": "nope", "scope": "shell" })).await;
    assert_eq!(bad["error"]["code"], "E_INVALID");
    let bad = call(&mut socket, 6, "devserver.grant", json!({ "repoId": repo_id, "scope": "root" })).await;
    assert_eq!(bad["error"]["code"], "E_INVALID");
    // A secret goes in the vault with no dialog. A second one with the same name only sets it again, and a bad name is refused.
    let (set, events) = call_and_events(&mut socket, 7, "devserver.secret", json!({ "name": "shop.token", "value": "abcdef123456" })).await;
    assert_eq!(result(&set), &json!({ "name": "shop.token" }));
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0]["event"], "secret.changed");
    assert!(!events[0].to_string().contains("abcdef123456"));
    let bad = call(&mut socket, 8, "devserver.secret", json!({ "name": "Bad Name", "value": "abcdef123456" })).await;
    assert_eq!(bad["error"]["code"], "E_INVALID");
    // The secret is there: adding the name again is a conflict (a screen never changes a secret).
    let again = call(&mut socket, 9, "secret.add", json!({ "name": "shop.token", "value": "abcdef123456" })).await;
    assert_eq!(again["error"]["code"], "E_CONFLICT");
    f.server.stop().await;
}

/// The test hooks reach the modules: a kernel spec that only the hooks name, a VS Code program that only
/// the hooks name, and a fake language server before the built-in ones.
#[tokio::test]
async fn test_hooks_set_the_options_of_the_modules() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(&dist).unwrap();
    std::fs::write(dist.join("index.html"), "<!doctype html>").unwrap();
    std::fs::create_dir_all(dir.path().join("home")).unwrap();
    std::fs::create_dir_all(dir.path().join("project")).unwrap();
    // A kernel spec in a folder that only the hooks name.
    let kernels = dir.path().join("jupyter");
    std::fs::create_dir_all(kernels.join("kernels/fakepy")).unwrap();
    std::fs::write(
        kernels.join("kernels/fakepy/kernel.json"),
        r#"{"argv":["/bin/sh","-c","true","{connection_file}"],"display_name":"Fake Python","language":"python"}"#,
    )
    .unwrap();
    // A VS Code program in a folder that only the hooks name.
    let bin = dir.path().join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::write(bin.join("openvscode-server"), "#!/bin/sh\necho 9.9.9\n").unwrap();
    std::fs::set_permissions(bin.join("openvscode-server"), std::fs::Permissions::from_mode(0o755)).unwrap();
    // A stand-in for Claude Code: it only says its version. No other assistant program is found.
    std::fs::write(bin.join("claude"), "#!/bin/sh\necho '2.1.330 (Claude Code)'\n").unwrap();
    std::fs::set_permissions(bin.join("claude"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let hooks = Hooks::parse(
        &json!({
            "lsp": {
                "extraServers": [{ "id": "fake-java", "language": "java", "label": "Fake Java", "program": "fake-lsp", "args": ["x.mjs"] }],
                "locator": { "userHome": dir.path().join("home"), "home": dir.path().join("data"), "env": {}, "find": { "fake-lsp": "/bin/sh" }, "javaDirs": [], "brewPrefixes": [], "applications": [], "toolsDirs": [] }
            },
            "jupyter": { "specEnv": { "home": dir.path().join("home"), "path": [], "jupyterDataDir": kernels } },
            "net": { "vscode": { "searchDirs": [bin], "codePaths": [] } },
            "assist": { "home": dir.path().join("home"), "claude": bin.join("claude"), "pathVar": "", "onlyPath": true }
        })
        .to_string(),
    )
    .unwrap();
    let server = start_with(
        Config {
            dist,
            data_dir: dir.path().join("data"),
            home: dir.path().join("home"),
            port: 0,
            allow: true,
            folder: Some(dir.path().join("project")),
            tsc: None,
        },
        hooks,
    )
    .await
    .unwrap();
    let f = Fixture { dir, server };
    let mut socket = welcomed(&f).await;
    let list = call(&mut socket, 1, "repo.list", json!({})).await;
    let repo_id = result(&list)["repos"][0]["id"].as_str().unwrap().to_owned();

    let specs = call(&mut socket, 2, "jupyter.specs", json!({ "repoId": repo_id })).await;
    let names: Vec<&str> = result(&specs)["specs"].as_array().unwrap().iter().map(|s| s["displayName"].as_str().unwrap()).collect();
    assert_eq!(names, ["Fake Python"], "{specs}");

    let programs = call(&mut socket, 3, "vscode.programs", json!({})).await;
    let found = result(&programs)["programs"].as_array().unwrap();
    assert_eq!(found.len(), 1, "{programs}");
    assert_eq!(found[0]["kind"], "openvscode-server");
    assert_eq!(found[0]["version"], "9.9.9");

    // The fake server is the language server of Java: it is looked for by its name with the finder of the hooks.
    std::fs::write(f.path("project/Main.java"), "class Main {}\n").unwrap();
    let status = call(&mut socket, 4, "lsp.status", json!({ "repoId": repo_id })).await;
    let java = result(&status)["languages"].as_array().unwrap().iter().find(|l| l["language"] == "java").cloned().unwrap();
    assert_eq!(java["server"], "fake-java");
    assert_eq!(java["found"]["from"], "/bin/sh");

    // The assistants: Claude Code is the stand-in, and no program of this computer is found for the others.
    let providers = call(&mut socket, 5, "assist.providers", json!({})).await;
    let all = result(&providers)["providers"].as_array().unwrap();
    let by = |id: &str| all.iter().find(|p| p["id"] == id).unwrap_or_else(|| panic!("no provider {id}: {providers}"));
    assert_eq!(by("claude")["installed"], true, "{providers}");
    assert_eq!(by("claude")["path"], bin.join("claude").to_string_lossy().as_ref());
    assert_eq!(by("chatgpt")["installed"], false, "{providers}");
    assert_eq!(by("antigravity")["installed"], false, "{providers}");
    f.server.stop().await;
}

/// A test stops the dev server with SIGTERM (e2e/harness.ts): the language servers, kernels and shells that
/// the modules started must go with it, not stay behind (a process with no terminal does not end by itself).
#[tokio::test]
async fn sigterm_stops_the_processes_that_the_modules_started() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};
    let dir = tempfile::tempdir().unwrap();
    let dist = dir.path().join("dist");
    std::fs::create_dir_all(&dist).unwrap();
    std::fs::write(dist.join("index.html"), "<!doctype html>").unwrap();
    std::fs::create_dir_all(dir.path().join("home")).unwrap();
    std::fs::create_dir_all(dir.path().join("project")).unwrap();
    std::fs::write(dir.path().join("project/Main.java"), "class Main {}\n").unwrap();
    // A fake language server for Java: a program that says its process id in a file, and then waits.
    let pid_file = dir.path().join("server.pid");
    let hooks = dir.path().join("hooks.json");
    std::fs::write(
        &hooks,
        json!({
            "lsp": {
                "extraServers": [{ "id": "waiting-java", "language": "java", "label": "Waiting Java", "program": "/bin/sh",
                                   "args": ["-c", format!("echo $$ > '{}'; exec sleep 1000", pid_file.display())] }],
                "locator": { "userHome": dir.path().join("home"), "home": dir.path().join("data"), "env": {}, "javaDirs": [], "brewPrefixes": [], "applications": [], "toolsDirs": [] }
            }
        })
        .to_string(),
    )
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_enigma-devserver"))
        .arg("--dist")
        .arg(&dist)
        .arg("--data-dir")
        .arg(dir.path().join("data"))
        .arg("--home")
        .arg(dir.path().join("home"))
        .arg("--folder")
        .arg(dir.path().join("project"))
        .arg("--test-hooks")
        .arg(&hooks)
        .arg("--allow")
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    // A failed assert below must not leave the server behind.
    struct Reap(Option<std::process::Child>);
    impl Drop for Reap {
        fn drop(&mut self) {
            if let Some(mut c) = self.0.take() {
                let _ = c.kill();
                let _ = c.wait();
            }
        }
    }
    let mut line = String::new();
    BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
    let pid = child.id();
    let mut reap = Reap(Some(child));
    let ready: Value = serde_json::from_str(line.trim()).unwrap();
    let port = ready["port"].as_u64().unwrap() as u16;
    let mut socket = connect(port, Some(&own_origin(port))).await.unwrap();
    send(&mut socket, json!({ "hello": { "token": ready["token"] } })).await;
    assert_eq!(next(&mut socket).await.unwrap(), json!({ "hello": { "ok": true } }));

    let list = call(&mut socket, 1, "repo.list", json!({})).await;
    let repo_id = result(&list)["repos"][0]["id"].as_str().unwrap().to_owned();
    let _ = call(&mut socket, 2, "devserver.grant", json!({ "repoId": repo_id, "scope": "write" })).await;
    send(&mut socket, json!({ "id": 3, "call": "lsp.open", "args": { "repoId": repo_id, "path": "Main.java", "text": "class Main {}\n" } })).await;
    let mut server = None;
    for _ in 0..100 {
        if let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|t| t.trim().parse::<i32>().ok()) {
            server = Some(pid);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let server = server.expect("the language server did not start");
    let alive = |pid: i32| Command::new("kill").args(["-0", &pid.to_string()]).stderr(Stdio::null()).status().unwrap().success();
    assert!(alive(server));

    // SIGTERM: the dev server ends, and the language server goes with it.
    assert!(Command::new("kill").args(["-TERM", &pid.to_string()]).status().unwrap().success());
    let mut child = reap.0.take().unwrap();
    let ended = tokio::task::spawn_blocking(move || child.wait()).await.unwrap().unwrap();
    assert!(ended.success(), "{ended:?}");
    let mut gone = false;
    for _ in 0..60 {
        if !alive(server) {
            gone = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    if !gone {
        let _ = Command::new("kill").args(["-KILL", &server.to_string()]).status();
    }
    assert!(gone, "the language server is still there after SIGTERM");
}

#[tokio::test]
async fn the_folder_argument_opens_a_project_at_the_start() {
    let f = fixture_with(false, Some("project")).await;
    let mut socket = welcomed(&f).await;
    let list = call(&mut socket, 1, "repo.list", json!({})).await;
    let repos = result(&list)["repos"].as_array().unwrap().clone();
    assert_eq!(repos.len(), 1);
    assert_eq!(repos[0]["name"], "project");
    // It is the project that Moss shows at its start.
    let ready = call(&mut socket, 2, "app.ready", json!({})).await;
    assert_eq!(result(&ready)["open"]["repoId"], repos[0]["id"]);
    f.server.stop().await;
}

#[tokio::test]
async fn needs_a_dist_with_an_index_and_a_folder_that_exists() {
    let dir = tempfile::tempdir().unwrap();
    let config = |dist: &Path, folder: Option<PathBuf>| Config {
        dist: dist.to_path_buf(),
        data_dir: dir.path().join("data"),
        home: dir.path().join("home"),
        port: 0,
        allow: false,
        folder,
        tsc: None,
    };
    let empty = dir.path().join("empty");
    std::fs::create_dir(&empty).unwrap();
    let err = start(config(&empty, None)).await.err().expect("a dist with no index.html must fail");
    assert!(err.to_string().contains("index.html"), "{err}");

    std::fs::write(empty.join("index.html"), "x").unwrap();
    assert!(start(config(&empty, Some(dir.path().join("nothing")))).await.is_err());
}
