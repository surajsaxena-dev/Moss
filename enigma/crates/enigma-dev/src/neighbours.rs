//! What this module needs from the other modules of Enigma, behind one trait, so it does not depend on
//! their crates. The facade gives an object that knows the terminals, the Jupyter kernels, the debug
//! runs, the test runs. `NoNeighbours` knows nothing: Gauge "now" then has no rows.

use enigma_core::BoxFuture;
use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ProcessKind {
    Terminal,
    Kernel,
    Debug,
    Test,
}

/// A program that Moss started for a project: its process id is the root of a tree that Gauge measures.
#[derive(Debug, Clone)]
pub struct ProcessRoot {
    pub kind: ProcessKind,
    /// What it is: the task of a terminal, the program of a run, the kernel. Never a command line.
    pub label: String,
    pub pid: u32,
}

/// A debug run that goes on now.
#[derive(Debug, Clone)]
pub struct DebugRun {
    pub id: String,
    /// The program that it runs, as a path of the project.
    pub program: String,
    pub pid: u32,
}

/// Numbers of the runtime of a program that a debug adapter reads (`RuntimeMetrics` of Rumi).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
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

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
pub struct LoopDelay {
    pub p50: f64,
    pub p99: f64,
    pub max: f64,
}

pub trait Neighbours: Send + Sync + 'static {
    /// The programs that Moss runs for the project now: terminals, Jupyter kernels, debug runs and test runs.
    fn processes(&self, _repo_id: &str) -> Vec<ProcessRoot> {
        Vec::new()
    }

    /// The debug runs of the project that go on now.
    fn debug_runs(&self, _repo_id: &str) -> Vec<DebugRun> {
        Vec::new()
    }

    /// The numbers of the runtime of a debug run, or None when its adapter cannot read them.
    fn runtime_metrics(&self, _repo_id: &str, _run_id: &str) -> BoxFuture<Option<RuntimeMetrics>> {
        Box::pin(async { None })
    }
}

/// The neighbours of a test, or of a host without the other modules.
pub struct NoNeighbours;

impl Neighbours for NoNeighbours {}
