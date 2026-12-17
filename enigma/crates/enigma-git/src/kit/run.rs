//! The executor of the Simple mode: it runs an action of the catalog, and it
//! runs Undo.
//!
//! - Enigma reads the facts again and makes the plan again with them, so a
//!   value that the page sends is checked again (`plan_of`).
//! - A change needs the consent "write"; a command that talks to a remote
//!   needs the consent "shell" too, and it runs with your own git config: your
//!   credential helper and your ssh keys.
//! - Before a change, Enigma takes a snapshot (snapshot.rs), so Undo can bring
//!   the repo back. Each change runs in the change queue of the repo.
//! - A commit never takes a staged secret file, and a save adds only paths that
//!   the facts show (they never show secret files).
//! - An action that can replace work on a shared place asks you in a dialog first.

use super::catalog::{action_by_id, command_lines, plan_of};
use super::facts::read_facts;
use super::history::{Row, new_id};
use super::types::*;
use crate::rules::{is_repo_path, secret_reason};
use crate::runner::{Mode, RunOpts, mask, split_z};
use crate::{Git, av};
use enigma_core::time::now_iso;
use enigma_core::{Confirm, EngineError, Repo, Result, Scope};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;

const MAX_OUTPUT: usize = 200_000;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunResult {
    pub ok: bool,
    pub action_id: String,
    pub title: String,
    /// What happened, in plain words.
    pub summary: String,
    /// The output of git.
    pub output: String,
    pub commands: Vec<String>,
    /// The id of the history row, for Undo.
    pub history_id: Option<String>,
    /// True when Undo can take this action back.
    pub undo: bool,
    /// Things that the snapshot of Undo does not have.
    pub missing: Vec<String>,
}

/// Commands that make a commit (they need a name and an email).
fn makes_commit(s: &Step) -> bool {
    let cmd = s.args.first().map_or("", String::as_str);
    let sub = s.args.get(1).map_or("", String::as_str);
    match cmd {
        "stash" => sub == "push",
        "tag" => s.args.iter().any(|a| a == "-a"),
        _ => ["commit", "revert", "cherry-pick", "merge", "rebase", "pull"].contains(&cmd),
    }
}

fn tail(text: &str, max: usize) -> String {
    let n = text.chars().count();
    text.chars().skip(n.saturating_sub(max)).collect()
}

fn kit_error(e: KitError) -> EngineError {
    let err = EngineError::invalid(e.message);
    match e.field {
        Some(f) => err.with_details(serde_json::json!({ "field": f })),
        None => err,
    }
}

impl Git {
    /// A commit never takes a staged secret file, or a staged file outside the folder.
    async fn refuse_staged(&self, root: &std::path::Path, prefix: &str) -> Result<()> {
        let r = self.run(root, &av!["diff", "--cached", "--name-only", "-z", "--full-name"], RunOpts::default().max(8 * 1024 * 1024)).await?;
        let paths = split_z(&r.stdout);
        if paths.iter().any(|p| secret_reason(p).is_some()) {
            return Err(EngineError::new("E_SECRET_FILE", "A secret file is staged. Take it out of the next save first."));
        }
        if let Some(out) = paths.iter().find(|p| !p.starts_with(prefix)) {
            return Err(EngineError::denied(format!("A staged change is outside this folder (for example \"{out}\"). Make that save in a terminal.")));
        }
        Ok(())
    }

    /// Tell the screens that the repo changed: its git data and its files.
    fn changed_all(&self, repo: &Repo, op: &str) {
        self.forget(&repo.root);
        self.changed(&repo.id, op, &[], true);
    }

    async fn record(&self, repo: &Repo, row: Row) -> Result<()> {
        let old = self.add_history(&repo.id, row)?;
        // The history keeps the last actions. Older snapshots go away.
        for o in old {
            if let Some(id) = o.snapshot {
                self.drop_snapshot(repo, &id).await;
            }
        }
        Ok(())
    }

    /// Run an action of the catalog.
    pub(crate) async fn run_action(self: &Arc<Self>, repo: &Repo, action_id: &str, values: Values) -> Result<RunResult> {
        let Some(action) = action_by_id(action_id) else {
            return Err(EngineError::invalid("Moss does not know this action."));
        };
        match action.special {
            Some(Special::Undo) => return self.undo_action(repo, None).await,
            Some(Special::Ignore) => return self.ignore_action(repo, &values).await,
            Some(_) => return Err(EngineError::invalid("This action has a flow of its own.")),
            None => {}
        }
        let facts = read_facts(self, repo).await?;
        let plan = plan_of(action, &values, &facts).map_err(kit_error)?;
        let risk = action.risk_of(&values);
        let writes = risk != Risk::Read;
        if writes {
            for scope in action.consents {
                self.core.require(&repo.id, *scope)?;
            }
        }
        if action.network {
            self.core.require(&repo.id, Scope::Shell)?;
        }
        let layout = if facts.repo { Some(self.require_layout(&repo.root).await?) } else { None };
        if action.whole_repo {
            self.require_whole_repo(&repo.root, action.title).await?;
        }
        let mode = self.mode_of(&repo.id);
        // A move (rebase) that goes on can run the "exec" lines of its list: a program. Not in the safe mode.
        if let Some(layout) = &layout
            && mode == Mode::Safe
            && (action.id == "fix.finish" || action.id == "fix.skip")
            && facts.operation == Some("rebase")
        {
            let todo = PathBuf::from(&layout.git_dir).join("rebase-merge").join("git-rebase-todo");
            if let Ok(text) = std::fs::read_to_string(&todo)
                && text.lines().any(|l| matches!(l.split_whitespace().next(), Some("x" | "exec")))
            {
                return Err(EngineError::denied("This move has commands to run. Allow terminals for this repo, or finish it in a terminal.")
                    .with_details(serde_json::json!({ "consent": "needed", "scope": "shell" })));
            }
        }
        if writes && layout.is_some() {
            if action.whole_repo || plan.removes {
                self.refuse_filtered(&repo.root, mode, None).await?;
            }
            let mut paths: Vec<String> = Vec::new();
            for s in &plan.steps {
                if s.args.first().map(String::as_str) == Some("add")
                    && let Some(at) = s.args.iter().position(|a| a == "--")
                {
                    paths.extend(s.args[at + 1..].iter().cloned());
                }
            }
            if !paths.is_empty() {
                self.refuse_filtered(&repo.root, mode, Some(&paths)).await?;
            }
        }
        let who = if mode == Mode::Safe && layout.is_some() { self.identity(&repo.root).await? } else { None };
        if who.is_none() && mode == Mode::Safe && plan.steps.iter().any(makes_commit) {
            return Err(EngineError::invalid(
                "Git does not know your name and email. Tell git who you are (Fix), or set them in a terminal.",
            ));
        }
        let commands = command_lines(&plan);
        // An action that can replace work on a shared place asks you first.
        if risk == Risk::Danger {
            self.core
                .ask(Confirm {
                    title: "Git".to_owned(),
                    message: format!(
                        "{} in \"{}\"?\n\n{}\n\nThe shared place keeps this change. Undo cannot take it back from there.",
                        action.title, repo.name, plan.explain
                    ),
                    action: "Do it".to_owned(),
                })
                .await?;
        }

        let this = self.clone();
        let repo2 = repo.clone();
        let prefix = layout.as_ref().map(|l| l.prefix.clone()).unwrap_or_default();
        let whole = layout.as_ref().is_some_and(|l| l.prefix.is_empty());
        let work = async move {
            let git = this;
            let repo = repo2;
            let snapshot = if action.snapshot && whole { Some(git.take_snapshot(&repo, action.title).await?) } else { None };
            let (cancel, _tracked) = git.track(&repo.id);
            let mut output = String::new();
            let mut ok = true;
            for step in &plan.steps {
                if step.args.first().map(String::as_str) == Some("commit") {
                    git.refuse_staged(&repo.root, &prefix).await?;
                    // The commit guard: a secret, a large file or a conflict marker stops the save.
                    git.refuse_blocked_commit(&repo.root).await?;
                }
                let mut env: Vec<(String, String)> = Vec::new();
                if let Some(w) = &who {
                    for (k, v) in [("GIT_AUTHOR_NAME", &w.name), ("GIT_AUTHOR_EMAIL", &w.email), ("GIT_COMMITTER_NAME", &w.name), ("GIT_COMMITTER_EMAIL", &w.email)] {
                        env.push((k.to_owned(), v.clone()));
                    }
                }
                env.extend(step.env.iter().cloned());
                let mut opts = RunOpts::default().mode(mode).envs(env).max(4 * 1024 * 1024).truncated().timeout_secs(if step.network { 600 } else { 180 });
                opts.network = step.network;
                opts.input = step.input.as_ref().map(|t| t.as_bytes().to_vec());
                if mode == Mode::Full || step.network {
                    opts.cancel = Some(cancel.clone());
                    // Its own process group: a stop reaches the programs of git too (hooks, helpers).
                    opts.group = true;
                }
                let r = git.run(&repo.root, &step.args, opts).await?;
                output.push_str(&r.both());
                if !r.ok() && !step.optional {
                    ok = false;
                    break;
                }
            }
            let output = tail(&mask(output.trim()), MAX_OUTPUT);
            if !writes {
                return Ok(RunResult {
                    ok,
                    action_id: action.id.to_owned(),
                    title: action.title.to_owned(),
                    summary: if ok { plan.explain.clone() } else { "Git stopped. Read its output.".to_owned() },
                    output,
                    commands,
                    history_id: None,
                    undo: false,
                    missing: Vec::new(),
                });
            }
            let summary = if ok { plan.explain.clone() } else { "Git stopped. Read its output.".to_owned() };
            let row = Row {
                id: new_id("ga"),
                action: action.id.to_owned(),
                title: action.title.to_owned(),
                ok,
                summary: summary.clone(),
                output: tail(&output, 20_000),
                commands: commands.clone(),
                snapshot: snapshot.as_ref().map(|s| s.id.clone()),
                undone_at: None,
                created_at: now_iso(),
            };
            let history_id = row.id.clone();
            git.record(&repo, row).await?;
            git.changed_all(&repo, action.id);
            Ok(RunResult {
                ok,
                action_id: action.id.to_owned(),
                title: action.title.to_owned(),
                summary,
                output,
                commands,
                history_id: Some(history_id),
                undo: snapshot.is_some(),
                missing: snapshot.map(|s| s.missing).unwrap_or_default(),
            })
        };
        if writes { self.serial(&repo.id, work).await } else { work.await }
    }

    /// Undo: bring the repo back to how it was before an action (the last one by default).
    pub(crate) async fn undo_action(self: &Arc<Self>, repo: &Repo, id: Option<&str>) -> Result<RunResult> {
        self.core.require(&repo.id, Scope::Write)?;
        self.require_whole_repo(&repo.root, "Undo").await?;
        let rows = self.history(&repo.id)?;
        let row = match id {
            Some(id) => rows.iter().find(|r| r.id == id),
            None => rows.iter().find(|r| r.snapshot.is_some() && r.undone_at.is_none()),
        };
        let Some(row) = row.filter(|r| r.snapshot.is_some() && r.undone_at.is_none()).cloned() else {
            return Err(EngineError::not_found("Nothing to undo here."));
        };
        let snap = self.read_snapshot(&repo.id, row.snapshot.as_deref().unwrap_or(""))?;
        let this = self.clone();
        let repo2 = repo.clone();
        self.serial(&repo.id, async move {
            let (removed, written) = this.restore_snapshot(&repo2, &snap).await?;
            this.mark_undone(&repo2.id, &row.id, &now_iso())?;
            this.changed_all(&repo2, "undo");
            let moved = if written + removed > 0 { format!(" {written} files came back, and {removed} files went to the trash.") } else { String::new() };
            let missing = if snap.missing.is_empty() { String::new() } else { format!(" The snapshot did not have {}.", snap.missing.join(" and ")) };
            Ok(RunResult {
                ok: true,
                action_id: "undo.last-action".to_owned(),
                title: format!("Undo: {}", row.title),
                summary: format!("The repo is as it was before \"{}\".{moved}{missing}", row.title),
                output: String::new(),
                commands: Vec::new(),
                history_id: Some(row.id.clone()),
                undo: false,
                missing: snap.missing.clone(),
            })
        })
        .await
    }

    /// Stop saving a file or a folder: a line in .gitignore, and git forgets the path.
    async fn ignore_action(self: &Arc<Self>, repo: &Repo, values: &Values) -> Result<RunResult> {
        self.core.require(&repo.id, Scope::Write)?;
        let raw = match values.get("path") {
            Some(Value::Str(p)) => p.trim().to_owned(),
            _ => String::new(),
        };
        let path = raw.trim_start_matches('/').to_owned();
        let bare = path.trim_end_matches('/').to_owned();
        if !is_repo_path(&bare) {
            return Err(EngineError::invalid("Give a path in this repo.").with_details(serde_json::json!({ "field": "path" })));
        }
        self.require_whole_repo(&repo.root, "A change of .gitignore").await?;
        let abs = crate::resolve(&repo.root, &bare)?;
        let folder = path.ends_with('/') || abs.is_dir();
        let line = format!("/{bare}{}", if folder { "/" } else { "" });
        let this = self.clone();
        let repo2 = repo.clone();
        self.serial(&repo.id, async move {
            let git = this;
            let repo = repo2;
            let snap = git.take_snapshot(&repo, "Stop saving a file or a folder").await?;
            let file = repo.root.join(".gitignore");
            let (before, mode) = {
                let f = file.clone();
                tokio::task::spawn_blocking(move || -> Result<(String, u32)> {
                    use std::os::unix::fs::PermissionsExt;
                    match std::fs::symlink_metadata(&f) {
                        Ok(m) if m.is_file() => {
                            if m.len() > 1024 * 1024 {
                                return Err(EngineError::limit(".gitignore is too large."));
                            }
                            Ok((String::from_utf8_lossy(&std::fs::read(&f)?).into_owned(), m.permissions().mode() & 0o7777))
                        }
                        Ok(_) => Err(EngineError::conflict(".gitignore is not a file.")),
                        Err(_) => Ok((String::new(), 0o644)),
                    }
                })
                .await
                .map_err(|_| EngineError::internal("The read of .gitignore stopped."))??
            };
            let has = before.lines().any(|l| l.trim() == line || l.trim() == &line[1..]);
            let mut output = String::new();
            if !has {
                let content = format!("{before}{}{line}\n", if before.is_empty() || before.ends_with('\n') { "" } else { "\n" });
                let f = file.clone();
                tokio::task::spawn_blocking(move || enigma_core::store::write_atomic(&f, content.as_bytes(), mode))
                    .await
                    .map_err(|_| EngineError::internal("The write of .gitignore stopped."))??;
                output.push_str(&format!("Added \"{line}\" to .gitignore.\n"));
            }
            let tracked = git.run(&repo.root, &av!["ls-files", "-z", "--", &bare], RunOpts::default()).await?;
            if !tracked.stdout.is_empty() {
                let r = git.run(&repo.root, &av!["rm", "-r", "--cached", "-q", "--", &bare], RunOpts::default()).await?;
                output.push_str(&r.both());
                if !r.ok() {
                    return Err(EngineError::invalid(format!("git rm failed: {}", r.why(300))));
                }
            }
            let title = "Stop saving a file or a folder";
            let summary = format!("Git does not save \"{bare}\" now. The files stay on disk.");
            let commands = vec![format!("echo '{line}' >> .gitignore"), format!("git rm -r --cached -- {bare}")];
            let row = Row {
                id: new_id("ga"),
                action: "tidy.ignore".to_owned(),
                title: title.to_owned(),
                ok: true,
                summary: summary.clone(),
                output: output.trim().to_owned(),
                commands: commands.clone(),
                snapshot: Some(snap.id.clone()),
                undone_at: None,
                created_at: now_iso(),
            };
            let id = row.id.clone();
            git.record(&repo, row).await?;
            git.changed_all(&repo, "ignore");
            Ok(RunResult {
                ok: true,
                action_id: "tidy.ignore".to_owned(),
                title: title.to_owned(),
                summary,
                output: output.trim().to_owned(),
                commands,
                history_id: Some(id),
                undo: true,
                missing: snap.missing,
            })
        })
        .await
    }
}
