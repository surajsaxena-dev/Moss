//! The tool guard of an assistant turn. Enigma decides, never the assistant.
//!
//! Before each tool call (`before`), the guard checks:
//! - The tool is on the list of the session. The list depends on the mode: Plan has only the
//!   read tools and the question; Ask, Keep and Auto add `suggest_change`; a command tool
//!   (Bash) is there only with the consent "shell" and a mode that runs commands. The web, the
//!   subagents, the editors of Claude Code and every other tool are refused, and a skill or a
//!   tool of an MCP server is refused unless the user turned it on.
//! - Each path is inside the project (or the stage of dropped files), after its links, and is
//!   not a secret file.
//!
//! After a search (`after`), the guard removes each file name and each line that comes from a
//! secret file, so an assistant never sees a secret file, also when a search covers the whole
//! project.

use crate::secrets::{HIDE_SECRET_FILES, secret_reason};
use crate::util::real_of;
use serde_json::{Map, Value, json};
use std::collections::HashSet;
use std::path::{Component, Path, PathBuf};

/// The prefix of the tools of Moss (the in-process MCP server of a turn).
pub const MOSS_PREFIX: &str = "mcp__moss__";
/// The name of the plugin folder with the skills of a session.
pub const SKILLS_PLUGIN: &str = "moss-skills";
/// The name of the MCP server of Moss.
pub const MOSS_SERVER: &str = "moss";

/// Tools that Enigma never lets an assistant use, whatever the mode.
pub const DENIED_TOOLS: &[&str] = &[
    "Bash",
    "BashOutput",
    "KillShell",
    "Write",
    "Edit",
    "MultiEdit",
    "NotebookEdit",
    "WebFetch",
    "WebSearch",
    "TodoWrite",
    "Skill",
    "SlashCommand",
    "ExitPlanMode",
    "EnterWorktree",
    "Agent",
    "Task",
    "Workflow",
];

#[derive(Debug, Clone)]
pub struct Decision {
    pub allow: bool,
    pub tool: String,
    /// The path or the target of the call, relative to the project when possible.
    pub target: Option<String>,
    pub reason: Option<String>,
    pub code: Option<&'static str>,
}

impl Decision {
    fn yes(tool: &str, target: Option<String>) -> Self {
        Self { allow: true, tool: tool.to_owned(), target, reason: None, code: None }
    }

    fn no(tool: &str, target: Option<String>, code: &'static str, reason: impl Into<String>) -> Self {
        Self { allow: false, tool: tool.to_owned(), target, reason: Some(reason.into()), code: Some(code) }
    }
}

#[derive(Debug, Clone, Default)]
pub struct GuardOptions {
    /// The real path of the project.
    pub repo_root: PathBuf,
    /// The empty working folder of the run. A relative path starts here, outside the project.
    pub run_dir: PathBuf,
    /// The names of the tools of Moss that this turn has, without the prefix.
    pub moss_tools: Vec<String>,
    /// The built-in tools of the turn.
    pub builtin_tools: Vec<String>,
    /// Real paths of more folders that the assistant may read: the stage of dropped files.
    pub read_roots: Vec<PathBuf>,
    /// The skills that the user turned on. The user answers each use.
    pub skills: Vec<String>,
    /// The real path of the copies of those skills: the assistant may read them.
    pub skills_root: Option<PathBuf>,
    /// The MCP servers that the user turned on. The user answers each call.
    pub mcp_servers: Vec<String>,
}

pub struct Guard {
    root: PathBuf,
    run_dir: PathBuf,
    moss_tools: HashSet<String>,
    builtins: HashSet<String>,
    read_roots: Vec<PathBuf>,
    skills: HashSet<String>,
    skills_root: Option<PathBuf>,
    servers: HashSet<String>,
}

/// The server and the tool of a name like `mcp__server__tool`.
pub fn mcp_parts(tool: &str) -> Option<(&str, &str)> {
    let rest = tool.strip_prefix("mcp__")?;
    let ok = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '-';
    // The shortest server name (one character at least) that "__" follows, with a tool after it.
    for (at, _) in rest.char_indices().skip(1) {
        if !rest[..at].chars().all(ok) {
            return None;
        }
        if rest[at..].starts_with("__") && rest.len() > at + 2 {
            return Some((&rest[..at], &rest[at + 2..]));
        }
    }
    None
}

/// The fixed folder part of a glob pattern.
fn glob_base(pattern: &str) -> String {
    let fixed: Vec<&str> = pattern.split('/').take_while(|p| !p.contains(['*', '?', '[', ']', '{', '}'])).collect();
    let joined = fixed.join("/");
    if joined.is_empty() { if pattern.starts_with('/') { "/".to_owned() } else { ".".to_owned() } } else { joined }
}

fn normalize(path: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

fn relative(from: &Path, abs: &Path) -> String {
    abs.strip_prefix(from)
        .map(|p| p.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect::<Vec<_>>().join("/"))
        .unwrap_or_default()
}

impl Guard {
    pub fn new(o: GuardOptions) -> Self {
        Self {
            root: o.repo_root,
            run_dir: o.run_dir,
            moss_tools: o.moss_tools.into_iter().map(|t| format!("{MOSS_PREFIX}{t}")).collect(),
            builtins: o.builtin_tools.into_iter().collect(),
            read_roots: o.read_roots,
            skills: o.skills.into_iter().collect(),
            skills_root: o.skills_root,
            servers: o.mcp_servers.into_iter().collect(),
        }
    }

    pub fn repo_root(&self) -> &Path {
        &self.root
    }

    fn secret(&self, rel: &str) -> Option<String> {
        if HIDE_SECRET_FILES { secret_reason(rel) } else { None }
    }

    /// Check one path. A relative path starts at the run folder, which is outside the project.
    fn check_path(&self, tool: &str, raw: Option<&Value>, optional: bool) -> Decision {
        let raw = match raw {
            None | Some(Value::Null) => None,
            Some(Value::String(s)) if s.is_empty() => None,
            Some(Value::String(s)) => Some(s.as_str()),
            Some(_) => return Decision::no(tool, None, "E_PATH", "The path is not valid."),
        };
        let Some(raw) = raw else {
            return if optional {
                Decision::yes(tool, None)
            } else {
                Decision::no(tool, None, "E_PATH", "The tool needs a path in the project.")
            };
        };
        if raw.contains('\0') {
            return Decision::no(tool, None, "E_PATH", "The path is not valid.");
        }
        let joined = if Path::new(raw).is_absolute() { PathBuf::from(raw) } else { self.run_dir.join(raw) };
        let abs = real_of(&normalize(&joined));
        if let Some(sr) = &self.skills_root
            && abs.starts_with(sr)
        {
            return Decision::yes(tool, Some(format!("skill:{}", relative(sr, &abs))));
        }
        if let Some(stage) = self.read_roots.iter().find(|r| abs.starts_with(r)) {
            return Decision::yes(tool, Some(format!("stage:{}", relative(stage, &abs))));
        }
        if !abs.starts_with(&self.root) {
            return Decision::no(
                tool,
                Some(crate::util::cut(raw, 200)),
                "E_PATH",
                format!(
                    "Moss lets the assistant read only the project at {}. Use an absolute path in it.",
                    self.root.display()
                ),
            );
        }
        let rel = relative(&self.root, &abs);
        if !rel.is_empty()
            && let Some(why) = self.secret(&rel)
        {
            return Decision::no(
                tool,
                Some(rel),
                "E_SECRET_FILE",
                format!("Moss does not let the assistant read this path. {why}"),
            );
        }
        Decision::yes(tool, Some(if rel.is_empty() { ".".to_owned() } else { rel }))
    }

    /// Before a tool runs.
    pub fn before(&self, tool: &str, input: &Value) -> Decision {
        let empty = Map::new();
        let args = input.as_object().unwrap_or(&empty);
        if tool.starts_with(MOSS_PREFIX) {
            return if self.moss_tools.contains(tool) {
                Decision::yes(tool, None)
            } else {
                Decision::no(tool, None, "E_DENIED", "This tool of Moss does not exist, or this mode does not have it.")
            };
        }
        // A tool of an MCP server that the user turned on. The user answers each call.
        if let Some((server, name)) = mcp_parts(tool) {
            return if self.servers.contains(server) {
                Decision::yes(tool, Some(crate::util::cut(&format!("{server}.{name}"), 200)))
            } else {
                Decision::no(tool, None, "E_DENIED", format!("The MCP server \"{server}\" is off in this session."))
            };
        }
        if !self.builtins.contains(tool) {
            return Decision::no(tool, None, "E_DENIED", format!("Moss does not let the assistant use the tool \"{tool}\"."));
        }
        match tool {
            "Read" => self.check_path(tool, args.get("file_path"), false),
            "Grep" => {
                let path = self.check_path(tool, args.get("path"), true);
                if !path.allow {
                    return path;
                }
                if let Some(Value::String(glob)) = args.get("glob")
                    && self.secret(glob.strip_prefix("**/").unwrap_or(glob)).is_some()
                {
                    return Decision::no(tool, Some(glob.clone()), "E_SECRET_FILE", "The search names a secret file.");
                }
                path
            }
            "Glob" => {
                let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or("");
                if Path::new(pattern).is_absolute() {
                    let base = self.check_path(tool, Some(&json!(glob_base(pattern))), false);
                    if !base.allow {
                        return base;
                    }
                } else if pattern.split('/').any(|p| p == "..") {
                    return Decision::no(tool, Some(pattern.to_owned()), "E_PATH", "A pattern must not use \"..\".");
                }
                self.check_path(tool, args.get("path"), true)
            }
            // Only a session with the consent "shell" and a mode that runs commands has this.
            // The user answers each call, or the Auto mode checks it (see `autocmd`).
            "Bash" => {
                let command = args.get("command").and_then(Value::as_str).unwrap_or("").trim();
                if command.is_empty() || command.contains('\0') {
                    return Decision::no(tool, None, "E_DENIED", "The command is empty.");
                }
                if args.get("run_in_background") == Some(&Value::Bool(true)) {
                    return Decision::no(
                        tool,
                        Some(crate::util::cut(command, 200)),
                        "E_DENIED",
                        "Moss does not run a command in the background.",
                    );
                }
                Decision::yes(tool, Some(crate::util::cut(command, 200)))
            }
            "AskUserQuestion" => Decision::yes(tool, None),
            // A skill that the user turned on. The user answers each use.
            "Skill" => {
                let raw = args.get("skill").and_then(Value::as_str).unwrap_or("");
                let name = raw.strip_prefix(&format!("{SKILLS_PLUGIN}:")).unwrap_or(raw);
                if self.skills.contains(name) {
                    Decision::yes(tool, Some(name.to_owned()))
                } else {
                    Decision::no(
                        tool,
                        if raw.is_empty() { None } else { Some(crate::util::cut(raw, 200)) },
                        "E_DENIED",
                        format!("The skill \"{}\" is off in this session.", crate::util::cut(raw, 80)),
                    )
                }
            }
            _ => Decision::no(tool, None, "E_DENIED", format!("Moss does not let the assistant use the tool \"{tool}\".")),
        }
    }

    fn name_is_secret(&self, name: &str) -> bool {
        let abs = if Path::new(name).is_absolute() { PathBuf::from(name) } else { self.root.join(name) };
        if !abs.starts_with(&self.root) {
            return false;
        }
        let rel = relative(&self.root, &abs);
        !rel.is_empty() && self.secret(&rel).is_some()
    }

    /// True when a line starts with the path of a secret file.
    fn line_is_secret(&self, text: &str) -> bool {
        let root = self.root.to_string_lossy();
        if !text.starts_with(root.as_ref()) {
            return false;
        }
        let bytes = text.as_bytes();
        for i in root.len() + 1..=text.len() {
            let at_end = i == text.len();
            if at_end || bytes[i] == b':' || bytes[i] == b'-' {
                if !text.is_char_boundary(i) {
                    continue;
                }
                let rel = relative(&self.root, Path::new(&text[..i]));
                if !rel.is_empty() && !rel.starts_with("..") && self.secret(&rel).is_some() {
                    return true;
                }
            }
        }
        false
    }

    /// After a tool ran. Returns a new output and the number of removed names or lines, when the
    /// output of a search must change.
    pub fn after(&self, tool: &str, output: &Value) -> Option<(Value, usize)> {
        if tool != "Grep" && tool != "Glob" {
            return None;
        }
        let out = output.as_object()?;
        let mut removed = 0;
        let mut next = out.clone();
        if let Some(Value::Array(names)) = out.get("filenames") {
            let kept: Vec<Value> = names
                .iter()
                .filter(|f| f.as_str().is_none_or(|s| !self.name_is_secret(s)))
                .cloned()
                .collect();
            removed += names.len() - kept.len();
            if out.get("numFiles").is_some_and(Value::is_number) {
                next.insert("numFiles".to_owned(), json!(kept.len()));
            }
            next.insert("filenames".to_owned(), Value::Array(kept));
        }
        if let Some(Value::String(content)) = out.get("content") {
            let lines: Vec<&str> = content.split('\n').collect();
            let kept: Vec<&str> = lines
                .iter()
                .copied()
                .filter(|line| !self.line_is_secret(line) && !self.name_is_secret(line.split(':').next().unwrap_or("")))
                .collect();
            removed += lines.len() - kept.len();
            next.insert("content".to_owned(), Value::String(kept.join("\n")));
        }
        if removed > 0 { Some((Value::Object(next), removed)) } else { None }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Fixture {
        _dir: tempfile::TempDir,
        root: PathBuf,
        work: PathBuf,
        stage: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let (root, work, stage) = (base.join("repo"), base.join("work"), base.join("stage"));
        for d in [&root, &work, &stage] {
            std::fs::create_dir_all(d).unwrap();
        }
        std::fs::write(root.join("a.ts"), "x").unwrap();
        std::fs::write(root.join(".env"), "SECRET=1").unwrap();
        Fixture { _dir: dir, root, work, stage }
    }

    fn guard(f: &Fixture, builtins: &[&str], moss: &[&str]) -> Guard {
        Guard::new(GuardOptions {
            repo_root: f.root.clone(),
            run_dir: f.work.clone(),
            moss_tools: moss.iter().map(|s| (*s).to_owned()).collect(),
            builtin_tools: builtins.iter().map(|s| (*s).to_owned()).collect(),
            read_roots: vec![f.stage.clone()],
            skills: vec!["lint".to_owned()],
            skills_root: None,
            mcp_servers: vec!["docs".to_owned()],
        })
    }

    #[test]
    fn reads_stay_in_the_project() {
        let f = fixture();
        let g = guard(&f, &["Read", "Grep", "Glob"], &[]);
        let read = |p: &str| g.before("Read", &json!({ "file_path": p }));
        assert!(read(&f.root.join("a.ts").to_string_lossy()).allow);
        let d = read(&f.root.join(".env").to_string_lossy());
        assert!(!d.allow && d.code == Some("E_SECRET_FILE"));
        assert_eq!(read("/etc/passwd").code, Some("E_PATH"));
        assert_eq!(read("a.ts").code, Some("E_PATH"), "a relative path starts outside the project");
        assert_eq!(read("").code, Some("E_PATH"));
        let stage = g.before("Read", &json!({ "file_path": f.stage.join("f.txt").to_string_lossy() }));
        assert!(stage.allow && stage.target.as_deref() == Some("stage:f.txt"));
        // A link out of the project does not pass.
        std::os::unix::fs::symlink("/etc", f.root.join("etc-link")).unwrap();
        assert!(!read(&f.root.join("etc-link/hosts").to_string_lossy()).allow);
        // ".." does not pass.
        assert!(!read(&format!("{}/../work/x", f.root.display())).allow);
        assert!(g.before("Grep", &json!({ "path": f.root.to_string_lossy(), "glob": "**/.env" })).code == Some("E_SECRET_FILE"));
        assert!(g.before("Grep", &json!({ "pattern": "x" })).allow);
        assert!(!g.before("Glob", &json!({ "pattern": "/etc/*" })).allow);
        assert!(!g.before("Glob", &json!({ "pattern": "../*" })).allow);
        assert!(g.before("Glob", &json!({ "pattern": "**/*.ts", "path": f.root.to_string_lossy() })).allow);
    }

    #[test]
    fn refuses_the_web_subagents_and_unknown_tools() {
        let f = fixture();
        let g = guard(&f, &["Read", "Grep", "Glob"], &["suggest_change"]);
        for tool in ["WebFetch", "WebSearch", "Agent", "Task", "Write", "Edit", "Bash", "Skill", "TodoWrite", "Workflow", "Nope"] {
            assert!(!g.before(tool, &json!({ "command": "ls", "skill": "lint" })).allow, "{tool}");
        }
        assert!(g.before("mcp__moss__suggest_change", &json!({})).allow);
        assert!(!g.before("mcp__moss__other", &json!({})).allow);
        // An MCP server that is off.
        assert!(!g.before("mcp__github__create_issue", &json!({})).allow);
        let on = g.before("mcp__docs__search", &json!({}));
        assert!(on.allow && on.target.as_deref() == Some("docs.search"));
    }

    #[test]
    fn plan_has_no_suggest_tool_and_no_command() {
        let f = fixture();
        let plan = guard(&f, &["Read", "Grep", "Glob", "AskUserQuestion"], &[]);
        assert!(!plan.before("mcp__moss__suggest_change", &json!({})).allow);
        assert!(!plan.before("Bash", &json!({ "command": "ls" })).allow);
        assert!(plan.before("AskUserQuestion", &json!({})).allow);
    }

    #[test]
    fn commands_and_skills() {
        let f = fixture();
        let g = guard(&f, &["Read", "Bash", "Skill"], &[]);
        assert!(g.before("Bash", &json!({ "command": "git status" })).allow);
        assert!(!g.before("Bash", &json!({ "command": "  " })).allow);
        assert!(!g.before("Bash", &json!({ "command": "sleep 9", "run_in_background": true })).allow);
        assert!(g.before("Skill", &json!({ "skill": "moss-skills:lint" })).allow);
        assert!(g.before("Skill", &json!({ "skill": "lint" })).allow);
        assert!(!g.before("Skill", &json!({ "skill": "deploy" })).allow);
    }

    #[test]
    fn mcp_names() {
        assert_eq!(mcp_parts("mcp__docs__search"), Some(("docs", "search")));
        assert_eq!(mcp_parts("mcp__my_server__a_b"), Some(("my_server", "a_b")));
        assert_eq!(mcp_parts("mcp__a"), None);
        assert_eq!(mcp_parts("Read"), None);
        assert_eq!(mcp_parts("mcp____x"), None);
    }

    #[test]
    fn search_results_lose_secret_lines() {
        let f = fixture();
        let g = guard(&f, &["Grep", "Glob"], &[]);
        let root = f.root.to_string_lossy();
        let out = json!({
            "filenames": [format!("{root}/a.ts"), format!("{root}/.env"), ".env"],
            "numFiles": 3,
            "content": format!("{root}/a.ts:1:ok\n{root}/.env:1:SECRET=1\n.env:2:SECRET=2\n{root}/a.ts-3-context")
        });
        let (next, removed) = g.after("Grep", &out).unwrap();
        assert_eq!(removed, 4);
        assert_eq!(next["numFiles"], 1);
        assert_eq!(next["filenames"].as_array().unwrap().len(), 1);
        assert!(!next["content"].as_str().unwrap().contains("SECRET"));
        assert!(g.after("Grep", &json!({ "filenames": [format!("{root}/a.ts")] })).is_none());
        assert!(g.after("Read", &out).is_none());
    }
}
