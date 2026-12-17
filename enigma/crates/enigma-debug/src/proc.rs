//! Processes of a run: where the programs of this computer are, the clean environment of a
//! run, a child in its own process group, and its end.
//!
//! A run starts with an argument list, never through a shell string. The child gets a clean
//! environment (no secret of Enigma) and its own process group, so a stop reaches the programs
//! that it started too.

use crate::types::Language;
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tokio::process::{ChildStderr, ChildStdin, ChildStdout, Command};
use tokio::sync::watch;

/// The folders where the programs of a developer are: the PATH of Enigma, and the usual places.
pub fn search_path(user_home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).filter(|d| !d.as_os_str().is_empty()).collect())
        .unwrap_or_default();
    for extra in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        user_home.join(".cargo").join("bin"),
        user_home.join("go").join("bin"),
        user_home.join(".local").join("bin"),
        PathBuf::from("/usr/bin"),
    ] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs
}

pub fn find_program(program: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    for dir in dirs {
        let full = dir.join(program);
        if let Ok(meta) = std::fs::metadata(&full)
            && meta.is_file() && meta.permissions().mode() & 0o111 != 0 {
                return Some(full);
            }
    }
    None
}

/// The `bin` folder of the JDK of this computer: `JAVA_HOME`, else the answer of
/// `/usr/libexec/java_home` (macOS). Found once.
pub fn jdk_bin() -> Option<PathBuf> {
    static BIN: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    BIN.get_or_init(|| {
        let from_env = std::env::var_os("JAVA_HOME").map(PathBuf::from).filter(|p| p.join("bin").is_dir());
        let home = from_env.or_else(|| {
            let out = std::process::Command::new("/usr/libexec/java_home").stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
            let text = String::from_utf8_lossy(&out.stdout).trim().to_owned();
            (out.status.success() && !text.is_empty()).then(|| PathBuf::from(text)).filter(|p| p.join("bin").is_dir())
        });
        home.map(|h| h.join("bin"))
    })
    .clone()
}

/// A program of the JDK (java, javac, jfr): from the JDK of this computer, else from the folders.
pub fn find_jdk_program(program: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    if let Some(bin) = jdk_bin()
        && let Some(p) = find_program(program, &[bin]) {
            return Some(p);
        }
    find_program(program, dirs)
}

/// The environment of a run: no secret of Enigma, no inspector, no download.
pub fn clean_env(user_home: &Path, language: Option<Language>) -> BTreeMap<String, String> {
    let mut env = BTreeMap::new();
    let dirs: Vec<String> = search_path(user_home).iter().map(|d| d.to_string_lossy().into_owned()).collect();
    env.insert("PATH".to_owned(), dirs.join(":"));
    env.insert("HOME".to_owned(), user_home.to_string_lossy().into_owned());
    env.insert("LANG".to_owned(), std::env::var("LANG").unwrap_or_else(|_| "en_US.UTF-8".to_owned()));
    env.insert("TMPDIR".to_owned(), std::env::var("TMPDIR").unwrap_or_else(|_| "/tmp".to_owned()));
    env.insert("USER".to_owned(), std::env::var("USER").unwrap_or_default());
    env.insert("LOGNAME".to_owned(), std::env::var("LOGNAME").unwrap_or_default());
    env.insert("TERM".to_owned(), "xterm-256color".to_owned());
    // Colors in the output of most programs, as in a terminal.
    env.insert("FORCE_COLOR".to_owned(), "1".to_owned());
    for (k, v) in std::env::vars() {
        if v.is_empty() {
            continue;
        }
        if k.starts_with("LC_") || k == "PYTHONUSERBASE" || k == "JAVA_HOME" || k == "GOPATH" {
            env.insert(k, v);
        }
    }
    match language {
        Some(Language::Python) => {
            env.insert("PYTHONUNBUFFERED".to_owned(), "1".to_owned());
        }
        Some(Language::Go) => {
            // Go never downloads a toolchain or a module for a run.
            env.insert("GOTOOLCHAIN".to_owned(), "local".to_owned());
            env.insert("GOPROXY".to_owned(), "off".to_owned());
        }
        _ => {}
    }
    env
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Exit {
    pub code: Option<i32>,
    pub signal: Option<i32>,
}

impl Exit {
    /// "Stopped by SIGTERM" for a signal, else None.
    pub fn signal_text(&self) -> Option<String> {
        self.signal.map(|s| format!("Stopped by {}", signal_name(s)))
    }
}

pub fn signal_name(s: i32) -> String {
    match s {
        libc::SIGHUP => "SIGHUP".into(),
        libc::SIGINT => "SIGINT".into(),
        libc::SIGQUIT => "SIGQUIT".into(),
        libc::SIGABRT => "SIGABRT".into(),
        libc::SIGKILL => "SIGKILL".into(),
        libc::SIGSEGV => "SIGSEGV".into(),
        libc::SIGPIPE => "SIGPIPE".into(),
        libc::SIGTERM => "SIGTERM".into(),
        other => format!("signal {other}"),
    }
}

/// A child process that runs in its own process group.
pub struct Spawned {
    pub pid: u32,
    pub stdin: Option<ChildStdin>,
    pub stdout: Option<ChildStdout>,
    pub stderr: Option<ChildStderr>,
    pub exit: watch::Receiver<Option<Exit>>,
}

/// Start a program. `cmd` has its program, arguments, folder and environment (`clear_env` is
/// set here), and its streams are piped unless `cmd` has set them.
pub fn spawn(mut cmd: Command, piped_stdin: bool) -> std::io::Result<Spawned> {
    cmd.stdin(if piped_stdin { Stdio::piped() } else { Stdio::null() });
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    cmd.process_group(0);
    cmd.kill_on_drop(true);
    let mut child = cmd.spawn()?;
    let pid = child.id().unwrap_or(0);
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let (tx, rx) = watch::channel(None);
    tokio::spawn(async move {
        use std::os::unix::process::ExitStatusExt;
        let exit = match child.wait().await {
            Ok(status) => Exit { code: status.code(), signal: status.signal() },
            Err(_) => Exit { code: None, signal: None },
        };
        let _ = tx.send(Some(exit));
    });
    Ok(Spawned { pid, stdin, stdout, stderr, exit: rx })
}

/// A command with a clean environment.
pub fn command(program: &Path, args: &[String], cwd: &Path, env: &BTreeMap<String, String>) -> Command {
    let mut cmd = Command::new(program);
    cmd.args(args).current_dir(cwd).env_clear().envs(env);
    cmd
}

/// Send a signal to the process group of a program, or to the program alone.
pub fn kill_group(pid: u32, signal: i32) {
    if pid == 0 {
        return;
    }
    let Ok(p) = i32::try_from(pid) else { return };
    // SAFETY: kill(2) takes plain integers and has no memory effects.
    unsafe {
        if libc::kill(-p, signal) != 0 {
            libc::kill(p, signal);
        }
    }
}

/// Wait until the child ended, at most `limit`. True when it ended.
pub async fn wait_exit(exit: &mut watch::Receiver<Option<Exit>>, limit: Duration) -> bool {
    if exit.borrow().is_some() {
        return true;
    }
    let wait = async {
        loop {
            if exit.changed().await.is_err() {
                return;
            }
            if exit.borrow().is_some() {
                return;
            }
        }
    };
    let _ = tokio::time::timeout(limit, wait).await;
    exit.borrow().is_some()
}

/// Stop a program and its group: SIGTERM, then SIGKILL after `grace`. It never fails.
pub async fn terminate(pid: u32, exit: &mut watch::Receiver<Option<Exit>>, grace: Duration) {
    if exit.borrow().is_none() {
        kill_group(pid, libc::SIGTERM);
        if !wait_exit(exit, grace).await {
            kill_group(pid, libc::SIGKILL);
            wait_exit(exit, Duration::from_secs(2)).await;
        }
    }
    // The programs that the program started go with it.
    kill_group(pid, libc::SIGKILL);
}

/// Read a stream in chunks and give each one (as lossy text, never cutting a character) to `f`.
/// Gives the task that ends when the stream ends.
pub fn read_text<R>(mut reader: R, mut f: impl FnMut(String) + Send + 'static) -> tokio::task::JoinHandle<()>
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    use tokio::io::AsyncReadExt;
    tokio::spawn(async move {
        let mut buf = vec![0u8; 16 * 1024];
        let mut carry: Vec<u8> = Vec::new();
        loop {
            match reader.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    carry.extend_from_slice(&buf[..n]);
                    let valid = utf8_valid_prefix(&carry);
                    if valid > 0 {
                        let text = String::from_utf8_lossy(&carry[..valid]).into_owned();
                        carry.drain(..valid);
                        f(text);
                    }
                    // A broken sequence that cannot grow into a character: show it as �.
                    if carry.len() >= 4 {
                        let text = String::from_utf8_lossy(&carry).into_owned();
                        carry.clear();
                        f(text);
                    }
                }
            }
        }
        if !carry.is_empty() {
            f(String::from_utf8_lossy(&carry).into_owned());
        }
    })
}

/// The length of the start of `bytes` that does not end inside a character.
fn utf8_valid_prefix(bytes: &[u8]) -> usize {
    match std::str::from_utf8(bytes) {
        Ok(_) => bytes.len(),
        Err(e) => {
            if e.error_len().is_none() {
                e.valid_up_to()
            } else {
                // An invalid byte in the middle: take all, lossy.
                bytes.len()
            }
        }
    }
}

/// Wait for the ends of reader tasks, at most `limit` in all.
pub async fn join_all(tasks: Vec<tokio::task::JoinHandle<()>>, limit: Duration) {
    let all = async {
        for t in tasks {
            let _ = t.await;
        }
    };
    let _ = tokio::time::timeout(limit, all).await;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn env_is_clean() {
        let env = clean_env(Path::new("/Users/x"), Some(Language::Go));
        assert_eq!(env.get("GOPROXY").map(String::as_str), Some("off"));
        assert!(env.get("PATH").is_some_and(|p| p.contains("/opt/homebrew/bin")));
        assert!(!env.contains_key("NODE_OPTIONS"));
        assert!(!env.contains_key("AWS_SECRET_ACCESS_KEY"));
    }

    #[test]
    fn utf8_prefix() {
        let s = "é".as_bytes();
        assert_eq!(utf8_valid_prefix(&s[..1]), 0);
        assert_eq!(utf8_valid_prefix(s), 2);
        assert_eq!(utf8_valid_prefix(b"ab\xffcd"), 5);
    }

    #[tokio::test]
    async fn runs_and_stops_a_group() {
        let sh = Path::new("/bin/sh");
        let env = clean_env(Path::new("/tmp"), None);
        let cmd = command(sh, &["-c".into(), "echo hi; sleep 30".into()], Path::new("/tmp"), &env);
        let mut p = spawn(cmd, false).unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
        let s2 = seen.clone();
        let r = read_text(p.stdout.take().unwrap(), move |t| s2.lock().unwrap().push_str(&t));
        tokio::time::sleep(Duration::from_millis(300)).await;
        terminate(p.pid, &mut p.exit, Duration::from_secs(2)).await;
        join_all(vec![r], Duration::from_secs(1)).await;
        assert!(p.exit.borrow().is_some());
        assert_eq!(seen.lock().unwrap().trim(), "hi");
    }
}
