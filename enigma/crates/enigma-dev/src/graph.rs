//! The file graph: which file of a project uses which other file (`services/engine/src/files/graph.ts`
//! of Rumi). It reads the import lines of each language and resolves them to files of the project.
//! For Swift, Kotlin, Java, C# and Dart, a file also links to the files that declare the types it names.
//! Nothing runs, and no package loads.
//!
//! Config and build files link to the files that they name: Dockerfile COPY and ADD, compose build,
//! volumes and env_file, and path strings in YAML, JSON and TOML. HTML and CSS link to their assets.
//! Such an edge needs a target that exists in the project, and `via` says which rule made it.
//!
//! Each edge is heuristic: this graph is the fast first view.

mod text;

use crate::util::{read_text, walk};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;
use text::{
    Lines, docker_instructions, docker_sources, js_specs, looks_like_path, py_specs, re, type_decl, unquote, value_strings,
    yaml_children, yaml_lines,
};

/// What the graph reads from a project: the list of its files and their text.
pub trait GraphSource {
    /// The files of the project, with paths that use "/". Secret files are not in the list.
    fn files(&self) -> &[GraphFile];
    /// The text of a file, or None for a binary or large file.
    fn read(&self, path: &str) -> Option<String>;
}

#[derive(Debug, Clone)]
pub struct GraphFile {
    pub path: String,
    pub size: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EdgeKind {
    Import,
    Include,
    Symbol,
    Asset,
    Link,
}

impl EdgeKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EdgeKind::Import => "import",
            EdgeKind::Include => "include",
            EdgeKind::Symbol => "symbol",
            EdgeKind::Asset => "asset",
            EdgeKind::Link => "link",
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct FileNode {
    pub path: String,
    /// The language family, for example "ts", "py" or "swift". "asset" for images, fonts and styles.
    pub lang: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileEdge {
    pub from: String,
    pub to: String,
    pub kind: EdgeKind,
    /// The line of the import in the "from" file, from 1, when the graph knows it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    /// The rule that made a config or web edge: "COPY", "ADD", "build", "volume", "env_file", "value",
    /// "src", "href", "srcset", "url" or "import". Edges of the import lines of a language have none.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FileGraph {
    pub nodes: Vec<FileNode>,
    pub edges: Vec<FileEdge>,
    /// The number of files that the graph read.
    pub scanned: usize,
    /// True when a limit stopped the scan or the edges.
    pub truncated: bool,
}

/// The most files of a graph of a project, and the most edges.
pub const MAX_GRAPH_FILES: usize = 8000;
pub const MAX_GRAPH_EDGES: usize = 8000;
/// The most files that the walk lists for the graph.
const WALK_FILES: usize = 30_000;
/// The largest text that the graph reads.
const MAX_TEXT: usize = 256 * 1024;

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

/// Config languages: the scan reads the code first, so a limit never drops a source file for them.
fn config_rank(lang: &str) -> u8 {
    match lang {
        "docker" | "compose" => 1,
        "yaml" | "toml" => 2,
        "json" => 3,
        _ => 0,
    }
}

fn base_of(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}

fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// The extension of a path, in lowercase, with the dot.
fn ext_of(path: &str) -> String {
    let name = base_of(path);
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot..].to_lowercase(),
        _ => String::new(),
    }
}

/// The language family of a path, or None when the graph ignores the file.
fn lang_of(path: &str) -> Option<&'static str> {
    let name = base_of(path).to_lowercase();
    if re!(r"^(dockerfile|containerfile)(\..+)?$").is_match(&name) {
        return Some("docker");
    }
    if re!(r"(-lock\.(json|ya?ml)|\.lock|\.lock\.json)$").is_match(&name) {
        return None;
    }
    if re!(r"^(docker-)?compose([.-][A-Za-z0-9_.-]*)?\.ya?ml$").is_match(&name) {
        return Some("compose");
    }
    lang_of_ext(&ext_of(path))
}

/// Join a base folder and a relative path, with "." and ".." resolved. None when it leaves the project.
pub fn join_path(base: &str, rel: &str) -> Option<String> {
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

/// The script languages that a JS-style import can point at, in the order of a resolver.
const JS_EXT: &[&str] = &[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".json", ".css", ".scss"];

fn is_asset(spec: &str) -> bool {
    re!(r"(?i)\.(png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|mp4|webm|mp3|wav|css|js|json|pdf)$").is_match(spec)
}

fn is_symbol_lang(lang: &str) -> bool {
    matches!(lang, "swift" | "kt" | "java" | "cs" | "dart")
}

/// The part of a path before a "?" or a "#".
fn before_query(spec: &str) -> &str {
    spec.split(['?', '#']).next().unwrap_or("")
}

fn is_remote(spec: &str, extra: &[&str]) -> bool {
    let lower = spec.to_lowercase();
    ["http:", "https:", "data:"].iter().chain(extra.iter()).any(|p| lower.starts_with(p))
}

struct Builder<'a> {
    all: HashMap<&'a str, u64>,
    paths: Vec<&'a str>,
    edges: Vec<FileEdge>,
    seen: HashSet<(String, String)>,
    max_edges: usize,
    cut: bool,
}

impl<'a> Builder<'a> {
    fn has(&self, path: &str) -> bool {
        self.all.contains_key(path)
    }

    fn add(&mut self, from: &str, to: Option<String>, kind: EdgeKind, line: Option<u32>, via: Option<&str>) {
        let Some(to) = to else { return };
        if to.is_empty() || to == from || !self.has(&to) {
            return;
        }
        let key = (from.to_owned(), to.clone());
        if self.seen.contains(&key) {
            return;
        }
        if self.edges.len() >= self.max_edges {
            self.cut = true;
            return;
        }
        self.seen.insert(key);
        self.edges.push(FileEdge { from: from.to_owned(), to, kind, line, via: via.map(str::to_owned) });
    }

    /// The first candidate that is a file of the project.
    fn first(&self, candidates: &[Option<String>]) -> Option<String> {
        candidates.iter().flatten().find(|c| self.has(c)).cloned()
    }

    /// A file that a config value names: next to the file first, then from the project root.
    fn local(&self, dir: &str, spec: &str) -> Option<String> {
        self.first(&[join_path(dir, spec), join_path("", spec)])
    }

    fn js_candidates(base: Option<String>) -> Vec<Option<String>> {
        let Some(base) = base else { return Vec::new() };
        // A TypeScript file can import "./x.js" for the source "./x.ts".
        let no_js = re!(r"\.[mc]?jsx?$").replace(&base, "").into_owned();
        let mut out = vec![Some(base.clone())];
        out.extend(JS_EXT.iter().map(|e| Some(format!("{base}{e}"))));
        out.extend(JS_EXT.iter().map(|e| Some(format!("{no_js}{e}"))));
        out.extend(JS_EXT.iter().map(|e| Some(format!("{base}/index{e}"))));
        out
    }

    fn resolve_js(&self, file: &str, spec: &str) -> Option<String> {
        if spec.starts_with('.') {
            return self.first(&Self::js_candidates(join_path(dir_of(file), spec)));
        }
        if let Some(rest) = spec.strip_prefix("@/").or_else(|| spec.strip_prefix("~/")) {
            return self.first(&Self::js_candidates(join_path("src", rest)));
        }
        if let Some(rest) = spec.strip_prefix('/') {
            return self.first(&Self::js_candidates(join_path("", rest)));
        }
        let mut candidates = Self::js_candidates(join_path("src", spec));
        candidates.extend(Self::js_candidates(join_path("", spec)));
        self.first(&candidates)
    }

    /// The files that a Dockerfile source names: a file, or the files that a simple glob matches.
    fn docker_targets(&self, dir: &str, spec: &str) -> Vec<String> {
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
            // A glob with an unbalanced class does not compile: it names no file.
            let Ok(re) = regex::Regex::new(&pattern) else { continue };
            let hits: Vec<String> = self.paths.iter().filter(|p| re.is_match(p)).take(20).map(|p| (*p).to_owned()).collect();
            if !hits.is_empty() {
                return hits;
            }
        }
        Vec::new()
    }

    /// Edges of a compose file: build, volumes with a host path, and env_file.
    fn compose_edges(&mut self, path: &str, dir: &str, text: &str, lines: &Lines<'_>) {
        let ylines = yaml_lines(text);
        let key_re = re!(r"^(build|env_file|volumes):\s*(.*)$");
        for (i, line) in ylines.iter().enumerate() {
            let Some(c) = key_re.captures(&line.text) else { continue };
            let (Some(key), Some(rest)) = (c.get(1), c.get(2)) else { continue };
            let inline = unquote(rest.as_str());
            let kids = yaml_children(&ylines, i);
            let kid_value = |name: &str| -> Option<String> {
                let want = format!("{name}:");
                for k in kids {
                    let t = k.text.strip_prefix("- ").map_or(k.text.as_str(), str::trim_start);
                    if let Some(v) = t.strip_prefix(want.as_str()) {
                        let v = v.trim_start();
                        if !v.is_empty() {
                            return Some(unquote(v));
                        }
                    }
                }
                None
            };
            match key.as_str() {
                "build" => {
                    let context = if inline.is_empty() { kid_value("context") } else { Some(inline) };
                    let Some(context) = context.filter(|c| !c.is_empty()) else { continue };
                    if re!(r"(?i)^[a-z][a-z0-9+.-]*://").is_match(&context) || context.starts_with("git@") {
                        continue;
                    }
                    let dockerfile = kid_value("dockerfile").unwrap_or_else(|| "Dockerfile".to_owned());
                    for base in [join_path(dir, &context), join_path("", &context)] {
                        let to = self.first(&[join_path(base.as_deref().unwrap_or(""), &dockerfile)]);
                        if to.is_some() {
                            self.add(path, to, EdgeKind::Include, Some(lines.line_of(line.at)), Some("build"));
                            break;
                        }
                    }
                }
                "env_file" => {
                    let items: Vec<String> = if !inline.is_empty() {
                        if inline.starts_with('[') {
                            let chars: Vec<char> = inline.chars().collect();
                            let end = chars.iter().rposition(|c| *c == ']').unwrap_or(chars.len().saturating_sub(1));
                            let inner: String = chars.get(1..end.max(1)).unwrap_or(&[]).iter().collect();
                            inner.split(',').map(unquote).collect()
                        } else {
                            vec![inline]
                        }
                    } else {
                        let mut out = Vec::new();
                        for k in kids {
                            let t = k.text.strip_prefix("- ").map_or(k.text.as_str(), str::trim_start);
                            if let Some(p) = t.strip_prefix("path:") {
                                let p = p.trim_start();
                                if !p.is_empty() {
                                    out.push(unquote(p));
                                    continue;
                                }
                            }
                            if k.text.starts_with("- ") && !re!(r"^[A-Za-z0-9_]+:\s").is_match(t) {
                                out.push(unquote(t));
                            }
                        }
                        out
                    };
                    for item in items {
                        if !item.is_empty() {
                            let to = self.local(dir, &item);
                            self.add(path, to, EdgeKind::Include, Some(lines.line_of(line.at)), Some("env_file"));
                        }
                    }
                }
                _ => {
                    for k in kids {
                        let source = re!(r"^(?:-\s+)?source:\s*(.+)$").captures(&k.text).and_then(|c| c.get(1));
                        let short = re!(r"^-\s+(.+)$").captures(&k.text).and_then(|c| c.get(1));
                        let spec = unquote(source.or(short).map_or("", |m| m.as_str()));
                        let host = spec.split(':').next().unwrap_or("");
                        if host.starts_with("./") || host.starts_with("../") {
                            let to = self.local(dir, host);
                            self.add(path, to, EdgeKind::Include, Some(lines.line_of(k.at)), Some("volume"));
                        }
                    }
                }
            }
        }
    }

    /// Edges from string values in YAML, JSON and TOML that name a file of the project.
    fn value_edges(&mut self, path: &str, dir: &str, yaml: bool, text: &str, lines: &Lines<'_>) {
        for (n, (v, at)) in value_strings(yaml, text).into_iter().enumerate() {
            if n + 1 > 5000 {
                break;
            }
            if !looks_like_path(&v) {
                continue;
            }
            let to = self.local(dir, &v);
            self.add(path, to, EdgeKind::Link, Some(lines.line_of(at)), Some("value"));
        }
    }
}

/// The graph of a source, with the limits of `max_files` scanned files and `MAX_GRAPH_EDGES` edges.
pub fn build_file_graph(source: &dyn GraphSource, max_files: usize) -> FileGraph {
    build_file_graph_with(source, max_files, MAX_GRAPH_EDGES)
}

pub fn build_file_graph_with(source: &dyn GraphSource, max_files: usize, max_edges: usize) -> FileGraph {
    let files = source.files();
    let mut b = Builder {
        all: files.iter().map(|f| (f.path.as_str(), f.size)).collect(),
        paths: files.iter().map(|f| f.path.as_str()).collect(),
        edges: Vec::new(),
        seen: HashSet::new(),
        max_edges,
        cut: false,
    };
    let mut langs: HashMap<&str, &'static str> = HashMap::new();
    for f in files {
        if let Some(lang) = lang_of(&f.path) {
            langs.insert(f.path.as_str(), lang);
        }
    }
    // The files with a language: code first, then Docker, YAML and TOML, then JSON (a stable sort).
    let mut code: Vec<&GraphFile> = files.iter().filter(|f| langs.contains_key(f.path.as_str())).collect();
    code.sort_by_key(|f| config_rank(langs.get(f.path.as_str()).copied().unwrap_or("")));
    let truncated = code.len() > max_files;
    let scan: Vec<&GraphFile> = code.iter().take(max_files).copied().collect();
    let mut by_base: HashMap<String, Vec<&str>> = HashMap::new();
    for f in files {
        by_base.entry(base_of(&f.path).to_lowercase()).or_default().push(f.path.as_str());
    }
    // The Go files and the Java and Kotlin files, in the order of `code`.
    let go_files: Vec<&str> = code
        .iter()
        .filter(|c| ext_of(&c.path) == ".go" && !c.path.ends_with("_test.go"))
        .map(|c| c.path.as_str())
        .collect();
    let mut jvm_by_name: HashMap<&str, Vec<(usize, &str)>> = HashMap::new();
    for (i, c) in code.iter().enumerate() {
        if c.path.ends_with(".java") || c.path.ends_with(".kt") {
            jvm_by_name.entry(base_of(&c.path)).or_default().push((i, c.path.as_str()));
        }
    }

    let mut types: HashMap<String, String> = HashMap::new();
    let mut symbol_files: Vec<(String, &'static str, String)> = Vec::new();

    for f in &scan {
        let Some(lang) = langs.get(f.path.as_str()).copied() else { continue };
        let Some(text) = source.read(&f.path) else { continue };
        if text.len() > MAX_TEXT {
            continue;
        }
        let path = f.path.as_str();
        let dir = dir_of(path);
        let lines = Lines::new(&text);
        match lang {
            "js" | "ts" | "vue" | "svelte" | "astro" => {
                for (spec, at) in js_specs(&text) {
                    let to = b.resolve_js(path, &spec);
                    b.add(path, to, EdgeKind::Import, Some(lines.line_of(at)), None);
                }
            }
            "css" => {
                for c in re!(r#"@(?:import|use|forward)\s+(?:url\()?['"]?([^'")\s;]+)"#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let spec = m.as_str();
                    if spec.starts_with("http:") || spec.starts_with("https:") || spec.starts_with("data:") {
                        continue;
                    }
                    let base = join_path(dir, spec);
                    let candidates = match &base {
                        Some(base_path) => {
                            let name = base_of(base_path);
                            let d = dir_of(base_path);
                            let partial = format!("{d}{}_{name}", if d.is_empty() { "" } else { "/" });
                            vec![
                                Some(base_path.clone()),
                                Some(format!("{base_path}.css")),
                                Some(format!("{base_path}.scss")),
                                Some(partial.clone()),
                                Some(format!("{partial}.scss")),
                            ]
                        }
                        None => Vec::new(),
                    };
                    let to = b.first(&candidates);
                    b.add(path, to, EdgeKind::Import, Some(lines.line_of(all.start())), Some("import"));
                }
                for c in re!(r#"url\(\s*['"]?([^'")]+)['"]?\s*\)"#).captures_iter(&text) {
                    let Some(m) = c.get(1) else { continue };
                    let spec = m.as_str();
                    let lower = spec.to_lowercase();
                    if lower.starts_with("http:") || lower.starts_with("https:") || lower.starts_with("data:") || spec.starts_with('#') || spec.starts_with("//") {
                        continue;
                    }
                    let bare = before_query(spec);
                    let to = match bare.strip_prefix('/') {
                        Some(rest) => join_path("", rest),
                        None => join_path(dir, bare),
                    };
                    b.add(path, to, EdgeKind::Asset, None, Some("url"));
                }
            }
            "html" => {
                for c in re!(r#"\b(src|href)\s*=\s*["']([^"'#?]+)"#).captures_iter(&text) {
                    let (Some(attr), Some(m)) = (c.get(1), c.get(2)) else { continue };
                    let spec = m.as_str().trim();
                    if is_remote(spec, &["mailto:", "tel:", "javascript:", "//"]) {
                        continue;
                    }
                    let to = match spec.strip_prefix('/') {
                        Some(rest) => join_path("", rest),
                        None => join_path(dir, spec),
                    };
                    let kind = if is_asset(spec) { EdgeKind::Asset } else { EdgeKind::Link };
                    b.add(path, to, kind, None, Some(attr.as_str()));
                }
                // "srcset" lists images with a width or density: "a.png 1x, b.png 2x".
                for c in re!(r#"\bsrcset\s*=\s*["']([^"']+)["']"#).captures_iter(&text) {
                    let Some(list) = c.get(1) else { continue };
                    for part in list.as_str().split(',') {
                        let spec = before_query(part.split_whitespace().next().unwrap_or(""));
                        if spec.is_empty() || is_remote(spec, &["//"]) {
                            continue;
                        }
                        let to = match spec.strip_prefix('/') {
                            Some(rest) => join_path("", rest),
                            None => join_path(dir, spec),
                        };
                        b.add(path, to, EdgeKind::Asset, None, Some("srcset"));
                    }
                }
            }
            "docker" => {
                for ins in docker_instructions(&text) {
                    if ins.op != "COPY" && ins.op != "ADD" {
                        continue;
                    }
                    for spec in docker_sources(&ins.args) {
                        for to in b.docker_targets(dir, &spec) {
                            b.add(path, Some(to), EdgeKind::Include, Some(lines.line_of(ins.at)), Some(&ins.op));
                        }
                    }
                }
            }
            "compose" => {
                b.compose_edges(path, dir, &text, &lines);
                b.value_edges(path, dir, true, &text, &lines);
            }
            "yaml" | "json" | "toml" => b.value_edges(path, dir, lang == "yaml", &text, &lines),
            "md" => {
                for c in re!(r"!?\[[^\]]*\]\(\s*<?([^)\s>#]+)").captures_iter(&text) {
                    let Some(m) = c.get(1) else { continue };
                    let spec = m.as_str();
                    let lower = spec.to_lowercase();
                    if lower.starts_with("http:") || lower.starts_with("https:") || lower.starts_with("mailto:") || lower.starts_with("data:") {
                        continue;
                    }
                    let to = match spec.strip_prefix('/') {
                        Some(rest) => join_path("", rest),
                        None => join_path(dir, spec),
                    };
                    b.add(path, to, EdgeKind::Link, None, None);
                }
            }
            "py" => {
                for s in py_specs(&text) {
                    let mut base: Option<String> = Some(if s.dots > 0 { dir.to_owned() } else { String::new() });
                    for _ in 1..s.dots {
                        base = match base {
                            Some(cur) if !cur.is_empty() => Some(dir_of(&cur).to_owned()),
                            _ => None,
                        };
                        if base.is_none() {
                            break;
                        }
                    }
                    let Some(base) = base else { continue };
                    let module = s.module.split('.').filter(|p| !p.is_empty()).collect::<Vec<_>>().join("/");
                    let roots: Vec<String> = if s.dots > 0 { vec![base] } else { vec![String::new(), "src".to_owned()] };
                    let line = Some(lines.line_of(s.at));
                    for root in roots {
                        let Some(at) = join_path(&root, &module) else { continue };
                        let sep = if at.is_empty() { "" } else { "/" };
                        let hit = b.first(&[
                            if module.is_empty() { None } else { Some(format!("{at}.py")) },
                            Some(format!("{at}{sep}__init__.py")),
                        ]);
                        b.add(path, hit, EdgeKind::Import, line, None);
                        // "from pkg import mod" can name a module too.
                        for name in &s.names {
                            let to = b.first(&[Some(format!("{at}{sep}{name}.py"))]);
                            b.add(path, to, EdgeKind::Import, line, None);
                        }
                    }
                }
            }
            "go" => {
                for c in re!(r#"(?m)^\s*(?:import\s+)?(?:[A-Za-z0-9_.]+\s+)?"([A-Za-z0-9_./-]+)""#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let parts: Vec<&str> = m.as_str().split('/').collect();
                    if parts.len() < 2 {
                        continue;
                    }
                    // A Go import names a folder. Link to the files of the folder that ends with the same path.
                    let tail = parts[parts.len() - 2..].join("/");
                    let suffix = format!("/{tail}");
                    let hits: Vec<&str> = go_files
                        .iter()
                        .copied()
                        .filter(|p| dir_of(p) == tail || dir_of(p).ends_with(&suffix))
                        .take(4)
                        .collect();
                    for h in hits {
                        b.add(path, Some(h.to_owned()), EdgeKind::Import, Some(lines.line_of(all.start())), None);
                    }
                }
            }
            "rs" => {
                let name = base_of(path);
                let own = if matches!(name, "main.rs" | "lib.rs" | "mod.rs") {
                    Some(dir.to_owned())
                } else {
                    join_path(dir, name.strip_suffix(".rs").unwrap_or(name))
                };
                for c in re!(r"(?m)^\s*(?:pub\s+)?mod\s+([A-Za-z0-9_]+)\s*;").captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let Some(base) = join_path(own.as_deref().unwrap_or(dir), m.as_str()) else { continue };
                    let to = b.first(&[Some(format!("{base}.rs")), Some(format!("{base}/mod.rs"))]);
                    b.add(path, to, EdgeKind::Import, Some(lines.line_of(all.start())), None);
                }
                for c in re!(r"\buse\s+crate::([A-Za-z0-9_:]+)").captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let parts: Vec<&str> = m.as_str().split("::").collect();
                    for n in (1..=parts.len()).rev() {
                        let Some(base) = join_path("src", &parts[..n].join("/")) else { continue };
                        let hit = b.first(&[Some(format!("{base}.rs")), Some(format!("{base}/mod.rs"))]);
                        if hit.is_some() {
                            b.add(path, hit, EdgeKind::Import, Some(lines.line_of(all.start())), None);
                            break;
                        }
                    }
                }
            }
            "java" | "kt" => {
                for c in re!(r"(?m)^\s*import\s+(?:static\s+)?([A-Za-z0-9_.]+?)(?:\.\*)?\s*;?\s*$").captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let p = m.as_str().split('.').collect::<Vec<_>>().join("/");
                    let (java, kt) = (format!("{p}.java"), format!("{p}.kt"));
                    // The first file of `code` whose path ends with the class path.
                    let mut best: Option<(usize, &str)> = None;
                    for name in [base_of(&java), base_of(&kt)] {
                        for (i, cand) in jvm_by_name.get(name).map(Vec::as_slice).unwrap_or(&[]) {
                            let ends = cand.ends_with(&java) || cand.ends_with(&kt);
                            if ends && best.is_none_or(|(bi, _)| *i < bi) {
                                best = Some((*i, cand));
                            }
                        }
                    }
                    if let Some((_, hit)) = best {
                        b.add(path, Some(hit.to_owned()), EdgeKind::Import, Some(lines.line_of(all.start())), None);
                    }
                }
                symbol_files.push((path.to_owned(), lang, text.clone()));
            }
            "swift" | "cs" => symbol_files.push((path.to_owned(), lang, text.clone())),
            "dart" => {
                for c in re!(r#"(?m)^\s*(?:import|export|part)\s+['"]([^'"]+)['"]"#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let spec = m.as_str();
                    if spec.starts_with("dart:") {
                        continue;
                    }
                    let to = match re!(r"^package:[^/]+/(.+)$").captures(spec).and_then(|c| c.get(1)) {
                        Some(rest) => join_path("lib", rest.as_str()),
                        None => join_path(dir, spec),
                    };
                    b.add(path, to, EdgeKind::Import, Some(lines.line_of(all.start())), None);
                }
                symbol_files.push((path.to_owned(), lang, text.clone()));
            }
            "c" => {
                for c in re!(r##"(?m)^\s*#\s*(?:include|import)\s+"([^"]+)""##).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let spec = m.as_str();
                    let near = join_path(dir, spec).filter(|n| b.has(n));
                    let named = by_base.get(&base_of(spec).to_lowercase()).map(Vec::as_slice).unwrap_or(&[]);
                    let to = near.or_else(|| if named.len() == 1 { named.first().map(|s| (*s).to_owned()) } else { None });
                    b.add(path, to, EdgeKind::Include, Some(lines.line_of(all.start())), None);
                }
            }
            "rb" => {
                for c in re!(r#"\brequire_relative\s*\(?\s*['"]([^'"]+)['"]"#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let Some(base) = join_path(dir, m.as_str()) else { continue };
                    let to = b.first(&[Some(base.clone()), Some(format!("{base}.rb"))]);
                    b.add(path, to, EdgeKind::Import, Some(lines.line_of(all.start())), None);
                }
                for c in re!(r#"\brequire\s*\(?\s*['"]([^'"]+)['"]"#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    let to = b.first(&[Some(format!("lib/{}.rb", m.as_str()))]);
                    b.add(path, to, EdgeKind::Import, Some(lines.line_of(all.start())), None);
                }
            }
            "php" => {
                for c in re!(r#"\b(?:require|include)(?:_once)?\s*\(?\s*(?:__DIR__\s*\.\s*)?['"]/?([^'"]+\.php)['"]"#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    b.add(path, join_path(dir, m.as_str()), EdgeKind::Include, Some(lines.line_of(all.start())), None);
                }
            }
            "sh" => {
                for c in re!(r#"(?m)^\s*(?:source|\.)\s+["']?([A-Za-z0-9_./-]+)"#).captures_iter(&text) {
                    let (Some(all), Some(m)) = (c.get(0), c.get(1)) else { continue };
                    b.add(path, join_path(dir, m.as_str()), EdgeKind::Include, Some(lines.line_of(all.start())), None);
                }
            }
            _ => {}
        }
        if is_symbol_lang(lang) {
            for c in type_decl().captures_iter(&text) {
                let Some(m) = c.get(1) else { continue };
                let group = if lang == "kt" || lang == "java" { "jvm" } else { lang };
                types.entry(format!("{group}:{}", m.as_str())).or_insert_with(|| path.to_owned());
            }
        }
    }

    // Swift, Kotlin, Java, C# and Dart see the types of the other files of the module.
    for (path, lang, text) in &symbol_files {
        if !is_symbol_lang(lang) {
            continue;
        }
        let group = if *lang == "kt" || *lang == "java" { "jvm" } else { lang };
        let mut names: Vec<&str> = Vec::new();
        let mut seen: HashSet<&str> = HashSet::new();
        for m in re!(r"\b[A-Z][A-Za-z0-9_]{2,}\b").find_iter(text) {
            if seen.insert(m.as_str()) {
                names.push(m.as_str());
            }
            if names.len() > 400 {
                break;
            }
        }
        for name in names {
            let to = types.get(&format!("{group}:{name}")).cloned();
            b.add(path, to, EdgeKind::Symbol, None, None);
        }
    }

    let mut used: Vec<&str> = Vec::new();
    let mut used_set: HashSet<&str> = HashSet::new();
    for e in &b.edges {
        for p in [e.from.as_str(), e.to.as_str()] {
            if used_set.insert(p) {
                used.push(p);
            }
        }
    }
    let mut nodes: Vec<FileNode> = Vec::new();
    let mut listed: HashSet<&str> = HashSet::new();
    for f in &scan {
        nodes.push(FileNode { path: f.path.clone(), lang: langs.get(f.path.as_str()).copied().unwrap_or("").to_owned(), size: f.size });
        listed.insert(f.path.as_str());
    }
    for p in used {
        if !listed.contains(p) {
            nodes.push(FileNode { path: p.to_owned(), lang: "asset".to_owned(), size: b.all.get(p).copied().unwrap_or(0) });
        }
    }
    let cut = b.cut;
    FileGraph { nodes, edges: b.edges, scanned: scan.len(), truncated: truncated || cut }
}

struct ProjectSource<'a> {
    root: &'a Path,
    graph_files: Vec<GraphFile>,
    sizes: HashMap<String, u64>,
    deadline: Option<Instant>,
    cancel: Option<Arc<AtomicBool>>,
}

impl GraphSource for ProjectSource<'_> {
    fn files(&self) -> &[GraphFile] {
        &self.graph_files
    }

    fn read(&self, path: &str) -> Option<String> {
        if self.deadline.is_some_and(|d| Instant::now() >= d) || self.cancel.as_ref().is_some_and(|c| c.load(Ordering::Relaxed)) {
            return None;
        }
        let size = *self.sizes.get(path)?;
        if size > MAX_TEXT as u64 {
            return None;
        }
        read_text(self.root, path, MAX_TEXT as u64)
    }
}

/// The graph of the files of a project folder (the walk of Gauge: no secret names, no tool folders).
/// At most `max_files` files are read (8,000 at most). It blocks: call it from `spawn_blocking`.
pub fn graph_of_project(root: &Path, max_files: usize) -> FileGraph {
    graph_of_project_until(root, max_files, None, None)
}

/// Like `graph_of_project`; after `deadline`, or when `cancel` turns true, no more file is read and the
/// graph ends with what it has.
pub fn graph_of_project_until(
    root: &Path,
    max_files: usize,
    deadline: Option<Instant>,
    cancel: Option<Arc<AtomicBool>>,
) -> FileGraph {
    let files = walk(root, WALK_FILES);
    let graph_files = files.iter().map(|f| GraphFile { path: f.path.clone(), size: f.size }).collect();
    let sizes = files.iter().map(|f| (f.path.clone(), f.size)).collect();
    let source = ProjectSource { root, graph_files, sizes, deadline, cancel };
    build_file_graph(&source, max_files.min(MAX_GRAPH_FILES))
}

#[cfg(test)]
mod tests;
