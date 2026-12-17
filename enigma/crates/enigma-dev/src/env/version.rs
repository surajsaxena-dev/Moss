//! Versions and ranges (the first part of `devtools/env.ts` of Rumi). A range can be an exact major
//! ("22", "3.12"), use `>=`, `>`, `<`, `<=`, `^`, `~`, `~=`, `x` and `*` wildcards and a "v" prefix,
//! join comparators with spaces or commas (">=3.10,<4"), and join ranges with "||".

use regex::Regex;
use std::sync::LazyLock;

pub type Triple = [u64; 3];

/// A fixed pattern. A pattern that does not compile is a bug that the tests catch.
#[allow(clippy::expect_used)]
fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

static VERSION: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?:^|[^0-9.])v?([0-9]+)(?:\.([0-9]+))?(?:\.([0-9]+))?"));

/// A number from digits. A number too big for u64 is the biggest one.
pub fn number(digits: &str) -> u64 {
    digits.parse::<u64>().unwrap_or(u64::MAX)
}

/// The first version in a text: "22.11.0" in "v22.11.0", "3.12.1" in "Python 3.12.1" and "1.23.4" in
/// "go version go1.23.4". The result has at most three parts. None when the text has no version.
pub fn parse_version(text: &str) -> Option<String> {
    let m = VERSION.captures(text)?;
    let parts: Vec<String> = (1..=3).filter_map(|i| m.get(i)).map(|p| number(p.as_str()).to_string()).collect();
    Some(parts.join("."))
}

fn triple(text: &str) -> Option<Triple> {
    let v = parse_version(text)?;
    let mut t = [0u64; 3];
    for (i, part) in v.split('.').take(3).enumerate() {
        t[i] = number(part);
    }
    Some(t)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Op {
    Ge,
    Gt,
    Lt,
    Le,
    Eq,
    Ne,
    Out,
}

#[derive(Debug, Clone, Copy)]
pub struct Comparator {
    op: Op,
    v: Triple,
    /// The end of the range that `!=` with a wildcard leaves out.
    hi: Triple,
}

fn cmp(op: Op, v: Triple) -> Comparator {
    Comparator { op, v, hi: [0; 3] }
}

const PART: &str = r"([0-9]+|[xX*])";

/// One comparator: an operator, a version with wildcards, and a pre-release or build part.
static TOKEN: LazyLock<Regex> = LazyLock::new(|| {
    re(&format!(
        r"^(\^|~=|~|===|==|!=|>=|<=|>|<|=)?\s*v?{PART}(?:\.{PART})?(?:\.{PART})?(?:\.[0-9]+)*(?:[-+]?[0-9A-Za-z][0-9A-Za-z.+-]*)?"
    ))
});

static HYPHEN: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(\S+)\s+-\s+(\S+)\s*$"));

fn is_wild(part: &str) -> bool {
    matches!(part, "x" | "X" | "*")
}

/// The comparators of one operator and version. None when Moss cannot read them.
fn expand(op: &str, parts: [Option<&str>; 3]) -> Option<Vec<Comparator>> {
    let mut nums: Vec<u64> = Vec::new();
    for p in parts {
        match p {
            Some(p) if !is_wild(p) => nums.push(number(p)),
            _ => break,
        }
    }
    let wild = parts.iter().any(|p| p.is_some_and(is_wild));
    let n = nums.len();
    let at = |i: usize| nums.get(i).copied().unwrap_or(0);
    let (a, b, c) = (at(0), at(1), at(2));
    let lo: Triple = [a, b, c];
    // The first version after a part: after 22 comes 23.0.0, after 3.12 comes 3.13.0.
    let after = |k: usize| -> Triple {
        match k {
            0 => [a.saturating_add(1), 0, 0],
            1 => [a, b.saturating_add(1), 0],
            _ => [a, b, c.saturating_add(1)],
        }
    };
    let partial = || -> Vec<Comparator> {
        if n == 0 {
            vec![]
        } else if n == 3 {
            vec![cmp(Op::Eq, lo)]
        } else {
            vec![cmp(Op::Ge, lo), cmp(Op::Lt, after(n - 1))]
        }
    };
    match op {
        "" | "=" => Some(partial()),
        // A Python version: "==3.12" is 3.12.0 only, and "==3.12.*" is any 3.12.
        "==" | "===" => Some(if wild || n == 0 { partial() } else { vec![cmp(Op::Eq, lo)] }),
        "!=" => {
            if n == 0 {
                None
            } else if wild {
                Some(vec![Comparator { op: Op::Out, v: lo, hi: after(n - 1) }])
            } else {
                Some(vec![cmp(Op::Ne, lo)])
            }
        }
        ">=" => Some(if n == 0 { vec![] } else { vec![cmp(Op::Ge, lo)] }),
        ">" => {
            if n == 0 {
                None
            } else if n == 3 {
                Some(vec![cmp(Op::Gt, lo)])
            } else {
                Some(vec![cmp(Op::Ge, after(n - 1))])
            }
        }
        "<" => {
            if n == 0 {
                None
            } else {
                Some(vec![cmp(Op::Lt, lo)])
            }
        }
        "<=" => {
            if n == 0 {
                None
            } else if n == 3 {
                Some(vec![cmp(Op::Le, lo)])
            } else {
                Some(vec![cmp(Op::Lt, after(n - 1))])
            }
        }
        "~" => {
            if n == 0 {
                Some(vec![])
            } else {
                Some(vec![cmp(Op::Ge, lo), cmp(Op::Lt, after((n - 1).min(1)))])
            }
        }
        // A compatible release: "~=3.10" is >=3.10 and <4, "~=3.10.2" is >=3.10.2 and <3.11.
        "~=" => {
            if n < 2 {
                None
            } else {
                Some(vec![cmp(Op::Ge, lo), cmp(Op::Lt, after(n - 2))])
            }
        }
        "^" => {
            if n == 0 {
                return Some(vec![]);
            }
            let hi: Triple = if a > 0 || n == 1 {
                [a.saturating_add(1), 0, 0]
            } else if b > 0 || n == 2 {
                [0, b.saturating_add(1), 0]
            } else {
                [0, 0, c.saturating_add(1)]
            };
            Some(vec![cmp(Op::Ge, lo), cmp(Op::Lt, hi)])
        }
        _ => None,
    }
}

/// The comparators of a range without "||". Commas and spaces join them.
fn parse_alternative(text: &str) -> Option<Vec<Comparator>> {
    let joined;
    let source = match HYPHEN.captures(text) {
        Some(h) => {
            joined = format!(">={} <={}", &h[1], &h[2]);
            joined.as_str()
        }
        None => text,
    };
    let mut rest = source.trim();
    let mut out = Vec::new();
    let mut guard = 0;
    while !rest.is_empty() {
        guard += 1;
        if guard > 21 {
            return None;
        }
        let m = TOKEN.captures(rest)?;
        let whole = m.get(0)?;
        let list = expand(
            m.get(1).map_or("", |g| g.as_str()),
            [m.get(2).map(|g| g.as_str()), m.get(3).map(|g| g.as_str()), m.get(4).map(|g| g.as_str())],
        )?;
        out.extend(list);
        if whole.end() == 0 {
            return None;
        }
        rest = rest[whole.end()..].trim_start_matches(|c: char| c.is_whitespace() || c == ',');
    }
    Some(out)
}

/// A range as a list of alternatives ("||"). Each alternative is a list of comparators.
pub fn parse_range(range: &str) -> Option<Vec<Vec<Comparator>>> {
    if range.chars().count() > 200 {
        return None;
    }
    range.split("||").map(parse_alternative).collect()
}

fn holds(v: Triple, c: &Comparator) -> bool {
    let d = v.cmp(&c.v);
    match c.op {
        Op::Ge => d.is_ge(),
        Op::Gt => d.is_gt(),
        Op::Lt => d.is_lt(),
        Op::Le => d.is_le(),
        Op::Eq => d.is_eq(),
        Op::Ne => d.is_ne(),
        Op::Out => d.is_lt() || v >= c.hi,
    }
}

/// True when a version is in a range. A None range takes any version. The result is None when Moss
/// cannot read the version or the range.
pub fn satisfies(version: &str, range: Option<&str>) -> Option<bool> {
    let Some(range) = range else { return Some(true) };
    let v = triple(version);
    let alternatives = parse_range(range);
    let (v, alternatives) = (v?, alternatives?);
    Some(alternatives.iter().any(|alt| alt.iter().all(|c| holds(v, c))))
}

/// The lowest version of a range.
pub fn lowest(alternatives: &[Vec<Comparator>]) -> Triple {
    let mut best: Option<Triple> = None;
    for alt in alternatives {
        let mut lo: Triple = [0, 0, 0];
        for c in alt {
            if matches!(c.op, Op::Ge | Op::Gt | Op::Eq) && c.v > lo {
                lo = c.v;
            }
        }
        if best.is_none_or(|b| lo < b) {
            best = Some(lo);
        }
    }
    best.unwrap_or([0, 0, 0])
}

/// True when each alternative of a range has an upper end.
pub fn bounded(alternatives: &[Vec<Comparator>]) -> bool {
    !alternatives.is_empty()
        && alternatives.iter().all(|alt| alt.iter().any(|c| matches!(c.op, Op::Lt | Op::Le | Op::Eq)))
}

static MIN_RANGE: LazyLock<Regex> = LazyLock::new(|| re(r"^>=\s*v?([0-9]+(?:\.[0-9]+)*)$"));

/// A plain text of a range: ">=1.23" becomes "1.23 or newer".
pub fn range_text(range: Option<&str>) -> String {
    let Some(range) = range else { return "any version".to_owned() };
    match MIN_RANGE.captures(range.trim()) {
        Some(m) => format!("{} or newer", &m[1]),
        None => range.to_owned(),
    }
}

/// The major version of Java. "1.8" is Java 8.
pub fn java_major(text: &str) -> Option<u64> {
    let v = parse_version(text)?;
    let mut it = v.split('.').map(number);
    let a = it.next().unwrap_or(0);
    let b = it.next();
    Some(match b {
        Some(b) if a == 1 && b > 1 => b,
        _ => a,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_version_from_a_text() {
        assert_eq!(parse_version("v22.11.0").as_deref(), Some("22.11.0"));
        assert_eq!(parse_version("Python 3.12.1").as_deref(), Some("3.12.1"));
        assert_eq!(parse_version("go version go1.23.4 darwin/arm64").as_deref(), Some("1.23.4"));
        assert_eq!(parse_version("uv 0.9.11 (8d8aabb88 2025-11-20)").as_deref(), Some("0.9.11"));
        assert_eq!(parse_version("22").as_deref(), Some("22"));
        assert_eq!(parse_version("007.0").as_deref(), Some("7.0"));
        assert_eq!(parse_version("lts/iron"), None);
        assert_eq!(parse_version(""), None);
        // A number too big for 64 bits does not panic.
        assert!(parse_version("99999999999999999999999.1").is_some());
    }

    #[test]
    fn checks_a_version_against_a_range() {
        let cases: &[(&str, Option<&str>, Option<bool>)] = &[
            ("22.18.0", Some(">=22.18 <23"), Some(true)),
            ("23.0.0", Some(">=22.18 <23"), Some(false)),
            ("22.17.9", Some(">=22.18 <23"), Some(false)),
            ("20.11.1", Some("22"), Some(false)),
            ("22.3.0", Some("22"), Some(true)),
            ("v22.3.0", Some("v22.x"), Some(true)),
            ("22.3.0", Some("22.*"), Some(true)),
            ("3.12.1", Some("3.12"), Some(true)),
            ("3.13.0", Some("3.12"), Some(false)),
            ("3.12.1", Some(">=3.10,<4"), Some(true)),
            ("3.9.7", Some(">=3.10,<4"), Some(false)),
            ("3.12.1", Some(">= 3.10, != 3.11.*"), Some(true)),
            ("3.11.4", Some(">= 3.10, != 3.11.*"), Some(false)),
            ("3.12.0", Some("==3.12"), Some(true)),
            ("3.12.1", Some("==3.12"), Some(false)),
            ("3.12.1", Some("==3.12.*"), Some(true)),
            ("1.5.0", Some("^1.2.3"), Some(true)),
            ("2.0.0", Some("^1.2.3"), Some(false)),
            ("0.2.5", Some("^0.2.3"), Some(true)),
            ("0.3.0", Some("^0.2.3"), Some(false)),
            ("1.2.9", Some("~1.2.3"), Some(true)),
            ("1.3.0", Some("~1.2.3"), Some(false)),
            ("3.10.5", Some("~=3.10.2"), Some(true)),
            ("3.11.0", Some("~=3.10.2"), Some(false)),
            ("3.11.0", Some("~=3.10"), Some(true)),
            ("4.0.0", Some("~=3.10"), Some(false)),
            ("18.2.0", Some("16 || 18"), Some(true)),
            ("17.0.0", Some("16 || 18"), Some(false)),
            ("1.0.0", Some(">1"), Some(false)),
            ("2.0.0", Some(">1"), Some(true)),
            ("3.12.9", Some("<=3.12"), Some(true)),
            ("3.13.0", Some("<=3.12"), Some(false)),
            ("3.12.0", Some("<3.12"), Some(false)),
            ("2.3.9", Some("1.2.3 - 2.3"), Some(true)),
            ("2.4.0", Some("1.2.3 - 2.3"), Some(false)),
            ("22.11.0", Some("22.11.0"), Some(true)),
            ("22.11.1", Some("22.11.0"), Some(false)),
            ("22.0.0-rc.1", Some(">=22"), Some(true)),
            ("5.0.0", Some("*"), Some(true)),
            ("5.0.0", Some("x"), Some(true)),
            ("5.0.0", None, Some(true)),
            ("22.0.0", Some("lts/iron"), None),
            ("22.0.0", Some("banana"), None),
            ("22.0.0", Some(">=22 <"), None),
            ("22.0.0", Some("[17,)"), None),
            ("nonsense", Some("22"), None),
        ];
        for (version, range, want) in cases {
            assert_eq!((*version, *range, satisfies(version, *range)), (*version, *range, *want));
        }
    }

    #[test]
    fn odd_ranges_do_not_panic() {
        for range in ["", "||", ",,,", ">=", "^", "~=1", "!=", "99999999999999999999999.x", &"1 ".repeat(400), &">=1 ".repeat(30)] {
            let _ = satisfies("1.2.3", Some(range));
            let _ = parse_range(range);
        }
        assert_eq!(satisfies("1.2.3", Some("")), Some(true));
    }

    #[test]
    fn range_words_and_java() {
        assert_eq!(range_text(Some(">=1.23")), "1.23 or newer");
        assert_eq!(range_text(Some("22")), "22");
        assert_eq!(range_text(None), "any version");
        assert_eq!(java_major("1.8"), Some(8));
        assert_eq!(java_major("21.0.2"), Some(21));
        assert_eq!(java_major("1"), Some(1));
        assert_eq!(java_major("temurin-21.0.2+13.0.LTS"), Some(21));
        assert_eq!(java_major("none"), None);
        let alt = parse_range(">=3.10,<4 || 5").unwrap_or_default();
        assert_eq!(lowest(&alt), [3, 10, 0]);
        assert!(bounded(&alt));
        assert!(!bounded(&parse_range(">=3").unwrap_or_default()));
    }
}
