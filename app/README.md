# Moss.app

The Mac app of Moss: a Tauri 2 window around the screens (`../src`), with Enigma, the engine in Rust (`../enigma`), inside the same process. This file has the security notes of the app.

## Build

| Command | What it makes |
| --- | --- |
| `pnpm app:dev` | A debug app with the dev server of the screens. No tamper lock. |
| `pnpm app:build` | The release app and the disk image (`target/release/bundle`, or `$CARGO_TARGET_DIR/release/bundle`), signed ad hoc. **No tamper lock**: the binary holds no public keys, and skips the check at start. |
| `pnpm app:release` | `MOSS_SEAL=1 pnpm app:build`, then `node app/scripts/seal.mjs`: the release with the tamper lock. Use this one to ship. |

`pnpm app:release` needs Node.js 24.7 or newer (ML-DSA-65 is in its OpenSSL 3.5) and the publisher key file `~/.config/moss/publisher.key` (two PKCS#8 PEM blocks: an Ed25519 key and an ML-DSA-65 key, the same file that the old Electron app was sealed with). The scripts read the private keys only to sign, and never print, log or copy them. `MOSS_PUBLISHER_KEY=<file>` names another key file (the tests use throwaway keys that way).

If the disk image step of Tauri stops with "Resource busy" (Finder or Spotlight held the new volume), eject the leftover `/Volumes/dmg.*` volume and run the command again.

## Security notes

### The tamper lock

**What it is.** At the end of a release (`app/scripts/seal.mjs`):

1. The script lists each file and each link in `Moss.app/Contents` with its SHA-256 (`Info.plist`, the program in `MacOS`, and all of `Resources`: the icon and the built-in TypeScript server, `Resources/tsc/tsc`). It signs the list twice with the publisher keys of Moss: Ed25519 and ML-DSA-65 (FIPS 204, quantum-safe). The list and both signatures go to `Contents/Resources/integrity/`.
2. It signs the app again, ad hoc, with the hardened runtime (`codesign --force --deep -s - --options runtime`). It then checks that `codesign --verify --deep --strict` passes and that the list still matches every file after that signature.
3. It rebuilds the disk image from the sealed app (it opens the image that Tauri made, swaps `Moss.app` inside it, and checks the app in the image again).

**What the app does at each start** (`src/seal/`, called first in `run()` in `src/lib.rs`): before the engine, before any window, before the code that reads your login shell. It checks both signatures over the list with the public keys that `build.rs` put into the binary (only the public halves, from the key file at compile time). Then it hashes every file and compares the set exactly: no file missing, none new, none changed, no link new or changed. A failure shows this dialog and ends the app, with no way around it:

> Moss is damaged and cannot start. A part of the app changed after its build: *what changed*. Install Moss again from its disk image.

On a real build (114 files, 64 MB) the check takes 17 to 25 ms with a warm disk cache, on 4 threads (about 38 ms on one thread). It runs on the main thread: at that speed a background thread would not help, because nothing else may start before it ends. The log (`~/Library/Logs/dev.moss.ide/moss.log`) has the result and the time. Ed25519 uses `ring`, and ML-DSA-65 uses `aws-lc-rs` (AWS-LC, already in the build through rustls). `tests/seal.rs` verifies signatures that Node made (OpenSSL 3.5) with throwaway keys, and runs the check on bundles that `seal.mjs` sealed.

**What it leaves out of the list** (as the old Electron app did):

- the code signature of the app (the folder `Contents/_CodeSignature`): the last signature of the build writes it after the list;
- the list and its two signature files. Any other file in `Resources/integrity/` is a new file and stops the app;
- the signature part of the main program (`LC_CODE_SIGNATURE`) and the sizes that a new signature changes (the size of the signature, the two sizes of `__LINKEDIT`). The list has the bytes before the signature (`src/seal/macho.rs`, `scripts/manifest.mjs`: both read the same code part, and a test runs them on a real program that is signed again);
- the `.DS_Store` files of the Finder (codesign leaves them out too). A folder or a link named `.DS_Store` stays in the list.

**Debug builds, and builds made without `MOSS_SEAL=1`, have no lock** and skip the check (the log says "the seal is not checked"). Whether a build has a lock is decided inside its binary at compile time, never by a file that sits next to it: a person cannot turn the lock off by deleting `Resources/integrity/`. A sealed build with no list, or with a list that does not read, refuses to start.

### Each build

- The window opens only the screens of the app. The page has one command into Enigma (`enigma_call`), the move and zoom of the window by its top bar, and the events of Enigma (`capabilities/main.json`). No file access, no shell, no dialogs, no links, and no remote URL in a capability. `app.security.capabilities` lists only `main`, so a file added to `capabilities/` does nothing until it is named.
- The CSP in `tauri.conf.json` is closed (`default-src 'none'`, scripts and styles from the app only, Trusted Types).
- `assetProtocol` is off, `withGlobalTauri` is off, `dangerousDisableAssetCspModification` is off, `macOSPrivateApi` is off.
- Developer tools exist only in a debug build (`devtools(cfg!(debug_assertions))` in `src/window.rs`, and the `tauri` crate has no `devtools` feature). Checked in the binary: the debug build contains `developerExtrasEnabled`, and the release build does not.
- `freezePrototype` is **off**, and it must stay off for now. With it on, `Object.prototype` is frozen, and `@xterm/xterm` 6.0.0 (and its WebGL add-on) assign `toString` on a plain object. That throws a TypeError ("Cannot assign to read only property 'toString'") when the screens load, and the page never starts: the four tests of `e2e/moss.e2e.test.ts` all fail with a frozen prototype and pass without. Turn it on again when xterm no longer does that, and run the screens first.
- The app is signed ad hoc with the hardened runtime, with no entitlements.

### Each start

- The check above, first.
- The window never navigates away from the app, never opens a new window, and a web link goes to your browser, http and https only (`src/links.rs`, `src/window.rs`).
- The engine is built with the built-in TypeScript server from `Resources/tsc/tsc` only after the check, so the program that Moss runs for you is the one that was sealed.
- The log holds what happened, never a link, a token or the content of a file.

### What stays open

No app can stop a person from reading its code on their own Mac, and this one does not try: the binary is native code with its symbols stripped, and its resources are plain files. The lock **detects a change** after the build. It does not hide anything, and it is not a protection against a person who can edit the app and also edit the program that checks it.

- **No Developer ID.** The signature is ad hoc, so anyone can sign a changed app again, and macOS does not know who made it (Gatekeeper warns on a download, and each ad-hoc build is a new app to macOS). Library validation cannot be turned on without a team. The owner decides about a Developer ID and notarization.
- **The first code runs before the check.** The loader of macOS, the Rust runtime and `main` run before `seal::check_at_start`. A person who changes the main program can remove the check and sign it again ad hoc. The lock does not stop that, because the check is inside the thing that changed.
- **The signature part of the main program is not covered.** A person who signs the program again with other entitlements (for example `get-task-allow`, to attach a debugger) passes the lock.
- **Files can change after the check.** A program of your own user can swap a file between the check at the start and its use (for example `tsc` before the engine starts it). The check is at the start only.
- **No rollback protection.** An older release that was sealed with the same keys is a good app to the check, as a whole.
- **Not covered:** the permissions of files (the execute bit), extended attributes, and empty folders. Folders hold no code, and a link or a file in a folder is listed.
- **The key.** Whoever holds `~/.config/moss/publisher.key` can seal any app. The public keys in the binary tell the app which signer to trust; they are not secret.
- **The engine key and the Keychain.** The engine keeps its key in your Keychain (`dev.moss.enigma` / `sealed-store`). Each ad-hoc build is a new app to macOS, so the first start of a new build can show a Keychain dialog. That is macOS asking you; Moss never changes the Keychain item for it.
- **The disk image** is not encrypted. (The old Electron app also had encrypted code and a disk image with a password. Moss.app does not.)
