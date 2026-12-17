//! The host of Enigma in Moss.app: the dialogs of macOS.
//!
//! A dialog never blocks the async runtime. The plugin shows it on the main
//! thread and calls back; the engine waits on a channel, not on a thread.

use enigma::{BoxFuture, Confirm, Host};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tokio::sync::oneshot;

pub struct TauriHost {
    pub app: AppHandle,
}

/// The window, when you can see it: a dialog then hangs on it as a sheet. A dialog for a window
/// that is hidden or minimized would hang on nothing, so it floats free.
fn visible_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    let w = app.get_webview_window(crate::shell::WINDOW)?;
    (w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(true)).then_some(w)
}

impl Host for TauriHost {
    fn confirm(&self, ask: Confirm) -> BoxFuture<bool> {
        let app = self.app.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel();
            let mut dialog = app
                .dialog()
                .message(ask.message)
                .title(ask.title)
                .kind(MessageDialogKind::Info)
                .buttons(MessageDialogButtons::OkCancelCustom(ask.action, "Cancel".into()));
            if let Some(window) = visible_window(&app) {
                dialog = dialog.parent(&window);
            }
            dialog.show(move |allowed| {
                let _ = tx.send(allowed);
            });
            // A dialog that never answers (the app quits) is a no.
            rx.await.unwrap_or(false)
        })
    }

    fn choose_folder(&self, message: String) -> BoxFuture<Option<PathBuf>> {
        let app = self.app.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel();
            let mut dialog = app.dialog().file().set_title(message).set_can_create_directories(true);
            if let Some(window) = visible_window(&app) {
                dialog = dialog.set_parent(&window);
            }
            dialog.pick_folder(move |picked| {
                let _ = tx.send(picked.and_then(|p| p.into_path().ok()));
            });
            rx.await.ok().flatten()
        })
    }

    fn choose_file(&self, message: String, ending: Option<&'static str>) -> BoxFuture<Option<PathBuf>> {
        let app = self.app.clone();
        Box::pin(async move {
            let (tx, rx) = oneshot::channel();
            let mut dialog = app.dialog().file().set_title(message);
            if let Some(ending) = ending {
                dialog = dialog.add_filter(ending, &[ending]);
            }
            if let Some(window) = visible_window(&app) {
                dialog = dialog.set_parent(&window);
            }
            dialog.pick_file(move |picked| {
                let _ = tx.send(picked.and_then(|p| p.into_path().ok()));
            });
            rx.await.ok().flatten()
        })
    }
}

/// A short notice with one OK button (a folder that did not open). It does not wait.
pub fn notice(app: &AppHandle, title: &str, message: &str) {
    let mut dialog = app
        .dialog()
        .message(message)
        .title(title)
        .kind(MessageDialogKind::Info)
        .buttons(MessageDialogButtons::Ok);
    if let Some(window) = visible_window(app) {
        dialog = dialog.parent(&window);
    }
    dialog.show(|_| {});
}
