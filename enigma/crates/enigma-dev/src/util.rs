//! Helpers that the checks of this crate share: the walk over a project, text files, programs that run
//! in a clean environment, and the rules for secret names. Everything here blocks: call it from
//! `spawn_blocking`, except `run`, which is async.

use enigma_core::{EngineError, Result};
use regex::Regex;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::LazyLock;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;

/// Folders that hold tools or downloads, not the code of a project (the walk of Rumi).
pub const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    "target",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    "coverage",
];

// ---------------------------------------------------------------------------
// Secret names
// ---------------------------------------------------------------------------

const SECRET_DIRS: &[&str] = &[".git", ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker"];
const ENV_TEMPLATES: &[&str] = &["example", "sample", "template", "dist", "defaults", "schema"];
const SECRET_NAMES: &[&str] = &[
    ".npmrc",
    ".pypirc",
    ".netrc",
    ".git-credentials",
    ".htpasswd",
    ".pgpass",
    ".dockercfg",
    "credentials",
    "credentials.json",
    "id_rsa",
    "id_dsa",
    "id_ecdsa",
    "id_ed25519",
    "terraform.tfstate",
    "terraform.tfstate.backup",
];

static SECRET_PATTERNS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?i)\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars|tfstate)$",
        r"(?i)^\.?secrets?\.(json|ya?ml|toml|env|ini|txt)$",
        r"(?i)^service[-_]?account.*\.json$",
        r"(?i)^.*-credentials\.json$",
    ]
    .iter()
    .filter_map(|p| Regex::new(p).ok())
    .collect()
});

/// The form of a name that the checks compare: no code points that a disk ignores, in lower case, with
/// no dots or spaces at the end (a Mac does not see case, Windows drops the dots and the spaces).
pub fn fold_name(name: &str) -> String {
    let kept: String = name
        .chars()
        .filter(|c| !matches!(*c, '\u{200b}'..='\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{2064}' | '\u{206a}'..='\u{206f}' | '\u{feff}'))
        .collect();
    kept.to_uppercase().to_lowercase().trim_end_matches(['.', ' ']).to_owned()
}

/// A file or folder name that can hold secrets (the rules of Rumi, for the walk of the checks).
pub fn is_secret_name(raw: &str) -> bool {
    let name = fold_name(raw);
    if SECRET_DIRS.contains(&name.as_str()) || name == ".env" || SECRET_NAMES.contains(&name.as_str()) {
        return true;
    }
    if let Some(rest) = name.strip_prefix(".env.") {
        return !ENV_TEMPLATES.contains(&rest);
    }
    SECRET_PATTERNS.iter().any(|p| p.is_match(&name) || p.is_match(raw))
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct WalkFile {
    /// The path in the project, with "/".
    pub path: String,
    pub size: u64,
}

/// The files of a project, as the worker of Rumi lists them: no secret names, no tool folders, no folder
/// that starts with a dot, no link. At most `max` files, sorted by path.
pub fn walk(root: &Path, max: usize) -> Vec<WalkFile> {
    let mut out: Vec<WalkFile> = Vec::new();
    let mut stack: Vec<(PathBuf, String)> = vec![(root.to_path_buf(), String::new())];
    'all: while let Some((dir, prefix)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for entry in entries {
            let Ok(name) = entry.file_name().into_string() else { continue };
            if is_secret_name(&name) {
                continue;
            }
            let Ok(kind) = entry.file_type() else { continue };
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            if kind.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) && !name.starts_with('.') {
                    stack.push((entry.path(), rel));
                }
            } else if kind.is_file() {
                let size = entry.metadata().map(|m| m.len()).unwrap_or(0);
                out.push(WalkFile { path: rel, size });
                if out.len() >= max {
                    break 'all;
                }
            }
        }
    }
    out.sort_by(|a, b| a.path.cmp(&b.path));
    out
}

/// The text of a file of the project, or None for a missing, large or binary file. `rel` must be a
/// path that came from the walk or that the caller checked (`enigma_core::paths::check_rel`).
pub fn read_text(root: &Path, rel: &str, max: u64) -> Option<String> {
    use std::io::Read;
    if enigma_core::paths::check_rel(rel).is_err() {
        return None;
    }
    let path = root.join(rel);
    let meta = std::fs::symlink_metadata(&path).ok()?;
    if !meta.is_file() || meta.len() > max {
        return None;
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    std::fs::File::open(&path).ok()?.take(max + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > max || bytes[..bytes.len().min(8000)].contains(&0) {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

// ---------------------------------------------------------------------------
// Programs
// ---------------------------------------------------------------------------

/// The folders to search for a program: the PATH of Enigma, and the usual folders of tools.
pub fn search_path(home: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).filter(|d| !d.as_os_str().is_empty()).collect())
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

pub fn find_program(program: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;
    dirs.iter().map(|d| d.join(program)).find(|full| {
        std::fs::metadata(full).is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
    })
}

#[derive(Debug)]
pub struct Ran {
    /// None when a signal ended the program.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Run a program with an argument list (never a shell), in `cwd`, with exactly the environment `env`.
/// It fails when the program does not start, runs longer than `timeout` (it is killed), or prints more
/// than `max_bytes` on one stream. A program that ends with an error code still gives its output.
pub async fn run(
    program: &Path,
    args: &[String],
    cwd: &Path,
    env: &[(String, String)],
    timeout: Duration,
    max_bytes: usize,
) -> Result<Ran> {
    let mut child = Command::new(program)
        .args(args)
        .current_dir(cwd)
        .env_clear()
        .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| EngineError::unavailable(format!("The program did not start: {e}")))?;
    let out = child.stdout.take().ok_or_else(|| EngineError::internal("No output pipe."))?;
    let err = child.stderr.take().ok_or_else(|| EngineError::internal("No error pipe."))?;
    let cap = max_bytes as u64 + 1;
    let read = async {
        let mut a = Vec::new();
        let mut b = Vec::new();
        let mut out = out.take(cap);
        let mut err = err.take(cap);
        let (ra, rb) = tokio::join!(out.read_to_end(&mut a), err.read_to_end(&mut b));
        ra?;
        rb?;
        Ok::<_, std::io::Error>((a, b))
    };
    let (a, b) = match tokio::time::timeout(timeout, read).await {
        Ok(Ok(pair)) => pair,
        Ok(Err(e)) => return Err(EngineError::internal(e.to_string())),
        Err(_) => {
            let _ = child.kill().await;
            return Err(EngineError::timeout("The program took too long."));
        }
    };
    if a.len() > max_bytes || b.len() > max_bytes {
        let _ = child.kill().await;
        return Err(EngineError::limit("The program printed too much."));
    }
    let status = match tokio::time::timeout(timeout, child.wait()).await {
        Ok(Ok(s)) => s,
        _ => {
            let _ = child.kill().await;
            return Err(EngineError::timeout("The program did not end."));
        }
    };
    Ok(Ran {
        code: status.code(),
        stdout: String::from_utf8_lossy(&a).into_owned(),
        stderr: String::from_utf8_lossy(&b).into_owned(),
    })
}

/// A text with each value of a secret taken out. Values under 6 characters do not count (they would
/// mask ordinary words). The longest value goes first.
pub fn mask_values(text: &str, secrets: &[String]) -> String {
    let mut values: Vec<&String> = secrets.iter().filter(|s| s.len() >= 6).collect();
    values.sort_by_key(|v| std::cmp::Reverse(v.len()));
    let mut out = text.to_owned();
    for v in values {
        if out.contains(v.as_str()) {
            out = out.replace(v.as_str(), "***");
        }
    }
    out
}

/// A project id from a screen, checked, and its repo.
pub fn repo_of(core: &enigma_core::Core, repo_id: &str) -> Result<enigma_core::Repo> {
    if !enigma_core::repos::valid_id(repo_id) {
        return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
    }
    core.repos.get(repo_id)
}

/// The home folder of the user, for the search of programs.
pub fn home_of(core: &enigma_core::Core) -> PathBuf {
    core.home.clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_names() {
        for yes in [".env", ".ENV", ".env.local", ".git", ".npmrc", "id_rsa", "key.pem", "secrets.json", "service-account-x.json", "app-credentials.json", "a.tfvars"] {
            assert!(is_secret_name(yes), "{yes}");
        }
        for no in [".env.example", ".env.sample", "src", "README.md", "package.json", "secrets.rs"] {
            assert!(!is_secret_name(no), "{no}");
        }
    }

    #[test]
    fn walk_and_read() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for (p, t) in [("src/a.ts", "a"), ("node_modules/x/y.js", "y"), (".env", "K=1"), (".hidden/z.txt", "z"), ("bin.dat", "a\0b")] {
            let f = root.join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        }
        let paths: Vec<String> = walk(&root, 100).into_iter().map(|f| f.path).collect();
        assert_eq!(paths, ["bin.dat", "src/a.ts"]);
        assert_eq!(read_text(&root, "src/a.ts", 100).as_deref(), Some("a"));
        assert_eq!(read_text(&root, "bin.dat", 100), None);
        assert_eq!(read_text(&root, "src/a.ts", 0), None);
        assert_eq!(read_text(&root, "../x", 100), None);
    }

    #[tokio::test]
    async fn runs_with_a_clean_environment() {
        let dir = tempfile::tempdir().unwrap();
        let env = vec![("A".to_owned(), "1".to_owned())];
        let r = run(Path::new("/usr/bin/env"), &[], dir.path(), &env, Duration::from_secs(5), 4096).await.unwrap();
        assert_eq!(r.stdout.trim(), "A=1");
        let e = run(Path::new("/bin/sleep"), &["5".to_owned()], dir.path(), &env, Duration::from_millis(100), 4096).await.unwrap_err();
        assert_eq!(e.code, "E_TIMEOUT");
        let e = run(Path::new("/nonexistent/prog"), &[], dir.path(), &env, Duration::from_secs(1), 4096).await.unwrap_err();
        assert_eq!(e.code, "E_UNAVAILABLE");
    }

    #[test]
    fn masks() {
        assert_eq!(mask_values("a SECRETVALUE b abc", &["SECRETVALUE".into(), "abc".into()]), "a *** b abc");
    }
}
