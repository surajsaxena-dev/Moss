//! Small helpers that every part of this module shares: ids, shell words, where the
//! programs of a developer are.

use enigma_core::repos::valid_id;
use enigma_core::{EngineError, Result};
use std::path::{Path, PathBuf};

/// A project id looks like "r_ab12cd34ef". A bad one fails before anything else.
pub fn check_repo_id(id: &str) -> Result<()> {
    if valid_id(id) { Ok(()) } else { Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\".")) }
}

/// A name that can be an argument of a tool: it does not start with "-", so a tool cannot read it as
/// an option (a script named "--version", for example). It has no control character either.
pub fn is_arg_name(name: &str) -> bool {
    !name.is_empty() && name.chars().count() <= 120 && !name.starts_with('-') && !name.chars().any(char::is_control)
}

/// True for a text with no control character.
pub fn plain(text: &str) -> bool {
    !text.chars().any(char::is_control)
}

/// A word in single quotes for the shell, when it needs them (as `shellWord` of Rumi).
pub fn shell_word(word: &str) -> String {
    let safe = !word.is_empty()
        && word.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b':' | b'.' | b'/' | b'@' | b'=' | b'+' | b'-'));
    if safe { word.to_owned() } else { format!("'{}'", word.replace('\'', "'\\''")) }
}

/// "a/b" from "a" and "b"; "b" from "" and "b".
pub fn join(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

/// The folders to search for a program: the PATH of Enigma, and the usual places.
pub fn search_path(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).filter(|d| d.is_absolute()).collect())
        .unwrap_or_default();
    for extra in [
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
        home.join(".cargo/bin"),
        home.join("go/bin"),
        home.join(".local/bin"),
        PathBuf::from("/usr/bin"),
    ] {
        if !dirs.contains(&extra) {
            dirs.push(extra);
        }
    }
    dirs
}

pub fn runs(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    std::fs::metadata(path).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

pub fn find_program(program: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter().map(|d| d.join(program)).find(|p| runs(p))
}

/// The shell of your user, for the commands of a project (`-l -c`): the SHELL of Enigma when it is
/// in /etc/shells, else zsh, else sh.
pub fn login_shell() -> String {
    login_shell_from(std::env::var("SHELL").ok().as_deref(), std::fs::read_to_string("/etc/shells").ok().as_deref())
}

pub fn login_shell_from(env_shell: Option<&str>, etc_shells: Option<&str>) -> String {
    let known = |file: &str| match etc_shells {
        Some(text) => text.lines().map(str::trim).any(|l| l == file),
        None => true,
    };
    if let Some(shell) = env_shell
        && Path::new(shell).is_absolute()
        && runs(Path::new(shell))
        && known(shell)
    {
        return shell.to_owned();
    }
    if runs(Path::new("/bin/zsh")) { "/bin/zsh".to_owned() } else { "/bin/sh".to_owned() }
}

/// Text with no ANSI escape codes.
pub fn strip_ansi(text: &str) -> String {
    use std::sync::OnceLock;
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    // CSI sequences, and OSC sequences that end with BEL or ST.
    let re = RE.get_or_init(|| {
        regex::Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)").expect("a fixed pattern")
    });
    re.replace_all(text, "").into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shell_words() {
        assert_eq!(shell_word("build"), "build");
        assert_eq!(shell_word("test:unit"), "test:unit");
        assert_eq!(shell_word("a b"), "'a b'");
        assert_eq!(shell_word("it's"), "'it'\\''s'");
        assert_eq!(shell_word("$(x)"), "'$(x)'");
        assert_eq!(shell_word(""), "''");
    }

    #[test]
    fn arg_names() {
        assert!(is_arg_name("build"));
        assert!(!is_arg_name("--version"));
        assert!(!is_arg_name("-v"));
        assert!(!is_arg_name(""));
        assert!(!is_arg_name("a\nb"));
        assert!(!is_arg_name(&"x".repeat(121)));
    }

    #[test]
    fn repo_ids() {
        assert!(check_repo_id("r_ab12cd34ef").is_ok());
        for bad in ["", "ab12cd34ef", "r_AB12CD34EF", "r_x", "../r_ab12cd34ef"] {
            assert_eq!(check_repo_id(bad).unwrap_err().code, "E_INVALID", "{bad}");
        }
    }

    #[test]
    fn the_login_shell_is_in_etc_shells() {
        assert_eq!(login_shell_from(Some("/bin/sh"), Some("# shells\n/bin/sh\n/bin/zsh\n")), "/bin/sh");
        // A shell that is not in the list is not used.
        let other = login_shell_from(Some("/bin/bash"), Some("/bin/sh\n/bin/zsh\n"));
        assert_ne!(other, "/bin/bash");
        // A relative path is not used.
        assert_ne!(login_shell_from(Some("sh"), None), "sh");
    }

    #[test]
    fn ansi() {
        assert_eq!(strip_ansi("\u{1b}[31mred\u{1b}[0m ok"), "red ok");
        assert_eq!(strip_ansi("\u{1b}]0;title\u{7}text"), "text");
    }
}
