//! Upgrades: the version bumps that fix the findings of a check, as proposed changes (`upgrade.ts` of
//! Rumi). Each change passes the same checks as any suggestion for one file (a clean path in the
//! project, no secret file, a text file under 1 MB, a diff under 1 MB): Moss shows it in "Changes to
//! write", and nothing changes on disk here.
//!
//! - npm: the spec in each package.json under the folder of the lockfile, in "dependencies",
//!   "devDependencies" and "optionalDependencies". The style stays: "^1.2.3" becomes "^1.2.5", "~1.2.3"
//!   "~1.2.5", "1.2.3" "1.2.5".
//! - PyPI: the "==" pin of a requirements file; the specs of pyproject.toml (PEP 621 and Poetry) next
//!   to poetry.lock or uv.lock.
//! - Go: the require line of go.mod. crates.io: the version of a dependency in each Cargo.toml under
//!   the folder of Cargo.lock.
//! - Other ecosystems get no change: the reason says what to do.

use super::cancel::Cancel;
use super::osv::DepFinding;
use super::versions::{Ecosystem, compare_versions, plain_version, pypi_name};
use super::walk::{WalkOptions, walk_repo};
use enigma_core::{EngineError, Result};
use regex::Regex;
use ring::digest::{SHA256, digest};
use serde::Serialize;
use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::path::Path;
use std::sync::LazyLock;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EditPair {
    pub old: String,
    pub new: String,
}

/// A change that Moss shows as a diff, and that you apply in Moss (`Suggestion` of Rumi).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Suggestion {
    pub id: String,
    pub path: String,
    pub summary: String,
    /// True for a new file.
    pub is_new: bool,
    /// The SHA-256 of the file when the change was made (null for a new file).
    pub base_sha: Option<String>,
    pub edits: Vec<EditPair>,
    pub diff: String,
    pub added: usize,
    pub removed: usize,
    pub created_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Skipped {
    pub finding_id: String,
    pub reason: String,
}

pub struct UpgradeResult {
    pub changes: Vec<Suggestion>,
    pub skipped: Vec<Skipped>,
}

/// A replacement of the bytes [start, end) of a text.
#[derive(Debug, Clone)]
pub struct Span {
    pub start: usize,
    pub end: usize,
    pub text: String,
}

/// What an editor found in one file: the replacements, and why a declaration has none.
#[derive(Debug, Default)]
pub struct Edit {
    pub spans: Vec<Span>,
    pub declared: bool,
    pub notes: Vec<String>,
}

struct Bump {
    ecosystem: Ecosystem,
    name: String,
    /// The installed version and the version that fixes all the chosen findings.
    from: String,
    to: String,
    lockfile: String,
    ids: BTreeSet<String>,
}

fn folder_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

fn base_of(path: &str) -> String {
    path.rsplit('/').next().unwrap_or(path).to_lowercase()
}

fn join(folder: &str, name: &str) -> String {
    if folder.is_empty() { name.to_owned() } else { format!("{folder}/{name}") }
}

enum Bumped {
    Spec(String),
    Already,
    Unsupported,
}

/// A version spec with an operator that Moss keeps: "^1.2.3", "~1.2", ">=1.0", "==2.0", "1.2.3".
fn bump_spec(spec: &str, to: &str, ecosystem: Ecosystem, ops: &[&str]) -> Bumped {
    static SPEC: LazyLock<Regex> =
        LazyLock::new(|| re(r"^(\^|~=|~|>=|===|==|=)?(\s*)v?(\d+(?:\.\d+){0,3}(?:[-.+]?[0-9A-Za-z.-]+)?)$"));
    static WILD: LazyLock<Regex> = LazyLock::new(|| re(r"(^|\.)[xX*](\.|$)"));
    let Some(m) = SPEC.captures(spec.trim()) else { return Bumped::Unsupported };
    let op = m.get(1).map_or("", |g| g.as_str());
    let version = &m[3];
    // A wildcard ("1.x", "2.*") is a range of its own.
    if !ops.contains(&op) || WILD.is_match(version) {
        return Bumped::Unsupported;
    }
    if compare_versions(ecosystem, version, to) != Ordering::Less {
        return Bumped::Already;
    }
    Bumped::Spec(format!("{op}{}{to}", &m[2]))
}

fn note_for(result: &Bumped, spec: &str, name: &str, to: &str) -> String {
    match result {
        Bumped::Already => format!("The range \"{spec}\" of {name} allows {to} already: update the lockfile."),
        _ => format!("The range \"{spec}\" of {name} is not one that Moss can raise."),
    }
}

/// The byte offset where each line starts, for the spans of line edits.
fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    starts.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
    starts
}

const NPM_SECTIONS: &[&str] = &["dependencies", "devDependencies", "optionalDependencies"];
const NPM_OPS: &[&str] = &["", "^", "~", "=", ">="];

struct Frame {
    obj: bool,
    key: Option<String>,
    last: Option<String>,
    expect_key: bool,
}

/// package.json: the string values of the key `name` in the dependency objects of the root.
pub fn npm_edit(text: &str, name: &str, to: &str) -> Edit {
    let mut out = Edit::default();
    let bytes = text.as_bytes();
    let mut stack: Vec<Frame> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if c == b'"' {
            let mut j = i + 1;
            while j < bytes.len() && bytes[j] != b'"' {
                j += if bytes[j] == b'\\' { 2 } else { 1 };
            }
            let Some(raw) = text.get(i..=j.min(bytes.len().saturating_sub(1))) else {
                return Edit { notes: vec!["This package.json is not valid JSON.".into()], ..Edit::default() };
            };
            let Ok(value) = serde_json::from_str::<String>(raw) else {
                return Edit { notes: vec!["This package.json is not valid JSON.".into()], ..Edit::default() };
            };
            let depth = stack.len();
            if let Some(top) = stack.last_mut() {
                if top.obj && top.expect_key {
                    top.last = Some(value);
                    top.expect_key = false;
                } else if top.obj && depth == 2 && NPM_SECTIONS.contains(&top.key.as_deref().unwrap_or("")) && top.last.as_deref() == Some(name) {
                    out.declared = true;
                    match bump_spec(&value, to, Ecosystem::Npm, NPM_OPS) {
                        Bumped::Spec(spec) => {
                            let escaped = serde_json::to_string(&spec).unwrap_or_default();
                            out.spans.push(Span { start: i + 1, end: j, text: escaped.trim_matches('"').to_owned() });
                        }
                        other => out.notes.push(note_for(&other, &value, name, to)),
                    }
                }
            }
            i = j + 1;
            continue;
        }
        if c == b'{' || c == b'[' {
            let key = stack.last().filter(|t| t.obj).and_then(|t| t.last.clone());
            stack.push(Frame { obj: c == b'{', key, last: None, expect_key: c == b'{' });
        } else if c == b'}' || c == b']' {
            stack.pop();
        } else if c == b','
            && let Some(top) = stack.last_mut().filter(|t| t.obj)
        {
            top.expect_key = true;
        }
        i += 1;
    }
    out
}

/// requirements*.txt: the "==" pin of the package. A pin with hashes needs its tool.
pub fn requirements_edit(text: &str, name: &str, to: &str) -> Edit {
    static PIN: LazyLock<Regex> = LazyLock::new(|| {
        re(r"^(\s*)([A-Za-z0-9][A-Za-z0-9._-]*)(\s*(?:\[[^\]]*\])?\s*)(===?)(\s*)([0-9][0-9A-Za-z.!+_-]*)(.*)$")
    });
    static HASH: LazyLock<Regex> = LazyLock::new(|| re(r"--hash[=\s]"));
    static CONT: LazyLock<Regex> = LazyLock::new(|| re(r"\\\s*$"));
    static HASH_START: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*--hash"));
    let mut out = Edit::default();
    let lines: Vec<&str> = text.split('\n').collect();
    let starts = line_starts(text);
    for (i, line) in lines.iter().enumerate() {
        let Some(m) = PIN.captures(line) else { continue };
        if pypi_name(&m[2]) != name {
            continue;
        }
        out.declared = true;
        let next = lines.get(i + 1).copied().unwrap_or("");
        if HASH.is_match(line) || (CONT.is_match(line) && HASH_START.is_match(next)) {
            out.notes.push(format!("The pin of {name} has hashes. Update the file with the tool that made it."));
            continue;
        }
        if compare_versions(Ecosystem::PyPI, &m[6], to) != Ordering::Less {
            out.notes.push(format!("The pin of {name} is at {} already.", &m[6]));
            continue;
        }
        let at = starts[i] + m[1].len() + m[2].len();
        let start = at + m[3].len() + m[4].len() + m[5].len();
        out.spans.push(Span { start, end: start + m[6].len(), text: to.to_owned() });
    }
    out
}

const PEP621_TABLES: &[&str] = &["project", "project.optional-dependencies", "dependency-groups"];
const PEP508_OPS: &[&str] = &["==", "===", ">="];
const POETRY_OPS: &[&str] = &["", "^", "~", "==", ">="];

/// pyproject.toml: PEP 621 requirements ("name>=1.0") and Poetry specs (name = "^1.0").
pub fn pyproject_edit(text: &str, name: &str, to: &str) -> Edit {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$"));
    static POETRY_DEPS: LazyLock<Regex> = LazyLock::new(|| re(r"^tool\.poetry(?:\.group\.[^.]+)?\.(?:dev-)?dependencies$"));
    static POETRY_DEP_TABLE: LazyLock<Regex> = LazyLock::new(|| re(r"^tool\.poetry(?:\.group\.[^.]+)?\.(?:dev-)?dependencies\.(.+)$"));
    static QUOTED: LazyLock<Regex> = LazyLock::new(|| re(r#""([^"\n]*)"|'([^'\n]*)'"#));
    static REQ: LazyLock<Regex> =
        LazyLock::new(|| re(r"^(\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*)([^;]*?)(\s*(?:;.*)?)$"));
    static VERSION_LINE: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\s*version\s*=\s*)(["'])([^"']*)(["'])"#));
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\s*)(["']?)([A-Za-z0-9][A-Za-z0-9._-]*)(["']?)(\s*=\s*)(.*)$"#));
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r#"^(["'])([^"']*)(["'])"#));
    static INLINE: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\{.*?\bversion\s*=\s*)(["'])([^"']*)(["'])"#));
    let mut out = Edit::default();
    let starts = line_starts(text);
    let mut table = String::new();
    let bump = |out: &mut Edit, spec: &str, ops: &[&str], start: usize| {
        out.declared = true;
        match bump_spec(spec, to, Ecosystem::PyPI, ops) {
            Bumped::Spec(s) => out.spans.push(Span { start, end: start + spec.len(), text: s }),
            other => out.notes.push(note_for(&other, spec, name, to)),
        }
    };
    for (i, line) in text.split('\n').enumerate() {
        if let Some(h) = HEADER.captures(line) {
            table = h[1].split_whitespace().collect::<String>().replace(['"', '\''], "");
            continue;
        }
        let line_start = starts[i];
        if PEP621_TABLES.contains(&table.as_str()) {
            // A requirement in double quotes can have single quotes inside, and the other way round.
            for q in QUOTED.captures_iter(line) {
                let Some(whole) = q.get(0) else { continue };
                let Some(content_m) = q.get(1).or_else(|| q.get(2)) else { continue };
                let content = content_m.as_str();
                let Some(r) = REQ.captures(content) else { continue };
                if pypi_name(&r[2]) != name {
                    continue;
                }
                let spec = r[3].trim();
                let head = content.split(';').next().unwrap_or(content);
                if spec.is_empty() || head.contains(',') {
                    out.declared = true;
                    out.notes.push(format!("The requirement \"{content}\" is not one that Moss can raise."));
                    continue;
                }
                let at = line_start + whole.start() + 1 + r[1].len();
                bump(&mut out, spec, PEP508_OPS, at + r[3].find(spec).unwrap_or(0));
            }
            continue;
        }
        if let Some(sub) = POETRY_DEP_TABLE.captures(&table) {
            if let Some(v) = VERSION_LINE.captures(line)
                && v[2] == v[4]
                && pypi_name(&sub[1]) == name
            {
                bump(&mut out, &v[3], POETRY_OPS, line_start + v[1].len() + 1);
            }
            continue;
        }
        if !POETRY_DEPS.is_match(&table) {
            continue;
        }
        let Some(m) = ENTRY.captures(line) else { continue };
        if m[2] != m[4] || pypi_name(&m[3]) != name {
            continue;
        }
        let rhs = &m[6];
        let rhs_at = line_start + line.len() - rhs.len();
        if let Some(plain) = PLAIN.captures(rhs).filter(|p| p[1] == p[3]) {
            bump(&mut out, &plain[2], POETRY_OPS, rhs_at + 1);
        } else if let Some(inline) = INLINE.captures(rhs).filter(|p| p[2] == p[4]) {
            bump(&mut out, &inline[3], POETRY_OPS, rhs_at + inline[1].len() + 1);
        } else {
            out.declared = true;
            out.notes.push(format!("The entry of {name} in pyproject.toml has no version that Moss can raise."));
        }
    }
    out
}

/// go.mod: the version of the module on its require line, alone or in a block.
pub fn go_mod_edit(text: &str, name: &str, to: &str) -> Edit {
    static OPEN: LazyLock<Regex> = LazyLock::new(|| re(r"^([a-z]+)\s*\($"));
    static IN_BLOCK: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\s*"?)([^\s"]+)("?\s+)(v\S+)"#));
    static SINGLE: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\s*require\s+"?)([^\s"]+)("?\s+)(v\S+)"#));
    let mut out = Edit::default();
    let want = if to.starts_with('v') { to.to_owned() } else { format!("v{to}") };
    let starts = line_starts(text);
    let mut block: Option<String> = None;
    for (i, line) in text.split('\n').enumerate() {
        let code = line.split("//").next().unwrap_or("").trim();
        let m = if let Some(b) = &block {
            if code == ")" {
                block = None;
                None
            } else if b == "require" {
                IN_BLOCK.captures(line)
            } else {
                None
            }
        } else if let Some(open) = OPEN.captures(code) {
            block = Some(open[1].to_owned());
            None
        } else {
            SINGLE.captures(line)
        };
        let Some(m) = m else { continue };
        if &m[2] != name {
            continue;
        }
        out.declared = true;
        if compare_versions(Ecosystem::Go, &m[4][1..], to) != Ordering::Less {
            out.notes.push(format!("go.mod asks for {name} {} already.", &m[4]));
            continue;
        }
        let start = starts[i] + m[1].len() + name.len() + m[3].len();
        out.spans.push(Span { start, end: start + m[4].len(), text: want.clone() });
    }
    out
}

const CARGO_OPS: &[&str] = &["", "^", "~", "=", ">="];

fn crate_name(name: &str) -> String {
    name.replace('_', "-")
}

/// Cargo.toml: `name = "1.2"`, `name = { version = "1.2", … }` and `[dependencies.name]`.
pub fn cargo_edit(text: &str, name: &str, to: &str) -> Edit {
    static HEADER: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(?:#.*)?$"));
    static DEPS: LazyLock<Regex> = LazyLock::new(|| re(r"(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)$"));
    static DEP_TABLE: LazyLock<Regex> =
        LazyLock::new(|| re(r"(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)\.([A-Za-z0-9_-]+)$"));
    static VERSION_LINE: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\s*version\s*=\s*)(["'])([^"']*)(["'])"#));
    static ENTRY: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\s*)(["']?)([A-Za-z0-9_-]+)(["']?)(\s*=\s*)(.*)$"#));
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r#"^(["'])([^"']*)(["'])"#));
    static INLINE: LazyLock<Regex> = LazyLock::new(|| re(r#"^(\{.*?\bversion\s*=\s*)(["'])([^"']*)(["'])"#));
    static RENAMED: LazyLock<Regex> = LazyLock::new(|| re(r"\bpackage\s*="));
    let mut out = Edit::default();
    let starts = line_starts(text);
    let mut table = String::new();
    let bump = |out: &mut Edit, spec: &str, start: usize| {
        out.declared = true;
        match bump_spec(spec, to, Ecosystem::Crates, CARGO_OPS) {
            Bumped::Spec(s) => out.spans.push(Span { start, end: start + spec.len(), text: s }),
            other => out.notes.push(note_for(&other, spec, name, to)),
        }
    };
    for (i, line) in text.split('\n').enumerate() {
        if let Some(h) = HEADER.captures(line) {
            table = h[1].split_whitespace().collect();
            continue;
        }
        let line_start = starts[i];
        if let Some(sub) = DEP_TABLE.captures(&table) {
            if let Some(v) = VERSION_LINE.captures(line)
                && v[2] == v[4]
                && crate_name(&sub[1]) == crate_name(name)
            {
                bump(&mut out, &v[3], line_start + v[1].len() + 1);
            }
            continue;
        }
        if !DEPS.is_match(&table) {
            continue;
        }
        let Some(m) = ENTRY.captures(line) else { continue };
        if m[2] != m[4] || crate_name(&m[3]) != crate_name(name) {
            continue;
        }
        let rhs = &m[6];
        // A renamed dependency ("package = …") is another crate under this name.
        if RENAMED.is_match(rhs) {
            continue;
        }
        let rhs_at = line_start + line.len() - rhs.len();
        if let Some(plain) = PLAIN.captures(rhs).filter(|p| p[1] == p[3]) {
            bump(&mut out, &plain[2], rhs_at + 1);
        } else if let Some(inline) = INLINE.captures(rhs).filter(|p| p[2] == p[4]) {
            bump(&mut out, &inline[3], rhs_at + inline[1].len() + 1);
        } else {
            out.declared = true;
            out.notes.push(format!("The entry of {name} in Cargo.toml has no version: it can come from the workspace."));
        }
    }
    out
}

/// Why an ecosystem or a lockfile gets no change, with what to do.
fn no_change_reason(f: &DepFinding) -> Option<String> {
    let name = &f.package.name;
    if f.malicious {
        return Some(format!("{name} is a malicious package. No version of it is safe: remove it."));
    }
    let Some(fixed) = f.fixed.as_deref() else {
        return Some(format!("No fixed version of {name} is known yet."));
    };
    // A sealed result of an older Moss can hold a version that this one does not write.
    if !plain_version(f.package.ecosystem, fixed) {
        return Some(format!("The fixed version of {name} has a form that Moss does not write into a file."));
    }
    match f.package.ecosystem {
        Ecosystem::RubyGems => Some(format!("Moss makes no change for RubyGems yet. Run \"bundle update {name}\" in a terminal.")),
        Ecosystem::Packagist => Some(format!("Moss makes no change for Composer yet. Run \"composer update {name}\" in a terminal.")),
        Ecosystem::Maven => Some(format!("Moss makes no change for Maven yet. Set {name} to {fixed} in the build file.")),
        Ecosystem::PyPI if base_of(&f.package.file) == "pipfile.lock" => {
            Some(format!("Moss does not change a Pipfile yet. Run \"pipenv update {name}\" in a terminal."))
        }
        _ => None,
    }
}

/// The command that updates the lockfile after a change of a manifest.
fn lock_hint(b: &Bump) -> String {
    match base_of(&b.lockfile).as_str() {
        "pnpm-lock.yaml" => "Then run \"pnpm install\" to update the lockfile.".to_owned(),
        "yarn.lock" => "Then run \"yarn install\" to update the lockfile.".to_owned(),
        "package-lock.json" | "npm-shrinkwrap.json" => "Then run \"npm install\" to update the lockfile.".to_owned(),
        "poetry.lock" => "Then run \"poetry lock\" to update poetry.lock.".to_owned(),
        "uv.lock" => "Then run \"uv lock\" to update uv.lock.".to_owned(),
        "go.sum" | "go.mod" => "Then run \"go mod tidy\" to update go.sum.".to_owned(),
        "cargo.lock" => format!("Then run \"cargo update -p {}\" to update Cargo.lock.", b.name),
        _ => String::new(),
    }
}

/// The edits of a change: each changed line, with the lines around it until its old text is once in
/// the file. Windows that overlap or touch become one edit.
pub fn line_edits(before: &str, after: &str) -> Vec<EditPair> {
    let a: Vec<&str> = before.split('\n').collect();
    let b: Vec<&str> = after.split('\n').collect();
    if a.len() != b.len() {
        return vec![EditPair { old: before.to_owned(), new: after.to_owned() }];
    }
    let count = |part: &str| before.matches(part).count();
    let mut windows: Vec<(usize, usize)> = Vec::new();
    for i in 0..a.len() {
        if a[i] == b[i] {
            continue;
        }
        let (mut lo, mut hi) = (i, i);
        while count(&a[lo..=hi].join("\n")) > 1 && (lo > 0 || hi < a.len() - 1) {
            lo = lo.saturating_sub(1);
            if hi < a.len() - 1 {
                hi += 1;
            }
        }
        windows.push((lo, hi));
    }
    windows.sort();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for w in windows {
        match merged.last_mut() {
            Some(last) if w.0 <= last.1 + 1 => last.1 = last.1.max(w.1),
            _ => merged.push(w),
        }
    }
    merged
        .into_iter()
        .map(|(lo, hi)| EditPair { old: a[lo..=hi].join("\n"), new: b[lo..=hi].join("\n") })
        .collect()
}

/// Apply the replacements of an edit to a text. A replacement that overlaps an earlier one is dropped.
pub fn apply_spans(text: &str, spans: &[Span]) -> String {
    let mut sorted: Vec<&Span> = spans.iter().collect();
    sorted.sort_by_key(|s| s.start);
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for s in sorted {
        if s.start < at || s.end > text.len() || !text.is_char_boundary(s.start) || !text.is_char_boundary(s.end) {
            continue;
        }
        out.push_str(&text[at..s.start]);
        out.push_str(&s.text);
        at = s.end;
    }
    out.push_str(&text[at..]);
    out
}

// ---------------------------------------------------------------------------
// The suggestion of a change (`agent/suggest.ts` of Rumi) and the unified diff (`util/diff.ts`)
// ---------------------------------------------------------------------------

const MAX_TEXT: usize = 1024 * 1024;
const MAX_DIFF: usize = 1024 * 1024;
/// The longest edit script that Myers looks for. A longer one becomes one hunk.
const MAX_D: usize = 2000;
/// More lines than this in the changed middle also become one hunk, so a diff stays fast and small.
const MAX_LINES: usize = 20_000;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Op {
    Same,
    Del,
    Add,
}

type Ops<'a> = Vec<(Op, &'a str)>;

/// The edit script between two lists of lines, or None when it is too long.
fn myers<'a>(a: &[&'a str], b: &[&'a str]) -> Option<Ops<'a>> {
    let (n, m) = (a.len() as i64, b.len() as i64);
    if (n + m) as usize > MAX_LINES {
        return None;
    }
    let max = ((n + m) as usize).min(MAX_D) as i64;
    let offset = max + 1;
    let mut v = vec![0i64; (2 * max + 3) as usize];
    // The band of V that each step reads, kept for the way back.
    let mut trace: Vec<(i64, Vec<i64>)> = Vec::new();
    for d in 0..=max {
        let lo = (offset - d - 1).max(0);
        let hi = (v.len() as i64).min(offset + d + 2);
        trace.push((lo, v[lo as usize..hi as usize].to_vec()));
        let mut k = -d;
        while k <= d {
            let at = |i: i64| v[(offset + i) as usize];
            let mut x = if k == -d || (k != d && at(k - 1) < at(k + 1)) { at(k + 1) } else { at(k - 1) + 1 };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[(offset + k) as usize] = x;
            if x >= n && y >= m {
                return Some(backtrack(&trace, a, b, offset));
            }
            k += 2;
        }
    }
    None
}

fn backtrack<'a>(trace: &[(i64, Vec<i64>)], a: &[&'a str], b: &[&'a str], offset: i64) -> Ops<'a> {
    let mut ops: Ops<'a> = Vec::new();
    let (mut x, mut y) = (a.len() as i64, b.len() as i64);
    for d in (0..trace.len() as i64).rev() {
        let (lo, data) = &trace[d as usize];
        let at = |k: i64| data.get((offset + k - lo) as usize).copied().unwrap_or(0);
        let k = x - y;
        let prev_k = if k == -d || (k != d && at(k - 1) < at(k + 1)) { k + 1 } else { k - 1 };
        let prev_x = at(prev_k);
        let prev_y = prev_x - prev_k;
        while x > prev_x && y > prev_y {
            ops.push((Op::Same, a[(x - 1) as usize]));
            x -= 1;
            y -= 1;
        }
        if d > 0 {
            if x == prev_x {
                ops.push((Op::Add, b[(y - 1) as usize]));
            } else {
                ops.push((Op::Del, a[(x - 1) as usize]));
            }
        }
        x = prev_x;
        y = prev_y;
    }
    ops.reverse();
    ops
}

fn split_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<&str> = text.split('\n').collect();
    if out.last() == Some(&"") {
        out.pop();
    }
    out
}

/// The unified diff of two texts, line by line, with three lines of context, as `git diff` writes it.
pub fn unified_diff(path: &str, before: &str, after: &str) -> String {
    const CONTEXT: usize = 3;
    if before == after {
        return String::new();
    }
    let a = split_lines(before);
    let b = split_lines(after);
    let mut head = 0;
    while head < a.len() && head < b.len() && a[head] == b[head] {
        head += 1;
    }
    let mut tail = 0;
    while tail < a.len() - head && tail < b.len() - head && a[a.len() - 1 - tail] == b[b.len() - 1 - tail] {
        tail += 1;
    }
    let mid_a = &a[head..a.len() - tail];
    let mid_b = &b[head..b.len() - tail];
    let middle = myers(mid_a, mid_b).unwrap_or_else(|| {
        mid_a.iter().map(|l| (Op::Del, *l)).chain(mid_b.iter().map(|l| (Op::Add, *l))).collect()
    });
    let mut ops: Ops = a[..head].iter().map(|l| (Op::Same, *l)).collect();
    ops.extend(middle);
    ops.extend(a[a.len() - tail..].iter().map(|l| (Op::Same, *l)));
    let changed: Vec<bool> = ops.iter().map(|(op, _)| *op != Op::Same).collect();
    let mut out: Vec<String> = vec![
        format!("--- {}", if before.is_empty() { "/dev/null".to_owned() } else { format!("a/{path}") }),
        format!("+++ b/{path}"),
    ];
    let mut i = 0;
    while i < ops.len() {
        if !changed[i] {
            i += 1;
            continue;
        }
        let start = i.saturating_sub(CONTEXT);
        let mut end = i;
        // Extend the hunk while the next change is near.
        loop {
            while end < ops.len() && changed[end] {
                end += 1;
            }
            let mut gap = end;
            while gap < ops.len() && !changed[gap] && gap - end < CONTEXT * 2 {
                gap += 1;
            }
            if gap < ops.len() && changed[gap] {
                end = gap;
            } else {
                break;
            }
        }
        let stop = ops.len().min(end + CONTEXT);
        let (mut old_line, mut new_line) = (1usize, 1usize);
        for (op, _) in &ops[..start] {
            if *op != Op::Add {
                old_line += 1;
            }
            if *op != Op::Del {
                new_line += 1;
            }
        }
        let body = &ops[start..stop];
        let old_count = body.iter().filter(|(op, _)| *op != Op::Add).count();
        let new_count = body.iter().filter(|(op, _)| *op != Op::Del).count();
        out.push(format!(
            "@@ -{},{} +{},{} @@",
            if old_count == 0 { old_line - 1 } else { old_line },
            old_count,
            if new_count == 0 { new_line - 1 } else { new_line },
            new_count
        ));
        for (op, line) in body {
            let mark = match op {
                Op::Same => ' ',
                Op::Del => '-',
                Op::Add => '+',
            };
            out.push(format!("{mark}{line}"));
        }
        i = stop;
    }
    format!("{}\n", out.join("\n"))
}

/// Apply edits to a text: each "old" must be in the text once.
fn apply_edits(text: &str, edits: &[EditPair]) -> Result<String> {
    let mut out = text.to_owned();
    for (i, e) in edits.iter().enumerate() {
        let n = i + 1;
        if e.old.is_empty() {
            return Err(EngineError::invalid(format!("Edit {n} has no old text. Only a new file can have an empty old text.")));
        }
        let Some(at) = out.find(&e.old) else {
            return Err(EngineError::invalid(format!("The old text of edit {n} is not in the file.")));
        };
        let step = e.old.chars().next().map_or(1, char::len_utf8);
        if out[at + step..].contains(&e.old) {
            return Err(EngineError::invalid(format!("The old text of edit {n} is in the file more than once.")));
        }
        out = format!("{}{}{}", &out[..at], e.new, &out[at + e.old.len()..]);
    }
    Ok(out)
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn new_id(prefix: &str, n: usize) -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";
    let bytes: [u8; 10] = enigma_core::store::random_bytes();
    let tail: String = bytes.iter().take(n).map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect();
    format!("{prefix}_{tail}")
}

/// A text file of the project: its text and its SHA-256, or None for a missing, large or binary file.
fn read_project_text(root: &Path, rel: &str) -> Option<(String, String)> {
    if enigma_core::paths::check_rel(rel).is_err() || enigma_core::paths::is_git_internal(rel) {
        return None;
    }
    let abs = enigma_core::paths::resolve(root, rel).ok()?;
    let bytes = super::walk::read_small(&abs, MAX_TEXT as u64)?;
    let sha = hex(digest(&SHA256, &bytes).as_ref());
    String::from_utf8(bytes).ok().map(|t| (t, sha))
}

/// Check a change of one file and make the suggestion that Moss shows. Nothing changes on disk.
fn make_suggestion(root: &Path, rel: &str, edits: Option<&[EditPair]>, content: Option<&str>, summary: &str) -> Result<Suggestion> {
    if rel.is_empty() || enigma_git::secret_reason(rel).is_some() {
        return Err(EngineError::new("E_SECRET_FILE", "Moss does not suggest changes to this path."));
    }
    let (before, base_sha) = match read_project_text(root, rel) {
        Some((t, sha)) => (t, Some(sha)),
        None => return Err(EngineError::not_found("Moss suggests changes only to text files under 1 MB.")),
    };
    let (after, edit_list) = match (edits, content) {
        (Some(e), _) => (apply_edits(&before, e)?, e.to_vec()),
        (None, Some(c)) => (c.to_owned(), vec![EditPair { old: before.clone(), new: c.to_owned() }]),
        (None, None) => return Err(EngineError::invalid("The change has no body.")),
    };
    if after == before {
        return Err(EngineError::invalid("The change does not change the file."));
    }
    if after.len() > MAX_TEXT {
        return Err(EngineError::limit("The file after the change is larger than 1 MB. Suggest a smaller change."));
    }
    let diff = unified_diff(rel, &before, &after);
    if diff.len() > MAX_DIFF {
        return Err(EngineError::limit("The diff of the change is larger than 1 MB. Suggest a smaller change."));
    }
    let lines: Vec<&str> = diff.split('\n').collect();
    Ok(Suggestion {
        id: new_id("sg", 10),
        path: rel.to_owned(),
        summary: summary.chars().take(400).collect(),
        is_new: false,
        base_sha,
        edits: edit_list,
        added: lines.iter().filter(|l| l.starts_with('+') && !l.starts_with("+++")).count(),
        removed: lines.iter().filter(|l| l.starts_with('-') && !l.starts_with("---")).count(),
        diff,
        created_at: enigma_core::time::now_iso(),
    })
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

const MAX_MANIFESTS: usize = 200;

/// The manifests that can name the package of a bump.
fn manifests_of(root: &Path, b: &Bump, cancel: &Cancel) -> Result<Vec<String>> {
    let folder = folder_of(&b.lockfile);
    match b.ecosystem {
        Ecosystem::PyPI => {
            return Ok(if base_of(&b.lockfile).starts_with("requirements") { vec![b.lockfile.clone()] } else { vec![join(folder, "pyproject.toml")] });
        }
        Ecosystem::Go => return Ok(vec![join(folder, "go.mod")]),
        _ => {}
    }
    let want = if b.ecosystem == Ecosystem::Npm { "package.json" } else { "cargo.toml" };
    let only = |n: &str| n == want;
    let walk = walk_repo(root, folder, &WalkOptions { max_entries: 100_000, max_depth: 30, names: Some(&only) }, cancel)?;
    Ok(walk.files.into_iter().take(MAX_MANIFESTS).map(|f| f.rel).collect())
}

fn edit_of(b: &Bump, path: &str, text: &str) -> Edit {
    match b.ecosystem {
        Ecosystem::Npm => npm_edit(text, &b.name, &b.to),
        Ecosystem::Go => go_mod_edit(text, &b.name, &b.to),
        Ecosystem::Crates => cargo_edit(text, &b.name, &b.to),
        _ if base_of(path).starts_with("requirements") => requirements_edit(text, &b.name, &b.to),
        _ => pyproject_edit(text, &b.name, &b.to),
    }
}

fn not_declared(b: &Bump) -> String {
    let (name, to) = (&b.name, &b.to);
    match b.ecosystem {
        Ecosystem::Npm => format!("No package.json names {name}: another package needs it. Update that package, or add an override for {name}@{to}."),
        Ecosystem::Go => format!("go.mod does not name {name}: another module needs it. Run \"go get {name}@v{to}\"."),
        Ecosystem::Crates => format!("No Cargo.toml names {name}: another crate needs it. Run \"cargo update -p {name}\"."),
        _ => format!("No requirement names {name} in this project: another package needs it."),
    }
}

struct FileChange {
    text: String,
    spans: Vec<Span>,
    lines: BTreeSet<String>,
    hints: BTreeSet<String>,
    names: HashSet<String>,
}

/// The changes that bump the packages of the chosen findings, and why the others get none. Blocking.
pub fn plan_upgrades(root: &Path, findings: &[DepFinding], finding_ids: &[String], cancel: &Cancel) -> Result<UpgradeResult> {
    let mut skipped: Vec<Skipped> = Vec::new();
    let mut skip = |finding_id: &str, reason: String| {
        if !skipped.iter().any(|s| s.finding_id == finding_id && s.reason == reason) {
            skipped.push(Skipped { finding_id: finding_id.to_owned(), reason });
        }
    };
    let mut bumps: BTreeMap<String, Bump> = BTreeMap::new();
    let mut ids_seen = HashSet::new();
    for id in finding_ids {
        if !ids_seen.insert(id.clone()) {
            continue;
        }
        let matches: Vec<&DepFinding> = findings.iter().filter(|f| &f.id == id).collect();
        if matches.is_empty() {
            skip(id, "No finding has this id in the last check of the project.".to_owned());
        }
        for f in matches {
            if let Some(reason) = no_change_reason(f) {
                skip(id, reason);
                continue;
            }
            let Some(fixed) = f.fixed.clone() else { continue };
            let p = &f.package;
            let name = if p.ecosystem == Ecosystem::PyPI { pypi_name(&p.name) } else { p.name.clone() };
            let key = format!("{}\0{name}\0{}", p.ecosystem.as_str(), p.file);
            match bumps.get_mut(&key) {
                None => {
                    bumps.insert(
                        key,
                        Bump { ecosystem: p.ecosystem, name, from: p.version.clone(), to: fixed, lockfile: p.file.clone(), ids: BTreeSet::from([id.clone()]) },
                    );
                }
                Some(bump) => {
                    bump.ids.insert(id.clone());
                    if compare_versions(p.ecosystem, &fixed, &bump.to) == Ordering::Greater {
                        bump.to = fixed;
                    }
                }
            }
        }
    }
    // The changes of each file: its text, its replacements and the words of each bump.
    let mut files: BTreeMap<String, FileChange> = BTreeMap::new();
    for b in bumps.values() {
        cancel.check()?;
        let mut notes: Vec<String> = Vec::new();
        let (mut declared, mut changed) = (false, false);
        for path in manifests_of(root, b, cancel)? {
            let text = match files.get(&path) {
                Some(f) => f.text.clone(),
                None => match read_project_text(root, &path) {
                    Some((t, _)) => t,
                    None => continue,
                },
            };
            let edit = edit_of(b, &path, &text);
            declared |= edit.declared;
            notes.extend(edit.notes);
            if edit.spans.is_empty() {
                continue;
            }
            changed = true;
            let file = files.entry(path).or_insert_with(|| FileChange {
                text,
                spans: Vec::new(),
                lines: BTreeSet::new(),
                hints: BTreeSet::new(),
                names: HashSet::new(),
            });
            file.spans.extend(edit.spans);
            let ids: Vec<&str> = b.ids.iter().take(3).map(String::as_str).collect();
            file.lines.insert(format!("{} {} → {} ({})", b.name, b.from, b.to, ids.join(", ")));
            file.names.insert(b.name.clone());
            let hint = lock_hint(b);
            if !hint.is_empty() {
                file.hints.insert(hint);
            }
        }
        if changed {
            continue;
        }
        let reason = if declared { notes.first().cloned().unwrap_or_else(|| not_declared(b)) } else { not_declared(b) };
        for id in &b.ids {
            skip(id, reason.clone());
        }
    }
    let mut changes = Vec::new();
    for (path, file) in &files {
        let after = apply_spans(&file.text, &file.spans);
        let summary = format!("Update {}. {}", file.lines.iter().cloned().collect::<Vec<_>>().join("; "), file.hints.iter().cloned().collect::<Vec<_>>().join(" "));
        let summary = summary.trim().to_owned();
        let made = make_suggestion(root, path, Some(&line_edits(&file.text, &after)), None, &summary)
            .or_else(|_| make_suggestion(root, path, None, Some(&after), &summary));
        match made {
            Ok(s) => changes.push(s),
            Err(error) => {
                let reason = format!("Moss cannot change {path}. {}", error.message);
                for b in bumps.values() {
                    if file.names.contains(&b.name) {
                        for id in &b.ids {
                            skip(id, reason.clone());
                        }
                    }
                }
            }
        }
    }
    Ok(UpgradeResult { changes, skipped })
}

#[cfg(test)]
mod tests {
    use super::super::lockfiles::Pkg;
    use super::super::osv::Severity;
    use std::collections::HashMap;
    use super::*;

    fn apply(text: &str, edit: &Edit) -> String {
        apply_spans(text, &edit.spans)
    }

    const PACKAGE_JSON: &str = r#"{
  "name": "demo",
  "dependencies": {
    "lodash": "^4.17.15",
    "tilde": "~1.2.3",
    "exact": "1.2.3",
    "ranged": ">1.0.0 <2.0.0",
    "wild": "1.x",
    "newer": "^5.0.0"
  },
  "devDependencies": { "lodash": "4.17.15" },
  "scripts": { "lodash": "echo ^4.17.15" },
  "overrides": { "lodash": "4.0.0" }
}
"#;

    #[test]
    fn npm_keeps_the_style_and_touches_only_the_dependency_objects() {
        let e = npm_edit(PACKAGE_JSON, "lodash", "4.17.21");
        let out = apply(PACKAGE_JSON, &e);
        assert!(out.contains("\"lodash\": \"^4.17.21\""), "{out}");
        assert!(out.contains("\"devDependencies\": { \"lodash\": \"4.17.21\" }"), "{out}");
        // The script and the overrides stay as they are.
        assert!(out.contains("\"scripts\": { \"lodash\": \"echo ^4.17.15\" }") && out.contains("\"overrides\": { \"lodash\": \"4.0.0\" }"));
        assert!(e.declared && e.notes.is_empty());
        let tilde = apply(PACKAGE_JSON, &npm_edit(PACKAGE_JSON, "tilde", "1.2.9"));
        assert!(tilde.contains("\"tilde\": \"~1.2.9\""));
        let exact = apply(PACKAGE_JSON, &npm_edit(PACKAGE_JSON, "exact", "1.3.0"));
        assert!(exact.contains("\"exact\": \"1.3.0\""));
        for (name, word) in [("ranged", "not one that Moss can raise"), ("wild", "not one that Moss can raise"), ("newer", "allows 5.0.0 already")] {
            let e = npm_edit(PACKAGE_JSON, name, "5.0.0");
            assert!(e.declared && e.spans.is_empty(), "{name}");
            assert!(e.notes[0].contains(word), "{:?}", e.notes);
        }
        let none = npm_edit(PACKAGE_JSON, "missing", "1.0.0");
        assert!(!none.declared && none.spans.is_empty());
        let broken = npm_edit("{ \"dependencies\": { \"a\": \"1.0.0", "a", "2.0.0");
        assert!(broken.spans.is_empty());
    }

    #[test]
    fn requirements_pins() {
        let text = "Django==3.2.0  # web\nrequests[security]==2.25.1\nPillow==9.0.0 \\\n    --hash=sha256:abc\nflask>=2.0\nsome_pkg==1.0\n";
        let out = apply(text, &requirements_edit(text, "django", "3.2.5"));
        assert!(out.starts_with("Django==3.2.5  # web\n"), "{out}");
        let out = apply(text, &requirements_edit(text, "requests", "2.31.0"));
        assert!(out.contains("requests[security]==2.31.0\n"));
        let hashed = requirements_edit(text, "pillow", "9.5.0");
        assert!(hashed.spans.is_empty() && hashed.notes[0].contains("has hashes"));
        let same = requirements_edit(text, "some-pkg", "1.0");
        assert!(same.notes[0].contains("already"));
        assert!(!requirements_edit(text, "flask", "2.1").declared);
    }

    #[test]
    fn pyproject_pep621_and_poetry() {
        let text = r#"[project]
name = "demo"
dependencies = [
  "Django>=3.2.0",
  'requests == 2.25.1 ; python_version >= "3.8"',
  "numpy>=1.0,<2",
  "flask",
]

[project.optional-dependencies]
dev = ["pytest>=7.0.0"]

[tool.poetry.dependencies]
python = "^3.9"
pyyaml = "^5.3.1"
Jinja2 = { version = "~3.0.0", extras = ["i18n"] }

[tool.poetry.group.dev.dependencies]
black = "22.1.0"

[tool.poetry.dependencies.click]
version = "^8.0.0"
"#;
        let go = |name: &str, to: &str| apply(text, &pyproject_edit(text, name, to));
        assert!(go("django", "3.2.5").contains("\"Django>=3.2.5\""));
        assert!(go("requests", "2.31.0").contains("'requests == 2.31.0 ; python_version >= \"3.8\"'"));
        assert!(go("pytest", "7.4.0").contains("dev = [\"pytest>=7.4.0\"]"));
        assert!(go("pyyaml", "5.4.1").contains("pyyaml = \"^5.4.1\""));
        assert!(go("jinja2", "3.1.2").contains("Jinja2 = { version = \"~3.1.2\", extras = [\"i18n\"] }"));
        assert!(go("black", "24.1.0").contains("black = \"24.1.0\""));
        assert!(go("click", "8.1.0").contains("version = \"^8.1.0\""));
        let range = pyproject_edit(text, "numpy", "1.5.0");
        assert!(range.declared && range.spans.is_empty() && range.notes[0].contains("not one that Moss can raise"));
        let bare = pyproject_edit(text, "flask", "2.0.0");
        assert!(bare.declared && bare.spans.is_empty());
    }

    #[test]
    fn go_mod_and_cargo_toml() {
        let go = "module x\n\ngo 1.21\n\nrequire github.com/gin-gonic/gin v1.6.3\n\nrequire (\n\tgolang.org/x/text v0.3.5 // indirect\n\tgithub.com/pkg/errors v0.9.1\n)\n";
        let out = apply(go, &go_mod_edit(go, "github.com/gin-gonic/gin", "1.9.1"));
        assert!(out.contains("require github.com/gin-gonic/gin v1.9.1\n"), "{out}");
        let out = apply(go, &go_mod_edit(go, "golang.org/x/text", "0.3.8"));
        assert!(out.contains("\tgolang.org/x/text v0.3.8 // indirect"), "{out}");
        assert!(go_mod_edit(go, "github.com/pkg/errors", "0.9.1").notes[0].contains("already"));
        assert!(!go_mod_edit(go, "example.test/none", "1.0.0").declared);

        let cargo = "[package]\nname = \"demo\"\nversion = \"0.1.0\"\n\n[dependencies]\nregex = \"1.5.0\"\ntime = { version = \"0.1.43\", features = [\"std\"] }\nserde_json = { workspace = true }\nrenamed = { package = \"regex\", version = \"1.0.0\" }\n\n[dependencies.tokio]\nversion = \"1.0\"\n\n[dev-dependencies]\nregex = \"=1.5.0\"\n";
        let out = apply(cargo, &cargo_edit(cargo, "regex", "1.5.5"));
        assert!(out.contains("regex = \"1.5.5\"") && out.contains("regex = \"=1.5.5\"") && out.contains("renamed = { package = \"regex\", version = \"1.0.0\" }"), "{out}");
        assert!(apply(cargo, &cargo_edit(cargo, "time", "0.1.45")).contains("time = { version = \"0.1.45\", features = [\"std\"] }"));
        assert!(apply(cargo, &cargo_edit(cargo, "tokio", "1.20.0")).contains("version = \"1.20.0\""));
        let ws = cargo_edit(cargo, "serde-json", "1.0.100");
        assert!(ws.declared && ws.spans.is_empty() && ws.notes[0].contains("workspace"));
    }

    #[test]
    fn diffs_are_unified_and_edits_are_unique() {
        let before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\nl\n";
        let after = "a\nb\nc\nd\nE\nf\ng\nh\ni\nj\nk\nL\n";
        let diff = unified_diff("x.txt", before, after);
        assert!(diff.starts_with("--- a/x.txt\n+++ b/x.txt\n@@ -2,11 +2,11 @@\n"), "{diff}");
        assert!(diff.contains("\n-e\n+E\n") && diff.contains("\n-l\n+L\n"), "{diff}");
        assert_eq!(unified_diff("x", "same", "same"), "");
        let new = unified_diff("n.txt", "", "one\ntwo\n");
        assert_eq!(new, "--- /dev/null\n+++ b/n.txt\n@@ -0,0 +1,2 @@\n+one\n+two\n");
        let edits = line_edits("x = 1\nx = 1\ny = 2\n", "x = 1\nx = 1\ny = 3\n");
        assert_eq!(edits, [EditPair { old: "y = 2".into(), new: "y = 3".into() }]);
        // A line that is twice in the file takes its neighbours with it.
        let edits = line_edits("a\nv = 1\nb\nv = 1\nc\n", "a\nv = 1\nb\nv = 2\nc\n");
        assert!(edits.len() == 1 && edits[0].old.contains('b') && edits[0].old.contains("v = 1"), "{edits:?}");
        assert_eq!(apply_edits("a\nv = 1\nb\nv = 1\nc\n", &edits).unwrap(), "a\nv = 1\nb\nv = 2\nc\n");
        assert!(apply_edits("x x", &[EditPair { old: "x".into(), new: "y".into() }]).is_err());
        assert!(apply_edits("x", &[EditPair { old: "z".into(), new: "y".into() }]).is_err());
        // The diff of a large change still comes.
        let a: String = (0..300).map(|i| format!("line {i}\n")).collect();
        let b: String = (0..300).map(|i| if i % 7 == 0 { format!("changed {i}\n") } else { format!("line {i}\n") }).collect();
        let d = unified_diff("big", &a, &b);
        assert_eq!(d.lines().filter(|l| l.starts_with('+') && !l.starts_with("+++")).count(), 43);
    }

    fn finding(id: &str, eco: Ecosystem, name: &str, version: &str, file: &str, fixed: Option<&str>) -> DepFinding {
        DepFinding {
            id: id.to_owned(),
            aliases: vec![],
            summary: String::new(),
            severity: Severity::High,
            malicious: false,
            package: Pkg { ecosystem: eco, name: name.to_owned(), version: version.to_owned(), file: file.to_owned() },
            fixed: fixed.map(str::to_owned),
            references: vec![],
        }
    }

    fn put(root: &Path, rel: &str, text: &str) {
        let p = root.join(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    #[test]
    fn plans_changes_for_a_project_and_says_why_the_others_get_none() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        put(&root, "package.json", PACKAGE_JSON);
        put(&root, "package-lock.json", "{}");
        put(&root, "api/package.json", "{ \"dependencies\": { \"lodash\": \"^4.17.10\", \"minimist\": \"^1.2.0\" } }\n");
        put(&root, "py/requirements.txt", "django==3.2.0\n");
        put(&root, ".env", "A=1\n");
        let findings = vec![
            finding("GHSA-1", Ecosystem::Npm, "lodash", "4.17.15", "package-lock.json", Some("4.17.19")),
            finding("GHSA-2", Ecosystem::Npm, "lodash", "4.17.15", "package-lock.json", Some("4.17.21")),
            finding("GHSA-3", Ecosystem::PyPI, "Django", "3.2.0", "py/requirements.txt", Some("3.2.5")),
            finding("GHSA-4", Ecosystem::Npm, "transitive", "1.0.0", "package-lock.json", Some("1.0.1")),
            finding("GHSA-5", Ecosystem::Npm, "nofix", "1.0.0", "package-lock.json", None),
            finding("GHSA-6", Ecosystem::RubyGems, "rails", "6.0.0", "Gemfile.lock", Some("6.0.1")),
            finding("GHSA-7", Ecosystem::Maven, "g:a", "1.0", "gradle.lockfile", Some("1.1")),
            DepFinding { malicious: true, fixed: None, ..finding("MAL-1", Ecosystem::Npm, "evil", "1.0.0", "package-lock.json", None) },
            finding("GHSA-8", Ecosystem::Npm, "minimist", "1.2.0", "api/package-lock.json", Some("1.2.6")),
            // A "fixed" version that is not plain is never written.
            finding("GHSA-9", Ecosystem::Npm, "lodash", "4.17.15", "package-lock.json", Some("4.17.21\" ; x")),
        ];
        let ids: Vec<String> = ["GHSA-1", "GHSA-2", "GHSA-3", "GHSA-4", "GHSA-5", "GHSA-6", "GHSA-7", "MAL-1", "GHSA-8", "GHSA-9", "GHSA-none"].iter().map(|s| (*s).to_owned()).collect();
        let r = plan_upgrades(&root, &findings, &ids, &Cancel::new()).unwrap();
        let paths: Vec<&str> = r.changes.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths, ["api/package.json", "package.json", "py/requirements.txt"], "{:?}", r.skipped);
        let pkg = &r.changes[1];
        // The highest fixed version of the two findings wins.
        assert!(pkg.diff.contains("-    \"lodash\": \"^4.17.15\",\n+    \"lodash\": \"^4.17.21\","), "{}", pkg.diff);
        assert!(pkg.diff.contains("-  \"devDependencies\": { \"lodash\": \"4.17.15\" },\n+  \"devDependencies\": { \"lodash\": \"4.17.21\" },"), "{}", pkg.diff);
        assert!(pkg.summary.starts_with("Update lodash 4.17.15 → 4.17.21 (GHSA-1, GHSA-2)."), "{}", pkg.summary);
        assert!(pkg.summary.contains("Then run \"npm install\" to update the lockfile."));
        assert!(pkg.id.starts_with("sg_") && !pkg.is_new && pkg.base_sha.as_deref().map(str::len) == Some(64));
        assert_eq!((pkg.added, pkg.removed), (2, 2));
        // The edits apply to the file as it is.
        let applied = apply_edits(PACKAGE_JSON, &pkg.edits).unwrap();
        assert!(applied.contains("\"lodash\": \"^4.17.21\"") && !applied.contains("\"lodash\": \"^4.17.15\""));
        let reasons: HashMap<&str, &str> = r.skipped.iter().map(|s| (s.finding_id.as_str(), s.reason.as_str())).collect();
        assert!(reasons["GHSA-4"].contains("another package needs it"), "{reasons:?}");
        assert!(reasons["GHSA-5"].contains("No fixed version of nofix"));
        assert!(reasons["GHSA-6"].contains("bundle update rails"));
        assert!(reasons["GHSA-7"].contains("Set g:a to 1.1 in the build file"));
        assert!(reasons["MAL-1"].contains("malicious package"));
        assert!(reasons["GHSA-9"].contains("does not write into a file"));
        assert!(reasons["GHSA-none"].contains("No finding has this id"));
        // api/package-lock.json has no api/package.json entry for the finding of the root lock: GHSA-8 is changed in api/.
        assert!(!reasons.contains_key("GHSA-8"), "{reasons:?}");
    }

    #[test]
    fn editors_handle_unicode_and_garbage() {
        let text = "{\"name\":\"\u{65e5}\u{672c}\u{8a9e}\",\"dependencies\":{\"\u{e9}\":\"^1.0.0\",\"lodash\":\"^4.0.0\"}}";
        let out = apply(text, &npm_edit(text, "lodash", "4.17.21"));
        assert_eq!(out, text.replace("^4.0.0", "^4.17.21"));
        let py = "[project]\ndependencies = [\"caf\u{e9}>=1.0\", \"django>=3.0\"]\n";
        assert_eq!(apply(py, &pyproject_edit(py, "django", "3.2.5")), py.replace(">=3.0", ">=3.2.5"));
        let long = "x".repeat(50_000);
        for garbage in ["", "\0", "{", "\"", "\\\"", "[[", "=\"", "\u{1F600}\"\u{1F600}", long.as_str()] {
            let _ = npm_edit(garbage, "a", "1.0.0");
            let _ = requirements_edit(garbage, "a", "1.0.0");
            let _ = pyproject_edit(garbage, "a", "1.0.0");
            let _ = go_mod_edit(garbage, "a", "1.0.0");
            let _ = cargo_edit(garbage, "a", "1.0.0");
            let _ = line_edits(garbage, "other");
            let _ = unified_diff("f", garbage, "other\n");
        }
    }

    #[test]
    fn a_package_json_under_the_folder_of_the_lockfile_gets_its_own_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        put(&root, "api/package.json", "{ \"dependencies\": { \"minimist\": \"^1.2.0\" } }\n");
        put(&root, "other/package.json", "{ \"dependencies\": { \"minimist\": \"^1.2.0\" } }\n");
        let f = [finding("GHSA-8", Ecosystem::Npm, "minimist", "1.2.0", "api/package-lock.json", Some("1.2.6"))];
        let r = plan_upgrades(&root, &f, &["GHSA-8".to_owned()], &Cancel::new()).unwrap();
        assert_eq!(r.changes.len(), 1);
        assert_eq!(r.changes[0].path, "api/package.json");
        assert!(r.skipped.is_empty());
    }

    #[test]
    fn a_secret_file_or_a_stopped_plan_gives_no_change() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        put(&root, "package.json", "{ \"dependencies\": { \"a\": \"^1.0.0\" } }\n");
        let f = [finding("G-1", Ecosystem::Npm, "a", "1.0.0", "package-lock.json", Some("1.0.1"))];
        let stopped = Cancel::new();
        stopped.cancel();
        assert_eq!(plan_upgrades(&root, &f, &["G-1".to_owned()], &stopped).err().map(|e| e.code), Some("E_CANCELLED"));
        let e = make_suggestion(&root, ".env", Some(&[]), None, "x").unwrap_err();
        assert_eq!(e.code, "E_SECRET_FILE");
        assert!(make_suggestion(&root, "missing.txt", None, Some("x"), "x").is_err());
    }
}
