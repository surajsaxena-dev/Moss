//! Changes to the files of a project: write, make a folder, rename, remove,
//! restore and copy. Each call needs the consent "write", and none of them
//! touches the git folder.
//!
//! - A write replaces the file in one step (a temporary file, then a rename),
//!   keeps its mode, and with `baseSha` refuses a file that changed on disk.
//! - A removed file or folder goes to the trash of its project, in the data
//!   folder of Enigma, so `fs.restore` can bring it back.
//! - A copy works in a temporary sibling, so a refusal or an error leaves
//!   nothing behind.
//! - The changes of one project run one after the other.

use crate::guard::{check_real, disk_git, fold, git_refused, is_git_name};
use crate::{
    Fs, base_of, change_leaf, change_path, is_sha, path_arg, sha256_file, sha256_hex, tmp_name, utf16_len, blocking, iso_of,
};
use enigma_core::paths::check_rel;
use enigma_core::store::{make_private_dir, random_bytes};
use enigma_core::{Core, Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// The most bytes of a file that a write takes.
pub(crate) const MAX_WRITE: usize = 8 * 1024 * 1024;
const MAX_COPY_FILES: usize = 2000;
const MAX_SKIPPED: usize = 200;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WriteArgs {
    repo_id: String,
    path: String,
    content: String,
    #[serde(default)]
    base_sha: Option<String>,
    #[serde(default)]
    create: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PathArgs {
    repo_id: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FromTo {
    repo_id: String,
    from: String,
    to: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RestoreArgs {
    repo_id: String,
    trash: String,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("fs.write", move |ctx, a: WriteArgs| write(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.mkdir", move |ctx, a: PathArgs| mkdir(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.rename", move |ctx, a: FromTo| rename(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.remove", move |ctx, a: PathArgs| remove(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.restore", move |ctx, a: RestoreArgs| restore(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.copy", move |ctx, a: FromTo| copy(f.clone(), ctx, a));
}

// ---------------------------------------------------------------------------
// Checks of the path of a change

/// The real folder of the parent of a path, in the project. With `make`, the
/// missing folders come first. Each folder is checked after its links.
pub(crate) fn parent_of(root: &Path, rel: &str, make: bool) -> Result<PathBuf> {
    let mut parts: Vec<&str> = rel.split('/').collect();
    parts.pop();
    let mut at = root.to_path_buf();
    for part in &parts {
        let next = at.join(part);
        match fs::symlink_metadata(&next) {
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                if !make {
                    return Err(EngineError::not_found(format!("The folder \"{}\" does not exist.", parts.join("/"))));
                }
                match fs::create_dir(&next) {
                    Ok(()) => {}
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                    Err(e) => return Err(e.into()),
                }
            }
            Err(e) => return Err(e.into()),
        }
        let real = next.canonicalize().map_err(|_| EngineError::path("The symlink points to nothing."))?;
        if real != root {
            check_real(root, &real)?;
        }
        if !fs::metadata(&real)?.is_dir() {
            return Err(EngineError::path(format!("\"{part}\" is not a folder.")));
        }
        at = real;
    }
    Ok(at)
}

/// A file that a path names now: the real file after a link inside the project.
pub(crate) struct Found {
    pub real: PathBuf,
    pub mode: u32,
    len: u64,
    mtime: Option<std::time::SystemTime>,
    ino: u64,
}

impl Found {
    fn of(meta: &fs::Metadata, real: PathBuf) -> Self {
        Self { real, mode: meta.permissions().mode() & 0o7777, len: meta.len(), mtime: meta.modified().ok(), ino: meta.ino() }
    }

    /// True when the file is not the one that this record saw.
    fn changed(&self) -> bool {
        match fs::metadata(&self.real) {
            Ok(m) => m.ino() != self.ino || m.len() != self.len || m.modified().ok() != self.mtime,
            Err(_) => true,
        }
    }
}

pub(crate) fn existing_file(root: &Path, leaf: &Path) -> Result<Option<Found>> {
    let link = match fs::symlink_metadata(leaf) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    // The name of the entry as the disk keeps it passes the same checks.
    if disk_git(root, leaf) {
        return Err(git_refused());
    }
    let real = if link.file_type().is_symlink() {
        let real = leaf.canonicalize().map_err(|_| EngineError::path("The symlink points to nothing."))?;
        check_real(root, &real)?;
        real
    } else {
        leaf.to_path_buf()
    };
    let meta = fs::metadata(&real)?;
    if !meta.is_file() {
        return Err(EngineError::path("The path is a folder, not a file."));
    }
    Ok(Some(Found::of(&meta, real)))
}

fn taken(root: &Path, rel: &str) -> bool {
    fs::symlink_metadata(root.join(rel)).is_ok()
}

// ---------------------------------------------------------------------------
// fs.write

pub(crate) struct Written {
    pub path: String,
    pub size: u64,
    pub sha: String,
    pub created: bool,
    pub mtime: String,
}

impl Written {
    pub fn json(&self) -> Value {
        json!({ "path": self.path, "size": self.size, "sha": self.sha, "created": self.created, "mtime": self.mtime })
    }
}

async fn write(fs: Arc<Fs>, ctx: Ctx, a: WriteArgs) -> Result<Value> {
    path_arg(&a.path, true)?;
    if a.base_sha.as_deref().is_some_and(|s| !is_sha(s)) {
        return Err(EngineError::invalid("baseSha is a SHA-256 in 64 hex digits."));
    }
    if a.content.len() > MAX_WRITE && utf16_len(&a.content) > MAX_WRITE {
        return Err(EngineError::invalid("The text has 8388608 characters at most."));
    }
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let create = a.create == Some(true);
    let (root, rel) = (repo.root.clone(), a.path);
    let out = blocking(move || write_file(&root, &rel, &a.content, a.base_sha.as_deref(), create)).await?;
    fs.changed(&ctx.core, &repo.id, std::slice::from_ref(&out.path), if out.created { "create" } else { "write" });
    Ok(out.json())
}

/// Save a text file. `create` makes a new file (and its folders) and refuses
/// an old one; else the file must be there. With `base_sha`, a file that is
/// not the one you opened is a conflict.
pub(crate) fn write_file(root: &Path, rel: &str, content: &str, base_sha: Option<&str>, create: bool) -> Result<Written> {
    change_path(root, rel)?;
    let bytes = content.as_bytes();
    if bytes.len() > MAX_WRITE {
        return Err(EngineError::limit("The file is larger than 8 MB."));
    }
    let parent = parent_of(root, rel, create)?;
    let leaf = parent.join(base_of(rel));
    let found = existing_file(root, &leaf)?;
    if found.is_some() && create {
        return Err(EngineError::conflict(format!("The file \"{rel}\" exists already.")));
    }
    if found.is_none() && !create {
        return Err(EngineError::not_found(format!("The file \"{rel}\" does not exist any more.")));
    }
    if let (Some(f), Some(base)) = (&found, base_sha) {
        let now = sha256_file(&f.real)?;
        if now != base {
            return Err(EngineError::conflict(format!("The file \"{rel}\" changed on disk after you opened it."))
                .with_details(json!({ "sha": now })));
        }
    }
    let target = found.as_ref().map_or_else(|| leaf.clone(), |f| f.real.clone());
    let dir = target.parent().ok_or_else(|| EngineError::path("The file has no folder."))?;
    let tmp = dir.join(tmp_name(target.file_name().and_then(|n| n.to_str()).unwrap_or("file")));
    let done = (|| -> Result<()> {
        let mut file = fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
        file.write_all(bytes)?;
        if let Some(f) = &found {
            // The mode of the file stays, whatever the umask says.
            file.set_permissions(fs::Permissions::from_mode(f.mode))?;
        }
        file.sync_all()?;
        if let (Some(f), Some(_)) = (&found, base_sha)
            && f.changed()
        {
            return Err(EngineError::conflict(format!("The file \"{rel}\" changed on disk after you opened it."))
                .with_details(json!({ "sha": sha256_file(&f.real).ok() })));
        }
        fs::rename(&tmp, &target)?;
        Ok(())
    })();
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done?;
    let mtime = fs::metadata(&target)?.modified().map(iso_of).unwrap_or_default();
    Ok(Written { path: rel.to_owned(), size: bytes.len() as u64, sha: sha256_hex(bytes), created: found.is_none(), mtime })
}

// ---------------------------------------------------------------------------
// fs.mkdir

async fn mkdir(fs: Arc<Fs>, ctx: Ctx, a: PathArgs) -> Result<Value> {
    path_arg(&a.path, true)?;
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let (root, rel) = (repo.root.clone(), a.path);
    let (path, created) = blocking(move || {
        change_path(&root, &rel)?;
        let dir = parent_of(&root, &rel, true)?.join(base_of(&rel));
        match fs::symlink_metadata(&dir) {
            Ok(_) => {
                let real = dir.canonicalize().map_err(|_| EngineError::path("The symlink points to nothing."))?;
                if !fs::metadata(&real)?.is_dir() {
                    return Err(EngineError::conflict(format!("\"{rel}\" is a file.")));
                }
                check_real(&root, &real)?;
                Ok((rel, false))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                match fs::create_dir(&dir) {
                    Ok(()) => Ok((rel, true)),
                    // Another process made it first.
                    Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && dir.is_dir() => Ok((rel, false)),
                    Err(e) => Err(e.into()),
                }
            }
            Err(e) => Err(e.into()),
        }
    })
    .await?;
    fs.changed(&ctx.core, &repo.id, std::slice::from_ref(&path), "mkdir");
    Ok(json!({ "path": path, "created": created }))
}

// ---------------------------------------------------------------------------
// fs.rename

async fn rename(fs: Arc<Fs>, ctx: Ctx, a: FromTo) -> Result<Value> {
    path_arg(&a.from, true)?;
    path_arg(&a.to, true)?;
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let root = repo.root.clone();
    let (from, to) = (a.from.clone(), a.to.clone());
    blocking(move || rename_path(&root, &from, &to)).await?;
    fs.changed(&ctx.core, &repo.id, &[a.from.clone(), a.to.clone()], "rename");
    Ok(json!({ "from": a.from, "to": a.to }))
}

fn rename_path(root: &Path, from: &str, to: &str) -> Result<()> {
    change_leaf(root, from)?;
    change_leaf(root, to)?;
    let folded = |s: &str| s.split('/').map(fold).collect::<Vec<_>>();
    let (a, b) = (folded(from), folded(to));
    if b.len() > a.len() && a.iter().zip(&b).all(|(x, y)| x == y) {
        return Err(EngineError::invalid("A folder cannot go into itself."));
    }
    let source = parent_of(root, from, false)?.join(base_of(from));
    let source_meta = fs::symlink_metadata(&source)
        .map_err(|_| EngineError::not_found(format!("\"{from}\" does not exist.")))?;
    if disk_git(root, &source) {
        return Err(git_refused());
    }
    let target = parent_of(root, to, true)?.join(base_of(to));
    if let Ok(existing) = fs::symlink_metadata(&target) {
        // A new case for the name of the same file ("readme.md" to "README.md") is a rename.
        let same_entry = source.parent() == target.parent()
            && fold(base_of(from)) == fold(base_of(to))
            && existing.ino() == source_meta.ino()
            && existing.dev() == source_meta.dev();
        if !same_entry {
            return Err(EngineError::conflict(format!("\"{to}\" exists already.")));
        }
    }
    fs::rename(&source, &target)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// The trash

pub(crate) fn trash_dir(core: &Core, repo_id: &str) -> PathBuf {
    core.data_dir.join("trash").join(repo_id)
}

/// A new folder in the trash for one removal.
fn trash_slot(trash: &Path) -> Result<(String, PathBuf)> {
    make_private_dir(trash)?;
    let stamp = enigma_core::time::now_iso().replace([':', '.'], "-");
    let tag: [u8; 3] = random_bytes();
    let name = format!("{stamp}-{}", crate::hex(&tag));
    let slot = trash.join(&name);
    fs::DirBuilder::new().mode(0o700).create(&slot)?;
    Ok((name, slot))
}

fn remove_any(path: &Path) -> std::io::Result<()> {
    if fs::symlink_metadata(path)?.is_dir() { fs::remove_dir_all(path) } else { fs::remove_file(path) }
}

/// Copy a file, a folder tree or a link, with its modes. Links stay links.
fn copy_tree(from: &Path, to: &Path) -> std::io::Result<()> {
    let meta = fs::symlink_metadata(from)?;
    let kind = meta.file_type();
    if kind.is_symlink() {
        std::os::unix::fs::symlink(fs::read_link(from)?, to)
    } else if kind.is_dir() {
        fs::create_dir(to)?;
        for entry in fs::read_dir(from)? {
            let entry = entry?;
            copy_tree(&entry.path(), &to.join(entry.file_name()))?;
        }
        fs::set_permissions(to, meta.permissions())
    } else if kind.is_file() {
        fs::copy(from, to).map(|_| ())
    } else {
        Ok(())
    }
}

/// Move a path. A move across disks becomes a copy and a remove; the source
/// goes only after the copy is whole.
fn move_path(from: &Path, to: &Path) -> Result<()> {
    match fs::rename(from, to) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::CrossesDevices => {
            if let Err(e) = copy_tree(from, to) {
                let _ = remove_any(to);
                return Err(e.into());
            }
            remove_any(from)?;
            Ok(())
        }
        Err(e) => Err(e.into()),
    }
}

async fn remove(fs: Arc<Fs>, ctx: Ctx, a: PathArgs) -> Result<Value> {
    path_arg(&a.path, true)?;
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let trash = trash_dir(&ctx.core, &repo.id);
    let (root, rel) = (repo.root.clone(), a.path);
    let (path, trashed) = blocking(move || {
        change_leaf(&root, &rel)?;
        let leaf = parent_of(&root, &rel, false)?.join(base_of(&rel));
        let link = fs::symlink_metadata(&leaf).map_err(|_| EngineError::not_found(format!("\"{rel}\" does not exist.")))?;
        if disk_git(&root, &leaf) {
            return Err(git_refused());
        }
        // A folder that holds a git folder (a repo inside the project) stays.
        if link.is_dir() && fs::symlink_metadata(leaf.join(".git")).is_ok() {
            return Err(EngineError::path("This folder holds a git repo. Moss does not remove it."));
        }
        let (slot_name, slot) = trash_slot(&trash)?;
        let dest = slot.join(&rel);
        let moved = (|| -> Result<()> {
            if let Some(parent) = dest.parent() {
                fs::DirBuilder::new().recursive(true).mode(0o700).create(parent)?;
            }
            move_path(&leaf, &dest)
        })();
        if let Err(e) = moved {
            // Nothing moved: the empty slot goes away. A half copy never stays.
            let _ = fs::remove_dir_all(&slot);
            return Err(e);
        }
        Ok((rel.clone(), format!("{slot_name}/{rel}")))
    })
    .await?;
    fs.changed(&ctx.core, &repo.id, std::slice::from_ref(&path), "remove");
    Ok(json!({ "path": path, "trash": trashed }))
}

async fn restore(fs: Arc<Fs>, ctx: Ctx, a: RestoreArgs) -> Result<Value> {
    if a.trash.is_empty() || a.trash.len() > 4096 {
        return Err(EngineError::invalid("Give the path that remove gave."));
    }
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let trash = trash_dir(&ctx.core, &repo.id);
    let root = repo.root.clone();
    let value = a.trash;
    let path = blocking(move || restore_path(&root, &trash, &value)).await?;
    fs.changed(&ctx.core, &repo.id, std::slice::from_ref(&path), "create");
    Ok(json!({ "path": path }))
}

/// Move a removed path back from the trash to its first place.
fn restore_path(root: &Path, trash: &Path, value: &str) -> Result<String> {
    let bad = || EngineError::path("Give the path that remove gave.");
    check_rel(value).map_err(|_| bad())?;
    let parts: Vec<&str> = value.split('/').collect();
    if parts.len() < 2 {
        return Err(bad());
    }
    let trash = trash.canonicalize().map_err(|_| EngineError::not_found("The trash has no such entry."))?;
    let source = parts.iter().fold(trash.clone(), |p, part| p.join(part));
    let folder = source
        .parent()
        .and_then(|p| p.canonicalize().ok())
        .ok_or_else(|| EngineError::not_found("The trash has no such entry."))?;
    if !source.starts_with(&trash) || !folder.starts_with(&trash) {
        return Err(EngineError::path("The path is outside the trash of this project."));
    }
    if fs::symlink_metadata(&source).is_err() {
        return Err(EngineError::not_found("The trash has no such entry."));
    }
    let rel = parts[1..].join("/");
    change_path(root, &rel)?;
    if taken(root, &rel) {
        return Err(EngineError::conflict(format!("\"{rel}\" exists again.")));
    }
    let dest = parent_of(root, &rel, true)?.join(base_of(&rel));
    if fs::symlink_metadata(&dest).is_ok() {
        return Err(EngineError::conflict(format!("\"{rel}\" exists again.")));
    }
    move_path(&source, &dest)?;
    // The empty folders that the removal left in its slot go away.
    let mut at = source.parent().map(Path::to_path_buf);
    while let Some(dir) = at {
        if dir == trash || !dir.starts_with(&trash) || fs::remove_dir(&dir).is_err() {
            break;
        }
        at = dir.parent().map(Path::to_path_buf);
    }
    Ok(rel)
}

// ---------------------------------------------------------------------------
// fs.copy

async fn copy(fs: Arc<Fs>, ctx: Ctx, a: FromTo) -> Result<Value> {
    path_arg(&a.from, true)?;
    path_arg(&a.to, true)?;
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let root = repo.root.clone();
    let (from, to) = (a.from, a.to);
    let out = blocking(move || copy_path(&root, &from, &to)).await?;
    fs.changed(&ctx.core, &repo.id, std::slice::from_ref(&out.to), "create");
    Ok(json!({ "from": out.from, "to": out.to, "files": out.files, "skipped": out.skipped }))
}

pub(crate) struct Copied {
    from: String,
    to: String,
    files: usize,
    skipped: Vec<String>,
}

/// Copy a file or a folder tree inside the project, at most 2000 files. Git
/// folders and links stay out, and the answer lists what stayed out.
fn copy_path(root: &Path, from: &str, to: &str) -> Result<Copied> {
    change_path(root, from)?;
    change_path(root, to)?;
    let source = parent_of(root, from, false)?.join(base_of(from));
    let link = fs::symlink_metadata(&source).map_err(|_| EngineError::not_found(format!("\"{from}\" does not exist.")))?;
    if disk_git(root, &source) {
        return Err(git_refused());
    }
    let real = if link.file_type().is_symlink() {
        let real = source.canonicalize().map_err(|_| EngineError::path("The symlink points to nothing."))?;
        check_real(root, &real)?;
        real
    } else {
        source
    };
    let info = fs::metadata(&real)?;
    if !info.is_file() && !info.is_dir() {
        return Err(EngineError::path(format!("\"{from}\" is not a file or a folder.")));
    }
    if info.is_dir() {
        let folded = |s: &str| s.split('/').map(fold).collect::<Vec<_>>();
        let (a, b) = (folded(from), folded(to));
        if b.len() >= a.len() && a.iter().zip(&b).all(|(x, y)| x == y) {
            return Err(EngineError::invalid("A folder cannot go into itself."));
        }
        // The folder of the target may be the source itself, reached through a link.
        if parent_of(root, to, false).is_ok_and(|p| p.starts_with(&real)) {
            return Err(EngineError::invalid("A folder cannot go into itself."));
        }
    }
    if taken(root, to) {
        return Err(EngineError::conflict(format!("\"{to}\" exists already.")));
    }

    let mut plan: Vec<(String, bool)> = Vec::new();
    let mut skipped: Vec<String> = Vec::new();
    let mut files = 0usize;
    let mut skip = |sub: String| {
        if skipped.len() < MAX_SKIPPED {
            skipped.push(sub);
        }
    };
    if info.is_file() {
        files = 1;
    } else {
        let mut stack = vec![String::new()];
        while let Some(sub) = stack.pop() {
            let dir = if sub.is_empty() { real.clone() } else { real.join(&sub) };
            let mut entries: Vec<fs::DirEntry> = fs::read_dir(&dir)?.flatten().collect();
            entries.sort_by_key(|e| e.file_name());
            for entry in entries {
                let name = entry.file_name().to_string_lossy().into_owned();
                let at = if sub.is_empty() { name.clone() } else { format!("{sub}/{name}") };
                let Ok(kind) = entry.file_type() else {
                    skip(at);
                    continue;
                };
                if entry.file_name().to_str().is_none() || kind.is_symlink() || is_git_name(&name) {
                    skip(at);
                } else if kind.is_dir() {
                    plan.push((at.clone(), true));
                    stack.push(at);
                    if plan.len() > MAX_COPY_FILES * 2 {
                        return Err(EngineError::limit("The folder has too many folders to copy."));
                    }
                } else if kind.is_file() {
                    plan.push((at, false));
                    files += 1;
                    if files > MAX_COPY_FILES {
                        return Err(EngineError::limit(format!("A copy takes {MAX_COPY_FILES} files at most.")));
                    }
                } else {
                    skip(at);
                }
            }
        }
    }

    let parent = parent_of(root, to, true)?;
    let leaf = parent.join(base_of(to));
    let tmp = parent.join(tmp_name(base_of(to)));
    let done = (|| -> Result<()> {
        if info.is_file() {
            fs::copy(&real, &tmp)?;
        } else {
            fs::create_dir(&tmp)?;
            for (sub, is_dir) in &plan {
                let dest = tmp.join(sub);
                if *is_dir {
                    fs::create_dir(&dest)?;
                    continue;
                }
                let abs = real.join(sub);
                if !fs::symlink_metadata(&abs)?.is_file() {
                    return Err(EngineError::conflict(format!("\"{sub}\" changed during the copy.")));
                }
                fs::copy(&abs, &dest)?;
            }
            // The modes of the folders, deepest first, so a read-only folder is the last change.
            for (sub, _) in plan.iter().rev().filter(|(_, d)| *d) {
                fs::set_permissions(tmp.join(sub), fs::metadata(real.join(sub))?.permissions())?;
            }
            fs::set_permissions(&tmp, info.permissions())?;
        }
        if fs::symlink_metadata(&leaf).is_ok() {
            return Err(EngineError::conflict(format!("\"{to}\" exists already.")));
        }
        fs::rename(&tmp, &leaf)?;
        Ok(())
    })();
    if done.is_err() {
        // A read-only folder in the copy would stop its own removal.
        let _ = remove_tree(&tmp);
    }
    done?;
    Ok(Copied { from: from.to_owned(), to: to.to_owned(), files, skipped })
}

/// Remove a tree, also when the copy gave a folder no write mode.
fn remove_tree(path: &Path) -> std::io::Result<()> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.is_dir() {
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
            for entry in fs::read_dir(path)?.flatten() {
                let _ = remove_tree(&entry.path());
            }
            return fs::remove_dir(path);
        }
        return fs::remove_file(path);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use crate::testkit::Kit;
    use serde_json::json;
    use std::os::unix::fs::PermissionsExt;

    fn code(r: Result<serde_json::Value, enigma_core::EngineError>) -> String {
        r.unwrap_err().code.to_owned()
    }

    #[tokio::test]
    async fn write_needs_consent() {
        let kit = Kit::new().await;
        kit.put("a.txt", b"old");
        let e = kit.call("fs.write", json!({ "repoId": kit.id(), "path": "a.txt", "content": "new" })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
        assert_eq!(e.details.unwrap()["consent"], "needed");
        assert_eq!(kit.read("a.txt"), "old");
        for (name, args) in [
            ("fs.mkdir", json!({ "repoId": kit.id(), "path": "d" })),
            ("fs.rename", json!({ "repoId": kit.id(), "from": "a.txt", "to": "b.txt" })),
            ("fs.remove", json!({ "repoId": kit.id(), "path": "a.txt" })),
            ("fs.restore", json!({ "repoId": kit.id(), "trash": "x/y" })),
            ("fs.copy", json!({ "repoId": kit.id(), "from": "a.txt", "to": "c.txt" })),
        ] {
            assert_eq!(code(kit.call(name, args).await), "E_DENIED", "{name}");
        }
        assert!(kit.path("a.txt").exists() && !kit.path("b.txt").exists() && !kit.path("d").exists());
    }

    #[tokio::test]
    async fn write_update_create_and_conflict() {
        let kit = Kit::writable().await;
        kit.put("a.txt", b"old");
        let id = kit.id();
        let base = crate::sha256_hex(b"old");
        let r = kit
            .call("fs.write", json!({ "repoId": id, "path": "a.txt", "content": "new text", "baseSha": base }))
            .await
            .unwrap();
        assert_eq!(r["path"], "a.txt");
        assert_eq!(r["size"], 8);
        assert_eq!(r["sha"], crate::sha256_hex(b"new text"));
        assert_eq!(r["created"], false);
        assert!(r["mtime"].as_str().unwrap().ends_with('Z'));
        assert_eq!(kit.read("a.txt"), "new text");
        // The file changed on disk since the editor read it: nothing is lost.
        let e = kit
            .call("fs.write", json!({ "repoId": id, "path": "a.txt", "content": "mine", "baseSha": base }))
            .await
            .unwrap_err();
        assert_eq!(e.code, "E_CONFLICT");
        assert_eq!(e.details.unwrap()["sha"], crate::sha256_hex(b"new text"));
        assert_eq!(kit.read("a.txt"), "new text");
        // A missing file is not created unless asked.
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": id, "path": "n/b.txt", "content": "x" })).await), "E_NOT_FOUND");
        let r = kit
            .call("fs.write", json!({ "repoId": id, "path": "n/m/b.txt", "content": "x", "create": true }))
            .await
            .unwrap();
        assert_eq!(r["created"], true);
        assert_eq!(kit.read("n/m/b.txt"), "x");
        assert_eq!(
            code(kit.call("fs.write", json!({ "repoId": id, "path": "n/m/b.txt", "content": "y", "create": true })).await),
            "E_CONFLICT"
        );
        // A null base is fine.
        kit.call("fs.write", json!({ "repoId": id, "path": "a.txt", "content": "z", "baseSha": null })).await.unwrap();
        assert_eq!(kit.read("a.txt"), "z");
        // No temporary file stays.
        let names: Vec<String> =
            std::fs::read_dir(kit.root()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert!(names.iter().all(|n| !n.ends_with(".tmp")), "{names:?}");
        let events = kit.drain().await;
        assert!(events.iter().any(|e| e.event == "fs.changed" && e.data["kind"] == "write" && e.data["paths"][0] == "a.txt"));
        assert!(events.iter().any(|e| e.event == "fs.changed" && e.data["kind"] == "create"));
    }

    #[tokio::test]
    async fn write_keeps_the_mode_and_follows_links() {
        let kit = Kit::writable().await;
        kit.put("run.sh", b"#!/bin/sh\n");
        std::fs::set_permissions(kit.path("run.sh"), std::fs::Permissions::from_mode(0o775)).unwrap();
        kit.put("real.txt", b"one");
        std::os::unix::fs::symlink("real.txt", kit.path("link.txt")).unwrap();
        kit.call("fs.write", json!({ "repoId": kit.id(), "path": "run.sh", "content": "#!/bin/sh\necho\n" })).await.unwrap();
        assert_eq!(std::fs::metadata(kit.path("run.sh")).unwrap().permissions().mode() & 0o7777, 0o775);
        kit.call("fs.write", json!({ "repoId": kit.id(), "path": "link.txt", "content": "two" })).await.unwrap();
        assert_eq!(kit.read("real.txt"), "two");
        assert!(std::fs::symlink_metadata(kit.path("link.txt")).unwrap().file_type().is_symlink());
    }

    #[tokio::test]
    async fn write_refuses_bad_paths() {
        let kit = Kit::writable().await;
        let out = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(out.path(), kit.path("out")).unwrap();
        std::fs::create_dir(kit.path(".git")).unwrap();
        kit.put("d/x", b"x");
        let id = kit.id();
        for path in [".git/config", ".GIT/config", "a/.git/x", "../x", "/etc/x", "out/x"] {
            let r = kit.call("fs.write", json!({ "repoId": id, "path": path, "content": "x", "create": true })).await;
            assert_eq!(code(r), "E_PATH", "{path}");
        }
        assert!(!out.path().join("x").exists());
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": id, "path": "d", "content": "x" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": id, "path": "d/x/y", "content": "x", "create": true })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": id, "path": "a", "content": "x", "baseSha": "zz" })).await), "E_INVALID");
        // More than 8 MB of bytes is a limit; more than 8 Mi characters is not a valid text.
        let big = "é".repeat(4 * 1024 * 1024 + 1);
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": id, "path": "a", "content": big, "create": true })).await), "E_LIMIT");
        let long = "x".repeat(8 * 1024 * 1024 + 1);
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": id, "path": "a", "content": long, "create": true })).await), "E_INVALID");
        assert!(!kit.path("a").exists());
    }

    #[tokio::test]
    async fn secret_files_are_written_like_any_file() {
        let kit = Kit::writable().await;
        kit.call("fs.write", json!({ "repoId": kit.id(), "path": ".env", "content": "A=1\n", "create": true })).await.unwrap();
        kit.call("fs.write", json!({ "repoId": kit.id(), "path": ".env", "content": "A=2\n" })).await.unwrap();
        assert_eq!(kit.read(".env"), "A=2\n");
    }

    #[tokio::test]
    async fn mkdir_and_rename() {
        let kit = Kit::writable().await;
        let id = kit.id();
        let r = kit.call("fs.mkdir", json!({ "repoId": id, "path": "a/b" })).await.unwrap();
        assert_eq!(r["created"], true);
        assert!(kit.path("a/b").is_dir());
        let r = kit.call("fs.mkdir", json!({ "repoId": id, "path": "a/b" })).await.unwrap();
        assert_eq!(r["created"], false);
        kit.put("f.txt", b"x");
        assert_eq!(code(kit.call("fs.mkdir", json!({ "repoId": id, "path": "f.txt" })).await), "E_CONFLICT");
        assert_eq!(code(kit.call("fs.mkdir", json!({ "repoId": id, "path": ".git" })).await), "E_PATH");

        let r = kit.call("fs.rename", json!({ "repoId": id, "from": "f.txt", "to": "a/b/g.txt" })).await.unwrap();
        assert_eq!(r["to"], "a/b/g.txt");
        assert_eq!(kit.read("a/b/g.txt"), "x");
        assert!(!kit.path("f.txt").exists());
        kit.put("h.txt", b"h");
        assert_eq!(code(kit.call("fs.rename", json!({ "repoId": id, "from": "h.txt", "to": "a/b/g.txt" })).await), "E_CONFLICT");
        assert_eq!(code(kit.call("fs.rename", json!({ "repoId": id, "from": "nope", "to": "z" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.rename", json!({ "repoId": id, "from": "h.txt", "to": ".git/h" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.rename", json!({ "repoId": id, "from": "a", "to": "a/b/c" })).await), "E_INVALID");
        let events = kit.drain().await;
        assert!(events.iter().any(|e| e.data["kind"] == "rename" && e.data["paths"] == json!(["f.txt", "a/b/g.txt"])));
    }

    #[tokio::test]
    async fn rename_may_change_only_the_case() {
        let kit = Kit::writable().await;
        kit.put("readme.md", b"x");
        let r = kit.call("fs.rename", json!({ "repoId": kit.id(), "from": "readme.md", "to": "README.md" })).await;
        // On a disk that keeps the case apart this is an ordinary rename, on a Mac it is the same entry.
        assert!(r.is_ok(), "{r:?}");
        let names: Vec<String> =
            std::fs::read_dir(kit.root()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["README.md"]);
    }

    #[tokio::test]
    async fn remove_goes_to_the_trash_and_restores() {
        let kit = Kit::writable().await;
        let id = kit.id();
        kit.put("src/a.ts", b"A");
        kit.put("src/sub/b.ts", b"B");
        let r = kit.call("fs.remove", json!({ "repoId": id, "path": "src/a.ts" })).await.unwrap();
        assert_eq!(r["path"], "src/a.ts");
        let trash = r["trash"].as_str().unwrap().to_owned();
        assert!(trash.ends_with("/src/a.ts"), "{trash}");
        assert!(!kit.path("src/a.ts").exists());
        assert!(crate::edit::trash_dir(&kit.core, id).join(&trash).is_file());
        let back = kit.call("fs.restore", json!({ "repoId": id, "trash": trash })).await.unwrap();
        assert_eq!(back["path"], "src/a.ts");
        assert_eq!(kit.read("src/a.ts"), "A");
        // The empty slot went away.
        assert_eq!(std::fs::read_dir(crate::edit::trash_dir(&kit.core, id)).unwrap().count(), 0);
        // A folder, with its files.
        let r = kit.call("fs.remove", json!({ "repoId": id, "path": "src" })).await.unwrap();
        assert!(!kit.path("src").exists());
        kit.put("src/new.ts", b"N");
        let trash = r["trash"].as_str().unwrap().to_owned();
        // The place is taken again: a restore does not write over it.
        assert_eq!(code(kit.call("fs.restore", json!({ "repoId": id, "trash": trash })).await), "E_CONFLICT");
        std::fs::remove_dir_all(kit.path("src")).unwrap();
        kit.call("fs.restore", json!({ "repoId": id, "trash": trash })).await.unwrap();
        assert_eq!(kit.read("src/sub/b.ts"), "B");
        assert_eq!(kit.read("src/a.ts"), "A");
    }

    #[tokio::test]
    async fn remove_and_restore_refusals() {
        let kit = Kit::writable().await;
        let id = kit.id();
        std::fs::create_dir_all(kit.path("nested/.git")).unwrap();
        kit.put("a.txt", b"x");
        assert_eq!(code(kit.call("fs.remove", json!({ "repoId": id, "path": "nope" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.remove", json!({ "repoId": id, "path": ".git" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.remove", json!({ "repoId": id, "path": "nested" })).await), "E_PATH");
        assert!(kit.path("nested").is_dir());
        for bad in ["a", "../x/y", "/etc/passwd", "x/../../y", "a\\b", ""] {
            let r = kit.call("fs.restore", json!({ "repoId": id, "trash": bad })).await;
            assert!(matches!(code(r).as_str(), "E_PATH" | "E_INVALID"), "{bad}");
        }
        assert_eq!(code(kit.call("fs.restore", json!({ "repoId": id, "trash": "2026/a.txt" })).await), "E_NOT_FOUND");
        // A trash entry of another project is not reachable: ids differ.
        let r = kit.call("fs.remove", json!({ "repoId": id, "path": "a.txt" })).await.unwrap();
        let trash = r["trash"].as_str().unwrap().to_owned();
        let other = tempfile::tempdir().unwrap();
        let (other_repo, _) = kit.core.repos.mount(other.path()).unwrap();
        kit.core.repos.set(&other_repo.id, enigma_core::Scope::Write, true).unwrap();
        assert_eq!(code(kit.call("fs.restore", json!({ "repoId": other_repo.id, "trash": trash })).await), "E_NOT_FOUND");
    }

    #[tokio::test]
    async fn copy_a_file_and_a_folder() {
        let kit = Kit::writable().await;
        let id = kit.id();
        kit.put("a/x.txt", b"x");
        kit.put("a/sub/y.txt", b"y");
        kit.put("a/.env", b"K=1");
        std::fs::create_dir_all(kit.path("a/.git")).unwrap();
        kit.put("a/.git/config", b"c");
        std::os::unix::fs::symlink("x.txt", kit.path("a/link")).unwrap();
        let r = kit.call("fs.copy", json!({ "repoId": id, "from": "a/x.txt", "to": "x2.txt" })).await.unwrap();
        assert_eq!(r["files"], 1);
        assert_eq!(kit.read("x2.txt"), "x");
        let r = kit.call("fs.copy", json!({ "repoId": id, "from": "a", "to": "b" })).await.unwrap();
        assert_eq!(r["files"], 3);
        let mut skipped: Vec<String> = r["skipped"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().into()).collect();
        skipped.sort();
        assert_eq!(skipped, [".git", "link"]);
        assert_eq!(kit.read("b/sub/y.txt"), "y");
        assert_eq!(kit.read("b/.env"), "K=1");
        assert!(!kit.path("b/.git").exists());
        assert_eq!(code(kit.call("fs.copy", json!({ "repoId": id, "from": "a", "to": "b" })).await), "E_CONFLICT");
        assert_eq!(code(kit.call("fs.copy", json!({ "repoId": id, "from": "a", "to": "a/inner" })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.copy", json!({ "repoId": id, "from": "nope", "to": "z" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.copy", json!({ "repoId": id, "from": "a/.git/config", "to": "z" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.copy", json!({ "repoId": id, "from": "a/x.txt", "to": ".git/x" })).await), "E_PATH");
        let names: Vec<String> =
            std::fs::read_dir(kit.root()).unwrap().map(|e| e.unwrap().file_name().to_string_lossy().into_owned()).collect();
        assert!(names.iter().all(|n| !n.ends_with(".tmp")), "{names:?}");
    }

    #[tokio::test]
    async fn copy_stops_at_two_thousand_files() {
        let kit = Kit::writable().await;
        std::fs::create_dir(kit.path("many")).unwrap();
        for i in 0..2001 {
            std::fs::write(kit.path(&format!("many/f{i}")), b"x").unwrap();
        }
        let e = kit.call("fs.copy", json!({ "repoId": kit.id(), "from": "many", "to": "many2" })).await.unwrap_err();
        assert_eq!(e.code, "E_LIMIT");
        assert!(!kit.path("many2").exists());
    }

    #[tokio::test]
    async fn two_saves_from_the_same_version_do_not_lose_data() {
        let kit = Kit::writable().await;
        kit.put("a.txt", b"v0");
        let base = crate::sha256_hex(b"v0");
        let id = kit.id();
        let one = kit.call("fs.write", json!({ "repoId": id, "path": "a.txt", "content": "from one", "baseSha": base }));
        let two = kit.call("fs.write", json!({ "repoId": id, "path": "a.txt", "content": "from two", "baseSha": base }));
        let (one, two) = tokio::join!(one, two);
        // The changes run one after the other: the second sees the first and stops.
        assert_eq!(one.is_ok() as u8 + two.is_ok() as u8, 1, "{one:?} {two:?}");
        let loser = one.err().or(two.err()).unwrap();
        assert_eq!(loser.code, "E_CONFLICT");
        assert!(matches!(kit.read("a.txt").as_str(), "from one" | "from two"));
    }

    #[tokio::test]
    async fn losing_the_consent_stops_changes() {
        let kit = Kit::writable().await;
        kit.put("a.txt", b"x");
        kit.call("fs.mkdir", json!({ "repoId": kit.id(), "path": "d" })).await.unwrap();
        kit.core.repos.set(kit.id(), enigma_core::Scope::Write, false).unwrap();
        assert_eq!(code(kit.call("fs.remove", json!({ "repoId": kit.id(), "path": "a.txt" })).await), "E_DENIED");
        assert_eq!(code(kit.call("fs.write", json!({ "repoId": kit.id(), "path": "a.txt", "content": "y" })).await), "E_DENIED");
        assert_eq!(kit.read("a.txt"), "x");
        // Reading stays open.
        kit.call("fs.read", json!({ "repoId": kit.id(), "path": "a.txt" })).await.unwrap();
    }

    #[tokio::test]
    async fn links_never_lead_out_or_into_the_git_folder() {
        let kit = Kit::writable().await;
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("secret.txt"), "outside").unwrap();
        std::os::unix::fs::symlink(outside.path(), kit.path("out")).unwrap();
        std::fs::create_dir(kit.path(".git")).unwrap();
        std::fs::write(kit.path(".git/config"), "[core]").unwrap();
        std::os::unix::fs::symlink(".git", kit.path("viaLink")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.txt"), kit.path("secret-link")).unwrap();
        kit.put("a.txt", b"a");
        let id = kit.id();
        for (name, args) in [
            ("fs.rename", json!({ "repoId": id, "from": "a.txt", "to": "out/a.txt" })),
            ("fs.rename", json!({ "repoId": id, "from": "out/secret.txt", "to": "b.txt" })),
            ("fs.copy", json!({ "repoId": id, "from": "out", "to": "copy" })),
            ("fs.copy", json!({ "repoId": id, "from": "secret-link", "to": "copy.txt" })),
            ("fs.remove", json!({ "repoId": id, "path": "out/secret.txt" })),
            ("fs.mkdir", json!({ "repoId": id, "path": "out/new" })),
            ("fs.write", json!({ "repoId": id, "path": "secret-link", "content": "x" })),
            ("fs.write", json!({ "repoId": id, "path": "viaLink/config", "content": "x" })),
            ("fs.write", json!({ "repoId": id, "path": "viaLink/new", "content": "x", "create": true })),
            ("fs.rename", json!({ "repoId": id, "from": "a.txt", "to": "viaLink/a.txt" })),
            ("fs.upload.begin", json!({ "repoId": id, "path": "out/up.bin", "size": 1 })),
        ] {
            assert_eq!(code(kit.call(name, args.clone()).await), "E_PATH", "{name} {args}");
        }
        assert_eq!(std::fs::read_to_string(outside.path().join("secret.txt")).unwrap(), "outside");
        assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 1);
        assert_eq!(kit.read(".git/config"), "[core]");
        // Removing the link itself is fine: the target stays.
        kit.call("fs.remove", json!({ "repoId": id, "path": "secret-link" })).await.unwrap();
        assert!(outside.path().join("secret.txt").exists());
    }

    #[tokio::test]
    async fn the_trash_keeps_links_and_modes() {
        let kit = Kit::writable().await;
        kit.put("d/run.sh", b"#!/bin/sh\n");
        std::fs::set_permissions(kit.path("d/run.sh"), std::fs::Permissions::from_mode(0o750)).unwrap();
        std::os::unix::fs::symlink("run.sh", kit.path("d/link")).unwrap();
        let r = kit.call("fs.remove", json!({ "repoId": kit.id(), "path": "d" })).await.unwrap();
        kit.call("fs.restore", json!({ "repoId": kit.id(), "trash": r["trash"] })).await.unwrap();
        assert_eq!(std::fs::metadata(kit.path("d/run.sh")).unwrap().permissions().mode() & 0o7777, 0o750);
        assert_eq!(std::fs::read_link(kit.path("d/link")).unwrap().to_str(), Some("run.sh"));
        let events = kit.drain().await;
        assert!(events.iter().any(|e| e.data["kind"] == "remove" && e.data["paths"] == json!(["d"])));
        assert!(events.iter().any(|e| e.data["kind"] == "create" && e.data["paths"] == json!(["d"])));
        // The moves across disks copy a whole tree, with links and modes.
        let src = tempfile::tempdir().unwrap();
        std::fs::create_dir(src.path().join("t")).unwrap();
        std::fs::write(src.path().join("t/f"), "f").unwrap();
        std::os::unix::fs::symlink("f", src.path().join("t/l")).unwrap();
        std::fs::set_permissions(src.path().join("t/f"), std::fs::Permissions::from_mode(0o640)).unwrap();
        let dst = tempfile::tempdir().unwrap();
        super::copy_tree(&src.path().join("t"), &dst.path().join("t")).unwrap();
        assert_eq!(std::fs::read_to_string(dst.path().join("t/f")).unwrap(), "f");
        assert_eq!(std::fs::metadata(dst.path().join("t/f")).unwrap().permissions().mode() & 0o7777, 0o640);
        assert_eq!(std::fs::read_link(dst.path().join("t/l")).unwrap().to_str(), Some("f"));
        super::remove_any(&dst.path().join("t")).unwrap();
        assert!(!dst.path().join("t").exists());
    }
}
