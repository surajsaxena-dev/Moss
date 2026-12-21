//! Recovery and stale approvals: what happens when a consent ends while something waits, when an
//! answer comes for the wrong session, when a file changes after the assistant read it, when the
//! assistant program dies in a turn, and when a session asks for a mode that it has no consent for.
//!
//! These run on the fake Claude Code and a project in a temporary folder: no real assistant, no
//! network, no Keychain.

mod common;

use common::*;
use serde_json::{Value, json};

fn bash(cmd: &str) -> Value {
    json!({ "tool": { "name": "Bash", "id": "b1", "input": { "command": cmd, "description": "do it" }, "response": "out" } })
}

/// The states of the sessions of the project.
async fn states(kit: &Kit) -> Vec<String> {
    let list = kit.ok("assist.sessions", json!({ "repoId": kit.repo_id })).await;
    list["sessions"].as_array().unwrap().iter().map(|s| s["state"].as_str().unwrap_or("").to_owned()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_shell_consent_that_ends_turns_a_waiting_command_into_a_no() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(false, true);
    let mut s = script(models());
    s["steps"] = json!([bash("echo hi")]);
    kit.set_script(s);
    let session = kit.session(json!({ "commands": true })).await;
    kit.ok("assist.send", json!({ "sessionId": session, "text": "run it" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    // The consent ends while the command waits for you.
    kit.ok("repo.revoke", json!({ "repoId": kit.repo_id, "scope": "shell" })).await;
    kit.until_end(&session).await;
    let last = kit.outcomes().last().unwrap().clone();
    assert_eq!(last["ran"], false, "the command never ran: {last}");
    assert_eq!(last["permission"]["behavior"], "deny");
    // A yes that comes late finds nothing to allow.
    let e = kit.err("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "allow" })).await;
    assert_eq!(e.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_allowed_for_the_chat_asks_again_after_the_shell_consent_ends() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(false, true);
    let mut s = script(models());
    s["steps"] = json!([bash("echo hi")]);
    kit.set_script(s);
    let session = kit.session(json!({ "commands": true })).await;
    kit.ok("assist.send", json!({ "sessionId": session, "text": "run it" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "allow-session" })).await;
    kit.until_end(&session).await;
    assert_eq!(kit.outcomes().last().unwrap()["ran"], true);
    let events = kit.turn(&session, "again").await;
    assert!(!events.iter().any(|e| e["kind"] == "approval"), "allowed for this chat");
    assert_eq!(kit.outcomes().last().unwrap()["ran"], true);
    // The consent "shell" ends: no command runs, not even the one allowed for this chat.
    kit.ok("repo.revoke", json!({ "repoId": kit.repo_id, "scope": "shell" })).await;
    let events = kit.turn(&session, "without the consent").await;
    assert!(!events.iter().any(|e| e["kind"] == "approval"));
    assert_eq!(kit.outcomes().last().unwrap()["ran"], false);
    // The consent comes back: what you allowed under the one that ended asks again.
    kit.allow(false, true);
    kit.ok("assist.send", json!({ "sessionId": session, "text": "with a new consent" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    assert_eq!(ask["command"], "echo hi");
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": rid, "decision": "deny" })).await;
    kit.until_end(&session).await;
    assert_eq!(kit.outcomes().last().unwrap()["ran"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_answer_for_another_session_allows_nothing() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(false, true);
    let mut s = script(models());
    s["steps"] = json!([bash("echo hi")]);
    kit.set_script(s);
    let waiting = kit.session(json!({ "commands": true })).await;
    let other = kit.session(json!({ "commands": true })).await;
    kit.ok("assist.send", json!({ "sessionId": waiting, "text": "run it" })).await;
    let ask = kit.next_kind(&waiting, "approval").await;
    let rid = ask["requestId"].as_str().unwrap().to_owned();
    // The request of one session, answered through another one.
    let e = kit.err("assist.approve", json!({ "sessionId": other, "requestId": rid, "decision": "allow-session" })).await;
    assert_eq!(e.code, "E_NOT_FOUND");
    // The command still waits in its own session, and its own "no" is the answer.
    kit.ok("assist.approve", json!({ "sessionId": waiting, "requestId": rid, "decision": "deny" })).await;
    kit.until_end(&waiting).await;
    assert_eq!(kit.outcomes().last().unwrap()["ran"], false);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_mode_that_writes_needs_its_consents_when_a_session_changes_to_it() {
    let kit = Kit::new().await;
    kit.allow_claude();
    let session = kit.session(json!({})).await;
    for mode in ["keep", "auto"] {
        let e = kit.err("assist.session.update", json!({ "sessionId": session, "mode": mode })).await;
        assert_eq!(e.code, "E_DENIED", "{mode}");
        assert_eq!(e.details.as_ref().unwrap()["scope"], "write", "{mode}");
    }
    // With "write" only, Auto still needs "shell".
    kit.allow(true, false);
    let e = kit.err("assist.session.update", json!({ "sessionId": session, "mode": "auto" })).await;
    assert_eq!(e.details.as_ref().unwrap()["scope"], "shell");
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["session"]["mode"], "ask", "a refused change keeps the mode");
    // With both, the change is made.
    kit.allow(false, true);
    kit.ok("assist.session.update", json!({ "sessionId": session, "mode": "auto" })).await;
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["session"]["mode"], "auto");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn keep_never_writes_over_a_line_that_changed_after_the_assistant_read_it() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    kit.allow(true, false);
    let mut s = script(models());
    s["steps"] = json!([{ "say": "Reading" }, { "sleep_ms": 800 }, suggest("src/a.ts", "two", "TWO")]);
    kit.set_script(s.clone());
    let session = kit.session(json!({ "mode": "keep" })).await;
    // You change the same line while the assistant thinks: its change no longer fits.
    kit.ok("assist.send", json!({ "sessionId": session, "text": "change two" })).await;
    kit.next_kind(&session, "text").await;
    kit.write_project("src/a.ts", "one\nmine\nthree\n");
    let events = kit.until_end(&session).await;
    assert!(!events.iter().any(|e| e["kind"] == "change" && e["change"]["state"] == "kept"), "{events:?}");
    assert_eq!(kit.a_file("src/a.ts"), "one\nmine\nthree\n");
    // You change another line: the change goes in, and your line stays.
    kit.write_project("src/a.ts", "one\ntwo\nthree\n");
    kit.ok("assist.send", json!({ "sessionId": session, "text": "again" })).await;
    kit.next_kind(&session, "text").await;
    kit.write_project("src/a.ts", "zero\none\ntwo\nthree\n");
    kit.until_end(&session).await;
    assert_eq!(kit.a_file("src/a.ts"), "zero\none\nTWO\nthree\n");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn an_assistant_that_dies_in_a_turn_fails_it_and_the_session_goes_on() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    // In Ask, the change waits as a card; then the program stops with no result.
    s["steps"] = json!([{ "say": "Working" }, suggest("src/a.ts", "two", "TWO"), { "exit": 3 }]);
    kit.set_script(s.clone());
    let session = kit.session(json!({})).await;
    let events = kit.turn(&session, "go").await;
    let end = events.last().unwrap();
    assert_eq!(end["kind"], "error", "{events:?}");
    assert_eq!(end["error"]["code"], "failed");
    assert_eq!(end["error"]["message"], "Claude Code stopped without a result.");
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n", "nothing was written");
    assert!(states(&kit).await.iter().all(|s| s != "running"));
    // The change that waited is kept with the failed turn, for you to keep or skip.
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["turns"][0]["changes"][0]["state"], "waiting");
    // An error result fails the turn the same way.
    s["steps"] = json!([{ "fail": "The model is not there." }]);
    kit.set_script(s.clone());
    let events = kit.turn(&session, "again").await;
    assert_eq!(events.last().unwrap()["kind"], "error");
    // The next turn runs as usual.
    s["steps"] = json!([{ "say": "Back" }]);
    kit.set_script(s);
    let events = kit.turn(&session, "once more").await;
    assert_eq!(events.last().unwrap()["kind"], "done", "{events:?}");
    assert_eq!(text_of(&events), "Back");
}
