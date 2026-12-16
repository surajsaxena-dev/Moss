//! A project in a temporary folder, an engine with the calls of this module and of the terminals,
//! and a fake `docker` CLI on the search path.

#![allow(dead_code)]

use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, EventFrame, FixedHost, Registry, Scope};
use enigma_run::RunOptions;
use enigma_term::Terms;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::broadcast;

pub struct Rig {
    pub dir: tempfile::TempDir,
    pub engine: Engine,
    pub core: Arc<Core>,
    pub conn: Arc<Conn>,
    pub repo_id: String,
    pub root: PathBuf,
    /// The folder with the fake CLI (and the files that it answers with).
    pub bin: PathBuf,
    pub terms: Arc<Terms>,
    pub rx: tokio::sync::Mutex<broadcast::Receiver<EventFrame>>,
}

pub struct Opts<'a> {
    pub files: &'a [(&'a str, &'a str)],
    pub shell: bool,
    /// Put the fake docker on the search path.
    pub docker: bool,
    /// Fake programs that are on the search path too: (name, shell script body).
    pub tools: &'a [(&'a str, &'a str)],
    /// The answer of the native dialogs.
    pub allow_dialogs: bool,
    /// The mask of the secrets of the vault.
    pub mask: Option<enigma_run::MaskSource>,
    /// The terminals of the engine, for `run.ports`.
    pub terminals: Option<enigma_run::TermList>,
    /// The real Docker of this Mac: its folders on the search path, and your home folder.
    pub real_docker: bool,
    /// The name of the folder of the project.
    pub name: &'a str,
}

impl Default for Opts<'_> {
    fn default() -> Self {
        Self { files: &[], shell: true, docker: true, tools: &[], allow_dialogs: true, mask: None, terminals: None, real_docker: false, name: "orders-service" }
    }
}

const FAKE_DOCKER: &str = r#"#!/bin/sh
# The engine gives the CLI a clean environment: the system tools are found by name here.
PATH="/usr/bin:/bin:$PATH"
dir="$(cd "$(dirname "$0")" && pwd)"
printf '%s\n' "$*" >> "$dir/calls.log"
case "$1" in
  version)
    if [ -f "$dir/down" ]; then echo "Cannot connect to the Docker daemon" >&2; exit 1; fi
    echo "29.0.1" ;;
  ps) if [ -f "$dir/ps.json" ]; then cat "$dir/ps.json"; fi ;;
  images) if [ -f "$dir/images.json" ]; then cat "$dir/images.json"; fi ;;
  inspect)
    for last; do :; done
    if [ -f "$dir/inspect-$last.json" ]; then cat "$dir/inspect-$last.json"; else echo "Error: No such object: $last" >&2; echo "[]"; exit 1; fi ;;
  logs)
    for last; do :; done
    if [ "$last" = "slow" ]; then sleep 30; fi
    echo "2026-12-16T10:00:00.000Z hello from the container with vaultvalue"
    printf '2026-12-16T10:00:01.000Z \033[31mred error\033[0m\n' >&2 ;;
  start|stop|restart|rm)
    for last; do :; done
    if [ "$last" = "broken" ]; then echo "Error response from daemon: boom" >&2; exit 1; fi
    echo "$last" ;;
  compose) echo "FAKE-COMPOSE $*" ;;
  *) echo "unknown: $*" >&2; exit 2 ;;
esac
"#;

pub fn write_exec(path: &Path, body: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, body).unwrap();
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
}

/// Write files into a folder. A path that ends with "*" gets the executable bit.
pub fn put_files(root: &Path, files: &[(&str, &str)]) {
    for (path, text) in files {
        match path.strip_suffix('*') {
            Some(p) => write_exec(&root.join(p), text),
            None => {
                let abs = root.join(path);
                std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
                std::fs::write(abs, text).unwrap();
            }
        }
    }
}

impl Rig {
    pub fn new(opts: Opts<'_>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = if opts.real_docker { PathBuf::from(std::env::var("HOME").unwrap()) } else { dir.path().join("home") };
        std::fs::create_dir_all(&home).unwrap();
        let project = dir.path().join(opts.name);
        std::fs::create_dir(&project).unwrap();
        put_files(&project, opts.files);
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        if opts.docker && !opts.real_docker {
            write_exec(&bin.join("docker"), FAKE_DOCKER);
        }
        for (name, body) in opts.tools {
            write_exec(&bin.join(name), &format!("#!/bin/sh\n{body}\n"));
        }
        let core = Core::new(CoreOptions {
            data_dir: dir.path().join("data"),
            home,
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(opts.allow_dialogs)),
        })
        .unwrap();
        let mut r = Registry::new();
        enigma_core::sys::register(&mut r);
        let terms = enigma_term::register(&mut r, &core);
        enigma_run::register_with(&mut r, &core, terms.clone(), RunOptions { search_dirs: if opts.real_docker { None } else { Some(vec![bin.clone()]) }, mask: opts.mask.clone(), terminals: opts.terminals.clone() });
        let rx = core.bus.subscribe();
        let (repo, _) = core.repos.mount(&project).unwrap();
        if opts.shell {
            core.repos.set(&repo.id, Scope::Shell, true).unwrap();
        }
        Self {
            engine: Engine::new(core.clone(), r),
            core,
            conn: Conn::new(),
            repo_id: repo.id,
            root: repo.root,
            bin,
            terms,
            rx: tokio::sync::Mutex::new(rx),
            dir,
        }
    }

    pub fn with_files(files: &[(&str, &str)]) -> Self {
        Self::new(Opts { files, ..Default::default() })
    }

    /// Another project of the same engine. Gives its id and its root.
    pub fn add_repo(&self, name: &str, files: &[(&str, &str)]) -> (String, PathBuf) {
        let project = self.dir.path().join(name);
        std::fs::create_dir_all(&project).unwrap();
        put_files(&project, files);
        let (repo, _) = self.core.repos.mount(&project).unwrap();
        (repo.id, repo.root)
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(&self.conn, name, args).await
    }

    pub async fn ok(&self, name: &str, args: Value) -> Value {
        self.call(name, args).await.unwrap_or_else(|e| panic!("{name} failed: {e}"))
    }

    pub async fn err(&self, name: &str, args: Value) -> EngineError {
        match self.call(name, args).await {
            Ok(v) => panic!("{name} should fail, it gave {v}"),
            Err(e) => e,
        }
    }

    pub fn id(&self) -> &str {
        &self.repo_id
    }

    pub fn put(&self, rel: &str, text: &str) {
        put_files(&self.root, &[(rel, text)]);
    }

    /// What the fake CLI was called with, one line for each call.
    pub fn docker_calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.bin.join("calls.log")).unwrap_or_default().lines().map(str::to_owned).collect()
    }

    /// The containers that the fake `docker ps` lists: one JSON object for each line.
    pub fn set_ps(&self, rows: &[Value]) {
        let text: String = rows.iter().map(|r| format!("{r}\n")).collect();
        std::fs::write(self.bin.join("ps.json"), text).unwrap();
    }

    pub fn set_images(&self, rows: &[Value]) {
        let text: String = rows.iter().map(|r| format!("{r}\n")).collect();
        std::fs::write(self.bin.join("images.json"), text).unwrap();
    }

    pub fn set_inspect(&self, id: &str, value: &Value) {
        std::fs::write(self.bin.join(format!("inspect-{id}.json")), value.to_string()).unwrap();
    }

    pub fn engine_down(&self, down: bool) {
        let f = self.bin.join("down");
        if down {
            std::fs::write(f, "").unwrap();
        } else {
            let _ = std::fs::remove_file(f);
        }
    }

    /// The text that a terminal showed: what it had when it opened, and what came after, until
    /// `needle` shows (up to 20 seconds).
    pub async fn wait_output(&self, opened: &Value, needle: &str) -> String {
        let term_id = opened["terminal"]["id"].as_str().unwrap().to_owned();
        let mut text = opened["scrollback"].as_str().unwrap_or("").to_owned();
        let mut rx = self.rx.lock().await;
        let end = tokio::time::Instant::now() + Duration::from_secs(20);
        while !text.contains(needle) {
            let left = end.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Ok(frame)) if frame.event == "term.data" && frame.data["id"] == term_id.as_str() => {
                    text.push_str(frame.data["data"].as_str().unwrap_or(""));
                }
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                _ => break,
            }
        }
        text
    }
}

/// A row of `docker ps --format '{{json .}}'`.
pub fn docker_row(id: &str, name: &str, image: &str, state: &str, working_dir: Option<&Path>, service: &str) -> Value {
    let labels = match working_dir {
        Some(dir) => format!("com.docker.compose.project=shop,com.docker.compose.service={service},com.docker.compose.project.working_dir={}", dir.display()),
        None => "maintainer=someone".to_owned(),
    };
    json!({
        "ID": id, "Names": name, "Image": image, "State": state, "Status": if state == "running" { "Up 2 minutes (healthy)" } else { "Exited (0) 1 hour ago" },
        "Ports": "127.0.0.1:4566->4566/tcp", "CreatedAt": "2026-12-16 10:00:00 +0100 CET", "Labels": labels,
    })
}

/// The folder of a path, as the engine knows it (links resolved).
pub fn real(p: &Path) -> PathBuf {
    p.canonicalize().unwrap()
}
