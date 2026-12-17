//! The disk of a project: Moss hears the changes that other programs make
//! (a terminal, a build, a git command) and tells the screens.
//!
//! - A watcher (the `notify` crate) starts on the first use of a project and
//!   stops when the project leaves the list. If it cannot start (the system
//!   limits its watches), the calls still work, and a later call tries again.
//! - The events are debounced: a burst of changes gives one `fs.changed` for
//!   each kind (`create`, `write`, `remove`, `rename`), with at most 200 paths
//!   in an event. A change in the tool folders (`node_modules`, `target`...) is
//!   not told.
//! - A change in `.git` (HEAD, the index, the refs, a merge or rebase in
//!   progress) gives `git.changed` instead, because the git screens read
//!   again on it. No other file of the git folder is told.

use crate::guard::is_git_name;
use crate::{Fs, MAX_EVENT_PATHS, is_tmp_name, walk};
use enigma_core::{Core, Repo};
use notify::event::{ModifyKind, RenameMode};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde_json::json;
use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

/// A burst of changes ends after this quiet time...
const QUIET: Duration = Duration::from_millis(150);
/// ...or when its first change is this old.
const MAX_WAIT: Duration = Duration::from_millis(1000);
/// The most paths for each kind in one flush. More is told as "something changed".
const MAX_PATHS: usize = 1000;
const QUEUE: usize = 16_384;
/// A watcher that did not start gets a new try after this time.
const RETRY: Duration = Duration::from_secs(30);

enum Slot {
    Starting,
    Failed(Instant),
    Running(#[allow(dead_code)] RecommendedWatcher),
}

#[derive(Default)]
pub(crate) struct Watchers {
    map: Mutex<HashMap<String, Slot>>,
}

impl Watchers {
    /// Start the watcher of a project, when it has none.
    pub async fn ensure(&self, core: &Arc<Core>, fs: &Arc<Fs>, repo: &Repo) {
        {
            let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
            match map.get(&repo.id) {
                Some(Slot::Running(_) | Slot::Starting) => return,
                Some(Slot::Failed(at)) if at.elapsed() < RETRY => return,
                _ => {}
            }
            map.insert(repo.id.clone(), Slot::Starting);
        }
        let (weak, fs_weak) = (Arc::downgrade(core), Arc::downgrade(fs));
        let (id, root) = (repo.id.clone(), repo.root.clone());
        let started = tokio::task::spawn_blocking(move || start(weak, fs_weak, id.clone(), root)).await;
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        // The project may have left the list while the watcher started.
        if !matches!(map.get(&repo.id), Some(Slot::Starting)) {
            return;
        }
        match started {
            Ok(Ok(watcher)) => {
                map.insert(repo.id.clone(), Slot::Running(watcher));
            }
            other => {
                tracing::debug!(repo = %repo.id, "the disk of the project is not watched: {:?}", other.map(|r| r.err()));
                map.insert(repo.id.clone(), Slot::Failed(Instant::now()));
            }
        }
    }

    /// Stop the watcher of a project.
    pub fn stop(&self, repo_id: &str) {
        self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(repo_id);
    }
}

/// What one event says about one path.
#[derive(Clone, Copy, PartialEq)]
enum Flag {
    Create,
    Remove,
    Write,
    RenameFrom,
    RenameTo,
    RenameAny,
}

enum Msg {
    Path(String, Flag),
    /// The git folder changed in a file that git screens care about.
    Git,
    /// The watcher lost events: any file may have changed.
    Lost,
}

fn start(core: Weak<Core>, fs: Weak<Fs>, repo_id: String, root: PathBuf) -> Result<RecommendedWatcher, notify::Error> {
    let (tx, rx) = sync_channel::<Msg>(QUEUE);
    let sender = tx;
    let seen_root = root.clone();
    let mut watcher = notify::recommended_watcher(move |res: notify::Result<notify::Event>| match res {
        Ok(event) => classify(&seen_root, event, &sender),
        Err(_) => {
            let _ = sender.try_send(Msg::Lost);
        }
    })?;
    watcher.watch(&root, RecursiveMode::Recursive)?;
    std::thread::Builder::new()
        .name("enigma-fs-watch".into())
        .spawn(move || pump(core, fs, repo_id, root, rx))
        .map_err(|e| notify::Error::generic(&e.to_string()))?;
    Ok(watcher)
}

/// True for a file of the git folder that changes what the git screens show.
fn git_state(rest: &str) -> bool {
    if rest.ends_with(".lock") {
        return false;
    }
    matches!(
        rest,
        "HEAD" | "index" | "packed-refs" | "MERGE_HEAD" | "CHERRY_PICK_HEAD" | "REVERT_HEAD" | "REBASE_HEAD"
    ) || rest.starts_with("refs/")
        || rest.starts_with("rebase-merge/")
        || rest.starts_with("rebase-apply/")
}

/// The path in the project that an event tells about, or None for a path that is not told.
pub(crate) fn told(root: &Path, abs: &Path) -> Option<Told> {
    let rel = enigma_core::paths::rel_of(root, abs)?;
    if rel.is_empty() {
        return None;
    }
    let mut parts = rel.split('/');
    let first = parts.next()?;
    if is_git_name(first) {
        let rest = &rel[first.len()..].trim_start_matches('/');
        return git_state(rest).then_some(Told::Git);
    }
    let all: Vec<&str> = rel.split('/').collect();
    let last = all.len() - 1;
    for (i, part) in all.iter().enumerate() {
        if is_git_name(part) || walk::SKIP_DIRS.contains(part) {
            return None;
        }
        if i == last && (*part == ".DS_Store" || is_tmp_name(part)) {
            return None;
        }
    }
    Some(Told::Path(rel))
}

pub(crate) enum Told {
    Path(String),
    Git,
}

fn classify(root: &Path, event: notify::Event, tx: &SyncSender<Msg>) {
    let flags: Vec<(usize, Flag)> = match event.kind {
        EventKind::Create(_) => (0..event.paths.len()).map(|i| (i, Flag::Create)).collect(),
        EventKind::Remove(_) => (0..event.paths.len()).map(|i| (i, Flag::Remove)).collect(),
        EventKind::Modify(ModifyKind::Name(mode)) => match mode {
            RenameMode::From => vec![(0, Flag::RenameFrom)],
            RenameMode::To => vec![(0, Flag::RenameTo)],
            RenameMode::Both => vec![(0, Flag::RenameFrom), (1, Flag::RenameTo)],
            _ => (0..event.paths.len()).map(|i| (i, Flag::RenameAny)).collect(),
        },
        EventKind::Modify(_) | EventKind::Any => (0..event.paths.len()).map(|i| (i, Flag::Write)).collect(),
        EventKind::Access(_) | EventKind::Other => return,
    };
    for (i, flag) in flags {
        let Some(path) = event.paths.get(i) else { continue };
        let msg = match told(root, path) {
            Some(Told::Path(rel)) => Msg::Path(rel, flag),
            Some(Told::Git) => Msg::Git,
            None => continue,
        };
        if tx.try_send(msg).is_err() {
            // The queue is full: the pump says "something changed" instead.
            let _ = tx.try_send(Msg::Lost);
        }
    }
}

#[derive(Default)]
struct Pending {
    paths: HashMap<String, Vec<Flag>>,
    git: bool,
    lost: bool,
}

impl Pending {
    fn is_empty(&self) -> bool {
        self.paths.is_empty() && !self.git && !self.lost
    }

    fn add(&mut self, msg: Msg) {
        match msg {
            Msg::Path(rel, flag) => {
                if self.paths.len() >= MAX_PATHS * 4 && !self.paths.contains_key(&rel) {
                    self.lost = true;
                } else {
                    let flags = self.paths.entry(rel).or_default();
                    if !flags.contains(&flag) {
                        flags.push(flag);
                    }
                }
            }
            Msg::Git => self.git = true,
            Msg::Lost => self.lost = true,
        }
    }
}

/// Collect the events of a project, and tell the screens after each quiet time.
fn pump(core: Weak<Core>, fs: Weak<Fs>, repo_id: String, root: PathBuf, rx: std::sync::mpsc::Receiver<Msg>) {
    let mut pending = Pending::default();
    let mut first: Option<Instant> = None;
    let mut last = Instant::now();
    loop {
        let wait = match first {
            None => Duration::from_secs(3600),
            Some(f) => QUIET.saturating_sub(last.elapsed()).min(MAX_WAIT.saturating_sub(f.elapsed())),
        };
        match rx.recv_timeout(wait) {
            Ok(msg) => {
                pending.add(msg);
                last = Instant::now();
                first.get_or_insert(last);
                if first.is_some_and(|f| f.elapsed() < MAX_WAIT) {
                    continue;
                }
            }
            Err(RecvTimeoutError::Timeout) => {}
            Err(RecvTimeoutError::Disconnected) => return,
        }
        if pending.is_empty() {
            first = None;
            continue;
        }
        let (Some(core), Some(fs)) = (core.upgrade(), fs.upgrade()) else { return };
        flush(&core, &fs, &repo_id, &root, std::mem::take(&mut pending));
        first = None;
    }
}

/// Tell the screens what changed.
fn flush(core: &Core, fs: &Fs, repo_id: &str, root: &Path, pending: Pending) {
    let mut kinds: BTreeMap<&'static str, Vec<String>> = BTreeMap::new();
    for (rel, flags) in pending.paths {
        let exists = std::fs::symlink_metadata(root.join(&rel)).is_ok();
        let renamed = flags.iter().any(|f| matches!(f, Flag::RenameFrom | Flag::RenameTo | Flag::RenameAny));
        let kind = if flags.contains(&Flag::RenameFrom) && !exists {
            "rename"
        } else if !exists {
            "remove"
        } else if renamed {
            "rename"
        } else if flags.contains(&Flag::Create) {
            "create"
        } else {
            "write"
        };
        kinds.entry(kind).or_default().push(rel);
    }
    for (kind, mut paths) in kinds {
        paths.sort();
        let more = paths.len() > MAX_PATHS;
        paths.truncate(MAX_PATHS);
        for chunk in paths.chunks(MAX_EVENT_PATHS) {
            fs.changed(core, repo_id, chunk, kind);
        }
        if more {
            fs.changed(core, repo_id, &[], kind);
        }
    }
    if pending.lost {
        // Any file may have changed: an event with no paths, as a terminal gives.
        fs.changed(core, repo_id, &[], "create");
    }
    if pending.git {
        core.bus.publish("git.changed", json!({ "repoId": repo_id, "op": "disk" }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::Kit;
    use serde_json::{Value, json};
    use std::collections::BTreeSet;

    #[test]
    fn which_paths_are_told() {
        let root = Path::new("/p");
        let path = |rel: &str| match told(root, &root.join(rel)) {
            Some(Told::Path(p)) => Some(p),
            _ => None,
        };
        assert_eq!(path("src/a.ts").as_deref(), Some("src/a.ts"));
        assert_eq!(path(".env").as_deref(), Some(".env"));
        assert_eq!(path(".github/ci.yml").as_deref(), Some(".github/ci.yml"));
        assert_eq!(path("node_modules/x/y.js"), None);
        assert_eq!(path("a/target/debug/b"), None);
        assert_eq!(path(".DS_Store"), None);
        assert_eq!(path("a/.b.txt.moss-0123456789ab.tmp"), None);
        assert_eq!(path("sub/.git/HEAD"), None);
        assert!(told(root, root).is_none());
        let git = |rel: &str| matches!(told(root, &root.join(rel)), Some(Told::Git));
        assert!(git(".git/HEAD"));
        assert!(git(".git/index"));
        assert!(git(".git/refs/heads/main"));
        assert!(git(".GIT/MERGE_HEAD"));
        assert!(git(".git/rebase-merge/done"));
        assert!(!git(".git/index.lock"));
        assert!(!git(".git/objects/ab/cdef"));
        assert!(!git(".git/COMMIT_EDITMSG"));
        assert!(!git(".git"));
    }

    fn paths_of(e: &Value) -> Vec<String> {
        e["paths"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().to_owned()).collect()
    }

    /// Wait until the events cover all of `want`.
    async fn collect(kit: &Kit, kind: &str, want: &BTreeSet<String>) -> (BTreeSet<String>, usize, usize) {
        let mut got = BTreeSet::new();
        let (mut events, mut biggest) = (0, 0);
        let end = tokio::time::Instant::now() + Duration::from_secs(15);
        while !want.is_subset(&got) && tokio::time::Instant::now() < end {
            if let Some(e) = kit.wait_for("fs.changed", |d| d["kind"] == kind).await {
                let p = paths_of(&e.data);
                events += 1;
                biggest = biggest.max(p.len());
                got.extend(p);
            } else {
                break;
            }
        }
        (got, events, biggest)
    }

    #[tokio::test]
    async fn the_watcher_tells_changes_of_other_programs() {
        let kit = Kit::new().await;
        std::fs::create_dir(kit.path(".git")).unwrap();
        kit.put("old.txt", b"old");
        // The first call starts the watcher.
        kit.call("fs.list", json!({ "repoId": kit.id() })).await.unwrap();
        tokio::time::sleep(Duration::from_millis(600)).await;
        kit.drain().await;

        kit.put("node_modules/p/x.js", b"x");
        kit.put("new.txt", b"new");
        let e = kit.wait_for("fs.changed", |d| d["paths"].as_array().is_some_and(|p| p.iter().any(|p| p == "new.txt"))).await;
        let e = e.expect("an event for new.txt");
        assert_eq!(e.data["repoId"], kit.id());
        assert_eq!(e.data["kind"], "create");

        std::fs::remove_file(kit.path("old.txt")).unwrap();
        let e = kit.wait_for("fs.changed", |d| d["paths"].as_array().is_some_and(|p| p.iter().any(|p| p == "old.txt"))).await;
        assert_eq!(e.expect("an event for old.txt").data["kind"], "remove");

        // The git folder gives git.changed, and no fs.changed.
        kit.drain().await;
        std::fs::write(kit.path(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(kit.path(".git/COMMIT_EDITMSG"), "m").unwrap();
        let g = kit.wait_for("git.changed", |d| d["repoId"] == kit.id()).await;
        assert!(g.is_some());
        tokio::time::sleep(Duration::from_millis(400)).await;
        let rest = kit.drain().await;
        assert!(rest.iter().all(|e| e.event != "fs.changed" || !paths_of(&e.data).iter().any(|p| p.starts_with(".git") || p.starts_with("node_modules"))));
    }

    #[tokio::test]
    async fn a_burst_is_batched_in_events_of_200_paths() {
        let kit = Kit::new().await;
        kit.call("fs.list", json!({ "repoId": kit.id() })).await.unwrap();
        tokio::time::sleep(Duration::from_millis(600)).await;
        kit.drain().await;
        std::fs::create_dir(kit.path("burst")).unwrap();
        let mut want = BTreeSet::new();
        for i in 0..450 {
            std::fs::write(kit.path(&format!("burst/f{i:03}.txt")), b"x").unwrap();
            want.insert(format!("burst/f{i:03}.txt"));
        }
        let (got, events, biggest) = collect(&kit, "create", &want).await;
        assert!(want.is_subset(&got), "got {} of 450 paths in {events} events", got.len());
        assert!(biggest <= 200, "an event had {biggest} paths");
        assert!(events < 450, "the burst was not batched: {events} events");
    }

    #[tokio::test]
    async fn the_watcher_stops_when_the_project_leaves() {
        let kit = Kit::new().await;
        kit.call("fs.list", json!({ "repoId": kit.id() })).await.unwrap();
        tokio::time::sleep(Duration::from_millis(300)).await;
        kit.drain().await;
        kit.core.repo_closed(kit.id(), None);
        tokio::time::sleep(Duration::from_millis(300)).await;
        kit.put("late.txt", b"x");
        assert!(kit.wait_for("fs.changed", |d| d["paths"].as_array().is_some_and(|p| p.iter().any(|p| p == "late.txt"))).await.is_none());
    }
}
