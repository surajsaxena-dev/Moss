//! Spring config: "application-staging.yml", "application-prod.properties". The keys that hold
//! an address ("orders.url", "payments.base-url", "search.host") with an http or https value. A
//! value "${API_URL:https://...}" gives its default.
//!
//! One "application.yml" can hold many profiles, as documents split by "---" with
//! "spring.config.activate.on-profile" (or the older "spring.profiles"). Each document with a
//! profile counts; a document with no profile does not.

use super::address::{address_path, base_name, is_http, re, read_address, strip_quotes};
use super::normalize::env_word;
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::read_spring_config;
use regex::Regex;
use std::sync::LazyLock;

pub const KIND: &str = "Spring profile";

static NAME: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(?:application|bootstrap)(?:-([A-Za-z0-9_-]+))?\.(?:properties|ya?ml)$"));
static MARK: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:---|#---)\s*$"));
static DEFAULT: LazyLock<Regex> = LazyLock::new(|| re(r"^\$\{[A-Za-z0-9_.-]+:(.+)\}$"));

/// The documents of a file, each with the number of its first line.
fn documents(text: &str) -> Vec<(String, usize)> {
    let mut out = Vec::new();
    let mut lines: Vec<&str> = Vec::new();
    let mut first = 1;
    for (i, line) in text.split('\n').enumerate() {
        if MARK.is_match(line) {
            out.push((lines.join("\n"), first));
            lines.clear();
            first = i + 2;
        } else {
            lines.push(line);
        }
    }
    out.push((lines.join("\n"), first));
    out
}

/// "https://x" from "${API_URL:https://x}", the value itself otherwise.
fn with_default(value: &str) -> String {
    match DEFAULT.captures(value.trim()) {
        Some(m) => m[1].to_owned(),
        None => value.to_owned(),
    }
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let Some(m) = NAME.captures(base_name(&file.path)) else { return Vec::new() };
    let file_profile = m.get(1).map_or("", |g| g.as_str()).to_owned();
    let mut out = Vec::new();
    for (text, first) in documents(&file.text) {
        let entries = read_spring_config(&file.path, &text);
        let profile = entries
            .iter()
            .find(|e| e.key == "spring.config.activate.on-profile" || e.key == "spring.profiles")
            .map_or(file_profile.clone(), |e| strip_quotes(&e.value));
        if profile.is_empty() {
            continue;
        }
        for e in &entries {
            if !address_path(&e.key) {
                continue;
            }
            let value = with_default(&strip_quotes(&e.value));
            if !is_http(&value) {
                continue;
            }
            let Some(address) = read_address(&value, None) else { continue };
            let env = env_word(Some(&e.key)).or_else(|| env_word(Some(&profile))).unwrap_or_else(|| profile.clone());
            out.push(Candidate::new(env, address, file, first + e.line - 1, KIND, 2));
        }
    }
    out
}

fn wants(path: &str) -> bool {
    NAME.is_match(base_name(path))
}

pub const DETECTOR: Detector = Detector { wants, find };
