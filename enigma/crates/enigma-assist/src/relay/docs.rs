//! READMEs and the docs ("README.md", "docs/deploy.md"): an http or https address with a word
//! that names an environment just before it ("Staging: https://...", "| QA | https://... |"),
//! or just under a heading or a label that names one ("## Production"). Docs are often old,
//! so these are the least sure places. The links of code hosts, badges and package registries
//! are not places. The base path keeps only the start of the path up to the version
//! ("/api/v2" from "/api/v2/orders/7").

use super::address::{Address, base_name, host_of, re, read_address};
use super::normalize::{env_word, host_word, words_of};
use super::types::{Candidate, Detector, PlaceFile};
use regex::Regex;
use std::sync::LazyLock;

pub const README_KIND: &str = "line in a README";
pub const DOCS_KIND: &str = "line in the docs";

static README: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^readme(?:\.[A-Za-z0-9_-]+)*$"));
static DOC_EXT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.(?:md|mdx|markdown|rst|txt)$"));
static DOC: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)(?:^|/)docs?/(?:.+/)?[^/]+\.(?:md|mdx|markdown)$"));
static URL_IN_TEXT: LazyLock<Regex> =
    LazyLock::new(|| re(r#"(?i)https?://[^\s<>()\[\]{}"'`|,]+"#));
static TRAILING: LazyLock<Regex> = LazyLock::new(|| re(r"[.,;:!?*_~]+$"));
static PORT_END: LazyLock<Regex> = LazyLock::new(|| re(r":[0-9]+$"));
static VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^v[0-9]+"));
/// A heading ("## Staging"), or a short label ("Staging:", "**Staging**").
static LABEL_LINE: LazyLock<Regex> =
    LazyLock::new(|| re(r"^\s*(?:#{1,6}\s|\*\*.*\*\*\s*$|.{1,60}:\s*$)"));
/// Hosts of code, badges and packages: links, not places.
static NOT_PLACES: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(^|\.)(github\.com|githubusercontent\.com|gitlab\.com|bitbucket\.org|shields\.io|npmjs\.com|npmjs\.org|pypi\.org|readthedocs\.io|stackoverflow\.com|wikipedia\.org|youtube\.com|opensource\.org|creativecommons\.org|semver\.org|keepachangelog\.com|codecov\.io)$")
});

/// Words that in prose rarely name an environment ("test the call", "a live demo").
const PROSE_ONLY: &[&str] = &["test", "testing", "live", "develop"];

/// Words that can stand between a label and its address: "Staging API URL: https://...".
const LABEL_WORDS: &[&str] = &[
    "url", "urls", "uri", "api", "apis", "server", "servers", "endpoint", "endpoints", "base", "host", "address",
    "environment", "env", "site", "app", "web", "is", "are", "at", "on", "the", "our", "runs", "lives", "deployed",
];

fn is_readme(path: &str) -> bool {
    README.is_match(&DOC_EXT.replace(base_name(path), ""))
}

/// The word of a text that names an environment, when it is not only a prose word.
fn line_word(text: &str) -> Option<String> {
    env_word(Some(&URL_IN_TEXT.replace_all(text, " "))).filter(|w| !PROSE_ONLY.contains(&w.as_str()))
}

/// The word that labels an address: walk back from the address over label words only.
/// "The staging server is at" gives staging; "slow in dev builds, see the guide" gives nothing.
fn label_before(text: &str) -> Option<String> {
    let words = words_of(&URL_IN_TEXT.replace_all(text, " "));
    let floor = words.len().saturating_sub(6);
    for i in (floor..words.len()).rev() {
        let w = &words[i];
        if let Some(env) = env_word(Some(w)) {
            return if PROSE_ONLY.contains(&env.as_str()) { None } else { Some(env) };
        }
        if !LABEL_WORDS.contains(&w.as_str()) {
            return None;
        }
    }
    None
}

/// "/api/v2" from "/api/v2/orders/7": the parts up to the first version, if any.
fn doc_base(base_path: Option<&str>) -> Option<String> {
    let parts: Vec<&str> = base_path?.split('/').filter(|p| !p.is_empty()).collect();
    if let Some(v) = parts.iter().position(|p| VERSION.is_match(p)) {
        return Some(format!("/{}", parts[..=v].join("/")));
    }
    if parts.first() == Some(&"api") { Some("/api".to_owned()) } else { None }
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let kind = if is_readme(&file.path) { README_KIND } else { DOCS_KIND };
    let lines: Vec<&str> = file.text.split('\n').collect();
    let mut out = Vec::new();
    for (i, line) in lines.iter().enumerate() {
        for m in URL_IN_TEXT.find_iter(line) {
            let raw = TRAILING.replace(m.as_str(), "");
            let Some(address) = read_address(&raw, None) else { continue };
            let host = host_of(&address.origin);
            if NOT_PLACES.is_match(&PORT_END.replace(host, "")) {
                continue;
            }
            // The words just before the address ("Staging: https://..."), then a heading or a
            // label just above it, then the host.
            let mut above: Option<String> = None;
            for j in (i.saturating_sub(2)..i).rev() {
                let prev = lines[j];
                if prev.trim().is_empty() {
                    continue;
                }
                if LABEL_LINE.is_match(prev) {
                    above = line_word(prev);
                }
                break;
            }
            let Some(word) = label_before(&line[..m.start()]).or(above).or_else(|| host_word(host)) else { continue };
            let found = Address { origin: address.origin.clone(), base_path: doc_base(address.base_path.as_deref()) };
            out.push(Candidate::new(word, found, file, i + 1, kind, 1));
        }
    }
    out
}

fn wants(path: &str) -> bool {
    is_readme(path) || DOC.is_match(path)
}

pub const DETECTOR: Detector = Detector { wants, find };
