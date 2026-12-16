//! A stop signal for a check: blocking code reads the flag, async code waits for it.

use enigma_core::EngineError;
use std::sync::Arc;
use tokio::sync::watch;

#[derive(Clone)]
pub struct Cancel {
    tx: Arc<watch::Sender<bool>>,
}

impl Default for Cancel {
    fn default() -> Self {
        Self::new()
    }
}

impl Cancel {
    pub fn new() -> Self {
        Self { tx: Arc::new(watch::channel(false).0) }
    }

    pub fn cancel(&self) {
        self.tx.send_replace(true);
    }

    pub fn is_set(&self) -> bool {
        *self.tx.borrow()
    }

    /// Wait until the check is stopped.
    pub async fn cancelled(&self) {
        let mut rx = self.tx.subscribe();
        // The sender lives in `self`, so the wait ends only with a stop.
        let _ = rx.wait_for(|stopped| *stopped).await;
    }

    /// A receiver for the git runner.
    pub fn receiver(&self) -> watch::Receiver<bool> {
        self.tx.subscribe()
    }

    /// `E_CANCELLED` when the check was stopped.
    pub fn check(&self) -> Result<(), EngineError> {
        if self.is_set() { Err(stopped()) } else { Ok(()) }
    }
}

pub fn stopped() -> EngineError {
    EngineError::new("E_CANCELLED", "The check stopped.")
}
