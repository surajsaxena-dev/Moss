//! Kubernetes and Helm:
//! - an Ingress: each host of spec.rules, https when spec.tls covers it, and its path when the
//!   rule has one path;
//! - an OpenShift Route (spec.host) and a Gateway HTTPRoute (spec.hostnames);
//! - Helm values ("values-staging.yaml", "values.prod.yaml", "values.yaml"): the keys that
//!   hold a host or an address, https when the values turn on TLS.
//!
//! The environment comes from the namespace, the host, the folders or the name of the file.
//! With no word, the place is prod, with less confidence. A host that a template fills
//! ("{{ .Values.host }}") is not a place.

use super::address::{
    Address, address_path, base_name, dir_name, host_address, host_of, key_words, re, read_address, secret_key,
    store_key, strip_quotes,
};
use super::normalize::{env_word, first_env, host_word};
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::{Entry, flatten, value_of};
use regex::Regex;
use std::sync::LazyLock;

static YAML: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\.ya?ml$"));
static VALUES: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^values(?:[-.]([A-Za-z0-9_.-]+))?\.ya?ml$"));
static KIND_LINE: LazyLock<Regex> =
    LazyLock::new(|| re(r#"(?m)^kind:\s*["']?(Ingress|Route|HTTPRoute)["']?\s*$"#));
static DOC_MARK: LazyLock<Regex> = LazyLock::new(|| re(r"^---(?:\s|$)"));
static PATH_TAIL: LazyLock<Regex> = LazyLock::new(|| re(r"[(\[*$^?\\].*$"));
static TLS_KEY: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(?:^|\.)tls(?:\.|$)"));
static HOST_KEY: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^(?:host|hosts|hostname|hostnames|domain|domains)$"));
static HOST_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[a-z0-9-]+(\.[a-z0-9-]+)+$"));

/// Folders and names of the files that hold Kubernetes objects.
const K8S_WORDS: &[&str] = &[
    "k8s", "kube", "kubernetes", "deploy", "deployment", "deployments", "manifests", "helm", "chart", "charts", "infra",
    "ops", "overlays", "templates", "argocd", "gitops", "openshift", "ingress", "route", "routes", "gateway",
];

pub const INGRESS_KIND: &str = "Kubernetes ingress";
pub const ROUTE_KIND: &str = "OpenShift route";
pub const HTTP_ROUTE_KIND: &str = "Kubernetes HTTP route";
pub const HELM_KIND: &str = "Helm values";

fn wants(path: &str) -> bool {
    if !YAML.is_match(path) {
        return false;
    }
    if VALUES.is_match(base_name(path)) {
        return true;
    }
    key_words(path).iter().any(|w| K8S_WORDS.contains(&w.as_str()))
}

/// The items of a flow list "[a, b]", or the value itself.
fn list_of(value: &str) -> Vec<String> {
    let v = value.trim();
    if !v.starts_with('[') {
        return if v.is_empty() { Vec::new() } else { vec![v.to_owned()] };
    }
    let inner = v.strip_prefix('[').unwrap_or(v);
    let inner = inner.strip_suffix(']').unwrap_or(inner);
    inner.split(',').map(|s| strip_quotes(s.trim())).filter(|s| !s.is_empty()).collect()
}

/// True when a TLS host ("*.shop.dev" or "api.shop.dev") covers a host.
fn covers(tls: &[String], host: &str) -> bool {
    tls.iter().any(|t| {
        if t == host {
            return true;
        }
        let Some(suffix) = t.strip_prefix('*') else { return false };
        // "*.shop.dev" covers "api.shop.dev", not "a.b.shop.dev".
        suffix.starts_with('.')
            && host.strip_suffix(suffix).is_some_and(|label| !label.contains('.'))
    })
}

/// "/api" from "/api(/|$)(.*)" or "/api/*": the plain start of a path.
fn plain_path(path: &str) -> String {
    PATH_TAIL.replace(path, "").into_owned()
}

struct Document {
    text: String,
    first: usize,
}

fn documents(text: &str) -> Vec<Document> {
    let mut out = Vec::new();
    let mut lines: Vec<&str> = Vec::new();
    let mut first = 1;
    for (i, line) in text.split('\n').enumerate() {
        if DOC_MARK.is_match(line) {
            out.push(Document { text: lines.join("\n"), first });
            lines.clear();
            first = i + 2;
        } else {
            lines.push(line);
        }
    }
    out.push(Document { text: lines.join("\n"), first });
    out
}

struct Rule {
    host: String,
    line: usize,
    paths: Vec<String>,
}

/// The rules of one object: Ingress, Route or HTTPRoute.
fn rules_of(kind: &str, entries: &[Entry]) -> (Vec<Rule>, Vec<String>, bool) {
    let mut rules: Vec<Rule> = Vec::new();
    let mut tls: Vec<String> = Vec::new();
    let mut https = false;
    for e in entries {
        match kind {
            "Ingress" => match e.key.as_str() {
                "spec.tls.hosts.-" | "spec.tls.hosts" => tls.extend(list_of(&e.value)),
                "spec.rules.host" => rules.push(Rule { host: e.value.clone(), line: e.line, paths: Vec::new() }),
                "spec.rules.http.paths.path" => {
                    if let Some(last) = rules.last_mut() {
                        last.paths.push(e.value.clone());
                    }
                }
                _ => {}
            },
            "Route" => match e.key.as_str() {
                "spec.host" => rules.push(Rule { host: e.value.clone(), line: e.line, paths: Vec::new() }),
                "spec.path" => {
                    if let Some(last) = rules.last_mut() {
                        last.paths.push(e.value.clone());
                    }
                }
                "spec.tls.termination" => https = true,
                _ => {}
            },
            _ => {
                if e.key == "spec.hostnames.-" || e.key == "spec.hostnames" {
                    for host in list_of(&e.value) {
                        rules.push(Rule { host, line: e.line, paths: Vec::new() });
                    }
                    https = true;
                }
            }
        }
    }
    (rules, tls, https)
}

fn objects(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    for doc in documents(&file.text) {
        let Some(kind_match) = KIND_LINE.captures(&doc.text) else { continue };
        let kind = kind_match[1].to_owned();
        let kind_text = match kind.as_str() {
            "Ingress" => INGRESS_KIND,
            "Route" => ROUTE_KIND,
            _ => HTTP_ROUTE_KIND,
        };
        let entries = flatten(&doc.text);
        let (rules, tls, https) = rules_of(&kind, &entries);
        for rule in rules {
            let host = rule.host.to_lowercase();
            let scheme = if https || covers(&tls, &host) { "https" } else { "http" };
            let Some(address) = host_address(&host, scheme) else { continue };
            let mut paths: Vec<String> = Vec::new();
            for p in rule.paths.iter().map(|p| plain_path(p)).filter(|p| !p.is_empty() && p != "/") {
                if !paths.contains(&p) {
                    paths.push(p);
                }
            }
            let word = first_env(&[Some(value_of(&entries, "metadata.namespace"))])
                .or_else(|| host_word(&host))
                .or_else(|| first_env(&[Some(dir_name(&file.path)), Some(value_of(&entries, "metadata.name"))]));
            let found = Address {
                origin: address.origin,
                base_path: if paths.len() == 1 { paths.into_iter().next() } else { None },
            };
            let line = doc.first + rule.line - 1;
            out.push(Candidate::new(
                word.clone().unwrap_or_else(|| "production".to_owned()),
                found,
                file,
                line,
                kind_text,
                if word.is_some() { 3 } else { 2 },
            ));
        }
    }
    out
}

/// A host name with a dot ("api.shop.dev"), or an http address.
fn host_value(value: &str, scheme: &str) -> Option<Address> {
    let v = strip_quotes(value.trim());
    if super::address::starts_with_ci(&v, "http://") || super::address::starts_with_ci(&v, "https://") {
        return read_address(&v, None);
    }
    if !HOST_NAME.is_match(&v) {
        return None;
    }
    host_address(&v, scheme)
}

fn helm_values(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    let entries = flatten(&file.text);
    let from_name = VALUES.captures(base_name(&file.path)).and_then(|m| m.get(1)).map(|g| g.as_str().to_owned());
    let file_word = env_word(from_name.as_deref()).or_else(|| env_word(Some(dir_name(&file.path))));
    let tls_on = entries
        .iter()
        .any(|e| TLS_KEY.is_match(&e.key) && !e.value.is_empty() && e.value != "false" && e.value != "[]");
    for e in &entries {
        let path = e.key.strip_suffix(".-").unwrap_or(&e.key);
        let last = path.rfind('.').map_or(path, |i| &path[i + 1..]);
        let host_key = HOST_KEY.is_match(last);
        let skip = if host_key { secret_key(path) || store_key(path) } else { !address_path(path) };
        if skip {
            continue;
        }
        for value in list_of(&e.value) {
            let Some(address) = host_value(&value, if tls_on { "https" } else { "http" }) else { continue };
            let word = file_word.clone().or_else(|| host_word(host_of(&address.origin)));
            let confidence = if word.is_some() { 2 } else { 1 };
            out.push(Candidate::new(
                word.unwrap_or_else(|| "production".to_owned()),
                address,
                file,
                e.line,
                HELM_KIND,
                confidence,
            ));
        }
    }
    out
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    if VALUES.is_match(base_name(&file.path)) { helm_values(file) } else { objects(file) }
}

pub const DETECTOR: Detector = Detector { wants, find };
