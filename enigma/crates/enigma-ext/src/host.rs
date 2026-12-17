//! The home of the code of extensions: one Node.js process for each project (`host/main.cjs`).
//!
//! - It starts only in a project that allows terminals, because code of an extension can do what a
//!   terminal can. It runs only the extensions that you allowed to run code, each by its own dialog.
//! - It runs behind a fence of macOS (`fence`): no keychain, no keys of SSH and of clouds, no files of
//!   Moss, and no change to the files that a shell or the login starts.
//! - Enigma and the process speak over one socket, in the frames of a language server. The screens
//!   speak in paths of the project, as with a language server (`enigma_lsp::uri`).
//! - The process ends when the consent ends, when the project leaves the list and when Moss ends.

use crate::shelf::Shelf;
use enigma_core::store::{make_private_dir, write_atomic};
use enigma_core::{Core, EngineError, Repo, Result, Scope};
use enigma_debug::types::Given;
use enigma_lsp::rpc::{CANCELLED, Handlers, Rpc};
use enigma_lsp::uri::{Mapper, file_url};
use enigma_lsp::{LSP_METHODS, Manager};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};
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

/// The text of the fence. A later rule wins.
pub fn fence(home: &Path, data: &Path) -> String {
    let q = |p: PathBuf| format!("\"{}\"", p.to_string_lossy().replace('\\', "\\\\").replace('"', "\\\""));
    let at = |list: &[&str], kind: &str| list.iter().map(|p| format!("({kind} {})", q(home.join(p)))).collect::<Vec<_>>().join(" ");
    let private = at(
        &[
            ".ssh", ".aws", ".azure", ".gnupg", ".kube", ".docker", ".config/gcloud", ".config/gh", ".config/moss", "Library/Keychains", "Library/Cookies", "Library/Mail", "Library/Messages",
            "Library/Safari", "Library/Application Support/Google/Chrome", "Library/Application Support/Firefox", "Library/Application Support/BraveSoftware",
            "Library/Application Support/Microsoft Edge", "Library/Application Support/Arc",
        ],
        "subpath",
    );
    let secret = at(&[".netrc", ".git-credentials", ".pypirc", ".cargo/credentials.toml", ".claude/.credentials.json", ".codex/auth.json"], "literal");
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
         (allow file-read-metadata (literal {own}))\n(allow file-read* (subpath {ext}) (subpath {lsp}))\n(allow file-write* (subpath {state}) (regex #\"{hidden}\"))\n\
         (deny mach-lookup (global-name \"com.apple.SecurityServer\") (global-name \"com.apple.securityd.xpc\"))\n"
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

/// The extensions of one project.
struct Home {
    repo_id: String,
    root: PathBuf,
    run: Run,
    used: Mutex<Instant>,
    /// What the extensions wrote, by extension and channel.
    logs: Mutex<BTreeMap<(String, String), String>>,
    /// The settings of Moss itself, which a screen gave.
    moss: Mutex<Map<String, Value>>,
    /// The debug adapters that run here: where their messages go.
    adapters: Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>,
}

impl Home {
    fn mapper(&self) -> Mapper<'_> {
        Mapper { root: &self.root }
    }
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
                    let ends = all.iter().map(|h| h.run.stop());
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
        tokio::spawn(async move { home.run.stop().await });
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
            home.run.rpc.notify("moss/settings", json!({ "settings": self.settings_for(home) }));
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
            && !home.run.rpc.is_closed()
        {
            *lock(&home.moss) = start.settings;
            home.run.rpc.notify("moss/theme", json!({ "theme": start.theme, "colors": start.colors }));
            home.run.rpc.notify("moss/settings", json!({ "settings": self.settings_for(&home) }));
            home.run.rpc.notify("moss/again", json!({}));
            return Ok(json!({ "state": "on", "fresh": false }));
        }
        let Some(node) = self.find_node().await else {
            return Ok(json!({ "state": "off", "why": "node" }));
        };
        self.make_room();
        let home = self.spawn(repo, &node, start.settings).await?;
        lock(&self.all).insert(repo.id.clone(), home.clone());
        let extensions: Vec<Value> = want
            .iter()
            .filter(|i| !i.package.parts.vim_keys && (!i.package.parts.runs_code || i.record.code_allowed))
            .map(|i| json!({ "id": i.package.id, "dir": i.dir, "name": i.package.name }))
            .collect();
        let tool = |id: &str, path: &str| self.servers.as_ref().and_then(|s| s.installed_dir(id)).map(|d| d.join(path)).filter(|p| p.exists());
        let typescript = tool("vue-language-server", "node_modules/typescript").or_else(|| tool("svelteserver", "node_modules/typescript"));
        let init = json!({
            "root": home.root, "theme": start.theme, "colors": start.colors, "settings": self.settings_for(&home), "extensions": extensions,
            "storage": self.dir().join("state"), "typescript": typescript, "ripgrep": tool("ripgrep", "rg"),
        });
        match home.run.rpc.request("initialize", init, START_TIME).await {
            Ok(_) => Ok(json!({ "state": "on", "fresh": true })),
            Err(e) => {
                // What Node.js printed says why, and it comes a moment after the end.
                home.run.ends(Duration::from_millis(300)).await;
                tokio::time::sleep(Duration::from_millis(50)).await;
                let tail: String = lock(&home.logs).get(&(String::new(), "Output".into())).map(|t| t.chars().take(400).collect()).unwrap_or_default();
                tracing::debug!(error = %e.message, "the home of the extensions did not start");
                self.drop_home(&repo.id, Some(&home));
                Err(EngineError::unavailable(format!("The extensions did not start: {} {tail}", e.message).trim().to_owned()))
            }
        }
    }

    /// The project that used its extensions least recently gives its place.
    fn make_room(&self) {
        let oldest = {
            let all = lock(&self.all);
            if all.len() < MAX_HOSTS {
                return;
            }
            all.values().filter(|h| lock(&h.adapters).is_empty()).min_by_key(|h| *lock(&h.used)).map(|h| h.repo_id.clone())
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

    async fn spawn(self: &Arc<Self>, repo: &Repo, node: &Path, moss: Map<String, Value>) -> Result<Arc<Home>> {
        let main = self.place()?;
        make_private_dir(&self.dir().join("state"))?;
        let (ours, theirs) = std::os::unix::net::UnixStream::pair()?;
        ours.set_nonblocking(true)?;
        let real = |p: &Path| p.canonicalize().unwrap_or_else(|_| p.to_path_buf());
        let root = real(&repo.root);
        let mut child = tokio::process::Command::new("/usr/bin/sandbox-exec")
            .arg("-p")
            .arg(fence(&real(&self.core.home), &real(&self.core.data_dir)))
            .arg(node)
            .arg(&main)
            .current_dir(&root)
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
        let home = Arc::new_cyclic(|weak: &Weak<Home>| {
            let (hosts, weak) = (Arc::downgrade(self), weak.clone());
            let on_notify = Box::new(move |method: &str, params: Value| {
                if let (Some(hosts), Some(home)) = (hosts.upgrade(), weak.upgrade()) {
                    hosts.heard(&home, method, params);
                }
            });
            let rpc = Rpc::spawn(read, write, Handlers { on_notify, on_request: Box::new(|_, _| Value::Null) });
            Home {
                repo_id: repo.id.clone(),
                root: root.clone(),
                run: Run { rpc, pid, gone },
                used: Mutex::new(Instant::now()),
                logs: Mutex::default(),
                moss: Mutex::new(moss),
                adapters: Mutex::default(),
            }
        });
        for stream in [out.map(|s| Box::pin(s) as Stream), err.map(|s| Box::pin(s) as Stream)].into_iter().flatten() {
            tokio::spawn(keep_output(stream, Arc::downgrade(&home)));
        }
        let (hosts, weak) = (Arc::downgrade(self), Arc::downgrade(&home));
        tokio::spawn(async move {
            let status = child.wait().await.ok();
            // What the extensions started and left behind ends too.
            // SAFETY: the group is the one of our child. Nothing of it is left, or it is ours.
            unsafe {
                libc::killpg(pid, libc::SIGKILL);
            }
            let _ = gone_tx.send(true);
            let (Some(hosts), Some(home)) = (hosts.upgrade(), weak.upgrade()) else { return };
            home.run.rpc.close("The extensions stopped.");
            lock(&home.adapters).clear();
            let mine = {
                let mut all = lock(&hosts.all);
                let mine = all.get(&home.repo_id).is_some_and(|h| Arc::ptr_eq(h, &home));
                if mine {
                    all.remove(&home.repo_id);
                }
                mine
            };
            if mine {
                let said = status.map(|s| s.to_string()).unwrap_or_default();
                hosts.say(&home.repo_id, "moss/host", json!({ "state": "failed", "message": format!("The extensions stopped ({said}).") }));
            }
        });
        Ok(home)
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

    /// Something that the extensions say: Enigma keeps it, does it, or gives it to the screens.
    fn heard(self: &Arc<Self>, home: &Arc<Home>, method: &str, params: Value) {
        match method {
            "moss/log" => {
                let ext = params["ext"].as_str().unwrap_or("");
                let channel = params["channel"].as_str().unwrap_or("");
                if params["clear"] == true {
                    lock(&home.logs).remove(&(ext.to_owned(), channel.to_owned()));
                } else if let Some(text) = params["text"].as_str() {
                    home.write(ext, channel, text);
                }
                self.say(&home.repo_id, method, json!({ "ext": ext, "channel": channel, "show": params["show"] == true }));
            }
            "moss/ask" if matches!(params["kind"].as_str(), Some("setting" | "chooseOpen" | "chooseSave")) => {
                let (hosts, home) = (self.clone(), home.clone());
                tokio::spawn(async move {
                    let value = match params["kind"].as_str() {
                        Some("setting") => json!(hosts.set(params["key"].as_str().unwrap_or(""), params["value"].clone()).is_ok()),
                        Some("chooseOpen") if params["folders"] == true => {
                            let title = params["title"].as_str().unwrap_or("Choose a folder for the extension.");
                            json!(hosts.core.host.choose_folder(title.chars().take(200).collect()).await.map(|p| vec![p]))
                        }
                        _ => Value::Null,
                    };
                    home.run.rpc.notify("moss/answer", json!({ "id": params["id"], "value": value }));
                });
            }
            // The debugger of an extension speaks to the run of Enigma, not to the screens.
            "moss/debugHeard" => {
                if let Some(to) = lock(&home.adapters).get(params["session"].as_str().unwrap_or("")) {
                    let _ = to.send(params["message"].clone());
                }
            }
            "moss/debugEnded" => {
                lock(&home.adapters).remove(params["session"].as_str().unwrap_or(""));
            }
            // Thousands of small places, and no other address in them.
            "moss/decorate" => {
                let mut params = params;
                let place = home.mapper().place(params["uri"].as_str().unwrap_or(""));
                if let Some(o) = params.as_object_mut() {
                    o.remove("uri");
                    o.insert("path".into(), json!(place.path));
                }
                self.say(&home.repo_id, method, pictures(params, &self.shelf));
            }
            _ => self.say(&home.repo_id, method, pictures(home.mapper().map_uris(params), &self.shelf)),
        }
    }

    pub fn tell(&self, repo: &Repo, method: &str, params: Value) -> Result<()> {
        if !SAYS.contains(&method) {
            return Err(EngineError::invalid("ext.host.tell: method is not one that Moss sends to the extensions."));
        }
        let home = self.home(&repo.id)?;
        if method == "moss/settings" {
            *lock(&home.moss) = params["settings"].as_object().cloned().unwrap_or_default();
            home.run.rpc.notify(method, json!({ "settings": self.settings_for(&home) }));
            return Ok(());
        }
        home.run.rpc.notify(method, home.mapper().unmap_paths(params)?);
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
        match home.run.rpc.request(method, params, Duration::from_secs(time)).await {
            Ok(result) => Ok(pictures(home.mapper().map_uris(result), &self.shelf)),
            Err(e) if e.code == CANCELLED => Err(EngineError::timeout("The extension did not answer in time.")),
            Err(e) => Err(EngineError::unavailable(e.message)),
        }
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
        let home = self.home(&repo.id)?;
        let session = format!("d{}", NEXT.fetch_add(1, Ordering::Relaxed));
        ask["session"] = json!(session);
        let (to, mut out) = mpsc::unbounded_channel();
        let (heard, from) = mpsc::unbounded_channel();
        lock(&home.adapters).insert(session.clone(), heard);
        let (way, key) = (home.clone(), session);
        tokio::spawn(async move {
            while let Some(message) = out.recv().await {
                way.run.rpc.notify("moss/debugSend", json!({ "session": key, "message": message }));
            }
            way.run.rpc.notify("moss/debugClose", json!({ "session": key }));
            lock(&way.adapters).remove(&key);
        });
        let ready = Box::pin(async move {
            // The run has its own time limit, and ends this when you stop it.
            home.run.rpc.request("moss/debugOpen", ask, Duration::from_secs(60 * 60)).await.map_err(|e| EngineError::unavailable(e.message))
        });
        Ok(Given { kind, ready, to, from })
    }

    /// What an extension wrote in a project, or what the home itself wrote (an empty id).
    pub fn log(&self, repo_id: &str, id: &str) -> Value {
        let home = lock(&self.all).get(repo_id).cloned();
        let channels: Vec<Value> = home
            .map(|h| lock(&h.logs).iter().filter(|((ext, _), _)| ext.eq_ignore_ascii_case(id)).map(|((_, name), text)| json!({ "name": name, "text": text })).collect())
            .unwrap_or_default();
        json!({ "channels": channels })
    }

    /// The address of a folder of the project, for a test.
    pub fn url_of(path: &Path) -> String {
        file_url(path)
    }
}

type Stream = std::pin::Pin<Box<dyn tokio::io::AsyncRead + Send>>;

/// What extensions print goes to the log of the home.
async fn keep_output(mut stream: Stream, home: Weak<Home>) {
    let mut buf = [0u8; 8192];
    while let Ok(n) = stream.read(&mut buf).await {
        let Some(home) = home.upgrade().filter(|_| n > 0) else { return };
        home.write("", "Output", &String::from_utf8_lossy(&buf[..n]));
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
        let text = fence(Path::new("/Users/a \"b"), Path::new("/Users/a/data"));
        assert!(text.contains("(subpath \"/Users/a \\\"b/.ssh\")") && text.contains("Library/Keychains") && text.contains("com.apple.SecurityServer"));
        // The rule that opens the folders of extensions comes after the one that closes the data of Moss.
        assert!(text.find("(allow file-read* (subpath \"/Users/a/data/ext\")").unwrap() > text.find("(subpath \"/Users/a/data\")").unwrap());
        assert!(text.contains(r##"(allow file-write* (subpath "/Users/a/data/ext/state") (regex #"^/Users/a/data/ext/installed/[^/]+/extension/\.[^/]"))"##), "{text}");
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
