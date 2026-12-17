//! Safe paths. The screens name a file by its path in a repo ("src/a.ts", or
//! "" for the root). Enigma turns it into a path on the disk only when it
//! stays inside the root of the repo, also through links.

use crate::error::{EngineError, Result};
use std::path::{Component, Path, PathBuf};

const MAX_PATH: usize = 4096;

/// The path on the disk of `rel` in the repo at `root`. The root must be canonical.
pub fn resolve(root: &Path, rel: &str) -> Result<PathBuf> {
    check_rel(rel)?;
    let joined = if rel.is_empty() { root.to_path_buf() } else { root.join(rel) };
    // The longest part of the path that exists must stay in the root, after its links.
    let mut existing = joined.as_path();
    loop {
        match existing.canonicalize() {
            Ok(real) => {
                if !real.starts_with(root) {
                    return Err(EngineError::path("The path leaves the folder of the project."));
                }
                break;
            }
            Err(_) => match existing.parent() {
                Some(parent) => existing = parent,
                None => return Err(EngineError::path("The path has no folder.")),
            },
        }
    }
    Ok(joined)
}

/// Check a path in a repo: relative, with "/", no "." or ".." part, no control character.
pub fn check_rel(rel: &str) -> Result<()> {
    if rel.len() > MAX_PATH {
        return Err(EngineError::path("The path is too long."));
    }
    if rel.is_empty() {
        return Ok(());
    }
    if rel.starts_with('/') || rel.contains('\\') || rel.chars().any(|c| c.is_control()) {
        return Err(EngineError::path("Use a path in the project, with \"/\"."));
    }
    for part in rel.split('/') {
        if part.is_empty() || part == "." || part == ".." {
            return Err(EngineError::path("A path has no empty, \".\" or \"..\" part."));
        }
    }
    for c in Path::new(rel).components() {
        if !matches!(c, Component::Normal(_)) {
            return Err(EngineError::path("Use a path in the project."));
        }
    }
    Ok(())
}

/// The path in the repo of a path on the disk, with "/", or None outside the repo.
pub fn rel_of(root: &Path, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(root).ok()?;
    let parts: Vec<String> = rel
        .components()
        .map(|c| match c {
            Component::Normal(s) => s.to_str().map(str::to_owned),
            _ => None,
        })
        .collect::<Option<_>>()?;
    Some(parts.join("/"))
}

/// True for the git folder of a repo and the files in it. Only git changes them.
pub fn is_git_internal(rel: &str) -> bool {
    let first = rel.split('/').next().unwrap_or("");
    first.eq_ignore_ascii_case(".git")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refuses_escapes() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("src")).unwrap();
        assert!(resolve(&root, "src/a.ts").is_ok());
        assert!(resolve(&root, "new/folder/b.ts").is_ok());
        assert!(resolve(&root, "").is_ok());
        for bad in ["../x", "/etc/passwd", "src/../../x", "a//b", "./a", "a\\b", "a\u{0}b"] {
            assert_eq!(resolve(&root, bad).unwrap_err().code, "E_PATH", "{bad}");
        }
    }

    #[test]
    fn refuses_links_out() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
        assert_eq!(resolve(&root, "out/secret").unwrap_err().code, "E_PATH");
        assert_eq!(resolve(&root, "out").unwrap_err().code, "E_PATH");
    }

    #[test]
    fn git_folder() {
        assert!(is_git_internal(".git/config"));
        assert!(is_git_internal(".GIT"));
        assert!(!is_git_internal(".github/workflows/ci.yml"));
    }

    #[test]
    fn relative_paths() {
        let root = Path::new("/a/b");
        assert_eq!(rel_of(root, Path::new("/a/b/c/d.ts")).as_deref(), Some("c/d.ts"));
        assert_eq!(rel_of(root, Path::new("/a/b")).as_deref(), Some(""));
        assert_eq!(rel_of(root, Path::new("/a/x")), None);
    }
}
