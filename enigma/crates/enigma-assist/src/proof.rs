//! Proof runs of Moss. Before Moss writes the hunks that you kept, it can try them in a scratch
//! copy of the project: it applies the changes there, runs a command (for example the tests),
//! and can open the dev server of the copy in a headless Chrome. The project itself never
//! changes.
//!
//! - A proof run starts programs of the project, so `proof.run` needs the consent "shell", and
//!   Moss asks you in a dialog before each run.
//! - The copy is `<data folder>/assist/proof/<id>/repo`, in a folder that only you can open
//!   (0700). Moss clones each file where the disk allows it. The git folder stays out. A symlink
//!   that leaves the project stays out; a symlink inside becomes a relative symlink in the copy.
//! - Each changed path is relative, is not in the git folder or a secret file, and its real
//!   folder stays inside the copy.
//! - The command runs with `/bin/sh -c` in the copy, in its own process group, with the small
//!   environment of a terminal (no value of the vault, no SSH agent) and no input. Its output
//!   gets the masks of the vault.
//! - After the result, the copy goes away. The screenshots stay 24 hours.
//! - The events of a run are `proof.event`: steps, output, shots and the result.
//! - A run keeps a receipt of what it tested: prints of the changes, the checks, the project as
//!   it was copied, and the programs and environment of the run. `proof.check` compares the
//!   receipt with the change of now. A result never allows a write: the write keeps its consent.
//!
//! A screen connection that ends stops its runs: a run of project code needs a screen that
//! watches it. Any connection may read and stop a run by its id (there is one user).

mod browser;
mod cdp;
mod files;
mod page;
mod summary;

use crate::util::{Cancel, MaskStream, Masker, blocking, new_id, signal_group, valid_id};
use enigma_net::Vault;
use enigma_core::{Confirm, Core, Ctx, EngineError, Registry, Repo, Result, Scope};
use files::{Change, MAX_ENTRIES};
use page::ProofUrl;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, SystemTime};
use summary::{Summary, parse_summary};
use tokio::io::{AsyncRead, AsyncReadExt};

/// Proof runs at once. A project has one at a time.
const MAX_RUNNING: usize = 2;
const MAX_COMMAND: usize = 1000;
const DEFAULT_TIMEOUT_MS: u64 = 10 * 60_000;
const MIN_TIMEOUT_MS: u64 = 1000;
const MAX_TIMEOUT_MS: u64 = 30 * 60_000;
/// The output that a run keeps (its end), and the most text in one output event.
const MAX_OUTPUT: usize = 1024 * 1024;
const MAX_BATCH: usize = 256 * 1024;
const BATCH: Duration = Duration::from_millis(100);
const DEFAULT_WAIT_MS: u64 = 1000;
const MAX_WAIT_MS: u64 = 30_000;
const MAX_PATHS: usize = 5;
const MAX_SHOT: usize = 4 * 1024 * 1024;
const KEEP_SHOTS: Duration = Duration::from_secs(24 * 60 * 60);
/// The ended runs that Moss keeps for `proof.get`.
const KEEP_ENDED: usize = 10;
const STOPPED: &str = "You stopped the proof run.";
/// The time that a program gets after SIGTERM, before SIGKILL.
const GRACE: Duration = Duration::from_secs(3);

/// The settings of the module that a test changes.
#[derive(Clone)]
pub(crate) struct Options {
    /// The Chrome program for the browser runs.
    pub chrome: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>,
    /// The ended runs that Moss keeps for `proof.get`.
    pub keep_ended: usize,
    /// The largest project for a scratch copy, in files, folders and links.
    pub max_entries: usize,
    /// The most text in one output event.
    pub max_batch: usize,
    /// The programs whose files are part of the receipt of a run.
    pub tools: &'static [&'static str],
}

impl Default for Options {
    fn default() -> Self {
        Self {
            chrome: Arc::new(browser::find_chrome),
            keep_ended: KEEP_ENDED,
            max_entries: MAX_ENTRIES,
            max_batch: MAX_BATCH,
            tools: TOOLS,
        }
    }
}

/// The programs that the tests of a project most often run through: the runtimes and the
/// package managers. A new version of one makes the result of a run out of date.
const TOOLS: &[&str] = &[
    "node", "npm", "npx", "pnpm", "yarn", "bun", "deno", "python3", "python", "pytest", "uv", "cargo", "rustc", "go",
    "java", "ruby", "bundle", "swift", "make",
];

// ---------------------------------------------------------------------------
// The arguments

#[derive(Deserialize)]
#[serde(untagged)]
enum Content {
    Text(String),
    Remove(()),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeArg {
    path: String,
    content: Content,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BrowserArg {
    serve: String,
    url: String,
    #[serde(default)]
    paths: Option<Vec<String>>,
    #[serde(default)]
    wait_ms: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RunArgs {
    repo_id: String,
    changes: Vec<ChangeArg>,
    command: String,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    browser: Option<BrowserArg>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IdArgs {
    proof_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CheckArgs {
    proof_id: String,
    /// The changes that would be written now, in the form of `proof.run`.
    changes: Vec<ChangeArg>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ShotArgs {
    proof_id: String,
    name: String,
}

/// A checked input.
struct Plan {
    changes: Vec<Change>,
    command: String,
    timeout: Duration,
    browser: Option<BrowserPlan>,
}

struct BrowserPlan {
    serve: String,
    url: ProofUrl,
    paths: Vec<String>,
    wait: Duration,
}

fn check_command(text: &str, what: &str) -> Result<String> {
    if text.trim().is_empty() || text.chars().count() > MAX_COMMAND || text.contains('\0') {
        return Err(EngineError::invalid(format!("Give {what} of 1 to {MAX_COMMAND} characters.")));
    }
    Ok(text.to_owned())
}

fn check_change_args(changes: &[ChangeArg]) -> Result<Vec<Change>> {
    if changes.len() > files::MAX_FILES {
        return Err(EngineError::invalid(format!("A proof run changes at most {} files.", files::MAX_FILES)));
    }
    for c in changes {
        if c.path.is_empty() || c.path.chars().count() > 500 {
            return Err(EngineError::invalid("A path has 1 to 500 characters."));
        }
        if let Content::Text(t) = &c.content
            && t.chars().count() > 1024 * 1024
        {
            return Err(EngineError::invalid(format!("The new text of \"{}\" is larger than 1 MB.", c.path)));
        }
    }
    let raw: Vec<(String, Option<String>)> = changes
        .iter()
        .map(|c| (c.path.clone(), if let Content::Text(t) = &c.content { Some(t.clone()) } else { None }))
        .collect();
    files::check_changes(&raw)
}

fn check(a: &RunArgs) -> Result<Plan> {
    let changes = check_change_args(&a.changes)?;
    let command = check_command(&a.command, "a command")?;
    let ms = a.timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS);
    if !(MIN_TIMEOUT_MS..=MAX_TIMEOUT_MS).contains(&ms) {
        return Err(EngineError::invalid("timeoutMs is from 1000 to 1800000."));
    }
    let browser = match &a.browser {
        None => None,
        Some(b) => {
            if b.serve.is_empty() || b.url.is_empty() || b.url.chars().count() > 2000 {
                return Err(EngineError::invalid("A browser run has a serve command and an address."));
            }
            let url = page::check_proof_url(&b.url)?;
            let given: Vec<String> = match &b.paths {
                Some(p) if !p.is_empty() => p.clone(),
                _ => vec![url.path.clone()],
            };
            if given.len() > MAX_PATHS {
                return Err(EngineError::limit(format!("A browser run looks at most at {MAX_PATHS} pages.")));
            }
            let wait_ms = b.wait_ms.unwrap_or(DEFAULT_WAIT_MS);
            if wait_ms > MAX_WAIT_MS {
                return Err(EngineError::invalid("waitMs is from 0 to 30000."));
            }
            Some(BrowserPlan {
                serve: check_command(&b.serve, "a serve command")?,
                paths: given.iter().map(|p| page::check_page_path(p)).collect::<Result<_>>()?,
                url,
                wait: Duration::from_millis(wait_ms),
            })
        }
    };
    Ok(Plan { changes, command, timeout: Duration::from_millis(ms), browser })
}

// ---------------------------------------------------------------------------
// The state of a run

#[derive(Clone, Serialize)]
struct StepInfo {
    step: &'static str,
    state: &'static str,
    message: Option<String>,
}

use serde::Serialize;

#[derive(Clone, Serialize)]
struct PageInfo {
    path: String,
    name: Option<String>,
    width: u32,
    height: u32,
    console: Vec<String>,
    errors: Vec<String>,
    requests: Vec<RequestInfo>,
}

#[derive(Clone, Serialize)]
struct RequestInfo {
    url: String,
    reason: String,
}

/// What a run tested, as prints: the changed files (the kept hunks on their base), the checks
/// (the command, the dev server and the pages), the project that the copy took, and the
/// programs and environment of the run. A run gets it with its copy; a run with none is history.
#[derive(Clone, Serialize)]
struct Receipt {
    patch: String,
    checks: String,
    base: String,
    toolchain: String,
}

/// A SHA-256 of parts in hex, each part with its length first: no two lists give one print.
pub(crate) struct Print(ring::digest::Context);

impl Print {
    pub(crate) fn new() -> Self {
        Self(ring::digest::Context::new(&ring::digest::SHA256))
    }

    pub(crate) fn part(&mut self, bytes: &[u8]) {
        self.0.update(&(bytes.len() as u64).to_be_bytes());
        self.0.update(bytes);
    }

    pub(crate) fn finish(self) -> String {
        self.0.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect()
    }
}

/// The print of the changes: each path and its new text (or its removal), in the order of paths.
fn patch_print(changes: &[Change]) -> String {
    let mut sorted: Vec<&Change> = changes.iter().collect();
    sorted.sort_by(|a, b| a.rel.cmp(&b.rel));
    let mut print = Print::new();
    for c in sorted {
        print.part(c.rel.as_bytes());
        match &c.content {
            Some(text) => {
                print.part(b"+");
                print.part(text.as_bytes());
            }
            None => print.part(b"-"),
        }
    }
    print.finish()
}

/// The print of the checks of a run: its command, and the dev server and pages of a browser run.
fn checks_print(plan: &Plan) -> String {
    let mut print = Print::new();
    print.part(plan.command.as_bytes());
    if let Some(b) = &plan.browser {
        print.part(b.serve.as_bytes());
        print.part(b.url.href().as_bytes());
        for path in &b.paths {
            print.part(path.as_bytes());
        }
    }
    print.finish()
}

/// The print of the programs and the environment of a run: each variable but the id of the run,
/// and for each tool the real file that the search path of the run finds, with its size and time
/// (an upgrade changes them). No program runs.
fn toolchain_print(env: &[(String, String)], tools: &[&str]) -> String {
    use std::os::unix::ffi::OsStrExt;
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    let mut vars: Vec<&(String, String)> = env.iter().filter(|(k, _)| k != "MOSS_PROOF").collect();
    vars.sort();
    let mut print = Print::new();
    for (k, v) in vars {
        print.part(k.as_bytes());
        print.part(v.as_bytes());
    }
    let path = env.iter().find(|(k, _)| k == "PATH").map_or("", |(_, v)| v.as_str());
    for tool in tools {
        print.part(tool.as_bytes());
        let found = std::env::split_paths(path)
            .map(|dir| dir.join(tool))
            .find(|f| std::fs::metadata(f).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
            .and_then(|f| f.canonicalize().ok())
            .and_then(|real| std::fs::metadata(&real).ok().map(|m| (real, m)));
        match found {
            Some((real, m)) => {
                print.part(real.as_os_str().as_bytes());
                print.part(format!("{}\0{}.{}", m.len(), m.mtime(), m.mtime_nsec()).as_bytes());
            }
            None => print.part(b"-"),
        }
    }
    print.finish()
}

struct RunState {
    changes: Vec<Change>,
    scratch_real: PathBuf,
    state: &'static str,
    steps: Vec<StepInfo>,
    ended: Option<SystemTime>,
    exit_code: Option<i32>,
    signal: Option<String>,
    duration_ms: Option<u64>,
    summary: Option<Summary>,
    message: Option<String>,
    /// True when the command ended by itself (any exit code).
    ran: bool,
    timed_out: bool,
    cancelled: bool,
    out: String,
    pending: String,
    /// The characters of the output that no event carried (a flood).
    skipped: usize,
    batch: bool,
    child: Option<u32>,
    server: Option<u32>,
    server_ended: Option<String>,
    server_done: bool,
    /// True when the run is over and its copy is gone: Moss may remove its folder.
    finished: bool,
    chrome: Option<Arc<cdp::Cdp>>,
    pages: Vec<PageInfo>,
    receipt: Option<Receipt>,
}

struct Run {
    id: String,
    conn: u64,
    repo_id: String,
    /// The real folder of the project.
    root: PathBuf,
    /// `<data>/assist/proof/<id>`
    dir: PathBuf,
    scratch: PathBuf,
    command: String,
    /// The command with the masks, for `proof.get`.
    shown: String,
    /// The prints of the changes and of the checks, for the receipt.
    patch: String,
    checks: String,
    files: usize,
    timeout: Duration,
    browser: Option<BrowserPlan>,
    env: Vec<(String, String)>,
    masker: Arc<Masker>,
    cancel: Cancel,
    started: SystemTime,
    st: Mutex<RunState>,
}

impl Run {
    fn st(&self) -> MutexGuard<'_, RunState> {
        self.st.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn iso(t: SystemTime) -> String {
    enigma_core::time::iso(t)
}

/// "5 minutes", "1 second".
fn minutes(d: Duration) -> String {
    let m = (d.as_secs_f64() / 60.0).round() as u64;
    if m >= 1 {
        return format!("{m} minute{}", if m == 1 { "" } else { "s" });
    }
    let s = (d.as_secs_f64().round() as u64).max(1);
    format!("{s} second{}", if s == 1 { "" } else { "s" })
}

fn signal_name(n: i32) -> String {
    match n {
        libc::SIGHUP => "SIGHUP",
        libc::SIGINT => "SIGINT",
        libc::SIGQUIT => "SIGQUIT",
        libc::SIGILL => "SIGILL",
        libc::SIGABRT => "SIGABRT",
        libc::SIGFPE => "SIGFPE",
        libc::SIGKILL => "SIGKILL",
        libc::SIGBUS => "SIGBUS",
        libc::SIGSEGV => "SIGSEGV",
        libc::SIGPIPE => "SIGPIPE",
        libc::SIGALRM => "SIGALRM",
        libc::SIGTERM => "SIGTERM",
        libc::SIGUSR1 => "SIGUSR1",
        libc::SIGUSR2 => "SIGUSR2",
        other => return format!("SIG{other}"),
    }
    .to_owned()
}

/// The folders to search for a program of the project, for the commands of a run.
fn search_path(home: &Path) -> String {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(&std::env::var_os("PATH").unwrap_or_default())
        .filter(|d| !d.as_os_str().is_empty())
        .collect();
    for extra in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".cargo/bin"),
        home.join("go/bin"),
        home.join(".local/bin"),
        PathBuf::from("/usr/bin"),
    ] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    std::env::join_paths(dirs).map_or_else(|_| "/usr/bin:/bin".to_owned(), |p| p.to_string_lossy().into_owned())
}

/// The environment of the commands of a proof run: the variables that a terminal gets, and no
/// value of the vault, no SSH agent. A run has no terminal and no input, so the tools run once
/// ("CI"), with no colors.
fn proof_env(id: &str, home: &Path) -> Vec<(String, String)> {
    const PASS: &[&str] = &["USER", "LOGNAME", "LANG", "TMPDIR", "__CF_USER_TEXT_ENCODING", "EDITOR", "VISUAL", "XDG_RUNTIME_DIR"];
    let mut env: Vec<(String, String)> = Vec::new();
    for (k, v) in std::env::vars() {
        if PASS.contains(&k.as_str()) || k.starts_with("LC_") {
            env.push((k, v));
        }
    }
    fn set(env: &mut Vec<(String, String)>, k: &str, v: String) {
        env.retain(|(n, _)| n != k);
        env.push((k.to_owned(), v));
    }
    set(&mut env, "HOME", home.to_string_lossy().into_owned());
    if !env.iter().any(|(k, _)| k == "LANG") {
        set(&mut env, "LANG", "en_US.UTF-8".to_owned());
    }
    set(&mut env, "PATH", search_path(home));
    set(&mut env, "TERM", "dumb".to_owned());
    set(&mut env, "CI", "true".to_owned());
    set(&mut env, "NO_COLOR", "1".to_owned());
    set(&mut env, "MOSS_PROOF", id.to_owned());
    env
}

/// One line of a dialog: no line breaks, and at most `max` characters.
fn short(text: &str, max: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > max {
        format!("{}…", line.chars().take(max - 1).collect::<String>())
    } else {
        line
    }
}

fn stop_text(reason: &str) -> String {
    reason.to_owned()
}

// ---------------------------------------------------------------------------
// The service

pub(crate) struct Proofs {
    core: Weak<Core>,
    vault: Arc<dyn Vault>,
    options: Options,
    /// `<data>/assist/proof`
    root: PathBuf,
    runs: Mutex<HashMap<String, Arc<Run>>>,
}

/// Register `proof.run`, `proof.get`, `proof.cancel`, `proof.check` and `proof.shot`.
pub(crate) fn register(r: &mut Registry, core: &Arc<Core>, vault: Arc<dyn Vault>) {
    register_with(r, core, vault, Options::default());
}

pub(crate) fn register_with(r: &mut Registry, core: &Arc<Core>, vault: Arc<dyn Vault>, options: Options) -> Arc<Proofs> {
    let proofs = Arc::new(Proofs {
        core: Arc::downgrade(core),
        vault,
        options,
        root: core.data_dir.join("assist").join("proof"),
        runs: Mutex::new(HashMap::new()),
    });
    {
        let p = proofs.clone();
        // The runs of a project stop when its consent "shell" ends, and when you remove it.
        core.on_repo_closed(move |repo_id, scope| match scope {
            None => {
                p.kill_where(|run| run.repo_id == repo_id, "The project is not open now.");
            }
            Some(Scope::Shell) => {
                p.kill_where(|run| run.repo_id == repo_id, "The consent \"shell\" of the project ended.");
            }
            Some(Scope::Write) => {}
        });
        let p = proofs.clone();
        // The runs of a screen stop when the screen goes.
        core.on_disconnect(move |conn| {
            p.kill_where(|run| run.conn == conn, "The screen of this run went away.");
        });
    }
    {
        // Moss quits: the runs stop, and their scratch copies go.
        let p = proofs.clone();
        core.on_shutdown(move || {
            let p = p.clone();
            Box::pin(async move {
                p.kill_where(|_| true, "Moss stops.");
                for _ in 0..80 {
                    if p.runs().values().all(|r| r.st().state != "running") {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            })
        });
    }
    let p = proofs.clone();
    r.add("proof.run", move |ctx: Ctx, a: RunArgs| {
        let p = p.clone();
        async move { p.run(ctx, a).await }
    });
    let p = proofs.clone();
    r.add("proof.get", move |_ctx: Ctx, a: IdArgs| {
        let p = p.clone();
        async move { p.get(a) }
    });
    let p = proofs.clone();
    r.add("proof.cancel", move |_ctx: Ctx, a: IdArgs| {
        let p = p.clone();
        async move { p.cancel(a) }
    });
    let p = proofs.clone();
    r.add("proof.check", move |ctx: Ctx, a: CheckArgs| {
        let p = p.clone();
        async move { p.check_receipt(ctx, a).await }
    });
    let p = proofs.clone();
    r.add("proof.shot", move |_ctx: Ctx, a: ShotArgs| {
        let p = p.clone();
        async move { p.shot(a).await }
    });
    // What an old run left on the disk goes at the start.
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        let p = proofs.clone();
        handle.spawn(async move { p.sweep().await });
    }
    proofs
}

fn proof_id(id: &str) -> Result<&str> {
    if valid_id("pf", id) { Ok(id) } else { Err(EngineError::invalid("A proof id looks like \"pf_ab12cd34ef56\".")) }
}

impl Proofs {
    fn core(&self) -> Option<Arc<Core>> {
        self.core.upgrade()
    }

    fn runs(&self) -> MutexGuard<'_, HashMap<String, Arc<Run>>> {
        self.runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn find(&self, id: &str) -> Result<Arc<Run>> {
        self.runs().get(id).cloned().ok_or_else(|| EngineError::not_found("No proof run has this id."))
    }

    // ---- the calls ----------------------------------------------------

    async fn run(self: Arc<Self>, ctx: Ctx, a: RunArgs) -> Result<Value> {
        let core = ctx.core.clone();
        if !enigma_core::repos::valid_id(&a.repo_id) {
            return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
        }
        // The consent comes before any dialog or check of the input: no dialog for a call that fails anyway.
        let repo = core.require(&a.repo_id, Scope::Shell)?;
        let plan = check(&a)?;
        if plan.browser.is_some() && (self.options.chrome)().is_none() {
            return Err(EngineError::unavailable("Moss found no Chrome on this computer for the browser run."));
        }
        let root = repo.root.canonicalize().map_err(|_| EngineError::not_found("The folder of this project is missing."))?;
        if core.data_dir.starts_with(&root) {
            return Err(EngineError::invalid("The data folder of Moss is inside this project, so Moss makes no copy of it."));
        }
        // The changes against the project, and the count of its files.
        let (r, changes) = (root.clone(), plan.changes.clone());
        let max = self.options.max_entries;
        let entries = blocking(move || {
            files::check_against_repo(&r, &changes)?;
            Ok(files::count_entries(&r, max))
        })
        .await?;
        if entries > max {
            return Err(EngineError::limit(format!(
                "The project has more than {max} files and folders, so Moss makes no scratch copy of it."
            )));
        }
        self.check_slots(&repo.id)?;
        core.ask(confirm_of(&repo, &plan)).await?;
        // The dialog was open for a while: the consent can be gone.
        core.require(&repo.id, Scope::Shell)?;
        let vault = self.vault.clone();
        let values = blocking(move || Ok(crate::util::vault_values(&*vault))).await?;
        let masker = Arc::new(Masker::new(&values));
        let id = new_id("pf", 12);
        let run = Arc::new(Run {
            conn: ctx.conn.id,
            repo_id: repo.id.clone(),
            root,
            dir: self.root.join(&id),
            scratch: self.root.join(&id).join("repo"),
            shown: masker.mask(&plan.command),
            patch: patch_print(&plan.changes),
            checks: checks_print(&plan),
            command: plan.command,
            files: plan.changes.len(),
            timeout: plan.timeout,
            browser: plan.browser,
            env: proof_env(&id, &core.home),
            masker,
            cancel: Cancel::new(),
            started: SystemTime::now(),
            st: Mutex::new(RunState {
                changes: plan.changes,
                scratch_real: PathBuf::new(),
                state: "running",
                steps: Vec::new(),
                ended: None,
                exit_code: None,
                signal: None,
                duration_ms: None,
                summary: None,
                message: None,
                ran: false,
                timed_out: false,
                cancelled: false,
                out: String::new(),
                pending: String::new(),
                skipped: 0,
                batch: false,
                child: None,
                server: None,
                server_ended: None,
                server_done: false,
                finished: false,
                chrome: None,
                pages: Vec::new(),
                receipt: None,
            }),
            id: id.clone(),
        });
        // The limits hold at the moment that the run takes its place.
        {
            let mut runs = self.runs();
            Self::slots(&runs, &repo.id)?;
            runs.insert(id.clone(), run.clone());
        }
        let p = self.clone();
        tokio::spawn(async move {
            // The caller gets the id first. Then the events of the run come.
            tokio::task::yield_now().await;
            p.sweep().await;
            p.execute(run).await;
        });
        Ok(json!({ "proofId": id }))
    }

    fn get(&self, a: IdArgs) -> Result<Value> {
        let run = self.find(proof_id(&a.proof_id)?)?;
        Ok(json!({ "proof": self.info(&run) }))
    }

    fn cancel(&self, a: IdArgs) -> Result<Value> {
        let run = self.find(proof_id(&a.proof_id)?)?;
        let cancelled = {
            let st = run.st();
            st.state == "running" && !st.cancelled
        };
        if cancelled {
            self.stop(&run, STOPPED);
        }
        Ok(json!({ "cancelled": cancelled }))
    }

    /// Compare the receipt of a run with the change of now: the changes that would be written
    /// (in the form of `proof.run`), the project and the toolchain. "stale" names what changed;
    /// a run with no receipt is not bound to any change.
    async fn check_receipt(&self, ctx: Ctx, a: CheckArgs) -> Result<Value> {
        let run = self.find(proof_id(&a.proof_id)?)?;
        let changes = check_change_args(&a.changes)?;
        let Some(receipt) = run.st().receipt.clone() else {
            return Ok(json!({ "bound": false, "stale": [] }));
        };
        // Moss reads only the projects that are open.
        ctx.core.repos.get(&run.repo_id)?;
        let (root, max, tools) = (run.root.clone(), self.options.max_entries, self.options.tools);
        let env = proof_env(&run.id, &ctx.core.home);
        let (base, toolchain) =
            blocking(move || Ok((files::tree_print(&root, max, &Cancel::new(), STOPPED).ok(), toolchain_print(&env, tools))))
                .await?;
        let mut stale = Vec::new();
        if patch_print(&changes) != receipt.patch {
            stale.push("patch");
        }
        if base.as_deref() != Some(receipt.base.as_str()) {
            stale.push("base");
        }
        if toolchain != receipt.toolchain {
            stale.push("toolchain");
        }
        Ok(json!({ "bound": true, "stale": stale }))
    }

    /// The PNG of a screenshot, in base64.
    async fn shot(&self, a: ShotArgs) -> Result<Value> {
        proof_id(&a.proof_id)?;
        let known = a.name.len() == 10
            && a.name.starts_with("shot-")
            && a.name.ends_with(".png")
            && matches!(a.name.as_bytes()[5], b'1'..=b'5');
        if !known {
            return Err(EngineError::invalid("A screenshot is named shot-1.png to shot-5.png."));
        }
        let run = self.find(&a.proof_id)?;
        let page = run.st().pages.iter().find(|p| p.name.as_deref() == Some(a.name.as_str())).cloned();
        let Some(page) = page else {
            return Err(EngineError::not_found("This proof run has no screenshot with this name."));
        };
        let file = run.dir.join("shots").join(&a.name);
        let png = blocking(move || {
            use std::io::Read;
            use std::os::unix::fs::OpenOptionsExt;
            let mut f = std::fs::OpenOptions::new()
                .read(true)
                .custom_flags(libc::O_NOFOLLOW)
                .open(&file)
                .map_err(|_| EngineError::not_found("The screenshot is gone. Moss keeps screenshots for 24 hours."))?;
            let mut buf = Vec::new();
            f.by_ref().take(MAX_SHOT as u64 + 1).read_to_end(&mut buf)?;
            if buf.len() > MAX_SHOT {
                return Err(EngineError::limit("The screenshot is larger than 4 MB."));
            }
            Ok(buf)
        })
        .await?;
        use base64::Engine;
        Ok(json!({
            "name": a.name,
            "width": page.width,
            "height": page.height,
            "data": base64::engine::general_purpose::STANDARD.encode(png),
        }))
    }

    // ---- limits and stops ---------------------------------------------

    fn slots(runs: &HashMap<String, Arc<Run>>, repo_id: &str) -> Result<()> {
        let running: Vec<&Arc<Run>> = runs.values().filter(|r| r.st().state == "running").collect();
        if running.iter().any(|r| r.repo_id == repo_id) {
            return Err(EngineError::conflict("A proof run of this project runs now. Wait for its result, or stop it."));
        }
        if running.len() >= MAX_RUNNING {
            return Err(EngineError::limit(format!("Moss runs at most {MAX_RUNNING} proof runs at once.")));
        }
        Ok(())
    }

    fn check_slots(&self, repo_id: &str) -> Result<()> {
        Self::slots(&self.runs(), repo_id)
    }

    /// Stop the running runs that match, for example when the consent "shell" ends.
    fn kill_where(&self, matches: impl Fn(&Run) -> bool, reason: &str) -> usize {
        let runs: Vec<Arc<Run>> = self.runs().values().filter(|r| matches(r)).cloned().collect();
        let mut n = 0;
        for run in runs {
            if run.st().state == "running" {
                self.stop(&run, reason);
                n += 1;
            }
        }
        n
    }

    fn stop(&self, run: &Arc<Run>, reason: &str) {
        let (child, server, chrome) = {
            let mut st = run.st();
            if st.state != "running" || st.cancelled {
                return;
            }
            st.cancelled = true;
            st.message = Some(stop_text(reason));
            (st.child, st.server, st.chrome.take())
        };
        run.cancel.cancel();
        for pid in [child, server].into_iter().flatten() {
            stop_group(pid, GRACE, Some(run));
        }
        if let (Some(chrome), Ok(handle)) = (chrome, tokio::runtime::Handle::try_current()) {
            handle.spawn(async move { chrome.close().await });
        }
    }

    // ---- events and output --------------------------------------------

    fn event(&self, run: &Run, data: Value) {
        let Some(core) = self.core() else { return };
        let mut out = json!({ "id": run.id });
        if let (Some(o), Value::Object(d)) = (out.as_object_mut(), data) {
            o.extend(d);
        }
        core.bus.publish("proof.event", out);
    }

    fn output(self: &Arc<Self>, run: &Arc<Run>, text: &str) {
        if text.is_empty() {
            return;
        }
        let schedule = {
            let mut st = run.st();
            st.out.push_str(text);
            if st.out.len() > MAX_OUTPUT {
                let mut at = st.out.len() - MAX_OUTPUT;
                while !st.out.is_char_boundary(at) {
                    at += 1;
                }
                st.out.drain(..at);
            }
            st.pending.push_str(text);
            if st.pending.len() > self.options.max_batch {
                let mut at = st.pending.len() - self.options.max_batch;
                while !st.pending.is_char_boundary(at) {
                    at += 1;
                }
                let dropped: String = st.pending.drain(..at).collect();
                st.skipped += dropped.chars().count();
            }
            !std::mem::replace(&mut st.batch, true)
        };
        if schedule {
            let (p, run) = (self.clone(), run.clone());
            tokio::spawn(async move {
                tokio::time::sleep(BATCH).await;
                p.flush_output(&run);
            });
        }
    }

    fn flush_output(&self, run: &Run) {
        let text = {
            let mut st = run.st();
            st.batch = false;
            if st.pending.is_empty() {
                return;
            }
            let skipped = std::mem::take(&mut st.skipped);
            let pending = std::mem::take(&mut st.pending);
            if skipped > 0 { format!("[Moss left out {skipped} characters of output here]\n{pending}") } else { pending }
        };
        self.event(run, json!({ "kind": "output", "text": text }));
    }

    /// Pipe the output of a child through the masks into the output of the run.
    async fn pump(
        self: Arc<Self>,
        run: Arc<Run>,
        stdout: Option<tokio::process::ChildStdout>,
        stderr: Option<tokio::process::ChildStderr>,
    ) {
        let stream = Arc::new(Mutex::new(MaskStream::new(run.masker.clone())));
        tokio::join!(self.read_one(&run, &stream, stdout), self.read_one(&run, &stream, stderr));
        let rest = stream.lock().unwrap_or_else(|e| e.into_inner()).finish();
        self.output(&run, &rest);
    }

    async fn read_one<R: AsyncRead + Unpin>(self: &Arc<Self>, run: &Arc<Run>, stream: &Arc<Mutex<MaskStream>>, source: Option<R>) {
        let Some(source) = source else { return };
        read_text(source, |text| {
            let masked = stream.lock().unwrap_or_else(|e| e.into_inner()).push(&text);
            self.output(run, &masked);
        })
        .await;
    }

    // ---- the steps -----------------------------------------------------

    /// One step: its events, and its message when it fails. A step does not start after a stop.
    async fn step(self: &Arc<Self>, run: &Arc<Run>, step: &'static str, work: impl std::future::Future<Output = std::result::Result<(), String>>) -> bool {
        let (index, cancelled) = {
            let mut st = run.st();
            if st.cancelled && step != "clean" {
                return false;
            }
            st.steps.push(StepInfo { step, state: "running", message: None });
            (st.steps.len() - 1, st.cancelled)
        };
        let _ = cancelled;
        self.event(run, json!({ "kind": "step", "step": step, "state": "running" }));
        let result = work.await;
        self.flush_output(run);
        match result {
            Ok(()) => {
                run.st().steps[index].state = "done";
                self.event(run, json!({ "kind": "step", "step": step, "state": "done" }));
                true
            }
            Err(error) => {
                let message = {
                    let mut st = run.st();
                    let message = if st.cancelled && step != "clean" {
                        st.message.clone().unwrap_or_else(|| STOPPED.to_owned())
                    } else {
                        error
                    };
                    st.steps[index].state = "failed";
                    st.steps[index].message = Some(message.clone());
                    if step != "clean" && st.message.is_none() {
                        st.message = Some(message.clone());
                    }
                    message
                };
                self.event(run, json!({ "kind": "step", "step": step, "state": "failed", "message": message }));
                false
            }
        }
    }

    async fn execute(self: Arc<Self>, run: Arc<Run>) {
        let mut ready = self.step(&run, "copy", self.clone().copy_repo(run.clone())).await;
        if ready {
            ready = self.step(&run, "apply", self.clone().apply_changes(run.clone())).await;
        }
        if ready {
            self.step(&run, "run", self.clone().run_command(run.clone())).await;
            // The page of the copy, also when tests failed: not after a stop or a time limit.
            let browse = {
                let st = run.st();
                run.browser.is_some() && st.ran && !st.cancelled
            };
            if browse && self.step(&run, "serve", self.clone().serve(run.clone())).await {
                self.step(&run, "browse", self.clone().browse(run.clone())).await;
            }
        }
        self.stop_server(&run).await;
        self.finish(&run);
        self.step(&run, "clean", self.clone().clean(run.clone())).await;
        run.st().finished = true;
        self.forget_ended();
    }

    async fn copy_repo(self: Arc<Self>, run: Arc<Run>) -> std::result::Result<(), String> {
        let (src, dir, scratch, cancel) = (run.root.clone(), run.dir.clone(), run.scratch.clone(), run.cancel.clone());
        let (max, tools, env) = (self.options.max_entries, self.options.tools, run.env.clone());
        // The prints come before the copy: a file that changes in between makes the result out of
        // date, and never the other way round.
        let (real, base, toolchain) = blocking(move || {
            let base = files::tree_print(&src, max, &cancel, STOPPED)?;
            let toolchain = toolchain_print(&env, tools);
            Ok((files::copy_repo(&src, &dir, &scratch, &cancel, STOPPED)?, base, toolchain))
        })
        .await
        .map_err(|e| e.message)?;
        let mut st = run.st();
        st.scratch_real = real;
        st.receipt = Some(Receipt { patch: run.patch.clone(), checks: run.checks.clone(), base, toolchain });
        Ok(())
    }

    async fn apply_changes(self: Arc<Self>, run: Arc<Run>) -> std::result::Result<(), String> {
        let (root, changes) = {
            let mut st = run.st();
            (st.scratch_real.clone(), std::mem::take(&mut st.changes))
        };
        blocking(move || files::apply_changes(&root, &changes)).await.map_err(|e| e.message)
    }

    async fn run_command(self: Arc<Self>, run: Arc<Run>) -> std::result::Result<(), String> {
        let core = self.core().ok_or("Moss stops.")?;
        if core.require(&run.repo_id, Scope::Shell).is_err() {
            return Err("The project has no consent for terminals now.".to_owned());
        }
        let started = std::time::Instant::now();
        let scratch = run.st().scratch_real.clone();
        let mut child = match spawn_sh(&run.command, &scratch, &run.env) {
            Ok(c) => c,
            Err(e) => return Err(format!("The command did not start: {e}")),
        };
        let pid = child.id().unwrap_or(0);
        run.st().child = Some(pid);
        // A stop that came while the program started.
        if run.cancel.is_cancelled() {
            stop_group(pid, GRACE, Some(&run));
        }
        let pump = tokio::spawn(self.clone().pump(run.clone(), child.stdout.take(), child.stderr.take()));
        let status = tokio::select! {
            s = child.wait() => s,
            () = tokio::time::sleep(run.timeout) => {
                run.st().timed_out = true;
                stop_group(pid, GRACE, Some(&run));
                child.wait().await
            }
        };
        // Processes that the command left behind stop with it.
        stop_group(pid, Duration::from_secs(1), None);
        // The output of the program ends with its pipes: a short wait keeps the last text.
        let _ = tokio::time::timeout(Duration::from_secs(5), pump).await;
        self.flush_output(&run);
        let mut st = run.st();
        st.child = None;
        st.duration_ms = Some(started.elapsed().as_millis() as u64);
        let status = status.map_err(|e| format!("The command did not start: {e}"))?;
        use std::os::unix::process::ExitStatusExt;
        st.exit_code = status.code();
        st.signal = status.signal().map(signal_name);
        st.summary = parse_summary(&st.out);
        if st.cancelled {
            return Err(st.message.clone().unwrap_or_else(|| STOPPED.to_owned()));
        }
        if st.timed_out {
            return Err(format!("The command took more than {}. Moss stopped it.", minutes(run.timeout)));
        }
        st.ran = true;
        match (st.exit_code, &st.signal) {
            (Some(0), _) => Ok(()),
            (Some(code), _) => Err(format!("The command ended with code {code}.")),
            (None, signal) => Err(format!("The command stopped with {}.", signal.as_deref().unwrap_or("a signal"))),
        }
    }

    async fn stop_server(self: &Arc<Self>, run: &Arc<Run>) {
        self.stop_browser(run).await;
        let server = run.st().server.take();
        if let Some(pid) = server {
            signal_group(pid, libc::SIGTERM);
            for _ in 0..70 {
                if run.st().server_done {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            // Processes that the server left behind.
            signal_group(pid, libc::SIGKILL);
        }
    }

    fn finish(&self, run: &Arc<Run>) {
        self.flush_output(run);
        let result = {
            let mut st = run.st();
            if st.state != "running" {
                return;
            }
            st.ended = Some(SystemTime::now());
            st.state = if st.cancelled {
                "cancelled"
            } else if st.steps.iter().any(|s| s.state == "failed") {
                "failed"
            } else {
                "done"
            };
            json!({
                "kind": "result",
                "exitCode": st.exit_code,
                "signal": st.signal,
                "durationMs": st.duration_ms,
                "summary": st.summary,
                "state": st.state,
                "message": st.message,
            })
        };
        self.event(run, result);
    }

    async fn clean(self: Arc<Self>, run: Arc<Run>) -> std::result::Result<(), String> {
        let (scratch, dir) = (run.scratch.clone(), run.dir.clone());
        let keep_shots = run.st().pages.iter().any(|p| p.name.is_some());
        blocking(move || {
            remove_tree(&scratch)?;
            remove_tree(&dir.join("chrome"))?;
            // With no screenshot, nothing of the run stays on disk.
            if !keep_shots {
                remove_tree(&dir)?;
            }
            Ok(())
        })
        .await
        .map_err(|e| e.message)
    }

    /// Keep the last ended runs for `proof.get`.
    fn forget_ended(&self) {
        let mut runs = self.runs();
        let mut ended: Vec<(SystemTime, String)> = runs
            .values()
            .filter_map(|r| {
                let st = r.st();
                (st.state != "running").then(|| (st.ended.unwrap_or(SystemTime::UNIX_EPOCH), r.id.clone()))
            })
            .collect();
        ended.sort();
        let extra = ended.len().saturating_sub(self.options.keep_ended);
        for (_, id) in ended.into_iter().take(extra) {
            runs.remove(&id);
        }
    }

    fn info(&self, run: &Run) -> Value {
        let st = run.st();
        json!({
            "id": run.id,
            "repoId": run.repo_id,
            "state": st.state,
            "command": run.shown,
            "files": run.files,
            "steps": st.steps,
            "startedAt": iso(run.started),
            "endedAt": st.ended.map(iso),
            "exitCode": st.exit_code,
            "signal": st.signal,
            "durationMs": st.duration_ms,
            "summary": st.summary,
            "message": st.message,
            "output": st.out,
            "browser": run.browser.as_ref().map(|b| json!({ "url": b.url.href(), "pages": st.pages })),
            "receipt": st.receipt,
        })
    }

    // ---- old runs -----------------------------------------------------

    /// Remove what old runs left: a scratch copy or a Chrome profile (after a crash), and the
    /// screenshots after 24 hours.
    pub(crate) async fn sweep(&self) {
        self.sweep_at(SystemTime::now()).await;
    }

    pub(crate) async fn sweep_at(&self, now: SystemTime) {
        let running: Vec<String> = self.runs().values().filter(|r| !r.st().finished).map(|r| r.id.clone()).collect();
        let root = self.root.clone();
        let done = blocking(move || {
            let Ok(names) = std::fs::read_dir(&root) else { return Ok(()) };
            for entry in names.flatten() {
                let name = entry.file_name().to_string_lossy().into_owned();
                if !valid_id("pf", &name) || running.contains(&name) {
                    continue;
                }
                let dir = entry.path();
                let swept = (|| -> Result<()> {
                    remove_tree(&dir.join("repo"))?;
                    remove_tree(&dir.join("chrome"))?;
                    let old = std::fs::metadata(dir.join("shots"))
                        .and_then(|m| m.modified())
                        .map_or(true, |t| now.duration_since(t).is_ok_and(|age| age > KEEP_SHOTS));
                    if old {
                        remove_tree(&dir)?;
                    }
                    Ok(())
                })();
                if let Err(e) = swept {
                    tracing::warn!(error = %e.message, "could not remove an old proof folder");
                }
            }
            Ok(())
        })
        .await;
        if let Err(e) = done {
            tracing::warn!(error = %e.message, "the sweep of the proof folders failed");
        }
    }
}

// ---------------------------------------------------------------------------
// Helpers

fn confirm_of(repo: &Repo, plan: &Plan) -> Confirm {
    let files = if plan.changes.len() == 1 { "1 changed file".to_owned() } else { format!("{} changed files", plan.changes.len()) };
    let mut lines = vec![
        format!("Try {files} in a scratch copy of \"{}\" and run a command there?", short(&repo.name, 60)),
        String::new(),
        format!("Command: {}", short(&plan.command, 140)),
    ];
    if let Some(b) = &plan.browser {
        lines.push(format!("Dev server: {}", short(&b.serve, 80)));
        lines.push(format!("Page: {}", short(&b.url.href(), 80)));
    }
    lines.extend([
        String::new(),
        "The copy is in the data folder of Moss. The commands run there as your user, as in a terminal. The project does not change.".to_owned(),
    ]);
    Confirm { title: "Run a proof in a scratch copy".into(), message: lines.join("\n"), action: "Run proof".into() }
}

/// Start `/bin/sh -c command` in a process group of its own, with a clean environment and no input.
fn spawn_sh(command: &str, cwd: &Path, env: &[(String, String)]) -> std::io::Result<tokio::process::Child> {
    let mut cmd = tokio::process::Command::new("/bin/sh");
    cmd.arg("-c")
        .arg(command)
        .current_dir(cwd)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k, v)))
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .process_group(0)
        .kill_on_drop(false);
    cmd.spawn()
}

/// Stop a process group: SIGTERM now, SIGKILL after `grace`. With `run`, the SIGKILL comes only
/// while that program is still the command or the server of the run (its number is not free yet).
fn stop_group(pid: u32, grace: Duration, run: Option<&Arc<Run>>) {
    if pid == 0 {
        return;
    }
    signal_group(pid, libc::SIGTERM);
    let run = run.cloned();
    if let Ok(handle) = tokio::runtime::Handle::try_current() {
        handle.spawn(async move {
            tokio::time::sleep(grace).await;
            if run.is_none_or(|r| {
                let st = r.st();
                st.child == Some(pid) || st.server == Some(pid)
            }) {
                signal_group(pid, libc::SIGKILL);
            }
        });
    }
}

fn remove_tree(path: &Path) -> Result<()> {
    match std::fs::remove_dir_all(path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(first) => {
            // A folder without the right to enter or write: make it open, and try again.
            fix_modes(path);
            std::fs::remove_dir_all(path).map_err(|_| EngineError::from(first))
        }
    }
}

fn fix_modes(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let Ok(meta) = std::fs::symlink_metadata(path) else { return };
    if meta.is_dir() {
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700));
        if let Ok(entries) = std::fs::read_dir(path) {
            for e in entries.flatten() {
                fix_modes(&e.path());
            }
        }
    }
}

/// Read a pipe as text. A character that comes in two reads is kept until its end arrives.
async fn read_text(mut source: impl AsyncRead + Unpin, mut sink: impl FnMut(String)) {
    let mut buf = vec![0u8; 16 * 1024];
    let mut carry: Vec<u8> = Vec::new();
    loop {
        match source.read(&mut buf).await {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                carry.extend_from_slice(&buf[..n]);
                let text = take_utf8(&mut carry);
                if !text.is_empty() {
                    sink(text);
                }
            }
        }
    }
    if !carry.is_empty() {
        sink(String::from_utf8_lossy(&carry).into_owned());
    }
}

/// The text at the start of `bytes` (a wrong byte becomes "\u{fffd}"); an unfinished character
/// at the end stays in `bytes`.
fn take_utf8(bytes: &mut Vec<u8>) -> String {
    let mut out = String::new();
    let mut at = 0;
    loop {
        match std::str::from_utf8(&bytes[at..]) {
            Ok(s) => {
                out.push_str(s);
                at = bytes.len();
                break;
            }
            Err(e) => {
                let good = e.valid_up_to();
                out.push_str(std::str::from_utf8(&bytes[at..at + good]).unwrap_or(""));
                at += good;
                match e.error_len() {
                    Some(n) => {
                        out.push('\u{fffd}');
                        at += n;
                    }
                    None => break,
                }
            }
        }
    }
    bytes.drain(..at);
    out
}

#[cfg(test)]
mod tests;
