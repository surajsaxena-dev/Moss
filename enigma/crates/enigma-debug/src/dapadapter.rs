//! A debugger behind the Debug Adapter Protocol: Delve for Go (`go.rs` starts it), or the adapter of an
//! extension, which the process of the extensions holds (`types::Given`).
//!
//! - Paths are absolute. The manager changes them to repo paths and masks the values.
//! - An adapter answers "launch" when the program runs. Some do that only after "configurationDone", so
//!   the start waits for the event "initialized", and the answer can come later.

use crate::dap::{DapClient, REQUEST_MS};
use crate::go::{self, Delve};
use crate::proc;
use crate::types::*;
use enigma_core::{EngineError, Result};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;
use tokio::sync::{Notify, mpsc};
use tokio::time::Instant;

const START_MS: u64 = 60_000;
/// The manager gives up after 90 s: an adapter of an extension gets most of them.
const START_GIVEN_MS: u64 = 85_000;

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

#[derive(Default)]
pub(crate) struct State {
    cwd: PathBuf,
    launched: bool,
    events: Option<Arc<dyn AdapterEvents>>,
    client: Option<Arc<DapClient>>,
    /// What the adapter can do. None until it said it.
    capabilities: Option<Value>,
    /// The program ran before this run: the end of the run leaves it alone.
    attached: bool,
    paused: bool,
    last_stop: Option<PausedEvent>,
    pub(crate) exit_code: Option<i32>,
    threads: Option<usize>,
    /// While one of these is true, `start` or `stop` reports the end itself.
    pub(crate) starting: bool,
    pub(crate) stopping: bool,
    pub(crate) delve: Delve,
}

pub struct DapAdapter {
    /// What the messages call it.
    name: &'static str,
    state: Mutex<State>,
    pub(crate) done: AtomicBool,
    initialized: Notify,
}

impl DapAdapter {
    fn make(name: &'static str) -> Arc<Self> {
        Arc::new(Self {
            name,
            state: Mutex::new(State { starting: true, ..Default::default() }),
            done: AtomicBool::new(false),
            initialized: Notify::new(),
        })
    }

    /// Delve: `start` starts it.
    pub fn delve() -> Arc<Self> {
        Self::make("Delve")
    }

    /// The adapter of an extension. What it says shows at once, also before `start`: the output of a build.
    pub fn given(to: mpsc::UnboundedSender<Value>, from: mpsc::UnboundedReceiver<Value>, cwd: PathBuf, events: Arc<dyn AdapterEvents>) -> Arc<Self> {
        let me = Self::make("The debugger");
        let (on_event, on_close) = me.ears();
        let client = DapClient::over(to, from, on_event, on_close);
        {
            let mut st = me.st();
            st.cwd = cwd;
            st.events = Some(events);
            st.client = Some(client);
        }
        me
    }

    /// What hears the adapter. It does not keep this run alive.
    fn ears(self: &Arc<Self>) -> (impl Fn(String, Value) + Send + Sync + 'static, impl Fn(String) + Send + Sync + 'static) {
        let (a, b) = (Arc::downgrade(self), Arc::downgrade(self));
        let on_event = move |event: String, body: Value| {
            if let Some(me) = a.upgrade() {
                if event == "initialized" {
                    me.initialized.notify_one();
                }
                me.on_event(&event, &body);
            }
        };
        let on_close = move |_reason: String| {
            if let Some(me) = b.upgrade() {
                me.on_closed();
            }
        };
        (on_event, on_close)
    }

    pub(crate) fn st(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn events(&self) -> Option<Arc<dyn AdapterEvents>> {
        self.st().events.clone()
    }

    /// Start the program. Gives the process when it is one of Moss.
    pub async fn start(self: &Arc<Self>, launch: &Launch, events: Arc<dyn AdapterEvents>) -> Result<Option<u32>> {
        {
            let mut st = self.st();
            if st.launched {
                return Err(EngineError::conflict("This adapter started a program already."));
            }
            st.launched = true;
            st.cwd = launch.cwd.clone();
            st.events = Some(events);
        }
        match self.start_inner(launch).await {
            Ok(()) => {
                let mut st = self.st();
                st.starting = false;
                Ok(Some(st.delve.pid).filter(|p| *p != 0))
            }
            Err(e) => {
                self.shutdown().await;
                let code = self.st().exit_code;
                self.finish(code, Some(e.message.clone()));
                Err(e)
            }
        }
    }

    async fn start_inner(self: &Arc<Self>, launch: &Launch) -> Result<()> {
        let end = Instant::now() + Duration::from_millis(if launch.given.is_some() { START_GIVEN_MS } else { START_MS });
        let left = || end.saturating_duration_since(Instant::now());
        let (id, request, arguments) = match &launch.given {
            Some(config) => {
                let request = if config["request"] == "attach" { "attach" } else { "launch" };
                (config["type"].as_str().unwrap_or("").to_owned(), request, config.clone())
            }
            None => {
                let port = self.spawn_delve(launch, left()).await?;
                let (on_event, on_close) = self.ears();
                let client = DapClient::connect(port, left(), on_event, on_close).await?;
                self.st().client = Some(client);
                ("go".to_owned(), "launch", go::launch_arguments(launch))
            }
        };
        let client = self.alive()?;
        let caps = client
            .request(
                "initialize",
                Some(json!({
                    "clientID": "moss",
                    "clientName": "Moss",
                    "adapterID": id,
                    "locale": "en",
                    "linesStartAt1": true,
                    "columnsStartAt1": true,
                    "pathFormat": "path",
                    "supportsVariableType": true,
                    // The process of the extensions opens the terminal and starts the other program.
                    "supportsRunInTerminalRequest": launch.given.is_some(),
                    "supportsStartDebuggingRequest": launch.given.is_some(),
                })),
                left().as_millis() as u64,
            )
            .await?;
        {
            let mut st = self.st();
            st.capabilities = Some(caps);
            st.attached = request == "attach";
        }
        let (_, mut answer) = client.begin(request, Some(arguments)).await?;
        let gone = || EngineError::unavailable("The connection to the debug adapter closed.");
        let mut answered = false;
        loop {
            tokio::select! {
                _ = self.initialized.notified() => break,
                r = &mut answer, if !answered => {
                    r.map_err(|_| gone())??;
                    answered = true;
                }
                _ = tokio::time::sleep_until(end) => return Err(EngineError::timeout(format!("{} did not get ready in time.", self.name))),
            }
        }
        if !answered {
            let me = Arc::downgrade(self);
            tokio::spawn(async move {
                if let Ok(Err(e)) = answer.await
                    && let Some(me) = me.upgrade()
                {
                    me.end(None, Some(e.message)).await;
                }
            });
        }
        Ok(())
    }

    pub(crate) fn output(&self, stream: Stream, text: String) {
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
        match &self.st().client {
            None => Err(EngineError::unavailable("The program has not started.")),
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
        // What an adapter offers differs. Delve stops on panics and fatal errors itself, and offers few, often none.
        let offered: Vec<(String, bool)> = self
            .st()
            .capabilities
            .as_ref()
            .and_then(|c| c["exceptionBreakpointFilters"].as_array())
            .map(|a| a.iter().filter_map(|f| Some((f["filter"].as_str()?.to_owned(), f["default"] == true))).collect())
            .unwrap_or_default();
        let filters: Vec<String> = offered
            .into_iter()
            .filter(|(f, first)| match mode {
                ExceptionMode::None => false,
                ExceptionMode::All => true,
                ExceptionMode::Uncaught => *first || ["uncaught", "panic", "fatal"].iter().any(|w| f.to_ascii_lowercase().contains(w)),
            })
            .map(|(f, _)| f)
            .collect();
        client.request("setExceptionBreakpoints", Some(json!({ "filters": filters })), REQUEST_MS).await.map(|_| ())
    }

    pub async fn configuration_done(&self) -> Result<()> {
        let client = self.alive()?;
        // The request is one that an adapter may not have: it then started the program already.
        let has = self.st().capabilities.as_ref().is_some_and(|c| c["supportsConfigurationDoneRequest"] == true);
        if !has && self.st().delve.pid == 0 {
            return Ok(());
        }
        client.request("configurationDone", Some(json!({})), REQUEST_MS).await.map(|_| ())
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
        self.st().threads = Some(out.len());
        Ok(out)
    }

    pub async fn stack(&self, thread_id: i64, levels: usize) -> Result<Vec<StackFrame>> {
        let client = self.alive()?;
        let body = client
            .request("stackTrace", Some(json!({ "threadId": thread_id, "startFrame": 0, "levels": levels })), REQUEST_MS)
            .await?;
        let cwd = self.st().cwd.clone();
        Ok(body
            .get("stackFrames")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .map(|f| {
                        let source = f.get("source").cloned().unwrap_or_else(|| json!({}));
                        let file = source.get("path").and_then(Value::as_str).filter(|p| Path::new(p).is_absolute()).map(str::to_owned);
                        // The code of a runtime, of a toolchain and of modules is outside the folder of the repo.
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
        // An adapter wants the number of a thread that it has. The "stopped" event follows.
        let thread = match thread_id {
            Some(t) => t,
            None => self.threads().await.ok().and_then(|l| l.first().map(|t| t.id)).unwrap_or(1),
        };
        client.request("pause", Some(json!({ "threadId": thread })), REQUEST_MS).await.map(|_| ())
    }

    pub async fn input(&self, _text: &str) -> Result<()> {
        self.alive()?;
        // The input of an adapter is not the input of the program.
        Err(EngineError::unavailable("Input to this program needs a terminal."))
    }

    pub async fn deadlocks(&self) -> Result<Vec<Deadlock>> {
        self.alive()?;
        // Go finds a deadlock of all goroutines itself: Delve shows it as an exception.
        Ok(Vec::new())
    }

    pub async fn metrics(&self) -> Option<RuntimeMetrics> {
        self.alive().ok()?;
        let threads = self.st().threads.map(|n| n as f64);
        Some(RuntimeMetrics { threads, ..Default::default() })
    }

    pub async fn stop(&self) {
        self.shutdown().await;
        let code = self.st().exit_code;
        self.finish(code, None);
    }

    /// Tell the adapter to end the program, and close the connection.
    async fn shutdown(&self) {
        let (client, talks, attached) = {
            let mut st = self.st();
            st.stopping = true;
            (st.client.clone(), st.capabilities.is_some(), st.attached)
        };
        if let Some(c) = client.filter(|c| !c.is_closed()) {
            if talks {
                let _ = c.request("disconnect", Some(json!({ "terminateDebuggee": !attached })), 2_000).await;
            }
            c.close("Moss stopped the program.");
        }
        let (pid, exit) = {
            let st = self.st();
            (st.delve.pid, st.delve.exit.clone())
        };
        if let Some(mut exit) = exit {
            proc::terminate(pid, &mut exit, Duration::from_secs(2)).await;
        }
    }

    /// The program ended. Delve stays up after it, so Moss stops Delve too.
    async fn end(&self, exit_code: Option<i32>, message: Option<String>) {
        self.finish(exit_code, message);
        self.shutdown().await;
    }

    pub(crate) fn close(&self, reason: &str) {
        if let Some(c) = self.st().client.clone() {
            c.close(reason);
        }
    }

    fn on_closed(&self) {
        let skip = {
            let st = self.st();
            self.done.load(Ordering::SeqCst) || st.starting || st.stopping
        };
        if skip {
            return;
        }
        let code = self.st().exit_code;
        self.finish(code, code.is_none().then(|| format!("{} closed the connection.", self.name)));
        self.kill_delve();
    }

    pub(crate) fn finish(&self, exit_code: Option<i32>, message: Option<String>) {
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
