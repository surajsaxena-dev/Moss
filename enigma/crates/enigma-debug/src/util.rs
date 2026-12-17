//! Small helpers: base64, hex, percent encoding, file URLs, and JSON accessors.

use std::path::Path;

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

/// Base64 of `bytes`, with "+" and "/" (or "-" and "_" when `url`), with "=" padding when `pad`.
pub fn base64(bytes: &[u8], url: bool, pad: bool) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        let idx = [(n >> 18) & 63, (n >> 12) & 63, (n >> 6) & 63, n & 63];
        let used = chunk.len() + 1;
        for (i, ix) in idx.iter().enumerate() {
            if i < used {
                let c = B64[*ix as usize] as char;
                out.push(match (url, c) {
                    (true, '+') => '-',
                    (true, '/') => '_',
                    _ => c,
                });
            } else if pad {
                out.push('=');
            }
        }
    }
    out
}

pub fn hex(bytes: &[u8]) -> String {
    use std::fmt::Write;
    let mut s = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        let _ = write!(s, "{b:02x}");
    }
    s
}

/// Percent-encode like `encodeURIComponent` (`keep_slash` keeps "/").
pub fn percent_encode(text: &str, keep: &str) -> String {
    let mut out = String::new();
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) || keep.as_bytes().contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let h = text.get(i + 1..i + 3)?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// The `file://` URL of an absolute path, as Node writes it.
pub fn path_to_file_url(path: &str) -> String {
    format!("file://{}", percent_encode(path, "/!$&'()*+,;=:@"))
}

/// The path of a `file://` URL, or None.
pub fn file_url_to_path(url: &str) -> Option<String> {
    let rest = url.strip_prefix("file://")?;
    let rest = rest.strip_prefix("localhost").unwrap_or(rest);
    if !rest.starts_with('/') {
        return None;
    }
    let rest = rest.split(['?', '#']).next()?;
    percent_decode(rest)
}

/// Escape the characters of a regular expression.
pub fn escape_regex(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 8);
    for c in text.chars() {
        if ".*+?^${}()|[]\\".contains(c) {
            out.push('\\');
        }
        out.push(c);
    }
    out
}

pub fn first_line(text: &str) -> &str {
    text.split('\n').next().unwrap_or("")
}

/// The path of `abs` in the repo `root`, with "/", or None for a place outside it.
pub fn rel_in(root: &Path, abs: &str) -> Option<String> {
    let p = Path::new(abs);
    if !p.is_absolute() {
        return None;
    }
    enigma_core::paths::rel_of(root, p).filter(|r| !r.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_forms() {
        assert_eq!(base64(b"", false, true), "");
        assert_eq!(base64(b"f", false, true), "Zg==");
        assert_eq!(base64(b"fo", false, true), "Zm8=");
        assert_eq!(base64(b"foo", false, true), "Zm9v");
        assert_eq!(base64(b"fo", false, false), "Zm8");
        assert_eq!(base64(&[0xfb, 0xff], true, false), "-_8");
        assert_eq!(base64(&[0xfb, 0xff], false, false), "+/8");
    }

    #[test]
    fn file_urls() {
        assert_eq!(path_to_file_url("/a b/c#d.js"), "file:///a%20b/c%23d.js");
        assert_eq!(file_url_to_path("file:///a%20b/c%23d.js").as_deref(), Some("/a b/c#d.js"));
        assert_eq!(file_url_to_path("node:fs"), None);
        assert_eq!(file_url_to_path("file://host/x"), None);
    }

    #[test]
    fn regex_escape() {
        assert_eq!(escape_regex("a.b(c)"), "a\\.b\\(c\\)");
    }
}
