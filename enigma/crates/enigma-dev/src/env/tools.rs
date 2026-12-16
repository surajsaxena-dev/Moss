//! Tools on this computer (`findTools` of Rumi). The doctor runs only the version command of a tool,
//! in the root folder `/` (not in the project), with a clean environment: PATH and HOME, and the
//! settings that turn the downloads of the tools off. It never runs a fix, a script or a build.

use super::requirements::re;
use super::types::{ToolFound, ToolId};
use super::version::parse_version;
use enigma_core::BoxFuture;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

/// Runs a program and gives (stdout, stderr), or None when it did not start, took too long, printed
/// too much or ended by a signal. A program that prints its version and ends with an error code still
/// gives its output. Tests give a fake runner.
pub type Runner = Arc<dyn Fn(PathBuf, Vec<String>) -> BoxFuture<Option<(String, String)>> + Send + Sync>;

/// The programs of each tool, in the order to try, and the arguments that print the version.
fn programs(tool: ToolId) -> (&'static [&'static str], &'static [&'static str]) {
    match tool {
        ToolId::Node => (&["node"], &["-v"]),
        ToolId::Pnpm => (&["pnpm"], &["-v"]),
        ToolId::Npm => (&["npm"], &["-v"]),
        ToolId::Yarn => (&["yarn"], &["-v"]),
        ToolId::Bun => (&["bun"], &["--version"]),
        ToolId::Deno => (&["deno"], &["--version"]),
        ToolId::Python => (&["python3", "python"], &["--version"]),
        ToolId::Uv => (&["uv"], &["--version"]),
        ToolId::Poetry => (&["poetry"], &["--version"]),
        // Java prints its version to stderr.
        ToolId::Java => (&["java"], &["-version"]),
        ToolId::Gradle => (&["gradle"], &["--version"]),
        ToolId::Maven => (&["mvn"], &["-v"]),
        ToolId::Go => (&["go"], &["version"]),
        ToolId::Dlv => (&["dlv"], &["version"]),
        ToolId::Rust => (&["rustc"], &["--version"]),
        // Only the version of the program. "docker version" and "docker info" ask the daemon.
        ToolId::Docker => (&["docker"], &["--version"]),
        ToolId::Git => (&["git"], &["--version"]),
    }
}

/// The environment of a version command: PATH and HOME, and no secrets. The other values only turn
/// off downloads: of a Go toolchain, of a Rust toolchain, and of a package manager through corepack.
/// PATH is the PATH of Enigma with the usual folders of tools after it, so a shim (`#!/usr/bin/env
/// node`) finds its program even when Moss was started from the Finder.
pub fn run_env(home: &Path) -> Vec<(String, String)> {
    let path = std::env::join_paths(crate::util::search_path(home))
        .ok()
        .and_then(|p| p.into_string().ok())
        .unwrap_or_else(|| "/usr/bin:/bin:/usr/sbin:/sbin".to_owned());
    vec![
        ("PATH".to_owned(), path),
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("GOTOOLCHAIN".to_owned(), "local".to_owned()),
        ("RUSTUP_AUTO_INSTALL".to_owned(), "0".to_owned()),
        ("COREPACK_ENABLE_NETWORK".to_owned(), "0".to_owned()),
    ]
}

/// The real runner: a 5 s limit, 256 KB of output, in `/`, with `run_env`.
pub fn default_runner(home: PathBuf) -> Runner {
    Arc::new(move |program, args| {
        let env = run_env(&home);
        Box::pin(async move {
            let ran = crate::util::run(&program, &args, Path::new("/"), &env, Duration::from_secs(5), 256 * 1024).await.ok()?;
            // A program that a signal ended gives nothing.
            ran.code?;
            Some((ran.stdout, ran.stderr))
        })
    })
}

/// On macOS, /usr/bin/git and /usr/bin/python3 only start the developer tools. When the developer
/// tools are not there, they open a dialog that offers an install. So Moss runs them only when the
/// tools are there.
fn developer_tools_ready(full: &Path) -> bool {
    if !cfg!(target_os = "macos") || full.parent() != Some(Path::new("/usr/bin")) {
        return true;
    }
    let name = full.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if name != "git" && name != "python3" {
        return true;
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Some(dir) = std::env::var_os("DEVELOPER_DIR") {
        roots.push(PathBuf::from(dir));
    }
    if let Ok(real) = std::fs::canonicalize("/var/db/xcode_select_link") {
        roots.push(real);
    }
    roots.push(PathBuf::from("/Library/Developer/CommandLineTools"));
    roots.push(PathBuf::from("/Applications/Xcode.app/Contents/Developer"));
    roots.iter().any(|root| root.join("usr/bin").join(name).exists())
}

static LEGACY_JAVA: LazyLock<Regex> = LazyLock::new(|| re(r"^1\.([0-9]+)\.([0-9]+)(?:_([0-9]+))?"));
static JAVA_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r#"version "([^"]+)""#));

/// The version of Java: the old form "1.8.0_392" becomes "8.0.392".
fn java_version(raw: &str) -> Option<String> {
    if let Some(m) = LEGACY_JAVA.captures(raw) {
        return Some(format!("{}.{}.{}", &m[1], &m[2], m.get(3).map_or("0", |g| g.as_str())));
    }
    parse_version(raw)
}

/// The version in the output of a version command.
fn version_of(tool: ToolId, stdout: &str, stderr: &str) -> Option<String> {
    static GRADLE: LazyLock<Regex> = LazyLock::new(|| re(r"Gradle ([0-9]+(?:\.[0-9]+)*)"));
    static GO: LazyLock<Regex> = LazyLock::new(|| re(r"go version go([0-9]+(?:\.[0-9]+)*)"));
    static DLV: LazyLock<Regex> = LazyLock::new(|| re(r"Version:\s*v?([0-9]+(?:\.[0-9]+)*)"));
    static DENO: LazyLock<Regex> = LazyLock::new(|| re(r"deno ([0-9]+(?:\.[0-9]+)*)"));
    let text = format!("{stdout}\n{stderr}");
    if tool == ToolId::Java
        && let Some(m) = JAVA_VERSION.captures(&format!("{stderr}\n{stdout}")) {
            return java_version(&m[1]);
        }
    let special: Option<&Regex> = match tool {
        ToolId::Gradle => Some(&GRADLE),
        ToolId::Go => Some(&GO),
        ToolId::Dlv => Some(&DLV),
        ToolId::Deno => Some(&DENO),
        _ => None,
    };
    if let Some(m) = special.and_then(|r| r.captures(&text)) {
        return parse_version(&m[1]);
    }
    parse_version(stdout).or_else(|| parse_version(stderr))
}

async fn find_one(tool: ToolId, dirs: &[PathBuf], run: &Runner) -> Option<ToolFound> {
    let (names, args) = programs(tool);
    for name in names {
        let Some(full) = crate::util::find_program(name, dirs) else { continue };
        if !developer_tools_ready(&full) {
            continue;
        }
        let program = full.file_name().and_then(|n| n.to_str()).unwrap_or(name).to_owned();
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        let Some((stdout, stderr)) = run(full, args).await else {
            return Some(ToolFound { tool, version: None, program });
        };
        // /usr/bin/java of macOS is there with no Java: it only prints this.
        if tool == ToolId::Java && format!("{stdout}{stderr}").to_lowercase().contains("unable to locate a java runtime") {
            return None;
        }
        return Some(ToolFound { tool, version: version_of(tool, &stdout, &stderr), program });
    }
    None
}

/// Find tools in the folders `dirs` (only absolute folders count) and read their versions. A tool
/// that Moss does not find is not in the result. The program of a result is the file name only.
pub async fn find_tools(tools: &[ToolId], dirs: &[PathBuf], run: &Runner) -> Vec<ToolFound> {
    let search: Vec<PathBuf> = dirs.iter().filter(|d| d.is_absolute()).cloned().collect();
    let mut unique: Vec<ToolId> = Vec::new();
    for t in tools {
        if !unique.contains(t) {
            unique.push(*t);
        }
    }
    let search = Arc::new(search);
    let mut set = tokio::task::JoinSet::new();
    for (i, tool) in unique.iter().copied().enumerate() {
        let (search, run) = (search.clone(), run.clone());
        set.spawn(async move { (i, find_one(tool, &search, &run).await) });
    }
    let mut found: Vec<(usize, ToolFound)> = Vec::new();
    while let Some(done) = set.join_next().await {
        if let Ok((i, Some(f))) = done {
            found.push((i, f));
        }
    }
    found.sort_by_key(|(i, _)| *i);
    found.into_iter().map(|(_, f)| f).collect()
}
