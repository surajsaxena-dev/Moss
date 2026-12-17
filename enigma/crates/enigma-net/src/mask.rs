//! The masks of the secrets. Enigma hides the values of your vault secrets in
//! what a web request brings back. This is a port of `term/masker.ts` of Rumi.
//!
//! - It finds each value, and also its URL forms (with capital or small hex,
//!   and "+" for a space as in a form), its JSON forms (also with "\/" for
//!   "/", as PHP writes it), its HTML form, its terminal form (a terminal shows
//!   a line break as CR LF), its hex form and its base64 forms. A value inside
//!   a longer base64 text starts at one of three places of a group of three
//!   bytes, so the masker also finds the part of each of the three forms that
//!   only the value decides. The masks are a best effort: a host that gets a
//!   secret can send it back in a form that no masker knows.
//! - A text that is cut (the end of an answer that was too long) loses the end
//!   that can be the start of a value.
//! - Values shorter than 6 characters stay visible. They are too common.
//!
//! One automaton finds all the forms of all the values, so the time for a
//! text does not change with the number of secrets.

use aho_corasick::{AhoCorasick, AhoCorasickBuilder, MatchKind};
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use std::sync::{Arc, OnceLock};

/// A secret shorter than this stays visible: it is too common to hide.
pub const MIN_SECRET_LENGTH: usize = 6;
pub const MASK: &str = "••••••";

/// The length of a text as the web counts it: in UTF-16 code units.
fn web_len(s: &str) -> usize {
    s.encode_utf16().count()
}

/// `encodeURIComponent` of the web.
pub fn encode_uri_component(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for b in text.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'!' | b'~' | b'*' | b'\'' | b'(' | b')') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// `decodeURIComponent` of the web: None for a wrong "%" sequence or bytes that are not UTF-8.
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hex = bytes.get(i + 1..i + 3)?;
            let h = std::str::from_utf8(hex).ok()?;
            out.push(u8::from_str_radix(h, 16).ok()?);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn html_form(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn hex(bytes: &[u8], upper: bool) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&if upper { format!("{b:02X}") } else { format!("{b:02x}") });
    }
    out
}

fn url_safe(form: &str) -> String {
    form.replace('+', "-").replace('/', "_")
}

/// The base64 forms of the bytes of a value: the whole value (with and with no
/// "="), and, for each of the three places of its first byte in a group of
/// three bytes, the characters that only the value decides. Each also in the
/// URL alphabet ("-" and "_").
fn base64_forms(bytes: &[u8]) -> Vec<String> {
    let whole = STANDARD.encode(bytes);
    let mut forms = vec![whole.clone(), whole.trim_end_matches('=').to_owned()];
    for (shift, cut) in [(0usize, 0usize), (1, 2), (2, 3)] {
        let mut padded = vec![0u8; shift];
        padded.extend_from_slice(bytes);
        let end = padded.len() / 3 * 4;
        let text = STANDARD.encode(&padded);
        forms.push(if end > cut { text[cut..end].to_owned() } else { String::new() });
    }
    forms.into_iter().flat_map(|f| [url_safe(&f), f]).collect()
}

/// The forms of a value that can show in an output.
pub fn secret_forms(value: &str) -> Vec<String> {
    // A short value stays visible in each form: its hex and base64 forms are long, but just as common.
    if web_len(value) < MIN_SECRET_LENGTH {
        return Vec::new();
    }
    let mut forms: Vec<String> = vec![value.to_owned()];
    let url = encode_uri_component(value);
    let mut small = String::with_capacity(url.len());
    let ub = url.as_bytes();
    let mut i = 0;
    while i < ub.len() {
        if ub[i] == b'%' && i + 2 < ub.len() {
            small.push('%');
            small.push((ub[i + 1] as char).to_ascii_lowercase());
            small.push((ub[i + 2] as char).to_ascii_lowercase());
            i += 3;
        } else {
            small.push(ub[i] as char);
            i += 1;
        }
    }
    for f in [url, small] {
        // A form of the web writes a space as "+".
        let plus = f.replace("%20", "+");
        forms.push(f);
        forms.push(plus);
    }
    // JSON.stringify(value) without its quotes. The web does not write "/" or other letters in another way.
    let json = serde_json::to_string(value).map(|s| s[1..s.len() - 1].to_owned()).unwrap_or_default();
    // PHP and some other servers write "/" as "\/" in JSON.
    forms.push(json.replace('/', "\\/"));
    forms.push(json);
    forms.push(html_form(value));
    if value.contains('\n') {
        forms.push(value.replace("\r\n", "\n").replace('\n', "\r\n"));
    }
    let bytes = value.as_bytes();
    forms.push(hex(bytes, false));
    forms.push(hex(bytes, true));
    forms.extend(base64_forms(bytes));
    forms.retain(|f| web_len(f) >= MIN_SECRET_LENGTH);
    forms
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Match {
    start: usize,
    end: usize,
}

struct Inner {
    /// The forms, sorted, with no copy.
    needles: Vec<String>,
    /// Leftmost-longest matches, for a whole text.
    chosen: Option<AhoCorasick>,
    /// All the matches, also those that overlap, for a text that is cut. Made when first needed.
    every: OnceLock<Option<AhoCorasick>>,
    /// The automaton could not be made: the masker hides every text, never shows one.
    broken: bool,
}

/// The secret masker. A clone is cheap.
#[derive(Clone)]
pub struct Masker(Arc<Inner>);

impl Masker {
    pub fn new<S: AsRef<str>>(values: &[S]) -> Self {
        Self::with_needles(Vec::new(), values)
    }

    fn with_needles<S: AsRef<str>>(mut needles: Vec<String>, values: &[S]) -> Self {
        for v in values {
            needles.extend(secret_forms(v.as_ref()));
        }
        needles.sort();
        needles.dedup();
        let (chosen, broken) = if needles.is_empty() {
            (None, false)
        } else {
            match AhoCorasickBuilder::new().match_kind(MatchKind::LeftmostLongest).build(&needles) {
                Ok(ac) => (Some(ac), false),
                Err(_) => (None, true),
            }
        };
        Self(Arc::new(Inner { needles, chosen, every: OnceLock::new(), broken }))
    }

    /// A masker for the values of this one and some more values, for example
    /// for one web request. This masker does not change.
    pub fn with<S: AsRef<str>>(&self, values: &[S]) -> Masker {
        let more: Vec<&str> = values.iter().map(AsRef::as_ref).filter(|v| web_len(v) >= MIN_SECRET_LENGTH).collect();
        if more.is_empty() {
            return self.clone();
        }
        Self::with_needles(self.0.needles.clone(), &more)
    }

    pub fn is_empty(&self) -> bool {
        self.0.chosen.is_none() && !self.0.broken
    }

    /// The number of forms that the masker looks for.
    pub fn size(&self) -> usize {
        self.0.needles.len()
    }

    /// Mask a whole text.
    pub fn mask(&self, text: &str) -> String {
        if text.len() < MIN_SECRET_LENGTH {
            return text.to_owned();
        }
        match self.mask_bytes(text.as_bytes(), false) {
            out if out == text.as_bytes() => text.to_owned(),
            out => String::from_utf8(out).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()),
        }
    }

    /// Mask bytes, for example a binary body of a web answer: each form of a
    /// value matches as its UTF-8 bytes. With `cut`, the data is the start of a
    /// longer data, so an end that can be the start of a value goes away too.
    pub fn mask_bytes(&self, data: &[u8], cut: bool) -> Vec<u8> {
        let inner = &*self.0;
        if inner.broken {
            return if data.is_empty() { Vec::new() } else { MASK.as_bytes().to_vec() };
        }
        let Some(ac) = &inner.chosen else {
            return data.to_vec();
        };
        let mut end = data.len();
        let chosen: Vec<Match> = if cut {
            let every = inner.every.get_or_init(|| {
                AhoCorasickBuilder::new().match_kind(MatchKind::Standard).build(&inner.needles).ok()
            });
            let Some(every) = every else {
                return Vec::new();
            };
            let all: Vec<Match> = every
                .find_overlapping_iter(data)
                .map(|m| Match { start: m.start(), end: m.end() })
                .collect();
            end = data.len() - self.open(data);
            // A match that ends after the cut goes away with the end.
            let mut moved = true;
            while moved {
                moved = false;
                for m in &all {
                    if m.start < end && m.end > end {
                        end = m.start;
                        moved = true;
                    }
                }
            }
            choose(all, end)
        } else {
            ac.find_iter(data).map(|m| Match { start: m.start(), end: m.end() }).collect()
        };
        if chosen.is_empty() && end == data.len() {
            return data.to_vec();
        }
        let mask = MASK.as_bytes();
        let mut out = Vec::with_capacity(end + chosen.len() * mask.len());
        let mut at = 0;
        for m in chosen {
            out.extend_from_slice(&data[at..m.start]);
            out.extend_from_slice(mask);
            at = m.end;
        }
        out.extend_from_slice(&data[at..end]);
        out
    }

    /// The length of the end of the data that can still grow into a form of a value:
    /// the longest end that is the start of a longer form.
    fn open(&self, data: &[u8]) -> usize {
        let needles = &self.0.needles;
        let longest = needles.iter().map(String::len).max().unwrap_or(0);
        let most = longest.saturating_sub(1).min(data.len());
        for len in (1..=most).rev() {
            let tail = &data[data.len() - len..];
            let first = needles.partition_point(|n| n.as_bytes() < tail);
            if needles[first..]
                .iter()
                .take_while(|n| n.as_bytes().starts_with(tail))
                .any(|n| n.len() > len)
            {
                return len;
            }
        }
        0
    }

    /// Mask a text that is the start of a longer one: the end that can be the start of a value is left out.
    pub fn mask_cut(&self, text: &str) -> String {
        String::from_utf8(self.mask_bytes(text.as_bytes(), true))
            .unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
    }
}

/// The leftmost and longest matches that do not overlap, that end before `limit`.
fn choose(matches: Vec<Match>, limit: usize) -> Vec<Match> {
    let mut sorted: Vec<Match> = matches.into_iter().filter(|m| m.end <= limit).collect();
    sorted.sort_by(|a, b| a.start.cmp(&b.start).then(b.end.cmp(&a.end)));
    let mut out = Vec::new();
    let mut end = 0usize;
    let mut first = true;
    for m in sorted {
        if !first && m.start < end {
            continue;
        }
        first = false;
        end = m.end;
        out.push(m);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKEN: &str = "tok_live_9f8e7d6c5b4a3210";

    #[test]
    fn hides_a_value_and_leaves_short_ones() {
        let m = Masker::new(&[TOKEN]);
        assert_eq!(m.mask(&format!("a {TOKEN} b")), format!("a {MASK} b"));
        assert_eq!(m.mask("nothing here"), "nothing here");
        // A short value stays visible: it is too common to hide.
        let short = Masker::new(&["k7q2x"]);
        assert!(short.is_empty());
        assert_eq!(short.mask("k7q2x"), "k7q2x");
        assert!(Masker::new::<&str>(&[]).is_empty());
    }

    #[test]
    fn masks_the_url_form_html_hex_and_base64_forms_of_a_secret() {
        let value = "tok live/9f8e+7d6c=&<5b4a>";
        let m = Masker::new(&[value]);
        let url = encode_uri_component(value);
        let small: String = {
            let mut out = String::new();
            let b = url.as_bytes();
            let mut i = 0;
            while i < b.len() {
                if b[i] == b'%' {
                    out.push('%');
                    out.push((b[i + 1] as char).to_ascii_lowercase());
                    out.push((b[i + 2] as char).to_ascii_lowercase());
                    i += 3;
                } else {
                    out.push(b[i] as char);
                    i += 1;
                }
            }
            out
        };
        let forms = [
            url.clone(),
            small,
            url.replace("%20", "+"),
            value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;"),
            hex(value.as_bytes(), false),
            hex(value.as_bytes(), true),
            STANDARD.encode(value),
            url_safe(&STANDARD.encode(value)),
        ];
        for f in forms {
            assert_eq!(m.mask(&format!("a {f} b")), format!("a {MASK} b"), "{f}");
        }
        // A longer base64 text: the bytes of the value start at each place of a group of three bytes.
        for before in ["Bearer ", "Bearer x", "Bearer xy"] {
            let b64 = STANDARD.encode(format!("{before}{value} end"));
            let masked = m.mask(&b64);
            assert!(masked.contains(MASK), "{before}");
            // What stays readable holds at most two bytes of the value at each end.
            let rest = masked.replacen(MASK, "", 1);
            let plain = String::from_utf8_lossy(&STANDARD.decode(rest.trim_end_matches('=')).unwrap_or_default()).into_owned();
            assert!(!plain.contains(&value[2..value.len() - 2]), "{before}");
        }
    }

    #[test]
    fn masks_the_json_form_with_an_escaped_slash_as_php_writes_it() {
        let value = "tok/live/9f8e\"7d";
        let m = Masker::new(&[value]);
        assert_eq!(m.mask("{\"k\":\"tok\\/live\\/9f8e\\\"7d\"}"), format!("{{\"k\":\"{MASK}\"}}"));
        assert_eq!(m.mask("{\"k\":\"tok/live/9f8e\\\"7d\"}"), format!("{{\"k\":\"{MASK}\"}}"));
        // The terminal form of a line break.
        let multi = Masker::new(&["line one\nline two"]);
        assert_eq!(multi.mask("x line one\r\nline two y"), format!("x {MASK} y"));
    }

    #[test]
    fn adds_the_values_of_one_request_and_changes_no_other_masker() {
        let vault = Masker::new(&[TOKEN]);
        let auth = format!("alice:{TOKEN}");
        let basic = STANDARD.encode(&auth);
        // The vault alone hides the middle of the base64 of "user:password", not all of it.
        assert_ne!(vault.mask(&format!("Basic {basic}")), format!("Basic {MASK}"));
        let request = vault.with(&[auth.as_str()]);
        assert_eq!(request.mask(&format!("Basic {basic}")), format!("Basic {MASK}"));
        assert_eq!(request.mask(&format!("a {TOKEN} b")), format!("a {MASK} b"));
        assert_ne!(vault.mask(&format!("Basic {basic}")), format!("Basic {MASK}"));
        // A short value adds nothing.
        assert_eq!(vault.with(&["ab:cd"]).size(), vault.size());
    }

    #[test]
    fn masks_the_bytes_of_a_binary_answer_and_a_cut_end_that_can_start_a_secret() {
        let m = Masker::new(&[TOKEN]);
        let mut data = vec![0u8, 1, 2];
        data.extend_from_slice(TOKEN.as_bytes());
        data.push(255);
        let masked = m.mask_bytes(&data, false);
        assert!(!masked.windows(TOKEN.len()).any(|w| w == TOKEN.as_bytes()));
        assert!(masked.windows(MASK.len()).any(|w| w == MASK.as_bytes()));
        assert_eq!(&masked[..3], &[0, 1, 2]);
        // The body was cut in the middle of the secret: its start goes away too.
        let mut cut = b"abc".to_vec();
        cut.extend_from_slice(&TOKEN.as_bytes()[..12]);
        assert_eq!(m.mask_bytes(&cut, true), b"abc");
        // A whole secret before the end is masked, and the rest stays.
        let mut whole = TOKEN.as_bytes().to_vec();
        whole.extend_from_slice(b" tail");
        assert_eq!(String::from_utf8(m.mask_bytes(&whole, true)).unwrap(), format!("{MASK} tail"));
        // A masker with no value gives the data back.
        assert_eq!(Masker::new::<&str>(&[]).mask_bytes(&data, false), data);
    }

    #[test]
    fn a_cut_text_keeps_back_only_what_can_start_a_form() {
        let m = Masker::new(&[TOKEN]);
        let text = "x".repeat(100);
        assert_eq!(m.mask_cut(&text), text);
        // A cut end that is the start of the hex form of the secret.
        let tail = &hex(TOKEN.as_bytes(), false)[..10];
        assert_eq!(m.mask_cut(&format!("abc{tail}")), "abc");
        // A text that is not a start of a secret stays whole.
        assert_eq!(m.mask_cut("abc tok_x"), "abc tok_x");
    }

    #[test]
    fn uri_components_as_the_web_writes_them() {
        assert_eq!(encode_uri_component("a b&c/d?é-_.!~*'()"), "a%20b%26c%2Fd%3F%C3%A9-_.!~*'()");
        assert_eq!(decode_uri_component("a%20b%C3%A9").as_deref(), Some("a bé"));
        assert_eq!(decode_uri_component("%zz"), None);
        assert_eq!(decode_uri_component("%"), None);
        assert_eq!(decode_uri_component("%ff"), None);
    }
}
