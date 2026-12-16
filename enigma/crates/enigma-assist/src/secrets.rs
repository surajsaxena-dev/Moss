//! Secret files. An assistant never reads one and never gets its name in a search: the code
//! of the project goes to a provider (Anthropic, OpenAI, Google), and a secret must not.
//!
//! One deliberate difference from the editor of Moss: Moss opens and edits `.env` files like
//! any editor does, but an assistant sends what it reads to another company, so the assistants
//! keep Rumi's rule. `HIDE_SECRET_FILES` is the one switch.
//!
//! The disk of a Mac does not see the case of a name: ".GIT" opens ".git", and ".Env" opens
//! ".env". So each check compares folded names.

/// True: an assistant reads no secret file, and proposes no change to one.
pub const HIDE_SECRET_FILES: bool = true;

/// Folders that hold secrets or tool state. A path with one of these parts is blocked.
const SECRET_DIRS: &[&str] = &[".git", ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker"];

/// `.env` files with these suffixes are templates without real values.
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

const SECRET_EXTENSIONS: &[&str] = &[
    "pem", "key", "p12", "pfx", "jks", "keystore", "kdbx", "ppk", "tfvars", "tfstate",
];

/// Code points that the old file system of the Mac (HFS+) ignores in a name.
fn ignored(c: char) -> bool {
    matches!(c,
        '\u{200b}'..='\u{200f}'
        | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2064}'
        | '\u{206a}'..='\u{206f}'
        | '\u{feff}')
}

/// The form of a name that the checks compare: no ignored code points, lower case after upper
/// case ("ſ" gives "s", the Kelvin sign gives "k"), and no dots or spaces at the end.
pub fn fold_name(name: &str) -> String {
    let kept: String = name.chars().filter(|c| !ignored(*c)).collect();
    kept.to_uppercase().to_lowercase().trim_end_matches(['.', ' ']).to_owned()
}

pub fn is_git_folder(name: &str) -> bool {
    fold_name(name) == ".git"
}

/// `secrets.json`, `.secret.yaml`: the names that hold secrets by their shape.
fn secret_shape(name: &str) -> bool {
    let lower = name.to_lowercase();
    let stem_ok = |stem: &str| {
        let stem = stem.trim_start_matches('.');
        stem == "secret" || stem == "secrets"
    };
    if let Some((stem, ext)) = lower.rsplit_once('.') {
        if stem_ok(stem) && ["json", "yaml", "yml", "toml", "env", "ini", "txt"].contains(&ext) {
            return true;
        }
        if SECRET_EXTENSIONS.contains(&ext) {
            return true;
        }
        if lower.ends_with("-credentials.json") {
            return true;
        }
        let compact: String = stem.chars().filter(|c| *c != '-' && *c != '_').collect();
        if ext == "json" && compact.starts_with("serviceaccount") {
            return true;
        }
    }
    false
}

/// Why a path is a secret file, in words for the user, or None.
pub fn secret_reason(relative_path: &str) -> Option<String> {
    let parts: Vec<&str> = relative_path.split('/').filter(|p| !p.is_empty()).collect();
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
    if SECRET_NAMES.contains(&base.as_str()) || secret_shape(&base) || secret_shape(last) {
        return Some(format!("The file \"{last}\" can hold secrets."));
    }
    None
}

/// The rules of Claude Code that deny a read of a secret file: a second wall behind the guard.
pub fn secret_deny_rules(repo_root: &str) -> Vec<String> {
    let base = format!("/{repo_root}");
    let names = [
        ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "*.ppk", "*.tfvars",
        "*.tfstate", "*.tfstate.backup", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".htpasswd", ".pgpass",
        ".dockercfg", "credentials", "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "secret.*",
        "secrets.*", ".secret.*", ".secrets.*", "service-account*.json", "service_account*.json", "*-credentials.json",
    ];
    let dirs = [".git", ".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker"];
    names
        .iter()
        .map(|n| format!("Read({base}/**/{n})"))
        .chain(dirs.iter().map(|d| format!("Read({base}/**/{d}/**)")))
        .collect()
}

/// The names that a recursive search must leave out (grep `--exclude`), for the Auto mode.
pub fn secret_name_globs() -> Vec<&'static str> {
    vec![
        ".env", ".env.*", "*.pem", "*.key", "*.p12", "*.pfx", "*.jks", "*.keystore", "*.kdbx", "*.ppk", "*.tfvars",
        "*.tfstate", ".npmrc", ".pypirc", ".netrc", ".git-credentials", ".htpasswd", ".pgpass", ".dockercfg",
        "credentials", "credentials.json", "id_rsa", "id_dsa", "id_ecdsa", "id_ed25519", "secret.*", "secrets.*",
        ".secret.*", ".secrets.*", "service-account*.json", "service_account*.json", "*-credentials.json",
    ]
}

pub fn secret_dir_names() -> &'static [&'static str] {
    SECRET_DIRS
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_secret_files() {
        for secret in [
            ".env",
            "app/.ENV",
            ".env.local",
            "a/b/server.pem",
            "id_rsa",
            ".ssh/config",
            "x/.aws/credentials",
            "secrets.yaml",
            ".secret.json",
            "service-account-prod.json",
            "svc-credentials.json",
            "infra/terraform.tfstate",
            ".g\u{200c}it/config",
        ] {
            assert!(secret_reason(secret).is_some(), "{secret}");
        }
        assert!(secret_reason(".git/config").is_some());
        assert!(secret_reason(".GIT/config").is_some());
        assert!(secret_reason(".g\u{200c}it/config").is_some());
    }

    #[test]
    fn leaves_other_files() {
        for plain in [".env.example", "src/a.ts", "README.md", ".github/workflows/ci.yml", "keyboard.ts", "monkey.rs", "secretary.md"] {
            assert!(secret_reason(plain).is_none(), "{plain}");
        }
    }

    #[test]
    fn deny_rules_name_the_repo() {
        let rules = secret_deny_rules("/Users/a/shop");
        assert!(rules.contains(&"Read(//Users/a/shop/**/.env)".to_owned()));
        assert!(rules.iter().any(|r| r.ends_with("/.git/**)")));
    }
}
