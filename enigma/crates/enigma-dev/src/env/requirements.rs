//! Requirements: the tools that a project needs, from its files (`requirementsOf` of Rumi). It reads
//! only small files of the root and of two levels of folders. It reads no `.env` file. Nothing runs.

use super::types::{Requirement, ToolId};
use super::version::java_major;
use regex::Regex;
use serde_json::Value;
use std::cell::Cell;
use std::collections::HashSet;
use std::sync::LazyLock;

/// Folders that do not tell what the project needs: packages, builds, tests and samples.
const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "vendor",
    "third_party",
    "target",
    "build",
    "dist",
    "out",
    "coverage",
    "venv",
    "env",
    "test",
    "tests",
    "testdata",
    "fixtures",
    "__fixtures__",
    "e2e",
    "examples",
    "example",
    "samples",
    "sample",
    "docs",
    "doc",
    "tmp",
    "temp",
];

/// Moss reads the files of the root and of two levels of folders (a monorepo).
const MAX_DEPTH: usize = 2;
const MAX_READS: usize = 80;
const MAX_TEXT: usize = 256 * 1024;

/// A fixed pattern. A pattern that does not compile is a bug that the tests catch.
#[allow(clippy::expect_used)]
pub(super) fn re(pattern: &str) -> Regex {
    Regex::new(pattern).expect("a fixed pattern")
}

pub fn base_of(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}

pub fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub fn depth_of(path: &str) -> usize {
    path.matches('/').count()
}

pub fn in_dir(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

/// True for a path that tells about the project: not too deep, not in a folder of tools or samples.
pub fn considered(path: &str) -> bool {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() - 1 > MAX_DEPTH {
        return false;
    }
    parts[..parts.len() - 1]
        .iter()
        .all(|p| !p.is_empty() && !p.starts_with('.') && !SKIP_DIRS.contains(&p.to_lowercase().as_str()))
}

/// The line without its comment: the text before the first "#".
fn no_hash(line: &str) -> &str {
    line.split('#').next().unwrap_or("")
}

/// The line without a "//" comment.
fn no_slashes(line: &str) -> &str {
    line.find("//").map_or(line, |i| &line[..i])
}

static WS_COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"\s+#.*$"));

/// The line without a comment that follows white space (for TOML).
fn no_ws_comment(line: &str) -> String {
    WS_COMMENT.replace(line, "").trim().to_owned()
}

/// The first line that is not empty and not a comment, and its number.
fn first_value(text: &str) -> Option<(String, u32)> {
    for (i, line) in text.split('\n').enumerate().take(50) {
        let value = no_hash(line).trim();
        if !value.is_empty() {
            return Some((value.to_owned(), i as u32 + 1));
        }
    }
    None
}

/// The number of the first line that matches, from a start index. 0 when no line matches.
fn line_of(lines: &[&str], re: &Regex, from: usize) -> u32 {
    lines.iter().enumerate().skip(from).find(|(_, l)| re.is_match(l)).map_or(0, |(i, _)| i as u32 + 1)
}

/// A TOML section header: "[project]", "[[tool.uv.index]]".
static SECTION: LazyLock<Regex> = LazyLock::new(|| re(r"^\[\[?\s*([^\]\s]+)\s*\]\]?$"));

fn lts_major(name: &str) -> Option<&'static str> {
    Some(match name {
        "argon" => "4",
        "boron" => "6",
        "carbon" => "8",
        "dubnium" => "10",
        "erbium" => "12",
        "fermium" => "14",
        "gallium" => "16",
        "hydrogen" => "18",
        "iron" => "20",
        "jod" => "22",
        "krypton" => "24",
        _ => return None,
    })
}

/// "v22" becomes "22". Only a "v" before a digit goes.
fn strip_v(text: &str) -> &str {
    match text.strip_prefix('v') {
        Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => rest,
        _ => text,
    }
}

fn node_range(value: &str) -> Option<String> {
    let v = value.trim();
    let lower = v.to_lowercase();
    if let Some(name) = lower.strip_prefix("lts/") {
        return lts_major(name).map(str::to_owned);
    }
    if matches!(lower.as_str(), "node" | "stable" | "latest" | "current" | "system" | "lts" | "default") {
        return None;
    }
    Some(strip_v(v).to_owned())
}

/// The collector of the requirements.
struct Out {
    list: Vec<Requirement>,
}

impl Out {
    fn add(&mut self, tool: ToolId, range: Option<&str>, file: &str, line: u32, why: String) {
        let range = range.map(str::trim).filter(|r| !r.is_empty()).map(str::to_owned);
        self.list.push(Requirement { tool, range, file: file.to_owned(), line, why });
    }
}

fn tool_versions_tool(name: &str) -> Option<ToolId> {
    Some(match name {
        "nodejs" | "node" => ToolId::Node,
        "python" => ToolId::Python,
        "java" => ToolId::Java,
        "golang" | "go" => ToolId::Go,
        "rust" => ToolId::Rust,
        "pnpm" => ToolId::Pnpm,
        "yarn" => ToolId::Yarn,
        "deno" => ToolId::Deno,
        "bun" => ToolId::Bun,
        "poetry" => ToolId::Poetry,
        "uv" => ToolId::Uv,
        "gradle" => ToolId::Gradle,
        "maven" => ToolId::Maven,
        _ => return None,
    })
}

fn read_tool_versions(path: &str, text: &str, out: &mut Out) {
    for (i, raw) in text.split('\n').enumerate() {
        let mut words = no_hash(raw).split_whitespace();
        let (Some(name), Some(version)) = (words.next(), words.next()) else { continue };
        let Some(tool) = tool_versions_tool(&name.to_lowercase()) else { continue };
        let range: Option<String> = if ["system", "latest", "ref:", "path:"].iter().any(|p| version.starts_with(p)) {
            None
        } else if tool == ToolId::Java {
            Some(java_major(version).map_or_else(|| version.to_owned(), |m| m.to_string()))
        } else {
            Some(strip_v(version).to_owned())
        };
        out.add(tool, range.as_deref(), path, i as u32 + 1, format!("the {} version of {path}", tool.label()));
    }
}

fn dev_engines_tool(name: &str) -> Option<ToolId> {
    Some(match name {
        "node" => ToolId::Node,
        "bun" => ToolId::Bun,
        "deno" => ToolId::Deno,
        "npm" => ToolId::Npm,
        "pnpm" => ToolId::Pnpm,
        "yarn" => ToolId::Yarn,
        _ => return None,
    })
}

/// The line of a key of a JSON file, from a start index: `"key"` and a colon.
fn key_line(lines: &[&str], key: &str, from: usize) -> u32 {
    match Regex::new(&format!(r#""{}"\s*:"#, regex::escape(key))) {
        Ok(re) => line_of(lines, &re, from),
        Err(_) => 0,
    }
}

static PACKAGE_MANAGER: LazyLock<Regex> = LazyLock::new(|| re(r"^(npm|pnpm|yarn|bun)@v?([0-9][^+\s]*)"));

fn read_package_json(path: &str, text: Option<&str>, out: &mut Out) {
    let body = text.unwrap_or("");
    // A package.json that Moss cannot read still needs Node.
    let json: Value = serde_json::from_str(body.trim_start_matches('\u{feff}')).unwrap_or(Value::Null);
    let lines: Vec<&str> = body.split('\n').collect();
    let mut node_asked = false;
    let engines_at = key_line(&lines, "engines", 0) as usize;
    for tool in [ToolId::Node, ToolId::Pnpm, ToolId::Npm, ToolId::Yarn, ToolId::Bun] {
        let Some(range) = json.get("engines").and_then(|e| e.get(tool.id())).and_then(Value::as_str) else { continue };
        if range.trim().is_empty() {
            continue;
        }
        let line = key_line(&lines, tool.id(), engines_at.saturating_sub(1));
        out.add(tool, Some(range), path, line, format!("the engines field of {path}"));
        if tool == ToolId::Node {
            node_asked = true;
        }
    }
    let dev_at = key_line(&lines, "devEngines", 0);
    let dev = json.get("devEngines");
    for key in ["runtime", "packageManager"] {
        let entries: Vec<&Value> = match dev.and_then(|d| d.get(key)) {
            Some(Value::Array(a)) => a.iter().collect(),
            Some(v) => vec![v],
            None => vec![],
        };
        for entry in entries {
            let Some(name) = entry.get("name").and_then(Value::as_str) else { continue };
            let Some(tool) = dev_engines_tool(name) else { continue };
            let range = entry.get("version").and_then(Value::as_str);
            out.add(tool, range, path, dev_at, format!("the devEngines field of {path}"));
            if tool == ToolId::Node {
                node_asked = true;
            }
        }
    }
    let manager = json.get("packageManager").and_then(Value::as_str).and_then(|s| PACKAGE_MANAGER.captures(s.trim()));
    let manager_tool = manager.as_ref().and_then(|m| dev_engines_tool(&m[1]));
    if let (Some(m), Some(tool)) = (&manager, manager_tool) {
        let line = key_line(&lines, "packageManager", 0);
        out.add(tool, Some(&m[2]), path, line, format!("the package manager of {path}"));
    }
    if !node_asked && manager_tool != Some(ToolId::Bun) {
        out.add(ToolId::Node, None, path, 0, format!("the scripts and packages of {path}"));
    }
}

fn marker(name: &str) -> Option<(ToolId, &'static str)> {
    Some(match name {
        "pnpm-lock.yaml" => (ToolId::Pnpm, "the lock file"),
        "pnpm-workspace.yaml" => (ToolId::Pnpm, "the workspace of"),
        "package-lock.json" | "npm-shrinkwrap.json" => (ToolId::Npm, "the lock file"),
        "yarn.lock" => (ToolId::Yarn, "the lock file"),
        "bun.lockb" | "bun.lock" => (ToolId::Bun, "the lock file"),
        "bunfig.toml" => (ToolId::Bun, "the Bun settings of"),
        "deno.json" | "deno.jsonc" => (ToolId::Deno, "the Deno settings of"),
        "deno.lock" => (ToolId::Deno, "the lock file"),
        "uv.lock" => (ToolId::Uv, "the lock file"),
        "poetry.lock" => (ToolId::Poetry, "the lock file"),
        "Pipfile.lock" => (ToolId::Python, "the lock file"),
        _ => return None,
    })
}

static REQUIRES_PYTHON: LazyLock<Regex> = LazyLock::new(|| re(r#"^requires-python\s*=\s*["']([^"']+)["']"#));
static POETRY_PYTHON: LazyLock<Regex> = LazyLock::new(|| re(r#"^python\s*=\s*["']([^"']+)["']"#));

fn read_pyproject(path: &str, text: &str, out: &mut Out) {
    let mut section = String::new();
    let (mut asked, mut poetry, mut uv) = (false, false, false);
    for (i, raw) in text.split('\n').enumerate() {
        let line = no_ws_comment(raw);
        let n = i as u32 + 1;
        if let Some(head) = SECTION.captures(&line) {
            section = head[1].to_owned();
            if !poetry && (section == "tool.poetry" || section.starts_with("tool.poetry.")) {
                poetry = true;
                out.add(ToolId::Poetry, None, path, n, format!("the Poetry settings of {path}"));
            }
            if !uv && (section == "tool.uv" || section.starts_with("tool.uv.")) {
                uv = true;
                out.add(ToolId::Uv, None, path, n, format!("the uv settings of {path}"));
            }
            continue;
        }
        if section == "project"
            && let Some(m) = REQUIRES_PYTHON.captures(&line) {
                out.add(ToolId::Python, Some(&m[1]), path, n, format!("requires-python in {path}"));
                asked = true;
                continue;
            }
        if section == "tool.poetry.dependencies"
            && let Some(m) = POETRY_PYTHON.captures(&line) {
                out.add(ToolId::Python, Some(&m[1]), path, n, format!("the Python version of {path}"));
                asked = true;
            }
    }
    if !asked {
        out.add(ToolId::Python, None, path, 0, format!("the Python project {path}"));
    }
}

static PIPFILE_PYTHON: LazyLock<Regex> =
    LazyLock::new(|| re(r#"^\s*python_(?:full_)?version\s*=\s*["']([^"']+)["']"#));
static SETUP_PYTHON: LazyLock<Regex> = LazyLock::new(|| re(r#"python_requires\s*=\s*["']?([^"'\n,)#]+)"#));

fn read_python_file(path: &str, text: Option<&str>, out: &mut Out) {
    let name = base_of(path);
    // Pipfile: python_version. setup.py and setup.cfg: python_requires.
    let pattern: Option<&Regex> = if name == "Pipfile" {
        Some(&PIPFILE_PYTHON)
    } else if name == "setup.py" || name == "setup.cfg" {
        Some(&SETUP_PYTHON)
    } else {
        None
    };
    if let Some(pattern) = pattern {
        for (i, raw) in text.unwrap_or("").split('\n').enumerate() {
            let Some(m) = pattern.captures(raw) else { continue };
            let why = if name == "Pipfile" {
                format!("the Python version of {path}")
            } else {
                format!("python_requires in {path}")
            };
            out.add(ToolId::Python, Some(m[1].trim()), path, i as u32 + 1, why);
            return;
        }
    }
    out.add(ToolId::Python, None, path, 0, format!("the Python packages of {path}"));
}

static GO_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^go\s+v?([0-9]+(?:\.[0-9]+){0,2})$"));
static GO_TOOLCHAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^toolchain\s+go([0-9]+(?:\.[0-9]+){0,2})"));

fn read_go_mod(path: &str, text: &str, out: &mut Out) {
    let mut asked = false;
    for (i, raw) in text.split('\n').enumerate() {
        let line = no_slashes(raw).trim();
        let n = i as u32 + 1;
        // Since Go 1.21, the go line is the lowest version that can build the module.
        if let Some(m) = GO_LINE.captures(line) {
            out.add(ToolId::Go, Some(&format!(">={}", &m[1])), path, n, format!("the Go version of {path}"));
            asked = true;
        }
        if let Some(m) = GO_TOOLCHAIN.captures(line) {
            out.add(ToolId::Go, Some(&format!(">={}", &m[1])), path, n, format!("the Go toolchain of {path}"));
            asked = true;
        }
    }
    if !asked {
        out.add(ToolId::Go, None, path, 0, format!("the Go module {path}"));
    }
}

static GRADLE_TOOLCHAIN: LazyLock<Regex> =
    LazyLock::new(|| re(r#"JavaLanguageVersion\.of\(\s*["']?([0-9]+)["']?\s*\)|jvmToolchain\(\s*([0-9]+)\s*\)"#));

/// The Java versions that a Gradle build compiles for. A newer JDK can compile them too.
static GRADLE_RELEASES: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?:source|target)Compatibility\s*(?:=|\.set\(|\()?\s*JavaVersion\.VERSION_([0-9]+(?:_[0-9]+)?)",
        r#"(?:source|target)Compatibility\s*(?:=|\.set\(|\()?\s*["']?([0-9]+(?:\.[0-9]+)?)["']?"#,
        r"options\.release(?:\.set)?\s*(?:=|\()\s*([0-9]+)",
        r#"jvmTarget(?:\.set)?\s*(?:=|\()\s*(?:JvmTarget\.JVM_([0-9]+(?:_[0-9]+)?)|["']([0-9]+(?:\.[0-9]+)?)["'])"#,
    ]
    .iter()
    .map(|p| re(p))
    .collect()
});

fn read_gradle(path: &str, text: &str, out: &mut Out, wrapper: bool) {
    if !wrapper {
        out.add(ToolId::Gradle, None, path, 0, format!("the Gradle build {path}"));
    }
    let mut toolchain: Option<(u64, u32)> = None;
    let mut release: Option<(u64, u32)> = None;
    for (i, raw) in text.split('\n').enumerate() {
        let line = no_slashes(raw);
        let n = i as u32 + 1;
        // A toolchain asks for one exact Java version.
        if toolchain.is_none()
            && let Some(tc) = GRADLE_TOOLCHAIN.captures(line)
                && let Some(major) = tc.get(1).or_else(|| tc.get(2)).map(|g| super::version::number(g.as_str())) {
                    toolchain = Some((major, n));
                }
        for pattern in GRADLE_RELEASES.iter() {
            let Some(m) = pattern.captures(line) else { continue };
            let Some(value) = m.get(1).or_else(|| m.get(2)) else { continue };
            if let Some(major) = java_major(&value.as_str().replace('_', "."))
                && release.is_none_or(|(best, _)| major > best) {
                    release = Some((major, n));
                }
            break;
        }
    }
    if let Some((major, n)) = toolchain {
        out.add(ToolId::Java, Some(&major.to_string()), path, n, format!("the Java toolchain of {path}"));
    }
    if let Some((major, n)) = release {
        out.add(ToolId::Java, Some(&format!(">={major}")), path, n, format!("the Java version of {path}"));
    }
    if toolchain.is_none() && release.is_none() {
        out.add(ToolId::Java, None, path, 0, format!("the Gradle build {path}"));
    }
}

static POM_PROP: LazyLock<fancy_regex::Regex> = LazyLock::new(|| {
    #[allow(clippy::expect_used)]
    fancy_regex::Regex::new(r"<([\w.-]+)>\s*([^<]*?)\s*</\1>").expect("a fixed pattern")
});
static POM_REF: LazyLock<Regex> = LazyLock::new(|| re(r"\$\{([\w.-]+)\}"));
static POM_JAVA: LazyLock<Regex> = LazyLock::new(|| {
    re(r"<(maven\.compiler\.release|maven\.compiler\.source|maven\.compiler\.target|java\.version|release)>\s*([^<]+?)\s*</")
});

fn read_pom(path: &str, text: &str, out: &mut Out, wrapper: bool) {
    if !wrapper {
        out.add(ToolId::Maven, None, path, 0, format!("the Maven build {path}"));
    }
    let mut props: std::collections::HashMap<String, String> = std::collections::HashMap::new();
    for m in POM_PROP.captures_iter(text).flatten() {
        if let (Some(k), Some(v)) = (m.get(1), m.get(2)) {
            props.insert(k.as_str().to_owned(), v.as_str().to_owned());
        }
    }
    let resolve = |value: &str| -> String {
        POM_REF.replace_all(value, |c: &regex::Captures| props.get(&c[1]).cloned().unwrap_or_default()).into_owned()
    };
    let mut best: Option<(u64, u32)> = None;
    for (i, raw) in text.split('\n').enumerate() {
        let Some(m) = POM_JAVA.captures(raw) else { continue };
        if let Some(major) = java_major(&resolve(&m[2]))
            && best.is_none_or(|(b, _)| major > b) {
                best = Some((major, i as u32 + 1));
            }
    }
    match best {
        Some((major, n)) => out.add(ToolId::Java, Some(&format!(">={major}")), path, n, format!("the Java version of {path}")),
        None => out.add(ToolId::Java, None, path, 0, format!("the Maven build {path}")),
    }
}

/// The first Rust version that knows each edition.
fn edition_rust(edition: &str) -> Option<&'static str> {
    match edition {
        "2018" => Some("1.31"),
        "2021" => Some("1.56"),
        "2024" => Some("1.85"),
        _ => None,
    }
}

static RUST_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r#"^rust-version\s*=\s*["']([0-9]+(?:\.[0-9]+){0,2})["']"#));
static RUST_EDITION: LazyLock<Regex> = LazyLock::new(|| re(r#"^edition\s*=\s*["']([0-9]{4})["']"#));

fn read_cargo(path: &str, text: &str, out: &mut Out) {
    let mut section = String::new();
    let mut version: Option<(String, u32)> = None;
    let mut edition: Option<(String, u32)> = None;
    for (i, raw) in text.split('\n').enumerate() {
        let line = no_ws_comment(raw);
        if let Some(head) = SECTION.captures(&line) {
            section = head[1].to_owned();
            continue;
        }
        if section != "package" && section != "workspace.package" {
            continue;
        }
        let n = i as u32 + 1;
        if version.is_none()
            && let Some(m) = RUST_VERSION.captures(&line) {
                version = Some((m[1].to_owned(), n));
            }
        if edition.is_none()
            && let Some(m) = RUST_EDITION.captures(&line) {
                edition = Some((m[1].to_owned(), n));
            }
    }
    let first = edition.as_ref().and_then(|(e, _)| edition_rust(e));
    match (&version, &edition, first) {
        (Some((v, n)), _, _) => {
            out.add(ToolId::Rust, Some(&format!(">={v}")), path, *n, format!("the lowest Rust version of {path}"));
        }
        (None, Some((e, n)), Some(first)) => {
            out.add(ToolId::Rust, Some(&format!(">={first}")), path, *n, format!("the Rust edition {e} of {path}"));
        }
        _ => out.add(ToolId::Rust, None, path, 0, format!("the Rust crate {path}")),
    }
}

static TOOLCHAIN_CHANNEL: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*channel\s*="));
static CHANNEL_VALUE: LazyLock<Regex> = LazyLock::new(|| re(r#"=\s*["']([^"']+)["']"#));
static PLAIN_VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]+\.[0-9]+(?:\.[0-9]+)?$"));

fn read_rust_toolchain(path: &str, text: Option<&str>, out: &mut Out) {
    let body = text.unwrap_or("");
    let lines: Vec<&str> = body.split('\n').collect();
    let mut line = line_of(&lines, &TOOLCHAIN_CHANNEL, 0);
    let mut channel: Option<String> = if line > 0 {
        lines.get(line as usize - 1).and_then(|l| CHANNEL_VALUE.captures(l)).map(|m| m[1].to_owned())
    } else {
        None
    };
    if line == 0 {
        // The old form: the file holds only the name of the toolchain.
        if let Some((value, n)) = first_value(body)
            && !value.contains(['=', '[']) {
                channel = Some(value);
                line = n;
            }
    }
    match channel {
        None => out.add(ToolId::Rust, None, path, 0, format!("the Rust toolchain of {path}")),
        Some(c) if PLAIN_VERSION.is_match(&c) => {
            out.add(ToolId::Rust, Some(&c), path, line, format!("the Rust toolchain of {path}"));
        }
        Some(c) => out.add(ToolId::Rust, None, path, line, format!("the Rust toolchain \"{c}\" of {path}")),
    }
}

// ---------------------------------------------------------------------------
// Docker and compose
// ---------------------------------------------------------------------------

/// The why of a compose file, and of a database service in it. `check_env` reads them back.
pub fn compose_why(file: &str) -> String {
    format!("the services of {file}")
}

fn service_why(name: &str, file: &str, image: &str) -> String {
    format!("the service \"{name}\" of {file} ({image})")
}

static SERVICE_WHY: LazyLock<Regex> = LazyLock::new(|| re(r#"^the service "([^"]+)" of (.+) \(([^()]+)\)$"#));

/// The service, the file and the image of a why that `service_why` made.
pub fn parse_service_why(why: &str) -> Option<(String, String, String)> {
    let m = SERVICE_WHY.captures(why)?;
    Some((m[1].to_owned(), m[2].to_owned(), m[3].to_owned()))
}

/// The database of an image name: "postgres:16" and "library/postgres@sha256:…" are Postgres.
pub fn database_of(image: &str) -> Option<&'static str> {
    let no_digest = image.split('@').next().unwrap_or("");
    let repo = no_digest.rsplit('/').next().unwrap_or("");
    let repo = repo.split(':').next().unwrap_or("").to_lowercase();
    Some(match repo.as_str() {
        "postgres" | "postgresql" => "Postgres",
        "mysql" => "MySQL",
        "mariadb" => "MariaDB",
        "redis" => "Redis",
        "mongo" | "mongodb" => "MongoDB",
        _ => return None,
    })
}

struct Service {
    name: String,
    image: Option<String>,
    line: u32,
}

static COMPOSE_SERVICES: LazyLock<Regex> = LazyLock::new(|| re(r"^services\s*:\s*(#.*)?$"));
static COMPOSE_NAME: LazyLock<Regex> = LazyLock::new(|| re(r#"^["']?([\w.-]+)["']?\s*:\s*(#.*)?$"#));
static COMPOSE_IMAGE: LazyLock<Regex> = LazyLock::new(|| re(r#"^image\s*:\s*["']?([^"'\s#]+)["']?"#));

/// The services of a compose file, with their images.
fn compose_services(text: &str) -> (u32, Vec<Service>) {
    let mut services: Vec<Service> = Vec::new();
    let mut line = 0;
    let mut in_services = false;
    let mut indent: Option<usize> = None;
    let mut current: Option<usize> = None;
    for (i, raw) in text.split('\n').enumerate() {
        let body = raw.trim();
        if body.is_empty() || body.starts_with('#') {
            continue;
        }
        let lead = raw.len() - raw.trim_start().len();
        if lead == 0 {
            in_services = COMPOSE_SERVICES.is_match(body);
            if in_services {
                line = i as u32 + 1;
            }
            current = None;
            continue;
        }
        if !in_services {
            continue;
        }
        let level = *indent.get_or_insert(lead);
        if lead == level {
            current = COMPOSE_NAME.captures(body).map(|m| {
                services.push(Service { name: m[1].to_owned(), image: None, line: i as u32 + 1 });
                services.len() - 1
            });
            continue;
        }
        if lead > level
            && let Some(s) = current.and_then(|c| services.get_mut(c))
                && s.image.is_none()
                    && let Some(im) = COMPOSE_IMAGE.captures(body) {
                        s.image = Some(im[1].to_owned());
                        s.line = i as u32 + 1;
                    }
    }
    services.truncate(50);
    (line, services)
}

pub fn is_compose(name: &str) -> bool {
    static COMPOSE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(?:docker-)?compose(?:[.-][\w.-]+)?\.ya?ml$"));
    COMPOSE.is_match(name)
}

fn is_dockerfile(name: &str) -> bool {
    static DOCKERFILE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(?:Dockerfile(?:\..+)?|.+\.dockerfile)$"));
    DOCKERFILE.is_match(name)
}

static FROM_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^\s*FROM\s"));
static DISTRIBUTION: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*distributionUrl\s*="));
static GRADLE_DIST: LazyLock<Regex> =
    LazyLock::new(|| re(r"gradle-([0-9]+(?:\.[0-9]+)*(?:-[\w.-]+?)?)-(?:bin|all)\.zip"));
static MAVEN_DIST: LazyLock<Regex> = LazyLock::new(|| re(r"maven-([0-9]+(?:\.[0-9]+)*)-bin\.zip"));
static REQUIREMENTS_TXT: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^requirements[\w.-]*\.txt$"));

/// A requirement for each tool once, and for each ranged file once.
fn dedupe(list: Vec<Requirement>) -> Vec<Requirement> {
    let mut seen: HashSet<String> = HashSet::new();
    list.into_iter()
        .filter(|r| {
            let key = if r.range.is_none() && r.tool != ToolId::Docker {
                r.tool.id().to_owned()
            } else {
                format!(
                    "{}\0{}\0{}\0{}",
                    r.tool.id(),
                    r.range.as_deref().unwrap_or(""),
                    r.file,
                    if r.range.is_none() { r.why.as_str() } else { "" }
                )
            };
            seen.insert(key)
        })
        .collect()
}

/// The reads of the files of a project: at most 80, each cut at 256 KB.
struct Reader<'a> {
    read: &'a dyn Fn(&str) -> Option<String>,
    reads: Cell<usize>,
}

impl Reader<'_> {
    fn text(&self, path: &str) -> Option<String> {
        if self.reads.get() >= MAX_READS {
            return None;
        }
        self.reads.set(self.reads.get() + 1);
        let mut text = (self.read)(path)?;
        if text.len() > MAX_TEXT {
            let mut end = MAX_TEXT;
            while !text.is_char_boundary(end) {
                end -= 1;
            }
            text.truncate(end);
        }
        Some(text)
    }
}

/// The tools that a project needs, from its files. `paths` are all the paths of the project (files).
/// `read` gives the text of a small file, or None. Git is always needed. Each requirement has its
/// file and line (0 for the whole file).
pub fn requirements_of(read: &dyn Fn(&str) -> Option<String>, paths: &[String]) -> Vec<Requirement> {
    let all: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let mut out = Out { list: Vec::new() };
    let reader = Reader { read, reads: Cell::new(0) };
    let gradle_wrapper = paths.iter().any(|p| base_of(p) == "gradlew");
    let maven_wrapper = paths.iter().any(|p| base_of(p) == "mvnw");
    // The root first: its files speak for the whole project.
    let mut files: Vec<&String> = paths.iter().filter(|p| considered(p)).collect();
    files.sort_by(|a, b| depth_of(a).cmp(&depth_of(b)).then_with(|| a.cmp(b)));

    for path in files {
        let path = path.as_str();
        let name = base_of(path);
        let dir = dir_of(path);
        if let Some((tool, words)) = marker(name) {
            out.add(tool, None, path, 0, format!("{words} {path}"));
        } else if name == ".nvmrc" || name == ".node-version" {
            if let Some((value, line)) = first_value(&reader.text(path).unwrap_or_default()) {
                out.add(ToolId::Node, node_range(&value).as_deref(), path, line, format!("the Node version of {path}"));
            }
        } else if name == ".tool-versions" {
            read_tool_versions(path, &reader.text(path).unwrap_or_default(), &mut out);
        } else if name == "package.json" {
            read_package_json(path, reader.text(path).as_deref(), &mut out);
        } else if name == ".python-version" {
            let first = first_value(&reader.text(path).unwrap_or_default());
            let value = first.as_ref().map(|(v, _)| v.as_str()).filter(|v| !v.eq_ignore_ascii_case("system"));
            out.add(ToolId::Python, value, path, first.as_ref().map_or(0, |(_, l)| *l), format!("the Python version of {path}"));
        } else if name == "pyproject.toml" {
            read_pyproject(path, &reader.text(path).unwrap_or_default(), &mut out);
        } else if REQUIREMENTS_TXT.is_match(name) || name == "Pipfile" || name == "setup.py" || name == "setup.cfg" {
            let text = if name.ends_with(".txt") { None } else { reader.text(path) };
            read_python_file(path, text.as_deref(), &mut out);
        } else if name == "go.mod" {
            read_go_mod(path, &reader.text(path).unwrap_or_default(), &mut out);
        } else if name == "build.gradle" || name == "build.gradle.kts" {
            read_gradle(path, &reader.text(path).unwrap_or_default(), &mut out, gradle_wrapper);
        } else if name == "gradlew" {
            // The wrapper brings Gradle. Gradle still runs on Java.
            let props = in_dir(dir, "gradle/wrapper/gradle-wrapper.properties");
            let text = if all.contains(props.as_str()) { reader.text(&props).unwrap_or_default() } else { String::new() };
            let lines: Vec<&str> = text.split('\n').collect();
            let at = line_of(&lines, &DISTRIBUTION, 0);
            let version = lines
                .get((at as usize).wrapping_sub(1))
                .and_then(|l| GRADLE_DIST.captures(l))
                .map(|m| m[1].to_owned());
            out.add(ToolId::Gradle, version.as_deref(), if at > 0 { &props } else { path }, at, "the Gradle wrapper of the repo".to_owned());
            out.add(ToolId::Java, None, path, 0, format!("the Gradle wrapper {path}"));
        } else if name == "pom.xml" {
            read_pom(path, &reader.text(path).unwrap_or_default(), &mut out, maven_wrapper);
        } else if name == "mvnw" {
            let props = in_dir(dir, ".mvn/wrapper/maven-wrapper.properties");
            let text = if all.contains(props.as_str()) { reader.text(&props).unwrap_or_default() } else { String::new() };
            let lines: Vec<&str> = text.split('\n').collect();
            let at = line_of(&lines, &DISTRIBUTION, 0);
            let version = lines
                .get((at as usize).wrapping_sub(1))
                .and_then(|l| MAVEN_DIST.captures(l))
                .map(|m| m[1].to_owned());
            out.add(ToolId::Maven, version.as_deref(), if at > 0 { &props } else { path }, at, "the Maven wrapper of the repo".to_owned());
            out.add(ToolId::Java, None, path, 0, format!("the Maven wrapper {path}"));
        } else if name == "Cargo.toml" {
            read_cargo(path, &reader.text(path).unwrap_or_default(), &mut out);
        } else if name == "rust-toolchain" || name == "rust-toolchain.toml" {
            read_rust_toolchain(path, reader.text(path).as_deref(), &mut out);
        } else if is_dockerfile(name) {
            let text = reader.text(path).unwrap_or_default();
            let lines: Vec<&str> = text.split('\n').collect();
            out.add(ToolId::Docker, None, path, line_of(&lines, &FROM_LINE, 0), format!("the container image of {path}"));
        } else if is_compose(name) {
            let (line, services) = compose_services(&reader.text(path).unwrap_or_default());
            out.add(ToolId::Docker, None, path, line, compose_why(path));
            for s in services {
                if let Some(image) = s.image.as_deref().filter(|i| database_of(i).is_some()) {
                    out.add(ToolId::Docker, None, path, s.line, service_why(&s.name, path, image));
                }
            }
        }
    }
    if !paths.is_empty() {
        out.add(ToolId::Git, None, ".git", 0, "the history of the repo".to_owned());
    }
    dedupe(out.list)
}
