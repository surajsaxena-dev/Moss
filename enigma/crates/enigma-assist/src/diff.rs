//! A unified diff of two texts, line by line (the Myers algorithm), with three lines of
//! context, as `git diff` writes it. The common start and end of the two texts are cut first,
//! so a small change in a large file is fast. A very large change becomes one hunk. Myers keeps
//! only the band of each step that the way back reads, so the memory stays small.
//!
//! Also: `apply_edits` (old text to new text, each old text once) and `apply_patch` (a unified
//! diff of one file), for the changes that the assistants propose.

use enigma_core::{EngineError, Result};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Op {
    Same,
    Del,
    Add,
}

/// The longest edit script that Myers looks for. A longer one becomes one hunk.
const MAX_D: isize = 2000;
/// More lines than this in the changed middle also become one hunk.
const MAX_LINES: usize = 20_000;

fn myers<'a>(a: &[&'a str], b: &[&'a str]) -> Option<Vec<(Op, &'a str)>> {
    let n = a.len() as isize;
    let m = b.len() as isize;
    if a.len() + b.len() > MAX_LINES {
        return None;
    }
    let max = (n + m).min(MAX_D);
    let offset = max + 1;
    let idx = |k: isize| (offset + k) as usize;
    let mut v = vec![0i32; (2 * max + 3) as usize];
    // The band of v that each step reads, kept for the way back.
    let mut trace: Vec<(usize, Vec<i32>)> = Vec::new();
    for d in 0..=max {
        let lo = (offset - d - 1).max(0) as usize;
        let hi = v.len().min((offset + d + 2) as usize);
        trace.push((lo, v[lo..hi].to_vec()));
        let mut k = -d;
        while k <= d {
            let mut x = if k == -d || (k != d && v[idx(k - 1)] < v[idx(k + 1)]) {
                v[idx(k + 1)] as isize
            } else {
                v[idx(k - 1)] as isize + 1
            };
            let mut y = x - k;
            while x < n && y < m && a[x as usize] == b[y as usize] {
                x += 1;
                y += 1;
            }
            v[idx(k)] = x as i32;
            if x >= n && y >= m {
                return Some(backtrack(&trace, a, b, offset));
            }
            k += 2;
        }
    }
    None
}

fn backtrack<'a>(trace: &[(usize, Vec<i32>)], a: &[&'a str], b: &[&'a str], offset: isize) -> Vec<(Op, &'a str)> {
    let mut ops = Vec::new();
    let mut x = a.len() as isize;
    let mut y = b.len() as isize;
    for d in (0..trace.len() as isize).rev() {
        let (lo, data) = &trace[d as usize];
        let at = |k: isize| -> isize {
            let i = offset + k - *lo as isize;
            if i < 0 { 0 } else { data.get(i as usize).copied().unwrap_or(0) as isize }
        };
        let k = x - y;
        let prev_k = if k == -d || (k != d && at(k - 1) < at(k + 1)) { k + 1 } else { k - 1 };
        let prev_x = at(prev_k);
        let prev_y = prev_x - prev_k;
        while x > prev_x && y > prev_y {
            ops.push((Op::Same, a[(x - 1) as usize]));
            x -= 1;
            y -= 1;
        }
        if d > 0 {
            if x == prev_x {
                ops.push((Op::Add, b[(y - 1).max(0) as usize]));
            } else {
                ops.push((Op::Del, a[(x - 1).max(0) as usize]));
            }
        }
        x = prev_x;
        y = prev_y;
    }
    ops.reverse();
    ops
}

fn lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<&str> = text.split('\n').collect();
    if out.last() == Some(&"") {
        out.pop();
    }
    out
}

/// The unified diff of two texts. Empty when they are the same.
pub fn unified_diff(path: &str, before: &str, after: &str) -> String {
    const CONTEXT: usize = 3;
    if before == after {
        return String::new();
    }
    let a = lines(before);
    let b = lines(after);
    let mut head = 0;
    while head < a.len() && head < b.len() && a[head] == b[head] {
        head += 1;
    }
    let mut tail = 0;
    while tail < a.len() - head && tail < b.len() - head && a[a.len() - 1 - tail] == b[b.len() - 1 - tail] {
        tail += 1;
    }
    let mid_a = &a[head..a.len() - tail];
    let mid_b = &b[head..b.len() - tail];
    let middle = myers(mid_a, mid_b).unwrap_or_else(|| {
        mid_a.iter().map(|l| (Op::Del, *l)).chain(mid_b.iter().map(|l| (Op::Add, *l))).collect()
    });
    let mut ops: Vec<(Op, &str)> = a[..head].iter().map(|l| (Op::Same, *l)).collect();
    ops.extend(middle);
    ops.extend(a[a.len() - tail..].iter().map(|l| (Op::Same, *l)));
    let changed: Vec<bool> = ops.iter().map(|(op, _)| *op != Op::Same).collect();
    let mut out: Vec<String> = vec![
        format!("--- {}", if before.is_empty() { "/dev/null".to_owned() } else { format!("a/{path}") }),
        format!("+++ b/{path}"),
    ];
    let mut i = 0;
    while i < ops.len() {
        if !changed[i] {
            i += 1;
            continue;
        }
        let start = i.saturating_sub(CONTEXT);
        let mut end = i;
        // Extend the hunk while the next change is near.
        loop {
            while end < ops.len() && changed[end] {
                end += 1;
            }
            let mut gap = end;
            while gap < ops.len() && !changed[gap] && gap - end < CONTEXT * 2 {
                gap += 1;
            }
            if gap < ops.len() && changed[gap] {
                end = gap;
            } else {
                break;
            }
        }
        let stop = ops.len().min(end + CONTEXT);
        let mut old_line = 1usize;
        let mut new_line = 1usize;
        for (op, _) in &ops[..start] {
            if *op != Op::Add {
                old_line += 1;
            }
            if *op != Op::Del {
                new_line += 1;
            }
        }
        let body = &ops[start..stop];
        let old_count = body.iter().filter(|(op, _)| *op != Op::Add).count();
        let new_count = body.iter().filter(|(op, _)| *op != Op::Del).count();
        out.push(format!(
            "@@ -{},{} +{},{} @@",
            if old_count == 0 { old_line - 1 } else { old_line },
            old_count,
            if new_count == 0 { new_line - 1 } else { new_line },
            new_count
        ));
        for (op, line) in body {
            let sign = match op {
                Op::Same => ' ',
                Op::Del => '-',
                Op::Add => '+',
            };
            out.push(format!("{sign}{line}"));
        }
        i = stop;
    }
    format!("{}\n", out.join("\n"))
}

/// One edit: the exact old text, and the text that replaces it.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Edit {
    pub old: String,
    pub new: String,
}

/// Apply edits to a text: each "old" must be in the text once.
pub fn apply_edits(text: &str, edits: &[Edit]) -> Result<String> {
    let mut out = text.to_owned();
    for (i, e) in edits.iter().enumerate() {
        let n = i + 1;
        if e.old.is_empty() {
            return Err(EngineError::invalid(format!(
                "Edit {n} has no old text. Only a new file can have an empty old text."
            )));
        }
        let Some(at) = out.find(&e.old) else {
            return Err(EngineError::invalid(format!(
                "The old text of edit {n} is not in the file. Read the file again and copy the text exactly."
            )));
        };
        // A second place counts too when it overlaps the first.
        let next = out[at..].char_indices().nth(1).map(|(i, _)| at + i);
        if next.is_some_and(|s| out[s..].contains(&e.old)) {
            return Err(EngineError::invalid(format!(
                "The old text of edit {n} is in the file more than once. Give more lines around it."
            )));
        }
        out.replace_range(at..at + e.old.len(), &e.new);
    }
    Ok(out)
}

/// Where a block of lines starts in the text, near the line of its hunk. None when it is not there.
fn find_block(src: &[String], block: &[String], hint: usize, from: usize) -> Option<usize> {
    let fits = |at: isize| -> bool {
        if at < from as isize {
            return false;
        }
        let at = at as usize;
        at + block.len() <= src.len() && block.iter().enumerate().all(|(j, l)| src[at + j] == *l)
    };
    if block.is_empty() {
        return Some(hint.max(from));
    }
    for d in 0..=200isize {
        if fits(hint as isize - d) {
            return Some((hint as isize - d) as usize);
        }
        if d > 0 && fits(hint as isize + d) {
            return Some((hint as isize + d) as usize);
        }
    }
    None
}

fn hunk_start(line: &str) -> Option<usize> {
    let rest = line.strip_prefix("@@ -")?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    if digits.is_empty() || !line[3..].contains(" @@") {
        return None;
    }
    digits.parse().ok()
}

/// Apply a unified diff of one file to its text. The hunks come in order, and the context and
/// the removed lines of each hunk must be in the text. A hunk may sit a few lines away from the
/// line that it names.
pub fn apply_patch(text: &str, diff: &str) -> Result<String> {
    let src: Vec<String> = text.split('\n').map(str::to_owned).collect();
    let normalized = diff.replace("\r\n", "\n");
    let lines: Vec<&str> = normalized.split('\n').collect();
    let mut out: Vec<String> = Vec::new();
    let mut pos = 0usize;
    let mut hunks = 0usize;
    let mut i = 0usize;
    while i < lines.len() {
        let start = hunk_start(lines[i]);
        i += 1;
        let Some(start) = start else { continue };
        hunks += 1;
        let mut before: Vec<String> = Vec::new();
        let mut after: Vec<String> = Vec::new();
        while i < lines.len() && !lines[i].starts_with("@@") {
            let l = lines[i];
            if l.starts_with("diff --git") || (l.starts_with("--- ") && lines.get(i + 1).is_some_and(|n| n.starts_with("+++ "))) {
                break;
            }
            i += 1;
            if l.starts_with('\\') {
                continue;
            }
            if l.starts_with(' ') || l.is_empty() {
                let t = l.get(1..).unwrap_or("").to_owned();
                before.push(t.clone());
                after.push(t);
            } else if let Some(t) = l.strip_prefix('-') {
                before.push(t.to_owned());
            } else if let Some(t) = l.strip_prefix('+') {
                after.push(t.to_owned());
            } else {
                return Err(EngineError::invalid(format!("Hunk {hunks} of the diff has a line that is not valid.")));
            }
        }
        // The end of the diff text can leave an empty line that is no part of the hunk.
        while before.last().is_some_and(String::is_empty) && after.last().is_some_and(String::is_empty) && i >= lines.len() {
            before.pop();
            after.pop();
        }
        let Some(at) = find_block(&src, &before, start.saturating_sub(1), pos) else {
            return Err(EngineError::invalid(format!(
                "Hunk {hunks} of the diff does not match the file. Read the file again and make the diff from it."
            )));
        };
        out.extend(src[pos.min(at)..at].iter().cloned());
        out.extend(after);
        pos = at + before.len();
    }
    if hunks == 0 {
        return Err(EngineError::invalid("The diff has no hunk."));
    }
    out.extend(src[pos.min(src.len())..].iter().cloned());
    Ok(out.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diff_has_hunks_and_context() {
        let before = "a\nb\nc\nd\ne\nf\ng\nh\ni\nj\n";
        let after = "a\nb\nc\nd\nE\nf\ng\nh\ni\nj\n";
        let diff = unified_diff("x.txt", before, after);
        assert_eq!(
            diff,
            "--- a/x.txt\n+++ b/x.txt\n@@ -2,7 +2,7 @@\n b\n c\n d\n-e\n+E\n f\n g\n h\n"
        );
        assert_eq!(unified_diff("x", "same", "same"), "");
        assert!(unified_diff("new.txt", "", "hello\n").starts_with("--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,1 @@\n+hello\n"));
    }

    #[test]
    fn diff_round_trips_through_patch() {
        let before: String = (1..=40).map(|n| format!("line {n}\n")).collect();
        let mut after = before.replace("line 5\n", "five\nfive and a half\n").replace("line 30\n", "");
        after.push_str("the end\n");
        let diff = unified_diff("f.txt", &before, &after);
        assert_eq!(apply_patch(&before, &diff).unwrap(), after);
    }

    #[test]
    fn patch_finds_a_hunk_that_moved() {
        let before: String = (1..=30).map(|n| format!("l{n}\n")).collect();
        let diff = "@@ -1,3 +1,3 @@\n l10\n-l11\n+eleven\n l12\n";
        assert!(apply_patch(&before, diff).unwrap().contains("eleven"));
        assert_eq!(apply_patch("x\n", "no hunk here").unwrap_err().code, "E_INVALID");
        assert_eq!(apply_patch("x\n", "@@ -1,1 +1,1 @@\n-nope\n+y\n").unwrap_err().code, "E_INVALID");
    }

    #[test]
    fn edits_need_one_exact_place() {
        let e = |old: &str, new: &str| Edit { old: old.to_owned(), new: new.to_owned() };
        assert_eq!(apply_edits("a b c", &[e("b", "B")]).unwrap(), "a B c");
        assert_eq!(apply_edits("a b b", &[e("b", "B")]).unwrap_err().code, "E_INVALID");
        assert_eq!(apply_edits("a", &[e("x", "y")]).unwrap_err().code, "E_INVALID");
        assert_eq!(apply_edits("a", &[e("", "y")]).unwrap_err().code, "E_INVALID");
        // Two edits in order: the second sees the first.
        assert_eq!(apply_edits("a b", &[e("a", "b"), e("b b", "c")]).unwrap(), "c");
        // An old text that overlaps itself counts twice.
        assert!(apply_edits("aaa", &[e("aa", "x")]).is_err());
    }

    #[test]
    fn a_big_change_still_diffs() {
        let before: String = (0..3000).map(|n| format!("a{n}\n")).collect();
        let after: String = (0..3000).map(|n| format!("b{n}\n")).collect();
        let diff = unified_diff("big.txt", &before, &after);
        assert!(diff.contains("@@ -1,3000 +1,3000 @@"));
    }
}
