//! The terminals of Enigma: `Terms` holds them, `Term` is one shell in its pseudo terminal.
//!
//! Threads and tasks of one terminal:
//! - the reader thread reads the pty (and waits while the screen is behind),
//! - the writer thread writes the keys to the pty, in order,
//! - the waiter thread waits for the end of the shell,
//! - the pump task (tokio) joins the output in batches of 4 ms, reads the marks,
//!   keeps the scrollback and sends the events.

use crate::env::{self, ShellChoice};
use crate::marks::{Mark, MarkScanner};
use crate::pty::{self, Gate, Launch, Sig, Spawned, Utf8Stream};
use enigma_core::paths;
use enigma_core::repos::Repo;
use enigma_core::store::random_bytes;
use enigma_core::time::now_iso;
use enigma_core::{Core, Ctx, EngineError, Result, Scope};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock, Weak};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use tokio::time::timeout_at;

/// Running terminals of one project, at most.
pub const MAX_PER_REPO: usize = 8;
/// Running terminals of Moss, at most.
pub const MAX_RUNNING: usize = 24;
/// The scrollback of a terminal, in characters (UTF-16 units, as the screens count them).
pub const SCROLLBACK_CHARS: usize = 1_000_000;
/// The longest input of one `term.input`, in characters.
pub const MAX_INPUT_CHARS: usize = 64 * 1024;
/// Output that a screen did not confirm: the shell is paused above this ...
const HIGH_WATER: usize = 2 * 1024 * 1024;
/// ... and goes on below this.
const LOW_WATER: usize = 512 * 1024;
/// An ended terminal stays in the list for this long.
const KEEP_EXITED: Duration = Duration::from_secs(15 * 60);
/// Ended terminals in the list, at most.
const MAX_EXITED: usize = 64;
/// Keys that wait for a shell that does not read them, at most (bytes).
const MAX_QUEUED_INPUT: usize = 4 * 1024 * 1024;
/// Output is joined for this long, or until it has this many bytes.
const BATCH: Duration = Duration::from_millis(4);
const BATCH_BYTES: usize = 64 * 1024;
/// After the shell ended, its last output has this long to arrive.
const DRAIN: Duration = Duration::from_millis(500);
/// A shell that does not stop on SIGHUP gets SIGKILL after this long.
const KILL_AFTER: Duration = Duration::from_secs(3);
/// The longest title (a command line) of a terminal, in characters.
const TITLE_CHARS: usize = 80;
const COMMAND_CHARS: usize = 500;

const VERSION: &str = env!("CARGO_PKG_VERSION");

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
enum RunState {
    Running,
    Exited,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CommandInfo {
    line: String,
    started_at: String,
}

#[derive(Debug, Clone, Serialize)]
struct TaskInfo {
    id: String,
    name: String,
    command: String,
}

/// The record of a terminal that the screens get (`TermInfo` of Rumi).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Info {
    id: String,
    repo_id: String,
    title: String,
    shell: String,
    /// The folder of the shell in the project ("" is the root). None when it is outside the project.
    cwd: Option<String>,
    pid: Option<u32>,
    state: RunState,
    exit_code: Option<i32>,
    started_at: String,
    cols: u16,
    rows: u16,
    command: Option<CommandInfo>,
    marks: bool,
    kind: &'static str,
    task: Option<TaskInfo>,
}

fn info_value(info: &Info) -> Value {
    serde_json::to_value(info).unwrap_or(Value::Null)
}

/// A program that runs in a terminal of a project, with no shell: the sign-in or the
/// install of an assistant. The terminal ends with the program.
#[derive(Clone)]
pub struct TaskSpec {
    /// A stable id, for example "assist:claude:login". One id in a project is one live terminal.
    pub id: String,
    /// Shown as the title of the terminal, for example "Sign in to Claude".
    pub name: String,
    /// An absolute path, or a name that is on the PATH.
    pub program: String,
    pub args: Vec<String>,
    /// Added to the clean environment (they win over it).
    pub env: Vec<(String, String)>,
}

impl std::fmt::Debug for TaskSpec {
    // The values of the variables can be secrets: only their names show.
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TaskSpec")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("program", &self.program)
            .field("args", &self.args)
            .field("env", &self.env.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>())
            .finish()
    }
}

/// The length that a screen counts for a text: UTF-16 units, as JavaScript does.
pub(crate) fn u16_len(text: &str) -> usize {
    if text.is_ascii() { text.len() } else { text.encode_utf16().count() }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn check_repo_id(id: &str) -> Result<&str> {
    if enigma_core::repos::valid_id(id) {
        Ok(id)
    } else {
        Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."))
    }
}

pub(crate) fn check_term_id(id: &str) -> Result<&str> {
    let ok = id
        .strip_prefix("t_")
        .is_some_and(|t| (6..=20).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()));
    if ok { Ok(id) } else { Err(EngineError::invalid("A terminal id looks like \"t_ab12cd34ef\".")) }
}

pub(crate) fn check_size(cols: i64, rows: i64) -> Result<(u16, u16)> {
    let cols = u16::try_from(cols).ok().filter(|c| (2..=500).contains(c));
    let rows = u16::try_from(rows).ok().filter(|r| (1..=300).contains(r));
    match (cols, rows) {
        (Some(c), Some(r)) => Ok((c, r)),
        _ => Err(EngineError::invalid("A terminal has 2 to 500 columns and 1 to 300 rows.")),
    }
}

/// A new terminal id: "t_" and ten letters and digits (no "l", "o", "0", "1").
fn new_term_id() -> String {
    const ABC: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";
    let bytes: [u8; 10] = random_bytes();
    let tail: String = bytes.iter().map(|b| char::from(ABC[usize::from(*b) % ABC.len()])).collect();
    format!("t_{tail}")
}

/// What the shell wrote that Enigma reacts to, with the folder of a mark already made relative.
enum Applied {
    Prompt,
    Command(String),
    Run,
    Done(Option<i32>),
    Cwd(Option<String>),
}

struct State {
    info: Info,
    scroll: VecDeque<String>,
    scroll_size: usize,
    /// The connections that show this terminal, with the output that each did not confirm.
    viewers: HashMap<u64, usize>,
    paused: bool,
    pending_line: Option<String>,
    command_started: Option<Instant>,
    seq: u64,
}

enum Msg {
    Data(Vec<u8>),
    /// The pty has no more output.
    Eof,
    /// The shell ended: its exit code, or None when a signal stopped it.
    Exit(Option<i32>),
}

/// One shell in its pseudo terminal.
struct Term {
    id: String,
    repo_id: String,
    root: PathBuf,
    /// The id of the task, for a task terminal.
    task_id: Option<String>,
    core: Weak<Core>,
    state: Mutex<State>,
    /// Set once, when the terminal ended.
    ended: OnceLock<Instant>,
    gate: Arc<Gate>,
    master: Mutex<Option<Box<dyn portable_pty::MasterPty + Send>>>,
    input: Mutex<Option<std::sync::mpsc::Sender<Vec<u8>>>>,
    queued: Arc<AtomicUsize>,
    pid: u32,
    /// True when the shell was waited for. Its pid can be another process now: no more signals.
    reaped: Arc<AtomicBool>,
}

impl Term {
    fn state(&self) -> MutexGuard<'_, State> {
        lock(&self.state)
    }

    fn running(&self) -> bool {
        self.ended.get().is_none()
    }

    fn publish(&self, event: &str, data: Value) {
        if let Some(core) = self.core.upgrade() {
            core.bus.publish(event, data);
        }
    }

    /// An event for the connections that show this terminal only.
    fn to_viewers(&self, st: &State, event: &str, data: Value) {
        let mut conns: Vec<u64> = st.viewers.keys().copied().collect();
        conns.sort_unstable();
        if let Some(core) = self.core.upgrade() {
            core.bus.publish_to(event, data, &conns);
        }
    }

    /// Pause the shell when a screen is far behind, and go on when it caught up.
    fn flow(&self, st: &mut State) {
        if st.info.state != RunState::Running {
            return;
        }
        let most = st.viewers.values().copied().max().unwrap_or(0);
        if !st.paused && most > HIGH_WATER {
            st.paused = true;
            self.gate.set_paused(true);
        } else if st.paused && most < LOW_WATER {
            st.paused = false;
            self.gate.set_paused(false);
        }
    }

    /// New output: keep it, number it, send it to the screens that show the terminal.
    fn output(&self, st: &mut State, text: String) {
        if text.is_empty() {
            return;
        }
        let len = u16_len(&text);
        // One number for each chunk. A screen that attaches gets the number of the last chunk
        // in its copy of the output, and drops the chunks up to it.
        st.seq += 1;
        let seq = st.seq;
        if !st.viewers.is_empty() {
            self.to_viewers(st, "term.data", json!({ "id": self.id, "seq": seq, "data": text }));
            for unacked in st.viewers.values_mut() {
                *unacked += len;
            }
        }
        st.scroll_size += len;
        st.scroll.push_back(text);
        while st.scroll_size > SCROLLBACK_CHARS && st.scroll.len() > 1 {
            if let Some(old) = st.scroll.pop_front() {
                st.scroll_size -= u16_len(&old);
            }
        }
        self.flow(st);
    }

    fn on_mark(&self, st: &mut State, mark: Applied) {
        match mark {
            Applied::Prompt => {
                if !st.info.marks {
                    st.info.marks = true;
                    self.updated(st);
                }
            }
            Applied::Command(line) => st.pending_line = Some(line.chars().take(COMMAND_CHARS).collect()),
            Applied::Run => {
                let line = st.pending_line.take().unwrap_or_default();
                st.info.command = Some(CommandInfo { line: line.clone(), started_at: now_iso() });
                st.command_started = Some(Instant::now());
                st.info.title = if line.is_empty() { st.info.shell.clone() } else { line.chars().take(TITLE_CHARS).collect() };
                self.publish(
                    "term.command",
                    json!({ "id": self.id, "repoId": self.repo_id, "phase": "start", "line": line }),
                );
            }
            Applied::Done(exit_code) => {
                let Some(cmd) = st.info.command.take() else { return };
                let started = st.command_started.take();
                st.info.title = self.default_title(st);
                self.publish(
                    "term.command",
                    json!({
                        "id": self.id, "repoId": self.repo_id, "phase": "end", "line": cmd.line,
                        "exitCode": exit_code,
                        "durationMs": started.map_or(0, |s| s.elapsed().as_millis() as u64),
                    }),
                );
                // A command can change files. The screens check again.
                self.publish("fs.changed", json!({ "repoId": self.repo_id, "paths": [], "kind": "terminal" }));
            }
            Applied::Cwd(cwd) => {
                if cwd != st.info.cwd {
                    st.info.cwd = cwd;
                    self.updated(st);
                }
            }
        }
    }

    fn default_title(&self, st: &State) -> String {
        match &st.info.task {
            Some(task) => task.name.clone(),
            None => st.info.shell.clone(),
        }
    }

    /// Tell the screens the folder of a terminal and whether its marks work.
    fn updated(&self, st: &State) {
        self.publish(
            "term.updated",
            json!({ "id": self.id, "repoId": self.repo_id, "cwd": st.info.cwd, "marks": st.info.marks }),
        );
    }

    /// The folder of a mark, relative to the project: "" for the root, None outside it.
    async fn relative_cwd(&self, path: &str) -> Option<String> {
        let real = tokio::fs::canonicalize(path).await.unwrap_or_else(|_| PathBuf::from(path));
        paths::rel_of(&self.root, &real)
    }

    /// New text from the shell. False when the terminal ended: the pump stops.
    async fn deliver(&self, scanner: &mut MarkScanner, text: String) -> bool {
        let mut applied = Vec::new();
        for mark in scanner.feed(&text) {
            applied.push(match mark {
                Mark::Prompt => Applied::Prompt,
                Mark::Input => continue,
                Mark::Run => Applied::Run,
                Mark::Done(code) => Applied::Done(code),
                Mark::Command(line) => Applied::Command(line),
                Mark::Cwd(path) => Applied::Cwd(self.relative_cwd(&path).await),
            });
        }
        let mut st = self.state();
        if st.info.state == RunState::Exited {
            return false;
        }
        for mark in applied {
            self.on_mark(&mut st, mark);
        }
        self.output(&mut st, text);
        true
    }

    /// The terminal ended (with its lock held): tell the screens, and let go of the pty.
    fn ended(&self, st: &mut State, exit_code: Option<i32>) {
        if st.info.state == RunState::Exited {
            return;
        }
        st.info.state = RunState::Exited;
        st.info.exit_code = exit_code;
        st.info.pid = None;
        if let Some(cmd) = st.info.command.take() {
            let started = st.command_started.take();
            self.publish(
                "term.command",
                json!({
                    "id": self.id, "repoId": self.repo_id, "phase": "end", "line": cmd.line,
                    "exitCode": Value::Null,
                    "durationMs": started.map_or(0, |s| s.elapsed().as_millis() as u64),
                }),
            );
        }
        // The screens of the terminal get "term.stopped". All screens get "term.exit".
        self.to_viewers(st, "term.stopped", json!({ "id": self.id, "exitCode": exit_code }));
        self.publish(
            "term.exit",
            json!({ "id": self.id, "repoId": self.repo_id, "exitCode": exit_code, "kind": st.info.kind }),
        );
        let _ = self.ended.set(Instant::now());
        st.paused = false;
        self.gate.close();
        *lock(&self.input) = None;
        *lock(&self.master) = None;
        tracing::debug!(id = %self.id, "terminal ended");
    }

    /// SIGHUP (and SIGCONT, for a stopped job) to the shell and to all its jobs: the foreground
    /// and the background ones (macOS lists them by their terminal). Returns the process groups,
    /// for the SIGKILL that can follow.
    fn hangup(&self) -> Vec<i32> {
        if self.reaped.load(Ordering::SeqCst) {
            return Vec::new();
        }
        // The shell leads its own group: it was started as the leader of a new session.
        let mut groups: Vec<i32> = i32::try_from(self.pid).into_iter().collect();
        {
            let master = lock(&self.master);
            let foreground = master.as_ref().and_then(|m| m.process_group_leader());
            let on_tty = master.as_ref().and_then(|m| m.tty_name()).map(|tty| pty::groups_on_tty(&tty));
            for group in foreground.into_iter().chain(on_tty.into_iter().flatten()) {
                if !groups.contains(&group) {
                    groups.push(group);
                }
            }
        }
        for group in &groups {
            pty::signal_group(*group, Sig::Hup);
            pty::signal_group(*group, Sig::Cont);
        }
        groups
    }

    /// SIGKILL to these groups after a while. The group of the shell only when the shell is not
    /// waited for yet: its id can be another process now.
    fn kill_later(&self, groups: Vec<i32>) {
        if groups.is_empty() {
            return;
        }
        let reaped = self.reaped.clone();
        let shell = i32::try_from(self.pid).unwrap_or(0);
        let started = std::thread::Builder::new().name("moss-term-kill".into()).spawn(move || {
            std::thread::sleep(KILL_AFTER);
            sigkill(&groups, shell, reaped.load(Ordering::SeqCst));
        });
        if started.is_err() {
            tracing::warn!("no thread for the kill timer of a terminal");
        }
    }

    /// Stop a running terminal (with its lock held): SIGHUP now, SIGKILL later.
    fn stop(&self, st: &mut State) {
        if st.info.state != RunState::Running {
            return;
        }
        let groups = self.hangup();
        self.kill_later(groups);
        self.ended(st, None);
    }

    fn attach_value(&self, st: &State) -> Value {
        let scrollback: String = st.scroll.iter().map(String::as_str).collect();
        json!({ "terminal": info_value(&st.info), "scrollback": scrollback, "seq": st.seq })
    }
}

/// A place in the limits for a terminal that is starting.
struct Slot<'a> {
    terms: &'a Terms,
    repo_id: String,
    placed: bool,
}

impl Drop for Slot<'_> {
    fn drop(&mut self) {
        if !self.placed {
            let mut inner = lock(&self.terms.inner);
            if let Some(at) = inner.pending.iter().position(|r| *r == self.repo_id) {
                inner.pending.swap_remove(at);
            }
        }
    }
}

#[derive(Default)]
struct Inner {
    list: Vec<Arc<Term>>,
    /// The projects of the terminals that are starting.
    pending: Vec<String>,
}

impl Inner {
    /// Forget the ended terminals that are old, and the oldest ones when there are too many.
    fn sweep(&mut self) {
        self.list.retain(|t| t.ended.get().is_none_or(|at| at.elapsed() < KEEP_EXITED));
        let mut exited = self.list.iter().filter(|t| !t.running()).count();
        if exited > MAX_EXITED {
            self.list.retain(|t| {
                if t.running() || exited <= MAX_EXITED {
                    true
                } else {
                    exited -= 1;
                    false
                }
            });
        }
    }
}

/// The terminals of Enigma. `register` makes it and gives it back.
pub struct Terms {
    inner: Mutex<Inner>,
    /// One task terminal is opened at a time, so one task id is one terminal.
    task_gate: tokio::sync::Mutex<()>,
    closed: AtomicBool,
}

/// What to start in a new terminal.
pub(crate) enum Kind {
    Shell { choice: ShellChoice, cwd: Option<String>, truecolor: bool },
    Task(TaskSpec),
}

struct Prepared {
    spawned: Spawned,
    shell_name: String,
    rel_cwd: String,
    info_task: Option<TaskInfo>,
}

impl Terms {
    pub(crate) fn new() -> Arc<Self> {
        Arc::new(Self {
            inner: Mutex::new(Inner::default()),
            task_gate: tokio::sync::Mutex::new(()),
            closed: AtomicBool::new(false),
        })
    }

    /// Open a terminal that runs a program of a project (a task), with no shell. Needs the
    /// consent "shell" of the project. It gives what `term.open` gives: `{ terminal, scrollback, seq }`.
    ///
    /// One task id in a project is one live terminal: when it runs, this call attaches the
    /// connection to it and gives its scrollback, and no second program starts.
    pub async fn open_task(
        &self,
        ctx: &Ctx,
        repo_id: &str,
        task: TaskSpec,
        cols: u16,
        rows: u16,
    ) -> Result<Value> {
        check_repo_id(repo_id)?;
        let (cols, rows) = check_size(i64::from(cols), i64::from(rows))?;
        check_task(&task)?;
        let repo = ctx.core.require(repo_id, Scope::Shell)?;
        let _one_at_a_time = self.task_gate.lock().await;
        if let Some(live) = self.live_task(repo_id, &task.id) {
            let mut st = live.state();
            st.viewers.insert(ctx.conn.id, 0);
            live.flow(&mut st);
            return Ok(live.attach_value(&st));
        }
        // An ended terminal of this task goes away: the new one takes its place.
        self.forget_ended_task(repo_id, &task.id);
        self.start(ctx, repo, Kind::Task(task), cols, rows).await
    }

    fn live_task(&self, repo_id: &str, task_id: &str) -> Option<Arc<Term>> {
        let inner = lock(&self.inner);
        inner
            .list
            .iter()
            .find(|t| t.running() && t.repo_id == repo_id && t.task_id.as_deref() == Some(task_id))
            .cloned()
    }

    fn forget_ended_task(&self, repo_id: &str, task_id: &str) {
        let gone: Vec<Arc<Term>> = {
            let mut inner = lock(&self.inner);
            let (gone, keep) = std::mem::take(&mut inner.list)
                .into_iter()
                .partition(|t| !t.running() && t.repo_id == repo_id && t.task_id.as_deref() == Some(task_id));
            inner.list = keep;
            gone
        };
        for t in gone {
            t.publish("term.closed", json!({ "id": t.id, "repoId": t.repo_id }));
        }
    }

    /// `term.open`.
    pub(crate) async fn open(&self, ctx: &Ctx, repo_id: &str, size: (i64, i64), kind: Kind) -> Result<Value> {
        check_repo_id(repo_id)?;
        let (cols, rows) = check_size(size.0, size.1)?;
        let repo = ctx.core.require(repo_id, Scope::Shell)?;
        self.start(ctx, repo, kind, cols, rows).await
    }

    fn reserve(&self, repo_id: &str) -> Result<Slot<'_>> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(EngineError::unavailable("Moss stops."));
        }
        let mut inner = lock(&self.inner);
        inner.sweep();
        let in_repo = inner.list.iter().filter(|t| t.running() && t.repo_id == repo_id).count()
            + inner.pending.iter().filter(|r| *r == repo_id).count();
        if in_repo >= MAX_PER_REPO {
            return Err(EngineError::limit(format!("A project can have at most {MAX_PER_REPO} open terminals.")));
        }
        let all = inner.list.iter().filter(|t| t.running()).count() + inner.pending.len();
        if all >= MAX_RUNNING {
            return Err(EngineError::limit(format!("Moss can have at most {MAX_RUNNING} open terminals.")));
        }
        inner.pending.push(repo_id.to_owned());
        Ok(Slot { terms: self, repo_id: repo_id.to_owned(), placed: false })
    }

    async fn start(&self, ctx: &Ctx, repo: Repo, kind: Kind, cols: u16, rows: u16) -> Result<Value> {
        let mut slot = self.reserve(&repo.id)?;
        let id = new_term_id();
        let task_id = match &kind {
            Kind::Task(t) => Some(t.id.clone()),
            Kind::Shell { .. } => None,
        };
        let data_dir = ctx.core.data_dir.clone();
        let home = ctx.core.home.clone();
        let root = repo.root.clone();
        let prepared = tokio::task::spawn_blocking(move || prepare(kind, &root, &data_dir, &home, cols, rows))
            .await
            .map_err(|_| EngineError::internal("The terminal did not start. Moss logged it."))??;
        let Prepared { spawned, shell_name, rel_cwd, info_task } = prepared;
        let Spawned { master, writer, reader, child, pid } = spawned;
        let task_name = info_task.as_ref().map(|t| t.name.clone());
        let kind_name = if info_task.is_some() { "task" } else { "shell" };
        let info = Info {
            id: id.clone(),
            repo_id: repo.id.clone(),
            title: task_name.clone().unwrap_or_else(|| shell_name.clone()),
            shell: shell_name.clone(),
            cwd: Some(rel_cwd),
            pid: Some(pid),
            state: RunState::Running,
            exit_code: None,
            started_at: now_iso(),
            cols,
            rows,
            command: None,
            marks: false,
            kind: kind_name,
            task: info_task,
        };
        let gate = Arc::new(Gate::default());
        let reaped = Arc::new(AtomicBool::new(false));
        let queued = Arc::new(AtomicUsize::new(0));
        let (key_tx, key_rx) = std::sync::mpsc::channel::<Vec<u8>>();
        let term = Arc::new(Term {
            id: id.clone(),
            repo_id: repo.id.clone(),
            root: repo.root.clone(),
            task_id,
            core: Arc::downgrade(&ctx.core),
            state: Mutex::new(State {
                info,
                scroll: VecDeque::new(),
                scroll_size: 0,
                viewers: HashMap::from([(ctx.conn.id, 0)]),
                paused: false,
                pending_line: None,
                command_started: None,
                seq: 0,
            }),
            ended: OnceLock::new(),
            gate: gate.clone(),
            master: Mutex::new(Some(master)),
            input: Mutex::new(Some(key_tx)),
            queued: queued.clone(),
            pid,
            reaped: reaped.clone(),
        });

        // The threads. When one cannot start, the shell stops again.
        let (tx, rx) = mpsc::channel::<Msg>(32);
        let started = start_threads(&id, reader, writer, child, key_rx, queued, gate, reaped, pid, tx);
        if let Err(e) = started {
            let groups = term.hangup();
            term.kill_later(groups);
            return Err(e);
        }
        tokio::spawn(pump(term.clone(), rx));

        {
            let mut inner = lock(&self.inner);
            inner.list.push(term.clone());
            if let Some(at) = inner.pending.iter().position(|r| *r == repo.id) {
                inner.pending.swap_remove(at);
            }
            slot.placed = true;
        }
        tracing::debug!(id = %id, repo = %repo.id, kind = kind_name, "terminal opened");
        let mut event = json!({ "id": id, "repoId": repo.id, "shell": shell_name, "kind": kind_name });
        if let Some(name) = task_name {
            event["task"] = json!(name);
        }
        term.publish("term.opened", event);
        let st = term.state();
        Ok(term.attach_value(&st))
    }

    fn get(&self, id: &str, repo_id: &str) -> Result<Arc<Term>> {
        let mut inner = lock(&self.inner);
        inner.sweep();
        inner
            .list
            .iter()
            .find(|t| t.id == id && t.repo_id == repo_id)
            .cloned()
            .ok_or_else(|| EngineError::not_found("No terminal has this id."))
    }

    /// `term.attach`: this connection shows the terminal; it gets the kept output first.
    pub(crate) fn attach(&self, conn: u64, id: &str, repo_id: &str) -> Result<Value> {
        let term = self.get(id, repo_id)?;
        let mut st = term.state();
        st.viewers.insert(conn, 0);
        term.flow(&mut st);
        Ok(term.attach_value(&st))
    }

    /// `term.detach`: the output stops for this connection; the terminal goes on.
    pub(crate) fn detach(&self, conn: u64, id: &str, repo_id: &str) -> Result<bool> {
        let term = self.get(id, repo_id)?;
        let mut st = term.state();
        let had = st.viewers.remove(&conn).is_some();
        term.flow(&mut st);
        Ok(had)
    }

    /// `term.input`: keys or pasted text, in order.
    pub(crate) fn input(&self, id: &str, repo_id: &str, data: &str) -> Result<()> {
        let term = self.get(id, repo_id)?;
        if !term.running() {
            return Err(EngineError::conflict("The terminal has stopped."));
        }
        let bytes = data.as_bytes().to_vec();
        let n = bytes.len();
        if term.queued.fetch_add(n, Ordering::SeqCst) + n > MAX_QUEUED_INPUT {
            term.queued.fetch_sub(n, Ordering::SeqCst);
            return Err(EngineError::busy("The terminal does not read its input. Wait, or close it."));
        }
        let sent = lock(&term.input).as_ref().is_some_and(|tx| tx.send(bytes).is_ok());
        if !sent {
            term.queued.fetch_sub(n, Ordering::SeqCst);
            return Err(EngineError::conflict("The terminal has stopped."));
        }
        Ok(())
    }

    /// `term.resize`.
    pub(crate) fn resize(&self, id: &str, repo_id: &str, cols: u16, rows: u16) -> Result<()> {
        let term = self.get(id, repo_id)?;
        let running = {
            let mut st = term.state();
            st.info.cols = cols;
            st.info.rows = rows;
            st.info.state == RunState::Running
        };
        if running && let Some(master) = lock(&term.master).as_ref() {
            let size = portable_pty::PtySize { rows, cols, pixel_width: 0, pixel_height: 0 };
            if let Err(e) = master.resize(size) {
                // The shell ended at the same time.
                tracing::debug!(id = %term.id, "resize failed: {e}");
            }
        }
        Ok(())
    }

    /// `term.ack`: the connection showed this much output (flow control).
    pub(crate) fn ack(&self, conn: u64, id: &str, repo_id: &str, chars: usize) -> Result<()> {
        let term = self.get(id, repo_id)?;
        let mut st = term.state();
        if let Some(unacked) = st.viewers.get_mut(&conn) {
            *unacked = unacked.saturating_sub(chars);
        }
        term.flow(&mut st);
        Ok(())
    }

    /// `term.close`: the shell and its commands stop, and the terminal leaves the list.
    pub(crate) fn close(&self, id: &str, repo_id: &str) -> Result<bool> {
        let term = self.get(id, repo_id)?;
        {
            let mut st = term.state();
            term.stop(&mut st);
        }
        lock(&self.inner).list.retain(|t| t.id != id);
        term.publish("term.closed", json!({ "id": id, "repoId": repo_id }));
        Ok(true)
    }

    /// `term.list`: the terminals, with the command that runs in each one. Other modules read
    /// it too: the ports of the shells (`run.ports`) and the programs that Gauge measures.
    pub fn list(&self, repo_id: Option<&str>) -> Value {
        let terms: Vec<Arc<Term>> = {
            let mut inner = lock(&self.inner);
            inner.sweep();
            inner.list.iter().filter(|t| repo_id.is_none_or(|r| t.repo_id == r)).cloned().collect()
        };
        let infos: Vec<Value> = terms.iter().map(|t| info_value(&t.state().info)).collect();
        json!({ "terminals": infos })
    }

    /// A connection ended: its terminals go on, and it shows none of them.
    pub(crate) fn disconnected(&self, conn: u64) {
        let terms: Vec<Arc<Term>> = lock(&self.inner).list.clone();
        for term in terms {
            let mut st = term.state();
            if st.viewers.remove(&conn).is_some() {
                term.flow(&mut st);
            }
        }
    }

    /// The consent "shell" ended (reason "consent"), or the project left the list: its terminals stop.
    pub(crate) fn kill_repo(&self, repo_id: &str, reason: &str) -> usize {
        let terms: Vec<Arc<Term>> = lock(&self.inner).list.iter().filter(|t| t.repo_id == repo_id).cloned().collect();
        let mut stopped = 0;
        for term in terms {
            let mut st = term.state();
            if st.info.state != RunState::Running {
                continue;
            }
            term.output(&mut st, format!("\r\n[Moss stopped this terminal: {reason}]\r\n"));
            term.stop(&mut st);
            stopped += 1;
        }
        stopped
    }

    /// Stop every shell now: SIGHUP, and SIGKILL after a second for the ones that stay.
    /// This runs when the terminals are dropped (the engine ends), so no shell outlives Moss.
    pub fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let terms: Vec<Arc<Term>> = lock(&self.inner).list.clone();
        let mut waiting = Vec::new();
        for term in &terms {
            if term.reaped.load(Ordering::SeqCst) {
                continue;
            }
            let groups = term.hangup();
            waiting.push((term.reaped.clone(), i32::try_from(term.pid).unwrap_or(0), groups));
        }
        let end = Instant::now() + Duration::from_secs(1);
        while Instant::now() < end && waiting.iter().any(|(reaped, _, _)| !reaped.load(Ordering::SeqCst)) {
            std::thread::sleep(Duration::from_millis(10));
        }
        // What stays gets SIGKILL: shells that ignore SIGHUP, and jobs that do.
        for (reaped, shell, groups) in waiting {
            sigkill(&groups, shell, reaped.load(Ordering::SeqCst));
        }
        for term in &terms {
            term.gate.close();
        }
    }

    /// How many terminals run now.
    pub fn running(&self) -> usize {
        lock(&self.inner).list.iter().filter(|t| t.running()).count()
    }
}

impl Drop for Terms {
    fn drop(&mut self) {
        let any = !self.closed.load(Ordering::SeqCst) && lock(&self.inner).list.iter().any(|t| !t.reaped.load(Ordering::SeqCst));
        if any {
            self.shutdown();
        }
    }
}

fn check_task(task: &TaskSpec) -> Result<()> {
    let plain = |s: &str, max: usize| !s.is_empty() && s.chars().count() <= max && !s.chars().any(char::is_control);
    if !plain(&task.id, 200) || !plain(&task.name, 200) {
        return Err(EngineError::invalid("A task has an id and a name of 1 to 200 plain characters."));
    }
    if task.program.is_empty() || task.program.contains('\0') || task.args.iter().any(|a| a.contains('\0')) {
        return Err(EngineError::invalid("A task has a program, and no argument has a NUL byte."));
    }
    if task.args.len() > 256 {
        return Err(EngineError::invalid("A task has at most 256 arguments."));
    }
    for (k, v) in &task.env {
        if k.is_empty() || k.contains(['=', '\0']) || v.contains('\0') {
            return Err(EngineError::invalid("A variable of a task has a name, and no \"=\" or NUL byte."));
        }
    }
    Ok(())
}

/// The program of a task as an absolute path. A name is searched in the absolute folders of `path`.
fn find_program(program: &str, path: Option<&std::ffi::OsStr>) -> Result<PathBuf> {
    let missing = || EngineError::not_found(format!("The program \"{program}\" is not installed."));
    let runs = |p: &Path| {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(p).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    };
    if Path::new(program).is_absolute() {
        return if runs(Path::new(program)) { Ok(PathBuf::from(program)) } else { Err(missing()) };
    }
    if program.contains('/') {
        return Err(EngineError::invalid("A program is an absolute path, or a name on the PATH."));
    }
    let path = path.ok_or_else(missing)?;
    std::env::split_paths(path)
        // A relative folder of the PATH would be the folder of the project: it does not count.
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(program))
        .find(|p| runs(p))
        .ok_or_else(missing)
}

/// A command line for people to read (the info of a task): arguments with a space are quoted.
fn display_command(program: &str, args: &[String]) -> String {
    let quote = |s: &str| {
        if !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || "-_./:=@%+,".contains(c)) {
            s.to_owned()
        } else {
            format!("'{}'", s.replace('\'', "'\\''"))
        }
    };
    std::iter::once(program).chain(args.iter().map(String::as_str)).map(quote).collect::<Vec<_>>().join(" ")
}

fn base_name(file: &str) -> String {
    Path::new(file).file_name().and_then(|n| n.to_str()).unwrap_or(file).to_owned()
}

/// SIGKILL to process groups. The group of the shell is left alone when the shell was waited for.
fn sigkill(groups: &[i32], shell_group: i32, shell_reaped: bool) {
    for group in groups {
        if *group == shell_group && shell_reaped {
            continue;
        }
        pty::signal_group(*group, Sig::Kill);
    }
}

/// Everything that touches the disk before a shell starts, then the start. Blocking.
fn prepare(kind: Kind, root: &Path, data_dir: &Path, home: &Path, cols: u16, rows: u16) -> Result<Prepared> {
    let env_shell = std::env::var("SHELL").ok();
    match kind {
        Kind::Shell { choice, cwd, truecolor } => {
            let abs = match cwd.as_deref() {
                None | Some("") => root.to_path_buf(),
                Some(rel) => paths::resolve(root, rel)?,
            };
            if !std::fs::metadata(&abs)?.is_dir() {
                return Err(EngineError::path("The folder of a terminal must be a folder."));
            }
            let real = abs.canonicalize()?;
            let Some(rel_cwd) = paths::rel_of(root, &real) else {
                return Err(EngineError::path("The path leaves the folder of the project."));
            };
            let file = env::resolve_shell(choice, env_shell.as_deref())?;
            let shell_name = base_name(&file);
            let shells = if matches!(shell_name.as_str(), "zsh" | "bash") {
                // Your own shell files are not changed: the files of Enigma read them.
                match env::write_shell_files(data_dir) {
                    Ok(dir) => Some(dir),
                    Err(e) => {
                        tracing::warn!("the shell integration files were not written: {e}");
                        None
                    }
                }
            } else {
                None
            };
            let plan = env::plan(&shell_name, shells.as_deref(), std::env::var_os("ZDOTDIR"));
            let mut vars = env::clean_env(std::env::vars_os(), home, &file, truecolor, VERSION);
            vars.extend(plan.extra_env);
            let spawned = pty::spawn(&Launch { file: &file, args: &plan.args, cwd: &real, env: &vars, cols, rows })?;
            Ok(Prepared { spawned, shell_name, rel_cwd, info_task: None })
        }
        Kind::Task(task) => {
            let shell = env::resolve_shell(ShellChoice::Default, env_shell.as_deref()).unwrap_or_else(|_| "/bin/sh".to_owned());
            let mut vars = env::clean_env(std::env::vars_os(), home, &shell, true, VERSION);
            let path = vars.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone());
            for (k, v) in &task.env {
                vars.retain(|(name, _)| name != k.as_str());
                vars.push((OsString::from(k), OsString::from(v)));
            }
            // A PATH that the task sets is the one that finds its own program.
            let path = vars.iter().find(|(k, _)| k == "PATH").map(|(_, v)| v.clone()).or(path);
            let program = find_program(&task.program, path.as_deref())?;
            let file = program.to_string_lossy().into_owned();
            let spawned = pty::spawn(&Launch { file: &file, args: &task.args, cwd: root, env: &vars, cols, rows })?;
            let command = display_command(&task.program, &task.args);
            Ok(Prepared {
                spawned,
                shell_name: base_name(&file),
                rel_cwd: String::new(),
                info_task: Some(TaskInfo { id: task.id, name: task.name, command }),
            })
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn start_threads(
    id: &str,
    mut reader: Box<dyn std::io::Read + Send>,
    mut writer: Box<dyn std::io::Write + Send>,
    mut child: Box<dyn portable_pty::Child + Send + Sync>,
    keys: std::sync::mpsc::Receiver<Vec<u8>>,
    queued: Arc<AtomicUsize>,
    gate: Arc<Gate>,
    reaped: Arc<AtomicBool>,
    pid: u32,
    tx: mpsc::Sender<Msg>,
) -> Result<()> {
    let fail = |e: std::io::Error| EngineError::internal(format!("Moss could not start the threads of a terminal: {e}"));
    let name = |part: &str| format!("moss-term-{part}-{}", id.trim_start_matches("t_"));

    let reader_tx = tx.clone();
    std::thread::Builder::new().name(name("r")).spawn(move || {
        use std::io::Read;
        let mut buf = vec![0u8; 16 * 1024];
        loop {
            if !gate.wait_open() {
                break;
            }
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if reader_tx.blocking_send(Msg::Data(buf[..n].to_vec())).is_err() {
                        return;
                    }
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                Err(_) => break,
            }
        }
        let _ = reader_tx.blocking_send(Msg::Eof);
    }).map_err(fail)?;

    std::thread::Builder::new().name(name("w")).spawn(move || {
        use std::io::Write;
        while let Ok(bytes) = keys.recv() {
            let n = bytes.len();
            let ok = writer.write_all(&bytes).and_then(|()| writer.flush()).is_ok();
            queued.fetch_sub(n, Ordering::SeqCst);
            if !ok {
                break;
            }
        }
    }).map_err(fail)?;

    std::thread::Builder::new().name(name("x")).spawn(move || {
        let status = child.wait();
        reaped.store(true, Ordering::SeqCst);
        // What the shell left in its own process group goes with it.
        if let Ok(group) = i32::try_from(pid) {
            pty::signal_group(group, Sig::Kill);
        }
        let code = match status {
            Ok(s) if s.signal().is_none() => i32::try_from(s.exit_code()).ok(),
            _ => None,
        };
        let _ = tx.blocking_send(Msg::Exit(code));
    }).map_err(fail)?;
    Ok(())
}

/// Join the output, read its marks, keep it, send it. Ends when the shell ended and its output is in.
async fn pump(term: Arc<Term>, mut rx: mpsc::Receiver<Msg>) {
    let mut utf8 = Utf8Stream::default();
    let mut scanner = MarkScanner::default();
    let mut exit: Option<Option<i32>> = None;
    let mut eof = false;
    let mut drain_until: Option<tokio::time::Instant> = None;
    let mut next: Option<Msg> = None;
    loop {
        let msg = match next.take() {
            Some(m) => m,
            None => {
                let got = match drain_until {
                    Some(at) => timeout_at(at, rx.recv()).await.unwrap_or(None),
                    None => rx.recv().await,
                };
                match got {
                    Some(m) => m,
                    None => break,
                }
            }
        };
        match msg {
            Msg::Data(mut bytes) => {
                let until = tokio::time::Instant::now() + BATCH;
                while bytes.len() < BATCH_BYTES {
                    match timeout_at(until, rx.recv()).await {
                        Ok(Some(Msg::Data(more))) => bytes.extend_from_slice(&more),
                        Ok(Some(other)) => {
                            next = Some(other);
                            break;
                        }
                        Ok(None) | Err(_) => break,
                    }
                }
                let text = utf8.push(&bytes);
                if !text.is_empty() && !term.deliver(&mut scanner, text).await {
                    break;
                }
            }
            Msg::Eof => {
                eof = true;
                if exit.is_some() {
                    break;
                }
            }
            Msg::Exit(code) => {
                exit = Some(code);
                drain_until = Some(tokio::time::Instant::now() + DRAIN);
                if eof {
                    break;
                }
            }
        }
    }
    let mut st = term.state();
    term.ended(&mut st, exit.flatten());
}
