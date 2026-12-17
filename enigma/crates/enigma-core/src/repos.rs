//! The projects of Moss (repos): the folders that you opened, each with an
//! id ("r_ab12cd34ef") and its consents. A repo starts read-only. "write"
//! lets Moss change its files, and "shell" lets terminals run in it.
//! The list lives in `repos.json` in the data folder of Enigma.

use crate::error::{EngineError, Result, Scope};
use crate::store::{random_bytes, write_atomic};
use crate::time::now_iso;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::RwLock;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Repo {
    pub id: String,
    pub name: String,
    pub root: PathBuf,
    pub mounted_at: String,
    #[serde(default)]
    pub write: bool,
    #[serde(default)]
    pub shell: bool,
}

impl Repo {
    pub fn has(&self, scope: Scope) -> bool {
        match scope {
            Scope::Write => self.write,
            Scope::Shell => self.shell,
        }
    }

    /// The record that the screens get.
    pub fn out(&self) -> Value {
        json!({
            "id": self.id,
            "name": self.name,
            "root": self.root.to_string_lossy(),
            "mountedAt": self.mounted_at,
            "watch": true,
            "state": if self.root.is_dir() { "ready" } else { "missing" },
        })
    }

    pub fn access(&self) -> Value {
        json!({ "repoId": self.id, "agent": false, "write": self.write, "shell": self.shell })
    }
}

pub struct Repos {
    file: PathBuf,
    /// Folders that never open as a project: the data of Enigma, your home itself.
    refused: Vec<PathBuf>,
    list: RwLock<Vec<Repo>>,
}

/// Folders of the system that never open as a project.
const SYSTEM: &[&str] = &[
    "/", "/System", "/Library", "/Applications", "/usr", "/bin", "/sbin", "/etc", "/var", "/private",
    "/private/etc", "/private/var", "/opt", "/cores", "/dev", "/Volumes", "/Users",
];

impl Repos {
    pub fn load(file: PathBuf, data_dir: &Path, home: &Path) -> Self {
        let list: Vec<Repo> = std::fs::read(&file)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        let mut refused = vec![data_dir.to_path_buf(), home.to_path_buf(), home.join("Library")];
        refused.extend(SYSTEM.iter().map(PathBuf::from));
        let refused = refused.into_iter().map(|p| p.canonicalize().unwrap_or(p)).collect();
        Self { file, refused, list: RwLock::new(list) }
    }

    pub fn list(&self) -> Vec<Repo> {
        self.read().clone()
    }

    pub fn get(&self, id: &str) -> Result<Repo> {
        self.read()
            .iter()
            .find(|r| r.id == id)
            .cloned()
            .ok_or_else(|| EngineError::not_found(format!("No project has the id \"{id}\".")))
    }

    /// The repo, when it has the consent. Else the error that offers the consent.
    pub fn require(&self, id: &str, scope: Scope) -> Result<Repo> {
        let repo = self.get(id)?;
        if repo.has(scope) { Ok(repo) } else { Err(EngineError::consent_needed(scope, &repo.id, &repo.name)) }
    }

    /// Add a folder to the list. The second value is false when it was there already.
    pub fn mount(&self, path: &Path) -> Result<(Repo, bool)> {
        let root = path
            .canonicalize()
            .map_err(|_| EngineError::not_found("The folder is not there."))?;
        if !root.is_dir() {
            return Err(EngineError::invalid("Moss opens folders. Open the folder of a project."));
        }
        if self.refused.contains(&root) || self.refused.first().is_some_and(|d| root.starts_with(d)) {
            return Err(EngineError::denied("Moss does not open this folder. Open the folder of a project."));
        }
        let mut list = self.write_list();
        if let Some(found) = list.iter().find(|r| r.root == root) {
            return Ok((found.clone(), false));
        }
        let repo = Repo {
            id: new_id(),
            name: root.file_name().and_then(|n| n.to_str()).unwrap_or("project").to_owned(),
            root,
            mounted_at: now_iso(),
            write: false,
            shell: false,
        };
        list.push(repo.clone());
        self.save(&list)?;
        Ok((repo, true))
    }

    pub fn unmount(&self, id: &str) -> Result<bool> {
        let mut list = self.write_list();
        let before = list.len();
        list.retain(|r| r.id != id);
        let removed = list.len() != before;
        if removed {
            self.save(&list)?;
        }
        Ok(removed)
    }

    pub fn set(&self, id: &str, scope: Scope, on: bool) -> Result<(Repo, bool)> {
        let mut list = self.write_list();
        let repo = list
            .iter_mut()
            .find(|r| r.id == id)
            .ok_or_else(|| EngineError::not_found(format!("No project has the id \"{id}\".")))?;
        let changed = repo.has(scope) != on;
        match scope {
            Scope::Write => repo.write = on,
            Scope::Shell => repo.shell = on,
        }
        let repo = repo.clone();
        if changed {
            self.save(&list)?;
        }
        Ok((repo, changed))
    }

    fn save(&self, list: &[Repo]) -> Result<()> {
        let bytes = serde_json::to_vec_pretty(list).map_err(|e| EngineError::internal(e.to_string()))?;
        write_atomic(&self.file, &bytes, 0o600)
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, Vec<Repo>> {
        self.list.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write_list(&self) -> std::sync::RwLockWriteGuard<'_, Vec<Repo>> {
        self.list.write().unwrap_or_else(|e| e.into_inner())
    }
}

/// A repo id: "r_" and ten letters and digits.
pub fn new_id() -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes: [u8; 10] = random_bytes();
    let tail: String = bytes.iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect();
    format!("r_{tail}")
}

pub fn valid_id(id: &str) -> bool {
    id.len() >= 8
        && id.len() <= 22
        && id.starts_with("r_")
        && id[2..].bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repos(dir: &Path) -> Repos {
        let data = dir.join("data");
        std::fs::create_dir_all(&data).unwrap();
        Repos::load(data.join("repos.json"), &data, &dir.join("home"))
    }

    #[test]
    fn mount_consents_and_reload() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("shop");
        std::fs::create_dir(&project).unwrap();
        let r = repos(dir.path());
        let (repo, created) = r.mount(&project).unwrap();
        assert!(created && valid_id(&repo.id) && repo.name == "shop");
        assert!(!r.mount(&project).unwrap().1);
        assert_eq!(r.require(&repo.id, Scope::Write).unwrap_err().details.unwrap()["consent"], "needed");
        r.set(&repo.id, Scope::Write, true).unwrap();
        assert!(r.require(&repo.id, Scope::Write).is_ok());
        let again = repos(dir.path());
        assert!(again.get(&repo.id).unwrap().write);
        assert!(again.unmount(&repo.id).unwrap());
        assert!(again.get(&repo.id).is_err());
    }

    #[test]
    fn refuses_system_and_data_folders() {
        let dir = tempfile::tempdir().unwrap();
        let r = repos(dir.path());
        assert!(r.mount(Path::new("/")).is_err());
        assert!(r.mount(&dir.path().join("data")).is_err());
        assert!(r.mount(Path::new("/System")).is_err());
    }
}
