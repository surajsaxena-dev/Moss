//! Your VS Code in a frame: `vscode.programs`, `vscode.list`, `vscode.start`,
//! `vscode.stop` and the event `vscode.state`. A port of `studio/vscode.ts` of Rumi.
//!
//! Enigma installs no VS Code. It finds, in this order:
//!
//! - OpenVSCode Server (`openvscode-server`, MIT license),
//! - code-server (`code-server`, MIT license),
//! - the VS Code app, whose command `code serve-web` starts its web server.
//!   VS Code downloads that server the first time, under the Microsoft license
//!   terms; you accept the terms in the screen first.
//!
//! Each program kind has its own folders in `<data>/vscode/<kind>` (mode 0700):
//! "extensions" and "data" (the user data). Each start uses the same ones, so
//! the extensions and the settings stay.
//!
//! How it stays private:
//!
//! - The server listens only on 127.0.0.1, on a port from 7340 to 7349.
//! - OpenVSCode Server and VS Code need a connection token: a new random token
//!   each time, in a file of mode 0600 (not on the command line). code-server
//!   needs a password: a new random password each time, in its environment.
//! - The screens show the server in a frame of its own origin (another port), so
//!   the server cannot use the calls of Enigma.
//! - The server gives a terminal, so it needs the consent "shell" of the project.
//!   It stops when the consent ends, when the project leaves the list, when the
//!   screen connection that started it ends and when Enigma stops. A server that
//!   a crash of Enigma left behind stops at the next start: a pid file names it,
//!   and Enigma stops it only when its command still matches.
//! - The environment of a server is small: no variable of Enigma.

use enigma_core::bus::Bus;
use enigma_core::store::{make_private_dir, random_bytes, write_atomic};
use enigma_core::time::now_iso;
use enigma_core::{Core, EngineError, Repo, Result, Scope};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

/// The ports of the servers: 7340 to 7349.
pub const PORTS: [u16; 10] = [7340, 7341, 7342, 7343, 7344, 7345, 7346, 7347, 7348, 7349];
const MAX_RUNNING: usize = 3;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum Kind {
    #[serde(rename = "openvscode-server")]
    OpenVsCodeServer,
    #[serde(rename = "code-server")]
    CodeServer,
    #[serde(rename = "code")]
    Code,
}

impl Kind {
    pub const ALL: [Kind; 3] = [Kind::OpenVsCodeServer, Kind::CodeServer, Kind::Code];

    pub fn as_str(self) -> &'static str {
        match self {
            Kind::OpenVsCodeServer => "openvscode-server",
            Kind::CodeServer => "code-server",
            Kind::Code => "code",
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Kind::OpenVsCodeServer => "OpenVSCode Server",
            Kind::CodeServer => "code-server",
            Kind::Code => "VS Code",
        }
    }
}

/// A VS Code server program of this computer.
#[derive(Debug, Clone)]
pub struct Program {
    pub kind: Kind,
    pub label: &'static str,
    pub version: Option<String>,
    /// True when the server comes under the Microsoft license terms (VS Code).
    pub license: bool,
    pub path: PathBuf,
}

impl Program {
    /// The record that the screens get. It has no path.
    pub fn out(&self) -> serde_json::Value {
        json!({ "kind": self.kind, "label": self.label, "version": self.version, "license": self.license })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Starting,
    Running,
    Stopped,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerInfo {
    pub id: String,
    pub repo_id: String,
    pub kind: Kind,
    pub label: &'static str,
    pub port: u16,
    pub state: State,
    /// The address for the frame, with the token. None until the server answers.
    pub url: Option<String>,
    /// The password for the sign-in page of code-server.
    pub password: Option<String>,
    pub started_at: String,
    pub message: Option<String>,
}

struct Server {
    info: ServerInfo,
    /// The screen connection that started it.
    owner: u64,
    pid: Option<u32>,
    token_file: Option<PathBuf>,
    pid_file: Option<PathBuf>,
    /// The end of its output, with no token.
    output: Arc<Mutex<String>>,
}

/// What the tests and a later settings screen can change.
#[derive(Clone, Default)]
pub struct VsCodeOptions {
    /// The folders where the programs are. None: the PATH of Enigma and the usual places.
    pub search_dirs: Option<Vec<PathBuf>>,
    /// The places of the VS Code app. None: the usual places.
    pub code_paths: Option<Vec<PathBuf>>,
    /// The ports of the servers. None: 7340 to 7349.
    pub ports: Option<Vec<u16>>,
}

struct Inner {
    core: Arc<Core>,
    options: VsCodeOptions,
    dir: PathBuf,
    servers: Mutex<HashMap<String, Server>>,
    /// One start at a time: two starts for one project open one server.
    starting: tokio::sync::Mutex<()>,
    cache: Mutex<Option<(Instant, Vec<Program>)>>,
}

#[derive(Clone)]
pub struct VsCode(Arc<Inner>);

/// The folders where a program is looked for: the PATH, and the places of Homebrew and others.
pub fn search_path(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).filter(|d| !d.as_os_str().is_empty()).collect())
        .unwrap_or_default();
    for extra in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".cargo").join("bin"),
        home.join("go").join("bin"),
        home.join(".local").join("bin"),
        PathBuf::from("/usr/bin"),
    ] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs
}

fn is_executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

fn find_program(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(name)).find(|p| is_executable(p))
}

/// Is the port free on 127.0.0.1?
async fn port_free(port: u16) -> bool {
    tokio::net::TcpListener::bind(("127.0.0.1", port)).await.is_ok()
}

/// The first line of `<program> --version`, in a small environment.
async fn version_of(path: &Path) -> Option<String> {
    let run = Command::new(path)
        .arg("--version")
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", std::env::var_os("HOME").unwrap_or_else(|| "/".into()))
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .output();
    let out = tokio::time::timeout(Duration::from_secs(8), run).await.ok()?.ok()?;
    if !out.status.success() {
        return None;
    }
    let line = String::from_utf8_lossy(&out.stdout).lines().next()?.trim().to_owned();
    if line.is_empty() { None } else { Some(line.chars().take(40).collect()) }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn new_id() -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes: [u8; 10] = random_bytes();
    format!("vs_{}", bytes.iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect::<String>())
}

pub fn valid_server_id(id: &str) -> bool {
    id.len() >= 9 && id.len() <= 23 && id.starts_with("vs_") && id[3..].bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

/// Stop the process group of a program: a polite stop, and a sure stop after 3 s.
fn kill_group(pid: u32) {
    let Ok(pid) = i32::try_from(pid) else { return };
    if pid <= 1 {
        return;
    }
    // SAFETY: kill(2) with a negative pid signals a process group; no memory is touched.
    unsafe {
        libc::kill(-pid, libc::SIGTERM);
    }
    if let Ok(rt) = tokio::runtime::Handle::try_current() {
        rt.spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            // SAFETY: the same call as above.
            unsafe {
                libc::kill(-pid, libc::SIGKILL);
            }
        });
    } else {
        // SAFETY: the same call as above. No runtime to wait with: stop at once.
        unsafe {
            libc::kill(-pid, libc::SIGKILL);
        }
    }
}

impl VsCode {
    pub fn new(core: &Arc<Core>, options: VsCodeOptions) -> Self {
        let dir = core.data_dir.join("vscode");
        let me = Self(Arc::new(Inner {
            core: core.clone(),
            options,
            dir,
            servers: Mutex::new(HashMap::new()),
            starting: tokio::sync::Mutex::new(()),
            cache: Mutex::new(None),
        }));
        me.reap_orphans();
        me
    }

    fn servers(&self) -> std::sync::MutexGuard<'_, HashMap<String, Server>> {
        self.0.servers.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn bus(&self) -> &Bus {
        &self.0.core.bus
    }

    fn ports(&self) -> Vec<u16> {
        self.0.options.ports.clone().unwrap_or_else(|| PORTS.to_vec())
    }

    /// The ports that the servers use: 7340 to 7349, or the ports of the options.
    pub fn configured_ports(&self) -> Vec<u16> {
        self.ports()
    }

    /// The folders of a program kind (mode 0700).
    fn folders(&self, kind: Kind, make: bool) -> Result<(PathBuf, PathBuf)> {
        let base = self.0.dir.join(kind.as_str());
        let (ext, data) = (base.join("extensions"), base.join("data"));
        if make {
            make_private_dir(&self.0.dir)?;
            make_private_dir(&base)?;
            make_private_dir(&ext)?;
            make_private_dir(&data)?;
        }
        Ok((ext, data))
    }

    /// A small environment for a program: no variable of Enigma.
    fn env(&self) -> Vec<(String, String)> {
        let path = search_path(&self.0.core.home)
            .iter()
            .map(|p| p.to_string_lossy().into_owned())
            .collect::<Vec<_>>()
            .join(":");
        vec![
            ("PATH".into(), path),
            ("HOME".into(), self.0.core.home.to_string_lossy().into_owned()),
            ("LANG".into(), std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".into())),
            ("TMPDIR".into(), std::env::var("TMPDIR").unwrap_or_else(|_| "/tmp".into())),
            ("USER".into(), std::env::var("USER").unwrap_or_default()),
            ("SHELL".into(), std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into())),
        ]
    }

    /// Stop the servers that a crash of Enigma left behind, and remove their files.
    fn reap_orphans(&self) {
        let Ok(entries) = std::fs::read_dir(&self.0.dir) else { return };
        for entry in entries.flatten() {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.ends_with(".pid") {
                if let Ok(text) = std::fs::read_to_string(&path)
                    && let Ok(v) = serde_json::from_str::<serde_json::Value>(&text)
                    && let (Some(pid), Some(m)) = (v["pid"].as_u64(), v["match"].as_str())
                    && pid > 1
                    && let Ok(out) = std::process::Command::new("/bin/ps").args(["-o", "command=", "-p", &pid.to_string()]).output()
                    && String::from_utf8_lossy(&out.stdout).contains(m)
                    && let Ok(pid) = i32::try_from(pid)
                {
                    // SAFETY: kill(2) with a negative pid signals a process group.
                    unsafe {
                        libc::kill(-pid, libc::SIGKILL);
                    }
                    tracing::info!(pid, "stopped a VS Code server that an earlier run left");
                }
                let _ = std::fs::remove_file(&path);
            } else if name.ends_with(".token") {
                let _ = std::fs::remove_file(&path);
            }
        }
    }

    /// The VS Code servers of this computer.
    pub async fn programs(&self) -> Vec<Program> {
        if let Some((at, list)) = self.0.cache.lock().unwrap_or_else(|e| e.into_inner()).as_ref()
            && at.elapsed() < Duration::from_secs(60)
        {
            return list.clone();
        }
        let dirs = self.0.options.search_dirs.clone().unwrap_or_else(|| search_path(&self.0.core.home));
        let code_paths = self.0.options.code_paths.clone().unwrap_or_else(|| {
            vec![
                PathBuf::from("/Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
                self.0.core.home.join("Applications/Visual Studio Code.app/Contents/Resources/app/bin/code"),
            ]
        });
        let (dirs2, code2) = (dirs.clone(), code_paths.clone());
        let found = tokio::task::spawn_blocking(move || {
            let mut found: Vec<(Kind, PathBuf)> = Vec::new();
            for kind in [Kind::OpenVsCodeServer, Kind::CodeServer] {
                if let Some(p) = find_program(kind.as_str(), &dirs2) {
                    found.push((kind, p));
                }
            }
            if let Some(p) = find_program("code", &dirs2).or_else(|| code2.into_iter().find(|p| is_executable(p))) {
                found.push((Kind::Code, p));
            }
            found
        })
        .await
        .unwrap_or_default();
        let versions = futures_util::future::join_all(found.iter().map(|(_, p)| version_of(p))).await;
        let list: Vec<Program> = found
            .into_iter()
            .zip(versions)
            .map(|((kind, path), version)| Program { kind, label: kind.label(), version, license: kind == Kind::Code, path })
            .collect();
        *self.0.cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), list.clone()));
        list
    }

    /// The servers of one screen connection.
    pub fn list(&self, owner: u64) -> Vec<ServerInfo> {
        let mut list: Vec<ServerInfo> = self.servers().values().filter(|s| s.owner == owner).map(|s| s.info.clone()).collect();
        list.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        list
    }

    /// Start a server for a project. `owner` is the screen connection.
    pub async fn start(&self, repo: &Repo, kind: Kind, accept_license: bool, owner: u64) -> Result<ServerInfo> {
        let _one_at_a_time = self.0.starting.lock().await;
        let core = &self.0.core;
        // One server for each project and screen: open the running one again.
        {
            let servers = self.servers();
            if let Some(s) = servers.values().find(|s| s.info.repo_id == repo.id && s.owner == owner && s.info.state != State::Stopped) {
                return Ok(s.info.clone());
            }
            if servers.values().filter(|s| s.info.state != State::Stopped).count() >= MAX_RUNNING {
                return Err(EngineError::limit(format!("Moss can run at most {MAX_RUNNING} VS Code servers.")));
            }
        }
        let program = self
            .programs()
            .await
            .into_iter()
            .find(|p| p.kind == kind)
            .ok_or_else(|| EngineError::not_found(format!("{} is not installed.", kind.label())))?;
        if program.license && !accept_license {
            return Err(EngineError::denied("Accept the license terms of the VS Code Server first."));
        }
        let mut port = 0u16;
        for p in self.ports() {
            let busy = self.servers().values().any(|s| s.info.port == p && s.info.state != State::Stopped);
            if !busy && port_free(p).await {
                port = p;
                break;
            }
        }
        if port == 0 {
            return Err(EngineError::unavailable("The ports 7340 to 7349 are all in use."));
        }

        // The consent can end during the awaits above. From here to the spawn, nothing waits.
        core.require(&repo.id, Scope::Shell)?;
        let id = new_id();
        let (extensions, data) = self.folders(kind, true)?;
        let root = repo.root.to_string_lossy().into_owned();
        let kept = [
            "--extensions-dir".to_owned(),
            extensions.to_string_lossy().into_owned(),
            "--user-data-dir".to_owned(),
            data.to_string_lossy().into_owned(),
        ];
        let token = hex(&random_bytes::<24>());
        let mut env = self.env();
        let mut token_file: Option<PathBuf> = None;
        let mut password: Option<String> = None;
        let folder = crate::mask::encode_uri_component(&root);
        let (args, url): (Vec<String>, String) = if kind == Kind::CodeServer {
            let pw = base64_url(&random_bytes::<12>());
            env.push(("PASSWORD".into(), pw.clone()));
            password = Some(pw);
            let mut a = vec![
                "--bind-addr".to_owned(),
                format!("127.0.0.1:{port}"),
                "--auth".into(),
                "password".into(),
                "--disable-telemetry".into(),
                "--disable-update-check".into(),
            ];
            a.extend(kept);
            a.push(root.clone());
            (a, format!("http://127.0.0.1:{port}/?folder={folder}"))
        } else {
            let file = self.0.dir.join(format!("{id}.token"));
            write_atomic(&file, token.as_bytes(), 0o600)?;
            token_file = Some(file.clone());
            let common = [
                "--host".to_owned(),
                "127.0.0.1".into(),
                "--port".into(),
                port.to_string(),
                "--connection-token-file".into(),
                file.to_string_lossy().into_owned(),
            ];
            let mut a: Vec<String> = Vec::new();
            if kind == Kind::Code {
                a.push("serve-web".into());
                a.extend(common);
                a.extend(kept);
                a.push("--accept-server-license-terms".into());
            } else {
                a.extend(common);
                a.extend(kept);
                a.extend(["--default-folder".to_owned(), root.clone(), "--telemetry-level".into(), "off".into()]);
            }
            (a, format!("http://127.0.0.1:{port}/?tkn={token}&folder={folder}"))
        };

        let mut cmd = Command::new(&program.path);
        cmd.args(&args)
            .env_clear()
            .envs(env)
            .current_dir(&repo.root)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0)
            .kill_on_drop(false);
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                if let Some(f) = &token_file {
                    let _ = std::fs::remove_file(f);
                }
                return Err(EngineError::unavailable(format!("{} did not start: {}.", kind.label(), e.kind())));
            }
        };
        let pid = child.id();
        let pid_file = pid.and_then(|pid| {
            let file = self.0.dir.join(format!("{id}.pid"));
            // The pid file names the server and a part of its command, for the clean-up after a crash.
            let m = token_file.as_ref().map(|f| f.to_string_lossy().into_owned()).unwrap_or_else(|| format!("127.0.0.1:{port}"));
            write_atomic(&file, json!({ "pid": pid, "match": m }).to_string().as_bytes(), 0o600).ok().map(|()| file)
        });
        let output = Arc::new(Mutex::new(String::new()));
        let info = ServerInfo {
            id: id.clone(),
            repo_id: repo.id.clone(),
            kind,
            label: kind.label(),
            port,
            state: State::Starting,
            url: None,
            password: password.clone(),
            started_at: now_iso(),
            message: None,
        };
        self.servers().insert(
            id.clone(),
            Server { info: info.clone(), owner, pid, token_file, pid_file, output: output.clone() },
        );
        // The output can name the token or the password: keep them out.
        let secrets: Vec<String> = std::iter::once(token.clone()).chain(password).collect();
        let mut readers = Vec::new();
        for stream in [child.stdout.take().map(Pipe::Out), child.stderr.take().map(Pipe::Err)].into_iter().flatten() {
            let (output, secrets) = (output.clone(), secrets.clone());
            readers.push(tokio::spawn(async move {
                let mut buf = vec![0u8; 4096];
                let mut stream = stream;
                loop {
                    match stream.read(&mut buf).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => {
                            let mut text = String::from_utf8_lossy(&buf[..n]).into_owned();
                            for s in &secrets {
                                text = text.replace(s.as_str(), "•••");
                            }
                            let mut o = output.lock().unwrap_or_else(|e| e.into_inner());
                            o.push_str(&text);
                            if o.len() > 4000 {
                                let mut cut = o.len() - 4000;
                                while !o.is_char_boundary(cut) {
                                    cut += 1;
                                }
                                o.drain(..cut);
                            }
                        }
                    }
                }
            }));
        }
        let me = self.clone();
        let (wid, label) = (id.clone(), kind.label());
        tokio::spawn(async move {
            let message = match child.wait().await {
                Ok(status) => {
                    use std::os::unix::process::ExitStatusExt;
                    match (status.code(), status.signal()) {
                        (_, Some(sig)) => format!("{label} stopped (signal {sig})."),
                        (Some(code), _) => format!("{label} stopped (exit code {code})."),
                        _ => format!("{label} stopped."),
                    }
                }
                Err(e) => format!("{label} did not start: {}.", e.kind()),
            };
            // The last words of the program come with its end. A child of the program that keeps the
            // pipe open must not hold this back.
            let _ = tokio::time::timeout(Duration::from_millis(300), futures_util::future::join_all(readers)).await;
            me.ended(&wid, &message);
        });
        self.bus().publish("vscode.state", json!({ "id": id, "repoId": repo.id, "state": "starting" }));
        let me = self.clone();
        let wait = if kind == Kind::Code { Duration::from_secs(300) } else { Duration::from_secs(60) };
        let wid = id.clone();
        tokio::spawn(async move { me.wait_ready(&wid, url, wait).await });
        Ok(info)
    }

    /// Wait until the server answers, then give the screens its address.
    async fn wait_ready(&self, id: &str, url: String, timeout: Duration) {
        let until = Instant::now() + timeout;
        loop {
            let (state, port) = match self.servers().get(id) {
                Some(s) => (s.info.state, s.info.port),
                None => return,
            };
            if state != State::Starting || Instant::now() >= until {
                break;
            }
            if answers(port).await {
                let repo_id = {
                    let mut servers = self.servers();
                    let Some(s) = servers.get_mut(id) else { return };
                    if s.info.state != State::Starting {
                        return;
                    }
                    s.info.state = State::Running;
                    s.info.url = Some(url);
                    s.info.repo_id.clone()
                };
                self.bus().publish("vscode.state", json!({ "id": id, "repoId": repo_id, "state": "running" }));
                return;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        let label = {
            let servers = self.servers();
            match servers.get(id) {
                Some(s) if s.info.state == State::Starting => s.info.label,
                _ => return,
            }
        };
        self.kill(id, &format!("{label} did not answer in time."));
    }

    /// The server ended: its files go away, and the screens hear it.
    fn ended(&self, id: &str, message: &str) {
        let (repo_id, token_file, pid_file) = {
            let mut servers = self.servers();
            let Some(s) = servers.get_mut(id) else { return };
            if s.info.state == State::Stopped {
                return;
            }
            s.info.state = State::Stopped;
            s.info.url = None;
            s.info.password = None;
            let out = s.output.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let tail: String = out.trim().lines().rev().take(2).collect::<Vec<_>>().into_iter().rev().collect::<Vec<_>>().join(" ");
            let tail: String = tail.chars().take(300).collect();
            s.info.message = Some(if tail.is_empty() { message.to_owned() } else { format!("{message} {tail}") });
            (s.info.repo_id.clone(), s.token_file.take(), s.pid_file.take())
        };
        for f in [token_file, pid_file].into_iter().flatten() {
            let _ = std::fs::remove_file(f);
        }
        self.bus().publish("vscode.state", json!({ "id": id, "repoId": repo_id, "state": "stopped" }));
        tracing::info!("a VS Code server stopped");
    }

    /// Stop the program of a server and mark it as stopped.
    fn kill(&self, id: &str, message: &str) {
        let pid = self.servers().get_mut(id).and_then(|s| s.pid.take());
        if let Some(pid) = pid {
            kill_group(pid);
        }
        self.ended(id, message);
    }

    /// Stop one server of a screen connection.
    pub fn stop(&self, id: &str, repo_id: &str, owner: u64) -> Result<bool> {
        let label = {
            let servers = self.servers();
            match servers.get(id) {
                Some(s) if s.owner == owner && s.info.repo_id == repo_id => s.info.label,
                _ => return Err(EngineError::not_found("No VS Code server has this id.")),
            }
        };
        self.kill(id, &format!("You stopped {label}."));
        self.servers().remove(id);
        Ok(true)
    }

    fn kill_where(&self, matches: impl Fn(&Server) -> bool, reason: &str) -> usize {
        let ids: Vec<(String, &'static str)> =
            self.servers().iter().filter(|(_, s)| matches(s)).map(|(id, s)| (id.clone(), s.info.label)).collect();
        for (id, label) in &ids {
            self.kill(id, &format!("Moss stopped {label}: {reason}."));
            self.servers().remove(id);
        }
        ids.len()
    }

    /// Stop the servers of a project: its consent ended, or it left the list.
    pub fn kill_repo(&self, repo_id: &str, reason: &str) -> usize {
        self.kill_where(|s| s.info.repo_id == repo_id, reason)
    }

    /// Stop the servers of a screen connection that ended.
    pub fn kill_owner(&self, owner: u64) -> usize {
        self.kill_where(|s| s.owner == owner, "the window ended")
    }

    /// Stop all the servers: Enigma stops.
    pub fn close_all(&self) {
        self.kill_where(|_| true, "Moss stops");
    }

    /// The running servers (not stopped ones).
    pub fn running(&self) -> usize {
        self.servers().values().filter(|s| s.info.state != State::Stopped).count()
    }
}

enum Pipe {
    Out(tokio::process::ChildStdout),
    Err(tokio::process::ChildStderr),
}

impl Pipe {
    async fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        match self {
            Pipe::Out(s) => s.read(buf).await,
            Pipe::Err(s) => s.read(buf).await,
        }
    }
}

fn base64_url(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

/// Does something on 127.0.0.1:port answer with HTTP? Any status counts.
async fn answers(port: u16) -> bool {
    let attempt = async {
        let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.ok()?;
        s.write_all(b"GET / HTTP/1.0\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n").await.ok()?;
        let mut head = [0u8; 5];
        s.read_exact(&mut head).await.ok()?;
        (&head == b"HTTP/").then_some(())
    };
    tokio::time::timeout(Duration::from_secs(2), attempt).await.ok().flatten().is_some()
}
