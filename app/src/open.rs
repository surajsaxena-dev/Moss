//! Open a folder as a project: from File › Open Folder…, Open Recent, a folder
//! on the window or on the Dock icon, or `open -a Moss <folder>`.
//!
//! The folder joins the projects of Enigma (`enigma::sys::open_folder`), the
//! window comes to the front, and the page gets the event `app.open
//! { repoId, room }`. A folder that comes before the page listens waits in a
//! queue (`Shell::show_project`).

use crate::host::notice;
use crate::shell::{Shell, shell};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Manager};

/// The folders that one drop or one start opens, at most.
pub const MAX_AT_ONCE: usize = 4;

/// Bring the window back: from the Dock, from hiding, from the Dock icon of a minimized window.
pub fn show_window(app: &AppHandle) {
    if let Some(w) = app.get_webview_window(crate::shell::WINDOW) {
        if w.is_minimized().unwrap_or(false) {
            let _ = w.unminimize();
        }
        let _ = w.show();
        let _ = w.set_focus();
    }
}

/// Open each folder of a drop or of the Finder. Other items get a notice.
pub fn open_folders(app: &AppHandle, paths: Vec<PathBuf>) {
    for path in paths.into_iter().take(MAX_AT_ONCE) {
        let app = app.clone();
        tauri::async_runtime::spawn(async move { open_folder(&app, path).await });
    }
}

/// File › Open Folder…
pub async fn choose_and_open(app: &AppHandle) {
    let shell = shell(app);
    show_window(app);
    let Some(path) = shell.engine.core().host.choose_folder("Choose a folder to open in Moss.".into()).await else {
        return;
    };
    open_folder(app, path).await;
}

/// File › Open Recent: the project of the menu, by its id.
pub async fn open_recent(app: &AppHandle, repo_id: &str) {
    let shell = shell(app);
    match shell.engine.core().repos.get(repo_id) {
        Ok(repo) => open_folder(app, repo.root).await,
        Err(_) => notice(app, "Moss could not open the project.", "The project is not in the list any more."),
    }
}

pub async fn open_folder(app: &AppHandle, path: PathBuf) {
    let shell = shell(app);
    show_window(app);
    if !path.is_dir() {
        notice(app, "Moss opens folders.", "That is not a folder. Open the folder of a project.");
        return;
    }
    let core = shell.engine.core().clone();
    let added = tokio::task::spawn_blocking(move || enigma::sys::open_folder(&core, &path)).await;
    match added {
        Ok(Ok((repo, created))) => {
            tracing::info!(created, "a project opened");
            remember(&shell, &repo.id);
            crate::menu::refresh(app);
            shell.show_project(&repo.id, Some("home"));
        }
        Ok(Err(e)) => notice(app, "Moss could not open the folder.", &e.message),
        Err(_) => notice(app, "Moss could not open the folder.", "The folder did not open."),
    }
}

fn remember(shell: &Arc<Shell>, repo_id: &str) {
    shell.recent.lock().unwrap_or_else(|e| e.into_inner()).touch(repo_id);
}
