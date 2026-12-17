//! The progress of a clone. With "--progress", git writes its progress to the
//! error output: an update of a line ends with "\r", and a finished line ends
//! with "\n". Enigma reads the phase and the percent of each line and sends
//! them on the bus (`clone.progress`), at most 5 times in each second, and at
//! once for a new phase. The text of git can hold a password of an address:
//! it is masked before it leaves.

use crate::runner::mask;
use regex::Regex;
use serde::Serialize;
use std::sync::{LazyLock, Mutex};
use std::time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Phase {
    Start,
    Enumerating,
    Counting,
    Compressing,
    Receiving,
    Resolving,
    Checkout,
    Filtering,
    Message,
    Done,
    Failed,
    Stopped,
}

#[derive(Debug, Clone, Serialize)]
pub struct Step {
    pub phase: Phase,
    /// 0 to 100, or null when the line has no percent.
    pub percent: Option<u32>,
    /// The line of git, masked, at most 300 characters.
    pub line: String,
}

static PHASES: LazyLock<Vec<(Regex, Phase)>> = LazyLock::new(|| {
    [
        (r"(?i)^Cloning into", Phase::Start),
        (r"(?i)^Enumerating objects", Phase::Enumerating),
        (r"(?i)^Counting objects", Phase::Counting),
        (r"(?i)^Compressing objects", Phase::Compressing),
        (r"(?i)^Receiving objects", Phase::Receiving),
        (r"(?i)^Resolving deltas", Phase::Resolving),
        (r"(?i)^Updating files", Phase::Checkout),
        (r"(?i)^Filtering content", Phase::Filtering),
    ]
    .into_iter()
    .map(|(p, ph)| (Regex::new(p).expect("a fixed pattern"), ph))
    .collect()
});

static PERCENT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d{1,3})%").expect("a fixed pattern"));
static REMOTE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^remote:\s*").expect("a fixed pattern"));
static DONE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)\bdone\.?$").expect("a fixed pattern"));

/// The phase and the percent of one line of git.
pub fn parse_progress(line: &str) -> (Phase, Option<u32>) {
    let text = REMOTE.replace(line, "");
    let text = text.trim();
    for (re, phase) in PHASES.iter() {
        if re.is_match(text) {
            let percent = PERCENT.captures(text).and_then(|c| c[1].parse::<u32>().ok()).map(|p| p.min(100));
            return (*phase, percent);
        }
    }
    (Phase::Message, None)
}

/// The lines of a stream of text, at "\r" and "\n". A part with no break waits for more text.
#[derive(Default)]
pub struct LineSplitter {
    rest: String,
}

impl LineSplitter {
    pub fn push(&mut self, text: &str) -> Vec<String> {
        let all = format!("{}{text}", self.rest);
        let mut parts: Vec<String> = Vec::new();
        let mut cur = String::new();
        let mut chars = all.chars().peekable();
        while let Some(c) = chars.next() {
            match c {
                '\r' => {
                    if chars.peek() == Some(&'\n') {
                        chars.next();
                    }
                    parts.push(std::mem::take(&mut cur));
                }
                '\n' => parts.push(std::mem::take(&mut cur)),
                _ => cur.push(c),
            }
        }
        self.rest = cur;
        // A very long line with no break goes out in parts.
        if self.rest.chars().count() > 4096 {
            parts.push(std::mem::take(&mut self.rest));
        }
        parts.retain(|p| !p.trim().is_empty());
        parts
    }

    pub fn end(&mut self) -> Vec<String> {
        let last = std::mem::take(&mut self.rest);
        if last.trim().is_empty() { Vec::new() } else { vec![last.trim().to_owned()] }
    }
}

/// The output of git with no progress updates: only the last state of each line.
pub fn final_lines(text: &str) -> String {
    text.split('\n')
        .map(|line| line.split('\r').rfind(|p| !p.trim().is_empty()).unwrap_or(""))
        .filter(|l| !l.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

struct State {
    lines: LineSplitter,
    phase: Option<Phase>,
    at: Option<Instant>,
    last: String,
}

/// Read the progress of git, and send masked steps with a limit in time.
pub struct CloneProgress {
    state: Mutex<State>,
    send: Box<dyn Fn(Step) + Send + Sync>,
}

impl CloneProgress {
    pub fn new(send: impl Fn(Step) + Send + Sync + 'static) -> Self {
        Self { state: Mutex::new(State { lines: LineSplitter::default(), phase: None, at: None, last: String::new() }), send: Box::new(send) }
    }

    /// The start, before git writes anything.
    pub fn start(&self) {
        self.emit(Step { phase: Phase::Start, percent: Some(0), line: String::new() });
    }

    pub fn write(&self, text: &str) {
        let lines = self.state.lock().unwrap_or_else(|e| e.into_inner()).lines.push(text);
        for l in lines {
            self.line(&l);
        }
    }

    /// The end: "done", "stopped" (clone.stop), or "failed" with the last line of git.
    pub fn finish(&self, end: Phase) {
        let rest = self.state.lock().unwrap_or_else(|e| e.into_inner()).lines.end();
        for l in rest {
            self.line(&l);
        }
        let last = self.state.lock().unwrap_or_else(|e| e.into_inner()).last.clone();
        self.emit(match end {
            Phase::Done => Step { phase: Phase::Done, percent: Some(100), line: String::new() },
            other => Step { phase: other, percent: None, line: if other == Phase::Failed { last } else { String::new() } },
        });
    }

    fn line(&self, raw: &str) {
        let line: String = mask(raw.trim()).chars().take(300).collect();
        let (phase, percent) = parse_progress(raw);
        let final_line = DONE.is_match(raw.trim());
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.last = line.clone();
            // Updates of the percent of one phase: at most 5 in each second. A new phase, its
            // end and a line with no percent (a message) go at once.
            if st.phase == Some(phase) && percent.is_some() && !final_line && st.at.is_some_and(|t| t.elapsed().as_millis() < 200) {
                return;
            }
        }
        self.emit(Step { phase, percent, line });
    }

    fn emit(&self, step: Step) {
        {
            let mut st = self.state.lock().unwrap_or_else(|e| e.into_inner());
            st.phase = Some(step.phase);
            st.at = Some(Instant::now());
        }
        (self.send)(step);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Arc;

    #[test]
    fn reads_phase_and_percent() {
        assert_eq!(parse_progress("Receiving objects:  42% (21/50)"), (Phase::Receiving, Some(42)));
        assert_eq!(parse_progress("remote: Counting objects: 100% (5/5), done."), (Phase::Counting, Some(100)));
        assert_eq!(parse_progress("Cloning into 'x'..."), (Phase::Start, None));
        assert_eq!(parse_progress("warning: something"), (Phase::Message, None));
    }

    #[test]
    fn lines_break_at_cr_and_lf() {
        let mut s = LineSplitter::default();
        assert_eq!(s.push("a\rb\r\nc"), vec!["a", "b"]);
        assert_eq!(s.push("d\n"), vec!["cd"]);
        assert_eq!(s.end(), Vec::<String>::new());
        assert_eq!(final_lines("Receiving 1%\rReceiving 50%\rReceiving 100%, done.\nnext"), "Receiving 100%, done.\nnext");
    }

    #[test]
    fn sends_masked_steps_and_throttles() {
        let got = Arc::new(Mutex::new(Vec::<Step>::new()));
        let sink = got.clone();
        let p = CloneProgress::new(move |s| sink.lock().unwrap().push(s));
        p.start();
        p.write("Cloning into 'x'...\n");
        for i in 0..50 {
            p.write(&format!("Receiving objects: {i}% ({i}/100)\r"));
        }
        p.write("fatal: https://me:secret@host/a.git not found\n");
        p.finish(Phase::Failed);
        let steps = got.lock().unwrap();
        assert_eq!(steps[0].phase, Phase::Start);
        // The 50 fast updates of one phase gave far fewer steps.
        assert!(steps.iter().filter(|s| s.phase == Phase::Receiving).count() < 10);
        let last = steps.last().unwrap();
        assert_eq!(last.phase, Phase::Failed);
        assert_eq!(last.line, "fatal: https://…@host/a.git not found");
        assert!(steps.iter().all(|s| !s.line.contains("secret")));
    }
}
