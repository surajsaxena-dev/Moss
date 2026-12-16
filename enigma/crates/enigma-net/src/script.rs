//! `net.script`: the scripts of Pulse, in QuickJS.
//!
//! A pre-request script sets a request up before it goes; a post-response script
//! tests the answer, draws it and keeps values. This is a port of
//! `workers/script.mts` of Rumi (the script `script_boot.qjs` is the same code,
//! with the changes that QuickJS needs).
//!
//! The wall around a script:
//! - Each run has its own runtime and its own context. The context gets no
//!   host object: no function of Enigma, no module, no timer. Enigma gives it
//!   one JSON text, and reads one JSON text back.
//! - No code from strings (`eval`, `Function`, and the constructors of async and
//!   generator functions), no WebAssembly. A source that asks for a module
//!   (`import(`, `require(`) is refused before it runs.
//! - No timers, no fetch, no file, no network, no process.
//! - All the scripts of one run stop after one second (an interrupt handler of
//!   the engine; the stop cannot be caught by the script), and the heap is 64 MB.
//! - A script never sees a secret: the request has {{secret:name}} names, and
//!   `pulse.sign` gives a placeholder that Enigma fills when it sends.
//! - The global `pm` gives the common words of scripts copied from other API
//!   tools, on top of the same values, request, answer and tests.

use crate::Net;
use crate::mask::Masker;
use crate::send::MAX_BODY_BYTES;
use crate::vault::valid_name;
use enigma_core::repos::valid_id;
use enigma_core::{Ctx, EngineError, Registry, Result};
use rquickjs::allocator::{Allocator, RustAllocator};
use rquickjs::context::intrinsic;
use rquickjs::{Context, Runtime};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// The limits of the scripts.
pub const MEMORY_BYTES: usize = 64 * 1024 * 1024;
/// The time of all the sources of one run.
pub const TIME_MS: u64 = 1000;
/// The most runs at the same time.
pub const PARALLEL: usize = 2;
/// The most code of one source (64 KB) and of all the sources of a run.
const MAX_SOURCE: usize = 64 * 1024;
const MAX_VALUES: usize = 300;
/// The most text that a run gives back.
const MAX_OUT: usize = 2 * 1024 * 1024;
/// The time to read the results after the scripts stopped (ms).
const FINISH_MS: u64 = 150;
/// The ids that crypto.randomUUID() gives, made before the run.
const UUIDS: usize = 64;

const BOOT: &str = include_str!("script_boot.qjs");

#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ScriptSource {
    pub level: Level,
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    Collection,
    Version,
    Request,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Collection => "collection",
            Level::Version => "version",
            Level::Request => "request",
        }
    }
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Pre,
    Post,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ScriptRequest {
    pub method: String,
    pub url: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ScriptResponse {
    pub status: u32,
    pub status_text: String,
    pub headers: Vec<(String, String)>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body: Option<String>,
    pub time: f64,
    pub bytes: u64,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CallArgs {
    repo_id: String,
    phase: Phase,
    sources: Vec<ScriptSource>,
    request: ScriptRequest,
    #[serde(default)]
    response: Option<ScriptResponse>,
    values: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TestOut {
    pub name: String,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub ms: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SaveOut {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct SignOut {
    pub alg: String,
    pub secret: String,
    pub data: String,
    pub encoding: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ErrorOut {
    pub level: String,
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScriptOutput {
    pub values: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request: Option<ScriptRequest>,
    pub tests: Vec<TestOut>,
    pub logs: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub visual: Option<Value>,
    pub saves: Vec<SaveOut>,
    pub signs: Vec<SignOut>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<ErrorOut>,
    pub ms: u64,
}

/// The input of one run.
#[derive(Debug, Clone)]
pub struct RunInput {
    pub phase: Phase,
    pub sources: Vec<ScriptSource>,
    pub request: ScriptRequest,
    pub response: Option<ScriptResponse>,
    pub values: BTreeMap<String, String>,
    /// The time of all the sources together.
    pub time: Duration,
}

/// What the run of the JS side gives back as one JSON text.
#[derive(Deserialize)]
struct RawOut {
    values: BTreeMap<String, String>,
    request: Option<ScriptRequest>,
    tests: Vec<TestOut>,
    logs: Vec<String>,
    visual: Option<Value>,
    saves: Vec<SaveOut>,
    signs: Vec<SignOut>,
    error: Option<RawError>,
}

#[derive(Deserialize)]
struct RawError {
    index: i64,
    message: String,
    #[serde(default)]
    line: Option<u32>,
}

/// A source that asks for a module, as the regular expression of Rumi saw it:
/// `\bimport\s*\(`, `^\s*import\s[\w*{]` (each line) and `\brequire\s*\(`.
fn asks_for_module(text: &str) -> bool {
    let is_w = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let boundary = |i: usize| i == 0 || !text[..i].chars().next_back().is_some_and(is_w);
    for (i, _) in text.match_indices("import") {
        let rest = &text[i + 6..];
        if boundary(i) && rest.trim_start_matches(char::is_whitespace).starts_with('(') {
            return true;
        }
        let prefix = &text[..i];
        let trimmed = prefix.trim_end_matches(char::is_whitespace);
        let at_line_start = trimmed.is_empty() || prefix[trimmed.len()..].contains(['\n', '\r', '\u{2028}', '\u{2029}']);
        if at_line_start {
            let mut it = rest.chars();
            if it.next().is_some_and(char::is_whitespace) && it.next().is_some_and(|c| is_w(c) || c == '*' || c == '{') {
                return true;
            }
        }
    }
    text.match_indices("require").any(|(i, _)| boundary(i) && text[i + 7..].trim_start_matches(char::is_whitespace).starts_with('('))
}

fn uuids() -> Vec<String> {
    (0..UUIDS)
        .map(|_| {
            let mut b: [u8; 16] = enigma_core::store::random_bytes();
            b[6] = (b[6] & 0x0f) | 0x40;
            b[8] = (b[8] & 0x3f) | 0x80;
            let h: String = b.iter().map(|x| format!("{x:02x}")).collect();
            format!("{}-{}-{}-{}-{}", &h[0..8], &h[8..12], &h[12..16], &h[16..20], &h[20..32])
        })
        .collect()
}

/// Why a run did not give a result.
#[derive(Debug)]
pub enum RunError {
    /// The scripts used more than 64 MB.
    Memory,
    /// The scripts gave back a result that Enigma does not take.
    Result,
    /// The engine did not start.
    Engine,
}

fn is_out_of_memory(text: &str) -> bool {
    text.starts_with("InternalError: out of memory")
}

/// What the allocator of a run knows: the bytes in use, and whether a request for memory was refused.
#[derive(Default)]
struct HeapState {
    used: AtomicUsize,
    refused: AtomicBool,
}

/// The allocator of a run: the Rust allocator, with a limit. A request over the limit gets no memory
/// (the engine throws "out of memory" in the script), and the run notes it, so that the run ends with
/// the error of the limits however the script handles the error of the engine.
struct LimitedHeap {
    inner: RustAllocator,
    state: Arc<HeapState>,
    limit: usize,
}

impl LimitedHeap {
    fn room(&self, size: usize, giving_back: usize) -> bool {
        let used = self.state.used.load(Ordering::Relaxed);
        let ok = used.saturating_sub(giving_back).checked_add(size).is_some_and(|total| total <= self.limit);
        if !ok {
            self.state.refused.store(true, Ordering::Relaxed);
        }
        ok
    }
}

// SAFETY: every call goes to the Rust allocator of the engine bindings, which keeps the size in a header
// before the memory. This type only counts, and refuses a request that is over the limit (a null pointer).
unsafe impl Allocator for LimitedHeap {
    fn alloc(&mut self, size: usize) -> *mut u8 {
        if !self.room(size, 0) {
            return std::ptr::null_mut();
        }
        let p = self.inner.alloc(size);
        if !p.is_null() {
            // SAFETY: `p` came from the allocator of the inner type just now.
            self.state.used.fetch_add(unsafe { RustAllocator::usable_size(p) }, Ordering::Relaxed);
        }
        p
    }

    fn calloc(&mut self, count: usize, size: usize) -> *mut u8 {
        let Some(total) = count.checked_mul(size) else {
            self.state.refused.store(true, Ordering::Relaxed);
            return std::ptr::null_mut();
        };
        if !self.room(total, 0) {
            return std::ptr::null_mut();
        }
        let p = self.inner.calloc(count, size);
        if !p.is_null() {
            // SAFETY: `p` came from the allocator of the inner type just now.
            self.state.used.fetch_add(unsafe { RustAllocator::usable_size(p) }, Ordering::Relaxed);
        }
        p
    }

    unsafe fn dealloc(&mut self, ptr: *mut u8) {
        // SAFETY: the caller gives a pointer that this allocator gave.
        unsafe {
            self.state.used.fetch_sub(RustAllocator::usable_size(ptr), Ordering::Relaxed);
            self.inner.dealloc(ptr);
        }
    }

    unsafe fn realloc(&mut self, ptr: *mut u8, new_size: usize) -> *mut u8 {
        // SAFETY: the caller gives a pointer that this allocator gave.
        let old = unsafe { RustAllocator::usable_size(ptr) };
        if !self.room(new_size, old) {
            return std::ptr::null_mut();
        }
        // SAFETY: as above.
        let p = unsafe { self.inner.realloc(ptr, new_size) };
        if !p.is_null() {
            // SAFETY: `p` came from the allocator of the inner type just now.
            let now = unsafe { RustAllocator::usable_size(p) };
            self.state.used.fetch_sub(old, Ordering::Relaxed);
            self.state.used.fetch_add(now, Ordering::Relaxed);
        }
        p
    }

    unsafe fn usable_size(ptr: *mut u8) -> usize {
        // SAFETY: the caller gives a pointer that this allocator gave.
        unsafe { RustAllocator::usable_size(ptr) }
    }
}

/// Run the sources of one phase in a new context. The answer is plain data.
pub fn run_scripts(input: RunInput) -> std::result::Result<ScriptOutput, RunError> {
    let started = Instant::now();
    let budget = input.time.clamp(Duration::from_millis(50), Duration::from_millis(3000));
    let heap = Arc::new(HeapState::default());
    let runtime = Runtime::new_with_alloc(LimitedHeap { inner: RustAllocator, state: heap.clone(), limit: MEMORY_BYTES })
        .map_err(|_| if heap.refused.load(Ordering::Relaxed) { RunError::Memory } else { RunError::Engine })?;
    runtime.set_max_stack_size(512 * 1024);
    // One deadline for all the sources. It moves a little only to read the results after a stop.
    let deadline = Arc::new(AtomicU64::new(budget.as_nanos() as u64));
    let timed_out = Arc::new(AtomicBool::new(false));
    {
        let (deadline, timed_out) = (deadline.clone(), timed_out.clone());
        runtime.set_interrupt_handler(Some(Box::new(move || {
            if started.elapsed().as_nanos() as u64 > deadline.load(Ordering::Relaxed) {
                timed_out.store(true, Ordering::Relaxed);
                true
            } else {
                false
            }
        })));
    }
    // Only what a script needs. No Eval for the scripts: the engine compiles, and the boot code closes
    // the ways to compile a string. No WeakRef, no Performance, no DOMException.
    let context = Context::builder()
        .with::<intrinsic::Date>()
        .with::<intrinsic::Eval>()
        .with::<intrinsic::RegExpCompiler>()
        .with::<intrinsic::RegExp>()
        .with::<intrinsic::Json>()
        .with::<intrinsic::Proxy>()
        .with::<intrinsic::MapSet>()
        .with::<intrinsic::TypedArrays>()
        .with::<intrinsic::Promise>()
        .build(&runtime)
        .map_err(|_| RunError::Engine)?;

    let boot = BOOT.replace("@MAX_OUT@", &MAX_OUT.to_string());
    let input_text = json!({
        "phase": input.phase,
        "request": input.request,
        "response": input.response,
        "values": input.values,
        "uuids": uuids(),
        "uuidCount": UUIDS,
    })
    .to_string();

    let mut error: Option<ErrorOut> = None;
    let eval = |ctx: &rquickjs::Ctx<'_>, code: &str, name: &str| -> rquickjs::Result<()> {
        let mut options = rquickjs::context::EvalOptions::default();
        options.filename = Some(name.to_owned());
        ctx.eval_with_options::<rquickjs::Value<'_>, _>(code, options).map(|_| ())
    };
    let booted = context.with(|ctx| {
        ctx.globals().set("__input", input_text.as_str()).is_ok()
            && eval(&ctx, &boot, "pulse-boot.js").is_ok()
            && eval(&ctx, "delete globalThis.__input", "pulse-boot.js").is_ok()
    });
    if !booted {
        return Err(RunError::Engine);
    }

    for (i, source) in input.sources.iter().enumerate() {
        if asks_for_module(&source.text) {
            error = Some(ErrorOut {
                level: source.level.as_str().to_owned(),
                path: source.path.clone(),
                line: None,
                message: "A script of Pulse cannot load a module (import or require).".into(),
            });
            break;
        }
        // The error of a script is a value of the context: the context describes it, Enigma never reads it.
        let failed = context.with(|ctx| match eval(&ctx, &source.text, &format!("pulse-{i}.js")) {
            Ok(()) => false,
            Err(_) => {
                let thrown = ctx.catch();
                let _ = ctx.globals().set("__lastError", thrown);
                true
            }
        });
        if failed {
            // A stop for the time is an uncatchable error of the engine: the flag tells it apart.
            if timed_out.load(Ordering::Relaxed) {
                error = Some(time_error(source, budget));
                break;
            }
            // The script ran out of its heap. It cannot go on, and a description would need memory too.
            if heap.refused.load(Ordering::Relaxed) {
                return Err(RunError::Memory);
            }
            // The script is dead: the description of its error gets some room.
            let described = context.with(|ctx| eval(&ctx, &format!("__describe({i})"), "pulse-boot.js").is_ok());
            if !described {
                error = Some(ErrorOut {
                    level: source.level.as_str().to_owned(),
                    path: source.path.clone(),
                    line: None,
                    message: "The script stopped.".into(),
                });
            }
            break;
        }
        // The promise jobs of the context run before the next source, inside its time.
        if !context.with(|ctx| drain(&ctx, &timed_out)) {
            error = Some(time_error(source, budget));
            break;
        }
    }

    // A script that caught the error of memory still ends the run with it.
    if heap.refused.load(Ordering::Relaxed) {
        return Err(RunError::Memory);
    }

    // After a stop for the time, the jobs of the context may still loop: the finish gets a short time
    // of its own, and with no result the run gives only its error.
    let stopped = error.as_ref().is_some_and(|e| e.message.contains("took more than"));
    if stopped {
        timed_out.store(false, Ordering::Relaxed);
        deadline.store(started.elapsed().as_nanos() as u64 + Duration::from_millis(FINISH_MS).as_nanos() as u64, Ordering::Relaxed);
    } else {
        deadline.store(started.elapsed().as_nanos() as u64 + budget.as_nanos() as u64 + Duration::from_millis(FINISH_MS).as_nanos() as u64, Ordering::Relaxed);
    }
    let finished: Option<String> = context.with(|ctx| {
        if !stopped {
            // Promise jobs that are still in the queue run now.
            drain(&ctx, &timed_out);
        }
        ctx.eval::<String, _>("__finish()").ok()
    });
    if heap.refused.load(Ordering::Relaxed) {
        return Err(RunError::Memory);
    }
    let Some(text) = finished else {
        let src = input.sources.first();
        return Ok(ScriptOutput {
            values: input.values.clone(),
            request: None,
            tests: Vec::new(),
            logs: Vec::new(),
            visual: None,
            saves: Vec::new(),
            signs: Vec::new(),
            error: error.or_else(|| {
                Some(ErrorOut {
                    level: src.map(|s| s.level.as_str().to_owned()).unwrap_or_else(|| "request".into()),
                    path: src.map(|s| s.path.clone()).unwrap_or_default(),
                    line: None,
                    message: format!("The scripts took more than {} ms. Pulse stopped them.", budget.as_millis()),
                })
            }),
            ms: started.elapsed().as_millis() as u64,
        });
    };
    if text.len() > MAX_OUT + 1024 {
        return Err(RunError::Result);
    }
    let raw: RawOut = serde_json::from_str(&text).map_err(|_| RunError::Result)?;
    if error.is_none()
        && let Some(e) = raw.error
    {
        let src = usize::try_from(e.index).ok().and_then(|i| input.sources.get(i));
        error = Some(ErrorOut {
            level: src.map(|s| s.level.as_str().to_owned()).unwrap_or_else(|| "request".into()),
            path: src.map(|s| s.path.clone()).unwrap_or_default(),
            line: e.line,
            message: e.message,
        });
    }
    if error.as_ref().is_some_and(|e| is_out_of_memory(&e.message)) {
        return Err(RunError::Memory);
    }
    Ok(ScriptOutput {
        values: raw.values,
        request: raw.request,
        tests: raw.tests,
        logs: raw.logs,
        visual: raw.visual.filter(|v| !v.is_null()),
        saves: raw.saves,
        signs: raw.signs,
        error,
        ms: started.elapsed().as_millis() as u64,
    })
}

fn time_error(source: &ScriptSource, budget: Duration) -> ErrorOut {
    ErrorOut {
        level: source.level.as_str().to_owned(),
        path: source.path.clone(),
        line: None,
        message: format!("The scripts took more than {} ms. Pulse stopped them.", budget.as_millis()),
    }
}

/// Run the promise jobs of the context until none is left. False when the time stopped them.
fn drain(ctx: &rquickjs::Ctx<'_>, timed_out: &AtomicBool) -> bool {
    loop {
        match ctx.drain_jobs() {
            Ok(()) => return !timed_out.load(Ordering::Relaxed),
            // A job that threw: a promise that nobody waits for must not stop the run.
            Err(_) => {
                if timed_out.load(Ordering::Relaxed) {
                    return false;
                }
            }
        }
    }
}

fn pair_ok(p: &[(String, String)], max: usize, name: (usize, usize), value: usize) -> bool {
    p.len() <= max && p.iter().all(|(n, v)| n.len() >= name.0 && n.chars().count() <= name.1 && v.chars().count() <= value)
}

impl CallArgs {
    fn check(&self) -> Result<()> {
        if !valid_id(&self.repo_id) {
            return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
        }
        if self.sources.is_empty() || self.sources.len() > 3 {
            return Err(EngineError::invalid("Give 1 to 3 scripts."));
        }
        for s in &self.sources {
            if s.path.is_empty() || s.path.chars().count() > 500 {
                return Err(EngineError::invalid("The path of a script has 1 to 500 characters."));
            }
            if s.text.len() > MAX_SOURCE && s.text.encode_utf16().count() > MAX_SOURCE {
                return Err(EngineError::invalid("A script can have 64 KB at most."));
            }
        }
        if self.sources.iter().map(|s| s.text.encode_utf16().count()).sum::<usize>() > MAX_SOURCE * 2 {
            return Err(EngineError::invalid("The scripts of a run can have 128 KB at most."));
        }
        let r = &self.request;
        if r.method.is_empty() || r.method.chars().count() > 20 || r.url.is_empty() || r.url.chars().count() > 16_384 {
            return Err(EngineError::invalid("The request of a script has a wrong method or address."));
        }
        if !pair_ok(&r.headers, 100, (1, 200), 16_384) {
            return Err(EngineError::invalid("The request of a script has wrong headers."));
        }
        if r.body.as_ref().is_some_and(|b| b.len() > MAX_BODY_BYTES && b.encode_utf16().count() > MAX_BODY_BYTES) {
            return Err(EngineError::invalid("The body of a request can have 5 MB at most."));
        }
        if self.phase == Phase::Post && self.response.is_none() {
            return Err(EngineError::invalid("A post-response script needs the answer."));
        }
        if let Some(a) = &self.response {
            if a.status > 999 || a.status_text.chars().count() > 500 || !pair_ok(&a.headers, 300, (1, 200), 16_384) {
                return Err(EngineError::invalid("The answer of a script is wrong."));
            }
            if a.body.as_ref().is_some_and(|b| b.len() > crate::http::MAX_ANSWER_BYTES * 4) {
                return Err(EngineError::invalid("The answer of a script is too long."));
            }
            if !(0.0..=10_000_000.0).contains(&a.time) {
                return Err(EngineError::invalid("The time of an answer is 0 to 10000000 ms."));
            }
        }
        if self.values.len() > MAX_VALUES {
            return Err(EngineError::invalid(format!("Give at most {MAX_VALUES} values.")));
        }
        if self.values.iter().any(|(n, v)| n.is_empty() || n.chars().count() > 64 || v.chars().count() > 16_384) {
            return Err(EngineError::invalid("A value has a name of 1 to 64 characters and a text of 16384 at most."));
        }
        Ok(())
    }
}

pub fn register(r: &mut Registry, net: &Arc<Net>) {
    let n = net.clone();
    r.add("net.script", move |_ctx: Ctx, a: CallArgs| {
        let net = n.clone();
        async move { call(&net, a).await }
    });
}

async fn call(net: &Arc<Net>, a: CallArgs) -> Result<Value> {
    a.check()?;
    net.core.repos.get(&a.repo_id)?;
    let permit = net.scripts.clone().try_acquire_owned().map_err(|_| {
        EngineError::busy("Two runs of scripts are going. Wait for one to end.").with_details(json!({ "retryable": true }))
    })?;
    let input = RunInput {
        phase: a.phase,
        sources: a.sources,
        request: a.request,
        response: a.response,
        values: a.values,
        time: Duration::from_millis(TIME_MS),
    };
    let ran = tokio::task::spawn_blocking(move || {
        let out = run_scripts(input);
        drop(permit);
        out
    })
    .await
    .map_err(|_| EngineError::internal("The scripts stopped. Moss logged it."))?;
    let out = match ran {
        Ok(o) => o,
        Err(RunError::Memory) => {
            return Err(EngineError::limit(format!(
                "The scripts used more than {} MB of memory. Moss stopped them.",
                MEMORY_BYTES / (1024 * 1024)
            )));
        }
        Err(RunError::Result) => {
            return Err(EngineError::internal("The scripts gave back a result that Moss does not take."));
        }
        Err(RunError::Engine) => return Err(EngineError::internal("The script engine did not start.")),
    };
    check_out(&out)?;
    // A second wall: no value of the vault leaves in a log, a value or a message.
    let masker = net.masks.get().await;
    let out = mask_out(out, &masker);
    serde_json::to_value(out).map_err(|e| EngineError::internal(e.to_string()))
}

/// The shape that the screens get (the same limits as Rumi).
fn check_out(o: &ScriptOutput) -> Result<()> {
    let bad = || EngineError::internal("The scripts gave back a result that Moss does not take.");
    if o.tests.len() > 200
        || o.logs.len() > 200
        || o.saves.len() > 50
        || o.signs.len() > 8
        || o.values.keys().any(|k| k.is_empty() || k.chars().count() > 64)
        || o.saves.iter().any(|s| !valid_value_name(&s.name))
        || o.signs.iter().any(|g| !valid_name(&g.secret) || !matches!(g.alg.as_str(), "hmac-sha256" | "hmac-sha512") || !matches!(g.encoding.as_str(), "hex" | "base64" | "base64url"))
    {
        return Err(bad());
    }
    if let Some(v) = &o.visual {
        let ok = v.get("type").and_then(Value::as_str).is_some_and(|t| matches!(t, "table" | "bar" | "line"))
            && v.get("rows").and_then(Value::as_array).is_some_and(|r| r.len() <= 500)
            && v.get("columns").is_none_or(|c| c.as_array().is_some_and(|c| c.len() <= 30));
        if !ok {
            return Err(bad());
        }
    }
    Ok(())
}

/// The name of a value that a script saves: a word of letters, digits, "_", "." or "-".
fn valid_value_name(n: &str) -> bool {
    let b = n.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_alphabetic() || b[0] == b'_')
        && b.iter().all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'.' | b'-'))
}

fn mask_out(mut o: ScriptOutput, m: &Masker) -> ScriptOutput {
    o.values = o.values.into_iter().map(|(n, v)| (n, m.mask(&v))).collect();
    o.logs = o.logs.iter().map(|l| m.mask(l)).collect();
    for t in &mut o.tests {
        if let Some(msg) = &t.message {
            t.message = Some(m.mask(msg));
        }
    }
    for s in &mut o.saves {
        s.value = m.mask(&s.value);
    }
    if let Some(e) = &mut o.error {
        e.message = m.mask(&e.message);
    }
    o
}
