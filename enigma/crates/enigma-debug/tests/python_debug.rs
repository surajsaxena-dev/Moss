//! The debugger of Python: real `python3` and the helper of Moss.

mod common;
use common::{Kit, var};
use serde_json::json;

const APP: &str = "def total(items):\n    t = 0\n    for i in items:\n        t += i\n    return t\n\n\nif __name__ == \"__main__\":\n    print(\"sum\", total([1, 2, 3]))\n";

#[tokio::test]
async fn breakpoint_stack_variables_evaluate_step_continue() {
    need!("python3");
    let kit = Kit::new().await;
    kit.put("app.py", APP);
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "python", "mode": "debug", "program": "app.py",
            "breakpoints": { "app.py": [{ "line": 4 }] },
        }))
        .await;
    let pause = kit.wait_pause(&id, 1).await;
    assert_eq!(pause["reason"], "breakpoint");
    assert_eq!(pause["file"], "app.py");
    assert_eq!(pause["line"], 4);
    assert_eq!(var(&pause["values"], "i")["value"], "1");
    assert_eq!(var(&pause["values"], "t")["value"], "0");
    let info = kit.wait_state(&id, "paused").await;
    let thread = info["pausedThread"].as_i64().unwrap();
    assert_eq!(pause["threadId"].as_i64().unwrap(), thread);

    let threads = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(threads["threads"].as_array().unwrap().iter().any(|t| t["id"] == thread && t["state"] == "paused"));
    let stack = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": thread })).await;
    let frames = stack["frames"].as_array().unwrap();
    assert_eq!(frames[0]["name"], "total");
    assert_eq!(frames[0]["file"], "app.py");
    assert_eq!(frames[0]["line"], 4);
    assert_eq!(frames[1]["line"], 9);
    assert!(!stack.to_string().contains(kit.root().to_str().unwrap()), "no absolute path");

    let frame_id = frames[0]["id"].as_i64().unwrap();
    let scopes = kit.ok("debug.scopes", json!({ "repoId": kit.id(), "id": id, "frameId": frame_id })).await;
    let local = scopes["scopes"].as_array().unwrap().iter().find(|s| s["name"] == "Locals").unwrap();
    let vars = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": local["ref"] })).await;
    assert_eq!(var(&vars["variables"], "items")["value"], "[1, 2, 3]");
    assert!(var(&vars["variables"], "items")["ref"].as_i64().unwrap() > 0);
    let items = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": var(&vars["variables"], "items")["ref"] })).await;
    assert_eq!(items["variables"].as_array().unwrap().len(), 3);

    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame_id, "expression": "t + i * 100" })).await;
    assert_eq!(v["variable"]["value"], "100");
    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame_id, "expression": "nope.x" })).await;
    assert!(v["variable"]["value"].as_str().unwrap().contains("NameError"), "{v}");

    // Step over: the next line.
    kit.control(&id, "next").await;
    let p2 = kit.wait_pause(&id, 2).await;
    assert_eq!((p2["reason"].as_str(), p2["line"].as_i64()), (Some("step"), Some(3)));
    // Step in a loop, then remove the breakpoint and continue to the end.
    kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "app.py", "breakpoints": [] })).await;
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0);
    assert!(kit.output(&id, "stdout").contains("sum 6"));
    let a = kit.ok("debug.attach", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(a["pauses"].as_array().unwrap().len(), 2);
    assert!(kit.bus_events("debug.state").iter().any(|s| s["state"] == "ended" && s["language"] == "python"));
}

#[tokio::test]
async fn step_in_out_conditions_and_log_points() {
    need!("python3");
    let kit = Kit::new().await;
    kit.put(
        "calc.py",
        "def double(x):\n    return x * 2\n\n\ndef main():\n    a = double(2)\n    b = double(a)\n    print('b', b)\n\n\nmain()\n",
    );
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "python", "mode": "debug", "program": "calc.py",
            "breakpoints": { "calc.py": [{ "line": 6 }, { "line": 8, "logMessage": "b is {b}" }, { "line": 2, "condition": "x == 4" }] },
        }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["line"], 6);
    kit.control(&id, "stepIn").await;
    let p = kit.wait_pause(&id, 2).await;
    assert_eq!((p["frames"][0]["name"].as_str(), p["line"].as_i64()), (Some("double"), Some(2)));
    kit.control(&id, "stepOut").await;
    let p = kit.wait_pause(&id, 3).await;
    assert_eq!(p["frames"][0]["name"], "main");
    // The condition stops only the second call, where x is 4.
    kit.control(&id, "continue").await;
    let p = kit.wait_pause(&id, 4).await;
    assert_eq!((p["line"].as_i64(), p["reason"].as_str()), (Some(2), Some("breakpoint")));
    assert_eq!(var(&p["values"], "x")["value"], "4");
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "ended").await;
    let out = kit.output(&id, "stdout");
    assert!(out.contains("b is 8") && out.contains("b 8"), "{out}");
}

#[tokio::test]
async fn exceptions_entry_input_and_modules() {
    need!("python3");
    let kit = Kit::new().await;
    kit.put("shop/__init__.py", "");
    kit.put(
        "shop/app.py",
        "import sys\n\n\ndef ask():\n    line = sys.stdin.readline()\n    return int(line)\n\n\nn = ask()\nprint('n', n)\n",
    );
    // A module of the repo runs with -m; a module of the computer does not.
    let e = kit.call("debug.start", json!({ "repoId": kit.id(), "language": "python", "mode": "debug", "program": "pip", "module": true })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("debug.start", json!({ "repoId": kit.id(), "language": "python", "mode": "debug", "program": "x; rm", "module": true })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let id = kit
        .start(json!({ "repoId": kit.id(), "language": "python", "mode": "debug", "program": "shop.app", "module": true, "stopOnEntry": true }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["reason"], "entry");
    kit.ok("debug.exceptions", json!({ "repoId": kit.id(), "id": id, "mode": "all" })).await;
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "running").await;
    kit.ok("debug.input", json!({ "repoId": kit.id(), "id": id, "text": "abc" })).await;
    let p = kit.wait_pause(&id, 2).await;
    assert_eq!(p["reason"], "exception");
    assert!(p["text"].as_str().unwrap().contains("ValueError"), "{p}");
    assert_eq!(p["file"], "shop/app.py");
    assert_eq!(p["line"], 6);
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 1);
    assert!(kit.output(&id, "stderr").contains("ValueError"));
}

#[tokio::test]
async fn watch_mode_finds_a_deadlock() {
    need!("python3");
    let kit = Kit::new().await;
    kit.put(
        "dead.py",
        "import threading, time\n\na = threading.Lock()\nb = threading.Lock()\n\n\ndef one():\n    with a:\n        time.sleep(0.3)\n        with b:\n            pass\n\n\ndef two():\n    with b:\n        time.sleep(0.3)\n        with a:\n            pass\n\n\nt1 = threading.Thread(target=one, name='one', daemon=True)\nt2 = threading.Thread(target=two, name='two', daemon=True)\nt1.start()\nt2.start()\ntime.sleep(30)\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "python", "mode": "watch", "program": "dead.py" })).await;
    let end = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let d = loop {
        if let Some(d) = kit.run_events(&id).into_iter().find(|d| d["event"]["type"] == "deadlock") {
            break d["event"]["deadlock"].clone();
        }
        assert!(std::time::Instant::now() < end, "no deadlock seen");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    let cycle = d["cycle"].as_array().unwrap();
    assert_eq!(cycle.len(), 2);
    assert!(cycle.iter().all(|l| l["file"] == "dead.py"));
    let names: Vec<&str> = cycle.iter().map(|l| l["thread"].as_str().unwrap()).collect();
    assert!(names.contains(&"one") && names.contains(&"two"), "{names:?}");
    // The call finds it too.
    let r = kit.ok("debug.deadlocks", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(r["deadlocks"].as_array().unwrap().len(), 1);
    let threads = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(threads["threads"].as_array().unwrap().iter().any(|t| t["state"] == "blocked" || t["state"] == "waiting"), "{threads}");
    kit.ok("debug.stop", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(kit.info(&id).await["state"], "ended");
}

#[tokio::test]
async fn metrics_stop_and_refusals() {
    need!("python3");
    let kit = Kit::new().await;
    kit.put("idle.py", "import time\nprint('up', flush=True)\ntime.sleep(60)\n");
    let id = kit.start(json!({ "repoId": kit.id(), "language": "python", "mode": "debug", "program": "idle.py" })).await;
    kit.wait_state(&id, "running").await;
    let end = std::time::Instant::now() + std::time::Duration::from_secs(10);
    while !kit.output(&id, "stdout").contains("up") {
        assert!(std::time::Instant::now() < end);
        tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    }
    let m = kit.ok("debug.metrics", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(m["metrics"]["rssMb"].as_f64().unwrap() > 0.0, "{m}");
    // A breakpoint call in a project path outside is refused.
    let e = kit.call("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "../x.py", "breakpoints": [{ "line": 1 }] })).await.unwrap_err();
    assert_eq!(e.code, "E_PATH");
    // A step needs a pause.
    let e = kit.call("debug.control", json!({ "repoId": kit.id(), "id": id, "action": "next" })).await.unwrap_err();
    assert_eq!(e.code, "E_CONFLICT");
    kit.ok("debug.stop", json!({ "repoId": kit.id(), "id": id })).await;
    let info = kit.info(&id).await;
    assert_eq!((info["state"].as_str(), info["message"].as_str()), (Some("ended"), Some("You stopped the run.")));
    // Forget works for an ended run only.
    kit.ok("debug.forget", json!({ "repoId": kit.id(), "id": id })).await;
    let id2 = kit.start(json!({ "repoId": kit.id(), "language": "python", "mode": "debug", "program": "idle.py" })).await;
    kit.wait_state(&id2, "running").await;
    assert_eq!(kit.call("debug.forget", json!({ "repoId": kit.id(), "id": id2 })).await.unwrap_err().code, "E_CONFLICT");
    kit.stop_all().await;
}
