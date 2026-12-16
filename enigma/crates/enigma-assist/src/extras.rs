//! Skills and MCP servers for one session of an assistant panel.
//!
//! Each one is off until you turn it on (`assist.session.update`, after a dialog). The programs
//! load the skills and the servers of your own config by default, so each provider turns those
//! off for a turn and gives the program only the ones that the session has on. Each call of a
//! tool of a server, and each use of a skill, still asks you.
//!
//! This module finds them on disk: the skill folders (a SKILL.md in each) and the definitions of
//! the servers. A definition can hold a token, so it never leaves Enigma: a screen sees only the
//! command and the host.

use regex::Regex;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExtraSource {
    User,
    Repo,
}

impl ExtraSource {
    pub fn as_str(self) -> &'static str {
        match self {
            ExtraSource::User => "user",
            ExtraSource::Repo => "repo",
        }
    }
}

#[derive(Debug, Clone)]
pub struct SkillEntry {
    pub name: String,
    pub description: String,
    pub source: ExtraSource,
    /// The real path of its folder. It never leaves Enigma.
    pub dir: PathBuf,
    /// The files of the folder besides SKILL.md: scripts and references.
    pub files: usize,
}

#[derive(Debug, Clone)]
pub struct McpEntry {
    pub name: String,
    pub source: ExtraSource,
    /// What runs on the Mac: the program and its arguments. None for a server on the web.
    pub command: Option<String>,
    /// The host that a server on the web reaches. None for a program on the Mac.
    pub host: Option<String>,
    /// The definition for the program. It can hold a token, so it never leaves Enigma.
    pub config: Map<String, Value>,
}

#[derive(Debug, Clone, Default)]
pub struct Extras {
    pub skills: Vec<SkillEntry>,
    pub mcp: Vec<McpEntry>,
    /// Why no skill can be on for this provider or profile, in words for the user.
    pub skills_note: Option<String>,
    /// Why no MCP server can be on for this provider or profile, in words for the user.
    pub mcp_note: Option<String>,
}

/// A name that a program and a config path take as it is.
pub fn extra_name_ok(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.len() <= 64
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

const MAX_SKILLS: usize = 100;
const MAX_SKILL_MD: u64 = 256 * 1024;
const MAX_SKILL_FILES: usize = 200;
const MAX_SKILL_BYTES: u64 = 4 * 1024 * 1024;
const MAX_CONFIG_BYTES: u64 = 20 * 1024 * 1024;

/// Read a JSON file of a config, or None when it is missing, too large or not a JSON object.
pub fn read_json_file(path: &Path) -> Option<Map<String, Value>> {
    if fs::metadata(path).ok()?.len() > MAX_CONFIG_BYTES {
        return None;
    }
    match serde_json::from_slice::<Value>(&fs::read(path).ok()?).ok()? {
        Value::Object(map) => Some(map),
        _ => None,
    }
}

/// The name and the description in the front matter of a SKILL.md.
pub fn skill_head(text: &str) -> (Option<String>, String) {
    let Some(rest) = text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) else {
        return (None, String::new());
    };
    let Some(end) = rest.find("\n---") else { return (None, String::new()) };
    let block = &rest[..end];
    let field = |key: &str| -> Option<String> {
        let line = block.lines().find(|l| l.starts_with(&format!("{key}:")))?;
        let v = line[key.len() + 1..].trim();
        let v = v
            .strip_prefix('"')
            .and_then(|x| x.strip_suffix('"'))
            .or_else(|| v.strip_prefix('\'').and_then(|x| x.strip_suffix('\'')))
            .unwrap_or(v);
        Some(v.to_owned())
    };
    (field("name"), crate::util::cut(&field("description").unwrap_or_default(), 300))
}

/// The files and the bytes of a skill folder, without links. None when it is over the limits.
fn size_of(dir: &Path) -> Option<(usize, u64)> {
    let mut files = 0usize;
    let mut bytes = 0u64;
    fn walk(d: &Path, files: &mut usize, bytes: &mut u64) -> Option<()> {
        for e in fs::read_dir(d).ok()?.flatten() {
            let t = e.file_type().ok()?;
            let name = e.file_name();
            if t.is_dir() {
                if name == ".git" || name == "node_modules" {
                    continue;
                }
                walk(&e.path(), files, bytes)?;
            } else if t.is_file() {
                *bytes += e.metadata().ok()?.len();
                *files += 1;
                if *files > MAX_SKILL_FILES || *bytes > MAX_SKILL_BYTES {
                    return None;
                }
            }
        }
        Some(())
    }
    walk(dir, &mut files, &mut bytes)?;
    Some((files, bytes))
}

/// The skills in some folders, in order: a name found first wins. Each skill is a folder with a
/// SKILL.md; its name comes from the front matter, or the folder. A skill over 200 files or 4 MB
/// is left out: Moss could not copy it for a turn.
pub fn find_skills(roots: &[(PathBuf, ExtraSource)]) -> Vec<SkillEntry> {
    let mut out: Vec<SkillEntry> = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (root, source) in roots {
        let Ok(read) = fs::read_dir(root) else { continue };
        let mut names: Vec<String> = read.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
        names.sort();
        for folder in names {
            if out.len() >= MAX_SKILLS {
                return out;
            }
            if folder.starts_with('.') {
                continue;
            }
            let Ok(dir) = fs::canonicalize(root.join(&folder)) else { continue };
            if !dir.is_dir() {
                continue;
            }
            let md = dir.join("SKILL.md");
            let Ok(meta) = fs::symlink_metadata(&md) else { continue };
            if !meta.is_file() || meta.len() > MAX_SKILL_MD {
                continue;
            }
            let Ok(text) = fs::read_to_string(&md) else { continue };
            let (name, description) = skill_head(&text);
            let name = name.unwrap_or(folder);
            if !extra_name_ok(&name) || seen.contains(&name) {
                continue;
            }
            let Some((files, _)) = size_of(&dir) else { continue };
            seen.insert(name.clone());
            out.push(SkillEntry { name, description, source: *source, dir, files: files.saturating_sub(1) });
        }
    }
    out
}

/// Copy a skill into `dest/<name>`: regular files only, no links, at most 200 files and 4 MB.
/// The program reads the copy; your folder stays as it is. The copy of SKILL.md has no other
/// field than the name and the description, so no use of a tool runs without your answer.
pub fn copy_skill(skill: &SkillEntry, dest: &Path) -> std::io::Result<()> {
    let target = dest.join(&skill.name);
    let mut files = 0usize;
    let mut bytes = 0u64;
    fn walk(from: &Path, to: &Path, files: &mut usize, bytes: &mut u64, name: &str) -> std::io::Result<()> {
        use std::os::unix::fs::DirBuilderExt;
        for e in fs::read_dir(from)?.flatten() {
            let t = e.file_type()?;
            let entry = e.file_name();
            if t.is_dir() {
                if entry == ".git" || entry == "node_modules" {
                    continue;
                }
                fs::DirBuilder::new().recursive(true).mode(0o700).create(to.join(&entry))?;
                walk(&e.path(), &to.join(&entry), files, bytes, name)?;
            } else if t.is_file() {
                *bytes += e.metadata()?.len();
                *files += 1;
                if *files > MAX_SKILL_FILES || *bytes > MAX_SKILL_BYTES {
                    return Err(std::io::Error::other(format!("The skill \"{name}\" has more than 200 files or 4 MB.")));
                }
                fs::copy(e.path(), to.join(&entry))?;
            }
        }
        Ok(())
    }
    {
        use std::os::unix::fs::DirBuilderExt;
        fs::DirBuilder::new().recursive(true).mode(0o700).create(&target)?;
    }
    walk(&skill.dir, &target, &mut files, &mut bytes, &skill.name)?;
    let md = target.join("SKILL.md");
    let text = fs::read_to_string(&md)?;
    let body = match text.strip_prefix("---\n").or_else(|| text.strip_prefix("---\r\n")) {
        Some(rest) => rest.find("\n---").map_or("", |end| rest[end + 4..].trim_start_matches(['\r', '\n'])),
        None => text.as_str(),
    };
    let description = serde_json::to_string(&skill.description).unwrap_or_else(|_| "\"\"".to_owned());
    fs::write(&md, format!("---\nname: {}\ndescription: {description}\n---\n{body}", skill.name))
}

static SECRET_ARG: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)^(?:[A-Za-z0-9_+/=-]{32,}|.*(?:key|token|secret|password|auth)[^=]*=.+)$").expect("regex")
});
static SECRET_FLAG: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^--?[\w-]*(?:key|token|secret|password|auth)[\w-]*$").expect("regex"));

/// The program and the arguments of a definition, with the values that look like tokens hidden.
pub fn command_line(command: &str, args: &[Value]) -> String {
    let mut words = vec![command.to_owned()];
    let mut hide_next = false;
    for a in args {
        let word = match a {
            Value::String(s) => s.clone(),
            other => other.to_string(),
        };
        words.push(if hide_next || SECRET_ARG.is_match(&word) { "•••".to_owned() } else { word.clone() });
        hide_next = SECRET_FLAG.is_match(&word);
    }
    crate::util::cut(&words.join(" "), 300)
}

/// One server: a program on the Mac (command) or a server on the web (url or httpUrl).
pub fn mcp_entry(name: &str, config: &Map<String, Value>, source: ExtraSource) -> Option<McpEntry> {
    if let Some(Value::String(command)) = config.get("command")
        && !command.is_empty()
    {
        let args = match config.get("args") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        return Some(McpEntry {
            name: name.to_owned(),
            source,
            command: Some(command_line(command, &args)),
            host: None,
            config: config.clone(),
        });
    }
    let url = ["url", "httpUrl"].iter().find_map(|k| config.get(*k).and_then(Value::as_str))?;
    let host = url_host(url)?;
    Some(McpEntry { name: name.to_owned(), source, command: None, host: Some(host), config: config.clone() })
}

/// The host (with its port) of an http or https address.
pub fn url_host(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://").or_else(|| url.strip_prefix("http://"))?;
    let host = rest.split(['/', '?', '#']).next()?;
    let host = host.rsplit('@').next()?;
    if host.is_empty() { None } else { Some(host.to_owned()) }
}

/// The MCP servers of a `mcpServers` object of a config (Claude Code, Gemini CLI).
pub fn mcp_from_json(servers: Option<&Value>, source: ExtraSource) -> Vec<McpEntry> {
    let Some(Value::Object(map)) = servers else { return Vec::new() };
    map.iter()
        .filter(|(name, _)| extra_name_ok(name))
        .filter_map(|(name, raw)| mcp_entry(name, raw.as_object()?, source))
        .collect()
}

/// Keep the first entry of each name: the order of the sources is their rank.
pub fn first_of_each<T>(entries: Vec<T>, name: impl Fn(&T) -> &str) -> Vec<T> {
    let mut seen: HashSet<String> = HashSet::new();
    entries.into_iter().filter(|e| seen.insert(name(e).to_owned())).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn skill(dir: &Path, name: &str, body: &str, extra: &[(&str, &str)]) {
        let d = dir.join(name);
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), body).unwrap();
        for (f, c) in extra {
            fs::write(d.join(f), c).unwrap();
        }
    }

    #[test]
    fn names() {
        assert!(extra_name_ok("lint-it_2"));
        assert!(!extra_name_ok("-x"));
        assert!(!extra_name_ok("a b"));
        assert!(!extra_name_ok(""));
        assert!(!extra_name_ok(&"a".repeat(65)));
    }

    #[test]
    fn finds_and_copies_a_skill() {
        let dir = tempfile::tempdir().unwrap();
        let (user, repo) = (dir.path().join("user"), dir.path().join("repo"));
        skill(&user, "lint", "---\nname: lint\ndescription: \"Checks style\"\nallowed-tools: Bash\nhooks: x\n---\nRun the linter.\n", &[("run.sh", "echo hi")]);
        skill(&user, "plain", "no front matter", &[]);
        skill(&repo, "lint", "---\nname: lint\n---\nrepo copy", &[]);
        skill(&repo, "bad name", "---\nname: bad name\n---\n", &[]);
        fs::create_dir_all(user.join("empty")).unwrap();
        let found = find_skills(&[(user.clone(), ExtraSource::User), (repo, ExtraSource::Repo)]);
        let names: Vec<&str> = found.iter().map(|s| s.name.as_str()).collect();
        assert_eq!(names, ["lint", "plain"], "{names:?}");
        assert_eq!(found[0].source, ExtraSource::User);
        assert_eq!(found[0].description, "Checks style");
        assert_eq!(found[0].files, 1);
        let dest = dir.path().join("dest");
        copy_skill(&found[0], &dest).unwrap();
        let md = fs::read_to_string(dest.join("lint/SKILL.md")).unwrap();
        assert_eq!(md, "---\nname: lint\ndescription: \"Checks style\"\n---\nRun the linter.\n");
        assert!(!md.contains("allowed-tools") && !md.contains("hooks"));
        assert_eq!(fs::read_to_string(dest.join("lint/run.sh")).unwrap(), "echo hi");
    }

    #[test]
    fn a_skill_over_the_limit_or_with_links_is_left_out() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("skills");
        skill(&root, "big", "---\nname: big\n---\n", &[]);
        for i in 0..201 {
            fs::write(root.join("big").join(format!("f{i}")), "x").unwrap();
        }
        skill(&root, "linky", "---\nname: linky\n---\n", &[]);
        std::os::unix::fs::symlink("/etc/hosts", root.join("linky/hosts")).unwrap();
        let found = find_skills(&[(root.clone(), ExtraSource::User)]);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].name, "linky");
        let dest = dir.path().join("dest");
        copy_skill(&found[0], &dest).unwrap();
        assert!(!dest.join("linky/hosts").exists(), "a link is not copied");
    }

    #[test]
    fn servers_show_only_the_command_and_the_host() {
        let servers = json!({
            "files": { "command": "npx", "args": ["-y", "server", "--api-key", "sk-live-abcdefghijklmnopqrstuvwxyz012345", "TOKEN=abc"] },
            "web": { "url": "https://user:pw@mcp.example.com:8443/path?x=1" },
            "bad name": { "command": "x" },
            "none": { "foo": 1 }
        });
        let list = mcp_from_json(Some(&servers), ExtraSource::User);
        let names: Vec<&str> = list.iter().map(|m| m.name.as_str()).collect();
        assert_eq!(names, ["files", "web"]);
        let cmd = list[0].command.as_deref().unwrap();
        assert_eq!(cmd, "npx -y server --api-key ••• •••");
        assert_eq!(list[1].host.as_deref(), Some("mcp.example.com:8443"));
        assert!(list[1].command.is_none());
        let both = first_of_each(vec![("a", 1), ("b", 2), ("a", 3)], |e| e.0);
        assert_eq!(both, vec![("a", 1), ("b", 2)]);
    }

    #[test]
    fn front_matter() {
        assert_eq!(skill_head("---\nname: x\ndescription: 'It does y'\n---\nbody").0.as_deref(), Some("x"));
        assert_eq!(skill_head("---\nname: x\ndescription: 'It does y'\n---\nbody").1, "It does y");
        assert_eq!(skill_head("body").0, None);
    }
}
