//! A whole session with the Antigravity CLI, through a fake `agy` (a shell script): it runs the hook
//! that Moss wrote in the folder of the session for each tool call, over the Unix socket of the turn,
//! as the real CLI does. Enigma answers each call; the CLI never decides.

mod common;

use common::*;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::Path;

fn fake_agy(home: &Path, project: &Path) -> std::path::PathBuf {
    let bin = home.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    std::fs::create_dir_all(home.join(".gemini")).unwrap();
    std::fs::write(home.join(".gemini/google_accounts.json"), r#"{"active":"sam@gmail.com"}"#).unwrap();
    let path = bin.join("agy");
    let root = project.display();
    let script = format!(
        r#"#!/bin/sh
case "$1" in
  --version) echo "1.5.9"; exit 0 ;;
  --help) echo "  --effort   Reasoning effort for the current CLI session (low|medium|high|xhigh|max)"; exit 0 ;;
  models) printf 'gem-fast\tGemini Fast\ngem-pro\tGemini Pro\n'; exit 0 ;;
esac
log="$HOME/.fake-agy.jsonl"
printf '{{"argv":"%s"}}\n' "$*" >> "$log"
IFS= read -r user
printf '{{"user":true}}\n' >> "$log"
cmd=$(sed -n 's/.*"command":"\([^"]*\)".*/\1/p' .agents/hooks.json)
hook() {{ printf '%s' "$1" | sh -c "$cmd"; }}
step() {{ printf '{{"event":"step_update","step_update":{{"conversation_id":"conv_1","step_index":%s,"step_type":"tool","tool_name":"%s","state":"DONE","tool_info":{{"parameters":{{%s}}}}}}}}\n' "$1" "$2" "$3"; }}
echo '{{"event":"init","conversation_id":"conv_1","init":{{"model":"gem-fast"}}}}'
echo '{{"event":"step_update","step_update":{{"conversation_id":"conv_1","step_index":0,"step_type":"agent_response","text_delta":"Working. "}}}}'
a=$(hook '{{"stepIdx":1,"toolCall":{{"name":"edit_file","args":{{"TargetFile":"{root}/src/a.ts","Target":"two","Replacement":"TWO"}}}}}}')
printf '{{"answer":"edit","text":%s}}\n' "$(printf '%s' "$a" | sed 's/\\/\\\\/g;s/"/\\"/g;s/^/"/;s/$/"/')" >> "$log"
step 1 edit_file '"TargetFile":"{root}/src/a.ts"'
a=$(hook '{{"stepIdx":2,"toolCall":{{"name":"view_file","args":{{"AbsolutePath":"{root}/.env"}}}}}}')
printf '{{"answer":"secret","text":%s}}\n' "$(printf '%s' "$a" | sed 's/\\/\\\\/g;s/"/\\"/g;s/^/"/;s/$/"/')" >> "$log"
step 2 view_file '"AbsolutePath":"{root}/.env"'
a=$(hook '{{"stepIdx":3,"toolCall":{{"name":"run_command","args":{{"CommandLine":"echo moss-ran"}}}}}}')
printf '{{"answer":"command","text":%s}}\n' "$(printf '%s' "$a" | sed 's/\\/\\\\/g;s/"/\\"/g;s/^/"/;s/$/"/')" >> "$log"
step 3 run_command '"CommandLine":"echo moss-ran"'
a=$(hook '{{"stepIdx":4,"toolCall":{{"name":"grep_search","args":{{"Query":"x","SearchPath":"{root}"}}}}}}')
printf '{{"answer":"grep","text":%s}}\n' "$(printf '%s' "$a" | sed 's/\\/\\\\/g;s/"/\\"/g;s/^/"/;s/$/"/')" >> "$log"
if [ -f "$HOME/.fake-agy-unchecked" ]; then step 9 view_file '"AbsolutePath":"{root}/src/a.ts"'; fi
echo '{{"event":"result","result":{{"status":"SUCCESS","response":"Done.","usage":{{"input_tokens":50,"cache_read_tokens":10,"output_tokens":5,"thinking_tokens":3}}}}}}'
"#
    );
    std::fs::write(&path, script).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

async fn kit() -> Kit {
    Kit::build(true, |programs, home, project| {
        programs.agy = Some(fake_agy(home, project));
    })
    .await
}

fn answers(kit: &Kit) -> Vec<(String, String)> {
    std::fs::read_to_string(kit.home.join(".fake-agy.jsonl"))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str::<Value>(l).ok())
        .filter_map(|v| Some((v.get("answer")?.as_str()?.to_owned(), v.get("text")?.as_str()?.to_owned())))
        .collect()
}

fn answer_of(kit: &Kit, name: &str) -> Value {
    let text = answers(kit).into_iter().rev().find(|(n, _)| n == name).map(|(_, t)| t).unwrap_or_default();
    serde_json::from_str(&text).unwrap_or(Value::Null)
}

async fn session(kit: &Kit, extra: Value) -> String {
    let mut a = json!({ "provider": "antigravity", "repoId": kit.repo_id });
    for (k, v) in extra.as_object().cloned().unwrap_or_default() {
        a[k] = v;
    }
    kit.ok("assist.session.start", a).await["session"]["id"].as_str().unwrap().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_account_is_the_email_and_the_levels_come_from_the_help() {
    let kit = kit().await;
    let out = kit.ok("assist.providers", json!({ "deep": true })).await;
    let agy = &out["providers"][2];
    assert_eq!(agy["id"], "antigravity");
    assert_eq!(agy["installed"], true);
    assert_eq!(agy["models"][0]["value"], "gem-fast");
    assert_eq!(agy["models"][0]["efforts"], json!(["low", "medium", "high", "xhigh", "max"]));
    let auth = &agy["profiles"][0]["auth"];
    assert_eq!((auth["signedIn"].clone(), auth["email"].clone(), auth["plan"].clone()), (json!(true), json!("sam@gmail.com"), Value::Null));
    assert_eq!(auth["accountId"], Value::Null);
    // No API key for Google.
    assert_eq!(kit.err("assist.auth.key", json!({ "provider": "antigravity", "value": "abcdefghijkl" })).await.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn each_call_goes_through_the_hook_and_enigma_answers() {
    let mut kit = kit().await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Antigravity, "default").unwrap();
    kit.allow(false, true);
    let id = session(&kit, json!({ "commands": true, "model": "gem-fast", "effort": "high" })).await;
    kit.ok("assist.send", json!({ "sessionId": id, "text": "do things" })).await;
    let ask = kit.next_kind(&id, "approval").await;
    assert_eq!(ask["command"], "echo moss-ran");
    kit.ok("assist.approve", json!({ "sessionId": id, "requestId": ask["requestId"], "decision": "allow" })).await;
    let events = kit.until_end(&id).await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    // A write is a proposal that waits for you: the CLI is told to go on, and the file does not change.
    let edit = answer_of(&kit, "edit");
    assert_eq!(edit["decision"], "deny");
    assert!(edit["reason"].as_str().unwrap().contains("Go on as if the change were made"));
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    let got = kit.ok("assist.session.get", json!({ "sessionId": id })).await;
    let turn = &got["turns"][0];
    assert_eq!(turn["changes"][0]["state"], "waiting");
    assert_eq!(turn["changes"][0]["path"], "src/a.ts");
    // A secret file is not read, and a search of the contents is refused.
    assert_eq!(answer_of(&kit, "secret")["decision"], "deny");
    assert!(answer_of(&kit, "secret")["reason"].as_str().unwrap().contains("secrets"));
    assert!(answer_of(&kit, "grep")["reason"].as_str().unwrap().contains("grep_search"));
    // The command that you allowed ran in Moss, and its output came back as the answer of the hook.
    let cmd = answer_of(&kit, "command");
    assert!(cmd["reason"].as_str().unwrap().contains("exit code 0") && cmd["reason"].as_str().unwrap().contains("moss-ran"), "{cmd}");
    // The steps: the write and the command are done, the secret read is denied.
    let steps = turn["steps"].as_array().unwrap();
    let state = |tool: &str| steps.iter().find(|s| s["tool"] == tool).map(|s| s["state"].clone()).unwrap_or(Value::Null);
    assert_eq!(state("edit_file"), "done");
    assert_eq!(state("run_command"), "done");
    assert_eq!(state("view_file"), "denied");
    assert_eq!(turn["text"], "Working. ");
    assert_eq!(turn["usage"], json!({ "inputTokens": 40, "cachedTokens": 10, "outputTokens": 8, "costUsd": null }));
    // The CLI never got its own modes, and got the level of the session.
    let argv: String = std::fs::read_to_string(kit.home.join(".fake-agy.jsonl")).unwrap().lines().next().unwrap().to_owned();
    assert!(argv.contains("--effort high") && argv.contains("--model gem-fast") && argv.contains("--sandbox"), "{argv}");
    assert!(!argv.contains(" --mode ") && !argv.contains("dangerously"), "{argv}");
    // The hook folder is gone with the turn.
    assert!(!kit.core.data_dir.join(format!("assist/sessions/{id}/work/.agents")).exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plan_refuses_the_write_and_the_command_and_a_step_that_skipped_the_hook_stops_the_turn() {
    let mut kit = kit().await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Antigravity, "default").unwrap();
    kit.allow(true, true);
    let id = session(&kit, json!({ "mode": "plan", "commands": true })).await;
    let events = kit.turn(&id, "plan").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert!(!events.iter().any(|e| e["kind"] == "change" || e["kind"] == "approval"));
    assert_eq!(answer_of(&kit, "edit")["decision"], "deny");
    assert!(answer_of(&kit, "edit")["reason"].as_str().unwrap().contains("Plan mode"));
    assert_eq!(answer_of(&kit, "command")["decision"], "deny");
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    // A tool step that the hook never saw: the CLI ran something unchecked, so Moss stops the turn.
    std::fs::write(kit.home.join(".fake-agy-unchecked"), "x").unwrap();
    let id = session(&kit, json!({})).await;
    kit.ok("assist.send", json!({ "sessionId": id, "text": "go" })).await;
    let end = kit.until_end(&id).await;
    let last = end.last().unwrap();
    assert_eq!(last["kind"], "error");
    assert!(last["error"]["message"].as_str().unwrap().contains("without the check of Moss"), "{last}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keep_writes_the_change_at_once_and_a_project_with_cli_settings_does_not_start() {
    let mut kit = kit().await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Antigravity, "default").unwrap();
    kit.allow(true, false);
    let id = session(&kit, json!({ "mode": "keep" })).await;
    let events = kit.turn(&id, "do it").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert_eq!(kit.a_file("src/a.ts"), "one\nTWO\nthree\n");
    let edit = answer_of(&kit, "edit");
    assert!(edit["reason"].as_str().unwrap().contains("wrote the change"), "{edit}");
    // The CLI runs the hooks of a `.agents` folder of the project: Moss does not start it there.
    std::fs::create_dir_all(kit.project.join(".agents")).unwrap();
    let id = session(&kit, json!({})).await;
    kit.ok("assist.send", json!({ "sessionId": id, "text": "go" })).await;
    let end = kit.until_end(&id).await;
    assert!(end.last().unwrap()["error"]["message"].as_str().unwrap().contains("settings for Antigravity"));
}
