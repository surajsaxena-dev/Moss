//! The history of the actions of the Simple mode: what ran, its output, and
//! the snapshot for Undo. The rows of a repo are one record of the sealed
//! store (AES-256-GCM): the output of git can hold private text.

use crate::Git;
use enigma_core::store::random_bytes;
use enigma_core::{EngineError, Result};
use serde::{Deserialize, Serialize};

/// How many actions of a repo the history keeps. Older snapshots go away.
pub const KEEP_ACTIONS: usize = 50;
const NS: &str = "git.history";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Row {
    pub id: String,
    pub action: String,
    pub title: String,
    pub ok: bool,
    pub summary: String,
    pub output: String,
    pub commands: Vec<String>,
    /// The snapshot that Undo brings the repo back to.
    pub snapshot: Option<String>,
    pub undone_at: Option<String>,
    pub created_at: String,
}

/// A short id: a prefix and ten small letters and digits.
pub fn new_id(prefix: &str) -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes: [u8; 10] = random_bytes();
    let tail: String = bytes.iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect();
    format!("{prefix}{tail}")
}

impl Git {
    /// The rows of a repo, the newest first.
    pub(crate) fn history(&self, repo_id: &str) -> Result<Vec<Row>> {
        Ok(self
            .core
            .sealed
            .get(NS, repo_id)?
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default())
    }

    fn save_history(&self, repo_id: &str, rows: &[Row]) -> Result<()> {
        let bytes = serde_json::to_vec(rows).map_err(|e| EngineError::internal(e.to_string()))?;
        self.core.sealed.put(NS, repo_id, &bytes)
    }

    /// Add a row. It returns the rows that the history lets go (their snapshots can go).
    pub(crate) fn add_history(&self, repo_id: &str, row: Row) -> Result<Vec<Row>> {
        let mut rows = self.history(repo_id)?;
        rows.insert(0, row);
        let old = if rows.len() > KEEP_ACTIONS { rows.split_off(KEEP_ACTIONS) } else { Vec::new() };
        self.save_history(repo_id, &rows)?;
        Ok(old)
    }

    pub(crate) fn mark_undone(&self, repo_id: &str, id: &str, at: &str) -> Result<()> {
        let mut rows = self.history(repo_id)?;
        if let Some(r) = rows.iter_mut().find(|r| r.id == id) {
            r.undone_at = Some(at.to_owned());
        }
        self.save_history(repo_id, &rows)
    }

    /// True when an action can be taken back now.
    pub(crate) fn can_undo(&self, repo_id: &str) -> bool {
        self.history(repo_id).is_ok_and(|rows| rows.iter().any(|r| r.snapshot.is_some() && r.undone_at.is_none()))
    }
}
