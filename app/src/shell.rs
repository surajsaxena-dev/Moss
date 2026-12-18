//! The shell of the app: the state around the engine, the one command that the
//! page calls (`enigma_call`), and the events that go back to the page.
//!
//! The window has one connection (`Conn`). The page asks `bus.subscribe` for
//! topics, and only the events of those topics go to the page, as the Tauri
//! event `enigma://event` with `{ event, seq, data }`. A page that loads again
//! (a reload) gets a new connection, and the old one ends, so the terminals of
//! the old page stop.

use crate::recent::Recent;
use enigma::{Conn, Engine, EngineError, Scope};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64};
use std::sync::{Arc, Mutex, RwLock};
use tauri::{AppHandle, Emitter, Manager, State, Webview};
use url::Url;

/// The label of the window.
pub const WINDOW: &str = "main";
/// The Tauri event that carries the events of Enigma to the page.
pub const EVENT: &str = "enigma://event";
/// The event that tells the page to show a project.
pub const OPEN_EVENT: &str = "app.open";

pub struct Shell {
    pub engine: Engine,
    /// The data folder of the app (`~/Library/Application Support/dev.moss.ide`).
    pub data_dir: PathBuf,
    /// The folder of the log (`~/Library/Logs/dev.moss.ide`).
    pub log_dir: PathBuf,
    pub recent: Mutex<Recent>,
    /// True after Quit: Close Window hides the window, but a quit lets it go.
    pub quitting: AtomicBool,
    /// Close Window in full screen leaves full screen first, then hides.
    pub hide_when_windowed: AtomicBool,
    /// Counts the moves and the resizes, so only the last one of a series is saved.
    pub bounds_tick: AtomicU64,
    conn: RwLock<Arc<Conn>>,
    /// Projects to show, that came before the page listened.
    pending: Mutex<Vec<Value>>,
}

impl Shell {
    pub fn new(engine: Engine, data_dir: PathBuf, log_dir: PathBuf) -> Self {
        let recent = Recent::load(data_dir.join("recent.json"));
        Self {
            engine,
            data_dir,
            log_dir,
            recent: Mutex::new(recent),
            quitting: AtomicBool::new(false),
            hide_when_windowed: AtomicBool::new(false),
            bounds_tick: AtomicU64::new(0),
            conn: RwLock::new(Conn::new()),
            pending: Mutex::new(Vec::new()),
        }
    }

    pub fn conn(&self) -> Arc<Conn> {
        self.conn.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// A page loads: it gets a new connection, and the connection of the page before ends.
    pub fn new_conn(&self) {
        let fresh = Conn::new();
        let old = std::mem::replace(&mut *self.conn.write().unwrap_or_else(|e| e.into_inner()), fresh);
        self.engine.disconnect(&old);
    }

    /// The page listens for projects to show: it subscribed to `app.open`.
    fn page_listens(&self) -> bool {
        self.conn().topics.matches(OPEN_EVENT)
    }

    /// Tell the page to show a project. Before the page listens, the project waits in a queue.
    pub fn show_project(&self, repo_id: &str, room: Option<&str>) {
        let payload = match room {
            Some(room) => json!({ "repoId": repo_id, "room": room }),
            None => json!({ "repoId": repo_id }),
        };
        {
            let mut waiting = self.pending.lock().unwrap_or_else(|e| e.into_inner());
            waiting.push(payload);
            // A page that never listens must not make the queue grow without end.
            const MAX_WAITING: usize = 16;
            if waiting.len() > MAX_WAITING {
                waiting.remove(0);
            }
        }
        self.flush_pending();
    }

    /// The projects that waited go out, in order, once the page listens. The lock stays while
    /// they go out, so two callers never swap their order. It also covers the page that
    /// subscribes right now: it calls this after its `bus.subscribe`.
    pub fn flush_pending(&self) {
        let mut waiting = self.pending.lock().unwrap_or_else(|e| e.into_inner());
        if waiting.is_empty() || !self.page_listens() {
            return;
        }
        for payload in waiting.drain(..) {
            self.engine.core().bus.publish(OPEN_EVENT, payload);
        }
    }

    /// A command of the menu for the page (`Settings…`).
    pub fn command(&self, id: &str) {
        self.engine.core().bus.publish("app.command", json!({ "id": id }));
    }

    /// Quit, from the main thread: see `stop`.
    pub fn stop_children(&self) {
        tauri::async_runtime::block_on(self.stop());
    }

    /// Quit: what needs the consent "shell" (terminals, language servers) stops, the
    /// connection of the page ends, and every module stops the processes that it started
    /// (terminals, language servers, debug runs, kernels, VS Code), so none outlives Moss.
    /// The consents themselves stay as they are.
    pub async fn stop(&self) {
        let core = self.engine.core();
        for repo in &core.repos.list() {
            core.repo_closed(&repo.id, Some(Scope::Shell));
        }
        self.engine.disconnect(&self.conn());
        core.shutdown(std::time::Duration::from_secs(4)).await;
    }
}

/// True for the pages that are the app: the bundled screens, and (in a debug build) the Vite
/// server of the work on the screens (`devUrl` in tauri.conf.json).
pub fn is_app_url(url: &Url) -> bool {
    let bundled = url.scheme() == "tauri" && url.host_str() == Some("localhost");
    let dev = cfg!(debug_assertions)
        && url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(7378);
    bundled || dev
}

/// A page of this Mac that the app shows in a frame of its own: the page of an extension, your app
/// in Launch, code-server. Plain http on 127.0.0.1 or localhost, with no user or password: what
/// `frame-src` of the CSP in tauri.conf.json allows.
pub fn is_local_page(url: &Url) -> bool {
    url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost"))
        && url.username().is_empty()
        && url.password().is_none()
}

/// What may load in the window. WebKit asks the same question for the frames inside the page, and
/// does not say which frame asks, so the local pages of the frames pass here too. The window itself
/// stays on the app: `on_page_load` in window.rs takes it back from any other page.
pub fn may_load(url: &Url) -> bool {
    is_app_url(url) || is_local_page(url)
}

/// The one command of the page. It resolves with the result of the call, or fails with
/// `{ code, message, details? }`.
#[tauri::command]
pub async fn enigma_call(
    webview: Webview,
    shell: State<'_, Arc<Shell>>,
    call: String,
    args: Option<Value>,
) -> Result<Value, EngineError> {
    // Only the page of the app, in the window of the app. The capability says the same; this
    // is the second lock.
    let from_app = webview.label() == WINDOW && webview.url().is_ok_and(|u| is_app_url(&u));
    if !from_app {
        tracing::warn!("a call came from a page that is not the app");
        return Err(EngineError::denied("This page may not call Moss."));
    }
    let conn = shell.conn();
    let result = shell.engine.call(&conn, &call, args.unwrap_or(Value::Null)).await;
    match &result {
        // The name of the call, never its arguments.
        Ok(_) => tracing::debug!(call = %call, "call ok"),
        Err(e) => tracing::debug!(call = %call, code = e.code, "call failed"),
    }
    if result.is_ok() && call == "bus.subscribe" {
        shell.flush_pending();
    }
    result
}

/// Carry the events of Enigma to the page, for the topics that the page subscribed to. The
/// menu of recent projects follows the list of projects.
pub fn spawn_event_pump(app: AppHandle, shell: Arc<Shell>) {
    let mut events = shell.engine.core().bus.subscribe();
    tauri::async_runtime::spawn(async move {
        loop {
            match events.recv().await {
                Ok(frame) => {
                    if matches!(frame.event.as_str(), "repo.mounted" | "repo.unmounted") {
                        crate::menu::refresh(&app);
                    }
                    if shell.conn().wants(&frame)
                        && let Err(e) = app.emit_to(WINDOW, EVENT, &frame)
                    {
                        tracing::debug!("an event did not reach the page: {e}");
                    }
                }
                // A page that is slow loses the oldest events: the bus holds 8192.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    tracing::warn!("the page missed {n} events");
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
            }
        }
    });
}

pub fn shell(app: &AppHandle) -> Arc<Shell> {
    app.state::<Arc<Shell>>().inner().clone()
}

#[cfg(test)]
mod tests {
    use super::*;
    use enigma::store::MemoryKey;
    use enigma::{CoreOptions, FixedHost};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[test]
    fn only_the_app_pages_are_the_app() {
        let yes = |s: &str| is_app_url(&Url::parse(s).unwrap());
        assert!(yes("tauri://localhost/"));
        assert!(yes("tauri://localhost/index.html"));
        assert!(!yes("tauri://evil/"));
        assert!(!yes("https://localhost/"));
        assert!(!yes("https://example.com/"));
        assert!(!yes("http://127.0.0.1:8000/"));
        assert!(!yes("file:///index.html"));
        assert!(!yes("ipc://localhost/"));
        // The Vite server is the app in a debug build only.
        assert_eq!(yes("http://127.0.0.1:7378/"), cfg!(debug_assertions));
        assert!(!yes("http://localhost:7378/"));
    }

    #[test]
    fn the_frames_of_the_app_load_and_nothing_else() {
        let may = |s: &str| may_load(&Url::parse(s).unwrap());
        assert!(may("tauri://localhost/index.html"));
        // The page of an extension, your app in Launch, code-server.
        assert!(may("http://127.0.0.1:7348/4c9e1d0ca9d5/view/ed816560c9de"));
        assert!(may("http://localhost:5173/"));
        assert!(may("http://127.0.0.1:7340/?folder=/x"));
        for other in [
            "https://localhost/",
            "https://example.com/",
            "http://example.com/",
            "http://127.0.0.2:80/",
            "http://localhost.example.com/",
            "http://user:pw@127.0.0.1:7348/",
            "http://[::1]:7348/",
            "file:///etc/passwd",
            "data:text/html,<b>x</b>",
            "javascript:alert(1)",
            "tauri://evil/",
        ] {
            assert!(!may(other), "{other}");
        }
    }

    /// A shell around a real engine in a temporary folder.
    fn shell_in(dir: &std::path::Path) -> Shell {
        std::fs::create_dir_all(dir.join("home")).unwrap();
        let engine = enigma::build(CoreOptions {
            data_dir: dir.join("data"),
            home: dir.join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(false)),
        })
        .unwrap();
        Shell::new(engine, dir.join("app"), dir.join("logs"))
    }

    async fn subscribe(shell: &Shell, topics: &[&str]) {
        shell.engine.call(&shell.conn(), "bus.subscribe", json!({ "topics": topics })).await.unwrap();
        shell.flush_pending();
    }

    fn drain(rx: &mut tokio::sync::broadcast::Receiver<enigma::EventFrame>) -> Vec<enigma::EventFrame> {
        std::iter::from_fn(|| rx.try_recv().ok()).collect()
    }

    #[tokio::test]
    async fn a_project_waits_until_the_page_listens_and_then_goes_in_order() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell_in(dir.path());
        let mut rx = shell.engine.core().bus.subscribe();

        // The page has not subscribed: nothing goes out, two projects wait.
        shell.show_project("r_first00001", Some("home"));
        shell.show_project("r_second0002", None);
        assert!(drain(&mut rx).is_empty());

        // A subscription to other topics is not listening for projects.
        subscribe(&shell, &["fs.*"]).await;
        assert!(drain(&mut rx).is_empty());

        // The page subscribes to `app.*`: the projects go out, the first one first.
        subscribe(&shell, &["app.*"]).await;
        let out = drain(&mut rx);
        assert_eq!(out.len(), 2);
        assert!(out.iter().all(|f| f.event == "app.open"));
        assert_eq!(out[0].data, json!({ "repoId": "r_first00001", "room": "home" }));
        assert_eq!(out[1].data, json!({ "repoId": "r_second0002" }));

        // From now on a project goes out at once, and only once.
        shell.show_project("r_third00003", Some("home"));
        shell.flush_pending();
        let out = drain(&mut rx);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].data["repoId"], "r_third00003");
    }

    #[tokio::test]
    async fn the_queue_of_projects_has_a_limit() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell_in(dir.path());
        let mut rx = shell.engine.core().bus.subscribe();
        for i in 0..40 {
            shell.show_project(&format!("r_project{i:04}"), None);
        }
        subscribe(&shell, &["app.open"]).await;
        let out = drain(&mut rx);
        assert_eq!(out.len(), 16);
        // The newest 16 stay.
        assert_eq!(out[15].data["repoId"], "r_project0039");
        assert_eq!(out[0].data["repoId"], "r_project0024");
    }

    #[tokio::test]
    async fn a_page_that_loads_again_gets_a_new_connection_and_the_old_one_ends() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell_in(dir.path());
        let ended = Arc::new(AtomicUsize::new(0));
        let last = Arc::new(std::sync::Mutex::new(Vec::new()));
        {
            let (ended, last) = (ended.clone(), last.clone());
            shell.engine.core().on_disconnect(move |id| {
                ended.fetch_add(1, Ordering::SeqCst);
                last.lock().unwrap().push(id);
            });
        }
        let first = shell.conn();
        subscribe(&shell, &["app.*", "repo.*"]).await;
        assert!(shell.page_listens());

        shell.new_conn();
        let second = shell.conn();
        assert_ne!(first.id, second.id);
        assert_eq!(ended.load(Ordering::SeqCst), 1);
        assert_eq!(*last.lock().unwrap(), vec![first.id]);
        // The new connection has no subscription yet: the page must subscribe again, and the
        // subscriptions of the old page do not pile up.
        assert!(!shell.page_listens());
        let mut rx = shell.engine.core().bus.subscribe();
        shell.show_project("r_afterreload", None);
        assert!(drain(&mut rx).is_empty());
        for _ in 0..3 {
            shell.new_conn();
            subscribe(&shell, &["app.*"]).await;
        }
        assert_eq!(ended.load(Ordering::SeqCst), 4);
        assert_eq!(drain(&mut rx).iter().filter(|f| f.event == "app.open").count(), 1);
    }

    #[tokio::test]
    async fn events_are_for_the_connections_that_want_them() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell_in(dir.path());
        let mut rx = shell.engine.core().bus.subscribe();
        subscribe(&shell, &["term.*"]).await;
        let conn = shell.conn();
        let bus = &shell.engine.core().bus;
        bus.publish("term.opened", json!({}));
        bus.publish_to("term.data", json!({}), &[conn.id]);
        bus.publish_to("term.data", json!({}), &[conn.id + 1000]);
        bus.publish("fs.changed", json!({}));
        let wanted: Vec<_> = drain(&mut rx).into_iter().filter(|f| conn.wants(f)).map(|f| f.event).collect();
        assert_eq!(wanted, ["term.opened", "term.data"]);
    }

    #[tokio::test]
    async fn settings_goes_out_as_a_command() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell_in(dir.path());
        let mut rx = shell.engine.core().bus.subscribe();
        shell.command("settings");
        let out = drain(&mut rx);
        assert_eq!((out[0].event.as_str(), out[0].data.clone()), ("app.command", json!({ "id": "settings" })));
    }

    #[tokio::test]
    async fn quit_stops_what_needs_the_shell_consent_and_keeps_the_consents() {
        let dir = tempfile::tempdir().unwrap();
        let shell = shell_in(dir.path());
        let project = dir.path().join("project");
        std::fs::create_dir(&project).unwrap();
        let (repo, _) = enigma::sys::open_folder(shell.engine.core(), &project).unwrap();
        shell.engine.core().repos.set(&repo.id, Scope::Shell, true).unwrap();

        let stopped = Arc::new(std::sync::Mutex::new(Vec::new()));
        let ended = Arc::new(AtomicUsize::new(0));
        {
            let stopped = stopped.clone();
            shell.engine.core().on_repo_closed(move |id, scope| stopped.lock().unwrap().push((id.to_owned(), scope)));
            let ended = ended.clone();
            shell.engine.core().on_disconnect(move |_| {
                ended.fetch_add(1, Ordering::SeqCst);
            });
        }
        shell.stop().await;
        assert_eq!(*stopped.lock().unwrap(), vec![(repo.id.clone(), Some(Scope::Shell))]);
        assert_eq!(ended.load(Ordering::SeqCst), 1);
        // The consent is still there for the next start, and the project is still in the list.
        assert!(shell.engine.core().repos.require(&repo.id, Scope::Shell).is_ok());
    }
}
