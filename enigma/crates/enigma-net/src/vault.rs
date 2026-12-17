//! The vault: your secrets, kept in the Keychain of macOS.
//!
//! - Service `dev.moss.enigma.vault`, one item for each secret, the name of
//!   the secret as its account. No call of Enigma gives a value back to the
//!   screens: Enigma puts it into a request, or into the mask.
//! - A value is wiped from memory after its use.
//! - The tests use `MemoryVault`, never the real Keychain.

use enigma_core::{EngineError, Result};
use std::collections::HashMap;
use std::sync::Mutex;
use zeroize::Zeroizing;

/// The service of the items of Enigma in the Keychain.
pub const KEYCHAIN_SERVICE: &str = "dev.moss.enigma.vault";

/// The longest value of a secret.
pub const MAX_VALUE: usize = 16 * 1024;

/// The bytes of a secret. They are wiped when this goes out of scope.
pub type Secret = Zeroizing<Vec<u8>>;

pub trait Vault: Send + Sync {
    /// The value of a secret, or None.
    fn get(&self, name: &str) -> Result<Option<Secret>>;
    /// Save a secret, also when the name is there already.
    fn set(&self, name: &str, value: &[u8]) -> Result<()>;
    fn delete(&self, name: &str) -> Result<bool>;
    /// Is there a secret with this name? This does not read its value.
    fn exists(&self, name: &str) -> Result<bool>;
    /// The names of all the secrets.
    fn names(&self) -> Result<Vec<String>>;
}

/// A name of a secret: small letters, digits, ".", "_" or "-", up to 64 characters, no start with a mark.
pub fn valid_name(name: &str) -> bool {
    let b = name.as_bytes();
    !b.is_empty()
        && b.len() <= 64
        && (b[0].is_ascii_lowercase() || b[0].is_ascii_digit())
        && b.iter().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, b'.' | b'_' | b'-'))
}

fn check(name: &str) -> Result<()> {
    if valid_name(name) {
        Ok(())
    } else {
        Err(EngineError::invalid("Use lowercase letters, digits, \".\", \"_\" or \"-\"."))
    }
}

fn check_value(value: &[u8]) -> Result<()> {
    if value.len() > MAX_VALUE {
        Err(EngineError::limit("A secret value must be 16 KiB or less."))
    } else {
        Ok(())
    }
}

/// A masked hint for a secret, for example `••••a9f2`. Short secrets show no characters.
pub fn mask_hint(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() >= 12 {
        format!("••••{}", chars[chars.len() - 4..].iter().collect::<String>())
    } else {
        "••••".to_owned()
    }
}

/// A vault in memory: for the tests and for the dev server.
#[derive(Default)]
pub struct MemoryVault {
    map: Mutex<HashMap<String, Secret>>,
}

impl MemoryVault {
    pub fn new() -> Self {
        Self::default()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Secret>> {
        self.map.lock().unwrap_or_else(|e| e.into_inner())
    }
}

impl Vault for MemoryVault {
    fn get(&self, name: &str) -> Result<Option<Secret>> {
        check(name)?;
        Ok(self.lock().get(name).map(|v| Zeroizing::new(v.to_vec())))
    }

    fn set(&self, name: &str, value: &[u8]) -> Result<()> {
        check(name)?;
        check_value(value)?;
        self.lock().insert(name.to_owned(), Zeroizing::new(value.to_vec()));
        Ok(())
    }

    fn delete(&self, name: &str) -> Result<bool> {
        check(name)?;
        Ok(self.lock().remove(name).is_some())
    }

    fn exists(&self, name: &str) -> Result<bool> {
        check(name)?;
        Ok(self.lock().contains_key(name))
    }

    fn names(&self) -> Result<Vec<String>> {
        let mut names: Vec<String> = self.lock().keys().cloned().collect();
        names.sort();
        Ok(names)
    }
}

/// The vault in the login Keychain of macOS. On another system it keeps nothing.
pub struct KeychainVault {
    service: String,
}

impl KeychainVault {
    pub fn new() -> Self {
        Self { service: KEYCHAIN_SERVICE.to_owned() }
    }
}

impl Default for KeychainVault {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(target_os = "macos")]
mod keychain {
    use super::*;
    use security_framework::item::{ItemClass, ItemSearchOptions, Limit};
    use security_framework::passwords::{delete_generic_password, get_generic_password, set_generic_password};

    /// errSecItemNotFound.
    const NOT_FOUND: i32 = -25300;

    fn unavailable(what: &str) -> EngineError {
        EngineError::unavailable(format!("The Keychain did not {what}."))
    }

    impl Vault for KeychainVault {
        fn get(&self, name: &str) -> Result<Option<Secret>> {
            check(name)?;
            match get_generic_password(&self.service, name) {
                Ok(bytes) => Ok(Some(Zeroizing::new(bytes))),
                Err(e) if e.code() == NOT_FOUND => Ok(None),
                Err(e) => {
                    tracing::debug!(code = e.code(), "the Keychain did not give a secret");
                    Err(unavailable("give the secret"))
                }
            }
        }

        fn set(&self, name: &str, value: &[u8]) -> Result<()> {
            check(name)?;
            check_value(value)?;
            set_generic_password(&self.service, name, value).map_err(|e| {
                tracing::debug!(code = e.code(), "the Keychain did not keep a secret");
                unavailable("keep the secret")
            })
        }

        fn delete(&self, name: &str) -> Result<bool> {
            check(name)?;
            match delete_generic_password(&self.service, name) {
                Ok(()) => Ok(true),
                Err(e) if e.code() == NOT_FOUND => Ok(false),
                Err(e) => {
                    tracing::debug!(code = e.code(), "the Keychain did not delete a secret");
                    Err(unavailable("delete the secret"))
                }
            }
        }

        fn exists(&self, name: &str) -> Result<bool> {
            check(name)?;
            // Attributes only: no value is read, so the Keychain asks nothing.
            match ItemSearchOptions::new()
                .class(ItemClass::generic_password())
                .service(&self.service)
                .account(name)
                .load_attributes(true)
                .limit(Limit::Max(1))
                .search()
            {
                Ok(found) => Ok(!found.is_empty()),
                Err(e) if e.code() == NOT_FOUND => Ok(false),
                Err(e) => {
                    tracing::debug!(code = e.code(), "the Keychain did not look for a secret");
                    Err(unavailable("look for the secret"))
                }
            }
        }

        fn names(&self) -> Result<Vec<String>> {
            match ItemSearchOptions::new()
                .class(ItemClass::generic_password())
                .service(&self.service)
                .load_attributes(true)
                .limit(Limit::All)
                .search()
            {
                Ok(found) => {
                    let mut names: Vec<String> = found
                        .iter()
                        .filter_map(|r| r.simplify_dict())
                        .filter_map(|mut d| d.remove("acct"))
                        .filter(|n| valid_name(n))
                        .collect();
                    names.sort();
                    names.dedup();
                    Ok(names)
                }
                Err(e) if e.code() == NOT_FOUND => Ok(Vec::new()),
                Err(e) => {
                    tracing::debug!(code = e.code(), "the Keychain did not list the secrets");
                    Err(unavailable("list the secrets"))
                }
            }
        }
    }
}

#[cfg(not(target_os = "macos"))]
impl Vault for KeychainVault {
    fn get(&self, _name: &str) -> Result<Option<Secret>> {
        Err(EngineError::unavailable("The vault needs the Keychain of macOS."))
    }
    fn set(&self, _name: &str, _value: &[u8]) -> Result<()> {
        Err(EngineError::unavailable("The vault needs the Keychain of macOS."))
    }
    fn delete(&self, _name: &str) -> Result<bool> {
        Err(EngineError::unavailable("The vault needs the Keychain of macOS."))
    }
    fn exists(&self, _name: &str) -> Result<bool> {
        Err(EngineError::unavailable("The vault needs the Keychain of macOS."))
    }
    fn names(&self) -> Result<Vec<String>> {
        Err(EngineError::unavailable("The vault needs the Keychain of macOS."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_follow_the_rules_of_a_secret() {
        for ok in ["shop.token", "a", "0key", "a-b_c.d", &"a".repeat(64)] {
            assert!(valid_name(ok), "{ok}");
        }
        for bad in ["", "Shop", ".a", "-a", "_a", "a b", "a/b", "é", &"a".repeat(65), "a\n"] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn the_memory_vault_keeps_changes_and_deletes() {
        let v = MemoryVault::new();
        assert_eq!(v.get("shop.token").unwrap().as_deref(), None);
        v.set("shop.token", b"tok_live_9f8e7d6c").unwrap();
        assert_eq!(v.get("shop.token").unwrap().unwrap().as_slice(), b"tok_live_9f8e7d6c");
        assert!(v.exists("shop.token").unwrap());
        v.set("other", b"x").unwrap();
        assert_eq!(v.names().unwrap(), vec!["other".to_owned(), "shop.token".to_owned()]);
        assert!(v.delete("other").unwrap());
        assert!(!v.delete("other").unwrap());
        assert!(!v.exists("other").unwrap());
        assert_eq!(v.set("Bad", b"x").unwrap_err().code, "E_INVALID");
        assert_eq!(v.set("big", &vec![b'a'; MAX_VALUE + 1]).unwrap_err().code, "E_LIMIT");
        assert!(v.set("ok", &vec![b'a'; MAX_VALUE]).is_ok());
    }

    #[test]
    fn hints_show_at_most_four_characters_of_a_long_secret() {
        assert_eq!(mask_hint("short"), "••••");
        assert_eq!(mask_hint("tok_live_9f8e7d6c5b4a3210"), "••••3210");
        assert_eq!(mask_hint("12345678901"), "••••");
        assert_eq!(mask_hint("123456789012"), "••••9012");
    }
}
