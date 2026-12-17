//! A tiny language server for the tests. It speaks LSP over stdio.
//!
//! It answers with file URLs on purpose (inside the project, outside it, and a
//! key that looks like a path of Enigma), so the tests can see how Enigma changes
//! them. It writes what it sees in the file of the environment variable FAKE_LOG.

use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{BufRead, Read, Write};

fn log(line: &str) {
    if let Ok(path) = std::env::var("FAKE_LOG")
        && let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path)
    {
        let _ = writeln!(f, "{line}");
    }
}

fn send(message: Value) {
    let mut message = message;
    message["jsonrpc"] = json!("2.0");
    let body = serde_json::to_vec(&message).unwrap_or_default();
    let mut out = std::io::stdout().lock();
    let _ = write!(out, "Content-Length: {}\r\n\r\n", body.len());
    let _ = out.write_all(&body);
    let _ = out.flush();
}

fn range(line: u64, a: u64, b: u64) -> Value {
    json!({ "start": { "line": line, "character": a }, "end": { "line": line, "character": b } })
}

fn diag(uri: &str, message: &str) {
    send(json!({
        "method": "textDocument/publishDiagnostics",
        "params": { "uri": uri, "diagnostics": [{ "range": range(0, 0, 3), "severity": 1, "message": message, "source": "fake", "code": 7 }] },
    }));
}

/// The file URL next to another one.
fn sibling(uri: &str, name: &str) -> String {
    match uri.rfind('/') {
        Some(i) => format!("{}{name}", &uri[..=i]),
        None => name.to_owned(),
    }
}

/// The file that a signal handler writes in: its descriptor, made before the signal.
static LOG_FD: std::sync::atomic::AtomicI32 = std::sync::atomic::AtomicI32::new(-1);

extern "C" fn on_term(_signal: libc::c_int) {
    // Only what a signal handler may do: write a line, and end.
    let fd = LOG_FD.load(std::sync::atomic::Ordering::Relaxed);
    let line = b"sigterm\n";
    unsafe {
        if fd >= 0 {
            libc::write(fd, line.as_ptr().cast(), line.len());
        }
        libc::_exit(0);
    }
}

fn main() {
    // FAKE_STUBBORN=term: "exit" is ignored, SIGTERM ends the server. FAKE_STUBBORN=kill: SIGTERM is ignored too.
    let stubborn = std::env::var("FAKE_STUBBORN").unwrap_or_default();
    if !stubborn.is_empty() {
        use std::os::fd::IntoRawFd;
        if let Ok(path) = std::env::var("FAKE_LOG")
            && let Ok(f) = std::fs::OpenOptions::new().create(true).append(true).open(path)
        {
            LOG_FD.store(f.into_raw_fd(), std::sync::atomic::Ordering::Relaxed);
        }
        unsafe {
            libc::signal(libc::SIGTERM, if stubborn == "kill" { libc::SIG_IGN } else { on_term as *const () as libc::sighandler_t });
        }
    }
    log(&format!("start cwd={}", std::env::current_dir().map(|p| p.display().to_string()).unwrap_or_default()));
    let mut init: Value = Value::Null;
    let mut asked = false;
    let mut texts: HashMap<String, String> = HashMap::new();
    let stdin = std::io::stdin();
    let mut input = stdin.lock();
    loop {
        // The head of a frame.
        let mut length = 0usize;
        loop {
            let mut line = String::new();
            match input.read_line(&mut line) {
                Ok(0) | Err(_) => {
                    log("stdin closed");
                    return;
                }
                Ok(_) => {}
            }
            let line = line.trim_end();
            if line.is_empty() {
                break;
            }
            if let Some(v) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                length = v.trim().parse().unwrap_or(0);
            }
        }
        let mut body = vec![0u8; length];
        if input.read_exact(&mut body).is_err() {
            return;
        }
        let Ok(m) = serde_json::from_slice::<Value>(&body) else { continue };
        let method = m["method"].as_str().unwrap_or("").to_owned();
        let id = m.get("id").cloned().filter(|v| !v.is_null());
        let params = m["params"].clone();
        let uri = params["textDocument"]["uri"].as_str().unwrap_or("").to_owned();
        if method.is_empty() {
            // The answers of the client to our questions.
            let what = match m["id"].as_str() {
                Some("srv-edit") => "applyEdit",
                Some("srv-cfg") => "configuration",
                Some("srv-folders") => "folders",
                _ => continue,
            };
            if let Some(u) = texts.keys().next() {
                diag(u, &format!("{what} {}", m["result"]));
            }
            continue;
        }
        match (method.as_str(), id) {
            ("initialize", Some(id)) => {
                log(&format!("initialize client={}", params["clientInfo"]["name"].as_str().unwrap_or("")));
                init = params;
                let mut can = json!({
                    "hoverProvider": true, "definitionProvider": true, "textDocumentSync": 1,
                    "renameProvider": { "prepareProvider": true }, "callHierarchyProvider": true,
                });
                if std::env::var("FAKE_ASK").is_ok() {
                    can["diagnosticProvider"] = json!({ "interFileDependencies": true, "workspaceDiagnostics": false });
                }
                send(json!({ "id": id, "result": { "capabilities": can } }));
            }
            ("initialized", None) => log("initialized"),
            ("textDocument/didOpen", None) => {
                let doc = &params["textDocument"];
                let text = doc["text"].as_str().unwrap_or("").to_owned();
                texts.insert(uri.clone(), text.clone());
                log(&format!("didOpen {} lang={} v={}", doc["uri"].as_str().unwrap_or(""), doc["languageId"].as_str().unwrap_or(""), doc["version"]));
                diag(
                    &uri,
                    &format!(
                        "opened {} client={} root={} folder={}",
                        text.len(),
                        init["clientInfo"]["name"].as_str().unwrap_or(""),
                        init["rootUri"].as_str().unwrap_or(""),
                        init["workspaceFolders"][0]["name"].as_str().unwrap_or(""),
                    ),
                );
                if text.contains("CRASH") {
                    log("crash");
                    std::process::exit(3);
                }
                // The server asks its client: a change of files must be refused, and the settings are asked.
                send(json!({ "id": "srv-edit", "method": "workspace/applyEdit", "params": { "edit": { "changes": {} } } }));
                send(json!({ "id": "srv-cfg", "method": "workspace/configuration", "params": { "items": [{ "section": "fake" }, { "section": "other" }] } }));
                send(json!({ "id": "srv-folders", "method": "workspace/workspaceFolders" }));
            }
            ("textDocument/didChange", None) => {
                let version = params["textDocument"]["version"].clone();
                let text = params["contentChanges"][0]["text"].as_str().unwrap_or("").to_owned();
                log(&format!("didChange v={version}"));
                diag(&uri, &format!("changed v{version} len={}", text.len()));
                texts.insert(uri, text);
            }
            ("textDocument/didClose", None) => {
                log("didClose");
                texts.remove(&uri);
            }
            // The first question comes too early: the client has to ask again.
            ("textDocument/diagnostic", Some(id)) if !asked => {
                asked = true;
                send(json!({ "id": id, "error": { "code": -32802, "message": "busy" } }));
            }
            ("textDocument/diagnostic", Some(id)) => {
                let len = texts.get(&uri).map_or(0, String::len);
                send(json!({ "id": id, "result": { "kind": "full", "items": [{ "range": range(0, 0, 2), "severity": 2, "message": format!("asked len={len}") }] } }));
            }
            ("textDocument/hover", Some(id)) => {
                let p = &params["position"];
                send(json!({ "id": id, "result": { "contents": { "kind": "markdown", "value": format!("hover at {}:{} uri={uri}", p["line"], p["character"]) } } }));
            }
            ("textDocument/definition", Some(id)) => send(json!({ "id": id, "result": [
                { "uri": sibling(&uri, "other.fake"), "range": range(1, 0, 4) },
                { "targetUri": "file:///usr/lib/types/outside.d.fake", "targetRange": range(0, 0, 1), "targetSelectionRange": range(0, 0, 1) },
                // A server that names a path itself: Enigma must not take it as a checked path.
                { "uri": "file:///usr/lib/types/x.fake", "path": "../../etc/passwd", "range": range(0, 0, 1) },
            ] })),
            ("textDocument/rename", Some(id)) => {
                let new_name = params["newName"].as_str().unwrap_or("").to_owned();
                let edit = json!([{ "range": range(0, 0, 3), "newText": new_name }]);
                send(json!({ "id": id, "result": {
                    "changes": { uri.clone(): edit.clone(), sibling(&uri, "Helper.fake"): edit.clone(), "file:///etc/hosts": edit.clone() },
                    "documentChanges": [
                        { "textDocument": { "uri": uri, "version": null }, "edits": edit.clone() },
                        { "textDocument": { "uri": "file:///etc/hosts", "version": null }, "edits": edit },
                        { "kind": "rename", "oldUri": uri, "newUri": sibling(&uri, "Renamed.fake") },
                        { "kind": "rename", "oldUri": uri, "newUri": "file:///tmp/Moved.fake" },
                    ],
                } }));
            }
            ("workspace/symbol", Some(id)) => send(json!({ "id": id, "result": [
                { "name": params["query"].as_str().unwrap_or(""), "kind": 12, "location": { "uri": init["rootUri"].as_str().map(|r| format!("{r}/sym.fake")).unwrap_or_default(), "range": range(0, 0, 1) } },
            ] })),
            ("callHierarchy/incomingCalls", Some(id)) => {
                // What the server got in the item: the file URL that Enigma made from the path.
                let item = &params["item"];
                send(json!({ "id": id, "result": [{
                    "from": { "name": "caller", "kind": 12, "uri": item["uri"], "range": range(0, 0, 1), "selectionRange": range(0, 0, 1),
                              "seen": { "uri": item["uri"] }, "data": item["data"] },
                    "fromRanges": [],
                }] }));
            }
            ("codeAction/resolve", Some(id)) => {
                send(json!({ "id": id, "result": { "title": params["title"], "edit": { "changes": { params["edit"]["uri"].as_str().unwrap_or(""): [] } }, "seen": { "uri": params["edit"]["uri"] } } }));
            }
            ("shutdown", Some(id)) => {
                log("shutdown");
                send(json!({ "id": id, "result": null }));
            }
            ("exit", None) if !stubborn.is_empty() => log("exit ignored"),
            ("exit", None) => {
                log("exit");
                std::process::exit(0);
            }
            (_, Some(id)) => send(json!({ "id": id, "error": { "code": -32601, "message": "no" } })),
            _ => {}
        }
    }
}
