//! The flame tree of a profile, built from stacks.
//!
//! - A stack is a list of frames, the root first, with a weight: a time in ms or a number of
//!   samples.
//! - Equal frames (the same name, file and line) under the same parent merge into one node. The
//!   children of a node are sorted by their total, the largest first.
//! - The tree has limits, so that a screen can show it: a depth of 128 frames (deeper frames
//!   fold into the last node), 200 children for each node (the smallest children merge into one
//!   node "(other)") and 20,000 nodes in all (the smallest leaves fold into their parents).
//! - Values round to 0.01. A node with no time after the rounding goes away.

use super::{FlameNode, Profile};
use std::cmp::Ordering;
use std::collections::HashMap;

pub const MAX_DEPTH: usize = 128;
pub const MAX_CHILDREN: usize = 200;
pub const MAX_NODES: usize = 20_000;
/// The name of the node that holds the smallest children of a node with too many children.
pub const OTHER: &str = "(other)";
/// The name of the node that holds the stacks that the runtime cut (their root is not known).
pub const TRUNCATED: &str = "(truncated)";
const NAME_MAX: usize = 500;
const FILE_MAX: usize = 4096;

#[derive(Debug, Clone)]
pub struct ProfileFrame {
    pub name: String,
    /// An absolute path, or None.
    pub file: Option<String>,
    /// 1-based, 0 when unknown.
    pub line: u32,
}

#[derive(Debug, Clone)]
pub struct ProfileStack {
    /// The root first.
    pub frames: Vec<ProfileFrame>,
    /// A time in ms, or a number of samples.
    pub weight: f64,
}

#[derive(Debug, Clone)]
pub struct StacksMeta {
    pub language: &'static str,
    pub unit: &'static str,
    pub samples: f64,
    pub duration_ms: Option<f64>,
}

struct Draft {
    name: String,
    file: Option<String>,
    line: u32,
    self_w: f64,
    children: HashMap<String, Draft>,
}

struct Settled {
    name: String,
    file: Option<String>,
    line: u32,
    self_w: i64,
    total: i64,
    children: Vec<Settled>,
}

fn draft(name: String, file: Option<String>, line: u32) -> Draft {
    Draft { name, file, line, self_w: 0.0, children: HashMap::new() }
}

fn settle(node: &Draft) -> Settled {
    let own = (node.self_w * 100.0).round() as i64;
    let mut total = own;
    let mut children = Vec::new();
    for c in node.children.values() {
        let s = settle(c);
        if s.total <= 0 {
            continue;
        }
        total += s.total;
        children.push(s);
    }
    Settled { name: node.name.clone(), file: node.file.clone(), line: node.line, self_w: own, total, children }
}

fn compare(a: &Settled, b: &Settled) -> Ordering {
    b.total
        .cmp(&a.total)
        .then_with(|| a.name.cmp(&b.name))
        .then_with(|| a.line.cmp(&b.line))
        .then_with(|| a.file.as_deref().unwrap_or("").cmp(b.file.as_deref().unwrap_or("")))
}

/// Keep the largest children of each node. The others merge into one leaf "(other)".
fn cap_children(node: &mut Settled) {
    if node.children.len() > MAX_CHILDREN {
        node.children.sort_by(compare);
        let rest: Vec<Settled> = node.children.split_off(MAX_CHILDREN - 1);
        let sum: i64 = rest.iter().map(|c| c.total).sum();
        node.children.push(Settled { name: OTHER.to_owned(), file: None, line: 0, self_w: sum, total: sum, children: Vec::new() });
    }
    for c in &mut node.children {
        cap_children(c);
    }
}

/// Fold the smallest nodes into their parents until at most MAX_NODES stay.
fn cap_nodes(root: &mut Settled) {
    fn collect(n: &Settled, out: &mut Vec<i64>) {
        out.push(n.total);
        for c in &n.children {
            collect(c, out);
        }
    }
    let mut totals = Vec::new();
    collect(root, &mut totals);
    if totals.len() <= MAX_NODES {
        return;
    }
    totals.sort_unstable_by(|a, b| b.cmp(a));
    let floor = totals[MAX_NODES];
    fn fold(n: &mut Settled, floor: i64) {
        let mut kept = Vec::new();
        for c in std::mem::take(&mut n.children) {
            if c.total > floor {
                kept.push(c);
            } else {
                n.self_w += c.total;
            }
        }
        n.children = kept;
        for c in &mut n.children {
            fold(c, floor);
        }
    }
    fold(root, floor);
}

fn output(mut node: Settled) -> FlameNode {
    node.children.sort_by(compare);
    FlameNode {
        name: node.name,
        file: node.file,
        line: node.line,
        self_time: node.self_w as f64 / 100.0,
        total: node.total as f64 / 100.0,
        children: node.children.into_iter().map(output).collect(),
    }
}

/// Build a profile from stacks (the root frame first).
pub fn from_stacks(stacks: &[ProfileStack], meta: &StacksMeta) -> Profile {
    let mut root = draft("(root)".to_owned(), None, 0);
    for stack in stacks {
        let weight = stack.weight;
        if !weight.is_finite() || weight <= 0.0 {
            continue;
        }
        let mut node = &mut root;
        for frame in stack.frames.iter().take(MAX_DEPTH) {
            let name = if frame.name.is_empty() { "(unknown)".to_owned() } else { frame.name.chars().take(NAME_MAX).collect() };
            let file = frame.file.clone().filter(|f| !f.is_empty() && f.chars().count() <= FILE_MAX);
            let key = format!("{name}\u{0}{}\u{0}{}", file.as_deref().unwrap_or("\u{1}"), frame.line);
            node = node.children.entry(key).or_insert_with(|| draft(name, file, frame.line));
        }
        // Frames deeper than MAX_DEPTH fold into the last node.
        node.self_w += weight;
    }
    let mut tree = settle(&root);
    cap_children(&mut tree);
    cap_nodes(&mut tree);
    let out = output(tree);
    Profile {
        language: meta.language,
        unit: meta.unit,
        total: out.total,
        samples: if meta.samples.is_finite() { meta.samples.max(0.0).round() as u64 } else { 0 },
        duration_ms: meta.duration_ms.filter(|d| d.is_finite()).map(|d| (d.max(0.0) * 100.0).round() / 100.0),
        root: out,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(name: &str, line: u32) -> ProfileFrame {
        ProfileFrame { name: name.to_owned(), file: Some("/r/a.js".to_owned()), line }
    }

    fn meta() -> StacksMeta {
        StacksMeta { language: "node", unit: "ms", samples: 3.0, duration_ms: Some(10.0) }
    }

    #[test]
    fn merges_equal_frames_and_sorts() {
        let stacks = vec![
            ProfileStack { frames: vec![f("main", 1), f("a", 5)], weight: 10.0 },
            ProfileStack { frames: vec![f("main", 1), f("b", 9)], weight: 30.0 },
            ProfileStack { frames: vec![f("main", 1), f("a", 5)], weight: 5.0 },
            ProfileStack { frames: vec![f("main", 1)], weight: 1.0 },
            ProfileStack { frames: vec![f("main", 1)], weight: 0.0 },
        ];
        let p = from_stacks(&stacks, &meta());
        assert_eq!(p.total, 46.0);
        let main = &p.root.children[0];
        assert_eq!((main.name.as_str(), main.total, main.self_time), ("main", 46.0, 1.0));
        let names: Vec<&str> = main.children.iter().map(|c| c.name.as_str()).collect();
        assert_eq!(names, ["b", "a"]);
        assert_eq!(main.children[1].total, 15.0);
    }

    #[test]
    fn caps_children_into_other() {
        let stacks: Vec<ProfileStack> = (0..250)
            .map(|i| ProfileStack { frames: vec![f(&format!("fn{i}"), 1)], weight: 1.0 + f64::from(i) })
            .collect();
        let p = from_stacks(&stacks, &meta());
        assert_eq!(p.root.children.len(), MAX_CHILDREN);
        let other = p.root.children.iter().find(|c| c.name == OTHER).unwrap();
        assert!(other.total > 0.0);
        let sum: f64 = p.root.children.iter().map(|c| c.total).sum();
        assert!((sum - p.total).abs() < 0.01);
    }

    #[test]
    fn deep_stacks_fold_into_the_last_node() {
        let frames: Vec<ProfileFrame> = (0..300).map(|i| f(&format!("f{i}"), 1)).collect();
        let p = from_stacks(&[ProfileStack { frames, weight: 4.0 }], &meta());
        let mut depth = 0;
        let mut n = &p.root;
        while let Some(c) = n.children.first() {
            depth += 1;
            n = c;
        }
        assert_eq!(depth, MAX_DEPTH);
        assert_eq!(n.self_time, 4.0);
    }
}
