//! Uploads of files in chunks (dropping files into a project): `fs.upload.begin`,
//! `.chunk`, `.end` and `.abort`.
//!
//! An upload writes a temporary file next to its target and replaces the target
//! in one rename when it ends. A project has 8 open uploads at most, a file has
//! 50 MB at most, and a chunk 1 MiB. An upload with no chunk for a minute is
//! dropped, and its temporary file goes with it.

use crate::edit::{Written, existing_file, parent_of};
use crate::{Fs, base_of, blocking, change_path, hex, path_arg, tmp_name};
use base64::Engine as _;
use base64::engine::GeneralPurposeConfig;
use base64::engine::general_purpose::GeneralPurpose;
use enigma_core::store::random_bytes;
use enigma_core::{Ctx, EngineError, Registry, Result, Scope};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};

pub(crate) const MAX_UPLOAD_BYTES: u64 = 50 * 1024 * 1024;
pub(crate) const MAX_CHUNK_BYTES: usize = 1024 * 1024;
const MAX_UPLOADS: usize = 8;
/// Base64 of 1 MiB is about 1.4 million characters.
const MAX_CHUNK_CHARS: usize = (MAX_CHUNK_BYTES * 4).div_ceil(3) + 8;

/// Base64 that may end with spare bits, as the browsers write it.
const LENIENT: GeneralPurpose = GeneralPurpose::new(&base64::alphabet::STANDARD, GeneralPurposeConfig::new().with_decode_allow_trailing_bits(true));

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BeginArgs {
    repo_id: String,
    path: String,
    size: u64,
    #[serde(default)]
    overwrite: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ChunkArgs {
    upload_id: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IdArgs {
    upload_id: String,
}

struct State {
    file: Option<fs::File>,
    received: u64,
    hash: ring::digest::Context,
    last: Instant,
}

pub(crate) struct Upload {
    id: String,
    repo_id: String,
    rel: String,
    /// The real folder of the target.
    dir: PathBuf,
    tmp: PathBuf,
    size: u64,
    overwrite: bool,
    state: Mutex<State>,
}

impl Upload {
    /// Close the file and remove the temporary file.
    fn discard(&self) {
        let mut s = self.state.lock().unwrap_or_else(|e| e.into_inner());
        s.file = None;
        let _ = fs::remove_file(&self.tmp);
    }
}

#[derive(Default)]
pub(crate) struct Uploads {
    map: Mutex<HashMap<String, Arc<Upload>>>,
}

impl Uploads {
    fn find(&self, id: &str) -> Result<Arc<Upload>> {
        self.map
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(id)
            .cloned()
            .ok_or_else(|| EngineError::not_found("This upload does not exist any more."))
    }

    /// Forget an upload and remove its temporary file.
    fn drop_one(&self, id: &str) {
        let up = self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(id);
        if let Some(up) = up {
            up.discard();
        }
    }

    /// Drop the open uploads of a project.
    pub fn drop_repo(&self, repo_id: &str) {
        let gone: Vec<Arc<Upload>> = {
            let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
            let ids: Vec<String> = map.values().filter(|u| u.repo_id == repo_id).map(|u| u.id.clone()).collect();
            ids.iter().filter_map(|id| map.remove(id)).collect()
        };
        for up in gone {
            up.discard();
        }
    }
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("fs.upload.begin", move |ctx, a: BeginArgs| begin(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.upload.chunk", move |ctx, a: ChunkArgs| chunk(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.upload.end", move |ctx, a: IdArgs| end(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.upload.abort", move |ctx, a: IdArgs| abort(f.clone(), ctx, a));
}

/// The project in an upload id ("r_ab12cd34ef:" and 24 hex digits).
fn repo_of_upload(id: &str) -> Result<&str> {
    let bad = || EngineError::invalid("Give the uploadId from begin.");
    let (repo, tail) = id.split_once(':').ok_or_else(bad)?;
    let ok = enigma_core::repos::valid_id(repo) && tail.len() == 24 && tail.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    if ok { Ok(repo) } else { Err(bad()) }
}

/// Base64 with groups of four characters and at most two "=" at the end.
fn is_base64(s: &str) -> bool {
    if s.len() < 4 || s.len() > MAX_CHUNK_CHARS || !s.len().is_multiple_of(4) {
        return false;
    }
    let body = s.trim_end_matches('=');
    s.len() - body.len() <= 2 && body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

async fn begin(fs: Arc<Fs>, ctx: Ctx, a: BeginArgs) -> Result<Value> {
    path_arg(&a.path, true)?;
    if a.size > 9_007_199_254_740_991 {
        return Err(EngineError::invalid("size is a whole number of bytes."));
    }
    let repo = fs.writer(&ctx, &a.repo_id).await?;
    if a.size > MAX_UPLOAD_BYTES {
        return Err(EngineError::limit("A file can be 50 MB at most."));
    }
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let open = fs.uploads.map.lock().unwrap_or_else(|e| e.into_inner()).values().filter(|u| u.repo_id == repo.id).count();
    if open >= MAX_UPLOADS {
        return Err(EngineError::limit(format!("Moss takes {MAX_UPLOADS} open uploads for each project.")));
    }
    let id = format!("{}:{}", repo.id, hex(&random_bytes::<12>()));
    let (root, rel, overwrite, size) = (repo.root.clone(), a.path, a.overwrite == Some(true), a.size);
    let up_id = id.clone();
    let repo_id = repo.id.clone();
    let up = blocking(move || -> Result<Upload> {
        change_path(&root, &rel)?;
        let parent = parent_of(&root, &rel, true)?;
        let leaf = parent.join(base_of(&rel));
        let found = existing_file(&root, &leaf)?;
        if found.is_some() && !overwrite {
            return Err(EngineError::conflict(format!("The file \"{rel}\" exists already.")));
        }
        let target = found.as_ref().map_or_else(|| leaf.clone(), |f| f.real.clone());
        let dir = target.parent().map(|p| p.to_path_buf()).ok_or_else(|| EngineError::path("The file has no folder."))?;
        let tmp = dir.join(tmp_name(base_of(&rel)));
        let file = fs::OpenOptions::new().write(true).create_new(true).mode(0o644).open(&tmp)?;
        Ok(Upload {
            id: up_id,
            repo_id,
            rel,
            dir: parent,
            tmp,
            size,
            overwrite,
            state: Mutex::new(State {
                file: Some(file),
                received: 0,
                hash: ring::digest::Context::new(&ring::digest::SHA256),
                last: Instant::now(),
            }),
        })
    })
    .await?;
    let up = Arc::new(up);
    fs.uploads.map.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), up.clone());
    watch_idle(fs.clone(), Arc::downgrade(&up), fs.options.upload_idle);
    Ok(json!({ "uploadId": id }))
}

/// Drop an upload that gets no chunk for a while.
fn watch_idle(fs: Arc<Fs>, up: Weak<Upload>, idle: Duration) {
    tokio::spawn(async move {
        loop {
            let Some(strong) = up.upgrade() else { return };
            let waited = strong.state.lock().unwrap_or_else(|e| e.into_inner()).last.elapsed();
            if waited >= idle {
                tracing::debug!("an upload had no chunk for a while: dropped");
                let id = strong.id.clone();
                drop(strong);
                fs.uploads.drop_one(&id);
                return;
            }
            let id = strong.id.clone();
            drop(strong);
            if fs.uploads.map.lock().unwrap_or_else(|e| e.into_inner()).get(&id).is_none() {
                return;
            }
            tokio::time::sleep(idle - waited).await;
        }
    });
}

/// The upload of a call, after the consent of its project.
fn open_upload(fs: &Fs, ctx: &Ctx, id: &str) -> Result<Arc<Upload>> {
    let repo_id = repo_of_upload(id)?;
    ctx.core.require(repo_id, Scope::Write)?;
    fs.uploads.find(id)
}

async fn chunk(fs: Arc<Fs>, ctx: Ctx, a: ChunkArgs) -> Result<Value> {
    repo_of_upload(&a.upload_id)?;
    if !is_base64(&a.data) {
        return Err(EngineError::invalid("Send base64."));
    }
    let up = open_upload(&fs, &ctx, &a.upload_id)?;
    let data = a.data;
    let fs2 = fs.clone();
    let received = blocking(move || {
        let bytes = LENIENT.decode(data.as_bytes()).map_err(|_| EngineError::invalid("Send base64."))?;
        if bytes.is_empty() || bytes.len() > MAX_CHUNK_BYTES {
            return Err(EngineError::invalid("A chunk holds 1 byte to 1 MiB."));
        }
        let mut s = up.state.lock().unwrap_or_else(|e| e.into_inner());
        if s.received + bytes.len() as u64 > up.size {
            drop(s);
            fs2.uploads.drop_one(&up.id);
            return Err(EngineError::limit("The chunks are larger than the size that begin gave."));
        }
        let Some(file) = s.file.as_mut() else {
            return Err(EngineError::not_found("This upload does not exist any more."));
        };
        if let Err(e) = file.write_all(&bytes) {
            drop(s);
            fs2.uploads.drop_one(&up.id);
            return Err(e.into());
        }
        s.hash.update(&bytes);
        s.received += bytes.len() as u64;
        s.last = Instant::now();
        Ok(s.received)
    })
    .await?;
    Ok(json!({ "received": received }))
}

async fn end(fs: Arc<Fs>, ctx: Ctx, a: IdArgs) -> Result<Value> {
    repo_of_upload(&a.upload_id)?;
    let up = open_upload(&fs, &ctx, &a.upload_id)?;
    let repo = fs.reader(&ctx, &up.repo_id).await?;
    let _turn = fs.turn(&ctx, &repo.id).await?;
    let root = repo.root.clone();
    let fs2 = fs.clone();
    let up2 = up.clone();
    let result = blocking(move || finish(&root, &up2)).await;
    // An upload that ended, well or not, is over.
    fs2.uploads.map.lock().unwrap_or_else(|e| e.into_inner()).remove(&up.id);
    let out = match result {
        Ok(out) => out,
        Err(e) => {
            up.discard();
            return Err(e);
        }
    };
    fs.changed(&ctx.core, &repo.id, std::slice::from_ref(&out.path), if out.created { "create" } else { "write" });
    Ok(out.json())
}

/// Check the size, then put the file in place in one rename.
fn finish(root: &std::path::Path, up: &Upload) -> Result<Written> {
    let mut s = up.state.lock().unwrap_or_else(|e| e.into_inner());
    if s.received != up.size {
        return Err(EngineError::invalid(format!(
            "The upload has {} of {} bytes. Moss removed it.",
            s.received, up.size
        )));
    }
    if parent_of(root, &up.rel, false)? != up.dir {
        return Err(EngineError::path("The folder of the file changed during the upload."));
    }
    let leaf = up.dir.join(base_of(&up.rel));
    let found = existing_file(root, &leaf)?;
    if found.is_some() && !up.overwrite {
        return Err(EngineError::conflict(format!("The file \"{}\" exists already.", up.rel)));
    }
    let Some(file) = s.file.take() else {
        return Err(EngineError::not_found("This upload does not exist any more."));
    };
    if let Some(f) = &found {
        file.set_permissions(fs::Permissions::from_mode(f.mode))?;
    }
    file.sync_all()?;
    drop(file);
    let target = found.as_ref().map_or(leaf, |f| f.real.clone());
    fs::rename(&up.tmp, &target)?;
    let sha = hex(s.hash.clone().finish().as_ref());
    let mtime = fs::metadata(&target)?.modified().map(crate::iso_of).unwrap_or_default();
    Ok(Written { path: up.rel.clone(), size: up.size, sha, created: found.is_none(), mtime })
}

async fn abort(fs: Arc<Fs>, ctx: Ctx, a: IdArgs) -> Result<Value> {
    let repo_id = repo_of_upload(&a.upload_id)?;
    ctx.core.require(repo_id, Scope::Write)?;
    fs.uploads.drop_one(&a.upload_id);
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use crate::testkit::Kit;
    use crate::{Options, sha256_hex};
    use base64::Engine as _;
    use serde_json::json;
    use std::time::Duration;

    fn b64(bytes: &[u8]) -> String {
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }

    #[tokio::test]
    async fn upload_in_chunks() {
        let kit = Kit::writable().await;
        let id = kit.id();
        let data: Vec<u8> = (0..=255u8).cycle().take(300_000).collect();
        let r = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "img/pic.bin", "size": data.len() })).await.unwrap();
        let up = r["uploadId"].as_str().unwrap().to_owned();
        assert!(up.starts_with(&format!("{id}:")));
        // Nothing is in place before the end.
        assert!(!kit.path("img/pic.bin").exists());
        let mut sent = 0;
        for part in data.chunks(100_000) {
            let r = kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": b64(part) })).await.unwrap();
            sent += part.len();
            assert_eq!(r["received"], sent);
        }
        let done = kit.call("fs.upload.end", json!({ "uploadId": up })).await.unwrap();
        assert_eq!(done["path"], "img/pic.bin");
        assert_eq!(done["size"], 300_000);
        assert_eq!(done["created"], true);
        assert_eq!(done["sha"], sha256_hex(&data));
        assert_eq!(std::fs::read(kit.path("img/pic.bin")).unwrap(), data);
        let names: Vec<_> = std::fs::read_dir(kit.path("img")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names.len(), 1);
        let events = kit.drain().await;
        assert!(events.iter().any(|e| e.event == "fs.changed" && e.data["kind"] == "create" && e.data["paths"][0] == "img/pic.bin"));
        // The upload is over.
        let e = kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": b64(b"x") })).await.unwrap_err();
        assert_eq!(e.code, "E_NOT_FOUND");
    }

    #[tokio::test]
    async fn upload_refusals() {
        let kit = Kit::new().await;
        let id = kit.id().to_owned();
        let e = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "a.bin", "size": 1 })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
        assert_eq!(e.details.unwrap()["consent"], "needed");
        kit.allow_write();
        kit.put("old.bin", b"old");
        let code = |r: Result<serde_json::Value, enigma_core::EngineError>| r.unwrap_err().code;
        assert_eq!(code(kit.call("fs.upload.begin", json!({ "repoId": id, "path": "old.bin", "size": 1 })).await), "E_CONFLICT");
        assert_eq!(code(kit.call("fs.upload.begin", json!({ "repoId": id, "path": ".git/x", "size": 1 })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.upload.begin", json!({ "repoId": id, "path": "../x", "size": 1 })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.upload.begin", json!({ "repoId": id, "path": "big", "size": 50 * 1024 * 1024 + 1 })).await), "E_LIMIT");
        assert_eq!(code(kit.call("fs.upload.chunk", json!({ "uploadId": "nope", "data": "AAAA" })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.upload.chunk", json!({ "uploadId": format!("{id}:{}", "0".repeat(24)), "data": "AAAA" })).await), "E_NOT_FOUND");

        // The size must fit, and the end checks it.
        let r = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "new.bin", "size": 4 })).await.unwrap();
        let up = r["uploadId"].as_str().unwrap().to_owned();
        assert_eq!(code(kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": "!!!!" })).await), "E_INVALID");
        kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": b64(b"ab") })).await.unwrap();
        assert_eq!(code(kit.call("fs.upload.end", json!({ "uploadId": up })).await), "E_INVALID");
        assert!(!kit.path("new.bin").exists());
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 1, "the temporary file is gone");
        assert_eq!(code(kit.call("fs.upload.end", json!({ "uploadId": up })).await), "E_NOT_FOUND");

        // Too many bytes for the size stops the upload.
        let r = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "new.bin", "size": 2 })).await.unwrap();
        let up = r["uploadId"].as_str().unwrap().to_owned();
        assert_eq!(code(kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": b64(b"abc") })).await), "E_LIMIT");
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 1);

        // Abort removes the temporary file; a second abort is fine.
        let r = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "z.bin", "size": 2 })).await.unwrap();
        let up = r["uploadId"].as_str().unwrap().to_owned();
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 2);
        assert_eq!(kit.call("fs.upload.abort", json!({ "uploadId": up })).await.unwrap()["ok"], true);
        assert_eq!(kit.call("fs.upload.abort", json!({ "uploadId": up })).await.unwrap()["ok"], true);
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 1);
    }

    #[tokio::test]
    async fn upload_overwrite_keeps_the_mode_and_eight_open_at_most() {
        let kit = Kit::writable().await;
        let id = kit.id().to_owned();
        kit.put("run.sh", b"old");
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(kit.path("run.sh"), std::fs::Permissions::from_mode(0o750)).unwrap();
        }
        let r = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "run.sh", "size": 3, "overwrite": true })).await.unwrap();
        let up = r["uploadId"].as_str().unwrap().to_owned();
        kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": b64(b"new") })).await.unwrap();
        let done = kit.call("fs.upload.end", json!({ "uploadId": up })).await.unwrap();
        assert_eq!(done["created"], false);
        assert_eq!(kit.read("run.sh"), "new");
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(kit.path("run.sh")).unwrap().permissions().mode() & 0o7777, 0o750);
        }
        for i in 0..8 {
            kit.call("fs.upload.begin", json!({ "repoId": id, "path": format!("u{i}.bin"), "size": 1 })).await.unwrap();
        }
        let e = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "u9.bin", "size": 1 })).await.unwrap_err();
        assert_eq!(e.code, "E_LIMIT");
    }

    #[tokio::test]
    async fn an_idle_upload_and_a_closed_project_drop_their_files() {
        let kit = Kit::with(Options { upload_idle: Duration::from_millis(200) }).await;
        kit.allow_write();
        let id = kit.id().to_owned();
        let r = kit.call("fs.upload.begin", json!({ "repoId": id, "path": "slow.bin", "size": 5 })).await.unwrap();
        let up = r["uploadId"].as_str().unwrap().to_owned();
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 1);
        tokio::time::sleep(Duration::from_millis(900)).await;
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 0, "the idle upload is gone");
        let e = kit.call("fs.upload.chunk", json!({ "uploadId": up, "data": b64(b"x") })).await.unwrap_err();
        assert_eq!(e.code, "E_NOT_FOUND");

        // Losing the consent for changes drops the open uploads.
        let kit = Kit::writable().await;
        let id = kit.id().to_owned();
        kit.call("fs.upload.begin", json!({ "repoId": id, "path": "a.bin", "size": 5 })).await.unwrap();
        assert_eq!(kit.core.repos.list().len(), 1);
        kit.core.repo_closed(&id, Some(enigma_core::Scope::Write));
        assert_eq!(std::fs::read_dir(kit.root()).unwrap().count(), 0);
        kit.core.repo_closed(&id, None);
    }
}
