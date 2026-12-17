//! The adapter of one run, behind the same calls: one of the four languages, or one of an extension.

use crate::dapadapter::DapAdapter;
use crate::java::JavaAdapter;
use crate::node::NodeAdapter;
use crate::python::PythonAdapter;
use crate::types::*;
use enigma_core::Result;
use std::sync::Arc;

pub enum Adapter {
    Node(Arc<NodeAdapter>),
    Python(Arc<PythonAdapter>),
    Java(Arc<JavaAdapter>),
    /// Delve for Go, or the adapter of an extension.
    Dap(Arc<DapAdapter>),
}

macro_rules! each {
    ($self:expr, $a:ident => $e:expr) => {
        match $self {
            Adapter::Node($a) => $e,
            Adapter::Python($a) => $e,
            Adapter::Java($a) => $e,
            Adapter::Dap($a) => $e,
        }
    };
}

impl Adapter {
    /// The adapter of a language. None for an extension: it brings its own (`DapAdapter::given`).
    pub fn of(language: Language) -> Option<Self> {
        Some(match language {
            Language::Node => Adapter::Node(NodeAdapter::new()),
            Language::Python => Adapter::Python(PythonAdapter::new()),
            Language::Go => Adapter::Dap(DapAdapter::delve()),
            Language::Java => Adapter::Java(JavaAdapter::new()),
            Language::Extension => return None,
        })
    }

    /// Start the program and connect to it. It stays paused (or does not start) until
    /// `configuration_done`, so breakpoints set before it work for the first line too.
    pub async fn start(&self, launch: &Launch, events: Arc<dyn AdapterEvents>) -> Result<Option<u32>> {
        each!(self, a => a.start(launch, events).await)
    }

    /// Replace all breakpoints of one file (absolute path). An empty list removes them.
    pub async fn set_breakpoints(&self, file: &str, list: &[SourceBreakpoint]) -> Result<Vec<BreakpointResult>> {
        each!(self, a => a.set_breakpoints(file, list).await)
    }

    pub async fn set_pause_on_exceptions(&self, mode: ExceptionMode) -> Result<()> {
        each!(self, a => a.set_pause_on_exceptions(mode).await)
    }

    /// The program starts (or goes on from its first pause, unless `stop_on_entry`).
    pub async fn configuration_done(&self) -> Result<()> {
        each!(self, a => a.configuration_done().await)
    }

    pub async fn threads(&self) -> Result<Vec<DebugThread>> {
        each!(self, a => a.threads().await)
    }

    /// The frames of a paused thread, the top first.
    pub async fn stack(&self, thread_id: i64, levels: usize) -> Result<Vec<StackFrame>> {
        each!(self, a => a.stack(thread_id, levels).await)
    }

    pub async fn scopes(&self, frame_id: i64) -> Result<Vec<Scope>> {
        each!(self, a => a.scopes(frame_id).await)
    }

    /// At most `max` children.
    pub async fn variables(&self, reference: i64, max: usize) -> Result<Vec<Variable>> {
        each!(self, a => a.variables(reference, max).await)
    }

    /// Evaluate an expression in a paused frame, or in the global scope when `frame_id` is None.
    pub async fn evaluate(&self, frame_id: Option<i64>, expression: &str) -> Result<Variable> {
        each!(self, a => a.evaluate(frame_id, expression).await)
    }

    /// `None`: all threads go on.
    pub async fn cont(&self, thread_id: Option<i64>) -> Result<()> {
        each!(self, a => a.cont(thread_id).await)
    }

    pub async fn next(&self, thread_id: i64) -> Result<()> {
        each!(self, a => a.next(thread_id).await)
    }

    pub async fn step_in(&self, thread_id: i64) -> Result<()> {
        each!(self, a => a.step_in(thread_id).await)
    }

    pub async fn step_out(&self, thread_id: i64) -> Result<()> {
        each!(self, a => a.step_out(thread_id).await)
    }

    /// `None`: all threads.
    pub async fn pause(&self, thread_id: Option<i64>) -> Result<()> {
        each!(self, a => a.pause(thread_id).await)
    }

    /// Send a line to the standard input of the program.
    pub async fn input(&self, text: &str) -> Result<()> {
        each!(self, a => a.input(text).await)
    }

    /// Look for deadlocks now. An adapter that cannot do it gives an empty list.
    pub async fn deadlocks(&self) -> Result<Vec<Deadlock>> {
        each!(self, a => a.deadlocks().await)
    }

    /// The numbers of the runtime now, or None when the adapter cannot read them.
    pub async fn metrics(&self) -> Option<RuntimeMetrics> {
        each!(self, a => a.metrics().await)
    }

    /// Stop the program and close the connection. It never fails.
    pub async fn stop(&self) {
        each!(self, a => a.stop().await)
    }
}
