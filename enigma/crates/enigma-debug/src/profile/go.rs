//! The CPU profile of the tests of a Go package.
//!
//! - `go test -cpuprofile <out>` writes a pprof CPU profile of the tests. Go can profile only
//!   one package at a time.
//! - `go tool pprof -traces -lines <out>` prints each stack of the profile as a block of text:
//!   the value and the leaf frame first, then its callers. With "-lines" a frame also has its
//!   file and line.
//! - A sample gives the line that runs, not the first line of the function, so all frames of a
//!   function get the smallest line of that function.
//! - The unit is ms (a value with a time unit) or samples (a value with no unit). Go samples at
//!   100 Hz, so one sample is 10 ms.

use super::tree::{ProfileFrame, ProfileStack, StacksMeta, from_stacks};
use super::Profile;
use enigma_core::{EngineError, Result};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

const TIME_LIMIT: Duration = Duration::from_secs(60);
const MAX_OUTPUT: usize = 256 * 1024 * 1024;
/// The time of one sample of a Go CPU profile (100 Hz).
const SAMPLE_MS: f64 = 10.0;

fn time_unit(u: &str) -> Option<f64> {
    Some(match u {
        "ns" => 1e-6,
        "us" | "µs" | "μs" => 1e-3,
        "ms" => 1.0,
        "s" | "sec" => 1000.0,
        "min" | "mins" => 60_000.0,
        "h" | "hr" | "hrs" => 3_600_000.0,
        _ => return None,
    })
}

/// The arguments for `go` that run the tests of one package with a CPU profile. The test binary
/// goes next to the profile (`<out>.test`), not into the folder of the repo.
pub fn test_profile_args(out: &Path, pkgs: &[String]) -> Result<Vec<String>> {
    if pkgs.len() > 1 {
        return Err(EngineError::invalid("Go writes a CPU profile for one package at a time."));
    }
    let out = out.to_string_lossy();
    let mut args = vec![
        "test".to_owned(),
        "-run".to_owned(),
        ".".to_owned(),
        "-o".to_owned(),
        format!("{out}.test"),
        "-cpuprofile".to_owned(),
        out.into_owned(),
    ];
    args.extend(pkgs.iter().cloned());
    Ok(args)
}

/// Read a CPU profile with `go tool pprof`.
pub async fn read_go_profile(out: &Path, go: &Path) -> Result<Profile> {
    if !out.exists() {
        return Err(EngineError::not_found("The tests wrote no CPU profile."));
    }
    let mut cmd = tokio::process::Command::new(go);
    cmd.args(["tool", "pprof", "-traces", "-lines"]).arg(out);
    cmd.current_dir(out.parent().unwrap_or_else(|| Path::new("/"))).env_clear();
    cmd.env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()));
    cmd.env("HOME", std::env::var("HOME").unwrap_or_else(|_| "/".into()));
    cmd.env("GOTOOLCHAIN", "local").env("GOPROXY", "off");
    for name in ["GOROOT", "GOPATH", "GOCACHE", "GOENV", "TMPDIR", "LANG"] {
        if let Ok(v) = std::env::var(name) {
            cmd.env(name, v);
        }
    }
    cmd.stdin(std::process::Stdio::null()).kill_on_drop(true);
    let output = match tokio::time::timeout(TIME_LIMIT, cmd.output()).await {
        Err(_) => return Err(EngineError::timeout("go tool pprof did not end in time.")),
        Ok(Err(_)) => return Err(EngineError::unavailable("Moss cannot run the go program.")),
        Ok(Ok(o)) => o,
    };
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<&str> = err.trim().lines().collect();
        let tail: String = lines[lines.len().saturating_sub(2)..].join(" ").chars().take(300).collect();
        return Err(EngineError::unavailable(format!("go tool pprof could not read the profile. {tail}")));
    }
    if output.stdout.len() > MAX_OUTPUT {
        return Err(EngineError::limit("The CPU profile is too large to read."));
    }
    Ok(parse_pprof_traces(&String::from_utf8_lossy(&output.stdout)))
}

/// "10ms", "1.20s" or "30": a value in ms (a time) or a count (no unit).
fn parse_value(token: &str) -> Option<(f64, bool)> {
    let split = token.find(|c: char| !(c.is_ascii_digit() || c == '.')).unwrap_or(token.len());
    let (num, unit) = token.split_at(split);
    if num.is_empty() || num.starts_with('.') || num.ends_with('.') || num.matches('.').count() > 1 {
        return None;
    }
    if !unit.chars().all(|c| c.is_alphabetic()) {
        return None;
    }
    let n: f64 = num.parse().ok()?;
    if unit.is_empty() {
        return Some((n, false));
    }
    time_unit(unit).map(|scale| (n * scale, true))
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

/// "path:line" or "path:line:column": the path and the line.
fn split_location(rest: &str) -> Option<(&str, u32)> {
    let (head, last) = rest.rsplit_once(':')?;
    if !digits(last) {
        return None;
    }
    if let Some((path, mid)) = head.rsplit_once(':')
        && digits(mid) && !path.is_empty() {
            return Some((path, mid.parse().ok()?));
        }
    if head.is_empty() {
        return None;
    }
    Some((head, last.parse().ok()?))
}

fn is_abs_start(s: &str) -> bool {
    let b = s.as_bytes();
    s.starts_with('/') || (b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/'))
}

/// A frame: "name", or with "-lines" "name /abs/file.go:12" (a column can follow). A name can
/// have spaces (a generic type), and so can a path.
fn parse_frame(text: &str) -> ProfileFrame {
    let s = text.strip_suffix(" (inline)").unwrap_or(text);
    for (i, _) in s.match_indices(' ') {
        let rest = &s[i + 1..];
        if is_abs_start(rest)
            && let Some((path, line)) = split_location(rest) {
                return ProfileFrame { name: s[..i].to_owned(), file: Some(path.to_owned()), line };
            }
    }
    // A build with -trimpath gives paths that are not absolute: they cannot open a file.
    if let Some(i) = s.rfind(' ') {
        let (name, rest) = (&s[..i], &s[i + 1..]);
        if !name.trim().is_empty() && !rest.contains(' ') && split_location(rest).is_some() {
            return ProfileFrame { name: name.to_owned(), file: None, line: 0 };
        }
    }
    ProfileFrame { name: s.to_owned(), file: None, line: 0 }
}

fn is_separator(line: &str) -> bool {
    match line.split_once('+') {
        Some((a, b)) => !a.is_empty() && !b.is_empty() && a.bytes().all(|c| c == b'-') && b.bytes().all(|c| c == b'-'),
        None => false,
    }
}

/// Make a profile from the text of `go tool pprof -traces`. A block starts after a line of
/// dashes. Its first line has the value and the leaf frame, the next lines have the callers (the
/// frames come the top first). Labels of a sample come before the value line.
pub fn parse_pprof_traces(text: &str) -> Profile {
    struct Block {
        value: f64,
        frames: Vec<ProfileFrame>,
    }
    let mut blocks: Vec<Block> = Vec::new();
    let mut duration_ms: Option<f64> = None;
    let mut unit: Option<&'static str> = None;
    let mut block: Option<Block> = None;
    let mut header = true;
    for raw in text.split('\n') {
        let line = raw.trim_end();
        if is_separator(line) {
            header = false;
            if let Some(b) = block.take() {
                blocks.push(b);
            }
            continue;
        }
        if header {
            if let Some(rest) = line.strip_prefix("Duration:") {
                let token = rest.trim_start().split([',', ' ', '\t']).next().unwrap_or("");
                if let Some((v, true)) = parse_value(token) {
                    duration_ms = Some(v);
                }
            }
            continue;
        }
        if line.trim().is_empty() {
            continue;
        }
        if let Some(b) = block.as_mut() {
            b.frames.push(parse_frame(line.trim()));
            continue;
        }
        // The value line. A label line ("key:  value") does not start with a value.
        let t = line.trim_start();
        let Some((first, rest)) = t.split_once(char::is_whitespace) else { continue };
        let rest = rest.trim_start();
        let Some((v, time)) = parse_value(first) else { continue };
        if rest.is_empty() {
            continue;
        }
        unit.get_or_insert(if time { "ms" } else { "samples" });
        block = Some(Block { value: v, frames: vec![parse_frame(rest)] });
    }
    if let Some(b) = block {
        blocks.push(b);
    }

    // All frames of a function get the smallest line of that function.
    let mut lines: HashMap<String, u32> = HashMap::new();
    for b in &blocks {
        for f in &b.frames {
            if f.line == 0 {
                continue;
            }
            let key = format!("{}\u{0}{}", f.name, f.file.as_deref().unwrap_or(""));
            lines.entry(key).and_modify(|l| *l = (*l).min(f.line)).or_insert(f.line);
        }
    }
    let mut stacks = Vec::new();
    let mut total = 0.0;
    for b in &blocks {
        if b.value <= 0.0 {
            continue;
        }
        total += b.value;
        let mut frames: Vec<ProfileFrame> = b
            .frames
            .iter()
            .map(|f| ProfileFrame {
                name: f.name.clone(),
                file: f.file.clone().filter(|p| is_abs_start(p)),
                line: lines.get(&format!("{}\u{0}{}", f.name, f.file.as_deref().unwrap_or(""))).copied().unwrap_or(0),
            })
            .collect();
        frames.reverse();
        stacks.push(ProfileStack { frames, weight: b.value });
    }
    let kind = unit.unwrap_or("ms");
    let samples = if kind == "ms" { (total / SAMPLE_MS).round() } else { total };
    from_stacks(&stacks, &StacksMeta { language: "go", unit: kind, samples, duration_ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    const TRACES: &str = "File: x.test\nType: cpu\nDuration: 1.01s, Total samples = 60ms ( 5.94%)\n-----------+-------------------------------------------------------\n      40ms   example.com/shop.(*Cart).Total /r/shop/cart.go:30\n             example.com/shop.TestCart /r/shop/cart_test.go:12\n             testing.tRunner /usr/local/go/src/testing/testing.go:1690\n-----------+-------------------------------------------------------\n      20ms   example.com/shop.(*Cart).Total /r/shop/cart.go:28 (inline)\n             example.com/shop.TestCart /r/shop/cart_test.go:12\n-----------+-------------------------------------------------------\n";

    #[test]
    fn reads_the_traces() {
        let p = parse_pprof_traces(TRACES);
        assert_eq!((p.unit, p.total), ("ms", 60.0));
        assert_eq!(p.duration_ms, Some(1010.0));
        assert_eq!(p.samples, 6);
        // The two stacks share the frames below `Total`: testing.tRunner is only in one.
        let test = p.root.children.iter().find(|c| c.name.contains("TestCart") || c.name.contains("tRunner")).unwrap();
        assert!(test.total >= 20.0);
        let mut n = &p.root;
        while let Some(c) = n.children.first() {
            n = c;
        }
        // The smallest line of `Total` (28) goes to all its frames.
        assert_eq!(n.name, "example.com/shop.(*Cart).Total");
        assert_eq!(n.line, 28);
        assert_eq!(n.file.as_deref(), Some("/r/shop/cart.go"));
    }

    #[test]
    fn frames_with_spaces_and_columns() {
        let f = parse_frame("pkg.Do[go.shape.struct { X int }] /my dir/a.go:7:3 (inline)");
        assert_eq!((f.name.as_str(), f.file.as_deref(), f.line), ("pkg.Do[go.shape.struct { X int }]", Some("/my dir/a.go"), 7));
        let g = parse_frame("runtime.main");
        assert_eq!((g.name.as_str(), g.file, g.line), ("runtime.main", None, 0));
        let t = parse_frame("pkg.F pkg/f.go:9");
        assert_eq!((t.name.as_str(), t.file, t.line), ("pkg.F", None, 0));
    }

    #[test]
    fn values_have_units() {
        assert_eq!(parse_value("10ms"), Some((10.0, true)));
        assert_eq!(parse_value("1.5s"), Some((1500.0, true)));
        assert_eq!(parse_value("30"), Some((30.0, false)));
        assert_eq!(parse_value("key:"), None);
        assert_eq!(parse_value("12parsecs"), None);
    }

    #[test]
    fn one_package_only() {
        let a = test_profile_args(Path::new("/h/cpu.prof"), &["./x".to_owned()]).unwrap();
        assert_eq!(a[a.len() - 1], "./x");
        assert!(test_profile_args(Path::new("/h/cpu.prof"), &["a".into(), "b".into()]).is_err());
    }
}
