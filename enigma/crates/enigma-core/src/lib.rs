//! The core of Enigma, the engine of Moss.
//!
//! Moss's screens send calls ("fs.read", "git.status") with JSON arguments and
//! get JSON back, or an `EngineError`. Enigma also sends events ("fs.changed")
//! to each connection that subscribed to their topic. The modules of Enigma
//! (files, git, terminals, language servers) register their calls in a
//! `Registry`; the host (Moss.app, or the dev server) carries the calls and
//! the events to the screens.
//!
//! Rules that every module keeps:
//! - A path from the screens goes through `paths::resolve`, so it stays in its project.
//! - A change of files needs the consent "write" of the project, and a program
//!   of the project needs "shell" (`Core::require`). Each consent is a native dialog.
//! - Private data at rest goes into the sealed store (AES-256-GCM).

pub mod bus;
pub mod engine;
pub mod error;
pub mod host;
pub mod paths;
pub mod repos;
pub mod store;
pub mod sys;
pub mod time;

pub use bus::{Bus, EventFrame, Topics};
pub use engine::{Conn, Core, CoreOptions, Ctx, Engine, Registry};
pub use error::{EngineError, Result, Scope};
pub use host::{BoxFuture, Confirm, FixedHost, Host};
pub use repos::Repo;
