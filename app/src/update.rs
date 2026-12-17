//! The self-update of Moss.app: Moss › Check for Updates…, and a look once a day (Moss › Check
//! for Updates Automatically turns that off).
//!
//! - The feed is one https address, given when a release is built (`MOSS_UPDATE_FEED`). A build
//!   without it, and a build with no seal, looks for nothing.
//! - The feed is a small file, `moss-update.json`: `{"update": "<JSON text>", "ed25519": "<hex>",
//!   "mldsa65": "<hex>"}`, written by `scripts/update.mjs`. Both signatures must hold with the
//!   publisher keys inside this app (the keys of the seal) before Moss reads the update at all.
//! - The update names a version, the zip of the new app (beside the feed), its SHA-256 and its
//!   size. Install asks first. Then Moss downloads the zip over https, checks its size and its
//!   SHA-256, unpacks it with ditto in a folder beside the app, checks the seal of the new app with
//!   the keys of this one, its identifier and its version, and swaps the two apps with two
//!   renames. A failure at any step leaves the app as it was. Then Moss starts the new app and quits.
//!
//! An address or a key never goes to the log; a version does.

use crate::seal::{self, PublicKeys};
use enigma::Confirm;
use enigma_lsp::install::{DownloadOptions, Hosts, https_download};
use ring::digest::{Context, SHA256};
use serde::{Deserialize, Serialize};
use std::fs;
use std::io::Read;
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub const SPEC: &str = "moss.update/1";
/// The address of the feed, from the build. None: this build looks for no update.
const FEED: Option<&str> = option_env!("MOSS_UPDATE_FEED");
/// A feed file is small.
const MAX_FEED: u64 = 256 * 1024;
/// No Moss comes near this.
const MAX_APP: u64 = 2 * 1024 * 1024 * 1024;
/// The folder of an install, beside the app. What a past install left is removed at the start.
const STAGE_PREFIX: &str = ".moss-update-";
const DAY: Duration = Duration::from_secs(24 * 60 * 60);
/// The first look of a day waits a little after the start, so the start stays quick.
const FIRST_WAIT: Duration = Duration::from_secs(90);
const IDENTIFIER: &str = "dev.moss.ide";

/// An update, as the feed tells it, after both signatures held.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub spec: String,
    pub app: String,
    pub arch: String,
    pub version: String,
    /// The file name of the zip, beside the feed.
    pub file: String,
    pub sha256: String,
    pub bytes: u64,
    #[serde(default)]
    pub notes: String,
    pub published: String,
}

#[derive(Deserialize)]
struct Feed {
    update: String,
}

/// A version of three numbers: "1.2.0".
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Version(u64, u64, u64);

pub fn version(text: &str) -> Option<Version> {
    let mut parts = text.split('.');
    let mut next = || -> Option<u64> {
        let p = parts.next()?;
        (!p.is_empty() && p.len() <= 9 && p.bytes().all(|b| b.is_ascii_digit())).then(|| p.parse().ok())?
    };
    let v = Version(next()?, next()?, next()?);
    parts.next().is_none().then_some(v)
}

/// The architecture that this app runs on, as the feed names it.
fn arch_fits(arch: &str) -> bool {
    arch == "universal" || arch == std::env::consts::ARCH
}

/// A plain file name of a zip: no folder, no dot at its start.
fn plain_zip_name(name: &str) -> bool {
    name.len() <= 200
        && name.ends_with(".zip")
        && !name.starts_with('.')
        && name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Read a feed: both signatures first, then the update and its rules.
pub fn read_feed(file: &[u8], keys: &PublicKeys) -> Result<Update, String> {
    if file.len() as u64 > MAX_FEED {
        return Err("The update file is too big.".into());
    }
    let feed: Feed = serde_json::from_slice(file).map_err(|_| "The update file does not read.".to_owned())?;
    seal::verify_signatures(feed.update.as_bytes(), file, keys, "the update")
        .map_err(|d| format!("The update is not signed by the publisher of Moss: {d}."))?;
    let u: Update = serde_json::from_str(&feed.update).map_err(|_| "The update does not read.".to_owned())?;
    if u.spec != SPEC || u.app != "Moss" {
        return Err("The update file is of another kind.".into());
    }
    if !arch_fits(&u.arch) {
        return Err(format!("The update is for another kind of Mac ({}).", u.arch));
    }
    if version(&u.version).is_none() {
        return Err("The version of the update does not read.".into());
    }
    if !plain_zip_name(&u.file) {
        return Err("The update names its file in a way that Moss does not take.".into());
    }
    if u.sha256.len() != 64 || !u.sha256.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
        return Err("The update has no SHA-256 that reads.".into());
    }
    if u.bytes == 0 || u.bytes > MAX_APP {
        return Err("The size of the update is wrong.".into());
    }
    Ok(u)
}

/// True when the update is newer than this app.
pub fn is_newer(update: &Update, current: &str) -> bool {
    matches!((version(&update.version), version(current)), (Some(a), Some(b)) if a > b)
}

/// The address of the zip: beside the feed.
pub fn zip_address(feed: &str, file: &str) -> String {
    let base = feed.split(['?', '#']).next().unwrap_or(feed);
    let dir = base.rsplit_once('/').map_or(base, |(d, _)| d);
    format!("{dir}/{file}")
}

/// The address of the feed of this build, when it has one that Moss takes: plain https.
fn feed() -> Option<&'static str> {
    FEED.filter(|f| f.starts_with("https://") && f.len() < 2048 && f.bytes().all(|b| (0x21..0x7f).contains(&b)))
}

fn sha256_of(path: &Path) -> std::io::Result<(String, u64)> {
    let mut file = fs::File::open(path)?;
    let mut ctx = Context::new(&SHA256);
    let mut buf = vec![0u8; 1 << 20];
    let mut total = 0u64;
    loop {
        let n = file.read(&mut buf)?;
        if n == 0 {
            break;
        }
        total += n as u64;
        ctx.update(&buf[..n]);
    }
    let hex: String = ctx.finish().as_ref().iter().map(|b| format!("{b:02x}")).collect();
    Ok((hex, total))
}

/// One value of an Info.plist, read by plutil.
fn plist_value(plist: &Path, key: &str) -> Option<String> {
    let out = Command::new("/usr/bin/plutil").args(["-extract", key, "raw", "-o", "-"]).arg(plist).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

/// A new folder for an install, beside the app (so the swap is two renames on one disk).
pub fn make_stage(bundle: &Path) -> Result<PathBuf, String> {
    let parent = bundle.parent().ok_or("The app has no folder.")?;
    let nanos = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let stage = parent.join(format!("{STAGE_PREFIX}{}-{nanos}", std::process::id()));
    fs::DirBuilder::new().mode(0o700).create(&stage).map_err(|_| {
        format!(
            "Moss cannot write in {}, so it cannot replace itself. Get the new version from its download page.",
            parent.display()
        )
    })?;
    Ok(stage)
}

/// Remove what an earlier install left beside the app: folders of ours only, never a link.
pub fn clean_stages(bundle: &Path) {
    let Some(parent) = bundle.parent() else { return };
    let Ok(entries) = fs::read_dir(parent) else { return };
    for e in entries.flatten() {
        let name = e.file_name();
        let ours = name.to_str().is_some_and(|n| n.starts_with(STAGE_PREFIX));
        if ours && e.file_type().is_ok_and(|t| t.is_dir()) {
            let _ = fs::remove_dir_all(e.path());
        }
    }
}

/// Unpack the zip in the stage, check the new app, and swap it with the app at `bundle`. The zip
/// is checked again here (size and SHA-256), so nothing unpacks that the update did not name.
/// On an error the app at `bundle` is as it was.
pub fn put_in_place(zip: &Path, update: &Update, bundle: &Path, stage: &Path, keys: &PublicKeys) -> Result<(), String> {
    let (sha, bytes) = sha256_of(zip).map_err(|_| "The download does not read.".to_owned())?;
    if bytes != update.bytes || sha != update.sha256 {
        return Err("The download is not the file that the update names. Nothing changed.".into());
    }
    let out = stage.join("new");
    let unpacked = Command::new("/usr/bin/ditto")
        .args(["-x", "-k"])
        .arg(zip)
        .arg(&out)
        .stdin(Stdio::null())
        .output()
        .map_err(|_| "ditto did not run.".to_owned())?;
    if !unpacked.status.success() {
        return Err("The download does not unpack. Nothing changed.".into());
    }
    // The zip holds one app.
    let apps: Vec<PathBuf> = fs::read_dir(&out)
        .map_err(|_| "The download does not unpack. Nothing changed.".to_owned())?
        .flatten()
        .map(|e| e.path())
        .collect();
    let [new_app] = apps.as_slice() else {
        return Err("The download holds something else than one app. Nothing changed.".into());
    };
    if new_app.extension().is_none_or(|e| e != "app") || !fs::symlink_metadata(new_app).is_ok_and(|m| m.is_dir()) {
        return Err("The download holds something else than one app. Nothing changed.".into());
    }
    seal::verify(&new_app.join("Contents"), keys).map_err(|d| format!("The new Moss is not whole: {d}. Nothing changed."))?;
    let plist = new_app.join("Contents/Info.plist");
    if plist_value(&plist, "CFBundleIdentifier").as_deref() != Some(IDENTIFIER) {
        return Err("The download is another app. Nothing changed.".into());
    }
    if plist_value(&plist, "CFBundleShortVersionString").as_deref() != Some(update.version.as_str()) {
        return Err("The version of the download is not the one of the update. Nothing changed.".into());
    }
    let old = stage.join("old.app");
    fs::rename(bundle, &old).map_err(|_| "Moss could not move itself aside. Nothing changed.".to_owned())?;
    if fs::rename(new_app, bundle).is_err() {
        // Put the app back where it was.
        let back = fs::rename(&old, bundle);
        return Err(if back.is_ok() {
            "The new Moss could not take its place. Nothing changed.".into()
        } else {
            format!("The new Moss could not take its place, and the old one is in {}.", old.display())
        });
    }
    Ok(())
}

/// The app folder of the running program: `<app>/Contents/MacOS/<name>`.
fn running_bundle() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    seal::contents_of(&exe)?.parent().map(Path::to_path_buf)
}

fn download_options(max_bytes: u64) -> DownloadOptions {
    DownloadOptions {
        // Any host: what comes is checked by the signatures, the SHA-256 and the seal.
        hosts: Hosts::Any,
        max_bytes,
        cancel: enigma_lsp::unpack::Cancel::new(),
        on_progress: Arc::new(|_, _| {}),
    }
}

/// Look at the feed: the update when it is newer than this app.
async fn look(feed: &str, keys: &PublicKeys<'_>) -> Result<Option<Update>, String> {
    let dir = std::env::temp_dir().join(format!("{STAGE_PREFIX}feed-{}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::DirBuilder::new().mode(0o700).create(&dir).map_err(|_| "Moss could not make a folder for the update.".to_owned())?;
    let file = dir.join("moss-update.json");
    let got = https_download(feed, &file, &download_options(MAX_FEED)).await;
    let data = got.map_err(|e| format!("Moss could not read the update file: {}", e.message)).and_then(|_| {
        fs::read(&file).map_err(|_| "The update file does not read.".to_owned())
    });
    let _ = fs::remove_dir_all(&dir);
    let update = read_feed(&data?, keys)?;
    Ok(is_newer(&update, env!("CARGO_PKG_VERSION")).then_some(update))
}

/// Download, check and swap. The caller restarts the app after.
async fn install(feed: &str, update: &Update, bundle: &Path, keys: &PublicKeys<'_>) -> Result<(), String> {
    let stage = make_stage(bundle)?;
    let zip = stage.join("update.zip");
    let result = match https_download(&zip_address(feed, &update.file), &zip, &download_options(update.bytes)).await {
        Ok(_) => put_in_place(&zip, update, bundle, &stage, keys),
        Err(e) => Err(format!("The download did not finish: {}", e.message)),
    };
    if result.is_err() {
        let _ = fs::remove_dir_all(&stage);
    }
    result
}

// ---- the app ------------------------------------------------------------------------------------

#[derive(Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    /// Look once a day. On unless you turned it off.
    manual: bool,
    /// When the last look of a day was, in seconds.
    last_look: u64,
}

static BUSY: AtomicBool = AtomicBool::new(false);

fn settings_file(app: &AppHandle) -> Option<PathBuf> {
    use tauri::Manager;
    app.path().app_data_dir().ok().map(|d| d.join("update.json"))
}

fn read_settings(app: &AppHandle) -> Settings {
    settings_file(app).and_then(|f| fs::read(f).ok()).and_then(|d| serde_json::from_slice(&d).ok()).unwrap_or_default()
}

fn write_settings(app: &AppHandle, s: &Settings) {
    if let (Some(f), Ok(text)) = (settings_file(app), serde_json::to_vec(s)) {
        let _ = fs::write(f, text);
    }
}

/// True when Moss looks once a day (the check mark of the menu).
pub fn automatic(app: &AppHandle) -> bool {
    !read_settings(app).manual
}

/// The menu item "Check for Updates Automatically" turns the daily look on or off.
pub fn toggle_automatic(app: &AppHandle) {
    let mut s = read_settings(app);
    s.manual = !s.manual;
    write_settings(app, &s);
    tracing::info!(automatic = !s.manual, "the daily look for updates changed");
    crate::menu::refresh(app);
}

fn now_secs() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

fn tell(app: &AppHandle, title: &str, message: String) {
    app.dialog().message(message).title(title).kind(MessageDialogKind::Info).buttons(MessageDialogButtons::Ok).show(|_| {});
}

/// Moss › Check for Updates…: look now, and say what was found.
pub fn check_now(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move { run_look(&app, true).await });
}

/// At the start: clean what an earlier install left, then look once a day.
pub fn start(app: &AppHandle) {
    if !seal::SEALED {
        return;
    }
    if let Some(bundle) = running_bundle() {
        clean_stages(&bundle);
    }
    if feed().is_none() {
        tracing::info!("this build has no address of updates");
        return;
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(FIRST_WAIT).await;
        loop {
            let s = read_settings(&app);
            if !s.manual && now_secs().saturating_sub(s.last_look) >= DAY.as_secs() {
                run_look(&app, false).await;
            }
            tokio::time::sleep(Duration::from_secs(60 * 60)).await;
        }
    });
}

/// One look. `asked`: you chose the menu item, so each answer shows; the daily look shows only an update.
async fn run_look(app: &AppHandle, asked: bool) {
    let current = env!("CARGO_PKG_VERSION");
    let Some(feed) = feed().filter(|_| seal::SEALED) else {
        if asked {
            tell(
                app,
                "Check for Updates",
                format!("This build of Moss ({current}) looks for no updates. Get a newer Moss from the place where you got this one."),
            );
        }
        return;
    };
    if BUSY.swap(true, Ordering::SeqCst) {
        if asked {
            tell(app, "Check for Updates", "Moss is looking for an update, or installing one, already.".into());
        }
        return;
    }
    let keys = seal::keys();
    let found = look(feed, &keys).await;
    let mut s = read_settings(app);
    s.last_look = now_secs();
    write_settings(app, &s);
    match found {
        Ok(None) => {
            tracing::info!(current, "Moss is up to date");
            if asked {
                tell(app, "Check for Updates", format!("Moss {current} is the newest version."));
            }
        }
        Err(why) => {
            tracing::warn!("the look for an update failed");
            if asked {
                tell(app, "Check for Updates", why);
            }
        }
        Ok(Some(update)) => {
            tracing::info!(version = %update.version, "an update is there");
            offer(app, feed, update).await;
        }
    }
    BUSY.store(false, Ordering::SeqCst);
}

/// Ask before the install; then install and restart, or say why not.
async fn offer(app: &AppHandle, feed: &str, update: Update) {
    use enigma::Host;
    let current = env!("CARGO_PKG_VERSION");
    let notes: String = update.notes.chars().take(700).collect();
    let host = crate::host::TauriHost { app: app.clone() };
    let yes = host
        .confirm(Confirm {
            title: format!("Moss {} is ready", update.version),
            message: format!(
                "You have Moss {current}.{}\n\nMoss downloads the new version, checks its signatures and its seal, puts it in the place of this one and starts again. Your projects, settings and drafts stay.",
                if notes.is_empty() { String::new() } else { format!("\n\n{notes}") }
            ),
            action: "Install and Restart".into(),
        })
        .await;
    if !yes {
        return;
    }
    let Some(bundle) = running_bundle() else {
        tell(app, "Update", "Moss is not running from an app folder, so it cannot replace itself.".into());
        return;
    };
    let keys = seal::keys();
    match install(feed, &update, &bundle, &keys).await {
        Ok(()) => {
            tracing::info!(version = %update.version, "the update is in place; Moss starts again");
            restart(app, &bundle);
        }
        Err(why) => {
            tracing::warn!("the update did not install");
            tell(app, "The update did not install", why);
        }
    }
}

/// Start the new app once this one has quit, then quit. A small shell waits for this process.
fn restart(app: &AppHandle, bundle: &Path) {
    let spawned = Command::new("/bin/sh")
        .args([
            "-c",
            "while /bin/kill -0 \"$1\" 2>/dev/null; do /bin/sleep 0.2; done; exec /usr/bin/open \"$2\"",
            "moss-update",
        ])
        .arg(std::process::id().to_string())
        .arg(bundle)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .process_group(0)
        .spawn();
    if spawned.is_err() {
        tell(app, "Update", "The new Moss is in place. Quit Moss and open it again.".into());
        return;
    }
    app.exit(0);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn versions_compare_as_numbers() {
        assert!(version("1.10.0") > version("1.9.9"));
        assert!(version("2.0.0") > version("1.99.99"));
        assert_eq!(version("1.1.0"), Some(Version(1, 1, 0)));
        for bad in ["1.1", "1.1.0.0", "v1.1.0", "1.1.0-beta", "1..0", "", "1.1.x"] {
            assert_eq!(version(bad), None, "{bad}");
        }
    }

    #[test]
    fn the_zip_is_beside_the_feed() {
        assert_eq!(
            zip_address("https://example.com/moss/latest/download/moss-update.json", "Moss_1.2.0_aarch64.app.zip"),
            "https://example.com/moss/latest/download/Moss_1.2.0_aarch64.app.zip"
        );
        assert_eq!(zip_address("https://example.com/u.json?x=1", "a.zip"), "https://example.com/a.zip");
    }

    #[test]
    fn a_zip_name_is_a_plain_name() {
        assert!(plain_zip_name("Moss_1.2.0_aarch64.app.zip"));
        for bad in ["../x.zip", "a/b.zip", ".x.zip", "x.tar", "x y.zip", "x.zip/"] {
            assert!(!plain_zip_name(bad), "{bad}");
        }
    }

    #[test]
    fn this_build_has_no_feed_unless_one_is_given() {
        // A test build is made without MOSS_UPDATE_FEED.
        if FEED.is_none() {
            assert_eq!(feed(), None);
        }
    }
}
