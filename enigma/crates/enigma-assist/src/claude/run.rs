//! A run of Claude Code through the control protocol (the port of the driver of Rumi, which
//! used the Claude Agent SDK).
//!
//! What Enigma decides, and Claude Code never does:
//! - **The tools.** `--tools` names the only built-in tools. A tool that waits for you (a command,
//!   a question, a skill) is never in `--allowedTools`, so each call of it comes to the host as a
//!   `can_use_tool` request. The permission mode of Claude Code stays the default one: never its
//!   auto, bypass, accept-edits or plan modes, and the settings turn those off too.
//! - **Each call is checked twice.** A `PreToolUse` hook (it runs before every tool, also the
//!   ones that need no question) asks the guard; `can_use_tool` asks the guard again, then the
//!   mode and you. A sub-agent of Claude Code sends the same requests with an `agent_id`: they go
//!   through the same checks.
//! - **The files.** Claude Code has no tool that writes. A change is a call of the tool
//!   `suggest_change` of Moss, which Enigma checks, keeps for you or writes, by the mode.

use super::mcp::McpServer;
use super::proc::{ControlHandler, ControlResult, Proc, ProcOptions};
use crate::guard::{DENIED_TOOLS, Guard, MOSS_PREFIX, SKILLS_PLUGIN};
use crate::util::{Cancel, cut, path_with};
use enigma_core::BoxFuture;
use serde_json::{Map, Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

/// Tools that always wait for you: they are never in `--allowedTools`.
pub const ASKED_TOOLS: &[&str] = &["Bash", "AskUserQuestion", "Skill"];

/// The most turns of a run (a turn is one answer of the model).
pub const MAX_TURNS: u32 = 40;

#[derive(Debug, Clone)]
pub enum AgentEvent {
    Init { session_id: String, model: Option<String>, version: Option<String> },
    Text(String),
    Thinking(String),
    /// A message of the model ended. A branch can start after it.
    Message(String),
    Tool { id: String, tool: String, target: Option<String>, allow: bool, reason: Option<String>, auto: bool },
    Filtered { tool: String, removed: usize },
    Usage { input: u64, output: u64, cache_read: u64, cache_write: u64 },
    Limit { status: String, resets_at: Option<u64>, kind: Option<String> },
}

#[derive(Debug, Clone)]
pub struct ToolCall {
    pub tool: String,
    pub input: Value,
    pub tool_use_id: String,
    pub agent_id: Option<String>,
}

#[derive(Debug, Clone)]
pub enum Permission {
    Allow { input: Value, auto: bool },
    Deny(String),
}

/// What a panel session does with a call that waits for you.
pub trait Permissions: Send + Sync {
    fn can_use(&self, call: ToolCall) -> BoxFuture<Permission>;
}

pub struct SkillsOn {
    pub plugin_dir: PathBuf,
    pub names: Vec<String>,
}

pub struct ClaudeRun {
    pub claude: PathBuf,
    pub home: PathBuf,
    pub prompt: String,
    pub system_prompt: String,
    pub cwd: PathBuf,
    pub repo_root: PathBuf,
    pub model: Option<String>,
    pub resume: Option<String>,
    pub fork_at: Option<String>,
    pub max_turns: u32,
    pub max_tokens: u64,
    /// The tools of Moss for this run (an MCP server in process), or None.
    pub server: Option<Arc<McpServer>>,
    pub builtin_tools: Vec<String>,
    pub persist_session: bool,
    /// The environment of the profile: its config folder or its API key.
    pub env: Vec<(String, String)>,
    pub effort: Option<String>,
    /// A panel session: a command, a question, a skill or a tool of a server waits here. Without
    /// it, every call that is not allowed is denied.
    pub permissions: Option<Arc<dyn Permissions>>,
    pub skills: Option<SkillsOn>,
    /// The MCP servers that you turned on (their definitions), besides the tools of Moss.
    pub mcp_servers: Map<String, Value>,
    pub guard: Arc<Guard>,
    pub on_event: Arc<dyn Fn(AgentEvent) + Send + Sync>,
    pub cancel: Cancel,
    /// Where the process goes once it runs, for `set_model` while the turn runs.
    pub proc_slot: Arc<std::sync::Mutex<Option<Arc<Proc>>>>,
}

#[derive(Debug, Clone, Default)]
pub struct RunUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub cost_usd: f64,
}

#[derive(Debug, Clone)]
pub struct RunResult {
    pub ok: bool,
    pub text: String,
    pub session_id: Option<String>,
    pub turns: u64,
    pub usage: RunUsage,
    /// The usage of each model, when the program tells it.
    pub by_model: Vec<(String, RunUsage)>,
    /// Set when Claude stopped at a plan limit: when it resets, in ms.
    pub limited: Option<Option<u64>>,
    pub error: Option<String>,
}

/// A small environment for Claude Code: enough to find your sign-in, and nothing more.
pub fn claude_env(claude: &Path, home: &Path, extra: &[(String, String)]) -> Vec<(String, String)> {
    let mut env = crate::util::passed(home);
    env.push(("PATH".to_owned(), path_with(claude, &["/opt/homebrew/bin", "/usr/local/bin"])));
    env.push(("DISABLE_AUTOUPDATER".to_owned(), "1".to_owned()));
    env.push(("CLAUDE_AGENT_SDK_CLIENT_APP".to_owned(), "moss/1.0".to_owned()));
    // The entry point that Claude Code takes for a client of the Agent SDK protocol.
    env.push(("CLAUDE_CODE_ENTRYPOINT".to_owned(), "sdk-ts".to_owned()));
    for (k, v) in extra {
        env.retain(|(name, _)| name != k);
        env.push((k.clone(), v.clone()));
    }
    env
}

/// The arguments of the program, as the Agent SDK builds them, with the locks of Moss.
pub fn build_args(r: &ClaudeRun) -> Vec<String> {
    let moss: Vec<String> = r
        .server
        .as_ref()
        .map(|s| s.tools.iter().map(|t| format!("{MOSS_PREFIX}{}", t.name)).collect())
        .unwrap_or_default();
    let builtins = &r.builtin_tools;
    let mut allowed: Vec<String> = builtins.iter().filter(|t| !ASKED_TOOLS.contains(&t.as_str())).cloned().collect();
    allowed.extend(moss);
    let denied: Vec<&str> = DENIED_TOOLS.iter().copied().filter(|t| !builtins.iter().any(|b| b == t)).collect();
    let mut a: Vec<String> = ["--output-format", "stream-json", "--verbose", "--input-format", "stream-json"]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let mut push = |flag: &str, value: Option<&str>| {
        a.push(flag.to_owned());
        if let Some(v) = value {
            a.push(v.to_owned());
        }
    };
    // The thinking level of the session. Auto (None) leaves the flag out.
    if let Some(effort) = &r.effort {
        push("--effort", Some(effort));
    }
    if let Some(model) = r.model.as_deref().filter(|m| *m != "default") {
        push("--model", Some(model));
    }
    // A panel session asks you through the host. Else a call that is not allowed is denied.
    if r.permissions.is_some() {
        push("--permission-prompt-tool", Some("stdio"));
    } else {
        push("--permission-mode", Some("dontAsk"));
    }
    if !allowed.is_empty() {
        push("--allowedTools", Some(&allowed.join(",")));
    }
    if !denied.is_empty() {
        push("--disallowedTools", Some(&denied.join(",")));
    }
    push("--tools", Some(&builtins.join(",")));
    if !r.mcp_servers.is_empty() {
        push("--mcp-config", Some(&json!({ "mcpServers": r.mcp_servers }).to_string()));
    }
    // No settings of the user, the project or its CLAUDE.md, no hook, no other server.
    push("--setting-sources=", None);
    push("--strict-mcp-config", None);
    push("--include-partial-messages", None);
    push("--add-dir", Some(&r.repo_root.to_string_lossy()));
    if let Some(s) = &r.skills {
        push("--plugin-dir", Some(&s.plugin_dir.to_string_lossy()));
    }
    if let Some(resume) = &r.resume {
        push("--resume", Some(resume));
        if let Some(at) = &r.fork_at {
            push("--fork-session", None);
            push("--resume-session-at", Some(at));
        }
    }
    if !r.persist_session {
        push("--no-session-persistence", None);
    }
    let settings = json!({
        "permissions": {
            "deny": crate::secrets::secret_deny_rules(&r.repo_root.to_string_lossy()),
            "disableBypassPermissionsMode": "disable",
        },
        "disableAutoMode": "disable",
    });
    push("--settings", Some(&settings.to_string()));
    a
}

/// The `initialize` request: the hooks of Moss, its tools, and the instructions of the panel.
pub fn initialize_request(r: &ClaudeRun) -> Value {
    let mut req = json!({
        "subtype": "initialize",
        "hooks": {
            "PreToolUse": [{ "hookCallbackIds": [PRE_HOOK] }],
            "PostToolUse": [{ "hookCallbackIds": [POST_HOOK] }],
        },
        "systemPrompt": [r.system_prompt],
        // Only the skills that you turned on are visible to the model.
        "skills": r.skills.as_ref().map(|s| s.names.iter().map(|n| format!("{SKILLS_PLUGIN}:{n}")).collect::<Vec<_>>()).unwrap_or_default(),
    });
    if let Some(server) = &r.server {
        req["sdkMcpServers"] = json!([server.name]);
    }
    req
}

const PRE_HOOK: &str = "hook_0";
const POST_HOOK: &str = "hook_1";

struct Shared {
    guard: Arc<Guard>,
    server: Option<Arc<McpServer>>,
    permissions: Option<Arc<dyn Permissions>>,
    on_event: Arc<dyn Fn(AgentEvent) + Send + Sync>,
    steps: AtomicU64,
}

impl Shared {
    fn step_id(&self, tool_use_id: Option<&str>) -> String {
        match tool_use_id {
            Some(id) if !id.is_empty() => id.to_owned(),
            _ => format!("s{}", self.steps.fetch_add(1, Ordering::Relaxed) + 1),
        }
    }

    /// One control request of Claude Code.
    async fn control(self: Arc<Self>, request: Value, _cancel: Cancel) -> ControlResult {
        match request["subtype"].as_str().unwrap_or("") {
            "can_use_tool" => {
                let call = ToolCall {
                    tool: request["tool_name"].as_str().unwrap_or("").to_owned(),
                    input: request.get("input").cloned().unwrap_or_else(|| json!({})),
                    tool_use_id: request["tool_use_id"].as_str().unwrap_or("").to_owned(),
                    agent_id: request["agent_id"].as_str().map(str::to_owned),
                };
                Ok(Some(self.can_use(call).await))
            }
            "hook_callback" => Ok(Some(self.hook(&request))),
            "mcp_message" => {
                let name = request["server_name"].as_str().unwrap_or("");
                match &self.server {
                    Some(server) if server.name == name => {
                        Ok(Some(json!({ "mcp_response": server.handle(&request["message"]).await })))
                    }
                    _ => Err(format!("SDK MCP server not found: {name}")),
                }
            }
            "elicitation" => Ok(Some(json!({ "action": "decline" }))),
            // No dialog of Claude Code is shown here: stay silent, as a client with no dialogs does.
            "request_user_dialog" => Ok(None),
            other => Err(format!("Unsupported control request subtype: {other}")),
        }
    }

    /// `can_use_tool`: the guard first, then the mode and you.
    async fn can_use(&self, call: ToolCall) -> Value {
        let id = call.tool_use_id.clone();
        let deny = |message: &str| json!({ "behavior": "deny", "message": message, "toolUseID": id });
        let d = self.guard.before(&call.tool, &call.input);
        if !d.allow {
            return deny(d.reason.as_deref().unwrap_or("Moss does not allow this call."));
        }
        let Some(permissions) = &self.permissions else {
            return deny(&format!("Moss does not let the assistant use the tool \"{}\".", call.tool));
        };
        match permissions.can_use(call).await {
            Permission::Allow { input, auto } => {
                if auto {
                    (self.on_event)(AgentEvent::Tool { id: id.clone(), tool: "Bash".to_owned(), target: d.target, allow: true, reason: None, auto: true });
                }
                json!({ "behavior": "allow", "updatedInput": input, "toolUseID": id })
            }
            Permission::Deny(message) => deny(&message),
        }
    }

    /// A hook of Moss: `PreToolUse` asks the guard; `PostToolUse` cleans a search.
    fn hook(&self, request: &Value) -> Value {
        let input = &request["input"];
        match input["hook_event_name"].as_str().unwrap_or("") {
            "PreToolUse" => {
                let tool = input["tool_name"].as_str().unwrap_or("");
                let d = self.guard.before(tool, &input["tool_input"]);
                let id = self.step_id(input["tool_use_id"].as_str().or_else(|| request["tool_use_id"].as_str()));
                (self.on_event)(AgentEvent::Tool {
                    id,
                    tool: tool.to_owned(),
                    target: d.target.clone(),
                    allow: d.allow,
                    reason: d.reason.clone(),
                    auto: false,
                });
                if d.allow {
                    return json!({});
                }
                json!({ "hookSpecificOutput": {
                    "hookEventName": "PreToolUse",
                    "permissionDecision": "deny",
                    "permissionDecisionReason": d.reason.unwrap_or_else(|| "Moss does not allow this call.".to_owned()),
                } })
            }
            "PostToolUse" => {
                let tool = input["tool_name"].as_str().unwrap_or("");
                match self.guard.after(tool, &input["tool_response"]) {
                    Some((output, removed)) => {
                        (self.on_event)(AgentEvent::Filtered { tool: tool.to_owned(), removed });
                        json!({ "hookSpecificOutput": { "hookEventName": "PostToolUse", "updatedToolOutput": output } })
                    }
                    None => json!({}),
                }
            }
            _ => json!({}),
        }
    }
}

fn tokens(usage: &Value, key: &str) -> u64 {
    usage.get(key).and_then(Value::as_u64).unwrap_or(0)
}

/// Run Claude Code for one prompt, and give back its result.
pub async fn run(r: ClaudeRun) -> RunResult {
    let mut result = RunResult {
        ok: false,
        text: String::new(),
        session_id: r.resume.clone(),
        turns: 0,
        usage: RunUsage::default(),
        by_model: Vec::new(),
        limited: None,
        error: None,
    };
    if let Err(e) = std::fs::create_dir_all(&r.cwd) {
        result.error = Some(format!("The work folder of Claude Code is not there: {e}"));
        return result;
    }
    let shared = Arc::new(Shared {
        guard: r.guard.clone(),
        server: r.server.clone(),
        permissions: r.permissions.clone(),
        on_event: r.on_event.clone(),
        steps: AtomicU64::new(0),
    });
    let handler: ControlHandler = {
        let shared = shared.clone();
        Arc::new(move |request, cancel| {
            let shared = shared.clone();
            Box::pin(shared.control(request, cancel))
        })
    };
    let spawned = Proc::spawn(
        ProcOptions { path: r.claude.clone(), args: build_args(&r), env: claude_env(&r.claude, &r.home, &r.env), cwd: r.cwd.clone() },
        handler,
    );
    let super::proc::Spawned { proc, mut messages } = match spawned {
        Ok(s) => s,
        Err(e) => {
            result.error = Some(e.message);
            return result;
        }
    };
    *r.proc_slot.lock().unwrap_or_else(|e| e.into_inner()) = Some(proc.clone());
    // Like the SDK: `initialize` is written first, and the first message of the user right after
    // it, without waiting for the answer.
    let waiting = match proc.start_request(initialize_request(&r)).await {
        Ok(w) => w,
        Err(e) => {
            proc.kill();
            result.error = Some(format!("{e} {}", proc.stderr_tail().trim()).trim().to_owned());
            return result;
        }
    };
    let init_task = tokio::spawn(async move { waiting.answer(Duration::from_secs(60)).await });
    let user = json!({
        "type": "user", "session_id": "",
        "message": { "role": "user", "content": [{ "type": "text", "text": r.prompt }] },
        "parent_tool_use_id": null,
    });
    if let Err(e) = proc.send(&user).await {
        proc.kill();
        result.error = Some(format!("{} {}", e.message, proc.stderr_tail().trim()).trim().to_owned());
        return result;
    }

    let mut usage_by_id: std::collections::HashMap<String, (u64, u64, u64, u64)> = Default::default();
    let mut session_id = r.resume.clone();
    let mut limited: Option<Option<u64>> = None;
    let mut over_budget = false;
    let mut over_turns = false;
    let mut interrupted = false;
    let mut assistant_turns = 0u32;
    let mut final_msg: Option<Value> = None;
    let mut kill_at: Option<tokio::time::Instant> = None;
    let total = |m: &std::collections::HashMap<String, (u64, u64, u64, u64)>| {
        m.values().fold((0, 0, 0, 0), |a, u| (a.0 + u.0, a.1 + u.1, a.2 + u.2, a.3 + u.3))
    };
    let interrupt = |proc: &Arc<Proc>| {
        let p = proc.clone();
        tokio::spawn(async move {
            let _ = p.request(json!({ "subtype": "interrupt" }), Duration::from_secs(5)).await;
        });
    };
    loop {
        tokio::select! {
            msg = messages.recv() => {
                let Some(msg) = msg else { break };
                match msg["type"].as_str().unwrap_or("") {
                    "system" if msg["subtype"] == "init" => {
                        session_id = msg["session_id"].as_str().map(str::to_owned).or(session_id);
                        (r.on_event)(AgentEvent::Init {
                            session_id: session_id.clone().unwrap_or_default(),
                            model: msg["model"].as_str().map(str::to_owned),
                            version: msg["claude_code_version"].as_str().map(str::to_owned),
                        });
                    }
                    "stream_event" if msg["parent_tool_use_id"].is_null() => {
                        let ev = &msg["event"];
                        if ev["type"] == "content_block_delta" {
                            match ev["delta"]["type"].as_str() {
                                Some("text_delta") => {
                                    if let Some(t) = ev["delta"]["text"].as_str() {
                                        (r.on_event)(AgentEvent::Text(t.to_owned()));
                                    }
                                }
                                Some("thinking_delta") => {
                                    if let Some(t) = ev["delta"]["thinking"].as_str() {
                                        (r.on_event)(AgentEvent::Thinking(t.to_owned()));
                                    }
                                }
                                _ => {}
                            }
                        }
                    }
                    "assistant" => {
                        if msg["parent_tool_use_id"].is_null() {
                            if let Some(uuid) = msg["uuid"].as_str() {
                                (r.on_event)(AgentEvent::Message(uuid.to_owned()));
                            }
                            assistant_turns += 1;
                        }
                        let u = &msg["message"]["usage"];
                        if u.is_object() {
                            let id = msg["message"]["id"].as_str().unwrap_or("").to_owned();
                            usage_by_id.insert(id, (
                                tokens(u, "input_tokens"),
                                tokens(u, "output_tokens"),
                                tokens(u, "cache_read_input_tokens"),
                                tokens(u, "cache_creation_input_tokens"),
                            ));
                            let (input, output, read, write) = total(&usage_by_id);
                            (r.on_event)(AgentEvent::Usage { input, output, cache_read: read, cache_write: write });
                            if input + output + write > r.max_tokens && !over_budget {
                                over_budget = true;
                            }
                        }
                        if assistant_turns > r.max_turns && !over_turns {
                            over_turns = true;
                        }
                        if (over_budget || over_turns) && !interrupted {
                            interrupted = true;
                            interrupt(&proc);
                            kill_at = Some(tokio::time::Instant::now() + Duration::from_secs(4));
                        }
                    }
                    "rate_limit_event" => {
                        let info = &msg["rate_limit_info"];
                        let resets = info["resetsAt"].as_u64().filter(|v| *v > 0).map(|v| if v < 1_000_000_000_000 { v * 1000 } else { v });
                        let status = info["status"].as_str().unwrap_or("allowed").to_owned();
                        (r.on_event)(AgentEvent::Limit { status: status.clone(), resets_at: resets, kind: info["rateLimitType"].as_str().map(str::to_owned) });
                        if status == "rejected" {
                            limited = Some(resets);
                        }
                    }
                    "result" => {
                        session_id = msg["session_id"].as_str().map(str::to_owned).or(session_id);
                        final_msg = Some(msg);
                        proc.end_input().await;
                        // Claude Code ends by itself once its input is closed.
                        kill_at = Some(tokio::time::Instant::now() + Duration::from_secs(5));
                    }
                    _ => {}
                }
            }
            () = r.cancel.cancelled(), if !interrupted => {
                interrupted = true;
                interrupt(&proc);
                kill_at = Some(tokio::time::Instant::now() + Duration::from_secs(4));
            }
            () = async { tokio::time::sleep_until(kill_at.unwrap_or_else(tokio::time::Instant::now)).await }, if kill_at.is_some() => {
                proc.kill();
                kill_at = None;
            }
        }
    }
    init_task.abort();
    *r.proc_slot.lock().unwrap_or_else(|e| e.into_inner()) = None;
    proc.end_input().await;
    if tokio::time::timeout(Duration::from_secs(3), proc.exit()).await.is_err() {
        proc.kill();
    }
    let (input, output, read, write) = total(&usage_by_id);
    result.session_id = session_id;
    result.limited = limited;
    let from_final = final_msg.as_ref().map(|f| &f["usage"]);
    result.usage = RunUsage {
        input: from_final.map_or(input, |u| tokens(u, "input_tokens")),
        output: from_final.map_or(output, |u| tokens(u, "output_tokens")),
        cache_read: from_final.map_or(read, |u| tokens(u, "cache_read_input_tokens")),
        cache_write: from_final.map_or(write, |u| tokens(u, "cache_creation_input_tokens")),
        cost_usd: final_msg.as_ref().and_then(|f| f["total_cost_usd"].as_f64()).unwrap_or(0.0),
    };
    if let Some(models) = final_msg.as_ref().and_then(|f| f["modelUsage"].as_object()) {
        for (name, u) in models {
            result.by_model.push((
                name.clone(),
                RunUsage {
                    input: tokens(u, "inputTokens"),
                    output: tokens(u, "outputTokens"),
                    cache_read: tokens(u, "cacheReadInputTokens"),
                    cache_write: tokens(u, "cacheCreationInputTokens"),
                    cost_usd: u["costUSD"].as_f64().unwrap_or(0.0),
                },
            ));
        }
    }
    result.turns = final_msg.as_ref().and_then(|f| f["num_turns"].as_u64()).unwrap_or(0);
    if over_budget {
        result.error = Some("The run used more tokens than its limit.".to_owned());
        return result;
    }
    if over_turns {
        result.error = Some("The run reached its turn limit.".to_owned());
        return result;
    }
    if r.cancel.is_cancelled() {
        result.error = Some("The run was cancelled.".to_owned());
        return result;
    }
    let Some(f) = final_msg else {
        let tail = proc.stderr_tail();
        result.error = Some(if limited.is_some() {
            "Claude reached a plan limit.".to_owned()
        } else if tail.trim().is_empty() {
            "Claude Code stopped without a result.".to_owned()
        } else {
            cut(tail.trim(), 400)
        });
        return result;
    };
    let subtype = f["subtype"].as_str().unwrap_or("");
    if subtype == "success" && f["is_error"] != true {
        result.ok = true;
        result.text = f["result"].as_str().unwrap_or("").to_owned();
        return result;
    }
    result.text = if subtype == "success" { f["result"].as_str().unwrap_or("").to_owned() } else { String::new() };
    result.error = Some(match subtype {
        "error_max_turns" => "The run reached its turn limit.".to_owned(),
        "success" => {
            let text = f["result"].as_str().unwrap_or("");
            if text.is_empty() { "Claude Code reported an error.".to_owned() } else { text.to_owned() }
        }
        other => f["errors"][0].as_str().map_or_else(|| format!("Claude Code stopped: {other}."), str::to_owned),
    });
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::guard::GuardOptions;

    fn run_with(tools: &[&str], permissions: bool, effort: Option<&str>, model: Option<&str>) -> ClaudeRun {
        let guard = Arc::new(Guard::new(GuardOptions {
            repo_root: PathBuf::from("/repo"),
            run_dir: PathBuf::from("/work"),
            builtin_tools: tools.iter().map(|s| (*s).to_owned()).collect(),
            ..Default::default()
        }));
        struct Allow;
        impl Permissions for Allow {
            fn can_use(&self, call: ToolCall) -> BoxFuture<Permission> {
                Box::pin(async move { Permission::Allow { input: call.input, auto: false } })
            }
        }
        ClaudeRun {
            claude: PathBuf::from("/bin/claude"),
            home: PathBuf::from("/home/me"),
            prompt: "hi".to_owned(),
            system_prompt: "You are an assistant.".to_owned(),
            cwd: PathBuf::from("/work"),
            repo_root: PathBuf::from("/repo"),
            model: model.map(str::to_owned),
            resume: None,
            fork_at: None,
            max_turns: MAX_TURNS,
            max_tokens: 1000,
            server: Some(Arc::new(McpServer { name: "moss".to_owned(), instructions: String::new(), tools: vec![super::super::mcp::McpTool {
                name: "suggest_change".to_owned(), description: String::new(), schema: json!({}), run: Arc::new(|_| Box::pin(async { super::super::mcp::ToolOutput::ok(&json!({})) })) }] })),
            builtin_tools: tools.iter().map(|s| (*s).to_owned()).collect(),
            persist_session: true,
            env: vec![],
            effort: effort.map(str::to_owned),
            permissions: if permissions { Some(Arc::new(Allow)) } else { None },
            skills: None,
            mcp_servers: Map::new(),
            guard,
            on_event: Arc::new(|_| {}),
            cancel: Cancel::new(),
            proc_slot: Default::default(),
        }
    }

    fn value_of<'a>(args: &'a [String], flag: &str) -> Option<&'a str> {
        args.iter().position(|a| a == flag).and_then(|i| args.get(i + 1)).map(String::as_str)
    }

    #[test]
    fn the_locks_are_in_the_arguments() {
        let r = run_with(&["Read", "Grep", "Glob", "AskUserQuestion", "Bash"], true, Some("high"), Some("opus"));
        let a = build_args(&r);
        assert_eq!(value_of(&a, "--input-format"), Some("stream-json"));
        assert_eq!(value_of(&a, "--output-format"), Some("stream-json"));
        assert_eq!(value_of(&a, "--permission-prompt-tool"), Some("stdio"));
        assert_eq!(value_of(&a, "--effort"), Some("high"));
        assert_eq!(value_of(&a, "--model"), Some("opus"));
        // Nothing of the assistant's own auto or bypass modes.
        for bad in ["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions", "bypassPermissions", "acceptEdits", "--permission-mode"] {
            assert!(!a.iter().any(|x| x == bad), "{bad}");
        }
        assert_eq!(value_of(&a, "--tools"), Some("Read,Grep,Glob,AskUserQuestion,Bash"));
        // A tool that waits for you is never allowed in advance.
        let allowed = value_of(&a, "--allowedTools").unwrap();
        assert_eq!(allowed, "Read,Grep,Glob,mcp__moss__suggest_change");
        let denied = value_of(&a, "--disallowedTools").unwrap();
        let denied: Vec<&str> = denied.split(',').collect();
        assert!(denied.contains(&"WebFetch") && denied.contains(&"Agent") && denied.contains(&"Write") && !denied.contains(&"Bash"));
        assert!(a.contains(&"--strict-mcp-config".to_owned()) && a.contains(&"--setting-sources=".to_owned()));
        let settings: Value = serde_json::from_str(value_of(&a, "--settings").unwrap()).unwrap();
        assert_eq!(settings["permissions"]["disableBypassPermissionsMode"], "disable");
        assert_eq!(settings["disableAutoMode"], "disable");
        assert!(settings["permissions"]["deny"].as_array().unwrap().iter().any(|r| r.as_str().unwrap().contains(".env")));
    }

    #[test]
    fn auto_leaves_the_effort_flag_out_and_no_prompt_denies() {
        let a = build_args(&run_with(&["Read"], false, None, None));
        assert!(!a.contains(&"--effort".to_owned()));
        assert!(!a.contains(&"--model".to_owned()));
        assert_eq!(value_of(&a, "--permission-mode"), Some("dontAsk"));
        assert!(!a.contains(&"--permission-prompt-tool".to_owned()));
        let default = build_args(&run_with(&["Read"], true, None, Some("default")));
        assert!(!default.contains(&"--model".to_owned()), "\"default\" is no model name");
    }

    #[test]
    fn a_fork_and_a_skills_plugin() {
        let mut r = run_with(&["Read", "Skill"], true, None, None);
        r.resume = Some("sess-1".to_owned());
        r.fork_at = Some("uuid-9".to_owned());
        r.skills = Some(SkillsOn { plugin_dir: PathBuf::from("/x/extras"), names: vec!["lint".to_owned()] });
        r.persist_session = false;
        let a = build_args(&r);
        assert_eq!(value_of(&a, "--resume"), Some("sess-1"));
        assert_eq!(value_of(&a, "--resume-session-at"), Some("uuid-9"));
        assert!(a.contains(&"--fork-session".to_owned()) && a.contains(&"--no-session-persistence".to_owned()));
        assert_eq!(value_of(&a, "--plugin-dir"), Some("/x/extras"));
        // The skill is never allowed in advance: each use asks.
        assert!(!value_of(&a, "--allowedTools").unwrap().contains("Skill"));
        let init = initialize_request(&r);
        assert_eq!(init["skills"], json!(["moss-skills:lint"]));
        assert_eq!(init["sdkMcpServers"], json!(["moss"]));
        assert_eq!(init["systemPrompt"], json!(["You are an assistant."]));
        assert_eq!(init["hooks"]["PreToolUse"][0]["hookCallbackIds"], json!(["hook_0"]));
    }

    #[test]
    fn the_environment_is_small() {
        let env = claude_env(Path::new("/opt/c/claude"), Path::new("/home/me"), &[("ANTHROPIC_API_KEY".to_owned(), "k".to_owned())]);
        let names: Vec<&str> = env.iter().map(|(k, _)| k.as_str()).collect();
        for want in ["PATH", "HOME", "TERM", "ANTHROPIC_API_KEY", "DISABLE_AUTOUPDATER"] {
            assert!(names.contains(&want), "{want}");
        }
        assert!(!names.contains(&"SSH_AUTH_SOCK") && !names.contains(&"AWS_SECRET_ACCESS_KEY"));
        assert!(env.iter().any(|(k, v)| k == "PATH" && v.starts_with("/opt/c:")));
    }
}
