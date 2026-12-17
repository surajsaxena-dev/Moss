//! A whole session with Claude Code, with a fake Claude Code that speaks stream-json and the control
//! protocol: the start, the models and their levels, a turn, a tool permission that Enigma answers,
//! a proposed change that you keep or skip, an interrupt, and what each mode enforces.

mod common;

use common::*;
use enigma_net::Vault;
use serde_json::{Value, json};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn models_levels_and_accounts_come_from_claude_code() {
    let kit = Kit::new().await;
    kit.set_script(script(models()));
    // The account fields of `.claude.json`: only the named ones are read, never a token.
    std::fs::write(
        kit.home.join(".claude.json"),
        r#"{"oauthAccount":{"accountUuid":"acc-1","organizationUuid":"org-1","emailAddress":"sam@example.com","organizationName":"Acme","accessToken":"SECRET-TOKEN"},"projects":{}}"#,
    )
    .unwrap();
    let out = kit.ok("assist.providers", json!({ "deep": true })).await;
    let claude = &out["providers"][0];
    assert_eq!(claude["id"], "claude");
    assert_eq!(claude["installed"], true);
    assert_eq!(claude["version"], "2.1.330");
    assert_eq!(claude["effortSource"], "initialize");
    let models = claude["models"].as_array().unwrap();
    assert_eq!(models.len(), 3);
    assert_eq!(models[0]["efforts"], json!(["low", "medium", "high"]));
    assert_eq!(models[1]["efforts"], json!(["low", "medium", "high", "xhigh", "max"]));
    assert_eq!(models[2]["efforts"], json!([]), "a model with no thinking has no level");
    assert_eq!(claude["modes"], json!(["plan", "ask", "keep", "auto"]));
    assert_eq!(claude["ultracode"]["available"], false);
    let auth = &claude["profiles"][0]["auth"];
    assert_eq!(auth["signedIn"], true);
    assert_eq!(auth["plan"], "max");
    assert_eq!(auth["email"], "sam@example.com");
    assert_eq!(auth["account"], "s•••@example.com");
    assert_eq!(auth["accountId"], "acc-1");
    assert_eq!(auth["orgId"], "org-1");
    assert!(!out.to_string().contains("SECRET-TOKEN"));
    // The programs that are not installed say so.
    assert_eq!(out["providers"][1]["installed"], false);
    assert_eq!(out["providers"][2]["installed"], false);
    // The probe sent no prompt: the fake saw an initialize and no user message.
    assert!(kit.log().iter().any(|l| l.get("initialize").is_some()));
    assert!(!kit.log().iter().any(|l| l.get("user").is_some()));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_model_list_is_never_empty_when_signed_in() {
    let kit = Kit::new().await;
    // Claude Code answers `initialize` with no model: the list comes from its help.
    kit.set_script(script(Value::Null));
    let out = kit.ok("assist.providers", json!({ "deep": true })).await;
    let claude = &out["providers"][0];
    assert_eq!(claude["effortSource"], "help");
    let models = claude["models"].as_array().unwrap();
    assert_eq!(models.iter().map(|m| m["value"].as_str().unwrap()).collect::<Vec<_>>(), ["default", "fable", "opus", "sonnet"]);
    assert!(models.iter().all(|m| m["efforts"] == json!(["low", "medium", "high", "xhigh", "max"])));
    // Signed out: no model, and the problem says why.
    let mut s = script(models_json());
    s["auth"] = json!({ "loggedIn": false });
    kit.set_script(s);
    let out = kit.ok("assist.providers", json!({ "refresh": true })).await;
    assert_eq!(out["providers"][0]["models"], json!([]));
    assert_eq!(out["providers"][0]["profiles"][0]["auth"]["signedIn"], false);
    assert!(out["providers"][0]["profiles"][0]["problem"].as_str().unwrap().contains("Sign in"));
}

fn models_json() -> Value {
    models()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_fresh_look_after_a_sign_in_makes_every_look_fresh() {
    let kit = Kit::new().await;
    let mut s = script(models());
    s["auth"] = json!({ "loggedIn": false });
    kit.set_script(s);
    let out = kit.ok("assist.providers", json!({})).await;
    assert_eq!(out["providers"][0]["profiles"][0]["auth"]["signedIn"], false);
    // The sign-in ends; the page looks again, deep and fresh, as the card of a sign-in does.
    kit.set_script(script(models()));
    let out = kit.ok("assist.providers", json!({ "deep": true, "refresh": true })).await;
    assert_eq!(out["providers"][0]["profiles"][0]["auth"]["signedIn"], true);
    // A plain look (Pulse asks this way) is not the old one of 30 seconds.
    let out = kit.ok("assist.providers", json!({})).await;
    assert_eq!(out["providers"][0]["profiles"][0]["auth"]["signedIn"], true);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_streams_asks_enigma_and_keeps_a_proposal() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([
        { "think": "Let me look." },
        { "say": "Hello " },
        { "tool": { "name": "Read", "id": "t1", "input": { "file_path": format!("{}/src/a.ts", kit.project.display()) }, "response": { "ok": true } } },
        { "tool": { "name": "Read", "id": "t2", "input": { "file_path": format!("{}/.env", kit.project.display()) } } },
        { "tool": { "name": "WebFetch", "id": "t3", "input": { "url": "https://example.com" } } },
        { "tool": { "name": "Agent", "id": "t4", "agent_id": "sub-1", "input": { "subagent_type": "x" } } },
        { "tool": { "name": "Write", "id": "t5", "input": { "file_path": format!("{}/src/a.ts", kit.project.display()), "content": "x" } } },
        suggest("src/a.ts", "two", "TWO"),
        { "say": "world" }
    ]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    let events = kit.turn(&session, "Rename two to TWO").await;
    assert_eq!(*kinds(&events).first().unwrap(), "turn");
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert_eq!(text_of(&events), "Hello world");
    assert!(events.iter().any(|e| e["kind"] == "thinking" && e["delta"] == "Let me look."));
    assert!(events.iter().any(|e| e["kind"] == "usage"));
    // The order of the events: seq goes up.
    let seqs: Vec<u64> = events.iter().map(|e| e["seq"].as_u64().unwrap()).collect();
    assert!(seqs.windows(2).all(|w| w[0] < w[1]), "{seqs:?}");
    // Each call went through the guard of Enigma, in the hook, before Claude Code ran it.
    let out = kit.outcomes();
    let by = |name: &str| out.iter().find(|o| o["tool"] == name).unwrap().clone();
    assert_eq!(by("Read")["ran"], true);
    for denied in ["WebFetch", "Agent", "Write"] {
        assert_eq!(by(denied)["ran"], false, "{denied}");
        assert_eq!(by(denied)["hook"]["hookSpecificOutput"]["permissionDecision"], "deny", "{denied}");
    }
    let reads: Vec<_> = out.iter().filter(|o| o["tool"] == "Read").collect();
    assert_eq!(reads[1]["ran"], false, "a secret file is not read");
    assert!(reads[1]["hook"]["hookSpecificOutput"]["permissionDecisionReason"].as_str().unwrap().contains("secrets"));
    assert!(events.iter().any(|e| e["kind"] == "step" && e["state"] == "denied" && e["target"] == ".env"));
    // The change waits for you: the file on disk is as it was.
    let change = events.iter().find(|e| e["kind"] == "change").expect("a change");
    assert_eq!(change["change"]["state"], "waiting");
    assert_eq!(change["change"]["path"], "src/a.ts");
    assert!(change["change"]["diff"].as_str().unwrap().contains("+TWO"));
    assert!(change["change"].get("applied").is_none());
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    // The arguments: Enigma's locks, and the thinking level left out (Auto).
    let argv = kit.last_argv();
    assert_eq!(kit.flag("--tools").as_deref(), Some("Read,Grep,Glob,AskUserQuestion"));
    assert_eq!(kit.flag("--permission-prompt-tool").as_deref(), Some("stdio"));
    assert!(!argv.contains(&"--effort".to_owned()) && !argv.contains(&"--model".to_owned()));
    for bad in ["--permission-mode", "--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"] {
        assert!(!argv.contains(&bad.to_owned()), "{bad}");
    }
    // Keep it, and the record says so; the record has no way to undo.
    let change_id = change["change"]["id"].as_str().unwrap().to_owned();
    kit.ok("assist.change.mark", json!({ "sessionId": session, "changeId": change_id, "state": "kept" })).await;
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    let turn = &got["turns"][0];
    assert_eq!(turn["text"], "Hello world");
    assert_eq!(turn["state"], "done");
    assert_eq!(turn["model"], "claude-fake-1");
    assert_eq!(turn["changes"][0]["state"], "kept");
    assert!(!got.to_string().contains("\"applied\""));
    assert_eq!(got["session"]["usage"]["turns"], 1);
    assert_eq!(got["session"]["state"], "idle");
    assert_eq!(got["session"]["title"], "Rename two to TWO");
    // The ledger has the usage of the model, the files that went out, and no prompt text.
    let ledger = kit.ok("assist.ledger", json!({ "days": 7 })).await;
    let row = &ledger["days"][0];
    assert_eq!(row["model"], "claude-fake-1");
    assert_eq!(row["provider"], "claude");
    assert_eq!(row["turns"], 1);
    assert_eq!(ledger["sent"][0]["files"], json!(["src/a.ts"]));
    assert!(!ledger.to_string().contains("Rename two"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_skipped_proposal_is_marked_skipped() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([suggest("src/new.ts", "", "export const x = 1;\n"), suggest("src/a.ts", "nope", "x")]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    let events = kit.turn(&session, "make a file").await;
    let changes: Vec<&Value> = events.iter().filter(|e| e["kind"] == "change").collect();
    assert_eq!(changes.len(), 1, "the second change does not fit the file, so it is refused");
    assert_eq!(changes[0]["change"]["isNew"], true);
    assert!(!kit.project.join("src/new.ts").exists());
    let id = changes[0]["change"]["id"].as_str().unwrap();
    kit.ok("assist.change.mark", json!({ "sessionId": session, "changeId": id, "state": "skipped" })).await;
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["turns"][0]["changes"][0]["state"], "skipped");
    // A refusal: a change that does not exist.
    assert_eq!(kit.err("assist.change.mark", json!({ "sessionId": session, "changeId": "sg_abcdef1234", "state": "kept" })).await.code, "E_NOT_FOUND");
    assert_eq!(kit.err("assist.change.mark", json!({ "sessionId": session, "changeId": id, "state": "waiting" })).await.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_waits_for_your_answer_and_needs_shell() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let bash = |cmd: &str| json!({ "tool": { "name": "Bash", "id": "b1", "input": { "command": cmd, "description": "do it" }, "response": "out" } });
    let mut s = script(models());
    s["steps"] = json!([bash("echo hi")]);
    kit.set_script(s.clone());
    // No consent "shell" and no switch: the Bash tool is not even in the tools, and the guard refuses it.
    let session = kit.session(json!({ "commands": true })).await;
    let events = kit.turn(&session, "run it").await;
    assert!(!events.iter().any(|e| e["kind"] == "approval"));
    assert_eq!(kit.outcomes().last().unwrap()["ran"], false);
    assert!(!kit.flag("--tools").unwrap().contains("Bash"), "no shell consent, no Bash");
    // With the consent, the command waits for you.
    kit.allow(false, true);
    kit.ok("assist.send", json!({ "sessionId": session, "text": "run it" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    assert_eq!(ask["command"], "echo hi");
    assert_eq!(ask["description"], "do it");
    assert_eq!(ask["cwd"], kit.project.to_string_lossy().as_ref());
    assert!(kit.flag("--tools").unwrap().contains("Bash"));
    // "No" is a refusal, and Claude Code does not run it.
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "deny" })).await;
    kit.until_end(&session).await;
    let last = kit.outcomes().last().unwrap().clone();
    assert_eq!(last["ran"], false);
    assert_eq!(last["permission"]["behavior"], "deny");
    // "Yes" runs it, and "for this session" never asks again.
    kit.ok("assist.send", json!({ "sessionId": session, "text": "again" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "allow-session" })).await;
    kit.until_end(&session).await;
    let last = kit.outcomes().last().unwrap().clone();
    assert_eq!(last["ran"], true);
    assert_eq!(last["permission"]["updatedInput"]["command"], "echo hi");
    let events = kit.turn(&session, "a third time").await;
    assert!(!events.iter().any(|e| e["kind"] == "approval"), "allowed for the session");
    assert_eq!(kit.outcomes().last().unwrap()["ran"], true);
    // A screen cannot answer yes to a command that the mode or the switch does not allow.
    s["steps"] = json!([bash("echo other")]);
    kit.set_script(s);
    kit.ok("assist.send", json!({ "sessionId": session, "text": "other" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    kit.ok("assist.session.update", json!({ "sessionId": session, "commands": false })).await;
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "allow" })).await;
    kit.until_end(&session).await;
    assert_eq!(kit.outcomes().last().unwrap()["ran"], false, "commands are off now: the yes became a no");
    // Nothing waits any more.
    assert_eq!(kit.err("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "allow" })).await.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_question_of_the_assistant_waits_for_you() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([{ "tool": { "name": "AskUserQuestion", "id": "q1", "input": { "questions": [
        { "question": "Which one?", "header": "Pick", "options": [{ "label": "A", "description": "first" }, { "label": "B" }], "multiSelect": false }
    ] } } }]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    kit.ok("assist.send", json!({ "sessionId": session, "text": "ask me" })).await;
    let q = kit.next_kind(&session, "question").await;
    assert_eq!(q["questions"][0]["question"], "Which one?");
    assert_eq!(q["questions"][0]["options"][1]["label"], "B");
    let rid = q["requestId"].as_str().unwrap().to_owned();
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "allow", "answers": { "Which one?": "A" } })).await;
    kit.next_kind(&session, "answered").await;
    kit.until_end(&session).await;
    let last = kit.outcomes().last().unwrap().clone();
    assert_eq!(last["ran"], true);
    assert_eq!(last["permission"]["updatedInput"]["answers"], json!({ "Which one?": "A" }));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn plan_writes_nothing_runs_nothing_and_ends_with_a_plan() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(true, true);
    let mut s = script(models());
    s["steps"] = json!([
        { "tool": { "name": "Bash", "id": "b1", "input": { "command": "rm -rf src" } } },
        { "tool": { "name": "Edit", "id": "e1", "input": { "file_path": format!("{}/src/a.ts", kit.project.display()) } } },
        suggest("src/a.ts", "two", "TWO"),
        { "say": "1. Change two in src/a.ts." }
    ]);
    kit.set_script(s);
    // Plan needs no consent but the one of reading.
    let session = kit.session(json!({ "mode": "plan", "commands": true })).await;
    let events = kit.turn(&session, "plan it").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert_eq!(kit.flag("--tools").as_deref(), Some("Read,Grep,Glob,AskUserQuestion"), "no Bash, no Skill");
    assert_eq!(kit.flag("--allowedTools").as_deref(), Some("Read,Grep,Glob"), "no tool of Moss");
    let init = kit.log().iter().find_map(|l| l.get("initialize").cloned()).unwrap();
    assert!(init.get("sdkMcpServers").is_none(), "no suggest_change in Plan");
    // The guard refuses what the tool list left out.
    for o in kit.outcomes() {
        assert_eq!(o["ran"], false, "{o}");
    }
    // The tool of Moss is not there: the call failed.
    let mcp = kit.log().iter().find_map(|l| l.get("mcp").cloned()).unwrap();
    assert!(mcp["call"].is_null(), "{mcp}");
    assert!(!events.iter().any(|e| e["kind"] == "change"));
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    // It ends with a plan.
    let plan = events.iter().find(|e| e["kind"] == "plan").expect("a plan");
    assert_eq!(plan["text"], "1. Change two in src/a.ts.");
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["session"]["mode"], "plan");
    assert_eq!(got["turns"][0]["plan"], "1. Change two in src/a.ts.");
    assert_eq!(got["turns"][0]["mode"], "plan");
    // The instructions tell the plan mode.
    let init = kit.log().iter().find_map(|l| l.get("initialize").cloned()).unwrap();
    assert!(init["systemPrompt"][0].as_str().unwrap().contains("Plan mode"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keep_writes_as_they_come_and_you_can_undo() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    // Keep needs the consent "write": the screens get the details to offer it.
    let e = kit.err("assist.session.start", json!({ "provider": "claude", "repoId": kit.repo_id, "mode": "keep" })).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.as_ref().unwrap()["consent"], "needed");
    assert_eq!(e.details.as_ref().unwrap()["scope"], "write");
    kit.allow(true, false);
    let mut s = script(models());
    s["steps"] = json!([suggest("src/a.ts", "two", "TWO"), suggest("src/made.ts", "", "made\n")]);
    kit.set_script(s);
    let session = kit.session(json!({ "mode": "keep" })).await;
    let events = kit.turn(&session, "do both").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    let changes: Vec<&Value> = events.iter().filter(|e| e["kind"] == "change").collect();
    assert_eq!(changes.len(), 2);
    assert!(changes.iter().all(|c| c["change"]["state"] == "kept"));
    assert_eq!(kit.a_file("src/a.ts"), "one\nTWO\nthree\n");
    assert_eq!(kit.a_file("src/made.ts"), "made\n");
    // The screens are told that files changed.
    // Undo: the file is as it was, and a file that the change made is gone.
    let (id_a, id_b) = (changes[0]["change"]["id"].as_str().unwrap(), changes[1]["change"]["id"].as_str().unwrap());
    kit.ok("assist.change.mark", json!({ "sessionId": session, "changeId": id_a, "state": "skipped" })).await;
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    kit.ok("assist.change.mark", json!({ "sessionId": session, "changeId": id_b, "state": "skipped" })).await;
    assert!(!kit.project.join("src/made.ts").exists());
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["turns"][0]["changes"][0]["state"], "skipped");
    // An undo never goes over what you wrote after the change.
    let events = kit.turn(&session, "again").await;
    let id = events.iter().find(|e| e["kind"] == "change").unwrap()["change"]["id"].as_str().unwrap().to_owned();
    kit.write_project("src/a.ts", "my own text\n");
    let e = kit.err("assist.change.mark", json!({ "sessionId": session, "changeId": id, "state": "skipped" })).await;
    assert_eq!(e.code, "E_CONFLICT");
    assert_eq!(kit.a_file("src/a.ts"), "my own text\n");
    // The consent "write" can end: the next turn needs it again, and the undo too.
    kit.core.repos.set(&kit.repo_id, enigma_core::Scope::Write, false).unwrap();
    let e = kit.err("assist.send", json!({ "sessionId": session, "text": "more" })).await;
    assert_eq!(e.details.as_ref().unwrap()["scope"], "write");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keep_refuses_a_write_through_a_path_that_leaves_the_project() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(true, false);
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), kit.project.join("out")).unwrap();
    let mut s = script(models());
    s["steps"] = json!([
        suggest("../escape.txt", "", "x"),
        suggest("out/escape.txt", "", "x"),
        suggest(".git/hooks/pre-commit", "", "x"),
        suggest(".env", "SECRET=1", "SECRET=2"),
        suggest("src/ok.ts", "", "ok\n"),
    ]);
    kit.set_script(s);
    let session = kit.session(json!({ "mode": "keep" })).await;
    let events = kit.turn(&session, "go").await;
    let changes: Vec<&Value> = events.iter().filter(|e| e["kind"] == "change").collect();
    assert_eq!(changes.len(), 1, "only the honest change passes: {events:?}");
    assert_eq!(changes[0]["change"]["path"], "src/ok.ts");
    assert!(!outside.path().join("escape.txt").exists());
    assert_eq!(kit.a_file(".env"), "SECRET=1\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn auto_runs_a_fixed_read_only_list_and_logs_every_step() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    // Auto needs "write" and "shell".
    kit.allow(true, false);
    let e = kit.err("assist.session.start", json!({ "provider": "claude", "repoId": kit.repo_id, "mode": "auto" })).await;
    assert_eq!(e.details.as_ref().unwrap()["scope"], "shell");
    kit.allow(false, true);
    let bash = |id: &str, cmd: &str| json!({ "tool": { "name": "Bash", "id": id, "input": { "command": cmd }, "response": "out" } });
    let mut s = script(models());
    s["steps"] = json!([
        bash("b1", "git status --short"),
        bash("b2", "ls -la src"),
        bash("b3", "git status; rm -rf src"),
        bash("b4", "rm src/a.ts"),
        suggest("src/a.ts", "two", "TWO"),
    ]);
    kit.set_script(s);
    // Commands are off: the list runs with no question, the rest is refused with no question.
    let session = kit.session(json!({ "mode": "auto" })).await;
    let events = kit.turn(&session, "look around").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert!(!events.iter().any(|e| e["kind"] == "approval"));
    assert!(kit.flag("--tools").unwrap().contains("Bash"));
    let out = kit.outcomes();
    let bashes: Vec<&Value> = out.iter().filter(|o| o["tool"] == "Bash").collect();
    assert_eq!(bashes[0]["ran"], true);
    let run = bashes[0]["input"]["command"].as_str().unwrap();
    assert!(run.starts_with(&format!("cd {} && git --no-pager", kit.project.display())), "{run}");
    assert!(run.contains("core.fsmonitor=false"));
    assert_eq!(bashes[1]["ran"], true);
    assert_eq!(bashes[2]["ran"], false, "shell metacharacters");
    assert_eq!(bashes[3]["ran"], false, "not on the list, and commands are off");
    assert!(bashes[3]["permission"]["message"].as_str().unwrap().contains("git status"));
    // The change is written at once, as in Keep.
    assert_eq!(kit.a_file("src/a.ts"), "one\nTWO\nthree\n");
    assert!(events.iter().any(|e| e["kind"] == "step" && e["auto"] == true && e["tool"] == "Bash"));
    // Every step went to the log of Auto.
    let log = std::fs::read_to_string(kit.core.data_dir.join("assist/auto.log")).unwrap_or_default();
    for _ in 0..40 {
        if std::fs::read_to_string(kit.core.data_dir.join("assist/auto.log")).unwrap_or_default().contains("\"written\"") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    let log = std::fs::read_to_string(kit.core.data_dir.join("assist/auto.log")).unwrap_or(log);
    assert!(log.contains("git status --short"), "{log}");
    assert!(log.contains("\"written\"") && log.contains("src/a.ts"), "{log}");
    assert!(log.contains("refused"), "{log}");
    assert!(log.lines().all(|l| serde_json::from_str::<Value>(l).is_ok()));
    // With commands on, the others ask you.
    kit.ok("assist.session.update", json!({ "sessionId": session, "commands": true })).await;
    let mut s = script(models());
    s["steps"] = json!([bash("b5", "rm src/a.ts")]);
    kit.set_script(s);
    kit.ok("assist.send", json!({ "sessionId": session, "text": "remove" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    assert_eq!(ask["command"], "rm src/a.ts");
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": ask["requestId"], "decision": "deny" })).await;
    kit.until_end(&session).await;
    assert!(kit.project.join("src/a.ts").exists());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_interrupt_stops_the_turn_and_a_model_change_reaches_it() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([{ "say": "Working" }, { "wait_interrupt": true }]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    kit.ok("assist.send", json!({ "sessionId": session, "text": "long" })).await;
    kit.next_kind(&session, "text").await;
    // A second send waits: the session is busy.
    assert_eq!(kit.err("assist.send", json!({ "sessionId": session, "text": "again" })).await.code, "E_BUSY");
    // A new model goes to the program that runs now (the control request set_model).
    kit.ok("assist.session.update", json!({ "sessionId": session, "model": "opus" })).await;
    for _ in 0..100 {
        if kit.log().iter().any(|l| l["set_model"] == "opus") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(kit.log().iter().any(|l| l["set_model"] == "opus"), "{:?}", kit.log());
    let running = kit.ok("assist.sessions", json!({ "repoId": kit.repo_id })).await;
    assert_eq!(running["sessions"][0]["state"], "running");
    assert_eq!(kit.ok("assist.cancel", json!({ "sessionId": session })).await["cancelled"], true);
    let events = kit.until_end(&session).await;
    let end = events.last().unwrap();
    assert_eq!(end["kind"], "error");
    assert_eq!(end["state"], "cancelled");
    assert_eq!(end["error"]["code"], "cancelled");
    assert!(kit.log().iter().any(|l| l["interrupt"] == true), "Claude Code got a graceful interrupt");
    assert_eq!(kit.ok("assist.cancel", json!({ "sessionId": session })).await["cancelled"], false);
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["session"]["model"], "opus");
    assert_eq!(got["session"]["state"], "idle");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_thinking_level_is_one_of_the_levels_of_the_model() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.set_script(script(models()));
    let session = kit.session(json!({ "effort": "high" })).await;
    kit.turn(&session, "think").await;
    assert_eq!(kit.flag("--effort").as_deref(), Some("high"));
    // The usual model has three levels: "max" is refused with the levels in the message.
    let e = kit.err("assist.session.update", json!({ "sessionId": session, "effort": "max" })).await;
    assert_eq!(e.code, "E_INVALID");
    assert!(e.message.contains("low, medium, high"), "{}", e.message);
    // Opus has five.
    kit.ok("assist.session.update", json!({ "sessionId": session, "model": "opus", "effort": "max" })).await;
    kit.turn(&session, "think").await;
    assert_eq!((kit.flag("--effort").as_deref(), kit.flag("--model").as_deref()), (Some("max"), Some("opus")));
    // A model with no level: a level is refused, and a change to it goes back to Auto.
    assert_eq!(kit.err("assist.session.update", json!({ "sessionId": session, "model": "haiku", "effort": "low" })).await.code, "E_INVALID");
    let s = kit.ok("assist.session.update", json!({ "sessionId": session, "model": "haiku" })).await;
    assert_eq!(s["session"]["effort"], Value::Null, "Auto: the level that the model does not have is gone");
    kit.turn(&session, "think").await;
    assert!(!kit.last_argv().contains(&"--effort".to_owned()), "Auto leaves the flag out");
    // Explicit Auto.
    kit.ok("assist.session.update", json!({ "sessionId": session, "model": "opus", "effort": "xhigh" })).await;
    let s = kit.ok("assist.session.update", json!({ "sessionId": session, "effort": null })).await;
    assert_eq!(s["session"]["effort"], Value::Null);
    // Not a word of small letters.
    assert_eq!(kit.err("assist.session.start", json!({ "provider": "claude", "repoId": kit.repo_id, "effort": "HIGH!" })).await.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_consent_of_the_provider_comes_first() {
    let mut kit = Kit::new().await;
    kit.set_script(script(models()));
    let session = kit.session(json!({})).await;
    let e = kit.err("assist.send", json!({ "sessionId": session, "text": "hi" })).await;
    assert_eq!(e.code, "E_DENIED");
    let d = e.details.unwrap();
    assert_eq!((d["consent"].as_str(), d["scope"].as_str()), (Some("needed"), Some("claude")));
    // The dialog asks, and says where the code goes.
    let out = kit.ok("assist.consent", json!({ "repoId": kit.repo_id, "provider": "claude" })).await;
    assert_eq!(out["granted"], true);
    kit.turn(&session, "hi").await;
    // It can be taken back: no dialog, and the turn that runs stops.
    let out = kit.ok("assist.consent", json!({ "repoId": kit.repo_id, "provider": "claude", "allow": false })).await;
    assert_eq!(out["granted"], false);
    assert_eq!(kit.err("assist.send", json!({ "sessionId": session, "text": "hi" })).await.code, "E_DENIED");
    // A "no" in the dialog is a refusal.
    let no = Kit::with(false).await;
    assert_eq!(no.err("assist.consent", json!({ "repoId": no.repo_id, "provider": "claude" })).await.code, "E_CONFIRM_DENIED");
    assert_eq!(no.err("agent.consent", json!({ "repoId": no.repo_id })).await.code, "E_CONFIRM_DENIED");
    // A bad call.
    assert_eq!(kit.err("assist.send", json!({ "sessionId": "nope", "text": "x" })).await.code, "E_INVALID");
    assert_eq!(kit.err("assist.send", json!({ "sessionId": "as_abcdef1234", "text": "x" })).await.code, "E_NOT_FOUND");
    assert_eq!(kit.err("assist.send", json!({ "sessionId": session, "text": "" })).await.code, "E_INVALID");
    assert_eq!(kit.err("assist.send", json!({ "sessionId": session, "text": "x", "extra": 1 })).await.code, "E_INVALID");
    assert_eq!(kit.err("assist.session.start", json!({ "provider": "gemini", "repoId": kit.repo_id })).await.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn ultracode_stays_off() {
    let kit = Kit::new().await;
    kit.set_script(script(models()));
    let e = kit.err("assist.session.start", json!({ "provider": "claude", "repoId": kit.repo_id, "ultracode": true })).await;
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(e.message.contains("Ultracode is off"));
    let session = kit.session(json!({})).await;
    assert_eq!(kit.err("assist.session.update", json!({ "sessionId": session, "ultracode": true })).await.code, "E_UNAVAILABLE");
    const { assert!(!enigma_assist::service::ULTRACODE_ENABLED) };
    // A sub-agent of Claude Code that asks goes through the same checks, and an Agent call is refused.
    let mut kit = kit;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([
        { "tool": { "name": "Read", "id": "r1", "agent_id": "sub-1", "input": { "file_path": format!("{}/.env", kit.project.display()) } } },
        { "tool": { "name": "Bash", "id": "r2", "agent_id": "sub-1", "input": { "command": "ls" } } },
    ]);
    kit.set_script(s);
    kit.turn(&session, "go").await;
    assert!(kit.outcomes().iter().all(|o| o["ran"] == false), "{:?}", kit.outcomes());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_api_key_goes_to_the_vault_and_only_into_the_program() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let key = "sk-ant-api03-abcdefghijklmnop";
    let out = kit.ok("assist.auth.key", json!({ "provider": "claude", "value": key })).await;
    assert_eq!(out, json!({ "provider": "claude", "profileId": "default", "hasKey": true }));
    assert!(!out.to_string().contains(key));
    assert!(kit.vault.exists("assist.claude.default.api-key").unwrap());
    let providers = kit.ok("assist.providers", json!({ "refresh": true })).await;
    assert_eq!(providers["providers"][0]["profiles"][0]["hasKey"], true);
    assert!(!providers.to_string().contains(key));
    kit.set_script(script(models()));
    let session = kit.session(json!({})).await;
    kit.turn(&session, &format!("my key is {key}, do not leak it")).await;
    assert_eq!(kit.last_env()["has_key"], true, "the key is in the environment of the program");
    // The prompt that the program got, and the record of the turn, hide the value of the vault.
    let user = kit.log().iter().find_map(|l| l.get("user").and_then(Value::as_str).map(str::to_owned)).unwrap();
    assert!(!user.contains(key) && user.contains("••••••"), "{user}");
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert!(!got.to_string().contains(key));
    // Antigravity signs in with Google only.
    assert_eq!(kit.err("assist.auth.key", json!({ "provider": "antigravity", "value": key })).await.code, "E_INVALID");
    // Removing the key.
    assert_eq!(kit.err("assist.auth.key", json!({ "provider": "claude", "value": "short" })).await.code, "E_INVALID");
    let out = kit.ok("assist.auth.key", json!({ "provider": "claude", "value": null })).await;
    assert_eq!(out["hasKey"], false);
    assert!(!kit.vault.exists("assist.claude.default.api-key").unwrap());
    kit.turn(&session, "again").await;
    assert_eq!(kit.last_env()["has_key"], false);
    // A "no" in the dialog keeps nothing.
    let no = Kit::with(false).await;
    assert_eq!(no.err("assist.auth.key", json!({ "provider": "claude", "value": key })).await.code, "E_CONFIRM_DENIED");
    assert!(!no.vault.exists("assist.claude.default.api-key").unwrap());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn sign_in_and_install_run_in_one_task_terminal() {
    let kit = Kit::new().await;
    kit.set_script(script(models()));
    let login = json!({ "provider": "claude", "repoId": kit.repo_id, "cols": 100, "rows": 30 });
    // A terminal needs the consent "shell".
    let e = kit.err("assist.auth.login", login.clone()).await;
    assert_eq!(e.details.as_ref().unwrap()["scope"], "shell");
    kit.allow(false, true);
    let out = kit.ok("assist.auth.login", login.clone()).await;
    assert_eq!(out["terminal"]["id"], "t_fake");
    kit.ok("assist.auth.login", login.clone()).await;
    let tasks = kit.terms.tasks.lock().unwrap().clone();
    assert_eq!(tasks.len(), 2);
    // The same task id: one id is one terminal, so a second click never opens another.
    assert_eq!(tasks[0].1.id, tasks[1].1.id);
    assert_eq!(tasks[0].1.id, "assist:claude:default:login");
    // The program is an absolute path, found as the sessions find it.
    assert_eq!(tasks[0].1.program, FAKE_CLAUDE);
    assert!(std::path::Path::new(&tasks[0].1.program).is_absolute());
    assert_eq!(tasks[0].1.args, ["auth", "login"]);
    // A profile signs in with its own folder.
    let pf = kit.ok("assist.profile.add", json!({ "provider": "claude", "name": "Work" })).await["profile"]["id"].as_str().unwrap().to_owned();
    kit.ok("assist.auth.login", json!({ "provider": "claude", "profileId": pf, "repoId": kit.repo_id, "cols": 80, "rows": 24 })).await;
    let tasks = kit.terms.tasks.lock().unwrap().clone();
    let (_, work) = tasks.last().unwrap();
    assert_eq!(work.id, format!("assist:claude:{pf}:login"));
    assert!(work.env.iter().any(|(k, v)| k == "CLAUDE_CONFIG_DIR" && v.contains(&pf)));
    // A program that is not installed: not found.
    let e = kit.err("assist.auth.login", json!({ "provider": "chatgpt", "repoId": kit.repo_id, "cols": 80, "rows": 24 })).await;
    assert_eq!(e.code, "E_NOT_FOUND");
    // The install asks you first, and runs the official command in a shell of the terminal.
    let install = json!({ "provider": "chatgpt", "repoId": kit.repo_id, "cols": 80, "rows": 24 });
    kit.ok("assist.install", install.clone()).await;
    let tasks = kit.terms.tasks.lock().unwrap().clone();
    let (_, spec) = tasks.last().unwrap();
    assert_eq!((spec.id.as_str(), spec.program.as_str()), ("assist:chatgpt:install", "/bin/sh"));
    assert_eq!(spec.args, ["-c", "npm install -g @openai/codex"]);
    // A "no" in the dialog opens nothing.
    let no = Kit::with(false).await;
    no.allow(false, true);
    let before = no.terms.tasks.lock().unwrap().len();
    assert_eq!(no.err("assist.install", json!({ "provider": "claude", "repoId": no.repo_id, "cols": 80, "rows": 24 })).await.code, "E_CONFIRM_DENIED");
    assert_eq!(no.terms.tasks.lock().unwrap().len(), before);
    // A bad size.
    assert_eq!(kit.err("assist.auth.login", json!({ "provider": "claude", "repoId": kit.repo_id, "cols": 1, "rows": 24 })).await.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_budget_stops_a_turn_and_the_next_one() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([{ "say": "a" }, { "say": "b" }, { "say": "c" }, { "say": "d" }]);
    kit.set_script(s);
    let session = kit.session(json!({ "budget": { "maxTokens": 150 } })).await;
    let events = kit.turn(&session, "go").await;
    let end = events.last().unwrap();
    assert_eq!(end["kind"], "error", "{events:?}");
    assert_eq!(end["error"]["code"], "budget");
    assert!(end["error"]["message"].as_str().unwrap().contains("Raise the budget"));
    let e = kit.err("assist.send", json!({ "sessionId": session, "text": "more" })).await;
    assert_eq!(e.code, "E_LIMIT");
    assert_eq!(e.details.unwrap()["budget"], true);
    // The day of a profile has a budget too.
    let out = kit.ok("assist.budget", json!({ "provider": "claude", "dailyUsd": 5.0, "dailyTokens": null })).await;
    assert_eq!(out["budget"]["dailyUsd"], 5.0);
    assert_eq!(kit.err("assist.budget", json!({ "provider": "claude", "dailyUsd": -1.0, "dailyTokens": null })).await.code, "E_INVALID");
    kit.ok("assist.budget", json!({ "provider": "claude", "dailyUsd": 0.01, "dailyTokens": null })).await;
    let other = kit.session(json!({})).await;
    // The first turn cost $0.25: the day is over the budget of one cent.
    assert_eq!(kit.err("assist.send", json!({ "sessionId": other, "text": "x" })).await.code, "E_LIMIT");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_skill_and_a_server_that_you_turn_on_ask_at_each_use() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.write_project(".claude/skills/lint/SKILL.md", "---\nname: lint\ndescription: Checks style\nallowed-tools: Bash\n---\nRun it.\n");
    kit.write_project(".mcp.json", r#"{"mcpServers":{"docs":{"url":"https://mcp.example.com/x"},"files":{"command":"npx","args":["-y","fs","--token","abcdefabcdefabcdefabcdef"]}}}"#);
    let mut s = script(models());
    s["steps"] = json!([
        { "tool": { "name": "Skill", "id": "k1", "input": { "skill": "moss-skills:lint", "args": "src" } } },
        { "tool": { "name": "mcp__docs__search", "id": "k2", "input": { "q": "x" } } },
        { "tool": { "name": "mcp__other__thing", "id": "k3", "input": {} } },
    ]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    let extras = kit.ok("assist.extras", json!({ "sessionId": session })).await;
    assert_eq!(extras["skills"][0]["name"], "lint");
    assert_eq!(extras["skills"][0]["on"], false);
    let docs = extras["mcp"].as_array().unwrap().iter().find(|m| m["name"] == "docs").unwrap();
    assert_eq!(docs["host"], "mcp.example.com");
    assert_eq!(docs["command"], Value::Null);
    let files = extras["mcp"].as_array().unwrap().iter().find(|m| m["name"] == "files").unwrap();
    assert_eq!(files["command"], "npx -y fs --token •••", "a token never leaves Enigma");
    // Off: refused with no question.
    kit.turn(&session, "go").await;
    assert!(kit.outcomes().iter().all(|o| o["ran"] == false));
    assert!(!kit.flag("--tools").unwrap().contains("Skill"));
    // A server that runs a program needs the consent "shell".
    let e = kit.err("assist.session.update", json!({ "sessionId": session, "mcp": ["files"] })).await;
    assert_eq!(e.details.as_ref().unwrap()["scope"], "shell");
    assert_eq!(kit.err("assist.session.update", json!({ "sessionId": session, "mcp": ["ghost"] })).await.code, "E_INVALID");
    // The dialog names what turns on, and a "no" turns on nothing.
    let no = Kit::with(false).await;
    no.write_project(".claude/skills/lint/SKILL.md", "---\nname: lint\ndescription: x\n---\n");
    let nos = no.session(json!({})).await;
    assert_eq!(no.err("assist.session.update", json!({ "sessionId": nos, "skills": ["lint"] })).await.code, "E_CONFIRM_DENIED");
    // A "yes" turns them on.
    let s = kit.ok("assist.session.update", json!({ "sessionId": session, "skills": ["lint"], "mcp": ["docs"] })).await;
    assert_eq!(s["session"]["skills"], json!(["lint"]));
    assert_eq!(s["session"]["mcp"], json!(["docs"]));
    kit.ok("assist.send", json!({ "sessionId": session, "text": "go" })).await;
    let ask = kit.next_kind(&session, "tool").await;
    assert_eq!((ask["source"].as_str(), ask["name"].as_str()), (Some("skill"), Some("lint")));
    assert_eq!(ask["input"], "src");
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": ask["requestId"], "decision": "allow" })).await;
    let ask = kit.next_kind(&session, "tool").await;
    assert_eq!((ask["source"].as_str(), ask["name"].as_str(), ask["tool"].as_str()), (Some("mcp"), Some("docs"), Some("search")));
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": ask["requestId"], "decision": "deny" })).await;
    kit.until_end(&session).await;
    let out = kit.outcomes();
    let last3 = &out[out.len() - 3..];
    assert_eq!((last3[0]["ran"].clone(), last3[1]["ran"].clone(), last3[2]["ran"].clone()), (json!(true), json!(false), json!(false)));
    // The copy of the skill has only its name and its description; the plugin folder is given to Claude Code.
    assert!(kit.flag("--tools").unwrap().contains("Skill"));
    assert!(!kit.flag("--allowedTools").unwrap().contains("Skill"), "each use asks");
    assert!(kit.flag("--plugin-dir").is_some());
    let cfg: Value = serde_json::from_str(&kit.flag("--mcp-config").unwrap()).unwrap();
    assert!(cfg["mcpServers"]["docs"].is_object() && cfg["mcpServers"].get("files").is_none());
    let init = kit.log().iter().rev().find_map(|l| l.get("initialize").cloned()).unwrap();
    assert_eq!(init["skills"], json!(["moss-skills:lint"]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_branches_from_a_turn_and_closes() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([{ "say": "one" }]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    let events = kit.turn(&session, "first").await;
    let turn_id = events[0]["turnId"].as_str().unwrap().to_owned();
    kit.turn(&session, "second").await;
    // The second turn continues the session of the program.
    assert!(kit.flag("--resume").is_some());
    kit.ok("assist.session.update", json!({ "sessionId": session, "mode": "plan" })).await;
    let fork = kit.ok("assist.session.fork", json!({ "sessionId": session, "turnId": turn_id })).await;
    let branch = fork["session"]["id"].as_str().unwrap().to_owned();
    // A copy starts in Ask, whatever the mode of its parent.
    assert_eq!(fork["session"]["mode"], "ask");
    assert_eq!(fork["session"]["parent"], json!({ "sessionId": session, "turnId": turn_id }));
    let got = kit.ok("assist.session.get", json!({ "sessionId": branch })).await;
    assert_eq!(got["turns"].as_array().unwrap().len(), 1, "the turns up to the point");
    kit.turn(&branch, "third").await;
    assert!(kit.last_argv().contains(&"--fork-session".to_owned()));
    assert!(kit.flag("--resume-session-at").unwrap().starts_with("msg-uuid-"));
    assert_eq!(kit.err("assist.session.fork", json!({ "sessionId": session, "turnId": "at_nothere0000" })).await.code, "E_NOT_FOUND");
    // Close: the session and its turns go.
    kit.ok("assist.session.close", json!({ "sessionId": branch })).await;
    assert_eq!(kit.err("assist.session.get", json!({ "sessionId": branch })).await.code, "E_NOT_FOUND");
    assert_eq!(kit.ok("assist.sessions", json!({ "repoId": kit.repo_id })).await["sessions"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_you_drop_into_a_session_is_read_only_and_masked() {
    use base64::Engine;
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.vault.set("demo", b"vault-secret-value").unwrap();
    kit.set_script(script(models()));
    let session = kit.session(json!({})).await;
    let data = base64::engine::general_purpose::STANDARD.encode("a note with vault-secret-value in it");
    let out = kit.ok("assist.attach", json!({ "sessionId": session, "name": "../../notes.txt", "data": data })).await;
    let a = &out["attachment"];
    assert_eq!(a["name"], "notes.txt");
    assert_eq!(a["masked"], 1);
    let id = a["id"].as_str().unwrap();
    assert_eq!(kit.err("assist.attach", json!({ "sessionId": session, "name": "x", "data": "***" })).await.code, "E_INVALID");
    kit.ok("assist.send", json!({ "sessionId": session, "text": "read it", "context": { "attachments": [id], "files": ["src/a.ts", ".env"], "selection": { "path": "src/a.ts", "from": 1, "to": 2, "text": "one" } } })).await;
    kit.until_end(&session).await;
    let user = kit.log().iter().find_map(|l| l.get("user").and_then(Value::as_str).map(str::to_owned)).unwrap();
    assert!(user.contains("src/a.ts") && !user.contains(".env"), "a secret file is not named: {user}");
    assert!(user.contains("notes.txt") && user.contains("lines 1-2"), "{user}");
    // The stage copy has the value masked, and is read-only.
    let stage = kit.core.data_dir.join(format!("assist/sessions/{session}/stage"));
    let file = std::fs::read_dir(&stage).unwrap().next().unwrap().unwrap().path();
    assert!(!std::fs::read_to_string(&file).unwrap().contains("vault-secret-value"));
    assert!(std::fs::metadata(&file).unwrap().permissions().readonly());
    // A read of a stage file goes through the guard: allowed; the ledger lists it as sent.
    let ledger = kit.ok("assist.ledger", json!({})).await;
    assert!(ledger["sent"][0]["files"].to_string().contains("stage:"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn profiles_and_the_status_of_each() {
    let kit = Kit::new().await;
    kit.set_script(script(models()));
    let added = kit.ok("assist.profile.add", json!({ "provider": "claude", "name": "Work" })).await;
    let pf = added["profile"]["id"].as_str().unwrap().to_owned();
    assert!(pf.starts_with("pf_"));
    assert_eq!(kit.err("assist.profile.add", json!({ "provider": "claude", "name": "" })).await.code, "E_INVALID");
    assert_eq!(kit.err("assist.profile.add", json!({ "provider": "claude", "name": "x".repeat(41) })).await.code, "E_INVALID");
    let providers = kit.ok("assist.providers", json!({})).await;
    let profiles = providers["providers"][0]["profiles"].as_array().unwrap();
    assert_eq!((profiles.len(), profiles[0]["id"].as_str(), profiles[1]["name"].as_str()), (2, Some("default"), Some("Work")));
    // The status of a profile, with its key.
    kit.ok("assist.auth.key", json!({ "provider": "claude", "profileId": pf, "value": "sk-ant-api03-abcdefghijkl" })).await;
    let status = kit.ok("assist.auth.status", json!({ "provider": "claude", "profileId": pf, "refresh": true })).await;
    assert_eq!((status["installed"].clone(), status["hasKey"].clone()), (json!(true), json!(true)));
    assert_eq!(status["auth"]["method"], "apiKey");
    let default = kit.ok("assist.auth.status", json!({ "provider": "claude" })).await;
    assert_eq!((default["hasKey"].clone(), default["auth"]["method"].clone()), (json!(false), json!("subscription")));
    assert_eq!(kit.err("assist.auth.status", json!({ "provider": "claude", "profileId": "pf_nothere000" })).await.code, "E_NOT_FOUND");
    // A session of a profile runs with its own config folder.
    let mut kit = kit;
    kit.allow_claude();
    let s = kit.session(json!({ "profileId": pf })).await;
    kit.turn(&s, "hi").await;
    assert!(kit.last_env()["CLAUDE_CONFIG_DIR"].as_str().unwrap().contains(&pf));
    assert_eq!(kit.last_env()["has_key"], true);
    // Remove: the folder, the sign-in and the key go.
    assert_eq!(kit.err("assist.profile.remove", json!({ "provider": "claude", "profileId": "default" })).await.code, "E_INVALID");
    assert_eq!(kit.err("assist.profile.remove", json!({ "provider": "claude", "profileId": "pf_nothere000" })).await.code, "E_NOT_FOUND");
    assert_eq!(kit.ok("assist.profile.remove", json!({ "provider": "claude", "profileId": pf })).await["removed"], true);
    assert!(!kit.vault.exists(&format!("assist.claude.{pf}.api-key")).unwrap());
    let providers = kit.ok("assist.providers", json!({})).await;
    assert_eq!(providers["providers"][0]["profiles"].as_array().unwrap().len(), 1);
    // A "no" in the dialog removes nothing.
    let no = Kit::with(false).await;
    let pf = no.ok("assist.profile.add", json!({ "provider": "chatgpt", "name": "Other" })).await["profile"]["id"].as_str().unwrap().to_owned();
    assert_eq!(no.err("assist.profile.remove", json!({ "provider": "chatgpt", "profileId": pf })).await.code, "E_CONFIRM_DENIED");
    assert_eq!(no.ok("assist.providers", json!({})).await["providers"][1]["profiles"].as_array().unwrap().len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_stops_when_its_consent_ends_or_its_project_goes() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(true, false);
    let mut s = script(models());
    s["steps"] = json!([{ "say": "Working" }, { "wait_interrupt": true }]);
    kit.set_script(s);
    // The consent "write" ends: the turn of a session that writes stops.
    let session = kit.session(json!({ "mode": "keep" })).await;
    kit.ok("assist.send", json!({ "sessionId": session, "text": "long" })).await;
    kit.next_kind(&session, "text").await;
    kit.ok("repo.revoke", json!({ "repoId": kit.repo_id, "scope": "write" })).await;
    let end = kit.until_end(&session).await;
    assert_eq!(end.last().unwrap()["error"]["code"], "cancelled");
    // A session in Ask does not need "write": revoking it does not stop its turn, but the project leaving does.
    kit.allow(true, false);
    let ask = kit.session(json!({})).await;
    kit.ok("assist.send", json!({ "sessionId": ask, "text": "long" })).await;
    kit.next_kind(&ask, "text").await;
    kit.ok("repo.revoke", json!({ "repoId": kit.repo_id, "scope": "write" })).await;
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(kit.ok("assist.sessions", json!({ "repoId": kit.repo_id })).await["sessions"].as_array().unwrap().iter().filter(|s| s["state"] == "running").count(), 1);
    kit.ok("repo.unmount", json!({ "repoId": kit.repo_id })).await;
    let end = kit.until_end(&ask).await;
    assert_eq!(end.last().unwrap()["error"]["code"], "cancelled");
    // Its consent is gone with the project.
    assert!(!kit.svc.has_consent(&kit.repo_id, enigma_assist::types::ProviderId::Claude, "default"));
}
