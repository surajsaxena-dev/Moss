//! A fake Claude Code for the tests of a whole session. It speaks stream-json and the control
//! protocol of the Claude Agent SDK, as `claude --input-format stream-json --output-format
//! stream-json` does, and plays a script (a JSON file).
//!
//! What it does like the real program:
//! - `--version`, `--help` and `auth status --json` answer from the script.
//! - In stream mode it answers `initialize` (with the models of the script), `set_model` and
//!   `interrupt`, reads the `user` message, and plays the steps of the script.
//! - A tool step goes through the hooks that the host registered at `initialize` (`PreToolUse`,
//!   then `PostToolUse`), and, for a tool that asks (Bash, AskUserQuestion, Skill, a tool of an
//!   MCP server), through `can_use_tool`, like the real program. A tool of the MCP server of the
//!   host goes through `mcp_message` (initialize, tools/list, tools/call).
//! - The script is `$HOME/.fake-claude/script.json`, and the log is `$HOME/.fake-claude/log.jsonl`
//!   (the program runs with a clean environment, and `HOME` is the one thing that a test sets
//!   for it). It appends one JSON line for each thing that a test may check: its arguments, the
//!   names of its environment, what the host sent, and the outcome of each tool.

use serde_json::{Value, json};
use std::io::{BufRead, Write};

struct Fake {
    script: Value,
    log: Option<String>,
    stdin: std::io::StdinLock<'static>,
    hooks: Value,
    session: String,
    next: u64,
    interrupted: bool,
    text: String,
    tokens: (u64, u64),
}

fn append(path: &Option<String>, value: &Value) {
    if let Some(p) = path
        && let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(p)
    {
        let _ = writeln!(f, "{value}");
    }
}

impl Fake {
    fn log(&self, value: Value) {
        append(&self.log, &value);
    }

    fn out(&self, value: &Value) {
        let mut o = std::io::stdout().lock();
        let _ = writeln!(o, "{value}");
        let _ = o.flush();
    }

    /// The next message of the host, or None at the end of the input.
    fn read(&mut self) -> Option<Value> {
        let mut line = String::new();
        loop {
            line.clear();
            if self.stdin.read_line(&mut line).ok()? == 0 {
                return None;
            }
            if let Ok(v) = serde_json::from_str::<Value>(line.trim()) {
                return Some(v);
            }
        }
    }

    fn respond(&self, id: &Value, response: Value) {
        self.out(&json!({ "type": "control_response", "response": { "subtype": "success", "request_id": id, "response": response } }));
    }

    /// Handle a request of the host that can come at any time.
    fn host_request(&mut self, msg: &Value) {
        let id = msg["request_id"].clone();
        match msg["request"]["subtype"].as_str().unwrap_or("") {
            "initialize" => {
                self.log(json!({ "initialize": msg["request"] }));
                self.hooks = msg["request"]["hooks"].clone();
                self.respond(
                    &id,
                    json!({
                        "commands": [], "agents": [], "output_style": "default", "available_output_styles": [],
                        "models": self.script["models"].clone(),
                        "account": self.script["account"].clone(),
                    }),
                );
            }
            "interrupt" => {
                self.interrupted = true;
                self.log(json!({ "interrupt": true }));
                self.respond(&id, json!({}));
            }
            "set_model" => {
                self.log(json!({ "set_model": msg["request"]["model"] }));
                self.respond(&id, json!({}));
            }
            other => {
                self.log(json!({ "unknown_request": other }));
                self.respond(&id, json!({}));
            }
        }
    }

    /// Send a control request to the host and wait for its answer.
    fn ask_host(&mut self, request: Value) -> Result<Value, String> {
        self.next += 1;
        let id = json!(format!("fake_{}", self.next));
        self.out(&json!({ "type": "control_request", "request_id": id, "request": request }));
        loop {
            let Some(msg) = self.read() else { return Err("the host went away".to_owned()) };
            match msg["type"].as_str().unwrap_or("") {
                "control_response" if msg["response"]["request_id"] == id => {
                    return if msg["response"]["subtype"] == "success" {
                        Ok(msg["response"]["response"].clone())
                    } else {
                        Err(msg["response"]["error"].as_str().unwrap_or("error").to_owned())
                    };
                }
                "control_request" => self.host_request(&msg),
                _ => {}
            }
        }
    }

    fn hook(&mut self, event: &str, input: Value, tool_use_id: &str) -> Option<Value> {
        let ids = self.hooks[event][0]["hookCallbackIds"][0].as_str()?.to_owned();
        self.ask_host(json!({ "subtype": "hook_callback", "callback_id": ids, "input": input, "tool_use_id": tool_use_id })).ok()
    }

    fn say(&mut self, text: &str) {
        self.text.push_str(text);
        self.out(&json!({
            "type": "stream_event", "parent_tool_use_id": null, "uuid": "u", "session_id": self.session,
            "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": text } }
        }));
        self.assistant(json!([{ "type": "text", "text": text }]));
    }

    fn assistant(&mut self, content: Value) {
        self.next += 1;
        self.tokens.0 += 100;
        self.tokens.1 += 10;
        self.out(&json!({
            "type": "assistant", "parent_tool_use_id": null, "uuid": format!("msg-uuid-{}", self.next), "session_id": self.session,
            "message": { "id": format!("msg_{}", self.next), "role": "assistant", "content": content,
                "usage": { "input_tokens": 100, "output_tokens": 10, "cache_read_input_tokens": 5, "cache_creation_input_tokens": 20 } }
        }));
    }

    fn finish(&mut self, subtype: &str, error: Option<&str>) {
        let ok = subtype == "success";
        self.out(&json!({
            "type": "result", "subtype": subtype, "is_error": !ok, "session_id": self.session, "num_turns": 1,
            "result": if ok { self.text.clone() } else { String::new() },
            "errors": error.map(|e| vec![e]).unwrap_or_default(),
            "total_cost_usd": 0.25,
            "usage": { "input_tokens": self.tokens.0, "output_tokens": self.tokens.1, "cache_read_input_tokens": 5 * (self.tokens.1 / 10), "cache_creation_input_tokens": 20 * (self.tokens.1 / 10) },
            "modelUsage": { self.script["model"].as_str().unwrap_or("claude-fake"): { "inputTokens": self.tokens.0, "outputTokens": self.tokens.1, "cacheReadInputTokens": 0, "cacheCreationInputTokens": 0, "costUSD": 0.25 } },
        }));
    }

    fn tool(&mut self, spec: &Value) {
        let name = spec["name"].as_str().unwrap_or("").to_owned();
        let input = spec["input"].clone();
        let id = spec["id"].as_str().unwrap_or("toolu_1").to_owned();
        let agent = spec["agent_id"].as_str();
        let mut hook_input = json!({
            "hook_event_name": "PreToolUse", "tool_name": name, "tool_input": input, "tool_use_id": id,
            "session_id": self.session, "cwd": "/work", "transcript_path": "/t",
        });
        if let Some(a) = agent {
            hook_input["agent_id"] = json!(a);
        }
        self.assistant(json!([{ "type": "tool_use", "id": id, "name": name, "input": input }]));
        let mut outcome = json!({ "tool": name, "hook": null, "permission": null, "ran": false });
        let pre = self.hook("PreToolUse", hook_input.clone(), &id);
        outcome["hook"] = pre.clone().unwrap_or(Value::Null);
        let hook_denied = pre.as_ref().is_some_and(|p| p["hookSpecificOutput"]["permissionDecision"] == "deny");
        let mut final_input = input.clone();
        let mut allowed = !hook_denied;
        let tool_is_moss = name.starts_with("mcp__moss__");
        let asks = matches!(name.as_str(), "Bash" | "AskUserQuestion" | "Skill") || (name.starts_with("mcp__") && !tool_is_moss);
        // Like the real program: a tool that is not in --allowedTools asks the host.
        if allowed && (asks || spec["asks"] == true) {
            let mut req = json!({ "subtype": "can_use_tool", "tool_name": name, "input": input, "tool_use_id": id });
            if let Some(a) = agent {
                req["agent_id"] = json!(a);
            }
            match self.ask_host(req) {
                Ok(p) => {
                    outcome["permission"] = p.clone();
                    if p["behavior"] == "allow" {
                        final_input = p["updatedInput"].clone();
                    } else {
                        allowed = false;
                    }
                }
                Err(e) => {
                    outcome["permission"] = json!({ "error": e });
                    allowed = false;
                }
            }
        }
        if allowed {
            outcome["ran"] = json!(true);
            outcome["input"] = final_input.clone();
            let response = spec["response"].clone();
            let post = self.hook(
                "PostToolUse",
                json!({
                    "hook_event_name": "PostToolUse", "tool_name": name, "tool_input": final_input, "tool_response": response,
                    "tool_use_id": id, "session_id": self.session, "cwd": "/work", "transcript_path": "/t",
                }),
                &id,
            );
            outcome["post"] = post.unwrap_or(Value::Null);
        }
        self.log(json!({ "outcome": outcome }));
    }

    fn mcp(&mut self, spec: &Value) {
        let server = spec["server"].as_str().unwrap_or("moss").to_owned();
        let call = |me: &mut Fake, message: Value| me.ask_host(json!({ "subtype": "mcp_message", "server_name": server, "message": message }));
        let init = call(self, json!({ "jsonrpc": "2.0", "id": 0, "method": "initialize", "params": { "protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": { "name": "claude-code", "version": "2" } } }));
        let _ = call(self, json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }));
        let list = call(self, json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" }));
        let result = call(
            self,
            json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/call", "params": { "name": spec["tool"], "arguments": spec["args"] } }),
        );
        self.log(json!({ "mcp": { "initialize": init.ok(), "tools": list.ok(), "call": result.ok() } }));
    }

    fn turn(&mut self, user: &Value) {
        self.log(json!({ "user": user["message"]["content"][0]["text"] }));
        let tools: Vec<Value> = std::env::args().skip_while(|a| a != "--tools").nth(1).map(|t| t.split(',').map(|s| json!(s)).collect()).unwrap_or_default();
        self.out(&json!({
            "type": "system", "subtype": "init", "session_id": self.session, "uuid": "init",
            "model": self.script["model"].clone(), "tools": tools, "claude_code_version": "2.1.330",
            "cwd": "/work", "mcp_servers": [], "permissionMode": "default", "slash_commands": [], "output_style": "default", "skills": [], "plugins": [],
        }));
        let steps = self.script["steps"].as_array().cloned().unwrap_or_default();
        for step in steps {
            if self.interrupted {
                break;
            }
            if let Some(t) = step["say"].as_str() {
                self.say(t);
            } else if let Some(t) = step["think"].as_str() {
                self.out(&json!({ "type": "stream_event", "parent_tool_use_id": null, "uuid": "u", "session_id": self.session,
                    "event": { "type": "content_block_delta", "index": 0, "delta": { "type": "thinking_delta", "thinking": t } } }));
            } else if step["tool"].is_object() {
                self.tool(&step["tool"]);
            } else if step["mcp"].is_object() {
                self.mcp(&step["mcp"]);
            } else if step["rate_limit"].is_object() {
                self.out(&json!({ "type": "rate_limit_event", "rate_limit_info": step["rate_limit"] }));
            } else if let Some(ms) = step["sleep_ms"].as_u64() {
                std::thread::sleep(std::time::Duration::from_millis(ms));
            } else if step["wait_interrupt"] == true {
                while !self.interrupted {
                    let Some(msg) = self.read() else { return };
                    if msg["type"] == "control_request" {
                        self.host_request(&msg);
                    }
                }
            } else if let Some(m) = step["fail"].as_str() {
                self.finish("error_during_execution", Some(m));
                return;
            } else if let Some(code) = step["exit"].as_i64() {
                // The program dies in the middle of the turn, with no result.
                std::process::exit(i32::try_from(code).unwrap_or(1));
            }
        }
        if self.interrupted {
            self.finish("error_during_execution", Some("interrupted"));
        } else {
            self.finish("success", None);
        }
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let base = std::env::var("HOME").map(|h| std::path::PathBuf::from(h).join(".fake-claude")).unwrap_or_default();
    let log = Some(base.join("log.jsonl").to_string_lossy().into_owned());
    let script: Value = std::fs::read_to_string(base.join("script.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null);
    if args.first().map(String::as_str) == Some("--version") {
        println!("2.1.330 (Claude Code)");
        return;
    }
    if args.first().map(String::as_str) == Some("--help") {
        println!("Usage: claude [options]\n\n  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --model <model>                       Model for the current session. Use an\n                                        alias for the latest model (e.g.\n                                        'fable', 'opus', or 'sonnet') or a\n                                        model's full name.\n  -n, --name <name>                     Set a display name");
        return;
    }
    if args.first().map(String::as_str) == Some("auth") {
        println!("{}", script["auth"]);
        return;
    }
    append(&log, &json!({ "argv": args, "pid": std::process::id() }));
    let names: Vec<String> = std::env::vars().map(|(k, _)| k).collect();
    let pick = |k: &str| std::env::var(k).ok();
    append(
        &log,
        &json!({ "env": { "names": names, "CLAUDE_CONFIG_DIR": pick("CLAUDE_CONFIG_DIR"), "has_key": pick("ANTHROPIC_API_KEY").is_some(), "PATH": pick("PATH"), "cwd": std::env::current_dir().ok() } }),
    );
    let stdin: &'static std::io::Stdin = Box::leak(Box::new(std::io::stdin()));
    let resume = args.iter().position(|a| a == "--resume").and_then(|i| args.get(i + 1)).cloned();
    let mut fake = Fake {
        script,
        log,
        stdin: stdin.lock(),
        hooks: Value::Null,
        session: resume.unwrap_or_else(|| format!("sess-{}", std::process::id())),
        next: 0,
        interrupted: false,
        text: String::new(),
        tokens: (0, 0),
    };
    let mut turned = false;
    while let Some(msg) = fake.read() {
        match msg["type"].as_str().unwrap_or("") {
            "control_request" => fake.host_request(&msg),
            "user" if !turned => {
                turned = true;
                fake.turn(&msg);
            }
            _ => {}
        }
    }
}
