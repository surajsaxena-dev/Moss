//! The commit guard. It reads the lines that a commit adds and finds what
//! must not go into the repo: secrets, secret files, large files and conflict
//! markers. A finding with the severity "block" stops the commit.
//!
//! - A detail never shows a secret value. It names the kind of the secret. For
//!   a well-known token it also shows the first 4 characters, because they
//!   only tell the kind ("ghp_", "AKIA").
//! - The guard only reads. It never changes the index or the files.
//! - Not ported from Rumi: the warnings about prints for debugging, focused
//!   tests and failing tests. Large files over 5 MB still warn.
//! - The values of your vault secrets block too, in any form that the masks of
//!   Enigma know (as typed, URL, JSON, HTML, hex, base64): the host gives the finder
//!   (`Git::set_secret_finder`).

use crate::Git;
use crate::av;
use crate::rules::secret_reason;
use crate::runner::RunOpts;
use enigma_core::{EngineError, Registry, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, LazyLock};

#[derive(Debug, Clone)]
pub struct AddedLine {
    /// The line number in the new file (1-based).
    pub line: u64,
    pub text: String,
}

#[derive(Debug, Clone, Default)]
pub struct DiffFile {
    /// The repo path. For a rename: the new path. For a deleted file: the old path.
    pub path: String,
    pub added: Vec<AddedLine>,
    pub binary: bool,
    pub deleted: bool,
}

#[derive(Debug, Clone)]
pub struct GuardFile {
    pub path: String,
    pub added: Vec<AddedLine>,
    pub size: u64,
    pub binary: bool,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct Finding {
    pub kind: &'static str,
    pub severity: &'static str,
    pub file: String,
    /// 0 for the whole file.
    pub line: u64,
    pub detail: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Report {
    pub findings: Vec<Finding>,
    /// True when no finding blocks the commit.
    pub ok: bool,
}

// ---------------------------------------------------------------------------
// The diff
// ---------------------------------------------------------------------------

/// A path of a diff. Git puts a path with special characters in C quotes, with
/// the bytes of other characters as octal escapes ("caf\303\251.txt").
fn unquote(text: &str) -> String {
    if text.len() < 2 || !text.starts_with('"') || !text.ends_with('"') {
        return text.to_owned();
    }
    let body = &text.as_bytes()[1..text.len() - 1];
    let mut bytes: Vec<u8> = Vec::with_capacity(body.len());
    let mut i = 0;
    while i < body.len() {
        if body[i] != b'\\' {
            bytes.push(body[i]);
            i += 1;
            continue;
        }
        let rest = &body[i + 1..];
        if rest.len() >= 3 && rest[..3].iter().all(|b| (b'0'..=b'7').contains(b)) {
            let n = u32::from(rest[0] - b'0') * 64 + u32::from(rest[1] - b'0') * 8 + u32::from(rest[2] - b'0');
            bytes.push((n & 0xff) as u8);
            i += 4;
            continue;
        }
        let code = match rest.first() {
            Some(b'a') => Some(7),
            Some(b'b') => Some(8),
            Some(b't') => Some(9),
            Some(b'n') => Some(10),
            Some(b'v') => Some(11),
            Some(b'f') => Some(12),
            Some(b'r') => Some(13),
            Some(b'"') => Some(34),
            Some(b'\\') => Some(92),
            _ => None,
        };
        match code {
            Some(c) => {
                bytes.push(c);
                i += 2;
            }
            None => {
                bytes.push(92);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// A path of a "---" or "+++" line, without its prefix. None for /dev/null.
fn side_path(raw: &str, prefix: &str) -> Option<String> {
    // Git ends a path with spaces with a tab on these lines.
    let text = unquote(raw.strip_suffix('\t').unwrap_or(raw));
    if text == "/dev/null" {
        return None;
    }
    Some(text.strip_prefix(prefix).map_or(text.clone(), str::to_owned))
}

/// The index of the quote that ends a quoted text.
fn closing_quote(text: &str) -> usize {
    let b = text.as_bytes();
    let mut i = 1;
    while i < b.len() {
        if b[i] == b'\\' {
            i += 1;
        } else if b[i] == b'"' {
            return i;
        }
        i += 1;
    }
    text.len().saturating_sub(1)
}

/// The new path of a "diff --git a/<old> b/<new>" line.
fn header_path(rest: &str) -> Option<String> {
    if rest.starts_with('"') {
        let end = closing_quote(rest);
        return side_path(rest.get(end + 1..).unwrap_or("").trim_start(), "b/");
    }
    if let Some(q) = rest.find(" \"b/") {
        return side_path(&rest[q + 1..], "b/");
    }
    // "a/<path> b/<path>": the same path twice when the file keeps its name. A path can have spaces.
    let chars: Vec<char> = rest.chars().collect();
    if chars.len() >= 5 && (chars.len() - 5).is_multiple_of(2) {
        let half = (chars.len() - 5) / 2;
        let left: String = chars[2..2 + half].iter().collect();
        let mid: String = chars[2 + half..5 + half].iter().collect();
        let right: String = chars[5 + half..].iter().collect();
        if rest.starts_with("a/") && mid == " b/" && left == right {
            return Some(left);
        }
    }
    rest.find(" b/").map(|at| rest[at + 3..].to_owned())
}

static HUNK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^@@+ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@").expect("a fixed pattern"));

/// Parse the output of `git diff --cached --unified=0 --no-color`: for each
/// file, its path and the lines that it adds, with their line numbers in the
/// new file. It knows new, deleted, renamed and copied files, binary files
/// and quoted paths. An added line can look like a header ("+++ b/x"), so the
/// parser counts the lines of each hunk.
pub fn parse_unified_diff(text: &str) -> Vec<DiffFile> {
    struct Cur {
        file: DiffFile,
        from_header: Option<String>,
        old_path: Option<String>,
        new_path: Option<String>,
    }
    fn finish(cur: Option<Cur>, out: &mut Vec<DiffFile>) {
        if let Some(c) = cur {
            let path = c.new_path.or(c.old_path).or(c.from_header);
            if let Some(path) = path.filter(|p| !p.is_empty()) {
                let mut f = c.file;
                f.path = path;
                out.push(f);
            }
        }
    }
    let mut out = Vec::new();
    let mut cur: Option<Cur> = None;
    let (mut old_left, mut new_left, mut next) = (0i64, 0i64, 0u64);
    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if let Some(c) = cur.as_mut()
            && (old_left > 0 || new_left > 0)
        {
            match line.as_bytes().first() {
                Some(b'+') => {
                    c.file.added.push(AddedLine { line: next, text: line[1..].to_owned() });
                    next += 1;
                    new_left -= 1;
                    continue;
                }
                Some(b'-') => {
                    old_left -= 1;
                    continue;
                }
                Some(b' ') => {
                    next += 1;
                    old_left -= 1;
                    new_left -= 1;
                    continue;
                }
                Some(b'\\') => continue,
                // The counts of the hunk were wrong. Read the line as a header.
                _ => {
                    old_left = 0;
                    new_left = 0;
                }
            }
        }
        if let Some(rest) = line.strip_prefix("diff --git ") {
            finish(cur.take(), &mut out);
            cur = Some(Cur { file: DiffFile::default(), from_header: header_path(rest), old_path: None, new_path: None });
            continue;
        }
        let Some(c) = cur.as_mut() else { continue };
        if line.starts_with("@@") {
            if let Some(m) = HUNK.captures(line) {
                old_left = m.get(2).map_or(1, |x| x.as_str().parse().unwrap_or(0));
                next = m[3].parse().unwrap_or(0);
                new_left = m.get(4).map_or(1, |x| x.as_str().parse().unwrap_or(0));
            }
        } else if line.starts_with("deleted file mode") {
            c.file.deleted = true;
        } else if line.starts_with("rename from ") || line.starts_with("copy from ") {
            if let Some(at) = line.find(" from ") {
                c.old_path = Some(unquote(&line[at + 6..]));
            }
        } else if line.starts_with("rename to ") || line.starts_with("copy to ") {
            if let Some(at) = line.find(" to ") {
                c.new_path = Some(unquote(&line[at + 4..]));
            }
        } else if let Some(p) = line.strip_prefix("--- ") {
            if let Some(path) = side_path(p, "a/") {
                c.old_path = Some(path);
            }
        } else if let Some(p) = line.strip_prefix("+++ ") {
            match side_path(p, "b/") {
                None => c.file.deleted = true,
                Some(path) => c.new_path = Some(path),
            }
        } else if line.starts_with("Binary files ") || line == "GIT binary patch" {
            c.file.binary = true;
        }
    }
    finish(cur, &mut out);
    out
}

// ---------------------------------------------------------------------------
// Secrets
// ---------------------------------------------------------------------------

struct Token {
    re: Regex,
    kind: &'static str,
    /// True when the first 4 characters only tell the kind.
    prefix: bool,
}

static TOKENS: LazyLock<Vec<Token>> = LazyLock::new(|| {
    let t = |p: &str, kind: &'static str, prefix: bool| Token { re: Regex::new(p).expect("a fixed pattern"), kind, prefix };
    vec![
        t(r"-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----", "A private key block", false),
        t(r"(?-u:\b)(?:AKIA|ASIA)[0-9A-Z]{16}(?-u:\b)", "An AWS access key", true),
        t(r"(?-u:\b)gh[pousr]_[A-Za-z0-9]{36,255}(?-u:\b)", "A GitHub token", true),
        t(r"(?-u:\b)github_pat_[A-Za-z0-9_]{22,255}(?-u:\b)", "A GitHub token", true),
        t(r"(?-u:\b)xox[abprs]-[A-Za-z0-9-]{10,250}", "A Slack token", true),
        t(r"(?-u:\b)[rs]k_live_[A-Za-z0-9]{16,250}(?-u:\b)", "A Stripe live key", true),
        // No "(?!...)" in this engine: the key ends at a character that is not part of a key, or at the end.
        t(r"(?-u:\b)AIza[0-9A-Za-z_-]{35}(?:[^0-9A-Za-z_-]|$)", "A Google API key", true),
        t(r"(?-u:\b)eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}", "A JSON web token", true),
    ]
});

/// A secret key of AWS: 40 characters next to "aws_secret".
static AWS_SECRET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"(?i)aws_?secret[A-Za-z0-9_-]*["']?\s*(?:=>|:=|[:=])\s*["']?([A-Za-z0-9/+=]{40})(?:[^A-Za-z0-9/+=]|$)"#).expect("a fixed pattern")
});

/// `key = "value"`, `key: 'value'`, `"key": "value"` and `key := "value"`.
static ASSIGN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"([A-Za-z_][A-Za-z0-9_.-]{0,80})["']?\s*(?:=>|:=|:|=)\s*(?:"([^"\\]{12,300})"|'([^'\\]{12,300})'|`([^`\\]{12,300})`)"#).expect("a fixed pattern")
});

/// `KEY=value` and `key: value` with no quotes, in a settings file.
static ASSIGN_BARE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_.-]{0,80})\s*[:=]\s*([^\s"'`#]{12,300})\s*$"#).expect("a fixed pattern")
});

/// The ends of the names of keys that hold secrets ("db_password", "apiKey", "GITHUB_TOKEN").
const SECRET_KEYS: &[&str] = &[
    "password", "passwd", "passphrase", "secret", "secretkey", "token", "apikey", "accesskey", "privatekey", "authkey", "signingkey", "encryptionkey",
];

/// Values that only hold a place: "changeme", "<your key>", "${TOKEN}", "process.env.X".
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)changeme|change[_-]me|xxx|\*\*\*|\.\.\.|your[_-]|<[^>]*>|\$\{|\{\{|%\(|%s|process\.env|os\.environ|getenv|example|dummy|placeholder|redacted|sample|todo|fixme|replace|password|\s",
    )
    .expect("a fixed pattern")
});

static URL_NO_CREDS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://[^@]*$").expect("a fixed pattern"));
static PATHLIKE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:/|\.\.?/|~/)").expect("a fixed pattern"));
static SETTINGS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\.(?:ya?ml|properties|ini|cfg|conf|toml|env)$|(?:^|/)\.env\.[A-Za-z0-9_.-]+$").expect("a fixed pattern"));
static LOCK_FILES: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|/)(?:package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lock|Cargo\.lock|go\.sum|poetry\.lock|uv\.lock|Pipfile\.lock|composer\.lock|Gemfile\.lock)$")
        .expect("a fixed pattern")
});

/// The Shannon entropy of a text, in bits for each character.
fn entropy(text: &str) -> f64 {
    let mut counts: std::collections::HashMap<char, usize> = std::collections::HashMap::new();
    let mut n = 0usize;
    for ch in text.chars() {
        *counts.entry(ch).or_default() += 1;
        n += 1;
    }
    if n == 0 {
        return 0.0;
    }
    counts
        .values()
        .map(|c| {
            let p = *c as f64 / n as f64;
            -p * p.log2()
        })
        .sum()
}

fn secret_kind(key: &str) -> Option<&'static str> {
    let k: String = key.to_lowercase().chars().filter(char::is_ascii_alphanumeric).collect();
    if !SECRET_KEYS.iter().any(|s| k.ends_with(s)) {
        return None;
    }
    if k.ends_with("password") || k.ends_with("passwd") || k.ends_with("passphrase") {
        return Some("A password");
    }
    if k.ends_with("token") {
        return Some("A token");
    }
    Some("A secret key")
}

/// True when a value looks like a real secret: long, mixed, and not a placeholder or a path.
fn looks_secret(value: &str) -> bool {
    if value.chars().count() < 12 || PLACEHOLDER.is_match(value) {
        return false;
    }
    if PATHLIKE.is_match(value) || URL_NO_CREDS.is_match(value) {
        return false;
    }
    entropy(value) >= 3.5
}

/// The kind of the secret on a line, with no part of the value. None when there is none.
fn secret_on(text: &str, path: &str) -> Option<String> {
    for t in TOKENS.iter() {
        let Some(m) = t.re.find(text) else { continue };
        if m.as_str().contains("EXAMPLE") {
            continue;
        }
        return Some(if t.prefix { format!("{} ({}…)", t.kind, m.as_str().chars().take(4).collect::<String>()) } else { t.kind.to_owned() });
    }
    if let Some(c) = AWS_SECRET.captures(text)
        && !c[1].contains("EXAMPLE")
    {
        return Some("An AWS secret key".to_owned());
    }
    if LOCK_FILES.is_match(path) {
        return None;
    }
    let head: String = text.chars().take(4000).collect();
    for m in ASSIGN.captures_iter(&head) {
        let kind = secret_kind(&m[1]);
        let value = m.get(2).or_else(|| m.get(3)).or_else(|| m.get(4)).map_or("", |v| v.as_str());
        if let Some(kind) = kind
            && looks_secret(value)
        {
            return Some(kind.to_owned());
        }
    }
    if SETTINGS.is_match(path)
        && let Some(bare) = ASSIGN_BARE.captures(&head)
        && let Some(kind) = secret_kind(&bare[1])
        && looks_secret(&bare[2])
    {
        return Some(kind.to_owned());
    }
    None
}

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

const MB: u64 = 1024 * 1024;
const MAX_FINDINGS: usize = 500;
const MAX_PER_KIND: usize = 20;

fn is_start(t: &str) -> bool {
    t == "<<<<<<<" || t.starts_with("<<<<<<< ")
}
fn is_end(t: &str) -> bool {
    t == ">>>>>>>" || t.starts_with(">>>>>>> ")
}
fn is_base(t: &str) -> bool {
    t == "|||||||" || t.starts_with("||||||| ")
}

/// Check the files of a commit. A finding with severity "block" makes `ok`
/// false: a secret, a secret file, a file over 50 MB or a conflict marker.
pub fn guard_commit(files: &[GuardFile]) -> Report {
    guard_commit_with(files, &|_| false)
}

/// `guard_commit`, and a line where `in_vault` finds the value of a vault secret blocks too.
pub fn guard_commit_with(files: &[GuardFile], in_vault: &dyn Fn(&str) -> bool) -> Report {
    let mut findings: Vec<Finding> = Vec::new();
    // The guard reads all files, also after the list of findings is full: a block must not hide.
    let mut blocked = false;
    for file in files {
        if file.deleted {
            continue;
        }
        let mut counts: std::collections::HashMap<&'static str, usize> = std::collections::HashMap::new();
        let mut add = |kind: &'static str, severity: &'static str, line: u64, detail: String, findings: &mut Vec<Finding>| {
            if severity == "block" {
                blocked = true;
            }
            let n = counts.entry(kind).or_default();
            if *n >= MAX_PER_KIND || findings.len() >= MAX_FINDINGS {
                return;
            }
            *n += 1;
            findings.push(Finding { kind, severity, file: file.path.clone(), line, detail });
        };
        if let Some(reason) = secret_reason(&file.path) {
            add("secret-file", "block", 0, format!("{reason} Keep it out of the commit."), &mut findings);
        }
        let size = format!("{:.1}", file.size as f64 / MB as f64);
        if file.size > 50 * MB {
            add("large-file", "block", 0, format!("This file has {size} MB. Many git hosts refuse a file over 50 MB."), &mut findings);
        } else if file.size > 5 * MB {
            add("large-file", "warn", 0, format!("This file has {size} MB. Git keeps each version of it, so the repo grows."), &mut findings);
        }
        if file.binary {
            continue;
        }
        let lines: Vec<(u64, &str)> = file.added.iter().map(|a| (a.line, a.text.strip_suffix('\r').unwrap_or(&a.text))).collect();
        // "=======" alone is also the line under a title in Markdown. It counts only next to other markers.
        let markers = lines.iter().any(|(_, t)| is_start(t) || is_end(t));
        for (line, text) in lines {
            if is_start(text) || is_end(text) || (markers && (text == "=======" || is_base(text))) {
                let shown: String = text.chars().take(7).collect();
                add("conflict-marker", "block", line, format!("A conflict marker ({shown}) is on line {line}. Resolve the conflict first."), &mut findings);
                continue;
            }
            let secret = if in_vault(text) { Some("A secret from your vault".to_owned()) } else { secret_on(text, &file.path) };
            if let Some(secret) = secret {
                add("secret", "block", line, format!("{secret} is on line {line}."), &mut findings);
            }
        }
    }
    // The findings that block come first.
    findings.sort_by_key(|f| f.severity != "block");
    Report { findings, ok: !blocked }
}

fn size_on_disk(root: &Path, path: &str) -> u64 {
    std::fs::symlink_metadata(root.join(path)).map(|m| m.len()).unwrap_or(0)
}

impl Git {
    /// Check the staged change of a repo.
    pub async fn staged_guard(&self, root: &Path) -> Result<(Report, usize)> {
        self.require_layout(root).await?;
        let r = self
            .run(
                root,
                &av![
                    "-c",
                    "core.quotePath=true",
                    "diff",
                    "--cached",
                    "--relative",
                    "--unified=0",
                    "--no-color",
                    "--no-ext-diff",
                    "--no-textconv",
                    "-M",
                    "--src-prefix=a/",
                    "--dst-prefix=b/"
                ],
                RunOpts::default().max(64 * 1024 * 1024).timeout_secs(60),
            )
            .await?;
        if !r.ok() {
            return Err(EngineError::unavailable(format!("git diff failed: {}", r.why(300))));
        }
        let diff = parse_unified_diff(&r.out());
        // The sizes of the staged versions (the index), in one call to git.
        let live: Vec<&DiffFile> = diff.iter().filter(|f| !f.deleted).collect();
        let mut sizes: std::collections::HashMap<String, u64> = std::collections::HashMap::new();
        // One line for each path: a name with a line break would shift the answers, so then each size comes from the disk.
        if !live.is_empty() && !live.iter().any(|f| f.path.contains(['\r', '\n'])) {
            let input: String = live.iter().map(|f| format!(":./{}\n", f.path)).collect();
            let s = self
                .run(root, &av!["cat-file", "--batch-check=%(objectsize)"], RunOpts::default().input(input.into_bytes()).max(8 * 1024 * 1024).timeout_secs(60))
                .await?;
            let text = s.out();
            for (f, line) in live.iter().zip(text.split('\n')) {
                if let Ok(n) = line.trim().parse::<u64>() {
                    sizes.insert(f.path.clone(), n);
                }
            }
        }
        let root_owned = root.to_path_buf();
        let files: Vec<GuardFile> = diff
            .into_iter()
            .map(|f| {
                let size = if f.deleted { 0 } else { sizes.get(&f.path).copied().unwrap_or_else(|| size_on_disk(&root_owned, &f.path)) };
                GuardFile { path: f.path, added: f.added, size, binary: f.binary, deleted: f.deleted }
            })
            .collect();
        let count = files.len();
        // The values of the vault, read once for this run (the Keychain can be slow: not on the runtime).
        let finder = match self.secrets.get().cloned() {
            Some(finder) => tokio::task::spawn_blocking(move || finder()).await.ok(),
            None => None,
        };
        let report = match &finder {
            Some(in_vault) => guard_commit_with(&files, &**in_vault),
            None => guard_commit(&files),
        };
        Ok((report, count))
    }

    /// Stop a commit that the guard blocks (a secret, a secret file, a file over 50 MB, a conflict marker).
    pub async fn refuse_blocked_commit(&self, root: &Path) -> Result<()> {
        let (report, _) = self.staged_guard(root).await?;
        if report.ok {
            return Ok(());
        }
        let blocks = report.findings.iter().filter(|f| f.severity == "block").count();
        Err(EngineError::denied(format!(
            "The commit guard stops this commit: {blocks} {} it (a secret, a secret file, a file over 50 MB or a conflict marker). Source Control in Moss shows them.",
            if blocks == 1 { "thing blocks" } else { "things block" }
        ))
        .with_details(serde_json::json!({ "guard": "blocked", "blocks": blocks })))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GuardArgs {
    repo_id: String,
}

/// `dev.guard`: the commit guard on the staged change. Reading needs no consent.
pub(crate) fn register(r: &mut Registry, git: &Arc<Git>) {
    let git = git.clone();
    r.add("dev.guard", move |_ctx: enigma_core::Ctx, a: GuardArgs| {
        let git = git.clone();
        async move {
            let repo = git.repo(&a.repo_id)?;
            let (report, files) = git.staged_guard(&repo.root).await?;
            Ok(serde_json::json!({ "report": report, "files": files }))
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    fn file(path: &str, lines: &[&str]) -> GuardFile {
        GuardFile {
            path: path.to_owned(),
            added: lines.iter().enumerate().map(|(i, t)| AddedLine { line: i as u64 + 1, text: (*t).to_owned() }).collect(),
            size: 100,
            binary: false,
            deleted: false,
        }
    }

    fn blocks(files: &[GuardFile]) -> Vec<(&'static str, String)> {
        guard_commit(files).findings.iter().filter(|f| f.severity == "block").map(|f| (f.kind, f.detail.clone())).collect()
    }

    #[test]
    fn finds_tokens_without_showing_them() {
        let gh = format!("const t = \"ghp_{}\";", "a1B2c3D4".repeat(5));
        let r = guard_commit(&[file("a.js", &[&gh, "AKIAABCDEFGHIJKLMNOP", "ok line"])]);
        assert!(!r.ok);
        assert_eq!(r.findings.len(), 2);
        let all: String = r.findings.iter().map(|f| f.detail.clone()).collect();
        assert!(all.contains("A GitHub token (ghp_…)") && all.contains("An AWS access key (AKIA…)"));
        assert!(!all.contains("a1B2c3D4"), "{all}");
        let pem = guard_commit(&[file("k.txt", &["-----BEGIN RSA PRIVATE KEY-----"])]);
        assert_eq!(pem.findings[0].detail, "A private key block is on line 1.");
        let google = format!("key = AIza{}", "x9Y8z7W6".repeat(5).chars().take(35).collect::<String>());
        assert!(!guard_commit(&[file("g.txt", &[&google])]).ok);
    }

    #[test]
    fn blocks_a_value_of_the_vault_without_showing_it() {
        // A plain line that no rule of shapes finds: only the vault knows it is a secret.
        let line = "const region = 'q7-plain-vault-value';";
        assert!(guard_commit(&[file("a.js", &[line])]).ok);
        let in_vault = |t: &str| t.contains("q7-plain-vault-value");
        let r = guard_commit_with(&[file("a.js", &["ok line", line])], &in_vault);
        assert!(!r.ok);
        assert_eq!(r.findings.len(), 1);
        let f = &r.findings[0];
        assert_eq!((f.kind, f.severity, f.line), ("secret", "block", 2));
        assert_eq!(f.detail, "A secret from your vault is on line 2.");
        assert!(guard_commit_with(&[file("a.js", &["ok line"])], &in_vault).ok);
    }

    #[test]
    fn finds_assigned_secrets_but_not_placeholders() {
        assert!(!guard_commit(&[file("c.ts", &["const password = \"Zx9fQ3kLm82pVb7Nw\";"])]).ok);
        assert!(!guard_commit(&[file("c.yml", &["db_password: Zx9fQ3kLm82pVb7Nw"])]).ok);
        assert!(!guard_commit(&[file("config/app.env", &["API_TOKEN=Zx9fQ3kLm82pVb7Nw"])]).ok);
        for fine in [
            "const password = \"changeme\";",
            "password: process.env.PASSWORD",
            "token = \"your-token-here-please\"",
            "const url = \"https://example.com/path\";",
            "secret = \"aaaaaaaaaaaaaaaaaaaa\"",
            "path = \"/etc/ssl/certs/ca.pem\"",
        ] {
            assert!(guard_commit(&[file("c.ts", &[fine])]).ok, "{fine}");
        }
        // A lock file holds long hashes that are not secrets.
        assert!(guard_commit(&[file("pnpm-lock.yaml", &["token: Zx9fQ3kLm82pVb7Nw"])]).ok);
    }

    #[test]
    fn blocks_secret_files_large_files_and_conflict_markers() {
        let b = blocks(&[file(".env", &["A=1"])]);
        assert_eq!(b[0].0, "secret-file");
        assert!(guard_commit(&[file(".env.example", &["A=1"])]).ok);
        let mut big = file("data.bin", &[]);
        big.size = 51 * MB;
        big.binary = true;
        assert_eq!(blocks(&[big.clone()])[0].0, "large-file");
        big.size = 6 * MB;
        let r = guard_commit(&[big]);
        assert!(r.ok && r.findings[0].severity == "warn");
        let m = blocks(&[file("a.txt", &["x", "<<<<<<< HEAD", "a", "=======", "b", ">>>>>>> other"])]);
        assert_eq!(m.len(), 3, "{m:?}");
        // A title underline in Markdown is not a marker.
        assert!(guard_commit(&[file("README.md", &["Title", "======="])]).ok);
        // A deleted file adds nothing.
        let mut gone = file(".env", &[]);
        gone.deleted = true;
        assert!(guard_commit(&[gone]).ok);
    }

    #[test]
    fn parses_a_diff() {
        let text = "diff --git a/src/a.ts b/src/a.ts\nindex 1..2 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,0 +2,2 @@\n+one\n+++ b/x\n\
diff --git a/new file.txt b/new file.txt\nnew file mode 100644\n--- /dev/null\n+++ b/new file.txt\n@@ -0,0 +1 @@\n+hello\n\
diff --git a/old.txt b/moved.txt\nsimilarity index 90%\nrename from old.txt\nrename to moved.txt\n\
diff --git a/gone.txt b/gone.txt\ndeleted file mode 100644\n--- a/gone.txt\n+++ /dev/null\n@@ -1 +0,0 @@\n-bye\n\
diff --git \"a/caf\\303\\251.txt\" \"b/caf\\303\\251.txt\"\nnew file mode 100644\nBinary files /dev/null and \"b/caf\\303\\251.txt\" differ\n";
        let files = parse_unified_diff(text);
        let names: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(names, vec!["src/a.ts", "new file.txt", "moved.txt", "gone.txt", "café.txt"]);
        // An added line that looks like a header is a line.
        assert_eq!(files[0].added.len(), 2);
        assert_eq!(files[0].added[1].text, "++ b/x");
        assert_eq!(files[0].added[0].line, 2);
        assert!(files[3].deleted && files[4].binary);
    }
}
