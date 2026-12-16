//! The debugger of Node: real `node`, real breakpoints.

mod common;
use common::{Kit, var};
use serde_json::json;

const APP: &str = "function add(a, b) {\n  const sum = a + b;\n  return sum;\n}\nconst total = add(2, 3);\nconsole.log('total', total);\nsetTimeout(() => {}, 10);\n";

#[tokio::test]
async fn breakpoint_stack_variables_evaluate_step_continue() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("app.js", APP);
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "node", "mode": "debug", "program": "app.js",
            "breakpoints": { "app.js": [{ "line": 2 }] },
        }))
        .await;
    let pause = kit.wait_pause(&id, 1).await;
    assert_eq!(pause["reason"], "breakpoint");
    assert_eq!(pause["file"], "app.js");
    assert_eq!(pause["line"], 2);
    // The record of the pause has the values of the frame.
    assert_eq!(var(&pause["values"], "a")["value"], "2");
    assert_eq!(var(&pause["values"], "b")["value"], "3");
    let info = kit.wait_state(&id, "paused").await;
    assert_eq!(info["pausedThread"], 1);

    let stack = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": 1 })).await;
    let frames = stack["frames"].as_array().unwrap();
    assert_eq!(frames[0]["name"], "add");
    assert_eq!(frames[0]["file"], "app.js");
    assert_eq!(frames[0]["line"], 2);
    assert_eq!(frames[0]["internal"], false);
    // The caller is the module code of the file; the frames below are Node's, with no file.
    assert!(frames.iter().skip(1).any(|f| f["file"] == "app.js" && f["line"] == 5));
    assert!(frames.iter().any(|f| f["file"].is_null() && f["internal"] == true));
    assert!(!stack.to_string().contains(kit.root().to_str().unwrap()), "no absolute path");

    let frame_id = frames[0]["id"].as_i64().unwrap();
    let scopes = kit.ok("debug.scopes", json!({ "repoId": kit.id(), "id": id, "frameId": frame_id })).await;
    let local = scopes["scopes"].as_array().unwrap().iter().find(|s| s["name"] == "Local").unwrap();
    let vars = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": local["ref"] })).await;
    assert_eq!(var(&vars["variables"], "a")["value"], "2");
    assert_eq!(var(&vars["variables"], "a")["type"], "number");
    // A `const` that is not set yet is not in the list (V8 leaves it out).
    assert!(var(&vars["variables"], "sum").is_null());

    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame_id, "expression": "a * 10 + b" })).await;
    assert_eq!(v["variable"]["value"], "23");
    assert_eq!(v["variable"]["name"], "a * 10 + b");
    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame_id, "expression": "nope.x" })).await;
    assert!(v["variable"]["value"].as_str().unwrap().contains("ReferenceError"));

    // Step over: the next line, with the reason "step".
    kit.control(&id, "next").await;
    let p2 = kit.wait_pause(&id, 2).await;
    assert_eq!((p2["reason"].as_str(), p2["line"].as_i64()), (Some("step"), Some(3)));
    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": 1 })).await["frames"][0]["id"], "expression": "sum" })).await;
    assert_eq!(v["variable"]["value"], "5");

    // Step out: back in the caller.
    kit.control(&id, "stepOut").await;
    let p3 = kit.wait_pause(&id, 3).await;
    assert_eq!(p3["reason"], "step");
    assert_eq!(p3["frames"][0]["file"], "app.js");

    // Continue: the program ends with its output and its exit code.
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0);
    assert!(kit.output(&id, "stdout").contains("total 5"));
    assert!(!kit.output(&id, "stderr").contains("Debugger"), "the banners of the inspector are not output");
    // The screens can attach again: the events and the pauses are kept.
    let a = kit.ok("debug.attach", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(a["pauses"].as_array().unwrap().len(), 3);
    assert!(a["events"].as_array().unwrap().iter().any(|e| e["event"]["type"] == "output"));
    assert_eq!(a["seq"].as_u64().unwrap() as usize, a["events"].as_array().unwrap().last().map(|e| e["seq"].as_u64().unwrap() as usize).unwrap());
    // The bus: debug.state goes to all connections, debug.event only to this one.
    let states = kit.bus_events("debug.state");
    assert!(states.iter().any(|s| s["state"] == "ended" && s["id"] == id.as_str() && s["language"] == "node"));
    assert!(kit.run_events(&id).iter().all(|d| d["conns"] == json!([kit.conn.id])));
    // Forget: the run goes away.
    kit.ok("debug.forget", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(kit.info(&id).await.is_null());
}

#[tokio::test]
async fn conditions_log_points_and_new_breakpoints() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("loop.js", "let t = 0;\nfor (let i = 1; i <= 5; i++) {\n  t += i;\n}\nconsole.log('t', t);\nsetTimeout(() => {}, 10);\n");
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "node", "mode": "debug", "program": "loop.js",
            "breakpoints": { "loop.js": [{ "line": 3, "condition": "i === 4" }, { "line": 5, "logMessage": "t is {t} and {t * 2}" }] },
        }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["line"], 3);
    assert_eq!(var(&p["values"], "i")["value"], "4");
    // Change the breakpoints while it is paused: none left.
    let r = kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "loop.js", "breakpoints": [] })).await;
    assert_eq!(r["breakpoints"], json!([]));
    let r = kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "loop.js", "breakpoints": [{ "line": 5, "logMessage": "t is {t}" }] })).await;
    assert_eq!(r["breakpoints"][0]["verified"], true);
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "ended").await;
    let out = kit.output(&id, "stdout");
    assert!(out.contains("t is 15"), "{out}");
    assert!(out.contains("t 15"), "{out}");
}

#[tokio::test]
async fn pause_on_exceptions_and_stop_on_entry() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("boom.js", "function f(n) {\n  if (n > 1) throw new Error('too big: ' + n);\n  return n;\n}\nf(1);\nf(2);\n");
    let id = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "boom.js", "stopOnEntry": true })).await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["reason"], "entry");
    kit.ok("debug.exceptions", json!({ "repoId": kit.id(), "id": id, "mode": "all" })).await;
    kit.control(&id, "continue").await;
    let p = kit.wait_pause(&id, 2).await;
    assert_eq!(p["reason"], "exception");
    assert!(p["text"].as_str().unwrap().contains("too big: 2"), "{p}");
    assert_eq!(p["file"], "boom.js");
    assert_eq!(p["line"], 2);
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 1);
    assert!(kit.output(&id, "stderr").contains("too big: 2"));
}

#[tokio::test]
async fn input_threads_pause_and_stop() {
    need!("node");
    let kit = Kit::new().await;
    kit.put(
        "echo.js",
        "process.stdin.setEncoding('utf8');\nprocess.stdin.on('data', (d) => { console.log('got:' + d.trim()); });\nsetInterval(() => {}, 1000);\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "echo.js" })).await;
    kit.wait_state(&id, "running").await;
    kit.ok("debug.input", json!({ "repoId": kit.id(), "id": id, "text": "hello" })).await;
    let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !kit.output(&id, "stdout").contains("got:hello") {
        assert!(std::time::Instant::now() < end, "no echo: {}", kit.output(&id, "stdout"));
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    let t = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(t["threads"][0]["id"], 1);
    assert_eq!(t["threads"][0]["state"], "running");
    // Pause a running program: the reason is "pause".
    kit.control(&id, "pause").await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["reason"], "pause");
    let t = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(t["threads"][0]["state"], "paused");
    // Metrics need a running program.
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "running").await;
    let m = kit.ok("debug.metrics", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(m["metrics"]["heapMb"].as_f64().unwrap() > 0.0, "{m}");
    assert!(m["metrics"]["rssMb"].as_f64().unwrap() > 0.0);
    // Stop ends the program and its group.
    let pid = kit.info(&id).await["pid"].as_u64().unwrap();
    kit.ok("debug.stop", json!({ "repoId": kit.id(), "id": id })).await;
    let info = kit.info(&id).await;
    assert_eq!(info["state"], "ended");
    assert_eq!(info["message"], "You stopped the run.");
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert!(!process_alive(pid as i32), "the program is gone");
    // Operations on an ended run fail.
    let e = kit.call("debug.threads", json!({ "repoId": kit.id(), "id": id })).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
}

fn process_alive(pid: i32) -> bool {
    // SAFETY: signal 0 only checks that the process exists.
    unsafe { libc_kill(pid, 0) == 0 }
}

unsafe extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}

#[tokio::test]
async fn watch_mode_sees_a_blocked_event_loop() {
    need!("node");
    let kit = Kit::new().await;
    kit.put(
        "block.js",
        "setTimeout(() => {\n  const end = Date.now() + 1500;\n  while (Date.now() < end) {}\n  console.log('unblocked');\n}, 700);\nsetTimeout(() => {}, 4000);\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "watch", "program": "block.js" })).await;
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let stall = loop {
        if let Some(d) = kit.run_events(&id).into_iter().find(|d| d["event"]["type"] == "stall") {
            break d["event"]["stall"].clone();
        }
        assert!(std::time::Instant::now() < end, "no stall seen");
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    };
    assert!(stall["ms"].as_u64().unwrap() >= 300, "{stall}");
    // Where the loop was blocked: the file of the program.
    assert!(stall["frames"].as_array().unwrap().iter().any(|f| f["file"] == "block.js" && f["line"] == 3), "{stall}");
    kit.wait_state(&id, "ended").await;
    assert!(kit.output(&id, "stdout").contains("unblocked"));
}

#[tokio::test]
async fn refuses_without_consent_and_stops_when_it_ends() {
    need!("node");
    let kit = Kit::without_consent().await;
    kit.put("app.js", APP);
    let args = json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "app.js" });
    let e = kit.call("debug.start", args.clone()).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["consent"], "needed");
    // Every call of a run needs the consent.
    for name in ["debug.attach", "debug.stop", "debug.threads", "debug.forget", "debug.metrics", "debug.deadlocks"] {
        let e = kit.call(name, json!({ "repoId": kit.id(), "id": "dbg_abcdefgh" })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED", "{name}");
    }
    kit.core.repos.set(kit.id(), enigma_core::Scope::Shell, true).unwrap();
    // A program outside the project, or a bad path, never starts.
    for bad in ["../x.js", "/etc/hosts", "missing.js"] {
        let mut a = args.clone();
        a["program"] = json!(bad);
        let e = kit.call("debug.start", a).await.unwrap_err();
        assert!(e.code == "E_PATH" || e.code == "E_NOT_FOUND", "{bad}: {e}");
    }
    // Unknown fields and a bad id are refused.
    let mut a = args.clone();
    a["command"] = json!("rm -rf /");
    assert_eq!(kit.call("debug.start", a).await.unwrap_err().code, "E_INVALID");
    assert_eq!(kit.call("debug.stop", json!({ "repoId": kit.id(), "id": "nope" })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(kit.call("debug.stop", json!({ "repoId": kit.id(), "id": "dbg_abcdefgh" })).await.unwrap_err().code, "E_NOT_FOUND");

    // A long run stops when the project loses "shell".
    kit.put("long.js", "setInterval(() => {}, 1000);\n");
    let id = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "long.js" })).await;
    kit.wait_state(&id, "running").await;
    kit.core.repos.set(kit.id(), enigma_core::Scope::Shell, false).unwrap();
    kit.core.repo_closed(kit.id(), Some(enigma_core::Scope::Shell));
    let info = kit.wait_state(&id, "ended").await;
    assert!(info["message"].as_str().unwrap().contains("consent"), "{info}");
    // A run that starts after the loss is refused.
    assert_eq!(kit.call("debug.start", args).await.unwrap_err().code, "E_DENIED");
}

#[tokio::test]
async fn limits_and_targets() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("package.json", "{\"main\":\"./app.js\"}");
    kit.put("app.js", "setInterval(() => {}, 1000);\n");
    let t = kit.ok("debug.targets", json!({ "repoId": kit.id() })).await;
    assert_eq!(t["targets"][0], json!({ "language": "node", "program": "app.js", "label": "main of package.json" }));
    assert_eq!(t["tools"]["node"], true);
    let mut ids = Vec::new();
    for _ in 0..3 {
        ids.push(kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "app.js" })).await);
    }
    let e = kit.call("debug.start", json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "app.js" })).await.unwrap_err();
    assert_eq!(e.code, "E_LIMIT");
    kit.stop_all().await;
}

#[tokio::test]
async fn masks_secrets_in_values_and_output() {
    need!("node");
    let kit = Kit::new().await;
    kit.debugger.set_masks(std::sync::Arc::new(enigma_debug::StaticMasks(vec!["sk-live-1234567890".to_owned()])));
    kit.put("s.js", "const key = 'sk-live-1234567890';\nconsole.log('using ' + key);\nsetTimeout(() => {}, 10);\n");
    let id = kit
        .start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "s.js", "breakpoints": { "s.js": [{ "line": 2 }] } }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(var(&p["values"], "key")["value"], "\"••••••\"");
    let frames = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": 1 })).await;
    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frames["frames"][0]["id"], "expression": "key" })).await;
    assert_eq!(v["variable"]["value"], "\"••••••\"");
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "ended").await;
    let out = kit.output(&id, "stdout");
    assert!(out.contains("using ••••••") && !out.contains("sk-live"), "{out}");
}

#[tokio::test]
async fn events_go_only_to_the_connections_that_show_the_run() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("tick.js", "let n = 0;\nsetInterval(() => console.log('tick ' + (++n)), 80);\n");
    let id = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "tick.js" })).await;
    kit.wait_state(&id, "running").await;
    let wait_for = |n: &'static str| {
        let (kit, id) = (&kit, id.clone());
        async move {
            let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
            while !kit.output(&id, "stdout").contains(n) {
                assert!(std::time::Instant::now() < end, "no {n}");
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }
    };
    wait_for("tick 2").await;
    assert!(kit.run_events(&id).iter().all(|d| d["conns"] == json!([kit.conn.id])));
    // The screen detaches: the run goes on, and no event goes to a connection.
    assert_eq!(kit.ok("debug.detach", json!({ "repoId": kit.id(), "id": id })).await["detached"], true);
    assert_eq!(kit.ok("debug.detach", json!({ "repoId": kit.id(), "id": id })).await["detached"], false);
    let before = kit.run_events(&id).len();
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(kit.run_events(&id).len(), before, "events went to nobody");
    // Another connection attaches: it gets the history, then the new events with its own number.
    let other = enigma_core::Conn::new();
    let a = kit.engine.call(&other, "debug.attach", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    let history: String = a["events"].as_array().unwrap().iter().filter(|e| e["event"]["type"] == "output").map(|e| e["event"]["text"].as_str().unwrap().to_owned()).collect();
    assert!(history.contains("tick 1") && history.contains("tick 2"), "{history}");
    let seen = a["seq"].as_u64().unwrap();
    let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
    let fresh = loop {
        if let Some(d) = kit.run_events(&id).into_iter().find(|d| d["seq"].as_u64().unwrap() > seen) {
            break d;
        }
        assert!(std::time::Instant::now() < end, "no new event");
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    };
    assert_eq!(fresh["conns"], json!([other.id]));
    // The connection ends: it shows nothing any more, and the run goes on.
    kit.engine.disconnect(&other);
    let count = kit.run_events(&id).len();
    tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    assert_eq!(kit.run_events(&id).len(), count);
    assert_eq!(kit.info(&id).await["state"], "running");
    kit.stop_all().await;
}

#[tokio::test]
async fn modules_and_paths_with_spaces() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("my dir/util.mjs", "export function triple(n) {\n  const r = n * 3;\n  return r;\n}\n");
    kit.put("my dir/app é.mjs", "import { triple } from './util.mjs';\nconst v = triple(14);\nconsole.log('v', v);\n");
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "node", "mode": "debug", "program": "my dir/app é.mjs",
            // A breakpoint in a file that is not loaded yet binds when it loads.
            "breakpoints": { "my dir/util.mjs": [{ "line": 3 }] },
        }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!((p["file"].as_str(), p["line"].as_i64()), (Some("my dir/util.mjs"), Some(3)), "{p}");
    assert_eq!(var(&p["values"], "n")["value"], "14");
    assert_eq!(var(&p["values"], "r")["value"], "42");
    assert_eq!(p["frames"][1]["file"], "my dir/app é.mjs");
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "ended").await;
    assert!(kit.output(&id, "stdout").contains("v 42"));
}
