//! What a shell starts with: which shell, which environment, which arguments.
//!
//! - The environment is a clean list. Only these variables of Enigma pass
//!   (`PASS`, and every `LC_*`); no other variable of Enigma reaches a shell.
//! - zsh and bash get the shell integration (the marks for Moss) from files in
//!   the data folder of Enigma. The files in your home folder do not change:
//!   zsh reads its files from a folder of Enigma, whose files read yours first,
//!   and bash starts from a file of Enigma that reads yours first.

use enigma_core::store::{make_private_dir, write_atomic};
use enigma_core::{EngineError, Result};
use portable_pty::CommandBuilder;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::ffi::{OsStr, OsString};
use std::path::{Path, PathBuf};

/// The variables of Enigma that a shell gets, as in Rumi. No other one passes, except `LC_*`.
pub const PASS: &[&str] = &[
    "HOME",
    "USER",
    "LOGNAME",
    "PATH",
    "LANG",
    "TMPDIR",
    "SSH_AUTH_SOCK",
    "__CF_USER_TEXT_ENCODING",
    "EDITOR",
    "VISUAL",
    "XDG_RUNTIME_DIR",
];

/// The shell of a terminal: the shell of your user, or one of three that macOS has.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ShellChoice {
    Default,
    Zsh,
    Bash,
    Sh,
}

/// The shells in /etc/shells. None when the list cannot be read.
fn known_shells() -> Option<Vec<String>> {
    let text = std::fs::read_to_string("/etc/shells").ok()?;
    Some(text.lines().map(str::trim).filter(|l| l.starts_with('/')).map(str::to_owned).collect())
}

fn usable(file: &str) -> bool {
    Path::new(file).is_absolute() && Path::new(file).exists()
}

/// The file of the shell. `env_shell` is the SHELL of Enigma (your login shell).
/// A shell that is not in /etc/shells does not start.
pub fn resolve_shell(choice: ShellChoice, env_shell: Option<&str>) -> Result<String> {
    let file = match choice {
        ShellChoice::Zsh => "/bin/zsh".to_owned(),
        ShellChoice::Bash => "/bin/bash".to_owned(),
        ShellChoice::Sh => "/bin/sh".to_owned(),
        ShellChoice::Default => match env_shell.filter(|s| usable(s)) {
            Some(s) => s.to_owned(),
            // The login shell in the user database.
            None => CommandBuilder::new_default_prog().get_shell(),
        },
    };
    let file = if usable(&file) {
        file
    } else if Path::new("/bin/zsh").exists() {
        "/bin/zsh".to_owned()
    } else {
        "/bin/sh".to_owned()
    };
    if let Some(known) = known_shells()
        && !known.contains(&file)
    {
        return Err(EngineError::invalid(format!("The shell \"{file}\" is not in /etc/shells.")));
    }
    Ok(file)
}

/// The environment of a shell, from the variables of Enigma (`source`).
pub fn clean_env(
    source: impl Iterator<Item = (OsString, OsString)>,
    home: &Path,
    shell_file: &str,
    truecolor: bool,
    version: &str,
) -> Vec<(OsString, OsString)> {
    let mut env: BTreeMap<OsString, OsString> = BTreeMap::new();
    for (key, value) in source {
        let Some(name) = key.to_str() else { continue };
        if PASS.contains(&name) || name.starts_with("LC_") {
            env.insert(key, value);
        }
    }
    let mut set = |k: &str, v: &OsStr| {
        env.insert(OsString::from(k), v.to_owned());
    };
    set("SHELL", OsStr::new(shell_file));
    set("HOME", home.as_os_str());
    for (key, fallback) in [("LANG", "en_US.UTF-8"), ("PATH", "/usr/bin:/bin:/usr/sbin:/sbin")] {
        if !env.contains_key(OsStr::new(key)) {
            env.insert(OsString::from(key), OsString::from(fallback));
        }
    }
    env.insert("TERM".into(), "xterm-256color".into());
    if truecolor {
        env.insert("COLORTERM".into(), "truecolor".into());
    }
    env.insert("TERM_PROGRAM".into(), "Moss".into());
    env.insert("TERM_PROGRAM_VERSION".into(), version.into());
    env.into_iter().collect()
}

/// The arguments of the shell, and the shell integration that it needs.
pub struct Plan {
    pub args: Vec<String>,
    pub extra_env: Vec<(OsString, OsString)>,
}

/// How to start `shell_name` (the name of the file, "zsh") as a login shell.
/// `shells` is the folder with the integration files, from `write_shell_files`.
/// `user_zdotdir` is the ZDOTDIR of Enigma: the folder of the zsh files of your user.
pub fn plan(shell_name: &str, shells: Option<&Path>, user_zdotdir: Option<OsString>) -> Plan {
    match (shell_name, shells) {
        ("zsh", Some(dir)) => Plan {
            args: vec!["-l".into()],
            extra_env: vec![
                ("ZDOTDIR".into(), dir.join("zsh").into_os_string()),
                ("MOSS_USER_ZDOTDIR".into(), user_zdotdir.unwrap_or_default()),
            ],
        },
        ("bash", Some(dir)) => Plan {
            args: vec!["--init-file".into(), dir.join("bash").join("moss.bash").to_string_lossy().into_owned(), "-i".into()],
            extra_env: Vec::new(),
        },
        _ => Plan { args: vec!["-l".into()], extra_env: Vec::new() },
    }
}

/// The integration files: (path in the folder, text, is a dot file).
const SHELL_FILES: &[(&str, &str)] = &[
    ("zsh/.zshenv", include_str!("shell/zsh/.zshenv")),
    ("zsh/.zprofile", include_str!("shell/zsh/.zprofile")),
    ("zsh/.zshrc", include_str!("shell/zsh/.zshrc")),
    ("zsh/.zlogin", include_str!("shell/zsh/.zlogin")),
    ("zsh/moss.zsh", include_str!("shell/zsh/moss.zsh")),
    ("bash/moss.bash", include_str!("shell/bash/moss.bash")),
];

/// Write the integration files into `<data folder>/runtime/shell`. A file that is the same stays.
/// Returns the folder. Only this folder of Enigma changes, never a file of your user.
pub fn write_shell_files(data_dir: &Path) -> Result<PathBuf> {
    let runtime = data_dir.join("runtime");
    let dir = runtime.join("shell");
    make_private_dir(&runtime)?;
    make_private_dir(&dir)?;
    make_private_dir(&dir.join("zsh"))?;
    make_private_dir(&dir.join("bash"))?;
    for (name, text) in SHELL_FILES {
        let path = dir.join(name);
        // A link or a folder at this place is not our file: replace it.
        let same = std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_file())
            && std::fs::read(&path).is_ok_and(|b| b == text.as_bytes());
        if !same {
            if std::fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir()) {
                std::fs::remove_dir_all(&path)?;
            }
            write_atomic(&path, text.as_bytes(), 0o600)?;
        }
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn vars(list: &[(&str, &str)]) -> impl Iterator<Item = (OsString, OsString)> {
        list.iter().map(|(k, v)| (OsString::from(k), OsString::from(v))).collect::<Vec<_>>().into_iter()
    }

    fn get<'a>(env: &'a [(OsString, OsString)], key: &str) -> Option<&'a str> {
        env.iter().find(|(k, _)| k == key).and_then(|(_, v)| v.to_str())
    }

    #[test]
    fn only_the_listed_variables_pass() {
        let env = clean_env(
            vars(&[
                ("HOME", "/Users/old"),
                ("USER", "me"),
                ("LOGNAME", "me"),
                ("PATH", "/opt/bin:/usr/bin"),
                ("TMPDIR", "/tmp/x/"),
                ("LANG", "de_DE.UTF-8"),
                ("LC_ALL", "C"),
                ("LC_CTYPE", "UTF-8"),
                ("SSH_AUTH_SOCK", "/tmp/agent"),
                ("ENIGMA_KEY", "secret"),
                ("AWS_SECRET_ACCESS_KEY", "secret"),
                ("GITHUB_TOKEN", "secret"),
                ("TERM", "dumb"),
                ("COLORTERM", "no"),
                ("ZDOTDIR", "/elsewhere"),
                ("LCX", "no"),
            ]),
            Path::new("/Users/new"),
            "/bin/zsh",
            true,
            "9.9.9",
        );
        let names: Vec<&str> = env.iter().filter_map(|(k, _)| k.to_str()).collect();
        for name in &names {
            assert!(
                PASS.contains(name)
                    || name.starts_with("LC_")
                    || ["SHELL", "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION"].contains(name),
                "{name} must not pass"
            );
        }
        assert_eq!(get(&env, "HOME"), Some("/Users/new"));
        assert_eq!(get(&env, "SHELL"), Some("/bin/zsh"));
        assert_eq!(get(&env, "PATH"), Some("/opt/bin:/usr/bin"));
        assert_eq!(get(&env, "LANG"), Some("de_DE.UTF-8"));
        assert_eq!(get(&env, "LC_ALL"), Some("C"));
        assert_eq!(get(&env, "TERM"), Some("xterm-256color"));
        assert_eq!(get(&env, "COLORTERM"), Some("truecolor"));
        assert_eq!(get(&env, "TERM_PROGRAM"), Some("Moss"));
        assert_eq!(get(&env, "TERM_PROGRAM_VERSION"), Some("9.9.9"));
        for gone in ["ENIGMA_KEY", "AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "ZDOTDIR", "LCX"] {
            assert_eq!(get(&env, gone), None, "{gone}");
        }
    }

    #[test]
    fn defaults_and_256_colors() {
        let env = clean_env(vars(&[]), Path::new("/h"), "/bin/sh", false, "1");
        assert_eq!(get(&env, "LANG"), Some("en_US.UTF-8"));
        assert_eq!(get(&env, "PATH"), Some("/usr/bin:/bin:/usr/sbin:/sbin"));
        assert_eq!(get(&env, "COLORTERM"), None);
        assert_eq!(get(&env, "TERM"), Some("xterm-256color"));
    }

    #[test]
    fn shells() {
        assert_eq!(resolve_shell(ShellChoice::Sh, None).unwrap(), "/bin/sh");
        let default = resolve_shell(ShellChoice::Default, Some("/does/not/exist")).unwrap();
        assert!(Path::new(&default).is_absolute() && Path::new(&default).exists(), "{default}");
        // A shell in /etc/shells that exists is the one of your user.
        assert_eq!(resolve_shell(ShellChoice::Default, Some("/bin/sh")).unwrap(), "/bin/sh");
        // A program that is not a shell does not start as one.
        if known_shells().is_some() {
            assert_eq!(resolve_shell(ShellChoice::Default, Some("/bin/ls")).unwrap_err().code, "E_INVALID");
        }
    }

    #[test]
    fn plans() {
        let dir = Path::new("/data/runtime/shell");
        let zsh = plan("zsh", Some(dir), Some("/u/zsh".into()));
        assert_eq!(zsh.args, ["-l"]);
        assert!(zsh.extra_env.contains(&("ZDOTDIR".into(), "/data/runtime/shell/zsh".into())));
        assert!(zsh.extra_env.contains(&("MOSS_USER_ZDOTDIR".into(), "/u/zsh".into())));
        let bash = plan("bash", Some(dir), None);
        assert_eq!(bash.args, ["--init-file", "/data/runtime/shell/bash/moss.bash", "-i"]);
        let sh = plan("sh", Some(dir), None);
        assert_eq!(sh.args, ["-l"]);
        assert!(sh.extra_env.is_empty());
        assert_eq!(plan("fish", Some(dir), None).args, ["-l"]);
        // No integration files: a plain login shell.
        let plain = plan("zsh", None, None);
        assert!(plain.args == ["-l"] && plain.extra_env.is_empty());
    }

    #[test]
    fn writes_only_its_own_folder() {
        let data = tempfile::tempdir().unwrap();
        let dir = write_shell_files(data.path()).unwrap();
        assert_eq!(dir, data.path().join("runtime").join("shell"));
        for (name, text) in SHELL_FILES {
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), *text, "{name}");
        }
        // A changed file is restored, a folder in its place goes away.
        std::fs::write(dir.join("zsh/.zshrc"), "evil").unwrap();
        std::fs::remove_file(dir.join("bash/moss.bash")).unwrap();
        std::fs::create_dir(dir.join("bash/moss.bash")).unwrap();
        write_shell_files(data.path()).unwrap();
        for (name, text) in SHELL_FILES {
            assert_eq!(std::fs::read_to_string(dir.join(name)).unwrap(), *text, "{name}");
        }
    }
}
