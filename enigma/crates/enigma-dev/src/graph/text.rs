//! The readers of text for the file graph (`graph.ts` of Rumi): the import lines of each language, the
//! instructions of a Dockerfile, the lines of a YAML text and the strings of config files. Offsets are
//! byte offsets of the text.

use regex::Regex;

/// A pattern that is fixed in the code: it always compiles.
macro_rules! re {
    ($p:expr) => {{
        static R: ::std::sync::LazyLock<::regex::Regex> = ::std::sync::LazyLock::new(|| ::regex::Regex::new($p).expect("a fixed pattern"));
        &*R
    }};
}
pub(super) use re;

/// The line (from 1) of a match at a byte offset. A pattern can start with white space, so the finder
/// skips it: the line is the line of the first word of the match.
pub(super) struct Lines<'a> {
    text: &'a str,
    starts: Vec<usize>,
}

impl<'a> Lines<'a> {
    pub(super) fn new(text: &'a str) -> Self {
        let mut starts = vec![0];
        starts.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
        Self { text, starts }
    }

    pub(super) fn line_of(&self, from: usize) -> u32 {
        let mut at = from.min(self.text.len());
        while at < self.text.len() && !self.text.is_char_boundary(at) {
            at += 1;
        }
        for c in self.text[at..].chars() {
            if !c.is_whitespace() {
                break;
            }
            at += c.len_utf8();
        }
        self.starts.partition_point(|s| *s <= at).max(1) as u32
    }
}

/// Specifiers of a JS-style file: import and export lines, require() and import().
pub(super) fn js_specs(text: &str) -> Vec<(String, usize)> {
    let re = re!(
        r#"(?:\bimport\s+(?:[A-Za-z0-9_*{}\s,$]+\s+from\s+)?|\bexport\s+(?:[A-Za-z0-9_*{}\s,$]+\s+)?from\s+|\brequire\s*\(\s*|\bimport\s*\(\s*)['"]([^'"\n]+)['"]"#
    );
    re.captures_iter(text)
        .filter_map(|c| Some((c.get(1)?.as_str().to_owned(), c.get(0)?.start())))
        .collect()
}

pub(super) struct PySpec {
    pub dots: usize,
    pub module: String,
    pub names: Vec<String>,
    pub at: usize,
}

pub(super) fn py_specs(text: &str) -> Vec<PySpec> {
    let mut out = Vec::new();
    let from = re!(r"(?m)^[ \t]*from[ \t]+(\.*)([A-Za-z0-9_.]*)[ \t]+import[ \t]+\(?([A-Za-z0-9_ ,\t*]+)");
    for c in from.captures_iter(text) {
        let (Some(all), Some(dots), Some(module), Some(list)) = (c.get(0), c.get(1), c.get(2), c.get(3)) else { continue };
        let names = list
            .as_str()
            .split(',')
            .map(|s| s.split_whitespace().next().unwrap_or("").to_owned())
            .filter(|s| !s.is_empty() && s != "*")
            .collect();
        out.push(PySpec { dots: dots.as_str().len(), module: module.as_str().to_owned(), names, at: all.start() });
    }
    let import = re!(r"(?m)^[ \t]*import[ \t]+([A-Za-z0-9_., \t]+)");
    for c in import.captures_iter(text) {
        let (Some(all), Some(list)) = (c.get(0), c.get(1)) else { continue };
        for part in list.as_str().split(',') {
            let module = part.split_whitespace().next().unwrap_or("");
            if !module.is_empty() {
                out.push(PySpec { dots: 0, module: module.to_owned(), names: Vec::new(), at: all.start() });
            }
        }
    }
    out
}

/// The declarations of a type: a name of three letters or more that starts with a capital.
pub(super) fn type_decl() -> &'static Regex {
    re!(r"\b(?:class|struct|enum|protocol|interface|actor|typealias|object|record|mixin)\s+([A-Z][A-Za-z0-9_]{2,})")
}

pub(super) struct Instruction {
    pub op: String,
    pub args: String,
    pub at: usize,
}

/// The instructions of a Dockerfile, with continued lines joined. `at` is the offset of the first line.
pub(super) fn docker_instructions(text: &str) -> Vec<Instruction> {
    let mut out = Vec::new();
    let mut cur: Option<Instruction> = None;
    let mut offset = 0usize;
    for raw in text.split('\n') {
        let start = offset;
        offset += raw.len() + 1;
        let mut line = raw.strip_suffix('\r').unwrap_or(raw);
        if cur.is_none() {
            let t = line.trim_start();
            if t.is_empty() || t.starts_with('#') {
                continue;
            }
            let Some(c) = re!(r"^\s*([A-Za-z]+)\b\s*(.*)$").captures(line) else { continue };
            let (Some(op), Some(rest)) = (c.get(1), c.get(2)) else { continue };
            cur = Some(Instruction { op: op.as_str().to_uppercase(), args: String::new(), at: start });
            line = rest.as_str();
        } else if line.trim_start().starts_with('#') {
            continue;
        }
        let more = line.trim_end().ends_with('\\');
        let part = if more { line.trim_end().trim_end_matches('\\') } else { line }.trim();
        if let Some(c) = cur.as_mut() {
            if !c.args.is_empty() && !part.is_empty() {
                c.args = format!("{} {part}", c.args);
            } else if c.args.is_empty() {
                c.args = part.to_owned();
            }
        }
        if !more {
            out.extend(cur.take());
        }
    }
    out.extend(cur);
    out
}

fn is_url(v: &str) -> bool {
    re!(r"(?i)^[a-z][a-z0-9+.-]*://").is_match(v)
}

/// The local sources of a COPY or ADD: the words before the destination. A copy from another stage
/// (--from=), a URL, a variable and a heredoc give none.
pub(super) fn docker_sources(args: &str) -> Vec<String> {
    let mut rest = args.trim();
    while let Some(c) = re!(r"^--([A-Za-z0-9_-]+)(?:=(\S*))?\s*").captures(rest) {
        let (Some(all), Some(name)) = (c.get(0), c.get(1)) else { break };
        if name.as_str() == "from" {
            return Vec::new();
        }
        rest = &rest[all.end()..];
    }
    if rest.contains("<<") {
        return Vec::new();
    }
    let words: Vec<String> = if rest.starts_with('[') {
        match serde_json::from_str::<serde_json::Value>(rest) {
            Ok(serde_json::Value::Array(list)) => list.into_iter().filter_map(|w| w.as_str().map(str::to_owned)).collect(),
            Ok(_) => Vec::new(),
            Err(_) => return Vec::new(),
        }
    } else {
        re!(r#""([^"]*)"|'([^']*)'|(\S+)"#)
            .captures_iter(rest)
            .filter_map(|c| Some(c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3))?.as_str().to_owned()))
            .collect()
    };
    let n = words.len().saturating_sub(1);
    words
        .into_iter()
        .take(n)
        .filter(|w| !w.is_empty() && !is_url(w) && !w.starts_with("git@") && !w.contains('$'))
        .collect()
}

pub(super) struct YamlLine {
    pub indent: usize,
    pub text: String,
    pub at: usize,
}

/// The lines of a YAML text without blank lines and comments.
pub(super) fn yaml_lines(text: &str) -> Vec<YamlLine> {
    let mut out = Vec::new();
    let mut offset = 0usize;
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
pub(super) fn yaml_children(lines: &[YamlLine], index: usize) -> &[YamlLine] {
    let Some(head) = lines.get(index) else { return &[] };
    let mut end = index + 1;
    while let Some(line) = lines.get(end) {
        if line.indent > head.indent || (line.indent == head.indent && line.text.starts_with("- ")) {
            end += 1;
        } else {
            break;
        }
    }
    &lines[index + 1..end]
}

/// A YAML scalar without its quotes and its trailing comment.
pub(super) fn unquote(value: &str) -> String {
    let v = value.trim();
    if let Some(m) = re!(r#"^"([^"]*)"|^'([^']*)'"#).captures(v).and_then(|c| c.get(1).or_else(|| c.get(2))) {
        return m.as_str().to_owned();
    }
    re!(r"\s+#.*$").replace(v, "").trim().to_owned()
}

/// The string values of a YAML, JSON or TOML text, with the offset of each one.
pub(super) fn value_strings(yaml: bool, text: &str) -> Vec<(String, usize)> {
    let mut out = Vec::new();
    for c in re!(r#""([^"\\\n]*)"|'([^'\n]*)'"#).captures_iter(text) {
        if let (Some(all), Some(v)) = (c.get(0), c.get(1).or_else(|| c.get(2))) {
            out.push((v.as_str().to_owned(), all.start()));
        }
    }
    if yaml {
        let item = re!(r#"^(?:-\s+)*(?:[A-Za-z0-9_.\-"']+:\s+)?([^\s"'#][^#]*?)\s*(?:\s#.*)?$"#);
        for line in yaml_lines(text) {
            if let Some(m) = item.captures(&line.text).and_then(|c| c.get(1)) {
                out.push((m.as_str().to_owned(), line.at));
            }
        }
    }
    out
}

/// True when a string looks like a path of a file: relative, with a folder or an extension.
pub(super) fn looks_like_path(v: &str) -> bool {
    let n = v.chars().count();
    if !(2..=300).contains(&n) || v.chars().any(char::is_whitespace) {
        return false;
    }
    if re!(r"(?i)^[a-z][a-z0-9+.-]*:").is_match(v) || v.starts_with("//") || v.starts_with('/') {
        return false;
    }
    if v.contains(['*', '?', '[', ']', '{', '}', '<', '>', '$', '|', '`', ';', '&', '!', '^', '~']) {
        return false;
    }
    v.contains('/') || re!(r"\.[A-Za-z0-9]{1,8}$").is_match(v)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn specs() {
        let t = "import { a } from './a';\nconst b = require('./b');\nexport * from \"./c\";\nawait import('./d');\nimport 'side';";
        let got: Vec<String> = js_specs(t).into_iter().map(|(s, _)| s).collect();
        assert_eq!(got, ["./a", "./b", "./c", "./d", "side"]);
        let py = py_specs("from .models import User, Admin as A\nimport os, sys as s\nfrom x import (a,\n b)\n");
        assert_eq!(py[0].dots, 1);
        assert_eq!(py[0].module, "models");
        assert_eq!(py[0].names, ["User", "Admin"]);
        let mods: Vec<&str> = py.iter().map(|p| p.module.as_str()).collect();
        assert!(mods.contains(&"os") && mods.contains(&"sys") && mods.contains(&"x"));
    }

    #[test]
    fn lines_skip_white_space() {
        let t = "a\n\n  from x import y\n";
        let l = Lines::new(t);
        assert_eq!(l.line_of(0), 1);
        assert_eq!(l.line_of(2), 3);
        assert_eq!(l.line_of(3), 3);
    }

    #[test]
    fn docker() {
        let ins = docker_instructions("FROM a\n# c\nCOPY a b \\\n  ./c/\nRUN x");
        assert_eq!(ins.len(), 3);
        assert_eq!(ins[1].op, "COPY");
        assert_eq!(ins[1].args, "a b ./c/");
        assert_eq!(docker_sources("--chown=a:a src/x.ts ./d/"), ["src/x.ts"]);
        assert!(docker_sources("--from=build /a ./b").is_empty());
        assert_eq!(docker_sources("[\"conf/app.conf\", \"/etc/app/\"]"), ["conf/app.conf"]);
        assert!(docker_sources("https://x.dev/a.tgz /tmp/").is_empty());
        assert!(docker_sources("[not json").is_empty());
    }

    #[test]
    fn paths() {
        assert!(looks_like_path("src/index.ts") && looks_like_path("LICENSE.md") && !looks_like_path("src/**/*.ts"));
        assert!(!looks_like_path("https://x.dev/a.js") && !looks_like_path("shop api"));
        assert_eq!(unquote("\"a b\" # c"), "a b");
        assert_eq!(unquote("x # c"), "x");
    }
}
