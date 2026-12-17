//! The fixtures of the tests: real repos in temporary folders, the real git of
//! the computer, and an engine with the calls of this crate. The global git
//! config is never touched: the home of the engine is a temporary folder, and
//! the commands of the fixtures set their identity with "-c".
#![allow(dead_code)]

use enigma_core::bus::EventFrame;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, FixedHost, Registry, Result, Scope};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use tempfile::TempDir;

pub struct Fx {
    pub dir: TempDir,
    pub core: Arc<Core>,
    pub engine: Engine,
    pub conn: Arc<Conn>,
    pub home: PathBuf,
}

pub struct Proj {
    pub id: String,
    pub root: PathBuf,
}

/// Run the git of the computer in a folder, with an identity for this command only.
pub fn git(dir: &Path, home: &Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .current_dir(dir)
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultBranch=main", "-c", "protocol.file.allow=always"])
        .args(args)
        .env_clear()
        .env("PATH", "/usr/bin:/bin:/opt/homebrew/bin")
        .env("HOME", home)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .expect("git runs");
    assert!(out.status.success(), "git {args:?} failed: {}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

impl Fx {
    /// An engine whose dialogs answer `allow`.
    pub fn new(allow: bool) -> Fx {
        let dir = tempfile::tempdir().expect("a temporary folder");
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let core = Core::new(CoreOptions {
            data_dir: dir.path().join("data"),
            home: home.clone(),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(allow)),
        })
        .expect("a core");
        let mut r = Registry::new();
        enigma_git::register(&mut r, &core);
        enigma_git::register_dev_guard(&mut r, &core);
        let engine = Engine::new(core.clone(), r);
        Fx { dir, core, engine, conn: Conn::new(), home }
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.engine.call(&self.conn, name, args).await
    }

    /// A call that must work.
    pub async fn ok(&self, name: &str, args: Value) -> Value {
        self.call(name, args).await.unwrap_or_else(|e| panic!("{name} failed: {e}"))
    }

    /// The error code of a call that must fail.
    pub async fn code(&self, name: &str, args: Value) -> String {
        match self.call(name, args).await {
            Ok(v) => panic!("{name} should fail, it gave {v}"),
            Err(e) => e.code.to_owned(),
        }
    }

    pub async fn err(&self, name: &str, args: Value) -> enigma_core::EngineError {
        self.call(name, args).await.expect_err("the call should fail")
    }

    /// A new folder with a git repo on "main" and a commit, open as a project with the consent "write".
    pub fn project(&self, name: &str) -> Proj {
        let p = self.bare_project(name);
        self.write(&p, "README.md", "hello\n");
        self.git(&p, &["add", "."]);
        self.git(&p, &["commit", "-q", "-m", "First"]);
        self.allow(&p, Scope::Write);
        p
    }

    /// A folder with a git repo and no commit, open as a project with no consent.
    pub fn bare_project(&self, name: &str) -> Proj {
        let root = self.dir.path().join(name);
        std::fs::create_dir_all(&root).unwrap();
        git(&root, &self.home, &["init", "-q", "-b", "main"]);
        // The identity of this repo only: Enigma reads it like the one of your git config.
        git(&root, &self.home, &["config", "--local", "user.name", "Test"]);
        git(&root, &self.home, &["config", "--local", "user.email", "test@example.com"]);
        let (repo, _) = self.core.repos.mount(&root).expect("a mount");
        Proj { id: repo.id, root: repo.root }
    }

    pub fn allow(&self, p: &Proj, scope: Scope) {
        self.core.repos.set(&p.id, scope, true).unwrap();
    }

    pub fn git(&self, p: &Proj, args: &[&str]) -> String {
        git(&p.root, &self.home, args)
    }

    pub fn write(&self, p: &Proj, rel: &str, text: &str) {
        let f = p.root.join(rel);
        std::fs::create_dir_all(f.parent().unwrap()).unwrap();
        std::fs::write(f, text).unwrap();
    }

    pub fn read(&self, p: &Proj, rel: &str) -> String {
        std::fs::read_to_string(p.root.join(rel)).unwrap()
    }

    pub fn exists(&self, p: &Proj, rel: &str) -> bool {
        p.root.join(rel).exists()
    }

    /// Write a file, stage it and commit it with the CLI.
    pub fn commit_file(&self, p: &Proj, rel: &str, text: &str, msg: &str) -> String {
        self.write(p, rel, text);
        self.git(p, &["add", "--", rel]);
        self.git(p, &["commit", "-q", "-m", msg]);
        self.git(p, &["rev-parse", "HEAD"]).trim().to_owned()
    }

    /// A bare repo in the temporary folder, to push to and to pull from.
    pub fn remote(&self, name: &str) -> PathBuf {
        let path = self.dir.path().join(name);
        std::fs::create_dir_all(&path).unwrap();
        git(&path, &self.home, &["init", "-q", "--bare", "-b", "main"]);
        path
    }

    /// The events that are waiting, with their names.
    pub fn events(rx: &mut tokio::sync::broadcast::Receiver<EventFrame>) -> Vec<EventFrame> {
        let mut out = Vec::new();
        while let Ok(e) = rx.try_recv() {
            out.push(e);
        }
        out
    }
}

pub fn args(p: &Proj, more: Value) -> Value {
    let mut v = json!({ "repoId": p.id });
    if let (Some(a), Some(b)) = (v.as_object_mut(), more.as_object()) {
        for (k, x) in b {
            a.insert(k.clone(), x.clone());
        }
    }
    v
}
