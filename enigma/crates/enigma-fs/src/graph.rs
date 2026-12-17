//! `fs.graph`: which file of a project uses which other file. It reads the
//! import lines of each language and resolves them to files of the project.
//! For Swift, Kotlin, Java, C# and Dart, a file also links to the files that
//! declare the types it names. Nothing runs, and no package loads.
//!
//! Config and build files link to the files that they name: Dockerfile COPY and
//! ADD, compose build, volumes and env_file, and path strings in YAML, JSON and
//! TOML. HTML and CSS link to their assets. Such an edge needs a target that
//! exists in the project, and `via` says which rule made it.
//!
//! Each edge is a guess from the text. This is a port of the graph of Rumi.

use crate::search::read_text_max;
use crate::{Fs, blocking, walk};
use enigma_core::{Ctx, Registry, Result};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

const MAX_FILES_WALKED: usize = 30_000;
const MAX_TEXT: u64 = 256 * 1024;
const SCAN_FILES: usize = 4000;
const MAX_EDGES: usize = 8000;
const CACHE: Duration = Duration::from_secs(2 * 60);
const BUDGET: Duration = Duration::from_secs(50);

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Import,
    Include,
    Symbol,
    Asset,
    Link,
}

impl Kind {
    fn as_str(self) -> &'static str {
        match self {
            Kind::Import => "import",
            Kind::Include => "include",
            Kind::Symbol => "symbol",
            Kind::Asset => "asset",
            Kind::Link => "link",
        }
    }
}

struct Node {
    path: String,
    lang: String,
    size: u64,
}

struct Edge {
    from: String,
    to: String,
    kind: Kind,
    line: Option<usize>,
    via: Option<String>,
}

/// The graph of a project.
pub(crate) struct Graph {
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    scanned: usize,
    truncated: bool,
}

impl Graph {
    fn json(&self, cached: bool) -> Value {
        let nodes: Vec<Value> =
            self.nodes.iter().map(|n| json!({ "path": n.path, "lang": n.lang, "size": n.size })).collect();
        let edges: Vec<Value> = self
            .edges
            .iter()
            .map(|e| {
                let mut o = json!({ "from": e.from, "to": e.to, "kind": e.kind.as_str() });
                if let Some(line) = e.line {
                    o["line"] = json!(line);
                }
                if let Some(via) = &e.via {
                    o["via"] = json!(via);
                }
                o
            })
            .collect();
        json!({ "nodes": nodes, "edges": edges, "scanned": self.scanned, "truncated": self.truncated, "cached": cached })
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GraphArgs {
    repo_id: String,
    #[serde(default)]
    refresh: Option<bool>,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("fs.graph", move |ctx, a: GraphArgs| graph(f.clone(), ctx, a));
}

async fn graph(fs: Arc<Fs>, ctx: Ctx, a: GraphArgs) -> Result<Value> {
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    if a.refresh != Some(true) {
        let hit = fs.graphs.lock().unwrap_or_else(|e| e.into_inner()).get(&repo.id).cloned();
        if let Some((at, g)) = hit
            && at.elapsed() < CACHE
        {
            return Ok(g.json(true));
        }
    }
    let root = repo.root.clone();
    let built = Arc::new(blocking(move || Ok(build_project(&root))).await?);
    fs.graphs.lock().unwrap_or_else(|e| e.into_inner()).insert(repo.id.clone(), (Instant::now(), built.clone()));
    Ok(built.json(false))
}

/// The graph of the files of a project on the disk.
fn build_project(root: &Path) -> Graph {
    let files = walk::files_sized(root, MAX_FILES_WALKED, Some(Instant::now() + BUDGET));
    build(&files, |path| read_text_max(&root.join(path), MAX_TEXT).map(|b| String::from_utf8_lossy(&b).into_owned()), SCAN_FILES, MAX_EDGES)
}

// ---------------------------------------------------------------------------
// The languages

fn lang_of_ext(ext: &str) -> Option<&'static str> {
    Some(match ext {
        ".js" | ".jsx" | ".mjs" | ".cjs" => "js",
        ".ts" | ".tsx" | ".mts" | ".cts" => "ts",
        ".vue" => "vue",
        ".svelte" => "svelte",
        ".astro" => "astro",
        ".css" | ".scss" | ".sass" | ".less" => "css",
        ".html" | ".htm" => "html",
        ".md" | ".mdx" => "md",
        ".py" => "py",
        ".go" => "go",
        ".rs" => "rs",
        ".java" => "java",
        ".kt" | ".kts" => "kt",
        ".swift" => "swift",
        ".cs" => "cs",
        ".dart" => "dart",
        ".c" | ".h" | ".cc" | ".cpp" | ".hpp" | ".m" | ".mm" => "c",
        ".rb" => "rb",
        ".php" => "php",
        ".sh" | ".bash" | ".zsh" => "sh",
        ".yml" | ".yaml" => "yaml",
        ".json" | ".jsonc" => "json",
        ".toml" => "toml",
        ".dockerfile" => "docker",
        _ => return None,
    })
}

/// Config languages go last: a limit never drops a source file for them.
fn config_rank(lang: &str) -> u8 {
    match lang {
        "docker" | "compose" => 1,
        "yaml" | "toml" => 2,
        "json" => 3,
        _ => 0,
    }
}

macro_rules! re {
    ($name:ident, $pat:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pat).expect("a fixed pattern"));
    };
}

re!(COMPOSE, r"^(docker-)?compose([.-][\w.-]*)?\.ya?ml$");
re!(DOCKERFILE, r"^(dockerfile|containerfile)(\..+)?$");
re!(LOCK, r"(-lock\.(json|ya?ml)|\.lock|\.lock\.json)$");
re!(ASSET, r"(?i)\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp4|webm|mp3|wav|css|js|json|pdf)$");
re!(JS_SPEC, r#"(?:\bimport\s+(?:[\w*{}\s,$]+\s+from\s+)?|\bexport\s+(?:[\w*{}\s,$]+\s+)?from\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\n]+)['"]"#);
re!(PY_FROM, r"(?m)^[ \t]*from[ \t]+(\.*)([\w.]*)[ \t]+import[ \t]+\(?([\w ,\t*]+)");
re!(PY_IMPORT, r"(?m)^[ \t]*import[ \t]+([\w., \t]+)");
re!(TYPE_DECL, r"\b(?:class|struct|enum|protocol|interface|actor|typealias|object|record|mixin)\s+([A-Z][A-Za-z0-9_]{2,})");
re!(CAPITAL_WORD, r"\b[A-Z][A-Za-z0-9_]{2,}\b");
re!(CSS_IMPORT, r#"@(?:import|use|forward)\s+(?:url\()?['"]?([^'")\s;]+)"#);
re!(CSS_URL, r#"url\(\s*['"]?([^'")]+)['"]?\s*\)"#);
re!(HTML_SRC, r#"\b(src|href)\s*=\s*["']([^"'#?]+)"#);
re!(HTML_SRCSET, r#"\bsrcset\s*=\s*["']([^"']+)["']"#);
re!(MD_LINK, r"!?\[[^\]]*\]\(\s*<?([^)\s>#]+)");
re!(GO_IMPORT, r#"(?m)^\s*(?:import\s+)?(?:[\w.]+\s+)?"([\w./-]+)""#);
re!(RS_MOD, r"(?m)^\s*(?:pub\s+)?mod\s+(\w+)\s*;");
re!(RS_USE, r"\buse\s+crate::([\w:]+)");
re!(JVM_IMPORT, r"(?m)^\s*import\s+(?:static\s+)?([\w.]+?)(?:\.\*)?\s*;?\s*$");
re!(DART_IMPORT, r#"(?m)^\s*(?:import|export|part)\s+['"]([^'"]+)['"]"#);
re!(DART_PACKAGE, r"^package:[^/]+/(.+)$");
re!(C_INCLUDE, r#"(?m)^\s*#\s*(?:include|import)\s+"([^"]+)""#);
re!(RB_RELATIVE, r#"\brequire_relative\s*\(?\s*['"]([^'"]+)['"]"#);
re!(RB_REQUIRE, r#"\brequire\s*\(?\s*['"]([^'"]+)['"]"#);
re!(PHP_INCLUDE, r#"\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]/?([^'"]+\.php)['"]"#);
re!(SH_SOURCE, r#"(?m)^\s*(?:source|\.)\s+["']?([\w./-]+)"#);
re!(URL_SCHEME, r"(?i)^[a-z][a-z0-9+.-]*://");
re!(SCHEME, r"(?i)^[a-z][a-z0-9+.-]*:");
re!(WEB_SKIP_CSS, r"(?i)^(https?:|data:)");
re!(WEB_SKIP_URL, r"(?i)^(https?:|data:|#|//)");
re!(WEB_SKIP_HTML, r"(?i)^(https?:|data:|mailto:|tel:|javascript:|//)");
re!(WEB_SKIP_SRCSET, r"(?i)^(https?:|data:|//)");
re!(WEB_SKIP_MD, r"(?i)^(https?:|mailto:|data:)");
re!(QUOTED, r#""([^"\\\n]*)"|'([^'\n]*)'"#);
re!(YAML_VALUE, r#"^(?:-\s+)*(?:[\w.\-"']+:\s+)?([^\s"'#][^#]*?)\s*(?:\s#.*)?$"#);
re!(PATH_EXT, r"\.[A-Za-z0-9]{1,8}$");
re!(DOCKER_FLAG, r"^--([\w-]+)(?:=(\S*))?\s*");
re!(DOCKER_WORD, r#""([^"]*)"|'([^']*)'|(\S+)"#);
re!(DOCKER_OP, r"^\s*([A-Za-z]+)\b\s*(.*)$");
re!(COMPOSE_KEY, r"^(build|env_file|volumes):\s*(.*)$");
re!(YAML_QUOTE, r#"^"([^"]*)"|^'([^']*)'"#);

fn ext_of(path: &str) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    match name.rfind('.') {
        Some(i) if i > 0 => name[i..].to_lowercase(),
        _ => String::new(),
    }
}

fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

/// The language family of a path, or None when the graph ignores the file.
fn lang_of(path: &str) -> Option<&'static str> {
    let name = base_name(path).to_lowercase();
    if DOCKERFILE.is_match(&name) {
        return Some("docker");
    }
    if LOCK.is_match(&name) {
        return None;
    }
    if COMPOSE.is_match(&name) {
        return Some("compose");
    }
    lang_of_ext(&ext_of(path))
}

/// Join a base folder and a relative path, with "." and ".." resolved. None when it leaves the project.
fn join_path(base: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = if base.is_empty() { Vec::new() } else { base.split('/').collect() };
    for part in rel.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

fn slash(dir: &str) -> &'static str {
    if dir.is_empty() { "" } else { "/" }
}

/// Offsets of the starts of the lines of a text, to find the line of a match.
struct Lines {
    starts: Vec<usize>,
}

impl Lines {
    fn new(text: &str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
        Self { starts }
    }

    /// The line (from 1) of the first word at or after `at`: a pattern can start with white space.
    fn of(&self, text: &str, at: usize) -> usize {
        let mut at = at.min(text.len());
        while let Some(c) = text.get(at..).and_then(|t| t.chars().next()) {
            if !c.is_whitespace() {
                break;
            }
            at += c.len_utf8();
        }
        self.starts.partition_point(|s| *s <= at)
    }
}

// ---------------------------------------------------------------------------
// The builder

struct Builder<'a> {
    all: HashMap<&'a str, u64>,
    edges: Vec<Edge>,
    seen: HashSet<(String, String)>,
    cut: bool,
    max_edges: usize,
}

/// The file that the builder reads now.
struct Cx<'a> {
    path: &'a str,
    dir: &'a str,
    text: &'a str,
    lines: Lines,
}

impl Builder<'_> {
    fn add(&mut self, cx: &Cx, to: Option<String>, kind: Kind, at: Option<usize>, via: Option<&str>) {
        let Some(to) = to else { return };
        if to == cx.path || !self.all.contains_key(to.as_str()) {
            return;
        }
        let key = (cx.path.to_owned(), to);
        if self.seen.contains(&key) {
            return;
        }
        if self.edges.len() >= self.max_edges {
            self.cut = true;
            return;
        }
        self.seen.insert(key.clone());
        self.edges.push(Edge {
            from: key.0,
            to: key.1,
            kind,
            line: at.map(|a| cx.lines.of(cx.text, a)),
            via: via.map(str::to_owned),
        });
    }

    fn has(&self, path: &str) -> bool {
        self.all.contains_key(path)
    }

    /// The first candidate that is a file of the project.
    fn first<I: IntoIterator<Item = Option<String>>>(&self, candidates: I) -> Option<String> {
        candidates.into_iter().flatten().find(|c| self.has(c))
    }

    /// A file that a config value names: next to the file first, then from the root.
    fn local(&self, dir: &str, spec: &str) -> Option<String> {
        self.first([join_path(dir, spec), join_path("", spec)])
    }

    fn js_candidates(base: Option<String>) -> Vec<Option<String>> {
        const EXT: [&str; 12] = [".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".json", ".css", ".scss"];
        let Some(base) = base else { return Vec::new() };
        // A TypeScript file can import "./x.js" for the source "./x.ts".
        let no_js = strip_js_ext(&base);
        let ext = &EXT;
        let mut out = vec![Some(base.clone())];
        out.extend(ext.iter().map(|e| Some(format!("{base}{e}"))));
        out.extend(ext.iter().map(|e| Some(format!("{no_js}{e}"))));
        out.extend(ext.iter().map(|e| Some(format!("{base}/index{e}"))));
        out
    }

    fn resolve_js(&self, file: &str, spec: &str) -> Option<String> {
        let base = if spec.starts_with('.') {
            join_path(dir_of(file), spec)
        } else if spec.starts_with("@/") || spec.starts_with("~/") {
            join_path("src", &spec[2..])
        } else if let Some(rest) = spec.strip_prefix('/') {
            join_path("", rest)
        } else {
            let both = [join_path("src", spec), join_path("", spec)];
            return self.first(both.into_iter().flat_map(Self::js_candidates));
        };
        self.first(Self::js_candidates(base))
    }

    /// The files that a Dockerfile source names: a file, or the files that a simple glob matches.
    fn docker_targets(&self, files: &[(String, u64)], dir: &str, spec: &str) -> Vec<String> {
        let bases: &[&str] = if dir.is_empty() { &[""] } else { &[dir, ""] };
        let glob = spec.contains(['*', '?', '[']);
        for base in bases {
            let Some(at) = join_path(base, spec.trim_start_matches('/')) else { continue };
            if !glob {
                if self.has(&at) {
                    return vec![at];
                }
                continue;
            }
            let mut pattern = String::from("^");
            for c in at.chars() {
                match c {
                    '.' | '+' | '^' | '$' | '{' | '}' | '(' | ')' | '|' | '\\' => {
                        pattern.push('\\');
                        pattern.push(c);
                    }
                    '*' => pattern.push_str("[^/]*"),
                    '?' => pattern.push_str("[^/]"),
                    c => pattern.push(c),
                }
            }
            pattern.push('$');
            let Ok(re) = Regex::new(&pattern) else { continue };
            let hits: Vec<String> = files.iter().filter(|(p, _)| re.is_match(p)).take(20).map(|(p, _)| p.clone()).collect();
            if !hits.is_empty() {
                return hits;
            }
        }
        Vec::new()
    }

    /// Edges of a compose file: build, volumes with a host path, and env_file.
    fn compose_edges(&mut self, cx: &Cx) {
        let lines = yaml_lines(cx.text);
        for (i, line) in lines.iter().enumerate() {
            let Some(m) = COMPOSE_KEY.captures(&line.text) else { continue };
            let key = &m[1];
            let inline = unquote(&m[2]);
            let kids = yaml_children(&lines, i);
            let kid_value = |name: &str| -> Option<String> {
                let re = Regex::new(&format!(r"^(?:-\s+)?{name}:\s*(.+)$")).ok()?;
                kids.iter().find_map(|k| re.captures(&k.text).map(|c| unquote(&c[1])))
            };
            match key {
                "build" => {
                    let context = if inline.is_empty() { kid_value("context").unwrap_or_default() } else { inline };
                    if context.is_empty() || URL_SCHEME.is_match(&context) || context.starts_with("git@") {
                        continue;
                    }
                    let dockerfile = kid_value("dockerfile").unwrap_or_else(|| "Dockerfile".to_owned());
                    for base in [join_path(cx.dir, &context), join_path("", &context)] {
                        let to = self.first([join_path(base.as_deref().unwrap_or(""), &dockerfile)]);
                        if to.is_some() {
                            self.add(cx, to, Kind::Include, Some(line.at), Some("build"));
                            break;
                        }
                    }
                }
                "env_file" => {
                    let items: Vec<String> = if !inline.is_empty() {
                        if inline.starts_with('[') {
                            let end = inline.rfind(']').unwrap_or(inline.len());
                            inline[1..end.max(1)].split(',').map(unquote).collect()
                        } else {
                            vec![inline]
                        }
                    } else {
                        kids.iter()
                            .filter_map(|k| {
                                let t = k.text.strip_prefix("- ").map_or(k.text.as_str(), str::trim_start);
                                if let Some(p) = t.strip_prefix("path:") {
                                    let v = p.trim();
                                    return (!v.is_empty()).then(|| unquote(v));
                                }
                                let word_key = t.split_once(':').is_some_and(|(k, rest)| {
                                    !k.is_empty() && k.chars().all(|c| c.is_alphanumeric() || c == '_') && rest.starts_with(char::is_whitespace)
                                });
                                (k.text.starts_with("- ") && !word_key).then(|| unquote(t))
                            })
                            .collect()
                    };
                    for item in items.into_iter().filter(|i| !i.is_empty()) {
                        let to = self.local(cx.dir, &item);
                        self.add(cx, to, Kind::Include, Some(line.at), Some("env_file"));
                    }
                }
                _ => {
                    for k in &kids {
                        let source = k.text.strip_prefix("- ").unwrap_or(&k.text).trim_start();
                        let spec = if let Some(s) = source.strip_prefix("source:") {
                            unquote(s.trim_start())
                        } else if k.text.starts_with("- ") {
                            unquote(source)
                        } else {
                            String::new()
                        };
                        let host = spec.split(':').next().unwrap_or("");
                        if host.starts_with("./") || host.starts_with("../") {
                            let to = self.local(cx.dir, host);
                            self.add(cx, to, Kind::Include, Some(k.at), Some("volume"));
                        }
                    }
                }
            }
        }
    }

    /// Edges from string values in YAML, JSON and TOML that name a file of the project.
    fn value_edges(&mut self, cx: &Cx, lang: &str) {
        for (n, (v, at)) in value_strings(lang, cx.text).into_iter().enumerate() {
            if n + 1 > 5000 {
                break;
            }
            if !looks_like_path(&v) {
                continue;
            }
            let to = self.local(cx.dir, &v);
            self.add(cx, to, Kind::Link, Some(at), Some("value"));
        }
    }
}

fn strip_js_ext(base: &str) -> String {
    for ext in [".js", ".jsx", ".mjs", ".mjsx", ".cjs", ".cjsx"] {
        if let Some(stripped) = base.strip_suffix(ext) {
            return stripped.to_owned();
        }
    }
    base.to_owned()
}

struct YamlLine {
    indent: usize,
    text: String,
    at: usize,
}

/// The lines of a YAML text without blank lines and comments.
fn yaml_lines(text: &str) -> Vec<YamlLine> {
    let mut out = Vec::new();
    let mut offset = 0;
    for raw in text.split('\n') {
        let at = offset;
        offset += raw.len() + 1;
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        out.push(YamlLine { indent: line.len() - line.trim_start().len(), text: trimmed.to_owned(), at });
    }
    out
}

/// The lines under a key: deeper lines, and list items at the same depth.
fn yaml_children(lines: &[YamlLine], index: usize) -> Vec<&YamlLine> {
    let head = &lines[index];
    lines[index + 1..]
        .iter()
        .take_while(|l| l.indent > head.indent || (l.indent == head.indent && l.text.starts_with("- ")))
        .collect()
}

/// A YAML scalar without its quotes and its trailing comment.
fn unquote(value: &str) -> String {
    let v = value.trim();
    if let Some(q) = YAML_QUOTE.captures(v) {
        return q.get(1).or_else(|| q.get(2)).map_or("", |m| m.as_str()).to_owned();
    }
    // A " #" starts a comment.
    match v.find(" #").or_else(|| v.find("\t#")) {
        Some(i) => v[..i].trim().to_owned(),
        None => v.to_owned(),
    }
}

/// The string values of a YAML, JSON or TOML text, with the offset of each one.
fn value_strings(lang: &str, text: &str) -> Vec<(String, usize)> {
    let mut out: Vec<(String, usize)> = QUOTED
        .captures_iter(text)
        .filter_map(|m| {
            let whole = m.get(0)?;
            Some((m.get(1).or_else(|| m.get(2))?.as_str().to_owned(), whole.start()))
        })
        .collect();
    if lang == "yaml" {
        for line in yaml_lines(text) {
            if let Some(m) = YAML_VALUE.captures(&line.text) {
                out.push((m[1].to_owned(), line.at));
            }
        }
    }
    out
}

/// True when a string looks like the path of a file: relative, with a folder or an extension.
fn looks_like_path(v: &str) -> bool {
    if v.chars().count() < 2 || v.chars().count() > 300 || v.chars().any(char::is_whitespace) {
        return false;
    }
    if SCHEME.is_match(v) || v.starts_with('/') {
        return false;
    }
    if v.contains(['*', '?', '[', ']', '{', '}', '<', '>', '$', '|', '`', ';', '&', '!', '^', '~']) {
        return false;
    }
    v.contains('/') || PATH_EXT.is_match(v)
}

struct DockerOp {
    op: String,
    args: String,
    at: usize,
}

/// The instructions of a Dockerfile, with continued lines joined.
fn docker_instructions(text: &str) -> Vec<DockerOp> {
    let mut out = Vec::new();
    let mut cur: Option<DockerOp> = None;
    let mut offset = 0;
    for raw in text.split('\n') {
        let start = offset;
        offset += raw.len() + 1;
        let mut line = raw.strip_suffix('\r').unwrap_or(raw).to_owned();
        if cur.is_none() {
            let trimmed = line.trim_start();
            if trimmed.is_empty() || trimmed.starts_with('#') {
                continue;
            }
            let Some(m) = DOCKER_OP.captures(&line) else { continue };
            cur = Some(DockerOp { op: m[1].to_uppercase(), args: String::new(), at: start });
            line = m[2].to_owned();
        } else if line.trim_start().starts_with('#') {
            continue;
        }
        let more = line.trim_end().ends_with('\\');
        let part = if more { line.trim_end().trim_end_matches('\\').trim().to_owned() } else { line.trim().to_owned() };
        if let Some(c) = cur.as_mut() {
            c.args = if !c.args.is_empty() && !part.is_empty() {
                format!("{} {part}", c.args)
            } else if c.args.is_empty() {
                part
            } else {
                c.args.clone()
            };
        }
        if !more {
            out.extend(cur.take());
        }
    }
    out.extend(cur);
    out
}

/// The local sources of a COPY or ADD: the words before the destination. A
/// copy from another stage (--from=), a URL, a variable and a heredoc give none.
fn docker_sources(args: &str) -> Vec<String> {
    let mut rest = args.trim();
    while let Some(m) = DOCKER_FLAG.captures(rest) {
        if &m[1] == "from" {
            return Vec::new();
        }
        rest = &rest[m.get(0).map_or(0, |w| w.end())..];
    }
    if rest.contains("<<") {
        return Vec::new();
    }
    let words: Vec<String> = if rest.starts_with('[') {
        match serde_json::from_str::<Value>(rest) {
            Ok(Value::Array(list)) => list.into_iter().filter_map(|w| w.as_str().map(str::to_owned)).collect(),
            _ => return Vec::new(),
        }
    } else {
        DOCKER_WORD
            .captures_iter(rest)
            .filter_map(|m| m.get(1).or_else(|| m.get(2)).or_else(|| m.get(3)).map(|w| w.as_str().to_owned()))
            .collect()
    };
    let count = words.len().saturating_sub(1);
    words
        .into_iter()
        .take(count)
        .filter(|w| !w.is_empty() && !URL_SCHEME.is_match(w) && !w.starts_with("git@") && !w.contains('$'))
        .collect()
}

fn py_specs(text: &str) -> Vec<(usize, String, Vec<String>, usize)> {
    let mut out = Vec::new();
    for m in PY_FROM.captures_iter(text) {
        let names = m[3]
            .split(',')
            .filter_map(|s| s.split_whitespace().next())
            .filter(|s| !s.is_empty() && *s != "*")
            .map(str::to_owned)
            .collect();
        out.push((m[1].len(), m[2].to_owned(), names, m.get(0).map_or(0, |w| w.start())));
    }
    for m in PY_IMPORT.captures_iter(text) {
        let at = m.get(0).map_or(0, |w| w.start());
        for part in m[1].split(',') {
            if let Some(module) = part.split_whitespace().next() {
                out.push((0, module.to_owned(), Vec::new(), at));
            }
        }
    }
    out
}

fn is_jvm(lang: &str) -> bool {
    lang == "kt" || lang == "java"
}

fn symbol_group(lang: &str) -> &str {
    if is_jvm(lang) { "jvm" } else { lang }
}

/// Make the graph of a list of files (sorted paths with their sizes). `read` gives the text of a file.
fn build(files: &[(String, u64)], read: impl Fn(&str) -> Option<String>, max_files: usize, max_edges: usize) -> Graph {
    let all: HashMap<&str, u64> = files.iter().map(|(p, s)| (p.as_str(), *s)).collect();
    let langs: HashMap<&str, &'static str> = files.iter().filter_map(|(p, _)| lang_of(p).map(|l| (p.as_str(), l))).collect();
    let mut code: Vec<&(String, u64)> = files.iter().filter(|(p, _)| langs.contains_key(p.as_str())).collect();
    code.sort_by_key(|(p, _)| config_rank(langs[p.as_str()]));
    let truncated = code.len() > max_files;
    let scan: Vec<&(String, u64)> = code.iter().take(max_files).copied().collect();
    let mut by_base: HashMap<String, Vec<&str>> = HashMap::new();
    for (p, _) in files {
        by_base.entry(base_name(p).to_lowercase()).or_default().push(p);
    }

    let mut b = Builder { all, edges: Vec::new(), seen: HashSet::new(), cut: false, max_edges };
    let mut types: HashMap<String, &str> = HashMap::new();
    let mut symbol_files: Vec<(&str, &str, String)> = Vec::new();

    for (path, _) in scan.iter().map(|f| (&f.0, f.1)) {
        let lang = langs[path.as_str()];
        let Some(text) = read(path) else { continue };
        if text.len() as u64 > MAX_TEXT {
            continue;
        }
        let dir = dir_of(path);
        let cx = Cx { path, dir, text: &text, lines: Lines::new(&text) };
        match lang {
            "js" | "ts" | "vue" | "svelte" | "astro" => {
                for m in JS_SPEC.captures_iter(&text) {
                    let to = b.resolve_js(path, &m[1]);
                    b.add(&cx, to, Kind::Import, m.get(0).map(|w| w.start()), None);
                }
            }
            "css" => {
                for m in CSS_IMPORT.captures_iter(&text) {
                    let spec = &m[1];
                    if WEB_SKIP_CSS.is_match(spec) {
                        continue;
                    }
                    let base = join_path(dir, spec);
                    let (partial, plain) = match &base {
                        Some(base) => {
                            let name = base_name(base);
                            let d = dir_of(base);
                            (Some(format!("{d}{}_{name}", slash(d))), true)
                        }
                        None => (None, false),
                    };
                    let mut candidates = Vec::new();
                    if plain {
                        let base = base.clone().unwrap_or_default();
                        candidates.push(Some(base.clone()));
                        candidates.push(Some(format!("{base}.css")));
                        candidates.push(Some(format!("{base}.scss")));
                    }
                    if let Some(p) = &partial {
                        candidates.push(Some(p.clone()));
                        candidates.push(Some(format!("{p}.scss")));
                    }
                    let to = b.first(candidates);
                    b.add(&cx, to, Kind::Import, m.get(0).map(|w| w.start()), Some("import"));
                }
                for m in CSS_URL.captures_iter(&text) {
                    let spec = &m[1];
                    if WEB_SKIP_URL.is_match(spec) {
                        continue;
                    }
                    let bare = spec.split(['?', '#']).next().unwrap_or("");
                    let to = match bare.strip_prefix('/') {
                        Some(rest) => join_path("", rest),
                        None => join_path(dir, bare),
                    };
                    b.add(&cx, to, Kind::Asset, None, Some("url"));
                }
            }
            "html" => {
                for m in HTML_SRC.captures_iter(&text) {
                    let spec = m[2].trim();
                    if WEB_SKIP_HTML.is_match(spec) {
                        continue;
                    }
                    let to = match spec.strip_prefix('/') {
                        Some(rest) => join_path("", rest),
                        None => join_path(dir, spec),
                    };
                    let kind = if ASSET.is_match(spec) { Kind::Asset } else { Kind::Link };
                    b.add(&cx, to, kind, None, Some(&m[1]));
                }
                // "srcset" lists images with a width or density: "a.png 1x, b.png 2x".
                for m in HTML_SRCSET.captures_iter(&text) {
                    for part in m[1].split(',') {
                        let spec = part.split_whitespace().next().unwrap_or("").split(['?', '#']).next().unwrap_or("");
                        if spec.is_empty() || WEB_SKIP_SRCSET.is_match(spec) {
                            continue;
                        }
                        let to = match spec.strip_prefix('/') {
                            Some(rest) => join_path("", rest),
                            None => join_path(dir, spec),
                        };
                        b.add(&cx, to, Kind::Asset, None, Some("srcset"));
                    }
                }
            }
            "docker" => {
                for ins in docker_instructions(&text) {
                    if ins.op != "COPY" && ins.op != "ADD" {
                        continue;
                    }
                    for spec in docker_sources(&ins.args) {
                        for to in b.docker_targets(files, dir, &spec) {
                            b.add(&cx, Some(to), Kind::Include, Some(ins.at), Some(&ins.op));
                        }
                    }
                }
            }
            "compose" => {
                b.compose_edges(&cx);
                b.value_edges(&cx, "yaml");
            }
            "yaml" | "json" | "toml" => b.value_edges(&cx, lang),
            "md" => {
                for m in MD_LINK.captures_iter(&text) {
                    let spec = &m[1];
                    if WEB_SKIP_MD.is_match(spec) {
                        continue;
                    }
                    let to = match spec.strip_prefix('/') {
                        Some(rest) => join_path("", rest),
                        None => join_path(dir, spec),
                    };
                    b.add(&cx, to, Kind::Link, None, None);
                }
            }
            "py" => {
                for (dots, module, names, at) in py_specs(&text) {
                    let mut base: Option<String> = Some(if dots > 0 { dir.to_owned() } else { String::new() });
                    for _ in 1..dots {
                        base = match base {
                            Some(cur) if !cur.is_empty() => Some(dir_of(&cur).to_owned()),
                            _ => None,
                        };
                    }
                    let Some(base) = base else { continue };
                    let module = module.split('.').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("/");
                    let roots: Vec<String> = if dots > 0 { vec![base] } else { vec![String::new(), "src".to_owned()] };
                    for root in roots {
                        let Some(here) = join_path(&root, &module) else { continue };
                        let hit = b.first([
                            (!module.is_empty()).then(|| format!("{here}.py")),
                            Some(format!("{here}{}__init__.py", slash(&here))),
                        ]);
                        if hit.is_some() {
                            b.add(&cx, hit, Kind::Import, Some(at), None);
                        }
                        // "from pkg import mod" can name a module too.
                        for name in &names {
                            let to = b.first([Some(format!("{here}{}{name}.py", slash(&here)))]);
                            b.add(&cx, to, Kind::Import, Some(at), None);
                        }
                    }
                }
            }
            "go" => {
                for m in GO_IMPORT.captures_iter(&text) {
                    let parts: Vec<&str> = m[1].split('/').collect();
                    if parts.len() < 2 {
                        continue;
                    }
                    // A Go import names a folder. Link to the files of the folder that ends with the same path.
                    let tail = parts[parts.len() - 2..].join("/");
                    let suffix = format!("/{tail}");
                    let hits: Vec<String> = code
                        .iter()
                        .filter(|(p, _)| {
                            ext_of(p) == ".go" && !p.ends_with("_test.go") && (dir_of(p) == tail || dir_of(p).ends_with(&suffix))
                        })
                        .take(4)
                        .map(|(p, _)| p.clone())
                        .collect();
                    for hit in hits {
                        b.add(&cx, Some(hit), Kind::Import, m.get(0).map(|w| w.start()), None);
                    }
                }
            }
            "rs" => {
                let name = base_name(path);
                let own = if matches!(name, "main.rs" | "lib.rs" | "mod.rs") {
                    Some(dir.to_owned())
                } else {
                    join_path(dir, name.strip_suffix(".rs").unwrap_or(name))
                };
                for m in RS_MOD.captures_iter(&text) {
                    let Some(base) = join_path(own.as_deref().unwrap_or(dir), &m[1]) else { continue };
                    let to = b.first([Some(format!("{base}.rs")), Some(format!("{base}/mod.rs"))]);
                    b.add(&cx, to, Kind::Import, m.get(0).map(|w| w.start()), None);
                }
                for m in RS_USE.captures_iter(&text) {
                    let parts: Vec<&str> = m[1].split("::").collect();
                    for n in (1..=parts.len()).rev() {
                        let Some(base) = join_path("src", &parts[..n].join("/")) else { continue };
                        let hit = b.first([Some(format!("{base}.rs")), Some(format!("{base}/mod.rs"))]);
                        if hit.is_some() {
                            b.add(&cx, hit, Kind::Import, m.get(0).map(|w| w.start()), None);
                            break;
                        }
                    }
                }
            }
            "java" | "kt" => {
                for m in JVM_IMPORT.captures_iter(&text) {
                    let as_path = m[1].replace('.', "/");
                    let (java, kt) = (format!("{as_path}.java"), format!("{as_path}.kt"));
                    let hit = code.iter().find(|(p, _)| p.ends_with(&java) || p.ends_with(&kt));
                    if let Some((p, _)) = hit {
                        b.add(&cx, Some(p.clone()), Kind::Import, m.get(0).map(|w| w.start()), None);
                    }
                }
                symbol_files.push((path.as_str(), lang, text.clone()));
            }
            "swift" | "cs" => symbol_files.push((path, lang, text.clone())),
            "dart" => {
                for m in DART_IMPORT.captures_iter(&text) {
                    let spec = &m[1];
                    if spec.starts_with("dart:") {
                        continue;
                    }
                    let to = match DART_PACKAGE.captures(spec) {
                        Some(pkg) => join_path("lib", &pkg[1]),
                        None => join_path(dir, spec),
                    };
                    b.add(&cx, to, Kind::Import, m.get(0).map(|w| w.start()), None);
                }
                symbol_files.push((path.as_str(), lang, text.clone()));
            }
            "c" => {
                for m in C_INCLUDE.captures_iter(&text) {
                    let spec = &m[1];
                    let near = join_path(dir, spec);
                    let key = {
                        let last = spec.rsplit('/').next().unwrap_or("");
                        (if last.is_empty() { spec } else { last }).to_lowercase()
                    };
                    let named = by_base.get(&key).map(Vec::as_slice).unwrap_or(&[]);
                    let to = match near {
                        Some(n) if b.has(&n) => Some(n),
                        _ if named.len() == 1 => Some(named[0].to_owned()),
                        _ => None,
                    };
                    b.add(&cx, to, Kind::Include, m.get(0).map(|w| w.start()), None);
                }
            }
            "rb" => {
                for m in RB_RELATIVE.captures_iter(&text) {
                    let Some(base) = join_path(dir, &m[1]) else { continue };
                    let to = b.first([Some(base.clone()), Some(format!("{base}.rb"))]);
                    b.add(&cx, to, Kind::Import, m.get(0).map(|w| w.start()), None);
                }
                for m in RB_REQUIRE.captures_iter(&text) {
                    let to = b.first([Some(format!("lib/{}.rb", &m[1]))]);
                    b.add(&cx, to, Kind::Import, m.get(0).map(|w| w.start()), None);
                }
            }
            "php" => {
                for m in PHP_INCLUDE.captures_iter(&text) {
                    b.add(&cx, join_path(dir, &m[1]), Kind::Include, m.get(0).map(|w| w.start()), None);
                }
            }
            "sh" => {
                for m in SH_SOURCE.captures_iter(&text) {
                    b.add(&cx, join_path(dir, &m[1]), Kind::Include, m.get(0).map(|w| w.start()), None);
                }
            }
            _ => {}
        }
        if matches!(lang, "swift" | "kt" | "java" | "cs" | "dart") {
            for m in TYPE_DECL.captures_iter(&text) {
                types.entry(format!("{}:{}", symbol_group(lang), &m[1])).or_insert(path.as_str());
            }
        }
    }

    // Swift, Kotlin, Java, C# and Dart see the types of the other files of the module.
    for (path, lang, text) in &symbol_files {
        let group = symbol_group(lang);
        let mut seen: HashSet<&str> = HashSet::new();
        let mut names: Vec<&str> = Vec::new();
        for m in CAPITAL_WORD.find_iter(text) {
            if seen.insert(m.as_str()) {
                names.push(m.as_str());
            }
            if names.len() > 400 {
                break;
            }
        }
        let cx = Cx { path, dir: dir_of(path), text, lines: Lines::new(text) };
        for name in names {
            let to = types.get(format!("{group}:{name}").as_str()).map(|p| (*p).to_owned());
            b.add(&cx, to, Kind::Symbol, None, None);
        }
    }

    let mut used: Vec<&str> = Vec::new();
    let mut seen_used: HashSet<&str> = HashSet::new();
    for e in &b.edges {
        for p in [e.from.as_str(), e.to.as_str()] {
            if seen_used.insert(p) {
                used.push(p);
            }
        }
    }
    let mut nodes: Vec<Node> = scan
        .iter()
        .map(|(p, s)| Node { path: p.clone(), lang: langs[p.as_str()].to_owned(), size: *s })
        .collect();
    let listed: HashSet<&str> = scan.iter().map(|(p, _)| p.as_str()).collect();
    for path in used {
        if !listed.contains(path) {
            nodes.push(Node { path: path.to_owned(), lang: "asset".to_owned(), size: b.all.get(path).copied().unwrap_or(0) });
        }
    }
    let cut = b.cut;
    Graph { nodes, edges: b.edges, scanned: scan.len(), truncated: truncated || cut }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::Kit;

    fn graph_of(files: &[(&str, &str)]) -> Graph {
        let list: Vec<(String, u64)> = {
            let mut l: Vec<(String, u64)> = files.iter().map(|(p, t)| ((*p).to_owned(), t.len() as u64)).collect();
            l.sort();
            l
        };
        let texts: HashMap<String, String> = files.iter().map(|(p, t)| ((*p).to_owned(), (*t).to_owned())).collect();
        build(&list, |p| texts.get(p).cloned(), 4000, 8000)
    }

    fn edges(g: &Graph) -> Vec<String> {
        g.edges
            .iter()
            .map(|e| {
                format!(
                    "{} -> {} {}{}{}",
                    e.from,
                    e.to,
                    e.kind.as_str(),
                    e.line.map_or(String::new(), |l| format!(" @{l}")),
                    e.via.as_ref().map_or(String::new(), |v| format!(" via {v}"))
                )
            })
            .collect()
    }

    #[test]
    fn javascript_and_typescript_imports() {
        let g = graph_of(&[
            ("src/app.ts", "import { a } from './util';\nimport b from '../lib/b.js';\nimport x from 'react';\nconst c = require('./c');\nexport * from './idx';\n"),
            ("src/util.ts", "export const a = 1;"),
            ("lib/b.ts", "export default 1;"),
            ("src/c.js", ""),
            ("src/idx/index.tsx", ""),
        ]);
        assert_eq!(
            edges(&g),
            [
                "src/app.ts -> src/util.ts import @1",
                "src/app.ts -> lib/b.ts import @2",
                "src/app.ts -> src/c.js import @4",
                "src/app.ts -> src/idx/index.tsx import @5",
            ]
        );
        assert_eq!(g.scanned, 5);
        assert!(!g.truncated);
    }

    #[test]
    fn python_rust_go_and_c() {
        let g = graph_of(&[
            ("pkg/main.py", "from .helpers import go\nimport pkg.util\nfrom pkg import models\n"),
            ("pkg/helpers.py", ""),
            ("pkg/util.py", ""),
            ("pkg/models.py", ""),
            ("pkg/__init__.py", ""),
            ("src/main.rs", "mod config;\nuse crate::config::Settings;\n"),
            ("src/config.rs", ""),
            ("cmd/app/main.go", "package main\nimport (\n  \"example.com/x/lib/store\"\n)\n"),
            ("lib/store/s.go", "package store"),
            ("c/a.c", "#include \"a.h\"\n#include \"only.h\"\n#include <stdio.h>\n"),
            ("c/a.h", ""),
            ("inc/only.h", ""),
        ]);
        let e = edges(&g);
        for want in [
            "pkg/main.py -> pkg/helpers.py import @1",
            "pkg/main.py -> pkg/util.py import @2",
            "pkg/main.py -> pkg/models.py import @3",
            "src/main.rs -> src/config.rs import @1",
            "cmd/app/main.go -> lib/store/s.go import @3",
            "c/a.c -> c/a.h include @1",
            "c/a.c -> inc/only.h include @2",
        ] {
            assert!(e.contains(&want.to_owned()), "{want} in {e:#?}");
        }
    }

    #[test]
    fn web_files_link_to_their_assets() {
        let g = graph_of(&[
            ("web/index.html", "<link href=\"style.css\"><img src=\"img/a.png\" srcset=\"img/a.png 1x, img/b.png 2x\"><a href=\"about.html\">x</a><script src=\"https://cdn/x.js\"></script>"),
            ("web/style.css", "@import 'base.css';\nbody { background: url(img/bg.png); }\n"),
            ("web/base.css", ""),
            ("web/about.html", ""),
            ("web/img/a.png", ""),
            ("web/img/b.png", ""),
            ("web/img/bg.png", ""),
            ("README.md", "![logo](web/img/a.png) and [site](https://x.dev) and [d](docs/guide.md#top)\n"),
            ("docs/guide.md", ""),
        ]);
        let e = edges(&g);
        for want in [
            "web/index.html -> web/style.css asset via href",
            "web/index.html -> web/img/a.png asset via src",
            "web/index.html -> web/img/b.png asset via srcset",
            "web/index.html -> web/about.html link via href",
            "web/style.css -> web/base.css import @1 via import",
            "web/style.css -> web/img/bg.png asset via url",
            "README.md -> web/img/a.png link",
            "README.md -> docs/guide.md link",
        ] {
            assert!(e.contains(&want.to_owned()), "{want} in {e:#?}");
        }
        // An image is a node too, as an asset.
        assert!(g.nodes.iter().any(|n| n.path == "web/img/a.png" && n.lang == "asset"));
    }

    #[test]
    fn docker_compose_and_config_values() {
        let g = graph_of(&[
            ("Dockerfile", "FROM node\nCOPY package.json ./\nCOPY --from=build /out /app\nADD src/*.ts /app/\nRUN echo \\\n  hi\n"),
            ("package.json", "{\"main\": \"src/index.ts\", \"name\": \"x\"}"),
            ("src/a.ts", ""),
            ("src/index.ts", ""),
            ("docker-compose.yml", "services:\n  web:\n    build: .\n    env_file:\n      - .env\n    volumes:\n      - ./src:/app/src\n"),
            (".env", "A=1"),
            ("ci.yaml", "steps:\n  - run: scripts/deploy.sh\n"),
            ("scripts/deploy.sh", "#!/bin/sh\n"),
        ]);
        let e = edges(&g);
        for want in [
            "Dockerfile -> package.json include @2 via COPY",
            "Dockerfile -> src/a.ts include @4 via ADD",
            "Dockerfile -> src/index.ts include @4 via ADD",
            "package.json -> src/index.ts link @1 via value",
            "docker-compose.yml -> Dockerfile include @3 via build",
            "docker-compose.yml -> .env include @4 via env_file",
        ] {
            assert!(e.contains(&want.to_owned()), "{want} in {e:#?}");
        }
        assert!(e.iter().any(|l| l.starts_with("ci.yaml -> scripts/deploy.sh link") && l.ends_with("via value")), "{e:#?}");
        // The code comes first: config files are the last to read.
        assert!(g.nodes.iter().position(|n| n.path == "src/a.ts") < g.nodes.iter().position(|n| n.path == "ci.yaml"));
    }

    #[test]
    fn types_link_swift_and_java_files() {
        let g = graph_of(&[
            ("App/Main.swift", "struct AppRoot { let m = UserModel() }\n"),
            ("App/UserModel.swift", "class UserModel {}\n"),
            ("j/A.java", "import com.x.B;\nclass A { B b; }\n"),
            ("j/com/x/B.java", "class B {}\n"),
        ]);
        let e = edges(&g);
        assert!(e.contains(&"App/Main.swift -> App/UserModel.swift symbol".to_owned()), "{e:#?}");
        assert!(e.contains(&"j/A.java -> j/com/x/B.java import @1".to_owned()), "{e:#?}");
    }

    #[test]
    fn limits_cut_the_graph() {
        let files: Vec<(String, u64)> = (0..10).map(|i| (format!("f{i}.ts"), 1)).collect();
        let g = build(&files, |_| Some("import './f9';".to_owned()), 3, 8000);
        assert_eq!(g.scanned, 3);
        assert!(g.truncated);
        let g = build(&files, |p| Some(if p == "f0.ts" { "import './f1'; import './f2'; import './f3';".to_owned() } else { String::new() }), 100, 2);
        assert_eq!(g.edges.len(), 2);
        assert!(g.truncated);
    }

    #[test]
    fn every_pattern_compiles() {
        for re in [&*COMPOSE, &*DOCKERFILE, &*LOCK, &*ASSET, &*JS_SPEC, &*PY_FROM, &*PY_IMPORT, &*TYPE_DECL, &*CAPITAL_WORD, &*CSS_IMPORT, &*CSS_URL, &*HTML_SRC, &*HTML_SRCSET, &*MD_LINK, &*GO_IMPORT, &*RS_MOD, &*RS_USE, &*JVM_IMPORT, &*DART_IMPORT, &*DART_PACKAGE, &*C_INCLUDE, &*RB_RELATIVE, &*RB_REQUIRE, &*PHP_INCLUDE, &*SH_SOURCE, &*URL_SCHEME, &*SCHEME, &*WEB_SKIP_CSS, &*WEB_SKIP_URL, &*WEB_SKIP_HTML, &*WEB_SKIP_SRCSET, &*WEB_SKIP_MD, &*QUOTED, &*YAML_VALUE, &*PATH_EXT, &*DOCKER_FLAG, &*DOCKER_WORD, &*DOCKER_OP, &*COMPOSE_KEY, &*YAML_QUOTE] {
            let _ = re.is_match("");
        }
    }

    #[test]
    fn helpers() {
        assert_eq!(join_path("a/b", "../c/./d").as_deref(), Some("a/c/d"));
        assert_eq!(join_path("", "../x"), None);
        assert_eq!(join_path("a", "/b//c").as_deref(), Some("a/b/c"));
        assert_eq!(lang_of("Dockerfile"), Some("docker"));
        assert_eq!(lang_of("docker-compose.override.yml"), Some("compose"));
        assert_eq!(lang_of("package-lock.json"), None);
        assert_eq!(lang_of("Cargo.lock"), None);
        assert_eq!(lang_of("a/b.TS"), Some("ts"));
        assert_eq!(lang_of("README"), None);
        assert!(looks_like_path("src/a.ts") && looks_like_path("a.json"));
        assert!(!looks_like_path("https://x.dev/a") && !looks_like_path("/abs/path") && !looks_like_path("a b.c") && !looks_like_path("*.ts"));
        assert_eq!(unquote("\"a b\" # c"), "a b");
        assert_eq!(unquote("plain # note"), "plain");
        let lines = Lines::new("a\n\n  b\n");
        assert_eq!(lines.of("a\n\n  b\n", 0), 1);
        assert_eq!(lines.of("a\n\n  b\n", 2), 3, "white space is skipped to the first word");
    }

    #[tokio::test]
    async fn the_call_builds_caches_and_forgets() {
        let kit = Kit::writable().await;
        kit.put("a.ts", "import './b';\n");
        kit.put("b.ts", "export {};\n");
        kit.put(".env", "A=1\n");
        let id = kit.id();
        let r = kit.call("fs.graph", json!({ "repoId": id })).await.unwrap();
        assert_eq!(r["cached"], false);
        assert_eq!(r["scanned"], 2);
        assert_eq!(r["truncated"], false);
        assert_eq!(r["nodes"].as_array().unwrap().len(), 2);
        assert_eq!(r["edges"], json!([{ "from": "a.ts", "to": "b.ts", "kind": "import", "line": 1 }]));
        assert_eq!(r["nodes"][0], json!({ "path": "a.ts", "lang": "ts", "size": 14 }));
        let again = kit.call("fs.graph", json!({ "repoId": id })).await.unwrap();
        assert_eq!(again["cached"], true);
        assert_eq!(again["edges"], r["edges"]);
        let fresh = kit.call("fs.graph", json!({ "repoId": id, "refresh": true })).await.unwrap();
        assert_eq!(fresh["cached"], false);
        // A save does not change the links of the files. A new file does: the graph is made again.
        kit.call("fs.write", json!({ "repoId": id, "path": "b.ts", "content": "export const b = 1;\n" })).await.unwrap();
        assert_eq!(kit.call("fs.graph", json!({ "repoId": id })).await.unwrap()["cached"], true);
        kit.call("fs.write", json!({ "repoId": id, "path": "c.ts", "content": "import './a';\n", "create": true })).await.unwrap();
        let after = kit.call("fs.graph", json!({ "repoId": id })).await.unwrap();
        assert_eq!(after["cached"], false);
        assert_eq!(after["edges"].as_array().unwrap().len(), 2);
        let e = kit.call("fs.graph", json!({ "repoId": "r_nonenone" })).await.unwrap_err();
        assert_eq!(e.code, "E_NOT_FOUND");
        let e = kit.call("fs.graph", json!({ "repoId": id, "other": 1 })).await.unwrap_err();
        assert_eq!(e.code, "E_INVALID");
    }
}
