//! The error of a call. The screens of Moss read its code, its message (for
//! people) and its details: for example `{ "consent": "needed", "scope": "write" }`.

use serde::Serialize;
use serde_json::{Value, json};

#[derive(Debug, Clone, Serialize)]
pub struct EngineError {
    pub code: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
}

pub type Result<T> = std::result::Result<T, EngineError>;

impl EngineError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self { code, message: message.into(), details: None }
    }

    pub fn with_details(mut self, details: Value) -> Self {
        self.details = Some(details);
        self
    }

    /// The arguments of a call are wrong.
    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new("E_INVALID", message)
    }

    pub fn not_found(message: impl Into<String>) -> Self {
        Self::new("E_NOT_FOUND", message)
    }

    /// A path leaves its repo, or has a part that Enigma refuses.
    pub fn path(message: impl Into<String>) -> Self {
        Self::new("E_PATH", message)
    }

    pub fn denied(message: impl Into<String>) -> Self {
        Self::new("E_DENIED", message)
    }

    pub fn conflict(message: impl Into<String>) -> Self {
        Self::new("E_CONFLICT", message)
    }

    pub fn limit(message: impl Into<String>) -> Self {
        Self::new("E_LIMIT", message)
    }

    pub fn busy(message: impl Into<String>) -> Self {
        Self::new("E_BUSY", message)
    }

    pub fn timeout(message: impl Into<String>) -> Self {
        Self::new("E_TIMEOUT", message)
    }

    pub fn rate(message: impl Into<String>) -> Self {
        Self::new("E_RATE", message)
    }

    /// You said no in a dialog.
    pub fn confirm_denied() -> Self {
        Self::new("E_CONFIRM_DENIED", "You did not allow it.")
    }

    /// A function that this build of Moss does not have yet.
    pub fn unavailable(message: impl Into<String>) -> Self {
        Self::new("E_UNAVAILABLE", message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new("E_INTERNAL", message)
    }

    /// The repo needs a consent first. The screens offer to ask for it.
    pub fn consent_needed(scope: Scope, repo_id: &str, repo_name: &str) -> Self {
        let message = match scope {
            Scope::Write => format!("Allow changes first: Moss may change the files of \"{repo_name}\"."),
            Scope::Shell => {
                format!("Allow terminals first: a terminal may run commands in \"{repo_name}\".")
            }
        };
        Self::new("E_DENIED", message)
            .with_details(json!({ "consent": "needed", "scope": scope.as_str(), "repoId": repo_id }))
    }
}

impl std::fmt::Display for EngineError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for EngineError {}

impl From<std::io::Error> for EngineError {
    fn from(e: std::io::Error) -> Self {
        use std::io::ErrorKind as K;
        match e.kind() {
            K::NotFound => Self::not_found("The file or folder is not there."),
            K::PermissionDenied => Self::denied("macOS did not allow it."),
            K::AlreadyExists => Self::conflict("It is there already."),
            _ => Self::internal(e.to_string()),
        }
    }
}

/// The consents of a repo beyond reading: changes, and terminals.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Write,
    Shell,
}

impl Scope {
    pub fn as_str(self) -> &'static str {
        match self {
            Scope::Write => "write",
            Scope::Shell => "shell",
        }
    }
}
