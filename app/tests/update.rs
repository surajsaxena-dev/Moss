//! The self-update (`moss_app::update`) on fake apps that the scripts of the build sealed
//! (`scripts/seal.mjs`) and packed with a signed update file (`scripts/update.mjs`). So each test
//! also proves that the signatures of Node read right in Rust.
//!
//! The keys are throwaway keys that the tests make. The publisher key never comes into a test.

mod common;

use common::*;
use moss_app::update::{Update, clean_stages, is_newer, make_stage, put_in_place, read_feed};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

fn plist(version: &str) -> String {
    plist_of("dev.moss.ide", version)
}

fn plist_of(identifier: &str, version: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>{identifier}</string><key>CFBundleShortVersionString</key><string>{version}</string></dict></plist>
"#
    )
}

/// A fake Moss.app of a version in `<dir>/<place>/Moss.app`, sealed with a key file.
fn fake_app(dir: &Path, place: &str, version: &str, keys: &Keys) -> PathBuf {
    fake_app_with(dir, place, &plist(version), version, keys)
}

/// A fake app with the Info.plist that a test gives, sealed with a key file.
fn fake_app_with(dir: &Path, place: &str, info: &str, version: &str, keys: &Keys) -> PathBuf {
    let app = dir.join(place).join("Moss.app");
    let c = app.join("Contents");
    write(&c.join("Info.plist"), info.as_bytes());
    write(&c.join("MacOS/Moss"), &program(&noise(7, 4096), &noise(8, 600)));
    write(&c.join("Resources/tsc/tsc"), &noise(9, 200_000));
    write(&c.join("Resources/notes.txt"), format!("Moss {version}\n").as_bytes());
    let mut seal = node(&[&Path::new(SCRIPTS).join("seal.mjs"), Path::new("--app"), &app, Path::new("--contents-only")]);
    seal.env("MOSS_PUBLISHER_KEY", &keys.file);
    run(seal);
    app
}

/// Pack an app with update.mjs: the zip and the signed feed in `out`. Gives the feed file.
fn pack(app: &Path, out: &Path, keys: &Keys) -> PathBuf {
    let mut c = node(&[
        &Path::new(SCRIPTS).join("update.mjs"),
        Path::new("--app"),
        app,
        Path::new("--out"),
        out,
        Path::new("--key-file"),
        &keys.file,
        Path::new("--notes"),
        Path::new("The notes of a test."),
    ]);
    c.env_remove("MOSS_PUBLISHER_KEY");
    run(c);
    out.join("moss-update.json")
}

fn version_of(app: &Path) -> String {
    let out = Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleShortVersionString", "raw", "-o", "-"])
        .arg(app.join("Contents/Info.plist"))
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout).trim().to_owned()
}

/// Keys, the Moss that is installed (1.0.0), and a packed 9.9.9.
struct World {
    dir: TempDir,
    keys: Keys,
    installed: PathBuf,
    feed: PathBuf,
}

impl World {
    fn new() -> World {
        let dir = TempDir::new().unwrap();
        let keys = Keys::new(dir.path(), "keys.pem");
        let installed = fake_app(dir.path(), "Applications", "1.0.0", &keys);
        let new_app = fake_app(dir.path(), "build", "9.9.9", &keys);
        let feed = pack(&new_app, &dir.path().join("release"), &keys);
        World { dir, keys, installed, feed }
    }

    fn update(&self) -> Update {
        read_feed(&fs::read(&self.feed).unwrap(), &self.keys.public()).unwrap()
    }

    fn zip(&self, u: &Update) -> PathBuf {
        self.feed.parent().unwrap().join(&u.file)
    }

    fn install(&self, u: &Update) -> Result<(), String> {
        let stage = make_stage(&self.installed)?;
        put_in_place(&self.zip(u), u, &self.installed, &stage, &self.keys.public())
    }
}

#[test]
fn a_signed_update_reads_and_is_newer() {
    let w = World::new();
    let u = w.update();
    assert_eq!(u.version, "9.9.9");
    assert_eq!(u.arch, std::env::consts::ARCH);
    assert_eq!(u.file, format!("Moss_9.9.9_{}.app.zip", std::env::consts::ARCH));
    assert_eq!(u.notes, "The notes of a test.");
    assert_eq!(u.bytes, fs::metadata(w.zip(&u)).unwrap().len());
    assert!(is_newer(&u, "1.1.0"));
    assert!(!is_newer(&u, "9.9.9"));
    assert!(!is_newer(&u, "10.0.0"));
}

#[test]
fn a_changed_update_or_other_keys_do_not_read() {
    let w = World::new();
    let text = fs::read_to_string(&w.feed).unwrap();
    // Another version in the signed text: the signatures no longer hold.
    let changed = text.replace(r#"\"version\":\"9.9.9\""#, r#"\"version\":\"9.9.10\""#);
    assert_ne!(changed, text);
    let err = read_feed(changed.as_bytes(), &w.keys.public()).unwrap_err();
    assert_eq!(err, "The update is not signed by the publisher of Moss: the Ed25519 signature of the update is wrong.");
    let other = Keys::new(w.dir.path(), "other.pem");
    assert!(read_feed(text.as_bytes(), &other.public()).unwrap_err().contains("not signed by the publisher"));
    assert_eq!(read_feed(b"{}", &w.keys.public()).unwrap_err(), "The update file does not read.");
}

#[test]
fn an_update_takes_the_place_of_the_app() {
    let w = World::new();
    let u = w.update();
    w.install(&u).unwrap();
    assert_eq!(version_of(&w.installed), "9.9.9");
    // The old app waits in the folder of the install, until the next start cleans it.
    let stages: Vec<PathBuf> = fs::read_dir(w.installed.parent().unwrap())
        .unwrap()
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.file_name().unwrap().to_string_lossy().starts_with(".moss-update-"))
        .collect();
    assert_eq!(stages.len(), 1);
    assert_eq!(version_of(&stages[0].join("old.app")), "1.0.0");
    clean_stages(&w.installed);
    assert!(!stages[0].exists());
    assert!(w.installed.exists());
}

#[test]
fn a_damaged_app_does_not_install() {
    let w = World::new();
    // The same kind of release, of an app that changed after its seal.
    let bad = fake_app(w.dir.path(), "bad", "9.9.9", &w.keys);
    fs::write(bad.join("Contents/Resources/notes.txt"), "changed\n").unwrap();
    let feed = pack(&bad, &w.dir.path().join("bad-release"), &w.keys);
    let u = read_feed(&fs::read(&feed).unwrap(), &w.keys.public()).unwrap();
    let stage = make_stage(&w.installed).unwrap();
    let err = put_in_place(&feed.parent().unwrap().join(&u.file), &u, &w.installed, &stage, &w.keys.public()).unwrap_err();
    assert!(err.starts_with("The new Moss is not whole: a file changed: Resources/notes.txt"), "{err}");
    assert_eq!(version_of(&w.installed), "1.0.0");
}

#[test]
fn an_app_sealed_with_other_keys_does_not_install() {
    let w = World::new();
    let other = Keys::new(w.dir.path(), "other.pem");
    let theirs = fake_app(w.dir.path(), "theirs", "9.9.9", &other);
    // The feed is signed with the right keys, but the app in it is sealed with others.
    let feed = pack(&theirs, &w.dir.path().join("their-release"), &w.keys);
    let u = read_feed(&fs::read(&feed).unwrap(), &w.keys.public()).unwrap();
    let stage = make_stage(&w.installed).unwrap();
    let err = put_in_place(&feed.parent().unwrap().join(&u.file), &u, &w.installed, &stage, &w.keys.public()).unwrap_err();
    assert!(err.contains("the Ed25519 signature of the list of files is wrong"), "{err}");
    assert_eq!(version_of(&w.installed), "1.0.0");
}

#[test]
fn a_zip_or_a_version_that_is_not_the_named_one_does_not_install() {
    let w = World::new();
    let mut u = w.update();
    u.sha256 = "0".repeat(64);
    assert_eq!(w.install(&u).unwrap_err(), "The download is not the file that the update names. Nothing changed.");
    let mut u = w.update();
    u.version = "9.9.8".into();
    assert_eq!(
        w.install(&u).unwrap_err(),
        "The version of the download is not the one of the update. Nothing changed."
    );
    assert_eq!(version_of(&w.installed), "1.0.0");
}

#[test]
fn a_folder_that_moss_cannot_write_says_so() {
    let dir = TempDir::new().unwrap();
    let locked = dir.path().join("locked");
    fs::create_dir(&locked).unwrap();
    let app = locked.join("Moss.app");
    fs::create_dir(&app).unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o555)).unwrap();
    let err = make_stage(&app).unwrap_err();
    fs::set_permissions(&locked, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(err.starts_with("Moss cannot write in"), "{err}");
}

#[test]
fn a_feed_with_one_wrong_signature_does_not_read() {
    let w = World::new();
    let text = fs::read_to_string(&w.feed).unwrap();
    let mut feed: serde_json::Value = serde_json::from_str(&text).unwrap();
    // The Ed25519 signature holds; only the ML-DSA-65 one is changed. Both must hold.
    let sig = feed["mldsa65"].as_str().unwrap().to_owned();
    let first = if sig.starts_with('0') { '1' } else { '0' };
    let flipped = format!("{first}{}", &sig[1..]);
    feed["mldsa65"] = serde_json::Value::String(flipped);
    let err = read_feed(feed.to_string().as_bytes(), &w.keys.public()).unwrap_err();
    assert_eq!(err, "The update is not signed by the publisher of Moss: the ML-DSA-65 signature of the update is wrong.");
    // And with no ML-DSA-65 signature at all.
    feed.as_object_mut().unwrap().remove("mldsa65");
    assert!(read_feed(feed.to_string().as_bytes(), &w.keys.public()).is_err());
}

#[test]
fn another_app_with_a_good_seal_does_not_install() {
    let w = World::new();
    // Sealed and signed with the publisher keys, of the named version, but another app.
    let other = fake_app_with(w.dir.path(), "other", &plist_of("dev.example.other", "9.9.9"), "9.9.9", &w.keys);
    let feed = pack(&other, &w.dir.path().join("other-release"), &w.keys);
    let u = read_feed(&fs::read(&feed).unwrap(), &w.keys.public()).unwrap();
    let stage = make_stage(&w.installed).unwrap();
    let err = put_in_place(&feed.parent().unwrap().join(&u.file), &u, &w.installed, &stage, &w.keys.public()).unwrap_err();
    assert_eq!(err, "The download is another app. Nothing changed.");
    assert_eq!(version_of(&w.installed), "1.0.0");
}
