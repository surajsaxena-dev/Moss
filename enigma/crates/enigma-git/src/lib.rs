//! Git for Enigma: status, diffs, commits, branches, merges, remotes and clones,
//! with the git of the computer and fixed arguments.
//!
//! Calls (the names and the shapes of Rumi):
//! - `git.*`: status, diff, stage, unstage, commit, branches, branch.create, switch, log, graph,
//!   show, blame, file.at, file.versions, discard, merge.preview, activity.
//! - `gitx.*`: run (the catalog of actions), conflicts, resolve, undo, clone; and `clone.stop`.
//! - `repo.create`: a new project with a git repo.
//!
//! Rules that every call keeps:
//! - git runs through `tokio::process::Command` with a list of arguments, never a shell.
//!   Each value of the screens goes after `--end-of-options` or `--`.
//! - Without the consent "shell", git runs no hook, no filter, no textconv, no external
//!   diff and no merge driver (the safe mode, runner.rs).
//! - A secret file never goes into a save (the commit guard, guard.rs).
//! - A change needs the consent "write"; a command that talks to a remote needs "shell" too.
//! - Each change publishes `git.changed`.

// The argument lists are built with `av!`, which gives a Vec: a few of them are only read.
#![allow(clippy::useless_vec)]

mod calls_read;
mod calls_work;
mod driver;
pub mod guard;
mod kit;
mod projects;
mod rules;
pub mod runner;
mod trash;

use enigma_core::{Core, EngineError, Registry, Result, Scope};
use runner::{Programs, Ttl};
use serde_json::json;
use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

pub use driver::{Identity, Layout};
pub use rules::{is_remote_url, secret_reason};

/// What finds the values of your vault secrets in a line of a commit (the host gives it: the
/// vault is not in this module). Each run of the guard asks for a new one, so a secret that you
/// add counts at once.
pub type SecretFinder = Arc<dyn Fn() -> Box<dyn Fn(&str) -> bool + Send> + Send + Sync>;

/// The state of the git module: the git program, what it learned about repos,
/// the queue of changes of each repo, and the clones that run now.
pub struct Git {
    pub(crate) core: Arc<Core>,
    pub(crate) bin: PathBuf,
    pub(crate) home: PathBuf,
    pub(crate) programs: Ttl<Programs>,
    pub(crate) layouts: Ttl<Option<Layout>>,
    pub(crate) identities: Ttl<Option<Identity>>,
    pub(crate) filters: Ttl<bool>,
    queues: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    pub(crate) clones: Mutex<Vec<kit::clone::Running>>,
    running: Mutex<Vec<(u64, String, tokio::sync::watch::Sender<bool>)>>,
    next_run: std::sync::atomic::AtomicU64,
    /// The values of the vault for the commit guard (`set_secret_finder`).
    pub(crate) secrets: OnceLock<SecretFinder>,
}

/// A command that needs the consent "shell" and runs now. It leaves the list when dropped.
pub(crate) struct Tracked {
    git: Arc<Git>,
    id: u64,
}

impl Drop for Tracked {
    fn drop(&mut self) {
        self.git.running.lock().unwrap_or_else(|e| e.into_inner()).retain(|(id, _, _)| *id != self.id);
    }
}

impl Git {
    pub fn new(core: &Arc<Core>) -> Arc<Self> {
        Arc::new(Self {
            core: core.clone(),
            bin: runner::find_git(),
            home: core.home.clone(),
            programs: Ttl::new(10),
            layouts: Ttl::new(30),
            identities: Ttl::new(60),
            filters: Ttl::new(10),
            queues: Mutex::new(HashMap::new()),
            clones: Mutex::new(Vec::new()),
            running: Mutex::new(Vec::new()),
            next_run: std::sync::atomic::AtomicU64::new(1),
            secrets: OnceLock::new(),
        })
    }

    /// The commit guard also stops a commit that has the value of one of your vault secrets.
    pub fn set_secret_finder(&self, finder: SecretFinder) {
        let _ = self.secrets.set(finder);
    }

    /// Note a command that runs with hooks or talks to a remote. The receiver turns true
    /// when the repo loses its consent "shell" or leaves the list.
    pub(crate) fn track(self: &Arc<Self>, repo_id: &str) -> (tokio::sync::watch::Receiver<bool>, Tracked) {
        let id = self.next_run.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (tx, rx) = tokio::sync::watch::channel(false);
        self.running.lock().unwrap_or_else(|e| e.into_inner()).push((id, repo_id.to_owned(), tx));
        (rx, Tracked { git: self.clone(), id })
    }

    /// Stop the commands of a repo that need the consent "shell".
    pub(crate) fn stop_network_for(&self, repo_id: &str) {
        for (_, id, tx) in self.running.lock().unwrap_or_else(|e| e.into_inner()).iter() {
            if id == repo_id {
                let _ = tx.send(true);
            }
        }
    }

    /// Run `work` in the queue of a repo: the changes of one repo go one at a time.
    pub(crate) async fn serial<T, F: Future<Output = Result<T>>>(&self, repo_id: &str, work: F) -> Result<T> {
        let lock = {
            let mut queues = self.queues.lock().unwrap_or_else(|e| e.into_inner());
            queues.entry(repo_id.to_owned()).or_default().clone()
        };
        let _turn = lock.lock().await;
        work.await
    }

    /// The git mode of the next change of a repo: "full" with the consent "shell".
    pub(crate) fn mode_of(&self, repo_id: &str) -> runner::Mode {
        match self.core.repos.get(repo_id) {
            Ok(r) if r.has(Scope::Shell) => runner::Mode::Full,
            _ => runner::Mode::Safe,
        }
    }

    /// Tell the screens that the git data of a repo changed. A change of files tells it too.
    pub(crate) fn changed(&self, repo_id: &str, op: &str, paths: &[String], files: bool) {
        self.core.bus.publish("git.changed", json!({ "repoId": repo_id, "op": op }));
        if files || !paths.is_empty() {
            let shown: Vec<&String> = paths.iter().take(200).collect();
            self.core.bus.publish("fs.changed", json!({ "repoId": repo_id, "paths": shown, "kind": "git" }));
        }
    }

    /// The repo for a read: its id must be well formed.
    pub(crate) fn repo(&self, repo_id: &str) -> Result<enigma_core::Repo> {
        check_id(repo_id)?;
        self.core.repos.get(repo_id)
    }

    /// The repo for a change: it needs the consent "write".
    pub(crate) fn repo_for_change(&self, repo_id: &str) -> Result<enigma_core::Repo> {
        check_id(repo_id)?;
        self.core.require(repo_id, Scope::Write)
    }

    pub(crate) fn tmp_dir(&self) -> Result<PathBuf> {
        let dir = self.core.data_dir.join("run").join("git");
        enigma_core::store::make_private_dir(&self.core.data_dir.join("run"))?;
        enigma_core::store::make_private_dir(&dir)?;
        Ok(dir)
    }
}

fn check_id(id: &str) -> Result<()> {
    if enigma_core::repos::valid_id(id) { Ok(()) } else { Err(EngineError::invalid("A repo id looks like \"r_ab12cd34ef\".")) }
}

/// The path of a repo on the disk for a path from a screen (for work on files).
pub(crate) fn resolve(root: &Path, rel: &str) -> Result<PathBuf> {
    enigma_core::paths::resolve(root, rel)
}

/// Register the calls of this module. The host gives the `Git` its secret finder.
pub fn register(r: &mut Registry, core: &Arc<Core>) -> Arc<Git> {
    let git = Git::new(core);
    calls_read::register(r, &git);
    calls_work::register(r, &git);
    kit::register(r, &git);
    projects::register(r, &git);
    {
        // A repo that left the list, or lost its consent: what Enigma learned about it goes away.
        let git = git.clone();
        core.on_repo_closed(move |repo_id, scope| {
            if let Ok(repo) = git.core.repos.get(repo_id) {
                git.forget(&repo.root);
            }
            if scope == Some(Scope::Shell) || scope.is_none() {
                git.stop_network_for(repo_id);
            }
        });
    }
    {
        // A screen connection ended: its clones stop, and git removes their unfinished folders.
        let git = git.clone();
        core.on_disconnect(move |conn| git.stop_clones_of(conn));
    }
    git
}

/// Register `dev.guard` (the commit guard) when no other module has it. Moss's
/// commit sheet asks for it; `git.commit` runs the same guard again.
pub fn register_dev_guard(r: &mut Registry, core: &Arc<Core>) -> Arc<Git> {
    let git = Git::new(core);
    guard::register(r, &git);
    git
}
