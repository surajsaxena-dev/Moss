//! The window of Moss: a hidden title bar over the page, the traffic lights
//! where the top bar of Moss leaves room for them, the colors of the theme, the
//! place and size that you left, and Close Window that hides.

use crate::bounds::{self, Placed, Rect};
use crate::shell::{self, Shell, WINDOW};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::window::Color;
use tauri::{
    AppHandle, Manager, Monitor, Theme, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent,
};

/// The backgrounds of the two themes of Moss: Midnight (dark) and Pastel (light).
const BACKGROUND_DARK: Color = Color(0x0B, 0x0A, 0x10, 0xFF);
const BACKGROUND_LIGHT: Color = Color(0xF6, 0xEE, 0xF5, 0xFF);

/// The window shows at the latest this long after its start, even when the page is slow.
const SHOW_AFTER: Duration = Duration::from_millis(1500);
/// A move or a resize is saved when it has been still for this long.
const SAVE_AFTER: Duration = Duration::from_millis(300);

fn background(theme: Theme) -> Color {
    match theme {
        Theme::Light => BACKGROUND_LIGHT,
        _ => BACKGROUND_DARK,
    }
}

fn logical_work_area(m: &Monitor) -> Rect {
    let scale = m.scale_factor();
    let area = m.work_area();
    Rect {
        x: f64::from(area.position.x) / scale,
        y: f64::from(area.position.y) / scale,
        width: f64::from(area.size.width) / scale,
        height: f64::from(area.size.height) / scale,
    }
}

fn bounds_file(shell: &Shell) -> std::path::PathBuf {
    shell.data_dir.join("window.json")
}

/// Make the window. It starts hidden, and shows when the page has loaded.
pub fn create(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let shell = shell::shell(app);
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == WINDOW)
        .cloned()
        .ok_or_else(|| tauri::Error::WindowNotFound)?;

    let areas: Vec<Rect> = app.available_monitors().unwrap_or_default().iter().map(logical_work_area).collect();
    let main = app
        .primary_monitor()
        .ok()
        .flatten()
        .map(|m| logical_work_area(&m))
        .or_else(|| areas.first().copied())
        .unwrap_or(Rect { x: 0.0, y: 0.0, width: 1440.0, height: 900.0 });
    let placed = bounds::fit(bounds::load(&bounds_file(&shell)), &areas, &main);

    let opener = app.clone();
    let window = WebviewWindowBuilder::from_config(app, &config)?
        .position(placed.rect.x, placed.rect.y)
        .inner_size(placed.rect.width, placed.rect.height)
        .background_color(BACKGROUND_DARK)
        // No developer tools in a release build: `tauri` has no `devtools` feature here.
        .devtools(cfg!(debug_assertions))
        // The window shows the app and nothing else: a link that is not the app never loads here.
        .on_navigation(shell::is_app_url)
        // A new window never opens. A web link that tried to open one goes to your browser.
        .on_new_window(move |url, _features| {
            crate::links::open_in_browser(&opener, url.as_str());
            NewWindowResponse::Deny
        })
        .on_page_load(|window, payload| match payload.event() {
            PageLoadEvent::Started => {
                // A page that loads (the first one, or a reload) is a new connection.
                shell::shell(window.app_handle()).new_conn();
            }
            PageLoadEvent::Finished => {
                // The address of the page is not logged: it can hold a token.
                tracing::info!("the page loaded");
                let _ = window.show();
            }
        })
        .build()?;

    // The theme of the Mac decides the color behind the page until the page paints.
    if let Ok(theme) = window.theme() {
        let _ = window.set_background_color(Some(background(theme)));
    }
    if placed.maximized {
        let _ = window.maximize();
    }
    // A slow page does not keep the window away.
    let late = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SHOW_AFTER).await;
        let _ = late.show();
    });
    tracing::info!("the window is made");
    Ok(window)
}

/// The events of the window: Close Window hides it, the place is saved, and the theme changes the
/// color. Drags stay with WebKit ("dragDropEnabled": false), so the drag and drop of the screens
/// works: moving files in the tree, a branch onto another, files from the Finder into a project.
/// A folder opens from a drop on the Dock icon (RunEvent::Opened), the File menu or the start.
pub fn on_event(window: &Window, event: &WindowEvent) {
    if window.label() != WINDOW {
        return;
    }
    let app = window.app_handle();
    let shell = shell::shell(app);
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            remember_soon(app, &shell);
            // Close Window hides the window. Moss still runs, and the Dock icon brings it back.
            if shell.quitting.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_close();
            if window.is_fullscreen().unwrap_or(false) {
                // Leave full screen first: a hidden full-screen window leaves an empty space.
                shell.hide_when_windowed.store(true, Ordering::SeqCst);
                let _ = window.set_fullscreen(false);
            } else {
                let _ = window.hide();
            }
        }
        WindowEvent::Resized(_) => {
            if shell.hide_when_windowed.load(Ordering::SeqCst) && !window.is_fullscreen().unwrap_or(true) {
                shell.hide_when_windowed.store(false, Ordering::SeqCst);
                let _ = window.hide();
            }
            remember_soon(app, &shell);
        }
        WindowEvent::Moved(_) => remember_soon(app, &shell),
        WindowEvent::ThemeChanged(theme) => {
            if let Some(w) = app.get_webview_window(WINDOW) {
                let _ = w.set_background_color(Some(background(*theme)));
            }
        }
        _ => {}
    }
}

/// Save the place of the window when it has been still for a moment.
fn remember_soon(app: &AppHandle, shell: &Arc<Shell>) {
    let tick = shell.bounds_tick.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    let shell = shell.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(SAVE_AFTER).await;
        if shell.bounds_tick.load(Ordering::SeqCst) != tick {
            return;
        }
        let Some(window) = app.get_webview_window(WINDOW) else { return };
        // A window in full screen, or in the Dock, has no place of its own to keep.
        if window.is_fullscreen().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
            return;
        }
        let file = bounds_file(&shell);
        let maximized = window.is_maximized().unwrap_or(false);
        let scale = window.scale_factor().unwrap_or(1.0);
        let current = match (window.outer_position(), window.outer_size()) {
            (Ok(p), Ok(s)) => Some(Rect {
                x: f64::from(p.x) / scale,
                y: f64::from(p.y) / scale,
                width: f64::from(s.width) / scale,
                height: f64::from(s.height) / scale,
            }),
            _ => None,
        };
        // A zoomed window keeps the size from before the zoom: that is where it comes back to.
        let rect = if maximized { bounds::load(&file).map(|p| p.rect).or(current) } else { current };
        let Some(rect) = rect else { return };
        let saved = tokio::task::spawn_blocking(move || bounds::save(&file, &Placed { rect, maximized })).await;
        if !matches!(saved, Ok(Ok(()))) {
            tracing::warn!("the place of the window was not saved");
        }
    });
}

/// Save the place now (Quit).
pub fn remember_now(app: &AppHandle) {
    let shell = shell::shell(app);
    let Some(window) = app.get_webview_window(WINDOW) else {
        tracing::debug!("no window to keep the place of");
        return;
    };
    if window.is_fullscreen().unwrap_or(false) || window.is_minimized().unwrap_or(false) {
        return;
    }
    let file = bounds_file(&shell);
    let scale = window.scale_factor().unwrap_or(1.0);
    let maximized = window.is_maximized().unwrap_or(false);
    let (Ok(p), Ok(s)) = (window.outer_position(), window.outer_size()) else {
        tracing::debug!("the place of the window is not known");
        return;
    };
    let current = Rect {
        x: f64::from(p.x) / scale,
        y: f64::from(p.y) / scale,
        width: f64::from(s.width) / scale,
        height: f64::from(s.height) / scale,
    };
    let rect = if maximized { bounds::load(&file).map(|p| p.rect).unwrap_or(current) } else { current };
    match bounds::save(&file, &Placed { rect, maximized }) {
        Ok(()) => tracing::debug!("the place of the window is saved"),
        Err(_) => tracing::warn!("the place of the window was not saved"),
    }
}
