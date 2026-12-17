//! Claude in the assistant panel: your own Claude Code, through the control protocol of the
//! Claude Agent SDK (`run.rs`), with Enigma deciding every call (`guard.rs`, the modes).
//!
//! A panel turn reads the project (Read, Grep, Glob), proposes changes through the tool
//! `suggest_change` of Moss, and can ask you a question. With the consent "shell" it can also ask
//! to run a command (Bash); the mode decides what happens to it. The skills and the MCP servers
//! that you turned on come in too, and each use of one asks you.

pub mod mcp;
pub mod proc;
pub mod run;
pub mod status;

use self::mcp::{McpServer, McpTool, ToolOutput};
use self::run::{AgentEvent, ClaudeRun, MAX_TURNS, Permission, Permissions, SkillsOn, ToolCall};
use crate::diff::Edit;
use crate::extras::{Extras, ExtraSource, copy_skill, find_skills, first_of_each, mcp_from_json, read_json_file};
use crate::guard::{MOSS_SERVER, SKILLS_PLUGIN, mcp_parts};
use crate::programs::Programs;
use crate::types::{
    Answer, Ask, CommandAnswer, Mode, ProfileEnv, ProposedChange, ProviderEvent, Question, QuestionOption, StepState, ToolSource,
    TurnHost, TurnRequest, TurnResult, TurnUsage, Limited,
};
use crate::util::{TurnErrorCode, error_code};
use enigma_core::BoxFuture;
use serde_json::{Map, Value, json};
use std::path::Path;
use std::sync::Arc;

/// The built-in tools of a panel turn. Bash comes only with the consent "shell".
pub const CLAUDE_PANEL_TOOLS: &[&str] = &["Read", "Grep", "Glob", "AskUserQuestion"];

/// The tools of a panel turn: the built-in ones and the ones of Moss. The mode decides.
/// Plan has the read tools and the question only: it writes nothing and runs nothing.
pub fn panel_tools(mode: Mode, commands: bool, skills_on: bool) -> (Vec<String>, Vec<String>) {
    let mut builtin: Vec<String> = CLAUDE_PANEL_TOOLS.iter().map(|s| (*s).to_owned()).collect();
    if mode == Mode::Plan {
        return (builtin, Vec::new());
    }
    if commands {
        builtin.push("Bash".to_owned());
    }
    if skills_on {
        builtin.push("Skill".to_owned());
    }
    (builtin, vec!["suggest_change".to_owned()])
}

/// The skills of the config folder and of `.claude/skills` in the project. The MCP servers of
/// `.claude.json` (also the ones for this project) and of `.mcp.json`.
pub fn extras(programs: &Programs, profile: &ProfileEnv, repo_root: &Path) -> Extras {
    let config_dir = profile.home.clone().unwrap_or_else(|| programs.home.join(".claude"));
    let config = read_json_file(&profile.home.as_ref().map_or_else(|| programs.home.join(".claude.json"), |h| h.join(".claude.json")));
    let root_key = repo_root.to_string_lossy().into_owned();
    let project_servers = config.as_ref().and_then(|c| c.get("projects")).and_then(|p| p.get(&root_key)).and_then(|p| p.get("mcpServers"));
    let repo_servers = read_json_file(&repo_root.join(".mcp.json"));
    let mut mcp = Vec::new();
    mcp.extend(mcp_from_json(config.as_ref().and_then(|c| c.get("mcpServers")), ExtraSource::User));
    mcp.extend(mcp_from_json(project_servers, ExtraSource::User));
    mcp.extend(mcp_from_json(repo_servers.as_ref().and_then(|c| c.get("mcpServers")), ExtraSource::Repo));
    let mcp = first_of_each(mcp, |m| m.name.as_str()).into_iter().filter(|m| m.name != MOSS_SERVER && m.name != "rumi").collect();
    Extras {
        skills: find_skills(&[(config_dir.join("skills"), ExtraSource::User), (repo_root.join(".claude/skills"), ExtraSource::Repo)]),
        mcp,
        skills_note: None,
        mcp_note: None,
    }
}

fn object_of(v: &Value) -> &Map<String, Value> {
    static EMPTY: std::sync::LazyLock<Map<String, Value>> = std::sync::LazyLock::new(Map::new);
    v.as_object().unwrap_or(&EMPTY)
}

/// The questions of an AskUserQuestion call, or None when they do not have the shape of the tool.
pub fn questions_of(raw: &Value) -> Option<Vec<Question>> {
    let list = raw.as_array()?;
    if list.is_empty() || list.len() > 4 {
        return None;
    }
    let mut out = Vec::new();
    for q in list {
        let question = q.get("question")?.as_str()?;
        let options = q.get("options")?.as_array()?;
        out.push(Question {
            question: crate::util::cut(question, 600),
            header: crate::util::cut(q["header"].as_str().unwrap_or(""), 40),
            options: options
                .iter()
                .filter_map(|o| {
                    let label = o.get("label")?.as_str()?;
                    Some(QuestionOption {
                        label: crate::util::cut(label, 200),
                        description: crate::util::cut(o["description"].as_str().unwrap_or(""), 400),
                    })
                })
                .take(6)
                .collect(),
            multi_select: q["multiSelect"] == true,
        });
    }
    Some(out)
}

/// The ask of a skill or of a tool of an MCP server, or None for another tool.
pub fn tool_ask(tool: &str, input: &Value) -> Option<Ask> {
    if tool == "Skill" {
        let skill = input["skill"].as_str().unwrap_or("");
        let name = skill.strip_prefix(&format!("{SKILLS_PLUGIN}:")).unwrap_or(skill).to_owned();
        let args = crate::util::cut(input["args"].as_str().unwrap_or(""), 2000);
        return Some(Ask::Tool { source: ToolSource::Skill, name, tool: None, input: args });
    }
    if tool.starts_with(crate::guard::MOSS_PREFIX) {
        return None;
    }
    let (server, name) = mcp_parts(tool)?;
    let text = input.to_string();
    let short = if text.chars().count() > 2000 { format!("{}…", crate::util::cut(&text, 2000)) } else { text };
    Some(Ask::Tool { source: ToolSource::Mcp, name: server.to_owned(), tool: Some(name.to_owned()), input: short })
}

/// The tool `suggest_change`: the change of one file, kept for you (or written, by the mode).
fn suggest_tool(host: Arc<dyn TurnHost>) -> McpTool {
    McpTool {
        name: "suggest_change".to_owned(),
        description: "Suggest a change to one file of the project. You cannot write files: Moss keeps your change, and the user sees it as a diff, reviews it and applies it (some modes apply it at once, and the user can undo it). Give the path relative to the project root and a list of edits. Each edit replaces \"old\" (exact text that occurs once in the file, with enough lines around it) with \"new\". For a new file, give one edit with an empty \"old\" and the whole file as \"new\". Give a short \"summary\". Call it once for each file. Then tell the user in your answer what the change does.".to_owned(),
        schema: json!({
            "type": "object",
            "properties": {
                "path": { "type": "string", "minLength": 1, "maxLength": 500 },
                "edits": {
                    "type": "array", "minItems": 1, "maxItems": 30,
                    "items": {
                        "type": "object",
                        "properties": {
                            "old": { "type": "string", "maxLength": 65536 },
                            "new": { "type": "string", "maxLength": 262144 }
                        },
                        "required": ["old", "new"],
                        "additionalProperties": false
                    }
                },
                "summary": { "type": "string", "maxLength": 400, "description": "One sentence: what the change does." }
            },
            "required": ["path", "edits"],
            "additionalProperties": false
        }),
        run: Arc::new(move |args| {
            let host = host.clone();
            Box::pin(async move {
                let Some(path) = args["path"].as_str().filter(|p| !p.is_empty() && p.len() <= 500) else {
                    return ToolOutput::failed("E_INVALID", "path is a string of 1 to 500 characters.");
                };
                let Some(list) = args["edits"].as_array().filter(|l| !l.is_empty() && l.len() <= 30) else {
                    return ToolOutput::failed("E_INVALID", "edits is a list of 1 to 30 edits.");
                };
                let mut edits = Vec::new();
                for e in list {
                    match (e["old"].as_str(), e["new"].as_str()) {
                        (Some(old), Some(new)) if old.len() <= 65_536 && new.len() <= 262_144 => {
                            edits.push(Edit { old: old.to_owned(), new: new.to_owned() });
                        }
                        _ => return ToolOutput::failed("E_INVALID", "Each edit has an \"old\" text (64 KB at most) and a \"new\" text (256 KB at most)."),
                    }
                }
                let summary = args["summary"].as_str().unwrap_or("").to_owned();
                let r = host.propose(ProposedChange::Edits { path: path.to_owned(), edits, summary }).await;
                if r.ok {
                    ToolOutput::ok(&json!({ "ok": true, "id": r.id, "path": path, "added": r.added, "removed": r.removed, "message": r.message }))
                } else {
                    ToolOutput::failed("E_FAILED", &r.message)
                }
            })
        }),
    }
}

/// What a panel session does with a call that waits for you.
struct Panel {
    host: Arc<dyn TurnHost>,
}

impl Permissions for Panel {
    fn can_use(&self, call: ToolCall) -> BoxFuture<Permission> {
        let host = self.host.clone();
        Box::pin(async move {
            let cancel = crate::util::Cancel::new();
            let deny = |m: String| Permission::Deny(m);
            if call.tool == "Bash" {
                let command = call.input["command"].as_str().unwrap_or("").to_owned();
                let description = call.input["description"].as_str().map(str::to_owned);
                return match host.command(command, description, cancel).await {
                    CommandAnswer::Allow { command, auto } => {
                        let mut input = object_of(&call.input).clone();
                        input.insert("command".to_owned(), Value::String(command));
                        Permission::Allow { input: Value::Object(input), auto }
                    }
                    CommandAnswer::Deny { message } => deny(message),
                };
            }
            if call.tool == "AskUserQuestion" {
                let Some(questions) = questions_of(&call.input["questions"]) else {
                    return deny("The questions are not valid.".to_owned());
                };
                return match host.ask(Ask::Question { questions }, cancel).await {
                    Answer::Allow { answers } => {
                        let mut input = object_of(&call.input).clone();
                        input.insert("answers".to_owned(), json!(answers.unwrap_or_default()));
                        Permission::Allow { input: Value::Object(input), auto: false }
                    }
                    Answer::Deny { message } => deny(message),
                };
            }
            // A skill or a tool of an MCP server that you turned on: each call asks.
            if let Some(ask) = tool_ask(&call.tool, &call.input) {
                return match host.ask(ask, cancel).await {
                    Answer::Allow { .. } => Permission::Allow { input: call.input, auto: false },
                    Answer::Deny { message } => deny(message),
                };
            }
            deny(format!("Moss does not let the assistant use the tool \"{}\".", call.tool))
        })
    }
}

/// One event of the driver as an event of the panel, or None for events that the panel does not show.
pub fn provider_event(e: AgentEvent) -> Option<ProviderEvent> {
    Some(match e {
        AgentEvent::Init { session_id, model, .. } => ProviderEvent::Start { session: Some(session_id), model },
        AgentEvent::Text(delta) => ProviderEvent::Text(delta),
        AgentEvent::Thinking(delta) => ProviderEvent::Thinking(delta),
        AgentEvent::Message(uuid) => ProviderEvent::Mark(uuid),
        AgentEvent::Tool { id, tool, target, allow, reason, auto } => ProviderEvent::Step {
            id,
            tool,
            target,
            // The service marks a running step done when the next step or the text comes.
            state: if allow { StepState::Running } else { StepState::Denied },
            reason,
            auto,
        },
        AgentEvent::Usage { input, output, cache_read, cache_write } => ProviderEvent::Usage(TurnUsage {
            input_tokens: input + cache_write,
            cached_tokens: cache_read,
            output_tokens: output,
            cost_usd: None,
        }),
        AgentEvent::Limit { status, resets_at, kind } => ProviderEvent::Limit { status, resets_at, used_percent: None, window: kind },
        AgentEvent::Filtered { .. } => return None,
    })
}

fn usage_of(u: &run::RunUsage) -> TurnUsage {
    TurnUsage {
        input_tokens: u.input + u.cache_write,
        cached_tokens: u.cache_read,
        output_tokens: u.output,
        cost_usd: if u.cost_usd > 0.0 { Some(u.cost_usd) } else { None },
    }
}

/// The result of the driver as the result of a turn.
pub fn turn_result(r: run::RunResult) -> TurnResult {
    let usage = usage_of(&r.usage);
    let by_model = r.by_model.iter().map(|(m, u)| (m.clone(), usage_of(u))).collect();
    if r.ok {
        return TurnResult { ok: true, text: r.text, session: r.session_id, usage, by_model, limited: None, error: None };
    }
    let message = r.error.unwrap_or_else(|| "Claude Code stopped.".to_owned());
    let code = if r.limited.is_some() {
        TurnErrorCode::Limit
    } else if message.contains("more tokens than its limit") {
        TurnErrorCode::Budget
    } else if message.contains("not installed") {
        TurnErrorCode::Missing
    } else {
        error_code(&message)
    };
    TurnResult {
        ok: false,
        text: r.text,
        session: r.session_id,
        usage,
        by_model,
        limited: r.limited.map(|resets_at| Limited { resets_at }),
        error: Some(crate::types::TurnError { code, message }),
    }
}

/// Copy the skills that are on into a plugin folder of the session, and pick the servers.
fn extras_for(programs: &Programs, req: &TurnRequest) -> std::io::Result<(Option<SkillsOn>, Map<String, Value>)> {
    if req.extras.skills.is_empty() && req.extras.mcp.is_empty() {
        return Ok((None, Map::new()));
    }
    let found = extras(programs, &req.profile, &req.repo_root);
    let skills: Vec<_> = found.skills.into_iter().filter(|s| req.extras.skills.contains(&s.name)).collect();
    let mut on = None;
    if !skills.is_empty() {
        use std::os::unix::fs::DirBuilderExt;
        let dir = &req.extras.dir;
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir.join(".claude-plugin"))?;
        std::fs::write(dir.join(".claude-plugin/plugin.json"), json!({ "name": SKILLS_PLUGIN, "version": "1.0.0" }).to_string())?;
        for s in &skills {
            copy_skill(s, &dir.join("skills"))?;
        }
        on = Some(SkillsOn { plugin_dir: dir.clone(), names: skills.iter().map(|s| s.name.clone()).collect() });
    }
    let servers: Map<String, Value> = found
        .mcp
        .into_iter()
        .filter(|m| req.extras.mcp.contains(&m.name))
        .map(|m| (m.name, Value::Object(m.config)))
        .collect();
    Ok((on, servers))
}

/// A turn of a panel session through Claude Code.
pub async fn turn(programs: &Programs, req: TurnRequest) -> TurnResult {
    let Some(claude) = programs.find(crate::types::ProviderId::Claude) else {
        return TurnResult::failed(TurnErrorCode::Missing, "Claude Code is not installed.", req.resume);
    };
    let (skills, mcp_servers) = match extras_for(programs, &req) {
        Ok(x) => x,
        Err(e) => return TurnResult::failed(TurnErrorCode::Failed, e.to_string(), req.resume),
    };
    let (builtin_tools, moss_tools) = panel_tools(req.mode, req.commands, skills.is_some());
    let server = if moss_tools.is_empty() {
        None
    } else {
        Some(Arc::new(McpServer {
            name: MOSS_SERVER.to_owned(),
            instructions: "Moss tools: suggest a change to one file. The user reviews each change.".to_owned(),
            tools: vec![suggest_tool(req.host.clone())],
        }))
    };
    let host = req.host.clone();
    let on_event = {
        let host = host.clone();
        Arc::new(move |e: AgentEvent| {
            if let Some(out) = provider_event(e) {
                host.event(out);
            }
        })
    };
    // The guard is the one of the session: it was made from the same tool lists.
    let guard = host.guard();
    let result = run::run(ClaudeRun {
        claude,
        home: programs.home.clone(),
        prompt: req.prompt,
        system_prompt: req.instructions,
        cwd: req.work_dir,
        repo_root: req.repo_root,
        model: req.model,
        resume: req.resume,
        fork_at: req.fork_at,
        max_turns: MAX_TURNS,
        max_tokens: req.max_tokens,
        server,
        builtin_tools,
        persist_session: req.persist,
        env: status::profile_env(&req.profile),
        effort: req.effort,
        permissions: Some(Arc::new(Panel { host })),
        skills,
        mcp_servers,
        guard,
        on_event,
        cancel: req.cancel,
        proc_slot: req.proc_slot,
    })
    .await;
    turn_result(result)
}

/// The command that signs in, for a terminal, with its environment. The program is an absolute path.
pub fn login_spec(programs: &Programs, profile: &ProfileEnv) -> Option<crate::programs::TaskCommand> {
    let path = programs.find(crate::types::ProviderId::Claude)?;
    let env = profile.home.iter().map(|h| ("CLAUDE_CONFIG_DIR".to_owned(), h.to_string_lossy().into_owned())).collect();
    Some((path, vec!["auth".to_owned(), "login".to_owned()], env))
}
