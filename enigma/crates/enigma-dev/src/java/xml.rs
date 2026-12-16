//! A small and safe XML reader for build files (`pom.xml`), a port of `devtools/xml.ts` of Rumi.
//!
//! - It reads elements, text, CDATA and comments, the five standard entities and the numeric character
//!   references. It does not keep attributes (a pom needs none).
//! - It skips a DOCTYPE: it never expands an entity that a DTD defines, and it never opens a file or a URL.
//! - A document that stops early gives the elements so far, as in Rumi.

use regex::{Captures, Regex};
use std::sync::LazyLock;

/// Elements below this depth are skipped.
const MAX_DEPTH: usize = 200;

#[derive(Debug, Clone, Default)]
pub struct XmlElement {
    pub name: String,
    pub children: Vec<XmlElement>,
    /// The text and the CDATA directly in the element, without the text of the child elements.
    pub text: String,
}

impl XmlElement {
    /// The first child element with this name.
    pub fn child(&self, name: &str) -> Option<&XmlElement> {
        self.children.iter().find(|c| c.name == name)
    }

    /// The trimmed text of the element.
    pub fn trimmed(&self) -> &str {
        self.text.trim()
    }
}

/// The first child element with this name, of an element that may be missing.
pub fn child_of<'a>(el: Option<&'a XmlElement>, name: &str) -> Option<&'a XmlElement> {
    el.and_then(|e| e.child(name))
}

static ENTITY: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"&(?:#[xX]([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([A-Za-z][A-Za-z0-9_.-]{0,31}));").ok());

fn xml_char(code: u32) -> bool {
    matches!(code, 0x9 | 0xa | 0xd | 0x20..=0xd7ff | 0xe000..=0xfffd | 0x10000..=0x10ffff)
}

/// Decode the five standard entities and the numeric character references. Any other entity stays as
/// it is: nothing expands an entity of a DTD.
pub fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    let Some(re) = ENTITY.as_ref() else { return text.to_owned() };
    re.replace_all(text, |caps: &Captures<'_>| {
        if let Some(name) = caps.get(3) {
            return match name.as_str() {
                "lt" => "<".to_owned(),
                "gt" => ">".to_owned(),
                "amp" => "&".to_owned(),
                "quot" => "\"".to_owned(),
                "apos" => "'".to_owned(),
                _ => caps[0].to_owned(),
            };
        }
        let code = match (caps.get(1), caps.get(2)) {
            (Some(h), _) => u32::from_str_radix(h.as_str(), 16).ok(),
            (_, Some(d)) => d.as_str().parse::<u32>().ok(),
            _ => None,
        };
        match code.filter(|c| xml_char(*c)).and_then(char::from_u32) {
            Some(c) => c.to_string(),
            None => "\u{fffd}".to_owned(),
        }
    })
    .into_owned()
}

fn line_ends(text: &str) -> String {
    if text.contains('\r') { text.replace("\r\n", "\n").replace('\r', "\n") } else { text.to_owned() }
}

const fn is_space(b: u8) -> bool {
    matches!(b, b' ' | b'\t' | b'\n' | b'\r')
}

/// Skip a declaration such as a DOCTYPE, with its internal subset. Return the index after it.
fn skip_declaration(xml: &str, at: usize) -> usize {
    let b = xml.as_bytes();
    let n = b.len();
    let mut depth = 0usize;
    let mut quote = 0u8;
    let mut i = at + 2;
    while i < n {
        let c = b[i];
        if quote != 0 {
            if c == quote {
                quote = 0;
            }
            i += 1;
            continue;
        }
        if c == b'"' || c == b'\'' {
            quote = c;
        } else if c == b'<' && xml[i..].starts_with("<!--") {
            match xml[i + 4..].find("-->") {
                Some(end) => {
                    i = i + 4 + end + 3;
                    continue;
                }
                None => return n,
            }
        } else if c == b'[' {
            depth += 1;
        } else if c == b']' {
            depth = depth.saturating_sub(1);
        } else if c == b'>' && depth == 0 {
            return i + 1;
        }
        i += 1;
    }
    n
}

struct Tag {
    name: String,
    empty: bool,
    end: usize,
}

/// A character that starts an XML name.
fn name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == ':' || c >= '\u{c0}'
}

/// A character that continues an XML name.
fn name_part(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '_' | '-' | '.' | ':' | '\u{b7}') || c >= '\u{c0}'
}

/// Read a start tag at "<". None when no name follows the "<".
fn read_tag(xml: &str, at: usize) -> Option<Tag> {
    let rest = xml.get(at + 1..)?;
    let mut chars = rest.char_indices();
    let (_, first) = chars.next()?;
    if !name_start(first) {
        return None;
    }
    let mut len = first.len_utf8();
    for (i, c) in chars {
        if !name_part(c) {
            break;
        }
        len = i + c.len_utf8();
    }
    let name = rest[..len].to_owned();
    let b = xml.as_bytes();
    let n = b.len();
    let mut i = at + 1 + len;
    while i < n {
        let c = b[i];
        if c == b'>' {
            return Some(Tag { name, empty: false, end: i + 1 });
        }
        if c == b'/' && b.get(i + 1) == Some(&b'>') {
            return Some(Tag { name, empty: true, end: i + 2 });
        }
        if is_space(c) || c == b'/' {
            i += 1;
            continue;
        }
        // An attribute name: a run with no space, "=", "/" or ">".
        let start = i;
        while i < n && !is_space(b[i]) && !matches!(b[i], b'=' | b'/' | b'>') {
            i += 1;
        }
        if i == start {
            i += 1;
            continue;
        }
        while i < n && is_space(b[i]) {
            i += 1;
        }
        if b.get(i) == Some(&b'=') {
            i += 1;
            while i < n && is_space(b[i]) {
                i += 1;
            }
            match b.get(i) {
                Some(&q) if q == b'"' || q == b'\'' => {
                    i = b[i + 1..].iter().position(|x| *x == q).map_or(n, |p| i + 1 + p) + 1;
                }
                _ => {
                    while i < n && !is_space(b[i]) && b[i] != b'>' {
                        i += 1;
                    }
                }
            }
        }
    }
    Some(Tag { name, empty: false, end: n })
}

struct Node {
    name: String,
    children: Vec<usize>,
    text: String,
}

fn build(nodes: &mut [Node], idx: usize, depth: usize) -> XmlElement {
    let name = std::mem::take(&mut nodes[idx].name);
    let text = std::mem::take(&mut nodes[idx].text);
    let kids = std::mem::take(&mut nodes[idx].children);
    let children = if depth >= MAX_DEPTH + 2 { Vec::new() } else { kids.into_iter().map(|k| build(nodes, k, depth + 1)).collect() };
    XmlElement { name, children, text }
}

/// Read an XML document and return its root element, or None when the text has no element. The reader
/// stops after the root element, so text after it does not matter.
pub fn parse_xml(xml: &str) -> Option<XmlElement> {
    let n = xml.len();
    let mut nodes: Vec<Node> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut root: Option<usize> = None;
    // The open elements below the depth limit, which the reader skips.
    let mut hidden = 0usize;
    let mut i = if xml.starts_with('\u{feff}') { '\u{feff}'.len_utf8() } else { 0 };
    macro_rules! add_text {
        ($text:expr) => {{
            let text: String = $text;
            if hidden == 0 && !text.is_empty() {
                if let Some(top) = stack.last() {
                    nodes[*top].text.push_str(&text);
                }
            }
        }};
    }
    while i < n {
        let Some(rel) = xml[i..].find('<') else {
            add_text!(decode_entities(&line_ends(&xml[i..])));
            break;
        };
        let lt = i + rel;
        if lt > i {
            add_text!(decode_entities(&line_ends(&xml[i..lt])));
        }
        i = lt;
        let rest = &xml[i..];
        if rest.starts_with("<!--") {
            match xml[i + 4..].find("-->") {
                Some(end) => i = i + 4 + end + 3,
                None => break,
            }
        } else if rest.starts_with("<![CDATA[") {
            let from = i + 9;
            match xml[from..].find("]]>") {
                Some(end) => {
                    add_text!(line_ends(&xml[from..from + end]));
                    i = from + end + 3;
                }
                None => {
                    add_text!(line_ends(&xml[from..]));
                    break;
                }
            }
        } else if rest.starts_with("<!") {
            i = skip_declaration(xml, i);
        } else if rest.starts_with("<?") {
            match xml[i + 2..].find("?>") {
                Some(end) => i = i + 2 + end + 2,
                None => break,
            }
        } else if rest.as_bytes().get(1) == Some(&b'/') {
            let Some(end) = xml[i + 2..].find('>') else { break };
            let name = xml[i + 2..i + 2 + end].trim().to_owned();
            i = i + 2 + end + 1;
            if hidden > 0 {
                hidden -= 1;
                continue;
            }
            let at = stack.iter().rposition(|e| nodes[*e].name == name);
            if let Some(at) = at {
                stack.truncate(at);
                // The root element is closed. The rest of the text is not part of the document.
                if at == 0 {
                    break;
                }
            }
        } else {
            let Some(tag) = read_tag(xml, i) else {
                add_text!("<".to_owned());
                i += 1;
                continue;
            };
            i = tag.end;
            if hidden > 0 || stack.len() >= MAX_DEPTH {
                if !tag.empty {
                    hidden += 1;
                }
                continue;
            }
            let idx = nodes.len();
            nodes.push(Node { name: tag.name, children: Vec::new(), text: String::new() });
            let top = stack.last().copied();
            match top {
                Some(t) => nodes[t].children.push(idx),
                None if root.is_none() => root = Some(idx),
                None => break,
            }
            if !tag.empty {
                stack.push(idx);
            } else if top.is_none() {
                break;
            }
        }
    }
    root.map(|r| build(&mut nodes, r, 0))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_elements_text_and_cdata() {
        let doc = parse_xml("\u{feff}<?xml version=\"1.0\"?>\n<!DOCTYPE project [<!ENTITY x \"boom\">]>\n<project a='1'>\n  <!-- note -->\n  <name>A &amp; B &#65; &x;</name>\n  <c><![CDATA[1 < 2]]></c>\n  <empty/>\n</project>\ntrailing <junk>")
            .expect("a document");
        assert_eq!(doc.name, "project");
        assert_eq!(doc.child("name").map(XmlElement::trimmed), Some("A & B A &x;"));
        assert_eq!(doc.child("c").map(XmlElement::trimmed), Some("1 < 2"));
        assert!(doc.child("empty").is_some());
        assert!(parse_xml("no element here").is_none());
    }

    #[test]
    fn a_document_that_stops_early_gives_what_it_has() {
        let doc = parse_xml("<project><artifactId>a</artifactId><build><plugins><plugin><artifactId>x").expect("a root");
        assert_eq!(doc.child("artifactId").map(XmlElement::trimmed), Some("a"));
        assert!(child_of(child_of(Some(&doc), "build"), "plugins").is_some());
    }

    #[test]
    fn deep_and_odd_input_never_panics() {
        let deep = format!("{}x{}", "<a>".repeat(5000), "</a>".repeat(5000));
        assert!(parse_xml(&deep).is_some());
        for text in ["<", "<a", "<a b=", "<a b='", "<!--", "<![CDATA[", "<?", "<!DOCTYPE [", "</", "<a></b></a>", "&", "<é>ü</é>", "<a b='>'>t</a>"] {
            let _ = parse_xml(text);
        }
    }
}
