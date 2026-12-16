//! The checks of the values that come from the screens: names of branches and
//! tags, revisions, addresses of remotes, paths, and the names of secret files.
//!
//! A value never starts with "-", so git cannot read it as an option, and the
//! calls also put every value after `--end-of-options` or `--`.

use enigma_core::{EngineError, Result, paths};
use regex::Regex;
use std::sync::LazyLock;

/// True when a text has a control character (a new line, a tab, a null).
pub fn has_control(text: &str) -> bool {
    text.chars().any(|c| (c as u32) < 32 || c as u32 == 127)
}

/// Characters that a person does not see, or that change the order of the
/// text: the C1 controls, the zero-width characters, the marks and overrides
/// of the direction of text, and the byte order mark. In an address, they can
/// make a dialog show another address than the one that git gets.
pub fn has_hidden(text: &str) -> bool {
    text.chars().any(|c| {
        matches!(c as u32,
            0x80..=0x9f | 0x61c | 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2069 | 0xfeff)
    })
}

fn ref_chars_ok(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false };
    name.len() <= 200
        && first.is_ascii_alphanumeric()
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'))
}

/// A branch name that git accepts and that cannot be read as an option.
pub fn is_branch_name(name: &str) -> bool {
    ref_chars_ok(name)
        && !name.contains("..")
        && !name.contains("//")
        && !name.ends_with('/')
        && !name.ends_with('.')
        && !name.ends_with(".lock")
        && !name.contains("@{")
}

/// A branch or tag name for a new ref: also no "/." part, and not "HEAD".
pub fn is_ref_name(name: &str) -> bool {
    ref_chars_ok(name)
        && !name.contains("..")
        && !name.contains("//")
        && !name.contains("/.")
        && !name.ends_with('/')
        && !name.ends_with('.')
        && !name.ends_with(".lock")
        && !name.contains("@{")
        && name != "HEAD"
}

static HEX_REV: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-fA-F]{4,40}$").expect("a fixed pattern"));
static REV: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^([A-Za-z0-9][A-Za-z0-9._/-]{0,199}?)((?:~[0-9]{0,4}|\^[0-9]?)*)$").expect("a fixed pattern")
});

/// A commit: a hash, HEAD, a branch or a tag, with "~n" or "^n" after it.
pub fn is_rev(rev: &str) -> bool {
    if HEX_REV.is_match(rev) {
        return true;
    }
    let Some(m) = REV.captures(rev) else { return false };
    let base = m.get(1).map_or("", |b| b.as_str());
    matches!(base, "HEAD" | "ORIG_HEAD" | "FETCH_HEAD") || is_ref_name(base)
}

static SAFE_REV: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(?:[0-9a-f]{7,40}|HEAD(?:~[0-9]{1,3})?)$").expect("a fixed pattern"));

/// A revision that the read calls accept: a hash, "HEAD" or "HEAD~n".
pub fn is_safe_rev(rev: &str) -> bool {
    SAFE_REV.is_match(rev)
}

static FULL_HASH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[0-9a-f]{7,64}$").expect("a fixed pattern"));

/// The hash of a commit, 7 to 64 hex characters.
pub fn is_hash(rev: &str) -> bool {
    FULL_HASH.is_match(rev)
}

pub fn is_remote_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !name.ends_with(".lock")
}

static REMOTE_URLS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    let host = "[A-Za-z0-9][A-Za-z0-9.-]*";
    let user = "[A-Za-z0-9][A-Za-z0-9._~-]*";
    [
        format!(r"(?i)^https?://{host}(:[0-9]{{1,5}})?(/\S*)?$"),
        format!(r"(?i)^ssh://({user}@)?{host}(:[0-9]{{1,5}})?/\S+$"),
        format!(r"(?i)^git://{host}(:[0-9]{{1,5}})?/\S+$"),
        format!(r"^{user}@{host}:[A-Za-z0-9._~/]\S*$"),
        r"^file:///\S+$".to_owned(),
        r"^/[^\x00]+$".to_owned(),
    ]
    .iter()
    .map(|p| Regex::new(p).expect("a fixed pattern"))
    .collect()
});

/// The address of a remote: https, http, ssh, git, an scp-like address
/// (user@host:path), file:// or an absolute folder. Never a transport helper
/// ("ext::"), never a space, never a hidden character and never a leading "-".
pub fn is_remote_url(url: &str) -> bool {
    if url.len() > 2000 || has_control(url) || has_hidden(url) || url.chars().any(char::is_whitespace) {
        return false;
    }
    if url.starts_with('-') || url.contains("::") {
        return false;
    }
    REMOTE_URLS.iter().any(|t| t.is_match(url))
}

/// An address for a text that people read (a dialog): no password.
pub fn show_url(url: &str) -> String {
    static CRED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+@").expect("a fixed pattern"));
    CRED.replace(url, "${1}…@").into_owned()
}

pub fn is_stash_ref(r: &str) -> bool {
    r.strip_prefix("stash@{")
        .and_then(|t| t.strip_suffix('}'))
        .is_some_and(|n| !n.is_empty() && n.len() <= 4 && n.bytes().all(|b| b.is_ascii_digit()))
}

/// A name for git: no control character and no angle bracket.
pub fn is_person_name(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 100 && !has_control(name) && !name.contains(['<', '>'])
}

pub fn is_email(email: &str) -> bool {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$").expect("a fixed pattern"));
    email.len() <= 254 && RE.is_match(email)
}

/// A path in the repo: relative, with no ".." and not in the git folder.
pub fn is_repo_path(path: &str) -> bool {
    if path.is_empty() || path.len() > 4096 || has_control(path) || path.starts_with('-') || path.starts_with('/') {
        return false;
    }
    path.split('/').all(|p| !p.is_empty() && p != ".." && p != ".git")
}

/// A folder name for a new copy of a project (a clone) or a new project.
pub fn is_folder_name(name: &str) -> bool {
    let mut chars = name.chars();
    let Some(first) = chars.next() else { return false };
    name.chars().count() <= 100
        && (first.is_ascii_alphanumeric() || first == '.' || first == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ' ' | '-'))
        && name != "."
        && name != ".."
}

/// A progress id: 1 to 64 small letters, digits and "-".
pub fn is_progress_id(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

// ---------------------------------------------------------------------------
// Names that the file system folds
// ---------------------------------------------------------------------------

/// Code points that the file system of older Macs (HFS+) ignores in a name.
fn ignored(c: char) -> bool {
    matches!(c as u32, 0x200b..=0x200f | 0x202a..=0x202e | 0x2060..=0x2064 | 0x206a..=0x206f | 0xfeff)
}

/// The form of a name that the checks compare: with no ignored code points, in
/// lower case after upper case (so "ſ" becomes "s" and the Kelvin sign
/// becomes "k"), and with no dots or spaces at the end. (Unlike Rumi, it does not
/// normalize to NFC: no letter of ".git" has another form that a Mac folds into it.)
pub fn fold_name(name: &str) -> String {
    let plain: String = name.chars().filter(|c| !ignored(*c)).collect();
    plain.to_uppercase().to_lowercase().trim_end_matches(['.', ' ']).to_owned()
}

/// True when a part of a path is the git folder, for example ".git" or ".GIT".
pub fn is_git_part(part: &str) -> bool {
    fold_name(part) == ".git"
}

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
    .map(|p| Regex::new(p).expect("a fixed pattern"))
    .collect()
});

/// Why a path is a secret file, or None. Moss reads and edits such files like
/// any editor does. Only the commit guard and a few git actions use this: a
/// secret file never goes into a save.
pub fn secret_reason(rel: &str) -> Option<String> {
    let parts: Vec<&str> = rel.split('/').filter(|p| !p.is_empty()).collect();
    let (last, dirs) = parts.split_last()?;
    for part in dirs {
        if SECRET_DIRS.contains(&fold_name(part).as_str()) {
            return Some(format!("The folder \"{part}\" can hold secrets."));
        }
    }
    let base = fold_name(last);
    if SECRET_DIRS.contains(&base.as_str()) {
        return Some(format!("The folder \"{last}\" can hold secrets."));
    }
    if base == ".env" {
        return Some("An .env file can hold secrets.".to_owned());
    }
    if let Some(suffix) = base.strip_prefix(".env.") {
        return if ENV_TEMPLATES.contains(&suffix) { None } else { Some("An .env file can hold secrets.".to_owned()) };
    }
    if SECRET_NAMES.contains(&base.as_str()) {
        return Some(format!("The file \"{last}\" can hold secrets."));
    }
    if SECRET_PATTERNS.iter().any(|p| p.is_match(&base) || p.is_match(last)) {
        return Some(format!("The file \"{last}\" can hold secrets."));
    }
    None
}

// ---------------------------------------------------------------------------
// Paths of a repo
// ---------------------------------------------------------------------------

/// A path of a repo for git: relative, with "/", not empty, and not in the git
/// folder. The git folder changes only through git. Secret files are fine here
/// (Moss reads them); the calls that put files in a save check them apart.
pub fn check_path(path: &str) -> Result<String> {
    paths::check_rel(path)?;
    if path.is_empty() {
        return Err(EngineError::path("Give a path in the repo."));
    }
    if path.split('/').any(is_git_part) {
        return Err(EngineError::path("Moss does not change the git folder directly."));
    }
    Ok(path.to_owned())
}

/// A path that goes into a save or leaves one: also not a secret file.
pub fn check_path_for_save(path: &str) -> Result<String> {
    let rel = check_path(path)?;
    if let Some(why) = secret_reason(&rel) {
        return Err(EngineError::new("E_SECRET_FILE", format!("Moss does not put this path in a save. {why}")));
    }
    Ok(rel)
}

pub const MAX_PATHS: usize = 1000;

/// A list of paths: not empty, at most 1000, with no repeated path.
pub fn check_paths(list: &[String], for_save: bool) -> Result<Vec<String>> {
    if list.is_empty() {
        return Err(EngineError::invalid("Give at least one path."));
    }
    if list.len() > MAX_PATHS {
        return Err(EngineError::limit(format!("Give at most {MAX_PATHS} paths.")));
    }
    let mut out: Vec<String> = Vec::with_capacity(list.len());
    for p in list {
        let rel = if for_save { check_path_for_save(p)? } else { check_path(p)? };
        if !out.contains(&rel) {
            out.push(rel);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_and_revs() {
        assert!(is_branch_name("feature/login-2"));
        for bad in ["-x", "a..b", "a//b", "a/", "a.", "a.lock", "a@{1}", "", "a b"] {
            assert!(!is_branch_name(bad), "{bad}");
        }
        assert!(is_ref_name("v1.2.0") && !is_ref_name("HEAD") && !is_ref_name("a/.b"));
        for ok in ["abcd", "HEAD", "HEAD~2", "main^", "feature/x~3", "ORIG_HEAD", "v1.0^2"] {
            assert!(is_rev(ok), "{ok}");
        }
        for bad in ["--upload-pack=x", "-x", "a b", "main~~x", ""] {
            assert!(!is_rev(bad), "{bad}");
        }
        assert!(is_safe_rev("HEAD~3") && is_safe_rev("abcdef1") && !is_safe_rev("main") && !is_safe_rev("HEAD~1000"));
        assert!(is_stash_ref("stash@{0}") && !is_stash_ref("stash@{x}") && !is_stash_ref("stash@{}"));
        assert!(is_remote_name("origin") && !is_remote_name("-o") && !is_remote_name("a.lock"));
    }

    #[test]
    fn remote_urls() {
        for ok in [
            "https://github.com/you/project.git",
            "http://host:8080/a",
            "ssh://git@host:22/a/b",
            "git://host/a",
            "git@github.com:you/project.git",
            "file:///tmp/a",
            "/tmp/a.git",
        ] {
            assert!(is_remote_url(ok), "{ok}");
        }
        for bad in [
            "ext::sh -c touch% /tmp/x",
            "ext::sh",
            "-oProxyCommand=x",
            "https://host/a b",
            "https://host/\u{202e}a",
            "https://host/a\u{200b}",
            "https://host/\n",
            "javascript:alert(1)",
            "fd::3",
            "",
            "relative/path",
        ] {
            assert!(!is_remote_url(bad), "{bad:?}");
        }
        assert_eq!(show_url("https://me:tok@host/a.git"), "https://…@host/a.git");
        assert_eq!(show_url("git@host:a/b.git"), "git@host:a/b.git");
    }

    #[test]
    fn folder_and_person() {
        assert!(is_folder_name("my-app 2") && !is_folder_name("..") && !is_folder_name("-x") && !is_folder_name("a/b"));
        assert!(is_person_name("Ada L") && !is_person_name("A<b>") && !is_person_name(" "));
        assert!(is_email("a@b.co") && !is_email("a@b"));
        assert!(is_repo_path("src/a.ts") && !is_repo_path("../a") && !is_repo_path(".git/config") && !is_repo_path("/a"));
        assert!(is_progress_id("clone-1") && !is_progress_id("Clone"));
    }

    #[test]
    fn secrets() {
        for secret in [
            ".env",
            "app/.env",
            ".ENV",
            ".env.local",
            ".ssh/id_rsa",
            "a/b/server.pem",
            "creds/credentials.json",
            "terraform.tfstate",
            ".\u{200b}env",
            ".env.",
        ] {
            assert!(secret_reason(secret).is_some(), "{secret}");
        }
        for fine in [".env.example", "src/env.ts", "README.md", ".github/workflows/ci.yml", "envelope.txt"] {
            assert!(secret_reason(fine).is_none(), "{fine}");
        }
        assert!(is_git_part(".GIT") && is_git_part(".g\u{200c}it") && is_git_part(".git.") && !is_git_part(".github"));
    }

    #[test]
    fn repo_paths() {
        assert_eq!(check_path("src/a.ts").unwrap(), "src/a.ts");
        for bad in ["", "../a", "/a", "a//b", ".git/config", "x/.GIT/y", "a\\b", ".git"] {
            assert!(check_path(bad).is_err(), "{bad}");
        }
        assert_eq!(check_path_for_save(".env").unwrap_err().code, "E_SECRET_FILE");
        assert_eq!(check_paths(&["a".into(), "a".into(), "b".into()], false).unwrap(), vec!["a", "b"]);
        assert_eq!(check_paths(&[], false).unwrap_err().code, "E_INVALID");
    }
}
