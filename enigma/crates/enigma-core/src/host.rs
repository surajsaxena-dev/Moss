//! The host around Enigma: it shows the native dialogs. Moss.app shows the
//! dialogs of macOS. The dev server and the tests answer without a dialog.

use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::Mutex;

pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;

/// A question for a native dialog. You answer with `action` or Cancel.
#[derive(Debug, Clone)]
pub struct Confirm {
    pub title: String,
    pub message: String,
    pub action: String,
}

pub trait Host: Send + Sync {
    fn confirm(&self, ask: Confirm) -> BoxFuture<bool>;
    /// The folder chooser of the system. None when you cancel.
    fn choose_folder(&self, message: String) -> BoxFuture<Option<PathBuf>>;
}

/// The host of the dev server and of the tests: it answers as it is set.
pub struct FixedHost {
    pub allow: bool,
    /// The folder that the next folder chooser gives, once.
    pub folder: Mutex<Option<PathBuf>>,
}

impl FixedHost {
    pub fn new(allow: bool) -> Self {
        Self { allow, folder: Mutex::new(None) }
    }
}

impl Host for FixedHost {
    fn confirm(&self, _ask: Confirm) -> BoxFuture<bool> {
        let allow = self.allow;
        Box::pin(async move { allow })
    }

    fn choose_folder(&self, _message: String) -> BoxFuture<Option<PathBuf>> {
        let folder = self.folder.lock().unwrap_or_else(|e| e.into_inner()).take();
        Box::pin(async move { folder })
    }
}
