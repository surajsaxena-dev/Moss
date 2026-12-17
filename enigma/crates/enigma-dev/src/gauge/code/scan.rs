//! The state of the read of one code file (`scan.ts` of Rumi). The reader of each language walks the
//! tree and tells the scan about each loop, search, sort, growth, lock and risk. The scan keeps the
//! loops around the current place, so the cost of a place is the product of the sizes of its loops.

use super::cost::{Event, Size, rank};
use super::risks::RiskInit;
use super::syntax::Source;
use crate::gauge::types::{CodeLanguage, Risk};
use std::collections::HashMap;
use tree_sitter::Node;

/// A loop around the current place.
#[derive(Debug, Clone)]
pub struct Frame {
    pub size: Size,
    pub line: u32,
    /// A loop with a count, for example "i < workers".
    pub counted: bool,
    /// The names that the loop gives to each item: "order" in "for (const order of orders)".
    pub vars: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnitKind {
    Function,
    Method,
}

#[derive(Debug, Clone)]
pub struct UnitInit {
    /// The name to show: "totalOf", "OrderCache.put", "GET /orders".
    pub name: String,
    /// The name that a call to itself uses: "fib", "put".
    pub self_name: String,
    pub kind: UnitKind,
    /// The class of a method.
    pub owner: Option<String>,
    pub line: u32,
    /// True when the function keeps its results (a cache decorator).
    pub memo: bool,
}

/// A function, method or component with its costliest places.
#[derive(Debug, Clone)]
pub struct Unit {
    pub name: String,
    pub self_name: String,
    pub kind: UnitKind,
    pub owner: Option<String>,
    pub line: u32,
    pub time: Option<Event>,
    pub space: Option<Event>,
    /// True when it has a loop, a sort, a call to itself or a growth.
    pub costly: bool,
    pub self_calls: Vec<u32>,
    /// True when a call to itself walks a part, for example node.left.
    pub tree_walk: bool,
    pub memo: bool,
    /// True when it returns JSX.
    pub jsx: bool,
}

#[derive(Debug, Clone)]
pub struct ClassInfo {
    pub name: String,
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct Grow {
    pub line: u32,
    pub noun: Option<String>,
}

/// A collection that lives as long as the process: a module value or a field of a class.
#[derive(Debug, Clone)]
pub struct Store {
    pub name: String,
    pub owner: Option<String>,
    /// The kind as the code writes it: "Map", "array", "dict", "HashMap".
    pub kind: String,
    pub line: u32,
    pub grow: Option<Grow>,
    pub shrink: bool,
    /// Something takes items from the front: shift, popleft, poll.
    pub take: bool,
    /// The code compares its size with a limit.
    pub check: bool,
}

/// Two locks that one function holds at the same time: first `a`, then `b`.
#[derive(Debug, Clone)]
pub struct LockPair {
    pub a: String,
    pub b: String,
    pub line: u32,
    pub fn_name: String,
}

#[derive(Debug)]
struct Scope {
    unit: Option<usize>,
    own: bool,
    is_async: bool,
    handler: bool,
    frames: Vec<Frame>,
    held: Vec<String>,
}

/// The kind of a name, for the search rules: a list is slow to search, a set is fast.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NameKind {
    List,
    Set,
    Map,
    Str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StoreOp {
    Grow,
    Shrink,
    Take,
    Check,
}

/// Why a blocking call hurts here.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Blocking {
    Handler,
    Async,
}

/// A value that is not a name for the item of a collection: seen[k] = true.
fn literal_word(w: &str) -> bool {
    let lower = w.to_lowercase();
    matches!(lower.as_str(), "true" | "false" | "null" | "none" | "nil" | "undefined")
        || w.chars().next().is_some_and(|c| c.is_ascii_digit())
}

/// The first word that can name the item of a collection: not a literal, and not one letter.
pub fn pick_noun(words: &[Option<String>]) -> Option<String> {
    words.iter().flatten().find(|w| w.chars().count() >= 3 && !literal_word(w)).cloned()
}

fn loop_text(f: &Size) -> String {
    match &f.label {
        Some(label) => format!("a loop over {label}"),
        None => "a loop".to_owned(),
    }
}

/// " in a loop over b in a loop over a", from the inner loop to the outer loop.
fn chain(frames: &[Frame]) -> String {
    frames.iter().rev().map(|f| format!(" in {}", loop_text(&f.size))).collect()
}

/// The fix for a search in a loop.
pub fn map_fix(lang: CodeLanguage, label: Option<&str>) -> String {
    let of = label.map_or(String::new(), |l| format!(" of {l}"));
    match lang {
        CodeLanguage::Python => format!("A dict or a set{of} makes it O(n)."),
        CodeLanguage::Java => format!("A HashMap or a HashSet{of} makes it O(n)."),
        _ => format!("A map{of} makes it O(n)."),
    }
}

fn concat_fix(lang: CodeLanguage) -> &'static str {
    match lang {
        CodeLanguage::Java => "Use a StringBuilder.",
        CodeLanguage::Python => "Collect the parts in a list, then use ''.join one time.",
        CodeLanguage::Go => "Use a strings.Builder.",
        CodeLanguage::Ts | CodeLanguage::Js => "Collect the parts in an array, then join them one time.",
    }
}

pub struct Scan<'a> {
    pub src: &'a Source,
    pub units: Vec<Unit>,
    pub classes: Vec<ClassInfo>,
    pub risks: Vec<Risk>,
    pub pairs: Vec<LockPair>,
    /// In the order of the first place of each store.
    pub stores: Vec<Store>,
    store_index: HashMap<String, usize>,
    /// The kinds of the names of the file.
    pub kinds: HashMap<String, NameKind>,
    pub frames: Vec<Frame>,
    held: Vec<String>,
    scopes: Vec<Scope>,
    current: Option<usize>,
}

impl<'a> Scan<'a> {
    pub fn new(src: &'a Source) -> Self {
        Self {
            src,
            units: Vec::new(),
            classes: Vec::new(),
            risks: Vec::new(),
            pairs: Vec::new(),
            stores: Vec::new(),
            store_index: HashMap::new(),
            kinds: HashMap::new(),
            frames: Vec::new(),
            held: Vec::new(),
            scopes: Vec::new(),
            current: None,
        }
    }

    pub fn lang(&self) -> CodeLanguage {
        self.src.lang
    }

    /// The line (from 1) where a node starts.
    pub fn line(&self, node: Node<'_>) -> u32 {
        self.src.line_at(node.start_byte())
    }

    /// The text of a node.
    pub fn text(&self, node: Node<'_>) -> &'a str {
        self.src.text.get(node.start_byte()..node.end_byte()).unwrap_or("")
    }

    /// The function around the current place, or None at the module level.
    pub fn unit(&self) -> Option<&Unit> {
        self.current.and_then(|i| self.units.get(i))
    }

    fn unit_mut(&mut self) -> Option<&mut Unit> {
        self.current.and_then(|i| self.units.get_mut(i))
    }

    /// Note that the current function returns JSX.
    pub fn mark_jsx(&mut self) {
        if let Some(u) = self.unit_mut() {
            u.jsx = true;
        }
    }

    /// The name to use in a risk: the function, or None at the module level.
    pub fn fn_name(&self) -> Option<String> {
        self.unit().map(|u| u.name.clone())
    }

    /// The lock that the current function holds last.
    pub fn last_held(&self) -> Option<&str> {
        self.held.last().map(String::as_str)
    }

    /// Enter a function. A new unit starts with no loops and no locks.
    pub fn enter(&mut self, unit: Option<UnitInit>, is_async: bool, handler: bool) {
        let own = unit.is_some();
        if let Some(init) = unit {
            self.units.push(Unit {
                name: init.name,
                self_name: init.self_name,
                kind: init.kind,
                owner: init.owner,
                line: init.line,
                time: None,
                space: None,
                costly: false,
                self_calls: Vec::new(),
                tree_walk: false,
                memo: init.memo,
                jsx: false,
            });
            self.current = Some(self.units.len() - 1);
        }
        let (frames, held) = if own {
            (std::mem::take(&mut self.frames), std::mem::take(&mut self.held))
        } else {
            (Vec::new(), Vec::new())
        };
        // `current` before the new unit is kept by the scope that was pushed before.
        self.scopes.push(Scope { unit: self.current, own, is_async, handler, frames, held });
    }

    pub fn leave(&mut self) {
        let Some(scope) = self.scopes.pop() else { return };
        if scope.own {
            self.frames = scope.frames;
            self.held = scope.held;
            // The unit around is the one of the scope below.
            self.current = self.scopes.last().and_then(|s| s.unit);
        }
    }

    /// Why a blocking call hurts here: in a request handler, in an async function, or not at all.
    pub fn blocking(&self) -> Option<Blocking> {
        let mut found = None;
        for s in &self.scopes {
            if s.handler {
                return Some(Blocking::Handler);
            }
            if s.is_async {
                found = Some(Blocking::Async);
            }
        }
        found
    }

    /// True inside an async function.
    pub fn in_async(&self) -> bool {
        self.scopes.iter().any(|s| s.is_async)
    }

    // -----------------------------------------------------------------------
    // Loops and costs
    // -----------------------------------------------------------------------

    pub fn push(&mut self, size: Size, line: u32, counted: bool, vars: Vec<String>) {
        self.frames.push(Frame { size, line, counted, vars });
    }

    pub fn pop(&mut self) {
        self.frames.pop();
    }

    fn time(&mut self, e: Event, costly: bool) {
        let Some(u) = self.unit_mut() else { return };
        if costly {
            u.costly = true;
        }
        if rank(Some(&e)) > rank(u.time.as_ref()) {
            u.time = Some(e);
        }
    }

    fn space(&mut self, e: Event, costly: bool) {
        let Some(u) = self.unit_mut() else { return };
        if costly {
            u.costly = true;
        }
        if rank(Some(&e)) > rank(u.space.as_ref()) {
            u.space = Some(e);
        }
    }

    fn keys(&self, extra: Option<&Size>) -> Vec<String> {
        let mut out: Vec<String> = self.frames.iter().map(|f| f.size.key.clone()).collect();
        if let Some(e) = extra {
            out.push(e.key.clone());
        }
        out
    }

    /// True when a size is a part of the item of an outer loop: "order.items" in a loop over orders.
    /// Then the loops walk one nested list, and a map does not help.
    fn part_of_item(&self, size: &Size) -> bool {
        self.frames.iter().any(|f| {
            f.vars.iter().any(|v| {
                size.key == *v
                    || size.key.starts_with(&format!("{v}."))
                    || size.key.starts_with(&format!("{v}["))
                    || size.key.starts_with(&format!("{v}?."))
            })
        })
    }

    /// A loop over `size` at the current place. The caller pushes the frame after.
    pub fn loop_over(&mut self, size: &Size, line: u32) {
        let why = format!("{}{} (line {line})", loop_text(size), chain(&self.frames));
        let fix = if !self.frames.is_empty() && !self.part_of_item(size) {
            Some(map_fix(self.lang(), size.label.as_deref()))
        } else {
            None
        };
        let event = Event { factors: self.keys(Some(size)), log: None, exp: false, line, why, fix, bonus: 0 };
        self.time(event, true);
    }

    /// A linear search in `size`, for example prices.find() or x in some_list.
    pub fn search(&mut self, size: &Size, line: u32) {
        let why = format!(
            "a search in {}{} (line {line})",
            size.label.as_deref().unwrap_or("a list"),
            chain(&self.frames)
        );
        let in_loop = !self.frames.is_empty();
        let fix = if in_loop && !self.part_of_item(size) {
            Some(map_fix(self.lang(), size.label.as_deref()))
        } else {
            None
        };
        let event = Event { factors: self.keys(Some(size)), log: None, exp: false, line, why, fix, bonus: 0 };
        self.time(event, in_loop);
    }

    pub fn sort(&mut self, size: &Size, line: u32) {
        let why = format!(
            "a sort of {}{} (line {line})",
            size.label.as_deref().unwrap_or("a list"),
            chain(&self.frames)
        );
        let fix = if self.frames.is_empty() { None } else { Some("Sort one time, before the loop.".to_owned()) };
        let event = Event {
            factors: self.keys(Some(size)),
            log: Some(size.key.clone()),
            exp: false,
            line,
            why,
            fix,
            bonus: 0,
        };
        self.time(event, true);
    }

    /// A string that grows with += in a loop: each step copies the whole string.
    pub fn concat(&mut self, name: &str, line: u32) {
        let Some(inner) = self.frames.last() else { return };
        let inner = inner.size.clone();
        let why = format!("{name} is a string that grows with +={} (line {line})", chain(&self.frames));
        let event = Event {
            factors: self.keys(Some(&inner)),
            log: None,
            exp: false,
            line,
            why,
            fix: Some(concat_fix(self.lang()).to_owned()),
            bonus: 0,
        };
        // The inner loop is in `frames` already: the key list of Rumi has it once, then once more.
        self.time(event, true);
    }

    /// A React list with no key: React draws all rows again at each change.
    pub fn no_key(&mut self, size: &Size, line: u32, param: &str) {
        let event = Event {
            factors: self.keys(Some(size)),
            log: None,
            exp: false,
            line,
            why: format!("draws all rows again at each change: the rows have no key (line {line})."),
            fix: Some(format!("Give each row a key, for example key={{{param}.id}}.")),
            bonus: 1,
        };
        self.time(event, true);
    }

    /// A collection that grows in a loop: its size follows the outer loop.
    pub fn grow(&mut self, name: &str, line: u32) {
        let Some(outer) = self.frames.first() else { return };
        let why = format!("{name} grows in {} (line {line})", loop_text(&outer.size));
        let key = outer.size.key.clone();
        self.space(Event { factors: vec![key], log: None, exp: false, line, why, fix: None, bonus: 0 }, true);
    }

    /// A new list from a loop over `size`: map, filter or a comprehension.
    pub fn build(&mut self, size: &Size, line: u32) {
        let why = format!("a new list from {} (line {line})", size.label.as_deref().unwrap_or("a loop"));
        self.space(
            Event { factors: vec![size.key.clone()], log: None, exp: false, line, why, fix: None, bonus: 0 },
            false,
        );
    }

    /// A copy of a collection.
    pub fn copy(&mut self, size: &Size, line: u32) {
        let why = format!("a copy of {} (line {line})", size.label.as_deref().unwrap_or("a list"));
        self.space(
            Event { factors: vec![size.key.clone()], log: None, exp: false, line, why, fix: None, bonus: 0 },
            false,
        );
    }

    /// A call of the function to itself. `part` is true when it walks a part, such as node.left.
    pub fn self_call(&mut self, line: u32, part: bool) {
        let Some(u) = self.unit_mut() else { return };
        u.self_calls.push(line);
        u.costly = true;
        if part {
            u.tree_walk = true;
        }
    }

    // -----------------------------------------------------------------------
    // Locks
    // -----------------------------------------------------------------------

    /// Take a lock. Each lock that the function holds now makes a pair with it.
    pub fn acquire(&mut self, id: &str, line: u32) {
        let fn_name = self.fn_name().unwrap_or_else(|| "the module".to_owned());
        for h in &self.held {
            if h != id {
                self.pairs.push(LockPair { a: h.clone(), b: id.to_owned(), line, fn_name: fn_name.clone() });
            }
        }
        self.held.push(id.to_owned());
    }

    pub fn release(&mut self, id: &str) {
        if let Some(i) = self.held.iter().rposition(|h| h == id) {
            self.held.remove(i);
        }
    }

    // -----------------------------------------------------------------------
    // Collections that live as long as the process
    // -----------------------------------------------------------------------

    fn store_key(name: &str, owner: Option<&str>) -> String {
        format!("{}\n{name}", owner.unwrap_or(""))
    }

    /// Add a module value or a field that holds a collection. The first place wins.
    pub fn store(&mut self, name: &str, owner: Option<&str>, kind: &str, line: u32) {
        let key = Self::store_key(name, owner);
        if self.store_index.contains_key(&key) {
            return;
        }
        self.store_index.insert(key, self.stores.len());
        self.stores.push(Store {
            name: name.to_owned(),
            owner: owner.map(str::to_owned),
            kind: kind.to_owned(),
            line,
            grow: None,
            shrink: false,
            take: false,
            check: false,
        });
    }

    pub fn find_store(&self, name: &str, owner: Option<&str>) -> Option<usize> {
        self.store_index.get(&Self::store_key(name, owner)).copied()
    }

    /// Note a change of a store: it grows, it shrinks, something takes from it, or a size check.
    pub fn store_op(&mut self, store: Option<usize>, op: StoreOp, line: u32, noun: Option<&str>) {
        let Some(s) = store.and_then(|i| self.stores.get_mut(i)) else { return };
        match op {
            StoreOp::Grow => {
                let word = noun.filter(|n| n.chars().count() >= 3 && !literal_word(n)).map(str::to_owned);
                match &mut s.grow {
                    None => s.grow = Some(Grow { line, noun: word }),
                    Some(g) if g.noun.is_none() && word.is_some() => g.noun = word,
                    Some(_) => {}
                }
            }
            StoreOp::Shrink => s.shrink = true,
            StoreOp::Take => s.take = true,
            StoreOp::Check => s.check = true,
        }
    }

    // -----------------------------------------------------------------------
    // Risks
    // -----------------------------------------------------------------------

    pub fn risk(&mut self, r: RiskInit) {
        let risk = r.into_risk(self.lang(), &self.src.path);
        self.risks.push(risk);
    }
}
