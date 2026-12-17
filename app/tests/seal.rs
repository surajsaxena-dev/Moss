//! The tamper lock: the check in Rust (`moss_app::seal::verify`) on bundles that the script of the
//! build (`scripts/seal.mjs`, with Node and its OpenSSL 3.5) sealed. So each test also proves that
//! the Ed25519 and ML-DSA-65 signatures of Node, and the list of Node, read right in Rust.
//!
//! The keys here are throwaway keys that the tests make. The publisher key never comes into a test.

use moss_app::seal::{Damage, PublicKeys, Report, verify};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use tempfile::TempDir;

const SCRIPTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/scripts");
const HELPERS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/helpers");
const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

fn node(args: &[&Path]) -> Command {
    let mut c = Command::new("node");
    c.args(args);
    c
}

fn run(mut c: Command) -> String {
    let out = c.output().expect("node must be on the PATH for these tests (Node.js 24.7 or newer)");
    assert!(
        out.status.success(),
        "node failed: {}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// A key file of throwaway keys, and their public keys.
struct Keys {
    file: PathBuf,
    ed25519: Vec<u8>,
    mldsa65: Vec<u8>,
}

impl Keys {
    /// New throwaway keys in a key file of the folder.
    fn new(dir: &Path, name: &str) -> Keys {
        let file = dir.join(name);
        run(node(&[&Path::new(HELPERS).join("make-keys.mjs"), &file]));
        Keys::of(dir, name, file)
    }

    /// The public keys of a key file, the way build.rs gets them: as Rust source from publisher.mjs.
    fn of(dir: &Path, name: &str, file: PathBuf) -> Keys {
        let src = dir.join(format!("{name}.rs"));
        let mut c = node(&[&Path::new(SCRIPTS).join("publisher.mjs"), Path::new("--rust-keys"), &src]);
        c.env("MOSS_PUBLISHER_KEY", &file);
        run(c);
        let text = fs::read_to_string(&src).unwrap();
        let bytes = |prefix: &str| -> Vec<u8> {
            let line = text.lines().find(|l| l.starts_with(prefix)).expect("a line with the key");
            line.split("0x").skip(1).map(|h| u8::from_str_radix(&h[..2], 16).unwrap()).collect()
        };
        Keys { file, ed25519: bytes("pub const ED25519_PUBLIC"), mldsa65: bytes("pub const MLDSA65_PUBLIC") }
    }

    fn public(&self) -> PublicKeys<'_> {
        PublicKeys { ed25519: &self.ed25519, mldsa65: &self.mldsa65 }
    }
}

fn noise(seed: u64, len: usize) -> Vec<u8> {
    let mut x = seed | 1;
    (0..len)
        .map(|_| {
            x ^= x << 13;
            x ^= x >> 7;
            x ^= x << 17;
            (x >> 24) as u8
        })
        .collect()
}

/// A small 64-bit Mach-O with a code signature at its end (like the main program of the app).
fn program(code: &[u8], signature: &[u8]) -> Vec<u8> {
    let dataoff = 32 + 88 + code.len();
    let mut out = Vec::new();
    for v in [0xfeed_facfu32, 0x0100_000c, 0, 2, 2, 88, 0, 0] {
        out.extend(v.to_le_bytes());
    }
    out.extend(0x19u32.to_le_bytes());
    out.extend(72u32.to_le_bytes());
    let mut name = [0u8; 16];
    name[..10].copy_from_slice(b"__LINKEDIT");
    out.extend(name);
    out.extend(0x1000u64.to_le_bytes());
    out.extend((signature.len() as u64 + 0x4000).to_le_bytes());
    out.extend((dataoff as u64).to_le_bytes());
    out.extend((signature.len() as u64).to_le_bytes());
    out.extend([0u8; 16]);
    out.extend(0x1du32.to_le_bytes());
    out.extend(16u32.to_le_bytes());
    out.extend((dataoff as u32).to_le_bytes());
    out.extend((signature.len() as u32).to_le_bytes());
    out.extend(code);
    out.extend(signature);
    out
}

const PLIST: &str = r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>CFBundleShortVersionString</key><string>9.9.9</string></dict></plist>
"#;

/// A sealed bundle in a folder of its own: 8 files and 3 links in the list.
struct Bundle {
    dir: TempDir,
    keys: Keys,
}

fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}

impl Bundle {
    fn new() -> Bundle {
        let dir = TempDir::new().unwrap();
        let keys = Keys::new(dir.path(), "keys-a.pem");
        let c = dir.path().join("Moss.app/Contents");
        write(&c.join("Info.plist"), PLIST.as_bytes());
        write(&c.join("MacOS/Moss"), &program(&noise(1, 4096), &noise(2, 600)));
        write(&c.join("Resources/icon.icns"), &noise(3, 900));
        // More than one part of 1 MiB, so the check reads in parts.
        write(&c.join("Resources/tsc/tsc"), &noise(4, 3 * 1024 * 1024 + 123));
        write(&c.join("Resources/tsc/lib.d.ts"), b"/// <reference lib=\"es5\" />\n");
        write(&c.join("Resources/tsc/LICENSE"), b"license\n");
        write(&c.join("Frameworks/X.framework/Versions/A/X"), &noise(5, 2000));
        write(&c.join("Frameworks/X.framework/Versions/A/Resources/Info.plist"), b"<plist/>");
        write(&c.join("_CodeSignature/CodeResources"), b"first signature");
        write(&c.join(".DS_Store"), b"finder");
        write(&c.join("Resources/.DS_Store"), b"finder");
        std::os::unix::fs::symlink("A", c.join("Frameworks/X.framework/Versions/Current")).unwrap();
        std::os::unix::fs::symlink("Versions/Current/X", c.join("Frameworks/X.framework/X")).unwrap();
        std::os::unix::fs::symlink("../tsc/LICENSE", c.join("Resources/LICENSE")).unwrap();
        let bundle = Bundle { dir, keys };
        bundle.seal(&bundle.keys.file);
        bundle
    }

    fn contents(&self) -> PathBuf {
        self.dir.path().join("Moss.app/Contents")
    }

    fn seal(&self, key_file: &Path) {
        let mut c = node(&[
            &Path::new(SCRIPTS).join("seal.mjs"),
            Path::new("--app"),
            &self.dir.path().join("Moss.app"),
            Path::new("--contents-only"),
        ]);
        c.env("MOSS_PUBLISHER_KEY", key_file);
        run(c);
    }

    /// Sign the list as it is now, with the Ed25519 key of one file and the ML-DSA-65 key of another.
    fn sign_with(&self, ed: &Path, pq: &Path) {
        run(node(&[&Path::new(HELPERS).join("sign-manifest.mjs"), &self.contents(), ed, pq]));
    }

    fn check(&self) -> Result<Report, Damage> {
        verify(&self.contents(), &self.keys.public())
    }

    fn manifest_file(&self) -> PathBuf {
        self.contents().join("Resources/integrity/manifest.json")
    }

    fn signatures_file(&self) -> PathBuf {
        self.contents().join("Resources/integrity/manifest.sig")
    }

    /// Change the list (as JSON), and sign it again with the right keys: a list that is wrong, signed.
    fn edit_list(&self, edit: impl FnOnce(&mut serde_json::Value)) {
        let mut list: serde_json::Value = serde_json::from_slice(&fs::read(self.manifest_file()).unwrap()).unwrap();
        edit(&mut list);
        fs::write(self.manifest_file(), format!("{list}\n")).unwrap();
        self.sign_with(&self.keys.file, &self.keys.file);
    }
}

fn damage(r: Result<Report, Damage>) -> String {
    r.expect_err("the check must fail").0
}

#[test]
fn a_sealed_bundle_passes() {
    let b = Bundle::new();
    let report = b.check().unwrap();
    // 8 files in the list, and 3 links.
    // The .DS_Store files, _CodeSignature and the seal itself are not in it.
    assert_eq!(report.files, 8);
    assert_eq!(report.links, 3);
    assert!(report.bytes > 3 * 1024 * 1024);
}

#[test]
fn the_list_has_the_files_and_not_the_left_out_ones() {
    let b = Bundle::new();
    let list: serde_json::Value = serde_json::from_slice(&fs::read(b.manifest_file()).unwrap()).unwrap();
    let paths: Vec<&str> = list["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap()).collect();
    assert_eq!(list["spec"], "moss.seal/1");
    assert!(paths.contains(&"Resources/tsc/tsc") && paths.contains(&"MacOS/Moss"));
    assert!(!paths.iter().any(|p| p.contains(".DS_Store") || p.contains("_CodeSignature") || p.contains("integrity")));
}

#[test]
fn one_changed_byte_in_tsc_fails() {
    let b = Bundle::new();
    let tsc = b.contents().join("Resources/tsc/tsc");
    let mut bytes = fs::read(&tsc).unwrap();
    // Near the end: in the last part of the read.
    let at = bytes.len() - 7;
    bytes[at] ^= 1;
    fs::write(&tsc, bytes).unwrap();
    assert_eq!(damage(b.check()), "a file changed: Resources/tsc/tsc");
}

#[test]
fn a_file_that_grew_or_shrank_fails() {
    let b = Bundle::new();
    let tsc = b.contents().join("Resources/tsc/tsc");
    let mut bytes = fs::read(&tsc).unwrap();
    bytes.push(0);
    fs::write(&tsc, &bytes).unwrap();
    assert_eq!(damage(b.check()), "a file changed: Resources/tsc/tsc");
    bytes.truncate(bytes.len() - 2);
    fs::write(&tsc, &bytes).unwrap();
    assert_eq!(damage(b.check()), "a file changed: Resources/tsc/tsc");
}

#[test]
fn a_changed_byte_in_the_code_of_the_main_program_fails() {
    let b = Bundle::new();
    let exe = b.contents().join("MacOS/Moss");
    let mut bytes = fs::read(&exe).unwrap();
    bytes[32 + 88 + 100] ^= 0x40;
    fs::write(&exe, bytes).unwrap();
    assert_eq!(damage(b.check()), "a file changed: MacOS/Moss");
}

#[test]
fn a_changed_header_of_the_main_program_fails() {
    // Not one of the three sizes that a signature changes: the flags of the header.
    let b = Bundle::new();
    let exe = b.contents().join("MacOS/Moss");
    let mut bytes = fs::read(&exe).unwrap();
    bytes[24] ^= 1;
    fs::write(&exe, bytes).unwrap();
    assert_eq!(damage(b.check()), "a file changed: MacOS/Moss");
}

#[test]
fn a_new_signature_of_the_main_program_passes() {
    // What codesign does after the list: a new signature at the end, of another size, with the
    // sizes in the commands set to match. The code part stays the same, so the list still holds.
    let b = Bundle::new();
    let exe = b.contents().join("MacOS/Moss");
    fs::write(&exe, program(&noise(1, 4096), &noise(77, 9000))).unwrap();
    assert!(b.check().is_ok());
}

#[test]
fn a_real_program_signed_again_after_the_list_passes() {
    // The real case: a Mach-O of this machine (the test program), listed by Node, then signed
    // again with codesign. Node and Rust read the same code part.
    let b = Bundle::new();
    let exe = b.contents().join("MacOS/Moss");
    fs::copy(std::env::current_exe().unwrap(), &exe).unwrap();
    b.seal(&b.keys.file);
    assert!(b.check().is_ok());
    // Signed outside the bundle (codesign would sign the whole bundle, and ours is not a real one).
    let alone = b.dir.path().join("Moss-alone");
    fs::copy(&exe, &alone).unwrap();
    let status = Command::new("/usr/bin/codesign")
        .args(["--force", "--sign", "-", "--options", "runtime", "--timestamp=none"])
        .arg(&alone)
        .output()
        .unwrap();
    assert!(status.status.success(), "{}", String::from_utf8_lossy(&status.stderr));
    assert_ne!(fs::read(&alone).unwrap(), fs::read(&exe).unwrap(), "the signature must change the file");
    fs::copy(&alone, &exe).unwrap();
    assert!(b.check().is_ok(), "a new signature must not change the code part");
    // One byte in the code still fails.
    let mut bytes = fs::read(&exe).unwrap();
    bytes[4096] ^= 1;
    fs::write(&exe, bytes).unwrap();
    assert_eq!(damage(b.check()), "a file changed: MacOS/Moss");
}

#[test]
fn an_added_file_fails() {
    let b = Bundle::new();
    write(&b.contents().join("Resources/tsc/extra.js"), b"evil");
    assert_eq!(damage(b.check()), "a file is new: Resources/tsc/extra.js");
    let b = Bundle::new();
    write(&b.contents().join("Frameworks/new/dir/x.dylib"), b"evil");
    assert_eq!(damage(b.check()), "a file is new: Frameworks/new/dir/x.dylib");
}

#[test]
fn a_file_in_the_folder_of_the_seal_fails() {
    // Only the list and its signatures are left out of the folder of the seal.
    let b = Bundle::new();
    write(&b.contents().join("Resources/integrity/other"), b"evil");
    assert_eq!(damage(b.check()), "a file is new: Resources/integrity/other");
}

#[test]
fn a_removed_file_fails() {
    let b = Bundle::new();
    fs::remove_file(b.contents().join("Resources/tsc/tsc")).unwrap();
    assert_eq!(damage(b.check()), "a file is not there: Resources/tsc/tsc");
}

#[test]
fn a_removed_link_fails() {
    let b = Bundle::new();
    fs::remove_file(b.contents().join("Frameworks/X.framework/Versions/Current")).unwrap();
    assert_eq!(damage(b.check()), "a file is not there: Frameworks/X.framework/Versions/Current");
}

#[test]
fn a_new_or_changed_link_fails() {
    let b = Bundle::new();
    std::os::unix::fs::symlink("/bin/sh", b.contents().join("Resources/sh")).unwrap();
    assert_eq!(damage(b.check()), "a link is new or changed: Resources/sh");
    let b = Bundle::new();
    let link = b.contents().join("Frameworks/X.framework/Versions/Current");
    fs::remove_file(&link).unwrap();
    std::os::unix::fs::symlink("B", &link).unwrap();
    assert_eq!(damage(b.check()), "a link is new or changed: Frameworks/X.framework/Versions/Current");
}

#[test]
fn a_file_swapped_for_a_link_fails() {
    // tsc becomes a link to a program of the attacker: the link is not in the list.
    let b = Bundle::new();
    let tsc = b.contents().join("Resources/tsc/tsc");
    fs::remove_file(&tsc).unwrap();
    std::os::unix::fs::symlink("/tmp/evil", &tsc).unwrap();
    assert_eq!(damage(b.check()), "a link is new or changed: Resources/tsc/tsc");
}

#[test]
fn a_link_swapped_for_a_file_fails() {
    let b = Bundle::new();
    let link = b.contents().join("Resources/LICENSE");
    fs::remove_file(&link).unwrap();
    fs::write(&link, b"license\n").unwrap();
    assert_eq!(damage(b.check()), "a file is new: Resources/LICENSE");
}

#[test]
fn a_changed_signature_fails() {
    // One digit of the Ed25519 signature, or of the ML-DSA-65 signature.
    for which in ["ed25519", "mldsa65"] {
        let b = Bundle::new();
        let mut sigs: serde_json::Value = serde_json::from_slice(&fs::read(b.signatures_file()).unwrap()).unwrap();
        let text = sigs[which].as_str().unwrap().to_string();
        let first = if text.starts_with('0') { '1' } else { '0' };
        let flipped = format!("{first}{}", &text[1..]);
        sigs[which] = flipped.into();
        fs::write(b.signatures_file(), sigs.to_string()).unwrap();
        let want = if which == "ed25519" { "Ed25519" } else { "ML-DSA-65" };
        assert_eq!(damage(b.check()), format!("the {want} signature of the list of files is wrong"));
    }
}

#[test]
fn a_signature_that_is_cut_empty_or_not_there_fails() {
    for body in ["", "{}", "not json", "{\"ed25519\":\"\",\"mldsa65\":\"\"}", "{\"ed25519\":\"zz\",\"mldsa65\":\"00\"}"] {
        let b = Bundle::new();
        fs::write(b.signatures_file(), body).unwrap();
        assert!(b.check().is_err(), "{body}");
    }
    let b = Bundle::new();
    fs::remove_file(b.signatures_file()).unwrap();
    assert!(b.check().is_err());
    let b = Bundle::new();
    fs::remove_file(b.manifest_file()).unwrap();
    assert!(b.check().is_err());
}

#[test]
fn a_list_changed_after_it_was_signed_fails() {
    // The attacker changes a file and writes the new hash into the list. The signature is of the old list.
    let b = Bundle::new();
    let tsc = b.contents().join("Resources/tsc/tsc");
    fs::write(&tsc, b"evil").unwrap();
    let mut list: serde_json::Value = serde_json::from_slice(&fs::read(b.manifest_file()).unwrap()).unwrap();
    for f in list["files"].as_array_mut().unwrap() {
        if f["path"] == "Resources/tsc/tsc" {
            f["size"] = 4.into();
            f["sha256"] = "c3d5fa4c4ff41e1de8de0bbd1d0c3c5f1d5a3f50ee1a0e1f3b9b8d2c1d7e8a0b".into();
        }
    }
    fs::write(b.manifest_file(), format!("{list}\n")).unwrap();
    assert_eq!(damage(b.check()), "the Ed25519 signature of the list of files is wrong");
}

#[test]
fn a_list_signed_by_another_key_fails() {
    let b = Bundle::new();
    let other = Keys::new(b.dir.path(), "keys-b.pem");
    // The whole bundle sealed again with the other keys: it holds, but not for the keys inside the app.
    b.seal(&other.file);
    assert_eq!(damage(b.check()), "the Ed25519 signature of the list of files is wrong");
    // And it passes with the keys that sealed it: the seal itself is good.
    assert!(verify(&b.contents(), &other.public()).is_ok());
}

#[test]
fn both_signatures_must_be_from_the_publisher() {
    let b = Bundle::new();
    let other = Keys::new(b.dir.path(), "keys-b.pem");
    // Ed25519 of the publisher, ML-DSA-65 of another key.
    b.sign_with(&b.keys.file, &other.file);
    assert_eq!(damage(b.check()), "the ML-DSA-65 signature of the list of files is wrong");
    // Ed25519 of another key, ML-DSA-65 of the publisher.
    b.sign_with(&other.file, &b.keys.file);
    assert_eq!(damage(b.check()), "the Ed25519 signature of the list of files is wrong");
    // Both of the publisher: good again.
    b.sign_with(&b.keys.file, &b.keys.file);
    assert!(b.check().is_ok());
}

#[test]
fn keys_of_a_wrong_size_fail_and_never_panic() {
    let b = Bundle::new();
    let short = PublicKeys { ed25519: &b.keys.ed25519[..31], mldsa65: &b.keys.mldsa65 };
    assert!(verify(&b.contents(), &short).is_err());
    let short = PublicKeys { ed25519: &b.keys.ed25519, mldsa65: &b.keys.mldsa65[..1951] };
    assert!(verify(&b.contents(), &short).is_err());
    let none = PublicKeys { ed25519: &[], mldsa65: &[] };
    assert!(verify(&b.contents(), &none).is_err());
    // The ML-DSA-65 key in the place of the Ed25519 key, and the other way.
    let swapped = PublicKeys { ed25519: &b.keys.mldsa65, mldsa65: &b.keys.ed25519 };
    assert!(verify(&b.contents(), &swapped).is_err());
}

#[test]
fn a_signed_list_that_is_not_ours_fails() {
    // A list with a good signature but another spec, or a path twice, or a bad shape.
    let b = Bundle::new();
    b.edit_list(|l| l["spec"] = "moss.integrity/2".into());
    assert_eq!(damage(b.check()), "the list of files is of another kind");

    let b = Bundle::new();
    b.edit_list(|l| {
        let first = l["files"][0].clone();
        l["files"].as_array_mut().unwrap().push(first);
    });
    assert!(damage(b.check()).starts_with("the list of files has a path twice"));

    let b = Bundle::new();
    b.edit_list(|l| *l = serde_json::json!({ "spec": "moss.seal/1" }));
    assert_eq!(damage(b.check()), "the list of files does not read");

    // A path in the list that is not a real place: the file is not there.
    let b = Bundle::new();
    b.edit_list(|l| {
        let mut f = l["files"][0].clone();
        f["path"] = "../outside".into();
        l["files"].as_array_mut().unwrap().push(f);
    });
    assert_eq!(damage(b.check()), "a file is not there: ../outside");

    // The hash in capital letters is not the hash that the check makes.
    let b = Bundle::new();
    b.edit_list(|l| {
        let h = l["files"][0]["sha256"].as_str().unwrap().to_uppercase();
        l["files"][0]["sha256"] = h.into();
    });
    assert!(b.check().is_err());
}

#[test]
fn a_ds_store_file_is_left_out_anywhere() {
    let b = Bundle::new();
    // Changed, new, in new folders: no matter.
    write(&b.contents().join(".DS_Store"), b"the Finder wrote this again");
    write(&b.contents().join("Resources/tsc/.DS_Store"), b"new");
    write(&b.contents().join("Frameworks/X.framework/Versions/A/Resources/.DS_Store"), b"new");
    fs::remove_file(b.contents().join("Resources/.DS_Store")).unwrap();
    assert!(b.check().is_ok());
}

#[test]
fn a_ds_store_folder_or_link_is_not_left_out() {
    let b = Bundle::new();
    write(&b.contents().join("Resources/tsc/.DS_Store/payload"), b"evil");
    assert_eq!(damage(b.check()), "a file is new: Resources/tsc/.DS_Store/payload");
    let b = Bundle::new();
    std::os::unix::fs::symlink("/tmp/evil", b.contents().join("Frameworks/.DS_Store")).unwrap();
    assert_eq!(damage(b.check()), "a link is new or changed: Frameworks/.DS_Store");
}

#[test]
fn the_code_signature_folder_is_left_out_but_only_as_a_folder() {
    let b = Bundle::new();
    fs::write(b.contents().join("_CodeSignature/CodeResources"), b"a new signature").unwrap();
    write(&b.contents().join("_CodeSignature/more"), b"x");
    assert!(b.check().is_ok());
    // A link in its place is not the folder of codesign.
    let b = Bundle::new();
    fs::remove_dir_all(b.contents().join("_CodeSignature")).unwrap();
    std::os::unix::fs::symlink("/tmp", b.contents().join("_CodeSignature")).unwrap();
    assert_eq!(damage(b.check()), "a link is new or changed: _CodeSignature");
    // And a _CodeSignature in a folder below is just a folder: its files count.
    let b = Bundle::new();
    write(&b.contents().join("Resources/_CodeSignature/x"), b"evil");
    assert_eq!(damage(b.check()), "a file is new: Resources/_CodeSignature/x");
}

#[test]
fn a_folder_that_is_not_there_fails() {
    let b = Bundle::new();
    assert!(verify(&b.dir.path().join("nothing"), &b.keys.public()).is_err());
    assert!(verify(&b.contents().join("Info.plist"), &b.keys.public()).is_err());
}

#[test]
fn a_bundle_with_no_seal_fails() {
    let b = Bundle::new();
    fs::remove_dir_all(b.contents().join("Resources/integrity")).unwrap();
    assert!(b.check().is_err());
}

#[test]
fn a_seal_that_is_a_link_is_not_followed() {
    // The attacker puts an old, good list and its signatures elsewhere, and links to them.
    let b = Bundle::new();
    let copy = b.dir.path().join("old-list.json");
    fs::copy(b.manifest_file(), &copy).unwrap();
    fs::remove_file(b.manifest_file()).unwrap();
    std::os::unix::fs::symlink(&copy, b.manifest_file()).unwrap();
    assert!(b.check().is_err());
}

// Known answers: signatures that Node made (crypto.sign, OpenSSL 3.5) with throwaway keys, in
// tests/fixtures/ (made by tests/helpers/make-fixture.mjs). The libraries of the lock must accept them.

fn fixture(name: &str) -> Vec<u8> {
    fs::read(Path::new(FIXTURES).join(name)).unwrap()
}

#[test]
fn ml_dsa_65_signature_made_by_node_verifies_with_aws_lc() {
    let (key, sig, msg) = (fixture("mldsa65.pub"), fixture("mldsa65.sig"), fixture("message.txt"));
    assert_eq!((key.len(), sig.len()), (1952, 3309));
    let verifier = aws_lc_rs::signature::UnparsedPublicKey::new(&aws_lc_rs::signature::ML_DSA_65, &key);
    assert!(verifier.verify(&msg, &sig).is_ok());
    // Another message, a changed signature or another key: no.
    let mut other = msg.clone();
    other[0] ^= 1;
    assert!(verifier.verify(&other, &sig).is_err());
    let mut bad = sig.clone();
    bad[1000] ^= 1;
    assert!(verifier.verify(&msg, &bad).is_err());
    let mut other_key = key.clone();
    other_key[500] ^= 1;
    let verifier = aws_lc_rs::signature::UnparsedPublicKey::new(&aws_lc_rs::signature::ML_DSA_65, &other_key);
    assert!(verifier.verify(&msg, &sig).is_err());
}

#[test]
fn ed25519_signature_made_by_node_verifies_with_ring() {
    let (key, sig, msg) = (fixture("ed25519.pub"), fixture("ed25519.sig"), fixture("message.txt"));
    let verifier = ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &key);
    assert!(verifier.verify(&msg, &sig).is_ok());
    let mut other = msg;
    other[0] ^= 1;
    assert!(verifier.verify(&other, &sig).is_err());
}

#[test]
fn a_fresh_signature_of_node_verifies_in_rust() {
    // Not a stored file: new keys and a new signature of Node in this run.
    let dir = TempDir::new().unwrap();
    let keys = Keys::new(dir.path(), "k.pem");
    let msg_file = dir.path().join("msg");
    fs::write(&msg_file, b"a message that Node signs now").unwrap();
    let sign = format!(
        "import {{ sign }} from 'node:crypto'; import {{ readFileSync, writeFileSync }} from 'node:fs'; \
         import {{ readPublisherKeys }} from '{SCRIPTS}/publisher.mjs'; \
         const k = readPublisherKeys(process.argv[1]); const m = readFileSync(process.argv[2]); \
         writeFileSync(process.argv[2] + '.ed', sign(null, m, k.ed25519)); \
         writeFileSync(process.argv[2] + '.pq', sign(null, m, k.mldsa65));"
    );
    let mut c = Command::new("node");
    c.args(["--input-type=module", "-e", &sign]).arg(&keys.file).arg(&msg_file);
    run(c);
    let msg = fs::read(&msg_file).unwrap();
    let ed = fs::read(dir.path().join("msg.ed")).unwrap();
    let pq = fs::read(dir.path().join("msg.pq")).unwrap();
    assert!(
        ring::signature::UnparsedPublicKey::new(&ring::signature::ED25519, &keys.ed25519).verify(&msg, &ed).is_ok()
    );
    assert!(
        aws_lc_rs::signature::UnparsedPublicKey::new(&aws_lc_rs::signature::ML_DSA_65, &keys.mldsa65)
            .verify(&msg, &pq)
            .is_ok()
    );
}

/// The time of the check on a real, sealed app (about 60 MB):
///   MOSS_APP=<Moss.app> cargo test -p moss-app --release --test seal -- --ignored --nocapture time_of
/// It takes the public keys from the key file of MOSS_PUBLISHER_KEY (or ~/.config/moss/publisher.key).
#[test]
#[ignore = "needs a sealed app: set MOSS_APP"]
fn time_of_the_check_on_a_real_app() {
    let app = PathBuf::from(std::env::var_os("MOSS_APP").expect("set MOSS_APP to a sealed Moss.app"));
    let key_file = std::env::var_os("MOSS_PUBLISHER_KEY")
        .map_or_else(|| PathBuf::from(std::env::var_os("HOME").unwrap()).join(".config/moss/publisher.key"), PathBuf::from);
    let dir = TempDir::new().unwrap();
    let keys = Keys::of(dir.path(), "public", key_file);
    let mut times = Vec::new();
    let mut report = None;
    for _ in 0..8 {
        let started = std::time::Instant::now();
        report = Some(verify(&app.join("Contents"), &keys.public()).expect("the real app is whole"));
        times.push(started.elapsed().as_secs_f64() * 1000.0);
    }
    println!("check of the real app: {:?}", report.unwrap());
    println!("times in ms (first, then the others): {times:.1?}");
}
