//! `gitx.clone` and `clone.stop`: get a copy of a project from an address into
//! a new folder, and open it in Moss.
//!
//! - It asks you in a native dialog first (the address and the new folder).
//! - Git connects with your own git config: your credential helper and your ssh
//!   keys. No hook runs: the folder has no consent yet.
//! - With a progressId, the progress comes as `clone.progress` events (masked,
//!   at most 5 in each second), and `clone.stop` can stop the clone. Git removes
//!   its unfinished folder; Enigma removes it when git could not.

use super::progress::{CloneProgress, Phase, final_lines};
use crate::rules::{is_folder_name, is_progress_id, is_remote_url, show_url};
use crate::runner::{RunOpts, mask};
use crate::{Git, av};
use enigma_core::{Confirm, Ctx, EngineError, Result};
use serde::Deserialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, SystemTime};
use tokio::sync::watch;

/// A clone that runs now, with a progressId: `clone.stop` can stop it.
pub struct Running {
    owner: u64,
    progress_id: String,
    stop: watch::Sender<bool>,
    /// Turns true when the clone ended, after the removal of an unfinished folder.
    ended: watch::Receiver<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CloneArgs {
    url: String,
    parent: String,
    name: String,
    #[serde(default)]
    progress_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StopArgs {
    progress_id: String,
}

/// Folders of the system that never hold a new project.
const SYSTEM_ROOTS: &[&str] = &[
    "/", "/System", "/Library", "/Applications", "/Users", "/Volumes", "/bin", "/sbin", "/usr", "/etc", "/var", "/private", "/private/etc", "/private/var", "/opt",
    "/dev", "/cores", "/home", "/root",
];

/// Check the folder of a new project (a clone, or `repo.create`), and give its path. Nothing changes.
pub fn check_new_folder(git: &Git, parent: &str, name: &str) -> Result<PathBuf> {
    if !Path::new(parent).is_absolute() {
        return Err(EngineError::path("Give the full path of the folder."));
    }
    let real = std::fs::canonicalize(parent).map_err(|_| EngineError::not_found("The folder does not exist."))?;
    if !real.is_dir() {
        return Err(EngineError::path("The path is not a folder."));
    }
    if !is_folder_name(name) {
        return Err(EngineError::invalid("Give a folder name with letters, digits, \".\", \"-\" or \"_\"."));
    }
    let dest = real.join(name);
    if std::fs::symlink_metadata(&dest).is_ok() {
        return Err(EngineError::conflict("A file or folder has this name there now."));
    }
    if SYSTEM_ROOTS.iter().any(|r| Path::new(r) == real) {
        return Err(EngineError::path("Moss does not put a project in a system folder."));
    }
    let home = std::fs::canonicalize(&git.home).unwrap_or_else(|_| git.home.clone());
    if let Ok(inside) = dest.strip_prefix(&home)
        && inside.components().any(|c| c.as_os_str().to_string_lossy().starts_with('.'))
    {
        return Err(EngineError::path("Moss does not put a project in a hidden folder."));
    }
    let data = &git.core.data_dir;
    if dest.starts_with(data) || data.starts_with(&dest) {
        return Err(EngineError::path("Moss does not put a project in its own data folder."));
    }
    for other in git.core.repos.list() {
        if dest.starts_with(&other.root) || other.root.starts_with(&dest) {
            return Err(EngineError::conflict(format!("This folder is in the open project \"{}\".", other.name)));
        }
    }
    Ok(dest)
}

/// After a clone that did not finish: git removes its folder on a stop or a
/// failure. When git could not (for example after SIGKILL), this does it. The
/// folder did not exist before the clone (the checks before git said so), so
/// nothing from before goes away. A folder that is older than the clone stays too.
fn sweep_clone(dest: &Path, started: SystemTime) {
    let Ok(meta) = std::fs::symlink_metadata(dest) else { return };
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return;
    }
    if let Ok(born) = meta.created()
        && born + Duration::from_secs(2) < started
    {
        return;
    }
    let _ = std::fs::remove_dir_all(dest);
}

impl Git {
    /// A screen connection ended: its clones stop.
    pub(crate) fn stop_clones_of(&self, conn: u64) {
        for c in self.clones.lock().unwrap_or_else(|e| e.into_inner()).iter().filter(|c| c.owner == conn) {
            let _ = c.stop.send(true);
        }
    }
}

pub fn register(r: &mut enigma_core::Registry, git: &Arc<Git>) {
    let g = git.clone();
    r.add("gitx.clone", move |ctx: Ctx, a: CloneArgs| {
        let g = g.clone();
        async move { clone(&g, &ctx, a).await }
    });

    let g = git.clone();
    r.add("clone.stop", move |ctx: Ctx, a: StopArgs| {
        let g = g.clone();
        async move {
            if !is_progress_id(&a.progress_id) {
                return Err(EngineError::invalid("A progressId has 1 to 64 small letters, digits and \"-\"."));
            }
            // Only the clones of the caller: a stop of your own clone needs no dialog.
            let mine: Vec<(watch::Sender<bool>, watch::Receiver<bool>)> = g
                .clones
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .iter()
                .filter(|c| c.progress_id == a.progress_id && c.owner == ctx.conn.id)
                .map(|c| (c.stop.clone(), c.ended.clone()))
                .collect();
            for (stop, _) in &mine {
                let _ = stop.send(true);
            }
            // The answer comes when the clone ended and its folder is gone (at most 20 s).
            for (_, mut ended) in mine.clone() {
                let _ = tokio::time::timeout(Duration::from_secs(20), ended.wait_for(|v| *v)).await;
            }
            Ok(json!({ "stopped": !mine.is_empty() }))
        }
    });
}

async fn clone(g: &Arc<Git>, ctx: &Ctx, a: CloneArgs) -> Result<serde_json::Value> {
    if a.url.is_empty() || a.url.chars().count() > 2000 || a.parent.is_empty() || a.parent.chars().count() > 4096 || a.name.is_empty() || a.name.chars().count() > 100 {
        return Err(EngineError::invalid("The address has 1 to 2000 characters, the folder 1 to 4096, and the name 1 to 100."));
    }
    if !is_remote_url(&a.url) {
        return Err(EngineError::invalid("This address is not a git address that Moss allows."));
    }
    if !is_folder_name(&a.name) {
        return Err(EngineError::invalid("Give a folder name with letters, digits, \".\", \"-\" or \"_\"."));
    }
    if let Some(p) = &a.progress_id {
        if !is_progress_id(p) {
            return Err(EngineError::invalid("A progressId has 1 to 64 small letters, digits and \"-\"."));
        }
        if g.clones.lock().unwrap_or_else(|e| e.into_inner()).iter().any(|c| c.owner == ctx.conn.id && &c.progress_id == p) {
            return Err(EngineError::conflict("A clone with this progressId runs already."));
        }
    }
    // The checks of the new folder come before the dialog, so a bad folder never asks you.
    let dest = check_new_folder(g, &a.parent, &a.name)?;
    ctx.core
        .ask(Confirm {
            title: "Get a project".to_owned(),
            message: format!(
                "Copy the project\n\n{}\n\ninto the new folder\n\n{}\n\nand open it in Moss? Git connects to the address with your own git config.",
                show_url(&a.url),
                dest.display()
            ),
            action: "Get it".to_owned(),
        })
        .await?;
    // All checks again: the disk can change while the dialog is open.
    let dest = check_new_folder(g, &a.parent, &a.name)?;
    let parent = dest.parent().map(Path::to_path_buf).ok_or_else(|| EngineError::path("The new folder has no parent."))?;

    let (stop_tx, stop_rx) = watch::channel(false);
    let (ended_tx, ended_rx) = watch::channel(false);
    if let Some(p) = &a.progress_id {
        let mut clones = g.clones.lock().unwrap_or_else(|e| e.into_inner());
        if clones.iter().any(|c| c.owner == ctx.conn.id && &c.progress_id == p) {
            return Err(EngineError::conflict("A clone with this progressId runs already."));
        }
        clones.push(Running { owner: ctx.conn.id, progress_id: p.clone(), stop: stop_tx.clone(), ended: ended_rx });
    }
    let progress: Option<Arc<CloneProgress>> = a.progress_id.as_ref().map(|p| {
        let bus_core = ctx.core.clone();
        let (id, owner) = (p.clone(), ctx.conn.id);
        Arc::new(CloneProgress::new(move |step| {
            // Only the screen that started the clone gets its progress, as in Rumi.
            bus_core.bus.publish_to(
                "clone.progress",
                json!({ "progressId": id, "phase": step.phase, "percent": step.percent, "line": step.line }),
                &[owner],
            );
        }))
    });
    if let Some(p) = &progress {
        p.start();
    }
    let started = SystemTime::now();
    let mut end = Phase::Failed;
    let result = run_clone(g, &a, &parent, &dest, progress.clone(), stop_rx.clone(), started, &mut end).await;
    if let Some(p) = &progress {
        p.finish(end);
    }
    if let Some(id) = &a.progress_id {
        g.clones.lock().unwrap_or_else(|e| e.into_inner()).retain(|c| !(c.owner == ctx.conn.id && &c.progress_id == id));
    }
    let _ = ended_tx.send(true);
    result
}

#[allow(clippy::too_many_arguments)]
async fn run_clone(
    g: &Arc<Git>,
    a: &CloneArgs,
    parent: &Path,
    dest: &Path,
    progress: Option<Arc<CloneProgress>>,
    stop: watch::Receiver<bool>,
    started: SystemTime,
    end: &mut Phase,
) -> Result<serde_json::Value> {
    let mut args = av!["-c", "core.hooksPath=/dev/null", "clone"];
    if progress.is_some() {
        args.push("--progress".into());
    }
    args.extend(av!["--origin", "origin", "--", &a.url, dest.to_string_lossy()]);
    let mut opts = RunOpts::default().max(1024 * 1024).truncated().timeout_secs(15 * 60);
    opts.network = true;
    opts.group = true;
    opts.cancel = Some(stop.clone());
    if let Some(p) = progress {
        opts.on_stderr = Some(Arc::new(move |text: &str| p.write(text)));
    }
    let r = match g.run(parent, &args, opts).await {
        Ok(r) => r,
        Err(e) => {
            // A stop or the time limit can leave the folder (SIGKILL). Git cleans up after its own errors.
            if *stop.borrow() || e.code == "E_TIMEOUT" || e.code == "E_CANCELLED" {
                sweep_clone(dest, started);
            }
            if *stop.borrow() || e.code == "E_CANCELLED" {
                *end = Phase::Stopped;
                return Err(EngineError::new("E_CANCELLED", "The clone stopped. Its unfinished folder is gone."));
            }
            return Err(e);
        }
    };
    // Only the last state of each line: no progress updates in the output.
    let output = mask(final_lines(&r.both()).trim());
    if !r.ok() {
        sweep_clone(dest, started);
        if *stop.borrow() {
            *end = Phase::Stopped;
            return Err(EngineError::new("E_CANCELLED", "The clone stopped. Its unfinished folder is gone."));
        }
        return Err(EngineError::unavailable("git could not copy the project.").with_details(json!({ "output": output })));
    }
    let (repo, _) = enigma_core::sys::open_folder(&g.core, dest)?;
    *end = Phase::Done;
    let n = output.chars().count();
    Ok(json!({ "repo": repo.out(), "output": output.chars().skip(n.saturating_sub(20_000)).collect::<String>() }))
}
