//! Drafts: the unsaved edits of files, kept in the sealed store (encrypted,
//! namespace `drafts`), never in plain files. When Moss opens again, the editor
//! asks for them and opens the files with their unsaved changes.
//!
//! - A draft needs the consent "write" of its project, a project in the list,
//!   and the path of a file outside the git folder.
//! - Limits: 8 MB for each draft, 50 drafts and 64 MB in all. A draft older
//!   than 30 days goes away. When a project leaves the list, its drafts go.
//! - The index of the drafts (no text) lives in memory, so a save every two
//!   seconds does not open every record.

use crate::{Fs, blocking, check_id, guard, is_sha, iso_of, path_arg, utf16_len};
use enigma_core::{Core, Ctx, EngineError, Registry, Result, Scope};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const NS: &str = "drafts";
const MAX_BYTES: usize = 8 * 1024 * 1024;
const MAX_COUNT: usize = 50;
const MAX_TOTAL: u64 = 64 * 1024 * 1024;
const MAX_AGE: Duration = Duration::from_secs(30 * 24 * 3600);

/// What the sealed store keeps for one draft.
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Record {
    base_sha: Option<String>,
    text: String,
    updated_at: String,
    updated_ms: u64,
}

#[derive(Clone)]
struct Meta {
    repo_id: String,
    path: String,
    base_sha: Option<String>,
    size: u64,
    updated_at: String,
    updated_ms: u64,
}

impl Meta {
    fn json(&self) -> Value {
        json!({
            "repoId": self.repo_id,
            "path": self.path,
            "baseSha": self.base_sha,
            "size": self.size,
            "updatedAt": self.updated_at,
        })
    }
}

#[derive(Default)]
pub(crate) struct Drafts {
    /// The drafts by their name in the sealed store ("r_ab12cd34ef/src/a.ts"), once loaded.
    index: Mutex<Option<BTreeMap<String, Meta>>>,
}

fn name_of(repo_id: &str, path: &str) -> String {
    format!("{repo_id}/{path}")
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

impl Drafts {
    /// The index, loaded from the sealed store at first use. A draft of a
    /// project that is not in the list any more, and an old one, go now.
    fn with<T>(&self, core: &Core, f: impl FnOnce(&mut BTreeMap<String, Meta>) -> Result<T>) -> Result<T> {
        let mut guard = self.index.lock().unwrap_or_else(|e| e.into_inner());
        if guard.is_none() {
            let mut map = BTreeMap::new();
            for (name, data) in core.sealed.list(NS)? {
                let (Ok(rec), Some((repo_id, path))) = (serde_json::from_slice::<Record>(&data), name.split_once('/')) else {
                    continue;
                };
                map.insert(
                    name.clone(),
                    Meta {
                        repo_id: repo_id.to_owned(),
                        path: path.to_owned(),
                        base_sha: rec.base_sha,
                        size: rec.text.len() as u64,
                        updated_at: rec.updated_at,
                        updated_ms: rec.updated_ms,
                    },
                );
            }
            *guard = Some(map);
        }
        let map = guard.as_mut().ok_or_else(|| EngineError::internal("The drafts did not load."))?;
        let old = now_ms().saturating_sub(MAX_AGE.as_millis() as u64);
        let gone: Vec<String> = map
            .iter()
            .filter(|(_, m)| m.updated_ms < old || core.repos.get(&m.repo_id).is_err())
            .map(|(n, _)| n.clone())
            .collect();
        for name in gone {
            let _ = core.sealed.remove(NS, &name);
            map.remove(&name);
        }
        f(map)
    }

    /// A project left the list: its drafts go.
    pub fn drop_repo(&self, core: &Core, repo_id: &str) {
        // The project is still in the list while its hooks run, so this works on names.
        let _ = self.with(core, |map| {
            let names: Vec<String> = map.iter().filter(|(_, m)| m.repo_id == repo_id).map(|(n, _)| n.clone()).collect();
            for name in names {
                let _ = core.sealed.remove(NS, &name);
                map.remove(&name);
            }
            Ok(())
        });
    }
}

/// `baseSha` has no default: the screens send it, or "null".
fn required<'de, D: Deserializer<'de>>(d: D) -> std::result::Result<Option<String>, D::Error> {
    Option::<String>::deserialize(d)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PutArgs {
    repo_id: String,
    path: String,
    #[serde(deserialize_with = "required")]
    base_sha: Option<String>,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListArgs {
    #[serde(default)]
    repo_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PathArgs {
    repo_id: String,
    path: String,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("drafts.put", move |ctx, a: PutArgs| put(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("drafts.list", move |ctx, a: ListArgs| list(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("drafts.get", move |ctx, a: PathArgs| get(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("drafts.drop", move |ctx, a: PathArgs| drop_draft(f.clone(), ctx, a));
}

/// The path of a draft: a file of a project in the list, outside the git folder.
fn draft_path(core: &Core, repo_id: &str, path: &str) -> Result<()> {
    check_id(repo_id)?;
    core.repos.get(repo_id)?;
    path_arg(path, true).map_err(|e| if e.code == "E_INVALID" { EngineError::path("A draft needs the path of a file.") } else { e })?;
    if guard::has_git_part(path) {
        return Err(EngineError::denied("Moss keeps no draft of the git folder."));
    }
    Ok(())
}

async fn put(fs: Arc<Fs>, ctx: Ctx, a: PutArgs) -> Result<Value> {
    if a.base_sha.as_deref().is_some_and(|s| !is_sha(s)) {
        return Err(EngineError::invalid("baseSha is a SHA-256 in 64 hex digits, or null."));
    }
    if a.text.len() > MAX_BYTES && utf16_len(&a.text) > MAX_BYTES {
        return Err(EngineError::invalid("The text has 8388608 characters at most."));
    }
    draft_path(&ctx.core, &a.repo_id, &a.path)?;
    ctx.core.require(&a.repo_id, Scope::Write)?;
    let core = ctx.core.clone();
    blocking(move || {
        let size = a.text.len();
        if size > MAX_BYTES {
            return Err(EngineError::limit("A draft can have 8 MB at most."));
        }
        let name = name_of(&a.repo_id, &a.path);
        let now = SystemTime::now();
        let (updated_at, updated_ms) = (iso_of(now), now_ms());
        let meta = Meta {
            repo_id: a.repo_id,
            path: a.path,
            base_sha: a.base_sha.clone(),
            size: size as u64,
            updated_at: updated_at.clone(),
            updated_ms,
        };
        // The text goes only into the sealed store.
        let bytes = serde_json::to_vec(&Record { base_sha: a.base_sha, text: a.text, updated_at, updated_ms })
            .map_err(|e| EngineError::internal(e.to_string()))?;
        let out = meta.json();
        fs.drafts.with(&core, |map| {
            let (count, bytes_kept) = map
                .iter()
                .filter(|(n, _)| **n != name)
                .fold((0usize, 0u64), |(c, b), (_, m)| (c + 1, b + m.size));
            if count >= MAX_COUNT {
                return Err(EngineError::limit("Moss can keep 50 drafts at most. Save or close files."));
            }
            if bytes_kept + size as u64 > MAX_TOTAL {
                return Err(EngineError::limit("Moss can keep 64 MB of drafts at most."));
            }
            core.sealed.put(NS, &name, &bytes)?;
            map.insert(name, meta);
            Ok(())
        })?;
        Ok(out)
    })
    .await
}

async fn list(fs: Arc<Fs>, ctx: Ctx, a: ListArgs) -> Result<Value> {
    if let Some(id) = &a.repo_id {
        check_id(id)?;
        ctx.core.repos.get(id)?;
    }
    let core = ctx.core.clone();
    blocking(move || {
        let mut rows = fs.drafts.with(&core, |map| {
            Ok(map.values().filter(|m| a.repo_id.as_deref().is_none_or(|id| m.repo_id == id)).cloned().collect::<Vec<_>>())
        })?;
        rows.sort_by(|a, b| a.updated_ms.cmp(&b.updated_ms).then_with(|| a.path.cmp(&b.path)));
        Ok(json!({ "drafts": rows.iter().map(Meta::json).collect::<Vec<_>>() }))
    })
    .await
}

async fn get(fs: Arc<Fs>, ctx: Ctx, a: PathArgs) -> Result<Value> {
    draft_path(&ctx.core, &a.repo_id, &a.path)?;
    let core = ctx.core.clone();
    blocking(move || {
        let name = name_of(&a.repo_id, &a.path);
        // Old drafts and drafts of unknown projects go first.
        fs.drafts.with(&core, |_| Ok(()))?;
        let data = core.sealed.get(NS, &name)?.ok_or_else(|| EngineError::not_found(format!("No draft of {}.", a.path)))?;
        let rec: Record = serde_json::from_slice(&data).map_err(|_| EngineError::not_found(format!("No draft of {}.", a.path)))?;
        Ok(json!({
            "repoId": a.repo_id,
            "path": a.path,
            "baseSha": rec.base_sha,
            "size": rec.text.len(),
            "updatedAt": rec.updated_at,
            "text": rec.text,
        }))
    })
    .await
}

async fn drop_draft(fs: Arc<Fs>, ctx: Ctx, a: PathArgs) -> Result<Value> {
    check_id(&a.repo_id)?;
    path_arg(&a.path, true)?;
    let core = ctx.core.clone();
    blocking(move || {
        let name = name_of(&a.repo_id, &a.path);
        let dropped = fs.drafts.with(&core, |map| {
            map.remove(&name);
            core.sealed.remove(NS, &name)
        })?;
        Ok(json!({ "dropped": dropped }))
    })
    .await
}

#[cfg(test)]
mod tests {
    use crate::testkit::Kit;
    use serde_json::json;

    fn code(r: Result<serde_json::Value, enigma_core::EngineError>) -> String {
        r.unwrap_err().code.to_owned()
    }

    fn sha(c: char) -> String {
        c.to_string().repeat(64)
    }

    #[tokio::test]
    async fn put_list_get_and_drop() {
        let kit = Kit::writable().await;
        let id = kit.id();
        let put = kit.call("drafts.put", json!({ "repoId": id, "path": "src/a.ts", "baseSha": sha('a'), "text": "let x = 1;\n" })).await.unwrap();
        assert_eq!(put["repoId"], id);
        assert_eq!(put["path"], "src/a.ts");
        assert_eq!(put["baseSha"], sha('a'));
        assert_eq!(put["size"], 11);
        assert!(put["updatedAt"].as_str().unwrap().ends_with('Z'));
        // A new file has no base.
        kit.call("drafts.put", json!({ "repoId": id, "path": "new.ts", "baseSha": null, "text": "n" })).await.unwrap();
        // The same file again replaces its draft.
        kit.call("drafts.put", json!({ "repoId": id, "path": "src/a.ts", "baseSha": sha('b'), "text": "let x = 2;\n" })).await.unwrap();

        let list = kit.call("drafts.list", json!({})).await.unwrap();
        let rows = list["drafts"].as_array().unwrap();
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().all(|d| d.get("text").is_none()));
        assert_eq!(rows[0]["path"], "new.ts");
        assert_eq!(rows[1]["baseSha"], sha('b'));
        assert_eq!(kit.call("drafts.list", json!({ "repoId": id })).await.unwrap()["drafts"].as_array().unwrap().len(), 2);

        let got = kit.call("drafts.get", json!({ "repoId": id, "path": "src/a.ts" })).await.unwrap();
        assert_eq!(got["text"], "let x = 2;\n");
        assert_eq!(got["baseSha"], sha('b'));
        assert_eq!(code(kit.call("drafts.get", json!({ "repoId": id, "path": "src/none.ts" })).await), "E_NOT_FOUND");

        assert_eq!(kit.call("drafts.drop", json!({ "repoId": id, "path": "src/a.ts" })).await.unwrap()["dropped"], true);
        assert_eq!(kit.call("drafts.drop", json!({ "repoId": id, "path": "src/a.ts" })).await.unwrap()["dropped"], false);
        assert_eq!(kit.call("drafts.list", json!({})).await.unwrap()["drafts"].as_array().unwrap().len(), 1);
        // A draft never touches the project folder.
        assert!(!kit.path("src").exists() && !kit.path("new.ts").exists());
    }

    #[tokio::test]
    async fn drafts_are_sealed_on_the_disk() {
        let kit = Kit::writable().await;
        kit.call("drafts.put", json!({ "repoId": kit.id(), "path": "a.txt", "baseSha": null, "text": "TOPSECRETTEXT" })).await.unwrap();
        let mut found = 0;
        for entry in walk_all(&kit.core.data_dir) {
            let bytes = std::fs::read(&entry).unwrap_or_default();
            assert!(!bytes.windows(13).any(|w| w == b"TOPSECRETTEXT"), "{entry:?} holds the text");
            found += usize::from(entry.to_string_lossy().contains("sealed"));
        }
        assert!(found > 0, "the sealed store holds the draft");
        assert_eq!(kit.core.sealed.list("drafts").unwrap().len(), 1);
        let (name, data) = kit.core.sealed.list("drafts").unwrap().remove(0);
        assert_eq!(name, format!("{}/a.txt", kit.id()));
        assert!(String::from_utf8(data).unwrap().contains("TOPSECRETTEXT"));
    }

    fn walk_all(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            if e.file_type().unwrap().is_dir() {
                out.extend(walk_all(&e.path()));
            } else {
                out.push(e.path());
            }
        }
        out
    }

    #[tokio::test]
    async fn drafts_need_consent_and_a_good_path() {
        let kit = Kit::new().await;
        let id = kit.id().to_owned();
        let e = kit.call("drafts.put", json!({ "repoId": id, "path": "a.txt", "baseSha": null, "text": "x" })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
        assert_eq!(e.details.unwrap()["consent"], "needed");
        kit.allow_write();
        for (path, want) in [("", "E_PATH"), ("../x", "E_PATH"), ("/etc/x", "E_PATH"), (".git/config", "E_DENIED"), ("a/.GIT/x", "E_DENIED")] {
            let r = kit.call("drafts.put", json!({ "repoId": id, "path": path, "baseSha": null, "text": "x" })).await;
            assert_eq!(code(r), want, "{path}");
        }
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": id, "path": "a", "text": "x" })).await), "E_INVALID");
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": id, "path": "a", "baseSha": "zz", "text": "x" })).await), "E_INVALID");
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": "r_nonenone", "path": "a", "baseSha": null, "text": "x" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("drafts.list", json!({ "repoId": "r_nonenone" })).await), "E_NOT_FOUND");
        // A secret file has a draft like any file.
        kit.call("drafts.put", json!({ "repoId": id, "path": ".env", "baseSha": null, "text": "A=1" })).await.unwrap();
    }

    #[tokio::test]
    async fn drafts_have_limits() {
        let kit = Kit::writable().await;
        let id = kit.id().to_owned();
        let big = "a".repeat(8 * 1024 * 1024 + 1);
        // Characters beyond 8 Mi are not valid; bytes beyond 8 MB are a limit.
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": id, "path": "a", "baseSha": null, "text": big })).await), "E_INVALID");
        let wide = "é".repeat(4 * 1024 * 1024 + 1);
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": id, "path": "a", "baseSha": null, "text": wide })).await), "E_LIMIT");
        for i in 0..50 {
            kit.call("drafts.put", json!({ "repoId": id, "path": format!("f{i}.txt"), "baseSha": null, "text": "x" })).await.unwrap();
        }
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": id, "path": "f50.txt", "baseSha": null, "text": "x" })).await), "E_LIMIT");
        // A file that has a draft already can change it.
        kit.call("drafts.put", json!({ "repoId": id, "path": "f3.txt", "baseSha": null, "text": "yy" })).await.unwrap();
        // 64 MB in all.
        for i in 0..50 {
            kit.call("drafts.drop", json!({ "repoId": id, "path": format!("f{i}.txt") })).await.unwrap();
        }
        let eight = "b".repeat(8 * 1024 * 1024);
        for i in 0..8 {
            kit.call("drafts.put", json!({ "repoId": id, "path": format!("big{i}.txt"), "baseSha": null, "text": eight })).await.unwrap();
        }
        assert_eq!(code(kit.call("drafts.put", json!({ "repoId": id, "path": "one-more.txt", "baseSha": null, "text": "x" })).await), "E_LIMIT");
    }

    #[tokio::test]
    async fn drafts_go_when_the_project_leaves_the_list() {
        let kit = Kit::writable().await;
        let id = kit.id().to_owned();
        kit.call("drafts.put", json!({ "repoId": id, "path": "a.txt", "baseSha": null, "text": "x" })).await.unwrap();
        assert_eq!(kit.core.sealed.list("drafts").unwrap().len(), 1);
        // Losing a consent keeps them; leaving the list drops them.
        kit.core.repo_closed(&id, Some(enigma_core::Scope::Write));
        assert_eq!(kit.core.sealed.list("drafts").unwrap().len(), 1);
        kit.core.repo_closed(&id, None);
        assert!(kit.core.sealed.list("drafts").unwrap().is_empty());
        assert_eq!(kit.call("drafts.drop", json!({ "repoId": id, "path": "a.txt" })).await.unwrap()["dropped"], false);
    }

    /// The record files of the drafts in the sealed store.
    fn draft_files(kit: &Kit) -> std::collections::BTreeSet<std::path::PathBuf> {
        walk_all(&kit.core.data_dir).into_iter().filter(|p| p.to_string_lossy().contains("drafts")).collect()
    }

    #[tokio::test]
    async fn a_damaged_draft_is_left_out_and_the_others_come_back() {
        let kit = Kit::writable().await;
        let id = kit.id().to_owned();
        let put = |path: &str, text: &str| json!({ "repoId": id, "path": path, "baseSha": sha('d'), "text": text });
        kit.call("drafts.put", put("flipped.txt", "one")).await.unwrap();
        let flipped: Vec<_> = draft_files(&kit).into_iter().collect();
        kit.call("drafts.put", put("cut.txt", "two")).await.unwrap();
        let cut: Vec<_> = draft_files(&kit).difference(&flipped.iter().cloned().collect()).cloned().collect();
        kit.call("drafts.put", put("kept.txt", "three")).await.unwrap();
        assert_eq!((flipped.len(), cut.len()), (1, 1));
        // One record has a changed byte, another is cut short: neither opens with the key.
        let mut bytes = std::fs::read(&flipped[0]).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0x01;
        std::fs::write(&flipped[0], bytes).unwrap();
        std::fs::write(&cut[0], b"abc").unwrap();
        // A new start of Moss reads the store again: the good draft comes back, and only it.
        let mut r = enigma_core::Registry::new();
        crate::register(&mut r, &kit.core);
        let engine = enigma_core::Engine::new(kit.core.clone(), r);
        let list = engine.call(&kit.conn, "drafts.list", json!({})).await.unwrap();
        let paths: Vec<&str> = list["drafts"].as_array().unwrap().iter().map(|d| d["path"].as_str().unwrap()).collect();
        assert_eq!(paths, ["kept.txt"]);
        let got = engine.call(&kit.conn, "drafts.get", json!({ "repoId": id, "path": "kept.txt" })).await.unwrap();
        assert_eq!(got["text"], "three");
        for gone in ["flipped.txt", "cut.txt"] {
            let r = engine.call(&kit.conn, "drafts.get", json!({ "repoId": id, "path": gone })).await;
            assert_eq!(code(r), "E_NOT_FOUND", "{gone}");
        }
        // A new draft of the same file is put as usual.
        engine.call(&kit.conn, "drafts.put", json!({ "repoId": id, "path": "flipped.txt", "baseSha": sha('e'), "text": "again" })).await.unwrap();
        let got = engine.call(&kit.conn, "drafts.get", json!({ "repoId": id, "path": "flipped.txt" })).await.unwrap();
        assert_eq!(got["text"], "again");
    }

    #[tokio::test]
    async fn an_old_start_of_moss_finds_its_drafts_again() {
        let kit = Kit::writable().await;
        let id = kit.id().to_owned();
        kit.call("drafts.put", json!({ "repoId": id, "path": "a.txt", "baseSha": sha('c'), "text": "kept" })).await.unwrap();
        // A second engine on the same data folder (a new start) reads the same sealed records.
        let mut r = enigma_core::Registry::new();
        crate::register(&mut r, &kit.core);
        let engine = enigma_core::Engine::new(kit.core.clone(), r);
        let list = engine.call(&kit.conn, "drafts.list", json!({})).await.unwrap();
        assert_eq!(list["drafts"][0]["path"], "a.txt");
        let got = engine.call(&kit.conn, "drafts.get", json!({ "repoId": id, "path": "a.txt" })).await.unwrap();
        assert_eq!(got["text"], "kept");
    }
}
