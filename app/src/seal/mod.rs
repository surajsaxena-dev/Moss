//! The tamper lock of Moss.app.
//!
//! At build time `scripts/seal.mjs` lists each file and each link in `Contents` with its SHA-256,
//! signs the list with the two publisher keys of Moss (Ed25519 and ML-DSA-65, FIPS 204) and puts
//! the list and the signatures into `Contents/Resources/integrity/`. This module is the check. It
//! runs at the start of the app, before the engine and before any window (`run` in `lib.rs`):
//!
//! 1. Both signatures must hold, with the public keys that `build.rs` put into this binary.
//! 2. The files must be exactly the files of the list: none missing, none new, none changed.
//!
//! A change stops the app with a dialog, and there is no way around it. A debug build, and a
//! build made without `MOSS_SEAL=1` (no public keys inside), skip the check: they have no seal.
//!
//! The rules (what the list leaves out, the code part of the main program) are the same as in
//! `scripts/manifest.mjs`. `tests/seal.rs` runs this check on bundles that the script sealed.

mod macho;
mod verify;

pub use verify::{Damage, PublicKeys, Report, SPEC, verify};
pub(crate) use verify::verify_signatures;

mod keys {
    // ED25519_PUBLIC and MLDSA65_PUBLIC: empty without a seal. Made by build.rs.
    include!(concat!(env!("OUT_DIR"), "/seal_keys.rs"));
}

/// True when this build has a lock: a release build with the public keys inside.
pub const SEALED: bool = !cfg!(debug_assertions) && !keys::ED25519_PUBLIC.is_empty();

/// The public keys of the publisher inside this build (empty without a seal). The self-update
/// checks each update with them too.
pub(crate) fn keys() -> PublicKeys<'static> {
    PublicKeys { ed25519: keys::ED25519_PUBLIC, mldsa65: keys::MLDSA65_PUBLIC }
}

/// The text of the dialog, for what changed.
pub fn damaged_message(what: &str) -> String {
    format!(
        "Moss is damaged and cannot start. A part of the app changed after its build: {what}. Install Moss again from its disk image."
    )
}

/// The `Contents` folder of the running app: the program is `<app>/Contents/MacOS/<name>`.
pub(crate) fn contents_of(exe: &std::path::Path) -> Option<&std::path::Path> {
    let macos = exe.parent()?;
    let contents = macos.parent()?;
    (macos.file_name()? == "MacOS" && contents.file_name()? == "Contents").then_some(contents)
}

/// Check the running app. `Ok` when it is sealed and whole, or when this build has no lock.
/// `Err` has what changed, for the dialog. The result goes to the log (never a key, never a
/// file's content).
pub fn check_at_start() -> Result<(), String> {
    if !SEALED {
        let why = if cfg!(debug_assertions) { "a debug build" } else { "a build with no seal" };
        tracing::info!("the seal is not checked: {why}");
        return Ok(());
    }
    let started = std::time::Instant::now();
    let keys = keys();
    let result = match std::env::current_exe() {
        Ok(exe) => match contents_of(&exe) {
            Some(contents) => verify(contents, &keys),
            None => Err(Damage("the program is not inside an app".into())),
        },
        Err(_) => Err(Damage("the place of the program is not known".into())),
    };
    let ms = started.elapsed().as_millis();
    match result {
        Ok(report) => {
            tracing::info!(
                files = report.files,
                links = report.links,
                bytes = report.bytes,
                ms = u64::try_from(ms).unwrap_or(u64::MAX),
                "the seal checked: both signatures hold, and each file is as it was built"
            );
            Ok(())
        }
        Err(Damage(what)) => {
            tracing::error!("the seal failed: {what}");
            Err(what)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[test]
    fn a_test_build_has_no_lock() {
        // SEALED is a constant: read it through black_box.
        let sealed = std::hint::black_box(SEALED);
        if cfg!(debug_assertions) {
            assert!(!sealed);
        }
        // Without public keys inside, or in a debug build, the check passes at once.
        if !sealed {
            assert!(check_at_start().is_ok());
        }
    }

    #[test]
    fn contents_come_from_the_place_of_the_program() {
        assert_eq!(
            contents_of(Path::new("/Applications/Moss.app/Contents/MacOS/Moss")),
            Some(Path::new("/Applications/Moss.app/Contents"))
        );
        assert_eq!(contents_of(Path::new("/x/target/release/Moss")), None);
        assert_eq!(contents_of(Path::new("/Moss.app/Contents/Resources/Moss")), None);
        assert_eq!(contents_of(Path::new("Moss")), None);
    }

    #[test]
    fn the_dialog_says_what_changed() {
        let text = damaged_message("a file changed: Resources/tsc/tsc");
        assert!(text.starts_with("Moss is damaged and cannot start. A part of the app changed after its build: a file changed: Resources/tsc/tsc."));
        assert!(text.ends_with("Install Moss again from its disk image."));
    }
}
