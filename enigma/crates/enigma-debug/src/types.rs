//! The contract between the runs of Moss and the adapters of each language.
//!
//! - An adapter starts one program (the debuggee) and talks to it with the protocol of its
//!   language: the Chrome DevTools Protocol for Node, the helper of Moss for Python, the Debug
//!   Adapter Protocol of Delve for Go, and JDWP for Java. The debugger of an extension speaks the
//!   Debug Adapter Protocol too.
//! - Paths in this contract are absolute. The manager changes them to repo paths before the
//!   screens see them, and it masks each value.
//! - An adapter must never hang the engine: it fails when its program ends.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Language {
    Node,
    Python,
    Go,
    Java,
    /// The debugger of an extension, for a configuration of .vscode/launch.json.
    Extension,
}

impl Language {
    pub fn as_str(self) -> &'static str {
        match self {
            Language::Node => "node",
            Language::Python => "python",
            Language::Go => "go",
            Language::Java => "java",
            Language::Extension => "extension",
        }
    }
}

/// What the run does with the program.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Breakpoints, steps and values.
    Debug,
    /// No breakpoints: watch for deadlocks and for a blocked event loop.
    Watch,
    /// No breakpoints: a CPU profile of the run.
    Profile,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Debug => "debug",
            Mode::Watch => "watch",
            Mode::Profile => "profile",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExceptionMode {
    None,
    Uncaught,
    All,
}

impl ExceptionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            ExceptionMode::None => "none",
            ExceptionMode::Uncaught => "uncaught",
            ExceptionMode::All => "all",
        }
    }
}

/// The programs of this computer. An adapter never searches for them itself.
#[derive(Debug, Clone, Default)]
pub struct Tools {
    pub node: Option<PathBuf>,
    pub python: Option<PathBuf>,
    /// The `java` program of a JDK (JDWP comes with the JDK).
    pub java: Option<PathBuf>,
    pub jfr: Option<PathBuf>,
    /// The Delve program.
    pub dlv: Option<PathBuf>,
    pub go: Option<PathBuf>,
}

#[derive(Debug, Clone)]
pub struct Launch {
    pub language: Language,
    pub mode: Mode,
    /// The absolute path of the folder of the repo. The program runs there.
    pub cwd: PathBuf,
    /// node, python: an absolute path of a file; python with `module`: a module name; go: an
    /// absolute path of a package folder; java: a main class, for example "com.shop.App".
    pub program: String,
    pub module: bool,
    pub args: Vec<String>,
    /// For Java: the absolute paths of the classpath.
    pub classpath: Vec<String>,
    /// The full environment of the program. The manager builds it.
    pub env: BTreeMap<String, String>,
    /// Pause at the first line of the program.
    pub stop_on_entry: bool,
    /// Watch for deadlocks and a blocked event loop (always on in the mode "watch").
    pub watch: bool,
    pub tools: Tools,
    /// The configuration for the debugger of an extension, complete. The fields above say nothing to it.
    pub given: Option<serde_json::Value>,
    /// A private folder for the files of this run (mode 0700).
    pub runtime_dir: PathBuf,
}

/// A debug adapter that another module holds: the one of an extension, in the process of the extensions.
/// Enigma speaks the Debug Adapter Protocol with it through two channels.
pub struct Given {
    /// The kind of the debugger, as launch.json names it: "lldb".
    pub kind: String,
    /// The configuration, once the extension made it complete, the tasks before it ran, and the adapter is there.
    pub ready: enigma_core::BoxFuture<enigma_core::Result<serde_json::Value>>,
    /// The messages to the adapter. The adapter ends when nobody holds this any more.
    pub to: tokio::sync::mpsc::UnboundedSender<serde_json::Value>,
    /// The messages of the adapter. When this ends, the adapter ended.
    pub from: tokio::sync::mpsc::UnboundedReceiver<serde_json::Value>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SourceBreakpoint {
    /// 1-based.
    pub line: u32,
    /// An expression of the language: the program pauses only when it is true.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub condition: Option<String>,
    /// A log point: the program prints this text and goes on. "{expr}" parts are evaluated.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub log_message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BreakpointResult {
    pub line: u32,
    pub verified: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PauseReason {
    Entry,
    Breakpoint,
    Step,
    Exception,
    Pause,
    Deadlock,
}

impl PauseReason {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "entry" => Self::Entry,
            "breakpoint" => Self::Breakpoint,
            "step" => Self::Step,
            "exception" => Self::Exception,
            "pause" => Self::Pause,
            "deadlock" => Self::Deadlock,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DebugThread {
    pub id: i64,
    pub name: String,
    /// "running", "paused", "waiting", "blocked" or "ended".
    pub state: String,
    /// For example "waits for lock a (ledger.py:52)".
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StackFrame {
    /// Valid until the program goes on.
    pub id: i64,
    pub name: String,
    /// An absolute path, or None for code with no file (native, internal or eval code).
    pub file: Option<String>,
    /// 1-based, 0 when unknown.
    pub line: i64,
    pub column: i64,
    /// Code of the runtime or of a library, not of the repo: the screens can fold it.
    pub internal: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Scope {
    /// For example "Local", "Closure", "Global".
    pub name: String,
    /// Give it to `variables`.
    #[serde(rename = "ref")]
    pub reference: i64,
    /// True for a large scope (globals): the screens load it only on a click.
    pub expensive: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Variable {
    pub name: String,
    /// A short text of the value, at most 2,000 characters.
    pub value: String,
    #[serde(rename = "type")]
    pub kind: Option<String>,
    /// 0 when the value has no children. Else give it to `variables`.
    #[serde(rename = "ref")]
    pub reference: i64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeadlockLink {
    pub thread_id: i64,
    pub thread: String,
    /// For example "lock a" or "monitor of com.shop.Ledger@1a2b".
    pub waits_for: String,
    /// The thread that holds what this thread waits for.
    pub held_by: i64,
    pub file: Option<String>,
    pub line: i64,
}

/// A cycle of threads: each one waits for something that the next one holds.
#[derive(Debug, Clone, Serialize)]
pub struct Deadlock {
    pub cycle: Vec<DeadlockLink>,
}

/// The event loop (or the main thread) did not answer for `ms` milliseconds.
#[derive(Debug, Clone)]
pub struct Stall {
    pub thread_id: i64,
    pub ms: u64,
    pub frames: Vec<StackFrame>,
}

#[derive(Debug, Clone)]
pub struct PausedEvent {
    pub reason: PauseReason,
    pub thread_id: i64,
    pub all_threads: bool,
    /// The text of an exception, or of a deadlock.
    pub text: Option<String>,
    pub deadlock: Option<Deadlock>,
}

/// Numbers of the runtime of the program ("Now on this Mac").
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RuntimeMetrics {
    pub loop_delay_ms: Option<LoopDelay>,
    pub loop_use: Option<f64>,
    pub gc_share: Option<f64>,
    pub heap_mb: Option<f64>,
    pub rss_mb: Option<f64>,
    pub threads: Option<f64>,
    pub requests: Option<f64>,
    pub cpu_ms: Option<f64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct LoopDelay {
    pub p50: f64,
    pub p99: f64,
    pub max: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stream {
    Stdout,
    Stderr,
    Console,
}

impl Stream {
    pub fn as_str(self) -> &'static str {
        match self {
            Stream::Stdout => "stdout",
            Stream::Stderr => "stderr",
            Stream::Console => "console",
        }
    }
}

/// What an adapter tells the manager. The methods return at once; they never block.
pub trait AdapterEvents: Send + Sync {
    fn paused(&self, event: PausedEvent);
    /// `None`: all threads go on.
    fn resumed(&self, thread_id: Option<i64>);
    fn output(&self, stream: Stream, text: String);
    /// Threads started or ended.
    fn threads_changed(&self);
    /// Only in the modes with watch: a deadlock that the adapter found while the program ran.
    fn deadlock(&self, deadlock: Deadlock);
    /// Only in the modes with watch: a blocked event loop or main thread.
    fn stall(&self, stall: Stall);
    /// The program ended. The adapter calls this once, and then nothing more.
    fn ended(&self, exit_code: Option<i32>, message: Option<String>);
}

/// Text cut to at most `max` characters, with "…" at the cut.
pub fn clip(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_owned();
    }
    let mut s: String = text.chars().take(max.saturating_sub(1)).collect();
    s.push('…');
    s
}

pub const VALUE_MAX: usize = 2_000;
