//! The Simple mode of the Git sheet (`gitx.*`): the actions of the catalog, Undo,
//! the conflict helper and a clone. It is the Gitkit of Rumi.

mod catalog;
pub mod clone;
mod conflicts;
mod facts;
mod history;
mod progress;
mod run;
mod snapshot;
mod types;

use crate::rules::check_path_for_save;
use crate::runner::RunOpts;
use crate::{Git, av, resolve};
use conflicts::{Choice, conflict_blocks, resolve_text};
use enigma_core::{Ctx, EngineError, Registry, Result};
use ring::digest;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use types::Values;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RunArgs {
    repo_id: String,
    action: String,
    values: Values,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UndoArgs {
    repo_id: String,
    #[serde(default)]
    id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ConflictsArgs {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ResolveArgs {
    repo_id: String,
    path: String,
    #[serde(default)]
    sha: Option<String>,
    #[serde(default)]
    choices: Option<Vec<Choice>>,
    #[serde(default)]
    whole: Option<String>,
}

fn sha256_hex(bytes: &[u8]) -> String {
    digest::digest(&digest::SHA256, bytes).as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// A value of the Simple mode: the names of the fields are letters, the texts are short.
fn check_values_shape(v: &Values) -> Result<()> {
    for (k, value) in v {
        if k.is_empty() || k.len() > 32 || !k.bytes().all(|b| b.is_ascii_alphabetic()) {
            return Err(EngineError::invalid("The name of a value has 1 to 32 letters."));
        }
        match value {
            types::Value::Str(t) if t.chars().count() > 20_000 => return Err(EngineError::invalid("A value is too long.")),
            types::Value::List(l) if l.len() > 1000 || l.iter().any(|p| p.chars().count() > 4096) => {
                return Err(EngineError::invalid("A list has 1000 items at most, of 4096 characters."));
            }
            _ => {}
        }
    }
    Ok(())
}

pub fn register(r: &mut Registry, git: &Arc<Git>) {
    let g = git.clone();
    r.add("gitx.run", move |_ctx: Ctx, a: RunArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            let id_ok = a.action.split_once('.').is_some_and(|(x, y)| {
                !x.is_empty()
                    && x.bytes().all(|b| b.is_ascii_lowercase())
                    && !y.is_empty()
                    && y.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            });
            if !id_ok {
                return Err(EngineError::invalid("An action id looks like \"share.send\"."));
            }
            check_values_shape(&a.values)?;
            g.run_action(&repo, &a.action, a.values).await
        }
    });

    let g = git.clone();
    r.add("gitx.undo", move |_ctx: Ctx, a: UndoArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            if a.id.as_ref().is_some_and(|i| i.is_empty() || i.len() > 64) {
                return Err(EngineError::invalid("An id has 1 to 64 characters."));
            }
            g.undo_action(&repo, a.id.as_deref()).await
        }
    });

    let g = git.clone();
    r.add("gitx.conflicts", move |_ctx: Ctx, a: ConflictsArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo(&a.repo_id)?;
            let status = g.status(&repo.root, 5000, false).await?;
            let mut files: Vec<Value> = Vec::new();
            for e in status.entries.iter().filter(|e| e.kind == crate::driver::Kind::Conflict).take(50) {
                let file = repo.root.join(&e.path);
                let path = e.path.clone();
                let read = tokio::task::spawn_blocking(move || -> std::io::Result<Option<Vec<u8>>> {
                    let meta = std::fs::metadata(&file)?;
                    if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
                        return Ok(None);
                    }
                    std::fs::read(&file).map(Some)
                })
                .await
                .map_err(|_| EngineError::internal("The read of a file stopped."))?;
                match read {
                    Ok(Some(bytes)) => {
                        let sha = sha256_hex(&bytes);
                        match String::from_utf8(bytes) {
                            Ok(text) => {
                                let blocks = conflict_blocks(&text);
                                let note = blocks.is_empty().then_some("Git shows no conflict block in this file. Choose a whole version.");
                                files.push(json!({ "path": path, "sha": sha, "blocks": blocks, "note": note }));
                            }
                            Err(_) => files.push(json!({ "path": path, "sha": sha, "blocks": [], "note": "This file is not text. Choose a whole version." })),
                        }
                    }
                    Ok(None) => files.push(json!({ "path": path, "sha": Value::Null, "blocks": [], "note": "This file is too large to show here. Choose a whole version." })),
                    Err(_) => files.push(json!({ "path": path, "sha": Value::Null, "blocks": [], "note": "One side deleted this file. Keep your version or their version." })),
                }
            }
            Ok(json!({ "files": files }))
        }
    });

    let g = git.clone();
    r.add("gitx.resolve", move |_ctx: Ctx, a: ResolveArgs| {
        let g = g.clone();
        async move {
            let repo = g.repo_for_change(&a.repo_id)?;
            if a.path.is_empty() || a.path.chars().count() > 4096 {
                return Err(EngineError::invalid("A path has 1 to 4096 characters."));
            }
            if a.sha.as_ref().is_some_and(|s| s.len() != 64 || !s.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))) {
                return Err(EngineError::invalid("A sha is 64 hex characters."));
            }
            if a.choices.as_ref().is_some_and(|c| c.len() > 500) {
                return Err(EngineError::invalid("A file has 500 conflict blocks at most."));
            }
            if a.whole.as_deref().is_some_and(|w| w != "ours" && w != "theirs") {
                return Err(EngineError::invalid("A whole version is \"ours\" or \"theirs\"."));
            }
            // The fixed file goes into the next save: a secret file does not.
            let path = check_path_for_save(&a.path)?;
            let abs = resolve(&repo.root, &path)?;
            let status = g.status(&repo.root, 5000, false).await?;
            if !status.entries.iter().any(|e| e.kind == crate::driver::Kind::Conflict && e.path == path) {
                return Err(EngineError::invalid("This file has no conflict now."));
            }
            g.serial(&repo.id, async {
                if let Some(whole) = &a.whole {
                    let r = g.run(&repo.root, &av!["checkout", format!("--{whole}"), "--", &path], RunOpts::default()).await?;
                    if !r.ok() {
                        // One side deleted the file: that side wins with a remove.
                        let rm = g.run(&repo.root, &av!["rm", "-q", "--", &path], RunOpts::default()).await?;
                        if !rm.ok() {
                            return Err(EngineError::invalid(format!("git could not take this version: {}", r.why(300))));
                        }
                        return Ok(());
                    }
                } else {
                    let Some(choices) = &a.choices else { return Err(EngineError::invalid("Choose a version for each block.")) };
                    let (file, expected) = (abs.clone(), a.sha.clone());
                    let text = tokio::task::spawn_blocking(move || -> Result<(String, u32)> {
                        use std::os::unix::fs::PermissionsExt;
                        let meta = std::fs::metadata(&file)?;
                        if !meta.is_file() || meta.len() > 2 * 1024 * 1024 {
                            return Err(EngineError::limit("This file is too large to fix block by block."));
                        }
                        let bytes = std::fs::read(&file)?;
                        let text = String::from_utf8(bytes.clone()).map_err(|_| EngineError::invalid("This file is not text."))?;
                        if expected.as_deref().is_some_and(|s| s != sha256_hex(&bytes)) {
                            return Err(EngineError::conflict("The file changed after you opened it. Look at it again."));
                        }
                        Ok((text, meta.permissions().mode() & 0o7777))
                    })
                    .await
                    .map_err(|_| EngineError::internal("The read of a file stopped."))??;
                    let fixed = resolve_text(&text.0, choices).map_err(EngineError::invalid)?;
                    let (file, mode) = (abs.clone(), text.1);
                    tokio::task::spawn_blocking(move || enigma_core::store::write_atomic(&file, fixed.as_bytes(), mode))
                        .await
                        .map_err(|_| EngineError::internal("The write of a file stopped."))??;
                }
                let add = g.run(&repo.root, &av!["add", "--", &path], RunOpts::default()).await?;
                if !add.ok() {
                    return Err(EngineError::invalid(format!("git add failed: {}", add.why(300))));
                }
                Ok(())
            })
            .await?;
            g.forget(&repo.root);
            g.changed(&repo.id, "resolve", std::slice::from_ref(&path), true);
            let after = g.status(&repo.root, 5000, false).await?;
            let left = after.entries.iter().filter(|e| e.kind == crate::driver::Kind::Conflict).count();
            Ok(json!({ "resolved": true, "left": left }))
        }
    });

    clone::register(r, git);
}
