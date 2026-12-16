//! Snapshots for Undo: Enigma notes how a repo is before an action of the
//! Simple mode, so Undo can bring it back. A snapshot is:
//!
//! - the refs (branches, tags, remote branches), HEAD, the shelf (stashes),
//!   the remotes and the name and email of the repo config;
//! - the index, and the working tree with its new files, as two commits that
//!   git makes with temporary index files. Refs under `refs/moss/undo/<id>/`
//!   keep them and each commit of the refs, so git never removes them, also
//!   after a gc.
//!
//! Secret files never go into a snapshot, and a restore never touches them.
//! Ignored files stay out too. A snapshot needs the whole git repo (not a part
//! of it). Each git command runs in the safe mode: no hook, no filter.
//! The record of a snapshot is in the sealed store.

use super::history::new_id;
use crate::rules::secret_reason;
use crate::runner::{RunOpts, split_z};
use crate::{Git, av, trash};
use enigma_core::time::now_iso;
use enigma_core::{EngineError, Repo, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};

const NS: &str = "git.undo";
/// New files larger than this, together, stay out of a snapshot.
const MAX_NEW_BYTES: u64 = 256 * 1024 * 1024;
const MAX_NEW_FILES: usize = 20_000;
/// The identity of the snapshot commits. They stay in this repo and are never shared.
const UNDO_ENV: [(&str, &str); 4] = [
    ("GIT_AUTHOR_NAME", "Moss Undo"),
    ("GIT_AUTHOR_EMAIL", "undo@moss.invalid"),
    ("GIT_COMMITTER_NAME", "Moss Undo"),
    ("GIT_COMMITTER_EMAIL", "undo@moss.invalid"),
];
const REF_SPACES: [&str; 3] = ["refs/heads", "refs/tags", "refs/remotes"];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Head {
    Branch { r#ref: String },
    Detached { oid: String },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Stash {
    pub oid: String,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snapshot {
    pub id: String,
    pub repo_id: String,
    pub at: String,
    pub title: String,
    pub head: Head,
    pub refs: BTreeMap<String, String>,
    /// The commit of the working tree. Its parent is the commit of the index, when there is one.
    pub work: String,
    pub index: bool,
    pub stashes: Vec<Stash>,
    pub remotes: Vec<(String, String)>,
    pub user_name: Option<String>,
    pub user_email: Option<String>,
    pub operation: Option<String>,
    /// Things that the snapshot does not have, in plain words.
    pub missing: Vec<String>,
}

fn valid_snapshot_id(id: &str) -> bool {
    id.len() >= 5 && id.len() <= 41 && id.starts_with('u') && id.bytes().skip(1).all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

fn is_oid(s: &str) -> bool {
    (40..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

/// The operation that waits in the git folder, when there is one.
fn operation_of(git_dir: &Path) -> Option<&'static str> {
    if git_dir.join("MERGE_HEAD").exists() {
        Some("merge")
    } else if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        Some("rebase")
    } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry-pick")
    } else if git_dir.join("REVERT_HEAD").exists() {
        Some("revert")
    } else if git_dir.join("BISECT_LOG").exists() {
        Some("bisect")
    } else {
        None
    }
}

impl Git {
    /// One git command for a snapshot. With `ok`, a failure gives an empty text.
    async fn sg(&self, root: &Path, args: Vec<String>, input: Option<Vec<u8>>, env: &[(String, String)], ok: bool) -> Result<String> {
        let mut e: Vec<(String, String)> = UNDO_ENV.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        e.extend(env.iter().cloned());
        let mut opts = RunOpts::default().timeout_secs(120).max(64 * 1024 * 1024).envs(e);
        opts.input = input;
        let r = self.run(root, &args, opts).await?;
        if !r.ok() && !ok {
            return Err(EngineError::unavailable(format!("git {} failed for the snapshot: {}", args.first().map_or("", String::as_str), r.why(300))));
        }
        Ok(if r.ok() { r.out() } else { String::new() })
    }

    async fn ref_map(&self, root: &Path) -> Result<BTreeMap<String, String>> {
        let mut args = av!["for-each-ref", "--format=%(objectname) %(refname)"];
        args.extend(REF_SPACES.iter().map(|s| (*s).to_owned()));
        let text = self.sg(root, args, None, &[], false).await?;
        let mut refs = BTreeMap::new();
        for line in text.split('\n') {
            if let Some((oid, name)) = line.split_once(' ') {
                // A symbolic ref (origin/HEAD) follows its branch.
                if is_oid(oid) && !name.ends_with("/HEAD") && !name.contains(' ') {
                    refs.insert(name.to_owned(), oid.to_owned());
                }
            }
        }
        Ok(refs)
    }

    /// Take a snapshot of a repo.
    pub(crate) async fn take_snapshot(&self, repo: &Repo, title: &str) -> Result<Snapshot> {
        let root = &repo.root;
        let layout = self.require_whole_repo(root, "Undo").await?;
        let id = new_id("u");
        let mut missing: Vec<String> = Vec::new();

        let symbolic = self.sg(root, av!["symbolic-ref", "-q", "HEAD"], None, &[], true).await?.trim().to_owned();
        let head_oid = self.sg(root, av!["rev-parse", "--verify", "-q", "HEAD^{commit}"], None, &[], true).await?.trim().to_owned();
        let head = if symbolic.is_empty() { Head::Detached { oid: head_oid.clone() } } else { Head::Branch { r#ref: symbolic } };
        let refs = self.ref_map(root).await?;

        let mut stashes = Vec::new();
        for line in self.sg(root, av!["stash", "list", "--format=%H%x00%gs"], None, &[], true).await?.split('\n') {
            let mut it = line.split('\0');
            let (oid, message) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
            if is_oid(oid) {
                stashes.push(Stash { oid: oid.to_owned(), message: message.to_owned() });
            }
        }
        let remotes = super::facts::remotes(self, root).await?;
        let user_name = Some(self.sg(root, av!["config", "--local", "--get", "user.name"], None, &[], true).await?.trim().to_owned()).filter(|s| !s.is_empty());
        let user_email = Some(self.sg(root, av!["config", "--local", "--get", "user.email"], None, &[], true).await?.trim().to_owned()).filter(|s| !s.is_empty());

        // The index: a tree of the staged state. An index with conflicts has none.
        let index_tree = self.sg(root, av!["write-tree"], None, &[], true).await?.trim().to_owned();
        if index_tree.is_empty() {
            missing.push("the staged state (the index has conflicts)".to_owned());
        }

        // The working tree: a copy of the index, with the changed and the new files that are not secret.
        let temp = self.tmp_dir()?.join(format!("git-index-{id}"));
        let real_index = PathBuf::from(&layout.git_dir).join("index");
        let work_tree = async {
            if real_index.exists() {
                std::fs::copy(&real_index, &temp)?;
            }
            let env = vec![("GIT_INDEX_FILE".to_owned(), temp.to_string_lossy().into_owned())];
            let changed = split_z(self.sg(root, av!["ls-files", "-z", "--modified", "--deleted"], None, &env, true).await?.as_bytes());
            let fresh = split_z(self.sg(root, av!["ls-files", "-z", "--others", "--exclude-standard"], None, &env, true).await?.as_bytes());
            let mut bytes = 0u64;
            let mut fresh_kept: Vec<String> = Vec::new();
            for p in fresh {
                // A folder here is a git repo of its own (git lists it with a final "/"): it stays out.
                if secret_reason(&p).is_some() || p.ends_with('/') {
                    continue;
                }
                let Ok(meta) = std::fs::symlink_metadata(root.join(&p)) else { continue };
                if meta.is_dir() {
                    continue;
                }
                bytes += meta.len();
                fresh_kept.push(p);
            }
            let too_many = fresh_kept.len() > MAX_NEW_FILES || bytes > MAX_NEW_BYTES;
            if too_many {
                missing.push("the new files (they are too large together)".to_owned());
            }
            let mut paths: Vec<String> = Vec::new();
            for p in changed.into_iter().filter(|p| secret_reason(p).is_none()).chain(if too_many { Vec::new() } else { fresh_kept }) {
                if !paths.contains(&p) {
                    paths.push(p);
                }
            }
            if !paths.is_empty() {
                let input: Vec<u8> = paths.iter().flat_map(|p| p.bytes().chain(std::iter::once(0))).collect();
                self.sg(root, av!["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], Some(input), &env, false).await?;
            }
            let tree = self.sg(root, av!["write-tree"], None, &env, false).await?;
            Ok::<String, EngineError>(tree.trim().to_owned())
        }
        .await;
        let _ = std::fs::remove_file(&temp);
        let work_tree = work_tree?;

        let message: String = format!("Moss undo {id}: {title}").chars().take(200).collect();
        let mut index_commit = String::new();
        if !index_tree.is_empty() {
            let mut args = av!["commit-tree"];
            if !head_oid.is_empty() {
                args.extend(av!["-p", &head_oid]);
            }
            args.extend(av!["-m", &message, &index_tree]);
            index_commit = self.sg(root, args, None, &[], false).await?.trim().to_owned();
        }
        let parent = if index_commit.is_empty() { head_oid.clone() } else { index_commit.clone() };
        let mut args = av!["commit-tree"];
        if !parent.is_empty() {
            args.extend(av!["-p", &parent]);
        }
        args.extend(av!["-m", &message, &work_tree]);
        let work = self.sg(root, args, None, &[], false).await?.trim().to_owned();
        // Pin the snapshot commit and each commit of the refs: a gc then removes none of them.
        let mut pins: Vec<String> = Vec::new();
        for oid in refs.values().cloned().chain(std::iter::once(head_oid.clone())).chain(stashes.iter().map(|s| s.oid.clone())) {
            if is_oid(&oid) && !pins.contains(&oid) {
                pins.push(oid);
            }
        }
        let mut tx = vec![format!("create refs/moss/undo/{id}/work {work}")];
        tx.extend(pins.iter().enumerate().map(|(i, oid)| format!("create refs/moss/undo/{id}/k{i} {oid}")));
        self.sg(root, av!["update-ref", "--stdin"], Some(format!("{}\n", tx.join("\n")).into_bytes()), &[], false).await?;

        let snap = Snapshot {
            id: id.clone(),
            repo_id: repo.id.clone(),
            at: now_iso(),
            title: title.to_owned(),
            head,
            refs,
            work,
            index: !index_commit.is_empty(),
            stashes,
            remotes,
            user_name,
            user_email,
            operation: operation_of(Path::new(&layout.git_dir)).map(str::to_owned),
            missing,
        };
        let bytes = serde_json::to_vec(&snap).map_err(|e| EngineError::internal(e.to_string()))?;
        self.core.sealed.put(NS, &format!("{}/{id}", repo.id), &bytes)?;
        Ok(snap)
    }

    pub(crate) fn read_snapshot(&self, repo_id: &str, id: &str) -> Result<Snapshot> {
        if !valid_snapshot_id(id) {
            return Err(EngineError::invalid("This snapshot id is not valid."));
        }
        self.core
            .sealed
            .get(NS, &format!("{repo_id}/{id}"))?
            .and_then(|b| serde_json::from_slice(&b).ok())
            .ok_or_else(|| EngineError::not_found("Moss has no snapshot for this action now."))
    }

    /// Remove a snapshot: its refs and its record.
    pub(crate) async fn drop_snapshot(&self, repo: &Repo, id: &str) {
        if !valid_snapshot_id(id) {
            return;
        }
        let prefix = format!("refs/moss/undo/{id}/");
        let listed = self.sg(&repo.root, av!["for-each-ref", "--format=%(refname)", &prefix], None, &[], true).await.unwrap_or_default();
        let refs: Vec<&str> = listed.split('\n').filter(|r| r.starts_with(&prefix)).collect();
        if !refs.is_empty() {
            let tx: String = refs.iter().map(|r| format!("delete {r}\n")).collect();
            let _ = self.sg(&repo.root, av!["update-ref", "--stdin"], Some(tx.into_bytes()), &[], true).await;
        }
        let _ = self.core.sealed.remove(NS, &format!("{}/{id}", repo.id));
    }

    /// Bring a repo back to a snapshot. Run it in the queue of the repo. It
    /// changes no secret file and no ignored file; a file that the snapshot
    /// does not have goes to the trash.
    pub(crate) async fn restore_snapshot(&self, repo: &Repo, snap: &Snapshot) -> Result<(usize, usize)> {
        let root = &repo.root;
        let layout = self.require_whole_repo(root, "Undo").await?;
        let work = snap.work.clone();
        if !is_oid(&work) {
            return Err(EngineError::invalid("The snapshot is not valid."));
        }

        // 0. Each object of the snapshot must be there. Else nothing changes.
        let mut objects: Vec<String> = vec![work.clone()];
        objects.extend(snap.refs.values().cloned());
        if let Head::Detached { oid } = &snap.head
            && !oid.is_empty()
        {
            objects.push(oid.clone());
        }
        objects.extend(snap.stashes.iter().map(|s| s.oid.clone()));
        let unique: Vec<String> = objects.into_iter().collect::<HashSet<_>>().into_iter().collect();
        let check = self.sg(root, av!["cat-file", "--batch-check"], Some(format!("{}\n", unique.join("\n")).into_bytes()), &[], true).await?;
        if check.contains(" missing") {
            return Err(EngineError::not_found(
                "Git removed some saves of this snapshot (for example with a gc), so Undo cannot bring them back. Nothing changed.",
            ));
        }

        // 1. A merge, a move, a copy or a search that waits now stops, with no change to the files.
        let now = operation_of(Path::new(&layout.git_dir));
        if let Some(op) = now.filter(|op| Some(*op) != snap.operation.as_deref()) {
            let quit = match op {
                "merge" => av!["merge", "--quit"],
                "rebase" => av!["rebase", "--quit"],
                "cherry-pick" => av!["cherry-pick", "--quit"],
                "revert" => av!["revert", "--quit"],
                _ => av!["bisect", "reset", "--no-checkout"],
            };
            self.sg(root, quit, None, &[], true).await?;
        }

        // 2. The refs, in one transaction.
        let refs_now = self.ref_map(root).await?;
        let mut tx: Vec<String> = Vec::new();
        for (name, oid) in &snap.refs {
            if refs_now.get(name) != Some(oid) {
                tx.push(format!("update {name} {oid}"));
            }
        }
        for name in refs_now.keys() {
            if !snap.refs.contains_key(name) {
                tx.push(format!("delete {name}"));
            }
        }
        if !tx.is_empty() {
            self.sg(root, av!["update-ref", "--stdin"], Some(format!("{}\n", tx.join("\n")).into_bytes()), &[], false).await?;
        }

        // 3. HEAD.
        match &snap.head {
            Head::Branch { r#ref } => {
                self.sg(root, av!["symbolic-ref", "HEAD", r#ref], None, &[], false).await?;
            }
            Head::Detached { oid } if !oid.is_empty() => {
                self.sg(root, av!["update-ref", "--no-deref", "HEAD", oid], None, &[], false).await?;
            }
            Head::Detached { .. } => {}
        }

        // 4. The remotes and the name and email of the repo config.
        let now_remotes: HashMap<String, String> = super::facts::remotes(self, root).await?.into_iter().collect();
        for name in now_remotes.keys() {
            if !snap.remotes.iter().any(|r| &r.0 == name) {
                self.sg(root, av!["remote", "remove", "--end-of-options", name], None, &[], true).await?;
            }
        }
        for (name, url) in &snap.remotes {
            match now_remotes.get(name) {
                None => {
                    self.sg(root, av!["remote", "add", "--end-of-options", name, url], None, &[], true).await?;
                }
                Some(u) if u != url => {
                    self.sg(root, av!["remote", "set-url", "--end-of-options", name, url], None, &[], true).await?;
                }
                _ => {}
            }
        }
        for (key, value) in [("name", &snap.user_name), ("email", &snap.user_email)] {
            let k = format!("user.{key}");
            match value {
                None => {
                    self.sg(root, av!["config", "--local", "--unset-all", &k], None, &[], true).await?;
                }
                Some(v) => {
                    self.sg(root, av!["config", "--local", &k, v], None, &[], true).await?;
                }
            }
        }

        // 5. The working tree: write the files that differ from the snapshot, with a temporary index.
        let temp = self.tmp_dir()?.join(format!("git-restore-{}-{}", snap.id, new_id("t")));
        let env = vec![("GIT_INDEX_FILE".to_owned(), temp.to_string_lossy().into_owned())];
        let tree = format!("{work}^{{tree}}");
        let done = async {
            self.sg(root, av!["read-tree", &tree], None, &env, false).await?;
            // A new index has no file times: compare the contents once, so only the files that differ come back.
            self.sg(root, av!["update-index", "-q", "--refresh"], None, &env, true).await?;
            let mut in_snap: HashMap<String, String> = HashMap::new();
            let listing = self.sg(root, av!["ls-tree", "-r", "-z", "--full-tree", &tree], None, &[], false).await?;
            let entry = Regex::new(r"(?s)^(\d+) \w+ [0-9a-f]+\t(.+)$").expect("a fixed pattern");
            for e in split_z(listing.as_bytes()) {
                if let Some(c) = entry.captures(&e) {
                    in_snap.insert(c[2].to_owned(), c[1].to_owned());
                }
            }
            let differ: Vec<String> = split_z(self.sg(root, av!["diff-files", "--name-only", "-z"], None, &env, true).await?.as_bytes())
                .into_iter()
                .filter(|p| secret_reason(p).is_none() && in_snap.get(p).map(String::as_str) != Some("120000") && in_snap.get(p).map(String::as_str) != Some("160000"))
                .collect();
            let mut written = 0;
            if !differ.is_empty() {
                let input: Vec<u8> = differ.iter().flat_map(|p| p.bytes().chain(std::iter::once(0))).collect();
                self.sg(root, av!["checkout-index", "-f", "-z", "--stdin"], Some(input), &env, true).await?;
                written = differ.len();
            }
            // Files that are here now and not in the snapshot go to the trash.
            let tracked = split_z(self.sg(root, av!["ls-files", "-z"], None, &[], true).await?.as_bytes());
            let fresh = split_z(self.sg(root, av!["ls-files", "-z", "--others", "--exclude-standard"], None, &[], true).await?.as_bytes());
            let mut removed = 0;
            let stamp = trash::stamp();
            let mut seen = HashSet::new();
            for p in tracked.into_iter().chain(fresh) {
                if !seen.insert(p.clone()) || in_snap.contains_key(&p) || secret_reason(&p).is_some() || p.ends_with('/') {
                    continue;
                }
                let (core, id, rootp, pp, st) = (self.core.clone(), repo.id.clone(), root.clone(), p, stamp.clone());
                let did = tokio::task::spawn_blocking(move || trash::remove(&core, &id, &rootp, &pp, &st))
                    .await
                    .map_err(|_| EngineError::internal("The removal of a file stopped."))??;
                if did {
                    removed += 1;
                }
            }
            Ok::<(usize, usize), EngineError>((removed, written))
        }
        .await;
        let _ = std::fs::remove_file(&temp);
        let (removed, written) = done?;

        // 6. The index: the staged state of the snapshot.
        let index_tree = if snap.index { format!("{work}^^{{tree}}") } else { format!("{work}^{{tree}}") };
        self.sg(root, av!["read-tree", &index_tree], None, &[], false).await?;
        self.sg(root, av!["update-index", "-q", "--refresh"], None, &[], true).await?;

        // 7. The shelf: entries that came go away; entries that went come back.
        let shelf_now: Vec<String> = self.sg(root, av!["stash", "list", "--format=%H"], None, &[], true).await?.split('\n').filter(|l| is_oid(l)).map(str::to_owned).collect();
        let keep: HashSet<&str> = snap.stashes.iter().map(|s| s.oid.as_str()).collect();
        for (i, oid) in shelf_now.iter().enumerate().rev() {
            if !keep.contains(oid.as_str()) {
                self.sg(root, av!["stash", "drop", "-q", &format!("stash@{{{i}}}")], None, &[], true).await?;
            }
        }
        let present: HashSet<&str> = shelf_now.iter().map(String::as_str).collect();
        for s in snap.stashes.iter().rev() {
            if !present.contains(s.oid.as_str()) {
                let msg = if s.message.is_empty() { "Moss" } else { s.message.as_str() };
                self.sg(root, av!["stash", "store", "-m", msg, &s.oid], None, &[], true).await?;
            }
        }
        self.forget(root);
        Ok((removed, written))
    }
}
