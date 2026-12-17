//! The environment files that API clients export. They are found by their shape, not by the
//! name of a tool:
//! - JSON: an object with a "name" and a list of pairs ("values", "variables", "variable" or
//!   "data") where each pair has a "key" (or a "name") and a "value"; or a "data" object of
//!   keys and values; or a list of such objects;
//! - text: a "vars { key: value }" block (in an "environments" folder).
//!
//! Only the keys that hold an address (baseUrl, host, apiUrl) with an http or https value
//! count. A pair marked as secret never counts. The environment comes from the name of the
//! set ("Staging"), or else from the file name.

use super::address::{address_key, base_name, dir_name, is_http, line_at, parse_json, re, read_address, secret_key};
use super::normalize::{env_word, first_env};
use super::types::{Candidate, Detector, PlaceFile};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

pub const KIND: &str = "environment of an API client";

const PAIR_LISTS: [&str; 4] = ["values", "variables", "variable", "data"];

static JSON_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)env|collection"));
static JSON_EXT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.json$"));
static BRU_EXT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.bru$"));
static ENV_DIR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(?:^|/)(?:environments|envs?)$"));
static EXT: LazyLock<Regex> = LazyLock::new(|| re(r"\.[^.]+$"));
static VARS_OPEN: LazyLock<Regex> = LazyLock::new(|| re(r"^vars\s*\{$"));
static VARS_PAIR: LazyLock<Regex> = LazyLock::new(|| re(r"^~?([A-Za-z0-9_.-]+)\s*:\s*(.*)$"));

fn wants(path: &str) -> bool {
    let name = base_name(path);
    let in_env_dir = ENV_DIR.is_match(dir_name(path));
    if JSON_EXT.is_match(name) {
        return JSON_NAME.is_match(name) || in_env_dir;
    }
    in_env_dir && BRU_EXT.is_match(name)
}

struct Pair {
    key: String,
    value: String,
}

/// The pairs of an object, when it has the shape of an environment.
fn pairs_of(o: &Map<String, Value>) -> Vec<Pair> {
    let mut out = Vec::new();
    for field in PAIR_LISTS {
        match o.get(field) {
            Some(Value::Array(list)) => {
                for p in list {
                    let Some(r) = p.as_object() else { continue };
                    let key = r.get("key").and_then(Value::as_str).or_else(|| r.get("name").and_then(Value::as_str));
                    let (Some(key), Some(value)) = (key, r.get("value").and_then(Value::as_str)) else { continue };
                    let secret = r.get("type").and_then(Value::as_str) == Some("secret")
                        || r.get("secret") == Some(&Value::Bool(true))
                        || r.get("sensitive") == Some(&Value::Bool(true));
                    if !secret {
                        out.push(Pair { key: key.to_owned(), value: value.to_owned() });
                    }
                }
            }
            Some(Value::Object(map)) if field == "data" => {
                for (key, value) in map {
                    if let Some(v) = value.as_str() {
                        out.push(Pair { key: key.clone(), value: v.to_owned() });
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// The environments of a JSON value: objects with pairs, at most 4 levels down.
fn sets(value: &Value, depth: usize, out: &mut Vec<(String, Vec<Pair>)>) {
    if depth > 4 || out.len() > 200 {
        return;
    }
    match value {
        Value::Array(list) => {
            for v in list {
                sets(v, depth + 1, out);
            }
        }
        Value::Object(o) => {
            let pairs = pairs_of(o);
            if !pairs.is_empty() {
                out.push((o.get("name").and_then(Value::as_str).unwrap_or("").to_owned(), pairs));
            }
            for (k, v) in o {
                if !PAIR_LISTS.contains(&k.as_str()) && (v.is_object() || v.is_array()) {
                    sets(v, depth + 1, out);
                }
            }
        }
        _ => {}
    }
}

/// The pairs of a "vars { key: value }" block.
fn text_pairs(text: &str) -> Vec<(Pair, usize)> {
    let mut out = Vec::new();
    let mut inside = false;
    for (i, raw) in text.split('\n').enumerate() {
        let line = raw.trim();
        if VARS_OPEN.is_match(line) {
            inside = true;
        } else if line == "}" {
            inside = false;
        } else if inside
            && let Some(m) = VARS_PAIR.captures(line) {
                out.push((Pair { key: m[1].to_owned(), value: m[2].trim().to_owned() }, i + 1));
            }
    }
    out
}

/// The line of a pair: the first line after the key that holds the value.
fn line_of_pair(text: &str, pair: &Pair) -> usize {
    let at = text.find(&format!("\"{}\"", pair.key)).unwrap_or(0);
    match text.get(at..).and_then(|t| t.find(&pair.value)) {
        Some(v) => line_at(text, at + v),
        None => 1,
    }
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let file_word = env_word(Some(&EXT.replace(base_name(&file.path), "")));
    let mut out: Vec<Candidate> = Vec::new();
    let mut add = |pair: &Pair, line: usize, set_name: &str| {
        if !address_key(&pair.key) || secret_key(&pair.key) || !is_http(&pair.value) {
            return;
        }
        let Some(address) = read_address(&pair.value, None) else { return };
        let env = first_env(&[Some(set_name), Some(&pair.key)]).or_else(|| file_word.clone()).unwrap_or_default();
        out.push(Candidate::new(env, address, file, line, KIND, 2));
    };
    if BRU_EXT.is_match(&file.path) {
        for (p, line) in text_pairs(&file.text) {
            add(&p, line, "");
        }
        return out;
    }
    let mut found = Vec::new();
    if let Some(json) = parse_json(&file.text) {
        sets(&json, 0, &mut found);
    }
    for (name, pairs) in &found {
        for p in pairs {
            add(p, line_of_pair(&file.text, p), name);
        }
    }
    out
}

pub const DETECTOR: Detector = Detector { wants, find };
