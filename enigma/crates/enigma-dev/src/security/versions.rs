//! Versions of packages: compare two versions of one ecosystem, and the score of a CVSS 3 vector. The
//! security check uses them to find the lowest fixed version above the installed one, and to tell if a
//! tool has an update (`versions.ts` of Rumi).
//!
//! - npm, crates.io and Go use semantic versions (a "v" in front is fine).
//! - PyPI uses the versions of PEP 440 (1.0a1 < 1.0rc1 < 1.0 < 1.0.post1).
//! - The others (RubyGems, Packagist, Maven) compare part by part: numbers as numbers, and a word such
//!   as "beta" or "rc" comes before the release.

use regex::Regex;
use serde::{Deserialize, Serialize};
use std::cmp::Ordering;
use std::sync::LazyLock;

/// The ecosystems, with the names that OSV.dev uses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Ecosystem {
    #[serde(rename = "npm")]
    Npm,
    #[serde(rename = "PyPI")]
    PyPI,
    Go,
    #[serde(rename = "crates.io")]
    Crates,
    RubyGems,
    Packagist,
    Maven,
}

impl Ecosystem {
    pub fn as_str(self) -> &'static str {
        match self {
            Ecosystem::Npm => "npm",
            Ecosystem::PyPI => "PyPI",
            Ecosystem::Go => "Go",
            Ecosystem::Crates => "crates.io",
            Ecosystem::RubyGems => "RubyGems",
            Ecosystem::Packagist => "Packagist",
            Ecosystem::Maven => "Maven",
        }
    }
}

fn re(pattern: &str) -> Regex {
    // The patterns of this file are fixed and tested.
    Regex::new(pattern).unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
}

/// A semantic version without its "v" and its build data: "v1.2.3+meta" is "1.2.3".
static SEMVER: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^v?(\d{1,15}(?:\.\d{1,15}){0,2}(?:-[0-9A-Za-z.-]{1,100})?)(?:\+[0-9A-Za-z.-]{1,100})?$")
});

static PEP440: LazyLock<Regex> = LazyLock::new(|| {
    re(r"(?i)^v?(?:(\d{1,9})!)?(\d{1,15}(?:\.\d{1,15}){0,20})(?:[-_.]?(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d{0,15}))?(?:-(\d{1,15})|[-_.]?(post|rev|r)[-_.]?(\d{0,15}))?(?:[-_.]?(dev)[-_.]?(\d{0,15}))?(?:\+[a-z0-9]{1,50}(?:[-_.][a-z0-9]{1,50}){0,10})?$")
});

static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9A-Za-z][0-9A-Za-z.+!_~-]{0,63}$"));
static PLAIN_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9@_][A-Za-z0-9@._~/:+-]{0,213}$"));
static IS_SEMVER: LazyLock<Regex> = LazyLock::new(|| {
    re(r"^\d{1,15}\.\d{1,15}\.\d{1,15}(?:-[0-9A-Za-z.-]{1,100})?(?:\+[0-9A-Za-z.-]{1,100})?$")
});

struct Pep440 {
    epoch: u64,
    release: Vec<u64>,
    pre: (i64, u64),
    post: i64,
    /// `f64::INFINITY` for a version with no "dev" part.
    dev: f64,
}

fn num(s: Option<&str>) -> u64 {
    s.and_then(|s| s.parse::<u64>().ok()).unwrap_or(0)
}

fn pre_rank(word: &str) -> i64 {
    match word.to_lowercase().as_str() {
        "a" | "alpha" => 0,
        "b" | "beta" => 1,
        _ => 2,
    }
}

fn parse_pep440(v: &str) -> Option<Pep440> {
    let m = PEP440.captures(v.trim())?;
    let mut release: Vec<u64> = m.get(2).map_or("0", |g| g.as_str()).split('.').map(|p| p.parse().unwrap_or(0)).collect();
    while release.len() > 1 && release.last() == Some(&0) {
        release.pop();
    }
    let has_post = m.get(5).is_some() || m.get(6).is_some();
    let has_dev = m.get(8).is_some();
    let pre = if let Some(word) = m.get(3) {
        (pre_rank(word.as_str()), num(m.get(4).map(|g| g.as_str())))
    } else if has_dev && !has_post {
        // A dev release of a final release comes before its pre-releases.
        (-1, 0)
    } else {
        (3, 0)
    };
    let post = if has_post {
        match m.get(5) {
            Some(g) => num(Some(g.as_str())) as i64,
            None => num(m.get(7).map(|g| g.as_str())) as i64,
        }
    } else {
        -1
    };
    Some(Pep440 {
        epoch: num(m.get(1).map(|g| g.as_str())),
        release,
        pre,
        post,
        dev: if has_dev { num(m.get(9).map(|g| g.as_str())) as f64 } else { f64::INFINITY },
    })
}

fn compare_pep440(a: &Pep440, b: &Pep440) -> Ordering {
    if a.epoch != b.epoch {
        return a.epoch.cmp(&b.epoch);
    }
    for i in 0..a.release.len().max(b.release.len()) {
        let x = a.release.get(i).copied().unwrap_or(0);
        let y = b.release.get(i).copied().unwrap_or(0);
        if x != y {
            return x.cmp(&y);
        }
    }
    let steps: [(f64, f64); 4] = [
        (a.pre.0 as f64, b.pre.0 as f64),
        (a.pre.1 as f64, b.pre.1 as f64),
        (a.post as f64, b.post as f64),
        (a.dev, b.dev),
    ];
    for (x, y) in steps {
        if x != y {
            return if x < y { Ordering::Less } else { Ordering::Greater };
        }
    }
    Ordering::Equal
}

/// Words that come after a release (a patch or a service pack).
const AFTER: &[&str] = &["post", "sp", "patch", "p", "pl", "r", "rev"];
/// Words that mean the release itself.
const RELEASE: &[&str] = &["final", "ga", "release"];

fn word_rank(word: &str) -> i32 {
    match word {
        "dev" | "snapshot" => 0,
        "alpha" | "a" => 1,
        "beta" | "b" => 2,
        "milestone" | "m" => 3,
        "rc" | "cr" | "c" | "pre" | "preview" => 4,
        _ => 5,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum Token {
    Num(u64),
    Word(String),
}

fn tokens(v: &str) -> Vec<Token> {
    let lower = v.trim().to_lowercase();
    let lower = match lower.strip_prefix('v') {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => rest.to_owned(),
        _ => lower,
    };
    let mut out = Vec::new();
    let bytes = lower.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let start = i;
        if bytes[i].is_ascii_digit() {
            while i < bytes.len() && bytes[i].is_ascii_digit() {
                i += 1;
            }
            out.push(Token::Num(lower[start..i].parse().unwrap_or(u64::MAX)));
        } else if bytes[i].is_ascii_lowercase() {
            while i < bytes.len() && bytes[i].is_ascii_lowercase() {
                i += 1;
            }
            let word = &lower[start..i];
            if !RELEASE.contains(&word) {
                out.push(Token::Word(word.to_owned()));
            }
        } else {
            i += 1;
        }
    }
    out
}

fn rank(word: &str) -> i32 {
    if AFTER.contains(&word) { 9 } else { word_rank(word) }
}

fn compare_tokens(a: &[Token], b: &[Token]) -> Ordering {
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i), b.get(i));
        if x == y {
            continue;
        }
        let (x, y) = match (x, y) {
            (Some(x), Some(y)) => (x, y),
            (x, y) => {
                // The shorter one is older, unless the rest is zeros or a word of a pre-release:
                // 1.0 = 1.0.0, 1.0 < 1.0.1, 1.0 > 1.0-beta, 1.0 < 1.0-sp1.
                let longer: i32 = if x.is_none() { 1 } else { -1 };
                let Some(other) = x.or(y) else { continue };
                match other {
                    Token::Num(0) => continue,
                    Token::Num(_) => return if -longer < 0 { Ordering::Less } else { Ordering::Greater },
                    Token::Word(w) => {
                        let s = if AFTER.contains(&w.as_str()) { -longer } else { longer };
                        return if s < 0 { Ordering::Less } else { Ordering::Greater };
                    }
                }
            }
        };
        match (x, y) {
            (Token::Num(p), Token::Num(q)) => return p.cmp(q),
            (Token::Num(_), Token::Word(w)) => {
                return if AFTER.contains(&w.as_str()) { Ordering::Less } else { Ordering::Greater };
            }
            (Token::Word(w), Token::Num(_)) => {
                return if AFTER.contains(&w.as_str()) { Ordering::Greater } else { Ordering::Less };
            }
            (Token::Word(p), Token::Word(q)) => {
                if rank(p) != rank(q) {
                    return rank(p).cmp(&rank(q));
                }
                return p.cmp(q);
            }
        }
    }
    Ordering::Equal
}

/// Compare two semantic versions "a.b.c[-label]" as semver does (`compareVersions` of the app registry).
fn compare_semver(a: &str, b: &str) -> Ordering {
    fn parse(v: &str) -> (Vec<u64>, Vec<&str>) {
        let (main, label) = match v.find('-') {
            Some(at) => (&v[..at], &v[at + 1..]),
            None => (v, ""),
        };
        let nums = main.split('.').map(|p| p.parse::<u64>().unwrap_or(0)).collect();
        (nums, if label.is_empty() { Vec::new() } else { label.split('.').collect() })
    }
    let (xn, xl) = parse(a);
    let (yn, yl) = parse(b);
    for i in 0..3 {
        let x = xn.get(i).copied().unwrap_or(0);
        let y = yn.get(i).copied().unwrap_or(0);
        if x != y {
            return x.cmp(&y);
        }
    }
    if xl.is_empty() || yl.is_empty() {
        // No label is newer than a label.
        return yl.len().cmp(&xl.len());
    }
    for i in 0..xl.len().max(yl.len()) {
        let Some(p) = xl.get(i) else { return Ordering::Less };
        let Some(q) = yl.get(i) else { return Ordering::Greater };
        let pn = p.bytes().all(|c| c.is_ascii_digit()) && !p.is_empty();
        let qn = q.bytes().all(|c| c.is_ascii_digit()) && !q.is_empty();
        if pn && qn {
            let (pv, qv) = (p.parse::<u128>().unwrap_or(0), q.parse::<u128>().unwrap_or(0));
            if pv != qv {
                return pv.cmp(&qv);
            }
        } else if pn != qn {
            return if pn { Ordering::Less } else { Ordering::Greater };
        } else if p != q {
            return p.cmp(q);
        }
    }
    Ordering::Equal
}

/// Compare two versions of an ecosystem: Less when `a` is older, Equal when they are the same.
pub fn compare_versions(ecosystem: Ecosystem, a: &str, b: &str) -> Ordering {
    match ecosystem {
        Ecosystem::Npm | Ecosystem::Crates | Ecosystem::Go => {
            let x = SEMVER.captures(a.trim()).and_then(|c| c.get(1));
            let y = SEMVER.captures(b.trim()).and_then(|c| c.get(1));
            if let (Some(x), Some(y)) = (x, y) {
                return compare_semver(x.as_str(), y.as_str());
            }
        }
        Ecosystem::PyPI => {
            if let (Some(x), Some(y)) = (parse_pep440(a), parse_pep440(b)) {
                return compare_pep440(&x, &y);
            }
        }
        _ => {}
    }
    compare_tokens(&tokens(a), &tokens(b))
}

/// A version that may go to OSV.dev or into a file of the project: only the characters of the version
/// schemes, never a space, a quote, a slash or a line break. A record of OSV.dev comes from many
/// people, so its "fixed" version passes this check before an upgrade writes it. npm and crates need a
/// semver; a Go version has no "v".
pub fn plain_version(ecosystem: Ecosystem, v: &str) -> bool {
    match ecosystem {
        Ecosystem::Npm | Ecosystem::Crates => is_semver(v),
        _ => PLAIN.is_match(v),
    }
}

/// A package name that may go to OSV.dev: no space, no address and no ".." part.
pub fn plain_name(name: &str) -> bool {
    PLAIN_NAME.is_match(name) && !name.contains("://") && !name.split('/').any(|p| p == "..")
}

/// True for a version with three numbers and an optional pre-release, as npm gives it.
pub fn is_semver(v: &str) -> bool {
    IS_SEMVER.is_match(v)
}

/// The name of a PyPI package in its normal form (PEP 503): "Django_Rest" is "django-rest".
pub fn pypi_name(name: &str) -> String {
    let lower = name.to_lowercase();
    let mut out = String::with_capacity(lower.len());
    let mut run = false;
    for c in lower.chars() {
        if matches!(c, '-' | '_' | '.') {
            if !run {
                out.push('-');
            }
            run = true;
        } else {
            out.push(c);
            run = false;
        }
    }
    out
}

fn cvss_table(key: &str, v: &str) -> Option<f64> {
    match (key, v) {
        ("AV", "N") => Some(0.85),
        ("AV", "A") => Some(0.62),
        ("AV", "L") => Some(0.55),
        ("AV", "P") => Some(0.2),
        ("AC", "L") => Some(0.77),
        ("AC", "H") => Some(0.44),
        ("UI", "N") => Some(0.85),
        ("UI", "R") => Some(0.62),
        ("C" | "I" | "A", "H") => Some(0.56),
        ("C" | "I" | "A", "L") => Some(0.22),
        ("C" | "I" | "A", "N") => Some(0.0),
        _ => None,
    }
}

/// Round up to one decimal, as CVSS 3.1 says (it avoids errors of floating point).
fn round_up(x: f64) -> f64 {
    let n = (x * 100_000.0).round() as i64;
    if n % 10_000 == 0 { n as f64 / 100_000.0 } else { ((n / 10_000) + 1) as f64 / 10.0 }
}

/// The base score of a CVSS 3.0 or 3.1 vector, or None for another vector.
pub fn cvss3_score(vector: &str) -> Option<f64> {
    if !(vector.starts_with("CVSS:3.0/") || vector.starts_with("CVSS:3.1/")) {
        return None;
    }
    let mut m = std::collections::HashMap::new();
    for part in vector.split('/').skip(1) {
        let mut it = part.splitn(2, ':');
        if let (Some(k), Some(v)) = (it.next(), it.next())
            && !k.is_empty()
            && !v.is_empty()
        {
            m.insert(k, v);
        }
    }
    let changed = match m.get("S") {
        Some(&"U") => false,
        Some(&"C") => true,
        _ => return None,
    };
    let pr = match (m.get("PR").copied(), changed) {
        (Some("N"), _) => 0.85,
        (Some("L"), true) => 0.68,
        (Some("L"), false) => 0.62,
        (Some("H"), true) => 0.5,
        (Some("H"), false) => 0.27,
        _ => return None,
    };
    let get = |k: &str| m.get(k).and_then(|v| cvss_table(k, v));
    let (av, ac, ui, c, i, a) = (get("AV")?, get("AC")?, get("UI")?, get("C")?, get("I")?, get("A")?);
    let iss = 1.0 - (1.0 - c) * (1.0 - i) * (1.0 - a);
    let impact = if changed { 7.52 * (iss - 0.029) - 3.25 * (iss - 0.02).powi(15) } else { 6.42 * iss };
    if impact <= 0.0 {
        return Some(0.0);
    }
    let exploit = 8.22 * av * ac * pr * ui;
    let total = if changed { 1.08 * (impact + exploit) } else { impact + exploit };
    Some(round_up(total.min(10.0)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use Ecosystem::*;

    fn cmp(e: Ecosystem, a: &str, b: &str) -> i32 {
        compare_versions(e, a, b) as i32
    }

    #[test]
    fn semver_order() {
        assert_eq!(cmp(Npm, "1.2.3", "1.2.4"), -1);
        assert_eq!(cmp(Npm, "v1.10.0", "1.9.0"), 1);
        assert_eq!(cmp(Npm, "1.0.0-beta.9", "1.0.0-beta.10"), -1);
        assert_eq!(cmp(Npm, "1.0.0-beta", "1.0.0"), -1);
        assert_eq!(cmp(Crates, "0.3.0+meta", "0.3.0"), 0);
        assert_eq!(cmp(Go, "1.2.3", "1.2.3"), 0);
    }

    #[test]
    fn pep440_order() {
        assert_eq!(cmp(PyPI, "1.0a1", "1.0rc1"), -1);
        assert_eq!(cmp(PyPI, "1.0rc1", "1.0"), -1);
        assert_eq!(cmp(PyPI, "1.0", "1.0.post1"), -1);
        assert_eq!(cmp(PyPI, "1.0.dev1", "1.0a1"), -1);
        assert_eq!(cmp(PyPI, "2.0", "1.9.9"), 1);
        assert_eq!(cmp(PyPI, "1.0", "1.0.0"), 0);
        assert_eq!(cmp(PyPI, "1!0.5", "9.0"), 1);
    }

    #[test]
    fn loose_order() {
        assert_eq!(cmp(Maven, "1.0", "1.0.0"), 0);
        assert_eq!(cmp(Maven, "1.0", "1.0.1"), -1);
        assert_eq!(cmp(Maven, "1.0-beta", "1.0"), -1);
        assert_eq!(cmp(Maven, "1.0", "1.0-sp1"), -1);
        assert_eq!(cmp(Maven, "1.0-rc1", "1.0-beta2"), 1);
        assert_eq!(cmp(RubyGems, "6.1.7", "6.1.10"), -1);
        assert_eq!(cmp(Packagist, "v2.0.0", "1.9"), 1);
    }

    #[test]
    fn plain_values() {
        assert!(plain_version(Npm, "1.2.3") && !plain_version(Npm, "1.2") && !plain_version(Npm, "1.2.3 x"));
        assert!(plain_version(PyPI, "1.0.post1") && !plain_version(PyPI, "1.0\n2"));
        assert!(plain_name("@scope/pkg") && plain_name("github.com/a/b") && !plain_name("https://x.test/p"));
        assert!(!plain_name("a/../b") && !plain_name("a b"));
        assert_eq!(pypi_name("Django_Rest.Framework"), "django-rest-framework");
        assert_eq!(pypi_name("a__b"), "a-b");
    }

    #[test]
    fn cvss() {
        assert_eq!(cvss3_score("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"), Some(9.8));
        assert_eq!(cvss3_score("CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N"), Some(6.1));
        assert_eq!(cvss3_score("CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:N"), Some(0.0));
        assert_eq!(cvss3_score("CVSS:2.0/AV:N"), None);
        assert_eq!(cvss3_score("CVSS:3.1/AV:X/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"), None);
    }
}
