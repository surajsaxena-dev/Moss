//! A run with the adapter of an extension: this test holds the adapter, on the other side of two channels.

mod common;
use common::Kit;
use enigma_core::{EngineError, Result};
use enigma_debug::manager::StartOptions;
use enigma_debug::types::{ExceptionMode, Given, Language, Mode};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};

struct Adapter {
    ready: oneshot::Sender<Result<Value>>,
    to: mpsc::UnboundedSender<Value>,
    from: mpsc::UnboundedReceiver<Value>,
}

fn adapter() -> (Given, Adapter) {
    let (ready, config) = oneshot::channel();
    let (to, from) = mpsc::unbounded_channel();
    let (out, back) = mpsc::unbounded_channel();
    let ready_later = Box::pin(async move { config.await.unwrap_or_else(|_| Err(EngineError::unavailable("The extension is gone."))) });
    (Given { kind: "toy".into(), ready: ready_later, to, from: back }, Adapter { ready, to: out, from })
}

async fn start(kit: &Kit, given: Given) -> String {
    let options = StartOptions {
        repo: kit.repo.clone(),
        conn: kit.conn.id,
        language: Language::Extension,
        mode: Mode::Debug,
        program: "Toy run".into(),
        module: false,
        project: None,
        stop_on_entry: false,
        watch: false,
        breakpoints: [("a.toy".to_owned(), vec![serde_json::from_value(json!({ "line": 2 })).unwrap()])].into(),
        exceptions: ExceptionMode::Uncaught,
    };
    kit.debugger.debug.start(options, Some(given)).await.unwrap().id
}

fn event(name: &str, body: Value) -> Value {
    json!({ "seq": 0, "type": "event", "event": name, "body": body })
}

fn answer(to: &Value, body: Value) -> Value {
    json!({ "seq": 0, "type": "response", "request_seq": to["seq"], "success": true, "command": to["command"], "body": body })
}

#[tokio::test]
async fn an_adapter_that_answers_the_start_only_when_the_program_runs() {
    let kit = Kit::new().await;
    kit.put("a.toy", "one\ntwo\n");
    let (given, mut a) = adapter();
    let id = start(&kit, given).await;
    let info = kit.wait_state(&id, "building").await;
    assert_eq!((info["language"].as_str(), info["debugger"].as_str(), info["program"].as_str()), (Some("extension"), Some("toy"), Some("Toy run")));
    // The output of a task shows while it builds.
    a.to.send(event("output", json!({ "category": "console", "output": "cc a.toy\n" }))).unwrap();
    while !kit.output(&id, "console").contains("cc a.toy") {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    let file = kit.path("a.toy").to_string_lossy().into_owned();
    a.ready.send(Ok(json!({ "type": "toy", "request": "launch", "name": "Toy run", "program": file }))).unwrap();
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    let heard = seen.clone();
    tokio::spawn(async move {
        let mut launch = Value::Null;
        while let Some(m) = a.from.recv().await {
            heard.lock().unwrap().push(m.clone());
            let filters = json!([{ "filter": "raised" }, { "filter": "uncaught" }, { "filter": "odd", "default": true }]);
            match m["command"].as_str().unwrap() {
                "initialize" => a.to.send(answer(&m, json!({ "supportsConfigurationDoneRequest": true, "exceptionBreakpointFilters": filters }))).unwrap(),
                "launch" => {
                    launch = m;
                    a.to.send(event("initialized", json!({}))).unwrap();
                }
                "configurationDone" => {
                    a.to.send(answer(&m, json!({}))).unwrap();
                    a.to.send(answer(&launch, json!({}))).unwrap();
                    // A process that the adapter names is not one that Enigma may stop.
                    a.to.send(event("process", json!({ "systemProcessId": 1 }))).unwrap();
                    a.to.send(event("stopped", json!({ "reason": "breakpoint", "threadId": 7 }))).unwrap();
                }
                "stackTrace" => a.to.send(answer(&m, json!({ "stackFrames": [{ "id": 1, "name": "main", "source": { "path": file }, "line": 2, "column": 1 }] }))).unwrap(),
                "disconnect" => return,
                _ => a.to.send(answer(&m, json!({}))).unwrap(),
            }
        }
    });
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!((p["reason"].as_str(), p["file"].as_str(), p["line"].as_i64()), (Some("breakpoint"), Some("a.toy"), Some(2)));
    assert!(kit.info(&id).await["pid"].is_null());
    kit.ok("debug.stop", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(kit.info(&id).await["state"], "ended");
    let seen = seen.lock().unwrap();
    let ask = |c: &str| seen.iter().find(|m| m["command"] == c).unwrap()["arguments"].clone();
    let order: Vec<&str> = seen.iter().map(|m| m["command"].as_str().unwrap()).take(5).collect();
    assert_eq!(order, ["initialize", "launch", "setBreakpoints", "setExceptionBreakpoints", "configurationDone"]);
    assert_eq!((ask("initialize")["adapterID"].as_str(), ask("launch")["name"].as_str()), (Some("toy"), Some("Toy run")));
    assert_eq!(ask("setExceptionBreakpoints")["filters"], json!(["uncaught", "odd"]));
    assert_eq!(ask("disconnect")["terminateDebuggee"], true);
}

#[tokio::test]
async fn a_start_that_fails_says_why_and_lets_the_adapter_go() {
    let kit = Kit::new().await;
    // The extension says no.
    let (given, mut a) = adapter();
    let id = start(&kit, given).await;
    a.ready.send(Err(EngineError::unavailable("There is no Toy on this computer."))).unwrap();
    assert_eq!(kit.wait_state(&id, "ended").await["message"], "There is no Toy on this computer.");
    assert!(a.from.recv().await.is_none(), "nobody holds the adapter now");
    // You stop it while it builds.
    let (given, mut a) = adapter();
    let id = start(&kit, given).await;
    kit.wait_state(&id, "building").await;
    kit.ok("debug.stop", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(kit.info(&id).await["message"], "You stopped the run.");
    assert!(a.from.recv().await.is_none());
    // The adapter refuses the program after it began.
    let (given, mut a) = adapter();
    let id = start(&kit, given).await;
    a.ready.send(Ok(json!({ "type": "toy", "request": "attach" }))).unwrap();
    while let Some(m) = a.from.recv().await {
        match m["command"].as_str().unwrap() {
            "attach" => {
                a.to.send(event("initialized", json!({}))).unwrap();
                a.to.send(json!({ "seq": 0, "type": "response", "request_seq": m["seq"], "success": false, "command": "attach", "message": "Nothing listens there." })).unwrap();
            }
            "disconnect" => {
                assert_eq!(m["arguments"]["terminateDebuggee"], false, "the program ran before");
                a.to.send(answer(&m, json!({}))).unwrap();
            }
            _ => a.to.send(answer(&m, json!({}))).unwrap(),
        }
    }
    assert_eq!(kit.wait_state(&id, "ended").await["message"], "Nothing listens there.");
    // The screens cannot start it themselves.
    let r = kit.call("debug.start", json!({ "repoId": kit.id(), "language": "extension", "mode": "debug", "program": "x" })).await;
    assert_eq!(r.unwrap_err().code, "E_INVALID");
}
