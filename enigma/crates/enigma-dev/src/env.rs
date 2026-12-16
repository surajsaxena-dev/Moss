//! `dev.env`: the env doctor. It reads the files of a project, tells which tools the project needs,
//! finds the tools on this computer and checks their versions (`devtools/env.ts` and `dev.env` of
//! Rumi).
//!
//! - Moss downloads nothing and installs nothing. A fix is a command that you can run yourself. Moss
//!   never runs it.
//! - Moss runs only the version command of a tool. The command runs in the root folder `/` (not in
//!   the project), with no secrets in its environment and with the downloads of the tools turned off.
//! - Moss never reads a `.env` file. It looks only at the names of the files.
//! - Reading needs no consent. Nothing of the project runs: no script, no build.

pub mod report;
pub mod requirements;
pub mod tools;
pub mod types;
pub mod version;

#[cfg(test)]
mod tests;

use crate::util;
use enigma_core::{Core, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

pub use report::check_env;
pub use requirements::requirements_of;
pub use tools::{Runner, default_runner, find_tools};
pub use types::{CheckState, EnvCheck, EnvNote, EnvReport, NoteKind, NoteState, Requirement, ToolFound, ToolId};
pub use version::{parse_version, satisfies};

/// The files that the walk lists, at most (as Rumi's `files.list` of the doctor).
const MAX_FILES: usize = 30_000;
/// The most that the doctor reads of one file.
const MAX_READ: u64 = 512 * 1024;
/// The whole call.
const LIMIT: Duration = Duration::from_secs(60);

fn is_env_example(name: &str) -> bool {
    matches!(name, ".env.example" | ".env.sample" | ".env.template" | ".env.dist")
}

fn exists(path: &Path) -> bool {
    // Only the name: a link is there, and it is not followed.
    std::fs::symlink_metadata(path).is_ok()
}

/// Marker paths for the doctor: the folders and files that the walk does not list (node_modules, the
/// virtual environments, the .env files). Moss looks only at their names, never at the content of a
/// .env file.
fn markers(root: &Path, paths: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    if exists(&root.join("node_modules")) {
        out.push("node_modules/.moss".to_owned());
    }
    for v in [".venv", "venv"] {
        if exists(&root.join(v).join("pyvenv.cfg")) {
            out.push(format!("{v}/pyvenv.cfg"));
        }
    }
    let mut dirs: Vec<&str> = Vec::new();
    for p in paths {
        if is_env_example(requirements::base_of(p)) {
            let dir = requirements::dir_of(p);
            if !dirs.contains(&dir) {
                dirs.push(dir);
            }
        }
        if dirs.len() >= 5 {
            break;
        }
    }
    for d in dirs {
        for name in [".env", ".env.local"] {
            let rel = requirements::in_dir(d, name);
            if exists(&root.join(&rel)) {
                out.push(rel);
            }
        }
    }
    out
}

/// The report of a project folder. `dirs` are the folders to search for the tools, and `run` runs
/// their version commands.
pub async fn report_for(root: PathBuf, dirs: &[PathBuf], run: &Runner) -> Result<EnvReport> {
    let (paths, requirements, marks) = tokio::task::spawn_blocking(move || {
        let paths: Vec<String> = util::walk(&root, MAX_FILES).into_iter().map(|f| f.path).collect();
        let read = |path: &str| util::read_text(&root, path, MAX_READ);
        let requirements = requirements_of(&read, &paths);
        let marks = markers(&root, &paths);
        (paths, requirements, marks)
    })
    .await
    .map_err(|_| EngineError::internal("The env doctor stopped. Moss logged it."))?;
    let mut tools: Vec<ToolId> = Vec::new();
    for r in &requirements {
        if !tools.contains(&r.tool) {
            tools.push(r.tool);
        }
    }
    let found = find_tools(&tools, dirs, run).await;
    let mut all = paths;
    all.extend(marks);
    Ok(check_env(&requirements, &found, &all))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EnvArgs {
    repo_id: String,
}

/// Register the calls of this module: `dev.env`.
pub fn register(r: &mut Registry, core: &Arc<Core>) {
    register_with(r, core, None);
}

/// Like `register`, with the folders and the runner of the tools given (the tests give their own, so
/// they never depend on the tools of this computer).
pub(crate) fn register_with(r: &mut Registry, _core: &Arc<Core>, tools: Option<(Vec<PathBuf>, Runner)>) {
    let tools = tools.map(Arc::new);
    r.add("dev.env", move |ctx: enigma_core::Ctx, a: EnvArgs| {
        let tools = tools.clone();
        async move {
            let repo = util::repo_of(&ctx.core, &a.repo_id)?;
            let home = util::home_of(&ctx.core);
            let (dirs, run) = match &tools {
                Some(t) => (t.0.clone(), t.1.clone()),
                None => (util::search_path(&home), default_runner(home)),
            };
            match tokio::time::timeout(LIMIT, report_for(repo.root, &dirs, &run)).await {
                Ok(report) => Ok::<Value, EngineError>(json!({ "report": report? })),
                Err(_) => Err(EngineError::timeout("The env doctor took too long.")),
            }
        }
    });
}
