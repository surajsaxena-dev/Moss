//! The files of your Mac that a request sends: `net.file.pick`, `net.file.allow`, `net.file.stat`,
//! `net.file.list` and `net.file.forget`.
//!
//! - A request names a file in its text, and that text can come from a project that you cloned. So a
//!   file of the project goes as it is, but a file outside the project goes only after you picked it
//!   in the file chooser of macOS, or said yes to a dialog that names it.
//! - A consent is for one project and one file (its real path, after its links). It ends with the
//!   project, or when you take it back in Pulse.
//! - The screens get the name and the size of a file, never its bytes: Enigma reads the file itself
//!   when the request goes (`send.rs`).
//! - A path under your home folder shows as "~/…", so a request file never names your user.
//!
//! The consents live in the sealed store, so another program cannot add one.

use crate::Net;
use crate::consent::dialog_text;
use enigma_core::repos::valid_id;
use enigma_core::time::now_iso;
use enigma_core::{Confirm, Core, Ctx, EngineError, Registry, Repo, Result, paths};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::{Arc, RwLock};

/// The most that the files of one request have together.
pub const MAX_FILE_BYTES: u64 = 100 * 1024 * 1024;
const NS: &str = "net.files";

/// One consent: a project and a file outside of it.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileRow {
    pub repo_id: String,
    /// The real path, after its links.
    pub path: PathBuf,
    pub allowed_at: String,
}

/// The consents, in memory and in the sealed store.
pub struct Files {
    core: Arc<Core>,
    rows: RwLock<HashMap<(String, PathBuf), FileRow>>,
}

impl Files {
    /// Load the consents. A consent of a project that is not in the list any more is dropped.
    pub fn load(core: &Arc<Core>) -> Self {
        let mut rows = HashMap::new();
        for (name, bytes) in core.sealed.list(NS).unwrap_or_default() {
            let Ok(row) = serde_json::from_slice::<FileRow>(&bytes) else { continue };
            if core.repos.get(&row.repo_id).is_err() {
                let _ = core.sealed.remove(NS, &name);
                continue;
            }
            rows.insert((row.repo_id.clone(), row.path.clone()), row);
        }
        Self { core: core.clone(), rows: RwLock::new(rows) }
    }

    fn key(repo_id: &str, path: &Path) -> String {
        format!("{repo_id}\n{}", path.display())
    }

    pub fn has(&self, repo_id: &str, path: &Path) -> bool {
        self.rows.read().unwrap_or_else(|e| e.into_inner()).contains_key(&(repo_id.to_owned(), path.to_owned()))
    }

    fn put(&self, repo_id: &str, path: &Path) -> Result<()> {
        let row = FileRow { repo_id: repo_id.to_owned(), path: path.to_owned(), allowed_at: now_iso() };
        let bytes = serde_json::to_vec(&row).map_err(|e| EngineError::internal(e.to_string()))?;
        self.core.sealed.put(NS, &Self::key(repo_id, path), &bytes)?;
        self.rows.write().unwrap_or_else(|e| e.into_inner()).insert((repo_id.to_owned(), path.to_owned()), row);
        Ok(())
    }

    fn delete(&self, repo_id: &str, path: &Path) -> bool {
        let _ = self.core.sealed.remove(NS, &Self::key(repo_id, path));
        self.rows.write().unwrap_or_else(|e| e.into_inner()).remove(&(repo_id.to_owned(), path.to_owned())).is_some()
    }

    /// The consents of one project, the oldest first.
    pub fn list(&self, repo_id: &str) -> Vec<FileRow> {
        let mut rows: Vec<FileRow> =
            self.rows.read().unwrap_or_else(|e| e.into_inner()).values().filter(|r| r.repo_id == repo_id).cloned().collect();
        rows.sort_by(|a, b| a.allowed_at.cmp(&b.allowed_at).then(a.path.cmp(&b.path)));
        rows
    }

    pub fn delete_repo(&self, repo_id: &str) {
        for r in self.list(repo_id) {
            self.delete(&r.repo_id, &r.path);
        }
    }
}

/// A file that a request names: where it is, its size, and whether it may go.
pub struct Found {
    pub path: PathBuf,
    pub bytes: u64,
    pub in_repo: bool,
    pub allowed: bool,
}

/// The path as the screens and the request files name it: from the root of the project, or "~/…".
pub fn shown(core: &Core, repo: &Repo, path: &Path) -> String {
    if let Ok(rel) = path.strip_prefix(&repo.root) {
        return rel.display().to_string();
    }
    let home = core.home.canonicalize().unwrap_or_else(|_| core.home.clone());
    match path.strip_prefix(&home) {
        Ok(rel) => format!("~/{}", rel.display()),
        Err(_) => path.display().to_string(),
    }
}

/// Find the file that a request names: "~/…", an absolute path, or a path from the root of the project.
pub fn find(net: &Net, repo: &Repo, raw: &str) -> Result<Found> {
    let none = || EngineError::not_found(format!("There is no file {}.", dialog_text(raw))).with_details(json!({ "file": raw }));
    if raw.is_empty() || raw.len() > 4096 || raw.chars().any(char::is_control) {
        return Err(EngineError::invalid("Name a file by its path."));
    }
    let named = if let Some(rest) = raw.strip_prefix("~/") {
        net.core.home.join(rest)
    } else if raw.starts_with('/') {
        PathBuf::from(raw)
    } else {
        paths::resolve(&repo.root, raw)?
    };
    let path = named.canonicalize().map_err(|_| none())?;
    let meta = std::fs::metadata(&path).map_err(|_| none())?;
    if !meta.is_file() {
        return Err(EngineError::invalid(format!("{} is not a file.", dialog_text(raw))).with_details(json!({ "file": raw })));
    }
    let in_repo = path.starts_with(&repo.root);
    let allowed = in_repo || net.files.has(&repo.id, &path);
    Ok(Found { path, bytes: meta.len(), in_repo, allowed })
}

/// The refusal of a file that you did not allow yet: the screens ask for it (`net.file.allow`).
pub fn needed(net: &Net, repo: &Repo, f: &Found) -> EngineError {
    let file = shown(&net.core, repo, &f.path);
    EngineError::denied(format!("Let Pulse read {} first.", dialog_text(&file)))
        .with_details(json!({ "consent": "needed", "file": file, "repoId": repo.id }))
}

/// Read a file that may go. `room`: the bytes that are left for the request.
pub fn read(f: &Found, name: &str, room: u64) -> Result<Vec<u8>> {
    let too_large = || EngineError::limit("The files of a request can have 100 MB together at most.");
    if f.bytes > room {
        return Err(too_large());
    }
    let failed = |_| EngineError::unavailable(format!("Moss cannot read the file {}.", dialog_text(name)));
    // The path is the real one: a link that took its place since is not followed.
    let file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(&f.path).map_err(failed)?;
    if !file.metadata().map_err(failed)?.is_file() {
        return Err(EngineError::unavailable(format!("Moss cannot read the file {}.", dialog_text(name))));
    }
    let mut out = Vec::with_capacity(usize::try_from(f.bytes).unwrap_or(0));
    file.take(room + 1).read_to_end(&mut out).map_err(failed)?;
    if out.len() as u64 > room {
        return Err(too_large());
    }
    Ok(out)
}

fn size(bytes: u64) -> String {
    match bytes {
        0..1024 => format!("{bytes} bytes"),
        1024..1_048_576 => format!("{} KB", bytes / 1024),
        _ => format!("{:.1} MB", bytes as f64 / 1_048_576.0),
    }
}

fn out(net: &Net, repo: &Repo, f: &Found) -> Value {
    json!({
        "path": shown(&net.core, repo, &f.path),
        "name": f.path.file_name().map(|n| n.to_string_lossy().into_owned()),
        "bytes": f.bytes,
        "inRepo": f.in_repo,
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArgs {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FileArgs {
    repo_id: String,
    path: String,
}

fn repo_of(net: &Net, id: &str) -> Result<Repo> {
    if !valid_id(id) {
        return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
    }
    net.core.repos.get(id)
}

pub fn register(r: &mut Registry, net: &Arc<Net>) {
    let n = net.clone();
    r.add("net.file.pick", move |_ctx: Ctx, a: RepoArgs| {
        let net = n.clone();
        async move {
            let repo = repo_of(&net, &a.repo_id)?;
            let message = format!("Choose a file to send with a request of {}.", dialog_text(&repo.name));
            let Some(path) = net.core.host.choose_file(message, None).await else {
                return Ok(json!({ "file": null }));
            };
            // The chooser is the consent: you picked this file for this project.
            let repo = repo_of(&net, &repo.id)?;
            let f = find(&net, &repo, &path.to_string_lossy())?;
            if !f.allowed {
                net.files.put(&repo.id, &f.path)?;
            }
            Ok(json!({ "file": out(&net, &repo, &f) }))
        }
    });

    let n = net.clone();
    r.add("net.file.allow", move |_ctx: Ctx, a: FileArgs| {
        let net = n.clone();
        async move {
            let repo = repo_of(&net, &a.repo_id)?;
            let f = find(&net, &repo, &a.path)?;
            if !f.allowed {
                net.core
                    .ask(Confirm {
                        title: "Send a file of your Mac".into(),
                        message: format!(
                            "Let Pulse read this file and send it with the requests of \"{}\"?\n\n{} ({})\n\nA request of the project names this file, and it is outside the project. The host of the request gets the whole file.",
                            dialog_text(&repo.name),
                            dialog_text(&f.path.to_string_lossy()),
                            size(f.bytes)
                        ),
                        action: "Allow".into(),
                    })
                    .await?;
                net.files.put(&repo_of(&net, &repo.id)?.id, &f.path)?;
            }
            Ok(json!({ "file": out(&net, &repo, &f) }))
        }
    });

    let n = net.clone();
    r.add("net.file.stat", move |_ctx: Ctx, a: FileArgs| {
        let net = n.clone();
        async move {
            let repo = repo_of(&net, &a.repo_id)?;
            // The size of a file that you did not allow stays here.
            Ok(match find(&net, &repo, &a.path) {
                Ok(f) if f.allowed => json!({ "state": "ready", "file": out(&net, &repo, &f) }),
                Ok(f) => json!({ "state": "ask", "path": shown(&net.core, &repo, &f.path) }),
                Err(_) => json!({ "state": "missing" }),
            })
        }
    });

    let n = net.clone();
    r.add("net.file.list", move |_ctx: Ctx, a: RepoArgs| {
        let net = n.clone();
        async move {
            let repo = repo_of(&net, &a.repo_id)?;
            let files: Vec<Value> = net
                .files
                .list(&repo.id)
                .iter()
                .map(|r| json!({ "path": shown(&net.core, &repo, &r.path), "allowedAt": r.allowed_at }))
                .collect();
            Ok(json!({ "files": files }))
        }
    });

    let n = net.clone();
    r.add("net.file.forget", move |_ctx: Ctx, a: FileArgs| {
        let net = n.clone();
        async move {
            let repo = repo_of(&net, &a.repo_id)?;
            // By the name that the list gives: the file itself can be gone.
            let row = net.files.list(&repo.id).into_iter().find(|r| shown(&net.core, &repo, &r.path) == a.path);
            Ok(json!({ "forgotten": row.is_some_and(|r| net.files.delete(&repo.id, &r.path)) }))
        }
    });
}
