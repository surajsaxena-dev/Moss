//! Gauge: what the code of a project costs, and how it ships.
//!
//! - `types`: the data (done, shared).
//! - `code`: the read of the code with no run (`gauge.code`).
//! - `plan`: the load, the clouds and the deploy files (`gauge.load`, `gauge.deploy`, `gauge.write`).
//! - `calls` and `procstats`: the calls, and the numbers of the processes (`gauge.now`).

pub mod calls;
pub mod code;
pub mod plan;
pub mod procstats;
pub mod types;

use crate::Neighbours;
use enigma_core::{Core, Registry};
use std::sync::Arc;

pub fn register(r: &mut Registry, core: &Arc<Core>, neighbours: Arc<dyn Neighbours>) {
    calls::register(r, core, neighbours);
}
