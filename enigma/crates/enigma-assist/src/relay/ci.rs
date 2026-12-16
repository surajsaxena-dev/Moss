//! The environments of the deploy jobs:
//! - a GitHub workflow (".github/workflows/*.yml"): "environment: { name, url }";
//! - a GitLab pipeline (".gitlab-ci.yml"): "environment: { name, url }".
//!
//! The job names the environment and its address, so these are the surest places. A url that
//! the pipeline fills ("${{ steps.deploy.outputs.url }}", "https://$CI_ENVIRONMENT_SLUG.shop.dev")
//! is not a place.

use super::address::{is_http, re, read_address, strip_quotes};
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::flatten;
use regex::Regex;
use std::sync::LazyLock;

pub const GITHUB_KIND: &str = "GitHub environment";
pub const GITLAB_KIND: &str = "GitLab environment";

static GITHUB: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(?:^|/)\.github/workflows/[^/]+\.ya?ml$"));
static GITLAB: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)(?:^|/)(?:\.gitlab-ci\.ya?ml|\.gitlab/.+\.ya?ml)$"));
static JOB: LazyLock<Regex> = LazyLock::new(|| re(r"^(.+)\.environment(?:\.(name|url))?$"));
static NEXT_PAIR: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*[A-Za-z0-9_-]+\s*:"));
static PAIR: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*([A-Za-z0-9_-]+)\s*:\s*(.*?)\s*$"));

/// The pairs of a flow map: "{ name: staging, url: https://x }".
fn flow_map(value: &str) -> Vec<(String, String)> {
    let v = value.trim();
    let Some(inner) = v.strip_prefix('{').and_then(|r| r.strip_suffix('}')) else { return Vec::new() };
    // Split at each comma that a new "key:" follows.
    let mut parts: Vec<&str> = Vec::new();
    let mut start = 0;
    for (i, c) in inner.char_indices() {
        if c == ',' && NEXT_PAIR.is_match(&inner[i + 1..]) {
            parts.push(&inner[start..i]);
            start = i + 1;
        }
    }
    parts.push(&inner[start..]);
    parts
        .into_iter()
        .filter_map(|p| PAIR.captures(p).map(|m| (m[1].to_owned(), strip_quotes(&m[2]))))
        .collect()
}

struct Job {
    name: String,
    url: String,
    line: usize,
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let kind = if GITHUB.is_match(&file.path) { GITHUB_KIND } else { GITLAB_KIND };
    let mut jobs: Vec<(String, Job)> = Vec::new();
    for e in flatten(&file.text) {
        let Some(m) = JOB.captures(&e.key) else { continue };
        let job = m[1].to_owned();
        let at = match jobs.iter().position(|(k, _)| *k == job) {
            Some(i) => i,
            None => {
                jobs.push((job, Job { name: String::new(), url: String::new(), line: e.line }));
                jobs.len() - 1
            }
        };
        let env = &mut jobs[at].1;
        match m.get(2).map(|g| g.as_str()) {
            Some("name") => env.name = e.value,
            Some(_) => {
                env.url = e.value;
                env.line = e.line;
            }
            None => {
                if e.value.starts_with('{') {
                    for (k, v) in flow_map(&e.value) {
                        match k.as_str() {
                            "name" => env.name = v,
                            "url" => env.url = v,
                            _ => {}
                        }
                    }
                    env.line = e.line;
                } else if !e.value.is_empty() {
                    env.name = e.value;
                }
            }
        }
    }
    let mut out = Vec::new();
    for (_, env) in jobs {
        if env.url.is_empty() || !is_http(&env.url) {
            continue;
        }
        let Some(address) = read_address(&env.url, None) else { continue };
        out.push(Candidate::new(env.name, address, file, env.line, kind, 3));
    }
    out
}

fn wants(path: &str) -> bool {
    GITHUB.is_match(path) || GITLAB.is_match(path)
}

pub const DETECTOR: Detector = Detector { wants, find };
