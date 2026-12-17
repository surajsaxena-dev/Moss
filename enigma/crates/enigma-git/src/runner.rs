//! The git runner: the only way that Enigma starts git.
//!
//! - git runs with a fixed list of arguments, with no shell, through
//!   `tokio::process::Command`, in a clean environment. Paths are literal
//!   (`GIT_LITERAL_PATHSPECS`).
//! - Two modes:
//!   - safe (the consent "write"): git runs no hook, no filter, no textconv,
//!     no external diff, no merge driver, no signer and no pager, also when
//!     your own git config or the config of the repo names one. Your own git
//!     config is read (your name and email, your ignore file), as in any editor.
//!   - full (the consents "write" and "shell"): git runs with your own setup,
//!     as in a terminal. Hooks, filters and signing work.
//! - A command that talks to a remote runs in the full mode (your credential
//!   helper and your ssh keys), and never with a transport helper ("ext::").
//! - The output of git can hold secrets: the caller masks it (see `mask`).

use crate::Git;
use enigma_core::{EngineError, Result};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use tokio::sync::{Notify, watch};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Safe,
    Full,
}

/// The "-c" options of each run in the safe mode: no program of the repo or of
/// your config runs and nothing talks to a remote. Links of the repo are made as
/// links: Enigma's own file calls never follow one out of the project.
const OVERRIDES: &[&str] = &[
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "core.pager=cat",
    "-c",
    "core.quotePath=false",
    "-c",
    "diff.external=",
    "-c",
    "log.showSignature=false",
    "-c",
    "protocol.allow=never",
    "-c",
    "submodule.recurse=false",
    // Status and diff do not look into the work tree of a submodule: its own config could run a filter.
    "-c",
    "diff.ignoreSubmodules=dirty",
    "--no-pager",
];

const SAFE_EXTRA: &[&str] = &[
    "-c",
    "commit.gpgsign=false",
    "-c",
    "tag.gpgsign=false",
    "-c",
    "gc.auto=0",
    "-c",
    "maintenance.auto=false",
    "-c",
    "core.editor=:",
    "-c",
    "sequence.editor=:",
    "-c",
    "credential.helper=",
];

const FULL_EXTRA: &[&str] = &["-c", "core.pager=cat", "-c", "core.quotePath=false", "--no-pager"];

/// Only these protocols: never a transport helper that runs a program ("ext::").
const ALLOWED_PROTOCOLS: &str = "file:git:http:https:ssh";

/// Environment names that the full mode does not give to git.
fn dropped_in_full(name: &str) -> bool {
    ["GIT_", "ENIGMA_", "MOSS_", "RUMI_", "NODE_", "npm_", "VITEST", "DYLD_", "LD_"].iter().any(|p| name.starts_with(p))
}

const PATH_SAFE: &str = "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";

pub type StderrFn = Arc<dyn Fn(&str) + Send + Sync>;

pub struct RunOpts {
    pub mode: Mode,
    pub input: Option<Vec<u8>>,
    pub timeout: Duration,
    /// Stop reading after this many bytes.
    pub max_bytes: usize,
    /// With `truncate`, a long output ends early. Without it, it is an error (E_LIMIT).
    pub truncate: bool,
    pub env: Vec<(String, String)>,
    /// Each part of the error output, while git runs (the progress of a clone). It can hold secrets.
    pub on_stderr: Option<StderrFn>,
    /// Run git in its own process group: a stop and the time limit then reach
    /// its helper programs too, and git gets SIGTERM first, so it can remove what it made.
    pub group: bool,
    /// Stop git when this turns true (E_CANCELLED).
    pub cancel: Option<watch::Receiver<bool>>,
    /// Read the paths as literal text. Off only for a `:(glob)` pathspec.
    pub literal: bool,
    /// The command talks to a remote: it runs in the full mode, with no transport helper.
    pub network: bool,
}

impl Default for RunOpts {
    fn default() -> Self {
        Self {
            mode: Mode::Safe,
            input: None,
            timeout: Duration::from_secs(30),
            max_bytes: 8 * 1024 * 1024,
            truncate: false,
            env: Vec::new(),
            on_stderr: None,
            group: false,
            cancel: None,
            literal: true,
            network: false,
        }
    }
}

impl RunOpts {
    pub fn mode(mut self, mode: Mode) -> Self {
        self.mode = mode;
        self
    }
    pub fn input(mut self, text: impl Into<Vec<u8>>) -> Self {
        self.input = Some(text.into());
        self
    }
    pub fn timeout_secs(mut self, secs: u64) -> Self {
        self.timeout = Duration::from_secs(secs);
        self
    }
    pub fn max(mut self, bytes: usize) -> Self {
        self.max_bytes = bytes;
        self
    }
    pub fn truncated(mut self) -> Self {
        self.truncate = true;
        self
    }
    pub fn env(mut self, key: &str, value: impl Into<String>) -> Self {
        self.env.push((key.to_owned(), value.into()));
        self
    }
    pub fn envs(mut self, list: Vec<(String, String)>) -> Self {
        self.env.extend(list);
        self
    }
}

#[derive(Debug)]
pub struct GitRun {
    pub stdout: Vec<u8>,
    pub stderr: String,
    pub code: i32,
    pub truncated: bool,
}

impl GitRun {
    pub fn ok(&self) -> bool {
        self.code == 0
    }
    pub fn out(&self) -> String {
        String::from_utf8_lossy(&self.stdout).into_owned()
    }
    /// The first part of what git said on its error output, for a message.
    pub fn why(&self, max: usize) -> String {
        let text = mask(self.stderr.trim());
        text.chars().take(max).collect()
    }
    /// Output and error output together, for the notes of an action.
    pub fn both(&self) -> String {
        format!("{}{}", self.out(), self.stderr)
    }
}

/// A list of arguments from text.
#[macro_export]
macro_rules! av {
    ($($e:expr),* $(,)?) => { vec![$(::std::string::String::from($e)),*] };
}

/// The text with the passwords of addresses taken out ("https://user:pass@host" becomes "https://…@host").
pub fn mask(text: &str) -> String {
    use regex::Regex;
    use std::sync::LazyLock;
    static CRED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+@").expect("a fixed pattern"));
    CRED.replace_all(text, "${1}…@").into_owned()
}

/// Where the git program is.
pub fn find_git() -> PathBuf {
    for dir in PATH_SAFE.split(':') {
        let candidate = Path::new(dir).join("git");
        if candidate.is_file() {
            return candidate;
        }
    }
    PathBuf::from("git")
}

// ---------------------------------------------------------------------------
// A small cache with a time limit
// ---------------------------------------------------------------------------

pub struct Ttl<T: Clone> {
    map: Mutex<HashMap<String, (Instant, T)>>,
    life: Duration,
}

impl<T: Clone> Ttl<T> {
    pub fn new(secs: u64) -> Self {
        Self { map: Mutex::new(HashMap::new()), life: Duration::from_secs(secs) }
    }

    pub fn get(&self, key: &str) -> Option<T> {
        let map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        map.get(key).filter(|(at, _)| at.elapsed() < self.life).map(|(_, v)| v.clone())
    }

    pub fn put(&self, key: &str, value: T) {
        let mut map = self.map.lock().unwrap_or_else(|e| e.into_inner());
        if map.len() > 256 {
            map.retain(|_, (at, _)| at.elapsed() < self.life);
        }
        map.insert(key.to_owned(), (Instant::now(), value));
    }

    pub fn forget(&self, key: &str) {
        self.map.lock().unwrap_or_else(|e| e.into_inner()).remove(key);
    }
}

/// The programs of the config of a repo that the safe mode turns off.
#[derive(Clone, Default)]
pub struct Programs {
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

// ---------------------------------------------------------------------------
// The runner
// ---------------------------------------------------------------------------

impl Git {
    fn base_env(&self, mode: Mode) -> Vec<(String, String)> {
        let home = self.home.to_string_lossy().into_owned();
        let mut env: Vec<(String, String)> = Vec::new();
        match mode {
            Mode::Safe => {
                env.push(("PATH".into(), PATH_SAFE.into()));
                env.push(("HOME".into(), home));
                for key in ["USER", "LOGNAME", "TMPDIR"] {
                    if let Ok(v) = std::env::var(key) {
                        env.push((key.into(), v));
                    }
                }
                for (k, v) in [
                    ("LC_ALL", "C"),
                    ("GIT_TERMINAL_PROMPT", "0"),
                    ("GIT_OPTIONAL_LOCKS", "0"),
                    ("GIT_NO_REPLACE_OBJECTS", "1"),
                    ("GIT_ATTR_NOSYSTEM", "1"),
                ] {
                    env.push((k.into(), v.into()));
                }
            }
            Mode::Full => {
                for (k, v) in std::env::vars() {
                    if !dropped_in_full(&k) && k != "HOME" && k != "PATH" {
                        env.push((k, v));
                    }
                }
                let path = std::env::var("PATH").unwrap_or_default();
                let path = if path.is_empty() { PATH_SAFE.to_owned() } else { format!("{path}:/opt/homebrew/bin:/usr/local/bin") };
                env.push(("PATH".into(), path));
                env.push(("HOME".into(), home));
                env.push(("GIT_TERMINAL_PROMPT".into(), "0".into()));
            }
        }
        env
    }

    /// Run git in a folder, with the options of a mode.
    pub async fn run(&self, root: &Path, args: &[String], opts: RunOpts) -> Result<GitRun> {
        let mode = if opts.network { Mode::Full } else { opts.mode };
        let mut argv: Vec<String> = Vec::new();
        let mut env = self.base_env(mode);
        match mode {
            Mode::Safe => {
                let off = self.program_overrides(root).await?;
                argv.extend(OVERRIDES.iter().map(|s| (*s).to_owned()));
                argv.extend(SAFE_EXTRA.iter().map(|s| (*s).to_owned()));
                argv.extend(off.args);
                env.extend(off.env);
            }
            Mode::Full => {
                argv.extend(FULL_EXTRA.iter().map(|s| (*s).to_owned()));
                if opts.network {
                    argv.extend(["-c".to_owned(), "protocol.ext.allow=never".to_owned()]);
                    env.push(("GIT_ALLOW_PROTOCOL".into(), ALLOWED_PROTOCOLS.into()));
                }
            }
        }
        if opts.literal {
            env.push(("GIT_LITERAL_PATHSPECS".into(), "1".into()));
        }
        argv.extend(args.iter().cloned());
        self.spawn(root, argv, env, opts).await
    }

    /// Run git with no mode: for reading the config and the version.
    pub(crate) async fn spawn(&self, root: &Path, argv: Vec<String>, env: Vec<(String, String)>, opts: RunOpts) -> Result<GitRun> {
        let began = Instant::now();
        let name = subcommand(&argv);
        let result = self.spawn_inner(root, argv, env, opts).await;
        // Only the name of the command and its end: no argument, no path, no output.
        match &result {
            Ok(r) => tracing::debug!(git = %name, code = r.code, ms = began.elapsed().as_millis() as u64, "git ended"),
            Err(e) => tracing::debug!(git = %name, error = e.code, ms = began.elapsed().as_millis() as u64, "git failed"),
        }
        result
    }

    async fn spawn_inner(&self, root: &Path, argv: Vec<String>, mut env: Vec<(String, String)>, opts: RunOpts) -> Result<GitRun> {
        env.extend(opts.env.iter().cloned());
        let mut cmd = Command::new(&self.bin);
        cmd.current_dir(root)
            .args(&argv)
            .env_clear()
            .envs(env)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        if opts.group {
            cmd.process_group(0);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| EngineError::unavailable(format!("git did not start: {e}")))?;
        let pid = child.id();

        if let Some(mut stdin) = child.stdin.take() {
            let input = opts.input.clone().unwrap_or_default();
            tokio::spawn(async move {
                // git can end before it reads its input: that is not an error here.
                let _ = stdin.write_all(&input).await;
                let _ = stdin.shutdown().await;
            });
        }

        let overflow = Arc::new(Notify::new());
        let out = Arc::new(Mutex::new(Capped::default()));
        let err = Arc::new(Mutex::new(Vec::<u8>::new()));
        let mut readers = Vec::new();
        if let Some(stdout) = child.stdout.take() {
            readers.push(tokio::spawn(read_capped(stdout, out.clone(), opts.max_bytes, opts.truncate, overflow.clone())));
        }
        if let Some(stderr) = child.stderr.take() {
            readers.push(tokio::spawn(read_stderr(stderr, err.clone(), opts.on_stderr.clone())));
        }

        enum End {
            Exited(std::io::Result<std::process::ExitStatus>),
            Timeout,
            Cancelled,
            Overflow,
        }
        let mut cancel = opts.cancel.clone();
        if cancel.as_ref().is_some_and(|c| *c.borrow()) {
            let _ = child.start_kill();
            return Err(EngineError::new("E_CANCELLED", "The git command stopped."));
        }
        let end = tokio::select! {
            status = child.wait() => End::Exited(status),
            () = tokio::time::sleep(opts.timeout) => End::Timeout,
            () = cancelled(&mut cancel) => End::Cancelled,
            () = overflow.notified() => End::Overflow,
        };
        let (exit, failed) = match end {
            End::Exited(status) => (Some(status), None),
            other => {
                let why = match other {
                    End::Timeout => Some(EngineError::timeout("git took too long.")),
                    End::Cancelled => Some(EngineError::new("E_CANCELLED", "The git command stopped.")),
                    _ => None,
                };
                stop_child(&mut child, pid, opts.group && why.is_some()).await;
                (None, why)
            }
        };
        // The pipes can stay open when a helper of git lives on: wait a little, then take what came.
        for r in &mut readers {
            if tokio::time::timeout(Duration::from_secs(3), &mut *r).await.is_err() {
                r.abort();
            }
        }
        if let Some(e) = failed {
            return Err(e);
        }
        let capped = std::mem::take(&mut *out.lock().unwrap_or_else(|e| e.into_inner()));
        if capped.exceeded {
            return Err(EngineError::limit("The git output is too large."));
        }
        let stderr_bytes = std::mem::take(&mut *err.lock().unwrap_or_else(|e| e.into_inner()));
        let stderr = String::from_utf8_lossy(&stderr_bytes).into_owned();
        let code = match exit {
            Some(Ok(status)) => status.code().unwrap_or(1),
            Some(Err(e)) => return Err(EngineError::internal(format!("git did not finish: {e}"))),
            None => 0,
        };
        Ok(GitRun { stdout: capped.data, stderr, code: if capped.truncated { 0 } else { code }, truncated: capped.truncated })
    }

    /// The `-c` options and the environment that turn off each program that the
    /// config names: the filters, the programs of the diff drivers (textconv,
    /// command) and the merge drivers. Without this, a name in `.git/config`
    /// (or in your own config) runs a program in the safe mode.
    ///
    /// A name goes to git twice: as "-c" (all versions of git) and as
    /// GIT_CONFIG_KEY_n (git 2.31 and later). The environment keeps the name and
    /// the value apart, so a name with "=" cannot escape. With an older git, a
    /// name that "-c" cannot carry stops the safe mode.
    pub(crate) async fn program_overrides(&self, root: &Path) -> Result<Programs> {
        let key = root.to_string_lossy().into_owned();
        if let Some(hit) = self.programs.get(&key) {
            return Ok(hit);
        }
        let mut argv: Vec<String> = OVERRIDES.iter().map(|s| (*s).to_owned()).collect();
        argv.extend(av![
            "config",
            "-z",
            "--get-regexp",
            r"^(filter|diff|merge)\..+\.(clean|smudge|process|required|textconv|command|driver)$"
        ]);
        let mut env = self.base_env(Mode::Safe);
        env.push(("GIT_LITERAL_PATHSPECS".into(), "1".into()));
        let r = self.spawn(root, argv, env, RunOpts::default().timeout_secs(10).max(256 * 1024)).await?;
        let mut keys: Vec<String> = Vec::new();
        for record in split_z(&r.stdout) {
            let name = record.split('\n').next().unwrap_or("");
            if !name.is_empty() && !keys.iter().any(|k| k == name) {
                keys.push(name.to_owned());
            }
        }
        // A filter has four keys: turn off all of them, also those that the config does not name.
        let mut more = Vec::new();
        for name in &keys {
            if let Some(rest) = name.strip_prefix("filter.") {
                for end in [".clean", ".smudge", ".process", ".required"] {
                    if let Some(sub) = rest.strip_suffix(end) {
                        for k in ["clean", "smudge", "process", "required"] {
                            more.push(format!("filter.{sub}.{k}"));
                        }
                    }
                }
            }
        }
        for k in more {
            if !keys.contains(&k) {
                keys.push(k);
            }
        }
        let mut args = Vec::new();
        let mut env_out = Vec::new();
        let mut unsafe_name = false;
        for (n, name) in keys.iter().enumerate() {
            // A merge driver that is off gives a conflict, never a quiet "ours".
            let value = if name.ends_with(".required") || (name.starts_with("merge.") && name.ends_with(".driver")) { "false" } else { "" };
            env_out.push((format!("GIT_CONFIG_KEY_{n}"), name.clone()));
            env_out.push((format!("GIT_CONFIG_VALUE_{n}"), value.to_owned()));
            if name.bytes().all(|b| (0x21..=0x7e).contains(&b)) && !name.contains('=') {
                args.push("-c".to_owned());
                args.push(format!("{name}={value}"));
            } else {
                unsafe_name = true;
            }
        }
        if !keys.is_empty() {
            env_out.push(("GIT_CONFIG_COUNT".into(), keys.len().to_string()));
        }
        if unsafe_name {
            let (major, minor) = self.version().await;
            if major < 2 || (major == 2 && minor < 31) {
                return Err(EngineError::denied(
                    "The git config of this repo names a filter or a driver with an unusual name, and this git is older than 2.31. Allow terminals for this repo, or use a terminal.",
                )
                .with_details(serde_json::json!({ "consent": "needed", "scope": "shell" })));
            }
        }
        let programs = Programs { args, env: env_out };
        self.programs.put(&key, programs.clone());
        Ok(programs)
    }

    /// The version of git, for example (2, 50).
    pub(crate) async fn version(&self) -> (u32, u32) {
        let mut env = self.base_env(Mode::Safe);
        env.push(("GIT_LITERAL_PATHSPECS".into(), "1".into()));
        let Ok(r) = self.spawn(&self.home, av!["--version"], env, RunOpts::default().timeout_secs(10)).await else {
            return (0, 0);
        };
        let text = r.out();
        let nums: Vec<u32> = text
            .split(|c: char| !c.is_ascii_digit())
            .filter(|s| !s.is_empty())
            .take(2)
            .filter_map(|s| s.parse().ok())
            .collect();
        (nums.first().copied().unwrap_or(0), nums.get(1).copied().unwrap_or(0))
    }
}

/// The name of the git command in a list of arguments ("status", "commit"): after the options of git.
fn subcommand(argv: &[String]) -> String {
    let mut it = argv.iter();
    while let Some(a) = it.next() {
        if a == "-c" {
            it.next();
        } else if !a.starts_with('-') {
            return a.clone();
        }
    }
    String::new()
}

/// The parts of an output with "\0" between them.
pub fn split_z(bytes: &[u8]) -> Vec<String> {
    let mut parts: Vec<String> = bytes.split(|b| *b == 0).map(|p| String::from_utf8_lossy(p).into_owned()).collect();
    if parts.last().is_some_and(String::is_empty) {
        parts.pop();
    }
    parts
}

#[derive(Default)]
struct Capped {
    data: Vec<u8>,
    truncated: bool,
    exceeded: bool,
}

async fn cancelled(cancel: &mut Option<watch::Receiver<bool>>) {
    match cancel {
        Some(rx) => loop {
            if *rx.borrow() {
                return;
            }
            if rx.changed().await.is_err() {
                std::future::pending::<()>().await;
            }
        },
        None => std::future::pending::<()>().await,
    }
}

async fn read_capped(mut r: impl AsyncRead + Unpin, out: Arc<Mutex<Capped>>, max: usize, truncate: bool, overflow: Arc<Notify>) {
    let mut buf = vec![0u8; 64 * 1024];
    loop {
        let n = match r.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        let mut cap = out.lock().unwrap_or_else(|e| e.into_inner());
        if cap.data.len() + n > max {
            if truncate {
                let room = max - cap.data.len();
                cap.data.extend_from_slice(&buf[..room]);
                cap.truncated = true;
            } else {
                cap.exceeded = true;
            }
            drop(cap);
            overflow.notify_one();
            return;
        }
        cap.data.extend_from_slice(&buf[..n]);
    }
}

async fn read_stderr(mut r: impl AsyncRead + Unpin, out: Arc<Mutex<Vec<u8>>>, listener: Option<StderrFn>) {
    let mut buf = vec![0u8; 16 * 1024];
    let mut chunker = Utf8Stream::default();
    loop {
        let n = match r.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => n,
        };
        {
            let mut all = out.lock().unwrap_or_else(|e| e.into_inner());
            all.extend_from_slice(&buf[..n]);
            let len = all.len();
            if len > 20_000 {
                all.drain(..len - 20_000);
            }
        }
        if let Some(f) = &listener {
            let text = chunker.push(&buf[..n]);
            if !text.is_empty() {
                f(&text);
            }
        }
    }
}

/// Text from bytes that come in parts: a character can be cut in two.
#[derive(Default)]
pub struct Utf8Stream {
    pending: Vec<u8>,
}

impl Utf8Stream {
    pub fn push(&mut self, bytes: &[u8]) -> String {
        self.pending.extend_from_slice(bytes);
        let mut out = String::new();
        loop {
            match std::str::from_utf8(&self.pending) {
                Ok(s) => {
                    out.push_str(s);
                    self.pending.clear();
                    return out;
                }
                Err(e) => {
                    let valid = e.valid_up_to();
                    out.push_str(&String::from_utf8_lossy(&self.pending[..valid]));
                    match e.error_len() {
                        // The end of the bytes is the start of a character: wait for the rest.
                        None => {
                            self.pending.drain(..valid);
                            return out;
                        }
                        Some(len) => {
                            out.push('\u{fffd}');
                            self.pending.drain(..valid + len);
                        }
                    }
                }
            }
        }
    }
}

/// Stop a child: a group gets SIGTERM, then SIGKILL after 5 seconds; a lone
/// child gets SIGKILL.
async fn stop_child(child: &mut tokio::process::Child, pid: Option<u32>, group: bool) {
    match (group, pid) {
        (true, Some(pid)) => {
            signal_group(pid, "TERM").await;
            if tokio::time::timeout(Duration::from_secs(5), child.wait()).await.is_err() {
                signal_group(pid, "KILL").await;
                let _ = child.start_kill();
                let _ = child.wait().await;
            } else {
                // git ended: its helpers get the end of the group too.
                signal_group(pid, "KILL").await;
            }
        }
        _ => {
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
    }
}

/// Send a signal to the process group of a child that made its own group.
async fn signal_group(pid: u32, signal: &str) {
    let _ = Command::new("/bin/kill")
        .args([format!("-{signal}"), "--".to_owned(), format!("-{pid}")])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
        .await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_passwords_of_addresses() {
        assert_eq!(mask("fatal: https://me:tok3n@github.com/a.git not found"), "fatal: https://…@github.com/a.git not found");
        assert_eq!(mask("no address here"), "no address here");
    }

    #[test]
    fn utf8_in_parts() {
        let bytes = "é–ü".as_bytes();
        let mut s = Utf8Stream::default();
        let mut text = String::new();
        for b in bytes {
            text.push_str(&s.push(&[*b]));
        }
        assert_eq!(text, "é–ü");
        assert_eq!(Utf8Stream::default().push(&[b'a', 0xff, b'b']), "a\u{fffd}b");
    }

    #[test]
    fn the_full_mode_gives_git_none_of_the_names_that_steer_it() {
        for name in ["GIT_DIR", "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "GIT_EXEC_PATH", "RUMI_X", "ENIGMA_DATA", "NODE_OPTIONS", "DYLD_INSERT_LIBRARIES", "LD_PRELOAD"] {
            assert!(dropped_in_full(name), "{name}");
        }
        for name in ["SSH_AUTH_SOCK", "LANG", "TERM", "USER"] {
            assert!(!dropped_in_full(name), "{name}");
        }
        assert_eq!(subcommand(&av!["-c", "a=b", "--no-pager", "status", "-z"]), "status");
    }

    #[test]
    fn split_z_drops_the_last_empty_part() {
        assert_eq!(split_z(b"a\0b\0"), vec!["a", "b"]);
        assert!(split_z(b"").is_empty());
    }
}
