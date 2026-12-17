//! Paths and file URLs. The screens speak in paths of the project, the servers
//! in file URLs. This module changes the one into the other in each message:
//!
//! - `file_url`: a file on the disk to a URL, for the server.
//! - `Mapper::map_uris`: each URL of an answer to a path of the project. A
//!   place outside the project has no path, only its file name. The keys of the
//!   "changes" of a workspace edit are URLs too: a change of a file outside
//!   the project goes away.
//! - `Mapper::unmap_paths`: the reverse, for the items that a screen sends back.
//!
//! Only Enigma writes the keys of a place ("path", "external" and the others
//! of `OWN_KEYS`). A key of the server with such a name gets the prefix "lsp:",
//! so a server cannot name a path that `place` did not check.

use enigma_core::{EngineError, Result};
use serde_json::{Map, Value};
use std::path::{Component, Path, PathBuf};

/// The keys of a place that `map_uris` writes.
const OWN_KEYS: [&str; 6] = ["path", "external", "targetPath", "targetExternal", "oldPath", "newPath"];

/// The keys of the server that hold a file URL.
const URI_KEYS: [&str; 4] = ["uri", "targetUri", "oldUri", "newUri"];

/// How deep `map_uris` and `unmap_paths` go. What lies deeper becomes null, so no URL of the server stays in it.
const MAX_DEPTH: usize = 30;
/// The most items of a list that stay in an answer.
const MAX_ITEMS: usize = 2000;

/// A key of the server: one of `OWN_KEYS` (or one with the prefix already) gets the prefix "lsp:".
pub fn own_key(k: &str) -> String {
    if OWN_KEYS.contains(&k) || k.starts_with("lsp:") { format!("lsp:{k}") } else { k.to_owned() }
}

/// The reverse of `own_key`, for the items that go back to the server.
pub fn server_key(k: &str) -> &str {
    k.strip_prefix("lsp:").unwrap_or(k)
}

/// A file on the disk as a file URL: "file:///Users/me/a%20b.ts".
pub fn file_url(path: &Path) -> String {
    use std::os::unix::ffi::OsStrExt;
    let mut out = String::from("file://");
    let bytes = path.as_os_str().as_bytes();
    if bytes.first() != Some(&b'/') {
        out.push('/');
    }
    for &b in bytes {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' => out.push(b as char),
            b'-' | b'.' | b'_' | b'~' | b'/' | b'!' | b'$' | b'&' | b'\'' | b'(' | b')' | b'*' | b'+' | b','
            | b':' | b';' | b'=' | b'@' | b'[' | b']' => out.push(b as char),
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// The path on the disk of a file URL, or None for a URL that is not a plain local file.
pub fn url_to_path(uri: &str) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStringExt;
    let lower_head: String = uri.chars().take(7).collect::<String>().to_ascii_lowercase();
    let rest = if lower_head == "file://" {
        let after = &uri[7..];
        // The authority: empty, or this computer.
        let slash = after.find('/')?;
        let host = &after[..slash];
        if !(host.is_empty() || host.eq_ignore_ascii_case("localhost")) {
            return None;
        }
        &after[slash..]
    } else if uri.get(..6).is_some_and(|head| head.eq_ignore_ascii_case("file:/")) {
        &uri[5..]
    } else {
        return None;
    };
    let rest = rest.split(['?', '#']).next().unwrap_or("");
    // An encoded "/" does not name a file of this computer.
    if rest.to_ascii_lowercase().contains("%2f") {
        return None;
    }
    let decoded = percent_decode(rest)?;
    if decoded.contains(&0) {
        return None;
    }
    // Take out the "." and ".." parts as the parser of URLs does. A ".." never leaves the root.
    let mut parts: Vec<&[u8]> = Vec::new();
    for part in decoded.split(|b| *b == b'/') {
        match part {
            b"" | b"." => {}
            b".." => {
                parts.pop();
            }
            p => parts.push(p),
        }
    }
    let mut out = vec![b'/'];
    out.extend(parts.join(&b'/'));
    Some(PathBuf::from(std::ffi::OsString::from_vec(out)))
}

fn percent_decode(text: &str) -> Option<Vec<u8>> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let hex = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    // Node's decodeURIComponent refuses text that is not UTF-8, and so does this.
    std::str::from_utf8(&out).ok()?;
    Some(out)
}

/// A path of the project from the screens: no ".." part and no absolute path. Empty and "." parts go.
pub fn clean_relative(path: &str) -> Result<String> {
    if path.contains('\0') {
        return Err(EngineError::path("The path has a NUL byte."));
    }
    if path.len() > 4096 {
        return Err(EngineError::path("The path is too long."));
    }
    if path.starts_with('/') || path.starts_with('\\') {
        return Err(EngineError::path("The path must be relative to the root of the project."));
    }
    let mut parts = Vec::new();
    for part in path.split(['/', '\\']) {
        match part {
            "" | "." => {}
            ".." => return Err(EngineError::path("The path must not use \"..\".")),
            p => parts.push(p),
        }
    }
    Ok(parts.join("/"))
}

/// Where a file URL of a server is, for the screens.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    /// The path in the project, or None.
    pub path: Option<String>,
    /// The file name of a place outside the project, or None.
    pub external: Option<String>,
}

/// Changes the file URLs of one project.
pub struct Mapper<'a> {
    pub root: &'a Path,
}

impl Mapper<'_> {
    pub fn uri_of(&self, rel: &str) -> String {
        file_url(&self.root.join(rel))
    }

    /// A path of the project for a file URL, or the file name of a place outside the project.
    pub fn place(&self, uri: &str) -> Place {
        let Some(abs) = url_to_path(uri) else {
            return Place { path: None, external: Some(uri.chars().take(80).collect()) };
        };
        if let Ok(rel) = abs.strip_prefix(self.root)
            && rel.components().next().is_some()
            && rel.components().all(|c| matches!(c, Component::Normal(_)))
            && let Some(text) = rel.to_str()
        {
            return Place { path: Some(text.to_owned()), external: None };
        }
        let name = abs.file_name().and_then(|n| n.to_str()).unwrap_or("").to_owned();
        Place { path: None, external: Some(name) }
    }

    /// Change each file URL in an answer to a path of the project.
    pub fn map_uris(&self, value: Value) -> Value {
        self.map_at(value, 0)
    }

    fn map_at(&self, value: Value, depth: usize) -> Value {
        if depth > MAX_DEPTH {
            return Value::Null;
        }
        match value {
            Value::Array(items) => {
                Value::Array(items.into_iter().take(MAX_ITEMS).map(|v| self.map_at(v, depth + 1)).collect())
            }
            Value::Object(object) => {
                let mut out = Map::new();
                for (k, v) in object {
                    match (k.as_str(), v) {
                        ("uri", Value::String(uri)) => {
                            let place = self.place(&uri);
                            out.insert("path".into(), opt(place.path));
                            out.insert("external".into(), opt(place.external));
                        }
                        ("targetUri", Value::String(uri)) => {
                            let place = self.place(&uri);
                            out.insert("targetPath".into(), opt(place.path));
                            out.insert("targetExternal".into(), opt(place.external));
                        }
                        ("oldUri", Value::String(uri)) => {
                            out.insert("oldPath".into(), opt(self.place(&uri).path));
                        }
                        ("newUri", Value::String(uri)) => {
                            out.insert("newPath".into(), opt(self.place(&uri).path));
                        }
                        ("changes", Value::Object(changes)) => {
                            let mut mapped = Map::new();
                            for (uri, edits) in changes {
                                if let Some(path) = self.place(&uri).path {
                                    mapped.insert(path, self.map_at(edits, depth + 1));
                                }
                            }
                            out.insert("changes".into(), Value::Object(mapped));
                        }
                        (_, v) => {
                            out.insert(own_key(&k), self.map_at(v, depth + 1));
                        }
                    }
                }
                Value::Object(out)
            }
            other => other,
        }
    }

    /// The reverse of `map_uris`, for the items that a screen sends back (a code action to
    /// resolve, an item of the call hierarchy): each path of the project becomes a file URL again.
    /// A place outside the project has no full path, so it stays as it is.
    pub fn unmap_paths(&self, value: Value) -> Result<Value> {
        self.unmap_at(value, 0)
    }

    fn unmap_at(&self, value: Value, depth: usize) -> Result<Value> {
        if depth > MAX_DEPTH {
            return Ok(Value::Null);
        }
        match value {
            Value::Array(items) => Ok(Value::Array(
                items.into_iter().take(MAX_ITEMS).map(|v| self.unmap_at(v, depth + 1)).collect::<Result<_>>()?,
            )),
            Value::Object(object) => {
                let outside = object.contains_key("external") || object.contains_key("targetExternal");
                let mut out = Map::new();
                for (k, v) in object {
                    match (k.as_str(), v) {
                        // A URL that the screen made up: Enigma wrote no such key, so it goes.
                        (key, _) if URI_KEYS.contains(&key) => {}
                        ("path", Value::String(p)) if outside => {
                            out.insert("uri".into(), Value::String(self.uri_of(&clean_relative(&p)?)));
                        }
                        ("targetPath", Value::String(p)) if outside => {
                            out.insert("targetUri".into(), Value::String(self.uri_of(&clean_relative(&p)?)));
                        }
                        // Dropped: the server only knows file URLs.
                        ("external" | "targetExternal", _) => {}
                        (_, v) => {
                            out.insert(server_key(&k).to_owned(), self.unmap_at(v, depth + 1)?);
                        }
                    }
                }
                Ok(Value::Object(out))
            }
            other => Ok(other),
        }
    }
}

fn opt(value: Option<String>) -> Value {
    value.map_or(Value::Null, Value::String)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn mapper() -> Mapper<'static> {
        Mapper { root: Path::new("/Users/me/shop") }
    }

    #[test]
    fn urls_both_ways() {
        let url = file_url(Path::new("/Users/me/shop/a b/ü#1%.ts"));
        assert_eq!(url, "file:///Users/me/shop/a%20b/%C3%BC%231%25.ts");
        assert_eq!(url_to_path(&url).unwrap(), Path::new("/Users/me/shop/a b/ü#1%.ts"));
        assert_eq!(url_to_path("file://localhost/etc/hosts").unwrap(), Path::new("/etc/hosts"));
        assert_eq!(url_to_path("file:/etc/hosts").unwrap(), Path::new("/etc/hosts"));
        assert_eq!(url_to_path("FILE:///etc/hosts?x#y").unwrap(), Path::new("/etc/hosts"));
        // A text that is cut in the middle of a letter is not a URL, and it does not stop Enigma.
        assert!(url_to_path("abcdeé").is_none() && url_to_path("fil\u{e9}:/x").is_none() && url_to_path("é").is_none());
        for bad in ["http://x/a", "file://other-host/a", "file:///a%2Fb", "file:///a%zz", "file:///a%00", "file:///%FF", "x", ""] {
            assert!(url_to_path(bad).is_none(), "{bad}");
        }
    }

    #[test]
    fn dot_parts_cannot_leave_the_project() {
        let m = mapper();
        for uri in [
            "file:///Users/me/shop/../.ssh/id",
            "file:///Users/me/shop/%2e%2e/x",
            "file:///Users/me/shop/a/../../etc/passwd",
        ] {
            let place = m.place(uri);
            assert_eq!(place.path, None, "{uri}");
        }
        assert_eq!(m.place("file:///Users/me/shop/a/../b.ts").path.as_deref(), Some("b.ts"));
        assert_eq!(m.place("file:///Users/me/shop/./src/a.ts").path.as_deref(), Some("src/a.ts"));
    }

    #[test]
    fn places() {
        let m = mapper();
        assert_eq!(m.place("file:///Users/me/shop/src/a.ts"), Place { path: Some("src/a.ts".into()), external: None });
        assert_eq!(m.place("file:///Users/me/shop"), Place { path: None, external: Some("shop".into()) });
        assert_eq!(m.place("file:///Users/me/shop2/a.ts").path, None);
        assert_eq!(m.place("file:///usr/lib/x.d.ts").external.as_deref(), Some("x.d.ts"));
        assert_eq!(m.place("untitled:Untitled-1").external.as_deref(), Some("untitled:Untitled-1"));
        assert_eq!(m.place("file://elsewhere/a/b.ts").external.as_deref(), Some("file://elsewhere/a/b.ts"));
    }

    #[test]
    fn answers_get_paths_and_no_urls() {
        let m = mapper();
        let answer = json!([
            { "uri": "file:///Users/me/shop/other.fake", "range": { "start": { "line": 1, "character": 0 } } },
            { "targetUri": "file:///usr/lib/types/outside.d.fake", "targetRange": {} },
            // A server that names a path itself: Enigma must not take it as a checked path.
            { "uri": "file:///usr/lib/types/x.fake", "path": "../../etc/passwd" },
            { "oldUri": "file:///Users/me/shop/A.java", "newUri": "file:///tmp/B.java", "kind": "rename" },
            { "lsp:path": "kept" },
        ]);
        let out = m.map_uris(answer);
        assert_eq!(out[0]["path"], "other.fake");
        assert_eq!(out[0]["external"], Value::Null);
        assert!(out[0].get("uri").is_none());
        assert_eq!((out[1]["targetPath"].clone(), out[1]["targetExternal"].clone()), (Value::Null, json!("outside.d.fake")));
        assert_eq!(out[2]["path"], Value::Null);
        assert_eq!(out[2]["external"], "x.fake");
        assert_eq!(out[2]["lsp:path"], "../../etc/passwd");
        assert_eq!((out[3]["oldPath"].clone(), out[3]["newPath"].clone()), (json!("A.java"), Value::Null));
        assert_eq!(out[4]["lsp:lsp:path"], "kept");
        assert!(!out.to_string().contains("/Users/me"));
    }

    #[test]
    fn workspace_edits() {
        let m = mapper();
        let edit = json!({
            "changes": {
                "file:///Users/me/shop/a.ts": [{ "newText": "x" }],
                "file:///etc/hosts": [{ "newText": "evil" }],
                "file:///Users/me/shop/../outside.ts": [{ "newText": "evil" }],
            },
            "documentChanges": [
                { "textDocument": { "uri": "file:///Users/me/shop/b.ts", "version": 1 }, "edits": [] },
                { "textDocument": { "uri": "file:///etc/hosts", "version": null }, "edits": [] },
            ],
        });
        let out = m.map_uris(edit);
        assert_eq!(out["changes"].as_object().unwrap().keys().collect::<Vec<_>>(), vec!["a.ts"]);
        assert_eq!(out["documentChanges"][0]["textDocument"]["path"], "b.ts");
        assert_eq!(out["documentChanges"][1]["textDocument"]["path"], Value::Null);
        assert!(!out.to_string().contains("evil"));
    }

    #[test]
    fn deep_and_long_answers_are_cut() {
        let m = mapper();
        let mut deep = json!({ "uri": "file:///etc/hosts" });
        for _ in 0..40 {
            deep = json!({ "x": deep });
        }
        assert!(!m.map_uris(deep).to_string().contains("hosts"));
        let long = Value::Array((0..3000).map(|i| json!(i)).collect());
        assert_eq!(m.map_uris(long).as_array().unwrap().len(), MAX_ITEMS);
    }

    #[test]
    fn items_go_back_with_urls() {
        let m = mapper();
        let answer = m.map_uris(json!({
            "name": "run",
            "uri": "file:///Users/me/shop/src/a.ts",
            "data": { "uri": "file:///Users/me/shop/src/b.ts", "n": 1 },
            "path": "mine",
        }));
        let back = m.unmap_paths(answer).unwrap();
        assert_eq!(back["uri"], "file:///Users/me/shop/src/a.ts");
        assert_eq!(back["data"]["uri"], "file:///Users/me/shop/src/b.ts");
        assert_eq!(back["path"], "mine");
        assert!(back.get("external").is_none() && back.get("lsp:path").is_none());
        // A place outside the project has no full path, so it stays without a URL.
        let outside = m.map_uris(json!({ "uri": "file:///etc/hosts" }));
        let back = m.unmap_paths(outside).unwrap();
        assert!(back.get("uri").is_none());
    }

    #[test]
    fn a_screen_cannot_make_a_url_or_leave_the_project() {
        let m = mapper();
        let sneaky = json!({ "uri": "file:///etc/passwd", "targetUri": "file:///etc/hosts", "n": 1 });
        assert_eq!(m.unmap_paths(sneaky).unwrap(), json!({ "n": 1 }));
        for bad in ["../etc", "/etc/passwd", "a/../../b", "a\u{0}b"] {
            let item = json!({ "path": bad, "external": null });
            assert_eq!(m.unmap_paths(item).unwrap_err().code, "E_PATH", "{bad}");
        }
        assert_eq!(clean_relative("a//b/./c").unwrap(), "a/b/c");
    }
}
