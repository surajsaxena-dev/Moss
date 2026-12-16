//! DNS records in Terraform: aws_route53_record, cloudflare_record (and cloudflare_dns_record)
//! and google_dns_record_set. The name of each A, AAAA or CNAME record is a host, as https. A
//! short name ("api", "@") takes the zone of the record when the file names it. "${var.x}" and
//! "${local.x}" take the default of the same file; any other expression stays, and the merge
//! drops that host.
//!
//! The environment comes from the name ("staging-api.shop.dev"), the label of the resource or
//! the folders of the file. With no word, the place is prod, as a guess.

use super::address::{Address, dir_name, host_address, re};
use super::normalize::{first_env, host_word};
use super::types::{Candidate, Detector, PlaceFile};
use regex::Regex;
use std::collections::HashMap;
use std::sync::LazyLock;

pub const KIND: &str = "DNS record in Terraform";

const RECORDS: &[&str] = &["aws_route53_record", "cloudflare_record", "cloudflare_dns_record", "google_dns_record_set"];
const HOST_TYPES: &[&str] = &["A", "AAAA", "CNAME", "ALIAS"];

/// The zone types, with the attributes that hold the domain.
fn zone_keys(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "aws_route53_zone" => Some(&["name"]),
        "cloudflare_zone" => Some(&["zone", "name"]),
        "google_dns_managed_zone" => Some(&["dns_name"]),
        _ => None,
    }
}

static BLOCK_COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"(?s)/\*.*?\*/"));
static LINE_COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(?:#|//)"));
static RESOURCE: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^\s*(resource|data)\s+"([A-Za-z0-9_-]+)"\s+"([A-Za-z0-9_-]+)"\s*\{"#));
static VARIABLE: LazyLock<Regex> = LazyLock::new(|| re(r#"^\s*(variable)\s+"([A-Za-z0-9_-]+)"\s*\{"#));
static LOCALS: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(locals)\s*\{"));
static CLOSE: LazyLock<Regex> = LazyLock::new(|| re(r"\}\s*$"));
static ATTR: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*([A-Za-z0-9_-]+)\s*=\s*(.+?)\s*$"));
static STRING: LazyLock<Regex> = LazyLock::new(|| re(r#"^"((?:[^"\\]|\\.)*)""#));
static QUOTED: LazyLock<Regex> = LazyLock::new(|| re(r#""(?:[^"\\]|\\.)*""#));
static REFERENCE: LazyLock<Regex> =
    LazyLock::new(|| re(r"\$\{\s*((?:var|local)\.[A-Za-z0-9_-]+)\s*\}"));

#[derive(PartialEq, Eq, Clone, Copy)]
enum BlockKind {
    Resource,
    Data,
    Variable,
    Locals,
}

struct Attr {
    value: String,
    line: usize,
}

struct Block {
    kind: BlockKind,
    kind_type: String,
    label: String,
    /// The attributes at the top of the block: the text of a string, or the expression.
    attrs: Vec<(String, Attr)>,
}

impl Block {
    fn attr(&self, name: &str) -> Option<&Attr> {
        self.attrs.iter().find(|(n, _)| n == name).map(|(_, a)| a)
    }
}

/// The text without comments. Strings stay, with their "//" and "#".
fn strip_comments(text: &str) -> String {
    let no_blocks = BLOCK_COMMENT.replace_all(text, |c: &regex::Captures<'_>| {
        c[0].chars().map(|ch| if ch == '\n' { '\n' } else { ' ' }).collect::<String>()
    });
    no_blocks
        .split('\n')
        .map(|l| if LINE_COMMENT.is_match(l) { "" } else { l })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The blocks of a file, with their top attributes. Braces in strings do not count.
fn blocks_of(text: &str) -> Vec<Block> {
    let mut out = Vec::new();
    let clean = strip_comments(text);
    let mut block: Option<Block> = None;
    let mut depth: i64 = 0;
    for (i, original) in clean.split('\n').enumerate() {
        let mut line = original.to_owned();
        if block.is_none() {
            let head = RESOURCE
                .captures(&line)
                .map(|m| {
                    let kind = if &m[1] == "data" { BlockKind::Data } else { BlockKind::Resource };
                    (kind, m[2].to_owned(), m[3].to_owned())
                })
                .or_else(|| VARIABLE.captures(&line).map(|m| (BlockKind::Variable, String::new(), m[2].to_owned())))
                .or_else(|| LOCALS.captures(&line).map(|_| (BlockKind::Locals, String::new(), String::new())));
            let Some((kind, kind_type, label)) = head else { continue };
            block = Some(Block { kind, kind_type, label, attrs: Vec::new() });
            depth = 0;
            if let Some(at) = line.find('{') {
                line = line[at..].to_owned();
            }
        }
        let Some(current) = block.as_mut() else { continue };
        // A block on one line: 'variable "zone" { default = "shop.dev" }'.
        let body: String = if depth == 0 {
            CLOSE.replace(line.get(1..).unwrap_or(""), "").into_owned()
        } else if depth == 1 {
            line.clone()
        } else {
            String::new()
        };
        if !body.is_empty()
            && let Some(attr) = ATTR.captures(&body) {
                let name = attr[1].to_owned();
                if current.attr(&name).is_none() {
                    let raw = attr[2].to_owned();
                    let value = STRING.captures(&raw).map_or(raw.clone(), |s| s[1].to_owned());
                    current.attrs.push((name, Attr { value, line: i + 1 }));
                }
            }
        for ch in QUOTED.replace_all(&line, "\"\"").chars() {
            match ch {
                '{' => depth += 1,
                '}' => depth -= 1,
                _ => {}
            }
        }
        if depth <= 0 && line.contains('}')
            && let Some(done) = block.take() {
                out.push(done);
            }
    }
    out
}

/// Put the known defaults of the file in place of "${var.x}" and "${local.x}".
fn resolve(value: &str, known: &HashMap<String, String>) -> String {
    REFERENCE
        .replace_all(value, |c: &regex::Captures<'_>| known.get(&c[1]).cloned().unwrap_or_else(|| c[0].to_owned()))
        .into_owned()
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let blocks = blocks_of(&file.text);
    let mut known: HashMap<String, String> = HashMap::new();
    for b in &blocks {
        match b.kind {
            BlockKind::Variable => {
                if let Some(d) = b.attr("default")
                    && !d.value.contains(['{', '[']) {
                        known.insert(format!("var.{}", b.label), d.value.clone());
                    }
            }
            BlockKind::Locals => {
                for (k, v) in &b.attrs {
                    known.insert(format!("local.{k}"), v.value.clone());
                }
            }
            _ => {}
        }
    }
    // The zones by their address in the file ("aws_route53_zone.main").
    let mut zones: Vec<(String, String)> = Vec::new();
    for b in &blocks {
        let Some(keys) = zone_keys(&b.kind_type) else { continue };
        if b.kind != BlockKind::Resource && b.kind != BlockKind::Data {
            continue;
        }
        let Some(name) = keys.iter().filter_map(|k| b.attr(k)).map(|a| a.value.as_str()).find(|v| !v.is_empty()) else {
            continue;
        };
        let resolved = resolve(name, &known);
        let domain = resolved.strip_suffix('.').unwrap_or(&resolved).to_owned();
        let prefix = if b.kind == BlockKind::Data { "data." } else { "" };
        zones.push((format!("{prefix}{}.{}", b.kind_type, b.label), domain));
    }
    let only_zone = if zones.len() == 1 { zones.first().map(|(_, d)| d.clone()) } else { None };
    let zone_of = |b: &Block| -> Option<String> {
        for key in ["zone_id", "managed_zone", "zone"] {
            let reference = b.attr(key).map_or("", |a| a.value.as_str());
            for (addr, domain) in &zones {
                if reference.starts_with(&format!("{addr}.")) {
                    return Some(domain.clone());
                }
            }
        }
        only_zone.clone()
    };
    let mut out = Vec::new();
    for b in &blocks {
        if b.kind != BlockKind::Resource || !RECORDS.contains(&b.kind_type.as_str()) {
            continue;
        }
        if let Some(t) = b.attr("type")
            && !t.value.is_empty() && !HOST_TYPES.contains(&t.value.to_uppercase().as_str()) {
                continue;
            }
        let Some(name) = b.attr("name") else { continue };
        let resolved = resolve(&name.value, &known);
        let mut host = resolved.strip_suffix('.').unwrap_or(&resolved).to_lowercase();
        if host.is_empty() || host.starts_with('_') || host.starts_with('*') {
            continue;
        }
        if let Some(zone) = zone_of(b)
            && !zone.contains("${") {
                if host == "@" {
                    host = zone;
                } else if host != zone && !host.ends_with(&format!(".{zone}")) {
                    host = format!("{host}.{zone}");
                }
            }
        let Some(address) = host_address(&host, "https") else { continue };
        let word = host_word(&host).or_else(|| first_env(&[Some(&b.label), Some(dir_name(&file.path))]));
        let confidence = if word.is_some() { 2 } else { 1 };
        let found = Address { origin: address.origin, base_path: None };
        out.push(Candidate::new(word.unwrap_or_else(|| "production".to_owned()), found, file, name.line, KIND, confidence));
    }
    out
}

fn wants(path: &str) -> bool {
    path.to_lowercase().ends_with(".tf")
}

pub const DETECTOR: Detector = Detector { wants, find };
