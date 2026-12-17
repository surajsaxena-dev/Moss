//! The runs of Moss with a debugger, with a watch, or with a profile.
//!
//! - "debug": breakpoints, steps and values, through the adapter of the language (Node, Python,
//!   Go or Java), or through the one of an extension (`Given`). Each pause of a run stays, with its place, its stack and the values of its
//!   frame, so the screens can show it again and compare two pauses.
//! - "watch": no breakpoints. The adapter watches for a blocked event loop or main thread, and
//!   for deadlocks of threads.
//! - "profile": a CPU profile of the run (see `profile`).
//!
//! Security:
//!
//! - A run starts code of the project, as a terminal does, so it needs the consent "shell". The
//!   engine checks it again just before the spawn, and the runs of a project stop when the
//!   consent ends and when the project leaves the list.
//! - The screens name a file, a module, a package folder or a class. They never send a command
//!   line. The arguments go to the program as a list.
//! - The adapter of an extension lives in the process of the extensions, behind its fence. Enigma
//!   starts no program for it, and takes no process number from it.
//! - The debuggers listen only on 127.0.0.1 (or on pipes). The environment of the program has
//!   no secret of Enigma.
//! - Output goes only to the connections that started or attached the run (the field `conns` of
//!   the event). Values, texts and output get the masks of the secrets. The screens never see an
//!   absolute path: a place outside the project has no file.

use crate::adapter::Adapter;
use crate::dapadapter::DapAdapter;
use crate::mask::{MaskSource, MaskStream, Masker, NoMasks};
use crate::profile::{self, FlameNode, Profile, ProfileDiff};
use crate::proc::{self, Exit};
use crate::types::*;
use crate::util::rel_in;
use enigma_core::{Core, EngineError, Repo, Result, Scope as Consent};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock, Weak};
use std::time::Duration;

pub const MAX_PER_REPO: usize = 3;
pub const MAX_RUNNING: usize = 6;
const HISTORY_CHARS: usize = 2_000_000;
const MAX_PAUSES: usize = 100;
const CALL_MS: u64 = 15_000;
const START_MS: u64 = 90_000;
const BUILD_MS: u64 = 5 * 60_000;
/// An extension can ask you something before the start, and a task of the project can build it.
const READY_MS: u64 = 15 * 60_000;
const FLUSH_AFTER_MS: u64 = 150;

/// The record of a run, as the screens get it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    pub repo_id: String,
    pub language: Language,
    /// The kind of the debugger of an extension, as launch.json names it: "lldb".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub debugger: Option<String>,
    pub mode: Mode,
    /// The repo path of the file, the package folder, the module, the main class, or the name of the
    /// configuration of launch.json.
    pub program: String,
    /// "building", "starting", "running", "paused" or "ended".
    pub state: &'static str,
    pub pid: Option<u32>,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub exit_code: Option<i64>,
    /// Why the run ended, or what went wrong.
    pub message: Option<String>,
    /// The thread that paused last, while the run is paused.
    pub paused_thread: Option<i64>,
}

pub struct StartOptions {
    pub repo: Repo,
    /// The connection that started the run: it gets the events.
    pub conn: u64,
    pub language: Language,
    pub mode: Mode,
    pub program: String,
    pub module: bool,
    /// For Java: the folder of the build (a repo path, "" for the root).
    pub project: Option<String>,
    pub stop_on_entry: bool,
    pub watch: bool,
    pub breakpoints: HashMap<String, Vec<SourceBreakpoint>>,
    pub exceptions: ExceptionMode,
}

struct Inner {
    info: Info,
    viewers: BTreeSet<u64>,
    history: VecDeque<(u64, Value, usize)>,
    history_size: usize,
    seq: u64,
    pauses: Vec<Value>,
    breakpoints: HashMap<String, Vec<SourceBreakpoint>>,
    streams: HashMap<&'static str, MaskStream>,
    scheduled: HashSet<&'static str>,
    profile: Option<Profile>,
}

pub struct Session {
    core: Arc<Core>,
    repo: Repo,
    runtime_dir: PathBuf,
    inner: Mutex<Inner>,
    adapter: Mutex<Option<Arc<Adapter>>>,
    /// The process of a build step or of a run with a profile (0 when there is none).
    child_pid: AtomicU32,
    stopped: AtomicBool,
    /// Why the run was stopped, when Enigma stopped it: the end of the program then says it.
    stop_message: Mutex<Option<String>>,
    masker: Arc<dyn Masker>,
}

/// A value that the module wrapper of Node adds: it does not go into the record of a pause.
fn is_wrapper_name(v: &Variable) -> bool {
    match v.name.as_str() {
        "require" => v.kind.as_deref() == Some("function"),
        "module" => v.kind.as_deref() == Some("Module"),
        "exports" => v.kind.as_deref() == Some("Object"),
        "__filename" | "__dirname" => v.kind.as_deref() == Some("string"),
        _ => false,
    }
}

/// Wait for a future, but not longer than a time limit.
async fn within<T>(ms: u64, what: &str, f: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    match tokio::time::timeout(Duration::from_millis(ms), f).await {
        Ok(r) => r,
        Err(_) => Err(EngineError::timeout(format!("{what} took too long."))),
    }
}

fn not_a_run() -> EngineError {
    EngineError::not_found("This run does not exist now.")
}

impl Session {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn adapter(&self) -> Option<Arc<Adapter>> {
        self.adapter.lock().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn live(&self) -> Result<Arc<Adapter>> {
        let ended = self.inner().info.state == "ended";
        match self.adapter() {
            Some(a) if !ended => Ok(a),
            _ => Err(EngineError::unavailable("The program does not run now.")),
        }
    }

    fn mask(&self, text: &str) -> String {
        self.masker.mask(text)
    }

    /// A repo path for an absolute path, or None for a place outside the repo.
    fn to_repo(&self, abs: Option<&str>) -> Option<String> {
        rel_in(&self.repo.root, abs?)
    }

    fn frame(&self, f: &StackFrame) -> Value {
        json!({
            "id": f.id,
            "name": self.mask(&f.name),
            "file": self.to_repo(f.file.as_deref()),
            "line": f.line,
            "column": f.column,
            "internal": f.internal,
        })
    }

    fn variable(&self, v: &Variable) -> Variable {
        Variable { name: self.mask(&v.name), value: self.mask(&v.value), kind: v.kind.clone(), reference: v.reference }
    }

    fn deadlock_of(&self, d: &Deadlock) -> Value {
        json!({
            "cycle": d.cycle.iter().map(|l| json!({
                "threadId": l.thread_id,
                "thread": self.mask(&l.thread),
                "waitsFor": self.mask(&l.waits_for),
                "heldBy": l.held_by,
                "file": self.to_repo(l.file.as_deref()),
                "line": l.line,
            })).collect::<Vec<_>>(),
        })
    }

    // -----------------------------------------------------------------------------------------
    // Events to the screens

    fn push_locked(&self, inner: &mut Inner, event: Value) {
        inner.seq += 1;
        let size = event.to_string().len();
        inner.history.push_back((inner.seq, event.clone(), size));
        inner.history_size += size;
        while inner.history_size > HISTORY_CHARS && inner.history.len() > 1 {
            if let Some((_, _, s)) = inner.history.pop_front() {
                inner.history_size -= s;
            }
        }
        if !inner.viewers.is_empty() {
            let conns: Vec<u64> = inner.viewers.iter().copied().collect();
            self.core.bus.publish_to(
                "debug.event",
                json!({ "id": inner.info.id, "seq": inner.seq, "event": event }),
                &conns,
            );
        }
    }

    fn push(&self, event: Value) {
        let mut inner = self.inner();
        self.push_locked(&mut inner, event);
    }

    fn set_state(&self, patch: impl FnOnce(&mut Info)) {
        let mut inner = self.inner();
        patch(&mut inner.info);
        let info = inner.info.clone();
        self.push_locked(&mut inner, json!({ "type": "state", "info": info }));
        self.core.bus.publish(
            "debug.state",
            json!({
                "id": info.id,
                "repoId": info.repo_id,
                "state": info.state,
                "language": info.language,
                "mode": info.mode,
            }),
        );
    }

    fn output(self: &Arc<Self>, stream: Stream, text: String) {
        if text.is_empty() {
            return;
        }
        let name = stream.as_str();
        let mut schedule = false;
        {
            let mut inner = self.inner();
            let masker = self.masker.clone();
            let out = inner.streams.entry(name).or_insert_with(|| MaskStream::new(masker)).write(&text);
            if !out.is_empty() {
                self.push_locked(&mut inner, json!({ "type": "output", "stream": name, "text": out }));
            }
            let held = inner.streams.get(name).is_some_and(MaskStream::has_held);
            if held && inner.scheduled.insert(name) {
                schedule = true;
            }
        }
        if schedule {
            let me = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(FLUSH_AFTER_MS)).await;
                me.flush_stream(name);
            });
        }
    }

    fn flush_stream(&self, name: &'static str) {
        let mut inner = self.inner();
        inner.scheduled.remove(name);
        let out = inner.streams.get_mut(name).map(MaskStream::flush).unwrap_or_default();
        if !out.is_empty() {
            self.push_locked(&mut inner, json!({ "type": "output", "stream": name, "text": out }));
        }
    }

    fn flush_streams(&self) {
        let names: Vec<&'static str> = self.inner().streams.keys().copied().collect();
        for n in names {
            self.flush_stream(n);
        }
    }

    fn end(&self, exit_code: Option<i32>, message: Option<String>) {
        if self.inner().info.state == "ended" {
            return;
        }
        self.flush_streams();
        // A run that Enigma stopped says why, not "Stopped by SIGTERM".
        let message = self.stop_message.lock().unwrap_or_else(|e| e.into_inner()).clone().or(message);
        let message = message.map(|m| self.mask(&m));
        self.set_state(|i| {
            i.paused_thread = None;
            i.state = "ended";
            i.exit_code = exit_code.map(i64::from);
            i.message = message;
            i.ended_at = Some(enigma_core::time::now_iso());
            i.pid = None;
        });
        // The files of the run go away; the record of its pauses and its profile stays in memory.
        let _ = std::fs::remove_dir_all(&self.runtime_dir);
    }

    // -----------------------------------------------------------------------------------------
    // Pauses

    async fn on_paused(self: Arc<Self>, e: PausedEvent) {
        if self.inner().info.state == "ended" {
            return;
        }
        self.inner().info.paused_thread = Some(e.thread_id);
        self.flush_streams();
        self.set_state(|i| {
            if i.state != "ended" {
                i.state = "paused";
            }
        });
        let adapter = self.adapter();
        let mut frames: Vec<Value> = Vec::new();
        let mut values: Vec<Variable> = Vec::new();
        let mut top_file: Option<String> = None;
        let mut top_line = 0;
        if let Some(adapter) = adapter {
            let read = async {
                let raw = within(CALL_MS, "The stack", adapter.stack(e.thread_id, 30)).await?;
                for f in &raw {
                    frames.push(self.frame(f));
                }
                if let Some(top) = raw.first() {
                    top_line = top.line;
                    top_file = self.to_repo(top.file.as_deref());
                    let scopes = within(CALL_MS, "The scopes", adapter.scopes(top.id)).await?;
                    // The values of the function: its blocks and its locals (the scopes that are
                    // not large), the inner scope first. A name keeps the value of its inner scope.
                    let mut seen = HashSet::new();
                    for sc in scopes.iter().filter(|x| !x.expensive).take(4) {
                        if values.len() >= 60 {
                            break;
                        }
                        let list = within(CALL_MS, "The values", adapter.variables(sc.reference, 60)).await?;
                        for v in list {
                            if values.len() >= 60 || seen.contains(&v.name) || is_wrapper_name(&v) {
                                continue;
                            }
                            seen.insert(v.name.clone());
                            values.push(self.variable(&v));
                        }
                    }
                }
                Ok::<(), EngineError>(())
            };
            // The program went on before the pause was read: the record has what it has.
            let _ = read.await;
        }
        let record = {
            let mut inner = self.inner();
            let record = json!({
                "seq": inner.pauses.len() + 1,
                "at": std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0),
                "reason": e.reason,
                "threadId": e.thread_id,
                "text": e.text.as_deref().map(|t| self.mask(t)),
                "file": top_file,
                "line": top_line,
                "frames": frames,
                "values": values,
                "deadlock": e.deadlock.as_ref().map(|d| self.deadlock_of(d)),
            });
            inner.pauses.push(record.clone());
            if inner.pauses.len() > MAX_PAUSES {
                inner.pauses.remove(0);
            }
            record
        };
        self.push(json!({ "type": "paused", "pause": record }));
    }
}

/// What the adapter tells: the session reacts.
struct Events(Weak<Session>);

impl AdapterEvents for Events {
    fn paused(&self, event: PausedEvent) {
        if let Some(s) = self.0.upgrade() {
            tokio::spawn(s.on_paused(event));
        }
    }

    fn resumed(&self, thread_id: Option<i64>) {
        let Some(s) = self.0.upgrade() else { return };
        if s.inner().info.state == "ended" {
            return;
        }
        s.set_state(|i| {
            i.paused_thread = None;
            i.state = "running";
        });
        s.push(json!({ "type": "resumed", "threadId": thread_id }));
    }

    fn output(&self, stream: Stream, text: String) {
        if let Some(s) = self.0.upgrade() {
            s.output(stream, text);
        }
    }

    fn threads_changed(&self) {
        if let Some(s) = self.0.upgrade() {
            s.push(json!({ "type": "threads" }));
        }
    }

    fn deadlock(&self, deadlock: Deadlock) {
        if let Some(s) = self.0.upgrade() {
            let d = s.deadlock_of(&deadlock);
            s.push(json!({ "type": "deadlock", "deadlock": d }));
        }
    }

    fn stall(&self, stall: Stall) {
        if let Some(s) = self.0.upgrade() {
            let frames: Vec<Value> = stall.frames.iter().take(20).map(|f| s.frame(f)).collect();
            s.push(json!({ "type": "stall", "stall": { "threadId": stall.thread_id, "ms": stall.ms, "frames": frames } }));
        }
    }

    fn ended(&self, exit_code: Option<i32>, message: Option<String>) {
        if let Some(s) = self.0.upgrade() {
            s.end(exit_code, message);
        }
    }
}

/// The module name of a Python run: names with "." between them.
fn is_python_module(m: &str) -> bool {
    !m.is_empty()
        && m.split('.').all(|p| {
            let mut c = p.chars();
            c.next().is_some_and(|f| f.is_ascii_alphabetic() || f == '_') && c.all(|x| x.is_ascii_alphanumeric() || x == '_')
        })
}

/// The file of a Python module of the repo: "shop.app" gives shop/app.py or shop/app/__main__.py.
pub fn python_module_file(root: &Path, module: &str) -> Option<String> {
    if !is_python_module(module) {
        return None;
    }
    let base = module.replace('.', "/");
    [format!("{base}.py"), format!("{base}/__main__.py")]
        .into_iter()
        .find(|p| enigma_core::paths::resolve(root, p).is_ok_and(|a| a.is_file()))
}

/// A Java class name: "com.shop.App", or with "$" for a nested class.
pub fn is_java_class_name(n: &str) -> bool {
    !n.is_empty()
        && n.split('.').all(|p| {
            let mut c = p.chars();
            c.next().is_some_and(|f| f.is_alphabetic() || f == '_' || f == '$') && c.all(|x| x.is_alphanumeric() || x == '_' || x == '$')
        })
}

/// The absolute path of a repo path ("." is the folder of the repo itself).
pub fn program_abs(root: &Path, program: &str) -> Result<PathBuf> {
    if program == "." || program.is_empty() {
        return Ok(root.to_path_buf());
    }
    enigma_core::paths::resolve(root, program)
}

pub struct DebugManager {
    pub(crate) core: Arc<Core>,
    masks: RwLock<Arc<dyn MaskSource>>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    closed: AtomicBool,
}

fn new_run_id() -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes: [u8; 12] = enigma_core::store::random_bytes();
    let tail: String = bytes.iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect();
    format!("dbg_{tail}")
}

pub fn valid_run_id(id: &str) -> bool {
    id.strip_prefix("dbg_").is_some_and(|t| (6..=20).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

impl DebugManager {
    pub fn new(core: Arc<Core>) -> Arc<Self> {
        Arc::new(Self {
            core,
            masks: RwLock::new(Arc::new(NoMasks)),
            sessions: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
        })
    }

    /// The hook for the masks of secrets (the vault). Runs that start later use it.
    pub fn set_masks(&self, source: Arc<dyn MaskSource>) {
        *self.masks.write().unwrap_or_else(|e| e.into_inner()) = source;
    }

    pub(crate) fn mask_source(&self) -> Arc<dyn MaskSource> {
        self.masks.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    fn sessions(&self) -> MutexGuard<'_, HashMap<String, Arc<Session>>> {
        self.sessions.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn list(&self, repo_id: Option<&str>) -> Vec<Info> {
        let mut list: Vec<Info> = self
            .sessions()
            .values()
            .map(|s| s.inner().info.clone())
            .filter(|i| repo_id.is_none_or(|r| i.repo_id == r))
            .collect();
        list.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        list
    }

    fn get(&self, id: &str, repo_id: &str) -> Result<Arc<Session>> {
        let s = self.sessions().get(id).cloned();
        match s {
            Some(s) if s.repo.id == repo_id => Ok(s),
            _ => Err(not_a_run()),
        }
    }

    /// Check the program before the run starts, so the screens get the error at once.
    fn check_program(o: &StartOptions, given: Option<&Given>) -> Result<()> {
        match (o.language, o.module) {
            (Language::Extension, _) => {
                if given.is_none() || o.mode != Mode::Debug {
                    return Err(EngineError::invalid("The debugger of an extension starts from launch.json."));
                }
            }
            (Language::Java, _) => {
                if !is_java_class_name(&o.program) {
                    return Err(EngineError::invalid("Give the full name of a main class, for example com.shop.App."));
                }
            }
            (Language::Python, true) => {
                if !is_python_module(&o.program) {
                    return Err(EngineError::invalid("Give a module name, for example shop.app."));
                }
                // Only a module of the repo: "-m pip" or another module of the computer does not run.
                if python_module_file(&o.repo.root, &o.program).is_none() {
                    return Err(EngineError::not_found("The module is not in the repo."));
                }
            }
            _ => {
                let abs = program_abs(&o.repo.root, &o.program)?;
                let ok = if o.language == Language::Go { abs.is_dir() } else { abs.is_file() };
                if !ok {
                    return Err(EngineError::not_found("The program is not in the repo."));
                }
            }
        }
        Ok(())
    }

    /// Start a run. `given` is the adapter of an extension, for the language `Extension` only.
    pub async fn start(self: &Arc<Self>, o: StartOptions, given: Option<Given>) -> Result<Info> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(EngineError::unavailable("Enigma is stopping."));
        }
        Self::check_program(&o, given.as_ref())?;
        let id = new_run_id();
        let runtime_dir = self.core.data_dir.join("runtime").join("debug").join(&id);
        {
            let sessions = self.sessions();
            let running: Vec<&Arc<Session>> = sessions.values().filter(|s| s.inner().info.state != "ended").collect();
            if running.iter().filter(|s| s.repo.id == o.repo.id).count() >= MAX_PER_REPO {
                return Err(EngineError::limit(format!("A project can have {MAX_PER_REPO} runs at once. Stop one first.")));
            }
            if running.len() >= MAX_RUNNING {
                return Err(EngineError::limit(format!("Enigma can have {MAX_RUNNING} runs at once. Stop one first.")));
            }
        }
        make_private_dir(&runtime_dir)?;
        let masker = self.mask_source().masker().await;
        let session = Arc::new(Session {
            core: self.core.clone(),
            repo: o.repo.clone(),
            runtime_dir,
            inner: Mutex::new(Inner {
                info: Info {
                    id: id.clone(),
                    repo_id: o.repo.id.clone(),
                    language: o.language,
                    debugger: given.as_ref().map(|g| g.kind.clone()),
                    mode: o.mode,
                    program: o.program.clone(),
                    state: "starting",
                    pid: None,
                    started_at: enigma_core::time::now_iso(),
                    ended_at: None,
                    exit_code: None,
                    message: None,
                    paused_thread: None,
                },
                viewers: BTreeSet::from([o.conn]),
                history: VecDeque::new(),
                history_size: 0,
                seq: 0,
                pauses: Vec::new(),
                breakpoints: HashMap::new(),
                streams: HashMap::new(),
                scheduled: HashSet::new(),
                profile: None,
            }),
            adapter: Mutex::new(None),
            child_pid: AtomicU32::new(0),
            stopped: AtomicBool::new(false),
            stop_message: Mutex::new(None),
            masker,
        });
        {
            // The limits again, now that the session is in the list: two starts cannot both pass.
            let mut sessions = self.sessions();
            let same = sessions.values().filter(|s| s.repo.id == o.repo.id && s.inner().info.state != "ended").count();
            if same >= MAX_PER_REPO {
                let _ = std::fs::remove_dir_all(&session.runtime_dir);
                return Err(EngineError::limit(format!("A project can have {MAX_PER_REPO} runs at once. Stop one first.")));
            }
            sessions.insert(id, session.clone());
        }
        let info = session.inner().info.clone();
        // Run the start in the background: the screens follow it through the events.
        let me = self.clone();
        let s = session.clone();
        tokio::spawn(async move {
            if let Err(e) = me.run(&s, o, given).await {
                tracing::debug!(code = e.code, "a debug run failed");
                s.end(None, Some(e.message));
                if let Some(a) = s.adapter() {
                    a.stop().await;
                }
            }
        });
        Ok(info)
    }

    fn tools(&self, s: &Session) -> Tools {
        let dirs = proc::search_path(&self.core.home);
        let venv = [".venv/bin/python", "venv/bin/python"].iter().map(|p| s.repo.root.join(p)).find(|p| p.is_file());
        Tools {
            node: proc::find_program("node", &dirs),
            python: venv.or_else(|| proc::find_program("python3", &dirs)).or_else(|| proc::find_program("python", &dirs)),
            java: proc::find_jdk_program("java", &dirs),
            jfr: proc::find_jdk_program("jfr", &dirs),
            dlv: proc::find_program("dlv", &dirs),
            go: proc::find_program("go", &dirs),
        }
    }

    fn allowed(&self, repo_id: &str) -> bool {
        self.core.repos.get(repo_id).is_ok_and(|r| r.shell)
    }

    fn shell_lost() -> EngineError {
        EngineError::new("E_DENIED", "The project has no consent for terminals now.")
            .with_details(json!({ "consent": "needed", "scope": "shell" }))
    }

    async fn run(self: &Arc<Self>, s: &Arc<Session>, o: StartOptions, given: Option<Given>) -> Result<()> {
        let tools = self.tools(s);
        let env = proc::clean_env(&self.core.home, Some(o.language));
        let mut launch = Launch {
            language: o.language,
            mode: o.mode,
            cwd: s.repo.root.clone(),
            program: String::new(),
            module: o.module,
            args: Vec::new(),
            classpath: Vec::new(),
            env,
            stop_on_entry: o.stop_on_entry,
            watch: o.watch || o.mode == Mode::Watch,
            tools: tools.clone(),
            given: None,
            runtime_dir: s.runtime_dir.clone(),
        };
        // The program (checked in start): a file, a module, a package folder or a main class.
        match (o.language, o.module) {
            (Language::Java, _) => {
                if tools.java.is_none() {
                    return Err(EngineError::unavailable("This computer has no Java (a JDK)."));
                }
                // The build tool and the JVM use the same JDK, so the classes run where they were built.
                if !launch.env.contains_key("JAVA_HOME")
                    && let Some(home) = proc::jdk_bin().and_then(|b| b.parent().map(Path::to_path_buf)) {
                        launch.env.insert("JAVA_HOME".to_owned(), home.to_string_lossy().into_owned());
                    }
                launch.program = o.program.clone();
                launch.classpath = self.build_java(s, &o, &launch).await?;
            }
            (Language::Python, true) | (Language::Extension, _) => launch.program = o.program.clone(),
            _ => {
                let abs = program_abs(&s.repo.root, &o.program)?;
                if !abs.exists() {
                    return Err(EngineError::not_found("The program is not in the repo."));
                }
                launch.program = abs.to_string_lossy().into_owned();
            }
        }
        if o.language == Language::Python && tools.python.is_none() {
            return Err(EngineError::unavailable("This computer has no Python 3."));
        }
        if o.language == Language::Node && tools.node.is_none() {
            return Err(EngineError::unavailable("This computer has no Node."));
        }
        if o.language == Language::Go && tools.dlv.is_none() && o.mode != Mode::Profile {
            return Err(EngineError::unavailable("Debugging Go needs Delve (dlv) on this computer. Enigma installs nothing."));
        }
        if o.language == Language::Go && tools.go.is_none() {
            return Err(EngineError::unavailable("This computer has no Go."));
        }
        if s.stopped.load(Ordering::SeqCst) {
            return Ok(());
        }
        if !self.allowed(&s.repo.id) {
            return Err(Self::shell_lost());
        }
        if o.mode == Mode::Profile {
            return self.run_profile(s, &o, &launch).await;
        }
        let events: Arc<dyn AdapterEvents> = Arc::new(Events(Arc::downgrade(s)));
        let put = |a: Adapter| {
            let a = Arc::new(a);
            *s.adapter.lock().unwrap_or_else(|e| e.into_inner()) = Some(a.clone());
            a
        };
        let adapter = match (given, Adapter::of(o.language)) {
            (Some(g), _) => {
                // From here a stop of the run ends what the extension does for it.
                let adapter = put(Adapter::Dap(DapAdapter::given(g.to, g.from, launch.cwd.clone(), events.clone())));
                s.set_state(|i| i.state = "building");
                launch.given = Some(within(READY_MS, "The extension", g.ready).await?);
                if s.stopped.load(Ordering::SeqCst) {
                    adapter.stop().await;
                    return Ok(());
                }
                adapter
            }
            (None, Some(a)) => put(a),
            (None, None) => return Err(EngineError::internal("The run has no debugger.")),
        };
        s.set_state(|i| i.state = "starting");
        let pid = within(START_MS, "The start of the program", adapter.start(&launch, events)).await?;
        if s.stopped.load(Ordering::SeqCst) {
            adapter.stop().await;
            return Ok(());
        }
        s.inner().info.pid = pid;
        for (path, list) in &o.breakpoints {
            let _ = self.set_breakpoints(s, path, list.clone()).await;
        }
        let _ = adapter.set_pause_on_exceptions(o.exceptions).await;
        adapter.configuration_done().await?;
        if s.inner().info.state == "starting" {
            s.set_state(|i| {
                i.state = "running";
                i.pid = pid;
            });
        }
        Ok(())
    }

    /// Build a Java program with its build tool (offline), and give its classpath.
    async fn build_java(self: &Arc<Self>, s: &Arc<Session>, o: &StartOptions, launch: &Launch) -> Result<Vec<String>> {
        s.set_state(|i| i.state = "building");
        let plan = crate::javabuild::plan(&self.core, &s.repo, o.project.as_deref().unwrap_or(""), &o.program, &launch.tools).await?;
        let mut last = String::new();
        for step in &plan.steps {
            if s.stopped.load(Ordering::SeqCst) {
                return Err(EngineError::new("E_CANCELLED", "The run stopped."));
            }
            if !self.allowed(&s.repo.id) {
                return Err(Self::shell_lost());
            }
            s.output(Stream::Console, format!("{}\n", step.label));
            last = self.step(s, &step.argv, &step.cwd, &launch.env).await?;
        }
        let cp = plan.classpath.resolve(&last);
        if cp.is_empty() {
            return Err(EngineError::unavailable("Enigma found no classes to run. Build the project first."));
        }
        Ok(cp)
    }

    /// One build step as a child process; its output goes to the screens (masked).
    async fn step(self: &Arc<Self>, s: &Arc<Session>, argv: &[String], cwd: &Path, env: &std::collections::BTreeMap<String, String>) -> Result<String> {
        let Some((program, args)) = argv.split_first() else {
            return Err(EngineError::invalid("An empty build step."));
        };
        let cmd = proc::command(Path::new(program), args, cwd, env);
        let mut sp = proc::spawn(cmd, false).map_err(|e| EngineError::unavailable(format!("The build did not start: {e}")))?;
        s.child_pid.store(sp.pid, Ordering::SeqCst);
        let out = Arc::new(Mutex::new(String::new()));
        let mut readers = Vec::new();
        let sink = |which: Stream| {
            let (s2, o2) = (s.clone(), out.clone());
            move |t: String| {
                let mut o = o2.lock().unwrap_or_else(|e| e.into_inner());
                o.push_str(&t);
                if o.len() > 2_000_000 {
                    let cut = o.len() - 2_000_000;
                    let cut = (cut..o.len()).find(|i| o.is_char_boundary(*i)).unwrap_or(o.len());
                    o.drain(..cut);
                }
                drop(o);
                s2.output(which, t);
            }
        };
        if let Some(r) = sp.stdout.take() {
            readers.push(proc::read_text(r, sink(Stream::Stdout)));
        }
        if let Some(r) = sp.stderr.take() {
            readers.push(proc::read_text(r, sink(Stream::Stderr)));
        }
        let ended = proc::wait_exit(&mut sp.exit, Duration::from_millis(BUILD_MS)).await;
        if !ended {
            proc::terminate(sp.pid, &mut sp.exit, Duration::from_secs(2)).await;
            s.child_pid.store(0, Ordering::SeqCst);
            return Err(EngineError::timeout("The build took more than 5 minutes."));
        }
        proc::join_all(readers, Duration::from_secs(1)).await;
        s.child_pid.store(0, Ordering::SeqCst);
        let exit: Exit = (*sp.exit.borrow()).unwrap_or(Exit { code: None, signal: None });
        if exit.code == Some(0) {
            let text = out.lock().unwrap_or_else(|e| e.into_inner()).clone();
            Ok(text)
        } else {
            Err(EngineError::unavailable(format!("The build failed (exit code {}).", exit.code.map_or("none".to_owned(), |c| c.to_string()))))
        }
    }

    // -----------------------------------------------------------------------------------------
    // A run with a profile

    async fn run_profile(self: &Arc<Self>, s: &Arc<Session>, o: &StartOptions, launch: &Launch) -> Result<()> {
        let dir = s.runtime_dir.join("profile");
        make_private_dir(&dir)?;
        let tools = &launch.tools;
        enum Read {
            Node(PathBuf),
            Python(PathBuf),
            Java(PathBuf, PathBuf),
            Go(PathBuf, PathBuf),
        }
        let (program, argv, reader): (PathBuf, Vec<String>, Read) = match o.language {
            Language::Node => {
                let node = tools.node.clone().ok_or_else(|| EngineError::unavailable("This computer has no Node."))?;
                let mut a = profile::node::profile_args(&dir);
                a.push(launch.program.clone());
                a.extend(launch.args.iter().cloned());
                (node, a, Read::Node(dir.clone()))
            }
            Language::Python => {
                let python = tools.python.clone().ok_or_else(|| EngineError::unavailable("This computer has no Python 3."))?;
                let sampler = crate::python::write_private_file(&s.runtime_dir, "moss_sampler.py", crate::python::SAMPLER)?;
                let out = dir.join("profile.json");
                let a = if o.module {
                    profile::python::profile_argv(&sampler, &out, None, Some(&launch.program), &launch.args)?
                } else {
                    profile::python::profile_argv(&sampler, &out, Some(&launch.program), None, &launch.args)?
                };
                (python, a, Read::Python(out))
            }
            Language::Java => {
                let java = tools.java.clone().ok_or_else(|| EngineError::unavailable("This computer has no Java (a JDK)."))?;
                let jfr = tools.jfr.clone().ok_or_else(|| EngineError::unavailable("The jfr tool of the JDK is not on this computer."))?;
                let file = dir.join("run.jfr");
                let mut a = profile::java::profile_args(&file)?;
                a.push("-cp".to_owned());
                a.push(launch.classpath.join(":"));
                a.push(launch.program.clone());
                a.extend(launch.args.iter().cloned());
                (java, a, Read::Java(file, jfr))
            }
            Language::Go => {
                let go = tools.go.clone().ok_or_else(|| EngineError::unavailable("This computer has no Go."))?;
                let out = dir.join("cpu.prof");
                let a = profile::go::test_profile_args(&out, std::slice::from_ref(&launch.program))?;
                (go.clone(), a, Read::Go(out, go))
            }
            Language::Extension => return Err(EngineError::invalid("The debugger of an extension makes no profile.")),
        };
        s.set_state(|i| i.state = "running");
        let cmd = proc::command(&program, &argv, &s.repo.root, &launch.env);
        let mut sp = proc::spawn(cmd, true).map_err(|e| EngineError::unavailable(format!("The program did not start: {e}")))?;
        s.child_pid.store(sp.pid, Ordering::SeqCst);
        s.inner().info.pid = Some(sp.pid);
        let mut readers = Vec::new();
        if let Some(r) = sp.stdout.take() {
            let s2 = s.clone();
            readers.push(proc::read_text(r, move |t| s2.output(Stream::Stdout, t)));
        }
        if let Some(r) = sp.stderr.take() {
            let s2 = s.clone();
            readers.push(proc::read_text(r, move |t| s2.output(Stream::Stderr, t)));
        }
        proc::wait_exit(&mut sp.exit, Duration::from_secs(60 * 60 * 24)).await;
        proc::join_all(readers, Duration::from_secs(1)).await;
        s.child_pid.store(0, Ordering::SeqCst);
        let exit: Exit = (*sp.exit.borrow()).unwrap_or(Exit { code: None, signal: None });
        s.flush_streams();
        let root = s.repo.root.clone();
        let read = match reader {
            Read::Node(d) => tokio::task::spawn_blocking(move || profile::node::read_node_profile(&d)).await.map_err(|_| EngineError::internal("The profile did not read."))?,
            Read::Python(f) => tokio::task::spawn_blocking(move || profile::python::read_python_profile(&f)).await.map_err(|_| EngineError::internal("The profile did not read."))?,
            Read::Go(f, go) => profile::go::read_go_profile(&f, &go).await,
            Read::Java(f, jfr) => {
                let paths = crate::repofiles::list_files(&root, 60_000);
                profile::java::read_java_profile(&f, &jfr, move |class| crate::javabuild::class_file(&root, &paths, class)).await
            }
        };
        match read {
            Ok(p) => {
                let p = self.map_profile(s, p);
                let summary = json!({ "total": p.total, "unit": p.unit, "samples": p.samples });
                s.inner().profile = Some(p);
                s.push(json!({ "type": "profile", "summary": summary }));
            }
            Err(e) => s.output(Stream::Console, format!("{}\n", e.message)),
        }
        s.end(exit.code, exit.signal_text());
        Ok(())
    }

    /// The screens get repo paths only, and masked names.
    fn map_profile(&self, s: &Session, mut p: Profile) -> Profile {
        fn walk(s: &Session, n: &mut FlameNode, left: &mut i64) {
            *left -= 1;
            n.name = s.mask(&n.name);
            n.file = s.to_repo(n.file.as_deref());
            if *left <= 0 {
                n.children.clear();
                return;
            }
            for c in &mut n.children {
                walk(s, c, left);
            }
        }
        let mut left = 25_000;
        walk(s, &mut p.root, &mut left);
        p
    }

    // -----------------------------------------------------------------------------------------
    // The screens

    pub fn attach(&self, id: &str, repo_id: &str, conn: u64) -> Result<Value> {
        let s = self.get(id, repo_id)?;
        let mut inner = s.inner();
        inner.viewers.insert(conn);
        Ok(json!({
            "session": inner.info,
            "events": inner.history.iter().map(|(seq, e, _)| json!({ "seq": seq, "event": e })).collect::<Vec<_>>(),
            "seq": inner.seq,
            "pauses": inner.pauses,
        }))
    }

    pub fn detach(&self, id: &str, repo_id: &str, conn: u64) -> Result<bool> {
        Ok(self.get(id, repo_id)?.inner().viewers.remove(&conn))
    }

    /// A connection that ends shows no run any more. The runs go on.
    pub fn disconnected(&self, conn: u64) {
        for s in self.sessions().values() {
            s.inner().viewers.remove(&conn);
        }
    }

    async fn set_breakpoints(&self, s: &Arc<Session>, path: &str, list: Vec<SourceBreakpoint>) -> Result<Vec<BreakpointResult>> {
        let abs = program_abs(&s.repo.root, path)?;
        if enigma_core::paths::is_git_internal(path) {
            return Err(EngineError::path("The git folder changes only through git."));
        }
        s.inner().breakpoints.insert(path.to_owned(), list.clone());
        let adapter = s.live()?;
        within(CALL_MS, "The breakpoints", adapter.set_breakpoints(&abs.to_string_lossy(), &list)).await
    }

    pub async fn breakpoints(&self, id: &str, repo_id: &str, path: &str, list: Vec<SourceBreakpoint>) -> Result<Vec<BreakpointResult>> {
        let s = self.get(id, repo_id)?;
        self.set_breakpoints(&s, path, list).await
    }

    pub async fn exceptions(&self, id: &str, repo_id: &str, mode: ExceptionMode) -> Result<()> {
        let s = self.get(id, repo_id)?;
        let a = s.live()?;
        within(CALL_MS, "The pause on exceptions", a.set_pause_on_exceptions(mode)).await
    }

    pub async fn control(&self, id: &str, repo_id: &str, action: &str, thread_id: Option<i64>) -> Result<()> {
        let s = self.get(id, repo_id)?;
        let a = s.live()?;
        let paused = s.inner().info.paused_thread;
        let t = thread_id.or(paused);
        match action {
            "continue" => within(CALL_MS, "Continue", a.cont(thread_id)).await,
            "pause" => within(CALL_MS, "Pause", a.pause(thread_id)).await,
            "next" | "stepIn" | "stepOut" => {
                let Some(t) = t else {
                    return Err(EngineError::conflict("The program does not wait at a pause."));
                };
                match action {
                    "next" => within(CALL_MS, "The step", a.next(t)).await,
                    "stepIn" => within(CALL_MS, "The step", a.step_in(t)).await,
                    _ => within(CALL_MS, "The step", a.step_out(t)).await,
                }
            }
            _ => Err(EngineError::invalid("Unknown action.")),
        }
    }

    pub async fn threads(&self, id: &str, repo_id: &str) -> Result<Vec<DebugThread>> {
        let s = self.get(id, repo_id)?;
        let list = within(CALL_MS, "The threads", s.live()?.threads()).await?;
        Ok(list
            .into_iter()
            .map(|t| DebugThread { name: s.mask(&t.name), detail: t.detail.as_deref().map(|d| s.mask(d)), ..t })
            .collect())
    }

    pub async fn stack(&self, id: &str, repo_id: &str, thread_id: i64) -> Result<Vec<Value>> {
        let s = self.get(id, repo_id)?;
        let frames = within(CALL_MS, "The stack", s.live()?.stack(thread_id, 60)).await?;
        Ok(frames.iter().map(|f| s.frame(f)).collect())
    }

    pub async fn scopes(&self, id: &str, repo_id: &str, frame_id: i64) -> Result<Vec<Scope>> {
        let s = self.get(id, repo_id)?;
        within(CALL_MS, "The scopes", s.live()?.scopes(frame_id)).await
    }

    pub async fn variables(&self, id: &str, repo_id: &str, reference: i64) -> Result<Vec<Variable>> {
        let s = self.get(id, repo_id)?;
        let list = within(CALL_MS, "The values", s.live()?.variables(reference, 200)).await?;
        Ok(list.iter().map(|v| s.variable(v)).collect())
    }

    pub async fn evaluate(&self, id: &str, repo_id: &str, frame_id: Option<i64>, expression: &str) -> Result<Variable> {
        let s = self.get(id, repo_id)?;
        let v = within(CALL_MS, "The value", s.live()?.evaluate(frame_id, expression)).await?;
        Ok(s.variable(&v))
    }

    pub async fn input(&self, id: &str, repo_id: &str, text: &str) -> Result<()> {
        let s = self.get(id, repo_id)?;
        within(CALL_MS, "The input", s.live()?.input(text)).await
    }

    pub async fn deadlocks(&self, id: &str, repo_id: &str) -> Result<Vec<Value>> {
        let s = self.get(id, repo_id)?;
        let list = within(30_000, "The search for deadlocks", s.live()?.deadlocks()).await?;
        Ok(list.iter().map(|d| s.deadlock_of(d)).collect())
    }

    pub async fn metrics(&self, id: &str, repo_id: &str) -> Result<Option<RuntimeMetrics>> {
        let s = self.get(id, repo_id)?;
        let Some(a) = s.adapter() else { return Ok(None) };
        if s.inner().info.state == "ended" {
            return Ok(None);
        }
        Ok(tokio::time::timeout(Duration::from_millis(CALL_MS), a.metrics()).await.unwrap_or(None))
    }

    pub fn profile(&self, id: &str, repo_id: &str) -> Result<Profile> {
        let s = self.get(id, repo_id)?;
        let p = s.inner().profile.clone();
        p.ok_or_else(|| EngineError::not_found("This run has no profile."))
    }

    pub fn profile_diff(&self, a: &str, b: &str, repo_id: &str) -> Result<ProfileDiff> {
        Ok(profile::diff::diff_profiles(&self.profile(a, repo_id)?, &self.profile(b, repo_id)?))
    }

    /// The processes of the runs of a repo that run now ("Now on this Mac").
    pub fn pids(&self, repo_id: &str) -> Vec<(String, u32, Language, String)> {
        self.sessions()
            .values()
            .filter_map(|s| {
                let i = s.inner();
                (i.info.repo_id == repo_id && i.info.state != "ended").then(|| i.info.pid.map(|p| (i.info.id.clone(), p, i.info.language, i.info.program.clone()))).flatten()
            })
            .collect()
    }

    pub async fn stop(&self, id: &str, repo_id: &str) -> Result<()> {
        let s = self.get(id, repo_id)?;
        Self::kill(&s, "You stopped the run.").await;
        Ok(())
    }

    /// Forget an ended run.
    pub fn forget(&self, id: &str, repo_id: &str) -> Result<()> {
        let s = self.get(id, repo_id)?;
        if s.inner().info.state != "ended" {
            return Err(EngineError::conflict("Stop the run first."));
        }
        self.sessions().remove(id);
        Ok(())
    }

    async fn kill(s: &Arc<Session>, message: &str) {
        s.stopped.store(true, Ordering::SeqCst);
        s.stop_message.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert_with(|| message.to_owned());
        let pid = s.child_pid.load(Ordering::SeqCst);
        if pid != 0 {
            proc::kill_group(pid, libc::SIGTERM);
            let p = pid;
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(2)).await;
                proc::kill_group(p, libc::SIGKILL);
            });
        }
        let adapter = s.adapter();
        if let Some(a) = adapter
            && s.inner().info.state != "ended" {
                a.stop().await;
            }
        let code = s.inner().info.exit_code.map(|c| c as i32);
        s.end(code, Some(message.to_owned()));
    }

    /// Stop the runs of a repo, for example when its consent ends.
    pub fn kill_repo(&self, repo_id: &str, reason: &str) -> usize {
        let list: Vec<Arc<Session>> = self
            .sessions()
            .values()
            .filter(|s| s.repo.id == repo_id && s.inner().info.state != "ended")
            .cloned()
            .collect();
        let n = list.len();
        for s in list {
            let message = format!("The run stopped: {reason}.");
            match tokio::runtime::Handle::try_current() {
                Ok(h) => {
                    h.spawn(async move { Self::kill(&s, &message).await });
                }
                Err(_) => {
                    s.stopped.store(true, Ordering::SeqCst);
                    let pid = s.inner().info.pid.unwrap_or(0).max(s.child_pid.load(Ordering::SeqCst));
                    proc::kill_group(pid, libc::SIGKILL);
                }
            }
        }
        n
    }

    /// Stop every run (Enigma ends).
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let all: Vec<Arc<Session>> = self.sessions().values().cloned().collect();
        for s in all {
            if s.inner().info.state != "ended" {
                Self::kill(&s, "Enigma stopped.").await;
            }
        }
        self.sessions().clear();
        let _ = std::fs::remove_dir_all(self.core.data_dir.join("runtime").join("debug"));
    }

    pub fn require_shell(&self, repo_id: &str) -> Result<Repo> {
        self.core.require(repo_id, Consent::Shell)
    }
}

/// A folder that only your user can open.
pub fn make_private_dir(dir: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn run_ids() {
        assert!(valid_run_id(&new_run_id()));
        assert!(!valid_run_id("dbg_"));
        assert!(!valid_run_id("tst_abcdef"));
        assert!(!valid_run_id("dbg_ABCDEF"));
    }

    #[test]
    fn names() {
        assert!(is_java_class_name("com.shop.App$Inner"));
        assert!(!is_java_class_name("com..App"));
        assert!(!is_java_class_name("com.shop.App; rm"));
        assert!(is_python_module("shop.app"));
        assert!(!is_python_module("shop-app"));
        assert!(!is_python_module(".x"));
    }

    #[test]
    fn programs_stay_in_the_repo() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        assert_eq!(program_abs(&root, ".").unwrap(), root);
        assert_eq!(program_abs(&root, "a/b.js").unwrap(), root.join("a/b.js"));
        assert_eq!(program_abs(&root, "../x").unwrap_err().code, "E_PATH");
        assert_eq!(program_abs(&root, "/etc/passwd").unwrap_err().code, "E_PATH");
    }
}
