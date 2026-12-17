//! The parsers and the small helpers of the code reader (`syntax.ts` of Rumi). A code file is parsed one
//! time with tree-sitter, and all readers share the tree and the text. Nothing runs, and no package of
//! the project loads.
//!
//! The grammars of tree-sitter name their nodes differently from the grammars of lezer that Rumi used
//! ("call_expression" for "CallExpression"). The readers are written for the names here.
//!
//! Offsets are byte offsets of the text, lines start at 1.

use crate::gauge::types::CodeLanguage;
use tree_sitter::{Node, Parser, Tree};

/// A parsed code file.
pub struct Source {
    pub path: String,
    pub lang: CodeLanguage,
    pub text: String,
    /// The text with each comment replaced by spaces. Lines and offsets stay the same.
    pub code: String,
    /// None when the grammar could not parse the file (then only the text readers work).
    pub tree: Option<Tree>,
    line_starts: Vec<usize>,
}

impl Source {
    /// The line (from 1) of a byte offset.
    pub fn line_at(&self, pos: usize) -> u32 {
        line_in(&self.line_starts, pos)
    }
}

/// The deepest tree level that the readers visit. Deeper parts are rare and stay unread.
pub const MAX_DEPTH: usize = 800;

/// The extension of a path, in lowercase, with the dot.
pub fn ext_of(path: &str) -> String {
    let name = base_of(path);
    match name.rfind('.') {
        Some(dot) if dot > 0 => name[dot..].to_lowercase(),
        _ => String::new(),
    }
}

/// The folder of a path. "" for a file at the root.
pub fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// The file name of a path.
pub fn base_of(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}

/// Join a folder and a relative path, with "." and ".." resolved. None when it leaves the project.
pub fn join_path(base: &str, rel: &str) -> Option<String> {
    let mut parts: Vec<&str> = if base.is_empty() { Vec::new() } else { base.split('/').collect() };
    for part in rel.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

/// The same path in a folder: `in_dir("a", "")` is "a", `in_dir("x", "a")` is "a/x".
pub fn in_dir_name(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

/// True when the path is in the folder (or is the folder). "" holds all paths.
pub fn in_dir(path: &str, dir: &str) -> bool {
    dir.is_empty() || path == dir || (path.starts_with(dir) && path.as_bytes().get(dir.len()) == Some(&b'/'))
}

/// The byte offset where each line starts.
pub fn line_starts(text: &str) -> Vec<usize> {
    let mut starts = vec![0];
    starts.extend(text.bytes().enumerate().filter(|(_, b)| *b == b'\n').map(|(i, _)| i + 1));
    starts
}

/// The line (from 1) of a byte offset, from `line_starts`.
pub fn line_in(starts: &[usize], pos: usize) -> u32 {
    (starts.partition_point(|s| *s <= pos).max(1)) as u32
}

fn is_comment(kind: &str) -> bool {
    matches!(kind, "comment" | "line_comment" | "block_comment")
}

/// Replace each comment with spaces. The line breaks stay, so lines and offsets do not change.
fn blank_comments(text: &str, tree: &Tree) -> String {
    let mut spans: Vec<(usize, usize)> = Vec::new();
    let mut cursor = tree.walk();
    let mut depth = 0usize;
    'walk: loop {
        let node = cursor.node();
        if is_comment(node.kind()) {
            spans.push((node.start_byte(), node.end_byte()));
        } else if depth < MAX_DEPTH && cursor.goto_first_child() {
            depth += 1;
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                continue 'walk;
            }
            if depth == 0 || !cursor.goto_parent() {
                break 'walk;
            }
            depth -= 1;
        }
    }
    if spans.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut from = 0;
    for (a, b) in spans {
        if a < from || b > text.len() || !text.is_char_boundary(a) || !text.is_char_boundary(b) {
            continue;
        }
        out.push_str(&text[from..a]);
        out.extend(text[a..b].chars().map(|c| if c == '\n' { '\n' } else { ' ' }));
        from = b;
    }
    out.push_str(&text[from..]);
    out
}

/// Parse a code file. A file that does not parse still gives a `Source` (with no tree).
pub fn parse_source(path: &str, lang: CodeLanguage, text: &str) -> Source {
    let language: tree_sitter::Language = match lang {
        CodeLanguage::Python => tree_sitter_python::LANGUAGE.into(),
        CodeLanguage::Java => tree_sitter_java::LANGUAGE.into(),
        CodeLanguage::Go => tree_sitter_go::LANGUAGE.into(),
        CodeLanguage::Ts if ext_of(path) == ".tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        CodeLanguage::Ts => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        CodeLanguage::Js => tree_sitter_javascript::LANGUAGE.into(),
    };
    let mut parser = Parser::new();
    let tree = parser.set_language(&language).ok().and_then(|()| parser.parse(text, None));
    let code = tree.as_ref().map_or_else(|| text.to_owned(), |t| blank_comments(text, t));
    Source { path: path.to_owned(), lang, text: text.to_owned(), code, tree, line_starts: line_starts(text) }
}

// ---------------------------------------------------------------------------
// Tree helpers
// ---------------------------------------------------------------------------

/// The text of a node.
pub fn text_of<'a>(src: &'a str, node: Node<'_>) -> &'a str {
    src.get(node.start_byte()..node.end_byte()).unwrap_or("")
}

/// The line (from 1) where a node starts.
pub fn node_line(node: Node<'_>) -> u32 {
    node.start_position().row as u32 + 1
}

// ---------------------------------------------------------------------------
// Text helpers
// ---------------------------------------------------------------------------

/// The text of a node, with its white space made short.
pub fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Words of an identifier, in lowercase: "orderItem" and "order_item" give "order item".
pub fn words(name: &str) -> String {
    let mut out = String::with_capacity(name.len() + 4);
    let mut prev: Option<char> = None;
    for c in name.chars() {
        if c == '_' || c == '-' || c.is_whitespace() {
            out.push(' ');
        } else {
            if c.is_ascii_uppercase() && prev.is_some_and(|p| p.is_ascii_lowercase() || p.is_ascii_digit()) {
                out.push(' ');
            }
            out.push(c);
        }
        prev = Some(c);
    }
    out.split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase()
}

/// The last identifier of a dotted text: "this.cache.byId" gives "byId".
pub fn last_name(text: &str) -> String {
    let trimmed = text.trim_end_matches(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$' || c == '#'));
    let start = trimmed
        .rfind(|c: char| !(c.is_alphanumeric() || c == '_' || c == '$'))
        .map_or(0, |i| i + trimmed[i..].chars().next().map_or(1, char::len_utf8));
    let name = &trimmed[start..];
    if name.is_empty() { text.to_owned() } else { name.to_owned() }
}

const NOT_LIST: &[&str] = &[
    "status", "alias", "canvas", "bus", "news", "series", "always", "props", "params", "options", "settings", "headers",
    "analysis", "axis", "basis", "lens", "gas", "yes", "was", "has", "does", "goes", "its", "is", "us", "as", "vs", "os",
    "res", "ms", "js", "ts", "css", "utils", "this", "tls", "dns", "https", "http", "kwargs", "args",
];

/// True when a name looks like a list: "prices", "orderIds", "queue".
pub fn pluralish(name: &str) -> bool {
    let w = words(name);
    let last = w.rsplit(' ').next().unwrap_or("");
    if last.is_empty() || NOT_LIST.contains(&last) {
        return false;
    }
    if ["list", "array", "arr", "queue", "stack", "items", "rows"].iter().any(|s| last.ends_with(s)) {
        return true;
    }
    last.len() > 2 && last.ends_with('s') && !last.ends_with("ss")
}

/// The value of a string literal: no quotes and no prefix. Escapes stay as they are.
pub fn unquote_string(raw: &str) -> String {
    let t = raw.trim_start_matches(|c: char| "rRbBuUfF".contains(c)).trim_start();
    for q in ["\"\"\"", "'''", "\"", "'", "`"] {
        if let Some(rest) = t.strip_prefix(q)
            && let Some(inner) = rest.strip_suffix(q) {
                return inner.to_owned();
            }
    }
    raw.to_owned()
}

/// The text of a call, made short for a risk: "fetch(PAY_URL)".
pub fn short_call(callee: &str, args: &[String]) -> String {
    let first = flat(args.first().map_or("", String::as_str));
    let head = if first.chars().count() > 40 { format!("{}…", first.chars().take(39).collect::<String>()) } else { first };
    format!("{callee}({head}{})", if args.len() > 1 { ", …" } else { "" })
}

/// The text between the bracket at `open` and its pair, or None. Strings do not count.
pub fn balanced(text: &str, open: usize) -> Option<&str> {
    let bytes = text.as_bytes();
    let mut depth = 0i32;
    let mut quote: Option<u8> = None;
    let mut i = open;
    while i < bytes.len() {
        let c = bytes[i];
        if let Some(q) = quote {
            if c == b'\\' {
                i += 1;
            } else if c == q {
                quote = None;
            }
        } else if matches!(c, b'"' | b'\'' | b'`') {
            quote = Some(c);
        } else if matches!(c, b'(' | b'{' | b'[') {
            depth += 1;
        } else if matches!(c, b')' | b'}' | b']') {
            depth -= 1;
            if depth == 0 {
                return text.get(open + 1..i);
            }
        }
        i += 1;
    }
    None
}

/// The arguments of a call, split at the top-level commas.
pub fn split_args(args: &str) -> Vec<String> {
    let mut out = Vec::new();
    let (mut depth, mut start) = (0i32, 0usize);
    let mut quote: Option<u8> = None;
    let bytes = args.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if let Some(q) = quote {
            if c == b'\\' {
                i += 1;
            } else if c == q {
                quote = None;
            }
        } else if matches!(c, b'"' | b'\'' | b'`') {
            quote = Some(c);
        } else if matches!(c, b'(' | b'[' | b'{') {
            depth += 1;
        } else if matches!(c, b')' | b']' | b'}') {
            depth -= 1;
        } else if c == b',' && depth == 0 {
            out.push(args[start..i].trim().to_owned());
            start = i + 1;
        }
        i += 1;
    }
    let last = args[start.min(args.len())..].trim();
    if !last.is_empty() {
        out.push(last.to_owned());
    }
    out
}

// ---------------------------------------------------------------------------
// More tree helpers, for the language readers
// ---------------------------------------------------------------------------

/// The top node of a source, or None when it has no tree.
pub fn root_of(src: &Source) -> Option<Node<'_>> {
    src.tree.as_ref().map(Tree::root_node)
}

/// All children of a node, with the keywords and the comments.
pub fn kids<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).collect()
}

/// True for a comment node.
pub fn is_comment_node(node: Node<'_>) -> bool {
    is_comment(node.kind())
}

/// The named children of a node that are not comments.
pub fn real_kids<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.named_children(&mut cursor).filter(|c| !is_comment_node(*c)).collect()
}

/// The first child with one of the kinds.
pub fn kid<'t>(node: Node<'t>, kinds: &[&str]) -> Option<Node<'t>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).find(|c| kinds.contains(&c.kind()))
}

/// True when the node has a direct child of the kind (also a keyword such as "async").
pub fn has_kid(node: Node<'_>, kind: &str) -> bool {
    let mut cursor = node.walk();
    node.children(&mut cursor).any(|c| c.kind() == kind)
}

/// The child with a field name.
pub fn field<'t>(node: Node<'t>, name: &str) -> Option<Node<'t>> {
    node.child_by_field_name(name)
}

/// The next sibling that is not a comment.
pub fn next_real<'t>(node: Node<'t>) -> Option<Node<'t>> {
    let mut n = node.next_sibling();
    while let Some(x) = n {
        if !is_comment_node(x) {
            return Some(x);
        }
        n = x.next_sibling();
    }
    None
}

/// The text of the node that a field names, or "".
pub fn field_text<'a>(src: &'a str, node: Node<'_>, name: &str) -> &'a str {
    node.child_by_field_name(name).map_or("", |n| text_of(src, n))
}

/// The names that a node defines or names, for example the parts of a pattern: [k, v]. A node of one of
/// the kinds gives its text. At most 20, in the order of the text; "_" is left out.
pub fn names_in(src: &str, node: Node<'_>, kinds: &[&str]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut stack = vec![(node, 0usize)];
    while let Some((n, depth)) = stack.pop() {
        if kinds.contains(&n.kind()) {
            out.push(text_of(src, n).to_owned());
            if out.len() >= 20 {
                break;
            }
        }
        if depth < MAX_DEPTH {
            let mut cursor = n.walk();
            let children: Vec<Node<'_>> = n.children(&mut cursor).collect();
            for c in children.into_iter().rev() {
                stack.push((c, depth + 1));
            }
        }
    }
    out.retain(|n| n != "_");
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths() {
        assert_eq!(dir_of("a/b/c.ts"), "a/b");
        assert_eq!(dir_of("c.ts"), "");
        assert_eq!(base_of("a/b/c.ts"), "c.ts");
        assert_eq!(join_path("a/b", "../c").as_deref(), Some("a/c"));
        assert_eq!(join_path("", "../c"), None);
        assert!(in_dir("a/b.ts", "a") && in_dir("a", "a") && in_dir("x", "") && !in_dir("ab/c", "a"));
        assert_eq!(ext_of("src/A.TSX"), ".tsx");
        assert_eq!(ext_of(".env"), "");
    }

    #[test]
    fn names() {
        assert_eq!(words("orderItem"), "order item");
        assert_eq!(words("order_item-x"), "order item x");
        assert_eq!(last_name("this.cache.byId"), "byId");
        assert!(pluralish("prices") && pluralish("orderQueue") && !pluralish("status") && !pluralish("class"));
        assert_eq!(unquote_string("\"abc\""), "abc");
        assert_eq!(unquote_string("f'x{y}'"), "x{y}");
        assert_eq!(balanced("f(a, (b), \")\")", 1), Some("a, (b), \")\""));
        assert_eq!(split_args("a, f(b, c), 'x,y'"), ["a", "f(b, c)", "'x,y'"]);
    }

    #[test]
    fn parses_and_blanks_comments() {
        let text = "const a = 1; // note\n/* two\nlines */ let b = 2;\n";
        let src = parse_source("a.ts", CodeLanguage::Ts, text);
        assert!(src.tree.is_some());
        assert_eq!(src.code.len(), text.len());
        assert_eq!(src.code.matches('\n').count(), 3);
        assert!(!src.code.contains("note") && src.code.contains("let b = 2;"));
        assert_eq!(src.line_at(text.find("let").unwrap_or(0)), 3);
        for (path, lang, code) in [
            ("a.py", CodeLanguage::Python, "x = 1  # note\ndef f():\n    pass\n"),
            ("A.java", CodeLanguage::Java, "class A { /* note */ void f() {} }"),
            ("a.go", CodeLanguage::Go, "package a\n// note\nfunc f() {}\n"),
            ("a.js", CodeLanguage::Js, "const x = <div/>; // note\n"),
        ] {
            let s = parse_source(path, lang, code);
            assert!(s.tree.is_some(), "{path}");
            assert!(!s.code.contains("note"), "{path}: {:?}", s.code);
            assert_eq!(s.code.len(), code.len(), "{path}");
        }
    }
}
