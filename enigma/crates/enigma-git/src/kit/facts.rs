//! The facts of a repo for the Simple mode: the place you are on, the changed
//! files, the ideas (branches), the shared places (remotes), the tags, the
//! shelf (stashes) and the last saves.
//!
//! All reads use the safe mode of the git driver. Secret files never show:
//! a save never takes them, and Undo never throws their changes away.

use super::types::*;
use crate::driver::Kind;
use crate::rules::secret_reason;
use crate::runner::RunOpts;
use crate::{Git, av};
use enigma_core::{Repo, Result};
use std::path::{Path, PathBuf};

fn lines(bytes: &[u8]) -> Vec<String> {
    String::from_utf8_lossy(bytes).split('\n').filter(|l| !l.is_empty()).map(str::to_owned).collect()
}

fn file_of(e: &crate::driver::StatusEntry) -> FileFact {
    let staged = e.kind != Kind::Untracked && e.index != "." && e.index != "?";
    let (state, staged) = match e.kind {
        Kind::Untracked => (FileState::New, false),
        Kind::Conflict => (FileState::Conflict, false),
        Kind::Renamed => (FileState::Renamed, staged),
        _ if e.index == "A" => (FileState::New, staged),
        _ if e.index == "D" || e.work == "D" => (FileState::Deleted, staged),
        _ => (FileState::Changed, staged),
    };
    FileFact { path: e.path.clone(), state, staged }
}

fn remotes_of(text: &[u8]) -> Vec<(String, String)> {
    let re = regex::Regex::new(r"^remote\.(.+)\.url (.+)$").expect("a fixed pattern");
    lines(text).iter().filter_map(|l| re.captures(l).map(|c| (c[1].to_owned(), c[2].to_owned()))).collect()
}

/// The remotes of the config of a repo, with their addresses.
pub async fn remotes(git: &Git, root: &Path) -> Result<Vec<(String, String)>> {
    let r = git.run(root, &av!["config", "--local", "--get-regexp", r"^remote\..*\.url$"], RunOpts::default().truncated().max(4 * 1024 * 1024)).await?;
    Ok(remotes_of(&r.stdout))
}

/// The facts of a repo. A folder with no git repo gives "repo: false".
pub async fn read_facts(git: &Git, repo: &Repo) -> Result<Facts> {
    let root: PathBuf = repo.root.clone();
    let mut base = Facts { can_undo: git.can_undo(&repo.id), ..Facts::default() };
    let Some(layout) = git.layout(&root).await? else { return Ok(base) };
    let status = git.status(&root, 2000, false).await?;
    let unborn = status.head.is_none();
    let bisecting = PathBuf::from(&layout.git_dir).join("BISECT_LOG").exists();
    let opts = || RunOpts::default().max(4 * 1024 * 1024).truncated();
    let a_refs = av!["for-each-ref", "--format=%(refname)%00%(HEAD)", "refs/heads", "refs/remotes"];
    let a_merged = av!["branch", "--merged", "HEAD", "--format=%(refname:short)"];
    let a_remotes = av!["config", "--local", "--get-regexp", r"^remote\..*\.url$"];
    let a_tags = av!["for-each-ref", "--sort=-creatordate", "--count=100", "--format=%(refname:short)", "refs/tags"];
    let a_stash = av!["stash", "list", "-n", "50", "--format=%gd%x00%gs"];
    let a_log = av!["log", "-n", "30", "--no-color", "--format=%H%x00%h%x00%s"];
    let (refs, merged, remote_list, tags, stash, log) = tokio::try_join!(
        git.run(&root, &a_refs, opts()),
        async {
            if unborn { Ok(None) } else { git.run(&root, &a_merged, opts()).await.map(Some) }
        },
        git.run(&root, &a_remotes, opts()),
        git.run(&root, &a_tags, opts()),
        git.run(&root, &a_stash, opts()),
        async {
            if unborn { Ok(None) } else { git.run(&root, &a_log, opts()).await.map(Some) }
        },
    )?;
    let merged: std::collections::HashSet<String> = merged.map(|m| lines(&m.stdout).into_iter().collect()).unwrap_or_default();
    let mut branches = Vec::new();
    let mut remote_branches = Vec::new();
    for line in lines(&refs.stdout) {
        let mut it = line.split('\0');
        let (name_ref, star) = (it.next().unwrap_or(""), it.next().unwrap_or(""));
        if let Some(name) = name_ref.strip_prefix("refs/heads/") {
            branches.push(BranchFact { name: name.to_owned(), current: star == "*", merged: merged.contains(name) });
        } else if let Some(name) = name_ref.strip_prefix("refs/remotes/")
            && !name_ref.ends_with("/HEAD")
        {
            remote_branches.push(name.to_owned());
        }
    }
    let recent = log
        .map(|l| {
            lines(&l.stdout)
                .iter()
                .map(|line| {
                    let f: Vec<&str> = line.split('\0').collect();
                    let get = |i: usize| f.get(i).copied().unwrap_or("");
                    CommitFact { hash: get(0).to_owned(), short: get(1).to_owned(), subject: get(2).chars().take(200).collect() }
                })
                .collect()
        })
        .unwrap_or_default();
    let mut files = Vec::new();
    let mut hidden = 0;
    for e in &status.entries {
        if secret_reason(&e.path).is_some() || e.orig.as_deref().is_some_and(|o| secret_reason(o).is_some()) {
            hidden += 1;
        } else {
            files.push(file_of(e));
        }
    }
    base.repo = true;
    base.part_of = if layout.prefix.is_empty() { None } else { Some(layout.toplevel.rsplit('/').find(|p| !p.is_empty()).unwrap_or(&layout.toplevel).to_owned()) };
    base.branch = status.branch.clone();
    base.head = status.head.clone();
    base.detached = status.branch.is_none() && status.head.is_some();
    base.unborn = unborn;
    base.upstream = status.upstream.clone();
    base.ahead = status.ahead;
    base.files = files;
    base.hidden = hidden;
    base.operation = status.operation.or(bisecting.then_some("bisect"));
    base.branches = branches;
    base.remote_branches = remote_branches;
    base.remotes = remotes_of(&remote_list.stdout);
    base.tags = lines(&tags.stdout);
    base.stashes = lines(&stash.stdout)
        .iter()
        .map(|l| {
            let mut it = l.split('\0');
            (it.next().unwrap_or("").to_owned(), it.next().unwrap_or("").chars().take(200).collect())
        })
        .collect();
    base.recent = recent;
    Ok(base)
}
