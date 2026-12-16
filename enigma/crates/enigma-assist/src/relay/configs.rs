//! Config files of one environment:
//! - "config/production.json", "config/staging.yaml" (and the folders conf, configs, settings,
//!   env, envs, environments);
//! - "config.staging.json", "settings.prod.yaml", "appsettings.Production.json";
//! - the environment files of an Angular app: "environments/environment.prod.ts"
//!   ("environment.ts" alone is dev).
//!
//! The keys that hold an address ("apiUrl", "orders.baseUrl") with an http or https value. A
//! word of the keys ("staging.url") comes before the word of the file.

use super::address::{
    address_key, address_path, base_name, dir_name, is_http, json_strings, line_at, parse_json, re, read_address,
};
use super::normalize::env_word;
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::flatten;
use regex::Regex;
use std::sync::LazyLock;

pub const KIND: &str = "config file of an environment";
pub const ANGULAR_KIND: &str = "Angular environment file";

const DIRS: &[&str] = &["config", "configs", "conf", "settings", "env", "envs", "environments"];

static DATA: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.(?:json|ya?ml)$"));
static NAMED: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^(?:config|settings|appsettings)\.[A-Za-z0-9_-]+\.(?:json|ya?ml)$"));
static ANGULAR: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?:^|/)environments/environment(?:\.[A-Za-z0-9_-]+)?\.ts$"));
static EXT: LazyLock<Regex> = LazyLock::new(|| re(r"\.[^.]+$"));
static JSON_EXT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.json$"));
static ANGULAR_PAIR: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*(['"`])(https?://[^'"`]+)(['"`])"#)
});

/// The environment of the file name, without its extension.
fn file_env(path: &str) -> Option<String> {
    env_word(Some(&EXT.replace(base_name(path), "")))
}

fn wants(path: &str) -> bool {
    if ANGULAR.is_match(path) {
        return true;
    }
    if !DATA.is_match(path) {
        return false;
    }
    if NAMED.is_match(base_name(path)) {
        return file_env(path).is_some();
    }
    DIRS.contains(&base_name(dir_name(path)).to_lowercase().as_str()) && file_env(path).is_some()
}

/// The line of a key with this value: the first line that holds both.
fn line_of_pair(text: &str, key: &str, value: &str) -> usize {
    if let Some(i) = text.split('\n').position(|l| l.contains(key) && l.contains(value)) {
        return i + 1;
    }
    text.find(value).map_or(1, |at| line_at(text, at))
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let mut out: Vec<Candidate> = Vec::new();
    let mut add = |key: &str, value: &str, line: usize, kind: &'static str, env: &str| {
        if !is_http(value) {
            return;
        }
        let Some(address) = read_address(value, None) else { return };
        out.push(Candidate::new(env_word(Some(key)).unwrap_or_else(|| env.to_owned()), address, file, line, kind, 2));
    };
    if ANGULAR.is_match(&file.path) {
        // "environment.ts" is the default file of an Angular app: dev.
        let env = file_env(&file.path).unwrap_or_else(|| "development".to_owned());
        for (i, raw) in file.text.split('\n').enumerate() {
            for m in ANGULAR_PAIR.captures_iter(raw) {
                if m[2] == m[4] && address_key(&m[1]) {
                    add(&m[1], &m[3], i + 1, ANGULAR_KIND, &env);
                }
            }
        }
        return out;
    }
    let env = file_env(&file.path).unwrap_or_default();
    if JSON_EXT.is_match(&file.path) {
        if let Some(json) = parse_json(&file.text) {
            json_strings(&json, &mut |keys, value| {
                let path = keys.join(".");
                if !keys.is_empty() && address_path(&path) {
                    let last = keys.last().map_or("", String::as_str);
                    add(&path, value, line_of_pair(&file.text, last, value), KIND, &env);
                }
            });
        }
    } else {
        for e in flatten(&file.text) {
            if address_path(&e.key) {
                add(&e.key, &e.value, e.line, KIND, &env);
            }
        }
    }
    out
}

pub const DETECTOR: Detector = Detector { wants, find };
