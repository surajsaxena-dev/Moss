//! Install the packages of an npm lock file without npm.
//!
//! A server of the catalog that is an npm package comes with a lock file. The
//! lock file names each package with its address on registry.npmjs.org and its
//! SHA-512. Enigma does what `npm ci` does for such a file, with its own code:
//!
//! - It needs no npm on the computer. (The server itself is a script of node:
//!   it runs with the node that the app brings, or the node of this computer.)
//! - It downloads each package from the registry only, over https, and it
//!   checks the SHA-512 of the file before it unpacks it. A package that does
//!   not match stops the install.
//! - It unpacks each package into the folder that the lock file names, with
//!   the unpacker of Moss (no path with "..", no link that leaves the folder,
//!   a limit of files and of bytes).
//! - No script of a package ever runs. There is nothing that could run it.
//! - It makes the links in `node_modules/.bin` for the programs of a package.
//! - It leaves out a package for another kind of computer (such as an
//!   optional package for Linux), and a package of development.

use crate::install::{DownloadOptions, Downloader, Hosts};
use crate::unpack::{Cancel, UnpackLimits, unpack_tar_gz};
use enigma_core::{EngineError, Result};
use ring::digest;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::Read;
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

/// The one host that a package may come from.
pub const REGISTRY: &str = "registry.npmjs.org";

/// The most bytes that one package file may have, and that its files may have after the unpack.
const MAX_FILE_BYTES: u64 = 200 * 1024 * 1024;
const MAX_UNPACK_BYTES: u64 = 600 * 1024 * 1024;
const MAX_UNPACK_FILES: u64 = 30_000;

/// One package to install.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PlannedPackage {
    /// Where it goes: "node_modules/@vue/language-server".
    pub path: String,
    /// The name: "@vue/language-server".
    pub name: String,
    pub resolved: String,
    /// The SHA-512 as the lock file writes it: "sha512-<base64>".
    pub integrity: String,
    pub bins: BTreeMap<String, String>,
}

fn invalid(message: impl Into<String>) -> EngineError {
    EngineError::invalid(message)
}

/// A folder name of a package path: letters, digits and a few signs. Never "." or "..".
fn segment_ok(part: &str) -> bool {
    !part.is_empty()
        && part.len() <= 214
        && part != "."
        && part != ".."
        && part.bytes().all(|b| b.is_ascii_alphanumeric() || b"@._~+-".contains(&b))
}

/// True when a value fits a list of "os" or "cpu" of a package ("darwin", "!win32"). Without a list, it fits.
pub fn platform_fits(list: Option<&Vec<Value>>, current: &str) -> bool {
    let Some(list) = list else { return true };
    let items: Vec<&str> = list.iter().filter_map(Value::as_str).collect();
    if items.is_empty() {
        return true;
    }
    let allowed: Vec<&&str> = items.iter().filter(|x| !x.starts_with('!')).collect();
    if items.iter().any(|x| x.strip_prefix('!') == Some(current)) {
        return false;
    }
    allowed.is_empty() || allowed.iter().any(|x| ***x == *current)
}

/// True for an address on the registry: https, no user, no port, a file ".tgz".
pub fn registry_url_ok(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://") else { return false };
    if !url.bytes().all(|b| (0x21..0x7f).contains(&b)) {
        return false;
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if authority != REGISTRY {
        return false;
    }
    let path = tail.split(['?', '#']).next().unwrap_or("");
    path.starts_with('/') && path.ends_with(".tgz")
}

fn is_sha512(h: &str) -> bool {
    let Some(rest) = h.strip_prefix("sha512-") else { return false };
    let body = rest.trim_end_matches('=');
    rest.len() - body.len() <= 2
        && !body.is_empty()
        && body.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/')
}

fn check_source(entry: &Value, path: &str) -> Result<(String, String)> {
    let here = format!("The lock file has a bad entry for {path}.");
    let (Some(resolved), Some(integrity)) = (entry["resolved"].as_str(), entry["integrity"].as_str()) else {
        return Err(invalid(here));
    };
    if !registry_url_ok(resolved) {
        return Err(invalid(format!("{here} A package must come from {REGISTRY}.")));
    }
    // The lock file may list more than one hash: Moss takes the SHA-512.
    let Some(sha512) = integrity.split_whitespace().find(|h| is_sha512(h)) else {
        return Err(invalid(format!("{here} It has no SHA-512.")));
    };
    Ok((resolved.to_owned(), sha512.to_owned()))
}

fn bins_of(entry: &Value, name: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    let ok = |bin: &str| !bin.is_empty() && bin.len() <= 100 && bin.bytes().all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b));
    match &entry["bin"] {
        Value::String(file) => {
            let bin = name.rsplit('/').next().unwrap_or(name);
            if ok(bin) {
                out.insert(bin.to_owned(), file.clone());
            }
        }
        Value::Object(map) => {
            for (bin, file) in map {
                if let (true, Some(file)) = (ok(bin), file.as_str()) {
                    out.insert(bin.clone(), file.to_owned());
                }
            }
        }
        _ => {}
    }
    out
}

/// The packages that an install puts on this computer, in the order of their paths. It fails for a lock
/// file that Moss does not install: a link, a bundled package, an address that is not the registry.
pub fn plan_lock(lock_text: &str, platform: &str, arch: &str) -> Result<Vec<PlannedPackage>> {
    let lock: Value = serde_json::from_str(lock_text).map_err(|_| invalid("The lock file is not JSON."))?;
    let (Some(packages), true) = (lock["packages"].as_object(), lock["lockfileVersion"].as_u64().unwrap_or(0) >= 2) else {
        return Err(invalid("The lock file has no list of packages."));
    };
    let mut paths: Vec<&String> = packages.keys().collect();
    paths.sort();
    let mut out = Vec::new();
    for path in paths {
        let entry = &packages[path];
        if path.is_empty() {
            continue;
        }
        if entry["link"].as_bool() == Some(true) || entry["inBundle"].as_bool() == Some(true) {
            return Err(invalid(format!("The lock file has a link or a bundled package: {path}.")));
        }
        let parts: Vec<&str> = path.split('/').collect();
        if parts[0] != "node_modules" || parts.len() > 40 || !parts.iter().all(|p| segment_ok(p)) {
            return Err(invalid(format!("The lock file has a bad path: {path}.")));
        }
        if entry["dev"].as_bool() == Some(true) {
            continue;
        }
        let fits = platform_fits(entry["os"].as_array(), platform) && platform_fits(entry["cpu"].as_array(), arch);
        if !fits {
            if entry["optional"].as_bool() == Some(true) {
                continue;
            }
            return Err(EngineError::unavailable(format!("The package {path} does not run on this computer.")));
        }
        // The name is the part after the last "node_modules/", with its scope.
        let at = parts.iter().rposition(|p| *p == "node_modules").unwrap_or(0);
        let name = parts[at + 1..].join("/");
        let (resolved, integrity) = check_source(entry, path)?;
        out.push(PlannedPackage { path: path.clone(), bins: bins_of(entry, &name), name, resolved, integrity });
    }
    Ok(out)
}

fn base64(bytes: &[u8]) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ABC[((n >> (18 - 6 * i)) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// The SHA-512 of a file as "sha512-<base64>".
pub fn sha512_of(file: &Path) -> std::io::Result<String> {
    let mut ctx = digest::Context::new(&digest::SHA512);
    let mut f = std::fs::File::open(file)?;
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        ctx.update(&buf[..n]);
    }
    Ok(format!("sha512-{}", base64(ctx.finish().as_ref())))
}

/// The folder "node_modules" that a package is in: "node_modules" or "node_modules/a/node_modules".
fn modules_dir_of(path: &str) -> String {
    let parts: Vec<&str> = path.split('/').collect();
    let scoped = parts.len() >= 2 && parts[parts.len() - 2].starts_with('@');
    parts[..parts.len() - if scoped { 2 } else { 1 }].join("/")
}

/// The path from the folder `from` to `to`, both absolute and without "..".
pub fn relative_path(from: &Path, to: &Path) -> PathBuf {
    let a: Vec<Component> = from.components().collect();
    let b: Vec<Component> = to.components().collect();
    let common = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let mut out = PathBuf::new();
    for _ in common..a.len() {
        out.push("..");
    }
    for c in &b[common..] {
        out.push(c.as_os_str());
    }
    out
}

/// Make the links of the programs of a package, in the ".bin" folder beside it.
fn link_bins(dest: &Path, pkg: &PlannedPackage) -> std::io::Result<()> {
    if pkg.bins.is_empty() {
        return Ok(());
    }
    let root = dest.join(&pkg.path);
    let bin_dir = dest.join(modules_dir_of(&pkg.path)).join(".bin");
    std::fs::create_dir_all(&bin_dir)?;
    for (bin, file) in &pkg.bins {
        // A program of a package is a file in the folder of the package.
        let mut target = root.clone();
        for part in file.split('/') {
            match part {
                "" | "." => {}
                ".." => {
                    target.pop();
                }
                p => target.push(p),
            }
        }
        if target == root || !target.starts_with(&root) || !target.exists() {
            continue;
        }
        // A read-only file is still a file that a start can read.
        let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755));
        let link = bin_dir.join(bin);
        if link.symlink_metadata().is_ok() {
            continue;
        }
        std::os::unix::fs::symlink(relative_path(&bin_dir, &target), link)?;
    }
    Ok(())
}

pub struct InstallLock {
    pub lock: String,
    /// The folder that gets "node_modules".
    pub dest: PathBuf,
    /// A folder for the files that come, which the caller removes.
    pub work: PathBuf,
    pub download: Downloader,
    pub platform: String,
    pub arch: String,
    pub cancel: Cancel,
    /// Called after each package: how many are done, and how many there are.
    pub on_progress: Arc<dyn Fn(usize, usize) + Send + Sync>,
    /// How many packages come at the same time.
    pub concurrency: usize,
}

/// Install the packages of a lock file into `dest`. It gives the number of packages. All packages come and
/// are checked first (some at the same time). Only then each one is unpacked, in the order of its path, so
/// a package is in place before the packages that are inside its folder "node_modules".
pub async fn install_lock(o: InstallLock) -> Result<usize> {
    let plan = plan_lock(&o.lock, &o.platform, &o.arch)?;
    if plan.is_empty() {
        return Ok(0);
    }
    std::fs::create_dir_all(&o.dest)?;
    let base = o.dest.canonicalize()?;
    let files: Vec<PathBuf> = (0..plan.len()).map(|i| o.work.join(format!("package-{i}.tgz"))).collect();
    let next = Arc::new(AtomicUsize::new(0));
    let done = Arc::new(AtomicUsize::new(0));
    let plan = Arc::new(plan);
    let files = Arc::new(files);
    // A failure of one worker stops the others.
    let stop = Cancel::new();
    let mut workers = tokio::task::JoinSet::new();
    for _ in 0..o.concurrency.clamp(1, plan.len()) {
        let (plan, files, next, done, stop) = (plan.clone(), files.clone(), next.clone(), done.clone(), stop.clone());
        let (download, parent, on_progress) = (o.download.clone(), o.cancel.clone(), o.on_progress.clone());
        workers.spawn(async move {
            loop {
                if stop.is_set() || parent.is_set() {
                    return Ok(());
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                let Some(pkg) = plan.get(i) else { return Ok(()) };
                let file = files[i].clone();
                let result = async {
                    let options = DownloadOptions { hosts: Hosts::Catalog, max_bytes: MAX_FILE_BYTES, cancel: stop.clone(), on_progress: Arc::new(|_, _| {}) };
                    download(pkg.resolved.clone(), file.clone(), options).await?;
                    let integrity = tokio::task::spawn_blocking(move || sha512_of(&file))
                        .await
                        .map_err(|_| EngineError::internal("The check stopped."))??;
                    if integrity != pkg.integrity {
                        return Err(EngineError::new(
                            "E_TAMPER",
                            format!("The SHA-512 of the package {} did not match the lock file. Nothing was installed.", pkg.name),
                        ));
                    }
                    Ok(())
                }
                .await;
                if let Err(e) = result {
                    stop.set();
                    return Err(e);
                }
                on_progress(done.fetch_add(1, Ordering::Relaxed) + 1, plan.len());
            }
        });
    }
    let mut failure: Option<EngineError> = None;
    while let Some(joined) = workers.join_next().await {
        match joined {
            Ok(Ok(())) => {}
            // The first failure counts; the ones after it are the stops that it caused.
            Ok(Err(e)) => match &failure {
                Some(first) if first.code != "E_CANCELLED" => {}
                _ => failure = Some(e),
            },
            Err(_) => {
                stop.set();
                failure.get_or_insert(EngineError::internal("A download stopped."));
            }
        }
    }
    o.cancel.check()?;
    if let Some(e) = failure {
        return Err(e);
    }
    let count = plan.len();
    let cancel = o.cancel.clone();
    tokio::task::spawn_blocking(move || -> Result<()> {
        for (i, pkg) in plan.iter().enumerate() {
            let where_ = base.join(&pkg.path);
            let _ = std::fs::remove_dir_all(&where_);
            let limits = UnpackLimits { strip: 1, max_files: MAX_UNPACK_FILES, max_bytes: MAX_UNPACK_BYTES };
            unpack_tar_gz(&files[i], &where_, limits, &cancel)?;
            let _ = std::fs::remove_file(&files[i]);
        }
        // The links come last, when all packages are in place.
        for pkg in plan.iter() {
            link_bins(&base, pkg)?;
        }
        Ok(())
    })
    .await
    .map_err(|_| EngineError::internal("The unpack stopped."))??;
    Ok(count)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn lock(packages: Value) -> String {
        json!({ "name": "t", "lockfileVersion": 3, "requires": true, "packages": packages }).to_string()
    }

    fn pkg(extra: Value) -> Value {
        let mut v = json!({
            "version": "1.0.0",
            "resolved": "https://registry.npmjs.org/a/-/a-1.0.0.tgz",
            "integrity": "sha512-AAAA",
        });
        v.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        v
    }

    #[test]
    fn plans_what_this_computer_needs() {
        let text = lock(json!({
            "": { "name": "t" },
            "node_modules/@vue/language-server": pkg(json!({ "bin": { "vue-language-server": "bin/vue.js" } })),
            "node_modules/a": pkg(json!({ "bin": "cli.js" })),
            "node_modules/a/node_modules/b": pkg(json!({})),
            "node_modules/fsevents": pkg(json!({ "optional": true, "os": ["darwin"] })),
            "node_modules/linux-only": pkg(json!({ "optional": true, "os": ["linux"] })),
            "node_modules/not-win": pkg(json!({ "os": ["!win32"], "cpu": ["arm64", "x64"] })),
            "node_modules/tool": pkg(json!({ "dev": true })),
        }));
        let plan = plan_lock(&text, "darwin", "arm64").unwrap();
        let paths: Vec<_> = plan.iter().map(|p| p.path.as_str()).collect();
        assert_eq!(
            paths,
            [
                "node_modules/@vue/language-server",
                "node_modules/a",
                "node_modules/a/node_modules/b",
                "node_modules/fsevents",
                "node_modules/not-win"
            ]
        );
        assert_eq!(plan[0].name, "@vue/language-server");
        assert_eq!(plan[2].name, "b");
        assert_eq!(plan[1].bins["a"], "cli.js");
        assert_eq!(plan[0].bins["vue-language-server"], "bin/vue.js");
        // Linux does not take fsevents, and a package that is not optional is an error.
        let linux = plan_lock(&text, "linux", "x64").unwrap();
        assert!(linux.iter().all(|p| p.name != "fsevents"));
        assert!(linux.iter().any(|p| p.name == "linux-only"));
        let hard = lock(json!({ "node_modules/x": pkg(json!({ "os": ["linux"] })) }));
        assert_eq!(plan_lock(&hard, "darwin", "arm64").unwrap_err().code, "E_UNAVAILABLE");
    }

    #[test]
    fn refuses_a_lock_file_that_is_not_the_registry_or_not_a_plain_path() {
        let cases = [
            json!({ "node_modules/x": pkg(json!({ "resolved": "https://evil.example/x.tgz" })) }),
            json!({ "node_modules/x": pkg(json!({ "resolved": "http://registry.npmjs.org/x.tgz" })) }),
            json!({ "node_modules/x": pkg(json!({ "resolved": "https://registry.npmjs.org:8443/x.tgz" })) }),
            json!({ "node_modules/x": pkg(json!({ "resolved": "https://user@registry.npmjs.org/x.tgz" })) }),
            json!({ "node_modules/x": pkg(json!({ "resolved": "https://registry.npmjs.org.evil.example/x.tgz" })) }),
            json!({ "node_modules/x": pkg(json!({ "resolved": "https://registry.npmjs.org/x.zip" })) }),
            json!({ "node_modules/x": pkg(json!({ "integrity": "sha1-AAAA" })) }),
            json!({ "node_modules/x": pkg(json!({ "link": true })) }),
            json!({ "node_modules/x": pkg(json!({ "inBundle": true })) }),
            json!({ "node_modules/../x": pkg(json!({})) }),
            json!({ "node_modules/a/b": pkg(json!({})) , "other/x": pkg(json!({})) }),
            json!({ "node_modules/x": json!({ "version": "1" }) }),
        ];
        for packages in cases {
            let text = lock(packages.clone());
            assert!(plan_lock(&text, "darwin", "arm64").is_err(), "{packages}");
        }
        assert!(plan_lock("not json", "darwin", "arm64").is_err());
        assert!(plan_lock(r#"{"lockfileVersion":1,"packages":{}}"#, "darwin", "arm64").is_err());
        // Two hashes: the SHA-512 is the one that counts.
        let two = lock(json!({ "node_modules/x": pkg(json!({ "integrity": "sha1-abc sha512-QUJD" })) }));
        assert_eq!(plan_lock(&two, "darwin", "arm64").unwrap()[0].integrity, "sha512-QUJD");
    }

    #[test]
    fn the_catalog_locks_are_plain_and_fit_this_kind_of_computer() {
        for r in crate::catalog::recipes().iter().filter(|r| r.source == crate::catalog::Source::Npm) {
            for (platform, arch) in [("darwin", "arm64"), ("darwin", "x64")] {
                let plan = plan_lock(&r.lock, platform, arch).unwrap_or_else(|e| panic!("{}: {e}", r.id));
                assert!(!plan.is_empty(), "{}", r.id);
                assert!(plan.iter().any(|p| p.path == format!("node_modules/{}", r.package.as_deref().unwrap())), "{}", r.id);
                let entry = r.entry.strip_prefix("node_modules/.bin/").unwrap();
                assert!(plan.iter().any(|p| p.bins.contains_key(entry)), "{}: no program {entry}", r.id);
            }
        }
    }

    #[test]
    fn hashes_and_paths() {
        assert_eq!(base64(b""), "");
        assert_eq!(base64(b"f"), "Zg==");
        assert_eq!(base64(b"fo"), "Zm8=");
        assert_eq!(base64(b"foo"), "Zm9v");
        assert_eq!(base64(b"foobar"), "Zm9vYmFy");
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("f"), "abc").unwrap();
        // SHA-512 of "abc", as npm writes it.
        assert_eq!(
            sha512_of(&dir.path().join("f")).unwrap(),
            "sha512-3a81oZNherrMQXNJriBBMRLm+k6JqX6iCp7u5ktV05ohkpkqJ0/BqDa6PCOj/uu9RU1EI2Q86A4qmslPpUyknw=="
        );
        assert_eq!(modules_dir_of("node_modules/a"), "node_modules");
        assert_eq!(modules_dir_of("node_modules/@s/a"), "node_modules");
        assert_eq!(modules_dir_of("node_modules/a/node_modules/b"), "node_modules/a/node_modules");
        assert_eq!(relative_path(Path::new("/x/node_modules/.bin"), Path::new("/x/node_modules/a/bin/cli.js")), Path::new("../a/bin/cli.js"));
        assert!(platform_fits(None, "darwin"));
        assert!(platform_fits(Some(&vec![json!("!win32")]), "darwin"));
        assert!(!platform_fits(Some(&vec![json!("!darwin")]), "darwin"));
        assert!(!platform_fits(Some(&vec![json!("linux")]), "darwin"));
    }
}
