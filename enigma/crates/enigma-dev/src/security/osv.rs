//! The client of OSV.dev, an open database of known vulnerabilities and of malicious packages (`osv.ts`
//! of Rumi).
//!
//! - Only the ecosystem, the name and the version of each package go to OSV.dev: never a file, a path
//!   or code. Each package goes once.
//! - POST /v1/querybatch, 1000 packages at a time, gives the ids of the problems of each package.
//!   GET /v1/vulns/{id} gives each record; Moss keeps a record for 24 hours.
//! - Each answer is checked, and has a size limit.

use super::cancel::{Cancel, stopped};
use super::lockfiles::Pkg;
use super::net::{JsonRequest, Net, OSV_HOSTS};
use super::versions::{Ecosystem, compare_versions, cvss3_score, plain_name, plain_version, pypi_name};
use enigma_core::{EngineError, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

pub const OSV_BASE: &str = "https://api.osv.dev";
const BATCH: usize = 1000;
const MAX_BATCH_BYTES: usize = 16 * 1024 * 1024;
const MAX_VULN_BYTES: usize = 1024 * 1024;
const CACHE_LIFE: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_CACHE: usize = 5000;
/// The most records that one check reads, and how many requests go at the same time.
const MAX_IDS: usize = 3000;
const PARALLEL: usize = 8;
/// The most pages of the ids of one package.
const MAX_PAGES: usize = 5;

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    Low,
    Medium,
    High,
    Critical,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DepFinding {
    /// The OSV id, for example "GHSA-…", "PYSEC-…", "GO-…" or "MAL-…".
    pub id: String,
    /// The CVE ids of the same problem.
    pub aliases: Vec<String>,
    pub summary: String,
    pub severity: Severity,
    /// A malicious package: no version of it is safe.
    pub malicious: bool,
    pub package: Pkg,
    /// The lowest fixed version above the installed one, or null.
    pub fixed: Option<String>,
    /// At most 5 https addresses.
    pub references: Vec<String>,
}

static OSV_ID: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$").unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}")));
static CVE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^CVE-\d{4}-\d{4,}$").unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}")));
static SCORE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\d{1,2}(\.\d)?$").unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}")));

pub fn valid_osv_id(id: &str) -> bool {
    OSV_ID.is_match(id)
}

// What OSV.dev sends. A field of another type than the one that Moss expects makes the answer unreadable.

#[derive(Deserialize)]
struct BatchAnswer {
    results: Vec<BatchResult>,
}

#[derive(Deserialize)]
struct BatchResult {
    #[serde(default)]
    vulns: Option<Vec<IdOnly>>,
    #[serde(default)]
    next_page_token: Option<String>,
}

#[derive(Deserialize)]
struct IdOnly {
    id: String,
}

#[derive(Deserialize, Clone, Default)]
struct OsvEvent {
    #[serde(default)]
    fixed: Option<String>,
}

#[derive(Deserialize, Clone)]
struct OsvRange {
    #[serde(rename = "type")]
    kind: String,
    events: Vec<OsvEvent>,
}

#[derive(Deserialize, Clone)]
struct OsvPackage {
    ecosystem: String,
    name: String,
}

#[derive(Deserialize, Clone)]
struct OsvAffected {
    #[serde(default)]
    package: Option<OsvPackage>,
    #[serde(default)]
    ranges: Option<Vec<OsvRange>>,
    #[serde(default)]
    database_specific: Option<Map<String, Value>>,
    #[serde(default)]
    ecosystem_specific: Option<Map<String, Value>>,
}

#[derive(Deserialize, Clone)]
struct OsvSeverity {
    #[serde(rename = "type")]
    _kind: String,
    score: String,
}

#[derive(Deserialize, Clone)]
struct OsvRef {
    #[serde(default, rename = "type")]
    kind: Option<String>,
    url: String,
}

#[derive(Deserialize, Clone)]
pub struct OsvVuln {
    id: String,
    #[serde(default)]
    summary: Option<String>,
    #[serde(default)]
    details: Option<String>,
    #[serde(default)]
    aliases: Option<Vec<String>>,
    #[serde(default)]
    severity: Option<Vec<OsvSeverity>>,
    #[serde(default)]
    affected: Option<Vec<OsvAffected>>,
    #[serde(default)]
    references: Option<Vec<OsvRef>>,
    #[serde(default)]
    database_specific: Option<Map<String, Value>>,
}

#[derive(Clone)]
struct Query {
    ecosystem: Ecosystem,
    name: String,
    version: String,
}

fn key_of(p: &Query) -> String {
    format!("{}\0{}\0{}", p.ecosystem.as_str(), p.name, p.version)
}

fn word(v: Option<&Value>) -> Option<Severity> {
    match v?.as_str()?.trim().to_lowercase().as_str() {
        "negligible" | "minor" | "low" => Some(Severity::Low),
        "moderate" | "medium" => Some(Severity::Medium),
        "important" | "high" => Some(Severity::High),
        "critical" => Some(Severity::Critical),
        _ => None,
    }
}

fn bucket(score: f64) -> Severity {
    if score >= 9.0 {
        Severity::Critical
    } else if score >= 7.0 {
        Severity::High
    } else if score >= 4.0 {
        Severity::Medium
    } else {
        Severity::Low
    }
}

fn same_name(ecosystem: Ecosystem, a: &str, b: &str) -> bool {
    match ecosystem {
        Ecosystem::PyPI => pypi_name(a) == pypi_name(b),
        Ecosystem::Packagist | Ecosystem::Maven => a.to_lowercase() == b.to_lowercase(),
        _ => a == b,
    }
}

/// The affected entries of a record for a package (an ecosystem can have a suffix: "Debian:12").
fn affected_of(v: &OsvVuln, ecosystem: Ecosystem, name: &str) -> Vec<OsvAffected> {
    let all = v.affected.as_deref().unwrap_or(&[]);
    let in_ecosystem: Vec<&OsvAffected> = all
        .iter()
        .filter(|a| a.package.as_ref().is_none_or(|p| p.ecosystem.split(':').next() == Some(ecosystem.as_str())))
        .collect();
    let named: Vec<&OsvAffected> = in_ecosystem
        .iter()
        .copied()
        .filter(|a| a.package.as_ref().is_some_and(|p| same_name(ecosystem, &p.name, name)))
        .collect();
    let chosen = if named.is_empty() { in_ecosystem } else { named };
    chosen.into_iter().cloned().collect()
}

/// The lowest "fixed" version of the ranges that is above the installed version.
fn lowest_fixed(affected: &[OsvAffected], ecosystem: Ecosystem, installed: &str) -> Option<String> {
    let mut best: Option<String> = None;
    for a in affected {
        for r in a.ranges.as_deref().unwrap_or(&[]) {
            if r.kind != "SEMVER" && r.kind != "ECOSYSTEM" {
                continue;
            }
            for e in &r.events {
                let Some(f) = e.fixed.as_deref().map(str::trim) else { continue };
                // An upgrade writes this version into a file of the project.
                if f.is_empty() || !plain_version(ecosystem, f) {
                    continue;
                }
                if compare_versions(ecosystem, f, installed) != Ordering::Greater {
                    continue;
                }
                if best.as_deref().is_none_or(|b| compare_versions(ecosystem, f, b) == Ordering::Less) {
                    best = Some(f.to_owned());
                }
            }
        }
    }
    best
}

/// The severity of a record: the word of its database, else the bucket of its highest CVSS 3 score. A
/// malicious package with no severity is critical.
fn severity_of(v: &OsvVuln, affected: &[OsvAffected]) -> Severity {
    if let Some(own) = word(v.database_specific.as_ref().and_then(|d| d.get("severity"))) {
        return own;
    }
    for a in affected {
        let w = word(a.database_specific.as_ref().and_then(|d| d.get("severity")))
            .or_else(|| word(a.ecosystem_specific.as_ref().and_then(|d| d.get("severity"))));
        if let Some(w) = w {
            return w;
        }
    }
    let mut scores: Vec<String> = v.severity.iter().flatten().map(|s| s.score.clone()).collect();
    if let Some(cvss) = v.database_specific.as_ref().and_then(|d| d.get("cvss")).and_then(Value::as_str) {
        scores.push(cvss.to_owned());
    }
    let mut best: Option<f64> = None;
    for s in &scores {
        let n = if SCORE.is_match(s) { s.parse::<f64>().ok() } else { cvss3_score(s) };
        if let Some(n) = n.filter(|n| (0.0..=10.0).contains(n)) {
            best = Some(best.map_or(n, |b| b.max(n)));
        }
    }
    if let Some(best) = best {
        return bucket(best);
    }
    // Some databases give a word as the score (for example "medium").
    for s in &scores {
        if let Some(w) = word(Some(&Value::String(s.clone()))) {
            return w;
        }
    }
    if v.id.starts_with("MAL-") { Severity::Critical } else { Severity::Unknown }
}

fn https_url(u: &str) -> bool {
    u.len() <= 2000 && reqwest::Url::parse(u).is_ok_and(|url| url.scheme() == "https")
}

fn short(text: &str, max: usize) -> String {
    let flat = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if flat.chars().count() > max { format!("{}…", flat.chars().take(max - 1).collect::<String>()) } else { flat }
}

/// The finding of one record for one package.
fn to_finding(v: &OsvVuln, p: &Pkg) -> DepFinding {
    let affected = affected_of(v, p.ecosystem, &p.name);
    let mut refs: Vec<&OsvRef> = v.references.iter().flatten().collect();
    refs.sort_by_key(|r| std::cmp::Reverse(r.kind.as_deref() == Some("ADVISORY")));
    let raw = v.summary.clone().or_else(|| v.details.as_deref().and_then(|d| d.split('\n').next()).map(str::to_owned)).unwrap_or_default();
    let malicious = v.id.starts_with("MAL-");
    let mut seen = HashSet::new();
    let aliases: Vec<String> = v
        .aliases
        .iter()
        .flatten()
        .filter(|a| CVE.is_match(a) && seen.insert((*a).clone()))
        .take(20)
        .cloned()
        .collect();
    let mut seen_refs = HashSet::new();
    let references: Vec<String> = refs
        .iter()
        .map(|r| r.url.clone())
        .filter(|u| https_url(u) && seen_refs.insert(u.clone()))
        .take(5)
        .collect();
    DepFinding {
        id: v.id.clone(),
        aliases,
        summary: short(&raw, 300),
        severity: severity_of(v, &affected),
        malicious,
        package: p.clone(),
        fixed: if malicious { None } else { lowest_fixed(&affected, p.ecosystem, &p.version) },
        references,
    }
}

/// A finding whose record Moss could not read: OSV.dev named it for the package.
fn unread_finding(id: &str, p: &Pkg) -> DepFinding {
    let malicious = id.starts_with("MAL-");
    DepFinding {
        id: id.to_owned(),
        aliases: Vec::new(),
        summary: "Moss could not read the details of this problem.".to_owned(),
        severity: if malicious { Severity::Critical } else { Severity::Unknown },
        malicious,
        package: p.clone(),
        fixed: None,
        references: vec![format!("https://osv.dev/vulnerability/{}", urlencode(id))],
    }
}

fn urlencode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

pub struct OsvClient {
    net: Arc<Net>,
    base: String,
    max_batch: usize,
    max_vuln: usize,
    cache: Mutex<HashMap<String, (Instant, Arc<OsvVuln>)>>,
}

impl OsvClient {
    /// The client of OSV.dev: https://api.osv.dev, and only that.
    pub fn new(net: Arc<Net>) -> Self {
        Self::at(net, OSV_BASE.to_owned())
    }

    /// A client for a server of a test.
    #[cfg(test)]
    pub fn with_base(net: Arc<Net>, base: &str) -> Self {
        Self::at(net, base.trim_end_matches('/').to_owned())
    }

    fn at(net: Arc<Net>, base: String) -> Self {
        Self { net, base, max_batch: MAX_BATCH_BYTES, max_vuln: MAX_VULN_BYTES, cache: Mutex::new(HashMap::new()) }
    }

    /// The ids of the known problems of each package, in the order of the list.
    async fn query_batch(&self, pkgs: &[Query], cancel: &Cancel) -> Result<Vec<Vec<String>>> {
        let mut out: Vec<Vec<String>> = vec![Vec::new(); pkgs.len()];
        let url = format!("{}/v1/querybatch", self.base);
        let mut start = 0;
        while start < pkgs.len() {
            let end = (start + BATCH).min(pkgs.len());
            let mut pending: Vec<(usize, &Query, Option<String>)> = (start..end).map(|i| (i, &pkgs[i], None)).collect();
            for _ in 0..MAX_PAGES {
                if pending.is_empty() {
                    break;
                }
                let queries: Vec<Value> = pending
                    .iter()
                    .map(|(_, p, token)| {
                        let mut q = json!({ "package": { "name": p.name, "ecosystem": p.ecosystem.as_str() }, "version": p.version });
                        if let (Some(t), Some(obj)) = (token, q.as_object_mut()) {
                            obj.insert("page_token".into(), Value::String(t.clone()));
                        }
                        q
                    })
                    .collect();
                let body = json!({ "queries": queries });
                let req = JsonRequest::post(&url, OSV_HOSTS, "OSV.dev", self.max_batch, &body);
                let unreadable = || EngineError::unavailable("OSV.dev sent an answer that Moss cannot read.");
                let answer = self.net.fetch_json(&req, cancel).await?.ok_or_else(unreadable)?;
                let parsed: BatchAnswer = serde_json::from_value(answer).map_err(|_| unreadable())?;
                if parsed.results.len() != pending.len()
                    || parsed.results.iter().any(|r| {
                        r.vulns.iter().flatten().any(|v| !valid_osv_id(&v.id)) || r.next_page_token.as_ref().is_some_and(|t| t.len() > 4096)
                    })
                {
                    return Err(unreadable());
                }
                let mut next = Vec::new();
                for (r, (index, p, _)) in parsed.results.into_iter().zip(pending) {
                    out[index].extend(r.vulns.into_iter().flatten().map(|v| v.id));
                    if let Some(token) = r.next_page_token.filter(|t| !t.is_empty()) {
                        next.push((index, p, Some(token)));
                    }
                }
                pending = next;
            }
            start = end;
        }
        Ok(out
            .into_iter()
            .map(|ids| {
                let mut seen = HashSet::new();
                ids.into_iter().filter(|id| seen.insert(id.clone())).collect()
            })
            .collect())
    }

    /// One record, from the cache of 24 hours or from OSV.dev. None when OSV.dev does not know the id.
    async fn vuln(&self, id: &str, cancel: &Cancel) -> Result<Option<Arc<OsvVuln>>> {
        if !valid_osv_id(id) {
            return Ok(None);
        }
        if let Some((at, v)) = self.cache.lock().unwrap_or_else(|e| e.into_inner()).get(id)
            && at.elapsed() < CACHE_LIFE
        {
            return Ok(Some(v.clone()));
        }
        let url = format!("{}/v1/vulns/{}", self.base, urlencode(id));
        let req = JsonRequest::get(&url, OSV_HOSTS, "OSV.dev", self.max_vuln);
        let Some(json) = self.net.fetch_json(&req, cancel).await? else { return Ok(None) };
        let unreadable = || EngineError::unavailable("OSV.dev sent a record that Moss cannot read.");
        let parsed: OsvVuln = serde_json::from_value(json).map_err(|_| unreadable())?;
        if parsed.id != id {
            return Err(unreadable());
        }
        let parsed = Arc::new(parsed);
        let mut cache = self.cache.lock().unwrap_or_else(|e| e.into_inner());
        cache.insert(id.to_owned(), (Instant::now(), parsed.clone()));
        while cache.len() > MAX_CACHE {
            let Some(oldest) = cache.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) else { break };
            cache.remove(&oldest);
        }
        Ok(Some(parsed))
    }

    /// The known problems of the packages: one finding for each problem of each package. The count is
    /// the number of records that Moss could not read (their findings have no details).
    pub async fn check(self: &Arc<Self>, pkgs: &[Pkg], cancel: &Cancel) -> Result<(Vec<DepFinding>, usize)> {
        // Only a plain name and version go out: never an address, a path or a token of a lockfile.
        let mut unique: Vec<Query> = Vec::new();
        let mut seen = HashSet::new();
        for p in pkgs {
            if !plain_name(&p.name) || !plain_version(p.ecosystem, &p.version) {
                continue;
            }
            let q = Query { ecosystem: p.ecosystem, name: p.name.clone(), version: p.version.clone() };
            if seen.insert(key_of(&q)) {
                unique.push(q);
            }
        }
        let ids = self.query_batch(&unique, cancel).await?;
        let ids_of: HashMap<String, Vec<String>> = unique.iter().map(key_of).zip(ids.iter().cloned()).collect();
        let mut all: Vec<String> = Vec::new();
        let mut known = HashSet::new();
        for id in ids.iter().flatten() {
            if known.insert(id.clone()) {
                all.push(id.clone());
            }
        }
        all.truncate(MAX_IDS);
        let all = Arc::new(all);
        let vulns: Arc<Mutex<HashMap<String, Arc<OsvVuln>>>> = Arc::new(Mutex::new(HashMap::new()));
        let next = Arc::new(AtomicUsize::new(0));
        let mut workers = tokio::task::JoinSet::new();
        for _ in 0..PARALLEL.min(all.len()) {
            let (this, all, vulns, next, cancel) = (self.clone(), all.clone(), vulns.clone(), next.clone(), cancel.clone());
            workers.spawn(async move {
                loop {
                    let i = next.fetch_add(1, AtomicOrdering::Relaxed);
                    let Some(id) = all.get(i) else { return };
                    // A record that does not come leaves its finding with no details.
                    if let Ok(Some(v)) = this.vuln(id, &cancel).await {
                        vulns.lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), v);
                    }
                }
            });
        }
        while workers.join_next().await.is_some() {}
        cancel.check().map_err(|_| stopped())?;
        let vulns = vulns.lock().unwrap_or_else(|e| e.into_inner());
        let mut findings = Vec::new();
        let mut unread = 0usize;
        for p in pkgs {
            let key = format!("{}\0{}\0{}", p.ecosystem.as_str(), p.name, p.version);
            for id in ids_of.get(&key).into_iter().flatten() {
                match vulns.get(id) {
                    Some(v) => findings.push(to_finding(v, p)),
                    None => {
                        unread += 1;
                        findings.push(unread_finding(id, p));
                    }
                }
            }
        }
        Ok((findings, unread))
    }
}

#[cfg(test)]
mod tests {
    use super::super::net::mock::{Reply, Server};
    use super::*;

    fn pkg(eco: Ecosystem, name: &str, version: &str) -> Pkg {
        Pkg { ecosystem: eco, name: name.into(), version: version.into(), file: "package-lock.json".into() }
    }

    fn vuln(text: &str) -> OsvVuln {
        serde_json::from_str(text).unwrap()
    }

    const GHSA: &str = r#"{
      "id": "GHSA-aaaa-bbbb-cccc", "summary": "Prototype pollution in lodash",
      "aliases": ["CVE-2020-8203", "not-a-cve"],
      "severity": [{"type": "CVSS_V3", "score": "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"}],
      "affected": [
        {"package": {"ecosystem": "npm", "name": "lodash"},
         "ranges": [{"type": "SEMVER", "events": [{"introduced": "0"}, {"fixed": "4.17.19"}, {"fixed": "4.17.21"}]}]},
        {"package": {"ecosystem": "npm", "name": "other"},
         "ranges": [{"type": "SEMVER", "events": [{"fixed": "9.9.9"}]}]}
      ],
      "references": [{"type": "WEB", "url": "http://insecure.test/x"}, {"type": "ADVISORY", "url": "https://github.com/advisories/GHSA-aaaa-bbbb-cccc"}, {"type": "WEB", "url": "https://example.test/fix"}]
    }"#;

    #[test]
    fn a_record_becomes_a_finding() {
        let p = pkg(Ecosystem::Npm, "lodash", "4.17.15");
        let f = to_finding(&vuln(GHSA), &p);
        assert_eq!(f.id, "GHSA-aaaa-bbbb-cccc");
        assert_eq!(f.aliases, ["CVE-2020-8203"]);
        assert_eq!(f.severity, Severity::Critical);
        assert_eq!(f.fixed.as_deref(), Some("4.17.19"));
        assert!(!f.malicious);
        // The advisory first, only https addresses.
        assert_eq!(f.references, ["https://github.com/advisories/GHSA-aaaa-bbbb-cccc", "https://example.test/fix"]);
        // No fixed version above the installed one: none.
        let new = to_finding(&vuln(GHSA), &pkg(Ecosystem::Npm, "lodash", "4.17.21"));
        assert_eq!(new.fixed, None);
    }

    #[test]
    fn severity_rules() {
        let v = |extra: &str| vuln(&format!("{{\"id\": \"X-1\", {extra} \"affected\": []}}"));
        assert_eq!(severity_of(&v("\"database_specific\": {\"severity\": \"MODERATE\"},"), &[]), Severity::Medium);
        assert_eq!(severity_of(&v("\"severity\": [{\"type\":\"CVSS_V3\",\"score\":\"7.5\"}],"), &[]), Severity::High);
        assert_eq!(severity_of(&v("\"severity\": [{\"type\":\"CVSS_V3\",\"score\":\"3.1\"},{\"type\":\"x\",\"score\":\"9.1\"}],"), &[]), Severity::Critical);
        assert_eq!(severity_of(&v("\"severity\": [{\"type\":\"x\",\"score\":\"medium\"}],"), &[]), Severity::Medium);
        assert_eq!(severity_of(&v(""), &[]), Severity::Unknown);
        let mal = vuln("{\"id\": \"MAL-2024-1\"}");
        assert_eq!(severity_of(&mal, &[]), Severity::Critical);
        let a = vuln("{\"id\": \"Y-1\", \"affected\": [{\"ecosystem_specific\": {\"severity\": \"HIGH\"}}]}");
        let aff = a.affected.clone().unwrap();
        assert_eq!(severity_of(&a, &aff), Severity::High);
        // A malicious package has no fixed version.
        let f = to_finding(&mal, &pkg(Ecosystem::Npm, "evil", "1.0.0"));
        assert!(f.malicious && f.fixed.is_none());
    }

    #[test]
    fn fixed_versions_are_plain_and_above() {
        let v = vuln(
            r#"{"id":"PYSEC-1","affected":[{"package":{"ecosystem":"PyPI","name":"Django"},"ranges":[{"type":"ECOSYSTEM","events":[{"fixed":"3.2.5"},{"fixed":"3.2.1"},{"fixed":"3.1\n9"},{"fixed":"2.0"}]},{"type":"GIT","events":[{"fixed":"3.2.2"}]}]}]}"#,
        );
        let f = to_finding(&v, &pkg(Ecosystem::PyPI, "django", "3.2.0"));
        assert_eq!(f.fixed.as_deref(), Some("3.2.1"));
    }

    fn mock(extra_vuln: &'static str) -> impl Fn(&super::super::net::mock::Seen) -> Reply {
        move |r| {
            if r.path == "/v1/querybatch" {
                let body: Value = serde_json::from_str(&r.body).unwrap();
                let results: Vec<Value> = body["queries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|q| match q["package"]["name"].as_str() {
                        Some("lodash") => json!({ "vulns": [{ "id": "GHSA-aaaa-bbbb-cccc" }, { "id": "GHSA-zzzz-zzzz-zzzz" }] }),
                        Some("evil") => json!({ "vulns": [{ "id": "MAL-2024-1" }] }),
                        _ => json!({}),
                    })
                    .collect();
                return Reply::json(&json!({ "results": results }).to_string());
            }
            match r.path.as_str() {
                "/v1/vulns/GHSA-aaaa-bbbb-cccc" => Reply::json(GHSA),
                "/v1/vulns/MAL-2024-1" => Reply::json(r#"{"id":"MAL-2024-1","summary":"Malicious code in evil"}"#),
                "/v1/vulns/GHSA-zzzz-zzzz-zzzz" => match extra_vuln {
                    "big" => Reply { declared: Some(5 * 1024 * 1024), ..Reply::json("{}") },
                    "error" => Reply::status(500),
                    _ => Reply::status(404),
                },
                _ => Reply::status(404),
            }
        }
    }

    #[tokio::test]
    async fn checks_packages_with_a_mock_server() {
        let server = Server::start(mock("missing")).await;
        let net = Arc::new(Net::local().unwrap());
        let osv = Arc::new(OsvClient::with_base(net, &server.base));
        let pkgs = vec![
            pkg(Ecosystem::Npm, "lodash", "4.17.15"),
            pkg(Ecosystem::Npm, "lodash", "4.17.15"),
            pkg(Ecosystem::Npm, "evil", "1.0.0"),
            pkg(Ecosystem::Npm, "clean", "2.0.0"),
            // A name or a version that is not plain never goes out.
            pkg(Ecosystem::Npm, "https://private.test/x", "1.0.0"),
            pkg(Ecosystem::Npm, "weird", "1.0.0 || 2"),
        ];
        let (findings, unread) = osv.check(&pkgs, &Cancel::new()).await.unwrap();
        // Two findings for lodash (the same package twice gives its problems twice, once for each entry).
        let ids: Vec<(&str, &str)> = findings.iter().map(|f| (f.package.name.as_str(), f.id.as_str())).collect();
        assert!(ids.contains(&("lodash", "GHSA-aaaa-bbbb-cccc")) && ids.contains(&("evil", "MAL-2024-1")), "{ids:?}");
        let lodash = findings.iter().find(|f| f.id == "GHSA-aaaa-bbbb-cccc").unwrap();
        assert_eq!((lodash.severity, lodash.fixed.as_deref()), (Severity::Critical, Some("4.17.19")));
        let evil = findings.iter().find(|f| f.id == "MAL-2024-1").unwrap();
        assert!(evil.malicious && evil.severity == Severity::Critical && evil.fixed.is_none());
        // The record that OSV.dev does not have gives a finding with no details.
        assert_eq!(unread, 2);
        let unreadable = findings.iter().find(|f| f.id == "GHSA-zzzz-zzzz-zzzz").unwrap();
        assert_eq!(unreadable.severity, Severity::Unknown);
        assert_eq!(unreadable.references, ["https://osv.dev/vulnerability/GHSA-zzzz-zzzz-zzzz"]);
        // What went out: names, ecosystems and versions of plain packages, nothing else.
        let seen = server.requests();
        let batch: Vec<_> = seen.iter().filter(|r| r.path == "/v1/querybatch").collect();
        assert_eq!(batch.len(), 1);
        assert_eq!(batch[0].method, "POST");
        let sent: Value = serde_json::from_str(&batch[0].body).unwrap();
        let queries = sent["queries"].as_array().unwrap();
        assert_eq!(queries.len(), 3, "{sent}");
        for q in queries {
            let keys: Vec<&String> = q.as_object().unwrap().keys().collect();
            assert_eq!(keys, ["package", "version"]);
            let pk: Vec<&String> = q["package"].as_object().unwrap().keys().collect();
            assert_eq!(pk, ["ecosystem", "name"]);
        }
        assert!(!batch[0].body.contains("package-lock.json") && !batch[0].body.contains("private.test"));
        assert!(seen.iter().all(|r| r.headers.iter().all(|(k, _)| k != "cookie" && k != "authorization")));
        // A second check reads the records from the cache of 24 hours.
        let before = server.requests().iter().filter(|r| r.path.starts_with("/v1/vulns/GHSA-aaaa")).count();
        osv.check(&pkgs, &Cancel::new()).await.unwrap();
        let after = server.requests().iter().filter(|r| r.path.starts_with("/v1/vulns/GHSA-aaaa")).count();
        assert_eq!(before, after);
    }

    #[tokio::test]
    async fn an_error_or_a_too_large_record_does_not_stop_the_check() {
        for kind in ["error", "big"] {
            let server = Server::start(mock(kind)).await;
            let net = Arc::new(Net::local().unwrap());
            let mut osv = OsvClient::with_base(net, &server.base);
            osv.max_vuln = 1000;
            let osv = Arc::new(osv);
            let (findings, unread) = osv.check(&[pkg(Ecosystem::Npm, "lodash", "4.17.15")], &Cancel::new()).await.unwrap();
            assert_eq!(findings.len(), 2, "{kind}");
            assert_eq!(unread, 1, "{kind}");
        }
    }

    #[tokio::test]
    async fn a_failing_or_unreadable_batch_stops_the_check() {
        for reply in [Reply::status(503), Reply::json("{\"results\": 3}"), Reply::json("{\"results\": []}"), Reply::json("{\"results\":[{\"vulns\":[{\"id\":\"bad id\"}]}]}")] {
            let reply = Arc::new(Mutex::new(Some(reply)));
            let server = Server::start(move |_| {
                let r = reply.lock().unwrap().take();
                r.unwrap_or_else(|| Reply::status(500))
            })
            .await;
            let osv = Arc::new(OsvClient::with_base(Arc::new(Net::local().unwrap()), &server.base));
            let e = osv.check(&[pkg(Ecosystem::Npm, "lodash", "4.17.15")], &Cancel::new()).await.unwrap_err();
            assert_eq!(e.code, "E_UNAVAILABLE");
        }
    }

    #[tokio::test]
    async fn a_too_large_batch_answer_is_refused() {
        let server = Server::start(|_| Reply { declared: Some(100_000), ..Reply::json("{}") }).await;
        let mut osv = OsvClient::with_base(Arc::new(Net::local().unwrap()), &server.base);
        osv.max_batch = 1000;
        let e = Arc::new(osv).check(&[pkg(Ecosystem::Npm, "lodash", "4.17.15")], &Cancel::new()).await.unwrap_err();
        assert_eq!(e.code, "E_LIMIT");
    }

    #[tokio::test]
    async fn pages_of_ids_are_followed() {
        let server = Server::start(|r| {
            if r.path == "/v1/querybatch" {
                let body: Value = serde_json::from_str(&r.body).unwrap();
                let q = &body["queries"][0];
                return Reply::json(&match q.get("page_token").and_then(Value::as_str) {
                    None => json!({ "results": [{ "vulns": [{ "id": "A-1" }], "next_page_token": "t2" }] }),
                    Some("t2") => json!({ "results": [{ "vulns": [{ "id": "A-2" }] }] }),
                    _ => json!({ "results": [{}] }),
                }
                .to_string());
            }
            Reply::status(404)
        })
        .await;
        let osv = Arc::new(OsvClient::with_base(Arc::new(Net::local().unwrap()), &server.base));
        let (findings, _) = osv.check(&[pkg(Ecosystem::Npm, "p", "1.0.0")], &Cancel::new()).await.unwrap();
        let ids: Vec<&str> = findings.iter().map(|f| f.id.as_str()).collect();
        assert_eq!(ids, ["A-1", "A-2"]);
    }

    #[tokio::test]
    async fn a_stopped_check_ends_with_cancelled() {
        let server = Server::start(mock("missing")).await;
        let osv = Arc::new(OsvClient::with_base(Arc::new(Net::local().unwrap()), &server.base));
        let stop = Cancel::new();
        stop.cancel();
        let e = osv.check(&[pkg(Ecosystem::Npm, "lodash", "4.17.15")], &stop).await.unwrap_err();
        assert_eq!(e.code, "E_CANCELLED");
    }

    #[test]
    fn production_talks_to_osv_only() {
        let osv = OsvClient::new(Arc::new(Net::new().unwrap()));
        assert_eq!(osv.base, "https://api.osv.dev");
        assert_eq!(OSV_HOSTS, ["api.osv.dev"]);
    }
}
