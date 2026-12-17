//! The menus of Moss, as native menus: Moss, File, Edit, View, Window and Help.
//!
//! The page gets each key first (WKWebView asks the page before the menu), so
//! a key that Moss uses itself stays with Moss, and a key that Moss does not
//! use goes to the menu.

use crate::recent;
use crate::shell::{Shell, shell};
use std::sync::Arc;
use tauri::menu::{AboutMetadataBuilder, CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

const NAME: &str = "Moss";

/// Make the menu again (the list of recent projects changed) and set it. It can run on any thread.
pub fn refresh(app: &AppHandle) {
    let inner = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Err(e) = install(&inner) {
            tracing::warn!("the menu was not set: {e}");
        }
    });
}

/// Make the menu and set it as the menu of the app. Run it on the main thread.
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    let shell = shell(app);
    let menu = build(app, &shell)?;
    app.set_menu(menu)?;
    Ok(())
}

fn build(app: &AppHandle, shell: &Arc<Shell>) -> tauri::Result<Menu<tauri::Wry>> {
    let core = shell.engine.core();
    let repos = core.repos.list();
    let order = {
        let recent = shell.recent.lock().unwrap_or_else(|e| e.into_inner());
        recent::order(&repos, recent.ids())
    };

    // Open Recent: the projects, the last opened first.
    let recent_menu = Submenu::new(app, "Open Recent", true)?;
    if order.is_empty() {
        recent_menu.append(&MenuItem::with_id(app, "no-recent", "No Recent Projects", false, None::<&str>)?)?;
    }
    for repo in &order {
        let label = recent::label(&repo.name, &repo.root, &core.home);
        // A project whose folder is gone shows, but does not open.
        let enabled = repo.root.is_dir();
        recent_menu.append(&MenuItem::with_id(app, format!("recent:{}", repo.id), label, enabled, None::<&str>)?)?;
    }

    let about = AboutMetadataBuilder::new()
        .name(Some(NAME))
        .version(Some(env!("CARGO_PKG_VERSION")))
        .copyright(Some("Copyright \u{a9} 2026 Moss"))
        .build();
    let app_menu = Submenu::with_items(
        app,
        NAME,
        true,
        &[
            &PredefinedMenuItem::about(app, Some("About Moss"), Some(about))?,
            &MenuItem::with_id(app, "update-check", "Check for Updates\u{2026}", true, None::<&str>)?,
            &CheckMenuItem::with_id(
                app,
                "update-auto",
                "Check for Updates Automatically",
                true,
                crate::update::automatic(app),
                None::<&str>,
            )?,
            &PredefinedMenuItem::separator(app)?,
            &MenuItem::with_id(app, "settings", "Settings\u{2026}", true, Some("CmdOrCtrl+,"))?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::services(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::hide(app, Some("Hide Moss"))?,
            &PredefinedMenuItem::hide_others(app, None)?,
            &PredefinedMenuItem::show_all(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::quit(app, Some("Quit Moss"))?,
        ],
    )?;

    let file_menu = Submenu::with_items(
        app,
        "File",
        true,
        &[
            &MenuItem::with_id(app, "open-folder", "Open Folder\u{2026}", true, Some("CmdOrCtrl+O"))?,
            &recent_menu,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::close_window(app, Some("Close Window"))?,
        ],
    )?;

    let edit_menu = Submenu::with_items(
        app,
        "Edit",
        true,
        &[
            &PredefinedMenuItem::undo(app, None)?,
            &PredefinedMenuItem::redo(app, None)?,
            &PredefinedMenuItem::separator(app)?,
            &PredefinedMenuItem::cut(app, None)?,
            &PredefinedMenuItem::copy(app, None)?,
            &PredefinedMenuItem::paste(app, None)?,
            &PredefinedMenuItem::select_all(app, None)?,
        ],
    )?;

    let view_menu = Submenu::new(app, "View", true)?;
    // Reload is for the work on the screens: a release build has no Reload.
    if cfg!(debug_assertions) {
        view_menu.append(&MenuItem::with_id(app, "reload", "Reload", true, Some("CmdOrCtrl+R"))?)?;
        view_menu.append(&PredefinedMenuItem::separator(app)?)?;
    }
    view_menu.append(&PredefinedMenuItem::fullscreen(app, None)?)?;

    let window_menu = Submenu::with_items(
        app,
        "Window",
        true,
        &[&PredefinedMenuItem::minimize(app, None)?, &PredefinedMenuItem::maximize(app, Some("Zoom"))?],
    )?;
    let help_menu = Submenu::with_items(
        app,
        "Help",
        true,
        &[
            &MenuItem::with_id(app, "show-logs", "Show the Logs in Finder", true, None::<&str>)?,
            &MenuItem::with_id(app, "show-data", "Show the Data Folder of Moss", true, None::<&str>)?,
        ],
    )?;

    let menu = Menu::with_items(app, &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu, &help_menu])?;
    // macOS adds its own items to these two: the list of windows, and the search of the Help menu.
    window_menu.set_as_windows_menu_for_nsapp()?;
    help_menu.set_as_help_menu_for_nsapp()?;
    Ok(menu)
}

/// A click on one of our own items.
pub fn on_event(app: &AppHandle, id: &str) {
    let app = app.clone();
    match id {
        "open-folder" => {
            tauri::async_runtime::spawn(async move { crate::open::choose_and_open(&app).await });
        }
        "settings" => {
            // The window comes first: Settings is a room of the page.
            crate::open::show_window(&app);
            shell(&app).command("settings");
        }
        "reload" if cfg!(debug_assertions) => {
            if let Some(w) = app.get_webview_window(crate::shell::WINDOW) {
                let _ = w.reload();
            }
        }
        "update-check" => crate::update::check_now(&app),
        "update-auto" => crate::update::toggle_automatic(&app),
        "show-logs" => reveal(&app, shell(&app).log_dir.clone()),
        "show-data" => reveal(&app, shell(&app).data_dir.clone()),
        other => {
            if let Some(repo_id) = other.strip_prefix("recent:") {
                let repo_id = repo_id.to_owned();
                tauri::async_runtime::spawn(async move { crate::open::open_recent(&app, &repo_id).await });
            }
        }
    }
}

/// Show a folder of the app in the Finder.
fn reveal(app: &AppHandle, dir: std::path::PathBuf) {
    if !dir.is_dir() {
        let _ = std::fs::create_dir_all(&dir);
    }
    if app.opener().open_path(dir.to_string_lossy(), None::<&str>).is_err() {
        tracing::warn!("the Finder did not open a folder of the app");
    }
}
