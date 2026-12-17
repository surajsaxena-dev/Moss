//! The CPU profile of a Node program.
//!
//! - `node --cpu-prof --cpu-prof-dir=<dir>` writes a `.cpuprofile` file (the JSON of a V8 CPU
//!   profile) into the folder when the program ends.
//! - Each sample names the node of the call tree that ran. The time of a sample is its time
//!   delta. The stack of a sample is the chain of the parents of its node.
//! - The samples of "(idle)" do not count. "(program)" and "(garbage collector)" stay, because
//!   they are time of the program.

use super::tree::{ProfileFrame, ProfileStack, StacksMeta, from_stacks};
use super::{Profile, read_capped};
use crate::util::file_url_to_path;
use enigma_core::{EngineError, Result};
use serde_json::Value;
use std::collections::HashMap;
use std::path::Path;

/// The arguments for `node` that write a CPU profile into `dir`.
pub fn profile_args(dir: &Path) -> Vec<String> {
    vec!["--cpu-prof".to_owned(), format!("--cpu-prof-dir={}", dir.display())]
}

/// The path of a script URL: a file URL or a path. Other URLs ("node:", "http:") give None.
pub fn file_of_url(url: &str) -> Option<String> {
    if url.is_empty() {
        return None;
    }
    if url.starts_with("file://") {
        return file_url_to_path(url);
    }
    // Old versions of Node give a path, not a URL.
    if url.starts_with('/') { Some(url.to_owned()) } else { None }
}

fn frame_of(node: &Value) -> ProfileFrame {
    let cf = node.get("callFrame");
    let name = cf
        .and_then(|c| c.get("functionName"))
        .and_then(Value::as_str)
        .filter(|n| !n.is_empty())
        .unwrap_or("(anonymous)")
        .to_owned();
    // V8 counts lines from 0.
    let line = cf
        .and_then(|c| c.get("lineNumber"))
        .and_then(Value::as_i64)
        .filter(|l| *l >= 0)
        .map_or(0, |l| (l + 1) as u32);
    let file = cf.and_then(|c| c.get("url")).and_then(Value::as_str).and_then(file_of_url);
    ProfileFrame { name, file, line }
}

/// The newest `.cpuprofile` file in a folder, or None.
fn newest_profile(dir: &Path) -> Option<std::path::PathBuf> {
    let mut best: Option<(std::time::SystemTime, String, std::path::PathBuf)> = None;
    for e in std::fs::read_dir(dir).ok()?.flatten() {
        let name = e.file_name().to_string_lossy().into_owned();
        if !name.ends_with(".cpuprofile") {
            continue;
        }
        let Ok(meta) = e.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let mtime = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
        let better = match &best {
            None => true,
            Some((m, n, _)) => mtime > *m || (mtime == *m && name > *n),
        };
        if better {
            best = Some((mtime, name, e.path()));
        }
    }
    best.map(|b| b.2)
}

/// Read the newest `.cpuprofile` that `node --cpu-prof` wrote into `dir`.
pub fn read_node_profile(dir: &Path) -> Result<Profile> {
    let file = newest_profile(dir).ok_or_else(|| EngineError::not_found("The program wrote no CPU profile."))?;
    let text = read_capped(&file, "The program wrote no CPU profile.")?;
    let data: Value = serde_json::from_str(&text).map_err(|_| EngineError::invalid("The CPU profile is not valid JSON."))?;
    parse_cpu_profile(&data)
}

/// Make a profile from the JSON of a V8 CPU profile.
pub fn parse_cpu_profile(data: &Value) -> Result<Profile> {
    let nodes_list = data
        .get("nodes")
        .and_then(Value::as_array)
        .ok_or_else(|| EngineError::invalid("The CPU profile has no nodes."))?;
    let mut nodes: HashMap<i64, &Value> = HashMap::new();
    for n in nodes_list {
        if let Some(id) = n.get("id").and_then(Value::as_i64) {
            nodes.insert(id, n);
        }
    }
    let mut parent: HashMap<i64, i64> = HashMap::new();
    for node in nodes.values() {
        let id = node.get("id").and_then(Value::as_i64).unwrap_or(-1);
        if let Some(p) = node.get("parent").and_then(Value::as_i64) {
            parent.insert(id, p);
        }
        if let Some(children) = node.get("children").and_then(Value::as_array) {
            for c in children.iter().filter_map(Value::as_i64) {
                parent.entry(c).or_insert(id);
            }
        }
    }
    let start = data.get("startTime").and_then(Value::as_f64).unwrap_or(0.0);
    let end = data.get("endTime").and_then(Value::as_f64);
    let duration_ms = end.filter(|e| *e >= start).map(|e| (e - start) / 1000.0);
    let is_idle = |id: i64| {
        nodes
            .get(&id)
            .and_then(|n| n.get("callFrame"))
            .and_then(|c| c.get("functionName"))
            .and_then(Value::as_str)
            == Some("(idle)")
    };

    // The time of each node itself, in µs.
    let mut time: HashMap<i64, f64> = HashMap::new();
    let mut samples = 0u64;
    let ids: Vec<&Value> = data.get("samples").and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default();
    let deltas: Vec<&Value> = data.get("timeDeltas").and_then(Value::as_array).map(|a| a.iter().collect()).unwrap_or_default();
    if !ids.is_empty() && deltas.len() >= ids.len() {
        // A sample takes the time since the sample before it. The deltas can be negative when
        // samples come out of order: then sort by time first.
        let mut stamps = Vec::with_capacity(ids.len());
        let mut t = start;
        let mut ordered = true;
        for (i, d) in deltas.iter().take(ids.len()).enumerate() {
            let d = d.as_f64().unwrap_or(0.0);
            if d < 0.0 && i > 0 {
                ordered = false;
            }
            t += d;
            stamps.push(t);
        }
        let mut order: Vec<usize> = (0..ids.len()).collect();
        if !ordered {
            order.sort_by(|a, b| stamps[*a].partial_cmp(&stamps[*b]).unwrap_or(std::cmp::Ordering::Equal));
        }
        let mut before = start;
        for i in order {
            let at = stamps[i];
            let weight = (at - before).max(0.0);
            before = before.max(at);
            let Some(id) = ids[i].as_i64() else { continue };
            if !nodes.contains_key(&id) || is_idle(id) {
                continue;
            }
            samples += 1;
            *time.entry(id).or_insert(0.0) += weight;
        }
    } else {
        // No time deltas: each hit gets an equal part of the run.
        let hits_of = |n: &Value| n.get("hitCount").and_then(Value::as_f64).filter(|h| *h > 0.0);
        let mut hits = 0.0;
        for (id, node) in &nodes {
            if let Some(h) = hits_of(node)
                && !is_idle(*id) {
                    hits += h;
                }
        }
        let each = match (hits > 0.0, duration_ms) {
            (true, Some(d)) => d * 1000.0 / hits,
            _ => 0.0,
        };
        for (id, node) in &nodes {
            let Some(h) = hits_of(node) else { continue };
            if is_idle(*id) {
                continue;
            }
            samples += h as u64;
            time.insert(*id, h * each);
        }
    }

    let mut stacks = Vec::new();
    for (id, us) in &time {
        if *us <= 0.0 {
            continue;
        }
        // The chain of parents, without the root node of V8: the tree has its own root.
        let mut chain: Vec<ProfileFrame> = Vec::new();
        let mut at = *id;
        for _ in 0..=nodes.len() {
            let Some(node) = nodes.get(&at) else { break };
            let Some(up) = parent.get(&at) else { break };
            chain.push(frame_of(node));
            at = *up;
        }
        chain.reverse();
        stacks.push(ProfileStack { frames: chain, weight: us / 1000.0 });
    }
    Ok(from_stacks(&stacks, &StacksMeta { language: "node", unit: "ms", samples: samples as f64, duration_ms }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_a_cpu_profile() {
        let data = json!({
            "nodes": [
                {"id": 1, "callFrame": {"functionName": "(root)", "url": "", "lineNumber": -1}, "children": [2, 4]},
                {"id": 2, "callFrame": {"functionName": "main", "url": "file:///r/a.js", "lineNumber": 0}, "children": [3]},
                {"id": 3, "callFrame": {"functionName": "work", "url": "file:///r/a.js", "lineNumber": 9}},
                {"id": 4, "callFrame": {"functionName": "(idle)", "url": ""}}
            ],
            "startTime": 1000, "endTime": 11000,
            "samples": [3, 3, 2, 4],
            "timeDeltas": [1000, 2000, 1000, 5000]
        });
        let p = parse_cpu_profile(&data).unwrap();
        assert_eq!(p.samples, 3);
        // 1 ms + 2 ms for "work", 1 ms for "main"; the idle sample does not count.
        assert_eq!(p.total, 4.0);
        let main = &p.root.children[0];
        assert_eq!((main.name.as_str(), main.line, main.file.as_deref()), ("main", 1, Some("/r/a.js")));
        assert_eq!(main.self_time, 1.0);
        assert_eq!(main.children[0].name, "work");
        assert_eq!(main.children[0].total, 3.0);
        assert_eq!(p.duration_ms, Some(10.0));
    }

    #[test]
    fn refuses_what_is_not_a_profile() {
        assert_eq!(parse_cpu_profile(&json!({})).unwrap_err().code, "E_INVALID");
    }
}
