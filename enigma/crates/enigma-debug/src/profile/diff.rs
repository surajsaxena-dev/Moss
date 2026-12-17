//! The comparison of two profiles of one program: which functions take a larger or a smaller
//! share of the time.
//!
//! - The share of a function is its inclusive time (its own time and the time of all that it
//!   calls) over the total of the profile. A function counts once for each stack, so recursion
//!   does not count two times.
//! - A function is a name, a file and a first line. A function that moved in its file (another
//!   first line) still matches by its name and file, when only one function in each profile has
//!   them.
//! - The comparison keeps the functions with a share of 0.5% or more in one of the profiles, and
//!   gives the 50 largest changes. The nodes "(other)" and "(truncated)" are groups, not
//!   functions: they stay out.

use super::tree::{OTHER, TRUNCATED};
use super::{FlameChange, FlameNode, Profile, ProfileDiff};
use std::collections::HashMap;

const MIN_SHARE: f64 = 0.005;
const MAX_CHANGES: usize = 50;

#[derive(Clone)]
struct Share {
    name: String,
    file: Option<String>,
    line: u32,
    share: f64,
}

fn key_of(name: &str, file: &Option<String>, line: u32) -> String {
    format!("{name}\u{0}{}\u{0}{line}", file.as_deref().unwrap_or("\u{1}"))
}

fn place_of(name: &str, file: &Option<String>) -> String {
    format!("{name}\u{0}{}", file.as_deref().unwrap_or("\u{1}"))
}

/// The inclusive share of each function of a profile.
fn shares(profile: &Profile) -> HashMap<String, Share> {
    let mut out: HashMap<String, Share> = HashMap::new();
    let total = profile.root.total;
    if total <= 0.0 {
        return out;
    }
    // The functions on the path from the root to the node now, with their count.
    fn visit(node: &FlameNode, on_path: &mut HashMap<String, u32>, out: &mut HashMap<String, Share>) {
        let key = key_of(&node.name, &node.file, node.line);
        let depth = on_path.get(&key).copied().unwrap_or(0);
        let group = node.file.is_none() && (node.name == OTHER || node.name == TRUNCATED);
        if depth == 0 && !group {
            out.entry(key.clone())
                .and_modify(|s| s.share += node.total)
                .or_insert_with(|| Share { name: node.name.clone(), file: node.file.clone(), line: node.line, share: node.total });
        }
        on_path.insert(key.clone(), depth + 1);
        for c in &node.children {
            visit(c, on_path, out);
        }
        on_path.insert(key, depth);
    }
    let mut on_path = HashMap::new();
    for c in &profile.root.children {
        visit(c, &mut on_path, &mut out);
    }
    for s in out.values_mut() {
        s.share /= total;
    }
    out
}

fn round(n: f64) -> f64 {
    (n * 10_000.0).round() / 10_000.0
}

/// Compare a profile (`a`, before) with another (`b`, after).
pub fn diff_profiles(a: &Profile, b: &Profile) -> ProfileDiff {
    let before = shares(a);
    let after = shares(b);
    let mut pairs: Vec<(Option<Share>, Option<Share>)> = Vec::new();
    // The functions with no exact match, by their name and file.
    let mut only_before: HashMap<String, Vec<Share>> = HashMap::new();
    let mut only_after: HashMap<String, Vec<Share>> = HashMap::new();
    // A fixed order of keys, so that equal changes come out in the same order every time.
    let mut keys: Vec<&String> = before.keys().collect();
    keys.sort();
    for key in keys {
        let s = &before[key];
        match after.get(key) {
            Some(m) => pairs.push((Some(s.clone()), Some(m.clone()))),
            None => only_before.entry(place_of(&s.name, &s.file)).or_default().push(s.clone()),
        }
    }
    let mut akeys: Vec<&String> = after.keys().collect();
    akeys.sort();
    for key in akeys {
        if !before.contains_key(key) {
            let s = &after[key];
            only_after.entry(place_of(&s.name, &s.file)).or_default().push(s.clone());
        }
    }
    let mut places: Vec<String> = only_before.keys().cloned().collect();
    places.sort();
    for place in places {
        let list = only_before.remove(&place).unwrap_or_default();
        let other = only_after.get(&place);
        if list.len() == 1 && other.is_some_and(|o| o.len() == 1) {
            let o = only_after.remove(&place).unwrap_or_default();
            pairs.push((Some(list[0].clone()), Some(o[0].clone())));
        } else {
            for s in list {
                pairs.push((Some(s), None));
            }
        }
    }
    let mut rest: Vec<(String, Vec<Share>)> = only_after.into_iter().collect();
    rest.sort_by(|x, y| x.0.cmp(&y.0));
    for (_, list) in rest {
        for s in list {
            pairs.push((None, Some(s)));
        }
    }

    let mut changes: Vec<FlameChange> = Vec::new();
    for (b4, af) in pairs {
        let x = b4.as_ref().map_or(0.0, |s| s.share);
        let y = af.as_ref().map_or(0.0, |s| s.share);
        if x.max(y) < MIN_SHARE {
            continue;
        }
        let Some(f) = af.or(b4) else { continue };
        changes.push(FlameChange { name: f.name, file: f.file, line: f.line, before: round(x), after: round(y) });
    }
    changes.sort_by(|m, n| {
        let d = (n.after - n.before).abs() - (m.after - m.before).abs();
        if d != 0.0 {
            return if d > 0.0 { std::cmp::Ordering::Greater } else { std::cmp::Ordering::Less };
        }
        m.name.cmp(&n.name).then(m.line.cmp(&n.line))
    });
    changes.truncate(MAX_CHANGES);
    ProfileDiff { changes }
}

#[cfg(test)]
mod tests {
    use super::super::tree::{ProfileFrame, ProfileStack, StacksMeta, from_stacks};
    use super::*;

    fn fr(name: &str, line: u32) -> ProfileFrame {
        ProfileFrame { name: name.to_owned(), file: Some("/r/a.js".into()), line }
    }

    fn profile(parts: &[(&[(&str, u32)], f64)]) -> Profile {
        let stacks: Vec<ProfileStack> = parts
            .iter()
            .map(|(frames, w)| ProfileStack { frames: frames.iter().map(|(n, l)| fr(n, *l)).collect(), weight: *w })
            .collect();
        from_stacks(&stacks, &StacksMeta { language: "node", unit: "ms", samples: 1.0, duration_ms: None })
    }

    #[test]
    fn finds_what_got_slower_and_faster() {
        let a = profile(&[(&[("main", 1), ("parse", 10)], 80.0), (&[("main", 1), ("render", 20)], 20.0)]);
        let b = profile(&[(&[("main", 1), ("parse", 10)], 20.0), (&[("main", 1), ("render", 20)], 80.0)]);
        let d = diff_profiles(&a, &b);
        let render = d.changes.iter().find(|c| c.name == "render").unwrap();
        assert_eq!((render.before, render.after), (0.2, 0.8));
        let parse = d.changes.iter().find(|c| c.name == "parse").unwrap();
        assert_eq!((parse.before, parse.after), (0.8, 0.2));
        // "main" is 100% in both: no change, but listed with equal shares at the end.
        assert!(d.changes.iter().position(|c| c.name == "main").unwrap() >= 2);
    }

    #[test]
    fn a_function_that_moved_still_matches() {
        let a = profile(&[(&[("main", 1), ("work", 10)], 100.0)]);
        let b = profile(&[(&[("main", 1), ("work", 14)], 100.0)]);
        let d = diff_profiles(&a, &b);
        let work = d.changes.iter().filter(|c| c.name == "work").collect::<Vec<_>>();
        assert_eq!(work.len(), 1);
        assert_eq!((work[0].before, work[0].after, work[0].line), (1.0, 1.0, 14));
    }

    #[test]
    fn recursion_counts_once() {
        let a = profile(&[(&[("f", 1), ("f", 1), ("f", 1)], 100.0)]);
        let d = diff_profiles(&a, &a);
        assert_eq!(d.changes.len(), 1);
        assert_eq!(d.changes[0].before, 1.0);
    }
}
