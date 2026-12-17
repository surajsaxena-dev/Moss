//! The debug adapter of Node. It starts one program with the inspector of Node and talks to it
//! with the Chrome DevTools Protocol over a WebSocket.
//!
//! - Node listens only on 127.0.0.1, on a free port that it picks itself. The adapter connects
//!   only when the address that Node prints is exactly 127.0.0.1.
//! - The adapter removes the inspector flags from NODE_OPTIONS, so the program cannot open a
//!   second inspector.
//! - The program runs in its own process group. `stop` ends the whole group: SIGTERM, then
//!   SIGKILL after 2 s.
//! - Paths and values are raw here. The manager changes the paths to repo paths and masks the
//!   values.
//! - In the modes with watch, a small probe goes through the event loop every 500 ms. When it
//!   does not come back in 200 ms, the event loop is blocked: the adapter pauses the program
//!   for a moment, reads where it is, and lets it go on at once. The screens see only the stall
//!   (300 ms or more), not this pause.

use crate::proc::{self, Exit};
use crate::types::*;
use crate::util::{escape_regex, file_url_to_path, first_line, path_to_file_url};
use crate::ws::{self, WsReader, WsSender};
use enigma_core::{EngineError, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::ChildStdin;
use tokio::sync::{Notify, oneshot, watch};

const REQUEST_MS: u64 = 10_000;
const START_MS: u64 = 15_000;
const PROBE_EVERY_MS: u64 = 500;
/// The shortest stall that the screens see.
const STALL_MS: u64 = 300;
/// A probe with no answer after this time pauses the program for a moment to read where it is.
const LOOK_AFTER_MS: u64 = 200;
const STALL_GAP_MS: u128 = 2_000;
const STALL_FRAMES: usize = 20;
/// The lines that the inspector of Node prints. They are not output of the program.
const BANNERS: [&str; 4] = [
    "Debugger listening on",
    "For help, see:",
    "Debugger attached.",
    "Waiting for the debugger to disconnect...",
];
const WATCH_URL: &str = "moss-watch.js";
const METRICS_URL: &str = "moss-metrics.js";

/// The probe of the watch mode. The inspector answers between two statements, even when the
/// event loop is blocked, so the answer waits for a turn of the event loop (setImmediate). The
/// answer is the longest delay of the event loop since the last probe, in ms.
const PROBE: &str = r#"(() => {
  const g = globalThis;
  let h = g.__mossWatch;
  if (!h) {
    h = require('perf_hooks').monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    Object.defineProperty(g, '__mossWatch', { value: h, configurable: true });
  }
  return new Promise((resolve) => setImmediate(() => setTimeout(() => {
    const peak = Math.max(0, h.max / 1e6 - 10);
    h.reset();
    resolve(peak);
  }, 0)));
})()
//# sourceURL=moss-watch.js"#;

/// The collector of the runtime numbers. It loads once, on the first call, and counts the HTTP
/// requests from then on.
const METRICS: &str = r#"(() => {
  const g = globalThis;
  let m = g.__mossMetrics;
  if (!m) {
    const ph = require('perf_hooks');
    const h = ph.monitorEventLoopDelay({ resolution: 10 });
    h.enable();
    m = { ph, h, elu: undefined, gc: 0, gcLast: 0, at: null, requests: 0 };
    try {
      const obs = new ph.PerformanceObserver((list) => {
        for (const e of list.getEntries()) m.gc += e.duration;
      });
      obs.observe({ entryTypes: ['gc'] });
      m.obs = obs;
    } catch {}
    for (const name of ['http', 'https']) {
      try {
        const proto = require(name).Server.prototype;
        const emit = proto.emit;
        proto.emit = function (event, ...rest) {
          if (event === 'request') m.requests++;
          return emit.call(this, event, ...rest);
        };
      } catch {}
    }
    Object.defineProperty(g, '__mossMetrics', { value: m, configurable: true });
  }
  const now = m.ph.performance.now();
  const elu = m.ph.performance.eventLoopUtilization(m.elu);
  m.elu = m.ph.performance.eventLoopUtilization();
  const gcShare = m.at === null ? null : Math.min(1, Math.max(0, (m.gc - m.gcLast) / Math.max(1, now - m.at)));
  m.gcLast = m.gc;
  m.at = now;
  const ms = (ns) => Math.max(0, Math.round((ns / 1e6 - 10) * 100) / 100);
  const delay = m.h.max > 0
    ? { p50: ms(m.h.percentile(50)), p99: ms(m.h.percentile(99)), max: ms(m.h.max) }
    : null;
  m.h.reset();
  const mem = process.memoryUsage();
  const cpu = process.cpuUsage();
  return {
    loopDelayMs: delay,
    loopUse: Number.isFinite(elu.utilization) ? elu.utilization : 0,
    gcShare,
    heapMb: mem.heapUsed / 1048576,
    rssMb: mem.rss / 1048576,
    threads: null,
    requests: m.requests,
    cpuMs: (cpu.user + cpu.system) / 1000,
  };
})()
//# sourceURL=moss-metrics.js"#;

/// Only the first `n` items of a large array: the answer stays small.
const SLICE: &str = "function (n) {\n  const out = {};\n  for (let i = 0; i < n && i < this.length; i++) out[i] = this[i];\n  return out;\n}";

fn scope_name(kind: &str) -> String {
    match kind {
        "local" => "Local",
        "closure" => "Closure",
        "block" => "Block",
        "catch" => "Catch",
        "script" => "Script",
        "module" => "Module",
        "global" => "Global",
        "with" => "With",
        "eval" => "Eval",
        other => other,
    }
    .to_owned()
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PropertyPreview {
    #[serde(default)]
    name: String,
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    subtype: Option<String>,
    #[serde(default)]
    value: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ObjectPreview {
    #[serde(default)]
    overflow: bool,
    #[serde(default)]
    properties: Vec<PropertyPreview>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpObject {
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    subtype: Option<String>,
    #[serde(default)]
    class_name: Option<String>,
    #[serde(default)]
    value: Option<Value>,
    #[serde(default)]
    unserializable_value: Option<String>,
    #[serde(default)]
    description: Option<String>,
    #[serde(default)]
    object_id: Option<String>,
    #[serde(default)]
    preview: Option<ObjectPreview>,
    /// For an exception that pauses the program: whether the program catches it.
    #[serde(default)]
    uncaught: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpLocation {
    #[serde(default)]
    script_id: String,
    #[serde(default)]
    line_number: i64,
    #[serde(default)]
    column_number: Option<i64>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct CdpScope {
    #[serde(default, rename = "type")]
    kind: String,
    #[serde(default)]
    object: CdpObject,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpCallFrame {
    #[serde(default)]
    call_frame_id: String,
    #[serde(default)]
    function_name: String,
    #[serde(default)]
    location: CdpLocation,
    #[serde(default)]
    url: Option<String>,
    #[serde(default)]
    scope_chain: Vec<CdpScope>,
    #[serde(default, rename = "this")]
    this_object: Option<CdpObject>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpPaused {
    #[serde(default)]
    call_frames: Vec<CdpCallFrame>,
    #[serde(default)]
    reason: String,
    #[serde(default)]
    data: Option<CdpObject>,
    #[serde(default)]
    hit_breakpoints: Vec<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct CdpProperty {
    #[serde(default)]
    name: String,
    #[serde(default)]
    value: Option<CdpObject>,
    #[serde(default)]
    get: Option<Value>,
    #[serde(default)]
    set: Option<Value>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpProperties {
    #[serde(default)]
    result: Vec<CdpProperty>,
    #[serde(default)]
    internal_properties: Vec<CdpProperty>,
    #[serde(default)]
    private_properties: Vec<CdpProperty>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CdpEvaluation {
    #[serde(default)]
    result: Option<CdpObject>,
    #[serde(default)]
    exception_details: Option<ExceptionDetails>,
}

#[derive(Debug, Clone, Default, Deserialize)]
struct ExceptionDetails {
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    exception: Option<CdpObject>,
}

#[derive(Debug, Clone)]
struct RefEntry {
    object_id: String,
    subtype: Option<String>,
    description: Option<String>,
    /// The `this` of the frame, shown in the local scope.
    this_object: Option<CdpObject>,
}

fn decode<T: for<'de> Deserialize<'de> + Default>(v: Value) -> T {
    serde_json::from_value(v).unwrap_or_default()
}

fn ended_error() -> EngineError {
    EngineError::unavailable("The program ended.")
}

/// NODE_OPTIONS without the flags that open an inspector.
fn without_inspector(options: &str) -> String {
    let tokens: Vec<&str> = options.split_whitespace().collect();
    let mut out: Vec<&str> = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let t = tokens[i];
        i += 1;
        if !(t.starts_with("--inspect") || t.starts_with("--debug")) {
            out.push(t);
            continue;
        }
        // "--inspect-port 9229": the value goes too.
        if !t.contains('=') && (t.ends_with("-port") || t.ends_with("-publish-uid")) {
            i += 1;
        }
    }
    out.join(" ")
}

/// The port and the path of the inspector in a line of Node, or None when it is not on 127.0.0.1.
fn inspector_address(line: &str) -> Option<(u16, String)> {
    let at = line.find("Debugger listening on ")?;
    let url = line[at + "Debugger listening on ".len()..].split_whitespace().next()?;
    let rest = url.strip_prefix("ws://")?;
    let (host_port, path) = match rest.find('/') {
        Some(i) => (&rest[..i], &rest[i..]),
        None => (rest, "/"),
    };
    let (host, port) = host_port.rsplit_once(':')?;
    if host != "127.0.0.1" {
        return None;
    }
    Some((port.parse().ok()?, path.to_owned()))
}

/// Node names a script by its file URL, or by its path when it compiles TypeScript for
/// CommonJS. The pattern matches both.
fn url_pattern(file: &str) -> String {
    format!("^(?:{}|{})$", escape_regex(&path_to_file_url(file)), escape_regex(file))
}

/// The path of a script URL, or None for code with no file (node:, eval, wasm).
fn file_of(url: &str) -> Option<String> {
    if url.starts_with("file://") {
        return file_url_to_path(url);
    }
    if url.starts_with('/') { Some(url.to_owned()) } else { None }
}

/// A log message as a template literal: "{expr}" parts are evaluated, the rest stays text, and
/// "{{" and "}}" are braces. A part that fails prints its error, and the other parts still print.
fn template_of(message: &str) -> String {
    let chars: Vec<char> = message.chars().collect();
    let mut out = String::from("`");
    let mut i = 0;
    while i < chars.len() {
        let ch = chars[i];
        if (ch == '{' || ch == '}') && chars.get(i + 1) == Some(&ch) {
            out.push(ch);
            i += 2;
            continue;
        }
        if ch == '{' {
            let mut depth = 1;
            let mut j = i + 1;
            while j < chars.len() && depth > 0 {
                if chars[j] == '{' {
                    depth += 1;
                } else if chars[j] == '}' {
                    depth -= 1;
                }
                j += 1;
            }
            if depth == 0 && j - 1 > i + 1 {
                let expr: String = chars[i + 1..j - 1].iter().collect();
                out.push_str(&format!(
                    "${{(() => {{ try {{ return (\n{expr}\n); }} catch (e) {{ return '<' + e + '>'; }} }})()}}"
                ));
                i = j;
                continue;
            }
        }
        if ch == '`' || ch == '\\' || ch == '$' {
            out.push('\\');
        }
        out.push(ch);
        i += 1;
    }
    out.push('`');
    out
}

/// The condition that Node evaluates. A log point prints its message and returns false.
fn condition_of(bp: &SourceBreakpoint) -> Option<String> {
    let condition = bp.condition.as_deref().filter(|c| !c.trim().is_empty());
    let Some(message) = bp.log_message.as_deref().filter(|m| !m.is_empty()) else {
        return condition.map(str::to_owned);
    };
    let log = format!("(console.log({}), false)", template_of(message));
    Some(match condition {
        Some(c) => format!("({c}\n) ? {log} : false"),
        None => log,
    })
}

/// The first line of a function, without its body.
fn function_text(source: &str) -> String {
    let head = first_line(source);
    let text = match head.find('{') {
        Some(i) if i > 0 => head[..i].trim(),
        _ => head.trim(),
    };
    clip(if text.is_empty() { "function" } else { text }, 200)
}

fn js_number(v: &Value) -> String {
    match v {
        Value::Number(n) => {
            if let Some(i) = n.as_i64() {
                i.to_string()
            } else if let Some(f) = n.as_f64() {
                if f.fract() == 0.0 && f.abs() < 1e21 { format!("{}", f as i64) } else { f.to_string() }
            } else {
                n.to_string()
            }
        }
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

fn value_text(o: &CdpObject) -> String {
    match o.kind.as_str() {
        "string" => {
            let s = o.value.as_ref().and_then(Value::as_str).unwrap_or("");
            let cut: String = s.chars().take(VALUE_MAX).collect();
            clip(&serde_json::to_string(&cut).unwrap_or_default(), VALUE_MAX)
        }
        "number" | "bigint" => o
            .unserializable_value
            .clone()
            .or_else(|| o.description.clone())
            .unwrap_or_else(|| o.value.as_ref().map(js_number).unwrap_or_default()),
        "boolean" => o.value.as_ref().map(|v| v.to_string()).unwrap_or_default(),
        "undefined" => "undefined".to_owned(),
        "symbol" => clip(o.description.as_deref().unwrap_or("Symbol()"), VALUE_MAX),
        "function" => function_text(o.description.as_deref().unwrap_or("function")),
        _ => {
            if o.subtype.as_deref() == Some("null") {
                return "null".to_owned();
            }
            clip(
                &preview_text(o)
                    .or_else(|| o.description.clone())
                    .or_else(|| o.class_name.clone())
                    .unwrap_or_else(|| "Object".to_owned()),
                VALUE_MAX,
            )
        }
    }
}

/// One value of a preview: a string in quotes, an object by its kind ("Array(3)").
fn preview_value(p: &PropertyPreview) -> String {
    if p.kind == "string" {
        return serde_json::to_string(p.value.as_deref().unwrap_or("")).unwrap_or_default();
    }
    if p.kind == "function" {
        return "ƒ".to_owned();
    }
    if p.subtype.as_deref() == Some("null") {
        return "null".to_owned();
    }
    p.value.clone().unwrap_or_else(|| p.kind.clone())
}

/// A short text of an object from its preview, as in `{ id: "A-17", items: Array(3) }` or
/// `[1, 2, 3]`. None when the object has no preview (for example a Map, a Date).
fn preview_text(o: &CdpObject) -> Option<String> {
    let preview = o.preview.as_ref()?;
    let props = &preview.properties;
    let subtype = o.subtype.as_deref();
    if subtype.is_some() && subtype != Some("array") {
        return None;
    }
    let more = if preview.overflow { ", …" } else { "" };
    if subtype == Some("array") {
        let items: Vec<String> = props
            .iter()
            .filter(|p| !p.name.is_empty() && p.name.bytes().all(|b| b.is_ascii_digit()))
            .map(preview_value)
            .collect();
        return Some(format!("[{}{more}]", items.join(", ")));
    }
    let class = o.class_name.as_deref().filter(|c| *c != "Object");
    if class.is_some() && props.is_empty() {
        return None;
    }
    let inner: Vec<String> = props.iter().map(|p| format!("{}: {}", p.name, preview_value(p))).collect();
    let name = class.map(|c| format!("{c} ")).unwrap_or_default();
    Some(format!("{name}{{ {}{more} }}", inner.join(", ")).replace("{  }", "{}"))
}

fn type_of(o: &CdpObject) -> String {
    if o.subtype.as_deref() == Some("null") {
        return "null".to_owned();
    }
    if o.kind == "object" {
        return o.class_name.clone().unwrap_or_else(|| "Object".to_owned());
    }
    o.kind.clone()
}

/// The length of an array from its description ("Array(3)"), or None.
fn array_length(entry: &RefEntry) -> Option<usize> {
    if !matches!(entry.subtype.as_deref(), Some("array") | Some("typedarray")) {
        return None;
    }
    let d = entry.description.as_deref()?;
    let inner = d.strip_suffix(')')?;
    let open = inner.rfind('(')?;
    inner[open + 1..].parse().ok()
}

fn to_metrics(v: &Value) -> RuntimeMetrics {
    let num = |k: &str| v.get(k).and_then(Value::as_f64).filter(|f| f.is_finite());
    let delay = v.get("loopDelayMs").filter(|d| d.is_object()).and_then(|d| {
        Some(LoopDelay {
            p50: d.get("p50")?.as_f64()?,
            p99: d.get("p99")?.as_f64()?,
            max: d.get("max")?.as_f64()?,
        })
    });
    RuntimeMetrics {
        loop_delay_ms: delay,
        loop_use: num("loopUse"),
        gc_share: num("gcShare"),
        heap_mb: num("heapMb"),
        rss_mb: num("rssMb"),
        threads: None,
        requests: num("requests"),
        cpu_ms: num("cpuMs"),
    }
}

/// One WebSocket connection to the inspector: requests with a time limit, and events.
struct Cdp {
    sender: Arc<WsSender>,
    next: AtomicU64,
    pending: Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>,
    closed: AtomicBool,
}

impl Cdp {
    fn new(sender: Arc<WsSender>) -> Arc<Self> {
        Arc::new(Self { sender, next: AtomicU64::new(1), pending: Mutex::new(HashMap::new()), closed: AtomicBool::new(false) })
    }

    fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    fn pending(&self) -> MutexGuard<'_, HashMap<u64, oneshot::Sender<Result<Value>>>> {
        self.pending.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Give an answer to its request. Gives back the message when it is an event.
    fn answer(&self, message: &Value) -> bool {
        let Some(id) = message.get("id").and_then(Value::as_u64) else { return false };
        let tx = self.pending().remove(&id);
        if let Some(tx) = tx {
            let result = match message.get("error") {
                Some(e) => {
                    let text = e.get("message").and_then(Value::as_str).unwrap_or("The program refused the request.");
                    Err(EngineError::unavailable(text.chars().take(500).collect::<String>()))
                }
                None => Ok(message.get("result").cloned().unwrap_or_else(|| json!({}))),
            };
            let _ = tx.send(result);
        }
        true
    }

    async fn request(&self, method: &str, params: Value, timeout_ms: u64) -> Result<Value> {
        if self.is_closed() {
            return Err(ended_error());
        }
        let id = self.next.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending().insert(id, tx);
        let text = json!({ "id": id, "method": method, "params": params }).to_string();
        if self.sender.send_text(&text).await.is_err() {
            self.pending().remove(&id);
            return Err(EngineError::unavailable("The connection to the program failed."));
        }
        match tokio::time::timeout(Duration::from_millis(timeout_ms), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err(ended_error()),
            Err(_) => {
                self.pending().remove(&id);
                Err(EngineError::timeout(format!("The program did not answer {method} in time.")))
            }
        }
    }

    fn close(self: &Arc<Self>, reason: &str) {
        if self.closed.swap(true, Ordering::SeqCst) {
            return;
        }
        let drained: Vec<_> = self.pending().drain().collect();
        for (_, tx) in drained {
            let _ = tx.send(Err(EngineError::unavailable(reason.to_owned())));
        }
        let sender = self.sender.clone();
        tokio::spawn(async move { sender.close().await });
    }
}

/// A pause of the adapter itself, to read where a blocked event loop is.
struct InternalPause {
    frames: Option<Vec<StackFrame>>,
    wake: Arc<Notify>,
}

struct State {
    events: Option<Arc<dyn AdapterEvents>>,
    cdp: Option<Arc<Cdp>>,
    pid: u32,
    exit: Option<watch::Receiver<Option<Exit>>>,
    stdin: Option<Arc<tokio::sync::Mutex<ChildStdin>>>,
    readers: Vec<tokio::task::JoinHandle<()>>,
    watch: bool,
    stop_on_entry: bool,
    configured: bool,
    program: String,
    cwd_prefix: String,
    exception_mode: ExceptionMode,
    main_context: Option<i64>,
    /// Script ids to their URLs (the URL of a call frame is often empty).
    scripts: HashMap<String, String>,
    /// The breakpoint ids of the inspector, for each file.
    breakpoints: HashMap<String, Vec<String>>,
    /// The first pause ("Break on start") is still to come.
    entry: bool,
    paused: Option<CdpPaused>,
    frames: Option<Vec<StackFrame>>,
    call_frames: HashMap<i64, CdpCallFrame>,
    refs: HashMap<i64, RefEntry>,
    next_id: i64,
    /// The reason of the next pause, after a step or a pause command.
    expect: Option<PauseReason>,
    /// The resumes that the screens do not see (the first pause, the pauses of the watch).
    quiet_resumes: u32,
    /// Counts the pauses that the screens see.
    pause_count: u64,
    watching: bool,
    internal: Option<InternalPause>,
    /// A pause of the watch that did not come yet: it can still come later.
    stray_pause: bool,
    last_stall: Option<Instant>,
    /// The delays of the event loop since the last resume are not a stall.
    fresh_loop: bool,
    stderr_rest: String,
    address: Option<oneshot::Sender<Option<(u16, String)>>>,
}

impl State {
    fn new() -> Self {
        Self {
            events: None,
            cdp: None,
            pid: 0,
            exit: None,
            stdin: None,
            readers: Vec::new(),
            watch: false,
            stop_on_entry: false,
            configured: false,
            program: String::new(),
            cwd_prefix: String::new(),
            exception_mode: ExceptionMode::None,
            main_context: None,
            scripts: HashMap::new(),
            breakpoints: HashMap::new(),
            entry: true,
            paused: None,
            frames: None,
            call_frames: HashMap::new(),
            refs: HashMap::new(),
            next_id: 1,
            expect: None,
            quiet_resumes: 0,
            pause_count: 0,
            watching: false,
            internal: None,
            stray_pause: false,
            last_stall: None,
            fresh_loop: true,
            stderr_rest: String::new(),
            address: None,
        }
    }

    /// Frames and refs are valid only until the program goes on.
    fn clear_pause(&mut self) {
        self.paused = None;
        self.frames = None;
        self.call_frames.clear();
        self.refs.clear();
    }

    fn add_ref(&mut self, entry: RefEntry) -> i64 {
        let r = self.next_id;
        self.next_id += 1;
        self.refs.insert(r, entry);
        r
    }

    fn to_frame(&self, id: i64, cf: &CdpCallFrame) -> StackFrame {
        let url = self
            .scripts
            .get(&cf.location.script_id)
            .cloned()
            .or_else(|| cf.url.clone())
            .unwrap_or_default();
        let file = file_of(&url);
        StackFrame {
            id,
            name: if cf.function_name.is_empty() { "(anonymous)".to_owned() } else { cf.function_name.clone() },
            line: cf.location.line_number + 1,
            column: cf.location.column_number.unwrap_or(-1) + 1,
            internal: file.as_ref().is_none_or(|f| f.contains("/node_modules/")),
            file,
        }
    }

    /// True for a frame of a file of the repo (not of Node and not of node_modules).
    fn is_repo_frame(&self, cf: Option<&CdpCallFrame>) -> bool {
        let Some(cf) = cf else { return false };
        let Some(file) = self.to_frame(0, cf).file else { return false };
        if file.contains("/node_modules/") {
            return false;
        }
        file == self.program || file.starts_with(&self.cwd_prefix)
    }

    fn variable_of(&mut self, name: &str, o: &CdpObject) -> Variable {
        let reference = match (&o.object_id, o.kind.as_str()) {
            (Some(id), "object") if o.subtype.as_deref() != Some("null") => self.add_ref(RefEntry {
                object_id: id.clone(),
                subtype: o.subtype.clone(),
                description: o.description.clone(),
                this_object: None,
            }),
            _ => 0,
        };
        Variable { name: name.to_owned(), value: value_text(o), kind: Some(type_of(o)), reference }
    }
}

pub struct NodeAdapter {
    state: Mutex<State>,
    /// True when the program ended or stops: each method fails.
    gone: AtomicBool,
    ended_sent: AtomicBool,
}

enum Next {
    Nothing,
    Resume,
    Show(PauseReason, Option<String>),
}

impl NodeAdapter {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { state: Mutex::new(State::new()), gone: AtomicBool::new(false), ended_sent: AtomicBool::new(false) })
    }

    fn st(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn events(&self) -> Option<Arc<dyn AdapterEvents>> {
        self.st().events.clone()
    }

    /// The connection, or an error when the program ended.
    fn live(&self) -> Result<Arc<Cdp>> {
        let cdp = self.st().cdp.clone();
        match cdp {
            Some(c) if !self.gone.load(Ordering::SeqCst) && !c.is_closed() => Ok(c),
            _ => Err(ended_error()),
        }
    }

    pub async fn start(self: &Arc<Self>, launch: &Launch, events: Arc<dyn AdapterEvents>) -> Result<Option<u32>> {
        if self.st().pid != 0 {
            return Err(EngineError::conflict("This adapter runs a program already."));
        }
        let node = launch
            .tools
            .node
            .clone()
            .ok_or_else(|| EngineError::unavailable("Moss found no Node program on this computer."))?;
        let mut env = launch.env.clone();
        if let Some(o) = env.get("NODE_OPTIONS").cloned()
            && (o.contains("--inspect") || o.contains("--debug")) {
                env.insert("NODE_OPTIONS".to_owned(), without_inspector(&o));
            }
        let mut args = vec!["--inspect-brk=127.0.0.1:0".to_owned(), launch.program.clone()];
        args.extend(launch.args.iter().cloned());
        let cmd = proc::command(&node, &args, &launch.cwd, &env);
        let mut sp = proc::spawn(cmd, true).map_err(|e| EngineError::unavailable(format!("Node did not start: {e}")))?;
        let cwd = launch.cwd.to_string_lossy().into_owned();
        let (addr_tx, addr_rx) = oneshot::channel();
        {
            let mut st = self.st();
            st.events = Some(events);
            st.watch = launch.watch || launch.mode == Mode::Watch;
            st.stop_on_entry = launch.stop_on_entry;
            st.program = launch.program.clone();
            st.cwd_prefix = if cwd.ends_with('/') { cwd } else { format!("{cwd}/") };
            st.pid = sp.pid;
            st.exit = Some(sp.exit.clone());
            st.address = Some(addr_tx);
            if let Some(stdin) = sp.stdin.take() {
                st.stdin = Some(Arc::new(tokio::sync::Mutex::new(stdin)));
            }
        }
        if let Some(out) = sp.stdout.take() {
            let me = self.clone();
            let h = proc::read_text(out, move |t| me.output(Stream::Stdout, t));
            self.st().readers.push(h);
        }
        if let Some(err) = sp.stderr.take() {
            let me = self.clone();
            let h = proc::read_text(err, move |t| me.read_stderr(&t));
            self.st().readers.push(h);
        }
        let me = self.clone();
        let mut exit_rx = sp.exit.clone();
        tokio::spawn(async move {
            proc::wait_exit(&mut exit_rx, Duration::from_secs(60 * 60 * 24 * 365)).await;
            let exit = *exit_rx.borrow();
            me.on_exit(exit.unwrap_or(Exit { code: None, signal: None })).await;
        });

        let result = self.connect(addr_rx, sp.exit.clone()).await;
        if let Err(e) = result {
            self.stop().await;
            return Err(e);
        }
        Ok(Some(sp.pid))
    }

    async fn connect(self: &Arc<Self>, addr_rx: oneshot::Receiver<Option<(u16, String)>>, mut exit: watch::Receiver<Option<Exit>>) -> Result<()> {
        let started = Instant::now();
        let left = || Duration::from_millis(START_MS).saturating_sub(started.elapsed());
        let early = |e: Option<Exit>| {
            let how = match e {
                Some(Exit { signal: Some(s), .. }) => proc::signal_name(s),
                Some(Exit { code: Some(c), .. }) => format!("exit code {c}"),
                _ => "unknown end".to_owned(),
            };
            EngineError::unavailable(format!("The program ended before the debugger connected ({how})."))
        };
        let (port, path) = tokio::select! {
            r = tokio::time::timeout(left(), addr_rx) => match r {
                Err(_) => return Err(EngineError::timeout("Node did not start its inspector in time.")),
                Ok(Ok(Some(a))) => a,
                Ok(Ok(None)) | Ok(Err(_)) => {
                    return Err(if exit.borrow().is_some() {
                        early(*exit.borrow())
                    } else {
                        EngineError::denied("The inspector of Node listens on another address than 127.0.0.1. Moss does not connect to it.")
                    });
                }
            },
            _ = proc::wait_exit(&mut exit, left()) => return Err(early(*exit.borrow())),
        };
        let (sender, mut reader) = ws::connect(port, &path, left()).await?;
        let cdp = Cdp::new(sender);
        self.st().cdp = Some(cdp.clone());
        let me = self.clone();
        let c2 = cdp.clone();
        tokio::spawn(async move {
            while let Some(text) = reader_next(&mut reader).await {
                let Ok(message) = serde_json::from_str::<Value>(&text) else { continue };
                if c2.answer(&message) {
                    continue;
                }
                let Some(method) = message.get("method").and_then(Value::as_str) else { continue };
                me.on_event(method, message.get("params").cloned().unwrap_or_else(|| json!({})));
            }
            c2.close("The connection to the program closed.");
        });
        let (a, b) = tokio::join!(
            cdp.request("Runtime.enable", json!({}), REQUEST_MS),
            cdp.request("Debugger.enable", json!({}), REQUEST_MS)
        );
        a?;
        b?;
        // Node then tells when the program ended and waits for the debugger to go.
        let _ = cdp.request("NodeRuntime.notifyWhenWaitingForDisconnect", json!({ "enabled": true }), REQUEST_MS).await;
        Ok(())
    }

    fn output(&self, stream: Stream, text: String) {
        if self.ended_sent.load(Ordering::SeqCst) || text.is_empty() {
            return;
        }
        if let Some(ev) = self.events() {
            ev.output(stream, text);
        }
    }

    /// Send the error output on, without the lines of the inspector.
    fn read_stderr(&self, text: &str) {
        let mut address: Option<Option<(u16, String)>> = None;
        let mut out = String::new();
        {
            let mut st = self.st();
            let all = format!("{}{}", st.stderr_rest, text);
            let mut lines: Vec<&str> = all.split('\n').collect();
            let rest = lines.pop().unwrap_or("").to_owned();
            for raw in lines {
                let line = raw.strip_suffix('\r').unwrap_or(raw);
                if line.starts_with("Debugger listening on") {
                    address = Some(inspector_address(line));
                    continue;
                }
                if line.starts_with("Waiting for the debugger to disconnect") {
                    // The program ended. Node exits when the debugger goes.
                    if let Some(c) = st.cdp.clone() {
                        drop(st);
                        c.close("The program ended.");
                        st = self.st();
                    }
                    continue;
                }
                if BANNERS.iter().any(|b| line.starts_with(b)) {
                    continue;
                }
                out.push_str(raw);
                out.push('\n');
            }
            // A part of a line that can still become a line of the inspector waits for its end.
            if !rest.is_empty() && !BANNERS.iter().any(|b| b.starts_with(&rest) || rest.starts_with(b)) {
                out.push_str(&rest);
                st.stderr_rest.clear();
            } else {
                st.stderr_rest = rest;
            }
            if let Some(a) = address
                && let Some(tx) = st.address.take() {
                    let _ = tx.send(a);
                }
        }
        self.output(Stream::Stderr, out);
    }

    async fn on_exit(self: &Arc<Self>, exit: Exit) {
        if self.gone.load(Ordering::SeqCst) && self.ended_sent.load(Ordering::SeqCst) {
            return;
        }
        self.gone.store(true, Ordering::SeqCst);
        let (readers, tx) = {
            let mut st = self.st();
            st.watching = false;
            (std::mem::take(&mut st.readers), st.address.take())
        };
        if let Some(tx) = tx {
            let _ = tx.send(None);
        }
        // Output can still be in the pipes after the exit: wait for their end, at most 1 s.
        proc::join_all(readers, Duration::from_secs(1)).await;
        let rest = std::mem::take(&mut self.st().stderr_rest);
        if !rest.is_empty() && !BANNERS.iter().any(|b| rest.starts_with(b)) {
            self.output(Stream::Stderr, rest);
        }
        let cdp = {
            let mut st = self.st();
            st.clear_pause();
            st.cdp.clone()
        };
        if let Some(c) = cdp {
            c.close("The program ended.");
        }
        self.finish(exit.code, exit.signal_text());
    }

    /// Tell the manager that the program ended. This happens once.
    fn finish(&self, code: Option<i32>, message: Option<String>) {
        if self.ended_sent.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Some(ev) = self.events() {
            ev.ended(code, message);
        }
    }

    fn emit(&self, f: impl FnOnce(&dyn AdapterEvents)) {
        if self.ended_sent.load(Ordering::SeqCst) {
            return;
        }
        if let Some(ev) = self.events() {
            f(ev.as_ref());
        }
    }

    fn on_event(self: &Arc<Self>, method: &str, params: Value) {
        match method {
            "Debugger.scriptParsed" => {
                let id = params.get("scriptId").and_then(Value::as_str);
                let url = params.get("url").and_then(Value::as_str);
                if let (Some(id), Some(url)) = (id, url)
                    && !url.is_empty() {
                        self.st().scripts.insert(id.to_owned(), url.to_owned());
                    }
            }
            "Debugger.paused" => self.on_paused(decode::<CdpPaused>(params)),
            "Debugger.resumed" => self.on_resumed(),
            "Runtime.executionContextCreated" => {
                let ctx = params.get("context");
                let id = ctx.and_then(|c| c.get("id")).and_then(Value::as_i64);
                let default = ctx.and_then(|c| c.get("auxData")).and_then(|a| a.get("isDefault")).and_then(Value::as_bool);
                if let (Some(id), Some(true)) = (id, default) {
                    let mut st = self.st();
                    if st.main_context.is_none() {
                        st.main_context = Some(id);
                    }
                }
            }
            "Runtime.executionContextDestroyed" => {
                let id = params.get("executionContextId").and_then(Value::as_i64);
                let (is_main, cdp) = {
                    let st = self.st();
                    (id.is_some() && id == st.main_context, st.cdp.clone())
                };
                if let (true, Some(c)) = (is_main, cdp) {
                    c.close("The program ended.");
                }
            }
            "NodeRuntime.waitingForDisconnect" => {
                // The program ended. Node exits when the debugger goes.
                let cdp = self.st().cdp.clone();
                if let Some(c) = cdp {
                    c.close("The program ended.");
                }
            }
            _ => {}
        }
    }

    fn on_paused(self: &Arc<Self>, p: CdpPaused) {
        if p.call_frames.is_empty() {
            return;
        }
        let hit = !p.hit_breakpoints.is_empty();
        let exception = p.reason == "exception" || p.reason == "promiseRejection";
        let next = {
            let mut st = self.st();
            let mut next = Next::Nothing;
            let mut decided = false;
            if st.entry {
                // "Break on start" of --inspect-brk: the first statement of the program.
                st.entry = false;
                if !hit && !exception {
                    decided = true;
                    if st.stop_on_entry {
                        next = Next::Show(PauseReason::Entry, None);
                    } else {
                        next = Next::Resume;
                    }
                }
            }
            if !decided && !hit && !exception && st.expect.is_none() && (st.internal.is_some() || st.stray_pause) {
                // The pause of the watch: read where the program is, and go on at once.
                let frames: Vec<StackFrame> = p
                    .call_frames
                    .iter()
                    .filter(|cf| {
                        let url = st.scripts.get(&cf.location.script_id).map(String::as_str).unwrap_or("");
                        url != WATCH_URL && url != METRICS_URL
                    })
                    .take(STALL_FRAMES)
                    .map(|cf| st.to_frame(0, cf))
                    .collect();
                st.stray_pause = false;
                if let Some(i) = st.internal.as_mut() {
                    i.frames = Some(frames);
                    i.wake.notify_one();
                }
                decided = true;
                next = Next::Resume;
            }
            if !decided
                && exception
                && st.exception_mode == ExceptionMode::All
                && p.data.as_ref().and_then(|d| d.uncaught) != Some(true)
                && st.expect.is_none()
                && !st.is_repo_frame(p.call_frames.first())
            {
                // A caught exception in the code of Node or of a library: the program goes on.
                decided = true;
                next = Next::Resume;
            }
            if !decided {
                let reason = if hit {
                    PauseReason::Breakpoint
                } else if exception {
                    PauseReason::Exception
                } else {
                    st.expect.unwrap_or(PauseReason::Breakpoint)
                };
                st.expect = None;
                let text = exception.then(|| {
                    clip(first_line(p.data.as_ref().and_then(|d| d.description.as_deref()).unwrap_or("Exception")), VALUE_MAX)
                });
                next = Next::Show(reason, text);
            }
            if matches!(next, Next::Show(..)) {
                st.clear_pause();
                st.paused = Some(p);
                st.pause_count += 1;
            }
            next
        };
        match next {
            Next::Nothing => {}
            Next::Resume => self.resume_quietly(),
            Next::Show(reason, text) => {
                self.emit(|ev| {
                    ev.paused(PausedEvent { reason, thread_id: 1, all_threads: true, text, deadlock: None });
                });
            }
        }
    }

    fn resume_quietly(self: &Arc<Self>) {
        let cdp = {
            let mut st = self.st();
            let Some(c) = st.cdp.clone() else { return };
            st.quiet_resumes += 1;
            c
        };
        let me = self.clone();
        tokio::spawn(async move {
            if cdp.request("Debugger.resume", json!({}), REQUEST_MS).await.is_err() {
                let mut st = me.st();
                st.quiet_resumes = st.quiet_resumes.saturating_sub(1);
            }
        });
    }

    fn on_resumed(&self) {
        {
            let mut st = self.st();
            if st.quiet_resumes > 0 {
                st.quiet_resumes -= 1;
                return;
            }
            if st.paused.is_none() {
                return;
            }
            st.clear_pause();
            st.fresh_loop = true;
        }
        self.emit(|ev| ev.resumed(None));
    }

    fn paused_on(&self, thread_id: i64) -> Result<()> {
        if thread_id != 1 {
            return Err(EngineError::not_found("A Node program has one thread: 1."));
        }
        if self.st().paused.is_none() {
            return Err(EngineError::conflict("The program runs. Pause it first."));
        }
        Ok(())
    }

    pub async fn set_breakpoints(&self, file: &str, breakpoints: &[SourceBreakpoint]) -> Result<Vec<BreakpointResult>> {
        let cdp = self.live()?;
        let old = self.st().breakpoints.remove(file).unwrap_or_default();
        for id in old {
            let _ = cdp.request("Debugger.removeBreakpoint", json!({ "breakpointId": id }), REQUEST_MS).await;
        }
        let mut ids = Vec::new();
        let mut results = Vec::new();
        let url_regex = url_pattern(file);
        for bp in breakpoints {
            let mut params = json!({
                "urlRegex": url_regex,
                "lineNumber": bp.line.saturating_sub(1),
            });
            if let Some(c) = condition_of(bp) {
                params["condition"] = json!(c);
            }
            match cdp.request("Debugger.setBreakpointByUrl", params, REQUEST_MS).await {
                Ok(r) => {
                    if let Some(id) = r.get("breakpointId").and_then(Value::as_str) {
                        ids.push(id.to_owned());
                    }
                    let at = r.get("locations").and_then(Value::as_array).and_then(|a| a.first());
                    results.push(match at {
                        Some(loc) => BreakpointResult {
                            line: (loc.get("lineNumber").and_then(Value::as_u64).unwrap_or(0) + 1) as u32,
                            verified: true,
                            message: None,
                        },
                        None => BreakpointResult {
                            line: bp.line,
                            verified: false,
                            message: Some("Node has not loaded the file yet. The breakpoint binds when it loads.".to_owned()),
                        },
                    });
                }
                Err(e) => {
                    if self.gone.load(Ordering::SeqCst) || cdp.is_closed() {
                        return Err(ended_error());
                    }
                    results.push(BreakpointResult { line: bp.line, verified: false, message: Some(e.message) });
                }
            }
        }
        if !ids.is_empty() {
            self.st().breakpoints.insert(file.to_owned(), ids);
        }
        Ok(results)
    }

    /// With "all", a caught exception pauses only in a file of the repo, as in Python.
    pub async fn set_pause_on_exceptions(&self, mode: ExceptionMode) -> Result<()> {
        let cdp = self.live()?;
        cdp.request("Debugger.setPauseOnExceptions", json!({ "state": mode.as_str() }), REQUEST_MS).await?;
        self.st().exception_mode = mode;
        Ok(())
    }

    pub async fn configuration_done(self: &Arc<Self>) -> Result<()> {
        let cdp = self.live()?;
        {
            let mut st = self.st();
            if st.configured {
                return Ok(());
            }
            st.configured = true;
        }
        cdp.request("Runtime.runIfWaitingForDebugger", json!({}), REQUEST_MS).await?;
        let watch = self.st().watch;
        if watch {
            self.start_watch();
        }
        Ok(())
    }

    pub async fn threads(&self) -> Result<Vec<DebugThread>> {
        self.live()?;
        let paused = self.st().paused.is_some();
        Ok(vec![DebugThread {
            id: 1,
            name: "main".to_owned(),
            state: if paused { "paused" } else { "running" }.to_owned(),
            detail: None,
        }])
    }

    pub async fn stack(&self, thread_id: i64, levels: usize) -> Result<Vec<StackFrame>> {
        self.live()?;
        self.paused_on(thread_id)?;
        let mut st = self.st();
        if st.frames.is_none() {
            let call_frames = st.paused.as_ref().map(|p| p.call_frames.clone()).unwrap_or_default();
            let mut frames = Vec::new();
            for cf in call_frames {
                let id = st.next_id;
                st.next_id += 1;
                frames.push(st.to_frame(id, &cf));
                st.call_frames.insert(id, cf);
            }
            st.frames = Some(frames);
        }
        let frames = st.frames.clone().unwrap_or_default();
        Ok(if levels > 0 { frames.into_iter().take(levels).collect() } else { frames })
    }

    pub async fn scopes(&self, frame_id: i64) -> Result<Vec<Scope>> {
        self.live()?;
        let mut st = self.st();
        let Some(cf) = st.call_frames.get(&frame_id).cloned() else {
            return Err(EngineError::not_found("No frame has this id. Frames are valid until the program goes on."));
        };
        let mut out = Vec::new();
        for s in &cf.scope_chain {
            let Some(object_id) = s.object.object_id.clone() else { continue };
            let reference = st.add_ref(RefEntry {
                object_id,
                subtype: None,
                description: None,
                this_object: if s.kind == "local" { cf.this_object.clone() } else { None },
            });
            out.push(Scope { name: scope_name(&s.kind), reference, expensive: s.kind == "global" });
        }
        Ok(out)
    }

    pub async fn variables(&self, reference: i64, max: usize) -> Result<Vec<Variable>> {
        let cdp = self.live()?;
        let entry = self.st().refs.get(&reference).cloned();
        let Some(entry) = entry else {
            return Err(EngineError::not_found("No value has this ref. Refs are valid until the program goes on."));
        };
        let limit = if max == 0 { 100 } else { max.min(10_000) };
        let mut object_id = entry.object_id.clone();
        if let Some(len) = array_length(&entry)
            && len > limit {
                let r = cdp
                    .request(
                        "Runtime.callFunctionOn",
                        json!({ "objectId": object_id, "functionDeclaration": SLICE, "arguments": [{ "value": limit }], "silent": true }),
                        REQUEST_MS,
                    )
                    .await?;
                let r: CdpEvaluation = decode(r);
                if let Some(id) = r.result.and_then(|o| o.object_id) {
                    object_id = id;
                }
            }
        let props: CdpProperties = decode(
            cdp.request(
                "Runtime.getProperties",
                json!({ "objectId": object_id, "ownProperties": true, "generatePreview": true }),
                REQUEST_MS,
            )
            .await?,
        );
        let mut out = Vec::new();
        let mut st = self.st();
        if let Some(t) = entry.this_object.as_ref().filter(|t| t.kind != "undefined") {
            let v = st.variable_of("this", t);
            out.push(v);
        }
        for p in &props.result {
            if out.len() >= limit {
                break;
            }
            if p.name == "__proto__" {
                continue;
            }
            if let Some(v) = &p.value {
                let v = st.variable_of(&p.name, v);
                out.push(v);
            } else if p.get.is_some() || p.set.is_some() {
                out.push(Variable { name: p.name.clone(), value: "(accessor)".to_owned(), kind: None, reference: 0 });
            }
        }
        for p in &props.private_properties {
            if let (true, Some(v)) = (out.len() < limit, &p.value) {
                let v = st.variable_of(&p.name, v);
                out.push(v);
            }
        }
        for p in &props.internal_properties {
            if let (true, "[[Entries]]", Some(v)) = (out.len() < limit, p.name.as_str(), &p.value) {
                let v = st.variable_of(&p.name, v);
                out.push(v);
            }
        }
        Ok(out)
    }

    pub async fn evaluate(&self, frame_id: Option<i64>, expression: &str) -> Result<Variable> {
        let cdp = self.live()?;
        let mut params = json!({
            "expression": expression,
            "silent": true,
            "includeCommandLineAPI": true,
            "generatePreview": true,
        });
        let r = match frame_id {
            None => cdp.request("Runtime.evaluate", params, REQUEST_MS).await?,
            Some(id) => {
                let cf = self.st().call_frames.get(&id).cloned();
                let Some(cf) = cf else {
                    return Err(EngineError::not_found("No frame has this id. Frames are valid until the program goes on."));
                };
                params["callFrameId"] = json!(cf.call_frame_id);
                cdp.request("Debugger.evaluateOnCallFrame", params, REQUEST_MS).await?
            }
        };
        let r: CdpEvaluation = decode(r);
        match (&r.exception_details, &r.result) {
            (None, Some(res)) => Ok(self.st().variable_of(expression, res)),
            _ => {
                let d = r.exception_details.as_ref();
                let text = d
                    .and_then(|d| d.exception.as_ref().and_then(|e| e.description.clone()).or_else(|| d.text.clone()))
                    .unwrap_or_else(|| "The expression failed.".to_owned());
                Ok(Variable { name: expression.to_owned(), value: clip(first_line(&text), VALUE_MAX), kind: None, reference: 0 })
            }
        }
    }

    pub async fn cont(&self, _thread_id: Option<i64>) -> Result<()> {
        let cdp = self.live()?;
        {
            let mut st = self.st();
            if st.paused.is_none() {
                return Ok(());
            }
            st.expect = None;
        }
        self.go_on(&cdp, "Debugger.resume").await
    }

    pub async fn next(&self, thread_id: i64) -> Result<()> {
        self.step(thread_id, "Debugger.stepOver").await
    }

    pub async fn step_in(&self, thread_id: i64) -> Result<()> {
        self.step(thread_id, "Debugger.stepInto").await
    }

    pub async fn step_out(&self, thread_id: i64) -> Result<()> {
        self.step(thread_id, "Debugger.stepOut").await
    }

    async fn step(&self, thread_id: i64, method: &str) -> Result<()> {
        let cdp = self.live()?;
        self.paused_on(thread_id)?;
        self.st().expect = Some(PauseReason::Step);
        let r = self.go_on(&cdp, method).await;
        if r.is_err() {
            self.st().expect = None;
        }
        r
    }

    /// Let the program go on. When the program ends before the answer comes, the command did its
    /// work: it does not fail.
    async fn go_on(&self, cdp: &Arc<Cdp>, method: &str) -> Result<()> {
        match cdp.request(method, json!({}), REQUEST_MS).await {
            Ok(_) => Ok(()),
            Err(e) => {
                if !self.gone.load(Ordering::SeqCst) && !cdp.is_closed() {
                    Err(e)
                } else {
                    Ok(())
                }
            }
        }
    }

    pub async fn pause(&self, _thread_id: Option<i64>) -> Result<()> {
        let cdp = self.live()?;
        {
            let mut st = self.st();
            if st.paused.is_some() {
                return Ok(());
            }
            st.expect = Some(PauseReason::Pause);
            st.stray_pause = false;
        }
        let r = cdp.request("Debugger.pause", json!({}), REQUEST_MS).await;
        if r.is_err() {
            self.st().expect = None;
        }
        r.map(|_| ())
    }

    pub async fn input(&self, text: &str) -> Result<()> {
        if self.gone.load(Ordering::SeqCst) {
            return Err(ended_error());
        }
        let stdin = self.st().stdin.clone();
        let Some(stdin) = stdin else {
            return Err(EngineError::unavailable("The program does not read its input now."));
        };
        let line = if text.ends_with('\n') { text.to_owned() } else { format!("{text}\n") };
        let write = async {
            let mut w = stdin.lock().await;
            w.write_all(line.as_bytes()).await?;
            w.flush().await
        };
        match tokio::time::timeout(Duration::from_millis(REQUEST_MS), write).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(_)) => Err(EngineError::unavailable("The program closed its input.")),
            Err(_) => Err(EngineError::timeout("The program did not take the input in time.")),
        }
    }

    pub async fn deadlocks(&self) -> Result<Vec<Deadlock>> {
        // Node runs JavaScript on one thread with no locks.
        self.live()?;
        Ok(Vec::new())
    }

    pub async fn metrics(&self) -> Option<RuntimeMetrics> {
        let (cdp, paused) = {
            let st = self.st();
            (st.cdp.clone(), st.paused.is_some())
        };
        let cdp = cdp?;
        if self.gone.load(Ordering::SeqCst) || cdp.is_closed() || paused {
            return None;
        }
        let r = cdp
            .request(
                "Runtime.evaluate",
                json!({ "expression": METRICS, "includeCommandLineAPI": true, "returnByValue": true, "silent": true }),
                5_000,
            )
            .await
            .ok()?;
        let r: CdpEvaluation = decode(r);
        if r.exception_details.is_some() {
            return None;
        }
        let value = r.result?.value?;
        value.is_object().then(|| to_metrics(&value))
    }

    pub async fn stop(&self) {
        self.gone.store(true, Ordering::SeqCst);
        let (pid, exit, cdp) = {
            let mut st = self.st();
            st.watching = false;
            (st.pid, st.exit.clone(), st.cdp.clone())
        };
        if let Some(mut exit) = exit {
            if exit.borrow().is_none() && pid != 0 {
                proc::kill_group(pid, libc::SIGTERM);
                // A program that waits in the debugger can only exit when the debugger goes.
                if let Some(c) = &cdp {
                    c.close("The session stopped.");
                }
                if !proc::wait_exit(&mut exit, Duration::from_millis(2_000)).await {
                    proc::kill_group(pid, libc::SIGKILL);
                    proc::wait_exit(&mut exit, Duration::from_millis(2_000)).await;
                }
            }
            // The processes that the program started go with it.
            proc::kill_group(pid, libc::SIGKILL);
        }
        if let Some(c) = cdp {
            c.close("The session stopped.");
        }
    }

    // -----------------------------------------------------------------------------------------
    // The watch mode

    fn start_watch(self: &Arc<Self>) {
        {
            let mut st = self.st();
            if st.watching || self.gone.load(Ordering::SeqCst) {
                return;
            }
            st.watching = true;
        }
        let me = self.clone();
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_millis(PROBE_EVERY_MS)).await;
                if !me.st().watching || me.gone.load(Ordering::SeqCst) {
                    return;
                }
                me.probe().await;
            }
        });
    }

    /// Send one probe through the event loop. The stall is the longest delay of the event loop
    /// since the last probe, or the time that this probe waited.
    async fn probe(self: &Arc<Self>) {
        let (cdp, count, fresh) = {
            let mut st = self.st();
            let Some(cdp) = st.cdp.clone() else { return };
            if cdp.is_closed() || st.paused.is_some() || st.expect.is_some() || st.internal.is_some() {
                return;
            }
            let fresh = st.fresh_loop;
            st.fresh_loop = false;
            (cdp, st.pause_count, fresh)
        };
        let sent = Instant::now();
        let answered = Arc::new(AtomicBool::new(false));
        let late = {
            let me = self.clone();
            let cdp = cdp.clone();
            let answered = answered.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(LOOK_AFTER_MS)).await;
                {
                    let mut st = me.st();
                    if answered.load(Ordering::SeqCst)
                        || st.paused.is_some()
                        || st.pause_count != count
                        || st.expect.is_some()
                        || me.gone.load(Ordering::SeqCst)
                    {
                        return;
                    }
                    // The event loop is blocked: a short pause shows where.
                    st.internal = Some(InternalPause { frames: None, wake: Arc::new(Notify::new()) });
                }
                if cdp.request("Debugger.pause", json!({}), REQUEST_MS).await.is_err() {
                    me.st().internal = None;
                }
            })
        };
        let mut peak = 0.0f64;
        let r = cdp
            .request(
                "Runtime.evaluate",
                json!({
                    "expression": PROBE,
                    "includeCommandLineAPI": true,
                    "awaitPromise": true,
                    "returnByValue": true,
                    "silent": true,
                }),
                REQUEST_MS,
            )
            .await;
        answered.store(true, Ordering::SeqCst);
        late.abort();
        match r {
            Ok(v) => {
                let r: CdpEvaluation = decode(v);
                peak = r.result.and_then(|o| o.value).and_then(|v| v.as_f64()).unwrap_or(0.0);
            }
            Err(_) => {
                // No answer in 10 s: the event loop is still blocked.
                if self.gone.load(Ordering::SeqCst) || cdp.is_closed() {
                    return;
                }
            }
        }
        let waited = sent.elapsed().as_millis() as u64;
        // The timer above can set it while the probe waits.
        let wake = {
            let st = self.st();
            st.internal.as_ref().filter(|i| i.frames.is_none()).map(|i| i.wake.clone())
        };
        if let Some(w) = wake {
            // The pause comes before the answer as a rule. Wait a moment for it.
            let _ = tokio::time::timeout(Duration::from_millis(500), w.notified()).await;
        }
        let frames = {
            let mut st = self.st();
            match st.internal.take() {
                Some(i) => {
                    // A pause that did not come yet comes later, at the next statement: it goes on at once.
                    if i.frames.is_none() {
                        st.stray_pause = true;
                    }
                    i.frames
                }
                None => None,
            }
        };
        // A pause of the screens in the meantime is not a stall.
        let skip = {
            let st = self.st();
            self.gone.load(Ordering::SeqCst) || st.pause_count != count
        };
        if skip {
            return;
        }
        let ms = waited.max(if fresh { 0 } else { peak.round() as u64 });
        let due = {
            let mut st = self.st();
            let due = ms >= STALL_MS && st.last_stall.is_none_or(|t| t.elapsed().as_millis() >= STALL_GAP_MS);
            if due {
                st.last_stall = Some(Instant::now());
            }
            due
        };
        if due {
            self.emit(|ev| ev.stall(Stall { thread_id: 1, ms, frames: frames.unwrap_or_default() }));
        }
    }
}

async fn reader_next(reader: &mut WsReader) -> Option<String> {
    reader.next_message().await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inspector_flags_go() {
        assert_eq!(without_inspector("--max-old-space-size=100 --inspect=9229 --foo"), "--max-old-space-size=100 --foo");
        assert_eq!(without_inspector("--inspect-port 9229 --bar"), "--bar");
        assert_eq!(without_inspector("--require x"), "--require x");
    }

    #[test]
    fn address_must_be_loopback() {
        let ok = inspector_address("Debugger listening on ws://127.0.0.1:41234/abc-def").unwrap();
        assert_eq!(ok, (41234, "/abc-def".to_owned()));
        assert!(inspector_address("Debugger listening on ws://0.0.0.0:9229/x").is_none());
        assert!(inspector_address("Debugger listening on ws://evil.example:9229/x").is_none());
        assert!(inspector_address("something else").is_none());
    }

    #[test]
    fn log_message_becomes_a_template() {
        assert_eq!(template_of("a {{b}}"), "`a {b}`");
        let t = template_of("x={x+1}");
        assert!(t.starts_with("`x=${(() => { try { return (\nx+1\n); }"));
        assert_eq!(template_of("a`b$c\\"), "`a\\`b\\$c\\\\`");
        let bp = SourceBreakpoint { line: 1, condition: Some("i > 2".into()), log_message: Some("hi".into()) };
        assert_eq!(condition_of(&bp).unwrap(), "(i > 2\n) ? (console.log(`hi`), false) : false");
        let bp = SourceBreakpoint { line: 1, condition: None, log_message: None };
        assert!(condition_of(&bp).is_none());
    }

    fn obj(v: Value) -> CdpObject {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn values_read_like_the_sketch() {
        assert_eq!(value_text(&obj(json!({"type":"string","value":"A-17"}))), "\"A-17\"");
        assert_eq!(value_text(&obj(json!({"type":"number","value":3,"description":"3"}))), "3");
        assert_eq!(value_text(&obj(json!({"type":"number","unserializableValue":"NaN"}))), "NaN");
        assert_eq!(value_text(&obj(json!({"type":"object","subtype":"null","value":null}))), "null");
        assert_eq!(value_text(&obj(json!({"type":"function","description":"function add(a, b) {\n  return a + b;\n}"}))), "function add(a, b)");
        let o = obj(json!({
            "type":"object","className":"Object","description":"Object",
            "preview":{"overflow":false,"properties":[
                {"name":"id","type":"string","value":"A-17"},
                {"name":"items","type":"object","value":"Array(3)"}]}
        }));
        assert_eq!(value_text(&o), "{ id: \"A-17\", items: Array(3) }");
        let a = obj(json!({
            "type":"object","subtype":"array","className":"Array","description":"Array(2)",
            "preview":{"overflow":true,"properties":[
                {"name":"0","type":"number","value":"1"},{"name":"1","type":"number","value":"2"}]}
        }));
        assert_eq!(value_text(&a), "[1, 2, …]");
    }

    #[test]
    fn script_urls() {
        assert_eq!(file_of("file:///a%20b/x.js").as_deref(), Some("/a b/x.js"));
        assert_eq!(file_of("node:fs"), None);
        assert_eq!(file_of("/abs/x.js").as_deref(), Some("/abs/x.js"));
        let re = url_pattern("/a b/x.js");
        assert_eq!(re, "^(?:file:///a%20b/x\\.js|/a b/x\\.js)$");
    }
}
