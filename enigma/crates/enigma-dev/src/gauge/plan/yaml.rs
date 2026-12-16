//! A tiny YAML writer for the deploy files (`plan/yaml.ts` of Rumi).
//!
//! It writes maps, lists and scalars in block style. It quotes a string when YAML could read it as
//! another type. Maps keep the order of their keys, so the same value always gives the same text, and
//! the text is the text that Rumi wrote for the same value.

use regex::Regex;
use std::sync::LazyLock;

/// A YAML value. A map is a list of pairs, in the order of writing.
#[derive(Debug, Clone, PartialEq)]
pub enum Yaml {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    /// A value with comment lines above it.
    Note(Vec<String>, Box<Yaml>),
    List(Vec<Yaml>),
    Map(Vec<(String, Yaml)>),
}

impl From<&str> for Yaml {
    fn from(v: &str) -> Self {
        Yaml::Str(v.to_owned())
    }
}

impl From<String> for Yaml {
    fn from(v: String) -> Self {
        Yaml::Str(v)
    }
}

impl From<&String> for Yaml {
    fn from(v: &String) -> Self {
        Yaml::Str(v.clone())
    }
}

impl From<bool> for Yaml {
    fn from(v: bool) -> Self {
        Yaml::Bool(v)
    }
}

impl From<f64> for Yaml {
    fn from(v: f64) -> Self {
        Yaml::Num(v)
    }
}

impl From<u32> for Yaml {
    fn from(v: u32) -> Self {
        Yaml::Num(f64::from(v))
    }
}

impl From<i64> for Yaml {
    fn from(v: i64) -> Self {
        Yaml::Num(v as f64)
    }
}

impl<T: Into<Yaml>> From<Option<T>> for Yaml {
    fn from(v: Option<T>) -> Self {
        v.map_or(Yaml::Null, Into::into)
    }
}

/// True for the keys that JavaScript keeps first, in number order: "0", "7", "10".
fn array_index(key: &str) -> Option<u64> {
    if key.is_empty() || key.len() > 10 || !key.bytes().all(|b| b.is_ascii_digit()) || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    key.parse::<u64>().ok().filter(|n| *n < u64::from(u32::MAX))
}

/// A map from pairs. A key that comes twice keeps its first place and its last value, and the keys
/// that are numbers come first, as the keys of an object of JavaScript do.
pub fn map<K: Into<String>>(pairs: Vec<(K, Yaml)>) -> Yaml {
    let mut out: Vec<(String, Yaml)> = Vec::with_capacity(pairs.len());
    for (k, v) in pairs {
        let k: String = k.into();
        match out.iter_mut().find(|(key, _)| *key == k) {
            Some(slot) => slot.1 = v,
            None => out.push((k, v)),
        }
    }
    if out.iter().any(|(k, _)| array_index(k).is_some()) {
        let (mut numbers, rest): (Vec<_>, Vec<_>) = out.into_iter().partition(|(k, _)| array_index(k).is_some());
        numbers.sort_by_key(|(k, _)| array_index(k));
        numbers.extend(rest);
        return Yaml::Map(numbers);
    }
    Yaml::Map(out)
}

pub fn list(items: Vec<Yaml>) -> Yaml {
    Yaml::List(items)
}

/// Put comment lines above a value.
pub fn note(lines: impl IntoNoteLines, value: impl Into<Yaml>) -> Yaml {
    Yaml::Note(lines.into_lines(), Box::new(value.into()))
}

pub trait IntoNoteLines {
    fn into_lines(self) -> Vec<String>;
}

impl IntoNoteLines for &str {
    fn into_lines(self) -> Vec<String> {
        vec![self.to_owned()]
    }
}

impl IntoNoteLines for String {
    fn into_lines(self) -> Vec<String> {
        vec![self]
    }
}

impl IntoNoteLines for Vec<String> {
    fn into_lines(self) -> Vec<String> {
        self
    }
}

#[derive(Debug, Clone, Default)]
pub struct YamlOptions {
    /// Comment lines at the top of the file.
    pub header: Vec<String>,
}

impl YamlOptions {
    pub fn header(lines: Vec<String>) -> Self {
        Self { header: lines }
    }
}

/// Write a value as a YAML document. The text ends with a new line.
pub fn to_yaml(value: &Yaml, options: &YamlOptions) -> String {
    let mut out: Vec<String> = Vec::new();
    for line in &options.header {
        out.extend(comment_lines(line, 0));
    }
    let (notes, inner) = unwrap(value);
    for line in notes {
        out.extend(comment_lines(&line, 0));
    }
    match inner {
        Yaml::Map(m) if !m.is_empty() => write_map(m, 0, &mut out),
        Yaml::List(l) if !l.is_empty() => write_list(l, 0, &mut out),
        other => out.push(inline_of(other).unwrap_or_else(|| block_as_quoted(other))),
    }
    format!("{}\n", out.join("\n"))
}

/// `to_yaml` with no header.
pub fn to_yaml_plain(value: &Yaml) -> String {
    to_yaml(value, &YamlOptions::default())
}

/// Write a string as a YAML scalar, with quotes when it needs them.
pub fn yaml_string(text: &str) -> String {
    if has_control(text, false) {
        return json_string(text);
    }
    if is_plain_safe(text) {
        return text.to_owned();
    }
    format!("'{}'", text.replace('\'', "''"))
}

/// JSON.stringify of a string.
fn json_string(text: &str) -> String {
    serde_json::to_string(text).unwrap_or_else(|_| "\"\"".to_owned())
}

// ---------------------------------------------------------------------------
// Block writers
// ---------------------------------------------------------------------------

fn write_map(map: &[(String, Yaml)], indent: usize, out: &mut Vec<String>) {
    let pad = " ".repeat(indent);
    for (key, raw) in map {
        let (notes, inner) = unwrap(raw);
        for line in notes {
            out.extend(comment_lines(&line, indent));
        }
        let name = yaml_string(key);
        if let Some(inline) = inline_of(inner) {
            out.push(format!("{pad}{name}: {inline}"));
        } else {
            match inner {
                Yaml::Str(text) => write_block_text(&format!("{pad}{name}: "), text, indent + 2, out),
                Yaml::Map(m) => {
                    out.push(format!("{pad}{name}:"));
                    write_map(m, indent + 2, out);
                }
                Yaml::List(l) => {
                    out.push(format!("{pad}{name}:"));
                    write_list(l, indent + 2, out);
                }
                _ => {}
            }
        }
    }
}

fn write_list(list: &[Yaml], indent: usize, out: &mut Vec<String>) {
    let pad = " ".repeat(indent);
    for raw in list {
        let (notes, inner) = unwrap(raw);
        for line in notes {
            out.extend(comment_lines(&line, indent));
        }
        if let Some(inline) = inline_of(inner) {
            out.push(format!("{pad}- {inline}"));
            continue;
        }
        if let Yaml::Str(text) = inner {
            write_block_text(&format!("{pad}- "), text, indent + 2, out);
            continue;
        }
        let mut nested: Vec<String> = Vec::new();
        match inner {
            Yaml::Map(m) => write_map(m, indent + 2, &mut nested),
            Yaml::List(l) => write_list(l, indent + 2, &mut nested),
            _ => {}
        }
        let first = nested.first().cloned().unwrap_or_default();
        let body = first.get(indent + 2..).unwrap_or("");
        if body.starts_with('#') {
            // A comment cannot follow the dash, so the item starts on the next line.
            out.push(format!("{pad}-"));
            out.extend(nested);
        } else {
            out.push(format!("{pad}- {body}"));
            out.extend(nested.into_iter().skip(1));
        }
    }
}

/// Write a text with new lines as a literal block ("|" or "|-").
fn write_block_text(lead: &str, text: &str, indent: usize, out: &mut Vec<String>) {
    let pad = " ".repeat(indent);
    let keep = text.ends_with('\n');
    let body = if keep { &text[..text.len() - 1] } else { text };
    out.push(format!("{lead}{}", if keep { "|" } else { "|-" }));
    for line in body.split('\n') {
        out.push(if line.is_empty() { String::new() } else { format!("{pad}{line}") });
    }
}

// ---------------------------------------------------------------------------
// Scalars
// ---------------------------------------------------------------------------

/// The text of a value on one line, or None when it needs block lines.
fn inline_of(value: &Yaml) -> Option<String> {
    match value {
        Yaml::Null => Some("null".into()),
        Yaml::Bool(b) => Some(if *b { "true" } else { "false" }.into()),
        Yaml::Num(n) => Some(number_text(*n)),
        Yaml::Str(s) => {
            if can_be_block(s) {
                None
            } else {
                Some(yaml_string(s))
            }
        }
        Yaml::List(l) => l.is_empty().then(|| "[]".to_owned()),
        Yaml::Map(m) => m.is_empty().then(|| "{}".to_owned()),
        Yaml::Note(..) => None,
    }
}

/// A top-level text with new lines: write it in quotes on one line.
fn block_as_quoted(value: &Yaml) -> String {
    match value {
        Yaml::Str(s) => json_string(s),
        _ => "null".into(),
    }
}

fn number_text(value: f64) -> String {
    if value.is_nan() {
        return ".nan".into();
    }
    if value.is_infinite() {
        return if value > 0.0 { ".inf" } else { "-.inf" }.into();
    }
    super::util::num_text(if value == 0.0 { 0.0 } else { value })
}

/// A text with new lines can be a literal block when its lines are simple.
fn can_be_block(text: &str) -> bool {
    if !text.contains('\n') {
        return false;
    }
    if text.ends_with("\n\n") || text.starts_with(' ') || text.starts_with('\n') {
        return false;
    }
    // A block keeps the text as it is, so it must not hold other control characters.
    !has_control(text, true)
}

/// True when the text holds a control character (or a line break that YAML 1.1 knows).
fn has_control(text: &str, allow_new_line: bool) -> bool {
    text.chars().any(|c| {
        let code = c as u32;
        if code == 10 && allow_new_line {
            return false;
        }
        code < 32 || code == 127 || code == 0x85 || code == 0x2028 || code == 0x2029 || code == 0xfeff
    })
}

static RESERVED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:true|false|yes|no|on|off|y|n|null|~|=|<<)$").expect("a fixed pattern"));
static FIRST_SPECIAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"^[-?:,\[\]{}#&*!|>'"%@`]"#).expect("a fixed pattern"));
static NUMBER_LIKE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^[-+]?(?:\.?[0-9]|\.inf$|\.nan$)").expect("a fixed pattern"));
static BRACKETS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[,\[\]{}]").expect("a fixed pattern"));

/// True when YAML reads the text as the same string with no quotes.
fn is_plain_safe(text: &str) -> bool {
    if text.is_empty() || text.trim() != text {
        return false;
    }
    if RESERVED.is_match(text) || FIRST_SPECIAL.is_match(text) || NUMBER_LIKE.is_match(text) {
        return false;
    }
    if text.contains(": ") || text.contains(" #") || text.ends_with(':') {
        return false;
    }
    !BRACKETS.is_match(text)
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn comment_lines(text: &str, indent: usize) -> Vec<String> {
    let pad = " ".repeat(indent);
    text.split('\n').map(|line| if line.is_empty() { format!("{pad}#") } else { format!("{pad}# {line}") }).collect()
}

fn unwrap(value: &Yaml) -> (Vec<String>, &Yaml) {
    let mut notes: Vec<String> = Vec::new();
    let mut inner = value;
    while let Yaml::Note(lines, next) = inner {
        notes.extend(lines.iter().cloned());
        inner = next;
    }
    (notes, inner)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn quotes_the_scalars_that_yaml_would_read_as_another_type() {
        let tricky = [
            "", " x", "yes", "No", "null", "~", "0123", "1e3", "-1", "a: b", "a #b", "#x", "- a", "key:", "{x}", "it's",
            "tab\there", "8080", "<<", "true", "1:20", "·ok",
        ];
        let value = map(vec![
            ("list", list(tricky.iter().map(|t| Yaml::from(*t)).collect())),
            (
                "nested",
                list(vec![
                    map(vec![
                        ("a", Yaml::from(1u32)),
                        ("b", list(vec![Yaml::Bool(true), Yaml::Null, map(vec![("c", Yaml::from("d"))])])),
                    ]),
                    list(vec![]),
                    map(Vec::<(String, Yaml)>::new()),
                ]),
            ),
            ("block", Yaml::from("line one\nline two")),
        ]);
        let text = to_yaml_plain(&value);
        let parsed: serde_json::Value = serde_yaml_ng::from_str(&text).unwrap_or_else(|e| panic!("{e}\n{text}"));
        let strings: Vec<&str> = parsed["list"].as_array().unwrap().iter().map(|v| v.as_str().unwrap()).collect();
        assert_eq!(strings, tricky);
        assert_eq!(parsed["nested"][0]["a"], 1);
        assert_eq!(parsed["nested"][0]["b"][1], serde_json::Value::Null);
        assert_eq!(parsed["nested"][0]["b"][2]["c"], "d");
        assert_eq!(parsed["nested"][1], serde_json::json!([]));
        assert_eq!(parsed["nested"][2], serde_json::json!({}));
        assert_eq!(parsed["block"], "line one\nline two");
    }

    #[test]
    fn writes_the_text_of_rumi() {
        // The expected text is what `toYaml` of Rumi wrote for the same value.
        let value = map(vec![
            ("apiVersion", Yaml::from("v2")),
            ("port", Yaml::from(8080u32)),
            ("quoted", Yaml::from("8080")),
            ("no", note("Fill these values.", map(vec![("A", Yaml::from("")), ("B", Yaml::Null)]))),
            (
                "items",
                list(vec![
                    note("first", map(vec![("name", Yaml::from("x"))])),
                    Yaml::from("y"),
                    map(vec![("z", note("inner", "w")), ("q", Yaml::from(1u32))]),
                    list(vec![note("deep", "k")]),
                ]),
            ),
            ("text", Yaml::from("a\nb\n")),
            ("empty", list(vec![])),
            ("m", map(vec![("10", Yaml::from(4u32)), ("2", Yaml::from(5u32)), ("b", Yaml::from(3u32))])),
        ]);
        let out = to_yaml(&value, &YamlOptions::header(vec!["Head".into(), "".into()]));
        assert_eq!(
            out,
            "# Head\n#\napiVersion: v2\nport: 8080\nquoted: '8080'\n# Fill these values.\n'no':\n  A: ''\n  B: null\nitems:\n  # first\n  - name: x\n  - 'y'\n  -\n    # inner\n    z: w\n    q: 1\n  -\n    # deep\n    - k\ntext: |\n  a\n  b\nempty: []\nm:\n  '2': 5\n  '10': 4\n  b: 3\n"
        );
    }

    #[test]
    fn keeps_the_order_and_the_object_rules() {
        let m = map(vec![("b", Yaml::from(1u32)), ("a", Yaml::from(2u32)), ("b", Yaml::from(3u32)), ("10", Yaml::from(4u32)), ("2", Yaml::from(5u32))]);
        assert_eq!(to_yaml_plain(&m), "'2': 5\n'10': 4\nb: 3\na: 2\n");
    }
}
