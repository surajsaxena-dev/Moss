//! The CPU profile of a Java program, from a Java Flight Recorder file.
//!
//! - The JVM records the file with the settings "profile" (an execution sample about each 10 ms
//!   for each thread that runs Java code) and writes it when it ends, also after SIGTERM.
//! - The `jfr` program of the JDK prints the execution samples. Moss reads its text form: the
//!   JSON form is about 70 times larger. `jfr print` keeps only 5 frames of a stack unless
//!   `--stack-depth` asks for more.
//! - A frame is "SimpleClass.method". `resolve` gives the file of the class. A sample gives the
//!   line that runs, not the first line of the method, so all frames of a method get the
//!   smallest line of that method.
//! - A stack that the JVM cut (deeper than its stack depth) goes under a node "(truncated)",
//!   because its root frames are not known.
//! - The unit is samples.

use super::tree::{ProfileFrame, ProfileStack, StacksMeta, TRUNCATED, from_stacks};
use super::Profile;
use enigma_core::{EngineError, Result};
use std::collections::HashMap;
use std::path::Path;
use std::time::Duration;

const TIME_LIMIT: Duration = Duration::from_secs(60);
const MAX_OUTPUT: usize = 256 * 1024 * 1024;
/// More than the JVM records, so `jfr` never cuts a stack.
const PRINT_DEPTH: u32 = 4096;
/// The stack depth that the JVM records: the depth limit of the flame tree.
const RECORD_DEPTH: u32 = 128;
const DAY_MS: f64 = 24.0 * 60.0 * 60.0 * 1000.0;

/// The arguments for `java` that record a Java Flight Recorder file. The JVM records stacks of up
/// to 128 frames (64 by default), and it does not print its three lines about the start.
pub fn profile_args(jfr_file: &Path) -> Result<Vec<String>> {
    let f = jfr_file.to_string_lossy();
    if f.contains(',') {
        return Err(EngineError::invalid("The path of a recording cannot have a comma."));
    }
    Ok(vec![
        format!("-XX:StartFlightRecording=filename={f},settings=profile,dumponexit=true"),
        format!("-XX:FlightRecorderOptions=stackdepth={RECORD_DEPTH}"),
        "-Xlog:jfr+startup=error".to_owned(),
    ])
}

/// Read the execution samples of a recording with the `jfr` program. `resolve` gets the dotted
/// name of a top-level class ("com.shop.App") and gives its source file, or None.
pub async fn read_java_profile(jfr_file: &Path, jfr_tool: &Path, resolve: impl Fn(&str) -> Option<String>) -> Result<Profile> {
    if !jfr_file.exists() {
        return Err(EngineError::not_found("The program wrote no recording."));
    }
    let mut cmd = tokio::process::Command::new(jfr_tool);
    cmd.args(["print", "--stack-depth", &PRINT_DEPTH.to_string(), "--events", "jdk.ExecutionSample"]).arg(jfr_file);
    cmd.env_clear();
    cmd.env("PATH", std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()));
    cmd.env("HOME", std::env::var("HOME").unwrap_or_else(|_| "/".into()));
    cmd.env("LANG", std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".into()));
    cmd.stdin(std::process::Stdio::null()).kill_on_drop(true);
    let output = match tokio::time::timeout(TIME_LIMIT, cmd.output()).await {
        Err(_) => return Err(EngineError::timeout("The jfr program did not end in time.")),
        Ok(Err(_)) => return Err(EngineError::unavailable("Moss cannot run the jfr program of the JDK.")),
        Ok(Ok(o)) => o,
    };
    if !output.status.success() {
        let err = String::from_utf8_lossy(&output.stderr);
        let lines: Vec<&str> = err.trim().lines().collect();
        let tail: String = lines[lines.len().saturating_sub(2)..].join(" ").chars().take(300).collect();
        return Err(EngineError::unavailable(format!("The jfr program could not read the recording. {tail}")));
    }
    if output.stdout.len() > MAX_OUTPUT {
        return Err(EngineError::limit("The recording is too large to read."));
    }
    Ok(parse_jfr_samples(&String::from_utf8_lossy(&output.stdout), &resolve))
}

struct JavaFrame {
    name: String,
    file: Option<String>,
    line: u32,
}

/// "com.shop.App$Inner.work(int, String[]) line: 19": the class, the method and the line.
fn split_frame(text: &str) -> Option<(&str, &str, u32)> {
    let (body, line) = match text.rfind(" line: ") {
        Some(i) => {
            let n = &text[i + 7..];
            let digits = n.strip_prefix('-').unwrap_or(n);
            if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            (&text[..i], n.parse::<i64>().ok()?.max(0) as u32)
        }
        None => (text, 0),
    };
    let body = body.strip_suffix(')')?;
    let open = body.rfind('(')?;
    if body[open + 1..].contains(')') {
        return None;
    }
    let head = &body[..open];
    let dot = head.rfind('.')?;
    let (class, method) = (&head[..dot], &head[dot + 1..]);
    if class.is_empty() || method.is_empty() {
        return None;
    }
    Some((class, method, line))
}

/// A hidden class (a lambda) ends with its address, and its number changes from run to run.
fn clean_class(class: &str) -> String {
    let mut c = class.to_owned();
    if let Some(i) = c.rfind("0x") {
        let (before, hex) = c.split_at(i);
        if i > 0 && matches!(before.as_bytes()[i - 1], b'.' | b'/' | b'+') && hex[2..].bytes().all(|b| b.is_ascii_hexdigit()) && hex.len() > 2 {
            c.truncate(i - 1);
        }
    }
    if let Some(i) = c.rfind("$$Lambda$")
        && c[i + 9..].bytes().all(|b| b.is_ascii_digit()) && c.len() > i + 9 {
            c.truncate(i);
            c.push_str("$$Lambda");
        }
    c
}

/// "HH:MM:SS(.fff)" after "startTime = ": the time of day in ms.
fn start_ms(line: &str) -> Option<f64> {
    let rest = line.trim_start().strip_prefix("startTime = ")?;
    let mut parts = rest.split(|c: char| !(c.is_ascii_digit() || c == ':' || c == '.'));
    let t = parts.next()?;
    let mut it = t.split(':');
    let h: f64 = it.next()?.parse().ok()?;
    let m: f64 = it.next()?.parse().ok()?;
    let sec = it.next()?;
    let (s, frac) = match sec.split_once('.') {
        Some((s, f)) => (s, f),
        None => (sec, "0"),
    };
    if it.next().is_some() {
        return None;
    }
    let s: f64 = s.parse().ok()?;
    let f: f64 = format!("0.{frac}").parse().ok()?;
    Some(((h * 60.0 + m) * 60.0 + s) * 1000.0 + f * 1000.0)
}

/// Make a profile from the text of `jfr print --events jdk.ExecutionSample`. The frames of a
/// stack come the top first.
pub fn parse_jfr_samples(text: &str, resolve: &dyn Fn(&str) -> Option<String>) -> Profile {
    let mut files: HashMap<String, Option<String>> = HashMap::new();
    let mut file_of = |class: &str| -> Option<String> {
        files.entry(class.to_owned()).or_insert_with(|| resolve(class).filter(|r| !r.is_empty())).clone()
    };
    struct Event {
        frames: Vec<JavaFrame>,
        truncated: bool,
    }
    let mut events: Vec<Event> = Vec::new();
    let mut event: Option<Event> = None;
    let mut in_stack = false;
    let mut first = f64::INFINITY;
    let mut last = f64::NEG_INFINITY;
    for raw in text.split('\n') {
        let line = raw.trim_end();
        let Some(ev) = event.as_mut() else {
            if line.starts_with("jdk.ExecutionSample") && line.trim_end().ends_with('{') && line.trim_end_matches(['{', ' ']) == "jdk.ExecutionSample" {
                event = Some(Event { frames: Vec::new(), truncated: false });
                in_stack = false;
            }
            continue;
        };
        if in_stack {
            let t = line.trim();
            if t == "]" {
                in_stack = false;
            } else if t == "..." {
                ev.truncated = true;
            } else if !t.is_empty()
                && let Some((class, method, line_no)) = split_frame(t) {
                    let class = clean_class(class);
                    let dot = class.rfind('.');
                    let pkg = dot.map_or("", |d| &class[..=d]);
                    let simple = dot.map_or(class.as_str(), |d| &class[d + 1..]);
                    // Nested classes live in the file of their top-level class.
                    let top = simple.split('$').next().filter(|t| !t.is_empty()).unwrap_or(simple);
                    ev.frames.push(JavaFrame {
                        name: format!("{simple}.{method}"),
                        file: file_of(&format!("{pkg}{top}")),
                        line: line_no,
                    });
                }
            continue;
        }
        if line == "}" {
            if let Some(e) = event.take()
                && !e.frames.is_empty() {
                    events.push(e);
                }
            continue;
        }
        if line.trim() == "stackTrace = [" {
            in_stack = true;
            continue;
        }
        if let Some(ms) = start_ms(line) {
            first = first.min(ms);
            last = last.max(ms);
        }
    }

    // All frames of a method get the smallest line of that method.
    let mut lines: HashMap<String, u32> = HashMap::new();
    for e in &events {
        for f in &e.frames {
            if f.line == 0 {
                continue;
            }
            let key = format!("{}\u{0}{}", f.name, f.file.as_deref().unwrap_or(""));
            lines.entry(key).and_modify(|l| *l = (*l).min(f.line)).or_insert(f.line);
        }
    }
    let stacks: Vec<ProfileStack> = events
        .iter()
        .map(|e| {
            let mut frames: Vec<ProfileFrame> = Vec::new();
            if e.truncated {
                frames.push(ProfileFrame { name: TRUNCATED.to_owned(), file: None, line: 0 });
            }
            for f in e.frames.iter().rev() {
                frames.push(ProfileFrame {
                    name: f.name.clone(),
                    file: f.file.clone(),
                    line: lines.get(&format!("{}\u{0}{}", f.name, f.file.as_deref().unwrap_or(""))).copied().unwrap_or(0),
                });
            }
            ProfileStack { frames, weight: 1.0 }
        })
        .collect();
    // The time of day of the first and the last sample. A span over midnight gives no duration.
    let span = last - first;
    let duration_ms = (events.len() > 1 && (0.0..DAY_MS / 2.0).contains(&span)).then_some(span);
    from_stacks(&stacks, &StacksMeta { language: "java", unit: "samples", samples: events.len() as f64, duration_ms })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = "jdk.ExecutionSample {\n  startTime = 10:00:00.100 (2026-01-01)\n  sampledThread = \"main\" (javaThreadId = 1)\n  stackTrace = [\n    com.shop.Cart.total(int) line: 30\n    com.shop.App.main(String[]) line: 12\n  ]\n  state = \"STATE_RUNNABLE\"\n}\n\njdk.ExecutionSample {\n  startTime = 10:00:00.120 (2026-01-01)\n  stackTrace = [\n    com.shop.Cart$Item.price() line: 8\n    com.shop.Cart.total(int) line: 28\n    com.shop.App.main(String[]) line: 12\n    ...\n  ]\n}\n";

    #[test]
    fn reads_the_samples() {
        let p = parse_jfr_samples(SAMPLE, &|c| Some(format!("/r/src/{}.java", c.replace('.', "/"))));
        assert_eq!((p.unit, p.total, p.samples), ("samples", 2.0, 2));
        assert_eq!(p.duration_ms.map(|d| d.round()), Some(20.0));
        // The cut stack goes under "(truncated)".
        assert!(p.root.children.iter().any(|c| c.name == TRUNCATED));
        let main = p.root.children.iter().find(|c| c.name == "App.main").unwrap();
        assert_eq!(main.file.as_deref(), Some("/r/src/com/shop/App.java"));
        let total = &main.children[0];
        assert_eq!((total.name.as_str(), total.line), ("Cart.total", 28));
    }

    #[test]
    fn frames() {
        assert_eq!(split_frame("com.shop.App$Inner.work(int, String[]) line: 19"), Some(("com.shop.App$Inner", "work", 19)));
        assert_eq!(split_frame("a.B.c()"), Some(("a.B", "c", 0)));
        assert_eq!(split_frame("nonsense"), None);
        assert_eq!(clean_class("a.B$$Lambda$14"), "a.B$$Lambda");
        assert_eq!(clean_class("a.B$$Lambda.0x0000012345"), "a.B$$Lambda");
    }

    #[test]
    fn the_args_refuse_a_comma() {
        assert!(profile_args(Path::new("/a,b/x.jfr")).is_err());
        assert!(profile_args(Path::new("/a/x.jfr")).unwrap()[0].contains("dumponexit=true"));
    }
}
