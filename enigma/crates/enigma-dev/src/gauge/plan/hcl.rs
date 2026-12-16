//! A tiny HCL writer for the Terraform files (`plan/hcl.ts` of Rumi).
//!
//! It writes blocks, attributes, objects and comments. It aligns the "=" of lines that follow each
//! other, as "terraform fmt" does. The same items always give the same text.

use regex::Regex;
use std::sync::LazyLock;

/// An expression that is already HCL ("var.region", "true", `["a"]`), or an object.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HclValue {
    Expr(String),
    Object(Vec<(String, HclValue)>),
}

impl From<&str> for HclValue {
    fn from(v: &str) -> Self {
        HclValue::Expr(v.to_owned())
    }
}

impl From<String> for HclValue {
    fn from(v: String) -> Self {
        HclValue::Expr(v)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HclItem {
    Attr { name: String, value: HclValue },
    Block { head: String, body: Vec<HclItem> },
    Blank,
    Comment(String),
}

pub fn attr(name: &str, value: impl Into<HclValue>) -> HclItem {
    HclItem::Attr { name: name.to_owned(), value: value.into() }
}

pub fn block(head: impl Into<String>, body: Vec<HclItem>) -> HclItem {
    HclItem::Block { head: head.into(), body }
}

pub fn blank() -> HclItem {
    HclItem::Blank
}

pub fn comment(text: &str) -> HclItem {
    HclItem::Comment(text.to_owned())
}

pub fn obj(entries: Vec<(&str, HclValue)>) -> HclValue {
    HclValue::Object(entries.into_iter().map(|(k, v)| (k.to_owned(), v)).collect())
}

/// A string with no interpolation: "text". It escapes "${" and "%{".
pub fn str_(text: &str) -> String {
    let escaped = text
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace("${", "$${")
        .replace("%{", "%%{");
    format!("\"{escaped}\"")
}

/// A string template that keeps its interpolations: "${var.name}-web". The text must be valid inside
/// an HCL string, so a quote may only be in "${}".
pub fn tpl(text: &str) -> String {
    format!("\"{text}\"")
}

/// A list on one line.
pub fn list(values: &[String]) -> String {
    format!("[{}]", values.join(", "))
}

/// Write the items of a file.
pub fn to_hcl(items: &[HclItem]) -> String {
    let mut out: Vec<String> = Vec::new();
    write_body(items, 0, &mut out);
    format!("{}\n", out.join("\n"))
}

/// `String.prototype.padEnd`.
fn pad_end(text: &str, width: usize) -> String {
    let n = text.chars().count();
    format!("{text}{}", " ".repeat(width.saturating_sub(n)))
}

fn write_body(items: &[HclItem], indent: usize, out: &mut Vec<String>) {
    let pad = " ".repeat(indent);
    let mut i = 0;
    while i < items.len() {
        let item = &items[i];
        if let HclItem::Attr { value, .. } = item
            && inline_of(value).is_some()
        {
            // Attributes on lines that follow each other share one column for "=".
            let mut run: Vec<(&str, String)> = Vec::new();
            while let Some(HclItem::Attr { name, value }) = items.get(i) {
                let Some(v) = inline_of(value) else { break };
                run.push((name, v));
                i += 1;
            }
            let width = run.iter().map(|(n, _)| n.chars().count()).max().unwrap_or(0);
            for (name, value) in run {
                out.push(format!("{pad}{} = {value}", pad_end(name, width)));
            }
            continue;
        }
        i += 1;
        match item {
            HclItem::Attr { name, value } => {
                if let HclValue::Object(entries) = value {
                    write_object(&format!("{pad}{name} = "), entries, indent, out);
                }
            }
            HclItem::Block { head, body } => {
                if body.is_empty() {
                    out.push(format!("{pad}{head} {{}}"));
                } else {
                    out.push(format!("{pad}{head} {{"));
                    write_body(body, indent + 2, out);
                    out.push(format!("{pad}}}"));
                }
            }
            HclItem::Blank => out.push(String::new()),
            HclItem::Comment(text) => {
                for line in text.split('\n') {
                    out.push(if line.is_empty() { format!("{pad}#") } else { format!("{pad}# {line}") });
                }
            }
        }
    }
}

fn write_object(lead: &str, entries: &[(String, HclValue)], indent: usize, out: &mut Vec<String>) {
    if entries.is_empty() {
        out.push(format!("{lead}{{}}"));
        return;
    }
    let pad = " ".repeat(indent);
    let inner = " ".repeat(indent + 2);
    out.push(format!("{lead}{{"));
    let mut i = 0;
    while i < entries.len() {
        let (key, item) = &entries[i];
        if let (HclValue::Object(sub), true) = (item, inline_of(item).is_none()) {
            write_object(&format!("{inner}{} = ", key_text(key)), sub, indent + 2, out);
            i += 1;
            continue;
        }
        let mut run: Vec<(String, String)> = Vec::new();
        while let Some((k, v)) = entries.get(i) {
            let Some(value) = inline_of(v) else { break };
            run.push((key_text(k), value));
            i += 1;
        }
        let width = run.iter().map(|(k, _)| k.chars().count()).max().unwrap_or(0);
        for (k, value) in run {
            out.push(format!("{inner}{} = {value}", pad_end(&k, width)));
        }
    }
    out.push(format!("{pad}}}"));
}

/// A value on one line: an expression, or an empty object.
fn inline_of(value: &HclValue) -> Option<String> {
    match value {
        HclValue::Expr(e) => Some(e.clone()),
        HclValue::Object(o) if o.is_empty() => Some("{}".into()),
        HclValue::Object(_) => None,
    }
}

static BARE_KEY: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_-]*$").expect("a fixed pattern"));

/// A key of an object: a bare name when HCL allows it, else a string.
fn key_text(key: &str) -> String {
    if BARE_KEY.is_match(key) { key.to_owned() } else { str_(key) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_and_aligns() {
        let items = vec![
            block(
                "resource \"x\" \"y\"",
                vec![
                    attr("name", str_("a${b}%{c}\"q\"\n")),
                    attr("long_attribute", "1"),
                    blank(),
                    comment("one\n\ntwo"),
                    attr("tags", obj(vec![("app", "var.name".into()), ("kubernetes.io/x", "1".into()), ("deep", obj(vec![("a", "b".into())]))])),
                    attr("empty", obj(vec![])),
                    block("inner", vec![]),
                ],
            ),
        ];
        assert_eq!(
            to_hcl(&items),
            "resource \"x\" \"y\" {\n  name           = \"a$${b}%%{c}\\\"q\\\"\\n\"\n  long_attribute = 1\n\n  # one\n  #\n  # two\n  tags = {\n    app               = var.name\n    \"kubernetes.io/x\" = 1\n    deep = {\n      a = b\n    }\n  }\n  empty = {}\n  inner {}\n}\n"
        );
    }
}
