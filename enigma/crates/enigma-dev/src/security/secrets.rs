//! Secrets in a project, found on the Mac only (`secrets.ts` of Rumi). Nothing of this scan goes to the
//! network.
//!
//! - The working tree: text files under 1 MB, up to 20,000 files. The walk skips the git folder, the
//!   folders of packages and the binary files. It never reads a secret file (.env and the like): git
//!   tells when one is tracked, and that is a finding on its own.
//! - The history: the lines that the last 200 commits added, from `git log -p --unified=0` in the safe
//!   mode of the git runner (no program of the project).
//! - A secret file that git tracks, or that a commit added.
//!
//! A finding never holds the secret: only its kind, its path, its line, the commit, and a short masked
//! form ("sk-a…9f"). The commit guard reads the same kinds of lines before a commit.

use super::cancel::Cancel;
use super::walk::{WalkOptions, read_small, walk_repo};
use enigma_core::{EngineError, Result};
use enigma_git::Git;
use enigma_git::runner::{RunOpts, split_z};
use fancy_regex::Regex;
use regex::Regex as Plain;
use ring::digest::{SHA256, digest};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SecretKind {
    AwsAccessKey,
    AwsSecretKey,
    GithubToken,
    SlackToken,
    SlackWebhook,
    StripeKey,
    OpenaiKey,
    AnthropicKey,
    GoogleApiKey,
    NpmToken,
    PrivateKey,
    GenericSecret,
    SecretFile,
}

impl SecretKind {
    pub fn label(self) -> &'static str {
        match self {
            SecretKind::AwsAccessKey => "AWS access key",
            SecretKind::AwsSecretKey => "AWS secret key",
            SecretKind::GithubToken => "GitHub token",
            SecretKind::SlackToken => "Slack token",
            SecretKind::SlackWebhook => "Slack webhook",
            SecretKind::StripeKey => "Stripe key",
            SecretKind::OpenaiKey => "OpenAI key",
            SecretKind::AnthropicKey => "Anthropic key",
            SecretKind::GoogleApiKey => "Google API key",
            SecretKind::NpmToken => "npm token",
            SecretKind::PrivateKey => "Private key",
            SecretKind::GenericSecret => "Secret value",
            SecretKind::SecretFile => "Secret file in git",
        }
    }

    fn name(self) -> String {
        serde_json::to_value(self).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Where {
    Tree,
    History,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretFinding {
    pub id: String,
    pub kind: SecretKind,
    pub label: String,
    /// "tree": a file of the working tree. "history": a line or a file that a commit added.
    #[serde(rename = "where")]
    pub place: Where,
    pub path: String,
    /// The line (from 1), or null for a secret file.
    pub line: Option<u32>,
    /// The commit of a finding in the history.
    pub commit: Option<String>,
    /// A short masked form, for example "sk-a…9f". Never the secret. Null for a secret file.
    pub preview: Option<String>,
}

/// One secret on a line. The value itself never leaves this module.
struct Hit {
    kind: SecretKind,
    preview: String,
    /// The SHA-256 of the value: it finds the same secret twice, in memory only.
    print: String,
    start: usize,
    end: usize,
}

pub const MAX_TEXT: u64 = 1024 * 1024;
pub const MAX_FILES: usize = 20_000;
pub const MAX_COMMITS: usize = 200;
const MAX_FINDINGS: usize = 2000;
const MAX_PER_FILE: usize = 20;
/// The generic rule reads only this much of a line (minified code has very long lines).
const MAX_GENERIC_LINE: usize = 4000;

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
}

struct Rule {
    kind: SecretKind,
    re: Regex,
    /// The first 4 characters only tell the kind ("ghp_", "AKIA").
    known: bool,
}

/// Token shapes.
static RULES: LazyLock<Vec<Rule>> = LazyLock::new(|| {
    let rule = |kind, pattern: &str, known| Rule { kind, re: re(pattern), known };
    vec![
        rule(SecretKind::PrivateKey, r"-----BEGIN ((?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?)-----", false),
        rule(SecretKind::AwsAccessKey, r"\b((?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16})\b", true),
        rule(SecretKind::GithubToken, r"\b(gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{22,255})\b", true),
        rule(
            SecretKind::SlackWebhook,
            r"(https://hooks\.slack\.com/services/T[A-Z0-9]{6,12}/B[A-Z0-9]{6,12}/[A-Za-z0-9]{16,64})",
            false,
        ),
        rule(SecretKind::SlackToken, r"\b(xox[abposr]-[A-Za-z0-9-]{10,250})", true),
        rule(SecretKind::StripeKey, r"\b([rs]k_(?:live|test)_[A-Za-z0-9]{16,250})\b", true),
        rule(SecretKind::AnthropicKey, r"\b(sk-ant-[a-z0-9]{2,12}-[A-Za-z0-9_-]{32,250})(?![A-Za-z0-9_-])", true),
        rule(
            SecretKind::OpenaiKey,
            r"\b(sk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{32,300}|sk-[A-Za-z0-9]{20}T3BlbkFJ[A-Za-z0-9]{20})(?![A-Za-z0-9_-])",
            true,
        ),
        rule(SecretKind::GoogleApiKey, r"\b(AIza[0-9A-Za-z_-]{35})(?![0-9A-Za-z_-])", true),
        rule(SecretKind::NpmToken, r"\b(npm_[A-Za-z0-9]{36})\b", true),
    ]
});

/// A secret key of AWS: 40 characters next to "aws_secret".
static AWS_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"(?i)aws_?secret[A-Za-z0-9_-]*["']?\s*(?:=>|:=|[:=])\s*["']?([A-Za-z0-9/+=]{40})(?![A-Za-z0-9/+=])"#)
});

/// `key = "value"`, `key: 'value'`, `"key": "value"` and `key := "value"`.
static ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    re(r#"([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*(?:=>|:=|:|=)\s*(?:"([^"\\]{12,300})"|'([^'\\]{12,300})'|`([^`\\]{12,300})`)"#)
});

/// The ends of the names of keys that hold secrets ("db_password", "apiKey", "GITHUB_TOKEN").
const SECRET_KEYS: &[&str] = &[
    "password",
    "passwd",
    "passphrase",
    "secret",
    "secretkey",
    "token",
    "apikey",
    "accesskey",
    "privatekey",
    "authkey",
    "signingkey",
    "encryptionkey",
];

/// Values that only hold a place: "changeme", "<your key>", "${TOKEN}", "process.env.X".
static PLACEHOLDER: LazyLock<Plain> = LazyLock::new(|| {
    Plain::new(r"(?i)changeme|change[_-]me|xxx|\*\*\*|\.\.\.|your[_-]|<[^>]*>|\$\{|\{\{|%\(|%s|process\.env|os\.environ|getenv|example|dummy|placeholder|redacted|sample|todo|fixme|replace|password|\s")
        .unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
});

static LOCK_FILES: LazyLock<Plain> = LazyLock::new(|| {
    Plain::new(r"(?i)(?:^|/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock)$")
        .unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
});

static URL_NO_AT: LazyLock<Plain> = LazyLock::new(|| {
    Plain::new(r"(?i)^[a-z][a-z0-9+.-]*://[^@]*$").unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
});

const BINARY: &[&str] = &[
    "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "tif", "tiff", "heic", "pdf", "zip", "gz", "tgz", "bz2", "xz",
    "zst", "7z", "rar", "jar", "war", "class", "so", "dylib", "dll", "exe", "bin", "o", "a", "wasm", "woff", "woff2",
    "ttf", "otf", "eot", "mp3", "mp4", "mov", "avi", "webm", "wav", "flac", "ogg", "psd", "sketch", "db", "sqlite",
    "pyc", "node",
];

fn entropy(text: &str) -> f64 {
    let mut counts: HashMap<char, usize> = HashMap::new();
    let mut n = 0usize;
    for c in text.chars() {
        *counts.entry(c).or_insert(0) += 1;
        n += 1;
    }
    let mut h = 0.0;
    for count in counts.values() {
        let p = *count as f64 / n as f64;
        h -= p * p.log2();
    }
    h
}

/// True when a value looks like a real secret: long, mixed, and not a placeholder, a path or an address.
fn looks_secret(value: &str) -> bool {
    if value.chars().count() < 12 || PLACEHOLDER.is_match(value) {
        return false;
    }
    if value.starts_with('/') || value.starts_with("./") || value.starts_with("../") || value.starts_with("~/") {
        return false;
    }
    if URL_NO_AT.is_match(value) {
        return false;
    }
    if !value.chars().any(|c| c.is_ascii_digit()) || !value.chars().any(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    entropy(value) >= 3.5
}

fn secret_key(key: &str) -> bool {
    let k: String = key.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric()).collect();
    SECRET_KEYS.iter().any(|s| k.ends_with(s))
}

/// The masked form of a value: the first characters, "…" and the last ones.
pub fn mask(value: &str, known: bool) -> String {
    let chars: Vec<char> = value.chars().collect();
    // A short value shows only its first character.
    if chars.len() < 12 {
        return format!("{}…", chars.first().map(char::to_string).unwrap_or_default());
    }
    let head = if known { 4 } else { 2 };
    let tail = if chars.len() >= 24 { 2 } else { 1 };
    format!("{}…{}", chars[..head].iter().collect::<String>(), chars[chars.len() - tail..].iter().collect::<String>())
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn print(value: &str) -> String {
    hex(digest(&SHA256, value.as_bytes()).as_ref())
}

fn cut(text: &str, max: usize) -> &str {
    if text.len() <= max {
        return text;
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// The secrets on one line.
fn secrets_in_line(text: &str, path: &str) -> Vec<Hit> {
    let mut hits: Vec<Hit> = Vec::new();
    let mut add = |kind: SecretKind, value: &str, start: usize, preview: String| {
        if value.contains("EXAMPLE") {
            return;
        }
        let end = start + value.len();
        if hits.iter().any(|h| start < h.end && end > h.start) {
            return;
        }
        hits.push(Hit { kind, preview, print: print(value), start, end });
    };
    for rule in RULES.iter() {
        for caps in rule.re.captures_iter(text).flatten() {
            let (Some(whole), Some(value)) = (caps.get(0), caps.get(1)) else { continue };
            let preview = if rule.kind == SecretKind::PrivateKey { value.as_str().to_owned() } else { mask(value.as_str(), rule.known) };
            add(rule.kind, value.as_str(), whole.start() + whole.as_str().find(value.as_str()).unwrap_or(0), preview);
        }
    }
    for caps in AWS_SECRET.captures_iter(text).flatten() {
        let (Some(whole), Some(value)) = (caps.get(0), caps.get(1)) else { continue };
        let at = whole.start() + whole.as_str().rfind(value.as_str()).unwrap_or(0);
        add(SecretKind::AwsSecretKey, value.as_str(), at, mask(value.as_str(), false));
    }
    if LOCK_FILES.is_match(path) {
        return hits;
    }
    for caps in ASSIGN.captures_iter(cut(text, MAX_GENERIC_LINE)).flatten() {
        let (Some(whole), Some(key)) = (caps.get(0), caps.get(1)) else { continue };
        let Some(value) = caps.get(2).or_else(|| caps.get(3)).or_else(|| caps.get(4)) else { continue };
        if !secret_key(key.as_str()) || !looks_secret(value.as_str()) {
            continue;
        }
        let at = whole.start() + whole.as_str().rfind(value.as_str()).unwrap_or(0);
        add(SecretKind::GenericSecret, value.as_str(), at, mask(value.as_str(), false));
    }
    hits
}

pub struct TextHit {
    pub line: u32,
    pub kind: SecretKind,
    pub preview: String,
    pub print: String,
}

/// The secrets of a text: the line (from 1) and the masked form of each one, at most 20.
pub fn secrets_in_text(text: &str, path: &str) -> Vec<TextHit> {
    let mut out = Vec::new();
    for (i, line) in text.split('\n').enumerate() {
        if out.len() >= MAX_PER_FILE {
            break;
        }
        if line.len() < 12 {
            continue;
        }
        for h in secrets_in_line(line, path) {
            if out.len() >= MAX_PER_FILE {
                break;
            }
            out.push(TextHit { line: i as u32 + 1, kind: h.kind, preview: h.preview, print: h.print });
        }
    }
    out
}

fn finding(kind: SecretKind, place: Where, path: &str, line: Option<u32>, commit: Option<&str>, preview: Option<String>) -> SecretFinding {
    let key = [
        kind.name(),
        match place {
            Where::Tree => "tree".to_owned(),
            Where::History => "history".to_owned(),
        },
        path.to_owned(),
        line.map(|l| l.to_string()).unwrap_or_default(),
        commit.unwrap_or("").to_owned(),
    ]
    .join("\0");
    let id = hex(digest(&SHA256, key.as_bytes()).as_ref());
    SecretFinding {
        id: format!("sec_{}", &id[..16]),
        kind,
        label: kind.label().to_owned(),
        place,
        path: path.to_owned(),
        line,
        commit: commit.map(str::to_owned),
        preview,
    }
}

fn ext_of(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot + 1..].to_lowercase(),
        _ => String::new(),
    }
}

pub struct TreeScan {
    pub findings: Vec<SecretFinding>,
    /// The text files that the scan read.
    pub files: usize,
    pub truncated: bool,
}

/// Scan the text files of the working tree. Blocking.
pub fn scan_tree(root: &Path, cancel: &Cancel) -> Result<TreeScan> {
    let walk = walk_repo(root, "", &WalkOptions { max_entries: 400_000, max_depth: 30, names: None }, cancel)?;
    let mut findings = Vec::new();
    let mut files = 0usize;
    let mut truncated = walk.truncated;
    for f in &walk.files {
        cancel.check()?;
        if files >= MAX_FILES || findings.len() >= MAX_FINDINGS {
            truncated = true;
            break;
        }
        if BINARY.contains(&ext_of(&f.rel).as_str()) {
            continue;
        }
        let Some(bytes) = read_small(&f.abs, MAX_TEXT) else { continue };
        if bytes[..bytes.len().min(8000)].contains(&0) {
            continue;
        }
        files += 1;
        for s in secrets_in_text(&String::from_utf8_lossy(&bytes), &f.rel) {
            findings.push(finding(s.kind, Where::Tree, &f.rel, Some(s.line), None, Some(s.preview)));
        }
    }
    findings.truncate(MAX_FINDINGS);
    Ok(TreeScan { findings, files, truncated })
}

fn args(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

/// The tracked files of the folder, relative to it. None when it is not in a git repo.
pub async fn tracked_files(git: &Git, root: &Path, cancel: &Cancel) -> Result<Option<Vec<String>>> {
    if git.layout(root).await?.is_none() {
        return Ok(None);
    }
    let mut opts = RunOpts::default().timeout_secs(60).max(64 * 1024 * 1024).truncated();
    opts.cancel = Some(cancel.receiver());
    let r = git.run(root, &args(&["ls-files", "-z", "--cached", "--", "."]), opts).await?;
    if !r.ok() {
        return Ok(None);
    }
    Ok(Some(split_z(&r.stdout).into_iter().filter(|p| !p.is_empty()).collect()))
}

/// The secret files that git tracks: each one is a finding. Moss does not read them.
pub fn tracked_secret_files(tracked: &[String]) -> Vec<SecretFinding> {
    tracked
        .iter()
        .filter(|p| enigma_git::secret_reason(p).is_some())
        .take(MAX_FINDINGS)
        .map(|p| finding(SecretKind::SecretFile, Where::Tree, p, None, None, None))
        .collect()
}

pub struct HistoryScan {
    pub findings: Vec<SecretFinding>,
    pub commits: usize,
    pub truncated: bool,
}

/// Scan the lines that the last commits added. A secret that several commits add counts once, with the
/// oldest of these commits. A secret file that a commit added counts when git does not track it now
/// (else the tree has it).
pub async fn scan_history(git: &Git, root: &Path, tracked: &std::collections::HashSet<String>, cancel: &Cancel) -> Result<HistoryScan> {
    let Some(layout) = git.layout(root).await? else {
        return Ok(HistoryScan { findings: Vec::new(), commits: 0, truncated: false });
    };
    let n = MAX_COMMITS.to_string();
    let mut opts = RunOpts::default().timeout_secs(120).max(48 * 1024 * 1024).truncated();
    opts.cancel = Some(cancel.receiver());
    let r = git
        .run(
            root,
            &args(&[
                "log",
                "-p",
                "--unified=0",
                "--no-color",
                "--no-ext-diff",
                "--no-textconv",
                "--no-renames",
                "--format=%x00%H",
                "-n",
                &n,
                "--",
                ".",
            ]),
            opts,
        )
        .await?;
    // A project with no commit yet: git log fails, and there is no history.
    if !r.ok() {
        return Ok(HistoryScan { findings: Vec::new(), commits: 0, truncated: false });
    }
    let mut seen: Vec<(String, SecretFinding)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut put = |key: String, f: SecretFinding, seen: &mut Vec<(String, SecretFinding)>| match index.get(&key) {
        Some(i) => seen[*i].1 = f,
        None => {
            index.insert(key.clone(), seen.len());
            seen.push((key, f));
        }
    };
    let mut commits = 0usize;
    let text = String::from_utf8_lossy(&r.stdout).into_owned();
    'chunks: for chunk in text.split('\0') {
        cancel.check()?;
        let (sha, rest) = match chunk.find('\n') {
            Some(nl) => (chunk[..nl].trim(), &chunk[nl + 1..]),
            None => (chunk.trim(), ""),
        };
        if !(40..=64).contains(&sha.len()) || !sha.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
            continue;
        }
        commits += 1;
        for file in enigma_git::guard::parse_unified_diff(rest) {
            if file.deleted || file.binary || !file.path.starts_with(&layout.prefix) {
                continue;
            }
            let rel = &file.path[layout.prefix.len()..];
            if enigma_git::secret_reason(rel).is_some() {
                if !tracked.contains(rel) {
                    put(format!("file\0{rel}"), finding(SecretKind::SecretFile, Where::History, rel, None, Some(sha), None), &mut seen);
                }
                continue;
            }
            for a in &file.added {
                if a.text.len() < 12 {
                    continue;
                }
                for h in secrets_in_line(&a.text, rel) {
                    let f = finding(h.kind, Where::History, rel, Some(a.line as u32), Some(sha), Some(h.preview));
                    put(format!("{}\0{rel}\0{}", h.kind.name(), h.print), f, &mut seen);
                }
            }
            if seen.len() >= MAX_FINDINGS {
                break 'chunks;
            }
        }
        if seen.len() >= MAX_FINDINGS {
            break;
        }
    }
    let truncated = r.truncated || seen.len() >= MAX_FINDINGS;
    Ok(HistoryScan { findings: seen.into_iter().map(|(_, f)| f).take(MAX_FINDINGS).collect(), commits, truncated })
}

/// An error for a git failure that the scan reports in a note.
pub fn git_failed(error: &EngineError) -> bool {
    error.code != "E_CANCELLED"
}

#[cfg(test)]
mod tests {
    use super::*;

    // The fixture secrets are made at run time, so no scanner sees a token in this source.
    fn gh() -> String {
        format!("ghp_{}", "a1B2c3D4".repeat(5))
    }
    fn aws() -> String {
        format!("AKIA{}", "QWERTYUIOPASDFGH")
    }
    fn stripe() -> String {
        format!("sk_live_{}", "Zx9fQ3kLm82pVb7N")
    }
    fn generic() -> String {
        "Zx9fQ3kLm82pVb7NwQ41".to_owned()
    }
    fn aws_secret() -> String {
        format!("{}{}", "wJalrXUtnFEMI/K7MDENG/", "bPxRfiCYQWERTYUKEY")
    }
    fn pem() -> String {
        format!("-----BEGIN {} PRIVATE KEY-----", "RSA")
    }

    #[test]
    fn masks_by_the_rules() {
        assert_eq!(mask("short", false), "s…");
        assert_eq!(mask(&gh(), true), "ghp_…D4");
        assert_eq!(mask("sk-abcdefghijkl", false), "sk…l");
        assert_eq!(mask(&"x".repeat(30), true), "xxxx…xx");
    }

    #[test]
    fn finds_each_kind_and_never_shows_the_value() {
        let text = format!(
            "token = '{}'\nkey: {}\nstripe {}\n{}\nconst password = \"{}\";\nAWS_SECRET_ACCESS_KEY=\"{}\"\nhooks https://hooks.slack.com/services/T01234567/B01234567/{}\n",
            gh(),
            aws(),
            stripe(),
            pem(),
            generic(),
            aws_secret(),
            "abcdefghijklmnop1234"
        );
        let hits = secrets_in_text(&text, "src/config.ts");
        let kinds: Vec<SecretKind> = hits.iter().map(|h| h.kind).collect();
        for k in [
            SecretKind::GithubToken,
            SecretKind::AwsAccessKey,
            SecretKind::StripeKey,
            SecretKind::PrivateKey,
            SecretKind::GenericSecret,
            SecretKind::AwsSecretKey,
            SecretKind::SlackWebhook,
        ] {
            assert!(kinds.contains(&k), "{k:?} in {kinds:?}");
        }
        let shown = hits.iter().map(|h| h.preview.clone()).collect::<Vec<_>>().join("|");
        assert_eq!(aws_secret().len(), 40);
        for value in [gh(), aws(), stripe(), generic(), aws_secret()] {
            assert!(!shown.contains(&value), "{shown}");
        }
        assert!(shown.contains("ghp_…D4") && shown.contains("AKIA…"), "{shown}");
        // The line numbers start at 1.
        assert_eq!(hits.iter().find(|h| h.kind == SecretKind::GithubToken).map(|h| h.line), Some(1));
    }

    #[test]
    fn ignores_placeholders_examples_and_lockfiles() {
        for fine in [
            "const password = \"changeme\";",
            "password: process.env.PASSWORD_VALUE_X",
            "token = \"your-token-here-please\"",
            "const url = \"https://example.com/path/secret\";",
            "secret = \"aaaaaaaaaaaaaaaaaaaa\"",
            "path = \"/etc/ssl/certs/ca.pem\"",
            "key = AKIAIOSFODNN7EXAMPLE",
            "short = 1",
        ] {
            assert!(secrets_in_text(fine, "a.ts").is_empty(), "{fine}");
        }
        let lock = format!("\"integrity\": \"token: {}\"", generic());
        assert!(secrets_in_text(&lock, "pnpm-lock.yaml").is_empty());
        // A token shape still counts in a lockfile.
        assert!(!secrets_in_text(&gh(), "yarn.lock").is_empty());
    }

    #[test]
    fn one_range_gives_one_finding_and_files_have_a_limit() {
        // The generic rule and a token rule on the same value count once.
        let line = format!("github_token = \"{}\"", gh());
        let hits = secrets_in_text(&line, "a.py");
        assert_eq!(hits.len(), 1, "{:?}", hits.iter().map(|h| h.kind).collect::<Vec<_>>());
        let many = (0..50).map(|_| format!("x = '{}'", gh())).collect::<Vec<_>>().join("\n");
        assert_eq!(secrets_in_text(&many, "a.py").len(), MAX_PER_FILE);
    }

    #[test]
    fn scans_a_tree_and_masks_every_result() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let put = |rel: &str, text: &str| {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        };
        put("src/a.ts", &format!("const t = '{}';\n", gh()));
        put("src/clean.ts", "export const a = 1;\n");
        put(".env", &format!("API_TOKEN={}\n", generic()));
        put("node_modules/x/leak.js", &format!("'{}'", gh()));
        put("bin.png", &format!("{}\0", gh()));
        put("data.bin", "a\0b");
        let scan = scan_tree(&root, &Cancel::new()).unwrap();
        assert_eq!(scan.findings.len(), 1);
        let f = &scan.findings[0];
        assert_eq!((f.path.as_str(), f.line, f.kind), ("src/a.ts", Some(1), SecretKind::GithubToken));
        assert!(f.id.starts_with("sec_") && f.id.len() == 20);
        let json = serde_json::to_string(&scan.findings).unwrap();
        assert!(!json.contains(&gh()) && !json.contains(&generic()), "{json}");
        assert!(json.contains("\"where\":\"tree\"") && json.contains("\"kind\":\"github-token\""), "{json}");
        // The scan reads the text files only: a.ts and clean.ts.
        assert_eq!(scan.files, 2);
    }

    #[test]
    fn secret_files_that_git_tracks_are_findings_with_no_preview() {
        let list = vec![".env".to_owned(), "src/a.ts".to_owned(), "keys/server.pem".to_owned(), ".env.example".to_owned()];
        let found = tracked_secret_files(&list);
        let paths: Vec<&str> = found.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, [".env", "keys/server.pem"]);
        assert!(found.iter().all(|f| f.preview.is_none() && f.line.is_none() && f.kind == SecretKind::SecretFile));
    }
}
