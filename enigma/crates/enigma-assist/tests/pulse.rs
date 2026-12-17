//! Pulse runs ("Assist" of Moss) with a fake Claude Code: the consent, the proposals that Enigma checks
//! against the project, the guard, and the events `agent.*`.

mod common;

use common::*;
use serde_json::{Value, json};

fn propose(items: Value) -> Value {
    json!({ "mcp": { "server": "moss", "tool": "pulse_propose", "args": { "items": items } } })
}

fn args(kit: &Kit, task: &str) -> Value {
    json!({ "repoId": kit.repo_id, "task": task, "context": "The request file: GET /orders" })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn claude_proposes_places_and_enigma_checks_each_citation() {
    let mut kit = Kit::new().await;
    kit.set_script(script(models()));
    kit.write_project("deploy/prod.yml", "name: prod\nhost: api.shop.dev\n");
    // The consent comes first, with the details that the screens read.
    let e = kit.err("pulse.assist", args(&kit, "places")).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.as_ref().unwrap()["consent"], "needed");
    kit.ok("agent.consent", json!({ "repoId": kit.repo_id })).await;
    let mut s = script(models());
    s["steps"] = json!([
        { "tool": { "name": "Read", "id": "r1", "input": { "file_path": format!("{}/.env", kit.project.display()) } } },
        { "tool": { "name": "Bash", "id": "r2", "input": { "command": "curl x" } } },
        propose(json!([
            { "env": "prod", "origin": "https://api.shop.dev", "path": "deploy/prod.yml", "line": 2, "quote": "host: api.shop.dev", "why": "The prod host." },
            { "env": "dev", "origin": "https://made-up.dev", "path": "deploy/prod.yml", "line": 2, "quote": "host: api.shop.dev", "why": "Invented." }
        ])),
        { "say": "Found the prod host." }
    ]);
    kit.set_script(s);
    let run = kit.ok("pulse.assist", args(&kit, "places")).await["run"].clone();
    let id = run["id"].as_str().unwrap().to_owned();
    assert!(id.starts_with("ar_"));
    assert!(matches!(run["state"].as_str(), Some("queued" | "running")));
    let proposal = kit.next_bus("agent.proposal", |d| d["runId"] == id.as_str()).await;
    assert_eq!((proposal["kind"].as_str(), proposal["count"].as_u64(), proposal["dropped"].as_u64()), (Some("places"), Some(1), Some(1)));
    let done = kit.next_bus("agent.done", |d| d["run"]["id"] == id.as_str()).await;
    assert_eq!(done["run"]["state"], "done", "{done}");
    let out = kit.ok("pulse.proposals", json!({ "runId": id })).await;
    assert_eq!(out["task"], "places");
    assert_eq!(out["note"], "Found the prod host.");
    let p = &out["proposals"][0];
    assert_eq!(p["kind"], "places");
    assert_eq!(p["items"].as_array().unwrap().len(), 1);
    assert_eq!(p["items"][0]["origin"], "https://api.shop.dev");
    assert!(p["dropped"][0]["reason"].as_str().unwrap().contains("not in the cited lines"));
    assert_eq!(out["run"]["usage"]["costUsd"], 0.25);
    // Claude has no way to run a command or to read a secret in a Pulse run.
    assert!(kit.outcomes().iter().all(|o| o["ran"] == false), "{:?}", kit.outcomes());
    assert_eq!(kit.flag("--tools").as_deref(), Some("Read,Grep,Glob"));
    assert_eq!(kit.flag("--permission-mode").as_deref(), Some("dontAsk"));
    assert!(kit.flag("--permission-prompt-tool").is_none(), "no question to the user");
    assert!(kit.last_argv().contains(&"--no-session-persistence".to_owned()));
    assert_eq!(kit.flag("--allowedTools").as_deref(), Some("Read,Grep,Glob,mcp__moss__pulse_propose"));
    // The usage of the run is in the ledger, with no text of the context.
    let ledger = kit.ok("assist.ledger", json!({})).await;
    assert_eq!(ledger["days"][0]["model"], "claude-fake-1");
    assert!(!ledger.to_string().contains("GET /orders"));
    // The context went to Claude as data.
    let user = kit.log().iter().find_map(|l| l.get("user").and_then(Value::as_str).map(str::to_owned)).unwrap();
    assert!(user.contains("<pulse-context>") && user.contains("GET /orders"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_wrong_item_is_sent_back_to_the_model_and_a_run_can_stop() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([propose(json!([{ "line": "> status == 200", "why": "x" }])), { "wait_interrupt": true }]);
    kit.set_script(s);
    let id = kit.ok("pulse.assist", args(&kit, "checks")).await["run"]["id"].as_str().unwrap().to_owned();
    kit.fake_started().await;
    for _ in 0..100 {
        if kit.log().iter().any(|l| l.get("mcp").is_some()) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let mcp = kit.log().iter().find_map(|l| l.get("mcp").cloned()).unwrap();
    let result = mcp["call"]["mcp_response"]["result"].clone();
    assert_eq!(result["isError"], true, "{mcp}");
    assert!(result["content"][0]["text"].as_str().unwrap().contains("leading"));
    assert_eq!(kit.ok("pulse.cancel", json!({ "runId": id })).await["cancelled"], true);
    let done = kit.next_bus("agent.done", |d| d["run"]["id"] == id.as_str()).await;
    assert_eq!(done["run"]["state"], "cancelled");
    let out = kit.ok("pulse.proposals", json!({ "runId": id })).await;
    assert_eq!(out["proposals"], json!([]));
    assert_eq!(kit.ok("pulse.cancel", json!({ "runId": id })).await["cancelled"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_arguments_are_checked() {
    let kit = Kit::new().await;
    kit.allow_claude();
    kit.set_script(script(models()));
    let bad = |v: Value| async { kit.err("pulse.assist", v).await.code };
    assert_eq!(bad(json!({ "repoId": kit.repo_id, "task": "poem", "context": "x" })).await, "E_INVALID");
    assert_eq!(bad(json!({ "repoId": kit.repo_id, "task": "name", "context": "x", "phase": "pre" })).await, "E_INVALID");
    assert_eq!(bad(json!({ "repoId": kit.repo_id, "task": "script", "context": "x", "phase": "mid" })).await, "E_INVALID");
    assert_eq!(bad(json!({ "repoId": kit.repo_id, "task": "name", "context": "" })).await, "E_INVALID");
    assert_eq!(bad(json!({ "repoId": kit.repo_id, "task": "name", "context": "x".repeat(40_000) })).await, "E_INVALID");
    assert_eq!(bad(json!({ "repoId": "r_zzzzzzzzzz", "task": "name", "context": "x" })).await, "E_NOT_FOUND");
    assert_eq!(bad(json!({ "repoId": kit.repo_id, "task": "name", "context": "x", "other": 1 })).await, "E_INVALID");
    assert_eq!(kit.err("pulse.proposals", json!({ "runId": "ar_abcdef1234" })).await.code, "E_NOT_FOUND");
    assert_eq!(kit.err("pulse.cancel", json!({ "runId": "nope" })).await.code, "E_INVALID");
    // Claude Code signed out: the run does not start.
    let mut s = script(models());
    s["auth"] = json!({ "loggedIn": false });
    kit.set_script(s);
    assert_eq!(kit.err("pulse.assist", json!({ "repoId": kit.repo_id, "task": "name", "context": "x" })).await.code, "E_UNAVAILABLE");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_assistant_proposes_extensions_from_your_words_and_sees_no_project() {
    let mut kit = Kit::new().await;
    let mut s = script(models());
    s["steps"] = json!([
        { "tool": { "name": "Read", "id": "r1", "input": { "file_path": format!("{}/README.md", kit.project.display()) } } },
        { "say": "{\"picks\":[{\"id\":\"esbenp.prettier-vscode\",\"why\":\"Formats on save.\"},{\"id\":\"made up\",\"why\":\"x\"}],\"search\":[\"formatter\"],\"say\":\"This one formats.\"}" }
    ]);
    kit.set_script(s);
    // No consent of a project: the question has nothing of it.
    let out = kit.ok("assist.find", json!({ "words": "format my code when I save", "have": ["golang.go", "not an id"] })).await;
    assert_eq!(out["picks"], json!([{ "id": "esbenp.prettier-vscode", "why": "Formats on save." }]));
    assert_eq!((&out["search"], &out["provider"]), (&json!(["formatter"]), &json!("claude")));
    let user = kit.log().iter().find_map(|l| l.get("user").and_then(Value::as_str).map(str::to_owned)).unwrap();
    assert!(user.contains("format my code when I save") && user.contains("golang.go"), "{user}");
    assert!(!user.contains("not an id") && !user.contains(&*kit.project.to_string_lossy()), "{user}");
    assert!(kit.outcomes().iter().all(|o| o["ran"] == false), "it cannot read the project: {:?}", kit.outcomes());
    assert!(kit.last_argv().contains(&"--no-session-persistence".to_owned()));
    assert!(kit.flag("--allowedTools").is_none_or(|t| !t.contains("suggest_change")));

    let mut s = script(models());
    s["steps"] = json!([{ "say": "I cannot help." }]);
    kit.set_script(s);
    let e = kit.err("assist.find", json!({ "words": "x" })).await;
    assert!(e.message.contains("did not answer with a list"), "{}", e.message);
    assert_eq!(kit.err("assist.find", json!({ "words": "  " })).await.code, "E_INVALID");

    let mut s = script(models());
    s["steps"] = json!([{ "wait_interrupt": true }]);
    kit.set_script(s);
    let (e, _) = tokio::join!(kit.err("assist.find", json!({ "words": "slow" })), async {
        kit.fake_started().await;
        kit.ok("assist.findStop", json!({})).await
    });
    assert_eq!(e.code, "E_CANCELLED");
    let _ = &mut kit;
}
