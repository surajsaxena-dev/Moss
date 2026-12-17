//! The parts of an extension that are only data, as the screens use them: a color theme, the icons
//! of files, the grammar of a language, and snippets.

use crate::gallery::picture;
use crate::jsonc;
use crate::package::{MAX_FILE, all, file_in, json_in, said};
use crate::shelf::Installed;
use enigma_core::{EngineError, Result};
use serde_json::{Map, Value, json};
use std::path::Path;

const MAX_SNIPPETS: usize = 5000;
const MAX_ICONS: usize = 400;

/// A color theme with the themes that it includes: `{ type, colors, tokenColors }`.
pub fn theme(i: &Installed, path: &str) -> Result<Value> {
    let part = i.package.parts.themes.iter().find(|t| t.path == path).ok_or_else(|| EngineError::not_found("The extension has no such theme."))?;
    let mut colors = Map::new();
    let mut tokens = Vec::new();
    let mut semantic = Map::new();
    let mut at = path.to_owned();
    // The theme first, then what it includes: a color that is there already stays.
    for _ in 0..6 {
        let file = json_in(&i.dir, &at)?;
        for (from, to) in [("colors", &mut colors), ("semanticTokenColors", &mut semantic)] {
            for (k, v) in file[from].as_object().into_iter().flatten() {
                to.entry(k.clone()).or_insert_with(|| v.clone());
            }
        }
        // A later rule wins in a theme, so the rules of an included theme come before.
        if let Some(rules) = file["tokenColors"].as_array() {
            tokens.splice(0..0, rules.iter().cloned());
        }
        let Some(next) = file["include"].as_str() else { break };
        let base = Path::new(&at).parent().unwrap_or(Path::new(""));
        at = base.join(next).to_string_lossy().into_owned();
    }
    Ok(json!({ "label": part.label, "dark": part.dark, "colors": colors, "tokenColors": tokens, "semantic": semantic }))
}

/// The map of an icon theme. The pictures come with `icon_files`.
pub fn icons(i: &Installed, id: &str) -> Result<Value> {
    let part = i.package.parts.icon_themes.iter().find(|t| t.id == id).ok_or_else(|| EngineError::not_found("The extension has no such icons."))?;
    let file = json_in(&i.dir, &part.path)?;
    let base = Path::new(&part.path).parent().unwrap_or(Path::new("")).to_path_buf();
    let mut paths = Map::new();
    for (key, def) in file["iconDefinitions"].as_object().into_iter().flatten() {
        if let Some(p) = def["iconPath"].as_str() {
            paths.insert(key.clone(), json!(base.join(p).to_string_lossy()));
        }
    }
    if paths.is_empty() {
        return Err(EngineError::unavailable("These icons are a font. Moss shows icons that are pictures."));
    }
    let keep = ["file", "folder", "folderExpanded", "fileExtensions", "fileNames", "folderNames", "folderNamesExpanded", "languageIds"];
    let mut out = Map::new();
    for k in keep {
        out.insert(k.into(), file[k].clone());
        out.insert(format!("light.{k}"), file["light"][k].clone());
    }
    out.insert("paths".into(), Value::Object(paths));
    Ok(Value::Object(out))
}

/// The pictures of an icon theme, by their path.
pub fn icon_files(i: &Installed, paths: &[String]) -> Result<Value> {
    if paths.len() > MAX_ICONS {
        return Err(EngineError::limit("Too many icons in one call."));
    }
    Ok(Value::Object(
        paths
            .iter()
            .filter_map(|p| Some((p.clone(), json!(picture(&file_in(&i.dir, p, 128 * 1024).ok()?, true)?))))
            .collect(),
    ))
}

/// A grammar as JSON. Its old form is a property list (".tmLanguage").
fn rules(bytes: &[u8]) -> Result<Value> {
    if bytes.trim_ascii_start().starts_with(b"<") {
        return plist::from_bytes(bytes).map_err(|_| EngineError::invalid("Moss cannot read this grammar."));
    }
    jsonc::parse(&String::from_utf8_lossy(bytes))
}

/// A TextMate grammar, with the comment marks of its language: `{ grammar, line, block }`.
pub fn grammar(i: &Installed, path: &str) -> Result<Value> {
    let part = i.package.parts.grammars.iter().find(|g| g.path == path).ok_or_else(|| EngineError::not_found("The extension has no such grammar."))?;
    let grammar = rules(&file_in(&i.dir, path, MAX_FILE)?)?;
    let comments = all(&json_in(&i.dir, "package.json")?["contributes"]["languages"])
        .filter(|l| l["id"] == *part.language)
        .filter_map(|l| json_in(&i.dir, l["configuration"].as_str()?).ok())
        .map(|mut c| c["comments"].take())
        .find(|c| c.is_object())
        .unwrap_or_default();
    let line = &comments["lineComment"];
    let block: Vec<&str> = comments["blockComment"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    Ok(json!({
        "grammar": grammar,
        "line": line.as_str().or_else(|| line["comment"].as_str()),
        "block": (block.len() == 2).then_some(block),
    }))
}

/// The settings that an extension has, with yours: `{ settings: [{ key, type, values, about, first, value }] }`.
pub fn settings(i: &Installed, yours: &Map<String, Value>) -> Result<Value> {
    let manifest = json_in(&i.dir, "package.json")?;
    let nls = json_in(&i.dir, "package.nls.json").unwrap_or(Value::Null);
    let c = &manifest["contributes"]["configuration"];
    let mut out = Vec::new();
    for part in c.as_array().map_or(std::slice::from_ref(c), Vec::as_slice) {
        for (key, s) in part["properties"].as_object().into_iter().flatten() {
            let about = [&s["markdownDescription"], &s["description"]].into_iter().map(|d| said(d, &nls)).find(|d| !d.is_empty()).unwrap_or_default();
            let kind = s["type"].as_str().or_else(|| s["type"].as_array().and_then(|l| l.iter().filter_map(Value::as_str).find(|t| *t != "null"))).unwrap_or("");
            let values = s["enum"].as_array().filter(|l| l.iter().all(Value::is_string));
            out.push(json!({ "key": key, "type": kind, "values": values, "about": about, "first": s["default"], "value": yours.get(key) }));
        }
    }
    out.truncate(600);
    Ok(json!({ "settings": out }))
}

/// The snippets of the extensions: `{ languages, prefix, body, name, from }`.
pub fn snippets(all: &[Installed]) -> Value {
    let mut out = Vec::new();
    for i in all.iter().filter(|i| i.record.enabled) {
        for part in &i.package.parts.snippets {
            let Ok(file) = json_in(&i.dir, &part.path) else { continue };
            for (name, s) in file.as_object().into_iter().flatten() {
                let lines = |v: &Value| match v {
                    Value::String(t) => t.clone(),
                    Value::Array(l) => l.iter().filter_map(Value::as_str).collect::<Vec<_>>().join("\n"),
                    _ => String::new(),
                };
                let prefixes: Vec<String> = match &s["prefix"] {
                    Value::String(t) => vec![t.clone()],
                    Value::Array(l) => l.iter().filter_map(|p| p.as_str().map(str::to_owned)).collect(),
                    _ => continue,
                };
                let scope = s["scope"].as_str().unwrap_or(&part.language);
                let languages: Vec<&str> = scope.split(',').map(str::trim).filter(|l| !l.is_empty()).collect();
                let body = lines(&s["body"]);
                if body.is_empty() || out.len() >= MAX_SNIPPETS {
                    continue;
                }
                for prefix in prefixes {
                    out.push(json!({
                        "languages": languages,
                        "prefix": prefix,
                        "body": body,
                        "name": name,
                        "note": lines(&s["description"]),
                        "from": i.package.name,
                    }));
                }
            }
        }
    }
    json!({ "snippets": out })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_grammar_comes_as_json_from_both_of_its_forms() {
        let list = br#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>patterns</key><array><dict><key>match</key><string>^#.*</string></dict></array></dict></plist>"#;
        let want = json!({ "patterns": [{ "match": "^#.*" }] });
        assert_eq!(rules(list).unwrap(), want);
        assert_eq!(rules(br#"{ "patterns": [{ "match": "^#.*" }], } // the end"#).unwrap(), want);
        assert!(rules(b"<plist><dict>").is_err());
    }
}
