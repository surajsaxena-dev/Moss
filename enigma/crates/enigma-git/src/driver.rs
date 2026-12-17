//! The git driver: what Enigma knows how to do with the git data of a repo.
//! It reads the status, the diffs, the branches and the history, and it
//! stages, commits and switches. Each step is a fixed list of arguments for
//! the runner (runner.rs).

use crate::Git;
use crate::rules::{is_branch_name, secret_reason};
use crate::runner::{GitRun, Mode, RunOpts, split_z};
use crate::av;
use enigma_core::{EngineError, Result};
use serde::Serialize;
use serde_json::json;
use std::path::{Path, PathBuf};

/// Where the folder of a repo is in its git repo.
#[derive(Clone, Debug)]
pub struct Layout {
    /// The top folder of the git repo.
    pub toplevel: String,
    /// The path of the folder in the git repo, with a final "/", or "".
    pub prefix: String,
    pub git_dir: String,
}

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
pub struct Identity {
    pub name: String,
    pub email: String,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Changed,
    Renamed,
    Conflict,
    Untracked,
}

#[derive(Clone, Debug, Serialize)]
pub struct StatusEntry {
    /// The path, relative to the folder of the repo.
    pub path: String,
    /// The old path of a rename, when it is in the folder.
    pub orig: Option<String>,
    /// The state in the index (staged): ".", "M", "A", "D", "R", "C", "T" or "U".
    pub index: String,
    /// The state in the working tree: ".", "M", "D", "T" or "U".
    pub work: String,
    pub kind: Kind,
    /// The lines added and removed against the last commit; null for a file that is not text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added: Option<Option<u64>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub deleted: Option<Option<u64>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct GitStatus {
    pub branch: Option<String>,
    pub head: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    pub entries: Vec<StatusEntry>,
    /// Always 0: Moss shows secret files like any editor. The commit guard still stops them.
    pub hidden: u64,
    pub truncated: bool,
    /// A merge, a rebase, a cherry-pick or a revert that is not finished.
    pub operation: Option<&'static str>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Branch {
    pub name: String,
    pub hash: String,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub behind: u64,
    /// The upstream branch is gone.
    pub gone: bool,
    pub date: String,
    pub subject: String,
    pub current: bool,
}

#[derive(Clone, Debug, Serialize)]
pub struct Branches {
    pub current: Option<String>,
    pub head: Option<String>,
    pub local: Vec<Branch>,
    pub remote: Vec<Branch>,
}

#[derive(Clone, Debug, Serialize)]
pub struct GraphCommit {
    pub hash: String,
    pub parents: Vec<String>,
    pub author: String,
    pub date: String,
    pub subject: String,
    pub refs: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct MergeCommit {
    pub hash: String,
    pub author: String,
    pub subject: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct MergeFile {
    pub path: String,
    pub status: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergePreview {
    pub from: String,
    pub into: String,
    /// "up-to-date", "fast-forward", "merge" or "conflict".
    pub kind: &'static str,
    pub commits: u64,
    pub recent: Vec<MergeCommit>,
    pub files: Vec<MergeFile>,
    pub more_files: bool,
    pub conflicts: Vec<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct DiffOut {
    pub text: String,
    pub binary: bool,
    pub truncated: bool,
}

pub enum DiffSource {
    Worktree,
    Staged,
    Untracked,
    Commit(String),
}

#[derive(Debug, Serialize)]
pub struct CommitDone {
    pub hash: String,
    pub branch: Option<String>,
    pub files: u64,
    pub insertions: u64,
    pub deletions: u64,
    pub hooks: &'static str,
    pub output: String,
}

fn lines_of(bytes: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(bytes).split('\n').filter(|l| !l.is_empty()).map(str::to_owned).collect()
}

fn trim_text(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

impl Git {
    /// Where the folder of a repo is in its git repo. None when it is not in one.
    pub async fn layout(&self, root: &Path) -> Result<Option<Layout>> {
        let key = root.to_string_lossy().into_owned();
        if let Some(hit) = self.layouts.get(&key) {
            return Ok(hit);
        }
        let r = self.run(root, &av!["rev-parse", "--show-toplevel", "--show-prefix", "--absolute-git-dir"], RunOpts::default()).await?;
        let layout = if r.ok() {
            let text = r.out();
            let mut it = text.split('\n');
            Some(Layout {
                toplevel: it.next().unwrap_or("").to_owned(),
                prefix: it.next().unwrap_or("").to_owned(),
                git_dir: it.next().unwrap_or("").to_owned(),
            })
        } else {
            None
        };
        self.layouts.put(&key, layout.clone());
        Ok(layout)
    }

    pub async fn require_layout(&self, root: &Path) -> Result<Layout> {
        self.layout(root).await?.ok_or_else(|| EngineError::unavailable("This folder is not in a git repo."))
    }

    /// Stop a change that would touch files outside the folder of the repo.
    pub async fn require_whole_repo(&self, root: &Path, what: &str) -> Result<Layout> {
        let layout = self.require_layout(root).await?;
        if !layout.prefix.is_empty() {
            return Err(EngineError::denied(format!(
                "This folder is a part of a larger git repo ({}). {what} changes files outside the folder, so use a terminal for it.",
                layout.toplevel
            )));
        }
        Ok(layout)
    }

    /// Forget what Enigma knows about a repo (after a change of its config or branch).
    pub fn forget(&self, root: &Path) {
        let key = root.to_string_lossy();
        self.layouts.forget(&key);
        self.programs.forget(&key);
        self.identities.forget(&key);
        self.filters.forget(&key);
    }

    /// Your git name and email, from the config of the repo and your own config.
    pub async fn identity(&self, root: &Path) -> Result<Option<Identity>> {
        let key = root.to_string_lossy().into_owned();
        if let Some(hit) = self.identities.get(&key) {
            return Ok(hit);
        }
        let read = |k: &'static str| async move {
            let r = self.run(root, &av!["config", "--get", k], RunOpts::default().timeout_secs(10)).await?;
            Ok::<String, EngineError>(if r.ok() { trim_text(r.out().trim(), 200) } else { String::new() })
        };
        let name = read("user.name").await?;
        let email = read("user.email").await?;
        let who = (!name.is_empty() && !email.is_empty()).then_some(Identity { name, email });
        self.identities.put(&key, who.clone());
        Ok(who)
    }

    /// True when an attributes file of the repo names a git filter.
    pub async fn uses_filters(&self, root: &Path) -> Result<bool> {
        let key = root.to_string_lossy().into_owned();
        if let Some(hit) = self.filters.get(&key) {
            return Ok(hit);
        }
        let Some(layout) = self.layout(root).await? else { return Ok(false) };
        let top = PathBuf::from(&layout.toplevel);
        let r = self
            .run(
                &top,
                &av!["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/.gitattributes"],
                RunOpts { literal: false, ..RunOpts::default().timeout_secs(20).max(1024 * 1024) },
            )
            .await?;
        let mut files = vec![PathBuf::from(&layout.git_dir).join("info").join("attributes")];
        for p in split_z(&r.stdout) {
            files.push(top.join(p));
        }
        let found = tokio::task::spawn_blocking(move || {
            use regex::Regex;
            use std::sync::LazyLock;
            static FILTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?m)(?:^|\s)filter=(\S+)").expect("a fixed pattern"));
            for f in files.iter().take(200) {
                let Ok(meta) = std::fs::metadata(f) else { continue };
                if meta.len() > 256 * 1024 {
                    continue;
                }
                let Ok(bytes) = std::fs::read(f) else { continue };
                let text = String::from_utf8_lossy(&bytes);
                for c in FILTER.captures_iter(&text) {
                    let value = c.get(1).map_or("", |m| m.as_str());
                    let unset = value.strip_prefix("unset").is_some_and(|rest| !rest.starts_with(|ch: char| ch.is_alphanumeric() || ch == '_'));
                    if !unset {
                        return true;
                    }
                }
            }
            false
        })
        .await
        .map_err(|_| EngineError::internal("The check of the attributes stopped."))?;
        self.filters.put(&key, found);
        Ok(found)
    }

    /// The paths of a list that have a git filter.
    pub async fn filtered_paths(&self, root: &Path, paths: &[String]) -> Result<Vec<(String, String)>> {
        if paths.is_empty() || !self.uses_filters(root).await? {
            return Ok(Vec::new());
        }
        let mut args = av!["check-attr", "-z", "filter", "--"];
        args.extend(paths.iter().cloned());
        let r = self.run(root, &args, RunOpts::default()).await?;
        let parts = split_z(&r.stdout);
        let mut out = Vec::new();
        // Each answer is three fields: the path, the attribute and its value.
        for chunk in parts.chunks(3) {
            if let [path, _, value] = chunk
                && value != "unspecified"
                && value != "unset"
            {
                out.push((path.clone(), value.clone()));
            }
        }
        Ok(out)
    }

    fn filter_error(text: String) -> EngineError {
        EngineError::denied(text).with_details(json!({ "consent": "needed", "scope": "shell" }))
    }

    /// Stop a safe-mode change of files with a git filter (git without its filter writes wrong data).
    pub async fn refuse_filtered(&self, root: &Path, mode: Mode, paths: Option<&[String]>) -> Result<()> {
        if mode == Mode::Full {
            return Ok(());
        }
        match paths {
            None => {
                if self.uses_filters(root).await? {
                    return Err(Self::filter_error(
                        "This repo uses git filters (for example Git LFS). Git needs them for this change. Allow terminals for this repo, or use a terminal."
                            .to_owned(),
                    ));
                }
            }
            Some(list) => {
                if let Some((path, filter)) = self.filtered_paths(root, list).await?.first() {
                    return Err(Self::filter_error(format!(
                        "The file \"{path}\" uses the git filter \"{filter}\". Allow terminals for this repo so that git can run the filter, or use a terminal."
                    )));
                }
            }
        }
        Ok(())
    }

    /// The commit hooks of the repo that git would run with your own config.
    pub async fn hooks(&self, root: &Path) -> Result<Vec<String>> {
        let Some(layout) = self.layout(root).await? else { return Ok(Vec::new()) };
        let configured = self
            .run(root, &av!["config", "--get", "core.hooksPath"], RunOpts::default().mode(Mode::Full).timeout_secs(10))
            .await?;
        let mut dir = if configured.ok() { configured.out().trim().to_owned() } else { format!("{}/hooks", layout.git_dir) };
        if !dir.starts_with('/') {
            dir = format!("{}/{dir}", layout.toplevel);
        }
        let names = ["pre-commit", "prepare-commit-msg", "commit-msg", "post-commit"];
        Ok(tokio::task::spawn_blocking(move || {
            use std::os::unix::fs::PermissionsExt;
            names
                .iter()
                .filter(|n| std::fs::metadata(Path::new(&dir).join(n)).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0))
                .map(|n| (*n).to_owned())
                .collect()
        })
        .await
        .unwrap_or_default())
    }

    /// The lines added and removed for the changed files: one `git diff --numstat`
    /// for the tracked files, and the number of lines of each small new file.
    async fn count_lines(&self, root: &Path, entries: &mut [StatusEntry], has_head: bool) -> Result<()> {
        let tracked = entries.iter().any(|e| matches!(e.kind, Kind::Changed | Kind::Renamed));
        if tracked {
            let mut args = av!["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff", "--no-textconv"];
            args.push(if has_head { "HEAD".into() } else { "--cached".into() });
            args.extend(av!["--", "."]);
            let r = self.run(root, &args, RunOpts::default().max(8 * 1024 * 1024).truncated().timeout_secs(30)).await?;
            if r.ok() {
                let prefix = self.layout(root).await?.map(|l| l.prefix).unwrap_or_default();
                let mut by_path = std::collections::HashMap::new();
                for part in split_z(&r.stdout) {
                    let mut it = part.splitn(3, '\t');
                    let (Some(a), Some(d), Some(path)) = (it.next(), it.next(), it.next()) else { continue };
                    let num = |s: &str| if s == "-" { Some(None) } else { s.parse::<u64>().ok().map(Some) };
                    let (Some(a), Some(d)) = (num(a), num(d)) else { continue };
                    let local = path.strip_prefix(&prefix).unwrap_or(path).to_owned();
                    by_path.insert(local, (a, d));
                }
                for e in entries.iter_mut().filter(|e| matches!(e.kind, Kind::Changed | Kind::Renamed)) {
                    if let Some((a, d)) = by_path.get(&e.path) {
                        e.added = Some(*a);
                        e.deleted = Some(*d);
                    }
                }
            }
        }
        // A new file has only added lines: count them for the small ones, and for no more than 40 files.
        let wanted: Vec<(usize, PathBuf)> =
            entries.iter().enumerate().filter(|(_, e)| e.kind == Kind::Untracked).take(60).map(|(i, e)| (i, root.join(&e.path))).collect();
        let counts = tokio::task::spawn_blocking(move || {
            let mut out = Vec::new();
            for (i, full) in wanted {
                if out.len() >= 40 {
                    break;
                }
                // A link is not read: it may point outside the repo.
                let Ok(meta) = std::fs::symlink_metadata(&full) else { continue };
                if !meta.is_file() || meta.len() > 200 * 1024 {
                    continue;
                }
                let Ok(bytes) = std::fs::read(&full) else { continue };
                if bytes.contains(&0) {
                    out.push((i, None, None));
                } else {
                    let lines = bytes.iter().filter(|b| **b == b'\n').count() as u64;
                    let n = if !bytes.is_empty() && bytes.last() != Some(&b'\n') { lines + 1 } else { lines };
                    out.push((i, Some(n), Some(0)));
                }
            }
            out
        })
        .await
        .map_err(|_| EngineError::internal("The count of lines stopped."))?;
        for (i, a, d) in counts {
            entries[i].added = Some(a);
            entries[i].deleted = Some(d);
        }
        Ok(())
    }

    pub async fn status(&self, root: &Path, limit: usize, counts: bool) -> Result<GitStatus> {
        let layout = self.require_layout(root).await?;
        let r = self
            .run(
                root,
                &av!["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--", "."],
                RunOpts::default().max(32 * 1024 * 1024).timeout_secs(60),
            )
            .await?;
        if !r.ok() {
            return Err(EngineError::unavailable(format!("git status failed: {}", r.why(300))));
        }
        let mut out = GitStatus {
            branch: None,
            head: None,
            upstream: None,
            ahead: 0,
            behind: 0,
            entries: Vec::new(),
            hidden: 0,
            truncated: false,
            operation: None,
        };
        let local = |p: &str| p.strip_prefix(layout.prefix.as_str()).map(str::to_owned);
        let parts = split_z(&r.stdout);
        let mut i = 0;
        while i < parts.len() {
            let line = parts[i].as_str();
            i += 1;
            if let Some(rest) = line.strip_prefix("# ") {
                let (key, value) = rest.split_once(' ').unwrap_or((rest, ""));
                match key {
                    "branch.oid" => out.head = (value != "(initial)").then(|| value.to_owned()),
                    "branch.head" => out.branch = (value != "(detached)").then(|| value.to_owned()),
                    "branch.upstream" => out.upstream = Some(value.to_owned()),
                    "branch.ab" => {
                        let mut it = value.split(' ');
                        let a = it.next().and_then(|s| s.strip_prefix('+')).and_then(|s| s.parse().ok());
                        let b = it.next().and_then(|s| s.strip_prefix('-')).and_then(|s| s.parse().ok());
                        if let (Some(a), Some(b)) = (a, b) {
                            out.ahead = a;
                            out.behind = b;
                        }
                    }
                    _ => {}
                }
                continue;
            }
            let xy = |f: &[&str]| {
                let s = f.get(1).copied().unwrap_or("..");
                let mut c = s.chars();
                (c.next().unwrap_or('.').to_string(), c.next().unwrap_or('.').to_string())
            };
            let entry = if line.starts_with("1 ") {
                let f: Vec<&str> = line.splitn(9, ' ').collect();
                let (index, work) = xy(&f);
                local(f.get(8).copied().unwrap_or("")).map(|path| StatusEntry { path, orig: None, index, work, kind: Kind::Changed, added: None, deleted: None })
            } else if line.starts_with("2 ") {
                let f: Vec<&str> = line.splitn(10, ' ').collect();
                let orig = parts.get(i).cloned().unwrap_or_default();
                i += 1;
                let (index, work) = xy(&f);
                local(f.get(9).copied().unwrap_or("")).map(|path| StatusEntry {
                    path,
                    orig: local(&orig),
                    index,
                    work,
                    kind: Kind::Renamed,
                    added: None,
                    deleted: None,
                })
            } else if line.starts_with("u ") {
                let f: Vec<&str> = line.splitn(11, ' ').collect();
                let (index, work) = xy(&f);
                local(f.get(10).copied().unwrap_or("")).map(|path| StatusEntry { path, orig: None, index, work, kind: Kind::Conflict, added: None, deleted: None })
            } else if let Some(p) = line.strip_prefix("? ") {
                local(p).map(|path| StatusEntry { path, orig: None, index: "?".into(), work: "?".into(), kind: Kind::Untracked, added: None, deleted: None })
            } else {
                None
            };
            let Some(entry) = entry else { continue };
            if out.entries.len() >= limit {
                out.truncated = true;
                continue;
            }
            out.entries.push(entry);
        }
        if counts && !out.entries.is_empty() {
            let has_head = out.head.is_some();
            self.count_lines(root, &mut out.entries, has_head).await?;
        }
        let gd = PathBuf::from(&layout.git_dir);
        out.operation = if gd.join("MERGE_HEAD").exists() {
            Some("merge")
        } else if gd.join("rebase-merge").exists() || gd.join("rebase-apply").exists() {
            Some("rebase")
        } else if gd.join("CHERRY_PICK_HEAD").exists() {
            Some("cherry-pick")
        } else if gd.join("REVERT_HEAD").exists() {
            Some("revert")
        } else {
            None
        };
        Ok(out)
    }

    /// A unified diff of one file.
    pub async fn diff(&self, root: &Path, rel: &str, source: DiffSource) -> Result<DiffOut> {
        let common = ["--no-color", "--no-ext-diff", "--no-textconv", "-U3"];
        let mut args: Vec<String> = Vec::new();
        let untracked = matches!(source, DiffSource::Untracked);
        match &source {
            DiffSource::Worktree => args.extend(av!["diff"]),
            DiffSource::Staged => args.extend(av!["diff", "--cached"]),
            DiffSource::Untracked => args.extend(av!["diff", "--no-index"]),
            DiffSource::Commit(_) => args.extend(av!["show", "--format="]),
        }
        args.extend(common.iter().map(|s| (*s).to_owned()));
        match source {
            DiffSource::Commit(rev) => args.extend(av!["--end-of-options", rev, "--", rel]),
            DiffSource::Untracked => args.extend(av!["--", "/dev/null", rel]),
            _ => args.extend(av!["--", rel]),
        }
        let r = self.run(root, &args, RunOpts::default().max(2 * 1024 * 1024).truncated().timeout_secs(30)).await?;
        // "diff --no-index" ends with 1 when the files differ.
        if !r.ok() && !(untracked && r.code == 1) {
            return Err(EngineError::unavailable(format!("git diff failed: {}", r.why(300))));
        }
        let text = r.out();
        let binary = text.lines().any(|l| l.starts_with("Binary files ") && l.ends_with(" differ"));
        Ok(DiffOut { text, binary, truncated: r.truncated })
    }

    pub async fn stage(&self, root: &Path, paths: &[String], mode: Mode) -> Result<()> {
        self.require_layout(root).await?;
        self.refuse_filtered(root, mode, Some(paths)).await?;
        let mut args = av!["add", "--all", "--"];
        args.extend(paths.iter().cloned());
        let r = self.run(root, &args, RunOpts::default().mode(mode).timeout_secs(120)).await?;
        if !r.ok() {
            return Err(EngineError::invalid(format!("git add failed: {}", r.why(500))));
        }
        Ok(())
    }

    pub async fn unstage(&self, root: &Path, paths: &[String]) -> Result<()> {
        self.require_layout(root).await?;
        let head = self.run(root, &av!["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], RunOpts::default()).await?;
        let mut args = if head.ok() { av!["restore", "--staged", "--"] } else { av!["rm", "--cached", "-r", "--quiet", "--ignore-unmatch", "--"] };
        args.extend(paths.iter().cloned());
        let r = self.run(root, &args, RunOpts::default()).await?;
        if !r.ok() {
            return Err(EngineError::invalid(format!("git could not unstage: {}", r.why(500))));
        }
        Ok(())
    }

    /// Put tracked files back to their staged state (git restore).
    pub async fn restore(&self, root: &Path, paths: &[String], mode: Mode) -> Result<()> {
        self.refuse_filtered(root, mode, Some(paths)).await?;
        let mut args = av!["restore", "--worktree", "--"];
        args.extend(paths.iter().cloned());
        let r = self.run(root, &args, RunOpts::default().mode(mode).timeout_secs(120)).await?;
        if !r.ok() {
            return Err(EngineError::invalid(format!("git restore failed: {}", r.why(500))));
        }
        Ok(())
    }

    pub async fn commit(
        &self,
        root: &Path,
        message: &str,
        amend: bool,
        mode: Mode,
        cancel: Option<tokio::sync::watch::Receiver<bool>>,
    ) -> Result<CommitDone> {
        let layout = self.require_layout(root).await?;
        let staged = self.run(root, &av!["diff", "--cached", "--name-only", "-z"], RunOpts::default()).await?;
        let staged_paths = split_z(&staged.stdout);
        if staged_paths.is_empty() && !amend {
            return Err(EngineError::invalid("Stage a change first. Nothing is staged."));
        }
        let outside: Vec<&String> = staged_paths.iter().filter(|p| !p.starts_with(layout.prefix.as_str())).collect();
        if let Some(first) = outside.first() {
            return Err(EngineError::denied(format!(
                "{} staged change{} outside this folder (for example \"{first}\"). Commit them in a terminal.",
                outside.len(),
                if outside.len() == 1 { " is" } else { "s are" }
            )));
        }
        if staged_paths.iter().any(|p| secret_reason(p).is_some()) {
            return Err(EngineError::new("E_SECRET_FILE", "A staged file is a secret file. Unstage it before you commit."));
        }
        let mut env: Vec<(String, String)> = Vec::new();
        if mode == Mode::Safe {
            let Some(who) = self.identity(root).await? else {
                return Err(EngineError::invalid(
                    "Git does not know your name and email. Set them in a terminal: git config --global user.name \"Your Name\", then git config --global user.email \"you@example.com\".",
                ));
            };
            for (k, v) in [
                ("GIT_AUTHOR_NAME", who.name.clone()),
                ("GIT_AUTHOR_EMAIL", who.email.clone()),
                ("GIT_COMMITTER_NAME", who.name),
                ("GIT_COMMITTER_EMAIL", who.email),
            ] {
                env.push((k.to_owned(), v));
            }
        }
        let hook_list = self.hooks(root).await?;
        let mut args = av!["commit", "--cleanup=strip", "-F", "-"];
        if amend {
            args.push("--amend".into());
        }
        let r = self
            .run(
                root,
                &args,
                RunOpts { env, cancel, group: mode == Mode::Full, ..RunOpts::default().mode(mode).input(message.as_bytes()).timeout_secs(if mode == Mode::Full { 600 } else { 60 }).max(1024 * 1024).truncated() },
            )
            .await?;
        let output: String = {
            let all = crate::runner::mask(r.both().trim());
            let n = all.chars().count();
            all.chars().skip(n.saturating_sub(20_000)).collect()
        };
        if !r.ok() {
            return Err(EngineError::invalid("git did not make the commit.").with_details(json!({ "output": output })));
        }
        self.forget(root);
        let head = self.run(root, &av!["rev-parse", "HEAD"], RunOpts::default()).await?;
        let branch = self.run(root, &av!["symbolic-ref", "--short", "-q", "HEAD"], RunOpts::default()).await?;
        let stat = self.run(root, &av!["show", "--shortstat", "--format=", "HEAD"], RunOpts::default()).await?;
        let s = stat.out();
        let num = |re: &str| -> u64 {
            regex::Regex::new(re).ok().and_then(|re| re.captures(&s).and_then(|c| c.get(1).and_then(|m| m.as_str().parse().ok()))).unwrap_or(0)
        };
        Ok(CommitDone {
            hash: head.out().trim().to_owned(),
            branch: branch.ok().then(|| branch.out().trim().to_owned()),
            files: num(r"(\d+) files? changed"),
            insertions: num(r"(\d+) insertions?\(\+\)"),
            deletions: num(r"(\d+) deletions?\(-\)"),
            hooks: if hook_list.is_empty() {
                "none"
            } else if mode == Mode::Full {
                "ran"
            } else {
                "skipped"
            },
            output,
        })
    }

    pub async fn branches(&self, root: &Path) -> Result<Branches> {
        self.require_layout(root).await?;
        let r = self
            .run(
                root,
                &av![
                    "for-each-ref",
                    "--format=%(refname)%00%(objectname)%00%(upstream:short)%00%(upstream:track,nobracket)%00%(committerdate:iso-strict)%00%(contents:subject)%00%(HEAD)",
                    "refs/heads",
                    "refs/remotes"
                ],
                RunOpts::default(),
            )
            .await?;
        let mut local = Vec::new();
        let mut remote = Vec::new();
        let mut current = None;
        let track_n = |track: &str, word: &str| -> u64 {
            track
                .split(", ")
                .find_map(|p| p.strip_prefix(word))
                .and_then(|n| n.trim().parse().ok())
                .unwrap_or(0)
        };
        for line in lines_of(&r.stdout) {
            let f: Vec<&str> = line.split('\0').collect();
            let get = |i: usize| f.get(i).copied().unwrap_or("");
            let (name_ref, hash, upstream, track, date, subject, star) = (get(0), get(1), get(2), get(3), get(4), get(5), get(6));
            let ahead = track_n(track, "ahead ");
            let behind = track_n(track, "behind ");
            if let Some(name) = name_ref.strip_prefix("refs/heads/") {
                if star == "*" {
                    current = Some(name.to_owned());
                }
                local.push(Branch {
                    name: name.to_owned(),
                    hash: hash.to_owned(),
                    upstream: (!upstream.is_empty()).then(|| upstream.to_owned()),
                    ahead,
                    behind,
                    gone: track == "gone",
                    date: date.to_owned(),
                    subject: trim_text(subject, 200),
                    current: star == "*",
                });
            } else if let Some(name) = name_ref.strip_prefix("refs/remotes/")
                && !name_ref.ends_with("/HEAD")
            {
                remote.push(Branch {
                    name: name.to_owned(),
                    hash: hash.to_owned(),
                    upstream: None,
                    ahead: 0,
                    behind: 0,
                    gone: false,
                    date: date.to_owned(),
                    subject: trim_text(subject, 200),
                    current: false,
                });
            }
        }
        let head = self.run(root, &av!["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], RunOpts::default()).await?;
        local.truncate(500);
        remote.truncate(500);
        Ok(Branches { current, head: head.ok().then(|| head.out().trim().to_owned()), local, remote })
    }

    pub async fn create_branch(&self, root: &Path, name: &str, from: Option<&str>) -> Result<()> {
        self.require_layout(root).await?;
        if !is_branch_name(name) {
            return Err(EngineError::invalid("Use a branch name with letters, digits, \".\", \"_\", \"-\" and \"/\"."));
        }
        let check = self.run(root, &av!["check-ref-format", "--branch", name], RunOpts::default()).await?;
        if !check.ok() {
            return Err(EngineError::invalid(format!("\"{name}\" is not a valid branch name.")));
        }
        let mut args = av!["branch", "--end-of-options", name];
        if let Some(from) = from {
            let ok = if from.starts_with('-') {
                None
            } else {
                Some(self.run(root, &av!["rev-parse", "--verify", "--quiet", "--end-of-options", format!("{from}^{{commit}}")], RunOpts::default()).await?)
            };
            if !ok.is_some_and(|r| r.ok()) {
                return Err(EngineError::not_found(format!("\"{from}\" is not a commit or a branch.")));
            }
            args.push(from.to_owned());
        }
        let r = self.run(root, &args, RunOpts::default()).await?;
        if !r.ok() {
            let why = r.why(500);
            return Err(EngineError::conflict(if why.is_empty() { "git could not make the branch.".to_owned() } else { why }));
        }
        Ok(())
    }

    pub async fn switch_branch(&self, root: &Path, name: &str, mode: Mode) -> Result<()> {
        self.require_whole_repo(root, "A change of branch").await?;
        self.refuse_filtered(root, mode, None).await?;
        let b = self.branches(root).await?;
        let args = if b.local.iter().any(|x| x.name == name) {
            av!["switch", "--no-guess", "--end-of-options", name]
        } else if b.remote.iter().any(|x| x.name == name) {
            av!["switch", "--track", "--end-of-options", format!("refs/remotes/{name}")]
        } else {
            return Err(EngineError::not_found(format!("No branch has the name \"{name}\".")));
        };
        let r = self.run(root, &args, RunOpts::default().mode(mode).timeout_secs(120)).await?;
        self.forget(root);
        if !r.ok() {
            let why = r.why(1000);
            return Err(EngineError::conflict(if why.is_empty() { "git could not change the branch.".to_owned() } else { why }));
        }
        Ok(())
    }

    pub async fn graph(&self, root: &Path, limit: u32, skip: u32) -> Result<Vec<GraphCommit>> {
        let layout = self.require_layout(root).await?;
        let mut args = av![
            "log",
            "--exclude=refs/stash",
            "--exclude=refs/rumi/*",
            "--exclude=refs/moss/*",
            "--all",
            "--date-order",
            "--no-color",
            "--format=%H%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%D%x1e",
            "-n",
            limit.to_string(),
            "--skip",
            skip.to_string()
        ];
        // In a part of a larger repo, the history shows only commits of the folder.
        if !layout.prefix.is_empty() {
            args.extend(av!["--parents", "--", "."]);
        }
        let r = self.run(root, &args, RunOpts::default().max(16 * 1024 * 1024).timeout_secs(60)).await?;
        if !r.ok() {
            return Ok(Vec::new());
        }
        Ok(r.out()
            .split('\u{1e}')
            .map(|rec| rec.strip_prefix('\n').unwrap_or(rec))
            .filter(|rec| !rec.is_empty())
            .map(|rec| {
                let f: Vec<&str> = rec.split('\u{1f}').collect();
                let get = |i: usize| f.get(i).copied().unwrap_or("");
                GraphCommit {
                    hash: get(0).to_owned(),
                    parents: get(1).split(' ').filter(|p| !p.is_empty()).map(str::to_owned).collect(),
                    author: trim_text(get(2), 120),
                    date: get(3).to_owned(),
                    subject: trim_text(get(4), 300),
                    refs: get(5).split(", ").map(str::trim).filter(|r| !r.is_empty()).take(20).map(str::to_owned).collect(),
                }
            })
            .collect())
    }

    /// What a merge of `from` into `into` would do. It changes nothing in the
    /// repo: no file, no index and no branch. `git merge-tree --write-tree`
    /// only writes tree objects, which git removes with its next cleanup.
    pub async fn merge_preview(&self, root: &Path, from: &str, into: &str) -> Result<MergePreview> {
        self.require_whole_repo(root, "A merge").await?;
        for name in [from, into] {
            if !is_branch_name(name) {
                return Err(EngineError::invalid(format!("\"{name}\" is not a name of a branch.")));
            }
        }
        let commit_of = |name: &str| {
            let name = name.to_owned();
            async move {
                let r = self.run(root, &av!["rev-parse", "--verify", "--quiet", "--end-of-options", format!("{name}^{{commit}}")], RunOpts::default()).await?;
                if !r.ok() {
                    return Err(EngineError::not_found(format!("No branch has the name \"{name}\".")));
                }
                Ok(r.out().trim().to_owned())
            }
        };
        let from_hash = commit_of(from).await?;
        let into_hash = commit_of(into).await?;
        let mut out = MergePreview {
            from: from.to_owned(),
            into: into.to_owned(),
            kind: "up-to-date",
            commits: 0,
            recent: Vec::new(),
            files: Vec::new(),
            more_files: false,
            conflicts: Vec::new(),
        };
        if from_hash == into_hash {
            return Ok(out);
        }
        let mb = self.run(root, &av!["merge-base", "--end-of-options", &into_hash, &from_hash], RunOpts::default()).await?;
        if !mb.ok() {
            return Err(EngineError::conflict("These two branches have no history in common."));
        }
        let base = mb.out().trim().to_owned();
        // The other branch is in this one already: nothing comes in.
        if base == from_hash {
            return Ok(out);
        }
        let range = format!("{into_hash}..{from_hash}");
        let count = self.run(root, &av!["rev-list", "--count", &range], RunOpts::default()).await?;
        out.commits = count.out().trim().parse().unwrap_or(0);
        let log = self.run(root, &av!["log", "--no-color", "-n", "20", "--format=%H%x1f%an%x1f%s%x1e", &range], RunOpts::default()).await?;
        out.recent = log
            .out()
            .split('\u{1e}')
            .map(|rec| rec.strip_prefix('\n').unwrap_or(rec))
            .filter(|rec| !rec.is_empty())
            .map(|rec| {
                let f: Vec<&str> = rec.split('\u{1f}').collect();
                MergeCommit { hash: f.first().copied().unwrap_or("").to_owned(), author: trim_text(f.get(1).copied().unwrap_or(""), 120), subject: trim_text(f.get(2).copied().unwrap_or(""), 300) }
            })
            .collect();
        let diff = self
            .run(root, &av!["diff", "--name-status", "-z", "--no-renames", &base, &from_hash], RunOpts::default().max(4 * 1024 * 1024).truncated())
            .await?;
        let parts = split_z(&diff.stdout);
        let mut all = Vec::new();
        for pair in parts.chunks(2) {
            if let [status, path] = pair {
                all.push(MergeFile { path: path.clone(), status: status.chars().take(1).collect() });
            }
        }
        out.more_files = all.len() > 200;
        all.truncate(200);
        out.files = all;
        // This branch has nothing that the other one lacks: git only moves the branch forward.
        if base == into_hash {
            out.kind = "fast-forward";
            return Ok(out);
        }
        let tree = self
            .run(
                root,
                &av!["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", &into_hash, &from_hash],
                RunOpts::default().max(4 * 1024 * 1024).truncated().timeout_secs(60),
            )
            .await?;
        if tree.code != 0 && tree.code != 1 {
            let why = tree.why(300);
            return Err(EngineError::unavailable(if why.is_empty() { "git could not look at this merge.".to_owned() } else { why }));
        }
        // The first part is the id of the tree. The parts after it are the files that conflict.
        let mut conflicts: Vec<String> = Vec::new();
        for p in split_z(&tree.stdout).into_iter().skip(1).filter(|p| !p.is_empty()) {
            if !conflicts.contains(&p) {
                conflicts.push(p);
            }
        }
        conflicts.truncate(200);
        out.kind = if !conflicts.is_empty() || tree.code == 1 { "conflict" } else { "merge" };
        out.conflicts = conflicts;
        Ok(out)
    }

    /// The last commit that changed each line of a file.
    pub async fn blame(&self, root: &Path, rel: &str) -> Result<serde_json::Value> {
        let r = self.run(root, &av!["blame", "--porcelain", "--no-textconv", "--", rel], RunOpts::default().max(32 * 1024 * 1024).timeout_secs(60)).await?;
        if !r.ok() {
            return Err(EngineError::unavailable(format!("git blame failed: {}", r.why(300))));
        }
        let head = regex::Regex::new(r"^([0-9a-f]{40,64}) \d+ (\d+)").map_err(|e| EngineError::internal(e.to_string()))?;
        let mut lines: Vec<serde_json::Value> = Vec::new();
        let mut commits = serde_json::Map::new();
        let mut current = String::new();
        for row in r.out().split('\n') {
            if let Some(c) = head.captures(row) {
                current = c[1].to_owned();
                commits.entry(current.clone()).or_insert_with(|| json!({ "author": "", "time": 0, "summary": "" }));
                lines.push(json!({ "commit": current, "line": c[2].parse::<u64>().unwrap_or(0) }));
                continue;
            }
            let Some(c) = commits.get_mut(&current) else { continue };
            if let Some(a) = row.strip_prefix("author ") {
                c["author"] = json!(trim_text(a, 120));
            } else if let Some(t) = row.strip_prefix("author-time ") {
                c["time"] = json!(t.trim().parse::<u64>().unwrap_or(0));
            } else if let Some(s) = row.strip_prefix("summary ") {
                c["summary"] = json!(trim_text(s, 300));
            }
        }
        Ok(json!({ "lines": lines, "commits": commits }))
    }

    /// Run a git command that must end well; else the error with its words.
    pub async fn must(&self, root: &Path, args: &[String], opts: RunOpts, what: &str) -> Result<GitRun> {
        let r = self.run(root, args, opts).await?;
        if !r.ok() {
            return Err(EngineError::unavailable(format!("git {what} failed: {}", r.why(300))));
        }
        Ok(r)
    }
}
