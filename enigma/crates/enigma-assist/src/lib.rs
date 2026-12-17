//! Assistants for Enigma: Claude Code, Codex and Antigravity, with modes that Enigma enforces, proof runs and the ledger.
//!
//! - `register` adds the calls `assist.*`, `agent.consent`, `pulse.*`, `proof.*` and `relay.places`.
//! - The assistants run the programs that are installed on this Mac. Enigma decides each call of
//!   an assistant (`guard`, the modes in `turns`); the assistant never decides.

pub mod antigravity;
pub mod autocmd;
pub mod calls;
pub mod changes;
pub mod claude;
pub mod codex;
pub mod diff;
pub mod extras;
pub mod guard;
pub mod ledger;
pub mod own;
pub mod programs;
pub mod rpc;
pub mod secrets;
pub mod service;
pub mod store;
pub mod terms;
pub mod turns;
pub mod types;
pub mod util;

mod find;
mod proof;
mod pulse;
mod relay;

use enigma_core::{Core, Registry};
use std::sync::Arc;

pub use programs::Programs;
pub use service::{Assist, Options};
pub use terms::TaskTerms;

/// Register the calls of this module with the Keychain vault. `terms` opens the terminals of a
/// sign-in and of an install. Where each program is: on the PATH of Enigma first, then in the usual
/// install folders; each is an absolute path before it runs.
///
/// A host that owns the vault of Enigma calls `register_with(r, core, Options::new(vault, terms))`.
pub fn register(r: &mut Registry, core: &Arc<Core>, terms: Arc<enigma_term::Terms>) {
    register_with(r, core, Options::new(Arc::new(enigma_net::KeychainVault::new()), terms));
}

/// Register with the vault, the terminals and (for a test) the programs that the caller gives.
/// Registers the calls `assist.*`, `agent.consent`, `pulse.*`, `proof.*` and `relay.places`, and
/// the hooks of the core: a project that closes, and the shutdown of Moss.
pub fn register_with(r: &mut Registry, core: &Arc<Core>, options: Options) -> Arc<Assist> {
    let vault = options.vault.clone();
    let svc = Assist::new(core, options);
    calls::register(r, &svc);
    pulse::register(r, &svc);
    find::register(r, &svc);
    proof::register(r, core, vault);
    relay::register(r, core);
    // A project that leaves the list, or loses a consent: what needs it stops.
    let weak = Arc::downgrade(&svc);
    core.on_repo_closed(move |repo_id, scope| {
        if let Some(svc) = weak.upgrade() {
            svc.repo_closed(repo_id, scope);
        }
    });
    // Moss quits: the turns end, and so does each program of an assistant.
    let weak = Arc::downgrade(&svc);
    core.on_shutdown(move || {
        let weak = weak.clone();
        Box::pin(async move {
            if let Some(svc) = weak.upgrade() {
                svc.shutdown().await;
            }
        })
    });
    svc
}
