//! What Moss reads of Java sources and class files: the package and the types of a source file,
//! its main methods, the line tables of class files, and the names of types.
//!
//! Nothing here runs a program. A source file is read as text, with its comments and literals
//! blanked, so a word in a comment never counts.

use crate::jdwp::{LineEntry, decode_modified_utf8};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

const MAX_SOURCES: usize = 20_000;
const MAX_ENTRIES: usize = 400_000;
const MAX_CLASS_FILES: usize = 500;
const SKIP_DIRS: &[&str] = &["build", "target", "out", ".git", "node_modules", ".gradle"];

pub fn primitive_name(c: char) -> Option<&'static str> {
    Some(match c {
        'B' => "byte",
        'C' => "char",
        'D' => "double",
        'F' => "float",
        'I' => "int",
        'J' => "long",
        'S' => "short",
        'Z' => "boolean",
        'V' => "void",
        _ => return None,
    })
}

/// The Java name of a type signature: "I" is "int", "[Ljava/lang/String;" is "java.lang.String[]".
pub fn type_name(signature: &str) -> String {
    let dims = signature.chars().take_while(|c| *c == '[').count();
    let base = &signature[dims..];
    let name = if base.starts_with('L') && base.ends_with(';') {
        base[1..base.len() - 1].replace('/', ".")
    } else if base.len() == 1 {
        base.chars().next().and_then(primitive_name).map_or_else(|| base.to_owned(), str::to_owned)
    } else {
        base.to_owned()
    };
    format!("{name}{}", "[]".repeat(dims))
}

pub fn simple_name(binary: &str) -> &str {
    binary.rsplit('.').next().unwrap_or(binary)
}

pub fn package_of(binary: &str) -> &str {
    binary.rfind('.').map_or("", |i| &binary[..i])
}

pub fn is_internal_class(name: &str) -> bool {
    ["java.", "javax.", "jdk.", "sun."].iter().any(|p| name.starts_with(p))
}

pub fn float_text(v: f64, single: bool) -> String {
    if v.is_nan() {
        return "NaN".into();
    }
    if v.is_infinite() {
        return if v > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if v == 0.0 && v.is_sign_negative() {
        return "-0.0".into();
    }
    let s = if single { format!("{}", v as f32) } else { format!("{v}") };
    if s.contains(['.', 'e', 'E']) { s } else { format!("{s}.0") }
}

pub fn char_text(code: u16) -> String {
    match code {
        0x27 => "'\\''".into(),
        0x5c => "'\\\\'".into(),
        10 => "'\\n'".into(),
        13 => "'\\r'".into(),
        9 => "'\\t'".into(),
        c if c < 0x20 || c == 0x7f || (0xd800..0xe000).contains(&c) => format!("'\\u{c:04x}'"),
        c => format!("'{}'", char::from_u32(u32::from(c)).unwrap_or('\u{fffd}')),
    }
}

pub fn quote(text: &str) -> String {
    let cut: String = text.chars().take(crate::types::VALUE_MAX).collect();
    serde_json::to_string(&cut).unwrap_or_default()
}

fn is_ident_start(c: char) -> bool {
    c.is_alphabetic() || c == '_' || c == '$'
}

fn is_ident_part(c: char) -> bool {
    is_ident_start(c) || c.is_numeric()
}

/// The code of a Java file with blanks for its comments and literals. Lines stay where they are.
pub fn strip_java(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let n = chars.len();
    let mut out = String::with_capacity(text.len());
    let blank = |out: &mut String, from: usize, to: usize| {
        for c in &chars[from..to] {
            out.push(if *c == '\n' { '\n' } else { ' ' });
        }
    };
    let starts = |i: usize, s: &str| s.chars().enumerate().all(|(k, c)| chars.get(i + k) == Some(&c));
    let find = |from: usize, s: &str| -> Option<usize> { (from..n).find(|i| starts(*i, s)) };
    let mut i = 0;
    while i < n {
        let c = chars[i];
        let end: Option<usize> = if c == '/' && chars.get(i + 1) == Some(&'/') {
            Some((i..n).find(|k| chars[*k] == '\n').unwrap_or(n))
        } else if c == '/' && chars.get(i + 1) == Some(&'*') {
            Some(find(i + 2, "*/").map_or(n, |e| e + 2))
        } else if c == '"' && starts(i, "\"\"\"") {
            Some(find(i + 3, "\"\"\"").map_or(n, |e| e + 3))
        } else if c == '"' || c == '\'' {
            let mut j = i + 1;
            while j < n && chars[j] != c && chars[j] != '\n' {
                j += if chars[j] == '\\' { 2 } else { 1 };
            }
            Some((j + 1).min(n))
        } else {
            None
        };
        match end {
            Some(e) => {
                blank(&mut out, i, e);
                i = e;
            }
            None => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct JavaOutline {
    /// "com.shop", or "" for the default package.
    pub pkg: String,
    /// The top-level types, for example ["Ledger"].
    pub tops: Vec<String>,
    /// The binary names of the top-level and member types: "com.shop.Ledger", "com.shop.Ledger$Entry".
    pub types: Vec<String>,
}

const TYPE_WORDS: &[&str] = &["class", "interface", "enum", "record"];

const JAVA_WORDS: &[&str] = &[
    "abstract", "assert", "boolean", "break", "byte", "case", "catch", "char", "class", "const", "continue", "default", "do", "double", "else", "enum",
    "extends", "final", "finally", "float", "for", "goto", "if", "implements", "import", "instanceof", "int", "interface", "long", "native", "new",
    "package", "private", "protected", "public", "return", "short", "static", "strictfp", "super", "switch", "synchronized", "throw", "throws",
    "transient", "try", "void", "volatile", "while",
];

pub fn is_java_word(w: &str) -> bool {
    JAVA_WORDS.contains(&w)
}

/// The tokens of cleaned code: names, and the characters `{}();.@<>=,`.
fn tokens_of(clean: &str) -> Vec<String> {
    let chars: Vec<char> = clean.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if is_ident_start(c) {
            let mut j = i + 1;
            while j < chars.len() && is_ident_part(chars[j]) {
                j += 1;
            }
            out.push(chars[i..j].iter().collect());
            i = j;
        } else {
            if "{}();.@<>=,".contains(c) {
                out.push(c.to_string());
            }
            i += 1;
        }
    }
    out
}

/// The package named by the tokens: `package a.b.c ;`.
fn package_of_tokens(tokens: &[String]) -> String {
    let Some(at) = tokens.iter().position(|t| t == "package") else { return String::new() };
    let mut name = String::new();
    let mut i = at + 1;
    let mut expect_name = true;
    while i < tokens.len() {
        let t = &tokens[i];
        if expect_name && t.chars().next().is_some_and(is_ident_start) {
            name.push_str(t);
            expect_name = false;
        } else if !expect_name && t == "." {
            name.push('.');
            expect_name = true;
        } else if !expect_name && t == ";" {
            return name;
        } else {
            return String::new();
        }
        i += 1;
    }
    String::new()
}

/// Read the package and the type names of a Java file. Local and anonymous classes have no name
/// here (their binary names have a number).
pub fn java_outline(text: &str) -> JavaOutline {
    let clean = strip_java(text);
    let tokens = tokens_of(&clean);
    let pkg = package_of_tokens(&tokens);
    let mut tops: Vec<String> = Vec::new();
    let mut types: Vec<String> = Vec::new();
    // For each open brace: the binary name of the type that it opens, or None.
    let mut stack: Vec<Option<String>> = Vec::new();
    let mut pending: Option<String> = None;
    let mut i = 0;
    while i < tokens.len() {
        let t = tokens[i].as_str();
        if t == "{" {
            stack.push(pending.take());
            i += 1;
            continue;
        }
        if t == "}" {
            stack.pop();
            i += 1;
            continue;
        }
        if !TYPE_WORDS.contains(&t) || (i > 0 && tokens[i - 1] == ".") {
            i += 1;
            continue;
        }
        let Some(name) = tokens.get(i + 1) else { break };
        if !name.chars().next().is_some_and(is_ident_start) || is_java_word(name) {
            i += 1;
            continue;
        }
        // "record" is a keyword only before a name and its components.
        if t == "record" && !matches!(tokens.get(i + 2).map(String::as_str), Some("(") | Some("<")) {
            i += 1;
            continue;
        }
        if stack.is_empty() {
            tops.push(name.clone());
            let binary = if pkg.is_empty() { name.clone() } else { format!("{pkg}.{name}") };
            types.push(binary.clone());
            pending = Some(binary);
        } else {
            let parent = stack.last().cloned().flatten();
            pending = parent.map(|p| format!("{p}${name}"));
            if let Some(p) = &pending {
                types.push(p.clone());
            }
        }
        i += 2;
    }
    let mut seen = std::collections::HashSet::new();
    tops.retain(|t| seen.insert(t.clone()));
    let mut seen = std::collections::HashSet::new();
    types.retain(|t| seen.insert(t.clone()));
    JavaOutline { pkg, tops, types }
}

#[derive(Debug, Clone)]
#[allow(dead_code)]
pub struct JavaMainFact {
    /// The binary name of the class: "com.example.App", or "com.example.App$Cli".
    pub class_name: String,
    /// The line of the name "main", from 1.
    pub line: usize,
}

#[derive(Debug, Clone, Default)]
#[allow(dead_code)]
pub struct JavaFacts {
    pub pkg: String,
    pub types: Vec<String>,
    pub mains: Vec<JavaMainFact>,
}

struct TypeInfo {
    binary: String,
    kind: &'static str,
    member: bool,
}

const MAIN_MODIFIERS: &[&str] = &["public", "static", "final", "synchronized", "strictfp"];

/// The parameter of a main method: String[] a, String... a, String a[], with "final" or annotations.
fn is_main_param(p: &str) -> bool {
    let mut s = p.trim();
    loop {
        if let Some(r) = s.strip_prefix("final")
            && r.starts_with(char::is_whitespace) {
                s = r.trim_start();
                continue;
            }
        if let Some(r) = s.strip_prefix('@') {
            let end = r.find(char::is_whitespace).unwrap_or(r.len());
            if end > 0 && r[..end].chars().all(|c| is_ident_part(c) || c == '.') {
                s = r[end..].trim_start();
                continue;
            }
        }
        break;
    }
    let s = s.strip_prefix("java.lang.").unwrap_or(s);
    let Some(rest) = s.strip_prefix("String") else { return false };
    let rest = rest.trim_start();
    let ident = |t: &str| !t.is_empty() && t.chars().next().is_some_and(is_ident_start) && t.chars().all(is_ident_part);
    if let Some(r) = rest.strip_prefix("[") {
        let r = r.trim_start();
        return r.strip_prefix(']').is_some_and(|r| ident(r.trim()));
    }
    if let Some(r) = rest.strip_prefix("...") {
        return ident(r.trim());
    }
    // String a[]
    if let Some(r) = rest.strip_suffix(']') {
        let r = r.trim_end();
        if let Some(r) = r.strip_suffix('[') {
            return ident(r.trim());
        }
    }
    false
}

/// The facts of one Java file: its package, its types and its main methods. Comments and strings
/// do not count.
pub fn scan_java(source: &str) -> JavaFacts {
    let t: Vec<char> = strip_java(source).chars().collect();
    let n = t.len();
    let line_at = |at: usize| t[..at.min(n)].iter().filter(|c| **c == '\n').count() + 1;
    let is_space = |c: char| matches!(c, ' ' | '\t' | '\n' | '\r' | '\u{c}');
    let skip_space = |mut j: usize| {
        while j < n && is_space(t[j]) {
            j += 1;
        }
        j
    };
    let read_ident = |mut j: usize| {
        if j < n && is_ident_start(t[j]) {
            j += 1;
            while j < n && is_ident_part(t[j]) {
                j += 1;
            }
        }
        j
    };
    let read_qualified = |from: usize| {
        let mut j = read_ident(from);
        while j > from && t.get(j) == Some(&'.') && t.get(j + 1).is_some_and(|c| is_ident_start(*c)) {
            j = read_ident(j + 1);
        }
        j
    };
    let close_paren = |open: usize| {
        let mut depth = 0i32;
        for (j, c) in t.iter().enumerate().skip(open) {
            if *c == '(' {
                depth += 1;
            } else if *c == ')' {
                depth -= 1;
                if depth == 0 {
                    return j;
                }
            }
        }
        n
    };
    let prev_char = |at: usize| {
        let mut j = at as isize - 1;
        while j >= 0 && is_space(t[j as usize]) {
            j -= 1;
        }
        if j >= 0 { Some(t[j as usize]) } else { None }
    };
    let text = |a: usize, b: usize| -> String { t[a..b.min(n)].iter().collect() };

    let mut pkg = String::new();
    let mut stack: Vec<Option<usize>> = Vec::new();
    let mut types: Vec<TypeInfo> = Vec::new();
    let mut mains: Vec<JavaMainFact> = Vec::new();
    let mut pending: Option<usize> = None;
    let mut words: Vec<String> = Vec::new();
    let mut i = 0;
    while i < n {
        let c = t[i];
        if c == '{' {
            stack.push(pending.take());
            words.clear();
            i += 1;
        } else if c == '}' {
            stack.pop();
            pending = None;
            words.clear();
            i += 1;
        } else if c == ';' {
            pending = None;
            words.clear();
            i += 1;
        } else if c == '@' {
            let start = skip_space(i + 1);
            let end = read_qualified(start);
            let name = text(start, end);
            if name == "interface" {
                let ns = skip_space(end);
                let ne = read_ident(ns);
                if ne > ns {
                    let parent = stack.last().copied().flatten();
                    let member = stack.last().is_none() || parent.is_some_and(|p| types[p].member);
                    let binary = declared(&types, parent, member, &pkg, &text(ns, ne));
                    types.push(TypeInfo { binary, kind: "annotation", member });
                    pending = Some(types.len() - 1);
                    words.clear();
                }
                i = ne.max(end);
                continue;
            }
            // The arguments of an annotation are not part of the declaration.
            let mut j = skip_space(end);
            if t.get(j) == Some(&'(') {
                j = close_paren(j) + 1;
            }
            i = j.max(i + 1);
        } else if is_ident_start(c) && !(i > 0 && is_ident_part(t[i - 1])) {
            let end = read_ident(i);
            let word = text(i, end);
            if (word == "package" || word == "import") && stack.is_empty() {
                let mut start = skip_space(end);
                let first = read_ident(start);
                if word == "import" && text(start, first) == "static" {
                    start = skip_space(first);
                }
                let stop = read_qualified(start);
                if word == "package" {
                    pkg = text(start, stop);
                }
                i = stop.max(end);
                continue;
            }
            if TYPE_WORDS.contains(&word.as_str()) && prev_char(i) != Some('.') {
                let ns = skip_space(end);
                let ne = read_ident(ns);
                let after = t.get(skip_space(ne)).copied();
                // "record" is a word of the language only before a name and "(" or "<".
                if ne > ns && (word != "record" || after == Some('(') || after == Some('<')) {
                    let parent = stack.last().copied().flatten();
                    let member = stack.last().is_none() || parent.is_some_and(|p| types[p].member);
                    let binary = if member { declared(&types, parent, member, &pkg, &text(ns, ne)) } else { String::new() };
                    let kind = match word.as_str() {
                        "class" => "class",
                        "interface" => "interface",
                        "enum" => "enum",
                        _ => "record",
                    };
                    types.push(TypeInfo { binary, kind, member });
                    pending = Some(types.len() - 1);
                    words.clear();
                    i = ne;
                    continue;
                }
            }
            let open = skip_space(end);
            if t.get(open) == Some(&'(') {
                // "name(" directly in the body of a type: a method, a constructor or a call in an initializer.
                if let Some(Some(frame)) = stack.last() {
                    let info = &types[*frame];
                    if info.member && word == "main" {
                        let modifiers = &words[..words.len().saturating_sub(1)];
                        let ok_void = words.last().map(String::as_str) == Some("void");
                        if ok_void
                            && modifiers.iter().any(|w| w == "static")
                            && modifiers.iter().all(|w| MAIN_MODIFIERS.contains(&w.as_str()))
                            // The methods of an interface are public without the word.
                            && (modifiers.iter().any(|w| w == "public") || info.kind == "interface")
                            && is_main_param(&text(open + 1, close_paren(open)))
                        {
                            mains.push(JavaMainFact { class_name: info.binary.clone(), line: line_at(i) });
                        }
                    }
                }
            }
            words.push(word);
            i = end;
        } else {
            i += 1;
        }
    }
    JavaFacts { pkg, types: types.iter().filter(|t| t.member).map(|t| t.binary.clone()).collect(), mains }
}

fn declared(types: &[TypeInfo], parent: Option<usize>, member: bool, pkg: &str, name: &str) -> String {
    if !member {
        return String::new();
    }
    match parent {
        Some(p) => format!("{}${name}", types[p].binary),
        None if pkg.is_empty() => name.to_owned(),
        None => format!("{pkg}.{name}"),
    }
}

// ---------------------------------------------------------------------------------------------
// Lines and code: line tables of the JVM or of the class files

#[derive(Debug, Clone)]
pub struct MethodLines {
    pub id: u64,
    pub name: String,
    pub lines: Vec<LineEntry>,
}

pub type Hit = (u64, i64);

fn exact_hits(methods: &[MethodLines], line: i32) -> Vec<Hit> {
    let mut hits = Vec::new();
    for m in methods {
        let best = m.lines.iter().filter(|e| e.line == line).map(|e| e.index).min();
        if let Some(b) = best {
            hits.push((m.id, b));
        }
    }
    hits
}

pub fn exact_hits_pub(methods: &[MethodLines], line: i32) -> Vec<Hit> {
    exact_hits(methods, line)
}

/// The line where a breakpoint really goes: the line itself when it has code, else the next line
/// with code in a method that holds the line. None when no method holds the line.
pub fn resolve_line(methods: &[MethodLines], line: i32) -> Option<(i32, Vec<Hit>)> {
    let exact = exact_hits(methods, line);
    if !exact.is_empty() {
        return Some((line, exact));
    }
    let mut next = i32::MAX;
    for m in methods {
        // Constructors and static initializers also hold the lines of field initializers.
        if m.name == "<init>" || m.name == "<clinit>" || m.lines.is_empty() {
            continue;
        }
        let min = m.lines.iter().map(|e| e.line).min().unwrap_or(i32::MAX);
        let max = m.lines.iter().map(|e| e.line).max().unwrap_or(i32::MIN);
        // The line of the method name is one line above its first statement.
        if line < min - 1 || line > max {
            continue;
        }
        for e in &m.lines {
            if e.line > line && e.line < next {
                next = e.line;
            }
        }
    }
    if next == i32::MAX {
        return None;
    }
    Some((next, exact_hits(methods, next)))
}

#[derive(Debug, Clone)]
pub struct ClassFileInfo {
    /// The binary name, for example "com.shop.Ledger$Entry".
    pub name: String,
    pub source_file: Option<String>,
    pub methods: Vec<MethodLines>,
}

struct Cur<'a> {
    b: &'a [u8],
    p: usize,
}

impl Cur<'_> {
    fn u1(&mut self) -> Option<u8> {
        let v = *self.b.get(self.p)?;
        self.p += 1;
        Some(v)
    }

    fn u2(&mut self) -> Option<u16> {
        let v = u16::from_be_bytes([*self.b.get(self.p)?, *self.b.get(self.p + 1)?]);
        self.p += 2;
        Some(v)
    }

    fn u4(&mut self) -> Option<u32> {
        let s = self.b.get(self.p..self.p + 4)?;
        let v = u32::from_be_bytes([s[0], s[1], s[2], s[3]]);
        self.p += 4;
        Some(v)
    }

    fn skip(&mut self, n: usize) -> Option<()> {
        self.p = self.p.checked_add(n)?;
        (self.p <= self.b.len()).then_some(())
    }
}

/// Read the name, the SourceFile attribute and the line tables of a class file. None when it is
/// not one.
pub fn read_class_file(buf: &[u8]) -> Option<ClassFileInfo> {
    let mut c = Cur { b: buf, p: 0 };
    if c.u4()? != 0xcafe_babe {
        return None;
    }
    c.skip(4)?;
    let count = c.u2()? as usize;
    let mut utf8: HashMap<usize, String> = HashMap::new();
    let mut classes: HashMap<usize, usize> = HashMap::new();
    let mut i = 1;
    while i < count {
        match c.u1()? {
            1 => {
                let length = c.u2()? as usize;
                let slice = buf.get(c.p..c.p + length)?;
                utf8.insert(i, decode_modified_utf8(slice));
                c.skip(length)?;
            }
            7 => {
                classes.insert(i, c.u2()? as usize);
            }
            8 | 16 | 19 | 20 => c.skip(2)?,
            3 | 4 | 9 | 10 | 11 | 12 | 17 | 18 => c.skip(4)?,
            5 | 6 => {
                c.skip(8)?;
                i += 1;
            }
            15 => c.skip(3)?,
            _ => return None,
        }
        i += 1;
    }
    c.skip(2)?;
    let this_class = c.u2()? as usize;
    c.skip(2)?;
    let interfaces = c.u2()? as usize;
    c.skip(2 * interfaces)?;
    let fields = c.u2()?;
    for _ in 0..fields {
        c.skip(6)?;
        let n = c.u2()?;
        for _ in 0..n {
            c.skip(2)?;
            let length = c.u4()? as usize;
            c.skip(length)?;
        }
    }
    let mut methods = Vec::new();
    let method_count = c.u2()?;
    for _ in 0..method_count {
        c.skip(2)?;
        let name = utf8.get(&(c.u2()? as usize)).cloned().unwrap_or_else(|| "?".into());
        c.skip(2)?;
        let mut lines = Vec::new();
        let attributes = c.u2()?;
        for _ in 0..attributes {
            let attribute = utf8.get(&(c.u2()? as usize)).cloned();
            let length = c.u4()? as usize;
            let end = c.p.checked_add(length)?;
            if attribute.as_deref() == Some("Code") {
                c.skip(4)?;
                let code_length = c.u4()? as usize;
                c.skip(code_length)?;
                let handlers = c.u2()? as usize;
                c.skip(8 * handlers)?;
                let inner = c.u2()?;
                for _ in 0..inner {
                    let inner_name = utf8.get(&(c.u2()? as usize)).cloned();
                    let inner_length = c.u4()? as usize;
                    let inner_end = c.p.checked_add(inner_length)?;
                    if inner_name.as_deref() == Some("LineNumberTable") {
                        let n = c.u2()?;
                        for _ in 0..n {
                            lines.push(LineEntry { index: i64::from(c.u2()?), line: i32::from(c.u2()?) });
                        }
                    }
                    c.p = inner_end;
                }
            }
            c.p = end;
        }
        methods.push(MethodLines { id: 0, name, lines });
    }
    let mut source_file = None;
    let class_attributes = c.u2()?;
    for _ in 0..class_attributes {
        let attribute = utf8.get(&(c.u2()? as usize)).cloned();
        let length = c.u4()? as usize;
        if attribute.as_deref() == Some("SourceFile") {
            let idx = u16::from_be_bytes([*buf.get(c.p)?, *buf.get(c.p + 1)?]) as usize;
            source_file = utf8.get(&idx).cloned();
        }
        c.skip(length)?;
    }
    let name = utf8.get(classes.get(&this_class)?)?;
    Some(ClassFileInfo { name: name.replace('/', "."), source_file, methods })
}

/// The class files of the top-level types of a source file, from the first folder of the
/// classpath that has them.
pub fn class_files_for(classpath: &[String], pkg: &str, tops: &[String], source_name: &str) -> Vec<ClassFileInfo> {
    let mut dir_parts = PathBuf::new();
    for p in pkg.split('.').filter(|p| !p.is_empty()) {
        dir_parts.push(p);
    }
    for entry in classpath {
        let dir = Path::new(entry).join(&dir_parts);
        // Not a folder (a jar), or no such package in it.
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<String> = rd.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        let mut out = Vec::new();
        for n in names {
            if !n.ends_with(".class") || out.len() >= MAX_CLASS_FILES {
                continue;
            }
            let top = n.trim_end_matches(".class").split('$').next().unwrap_or("").to_owned();
            if !tops.contains(&top) {
                continue;
            }
            let file = dir.join(&n);
            let Ok(meta) = std::fs::metadata(&file) else { continue };
            if !meta.is_file() || meta.len() > 8 * 1024 * 1024 {
                continue;
            }
            let Ok(bytes) = std::fs::read(&file) else { continue };
            if let Some(parsed) = read_class_file(&bytes)
                && (parsed.source_file.is_none() || parsed.source_file.as_deref() == Some(source_name)) {
                    out.push(parsed);
                }
        }
        if !out.is_empty() {
            return out;
        }
    }
    Vec::new()
}

// ---------------------------------------------------------------------------------------------
// The source files of the repo

/// The .java files of the repo, by file name.
#[derive(Default)]
pub struct SourceIndex {
    by_name: HashMap<String, Vec<PathBuf>>,
    packages: Mutex<HashMap<PathBuf, Option<String>>>,
    found: Mutex<HashMap<String, Option<PathBuf>>>,
}

impl SourceIndex {
    pub fn build(root: &Path, deadline: std::time::Instant) -> Self {
        let mut me = Self::default();
        let mut queue = std::collections::VecDeque::from([root.to_path_buf()]);
        let mut entries = 0usize;
        let mut count = 0usize;
        while let Some(dir) = queue.pop_front() {
            if std::time::Instant::now() >= deadline {
                break;
            }
            let Ok(rd) = std::fs::read_dir(&dir) else { continue };
            for e in rd.flatten() {
                entries += 1;
                if entries > MAX_ENTRIES {
                    return me;
                }
                let name = e.file_name().to_string_lossy().into_owned();
                // Symbolic links are neither files nor folders here: the walk stays in the repo.
                let Ok(ft) = e.file_type() else { continue };
                if ft.is_dir() {
                    if !SKIP_DIRS.contains(&name.as_str()) {
                        queue.push_back(e.path());
                    }
                } else if ft.is_file() && name.ends_with(".java") {
                    me.by_name.entry(name).or_default().push(e.path());
                    count += 1;
                    if count >= MAX_SOURCES {
                        return me;
                    }
                }
            }
        }
        me
    }

    /// The absolute path of a source file, from its package and its file name.
    pub fn find(&self, pkg: &str, file_name: &str) -> Option<PathBuf> {
        let key = format!("{pkg}/{file_name}");
        if let Some(v) = self.found.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
            return v.clone();
        }
        let r = self.lookup(pkg, file_name);
        self.found.lock().unwrap_or_else(|e| e.into_inner()).insert(key, r.clone());
        r
    }

    fn lookup(&self, pkg: &str, file_name: &str) -> Option<PathBuf> {
        let all = self.by_name.get(file_name)?;
        let mut suffix = PathBuf::new();
        for p in pkg.split('.').filter(|p| !p.is_empty()) {
            suffix.push(p);
        }
        suffix.push(file_name);
        let by_path: Vec<&PathBuf> = all.iter().filter(|p| p.ends_with(&suffix)).collect();
        if by_path.len() == 1 && !pkg.is_empty() {
            return Some(by_path[0].clone());
        }
        let mut candidates: Vec<&PathBuf> = if by_path.is_empty() { all.iter().collect() } else { by_path };
        candidates.sort_by_key(|p| p.as_os_str().len());
        candidates.into_iter().find(|c| self.package_of_file(c).as_deref() == Some(pkg)).cloned()
    }

    fn package_of_file(&self, file: &Path) -> Option<String> {
        if let Some(v) = self.packages.lock().unwrap_or_else(|e| e.into_inner()).get(file) {
            return v.clone();
        }
        let r = (|| {
            let meta = std::fs::metadata(file).ok()?;
            if meta.len() > 4 * 1024 * 1024 {
                return None;
            }
            Some(java_outline(&std::fs::read_to_string(file).ok()?).pkg)
        })();
        self.packages.lock().unwrap_or_else(|e| e.into_inner()).insert(file.to_owned(), r.clone());
        r
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn type_names() {
        assert_eq!(type_name("I"), "int");
        assert_eq!(type_name("[[J"), "long[][]");
        assert_eq!(type_name("[Ljava/lang/String;"), "java.lang.String[]");
        assert_eq!(type_name("Lcom/shop/App$Inner;"), "com.shop.App$Inner");
        assert_eq!(simple_name("com.shop.App"), "App");
        assert_eq!(package_of("com.shop.App"), "com.shop");
        assert_eq!(package_of("App"), "");
        assert!(is_internal_class("java.util.HashMap") && !is_internal_class("com.shop.A"));
    }

    #[test]
    fn value_texts() {
        assert_eq!(float_text(1.0, false), "1.0");
        assert_eq!(float_text(0.1, true), "0.1");
        assert_eq!(float_text(f64::NAN, false), "NaN");
        assert_eq!(float_text(-0.0, false), "-0.0");
        assert_eq!(char_text(0x41), "'A'");
        assert_eq!(char_text(10), "'\\n'");
        assert_eq!(char_text(1), "'\\u0001'");
        assert_eq!(quote("a\"b"), "\"a\\\"b\"");
    }

    const SRC: &str = "// package fake;\npackage com.shop;\n\nimport java.util.*;\n\npublic class Ledger {\n  static String s = \"class Fake {\";\n  public static void main(String[] args) {\n    Runnable r = new Runnable() { public void run() {} };\n  }\n  static class Entry {\n    public static void main(final String... a) {}\n  }\n  interface Hook { }\n  record Pair(int a, int b) {}\n  void helper() { class Local {} }\n}\nclass Other { static void main(String[] args) {} public static void main(int x) {} }\n";

    #[test]
    fn outline_and_mains() {
        let o = java_outline(SRC);
        assert_eq!(o.pkg, "com.shop");
        assert_eq!(o.tops, ["Ledger", "Other"]);
        assert_eq!(o.types, ["com.shop.Ledger", "com.shop.Ledger$Entry", "com.shop.Ledger$Hook", "com.shop.Ledger$Pair", "com.shop.Other"]);
        let f = scan_java(SRC);
        let mains: Vec<(&str, usize)> = f.mains.iter().map(|m| (m.class_name.as_str(), m.line)).collect();
        assert_eq!(mains, [("com.shop.Ledger", 8), ("com.shop.Ledger$Entry", 12)]);
        assert_eq!(f.pkg, "com.shop");
    }

    #[test]
    fn main_parameters() {
        for yes in ["String[] args", "String... a", "String a[]", "final String[] a", "@Nullable String[] a", "java.lang.String[] a"] {
            assert!(is_main_param(yes), "{yes}");
        }
        for no in ["int x", "String a", "List<String> a", "String[] a, int b", ""] {
            assert!(!is_main_param(no), "{no}");
        }
    }

    #[test]
    fn lines_resolve_to_code() {
        let ms = vec![
            MethodLines { id: 1, name: "run".into(), lines: vec![LineEntry { index: 0, line: 10 }, LineEntry { index: 5, line: 12 }] },
            MethodLines { id: 2, name: "<init>".into(), lines: vec![LineEntry { index: 0, line: 4 }] },
        ];
        assert_eq!(resolve_line(&ms, 12).unwrap().0, 12);
        // A line with no code goes to the next line with code, in a method that holds it.
        assert_eq!(resolve_line(&ms, 11).unwrap().0, 12);
        assert_eq!(resolve_line(&ms, 9).unwrap().0, 10);
        assert!(resolve_line(&ms, 30).is_none());
        // A constructor line is exact only.
        assert_eq!(resolve_line(&ms, 4).unwrap().1, vec![(2, 0)]);
    }

    #[test]
    fn reads_a_real_class_file_when_javac_is_here() {
        let Some(javac) = crate::proc::find_program("javac", &crate::proc::search_path(Path::new("/nonexistent"))) else { return };
        let d = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("src/com/shop")).unwrap();
        std::fs::write(d.path().join("src/com/shop/Ledger.java"), "package com.shop;\npublic class Ledger {\n  int f(int x) {\n    int y = x * 2;\n    return y;\n  }\n  static class In { void g() {} }\n}\n").unwrap();
        let out = std::process::Command::new(javac).args(["-g", "-d"]).arg(d.path().join("out")).arg(d.path().join("src/com/shop/Ledger.java")).output().unwrap();
        assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
        let files = class_files_for(&[d.path().join("out").to_string_lossy().into_owned()], "com.shop", &["Ledger".to_owned()], "Ledger.java");
        let mut names: Vec<&str> = files.iter().map(|c| c.name.as_str()).collect();
        names.sort_unstable();
        assert_eq!(names, ["com.shop.Ledger", "com.shop.Ledger$In"]);
        let ledger = files.iter().find(|c| c.name == "com.shop.Ledger").unwrap();
        let f = ledger.methods.iter().find(|m| m.name == "f").unwrap();
        assert_eq!(f.lines.iter().map(|l| l.line).collect::<Vec<_>>(), [4, 5]);
        assert_eq!(ledger.source_file.as_deref(), Some("Ledger.java"));
        // A file that is not a class file.
        assert!(read_class_file(b"not a class").is_none());
    }

    #[test]
    fn source_index_finds_by_package() {
        let d = tempfile::tempdir().unwrap();
        for (p, text) in [("a/App.java", "package a;\nclass App {}"), ("b/App.java", "package b;\nclass App {}"), ("build/c/App.java", "package c;\nclass App {}")] {
            let f = d.path().join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, text).unwrap();
        }
        let idx = SourceIndex::build(d.path(), std::time::Instant::now() + std::time::Duration::from_secs(5));
        assert!(idx.find("b", "App.java").unwrap().ends_with("b/App.java"));
        assert!(idx.find("a", "App.java").unwrap().ends_with("a/App.java"));
        // The build folder is not indexed.
        assert!(idx.find("c", "App.java").is_none());
        assert!(idx.find("a", "Missing.java").is_none());
    }
}
