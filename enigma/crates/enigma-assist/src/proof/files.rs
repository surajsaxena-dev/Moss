//! The files of a proof run: the checks of the changes, the scratch copy of a project and the
//! changes applied in the copy. Each path stays inside its root after its links, and no
//! change reaches the git folder or a secret file.

use crate::secrets::{fold_name, is_git_folder, secret_reason};
use crate::util::Cancel;
use enigma_core::paths::check_rel;
use enigma_core::{EngineError, Result};
use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

/// The most files that one proof run changes.
pub const MAX_FILES: usize = 50;
/// The largest new text of a file.
pub const MAX_FILE_BYTES: usize = 1024 * 1024;
/// The largest project for a scratch copy: its files, folders and links, with no git folder.
pub const MAX_ENTRIES: usize = 300_000;

/// A checked change: the path in the project, and the new text (None removes the file).
#[derive(Debug, Clone)]
pub struct Change {
    pub rel: String,
    pub content: Option<String>,
}

fn secret_file(reason: String, what: &str) -> EngineError {
    EngineError::new("E_SECRET_FILE", format!("Moss does not change this {what} in a proof. {reason}"))
}

/// The checks of the changes of a proof run: no more than 50, each path clean and not in the
/// git folder or a secret file, none twice, each text under 1 MB with no NUL.
pub fn check_changes(changes: &[(String, Option<String>)]) -> Result<Vec<Change>> {
    if changes.len() > MAX_FILES {
        return Err(EngineError::limit(format!("A proof run changes at most {MAX_FILES} files.")));
    }
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(changes.len());
    for (path, content) in changes {
        check_rel(path)?;
        if path.is_empty() {
            return Err(EngineError::path("Give the path of a file in the project."));
        }
        if path.split('/').any(is_git_folder) {
            return Err(EngineError::path("Moss changes the git folder only through Git."));
        }
        if let Some(reason) = secret_reason(path) {
            return Err(secret_file(reason, "path"));
        }
        // A disk that ignores case opens one file for "A.ts" and "a.ts".
        let key = path.split('/').map(fold_name).collect::<Vec<_>>().join("/");
        if !seen.insert(key) {
            return Err(EngineError::invalid(format!("The changes name \"{path}\" twice.")));
        }
        if let Some(text) = content {
            if text.len() > MAX_FILE_BYTES {
                return Err(EngineError::limit(format!("The new text of \"{path}\" is larger than 1 MB.")));
            }
            if text.contains('\0') {
                return Err(EngineError::invalid(format!("The new text of \"{path}\" is not UTF-8 text.")));
            }
        }
        out.push(Change { rel: path.clone(), content: content.clone() });
    }
    Ok(out)
}

fn lstat(path: &Path) -> Option<fs::Metadata> {
    fs::symlink_metadata(path).ok()
}

fn posix(path: &Path) -> String {
    path.components()
        .filter_map(|c| match c {
            Component::Normal(s) => Some(s.to_string_lossy().into_owned()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// The real path of a link or a folder, when it stays inside the root and is not a secret file.
fn real_inside(root: &Path, path: &Path) -> Result<PathBuf> {
    let real = path
        .canonicalize()
        .map_err(|_| EngineError::path("A symlink in the path points to nothing."))?;
    if !real.starts_with(root) {
        return Err(EngineError::path("A symlink in the path points outside the project. Moss does not follow it."));
    }
    let rel = posix(real.strip_prefix(root).unwrap_or(Path::new("")));
    if !rel.is_empty() {
        if rel.split('/').any(is_git_folder) {
            return Err(EngineError::path("A symlink in the path points into the git folder."));
        }
        if let Some(reason) = secret_reason(&rel) {
            return Err(secret_file(reason, "path"));
        }
    }
    Ok(real)
}

/// The file of a change under a root.
#[derive(Debug)]
pub struct Target {
    /// The entry in its real folder.
    pub leaf: PathBuf,
    /// The file that a write changes (after a symlink inside the root).
    pub real: PathBuf,
    pub exists: bool,
}

/// Each folder on the way is a real folder inside the root. With `make`, the missing folders
/// come first.
pub fn target_in(root: &Path, rel: &str, make: bool) -> Result<Target> {
    let mut parts: Vec<&str> = rel.split('/').collect();
    let name = parts.pop().unwrap_or("");
    let mut at = root.to_path_buf();
    for (i, part) in parts.iter().enumerate() {
        let next = at.join(part);
        match lstat(&next) {
            None => {
                if !make {
                    let mut leaf = next;
                    for p in parts.iter().skip(i + 1) {
                        leaf.push(p);
                    }
                    leaf.push(name);
                    return Ok(Target { real: leaf.clone(), leaf, exists: false });
                }
                fs::DirBuilder::new().mode(0o755).create(&next)?;
                at = next;
            }
            Some(info) => {
                let real = if info.file_type().is_symlink() { real_inside(root, &next)? } else { next };
                if !fs::metadata(&real)?.is_dir() {
                    return Err(EngineError::path(format!("\"{}\" is not a folder.", parts[..=i].join("/"))));
                }
                at = real;
            }
        }
    }
    let leaf = at.join(name);
    let Some(info) = lstat(&leaf) else {
        return Ok(Target { real: leaf.clone(), leaf, exists: false });
    };
    let real = if info.file_type().is_symlink() { real_inside(root, &leaf)? } else { leaf.clone() };
    if !fs::metadata(&real)?.is_file() {
        return Err(EngineError::path(format!("\"{rel}\" is not a file.")));
    }
    Ok(Target { leaf, real, exists: true })
}

/// The changes against the project: the copy has the same folders and links, so a symlink that
/// leaves the project is refused here already, and a file to remove must be there.
pub fn check_against_repo(root: &Path, changes: &[Change]) -> Result<()> {
    for c in changes {
        let target = target_in(root, &c.rel, false)?;
        if c.content.is_none() && !target.exists {
            return Err(EngineError::not_found(format!("\"{}\" is not in the project, so a change cannot remove it.", c.rel)));
        }
    }
    Ok(())
}

/// Apply the changes in the scratch copy. The texts go through `O_NOFOLLOW` or a new file.
pub fn apply_changes(root: &Path, changes: &[Change]) -> Result<()> {
    let mut seen = HashSet::new();
    for c in changes {
        let t = target_in(root, &c.rel, c.content.is_some())?;
        // Two paths can name one file through a symlink.
        let key = posix(&t.real).split('/').map(fold_name).collect::<Vec<_>>().join("/");
        if !seen.insert(key) {
            return Err(EngineError::invalid(format!("Two changes name the file of \"{}\".", c.rel)));
        }
        match &c.content {
            None => {
                if !t.exists {
                    return Err(EngineError::not_found(format!("\"{}\" is not in the copy.", c.rel)));
                }
                fs::remove_file(&t.leaf)?;
            }
            Some(text) if t.exists => {
                let mut file = fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .custom_flags(libc::O_NOFOLLOW)
                    .open(&t.real)?;
                file.write_all(text.as_bytes())?;
            }
            Some(text) => {
                // "create_new": never through an entry that came after the check.
                let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&t.leaf)?;
                file.write_all(text.as_bytes())?;
            }
        }
    }
    Ok(())
}

/// Count the entries of a folder tree with no git folder, up to `max` + 1.
pub fn count_entries(root: &Path, max: usize) -> usize {
    let mut count = 0;
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            if is_git_folder(&e.file_name().to_string_lossy()) {
                continue;
            }
            count += 1;
            if count > max {
                return count;
            }
            if e.file_type().is_ok_and(|t| t.is_dir()) {
                dirs.push(e.path());
            }
        }
    }
    count
}

/// The print of a project as the scratch copy takes it, for the receipt of a run: the path, size,
/// time and run bit of each file, the target of each link and the path of each folder, with no
/// git folder (no content is read). A file that changes, comes or goes changes the print. Fails
/// above `max` entries and after a stop.
pub fn tree_print(root: &Path, max: usize, cancel: &Cancel, stopped: &str) -> Result<String> {
    use std::os::unix::fs::MetadataExt;
    // The same words as the copy for a folder that Moss cannot read.
    let fail = |e: std::io::Error, at: &Path| EngineError::internal(io_message(&e, at, root));
    let mut lines: Vec<String> = Vec::new();
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        for entry in fs::read_dir(&dir).map_err(|e| fail(e, &dir))? {
            if cancel.is_cancelled() {
                return Err(EngineError::internal(stopped));
            }
            let entry = entry.map_err(|e| fail(e, &dir))?;
            if is_git_folder(&entry.file_name().to_string_lossy()) {
                continue;
            }
            let path = entry.path();
            let rel = posix(path.strip_prefix(root).unwrap_or(&path));
            let meta = fs::symlink_metadata(&path).map_err(|e| fail(e, &path))?;
            let kind = meta.file_type();
            lines.push(if kind.is_symlink() {
                let to = fs::read_link(&path).map(|t| t.to_string_lossy().into_owned()).unwrap_or_default();
                format!("l\0{rel}\0{to}")
            } else if kind.is_dir() {
                dirs.push(path);
                format!("d\0{rel}")
            } else if kind.is_file() {
                format!("f\0{rel}\0{}\0{}.{}\0{}", meta.len(), meta.mtime(), meta.mtime_nsec(), meta.mode() & 0o111)
            } else {
                // A socket, a pipe or a device: the copy leaves it out too.
                continue;
            });
            if lines.len() > max {
                return Err(EngineError::limit(format!("The project has more than {max} files and folders.")));
            }
        }
    }
    lines.sort_unstable();
    let mut print = super::Print::new();
    for line in &lines {
        print.part(line.as_bytes());
    }
    Ok(print.finish())
}

/// The path of `to` from the folder `from`, with "..": "../src/a.ts".
fn relative_path(from: &Path, to: &Path) -> String {
    let a: Vec<_> = from.components().collect();
    let b: Vec<_> = to.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut parts: Vec<String> = vec!["..".to_owned(); a.len() - common];
    parts.extend(b[common..].iter().map(|c| c.as_os_str().to_string_lossy().into_owned()));
    if parts.is_empty() { ".".to_owned() } else { parts.join("/") }
}

/// A symlink of the project for the copy, or None when it leaves the project, points to
/// nothing or into a git folder. The copy gets a relative link to the real target, so it
/// never points back into the project.
fn link_inside(root: &Path, link: &Path) -> Option<(String, String)> {
    let real = link.canonicalize().ok()?;
    let rel = real.strip_prefix(root).ok()?;
    if rel.components().any(|c| is_git_folder(&c.as_os_str().to_string_lossy())) {
        return None;
    }
    let name = posix(link.strip_prefix(root).ok()?);
    Some((name, relative_path(link.parent()?, &real)))
}

fn io_message(e: &std::io::Error, path: &Path, root: &Path) -> String {
    let where_ = path.strip_prefix(root).ok().map(posix).filter(|p| !p.is_empty()).map_or(String::new(), |p| format!(" (\"{p}\")"));
    match e.raw_os_error() {
        Some(libc::ENOSPC) => "The disk is full. Moss could not make the copy.".to_owned(),
        Some(libc::EACCES | libc::EPERM) => format!("Moss could not read a file of the project{where_}."),
        _ => format!("Moss could not make the scratch copy{where_}: {:?}.", e.kind()),
    }
}

/// Copy the project into `scratch` (a new folder): no git folder, no socket, pipe or device.
/// A file is cloned where the disk allows it. A symlink inside the project becomes a relative
/// symlink inside the copy; one that leaves it stays out. Gives the real path of the copy.
pub fn copy_repo(src: &Path, dir: &Path, scratch: &Path, cancel: &Cancel, stopped: &str) -> Result<PathBuf> {
    enigma_core::store::make_private_dir(dir.parent().unwrap_or(dir))?;
    fs::DirBuilder::new().mode(0o700).create(dir)?;
    fs::DirBuilder::new().mode(0o700).create(scratch)?;
    let fail = |e: std::io::Error, at: &Path| EngineError::internal(io_message(&e, at, src));
    let mut links: Vec<(String, String)> = Vec::new();
    let mut stack = vec![(src.to_path_buf(), scratch.to_path_buf())];
    while let Some((from, to)) = stack.pop() {
        let entries = fs::read_dir(&from).map_err(|e| fail(e, &from))?;
        for entry in entries {
            if cancel.is_cancelled() {
                return Err(EngineError::internal(stopped));
            }
            let entry = entry.map_err(|e| fail(e, &from))?;
            let name = entry.file_name();
            if is_git_folder(&name.to_string_lossy()) {
                continue;
            }
            let (path, target) = (entry.path(), to.join(&name));
            let kind = entry.file_type().map_err(|e| fail(e, &path))?;
            if kind.is_symlink() {
                // The links come after the copy, each one checked.
                links.extend(link_inside(src, &path));
            } else if kind.is_dir() {
                let mode = fs::metadata(&path).map(|m| m.permissions().mode() & 0o7777).unwrap_or(0o755) | 0o700;
                fs::DirBuilder::new().mode(mode).create(&target).map_err(|e| fail(e, &path))?;
                stack.push((path, target));
            } else if kind.is_file() {
                fs::copy(&path, &target).map_err(|e| fail(e, &path))?;
            }
        }
    }
    for (name, to) in &links {
        std::os::unix::fs::symlink(to, scratch.join(name))
            .map_err(|_| EngineError::internal("Moss could not copy the symlinks of the project."))?;
    }
    scratch.canonicalize().map_err(|e| fail(e, scratch))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    fn text(rel: &str, t: &str) -> (String, Option<String>) {
        (rel.to_owned(), Some(t.to_owned()))
    }

    #[test]
    fn checks_the_changes() {
        let ok = check_changes(&[text("src/a.ts", "x"), ("old.md".to_owned(), None)]).unwrap();
        assert_eq!(ok.len(), 2);
        let code = |c: Vec<(String, Option<String>)>| check_changes(&c).unwrap_err().code;
        assert_eq!(code(vec![text("../escape.ts", "x")]), "E_PATH");
        assert_eq!(code(vec![text("src/../../escape.ts", "x")]), "E_PATH");
        assert_eq!(code(vec![text("/etc/hosts", "x")]), "E_PATH");
        assert_eq!(code(vec![text("", "x")]), "E_PATH");
        assert_eq!(code(vec![text(".git/config", "x")]), "E_PATH");
        assert_eq!(code(vec![text("a/.GIT/config", "x")]), "E_PATH");
        assert_eq!(code(vec![text(".env", "x")]), "E_SECRET_FILE");
        assert_eq!(code(vec![text("config/.ENV", "x")]), "E_SECRET_FILE");
        assert_eq!(code(vec![text("keys/server.pem", "x")]), "E_SECRET_FILE");
        assert_eq!(code(vec![text("a.ts", "text with a \0 byte")]), "E_INVALID");
        assert_eq!(code(vec![text("src/a.ts", "1"), text("SRC/A.ts", "2")]), "E_INVALID");
        assert_eq!(code(vec![text("big.txt", &"x".repeat(MAX_FILE_BYTES + 1))]), "E_LIMIT");
        let many: Vec<_> = (0..51).map(|i| text(&format!("f{i}.txt"), "x")).collect();
        assert_eq!(code(many), "E_LIMIT");
    }

    #[test]
    fn copies_the_project_and_keeps_the_links_inside() {
        let d = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let root = d.path().join("repo");
        fs::create_dir_all(root.join("src/api")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join(".git/HEAD"), "ref").unwrap();
        fs::write(root.join("src/index.ts"), "index").unwrap();
        fs::write(root.join("src/api/orders.ts"), "orders").unwrap();
        fs::write(root.join("run.sh"), "#!/bin/sh\n").unwrap();
        fs::set_permissions(root.join("run.sh"), fs::Permissions::from_mode(0o755)).unwrap();
        symlink("src/api", root.join("lib")).unwrap();
        symlink(root.join("src/index.ts"), root.join("abs-index")).unwrap();
        symlink("src/index.ts", root.join("lïnk-ü")).unwrap();
        symlink(outside.path(), root.join("outside")).unwrap();
        symlink("nowhere", root.join("dangling")).unwrap();
        symlink(".git/HEAD", root.join("into-git")).unwrap();
        let root = root.canonicalize().unwrap();
        assert_eq!(count_entries(&root, 1000), 11);
        let dir = d.path().join("proof/pf_x");
        let scratch = dir.join("repo");
        let real = copy_repo(&root, &dir, &scratch, &Cancel::new(), "stopped").unwrap();
        assert!(real.join("src/api/orders.ts").is_file());
        assert!(!real.join(".git").exists());
        assert_eq!(fs::metadata(real.join("run.sh")).unwrap().permissions().mode() & 0o111, 0o111);
        assert_eq!(fs::read_to_string(real.join("lib/orders.ts")).unwrap(), "orders");
        assert_eq!(fs::read_link(real.join("lib")).unwrap(), PathBuf::from("src/api"));
        // An absolute link inside the project is a relative link in the copy.
        assert_eq!(fs::read_link(real.join("abs-index")).unwrap(), PathBuf::from("src/index.ts"));
        assert_eq!(fs::read_to_string(real.join("lïnk-ü")).unwrap(), "index");
        for gone in ["outside", "dangling", "into-git"] {
            assert!(lstat(&real.join(gone)).is_none(), "{gone}");
        }
        assert_eq!(fs::metadata(&scratch).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(fs::metadata(&dir).unwrap().permissions().mode() & 0o777, 0o700);
    }

    #[test]
    fn applies_the_changes_in_the_copy_only() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.ts"), "old").unwrap();
        fs::write(root.join("README.md"), "readme").unwrap();
        let changes = check_changes(&[text("src/a.ts", "new"), text("src/new/b.ts", "b"), ("README.md".to_owned(), None)]).unwrap();
        check_against_repo(&root, &changes).unwrap();
        apply_changes(&root, &changes).unwrap();
        assert_eq!(fs::read_to_string(root.join("src/a.ts")).unwrap(), "new");
        assert_eq!(fs::read_to_string(root.join("src/new/b.ts")).unwrap(), "b");
        assert!(!root.join("README.md").exists());
    }

    #[test]
    fn refuses_links_that_leave_and_missing_files() {
        let d = tempfile::tempdir().unwrap();
        let out = tempfile::tempdir().unwrap();
        let root = d.path().canonicalize().unwrap();
        fs::write(out.path().join("x.ts"), "outside").unwrap();
        symlink(out.path(), root.join("outside")).unwrap();
        symlink("nowhere", root.join("dangling")).unwrap();
        let one = |p: &str, c: Option<&str>| {
            let ch = check_changes(&[(p.to_owned(), c.map(str::to_owned))]).unwrap();
            check_against_repo(&root, &ch).unwrap_err().code
        };
        assert_eq!(one("outside/x.ts", Some("x")), "E_PATH");
        assert_eq!(one("outside", Some("x")), "E_PATH");
        assert_eq!(one("dangling", Some("x")), "E_PATH");
        assert_eq!(one("missing.ts", None), "E_NOT_FOUND");
        assert_eq!(fs::read_to_string(out.path().join("x.ts")).unwrap(), "outside");
    }

    #[test]
    fn counts_and_stops() {
        let d = tempfile::tempdir().unwrap();
        for i in 0..10 {
            fs::write(d.path().join(format!("f{i}")), "x").unwrap();
        }
        assert_eq!(count_entries(d.path(), 100), 10);
        assert!(count_entries(d.path(), 5) > 5);
        let cancel = Cancel::new();
        cancel.cancel();
        let dir = d.path().join("run");
        let err = copy_repo(d.path(), &dir, &dir.join("repo"), &cancel, "You stopped it.").unwrap_err();
        assert_eq!(err.message, "You stopped it.");
    }

    #[test]
    fn the_print_of_a_tree_changes_with_its_files_only() {
        let d = tempfile::tempdir().unwrap();
        let root = d.path();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join(".git")).unwrap();
        fs::write(root.join("src/a.ts"), "a").unwrap();
        std::os::unix::fs::symlink("src/a.ts", root.join("link")).unwrap();
        let print = |max| tree_print(root, max, &Cancel::new(), "stop");
        let first = print(100).unwrap();
        assert_eq!(first.len(), 64);
        assert_eq!(print(100).unwrap(), first, "the same tree gives the same print");
        // The git folder is not part of the copy.
        fs::write(root.join(".git/HEAD"), "ref").unwrap();
        assert_eq!(print(100).unwrap(), first);
        // A new file, then the same tree again.
        fs::write(root.join("src/b.ts"), "b").unwrap();
        assert_ne!(print(100).unwrap(), first);
        fs::remove_file(root.join("src/b.ts")).unwrap();
        assert_eq!(print(100).unwrap(), first);
        // A change of a file, and of the target of a link.
        fs::write(root.join("src/a.ts"), "a2").unwrap();
        let second = print(100).unwrap();
        assert_ne!(second, first);
        fs::remove_file(root.join("link")).unwrap();
        std::os::unix::fs::symlink("src", root.join("link")).unwrap();
        assert_ne!(print(100).unwrap(), second);
        // Too large, or stopped.
        assert_eq!(print(2).unwrap_err().code, "E_LIMIT");
        let cancel = Cancel::new();
        cancel.cancel();
        assert_eq!(tree_print(root, 100, &cancel, "stop").unwrap_err().message, "stop");
    }

    #[test]
    fn relative_links() {
        assert_eq!(relative_path(Path::new("/a/b"), Path::new("/a/b/c/d")), "c/d");
        assert_eq!(relative_path(Path::new("/a/b/x"), Path::new("/a/b/c")), "../c");
        assert_eq!(relative_path(Path::new("/a/b"), Path::new("/a/b")), ".");
    }
}
