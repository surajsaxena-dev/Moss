//! A fake agent of the Agent Client Protocol, for the tests of an assistant of your own. Nothing
//! ships it.
//!
//! `fake-acp <script.json> <log.jsonl>`: it logs each message that it gets, and each answer of
//! Moss to its requests (`{"answer": …}`). For each `session/prompt` it plays the steps of the
//! script:
//!
//! - `{"say": "text"}`: a chunk of the answer.
//! - `{"read": "path"}`, `{"write": {"path", "content"}}`: a request to the files of Moss.
//! - `{"permission": {"kind", "command"?, "path"?}}`: a question, with allow_once, allow_always
//!   and reject_once.
//! - `{"tool": {"id", "kind", "path", "status"}}`: a tool call (a `status` after the first is an update).
//!
//! `"needAuth": true` refuses each new session; `"loadSession": true` says that it loads one.

use serde_json::{Value, json};
use std::io::{BufRead, Write};

fn log(path: &str, v: &Value) {
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(f, "{v}");
    }
}

fn send(v: Value) {
    let mut out = std::io::stdout().lock();
    let _ = writeln!(out, "{v}");
    let _ = out.flush();
}

fn update(session: &str, update: Value) {
    send(json!({ "jsonrpc": "2.0", "method": "session/update", "params": { "sessionId": session, "update": update } }));
}

struct Io {
    lines: std::io::Lines<std::io::StdinLock<'static>>,
    log: String,
    next: u64,
}

impl Io {
    /// Ask Moss, and wait for its answer: what else comes meanwhile is only logged.
    fn ask(&mut self, method: &str, params: Value) -> Value {
        self.next += 1;
        let id = 1000 + self.next;
        send(json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }));
        while let Some(Ok(line)) = self.lines.next() {
            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
            log(&self.log, &json!({ "got": v }));
            if v["id"] == id && v.get("method").is_none() {
                let answer = v.get("result").cloned().map(|r| json!({ "result": r })).unwrap_or_else(|| json!({ "error": v["error"] }));
                log(&self.log, &json!({ "answer": answer, "method": method }));
                return answer;
            }
        }
        Value::Null
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (script_path, log_path) = (args[1].clone(), args[2].clone());
    let script = || -> Value { std::fs::read_to_string(&script_path).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null) };
    log(&log_path, &json!({ "env": { "PATH": std::env::var("PATH").ok(), "HOME": std::env::var("HOME").ok() }, "cwd": std::env::current_dir().ok() }));
    let mut io = Io { lines: std::io::stdin().lock().lines(), log: log_path.clone(), next: 0 };
    while let Some(Ok(line)) = io.lines.next() {
        let Ok(msg) = serde_json::from_str::<Value>(&line) else { continue };
        log(&log_path, &json!({ "got": msg }));
        let id = msg["id"].clone();
        let s = script();
        match msg["method"].as_str().unwrap_or("") {
            "initialize" => send(json!({ "jsonrpc": "2.0", "id": id, "result": {
                "protocolVersion": 1,
                "agentCapabilities": { "loadSession": s["loadSession"] == true },
                "authMethods": [],
            } })),
            "session/new" if s["needAuth"] == true => {
                send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": "Authentication required" } }))
            }
            "session/new" => send(json!({ "jsonrpc": "2.0", "id": id, "result": { "sessionId": "sess-1" } })),
            "session/load" => {
                // A load plays the old messages back first.
                update(msg["params"]["sessionId"].as_str().unwrap_or(""), json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": "OLD" } }));
                send(json!({ "jsonrpc": "2.0", "id": id, "result": null }))
            }
            "session/prompt" => {
                let session = msg["params"]["sessionId"].as_str().unwrap_or("").to_owned();
                for step in s["steps"].as_array().cloned().unwrap_or_default() {
                    if let Some(t) = step["say"].as_str() {
                        update(&session, json!({ "sessionUpdate": "agent_message_chunk", "content": { "type": "text", "text": t } }));
                    } else if let Some(p) = step["read"].as_str() {
                        io.ask("fs/read_text_file", json!({ "sessionId": session, "path": p }));
                    } else if let Some(w) = step.get("write") {
                        io.ask("fs/write_text_file", json!({ "sessionId": session, "path": w["path"], "content": w["content"] }));
                    } else if let Some(p) = step.get("permission") {
                        let mut call = json!({ "toolCallId": "perm", "title": p["kind"], "kind": p["kind"] });
                        if let Some(c) = p.get("command") {
                            call["rawInput"] = json!({ "command": c });
                        }
                        if let Some(path) = p.get("path") {
                            call["locations"] = json!([{ "path": path }]);
                        }
                        io.ask("session/request_permission", json!({ "sessionId": session, "toolCall": call, "options": [
                            { "optionId": "always", "name": "Always", "kind": "allow_always" },
                            { "optionId": "once", "name": "Once", "kind": "allow_once" },
                            { "optionId": "no", "name": "No", "kind": "reject_once" },
                        ] }));
                    } else if let Some(t) = step.get("tool") {
                        update(&session, json!({ "sessionUpdate": "tool_call", "toolCallId": t["id"], "title": "a tool", "kind": t["kind"], "status": "pending", "locations": [{ "path": t["path"] }] }));
                        update(&session, json!({ "sessionUpdate": "tool_call_update", "toolCallId": t["id"], "status": t["status"] }));
                    }
                }
                send(json!({ "jsonrpc": "2.0", "id": id, "result": { "stopReason": "end_turn" } }));
            }
            "session/cancel" => {}
            _ if !id.is_null() => send(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32601, "message": "unknown" } })),
            _ => {}
        }
    }
}
