//! `fs.files`, `fs.search` and `fs.mentions`: look through the files of a
//! project. They follow the `.gitignore` of the project (see `walk`), read
//! only text files of 1 MiB or less, and stop at the limits of Rumi.
//!
//! The search runs on a few threads, a batch of files at a time. It merges the
//! batches in the order of the paths, so the answer is always the same, and it
//! stops at the first batch that gives enough hits.

use crate::read::O_NONBLOCK;
use crate::{Fs, blocking, guard, path_arg, utf16_len, walk};
use enigma_core::{Ctx, EngineError, Registry, Result};
use grep_matcher::{LineTerminator, Matcher};
use grep_regex::{RegexMatcher, RegexMatcherBuilder};
use grep_searcher::{BinaryDetection, Searcher, SearcherBuilder, Sink, SinkMatch};
use serde::Deserialize;
use serde_json::{Value, json};
use std::io::Read;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The most files that a search or a mention walks.
const WALK_FILES: usize = 20_000;
/// The largest text file that a search reads.
const MAX_TEXT: u64 = 1024 * 1024;
const DEFAULT_HITS: u64 = 500;
const MAX_HITS: u64 = 1000;
const MENTION_HITS: usize = 200;
/// A search that takes this long gives what it has.
const BUDGET: Duration = Duration::from_secs(25);
const BATCH: usize = 128;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FilesArgs {
    repo_id: String,
    #[serde(default)]
    max: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SearchArgs {
    repo_id: String,
    query: String,
    #[serde(default)]
    regex: Option<bool>,
    #[serde(default)]
    case_sensitive: Option<bool>,
    #[serde(default)]
    max_hits: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct MentionArgs {
    repo_id: String,
    path: String,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("fs.files", move |ctx, a: FilesArgs| files(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.search", move |ctx, a: SearchArgs| search(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("fs.mentions", move |ctx, a: MentionArgs| mentions(f.clone(), ctx, a));
}

async fn files(fs: Arc<Fs>, ctx: Ctx, a: FilesArgs) -> Result<Value> {
    let max = a.max.unwrap_or(50_000);
    if !(1..=100_000).contains(&max) {
        return Err(EngineError::invalid("max is a number from 1 to 100000."));
    }
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    let paths = blocking(move || Ok(walk::files(&repo.root, max as usize, Some(Instant::now() + BUDGET)))).await?;
    let truncated = paths.len() as u64 >= max;
    Ok(json!({ "paths": paths, "truncated": truncated }))
}

/// Run `f` on each item on a few threads. The answers come back in the order of the items.
pub(crate) fn parallel_map<T: Sync, R: Send>(items: &[T], f: impl Fn(&T) -> R + Sync) -> Vec<R> {
    let threads = std::thread::available_parallelism().map_or(2, |n| n.get()).min(8).min(items.len().max(1));
    if threads <= 1 {
        return items.iter().map(f).collect();
    }
    let next = AtomicUsize::new(0);
    let out: Mutex<Vec<Option<R>>> = Mutex::new(items.iter().map(|_| None).collect());
    std::thread::scope(|scope| {
        for _ in 0..threads {
            scope.spawn(|| {
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    let Some(item) = items.get(i) else { break };
                    let r = f(item);
                    if let Some(slot) = out.lock().unwrap_or_else(|e| e.into_inner()).get_mut(i) {
                        *slot = Some(r);
                    }
                }
            });
        }
    });
    out.into_inner().unwrap_or_else(|e| e.into_inner()).into_iter().flatten().collect()
}

/// The bytes of a text file of 1 MiB or less (see `read_text_max`).
fn read_text(path: &Path) -> Option<Vec<u8>> {
    read_text_max(path, MAX_TEXT)
}

/// The bytes of a text file: not larger than `max`, and with no NUL byte in
/// its first 8000 bytes. A link, a pipe and a binary file give None.
pub(crate) fn read_text_max(path: &Path, max: u64) -> Option<Vec<u8>> {
    let mut file = std::fs::OpenOptions::new().read(true).custom_flags(O_NONBLOCK).open(path).ok()?;
    let meta = file.metadata().ok()?;
    if !meta.is_file() || meta.len() > max {
        return None;
    }
    // The path must still be the file that we opened, not a link to another file.
    let named = std::fs::symlink_metadata(path).ok()?;
    if !named.file_type().is_file() || named.ino() != meta.ino() || named.dev() != meta.dev() {
        return None;
    }
    let mut buf = Vec::with_capacity(meta.len() as usize);
    (&mut file).take(max + 1).read_to_end(&mut buf).ok()?;
    if buf.len() as u64 > max || buf[..buf.len().min(8000)].contains(&0) {
        return None;
    }
    Some(buf)
}

/// The first `units` UTF-16 code units of a text, cut at a character.
fn cut_utf16(text: &str, units: usize) -> String {
    if utf16_len(text) <= units {
        return text.to_owned();
    }
    let mut used = 0;
    let mut out = String::new();
    for c in text.chars() {
        used += c.len_utf16();
        if used > units {
            break;
        }
        out.push(c);
    }
    out
}

struct Hit {
    line: u64,
    column: usize,
    length: usize,
    text: String,
}

struct Collect<'a> {
    matcher: &'a RegexMatcher,
    hits: Vec<Hit>,
    cap: usize,
}

impl Sink for Collect<'_> {
    type Error = std::io::Error;

    fn matched(&mut self, _: &Searcher, m: &SinkMatch<'_>) -> std::result::Result<bool, Self::Error> {
        let mut bytes = m.bytes();
        if let Some(rest) = bytes.strip_suffix(b"\n") {
            bytes = rest;
        }
        if let Some(rest) = bytes.strip_suffix(b"\r") {
            bytes = rest;
        }
        let text = String::from_utf8_lossy(bytes);
        // Each line gives one hit, at its first match. A match with no length is no hit.
        let Ok(Some(found)) = self.matcher.find(text.as_bytes()) else { return Ok(true) };
        if found.is_empty() {
            return Ok(true);
        }
        let (Some(before), Some(inside)) = (text.get(..found.start()), text.get(found.start()..found.end())) else {
            return Ok(true);
        };
        self.hits.push(Hit {
            line: m.line_number().unwrap_or(0),
            column: utf16_len(before) + 1,
            length: utf16_len(inside),
            text: cut_utf16(&text, 400),
        });
        Ok(self.hits.len() < self.cap)
    }
}

async fn search(fs: Arc<Fs>, ctx: Ctx, a: SearchArgs) -> Result<Value> {
    let units = utf16_len(&a.query);
    if units == 0 || units > 200 {
        return Err(EngineError::invalid("A query has 1 to 200 characters."));
    }
    let max_hits = a.max_hits.unwrap_or(DEFAULT_HITS);
    if !(1..=MAX_HITS).contains(&max_hits) {
        return Err(EngineError::invalid("maxHits is a number from 1 to 1000."));
    }
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    let regex = a.regex == Some(true);
    let case_sensitive = a.case_sensitive == Some(true);
    let query = a.query;
    blocking(move || search_text(&repo.root, &query, regex, case_sensitive, max_hits as usize)).await
}

fn search_text(root: &Path, query: &str, regex: bool, case_sensitive: bool, max_hits: usize) -> Result<Value> {
    let pattern = if regex { query.to_owned() } else { regex::escape(query) };
    let matcher = RegexMatcherBuilder::new()
        .case_insensitive(!case_sensitive)
        .crlf(true)
        .size_limit(4 * 1024 * 1024)
        .dfa_size_limit(16 * 1024 * 1024)
        .nest_limit(100)
        .build(&pattern)
        .map_err(|_| EngineError::invalid("The regular expression is not valid."))?;
    let started = Instant::now();
    let files = walk::files(root, WALK_FILES, Some(started + BUDGET));
    let mut hits: Vec<Value> = Vec::new();
    let mut scanned = 0usize;
    let mut truncated = false;
    'batches: for batch in files.chunks(BATCH) {
        let results = parallel_map(batch, |rel| {
            let bytes = read_text(&root.join(rel))?;
            let mut searcher = SearcherBuilder::new()
                .line_number(true)
                .line_terminator(LineTerminator::crlf())
                .binary_detection(BinaryDetection::none())
                .build();
            let mut sink = Collect { matcher: &matcher, hits: Vec::new(), cap: max_hits };
            let _ = searcher.search_slice(&matcher, &bytes, &mut sink);
            Some(sink.hits)
        });
        for (rel, found) in batch.iter().zip(results) {
            let Some(found) = found else { continue };
            scanned += 1;
            for h in found {
                hits.push(json!({ "path": rel, "line": h.line, "column": h.column, "length": h.length, "text": h.text }));
                if hits.len() >= max_hits {
                    truncated = true;
                    break 'batches;
                }
            }
        }
        if started.elapsed() > BUDGET {
            truncated = true;
            break;
        }
    }
    Ok(json!({ "hits": hits, "truncated": truncated, "files": scanned }))
}

// ---------------------------------------------------------------------------
// fs.mentions

async fn mentions(fs: Arc<Fs>, ctx: Ctx, a: MentionArgs) -> Result<Value> {
    path_arg(&a.path, true)?;
    let repo = fs.reader(&ctx, &a.repo_id).await?;
    let rel = a.path;
    blocking(move || {
        guard::existing(&repo.root, &rel)?;
        Ok(find_mentions(&repo.root, &rel))
    })
    .await
}

fn is_word(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// True when `name` stands alone in the line: no letter, digit or "_" next to it.
fn has_word(line: &str, name: &str) -> bool {
    let bytes = line.as_bytes();
    line.match_indices(name).any(|(at, _)| {
        let before = at.checked_sub(1).and_then(|i| bytes.get(i)).is_some_and(|b| is_word(*b));
        let after = bytes.get(at + name.len()).is_some_and(|b| is_word(*b));
        !before && !after
    })
}

/// The files that name a file: its file name as a word, or its path in the
/// project. For a file that no import links to. The file itself stays out.
fn find_mentions(root: &Path, path: &str) -> Value {
    let name = path.rsplit('/').next().unwrap_or(path);
    // A needle with fewer than 2 characters finds nothing useful.
    let by_name = (utf16_len(name) >= 2 && utf16_len(name) <= 200).then_some(name);
    let by_path = (path != name && utf16_len(path) >= 2 && utf16_len(path) <= 200).then_some(path);
    if by_name.is_none() && by_path.is_none() {
        return json!({ "hits": [], "truncated": false, "files": 0 });
    }
    let files = walk::files(root, WALK_FILES, Some(Instant::now() + BUDGET));
    let mut hits: Vec<Value> = Vec::new();
    let mut scanned = 0usize;
    'batches: for batch in files.chunks(BATCH) {
        let results = parallel_map(batch, |rel| {
            if rel == path {
                return None;
            }
            let bytes = read_text(&root.join(rel))?;
            let text = String::from_utf8_lossy(&bytes);
            let mut found: Vec<(usize, String)> = Vec::new();
            let any = by_name.is_some_and(|n| text.contains(n)) || by_path.is_some_and(|p| text.contains(p));
            if any {
                for (i, line) in text.split('\n').enumerate() {
                    let hit = by_name.is_some_and(|n| line.contains(n) && has_word(line, n)) || by_path.is_some_and(|p| line.contains(p));
                    if hit {
                        found.push((i + 1, cut_utf16(line.trim(), 240)));
                        if found.len() >= MENTION_HITS {
                            break;
                        }
                    }
                }
            }
            Some(found)
        });
        for (rel, found) in batch.iter().zip(results) {
            let Some(found) = found else { continue };
            scanned += 1;
            for (line, text) in found {
                hits.push(json!({ "path": rel, "line": line, "text": text }));
                if hits.len() >= MENTION_HITS {
                    break 'batches;
                }
            }
        }
    }
    let truncated = hits.len() >= MENTION_HITS;
    json!({ "hits": hits, "truncated": truncated, "files": scanned })
}

#[cfg(test)]
mod tests {
    use crate::testkit::Kit;
    use serde_json::json;

    fn code(r: Result<serde_json::Value, enigma_core::EngineError>) -> String {
        r.unwrap_err().code.to_owned()
    }

    #[tokio::test]
    async fn files_follow_the_gitignore() {
        let kit = Kit::new().await;
        kit.put(".gitignore", "*.log\nbuild-out/\n");
        kit.put("src/a.ts", b"a");
        kit.put("src/z.log", b"z");
        kit.put("build-out/x", b"x");
        kit.put("node_modules/p/i.js", b"i");
        kit.put(".env", b"A=1");
        kit.put(".git/HEAD", b"ref");
        let r = kit.call("fs.files", json!({ "repoId": kit.id() })).await.unwrap();
        assert_eq!(r["paths"], json!([".env", ".gitignore", "src/a.ts"]));
        assert_eq!(r["truncated"], false);
        let r = kit.call("fs.files", json!({ "repoId": kit.id(), "max": 2 })).await.unwrap();
        assert_eq!(r["paths"].as_array().unwrap().len(), 2);
        assert_eq!(r["truncated"], true);
        assert_eq!(code(kit.call("fs.files", json!({ "repoId": kit.id(), "max": 0 })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.files", json!({ "repoId": "r_nonenone" })).await), "E_NOT_FOUND");
    }

    #[tokio::test]
    async fn search_plain_and_regex_with_columns() {
        let kit = Kit::new().await;
        kit.put("a.txt", "one\nHello World\nhello again\n".as_bytes());
        kit.put("b.rs", "fn main() { let héllo = 1; }\r\nfoo\r\n".as_bytes());
        kit.put("bin.dat", [b'h', b'e', b'l', b'l', b'o', 0, 1]);
        kit.put(".env", b"SECRET=hello\n");
        kit.put("ignored.log", b"hello\n");
        kit.put(".gitignore", b"*.log\n");
        let id = kit.id();
        let r = kit.call("fs.search", json!({ "repoId": id, "query": "hello" })).await.unwrap();
        let hits = r["hits"].as_array().unwrap();
        let rows: Vec<(String, u64, u64, u64)> = hits
            .iter()
            .map(|h| (h["path"].as_str().unwrap().into(), h["line"].as_u64().unwrap(), h["column"].as_u64().unwrap(), h["length"].as_u64().unwrap()))
            .collect();
        // Case does not matter, a secret file is searched, an ignored and a binary file are not.
        assert_eq!(rows, [(".env".into(), 1, 8, 5), ("a.txt".into(), 2, 1, 5), ("a.txt".into(), 3, 1, 5)]);
        assert_eq!(hits[1]["text"], "Hello World");
        assert_eq!(r["truncated"], false);
        assert_eq!(r["files"], 4);
        // Case sensitive.
        let r = kit.call("fs.search", json!({ "repoId": id, "query": "hello", "caseSensitive": true })).await.unwrap();
        assert_eq!(r["hits"].as_array().unwrap().len(), 2);
        // A plain query is not a pattern.
        let r = kit.call("fs.search", json!({ "repoId": id, "query": "l+" })).await.unwrap();
        assert!(r["hits"].as_array().unwrap().is_empty());
        // A pattern; the column counts UTF-16 units; CRLF lines match at their end.
        let r = kit.call("fs.search", json!({ "repoId": id, "query": "h.llo", "regex": true })).await.unwrap();
        let h = &r["hits"].as_array().unwrap().iter().find(|h| h["path"] == "b.rs").unwrap().clone();
        assert_eq!(h["column"], 17);
        assert_eq!(h["length"], 5);
        let r = kit.call("fs.search", json!({ "repoId": id, "query": "^foo$", "regex": true })).await.unwrap();
        assert_eq!(r["hits"][0]["path"], "b.rs");
        assert_eq!(r["hits"][0]["line"], 2);
        assert_eq!(r["hits"][0]["text"], "foo");
    }

    #[tokio::test]
    async fn search_limits_and_refusals() {
        let kit = Kit::new().await;
        let many: String = (0..50).map(|i| format!("needle {i}\n")).collect();
        kit.put("m.txt", many.as_bytes());
        kit.put("n.txt", many.as_bytes());
        let id = kit.id();
        let r = kit.call("fs.search", json!({ "repoId": id, "query": "needle", "maxHits": 60 })).await.unwrap();
        assert_eq!(r["hits"].as_array().unwrap().len(), 60);
        assert_eq!(r["truncated"], true);
        assert_eq!(r["hits"][50]["path"], "n.txt");
        assert_eq!(code(kit.call("fs.search", json!({ "repoId": id, "query": "" })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.search", json!({ "repoId": id, "query": "x".repeat(201) })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.search", json!({ "repoId": id, "query": "x", "maxHits": 1001 })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.search", json!({ "repoId": id, "query": "(", "regex": true })).await), "E_INVALID");
        assert_eq!(code(kit.call("fs.search", json!({ "repoId": id, "query": "x", "bogus": 1 })).await), "E_INVALID");
    }

    #[tokio::test]
    async fn search_skips_large_files_and_links() {
        let kit = Kit::new().await;
        kit.put("big.txt", vec![b'a'; 1024 * 1024 + 1]);
        kit.put("ok.txt", vec![b'a'; 1024 * 1024]);
        let out = tempfile::tempdir().unwrap();
        std::fs::write(out.path().join("outside.txt"), "aaa").unwrap();
        std::os::unix::fs::symlink(out.path().join("outside.txt"), kit.path("link.txt")).unwrap();
        let r = kit.call("fs.search", json!({ "repoId": kit.id(), "query": "aaa" })).await.unwrap();
        let hits = r["hits"].as_array().unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0]["path"], "ok.txt");
        assert_eq!(hits[0]["text"].as_str().unwrap().len(), 400);
        assert_eq!(r["files"], 1);
    }

    #[tokio::test]
    async fn mentions_find_the_files_that_name_a_file() {
        let kit = Kit::new().await;
        kit.put("assets/logo.png", [0x89, b'P', b'N', b'G', 0]);
        kit.put("README.md", b"# App\n![logo](assets/logo.png)\nsee logo.png.bak\n");
        kit.put("src/page.html", b"<img src=\"../assets/logo.png\">\n<p>logo.png</p>\n");
        kit.put("src/other.txt", b"mylogo.png and logo_png\n");
        let r = kit.call("fs.mentions", json!({ "repoId": kit.id(), "path": "assets/logo.png" })).await.unwrap();
        let rows: Vec<(String, u64)> =
            r["hits"].as_array().unwrap().iter().map(|h| (h["path"].as_str().unwrap().into(), h["line"].as_u64().unwrap())).collect();
        assert_eq!(rows, [("README.md".into(), 2), ("README.md".into(), 3), ("src/page.html".into(), 1), ("src/page.html".into(), 2)]);
        assert_eq!(r["hits"][0]["text"], "![logo](assets/logo.png)");
        assert_eq!(r["truncated"], false);
        assert_eq!(code(kit.call("fs.mentions", json!({ "repoId": kit.id(), "path": "nope.png" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("fs.mentions", json!({ "repoId": kit.id(), "path": "../x" })).await), "E_PATH");
    }
}
