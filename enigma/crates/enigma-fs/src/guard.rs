//! Names and paths that the file calls check once more, beyond `enigma_core::paths`.
//!
//! A disk of a Mac does not see the case of a name (".GIT" opens ".git"), and
//! some disks ignore a few code points in a name. So each check compares
//! folded names, never the names as a screen wrote them. A name with other
//! than plain ASCII characters is also compared with the name that the disk
//! keeps (found through the inode), because some disks open one entry for
//! two spellings of a name.

use enigma_core::{EngineError, Result, paths};
use std::ffi::{OsStr, OsString};
use std::os::unix::fs::MetadataExt;
use std::path::{Component, Path, PathBuf};

/// Code points that the old file system of the Mac (HFS+) ignores in a name.
fn ignored(c: char) -> bool {
    matches!(c,
        '\u{200b}'..='\u{200f}'
        | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2064}'
        | '\u{206a}'..='\u{206f}'
        | '\u{feff}')
}

/// The form of a name that the checks compare: no ignored code points, lower
/// case after upper case ("ſ" gives "s", the Kelvin sign gives "k"), and no
/// dots or spaces at the end (Windows drops them).
pub fn fold(name: &str) -> String {
    let kept: String = name.chars().filter(|c| !ignored(*c)).collect();
    kept.to_uppercase().to_lowercase().trim_end_matches(['.', ' ']).to_owned()
}

/// True for the name of a git folder, in any spelling that a disk may open.
pub fn is_git_name(name: &str) -> bool {
    fold(name) == ".git"
}

/// True when one part of a path in the project is a git folder.
pub fn has_git_part(rel: &str) -> bool {
    rel.split('/').any(is_git_name)
}

/// The name of an entry of a folder as the disk keeps it.
fn disk_name(dir: &Path, name: &OsStr) -> OsString {
    let Ok(entries) = std::fs::read_dir(dir) else { return name.to_owned() };
    let mut names = Vec::new();
    for entry in entries.flatten() {
        if entry.file_name() == name {
            return name.to_owned();
        }
        names.push(entry.file_name());
    }
    let Ok(target) = std::fs::symlink_metadata(dir.join(name)) else { return name.to_owned() };
    for n in names {
        if let Ok(m) = std::fs::symlink_metadata(dir.join(&n))
            && m.ino() == target.ino()
            && m.dev() == target.dev()
        {
            return n;
        }
    }
    name.to_owned()
}

/// True when a part of an existing path, as the disk keeps its name, is a git
/// folder. Only a part with other than ASCII characters needs the disk: the
/// fold covers each plain ASCII name.
pub fn disk_git(root: &Path, abs: &Path) -> bool {
    let Ok(rel) = abs.strip_prefix(root) else { return false };
    let mut dir = root.to_path_buf();
    for part in rel.components() {
        let Component::Normal(name) = part else { continue };
        if !name.to_string_lossy().is_ascii() && is_git_name(&disk_name(&dir, name).to_string_lossy()) {
            return true;
        }
        dir.push(name);
    }
    false
}

pub fn git_refused() -> EngineError {
    EngineError::path("Moss changes the git folder only through Git.")
}

pub fn git_unread() -> EngineError {
    EngineError::path("Moss opens the git folder only through Git.")
}

fn outside() -> EngineError {
    EngineError::path("A symlink points outside the project. Moss does not follow it.")
}

/// A real path (after links) that must stay in the project and out of the git folder.
pub fn check_real(root: &Path, real: &Path) -> Result<()> {
    let Some(rel) = paths::rel_of(root, real) else { return Err(outside()) };
    if has_git_part(&rel) || disk_git(root, real) {
        return Err(git_refused());
    }
    Ok(())
}

/// The path on the disk of an existing entry (after links), for a read. The
/// git folder stays closed, and a link out of the project is refused.
pub fn existing(root: &Path, rel: &str) -> Result<PathBuf> {
    let joined = paths::resolve(root, rel)?;
    if has_git_part(rel) {
        return Err(git_unread());
    }
    let real = joined.canonicalize().map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => EngineError::denied("macOS did not allow it."),
        _ => EngineError::not_found("The path does not exist."),
    })?;
    let Some(real_rel) = paths::rel_of(root, &real) else { return Err(outside()) };
    if has_git_part(&real_rel) || disk_git(root, &real) {
        return Err(git_unread());
    }
    Ok(real)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn folds_names() {
        assert!(is_git_name(".git"));
        assert!(is_git_name(".GIT"));
        assert!(is_git_name(".g\u{200c}it"));
        assert!(is_git_name(".g\u{200b}it"));
        assert!(is_git_name(".git. "));
        // The fold is wide: the dotless i gives "i", as in Rumi. A refusal too many is safe.
        assert!(is_git_name(".gıt"));
        assert!(!is_git_name(".\u{212a}it"));
        assert!(!is_git_name(".github"));
        assert!(!is_git_name("git"));
        assert!(has_git_part("a/.GIT/config"));
        assert!(!has_git_part("a/.gitignore"));
    }

    #[test]
    fn disk_names_of_entries() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        // A plain ASCII name is covered by the fold alone.
        std::fs::create_dir(root.join(".git")).unwrap();
        assert!(!disk_git(&root, &root.join(".git")));
        assert!(!disk_git(&root, &root));
        std::fs::create_dir(root.join("é")).unwrap();
        assert!(!disk_git(&root, &root.join("é")));
        // A name with an ignored code point is read as the disk keeps it.
        std::fs::create_dir(root.join(".g\u{200b}it")).unwrap();
        assert!(disk_git(&root, &root.join(".g\u{200b}it")));
        assert!(disk_git(&root, &root.join(".g\u{200b}it").join("config")));
    }

    #[test]
    fn existing_refuses_git_and_links_out() {
        let dir = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/config"), "x").unwrap();
        std::fs::write(root.join("a.txt"), "x").unwrap();
        std::os::unix::fs::symlink(root.join(".git"), root.join("viaLink")).unwrap();
        std::os::unix::fs::symlink(out.path(), root.join("out")).unwrap();
        assert!(existing(&root, "a.txt").is_ok());
        assert_eq!(existing(&root, ".git/config").unwrap_err().code, "E_PATH");
        assert_eq!(existing(&root, ".GIT").unwrap_err().code, "E_PATH");
        assert_eq!(existing(&root, "viaLink/config").unwrap_err().code, "E_PATH");
        assert_eq!(existing(&root, "out").unwrap_err().code, "E_PATH");
        assert_eq!(existing(&root, "nope").unwrap_err().code, "E_NOT_FOUND");
    }
}
