//! Updates of the assistant tools: Claude Code and Codex (from the npm registry), the Antigravity CLI
//! (it updates itself), and the assistant extensions of the VS Code room (from Open VSX) (`updates.ts`
//! of Rumi).
//!
//! - The installed version of a program comes from `<program> --version`, in a small environment.
//! - The installed version of an extension comes from the package.json of its folder in the room. Moss
//!   runs no extension.
//! - Moss asks a registry only for a tool that is installed. A request names only the tool: nothing of
//!   a project goes with it.
//! - Moss never runs an update. It shows the official command.

use super::cancel::Cancel;
use super::net::{JsonRequest, NPM_HOSTS, Net, OPEN_VSX_HOSTS};
use super::versions::{Ecosystem, compare_versions, is_semver};
use crate::util::{find_program, run};
use enigma_core::{BoxFuture, Result};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProgramId {
    ClaudeCode,
    Codex,
    Antigravity,
}

struct NpmTool {
    id: &'static str,
    program: ProgramId,
    tool: &'static str,
    pkg: &'static str,
}

const NPM_TOOLS: &[NpmTool] = &[
    NpmTool { id: "claude-code", program: ProgramId::ClaudeCode, tool: "Claude Code", pkg: "@anthropic-ai/claude-code" },
    NpmTool { id: "codex", program: ProgramId::Codex, tool: "Codex", pkg: "@openai/codex" },
];

/// Programs that update themselves, with no registry that Moss can ask: Moss tells the installed
/// version and the official command.
const SELF_TOOLS: &[(&str, ProgramId, &str, &str)] =
    &[("antigravity", ProgramId::Antigravity, "Antigravity CLI", "agy update")];

/// The assistant extensions of the room, with the label of each provider.
const ASSIST_EXTENSIONS: &[(&str, &str)] = &[
    ("Anthropic.claude-code", "Claude"),
    ("openai.chatgpt", "ChatGPT"),
    ("google.gemini-cli-vscode-ide-companion", "Gemini"),
];

/// The words for an extension: its update is a new install in the room.
pub const ROOM_COMMAND: &str = "Install again in the room.";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum UpdateSource {
    #[serde(rename = "npm")]
    Npm,
    #[serde(rename = "open-vsx")]
    OpenVsx,
    /// The program updates itself.
    #[serde(rename = "self")]
    SelfUpdating,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ToolUpdate {
    /// "claude-code", "codex", "antigravity", or the id of an extension ("Anthropic.claude-code").
    pub id: String,
    pub tool: String,
    pub source: UpdateSource,
    pub installed: Option<String>,
    pub latest: Option<String>,
    pub update: bool,
    /// The official update command, or what to do. Null when the tool is not installed.
    pub command: Option<String>,
    /// Why Moss cannot tell the latest version, or null.
    pub problem: Option<String>,
}

pub trait ToolProbe: Send + Sync {
    /// The version of an installed program, or None when it is not there.
    fn installed(&self, id: ProgramId) -> BoxFuture<Option<String>>;
    /// The extension folders of the room kinds that get their extensions from Open VSX.
    fn extension_dirs(&self) -> Vec<PathBuf>;
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
}

static VERSION_OUT: LazyLock<Regex> = LazyLock::new(|| re(r"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"));
static EXT_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^\d{1,9}\.\d{1,9}\.\d{1,9}([-+][0-9A-Za-z.-]{1,30})?$"));

/// The programs and the room of this Mac.
pub struct LocalProbe {
    home: PathBuf,
    data_dir: PathBuf,
    /// The folders to search for the programs, in place of the PATH of Enigma (a test sets them).
    dirs: Option<Vec<PathBuf>>,
}

impl LocalProbe {
    pub fn new(home: PathBuf, data_dir: PathBuf) -> Self {
        Self { home, data_dir, dirs: None }
    }

    #[cfg(test)]
    fn searching(mut self, dirs: Vec<PathBuf>) -> Self {
        self.dirs = Some(dirs);
        self
    }

    /// The `--version` of a program, in a small environment, in the home folder (never in a project).
    async fn version_of(home: PathBuf, dirs: Option<Vec<PathBuf>>, name: &'static str, extra_dirs: bool) -> Option<String> {
        let dirs = dirs.unwrap_or_else(|| {
            let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
                .map(|p| std::env::split_paths(&p).filter(|d| !d.as_os_str().is_empty()).collect())
                .unwrap_or_default();
            dirs.extend([home.join(".local/bin"), home.join(".claude/local"), PathBuf::from("/opt/homebrew/bin"), PathBuf::from("/usr/local/bin")]);
            dirs
        });
        let program = find_program(name, &dirs)?;
        let bin = program.parent().map(Path::to_path_buf).unwrap_or_default();
        // The npm launcher of Codex needs `node` next to it or on the PATH.
        let mut path = vec![bin.to_string_lossy().into_owned()];
        if extra_dirs {
            path.extend(["/opt/homebrew/bin".to_owned(), "/usr/local/bin".to_owned()]);
        }
        path.extend(["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(str::to_owned));
        let env = vec![
            ("PATH".to_owned(), path.join(":")),
            ("HOME".to_owned(), home.to_string_lossy().into_owned()),
            ("LANG".to_owned(), "en_US.UTF-8".to_owned()),
            ("TERM".to_owned(), "dumb".to_owned()),
            ("NO_COLOR".to_owned(), "1".to_owned()),
            ("DISABLE_AUTOUPDATER".to_owned(), "1".to_owned()),
        ];
        let out = run(&program, &["--version".to_owned()], &home, &env, Duration::from_secs(15), 64 * 1024).await.ok()?;
        if out.code != Some(0) {
            return None;
        }
        VERSION_OUT.captures(&out.stdout).map(|c| c[1].to_owned())
    }
}

impl ToolProbe for LocalProbe {
    fn installed(&self, id: ProgramId) -> BoxFuture<Option<String>> {
        let (home, dirs) = (self.home.clone(), self.dirs.clone());
        Box::pin(async move {
            match id {
                ProgramId::ClaudeCode => Self::version_of(home, dirs, "claude", false).await,
                ProgramId::Codex => Self::version_of(home, dirs, "codex", true).await,
                ProgramId::Antigravity => Self::version_of(home, dirs, "agy", false).await,
            }
        })
    }

    fn extension_dirs(&self) -> Vec<PathBuf> {
        ["openvscode-server", "code-server"].iter().map(|k| self.data_dir.join("vscode").join(k).join("extensions")).collect()
    }
}

fn newer(a: &str, b: &str) -> bool {
    let parts = |v: &str| -> Vec<u64> { v.splitn(4, ['.', '+', '-']).take(3).map(|p| p.parse().unwrap_or(0)).collect() };
    let (pa, pb) = (parts(a), parts(b));
    for i in 0..3 {
        let (x, y) = (pa.get(i).copied().unwrap_or(0), pb.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

/// The newest version of each known extension in an extensions folder. Each extension has a folder
/// "<publisher>.<name>-<version>" (and the platform for a build of one platform) with its package.json.
/// The folders that the file ".obsolete" names are removed extensions that the program deletes later.
pub fn installed_versions(dir: &Path) -> HashMap<String, String> {
    let mut found: HashMap<String, String> = HashMap::new();
    let Ok(names) = std::fs::read_dir(dir) else { return found };
    let obsolete: HashSet<String> = std::fs::read(dir.join(".obsolete"))
        .ok()
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.as_object().map(|o| o.iter().filter(|(_, v)| **v == Value::Bool(true)).map(|(k, _)| k.clone()).collect()))
        .unwrap_or_default();
    for entry in names.flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        let lower = name.to_lowercase();
        let Some((id, _)) = ASSIST_EXTENSIONS.iter().find(|(id, _)| lower.starts_with(&format!("{}-", id.to_lowercase()))) else { continue };
        if obsolete.contains(&name) {
            continue;
        }
        let file = entry.path().join("package.json");
        let Ok(meta) = std::fs::metadata(&file) else { continue };
        if meta.len() > 1024 * 1024 {
            continue;
        }
        let Some(pkg) = std::fs::read(&file).ok().and_then(|b| serde_json::from_slice::<Value>(&b).ok()) else { continue };
        let (Some(publisher), Some(pkg_name), Some(version)) = (
            pkg.get("publisher").and_then(Value::as_str),
            pkg.get("name").and_then(Value::as_str),
            pkg.get("version").and_then(Value::as_str),
        ) else {
            continue;
        };
        if !EXT_VERSION.is_match(version) || format!("{publisher}.{pkg_name}").to_lowercase() != id.to_lowercase() {
            continue;
        }
        let key = (*id).to_owned();
        if found.get(&key).is_none_or(|seen| newer(version, seen)) {
            found.insert(key, version.to_owned());
        }
    }
    found
}

async fn latest_of(net: &Net, url: &str, hosts: &[&str], label: &str, max: usize, cancel: &Cancel) -> Result<(Option<String>, Option<String>)> {
    match net.fetch_json(&JsonRequest::get(url, hosts, label, max), cancel).await {
        Ok(json) => {
            let version = json.as_ref().and_then(|j| j.get("version")).and_then(Value::as_str).filter(|v| v.len() <= 100 && is_semver(v));
            Ok(match version {
                Some(v) => (Some(v.to_owned()), None),
                None => (None, Some(format!("{label} did not give a version."))),
            })
        }
        Err(e) if e.code == "E_CANCELLED" => Err(e),
        Err(e) => Ok((None, Some(e.message))),
    }
}

fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

/// The installed and the latest version of each tool, and the update command. `registry` replaces the
/// base addresses in a test: (npm, open vsx).
pub async fn check_updates(probe: &Arc<dyn ToolProbe>, net: &Arc<Net>, cancel: &Cancel, registry: Option<(&str, &str)>) -> Result<Vec<ToolUpdate>> {
    let (npm_base, vsx_base) = registry.unwrap_or(("https://registry.npmjs.org", "https://open-vsx.org"));
    let mut out = Vec::new();
    for t in NPM_TOOLS {
        let installed = probe.installed(t.program).await;
        let mut u = ToolUpdate {
            id: t.id.to_owned(),
            tool: t.tool.to_owned(),
            source: UpdateSource::Npm,
            installed: installed.clone(),
            latest: None,
            update: false,
            command: None,
            problem: None,
        };
        if let Some(installed) = installed {
            let url = format!("{npm_base}/{}/latest", t.pkg);
            let (latest, problem) = latest_of(net, &url, NPM_HOSTS, "the npm registry", 2 * 1024 * 1024, cancel).await?;
            u.update = latest.as_deref().is_some_and(|l| compare_versions(Ecosystem::Npm, l, &installed) == Ordering::Greater);
            u.latest = latest;
            u.command = Some(format!("npm install -g {}@latest", t.pkg));
            u.problem = problem;
        }
        out.push(u);
    }
    for (id, program, tool, command) in SELF_TOOLS {
        let installed = probe.installed(*program).await;
        let here = installed.is_some();
        out.push(ToolUpdate {
            id: (*id).to_owned(),
            tool: (*tool).to_owned(),
            source: UpdateSource::SelfUpdating,
            installed,
            latest: None,
            update: false,
            command: here.then(|| (*command).to_owned()),
            problem: here.then(|| format!("{tool} updates itself, with no registry that Moss can ask. Run the command to check.")),
        });
    }
    let dirs = probe.extension_dirs();
    let folders: Vec<HashMap<String, String>> = tokio::task::spawn_blocking(move || dirs.iter().map(|d| installed_versions(d)).collect())
        .await
        .unwrap_or_default();
    for (id, label) in ASSIST_EXTENSIONS {
        // The oldest copy in the room counts: a new install updates it.
        let mut versions: Vec<&String> = folders.iter().filter_map(|f| f.get(*id)).collect();
        versions.sort_by(|a, b| compare_versions(Ecosystem::Npm, a, b));
        let installed = versions.first().map(|v| (*v).clone());
        let mut u = ToolUpdate {
            id: (*id).to_owned(),
            tool: format!("{label} extension"),
            source: UpdateSource::OpenVsx,
            installed: installed.clone(),
            latest: None,
            update: false,
            command: None,
            problem: None,
        };
        if let Some(installed) = installed {
            let (namespace, name) = id.split_once('.').unwrap_or((id, ""));
            let url = format!("{vsx_base}/api/{}/{}/latest", encode(namespace), encode(name));
            let (latest, problem) = latest_of(net, &url, OPEN_VSX_HOSTS, "Open VSX", 4 * 1024 * 1024, cancel).await?;
            u.update = latest.as_deref().is_some_and(|l| compare_versions(Ecosystem::Npm, l, &installed) == Ordering::Greater);
            u.latest = latest;
            u.command = Some(ROOM_COMMAND.to_owned());
            u.problem = problem;
        }
        out.push(u);
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::super::net::mock::{Reply, Server};
    use super::*;

    struct Fake {
        programs: HashMap<&'static str, &'static str>,
        dirs: Vec<PathBuf>,
    }

    impl ToolProbe for Fake {
        fn installed(&self, id: ProgramId) -> BoxFuture<Option<String>> {
            let key = match id {
                ProgramId::ClaudeCode => "claude",
                ProgramId::Codex => "codex",
                ProgramId::Antigravity => "agy",
            };
            let v = self.programs.get(key).map(|s| (*s).to_owned());
            Box::pin(async move { v })
        }
        fn extension_dirs(&self) -> Vec<PathBuf> {
            self.dirs.clone()
        }
    }

    fn extension(dir: &Path, folder: &str, publisher: &str, name: &str, version: &str) {
        let d = dir.join(folder);
        std::fs::create_dir_all(&d).unwrap();
        std::fs::write(d.join("package.json"), format!("{{\"publisher\":\"{publisher}\",\"name\":\"{name}\",\"version\":\"{version}\"}}")).unwrap();
    }

    #[test]
    fn reads_the_versions_of_the_extensions_of_the_room() {
        let dir = tempfile::tempdir().unwrap();
        let ext = dir.path();
        extension(ext, "anthropic.claude-code-2.0.1-darwin-arm64", "Anthropic", "claude-code", "2.0.1");
        extension(ext, "anthropic.claude-code-2.1.0-darwin-arm64", "Anthropic", "claude-code", "2.1.0");
        extension(ext, "anthropic.claude-code-1.0.0", "Anthropic", "claude-code", "1.0.0");
        extension(ext, "openai.chatgpt-9.0.0", "openai", "chatgpt", "9.0.0");
        extension(ext, "other.thing-1.0.0", "other", "thing", "1.0.0");
        // The folder does not match the package: left out.
        extension(ext, "google.gemini-cli-vscode-ide-companion-0.1.0", "evil", "x", "0.1.0");
        std::fs::write(ext.join(".obsolete"), "{\"openai.chatgpt-9.0.0\": true, \"anthropic.claude-code-1.0.0\": true}").unwrap();
        let found = installed_versions(ext);
        assert_eq!(found.get("Anthropic.claude-code").map(String::as_str), Some("2.1.0"));
        assert_eq!(found.len(), 1, "{found:?}");
    }

    #[tokio::test]
    async fn tells_which_tool_has_an_update_and_asks_only_installed_tools() {
        let server = Server::start(|r| match r.path.as_str() {
            "/@anthropic-ai/claude-code/latest" => Reply::json("{\"version\":\"2.0.5\"}"),
            "/@openai/codex/latest" => Reply::json("{\"version\":\"0.9.0\"}"),
            "/api/Anthropic/claude-code/latest" => Reply::json("{\"version\":\"2.2.0\"}"),
            _ => Reply::status(404),
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        extension(dir.path(), "anthropic.claude-code-2.1.0", "Anthropic", "claude-code", "2.1.0");
        let probe: Arc<dyn ToolProbe> = Arc::new(Fake {
            programs: HashMap::from([("claude", "2.0.1"), ("codex", "0.9.0"), ("agy", "1.2.3")]),
            dirs: vec![dir.path().to_path_buf(), dir.path().join("none")],
        });
        let net = Arc::new(Net::local().unwrap());
        let list = check_updates(&probe, &net, &Cancel::new(), Some((&server.base, &server.base))).await.unwrap();
        let by = |id: &str| list.iter().find(|t| t.id == id).unwrap().clone();
        let claude = by("claude-code");
        assert_eq!((claude.installed.as_deref(), claude.latest.as_deref(), claude.update), (Some("2.0.1"), Some("2.0.5"), true));
        assert_eq!(claude.command.as_deref(), Some("npm install -g @anthropic-ai/claude-code@latest"));
        assert!(!by("codex").update);
        let agy = by("antigravity");
        assert_eq!((agy.source, agy.latest, agy.update, agy.command.as_deref()), (UpdateSource::SelfUpdating, None, false, Some("agy update")));
        let ext = by("Anthropic.claude-code");
        assert!(ext.update && ext.source == UpdateSource::OpenVsx && ext.command.as_deref() == Some(ROOM_COMMAND));
        // No other extension is installed: no request for it.
        let seen: Vec<String> = server.requests().iter().map(|r| r.path.clone()).collect();
        assert_eq!(seen.len(), 3, "{seen:?}");
        assert!(seen.iter().all(|p| !p.contains("chatgpt") && !p.contains("gemini")));
        // The request names only the tool.
        assert!(server.requests().iter().all(|r| r.body.is_empty()));
    }

    #[tokio::test]
    async fn a_registry_that_fails_gives_a_problem_and_no_update() {
        let server = Server::start(|_| Reply::status(500)).await;
        let probe: Arc<dyn ToolProbe> = Arc::new(Fake { programs: HashMap::from([("claude", "2.0.1")]), dirs: vec![] });
        let net = Arc::new(Net::local().unwrap());
        let list = check_updates(&probe, &net, &Cancel::new(), Some((&server.base, &server.base))).await.unwrap();
        let claude = list.iter().find(|t| t.id == "claude-code").unwrap();
        assert!(!claude.update && claude.latest.is_none());
        assert_eq!(claude.problem.as_deref(), Some("the npm registry answered 500."));
        let codex = list.iter().find(|t| t.id == "codex").unwrap();
        assert!(codex.installed.is_none() && codex.command.is_none() && codex.problem.is_none());
    }

    #[tokio::test]
    async fn the_local_probe_reads_a_version_from_a_program_and_none_from_a_missing_one() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let bin = home.path().join(".local/bin");
        std::fs::create_dir_all(&bin).unwrap();
        let claude = bin.join("claude");
        std::fs::write(&claude, "#!/bin/sh\necho 'claude 9.8.7 (build)'\n").unwrap();
        std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
        let probe = LocalProbe::new(home.path().to_path_buf(), home.path().join("data")).searching(vec![bin.clone()]);
        assert_eq!(probe.installed(ProgramId::ClaudeCode).await.as_deref(), Some("9.8.7"));
        assert_eq!(probe.installed(ProgramId::Antigravity).await, None);
        assert_eq!(probe.extension_dirs().len(), 2);
    }
}
