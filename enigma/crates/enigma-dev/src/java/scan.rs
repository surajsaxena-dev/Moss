//! The scanner of one Java file (`blankJava` and `scanJava` of Rumi's `devtools/java.ts`): its package, its
//! types, its main methods and its JUnit test methods. A small tokenizer replaces the comments and the
//! strings with spaces (the lines stay where they are), so text in a comment or a string never counts.
//!
//! The scanner works on the bytes of the text. Every byte of a non-ASCII character counts as a letter of
//! a name, so a name with accents stays whole, and no slice cuts a character in two.

use regex::Regex;
use serde::Serialize;
use std::sync::LazyLock;

/// The main method of a class.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MainFact {
    pub class_name: String,
    pub line: u32,
    pub spring: bool,
}

/// A class with JUnit tests and its test methods.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TestFact {
    pub class_name: String,
    pub methods: Vec<Method>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Method {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct JavaFacts {
    /// The package ("" for the default package).
    pub pkg: String,
    /// The binary names of the top-level and member types.
    pub types: Vec<String>,
    pub mains: Vec<MainFact>,
    /// The classes with JUnit tests and their test methods. Empty when the file does not use JUnit.
    pub tests: Vec<TestFact>,
}

/// Replace the comments, the strings, the text blocks and the character literals of Java source with
/// spaces. The quotes and the new lines stay, so each offset and each line stays where it was.
pub fn blank_java(source: &str) -> String {
    let b = source.as_bytes();
    let n = b.len();
    let mut out: Vec<u8> = Vec::with_capacity(n);
    let mut last = 0usize;
    let mut blank = |out: &mut Vec<u8>, from: usize, to: usize| {
        let (from, to) = (from.min(n), to.min(n));
        if from < last || from > to {
            return;
        }
        out.extend_from_slice(&b[last..from]);
        out.extend(b[from..to].iter().map(|c| if *c == b'\n' { b'\n' } else { b' ' }));
        last = to;
    };
    let mut i = 0usize;
    while i < n {
        let c = b[i];
        if c == b'/' && b.get(i + 1) == Some(&b'/') {
            let stop = b[i..].iter().position(|x| *x == b'\n').map_or(n, |p| i + p);
            blank(&mut out, i, stop);
            i = stop;
        } else if c == b'/' && b.get(i + 1) == Some(&b'*') {
            let stop = find(b, b"*/", i + 2).map_or(n, |p| p + 2);
            blank(&mut out, i, stop);
            i = stop;
        } else if c == b'"' && b[i..].starts_with(b"\"\"\"") {
            let mut j = i + 3;
            while j < n && !b[j..].starts_with(b"\"\"\"") {
                j += if b[j] == b'\\' { 2 } else { 1 };
            }
            blank(&mut out, i + 3, j.min(n));
            i = n.min(j + 3);
        } else if c == b'"' || c == b'\'' {
            let mut j = i + 1;
            while j < n {
                let d = b[j];
                if d == b'\\' {
                    j += 2;
                } else if d == c || d == b'\n' {
                    break;
                } else {
                    j += 1;
                }
            }
            let stop = j.min(n);
            blank(&mut out, i + 1, stop);
            // A literal that a new line ends keeps the new line.
            i = if stop < n && b[stop] == c { stop + 1 } else { stop };
        } else {
            i += 1;
        }
    }
    out.extend_from_slice(&b[last.min(n)..]);
    String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

fn find(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    if from >= hay.len() {
        return None;
    }
    hay[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

const fn is_space(c: u8) -> bool {
    matches!(c, 32 | 9 | 10 | 13 | 12)
}

const fn ident_start(c: u8) -> bool {
    c.is_ascii_alphabetic() || c == b'_' || c == b'$' || c >= 128
}

const fn ident_part(c: u8) -> bool {
    ident_start(c) || c.is_ascii_digit()
}

const MAIN_MODIFIERS: &[&str] = &["public", "static", "final", "synchronized", "strictfp"];

/// The parameter of a main method: `String[] a`, `String... a`, `String a[]`, with "final" or annotations.
static MAIN_PARAMS: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(
        r"^(?:(?:final|@[A-Za-z0-9_.$]+)\s+)*(?:java\.lang\.)?String\s*(?:(?:\[\s*\]|\.\.\.)\s*[\p{L}_$][\p{L}\p{N}_$]*|\s[\p{L}_$][\p{L}\p{N}_$]*\s*\[\s*\])$",
    )
    .ok()
});

const TEST_ANNOTATIONS: &[&str] = &[
    "Test",
    "ParameterizedTest",
    "RepeatedTest",
    "org.junit.Test",
    "org.junit.jupiter.api.Test",
    "org.junit.jupiter.api.RepeatedTest",
    "org.junit.jupiter.params.ParameterizedTest",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TypeKind {
    Class,
    Interface,
    Enum,
    Record,
    Annotation,
}

struct TypeInfo {
    /// The binary name. Empty for a local type, which a launcher cannot name.
    binary: String,
    kind: TypeKind,
    annotations: Vec<String>,
    is_abstract: bool,
    /// True for a top-level type, and for a member of such a type.
    member: bool,
}

/// The line (from 1) of each byte offset.
struct Lines(Vec<usize>);

impl Lines {
    fn new(t: &[u8]) -> Self {
        let mut starts = vec![0];
        starts.extend(t.iter().enumerate().filter(|(_, c)| **c == b'\n').map(|(i, _)| i + 1));
        Self(starts)
    }

    fn at(&self, pos: usize) -> u32 {
        self.0.partition_point(|s| *s <= pos).max(1) as u32
    }
}

/// The facts of one Java file: its package, its types, its main methods and its JUnit test methods.
/// Comments and strings do not count.
pub fn scan_java(source: &str) -> JavaFacts {
    let blanked = blank_java(source);
    let t = blanked.as_bytes();
    let n = t.len();
    let lines = Lines::new(t);
    let get = |i: usize| t.get(i).copied();
    let text = |a: usize, b: usize| -> String { String::from_utf8_lossy(t.get(a..b.min(n)).unwrap_or(&[])).into_owned() };
    let skip_space = |from: usize| {
        let mut j = from;
        while j < n && is_space(t[j]) {
            j += 1;
        }
        j
    };
    let read_ident = |from: usize| {
        let mut j = from;
        if j < n && ident_start(t[j]) {
            j += 1;
            while j < n && ident_part(t[j]) {
                j += 1;
            }
        }
        j
    };
    let read_qualified = |from: usize| {
        let mut j = read_ident(from);
        while j > from && get(j) == Some(b'.') && get(j + 1).is_some_and(ident_start) {
            j = read_ident(j + 1);
        }
        j
    };
    let close_paren = |open: usize| {
        let mut depth = 0i32;
        for (j, c) in t.iter().enumerate().skip(open) {
            if *c == b'(' {
                depth += 1;
            } else if *c == b')' {
                depth -= 1;
                if depth == 0 {
                    return j;
                }
            }
        }
        n
    };
    let prev_char = |at: usize| -> Option<u8> {
        let mut j = at;
        while j > 0 {
            j -= 1;
            if !is_space(t[j]) {
                return Some(t[j]);
            }
        }
        None
    };

    let mut pkg = String::new();
    let mut junit = false;
    // The types of the file. The stack holds the index of the type whose body is open (None for a
    // block that is not the body of a type, such as a method body).
    let mut infos: Vec<TypeInfo> = Vec::new();
    let mut stack: Vec<Option<usize>> = Vec::new();
    let mut members: Vec<usize> = Vec::new();
    let mut mains: Vec<MainFact> = Vec::new();
    let mut tests: Vec<(String, Vec<Method>)> = Vec::new();
    // The type whose body comes next, and the words and annotations of the declaration so far.
    let mut pending: Option<usize> = None;
    let mut words: Vec<String> = Vec::new();
    let mut annotations: Vec<String> = Vec::new();
    let mut test_annotation = false;

    let mut i = 0usize;
    while i < n {
        let c = t[i];
        if c == b'{' {
            stack.push(pending.take());
            words.clear();
            annotations.clear();
            test_annotation = false;
            i += 1;
        } else if c == b'}' {
            stack.pop();
            pending = None;
            words.clear();
            annotations.clear();
            test_annotation = false;
            i += 1;
        } else if c == b';' {
            pending = None;
            words.clear();
            annotations.clear();
            test_annotation = false;
            i += 1;
        } else if c == b'@' {
            let start = skip_space(i + 1);
            let end = read_qualified(start);
            let name = text(start, end);
            if name == "interface" {
                let name_start = skip_space(end);
                let name_end = read_ident(name_start);
                if name_end > name_start {
                    declare(
                        TypeKind::Annotation,
                        &text(name_start, name_end),
                        &pkg,
                        &mut infos,
                        &stack,
                        &mut members,
                        &mut words,
                        &mut annotations,
                        &mut test_annotation,
                        &mut pending,
                    );
                }
                i = name_end.max(end).max(i + 1);
                continue;
            }
            if !name.is_empty() {
                if TEST_ANNOTATIONS.contains(&name.as_str()) {
                    test_annotation = true;
                }
                if name.starts_with("org.junit.") {
                    junit = true;
                }
                annotations.push(name);
            }
            // The arguments of an annotation are not part of the declaration.
            let mut j = skip_space(end);
            if get(j) == Some(b'(') {
                j = close_paren(j) + 1;
            }
            i = j.max(i + 1);
        } else if ident_start(c) && (i == 0 || !ident_part(t[i - 1])) {
            let end = read_ident(i);
            let word = text(i, end);
            if (word == "package" || word == "import") && stack.is_empty() {
                let mut start = skip_space(end);
                let first = read_ident(start);
                if word == "import" && text(start, first) == "static" {
                    start = skip_space(first);
                }
                let stop = read_qualified(start);
                let name = text(start, stop);
                if word == "package" {
                    pkg = name;
                } else if name.starts_with("org.junit") {
                    junit = true;
                }
                i = stop.max(end);
                continue;
            }
            let kind = match word.as_str() {
                "class" => Some(TypeKind::Class),
                "interface" => Some(TypeKind::Interface),
                "enum" => Some(TypeKind::Enum),
                "record" => Some(TypeKind::Record),
                _ => None,
            };
            if let Some(kind) = kind.filter(|_| prev_char(i) != Some(b'.')) {
                let name_start = skip_space(end);
                let name_end = read_ident(name_start);
                let after = get(skip_space(name_end));
                // "record" is a word of the language only before a name and "(" or "<".
                if name_end > name_start && (word != "record" || after == Some(b'(') || after == Some(b'<')) {
                    declare(
                        kind,
                        &text(name_start, name_end),
                        &pkg,
                        &mut infos,
                        &stack,
                        &mut members,
                        &mut words,
                        &mut annotations,
                        &mut test_annotation,
                        &mut pending,
                    );
                    i = name_end;
                    continue;
                }
            }
            let open = skip_space(end);
            if get(open) == Some(b'(') {
                // "name(" directly in the body of a type: a method, a constructor or a call in an initializer.
                if let Some(Some(frame)) = stack.last().copied().filter(|f| f.is_some_and(|k| infos[k].member)) {
                    if word == "main" {
                        check_main(&infos[frame], &words, &text(open + 1, close_paren(open)), lines.at(i), &mut mains);
                    }
                    if test_annotation {
                        let binary = &infos[frame].binary;
                        let at = tests.iter().position(|(name, _)| name == binary).unwrap_or_else(|| {
                            tests.push((binary.clone(), Vec::new()));
                            tests.len() - 1
                        });
                        tests[at].1.push(Method { name: word.clone(), line: lines.at(i) });
                        test_annotation = false;
                    }
                }
            }
            words.push(word);
            i = end;
        } else {
            i += 1;
        }
    }

    let by_name: std::collections::HashMap<&str, &TypeInfo> =
        members.iter().map(|k| (infos[*k].binary.as_str(), &infos[*k])).collect();
    let tests = if junit {
        tests
            .into_iter()
            .filter(|(name, _)| by_name.get(name.as_str()).is_some_and(|ti| !ti.is_abstract && ti.kind != TypeKind::Interface))
            .map(|(class_name, methods)| TestFact { class_name, methods })
            .collect()
    } else {
        Vec::new()
    };
    JavaFacts { pkg, types: members.iter().map(|k| infos[*k].binary.clone()).collect(), mains, tests }
}

#[allow(clippy::too_many_arguments)]
fn declare(
    kind: TypeKind,
    name: &str,
    pkg: &str,
    infos: &mut Vec<TypeInfo>,
    stack: &[Option<usize>],
    members: &mut Vec<usize>,
    words: &mut Vec<String>,
    annotations: &mut Vec<String>,
    test_annotation: &mut bool,
    pending: &mut Option<usize>,
) {
    // The frame of the body that holds the declaration: None (no body) for a top-level type.
    let parent = stack.last().copied();
    let member = match parent {
        None => true,
        Some(None) => false,
        Some(Some(k)) => infos[k].member,
    };
    let binary = if !member {
        String::new()
    } else if let Some(Some(k)) = parent {
        format!("{}${name}", infos[k].binary)
    } else if pkg.is_empty() {
        name.to_owned()
    } else {
        format!("{pkg}.{name}")
    };
    let info = TypeInfo {
        binary,
        kind,
        annotations: std::mem::take(annotations),
        is_abstract: words.iter().any(|w| w == "abstract"),
        member,
    };
    infos.push(info);
    let idx = infos.len() - 1;
    if member {
        members.push(idx);
    }
    words.clear();
    *test_annotation = false;
    *pending = Some(idx);
}

fn check_main(frame: &TypeInfo, words: &[String], params: &str, line: u32, mains: &mut Vec<MainFact>) {
    let Some((last, modifiers)) = words.split_last() else { return };
    if last != "void" || !modifiers.iter().any(|w| w == "static") {
        return;
    }
    if !modifiers.iter().all(|w| MAIN_MODIFIERS.contains(&w.as_str())) {
        return;
    }
    // The methods of an interface are public without the word.
    if !modifiers.iter().any(|w| w == "public") && frame.kind != TypeKind::Interface {
        return;
    }
    if !MAIN_PARAMS.as_ref().is_some_and(|re| re.is_match(params.trim())) {
        return;
    }
    let spring = frame.annotations.iter().any(|a| a == "SpringBootApplication" || a.ends_with(".SpringBootApplication"));
    mains.push(MainFact { class_name: frame.binary.clone(), line, spring });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_the_main_methods_with_any_order_of_modifiers_and_none_in_comments_or_strings() {
        let lines = [
            "package demo.tools;",
            "",
            "import org.springframework.boot.autoconfigure.SpringBootApplication;",
            "",
            "/* public static void main(String[] args) {} */",
            "@SpringBootApplication(scanBasePackages = {\"demo\"})",
            "public class Shop {",
            "  static public void main(String args[]) throws Exception { }",
            "  interface Tool { static void main(String... a) { } }",
            "  enum Mode { ON, OFF; public static void main(final String[] args) { } }",
            "  record Point(int x, int y) { public static void main(java.lang.String[] args) { } }",
            "  @interface Marker { String value() default \"main(String[] a)\"; }",
            "  class Inner { private static void main(String[] args) { } }",
            "  abstract static class Base { public abstract void main(String[] args); }",
            "  void run() {",
            "    class Local { public static void main(String[] args) { } }",
            "    Runnable r = new Runnable() { public void run() { } public static void main(String[] a) { } };",
            "  }",
            "  char c = '\"'; String s = \"\\\" public static void main(String[] args) {\";",
            "}",
        ];
        let facts = scan_java(&lines.join("\n"));
        assert_eq!(facts.pkg, "demo.tools");
        assert_eq!(
            facts.types,
            [
                "demo.tools.Shop",
                "demo.tools.Shop$Tool",
                "demo.tools.Shop$Mode",
                "demo.tools.Shop$Point",
                "demo.tools.Shop$Marker",
                "demo.tools.Shop$Inner",
                "demo.tools.Shop$Base"
            ]
        );
        let got: Vec<(&str, u32, bool)> = facts.mains.iter().map(|m| (m.class_name.as_str(), m.line, m.spring)).collect();
        assert_eq!(
            got,
            [
                ("demo.tools.Shop", 8, true),
                ("demo.tools.Shop$Tool", 9, false),
                ("demo.tools.Shop$Mode", 10, false),
                ("demo.tools.Shop$Point", 11, false)
            ]
        );
        assert!(facts.tests.is_empty());
    }

    fn methods(facts: &JavaFacts) -> Vec<(String, Vec<(String, u32)>)> {
        facts
            .tests
            .iter()
            .map(|t| (t.class_name.clone(), t.methods.iter().map(|m| (m.name.clone(), m.line)).collect()))
            .collect()
    }

    #[test]
    fn finds_junit_5_and_junit_4_tests_and_leaves_out_abstract_classes_and_other_frameworks() {
        let junit5 = [
            "package demo;",
            "",
            "import org.junit.jupiter.api.*;",
            "import org.junit.jupiter.params.ParameterizedTest;",
            "import org.junit.jupiter.params.provider.ValueSource;",
            "",
            "class CalcTest {",
            "  // @Test void commented() { }",
            "  @Test",
            "  @DisplayName(\"adds (two) numbers\")",
            "  void adds() { }",
            "  @ParameterizedTest(name = \"{0}\") @ValueSource(ints = {1, 2})",
            "  void many(int n) { }",
            "  @RepeatedTest(3) public void again() { }",
            "  @Nested class Deep { @Test void inner() { } }",
            "  private int helper() { return 1; }",
            "}",
            "abstract class BaseTest { @Test void inherited() { } }",
        ];
        let tests = methods(&scan_java(&junit5.join("\n")));
        assert_eq!(
            tests,
            [
                (
                    "demo.CalcTest".to_owned(),
                    vec![("adds".to_owned(), 11), ("many".to_owned(), 13), ("again".to_owned(), 14)]
                ),
                ("demo.CalcTest$Deep".to_owned(), vec![("inner".to_owned(), 15)]),
            ]
        );
        let junit4 = [
            "package demo;",
            "import org.junit.Test;",
            "public class OldTest {",
            "  @Test(expected = IllegalStateException.class)",
            "  public void throwsIt() { }",
            "  @org.junit.Ignore @Test public void skipped() { }",
            "}",
        ];
        assert_eq!(
            methods(&scan_java(&junit4.join("\n"))),
            [("demo.OldTest".to_owned(), vec![("throwsIt".to_owned(), 5), ("skipped".to_owned(), 6)])]
        );
        let other = [
            "package demo;",
            "import com.example.check.Test;",
            "public class OtherTest { @Test public void t() { } }",
        ];
        assert!(scan_java(&other.join("\n")).tests.is_empty());
    }

    #[test]
    fn blanks_comments_and_strings_and_keeps_lines() {
        let src = "a // x\n/* y\nz */ \"s\\\"t\" 'c' \"\"\"\nblock\n\"\"\" end";
        let out = blank_java(src);
        assert_eq!(out.len(), src.len());
        assert_eq!(out.matches('\n').count(), src.matches('\n').count());
        assert!(!out.contains('x') && !out.contains('y') && !out.contains("block"));
        assert!(out.contains("end"));
    }

    #[test]
    fn never_panics_on_odd_text() {
        for text in [
            "",
            "{",
            "}}}}",
            "@",
            "@interface",
            "class",
            "record R(",
            "package",
            "import static",
            "public static void main(",
            "\"unterminated",
            "'\\",
            "/* open",
            "\"\"\" open",
            "class É { public static void main(String[] ü) { } }",
            "@A(((( class X {",
        ] {
            let _ = scan_java(text);
        }
        let deep = format!("class A {}{}", "{".repeat(20_000), "}".repeat(20_000));
        let _ = scan_java(&deep);
        // Bytes that are not text.
        let weird: String = String::from_utf8_lossy(&[0xff, 0xfe, b'c', b'l', b'a', b's', b's', b' ', 0xc3]).into_owned();
        let _ = scan_java(&weird);
    }
}
