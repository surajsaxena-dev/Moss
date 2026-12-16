//! The languages that Enigma knows for its language servers: one table
//! (`data/languages.json`, the table of Rumi). A language has its file
//! extensions (and a few file names), each with the language id that the
//! servers of the protocol expect.
//!
//! Moss keeps a copy of this table for its colors and its Languages sheet
//! (src/moss/langtable.ts): a test of Moss compares the two.

use serde::Deserialize;
use std::collections::{BTreeMap, HashMap};
use std::sync::OnceLock;

#[derive(Debug, Deserialize)]
pub struct LanguageDef {
    pub id: String,
    /// The name for people: "C and C++".
    pub label: String,
    /// Lower case extension with its dot, and the language id of the protocol.
    pub files: BTreeMap<String, String>,
    /// Exact file names in lower case, and their language id. A name that ends with a dot
    /// ("dockerfile.") also matches each name that starts with it.
    #[serde(default)]
    pub names: BTreeMap<String, String>,
}

struct Table {
    defs: Vec<LanguageDef>,
    by_ext: HashMap<String, (usize, String)>,
    by_name: HashMap<String, (usize, String)>,
    by_prefix: Vec<(String, usize, String)>,
}

fn table() -> &'static Table {
    static TABLE: OnceLock<Table> = OnceLock::new();
    TABLE.get_or_init(|| {
        // The file comes with the program and a test reads it: a fault shows as no language, never as a stop.
        let defs: Vec<LanguageDef> = serde_json::from_str(include_str!("../data/languages.json")).unwrap_or_else(|e| {
            tracing::error!(error = %e, "the table of languages is wrong");
            Vec::new()
        });
        let (mut by_ext, mut by_name, mut by_prefix) = (HashMap::new(), HashMap::new(), Vec::new());
        for (i, def) in defs.iter().enumerate() {
            for (ext, id) in &def.files {
                by_ext.insert(ext.clone(), (i, id.clone()));
            }
            for (name, id) in &def.names {
                if name.ends_with('.') {
                    by_prefix.push((name.clone(), i, id.clone()));
                } else {
                    by_name.insert(name.clone(), (i, id.clone()));
                }
            }
        }
        Table { defs, by_ext, by_name, by_prefix }
    })
}

/// The languages in the order of the table. The first ones are the oldest.
pub fn all() -> &'static [LanguageDef] {
    &table().defs
}

pub fn def(id: &str) -> Option<&'static LanguageDef> {
    all().iter().find(|d| d.id == id)
}

/// The language of a file (by its name, then by its extension), and the language id of the protocol.
pub fn language_of(path: &str) -> Option<(&'static str, &'static str)> {
    let t = table();
    let base = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    let hit = |(i, id): &'static (usize, String)| (t.defs[*i].id.as_str(), id.as_str());
    if let Some(found) = t.by_name.get(&base) {
        return Some(hit(found));
    }
    if let Some((_, i, id)) = t.by_prefix.iter().find(|(prefix, _, _)| base.starts_with(prefix.as_str())) {
        return Some((t.defs[*i].id.as_str(), id.as_str()));
    }
    // The extension as Node's extname reads it: from the last dot, which is not the first character.
    let dot = base.rfind('.').filter(|i| *i > 0)?;
    t.by_ext.get(&base[dot..]).map(hit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_table_is_whole() {
        let ids: Vec<_> = all().iter().map(|d| d.id.as_str()).collect();
        assert_eq!(ids.len(), 30);
        assert_eq!(ids[0], "typescript");
        let mut sorted = ids.clone();
        sorted.sort_unstable();
        sorted.dedup();
        assert_eq!(sorted.len(), ids.len());
        for d in all() {
            assert!(!d.label.is_empty());
            assert!(!d.files.is_empty() || !d.names.is_empty(), "{}", d.id);
            for ext in d.files.keys() {
                assert!(ext.starts_with('.') && *ext == ext.to_lowercase(), "{ext}");
            }
        }
    }

    #[test]
    fn files_have_their_language() {
        assert_eq!(language_of("src/App.tsx"), Some(("typescript", "typescriptreact")));
        assert_eq!(language_of("a/b/main.RS"), Some(("rust", "rust")));
        assert_eq!(language_of("x.h"), Some(("cpp", "c")));
        assert_eq!(language_of("Gemfile"), Some(("ruby", "ruby")));
        assert_eq!(language_of("sub/Dockerfile"), Some(("dockerfile", "dockerfile")));
        assert_eq!(language_of("Dockerfile.dev"), Some(("dockerfile", "dockerfile")));
        assert_eq!(language_of(".zshrc"), Some(("shell", "shellscript")));
        assert_eq!(language_of("notes.txt"), None);
        assert_eq!(language_of("noext"), None);
        assert_eq!(language_of(".ts"), None);
    }
}
