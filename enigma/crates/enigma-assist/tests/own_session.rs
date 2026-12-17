//! Assistants of your own, through the calls of Enigma: a program that speaks the Agent Client
//! Protocol (the fake `fake-acp`), and a model behind an address with the chat API of OpenAI (a
//! small server of the test on 127.0.0.1).

mod common;

use common::*;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const FAKE_ACP: &str = env!("CARGO_BIN_EXE_fake-acp");

struct Agent {
    id: String,
    script: std::path::PathBuf,
    log: std::path::PathBuf,
}

impl Agent {
    fn set(&self, script: Value) {
        std::fs::write(&self.script, script.to_string()).unwrap();
    }

    fn lines(&self) -> Vec<Value> {
        std::fs::read_to_string(&self.log).unwrap_or_default().lines().filter_map(|l| serde_json::from_str(l).ok()).collect()
    }

    /// The answers of Moss to the requests of the agent, in order.
    fn answers(&self) -> Vec<Value> {
        self.lines().into_iter().filter_map(|l| l.get("answer").cloned()).collect()
    }

    fn got(&self, method: &str) -> Vec<Value> {
        self.lines().into_iter().filter_map(|l| l.get("got").cloned()).filter(|g| g["method"] == method).collect()
    }
}

async fn add_agent(kit: &Kit, name: &str) -> Agent {
    let script = kit.home.join(format!("{name}-script.json"));
    let log = kit.home.join(format!("{name}-log.jsonl"));
    let spec = json!({ "kind": "agent", "command": FAKE_ACP, "args": [script.to_string_lossy(), log.to_string_lossy()] });
    let out = kit.ok("assist.own.add", json!({ "name": name, "spec": spec })).await;
    Agent { id: out["profile"]["id"].as_str().unwrap().to_owned(), script, log }
}

async fn own_session(kit: &Kit, profile: &str, extra: Value) -> String {
    let mut args = json!({ "provider": "own", "profileId": profile, "repoId": kit.repo_id });
    for (k, v) in extra.as_object().cloned().unwrap_or_default() {
        args[k] = v;
    }
    kit.ok("assist.session.start", args).await["session"]["id"].as_str().unwrap().to_owned()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_program_of_your_own_goes_through_the_checks_of_moss() {
    let mut kit = Kit::new().await;
    let agent = add_agent(&kit, "Gemini").await;
    let other = add_agent(&kit, "Other").await;
    // It is listed with what it is; it has no "account on this Mac".
    let providers = kit.ok("assist.providers", json!({})).await;
    let own = providers["providers"].as_array().unwrap().iter().find(|p| p["id"] == "own").unwrap().clone();
    assert_eq!(own["installed"], true);
    let names: Vec<&str> = own["profiles"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["Gemini", "Other"]);
    assert_eq!(own["profiles"][0]["own"]["kind"], "agent");
    assert_eq!(own["profiles"][0]["installed"], true);

    // Each one has its own consent for the project.
    let session = own_session(&kit, &agent.id, json!({})).await;
    let e = kit.err("assist.send", json!({ "sessionId": session, "text": "hi" })).await;
    assert_eq!(e.details.as_ref().unwrap()["consent"], "needed");
    kit.ok("assist.consent", json!({ "repoId": kit.repo_id, "provider": "own", "profileId": agent.id })).await;
    assert!(kit.svc.has_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id));
    assert!(!kit.svc.has_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &other.id));

    let a = kit.project.join("src/a.ts").to_string_lossy().into_owned();
    let env = kit.project.join(".env").to_string_lossy().into_owned();
    agent.set(json!({ "steps": [
        { "say": "Hello " },
        { "read": a },
        { "read": env },
        { "write": { "path": a, "content": "ONE\n" } },
        { "read": "src/a.ts" },
        { "permission": { "kind": "read", "path": env } },
        { "permission": { "kind": "edit", "path": a } },
        { "permission": { "kind": "delete", "path": a } },
        { "permission": { "kind": "fetch" } },
        { "tool": { "id": "t1", "kind": "read", "path": a, "status": "completed" } },
        { "say": "done." },
    ] }));
    let events = kit.turn(&session, "Look at a.ts").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert_eq!(text_of(&events), "Hello done.");
    let answers = agent.answers();
    assert_eq!(answers[0]["result"]["content"], "one\ntwo\nthree\n");
    assert!(answers[1]["error"]["message"].as_str().unwrap().contains("secret"), "{}", answers[1]);
    assert_eq!(answers[2]["result"], Value::Null);
    // The proposed text, until you keep it.
    assert_eq!(answers[3]["result"]["content"], "ONE\n");
    let picked: Vec<&str> = answers[4..8].iter().map(|a| a["result"]["outcome"]["optionId"].as_str().unwrap_or("-")).collect();
    assert_eq!(picked, ["no", "once", "no", "no"], "never \"always\"");
    // The write is a proposal: the file on disk did not change.
    let change = events.iter().find(|e| e["kind"] == "change").expect("a change");
    assert_eq!(change["change"]["state"], "waiting");
    assert_eq!(change["change"]["path"], "src/a.ts");
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    assert!(events.iter().any(|e| e["kind"] == "step" && e["stepId"] == "t1" && e["state"] == "done" && e["tool"] == "Read" && e["target"] == "src/a.ts"), "{events:?}");
    // It speaks JSON-RPC 2.0, with the files of Moss and no terminal; it starts in the folder of the session.
    let init = &agent.got("initialize")[0];
    assert_eq!(init["jsonrpc"], "2.0");
    assert_eq!(init["params"]["clientCapabilities"]["fs"]["writeTextFile"], true);
    assert_eq!(init["params"]["clientCapabilities"]["terminal"], false);
    assert_eq!(agent.got("session/new")[0]["params"]["cwd"], kit.project.to_string_lossy().as_ref());
    let prompt = agent.got("session/prompt")[0]["params"]["prompt"][0]["text"].as_str().unwrap().to_owned();
    assert!(prompt.contains("Moss keeps each change to a file as a proposal") && prompt.contains("Look at a.ts"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_command_of_a_program_waits_for_you_and_a_session_goes_on() {
    let mut kit = Kit::new().await;
    let agent = add_agent(&kit, "Goose").await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id).unwrap();
    kit.allow(false, true);
    let session = own_session(&kit, &agent.id, json!({ "commands": true })).await;
    agent.set(json!({ "loadSession": true, "steps": [{ "permission": { "kind": "execute", "command": "echo hi" } }, { "say": "ok" }] }));
    kit.ok("assist.send", json!({ "sessionId": session, "text": "run it" })).await;
    let ask = kit.next_kind(&session, "approval").await;
    assert_eq!(ask["command"], "echo hi");
    kit.ok("assist.approve", json!({ "sessionId": session, "requestId": ask["requestId"], "decision": "allow" })).await;
    kit.until_end(&session).await;
    assert_eq!(agent.answers()[0]["result"]["outcome"]["optionId"], "once");
    // The next turn loads the session; what the load plays back is not part of the turn.
    agent.set(json!({ "loadSession": true, "steps": [{ "say": "again" }] }));
    let events = kit.turn(&session, "go on").await;
    assert_eq!(text_of(&events), "again");
    assert_eq!(agent.got("session/load")[0]["params"]["sessionId"], "sess-1");
    let prompts = agent.got("session/prompt");
    assert_eq!(prompts.last().unwrap()["params"]["prompt"][0]["text"], "go on", "a loaded session gets only the words");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_program_that_waits_for_its_sign_in_says_so() {
    let mut kit = Kit::new().await;
    let agent = add_agent(&kit, "Agent").await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id).unwrap();
    agent.set(json!({ "needAuth": true }));
    let session = own_session(&kit, &agent.id, json!({})).await;
    let events = kit.turn(&session, "hi").await;
    let end = events.last().unwrap();
    assert_eq!(end["kind"], "error", "{end}");
    assert!(end["error"]["message"].as_str().unwrap().contains("Sign in to this assistant in its own program first"), "{end}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_of_what_it_runs_asks_again_and_ends_its_consents() {
    let kit = Kit::new().await;
    let agent = add_agent(&kit, "Agent").await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id).unwrap();
    // The name only: the consent stays.
    let spec = json!({ "kind": "agent", "command": FAKE_ACP, "args": [agent.script.to_string_lossy(), agent.log.to_string_lossy()] });
    let out = kit.ok("assist.own.update", json!({ "profileId": agent.id, "name": "Renamed", "spec": spec })).await;
    assert_eq!(out["consentsEnded"], false);
    assert!(kit.svc.has_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id));
    // Other arguments: what runs changed.
    let spec = json!({ "kind": "agent", "command": FAKE_ACP, "args": ["--other"] });
    let out = kit.ok("assist.own.update", json!({ "profileId": agent.id, "name": "Renamed", "spec": spec })).await;
    assert_eq!(out["consentsEnded"], true);
    assert!(!kit.svc.has_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id));
    // Moss checks what you type.
    let bad = json!({ "kind": "agent", "command": "gemini --acp", "args": [] });
    assert_eq!(kit.err("assist.own.add", json!({ "name": "x", "spec": bad })).await.code, "E_INVALID");
    let missing = json!({ "kind": "agent", "command": "no-such-agent", "args": [] });
    assert_eq!(kit.err("assist.own.add", json!({ "name": "x", "spec": missing })).await.code, "E_NOT_FOUND");
    let plain = json!({ "kind": "model", "baseUrl": "http://example.com/v1", "model": "m" });
    assert_eq!(kit.err("assist.own.add", json!({ "name": "x", "spec": plain })).await.code, "E_INVALID");
    // Removed: its consents go too.
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id).unwrap();
    kit.ok("assist.profile.remove", json!({ "provider": "own", "profileId": agent.id })).await;
    assert!(!kit.svc.has_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &agent.id));
}

// ---- a model -------------------------------------------------------------------------

type Seen = Arc<Mutex<Vec<(String, Value)>>>;

/// A server with the chat API of OpenAI: it answers each request with the next body (server-sent
/// events) and keeps the head and the body of each request.
async fn chat_server(replies: Vec<String>) -> (String, Seen) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://127.0.0.1:{}/v1", listener.local_addr().unwrap().port());
    let seen: Seen = Arc::new(Mutex::new(Vec::new()));
    let replies = Arc::new(Mutex::new(replies.into_iter()));
    let kept = seen.clone();
    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = listener.accept().await else { return };
            let mut buf = Vec::new();
            let mut chunk = [0u8; 8192];
            let head_end = loop {
                let n = sock.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    break None;
                }
                buf.extend_from_slice(&chunk[..n]);
                if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                    break Some(i + 4);
                }
            };
            let Some(head_end) = head_end else { continue };
            let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
            let length: usize = head.lines().find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse().unwrap_or(0))).unwrap_or(0);
            while buf.len() < head_end + length {
                let n = sock.read(&mut chunk).await.unwrap_or(0);
                if n == 0 {
                    break;
                }
                buf.extend_from_slice(&chunk[..n]);
            }
            let body: Value = serde_json::from_slice(&buf[head_end..]).unwrap_or(Value::Null);
            kept.lock().unwrap().push((head, body));
            let reply = replies.lock().unwrap().next().unwrap_or_else(|| "data: [DONE]\n\n".to_owned());
            let out = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{reply}", reply.len());
            let _ = sock.write_all(out.as_bytes()).await;
            let _ = sock.shutdown().await;
        }
    });
    (base, seen)
}

fn sse(chunks: &[Value]) -> String {
    let mut out: String = chunks.iter().map(|c| format!("data: {c}\n\n")).collect();
    out.push_str("data: [DONE]\n\n");
    out
}

fn tool_call(id: &str, name: &str, args: &str) -> Vec<Value> {
    let (a, b) = args.split_at(args.len() / 2);
    vec![
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "id": id, "function": { "name": name, "arguments": a } }] } }] }),
        json!({ "choices": [{ "delta": { "tool_calls": [{ "index": 0, "function": { "arguments": b } }] }, "finish_reason": "tool_calls" }] }),
        json!({ "choices": [], "usage": { "prompt_tokens": 100, "completion_tokens": 10, "prompt_tokens_details": { "cached_tokens": 40 } } }),
    ]
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_model_of_your_own_reads_and_proposes_through_moss() {
    let mut kit = Kit::new().await;
    let replies = vec![
        sse(&tool_call("c1", "read_file", r#"{"path":"src/a.ts"}"#)),
        sse(&tool_call("c2", "read_file", r#"{"path":".env"}"#)),
        sse(&tool_call("c3", "edit_file", r#"{"path":"src/a.ts","old_text":"two","new_text":"TWO"}"#)),
        sse(&[json!({ "choices": [{ "delta": { "reasoning_content": "Thinking." } }] }), json!({ "choices": [{ "delta": { "content": "Changed " } }] }), json!({ "choices": [{ "delta": { "content": "it." }, "finish_reason": "stop" }] })]),
    ];
    let (base, seen) = chat_server(replies).await;
    let out = kit.ok("assist.own.add", json!({ "name": "Local", "spec": { "kind": "model", "baseUrl": format!("{base}/"), "model": "qwen3:8b" } })).await;
    let id = out["profile"]["id"].as_str().unwrap().to_owned();
    assert_eq!(out["profile"]["own"]["baseUrl"], base, "the address has no / at its end");
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &id).unwrap();
    let session = own_session(&kit, &id, json!({})).await;
    let events = kit.turn(&session, "Make two loud").await;
    assert_eq!(kinds(&events).last().unwrap(), "done", "{events:?}");
    assert_eq!(text_of(&events), "Changed it.");
    let change = events.iter().find(|e| e["kind"] == "change").expect("a change");
    assert_eq!(change["change"]["path"], "src/a.ts");
    assert!(change["change"]["diff"].as_str().unwrap().contains("+TWO"));
    assert_eq!(kit.a_file("src/a.ts"), "one\ntwo\nthree\n");
    let seen = seen.lock().unwrap().clone();
    assert_eq!(seen.len(), 4);
    let (head, first) = &seen[0];
    assert!(head.starts_with("POST /v1/chat/completions"), "{head}");
    assert!(!head.to_lowercase().contains("authorization"), "no key, no header");
    assert_eq!(first["model"], "qwen3:8b");
    let tools: Vec<&str> = first["tools"].as_array().unwrap().iter().map(|t| t["function"]["name"].as_str().unwrap()).collect();
    assert_eq!(tools, ["read_file", "list_files", "search", "write_file", "edit_file"], "no command tool without commands");
    // The answers of the tools: the file, and a refusal for the secret file.
    let tool_text = |i: usize, id: &str| -> String {
        seen[i].1["messages"].as_array().unwrap().iter().find(|m| m["role"] == "tool" && m["tool_call_id"] == id).unwrap()["content"].as_str().unwrap().to_owned()
    };
    assert_eq!(tool_text(1, "c1"), "one\ntwo\nthree\n");
    assert!(tool_text(2, "c2").starts_with("Error:") && tool_text(2, "c2").contains("secret"), "{}", tool_text(2, "c2"));
    assert!(!serde_json::to_string(&seen[3].1).unwrap().contains("SECRET=1"));
    let usage = events.iter().rev().find(|e| e["kind"] == "usage").unwrap();
    assert_eq!(usage["usage"]["cachedTokens"], 120);
    // The next turn goes on from the conversation.
    let replies = vec![sse(&[json!({ "choices": [{ "delta": { "content": "Yes." } }] })])];
    let (base2, seen2) = chat_server(replies).await;
    kit.ok("assist.own.update", json!({ "profileId": id, "name": "Local", "spec": { "kind": "model", "baseUrl": base2, "model": "qwen3:8b" } })).await;
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &id).unwrap();
    kit.turn(&session, "Done?").await;
    let body = seen2.lock().unwrap()[0].1.clone();
    let words: Vec<&str> = body["messages"].as_array().unwrap().iter().filter(|m| m["role"] == "user").map(|m| m["content"].as_str().unwrap()).collect();
    assert_eq!(words.len(), 2, "{body}");
    assert!(words[1].contains("Done?"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_key_of_a_model_goes_only_to_its_address() {
    let mut kit = Kit::new().await;
    let (base, seen) = chat_server(vec![sse(&[json!({ "choices": [{ "delta": { "content": "Hi." } }] })])]).await;
    let out = kit.ok("assist.own.add", json!({ "name": "Keyed", "spec": { "kind": "model", "baseUrl": base, "model": "m" }, "apiKey": "sk-test-12345678" })).await;
    let id = out["profile"]["id"].as_str().unwrap().to_owned();
    let providers = kit.ok("assist.providers", json!({})).await;
    let own = providers["providers"].as_array().unwrap().iter().find(|p| p["id"] == "own").unwrap().clone();
    assert_eq!(own["profiles"][0]["hasKey"], true);
    assert!(!providers.to_string().contains("sk-test-12345678"));
    kit.svc.grant_consent(&kit.repo_id, enigma_assist::types::ProviderId::Own, &id).unwrap();
    let session = own_session(&kit, &id, json!({})).await;
    kit.turn(&session, "hi").await;
    let head = seen.lock().unwrap()[0].0.to_lowercase();
    assert!(head.contains("authorization: bearer sk-test-12345678"), "{head}");
    // A program takes no key from Moss.
    let agent = json!({ "kind": "agent", "command": FAKE_ACP, "args": [] });
    assert_eq!(kit.err("assist.own.add", json!({ "name": "x", "spec": agent, "apiKey": "sk-test-12345678" })).await.code, "E_INVALID");
}
