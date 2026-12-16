//! The Go adapter with a real Delve. It runs only on a computer that has `dlv` and `go`.
//! (It was NOT run when it was written: this computer has neither.)

mod common;
use common::{Kit, var};
use serde_json::json;

#[tokio::test]
async fn debugs_a_go_program_with_delve() {
    need!("dlv", "go");
    let kit = Kit::new().await;
    kit.put("go.mod", "module shop\n\ngo 1.21\n");
    kit.put(
        "main.go",
        "package main\n\nimport \"fmt\"\n\nfunc add(a, b int) int {\n\tsum := a + b\n\treturn sum\n}\n\nfunc main() {\n\ttotal := 0\n\tfor i := 1; i <= 3; i++ {\n\t\ttotal = add(total, i)\n\t}\n\tfmt.Println(\"total\", total)\n}\n",
    );
    let id = kit
        .start(json!({ "repoId": kit.id(), "language": "go", "mode": "debug", "program": ".", "breakpoints": { "main.go": [{ "line": 7 }] } }))
        .await;
    let pause = kit.wait_pause(&id, 1).await;
    assert_eq!((pause["file"].as_str(), pause["line"].as_i64()), (Some("main.go"), Some(7)), "{pause}");
    assert_eq!(var(&pause["values"], "a")["value"], "0");
    assert_eq!(var(&pause["values"], "b")["value"], "1");
    let thread = pause["threadId"].as_i64().unwrap();
    let stack = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": thread })).await;
    assert_eq!(stack["frames"][0]["name"], "main.add");
    assert_eq!(stack["frames"][1]["name"], "main.main");
    let frame = stack["frames"][0]["id"].as_i64().unwrap();
    let v = kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame, "expression": "a + b*10" })).await;
    assert_eq!(v["variable"]["value"], "10");
    kit.control(&id, "next").await;
    assert_eq!(kit.wait_pause(&id, 2).await["reason"], "step");
    kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "main.go", "breakpoints": [] })).await;
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0, "{info}");
    assert!(kit.output(&id, "stdout").contains("total 6"));
}
