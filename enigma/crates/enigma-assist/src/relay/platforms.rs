//! The config files of hosting platforms, when they write the deployed host:
//! - vercel.json: "alias" (the domains of production) and the http addresses that "rewrites"
//!   and "routes" send to (the API behind the site);
//! - netlify.toml: the http addresses of "[[redirects]]", and the address keys of
//!   "[context.<name>.environment]" for that context;
//! - serverless.yml: the custom domains ("custom.customDomain.domainName",
//!   "custom.domains.staging") with their base path, and the address keys of
//!   "provider.environment";
//! - fly.toml: "app = shop-api" is served at https://shop-api.fly.dev;
//! - app.yaml: the domains of an app spec ("domains: - domain: x") and the address keys of
//!   "env_variables".
//!
//! With no word for the environment, the place is prod.

use super::address::{
    Address, address_path, base_name, host_address, host_of, is_http, json_strings, line_of, parse_json, re,
    read_address,
};
use super::normalize::{env_word, first_env, host_word};
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::flatten;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

pub const VERCEL_KIND: &str = "Vercel config";
pub const NETLIFY_KIND: &str = "Netlify config";
pub const SERVERLESS_KIND: &str = "Serverless config";
pub const FLY_KIND: &str = "Fly config";
pub const APP_YAML_KIND: &str = "app.yaml";

static FLY: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^fly(?:\.[A-Za-z0-9_-]+)?\.toml$"));
static SERVERLESS: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^serverless(?:\.[A-Za-z0-9_-]+)?\.ya?ml$"));
static APP_YAML: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^app\.ya?ml$"));
static FLY_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^fly\.?|\.?toml$"));
static TABLE_HEAD: LazyLock<Regex> = LazyLock::new(|| re(r"^\[\[?\s*([^\]]+?)\s*\]\]?$"));
static TOML_KV: LazyLock<Regex> = LazyLock::new(|| re(r#"^["']?([A-Za-z0-9_.-]+)["']?\s*=\s*(.+)$"#));
static COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"\s+#.*$"));
static CONTEXT: LazyLock<Regex> = LazyLock::new(|| re(r"^context\.([A-Za-z0-9_-]+)\.environment$"));
static STAGE: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^\$\{[^,}]+,\s*['"]?([A-Za-z0-9_-]+)['"]?\s*\}$"#));
static DOMAIN_KEY: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(?:domainName|domain|host|hostname)$"));
static DOMAIN_LIST: LazyLock<Regex> = LazyLock::new(|| re(r"\.domains\.[A-Za-z0-9_-]+$"));
static SLS_PREFIX: LazyLock<Regex> = LazyLock::new(|| re(r"^custom\.|^provider\."));
static APP_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[a-z0-9-]+$"));
static LEADING_SLASHES: LazyLock<Regex> = LazyLock::new(|| re(r"^/+"));

/// One candidate. With no word for the environment (None) and none in the host, it is prod,
/// one step less sure. An empty word gives no default.
fn place(
    file: &PlaceFile,
    address: Address,
    line: usize,
    kind: &'static str,
    word: Option<String>,
    sure: u8,
) -> Candidate {
    let env = word.or_else(|| host_word(host_of(&address.origin)));
    let confidence = if env.as_deref().is_some_and(|e| !e.is_empty()) { sure } else { 1 };
    Candidate::new(env.unwrap_or_else(|| "production".to_owned()), address, file, line, kind, confidence)
}

fn vercel(file: &PlaceFile) -> Vec<Candidate> {
    let Some(Value::Object(json)) = parse_json(&file.text) else { return Vec::new() };
    let mut out: Vec<Candidate> = Vec::new();
    let aliases: Vec<&Value> = match json.get("alias") {
        Some(Value::String(_)) => json.get("alias").into_iter().collect(),
        Some(Value::Array(list)) => list.iter().collect(),
        _ => Vec::new(),
    };
    for a in aliases.into_iter().filter_map(Value::as_str) {
        if let Some(address) = host_address(a, "https") {
            out.push(place(file, address, line_of(&file.text, a, 0), VERCEL_KIND, Some("production".to_owned()), 2));
        }
    }
    for list in ["rewrites", "routes"] {
        let Some(list) = json.get(list) else { continue };
        json_strings(list, &mut |keys, value| {
            let last = keys.last().map_or("", String::as_str);
            if (last != "destination" && last != "dest") || !is_http(value) {
                return;
            }
            if let Some(address) = read_address(value, None) {
                out.push(place(file, address, line_of(&file.text, value, 0), VERCEL_KIND, None, 2));
            }
        });
    }
    out
}

struct TomlLine {
    table: String,
    key: String,
    value: String,
    line: usize,
}

/// The lines of a TOML file with the table that holds each one.
fn toml_lines(text: &str) -> Vec<TomlLine> {
    let mut out = Vec::new();
    let mut table = String::new();
    for (i, raw) in text.split('\n').enumerate() {
        let line = raw.trim();
        if let Some(head) = TABLE_HEAD.captures(line) {
            table = head[1].replace(['"', '\''], "");
            continue;
        }
        let Some(kv) = TOML_KV.captures(line) else { continue };
        let value = COMMENT.replace(&kv[2], "").trim().to_owned();
        let quoted = value
            .chars()
            .next()
            .filter(|q| matches!(q, '"' | '\'') && value.len() >= 2 && value.ends_with(*q))
            .map(|_| value[1..value.len() - 1].to_owned());
        out.push(TomlLine { table: table.clone(), key: kv[1].to_owned(), value: quoted.unwrap_or(value), line: i + 1 });
    }
    out
}

fn netlify(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    for l in toml_lines(&file.text) {
        if l.table == "redirects" && l.key == "to" && is_http(&l.value) {
            if let Some(address) = read_address(&l.value, None) {
                out.push(place(file, address, l.line, NETLIFY_KIND, None, 2));
            }
            continue;
        }
        let ctx = CONTEXT.captures(&l.table).map(|m| m[1].to_owned());
        if (ctx.is_some() || l.table == "build.environment") && address_path(&l.key) && is_http(&l.value) {
            let Some(address) = read_address(&l.value, None) else { continue };
            // A context with no word ("deploy-preview", a branch) is not prod: only the host can tell.
            let word = first_env(&[Some(&l.key), ctx.as_deref()]).or_else(|| match ctx.as_deref() {
                Some(c) if c != "production" => Some(String::new()),
                _ => None,
            });
            out.push(place(file, address, l.line, NETLIFY_KIND, word, 2));
        }
    }
    out
}

fn serverless(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    let entries = flatten(&file.text);
    let stage_raw = entries.iter().find(|e| e.key == "provider.stage").map_or("", |e| e.value.as_str());
    // "${opt:stage, 'dev'}" gives its default.
    let stage = STAGE.captures(stage_raw).map_or(stage_raw.to_owned(), |m| m[1].to_owned());
    for e in &entries {
        let custom = e.key.starts_with("custom.");
        let last = e.key.rfind('.').map_or(e.key.as_str(), |i| &e.key[i + 1..]);
        let domain_key = custom && DOMAIN_KEY.is_match(last);
        let env_key = e.key.starts_with("provider.environment.") && address_path(&e.key);
        let domain_list = custom && DOMAIN_LIST.is_match(&e.key);
        if !domain_key && !env_key && !domain_list {
            continue;
        }
        let address = if is_http(&e.value) {
            read_address(&e.value, None)
        } else if domain_key || domain_list {
            host_address(&e.value, "https")
        } else {
            None
        };
        let Some(address) = address else { continue };
        let parent = e.key.rfind('.').map_or("", |i| &e.key[..i]);
        let base = entries.iter().find(|x| x.key == format!("{parent}.basePath")).map(|x| x.value.as_str());
        let base_path = base.filter(|b| !b.is_empty()).map(|b| format!("/{}", LEADING_SLASHES.replace(b, "")));
        let with_base = match (&base_path, &address.base_path) {
            (Some(bp), None) => Address { origin: address.origin.clone(), base_path: Some(bp.clone()) },
            _ => address,
        };
        let word = first_env(&[Some(&SLS_PREFIX.replace(&e.key, ""))]).or_else(|| env_word(Some(&stage)));
        out.push(place(file, with_base, e.line, SERVERLESS_KIND, word, 2));
    }
    out
}

fn fly(file: &PlaceFile) -> Vec<Candidate> {
    let lines = toml_lines(&file.text);
    let Some(app) = lines.iter().find(|l| l.table.is_empty() && l.key == "app") else { return Vec::new() };
    if !APP_NAME.is_match(&app.value) {
        return Vec::new();
    }
    let Some(address) = host_address(&format!("{}.fly.dev", app.value.to_lowercase()), "https") else {
        return Vec::new();
    };
    let name = FLY_NAME.replace_all(base_name(&file.path), "");
    let word = first_env(&[Some(&app.value), Some(&name)]);
    vec![place(file, address, app.line, FLY_KIND, word, 2)]
}

fn app_yaml(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    for e in flatten(&file.text) {
        if e.key == "domains.domain" || e.key == "domains.-" {
            if let Some(address) = host_address(&e.value, "https") {
                out.push(place(file, address, e.line, APP_YAML_KIND, None, 2));
            }
        } else if e.key.starts_with("env_variables.") && address_path(&e.key) && is_http(&e.value)
            && let Some(address) = read_address(&e.value, None) {
                out.push(place(file, address, e.line, APP_YAML_KIND, env_word(Some(&e.key)), 2));
            }
    }
    out
}

fn wants(path: &str) -> bool {
    let name = base_name(path);
    name == "vercel.json" || name == "netlify.toml" || SERVERLESS.is_match(name) || FLY.is_match(name) || APP_YAML.is_match(name)
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let name = base_name(&file.path);
    if name == "vercel.json" {
        vercel(file)
    } else if name == "netlify.toml" {
        netlify(file)
    } else if SERVERLESS.is_match(name) {
        serverless(file)
    } else if FLY.is_match(name) {
        fly(file)
    } else {
        app_yaml(file)
    }
}

pub const DETECTOR: Detector = Detector { wants, find };
