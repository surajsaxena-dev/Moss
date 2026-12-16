//! A read-only look at the files of a project. Every path goes through `paths::resolve`, so a
//! link that leaves the project is not followed. Nothing here writes.

use enigma_core::paths;
use std::path::{Path, PathBuf};

/// The most that a file may have for Moss to read it as a manifest or a config.
pub const MAX_TEXT: u64 = 512 * 1024;

/// Folders that hold tools or downloads, not the code of a project.
pub const SKIP: &[&str] = &[
    "node_modules", "dist", "build", "vendor", "target", ".venv", "venv", "coverage", "__pycache__", ".gradle",
    ".next", ".turbo", ".cache", ".tox", ".mypy_cache", ".pytest_cache", ".terraform",
];

#[derive(Debug, Clone)]
pub struct Tree {
    root: PathBuf,
}

impl Tree {
    /// `root` is the canonical root of a repo.
    pub fn new(root: &Path) -> Self {
        Self { root: root.to_path_buf() }
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    fn abs(&self, rel: &str) -> Option<PathBuf> {
        paths::resolve(&self.root, rel).ok()
    }

    pub fn is_file(&self, rel: &str) -> bool {
        self.abs(rel).is_some_and(|p| p.is_file())
    }

    pub fn is_dir(&self, rel: &str) -> bool {
        self.abs(rel).is_some_and(|p| p.is_dir())
    }

    /// True for a file that the owner can run (`./mvnw`).
    pub fn is_exec(&self, rel: &str) -> bool {
        self.abs(rel).is_some_and(|p| crate::util::runs(&p))
    }

    pub fn size(&self, rel: &str) -> Option<u64> {
        self.abs(rel).and_then(|p| std::fs::metadata(p).ok()).filter(|m| m.is_file()).map(|m| m.len())
    }

    /// The text of a file of at most 512 KiB. None for a missing file, a file that is not UTF-8,
    /// a larger one, or a path that leaves the project.
    pub fn read(&self, rel: &str) -> Option<String> {
        self.read_max(rel, MAX_TEXT)
    }

    pub fn read_max(&self, rel: &str, max: u64) -> Option<String> {
        let abs = self.abs(rel)?;
        let meta = std::fs::metadata(&abs).ok()?;
        if !meta.is_file() || meta.len() > max {
            return None;
        }
        String::from_utf8(std::fs::read(abs).ok()?).ok()
    }

    /// The first of these files that has text.
    pub fn read_first(&self, rels: &[&str]) -> Option<(String, String)> {
        rels.iter().find_map(|r| self.read(r).map(|t| ((*r).to_owned(), t)))
    }

    /// The names of the folders in a folder (not hidden, not tool folders), sorted.
    pub fn dirs(&self, rel: &str) -> Vec<String> {
        self.names(rel, true)
    }

    /// The names of the files in a folder, sorted.
    pub fn files(&self, rel: &str) -> Vec<String> {
        self.names(rel, false)
    }

    fn names(&self, rel: &str, want_dirs: bool) -> Vec<String> {
        let Some(abs) = self.abs(rel) else { return Vec::new() };
        let Ok(read) = std::fs::read_dir(abs) else { return Vec::new() };
        let mut out: Vec<String> = read
            .filter_map(Result::ok)
            .filter_map(|e| {
                let name = e.file_name().to_str()?.to_owned();
                // A link is judged by what it points to, but only inside the project.
                let child = crate::util::join(rel, &name);
                let is_dir = self.is_dir(&child);
                let is_file = !is_dir && self.is_file(&child);
                let keep = if want_dirs { is_dir && !name.starts_with('.') && !SKIP.contains(&name.as_str()) } else { is_file };
                keep.then_some(name)
            })
            .collect();
        out.sort();
        out.truncate(500);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_inside_the_project_only() {
        let dir = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("a.txt"), "hello").unwrap();
        std::fs::create_dir(root.join("sub")).unwrap();
        std::fs::create_dir(root.join("node_modules")).unwrap();
        std::fs::write(root.join("sub/b.txt"), "b").unwrap();
        std::fs::write(outside.path().join("secret.txt"), "secret").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), root.join("link.txt")).unwrap();
        let t = Tree::new(&root);
        assert_eq!(t.read("a.txt").as_deref(), Some("hello"));
        assert_eq!(t.read("sub/b.txt").as_deref(), Some("b"));
        assert!(t.read("out/secret.txt").is_none(), "a link out is not followed");
        assert!(t.read("link.txt").is_none());
        assert!(!t.is_file("../x") && !t.is_dir("../x"));
        assert!(!t.is_file("/etc/hosts"));
        assert_eq!(t.dirs(""), vec!["sub".to_owned()], "tool folders and links out are not listed");
        assert_eq!(t.files(""), vec!["a.txt".to_owned()]);
        assert!(t.is_dir("sub") && t.is_file("a.txt") && !t.is_file("sub"));
    }

    #[test]
    fn a_large_or_binary_file_is_not_text() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::write(root.join("big.txt"), vec![b'a'; 600 * 1024]).unwrap();
        std::fs::write(root.join("bin"), [0xff, 0xfe, 0x00]).unwrap();
        let t = Tree::new(&root);
        assert!(t.read("big.txt").is_none() && t.read("bin").is_none());
        assert_eq!(t.read_max("big.txt", 700 * 1024).map(|s| s.len()), Some(600 * 1024));
    }
}
