//! Files for Enigma: read, write, list, search, trash, uploads, drafts, the scan of a project and its changes on the disk.
//!
//! The calls match the file calls of Rumi (same names, same arguments, same
//! results, same error codes), with one deliberate change: Moss is an editor,
//! so it opens, reads and edits `.env` files and the like. The git folder stays
//! closed: it changes only through git.

mod drafts;
mod edit;
mod graph;
mod guard;
mod read;
mod scan;
mod search;
mod symbols;
mod upload;
mod walk;
mod watch;

#[cfg(test)]
mod testkit;

use enigma_core::paths::{self, check_rel};
use enigma_core::repos::valid_id;
use enigma_core::{Core, Ctx, EngineError, Registry, Repo, Result, Scope};
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant, SystemTime};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

/// The most paths that one `fs.changed` event carries.
pub(crate) const MAX_EVENT_PATHS: usize = 200;

/// How long an open upload waits for its next chunk.
const UPLOAD_IDLE: Duration = Duration::from_secs(60);

/// The settings of the module that a test changes.
#[derive(Clone)]
pub(crate) struct Options {
    pub upload_idle: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self { upload_idle: UPLOAD_IDLE }
    }
}

/// The state of this module. Each handler holds an `Arc` of it.
pub(crate) struct Fs {
    core: Weak<Core>,
    pub options: Options,
    /// One queue of changes for each project: a change waits for the one before it.
    locks: Mutex<HashMap<String, Arc<AsyncMutex<()>>>>,
    pub uploads: upload::Uploads,
    pub watch: watch::Watchers,
    pub jobs: scan::Jobs,
    pub drafts: drafts::Drafts,
    pub graphs: Mutex<HashMap<String, (Instant, Arc<graph::Graph>)>>,
    pub symbols: symbols::Symbols,
}

impl Fs {
    fn new(core: &Arc<Core>, options: Options) -> Arc<Self> {
        Arc::new(Self {
            core: Arc::downgrade(core),
            options,
            locks: Mutex::new(HashMap::new()),
            uploads: upload::Uploads::default(),
            watch: watch::Watchers::default(),
            jobs: scan::Jobs::default(),
            drafts: drafts::Drafts::default(),
            graphs: Mutex::new(HashMap::new()),
            symbols: symbols::Symbols::default(),
        })
    }

    pub fn core(&self) -> Option<Arc<Core>> {
        self.core.upgrade()
    }

    /// A project for reading: it is in the list, its folder is there, and its disk is watched.
    pub async fn reader(self: &Arc<Self>, ctx: &Ctx, repo_id: &str) -> Result<Repo> {
        let repo = open_repo(&ctx.core, repo_id)?;
        self.watch.ensure(&ctx.core, self, &repo).await;
        Ok(repo)
    }

    /// A project for changes: it needs the consent "write" too.
    pub async fn writer(self: &Arc<Self>, ctx: &Ctx, repo_id: &str) -> Result<Repo> {
        check_id(repo_id)?;
        ctx.core.require(repo_id, Scope::Write)?;
        self.reader(ctx, repo_id).await
    }

    /// Wait for the changes before this one in the same project. The consent
    /// may have ended while this change waited: then it does not run.
    pub async fn turn(&self, ctx: &Ctx, repo_id: &str) -> Result<OwnedMutexGuard<()>> {
        let lock = {
            let mut locks = self.locks.lock().unwrap_or_else(|e| e.into_inner());
            locks.entry(repo_id.to_owned()).or_default().clone()
        };
        let turn = lock.lock_owned().await;
        ctx.core.require(repo_id, Scope::Write)?;
        Ok(turn)
    }

    /// Tell the screens that files changed. A file that came, went or moved
    /// changes the links of the files, so the graph is made again. The index of
    /// the symbols reads the changed files again at its next call.
    pub fn changed(&self, core: &Core, repo_id: &str, paths: &[String], kind: &str) {
        self.symbols.changed(repo_id, paths);
        if kind != "write" {
            self.graphs.lock().unwrap_or_else(|e| e.into_inner()).remove(repo_id);
        }
        let paths: Vec<&String> = paths.iter().take(MAX_EVENT_PATHS).collect();
        core.bus.publish("fs.changed", json!({ "repoId": repo_id, "paths": paths, "kind": kind }));
    }

    /// A project left the list, or lost a consent.
    fn repo_closed(&self, repo_id: &str, scope: Option<Scope>) {
        match scope {
            // The consent for changes ended: open uploads stop and lose their temporary files.
            Some(Scope::Write) => self.uploads.drop_repo(repo_id),
            Some(Scope::Shell) => {}
            None => {
                self.uploads.drop_repo(repo_id);
                self.watch.stop(repo_id);
                self.jobs.forget_repo(repo_id);
                if let Some(core) = self.core() {
                    self.drafts.drop_repo(&core, repo_id);
                }
                self.graphs.lock().unwrap_or_else(|e| e.into_inner()).remove(repo_id);
                self.symbols.drop_repo(repo_id);
                self.locks.lock().unwrap_or_else(|e| e.into_inner()).remove(repo_id);
            }
        }
    }
}

/// Register the calls of this module.
pub fn register(r: &mut Registry, core: &Arc<Core>) {
    register_with(r, core, Options::default());
}

pub(crate) fn register_with(r: &mut Registry, core: &Arc<Core>, options: Options) {
    let fs = Fs::new(core, options);
    {
        let fs = fs.clone();
        core.on_repo_closed(move |repo_id, scope| fs.repo_closed(repo_id, scope));
    }
    read::register(r, &fs);
    edit::register(r, &fs);
    upload::register(r, &fs);
    search::register(r, &fs);
    drafts::register(r, &fs);
    scan::register(r, &fs);
    graph::register(r, &fs);
    symbols::register(r, &fs);
}

// ---------------------------------------------------------------------------
// Helpers that the modules share

/// A project id looks like "r_ab12cd34ef".
pub(crate) fn check_id(id: &str) -> Result<()> {
    if valid_id(id) { Ok(()) } else { Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\".")) }
}

/// The project with this id, when its folder is there.
pub(crate) fn open_repo(core: &Core, id: &str) -> Result<Repo> {
    check_id(id)?;
    let repo = core.repos.get(id)?;
    if !repo.root.is_dir() {
        return Err(EngineError::not_found("The folder of this project is missing."));
    }
    Ok(repo)
}

/// A path argument: at most 4096 characters, and not empty when `needed`.
pub(crate) fn path_arg(path: &str, needed: bool) -> Result<()> {
    if path.len() > 4096 || path.chars().count() > 4096 {
        return Err(EngineError::invalid("A path has 4096 characters at most."));
    }
    if needed && path.is_empty() {
        return Err(EngineError::invalid("Give a path in the project."));
    }
    check_rel(path)
}

/// A path to change: in the project, not empty, and not in the git folder.
pub(crate) fn change_path(root: &std::path::Path, rel: &str) -> Result<()> {
    path_arg(rel, true)?;
    paths::resolve(root, rel)?;
    if guard::has_git_part(rel) {
        return Err(guard::git_refused());
    }
    Ok(())
}

/// A path to change that may be a link itself (to remove or to move): the folder
/// above it must stay in the project, and the link is not followed.
pub(crate) fn change_leaf(root: &std::path::Path, rel: &str) -> Result<()> {
    path_arg(rel, true)?;
    paths::resolve(root, rel.rsplit_once('/').map_or("", |(parent, _)| parent))?;
    if guard::has_git_part(rel) {
        return Err(guard::git_refused());
    }
    Ok(())
}

/// Run blocking work off the async threads.
pub(crate) async fn blocking<T, F>(f: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| EngineError::internal("A file call stopped. Moss logged it."))?
}

pub(crate) fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(out, "{b:02x}");
    }
    out
}

pub(crate) fn sha256_hex(bytes: &[u8]) -> String {
    hex(ring::digest::digest(&ring::digest::SHA256, bytes).as_ref())
}

/// The SHA-256 of a file, read in pieces.
pub(crate) fn sha256_file(path: &std::path::Path) -> std::io::Result<String> {
    use std::io::Read;
    let mut file = std::fs::File::open(path)?;
    let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(hex(ctx.finish().as_ref()))
}

/// A SHA-256 as the screens send it: 64 lower case hex digits.
pub(crate) fn is_sha(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub(crate) fn iso_of(t: SystemTime) -> String {
    enigma_core::time::iso(t)
}

/// The length of a text in UTF-16 code units, as the screens (JavaScript) count it.
pub(crate) fn utf16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// A name of a temporary file next to its target.
pub(crate) fn tmp_name(base: &str) -> String {
    let mut end = base.len().min(120);
    while !base.is_char_boundary(end) {
        end -= 1;
    }
    let tag: [u8; 6] = enigma_core::store::random_bytes();
    format!(".{}.moss-{}.tmp", &base[..end], hex(&tag))
}

/// True for the name of a temporary file of this module.
pub(crate) fn is_tmp_name(name: &str) -> bool {
    name.starts_with('.')
        && name.ends_with(".tmp")
        && name.rfind(".moss-").is_some_and(|i| {
            let tag = &name[i + 6..name.len() - 4];
            tag.len() == 12 && tag.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        })
}

/// The last part of a path in the project.
pub(crate) fn base_of(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn registers_every_call_once_beside_the_core() {
        let kit = testkit::Kit::new().await;
        let mut r = Registry::new();
        enigma_core::sys::register(&mut r);
        register(&mut r, &kit.core);
        let names = r.names();
        for name in [
            "fs.read", "fs.write", "fs.list", "fs.stat", "fs.files", "fs.search", "fs.mkdir", "fs.rename", "fs.remove", "fs.restore",
            "fs.copy", "fs.upload.begin", "fs.upload.chunk", "fs.upload.end", "fs.upload.abort", "fs.graph", "fs.mentions", "fs.symbols",
            "drafts.put", "drafts.get", "drafts.list", "drafts.drop", "job.submit", "job.get", "world.get",
        ] {
            assert!(names.contains(&name), "{name} is not registered");
        }
    }

    #[test]
    fn small_helpers() {
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert!(is_sha(&sha256_hex(b"a")));
        assert!(!is_sha("ABC"));
        assert_eq!(utf16_len("a😀"), 3);
        assert!(is_tmp_name(&tmp_name("a.txt")));
        assert!(!is_tmp_name("a.tmp"));
        assert!(tmp_name(&"é".repeat(200)).len() < 255);
        assert_eq!(base_of("a/b/c.txt"), "c.txt");
        assert_eq!(base_of("c.txt"), "c.txt");
    }
}
