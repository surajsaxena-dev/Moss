//! Walk the files of a project for the security check (`walk.ts` of Rumi).
//!
//! - The walk follows no symlink: each file that it gives is in the project.
//! - It skips the git folder, the secret files and the folders of installed or generated packages
//!   (node_modules, vendor, ...).
//! - It stops at a limit of entries, and when the check is stopped.

use super::cancel::Cancel;
use crate::util::{fold_name, is_secret_name};
use enigma_core::Result;
use std::io::Read;
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};

/// Folders of installed, vendored or generated code. Their packages are not the code of the project.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "bower_components",
    "jspm_packages",
    "vendor",
    ".venv",
    "venv",
    "__pycache__",
    ".tox",
    ".nox",
    ".mypy_cache",
    ".pytest_cache",
    "site-packages",
    ".yarn",
    ".pnpm-store",
    ".next",
    ".nuxt",
    ".svelte-kit",
    ".turbo",
    ".cache",
    ".gradle",
    "target",
    "pods",
    "carthage",
    "deriveddata",
];

pub struct WalkEntry {
    /// The path relative to the project root, with "/".
    pub rel: String,
    pub abs: PathBuf,
}

pub struct WalkOptions<'a> {
    /// Stop after this many entries (files and folders).
    pub max_entries: usize,
    pub max_depth: usize,
    /// Take only the files whose folded name passes this test.
    pub names: Option<&'a dyn Fn(&str) -> bool>,
}

pub struct WalkResult {
    pub files: Vec<WalkEntry>,
    /// True when the walk stopped at its limit.
    pub truncated: bool,
}

/// The files under a folder of a project ("" for the root), sorted by path. Blocking.
pub fn walk_repo(root: &Path, start: &str, options: &WalkOptions<'_>, cancel: &Cancel) -> Result<WalkResult> {
    let mut files = Vec::new();
    let mut seen = 0usize;
    let mut truncated = false;
    let mut stack: Vec<(String, usize)> = vec![(start.to_owned(), 0)];
    'walk: while let Some((dir, depth)) = stack.pop() {
        cancel.check()?;
        let abs = if dir.is_empty() { root.to_path_buf() } else { root.join(&dir) };
        let Ok(entries) = std::fs::read_dir(&abs) else { continue };
        for e in entries.flatten() {
            seen += 1;
            if seen > options.max_entries {
                truncated = true;
                break 'walk;
            }
            let Ok(name) = e.file_name().into_string() else { continue };
            if is_secret_name(&name) {
                continue;
            }
            let Ok(kind) = e.file_type() else { continue };
            let rel = if dir.is_empty() { name.clone() } else { format!("{dir}/{name}") };
            let folded = fold_name(&name);
            if kind.is_dir() {
                if depth + 1 < options.max_depth && !SKIP_DIRS.contains(&folded.as_str()) {
                    stack.push((rel, depth + 1));
                }
            } else if kind.is_file() && options.names.is_none_or(|f| f(&folded)) {
                files.push(WalkEntry { abs: root.join(&rel), rel });
            }
        }
    }
    files.sort_by(|a, b| a.rel.cmp(&b.rel));
    Ok(WalkResult { files, truncated })
}

/// The bytes of a regular file up to `max` bytes, or None for a larger file, a link or a file that went
/// away. A link, or a file that a link took the place of, is refused: the file that is open must be the
/// file that the path names.
pub fn read_small(path: &Path, max: u64) -> Option<Vec<u8>> {
    let before = std::fs::symlink_metadata(path).ok()?;
    if !before.is_file() || before.len() > max {
        return None;
    }
    let file = std::fs::File::open(path).ok()?;
    let meta = file.metadata().ok()?;
    let after = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || !after.is_file() || meta.dev() != after.dev() || meta.ino() != after.ino() || meta.len() > max {
        return None;
    }
    // The file can grow after the stat: read one byte more than the limit, at most.
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(max + 1).read_to_end(&mut buf).ok()?;
    (buf.len() as u64 <= max).then_some(buf)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn walks_without_secrets_tools_or_links() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for (p, t) in [
            ("a/package-lock.json", "{}"),
            ("node_modules/x/package-lock.json", "{}"),
            (".git/config", "x"),
            (".env", "A=1"),
            ("b/c/yarn.lock", ""),
            ("b/Pods/y/Podfile.lock", ""),
        ] {
            let f = root.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        }
        std::os::unix::fs::symlink(root.join("a"), root.join("link")).unwrap();
        let all = walk_repo(&root, "", &WalkOptions { max_entries: 1000, max_depth: 30, names: None }, &Cancel::new()).unwrap();
        let rels: Vec<&str> = all.files.iter().map(|f| f.rel.as_str()).collect();
        assert_eq!(rels, ["a/package-lock.json", "b/c/yarn.lock"]);
        let only = |n: &str| n == "yarn.lock";
        let some = walk_repo(&root, "b", &WalkOptions { max_entries: 1000, max_depth: 30, names: Some(&only) }, &Cancel::new()).unwrap();
        assert_eq!(some.files.len(), 1);
        let few = walk_repo(&root, "", &WalkOptions { max_entries: 2, max_depth: 30, names: None }, &Cancel::new()).unwrap();
        assert!(few.truncated);
        let stopped = Cancel::new();
        stopped.cancel();
        let e = walk_repo(&root, "", &WalkOptions { max_entries: 10, max_depth: 30, names: None }, &stopped).err().unwrap();
        assert_eq!(e.code, "E_CANCELLED");
    }

    #[test]
    fn reads_small_regular_files_only() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("a"), "hello").unwrap();
        std::os::unix::fs::symlink(root.join("a"), root.join("l")).unwrap();
        assert_eq!(read_small(&root.join("a"), 10).as_deref(), Some(&b"hello"[..]));
        assert_eq!(read_small(&root.join("a"), 4), None);
        assert_eq!(read_small(&root.join("l"), 10), None);
        assert_eq!(read_small(&root.join("missing"), 10), None);
        assert_eq!(read_small(&root, 10), None);
    }
}
