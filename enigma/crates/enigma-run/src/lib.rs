//! Running a project for Enigma: its tasks, its ports, its containers, the launch path of
//! Gusto and the local cloud.
//!
//! Calls of Rumi (same arguments, same results):
//! `run.tasks`, `run.start`, `run.ports`, `containers.list`, `containers.inspect`,
//! `containers.logs`, `containers.action`, `containers.compose`, `containers.compose.run`.
//!
//! New for Moss:
//! - `containers.compose.ps {repoId}`: the containers of the compose folders of that repo.
//! - `launch.plan {repoId}`: the six steps of the launch path (Read, Prepare, Build, Test, Run
//!   locally, Ship), each with its command, its facts and whether it can run.
//! - `cloud.detect {repoId}`: the cloud SDKs that the code uses, the services, and the resources
//!   that the project needs (buckets, queues, tables…), each with where Moss found it.
//! - `cloud.files {repoId, providers, heavy}`: the files for the local cloud, with the script that
//!   makes the resources. It writes nothing.
//! - `cloud.make {repoId, provider}`: makes the resources that Moss can make in a local cloud that
//!   runs. It calls 127.0.0.1 only.
//! - `cloud.status {repoId}`: which local clouds run, and their console addresses.
//! - `ship.files {repoId}`: the deploy script and a Dockerfile. It writes nothing.
//!
//! Rules:
//! - A task or a compose action runs in a task terminal of the repo, and needs the consent "shell".
//!   The screens never send a command: they send the id of a task, and Enigma finds its command again.
//! - The container CLI runs with a fixed list of arguments, no shell, and a clean environment.
//! - The files that Moss proposes are only text. The screens save them with `fs.write`.
//! - Moss never deploys to a real cloud, and never holds the keys of one.

mod calls;
mod emulators;
mod engine;
mod files;
mod plan;
mod ports;
mod probe;
mod proc;
mod resources;
mod sdks;
mod ship;
mod stack;
mod tasks;
#[cfg(test)]
mod testkit;
mod tree;
mod util;

pub use calls::{MaskFn, MaskSource, RunOptions, TermList};
pub use emulators::{EMULATORS, Emulator};

use enigma_core::{Core, Registry};
use std::sync::Arc;

/// Register the calls of this module. `terms` opens the task terminals.
pub fn register(r: &mut Registry, core: &Arc<Core>, terms: Arc<enigma_term::Terms>) {
    register_with(r, core, terms, RunOptions::default());
}

/// Register the calls of this module, with what the host chooses (see `RunOptions`).
pub fn register_with(r: &mut Registry, core: &Arc<Core>, terms: Arc<enigma_term::Terms>, options: RunOptions) {
    calls::register(r, core, terms, options);
}
