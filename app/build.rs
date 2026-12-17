use std::path::PathBuf;
use std::process::Command;

fn main() {
    // `enigma_call` is the one command of the app. With it in the manifest, a capability must
    // grant it ("allow-enigma-call"): a window without that grant cannot call it.
    let manifest = tauri_build::AppManifest::new().commands(&["enigma_call"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("tauri-build failed: check tauri.conf.json and capabilities/");
    seal_keys();
    // The address of the updates (`src/update.rs`), given when a release is built. None: no look.
    println!("cargo:rerun-if-env-changed=MOSS_UPDATE_FEED");
}

/// The public keys of the tamper lock (`src/seal/`), as Rust source in `$OUT_DIR/seal_keys.rs`.
///
/// - A release build with `MOSS_SEAL=1` (`pnpm app:release` sets it) embeds the PUBLIC keys of the
///   publisher of Moss, from ~/.config/moss/publisher.key (or the file of `MOSS_PUBLISHER_KEY`).
///   `scripts/publisher.mjs` reads the file and writes only the public halves. No private key
///   comes into the build, the binary or the output. A failure stops the build: a release must
///   never end up with no lock because a key file was missing.
/// - Any other build embeds no keys. It has no lock and skips the check at start, as a debug
///   build does.
fn seal_keys() {
    println!("cargo:rerun-if-env-changed=MOSS_SEAL");
    println!("cargo:rerun-if-env-changed=MOSS_PUBLISHER_KEY");
    println!("cargo:rerun-if-env-changed=NODE");
    println!("cargo:rerun-if-changed=scripts/publisher.mjs");
    let out = PathBuf::from(std::env::var_os("OUT_DIR").expect("cargo sets OUT_DIR")).join("seal_keys.rs");
    if std::env::var("MOSS_SEAL").as_deref() != Ok("1") {
        std::fs::write(
            &out,
            "pub const ED25519_PUBLIC: &[u8] = &[];\npub const MLDSA65_PUBLIC: &[u8] = &[];\n",
        )
        .expect("could not write seal_keys.rs");
        return;
    }
    let key_file = std::env::var_os("MOSS_PUBLISHER_KEY")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("HOME").map(|h| PathBuf::from(h).join(".config/moss/publisher.key")))
        .expect("MOSS_SEAL=1 needs HOME or MOSS_PUBLISHER_KEY");
    println!("cargo:rerun-if-changed={}", key_file.display());
    let node = std::env::var_os("NODE").unwrap_or_else(|| "node".into());
    let script = PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").expect("cargo sets CARGO_MANIFEST_DIR"))
        .join("scripts/publisher.mjs");
    let result = Command::new(&node)
        .arg(&script)
        .arg("--rust-keys")
        .arg(&out)
        .env("MOSS_PUBLISHER_KEY", &key_file)
        .output();
    match result {
        Ok(o) if o.status.success() => {}
        Ok(o) => panic!(
            "MOSS_SEAL=1: the public keys of the publisher could not be read: {}",
            String::from_utf8_lossy(&o.stderr).trim()
        ),
        Err(e) => panic!("MOSS_SEAL=1: node could not run ({e}). Node.js 24.7 or newer must be on the PATH."),
    }
}
