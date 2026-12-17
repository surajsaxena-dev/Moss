//! `repo.create`: make a new project. It asks in a native dialog. Then git makes
//! the folder and its repo on the branch "main", Enigma writes the starter
//! files, and the folder opens as a project of Moss.
//!
//! The new project has no consent yet: changes need the consent "write", as
//! always. The starter files are not changes of an open project: you confirmed
//! them in the dialog, with their number and their first names.

use crate::kit::clone::check_new_folder;
use crate::rules::{check_path_for_save, fold_name, is_folder_name};
use crate::runner::RunOpts;
use crate::{Git, av};
use enigma_core::{Confirm, Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The limits of the starter files of a new project.
pub const MAX_FILES: usize = 40;
pub const MAX_BYTES: usize = 512 * 1024;

#[derive(Deserialize, Clone, Debug)]
#[serde(deny_unknown_fields)]
struct StarterFile {
    path: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CreateArgs {
    parent: String,
    name: String,
    #[serde(default)]
    files: Option<Vec<StarterFile>>,
}

/// A path of a starter file: relative, with "/", letters, digits and `. _ @ + -`. Dot files are fine.
fn starter_path_ok(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 200
        && path.split('/').all(|p| {
            !p.is_empty() && p != "." && p != ".." && p.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'@' | b'+' | b'-'))
        })
}

/// Check the starter files before the dialog: safe paths, no secret file, no
/// path in the git folder, no two files with one path (also in another case),
/// no file where another file needs a folder, and the limits.
fn check_starter_files(files: &[StarterFile]) -> Result<Vec<StarterFile>> {
    if files.len() > MAX_FILES {
        return Err(EngineError::limit(format!("A new project can have {MAX_FILES} starter files at most.")));
    }
    let mut bytes = 0usize;
    let mut out: Vec<StarterFile> = Vec::new();
    let mut seen: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for f in files {
        if f.text.len() > MAX_BYTES {
            return Err(EngineError::limit("A starter file can have 512 KB at most."));
        }
        if !starter_path_ok(&f.path) {
            return Err(EngineError::invalid("Use letters, digits and . _ @ + - in the path of a starter file."));
        }
        // The same checks as each change of a repo: no git folder, no secret file.
        let path = check_path_for_save(&f.path)?;
        bytes += f.text.len();
        let key = path.split('/').map(fold_name).collect::<Vec<_>>().join("/");
        if seen.contains_key(&key) {
            return Err(EngineError::invalid(format!("Two starter files have the path \"{path}\".")));
        }
        seen.insert(key, path.clone());
        out.push(StarterFile { path, text: f.text.clone() });
    }
    if bytes > MAX_BYTES {
        return Err(EngineError::limit("The starter files can have 512 KB in all."));
    }
    for key in seen.keys() {
        let parts: Vec<&str> = key.split('/').collect();
        for i in 1..parts.len() {
            if let Some(file) = seen.get(&parts[..i].join("/")) {
                return Err(EngineError::invalid(format!("\"{file}\" is a starter file, so it cannot be a folder too.")));
            }
        }
    }
    Ok(out)
}

/// The dialog line about the starter files: their number and the first names.
fn starter_words(files: &[StarterFile]) -> String {
    if files.is_empty() {
        return "with no starter files".to_owned();
    }
    let names: Vec<String> = files
        .iter()
        .take(5)
        .map(|f| if f.path.chars().count() > 60 { format!("{}…", f.path.chars().take(57).collect::<String>()) } else { f.path.clone() })
        .collect();
    let more = if files.len() > 5 { format!(" and {} more", files.len() - 5) } else { String::new() };
    format!("with {} starter {} ({}{more})", files.len(), if files.len() == 1 { "file" } else { "files" }, names.join(", "))
}

/// Write the starter files into the new folder. A file is new: nothing is replaced.
fn write_starters(dest: &Path, files: &[StarterFile]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    for f in files {
        let file: PathBuf = dest.join(&f.path);
        if let Some(parent) = file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        // The path was checked: the folder is new, and each folder here is one that Enigma made.
        let canon_parent = file.parent().map(std::fs::canonicalize).transpose()?;
        if canon_parent.as_ref().is_some_and(|p| !p.starts_with(dest)) {
            return Err(EngineError::path("A starter file leaves the new folder."));
        }
        let mut out = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&file)?;
        out.write_all(f.text.as_bytes())?;
    }
    Ok(())
}

pub fn register(r: &mut Registry, git: &Arc<Git>) {
    let g = git.clone();
    r.add("repo.create", move |ctx: Ctx, a: CreateArgs| {
        let g = g.clone();
        async move {
            if a.parent.is_empty() || a.parent.chars().count() > 4096 || a.name.is_empty() || a.name.chars().count() > 100 {
                return Err(EngineError::invalid("The folder has 1 to 4096 characters, and the name 1 to 100."));
            }
            if !is_folder_name(&a.name) {
                return Err(EngineError::invalid("Give a folder name with letters, digits, \".\", \"-\" or \"_\"."));
            }
            // The checks run before the dialog too, so a bad request never asks you.
            let dest = check_new_folder(&g, &a.parent, &a.name)?;
            let files = check_starter_files(a.files.as_deref().unwrap_or(&[]))?;
            let parent = dest.parent().map(Path::to_path_buf).ok_or_else(|| EngineError::path("The new folder has no parent."))?;
            ctx.core
                .ask(Confirm {
                    title: "Make a new project".to_owned(),
                    message: format!(
                        "Make a new project \"{}\" in\n\n{}\n\n{}? Git starts a repo on the branch \"main\" there, and Moss opens it.",
                        a.name,
                        parent.display(),
                        starter_words(&files)
                    ),
                    action: "Make it".to_owned(),
                })
                .await?;
            // All checks again: the disk can change while the dialog is open.
            let dest = check_new_folder(&g, &a.parent, &a.name)?;
            let files = check_starter_files(&files)?;
            // Git makes the folder and the repo.
            let init = g.run(&parent, &av!["init", "-q", "-b", "main", "--", dest.to_string_lossy()], RunOpts::default().timeout_secs(30)).await?;
            if !init.ok() {
                let why: String = init.why(2000);
                return Err(EngineError::unavailable("git could not make the repo.").with_details(json!({ "output": why })));
            }
            // The new folder must be the folder that the checks saw: a real folder, not a link.
            let real = std::fs::symlink_metadata(&dest).ok().filter(|m| m.is_dir() && !m.file_type().is_symlink()).and_then(|_| std::fs::canonicalize(&dest).ok());
            if real.as_deref() != Some(dest.as_path()) {
                return Err(EngineError::conflict("The new folder changed on the disk. Moss stopped."));
            }
            let (to_write, to) = (files.clone(), dest.clone());
            let written = tokio::task::spawn_blocking(move || write_starters(&to, &to_write))
                .await
                .map_err(|_| EngineError::internal("The write of the starter files stopped."))?;
            // The folder is on the disk, so it is in the list, also when a starter file failed.
            let (repo, created) = enigma_core::sys::open_folder(&g.core, &dest)?;
            if !created {
                return Err(EngineError::conflict("Moss has a project in this folder already."));
            }
            g.changed(&repo.id, "init", &[], false);
            written?;
            Ok(json!({ "repo": repo.out() }))
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str) -> StarterFile {
        StarterFile { path: path.to_owned(), text: "x".to_owned() }
    }

    #[test]
    fn starter_files_are_checked() {
        assert_eq!(check_starter_files(&[file("src/app.ts"), file(".gitignore")]).unwrap().len(), 2);
        for bad in ["../x", ".git/config", "a//b", "/etc/x", "a b", ".env", "a\\b", ""] {
            assert!(check_starter_files(&[file(bad)]).is_err(), "{bad}");
        }
        assert_eq!(check_starter_files(&[file("A.txt"), file("a.TXT")]).unwrap_err().code, "E_INVALID");
        assert_eq!(check_starter_files(&[file("a"), file("a/b")]).unwrap_err().code, "E_INVALID");
        let many: Vec<StarterFile> = (0..41).map(|i| file(&format!("f{i}"))).collect();
        assert_eq!(check_starter_files(&many).unwrap_err().code, "E_LIMIT");
        assert_eq!(check_starter_files(&[StarterFile { path: "a".into(), text: "x".repeat(MAX_BYTES + 1) }]).unwrap_err().code, "E_LIMIT");
        assert!(starter_words(&[file("a"), file("b")]).contains("2 starter files (a, b)"));
    }
}
