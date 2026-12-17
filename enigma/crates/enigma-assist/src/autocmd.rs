//! The commands that the Auto mode runs without asking: a fixed list of read-only commands.
//!
//! - Only `git status`, `git diff`, `ls` and `grep`.
//! - The whole command is plain words: letters, digits and `_ . / = : @ % + , ^ - ~` with single
//!   spaces, and no word starts with `~` (the shell would take it for your home folder). No quote, no `$`, no `` ` ``, no `;`, `&`, `|`, `<`, `>`, `(`, `)`, `*`, `?`, `[`,
//!   `{`, `\`, `!`, `#` and no line break: no shell metacharacter at all.
//! - Each flag is on a list of the command, with its checked form (`-U3`, `--diff-filter=AM`).
//!   A flag that writes (`--output`), runs a program (`--ext-diff`, `--textconv`), reads another
//!   file (`-f`, `--no-index`) or leaves the project is not on it.
//! - Each path stays in the project after its links, and is not a secret file.
//! - The command that runs is a rewrite of the checked one: it starts in the folder of the
//!   project, git gets its own switches (`--no-pager`, no filesystem monitor, no external diff),
//!   and a search or a diff leaves out the secret files. So the assistant never sees a secret
//!   line through a command, as it never does through its own tools.

use crate::secrets::{HIDE_SECRET_FILES, secret_dir_names, secret_name_globs, secret_reason};
use crate::util::{real_of, shell_quote};
use std::path::{Component, Path};

/// A command that the Auto mode runs without asking.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AutoCommand {
    /// The program: "git", "ls" or "grep".
    pub program: &'static str,
    /// The command that runs (a rewrite of the checked one).
    pub run: String,
}

const MAX_COMMAND: usize = 400;

fn plain_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, ' ' | '_' | '.' | '/' | '=' | ':' | '@' | '%' | '+' | ',' | '^' | '-' | '~')
}

/// A path word: inside the project, after links, and no secret file.
fn path_ok(root: &Path, word: &str) -> bool {
    if word.is_empty() || word.starts_with('-') || word.contains("//") {
        return false;
    }
    let p = Path::new(word);
    if p.components().any(|c| matches!(c, Component::ParentDir)) {
        return false;
    }
    let abs = if p.is_absolute() { p.to_path_buf() } else { root.join(p) };
    let real = real_of(&abs);
    let Some(rel) = real.strip_prefix(root).ok().map(|r| r.to_string_lossy().into_owned()) else {
        return false;
    };
    !HIDE_SECRET_FILES || rel.is_empty() || secret_reason(&rel).is_none()
}

/// A revision word of `git diff`: a name, a hash, `HEAD~2`, `a..b`, `a...b`.
fn rev_ok(word: &str) -> bool {
    if word.is_empty() || word.starts_with('-') || word.starts_with('/') || word.contains("//") {
        return false;
    }
    if word.split('/').any(|p| p == ".." || p == ".") {
        return false;
    }
    word.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | '~' | '^' | '@' | '-' | ','))
}

fn digits(s: &str) -> bool {
    !s.is_empty() && s.len() <= 4 && s.bytes().all(|b| b.is_ascii_digit())
}

fn git_flag_ok(sub: &str, flag: &str) -> bool {
    let common = ["--no-color", "--color=never", "--no-renames"];
    if common.contains(&flag) {
        return true;
    }
    match sub {
        "status" => {
            ["-s", "--short", "-b", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2", "-u", "-uno", "-unormal", "-uall"].contains(&flag)
                || flag.strip_prefix("--untracked-files=").is_some_and(|v| ["no", "normal", "all"].contains(&v))
        }
        _ => {
            [
                "--cached",
                "--staged",
                "--stat",
                "--shortstat",
                "--numstat",
                "--name-only",
                "--name-status",
                "--summary",
                "-w",
                "--ignore-all-space",
                "-b",
                "--minimal",
                "--patience",
                "-M",
                "--check",
            ]
            .contains(&flag)
                || flag.strip_prefix("-U").is_some_and(digits)
                || flag.strip_prefix("--unified=").is_some_and(digits)
                || flag.strip_prefix("--diff-filter=").is_some_and(|v| !v.is_empty() && v.len() <= 8 && v.bytes().all(|b| b.is_ascii_alphabetic()))
        }
    }
}

/// The names that a diff or a search leaves out, as single-quoted words.
fn git_excludes() -> String {
    let mut words: Vec<String> = secret_name_globs().iter().map(|n| format!("':(exclude,glob)**/{n}'")).collect();
    for d in secret_dir_names() {
        words.push(format!("':(exclude,glob)**/{d}/**'"));
    }
    words.join(" ")
}

fn check_git(root: &Path, tokens: &[&str]) -> Option<String> {
    let sub = *tokens.get(1)?;
    if sub != "status" && sub != "diff" {
        return None;
    }
    let mut args: Vec<&str> = Vec::new();
    let mut after_paths = false;
    for t in &tokens[2..] {
        if after_paths {
            if !path_ok(root, t) {
                return None;
            }
        } else if *t == "--" {
            after_paths = true;
        } else if t.starts_with('-') {
            if !git_flag_ok(sub, t) {
                return None;
            }
        } else if sub == "diff" {
            // A revision, or a path. A secret path that looks like a revision is left out of
            // the diff by the pathspecs that the rewrite adds.
            if !(rev_ok(t) || path_ok(root, t)) {
                return None;
            }
        } else if !path_ok(root, t) {
            return None;
        }
        args.push(t);
    }
    let own = if sub == "diff" { " --no-ext-diff --no-textconv" } else { "" };
    let dashes = if after_paths { "" } else { " --" };
    let excludes = if sub == "diff" && HIDE_SECRET_FILES { format!(" {}", git_excludes()) } else { String::new() };
    let mut line = format!("git --no-pager -c core.fsmonitor=false -c core.hooksPath=/dev/null {sub}{own}");
    for a in &args {
        line.push(' ');
        line.push_str(a);
    }
    if sub == "diff" {
        line.push_str(dashes);
        line.push_str(&excludes);
    }
    Some(line)
}

fn check_ls(root: &Path, tokens: &[&str]) -> Option<String> {
    let mut line = String::from("ls");
    for t in &tokens[1..] {
        if let Some(flags) = t.strip_prefix('-') {
            if flags.is_empty() || !flags.chars().all(|c| "lahAR1tSrFd".contains(c)) {
                return None;
            }
        } else if !path_ok(root, t) {
            return None;
        }
        line.push(' ');
        line.push_str(t);
    }
    Some(line)
}

fn grep_flag_ok(flag: &str) -> bool {
    if flag == "--color=never" {
        return true;
    }
    let Some(letters) = flag.strip_prefix('-') else { return false };
    if letters.starts_with('-') {
        return false;
    }
    // Letters that take no value, then maybe a context count (-A3).
    let mut chars = letters.chars().peekable();
    while let Some(c) = chars.next() {
        if "nirRlLcwFEHhvIsxq".contains(c) {
            continue;
        }
        if "ABCm".contains(c) {
            let rest: String = chars.collect();
            return digits(&rest);
        }
        return false;
    }
    true
}

fn check_grep(root: &Path, tokens: &[&str]) -> Option<String> {
    let mut line = String::from("grep");
    let mut have_pattern = false;
    let mut it = tokens[1..].iter().peekable();
    while let Some(t) = it.next() {
        if *t == "-e" {
            // The next word is the pattern.
            let pattern = it.next()?;
            if pattern.starts_with('-') && pattern.len() == 1 {
                return None;
            }
            have_pattern = true;
            line.push_str(" -e ");
            line.push_str(pattern);
            continue;
        }
        if t.starts_with('-') {
            if !grep_flag_ok(t) {
                return None;
            }
        } else if !have_pattern {
            have_pattern = true;
        } else if !path_ok(root, t) {
            return None;
        }
        line.push(' ');
        line.push_str(t);
    }
    if !have_pattern {
        return None;
    }
    if HIDE_SECRET_FILES {
        let mut skips: Vec<String> = Vec::new();
        for n in secret_name_globs() {
            skips.push(format!("'--exclude={n}'"));
        }
        for d in secret_dir_names() {
            skips.push(format!("'--exclude-dir={d}'"));
        }
        line = line.replacen("grep", &format!("grep {}", skips.join(" ")), 1);
    }
    Some(line)
}

/// Check a command of the Auto mode. None when the command is not on the list: it then asks you.
pub fn check(command: &str, repo_root: &Path) -> Option<AutoCommand> {
    if command.is_empty() || command.len() > MAX_COMMAND || !command.chars().all(plain_char) {
        return None;
    }
    if command.starts_with(' ') || command.ends_with(' ') || command.contains("  ") {
        return None;
    }
    let tokens: Vec<&str> = command.split(' ').collect();
    if tokens.iter().any(|t| t.starts_with('~')) {
        return None;
    }
    let (program, body) = match tokens[0] {
        "git" => ("git", check_git(repo_root, &tokens)?),
        "ls" => ("ls", check_ls(repo_root, &tokens)?),
        "grep" => ("grep", check_grep(repo_root, &tokens)?),
        _ => return None,
    };
    let run = format!("cd {} && {body}", shell_quote(&repo_root.to_string_lossy()));
    Some(AutoCommand { program, run })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    fn repo() -> (tempfile::TempDir, std::path::PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        std::fs::create_dir_all(root.join("src")).unwrap();
        std::fs::write(root.join("src/a.ts"), "needle\n").unwrap();
        std::fs::write(root.join(".env"), "needle=SECRET\n").unwrap();
        (dir, root)
    }

    #[test]
    fn takes_the_list_and_nothing_else() {
        let (_d, root) = repo();
        for ok in [
            "git status",
            "git status --short -b",
            "git status -s -- src",
            "git diff",
            "git diff --stat HEAD~1",
            "git diff --cached -U5 -- src/a.ts",
            "git diff main..HEAD --name-only",
            "git diff --diff-filter=AM",
            "ls",
            "ls -la src",
            "ls -R .",
            "grep needle src/a.ts",
            "grep -rn needle .",
            "grep -rn -e needle src",
            "grep -i -C3 needle src/a.ts",
        ] {
            assert!(check(ok, &root).is_some(), "{ok}");
        }
        for bad in [
            "",
            "git",
            "git log",
            "git push",
            "git status; rm -rf x",
            "git status && ls",
            "git status | sh",
            "git status > out",
            "git diff $(id)",
            "git diff `id`",
            "git diff --output=out",
            "git diff --ext-diff",
            "git diff --no-index a b",
            "git diff -O/etc/passwd",
            "git diff ../x",
            "git diff -- /etc/passwd",
            "git diff -- .env",
            "git -c core.pager=x status",
            "git status --porcelain=v3",
            "ls ~",
            "ls /etc",
            "ls ../",
            "ls .env",
            "ls -Z",
            "ls *",
            "grep -f /etc/passwd x",
            "grep needle /etc/passwd",
            "grep needle .env",
            "grep --include=* needle .",
            "grep",
            "cat src/a.ts",
            "rm src/a.ts",
            "sh -c ls",
            "ls  src",
            "ls src ",
            "ls\nsrc",
            "ls 'src'",
            "ls ü",
            "echo hi",
        ] {
            assert!(check(bad, &root).is_none(), "{bad:?}");
        }
        assert!(check(&format!("ls {}", "a/".repeat(300)), &root).is_none());
    }

    #[test]
    fn a_link_out_of_the_project_is_refused() {
        let (_d, root) = repo();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("out")).unwrap();
        assert!(check("ls out", &root).is_none());
        assert!(check("grep -r x out", &root).is_none());
    }

    #[test]
    fn the_rewrite_starts_in_the_project_with_safe_git_switches() {
        let (_d, root) = repo();
        let c = check("git diff --stat", &root).unwrap();
        assert_eq!(c.program, "git");
        assert!(c.run.starts_with(&format!("cd {} && git --no-pager -c core.fsmonitor=false", root.display())), "{}", c.run);
        assert!(c.run.contains("--no-ext-diff --no-textconv"));
        assert!(c.run.contains("':(exclude,glob)**/.env'"));
        let g = check("grep -rn needle .", &root).unwrap();
        assert!(g.run.contains("'--exclude=.env'") && g.run.contains("'--exclude-dir=.git'"));
    }

    #[test]
    fn run_commands_leave_out_secret_files() {
        let (_d, root) = repo();
        let git = |args: &[&str]| {
            let ok = Command::new("git").args(args).current_dir(&root).output().expect("git runs");
            assert!(ok.status.success(), "{}", String::from_utf8_lossy(&ok.stderr));
        };
        git(&["init", "-q"]);
        git(&["-c", "user.email=t@t", "-c", "user.name=t", "add", "-A"]);
        git(&["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "first"]);
        std::fs::write(root.join("src/a.ts"), "needle changed\n").unwrap();
        std::fs::write(root.join(".env"), "needle=CHANGED_SECRET\n").unwrap();
        let sh = |command: &str| {
            let out = Command::new("/bin/sh").arg("-c").arg(command).output().expect("sh runs");
            format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr))
        };
        let diff = sh(&check("git diff", &root).unwrap().run);
        assert!(diff.contains("needle changed"), "{diff}");
        assert!(!diff.contains("CHANGED_SECRET") && !diff.contains(".env"), "{diff}");
        let grep = sh(&check("grep -rn needle .", &root).unwrap().run);
        assert!(grep.contains("src/a.ts"), "{grep}");
        assert!(!grep.contains("SECRET"), "{grep}");
        let status = sh(&check("git status --short", &root).unwrap().run);
        assert!(status.contains("src/a.ts"), "{status}");
        assert!(sh(&check("ls -a", &root).unwrap().run).contains("src"));
    }
}
