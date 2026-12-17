//! A model behind an address with the chat API of OpenAI (`POST <address>/chat/completions`, with
//! tools, streamed as server-sent events): Ollama, LM Studio, OpenRouter and the like.
//!
//! - The address is https, or http on this Mac only (localhost): code never goes out in plain text.
//!   No redirect, no proxy. The key, when there is one, comes from the vault and goes only to it.
//! - Moss runs the loop of the tools: `read_file`, `list_files`, `search` (the project and the
//!   stage, never a secret file), `write_file` and `edit_file` (proposals that the mode decides),
//!   and `run_command` when the session runs commands (the mode and you decide).
//! - The conversation stays in the folder of the session (`chat.json`), so the next turn goes on
//!   from it. Its oldest messages go when it grows past 512 KB.

use super::{NOTE, absolute, propose, read_text, rel_of, run_command, step};
use crate::secrets::secret_reason;
use crate::types::*;
use crate::util::{TurnErrorCode, cut, error_code};
use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

const HISTORY: &str = "chat.json";
const MAX_HISTORY: usize = 512 * 1024;
/// The rounds of tools in one turn: a model that loops ends here.
const MAX_ROUNDS: usize = 40;
const MAX_LIST: usize = 400;
const MAX_MATCHES: usize = 200;
const MAX_SEARCHED: usize = 5000;
/// An answer of a tool that the model gets: longer ones keep their start.
const MAX_TOOL_TEXT: usize = 64 * 1024;
const SKIPPED_DIRS: &[&str] = &[".git", "node_modules", "target", "dist", "build", ".venv", "__pycache__"];

/// Check an address and give it with no "/" at its end.
pub fn check_base(raw: &str) -> Result<String> {
    let raw = raw.trim().trim_end_matches('/');
    if raw.is_empty() || raw.len() > 512 {
        return Err(EngineError::invalid("Give the address of the API, for example http://localhost:11434/v1."));
    }
    let url = reqwest::Url::parse(raw).map_err(|_| EngineError::invalid("The address of the API is not a web address."))?;
    if !url.username().is_empty() || url.password().is_some() || url.query().is_some() || url.fragment().is_some() {
        return Err(EngineError::invalid("The address has no user, no query and no #. Give the key in its own field."));
    }
    match url.scheme() {
        "https" => {}
        "http" if is_local(raw) => {}
        "http" => return Err(EngineError::invalid("Plain http is only for a model on this Mac (localhost). Use https for others.")),
        _ => return Err(EngineError::invalid("The address starts with https://, or http:// for this Mac.")),
    }
    Ok(raw.to_owned())
}

/// True for an address on this Mac.
pub fn is_local(base: &str) -> bool {
    reqwest::Url::parse(base).ok().and_then(|u| u.host_str().map(str::to_owned)).is_some_and(|h| matches!(h.as_str(), "localhost" | "127.0.0.1" | "[::1]" | "::1"))
}

/// The host of an address, with its port, for the dialogs.
pub fn host_of(base: &str) -> String {
    match reqwest::Url::parse(base) {
        Ok(u) => match (u.host_str(), u.port()) {
            (Some(h), Some(p)) => format!("{h}:{p}"),
            (Some(h), None) => h.to_owned(),
            _ => cut(base, 100),
        },
        Err(_) => cut(base, 100),
    }
}

fn tools(req: &TurnRequest) -> Vec<Value> {
    let f = |name: &str, description: &str, properties: Value, required: &[&str]| {
        json!({ "type": "function", "function": { "name": name, "description": description, "parameters": { "type": "object", "properties": properties, "required": required } } })
    };
    let mut out = vec![
        f(
            "read_file",
            "Read a text file of the project. A path is from the root of the project. A large file: give line (from 1) and limit.",
            json!({ "path": { "type": "string" }, "line": { "type": "integer" }, "limit": { "type": "integer" } }),
            &["path"],
        ),
        f("list_files", "List a folder of the project (\"\" for its root). A folder ends with /.", json!({ "path": { "type": "string" } }), &[]),
        f(
            "search",
            "Find a text in the files of the project, with no regard to case. Gives path:line and the line.",
            json!({ "text": { "type": "string" }, "path": { "type": "string" } }),
            &["text"],
        ),
    ];
    if req.mode != Mode::Plan {
        out.push(f(
            "write_file",
            "Propose the whole new text of a file of the project.",
            json!({ "path": { "type": "string" }, "content": { "type": "string" } }),
            &["path", "content"],
        ));
        out.push(f(
            "edit_file",
            "Propose a change of a file: old_text, found once in the file, becomes new_text.",
            json!({ "path": { "type": "string" }, "old_text": { "type": "string" }, "new_text": { "type": "string" } }),
            &["path", "old_text", "new_text"],
        ));
    }
    if req.commands {
        out.push(f(
            "run_command",
            "Ask to run a shell command at the root of the project. The user sees it and answers.",
            json!({ "command": { "type": "string" }, "description": { "type": "string" } }),
            &["command"],
        ));
    }
    out
}

/// The messages of the session, from the folder of the session.
fn load_history(dir: &Path) -> Vec<Value> {
    std::fs::read(dir.join(HISTORY)).ok().and_then(|b| serde_json::from_slice::<Vec<Value>>(&b).ok()).unwrap_or_default()
}

/// Keep the messages, with their oldest ones gone past the limit. The kept part starts with a
/// message of the user, so no answer of a tool stays without its call.
fn save_history(dir: &Path, messages: &[Value]) {
    let mut start = 0;
    while start < messages.len() && serde_json::to_vec(&messages[start..]).map_or(0, |b| b.len()) > MAX_HISTORY {
        start += 1;
        while start < messages.len() && messages[start]["role"] != "user" {
            start += 1;
        }
    }
    if let Ok(bytes) = serde_json::to_vec(&messages[start..]) {
        let _ = enigma_core::store::write_atomic(&dir.join(HISTORY), &bytes, 0o600);
    }
}

struct Call {
    id: String,
    name: String,
    arguments: String,
}

struct Reply {
    text: String,
    calls: Vec<Call>,
    usage: TurnUsage,
}

pub async fn turn(base: &str, model: &str, req: TurnRequest) -> TurnResult {
    let client = match reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .user_agent("Moss")
        .connect_timeout(Duration::from_secs(20))
        // A model on a small Mac can think for minutes before its first word.
        .read_timeout(Duration::from_secs(600))
        .build()
    {
        Ok(c) => c,
        Err(e) => return TurnResult::failed(TurnErrorCode::Failed, format!("Moss could not make a connection: {e}"), None),
    };
    let mut history = if req.resume.is_some() { load_history(&req.work_dir) } else { Vec::new() };
    history.push(json!({ "role": "user", "content": req.prompt }));
    let system = json!({ "role": "system", "content": format!("{}\n{NOTE}", req.instructions) });
    let tools = tools(&req);
    let mut usage = TurnUsage::default();
    let mut text = String::new();
    let mut written: HashMap<PathBuf, String> = HashMap::new();
    req.host.event(ProviderEvent::Start { session: Some(HISTORY.to_owned()), model: Some(model.to_owned()) });
    let done = |ok: bool, text: String, usage: TurnUsage, error: Option<TurnError>| TurnResult {
        ok,
        text,
        session: Some(HISTORY.to_owned()),
        usage,
        by_model: Vec::new(),
        limited: None,
        error,
    };
    for _ in 0..MAX_ROUNDS {
        let mut messages = vec![system.clone()];
        messages.extend(history.iter().cloned());
        let reply = match ask(&client, base, model, &req, &messages, &tools).await {
            Ok(r) => r,
            Err((code, message)) => {
                save_history(&req.work_dir, &history);
                return done(false, text, usage, Some(TurnError { code, message }));
            }
        };
        usage.input_tokens += reply.usage.input_tokens;
        usage.cached_tokens += reply.usage.cached_tokens;
        usage.output_tokens += reply.usage.output_tokens;
        req.host.event(ProviderEvent::Usage(usage.clone()));
        text.push_str(&reply.text);
        let mut said = json!({ "role": "assistant", "content": if reply.text.is_empty() { Value::Null } else { json!(reply.text) } });
        if !reply.calls.is_empty() {
            said["tool_calls"] = reply
                .calls
                .iter()
                .map(|c| json!({ "id": c.id, "type": "function", "function": { "name": c.name, "arguments": c.arguments } }))
                .collect::<Vec<_>>()
                .into();
        }
        history.push(said);
        if reply.calls.is_empty() {
            save_history(&req.work_dir, &history);
            return done(true, text, usage, None);
        }
        for call in reply.calls {
            let answer = run_tool(&req, &call, &mut written).await;
            history.push(json!({ "role": "tool", "tool_call_id": call.id, "content": cut(&answer, MAX_TOOL_TEXT) }));
        }
        if req.cancel.is_cancelled() {
            save_history(&req.work_dir, &history);
            return done(false, text, usage, Some(TurnError { code: TurnErrorCode::Cancelled, message: "The turn was stopped.".to_owned() }));
        }
        if req.max_tokens > 0 && usage.input_tokens + usage.cached_tokens + usage.output_tokens > req.max_tokens {
            save_history(&req.work_dir, &history);
            return done(false, text, usage, Some(TurnError { code: TurnErrorCode::Budget, message: "The turn used the tokens of its budget.".to_owned() }));
        }
    }
    save_history(&req.work_dir, &history);
    let message = format!("The model used {MAX_ROUNDS} rounds of tools in one turn. Ask it to go on.");
    done(false, text, usage, Some(TurnError { code: TurnErrorCode::Failed, message }))
}

/// One request to the model, streamed. Text and thinking go to the panel as they come.
async fn ask(client: &reqwest::Client, base: &str, model: &str, req: &TurnRequest, messages: &[Value], tools: &[Value]) -> std::result::Result<Reply, (TurnErrorCode, String)> {
    let mut body = json!({ "model": model, "messages": messages, "stream": true, "stream_options": { "include_usage": true } });
    if !tools.is_empty() {
        body["tools"] = json!(tools);
    }
    let mut response = None;
    // Some servers know no stream_options: once more without it.
    for _ in 0..2 {
        let mut r = client.post(format!("{base}/chat/completions")).json(&body);
        if let Some(key) = &req.profile.api_key {
            r = r.bearer_auth(key);
        }
        let sent = tokio::select! {
            s = r.send() => s,
            _ = req.cancel.cancelled() => return Err((TurnErrorCode::Cancelled, "The turn was stopped.".to_owned())),
        };
        let res = sent.map_err(|e| (TurnErrorCode::Network, format!("{} did not answer: {}", host_of(base), cut(&e.to_string(), 300))))?;
        let status = res.status();
        if status.is_success() {
            response = Some(res);
            break;
        }
        let said = cut(&res.text().await.unwrap_or_default(), 600);
        if status.as_u16() == 400 && said.contains("stream_options") && body.get("stream_options").is_some() {
            body.as_object_mut().map(|o| o.remove("stream_options"));
            continue;
        }
        let code = match status.as_u16() {
            401 | 403 => TurnErrorCode::Auth,
            429 => TurnErrorCode::Limit,
            _ => error_code(&said),
        };
        let what = if code == TurnErrorCode::Auth { "refused the key" } else { "refused the request" };
        return Err((code, format!("{} {what} ({}): {said}", host_of(base), status.as_u16())));
    }
    let Some(mut res) = response else { return Err((TurnErrorCode::Failed, "The model refused the request.".to_owned())) };
    let mut reply = Reply { text: String::new(), calls: Vec::new(), usage: TurnUsage::default() };
    let mut parts: Vec<(String, String, String)> = Vec::new();
    let mut buf: Vec<u8> = Vec::new();
    loop {
        let chunk = tokio::select! {
            c = res.chunk() => c,
            _ = req.cancel.cancelled() => return Err((TurnErrorCode::Cancelled, "The turn was stopped.".to_owned())),
        };
        let chunk = match chunk {
            Ok(Some(c)) => c,
            Ok(None) => break,
            Err(e) => return Err((TurnErrorCode::Network, format!("The answer of the model broke off: {}", cut(&e.to_string(), 300)))),
        };
        buf.extend_from_slice(&chunk);
        if buf.len() > 8 * 1024 * 1024 {
            return Err((TurnErrorCode::Failed, "A line of the answer is too long.".to_owned()));
        }
        while let Some(end) = buf.iter().position(|b| *b == b'\n') {
            let line: Vec<u8> = buf.drain(..=end).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim().strip_prefix("data:") else { continue };
            let data = data.trim();
            if data == "[DONE]" {
                continue;
            }
            let Ok(v) = serde_json::from_str::<Value>(data) else { continue };
            if let Some(e) = v.get("error") {
                let message = e["message"].as_str().unwrap_or("The model stopped with an error.");
                return Err((error_code(message), cut(message, 600)));
            }
            take(&v, req, &mut reply, &mut parts);
        }
    }
    reply.calls = parts
        .into_iter()
        .enumerate()
        .filter(|(_, (_, name, _))| !name.is_empty())
        .map(|(i, (id, name, arguments))| Call { id: if id.is_empty() { format!("call_{i}") } else { id }, name, arguments })
        .collect();
    Ok(reply)
}

/// One event of the stream: words, thinking, parts of tool calls, the usage.
fn take(v: &Value, req: &TurnRequest, reply: &mut Reply, parts: &mut Vec<(String, String, String)>) {
    if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
        let prompt = u["prompt_tokens"].as_u64().unwrap_or(0);
        let cached = u["prompt_tokens_details"]["cached_tokens"].as_u64().unwrap_or(0).min(prompt);
        reply.usage = TurnUsage { input_tokens: prompt - cached, cached_tokens: cached, output_tokens: u["completion_tokens"].as_u64().unwrap_or(0), cost_usd: None };
    }
    let delta = &v["choices"][0]["delta"];
    if let Some(t) = delta["content"].as_str().filter(|t| !t.is_empty()) {
        reply.text.push_str(t);
        req.host.event(ProviderEvent::Text(t.to_owned()));
    }
    for key in ["reasoning_content", "reasoning"] {
        if let Some(t) = delta[key].as_str().filter(|t| !t.is_empty()) {
            req.host.event(ProviderEvent::Thinking(t.to_owned()));
        }
    }
    for call in delta["tool_calls"].as_array().into_iter().flatten() {
        let i = call["index"].as_u64().unwrap_or(parts.len() as u64) as usize;
        if i > 64 {
            continue;
        }
        while parts.len() <= i {
            parts.push((String::new(), String::new(), String::new()));
        }
        let part = &mut parts[i];
        if let Some(id) = call["id"].as_str() {
            part.0 = cut(id, 200);
        }
        if let Some(name) = call["function"]["name"].as_str() {
            part.1.push_str(name);
        }
        if let Some(a) = call["function"]["arguments"].as_str() {
            part.2.push_str(a);
        }
    }
}

/// Run a tool for the model, and give its answer as text.
async fn run_tool(req: &TurnRequest, call: &Call, written: &mut HashMap<PathBuf, String>) -> String {
    let args: Value = serde_json::from_str(&call.arguments).unwrap_or(Value::Null);
    let text = |k: &str| args[k].as_str().unwrap_or("").to_owned();
    let path = text("path");
    let tool = match call.name.as_str() {
        "read_file" => "Read",
        "list_files" => "Glob",
        "search" => "Grep",
        "write_file" | "edit_file" => "Edit",
        "run_command" => "Command",
        _ => "Tool",
    };
    let target = match call.name.as_str() {
        "search" => Some(cut(&text("text"), 200)),
        "run_command" => Some(cut(&text("command"), 200)),
        _ => Some(if path.is_empty() { ".".to_owned() } else { cut(&path, 300) }),
    };
    step(req, &call.id, tool, target.clone(), StepState::Running, None);
    let out: std::result::Result<String, String> = match call.name.as_str() {
        "read_file" => match absolute(req, &path) {
            Ok(abs) => match written.get(&abs) {
                Some(t) => Ok(t.clone()),
                None => read_text(req, &abs, args["line"].as_u64().map(|n| n as usize), args["limit"].as_u64().map(|n| n as usize)),
            },
            Err(e) => Err(e),
        },
        "list_files" => absolute(req, &path).and_then(|abs| list(req, &abs)),
        "search" => {
            let words = text("text");
            if words.trim().is_empty() || words.len() > 200 {
                Err("Give a text of 1 to 200 characters.".to_owned())
            } else {
                absolute(req, &path).and_then(|abs| search(req, &abs, &words))
            }
        }
        "write_file" => match absolute(req, &path) {
            Ok(abs) => {
                let content = text("content");
                let r = propose(req, &abs, content.clone()).await;
                if r.is_ok() {
                    written.insert(abs, content);
                }
                r
            }
            Err(e) => Err(e),
        },
        "edit_file" => match absolute(req, &path) {
            Ok(abs) => {
                let current = match written.get(&abs) {
                    Some(t) => Ok(t.clone()),
                    None => read_text(req, &abs, None, None),
                };
                match current {
                    Ok(current) => {
                        let (old, new) = (text("old_text"), text("new_text"));
                        match current.matches(old.as_str()).count() {
                            _ if old.is_empty() => Err("Give the old text to change.".to_owned()),
                            0 => Err("The old text is not in the file. Read the file again.".to_owned()),
                            1 => {
                                let content = current.replacen(&old, &new, 1);
                                let r = propose(req, &abs, content.clone()).await;
                                if r.is_ok() {
                                    written.insert(abs, content);
                                }
                                r
                            }
                            n => Err(format!("The old text is in the file {n} times: give more of it, so it is there once.")),
                        }
                    }
                    Err(e) => Err(e),
                }
            }
            Err(e) => Err(e),
        },
        "run_command" => {
            let description = args["description"].as_str().map(|d| cut(d, 600));
            Ok(run_command(req, &text("command"), description, &req.cancel).await)
        }
        other => Err(format!("Moss has no tool \"{}\".", cut(other, 80))),
    };
    match out {
        Ok(t) => {
            step(req, &call.id, tool, target, StepState::Done, None);
            t
        }
        Err(e) => {
            step(req, &call.id, tool, target, StepState::Denied, Some(cut(&e, 300)));
            format!("Error: {e}")
        }
    }
}

/// The place of a list or a search: a folder of the project, or the stage.
fn place(req: &TurnRequest, abs: &Path) -> std::result::Result<PathBuf, String> {
    let inside = abs.starts_with(&req.repo_root) || req.stage_dir.as_ref().is_some_and(|s| abs.starts_with(s));
    if !inside {
        return Err("Moss lets you look only in the project and in the files that the user dropped.".to_owned());
    }
    let real = abs.canonicalize().map_err(|_| "The folder does not exist.".to_owned())?;
    let inside = real.starts_with(&req.repo_root) || req.stage_dir.as_ref().is_some_and(|s| real.starts_with(s));
    if !inside || !real.is_dir() {
        return Err("This is not a folder of the project.".to_owned());
    }
    Ok(real)
}

/// The path of an entry for the checks of secrets: from the root of the project, or its name.
fn rel_or_name(req: &TurnRequest, path: &Path) -> String {
    rel_of(req, path).unwrap_or_else(|| path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default())
}

fn list(req: &TurnRequest, abs: &Path) -> std::result::Result<String, String> {
    let dir = place(req, abs)?;
    let mut names: Vec<String> = std::fs::read_dir(&dir)
        .map_err(|e| format!("The folder does not read: {e}"))?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().into_owned();
            let path = e.path();
            if name == ".git" || secret_reason(&rel_or_name(req, &path)).is_some() {
                return None;
            }
            let dir = e.file_type().is_ok_and(|t| t.is_dir());
            Some(if dir { format!("{name}/") } else { name })
        })
        .collect();
    names.sort();
    let more = names.len().saturating_sub(MAX_LIST);
    names.truncate(MAX_LIST);
    if more > 0 {
        names.push(format!("… and {more} more"));
    }
    Ok(if names.is_empty() { "(The folder is empty.)".to_owned() } else { names.join("\n") })
}

fn search(req: &TurnRequest, abs: &Path, words: &str) -> std::result::Result<String, String> {
    let root = place(req, abs)?;
    let needle = words.to_lowercase();
    let (mut found, mut seen) = (Vec::new(), 0usize);
    let mut todo = vec![root];
    'walk: while let Some(dir) = todo.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let path = e.path();
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(kind) = e.file_type() else { continue };
            if kind.is_symlink() || secret_reason(&rel_or_name(req, &path)).is_some() {
                continue;
            }
            if kind.is_dir() {
                if !SKIPPED_DIRS.contains(&name.as_str()) {
                    todo.push(path);
                }
                continue;
            }
            seen += 1;
            if seen > MAX_SEARCHED {
                found.push(format!("(Moss stopped after {MAX_SEARCHED} files: give a folder.)"));
                break 'walk;
            }
            if e.metadata().map_or(true, |m| m.len() > 1024 * 1024) {
                continue;
            }
            let Ok(bytes) = std::fs::read(&path) else { continue };
            if bytes.contains(&0) {
                continue;
            }
            let text = String::from_utf8_lossy(&bytes);
            for (n, line) in text.lines().enumerate() {
                if line.to_lowercase().contains(&needle) {
                    found.push(format!("{}:{}: {}", rel_or_name(req, &path), n + 1, cut(line.trim(), 200)));
                    if found.len() >= MAX_MATCHES {
                        found.push(format!("(The first {MAX_MATCHES} lines.)"));
                        break 'walk;
                    }
                }
            }
        }
    }
    Ok(if found.is_empty() { "(No line has this text.)".to_owned() } else { found.join("\n") })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn code_never_goes_out_in_plain_text() {
        assert_eq!(check_base("http://localhost:11434/v1/").unwrap(), "http://localhost:11434/v1");
        assert!(check_base("http://127.0.0.1:1234/v1").is_ok());
        assert!(check_base("https://openrouter.ai/api/v1").is_ok());
        for bad in ["http://example.com/v1", "ftp://localhost/v1", "https://me:pw@example.com/v1", "https://example.com/v1?key=x", "nope", ""] {
            assert!(check_base(bad).is_err(), "{bad}");
        }
        assert!(is_local("http://localhost:11434/v1") && !is_local("https://openrouter.ai/api/v1"));
        assert_eq!(host_of("http://localhost:11434/v1"), "localhost:11434");
        assert_eq!(host_of("https://openrouter.ai/api/v1"), "openrouter.ai");
    }

    #[test]
    fn the_history_keeps_its_newest_part_from_a_question() {
        let dir = tempfile::tempdir().unwrap();
        let big = "x".repeat(200 * 1024);
        let messages = vec![
            json!({ "role": "user", "content": big }),
            json!({ "role": "assistant", "content": null, "tool_calls": [] }),
            json!({ "role": "tool", "tool_call_id": "a", "content": big }),
            json!({ "role": "user", "content": "second" }),
            json!({ "role": "assistant", "content": big }),
            json!({ "role": "user", "content": "third" }),
        ];
        save_history(dir.path(), &messages);
        let kept = load_history(dir.path());
        assert_eq!(kept[0]["content"], "second");
        assert_eq!(kept.len(), 3);
    }
}
