//! `fs.list`, `fs.stat` and `fs.read`: reading needs no consent.

use crate::{Fs, blocking, guard, iso_of, path_arg, sha256_hex};
use base64::Engine as _;
use enigma_core::{Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::Arc;

const DEFAULT_LIST: u64 = 1000;
const MAX_LIST: u64 = 5000;
const DEFAULT_READ: u64 = 1024 * 1024;
const MAX_READ: u64 = 8 * 1024 * 1024;

/// A read must not wait for a pipe that nobody writes to.
#[cfg(target_os = "macos")]
pub(crate) const O_NONBLOCK: i32 = 0x0004;
#[cfg(not(target_os = "macos"))]
pub(crate) const O_NONBLOCK: i32 = 0o4000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListArgs {
    repo_id: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    limit: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StatArgs {
    repo_id: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ReadArgs {
    repo_id: String,
    path: String,
    #[serde(default)]
    max_bytes: Option<u64>,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("fs.list", move |ctx, a: ListArgs| list(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.stat", move |ctx, a: StatArgs| stat(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.read", move |ctx, a: ReadArgs| read(f.clone(), ctx, a));
}

fn kind_of(t: &std::fs::FileType) -> &'static str {
    if t.is_symlink() {
        "link"
    } else if t.is_dir() {
        "dir"
    } else if t.is_file() {
        "file"
    } else {
        "other"
    }
}

async fn list(fs: Arc<Fs>, ctx: Ctx, a: ListArgs) -> Result<Value> {
    let rel = a.path.unwrap_or_default();
    path_arg(&rel, false)?;
    let limit = a.limit.unwrap_or(DEFAULT_LIST);
    if !(1..=MAX_LIST).contains(&limit) {
        return Err(EngineError::invalid("A limit is a number from 1 to 5000."));
    }
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    blocking(move || list_dir(&repo.root, &rel, limit as usize)).await
}

/// The entries of a folder: folders first, then by name. The git folder does
/// not show, and the answer counts what is hidden.
fn list_dir(root: &Path, rel: &str, limit: usize) -> Result<Value> {
    let abs = guard::existing(root, rel)?;
    if !std::fs::metadata(&abs)?.is_dir() {
        return Err(EngineError::path("The path is not a folder."));
    }
    let mut entries: Vec<(String, &'static str, u64)> = Vec::new();
    let mut hidden = 0u64;
    for entry in std::fs::read_dir(&abs)? {
        let Ok(entry) = entry else { continue };
        let Ok(name) = entry.file_name().into_string() else {
            // A name that is not text cannot go to the screens.
            hidden += 1;
            continue;
        };
        if guard::is_git_name(&name) {
            hidden += 1;
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        let kind = kind_of(&meta.file_type());
        entries.push((name, kind, if kind == "file" { meta.len() } else { 0 }));
    }
    entries.sort_by(|a, b| {
        ((a.1 != "dir") as u8)
            .cmp(&((b.1 != "dir") as u8))
            .then_with(|| a.0.to_lowercase().cmp(&b.0.to_lowercase()))
            .then_with(|| a.0.cmp(&b.0))
    });
    let truncated = entries.len() > limit;
    entries.truncate(limit);
    let entries: Vec<Value> =
        entries.into_iter().map(|(name, kind, size)| json!({ "name": name, "type": kind, "size": size })).collect();
    Ok(json!({ "path": rel, "entries": entries, "hidden": hidden, "truncated": truncated }))
}

async fn stat(fs: Arc<Fs>, ctx: Ctx, a: StatArgs) -> Result<Value> {
    path_arg(&a.path, false)?;
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    let rel = a.path;
    blocking(move || {
        let abs = guard::existing(&repo.root, &rel)?;
        let meta = std::fs::metadata(&abs)?;
        let kind = if meta.is_dir() {
            "dir"
        } else if meta.is_file() {
            "file"
        } else {
            "other"
        };
        let mtime = meta.modified().map(iso_of).unwrap_or_else(|_| iso_of(std::time::UNIX_EPOCH));
        Ok(json!({ "path": rel, "type": kind, "size": meta.len(), "mtime": mtime }))
    })
    .await
}

async fn read(fs: Arc<Fs>, ctx: Ctx, a: ReadArgs) -> Result<Value> {
    path_arg(&a.path, true)?;
    let limit = a.max_bytes.unwrap_or(DEFAULT_READ);
    if !(1..=MAX_READ).contains(&limit) {
        return Err(EngineError::invalid("maxBytes is a number from 1 to 8388608."));
    }
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    let rel = a.path;
    blocking(move || read_file(&repo.root, &rel, limit)).await
}

/// A file as the screens read it: text as UTF-8, other data as base64, with
/// the SHA-256 of the whole file (the editor saves against it).
fn read_file(root: &Path, rel: &str, limit: u64) -> Result<Value> {
    let abs = guard::existing(root, rel)?;
    let mut file = std::fs::OpenOptions::new().read(true).custom_flags(O_NONBLOCK).open(&abs)?;
    let meta = file.metadata()?;
    if !meta.is_file() {
        return Err(EngineError::path("The path is not a file."));
    }
    let size = meta.len();
    let take = size.min(limit);
    let mut buf = Vec::with_capacity(take as usize);
    (&mut file).take(take).read_to_end(&mut buf)?;
    let truncated = size > limit;
    let binary = buf[..buf.len().min(8000)].contains(&0);
    let content = if binary {
        base64::engine::general_purpose::STANDARD.encode(&buf)
    } else {
        String::from_utf8_lossy(&buf).into_owned()
    };
    let sha = if truncated { Value::Null } else { Value::String(sha256_hex(&buf)) };
    Ok(json!({
        "path": rel,
        "size": size,
        "encoding": if binary { "base64" } else { "utf8" },
        "content": content,
        "truncated": truncated,
        "sha": sha,
    }))
}

#[cfg(test)]
mod tests {
    use crate::testkit::Kit;
    use serde_json::json;

    #[tokio::test]
    async fn read_text_binary_and_truncated() {
        let kit = Kit::new().await;
        kit.put("a.txt", b"hello\n");
        kit.put("bin.dat", [0, 1, 2, 255]);
        kit.put("big.txt", vec![b'x'; 100]);
        let r = kit.call("fs.read", json!({ "repoId": kit.id(), "path": "a.txt" })).await.unwrap();
        assert_eq!(r["content"], "hello\n");
        assert_eq!(r["encoding"], "utf8");
        assert_eq!(r["size"], 6);
        assert_eq!(r["truncated"], false);
        assert_eq!(r["sha"], crate::sha256_hex(b"hello\n"));
        let r = kit.call("fs.read", json!({ "repoId": kit.id(), "path": "bin.dat" })).await.unwrap();
        assert_eq!(r["encoding"], "base64");
        assert_eq!(r["content"], "AAEC/w==");
        let r = kit.call("fs.read", json!({ "repoId": kit.id(), "path": "big.txt", "maxBytes": 10 })).await.unwrap();
        assert_eq!(r["truncated"], true);
        assert_eq!(r["content"].as_str().unwrap().len(), 10);
        assert_eq!(r["size"], 100);
        assert!(r["sha"].is_null());
    }

    #[tokio::test]
    async fn read_refusals() {
        let kit = Kit::new().await;
        kit.put("a.txt", b"x");
        std::fs::create_dir(kit.root().join("d")).unwrap();
        std::fs::create_dir(kit.root().join(".git")).unwrap();
        kit.put(".git/config", b"[remote]");
        let id = kit.id();
        let code = |r: Result<serde_json::Value, enigma_core::EngineError>| r.unwrap_err().code;
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": "../x" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": "" })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": "nope" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": "d" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": ".git/config" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": ".GIT/config" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": "a.txt", "maxBytes": 0 })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": id, "path": "a.txt", "extra": 1 })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": "r_zzzzzzzz", "path": "a.txt" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.read", json!({ "repoId": "nope", "path": "a.txt" })).await), "E_INVALID");
    }

    #[tokio::test]
    async fn secret_files_open_like_any_file() {
        let kit = Kit::new().await;
        kit.put(".env", b"TOKEN=abc\n");
        kit.put("id_rsa", b"key");
        kit.put(".gitignore", b"target\n");
        kit.put(".github/ci.yml", b"on: push\n");
        for path in [".gitignore", ".github/ci.yml"] {
            kit.call("fs.read", json!({ "repoId": kit.id(), "path": path })).await.unwrap();
        }
        let r = kit.call("fs.read", json!({ "repoId": kit.id(), "path": ".env" })).await.unwrap();
        assert_eq!(r["content"], "TOKEN=abc\n");
        let l = kit.call("fs.list", json!({ "repoId": kit.id() })).await.unwrap();
        let names: Vec<&str> = l["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert!(names.contains(&".env") && names.contains(&"id_rsa"));
        assert_eq!(l["hidden"], 0);
    }

    #[tokio::test]
    async fn list_sorts_and_hides_the_git_folder() {
        let kit = Kit::new().await;
        std::fs::create_dir(kit.root().join("zeta")).unwrap();
        std::fs::create_dir(kit.root().join("Alpha")).unwrap();
        std::fs::create_dir(kit.root().join(".git")).unwrap();
        kit.put("b.txt", b"12345");
        kit.put("A.txt", b"1");
        std::os::unix::fs::symlink("b.txt", kit.root().join("link")).unwrap();
        let l = kit.call("fs.list", json!({ "repoId": kit.id(), "path": "" })).await.unwrap();
        let rows: Vec<(String, String, u64)> = l["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| (e["name"].as_str().unwrap().into(), e["type"].as_str().unwrap().into(), e["size"].as_u64().unwrap()))
            .collect();
        let names: Vec<&str> = rows.iter().map(|r| r.0.as_str()).collect();
        assert_eq!(names, ["Alpha", "zeta", "A.txt", "b.txt", "link"]);
        assert_eq!(rows[2].1, "file");
        assert_eq!(rows[3].2, 5);
        assert_eq!(rows[4].1, "link");
        assert_eq!(l["hidden"], 1);
        assert_eq!(l["truncated"], false);
        assert_eq!(l["path"], "");
        let l = kit.call("fs.list", json!({ "repoId": kit.id(), "limit": 2 })).await.unwrap();
        assert_eq!(l["entries"].as_array().unwrap().len(), 2);
        assert_eq!(l["truncated"], true);
        let e = kit.call("fs.list", json!({ "repoId": kit.id(), "path": "b.txt" })).await.unwrap_err();
        assert_eq!(e.code, "E_PATH");
        let e = kit.call("fs.list", json!({ "repoId": kit.id(), "limit": 5001 })).await.unwrap_err();
        assert_eq!(e.code, "E_INVALID");
    }

    #[tokio::test]
    async fn stat_file_dir_and_missing() {
        let kit = Kit::new().await;
        kit.put("a.txt", b"abc");
        std::fs::create_dir(kit.root().join("d")).unwrap();
        let s = kit.call("fs.stat", json!({ "repoId": kit.id(), "path": "a.txt" })).await.unwrap();
        assert_eq!(s["type"], "file");
        assert_eq!(s["size"], 3);
        assert!(s["mtime"].as_str().unwrap().ends_with('Z'));
        let s = kit.call("fs.stat", json!({ "repoId": kit.id(), "path": "d" })).await.unwrap();
        assert_eq!(s["type"], "dir");
        let s = kit.call("fs.stat", json!({ "repoId": kit.id(), "path": "" })).await.unwrap();
        assert_eq!(s["type"], "dir");
        let e = kit.call("fs.stat", json!({ "repoId": kit.id(), "path": "zz" })).await.unwrap_err();
        assert_eq!(e.code, "E_NOT_FOUND");
        let e = kit.call("fs.stat", json!({ "repoId": kit.id(), "path": ".git" })).await.unwrap_err();
        assert_eq!(e.code, "E_PATH");
    }
}
