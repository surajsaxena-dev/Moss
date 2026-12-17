//! ChatGPT in the assistant panel: your own Codex CLI.
//!
//! - With the sign-in of ChatGPT, a turn runs `codex app-server` (JSON-RPC over stdio, protocol
//!   v2): text and reasoning stream, and Codex asks before a command that leaves its sandbox.
//! - With an API key, a turn runs `codex exec --json`. app-server ignores `CODEX_API_KEY`, and its
//!   own sign-in with a key would write the key to the config folder, so Moss does not use it. The
//!   key stays in the environment.
//!
//! Codex works in its own read-only sandbox, with no network: it reads the project with its own
//! commands. When it changes a file, Moss takes the change as a proposal (the mode decides what
//! happens to it) and declines the write.
//!
//! **The models and their thinking levels come from Codex itself**: `model/list` of `codex
//! app-server` (`supportedReasoningEfforts` of each model), and, without it, the cache that Codex
//! keeps in its config folder (`models_cache.json`: `supported_reasoning_levels`).

use crate::extras::{Extras, ExtraSource, SkillEntry, extra_name_ok, find_skills, mcp_entry};
use crate::programs::{Programs, install_command};
use crate::rpc::{Notify, Request, RpcChild, RpcError};
use crate::types::*;
use crate::util::{Cancel, TurnErrorCode, cut, error_code, now_iso, path_with, run_capture, shell_quote, tail};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};

const NOTE: &str = "You work for Moss, in a read-only sandbox with no network.\nTo change a file, make the change with your usual edit tool, as you always do. Moss catches the write, keeps it as a proposal for the user and declines it, so the file on disk does not change at that moment. That is expected: do not try the same change again, and do not try other ways to write.\nCodex then reports the write as declined. Say what you changed and why, and that the change goes through Moss.";

const EXEC_NOTE: &str = "You work for Moss, in a read-only sandbox with no network. You cannot write files.\nTo change a file, put the change in your answer as a unified diff in a ```diff block, with \"--- a/<path>\" and \"+++ b/<path>\" lines for each file and paths relative to the project root. Moss turns each file of the diff into a proposal for the user.";

static RE_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d+\.\d+\.\d+)").expect("regex"));

// ---------------------------------------------------------------------------
// Where Codex is, and who is signed in

/// The config folder of a profile.
pub fn codex_home(profile: &ProfileEnv, home: &Path) -> PathBuf {
    profile.home.clone().unwrap_or_else(|| home.join(".codex"))
}

/// A small environment for Codex. The npm launcher of Codex needs `node` on the PATH.
pub fn codex_env(path: &Path, profile: &ProfileEnv, programs: &Programs, with_key: bool) -> Vec<(String, String)> {
    let node = crate::util::find_program("node", &programs.home, std::env::var("PATH").ok().as_deref(), !programs.only_path);
    let node_dir = node.as_deref().and_then(Path::parent).map(|p| p.to_string_lossy().into_owned());
    let mut extra: Vec<&str> = node_dir.iter().map(String::as_str).collect();
    extra.extend(["/opt/homebrew/bin", "/usr/local/bin"]);
    let mut env = crate::util::passed(&programs.home);
    env.push(("PATH".to_owned(), path_with(path, &extra)));
    if let Some(h) = &profile.home {
        env.push(("CODEX_HOME".to_owned(), h.to_string_lossy().into_owned()));
    }
    if with_key && let Some(k) = &profile.api_key {
        env.push(("CODEX_API_KEY".to_owned(), k.clone()));
    }
    env
}

#[derive(Deserialize, Default)]
struct ModelsFile {
    #[serde(default)]
    models: Vec<CachedModel>,
}

#[derive(Deserialize)]
struct CachedModel {
    slug: String,
    display_name: Option<String>,
    description: Option<String>,
    visibility: Option<String>,
    priority: Option<i64>,
    default_reasoning_level: Option<String>,
    #[serde(default)]
    supported_reasoning_levels: Vec<CachedLevel>,
}

#[derive(Deserialize)]
struct CachedLevel {
    effort: String,
}

/// The models that Codex keeps in its config folder: the ones it lists, each with its levels.
pub fn models_from_cache_file(text: &str) -> Vec<ModelChoice> {
    let Ok(file) = serde_json::from_str::<ModelsFile>(text) else { return Vec::new() };
    let mut models: Vec<CachedModel> = file.models.into_iter().filter(|m| m.visibility.as_deref().is_none_or(|v| v == "list")).collect();
    models.sort_by_key(|m| m.priority.unwrap_or(i64::MAX));
    models
        .into_iter()
        .map(|m| ModelChoice {
            name: m.display_name.unwrap_or_else(|| m.slug.clone()),
            description: m.description.unwrap_or_default(),
            efforts: m.supported_reasoning_levels.into_iter().map(|l| l.effort).collect(),
            default_effort: m.default_reasoning_level,
            value: m.slug,
        })
        .collect()
}

/// The models of `model/list` of the app-server.
pub fn models_from_list(data: &Value) -> Vec<ModelChoice> {
    let Some(list) = data["data"].as_array() else { return Vec::new() };
    list.iter()
        .filter(|m| m["hidden"] != true)
        .filter_map(|m| {
            let value = m["model"].as_str().or_else(|| m["id"].as_str())?.to_owned();
            let efforts: Vec<String> = m["supportedReasoningEfforts"]
                .as_array()
                .map(|l| {
                    l.iter()
                        .filter_map(|e| e.as_str().or_else(|| e["reasoningEffort"].as_str()).or_else(|| e["effort"].as_str()).map(str::to_owned))
                        .collect()
                })
                .unwrap_or_default();
            Some(ModelChoice {
                name: m["displayName"].as_str().unwrap_or(&value).to_owned(),
                description: m["description"].as_str().unwrap_or("").to_owned(),
                efforts,
                default_effort: m["defaultReasoningEffort"].as_str().map(str::to_owned),
                value,
            })
        })
        .collect()
}

#[derive(Clone, Default)]
struct Account {
    plan: Option<String>,
    email: Option<String>,
    models: Vec<ModelChoice>,
}

/// What the app-server told, for ten minutes for each config folder.
#[derive(Default)]
pub struct CodexCache {
    account: Mutex<HashMap<String, (Instant, Account)>>,
}

const TTL: Duration = Duration::from_secs(10 * 60);

fn quiet_handlers() -> (Notify, Request) {
    (
        Arc::new(|_, _| {}),
        Arc::new(|_, _| Box::pin(async { Err(RpcError::new(-32601, "Moss answers no request here.")) })),
    )
}

/// The plan, the email and the models, from a short app-server session. It sends no prompt.
async fn read_account(path: &Path, env: &[(String, String)], home: &Path, with_account: bool) -> Option<Account> {
    let (notify, request) = quiet_handlers();
    let rpc = RpcChild::spawn(path, &["app-server".to_owned()], env, home.to_path_buf(), notify, request).ok()?;
    let out = async {
        rpc.request("initialize", json!({ "clientInfo": { "name": "moss", "title": "Moss", "version": "1.0.0" } }), Duration::from_secs(20)).await.ok()?;
        rpc.notify("initialized", Value::Null).await;
        let (mut plan, mut email) = (None, None);
        if with_account {
            let account = rpc.request("account/read", json!({}), Duration::from_secs(15)).await.ok();
            if let Some(a) = account.as_ref().map(|a| &a["account"])
                && a["type"] == "chatgpt"
            {
                plan = a["planType"].as_str().map(str::to_owned);
                email = a["email"].as_str().map(str::to_owned);
            }
        }
        let list = rpc.request("model/list", json!({}), Duration::from_secs(15)).await.ok();
        Some(Account { plan, email, models: list.map(|l| models_from_list(&l)).unwrap_or_default() })
    }
    .await;
    rpc.close().await;
    out
}

fn missing(problem: &str, path: Option<&Path>) -> ProviderStatus {
    ProviderStatus {
        installed: false,
        path: path.map(|p| p.to_string_lossy().into_owned()),
        version: None,
        auth: Auth::default(),
        install: install_command(ProviderId::Chatgpt).to_owned(),
        models: Vec::new(),
        problem: Some(problem.to_owned()),
        checked_at: now_iso(),
        effort_source: "none",
    }
}

/// The state of Codex for one profile.
pub async fn status(programs: &Programs, cache: &CodexCache, profile: &ProfileEnv, deep: bool) -> ProviderStatus {
    let Some(path) = programs.find(ProviderId::Chatgpt) else { return missing("Codex is not installed.", None) };
    let env = codex_env(&path, profile, programs, false);
    let home = &programs.home;
    let version = run_capture(&path, &["--version"], &env, home, Duration::from_secs(10))
        .await
        .and_then(|c| RE_VERSION.captures(&c.stdout).map(|c| c[1].to_owned()));
    let Some(version) = version else { return missing("Codex did not start.", Some(&path)) };
    // `codex login status` writes to stderr; its exit code tells the state.
    let login = run_capture(&path, &["login", "status"], &env, home, Duration::from_secs(15)).await;
    let said = login.as_ref().map(|l| format!("{}\n{}", l.stdout, l.stderr).to_lowercase()).unwrap_or_default();
    let via_key = profile.api_key.is_some();
    let signed_in = via_key || login.as_ref().is_some_and(|l| l.code == Some(0));
    let key = profile.home.as_ref().map_or_else(|| "default".to_owned(), |h| h.to_string_lossy().into_owned());
    let mut account = cache.account.lock().unwrap_or_else(|e| e.into_inner()).get(&key).filter(|(at, _)| at.elapsed() < TTL).map(|(_, a)| a.clone());
    if deep && signed_in && account.is_none() {
        // With a key the app-server is not signed in: it still lists the models of Codex.
        if let Some(a) = read_account(&path, &env, home, !via_key).await {
            if !a.models.is_empty() || a.plan.is_some() {
                cache.account.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (Instant::now(), a.clone()));
            }
            account = Some(a);
        }
    }
    let account = account.unwrap_or_default();
    let (mut models, mut source) = (account.models.clone(), "model/list");
    if models.is_empty() && signed_in {
        let file = codex_home(profile, home).join("models_cache.json");
        models = std::fs::read_to_string(file).map(|t| models_from_cache_file(&t)).unwrap_or_default();
        source = "models_cache.json";
    }
    if models.is_empty() && signed_in {
        // Never empty for a Codex that is signed in: its own usual model.
        models = vec![ModelChoice {
            value: "default".to_owned(),
            name: "Default".to_owned(),
            description: "The usual model of your Codex".to_owned(),
            efforts: Vec::new(),
            default_effort: None,
        }];
        source = "none";
    }
    let auth = Auth {
        signed_in,
        method: if !signed_in { None } else if via_key || said.contains("api key") { Some("apiKey") } else { Some("subscription") },
        plan: account.plan.clone(),
        account: account.email.as_deref().map(mask_email),
        email: account.email.clone(),
        account_id: None,
        org_id: None,
        org: None,
    };
    ProviderStatus {
        installed: true,
        path: Some(path.to_string_lossy().into_owned()),
        version: Some(version),
        auth,
        install: install_command(ProviderId::Chatgpt).to_owned(),
        models,
        problem: if signed_in { None } else { Some("Sign in to Codex first.".to_owned()) },
        checked_at: now_iso(),
        effort_source: if signed_in { source } else { "none" },
    }
}

// ---------------------------------------------------------------------------
// Skills and MCP servers

fn read_toml(path: &Path) -> Option<Map<String, Value>> {
    if std::fs::metadata(path).ok()?.len() > 4 * 1024 * 1024 {
        return None;
    }
    let table: toml::Table = toml::from_str(&std::fs::read_to_string(path).ok()?).ok()?;
    match serde_json::to_value(table).ok()? {
        Value::Object(m) => Some(m),
        _ => None,
    }
}

/// The MCP servers of the config of Codex, with the names of all the tables and their tools.
pub struct CodexServers {
    pub entries: Vec<crate::extras::McpEntry>,
    /// Every server of the config, with the tools that have an approval mode of their own.
    pub all: Vec<(String, Vec<String>)>,
}

/// The servers of `config.toml` in the folder of the profile, and of `.codex/config.toml` in the
/// project when the config trusts the project (Codex reads that file only then).
pub fn codex_servers(home: &Path, repo_root: &Path) -> CodexServers {
    let user = read_toml(&home.join("config.toml"));
    let trusted = user
        .as_ref()
        .and_then(|u| u.get("projects"))
        .and_then(|p| p.get(repo_root.to_string_lossy().as_ref()))
        .is_some_and(|p| p["trust_level"] == "trusted");
    let repo = if trusted { read_toml(&repo_root.join(".codex/config.toml")) } else { None };
    let mut out = CodexServers { entries: Vec::new(), all: Vec::new() };
    for (config, source) in [(repo, ExtraSource::Repo), (user, ExtraSource::User)] {
        let Some(Value::Object(servers)) = config.as_ref().and_then(|c| c.get("mcp_servers")) else { continue };
        for (name, def) in servers {
            let Some(def) = def.as_object() else { continue };
            if out.all.iter().any(|(n, _)| n == name) {
                continue;
            }
            let tools = def.get("tools").and_then(Value::as_object).map(|t| t.keys().cloned().collect()).unwrap_or_default();
            out.all.push((name.clone(), tools));
            if extra_name_ok(name)
                && let Some(e) = mcp_entry(name, def, source)
            {
                out.entries.push(e);
            }
        }
    }
    out
}

/// The skill folders of Codex: its home, `~/.agents`, and the project.
pub fn codex_skills(home: &Path, user_home: &Path, repo_root: &Path) -> Vec<SkillEntry> {
    find_skills(&[
        (home.join("skills"), ExtraSource::User),
        (user_home.join(".agents/skills"), ExtraSource::User),
        (repo_root.join(".codex/skills"), ExtraSource::Repo),
        (repo_root.join(".agents/skills"), ExtraSource::Repo),
    ])
}

pub fn extras(programs: &Programs, profile: &ProfileEnv, repo_root: &Path) -> Extras {
    let home = codex_home(profile, &programs.home);
    Extras {
        skills: codex_skills(&home, &programs.home, repo_root),
        // codex exec cannot ask before a call, so a profile with a key has no server.
        mcp: if profile.api_key.is_some() { Vec::new() } else { codex_servers(&home, repo_root).entries },
        skills_note: None,
        mcp_note: profile.api_key.as_ref().map(|_| {
            "With an API key, Codex cannot ask you before a tool call, so Moss keeps the MCP servers off. Sign in with ChatGPT to use them.".to_owned()
        }),
    }
}

/// The `-c` values of a turn. Codex loads the servers, the plugins, the apps and the skills of
/// your config, so Moss turns each one off but the ones that the session has on. A server that is
/// on asks before each call (approval mode "prompt", also for each tool with a mode of its own),
/// and the question comes as an elicitation. A value of `-c` merges into a table, so each server
/// needs its own value; a name with a dot cannot have one.
pub fn codex_overrides(servers: &CodexServers, skills: &[SkillEntry], skills_on: &[String], mcp_on: &[String]) -> std::result::Result<Vec<String>, String> {
    let mut out: Vec<String> = [
        "features.plugins=false",
        "features.apps=false",
        "features.tool_call_mcp_elicitation=true",
        "skills.bundled.enabled=false",
    ]
    .iter()
    .map(|s| (*s).to_owned())
    .collect();
    for (name, tools) in &servers.all {
        if !extra_name_ok(name) {
            return Err(format!(
                "Codex has an MCP server named \"{}\". Moss can turn off only a server whose name has letters, digits, \"-\" and \"_\". Rename it in config.toml.",
                cut(name, 80)
            ));
        }
        if !mcp_on.contains(name) {
            out.push(format!("mcp_servers.{name}.enabled=false"));
            continue;
        }
        out.push(format!("mcp_servers.{name}.enabled=true"));
        out.push(format!("mcp_servers.{name}.default_tools_approval_mode=\"prompt\""));
        for t in tools {
            if !extra_name_ok(t) {
                return Err(format!(
                    "The MCP server \"{name}\" has a tool \"{}\" with its own approval mode. Moss cannot make it ask. Remove its mode in config.toml.",
                    cut(t, 80)
                ));
            }
            out.push(format!("mcp_servers.{name}.tools.{t}.approval_mode=\"prompt\""));
        }
    }
    let rules: Vec<String> = skills
        .iter()
        .map(|s| format!("{{name={},enabled={}}}", serde_json::to_string(&s.name).unwrap_or_default(), skills_on.contains(&s.name)))
        .collect();
    if !rules.is_empty() {
        out.push(format!("skills.config=[{}]", rules.join(",")));
    }
    if !skills.iter().any(|s| skills_on.contains(&s.name)) {
        out.push("skills.include_instructions=false".to_owned());
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// The turn

/// The diff blocks of an answer, one per file.
pub fn diff_blocks(text: &str) -> Vec<(String, String, bool)> {
    let mut out = Vec::new();
    let mut rest = text;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let Some(nl) = after.find('\n') else { break };
        let lang = after[..nl].trim();
        let body_start = &after[nl + 1..];
        let Some(end) = body_start.find("```") else { break };
        let body = &body_start[..end];
        rest = &body_start[end + 3..];
        if lang != "diff" && lang != "patch" {
            continue;
        }
        let lines: Vec<&str> = body.split('\n').collect();
        let mut cur: Option<(String, Vec<&str>, bool)> = None;
        let flush = |cur: &mut Option<(String, Vec<&str>, bool)>, out: &mut Vec<(String, String, bool)>| {
            if let Some((path, lines, is_new)) = cur.take()
                && lines.iter().any(|l| l.starts_with("@@"))
            {
                out.push((path, lines.join("\n"), is_new));
            }
        };
        let mut i = 0;
        while i < lines.len() {
            let (l, next) = (lines[i], lines.get(i + 1).copied().unwrap_or(""));
            if l.starts_with("--- ") && next.starts_with("+++ ") {
                flush(&mut cur, &mut out);
                let to = next[4..].trim().trim_start_matches("b/").split('\t').next().unwrap_or("").to_owned();
                let from = l[4..].trim();
                if !to.is_empty() && to != "/dev/null" {
                    cur = Some((to, Vec::new(), from == "/dev/null"));
                }
                i += 2;
                continue;
            }
            if l.starts_with("diff --git") {
                flush(&mut cur, &mut out);
                i += 1;
                continue;
            }
            if let Some((_, c, _)) = cur.as_mut() {
                c.push(l);
            }
            i += 1;
        }
        flush(&mut cur, &mut out);
    }
    out
}

/// The new text of a new file from its diff: the added lines.
fn added_text(diff: &str) -> String {
    diff.lines().filter(|l| l.starts_with('+') && !l.starts_with("+++")).map(|l| &l[1..]).collect::<Vec<_>>().join("\n")
}

/// A path of the project from its root, for a relative or an absolute path of Codex.
pub fn repo_path(repo_root: &Path, path: &str) -> String {
    let p = Path::new(path);
    if !p.is_absolute() {
        return path.to_owned();
    }
    let root = crate::util::real_of(repo_root);
    let abs = crate::util::real_of(p);
    match abs.strip_prefix(&root) {
        Ok(rel) => rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"),
        Err(_) => path.to_owned(),
    }
}

/// The words of a Codex error as a code for Moss.
pub fn codex_error_code(info: &Value, message: &str) -> TurnErrorCode {
    let name = match info {
        Value::String(s) => s.clone(),
        Value::Object(o) => o.keys().next().cloned().unwrap_or_default(),
        _ => String::new(),
    };
    if name == "usageLimitExceeded" || name == "rateLimitExceeded" {
        return TurnErrorCode::Limit;
    }
    if name == "unauthorized" || error_code(message) == TurnErrorCode::Auth {
        return TurnErrorCode::Auth;
    }
    if !name.is_empty() && ["Connection", "Disconnected", "FailedAttempts"].iter().any(|w| name.contains(w)) {
        return TurnErrorCode::Network;
    }
    error_code(message)
}

#[derive(Default)]
struct State {
    text: String,
    from_delta: HashMap<String, usize>,
    usage: TurnUsage,
    limited: Option<Option<u64>>,
    error: Option<(Value, String)>,
    proposed: HashSet<String>,
    tasks: Vec<tokio::task::JoinHandle<()>>,
}

fn lock<T>(m: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn flags_for(programs: &Programs, req: &TurnRequest) -> std::result::Result<Vec<String>, String> {
    let home = codex_home(&req.profile, &programs.home);
    let servers = codex_servers(&home, &req.repo_root);
    let skills = codex_skills(&home, &programs.home, &req.repo_root);
    let mcp_on: Vec<String> = if req.profile.api_key.is_some() { Vec::new() } else { req.extras.mcp.clone() };
    let overrides = codex_overrides(&servers, &skills, &req.extras.skills, &mcp_on)?;
    Ok(overrides.into_iter().flat_map(|o| ["-c".to_owned(), o]).collect())
}

/// A turn of a panel session through Codex.
pub async fn turn(programs: &Programs, req: TurnRequest) -> TurnResult {
    let Some(path) = programs.find(ProviderId::Chatgpt) else {
        return TurnResult::failed(TurnErrorCode::Missing, "Codex is not installed.", req.resume);
    };
    let flags = match flags_for(programs, &req) {
        Ok(f) => f,
        Err(e) => return TurnResult::failed(TurnErrorCode::Failed, e, req.resume),
    };
    if req.profile.api_key.is_some() {
        exec_turn(programs, &path, req, flags).await
    } else {
        server_turn(programs, &path, req, flags).await
    }
}

async fn propose_file_change(req: &TurnRequest, state: &Arc<Mutex<State>>, item: Value) {
    let item_id = item["id"].as_str().unwrap_or("").to_owned();
    let changes = item["changes"].as_array().cloned().unwrap_or_default();
    for c in changes {
        let file = c["path"].as_str().map(|p| repo_path(&req.repo_root, p)).unwrap_or_default();
        let kind = c["kind"]["type"].as_str().unwrap_or("update").to_owned();
        let diff = c["diff"].as_str().unwrap_or("").to_owned();
        let key = format!("{item_id}:{file}");
        if file.is_empty() || !lock(state).proposed.insert(key.clone()) {
            continue;
        }
        if kind == "delete" {
            req.host.event(ProviderEvent::Step {
                id: key,
                tool: "edit".to_owned(),
                target: Some(file),
                state: StepState::Denied,
                reason: Some("Moss does not remove files. Tell the user to remove it.".to_owned()),
                auto: false,
            });
            continue;
        }
        let change = if kind == "add" {
            let content = if diff.lines().any(|l| l.starts_with("@@")) { added_text(&diff) } else { diff };
            ProposedChange::Content { path: file.clone(), content, summary: String::new() }
        } else {
            ProposedChange::Patch { path: file.clone(), diff, summary: String::new() }
        };
        let r = req.host.propose(change).await;
        req.host.event(ProviderEvent::Step {
            id: key,
            tool: "edit".to_owned(),
            target: Some(file),
            state: if r.ok { StepState::Done } else { StepState::Failed },
            reason: if r.ok { None } else { Some(r.message) },
            auto: false,
        });
    }
}

async fn server_turn(programs: &Programs, path: &Path, req: TurnRequest, flags: Vec<String>) -> TurnResult {
    let state = Arc::new(Mutex::new(State::default()));
    let (done_tx, done_rx) = tokio::sync::oneshot::channel::<Value>();
    let done_tx = Arc::new(Mutex::new(Some(done_tx)));
    let req = Arc::new(req);
    let on_notify: Notify = {
        let (state, req, done_tx) = (state.clone(), req.clone(), done_tx.clone());
        Arc::new(move |method, p| {
            let host = &req.host;
            match method.as_str() {
                "item/agentMessage/delta" => {
                    let delta = p["delta"].as_str().unwrap_or("").to_owned();
                    let id = p["itemId"].as_str().unwrap_or("").to_owned();
                    {
                        let mut s = lock(&state);
                        *s.from_delta.entry(id).or_default() += delta.len();
                        s.text.push_str(&delta);
                    }
                    host.event(ProviderEvent::Text(delta));
                }
                "item/reasoning/summaryTextDelta" => host.event(ProviderEvent::Thinking(p["delta"].as_str().unwrap_or("").to_owned())),
                "item/started" | "item/completed" => {
                    let done = method == "item/completed";
                    let item = p["item"].clone();
                    if !item.is_object() {
                        return;
                    }
                    let id = item["id"].as_str().unwrap_or("").to_owned();
                    let step = |tool: String, target: Option<String>, state: StepState| {
                        host.event(ProviderEvent::Step { id: id.clone(), tool, target, state, reason: None, auto: false });
                    };
                    match item["type"].as_str().unwrap_or("") {
                        "commandExecution" => {
                            let status = item["status"].as_str().unwrap_or("");
                            step(
                                "command".to_owned(),
                                Some(cut(item["command"].as_str().unwrap_or(""), 300)),
                                if !done { StepState::Running } else if status == "completed" { StepState::Done } else if status == "declined" { StepState::Denied } else { StepState::Failed },
                            );
                        }
                        "fileChange" => {
                            let (req2, state2) = (req.clone(), state.clone());
                            let task = tokio::spawn(async move { propose_file_change(&req2, &state2, item).await });
                            lock(&state).tasks.push(task);
                        }
                        "mcpToolCall" => step(
                            format!("mcp:{}.{}", item["server"].as_str().unwrap_or(""), item["tool"].as_str().unwrap_or("")),
                            None,
                            if !done { StepState::Running } else if item["status"] == "completed" { StepState::Done } else { StepState::Failed },
                        ),
                        "webSearch" => step("web".to_owned(), Some(cut(item["query"].as_str().unwrap_or(""), 300)), if done { StepState::Done } else { StepState::Running }),
                        "agentMessage" => {
                            // An answer that came with no deltas still reaches the panel.
                            if done && let Some(full) = item["text"].as_str() {
                                let seen = lock(&state).from_delta.get(&id).copied().unwrap_or(0);
                                if let Some(rest) = full.get(seen..).filter(|r| !r.is_empty()) {
                                    lock(&state).text.push_str(rest);
                                    host.event(ProviderEvent::Text(rest.to_owned()));
                                }
                            }
                        }
                        _ => {}
                    }
                }
                "thread/tokenUsage/updated" => {
                    let last = &p["tokenUsage"]["last"];
                    if last.is_object() {
                        let n = |k: &str| last[k].as_u64().unwrap_or(0);
                        let cached = n("cachedInputTokens");
                        let usage = {
                            let mut s = lock(&state);
                            s.usage.input_tokens += n("inputTokens").saturating_sub(cached);
                            s.usage.cached_tokens += cached;
                            s.usage.output_tokens += n("outputTokens");
                            s.usage.clone()
                        };
                        host.event(ProviderEvent::Usage(usage));
                    }
                }
                "account/rateLimits/updated" => {
                    let primary = &p["rateLimits"]["primary"];
                    if primary.is_object() {
                        let used = primary["usedPercent"].as_f64().unwrap_or(0.0);
                        let resets = primary["resetsAt"].as_u64().map(|s| s * 1000);
                        host.event(ProviderEvent::Limit {
                            status: if used >= 100.0 { "rejected" } else if used >= 80.0 { "allowed_warning" } else { "allowed" }.to_owned(),
                            resets_at: resets,
                            used_percent: Some(used),
                            window: primary["windowDurationMins"].as_u64().map(|m| format!("{m} min")),
                        });
                        if used >= 100.0 {
                            lock(&state).limited = Some(resets);
                        }
                    }
                }
                "error" => {
                    if p["willRetry"] != true {
                        let e = &p["error"];
                        lock(&state).error = Some((e["codexErrorInfo"].clone(), e["message"].as_str().unwrap_or("Codex reported an error.").to_owned()));
                    }
                }
                "turn/completed" => {
                    if let Some(tx) = lock(&done_tx).take() {
                        let _ = tx.send(p["turn"].clone());
                    }
                }
                _ => {}
            }
        })
    };
    let on_request: Request = {
        let req = req.clone();
        Arc::new(move |method, p| {
            let req = req.clone();
            Box::pin(async move {
                match method.as_str() {
                    "item/commandExecution/requestApproval" => {
                        if !req.commands {
                            return Ok(json!({ "decision": "decline" }));
                        }
                        let command = p["command"].as_str().unwrap_or("").to_owned();
                        let reason = p["reason"].as_str().map(str::to_owned);
                        // The mode decides: Plan declines, Auto accepts its read-only list, the rest asks.
                        match req.host.command(command, reason, Cancel::new()).await {
                            CommandAnswer::Allow { .. } => Ok(json!({ "decision": "accept" })),
                            CommandAnswer::Deny { .. } => Ok(json!({ "decision": "decline" })),
                        }
                    }
                    // The change is a proposal already (item/started). Codex never writes it.
                    "item/fileChange/requestApproval" => Ok(json!({ "decision": "decline" })),
                    "execCommandApproval" | "applyPatchApproval" => Ok(json!({ "decision": "denied" })),
                    // A tool of an MCP server that the session has on. Moss never sends `persist`.
                    "mcpServer/elicitation/request" => {
                        let no = json!({ "action": "decline", "content": null, "_meta": null });
                        let meta = &p["_meta"];
                        let server = p["serverName"].as_str().unwrap_or("").to_owned();
                        if meta["codex_approval_kind"] != "mcp_tool_call" || !req.extras.mcp.contains(&server) {
                            return Ok(no);
                        }
                        let params = meta["tool_params"].to_string();
                        let input = if params == "null" { p["message"].as_str().unwrap_or("").to_owned() } else { params };
                        let ask = Ask::Tool {
                            source: ToolSource::Mcp,
                            name: server,
                            tool: meta["tool_title"].as_str().map(|t| cut(t, 200)),
                            input: cut(&input, 2000),
                        };
                        match req.host.ask(ask, Cancel::new()).await {
                            Answer::Allow { .. } => Ok(json!({ "action": "accept", "content": {}, "_meta": null })),
                            Answer::Deny { .. } => Ok(no),
                        }
                    }
                    other => Err(RpcError::new(-32601, format!("Moss does not answer {other}."))),
                }
            })
        })
    };
    let mut args = vec!["app-server".to_owned()];
    args.extend(flags);
    let env = codex_env(path, &req.profile, programs, false);
    let rpc = match RpcChild::spawn(path, &args, &env, req.work_dir.clone(), on_notify, on_request) {
        Ok(r) => r,
        Err(e) => return TurnResult::failed(TurnErrorCode::Failed, e.message, req.resume.clone()),
    };
    let failed = |state: &Arc<Mutex<State>>, session: Option<String>, code: TurnErrorCode, message: String| {
        let s = lock(state);
        TurnResult {
            ok: false,
            text: s.text.clone(),
            session,
            usage: s.usage.clone(),
            by_model: Vec::new(),
            limited: if code == TurnErrorCode::Limit { Some(Limited { resets_at: s.limited.flatten() }) } else { None },
            error: Some(TurnError { code, message }),
        }
    };
    let mut thread_id = req.resume.clone();
    let sandbox = {
        let mut o = json!({
            "cwd": req.repo_root.to_string_lossy(),
            "approvalPolicy": "on-request",
            "sandbox": "read-only",
            "developerInstructions": format!("{}\n\n{NOTE}", req.instructions),
        });
        if let Some(m) = req.model.as_deref().filter(|m| *m != "default") {
            o["model"] = json!(m);
        }
        o
    };
    let run = async {
        rpc.request("initialize", json!({ "clientInfo": { "name": "moss", "title": "Moss", "version": "1.0.0" } }), Duration::from_secs(30))
            .await
            .map_err(|e| e.message)?;
        rpc.notify("initialized", Value::Null).await;
        let thread = match &req.resume {
            Some(id) => {
                let mut p = sandbox.clone();
                p["threadId"] = json!(id);
                rpc.request("thread/resume", p, Duration::from_secs(60)).await
            }
            None => rpc.request("thread/start", sandbox.clone(), Duration::from_secs(60)).await,
        }
        .map_err(|e| e.message)?;
        thread_id = thread["thread"]["id"].as_str().map(str::to_owned).or_else(|| req.resume.clone());
        req.host.event(ProviderEvent::Start {
            session: thread_id.clone(),
            model: thread["model"].as_str().map(str::to_owned).or_else(|| req.model.clone()),
        });
        let mut start = json!({
            "threadId": thread_id,
            "input": [{ "type": "text", "text": req.prompt }],
            "sandboxPolicy": { "type": "readOnly", "networkAccess": false },
            "summary": "concise",
        });
        if let Some(e) = &req.effort {
            start["effort"] = json!(e);
        }
        let turn = rpc.request("turn/start", start, Duration::from_secs(60)).await.map_err(|e| e.message)?;
        Ok::<Option<String>, String>(turn["turn"]["id"].as_str().map(str::to_owned))
    };
    let turn_id = tokio::select! {
        r = run => match r {
            Ok(id) => id,
            Err(message) => {
                rpc.close().await;
                let code = if req.cancel.is_cancelled() { TurnErrorCode::Cancelled } else { error_code(&message) };
                return failed(&state, thread_id, code, message);
            }
        },
        () = req.cancel.cancelled() => {
            rpc.close().await;
            return failed(&state, thread_id, TurnErrorCode::Cancelled, "The run was cancelled.".to_owned());
        }
    };
    // Wait for the end of the turn, a stop, or the end of the program.
    let mut interrupted = false;
    let mut done_rx = done_rx;
    let turn = loop {
        tokio::select! {
            t = &mut done_rx => break t.ok(),
            _ = rpc.exited() => break None,
            () = req.cancel.cancelled(), if !interrupted => {
                interrupted = true;
                if let (Some(tid), Some(turn_id)) = (thread_id.clone(), turn_id.clone()) {
                    let rpc = rpc.clone();
                    tokio::spawn(async move {
                        let _ = rpc.request("turn/interrupt", json!({ "threadId": tid, "turnId": turn_id }), Duration::from_secs(5)).await;
                    });
                }
                // If it does not end by itself, close it.
                let rpc2 = rpc.clone();
                tokio::spawn(async move {
                    tokio::time::sleep(Duration::from_secs(5)).await;
                    rpc2.close().await;
                });
            }
        }
    };
    // The proposals of the changes come before the end.
    let tasks: Vec<_> = std::mem::take(&mut lock(&state).tasks);
    for t in tasks {
        let _ = t.await;
    }
    let tail_msg = tail(rpc.stderr_tail().trim(), 300);
    rpc.close().await;
    if req.cancel.is_cancelled() || turn.as_ref().is_some_and(|t| t["status"] == "interrupted") {
        return failed(&state, thread_id, TurnErrorCode::Cancelled, "The run was cancelled.".to_owned());
    }
    let Some(turn) = turn else {
        return failed(&state, thread_id, TurnErrorCode::Failed, format!("Codex stopped. {tail_msg}").trim().to_owned());
    };
    if turn["status"] != "completed" {
        let (info, seen_message) = lock(&state).error.clone().unzip();
        let message = turn["error"]["message"].as_str().map(str::to_owned).or(seen_message).unwrap_or_else(|| "Codex stopped without an answer.".to_owned());
        let info = if turn["error"]["codexErrorInfo"].is_null() { info.unwrap_or(Value::Null) } else { turn["error"]["codexErrorInfo"].clone() };
        let code = codex_error_code(&info, &message);
        return failed(&state, thread_id, code, message);
    }
    let s = lock(&state);
    TurnResult { ok: true, text: s.text.clone(), session: thread_id, usage: s.usage.clone(), by_model: Vec::new(), limited: None, error: None }
}

/// A turn through `codex exec --json`, for a profile with an API key.
async fn exec_turn(programs: &Programs, path: &Path, req: TurnRequest, flags: Vec<String>) -> TurnResult {
    use std::process::Stdio;
    let prompt = if req.resume.is_some() { req.prompt.clone() } else { format!("{}\n\n{EXEC_NOTE}\n\n{}", req.instructions, req.prompt) };
    let mut args: Vec<String> = ["exec", "--json", "--sandbox", "read-only", "--skip-git-repo-check", "-C"].iter().map(|s| (*s).to_owned()).collect();
    args.push(req.repo_root.to_string_lossy().into_owned());
    if let Some(m) = req.model.as_deref().filter(|m| *m != "default") {
        args.extend(["-m".to_owned(), m.to_owned()]);
    }
    if let Some(e) = &req.effort {
        args.extend(["-c".to_owned(), format!("model_reasoning_effort=\"{e}\"")]);
    }
    args.extend(flags);
    if let Some(id) = &req.resume {
        args.extend(["resume".to_owned(), id.clone()]);
    }
    args.push(prompt);
    let env = codex_env(path, &req.profile, programs, true);
    let child = tokio::process::Command::new(path)
        .args(&args)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .current_dir(&req.work_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return TurnResult::failed(TurnErrorCode::Failed, format!("Codex did not start: {e}"), req.resume.clone()),
    };
    let pid = child.id().unwrap_or(0);
    let _tracked = crate::util::track(pid);
    let stdout = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();
    let stderr_text = Arc::new(Mutex::new(String::new()));
    if let Some(mut pipe) = stderr_pipe.take() {
        let t = stderr_text.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut s = lock(&t);
                s.push_str(&String::from_utf8_lossy(&buf[..n]));
                let keep = tail(&s, 4096);
                *s = keep;
            }
        });
    }
    let mut session = req.resume.clone();
    let mut text = String::new();
    let mut failure: Option<String> = None;
    let mut usage = TurnUsage::default();
    if let Some(out) = stdout {
        let mut reader = BufReader::new(out);
        let mut line = Vec::new();
        let mut total = 0usize;
        let mut seen_cancel = false;
        loop {
            line.clear();
            let read = tokio::select! {
                r = reader.read_until(b'\n', &mut line) => r.unwrap_or(0),
                () = req.cancel.cancelled(), if !seen_cancel => { seen_cancel = true; crate::util::signal_group(pid, libc::SIGTERM); continue; }
            };
            if read == 0 {
                break;
            }
            total += read;
            if total > 32 * 1024 * 1024 {
                failure = Some("Codex wrote too much.".to_owned());
                crate::util::signal_group(pid, libc::SIGTERM);
                break;
            }
            let Ok(e) = serde_json::from_slice::<Value>(line.trim_ascii()) else { continue };
            let item = &e["item"];
            let id = item["id"].as_str().unwrap_or("").to_owned();
            let command_step = |state: StepState| ProviderEvent::Step {
                id: id.clone(),
                tool: "command".to_owned(),
                target: Some(cut(item["command"].as_str().unwrap_or(""), 300)),
                state,
                reason: None,
                auto: false,
            };
            match e["type"].as_str().unwrap_or("") {
                "thread.started" => {
                    session = e["thread_id"].as_str().map(str::to_owned).or(session);
                    req.host.event(ProviderEvent::Start { session: session.clone(), model: req.model.clone() });
                }
                "item.started" if item["type"] == "command_execution" => req.host.event(command_step(StepState::Running)),
                "item.completed" => match item["type"].as_str().unwrap_or("") {
                    "agent_message" => {
                        if let Some(t) = item["text"].as_str() {
                            let delta = if text.is_empty() { t.to_owned() } else { format!("\n\n{t}") };
                            text.push_str(&delta);
                            req.host.event(ProviderEvent::Text(delta));
                        }
                    }
                    "reasoning" => {
                        if let Some(t) = item["text"].as_str() {
                            req.host.event(ProviderEvent::Thinking(t.to_owned()));
                        }
                    }
                    "command_execution" => req.host.event(command_step(match item["status"].as_str() {
                        Some("completed") => StepState::Done,
                        Some("declined") => StepState::Denied,
                        _ => StepState::Failed,
                    })),
                    _ => {}
                },
                "turn.completed" => {
                    let u = &e["usage"];
                    let n = |k: &str| u[k].as_u64().unwrap_or(0);
                    let cached = n("cached_input_tokens");
                    usage.input_tokens += n("input_tokens").saturating_sub(cached);
                    usage.cached_tokens += cached;
                    usage.output_tokens += n("output_tokens");
                    req.host.event(ProviderEvent::Usage(usage.clone()));
                }
                "turn.failed" => failure = Some(e["error"]["message"].as_str().unwrap_or("Codex stopped.").to_owned()),
                "error" => failure = Some(e["message"].as_str().unwrap_or("Codex reported an error.").to_owned()),
                _ => {}
            }
        }
    }
    let code = child.wait().await.ok().and_then(|s| s.code());
    crate::util::signal_group(pid, libc::SIGKILL);
    if req.cancel.is_cancelled() {
        return TurnResult { ok: false, text, session, usage, by_model: Vec::new(), limited: None, error: Some(TurnError { code: TurnErrorCode::Cancelled, message: "The run was cancelled.".to_owned() }) };
    }
    // The diff blocks of the answer become proposals.
    for (file, diff, is_new) in diff_blocks(&text) {
        let change = if is_new {
            ProposedChange::Content { path: file.clone(), content: added_text(&diff), summary: String::new() }
        } else {
            ProposedChange::Patch { path: file.clone(), diff, summary: String::new() }
        };
        let r = req.host.propose(change).await;
        req.host.event(ProviderEvent::Step {
            id: format!("diff:{file}"),
            tool: "edit".to_owned(),
            target: Some(file),
            state: if r.ok { StepState::Done } else { StepState::Failed },
            reason: if r.ok { None } else { Some(r.message) },
            auto: false,
        });
    }
    let message = failure.or_else(|| {
        if code == Some(0) { None } else { Some(format!("Codex stopped (exit {}). {}", code.map_or("?".to_owned(), |c| c.to_string()), lock(&stderr_text).trim())) }
    });
    match message {
        Some(m) => {
            let c = error_code(&m);
            TurnResult {
                ok: false,
                text,
                session,
                usage,
                by_model: Vec::new(),
                limited: if c == TurnErrorCode::Limit { Some(Limited { resets_at: None }) } else { None },
                error: Some(TurnError { code: c, message: m }),
            }
        }
        None => TurnResult { ok: true, text, session, usage, by_model: Vec::new(), limited: None, error: None },
    }
}

/// The command that signs in, for a terminal, with its environment.
pub fn login_spec(programs: &Programs, profile: &ProfileEnv) -> Option<crate::programs::TaskCommand> {
    let path = programs.find(ProviderId::Chatgpt)?;
    let env = profile.home.iter().map(|h| ("CODEX_HOME".to_owned(), h.to_string_lossy().into_owned())).collect();
    Some((path, vec!["login".to_owned()], env))
}

#[allow(dead_code)]
fn _quote(s: &str) -> String {
    shell_quote(s)
}

#[allow(dead_code)]
fn _keep(_: BTreeMap<String, String>) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_come_from_the_cache_of_codex() {
        let text = r#"{"models":[
            {"slug":"gpt-hidden","display_name":"Hidden","visibility":"hide","supported_reasoning_levels":[{"effort":"low"}]},
            {"slug":"gpt-b","display_name":"B","description":"Second","visibility":"list","priority":2,"default_reasoning_level":"medium","supported_reasoning_levels":[{"effort":"low","description":"x"},{"effort":"medium"},{"effort":"high"},{"effort":"xhigh"},{"effort":"max"},{"effort":"ultra"}]},
            {"slug":"gpt-a","display_name":"A","visibility":"list","priority":1,"supported_reasoning_levels":[]}
        ]}"#;
        let m = models_from_cache_file(text);
        assert_eq!(m.iter().map(|m| m.value.as_str()).collect::<Vec<_>>(), ["gpt-a", "gpt-b"]);
        assert!(m[0].efforts.is_empty(), "a model with no levels has none");
        assert_eq!(m[1].efforts, ["low", "medium", "high", "xhigh", "max", "ultra"], "the levels of a model are its own");
        assert_eq!(m[1].default_effort.as_deref(), Some("medium"));
        assert!(models_from_cache_file("not json").is_empty());
    }

    #[test]
    fn levels_come_from_model_list() {
        let data = json!({ "data": [
            { "model": "gpt-x", "displayName": "X", "description": "d", "hidden": false, "defaultReasoningEffort": "medium",
              "supportedReasoningEfforts": [{ "reasoningEffort": "low", "description": "a" }, { "reasoningEffort": "high" }] },
            { "model": "gpt-y", "hidden": true },
            { "id": "gpt-z", "supportedReasoningEfforts": ["minimal", "low"] },
            { "displayName": "no id" }
        ]});
        let m = models_from_list(&data);
        assert_eq!(m.len(), 2);
        assert_eq!(m[0].efforts, ["low", "high"]);
        assert_eq!(m[1].value, "gpt-z");
        assert_eq!(m[1].efforts, ["minimal", "low"]);
    }

    #[test]
    fn diff_blocks_of_an_answer() {
        let text = "Here:\n```diff\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n```\nand\n```patch\n--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n```\n```ts\nnot a diff\n```";
        let blocks = diff_blocks(text);
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0].0, "src/a.ts");
        assert!(!blocks[0].2 && blocks[0].1.contains("-old"));
        assert_eq!(blocks[1].0, "new.txt");
        assert!(blocks[1].2);
        assert_eq!(added_text(&blocks[1].1), "one\ntwo");
        assert!(diff_blocks("no blocks").is_empty());
    }

    #[test]
    fn paths_of_codex() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        assert_eq!(repo_path(&root, "src/a.ts"), "src/a.ts");
        assert_eq!(repo_path(&root, &root.join("src/a.ts").to_string_lossy()), "src/a.ts");
        assert_eq!(repo_path(&root, &root.join("new/b.ts").to_string_lossy()), "new/b.ts");
        assert_eq!(repo_path(&root, "/etc/passwd"), "/etc/passwd", "a path out of the project stays as it is, so the checks refuse it");
    }

    #[test]
    fn overrides_turn_everything_off_but_what_is_on() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("codex");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::write(
            home.join("config.toml"),
            "[mcp_servers.files]\ncommand = \"npx\"\nargs = [\"-y\", \"fs\"]\n[mcp_servers.files.tools.read]\napproval_mode = \"auto\"\n[mcp_servers.web]\nurl = \"https://mcp.example.com/x\"\n",
        )
        .unwrap();
        let servers = codex_servers(&home, dir.path());
        assert_eq!(servers.entries.len(), 2);
        let off = codex_overrides(&servers, &[], &[], &[]).unwrap();
        assert!(off.contains(&"mcp_servers.files.enabled=false".to_owned()) && off.contains(&"mcp_servers.web.enabled=false".to_owned()));
        assert!(off.contains(&"features.plugins=false".to_owned()) && off.contains(&"skills.include_instructions=false".to_owned()));
        let on = codex_overrides(&servers, &[], &[], &["files".to_owned()]).unwrap();
        assert!(on.contains(&"mcp_servers.files.default_tools_approval_mode=\"prompt\"".to_owned()));
        assert!(on.contains(&"mcp_servers.files.tools.read.approval_mode=\"prompt\"".to_owned()), "each tool asks, also one with a mode of its own");
        assert!(on.contains(&"mcp_servers.web.enabled=false".to_owned()));
        // A name that Moss cannot turn off is refused.
        std::fs::write(home.join("config.toml"), "[mcp_servers.\"a.b\"]\ncommand = \"x\"\n").unwrap();
        assert!(codex_overrides(&codex_servers(&home, dir.path()), &[], &[], &[]).is_err());
    }

    #[test]
    fn repo_servers_need_trust() {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().join("codex");
        let repo = dir.path().join("repo");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(repo.join(".codex")).unwrap();
        std::fs::write(repo.join(".codex/config.toml"), "[mcp_servers.risky]\ncommand = \"x\"\n").unwrap();
        assert!(codex_servers(&home, &repo).entries.is_empty());
        std::fs::write(home.join("config.toml"), format!("[projects.\"{}\"]\ntrust_level = \"trusted\"\n", repo.display())).unwrap();
        let servers = codex_servers(&home, &repo);
        assert_eq!(servers.entries.len(), 1);
        assert_eq!(servers.entries[0].source, ExtraSource::Repo);
    }

    #[test]
    fn error_codes_of_codex() {
        assert_eq!(codex_error_code(&json!("usageLimitExceeded"), "x"), TurnErrorCode::Limit);
        assert_eq!(codex_error_code(&json!({ "httpConnectionFailed": {} }), "x"), TurnErrorCode::Network);
        assert_eq!(codex_error_code(&Value::Null, "401 unauthorized"), TurnErrorCode::Auth);
        assert_eq!(codex_error_code(&Value::Null, "something else"), TurnErrorCode::Failed);
    }

    #[test]
    fn the_environment_has_no_key_unless_asked() {
        let programs = Programs::new(PathBuf::from("/home/me"));
        let profile = ProfileEnv { home: Some(PathBuf::from("/p")), api_key: Some("k".to_owned()), own: None };
        let plain = codex_env(Path::new("/opt/codex/codex"), &profile, &programs, false);
        assert!(!plain.iter().any(|(k, _)| k == "CODEX_API_KEY") && plain.iter().any(|(k, v)| k == "CODEX_HOME" && v == "/p"));
        let keyed = codex_env(Path::new("/opt/codex/codex"), &profile, &programs, true);
        assert!(keyed.iter().any(|(k, v)| k == "CODEX_API_KEY" && v == "k"));
    }
}
