//! The line reader of YAML and Spring config that the detectors share.
//!
//! This is not a YAML parser. It reads what Rumi's `flattenYaml` reads: block mappings and
//! sequences by their indent, one key and value on a line, with the key path joined by ".".
//! A flow list ("[a, b]") or a flow map ("{ a: b }") stays one value; a multi-line scalar and
//! anchors are not followed; a document is split by the caller at "---".

use super::address::{re, strip_quotes};
use regex::Regex;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub key: String,
    pub value: String,
    /// The line, from 1.
    pub line: usize,
}

static COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"\s+#.*$"));
static KV: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^([A-Za-z0-9_.$/-]+|"[^"]+"|'[^']+')\s*:(?:\s+(.*))?$"#));
static PROPERTY: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*([A-Za-z0-9_.\[\]-]+)\s*[=:]\s*(.*)$"));

fn indent_of(line: &str) -> usize {
    line.chars().count() - line.trim_start().chars().count()
}

/// The pairs of a YAML text with their key paths ("spec.rules.host") and lines.
pub fn flatten(text: &str) -> Vec<Entry> {
    let mut out = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    for (i, raw) in text.split('\n').enumerate() {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        let no_comment = COMMENT.replace(raw, "");
        let trimmed = no_comment.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = indent_of(&no_comment);
        let mut body = trimmed;
        let mut list = false;
        if let Some(rest) = body.strip_prefix("- ") {
            list = true;
            body = rest.trim();
        }
        let floor = indent + usize::from(list);
        while stack.last().is_some_and(|(at, _)| *at >= floor) {
            stack.pop();
        }
        let path: Vec<&str> = stack.iter().map(|(_, k)| k.as_str()).collect();
        if let Some(kv) = KV.captures(body) {
            let key = strip_quotes(&kv[1]);
            let value = strip_quotes(kv.get(2).map_or("", |m| m.as_str()).trim());
            let mut full = path.join(".");
            if !full.is_empty() {
                full.push('.');
            }
            full.push_str(&key);
            out.push(Entry { key: full, value: value.clone(), line: i + 1 });
            if value.is_empty() {
                stack.push((if list { indent + 2 } else { indent }, key));
            }
        } else if list {
            let mut full = path.join(".");
            if !full.is_empty() {
                full.push('.');
            }
            full.push('-');
            out.push(Entry { key: full, value: strip_quotes(body), line: i + 1 });
        }
    }
    out
}

/// The keys of a Spring config: `application.properties` or `application.yml`.
pub fn read_spring_config(path: &str, text: &str) -> Vec<Entry> {
    let lower = path.to_lowercase();
    if lower.ends_with(".yml") || lower.ends_with(".yaml") {
        return flatten(text);
    }
    let mut out = Vec::new();
    for (i, raw) in text.split('\n').enumerate() {
        let raw = raw.strip_suffix('\r').unwrap_or(raw);
        if raw.trim().starts_with('#') {
            continue;
        }
        if let Some(m) = PROPERTY.captures(raw) {
            out.push(Entry { key: m[1].to_owned(), value: m[2].trim().to_owned(), line: i + 1 });
        }
    }
    out
}

/// The first value of a key, or "".
pub fn value_of<'a>(entries: &'a [Entry], key: &str) -> &'a str {
    entries.iter().find(|e| e.key == key).map_or("", |e| e.value.as_str())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn flattens_mappings_and_lists() {
        let text = "a:\n  b: 1 # c\n  list:\n    - x\n    - name: y\n      url: \"z\"\n# no\nk: v\n";
        let got: Vec<(String, String, usize)> = flatten(text).into_iter().map(|e| (e.key, e.value, e.line)).collect();
        assert_eq!(
            got,
            vec![
                ("a".to_owned(), String::new(), 1),
                ("a.b".to_owned(), "1".to_owned(), 2),
                ("a.list".to_owned(), String::new(), 3),
                ("a.list.-".to_owned(), "x".to_owned(), 4),
                ("a.list.name".to_owned(), "y".to_owned(), 5),
                ("a.list.url".to_owned(), "z".to_owned(), 6),
                ("k".to_owned(), "v".to_owned(), 8),
            ]
        );
    }

    #[test]
    fn reads_properties() {
        let got = read_spring_config("application-uat.properties", "# c\nclients.orders.url=https://x.dev/orders\nkey: v\n");
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].key, "clients.orders.url");
        assert_eq!(got[0].value, "https://x.dev/orders");
        assert_eq!(got[0].line, 2);
        assert_eq!(value_of(&got, "key"), "v");
        assert_eq!(value_of(&got, "missing"), "");
    }
}
