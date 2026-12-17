//! Shell marks in the output of a terminal.
//!
//! The shell integration (`shell/`) makes zsh and bash write invisible marks:
//! OSC 133 for the prompt and for each command, OSC 633 E for the command
//! line, and OSC 7 for the folder. Enigma reads them to show long commands as
//! tasks and to know the folder of each terminal. The marks stay in the
//! stream; the terminal on the screen does not show them.

use std::borrow::Cow;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Mark {
    /// A prompt starts (OSC 133 A).
    Prompt,
    /// The prompt ends and you type (OSC 133 B).
    Input,
    /// A command starts to run (OSC 133 C).
    Run,
    /// The command stopped, with its exit code when the shell told it (OSC 133 D).
    Done(Option<i32>),
    /// The command line, before it runs (OSC 633 E).
    Command(String),
    /// The folder of the shell, as an absolute path (OSC 7, OSC 633 P, OSC 1337).
    Cwd(String),
}

const MAX_SEQUENCE: usize = 8192;

/// Decode the escapes of an OSC 633 value: `\\` and `\xHH`.
pub fn unescape_value(text: &str) -> String {
    let chars: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < chars.len() {
        if chars[i] == '\\' {
            match chars.get(i + 1) {
                Some('\\') => {
                    out.push('\\');
                    i += 2;
                    continue;
                }
                Some('x') => {
                    let hex = |c: Option<&char>| c.and_then(|c| c.to_digit(16));
                    if let (Some(hi), Some(lo)) = (hex(chars.get(i + 2)), hex(chars.get(i + 3))) {
                        // A byte value 0..=255 is the character with that code, as in the shell scripts.
                        out.push(char::from((hi * 16 + lo) as u8));
                        i += 4;
                        continue;
                    }
                }
                _ => {}
            }
        }
        out.push(chars[i]);
        i += 1;
    }
    out
}

/// The path of a `file://host/path` URL, or None.
pub fn path_of_file_url(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let slash = rest.find('/')?;
    let path = &rest[slash..];
    Some(percent_decode(path).unwrap_or_else(|| path.to_owned()))
}

/// Decode `%XX` escapes. None when the result is not UTF-8 or an escape is wrong.
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = char::from(*bytes.get(i + 1)?).to_digit(16)?;
            let lo = char::from(*bytes.get(i + 2)?).to_digit(16)?;
            out.push((hi * 16 + lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The mark of one OSC payload (the text between `ESC ]` and the end), or None.
pub fn parse_mark(payload: &str) -> Option<Mark> {
    if let Some(rest) = payload.strip_prefix("133;") {
        return parse_133(rest);
    }
    if let Some(rest) = payload.strip_prefix("633;") {
        if let Some(value) = rest.strip_prefix("E;") {
            // The line can have its own ";" as "\x3b". A last field after ";" is a nonce.
            let value = value.split(';').next().unwrap_or("");
            return Some(Mark::Command(unescape_value(value)));
        }
        if let Some(path) = rest.strip_prefix("P;Cwd=") {
            return Some(Mark::Cwd(unescape_value(path)));
        }
        return match rest {
            "A" => Some(Mark::Prompt),
            "B" => Some(Mark::Input),
            "C" => Some(Mark::Run),
            _ if rest.starts_with('D') => parse_133(rest),
            _ => None,
        };
    }
    if let Some(url) = payload.strip_prefix("7;") {
        return path_of_file_url(url).map(Mark::Cwd);
    }
    payload.strip_prefix("1337;CurrentDir=").map(|p| Mark::Cwd(p.to_owned()))
}

fn parse_133(rest: &str) -> Option<Mark> {
    let mut parts = rest.split(';');
    match parts.next()? {
        "A" => Some(Mark::Prompt),
        "B" => Some(Mark::Input),
        "C" => Some(Mark::Run),
        "D" => {
            let code = parts.next().filter(|a| {
                let digits = a.strip_prefix('-').unwrap_or(a);
                (1..=4).contains(&digits.len()) && digits.bytes().all(|b| b.is_ascii_digit())
            });
            Some(Mark::Done(code.and_then(|a| a.parse().ok())))
        }
        _ => None,
    }
}

/// Finds the shell marks in a stream of output. A mark can come in two chunks.
#[derive(Default)]
pub struct MarkScanner {
    carry: String,
}

impl MarkScanner {
    pub fn feed(&mut self, chunk: &str) -> Vec<Mark> {
        let text: Cow<str> = if self.carry.is_empty() {
            Cow::Borrowed(chunk)
        } else {
            Cow::Owned(format!("{}{}", std::mem::take(&mut self.carry), chunk))
        };
        let mut marks = Vec::new();
        let mut at = 0;
        while at < text.len() {
            let Some(found) = text[at..].find("\x1b]") else {
                // A lone ESC at the end can be the start of a sequence in the next chunk.
                if text.ends_with('\x1b') {
                    self.carry.push('\x1b');
                }
                break;
            };
            let start = at + found;
            let body = start + 2;
            let bel = text[body..].find('\x07').map(|i| body + i);
            let st = text[body..].find("\x1b\\").map(|i| body + i);
            let (end, width) = match (bel, st) {
                (Some(b), Some(s)) if s < b => (s, 2),
                (Some(b), _) => (b, 1),
                (None, Some(s)) => (s, 2),
                (None, None) => {
                    // The end of the sequence is in the next chunk.
                    let rest = &text[start..];
                    if rest.len() <= MAX_SEQUENCE {
                        self.carry = rest.to_owned();
                    }
                    break;
                }
            };
            if let Some(mark) = parse_mark(&text[body..end]) {
                marks.push(mark);
            }
            at = end + width;
        }
        marks
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_marks() {
        assert_eq!(parse_mark("133;A"), Some(Mark::Prompt));
        assert_eq!(parse_mark("133;B"), Some(Mark::Input));
        assert_eq!(parse_mark("133;C"), Some(Mark::Run));
        assert_eq!(parse_mark("133;D;0"), Some(Mark::Done(Some(0))));
        assert_eq!(parse_mark("133;D;130"), Some(Mark::Done(Some(130))));
        assert_eq!(parse_mark("133;D;-1"), Some(Mark::Done(Some(-1))));
        assert_eq!(parse_mark("133;D"), Some(Mark::Done(None)));
        assert_eq!(parse_mark("133;D;abc"), Some(Mark::Done(None)));
        assert_eq!(parse_mark("133;D;12345"), Some(Mark::Done(None)));
        assert_eq!(parse_mark("133;Z"), None);
        assert_eq!(parse_mark("633;A"), Some(Mark::Prompt));
        assert_eq!(parse_mark("633;D;2"), Some(Mark::Done(Some(2))));
        assert_eq!(parse_mark("633;Dx"), None);
        assert_eq!(parse_mark("0;a title"), None);
    }

    #[test]
    fn command_line_escapes() {
        assert_eq!(parse_mark("633;E;echo a\\x3b echo b"), Some(Mark::Command("echo a; echo b".into())));
        assert_eq!(parse_mark("633;E;a\\\\b;nonce"), Some(Mark::Command("a\\b".into())));
        assert_eq!(parse_mark("633;E;one\\x0atwo"), Some(Mark::Command("one\ntwo".into())));
        // A wrong escape stays as it is.
        assert_eq!(unescape_value("a\\xZZb\\"), "a\\xZZb\\");
    }

    #[test]
    fn folders() {
        assert_eq!(parse_mark("7;file://host/Users/me/my%20dir"), Some(Mark::Cwd("/Users/me/my dir".into())));
        assert_eq!(parse_mark("7;file:///tmp/x"), Some(Mark::Cwd("/tmp/x".into())));
        assert_eq!(parse_mark("7;file://host"), None);
        assert_eq!(parse_mark("7;http://x/y"), None);
        // A broken escape keeps the raw path.
        assert_eq!(parse_mark("7;file://h/a%zz"), Some(Mark::Cwd("/a%zz".into())));
        assert_eq!(parse_mark("633;P;Cwd=/tmp/a\\x3bb"), Some(Mark::Cwd("/tmp/a;b".into())));
        assert_eq!(parse_mark("1337;CurrentDir=/var/x"), Some(Mark::Cwd("/var/x".into())));
    }

    #[test]
    fn scanner_finds_marks_in_text() {
        let mut s = MarkScanner::default();
        let marks = s.feed("hi\x1b]133;A\x07$ \x1b]633;E;ls\x1b\\\x1b]133;C\x07out\x1b]133;D;1\x07");
        assert_eq!(
            marks,
            vec![Mark::Prompt, Mark::Command("ls".into()), Mark::Run, Mark::Done(Some(1))]
        );
    }

    #[test]
    fn scanner_joins_chunks() {
        let mut s = MarkScanner::default();
        assert!(s.feed("a\x1b]133").is_empty());
        assert_eq!(s.feed(";D;7\x07b"), vec![Mark::Done(Some(7))]);
        // The ESC and the "]" in two chunks.
        assert!(s.feed("text\x1b").is_empty());
        assert_eq!(s.feed("]133;A\x07"), vec![Mark::Prompt]);
        // An ESC that is not a sequence does not stay.
        assert!(s.feed("\x1b[31mred").is_empty());
        assert!(s.feed("\x1b]133;A\x07").len() == 1);
    }

    #[test]
    fn scanner_drops_a_sequence_that_never_ends() {
        let mut s = MarkScanner::default();
        let long = format!("\x1b]{}", "x".repeat(MAX_SEQUENCE + 10));
        assert!(s.feed(&long).is_empty());
        assert_eq!(s.feed("\x1b]133;A\x07"), vec![Mark::Prompt]);
    }
}
