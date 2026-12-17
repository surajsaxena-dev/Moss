//! CPU profiles of runs, as one tree for the flame view of Moss, and the comparison of two
//! profiles.
//!
//! - Node: the `.cpuprofile` file of `node --cpu-prof`.
//! - Python: the stacks that the sampler of Moss takes (folded stacks).
//! - Java: the execution samples of a Java Flight Recorder file, through the `jfr` program of
//!   the JDK.
//! - Go: the traces of `go tool pprof -traces` for a CPU profile of `go test`.
//!
//! Paths are absolute here. The manager changes them to repo paths before the screens see them.

pub mod diff;
pub mod go;
pub mod java;
pub mod node;
pub mod python;
pub mod tree;

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FlameNode {
    /// The name of the function. "(root)" for the root.
    pub name: String,
    /// An absolute path, or None (native code, the runtime, the garbage collector).
    pub file: Option<String>,
    /// 1-based, 0 when unknown.
    pub line: u32,
    /// The time of this node itself, in the unit of the profile.
    #[serde(rename = "self")]
    pub self_time: f64,
    /// `self` plus the `total` of all children.
    pub total: f64,
    /// Sorted by `total`, the largest first.
    pub children: Vec<FlameNode>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    /// "node", "python", "java" or "go".
    pub language: &'static str,
    /// "ms" when the samples have a time (Node, Python, Go), else "samples" (Java).
    pub unit: &'static str,
    /// The `total` of the root.
    pub total: f64,
    /// The number of samples in the profile.
    pub samples: u64,
    /// The length of the run in milliseconds, or None.
    pub duration_ms: Option<f64>,
    pub root: FlameNode,
}

/// One function in a comparison of two profiles.
#[derive(Debug, Clone, Serialize)]
pub struct FlameChange {
    pub name: String,
    pub file: Option<String>,
    pub line: u32,
    /// The share of the total time (0..1) in the first and in the second profile.
    pub before: f64,
    pub after: f64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProfileDiff {
    /// Sorted by the size of the change, the largest first.
    pub changes: Vec<FlameChange>,
}

/// The largest profile file that Moss reads.
pub const MAX_BYTES: u64 = 512 * 1024 * 1024;

/// A text file of at most `MAX_BYTES`, or the error of the call.
pub fn read_capped(path: &std::path::Path, missing: &str) -> enigma_core::Result<String> {
    use enigma_core::EngineError;
    let meta = std::fs::metadata(path).map_err(|_| EngineError::not_found(missing.to_owned()))?;
    if meta.len() > MAX_BYTES {
        return Err(EngineError::limit("The profile is too large to read."));
    }
    std::fs::read_to_string(path).map_err(|_| EngineError::not_found(missing.to_owned()))
}
