//! Web addresses and the keys that hold them.
//!
//! An address keeps only its scheme, its host, its port and a short base path. The user name,
//! the password, the query and the fragment never stay. A part of the path that looks like a
//! key or an id ends the base path, so a token in a path does not stay either.

use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

/// A pattern that is fixed in the code. It compiles, or the tests fail.
pub(super) fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern compiles")
}

/// A part of a base path: a version ("v2", "v1beta1"), a short number or a plain word.
static SEGMENT: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^(?:v[0-9]+(?:\.[0-9]+)*(?:[a-z]+[0-9]*)?|[0-9]{1,3}|[a-z][a-z._~-]{0,31})$"));

/// A host is a name or [an IPv6 address], with a port of digits: "user:password" is not one.
static HOST_PARTS: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(\[[0-9a-f:.]+\]|[^:\[\]]+)(?::([0-9]{1,5}))?$"));

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Address {
    pub origin: String,
    pub base_path: Option<String>,
}

/// True when `text` starts with `prefix`, with no regard to the case of ASCII letters.
pub fn starts_with_ci(text: &str, prefix: &str) -> bool {
    text.len() >= prefix.len() && text.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

/// The text without the quotes around it.
pub fn unquote(text: &str) -> String {
    let t = text.trim();
    if t.len() > 1
        && let Some(q) = t.chars().next().filter(|c| matches!(c, '"' | '\'' | '`'))
            && t.ends_with(q) {
                return t[1..t.len() - 1].trim().to_owned();
            }
    t.to_owned()
}

/// "/v2" from "/v2/orders?x=1": at most four plain parts. None when nothing stays.
pub fn clean_path(path: &str, max: usize) -> Option<String> {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split('/') {
        if part.is_empty() {
            continue;
        }
        if out.len() >= max || !SEGMENT.is_match(part) {
            break;
        }
        out.push(part);
    }
    if out.is_empty() { None } else { Some(format!("/{}", out.join("/"))) }
}

/// The scheme (lower case), the authority and the path of an http or https address.
/// The query and the fragment stay out.
fn split_address(text: &str) -> Option<(&'static str, &str, &str, &str)> {
    let (scheme, rest) = if starts_with_ci(text, "https://") {
        ("https", &text[8..])
    } else if starts_with_ci(text, "http://") {
        ("http", &text[7..])
    } else {
        return None;
    };
    let auth_end = rest
        .char_indices()
        .find(|(_, c)| matches!(c, '/' | '?' | '#' | '\\') || c.is_whitespace())
        .map_or(rest.len(), |(i, _)| i);
    let (authority, after) = rest.split_at(auth_end);
    let path_end = after.char_indices().find(|(_, c)| matches!(c, '?' | '#') || c.is_whitespace()).map_or(after.len(), |(i, _)| i);
    Some((scheme, authority, &after[..path_end], after))
}

/// Read an http or https address. The result has the origin and the base path, and nothing
/// else of the text. None for any other text.
pub fn read_address(raw: &str, max_parts: Option<usize>) -> Option<Address> {
    let text = unquote(raw);
    let (scheme, authority, path, rest) = split_address(&text)?;
    // A password with a raw "/", "?" or "#" ends the authority too soon. Then the "@" comes
    // later, and the end of the authority is a part of the password, not a host: drop the text.
    if rest.contains('@') && (authority.contains(':') || authority.contains('@') || !rest.starts_with('/')) {
        return None;
    }
    // The user name and the password come before the last "@" of the authority.
    let after_at = authority.rfind('@').map_or(authority, |i| &authority[i + 1..]);
    let mut host = after_at.to_lowercase();
    let parts = HOST_PARTS.captures(&host)?;
    if parts.get(2).is_some_and(|p| p.as_str().parse::<u32>().is_ok_and(|n| n > 65535)) {
        return None;
    }
    if ((scheme == "https" && host.ends_with(":443")) || (scheme == "http" && host.ends_with(":80")))
        && let Some(i) = host.rfind(':') {
            host.truncate(i);
        }
    let base_path = clean_path(path, max_parts.unwrap_or(4));
    Some(Address { origin: format!("{scheme}://{host}"), base_path })
}

/// An address from a host name with no scheme: "api.shop.dev" or "api.shop.dev/v2".
pub fn host_address(host: &str, scheme: &str) -> Option<Address> {
    let unquoted = unquote(host);
    let h = unquoted.strip_suffix('.').unwrap_or(&unquoted);
    if h.is_empty() {
        return None;
    }
    if has_scheme(h) {
        return read_address(h, None);
    }
    read_address(&format!("{scheme}://{h}"), None)
}

/// `^[a-z][a-z0-9+.-]*://` (any case).
fn has_scheme(text: &str) -> bool {
    let mut chars = text.char_indices();
    match chars.next() {
        Some((_, c)) if c.is_ascii_alphabetic() => {}
        _ => return false,
    }
    for (i, c) in chars {
        if c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-') {
            continue;
        }
        return text[i..].starts_with("://");
    }
    false
}

/// The host of an origin, with its port: "staging.shop.dev:8443".
pub fn host_of(origin: &str) -> &str {
    origin.find("://").map_or(origin, |at| &origin[at + 3..])
}

/// True for a text that is an http or https address.
pub fn is_http(text: &str) -> bool {
    starts_with_ci(&unquote(text), "http://") || starts_with_ci(&unquote(text), "https://")
}

static CAMEL_1: LazyLock<Regex> = LazyLock::new(|| re(r"([a-z0-9])([A-Z])"));
static CAMEL_2: LazyLock<Regex> = LazyLock::new(|| re(r"([A-Z])([A-Z][a-z])"));

/// The words of a name: "STAGING_API_URL", "stagingApiUrl" and "staging-api.url" give staging, api, url.
pub fn key_words(name: &str) -> Vec<String> {
    let spaced = CAMEL_1.replace_all(name, "$1 $2");
    let spaced = CAMEL_2.replace_all(&spaced, "$1 $2");
    spaced
        .to_lowercase()
        .split(|c: char| !(c.is_ascii_lowercase() || c.is_ascii_digit()))
        .filter(|w| !w.is_empty())
        .map(str::to_owned)
        .collect()
}

/// Words of a key that holds a secret. Its value never leaves, even when it is an address.
const SECRET_WORDS: &[&str] = &[
    "key", "keys", "apikey", "secret", "secrets", "token", "tokens", "password", "passwd", "pass", "pwd",
    "credential", "credentials", "private", "salt", "cookie", "session", "signature", "signing", "webhook",
    "hook", "dsn",
];

/// Words of a key that holds the address of a data store or a tool, not of an API.
const STORE_WORDS: &[&str] = &[
    "db", "database", "datasource", "jdbc", "redis", "mongo", "mongodb", "postgres", "postgresql", "mysql", "kafka",
    "rabbitmq", "amqp", "smtp", "mail", "sentry", "bucket", "s3", "image", "registry", "repository",
];

/// True for a key name that holds a secret.
pub fn secret_key(name: &str) -> bool {
    key_words(name).iter().any(|w| SECRET_WORDS.contains(&w.as_str()))
}

/// True for a key name that holds the address of a data store or a tool.
pub fn store_key(name: &str) -> bool {
    key_words(name).iter().any(|w| STORE_WORDS.contains(&w.as_str()))
}

/// True for a key that names a web address: API_URL, baseUrl, orders.base-url, ORDERS_HOST,
/// SERVICE_ENDPOINT. A key that names a secret or a data store is never one.
pub fn address_key(name: &str) -> bool {
    let lower = name.to_lowercase();
    if !["url", "uri", "host", "endpoint", "base", "api"].iter().any(|w| lower.contains(w)) {
        return false;
    }
    !secret_key(name) && !store_key(name)
}

static INDEX_END: LazyLock<Regex> = LazyLock::new(|| re(r"\[[0-9]+\]$"));

/// True for a key path ("clients.orders.base-url") whose last key names an address, and where
/// no key names a secret or a data store.
pub fn address_path(path: &str) -> bool {
    let last = path.rfind('.').map_or(path, |i| &path[i + 1..]);
    let last = INDEX_END.replace(last, "");
    address_key(&last) && !secret_key(path) && !store_key(path)
}

/// The line (from 1) of a byte offset in a text.
pub fn line_at(text: &str, offset: usize) -> usize {
    let end = offset.min(text.len());
    1 + text.as_bytes()[..end].iter().filter(|b| **b == b'\n').count()
}

/// The line of the first place where a text holds a value, from an offset. 1 when it is not there.
pub fn line_of(text: &str, value: &str, from: usize) -> usize {
    if value.is_empty() {
        return 1;
    }
    let tail = text.get(from..).unwrap_or("");
    tail.find(value).map_or(1, |at| line_at(text, from + at))
}

/// The last part of a path: "values-staging.yaml" from "deploy/values-staging.yaml".
pub fn base_name(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}

/// The folder of a path: "deploy" from "deploy/values-staging.yaml".
pub fn dir_name(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// The string values of a JSON value, with their key paths. At most 20,000.
pub fn json_strings(value: &Value, visit: &mut dyn FnMut(&[String], &str)) {
    let mut left = 20_000usize;
    walk(value, visit, &mut Vec::new(), &mut left);
}

fn walk(value: &Value, visit: &mut dyn FnMut(&[String], &str), keys: &mut Vec<String>, left: &mut usize) {
    if *left == 0 || keys.len() > 12 {
        return;
    }
    match value {
        Value::String(s) => {
            *left -= 1;
            visit(keys, s);
        }
        Value::Array(items) => {
            for item in items {
                walk(item, visit, keys, left);
            }
        }
        Value::Object(map) => {
            for (k, v) in map {
                keys.push(k.clone());
                walk(v, visit, keys, left);
                keys.pop();
            }
        }
        _ => {}
    }
}

/// Parse JSON, or None.
pub fn parse_json(text: &str) -> Option<Value> {
    serde_json::from_str(text).ok()
}

/// A text without one quote at its start and one at its end (`replace(/^["']|["']$/g, '')`).
pub fn strip_quotes(text: &str) -> String {
    let t = text.strip_prefix(['"', '\'']).unwrap_or(text);
    t.strip_suffix(['"', '\'']).unwrap_or(t).to_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn addr(raw: &str) -> Option<(String, Option<String>)> {
        read_address(raw, None).map(|a| (a.origin, a.base_path))
    }

    #[test]
    fn keeps_only_origin_and_plain_base_path() {
        assert_eq!(addr("https://staging.shop.dev:99999/v2"), None);
        assert_eq!(addr("https://[::1]:8443/v1"), Some(("https://[::1]:8443".into(), Some("/v1".into()))));
        assert_eq!(
            addr("https://a:b@staging.shop.dev:443/v1/x?y=1#z"),
            Some(("https://staging.shop.dev".into(), Some("/v1/x".into())))
        );
        assert_eq!(
            addr("https://api.shop.dev/v1/4f9a8c7d2e1b0a93/orders"),
            Some(("https://api.shop.dev".into(), Some("/v1".into())))
        );
        assert_eq!(addr("ftp://files.shop.dev"), None);
        assert_eq!(addr("\"http://Localhost:80/\""), Some(("http://localhost".into(), None)));
    }

    #[test]
    fn drops_a_password_that_ends_the_host_too_soon() {
        for bad in [
            "https://deploy.bot:12#x@staging.shop.dev/v2",
            "https://bot:p/ss@staging.shop.dev",
            "https://bot:p@ss/w0rd@staging.shop.dev/v2",
            "https://bot:p@ss?x@staging.shop.dev",
            "https://bot:hunter2secret",
        ] {
            assert_eq!(addr(bad), None, "{bad}");
        }
    }

    #[test]
    fn words_and_keys() {
        assert_eq!(key_words("STAGING_API_URL"), ["staging", "api", "url"]);
        assert_eq!(key_words("stagingApiUrl"), ["staging", "api", "url"]);
        assert_eq!(key_words("staging-api.url"), ["staging", "api", "url"]);
        assert!(address_key("API_URL") && address_key("orders.base-url") && address_key("ORDERS_HOST"));
        assert!(!address_key("API_KEY") && !address_key("DATABASE_URL") && !address_key("TIMEOUT"));
        assert!(address_path("clients.orders.base-url[0]"));
        assert!(!address_path("spring.datasource.url"));
    }

    #[test]
    fn host_addresses_and_text_helpers() {
        assert_eq!(host_address("api.shop.dev.", "https").map(|a| a.origin), Some("https://api.shop.dev".into()));
        assert_eq!(host_address("\"api.shop.dev/v2\"", "http").and_then(|a| a.base_path), Some("/v2".into()));
        assert_eq!(unquote(" 'a b' "), "a b");
        assert_eq!(unquote("\""), "\"");
        assert_eq!(line_at("a\nb\nc", 4), 3);
        assert_eq!(line_of("a\nb: x", "x", 0), 2);
        assert_eq!(line_of("abc", "zzz", 0), 1);
        assert_eq!(base_name("a/b/c.yaml"), "c.yaml");
        assert_eq!(dir_name("a/b/c.yaml"), "a/b");
        assert_eq!(dir_name("c.yaml"), "");
        assert_eq!(strip_quotes("\"abc'"), "abc");
        assert!(is_http("'HTTPS://x.dev'") && !is_http("ftp://x"));
    }
}
