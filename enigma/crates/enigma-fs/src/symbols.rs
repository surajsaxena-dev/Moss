//! `fs.symbols`: the classes, functions and methods of a project by name, in
//! a moment, with no language server.
//!
//! - The first call walks the project and reads its code files on a few
//!   threads, and keeps their symbols in memory. A change on the disk (see
//!   `Fs::changed`) applies at the next call: a known file is read again, and
//!   for a path that came, went or moved only the folders on the way to it are
//!   walked. A burst of changes, or changes that the watcher lost, make the
//!   next call walk the whole project, and only the files with a new size or
//!   time are read.
//! - The symbols come from the text, one set of rules for each family of
//!   languages, as ctags does. Nothing runs. A symbol is a guess, as an edge of
//!   the graph is.
//! - The engine ranks the matches: the exact name, then the start of a name,
//!   then the starts of its words ("OS" or "OrSe" for OrderService), then a part
//!   of the name, then its letters in order. "Order.save" looks for save in
//!   Order.
//! - With a path, the call reads that one file and gives its symbols ("@" of
//!   Go to File).
//!
//! The kinds are the numbers of the Language Server Protocol, so the screens
//! show a symbol of the engine and one of a language server the same way.

use crate::search::{parallel_map, read_text_max};
use crate::{Fs, blocking, guard, path_arg, utf16_len, walk};
use enigma_core::{Ctx, EngineError, Registry, Result};
use regex::{Captures, Regex};
use serde::Deserialize;
use serde_json::{Value, json};
use ignore::WalkState;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// The most code files that the index holds.
const WALK_FILES: usize = 60_000;
/// A larger file is not read: it is data or a bundle, not code that you name.
const MAX_TEXT: u64 = 512 * 1024;
/// A longer line is not looked at (minified code), only counted for its braces.
const MAX_LINE: usize = 1000;
const FILE_SYMBOLS: usize = 5000;
const DEFAULT_MAX: u64 = 100;
const MAX_MAX: u64 = 1000;
/// A walk that takes this long keeps what it has.
const BUDGET: Duration = Duration::from_secs(30);
/// More changed paths than this make a walk of the whole project.
const MAX_DIRTY: usize = 256;

// The kinds of the Language Server Protocol.
const MODULE: u8 = 2;
const NAMESPACE: u8 = 3;
const CLASS: u8 = 5;
const METHOD: u8 = 6;
const PROPERTY: u8 = 7;
const CONSTRUCTOR: u8 = 9;
const ENUM: u8 = 10;
const INTERFACE: u8 = 11;
const FUNCTION: u8 = 12;
const VARIABLE: u8 = 13;
const CONSTANT: u8 = 14;
const STRUCT: u8 = 23;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SymbolsArgs {
    repo_id: String,
    #[serde(default)]
    query: String,
    /// One file: its symbols, in the order of its lines when the query is empty.
    #[serde(default)]
    path: Option<String>,
    /// Only these kinds (for example the classes).
    #[serde(default)]
    kinds: Option<Vec<u8>>,
    #[serde(default)]
    max: Option<u64>,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("fs.symbols", move |ctx, a: SymbolsArgs| symbols(f.clone(), ctx, a));
}

async fn symbols(fs: Arc<Fs>, ctx: Ctx, a: SymbolsArgs) -> Result<Value> {
    if utf16_len(&a.query) > 200 {
        return Err(EngineError::invalid("A query has 200 characters at most."));
    }
    let max = a.max.unwrap_or(DEFAULT_MAX);
    if !(1..=MAX_MAX).contains(&max) {
        return Err(EngineError::invalid("max is a number from 1 to 1000."));
    }
    if let Some(path) = &a.path {
        path_arg(path, true)?;
    }
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    let entry = fs.symbols.entry(&repo.id);
    blocking(move || {
        let started = Instant::now();
        let query = Query::new(&a.query);
        let kinds: Option<HashSet<u8>> = a.kinds.map(|k| k.into_iter().collect());
        let want = |s: &Sym| kinds.as_ref().is_none_or(|k| k.contains(&s.kind));
        let max = max as usize;
        if let Some(rel) = a.path {
            let real = guard::existing(&repo.root, &rel)?;
            let syms = read_text_max(&real, MAX_TEXT).map(|b| extract(&rel, &String::from_utf8_lossy(&b))).unwrap_or_default();
            let found: Vec<(&str, &Sym, i64)> = if query.is_empty() {
                syms.iter().filter(|s| want(s)).map(|s| (rel.as_str(), s, 0)).collect()
            } else {
                syms.iter().filter(|s| want(s)).filter_map(|s| query.score(s).map(|n| (rel.as_str(), s, n))).collect()
            };
            let matched = found.len();
            let found = if query.is_empty() { found.into_iter().take(max).collect() } else { best(found, max) };
            return Ok(answer(&found, matched, max, 1, syms.len(), false, started));
        }
        let mut index = entry.index.lock().unwrap_or_else(|e| e.into_inner());
        let pending = std::mem::take(&mut *entry.pending.lock().unwrap_or_else(|e| e.into_inner()));
        index.refresh(&repo.root, pending);
        let count: usize = index.files.values().map(|f| f.syms.len()).sum();
        let mut found: Vec<(&str, &Sym, i64)> = Vec::new();
        if !query.is_empty() {
            for (path, file) in &index.files {
                for s in &file.syms {
                    if want(s)
                        && let Some(n) = query.score(s)
                    {
                        found.push((path.as_str(), s, n));
                    }
                }
            }
        }
        let matched = found.len();
        let found = best(found, max);
        Ok(answer(&found, matched, max, index.files.len(), count, index.truncated, started))
    })
    .await
}

/// The `max` best matches, the best first; a tie goes to the shorter name, then to the path.
fn best<'a>(mut found: Vec<(&'a str, &'a Sym, i64)>, max: usize) -> Vec<(&'a str, &'a Sym, i64)> {
    let order = |a: &(&str, &Sym, i64), b: &(&str, &Sym, i64)| {
        b.2.cmp(&a.2).then(a.1.name.len().cmp(&b.1.name.len())).then(a.0.cmp(b.0)).then(a.1.line.cmp(&b.1.line))
    };
    if found.len() > max {
        found.select_nth_unstable_by(max - 1, order);
        found.truncate(max);
    }
    found.sort_by(order);
    found
}

fn answer(found: &[(&str, &Sym, i64)], matched: usize, max: usize, files: usize, count: usize, partial: bool, started: Instant) -> Value {
    let symbols: Vec<Value> = found
        .iter()
        .map(|(path, s, _)| {
            json!({
                "name": &*s.name,
                "kind": s.kind,
                "container": s.container.as_deref().unwrap_or(""),
                "path": path,
                "line": s.line,
                "column": s.column,
            })
        })
        .collect();
    json!({
        "symbols": symbols,
        "matched": matched,
        "more": matched > max,
        "files": files,
        "count": count,
        "partial": partial,
        "ms": started.elapsed().as_millis() as u64,
    })
}

// ---------------------------------------------------------------------------
// The index of a project

struct Sym {
    name: Box<str>,
    /// The name in ASCII lower case, with the same bytes as the name.
    lower: Box<str>,
    kind: u8,
    container: Option<Arc<str>>,
    /// 1-based.
    line: u32,
    /// 1-based, in UTF-16 units.
    column: u32,
}

struct FileSyms {
    mtime: Option<SystemTime>,
    len: u64,
    syms: Vec<Sym>,
}

/// The changes that came since the last call: they apply at the next one.
#[derive(Default)]
struct Pending {
    /// The watcher lost changes: walk the whole project again.
    stale: bool,
    /// Paths that changed, came, went or moved.
    dirty: HashSet<String>,
}

#[derive(Default)]
struct Index {
    built: bool,
    files: BTreeMap<String, FileSyms>,
    truncated: bool,
}

#[derive(Default)]
pub(crate) struct Entry {
    /// Apart from the index, so a change never waits for a walk.
    pending: Mutex<Pending>,
    index: Mutex<Index>,
}

/// The indexes of the projects.
#[derive(Default)]
pub(crate) struct Symbols {
    repos: Mutex<HashMap<String, Arc<Entry>>>,
}

impl Symbols {
    fn entry(&self, repo_id: &str) -> Arc<Entry> {
        self.repos.lock().unwrap_or_else(|e| e.into_inner()).entry(repo_id.to_owned()).or_default().clone()
    }

    /// Paths changed on the disk: the next call reads them again. No path
    /// means that the watcher lost changes.
    pub fn changed(&self, repo_id: &str, paths: &[String]) {
        let Some(entry) = self.repos.lock().unwrap_or_else(|e| e.into_inner()).get(repo_id).cloned() else { return };
        let mut p = entry.pending.lock().unwrap_or_else(|e| e.into_inner());
        if paths.is_empty() || p.dirty.len() + paths.len() > MAX_DIRTY {
            p.stale = true;
            p.dirty.clear();
        } else if !p.stale {
            p.dirty.extend(paths.iter().cloned());
        }
    }

    pub fn drop_repo(&self, repo_id: &str) {
        self.repos.lock().unwrap_or_else(|e| e.into_inner()).remove(repo_id);
    }
}

impl Index {
    fn refresh(&mut self, root: &Path, pending: Pending) {
        if !self.built || pending.stale {
            return self.rebuild(root);
        }
        for rel in pending.dirty {
            // A known file that is still a file: read it again.
            if self.files.contains_key(&rel) && std::fs::symlink_metadata(root.join(&rel)).is_ok_and(|m| m.is_file()) {
                match read_file(root, &rel) {
                    Some(file) => self.files.insert(rel, file),
                    None => self.files.remove(&rel),
                };
                continue;
            }
            // A new file, a folder, or a path that went: walk that part only.
            let found: Vec<(String, std::fs::Metadata)> =
                walk::part(root, &rel).into_iter().filter(|(p, m)| lang_of(p).is_some() && m.len() <= MAX_TEXT).collect();
            let kept: HashSet<&str> = found.iter().map(|(p, _)| p.as_str()).collect();
            let under = format!("{rel}/");
            let gone: Vec<String> = self
                .files
                .range(rel.clone()..)
                .take_while(|(p, _)| p.starts_with(rel.as_str()))
                .filter(|(p, _)| (**p == rel || p.starts_with(&under)) && !kept.contains(p.as_str()))
                .map(|(p, _)| p.clone())
                .collect();
            for p in gone {
                self.files.remove(&p);
            }
            for (p, meta) in &found {
                let same = self.files.get(p).is_some_and(|f| f.mtime.is_some() && f.mtime == meta.modified().ok() && f.len == meta.len());
                if !same {
                    match read_file(root, p) {
                        Some(file) => self.files.insert(p.clone(), file),
                        None => self.files.remove(p),
                    };
                }
            }
        }
    }

    /// Walk the project on a few threads. A file with the same size and time keeps its symbols.
    fn rebuild(&mut self, root: &Path) {
        let deadline = Instant::now() + BUDGET;
        let listing: Mutex<Vec<(String, Option<SystemTime>, u64)>> = Mutex::new(Vec::new());
        let truncated = AtomicBool::new(false);
        walk::build_parallel(root).run(|| {
            Box::new(|entry| {
                if Instant::now() >= deadline {
                    truncated.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                let Ok(entry) = entry else { return WalkState::Continue };
                if entry.depth() == 0 || !entry.file_type().is_some_and(|t| t.is_file()) {
                    return WalkState::Continue;
                }
                let Some(rel) = enigma_core::paths::rel_of(root, entry.path()) else { return WalkState::Continue };
                if lang_of(&rel).is_none() {
                    return WalkState::Continue;
                }
                let Ok(meta) = entry.metadata() else { return WalkState::Continue };
                if meta.len() > MAX_TEXT {
                    return WalkState::Continue;
                }
                let mut list = listing.lock().unwrap_or_else(|e| e.into_inner());
                if list.len() >= WALK_FILES {
                    truncated.store(true, Ordering::Relaxed);
                    return WalkState::Quit;
                }
                list.push((rel, meta.modified().ok(), meta.len()));
                WalkState::Continue
            })
        });
        let listing = listing.into_inner().unwrap_or_else(|e| e.into_inner());
        let truncated = truncated.into_inner();
        let mut old = std::mem::take(&mut self.files);
        let mut todo = Vec::new();
        for (rel, mtime, len) in listing {
            match old.remove(&rel) {
                Some(f) if mtime.is_some() && f.mtime == mtime && f.len == len => {
                    self.files.insert(rel, f);
                }
                _ => todo.push((rel, mtime, len)),
            }
        }
        let read = parallel_map(&todo, |(rel, _, _)| {
            read_text_max(&root.join(rel), MAX_TEXT).map(|b| extract(rel, &String::from_utf8_lossy(&b)))
        });
        for ((rel, mtime, len), syms) in todo.into_iter().zip(read) {
            if let Some(syms) = syms {
                self.files.insert(rel, FileSyms { mtime, len, syms });
            }
        }
        self.built = true;
        self.truncated = truncated;
    }
}

fn read_file(root: &Path, rel: &str) -> Option<FileSyms> {
    let abs = root.join(rel);
    let meta = std::fs::symlink_metadata(&abs).ok()?;
    if !meta.is_file() {
        return None;
    }
    let bytes = read_text_max(&abs, MAX_TEXT)?;
    Some(FileSyms { mtime: meta.modified().ok(), len: meta.len(), syms: extract(rel, &String::from_utf8_lossy(&bytes)) })
}

// ---------------------------------------------------------------------------
// The ranking

struct Query {
    /// The name part, in ASCII lower case.
    name: String,
    /// The part before the last ".", "#" or "::": the container must have it.
    container: Option<String>,
    /// The name part with letters and digits only, for the starts of words.
    compact: Vec<u8>,
}

impl Query {
    fn new(raw: &str) -> Self {
        let q = raw.trim().to_ascii_lowercase();
        let cut = ["::", "#", "."].iter().filter_map(|sep| q.rfind(sep).map(|at| (at, sep.len()))).max();
        let (container, name) = match cut {
            Some((at, len)) if at > 0 && at + len < q.len() => (Some(q[..at].trim().to_owned()), q[at + len..].trim().to_owned()),
            _ => (None, q),
        };
        let compact = name.bytes().filter(u8::is_ascii_alphanumeric).collect();
        Self { name, container, compact }
    }

    fn is_empty(&self) -> bool {
        self.name.is_empty()
    }

    /// The score of a symbol, the best the highest, or None for no match.
    fn score(&self, s: &Sym) -> Option<i64> {
        let mut score = name_score(&self.name, &self.compact, &s.name, &s.lower)?;
        if let Some(want) = &self.container {
            let have = s.container.as_deref()?.to_ascii_lowercase();
            let tail = have.rsplit(['.', ':']).next().unwrap_or(&have);
            score += if tail == want {
                300
            } else if have.contains(want.as_str()) {
                150
            } else if is_subsequence(want.as_bytes(), have.as_bytes()) {
                0
            } else {
                return None;
            };
        }
        score += match s.kind {
            CLASS | INTERFACE | ENUM | STRUCT => 40,
            FUNCTION => 30,
            METHOD | CONSTRUCTOR => 20,
            MODULE | NAMESPACE => 10,
            _ => 0,
        };
        Some(score)
    }
}

fn name_score(q: &str, compact: &[u8], name: &str, lower: &str) -> Option<i64> {
    let extra = lower.len().saturating_sub(q.len()).min(500) as i64;
    if lower == q {
        return Some(10_000);
    }
    if lower.starts_with(q) {
        return Some(8_000 - extra);
    }
    if compact.len() >= 2 && starts_of_words(compact, name.as_bytes()) {
        return Some(6_000 - extra);
    }
    if let Some(at) = lower.find(q) {
        let start = word_start(name.as_bytes(), at);
        return Some(4_000 - (at as i64 * 4).min(800) - extra + if start { 300 } else { 0 });
    }
    if q.len() >= 2
        && let Some(gaps) = gaps_of(q.as_bytes(), lower.as_bytes())
        && gaps <= q.len() + 2
    {
        // The letters in order and close together: a typo or a short form ("plt" for Palette).
        return Some(2_000 - gaps as i64 * 40 - extra);
    }
    None
}

/// True when the byte at `at` starts a word of the name: the first byte, a
/// capital after a small letter, or a letter after "_", "-", "." or "$".
fn word_start(name: &[u8], at: usize) -> bool {
    let Some(&c) = name.get(at) else { return false };
    if at == 0 {
        return true;
    }
    let p = name[at - 1];
    (c.is_ascii_uppercase() && !p.is_ascii_uppercase())
        || (c.is_ascii_alphanumeric() && !p.is_ascii_alphanumeric())
        || (c.is_ascii_digit() && !p.is_ascii_digit())
        || (c.is_ascii_uppercase() && name.get(at + 1).is_some_and(u8::is_ascii_lowercase) && p.is_ascii_uppercase())
}

/// True when the query takes the starts of the words of a name, each start
/// followed by more letters of its word or not: "os", "orse" and "oserv" all
/// find OrderService; "gun" finds get_user_name.
fn starts_of_words(q: &[u8], name: &[u8]) -> bool {
    if name.len() > 128 || q.len() > 64 {
        return false;
    }
    let mut steps = 0u32;
    fn go(q: &[u8], name: &[u8], qi: usize, ni: usize, in_word: bool, steps: &mut u32) -> bool {
        *steps += 1;
        if *steps > 4000 {
            return false;
        }
        if qi == q.len() {
            return true;
        }
        if in_word && ni < name.len() && name[ni].to_ascii_lowercase() == q[qi] && go(q, name, qi + 1, ni + 1, true, steps) {
            return true;
        }
        (ni..name.len()).any(|j| {
            word_start(name, j) && name[j].to_ascii_lowercase() == q[qi] && go(q, name, qi + 1, j + 1, true, steps)
        })
    }
    go(q, name, 0, 0, false, &mut steps)
}

fn is_subsequence(q: &[u8], s: &[u8]) -> bool {
    gaps_of(q, s).is_some()
}

/// The letters of the query in the name in order: the fewest letters skipped
/// between the first and the last, or None.
fn gaps_of(q: &[u8], s: &[u8]) -> Option<usize> {
    let (&head, tail) = q.split_first()?;
    let mut best: Option<usize> = None;
    for (start, _) in s.iter().enumerate().filter(|(_, c)| **c == head) {
        let mut qi = 0;
        let mut end = None;
        for (i, &c) in s.iter().enumerate().skip(start + 1) {
            if qi == tail.len() {
                break;
            }
            if c == tail[qi] {
                qi += 1;
                end = Some(i);
            }
        }
        if qi < tail.len() {
            // No later start can find all the letters either.
            break;
        }
        let gaps = end.unwrap_or(start) + 1 - start - q.len();
        best = Some(best.map_or(gaps, |b| b.min(gaps)));
        if gaps == 0 {
            break;
        }
    }
    best
}

// ---------------------------------------------------------------------------
// The languages

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Lang {
    Js,
    Py,
    Go,
    Rust,
    Java,
    Kotlin,
    Scala,
    CSharp,
    Swift,
    Dart,
    C,
    Ruby,
    Php,
    Shell,
    Lua,
}

fn lang_of(path: &str) -> Option<Lang> {
    let name = path.rsplit('/').next().unwrap_or(path);
    if name.contains(".min.") {
        return None;
    }
    let ext = name.rsplit_once('.').map(|(_, e)| e.to_ascii_lowercase())?;
    Some(match ext.as_str() {
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "vue" | "svelte" | "astro" => Lang::Js,
        "py" | "pyi" => Lang::Py,
        "go" => Lang::Go,
        "rs" => Lang::Rust,
        "java" | "groovy" => Lang::Java,
        "kt" | "kts" => Lang::Kotlin,
        "scala" | "sc" => Lang::Scala,
        "cs" => Lang::CSharp,
        "swift" => Lang::Swift,
        "dart" => Lang::Dart,
        "c" | "h" | "cc" | "cpp" | "cxx" | "hpp" | "hh" | "hxx" | "m" | "mm" => Lang::C,
        "rb" | "rake" => Lang::Ruby,
        "php" => Lang::Php,
        "sh" | "bash" | "zsh" => Lang::Shell,
        "lua" => Lang::Lua,
        _ => return None,
    })
}

/// The symbols of a file.
fn extract(path: &str, text: &str) -> Vec<Sym> {
    let Some(lang) = lang_of(path) else { return Vec::new() };
    let mut out = Out::default();
    match lang {
        Lang::Py | Lang::Ruby => indented(lang, text, &mut out),
        Lang::Shell | Lang::Lua => plain(lang, text, &mut out),
        _ => braces(lang, text, &mut out),
    }
    out.syms
}

#[derive(Default)]
struct Out {
    syms: Vec<Sym>,
}

impl Out {
    /// Add the symbol of group `g` of a match on a line (0-based).
    fn add(&mut self, line_text: &str, line: usize, caps: &Captures, g: usize, kind: u8, container: Option<&Arc<str>>) {
        let Some(m) = caps.get(g) else { return };
        self.push(line_text, line, m.start(), m.as_str(), kind, container);
    }

    fn push(&mut self, line_text: &str, line: usize, at: usize, name: &str, kind: u8, container: Option<&Arc<str>>) {
        if self.syms.len() >= FILE_SYMBOLS || name.is_empty() || name.len() > 200 {
            return;
        }
        let column = line_text.get(..at).map_or(0, utf16_len) + 1;
        self.syms.push(Sym {
            name: name.into(),
            lower: name.to_ascii_lowercase().into(),
            kind,
            container: container.cloned(),
            line: line as u32 + 1,
            column: column as u32,
        });
    }
}

macro_rules! re {
    ($name:ident, $pat:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pat).expect("a fixed pattern"));
    };
}

// The words that a declaration may have before its keyword: modifiers, annotations and attributes.
const MODS: &str = r"(?:(?:@[\w.]+(?:\([^)]*\))?|\[[^\]]*\]|[a-z]+)\s+)*";

re!(TYPE_DECL, &format!(r"^\s*(?:template\s*<.*?>\s*)?{MODS}(class|interface|enum|record|struct|object|trait|protocol|actor|mixin|union)\s+([A-Za-z_$][\w$]*)"));
re!(SPACE_DECL, r"^\s*(?:export\s+)?(?:declare\s+)?(namespace|module)\s+([A-Za-z_][\w.]*)\s*\{?");
re!(OBJC_TYPE, r"^\s*@(interface|implementation|protocol)\s+([A-Za-z_]\w*)");
re!(OBJC_METHOD, r"^\s*[-+]\s*\([^)]*\)\s*([A-Za-z_]\w*)");
re!(COMPANION, r"^\s*(?:[a-z]+\s+)*companion\s+object\b");
re!(EXTENSION, r"^\s*(?:[a-z]+\s+)*extension\s+([A-Za-z_][\w.]*)");

// JavaScript and TypeScript.
re!(JS_FUNCTION, r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)");
re!(JS_TYPE, r"^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(class|interface|enum|type)\s+([A-Za-z_$][\w$]*)");
re!(JS_CONST_ENUM, r"^\s*(?:export\s+)?(?:declare\s+)?const\s+enum\s+([A-Za-z_$][\w$]*)");
re!(JS_ARROW, r"^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)?\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|\(\s*$|<[^>]*>\s*\()");
re!(JS_EXPORT_CONST, r"^\s*export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)");
re!(JS_METHOD, r"^\s*(?:(?:public|private|protected|static|readonly|abstract|override|async|get|set|declare|accessor)\s+)*\*?\s*(#?[A-Za-z_$][\w$]*)\s*\??\s*(?:<[^>]*>)?\s*\(");
re!(JS_ARROW_FIELD, r"^\s*(?:(?:public|private|protected|static|readonly|override)\s+)*(#?[A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:\([^)]*\)?\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>|function\b)");

// Rust.
re!(RS_FN, r#"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:(?:const|async|unsafe|extern(?:\s+"[^"]*")?|default)\s+)*fn\s+([A-Za-z_]\w*)"#);
re!(RS_TYPE, r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:unsafe\s+)?(struct|enum|trait|union|type)\s+([A-Za-z_]\w*)");
re!(RS_MOD, r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)");
re!(RS_IMPL, r"^\s*(?:unsafe\s+)?impl\b(?:\s*<.*?>)?\s+(?:.*?\bfor\s+)?(?:&\s*)?(?:dyn\s+)?([A-Za-z_][\w:]*)");
re!(RS_CONST, r"^\s*(?:pub(?:\s*\([^)]*\))?\s+)?(?:const|static)\s+(?:mut\s+)?([A-Za-z_]\w*)\s*:");
re!(RS_MACRO, r"^\s*(?:#\[macro_export\]\s*)?macro_rules!\s*([A-Za-z_]\w*)");

// Go.
re!(GO_FUNC, r"^func\s+([A-Za-z_]\w*)\s*[(\[]");
re!(GO_METHOD, r"^func\s*\(\s*(?:\w+\s+)?\*?\s*([A-Za-z_]\w*)(?:\[[^\]]*\])?\s*\)\s*([A-Za-z_]\w*)");
re!(GO_TYPE, r"^(?:type\s+|\s+)([A-Za-z_]\w*)(?:\[[^\]]*\])?\s+(struct|interface|func|map|chan|\[|\*|[A-Za-z_])");
re!(GO_VALUE, r"^(const|var)\s+([A-Za-z_]\w*)");

// Java, C#, Dart, C++ and Groovy: a method has a type before its name.
re!(TYPED_METHOD, r"^\s*(?:(?:@[\w.]+(?:\([^)]*\))?|\[[^\]]*\])\s*)*(?:(?:public|private|protected|internal|static|final|abstract|synchronized|native|default|virtual|override|sealed|async|extern|unsafe|new|partial|readonly|const|constexpr|inline|explicit|external|factory|operator|transient|strictfp|open|def)\s+)*(?:<[^>]+>\s+)?(?:([\w.:]+(?:\s*<[^()]*?>)?(?:\[\])*\??[*&]*)\s+[*&]*)?(~?[A-Za-z_]\w*)\s*(?:<[^()]*?>)?\s*\(");
re!(CS_PROPERTY, r"^\s*(?:\[[^\]]*\]\s*)*(?:(?:public|private|protected|internal|static|virtual|override|abstract|sealed|new|readonly|required)\s+)+[\w.<>\[\],?]+\s+([A-Z]\w*)\s*(?:\{|=>)");
re!(KT_FUN, r"^\s*(?:(?:@\w+(?:\([^)]*\))?|[a-z]+)\s+)*fun\s+(?:<[^>]*>\s*)?(?:[\w.<>?]+\.)?([A-Za-z_]\w*)\s*\(");
re!(KT_CONSTRUCTOR, r"^\s*(?:[a-z]+\s+)*constructor\s*\(");
re!(SCALA_DEF, r"^\s*(?:(?:@\w+(?:\([^)]*\))?|[a-z]+)\s+)*def\s+([A-Za-z_]\w*|[^\w\s\[(:]+)");
re!(SWIFT_FUNC, r"^\s*(?:(?:@\w+(?:\([^)]*\))?|[a-z]+(?:\([^)]*\))?)\s+)*func\s+([A-Za-z_]\w*|[^\w\s(<]+)");
re!(SWIFT_INIT, r"^\s*(?:(?:@\w+|[a-z]+)\s+)*(init)\s*[?!]?\s*[(<]");
re!(PHP_FUNCTION, r"^\s*(?:(?:public|private|protected|static|abstract|final)\s+)*function\s+&?\s*([A-Za-z_]\w*)\s*\(");
re!(C_FUNCTION, r"^(?:[A-Za-z_][\w:<>,]*[\s*&]+)+\**([A-Za-z_~][\w:~]*)\s*\(");
re!(C_DEFINE, r"^\s*#\s*define\s+([A-Za-z_]\w*)");

// Python and Ruby.
re!(PY_DEF, r"^(\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)");
re!(PY_CLASS, r"^(\s*)class\s+([A-Za-z_]\w*)");
re!(PY_CONST, r"^([A-Z][A-Z0-9_]+)\s*(?::[^=]+)?=[^=]");
re!(RB_DEF, r"^(\s*)def\s+(?:self\.)?([A-Za-z_]\w*[?!=]?)");
re!(RB_TYPE, r"^(\s*)(class|module)\s+(?:[A-Z]\w*::)*([A-Z]\w*)");

// Shell and Lua.
re!(SH_FUNCTION, r"^\s*(?:function\s+([A-Za-z_][\w:.-]*)|([A-Za-z_][\w:.-]*)\s*\(\s*\))");
re!(LUA_FUNCTION, r"^\s*(?:local\s+)?function\s+([A-Za-z_][\w.]*?)(?:([.:])([A-Za-z_]\w*))?\s*\(");

/// The words that come before a name in a statement, never as its type.
const NOT_TYPES: &[&str] = &[
    "return", "new", "throw", "else", "await", "yield", "case", "goto", "delete", "sizeof", "typeof", "in", "is", "as", "using", "lock",
    "fixed", "do", "if", "while", "for", "switch", "catch", "echo", "print", "assert", "var", "val", "let", "const", "not", "and", "or",
];
/// Names that a call or a statement has, never a declaration.
const NOT_NAMES: &[&str] = &[
    "if", "for", "while", "switch", "catch", "return", "function", "with", "foreach", "elif", "until", "unless", "super", "this", "sizeof",
    "typeof", "defined", "assert", "using", "lock", "fixed", "match", "when", "try", "do", "else", "new", "await", "throw", "yield", "require",
    "import", "export", "default",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum ScopeKind {
    /// A class body: its functions are methods.
    Type,
    /// A namespace or a module: its functions are functions.
    Space,
}

struct Scope {
    name: Arc<str>,
    kind: ScopeKind,
    /// The depth of the braces inside its body.
    body: usize,
}

/// A declaration whose body opens at a later "{".
struct Waiting {
    name: Arc<str>,
    kind: ScopeKind,
    lines: u8,
}

/// The languages with braces: JavaScript, TypeScript, Rust, Go, Java, Kotlin,
/// Scala, C#, Swift, Dart, C, C++, Objective-C and PHP. A count of the braces
/// (out of strings and comments) tells a class body from a function body.
fn braces(lang: Lang, text: &str, out: &mut Out) {
    let mut strip = Strip::default();
    let mut depth = 0usize;
    let mut stack: Vec<Scope> = Vec::new();
    let mut pending: Option<Waiting> = None;
    let mut objc: Option<Arc<str>> = None;
    let mut go_types = false;
    for (n, raw) in text.lines().enumerate() {
        let code = strip.clean(lang, raw);
        let line = code.as_str();
        let looked = raw.len() <= MAX_LINE && !line.trim().is_empty();
        let before = out.syms.len();
        let mut opens: Option<(Arc<str>, ScopeKind)> = None;
        if looked {
            // A declaration at the start of a line puts the count right again after a mistake.
            if !line.starts_with([' ', '\t', '}', ')', ']']) && top_level_start(lang, line) {
                depth = 0;
                stack.clear();
            }
            // Only a line right in a class body, a namespace or the file has declarations: not a line in a function.
            let (free, ctx, container) = match stack.last() {
                Some(s) => (s.body == depth, s.kind, Some(s.name.clone())),
                None => (depth == 0, ScopeKind::Space, None),
            };
            if free {
                opens = declarations(lang, line, n, ctx, container.as_ref(), out, &mut go_types);
            }
            if lang == Lang::C {
                objc_line(line, n, &mut objc, out);
            }
        }
        if out.syms.len() > before && opens.is_none() {
            // A new symbol with no body of its own ends the wait for an older body.
            pending = None;
        }
        if let Some((name, kind)) = opens {
            pending = Some(Waiting { name, kind, lines: 0 });
        }
        for b in line.bytes() {
            match b {
                b'{' => {
                    depth += 1;
                    if let Some(p) = pending.take() {
                        stack.push(Scope { name: p.name, kind: p.kind, body: depth });
                    }
                }
                b'}' => {
                    if stack.last().is_some_and(|s| s.body == depth) {
                        stack.pop();
                    }
                    depth = depth.saturating_sub(1);
                }
                // A ";" before the "{" ends a declaration with no body.
                b';' if pending.as_ref().is_some_and(|p| p.lines == 0 || !line.contains('{')) => pending = None,
                _ => {}
            }
        }
        if let Some(p) = &mut pending {
            p.lines += 1;
            if p.lines > 4 {
                pending = None;
            }
        }
    }
}

/// True for a line at column 0 that starts a declaration of the top level.
fn top_level_start(lang: Lang, line: &str) -> bool {
    let first = line.split(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '@' && c != '#').next().unwrap_or("");
    match lang {
        Lang::Js => matches!(first, "export" | "function" | "class" | "interface" | "type" | "enum" | "const" | "let" | "var" | "import" | "async" | "declare" | "namespace" | "abstract"),
        Lang::Rust => matches!(first, "pub" | "fn" | "struct" | "enum" | "trait" | "impl" | "mod" | "use" | "const" | "static" | "type" | "macro_rules" | "async" | "unsafe"),
        Lang::Go => matches!(first, "func" | "type" | "package" | "import" | "var" | "const"),
        Lang::Kotlin => matches!(first, "fun" | "class" | "interface" | "object" | "data" | "sealed" | "enum" | "package" | "import" | "abstract" | "open" | "private" | "internal" | "public" | "annotation" | "typealias" | "val" | "var" | "inline" | "value"),
        Lang::Swift => matches!(first, "func" | "class" | "struct" | "enum" | "protocol" | "extension" | "import" | "actor" | "public" | "private" | "internal" | "fileprivate" | "final" | "open" | "typealias" | "let" | "var"),
        Lang::Java | Lang::Scala | Lang::Dart => matches!(first, "package" | "import" | "class" | "interface" | "enum" | "record" | "public" | "abstract" | "final" | "sealed" | "object" | "trait" | "case" | "mixin" | "library" | "part" | "extension" | "def" | "val"),
        // C#, C, C++ and PHP leave a namespace without an indent: the count stays.
        _ => false,
    }
}

/// The declarations of a line outside function bodies. Gives the name and
/// the kind of a body that opens at the next "{".
fn declarations(lang: Lang, line: &str, n: usize, ctx: ScopeKind, container: Option<&Arc<str>>, out: &mut Out, go_types: &mut bool) -> Option<(Arc<str>, ScopeKind)> {
    let member = ctx == ScopeKind::Type;
    let fun_kind = if member { METHOD } else { FUNCTION };
    let in_type = |name: &str| container.is_some_and(|c| &**c == name);
    match lang {
        Lang::Js => {
            if let Some(c) = JS_CONST_ENUM.captures(line) {
                out.add(line, n, &c, 1, ENUM, container);
                return body_of(&c, 1, ScopeKind::Type);
            }
            if let Some(c) = JS_TYPE.captures(line) {
                let kind = match &c[1] {
                    "class" => CLASS,
                    "enum" => ENUM,
                    _ => INTERFACE,
                };
                // "export default class extends Base" has no name.
                if (!member || kind == CLASS) && !matches!(&c[2], "extends" | "implements") {
                    out.add(line, n, &c, 2, kind, container);
                }
                return if &c[1] == "type" { None } else { body_of(&c, 2, ScopeKind::Type) };
            }
            if let Some(c) = SPACE_DECL.captures(line) {
                out.add(line, n, &c, 2, NAMESPACE, container);
                return body_of(&c, 2, ScopeKind::Space);
            }
            if member {
                if let Some(c) = JS_ARROW_FIELD.captures(line) {
                    out.add(line, n, &c, 1, METHOD, container);
                } else if let Some(c) = JS_METHOD.captures(line) {
                    let name = &c[1];
                    if !NOT_NAMES.contains(&name) {
                        out.add(line, n, &c, 1, if name == "constructor" { CONSTRUCTOR } else { METHOD }, container);
                    }
                }
                return None;
            }
            if let Some(c) = JS_FUNCTION.captures(line) {
                out.add(line, n, &c, 1, FUNCTION, container);
            } else if let Some(c) = JS_ARROW.captures(line) {
                out.add(line, n, &c, 1, FUNCTION, container);
            } else if let Some(c) = JS_EXPORT_CONST.captures(line) {
                let name = &c[1];
                let constant = name.len() > 1 && name.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_');
                out.add(line, n, &c, 1, if constant { CONSTANT } else { VARIABLE }, container);
            }
            None
        }
        Lang::Rust => {
            if let Some(c) = RS_FN.captures(line) {
                out.add(line, n, &c, 1, fun_kind, container);
                return None;
            }
            if let Some(c) = RS_IMPL.captures(line) {
                let ty = c[1].rsplit("::").next().unwrap_or(&c[1]);
                return (!ty.is_empty()).then(|| (Arc::from(ty), ScopeKind::Type));
            }
            if let Some(c) = RS_TYPE.captures(line) {
                let kind = match &c[1] {
                    "struct" | "union" => STRUCT,
                    "enum" => ENUM,
                    _ => INTERFACE,
                };
                out.add(line, n, &c, 2, kind, container);
                return if &c[1] == "trait" { body_of(&c, 2, ScopeKind::Type) } else { None };
            }
            if let Some(c) = RS_MOD.captures(line) {
                out.add(line, n, &c, 1, MODULE, container);
                return body_of(&c, 1, ScopeKind::Space);
            }
            if let Some(c) = RS_CONST.captures(line) {
                out.add(line, n, &c, 1, CONSTANT, container);
            } else if let Some(c) = RS_MACRO.captures(line) {
                out.add(line, n, &c, 1, FUNCTION, container);
            }
            None
        }
        Lang::Go => {
            if *go_types {
                go_group(line, n, out, go_types);
            } else if let Some(c) = GO_METHOD.captures(line) {
                let recv: Arc<str> = Arc::from(&c[1]);
                out.add(line, n, &c, 2, METHOD, Some(&recv));
            } else if let Some(c) = GO_FUNC.captures(line) {
                out.add(line, n, &c, 1, FUNCTION, None);
            } else if line.starts_with("type") && line.trim_end().ends_with('(') {
                *go_types = true;
            } else if line.starts_with("type")
                && let Some(c) = GO_TYPE.captures(line)
            {
                out.add(line, n, &c, 1, go_kind(&c[2]), None);
            } else if let Some(c) = GO_VALUE.captures(line) {
                out.add(line, n, &c, 2, if &c[1] == "const" { CONSTANT } else { VARIABLE }, None);
            }
            None
        }
        Lang::Php => {
            if let Some(c) = type_caps(line) {
                return type_decl(line, n, &c, container, out);
            }
            if let Some(c) = PHP_FUNCTION.captures(line) {
                let kind = if member && &c[1] == "__construct" { CONSTRUCTOR } else { fun_kind };
                out.add(line, n, &c, 1, kind, container);
            }
            None
        }
        _ => {
            if lang == Lang::Kotlin && member && COMPANION.is_match(line) {
                return container.map(|c| (c.clone(), ScopeKind::Type));
            }
            if matches!(lang, Lang::Swift | Lang::Dart)
                && let Some(c) = EXTENSION.captures(line)
            {
                let ty = c[1].rsplit('.').next().unwrap_or(&c[1]);
                return Some((Arc::from(ty), ScopeKind::Type));
            }
            if let Some(c) = type_caps(line) {
                return type_decl(line, n, &c, container, out);
            }
            if matches!(lang, Lang::CSharp | Lang::C)
                && let Some(c) = SPACE_DECL.captures(line).or_else(|| CPP_NAMESPACE.captures(line))
            {
                out.add(line, n, &c, 2, NAMESPACE, container);
                return body_of(&c, 2, ScopeKind::Space);
            }
            match lang {
                Lang::Kotlin => {
                    if let Some(c) = KT_FUN.captures(line) {
                        out.add(line, n, &c, 1, fun_kind, container);
                    } else if member
                        && KT_CONSTRUCTOR.is_match(line)
                        && let Some(name) = container
                    {
                        let at = line.find("constructor").unwrap_or(0);
                        out.push(line, n, at, name, CONSTRUCTOR, container);
                    }
                }
                Lang::Scala => {
                    if let Some(c) = SCALA_DEF.captures(line) {
                        out.add(line, n, &c, 1, fun_kind, container);
                    }
                }
                Lang::Swift => {
                    if let Some(c) = SWIFT_FUNC.captures(line) {
                        out.add(line, n, &c, 1, fun_kind, container);
                    } else if member && let Some(c) = SWIFT_INIT.captures(line) {
                        out.add(line, n, &c, 1, CONSTRUCTOR, container);
                    }
                }
                Lang::C if !member => {
                    if let Some(c) = C_DEFINE.captures(line) {
                        out.add(line, n, &c, 1, CONSTANT, container);
                    } else if !line.trim_end().ends_with(';')
                        && let Some(c) = C_FUNCTION.captures(line)
                    {
                        let full = &c[1];
                        let (owner, name) = full.rsplit_once("::").map_or((None, full), |(o, n)| (Some(o), n));
                        let first = line.split_whitespace().next().unwrap_or("");
                        if !NOT_NAMES.contains(&name) && !NOT_TYPES.contains(&first) && !name.is_empty() {
                            let at = c.get(1).map_or(0, |m| m.end() - name.len());
                            match owner {
                                Some(o) => {
                                    let o: Arc<str> = Arc::from(o.rsplit("::").next().unwrap_or(o));
                                    let kind = if *o == *name || name.starts_with('~') { CONSTRUCTOR } else { METHOD };
                                    out.push(line, n, at, name, kind, Some(&o));
                                }
                                None => out.push(line, n, at, name, FUNCTION, container),
                            }
                        }
                    }
                }
                Lang::Dart if !member => {
                    if let Some(c) = TYPED_METHOD.captures(line)
                        && c.get(1).is_some_and(|t| !NOT_TYPES.contains(&t.as_str()))
                        && !NOT_NAMES.contains(&&c[2])
                    {
                        out.add(line, n, &c, 2, FUNCTION, container);
                    }
                }
                _ => {
                    // Java, C#, Dart, Groovy and C++ in a class: a type, then a name, then "(".
                    if !member {
                        return None;
                    }
                    if lang == Lang::CSharp
                        && let Some(c) = CS_PROPERTY.captures(line)
                    {
                        out.add(line, n, &c, 1, PROPERTY, container);
                        return None;
                    }
                    if let Some(c) = TYPED_METHOD.captures(line) {
                        let name = &c[2];
                        let ty = c.get(1).map(|m| m.as_str());
                        if NOT_NAMES.contains(&name) || ty.is_some_and(|t| NOT_TYPES.contains(&t)) {
                            return None;
                        }
                        match ty {
                            None if in_type(name.trim_start_matches('~')) => out.add(line, n, &c, 2, CONSTRUCTOR, container),
                            None if lang == Lang::Java && line.trim_start().starts_with("def ") => out.add(line, n, &c, 2, METHOD, container),
                            None => {}
                            Some(_) => out.add(line, n, &c, 2, METHOD, container),
                        }
                    }
                }
            }
            None
        }
    }
}

re!(CPP_NAMESPACE, r"^\s*(?:inline\s+)?(namespace)\s+([A-Za-z_][\w:]*)\s*\{?");

fn go_kind(word: &str) -> u8 {
    match word {
        "struct" => STRUCT,
        "interface" => INTERFACE,
        _ => CLASS,
    }
}

/// A type in a Go group: `type ( A struct{...}; B int )`.
fn go_group(line: &str, n: usize, out: &mut Out, go_types: &mut bool) {
    if line.starts_with(')') {
        *go_types = false;
        return;
    }
    if let Some(c) = GO_TYPE.captures(line)
        && line.starts_with([' ', '\t'])
    {
        out.add(line, n, &c, 1, go_kind(&c[2]), None);
    }
}

fn objc_line(line: &str, n: usize, objc: &mut Option<Arc<str>>, out: &mut Out) {
    if line.trim_start().starts_with("@end") {
        *objc = None;
    } else if let Some(c) = OBJC_TYPE.captures(line) {
        if &c[1] != "implementation" {
            out.add(line, n, &c, 2, if &c[1] == "protocol" { INTERFACE } else { CLASS }, None);
        }
        *objc = Some(Arc::from(&c[2]));
    } else if let Some(c) = OBJC_METHOD.captures(line)
        && objc.is_some()
    {
        out.add(line, n, &c, 1, METHOD, objc.as_ref());
    }
}

/// The match of a declaration of a type, when it is one: not a forward
/// declaration ("class A;"), not a use of a type ("struct a *f(", "struct a b;"),
/// and not "class func" of Swift.
fn type_caps(line: &str) -> Option<Captures<'_>> {
    let c = TYPE_DECL.captures(line)?;
    let m = c.get(2)?;
    if matches!(m.as_str(), "func" | "fun" | "var" | "let" | "val" | "def" | "function" | "extends" | "implements") {
        return None;
    }
    let rest = line[m.end()..].trim_start();
    if rest.starts_with(['*', '&', ';', '=', ',', ')']) {
        return None;
    }
    let word = rest.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '_').next().unwrap_or("");
    if !word.is_empty() && !matches!(word, "constructor" | "where" | "extends" | "implements" | "with") {
        let after = rest[word.len()..].trim_start();
        if after.starts_with(['(', ';', '=', ',', '[', ')']) {
            return None;
        }
    }
    Some(c)
}

/// A class, an interface, an enum or a record, with its body to come.
fn type_decl(line: &str, n: usize, c: &Captures, container: Option<&Arc<str>>, out: &mut Out) -> Option<(Arc<str>, ScopeKind)> {
    let keyword = c.get(1)?;
    let kind = match keyword.as_str() {
        "interface" | "trait" | "protocol" => INTERFACE,
        "enum" => ENUM,
        // "enum class" of Kotlin and C++.
        _ if line[..keyword.start()].contains("enum ") => ENUM,
        "struct" | "record" | "union" => STRUCT,
        _ => CLASS,
    };
    out.add(line, n, c, 2, kind, container);
    body_of(c, 2, ScopeKind::Type)
}

fn body_of(c: &Captures, g: usize, kind: ScopeKind) -> Option<(Arc<str>, ScopeKind)> {
    c.get(g).map(|m| (Arc::from(m.as_str()), kind))
}

/// Python and Ruby: the indent tells what a def is in.
fn indented(lang: Lang, text: &str, out: &mut Out) {
    // (indent, name, is a class or a module)
    let mut stack: Vec<(usize, Arc<str>, bool)> = Vec::new();
    let mut quote: Option<&str> = None;
    for (n, line) in text.lines().enumerate() {
        if line.len() > MAX_LINE {
            continue;
        }
        if lang == Lang::Py {
            // Lines in a string of three quotes are text.
            if let Some(q) = quote {
                if line.matches(q).count() % 2 == 1 {
                    quote = None;
                }
                continue;
            }
            for q in ["\"\"\"", "'''"] {
                if line.matches(q).count() % 2 == 1 {
                    quote = Some(q);
                }
            }
        } else if line.starts_with("=begin") {
            quote = Some("=end");
            continue;
        } else if quote.is_some() {
            if line.starts_with("=end") {
                quote = None;
            }
            continue;
        }
        let trimmed = line.trim_start();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = line.len() - trimmed.len();
        while stack.last().is_some_and(|(i, _, _)| *i >= indent) {
            stack.pop();
        }
        let top = stack.last().map(|(_, name, class)| (name.clone(), *class));
        let in_class = top.as_ref().is_some_and(|(_, c)| *c);
        let nested = top.is_some() && !in_class;
        let container = top.as_ref().filter(|(_, c)| *c).map(|(n, _)| n.clone());
        let (def, ty) = match lang {
            Lang::Py => (PY_DEF.captures(line), PY_CLASS.captures(line)),
            _ => (RB_DEF.captures(line), RB_TYPE.captures(line)),
        };
        if let Some(c) = ty {
            let g = if lang == Lang::Py { 2 } else { 3 };
            let kind = if lang == Lang::Ruby && &c[2] == "module" { MODULE } else { CLASS };
            if !nested {
                out.add(line, n, &c, g, kind, container.as_ref());
            }
            stack.push((indent, Arc::from(&c[g]), !nested));
        } else if let Some(c) = def {
            let name = &c[2];
            if !nested {
                let kind = match (in_class, name) {
                    (true, "__init__" | "initialize") => CONSTRUCTOR,
                    (true, _) => METHOD,
                    _ => FUNCTION,
                };
                out.add(line, n, &c, 2, kind, container.as_ref());
            }
            stack.push((indent, Arc::from(name), false));
        } else if lang == Lang::Py
            && indent == 0
            && let Some(c) = PY_CONST.captures(line)
        {
            out.add(line, n, &c, 1, CONSTANT, None);
        }
    }
}

/// Shell and Lua: one function on a line.
fn plain(lang: Lang, text: &str, out: &mut Out) {
    for (n, line) in text.lines().enumerate() {
        if line.len() > MAX_LINE {
            continue;
        }
        if lang == Lang::Shell {
            if let Some(c) = SH_FUNCTION.captures(line) {
                let g = if c.get(1).is_some() { 1 } else { 2 };
                if !NOT_NAMES.contains(&&c[g]) {
                    out.add(line, n, &c, g, FUNCTION, None);
                }
            }
        } else if let Some(c) = LUA_FUNCTION.captures(line) {
            match c.get(3) {
                Some(_) => {
                    let owner: Arc<str> = Arc::from(&c[1]);
                    out.add(line, n, &c, 3, if &c[2] == ":" { METHOD } else { FUNCTION }, Some(&owner));
                }
                None => out.add(line, n, &c, 1, FUNCTION, None),
            }
        }
    }
}

/// Takes strings and comments out of the lines of a file, with spaces in
/// their place, so the braces count and the columns stay.
#[derive(Default)]
struct Strip {
    /// In a /* comment */.
    block: bool,
    /// In a string that goes on to the next line: its closing quote, and
    /// whether a backslash escapes in it.
    string: Option<(&'static str, bool)>,
}

/// The ends of the raw strings of Rust: r"...", r#"..."#, r##"..."##.
const RAW_ENDS: [&str; 4] = ["\"", "\"#", "\"##", "\"###"];

impl Strip {
    fn clean(&mut self, lang: Lang, line: &str) -> String {
        let b = line.as_bytes();
        let mut out = vec![b' '; b.len()];
        let mut i = 0;
        let mut last_code = 0u8;
        while i < b.len() {
            if self.block {
                if b[i] == b'*' && b.get(i + 1) == Some(&b'/') {
                    self.block = false;
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }
            if let Some((close, escapes)) = self.string {
                if escapes && b[i] == b'\\' {
                    i += 2;
                } else if b[i..].starts_with(close.as_bytes()) {
                    self.string = None;
                    i += close.len();
                } else {
                    i += 1;
                }
                continue;
            }
            let c = b[i];
            match c {
                b'/' if b.get(i + 1) == Some(&b'/') => break,
                b'#' if matches!(lang, Lang::Php) => break,
                b'/' if b.get(i + 1) == Some(&b'*') => {
                    self.block = true;
                    i += 2;
                    continue;
                }
                b'/' if lang == Lang::Js && starts_regex(last_code) => {
                    i = skip_regex(b, i);
                    continue;
                }
                b'r' if lang == Lang::Rust && (i == 0 || !is_ident(b[i - 1]) || (b[i - 1] == b'b' && (i == 1 || !is_ident(b[i - 2])))) => {
                    let hashes = b[i + 1..].iter().take_while(|&&h| h == b'#').count();
                    if hashes < RAW_ENDS.len() && b.get(i + 1 + hashes) == Some(&b'"') {
                        self.string = Some((RAW_ENDS[hashes], false));
                        i += 2 + hashes;
                        continue;
                    }
                }
                b'"' if b[i..].starts_with(b"\"\"\"") && !matches!(lang, Lang::Js | Lang::C | Lang::Go | Lang::Rust | Lang::Php) => {
                    self.string = Some(("\"\"\"", true));
                    i += 3;
                    continue;
                }
                b'"' => {
                    match close_on_line(b, i + 1, b'"') {
                        Some(end) => i = end + 1,
                        // A string of Rust goes on over lines.
                        None if lang == Lang::Rust => {
                            self.string = Some(("\"", true));
                            i = b.len();
                        }
                        None => i = b.len(),
                    }
                    continue;
                }
                b'\'' => {
                    // In Rust a lone quote starts a lifetime ('a), not a character.
                    let end = close_on_line(b, i + 1, b'\'');
                    match end {
                        Some(e) if lang != Lang::Rust || e - i <= 3 || b.get(i + 1) == Some(&b'\\') => i = e + 1,
                        _ if lang == Lang::Rust => i += 1,
                        Some(e) => i = e + 1,
                        None => i = b.len(),
                    }
                    continue;
                }
                b'`' if matches!(lang, Lang::Js | Lang::Go) => {
                    match close_on_line(b, i + 1, b'`') {
                        Some(end) => i = end + 1,
                        None => {
                            // A raw string of Go has no escapes; a template of JavaScript has.
                            self.string = Some(("`", lang == Lang::Js));
                            i = b.len();
                        }
                    }
                    continue;
                }
                _ => {}
            }
            out[i] = c;
            if !c.is_ascii_whitespace() {
                last_code = c;
            }
            i += 1;
        }
        // Each byte is kept or made a space, and a quote or a slash never cuts
        // a character of UTF-8, so the text stays UTF-8 with the same offsets.
        String::from_utf8(out).unwrap_or_else(|_| " ".repeat(line.len()))
    }
}

fn is_ident(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// The index of the closing quote on this line, after `from`, or None.
fn close_on_line(b: &[u8], from: usize, quote: u8) -> Option<usize> {
    let mut i = from;
    while i < b.len() {
        if b[i] == b'\\' {
            i += 2;
            continue;
        }
        if b[i] == quote {
            return Some(i);
        }
        i += 1;
    }
    None
}

/// A "/" after these starts a regular expression in JavaScript, not a division.
fn starts_regex(last: u8) -> bool {
    matches!(last, 0 | b'(' | b',' | b'=' | b':' | b'[' | b'!' | b'&' | b'|' | b'?' | b'{' | b'}' | b';' | b'+' | b'-' | b'*' | b'%' | b'<' | b'>' | b'~' | b'^')
}

/// The index after a regular expression of JavaScript that starts at `at`.
fn skip_regex(b: &[u8], at: usize) -> usize {
    let mut i = at + 1;
    let mut class = false;
    while i < b.len() {
        match b[i] {
            b'\\' => i += 1,
            b'[' => class = true,
            b']' => class = false,
            b'/' if !class => return i + 1,
            _ => {}
        }
        i += 1;
    }
    // No end on the line: it was a division after all.
    at + 1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::Kit;

    fn syms(path: &str, text: &str) -> Vec<String> {
        extract(path, text)
            .iter()
            .map(|s| match &s.container {
                Some(c) => format!("{} {}.{} {}:{}", s.kind, c, s.name, s.line, s.column),
                None => format!("{} {} {}:{}", s.kind, s.name, s.line, s.column),
            })
            .collect()
    }

    #[test]
    fn every_pattern_compiles() {
        for re in [
            &*TYPE_DECL, &*SPACE_DECL, &*OBJC_TYPE, &*OBJC_METHOD, &*COMPANION, &*EXTENSION, &*JS_FUNCTION, &*JS_TYPE, &*JS_CONST_ENUM,
            &*JS_ARROW, &*JS_EXPORT_CONST, &*JS_METHOD, &*JS_ARROW_FIELD, &*RS_FN, &*RS_TYPE, &*RS_MOD, &*RS_IMPL, &*RS_CONST, &*RS_MACRO,
            &*GO_FUNC, &*GO_METHOD, &*GO_TYPE, &*GO_VALUE, &*TYPED_METHOD, &*CS_PROPERTY, &*KT_FUN, &*KT_CONSTRUCTOR, &*SCALA_DEF,
            &*SWIFT_FUNC, &*SWIFT_INIT, &*PHP_FUNCTION, &*C_FUNCTION, &*C_DEFINE, &*PY_DEF, &*PY_CLASS, &*PY_CONST, &*RB_DEF, &*RB_TYPE,
            &*SH_FUNCTION, &*LUA_FUNCTION, &*CPP_NAMESPACE,
        ] {
            let _ = re.is_match("");
        }
    }

    #[test]
    fn typescript_classes_functions_and_methods() {
        let text = r#"import { x } from './x';
export interface Props { name: string; save(): void }
export type Id = string;
export const LIMIT = 5;
export const useStore = create(() => ({ a: 1 }));
const helper = (a: number) => a + 1;
export default function App({ name }: Props) {
  const inner = () => 1;
  if (name.match(/["{]/)) { return null; }
  return <p>Don't stop {name}</p>;
}
export class OrderService extends Base {
  private readonly items: Item[] = [];
  constructor(private api: Api) { super(); }
  async save(order: Order): Promise<void> {
    for (const i of this.items) { await this.api.put(i); }
  }
  onClick = (e: Event) => { this.save(e); };
  static of() { return new OrderService(api); }
}
function plain() {}
"#;
        assert_eq!(
            syms("src/app.tsx", text),
            [
                "11 Props 2:18",
                "11 Id 3:13",
                "14 LIMIT 4:14",
                "13 useStore 5:14",
                "12 helper 6:7",
                "12 App 7:25",
                "5 OrderService 12:14",
                "9 OrderService.constructor 14:3",
                "6 OrderService.save 15:9",
                "6 OrderService.onClick 18:3",
                "6 OrderService.of 19:10",
                "12 plain 21:10",
            ]
        );
    }

    #[test]
    fn rust_types_impls_and_functions() {
        let text = r#"pub struct Index<'a> { files: &'a str }
impl<'a> Index<'a> {
    pub fn new() -> Self { let s = "}{"; Self { files: s } }
    fn refresh(&mut self) {
        let c = '{';
    }
}
impl Display for crate::x::Thing {
    fn fmt(&self, f: &mut Formatter) -> Result { Ok(()) }
}
pub(crate) trait Store { fn get(&self) -> u8; }
pub enum Kind { A, B }
const MAX: usize = 3;
mod tests {
    fn helper() {}
}
macro_rules! re { () => {} }
pub async fn run() {}
"#;
        assert_eq!(
            syms("src/lib.rs", text),
            [
                "23 Index 1:12",
                "6 Index.new 3:12",
                "6 Index.refresh 4:8",
                "6 Thing.fmt 9:8",
                "11 Store 11:18",
                "10 Kind 12:10",
                "14 MAX 13:7",
                "2 tests 14:5",
                "12 tests.helper 15:8",
                "12 re 17:14",
                "12 run 18:14",
            ]
        );
    }

    #[test]
    fn python_go_java_and_more() {
        let py = "MAX_SIZE = 10\nclass Order(Base):\n    \"\"\"An order.\n\ndef not_this(): pass\n\"\"\"\n    def __init__(self):\n        def inner(): pass\n    async def save(self):\n        pass\n\ndef main():\n    class Local: pass\n";
        assert_eq!(syms("a.py", py), ["14 MAX_SIZE 1:1", "5 Order 2:7", "9 Order.__init__ 7:9", "6 Order.save 9:15", "12 main 12:5"]);

        let go = "package x\n\ntype Server struct {\n\tname string\n}\n\ntype (\n\tID string\n\tStore interface{ Get() }\n)\n\nfunc (s *Server) Start(ctx context.Context) error {\n\treturn nil\n}\n\nfunc New[T any]() *Server { return nil }\nconst Version = \"1\"\n";
        assert_eq!(
            syms("main.go", go),
            ["23 Server 3:6", "5 ID 8:2", "11 Store 9:2", "6 Server.Start 12:18", "12 New 16:6", "14 Version 17:7"]
        );

        let java = "package a;\n\n@Service\npublic class OrderService implements Api {\n  private final Repo repo;\n  public OrderService(Repo repo) { this.repo = repo; }\n  @Override\n  public List<Order> findAll(int page) {\n    return repo.findAll(page);\n  }\n  enum State { OPEN, DONE }\n  interface Listener { void on(Order o); }\n}\n";
        assert_eq!(
            syms("A.java", java),
            [
                "5 OrderService 4:14",
                "9 OrderService.OrderService 6:10",
                "6 OrderService.findAll 8:22",
                "10 OrderService.State 11:8",
                "11 OrderService.Listener 12:13",
            ]
        );

        let kt = "data class User(val name: String)\n\nclass Repo {\n  fun find(id: Long): User? = null\n  companion object {\n    fun create(): Repo = Repo()\n  }\n}\nfun main() { println(1) }\n";
        assert_eq!(syms("a.kt", kt), ["5 User 1:12", "5 Repo 3:7", "6 Repo.find 4:7", "6 Repo.create 6:9", "12 main 9:5"]);

        let cs = "namespace Shop.Api\n{\n  public class Cart\n  {\n    public int Count { get; set; }\n    public Cart() {}\n    public async Task<bool> Add(Item item)\n    {\n      if (item == null) return false;\n      return true;\n    }\n  }\n}\n";
        assert_eq!(
            syms("Cart.cs", cs),
            ["3 Shop.Api 1:11", "5 Shop.Api.Cart 3:16", "7 Cart.Count 5:16", "9 Cart.Cart 6:12", "6 Cart.Add 7:29"]
        );

        let swift = "struct Point {\n  init(x: Int) {}\n  func moved() -> Point { self }\n}\nextension Point: Equatable {\n  static func == (a: Point, b: Point) -> Bool { true }\n}\n";
        assert_eq!(syms("a.swift", swift), ["23 Point 1:8", "9 Point.init 2:3", "6 Point.moved 3:8", "6 Point.== 6:15"]);

        let cpp = "#define MAX 3\nnamespace app {\nclass Widget;\nclass Widget : public Base {\n public:\n  void draw(int x);\n};\nvoid Widget::draw(int x) {\n  if (x) return;\n}\nint main(int argc, char** argv) {\n  return 0;\n}\n}\n";
        assert_eq!(syms("a.cpp", cpp), ["14 MAX 1:9", "3 app 2:11", "5 app.Widget 4:7", "6 Widget.draw 6:8", "6 Widget.draw 8:14", "12 app.main 11:5"]);

        let rb = "module Shop\n  class Cart\n    def initialize; end\n    def self.build; end\n    def empty?; end\n  end\nend\n";
        assert_eq!(syms("a.rb", rb), ["2 Shop 1:8", "5 Shop.Cart 2:9", "9 Cart.initialize 3:9", "6 Cart.build 4:14", "6 Cart.empty? 5:9"]);

        let php = "<?php\nclass Cart {\n  public function __construct() {}\n  public static function make(): self { return new self(); }\n}\nfunction helper() {}\n";
        assert_eq!(syms("a.php", php), ["5 Cart 2:7", "9 Cart.__construct 3:19", "6 Cart.make 4:26", "12 helper 6:10"]);

        let sh = "build() {\n  echo hi\n}\nfunction deploy {\n  :\n}\n";
        assert_eq!(syms("run.sh", sh), ["12 build 1:1", "12 deploy 4:10"]);

        let lua = "local function setup(opts)\nend\nfunction M.start() end\nfunction M:stop() end\n";
        assert_eq!(syms("init.lua", lua), ["12 setup 1:16", "12 M.start 3:12", "6 M.stop 4:12"]);
    }

    #[test]
    fn the_ranking_puts_the_best_name_first() {
        let sym = |name: &str, kind: u8, container: Option<&str>| Sym {
            name: name.into(),
            lower: name.to_ascii_lowercase().into(),
            kind,
            container: container.map(Arc::from),
            line: 1,
            column: 1,
        };
        let all = [
            sym("OrderService", CLASS, None),
            sym("order", FUNCTION, None),
            sym("reorder", FUNCTION, None),
            sym("saveOrder", METHOD, Some("Shop")),
            sym("save", METHOD, Some("OrderService")),
            sym("get_user_name", FUNCTION, None),
            sym("OtherSettings", CLASS, None),
        ];
        let rank = |q: &str| -> Vec<String> {
            let query = Query::new(q);
            let found: Vec<(&str, &Sym, i64)> = all.iter().filter_map(|s| query.score(s).map(|n| ("a", s, n))).collect();
            best(found, 10).iter().map(|(_, s, _)| s.name.to_string()).collect()
        };
        assert_eq!(rank("order"), ["order", "OrderService", "saveOrder", "reorder"]);
        assert_eq!(rank("os"), ["OrderService", "OtherSettings"]);
        assert_eq!(rank("OrSe"), ["OrderService", "OtherSettings"]);
        assert_eq!(rank("gun"), ["get_user_name"]);
        assert_eq!(rank("OrderService.save"), ["save"]);
        assert_eq!(rank("Shop#save"), ["saveOrder"]);
        assert!(rank("zzz").is_empty());
        assert!(starts_of_words(b"oserv", b"OrderService"));
        assert!(!starts_of_words(b"rs", b"OrderService"));
        assert_eq!(gaps_of(b"odr", b"order"), Some(2));
        assert_eq!(gaps_of(b"plt", b"xpaxxxplate"), Some(1));
        assert_eq!(gaps_of(b"x", b"abc"), None);
        assert!(name_score("plt", b"plt", "Palette", "palette").is_some());
        assert!(name_score("hostroom", b"hostroom", "keeps_a_host_name_away_from_this_computer", "keeps_a_host_name_away_from_this_computer").is_none());
    }

    #[test]
    fn changes_apply_by_parts_with_the_gitignore() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let put = |rel: &str, text: &str| {
            let p = root.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        };
        let names = |index: &Index| -> Vec<String> { index.files.values().flat_map(|f| f.syms.iter().map(|s| s.name.to_string())).collect() };
        let dirty = |paths: &[&str]| Pending { stale: false, dirty: paths.iter().map(|p| p.to_string()).collect() };
        put(".gitignore", "gen/\n");
        put("src/a.ts", "export function alpha() {}\n");
        put("src/a-b.ts", "export function beta() {}\n");
        let mut index = Index::default();
        index.refresh(&root, Pending::default());
        assert_eq!(names(&index), ["beta", "alpha"]);

        // A new folder comes, a file in an ignored folder does not, a file that went goes.
        put("src/b/c.ts", "export function gamma() {}\n");
        put("gen/x.ts", "export function hidden() {}\n");
        std::fs::remove_file(root.join("src/a.ts")).unwrap();
        index.refresh(&root, dirty(&["src/b", "gen/x.ts", "src/a.ts"]));
        assert_eq!(names(&index), ["beta", "gamma"]);

        // A known file is read again; a folder that went takes its files.
        put("src/a-b.ts", "export function delta() {}\n");
        std::fs::remove_dir_all(root.join("src/b")).unwrap();
        index.refresh(&root, dirty(&["src/a-b.ts", "src/b"]));
        assert_eq!(names(&index), ["delta"]);

        // A lost change walks it all.
        put("src/e.ts", "export function epsilon() {}\n");
        index.refresh(&root, Pending { stale: true, dirty: HashSet::new() });
        assert_eq!(names(&index), ["delta", "epsilon"]);
    }

    #[tokio::test]
    async fn the_call_finds_reads_changes_and_forgets() {
        let kit = Kit::writable().await;
        kit.put("src/shop.ts", "export class OrderService {\n  save() {}\n}\n");
        kit.put("src/util.py", "def order_total(items):\n    return 0\n");
        kit.put("node_modules/x/index.js", "export class OrderServiceFake {}\n");
        kit.put("README.md", "class OrderService\n");
        let id = kit.id().to_owned();
        let r = kit.call("fs.symbols", json!({ "repoId": id, "query": "order" })).await.unwrap();
        let names: Vec<&str> = r["symbols"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["OrderService", "order_total"]);
        assert_eq!(r["symbols"][0]["path"], "src/shop.ts");
        assert_eq!(r["symbols"][0]["kind"], 5);
        assert_eq!(r["symbols"][0]["line"], 1);
        assert_eq!(r["symbols"][0]["column"], 14);
        assert_eq!(r["files"], 2);
        assert_eq!(r["count"], 3);

        // Only the classes.
        let r = kit.call("fs.symbols", json!({ "repoId": id, "query": "o", "kinds": [5] })).await.unwrap();
        assert_eq!(r["symbols"].as_array().unwrap().len(), 1);

        // A change through Moss is read at the next call.
        kit.call("fs.write", json!({ "repoId": id, "path": "src/shop.ts", "content": "export class OrderBook {}\n" })).await.unwrap();
        let r = kit.call("fs.symbols", json!({ "repoId": id, "query": "OrderB" })).await.unwrap();
        assert_eq!(r["symbols"][0]["name"], "OrderBook");
        let r = kit.call("fs.symbols", json!({ "repoId": id, "query": "OrderService" })).await.unwrap();
        assert!(r["symbols"].as_array().unwrap().iter().all(|s| s["name"] != "OrderService"));

        // A new file comes with the next walk.
        kit.call("fs.write", json!({ "repoId": id, "path": "src/cart.go", "content": "package src\nfunc NewCart() {}\n", "create": true })).await.unwrap();
        let r = kit.call("fs.symbols", json!({ "repoId": id, "query": "newcart" })).await.unwrap();
        assert_eq!(r["symbols"][0]["path"], "src/cart.go");

        // One file, in the order of its lines.
        kit.put("src/two.ts", "function b() {}\nfunction a() {}\n");
        let r = kit.call("fs.symbols", json!({ "repoId": id, "path": "src/two.ts" })).await.unwrap();
        let names: Vec<&str> = r["symbols"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["b", "a"]);

        // An empty query builds the index and finds nothing.
        let r = kit.call("fs.symbols", json!({ "repoId": id })).await.unwrap();
        assert_eq!(r["symbols"], json!([]));

        let code = |r: Result<Value>| r.unwrap_err().code.to_owned();
        assert_eq!(code(kit.call("fs.symbols", json!({ "repoId": id, "query": "x".repeat(201) })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.symbols", json!({ "repoId": id, "query": "x", "max": 0 })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.symbols", json!({ "repoId": id, "path": "../x" })).await), "E_PATH");
        assert_eq!(code(kit.call("fs.symbols", json!({ "repoId": id, "path": "nope.ts" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.symbols", json!({ "repoId": "r_nonenone", "query": "x" })).await), "E_NOT_FOUND");
    }
}
