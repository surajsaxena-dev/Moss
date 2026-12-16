//! The PATH of your login shell.
//!
//! An app that starts from the Finder or the Dock gets only a short PATH from
//! macOS. Your shell adds the folders of your tools (Homebrew, pyenv, nvm and
//! others). The terminals, the tasks, git, the language servers and the
//! debuggers of Enigma need them to find their programs. So Moss asks your
//! login shell for its PATH one time, at the start, before the engine is
//! built. When the shell does not answer in a few seconds, Moss keeps the
//! PATH that it has, and adds the folders of Homebrew.
//!
//! The log says that it happened and how long it took. It never holds the PATH.

use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

const MARK: &str = "__MOSS_PATH__";
/// How long the shell has to answer.
pub const TIMEOUT: Duration = Duration::from_secs(5);
/// The folders of the tools of a Mac, when the shell gives nothing.
pub const FALLBACK: &str = "/opt/homebrew/bin:/usr/local/bin";
/// The shell says its PATH in far less than this. A shell that talks more is not asked more.
const MAX_OUTPUT: usize = 1024 * 1024;

/// The PATH between the two marks in the output of the shell, or None.
pub fn path_from_output(output: &str) -> Option<String> {
    let start = output.find(MARK)?;
    let after = start + MARK.len();
    let end = after + output[after..].find(MARK)?;
    let path = output[after..end].trim();
    path.contains('/').then(|| path.to_owned())
}

/// Join two PATH values: the first one first, with no folder twice. Only absolute folders
/// stay: a relative folder (".", "bin" or an empty part) would find a tool in the current
/// folder of a command, for example in a project.
pub fn join_paths(first: Option<&str>, second: Option<&str>) -> String {
    let mut out: Vec<&str> = Vec::new();
    for dir in first.unwrap_or("").split(':').chain(second.unwrap_or("").split(':')) {
        if dir.starts_with('/') && !out.contains(&dir) {
            out.push(dir);
        }
    }
    out.join(":")
}

/// Ask the login shell for its PATH. None when the shell is not an absolute path, fails, or
/// does not answer in `timeout`.
pub fn login_path(shell: &str, timeout: Duration) -> Option<String> {
    if !shell.starts_with('/') {
        return None;
    }
    let mut child = Command::new(shell)
        .args(["-ilc", &format!("printf '%s%s%s' '{MARK}' \"$PATH\" '{MARK}'")])
        // A shell setup can check this to do less work for Moss.
        .env("MOSS_RESOLVING_ENVIRONMENT", "1")
        // No input: a setup that asks a question gets the end of the input at once.
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let (tx, rx) = mpsc::channel();
    // The reader stops at the second mark, so a setup that leaves a program running with the
    // output of the shell cannot keep Moss waiting for the end of the output.
    std::thread::spawn(move || {
        let mut seen = Vec::new();
        let mut chunk = [0u8; 4096];
        let found = loop {
            match stdout.read(&mut chunk) {
                Ok(0) | Err(_) => break None,
                Ok(n) => {
                    seen.extend_from_slice(&chunk[..n]);
                    if let Some(path) = path_from_output(&String::from_utf8_lossy(&seen)) {
                        break Some(path);
                    }
                    if seen.len() > MAX_OUTPUT {
                        break None;
                    }
                }
            }
        };
        let _ = tx.send(found);
    });
    let found = rx.recv_timeout(timeout).ok().flatten();
    // The shell has said what it had to say, or it is too slow: it ends here.
    let _ = child.kill();
    let _ = child.wait();
    found
}

/// What happened, for the log.
#[derive(Debug, PartialEq, Eq)]
pub enum Source {
    LoginShell,
    Fallback,
}

/// The PATH for Moss and where it came from. Pure: it reads nothing from the process.
pub fn resolve(shell: Option<&str>, inherited: Option<&str>, timeout: Duration) -> (String, Source) {
    match login_path(shell.unwrap_or("/bin/zsh"), timeout) {
        Some(login) => (join_paths(Some(&login), inherited), Source::LoginShell),
        None => (join_paths(inherited, Some(FALLBACK)), Source::Fallback),
    }
}

/// Set the PATH of the process (the terminals and the tools of Enigma inherit it). It must run
/// at the start, before the app starts other threads. The log gets how it went, never the PATH.
pub fn apply() {
    let started = Instant::now();
    let shell = std::env::var("SHELL").ok();
    let inherited = std::env::var("PATH").ok();
    let (path, source) = resolve(shell.as_deref(), inherited.as_deref(), TIMEOUT);
    // SAFETY: the app is at the start of `run`: it has no thread that reads the environment yet.
    unsafe { std::env::set_var("PATH", &path) };
    let ms = started.elapsed().as_millis() as u64;
    match source {
        Source::LoginShell => tracing::info!(ms, "the PATH comes from the login shell"),
        Source::Fallback => tracing::warn!(ms, "the login shell gave no PATH: Moss uses its own PATH and the folders of Homebrew"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;

    fn shell(dir: &Path, name: &str, body: &str) -> String {
        let file = dir.join(name);
        std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
        file.to_string_lossy().into_owned()
    }

    #[test]
    fn the_path_is_between_the_marks() {
        assert_eq!(path_from_output("__MOSS_PATH__/a:/b__MOSS_PATH__").as_deref(), Some("/a:/b"));
        // A banner or a warning of the shell setup around it does not matter.
        assert_eq!(path_from_output("Welcome\n__MOSS_PATH__ /a:/b \n__MOSS_PATH__ bye").as_deref(), Some("/a:/b"));
        assert_eq!(path_from_output("__MOSS_PATH__/a"), None);
        assert_eq!(path_from_output("no marks"), None);
        assert_eq!(path_from_output("__MOSS_PATH____MOSS_PATH__"), None);
        assert_eq!(path_from_output("__MOSS_PATH__nothing__MOSS_PATH__"), None);
    }

    #[test]
    fn join_keeps_order_drops_twins_and_relative_folders() {
        assert_eq!(join_paths(Some("/b:/a"), Some("/a:/c")), "/b:/a:/c");
        assert_eq!(join_paths(Some("/a:.:bin::/b"), Some("../x:/b")), "/a:/b");
        assert_eq!(join_paths(None, Some("/x")), "/x");
        assert_eq!(join_paths(Some(""), None), "");
    }

    #[test]
    fn asks_a_shell_and_reads_its_path() {
        let dir = tempfile::tempdir().unwrap();
        // The shell gets "-ilc <script>" and the variable of Moss.
        let sh = shell(
            dir.path(),
            "ok",
            "echo banner; [ \"$1\" = -ilc ] && [ \"$MOSS_RESOLVING_ENVIRONMENT\" = 1 ] && printf '__MOSS_PATH__/opt/tools/bin:/usr/bin__MOSS_PATH__'",
        );
        assert_eq!(login_path(&sh, Duration::from_secs(5)).as_deref(), Some("/opt/tools/bin:/usr/bin"));
    }

    #[test]
    fn a_shell_that_fails_or_is_not_there_gives_none() {
        let dir = tempfile::tempdir().unwrap();
        let broken = shell(dir.path(), "broken", "echo oops >&2; exit 1");
        assert_eq!(login_path(&broken, Duration::from_secs(5)), None);
        assert_eq!(login_path("/no/such/shell", Duration::from_secs(5)), None);
        // A shell that is not an absolute path never runs.
        assert_eq!(login_path("zsh", Duration::from_secs(5)), None);
        assert_eq!(login_path("", Duration::from_secs(5)), None);
    }

    #[test]
    fn a_slow_shell_gives_none_at_the_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let slow = shell(dir.path(), "slow", "sleep 5; printf '__MOSS_PATH__/late__MOSS_PATH__'");
        let started = Instant::now();
        assert_eq!(login_path(&slow, Duration::from_millis(300)), None);
        assert!(started.elapsed() < Duration::from_secs(5), "waited {:?}", started.elapsed());
    }

    #[test]
    fn a_program_left_running_by_the_setup_does_not_keep_moss_waiting() {
        let dir = tempfile::tempdir().unwrap();
        // A background program keeps the output of the shell open for 30 seconds.
        let sh = shell(dir.path(), "daemon", "sleep 5 &\nprintf '__MOSS_PATH__/opt/x/bin__MOSS_PATH__'");
        let started = Instant::now();
        assert_eq!(login_path(&sh, Duration::from_secs(10)).as_deref(), Some("/opt/x/bin"));
        assert!(started.elapsed() < Duration::from_secs(5), "waited {:?}", started.elapsed());
    }

    #[test]
    fn resolve_puts_the_login_path_first_or_falls_back() {
        let dir = tempfile::tempdir().unwrap();
        let sh = shell(dir.path(), "ok", "printf '__MOSS_PATH__/opt/homebrew/bin:/usr/bin:/home/me/.nvm/bin__MOSS_PATH__'");
        let (path, source) = resolve(Some(&sh), Some("/usr/bin:/bin:."), Duration::from_secs(5));
        assert_eq!((path.as_str(), source), ("/opt/homebrew/bin:/usr/bin:/home/me/.nvm/bin:/bin", Source::LoginShell));

        let (path, source) = resolve(Some("/no/such/shell"), Some("/usr/bin:/bin:/usr/local/bin"), Duration::from_secs(1));
        assert_eq!((path.as_str(), source), ("/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin", Source::Fallback));

        let (path, source) = resolve(Some("/no/such/shell"), None, Duration::from_secs(1));
        assert_eq!((path.as_str(), source), (FALLBACK, Source::Fallback));
    }
}
