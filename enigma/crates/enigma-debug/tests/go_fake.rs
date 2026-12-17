//! The Go adapter against a fake Delve: a script that prints its port, and a DAP server in this
//! test. (Delve is not on every computer. A real Delve test runs when `dlv` and `go` are there.)

mod common;
use common::{Kit, var};
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

async fn read_frame(s: &mut TcpStream) -> Option<Value> {
    let mut head = Vec::new();
    let mut b = [0u8; 1];
    while !head.ends_with(b"\r\n\r\n") {
        s.read_exact(&mut b).await.ok()?;
        head.push(b[0]);
    }
    let text = String::from_utf8_lossy(&head).to_ascii_lowercase();
    let len: usize = text.lines().find_map(|l| l.strip_prefix("content-length:")).and_then(|v| v.trim().parse().ok())?;
    let mut body = vec![0u8; len];
    s.read_exact(&mut body).await.ok()?;
    serde_json::from_slice(&body).ok()
}

async fn send(s: &mut TcpStream, v: Value) {
    let body = v.to_string();
    s.write_all(format!("Content-Length: {}\r\n\r\n{body}", body.len()).as_bytes()).await.unwrap();
}

/// The fake Delve: it answers the requests of a debugger, and notes what it was asked.
async fn fake_delve(listener: TcpListener, root: String, seen: Arc<Mutex<Vec<Value>>>) {
    let (mut s, _) = listener.accept().await.unwrap();
    let mut seq = 1000;
    while let Some(req) = read_frame(&mut s).await {
        seen.lock().unwrap().push(req.clone());
        let command = req["command"].as_str().unwrap_or("").to_owned();
        let args = req["arguments"].clone();
        let mut body = json!({});
        match command.as_str() {
            "initialize" => body = json!({ "exceptionBreakpointFilters": [{ "filter": "panic", "label": "Panic" }] }),
            "setBreakpoints" => {
                let lines = args["breakpoints"].as_array().unwrap().iter().map(|b| json!({ "verified": true, "line": b["line"] })).collect::<Vec<_>>();
                body = json!({ "breakpoints": lines });
            }
            "threads" => body = json!({ "threads": [{ "id": 1, "name": "main" }, { "id": 2, "name": "gc" }] }),
            "stackTrace" => {
                body = json!({ "stackFrames": [
                    { "id": 1000, "name": "main.add", "source": { "path": format!("{root}/main.go") }, "line": 7, "column": 2 },
                    { "id": 1001, "name": "runtime.main", "source": { "path": "/usr/local/go/src/runtime/proc.go" }, "line": 250, "column": 1 },
                ] })
            }
            "scopes" => body = json!({ "scopes": [{ "name": "Locals", "variablesReference": 1001, "expensive": false }, { "name": "Globals", "variablesReference": 1002, "expensive": true }] }),
            "variables" => {
                body = json!({ "variables": [
                    { "name": "a", "value": "2", "type": "int", "variablesReference": 0 },
                    { "name": "xs", "value": "[]int len: 2, cap: 2, [1,2]", "type": "[]int", "variablesReference": 1003 },
                ] })
            }
            "evaluate" => body = json!({ "result": "20", "type": "int", "variablesReference": 0 }),
            _ => {}
        }
        seq += 1;
        send(&mut s, json!({ "seq": seq, "type": "response", "request_seq": req["seq"], "success": true, "command": command, "body": body })).await;
        let event = |name: &str, body: Value| json!({ "seq": 0, "type": "event", "event": name, "body": body });
        match command.as_str() {
            "launch" => send(&mut s, event("initialized", json!({}))).await,
            "configurationDone" => send(&mut s, event("stopped", json!({ "reason": "breakpoint", "threadId": 1, "allThreadsStopped": true }))).await,
            "next" | "stepIn" | "stepOut" => send(&mut s, event("stopped", json!({ "reason": "step", "threadId": 1 }))).await,
            "continue" => {
                send(&mut s, event("output", json!({ "category": "stdout", "output": "done\n" }))).await;
                send(&mut s, event("exited", json!({ "exitCode": 3 }))).await;
                send(&mut s, event("terminated", json!({}))).await;
            }
            "disconnect" => return,
            _ => {}
        }
    }
}

#[tokio::test]
async fn debugs_a_go_program_through_delve_dap() {
    let kit = Kit::new().await;
    kit.put("go.mod", "module shop\n\ngo 1.22\n");
    kit.put("main.go", "package main\n\nfunc add(a, b int) int {\n\treturn a + b\n}\n\nfunc main() {\n\t_ = add(2, 3)\n}\n");
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    tokio::spawn(fake_delve(listener, kit.root().to_string_lossy().into_owned(), seen.clone()));
    // The fake tools: `dlv` prints the port of the fake server, and `go` exists.
    let bin = tempfile::tempdir().unwrap();
    for (name, text) in [
        ("dlv", format!("#!/bin/sh\necho \"DAP server listening at: 127.0.0.1:{port}\"\nexec sleep 120\n")),
        ("go", "#!/bin/sh\nexit 0\n".to_owned()),
    ] {
        let p = bin.path().join(name);
        std::fs::write(&p, text).unwrap();
        std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    }
    // SAFETY: this test process runs only this test.
    unsafe { std::env::set_var("PATH", format!("{}:{}", bin.path().display(), std::env::var("PATH").unwrap_or_default())) };

    let t = kit.ok("debug.targets", json!({ "repoId": kit.id() })).await;
    assert_eq!(t["targets"][0], json!({ "language": "go", "program": ".", "label": "a main package" }));
    assert_eq!(t["tools"]["go"], true);

    let id = kit
        .start(json!({ "repoId": kit.id(), "language": "go", "mode": "debug", "program": ".", "breakpoints": { "main.go": [{ "line": 4 }] }, "exceptions": "uncaught" }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["reason"], "breakpoint");
    assert_eq!((p["file"].as_str(), p["line"].as_i64()), (Some("main.go"), Some(7)));
    assert_eq!(var(&p["values"], "a")["value"], "2");
    let stack = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": 1 })).await;
    assert_eq!(stack["frames"][0]["internal"], false);
    // The runtime of Go is outside the project: no file, folded.
    assert!(stack["frames"][1]["file"].is_null());
    assert_eq!(stack["frames"][1]["internal"], true);
    assert!(!stack.to_string().contains("/usr/local/go"));
    let scopes = kit.ok("debug.scopes", json!({ "repoId": kit.id(), "id": id, "frameId": 1000 })).await;
    assert_eq!(scopes["scopes"][1]["expensive"], true);
    let vars = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": 1001 })).await;
    assert_eq!(var(&vars["variables"], "xs")["ref"], 1003);
    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": 1000, "expression": "a * 10" })).await;
    assert_eq!((v["variable"]["value"].as_str(), v["variable"]["type"].as_str()), (Some("20"), Some("int")));
    let th = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(th["threads"].as_array().unwrap().len(), 2);
    assert_eq!(th["threads"][0]["state"], "paused");
    let m = kit.ok("debug.metrics", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(m["metrics"]["threads"], 2.0);
    // Input to a Go program needs a terminal.
    assert_eq!(kit.call("debug.input", json!({ "repoId": kit.id(), "id": id, "text": "x" })).await.unwrap_err().code, "E_UNAVAILABLE");

    kit.control(&id, "next").await;
    let p2 = kit.wait_pause(&id, 2).await;
    assert_eq!(p2["reason"], "step");
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 3);
    assert!(kit.output(&id, "stdout").contains("done"));

    // What the engine asked of Delve: the package folder, a clean environment, the filters.
    let seen = seen.lock().unwrap();
    let launch = seen.iter().find(|r| r["command"] == "launch").unwrap();
    assert_eq!(launch["arguments"]["program"], kit.root().to_string_lossy().as_ref());
    assert_eq!(launch["arguments"]["env"]["GOPROXY"], "off");
    assert_eq!(launch["arguments"]["env"]["GOTOOLCHAIN"], "local");
    assert!(launch["arguments"]["env"].get("AWS_SECRET_ACCESS_KEY").is_none());
    let ex = seen.iter().find(|r| r["command"] == "setExceptionBreakpoints").unwrap();
    assert_eq!(ex["arguments"]["filters"], json!(["panic"]));
    let sb = seen.iter().find(|r| r["command"] == "setBreakpoints").unwrap();
    assert_eq!(sb["arguments"]["source"]["path"], format!("{}/main.go", kit.root().display()));
}
