//! Moss.app: the Mac app of Moss. A Tauri window around the screens of Moss,
//! with Enigma (the engine) inside the same process.
//!
//! - The page calls one command, `enigma_call` (`shell.rs`), and listens to the
//!   event `enigma://event`.
//! - The dialogs are the dialogs of macOS (`host.rs`). Links open in your
//!   browser, http and https only (`links.rs`).
//! - The menus (`menu.rs`) and the folders that come from the menu, the Dock
//!   and the Finder (`open.rs`) are native.
//! - The window (`window.rs`) hides when you close it, and comes back from the Dock.
//! - The self-update (`update.rs`): Moss › Check for Updates…, checked with the keys of the seal.

mod bounds;
mod host;
mod limits;
mod links;
mod logs;
mod menu;
mod open;
mod recent;
pub mod seal;
mod shell;
mod shellpath;
pub mod update;
mod window;

use enigma::{CoreOptions, store::KeychainKey};
use std::os::unix::fs::DirBuilderExt;
use std::sync::Arc;
use tauri::{AppHandle, Manager, RunEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

/// Folders that came before the engine was ready. macOS tells the app which folder it was opened
/// with before the app has started (`RunEvent::Opened` comes before `setup`), so these wait here.
static EARLY_FOLDERS: std::sync::Mutex<Vec<std::path::PathBuf>> = std::sync::Mutex::new(Vec::new());

/// Open the folders that came with a start, or keep them until the engine is ready.
fn folders_arrive(app: &AppHandle, paths: Vec<std::path::PathBuf>) {
    if app.try_state::<Arc<shell::Shell>>().is_some() {
        open::open_folders(app, paths);
    } else {
        let mut early = EARLY_FOLDERS.lock().unwrap_or_else(|e| e.into_inner());
        early.extend(paths);
        early.truncate(open::MAX_AT_ONCE);
    }
}

/// The identifier of the app (`identifier` in tauri.conf.json): its folders in `~/Library` are named by it.
const IDENTIFIER: &str = "dev.moss.ide";

/// The folder of the log, before Tauri can tell it: `~/Library/Logs/<identifier>`.
fn early_log_dir() -> Option<std::path::PathBuf> {
    let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
    Some(std::path::PathBuf::from(home).join("Library/Logs").join(IDENTIFIER))
}

pub fn run() {
    // First of all, before the app has other threads: the log, and the PATH of your login shell
    // (an app from the Finder has a short PATH, and the tools of Enigma need yours), and the number
    // of files that it may keep open (an app from the Finder may keep 256).
    if let Some(dir) = early_log_dir() {
        logs::init(&dir);
    }
    // The tamper lock: before the engine, before any window, and before the code that reads your
    // shell (`shellpath`). A changed app shows one dialog and ends. No way around it.
    let sealed = seal::check_at_start();
    let context = tauri::generate_context!();
    if let Err(what) = sealed {
        refuse(context, &what);
        return;
    }
    limits::raise_open_files();
    shellpath::apply();

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![shell::enigma_call])
        .setup(|app| {
            start(app.handle());
            Ok(())
        })
        .on_menu_event(|app, event| menu::on_event(app, event.id().as_ref()))
        .on_window_event(window::on_event)
        .build(context);
    let app = match app {
        Ok(app) => app,
        Err(e) => {
            eprintln!("Moss could not start: {e}");
            std::process::exit(1);
        }
    };
    app.run(|app, event| match event {
        // A folder from the Finder, the Dock icon, or `open -a Moss <folder>`.
        RunEvent::Opened { urls } => {
            let paths = urls.iter().filter(|u| u.scheme() == "file").filter_map(|u| u.to_file_path().ok()).collect();
            folders_arrive(app, paths);
        }
        // The Dock icon: the window comes back.
        RunEvent::Reopen { .. } => open::show_window(app),
        RunEvent::ExitRequested { .. } => {
            tracing::debug!("an exit is requested");
            if let Some(shell) = app.try_state::<Arc<shell::Shell>>() {
                shell.quitting.store(true, std::sync::atomic::Ordering::SeqCst);
            }
            window::remember_now(app);
        }
        // Quit stops the terminals and the servers that Enigma started.
        RunEvent::Exit => {
            if let Some(shell) = app.try_state::<Arc<shell::Shell>>() {
                shell.quitting.store(true, std::sync::atomic::Ordering::SeqCst);
                window::remember_now(app);
                shell.stop_children();
                tracing::info!("Moss quits");
            }
        }
        _ => {}
    });
}

/// A changed app (the tamper lock, `seal`): one dialog, then the end. This is a small app of its
/// own, with no engine, no window, no command and no menu of Moss, and it has no way to go on.
fn refuse(context: tauri::Context<tauri::Wry>, what: &str) {
    let message = seal::damaged_message(what);
    let built = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            let quit = app.handle().clone();
            app.dialog()
                .message(message)
                .title("Moss is damaged.")
                .kind(MessageDialogKind::Error)
                .buttons(MessageDialogButtons::Ok)
                .show(move |_| quit.exit(1));
            Ok(())
        })
        .build(context);
    if let Ok(app) = built {
        app.run(|_, _| {});
    }
    std::process::exit(1);
}

/// Start Enigma, the menu and the window. A start that fails says why in a dialog, and ends.
fn start(app: &AppHandle) {
    match try_start(app) {
        Ok(()) => {}
        Err(message) => {
            tracing::error!("Moss did not start: {message}");
            let quit = app.clone();
            app.dialog()
                .message(format!("{message}\n\nThe log is in ~/Library/Logs/dev.moss.ide."))
                .title("Moss could not start.")
                .kind(MessageDialogKind::Error)
                .buttons(MessageDialogButtons::Ok)
                .show(move |_| quit.exit(1));
        }
    }
}

fn try_start(app: &AppHandle) -> Result<(), String> {
    let paths = app.path();
    let data_dir = paths.app_data_dir().map_err(|e| e.to_string())?;
    let log_dir = paths.app_log_dir().map_err(|e| e.to_string())?;
    let home = paths.home_dir().map_err(|e| e.to_string())?;
    let _ = std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&data_dir);
    logs::init(&log_dir);
    tracing::info!(version = env!("CARGO_PKG_VERSION"), "Moss starts");

    let host = Arc::new(host::TauriHost { app: app.clone() });
    let options = CoreOptions {
        data_dir: data_dir.join("enigma"),
        home,
        keys: Box::new(KeychainKey { service: "dev.moss.enigma".into(), account: "sealed-store".into() }),
        host,
    };
    let for_calls = app.clone();
    // The built-in TypeScript server: the native compiler of TypeScript 7 that Moss.app ships.
    let tsc = paths.resource_dir().ok().map(|d| d.join("tsc/tsc")).filter(|p| p.is_file());
    let modules = enigma::Modules { tsc, ..Default::default() };
    // The modules may start tasks when they register: build the engine inside the runtime.
    let engine = tauri::async_runtime::block_on(async move {
        enigma::build_with(options, modules, |r, core| links::register(r, core, for_calls))
    })
    .map_err(|e| e.message)?;
    tracing::info!("the engine started");

    let shell = Arc::new(shell::Shell::new(engine, data_dir, log_dir));
    app.manage(shell.clone());
    shell::spawn_event_pump(app.clone(), shell);
    menu::install(app).map_err(|e| e.to_string())?;
    window::create(app).map_err(|e| e.to_string())?;
    update::start(app);
    // The folders that the start came with: from `open -a Moss <folder>`, or a folder on the icon.
    let early = std::mem::take(&mut *EARLY_FOLDERS.lock().unwrap_or_else(|e| e.into_inner()));
    if !early.is_empty() {
        open::open_folders(app, early);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_identifier_is_the_one_of_the_config() {
        let config: serde_json::Value = serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["identifier"], super::IDENTIFIER);
    }
}
