//! The changes that an assistant proposes: the check of a change (a suggestion), the write of a
//! kept change, and the undo of a kept change.
//!
//! A change can be edits (old text to new text, from Claude), the whole new text (from
//! Antigravity) or a unified diff (from Codex). Each one gets the same checks: a clean path in
//! the project, no secret file, no git folder, a text file under 1 MB, and a diff under 1 MB.
//!
//! The write has the rules of `fs.write` of Enigma: the path stays in the project after its
//! links, the git folder never changes, the file changes in one step (a temporary file, then a
//! rename), keeps its mode, and with a base SHA refuses a file that changed on disk.

use crate::diff::{Edit, apply_edits, apply_patch, unified_diff};
use crate::secrets::{HIDE_SECRET_FILES, is_git_folder, secret_reason};
use crate::util::{new_id, now_iso};
use enigma_core::paths::{check_rel, rel_of};
use enigma_core::store::random_bytes;
use enigma_core::{EngineError, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

/// The largest file after a change, and the largest diff.
pub const MAX_TEXT: usize = 1024 * 1024;
const MAX_DIFF: usize = 1024 * 1024;
/// The most bytes of a file that a write takes (as `fs.write`).
const MAX_WRITE: usize = 8 * 1024 * 1024;

/// A change that waits for you to keep it: what Moss shows as a diff.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub id: String,
    pub path: String,
    pub summary: String,
    pub is_new: bool,
    /// The SHA-256 of the file when the change was made (null for a new file).
    pub base_sha: Option<String>,
    pub edits: Vec<Edit>,
    pub diff: String,
    pub added: usize,
    pub removed: usize,
    pub created_at: String,
}

pub enum ChangeBody {
    Edits(Vec<Edit>),
    Content(String),
    Patch(String),
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let d = ring::digest::digest(&ring::digest::SHA256, bytes);
    d.as_ref().iter().map(|b| format!("{b:02x}")).collect()
}

/// A path of the project from what a program writes: "./src/a.ts", or an absolute path inside
/// the project. A path out of the project stays as it is, so the checks refuse it.
pub fn clean_relative(root: &Path, raw: &str) -> String {
    let mut path = raw.trim().to_owned();
    if Path::new(&path).is_absolute()
        && let Some(rel) = rel_of(root, &crate::util::real_of(Path::new(&path)))
    {
        path = rel;
    }
    while let Some(rest) = path.strip_prefix("./") {
        path = rest.to_owned();
    }
    path
}

fn git_refused() -> EngineError {
    EngineError::path("Moss changes the git folder only through Git.")
}

fn outside() -> EngineError {
    EngineError::path("A symlink points outside the project. Moss does not follow it.")
}

/// A real path (after links) that must stay in the project and out of the git folder.
fn check_real(root: &Path, real: &Path) -> Result<()> {
    let Some(rel) = rel_of(root, real) else { return Err(outside()) };
    if rel.split('/').any(is_git_folder) {
        return Err(git_refused());
    }
    Ok(())
}

/// The real folder of the parent of a path, in the project. With `make`, the missing folders
/// come first. Each folder is checked after its links.
fn parent_of(root: &Path, rel: &str, make: bool) -> Result<PathBuf> {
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

struct Found {
    real: PathBuf,
    mode: u32,
}

fn existing_file(root: &Path, leaf: &Path) -> Result<Option<Found>> {
    let link = match fs::symlink_metadata(leaf) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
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
    Ok(Some(Found { real, mode: meta.permissions().mode() & 0o7777 }))
}

fn base_of(rel: &str) -> &str {
    rel.rsplit('/').next().unwrap_or(rel)
}

/// The path of a change in a project: relative, no git folder, no empty path.
fn change_path(rel: &str) -> Result<()> {
    check_rel(rel)?;
    if rel.is_empty() {
        return Err(EngineError::path("Give the path of a file in the project."));
    }
    if rel.split('/').any(is_git_folder) {
        return Err(git_refused());
    }
    Ok(())
}

/// The text of a file of the project and its SHA, or None when the file is not there.
/// Only a text file under 1 MB.
fn read_text(root: &Path, rel: &str) -> Result<Option<(String, String)>> {
    let leaf = parent_of(root, rel, false).map(|p| p.join(base_of(rel)));
    let leaf = match leaf {
        Ok(l) => l,
        Err(e) if e.code == "E_NOT_FOUND" => return Ok(None),
        Err(e) => return Err(e),
    };
    let Some(found) = existing_file(root, &leaf)? else { return Ok(None) };
    let meta = fs::metadata(&found.real)?;
    if meta.len() as usize > MAX_TEXT {
        return Err(EngineError::invalid("Moss suggests changes only to text files under 1 MB."));
    }
    let bytes = fs::read(&found.real)?;
    let sha = sha256_hex(&bytes);
    let text = String::from_utf8(bytes)
        .map_err(|_| EngineError::invalid("Moss suggests changes only to text files under 1 MB."))?;
    Ok(Some((text, sha)))
}

/// Check a change of one file and make the suggestion that Moss shows. Nothing changes on disk.
pub fn make_suggestion(root: &Path, path: &str, body: ChangeBody, summary: &str) -> Result<Suggestion> {
    prepare(root, path, body, summary).map(|p| p.suggestion)
}

/// A checked change, with the text of the file before and after it.
pub struct Prepared {
    pub suggestion: Suggestion,
    /// The text before the change (empty for a new file).
    pub before: String,
    pub after: String,
}

/// Check a change of one file. Nothing changes on disk.
pub fn prepare(root: &Path, path: &str, body: ChangeBody, summary: &str) -> Result<Prepared> {
    let rel = clean_relative(root, path);
    change_path(&rel)?;
    if HIDE_SECRET_FILES
        && let Some(why) = secret_reason(&rel)
    {
        return Err(EngineError::new("E_SECRET_FILE", format!("Moss does not suggest changes to this path. {why}")));
    }
    let (before, base_sha, is_new) = match read_text(root, &rel)? {
        Some((text, sha)) => (text, Some(sha), false),
        None => (String::new(), None, true),
    };
    let (after, edits) = match body {
        ChangeBody::Edits(edits) => {
            let after = if is_new {
                if edits.len() != 1 || !edits[0].old.is_empty() {
                    return Err(EngineError::not_found(
                        "The file does not exist. For a new file, give one edit with an empty old text.",
                    ));
                }
                edits[0].new.clone()
            } else {
                apply_edits(&before, &edits)?
            };
            (after, edits)
        }
        ChangeBody::Content(content) => {
            let edits = vec![Edit { old: if is_new { String::new() } else { before.clone() }, new: content.clone() }];
            (content, edits)
        }
        ChangeBody::Patch(patch) => {
            let after = apply_patch(&before, &patch)?;
            let edits = vec![Edit { old: if is_new { String::new() } else { before.clone() }, new: after.clone() }];
            (after, edits)
        }
    };
    if after == before {
        return Err(EngineError::invalid("The change does not change the file."));
    }
    if after.len() > MAX_TEXT {
        return Err(EngineError::limit("The file after the change is larger than 1 MB. Suggest a smaller change."));
    }
    let diff = unified_diff(&rel, &before, &after);
    if diff.len() > MAX_DIFF {
        return Err(EngineError::limit("The diff of the change is larger than 1 MB. Suggest a smaller change."));
    }
    let added = diff.lines().filter(|l| l.starts_with('+') && !l.starts_with("+++")).count();
    let removed = diff.lines().filter(|l| l.starts_with('-') && !l.starts_with("---")).count();
    let suggestion = Suggestion {
        id: new_id("sg", 10),
        path: rel,
        summary: crate::util::cut(summary, 400),
        is_new,
        base_sha,
        edits,
        diff,
        added,
        removed,
        created_at: now_iso(),
    };
    Ok(Prepared { suggestion, before, after })
}

/// The text that a suggestion makes of the file (its edits, in order).
pub fn text_after(before: &str, s: &Suggestion) -> Result<String> {
    if s.is_new {
        return Ok(s.edits.first().map(|e| e.new.clone()).unwrap_or_default());
    }
    if let [only] = s.edits.as_slice()
        && only.old == before
    {
        return Ok(only.new.clone());
    }
    apply_edits(before, &s.edits)
}

#[derive(Debug)]
pub struct Written {
    pub sha: String,
    pub created: bool,
}

fn tmp_name(base: &str) -> String {
    format!(".{base}.{}.tmp", u64::from_be_bytes(random_bytes()))
}

/// Save a text file. `create` makes a new file (and its folders) and refuses an old one; else
/// the file must be there. With `base_sha`, a file that is not the one you saw is a conflict.
pub fn write_file(root: &Path, rel: &str, content: &str, base_sha: Option<&str>, create: bool) -> Result<Written> {
    change_path(rel)?;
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
        let now = sha256_hex(&fs::read(&f.real)?);
        if now != base {
            return Err(EngineError::conflict(format!("The file \"{rel}\" changed on disk after the assistant read it."))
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
        fs::rename(&tmp, &target)?;
        Ok(())
    })();
    if done.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    done?;
    Ok(Written { sha: sha256_hex(bytes), created: found.is_none() })
}

/// What an undo needs to know about a change that was written.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Applied {
    /// The text before the change, or None for a file that the change made.
    pub before: Option<String>,
    /// The SHA-256 of the file after the change.
    pub after_sha: String,
}

/// Undo a change that was written: only while the file is still what the change made it.
/// Returns true when the undo removed a file that the change had made.
pub fn undo_file(root: &Path, rel: &str, applied: &Applied) -> Result<bool> {
    change_path(rel)?;
    let parent = parent_of(root, rel, false)?;
    let leaf = parent.join(base_of(rel));
    let found = existing_file(root, &leaf)?
        .ok_or_else(|| EngineError::conflict(format!("The file \"{rel}\" is not there any more, so Moss cannot undo the change.")))?;
    let now = sha256_hex(&fs::read(&found.real)?);
    if now != applied.after_sha {
        return Err(EngineError::conflict(format!(
            "The file \"{rel}\" changed after the assistant wrote it. Moss does not undo over your changes."
        ))
        .with_details(json!({ "sha": now })));
    }
    match &applied.before {
        Some(before) => {
            write_file(root, rel, before, Some(&applied.after_sha), false)?;
            Ok(false)
        }
        None => {
            fs::remove_file(&found.real)?;
            Ok(true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn project() -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(root.join("src/a.ts"), "one\ntwo\nthree\n").unwrap();
        (dir, root)
    }

    fn edit(old: &str, new: &str) -> ChangeBody {
        ChangeBody::Edits(vec![Edit { old: old.to_owned(), new: new.to_owned() }])
    }

    #[test]
    fn a_suggestion_changes_nothing_on_disk() {
        let (_d, root) = project();
        let s = make_suggestion(&root, "src/a.ts", edit("two", "2"), "rename").unwrap();
        assert!(!s.is_new && s.added == 1 && s.removed == 1);
        assert!(s.diff.contains("-two") && s.diff.contains("+2"));
        assert_eq!(fs::read_to_string(root.join("src/a.ts")).unwrap(), "one\ntwo\nthree\n");
        assert_eq!(s.base_sha.as_deref(), Some(sha256_hex(b"one\ntwo\nthree\n").as_str()));
        let new = make_suggestion(&root, "src/new/b.ts", edit("", "x\n"), "").unwrap();
        assert!(new.is_new && new.base_sha.is_none());
        let patch = make_suggestion(&root, "./src/a.ts", ChangeBody::Patch("@@ -1,3 +1,3 @@\n one\n-two\n+TWO\n three\n".into()), "").unwrap();
        assert_eq!(patch.path, "src/a.ts");
        let abs = make_suggestion(&root, &root.join("src/a.ts").to_string_lossy(), ChangeBody::Content("x\n".into()), "").unwrap();
        assert_eq!(abs.path, "src/a.ts");
    }

    #[test]
    fn a_suggestion_is_refused_for_bad_input() {
        let (_d, root) = project();
        let code = |r: Result<Suggestion>| r.unwrap_err().code;
        assert_eq!(code(make_suggestion(&root, "../x", edit("", "a"), "")), "E_PATH");
        assert_eq!(code(make_suggestion(&root, ".git/config", edit("", "a"), "")), "E_PATH");
        assert_eq!(code(make_suggestion(&root, ".env", edit("", "a"), "")), "E_SECRET_FILE");
        assert_eq!(code(make_suggestion(&root, "", edit("", "a"), "")), "E_PATH");
        assert_eq!(code(make_suggestion(&root, "src/a.ts", edit("nope", "a"), "")), "E_INVALID");
        assert_eq!(code(make_suggestion(&root, "src/a.ts", edit("two", "two"), "")), "E_INVALID");
        assert_eq!(code(make_suggestion(&root, "src/missing.ts", edit("x", "y"), "")), "E_NOT_FOUND");
        assert_eq!(code(make_suggestion(&root, "src/big.ts", ChangeBody::Content("x".repeat(MAX_TEXT + 1)), "")), "E_LIMIT");
        fs::write(root.join("bin.dat"), [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(code(make_suggestion(&root, "bin.dat", edit("a", "b"), "")), "E_INVALID");
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
        assert_eq!(code(make_suggestion(&root, "out/x.ts", edit("", "a"), "")), "E_PATH");
    }

    #[test]
    fn write_then_undo() {
        let (_d, root) = project();
        let sha = sha256_hex(b"one\ntwo\nthree\n");
        let w = write_file(&root, "src/a.ts", "one\n2\nthree\n", Some(&sha), false).unwrap();
        assert!(!w.created);
        assert_eq!(fs::read_to_string(root.join("src/a.ts")).unwrap(), "one\n2\nthree\n");
        // A stale base is a conflict.
        assert_eq!(write_file(&root, "src/a.ts", "x", Some(&sha), false).unwrap_err().code, "E_CONFLICT");
        let applied = Applied { before: Some("one\ntwo\nthree\n".into()), after_sha: w.sha.clone() };
        assert!(!undo_file(&root, "src/a.ts", &applied).unwrap());
        assert_eq!(fs::read_to_string(root.join("src/a.ts")).unwrap(), "one\ntwo\nthree\n");
        // A new file, then its undo.
        let made = write_file(&root, "src/deep/new.ts", "hi\n", None, true).unwrap();
        assert!(made.created);
        assert_eq!(write_file(&root, "src/deep/new.ts", "again", None, true).unwrap_err().code, "E_CONFLICT");
        let applied = Applied { before: None, after_sha: made.sha };
        assert!(undo_file(&root, "src/deep/new.ts", &applied).unwrap());
        assert!(!root.join("src/deep/new.ts").exists());
    }

    #[test]
    fn undo_never_overwrites_your_edit() {
        let (_d, root) = project();
        let w = write_file(&root, "src/a.ts", "AI\n", None, false).unwrap();
        fs::write(root.join("src/a.ts"), "mine\n").unwrap();
        let applied = Applied { before: Some("one\ntwo\nthree\n".into()), after_sha: w.sha };
        assert_eq!(undo_file(&root, "src/a.ts", &applied).unwrap_err().code, "E_CONFLICT");
        assert_eq!(fs::read_to_string(root.join("src/a.ts")).unwrap(), "mine\n");
    }

    #[test]
    fn write_keeps_the_mode_and_refuses_the_git_folder() {
        let (_d, root) = project();
        fs::set_permissions(root.join("src/a.ts"), fs::Permissions::from_mode(0o755)).unwrap();
        write_file(&root, "src/a.ts", "x\n", None, false).unwrap();
        assert_eq!(fs::metadata(root.join("src/a.ts")).unwrap().permissions().mode() & 0o777, 0o755);
        assert_eq!(write_file(&root, ".git/hooks/pre-commit", "x", None, true).unwrap_err().code, "E_PATH");
        assert_eq!(write_file(&root, ".GIT/x", "x", None, true).unwrap_err().code, "E_PATH");
        assert_eq!(write_file(&root, "../x", "x", None, true).unwrap_err().code, "E_PATH");
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
        assert_eq!(write_file(&root, "out/x", "x", None, true).unwrap_err().code, "E_PATH");
        assert!(fs::read_dir(root.join("src")).unwrap().all(|e| !e.unwrap().file_name().to_string_lossy().ends_with(".tmp")));
    }

    #[test]
    fn text_after_applies_the_edits() {
        let (_d, root) = project();
        let s = make_suggestion(&root, "src/a.ts", edit("two", "2"), "").unwrap();
        assert_eq!(text_after("one\ntwo\nthree\n", &s).unwrap(), "one\n2\nthree\n");
        let whole = make_suggestion(&root, "src/a.ts", ChangeBody::Content("z\n".into()), "").unwrap();
        assert_eq!(text_after("one\ntwo\nthree\n", &whole).unwrap(), "z\n");
    }
}
