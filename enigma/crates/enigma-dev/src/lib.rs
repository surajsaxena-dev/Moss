//! Developer checks for Enigma: the env doctor, the reach of a change, Java models, Gauge and the
//! security check.
//!
//! Nothing here runs code of the project: no package script, no build. The env doctor runs only the
//! fixed version commands of the tools, in the root folder. A secret value never shows in a result,
//! an event or a log: only its short masked form.
//!
//! - `dev.env`, `dev.impact`, `dev.java`
//! - `gauge.code`, `gauge.deploy`, `gauge.load`, `gauge.now`, `gauge.write`
//! - `security.consent`, `security.get`, `security.last`, `security.scan`, `security.upgrade`, and the
//!   event `security.event`
//!
//! `dev.tests*` belong to the debug module. `dev.guard` (the commit guard) belongs to enigma-git
//! (`enigma_git::register_dev_guard`): this crate does not register it.

pub mod env;
pub mod gauge;
pub mod graph;
pub mod impact;
pub mod java;
pub mod neighbours;
pub mod security;
pub mod util;

use enigma_core::{Core, Registry};
use std::sync::Arc;

pub use neighbours::{DebugRun, LoopDelay, Neighbours, NoNeighbours, ProcessKind, ProcessRoot, RuntimeMetrics};

/// Register the calls of this module. `neighbours` tells it about the terminals, the debug runs and
/// the test runs of the other modules (`NoNeighbours` when there is none).
pub fn register(r: &mut Registry, core: &Arc<Core>, neighbours: Arc<dyn Neighbours>) {
    env::register(r, core);
    impact::register(r, core);
    java::register(r, core);
    security::register(r, core, neighbours.clone());
    gauge::register(r, core, neighbours);
}

#[cfg(test)]
mod tests {
    use super::*;
    use enigma_core::store::MemoryKey;
    use enigma_core::{CoreOptions, FixedHost};

    #[test]
    fn registers_these_calls_and_not_the_guard_or_the_test_runs() {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let core = Core::new(CoreOptions {
            data_dir: dir.path().join("data"),
            home: dir.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .expect("a core");
        let mut r = Registry::new();
        register(&mut r, &core, Arc::new(NoNeighbours));
        assert_eq!(
            r.names(),
            [
                "dev.env",
                "dev.impact",
                "dev.java",
                "gauge.code",
                "gauge.deploy",
                "gauge.load",
                "gauge.now",
                "gauge.write",
                "security.consent",
                "security.get",
                "security.last",
                "security.scan",
                "security.upgrade",
            ]
        );
    }
}
