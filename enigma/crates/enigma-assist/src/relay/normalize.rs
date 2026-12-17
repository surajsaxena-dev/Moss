//! The merge of the candidates:
//! - each raw word becomes one environment: prod, preprod, staging, qa, dev or local;
//! - an address on this computer is always "local";
//! - an address that is not http or https, or that is a placeholder of the docs
//!   ("example.com", "your-domain", "<host>", "${HOST}"), goes;
//! - the same environment and address from many files is one place, with the strongest file
//!   first and a count of the others;
//! - the places come in the order of the environments, the surest first, at most 200.

use super::address::{clean_path, host_of, key_words, re, starts_with_ci};
use super::types::{Candidate, ENVS, Place};
use regex::Regex;
use std::cmp::Ordering;
use std::collections::HashMap;
use std::sync::LazyLock;

/// The environment of a word, or None.
fn env_of(word: &str) -> Option<&'static str> {
    Some(match word {
        "production" | "prod" | "prd" | "live" => "prod",
        "preprod" | "preproduction" | "uat" => "preprod",
        "staging" | "stage" | "stg" => "staging",
        "qa" | "test" | "testing" | "sandbox" => "qa",
        "dev" | "development" | "develop" => "dev",
        "local" | "localhost" => "local",
        _ => return None,
    })
}

static PRE_PROD: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(?-u:\b)pre[-_ ]?(prod|production)(?-u:\b)"));
static PRE_PROD_WORD: LazyLock<Regex> = LazyLock::new(|| re(r"^pre[-_ ]?(prod|production)$"));
static LOOPBACK: LazyLock<Regex> =
    LazyLock::new(|| re(r"(^|[^0-9.])(127\.0\.0\.1|0\.0\.0\.0)([^0-9.]|$)"));

/// The words of a text, with "pre-prod" and "pre_prod" as one word.
pub fn words_of(text: &str) -> Vec<String> {
    key_words(&PRE_PROD.replace_all(text, "pre$1"))
}

/// The first word of a text that names an environment, as it is written (in lower case).
pub fn env_word(text: Option<&str>) -> Option<String> {
    let text = text.filter(|t| !t.is_empty())?;
    if LOOPBACK.is_match(text) {
        return Some("localhost".to_owned());
    }
    words_of(text).into_iter().find(|w| env_of(w).is_some())
}

/// The first text of a list that names an environment.
pub fn first_env(texts: &[Option<&str>]) -> Option<String> {
    texts.iter().find_map(|t| env_word(*t))
}

/// The environment of a raw word: "stg" gives staging. None for a word that names none.
pub fn to_env(raw: Option<&str>) -> Option<&'static str> {
    let raw = raw.filter(|r| !r.is_empty())?;
    let lower = raw.to_lowercase();
    let word = PRE_PROD_WORD.replace(&lower, "pre$1").into_owned();
    if let Some(env) = env_of(&word) {
        return Some(env);
    }
    env_word(Some(raw)).and_then(|w| env_of(&w))
}

/// The host without its port and brackets.
fn bare_host(host: &str) -> &str {
    if let Some(rest) = host.strip_prefix('[') {
        return rest.find(']').map_or(rest, |i| &rest[..i]);
    }
    host.rfind(':').map_or(host, |i| &host[..i])
}

static LOOPBACK_V4: LazyLock<Regex> = LazyLock::new(|| re(r"^127\.[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$"));

/// True for a host on this computer (or the host seen from a container or an emulator).
pub fn is_local_host(host: &str) -> bool {
    let lower = host.to_lowercase();
    let h = bare_host(&lower);
    h == "localhost"
        || h.ends_with(".localhost")
        || h == "host.docker.internal"
        || h == "0.0.0.0"
        || h == "::1"
        || h == "10.0.2.2"
        || LOOPBACK_V4.is_match(h)
}

/// The word of a host name that names an environment: "staging" from "api.staging.shop.dev".
/// The last label (".dev") does not count.
pub fn host_word(host: &str) -> Option<String> {
    if is_local_host(host) {
        return Some("localhost".to_owned());
    }
    let lower = host.to_lowercase();
    let labels: Vec<&str> = bare_host(&lower).split('.').collect();
    if labels.len() < 2 {
        return None;
    }
    env_word(Some(&labels[..labels.len() - 1].join(" ")))
}

const LABEL: &str = "[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?";

/// A host with at least two labels, an IPv4 address or an IPv6 address, then a port.
static HOST: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"^(?:(?:{LABEL}\.)+{LABEL}|localhost|[0-9]{{1,3}}(?:\.[0-9]{{1,3}}){{3}}|\[[0-9a-f:.]+\])(?::([0-9]{{1,5}}))?$"
    ))
});
static IPV4: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]{1,3}(\.[0-9]{1,3}){3}$"));

/// Host names that the docs use as examples, never a real place.
static PLACEHOLDER: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(^|\.)example\.(com|org|net|edu)$",
        r"\.(example|invalid)$",
        r"(^|[.-])your[-_]?(domain|host|server|api|app|site|company|project|org|service|name)([.-]|$)",
        r"(^|\.)my-?(domain|host|server|api|app|site)\.",
        r"(^|\.)domain\.(tld|com)$",
        r"^chart-example\.local$",
        r"(^|\.)x{3,}(\.|$)",
        r"(^|\.)changeme(\.|$)",
    ]
    .iter()
    .map(|p| re(p))
    .collect()
});

/// The origin when it is a real http or https place, or None: not http, a host with a
/// placeholder that the file did not fill ("${HOST}", "{{host}}", "<host>", "*.shop.dev"), a
/// host of one label (a container name such as "api"), or an example host of the docs.
pub fn clean_origin(origin: &str) -> Option<String> {
    let text = origin.trim();
    let (scheme, rest) = if starts_with_ci(text, "https://") {
        ("https", &text[8..])
    } else if starts_with_ci(text, "http://") {
        ("http", &text[7..])
    } else {
        return None;
    };
    if rest.is_empty() {
        return None;
    }
    let host = rest.to_lowercase();
    let parts = HOST.captures(&host)?;
    if let Some(port) = parts.get(1).and_then(|p| p.as_str().parse::<u32>().ok())
        && !(1..=65535).contains(&port) {
            return None;
        }
    let name = bare_host(&host);
    if IPV4.is_match(name) && name.split('.').any(|p| p.parse::<u32>().is_ok_and(|n| n > 255)) {
        return None;
    }
    if PLACEHOLDER.iter().any(|p| p.is_match(name)) {
        return None;
    }
    Some(format!("{scheme}://{host}"))
}

fn class(c: char) -> u8 {
    if c.is_whitespace() {
        0
    } else if c.is_ascii_digit() {
        2
    } else if c.is_alphabetic() {
        3
    } else {
        1
    }
}

/// An approximation of `localeCompare`: spaces, then punctuation, then digits, then letters;
/// letters with no regard to the case, and a small letter before the capital on a tie.
pub fn collate(a: &str, b: &str) -> Ordering {
    let key = |s: &str| -> Vec<(u8, char)> {
        s.chars().map(|c| (class(c), c.to_lowercase().next().unwrap_or(c))).collect()
    };
    match key(a).cmp(&key(b)) {
        Ordering::Equal => {
            for (x, y) in a.chars().zip(b.chars()) {
                if x != y {
                    return if x.is_lowercase() { Ordering::Less } else { Ordering::Greater };
                }
            }
            Ordering::Equal
        }
        other => other,
    }
}

/// Merge the candidates of all files into places.
pub fn normalize(candidates: &[Candidate], max: usize) -> Vec<Place> {
    let mut places: Vec<Place> = Vec::new();
    let mut by_key: HashMap<String, usize> = HashMap::new();
    for c in candidates {
        let Some(origin) = clean_origin(&c.origin) else { continue };
        let host = host_of(&origin);
        let env = if is_local_host(host) {
            Some("local")
        } else {
            to_env(Some(&c.env)).or_else(|| to_env(host_word(host).as_deref()))
        };
        let Some(env) = env else { continue };
        let base_path = c.base_path.as_deref().and_then(|p| clean_path(p, 4));
        let key = format!("{env} {origin}{}", base_path.as_deref().unwrap_or(""));
        let place = Place {
            env,
            origin,
            base_path,
            path: c.path.clone(),
            line: c.line,
            kind: c.kind,
            confidence: c.confidence,
            more: 0,
        };
        match by_key.get(&key) {
            None => {
                by_key.insert(key, places.len());
                places.push(place);
            }
            Some(&i) => {
                if place.confidence > places[i].confidence {
                    let more = places[i].more + 1;
                    places[i] = Place { more, ..place };
                } else {
                    places[i].more += 1;
                }
            }
        }
    }
    places.sort_by(|a, b| {
        let order = |p: &Place| ENVS.iter().position(|e| *e == p.env).unwrap_or(9);
        order(a)
            .cmp(&order(b))
            .then(b.confidence.cmp(&a.confidence))
            .then_with(|| collate(&a.origin, &b.origin))
            .then_with(|| collate(a.base_path.as_deref().unwrap_or(""), b.base_path.as_deref().unwrap_or("")))
            .then_with(|| collate(&a.path, &b.path))
    });
    places.truncate(max);
    places
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cand(env: &str, origin: &str, confidence: u8, path: &str) -> Candidate {
        Candidate {
            env: env.to_owned(),
            origin: origin.to_owned(),
            base_path: None,
            path: path.to_owned(),
            line: 1,
            kind: "test",
            confidence,
        }
    }

    #[test]
    fn maps_raw_words_to_six_environments() {
        let map: [(&str, Option<&str>); 22] = [
            ("production", Some("prod")),
            ("prd", Some("prod")),
            ("live", Some("prod")),
            ("pre-prod", Some("preprod")),
            ("preprod", Some("preprod")),
            ("UAT", Some("preprod")),
            ("stage", Some("staging")),
            ("stg", Some("staging")),
            ("staging", Some("staging")),
            ("qa", Some("qa")),
            ("test", Some("qa")),
            ("sandbox", Some("qa")),
            ("dev", Some("dev")),
            ("development", Some("dev")),
            ("local", Some("local")),
            ("localhost", Some("local")),
            ("127.0.0.1", Some("local")),
            ("Shop Staging", Some("staging")),
            ("canary", None),
            ("", None),
            ("pre_production", Some("preprod")),
            ("api.pre-prod.shop", Some("preprod")),
        ];
        for (raw, env) in map {
            assert_eq!(to_env(Some(raw)), env, "{raw}");
        }
    }

    #[test]
    fn drops_placeholders_and_addresses_that_are_not_http() {
        for origin in [
            "https://example.com",
            "https://api.example.org",
            "https://your-domain.com",
            "https://api.yourdomain.io",
            "https://<host>",
            "https://${API_HOST}",
            "https://{{baseUrl}}",
            "https://*.shop.dev",
            "http://api:8080",
            "ftp://files.shop.dev",
            "https://999.1.1.1",
            "https://shop.dev:70000",
        ] {
            assert_eq!(clean_origin(origin), None, "{origin}");
        }
        assert_eq!(clean_origin("https://API.Shop.dev:8443").as_deref(), Some("https://api.shop.dev:8443"));
        assert_eq!(clean_origin("http://[::1]:3000").as_deref(), Some("http://[::1]:3000"));
    }

    #[test]
    fn merges_doubles_keeps_the_strongest_source_first_and_counts_the_others() {
        let merged = normalize(
            &[
                cand("stg", "https://staging.shop.dev", 1, "README.md"),
                cand("staging", "https://staging.shop.dev", 3, ".github/workflows/deploy.yml"),
                cand("stage", "https://staging.shop.dev", 2, ".env.staging"),
                cand("local", "http://localhost:8080", 2, "docker-compose.yml"),
                cand("production", "https://shop.dev", 2, "a"),
                cand("canary", "https://canary.shop.dev", 3, "b"),
                cand("dev", "http://127.0.0.1:5000", 2, "c"),
            ],
            200,
        );
        let got: Vec<String> =
            merged.iter().map(|p| format!("{} {} {} {}", p.env, p.origin, p.path, p.more)).collect();
        assert_eq!(
            got,
            [
                "prod https://shop.dev a 0",
                "staging https://staging.shop.dev .github/workflows/deploy.yml 2",
                "local http://127.0.0.1:5000 c 0",
                "local http://localhost:8080 docker-compose.yml 0",
            ]
        );
    }

    #[test]
    fn keeps_at_most_the_cap() {
        let many: Vec<Candidate> =
            (0..300).map(|i| cand("staging", &format!("https://a{i}.shop.dev"), 2, "f")).collect();
        assert_eq!(normalize(&many, 200).len(), 200);
    }

    #[test]
    fn collation_puts_digits_before_letters_and_small_before_capital() {
        assert_eq!(collate("http://127.0.0.1", "http://localhost"), Ordering::Less);
        assert_eq!(collate("a", "A"), Ordering::Less);
        assert_eq!(collate("A", "b"), Ordering::Less);
        assert_eq!(collate("x", "x"), Ordering::Equal);
    }
}
