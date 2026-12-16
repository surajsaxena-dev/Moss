//! Antigravity in the assistant panel: your own Antigravity CLI (`agy`) in its headless mode
//! (`--print`, NDJSON in and out, "stream-json").
//!
//! - Headless mode cannot ask you, so Moss answers each tool call itself: the CLI runs a hook
//!   before each call (`PreToolUse`), and the hook asks Moss over a Unix socket of this turn. The
//!   hook lives in the folder of the session, where the CLI starts; the project comes in with
//!   `--add-dir`. So Moss never changes `~/.gemini`, and a hook that fails stops the call. A tool
//!   step that the hook never saw stops the turn.
//! - The hook is a small shell script (no Node.js): it passes the call to `nc -U` and prints the
//!   answer. Any failure prints a refusal.
//! - A read of the project or of the stage goes on after the checks of Moss (no secret file, an
//!   absolute path in each argument that names one). A search of the contents is refused, because
//!   Moss cannot take a secret line out of its answer.
//! - A write becomes a proposal (the mode decides what happens to it); the CLI never writes it.
//! - A command is decided by the mode and by you, and needs the consent "shell". The CLI refuses
//!   every command in headless mode, also one that the hook allows, so Moss runs an allowed
//!   command itself, at the root of the project with a time limit, and gives its output back to the
//!   model as the answer of the hook. The web, the browser, sub-agents, MCP servers and every
//!   other tool are refused.
//! - The CLI runs the hooks, servers and plugins of a folder of settings in the project or above it
//!   (`.agents`, `.agent`, `_agents`, `_agent`), so Moss does not start the CLI in such a project.
//!
//! **The models** come from `agy models`; **the thinking levels** from the `--effort` line of
//! `agy --help`, the same levels for each model (the CLI names no level for one model alone).

use crate::extras::Extras;
use crate::programs::{Programs, install_command};
use crate::types::*;
use crate::util::{Cancel, TurnErrorCode, cut, error_code, now_iso, path_with, run_capture, shell_quote};
use regex::Regex;
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

const NOTE: &str = "Moss keeps each change to a file as a proposal, and the user decides what happens to it. After you write a file, the file on disk can still show the old text: do not write it again.\nFind files with find_by_name and read them with view_file. Moss does not allow grep_search, the web, the browser or sub-agents here.\nWhen the user allows a command, Moss runs it for you: its exit code and output come back as the message of the tool, and that is the real output. Do not run it again.";

const COMMAND_TIMEOUT: Duration = Duration::from_secs(120);
const COMMAND_OUTPUT: usize = 16 * 1024;
const MAX_COMMAND: usize = 4000;
/// The time that the hook waits for an answer of Moss, in seconds: longer than a question to the user.
const HOOK_TIMEOUT_S: u32 = 960;

/// The folders of settings that the CLI reads in a workspace and in the folders above it.
pub const AGENT_DIRS: &[&str] = &[".agents", ".agent", "_agents", "_agent"];

static RE_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d+\.\d+\.\d+)").expect("regex"));
static RE_EFFORT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"--effort[^\n]*\(([a-z|, ]+)\)").expect("regex"));
static RE_SCHEME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*:").expect("regex"));

/// The home folder of the CLI for a profile: a folder of Moss, or your home folder.
pub fn agy_home(profile: &ProfileEnv, programs: &Programs) -> PathBuf {
    profile.home.clone().unwrap_or_else(|| programs.home.clone())
}

/// A small environment for the CLI. A profile of Moss has its own home, so its own sign-in.
pub fn agy_env(path: &Path, profile: &ProfileEnv, programs: &Programs) -> Vec<(String, String)> {
    let mut env = crate::util::passed(&agy_home(profile, programs));
    env.push(("PATH".to_owned(), path_with(path, &[])));
    env
}

/// The Google account of a home, or None when no one signed in there. Only the `active` email is read.
pub fn agy_account(home: &Path) -> Option<String> {
    let text = std::fs::read_to_string(home.join(".gemini/google_accounts.json")).ok()?;
    let v: Value = serde_json::from_str(&text).ok()?;
    let active = v["active"].as_str()?;
    if active.contains('@') && active.len() <= 200 && !active.chars().any(char::is_control) { Some(active.to_owned()) } else { None }
}

/// A folder of settings of the CLI in the project, or in a folder above it up to the top of its git
/// checkout: the CLI would run the hooks, servers and plugins that it names. A link counts too.
pub fn repo_settings(repo_root: &Path) -> Option<String> {
    let root = repo_root.to_path_buf();
    let mut chain = vec![root.clone()];
    let mut dir = root.clone();
    while !dir.join(".git").exists() {
        let Some(up) = dir.parent().map(Path::to_path_buf) else {
            // No checkout around the project: only the project counts.
            chain.truncate(1);
            break;
        };
        dir = up;
        chain.push(dir.clone());
    }
    for d in chain {
        for name in AGENT_DIRS {
            if std::fs::symlink_metadata(d.join(name)).is_ok() {
                return Some(if d == root { (*name).to_owned() } else { d.join(name).to_string_lossy().into_owned() });
            }
        }
    }
    None
}

/// The models of `agy models`: one "slug<TAB>name" on each line.
pub fn parse_models(out: &str, levels: &[String]) -> Vec<ModelChoice> {
    out.lines()
        .filter_map(|line| {
            let (value, name) = line.split_once('\t')?;
            if value.is_empty() || name.trim().is_empty() || value.contains(char::is_whitespace) {
                return None;
            }
            Some(ModelChoice { value: value.to_owned(), name: name.trim().to_owned(), description: String::new(), efforts: levels.to_vec(), default_effort: None })
        })
        .collect()
}

/// The levels that `--effort` names in the help of the CLI.
pub fn parse_levels(help: &str) -> Vec<String> {
    RE_EFFORT
        .captures(help)
        .map(|c| c[1].split(['|', ',']).map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default()
}

type ModelCache = Mutex<HashMap<String, (Instant, Vec<ModelChoice>)>>;
static MODELS: LazyLock<ModelCache> = LazyLock::new(Default::default);
static LEVELS: LazyLock<Mutex<HashMap<PathBuf, Vec<String>>>> = LazyLock::new(Default::default);

async fn levels_of(path: &Path, env: &[(String, String)], home: &Path) -> Vec<String> {
    if let Some(l) = LEVELS.lock().unwrap_or_else(|e| e.into_inner()).get(path) {
        return l.clone();
    }
    let levels = match run_capture(path, &["--help"], env, home, Duration::from_secs(10)).await {
        // The help goes to stdout or stderr, as the CLI likes.
        Some(c) => parse_levels(&format!("{}\n{}", c.stdout, c.stderr)),
        None => Vec::new(),
    };
    if !levels.is_empty() {
        LEVELS.lock().unwrap_or_else(|e| e.into_inner()).insert(path.to_path_buf(), levels.clone());
    }
    levels
}

fn base_status(problem: Option<&str>, path: Option<&Path>, version: Option<String>, auth: Auth, models: Vec<ModelChoice>, source: &'static str) -> ProviderStatus {
    ProviderStatus {
        installed: version.is_some(),
        path: path.map(|p| p.to_string_lossy().into_owned()),
        version,
        auth,
        install: install_command(ProviderId::Antigravity).to_owned(),
        models,
        problem: problem.map(str::to_owned),
        checked_at: now_iso(),
        effort_source: source,
    }
}

/// The state of the Antigravity CLI for one profile.
pub async fn status(programs: &Programs, profile: &ProfileEnv, deep: bool) -> ProviderStatus {
    let Some(path) = programs.find(ProviderId::Antigravity) else {
        return base_status(Some("The Antigravity CLI is not installed."), None, None, Auth::default(), Vec::new(), "none");
    };
    let env = agy_env(&path, profile, programs);
    let home = agy_home(profile, programs);
    let version = run_capture(&path, &["--version"], &env, &home, Duration::from_secs(15))
        .await
        .and_then(|c| RE_VERSION.captures(&c.stdout).map(|c| c[1].to_owned()));
    let Some(version) = version else {
        return base_status(Some("The Antigravity CLI did not start."), Some(&path), None, Auth::default(), Vec::new(), "none");
    };
    if profile.api_key.is_some() {
        return base_status(Some("Antigravity signs in with Google. It takes no API key."), Some(&path), Some(version), Auth::default(), Vec::new(), "none");
    }
    // The file of the accounts of a home tells who signed in. Antigravity gives the email only.
    let Some(email) = agy_account(&home) else {
        return base_status(Some("Sign in to Antigravity first."), Some(&path), Some(version), Auth::default(), Vec::new(), "none");
    };
    let levels = levels_of(&path, &env, &home).await;
    let key = home.to_string_lossy().into_owned();
    let cached = MODELS.lock().unwrap_or_else(|e| e.into_inner()).get(&key).filter(|(at, _)| at.elapsed() < Duration::from_secs(600)).map(|(_, m)| m.clone());
    let mut models = cached.unwrap_or_default();
    if models.is_empty() && deep {
        let listed = run_capture(&path, &["models"], &env, &home, Duration::from_secs(30)).await.map(|c| parse_models(&c.stdout, &levels)).unwrap_or_default();
        if !listed.is_empty() {
            MODELS.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (Instant::now(), listed.clone()));
            models = listed;
        }
    }
    let mut source = "agy models + help";
    if models.is_empty() {
        // Never empty for a CLI that is signed in: its own usual model.
        models = vec![ModelChoice { value: "default".to_owned(), name: "Default".to_owned(), description: "The usual model of your Antigravity CLI".to_owned(), efforts: levels, default_effort: None }];
        source = "help";
    }
    let auth = Auth { signed_in: true, method: Some("subscription"), plan: None, account: Some(mask_email(&email)), email: Some(email), account_id: None, org_id: None, org: None };
    base_status(None, Some(&path), Some(version), auth, models, source)
}

pub fn extras() -> Extras {
    Extras {
        skills: Vec::new(),
        mcp: Vec::new(),
        skills_note: Some("Moss turns the skills of Antigravity off: the CLI has no switch for one skill.".to_owned()),
        mcp_note: Some("Antigravity takes its MCP servers from its own settings, so Moss cannot turn on one for a session. Moss keeps them off.".to_owned()),
    }
}

/// The command that signs in, for a terminal, with its environment.
pub fn login_spec(programs: &Programs, profile: &ProfileEnv) -> Option<crate::programs::TaskCommand> {
    let path = programs.find(ProviderId::Antigravity)?;
    // The CLI shows a link to sign in with Google when it starts with no account.
    let env = profile.home.iter().map(|h| ("HOME".to_owned(), h.to_string_lossy().into_owned())).collect();
    Some((path, Vec::new(), env))
}

// ---------------------------------------------------------------------------
// The decision on each tool call

/// The decision that the hook prints for the CLI.
#[derive(Debug, Clone)]
pub struct HookAnswer {
    pub allow: bool,
    pub reason: Option<String>,
    /// For Moss only: Moss did the work of the call (a proposal, or a command that it ran), so the
    /// panel shows the step as done, not refused.
    pub handled: bool,
}

impl HookAnswer {
    fn allow() -> Self {
        Self { allow: true, reason: None, handled: false }
    }

    fn deny(reason: impl Into<String>) -> Self {
        Self { allow: false, reason: Some(reason.into()), handled: false }
    }
}

const READS: &[&str] = &["view_file", "read_file", "view_file_outline", "view_code_item"];
const LISTS: &[&str] = &["list_dir", "find_by_name"];
const WRITES: &[&str] = &["write_to_file", "edit_file", "replace_file_content", "multi_replace_file_content"];
const QUIET: &[&str] = &["finish", "wait", "wait_5_seconds", "list_permissions"];

fn text(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty())
}

/// The path that a tool call names, in the names that the tools of the CLI use.
pub fn path_of(args: &Map<String, Value>) -> Option<String> {
    ["Path", "AbsolutePath", "TargetFile", "File", "FilePath", "DirectoryPath", "SearchDirectory", "SearchPath"]
        .iter()
        .find_map(|k| args.get(*k).and_then(text))
        .map(str::to_owned)
}

/// Every value of a call that could name a file: a string with a slash, a "~", a leading dot or a
/// scheme ("file:"), at any depth. A read is allowed only when each one passes the checks, so an
/// extra argument cannot carry a path past them.
pub fn path_values(args: &Value, depth: usize) -> Vec<String> {
    let Some(map) = args.as_object().filter(|_| depth <= 4) else { return Vec::new() };
    let mut out = Vec::new();
    for (key, v) in map {
        if key == "toolSummary" || key == "Description" {
            continue;
        }
        match v {
            Value::String(s) => {
                if s.contains(['/', '\\', '~']) || s.starts_with('.') || RE_SCHEME.is_match(s) {
                    out.push(s.clone());
                }
            }
            Value::Object(_) => out.extend(path_values(v, depth + 1)),
            _ => {}
        }
    }
    out
}

/// An absolute path in its plain form, or None: no "~", no "$", no scheme, no NUL, and no ".." or
/// "//" that the CLI could read in another way than Moss does.
pub fn plain_absolute(raw: &str) -> Option<PathBuf> {
    if raw.contains('\0') || raw.starts_with('~') || raw.contains('$') || RE_SCHEME.is_match(raw) || !Path::new(raw).is_absolute() {
        return None;
    }
    let mut out = PathBuf::new();
    for c in Path::new(raw).components() {
        match c {
            Component::ParentDir | Component::CurDir => return None,
            other => out.push(other.as_os_str()),
        }
    }
    let trimmed = if raw.len() > 1 { raw.trim_end_matches('/') } else { raw };
    (out.to_string_lossy() == trimmed).then_some(out)
}

fn edits_of(args: &Map<String, Value>) -> Option<Vec<crate::diff::Edit>> {
    let pick = |m: &Map<String, Value>, keys: &[&str]| keys.iter().find_map(|k| m.get(*k)).and_then(Value::as_str).map(str::to_owned);
    if let (Some(old), Some(new)) = (pick(args, &["Target", "TargetContent"]), pick(args, &["Replacement", "ReplacementContent"])) {
        return Some(vec![crate::diff::Edit { old, new }]);
    }
    let chunks = ["ReplacementChunks", "Chunks", "Edits"].iter().find_map(|k| args.get(*k)).and_then(Value::as_array).filter(|c| !c.is_empty())?;
    chunks
        .iter()
        .map(|c| {
            let m = c.as_object()?;
            Some(crate::diff::Edit { old: pick(m, &["TargetContent", "Target"])?, new: pick(m, &["ReplacementContent", "Replacement"])? })
        })
        .collect()
}

/// The change of a write, for `propose`, or None when Moss cannot read it.
pub fn change_of(name: &str, args: &Map<String, Value>, rel: &str) -> Option<ProposedChange> {
    let summary = args.get("Description").and_then(text).or_else(|| args.get("toolSummary").and_then(text)).unwrap_or("").to_owned();
    if name == "write_to_file" {
        let content = ["CodeContent", "Content", "FileContent"].iter().find_map(|k| args.get(*k)).and_then(Value::as_str)?;
        return Some(ProposedChange::Content { path: rel.to_owned(), content: content.to_owned(), summary });
    }
    edits_of(args).map(|edits| ProposedChange::Edits { path: rel.to_owned(), edits, summary })
}

/// The places of a turn: the project, the stage of dropped files, and the folder of the session.
pub struct Places {
    pub root: PathBuf,
    pub stage: Option<PathBuf>,
}

fn within(abs: &Path, dir: Option<&Path>) -> bool {
    dir.is_some_and(|d| abs.starts_with(d))
}

const NO_PATH: &str = "Name each file or folder with its absolute path in the project (no \"~\", no \"..\", no pattern with a folder).";
const NO_GREP: &str = "Moss does not allow grep_search here: it cannot keep a secret line out of the answer. Use find_by_name and view_file.";

/// The answer to one tool call of the CLI.
pub async fn decide(call: &Value, req: &TurnRequest, places: &Places) -> HookAnswer {
    let name = call["toolCall"]["name"].as_str().unwrap_or("");
    let empty = Map::new();
    let args = call["toolCall"]["args"].as_object().unwrap_or(&empty);
    let args_value = Value::Object(args.clone());
    if QUIET.contains(&name) {
        return HookAnswer::allow();
    }
    // The background tasks of the CLI: only to look at them, never to give them input.
    if name == "manage_task" {
        let action = args.get("Action").or_else(|| args.get("action")).and_then(Value::as_str);
        return if matches!(action, Some("list" | "status")) { HookAnswer::allow() } else { HookAnswer::deny("Moss lets you only list your tasks and see their state here.") };
    }
    let guard = req.host.guard();
    if READS.contains(&name) || LISTS.contains(&name) {
        let paths = path_values(&args_value, 0);
        if paths.is_empty() {
            return HookAnswer::deny(NO_PATH);
        }
        for raw in paths {
            let Some(abs) = plain_absolute(&raw) else { return HookAnswer::deny(NO_PATH) };
            if !within(&abs, Some(&places.root)) && !within(&abs, places.stage.as_deref()) {
                return HookAnswer::deny("Moss lets you read only the project and the files that the user dropped.");
            }
            let d = if READS.contains(&name) {
                guard.before("Read", &json!({ "file_path": abs }))
            } else {
                guard.before("Glob", &json!({ "path": abs, "pattern": args.get("Pattern").and_then(text).unwrap_or("*") }))
            };
            if !d.allow {
                return HookAnswer::deny(d.reason.unwrap_or_else(|| "Moss does not let you read this.".to_owned()));
            }
        }
        return HookAnswer::allow();
    }
    if WRITES.contains(&name) {
        // One file for each write: two names of a file could show the user one and write another.
        let named: HashSet<&str> = args
            .iter()
            .filter(|(k, v)| {
                let k = k.to_lowercase();
                ["path", "file", "dir", "uri"].iter().any(|s| k.ends_with(s)) && v.is_string()
            })
            .filter_map(|(_, v)| v.as_str())
            .collect();
        let raw = path_of(args);
        let abs = raw.as_deref().filter(|_| named.len() == 1).and_then(plain_absolute);
        let Some(abs) = abs.filter(|a| *a != places.root && within(a, Some(&places.root))) else {
            return HookAnswer::deny("Moss lets you change only files of the project, each named by its absolute path.");
        };
        let rel = abs.strip_prefix(&places.root).map(|r| r.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/")).unwrap_or_default();
        if AGENT_DIRS.contains(&rel.split('/').next().unwrap_or("")) {
            return HookAnswer::deny("Moss does not let you change the settings of the CLI.");
        }
        let Some(change) = change_of(name, args, &rel) else {
            return HookAnswer::deny("Moss could not read this change. Use edit_file with Path, Target and Replacement.");
        };
        let r = req.host.propose(change).await;
        // The CLI must not write the file itself: the mode decides what happens to the change.
        if !r.ok {
            return HookAnswer::deny(r.message);
        }
        return HookAnswer { allow: false, reason: Some(format!("{} Go on as if the change were made.", r.message)), handled: true };
    }
    if name == "run_command" {
        let command = args.get("CommandLine").and_then(text);
        let Some(command) = command.filter(|_| req.commands) else {
            return HookAnswer::deny("The user did not allow commands in this session.");
        };
        // The question shows the whole command, so the command that runs is the one the user reads.
        if command.len() > MAX_COMMAND || command.contains('\0') {
            return HookAnswer::deny(format!("Moss runs only a command of at most {MAX_COMMAND} characters."));
        }
        let description = args.get("toolSummary").and_then(text).map(str::to_owned);
        let run = match req.host.command(command.to_owned(), description, req.cancel.clone()).await {
            CommandAnswer::Allow { command, .. } => command,
            CommandAnswer::Deny { message } => return HookAnswer::deny(message),
        };
        // The command runs at the root of the project, where the question to the user says it runs.
        let (code, output) = run_command(&run, &places.root, &req.cancel).await;
        return HookAnswer {
            allow: false,
            reason: Some(format!("Moss ran the command for you (exit code {}). Its output:\n{output}", code.map_or("none".to_owned(), |c| c.to_string()))),
            handled: true,
        };
    }
    if name == "grep_search" {
        return HookAnswer::deny(NO_GREP);
    }
    HookAnswer::deny(format!("Moss does not allow the tool \"{}\" here.", if name.is_empty() { "unknown" } else { name }))
}

/// Run a command that the user allowed: in a shell, in the project, with a small environment and a
/// time limit. The command runs in a group of its own: when it ends (or the turn stops), what it
/// left running stops too. The output (both streams) keeps its start and its end when it is long.
pub async fn run_command(command: &str, cwd: &Path, cancel: &Cancel) -> (Option<i32>, String) {
    if cancel.is_cancelled() {
        return (None, "(The turn stopped before the command ran.)".to_owned());
    }
    let mut small: Vec<(&str, String)> = vec![("TERM", "dumb".to_owned()), ("NO_COLOR", "1".to_owned())];
    for key in ["PATH", "HOME", "LANG", "USER", "LOGNAME", "TMPDIR", "SHELL"] {
        if let Ok(v) = std::env::var(key) {
            small.push((key, v));
        }
    }
    let child = tokio::process::Command::new("/bin/sh")
        .arg("-c")
        .arg(command)
        .current_dir(cwd)
        .env_clear()
        .envs(small)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => return (None, format!("\n{e}")),
    };
    let pid = child.id().unwrap_or(0);
    let _tracked = crate::util::track(pid);
    let output = Arc::new(Mutex::new(String::new()));
    let mut readers = Vec::new();
    for pipe in [child.stdout.take().map(Pipe::Out), child.stderr.take().map(Pipe::Err)].into_iter().flatten() {
        let out = output.clone();
        readers.push(tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            let mut pipe = pipe;
            while let Ok(n) = pipe.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut s = out.lock().unwrap_or_else(|e| e.into_inner());
                s.push_str(&String::from_utf8_lossy(&buf[..n]));
                if s.len() > COMMAND_OUTPUT * 4 {
                    let keep = crate::util::tail(&s, COMMAND_OUTPUT * 2);
                    *s = keep;
                }
            }
        }));
    }
    let mut note = "";
    let code = tokio::select! {
        status = child.wait() => status.ok().and_then(|s| s.code()),
        () = tokio::time::sleep(COMMAND_TIMEOUT) => { note = "\n(The command stopped: time limit.)"; None }
        () = cancel.cancelled() => { note = "\n(The command stopped: the turn stopped.)"; None }
    };
    // A command that started a program in the background ends when its shell ends: a short wait
    // keeps the last output, then the rest of its group stops.
    tokio::time::sleep(Duration::from_millis(if note.is_empty() { 200 } else { 0 })).await;
    crate::util::signal_group(pid, libc::SIGKILL);
    for r in readers {
        let _ = tokio::time::timeout(Duration::from_millis(500), r).await;
    }
    let _ = child.wait().await;
    let out = output.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let shown = if out.chars().count() > COMMAND_OUTPUT {
        format!("{}\n…\n{}", cut(&out, COMMAND_OUTPUT / 4), crate::util::tail(&out, COMMAND_OUTPUT * 3 / 4))
    } else {
        out
    };
    let all = format!("{shown}{note}");
    (code, if all.is_empty() { "(no output)".to_owned() } else { all })
}

enum Pipe {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

impl Pipe {
    async fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Pipe::Out(p) => p.read(buf).await,
            Pipe::Err(p) => p.read(buf).await,
        }
    }
}

/// Add the tokens of an answer: cache reads are input that came from the cache; thinking is output.
fn add_usage(usage: &mut TurnUsage, u: &Value) {
    let n = |k: &str| u[k].as_u64().unwrap_or(0);
    let cached = n("cache_read_tokens");
    usage.input_tokens += n("input_tokens").saturating_sub(cached);
    usage.cached_tokens += cached;
    usage.output_tokens += n("output_tokens") + n("thinking_tokens");
}

/// The hook that the CLI runs before each tool call. It gives the call to Moss over the socket of
/// the turn and prints the answer. Any failure gives a refusal: the call never goes on unchecked.
pub const HOOK_SCRIPT: &str = r#"#!/bin/sh
# The hook of Moss for the Antigravity CLI. Usage: moss-hook.sh <socket>
sock="$1"
deny() { printf '{"decision":"deny","reason":"%s"}' "$1"; exit 0; }
input=$(cat | tr -d '\r\n') || deny "Moss could not read this call."
[ -S "$sock" ] || deny "Moss is not there to check this call."
out=$(printf '%s\n' "$input" | /usr/bin/nc -U "$sock" 2>/dev/null) || deny "Moss is not there to check this call."
case "$out" in
  *'"decision":"allow"'*|*'"decision":"deny"'*) printf '%s' "$out" ;;
  *) deny "Moss gave no answer." ;;
esac
"#;

/// The arguments of the CLI for a turn. Never its own modes: no `--mode`, no
/// `--dangerously-skip-permissions`.
pub fn build_args(root: &Path, stage: Option<&Path>, model: Option<&str>, effort: Option<&str>, resume: Option<&str>) -> Vec<String> {
    let mut args: Vec<String> = ["--print=", "--input-format", "stream-json", "--output-format", "stream-json", "--add-dir"].iter().map(|s| (*s).to_owned()).collect();
    args.push(root.to_string_lossy().into_owned());
    args.extend(["--disable-slash-commands".to_owned(), "--sandbox".to_owned()]);
    if let Some(s) = stage {
        args.extend(["--add-dir".to_owned(), s.to_string_lossy().into_owned()]);
    }
    if let Some(m) = model.filter(|m| *m != "default") {
        args.extend(["--model".to_owned(), m.to_owned()]);
    }
    if let Some(e) = effort {
        args.extend(["--effort".to_owned(), e.to_owned()]);
    }
    if let Some(r) = resume {
        args.extend(["--conversation".to_owned(), r.to_owned()]);
    }
    args
}

#[derive(Default)]
struct Seen {
    answered: HashSet<i64>,
    denied: HashMap<i64, String>,
    handled: HashSet<i64>,
}

/// A turn of a panel session through the Antigravity CLI.
pub async fn turn(programs: &Programs, req: TurnRequest) -> TurnResult {
    let fail = |code: TurnErrorCode, message: String| TurnResult::failed(code, message, req.resume.clone());
    let Some(path) = programs.find(ProviderId::Antigravity) else {
        return fail(TurnErrorCode::Missing, "The Antigravity CLI is not installed.".to_owned());
    };
    let root = req.repo_root.clone();
    if let Some(own) = repo_settings(&root) {
        return fail(
            TurnErrorCode::Failed,
            format!("This project has settings for Antigravity ({own}). They can make the CLI run programs of the project, so Moss does not start Antigravity here. Use Claude or ChatGPT for this project."),
        );
    }
    let places = Arc::new(Places { root: root.clone(), stage: req.stage_dir.clone() });
    let sock_dir = match tempdir_private() {
        Ok(d) => d,
        Err(e) => return fail(TurnErrorCode::Failed, e.to_string()),
    };
    let agents = req.work_dir.join(".agents");
    let result = turn_inner(programs, &path, req, places, &sock_dir, &agents).await;
    let _ = std::fs::remove_dir_all(&sock_dir);
    let _ = std::fs::remove_dir_all(&agents);
    result
}

fn tempdir_private() -> std::io::Result<PathBuf> {
    use std::os::unix::fs::DirBuilderExt;
    let dir = std::env::temp_dir().join(crate::util::new_id("moss-agy", 10));
    std::fs::DirBuilder::new().mode(0o700).create(&dir)?;
    Ok(dir)
}

async fn turn_inner(programs: &Programs, path: &Path, req: TurnRequest, places: Arc<Places>, sock_dir: &Path, agents: &Path) -> TurnResult {
    use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
    let req = Arc::new(req);
    let fail = |code: TurnErrorCode, message: String| TurnResult::failed(code, message, req.resume.clone());
    let seen = Arc::new(Mutex::new(Seen::default()));
    // The hook of this turn: a socket in a private folder, and a script that the CLI runs.
    let sock = sock_dir.join("hook.sock");
    let listener = match tokio::net::UnixListener::bind(&sock) {
        Ok(l) => l,
        Err(e) => return fail(TurnErrorCode::Failed, format!("Moss could not open the socket of the hook: {e}")),
    };
    let _ = std::fs::set_permissions(&sock, std::fs::Permissions::from_mode(0o600));
    let server = {
        let (req, places, seen) = (req.clone(), places.clone(), seen.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut conn, _)) = listener.accept().await else { break };
                let (req, places, seen) = (req.clone(), places.clone(), seen.clone());
                tokio::spawn(async move {
                    let mut body = Vec::new();
                    // One call: a line of JSON, or the end of the input.
                    let mut reader = BufReader::new(&mut conn).take(4 * 1024 * 1024);
                    let _ = reader.read_until(b'\n', &mut body).await;
                    let answer = match serde_json::from_slice::<Value>(body.trim_ascii()).ok().filter(Value::is_object) {
                        None => HookAnswer::deny("Moss could not read this call."),
                        Some(call) => {
                            let step = call["stepIdx"].as_i64();
                            if let Some(s) = step {
                                seen.lock().unwrap_or_else(|e| e.into_inner()).answered.insert(s);
                            }
                            let a = decide(&call, &req, &places).await;
                            if let Some(s) = step {
                                let mut st = seen.lock().unwrap_or_else(|e| e.into_inner());
                                if a.handled {
                                    st.handled.insert(s);
                                } else if !a.allow {
                                    st.denied.insert(s, a.reason.clone().unwrap_or_default());
                                }
                            }
                            a
                        }
                    };
                    let line = json!({ "decision": if answer.allow { "allow" } else { "deny" }, "reason": answer.reason }).to_string();
                    let _ = conn.write_all(line.as_bytes()).await;
                    let _ = conn.shutdown().await;
                });
            }
        })
    };
    let setup = (|| -> std::io::Result<()> {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(agents)?;
        let script = agents.join("moss-hook.sh");
        std::fs::write(&script, HOOK_SCRIPT)?;
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))?;
        let command = format!("/bin/sh {} {}", shell_quote(&script.to_string_lossy()), shell_quote(&sock.to_string_lossy()));
        std::fs::write(
            agents.join("hooks.json"),
            json!({ "moss": { "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": command, "timeout": HOOK_TIMEOUT_S }] }] } }).to_string(),
        )
    })();
    if let Err(e) = setup {
        server.abort();
        return fail(TurnErrorCode::Failed, format!("Moss could not set up the hook: {e}"));
    }
    let args = build_args(&places.root, places.stage.as_deref(), req.model.as_deref(), req.effort.as_deref(), req.resume.as_deref());
    // The CLI has no instructions of its own for a client: the first turn carries them.
    let words = if req.resume.is_some() {
        req.prompt.clone()
    } else {
        format!("{}\nThe project is at {}. Read and change files only there.\n{NOTE}\n\n{}", req.instructions, places.root.display(), req.prompt)
    };
    let child = tokio::process::Command::new(path)
        .args(&args)
        .current_dir(&req.work_dir)
        .env_clear()
        .envs(agy_env(path, &req.profile, programs))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0)
        .spawn();
    let mut child = match child {
        Ok(c) => c,
        Err(e) => {
            server.abort();
            return fail(TurnErrorCode::Failed, format!("The Antigravity CLI did not start: {e}"));
        }
    };
    let pid = child.id().unwrap_or(0);
    let _tracked = crate::util::track(pid);
    // The prompt goes on stdin, not on the command line, where other programs could read it.
    if let Some(mut stdin) = child.stdin.take() {
        let line = format!("{}\n", json!({ "event": "user", "message": { "content": words } }));
        let _ = stdin.write_all(line.as_bytes()).await;
        let _ = stdin.shutdown().await;
    }
    let stderr = Arc::new(Mutex::new(String::new()));
    if let Some(mut pipe) = child.stderr.take() {
        let t = stderr.clone();
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = pipe.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let mut s = t.lock().unwrap_or_else(|e| e.into_inner());
                if s.len() < 64 * 1024 {
                    s.push_str(&String::from_utf8_lossy(&buf[..n]));
                }
            }
        });
    }
    let stop = |pid: u32| {
        crate::util::signal_group(pid, libc::SIGTERM);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(5)).await;
            crate::util::signal_group(pid, libc::SIGKILL);
        });
    };
    let mut text_out = String::new();
    let mut session = req.resume.clone();
    let mut usage = TurnUsage::default();
    let mut result: Option<Value> = None;
    let mut unchecked: Option<String> = None;
    let mut cancelled = false;
    if let Some(out) = child.stdout.take() {
        let mut reader = BufReader::new(out);
        let mut line = Vec::new();
        loop {
            line.clear();
            let n = tokio::select! {
                r = reader.read_until(b'\n', &mut line) => r.unwrap_or(0),
                () = req.cancel.cancelled(), if !cancelled => { cancelled = true; stop(pid); continue; }
            };
            if n == 0 {
                break;
            }
            let Ok(e) = serde_json::from_slice::<Value>(line.trim_ascii()) else { continue };
            match e["event"].as_str().unwrap_or("") {
                "init" => {
                    session = e["conversation_id"].as_str().map(str::to_owned).or(session);
                    req.host.event(ProviderEvent::Start { session: session.clone(), model: e["init"]["model"].as_str().map(str::to_owned).or_else(|| req.model.clone()) });
                }
                "result" => result = Some(e["result"].clone()),
                "step_update" => {
                    let s = &e["step_update"];
                    session = s["conversation_id"].as_str().map(str::to_owned).or(session);
                    let index = s["step_index"].as_i64().unwrap_or(-1);
                    if s["step_type"] == "agent_response"
                        && let Some(d) = s["text_delta"].as_str().filter(|d| !d.is_empty())
                    {
                        text_out.push_str(d);
                        req.host.event(ProviderEvent::Text(d.to_owned()));
                    }
                    if s["step_type"] == "tool" && index >= 0 {
                        let active = s["state"] == "ACTIVE";
                        let st = seen.lock().unwrap_or_else(|e| e.into_inner());
                        // A step that ended went through the hook first; one that did not ran unchecked.
                        if !active && !st.answered.contains(&index) && unchecked.is_none() {
                            unchecked = Some(s["tool_name"].as_str().unwrap_or("a tool").to_owned());
                            drop(st);
                            stop(pid);
                        } else {
                            let info = &s["tool_info"];
                            let denied = st.denied.get(&index).cloned();
                            let state = if active {
                                StepState::Running
                            } else if st.handled.contains(&index) {
                                StepState::Done
                            } else if denied.is_some() {
                                StepState::Denied
                            } else if !info["error"].is_null() || s["state"] == "ERROR" {
                                StepState::Failed
                            } else {
                                StepState::Done
                            };
                            drop(st);
                            let params = info["parameters"].as_object().cloned().unwrap_or_default();
                            let target = params.get("CommandLine").and_then(text).map(|c| cut(c, 300)).or_else(|| {
                                path_of(&params).map(|p| {
                                    let rel = Path::new(&p).strip_prefix(&places.root).ok().map(|r| r.to_string_lossy().into_owned());
                                    cut(&rel.unwrap_or(p), 300)
                                })
                            });
                            req.host.event(ProviderEvent::Step {
                                id: index.to_string(),
                                tool: s["tool_name"].as_str().unwrap_or("tool").to_owned(),
                                target,
                                state,
                                reason: if state == StepState::Denied { denied.filter(|r| !r.is_empty()) } else { None },
                                auto: false,
                            });
                        }
                    }
                    // Each answer of the model tells its tokens: a budget can stop the turn while it works.
                    if s["state"] == "DONE" && s["usage"].is_object() {
                        add_usage(&mut usage, &s["usage"]);
                        req.host.event(ProviderEvent::Usage(usage.clone()));
                    }
                }
                _ => {}
            }
        }
    }
    let exit = child.wait().await.ok().and_then(|s| s.code());
    crate::util::signal_group(pid, libc::SIGKILL);
    server.abort();
    if let Some(tool) = unchecked {
        tracing::warn!(tool = %tool, "antigravity step without the hook");
        return TurnResult {
            ok: false,
            text: text_out,
            session,
            usage,
            by_model: Vec::new(),
            limited: None,
            error: Some(TurnError {
                code: TurnErrorCode::Failed,
                message: format!("The Antigravity CLI ran {tool} without the check of Moss, so Moss stopped the turn. Update the CLI, or use another assistant."),
            }),
        };
    }
    let r = result.unwrap_or(Value::Null);
    // The result has the tokens of the whole turn: the count that the ledger keeps.
    if r["usage"].is_object() {
        let mut total = TurnUsage::default();
        add_usage(&mut total, &r["usage"]);
        usage = total;
        req.host.event(ProviderEvent::Usage(usage.clone()));
    }
    if req.cancel.is_cancelled() {
        return TurnResult { ok: false, text: text_out, session, usage, by_model: Vec::new(), limited: None, error: Some(TurnError { code: TurnErrorCode::Cancelled, message: "The run was cancelled.".to_owned() }) };
    }
    // An answer that came only in the result (no text in the steps) still shows in the panel.
    if text_out.is_empty()
        && let Some(resp) = r["response"].as_str().filter(|s| !s.is_empty())
    {
        text_out = resp.to_owned();
        req.host.event(ProviderEvent::Text(resp.to_owned()));
    }
    if r["status"] == "SUCCESS" && exit == Some(0) {
        return TurnResult { ok: true, text: text_out, session, usage, by_model: Vec::new(), limited: None, error: None };
    }
    let message = r["error"].as_str().filter(|s| !s.is_empty()).map(str::to_owned).unwrap_or_else(|| {
        let tail: Vec<String> = stderr.lock().unwrap_or_else(|e| e.into_inner()).trim().lines().rev().take(3).map(str::to_owned).collect();
        if tail.is_empty() { format!("The CLI stopped ({}).", exit.map_or("?".to_owned(), |c| c.to_string())) } else { tail.into_iter().rev().collect::<Vec<_>>().join(" ") }
    });
    let code = error_code(&message);
    TurnResult {
        ok: false,
        text: text_out,
        session,
        usage,
        by_model: Vec::new(),
        limited: if code == TurnErrorCode::Limit { Some(Limited { resets_at: None }) } else { None },
        error: Some(TurnError { code, message: cut(&message, 500) }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn models_and_levels_come_from_the_cli() {
        let levels = parse_levels("  --effort   Reasoning effort for the current CLI session (low|medium|high|xhigh|max)\n  --json-schema  x");
        assert_eq!(levels, ["low", "medium", "high", "xhigh", "max"]);
        let models = parse_models("gemini-3-pro\tGemini 3 Pro\nbad line\nfast\tFast  \n two words\tX\n", &levels);
        assert_eq!(models.iter().map(|m| m.value.as_str()).collect::<Vec<_>>(), ["gemini-3-pro", "fast"]);
        assert_eq!(models[1].name, "Fast");
        assert_eq!(models[0].efforts.len(), 5);
        assert!(parse_levels("nothing").is_empty());
    }

    #[test]
    fn the_account_is_the_email_only() {
        let dir = tempfile::tempdir().unwrap();
        assert_eq!(agy_account(dir.path()), None);
        std::fs::create_dir_all(dir.path().join(".gemini")).unwrap();
        std::fs::write(dir.path().join(".gemini/google_accounts.json"), r#"{"active":"sam@gmail.com","old":["x@y.z"],"token":"SECRET"}"#).unwrap();
        assert_eq!(agy_account(dir.path()).as_deref(), Some("sam@gmail.com"));
        std::fs::write(dir.path().join(".gemini/google_accounts.json"), r#"{"active":"nope"}"#).unwrap();
        assert_eq!(agy_account(dir.path()), None);
    }

    #[test]
    fn the_cli_never_gets_its_own_modes() {
        let args = build_args(Path::new("/repo"), Some(Path::new("/stage")), Some("fast"), Some("high"), Some("conv-1"));
        for bad in ["--mode", "--dangerously-skip-permissions", "accept-edits", "auto"] {
            assert!(!args.iter().any(|a| a == bad), "{bad}");
        }
        assert!(args.contains(&"--sandbox".to_owned()) && args.contains(&"--disable-slash-commands".to_owned()));
        let pos = |f: &str| args.iter().position(|a| a == f).unwrap();
        assert_eq!(args[pos("--effort") + 1], "high");
        assert_eq!(args[pos("--conversation") + 1], "conv-1");
        assert_eq!(args.iter().filter(|a| *a == "--add-dir").count(), 2);
        let auto = build_args(Path::new("/repo"), None, None, None, None);
        assert!(!auto.contains(&"--effort".to_owned()) && !auto.contains(&"--model".to_owned()));
    }

    #[test]
    fn paths_are_plain_or_refused() {
        assert_eq!(plain_absolute("/a/b/c.ts"), Some(PathBuf::from("/a/b/c.ts")));
        assert_eq!(plain_absolute("/a/b/"), Some(PathBuf::from("/a/b")));
        for bad in ["a/b", "~/x", "/a/../b", "/a/./b", "/a//b", "file:///a", "/a/$HOME", "/a\0b"] {
            assert_eq!(plain_absolute(bad), None, "{bad}");
        }
        let args = json!({ "Path": "/a/b", "Pattern": "*.ts", "toolSummary": "look at /etc/passwd", "Nested": { "File": "../x" } });
        let mut values = path_values(&args, 0);
        values.sort();
        assert_eq!(values, ["../x", "/a/b"], "free text is no path; a nested value is");
    }

    #[test]
    fn changes_of_a_write() {
        let args = json!({ "TargetFile": "/r/a.ts", "Target": "old", "Replacement": "new", "Description": "rename" });
        let Some(ProposedChange::Edits { edits, summary, .. }) = change_of("edit_file", args.as_object().unwrap(), "a.ts") else { panic!("edits") };
        assert_eq!((edits[0].old.as_str(), edits[0].new.as_str(), summary.as_str()), ("old", "new", "rename"));
        let whole = json!({ "TargetFile": "/r/b.ts", "CodeContent": "x" });
        assert!(matches!(change_of("write_to_file", whole.as_object().unwrap(), "b.ts"), Some(ProposedChange::Content { .. })));
        let chunks = json!({ "ReplacementChunks": [{ "TargetContent": "a", "ReplacementContent": "b" }, { "TargetContent": "c" }] });
        assert!(change_of("multi_replace_file_content", chunks.as_object().unwrap(), "x").is_none());
        assert!(change_of("edit_file", json!({}).as_object().unwrap(), "x").is_none());
    }

    #[test]
    fn settings_of_the_cli_in_the_project_stop_the_turn() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        assert_eq!(repo_settings(&root), None);
        std::fs::create_dir(root.join("_agent")).unwrap();
        assert_eq!(repo_settings(&root).as_deref(), Some("_agent"));
        let above = tempfile::tempdir().unwrap();
        let top = above.path().canonicalize().unwrap();
        std::fs::create_dir_all(top.join(".git")).unwrap();
        std::fs::create_dir_all(top.join("pkg/inner")).unwrap();
        assert_eq!(repo_settings(&top.join("pkg/inner")), None);
        std::os::unix::fs::symlink("/nowhere", top.join(".agents")).unwrap();
        assert!(repo_settings(&top.join("pkg/inner")).is_some(), "also a link that points nowhere");
    }

    #[tokio::test]
    async fn a_command_runs_in_the_project_with_a_small_environment() {
        let dir = tempfile::tempdir().unwrap();
        let cancel = Cancel::new();
        let (code, out) = run_command("pwd; echo hi; echo err >&2; exit 3", dir.path(), &cancel).await;
        assert_eq!(code, Some(3));
        assert!(out.contains("hi") && out.contains("err") && out.contains(dir.path().file_name().unwrap().to_str().unwrap()), "{out}");
        let (_, env) = run_command("env", dir.path(), &cancel).await;
        assert!(env.contains("TERM=dumb") && !env.contains("SSH_AUTH_SOCK") && !env.contains("ANTHROPIC"), "{env}");
        let (code, out) = run_command("true", dir.path(), &cancel).await;
        assert_eq!((code, out.as_str()), (Some(0), "(no output)"));
        cancel.cancel();
        let (code, out) = run_command("echo no", dir.path(), &cancel).await;
        assert_eq!(code, None);
        assert!(out.contains("stopped"), "{out}");
    }

    #[tokio::test]
    async fn the_hook_script_asks_the_socket_and_fails_closed() {
        let dir = tempfile::tempdir().unwrap();
        let script = dir.path().join("hook.sh");
        std::fs::write(&script, HOOK_SCRIPT).unwrap();
        let sock = dir.path().join("hook.sock");
        let listener = tokio::net::UnixListener::bind(&sock).unwrap();
        let server = tokio::spawn(async move {
            // One call: answer by what the call names.
            while let Ok((mut c, _)) = listener.accept().await {
                let mut body = Vec::new();
                let mut r = BufReader::new(&mut c);
                let _ = r.read_until(b'\n', &mut body).await;
                let call: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                let allow = call["toolCall"]["name"] == "view_file";
                let line = json!({ "decision": if allow { "allow" } else { "deny" }, "reason": "because" }).to_string();
                let _ = c.write_all(line.as_bytes()).await;
                let _ = c.shutdown().await;
            }
        });
        let run = |input: String, sock: PathBuf| {
            let script = script.clone();
            async move {
                let mut child = tokio::process::Command::new("/bin/sh")
                    .arg(&script)
                    .arg(&sock)
                    .env_clear()
                    .env("PATH", "/usr/bin:/bin")
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .spawn()
                    .unwrap();
                let mut stdin = child.stdin.take().unwrap();
                stdin.write_all(input.as_bytes()).await.unwrap();
                drop(stdin);
                let out = child.wait_with_output().await.unwrap();
                serde_json::from_slice::<Value>(&out.stdout).unwrap()
            }
        };
        // A call with new lines (pretty printed) goes through as one line.
        let allowed = run("{\n  \"stepIdx\": 1,\n  \"toolCall\": { \"name\": \"view_file\" }\n}\n".to_owned(), sock.clone()).await;
        assert_eq!(allowed["decision"], "allow");
        let denied = run(json!({ "toolCall": { "name": "run_command" } }).to_string(), sock.clone()).await;
        assert_eq!(denied["decision"], "deny");
        assert_eq!(denied["reason"], "because");
        // No socket: a refusal, never a call that goes on unchecked.
        let none = run("{}".to_owned(), dir.path().join("missing.sock")).await;
        assert_eq!(none["decision"], "deny");
        server.abort();
        // A server that answers nonsense is a refusal too.
        let sock2 = dir.path().join("odd.sock");
        let odd = tokio::net::UnixListener::bind(&sock2).unwrap();
        let t = tokio::spawn(async move {
            if let Ok((mut c, _)) = odd.accept().await {
                let mut b = Vec::new();
                let _ = BufReader::new(&mut c).read_until(b'\n', &mut b).await;
                let _ = c.write_all(b"hello").await;
            }
        });
        assert_eq!(run("{}".to_owned(), sock2).await["decision"], "deny");
        t.abort();
    }
}
