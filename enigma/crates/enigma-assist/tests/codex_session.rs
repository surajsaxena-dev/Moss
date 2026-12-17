//! A whole session with Codex, through a fake `codex app-server` (a shell script that speaks the
//! JSON-RPC of protocol v2): the models and the levels that Codex tells, the proposal of a change,
//! the approval of a command, and what each mode enforces.

mod common;

use common::*;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

/// The script of the fake Codex. `change`: a file change that the turn reports. `ask`: a command that
/// Codex asks to run, and whose answer it logs.
fn fake_codex(home: &Path, project: &Path) -> std::path::PathBuf {
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let path = bin.join("codex");
    let script = format!(
        r#"#!/bin/sh
log="$HOME/.fake-codex.jsonl"
case "$1" in
  --version) echo "codex-cli 0.164.0"; exit 0 ;;
  login) echo "Logged in using ChatGPT" >&2; exit 0 ;;
esac
printf '{{"argv":"%s"}}\n' "$*" >> "$log"
idof() {{ printf '%s' "$1" | sed -n 's/.*"id":\([0-9]*\).*/\1/p'; }}
reply() {{ printf '{{"id":%s,"result":%s}}\n' "$1" "$2"; }}
while IFS= read -r line; do
  printf '%s\n' "$line" >> "$log"
  id=$(idof "$line")
  case "$line" in
    *'"method":"initialize"'*) reply "$id" '{{"userAgent":"fake"}}' ;;
    *'"method":"account/read"'*) reply "$id" '{{"account":{{"type":"chatgpt","planType":"plus","email":"sam@example.com"}}}}' ;;
    *'"method":"model/list"'*) reply "$id" '{{"data":[{{"model":"gpt-x","displayName":"GPT X","description":"d","hidden":false,"supportedReasoningEfforts":[{{"reasoningEffort":"low"}},{{"reasoningEffort":"high"}}],"defaultReasoningEffort":"low"}},{{"model":"gpt-plain","displayName":"Plain","hidden":false,"supportedReasoningEfforts":[]}}]}}' ;;
    *'"method":"thread/start"'*|*'"method":"thread/resume"'*) reply "$id" '{{"thread":{{"id":"th_1"}},"model":"gpt-x"}}' ;;
    *'"method":"turn/start"'*)
      reply "$id" '{{"turn":{{"id":"tu_1"}}}}'
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"itemId":"m1","delta":"Looking. "}}}}'
      printf '%s\n' '{{"method":"item/started","params":{{"item":{{"type":"commandExecution","id":"c1","command":"ls","status":"inProgress"}}}}}}'
      printf '%s\n' '{{"method":"item/completed","params":{{"item":{{"type":"fileChange","id":"fc1","changes":[{{"path":"{root}/src/a.ts","kind":{{"type":"update"}},"diff":"@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n"}}]}}}}}}'
      printf '%s\n' '{{"id":900,"method":"item/commandExecution/requestApproval","params":{{"command":"npm test","reason":"run the tests"}}}}'
      IFS= read -r answer
      printf '%s\n' "$answer" >> "$log"
      printf '%s\n' '{{"method":"item/agentMessage/delta","params":{{"itemId":"m1","delta":"Done."}}}}'
      printf '%s\n' '{{"method":"thread/tokenUsage/updated","params":{{"tokenUsage":{{"last":{{"inputTokens":100,"cachedInputTokens":40,"outputTokens":10}}}}}}}}'
      printf '%s\n' '{{"method":"turn/completed","params":{{"turn":{{"id":"tu_1","status":"completed"}}}}}}' ;;
  esac
done
"#,
        root = project.display()
    );
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

async fn kit() -> Kit {
    Kit::build(true, |programs, home, project| {
        programs.codex = Some(fake_codex(home, project));
    })
    .await
}

fn codex_log(kit: &Kit) -> Vec<String> {
    std::fs::read_to_string(kit.home.join(".fake-codex.jsonl")).unwrap_or_default().lines().map(str::to_owned).collect()
}

async fn session(kit: &Kit, extra: Value) -> String {
    let mut a = json!({ "provider": "chatgpt", "repoId": kit.repo_id });
    for (k, v) in extra.as_object().cloned().unwrap_or_default() {
        a[k] = v;
    }
    kit.ok("assist.session.start", a).await["session"]["id"].as_str().unwrap().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_models_and_levels_come_from_codex() {
    let kit = kit().await;
    let out = kit.ok("assist.providers", json!({ "deep": true })).await;
    let codex = &out["providers"][1];
    assert_eq!(codex["id"], "chatgpt");
    assert_eq!(codex["installed"], true);
    assert_eq!(codex["effortSource"], "model/list");
    assert_eq!(codex["models"][0]["value"], "gpt-x");
    assert_eq!(codex["models"][0]["efforts"], json!(["low", "high"]));
    assert_eq!(codex["models"][0]["defaultEffort"], "low");
    assert_eq!(codex["models"][1]["efforts"], json!([]));
    let auth = &codex["profiles"][0]["auth"];
    assert_eq!((auth["signedIn"].clone(), auth["plan"].clone(), auth["email"].clone()), (json!(true), json!("plus"), json!("sam@example.com")));
    assert_eq!(auth["account"], "s•••@example.com");
    assert_eq!(codex["canFork"], false);
    // A level of the chosen model only.
    let id = session(&kit, json!({ "model": "gpt-x", "effort": "high" })).await;
    assert_eq!(kit.err("assist.session.update", json!({ "sessionId": id, "effort": "max" })).await.code, "E_INVALID");
    assert_eq!(kit.err("assist.session.update", json!({ "sessionId": id, "model": "gpt-plain", "effort": "low" })).await.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ask_keeps_the_change_for_you_and_asks_for_the_command() {
    let mut kit = kit().await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Chatgpt, "default").unwrap();
    kit.allow(false, true);
    let id = session(&kit, json!({ "commands": true, "model": "gpt-x", "effort": "high" })).await;
    kit.ok("assist.send", json!({ "sessionId": id, "text": "fix it" })).await;
    let ask = kit.next_kind(&id, "approval").await;
    assert_eq!(ask["command"], "npm test");
    assert_eq!(ask["description"], "run the tests");
    let change = kit.next_kind(&id, "change").await;
    assert_eq!(change["change"]["state"], "waiting");
    assert_eq!(change["change"]["path"], "src/a.ts", "the absolute path of Codex is a path of the project");
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    kit.ok("assist.approve", json!({ "sessionId": id, "requestId": ask["requestId"], "decision": "allow" })).await;
    let events = kit.until_end(&id).await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert!(codex_log(&kit).iter().any(|l| l.contains("\"decision\":\"accept\"")));
    let usage = events.iter().rev().find(|e| e["kind"] == "usage").unwrap();
    assert_eq!(usage["usage"], json!({ "inputTokens": 60, "cachedTokens": 40, "outputTokens": 10, "costUsd": null }));
    let log = codex_log(&kit);
    assert!(log.iter().any(|l| l.contains("\"approvalPolicy\":\"on-request\"") && l.contains("\"sandbox\":\"read-only\"")), "Codex keeps its own read-only sandbox");
    assert!(log.iter().any(|l| l.contains("\"effort\":\"high\"")), "the level of the session goes to the turn");
    assert!(log.iter().any(|l| l.contains("\"model\":\"gpt-x\"")));
    // Codex starts with the plugins, the apps and the skills of the user turned off.
    assert!(log.iter().any(|l| l.starts_with("{\"argv\"") && l.contains("features.plugins=false") && l.contains("skills.include_instructions=false")), "{log:?}");
    let got = kit.ok("assist.session.get", json!({ "sessionId": id })).await;
    assert_eq!(got["turns"][0]["text"], "Looking. Done.");
    // The step of the command shows as a step.
    assert!(got["turns"][0]["steps"].as_array().unwrap().iter().any(|s| s["tool"] == "command" && s["target"] == "ls"));
    // "No" is a decline.
    kit.ok("assist.send", json!({ "sessionId": id, "text": "again" })).await;
    let ask = kit.next_kind(&id, "approval").await;
    kit.ok("assist.approve", json!({ "sessionId": id, "requestId": ask["requestId"], "decision": "deny" })).await;
    kit.until_end(&id).await;
    assert!(codex_log(&kit).iter().any(|l| l.contains("\"decision\":\"decline\"")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plan_declines_the_change_and_the_command_and_keep_writes() {
    let mut kit = kit().await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Chatgpt, "default").unwrap();
    kit.allow(true, true);
    // Plan: no proposal, no question about the command.
    let id = session(&kit, json!({ "mode": "plan", "commands": true })).await;
    let events = kit.turn(&id, "plan it").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert!(!events.iter().any(|e| e["kind"] == "change" || e["kind"] == "approval"), "{events:?}");
    assert!(events.iter().any(|e| e["kind"] == "step" && e["state"] == "failed" && e["reason"].as_str().is_some_and(|r| r.contains("Plan mode"))));
    assert!(codex_log(&kit).iter().any(|l| l.contains("\"decision\":\"decline\"")));
    assert!(events.iter().any(|e| e["kind"] == "plan"));
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    assert!(codex_log(&kit).iter().any(|l| l.contains("Plan mode")), "the instructions tell the plan mode");
    // Keep: the change is written at once and can be undone.
    let id = session(&kit, json!({ "mode": "keep" })).await;
    kit.ok("assist.send", json!({ "sessionId": id, "text": "do it" })).await;
    let change = kit.next_kind(&id, "change").await;
    assert_eq!(change["change"]["state"], "kept");
    assert_eq!(kit.a_file("src/a.ts"), "one\nTWO\nthree\n");
    kit.until_end(&id).await;
    kit.ok("assist.change.mark", json!({ "sessionId": id, "changeId": change["change"]["id"], "state": "skipped" })).await;
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
}
