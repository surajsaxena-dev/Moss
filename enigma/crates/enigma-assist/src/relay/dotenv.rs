//! .env files: ".env", ".env.staging", ".env.production.local", "prod.env".
//!
//! An .env file can hold secrets, so this reader keeps very little:
//! - only a key whose name says "address" (URL, URI, HOST, ENDPOINT, BASE or API) and does not
//!   say "secret" (KEY, TOKEN, PASSWORD, ...);
//! - only a value that is an http or https address;
//! - of that value, only the origin and a short base path: no user name, no password, no
//!   query, no fragment.
//!
//! No other value of the file is ever returned. The environment comes from a word of the key
//! ("STAGING_API_URL"), or else from the name of the file (".env.staging"); ".env" alone is
//! "local".

use super::address::{address_key, base_name, is_http, re, read_address, unquote};
use super::normalize::env_word;
use super::types::{Candidate, Detector, PlaceFile};
use regex::Regex;
use std::sync::LazyLock;

pub const KIND: &str = "a .env file, the web address only";

static NAME: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^(?:\.env(?:\.[A-Za-z0-9_-]+)*|[A-Za-z0-9_-]+\.env)$"));
static LINE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(.*)$"));
static COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"\s+#.*$"));
static FILE_WORDS: LazyLock<Regex> = LazyLock::new(|| re(r"^\.env\.?|\.env$"));

/// The environment of the file name: "staging" from ".env.staging", "local" from ".env".
fn file_env(path: &str) -> String {
    let name = base_name(path).to_lowercase();
    if name == ".env" {
        return "local".to_owned();
    }
    env_word(Some(&FILE_WORDS.replace_all(&name, " "))).unwrap_or_default()
}

/// The value of a line: the text in quotes, or the text before a " #" comment.
fn line_value(raw: &str) -> String {
    let t = raw.trim();
    if let Some(q) = t.chars().next().filter(|c| matches!(c, '"' | '\'')) {
        return match t[1..].find(q) {
            Some(end) => t[1..1 + end].to_owned(),
            None => String::new(),
        };
    }
    unquote(&COMMENT.replace(t, ""))
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    let env = file_env(&file.path);
    for (i, raw) in file.text.split('\n').enumerate() {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let Some(m) = LINE.captures(raw) else { continue };
        let key = &m[1];
        if !address_key(key) {
            continue;
        }
        let value = line_value(&m[2]);
        if !is_http(&value) {
            continue;
        }
        let Some(address) = read_address(&value, None) else { continue };
        out.push(Candidate::new(env_word(Some(key)).unwrap_or_else(|| env.clone()), address, file, i + 1, KIND, 2));
    }
    out
}

fn wants(path: &str) -> bool {
    NAME.is_match(base_name(path))
}

pub const DETECTOR: Detector = Detector { wants, find };
