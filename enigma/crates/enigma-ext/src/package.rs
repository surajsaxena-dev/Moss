//! The manifest of an extension (`package.json`), and what the extension gives to Moss.
//!
//! An extension has two kinds of parts. Some are only data: color themes, file icons, snippets, the
//! settings and the commands that it names. The others need its code, which runs in Node.js
//! (`main`). `Parts` tells the two apart, so the store can say what an extension does before you
//! install it.

use crate::jsonc;
use enigma_core::{EngineError, Result};
use serde::Serialize;
use serde_json::Value;
use std::path::{Component, Path, PathBuf};

/// The most that Moss reads from one file of an extension.
pub const MAX_FILE: u64 = 8 * 1024 * 1024;

/// "publisher.name", in the letters that Open VSX allows.
pub fn check_id(id: &str) -> Result<(&str, &str)> {
    let part = |p: &str, more: &[u8]| {
        !p.is_empty()
            && p.len() <= 128
            && p.as_bytes()[0] != b'.'
            && p.bytes().all(|b| b.is_ascii_alphanumeric() || more.contains(&b))
    };
    match id.split_once('.') {
        Some((ns, name)) if part(ns, b"-_+$~") && part(name, b"-_.+$~") && !name.contains("..") => Ok((ns, name)),
        _ => Err(EngineError::invalid("The id of an extension is \"publisher.name\".")),
    }
}

/// A version is one part of a path: letters, digits and a few signs.
pub fn check_version(version: &str) -> Result<()> {
    let ok = !version.is_empty()
        && version.len() <= 64
        && version.as_bytes()[0].is_ascii_alphanumeric()
        && version.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.+".contains(&b))
        && !version.contains("..");
    if ok { Ok(()) } else { Err(EngineError::invalid("The version of the extension is wrong.")) }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThemePart {
    pub label: String,
    pub dark: bool,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IconPart {
    pub id: String,
    pub label: String,
    pub path: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SnippetPart {
    pub language: String,
    pub path: String,
}

/// The colors of the code of a language: a TextMate grammar.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GrammarPart {
    pub language: String,
    pub scope: String,
    pub path: String,
    /// The files of the language, in small letters: ".csv", "go.mod".
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct CommandPart {
    pub command: String,
    pub title: String,
}

/// A debugger, as launch.json names it, and the languages whose files can have its breakpoints.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DebuggerPart {
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    pub languages: Vec<String>,
}

/// A kind of notebook, and the names of its files: "*.restbook".
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NotebookPart {
    #[serde(rename = "type")]
    pub kind: String,
    pub label: String,
    pub files: Vec<String>,
    /// It opens its files only when you choose it.
    pub option: bool,
}

/// A renderer draws outputs of notebooks: the kinds (MIME types) that it knows.
#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RendererPart {
    pub id: String,
    pub kinds: Vec<String>,
}

/// The extension with the keys of Vim.
const VIM: &str = "vscodevim.vim";

/// What an extension gives.
#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Parts {
    pub themes: Vec<ThemePart>,
    pub icon_themes: Vec<IconPart>,
    pub snippets: Vec<SnippetPart>,
    pub grammars: Vec<GrammarPart>,
    pub commands: Vec<CommandPart>,
    /// The ids of the languages that it names.
    pub languages: Vec<String>,
    pub settings: usize,
    pub debuggers: Vec<DebuggerPart>,
    pub notebooks: Vec<NotebookPart>,
    pub renderers: Vec<RendererPart>,
    pub views: usize,
    /// It has code that runs in Node.js.
    pub runs_code: bool,
    /// It gives the keys of Vim. The editor of Moss has them itself, so its code does not run.
    pub vim_keys: bool,
    /// The file of that code, from the folder of the extension.
    pub main: Option<String>,
    /// When its code starts: "onLanguage:vue", "*".
    pub activation: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Package {
    /// "publisher.name"
    pub id: String,
    pub version: String,
    pub name: String,
    pub description: String,
    pub publisher: String,
    pub icon: Option<String>,
    pub parts: Parts,
}

fn text(v: &Value) -> String {
    v.as_str().unwrap_or("").chars().take(400).collect()
}

/// A name that Moss uses as it is: one that is empty or very long counts as none.
fn short_name(v: &Value) -> Option<&str> {
    v.as_str().filter(|s| !s.is_empty() && s.len() <= 200)
}

/// A text of the manifest. "%key%" is a key of package.nls.json.
pub(crate) fn said(v: &Value, nls: &Value) -> String {
    let t = text(v);
    let Some(key) = t.strip_prefix('%').and_then(|t| t.strip_suffix('%')) else { return t };
    match &nls[key] {
        Value::String(s) => s.chars().take(400).collect(),
        Value::Object(o) => o.get("message").map(text).unwrap_or_default(),
        _ => String::new(),
    }
}

/// A list of a contribution: one entry may stand without a list.
pub(crate) fn all(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().map(Vec::as_slice).unwrap_or(std::slice::from_ref(v)).iter().filter(|v| v.is_object())
}

/// Read a manifest. `nls` has its texts, or null.
pub fn read(manifest: &Value, nls: &Value) -> Result<Package> {
    let publisher = text(&manifest["publisher"]);
    let short = text(&manifest["name"]);
    let id = format!("{publisher}.{short}");
    check_id(&id)?;
    let version = text(&manifest["version"]);
    check_version(&version)?;
    let c = &manifest["contributes"];
    let main = manifest["main"].as_str().filter(|m| !m.is_empty()).map(str::to_owned);
    let vim_keys = id.eq_ignore_ascii_case(VIM);
    let parts = Parts {
        themes: all(&c["themes"])
            .filter(|t| t["path"].is_string())
            .map(|t| ThemePart {
                label: Some(said(&t["label"], nls)).filter(|l| !l.is_empty()).unwrap_or_else(|| text(&t["path"])),
                dark: matches!(t["uiTheme"].as_str(), Some("vs-dark" | "hc-black")),
                path: text(&t["path"]),
            })
            .collect(),
        icon_themes: all(&c["iconThemes"])
            .filter(|t| t["path"].is_string() && t["id"].is_string())
            .map(|t| IconPart { id: text(&t["id"]), label: said(&t["label"], nls), path: text(&t["path"]) })
            .collect(),
        snippets: all(&c["snippets"])
            .filter(|t| t["path"].is_string())
            .map(|t| SnippetPart { language: text(&t["language"]), path: text(&t["path"]) })
            .collect(),
        // A grammar that goes into the ones of other languages ("injectTo") has no language of its own.
        grammars: all(&c["grammars"])
            .filter(|g| g["path"].is_string() && g["scopeName"].is_string() && g["injectTo"].is_null())
            .filter_map(|g| {
                let language = g["language"].as_str()?;
                let files = all(&c["languages"])
                    .filter(|l| l["id"] == language)
                    .flat_map(|l| ["extensions", "filenames"].into_iter().flat_map(|k| l[k].as_array().into_iter().flatten()))
                    .filter_map(|f| f.as_str().filter(|f| f.len() > 1).map(str::to_lowercase))
                    .collect::<Vec<_>>();
                Some(GrammarPart { language: language.to_owned(), scope: text(&g["scopeName"]), path: text(&g["path"]), files })
            })
            .filter(|g| !g.files.is_empty())
            .collect(),
        commands: all(&c["commands"])
            .filter(|t| t["command"].is_string())
            .map(|t| {
                let (category, title) = (said(&t["category"], nls), said(&t["title"], nls));
                CommandPart {
                    command: text(&t["command"]),
                    title: if category.is_empty() || title.is_empty() { title } else { format!("{category}: {title}") },
                }
            })
            .collect(),
        languages: all(&c["languages"]).filter_map(|l| l["id"].as_str().map(str::to_owned)).collect(),
        settings: all(&c["configuration"]).map(|s| s["properties"].as_object().map_or(0, |p| p.len())).sum(),
        debuggers: all(&c["debuggers"])
            .filter_map(|d| {
                let kind = d["type"].as_str().filter(|k| !k.is_empty() && k.len() <= 100)?;
                let named = d["languages"].as_array().into_iter().flatten().filter_map(Value::as_str);
                let marks = all(&c["breakpoints"]).filter_map(|b| b["language"].as_str());
                let mut languages: Vec<String> = named.chain(marks).map(str::to_owned).collect();
                languages.sort();
                languages.dedup();
                let label = Some(said(&d["label"], nls)).filter(|l| !l.is_empty()).unwrap_or_else(|| kind.to_owned());
                Some(DebuggerPart { kind: kind.to_owned(), label, languages })
            })
            .collect(),
        notebooks: all(&c["notebooks"])
            .filter_map(|n| {
                let kind = short_name(&n["type"])?;
                let files = all(&n["selector"]).filter_map(|s| short_name(&s["filenamePattern"])).map(str::to_owned).collect();
                let label = Some(said(&n["displayName"], nls)).filter(|l| !l.is_empty()).unwrap_or_else(|| kind.to_owned());
                Some(NotebookPart { kind: kind.to_owned(), label, files, option: n["priority"] == "option" })
            })
            .collect(),
        // One that only adds to a renderer of VS Code has an object here, and draws nothing itself.
        renderers: all(&c["notebookRenderer"])
            .filter(|r| r["entrypoint"].is_string())
            .filter_map(|r| {
                let kinds = r["mimeTypes"].as_array()?.iter().filter_map(short_name).map(str::to_owned).collect();
                Some(RendererPart { id: short_name(&r["id"])?.to_owned(), kinds })
            })
            .collect(),
        views: c["views"].as_object().map_or(0, |v| v.values().map(|l| l.as_array().map_or(0, Vec::len)).sum()),
        runs_code: main.is_some() && !vim_keys,
        vim_keys,
        main,
        activation: manifest["activationEvents"]
            .as_array()
            .map(|l| l.iter().filter_map(|e| e.as_str().map(str::to_owned)).collect())
            .unwrap_or_default(),
    };
    let name = Some(said(&manifest["displayName"], nls)).filter(|n| !n.is_empty()).unwrap_or(short);
    Ok(Package {
        id,
        version,
        name,
        description: said(&manifest["description"], nls),
        publisher,
        icon: manifest["icon"].as_str().map(str::to_owned),
        parts,
    })
}

/// Read a file of an extension. The path stays in the folder, also through a link.
pub fn file_in(dir: &Path, path: &str, max: u64) -> Result<Vec<u8>> {
    let gone = || EngineError::not_found("The extension does not have this file.");
    let rel = Path::new(path);
    if rel.components().any(|c| matches!(c, Component::ParentDir | Component::RootDir | Component::Prefix(_))) {
        // "./themes/../a.json" is a path of some themes: it counts from the folder, as text.
        let mut clean = PathBuf::new();
        for c in rel.components() {
            match c {
                Component::Normal(p) => clean.push(p),
                Component::CurDir => {}
                Component::ParentDir if clean.pop() => {}
                _ => return Err(gone()),
            }
        }
        return file_in(dir, &clean.to_string_lossy(), max);
    }
    let base = dir.canonicalize().map_err(|_| gone())?;
    let full = base.join(rel).canonicalize().map_err(|_| gone())?;
    let meta = std::fs::metadata(&full).map_err(|_| gone())?;
    if !full.starts_with(&base) || !meta.is_file() {
        return Err(gone());
    }
    if meta.len() > max {
        return Err(EngineError::limit("The file of the extension is too large for Moss."));
    }
    std::fs::read(&full).map_err(|_| gone())
}

pub fn json_in(dir: &Path, path: &str) -> Result<Value> {
    jsonc::parse(&String::from_utf8_lossy(&file_in(dir, path, MAX_FILE)?))
}

/// The manifest of the extension in a folder, with its texts.
pub fn read_dir(dir: &Path) -> Result<Package> {
    let manifest = json_in(dir, "package.json")?;
    read(&manifest, &json_in(dir, "package.nls.json").unwrap_or(Value::Null))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_id_and_a_version_are_plain_parts_of_a_path() {
        assert_eq!(check_id("esbenp.prettier-vscode").unwrap(), ("esbenp", "prettier-vscode"));
        assert_eq!(check_id("a.b.c").unwrap(), ("a", "b.c"));
        for bad in ["", "a", "a.", ".b", "../x.y", "a./etc", "a.b/../c", "a.b..c", "a b.c"] {
            assert!(check_id(bad).is_err(), "{bad}");
        }
        assert!(check_version("12.4.0-next+1").is_ok());
        for bad in ["", "..", "1/2", "1..2", ".1"] {
            assert!(check_version(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn the_parts_of_a_manifest() {
        let manifest = json!({
            "publisher": "acme", "name": "tint", "version": "1.2.0", "displayName": "%name%", "main": "./out/main.js",
            "activationEvents": ["onLanguage:vue"],
            "contributes": {
                "themes": [{ "label": "Night", "uiTheme": "vs-dark", "path": "./t.json" }, { "uiTheme": "vs", "path": "d.json" }],
                "iconThemes": [{ "id": "i", "label": "Icons", "path": "i.json" }],
                "snippets": [{ "language": "vue", "path": "s.json" }, { "language": "no path" }],
                "languages": [{ "id": "log", "extensions": [".LOG"] }, { "id": "log", "filenames": ["Logs"] }, { "id": "none" }],
                "grammars": [
                    { "language": "log", "scopeName": "text.log", "path": "./log.json" },
                    { "language": "none", "scopeName": "text.none", "path": "./none.json" },
                    { "scopeName": "log.in.md", "path": "./in.json", "injectTo": ["text.html.markdown"] }
                ],
                "commands": [{ "command": "a.b", "title": "%go%", "category": "Tint" }],
                "configuration": { "properties": { "a": {}, "b": {} } },
                "views": { "explorer": [{ "id": "x" }] },
                "debuggers": [{ "type": "log", "label": "%name%", "languages": ["log"] }, { "label": "no type" }],
                "breakpoints": [{ "language": "vue" }, { "language": "log" }],
                "notebooks": [{ "type": "log-book", "displayName": "%name%", "selector": [{ "filenamePattern": "*.logbook" }] }, { "type": "md", "priority": "option" }, { "displayName": "no type" }],
                "notebookRenderer": [
                    { "id": "draw", "entrypoint": "./d.js", "mimeTypes": ["x/log"] },
                    { "id": "more", "entrypoint": { "extends": "vscode.markdown-it-renderer", "path": "./m.js" }, "mimeTypes": ["text/x"] }
                ]
            }
        });
        let p = read(&manifest, &json!({ "name": "Tint", "go": { "message": "Go" } })).unwrap();
        assert_eq!((p.id.as_str(), p.name.as_str()), ("acme.tint", "Tint"));
        assert_eq!(p.parts.themes[0], ThemePart { label: "Night".into(), dark: true, path: "./t.json".into() });
        assert_eq!(p.parts.themes[1].label, "d.json");
        assert_eq!(p.parts.commands[0].title, "Tint: Go");
        assert_eq!(
            p.parts.grammars,
            [GrammarPart { language: "log".into(), scope: "text.log".into(), path: "./log.json".into(), files: vec![".log".into(), "logs".into()] }]
        );
        assert_eq!((p.parts.snippets.len(), p.parts.settings, p.parts.views), (1, 2, 1));
        assert_eq!(p.parts.debuggers, [DebuggerPart { kind: "log".into(), label: "Tint".into(), languages: vec!["log".into(), "vue".into()] }]);
        assert_eq!(
            p.parts.notebooks,
            [
                NotebookPart { kind: "log-book".into(), label: "Tint".into(), files: vec!["*.logbook".into()], option: false },
                NotebookPart { kind: "md".into(), label: "md".into(), files: vec![], option: true },
            ]
        );
        assert_eq!(p.parts.renderers, [RendererPart { id: "draw".into(), kinds: vec!["x/log".into()] }]);
        assert!(p.parts.runs_code && !p.parts.vim_keys);
        let vim = json!({ "publisher": "vscodevim", "name": "vim", "version": "1.0.0", "main": "./main.js" });
        let parts = read(&vim, &Value::Null).unwrap().parts;
        assert!(parts.vim_keys && !parts.runs_code, "Moss has the keys of Vim itself");
        assert!(read(&json!({ "publisher": "a/b", "name": "c", "version": "1" }), &Value::Null).is_err());
    }

    #[test]
    fn a_file_stays_in_the_folder() {
        let dir = tempfile::tempdir().unwrap();
        let ext = dir.path().join("ext");
        std::fs::create_dir_all(ext.join("themes")).unwrap();
        std::fs::write(ext.join("a.json"), "{}").unwrap();
        std::fs::write(dir.path().join("secret"), "no").unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret"), ext.join("link")).unwrap();
        assert_eq!(file_in(&ext, "./a.json", 10).unwrap(), b"{}");
        assert_eq!(file_in(&ext, "./themes/../a.json", 10).unwrap(), b"{}");
        for bad in ["../secret", "/etc/hosts", "link", "themes", "themes/../../secret"] {
            assert!(file_in(&ext, bad, 10).is_err(), "{bad}");
        }
        assert!(file_in(&ext, "a.json", 1).is_err());
    }
}
