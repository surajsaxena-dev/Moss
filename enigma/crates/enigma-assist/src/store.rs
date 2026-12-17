//! What the assistants keep on disk, in the data folder of Enigma (`assist/`):
//!
//! - the profiles (their names; never a key) and, for each profile other than the default one,
//!   its own config folder: its sign-in and its sessions stay there;
//! - the consents of each provider for each project, and the budget of each day;
//! - the API keys, in the vault (the Keychain). No call returns a key.

use crate::types::{ProfileEnv, ProviderId};
use crate::util::{new_id, now_iso};
use enigma_net::Vault;
use enigma_core::store::{make_private_dir, write_atomic};
use enigma_core::{EngineError, Result};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};

pub const DEFAULT_PROFILE: &str = "default";
const MAX_PROFILES: usize = 8;

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProfileRow {
    pub id: String,
    pub provider: ProviderId,
    pub name: String,
    pub created_at: String,
}

/// The name of the API key of a profile in the vault.
pub fn key_name(provider: ProviderId, profile_id: &str) -> String {
    format!("assist.{}.{profile_id}.api-key", provider.as_str())
}

pub struct Profiles {
    dir: PathBuf,
    vault: Arc<dyn Vault>,
    rows: Mutex<Vec<ProfileRow>>,
}

impl Profiles {
    pub fn load(dir: &Path, vault: Arc<dyn Vault>) -> Self {
        let rows: Vec<ProfileRow> =
            std::fs::read(dir.join("profiles.json")).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { dir: dir.to_path_buf(), vault, rows: Mutex::new(rows) }
    }

    pub fn vault(&self) -> &Arc<dyn Vault> {
        &self.vault
    }

    fn save(&self, rows: &[ProfileRow]) -> Result<()> {
        make_private_dir(&self.dir)?;
        let bytes = serde_json::to_vec_pretty(rows).map_err(|e| EngineError::internal(e.to_string()))?;
        write_atomic(&self.dir.join("profiles.json"), &bytes, 0o600)
    }

    /// The profiles, with the default profile of each provider first.
    pub fn list(&self, provider: Option<ProviderId>) -> Vec<ProfileRow> {
        let rows = lock(&self.rows).clone();
        let mut out = Vec::new();
        for p in ProviderId::ALL {
            if provider.is_some_and(|only| only != p) {
                continue;
            }
            out.push(ProfileRow {
                id: DEFAULT_PROFILE.to_owned(),
                provider: p,
                name: "My account on this Mac".to_owned(),
                created_at: String::new(),
            });
            out.extend(rows.iter().filter(|r| r.provider == p).cloned());
        }
        out
    }

    pub fn get(&self, provider: ProviderId, id: &str) -> Result<ProfileRow> {
        self.list(Some(provider)).into_iter().find(|r| r.id == id).ok_or_else(|| EngineError::not_found("The profile does not exist."))
    }

    pub fn add(&self, provider: ProviderId, name: &str) -> Result<ProfileRow> {
        let clean: String = name.split_whitespace().collect::<Vec<_>>().join(" ");
        let clean = crate::util::cut(&clean, 40);
        if clean.is_empty() {
            return Err(EngineError::invalid("Give the profile a name."));
        }
        let mut rows = lock(&self.rows);
        if rows.iter().filter(|r| r.provider == provider).count() >= MAX_PROFILES {
            return Err(EngineError::limit(format!("A provider can have at most {MAX_PROFILES} more profiles.")));
        }
        let row = ProfileRow { id: new_id("pf", 10), provider, name: clean, created_at: now_iso() };
        make_private_dir(&self.folder(provider, &row.id))?;
        let mut next = rows.clone();
        next.push(row.clone());
        self.save(&next)?;
        *rows = next;
        Ok(row)
    }

    /// Remove a profile: its folder (its sign-in and its sessions) and its key.
    pub fn remove(&self, provider: ProviderId, id: &str) -> Result<()> {
        if id == DEFAULT_PROFILE {
            return Err(EngineError::invalid("The default profile stays. Remove its key instead."));
        }
        self.get(provider, id)?;
        self.vault.delete(&key_name(provider, id))?;
        let _ = std::fs::remove_dir_all(self.folder(provider, id));
        let mut rows = lock(&self.rows);
        let next: Vec<ProfileRow> = rows.iter().filter(|r| !(r.provider == provider && r.id == id)).cloned().collect();
        self.save(&next)?;
        *rows = next;
        Ok(())
    }

    fn folder(&self, provider: ProviderId, id: &str) -> PathBuf {
        self.dir.join("profiles").join(provider.as_str()).join(id)
    }

    /// The config folder of a profile, or None for the usual folder of the program.
    pub fn home(&self, provider: ProviderId, id: &str) -> Result<Option<PathBuf>> {
        if id == DEFAULT_PROFILE {
            return Ok(None);
        }
        self.get(provider, id)?;
        let dir = self.folder(provider, id);
        make_private_dir(&dir)?;
        Ok(Some(dir.canonicalize().unwrap_or(dir)))
    }

    /// The environment of a profile for its program. Reads the vault: it may block.
    pub fn env(&self, provider: ProviderId, id: &str) -> Result<ProfileEnv> {
        let home = self.home(provider, id)?;
        let api_key = if provider.takes_key() {
            self.vault.get(&key_name(provider, id))?.and_then(|v| String::from_utf8(v.to_vec()).ok())
        } else {
            None
        };
        Ok(ProfileEnv { home, api_key })
    }

    pub fn has_key(&self, provider: ProviderId, id: &str) -> bool {
        provider.takes_key() && self.vault.exists(&key_name(provider, id)).unwrap_or(false)
    }

    /// Keep a key in the vault, or remove it with None. The value never comes back out.
    pub fn set_key(&self, provider: ProviderId, id: &str, value: Option<&str>) -> Result<()> {
        self.get(provider, id)?;
        let name = key_name(provider, id);
        match value {
            None => {
                self.vault.delete(&name)?;
            }
            Some(v) => {
                if !provider.takes_key() {
                    return Err(EngineError::invalid("Antigravity signs in with Google. It takes no API key."));
                }
                self.vault.set(&name, v.as_bytes())?;
            }
        }
        Ok(())
    }
}

/// The budget of each day of a profile.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DailyBudget {
    pub daily_usd: Option<f64>,
    pub daily_tokens: Option<u64>,
}

/// The consents of each provider for each project, and the budgets of the days.
pub struct Settings {
    dir: PathBuf,
    consents: Mutex<BTreeMap<String, BTreeSet<ProviderId>>>,
    budgets: Mutex<BTreeMap<String, DailyBudget>>,
}

impl Settings {
    pub fn load(dir: &Path) -> Self {
        let read = |name: &str| std::fs::read(dir.join(name)).ok();
        let consents = read("consents.json").and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        let budgets = read("budgets.json").and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default();
        Self { dir: dir.to_path_buf(), consents: Mutex::new(consents), budgets: Mutex::new(budgets) }
    }

    fn save<T: Serialize>(&self, name: &str, value: &T) -> Result<()> {
        make_private_dir(&self.dir)?;
        let bytes = serde_json::to_vec_pretty(value).map_err(|e| EngineError::internal(e.to_string()))?;
        write_atomic(&self.dir.join(name), &bytes, 0o600)
    }

    pub fn has_consent(&self, repo_id: &str, provider: ProviderId) -> bool {
        lock(&self.consents).get(repo_id).is_some_and(|set| set.contains(&provider))
    }

    pub fn grant(&self, repo_id: &str, provider: ProviderId) -> Result<()> {
        let mut c = lock(&self.consents);
        let mut next = c.clone();
        next.entry(repo_id.to_owned()).or_default().insert(provider);
        self.save("consents.json", &next)?;
        *c = next;
        Ok(())
    }

    pub fn revoke(&self, repo_id: &str, provider: ProviderId) -> Result<()> {
        let mut c = lock(&self.consents);
        let mut next = c.clone();
        if let Some(set) = next.get_mut(repo_id) {
            set.remove(&provider);
            if set.is_empty() {
                next.remove(repo_id);
            }
        }
        self.save("consents.json", &next)?;
        *c = next;
        Ok(())
    }

    /// A project left the list: its consents go.
    pub fn drop_repo(&self, repo_id: &str) {
        let mut c = lock(&self.consents);
        if c.remove(repo_id).is_some() {
            let _ = self.save("consents.json", &*c);
        }
    }

    pub fn budget(&self, provider: ProviderId, profile_id: &str) -> DailyBudget {
        lock(&self.budgets).get(&format!("{}|{profile_id}", provider.as_str())).cloned().unwrap_or_default()
    }

    pub fn set_budget(&self, provider: ProviderId, profile_id: &str, budget: DailyBudget) -> Result<()> {
        let mut b = lock(&self.budgets);
        let mut next = b.clone();
        next.insert(format!("{}|{profile_id}", provider.as_str()), budget);
        self.save("budgets.json", &next)?;
        *b = next;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use enigma_net::MemoryVault;

    #[test]
    fn profiles_keys_and_folders() {
        let dir = tempfile::tempdir().unwrap();
        let vault: Arc<dyn Vault> = Arc::new(MemoryVault::new());
        let p = Profiles::load(dir.path(), vault.clone());
        assert_eq!(p.list(None).len(), 3, "the default profile of each provider");
        assert_eq!(p.list(Some(ProviderId::Claude))[0].id, DEFAULT_PROFILE);
        let work = p.add(ProviderId::Claude, "  Work   account ").unwrap();
        assert_eq!(work.name, "Work account");
        assert!(p.home(ProviderId::Claude, &work.id).unwrap().unwrap().is_dir());
        assert!(p.home(ProviderId::Claude, DEFAULT_PROFILE).unwrap().is_none());
        assert_eq!(p.add(ProviderId::Claude, "  ").unwrap_err().code, "E_INVALID");
        // A key goes to the vault, and comes only through `env`.
        p.set_key(ProviderId::Claude, &work.id, Some("sk-ant-secret-value")).unwrap();
        assert!(p.has_key(ProviderId::Claude, &work.id));
        assert_eq!(p.env(ProviderId::Claude, &work.id).unwrap().api_key.as_deref(), Some("sk-ant-secret-value"));
        assert!(!std::fs::read_to_string(dir.path().join("profiles.json")).unwrap().contains("secret"));
        assert_eq!(p.set_key(ProviderId::Antigravity, DEFAULT_PROFILE, Some("x".repeat(20).as_str())).unwrap_err().code, "E_INVALID");
        // It all comes back after a restart.
        let again = Profiles::load(dir.path(), vault.clone());
        assert_eq!(again.get(ProviderId::Claude, &work.id).unwrap().name, "Work account");
        // Removing a profile removes its folder and its key.
        let folder = p.home(ProviderId::Claude, &work.id).unwrap().unwrap();
        p.remove(ProviderId::Claude, &work.id).unwrap();
        assert!(!folder.exists());
        assert!(!p.has_key(ProviderId::Claude, &work.id));
        assert_eq!(p.get(ProviderId::Claude, &work.id).unwrap_err().code, "E_NOT_FOUND");
        assert_eq!(p.remove(ProviderId::Claude, DEFAULT_PROFILE).unwrap_err().code, "E_INVALID");
    }

    #[test]
    fn profile_limit() {
        let dir = tempfile::tempdir().unwrap();
        let p = Profiles::load(dir.path(), Arc::new(MemoryVault::new()));
        for i in 0..MAX_PROFILES {
            p.add(ProviderId::Chatgpt, &format!("p{i}")).unwrap();
        }
        assert_eq!(p.add(ProviderId::Chatgpt, "one more").unwrap_err().code, "E_LIMIT");
        p.add(ProviderId::Claude, "other provider").unwrap();
    }

    #[test]
    fn consents_and_budgets_persist() {
        let dir = tempfile::tempdir().unwrap();
        let s = Settings::load(dir.path());
        assert!(!s.has_consent("r_abc", ProviderId::Claude));
        s.grant("r_abc", ProviderId::Claude).unwrap();
        s.grant("r_abc", ProviderId::Chatgpt).unwrap();
        s.set_budget(ProviderId::Claude, DEFAULT_PROFILE, DailyBudget { daily_usd: Some(5.0), daily_tokens: None }).unwrap();
        let again = Settings::load(dir.path());
        assert!(again.has_consent("r_abc", ProviderId::Claude) && again.has_consent("r_abc", ProviderId::Chatgpt));
        assert!(!again.has_consent("r_abc", ProviderId::Antigravity));
        assert_eq!(again.budget(ProviderId::Claude, DEFAULT_PROFILE).daily_usd, Some(5.0));
        assert_eq!(again.budget(ProviderId::Chatgpt, DEFAULT_PROFILE), DailyBudget::default());
        again.revoke("r_abc", ProviderId::Claude).unwrap();
        assert!(!again.has_consent("r_abc", ProviderId::Claude) && again.has_consent("r_abc", ProviderId::Chatgpt));
        again.drop_repo("r_abc");
        assert!(!Settings::load(dir.path()).has_consent("r_abc", ProviderId::Chatgpt));
    }
}
