//! The project as the readers see it: the text of each file, the parsed code files, the dependency files
//! and the Dockerfiles. It also has the small helpers that more than one reader needs (`repo.ts` of Rumi).

use super::manifest::{Dockerfile, Manifest};
use super::syntax::{Source, balanced};
use crate::gauge::types::CodeLanguage;
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap};

/// A pattern that is fixed in the code, compiled one time.
macro_rules! re {
    ($pattern:expr) => {{
        static RE: ::std::sync::LazyLock<::regex::Regex> = ::std::sync::LazyLock::new(|| ::regex::Regex::new($pattern).expect("a fixed pattern"));
        &*RE
    }};
}
pub(crate) use re;

pub struct Repo {
    /// The text of each file that Gauge reads, by path (in path order).
    pub files: BTreeMap<String, String>,
    /// The parsed code files, in path order.
    pub sources: Vec<Source>,
    pub manifests: Vec<Manifest>,
    pub dockerfiles: Vec<Dockerfile>,
    imports: HashMap<String, Vec<String>>,
}

impl Repo {
    pub fn new(files: BTreeMap<String, String>, sources: Vec<Source>, manifests: Vec<Manifest>, dockerfiles: Vec<Dockerfile>) -> Self {
        let imports = sources.iter().map(|s| (s.path.clone(), imports_of(s))).collect();
        Self { files, sources, manifests, dockerfiles, imports }
    }

    /// The modules that a code file imports: packages for JS, modules for Python, paths for Go.
    pub fn imports_of(&self, src: &Source) -> &[String] {
        self.imports.get(&src.path).map_or(&[], Vec::as_slice)
    }

    /// True when a code file imports a module (a JS package, a Python module, a Go path).
    pub fn imports(&self, src: &Source, module: &str) -> bool {
        self.imports_of(src).iter().any(|spec| match src.lang {
            CodeLanguage::Ts | CodeLanguage::Js => package_of(spec) == module || spec == module,
            CodeLanguage::Python => spec == module || spec.strip_prefix(module).is_some_and(|r| r.starts_with('.')),
            _ => spec == module || spec.strip_prefix(module).is_some_and(|r| r.starts_with('/')),
        })
    }
}

/// The package of a JS import: "@aws-sdk/client-s3/x" gives "@aws-sdk/client-s3".
pub fn package_of(spec: &str) -> &str {
    if spec.starts_with('.') || spec.starts_with('/') {
        return spec;
    }
    let n = if spec.starts_with('@') { 2 } else { 1 };
    let mut end = spec.len();
    let mut seen = 0;
    for (i, c) in spec.char_indices() {
        if c == '/' {
            seen += 1;
            if seen == n {
                end = i;
                break;
            }
        }
    }
    &spec[..end]
}

fn imports_of(src: &Source) -> Vec<String> {
    let code = src.code.as_str();
    let mut out: BTreeSet<String> = BTreeSet::new();
    // The order of the first sight is kept by `list`.
    let mut list: Vec<String> = Vec::new();
    let mut add = |s: &str| {
        let s = s.trim();
        if !s.is_empty() && out.insert(s.to_owned()) {
            list.push(s.to_owned());
        }
    };
    match src.lang {
        CodeLanguage::Ts | CodeLanguage::Js => {
            for m in re!(r#"(?:\bfrom\s+|\bimport\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\n]+)['"]"#).captures_iter(code) {
                add(&m[1]);
            }
        }
        CodeLanguage::Python => {
            for m in re!(r"(?m)^[ \t]*from[ \t]+([\w.]+)[ \t]+import\b").captures_iter(code) {
                add(&m[1]);
            }
            for m in re!(r"(?m)^[ \t]*import[ \t]+([\w., \t]+)").captures_iter(code) {
                for part in m[1].split(',') {
                    add(part.split_whitespace().next().unwrap_or(""));
                }
            }
        }
        CodeLanguage::Go => {
            for block in re!(r"\bimport\s*\(([\s\S]*?)\)").captures_iter(code) {
                for m in re!(r#""([^"]+)""#).captures_iter(&block[1]) {
                    add(&m[1]);
                }
            }
            for m in re!(r#"\bimport\s+(?:[\w.]+\s+)?"([^"]+)""#).captures_iter(code) {
                add(&m[1]);
            }
        }
        CodeLanguage::Java => {
            for m in re!(r"(?m)^\s*import\s+(?:static\s+)?([\w.*]+)\s*;").captures_iter(code) {
                add(&m[1]);
            }
        }
    }
    list
}

/// The number that an expression gives, when the code tells it. It can be a number ("20"), a constant
/// (MAX = 20), or the default of an env value (PG_MAX ?? 20).
pub fn number_of(expr: Option<&str>, code: &str) -> Option<u32> {
    let e = expr?.trim();
    if e.is_empty() {
        return None;
    }
    if e.bytes().all(|b| b.is_ascii_digit()) {
        return e.parse().ok();
    }
    let ident = |s: &str| {
        let mut chars = s.chars();
        chars.next().is_some_and(|c| c.is_ascii_alphabetic() || c == '_' || c == '$')
            && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$' || c == '.')
    };
    if ident(e) {
        let name = e.rsplit('.').next().unwrap_or(e);
        let pattern = format!(r"\b{}\b\s*(?::[^=\n;]*)?:?=\s*(\d+)\b", regex::escape(name));
        return Regex::new(&pattern).ok()?.captures(code).and_then(|m| m[1].parse().ok());
    }
    re!(r#"(?:\?\?|\|\||,|\bor\b)\s*['"]?(\d+)['"]?\s*\)*\s*$"#).captures(e).and_then(|m| m[1].parse().ok())
}

/// The language of a code file, from its path.
pub fn language_from_path(path: &str) -> Option<CodeLanguage> {
    let name = path.rsplit('/').next().unwrap_or(path).to_lowercase();
    let ext = match name.rfind('.') {
        Some(dot) if dot > 0 => &name[dot..],
        _ => "",
    };
    match ext {
        ".ts" | ".tsx" | ".mts" | ".cts" => Some(CodeLanguage::Ts),
        ".js" | ".jsx" | ".mjs" | ".cjs" => Some(CodeLanguage::Js),
        ".py" | ".pyw" => Some(CodeLanguage::Python),
        ".java" => Some(CodeLanguage::Java),
        ".go" => Some(CodeLanguage::Go),
        _ => None,
    }
}

/// The calls of a pattern in a code file, with the text of their arguments and their line. The pattern
/// must end with the opening bracket of the call.
pub fn calls(src: &Source, re: &Regex) -> Vec<(String, u32)> {
    re.find_iter(&src.code)
        .map(|m| {
            let open = m.end().saturating_sub(1);
            (balanced(&src.code, open).unwrap_or("").to_owned(), src.line_at(m.start()))
        })
        .collect()
}

/// The text of a number in a count of lines: the line (from 1) of a byte offset of a plain text.
pub fn line_of(text: &str, at: usize) -> u32 {
    let end = at.min(text.len());
    text.as_bytes()[..end].iter().filter(|b| **b == b'\n').count() as u32 + 1
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gauge::code::syntax::parse_source;

    #[test]
    fn packages_and_numbers() {
        assert_eq!(package_of("@aws-sdk/client-s3/x"), "@aws-sdk/client-s3");
        assert_eq!(package_of("pg/lib"), "pg");
        assert_eq!(package_of("pg"), "pg");
        assert_eq!(package_of("./a/b"), "./a/b");
        assert_eq!(number_of(Some("20"), ""), Some(20));
        assert_eq!(number_of(Some("MAX"), "const MAX = 20;"), Some(20));
        assert_eq!(number_of(Some("cfg.MAX"), "MAX: number = 7"), Some(7));
        assert_eq!(number_of(Some("process.env.PG_MAX ?? 20"), ""), Some(20));
        assert_eq!(number_of(Some("x"), "nothing"), None);
        assert_eq!(number_of(None, ""), None);
        assert_eq!(number_of(Some("a.b.("), "c"), None);
    }

    #[test]
    fn imports() {
        let src = parse_source(
            "a.ts",
            CodeLanguage::Ts,
            "import pg from 'pg';\nconst x = require('@aws-sdk/client-s3/y');\nimport('./z');\n",
        );
        let repo = Repo::new(BTreeMap::new(), vec![src], vec![], vec![]);
        let s = &repo.sources[0];
        assert!(repo.imports(s, "pg") && repo.imports(s, "@aws-sdk/client-s3") && !repo.imports(s, "express"));
        let py = parse_source("a.py", CodeLanguage::Python, "import os, sys as s\nfrom celery.app import Celery\n");
        let repo = Repo::new(BTreeMap::new(), vec![py], vec![], vec![]);
        let s = &repo.sources[0];
        assert!(repo.imports(s, "os") && repo.imports(s, "sys") && repo.imports(s, "celery") && !repo.imports(s, "cel"));
        let go = parse_source("a.go", CodeLanguage::Go, "package a\nimport (\n\t\"net/http\"\n\tpq \"github.com/lib/pq\"\n)\n");
        let repo = Repo::new(BTreeMap::new(), vec![go], vec![], vec![]);
        let s = &repo.sources[0];
        assert!(repo.imports(s, "net/http") && repo.imports(s, "github.com/lib/pq") && repo.imports(s, "net"));
    }

    #[test]
    fn languages() {
        assert_eq!(language_from_path("web/src/App.tsx"), Some(CodeLanguage::Ts));
        assert_eq!(language_from_path("tool/cli.mjs"), Some(CodeLanguage::Js));
        assert_eq!(language_from_path("a/B.JAVA"), Some(CodeLanguage::Java));
        assert_eq!(language_from_path("README.md"), None);
        assert_eq!(language_from_path(".py"), None);
    }
}
