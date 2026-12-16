//! API descriptions (OpenAPI 3 and Swagger 2, YAML or JSON):
//! - OpenAPI 3: each entry of the top "servers" list. Its description names the environment
//!   ("Staging server"). A variable in the url ("https://{env}.shop.dev") takes each value of
//!   its enum, or its default.
//! - Swagger 2: "schemes", "host" and "basePath".
//!
//! A relative url ("/v2") is not a place. With no word for the environment, the place is prod,
//! one step less sure.

use super::address::{base_name, dir_name, host_of, key_words, line_of, parse_json, re, read_address, strip_quotes};
use super::normalize::{env_word, first_env, host_word};
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::{flatten, value_of};
use regex::Regex;
use serde_json::{Map, Value};
use std::sync::LazyLock;

pub const KIND: &str = "servers in the API description";

static DATA: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.(?:ya?ml|json)$"));
static EXT: LazyLock<Regex> = LazyLock::new(|| re(r"\.[^.]+$"));
static SERVERS_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^servers:\s*$"));
static SKIP_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(?:#|$)"));
static DASH_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*-\s"));
static VARIABLE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^variables\.([A-Za-z0-9_-]+)\.(default|enum)(?:\.-)?$"));
/// The version key at the top of a YAML description.
static HEAD: LazyLock<Regex> =
    LazyLock::new(|| re(r#"(?m)^["']?(openapi|swagger)["']?\s*:"#));

const NAME_WORDS: &[&str] = &["openapi", "swagger", "oas", "api", "apis", "spec", "specs"];

#[derive(Default)]
struct Variable {
    default: Option<String>,
    values: Option<Vec<String>>,
}

struct Server {
    url: String,
    description: String,
    variables: Vec<(String, Variable)>,
    line: usize,
}

fn wants(path: &str) -> bool {
    if !DATA.is_match(path) {
        return false;
    }
    let stem = EXT.replace(base_name(path), "").into_owned();
    key_words(&stem).iter().chain(key_words(dir_name(path)).iter()).any(|w| NAME_WORDS.contains(&w.as_str()))
}

fn indent(line: &str) -> usize {
    line.chars().count() - line.trim_start().chars().count()
}

fn slot<'a>(variables: &'a mut Vec<(String, Variable)>, name: &str) -> &'a mut Variable {
    let at = match variables.iter().position(|(n, _)| n == name) {
        Some(i) => i,
        None => {
            variables.push((name.to_owned(), Variable::default()));
            variables.len() - 1
        }
    };
    &mut variables[at].1
}

/// The servers of a YAML description: the items of the top "servers" list.
fn yaml_servers(text: &str) -> Vec<Server> {
    let lines: Vec<&str> = text.split('\n').collect();
    let Some(start) = lines.iter().position(|l| SERVERS_LINE.is_match(l)) else { return Vec::new() };
    struct Item {
        lines: Vec<String>,
        first: usize,
    }
    let mut items: Vec<Item> = Vec::new();
    // The indent of the dashes of the list; a deeper dash is a list inside an item.
    let mut dash: Option<usize> = None;
    for (i, line) in lines.iter().enumerate().skip(start + 1) {
        if SKIP_LINE.is_match(line) {
            continue;
        }
        let top = line.chars().next().is_some_and(|c| !c.is_whitespace());
        if top && !line.starts_with('-') {
            break;
        }
        if DASH_LINE.is_match(line) && dash.is_none_or(|d| indent(line) <= d) {
            if dash.is_none() {
                dash = Some(indent(line));
            }
            items.push(Item { lines: vec![line.replacen('-', " ", 1)], first: i + 1 });
        } else if let Some(last) = items.last_mut() {
            last.lines.push((*line).to_owned());
        }
    }
    items
        .into_iter()
        .map(|item| {
            let entries = flatten(&item.lines.join("\n"));
            let mut variables: Vec<(String, Variable)> = Vec::new();
            for e in &entries {
                let Some(v) = VARIABLE.captures(&e.key) else { continue };
                let s = slot(&mut variables, &v[1]);
                if &v[2] == "default" {
                    s.default = Some(e.value.clone());
                } else if e.value.starts_with('[') {
                    let inner = e.value.strip_prefix('[').unwrap_or(&e.value);
                    let inner = inner.strip_suffix(']').unwrap_or(inner);
                    s.values = Some(inner.split(',').map(|x| strip_quotes(x.trim())).collect());
                } else if !e.value.is_empty() {
                    s.values.get_or_insert_with(Vec::new).push(e.value.clone());
                }
            }
            let url = entries.iter().find(|e| e.key == "url");
            Server {
                url: url.map(|u| u.value.clone()).unwrap_or_default(),
                description: value_of(&entries, "description").to_owned(),
                variables,
                line: url.map_or(item.first, |u| item.first + u.line - 1),
            }
        })
        .collect()
}

/// The servers of a JSON description.
fn json_servers(text: &str, json: &Map<String, Value>) -> Vec<Server> {
    let Some(list) = json.get("servers").and_then(Value::as_array) else { return Vec::new() };
    list.iter()
        .filter_map(|s| {
            let o = s.as_object()?;
            let url = o.get("url")?.as_str()?.to_owned();
            let mut variables: Vec<(String, Variable)> = Vec::new();
            if let Some(vars) = o.get("variables").and_then(Value::as_object) {
                for (name, v) in vars {
                    variables.push((
                        name.clone(),
                        Variable {
                            default: v.get("default").and_then(Value::as_str).map(str::to_owned),
                            values: v.get("enum").and_then(Value::as_array).map(|a| {
                                a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()
                            }),
                        },
                    ));
                }
            }
            Some(Server {
                description: o.get("description").and_then(Value::as_str).unwrap_or("").to_owned(),
                line: line_of(text, &format!("\"{url}\""), 0),
                url,
                variables,
            })
        })
        .collect()
}

/// Each url of a server, with the values of its variables: at most 12.
fn expand(server: &Server) -> Vec<(String, Option<String>)> {
    let mut out: Vec<(String, Option<String>)> = vec![(server.url.clone(), None)];
    for (name, v) in &server.variables {
        let marker = format!("{{{name}}}");
        if !server.url.contains(&marker) {
            continue;
        }
        let values: Vec<String> = match (&v.values, &v.default) {
            (Some(list), _) if !list.is_empty() => list.clone(),
            (_, Some(d)) => vec![d.clone()],
            _ => Vec::new(),
        };
        if values.is_empty() {
            continue;
        }
        out = out
            .iter()
            .flat_map(|(url, word)| {
                values.iter().map(|value| (url.replace(&marker, value), word.clone().or_else(|| env_word(Some(value)))))
            })
            .collect();
        out.truncate(12);
    }
    out
}

/// "openapi", "swagger", or None for a file that is not an API description.
fn version_of(text: &str, json: Option<&Map<String, Value>>) -> Option<&'static str> {
    if let Some(j) = json {
        if j.get("swagger").is_some_and(Value::is_string) {
            return Some("swagger");
        }
        return if j.get("openapi").is_some_and(Value::is_string) { Some("openapi") } else { None };
    }
    HEAD.captures(text).map(|m| if &m[1] == "swagger" { "swagger" } else { "openapi" })
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let is_json = file.path.to_lowercase().ends_with(".json");
    let parsed = if is_json { parse_json(&file.text) } else { None };
    let json = match &parsed {
        Some(Value::Object(map)) => Some(map),
        _ if is_json => return Vec::new(),
        _ => None,
    };
    let Some(version) = version_of(&file.text, json) else { return Vec::new() };
    let mut out = Vec::new();
    let mut push = |url: &str, word: Option<String>, line: usize| {
        let Some(address) = read_address(url, None) else { return };
        let env = word
            .or_else(|| host_word(host_of(&address.origin)))
            .or_else(|| first_env(&[Some(dir_name(&file.path))]));
        let confidence = if env.is_some() { 3 } else { 2 };
        out.push(Candidate::new(env.unwrap_or_else(|| "production".to_owned()), address, file, line, KIND, confidence));
    };
    if version == "swagger" {
        let entries = if json.is_none() { flatten(&file.text) } else { Vec::new() };
        let top = |key: &str| -> String {
            match json {
                Some(j) => j.get(key).and_then(Value::as_str).unwrap_or("").to_owned(),
                None => value_of(&entries, key).to_owned(),
            }
        };
        let host = top("host");
        if host.is_empty() {
            return Vec::new();
        }
        let schemes = match json {
            Some(j) => j
                .get("schemes")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" "))
                .unwrap_or_default(),
            None => entries
                .iter()
                .filter(|e| e.key == "schemes.-" || e.key == "schemes")
                .map(|e| e.value.as_str())
                .collect::<Vec<_>>()
                .join(" "),
        };
        let scheme = if schemes.contains("https") || !schemes.contains("http") { "https" } else { "http" };
        let line = line_of(&file.text, &host, 0);
        push(&format!("{scheme}://{host}{}", top("basePath")), None, line);
        return out;
    }
    let servers = match json {
        Some(j) => json_servers(&file.text, j),
        None => yaml_servers(&file.text),
    };
    for s in &servers {
        for (url, word) in expand(s) {
            push(&url, env_word(Some(&s.description)).or(word), s.line);
        }
    }
    out
}

pub const DETECTOR: Detector = Detector { wants, find };
