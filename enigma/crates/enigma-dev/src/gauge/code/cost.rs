//! The cost of code in Big-O terms (`cost.ts` of Rumi). A cost is a product of sizes. Each size is a
//! collection of the code, for example "items". In the text of a cost, the first size is n, the next
//! other size is m, then k.

use super::syntax::{last_name, pluralish};
use crate::gauge::types::Tone;
use std::collections::HashMap;

/// A pattern that is fixed in the source: it always compiles.
macro_rules! re {
    ($name:ident, $pat:expr) => {
        static $name: std::sync::LazyLock<regex::Regex> =
            std::sync::LazyLock::new(|| regex::Regex::new($pat).expect("a fixed pattern"));
    };
}
pub(crate) use re;

re!(WALKS, r"(?i)^(?:queue|stack|node|cur|current|cursor|head|next|todo|pending|frontier|heap|it|iter)$");
re!(MEMBER_SIZE, r"([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*\.\s*(?:length|size)\b");
re!(LEN_SIZE, r"\blen\(\s*([A-Za-z_][\w.]*)\s*\)");
re!(TRUE_LIKE, r"^(?:true|True|1)$");
re!(FIXED_RIGHT, r"(?:<|<=|>|>=|!=|!==|==|===)\s*-?\d+(?:\.\d+)?\s*$");
re!(FIXED_LEFT, r"^-?\d+(?:\.\d+)?\s*(?:<|<=|>|>=)");
re!(LESS_NAME, r"(?:<|<=)\s*([A-Za-z_$][\w$.]*)\s*$");
re!(PLAIN_NAME, r"^[A-Za-z_$][\w$.]*$");
re!(TAIL_WORD, r"([A-Za-z_$][\w$]*)\W*$");

/// A collection that a loop or a search walks. A None label is a loop with no known size.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Size {
    pub key: String,
    pub label: Option<String>,
}

/// One costly place in a function: a loop, a search, a sort, a growth or a call to itself.
#[derive(Debug, Clone)]
pub struct Event {
    /// The keys of the sizes, from the outer loop to the inner place. A key can repeat.
    pub factors: Vec<String>,
    /// The key of the size under a log (a sort), or None.
    pub log: Option<String>,
    /// True for a cost of 2^n.
    pub exp: bool,
    pub line: u32,
    pub why: String,
    pub fix: Option<String>,
    /// A small bonus that wins over an event with the same cost.
    pub bonus: i32,
}

fn squash(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A size from the text of a collection. "this.rows" gives the label "rows".
pub fn size_named(text: &str) -> Size {
    let key: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let mut label = squash(text);
    for prefix in ["this.", "self."] {
        if let Some(rest) = label.strip_prefix(prefix) {
            label = rest.to_owned();
            break;
        }
    }
    if label.chars().count() > 30 {
        label = match TAIL_WORD.captures(&label).and_then(|c| c.get(1)) {
            Some(m) => m.as_str().to_owned(),
            None => label.chars().take(30).collect(),
        };
    }
    Size { key, label: Some(label) }
}

fn size_in(text: &str) -> Option<Size> {
    let m = MEMBER_SIZE.captures(text).or_else(|| LEN_SIZE.captures(text))?;
    Some(size_named(m.get(1)?.as_str()))
}

/// The size of a loop from its condition: "i < rows.length" gives rows. A None size is a loop with a
/// fixed count, or a loop with no end (a server loop). `counted` is true for "i < workers": a count,
/// not a collection.
pub fn bound_of(cond: &str, line: u32, init: &str) -> (Option<Size>, bool) {
    let c = cond.trim();
    if c.is_empty() || TRUE_LIKE.is_match(c) {
        return (None, false);
    }
    if let Some(direct) = size_in(c) {
        return (Some(direct), false);
    }
    if FIXED_RIGHT.is_match(c) || FIXED_LEFT.is_match(c) {
        // A fixed bound. A count down from a length still walks the list.
        return (size_in(init), false);
    }
    if let Some(m) = LESS_NAME.captures(c).and_then(|m| m.get(1)) {
        return (Some(size_named(m.as_str())), true);
    }
    // "while queue:" walks the queue. A flag such as "while (!done)" has no size.
    if PLAIN_NAME.is_match(c) {
        let last = last_name(c);
        if pluralish(&last) || WALKS.is_match(&last) {
            return (Some(size_named(c)), false);
        }
    }
    (Some(Size { key: format!("loop:{line}"), label: None }), false)
}

const LETTERS: [&str; 7] = ["n", "m", "k", "p", "q", "r", "s"];
const POWERS: [&str; 10] = ["", "", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"];

/// A number that orders the costs: a higher number grows faster. -1 for no cost.
pub fn rank(e: Option<&Event>) -> i32 {
    match e {
        None => -1,
        Some(e) if e.exp => 1000,
        Some(e) => e.factors.len() as i32 * 10 + if e.log.is_some() { 5 } else { 0 } + e.bonus,
    }
}

/// The tone of a cost: flat, grows with n, or grows faster than n.
pub fn tone_of(e: Option<&Event>) -> Tone {
    match e {
        None => Tone::Ok,
        Some(e) if e.exp || e.factors.len() >= 2 => Tone::Heavy,
        Some(e) if e.factors.len() == 1 || e.log.is_some() => Tone::Grows,
        Some(_) => Tone::Ok,
    }
}

/// The letters of the sizes: the first size of the first event is n.
pub fn letters(events: &[Option<&Event>]) -> HashMap<String, String> {
    let mut out: HashMap<String, String> = HashMap::new();
    for e in events.iter().flatten() {
        for key in e.factors.iter().chain(e.log.iter()) {
            if !out.contains_key(key) {
                let n = out.len();
                out.insert(key.clone(), LETTERS.get(n).map_or_else(|| format!("n{n}"), |s| (*s).to_owned()));
            }
        }
    }
    out
}

/// The Big-O text of a cost: "O(1)", "O(n)", "O(n·m)", "O(n²)", "O(n log n)", "O(2^n)".
pub fn big_o(e: Option<&Event>, names: &HashMap<String, String>) -> String {
    let Some(e) = e else { return "O(1)".to_owned() };
    if e.exp {
        return "O(2^n)".to_owned();
    }
    let mut order: Vec<&str> = Vec::new();
    let mut power: HashMap<&str, usize> = HashMap::new();
    for key in &e.factors {
        let letter = names.get(key).map_or("n", String::as_str);
        if !power.contains_key(letter) {
            order.push(letter);
        }
        *power.entry(letter).or_insert(0) += 1;
    }
    let mut text = order
        .iter()
        .map(|l| {
            let p = power.get(l).copied().unwrap_or(1);
            match POWERS.get(p) {
                Some(sup) => format!("{l}{sup}"),
                None => format!("{l}^{p}"),
            }
        })
        .collect::<Vec<_>>()
        .join("·");
    if let Some(log) = &e.log {
        let letter = names.get(log).map_or("n", String::as_str);
        text = if text.is_empty() { format!("log {letter}") } else { format!("{text} log {letter}") };
    }
    format!("O({})", if text.is_empty() { "1" } else { &text })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ev(factors: &[&str], log: Option<&str>) -> Event {
        Event {
            factors: factors.iter().map(|s| (*s).to_owned()).collect(),
            log: log.map(str::to_owned),
            exp: false,
            line: 1,
            why: String::new(),
            fix: None,
            bonus: 0,
        }
    }

    #[test]
    fn big_o_texts() {
        let a = ev(&["items", "prices"], None);
        let names = letters(&[Some(&a)]);
        assert_eq!(big_o(Some(&a), &names), "O(n·m)");
        let b = ev(&["rows", "rows"], None);
        assert_eq!(big_o(Some(&b), &letters(&[Some(&b)])), "O(n²)");
        let c = ev(&["days", "rows"], Some("rows"));
        assert_eq!(big_o(Some(&c), &letters(&[Some(&c)])), "O(n·m log m)");
        assert_eq!(big_o(None, &HashMap::new()), "O(1)");
        let d = ev(&[], Some("rows"));
        assert_eq!(big_o(Some(&d), &letters(&[Some(&d)])), "O(log n)");
        assert_eq!(rank(Some(&c)), 25);
        assert_eq!(tone_of(Some(&ev(&["a"], None))), Tone::Grows);
        assert_eq!(tone_of(Some(&b)), Tone::Heavy);
    }

    #[test]
    fn bounds() {
        assert_eq!(bound_of("i < rows.length", 3, "").0.map(|s| s.key), Some("rows".into()));
        assert_eq!(bound_of("true", 3, "").0, None);
        assert_eq!(bound_of("i < 10", 3, "let i = 0").0, None);
        assert_eq!(bound_of("i < 10", 3, "let i = items.length").0.map(|s| s.key), Some("items".into()));
        assert!(bound_of("i < workers", 3, "").1);
        assert_eq!(bound_of("queue", 3, "").0.map(|s| s.key), Some("queue".into()));
        assert_eq!(bound_of("!done", 7, "").0.map(|s| s.key), Some("loop:7".into()));
        assert_eq!(size_named("this.rows").label.as_deref(), Some("rows"));
    }
}
