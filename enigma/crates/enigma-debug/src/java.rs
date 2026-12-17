//! The debug adapter of Moss for Java. It starts a JVM with the JDWP agent of the JDK, and it
//! drives the JVM with the JDWP client of Moss (`jdwp`).
//!
//! - The agent listens only on 127.0.0.1, on a port that it picks itself. Moss reads the port
//!   from the first line of the JVM and connects at once. The agent takes one debugger only.
//! - The JVM runs in its own process group. A stop ends the whole group.
//! - Moss has no Java evaluator. Conditions, log points and `evaluate` read names, fields,
//!   indexes and lengths, and compare values (see `jexpr`). They call no method, so they never run
//!   code of the program.
//! - A breakpoint stops all threads. Steps skip the classes of the JDK.
//! - Paths are absolute. The manager changes them to repo paths and masks the values.

use crate::jdwp::{self, JValue, JdwpClient, JdwpEvent, Location, MemberInfo, Modifier, VariableInfo, acc, class_status, code, event, step_depth, suspend, thread_status};
use crate::jexpr::*;
use crate::javasrc::*;
use crate::proc::{self, Exit};
use crate::types::*;
use enigma_core::{EngineError, Result};
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;
use tokio::sync::{Notify, mpsc, oneshot, watch};

const START_MS: u64 = 60_000;
const WATCH_MS: u64 = 3_000;
const STEP_EXCLUDES: [&str; 4] = ["java.*", "jdk.*", "sun.*", "javax.*"];
const EXCEPTION_EXCLUDES: [&str; 3] = ["java.*", "jdk.*", "sun.*"];
const CONDITION_HELP: &str = "Moss can read names, fields, indexes, numbers, strings and comparisons in a Java condition.";
const LOG_HELP: &str = "Moss can read names, fields, indexes, numbers, strings and comparisons in the {…} parts of a Java log message.";
const EVALUATE_HELP: &str = "Moss can read names, fields, indexes, numbers, strings and comparisons in Java. It calls no method.";
const BOXES: [&str; 8] = [
    "java.lang.Integer",
    "java.lang.Long",
    "java.lang.Short",
    "java.lang.Byte",
    "java.lang.Character",
    "java.lang.Boolean",
    "java.lang.Float",
    "java.lang.Double",
];

fn invalid(m: impl Into<String>) -> EngineError {
    EngineError::invalid(m)
}

/// The condition and the log message of a breakpoint, as Moss reads them.
struct BpDef {
    condition: Option<Expr>,
    condition_text: Option<String>,
    log: Option<Vec<LogPart>>,
}

struct Bp {
    line: i32,
    /// The line where the breakpoint really is, when Moss knows it.
    real_line: Option<i32>,
    valid: bool,
    def: Arc<BpDef>,
    requests: Vec<i32>,
}

struct FileState {
    pkg: String,
    source_name: String,
    tops: Vec<String>,
    types: Vec<String>,
    bps: Vec<Bp>,
    /// The ClassPrepare requests for the classes of the file that load later.
    prepares: Vec<i32>,
    /// The loaded classes of the file that have their breakpoints.
    classes: HashSet<u64>,
}

#[derive(Clone)]
struct FrameRef {
    thread: u64,
    frame: u64,
    location: Location,
}

#[derive(Clone)]
enum RefTarget {
    Locals(FrameRef),
    Object(u64),
    Array { id: u64, signature: String },
    Statics(u64),
}

#[derive(Clone)]
struct Stop {
    reason: PauseReason,
    thread: u64,
    text: Option<String>,
}

struct Described {
    value: String,
    ty: Option<String>,
    reference: i64,
}

enum Outcome {
    Hold,
    Stop(Stop),
}

struct LaunchInfo {
    program: String,
    classpath: Vec<String>,
    stop_on_entry: bool,
    watch: bool,
}

struct S {
    launch: Option<LaunchInfo>,
    events: Option<Arc<dyn AdapterEvents>>,
    client: Option<Arc<JdwpClient>>,
    caps: jdwp::Capabilities,
    pid: u32,
    exit: Option<watch::Receiver<Option<Exit>>>,
    stdin: Option<Arc<tokio::sync::Mutex<ChildStdin>>>,
    readers: Vec<tokio::task::JoinHandle<()>>,
    port_tx: Option<oneshot::Sender<std::result::Result<u16, EngineError>>>,
    head: String,
    port_found: bool,
    /// True after `ended`: nothing more happens.
    done: bool,
    /// True when the VM died or its connection closed: no more requests.
    ending: bool,
    stopping: bool,
    configured: bool,
    /// True while the screens see the program paused.
    paused: bool,
    /// Stops that came while the program was paused. Each one holds one suspension of the VM.
    queued: VecDeque<Stop>,
    main_thread: Option<u64>,
    exit_code: Option<i32>,
    stderr_tail: String,
    files: HashMap<String, FileState>,
    bp_requests: HashMap<i32, Arc<BpDef>>,
    prepare_files: HashMap<i32, String>,
    entry_prepare: Option<i32>,
    entry_breakpoints: HashSet<i32>,
    step_requests: HashSet<i32>,
    exception_request: Option<i32>,
    exception_mode: ExceptionMode,
    thread_nums: HashMap<u64, i64>,
    thread_ids: HashMap<i64, u64>,
    frame_refs: HashMap<i64, FrameRef>,
    refs: HashMap<i64, RefTarget>,
    next_frame: i64,
    next_ref: i64,
    next_thread: i64,
    threads_timer: bool,
    watching: bool,
    seen_deadlocks: HashSet<String>,
    signatures: HashMap<u64, String>,
    method_lists: HashMap<u64, Arc<Vec<MemberInfo>>>,
    field_lists: HashMap<u64, Arc<Vec<MemberInfo>>>,
    chains: HashMap<u64, Arc<Vec<u64>>>,
    line_tables: HashMap<(u64, u64), Option<Arc<Vec<jdwp::LineEntry>>>>,
    var_tables: HashMap<(u64, u64), Option<Arc<Vec<VariableInfo>>>>,
    source_paths: HashMap<u64, Option<String>>,
    sources: Option<Arc<SourceIndex>>,
}

pub struct JavaAdapter {
    state: Mutex<S>,
    /// One step at a time: events, breakpoint changes and the run control.
    excl: tokio::sync::Mutex<()>,
    vm_started: Notify,
    ended: Notify,
    done_flag: AtomicBool,
}

impl JavaAdapter {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(S {
                launch: None,
                events: None,
                client: None,
                caps: jdwp::Capabilities::default(),
                pid: 0,
                exit: None,
                stdin: None,
                readers: Vec::new(),
                port_tx: None,
                head: String::new(),
                port_found: false,
                done: false,
                ending: false,
                stopping: false,
                configured: false,
                paused: false,
                queued: VecDeque::new(),
                main_thread: None,
                exit_code: None,
                stderr_tail: String::new(),
                files: HashMap::new(),
                bp_requests: HashMap::new(),
                prepare_files: HashMap::new(),
                entry_prepare: None,
                entry_breakpoints: HashSet::new(),
                step_requests: HashSet::new(),
                exception_request: None,
                exception_mode: ExceptionMode::None,
                thread_nums: HashMap::new(),
                thread_ids: HashMap::new(),
                frame_refs: HashMap::new(),
                refs: HashMap::new(),
                next_frame: 1,
                next_ref: 1,
                next_thread: 1,
                threads_timer: false,
                watching: false,
                seen_deadlocks: HashSet::new(),
                signatures: HashMap::new(),
                method_lists: HashMap::new(),
                field_lists: HashMap::new(),
                chains: HashMap::new(),
                line_tables: HashMap::new(),
                var_tables: HashMap::new(),
                source_paths: HashMap::new(),
                sources: None,
            }),
            excl: tokio::sync::Mutex::new(()),
            vm_started: Notify::new(),
            ended: Notify::new(),
            done_flag: AtomicBool::new(false),
        })
    }

    fn st(&self) -> MutexGuard<'_, S> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn events(&self) -> Option<Arc<dyn AdapterEvents>> {
        self.st().events.clone()
    }

    fn output(&self, stream: Stream, text: String) {
        if self.done_flag.load(Ordering::SeqCst) || text.is_empty() {
            return;
        }
        if let Some(ev) = self.events() {
            ev.output(stream, text);
        }
    }

    // -----------------------------------------------------------------------------------------
    // Start and end

    pub async fn start(self: &Arc<Self>, launch: &Launch, events: Arc<dyn AdapterEvents>) -> Result<Option<u32>> {
        {
            let mut st = self.st();
            if st.launch.is_some() {
                return Err(EngineError::conflict("This adapter started a program already."));
            }
            st.launch = Some(LaunchInfo {
                program: launch.program.clone(),
                classpath: launch.classpath.clone(),
                stop_on_entry: launch.stop_on_entry,
                watch: launch.watch || launch.mode == Mode::Watch,
            });
            st.events = Some(events);
        }
        match self.start_inner(launch).await {
            Ok(pid) => Ok(Some(pid)),
            Err(e) => {
                self.kill().await;
                let code = self.st().exit_code;
                self.finish(code, Some(e.message.clone()));
                Err(e)
            }
        }
    }

    async fn start_inner(self: &Arc<Self>, launch: &Launch) -> Result<u32> {
        let started = Instant::now();
        let left = || Duration::from_millis(START_MS).saturating_sub(started.elapsed());
        let java = launch
            .tools
            .java
            .clone()
            .filter(|j| j.is_absolute())
            .ok_or_else(|| EngineError::unavailable("Moss found no Java on this computer."))?;
        if !crate::manager::is_java_class_name(&launch.program) {
            return Err(invalid("A Java program is the name of a main class, for example \"com.shop.App\"."));
        }
        if launch.classpath.is_empty() {
            return Err(invalid("A Java program needs a classpath."));
        }
        if launch.classpath.iter().any(|p| !Path::new(p).is_absolute() || p.contains(':')) {
            return Err(invalid("Each part of the classpath must be an absolute path."));
        }
        if !launch.cwd.is_absolute() {
            return Err(invalid("The folder of the program must be an absolute path."));
        }
        let deadline = Instant::now() + left();
        let root = launch.cwd.clone();
        let indexing = tokio::task::spawn_blocking(move || SourceIndex::build(&root, deadline));
        let port = self.spawn_java(&java, launch, left()).await?;
        let me = self.clone();
        let client = JdwpClient::connect(port, left().min(Duration::from_secs(10)), move |_| me.on_closed()).await?;
        self.st().client = Some(client.clone());
        let (tx, mut rx) = mpsc::unbounded_channel::<jdwp::EventSet>();
        client.listen(move |set| {
            let _ = tx.send(set);
        });
        let me = self.clone();
        tokio::spawn(async move {
            while let Some(set) = rx.recv().await {
                me.handle(set).await;
            }
        });
        // The VM sends VMStart, and it waits suspended for configurationDone.
        let wait = async {
            let mut exit = self.st().exit.clone();
            tokio::select! {
                _ = self.vm_started.notified() => Ok(()),
                _ = async { if let Some(e) = exit.as_mut() { proc::wait_exit(e, left()).await; } else { std::future::pending::<()>().await } } => {
                    if self.st().exit.as_ref().is_some_and(|e| e.borrow().is_some()) {
                        Err(EngineError::unavailable("The JVM stopped before it was ready."))
                    } else {
                        Err(EngineError::timeout("The JVM did not start in time."))
                    }
                }
            }
        };
        wait.await?;
        let caps = client.capabilities().await?;
        self.st().caps = caps;
        // Threads that start and end change the list of threads.
        client.set_request(event::THREAD_START, suspend::NONE, &[]).await?;
        client.set_request(event::THREAD_DEATH, suspend::NONE, &[]).await?;
        match tokio::time::timeout(left(), indexing).await {
            Ok(Ok(index)) => self.st().sources = Some(Arc::new(index)),
            Ok(Err(_)) => {}
            Err(_) => return Err(EngineError::timeout("Moss did not finish the list of Java files in time.")),
        }
        Ok(self.st().pid)
    }

    /// Start the JVM and read the port of its JDWP agent.
    async fn spawn_java(self: &Arc<Self>, java: &Path, launch: &Launch, limit: Duration) -> Result<u16> {
        let mut args = vec![
            "-agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=127.0.0.1:0".to_owned(),
            "-cp".to_owned(),
            launch.classpath.join(":"),
            launch.program.clone(),
        ];
        args.extend(launch.args.iter().cloned());
        let cmd = proc::command(java, &args, &launch.cwd, &launch.env);
        let mut sp = proc::spawn(cmd, true).map_err(|e| EngineError::unavailable(format!("Java did not start: {e}")))?;
        let (tx, rx) = oneshot::channel();
        {
            let mut st = self.st();
            st.pid = sp.pid;
            st.exit = Some(sp.exit.clone());
            st.port_tx = Some(tx);
            if let Some(stdin) = sp.stdin.take() {
                st.stdin = Some(Arc::new(tokio::sync::Mutex::new(stdin)));
            }
        }
        if let Some(err) = sp.stderr.take() {
            let me = self.clone();
            let h = proc::read_text(err, move |t| {
                {
                    let mut st = me.st();
                    st.stderr_tail.push_str(&t);
                    let len = st.stderr_tail.len();
                    if len > 2_000 {
                        let cut = (len - 2_000..len).find(|i| st.stderr_tail.is_char_boundary(*i)).unwrap_or(len);
                        st.stderr_tail.drain(..cut);
                    }
                }
                me.output(Stream::Stderr, t);
            });
            self.st().readers.push(h);
        }
        if let Some(out) = sp.stdout.take() {
            let me = self.clone();
            let h = proc::read_text(out, move |t| me.on_stdout(t));
            self.st().readers.push(h);
        }
        let me = self.clone();
        let mut exit_rx = sp.exit.clone();
        tokio::spawn(async move {
            proc::wait_exit(&mut exit_rx, Duration::from_secs(60 * 60 * 24 * 365)).await;
            let exit = (*exit_rx.borrow()).unwrap_or(Exit { code: None, signal: None });
            me.on_exit(exit).await;
        });
        match tokio::time::timeout(limit, rx).await {
            Err(_) => Err(EngineError::timeout("The JVM did not start in time.")),
            Ok(Err(_)) => Err(EngineError::unavailable("The JVM stopped before it was ready.")),
            Ok(Ok(r)) => r,
        }
    }

    fn on_stdout(&self, text: String) {
        let mut found: Option<std::result::Result<u16, EngineError>> = None;
        let mut show = String::new();
        {
            let mut st = self.st();
            if st.port_found {
                show = text;
            } else {
                st.head.push_str(&text);
                let key = "Listening for transport dt_socket at address: ";
                let parsed = st.head.find(key).and_then(|at| {
                    let rest = &st.head[at + key.len()..];
                    let end = rest.find('\n')?;
                    let port: u16 = rest[..end].trim().parse().ok()?;
                    // The line of the agent is not output of the program.
                    Some((port, format!("{}{}", &st.head[..at], &rest[end + 1..])))
                });
                match parsed {
                    None => {
                        if st.head.len() > 64_000 {
                            st.port_found = true;
                            found = Some(Err(EngineError::unavailable("The JVM did not tell the port of its debugger.")));
                        }
                    }
                    Some((port, rest)) => {
                        st.port_found = true;
                        st.head.clear();
                        show = rest;
                        found = Some(Ok(port));
                    }
                }
            }
        }
        if let Some(r) = found
            && let Some(tx) = self.st().port_tx.take() {
                let _ = tx.send(r);
            }
        self.output(Stream::Stdout, show);
    }

    async fn on_exit(self: &Arc<Self>, exit: Exit) {
        let (client, pid, readers, tx) = {
            let mut st = self.st();
            st.ending = true;
            st.exit_code = exit.code;
            st.watching = false;
            (st.client.clone(), st.pid, std::mem::take(&mut st.readers), st.port_tx.take())
        };
        if let Some(tx) = tx {
            let tail = self.st().stderr_tail.trim().to_owned();
            let lines: Vec<&str> = tail.lines().collect();
            let tail: String = lines[lines.len().saturating_sub(3)..].join(" ").chars().take(300).collect();
            let _ = tx.send(Err(EngineError::unavailable(format!("The JVM stopped before it was ready.{}", if tail.is_empty() { String::new() } else { format!(" {tail}") }))));
        }
        if let Some(c) = client {
            c.close("The program ended.");
        }
        // Processes that the program started end with it.
        proc::kill_group(pid, libc::SIGKILL);
        // The last output can come just after the exit: wait for the end of the streams.
        proc::join_all(readers, Duration::from_millis(500)).await;
        let message = match (exit.code, exit.signal) {
            (None, Some(s)) => Some(format!("The program stopped with the signal {}.", proc::signal_name(s))),
            _ => None,
        };
        self.finish(exit.code, message);
    }

    /// The JDWP connection closed. The JVM ends soon after VMDeath; else Moss stops it.
    fn on_closed(self: &Arc<Self>) {
        let (skip, exit) = {
            let mut st = self.st();
            st.ending = true;
            st.watching = false;
            (st.stopping, st.exit.clone())
        };
        let Some(exit) = exit else { return };
        if skip || exit.borrow().is_some() {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            let mut exit = exit;
            if !proc::wait_exit(&mut exit, Duration::from_secs(2)).await {
                me.kill().await;
            }
        });
    }

    /// Stop the process group of the JVM: SIGTERM, then SIGKILL after 2 s. It never fails.
    async fn kill(&self) {
        let (client, pid, exit) = {
            let st = self.st();
            (st.client.clone(), st.pid, st.exit.clone())
        };
        let Some(mut exit) = exit else {
            if let Some(c) = client {
                c.close("Moss stopped the program.");
            }
            return;
        };
        if exit.borrow().is_none() {
            proc::kill_group(pid, libc::SIGTERM);
            // Without the debugger the agent lets all threads go on, so the JVM can end.
            if let Some(c) = &client {
                c.close("Moss stopped the program.");
            }
            if !proc::wait_exit(&mut exit, Duration::from_secs(2)).await {
                proc::kill_group(pid, libc::SIGKILL);
                proc::wait_exit(&mut exit, Duration::from_secs(2)).await;
            }
        }
        if let Some(c) = client {
            c.close("Moss stopped the program.");
        }
    }

    pub async fn stop(&self) {
        {
            let mut st = self.st();
            st.stopping = true;
            st.watching = false;
        }
        self.kill().await;
        let has_child = self.st().exit.is_some();
        if !self.done_flag.load(Ordering::SeqCst) && has_child {
            // The exit handler reports the end when the streams close.
            let _ = tokio::time::timeout(Duration::from_secs(1), self.ended.notified()).await;
        }
        let code = self.st().exit_code;
        self.finish(code, None);
    }

    fn finish(&self, exit_code: Option<i32>, message: Option<String>) {
        let (client, events) = {
            let mut st = self.st();
            if st.done {
                return;
            }
            st.done = true;
            st.ending = true;
            st.paused = false;
            st.queued.clear();
            st.watching = false;
            st.frame_refs.clear();
            st.refs.clear();
            (st.client.clone(), st.events.clone())
        };
        self.done_flag.store(true, Ordering::SeqCst);
        if let Some(c) = client {
            c.close("The program ended.");
        }
        if let Some(ev) = events {
            ev.ended(exit_code, message);
        }
        self.ended.notify_waiters();
        self.ended.notify_one();
    }

    fn alive(&self) -> Result<Arc<JdwpClient>> {
        let st = self.st();
        if st.launch.is_none() {
            return Err(EngineError::unavailable("The program has not started."));
        }
        match &st.client {
            Some(c) if !st.done && !st.ending && !c.is_closed() => Ok(c.clone()),
            _ => Err(EngineError::unavailable("The program has ended.")),
        }
    }

    // -----------------------------------------------------------------------------------------
    // Caches of the JVM

    async fn signature(&self, ref_type: u64) -> Result<String> {
        if let Some(s) = self.st().signatures.get(&ref_type) {
            return Ok(s.clone());
        }
        let s = self.alive()?.signature(ref_type).await?;
        self.st().signatures.insert(ref_type, s.clone());
        Ok(s)
    }

    async fn methods(&self, ref_type: u64) -> Result<Arc<Vec<MemberInfo>>> {
        if let Some(m) = self.st().method_lists.get(&ref_type) {
            return Ok(m.clone());
        }
        let m = Arc::new(self.alive()?.methods(ref_type).await?);
        self.st().method_lists.insert(ref_type, m.clone());
        Ok(m)
    }

    async fn fields(&self, ref_type: u64) -> Result<Arc<Vec<MemberInfo>>> {
        if let Some(m) = self.st().field_lists.get(&ref_type) {
            return Ok(m.clone());
        }
        let m = Arc::new(self.alive()?.fields(ref_type).await?);
        self.st().field_lists.insert(ref_type, m.clone());
        Ok(m)
    }

    /// The class and its superclasses, the class first.
    async fn chain(&self, ref_type: u64) -> Result<Arc<Vec<u64>>> {
        if let Some(c) = self.st().chains.get(&ref_type) {
            return Ok(c.clone());
        }
        let client = self.alive()?;
        let mut out = vec![ref_type];
        let mut current = ref_type;
        for _ in 0..64 {
            let parent = client.superclass(current).await.unwrap_or(0);
            if parent == 0 {
                break;
            }
            out.push(parent);
            current = parent;
        }
        let c = Arc::new(out);
        self.st().chains.insert(ref_type, c.clone());
        Ok(c)
    }

    /// The line table of a method, sorted by code index. None for native code or without line numbers.
    async fn lines(&self, ref_type: u64, method: u64) -> Result<Option<Arc<Vec<jdwp::LineEntry>>>> {
        if let Some(l) = self.st().line_tables.get(&(ref_type, method)) {
            return Ok(l.clone());
        }
        let r = match self.alive()?.line_table(ref_type, method).await {
            Ok(mut table) => {
                table.sort_by_key(|e| e.index);
                Some(Arc::new(table))
            }
            Err(e) if e.is(code::ABSENT_INFORMATION) || e.is(code::NATIVE_METHOD) => None,
            Err(e) => return Err(e.into()),
        };
        self.st().line_tables.insert((ref_type, method), r.clone());
        Ok(r)
    }

    /// The local variables of a method. None when the class has no local variable table.
    async fn variable_table(&self, ref_type: u64, method: u64) -> Result<Option<Arc<Vec<VariableInfo>>>> {
        if let Some(l) = self.st().var_tables.get(&(ref_type, method)) {
            return Ok(l.clone());
        }
        let r = match self.alive()?.variable_table(ref_type, method).await {
            Ok(t) => Some(Arc::new(t)),
            Err(e) if e.is(code::ABSENT_INFORMATION) || e.is(code::NATIVE_METHOD) => None,
            Err(e) => return Err(e.into()),
        };
        self.st().var_tables.insert((ref_type, method), r.clone());
        Ok(r)
    }

    async fn method_lines(&self, ref_type: u64) -> Result<Vec<MethodLines>> {
        let methods = self.methods(ref_type).await?;
        let mut out = Vec::new();
        for m in methods.iter() {
            let lines = if m.mod_bits & (acc::NATIVE | acc::ABSTRACT) != 0 {
                Vec::new()
            } else {
                self.lines(ref_type, m.id).await.ok().flatten().map(|l| l.to_vec()).unwrap_or_default()
            };
            out.push(MethodLines { id: m.id, name: m.name.clone(), lines });
        }
        Ok(out)
    }

    async fn method(&self, ref_type: u64, method: u64) -> Option<MemberInfo> {
        self.methods(ref_type).await.ok()?.iter().find(|m| m.id == method).cloned()
    }

    /// The absolute path of the source of a class, from its SourceFile attribute and its package.
    async fn source_of(&self, ref_type: u64) -> Option<String> {
        if let Some(p) = self.st().source_paths.get(&ref_type) {
            return p.clone();
        }
        let r = async {
            let name = type_name(&self.signature(ref_type).await.ok()?);
            if name.ends_with("[]") {
                return None;
            }
            let pkg = package_of(&name).to_owned();
            let file = match self.alive().ok()?.source_file(ref_type).await {
                Ok(f) => f,
                Err(_) => format!("{}.java", simple_name(&name).split('$').next().unwrap_or("")),
            };
            if !file.ends_with(".java") || file.contains('/') || file.contains('\\') {
                return None;
            }
            let index = self.st().sources.clone()?;
            index.find(&pkg, &file).map(|p| p.to_string_lossy().into_owned())
        }
        .await;
        self.st().source_paths.insert(ref_type, r.clone());
        r
    }

    /// The line of a location. A thread that waits to enter a monitor stands just after its
    /// monitorenter instruction (one byte): `entering` reads the line of that instruction.
    async fn line_at(&self, location: &Location, entering: bool) -> i64 {
        let Ok(Some(table)) = self.lines(location.class_id, location.method_id).await else { return 0 };
        let at = location.index - i64::from(entering && location.index > 0);
        let mut line = 0;
        for e in table.iter() {
            if e.index > at {
                break;
            }
            line = e.line;
        }
        i64::from(line)
    }

    // -----------------------------------------------------------------------------------------
    // Threads

    fn thread_num(&self, thread: u64) -> i64 {
        let mut st = self.st();
        if let Some(n) = st.thread_nums.get(&thread) {
            return *n;
        }
        let n = st.next_thread;
        st.next_thread += 1;
        st.thread_nums.insert(thread, n);
        st.thread_ids.insert(n, thread);
        n
    }

    fn thread(&self, id: i64) -> Result<u64> {
        self.st().thread_ids.get(&id).copied().ok_or_else(|| EngineError::not_found("No thread has this id."))
    }

    fn threads_soon(self: &Arc<Self>) {
        {
            let mut st = self.st();
            if st.threads_timer || st.done {
                return;
            }
            st.threads_timer = true;
        }
        let me = self.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(200)).await;
            let events = {
                let mut st = me.st();
                st.threads_timer = false;
                if st.done { None } else { st.events.clone() }
            };
            if let Some(ev) = events {
                ev.threads_changed();
            }
        });
    }

    pub async fn threads(&self) -> Result<Vec<DebugThread>> {
        let client = self.alive()?;
        let all = client.all_threads().await?;
        let can_monitor = self.st().caps.can_get_current_contended_monitor;
        let mut list = Vec::new();
        for t in all {
            let (Ok(name), Ok(status)) = (client.thread_name(t).await, client.thread_status(t).await) else { continue };
            let id = self.thread_num(t);
            let mut detail = None;
            let state = if status.status == thread_status::ZOMBIE {
                "ended"
            } else if status.status == thread_status::MONITOR {
                "blocked"
            } else if status.status == thread_status::WAIT || status.status == thread_status::SLEEPING {
                "waiting"
            } else if status.suspended {
                "paused"
            } else {
                "running"
            };
            if state == "blocked" && status.suspended && can_monitor {
                let monitor = client.current_contended_monitor(t).await.unwrap_or(0);
                if monitor != 0 {
                    detail = Some(format!("waits for {}", self.monitor_text(monitor).await));
                }
            }
            list.push(DebugThread { id, name: clip(&name, 200), state: state.to_owned(), detail });
        }
        list.sort_by_key(|t| t.id);
        Ok(list)
    }

    // -----------------------------------------------------------------------------------------
    // Events of the VM

    async fn handle(self: &Arc<Self>, set: jdwp::EventSet) {
        let _g = self.excl.lock().await;
        if self.st().done {
            return;
        }
        let mut stop: Option<Stop> = None;
        let mut hold = false;
        let mut thread: Option<u64> = None;
        for e in set.events {
            match &e {
                JdwpEvent::VmStart { thread: t, .. }
                | JdwpEvent::ThreadStart { thread: t, .. }
                | JdwpEvent::ThreadDeath { thread: t, .. }
                | JdwpEvent::ClassPrepare { thread: t, .. }
                | JdwpEvent::Breakpoint { thread: t, .. }
                | JdwpEvent::SingleStep { thread: t, .. }
                | JdwpEvent::Exception { thread: t, .. } => thread = Some(*t),
                _ => {}
            }
            match self.one(e).await {
                Some(Outcome::Hold) => hold = true,
                Some(Outcome::Stop(r)) if stop.as_ref().is_none_or(|s| s.reason == PauseReason::Step && r.reason != PauseReason::Step) => stop = Some(r),
                Some(Outcome::Stop(_)) => {}
                None => {}
            }
        }
        // The start keeps the VM suspended until configuration_done.
        if hold || self.st().done {
            return;
        }
        if let Some(stop) = stop {
            let queue = {
                let mut st = self.st();
                if st.paused {
                    // The screens see one pause at a time. This one waits for the next continue.
                    st.queued.push_back(stop.clone());
                    true
                } else {
                    false
                }
            };
            if !queue {
                self.report(stop).await;
            }
            return;
        }
        self.release(set.suspend_policy, thread).await;
    }

    async fn one(self: &Arc<Self>, e: JdwpEvent) -> Option<Outcome> {
        match e {
            JdwpEvent::VmStart { thread, .. } => {
                self.st().main_thread = Some(thread);
                self.thread_num(thread);
                self.vm_started.notify_one();
                Some(Outcome::Hold)
            }
            JdwpEvent::VmDeath { .. } => {
                let mut st = self.st();
                st.ending = true;
                st.watching = false;
                None
            }
            JdwpEvent::ThreadStart { thread, .. } => {
                self.thread_num(thread);
                self.threads_soon();
                None
            }
            JdwpEvent::ThreadDeath { thread, .. } => {
                // The number of a thread that ended is not used again.
                {
                    let mut st = self.st();
                    if let Some(n) = st.thread_nums.remove(&thread) {
                        st.thread_ids.remove(&n);
                    }
                }
                self.threads_soon();
                None
            }
            JdwpEvent::ClassPrepare { request_id, type_id, ref_type_tag, .. } => {
                let _ = self.on_prepare(request_id, type_id, ref_type_tag).await;
                None
            }
            JdwpEvent::Breakpoint { request_id, thread, .. } => self.on_breakpoint(request_id, thread).await.map(Outcome::Stop),
            JdwpEvent::SingleStep { request_id, thread, .. } => {
                if !self.st().step_requests.contains(&request_id) {
                    return None;
                }
                self.clear_steps().await;
                Some(Outcome::Stop(Stop { reason: PauseReason::Step, thread, text: None }))
            }
            JdwpEvent::Exception { request_id, thread, location, exception, catch_location } => {
                self.on_exception(request_id, thread, location, exception, catch_location).await.map(Outcome::Stop)
            }
            JdwpEvent::Unknown { .. } => None,
        }
    }

    /// Let the threads that an event set suspended go on.
    async fn release(&self, policy: u8, thread: Option<u64>) {
        let Some(client) = self.st().client.clone().filter(|c| !c.is_closed()) else { return };
        // The VM may have ended: nothing to do then.
        if policy == suspend::ALL {
            let _ = client.resume().await;
        } else if let (suspend::EVENT_THREAD, Some(t)) = (policy, thread) {
            let _ = client.thread_resume(t).await;
        }
    }

    async fn report(&self, stop: Stop) {
        self.st().paused = true;
        // A new stop ends the steps that wait.
        self.clear_steps().await;
        if self.st().done {
            return;
        }
        let event = PausedEvent {
            reason: stop.reason,
            thread_id: self.thread_num(stop.thread),
            all_threads: true,
            text: stop.text.map(|t| clip(&t, VALUE_MAX)),
            deadlock: None,
        };
        if let Some(ev) = self.events() {
            ev.paused(event);
        }
    }

    async fn on_prepare(&self, request_id: i32, type_id: u64, tag: u8) -> Result<()> {
        let entry = {
            let mut st = self.st();
            if st.entry_prepare == Some(request_id) {
                st.entry_prepare = None;
                true
            } else {
                false
            }
        };
        if entry {
            let client = self.st().client.clone();
            if let Some(c) = client {
                let _ = c.clear_request(event::CLASS_PREPARE, request_id).await;
            }
            return self.set_entry(type_id, tag).await;
        }
        let file = self.st().prepare_files.get(&request_id).cloned();
        let Some(file) = file else { return Ok(()) };
        let state = self.st().files.remove(&file);
        if let Some(mut state) = state {
            let r = self.install_in(&mut state, type_id, tag).await;
            self.st().files.insert(file, state);
            return r;
        }
        Ok(())
    }

    async fn on_breakpoint(&self, request_id: i32, thread: u64) -> Option<Stop> {
        let is_entry = self.st().entry_breakpoints.remove(&request_id);
        if is_entry {
            let client = self.st().client.clone();
            if let Some(c) = client {
                let _ = c.clear_request(event::BREAKPOINT, request_id).await;
            }
            return Some(Stop { reason: PauseReason::Entry, thread, text: None });
        }
        let def = self.st().bp_requests.get(&request_id).cloned()?;
        let mut frame: Option<FrameRef> = None;
        if let Some(cond) = &def.condition {
            let result = async {
                let f = self.top_frame(thread).await?;
                frame = Some(f.clone());
                let v = self.eval_expr(cond, Some(&f)).await?;
                match v {
                    Val::Jdwp(JValue::Bool(b), _) => Ok(b),
                    _ => Err(invalid("The condition is not true or false.")),
                }
            }
            .await;
            match result {
                Ok(false) => return None,
                Ok(true) => {}
                Err(e) => {
                    return Some(Stop {
                        reason: PauseReason::Breakpoint,
                        thread,
                        text: Some(format!("Moss could not check the condition \"{}\": {}", def.condition_text.clone().unwrap_or_default(), e.message)),
                    });
                }
            }
        }
        if let Some(log) = &def.log {
            let f = match frame {
                Some(f) => f,
                None => self.top_frame(thread).await.ok()?,
            };
            let text = self.interpolate(log, &f).await;
            self.output(Stream::Console, format!("{text}\n"));
            return None;
        }
        Some(Stop { reason: PauseReason::Breakpoint, thread, text: None })
    }

    async fn on_exception(&self, request_id: i32, thread: u64, location: Location, exception: u64, catch: Option<Location>) -> Option<Stop> {
        let (mode, req) = {
            let st = self.st();
            (st.exception_mode, st.exception_request)
        };
        if mode == ExceptionMode::None || Some(request_id) != req {
            return None;
        }
        if mode == ExceptionMode::All && catch.is_some() {
            // The JDK throws and catches many exceptions of its own.
            let where_ = type_name(&self.signature(location.class_id).await.ok()?);
            if is_internal_class(&where_) {
                return None;
            }
        }
        let text = self.exception_text(exception).await.unwrap_or_else(|_| "An exception".to_owned());
        Some(Stop { reason: PauseReason::Exception, thread, text: Some(text) })
    }

    async fn exception_text(&self, exception: u64) -> Result<String> {
        let client = self.alive()?;
        let (_, id) = client.object_type(exception).await?;
        let name = type_name(&self.signature(id).await?);
        // Moss calls no method, so it reads the field behind getMessage().
        if let Ok(Some(Val::Jdwp(JValue::Object { tag: b's', id: s }, _))) = self.field_value(exception, id, "detailMessage").await
            && s != 0 {
                return Ok(clip(&format!("{name}: {}", client.string_value(s).await?), VALUE_MAX));
            }
        Ok(name)
    }

    async fn top_frame(&self, thread: u64) -> Result<FrameRef> {
        let frames = self.alive()?.frames(thread, 0, 1).await?;
        let f = frames.first().ok_or_else(|| invalid("The thread has no frame."))?;
        Ok(FrameRef { thread, frame: f.id, location: f.location })
    }

    // -----------------------------------------------------------------------------------------
    // Breakpoints

    pub async fn set_breakpoints(&self, file: &str, breakpoints: &[SourceBreakpoint]) -> Result<Vec<BreakpointResult>> {
        self.alive()?;
        let _g = self.excl.lock().await;
        let client = self.alive()?;
        self.clear_file(file).await;
        if breakpoints.is_empty() {
            return Ok(Vec::new());
        }
        let none = |m: &str| -> Vec<BreakpointResult> {
            breakpoints.iter().map(|b| BreakpointResult { line: b.line, verified: false, message: Some(m.to_owned()) }).collect()
        };
        if !Path::new(file).is_absolute() || !file.ends_with(".java") {
            return Ok(none("Moss sets Java breakpoints only in .java files."));
        }
        let Ok(text) = tokio::fs::read_to_string(file).await else { return Ok(none("Moss cannot read this file.")) };
        let outline = java_outline(&text);
        if outline.tops.is_empty() {
            return Ok(none("Moss found no class in this file."));
        }
        let mut state = FileState {
            pkg: outline.pkg.clone(),
            source_name: Path::new(file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default(),
            tops: outline.tops.clone(),
            types: outline.types.clone(),
            bps: Vec::new(),
            prepares: Vec::new(),
            classes: HashSet::new(),
        };
        let mut results: Vec<BreakpointResult> = Vec::new();
        for b in breakpoints {
            let condition_text = b.condition.as_deref().map(str::trim).filter(|c| !c.is_empty()).map(str::to_owned);
            let condition = condition_text.as_deref().and_then(parse_expression);
            let log = b.log_message.as_deref().filter(|m| !m.is_empty()).and_then(parse_log_message);
            let mut valid = true;
            if condition_text.is_some() && condition.is_none() {
                valid = false;
                results.push(BreakpointResult { line: b.line, verified: false, message: Some(CONDITION_HELP.to_owned()) });
            } else if b.log_message.as_deref().is_some_and(|m| !m.is_empty()) && log.is_none() {
                valid = false;
                results.push(BreakpointResult { line: b.line, verified: false, message: Some(LOG_HELP.to_owned()) });
            } else {
                results.push(BreakpointResult { line: b.line, verified: true, message: None });
            }
            state.bps.push(Bp {
                line: b.line as i32,
                real_line: None,
                valid,
                def: Arc::new(BpDef { condition, condition_text, log }),
                requests: Vec::new(),
            });
        }
        // The lines with code: from the loaded classes, else from the class files.
        let tables = self.file_tables(&state).await?;
        let all: Vec<MethodLines> = tables.iter().flat_map(|t| t.methods.clone()).collect();
        let any_lines = all.iter().any(|m| !m.lines.is_empty());
        for (i, bp) in state.bps.iter_mut().enumerate() {
            if !bp.valid || all.is_empty() {
                continue;
            }
            if !any_lines {
                bp.valid = false;
                results[i] = BreakpointResult { line: bp.line as u32, verified: false, message: Some("The classes of this file have no line numbers. Build them with -g.".to_owned()) };
                continue;
            }
            match resolve_line(&all, bp.line) {
                None => {
                    bp.valid = false;
                    results[i] = BreakpointResult { line: bp.line as u32, verified: false, message: Some("This line has no code.".to_owned()) };
                }
                Some((line, _)) => {
                    bp.real_line = Some(line);
                    results[i] = BreakpointResult { line: line as u32, verified: true, message: None };
                }
            }
        }
        for t in &tables {
            if let Some((id, tag)) = t.loaded {
                self.install_in(&mut state, id, tag).await?;
            }
        }
        if state.bps.iter().any(|b| b.valid) {
            // Classes of the file that load later get their breakpoints when they prepare.
            for top in state.tops.clone() {
                let pattern = if state.pkg.is_empty() { format!("{top}*") } else { format!("{}.{top}*", state.pkg) };
                let id = client.set_request(event::CLASS_PREPARE, suspend::EVENT_THREAD, &[Modifier::ClassMatch(pattern)]).await?;
                state.prepares.push(id);
                self.st().prepare_files.insert(id, file.to_owned());
            }
        }
        self.st().files.insert(file.to_owned(), state);
        Ok(results)
    }

    /// The method lines of the classes of a source file: loaded classes from the JVM, the others
    /// from their class files.
    async fn file_tables(&self, state: &FileState) -> Result<Vec<Table>> {
        let client = self.alive()?;
        let classpath = self.st().launch.as_ref().map(|l| l.classpath.clone()).unwrap_or_default();
        let (pkg, tops, source) = (state.pkg.clone(), state.tops.clone(), state.source_name.clone());
        let class_files = tokio::task::spawn_blocking(move || class_files_for(&classpath, &pkg, &tops, &source)).await.unwrap_or_default();
        let mut names: Vec<String> = state.types.clone();
        for c in &class_files {
            if !names.contains(&c.name) {
                names.push(c.name.clone());
            }
        }
        let mut out = Vec::new();
        let mut done: HashSet<String> = HashSet::new();
        for name in &names {
            let refs = client.classes_by_signature(&format!("L{};", name.replace('.', "/"))).await.unwrap_or_default();
            for c in refs {
                if c.status & class_status::PREPARED == 0 {
                    continue;
                }
                out.push(Table { loaded: Some((c.id, c.ref_type_tag)), methods: self.method_lines(c.id).await? });
                done.insert(name.clone());
            }
        }
        for c in class_files {
            if !done.contains(&c.name) {
                out.push(Table { loaded: None, methods: c.methods });
            }
        }
        Ok(out)
    }

    /// Set the breakpoints of a file in one loaded class of that file.
    async fn install_in(&self, state: &mut FileState, ref_type: u64, tag: u8) -> Result<()> {
        let client = self.alive()?;
        if state.classes.contains(&ref_type) {
            return Ok(());
        }
        let name = type_name(&self.signature(ref_type).await?);
        if package_of(&name) != state.pkg {
            return Ok(());
        }
        let source = client.source_file(ref_type).await.ok();
        let top = simple_name(&name).split('$').next().unwrap_or("").to_owned();
        match &source {
            Some(s) if *s != state.source_name => return Ok(()),
            None if !state.tops.contains(&top) => return Ok(()),
            _ => {}
        }
        state.classes.insert(ref_type);
        let methods = self.method_lines(ref_type).await?;
        for bp in &mut state.bps {
            if !bp.valid {
                continue;
            }
            let line = match bp.real_line {
                Some(l) => l,
                None => {
                    let Some((l, _)) = resolve_line(&methods, bp.line) else { continue };
                    bp.real_line = Some(l);
                    l
                }
            };
            // A line can be in several methods, for example a method and its lambda: each one gets a breakpoint.
            for (method_id, index) in exact_hits_pub(&methods, line) {
                let id = client
                    .set_request(
                        event::BREAKPOINT,
                        suspend::ALL,
                        &[Modifier::LocationOnly(Location { type_tag: tag, class_id: ref_type, method_id, index })],
                    )
                    .await?;
                bp.requests.push(id);
                self.st().bp_requests.insert(id, bp.def.clone());
            }
        }
        Ok(())
    }

    async fn clear_file(&self, file: &str) {
        let old = self.st().files.remove(file);
        let Some(old) = old else { return };
        let client = self.st().client.clone();
        for bp in &old.bps {
            for id in &bp.requests {
                self.st().bp_requests.remove(id);
                if let Some(c) = &client {
                    let _ = c.clear_request(event::BREAKPOINT, *id).await;
                }
            }
        }
        for id in &old.prepares {
            self.st().prepare_files.remove(id);
            if let Some(c) = &client {
                let _ = c.clear_request(event::CLASS_PREPARE, *id).await;
            }
        }
    }

    pub async fn set_pause_on_exceptions(&self, mode: ExceptionMode) -> Result<()> {
        self.alive()?;
        let _g = self.excl.lock().await;
        let client = self.alive()?;
        let old = self.st().exception_request.take();
        if let Some(id) = old {
            let _ = client.clear_request(event::EXCEPTION, id).await;
        }
        self.st().exception_mode = mode;
        if mode == ExceptionMode::None {
            return Ok(());
        }
        let mut modifiers = vec![Modifier::ExceptionOnly { ref_type: 0, caught: mode == ExceptionMode::All, uncaught: true }];
        if mode == ExceptionMode::All {
            // The JDK throws and catches many exceptions of its own.
            modifiers.extend(EXCEPTION_EXCLUDES.iter().map(|p| Modifier::ClassExclude((*p).to_owned())));
        }
        let id = client.set_request(event::EXCEPTION, suspend::ALL, &modifiers).await?;
        self.st().exception_request = Some(id);
        Ok(())
    }

    pub async fn configuration_done(self: &Arc<Self>) -> Result<()> {
        self.alive()?;
        let _g = self.excl.lock().await;
        let client = self.alive()?;
        let (stop_on_entry, watch) = {
            let mut st = self.st();
            if st.configured {
                return Ok(());
            }
            st.configured = true;
            st.launch.as_ref().map(|l| (l.stop_on_entry, l.watch)).unwrap_or((false, false))
        };
        if stop_on_entry {
            // Without the pause at the entry the program still starts.
            let _ = self.watch_entry().await;
        }
        // VMStart suspended all threads.
        client.resume().await?;
        if watch {
            self.start_watch();
        }
        Ok(())
    }

    /// Pause at the first line of `main`: a breakpoint there when the main class prepares.
    async fn watch_entry(&self) -> Result<()> {
        let client = self.alive()?;
        let program = self.st().launch.as_ref().map(|l| l.program.clone()).unwrap_or_default();
        let loaded = client.classes_by_signature(&format!("L{};", program.replace('.', "/"))).await?;
        if let Some(c) = loaded.iter().find(|c| c.status & class_status::PREPARED != 0) {
            return self.set_entry(c.id, c.ref_type_tag).await;
        }
        let id = client.set_request(event::CLASS_PREPARE, suspend::EVENT_THREAD, &[Modifier::ClassMatch(program)]).await?;
        self.st().entry_prepare = Some(id);
        Ok(())
    }

    async fn set_entry(&self, ref_type: u64, tag: u8) -> Result<()> {
        let client = self.alive()?;
        let methods = self.methods(ref_type).await?;
        let main = methods
            .iter()
            .find(|m| m.name == "main" && m.signature == "([Ljava/lang/String;)V")
            .or_else(|| methods.iter().find(|m| m.name == "main"));
        let Some(main) = main else { return Ok(()) };
        let lines = self.lines(ref_type, main.id).await.ok().flatten();
        let index = lines.as_ref().and_then(|l| l.first()).map_or(0, |e| e.index);
        let id = client
            .set_request(
                event::BREAKPOINT,
                suspend::ALL,
                &[Modifier::LocationOnly(Location { type_tag: tag, class_id: ref_type, method_id: main.id, index }), Modifier::Count(1)],
            )
            .await?;
        self.st().entry_breakpoints.insert(id);
        Ok(())
    }

    // -----------------------------------------------------------------------------------------
    // Run control

    fn invalidate(&self) {
        let mut st = self.st();
        st.frame_refs.clear();
        st.refs.clear();
    }

    /// All threads go on. A stop that waited comes now.
    async fn resume_all(&self, client: &Arc<JdwpClient>) -> Result<()> {
        self.st().paused = false;
        self.invalidate();
        client.resume().await?;
        let (done, events) = {
            let st = self.st();
            (st.done, st.events.clone())
        };
        if !done
            && let Some(ev) = events {
                ev.resumed(None);
            }
        let next = self.st().queued.pop_front();
        if let Some(n) = next {
            self.report(n).await;
        }
        Ok(())
    }

    async fn clear_steps(&self) {
        let ids: Vec<i32> = self.st().step_requests.drain().collect();
        let client = self.st().client.clone();
        if let Some(c) = client {
            for id in ids {
                let _ = c.clear_request(event::SINGLE_STEP, id).await;
            }
        }
    }

    pub async fn cont(&self, _thread_id: Option<i64>) -> Result<()> {
        self.alive()?;
        let _g = self.excl.lock().await;
        let client = self.alive()?;
        // All threads stop together, so all go on together.
        if self.st().paused {
            self.resume_all(&client).await?;
        }
        Ok(())
    }

    async fn step(&self, thread_id: i64, depth: i32) -> Result<()> {
        self.alive()?;
        let _g = self.excl.lock().await;
        let client = self.alive()?;
        if !self.st().paused {
            return Err(EngineError::conflict("The program runs. Pause it first."));
        }
        let thread = self.thread(thread_id)?;
        self.clear_steps().await;
        let mut modifiers = vec![Modifier::Step { thread, size: jdwp::STEP_SIZE_LINE, depth }];
        modifiers.extend(STEP_EXCLUDES.iter().map(|p| Modifier::ClassExclude((*p).to_owned())));
        // The count comes last: the steps in the classes of the JDK do not use it up.
        modifiers.push(Modifier::Count(1));
        let id = client.set_request(event::SINGLE_STEP, suspend::ALL, &modifiers).await?;
        self.st().step_requests.insert(id);
        self.resume_all(&client).await
    }

    pub async fn next(&self, thread_id: i64) -> Result<()> {
        self.step(thread_id, step_depth::OVER).await
    }

    pub async fn step_in(&self, thread_id: i64) -> Result<()> {
        self.step(thread_id, step_depth::INTO).await
    }

    pub async fn step_out(&self, thread_id: i64) -> Result<()> {
        self.step(thread_id, step_depth::OUT).await
    }

    pub async fn pause(&self, thread_id: Option<i64>) -> Result<()> {
        self.alive()?;
        let _g = self.excl.lock().await;
        let client = self.alive()?;
        {
            let st = self.st();
            if st.paused || !st.configured {
                return Ok(());
            }
        }
        client.suspend().await?;
        let thread = self.pick_thread(&client, thread_id).await?;
        self.report(Stop { reason: PauseReason::Pause, thread, text: None }).await;
        Ok(())
    }

    /// The thread to show for a pause: the one asked for, else "main", else the first.
    async fn pick_thread(&self, client: &Arc<JdwpClient>, thread_id: Option<i64>) -> Result<u64> {
        if let Some(id) = thread_id
            && let Some(t) = self.st().thread_ids.get(&id) {
                return Ok(*t);
            }
        let all = client.all_threads().await?;
        let main = self.st().main_thread;
        if let Some(m) = main.filter(|m| all.contains(m)) {
            return Ok(m);
        }
        for t in &all {
            if client.thread_name(*t).await.unwrap_or_default() == "main" {
                return Ok(*t);
            }
        }
        Ok(all.first().copied().unwrap_or(0))
    }

    pub async fn input(&self, text: &str) -> Result<()> {
        self.alive()?;
        let stdin = self.st().stdin.clone();
        let Some(stdin) = stdin else {
            return Err(EngineError::unavailable("The program does not read input now."));
        };
        let line = if text.ends_with('\n') { text.to_owned() } else { format!("{text}\n") };
        let write = async {
            let mut w = stdin.lock().await;
            w.write_all(line.as_bytes()).await?;
            w.flush().await
        };
        match tokio::time::timeout(Duration::from_secs(10), write).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(EngineError::unavailable("The program closed its input.")),
            Err(_) => Err(EngineError::timeout("The program did not take the input in time.")),
        }
    }

    // -----------------------------------------------------------------------------------------
    // Frames, scopes and values

    pub async fn stack(&self, thread_id: i64, levels: usize) -> Result<Vec<StackFrame>> {
        let client = self.alive()?;
        let thread = self.thread(thread_id)?;
        let count = client.frame_count(thread).await?.max(0) as usize;
        let n = count.min(if levels > 0 { levels } else { 2_000 });
        if n == 0 {
            return Ok(Vec::new());
        }
        let frames = client.frames(thread, 0, n as i32).await?;
        let blocked = client.thread_status(thread).await.ok().is_some_and(|s| s.status == thread_status::MONITOR);
        let mut out = Vec::new();
        for (i, f) in frames.iter().enumerate() {
            let id = {
                let mut st = self.st();
                let id = st.next_frame;
                st.next_frame += 1;
                st.frame_refs.insert(id, FrameRef { thread, frame: f.id, location: f.location });
                id
            };
            let class_name = self.signature(f.location.class_id).await.map(|s| type_name(&s)).unwrap_or_else(|_| "?".to_owned());
            let method = self.method(f.location.class_id, f.location.method_id).await;
            let file = self.source_of(f.location.class_id).await;
            let line = self.line_at(&f.location, blocked && i == 0).await;
            out.push(StackFrame {
                id,
                name: format!("{}.{}", simple_name(&class_name), method.map_or("?".to_owned(), |m| m.name)),
                internal: is_internal_class(&class_name) || file.is_none(),
                file,
                line,
                column: 0,
            });
        }
        Ok(out)
    }

    fn frame_ref(&self, frame_id: i64) -> Result<FrameRef> {
        self.st().frame_refs.get(&frame_id).cloned().ok_or_else(|| EngineError::not_found("The frame is gone: the program went on."))
    }

    fn add_ref(&self, target: RefTarget) -> i64 {
        let mut st = self.st();
        let id = st.next_ref;
        st.next_ref += 1;
        st.refs.insert(id, target);
        id
    }

    pub async fn scopes(&self, frame_id: i64) -> Result<Vec<Scope>> {
        self.alive()?;
        let f = self.frame_ref(frame_id)?;
        let mut out = vec![Scope { name: "Locals".into(), reference: self.add_ref(RefTarget::Locals(f.clone())), expensive: false }];
        let this = self.this_of(&f).await;
        if this != 0 {
            out.push(Scope { name: "this".into(), reference: self.add_ref(RefTarget::Object(this)), expensive: false });
        }
        Ok(out)
    }

    /// The `this` object of a frame, or 0 in a static or native method.
    async fn this_of(&self, f: &FrameRef) -> u64 {
        let Some(method) = self.method(f.location.class_id, f.location.method_id).await else { return 0 };
        if method.mod_bits & (acc::STATIC | acc::NATIVE) != 0 {
            return 0;
        }
        match self.alive() {
            Ok(c) => c.this_object(f.thread, f.frame).await.unwrap_or(0),
            Err(_) => 0,
        }
    }

    /// The variables that the code sees at the location of a frame. None without a local variable table.
    async fn visible_vars(&self, f: &FrameRef) -> Result<Option<Vec<VariableInfo>>> {
        let Some(table) = self.variable_table(f.location.class_id, f.location.method_id).await? else { return Ok(None) };
        let at = f.location.index;
        let mut v: Vec<VariableInfo> = table.iter().filter(|v| at >= v.index && at < v.index + i64::from(v.length)).cloned().collect();
        v.sort_by(|a, b| a.index.cmp(&b.index).then(a.slot.cmp(&b.slot)));
        Ok(Some(v))
    }

    pub async fn variables(&self, reference: i64, max: usize) -> Result<Vec<Variable>> {
        self.alive()?;
        let target = self.st().refs.get(&reference).cloned();
        let Some(target) = target else {
            return Err(EngineError::not_found("The value is gone: the program went on."));
        };
        let limit = max.min(10_000);
        match target {
            RefTarget::Locals(f) => self.local_variables(&f, limit).await,
            RefTarget::Object(id) => self.object_variables(id, limit).await,
            RefTarget::Array { id, signature } => self.array_variables(id, &signature, limit).await,
            RefTarget::Statics(t) => self.static_variables(t, limit).await,
        }
    }

    fn variable_of(name: &str, d: Described) -> Variable {
        Variable { name: name.to_owned(), value: d.value, kind: d.ty, reference: d.reference }
    }

    async fn local_variables(&self, f: &FrameRef, limit: usize) -> Result<Vec<Variable>> {
        let client = self.alive()?;
        let Some(vars) = self.visible_vars(f).await? else {
            return Ok(vec![Variable { name: "(locals)".into(), value: "Build with -g to see the local values.".into(), kind: None, reference: 0 }]);
        };
        let shown: Vec<&VariableInfo> = vars.iter().take(limit).collect();
        if shown.is_empty() {
            return Ok(Vec::new());
        }
        let slots: Vec<(i32, u8)> = shown.iter().map(|v| (v.slot, v.signature.as_bytes().first().copied().unwrap_or(b'L'))).collect();
        let values: Vec<Option<JValue>> = match client.frame_values(f.thread, f.frame, &slots).await {
            Ok(v) => v.into_iter().map(Some).collect(),
            Err(_) => {
                // One slot that is not ready fails them all: read them one by one.
                let mut out = Vec::new();
                for s in &slots {
                    out.push(client.frame_values(f.thread, f.frame, std::slice::from_ref(s)).await.ok().and_then(|mut r| (!r.is_empty()).then(|| r.remove(0))));
                }
                out
            }
        };
        let mut out = Vec::new();
        for (i, v) in shown.iter().enumerate() {
            let d = self.describe(values.get(i).cloned().flatten(), Some(type_name(&v.signature))).await;
            out.push(Self::variable_of(&v.name, d));
        }
        Ok(out)
    }

    async fn object_variables(&self, object: u64, limit: usize) -> Result<Vec<Variable>> {
        let client = self.alive()?;
        let (_, ref_type) = client.object_type(object).await?;
        let signature = self.signature(ref_type).await?;
        if signature.starts_with('[') {
            return Box::pin(self.array_variables(object, &signature, limit)).await;
        }
        let mut fields: Vec<MemberInfo> = Vec::new();
        for t in self.chain(ref_type).await?.iter() {
            for f in self.fields(*t).await?.iter() {
                if f.mod_bits & acc::STATIC == 0 {
                    fields.push(f.clone());
                }
            }
        }
        fields.truncate(limit);
        if fields.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<u64> = fields.iter().map(|f| f.id).collect();
        let values = client.object_values(object, &ids).await?;
        let mut out = Vec::new();
        for (i, f) in fields.iter().enumerate() {
            let d = self.describe(values.get(i).cloned(), Some(type_name(&f.signature))).await;
            out.push(Self::variable_of(&f.name, d));
        }
        Ok(out)
    }

    async fn array_variables(&self, array: u64, signature: &str, limit: usize) -> Result<Vec<Variable>> {
        let client = self.alive()?;
        let length = client.array_length(array).await?.max(0) as usize;
        let n = length.min(limit);
        if n == 0 {
            return Ok(Vec::new());
        }
        let values = client.array_values(array, 0, n as i32).await?;
        let element = type_name(&signature[1..]);
        let mut out = Vec::new();
        for (i, v) in values.into_iter().enumerate() {
            let d = self.describe(Some(v), Some(element.clone())).await;
            out.push(Self::variable_of(&format!("[{i}]"), d));
        }
        Ok(out)
    }

    async fn static_variables(&self, ref_type: u64, limit: usize) -> Result<Vec<Variable>> {
        let fields: Vec<MemberInfo> = self.fields(ref_type).await?.iter().filter(|f| f.mod_bits & acc::STATIC != 0).take(limit).cloned().collect();
        if fields.is_empty() {
            return Ok(Vec::new());
        }
        let ids: Vec<u64> = fields.iter().map(|f| f.id).collect();
        let values = self.alive()?.static_values(ref_type, &ids).await?;
        let mut out = Vec::new();
        for (i, f) in fields.iter().enumerate() {
            let d = self.describe(values.get(i).cloned(), Some(type_name(&f.signature))).await;
            out.push(Self::variable_of(&f.name, d));
        }
        Ok(out)
    }

    /// A field of an object (or of its class), found in the class and its superclasses.
    async fn find_field(&self, ref_type: u64, name: &str) -> Result<Option<(MemberInfo, u64)>> {
        for t in self.chain(ref_type).await?.iter() {
            if let Some(f) = self.fields(*t).await?.iter().find(|f| f.name == name) {
                return Ok(Some((f.clone(), *t)));
            }
        }
        Ok(None)
    }

    async fn field_value(&self, object: u64, ref_type: u64, name: &str) -> Result<Option<Val>> {
        let Some((field, owner)) = self.find_field(ref_type, name).await? else { return Ok(None) };
        let client = self.alive()?;
        let values = if field.mod_bits & acc::STATIC != 0 { client.static_values(owner, &[field.id]).await? } else { client.object_values(object, &[field.id]).await? };
        Ok(values.into_iter().next().map(|v| jv(v, Some(&type_name(&field.signature)))))
    }

    async fn monitor_text(&self, monitor: u64) -> String {
        let name = async {
            let (_, id) = self.alive()?.object_type(monitor).await?;
            Ok::<String, EngineError>(type_name(&self.signature(id).await?))
        }
        .await;
        match name {
            Ok(n) => format!("the monitor of {n}@{monitor:x}"),
            Err(_) => format!("the monitor @{monitor:x}"),
        }
    }

    /// A short text of a value, its type, and a ref for its children.
    async fn describe(&self, v: Option<JValue>, declared: Option<String>) -> Described {
        let plain = |value: String, ty: &str| Described { value, ty: Some(ty.to_owned()), reference: 0 };
        let Some(v) = v else { return Described { value: "(not available)".into(), ty: declared, reference: 0 } };
        match v {
            JValue::Bool(b) => plain(b.to_string(), "boolean"),
            JValue::Byte(n) => plain(n.to_string(), "byte"),
            JValue::Short(n) => plain(n.to_string(), "short"),
            JValue::Int(n) => plain(n.to_string(), "int"),
            JValue::Long(n) => plain(n.to_string(), "long"),
            JValue::Float(n) => plain(float_text(f64::from(n), true), "float"),
            JValue::Double(n) => plain(float_text(n, false), "double"),
            JValue::Char(c) => plain(char_text(c), "char"),
            JValue::Void => plain("void".into(), "void"),
            JValue::Object { id: 0, .. } => Described { value: "null".into(), ty: declared, reference: 0 },
            JValue::Object { tag, id } => match Box::pin(self.describe_object(tag, id)).await {
                Ok(d) => d,
                // One value that Moss cannot read does not hide the others.
                Err(_) => Described { value: "(not available)".into(), ty: declared, reference: 0 },
            },
        }
    }

    async fn describe_object(&self, tag: u8, id: u64) -> Result<Described> {
        let client = self.alive()?;
        if tag == b's' {
            return Ok(Described { value: clip(&quote(&client.string_value(id).await?), VALUE_MAX), ty: Some("java.lang.String".into()), reference: 0 });
        }
        if tag == b'c' {
            let (_, t) = client.reflected_type(id).await?;
            let name = type_name(&self.signature(t).await?);
            return Ok(Described { value: clip(&format!("class {name}"), VALUE_MAX), ty: Some("java.lang.Class".into()), reference: self.add_ref(RefTarget::Statics(t)) });
        }
        let (_, ref_type) = client.object_type(id).await?;
        let signature = self.signature(ref_type).await?;
        let name = type_name(&signature);
        if tag == b'[' {
            let length = client.array_length(id).await?;
            return Ok(Described {
                value: clip(&name.replacen("[]", &format!("[{length}]"), 1), VALUE_MAX),
                ty: Some(name),
                reference: if length > 0 { self.add_ref(RefTarget::Array { id, signature }) } else { 0 },
            });
        }
        if BOXES.contains(&name.as_str())
            && let Ok(Some(Val::Jdwp(inner, _))) = self.field_value(id, ref_type, "value").await {
                let d = Box::pin(self.describe(Some(inner), None)).await;
                return Ok(Described { ty: Some(name), reference: 0, ..d });
            }
        let reference = self.add_ref(RefTarget::Object(id));
        let chain = self.chain(ref_type).await?;
        let mut is_enum = false;
        for t in chain.iter().skip(1) {
            if self.signature(*t).await.is_ok_and(|s| s == "Ljava/lang/Enum;") {
                is_enum = true;
            }
        }
        if is_enum
            && let Ok(Some(Val::Jdwp(JValue::Object { tag: b's', id: s }, _))) = self.field_value(id, ref_type, "name").await
                && s != 0 {
                    return Ok(Described { value: clip(&client.string_value(s).await?, VALUE_MAX), ty: Some(name), reference });
                }
        Ok(Described { value: clip(&format!("{}@{id:x}", simple_name(&name)), VALUE_MAX), ty: Some(name), reference })
    }

    async fn describe_val(&self, v: &Val) -> Described {
        match v {
            Val::Text(s) => Described { value: clip(&quote(s), VALUE_MAX), ty: Some("java.lang.String".into()), reference: 0 },
            Val::Jdwp(j, declared) => self.describe(Some(j.clone()), declared.clone()).await,
        }
    }

    pub async fn evaluate(&self, frame_id: Option<i64>, expression: &str) -> Result<Variable> {
        self.alive()?;
        let expr = parse_expression(expression.trim()).ok_or_else(|| invalid(EVALUATE_HELP))?;
        let frame = match frame_id {
            None => None,
            Some(id) => Some(self.frame_ref(id)?),
        };
        let value = self.eval_expr(&expr, frame.as_ref()).await?;
        Ok(Self::variable_of(expression, self.describe_val(&value).await))
    }

    // -----------------------------------------------------------------------------------------
    // The evaluator

    fn eval_expr<'a>(&'a self, e: &'a Expr, f: Option<&'a FrameRef>) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Val>> + Send + 'a>> {
        Box::pin(async move {
            match e {
                Expr::Lit(v) => Ok(v.clone()),
                Expr::Name(n) => self.lookup_name(n, f).await,
                Expr::This => {
                    let Some(f) = f else { return Err(invalid("Moss reads \"this\" only in a paused frame.")) };
                    let this = self.this_of(f).await;
                    if this == 0 {
                        return Err(invalid("A static method has no \"this\"."));
                    }
                    Ok(jv(JValue::Object { tag: b'L', id: this }, None))
                }
                Expr::Field { obj, name, src } => {
                    let o = self.eval_expr(obj, f).await?;
                    self.member(&o, name, src).await
                }
                Expr::Index { obj, index, src } => {
                    let a = self.eval_expr(obj, f).await?;
                    let i = self.eval_expr(index, f).await?;
                    self.element(&a, &i, src).await
                }
                Expr::Not(x) => match self.eval_expr(x, f).await? {
                    Val::Jdwp(JValue::Bool(b), _) => Ok(bool_val(!b)),
                    _ => Err(invalid("\"!\" needs true or false.")),
                },
                Expr::Neg(x) => match self.eval_expr(x, f).await? {
                    Val::Jdwp(v, d) => match v {
                        JValue::Byte(n) => Ok(int_val(-i32::from(n))),
                        JValue::Short(n) => Ok(int_val(-i32::from(n))),
                        JValue::Char(n) => Ok(int_val(-i32::from(n))),
                        JValue::Int(n) => Ok(int_val(n.wrapping_neg())),
                        JValue::Float(n) => Ok(Val::Jdwp(JValue::Float(-n), d)),
                        JValue::Double(n) => Ok(Val::Jdwp(JValue::Double(-n), d)),
                        JValue::Long(n) => Ok(jv(JValue::Long(n.wrapping_neg()), Some("long"))),
                        _ => Err(invalid("\"-\" needs a number.")),
                    },
                    _ => Err(invalid("\"-\" needs a number.")),
                },
                Expr::And(a, b) | Expr::Or(a, b) => {
                    let is_and = matches!(e, Expr::And(..));
                    let sign = if is_and { "&&" } else { "||" };
                    let Val::Jdwp(JValue::Bool(x), _) = self.eval_expr(a, f).await? else {
                        return Err(invalid(format!("\"{sign}\" needs true or false.")));
                    };
                    if if is_and { !x } else { x } {
                        return Ok(bool_val(x));
                    }
                    match self.eval_expr(b, f).await? {
                        Val::Jdwp(JValue::Bool(y), _) => Ok(bool_val(y)),
                        _ => Err(invalid(format!("\"{sign}\" needs true or false."))),
                    }
                }
                Expr::Cmp(op, a, b) => {
                    let x = self.eval_expr(a, f).await?;
                    let y = self.eval_expr(b, f).await?;
                    Ok(bool_val(self.compare(*op, &x, &y).await?))
                }
            }
        })
    }

    async fn lookup_name(&self, name: &str, f: Option<&FrameRef>) -> Result<Val> {
        let Some(f) = f else { return Err(invalid("Moss reads names only in a paused frame.")) };
        let client = self.alive()?;
        if let Some(local) = self.visible_vars(f).await?.and_then(|v| v.into_iter().find(|v| v.name == name)) {
            let sig = local.signature.as_bytes().first().copied().unwrap_or(b'L');
            let values = client.frame_values(f.thread, f.frame, &[(local.slot, sig)]).await?;
            let Some(value) = values.into_iter().next() else { return Err(invalid(format!("Moss could not read \"{name}\"."))) };
            return Ok(jv(value, Some(&type_name(&local.signature))));
        }
        // Then the fields of this, or the static fields of the class in a static method.
        let this = self.this_of(f).await;
        let owner = if this != 0 { client.object_type(this).await?.1 } else { f.location.class_id };
        if let Some((field, _)) = self.find_field(owner, name).await?
            && (this != 0 || field.mod_bits & acc::STATIC != 0)
            && let Some(v) = self.field_value(this, owner, name).await?
        {
            return Ok(v);
        }
        Err(invalid(format!("Moss does not know the name \"{name}\" here.")))
    }

    async fn member(&self, o: &Val, name: &str, src: &str) -> Result<Val> {
        let client = self.alive()?;
        let (v, declared) = match o {
            Val::Text(s) => {
                if name == "length" {
                    return Ok(int_val(s.encode_utf16().count() as i32));
                }
                return Err(invalid(format!("A string has no field \"{name}\".")));
            }
            Val::Jdwp(v, d) => (v, d),
        };
        let JValue::Object { tag, id } = v else {
            return Err(invalid(format!("\"{src}\": a {} has no fields.", declared.as_deref().unwrap_or("primitive"))));
        };
        if *id == 0 {
            return Err(invalid(format!("\"{}\" is null.", src.rsplit_once('.').map_or(src, |(a, _)| a))));
        }
        if *tag == b'[' {
            if name == "length" {
                return Ok(int_val(client.array_length(*id).await?));
            }
            return Err(invalid("An array has only \".length\"."));
        }
        if *tag == b's' && name == "length" {
            return Ok(int_val(client.string_value(*id).await?.encode_utf16().count() as i32));
        }
        let ref_type = if *tag == b'c' { client.reflected_type(*id).await?.1 } else { client.object_type(*id).await?.1 };
        match self.field_value(*id, ref_type, name).await? {
            Some(v) => Ok(v),
            None => Err(invalid(format!("{} has no field \"{name}\".", type_name(&self.signature(ref_type).await?)))),
        }
    }

    async fn element(&self, a: &Val, i: &Val, src: &str) -> Result<Val> {
        let client = self.alive()?;
        let Val::Jdwp(JValue::Object { tag: b'[', id }, _) = a else {
            return Err(invalid(format!("\"{src}\": Moss can index only arrays.")));
        };
        if *id == 0 {
            return Err(invalid(format!("\"{}\" is null.", src.rsplit_once('[').map_or(src, |(a, _)| a))));
        }
        let index = match numeric(i) {
            Some(Num::Int(n)) => n,
            Some(Num::Float(f)) if f.fract() == 0.0 => f as i128,
            _ => return Err(invalid("An index must be a whole number.")),
        };
        let length = client.array_length(*id).await?;
        if index < 0 || index >= i128::from(length) {
            return Err(invalid(format!("The index {index} is out of bounds for the length {length}.")));
        }
        let Some(value) = client.array_values(*id, index as i32, 1).await?.into_iter().next() else {
            return Err(invalid(format!("Moss could not read \"{src}\".")));
        };
        let (_, t) = client.object_type(*id).await?;
        Ok(jv(value, Some(&type_name(&self.signature(t).await?[1..]))))
    }

    /// The text of a string value, or None for a value that is not a string.
    async fn string_of(&self, v: &Val) -> Result<Option<String>> {
        match v {
            Val::Text(s) => Ok(Some(s.clone())),
            Val::Jdwp(JValue::Object { tag: b's', id }, _) if *id != 0 => Ok(Some(self.alive()?.string_value(*id).await?)),
            _ => Ok(None),
        }
    }

    async fn compare(&self, op: CmpOp, a: &Val, b: &Val) -> Result<bool> {
        if let (Some(x), Some(y)) = (numeric(a), numeric(b)) {
            return Ok(compare_numbers(op, x, y));
        }
        if op != CmpOp::Eq && op != CmpOp::Ne {
            return Err(invalid("Moss can order only numbers and characters."));
        }
        let equal = self.equals(a, b).await?;
        Ok(if op == CmpOp::Eq { equal } else { !equal })
    }

    async fn equals(&self, a: &Val, b: &Val) -> Result<bool> {
        // Strings compare by their text, the way that equals() does.
        let sa = self.string_of(a).await?;
        let sb = self.string_of(b).await?;
        if let (Some(x), Some(y)) = (&sa, &sb) {
            return Ok(x == y);
        }
        if let (Val::Jdwp(x, _), Val::Jdwp(y, _)) = (a, b) {
            if let (JValue::Bool(x), JValue::Bool(y)) = (x, y) {
                return Ok(x == y);
            }
            if let (JValue::Object { id: x, .. }, JValue::Object { id: y, .. }) = (x, y) {
                return Ok(x == y);
            }
        }
        let is_ref = |v: &Val| matches!(v, Val::Text(_)) || matches!(v, Val::Jdwp(JValue::Object { .. }, _));
        if is_ref(a) && is_ref(b) {
            return Ok(false);
        }
        Err(invalid("Moss cannot compare these two values."))
    }

    async fn interpolate(&self, parts: &[LogPart], f: &FrameRef) -> String {
        let mut out = String::new();
        for part in parts {
            match part {
                LogPart::Text(t) => out.push_str(t),
                LogPart::Expr(e, src) => match self.eval_expr(e, Some(f)).await {
                    Ok(v) => {
                        let s = self.string_of(&v).await.ok().flatten();
                        match s {
                            Some(s) => out.push_str(&s),
                            None => out.push_str(&self.describe_val(&v).await.value),
                        }
                    }
                    Err(e) => out.push_str(&format!("{{{src}: {}}}", e.message)),
                },
            }
        }
        clip(&out, 10_000)
    }

    // -----------------------------------------------------------------------------------------
    // Deadlocks and metrics

    pub async fn deadlocks(&self) -> Result<Vec<Deadlock>> {
        self.alive()?;
        let _g = self.excl.lock().await;
        self.find_deadlocks().await
    }

    async fn find_deadlocks(&self) -> Result<Vec<Deadlock>> {
        let client = self.alive()?;
        let caps = self.st().caps.clone();
        if !caps.can_get_current_contended_monitor || !caps.can_get_monitor_info {
            return Ok(Vec::new());
        }
        // The monitors of a thread are readable only while it is suspended.
        let suspend_now = !self.st().paused;
        if suspend_now {
            client.suspend().await?;
        }
        let result = self.find_deadlocks_suspended(&client).await;
        if suspend_now {
            let _ = client.resume().await;
        }
        result
    }

    async fn find_deadlocks_suspended(&self, client: &Arc<JdwpClient>) -> Result<Vec<Deadlock>> {
        let threads = client.all_threads().await?;
        let mut waits: HashMap<u64, (u64, u64)> = HashMap::new();
        for t in &threads {
            let Ok(status) = client.thread_status(*t).await else { continue };
            if status.status != thread_status::MONITOR {
                continue;
            }
            let Ok(monitor) = client.current_contended_monitor(*t).await else { continue };
            if monitor == 0 {
                continue;
            }
            let Ok(info) = client.monitor_info(monitor).await else { continue };
            if info.owner != 0 && info.owner != *t {
                waits.insert(*t, (monitor, info.owner));
            }
        }
        let mut out = Vec::new();
        for cycle in find_cycles(&waits) {
            let mut links = Vec::new();
            for t in cycle {
                let (monitor, owner) = waits[&t];
                let name = client.thread_name(t).await.unwrap_or_else(|_| "?".into());
                let waits_for = self.monitor_text(monitor).await;
                let (file, line) = self.top_user_frame(t).await;
                links.push(DeadlockLink {
                    thread_id: self.thread_num(t),
                    thread: clip(&name, 200),
                    waits_for,
                    held_by: self.thread_num(owner),
                    file,
                    line,
                });
            }
            out.push(Deadlock { cycle: links });
        }
        Ok(out)
    }

    /// The first frame with source in the repo of a suspended thread that waits for a monitor.
    async fn top_user_frame(&self, thread: u64) -> (Option<String>, i64) {
        let Ok(client) = self.alive() else { return (None, 0) };
        let Ok(count) = client.frame_count(thread).await else { return (None, 0) };
        let Ok(frames) = client.frames(thread, 0, count.clamp(0, 64)).await else { return (None, 0) };
        for (i, f) in frames.iter().enumerate() {
            let Ok(sig) = self.signature(f.location.class_id).await else { continue };
            if is_internal_class(&type_name(&sig)) {
                continue;
            }
            if let Some(file) = self.source_of(f.location.class_id).await {
                return (Some(file), self.line_at(&f.location, i == 0).await);
            }
        }
        (None, 0)
    }

    fn start_watch(self: &Arc<Self>) {
        {
            let mut st = self.st();
            if st.watching {
                return;
            }
            st.watching = true;
        }
        let me = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(WATCH_MS)).await;
                if !me.st().watching || me.done_flag.load(Ordering::SeqCst) {
                    return;
                }
                me.watch_tick().await;
            }
        });
    }

    async fn watch_tick(&self) {
        {
            let st = self.st();
            if st.paused || !st.configured || st.ending || st.done {
                return;
            }
        }
        let found = {
            let _g = self.excl.lock().await;
            let skip = {
                let st = self.st();
                st.paused || st.ending
            };
            if skip { Vec::new() } else { self.find_deadlocks().await.unwrap_or_default() }
        };
        for d in found {
            let key = deadlock_key(&d);
            let fresh = {
                let mut st = self.st();
                !st.done && st.seen_deadlocks.insert(key)
            };
            if fresh
                && let Some(ev) = self.events() {
                    ev.deadlock(d);
                }
        }
    }

    pub async fn metrics(&self) -> Option<RuntimeMetrics> {
        let client = self.alive().ok()?;
        let threads = client.all_threads().await.ok()?.len();
        Some(RuntimeMetrics { threads: Some(threads as f64), ..Default::default() })
    }
}

struct Table {
    loaded: Option<(u64, u8)>,
    methods: Vec<MethodLines>,
}

/// The cycles of a wait graph where each thread waits for at most one other thread.
fn find_cycles(waits: &HashMap<u64, (u64, u64)>) -> Vec<Vec<u64>> {
    let mut state: HashMap<u64, u8> = HashMap::new();
    let mut cycles = Vec::new();
    let mut starts: Vec<u64> = waits.keys().copied().collect();
    starts.sort_unstable();
    for start in starts {
        if state.contains_key(&start) {
            continue;
        }
        let mut path: Vec<u64> = Vec::new();
        let mut current = Some(start);
        while let Some(c) = current {
            if state.contains_key(&c) {
                break;
            }
            state.insert(c, 1);
            path.push(c);
            current = waits.get(&c).map(|w| w.1);
        }
        if let Some(c) = current
            && state.get(&c) == Some(&1)
                && let Some(at) = path.iter().position(|p| *p == c) {
                    cycles.push(path[at..].to_vec());
                }
        for t in path {
            state.insert(t, 2);
        }
    }
    cycles
}

/// The same cycle gives the same key, from whatever thread it starts.
fn deadlock_key(d: &Deadlock) -> String {
    let parts: Vec<String> = d.cycle.iter().map(|l| format!("{}>{}", l.thread_id, l.waits_for)).collect();
    let mut first = 0;
    for (i, l) in d.cycle.iter().enumerate() {
        if l.thread_id < d.cycle[first].thread_id {
            first = i;
        }
    }
    parts[first..].iter().chain(parts[..first].iter()).cloned().collect::<Vec<_>>().join("|")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cycles_of_waits() {
        // 1 waits for 2, 2 waits for 3, 3 waits for 1: one cycle. 4 waits for 1: no cycle of its own.
        let waits: HashMap<u64, (u64, u64)> = HashMap::from([(1, (10, 2)), (2, (11, 3)), (3, (12, 1)), (4, (13, 1))]);
        let c = find_cycles(&waits);
        assert_eq!(c.len(), 1);
        let mut cycle = c[0].clone();
        cycle.sort_unstable();
        assert_eq!(cycle, [1, 2, 3]);
        assert!(find_cycles(&HashMap::from([(1, (10, 2))])).is_empty());
    }

    #[test]
    fn the_key_of_a_cycle_does_not_depend_on_its_start() {
        let link = |id: i64, w: &str| DeadlockLink { thread_id: id, thread: String::new(), waits_for: w.into(), held_by: 0, file: None, line: 0 };
        let a = Deadlock { cycle: vec![link(1, "m1"), link(2, "m2")] };
        let b = Deadlock { cycle: vec![link(2, "m2"), link(1, "m1")] };
        assert_eq!(deadlock_key(&a), deadlock_key(&b));
    }
}
