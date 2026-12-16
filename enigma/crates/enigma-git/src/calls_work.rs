//! The calls of the Git sheet: status, diff, stage, commit, branches, the history
//! graph and blame. Reads need no consent. A change needs the consent "write",
//! and with "shell" too, git runs with hooks and filters (see runner.rs).
//! The changes of one repo go one at a time.

use crate::driver::{DiffSource, Kind};
use crate::rules::{check_path, check_paths, is_safe_rev};
use crate::runner::Mode;
use crate::{Git, resolve, trash};
use enigma_core::{Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoOnly {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DiffArgs {
    repo_id: String,
    path: String,
    source: String,
    #[serde(default)]
    rev: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PathsArgs {
    repo_id: String,
    paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CommitArgs {
    repo_id: String,
    message: String,
    #[serde(default)]
    amend: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BranchCreateArgs {
    repo_id: String,
    name: String,
    #[serde(default)]
    from: Option<String>,
    #[serde(default, rename = "switch")]
    switch_to: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SwitchArgs {
    repo_id: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GraphArgs {
    repo_id: String,
    #[serde(default)]
    limit: Option<u32>,
    #[serde(default)]
    skip: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MergeArgs {
    repo_id: String,
    from: String,
    into: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BlameArgs {
    repo_id: String,
    path: String,
}

fn len_in(what: &str, text: &str, min: usize, max: usize) -> Result<()> {
    let n = text.chars().count();
    if n < min || n > max {
        return Err(EngineError::invalid(format!("{what} has {min} to {max} characters.")));
    }
    Ok(())
}

fn paths_in(list: &[String]) -> Result<()> {
    for p in list {
        len_in("A path", p, 1, 4096)?;
    }
    Ok(())
}

fn last_name(toplevel: &str) -> String {
    toplevel.rsplit('/').find(|p| !p.is_empty()).unwrap_or(toplevel).to_owned()
}

pub fn register(r: &mut Registry, git: &Arc<Git>) {
    let g = git.clone();
    r.add("git.status", move |_ctx: Ctx, a: RepoOnly| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            let layout = g.require_layout(&repo.root).await?;
            let (status, identity, filters, hooks) = tokio::try_join!(
                g.status(&repo.root, 5000, true),
                g.identity(&repo.root),
                g.uses_filters(&repo.root),
                g.hooks(&repo.root),
            )?;
            let mut out = serde_json::to_value(&status).map_err(|e| EngineError::internal(e.to_string()))?;
            out["mode"] = json!(if g.mode_of(&repo.id) == Mode::Full { "full" } else { "safe" });
            out["identity"] = json!(identity);
            out["filters"] = json!(filters);
            out["hooks"] = json!(hooks);
            out["partOf"] = if layout.prefix.is_empty() { Value::Null } else { json!(last_name(&layout.toplevel)) };
            Ok(out)
        }
    });

    let g = git.clone();
    r.add("git.diff", move |_ctx: Ctx, a: DiffArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            len_in("A path", &a.path, 1, 4096)?;
            let path = check_path(&a.path)?;
            let source = match a.source.as_str() {
                "worktree" => DiffSource::Worktree,
                "staged" => DiffSource::Staged,
                "untracked" => DiffSource::Untracked,
                "commit" => {
                    let rev = a.rev.as_deref().unwrap_or("");
                    if !(is_safe_rev(rev) && (4..=64).contains(&rev.len())) {
                        return Err(EngineError::invalid("Give a commit hash, HEAD or HEAD~n."));
                    }
                    DiffSource::Commit(rev.to_owned())
                }
                _ => return Err(EngineError::invalid("A source is \"worktree\", \"staged\", \"untracked\" or \"commit\".")),
            };
            if !matches!(source, DiffSource::Commit(_)) {
                // The file on the disk is read: its path must stay in the folder of the repo.
                resolve(&repo.root, &path)?;
            }
            let d = g.diff(&repo.root, &path, source).await?;
            Ok(json!({ "path": path, "text": d.text, "binary": d.binary, "truncated": d.truncated }))
        }
    });

    let g = git.clone();
    r.add("git.stage", move |_ctx: Ctx, a: PathsArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            paths_in(&a.paths)?;
            // A secret file never goes into a save.
            let paths = check_paths(&a.paths, true)?;
            for p in &paths {
                resolve(&repo.root, p)?;
            }
            let mode = g.mode_of(&repo.id);
            g.serial(&repo.id, g.stage(&repo.root, &paths, mode)).await?;
            g.changed(&repo.id, "stage", &[], false);
            Ok(json!({ "staged": paths.len() }))
        }
    });

    let g = git.clone();
    r.add("git.unstage", move |_ctx: Ctx, a: PathsArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            paths_in(&a.paths)?;
            // Unstage only changes the index: a secret file may come out of the next commit.
            let paths = check_paths(&a.paths, false)?;
            g.serial(&repo.id, g.unstage(&repo.root, &paths)).await?;
            g.changed(&repo.id, "unstage", &[], false);
            Ok(json!({ "unstaged": paths.len() }))
        }
    });

    let g = git.clone();
    r.add("git.discard", move |_ctx: Ctx, a: PathsArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            paths_in(&a.paths)?;
            // Moss does not throw away the changes of a secret file.
            let paths = check_paths(&a.paths, true)?;
            for p in &paths {
                resolve(&repo.root, p)?;
            }
            let mode = g.mode_of(&repo.id);
            let (restored, removed, changed) = g
                .serial(&repo.id, async {
                    let status = g.status(&repo.root, 5000, false).await?;
                    let by_path: std::collections::HashMap<&str, &crate::driver::StatusEntry> =
                        status.entries.iter().map(|e| (e.path.as_str(), e)).collect();
                    let mut tracked: Vec<String> = Vec::new();
                    let mut untracked: Vec<String> = Vec::new();
                    for p in &paths {
                        let Some(e) = by_path.get(p.as_str()) else { continue };
                        match e.kind {
                            Kind::Conflict => return Err(EngineError::conflict(format!("\"{p}\" has a merge conflict. Resolve it in a terminal."))),
                            Kind::Untracked => untracked.push(p.clone()),
                            _ if e.work != "." => tracked.push(p.clone()),
                            _ => {}
                        }
                    }
                    let stamp = trash::stamp();
                    if !tracked.is_empty() {
                        g.refuse_filtered(&repo.root, mode, Some(&tracked)).await?;
                        // A copy of each file goes to the trash first.
                        let (core, id, root, list, st) = (g.core.clone(), repo.id.clone(), repo.root.clone(), tracked.clone(), stamp.clone());
                        tokio::task::spawn_blocking(move || -> Result<()> {
                            for p in &list {
                                trash::keep_copy(&core, &id, &root, p, &st)?;
                            }
                            Ok(())
                        })
                        .await
                        .map_err(|_| EngineError::internal("The copy of the files stopped."))??;
                        g.restore(&repo.root, &tracked, mode).await?;
                    }
                    if !untracked.is_empty() {
                        let (core, id, root, list, st) = (g.core.clone(), repo.id.clone(), repo.root.clone(), untracked.clone(), stamp);
                        tokio::task::spawn_blocking(move || -> Result<()> {
                            for p in &list {
                                trash::remove(&core, &id, &root, p, &st)?;
                            }
                            Ok(())
                        })
                        .await
                        .map_err(|_| EngineError::internal("The removal of the files stopped."))??;
                    }
                    let changed: Vec<String> = tracked.iter().chain(untracked.iter()).cloned().collect();
                    Ok((tracked.len(), untracked.len(), changed))
                })
                .await?;
            g.forget(&repo.root);
            g.changed(&repo.id, "discard", &changed, true);
            Ok(json!({ "restored": restored, "removed": removed }))
        }
    });

    let g = git.clone();
    r.add("git.commit", move |_ctx: Ctx, a: CommitArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            len_in("A message", &a.message, 1, 20_000)?;
            if a.message.trim().is_empty() {
                return Err(EngineError::invalid("Write a commit message."));
            }
            let mode = g.mode_of(&repo.id);
            let (cancel, _tracked) = g.track(&repo.id);
            let done = g
                .serial(&repo.id, async {
                    // The commit guard checks the staged change again, here, so no page can skip it.
                    g.refuse_blocked_commit(&repo.root).await?;
                    g.commit(&repo.root, &a.message, a.amend == Some(true), mode, (mode == Mode::Full).then_some(cancel)).await
                })
                .await?;
            g.changed(&repo.id, "commit", &[], false);
            Ok(done)
        }
    });

    let g = git.clone();
    r.add("git.branches", move |_ctx: Ctx, a: RepoOnly| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            g.branches(&repo.root).await
        }
    });

    let g = git.clone();
    r.add("git.branch.create", move |_ctx: Ctx, a: BranchCreateArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            len_in("A name", &a.name, 1, 200)?;
            if let Some(from) = &a.from {
                len_in("A start", from, 1, 200)?;
            }
            let mode = g.mode_of(&repo.id);
            let switch_to = a.switch_to == Some(true);
            g.serial(&repo.id, async {
                g.create_branch(&repo.root, &a.name, a.from.as_deref()).await?;
                if switch_to {
                    g.switch_branch(&repo.root, &a.name, mode).await?;
                }
                Ok(())
            })
            .await?;
            g.changed(&repo.id, if switch_to { "switch" } else { "branch" }, &[], switch_to);
            Ok(json!({ "name": a.name, "switched": switch_to }))
        }
    });

    let g = git.clone();
    r.add("git.switch", move |_ctx: Ctx, a: SwitchArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            len_in("A name", &a.name, 1, 250)?;
            let mode = g.mode_of(&repo.id);
            g.serial(&repo.id, g.switch_branch(&repo.root, &a.name, mode)).await?;
            g.changed(&repo.id, "switch", &[], true);
            Ok(json!({ "name": a.name }))
        }
    });

    let g = git.clone();
    r.add("git.graph", move |_ctx: Ctx, a: GraphArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            let limit = a.limit.unwrap_or(300);
            let skip = a.skip.unwrap_or(0);
            if !(1..=1000).contains(&limit) || skip > 1_000_000 {
                return Err(EngineError::invalid("A limit is a number from 1 to 1000, and a skip from 0 to 1000000."));
            }
            Ok(json!({ "commits": g.graph(&repo.root, limit, skip).await? }))
        }
    });

    let g = git.clone();
    r.add("git.merge.preview", move |_ctx: Ctx, a: MergeArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            len_in("A branch name", &a.from, 1, 200)?;
            len_in("A branch name", &a.into, 1, 200)?;
            g.merge_preview(&repo.root, &a.from, &a.into).await
        }
    });

    let g = git.clone();
    r.add("git.blame", move |_ctx: Ctx, a: BlameArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            len_in("A path", &a.path, 1, 4096)?;
            let rel = check_path(&a.path)?;
            let abs = resolve(&repo.root, &rel)?;
            let meta = std::fs::metadata(&abs)?;
            if !meta.is_file() {
                return Err(EngineError::path("The path is not a file."));
            }
            if meta.len() > 2 * 1024 * 1024 {
                return Err(EngineError::limit("The file is too large for blame."));
            }
            let mut out = g.blame(&repo.root, &rel).await?;
            out["path"] = json!(rel);
            Ok(out)
        }
    });
}
