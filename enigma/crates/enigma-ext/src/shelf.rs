//! The extensions on this computer: `<data>/ext/installed/<id>/`, with the files of the extension and
//! `install.json`.
//!
//! - Every file comes as a VSIX (a zip archive). A file of Open VSX must have the SHA-256 that the
//!   gallery says, and its signature must fit. A file or a link of yours has no such check: the
//!   dialog says it.
//! - Moss unpacks it into a new folder with the checks of `enigma_lsp::unpack`, reads its manifest,
//!   and asks before an extension that has code, or that has no signature, takes its place. An
//!   extension with only data (colors, icons, snippets) and a signature needs no dialog.
//! - The new folder takes the place of the old one in one rename.

use crate::gallery::{Gallery, HOSTS, MAX_VSIX, Release};
use crate::package::{self, Package, check_id};
use enigma_core::store::{make_private_dir, random_bytes, write_atomic};
use enigma_core::{Confirm, Core, EngineError, Result};
use enigma_lsp::Hosts;
use enigma_lsp::unpack::{Cancel, UnpackLimits, unpack_zip};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const LIMITS: UnpackLimits = UnpackLimits { strip: 0, max_files: 60_000, max_bytes: 1 << 30 };

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Source {
    OpenVsx,
    File,
    Link,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub id: String,
    pub version: String,
    pub source: Source,
    pub signed: bool,
    pub enabled: bool,
    pub installed_at: String,
    pub sha256: String,
    /// You said in a dialog that its code may run. An install from before Moss ran code has no such yes.
    #[serde(default)]
    pub code_allowed: bool,
}

#[derive(Debug, Clone)]
pub struct Installed {
    pub record: Record,
    pub package: Package,
    pub dir: PathBuf,
}

/// Where an extension comes from.
enum From {
    Gallery(Release),
    File(PathBuf),
    Link(String),
}

pub struct Shelf {
    core: Arc<Core>,
    gallery: Arc<Gallery>,
    root: PathBuf,
    running: Mutex<HashMap<String, Cancel>>,
}

struct Running<'a>(&'a Shelf, String);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        // The call went away, or the install ended: what still runs of it stops.
        if let Some(cancel) = self.0.running().remove(&self.1) {
            cancel.set();
        }
    }
}

impl Shelf {
    pub fn new(core: &Arc<Core>, gallery: Arc<Gallery>) -> Arc<Self> {
        let root = core.data_dir.join("ext").join("installed");
        Arc::new(Self { core: core.clone(), gallery, root, running: Mutex::new(HashMap::new()) })
    }

    fn running(&self) -> std::sync::MutexGuard<'_, HashMap<String, Cancel>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The folder of an extension. The ids of Open VSX do not tell upper and lower case apart.
    fn dir_of(&self, id: &str) -> Result<PathBuf> {
        check_id(id)?;
        Ok(self.root.join(id.to_ascii_lowercase()))
    }

    fn read(&self, dir: &Path) -> Option<Installed> {
        let record: Record = serde_json::from_slice(&std::fs::read(dir.join("install.json")).ok()?).ok()?;
        let dir = dir.join("extension");
        let package = package::read_dir(&dir).ok()?;
        Some(Installed { record, package, dir })
    }

    pub fn get(&self, id: &str) -> Result<Installed> {
        self.read(&self.dir_of(id)?).ok_or_else(|| EngineError::not_found("This extension is not in Moss."))
    }

    pub fn list(&self) -> Vec<Installed> {
        let mut out: Vec<Installed> =
            std::fs::read_dir(&self.root).map(|d| d.flatten().filter_map(|e| self.read(&e.path())).collect()).unwrap_or_default();
        out.sort_by_key(|i| i.package.name.to_lowercase());
        out
    }

    fn changed(&self) {
        self.core.bus.publish("ext.changed", json!({}));
    }

    fn emit(&self, id: &str, phase: &str, bytes: u64, total: Option<u64>, message: Option<&str>) {
        self.core.bus.publish("ext.install", json!({ "id": id, "phase": phase, "bytes": bytes, "total": total, "message": message }));
    }

    pub async fn install(&self, id: &str) -> Result<Installed> {
        check_id(id)?;
        let key = id.to_ascii_lowercase();
        self.run(&key, async |cancel| {
            self.emit(&key, "download", 0, None, None);
            let release = self.gallery.release(id).await?;
            self.bring(&key, From::Gallery(release), cancel).await
        })
        .await
    }

    /// Install a VSIX that you chose in the dialog of the system.
    pub async fn install_file(&self, file: PathBuf) -> Result<Installed> {
        self.run("file", async |cancel| self.bring("file", From::File(file), cancel).await).await
    }

    /// Install from a link: a page of Open VSX or of the marketplace (the extension comes from Open
    /// VSX), or the address of a VSIX.
    pub async fn install_link(&self, url: &str) -> Result<Installed> {
        if let Some(id) = crate::gallery::id_in(url) {
            return self.install(&id).await;
        }
        enigma_lsp::install::check_url(url, Hosts::Any)?;
        let url = url.to_owned();
        self.run("link", async |cancel| self.bring("link", From::Link(url), cancel).await).await
    }

    async fn run(&self, key: &str, work: impl AsyncFnOnce(Cancel) -> Result<Installed>) -> Result<Installed> {
        let cancel = Cancel::new();
        {
            let mut running = self.running();
            if running.contains_key(key) {
                return Err(EngineError::busy("This install runs already."));
            }
            running.insert(key.to_owned(), cancel.clone());
        }
        let _running = Running(self, key.to_owned());
        let result = work(cancel).await;
        match &result {
            Ok(done) => {
                self.emit(key, "done", 0, None, None);
                tracing::debug!(id = %done.record.id, "an extension was installed");
                self.changed();
            }
            Err(e) => self.emit(key, "failed", 0, None, Some(&e.message)),
        }
        result
    }

    /// Stop an install.
    pub fn cancel(&self, key: &str) -> bool {
        self.running().get(&key.to_ascii_lowercase()).map(Cancel::set).is_some()
    }

    async fn bring(&self, key: &str, from: From, cancel: Cancel) -> Result<Installed> {
        let name: String = random_bytes::<6>().iter().map(|b| format!("{b:02x}")).collect();
        let work = self.core.data_dir.join("ext").join("tmp").join(name);
        make_private_dir(&work)?;
        let result = self.bring_in(key, from, &work, cancel).await;
        let _ = tokio::fs::remove_dir_all(&work).await;
        result
    }

    async fn bring_in(&self, key: &str, from: From, work: &Path, cancel: Cancel) -> Result<Installed> {
        let vsix = work.join("a.vsix");
        let progress: Arc<dyn Fn(u64, Option<u64>) + Send + Sync> = {
            let (bus, key, last) = (self.core.clone(), key.to_owned(), Mutex::new(std::time::Instant::now()));
            Arc::new(move |bytes, total| {
                let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
                if total == Some(bytes) || last.elapsed().as_millis() >= 120 {
                    *last = std::time::Instant::now();
                    bus.bus.publish("ext.install", json!({ "id": key, "phase": "download", "bytes": bytes, "total": total, "message": null }));
                }
            })
        };
        let (source, sha256, signed) = match &from {
            From::Gallery(r) => {
                let got = self.gallery.fetch(&r.vsix, &vsix, MAX_VSIX, progress, cancel.clone(), Hosts::Only(HOSTS)).await?;
                self.emit(key, "check", got.bytes, None, None);
                if r.sha256.as_ref().is_some_and(|want| *want != got.sha256) {
                    return Err(EngineError::new("E_TAMPER", "The SHA-256 of the file is not the one of Open VSX. Moss deleted it."));
                }
                let signed = self.gallery.check_signature(r, &vsix).await?;
                (Source::OpenVsx, got.sha256, signed)
            }
            From::File(path) => {
                if tokio::fs::metadata(path).await?.len() > MAX_VSIX {
                    return Err(EngineError::limit("The file is too large for an extension."));
                }
                tokio::fs::copy(path, &vsix).await?;
                (Source::File, sha256_of(&vsix).await?, false)
            }
            From::Link(url) => {
                let got = self.gallery.fetch(url, &vsix, MAX_VSIX, progress, cancel.clone(), Hosts::Any).await?;
                (Source::Link, got.sha256, false)
            }
        };
        self.emit(key, "unpack", 0, None, None);
        let staged = work.join("x");
        unpack_zip(&vsix, &staged, LIMITS, &cancel).await.map_err(|e| {
            if e.code == "E_UNAVAILABLE" { EngineError::invalid("This file is not an extension (a VSIX).") } else { e }
        })?;
        let package = package::read_dir(&staged.join("extension")).map_err(|_| EngineError::invalid("This file is not an extension (a VSIX)."))?;
        if let From::Gallery(r) = &from
            && (!package.id.eq_ignore_ascii_case(&r.id) || package.version != r.version)
        {
            return Err(EngineError::new("E_TAMPER", "The file is not the extension that you asked for. Moss deleted it."));
        }
        if package.parts.runs_code || !signed {
            self.emit(key, "ask", 0, None, None);
            self.core.ask(question(&package, &from, signed)).await?;
        }
        cancel.check()?;
        let record = Record {
            id: package.id.clone(),
            version: package.version.clone(),
            source,
            signed,
            enabled: true,
            installed_at: enigma_core::time::now_iso(),
            sha256,
            // The dialog of the install said that its code runs.
            code_allowed: package.parts.runs_code,
        };
        let target = self.dir_of(&package.id)?;
        let bytes = serde_json::to_vec_pretty(&record).map_err(|e| EngineError::internal(e.to_string()))?;
        tokio::fs::write(staged.join("install.json"), bytes).await?;
        make_private_dir(&self.root)?;
        let old = work.join("old");
        if target.exists() {
            tokio::fs::rename(&target, &old).await?;
        }
        if let Err(e) = tokio::fs::rename(&staged, &target).await {
            // The version of before comes back.
            let _ = tokio::fs::rename(&old, &target).await;
            return Err(e.into());
        }
        self.read(&target).ok_or_else(|| EngineError::internal("The extension did not stay on the disk."))
    }

    pub async fn remove(&self, id: &str) -> Result<bool> {
        let dir = self.dir_of(id)?;
        if !dir.exists() {
            return Ok(false);
        }
        tokio::fs::remove_dir_all(&dir).await?;
        self.changed();
        Ok(true)
    }

    pub fn enable(&self, id: &str, on: bool) -> Result<Installed> {
        self.record(id, |r| r.enabled = on)
    }

    /// Ask for the code of an extension that came before Moss ran code, or that you stopped.
    pub async fn allow_code(&self, id: &str) -> Result<Installed> {
        let found = self.get(id)?;
        if !found.package.parts.runs_code || found.record.code_allowed {
            return Ok(found);
        }
        self.core
            .ask(Confirm {
                title: "Run an extension".into(),
                message: format!("Let {} {} ({}) run its code?\n\n{CODE}", found.package.name, found.record.version, found.package.id),
                action: "Run".into(),
            })
            .await?;
        self.record(id, |r| r.code_allowed = true)
    }

    fn record(&self, id: &str, change: impl FnOnce(&mut Record)) -> Result<Installed> {
        let mut found = self.get(id)?;
        change(&mut found.record);
        let bytes = serde_json::to_vec_pretty(&found.record).map_err(|e| EngineError::internal(e.to_string()))?;
        write_atomic(&self.dir_of(id)?.join("install.json"), &bytes, 0o600)?;
        self.changed();
        Ok(found)
    }
}

async fn sha256_of(file: &Path) -> Result<String> {
    let file = file.to_path_buf();
    tokio::task::spawn_blocking(move || -> Result<String> {
        let mut ctx = ring::digest::Context::new(&ring::digest::SHA256);
        let mut from = std::fs::File::open(&file)?;
        let mut buf = vec![0u8; 1 << 16];
        loop {
            let n = std::io::Read::read(&mut from, &mut buf)?;
            if n == 0 {
                return Ok(enigma_lsp::install::hex(ctx.finish().as_ref()));
            }
            ctx.update(&buf[..n]);
        }
    })
    .await
    .map_err(|_| EngineError::internal("The check stopped."))?
}

/// What you say yes to when an extension has code.
const CODE: &str = "It has code, which runs on this Mac in the projects where you allow terminals. It can read and change your files and use the network. Moss keeps it away from your keychain, your SSH and cloud keys, your browsers and its own data.";

/// The dialog of an install.
fn question(p: &Package, from: &From, signed: bool) -> Confirm {
    let origin = match from {
        From::Gallery(_) if signed => "It comes from Open VSX, and the signature of Open VSX fits.".to_owned(),
        From::Gallery(_) => "It comes from Open VSX, without a signature that Moss knows.".to_owned(),
        From::File(_) => "It is a file that you chose. Nobody checked it for Moss.".to_owned(),
        From::Link(url) => {
            let host = url.strip_prefix("https://").and_then(|r| r.split('/').next()).unwrap_or("the web");
            format!("It comes from {host}. Nobody checked it for Moss.")
        }
    };
    let code = if p.parts.runs_code {
        CODE
    } else if p.parts.vim_keys {
        "Its code does not run: Moss has the keys of Vim itself."
    } else {
        "It has no code: only colors, icons, snippets or settings."
    };
    Confirm {
        title: "Install an extension".into(),
        message: format!("Install {} {} ({})?\n\n{origin}\n\n{code}", p.name, p.version, p.id),
        action: "Install".into(),
    }
}

pub fn summary(i: &Installed) -> Value {
    let icon = i.package.icon.as_ref().and_then(|p| package::file_in(&i.dir, p, 1024 * 1024).ok()).and_then(|b| crate::gallery::picture(&b, true));
    json!({
        "id": i.package.id,
        "version": i.record.version,
        "name": i.package.name,
        "description": i.package.description,
        "publisher": i.package.publisher,
        "icon": icon,
        "parts": i.package.parts,
        "enabled": i.record.enabled,
        "codeAllowed": i.record.code_allowed,
        "source": i.record.source,
        "signed": i.record.signed,
        "installedAt": i.record.installed_at,
    })
}
