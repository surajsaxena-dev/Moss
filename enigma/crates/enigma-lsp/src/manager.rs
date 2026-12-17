//! The language servers of Moss.
//!
//! - One server for each repo and language, started when a file of that
//!   language opens, and stopped after 10 minutes with no open file, when the
//!   consent ends and when Moss stops.
//! - The screens never see absolute paths: they send paths of the project, and
//!   Enigma changes each file URL of an answer to a path of the project (uri.rs).
//!   A place outside the project shows only its file name.
//! - A server cannot change files: Moss refuses "workspace/applyEdit". The
//!   editor applies edits (for example a format) and saves them itself.
//! - Diagnostics go to the screens as "lsp.diagnostics" events. Some servers send them by themselves; others
//!   (the one of TypeScript) wait until the client asks, so Moss asks after each change.

use crate::catalog::Recipe;
use crate::discover::{Locator, LocatorOptions};
use crate::install::{Downloader, Installer, InstallerDeps, network_downloader};
use crate::languages;
use crate::rpc::{CANCELLED, Handlers, Rpc, RpcError};
use crate::servers::{
    Blocked, Finder, Launch, Located, ServerSpec, SourceKind, SpawnContext, builtin_servers, locate_server, search_path,
};
use crate::uri::{Mapper, file_url};
use enigma_core::{Core, EngineError, Repo, Result};
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::{Notify, watch};

/// A server with no open file stops after this time.
pub const IDLE: Duration = Duration::from_secs(10 * 60);
/// A server with open files and no use for this time stops too. Its files stay open in Moss.
pub const SLEEP: Duration = Duration::from_secs(30 * 60);
const RETRY: Duration = Duration::from_secs(60);
const MAX_SERVERS: usize = 12;
/// How long Moss waits before it asks a server for its diagnostics: after a file opens, and after you typed.
const AFTER_OPEN: Duration = Duration::from_millis(50);
const AFTER_CHANGE: Duration = Duration::from_millis(350);
const MAX_DIAGNOSTICS: usize = 500;
const INIT_TIME: Duration = Duration::from_secs(120);

/// The requests that go to a server: nothing else does.
pub const LSP_METHODS: [&str; 20] = [
    "textDocument/completion",
    "completionItem/resolve",
    "textDocument/hover",
    "textDocument/signatureHelp",
    "textDocument/definition",
    "textDocument/typeDefinition",
    "textDocument/implementation",
    "textDocument/references",
    "textDocument/documentHighlight",
    "textDocument/documentSymbol",
    "textDocument/formatting",
    "textDocument/rangeFormatting",
    "textDocument/codeAction",
    "codeAction/resolve",
    "textDocument/prepareRename",
    "textDocument/rename",
    "textDocument/prepareCallHierarchy",
    "callHierarchy/incomingCalls",
    "callHierarchy/outgoingCalls",
    "workspace/symbol",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Consents {
    pub write: bool,
    pub shell: bool,
}

impl Consents {
    pub fn of(repo: &Repo) -> Self {
        Self { write: repo.write, shell: repo.shell }
    }
}

/// What the host may set: other servers, other recipes, another place to download from, the node and the
/// compiler of TypeScript that the app brings. The tests use the first ones.
#[derive(Default)]
pub struct LspOptions {
    /// More servers, tried before the built-in ones. For tests: a fake server.
    pub extra_servers: Vec<ServerSpec>,
    /// Other recipes than the ones of the catalog. For tests.
    pub recipes: Option<Vec<Recipe>>,
    /// Where a download comes from. For tests.
    pub download: Option<Downloader>,
    /// Where servers are looked for. For tests.
    pub locator: Option<Arc<Locator>>,
    /// The Node.js that the app brings. The servers that are scripts of npm run with it.
    pub node: Option<PathBuf>,
    /// The native compiler of TypeScript (`tsc` of TypeScript 7) that the app brings.
    pub tsc: Option<PathBuf>,
    /// The most bytes that an unpacked archive may have, and the most files.
    pub max_unpack_bytes: Option<u64>,
    pub max_unpack_files: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum State {
    Starting,
    Ready,
    Failed,
    Stopped,
}

impl State {
    pub fn as_str(self) -> &'static str {
        match self {
            State::Starting => "starting",
            State::Ready => "ready",
            State::Failed => "failed",
            State::Stopped => "stopped",
        }
    }

    fn running(self) -> bool {
        matches!(self, State::Starting | State::Ready)
    }
}

#[derive(Clone)]
enum Boot {
    Starting,
    Ready,
    Failed(String),
}

/// A process of a server, and the way to talk to it.
struct Run {
    rpc: Arc<Rpc>,
    kill: Arc<Notify>,
    exited: watch::Receiver<bool>,
    pid: Option<u32>,
}

/// How long a server has to end after "shutdown" and "exit", before it gets SIGTERM, and after SIGTERM before SIGKILL.
const EXIT_TIME: Duration = Duration::from_millis(500);
const TERM_TIME: Duration = Duration::from_secs(5);

impl Run {
    /// SIGKILL, at once.
    fn kill(&self) {
        self.rpc.close("The language server stopped.");
        self.kill.notify_one();
    }

    fn has_ended(&self) -> bool {
        *self.exited.borrow()
    }

    /// SIGTERM, when the process is still there.
    fn terminate(&self) {
        if let Some(pid) = self.pid.and_then(|pid| i32::try_from(pid).ok())
            && !self.has_ended()
        {
            // SAFETY: `kill` with a process id and a signal has no other requirement. The process is our child
            // and has not ended, so its id is still its own.
            unsafe {
                libc::kill(pid, libc::SIGTERM);
            }
        }
    }

    async fn ends_within(&self, time: Duration) -> bool {
        let mut exited = self.exited.clone();
        tokio::time::timeout(time, exited.wait_for(|gone| *gone)).await.is_ok()
    }

    /// A polite end first: "shutdown", then "exit". After 0.5 s SIGTERM, and after 5 s more SIGKILL.
    async fn stop_politely(&self) {
        let _ = self.rpc.request("shutdown", Value::Null, Duration::from_secs(2)).await;
        self.rpc.notify("exit", Value::Null);
        if self.ends_within(EXIT_TIME).await {
            return;
        }
        self.terminate();
        if self.ends_within(TERM_TIME).await {
            return;
        }
        self.kill();
    }
}

struct Doc {
    version: i64,
    text: String,
    language_id: String,
    refs: u32,
}

/// What a server found in a file: what it sent by itself, and what it said when Moss asked.
#[derive(Default)]
struct Problems {
    sent: Vec<Value>,
    asked: Vec<Value>,
}

impl Problems {
    /// Both, and each problem once: a server can do both.
    fn all(&self) -> Vec<Value> {
        let new = |d: &&Value| !self.sent.iter().any(|s| s["range"] == d["range"] && s["message"] == d["message"]);
        self.sent.iter().chain(self.asked.iter().filter(new)).take(MAX_DIAGNOSTICS).cloned().collect()
    }
}

struct Inner {
    state: State,
    message: Option<String>,
    launch: Launch,
    run: Option<Arc<Run>>,
    /// The number of the start: what an old process says or does after a new start does not count.
    epoch: u64,
    ready: watch::Receiver<Boot>,
    docs: HashMap<String, Doc>,
    diagnostics: HashMap<String, Problems>,
    /// The server gives its diagnostics only when Moss asks for them.
    waits_for_ask: bool,
    /// The number of the last round of questions: an older round ends.
    round: u64,
    last_used: Instant,
    started_at: String,
    stderr_bytes: usize,
    failed_at: Option<Instant>,
}

pub struct Server {
    key: String,
    spec: ServerSpec,
    repo_id: String,
    repo_name: String,
    root: PathBuf,
    inner: Mutex<Inner>,
}

impl Server {
    fn lock(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn uri_of(&self, path: &str) -> String {
        file_url(&self.root.join(path))
    }

    fn mapper(&self) -> Mapper<'_> {
        Mapper { root: &self.root }
    }

    fn did_open(&self, rpc: &Rpc, path: &str, doc: &Doc) {
        rpc.notify(
            "textDocument/didOpen",
            json!({ "textDocument": { "uri": self.uri_of(path), "languageId": doc.language_id, "version": doc.version, "text": doc.text } }),
        );
    }
}

/// What a running server is, for the tests and the logs.
#[derive(Debug, Clone)]
pub struct ServerInfo {
    pub repo_id: String,
    pub server: String,
    pub pid: Option<u32>,
    pub state: &'static str,
    pub files: usize,
    pub started_at: String,
}

enum Found {
    Launch(Box<ServerSpec>, Box<Launch>),
    Blocked(Box<ServerSpec>, Blocked),
}

pub struct Manager {
    core: Arc<Core>,
    specs: Vec<ServerSpec>,
    recipes: Arc<Vec<Recipe>>,
    locator: Arc<Locator>,
    installer: Arc<Installer>,
    node: Option<PathBuf>,
    tsc: Option<PathBuf>,
    servers: Mutex<HashMap<String, Arc<Server>>>,
    /// What a spec started with, for a few seconds, so that a status of 30 languages stays cheap.
    located: Mutex<HashMap<String, (Instant, Option<Located>)>>,
    timer: AtomicBool,
}

fn unavailable(message: impl Into<String>) -> EngineError {
    EngineError::unavailable(message)
}

fn denied_write(repo_id: &str) -> EngineError {
    EngineError::denied("Allow changes first. Language servers work in repos that allow changes.")
        .with_details(json!({ "consent": "needed", "scope": "write", "repoId": repo_id }))
}

fn denied_shell(label: &str, repo_id: &str) -> EngineError {
    EngineError::denied(format!("{label} can run code of the repo. Allow terminals for this repo first."))
        .with_details(json!({ "consent": "needed", "scope": "shell", "repoId": repo_id }))
}

/// A text as JavaScript's String() writes it, for the fields of a diagnostic.
fn js_string(v: &Value) -> String {
    match v {
        Value::Null => String::new(),
        Value::String(s) => s.clone(),
        Value::Array(items) => items.iter().map(js_string).collect::<Vec<_>>().join(","),
        Value::Object(_) => "[object Object]".into(),
        other => other.to_string(),
    }
}

fn is_position(v: &Value) -> bool {
    v["line"].is_u64() && v["character"].is_u64()
}

fn clean_diagnostic(raw: &Value) -> Option<Value> {
    let range = &raw["range"];
    if !(is_position(&range["start"]) && is_position(&range["end"])) {
        return None;
    }
    Some(json!({
        "range": { "start": range["start"], "end": range["end"] },
        "severity": if raw["severity"].is_number() { raw["severity"].clone() } else { json!(1) },
        "message": js_string(&raw["message"]).chars().take(2000).collect::<String>(),
        "source": raw["source"].as_str().map(|s| s.chars().take(60).collect::<String>()),
        "code": if raw["code"].is_null() { Value::Null } else { Value::String(js_string(&raw["code"]).chars().take(60).collect()) },
    }))
}

fn signal_name(signal: i32) -> String {
    match signal {
        1 => "SIGHUP".into(),
        2 => "SIGINT".into(),
        6 => "SIGABRT".into(),
        9 => "SIGKILL".into(),
        11 => "SIGSEGV".into(),
        13 => "SIGPIPE".into(),
        15 => "SIGTERM".into(),
        n => format!("signal {n}"),
    }
}

fn exit_text(status: &std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    match (status.signal(), status.code()) {
        (Some(s), _) => signal_name(s),
        (None, Some(c)) => c.to_string(),
        (None, None) => "unknown".into(),
    }
}

impl Manager {
    pub fn new(core: &Arc<Core>, options: LspOptions) -> Arc<Self> {
        let locator = options.locator.unwrap_or_else(|| {
            Arc::new(Locator::new(LocatorOptions {
                user_home: core.home.clone(),
                home: core.data_dir.clone(),
                ..Default::default()
            }))
        });
        let recipes = Arc::new(options.recipes.unwrap_or_else(|| crate::catalog::recipes().to_vec()));
        let mut specs = options.extra_servers;
        specs.extend(builtin_servers());
        let installer = Installer::new(InstallerDeps {
            core: core.clone(),
            locator: locator.clone(),
            recipes: recipes.clone(),
            download: options.download.unwrap_or_else(network_downloader),
            max_unpack_bytes: options.max_unpack_bytes.unwrap_or(2 * 1024 * 1024 * 1024),
            max_unpack_files: options.max_unpack_files.unwrap_or(50_000),
        });
        Arc::new(Self {
            core: core.clone(),
            specs,
            recipes,
            locator,
            installer,
            node: options.node,
            tsc: options.tsc,
            servers: Mutex::new(HashMap::new()),
            located: Mutex::new(HashMap::new()),
            timer: AtomicBool::new(false),
        })
    }

    fn servers(&self) -> MutexGuard<'_, HashMap<String, Arc<Server>>> {
        self.servers.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn snapshot(&self) -> Vec<Arc<Server>> {
        self.servers().values().cloned().collect()
    }

    fn publish_state(&self, server: &Server, state: &str, message: Option<&str>) {
        self.core.bus.publish(
            "lsp.state",
            json!({ "repoId": server.repo_id, "server": server.spec.id, "state": state, "message": message }),
        );
    }

    // ---- Finding servers ---------------------------------------------------------------------------

    /// How a spec starts on this computer now. A short memory, cleared by an install. It reads folders.
    fn locate(&self, spec: &ServerSpec) -> Option<Located> {
        {
            let cache = self.located.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, value)) = cache.get(&spec.id)
                && at.elapsed() < Duration::from_secs(5)
            {
                return value.clone();
            }
        }
        let shell_dirs = search_path(&self.locator.user_home);
        let finder = Finder {
            loc: &self.locator,
            shell_dirs: &shell_dirs,
            recipes: &self.recipes,
            node: self.node.as_deref(),
            tsc: self.tsc.as_deref(),
        };
        let value = locate_server(spec, &finder);
        self.located.lock().unwrap_or_else(|e| e.into_inner()).insert(spec.id.clone(), (Instant::now(), value.clone()));
        value
    }

    fn forget(&self) {
        self.located.lock().unwrap_or_else(|e| e.into_inner()).clear();
        self.locator.forget();
    }

    /// The first server on this computer for a language, or the first one that waits for a Java or a Node.
    fn spec_for(&self, language: &str) -> Option<Found> {
        let mut blocked: Option<Found> = None;
        for spec in self.specs.iter().filter(|s| s.language == language) {
            match self.locate(spec) {
                None => {}
                Some(Located::Launch(launch)) => return Some(Found::Launch(Box::new(spec.clone()), launch)),
                Some(Located::Blocked(b)) if blocked.is_none() => {
                    blocked = Some(Found::Blocked(Box::new(spec.clone()), b));
                }
                Some(Located::Blocked(_)) => {}
            }
        }
        blocked
    }

    async fn spec_for_async(self: &Arc<Self>, language: &str) -> Option<Found> {
        let (this, language) = (self.clone(), language.to_owned());
        tokio::task::spawn_blocking(move || this.spec_for(&language)).await.ok().flatten()
    }

    pub fn recipe(&self, id: &str) -> Option<&Recipe> {
        self.recipes.iter().find(|r| r.id == id)
    }

    /// The kind of this computer for a download: "darwin-arm64".
    pub fn target(&self) -> String {
        self.locator.target()
    }

    /// The version of a recipe that is installed, or None.
    pub fn installed_version(&self, id: &str) -> Option<String> {
        self.locator.installed(id).map(|i| i.version)
    }

    /// The folder of a recipe that is installed, or None.
    pub fn installed_dir(&self, id: &str) -> Option<PathBuf> {
        self.locator.installed(id).map(|i| i.dir)
    }

    /// The folders of the programs of this computer: the ones of the shell, then the usual ones.
    pub fn program_dirs(&self) -> Vec<PathBuf> {
        let mut dirs = search_path(&self.locator.user_home);
        for d in self.locator.extra_dirs() {
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
        dirs
    }

    fn offer_of(&self, recipe: &Recipe) -> Value {
        json!({
            "id": recipe.id,
            "label": recipe.label,
            "version": recipe.version,
            "license": recipe.license,
            "homepage": recipe.homepage,
            "sizeMB": recipe.size_mb(&self.locator.target()),
            "via": if recipe.source == crate::catalog::Source::Npm { "npm" } else { "download" },
            "installing": self.installer.busy(&recipe.id),
        })
    }

    /// The recipe that gets a server for a language here, or None: the first spec with a recipe that has a download for this computer.
    fn offer_for(&self, language: &str) -> Value {
        let target = self.locator.target();
        for spec in self.specs.iter().filter(|s| s.language == language) {
            let Some(recipe) = spec.recipe.as_deref().and_then(|id| self.recipe(id)) else { continue };
            if recipe.is_archive() && recipe.artifact_for(&target).is_none() {
                continue;
            }
            return self.offer_of(recipe);
        }
        Value::Null
    }

    fn hint_for(&self, language: &str) -> Value {
        self.specs
            .iter()
            .filter(|s| s.language == language)
            .find_map(|s| s.hint.clone())
            .map_or(Value::Null, Value::String)
    }

    // ---- Status ----------------------------------------------------------------------------------------

    /// Which servers are on this computer, and which ones run for a repo. It reads folders, so it runs apart.
    pub async fn status(self: &Arc<Self>, repo: &Repo) -> Result<Vec<Value>> {
        let (this, repo) = (self.clone(), repo.clone());
        tokio::task::spawn_blocking(move || this.status_now(&repo))
            .await
            .map_err(|_| EngineError::internal("The status stopped."))
    }

    fn status_now(&self, repo: &Repo) -> Vec<Value> {
        let consents = Consents::of(repo);
        languages::all()
            .iter()
            .map(|def| {
                let language = def.id.as_str();
                let label = def.label.as_str();
                match self.spec_for(language) {
                    None => json!({
                        "language": language, "languageLabel": label, "server": null, "label": null,
                        "runsRepoCode": false, "needs": null, "state": "off",
                        "message": "No language server for this language is on this computer.",
                        "found": null, "install": self.offer_for(language), "runtime": null,
                        "hint": self.hint_for(language),
                    }),
                    Some(Found::Blocked(spec, Blocked::Java { min, have, message, .. })) => {
                        let jre = self.recipe("temurin-jre21").map(|r| self.offer_of(r));
                        json!({
                            "language": language, "languageLabel": label, "server": spec.id, "label": spec.label,
                            "runsRepoCode": spec.runs_repo_code, "needs": null, "state": "off", "message": message,
                            "found": null, "install": null,
                            "runtime": { "min": min, "have": have, "offer": jre },
                            "hint": null,
                        })
                    }
                    Some(Found::Blocked(spec, Blocked::Node { message, .. })) => json!({
                        "language": language, "languageLabel": label, "server": spec.id, "label": spec.label,
                        "runsRepoCode": spec.runs_repo_code, "needs": null, "state": "off", "message": message,
                        "found": null, "install": null, "runtime": null, "hint": "brew install node",
                    }),
                    Some(Found::Launch(spec, launch)) => {
                        let key = format!("{}:{}", repo.id, spec.id);
                        let (state, message) = match self.servers().get(&key) {
                            Some(s) => {
                                let inner = s.lock();
                                let state = if inner.state == State::Stopped { "off" } else { inner.state.as_str() };
                                (state, inner.message.clone())
                            }
                            None => ("off", None),
                        };
                        let needs = if !consents.write {
                            json!("write")
                        } else if spec.runs_repo_code && !consents.shell {
                            json!("shell")
                        } else {
                            Value::Null
                        };
                        json!({
                            "language": language, "languageLabel": label, "server": spec.id, "label": spec.label,
                            "runsRepoCode": spec.runs_repo_code, "needs": needs, "state": state, "message": message,
                            "found": {
                                "source": launch.source.as_str(),
                                "from": launch.from,
                                "version": launch.version,
                                "recipe": if launch.source == SourceKind::Installed { json!(spec.recipe) } else { Value::Null },
                            },
                            "install": null, "runtime": null, "hint": null,
                        })
                    }
                }
            })
            .collect()
    }

    // ---- Install and uninstall ------------------------------------------------------------------------

    /// Get a server for the user. The call that asks for it has shown the dialog already.
    pub async fn install(self: &Arc<Self>, id: &str) -> Result<Value> {
        let done = self.installer.install(id).await;
        self.forget();
        // A server that failed to start because it was not here may start now.
        for s in self.snapshot() {
            let mut inner = s.lock();
            if inner.state == State::Failed {
                inner.failed_at = None;
            }
        }
        let done = done?;
        Ok(json!({ "id": done.id, "version": done.version }))
    }

    /// Remove what Moss installed, and stop the servers that run from it.
    pub fn uninstall(&self, id: &str) -> bool {
        for s in self.snapshot() {
            if s.spec.recipe.as_deref() == Some(id) {
                self.stop(&s.key);
            }
        }
        let done = self.installer.uninstall(id);
        self.forget();
        done
    }

    /// What Moss installed.
    pub fn installed(&self) -> Vec<Value> {
        self.recipes
            .iter()
            .filter_map(|r| {
                let (found, at) = self.installer.info(&r.id)?;
                Some(json!({ "id": r.id, "version": found.version, "installedAt": at }))
            })
            .collect()
    }

    // ---- Starting a server -----------------------------------------------------------------------------

    /// Find or start the server for a file. Fails when the consents do not allow it.
    async fn server_for(self: &Arc<Self>, repo: &Repo, path: &str, consents: Consents) -> Result<(Arc<Server>, String)> {
        let Some((language, language_id)) = languages::language_of(path) else {
            return Err(unavailable("Moss has no language server for this kind of file."));
        };
        let found = self.spec_for_async(language).await;
        let (spec, launch) = match found {
            None => {
                return Err(unavailable("No language server for this language is on this computer.")
                    .with_details(json!({ "language": language })));
            }
            Some(Found::Blocked(_, b)) => {
                let details = match &b {
                    Blocked::Java { min, .. } => json!({ "language": language, "runtime": "java", "min": min }),
                    Blocked::Node { .. } => json!({ "language": language, "runtime": "node" }),
                };
                return Err(unavailable(b.message()).with_details(details));
            }
            Some(Found::Launch(spec, launch)) => (*spec, *launch),
        };
        if !consents.write {
            return Err(denied_write(&repo.id));
        }
        if spec.runs_repo_code && !consents.shell {
            return Err(denied_shell(&spec.label, &repo.id));
        }
        let key = format!("{}:{}", repo.id, spec.id);
        let existing = self.servers().get(&key).cloned();
        if let Some(server) = &existing {
            let inner = server.lock();
            if inner.state == State::Failed && inner.failed_at.is_some_and(|at| at.elapsed() < RETRY) {
                return Err(unavailable(inner.message.clone().unwrap_or_else(|| "The language server did not start.".into())));
            }
        }
        let server = self.start(repo, &spec, launch);
        server.lock().last_used = Instant::now();
        Ok((server, language_id.to_owned()))
    }

    /// Stop the server that was used least recently, when there are too many.
    fn make_room(&self, key: &str) {
        let running: Vec<Arc<Server>> = self.snapshot().into_iter().filter(|s| s.key != key && s.lock().state.running()).collect();
        if running.len() >= MAX_SERVERS
            && let Some(oldest) = running.iter().min_by_key(|s| s.lock().last_used)
        {
            self.stop(&oldest.key.clone());
        }
    }

    fn start(self: &Arc<Self>, repo: &Repo, spec: &ServerSpec, launch: Launch) -> Arc<Server> {
        let key = format!("{}:{}", repo.id, spec.id);
        self.make_room(&key);
        let (tx, rx) = watch::channel(Boot::Starting);
        let server = {
            let mut servers = self.servers();
            servers
                .entry(key.clone())
                .or_insert_with(|| {
                    Arc::new(Server {
                        key: key.clone(),
                        spec: spec.clone(),
                        repo_id: repo.id.clone(),
                        repo_name: repo.name.clone(),
                        root: repo.root.clone(),
                        inner: Mutex::new(Inner {
                            state: State::Stopped,
                            message: None,
                            launch: launch.clone(),
                            run: None,
                            epoch: 0,
                            ready: rx.clone(),
                            docs: HashMap::new(),
                            diagnostics: HashMap::new(),
                            waits_for_ask: false,
                            round: 0,
                            last_used: Instant::now(),
                            started_at: enigma_core::time::now_iso(),
                            stderr_bytes: 0,
                            failed_at: None,
                        }),
                    })
                })
                .clone()
        };
        let (epoch, old) = {
            let mut inner = server.lock();
            // Another call started it while this one waited: there is one process for a server.
            if inner.state.running() {
                return server.clone();
            }
            inner.epoch += 1;
            inner.state = State::Starting;
            inner.message = None;
            inner.launch = launch;
            inner.ready = rx;
            inner.diagnostics.clear();
            inner.last_used = Instant::now();
            inner.started_at = enigma_core::time::now_iso();
            inner.stderr_bytes = 0;
            inner.failed_at = None;
            (inner.epoch, inner.run.take())
        };
        if let Some(old) = old {
            old.kill();
        }
        self.ensure_timer();
        tokio::spawn(self.clone().boot(server.clone(), epoch, tx));
        server
    }

    fn ensure_timer(self: &Arc<Self>) {
        if self.timer.swap(true, Ordering::AcqRel) {
            return;
        }
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_secs(60));
            tick.tick().await;
            loop {
                tick.tick().await;
                let Some(manager) = weak.upgrade() else { return };
                manager.stop_idle(IDLE);
                for s in manager.snapshot() {
                    let sleepy = {
                        let inner = s.lock();
                        inner.state == State::Ready && inner.last_used.elapsed() >= SLEEP
                    };
                    if sleepy {
                        manager.sleep(&s);
                    }
                }
            }
        });
    }

    fn env_of(&self, spec: &ServerSpec, launch: &Launch) -> Vec<(String, String)> {
        let mut env: Vec<(String, String)> = Vec::new();
        let set = |env: &mut Vec<(String, String)>, k: &str, v: String| {
            env.retain(|(name, _)| name != k);
            env.push((k.to_owned(), v));
        };
        let path: Vec<String> = launch
            .path_prefix
            .iter()
            .cloned()
            .chain(search_path(&self.locator.user_home))
            .map(|p| p.to_string_lossy().into_owned())
            .collect();
        set(&mut env, "PATH", path.join(":"));
        set(&mut env, "HOME", self.locator.user_home.to_string_lossy().into_owned());
        set(&mut env, "LANG", std::env::var("LANG").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "en_US.UTF-8".into()));
        set(&mut env, "TMPDIR", std::env::var("TMPDIR").ok().filter(|v| !v.is_empty()).unwrap_or_else(|| "/tmp".into()));
        for name in &spec.pass_env {
            if let Some(v) = std::env::var(name).ok().filter(|v| !v.is_empty()) {
                set(&mut env, name, v);
            }
        }
        for (k, v) in spec.env.iter().chain(launch.env.iter()) {
            set(&mut env, k, v.clone());
        }
        env
    }

    async fn boot(self: Arc<Self>, server: Arc<Server>, epoch: u64, tx: watch::Sender<Boot>) {
        match self.boot_inner(&server, epoch).await {
            Ok(()) => {
                let _ = tx.send(Boot::Ready);
            }
            Err(None) => {
                // Stopped while it started: nothing failed.
                let _ = tx.send(Boot::Failed("The language server stopped.".into()));
            }
            Err(Some(reason)) => {
                let message: String =
                    format!("{} did not start: {reason}", server.spec.label).chars().take(500).collect();
                let run = {
                    let mut inner = server.lock();
                    if inner.epoch != epoch || inner.state == State::Stopped {
                        None
                    } else {
                        inner.state = State::Failed;
                        inner.failed_at = Some(Instant::now());
                        inner.message = Some(message.clone());
                        inner.run.take()
                    }
                };
                if let Some(run) = run {
                    run.kill();
                    tracing::debug!(server = %server.spec.id, stderr_bytes = server.lock().stderr_bytes, "a language server did not start");
                    self.publish_state(&server, "failed", Some(&message));
                }
                let _ = tx.send(Boot::Failed(message));
            }
        }
    }

    /// Start the process, and tell it "initialize". Err(None): it was stopped meanwhile. Err(Some): why it did not start.
    async fn boot_inner(self: &Arc<Self>, server: &Arc<Server>, epoch: u64) -> std::result::Result<(), Option<String>> {
        let launch = server.lock().launch.clone();
        let spec = &server.spec;
        let ctx = SpawnContext { home: self.core.data_dir.clone(), repo_id: server.repo_id.clone() };
        if let Some(prepare) = launch.prepare.clone() {
            let ctx = ctx.clone();
            let made = tokio::task::spawn_blocking(move || prepare(&ctx)).await;
            if !matches!(made, Ok(Ok(()))) {
                return Err(Some("Moss could not make the folders of the server.".into()));
            }
        }
        let args = (launch.args)(&ctx);
        let mut child = tokio::process::Command::new(&launch.file)
            .args(args)
            .current_dir(&server.root)
            .env_clear()
            .envs(self.env_of(spec, &launch))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| Some(e.to_string()))?;
        let pid = child.id();
        let (Some(stdin), Some(stdout), Some(mut stderr)) = (child.stdin.take(), child.stdout.take(), child.stderr.take()) else {
            return Err(Some("The pipes of the server did not open.".into()));
        };
        // What the server says on its error stream is not kept: only how much, for the logs.
        let counted = Arc::downgrade(server);
        tokio::spawn(async move {
            let mut buf = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                let Some(server) = counted.upgrade() else { return };
                let mut inner = server.lock();
                inner.stderr_bytes = inner.stderr_bytes.saturating_add(n);
            }
        });

        let settings = launch.settings.clone().or_else(|| spec.settings.clone());
        let weak = Arc::downgrade(server);
        let weak2 = weak.clone();
        let manager = Arc::downgrade(self);
        let manager2 = manager.clone();
        let manager3 = manager.clone();
        let root = server.root.clone();
        let handlers = Handlers {
            on_notify: Box::new(move |method, params| {
                if let (Some(server), Some(manager)) = (weak.upgrade(), manager.upgrade()) {
                    manager.on_notify(&server, epoch, method, params);
                }
            }),
            on_request: Box::new(move |method, params| {
                let Some(server) = weak2.upgrade() else { return Value::Null };
                if method == "workspace/diagnostic/refresh"
                    && let Some(manager) = manager3.upgrade()
                {
                    manager.ask_problems(&server, None, AFTER_CHANGE);
                }
                on_request(&server, settings.as_ref(), &root, method, &params)
            }),
        };
        let rpc = Rpc::spawn(stdout, stdin, handlers);
        let kill = Arc::new(Notify::new());
        let (exit_tx, exit_rx) = watch::channel(false);
        let run = Arc::new(Run { rpc: rpc.clone(), kill: kill.clone(), exited: exit_rx, pid });
        {
            let weak = Arc::downgrade(server);
            let rpc = rpc.clone();
            tokio::spawn(async move {
                // The task owns the child: it waits for its end, or kills it when it is told to.
                let status = tokio::select! {
                    status = child.wait() => status.ok(),
                    () = kill.notified() => {
                        let _ = child.start_kill();
                        child.wait().await.ok();
                        None
                    }
                };
                rpc.close("The language server stopped.");
                let _ = exit_tx.send(true);
                if let (Some(status), Some(server), Some(manager)) = (status, weak.upgrade(), manager2.upgrade()) {
                    manager.on_exit(&server, epoch, &status);
                }
            });
        }
        {
            let mut inner = server.lock();
            if inner.epoch != epoch || inner.state != State::Starting {
                drop(inner);
                run.kill();
                return Err(None);
            }
            inner.run = Some(run.clone());
        }
        let init = rpc
            .request("initialize", self.initialize_params(server), INIT_TIME)
            .await
            .map_err(|e| Some(e.message))?;
        rpc.notify("initialized", json!({}));
        {
            let mut inner = server.lock();
            if inner.epoch != epoch || inner.state != State::Starting {
                return Err(None);
            }
            inner.state = State::Ready;
            inner.message = None;
            inner.waits_for_ask = init["capabilities"]["diagnosticProvider"].is_object();
            // Files that opened during the start.
            for (path, doc) in &inner.docs {
                server.did_open(&rpc, path, doc);
            }
        }
        self.publish_state(server, "ready", None);
        self.ask_problems(server, None, AFTER_OPEN);
        Ok(())
    }

    /// Ask a server that does not send its diagnostics by itself: for the file that changed first, then for the
    /// other open ones, because a change in one file can make or mend a problem in another.
    fn ask_problems(self: &Arc<Self>, server: &Arc<Server>, first: Option<&str>, after: Duration) {
        let (epoch, round, mut paths) = {
            let mut inner = server.lock();
            if !inner.waits_for_ask || inner.docs.is_empty() {
                return;
            }
            inner.round += 1;
            (inner.epoch, inner.round, inner.docs.keys().cloned().collect::<Vec<_>>())
        };
        paths.sort_by_key(|p| Some(p.as_str()) != first);
        let (manager, server) = (self.clone(), server.clone());
        // The way to the server, while this round is the last one and the file is open.
        let way = move |server: &Server, path: &str| {
            let inner = server.lock();
            let now = inner.epoch == epoch && inner.round == round && inner.state == State::Ready;
            inner.run.as_ref().filter(|_| now).map(|run| inner.docs.contains_key(path).then(|| run.rpc.clone()))
        };
        tokio::spawn(async move {
            tokio::time::sleep(after).await;
            for path in paths {
                for _ in 0..4 {
                    let Some(open) = way(&server, &path) else { return };
                    let Some(rpc) = open else { break };
                    let answer = rpc
                        .request("textDocument/diagnostic", json!({ "textDocument": { "uri": server.uri_of(&path) } }), Duration::from_secs(30))
                        .await;
                    if way(&server, &path).is_none() {
                        return;
                    }
                    match answer {
                        Ok(report) => {
                            if let Some(items) = report["items"].as_array() {
                                manager.found(&server, epoch, &path, items, true);
                            }
                            break;
                        }
                        // The server is at work on another text: ask again in a moment.
                        Err(RpcError { code: -32802 | -32801, .. }) => tokio::time::sleep(Duration::from_millis(500)).await,
                        Err(_) => break,
                    }
                }
            }
        });
    }

    /// Keep what a server found in a file, and tell the screens.
    fn found(&self, server: &Server, epoch: u64, path: &str, items: &[Value], asked: bool) {
        let list: Vec<Value> = items.iter().take(MAX_DIAGNOSTICS).filter_map(clean_diagnostic).collect();
        let all = {
            let mut inner = server.lock();
            if inner.epoch != epoch {
                return;
            }
            let found = inner.diagnostics.entry(path.to_owned()).or_default();
            *(if asked { &mut found.asked } else { &mut found.sent }) = list;
            found.all()
        };
        self.core.bus.publish("lsp.diagnostics", json!({ "repoId": server.repo_id, "path": path, "diagnostics": all }));
    }

    fn initialize_params(&self, server: &Server) -> Value {
        let root_uri = file_url(&server.root);
        json!({
            "processId": std::process::id(),
            "clientInfo": { "name": "Moss" },
            "rootUri": root_uri,
            "rootPath": server.root.to_string_lossy(),
            "workspaceFolders": [{ "uri": root_uri, "name": server.repo_name }],
            "initializationOptions": server.spec.initialization_options.clone().unwrap_or_else(|| json!({})),
            "capabilities": client_capabilities(),
        })
    }

    fn on_exit(&self, server: &Server, epoch: u64, status: &std::process::ExitStatus) {
        let message = {
            let mut inner = server.lock();
            // A server that is starting fails in its own start; one that stopped by our hand is not a failure.
            if inner.epoch != epoch || inner.state != State::Ready {
                return;
            }
            let message = format!("{} stopped ({}).", server.spec.label, exit_text(status));
            inner.state = State::Failed;
            inner.failed_at = Some(Instant::now());
            inner.message = Some(message.clone());
            inner.run = None;
            message
        };
        self.publish_state(server, "failed", Some(&message));
    }

    fn on_notify(&self, server: &Server, epoch: u64, method: &str, params: Value) {
        match method {
            "textDocument/publishDiagnostics" => {
                let (Some(uri), Some(list)) = (params["uri"].as_str(), params["diagnostics"].as_array()) else { return };
                let Some(path) = server.mapper().place(uri).path else { return };
                self.found(server, epoch, &path, list, false);
            }
            "tsserver/request" => {
                // The Vue server asks its client for the answers of a TypeScript server, and waits for them. Moss has no
                // such server for it, so it says "no answer" for each request: the server then goes on with its own work.
                let Some(items) = params.as_array() else { return };
                let answers: Vec<Value> = items
                    .iter()
                    .filter_map(|p| p.as_array().and_then(|a| a.first()).filter(|id| id.is_number()).map(|id| json!([id, null])))
                    .collect();
                if !answers.is_empty()
                    && let Some(run) = server.lock().run.clone()
                {
                    run.rpc.notify("tsserver/response", Value::Array(answers));
                }
            }
            "window/showMessage" | "window/logMessage" if params["type"].as_u64() == Some(1) => {
                tracing::debug!(server = %server.spec.id, "a language server sent an error message");
            }
            _ => {}
        }
    }

    // ---- The calls --------------------------------------------------------------------------------------

    pub async fn open(self: &Arc<Self>, repo: &Repo, path: &str, text: String, consents: Consents) -> Result<Value> {
        let (server, language_id) = self.server_for(repo, path, consents).await?;
        let (ready, changed, opened) = {
            let mut inner = server.lock();
            let ready = inner.ready.clone();
            let ready_now = inner.state == State::Ready;
            let rpc = inner.run.as_ref().map(|r| r.rpc.clone());
            let mut changed = None;
            let mut opened = false;
            match inner.docs.get_mut(path) {
                Some(doc) => {
                    doc.refs += 1;
                    if doc.text != text {
                        changed = Some(text);
                    }
                }
                None => {
                    let fresh = Doc { version: 1, text, language_id, refs: 1 };
                    if let (true, Some(rpc)) = (ready_now, rpc) {
                        server.did_open(&rpc, path, &fresh);
                        opened = true;
                    }
                    inner.docs.insert(path.to_owned(), fresh);
                }
            }
            (ready, changed, opened)
        };
        if opened {
            self.ask_problems(&server, Some(path), AFTER_OPEN);
        }
        if let Some(text) = changed {
            // The file is open already with another text: the server gets the new text.
            self.change(repo, path, &text);
        }
        wait_ready(ready).await?;
        let inner = server.lock();
        Ok(json!({
            "server": server.spec.id,
            "state": inner.state.as_str(),
            "diagnostics": inner.diagnostics.get(path).map(Problems::all).unwrap_or_default(),
        }))
    }

    fn server_of_doc(&self, repo_id: &str, path: &str) -> Option<Arc<Server>> {
        self.snapshot().into_iter().find(|s| s.repo_id == repo_id && s.lock().docs.contains_key(path))
    }

    /// The new text of an open file. False when the file is not open.
    pub fn change(self: &Arc<Self>, repo: &Repo, path: &str, text: &str) -> bool {
        let Some(server) = self.server_of_doc(&repo.id, path) else { return false };
        let mut inner = server.lock();
        let Some(doc) = inner.docs.get_mut(path) else { return false };
        doc.version += 1;
        doc.text = text.to_owned();
        let version = doc.version;
        inner.last_used = Instant::now();
        if inner.state == State::Ready
            && let Some(run) = &inner.run
        {
            run.rpc.notify(
                "textDocument/didChange",
                json!({ "textDocument": { "uri": server.uri_of(path), "version": version }, "contentChanges": [{ "text": text }] }),
            );
        }
        drop(inner);
        self.ask_problems(&server, Some(path), AFTER_CHANGE);
        true
    }

    pub fn close(&self, repo: &Repo, path: &str) -> bool {
        let Some(server) = self.server_of_doc(&repo.id, path) else { return false };
        let mut inner = server.lock();
        let Some(doc) = inner.docs.get_mut(path) else { return false };
        doc.refs = doc.refs.saturating_sub(1);
        if doc.refs > 0 {
            return true;
        }
        inner.docs.remove(path);
        inner.diagnostics.remove(path);
        if inner.state == State::Ready
            && let Some(run) = &inner.run
        {
            run.rpc.notify("textDocument/didClose", json!({ "textDocument": { "uri": server.uri_of(path) } }));
        }
        true
    }

    /// Stop a call when the consents of the repo do not allow the server of a file now.
    fn allowed(&self, server: &Server, consents: Consents) -> Result<()> {
        if !consents.write {
            return Err(denied_write(&server.repo_id));
        }
        if server.spec.runs_repo_code && !consents.shell {
            return Err(denied_shell(&server.spec.label, &server.repo_id));
        }
        Ok(())
    }

    /// Ask the server of an open file. The answer has paths of the project and no file URL.
    pub async fn request(self: &Arc<Self>, repo: &Repo, path: &str, method: &str, params: Value, consents: Consents) -> Result<Value> {
        let Some(mut server) = self.server_of_doc(&repo.id, path) else {
            return Err(EngineError::not_found("Open the file in the editor first."));
        };
        // The consents can end while a server runs. Each request checks them again.
        self.allowed(&server, consents)?;
        if matches!(server.lock().state, State::Stopped | State::Failed) {
            // Start the server again with the open files.
            server = self.server_for(repo, path, consents).await?.0;
        }
        let ready = server.lock().ready.clone();
        wait_ready(ready).await?;
        let rpc = {
            let mut inner = server.lock();
            inner.last_used = Instant::now();
            match (&inner.run, inner.state) {
                (Some(run), State::Ready) => run.rpc.clone(),
                _ => return Err(unavailable("The language server is not ready.")),
            }
        };
        let mapper = server.mapper();
        let mut params = match params {
            Value::Object(map) => map,
            _ => Map::new(),
        };
        let full = match method {
            "completionItem/resolve" => params.remove("item").unwrap_or(Value::Null),
            "codeAction/resolve" => mapper.unmap_paths(params.remove("item").unwrap_or(Value::Null))?,
            "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls" => {
                json!({ "item": mapper.unmap_paths(params.remove("item").unwrap_or(Value::Null))? })
            }
            "workspace/symbol" => json!({ "query": params.remove("query").unwrap_or_else(|| json!("")) }),
            _ => {
                params.remove("query");
                params.remove("item");
                params.insert("textDocument".into(), json!({ "uri": server.uri_of(path) }));
                Value::Object(params)
            }
        };
        let time = if matches!(method, "textDocument/references" | "workspace/symbol") || method.starts_with("callHierarchy/") {
            Duration::from_secs(30)
        } else {
            Duration::from_secs(15)
        };
        match rpc.request(method, full, time).await {
            Ok(result) => Ok(mapper.map_uris(result)),
            Err(RpcError { code, message }) => {
                Err(if code == CANCELLED { EngineError::timeout(message) } else { unavailable(message) })
            }
        }
    }

    // ---- Stopping ---------------------------------------------------------------------------------------

    /// Make a server stop: its state, its process. Its open files stay in the record.
    /// Gives true when a process was running.
    fn halt(&self, server: &Server) -> bool {
        let (run, was_running) = {
            let mut inner = server.lock();
            let was_running = inner.state.running();
            inner.state = State::Stopped;
            inner.message = None;
            inner.epoch += 1;
            inner.diagnostics.clear();
            (inner.run.take(), was_running)
        };
        if let Some(run) = run {
            stop_run(run, was_running);
        }
        if was_running {
            self.publish_state(server, "off", None);
        }
        was_running
    }

    /// Stop a server and forget its open files. False when there is none.
    fn stop(&self, key: &str) -> bool {
        let Some(server) = self.servers().remove(key) else { return false };
        self.halt(&server);
        true
    }

    /// Stop a server, but keep its open files, so that the next request starts it again.
    fn sleep(&self, server: &Arc<Server>) {
        self.halt(server);
    }

    /// Stop the servers of a repo. With `repo_code`, only the servers that can run code of the repo
    /// (when the consent "shell" ends): they keep their open files, and start again when the consent comes back.
    pub fn stop_repo(&self, repo_id: &str, repo_code: bool) -> usize {
        let mut n = 0;
        for s in self.snapshot().into_iter().filter(|s| s.repo_id == repo_id) {
            let running = s.lock().state.running();
            if !repo_code {
                // A sleeping server goes away too, but only running servers count.
                self.stop(&s.key);
                if running {
                    n += 1;
                }
            } else if s.spec.runs_repo_code && running {
                self.sleep(&s);
                n += 1;
            }
        }
        n
    }

    /// Stop the servers with no open file for a time (zero: all servers with no open file).
    pub fn stop_idle(&self, idle: Duration) -> usize {
        let mut n = 0;
        for s in self.snapshot() {
            let due = {
                let inner = s.lock();
                inner.docs.is_empty() && inner.last_used.elapsed() >= idle
            };
            if due && self.stop(&s.key) {
                n += 1;
            }
        }
        n
    }

    /// Stop every server. The next request starts the server again with the open files.
    pub fn stop_all(&self) -> usize {
        let mut n = 0;
        for s in self.snapshot() {
            if s.lock().state.running() {
                self.sleep(&s);
                n += 1;
            }
        }
        n
    }

    /// Stop all servers when Moss stops. It ends when each process is gone, or after 3 s.
    pub async fn close_all(&self) {
        let servers: Vec<Arc<Server>> = self.servers().drain().map(|(_, s)| s).collect();
        let mut runs = Vec::new();
        for s in &servers {
            let run = s.lock().run.clone();
            if let Some(run) = run {
                runs.push(run);
            }
            self.halt(s);
        }
        let all = async {
            for run in &runs {
                let mut exited = run.exited.clone();
                let _ = exited.wait_for(|gone| *gone).await;
            }
        };
        let _ = tokio::time::timeout(Duration::from_secs(3), all).await;
        // What did not end after 3 s is killed.
        for run in runs.iter().filter(|r| !r.has_ended()) {
            run.kill();
        }
    }

    pub fn list(&self) -> Vec<ServerInfo> {
        self.snapshot()
            .into_iter()
            .filter_map(|s| {
                let inner = s.lock();
                (inner.state != State::Stopped).then(|| ServerInfo {
                    repo_id: s.repo_id.clone(),
                    server: s.spec.id.clone(),
                    pid: inner.run.as_ref().and_then(|r| r.pid),
                    state: inner.state.as_str(),
                    files: inner.docs.len(),
                    started_at: inner.started_at.clone(),
                })
            })
            .collect()
    }

    /// The diagnostics of an open file.
    pub fn diagnostics(&self, repo_id: &str, path: &str) -> Vec<Value> {
        self.server_of_doc(repo_id, path).map(|s| s.lock().diagnostics.get(path).map(Problems::all).unwrap_or_default()).unwrap_or_default()
    }
}

/// Stop a process: politely first (`Run::stop_politely`), or with SIGKILL at once.
fn stop_run(run: Arc<Run>, polite: bool) {
    if !polite || run.rpc.is_closed() || tokio::runtime::Handle::try_current().is_err() {
        run.kill();
        return;
    }
    tokio::spawn(async move { run.stop_politely().await });
}

async fn wait_ready(mut rx: watch::Receiver<Boot>) -> Result<()> {
    let boot = rx
        .wait_for(|b| !matches!(b, Boot::Starting))
        .await
        .map(|b| b.clone())
        .map_err(|_| unavailable("The language server stopped."))?;
    match boot {
        Boot::Failed(message) => Err(unavailable(message)),
        _ => Ok(()),
    }
}

/// The answer to a request of the server: its settings, the folder of the project, and "no" to the rest.
fn on_request(server: &Server, settings: Option<&crate::servers::SettingsFn>, root: &std::path::Path, method: &str, params: &Value) -> Value {
    match method {
        "workspace/configuration" => {
            let items = params["items"].as_array().cloned().unwrap_or_default();
            Value::Array(
                items
                    .iter()
                    .map(|item| settings.map_or(Value::Null, |f| f(item["section"].as_str(), root)))
                    .collect(),
            )
        }
        "workspace/workspaceFolders" => json!([{ "uri": file_url(&server.root), "name": server.repo_name }]),
        "workspace/applyEdit" => json!({ "applied": false, "failureReason": "Moss changes files only from the editor." }),
        "window/showDocument" => json!({ "success": false }),
        _ => Value::Null,
    }
}

/// What Moss can do for a server: the capabilities of the client, as Rumi sends them.
fn client_capabilities() -> Value {
    json!({
        "general": { "positionEncodings": ["utf-16"] },
        "workspace": { "configuration": true, "workspaceFolders": true, "applyEdit": false, "diagnostics": { "refreshSupport": true } },
        "window": { "workDoneProgress": false, "showMessage": {} },
        "textDocument": {
            "synchronization": { "dynamicRegistration": false, "didSave": false, "willSave": false },
            "completion": {
                "completionItem": {
                    "snippetSupport": false,
                    "documentationFormat": ["markdown", "plaintext"],
                    "deprecatedSupport": true,
                    "labelDetailsSupport": true,
                    "resolveSupport": { "properties": ["documentation", "detail"] },
                },
                "contextSupport": true,
            },
            "hover": { "contentFormat": ["markdown", "plaintext"] },
            "signatureHelp": { "signatureInformation": { "documentationFormat": ["markdown", "plaintext"] } },
            "definition": { "linkSupport": true },
            "typeDefinition": { "linkSupport": true },
            "implementation": { "linkSupport": true },
            "references": {},
            "documentHighlight": {},
            "documentSymbol": { "hierarchicalDocumentSymbolSupport": true },
            "formatting": {},
            "rangeFormatting": {},
            // Quick fixes as code actions with their edits (Moss shows the change first). The
            // screens apply an edit themselves; a command of a server never runs.
            "codeAction": {
                "codeActionLiteralSupport": {
                    "codeActionKind": {
                        "valueSet": [
                            "", "quickfix", "refactor", "refactor.extract", "refactor.inline",
                            "refactor.rewrite", "source", "source.organizeImports",
                        ]
                    }
                },
                "isPreferredSupport": true,
                "disabledSupport": true,
                "dataSupport": true,
                "resolveSupport": { "properties": ["edit"] },
            },
            "rename": { "prepareSupport": true },
            "callHierarchy": {},
            "publishDiagnostics": { "relatedInformation": false, "versionSupport": false },
            "diagnostic": { "dynamicRegistration": false, "relatedDocumentSupport": false },
        },
    })
}

/// A path that an `lsp.open` call may name: in the repo, a file, not in the git folder.
pub fn check_open_path(repo: &Repo, path: &str) -> Result<()> {
    enigma_core::paths::check_rel(path)?;
    if enigma_core::paths::is_git_internal(path) {
        return Err(EngineError::path("The git folder changes only through git."));
    }
    let abs = enigma_core::paths::resolve(&repo.root, path)?;
    match std::fs::metadata(&abs) {
        Ok(m) if m.is_file() => Ok(()),
        Ok(_) => Err(EngineError::invalid("A language server opens files.")),
        Err(_) => Err(EngineError::not_found("The path does not exist.")),
    }
}
