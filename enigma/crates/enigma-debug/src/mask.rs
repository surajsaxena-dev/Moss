//! The masks of secrets. Values, output and failure texts of a run never show a secret that
//! the vault keeps.
//!
//! The vault of Enigma is not there yet, so this module has a hook: `MaskSource` gives a
//! `Masker` for each run. The host passes the source that reads the vault (`Debugger::set_masks`).
//! Until then `NoMasks` is used, which hides nothing.
//!
//! `SecretMasker` is the masker for a list of secret values, as Rumi has it:
//! - it finds each value in its plain form and in its URL, JSON, HTML, hex and base64 forms;
//! - a value shorter than 6 characters stays visible, because it is too common;
//! - `MaskStream` works on a stream: it keeps back the end of a chunk that can still grow into
//!   a value, so a value in two chunks is masked too.

use crate::util::{base64, hex, percent_encode};
use enigma_core::BoxFuture;
use std::sync::Arc;

pub const MASK: &str = "••••••";
pub const MIN_SECRET_LENGTH: usize = 6;

pub trait Masker: Send + Sync {
    fn mask(&self, text: &str) -> String;
    /// The length (in bytes) of the end of `text` that can still grow into a secret.
    fn open_tail(&self, text: &str) -> usize;
}

/// The hook for the masks: it gives the masker of one run. The host reads its vault here.
pub trait MaskSource: Send + Sync {
    fn masker(&self) -> BoxFuture<Arc<dyn Masker>>;
}

/// No vault yet: nothing is masked.
pub struct NoMasks;

struct NoMasker;

impl Masker for NoMasker {
    fn mask(&self, text: &str) -> String {
        text.to_owned()
    }

    fn open_tail(&self, _text: &str) -> usize {
        0
    }
}

impl MaskSource for NoMasks {
    fn masker(&self) -> BoxFuture<Arc<dyn Masker>> {
        Box::pin(async { Arc::new(NoMasker) as Arc<dyn Masker> })
    }
}

/// A fixed list of secret values (the tests, and hosts that read the vault themselves).
pub struct StaticMasks(pub Vec<String>);

impl MaskSource for StaticMasks {
    fn masker(&self) -> BoxFuture<Arc<dyn Masker>> {
        let m = SecretMasker::new(&self.0);
        Box::pin(async move { Arc::new(m) as Arc<dyn Masker> })
    }
}

/// The secrets of a function that reads them when a run starts, for example the values of the
/// vault: `Arc::new(FnMasks(move || vault.values()))`.
pub struct FnMasks<F>(pub F);

impl<F: Fn() -> Vec<String> + Send + Sync + 'static> MaskSource for FnMasks<F> {
    fn masker(&self) -> BoxFuture<Arc<dyn Masker>> {
        let m = SecretMasker::new(&(self.0)());
        Box::pin(async move { Arc::new(m) as Arc<dyn Masker> })
    }
}

fn html_form(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn json_form(value: &str) -> String {
    let s = serde_json::to_string(value).unwrap_or_default();
    s.get(1..s.len().saturating_sub(1)).unwrap_or("").to_owned()
}

fn lower_percent(url: &str) -> String {
    let b = url.as_bytes();
    let mut out = String::with_capacity(url.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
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
}

/// The base64 forms of the bytes of a value: the whole value, with and without "=", and, for
/// each of the three places of its first byte in a group of three bytes, the characters that
/// only the value decides. Each one also in the URL alphabet.
fn base64_forms(bytes: &[u8]) -> Vec<String> {
    let mut forms = vec![base64(bytes, false, true), base64(bytes, false, false)];
    for (shift, cut) in [(0usize, 0usize), (1, 2), (2, 3)] {
        let mut padded = vec![0u8; shift];
        padded.extend_from_slice(bytes);
        let whole = padded.len() / 3 * 4;
        let text = base64(&padded, false, true);
        if let Some(part) = text.get(cut..whole.max(cut)) {
            forms.push(part.to_owned());
        }
    }
    let mut out = Vec::new();
    for f in forms {
        out.push(f.replace('+', "-").replace('/', "_"));
        out.push(f);
    }
    out
}

/// The forms of a value that can show in an output.
pub fn secret_forms(value: &str) -> Vec<String> {
    if value.chars().count() < MIN_SECRET_LENGTH {
        return Vec::new();
    }
    let mut forms: Vec<String> = vec![value.to_owned()];
    let url = percent_encode(value, "");
    for f in [url.clone(), lower_percent(&url)] {
        forms.push(f.replace("%20", "+"));
        forms.push(f);
    }
    let json = json_form(value);
    forms.push(json.replace('/', "\\/"));
    forms.push(json);
    forms.push(html_form(value));
    if value.contains('\n') {
        forms.push(value.replace("\r\n", "\n").replace('\n', "\r\n"));
    }
    let bytes = value.as_bytes();
    let h = hex(bytes);
    forms.push(h.to_uppercase());
    forms.push(h);
    forms.extend(base64_forms(bytes));
    forms.retain(|f| f.chars().count() >= MIN_SECRET_LENGTH);
    forms.sort();
    forms.dedup();
    forms
}

pub struct SecretMasker {
    /// The longest first.
    needles: Vec<String>,
}

impl SecretMasker {
    pub fn new(values: &[String]) -> Self {
        let mut needles: Vec<String> = values.iter().flat_map(|v| secret_forms(v)).collect();
        needles.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        needles.dedup();
        Self { needles }
    }
}

impl Masker for SecretMasker {
    fn mask(&self, text: &str) -> String {
        if self.needles.is_empty() || text.is_empty() {
            return text.to_owned();
        }
        let mut ranges: Vec<(usize, usize)> = Vec::new();
        for n in &self.needles {
            for (i, _) in text.match_indices(n.as_str()) {
                ranges.push((i, i + n.len()));
            }
        }
        if ranges.is_empty() {
            return text.to_owned();
        }
        ranges.sort_unstable();
        let mut merged: Vec<(usize, usize)> = Vec::new();
        for (s, e) in ranges {
            match merged.last_mut() {
                Some(last) if s <= last.1 => last.1 = last.1.max(e),
                _ => merged.push((s, e)),
            }
        }
        let mut out = String::with_capacity(text.len());
        let mut at = 0;
        for (s, e) in merged {
            out.push_str(&text[at..s]);
            out.push_str(MASK);
            at = e;
        }
        out.push_str(&text[at..]);
        out
    }

    fn open_tail(&self, text: &str) -> usize {
        let bytes = text.as_bytes();
        let mut best = 0;
        for n in &self.needles {
            let nb = n.as_bytes();
            let max = nb.len().saturating_sub(1).min(bytes.len());
            let mut k = max;
            while k > best {
                if text.is_char_boundary(bytes.len() - k) && n.is_char_boundary(k) && bytes.ends_with(&nb[..k]) {
                    best = k;
                    break;
                }
                k -= 1;
            }
        }
        best
    }
}

/// Masks a stream of chunks. `write` and `flush` give the text that is safe to show now.
pub struct MaskStream {
    masker: Arc<dyn Masker>,
    held: String,
}

impl MaskStream {
    pub fn new(masker: Arc<dyn Masker>) -> Self {
        Self { masker, held: String::new() }
    }

    pub fn write(&mut self, text: &str) -> String {
        let mut all = std::mem::take(&mut self.held);
        all.push_str(text);
        let tail = self.masker.open_tail(&all);
        let cut = all.len() - tail;
        let out = self.masker.mask(&all[..cut]);
        self.held = all[cut..].to_owned();
        out
    }

    pub fn has_held(&self) -> bool {
        !self.held.is_empty()
    }

    pub fn flush(&mut self) -> String {
        let rest = std::mem::take(&mut self.held);
        self.masker.mask(&rest)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    const SECRET: &str = "sk-live-1234567890abcdef";

    fn masker() -> SecretMasker {
        SecretMasker::new(&[SECRET.to_owned(), "short".to_owned()])
    }

    #[test]
    fn masks_plain_and_encoded_forms() {
        let m = masker();
        assert_eq!(m.mask(&format!("key={SECRET}!")), format!("key={MASK}!"));
        assert_eq!(m.mask("no secret here"), "no secret here");
        // A short value stays visible.
        assert_eq!(m.mask("a short one"), "a short one");
        assert_eq!(m.mask(&format!("x {} y", base64(SECRET.as_bytes(), false, true))), format!("x {MASK} y"));
        assert_eq!(m.mask(&hex(SECRET.as_bytes())), MASK);
        assert_eq!(m.mask(&format!("{SECRET} and {SECRET}")), format!("{MASK} and {MASK}"));
    }

    #[tokio::test]
    async fn a_function_gives_the_secrets_at_the_start_of_each_run() {
        let secrets = Arc::new(Mutex::new(vec![SECRET.to_owned()]));
        let s2 = secrets.clone();
        let source = FnMasks(move || s2.lock().unwrap().clone());
        assert_eq!(source.masker().await.mask(&format!("a {SECRET}")), format!("a {MASK}"));
        // A secret that was added later is masked in the next run.
        secrets.lock().unwrap().push("another-secret-9".to_owned());
        assert_eq!(source.masker().await.mask("x another-secret-9"), format!("x {MASK}"));
    }

    #[test]
    fn masks_a_value_with_special_characters() {
        let m = SecretMasker::new(&["a b/c&d\"e".to_owned()]);
        assert_eq!(m.mask("q=a+b%2Fc%26d%22e"), format!("q={MASK}"));
        assert_eq!(m.mask("{\"k\":\"a b/c&d\\\"e\"}"), format!("{{\"k\":\"{MASK}\"}}"));
        assert_eq!(m.mask("a b/c&amp;d&quot;e"), MASK);
    }

    #[test]
    fn stream_masks_a_value_in_two_chunks() {
        let mut s = MaskStream::new(Arc::new(masker()));
        let mut out = s.write("before sk-live-1234");
        assert!(s.has_held());
        out.push_str(&s.write("567890abcdef after"));
        out.push_str(&s.flush());
        assert_eq!(out, format!("before {MASK} after"));
    }

    #[test]
    fn stream_flushes_what_is_not_a_secret() {
        let mut s = MaskStream::new(Arc::new(masker()));
        let mut out = s.write("ends like a secret: sk-liv");
        out.push_str(&s.flush());
        assert_eq!(out, "ends like a secret: sk-liv");
    }
}
