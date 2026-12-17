//! What the tests of the tamper lock and of the self-update share: Node and the scripts of the
//! build, throwaway keys, and the parts of a fake app.
#![allow(dead_code)]

use moss_app::seal::PublicKeys;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

pub const SCRIPTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/scripts");
pub const HELPERS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/helpers");

pub fn node(args: &[&Path]) -> Command {
    let mut c = Command::new("node");
    c.args(args);
    c
}

pub fn run(mut c: Command) -> String {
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
pub struct Keys {
    pub file: PathBuf,
    pub ed25519: Vec<u8>,
    pub mldsa65: Vec<u8>,
}

impl Keys {
    /// New throwaway keys in a key file of the folder.
    pub fn new(dir: &Path, name: &str) -> Keys {
        let file = dir.join(name);
        run(node(&[&Path::new(HELPERS).join("make-keys.mjs"), &file]));
        Keys::of(dir, name, file)
    }

    /// The public keys of a key file, the way build.rs gets them: as Rust source from publisher.mjs.
    pub fn of(dir: &Path, name: &str, file: PathBuf) -> Keys {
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

    pub fn public(&self) -> PublicKeys<'_> {
        PublicKeys { ed25519: &self.ed25519, mldsa65: &self.mldsa65 }
    }
}

pub fn noise(seed: u64, len: usize) -> Vec<u8> {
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
pub fn program(code: &[u8], signature: &[u8]) -> Vec<u8> {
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

pub fn write(path: &Path, bytes: &[u8]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, bytes).unwrap();
}
