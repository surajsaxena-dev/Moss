//! A program of yours that speaks the Agent Client Protocol (ACP, version 1): JSON-RPC 2.0, one
//! message per line, on its stdin and stdout.
//!
//! - Moss starts it for each turn, in the empty folder of the session, with a small environment
//!   and the PATH of your login shell. It runs as you, with its own sign-in.
//! - `initialize` says that Moss reads and writes text files for it (`fs/read_text_file`,
//!   `fs/write_text_file`) and has no terminal. A session continues with `session/load` when the
//!   program can load one; otherwise each turn starts a new session.
//! - A read goes through the guard: the project and the stage only, never a secret file. A write is
//!   a proposal that the mode decides; until you keep it, a read of that file in the same turn
//!   gets the proposed text.
//! - `session/request_permission`: Moss decides, never "allow always". A command goes to the mode
//!   and to you. A read or a search must name only places that the guard allows. An edit of the
//!   project is allowed, because its text comes back through `fs/write_text_file`; a delete, a
//!   move, the web and every other kind are refused.
//! - What the program does by itself, without asking Moss, Moss cannot see: the consent says so.

use super::{NOTE, absolute, propose, read_text, rel_of, step};
use crate::programs::Programs;
use crate::rpc::{Notify, Request, RpcChild, RpcError};
use crate::types::*;
use crate::util::{TurnErrorCode, cut, error_code, passed, path_with};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const PROTOCOL: u64 = 1;
/// The first start of a program from npm can download it first.
const START_WAIT: Duration = Duration::from_secs(120);
/// The turn has its own limit of 30 minutes in the service: this is only a floor.
const PROMPT_WAIT: Duration = Duration::from_secs(31 * 60);

struct Turn {
    req: Arc<TurnRequest>,
    text: Mutex<String>,
    /// True while `session/load` plays the old messages back: they are not part of this turn.
    quiet: AtomicBool,
    cancelled: AtomicBool,
    /// The texts that the turn proposed, for the reads that follow.
    written: Mutex<HashMap<PathBuf, String>>,
    /// The kind and the target of each tool call, for its updates.
    calls: Mutex<HashMap<String, (String, Option<String>)>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub async fn turn(programs: &Programs, command: &str, args: &[String], req: TurnRequest) -> TurnResult {
    let Some(path) = programs.locate(command) else {
        return TurnResult::failed(TurnErrorCode::Missing, format!("Moss does not find \"{command}\" on this Mac."), None);
    };
    let mut env = passed(&programs.home);
    let login_path = programs.path_var();
    let extra: Vec<&str> = login_path.split(':').filter(|d| d.starts_with('/')).collect();
    env.push(("PATH".to_owned(), path_with(&path, &extra)));

    let req = Arc::new(req);
    let turn = Arc::new(Turn {
        req: req.clone(),
        text: Mutex::new(String::new()),
        quiet: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
        written: Mutex::new(HashMap::new()),
        calls: Mutex::new(HashMap::new()),
    });
    let on_notify: Notify = {
        let turn = turn.clone();
        Arc::new(move |method: String, params: Value| {
            if method == "session/update" && !turn.quiet.load(Ordering::SeqCst) {
                update(&turn, &params["update"]);
            }
        })
    };
    let on_request: Request = {
        let turn = turn.clone();
        Arc::new(move |method: String, params: Value| {
            let turn = turn.clone();
            Box::pin(async move { answer(&turn, &method, &params).await })
        })
    };
    let rpc = match RpcChild::spawn_jsonrpc(&path, args, &env, req.work_dir.clone(), on_notify, on_request) {
        Ok(r) => r,
        Err(e) => return TurnResult::failed(TurnErrorCode::Missing, e.message, None),
    };
    let result = run(&turn, &rpc).await;
    rpc.close().await;
    result
}

async fn run(turn: &Arc<Turn>, rpc: &Arc<RpcChild>) -> TurnResult {
    let req = &turn.req;
    let init = json!({
        "protocolVersion": PROTOCOL,
        "clientCapabilities": { "fs": { "readTextFile": true, "writeTextFile": true }, "terminal": false },
        "clientInfo": { "name": "moss", "title": "Moss", "version": "1.0.0" },
    });
    let hello = match rpc.request("initialize", init, START_WAIT).await {
        Ok(v) => v,
        Err(e) => {
            return TurnResult::failed(
                TurnErrorCode::Failed,
                format!("The program did not answer as an agent of the Agent Client Protocol: {}", cut(&e.message, 400)),
                None,
            );
        }
    };
    if hello["protocolVersion"].as_u64().is_some_and(|v| v != PROTOCOL) {
        return TurnResult::failed(
            TurnErrorCode::Failed,
            format!("The program speaks version {} of the Agent Client Protocol; Moss speaks version {PROTOCOL}.", hello["protocolVersion"]),
            None,
        );
    }
    let can_load = hello["agentCapabilities"]["loadSession"].as_bool() == Some(true);
    let cwd = req.repo_root.to_string_lossy().into_owned();

    // A session to continue, or a new one.
    let mut session = None;
    if let (true, Some(old)) = (can_load, req.resume.clone()) {
        turn.quiet.store(true, Ordering::SeqCst);
        let loaded = rpc.request("session/load", json!({ "sessionId": old, "cwd": cwd, "mcpServers": [] }), START_WAIT).await;
        turn.quiet.store(false, Ordering::SeqCst);
        if loaded.is_ok() {
            session = Some(old);
        }
    }
    let fresh = session.is_none();
    let session = match session {
        Some(s) => s,
        None => match rpc.request("session/new", json!({ "cwd": cwd, "mcpServers": [] }), START_WAIT).await {
            Ok(v) => match v["sessionId"].as_str() {
                Some(id) if !id.is_empty() && id.len() <= 200 => id.to_owned(),
                _ => return TurnResult::failed(TurnErrorCode::Failed, "The program gave no session.", None),
            },
            Err(e) => return start_failed(&e),
        },
    };
    req.host.event(ProviderEvent::Start { session: Some(session.clone()), model: None });

    let text = if fresh { format!("{}\n{NOTE}\n\n{}", req.instructions, req.prompt) } else { req.prompt.clone() };
    let prompt = rpc.request("session/prompt", json!({ "sessionId": session, "prompt": [{ "type": "text", "text": text }] }), PROMPT_WAIT);
    tokio::pin!(prompt);
    let answer = tokio::select! {
        r = &mut prompt => Some(r),
        _ = req.cancel.cancelled() => None,
    };
    let keep = can_load.then(|| session.clone());
    let answer = match answer {
        Some(a) => a,
        None => {
            // Stopped by you or by a limit: the program ends its turn, and what it still asks is refused.
            turn.cancelled.store(true, Ordering::SeqCst);
            rpc.notify("session/cancel", json!({ "sessionId": session })).await;
            let _ = tokio::time::timeout(Duration::from_secs(5), &mut prompt).await;
            return TurnResult::failed(TurnErrorCode::Cancelled, "The turn was stopped.", keep);
        }
    };
    let text = lock(&turn.text).clone();
    match answer {
        Ok(v) => match v["stopReason"].as_str() {
            Some("cancelled") => TurnResult::failed(TurnErrorCode::Cancelled, "The turn was stopped.", keep),
            Some("refusal") => TurnResult::failed(TurnErrorCode::Failed, "The assistant refused to go on.", keep),
            _ => TurnResult { ok: true, text, session: keep, usage: TurnUsage::default(), by_model: Vec::new(), limited: None, error: None },
        },
        Err(e) => TurnResult::failed(error_code(&e.message), cut(&e.message, 600), keep),
    }
}

/// A session that did not start: most often, the program waits for its own sign-in.
fn start_failed(e: &RpcError) -> TurnResult {
    let code = error_code(&e.message);
    let message = if code == TurnErrorCode::Auth || e.message.to_lowercase().contains("auth") {
        format!("Sign in to this assistant in its own program first, for example in a terminal. ({})", cut(&e.message, 300))
    } else {
        format!("The program did not start a session: {}", cut(&e.message, 400))
    };
    TurnResult::failed(if message.starts_with("Sign in") { TurnErrorCode::Auth } else { code }, message, None)
}

/// The text of a block of content, when it is text.
fn text_of(content: &Value) -> Option<&str> {
    (content["type"] == "text").then(|| content["text"].as_str()).flatten()
}

/// The name of a step for a kind of tool call.
fn tool_name(kind: &str) -> &'static str {
    match kind {
        "read" => "Read",
        "search" => "Grep",
        "edit" => "Edit",
        "delete" => "Delete",
        "move" => "Move",
        "execute" => "Command",
        "fetch" => "Fetch",
        "think" => "Think",
        _ => "Tool",
    }
}

fn update(turn: &Turn, u: &Value) {
    let req = &turn.req;
    match u["sessionUpdate"].as_str().unwrap_or("") {
        "agent_message_chunk" => {
            if let Some(t) = text_of(&u["content"]) {
                lock(&turn.text).push_str(t);
                req.host.event(ProviderEvent::Text(t.to_owned()));
            }
        }
        "agent_thought_chunk" => {
            if let Some(t) = text_of(&u["content"]) {
                req.host.event(ProviderEvent::Thinking(t.to_owned()));
            }
        }
        kind @ ("tool_call" | "tool_call_update") => {
            let Some(id) = u["toolCallId"].as_str().filter(|id| !id.is_empty() && id.len() <= 200) else { return };
            let target = u["locations"]
                .as_array()
                .and_then(|l| l.first())
                .and_then(|l| l["path"].as_str())
                .map(|p| match absolute(req, p) {
                    Ok(abs) => rel_of(req, &abs).unwrap_or_else(|| cut(p, 300)),
                    Err(_) => cut(p, 300),
                })
                .or_else(|| u["title"].as_str().map(|t| cut(t, 200)));
            let (tool, target) = {
                let mut calls = lock(&turn.calls);
                let known = calls.get(id).cloned();
                let tool = u["kind"].as_str().map(|k| tool_name(k).to_owned()).or_else(|| known.as_ref().map(|k| k.0.clone())).unwrap_or_else(|| "Tool".to_owned());
                let target = target.or_else(|| known.and_then(|k| k.1));
                calls.insert(id.to_owned(), (tool.clone(), target.clone()));
                (tool, target)
            };
            let state = match u["status"].as_str() {
                Some("completed") => StepState::Done,
                Some("failed") => StepState::Failed,
                Some(_) => StepState::Running,
                None if kind == "tool_call" => StepState::Running,
                None => return,
            };
            step(req, id, &tool, target, state, None);
        }
        _ => {}
    }
}

/// A request of the program to Moss.
async fn answer(turn: &Turn, method: &str, p: &Value) -> Result<Value, RpcError> {
    let req = &turn.req;
    let fail = |m: String| RpcError::new(-32000, m);
    match method {
        "fs/read_text_file" => {
            let abs = absolute(req, p["path"].as_str().unwrap_or("")).map_err(fail)?;
            let line = p["line"].as_u64().map(|n| n as usize);
            let limit = p["limit"].as_u64().map(|n| n as usize);
            if let Some(text) = lock(&turn.written).get(&abs).cloned() {
                let start = line.unwrap_or(1).max(1) - 1;
                let part: String = text.split_inclusive('\n').skip(start).take(limit.unwrap_or(usize::MAX)).collect();
                return Ok(json!({ "content": part }));
            }
            let req2 = req.clone();
            let content = tokio::task::spawn_blocking(move || read_text(&req2, &abs, line, limit))
                .await
                .map_err(|_| fail("The read stopped.".to_owned()))?
                .map_err(fail)?;
            Ok(json!({ "content": content }))
        }
        "fs/write_text_file" => {
            let abs = absolute(req, p["path"].as_str().unwrap_or("")).map_err(fail)?;
            let Some(content) = p["content"].as_str() else { return Err(RpcError::new(-32602, "The write has no content.")) };
            propose(req, &abs, content.to_owned()).await.map_err(fail)?;
            lock(&turn.written).insert(abs, content.to_owned());
            Ok(Value::Null)
        }
        "session/request_permission" => Ok(permission(turn, p).await),
        _ => Err(RpcError::new(-32601, format!("Moss does not offer \"{}\".", cut(method, 100)))),
    }
}

/// The answer to a question of the program: an option of the list, or a stop.
async fn permission(turn: &Turn, p: &Value) -> Value {
    let req = &turn.req;
    let cancelled = json!({ "outcome": { "outcome": "cancelled" } });
    if turn.cancelled.load(Ordering::SeqCst) || req.cancel.is_cancelled() {
        return cancelled;
    }
    let options: Vec<Value> = p["options"].as_array().cloned().unwrap_or_default();
    let pick = |kinds: &[&str]| {
        kinds
            .iter()
            .find_map(|k| options.iter().find(|o| o["kind"] == *k).and_then(|o| o["optionId"].as_str()))
            .map(|id| json!({ "outcome": { "outcome": "selected", "optionId": id } }))
    };
    // Moss decides each time: never "allow always".
    let allow = || pick(&["allow_once"]).unwrap_or_else(|| cancelled.clone());
    let reject = || pick(&["reject_once", "reject_always"]).unwrap_or_else(|| cancelled.clone());
    let call = &p["toolCall"];
    let places: Vec<&str> = call["locations"].as_array().into_iter().flatten().filter_map(|l| l["path"].as_str()).collect();
    match call["kind"].as_str().unwrap_or("other") {
        "read" | "search" => {
            let guard = req.host.guard();
            let ok = places.iter().all(|raw| {
                absolute(req, raw).is_ok_and(|abs| {
                    let inside = abs.starts_with(&req.repo_root) || req.stage_dir.as_ref().is_some_and(|s| abs.starts_with(s));
                    inside && guard.before("Read", &json!({ "file_path": abs.to_string_lossy() })).allow
                })
            });
            if ok { allow() } else { reject() }
        }
        "edit" => {
            let inside = !places.is_empty() && places.iter().all(|raw| absolute(req, raw).is_ok_and(|abs| rel_of(req, &abs).is_some()));
            if req.mode != Mode::Plan && inside { allow() } else { reject() }
        }
        "execute" => {
            let raw = &call["rawInput"]["command"];
            let command = match raw {
                Value::String(s) => s.clone(),
                Value::Array(parts) => parts.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "),
                _ => call["title"].as_str().unwrap_or("").to_owned(),
            };
            if command.trim().is_empty() || command.len() > 4000 || command.contains('\0') {
                return reject();
            }
            let description = call["rawInput"]["description"].as_str().map(|d| cut(d, 600));
            match req.host.command(command, description, req.cancel.clone()).await {
                CommandAnswer::Allow { .. } => allow(),
                CommandAnswer::Deny { .. } => reject(),
            }
        }
        "think" | "switch_mode" => allow(),
        _ => reject(),
    }
}
