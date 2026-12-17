//! JSON with comments and trailing commas, as the files of extensions have it (themes, snippets).

use enigma_core::{EngineError, Result};
use serde_json::Value;

pub fn parse(text: &str) -> Result<Value> {
    serde_json::from_str(text.trim_start_matches('\u{feff}'))
        .or_else(|_| serde_json::from_str(&plain(text)))
        .map_err(|e| EngineError::invalid(format!("A JSON file of the extension cannot be read: {e}")))
}

/// Take out the comments and the commas before a closing bracket. The text in strings stays.
fn plain(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.trim_start_matches('\u{feff}').chars().peekable();
    let mut in_string = false;
    while let Some(c) = chars.next() {
        if in_string {
            out.push(c);
            match c {
                '\\' => out.extend(chars.next()),
                '"' => in_string = false,
                _ => {}
            }
            continue;
        }
        match (c, chars.peek()) {
            ('"', _) => {
                in_string = true;
                out.push(c);
            }
            ('/', Some('/')) => {
                while chars.peek().is_some_and(|n| *n != '\n') {
                    chars.next();
                }
            }
            ('/', Some('*')) => {
                chars.next();
                let mut last = ' ';
                for n in chars.by_ref() {
                    if last == '*' && n == '/' {
                        break;
                    }
                    last = n;
                }
            }
            ('}' | ']', _) => {
                let kept = out.trim_end().len();
                if out[..kept].ends_with(',') {
                    out.truncate(kept - 1);
                }
                out.push(c);
            }
            _ => out.push(c),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn comments_and_trailing_commas_go_and_strings_stay() {
        let text = "{ // a note\n \"url\": \"https://x/*no*/\", /* more */ \"list\": [1, 2, /* three */ ],\n \"quote\": \"a \\\" // b\",\n}";
        assert_eq!(parse(text).unwrap(), json!({ "url": "https://x/*no*/", "list": [1, 2], "quote": "a \" // b" }));
        assert!(parse("{ nope }").is_err());
    }
}
