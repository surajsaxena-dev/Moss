//! The walk over the files of a project, for "Go to file", the search, the
//! graph and the scan.
//!
//! The walk follows the `.gitignore` files of the project (and
//! `.git/info/exclude`), and nothing outside the project: not the `.gitignore`
//! of a folder above it, and not the global git settings. It never follows a
//! link, and it skips the git folder, the folders of tools and downloads
//! (`node_modules`, `target`...), and the temporary files of Moss.

use crate::guard::is_git_name;
use crate::is_tmp_name;
use ignore::{DirEntry, Walk, WalkBuilder, WalkParallel};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Instant;

/// Folders that hold tools or downloads, not the code of a project.
pub(crate) const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    "target",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    "coverage",
    ".hg",
    ".svn",
    ".gradle",
    ".mypy_cache",
    ".pytest_cache",
    ".tox",
    ".terraform",
];

/// The rules of every walk of a project, with no filter yet.
fn base(root: &Path) -> WalkBuilder {
    let mut b = WalkBuilder::new(root);
    b.hidden(false)
        .parents(false)
        .ignore(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .follow_links(false);
    b
}

/// The walker of a project. `tool_dirs` counts the folders that the walk skips by name.
pub(crate) fn build(root: &Path, tool_dirs: Option<Arc<AtomicU64>>) -> Walk {
    base(root).sort_by_file_name(|a, b| a.cmp(b)).filter_entry(move |e: &DirEntry| keep(e, tool_dirs.as_deref())).build()
}

/// The same walk on a few threads, in no order.
pub(crate) fn build_parallel(root: &Path) -> WalkParallel {
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get()).min(8);
    base(root).threads(threads).filter_entry(|e: &DirEntry| keep(e, None)).build_parallel()
}

/// The files that the walk of the project gives at `rel` or in it (a file or
/// a folder), with their metadata. Only the folders on the way are read, so
/// the `.gitignore` files on the way count as in a whole walk.
pub(crate) fn part(root: &Path, rel: &str) -> Vec<(String, std::fs::Metadata)> {
    let target = root.join(rel);
    let on_way = target.clone();
    base(root)
        .filter_entry(move |e: &DirEntry| keep(e, None) && (on_way.starts_with(e.path()) || e.path().starts_with(&on_way)))
        .build()
        .flatten()
        .filter(|e| e.depth() > 0 && e.file_type().is_some_and(|t| t.is_file()) && e.path().starts_with(&target))
        .filter_map(|e| Some((enigma_core::paths::rel_of(root, e.path())?, e.metadata().ok()?)))
        .collect()
}

fn keep(e: &DirEntry, tool_dirs: Option<&AtomicU64>) -> bool {
    if e.depth() == 0 {
        return true;
    }
    let name = e.file_name().to_string_lossy();
    let is_dir = e.file_type().is_some_and(|t| t.is_dir());
    if is_git_name(&name) {
        return false;
    }
    if is_dir {
        if SKIP_DIRS.contains(&name.as_ref()) {
            if let Some(n) = tool_dirs {
                n.fetch_add(1, Ordering::Relaxed);
            }
            return false;
        }
        return true;
    }
    name != ".DS_Store" && !is_tmp_name(&name)
}

/// The paths of the files of a project (with "/", sorted), at most `max`.
/// A walk that ends at `deadline` gives what it has.
pub(crate) fn files(root: &Path, max: usize, deadline: Option<Instant>) -> Vec<String> {
    let mut out = Vec::new();
    for (i, entry) in build(root, None).enumerate() {
        if i % 256 == 0 && deadline.is_some_and(|d| Instant::now() >= d) {
            break;
        }
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 || !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if let Some(rel) = enigma_core::paths::rel_of(root, entry.path()) {
            out.push(rel);
            if out.len() >= max {
                break;
            }
        }
    }
    out.sort();
    out
}

/// The files of a project with their sizes, sorted by path, at most `max`.
pub(crate) fn files_sized(root: &Path, max: usize, deadline: Option<Instant>) -> Vec<(String, u64)> {
    let mut out = Vec::new();
    for (i, entry) in build(root, None).enumerate() {
        if i % 256 == 0 && deadline.is_some_and(|d| Instant::now() >= d) {
            break;
        }
        let Ok(entry) = entry else { continue };
        if entry.depth() == 0 || !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if let Some(rel) = enigma_core::paths::rel_of(root, entry.path()) {
            out.push((rel, entry.metadata().map_or(0, |m| m.len())));
            if out.len() >= max {
                break;
            }
        }
    }
    out.sort();
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn walk_follows_gitignore_and_skips_tools() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let put = |rel: &str, text: &str| {
            let p = root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, text).unwrap();
        };
        put(".gitignore", "*.log\nout/\n");
        put("src/a.rs", "a");
        put("src/b.log", "b");
        put("out/c.txt", "c");
        put("node_modules/x/y.js", "y");
        put("target/debug/z", "z");
        put(".git/config", "g");
        put(".github/ci.yml", "c");
        put(".env", "A=1");
        put("sub/.gitignore", "secret.txt\n");
        put("sub/secret.txt", "s");
        put("sub/open.txt", "o");
        put(".DS_Store", "x");
        put(".a.txt.moss-0123456789ab.tmp", "x");
        std::os::unix::fs::symlink(&root, root.join("loop")).unwrap();
        let files = files(&root, 100, None);
        assert_eq!(files, [".env", ".github/ci.yml", ".gitignore", "src/a.rs", "sub/.gitignore", "sub/open.txt"]);
        assert_eq!(super::files(&root, 2, None).len(), 2);
    }

    #[test]
    fn a_part_of_the_walk_follows_the_same_rules() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let put = |rel: &str| {
            let p = root.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, "x").unwrap();
        };
        put(".gitignore");
        fs::write(root.join(".gitignore"), "gen/\n*.log\n").unwrap();
        put("src/a.ts");
        put("src/b/c.ts");
        put("src/b/d.log");
        put("src/bb.ts");
        put("gen/x.ts");
        put("sub/.gitignore");
        fs::write(root.join("sub/.gitignore"), "secret.ts\n").unwrap();
        put("sub/secret.ts");
        put("node_modules/p/i.ts");
        let names = |rel: &str| part(&root, rel).into_iter().map(|(p, _)| p).collect::<Vec<_>>();
        assert_eq!(names("src/a.ts"), ["src/a.ts"]);
        let mut b = names("src/b");
        b.sort();
        assert_eq!(b, ["src/b/c.ts"]);
        assert!(names("gen/x.ts").is_empty());
        assert!(names("sub/secret.ts").is_empty());
        assert!(names("node_modules/p/i.ts").is_empty());
        assert!(names("nope.ts").is_empty());
    }

    #[test]
    fn a_gitignore_above_the_project_does_not_count() {
        let dir = tempfile::tempdir().unwrap();
        let outer = dir.path().canonicalize().unwrap();
        fs::write(outer.join(".gitignore"), "*.txt\n").unwrap();
        fs::create_dir(outer.join(".git")).unwrap();
        let root = outer.join("project");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("a.txt"), "a").unwrap();
        assert_eq!(files(&root, 10, None), ["a.txt"]);
    }
}
