//! A copy for a file that a git action throws away. A discard of changes, an
//! Undo that removes a new file: the file goes here first, in
//! `<data>/trash/<repo>/<time>/<path>`, a folder that only your user can open.

use enigma_core::store::{make_private_dir, random_bytes};
use enigma_core::{Core, EngineError, Result};
use std::path::{Path, PathBuf};

/// A name for one action: the time and a few random letters.
pub fn stamp() -> String {
    let ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis());
    let r: [u8; 3] = random_bytes();
    format!("{ms}-{:02x}{:02x}{:02x}", r[0], r[1], r[2])
}

fn place(core: &Core, repo_id: &str, stamp: &str, rel: &str) -> Result<PathBuf> {
    let base = core.data_dir.join("trash");
    make_private_dir(&base)?;
    let repo = base.join(repo_id);
    make_private_dir(&repo)?;
    let one = repo.join(stamp);
    make_private_dir(&one)?;
    let dest = one.join(rel);
    if let Some(parent) = dest.parent() {
        make_private_dir(parent)?;
    }
    Ok(dest)
}

/// Copy a file of the repo to the trash. A link, a folder or a missing file has no copy.
pub fn keep_copy(core: &Core, repo_id: &str, root: &Path, rel: &str, stamp: &str) -> Result<bool> {
    let src = root.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&src) else { return Ok(false) };
    if !meta.is_file() {
        return Ok(false);
    }
    let dest = place(core, repo_id, stamp, rel)?;
    std::fs::copy(&src, &dest).map_err(|e| EngineError::internal(format!("Moss could not keep a copy of \"{rel}\": {e}")))?;
    Ok(true)
}

/// Move a file of the repo to the trash, and take it out of the repo. A folder stays.
pub fn remove(core: &Core, repo_id: &str, root: &Path, rel: &str, stamp: &str) -> Result<bool> {
    let src = root.join(rel);
    let Ok(meta) = std::fs::symlink_metadata(&src) else { return Ok(false) };
    if meta.is_dir() {
        return Ok(false);
    }
    if meta.is_file() {
        let dest = place(core, repo_id, stamp, rel)?;
        if std::fs::rename(&src, &dest).is_err() {
            std::fs::copy(&src, &dest).map_err(|e| EngineError::internal(format!("Moss could not keep a copy of \"{rel}\": {e}")))?;
            std::fs::remove_file(&src)?;
        }
        return Ok(true);
    }
    // A link has no content to keep.
    std::fs::remove_file(&src)?;
    Ok(true)
}
