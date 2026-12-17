//! A small and safe XML reader for test reports.
//!
//! - It reads elements, attributes, text, CDATA and comments, the five standard entities and the
//!   numeric character references.
//! - It skips a DOCTYPE: it never expands an entity that a DTD defines, and it never opens a
//!   file or a URL.

use std::collections::BTreeMap;

/// Elements below this depth are skipped.
const MAX_DEPTH: usize = 200;

#[derive(Debug, Clone, Default)]
pub struct XmlElement {
    pub name: String,
    pub attrs: BTreeMap<String, String>,
    pub children: Vec<XmlElement>,
    /// The text and the CDATA directly in the element, without the text of the child elements.
    pub text: String,
}

impl XmlElement {
    pub fn attr(&self, name: &str) -> &str {
        self.attrs.get(name).map_or("", String::as_str)
    }

    /// The first child element with this name.
    pub fn child(&self, name: &str) -> Option<&XmlElement> {
        self.children.iter().find(|c| c.name == name)
    }
}

fn xml_char(code: u32) -> bool {
    matches!(code, 0x9 | 0xa | 0xd | 0x20..=0xd7ff | 0xe000..=0xfffd | 0x10000..=0x10ffff)
}

fn code_char(code: u32) -> char {
    if xml_char(code) { char::from_u32(code).unwrap_or('\u{fffd}') } else { '\u{fffd}' }
}

/// Decode the five standard entities and the numeric character references. Any other entity
/// stays as it is: Enigma never expands an entity of a DTD.
pub fn decode_entities(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        let tail = &rest[i..];
        let Some(semi) = tail.find(';').filter(|s| *s <= 40) else {
            out.push('&');
            rest = &tail[1..];
            continue;
        };
        let body = &tail[1..semi];
        let decoded = if let Some(h) = body.strip_prefix("#x").or_else(|| body.strip_prefix("#X")) {
            (!h.is_empty() && h.len() <= 6 && h.bytes().all(|b| b.is_ascii_hexdigit()))
                .then(|| u32::from_str_radix(h, 16).ok())
                .flatten()
                .map(code_char)
        } else if let Some(d) = body.strip_prefix('#') {
            (!d.is_empty() && d.len() <= 7 && d.bytes().all(|b| b.is_ascii_digit())).then(|| d.parse::<u32>().ok()).flatten().map(code_char)
        } else {
            match body {
                "lt" => Some('<'),
                "gt" => Some('>'),
                "amp" => Some('&'),
                "quot" => Some('"'),
                "apos" => Some('\''),
                _ => None,
            }
        };
        match decoded {
            Some(c) => {
                out.push(c);
                rest = &tail[semi + 1..];
            }
            None => {
                out.push('&');
                rest = &tail[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

fn line_ends(text: &str) -> String {
    if text.contains('\r') { text.replace("\r\n", "\n").replace('\r', "\n") } else { text.to_owned() }
}

fn is_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\r')
}

/// Skip a declaration such as a DOCTYPE, with its internal subset. Gives the index after it.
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
                Some(e) => {
                    i += 4 + e + 3;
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
    attrs: BTreeMap<String, String>,
    empty: bool,
    end: usize,
}

fn name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == ':' || !c.is_ascii()
}

fn name_char(c: char) -> bool {
    name_start(c) || c.is_ascii_digit() || c == '-' || c == '.' || c == '·'
}

/// Read a start tag at "<". None when no name follows the "<".
fn read_tag(xml: &str, at: usize) -> Option<Tag> {
    let rest = &xml[at + 1..];
    let first = rest.chars().next()?;
    if !name_start(first) {
        return None;
    }
    let name_len = rest.char_indices().find(|(_, c)| !name_char(*c)).map_or(rest.len(), |(i, _)| i);
    let name = rest[..name_len].to_owned();
    let mut attrs = BTreeMap::new();
    let n = xml.len();
    let mut i = at + 1 + name_len;
    while i < n {
        let c = xml[i..].chars().next()?;
        if c == '>' {
            return Some(Tag { name, attrs, empty: false, end: i + 1 });
        }
        if c == '/' && xml[i + 1..].starts_with('>') {
            return Some(Tag { name, attrs, empty: true, end: i + 2 });
        }
        if is_space(c) || c == '/' {
            i += c.len_utf8();
            continue;
        }
        // An attribute name: up to white space, "=", "/" or ">".
        let len = xml[i..].find(|ch: char| is_space(ch) || ch == '=' || ch == '/' || ch == '>').unwrap_or(n - i);
        if len == 0 {
            i += c.len_utf8();
            continue;
        }
        let attr = xml[i..i + len].to_owned();
        i += len;
        while i < n && xml[i..].starts_with(is_space) {
            i += 1;
        }
        let mut value = String::new();
        if xml[i..].starts_with('=') {
            i += 1;
            while i < n && xml[i..].starts_with(is_space) {
                i += 1;
            }
            match xml[i..].chars().next() {
                Some(q @ ('"' | '\'')) => {
                    let close = xml[i + 1..].find(q);
                    let stop = close.map_or(n, |c| i + 1 + c);
                    value = xml[i + 1..stop].to_owned();
                    i = stop + 1;
                }
                _ => {
                    let len = xml[i..].find(|ch: char| is_space(ch) || ch == '>').unwrap_or(n - i);
                    value = xml[i..i + len].to_owned();
                    i += len;
                }
            }
        }
        // A white space character in a value becomes a space. "&#10;" stays a new line.
        let value = value.replace("\r\n", " ").replace(['\r', '\n', '\t'], " ");
        attrs.entry(attr).or_insert_with(|| decode_entities(&value));
    }
    Some(Tag { name, attrs, empty: false, end: n })
}

fn close_top(stack: &mut Vec<XmlElement>, root: &mut Option<XmlElement>) {
    if let Some(el) = stack.pop() {
        match stack.last_mut() {
            Some(parent) => parent.children.push(el),
            None => *root = Some(el),
        }
    }
}

fn add_text(stack: &mut [XmlElement], hidden: usize, text: &str) {
    if hidden == 0
        && let Some(top) = stack.last_mut()
    {
        top.text.push_str(text);
    }
}

/// Read an XML document and give its root element, or None when the text has no element. The
/// reader stops after the root element, so text after it does not matter. A document that stops
/// early gives the elements so far.
pub fn parse_xml(xml: &str) -> Option<XmlElement> {
    let n = xml.len();
    let mut stack: Vec<XmlElement> = Vec::new();
    let mut root: Option<XmlElement> = None;
    // The open elements below the depth limit, which the reader skips.
    let mut hidden = 0usize;
    let mut i = if xml.starts_with('\u{feff}') { 3 } else { 0 };

    while i < n {
        let Some(lt) = xml[i..].find('<').map(|p| p + i) else {
            let t = decode_entities(&line_ends(&xml[i..]));
            add_text(&mut stack, hidden, &t);
            break;
        };
        if lt > i {
            let t = decode_entities(&line_ends(&xml[i..lt]));
            add_text(&mut stack, hidden, &t);
        }
        i = lt;
        let here = &xml[i..];
        if here.starts_with("<!--") {
            match xml[i + 4..].find("-->") {
                Some(e) => i += 4 + e + 3,
                None => break,
            }
        } else if here.starts_with("<![CDATA[") {
            let end = xml[i + 9..].find("]]>").map(|e| e + i + 9);
            let t = line_ends(&xml[i + 9..end.unwrap_or(n)]);
            add_text(&mut stack, hidden, &t);
            match end {
                Some(e) => i = e + 3,
                None => break,
            }
        } else if here.starts_with("<!") {
            i = skip_declaration(xml, i);
        } else if here.starts_with("<?") {
            match xml[i + 2..].find("?>") {
                Some(e) => i += 2 + e + 2,
                None => break,
            }
        } else if here.as_bytes().get(1) == Some(&b'/') {
            let Some(end) = xml[i + 2..].find('>').map(|e| e + i + 2) else { break };
            let name = xml[i + 2..end].trim().to_owned();
            i = end + 1;
            if hidden > 0 {
                hidden -= 1;
                continue;
            }
            let Some(at) = stack.iter().rposition(|e| e.name == name) else { continue };
            while stack.len() > at {
                close_top(&mut stack, &mut root);
            }
            // The root element is closed. The rest of the text is not part of the document.
            if at == 0 {
                break;
            }
        } else {
            let Some(tag) = read_tag(xml, i) else {
                add_text(&mut stack, hidden, "<");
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
            let el = XmlElement { name: tag.name, attrs: tag.attrs, children: Vec::new(), text: String::new() };
            if tag.empty {
                match stack.last_mut() {
                    Some(top) => top.children.push(el),
                    None => {
                        if root.is_none() {
                            root = Some(el);
                        }
                        break;
                    }
                }
            } else if stack.is_empty() && root.is_some() {
                break;
            } else {
                stack.push(el);
            }
        }
    }
    while !stack.is_empty() {
        close_top(&mut stack, &mut root);
    }
    root
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_elements_attributes_and_text() {
        let x = parse_xml("<?xml version=\"1.0\"?>\n<!-- c --><a x='1' y=\"a&amp;b\"><b>t&lt;1</b><c/><![CDATA[<raw>]]></a>").unwrap();
        assert_eq!(x.name, "a");
        assert_eq!((x.attr("x"), x.attr("y")), ("1", "a&b"));
        assert_eq!(x.children.len(), 2);
        assert_eq!(x.child("b").unwrap().text, "t<1");
        assert_eq!(x.text, "<raw>");
    }

    #[test]
    fn never_expands_a_dtd_entity() {
        let x = parse_xml("<!DOCTYPE a [<!ENTITY e SYSTEM \"file:///etc/passwd\">]><a>&e;&#65;&#x42;</a>").unwrap();
        assert_eq!(x.text, "&e;AB");
    }

    #[test]
    fn a_document_that_stops_early_gives_what_it_has() {
        let x = parse_xml("<a><b x=\"1\"><c>text").unwrap();
        assert_eq!(x.name, "a");
        assert_eq!(x.child("b").unwrap().child("c").unwrap().text, "text");
        assert!(parse_xml("no element here").is_none());
    }

    #[test]
    fn stops_after_the_root() {
        let x = parse_xml("<a/><b/>").unwrap();
        assert_eq!(x.name, "a");
        let y = parse_xml("<a><b/></a><junk>").unwrap();
        assert_eq!(y.children.len(), 1);
    }

    #[test]
    fn deep_documents_do_not_overflow() {
        let deep = "<a>".repeat(5000);
        let x = parse_xml(&deep).unwrap();
        let mut d = 0;
        let mut n = &x;
        while let Some(c) = n.children.first() {
            d += 1;
            n = c;
        }
        assert_eq!(d, MAX_DEPTH - 1);
    }
}
