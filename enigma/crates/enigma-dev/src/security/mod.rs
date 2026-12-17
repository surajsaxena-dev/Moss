//! The security check.

pub mod calls;
pub mod cancel;
pub mod lockfiles;
pub mod net;
pub mod osv;
pub mod secrets;
pub mod service;
pub mod updates;
pub mod upgrade;
pub mod versions;
pub mod walk;

use crate::Neighbours;
use enigma_core::{Core, Registry};
use std::sync::Arc;

/// Register the calls of the security check. `neighbours` is not used here: the check never needs the
/// secrets of the Keychain, and it never runs a program of the project.
pub fn register(r: &mut Registry, core: &Arc<Core>, _neighbours: Arc<dyn Neighbours>) {
    calls::register(r, core);
}
