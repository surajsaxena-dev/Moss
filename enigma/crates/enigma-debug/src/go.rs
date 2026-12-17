//! The debug adapter of Moss for Go. It starts Delve (`dlv dap`) and talks to it with the Debug
//! Adapter Protocol.
//!
//! - Delve listens only on 127.0.0.1, on a port that it picks itself. Moss reads the port from
//!   the first line of Delve, checks the host, and connects at once.
//! - Delve builds the program with the go command of this computer. Enigma turns off toolchain
//!   downloads (GOTOOLCHAIN=local) and module downloads (GOPROXY=off).
//! - Delve runs in its own process group. A stop ends the whole group.
//! - Paths are absolute. The manager changes them to repo paths and masks the values.

use crate::dap::{DapClient, REQUEST_MS};
use crate::proc::{self, Exit};
use crate::types::*;
use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::{Notify, oneshot, watch};

const START_MS: u64 = 60_000;

fn pause_reason(reason: &str) -> PauseReason {
    match reason {
        "breakpoint" | "function breakpoint" | "data breakpoint" | "instruction breakpoint" => PauseReason::Breakpoint,
        "step" | "goto" => PauseReason::Step,
        "exception" | "panic" => PauseReason::Exception,
        "entry" => PauseReason::Entry,
        _ => PauseReason::Pause,
    }
}

fn num(v: Option<&Value>) -> i64 {
    match v {
        Some(Value::Number(n)) => n.as_i64().or_else(|| n.as_f64().map(|f| f as i64)).unwrap_or(0),
        _ => 0,
    }
}

fn s(v: Option<&Value>) -> String {
    v.and_then(Value::as_str).unwrap_or("").to_owned()
}

fn inside(root: &Path, path: &str) -> bool {
    Path::new(path).strip_prefix(root).is_ok_and(|r| !r.as_os_str().is_empty())
}

/// "DAP server listening at: 127.0.0.1:41234" in the first output of Delve: the host, the port,
/// and the text before and after the line.
fn parse_listen(head: &str) -> Option<(String, u16, String)> {
    let key = "DAP server listening at: ";
    let at = head.find(key)?;
    let rest = &head[at + key.len()..];
    let end = rest.find('\n')?;
    let line = rest[..end].trim_end_matches('\r');
    let (host, port) = line.rsplit_once(':')?;
    let port: u16 = port.trim().parse().ok()?;
    let before = &head[..at];
    let after = &rest[end + 1..];
    Some((host.to_owned(), port, format!("{before}{after}")))
}

struct State {
    launch_cwd: Option<std::path::PathBuf>,
    started: bool,
    events: Option<Arc<dyn AdapterEvents>>,
    pid: u32,
    exit: Option<watch::Receiver<Option<Exit>>>,
    client: Option<Arc<DapClient>>,
    capabilities: Value,
    paused: bool,
    last_stop: Option<PausedEvent>,
    exit_code: Option<i32>,
    goroutines: Option<f64>,
    stderr_tail: String,
    /// While these are true, `start` or `stop` reports the end itself.
    starting: bool,
    stopping: bool,
    readers: Vec<tokio::task::JoinHandle<()>>,
    port_tx: Option<oneshot::Sender<std::result::Result<u16, EngineError>>>,
    head: String,
    port_found: bool,
}

pub struct GoAdapter {
    state: Mutex<State>,
    done: AtomicBool,
    initialized: Notify,
}

impl GoAdapter {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(State {
                launch_cwd: None,
                started: false,
                events: None,
                pid: 0,
                exit: None,
                client: None,
                capabilities: json!({}),
                paused: false,
                last_stop: None,
                exit_code: None,
                goroutines: None,
                stderr_tail: String::new(),
                starting: true,
                stopping: false,
                readers: Vec::new(),
                port_tx: None,
                head: String::new(),
                port_found: false,
            }),
            done: AtomicBool::new(false),
            initialized: Notify::new(),
        })
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn events(&self) -> Option<Arc<dyn AdapterEvents>> {
        self.st().events.clone()
    }

    pub async fn start(self: &Arc<Self>, launch: &Launch, events: Arc<dyn AdapterEvents>) -> Result<Option<u32>> {
        {
            let mut st = self.st();
            if st.started {
                return Err(EngineError::conflict("This adapter started a program already."));
            }
            st.started = true;
            st.launch_cwd = Some(launch.cwd.clone());
            st.events = Some(events);
        }
        match self.start_inner(launch).await {
            Ok(pid) => Ok(Some(pid)),
            Err(e) => {
                self.shutdown().await;
                let code = self.st().exit_code;
                self.finish(code, Some(e.message.clone()));
                Err(e)
            }
        }
    }

    async fn start_inner(self: &Arc<Self>, launch: &Launch) -> Result<u32> {
        let dlv = launch
            .tools
            .dlv
            .clone()
            .filter(|d| d.is_absolute())
            .ok_or_else(|| EngineError::unavailable("Moss found no Delve (dlv) on this computer."))?;
        if !launch.cwd.is_absolute() || !Path::new(&launch.program).is_absolute() {
            return Err(EngineError::invalid("A Go program needs the absolute path of a package folder."));
        }
        let started = Instant::now();
        let left = || Duration::from_millis(START_MS).saturating_sub(started.elapsed());
        let port = self.spawn_delve(&dlv, launch, left()).await?;
        let me = self.clone();
        let me2 = self.clone();
        let client = DapClient::connect(
            port,
            left(),
            move |event, body| {
                if event == "initialized" {
                    me.initialized.notify_one();
                }
                me.on_event(&event, &body);
            },
            move |_reason| me2.on_closed(),
        )
        .await?;
        self.st().client = Some(client.clone());
        let caps = client
            .request(
                "initialize",
                Some(json!({
                    "clientID": "moss",
                    "clientName": "Moss",
                    "adapterID": "go",
                    "locale": "en",
                    "linesStartAt1": true,
                    "columnsStartAt1": true,
                    "pathFormat": "path",
                    "supportsVariableType": true,
                    "supportsRunInTerminalRequest": false,
                })),
                left().as_millis() as u64,
            )
            .await?;
        self.st().capabilities = caps;
        // Delve builds the program before it answers.
        client
            .request(
                "launch",
                Some(json!({
                    "mode": "debug",
                    "program": launch.program,
                    "args": launch.args,
                    "cwd": launch.cwd,
                    "env": launch.env,
                    "stopOnEntry": launch.stop_on_entry,
                })),
                left().as_millis() as u64,
            )
            .await?;
        if tokio::time::timeout(left(), self.initialized.notified()).await.is_err() {
            return Err(EngineError::timeout("Delve did not get ready in time."));
        }
        let mut st = self.st();
        st.starting = false;
        Ok(st.pid)
    }

    /// Start Delve and read its port.
    async fn spawn_delve(self: &Arc<Self>, dlv: &Path, launch: &Launch, limit: Duration) -> Result<u16> {
        let mut env = launch.env.clone();
        env.insert("GOTOOLCHAIN".into(), "local".into());
        env.insert("GOPROXY".into(), "off".into());
        let args = vec!["dap".to_owned(), "--listen=127.0.0.1:0".to_owned()];
        let cmd = proc::command(dlv, &args, &launch.cwd, &env);
        let mut sp = proc::spawn(cmd, true).map_err(|e| EngineError::unavailable(format!("Delve did not start: {e}")))?;
        let (tx, rx) = oneshot::channel();
        {
            let mut st = self.st();
            st.pid = sp.pid;
            st.exit = Some(sp.exit.clone());
            st.port_tx = Some(tx);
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
            Err(_) => Err(EngineError::timeout("Delve did not start in time.")),
            Ok(Err(_)) => Err(EngineError::unavailable("Delve stopped before it was ready.")),
            Ok(Ok(r)) => r,
        }
    }

    fn on_stdout(&self, text: String) {
        let mut found: Option<std::result::Result<u16, EngineError>> = None;
        let mut show = String::new();
        {
            let mut st = self.st();
            if st.port_found {
                // The program writes to the output of Delve.
                show = text;
            } else {
                st.head.push_str(&text);
                match parse_listen(&st.head) {
                    None => {
                        if st.head.len() > 64_000 {
                            found = Some(Err(EngineError::unavailable("Delve did not tell its port.")));
                            st.port_found = true;
                        }
                    }
                    Some((host, port, rest)) => {
                        st.port_found = true;
                        st.head.clear();
                        if host != "127.0.0.1" {
                            found = Some(Err(EngineError::denied("Delve listens on an address other than 127.0.0.1.")));
                        } else {
                            if !rest.trim().is_empty() {
                                show = rest;
                            }
                            found = Some(Ok(port));
                        }
                    }
                }
            }
        }
        if let Some(r) = found
            && let Some(tx) = self.st().port_tx.take() {
                let _ = tx.send(r);
            }
        if !show.is_empty() {
            self.output(Stream::Stdout, show);
        }
    }

    fn output(&self, stream: Stream, text: String) {
        if !self.done.load(Ordering::SeqCst) && !text.is_empty()
            && let Some(ev) = self.events() {
                ev.output(stream, text);
            }
    }

    fn on_event(self: &Arc<Self>, event: &str, body: &Value) {
        if self.done.load(Ordering::SeqCst) {
            return;
        }
        match event {
            "stopped" => self.on_stopped(body),
            "continued" => {
                let resumed = {
                    let mut st = self.st();
                    let was = st.paused;
                    st.paused = false;
                    was
                };
                if resumed {
                    let all = body.get("allThreadsContinued").and_then(Value::as_bool) != Some(false);
                    if let Some(ev) = self.events() {
                        ev.resumed(if all { None } else { Some(num(body.get("threadId"))) });
                    }
                }
            }
            "output" => {
                let category = body.get("category").and_then(Value::as_str).unwrap_or("console");
                if category == "telemetry" {
                    return;
                }
                let stream = match category {
                    "stdout" => Stream::Stdout,
                    "stderr" => Stream::Stderr,
                    _ => Stream::Console,
                };
                self.output(stream, s(body.get("output")));
            }
            "thread" => {
                if let Some(ev) = self.events() {
                    ev.threads_changed();
                }
            }
            "exited" => {
                if let Some(c) = body.get("exitCode").and_then(Value::as_i64) {
                    self.st().exit_code = Some(c as i32);
                }
            }
            "terminated" => {
                let me = self.clone();
                tokio::spawn(async move {
                    let code = me.st().exit_code;
                    me.end(code, None).await;
                });
            }
            _ => {}
        }
    }

    fn on_stopped(&self, body: &Value) {
        let reason = pause_reason(&s(body.get("reason")));
        let text = s(body.get("text")).trim().to_owned();
        let description = s(body.get("description")).trim().to_owned();
        // Delve gives a panic or a fatal error ("all goroutines are asleep - deadlock!") as an exception.
        let detail = if reason == PauseReason::Exception {
            if !description.is_empty() && !text.is_empty() { format!("{description}: {text}") } else if !text.is_empty() { text } else { description }
        } else {
            text
        };
        let event = PausedEvent {
            reason,
            thread_id: num(body.get("threadId")),
            all_threads: body.get("allThreadsStopped").and_then(Value::as_bool) != Some(false),
            text: (!detail.is_empty()).then(|| clip(&detail, VALUE_MAX)),
            deadlock: None,
        };
        {
            let mut st = self.st();
            st.paused = true;
            st.last_stop = Some(event.clone());
        }
        if let Some(ev) = self.events() {
            ev.paused(event);
        }
    }

    fn alive(&self) -> Result<Arc<DapClient>> {
        let st = self.st();
        if st.launch_cwd.is_none() {
            return Err(EngineError::unavailable("The program has not started."));
        }
        match &st.client {
            Some(c) if !self.done.load(Ordering::SeqCst) && !c.is_closed() => Ok(c.clone()),
            _ => Err(EngineError::unavailable("The program has ended.")),
        }
    }

    pub async fn set_breakpoints(&self, file: &str, breakpoints: &[SourceBreakpoint]) -> Result<Vec<BreakpointResult>> {
        let client = self.alive()?;
        let list: Vec<Value> = breakpoints
            .iter()
            .map(|b| {
                let mut v = json!({ "line": b.line });
                if let Some(c) = b.condition.as_deref().filter(|c| !c.is_empty()) {
                    v["condition"] = json!(c);
                }
                if let Some(m) = b.log_message.as_deref().filter(|c| !c.is_empty()) {
                    v["logMessage"] = json!(m);
                }
                v
            })
            .collect();
        let name = Path::new(file).file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let body = client
            .request(
                "setBreakpoints",
                Some(json!({
                    "source": { "path": file, "name": name },
                    "breakpoints": list,
                    "lines": breakpoints.iter().map(|b| b.line).collect::<Vec<_>>(),
                })),
                REQUEST_MS,
            )
            .await?;
        let results = body.get("breakpoints").and_then(Value::as_array).cloned().unwrap_or_default();
        Ok(breakpoints
            .iter()
            .enumerate()
            .map(|(i, b)| {
                let r = results.get(i);
                BreakpointResult {
                    line: r.and_then(|r| r.get("line")).and_then(Value::as_u64).map_or(b.line, |l| l as u32),
                    verified: r.and_then(|r| r.get("verified")).and_then(Value::as_bool) == Some(true),
                    message: r.and_then(|r| r.get("message")).and_then(Value::as_str).map(|m| m.chars().take(500).collect()),
                }
            })
            .collect())
    }

    pub async fn set_pause_on_exceptions(&self, mode: ExceptionMode) -> Result<()> {
        let client = self.alive()?;
        // Delve stops on panics and fatal errors itself. It offers few filters, often none.
        let offered: Vec<String> = self
            .st()
            .capabilities
            .get("exceptionBreakpointFilters")
            .and_then(Value::as_array)
            .map(|a| a.iter().filter_map(|f| f.get("filter").and_then(Value::as_str).map(str::to_owned)).collect())
            .unwrap_or_default();
        let filters: Vec<String> = match mode {
            ExceptionMode::None => Vec::new(),
            ExceptionMode::All => offered,
            ExceptionMode::Uncaught => offered
                .into_iter()
                .filter(|f| {
                    let l = f.to_ascii_lowercase();
                    l.contains("uncaught") || l.contains("panic") || l.contains("fatal")
                })
                .collect(),
        };
        client.request("setExceptionBreakpoints", Some(json!({ "filters": filters })), REQUEST_MS).await.map(|_| ())
    }

    pub async fn configuration_done(&self) -> Result<()> {
        self.alive()?.request("configurationDone", Some(json!({})), REQUEST_MS).await.map(|_| ())
    }

    pub async fn threads(&self) -> Result<Vec<DebugThread>> {
        let client = self.alive()?;
        let body = client.request("threads", None, REQUEST_MS).await?;
        let paused = self.st().paused;
        let out: Vec<DebugThread> = body
            .get("threads")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter(|t| t.get("id").is_some_and(Value::is_number))
                    .map(|t| DebugThread {
                        id: num(t.get("id")),
                        name: s(t.get("name")).chars().take(200).collect(),
                        state: if paused { "paused" } else { "running" }.to_owned(),
                        detail: None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        self.st().goroutines = Some(out.len() as f64);
        Ok(out)
    }

    pub async fn stack(&self, thread_id: i64, levels: usize) -> Result<Vec<StackFrame>> {
        let client = self.alive()?;
        let body = client
            .request("stackTrace", Some(json!({ "threadId": thread_id, "startFrame": 0, "levels": levels })), REQUEST_MS)
            .await?;
        let cwd = self.st().launch_cwd.clone().unwrap_or_default();
        Ok(body
            .get("stackFrames")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|f| {
                        let source = f.get("source").cloned().unwrap_or_else(|| json!({}));
                        let file = source.get("path").and_then(Value::as_str).filter(|p| Path::new(p).is_absolute()).map(str::to_owned);
                        // The code of the toolchain, of the runtime and of modules is outside the folder of the repo.
                        let internal = match &file {
                            None => true,
                            Some(p) => {
                                !inside(&cwd, p)
                                    || f.get("presentationHint").and_then(Value::as_str) == Some("subtle")
                                    || source.get("presentationHint").and_then(Value::as_str) == Some("deemphasize")
                            }
                        };
                        StackFrame {
                            id: num(f.get("id")),
                            name: f.get("name").and_then(Value::as_str).unwrap_or("?").chars().take(300).collect(),
                            file,
                            line: num(f.get("line")),
                            column: num(f.get("column")),
                            internal,
                        }
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn scopes(&self, frame_id: i64) -> Result<Vec<Scope>> {
        let body = self.alive()?.request("scopes", Some(json!({ "frameId": frame_id })), REQUEST_MS).await?;
        Ok(body
            .get("scopes")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|sc| Scope {
                        name: s(sc.get("name")).chars().take(100).collect(),
                        reference: num(sc.get("variablesReference")),
                        expensive: sc.get("expensive").and_then(Value::as_bool) == Some(true),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn variables(&self, reference: i64, max: usize) -> Result<Vec<Variable>> {
        let body = self.alive()?.request("variables", Some(json!({ "variablesReference": reference })), REQUEST_MS).await?;
        Ok(body
            .get("variables")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .take(max)
                    .map(|v| Variable {
                        name: s(v.get("name")).chars().take(300).collect(),
                        value: clip(&s(v.get("value")), VALUE_MAX),
                        kind: v.get("type").and_then(Value::as_str).filter(|t| !t.is_empty()).map(|t| t.chars().take(300).collect()),
                        reference: num(v.get("variablesReference")),
                    })
                    .collect()
            })
            .unwrap_or_default())
    }

    pub async fn evaluate(&self, frame_id: Option<i64>, expression: &str) -> Result<Variable> {
        let mut args = json!({ "expression": expression, "context": "watch" });
        if let Some(f) = frame_id {
            args["frameId"] = json!(f);
        }
        let body = self.alive()?.request("evaluate", Some(args), REQUEST_MS).await?;
        Ok(Variable {
            name: expression.to_owned(),
            value: clip(&s(body.get("result")), VALUE_MAX),
            kind: body.get("type").and_then(Value::as_str).filter(|t| !t.is_empty()).map(|t| t.chars().take(300).collect()),
            reference: num(body.get("variablesReference")),
        })
    }

    /// Send a request that lets the program go on. The screens see "resumed" before the next stop.
    async fn go(&self, command: &str, args: Value) -> Result<()> {
        let client = self.alive()?;
        let before = {
            let mut st = self.st();
            st.paused = false;
            st.last_stop.clone()
        };
        if let Some(ev) = self.events() {
            ev.resumed(None);
        }
        match client.request(command, Some(args), REQUEST_MS).await {
            Ok(_) => Ok(()),
            Err(e) => {
                // The program did not go on: it is still where it was.
                let again = {
                    let mut st = self.st();
                    if !st.paused && !self.done.load(Ordering::SeqCst) && before.is_some() {
                        st.paused = true;
                        before
                    } else {
                        None
                    }
                };
                if let (Some(p), Some(ev)) = (again, self.events()) {
                    ev.paused(p);
                }
                Err(e)
            }
        }
    }

    pub async fn cont(&self, thread_id: Option<i64>) -> Result<()> {
        self.alive()?;
        let (paused, last) = {
            let st = self.st();
            (st.paused, st.last_stop.as_ref().map(|l| l.thread_id))
        };
        if !paused {
            return Ok(());
        }
        self.go("continue", json!({ "threadId": thread_id.or(last).unwrap_or(1) })).await
    }

    async fn step(&self, command: &str, thread_id: i64) -> Result<()> {
        self.alive()?;
        if !self.st().paused {
            return Err(EngineError::conflict("The program runs. Pause it first."));
        }
        self.go(command, json!({ "threadId": thread_id })).await
    }

    pub async fn next(&self, thread_id: i64) -> Result<()> {
        self.step("next", thread_id).await
    }

    pub async fn step_in(&self, thread_id: i64) -> Result<()> {
        self.step("stepIn", thread_id).await
    }

    pub async fn step_out(&self, thread_id: i64) -> Result<()> {
        self.step("stepOut", thread_id).await
    }

    pub async fn pause(&self, thread_id: Option<i64>) -> Result<()> {
        let client = self.alive()?;
        if self.st().paused {
            return Ok(());
        }
        // Delve stops all goroutines. The "stopped" event follows.
        client.request("pause", Some(json!({ "threadId": thread_id.unwrap_or(1) })), REQUEST_MS).await.map(|_| ())
    }

    pub async fn input(&self, _text: &str) -> Result<()> {
        self.alive()?;
        // The input of Delve is not the input of the program.
        Err(EngineError::unavailable("Input to a Go program needs a terminal."))
    }

    pub async fn deadlocks(&self) -> Result<Vec<Deadlock>> {
        self.alive()?;
        // Go finds a deadlock of all goroutines itself: Delve shows it as an exception.
        Ok(Vec::new())
    }

    pub async fn metrics(&self) -> Option<RuntimeMetrics> {
        self.alive().ok()?;
        let threads = self.st().goroutines;
        Some(RuntimeMetrics { threads, ..Default::default() })
    }

    pub async fn stop(&self) {
        self.shutdown().await;
        let code = self.st().exit_code;
        self.finish(code, None);
    }

    /// Tell Delve to end the program, close the connection and stop the process group of Delve.
    async fn shutdown(&self) {
        let (client, pid, exit) = {
            let mut st = self.st();
            st.stopping = true;
            (st.client.clone(), st.pid, st.exit.clone())
        };
        if let Some(c) = client
            && !c.is_closed() {
                let _ = c.request("disconnect", Some(json!({ "terminateDebuggee": true })), 2_000).await;
                c.close("Moss stopped the program.");
            }
        if let Some(mut exit) = exit {
            proc::terminate(pid, &mut exit, Duration::from_secs(2)).await;
        }
    }

    /// The program ended. Delve stays up after it, so Moss stops Delve too.
    async fn end(&self, exit_code: Option<i32>, message: Option<String>) {
        self.finish(exit_code, message);
        self.shutdown().await;
    }

    async fn on_exit(self: &Arc<Self>, exit: Exit) {
        let (readers, tx) = {
            let mut st = self.st();
            (std::mem::take(&mut st.readers), st.port_tx.take())
        };
        if let Some(tx) = tx {
            let tail = self.st().stderr_tail.trim().to_owned();
            let lines: Vec<&str> = tail.lines().collect();
            let tail: String = lines[lines.len().saturating_sub(3)..].join(" ").chars().take(300).collect();
            let _ = tx.send(Err(EngineError::unavailable(format!("Delve stopped before it was ready.{}", if tail.is_empty() { String::new() } else { format!(" {tail}") }))));
        }
        proc::join_all(readers, Duration::from_secs(1)).await;
        let (skip, code) = {
            let st = self.st();
            (self.done.load(Ordering::SeqCst) || st.starting || st.stopping, st.exit_code)
        };
        if skip {
            return;
        }
        let message = if code.is_none() { Some(format!("Delve stopped (exit code {}).", exit.code.map_or("none".to_owned(), |c| c.to_string()))) } else { None };
        if let Some(c) = self.st().client.clone() {
            c.close("Delve stopped.");
        }
        self.finish(code, message);
        let (pid, _) = {
            let st = self.st();
            (st.pid, ())
        };
        proc::kill_group(pid, libc::SIGKILL);
    }

    fn on_closed(self: &Arc<Self>) {
        let skip = {
            let st = self.st();
            self.done.load(Ordering::SeqCst) || st.starting || st.stopping
        };
        if skip {
            return;
        }
        let code = self.st().exit_code;
        self.finish(code, Some("The connection to Delve closed.".to_owned()));
        let pid = self.st().pid;
        proc::kill_group(pid, libc::SIGKILL);
    }

    fn finish(&self, exit_code: Option<i32>, message: Option<String>) {
        if self.done.swap(true, Ordering::SeqCst) {
            return;
        }
        self.st().paused = false;
        if let Some(ev) = self.events() {
            ev.ended(exit_code, message);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_listen_line() {
        let (h, p, rest) = parse_listen("DAP server listening at: 127.0.0.1:41234\r\nhello\n").unwrap();
        assert_eq!((h.as_str(), p, rest.as_str()), ("127.0.0.1", 41234, "hello\n"));
        let (h, _, _) = parse_listen("warn\nDAP server listening at: [::1]:5000\n").unwrap();
        assert_eq!(h, "[::1]");
        assert!(parse_listen("DAP server listening at: 127.0.0.1:41").is_none());
        assert!(parse_listen("nothing").is_none());
    }

    #[test]
    fn reasons() {
        assert_eq!(pause_reason("panic"), PauseReason::Exception);
        assert_eq!(pause_reason("function breakpoint"), PauseReason::Breakpoint);
        assert_eq!(pause_reason("goto"), PauseReason::Step);
        assert_eq!(pause_reason("whatever"), PauseReason::Pause);
        assert!(inside(Path::new("/r"), "/r/a.go"));
        assert!(!inside(Path::new("/r"), "/usr/local/go/x.go"));
        assert!(!inside(Path::new("/r"), "/r"));
    }
}
