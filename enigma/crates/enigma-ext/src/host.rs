//! The home of the code of extensions: Node.js processes for each project (`host/main.cjs`).
//!
//! - It starts only in a project that allows terminals, because code of an extension can do what a
//!   terminal can. It runs only the extensions that you allowed to run code, each by its own dialog.
//! - It runs behind a fence of macOS (`fence`): no keychain, no keys of SSH and of clouds, no files of
//!   Moss, and no change to the files that a shell or the login starts.
//! - A project has one room (one process) for all its extensions, and a room of its own for each
//!   extension that keeps your sign-in (`OWN_ROOMS`): its fence opens that sign-in, and only for it.
//!   The screens see one home: Enigma gives each question to the room that owns its answer, gives
//!   what Moss says to every room, and joins the lists of the rooms.
//! - Enigma and the process speak over one socket, in the frames of a language server. The screens
//!   speak in paths of the project, as with a language server (`enigma_lsp::uri`).
//! - The process ends when the consent ends, when the project leaves the list and when Moss ends.

use crate::shelf::{Installed, Shelf, Source};
use enigma_core::store::{make_private_dir, write_atomic};
use enigma_core::{Core, EngineError, Repo, Result, Scope};
use enigma_debug::types::Given;
use enigma_lsp::rpc::{CANCELLED, Handlers, Rpc};
use enigma_lsp::uri::{Mapper, file_url};
use enigma_lsp::{LSP_METHODS, Manager};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};
use tokio::io::AsyncReadExt;
use tokio::sync::{mpsc, watch};

/// The oldest Node.js that can load the module "vscode" for both kinds of JavaScript modules.
const NODE: (u32, u32) = (22, 15);
const START_TIME: Duration = Duration::from_secs(40);
const END_TIME: Duration = Duration::from_millis(1500);
const MAX_HOSTS: usize = 4;
const MAX_LOG: usize = 200 * 1024;

macro_rules! files {
    ($($name:literal),+ $(,)?) => { [$(($name, include_str!(concat!("../host/", $name)))),+] };
}
const FILES: [(&str, &str); 16] = files!(
    "main.cjs", "api.cjs", "base.cjs", "basics.cjs", "debug.cjs", "documents.cjs", "enums.cjs", "features.cjs", "files.cjs", "notebooks.cjs", "settings.cjs", "types.cjs",
    "web.cjs", "when.cjs", "window.cjs", "wire.cjs",
);

/// What a screen may say to the extensions, without an answer.
pub const SAYS: [&str; 20] = [
    "textDocument/didOpen",
    "textDocument/didChange",
    "textDocument/didClose",
    "textDocument/didSave",
    "moss/editors",
    "moss/answer",
    "moss/quickEvent",
    "moss/stop",
    "moss/settings",
    "moss/theme",
    "moss/focus",
    "moss/problems",
    "moss/terminalEnded",
    "moss/filed",
    "moss/webEvent",
    "moss/notebook",
    "moss/notebookClose",
    "moss/notebookFront",
    "moss/again",
    "moss/nothing",
];
/// What a screen may ask, besides the questions to a language server.
pub const ASKS: [&str; 22] = [
    "moss/can",
    "moss/listCommands",
    "moss/views",
    "moss/menu",
    "moss/key",
    "moss/run",
    "moss/accept",
    "moss/runStatus",
    "moss/willSave",
    "moss/branch",
    "moss/runBranch",
    "moss/webview",
    "moss/custom",
    "moss/debugFirst",
    "moss/notebookRead",
    "moss/notebookWrite",
    "moss/notebookRun",
    "moss/notebookStop",
    "moss/notebookDraw",
    "textDocument/codeLens",
    "textDocument/inlayHint",
    "textDocument/documentColor",
];

/// Extensions that keep your sign-in, each in a room of its own whose fence lets it reach that sign-in.
/// Only the build from Open VSX whose signature fits: a file or a link of the same name runs with the others.
const OWN_ROOMS: [(&str, Reach); 1] = [("anthropic.claude-code", Reach::ClaudeSignIn)];

/// What the fence of a room opens beyond the fence of all extensions.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reach {
    /// Nothing: the room of all the extensions.
    Shared,
    /// The sign-in of Claude Code: the Keychain of your login, and `~/.claude/.credentials.json`.
    ClaudeSignIn,
}

/// The room of an extension.
fn reach_of(i: &Installed) -> Reach {
    match OWN_ROOMS.iter().find(|(id, _)| i.package.id.eq_ignore_ascii_case(id)) {
        Some((_, reach)) if i.record.signed && matches!(i.record.source, Source::OpenVsx) => *reach,
        _ => Reach::Shared,
    }
}

/// The text of the fence of a room. A later rule wins.
pub fn fence(home: &Path, data: &Path, reach: Reach) -> String {
    let q = |p: PathBuf| format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""));
    let at = |list: &[&str], kind: &str| list.iter().map(|p| format!("({kind} {})", q(home.join(p)))).collect::<Vec<_>>().join(" ");
    let sign_in = reach == Reach::ClaudeSignIn;
    let mut private = vec![
        ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".config/gcloud", ".config/gh", ".config/moss", "Library/Cookies", "Library/Mail", "Library/Messages", "Library/Safari",
        "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Application Support/BraveSoftware", "Library/Application Support/Microsoft Edge",
        "Library/Application Support/Arc",
    ];
    let mut secret = vec![".netrc", ".git-credentials", ".pypirc", ".cargo/credentials.toml", ".codex/auth.json"];
    if !sign_in {
        private.push("Library/Keychains");
        secret.push(".claude/.credentials.json");
    }
    let (private, secret) = (at(&private, "subpath"), at(&secret, "literal"));
    let keychain = if sign_in { "" } else { "(deny mach-lookup (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd.xpc\"))\n" };
    let starts = at(&[".zshrc", ".zshenv", ".zprofile", ".zlogin", ".bashrc", ".bash_profile", ".profile", ".gitconfig"], "literal");
    let agents = at(&["Library/LaunchAgents", "Library/LaunchDaemons", "Applications"], "subpath");
    let own = q(data.to_path_buf());
    let (ext, lsp, state) = (q(data.join("ext")), q(data.join("lsp")), q(data.join("ext").join("state")));
    // Some keep work of theirs under a hidden name in their own folder (the Python debugger of Microsoft).
    // The files that came with an extension, which its signature covers, stay closed for all of them.
    let path = data.join("ext").join("installed").to_string_lossy().into_owned();
    let hidden = format!("^{}/[^/]+/extension/\\.[^/]", path.replace(|c: char| !c.is_ascii_alphanumeric() && c != '/', "."));
    format!(
        "(version 1)\n(allow default)\n(deny file-read* file-write* {private} {secret} (subpath {own}))\n(deny file-write* {starts} {agents} (subpath \"/Applications\"))\n\
         (allow file-read-metadata (literal {own}))\n(allow file-read* (subpath {ext}) (subpath {lsp}))\n(allow file-write* (subpath {state}) (regex #\"{hidden}\"))\n{keychain}"
    )
}

struct Run {
    rpc: Arc<Rpc>,
    pid: i32,
    gone: watch::Receiver<bool>,
}

impl Run {
    fn signal(&self, signal: i32) {
        if !*self.gone.borrow() {
            // SAFETY: the process is our child and leads its own group, and it has not ended.
            unsafe {
                libc::killpg(self.pid, signal);
            }
        }
    }
    async fn ends(&self, time: Duration) -> bool {
        tokio::time::timeout(time, self.gone.clone().wait_for(|g| *g)).await.is_ok()
    }
    /// Let the extensions end, then SIGTERM, then SIGKILL, for the process and everything that it started.
    async fn stop(&self) {
        self.rpc.notify("exit", json!({}));
        if !self.ends(END_TIME).await {
            self.signal(libc::SIGTERM);
            if !self.ends(END_TIME).await {
                self.signal(libc::SIGKILL);
            }
        }
        self.rpc.close("The extensions stopped.");
    }
}

/// One process of a project: the extensions behind one fence.
struct Room {
    reach: Reach,
    /// The commands that the manifests of its extensions name: such a command runs here.
    commands: HashSet<String>,
    run: Run,
    /// What the extensions wrote, by extension and channel.
    logs: Mutex<BTreeMap<(String, String), String>>,
    /// The debug adapters that run here: where their messages go.
    adapters: Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>,
    /// Its status items and the kernels of its notebooks: the screens get those of all rooms in one list.
    status: Mutex<Vec<Value>>,
    kernels: Mutex<Vec<Value>>,
}

/// The extensions of one project.
struct Home {
    repo_id: String,
    root: PathBuf,
    /// The room of all extensions first, when one of them runs code; then the rooms of their own.
    rooms: Vec<Arc<Room>>,
    used: Mutex<Instant>,
    /// The settings of Moss itself, which a screen gave.
    moss: Mutex<Map<String, Value>>,
}

impl Home {
    fn mapper(&self) -> Mapper<'_> {
        Mapper { root: &self.root }
    }
    /// The room of what no extension owns: the features of languages, notebooks, debuggers, saves.
    fn first(&self) -> &Arc<Room> {
        &self.rooms[0]
    }
    fn has(&self, room: &Arc<Room>) -> bool {
        self.rooms.iter().any(|r| Arc::ptr_eq(r, room))
    }
    fn is_closed(&self) -> bool {
        self.rooms.iter().any(|r| r.run.rpc.is_closed())
    }
    fn debugs(&self) -> bool {
        self.rooms.iter().any(|r| !lock(&r.adapters).is_empty())
    }
    fn notify(&self, method: &str, params: &Value) {
        for room in &self.rooms {
            room.run.rpc.notify(method, params.clone());
        }
    }
    fn stop(&self) {
        for room in self.rooms.iter().cloned() {
            tokio::spawn(async move { room.run.stop().await });
        }
    }
    /// A list of all rooms in one: their status items, or the kernels of their notebooks.
    fn joined(&self, of: Part) -> Value {
        Value::Array(self.rooms.iter().flat_map(|r| lock(of(r)).clone()).collect())
    }
}

impl Room {
    fn write(&self, ext: &str, channel: &str, text: &str) {
        let mut logs = lock(&self.logs);
        if logs.len() > 400 && !logs.contains_key(&(ext.to_owned(), channel.to_owned())) {
            return;
        }
        let log = logs.entry((ext.to_owned(), channel.to_owned())).or_default();
        log.push_str(text);
        if log.len() > MAX_LOG {
            let cut = (log.len() - MAX_LOG / 2..log.len()).find(|i| log.is_char_boundary(*i)).unwrap_or(0);
            log.drain(..cut);
        }
    }
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct Hosts {
    core: Arc<Core>,
    shelf: Arc<Shelf>,
    servers: Option<Arc<Manager>>,
    node: Mutex<Option<PathBuf>>,
    all: Mutex<HashMap<String, Arc<Home>>>,
    /// One start at a time, so that two screens do not start two processes.
    starting: tokio::sync::Mutex<()>,
}

/// What a screen gives for a start.
pub struct Start {
    pub theme: String,
    pub colors: Value,
    pub settings: Map<String, Value>,
}

impl Hosts {
    pub fn new(core: &Arc<Core>, shelf: Arc<Shelf>, servers: Option<Arc<Manager>>, node: Option<PathBuf>) -> Arc<Self> {
        let hosts = Arc::new(Self { core: core.clone(), shelf, servers, node: Mutex::new(node), all: Mutex::default(), starting: tokio::sync::Mutex::new(()) });
        let weak = Arc::downgrade(&hosts);
        core.on_repo_closed(move |repo, scope| {
            // The project left the list, or it lost a consent that code needs.
            if matches!(scope, None | Some(Scope::Write | Scope::Shell))
                && let Some(hosts) = weak.upgrade()
            {
                hosts.drop_home(repo, None);
            }
        });
        let weak = Arc::downgrade(&hosts);
        core.on_shutdown(move || {
            let hosts = weak.upgrade();
            Box::pin(async move {
                if let Some(hosts) = hosts {
                    let all: Vec<_> = lock(&hosts.all).drain().map(|(_, h)| h).collect();
                    let ends = all.iter().flat_map(|h| h.rooms.iter().map(|r| r.run.stop()));
                    for end in ends.collect::<Vec<_>>() {
                        end.await;
                    }
                }
            })
        });
        hosts
    }

    fn dir(&self) -> PathBuf {
        self.core.data_dir.join("ext")
    }

    fn home(&self, repo_id: &str) -> Result<Arc<Home>> {
        let home = lock(&self.all).get(repo_id).cloned().ok_or_else(|| EngineError::unavailable("The extensions do not run in this project."))?;
        *lock(&home.used) = Instant::now();
        Ok(home)
    }

    fn drop_home(&self, repo_id: &str, only: Option<&Arc<Home>>) -> bool {
        let home = {
            let mut all = lock(&self.all);
            if only.is_some_and(|h| !all.get(repo_id).is_some_and(|now| Arc::ptr_eq(now, h))) {
                return false;
            }
            all.remove(repo_id)
        };
        let Some(home) = home else { return false };
        self.say(&home.repo_id, "moss/host", json!({ "state": "off" }));
        home.stop();
        true
    }

    fn say(&self, repo_id: &str, method: &str, params: Value) {
        self.core.bus.publish("ext.host", json!({ "repoId": repo_id, "method": method, "params": params }));
    }

    // ---- The settings of extensions ----

    pub fn settings(&self) -> Map<String, Value> {
        std::fs::read(self.dir().join("settings.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn set(&self, key: &str, value: Value) -> Result<()> {
        if key.is_empty() || key.len() > 200 || key.contains('\0') {
            return Err(EngineError::invalid("ext.set: the name of the setting is wrong."));
        }
        let mut all = self.settings();
        if value.is_null() {
            all.remove(key);
        } else {
            all.insert(key.to_owned(), value);
        }
        let bytes = serde_json::to_vec_pretty(&all).map_err(|e| EngineError::internal(e.to_string()))?;
        if bytes.len() > 512 * 1024 {
            return Err(EngineError::limit("The settings of your extensions are too large."));
        }
        make_private_dir(&self.dir())?;
        write_atomic(&self.dir().join("settings.json"), &bytes, 0o600)?;
        for home in lock(&self.all).values() {
            home.notify("moss/settings", &json!({ "settings": self.settings_for(home) }));
        }
        Ok(())
    }

    /// The settings of Moss, with the ones of the extensions over them.
    fn settings_for(&self, home: &Home) -> Map<String, Value> {
        let mut out = lock(&home.moss).clone();
        out.extend(self.settings());
        out
    }

    // ---- Node.js ----

    /// The Node.js for the extensions: the one that Moss got, or one of this computer that is new enough.
    async fn find_node(&self) -> Option<PathBuf> {
        if let Some(node) = lock(&self.node).clone().filter(|n| n.exists()) {
            return Some(node);
        }
        let servers = self.servers.clone()?;
        let mut tries: Vec<PathBuf> = servers.installed_dir("node").map(|d| d.join("bin/node")).into_iter().collect();
        let dirs = tokio::task::spawn_blocking(move || servers.program_dirs()).await.unwrap_or_default();
        tries.extend(dirs.into_iter().map(|d| d.join("node")).filter(|f| f.is_file()).take(8));
        for file in tries {
            if version_of(&file).await.is_some_and(|v| v >= NODE) {
                *lock(&self.node) = Some(file.clone());
                return Some(file);
            }
        }
        None
    }

    // ---- Start and stop ----

    pub async fn start(self: &Arc<Self>, repo: &Repo, start: Start) -> Result<Value> {
        let _one = self.starting.lock().await;
        let want: Vec<_> = self.shelf.list().into_iter().filter(|i| i.record.enabled).collect();
        if !want.iter().any(|i| i.package.parts.runs_code && i.record.code_allowed) {
            self.drop_home(&repo.id, None);
            return Ok(json!({ "state": "off", "why": "none" }));
        }
        if !repo.has(Scope::Shell) || !repo.has(Scope::Write) {
            return Ok(json!({ "state": "off", "why": "consent" }));
        }
        if let Ok(home) = self.home(&repo.id)
            && !home.is_closed()
        {
            *lock(&home.moss) = start.settings;
            home.notify("moss/theme", &json!({ "theme": start.theme, "colors": start.colors }));
            home.notify("moss/settings", &json!({ "settings": self.settings_for(&home) }));
            home.notify("moss/again", &json!({}));
            return Ok(json!({ "state": "on", "fresh": false }));
        }
        let Some(node) = self.find_node().await else {
            return Ok(json!({ "state": "off", "why": "node" }));
        };
        self.make_room();
        // The rooms: one for all extensions with code, one for each that keeps your sign-in. Those with no
        // code (languages, settings, snippets) are in each room.
        let given = |i: &Installed| json!({ "id": i.package.id, "dir": i.dir, "name": i.package.name });
        let plain: Vec<Value> = want.iter().filter(|i| !i.package.parts.vim_keys && !i.package.parts.runs_code).map(given).collect();
        let mut groups: Vec<(Reach, Vec<&Installed>)> = vec![(Reach::Shared, Vec::new())];
        for i in want.iter().filter(|i| !i.package.parts.vim_keys && i.package.parts.runs_code && i.record.code_allowed) {
            match reach_of(i) {
                Reach::Shared => groups[0].1.push(i),
                reach => groups.push((reach, vec![i])),
            }
        }
        groups.retain(|(_, list)| !list.is_empty());
        let main = self.place()?;
        make_private_dir(&self.dir().join("state"))?;
        let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        let root = real(&repo.root);
        let mut rooms = Vec::new();
        for (reach, list) in &groups {
            let commands = list.iter().flat_map(|i| i.package.parts.commands.iter().map(|c| c.command.clone())).collect();
            match self.spawn(&repo.id, &root, &main, &node, *reach, commands) {
                Ok(room) => rooms.push(room),
                Err(e) => {
                    for room in rooms {
                        tokio::spawn(async move { room.run.stop().await });
                    }
                    return Err(e);
                }
            }
        }
        let home = Arc::new(Home { repo_id: repo.id.clone(), root, rooms, used: Mutex::new(Instant::now()), moss: Mutex::new(start.settings) });
        lock(&self.all).insert(repo.id.clone(), home.clone());
        let tool = |id: &str, path: &str| self.servers.as_ref().and_then(|s| s.installed_dir(id)).map(|d| d.join(path)).filter(|p| p.exists());
        let typescript = tool("vue-language-server", "node_modules/typescript").or_else(|| tool("svelteserver", "node_modules/typescript"));
        for (n, (room, (_, list))) in home.rooms.iter().zip(&groups).enumerate() {
            let extensions: Vec<Value> = list.iter().map(|i| given(i)).chain(plain.iter().cloned()).collect();
            let init = json!({
                "root": home.root, "theme": start.theme, "colors": start.colors, "settings": self.settings_for(&home), "extensions": extensions,
                "storage": self.dir().join("state"), "typescript": typescript, "ripgrep": tool("ripgrep", "rg"), "room": n,
            });
            if let Err(e) = room.run.rpc.request("initialize", init, START_TIME).await {
                // What Node.js printed says why, and it comes a moment after the end.
                room.run.ends(Duration::from_millis(300)).await;
                tokio::time::sleep(Duration::from_millis(50)).await;
                let tail: String = lock(&room.logs).get(&(String::new(), "Output".into())).map(|t| t.chars().take(400).collect()).unwrap_or_default();
                tracing::debug!(error = %e.message, "the home of the extensions did not start");
                self.drop_home(&repo.id, Some(&home));
                return Err(EngineError::unavailable(format!("The extensions did not start: {} {tail}", e.message).trim().to_owned()));
            }
        }
        Ok(json!({ "state": "on", "fresh": true }))
    }

    /// The project that used its extensions least recently gives its place.
    fn make_room(&self) {
        let oldest = {
            let all = lock(&self.all);
            if all.len() < MAX_HOSTS {
                return;
            }
            all.values().filter(|h| !h.debugs()).min_by_key(|h| *lock(&h.used)).map(|h| h.repo_id.clone())
        };
        if let Some(id) = oldest {
            self.drop_home(&id, None);
        }
    }

    /// Put the files of the host on the disk, in a folder with the name of what they say.
    fn place(&self) -> Result<PathBuf> {
        let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
        for (name, text) in FILES {
            ctx.update(name.as_bytes());
            ctx.update(text.as_bytes());
        }
        let hash = enigma_lsp::install::hex(&ctx.finish().as_ref()[..8]);
        let base = self.dir().join("host");
        let dir = base.join(&hash);
        make_private_dir(&dir)?;
        for (name, text) in FILES {
            let file = dir.join(name);
            // Each start reads them again: a file that something changed does not run.
            if std::fs::read(&file).ok().as_deref() != Some(text.as_bytes()) {
                write_atomic(&file, text.as_bytes(), 0o600)?;
            }
        }
        for old in std::fs::read_dir(&base).into_iter().flatten().flatten().filter(|e| e.file_name() != *hash) {
            let _ = std::fs::remove_dir_all(old.path());
        }
        Ok(dir.join("main.cjs"))
    }

    /// Start the process of a room, behind its fence. It waits for "initialize".
    fn spawn(self: &Arc<Self>, repo_id: &str, root: &Path, main: &Path, node: &Path, reach: Reach, commands: HashSet<String>) -> Result<Arc<Room>> {
        let (ours, theirs) = std::os::unix::net::UnixStream::pair()?;
        ours.set_nonblocking(true)?;
        let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        let mut child = tokio::process::Command::new("/usr/bin/sandbox-exec")
            .arg("-p")
            .arg(fence(&real(&self.core.home), &real(&self.core.data_dir), reach))
            .arg(node)
            .arg(main)
            .current_dir(root)
            .env_clear()
            .envs(self.env(node))
            .stdin(Stdio::from(std::os::fd::OwnedFd::from(theirs)))
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(true)
            .spawn()?;
        let pid = child.id().and_then(|p| i32::try_from(p).ok()).ok_or_else(|| EngineError::unavailable("The extensions did not start."))?;
        let (out, err) = (child.stdout.take(), child.stderr.take());
        let (read, write) = tokio::net::UnixStream::from_std(ours)?.into_split();
        let (gone_tx, gone) = watch::channel(false);
        let room = Arc::new_cyclic(|weak: &Weak<Room>| {
            let (hosts, weak, repo_id) = (Arc::downgrade(self), weak.clone(), repo_id.to_owned());
            let on_notify = Box::new(move |method: &str, params: Value| {
                if let (Some(hosts), Some(room)) = (hosts.upgrade(), weak.upgrade()) {
                    hosts.heard(&repo_id, &room, method, params);
                }
            });
            let rpc = Rpc::spawn(read, write, Handlers { on_notify, on_request: Box::new(|_, _| Value::Null) });
            Room {
                reach,
                commands,
                run: Run { rpc, pid, gone },
                logs: Mutex::default(),
                adapters: Mutex::default(),
                status: Mutex::default(),
                kernels: Mutex::default(),
            }
        });
        for stream in [out.map(|s| Box::pin(s) as Stream), err.map(|s| Box::pin(s) as Stream)].into_iter().flatten() {
            tokio::spawn(keep_output(stream, Arc::downgrade(&room)));
        }
        let (hosts, weak, repo_id) = (Arc::downgrade(self), Arc::downgrade(&room), repo_id.to_owned());
        tokio::spawn(async move {
            let status = child.wait().await.ok();
            // What the extensions started and left behind ends too.
            // SAFETY: the group is the one of our child. Nothing of it is left, or it is ours.
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
            }
            let _ = gone_tx.send(true);
            let (Some(hosts), Some(room)) = (hosts.upgrade(), weak.upgrade()) else { return };
            room.run.rpc.close("The extensions stopped.");
            lock(&room.adapters).clear();
            // A room that ends ends its home: the others stop, and the screens can start it again.
            let home = {
                let mut all = lock(&hosts.all);
                let home = all.get(&repo_id).filter(|h| h.has(&room)).cloned();
                if home.is_some() {
                    all.remove(&repo_id);
                }
                home
            };
            if let Some(home) = home {
                home.stop();
                let said = status.map(|s| s.to_string()).unwrap_or_default();
                hosts.say(&repo_id, "moss/host", json!({ "state": "failed", "message": format!("The extensions stopped ({said}).") }));
            }
        });
        Ok(room)
    }

    fn env(&self, node: &Path) -> Vec<(String, String)> {
        let mut dirs: Vec<PathBuf> = node.parent().map(Path::to_path_buf).into_iter().collect();
        dirs.extend(match &self.servers {
            Some(s) => s.program_dirs(),
            None => enigma_lsp::servers::search_path(&self.core.home),
        });
        let path: Vec<_> = dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect();
        let mut env = vec![("PATH".to_owned(), path.join(":")), ("HOME".to_owned(), self.core.home.to_string_lossy().into_owned())];
        for (name, other) in [("LANG", Some("en_US.UTF-8")), ("TMPDIR", Some("/tmp")), ("SHELL", Some("/bin/zsh"))] {
            if let Some(v) = std::env::var(name).ok().filter(|v| !v.is_empty()).or(other.map(str::to_owned)) {
                env.push((name.to_owned(), v));
            }
        }
        for name in ["USER", "LOGNAME", "JAVA_HOME", "GOPATH", "GOROOT", "CARGO_HOME", "RUSTUP_HOME", "VIRTUAL_ENV", "CONDA_PREFIX", "PYENV_ROOT", "NVM_DIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "NODE_EXTRA_CA_CERTS"] {
            if let Some(v) = std::env::var(name).ok().filter(|v| !v.is_empty()) {
                env.push((name.to_owned(), v));
            }
        }
        env
    }

    pub fn stop(&self, repo_id: &str) -> bool {
        self.drop_home(repo_id, None)
    }

    // ---- Both ways ----

    /// Something that a room says: Enigma keeps it, does it, or gives it to the screens.
    fn heard(self: &Arc<Self>, repo_id: &str, room: &Arc<Room>, method: &str, params: Value) {
        // What a room of a home that ended says is for nobody.
        let Some(home) = lock(&self.all).get(repo_id).filter(|h| h.has(room)).cloned() else { return };
        match method {
            "moss/log" => {
                let ext = params["ext"].as_str().unwrap_or("");
                let channel = params["channel"].as_str().unwrap_or("");
                if params["clear"] == true {
                    lock(&room.logs).remove(&(ext.to_owned(), channel.to_owned()));
                } else if let Some(text) = params["text"].as_str() {
                    room.write(ext, channel, text);
                }
                self.say(repo_id, method, json!({ "ext": ext, "channel": channel, "show": params["show"] == true }));
            }
            "moss/ask" if matches!(params["kind"].as_str(), Some("setting" | "chooseOpen" | "chooseSave")) => {
                let (hosts, room) = (self.clone(), room.clone());
                tokio::spawn(async move {
                    let value = match params["kind"].as_str() {
                        Some("setting") => json!(hosts.set(params["key"].as_str().unwrap_or(""), params["value"].clone()).is_ok()),
                        Some("chooseOpen") if params["folders"] == true => {
                            let title = params["title"].as_str().unwrap_or("Choose a folder for the extension.");
                            json!(hosts.core.host.choose_folder(title.chars().take(200).collect()).await.map(|p| vec![p]))
                        }
                        _ => Value::Null,
                    };
                    room.run.rpc.notify("moss/answer", json!({ "id": params["id"], "value": value }));
                });
            }
            // The debugger of an extension speaks to the run of Enigma, not to the screens.
            "moss/debugHeard" => {
                if let Some(to) = lock(&room.adapters).get(params["session"].as_str().unwrap_or("")) {
                    let _ = to.send(params["message"].clone());
                }
            }
            "moss/debugEnded" => {
                lock(&room.adapters).remove(params["session"].as_str().unwrap_or(""));
            }
            // Thousands of small places, and no other address in them.
            "moss/decorate" => {
                let mut params = params;
                let place = home.mapper().place(params["uri"].as_str().unwrap_or(""));
                if let Some(o) = params.as_object_mut() {
                    o.remove("uri");
                    o.insert("path".into(), json!(place.path));
                }
                self.say(repo_id, method, pictures(params, &self.shelf));
            }
            // Each room says all of its own: the screens get the list of all rooms.
            "moss/status" | "moss/notebookKernels" => {
                let (key, of) = if method == "moss/status" { ("items", status_of as Part) } else { ("kernels", kernels_of as Part) };
                let list = pictures(home.mapper().map_uris(params[key].clone()), &self.shelf);
                *lock(of(room)) = list.as_array().cloned().unwrap_or_default();
                self.say(repo_id, method, json!({ key: home.joined(of) }));
            }
            _ => self.say(repo_id, method, pictures(home.mapper().map_uris(params), &self.shelf)),
        }
    }

    pub fn tell(&self, repo: &Repo, method: &str, params: Value) -> Result<()> {
        if !SAYS.contains(&method) {
            return Err(EngineError::invalid("ext.host.tell: method is not one that Moss sends to the extensions."));
        }
        let home = self.home(&repo.id)?;
        if method == "moss/settings" {
            *lock(&home.moss) = params["settings"].as_object().cloned().unwrap_or_default();
            home.notify(method, &json!({ "settings": self.settings_for(&home) }));
            return Ok(());
        }
        // Every room hears it: the texts, the editors, the theme; an answer goes to the room whose id it names.
        home.notify(method, &home.mapper().unmap_paths(params)?);
        Ok(())
    }

    pub async fn ask(&self, repo: &Repo, method: &str, params: Value) -> Result<Value> {
        if !ASKS.contains(&method) && !LSP_METHODS.contains(&method) {
            return Err(EngineError::invalid("ext.host.ask: method is not one that Moss sends to the extensions."));
        }
        let home = self.home(&repo.id)?;
        // A command can wait for you, for example in a list to choose from.
        let time = if matches!(method, "moss/run" | "moss/runStatus" | "moss/accept" | "moss/runBranch" | "moss/key") { 900 } else { 20 };
        let params = home.mapper().unmap_paths(params)?;
        let result = match method {
            // The lists of all rooms.
            "moss/views" | "moss/listCommands" | "moss/menu" => {
                let (mut out, mut failed) = (Vec::new(), None);
                for room in &home.rooms {
                    match ask_room(room, method, params.clone(), time).await {
                        Ok(Value::Array(list)) => out.extend(list),
                        Ok(_) => {}
                        Err(e) => failed = failed.or(Some(e)),
                    }
                }
                if let (Some(e), true) = (failed, out.is_empty()) {
                    return Err(e);
                }
                // A menu goes by its groups, as each room gives it.
                if method == "moss/menu" {
                    out.sort_by(|a, b| a["group"].as_str().unwrap_or("").cmp(b["group"].as_str().unwrap_or("")));
                }
                Value::Array(out)
            }
            // A command runs in the room of the extension that names it. The others (those of VS Code, those
            // that an extension adds as it runs) run in the first room.
            "moss/run" => {
                let command = params["command"].as_str().unwrap_or("");
                let room = home.rooms.iter().find(|r| r.commands.contains(command)).unwrap_or(home.first());
                ask_room(room, method, params, time).await?
            }
            // A status item runs in the room that shows it.
            "moss/runStatus" => {
                let room = home.rooms.iter().find(|r| lock(&r.status).iter().any(|i| i["key"] == params["key"])).unwrap_or(home.first());
                ask_room(room, method, params, time).await?
            }
            // A key, an item of a tree: the first room that has it runs it.
            "moss/key" | "moss/runBranch" => {
                let mut done = Value::Bool(false);
                for room in &home.rooms {
                    done = ask_room(room, method, params.clone(), time).await?;
                    if done == true {
                        break;
                    }
                }
                done
            }
            // The page of a view or of a kind of file, the branches of a tree: the room that has it.
            "moss/webview" | "moss/custom" | "moss/branch" => {
                let mut got = Value::Null;
                for room in &home.rooms {
                    got = ask_room(room, method, params.clone(), time).await?;
                    if !got.is_null() {
                        break;
                    }
                }
                got
            }
            // The features of languages, notebooks, saves: the first room.
            _ => ask_room(home.first(), method, params, time).await?,
        };
        Ok(pictures(home.mapper().map_uris(result), &self.shelf))
    }

    // ---- Debuggers ----

    /// An error when no extension runs in the project.
    pub fn runs_in(&self, repo: &Repo) -> Result<()> {
        self.home(&repo.id).map(|_| ())
    }

    /// The adapter of an extension for a run of Enigma (host/debug.cjs): `ask` says what to start. Only
    /// Enigma can ask for one, not a screen.
    pub fn adapter(&self, repo: &Repo, kind: String, mut ask: Value) -> Result<Given> {
        static NEXT: AtomicU64 = AtomicU64::new(1);
        // The debuggers of extensions run in the first room: a room of its own is for a sign-in.
        let room = self.home(&repo.id)?.first().clone();
        let session = format!("d{}", NEXT.fetch_add(1, Ordering::Relaxed));
        ask["session"] = json!(session);
        let (to, mut out) = mpsc::unbounded_channel();
        let (heard, from) = mpsc::unbounded_channel();
        lock(&room.adapters).insert(session.clone(), heard);
        let (way, key) = (room.clone(), session);
        tokio::spawn(async move {
            while let Some(message) = out.recv().await {
                way.run.rpc.notify("moss/debugSend", json!({ "session": key, "message": message }));
            }
            way.run.rpc.notify("moss/debugClose", json!({ "session": key }));
            lock(&way.adapters).remove(&key);
        });
        let ready = Box::pin(async move {
            // The run has its own time limit, and ends this when you stop it.
            room.run.rpc.request("moss/debugOpen", ask, Duration::from_secs(60 * 60)).await.map_err(|e| EngineError::unavailable(e.message))
        });
        Ok(Given { kind, ready, to, from })
    }

    /// What an extension wrote in a project, or what the home itself wrote (an empty id).
    pub fn log(&self, repo_id: &str, id: &str) -> Value {
        let home = lock(&self.all).get(repo_id).cloned();
        let channels: Vec<Value> = home
            .iter()
            .flat_map(|h| h.rooms.iter())
            .flat_map(|r| {
                // What a room of its own printed has the name of that room.
                let named = |name: &str| match (id.is_empty(), r.reach) {
                    (true, Reach::ClaudeSignIn) => format!("{name} (Claude Code)"),
                    _ => name.to_owned(),
                };
                lock(&r.logs).iter().filter(|((ext, _), _)| ext.eq_ignore_ascii_case(id)).map(|((_, name), text)| json!({ "name": named(name), "text": text })).collect::<Vec<_>>()
            })
            .collect();
        json!({ "channels": channels })
    }

    /// The address of a folder of the project, for a test.
    pub fn url_of(path: &Path) -> String {
        file_url(path)
    }
}

type Stream = std::pin::Pin<Box<dyn tokio::io::AsyncRead + Send>>;

/// The status items of a room, or the kernels of its notebooks.
type Part = fn(&Room) -> &Mutex<Vec<Value>>;
fn status_of(r: &Room) -> &Mutex<Vec<Value>> {
    &r.status
}
fn kernels_of(r: &Room) -> &Mutex<Vec<Value>> {
    &r.kernels
}

/// A question to one room.
async fn ask_room(room: &Room, method: &str, params: Value, time: u64) -> Result<Value> {
    room.run.rpc.request(method, params, Duration::from_secs(time)).await.map_err(|e| {
        if e.code == CANCELLED { EngineError::timeout("The extension did not answer in time.") } else { EngineError::unavailable(e.message) }
    })
}

/// What extensions print goes to the log of their room.
async fn keep_output(mut stream: Stream, room: Weak<Room>) {
    let mut buf = [0u8; 8192];
    while let Ok(n) = stream.read(&mut buf).await {
        let Some(room) = room.upgrade().filter(|_| n > 0) else { return };
        room.write("", "Output", &String::from_utf8_lossy(&buf[..n]));
    }
}

async fn version_of(node: &Path) -> Option<(u32, u32)> {
    let run = tokio::process::Command::new(node).arg("--version").env_clear().stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).output();
    let out = tokio::time::timeout(Duration::from_secs(5), run).await.ok()?.ok()?;
    read_version(&String::from_utf8_lossy(&out.stdout))
}

fn read_version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.trim().strip_prefix('v')?.split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

/// An icon that is a file of an extension (`{"file", "ext"}`) becomes a picture: the screens have no files.
fn pictures(value: Value, shelf: &Shelf) -> Value {
    match value {
        Value::Array(list) => Value::Array(list.into_iter().map(|v| pictures(v, shelf)).collect()),
        Value::Object(o) => {
            if let (Some(file), true) = (o.get("file").and_then(Value::as_str), o.len() <= 2 && (o.len() == 1 || o.contains_key("ext"))) {
                let ext = o.get("ext").and_then(Value::as_str).unwrap_or("");
                let data = shelf.get(ext).ok().and_then(|i| {
                    let real = Path::new(file).canonicalize().ok()?;
                    let inside = real.starts_with(i.dir.canonicalize().ok()?) && std::fs::metadata(&real).ok()?.len() <= 128 * 1024;
                    crate::gallery::picture(&std::fs::read(real).ok().filter(|_| inside)?, true)
                });
                return json!({ "data": data });
            }
            Value::Object(o.into_iter().map(|(k, v)| (k, pictures(v, shelf))).collect())
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_of_node() {
        assert_eq!(read_version("v24.24.0\n"), Some((24, 24)));
        assert!(read_version("v22.14.0").unwrap() < NODE && read_version("v22.15.1").unwrap() >= NODE && read_version("v23.0.0").unwrap() > NODE);
        assert_eq!(read_version("not node"), None);
    }

    #[test]
    fn the_fence_names_the_private_places() {
        let text = fence(Path::new("/Users/a \"b"), Path::new("/Users/a/data"), Reach::Shared);
        assert!(text.contains("(subpath \"/Users/a \\\"b/.ssh\")") && text.contains("Library/Keychains") && text.contains("com.apple.SecurityServer"));
        assert!(text.contains(".claude/.credentials.json") && text.contains(".codex/auth.json"));
        // The rule that opens the folders of extensions comes after the one that closes the data of Moss.
        assert!(text.find("(allow file-read* (subpath \"/Users/a/data/ext\")").unwrap() > text.find("(subpath \"/Users/a/data\")").unwrap());
        assert!(text.contains(r##"(allow file-write* (subpath "/Users/a/data/ext/state") (regex #"^/Users/a/data/ext/installed/[^/]+/extension/\.[^/]"))"##), "{text}");
    }

    #[test]
    fn the_room_of_a_sign_in_opens_that_sign_in_and_nothing_more() {
        let shared = fence(Path::new("/Users/a"), Path::new("/Users/a/data"), Reach::Shared);
        let own = fence(Path::new("/Users/a"), Path::new("/Users/a/data"), Reach::ClaudeSignIn);
        for opened in ["Library/Keychains", ".claude/.credentials.json", "com.apple.SecurityServer", "com.apple.securityd.xpc"] {
            assert!(shared.contains(opened) && !own.contains(opened), "{opened}");
        }
        // Everything else stays as closed as for all extensions.
        assert_eq!(shared.lines().count(), own.lines().count() + 1);
        for closed in [".ssh", ".aws", ".codex/auth.json", ".config/gh", ".config/moss", "Library/Cookies", ".zshrc", "LaunchAgents", "(subpath \"/Users/a/data\")"] {
            assert!(own.contains(closed), "{closed}");
        }
    }

    #[test]
    fn every_file_of_the_host_is_in_the_program() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("host");
        let mut on_disk: Vec<String> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
        let mut here: Vec<String> = FILES.iter().map(|(n, _)| (*n).to_owned()).collect();
        on_disk.sort();
        here.sort();
        assert_eq!(on_disk, here);
    }
}
