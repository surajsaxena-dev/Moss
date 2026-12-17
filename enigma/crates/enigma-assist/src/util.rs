//! Small helpers that every part of the crate uses: ids, a cancel signal, blocking work,
//! the clean environment of a child, the search of a program, and the error codes of a turn.

use enigma_core::store::random_bytes;
use enigma_core::{EngineError, Result};
use regex::Regex;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use tokio::sync::watch;

pub use enigma_core::time::now_iso;

/// An id: a prefix and `n` lower case letters and digits ("as_ab12cd34ef").
pub fn new_id(prefix: &str, n: usize) -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut out = String::with_capacity(prefix.len() + 1 + n);
    out.push_str(prefix);
    out.push('_');
    let mut left = n;
    while left > 0 {
        let bytes: [u8; 16] = random_bytes();
        for b in bytes.iter().take(left) {
            out.push(ABC[*b as usize % ABC.len()] as char);
        }
        left = left.saturating_sub(16);
    }
    out
}

/// True for an id of a prefix with 6 to 24 lower case letters and digits.
pub fn valid_id(prefix: &str, id: &str) -> bool {
    id.strip_prefix(prefix)
        .and_then(|rest| rest.strip_prefix('_'))
        .is_some_and(|tail| (6..=24).contains(&tail.len()) && tail.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// Run blocking work off the async threads.
pub async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T> + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|_| EngineError::internal("A background job of Moss stopped."))?
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

/// A signal that a turn stops. It can be sent once, and any number of tasks can wait for it.
#[derive(Clone)]
pub struct Cancel {
    tx: Arc<watch::Sender<bool>>,
    rx: watch::Receiver<bool>,
}

impl Default for Cancel {
    fn default() -> Self {
        Self::new()
    }
}

impl Cancel {
    pub fn new() -> Self {
        let (tx, rx) = watch::channel(false);
        Self { tx: Arc::new(tx), rx }
    }

    pub fn cancel(&self) {
        self.tx.send_replace(true);
    }

    pub fn is_cancelled(&self) -> bool {
        *self.rx.borrow()
    }

    /// Completes when the signal is sent (at once when it was sent already).
    pub async fn cancelled(&self) {
        let mut rx = self.rx.clone();
        let _ = rx.wait_for(|v| *v).await;
    }
}

/// The real path of a path that may not exist yet: the nearest part that exists, after its
/// links, and the rest as it is. A relative path starts at the current folder: give absolute ones.
pub fn real_of(path: &Path) -> PathBuf {
    let mut head = path.to_path_buf();
    let mut tail: Vec<std::ffi::OsString> = Vec::new();
    while !head.exists() {
        let Some(parent) = head.parent().map(Path::to_path_buf) else { break };
        match head.file_name() {
            Some(name) => tail.push(name.to_owned()),
            None => break,
        }
        head = parent;
    }
    let mut real = head.canonicalize().unwrap_or(head);
    for part in tail.iter().rev() {
        real.push(part);
    }
    real
}

/// What a short program wrote, and how it ended.
pub struct Captured {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run a program for a short answer (`--version`, `--help`, `auth status`): a clean environment,
/// no input, a time limit, and at most 256 KB of each stream. None when it did not start or
/// did not end in time.
pub async fn run_capture(
    program: &Path,
    args: &[&str],
    env: &[(String, String)],
    cwd: &Path,
    limit: std::time::Duration,
) -> Option<Captured> {
    use std::process::Stdio;
    let child = tokio::process::Command::new(program)
        .args(args)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .process_group(0)
        .spawn()
        .ok()?;
    let out = tokio::time::timeout(limit, child.wait_with_output()).await.ok()?.ok()?;
    let text = |b: &[u8]| String::from_utf8_lossy(&b[..b.len().min(256 * 1024)]).into_owned();
    Some(Captured { code: out.status.code(), stdout: text(&out.stdout), stderr: text(&out.stderr) })
}

/// Every value of the vault, for the masks that hide them in a text. A best effort: a secret that
/// does not read, or is not text, is left out. Reads the Keychain: it may block.
pub fn vault_values(vault: &dyn enigma_net::Vault) -> Vec<String> {
    let Ok(names) = vault.names() else { return Vec::new() };
    names
        .iter()
        .filter_map(|n| vault.get(n).ok().flatten())
        .filter_map(|v| String::from_utf8(v.to_vec()).ok())
        .collect()
}

/// Quote a word for a POSIX shell.
pub fn shell_quote(word: &str) -> String {
    let plain = !word.is_empty()
        && word.bytes().all(|b| b.is_ascii_alphanumeric() || b"_@%+=:,./-".contains(&b));
    if plain { word.to_owned() } else { format!("'{}'", word.replace('\'', "'\\''")) }
}

pub(crate) fn runs(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

/// Find the command of a program: first on the PATH (absolute folders only, so the folder
/// of a project never counts), then in the usual install folders.
pub fn find_program(name: &str, home: &Path, path_var: Option<&str>, fallbacks: bool) -> Option<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::split_paths(path_var.unwrap_or("")).filter(|d| d.is_absolute()).collect();
    if fallbacks {
        dirs.extend([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".local/bin"),
        home.join(".npm-global/bin"),
        home.join(".claude/local"),
    ]);
    }
    dirs.into_iter().map(|d| d.join(name)).find(|p| runs(p))
}

/// The variables of Enigma that an assistant program gets from the environment of Enigma.
pub fn passed(home: &Path) -> Vec<(String, String)> {
    let mut out = vec![
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("LANG".to_owned(), std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".to_owned())),
        ("TERM".to_owned(), "dumb".to_owned()),
        ("NO_COLOR".to_owned(), "1".to_owned()),
    ];
    for key in ["USER", "LOGNAME", "TMPDIR", "SHELL"] {
        if let Ok(v) = std::env::var(key)
            && !v.is_empty()
        {
            out.push((key.to_owned(), v));
        }
    }
    out
}

/// The PATH of an assistant program: its own folder, then the system folders.
pub fn path_with(program: &Path, extra: &[&str]) -> String {
    let mut dirs: Vec<String> = Vec::new();
    if let Some(parent) = program.parent() {
        dirs.push(parent.to_string_lossy().into_owned());
    }
    dirs.extend(extra.iter().map(|s| (*s).to_owned()));
    dirs.extend(["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(str::to_owned));
    dirs.join(":")
}

/// Send a signal to a process group (a child that runs in a group of its own).
pub fn signal_group(pid: u32, signal: i32) {
    if pid == 0 {
        return;
    }
    // SAFETY: kill(2) takes plain integers. A negative pid names the process group.
    unsafe {
        libc::kill(-(pid as i32), signal);
    }
}

/// The process groups of the programs that Moss started for the assistants and the proof runs:
/// the ones that still run when Moss quits are stopped (`kill_tracked`).
static TRACKED: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());

/// Keeps a process group in the list while it lives.
pub struct Tracked(u32);

/// Note a process group that Moss started (its process id is the id of its group).
pub fn track(pid: u32) -> Tracked {
    if pid != 0 {
        TRACKED.lock().unwrap_or_else(|e| e.into_inner()).push(pid);
    }
    Tracked(pid)
}

impl Drop for Tracked {
    fn drop(&mut self) {
        let mut list = TRACKED.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(at) = list.iter().position(|p| *p == self.0) {
            list.swap_remove(at);
        }
    }
}

/// Stop every process group that is still in the list: SIGTERM, a moment, then SIGKILL.
pub fn kill_tracked() {
    let pids: Vec<u32> = TRACKED.lock().unwrap_or_else(|e| e.into_inner()).clone();
    for pid in &pids {
        signal_group(*pid, libc::SIGTERM);
    }
    if !pids.is_empty() {
        std::thread::sleep(std::time::Duration::from_millis(300));
        for pid in &pids {
            signal_group(*pid, libc::SIGKILL);
        }
    }
}

/// The error of a program as a code for the screens.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnErrorCode {
    Auth,
    Limit,
    Budget,
    Missing,
    Cancelled,
    Network,
    Failed,
}

static RE_CANCEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)cancel").expect("regex"));
static RE_AUTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)not logged in|log ?in|sign ?in|unauthori[sz]ed|\b40[12]\b|payment required|deactivated|api key|authenticat")
        .expect("regex")
});
static RE_LIMIT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\brate[ _-]?limit|\blimit(?:s|ed)?\b|\bquota\b|\b429\b|too many requests").expect("regex")
});
static RE_NET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|connection|socket hang up").expect("regex")
});

/// Sort an error message of a program into a code.
pub fn error_code(message: &str) -> TurnErrorCode {
    if RE_CANCEL.is_match(message) {
        TurnErrorCode::Cancelled
    } else if RE_AUTH.is_match(message) {
        TurnErrorCode::Auth
    } else if RE_LIMIT.is_match(message) {
        TurnErrorCode::Limit
    } else if RE_NET.is_match(message) {
        TurnErrorCode::Network
    } else {
        TurnErrorCode::Failed
    }
}

/// The text up to `max` characters, cut at a character.
pub fn cut(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((at, _)) => text[..at].to_owned(),
        None => text.to_owned(),
    }
}

/// The last `max` characters of a text.
pub fn tail(text: &str, max: usize) -> String {
    let n = text.chars().count();
    if n <= max { text.to_owned() } else { text.chars().skip(n - max).collect() }
}

// ---------------------------------------------------------------------------
// The masks of the vault

/// What replaces a secret in a text.
pub const MASK: &str = "••••••";
/// A value shorter than this stays visible: it is too common.
pub const MIN_SECRET_LENGTH: usize = 6;

/// Hides the values of the vault in a text, also in the forms in which a program can write
/// them back (URL, JSON, HTML, hex and base64). A best effort: a host that gets a secret can
/// send it back in a form that no mask knows.
#[derive(Default)]
pub struct Masker {
    forms: Vec<String>,
    re: Option<Regex>,
}

impl Masker {
    pub fn new(values: &[String]) -> Self {
        use base64::Engine;
        use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
        let mut forms: Vec<String> = Vec::new();
        let mut add = |s: String| {
            if s.len() >= MIN_SECRET_LENGTH && !forms.contains(&s) {
                forms.push(s);
            }
        };
        for value in values.iter().filter(|v| v.chars().count() >= MIN_SECRET_LENGTH) {
            add(value.clone());
            let url: String = value
                .bytes()
                .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
                .collect();
            add(lower_percent(&url));
            add(url.replace("%20", "+"));
            add(lower_percent(&url).replace("%20", "+"));
            add(url);
            let json = serde_json::to_string(value).map(|j| j[1..j.len() - 1].to_owned()).unwrap_or_default();
            add(json.replace('/', "\\/"));
            add(json);
            add(value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;").replace('"', "&quot;").replace('\'', "&#39;"));
            if value.contains('\n') {
                add(value.replace("\r\n", "\n").replace('\n', "\r\n"));
            }
            let hex: String = value.bytes().map(|b| format!("{b:02x}")).collect();
            add(hex.to_uppercase());
            add(hex);
            let bytes = value.as_bytes();
            for engine_form in [STANDARD.encode(bytes), STANDARD_NO_PAD.encode(bytes), URL_SAFE.encode(bytes), URL_SAFE_NO_PAD.encode(bytes)] {
                add(engine_form);
            }
            // A value inside a longer base64 text starts at one of three places of a group of
            // three bytes: the characters that only the value decides.
            for (shift, cut) in [(0usize, 0usize), (1, 2), (2, 3)] {
                let mut padded = vec![0u8; shift];
                padded.extend_from_slice(bytes);
                let whole = padded.len() / 3 * 4;
                let std = STANDARD.encode(&padded);
                if std.len() >= whole && whole > cut {
                    let part = std[cut..whole].to_owned();
                    add(part.replace('+', "-").replace('/', "_"));
                    add(part);
                }
            }
        }
        forms.sort_by_key(|f| std::cmp::Reverse(f.len()));
        let re = if forms.is_empty() {
            None
        } else {
            let pattern = forms.iter().map(|f| regex::escape(f)).collect::<Vec<_>>().join("|");
            regex::RegexBuilder::new(&pattern).size_limit(32 * 1024 * 1024).build().ok()
        };
        Self { forms, re }
    }

    pub fn is_empty(&self) -> bool {
        self.re.is_none()
    }

    pub fn mask(&self, text: &str) -> String {
        match &self.re {
            Some(re) => re.replace_all(text, MASK).into_owned(),
            None => text.to_owned(),
        }
    }

    fn longest(&self) -> usize {
        self.forms.first().map_or(0, String::len)
    }

    /// The length (in bytes) of the longest end of `text` that is the start of a form.
    fn pending(&self, text: &str) -> usize {
        let max = self.longest().saturating_sub(1).min(text.len());
        let mut best = 0;
        for form in &self.forms {
            let top = max.min(form.len().saturating_sub(1));
            for k in (best + 1..=top).rev() {
                if text.is_char_boundary(text.len() - k) && form.is_char_boundary(k) && text.ends_with(&form[..k]) {
                    best = best.max(k);
                    break;
                }
            }
        }
        best
    }
}

/// The same URL form with small letters in each "%XX".
fn lower_percent(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = String::with_capacity(s.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            out.push('%');
            out.push(b[i + 1].to_ascii_lowercase() as char);
            out.push(b[i + 2].to_ascii_lowercase() as char);
            i += 3;
        } else {
            out.push(b[i] as char);
            i += 1;
        }
    }
    out
}

/// A stream of output through the masks: a value can come in two chunks, so the end of a
/// chunk that can be the start of a value waits for the next chunk.
pub struct MaskStream {
    masker: Arc<Masker>,
    held: String,
}

impl MaskStream {
    pub fn new(masker: Arc<Masker>) -> Self {
        Self { masker, held: String::new() }
    }

    pub fn push(&mut self, chunk: &str) -> String {
        if self.masker.is_empty() {
            return chunk.to_owned();
        }
        self.held.push_str(chunk);
        let masked = self.masker.mask(&self.held);
        // The end of the masked text that can start a value stays back. A mask itself never does.
        let keep = self.masker.pending(&masked);
        let cut = masked.len() - keep;
        self.held = masked[cut..].to_owned();
        masked[..cut].to_owned()
    }

    /// The text that waits, when the stream ends.
    pub fn finish(&mut self) -> String {
        let out = self.masker.mask(&self.held);
        self.held.clear();
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        let id = new_id("as", 10);
        assert!(valid_id("as", &id), "{id}");
        assert!(!valid_id("as", "as_ab"));
        assert!(!valid_id("at", &id));
        assert_eq!(id.len(), 13);
    }

    #[test]
    fn error_codes() {
        assert_eq!(error_code("Not logged in"), TurnErrorCode::Auth);
        assert_eq!(error_code("HTTP 429 too many requests"), TurnErrorCode::Limit);
        assert_eq!(error_code("we generate things"), TurnErrorCode::Failed);
        assert_eq!(error_code("ECONNRESET"), TurnErrorCode::Network);
        assert_eq!(error_code("The run was cancelled."), TurnErrorCode::Cancelled);
    }

    #[test]
    fn quotes() {
        assert_eq!(shell_quote("a/b-c.d"), "a/b-c.d");
        assert_eq!(shell_quote("a b"), "'a b'");
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
    }

    #[test]
    fn masks_forms_and_streams() {
        let m = Masker::new(&["sk-live-12345678".to_owned(), "abc".to_owned()]);
        assert_eq!(m.mask("key sk-live-12345678 and abc"), format!("key {MASK} and abc"));
        assert!(!m.mask("a%2Fb sk-live-12345678").contains("12345678"));
        let url = Masker::new(&["p@ss word/1".to_owned()]);
        assert!(!url.mask("x=p%40ss%20word%2F1").contains("%40"));
        assert!(!url.mask("x=p%40ss+word%2F1").contains("%40"));
        let m = Arc::new(Masker::new(&["sk-live-12345678".to_owned()]));
        let mut s = MaskStream::new(m);
        let mut out = String::new();
        for chunk in ["hello sk-li", "ve-1234", "5678 bye sk-l"] {
            out.push_str(&s.push(chunk));
        }
        out.push_str(&s.finish());
        assert_eq!(out, format!("hello {MASK} bye sk-l"));
    }

    #[test]
    fn text_cuts() {
        assert_eq!(cut("héllo", 2), "hé");
        assert_eq!(tail("héllo", 2), "lo");
    }

    #[tokio::test]
    async fn cancel_signal() {
        let c = Cancel::new();
        let d = c.clone();
        assert!(!c.is_cancelled());
        let waiter = tokio::spawn(async move { d.cancelled().await });
        c.cancel();
        waiter.await.expect("the waiter ends");
        assert!(c.is_cancelled());
        c.cancelled().await;
    }
}
