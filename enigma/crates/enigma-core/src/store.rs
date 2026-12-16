//! The sealed store: small private data at rest (for example the unsaved
//! changes of a file), encrypted with AES-256-GCM. Each record binds its
//! namespace as additional data, and carries its own name inside the
//! ciphertext, so a record cannot be moved to another name or namespace.
//!
//! The key has 256 bits. Moss.app keeps it in the macOS Keychain
//! (`KeychainKey`); the dev server and the tests keep a new key in memory.

use crate::error::{EngineError, Result};
use ring::aead::{AES_256_GCM, Aad, LessSafeKey, NONCE_LEN, Nonce, UnboundKey};
use ring::rand::{SecureRandom, SystemRandom};
use std::fs;
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

pub trait KeySource: Send + Sync {
    fn key(&self) -> Result<[u8; 32]>;
}

/// A new random key that lives only in memory.
pub struct MemoryKey([u8; 32]);

impl MemoryKey {
    pub fn random() -> Self {
        Self(random_bytes())
    }
}

impl KeySource for MemoryKey {
    fn key(&self) -> Result<[u8; 32]> {
        Ok(self.0)
    }
}

/// The key in the login Keychain of macOS. It is made once, on first use.
#[cfg(target_os = "macos")]
pub struct KeychainKey {
    pub service: String,
    pub account: String,
}

#[cfg(target_os = "macos")]
impl KeySource for KeychainKey {
    fn key(&self) -> Result<[u8; 32]> {
        use security_framework::passwords::{get_generic_password, set_generic_password};
        /// errSecItemNotFound: no key yet. Any other error must not make a new key,
        /// or the data of the old key would be lost.
        const NOT_FOUND: i32 = -25300;
        match get_generic_password(&self.service, &self.account) {
            Ok(bytes) => <[u8; 32]>::try_from(bytes.as_slice())
                .map_err(|_| EngineError::internal("The key of Moss in the Keychain has a wrong size.")),
            Err(e) if e.code() == NOT_FOUND => {
                let key = random_bytes();
                set_generic_password(&self.service, &self.account, &key)
                    .map_err(|e| EngineError::internal(format!("The Keychain did not keep the key: {e}")))?;
                Ok(key)
            }
            Err(e) => Err(EngineError::internal(format!("The Keychain did not give the key: {e}"))),
        }
    }
}

pub fn random_bytes<const N: usize>() -> [u8; N] {
    let mut out = [0u8; N];
    SystemRandom::new().fill(&mut out).expect("the system gives random bytes");
    out
}

pub struct Sealed {
    dir: PathBuf,
    key: LessSafeKey,
}

const AAD_PREFIX: &str = "enigma.sealed/1|";

impl Sealed {
    pub fn open(dir: PathBuf, keys: &dyn KeySource) -> Result<Self> {
        make_private_dir(&dir)?;
        let raw = keys.key()?;
        let unbound = UnboundKey::new(&AES_256_GCM, &raw).map_err(|_| EngineError::internal("A bad key."))?;
        Ok(Self { dir, key: LessSafeKey::new(unbound) })
    }

    pub fn put(&self, ns: &str, name: &str, data: &[u8]) -> Result<()> {
        let file = self.file(ns, name)?;
        let mut plain = Vec::with_capacity(4 + name.len() + data.len());
        plain.extend_from_slice(&(name.len() as u32).to_be_bytes());
        plain.extend_from_slice(name.as_bytes());
        plain.extend_from_slice(data);
        let nonce_bytes: [u8; NONCE_LEN] = random_bytes();
        self.key
            .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce_bytes), aad(ns), &mut plain)
            .map_err(|_| EngineError::internal("The data was not sealed."))?;
        let mut out = nonce_bytes.to_vec();
        out.extend_from_slice(&plain);
        if let Some(parent) = file.parent() {
            make_private_dir(parent)?;
        }
        write_atomic(&file, &out, 0o600)
    }

    pub fn get(&self, ns: &str, name: &str) -> Result<Option<Vec<u8>>> {
        let file = self.file(ns, name)?;
        match fs::read(&file) {
            Ok(bytes) => match self.open_record(ns, bytes)? {
                Some((stored, data)) if stored == name => Ok(Some(data)),
                _ => Ok(None),
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn remove(&self, ns: &str, name: &str) -> Result<bool> {
        match fs::remove_file(self.file(ns, name)?) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }

    /// Every record of a namespace, with its name. A record that does not open is left out.
    pub fn list(&self, ns: &str) -> Result<Vec<(String, Vec<u8>)>> {
        check_ns(ns)?;
        let dir = self.dir.join(ns);
        let mut out = Vec::new();
        let entries = match fs::read_dir(&dir) {
            Ok(e) => e,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(out),
            Err(e) => return Err(e.into()),
        };
        for entry in entries.flatten() {
            if let Ok(bytes) = fs::read(entry.path())
                && let Ok(Some(record)) = self.open_record(ns, bytes)
            {
                out.push(record);
            }
        }
        Ok(out)
    }

    fn open_record(&self, ns: &str, mut bytes: Vec<u8>) -> Result<Option<(String, Vec<u8>)>> {
        if bytes.len() < NONCE_LEN + 4 {
            return Ok(None);
        }
        let mut nonce = [0u8; NONCE_LEN];
        nonce.copy_from_slice(&bytes[..NONCE_LEN]);
        let body = &mut bytes[NONCE_LEN..];
        let Ok(plain) = self.key.open_in_place(Nonce::assume_unique_for_key(nonce), aad(ns), body) else {
            return Ok(None);
        };
        let len = u32::from_be_bytes([plain[0], plain[1], plain[2], plain[3]]) as usize;
        if plain.len() < 4 + len {
            return Ok(None);
        }
        let Ok(name) = String::from_utf8(plain[4..4 + len].to_vec()) else {
            return Ok(None);
        };
        Ok(Some((name, plain[4 + len..].to_vec())))
    }

    fn file(&self, ns: &str, name: &str) -> Result<PathBuf> {
        check_ns(ns)?;
        let digest = ring::digest::digest(&ring::digest::SHA256, name.as_bytes());
        let hex: String = digest.as_ref().iter().map(|b| format!("{b:02x}")).collect();
        Ok(self.dir.join(ns).join(format!("{hex}.bin")))
    }
}

fn aad(ns: &str) -> Aad<Vec<u8>> {
    Aad::from(format!("{AAD_PREFIX}{ns}").into_bytes())
}

fn check_ns(ns: &str) -> Result<()> {
    let ok = !ns.is_empty()
        && ns.len() <= 64
        && ns.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'.' || b == b'-' || b == b'_');
    if ok { Ok(()) } else { Err(EngineError::invalid("A bad namespace of the sealed store.")) }
}

/// A folder that only your user can open.
pub fn make_private_dir(dir: &Path) -> Result<()> {
    fs::create_dir_all(dir)?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    Ok(())
}

/// Write a file through a temporary file in the same folder, then rename it.
pub fn write_atomic(path: &Path, bytes: &[u8], mode: u32) -> Result<()> {
    let parent = path.parent().ok_or_else(|| EngineError::path("The file has no folder."))?;
    let tmp = parent.join(format!(
        ".{}.{}.tmp",
        path.file_name().and_then(|n| n.to_str()).unwrap_or("file"),
        u64::from_be_bytes(random_bytes())
    ));
    let result = (|| {
        let mut f = fs::OpenOptions::new().write(true).create_new(true).mode(mode).open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(Into::into)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_binding() {
        let dir = tempfile::tempdir().unwrap();
        let key = MemoryKey::random();
        let store = Sealed::open(dir.path().join("sealed"), &key).unwrap();
        store.put("drafts", "r_abc/src/a.ts", b"hello").unwrap();
        assert_eq!(store.get("drafts", "r_abc/src/a.ts").unwrap().as_deref(), Some(&b"hello"[..]));
        assert_eq!(store.get("drafts", "r_abc/src/b.ts").unwrap(), None);
        // The bytes on the disk hold no plain text.
        let file = store.file("drafts", "r_abc/src/a.ts").unwrap();
        let raw = fs::read(&file).unwrap();
        assert!(!raw.windows(5).any(|w| w == b"hello"));
        // A record moved to another namespace does not open.
        let moved = store.file("other", "r_abc/src/a.ts").unwrap();
        fs::create_dir_all(moved.parent().unwrap()).unwrap();
        fs::copy(&file, &moved).unwrap();
        assert_eq!(store.get("other", "r_abc/src/a.ts").unwrap(), None);
        // Another key opens nothing.
        let other = Sealed::open(dir.path().join("sealed"), &MemoryKey::random()).unwrap();
        assert_eq!(other.get("drafts", "r_abc/src/a.ts").unwrap(), None);
        assert_eq!(store.list("drafts").unwrap().len(), 1);
        assert!(store.remove("drafts", "r_abc/src/a.ts").unwrap());
        assert!(store.list("drafts").unwrap().is_empty());
    }
}
