//! Get a language server for the user: download it, check it, unpack it into
//! the folder of Moss (`<data>/lsp/servers/<id>/<version>`), and tell the
//! screens what happens.
//!
//! - It runs only when the user asks, after a dialog (see the call lsp.install).
//!   Nothing in Moss starts an install by itself.
//! - A download comes from an address of the catalog (catalog.rs), over https,
//!   from a host of the list, with at most five redirects, each one to a host
//!   of the list. The size of the download is limited to the size that the
//!   catalog names, and its SHA-256 must be the one of the catalog. A file
//!   that does not match is deleted and never unpacked.
//! - An npm recipe installs the packages of its lock file with the code of
//!   Moss (npm.rs): the lock fixes each package and its SHA-512, and no
//!   script of a package runs. It needs no npm on the computer.
//! - The new folder replaces the old one in one rename, so a stop in the
//!   middle never leaves half a server.

use crate::catalog::{Artifact, Format, Recipe, allowed_hosts};
use crate::discover::{InstalledServer, Locator};
use crate::npm::{InstallLock, install_lock};
use crate::unpack::{Cancel, UnpackLimits, cancelled, unpack_tar_gz, unpack_zip};
use enigma_core::{BoxFuture, Core, EngineError, Result};
use ring::digest;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::watch;

/// The hosts that a download may come from, also after a redirect.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Hosts {
    /// The list of the catalog of language servers.
    Catalog,
    Only(&'static [&'static str]),
    /// Any host: the address is one that you gave, and a dialog named its host.
    Any,
}

impl Hosts {
    fn allow(self, host: &str) -> bool {
        match self {
            Hosts::Catalog => allowed_hosts().iter().any(|h| h == host),
            Hosts::Only(list) => list.contains(&host),
            Hosts::Any => true,
        }
    }
}

pub struct DownloadOptions {
    pub hosts: Hosts,
    pub max_bytes: u64,
    pub cancel: Cancel,
    pub on_progress: Arc<dyn Fn(u64, Option<u64>) + Send + Sync>,
}

#[derive(Debug, Clone)]
pub struct Downloaded {
    /// The SHA-256 of what was written, in lower case hexadecimal.
    pub sha256: String,
    pub bytes: u64,
}

/// Download an address into a file. It gives the SHA-256 and the size of what it wrote.
pub type Downloader = Arc<dyn Fn(String, PathBuf, DownloadOptions) -> BoxFuture<Result<Downloaded>> + Send + Sync>;

const MAX_REDIRECTS: usize = 5;
/// The longest that one download may take. A stalled connection ends after it.
const DOWNLOAD_TIME: Duration = Duration::from_secs(20 * 60);

fn unavailable(message: impl Into<String>) -> EngineError {
    EngineError::unavailable(message)
}

/// The parts of an address that a download needs: its host, after the checks of a download.
pub fn check_url(address: &str, hosts: Hosts) -> Result<String> {
    let Some(rest) = address.strip_prefix("https://") else {
        return Err(unavailable("A download must use plain https."));
    };
    if !address.bytes().all(|b| (0x21..0x7f).contains(&b)) {
        return Err(unavailable("The address of the download is wrong."));
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let authority = &rest[..end];
    // No user, no password and no port: the host and nothing else.
    if authority.is_empty() || authority.contains('@') || authority.contains(':') {
        return Err(unavailable("A download must use plain https."));
    }
    let host = authority.to_ascii_lowercase();
    if !hosts.allow(&host) {
        return Err(unavailable(format!("Moss does not download from {host}.")));
    }
    Ok(host)
}

/// The address that a "Location" names, from the address that sent it.
fn resolve_location(base: &str, location: &str) -> String {
    if location.starts_with("https://") || location.starts_with("http://") {
        return location.to_owned();
    }
    let rest = base.strip_prefix("https://").unwrap_or(base);
    let authority_end = rest.find('/').unwrap_or(rest.len());
    let origin = format!("https://{}", &rest[..authority_end]);
    if location.starts_with("//") {
        return format!("https:{location}");
    }
    if location.starts_with('/') {
        return format!("{origin}{location}");
    }
    let path = base.split(['?', '#']).next().unwrap_or(base);
    let dir = path.rsplit_once('/').map_or(path, |(d, _)| d);
    format!("{dir}/{location}")
}

/// The web client of the downloads: rustls with the trust store of this computer (TLS 1.3, and the
/// post-quantum key exchange where the host offers it), HTTP/1.1, no redirect (each hop is checked here),
/// https only, and the proxies of the environment. `tls_info` lets a test read what was negotiated.
pub fn download_client() -> Result<reqwest::Client> {
    download_client_builder().build().map_err(|e| {
        tracing::debug!(error = %e, "the web client was not made");
        EngineError::internal("Moss could not make a web client.")
    })
}

/// The settings of `download_client`, before it is built (a test adds `no_proxy`, to see the TLS of a direct connection).
pub fn download_client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .https_only(true)
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .tls_info(true)
        .user_agent("Moss")
        .connect_timeout(Duration::from_secs(30))
        // The whole answer, body included: a stalled connection ends after it.
        .timeout(DOWNLOAD_TIME)
}

/// The default download: https only, hosts of the list only, no more bytes than the catalog says.
pub async fn https_download(url: &str, dest: &Path, o: &DownloadOptions) -> Result<Downloaded> {
    use tokio::io::AsyncWriteExt;
    o.cancel.check()?;
    let client = download_client()?;
    let mut address = url.to_owned();
    for hops in 0..=MAX_REDIRECTS {
        check_url(&address, o.hosts)?;
        // A call that goes away sets the flag: the request ends at once, wherever it waits.
        let sent = tokio::select! {
            sent = client.get(&address).header("accept", "*/*").send() => sent,
            () = o.cancel.cancelled() => return Err(cancelled()),
        };
        let mut response = sent.map_err(|e| {
            tracing::debug!(error = %e, "a download did not start");
            unavailable("The download did not start.")
        })?;
        let status = response.status().as_u16();
        if matches!(status, 301 | 302 | 303 | 307 | 308) {
            let to = response.headers().get("location").and_then(|v| v.to_str().ok()).map(str::to_owned);
            match to {
                Some(to) if hops < MAX_REDIRECTS => {
                    address = resolve_location(&address, &to);
                    continue;
                }
                _ => return Err(unavailable("The download was sent on too many times.")),
            }
        }
        if status == 404 {
            return Err(EngineError::not_found("The server does not have this file."));
        }
        if status != 200 {
            return Err(unavailable(format!("The server answered {status}.")));
        }
        let known = response.content_length().filter(|n| *n > 0);
        if known.is_some_and(|n| n > o.max_bytes) {
            return Err(EngineError::limit("The file is larger than the catalog says."));
        }
        let mut out = tokio::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(dest).await?;
        let mut ctx = digest::Context::new(&digest::SHA256);
        let mut bytes = 0u64;
        loop {
            let chunk = tokio::select! {
                chunk = response.chunk() => chunk,
                () = o.cancel.cancelled() => return Err(cancelled()),
            };
            let Some(chunk) = chunk.map_err(|e| {
                tracing::debug!(error = %e, "a download stopped");
                unavailable("The download stopped.")
            })?
            else {
                break;
            };
            bytes += chunk.len() as u64;
            if bytes > o.max_bytes {
                return Err(EngineError::limit("The file is larger than the catalog says."));
            }
            ctx.update(&chunk);
            out.write_all(&chunk).await?;
            (o.on_progress)(bytes, known);
        }
        out.flush().await?;
        return Ok(Downloaded { sha256: hex(ctx.finish().as_ref()), bytes });
    }
    Err(unavailable("The download was sent on too many times."))
}

pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// The downloader that goes to the network.
pub fn network_downloader() -> Downloader {
    Arc::new(|url, dest, options| Box::pin(async move { https_download(&url, &dest, &options).await }))
}

pub struct InstallerDeps {
    pub core: Arc<Core>,
    pub locator: Arc<Locator>,
    pub recipes: Arc<Vec<Recipe>>,
    pub download: Downloader,
    /// The most bytes that an unpacked archive may have, and the most files.
    pub max_unpack_bytes: u64,
    pub max_unpack_files: u64,
}

type Outcome = Option<std::result::Result<InstalledServer, EngineError>>;

pub struct Installer {
    deps: InstallerDeps,
    running: Mutex<HashMap<String, watch::Receiver<Outcome>>>,
}

/// Sets the flag of an install when the call that asked for it goes away.
struct CancelOnDrop(Cancel, bool);

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if self.1 {
            self.0.set();
        }
    }
}

impl Installer {
    pub fn new(deps: InstallerDeps) -> Arc<Self> {
        Arc::new(Self { deps, running: Mutex::new(HashMap::new()) })
    }

    fn tmp_dir(&self) -> PathBuf {
        self.deps.core.data_dir.join("lsp").join("tmp")
    }

    fn running(&self) -> std::sync::MutexGuard<'_, HashMap<String, watch::Receiver<Outcome>>> {
        self.running.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The install of a server now, as the file "install.json" tells.
    pub fn info(&self, id: &str) -> Option<(InstalledServer, String)> {
        let found = self.deps.locator.installed(id)?;
        let meta: Value = std::fs::read(found.dir.join("install.json"))
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or(Value::Null);
        let at = meta["installedAt"].as_str().unwrap_or("").to_owned();
        Some((found, at))
    }

    /// True while a recipe installs.
    pub fn busy(&self, id: &str) -> bool {
        self.running().contains_key(id)
    }

    pub fn uninstall(&self, id: &str) -> bool {
        let dir = self.deps.locator.servers_dir().join(id);
        let plain = !id.is_empty()
            && id.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
            && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b));
        if !plain || !dir.exists() {
            return false;
        }
        let removed = std::fs::remove_dir_all(&dir).is_ok();
        self.deps.locator.forget();
        removed
    }

    /// Install a recipe. A second call for the same id waits for the first one and gets its result.
    pub async fn install(self: &Arc<Self>, id: &str) -> Result<InstalledServer> {
        let recipe = self
            .deps
            .recipes
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| EngineError::not_found("Moss has no server with this id."))?;
        let (mut rx, cancel_guard) = {
            let mut running = self.running();
            if let Some(rx) = running.get(id) {
                (rx.clone(), None)
            } else {
                let (tx, rx) = watch::channel(None);
                running.insert(id.to_owned(), rx.clone());
                let cancel = Cancel::new();
                let this = self.clone();
                let job_cancel = cancel.clone();
                let key = id.to_owned();
                tokio::spawn(async move {
                    let outcome = this.run(&recipe, &job_cancel).await;
                    this.running().remove(&key);
                    let _ = tx.send(Some(outcome));
                });
                (rx, Some(CancelOnDrop(cancel, true)))
            }
        };
        let mut guard = cancel_guard;
        loop {
            if let Some(outcome) = rx.borrow().clone() {
                if let Some(g) = guard.as_mut() {
                    g.1 = false;
                }
                return outcome;
            }
            if rx.changed().await.is_err() {
                return Err(unavailable("The install stopped."));
            }
        }
    }

    fn emit(&self, recipe: &Recipe, phase: &str, bytes: u64, total: Option<u64>, message: Option<&str>) {
        self.deps.core.bus.publish(
            "lsp.install",
            json!({
                "id": recipe.id,
                "label": recipe.label,
                "phase": phase,
                "bytes": bytes,
                "total": total,
                "version": recipe.version,
                "message": message,
            }),
        );
    }

    async fn run(&self, recipe: &Recipe, cancel: &Cancel) -> Result<InstalledServer> {
        let mut random = [0u8; 4];
        random.copy_from_slice(&enigma_core::store::random_bytes::<4>());
        let work = self.tmp_dir().join(format!("{}-{}", recipe.id, hex(&random)));
        let made = {
            let work = work.clone();
            tokio::task::spawn_blocking(move || crate::servers::make_private_dir(&work)).await
        };
        if !matches!(made, Ok(Ok(()))) {
            return Err(EngineError::internal("Moss could not make a folder for the install."));
        }
        let result = self.run_in(recipe, &work, cancel).await;
        let _ = tokio::fs::remove_dir_all(&work).await;
        match result {
            Ok(done) => {
                self.deps.locator.forget();
                tracing::debug!(id = %recipe.id, version = %recipe.version, "a language server was installed");
                self.emit(recipe, "done", 0, None, None);
                Ok(done)
            }
            Err(error) => {
                tracing::debug!(id = %recipe.id, code = error.code, "a language server did not install");
                self.emit(recipe, "failed", 0, None, Some(&error.message));
                Err(error)
            }
        }
    }

    async fn run_in(&self, recipe: &Recipe, work: &Path, cancel: &Cancel) -> Result<InstalledServer> {
        self.emit(recipe, "download", 0, None, None);
        let staged = work.join("x");
        let (sha, url) = if recipe.is_archive() {
            let (sha, url) = self.fetch_and_unpack(recipe, work, &staged, cancel).await?;
            (Some(sha), Some(url))
        } else {
            self.npm_install(recipe, &staged, work, cancel).await?;
            (None, None)
        };
        if !staged.join(self.entry_of(recipe)).exists() {
            return Err(EngineError::new("E_TAMPER", "The server is not in the files that came."));
        }
        self.emit(recipe, "install", 0, None, None);
        let meta = json!({
            "id": recipe.id,
            "version": recipe.version,
            "installedAt": enigma_core::time::now_iso(),
            "source": if recipe.is_archive() { "archive" } else { "npm" },
            "url": url,
            "sha256": sha,
        });
        let base = self.deps.locator.servers_dir().join(&recipe.id);
        let final_dir = base.join(&recipe.version);
        let (staged2, final2, base2, version) = (staged.clone(), final_dir.clone(), base.clone(), recipe.version.clone());
        tokio::task::spawn_blocking(move || -> Result<()> {
            std::fs::write(staged2.join("install.json"), serde_json::to_vec(&meta).unwrap_or_default())?;
            make_dir_755(&base2)?;
            let _ = std::fs::remove_dir_all(&final2);
            std::fs::rename(&staged2, &final2)?;
            // Older versions go away: one install of each server is enough.
            for entry in std::fs::read_dir(&base2)?.flatten() {
                if entry.file_name().to_string_lossy() != version {
                    let _ = std::fs::remove_dir_all(entry.path());
                }
            }
            Ok(())
        })
        .await
        .map_err(|_| EngineError::internal("The install stopped."))??;
        Ok(InstalledServer { id: recipe.id.clone(), version: recipe.version.clone(), dir: final_dir })
    }

    fn entry_of(&self, recipe: &Recipe) -> String {
        recipe.entry_for(&self.deps.locator.target()).to_owned()
    }

    async fn fetch_and_unpack(&self, recipe: &Recipe, work: &Path, staged: &Path, cancel: &Cancel) -> Result<(String, String)> {
        let target = self.deps.locator.target();
        let artifact: Artifact = recipe
            .artifact_for(&target)
            .cloned()
            .ok_or_else(|| unavailable("Moss has no download of this server for this computer."))?;
        let file = work.join("download");
        let last = Arc::new(Mutex::new(Instant::now().checked_sub(Duration::from_secs(1)).unwrap_or_else(Instant::now)));
        let on_progress: Arc<dyn Fn(u64, Option<u64>) + Send + Sync> = {
            let core = self.deps.core.clone();
            let (id, label, version, size) = (recipe.id.clone(), recipe.label.clone(), recipe.version.clone(), artifact.size);
            Arc::new(move |bytes, total| {
                let mut at = last.lock().unwrap_or_else(|e| e.into_inner());
                if at.elapsed() < Duration::from_millis(120) {
                    return;
                }
                *at = Instant::now();
                core.bus.publish(
                    "lsp.install",
                    json!({ "id": id, "label": label, "phase": "download", "bytes": bytes, "total": total.unwrap_or(size), "version": version, "message": Value::Null }),
                );
            })
        };
        let got = (self.deps.download)(
            artifact.url.clone(),
            file.clone(),
            DownloadOptions { hosts: Hosts::Catalog, max_bytes: artifact.size, cancel: cancel.clone(), on_progress },
        )
        .await?;
        self.emit(recipe, "check", got.bytes, Some(artifact.size), None);
        if got.bytes != artifact.size || got.sha256 != artifact.sha256 {
            return Err(EngineError::new(
                "E_TAMPER",
                "The SHA-256 of the file did not match the one that comes with Moss. Nothing was installed.",
            ));
        }
        self.emit(recipe, "unpack", got.bytes, Some(artifact.size), None);
        let limits = UnpackLimits { strip: artifact.strip, max_files: self.deps.max_unpack_files, max_bytes: self.deps.max_unpack_bytes };
        match artifact.format {
            Format::TarGz => {
                let (file, staged, cancel) = (file.clone(), staged.to_path_buf(), cancel.clone());
                tokio::task::spawn_blocking(move || unpack_tar_gz(&file, &staged, limits, &cancel))
                    .await
                    .map_err(|_| EngineError::internal("The unpack stopped."))??;
            }
            Format::Zip => {
                unpack_zip(&file, staged, limits, cancel).await?;
            }
            Format::Gz | Format::File => {
                // One file: with gzip or as it is. It goes into the folder "bin".
                let name = artifact.name.clone().unwrap_or_default();
                if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)) {
                    return Err(EngineError::invalid("The recipe has no good file name."));
                }
                let (file, staged, gz, cancel) = (file.clone(), staged.to_path_buf(), artifact.format == Format::Gz, cancel.clone());
                tokio::task::spawn_blocking(move || write_single(&file, &staged, &name, gz, &limits, &cancel))
                    .await
                    .map_err(|_| EngineError::internal("The unpack stopped."))??;
            }
        }
        Ok((got.sha256, artifact.url))
    }

    async fn npm_install(&self, recipe: &Recipe, staged: &Path, work: &Path, cancel: &Cancel) -> Result<()> {
        {
            let (staged, package_json, lock) = (staged.to_path_buf(), recipe.package_json.clone(), recipe.lock.clone());
            tokio::task::spawn_blocking(move || -> Result<()> {
                make_dir_755(&staged)?;
                std::fs::write(staged.join("package.json"), package_json)?;
                std::fs::write(staged.join("package-lock.json"), lock)?;
                Ok(())
            })
            .await
            .map_err(|_| EngineError::internal("The install stopped."))??;
        }
        let target = self.deps.locator.target();
        let (platform, arch) = target.split_once('-').unwrap_or(("darwin", "arm64"));
        let core = self.deps.core.clone();
        let (id, label, version) = (recipe.id.clone(), recipe.label.clone(), recipe.version.clone());
        let done = install_lock(InstallLock {
            lock: recipe.lock.clone(),
            dest: staged.to_path_buf(),
            work: work.to_path_buf(),
            download: self.deps.download.clone(),
            platform: platform.to_owned(),
            arch: arch.to_owned(),
            cancel: cancel.clone(),
            // The thread of the sheet fills with the packages that are here.
            on_progress: Arc::new(move |n, total| {
                core.bus.publish(
                    "lsp.install",
                    json!({ "id": id, "label": label, "phase": "download", "bytes": n, "total": total, "version": version, "message": Value::Null }),
                );
            }),
            concurrency: 4,
        })
        .await?;
        self.emit(recipe, "unpack", 0, None, None);
        tracing::debug!(id = %recipe.id, packages = done, "the packages are here");
        Ok(())
    }
}

fn make_dir_755(path: &Path) -> Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    std::fs::DirBuilder::new().recursive(true).mode(0o755).create(path)?;
    Ok(())
}

/// One file, with gzip or as it is, into `<staged>/bin/<name>`.
fn write_single(file: &Path, staged: &Path, name: &str, gz: bool, limits: &UnpackLimits, cancel: &Cancel) -> Result<()> {
    make_dir_755(&staged.join("bin"))?;
    let out_path = staged.join("bin").join(name);
    let mut out = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o755).open(&out_path)?;
    let source = std::fs::File::open(file)?;
    let mut reader: Box<dyn Read> = if gz { Box::new(flate2::read::GzDecoder::new(source)) } else { Box::new(source) };
    let mut buf = vec![0u8; 64 * 1024];
    let mut total = 0u64;
    loop {
        cancel.check()?;
        let n = reader.read(&mut buf).map_err(|_| crate::unpack::bad("the file ends too early or is wrong."))?;
        if n == 0 {
            break;
        }
        total += n as u64;
        if total > limits.max_bytes {
            return Err(crate::unpack::bad("the file is too large when it is unpacked."));
        }
        out.write_all(&buf[..n])?;
    }
    drop(out);
    std::fs::set_permissions(&out_path, std::fs::Permissions::from_mode(0o755))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_need_https_a_host_of_the_list_and_no_user_or_port() {
        assert_eq!(check_url("https://github.com/a/b.zip", Hosts::Catalog).unwrap(), "github.com");
        assert_eq!(check_url("https://Releases.Hashicorp.com/x", Hosts::Catalog).unwrap(), "releases.hashicorp.com");
        for bad in [
            "http://github.com/a",
            "https://github.com:444/a",
            "https://user@github.com/a",
            "https://user:pw@github.com/a",
            "https://github.com.evil.example/a",
            "https://evilgithub.com/a",
            "https://example.com/a",
            "https:///a",
            "ftp://github.com/a",
            "https://github.com/a b",
            "file:///etc/passwd",
        ] {
            assert!(check_url(bad, Hosts::Catalog).is_err(), "{bad}");
        }
    }

    #[test]
    fn redirects_may_be_relative() {
        assert_eq!(resolve_location("https://github.com/a/b/c.zip?x=1", "/d/e.zip"), "https://github.com/d/e.zip");
        assert_eq!(resolve_location("https://github.com/a/b/c.zip", "d.zip"), "https://github.com/a/b/d.zip");
        assert_eq!(resolve_location("https://github.com/a", "https://objects.githubusercontent.com/x"), "https://objects.githubusercontent.com/x");
        assert_eq!(resolve_location("https://github.com/a", "//objects.githubusercontent.com/x"), "https://objects.githubusercontent.com/x");
        // A redirect to another scheme is then refused by the check of the next hop.
        assert!(check_url(&resolve_location("https://github.com/a", "http://github.com/x"), Hosts::Catalog).is_err());
    }

    #[test]
    fn hex_of_bytes() {
        assert_eq!(hex(&[0, 1, 0xab, 0xff]), "0001abff");
    }
}
