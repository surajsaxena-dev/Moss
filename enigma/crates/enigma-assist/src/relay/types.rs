//! The types of the place finder. A place is where an API runs: prod, staging, a port on this
//! computer. Each detector reads one kind of file of the project and gives candidates. Nothing
//! here reads the disk or the network: the caller gives the files.

use super::address::Address;

/// A file of the project: its path with "/" and its text.
pub struct PlaceFile {
    pub path: String,
    pub text: String,
}

/// The environments that Pulse shows, in this order.
pub const ENVS: [&str; 6] = ["prod", "preprod", "staging", "qa", "dev", "local"];

#[derive(Debug, Clone)]
pub struct Candidate {
    /// The raw word from the file: "production", "stg", "uat". Empty when the file gives none.
    pub env: String,
    /// The scheme, the host and the port only: "https://staging.api.shop.dev".
    pub origin: String,
    /// The path of the API under the origin: "/v2".
    pub base_path: Option<String>,
    pub path: String,
    pub line: usize,
    /// Plain words: "Spring profile", "Kubernetes ingress", "port in Compose".
    pub kind: &'static str,
    /// 3: the file names this address for this environment. 2: a config value of an
    /// environment, or a deployed host with a guessed environment. 1: a guess.
    pub confidence: u8,
}

impl Candidate {
    pub fn new(env: impl Into<String>, address: Address, file: &PlaceFile, line: usize, kind: &'static str, confidence: u8) -> Self {
        Self {
            env: env.into(),
            origin: address.origin,
            base_path: address.base_path,
            path: file.path.clone(),
            line,
            kind,
            confidence,
        }
    }
}

/// A candidate after the merge: one known environment, and the count of the other files that
/// give it.
#[derive(Debug, Clone)]
pub struct Place {
    pub env: &'static str,
    pub origin: String,
    pub base_path: Option<String>,
    pub path: String,
    pub line: usize,
    pub kind: &'static str,
    pub confidence: u8,
    pub more: u32,
}

/// A reader of one kind of file.
pub struct Detector {
    /// True for a path that this detector reads.
    pub wants: fn(&str) -> bool,
    /// The candidates of one file.
    pub find: fn(&PlaceFile) -> Vec<Candidate>,
}
