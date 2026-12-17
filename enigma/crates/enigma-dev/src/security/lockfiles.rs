//! The packages of a project, from its lockfiles (`lockfiles.ts` of Rumi). Pure parsers: each one gets
//! the text of one file and gives {ecosystem, name, version, file}. The ecosystem has the name that
//! OSV.dev uses.
//!
//! - A package of the project itself (a workspace, a link, a local folder) is not in the list: it is
//!   not in a registry, and its name stays on the Mac.
//! - A version that is not a release (a git commit, a file) is not either.
//! - YAML and TOML files are read line by line, with no parser library: only the keys and the fields
//!   that the list needs.
//! - Extra to Rumi: `pom.xml` (Maven has no lockfile): the dependencies with a plain version.

use super::versions::{Ecosystem, is_semver, pypi_name};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Pkg {
    pub ecosystem: Ecosystem,
    pub name: String,
    pub version: String,
    /// The lockfile, relative to the project root. It never leaves the Mac.
    pub file: String,
}

/// The most packages that a check reads.
pub const MAX_PACKAGES: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LockKind {
    Npm,
    Pnpm,
    Yarn,
    Requirements,
    Poetry,
    Pipfile,
    Uv,
    GoSum,
    GoMod,
    Cargo,
    Gemfile,
    Composer,
    Gradle,
    Pom,
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("a fixed pattern does not compile: {e}"))
}

static REQ_FILE: LazyLock<Regex> = LazyLock::new(|| re(r"^requirements[^/]*\.txt$"));
static NPM_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^(?:@[a-z0-9~][A-Za-z0-9_.~-]{0,213}/)?[a-z0-9~][A-Za-z0-9_.~-]{0,213}$"));
static PYPI_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,200}[A-Za-z0-9])?$"));

/// The kind of a lockfile from its file name, or None for another file.
pub fn lockfile_kind(name: &str) -> Option<LockKind> {
    let lower = name.to_lowercase();
    Some(match lower.as_str() {
        "package-lock.json" | "npm-shrinkwrap.json" => LockKind::Npm,
        "pnpm-lock.yaml" => LockKind::Pnpm,
        "yarn.lock" => LockKind::Yarn,
        "poetry.lock" => LockKind::Poetry,
        "pipfile.lock" => LockKind::Pipfile,
        "uv.lock" => LockKind::Uv,
        "go.sum" => LockKind::GoSum,
        "go.mod" => LockKind::GoMod,
        "cargo.lock" => LockKind::Cargo,
        "gemfile.lock" => LockKind::Gemfile,
        "composer.lock" => LockKind::Composer,
        "gradle.lockfile" | "buildscript-gradle.lockfile" => LockKind::Gradle,
        "pom.xml" => LockKind::Pom,
        _ if REQ_FILE.is_match(&lower) => LockKind::Requirements,
        _ => return None,
    })
}

fn pkg(ecosystem: Ecosystem, name: &str, version: &str, file: &str) -> Pkg {
    Pkg { ecosystem, name: name.to_owned(), version: version.to_owned(), file: file.to_owned() }
}

fn lines(text: &str) -> impl Iterator<Item = &str> {
    text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l))
}

fn npm(name: &str, version: &str, file: &str) -> Option<Pkg> {
    (NPM_NAME.is_match(name) && is_semver(version)).then(|| pkg(Ecosystem::Npm, name, version, file))
}

fn str_of(v: &Value) -> Option<&str> {
    v.as_str()
}

/// package-lock.json and npm-shrinkwrap.json: the "packages" map (v2, v3), else the tree of v1.
fn parse_npm_lock(text: &str, file: &str) -> Result<Vec<Pkg>, String> {
    static ALIAS: LazyLock<Regex> = LazyLock::new(|| re(r"^npm:(.+)@([^@]+)$"));
    let json: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let Some(root) = json.as_object() else { return Ok(Vec::new()) };
    let mut out = Vec::new();
    let mut add = |name: &str, version: &str| {
        // An alias: "npm:<real name>@<version>".
        let p = match ALIAS.captures(version) {
            Some(c) => npm(&c[1], &c[2], file),
            None => npm(name, version, file),
        };
        out.extend(p);
    };
    if let Some(packages) = root.get("packages").and_then(Value::as_object) {
        for (key, v) in packages {
            // "" is the project itself; a key without node_modules is a folder of a workspace.
            let Some(at) = key.rfind("node_modules/") else { continue };
            let Some(obj) = v.as_object() else { continue };
            if obj.get("link") == Some(&Value::Bool(true)) {
                continue;
            }
            if let Some(version) = obj.get("version").and_then(str_of) {
                let name = obj.get("name").and_then(str_of).unwrap_or(&key[at + "node_modules/".len()..]);
                add(name, version);
            }
        }
        return Ok(out);
    }
    fn walk(deps: Option<&Value>, depth: usize, add: &mut dyn FnMut(&str, &str)) {
        let Some(map) = deps.and_then(Value::as_object) else { return };
        if depth > 64 {
            return;
        }
        for (name, v) in map {
            let Some(obj) = v.as_object() else { continue };
            if let Some(version) = obj.get("version").and_then(str_of) {
                add(name, version);
            }
            walk(obj.get("dependencies"), depth + 1, add);
        }
    }
    walk(root.get("dependencies"), 0, &mut add);
    Ok(out)
}

fn unquote(s: &str) -> &str {
    let t = s.trim();
    let b = t.as_bytes();
    if b.len() >= 2 && (b[0] == b'"' || b[0] == b'\'') && b[b.len() - 1] == b[0] { &t[1..t.len() - 1] } else { t }
}

/// One key of the packages of pnpm-lock.yaml: "/name/1.0.0_peer" (v5), "/name@1.0.0(peer)" (v6),
/// "name@1.0.0" (v9).
pub fn pnpm_key(raw: &str) -> Option<(String, String)> {
    let mut key = raw.strip_prefix('/').unwrap_or(raw);
    if let Some(paren) = key.find('(').filter(|p| *p > 0) {
        key = &key[..paren];
    }
    if let Some(at) = key.rfind('@').filter(|a| *a > 0) {
        let (name, version) = (&key[..at], &key[at + 1..]);
        if NPM_NAME.is_match(name) && is_semver(version) {
            return Some((name.to_owned(), version.to_owned()));
        }
    }
    if let Some(slash) = key.rfind('/').filter(|s| *s > 0) {
        let name = &key[..slash];
        let version = key[slash + 1..].split('_').next().unwrap_or("");
        if NPM_NAME.is_match(name) && is_semver(version) {
            return Some((name.to_owned(), version.to_owned()));
        }
    }
    None
}

/// pnpm-lock.yaml: the keys of "packages" and "snapshots".
fn parse_pnpm_lock(text: &str, file: &str) -> Vec<Pkg> {
    static SECTION: LazyLock<Regex> = LazyLock::new(|| re(r"^([A-Za-z]+):"));
    static KEY: LazyLock<Regex> = LazyLock::new(|| re(r"^ {2}(\S.*?):(?: .*)?$"));
    let mut out = Vec::new();
    let mut section: Option<String> = None;
    for line in lines(text) {
        if line.trim().is_empty() || line.trim_start().starts_with('#') {
            continue;
        }
        if !line.starts_with(' ') {
            section = SECTION.captures(line).map(|c| c[1].to_owned());
            continue;
        }
        if !matches!(section.as_deref(), Some("packages" | "snapshots")) {
            continue;
        }
        let Some(m) = KEY.captures(line) else { continue };
        if let Some((name, version)) = pnpm_key(unquote(&m[1])) {
            out.push(pkg(Ecosystem::Npm, &name, &version, file));
        }
    }
    out
}

/// One entry of yarn.lock: its keys and its fields. Berry gives a resolution; v1 gives the version.
fn yarn_entry(keys: &str, version: Option<&str>, resolution: Option<&str>) -> Option<(String, String)> {
    static NOT_REGISTRY: LazyLock<Regex> =
        LazyLock::new(|| re(r"^(file|link|portal|workspace|git|github|gitlab|bitbucket|https?|git\+[a-z]+):"));
    if let Some(resolution) = resolution {
        let at = resolution.get(1..)?.find('@')? + 1;
        let (name, rest) = (&resolution[..at], &resolution[at + 1..]);
        // Only a package of the registry: not a workspace, a patch, a link, a file or git.
        let v = rest.strip_prefix("npm:")?;
        return (NPM_NAME.is_match(name) && is_semver(v)).then(|| (name.to_owned(), v.to_owned()));
    }
    let version = version.filter(|v| is_semver(v))?;
    let first = unquote(keys.split(',').next().unwrap_or(""));
    let at = first.get(1..)?.find('@')? + 1;
    let mut name = first[..at].to_owned();
    let range = &first[at + 1..];
    if let Some(real) = range.strip_prefix("npm:") {
        name = match real.rfind('@') {
            Some(at2) if at2 > 0 => real[..at2].to_owned(),
            _ => real.to_owned(),
        };
    } else if NOT_REGISTRY.is_match(range) {
        return None;
    }
    NPM_NAME.is_match(&name).then(|| (name, version.to_owned()))
}

/// yarn.lock, version 1 and berry (version 2 and later).
fn parse_yarn_lock(text: &str, file: &str) -> Vec<Pkg> {
    static FIELD: LazyLock<Regex> = LazyLock::new(|| re(r"^ {2}(version|resolution):? (.+)$"));
    let mut out = Vec::new();
    let mut keys: Option<String> = None;
    let mut version: Option<String> = None;
    let mut resolution: Option<String> = None;
    let flush = |keys: &mut Option<String>, version: &mut Option<String>, resolution: &mut Option<String>, out: &mut Vec<Pkg>| {
        if let Some(k) = keys.as_deref().filter(|k| *k != "__metadata")
            && let Some((name, v)) = yarn_entry(k, version.as_deref(), resolution.as_deref())
        {
            out.push(pkg(Ecosystem::Npm, &name, &v, file));
        }
        *keys = None;
        *version = None;
        *resolution = None;
    };
    for line in lines(text) {
        if line.trim().is_empty() || line.starts_with('#') {
            continue;
        }
        if !line.starts_with(' ') {
            flush(&mut keys, &mut version, &mut resolution, &mut out);
            if let Some(k) = line.strip_suffix(':') {
                keys = Some(k.to_owned());
            }
            continue;
        }
        // The fields of an entry have two spaces; its dependencies have more.
        if keys.is_none() || line.starts_with("   ") {
            continue;
        }
        let Some(m) = FIELD.captures(line) else { continue };
        let value = unquote(&m[2]).to_owned();
        if &m[1] == "version" {
            version = Some(value);
        } else {
            resolution = Some(value);
        }
    }
    flush(&mut keys, &mut version, &mut resolution, &mut out);
    out
}

/// requirements*.txt: only exact pins ("name==1.2.3").
fn parse_requirements(text: &str, file: &str) -> Vec<Pkg> {
    static COMMENT: LazyLock<Regex> = LazyLock::new(|| re(r"(^|\s)#.*$"));
    static CONT: LazyLock<Regex> = LazyLock::new(|| re(r"\\\s*$"));
    static OPTION: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)\s--?[a-z][\w-]*(=\S*)?.*$"));
    static PIN: LazyLock<Regex> = LazyLock::new(|| {
        re(r"^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([0-9][0-9A-Za-z.!+_-]*)\s*(?:;.*)?$")
    });
    let mut out = Vec::new();
    for raw in lines(text) {
        let a = COMMENT.replace(raw, "");
        let b = CONT.replace(&a, "");
        let c = OPTION.replace(&b, "");
        let line = c.trim();
        let Some(m) = PIN.captures(line) else { continue };
        if !PYPI_NAME.is_match(&m[1]) {
            continue;
        }
        out.push(pkg(Ecosystem::PyPI, &pypi_name(&m[1]), &m[2], file));
    }
    out
}

/// The top fields of each [[package]] table of a TOML lockfile, and of its [package.source].
fn package_tables(text: &str) -> Vec<HashMap<String, String>> {
    static FIELD: LazyLock<Regex> = LazyLock::new(|| re(r"^([A-Za-z0-9_-]+)\s*=\s*(.*)$"));
    let mut out: Vec<HashMap<String, String>> = Vec::new();
    let mut cur = false;
    let mut sub: Option<String> = None;
    for raw in lines(text) {
        let line = raw.trim();
        if line == "[[package]]" {
            out.push(HashMap::new());
            cur = true;
            sub = None;
            continue;
        }
        if line.starts_with('[') {
            sub = Some(line.to_owned());
            if !line.starts_with("[package.") {
                cur = false;
            }
            continue;
        }
        if !cur {
            continue;
        }
        let Some(m) = FIELD.captures(line) else { continue };
        let Some(table) = out.last_mut() else { continue };
        match sub.as_deref() {
            None => {
                table.insert(m[1].to_owned(), m[2].to_owned());
            }
            Some("[package.source]") => {
                table.insert(format!("source.{}", &m[1]), m[2].to_owned());
            }
            Some(_) => {}
        }
    }
    out
}

fn toml_string(v: Option<&String>) -> Option<String> {
    static STR: LazyLock<Regex> = LazyLock::new(|| re(r#"^"((?:[^"\\]|\\.)*)"|^'([^']*)'"#));
    let c = STR.captures(v?.trim())?;
    c.get(1).or_else(|| c.get(2)).map(|g| g.as_str().to_owned())
}

/// poetry.lock and uv.lock: the packages of a registry, not those of a folder, a file, a URL or git.
fn parse_python_lock(text: &str, file: &str, poetry: bool) -> Vec<Pkg> {
    static UV_LOCAL: LazyLock<Regex> = LazyLock::new(|| re(r"\b(editable|virtual|directory|path|git|url)\s*="));
    let mut out = Vec::new();
    for t in package_tables(text) {
        let (Some(name), Some(version)) = (toml_string(t.get("name")), toml_string(t.get("version"))) else { continue };
        if name.is_empty() || version.is_empty() || !PYPI_NAME.is_match(&name) {
            continue;
        }
        if poetry {
            if let Some(kind) = toml_string(t.get("source.type"))
                && ["directory", "file", "url", "git"].contains(&kind.as_str())
            {
                continue;
            }
        } else if t.get("source").is_some_and(|s| UV_LOCAL.is_match(s)) {
            continue;
        }
        out.push(pkg(Ecosystem::PyPI, &pypi_name(&name), &version, file));
    }
    out
}

/// Pipfile.lock: the "==" pins of "default" and "develop".
fn parse_pipfile_lock(text: &str, file: &str) -> Result<Vec<Pkg>, String> {
    let json: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for section in ["default", "develop"] {
        let Some(deps) = json.get(section).and_then(Value::as_object) else { continue };
        for (name, v) in deps {
            let Some(pin) = v.get("version").and_then(str_of).and_then(|s| s.strip_prefix("==")) else { continue };
            if !PYPI_NAME.is_match(name) {
                continue;
            }
            out.push(pkg(Ecosystem::PyPI, &pypi_name(name), pin, file));
        }
    }
    Ok(out)
}

/// go.sum: the modules whose code the build uses (not the lines of a go.mod alone). OSV.dev wants no "v".
fn parse_go_sum(text: &str, file: &str) -> Vec<Pkg> {
    static LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^(\S+)\s+v(\S+?)(/go\.mod)?\s+h1:"));
    lines(text)
        .filter_map(|line| {
            let m = LINE.captures(line)?;
            m.get(3).is_none().then(|| pkg(Ecosystem::Go, &m[1], &m[2], file))
        })
        .collect()
}

/// go.mod: the require lines, alone or in a block.
fn parse_go_mod(text: &str, file: &str) -> Vec<Pkg> {
    static REQ: LazyLock<Regex> = LazyLock::new(|| re(r#"^"?([^\s"]+)"?\s+v(\S+)$"#));
    static OPEN: LazyLock<Regex> = LazyLock::new(|| re(r"^([a-z]+)\s*\($"));
    static SINGLE: LazyLock<Regex> = LazyLock::new(|| re(r"^require\s+(.+)$"));
    let mut out = Vec::new();
    let mut add = |s: &str| {
        if let Some(m) = REQ.captures(s.trim()) {
            out.push(pkg(Ecosystem::Go, &m[1], &m[2], file));
        }
    };
    let mut block: Option<String> = None;
    for raw in lines(text) {
        let line = raw.split("//").next().unwrap_or("").trim();
        if let Some(b) = &block {
            if line == ")" {
                block = None;
            } else if b == "require" {
                add(line);
            }
            continue;
        }
        if let Some(open) = OPEN.captures(line) {
            block = Some(open[1].to_owned());
            continue;
        }
        if let Some(single) = SINGLE.captures(line) {
            add(&single[1]);
        }
    }
    out
}

/// Cargo.lock: the crates of a registry. A crate with no source is a crate of the workspace.
fn parse_cargo_lock(text: &str, file: &str) -> Vec<Pkg> {
    static SOURCE: LazyLock<Regex> = LazyLock::new(|| re(r"^(registry|sparse)\+"));
    static NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_-]{1,64}$"));
    let mut out = Vec::new();
    for t in package_tables(text) {
        let (Some(name), Some(version), Some(source)) =
            (toml_string(t.get("name")), toml_string(t.get("version")), toml_string(t.get("source")))
        else {
            continue;
        };
        if name.is_empty() || version.is_empty() || !SOURCE.is_match(&source) || !NAME.is_match(&name) {
            continue;
        }
        out.push(pkg(Ecosystem::Crates, &name, &version, file));
    }
    out
}

/// Gemfile.lock: the specs of the GEM sections (not PATH or GIT), without the platform of a version.
fn parse_gemfile_lock(text: &str, file: &str) -> Vec<Pkg> {
    static SPEC: LazyLock<Regex> = LazyLock::new(|| re(r"^ {4}([A-Za-z0-9][A-Za-z0-9._-]*) \(([^)\s]+)\)$"));
    static VERSION: LazyLock<Regex> = LazyLock::new(|| re(r"^\d+(\.[0-9A-Za-z]+)*$"));
    let mut out = Vec::new();
    let mut section = String::new();
    let mut specs = false;
    for line in lines(text) {
        if line.starts_with(|c: char| c.is_ascii_uppercase()) {
            section = line.trim().to_owned();
            specs = false;
            continue;
        }
        if section != "GEM" {
            continue;
        }
        if line == "  specs:" {
            specs = true;
            continue;
        }
        if !specs {
            continue;
        }
        let Some(m) = SPEC.captures(line) else { continue };
        let version = m[2].split('-').next().unwrap_or("");
        if VERSION.is_match(version) {
            out.push(pkg(Ecosystem::RubyGems, &m[1], version, file));
        }
    }
    out
}

/// composer.lock: "packages" and "packages-dev", with no "v" in front, and no dev branch.
fn parse_composer_lock(text: &str, file: &str) -> Result<Vec<Pkg>, String> {
    static NAME: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^[a-z0-9_.-]+/[a-z0-9_.-]+$"));
    static DEV: LazyLock<Regex> = LazyLock::new(|| re(r"(^|-)dev\b"));
    let json: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    for section in ["packages", "packages-dev"] {
        let Some(list) = json.get(section).and_then(Value::as_array) else { continue };
        for p in list {
            let (Some(name), Some(version)) = (p.get("name").and_then(str_of), p.get("version").and_then(str_of)) else { continue };
            if !NAME.is_match(name) {
                continue;
            }
            if p.get("dist").and_then(|d| d.get("type")).and_then(str_of) == Some("path") {
                continue;
            }
            let version = match version.strip_prefix('v') {
                Some(rest) if rest.starts_with(|c: char| c.is_ascii_digit()) => rest,
                _ => version,
            };
            if !version.starts_with(|c: char| c.is_ascii_digit()) || DEV.is_match(version) {
                continue;
            }
            out.push(pkg(Ecosystem::Packagist, name, version, file));
        }
    }
    Ok(out)
}

/// gradle.lockfile: "group:artifact:version=configurations" lines, as Maven packages.
fn parse_gradle_lock(text: &str, file: &str) -> Vec<Pkg> {
    static LINE: LazyLock<Regex> =
        LazyLock::new(|| re(r"^([A-Za-z0-9_.-]+):([A-Za-z0-9_.-]+):([A-Za-z0-9_.+-]+)="));
    lines(text)
        .filter_map(|line| {
            let m = LINE.captures(line.trim())?;
            Some(pkg(Ecosystem::Maven, &format!("{}:{}", &m[1], &m[2]), &m[3], file))
        })
        .collect()
}

/// pom.xml: the dependencies with a plain version, or a version of a property of the same file.
/// A version range, a version from a parent pom or an unknown property gives no package.
fn parse_pom(text: &str, file: &str) -> Result<Vec<Pkg>, String> {
    static PROP: LazyLock<Regex> = LazyLock::new(|| re(r"^\$\{([^}]+)\}$"));
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9][0-9A-Za-z.+_-]{0,63}$"));
    static ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_.-]+$"));
    let doc = roxmltree::Document::parse_with_options(
        text,
        // No entity expansion: a pom is data, not code, and a "billion laughs" file must not grow.
        roxmltree::ParsingOptions { allow_dtd: false, ..Default::default() },
    )
    .map_err(|e| e.to_string())?;
    let child = |n: roxmltree::Node<'_, '_>, tag: &str| {
        n.children().find(|c| c.is_element() && c.tag_name().name() == tag).and_then(|c| c.text()).map(|t| t.trim().to_owned())
    };
    let root = doc.root_element();
    let mut props: HashMap<String, String> = HashMap::new();
    if let Some(p) = root.children().find(|c| c.is_element() && c.tag_name().name() == "properties") {
        for e in p.children().filter(|c| c.is_element()) {
            if let Some(t) = e.text() {
                props.insert(e.tag_name().name().to_owned(), t.trim().to_owned());
            }
        }
    }
    let mut out = Vec::new();
    for dep in doc.descendants().filter(|n| n.is_element() && n.tag_name().name() == "dependency") {
        // Only the dependencies of the project: not the ones of a plugin's configuration.
        let under_ok = dep.ancestors().skip(1).take(4).any(|a| matches!(a.tag_name().name(), "dependencies"))
            && !dep.ancestors().any(|a| matches!(a.tag_name().name(), "plugin" | "plugins" | "pluginManagement" | "profiles"));
        if !under_ok {
            continue;
        }
        let (Some(group), Some(artifact), Some(raw)) = (child(dep, "groupId"), child(dep, "artifactId"), child(dep, "version")) else {
            continue;
        };
        let version = match PROP.captures(&raw) {
            Some(c) => match props.get(&c[1]) {
                Some(v) => v.clone(),
                None => continue,
            },
            None => raw,
        };
        if !ID.is_match(&group) || !ID.is_match(&artifact) || !PLAIN.is_match(&version) {
            continue;
        }
        out.push(pkg(Ecosystem::Maven, &format!("{group}:{artifact}"), &version, file));
    }
    Ok(out)
}

/// The packages of one lockfile. It fails when a JSON lockfile is not valid JSON.
pub fn parse_lockfile(kind: LockKind, text: &str, file: &str) -> Result<Vec<Pkg>, String> {
    Ok(match kind {
        LockKind::Npm => parse_npm_lock(text, file)?,
        LockKind::Pnpm => parse_pnpm_lock(text, file),
        LockKind::Yarn => parse_yarn_lock(text, file),
        LockKind::Requirements => parse_requirements(text, file),
        LockKind::Poetry => parse_python_lock(text, file, true),
        LockKind::Uv => parse_python_lock(text, file, false),
        LockKind::Pipfile => parse_pipfile_lock(text, file)?,
        LockKind::GoSum => parse_go_sum(text, file),
        LockKind::GoMod => parse_go_mod(text, file),
        LockKind::Cargo => parse_cargo_lock(text, file),
        LockKind::Gemfile => parse_gemfile_lock(text, file),
        LockKind::Composer => parse_composer_lock(text, file)?,
        LockKind::Gradle => parse_gradle_lock(text, file),
        LockKind::Pom => parse_pom(text, file)?,
    })
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn folder(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub struct Collected {
    pub packages: Vec<Pkg>,
    pub truncated: bool,
    /// The lockfiles that Moss could not read.
    pub unreadable: Vec<String>,
}

/// The packages of the lockfiles of a project, without doubles, up to `MAX_PACKAGES`. A go.mod counts
/// only when its folder has no go.sum.
pub fn collect_packages(files: &[(String, String)]) -> Collected {
    let sums: HashSet<&str> = files
        .iter()
        .filter(|(p, _)| lockfile_kind(base(p)) == Some(LockKind::GoSum))
        .map(|(p, _)| folder(p))
        .collect();
    let mut seen: HashSet<(Ecosystem, String, String, String)> = HashSet::new();
    let mut packages = Vec::new();
    let mut unreadable = Vec::new();
    for (path, text) in files {
        let Some(kind) = lockfile_kind(base(path)) else { continue };
        if kind == LockKind::GoMod && sums.contains(folder(path)) {
            continue;
        }
        let Ok(list) = parse_lockfile(kind, text, path) else {
            unreadable.push(path.clone());
            continue;
        };
        for p in list {
            if !seen.insert((p.ecosystem, p.name.clone(), p.version.clone(), p.file.clone())) {
                continue;
            }
            if packages.len() >= MAX_PACKAGES {
                return Collected { packages, truncated: true, unreadable };
            }
            packages.push(p);
        }
    }
    Collected { packages, truncated: false, unreadable }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Ecosystem::*;

    macro_rules! fx {
        ($name:literal) => {
            include_str!(concat!("fixtures/", $name))
        };
    }

    fn names(list: &[Pkg]) -> Vec<String> {
        list.iter().map(|p| format!("{}@{}", p.name, p.version)).collect()
    }

    fn parse(kind: LockKind, text: &str) -> Vec<Pkg> {
        parse_lockfile(kind, text, "f").unwrap_or_default()
    }

    #[test]
    fn kinds_of_files() {
        assert_eq!(lockfile_kind("Package-Lock.json"), Some(LockKind::Npm));
        assert_eq!(lockfile_kind("requirements-dev.txt"), Some(LockKind::Requirements));
        assert_eq!(lockfile_kind("requirements.txt"), Some(LockKind::Requirements));
        assert_eq!(lockfile_kind("Cargo.lock"), Some(LockKind::Cargo));
        assert_eq!(lockfile_kind("package.json"), None);
        assert_eq!(lockfile_kind("pom.xml"), Some(LockKind::Pom));
    }

    #[test]
    fn npm_v3_and_v1() {
        let v3 = parse(LockKind::Npm, fx!("package-lock.json.txt"));
        assert_eq!(names(&v3), ["@scope/util@2.0.1", "real-name@3.0.0", "lodash@4.17.20", "minimist@1.2.0"]);
        assert!(v3.iter().all(|p| p.ecosystem == Npm && p.file == "f"));
        let v1 = parse(LockKind::Npm, fx!("package-lock-v1.json.txt"));
        assert_eq!(names(&v1), ["express@4.17.1", "accepts@1.3.7"]);
        assert!(parse_lockfile(LockKind::Npm, "{ not json", "f").is_err());
    }

    #[test]
    fn pnpm_all_key_forms() {
        let list = parse(LockKind::Pnpm, fx!("pnpm-lock.yaml.txt"));
        assert_eq!(
            names(&list),
            ["lodash@4.17.20", "@babel/core@7.22.5", "minimist@1.2.0", "react@18.2.0", "left-pad@1.3.0"]
        );
        assert_eq!(pnpm_key("/foo/1.0.0_react@18.0.0").map(|k| k.1).as_deref(), Some("1.0.0"));
        assert_eq!(pnpm_key("foo@file:../x"), None);
    }

    #[test]
    fn yarn_v1_and_berry() {
        let v1 = parse(LockKind::Yarn, fx!("yarn-v1.lock.txt"));
        assert_eq!(names(&v1), ["lodash@4.17.20", "@scope/pkg@1.2.3", "alias-real@2.0.0"]);
        let berry = parse(LockKind::Yarn, fx!("yarn-berry.lock.txt"));
        assert_eq!(names(&berry), ["@scope/pkg@1.2.3", "lodash@4.17.20"]);
    }

    #[test]
    fn pip_requirements() {
        let list = parse(LockKind::Requirements, fx!("requirements.txt.txt"));
        assert_eq!(names(&list), ["django@3.2.0", "requests@2.25.1", "pillow@9.0.0", "some-pkg@1.0"]);
        assert!(list.iter().all(|p| p.ecosystem == PyPI));
    }

    #[test]
    fn poetry_uv_and_pipfile() {
        let poetry = parse(LockKind::Poetry, fx!("poetry.lock.txt"));
        assert_eq!(names(&poetry), ["django@3.2.0", "pyyaml@5.3.1"]);
        let uv = parse(LockKind::Uv, fx!("uv.lock.txt"));
        assert_eq!(names(&uv), ["flask@2.0.0"]);
        let pipfile = parse(LockKind::Pipfile, fx!("Pipfile.lock.txt"));
        assert_eq!(names(&pipfile), ["django@3.2.0", "pytest@7.0.0"]);
    }

    #[test]
    fn cargo_registry_only() {
        let list = parse(LockKind::Cargo, fx!("Cargo.lock.txt"));
        assert_eq!(names(&list), ["regex@1.5.0", "time@0.1.43"]);
        assert!(list.iter().all(|p| p.ecosystem == Crates));
    }

    #[test]
    fn go_sum_and_mod() {
        let sum = parse(LockKind::GoSum, fx!("go.sum.txt"));
        assert_eq!(names(&sum), ["github.com/gin-gonic/gin@1.6.3", "golang.org/x/text@0.3.5"]);
        let gomod = parse(LockKind::GoMod, fx!("go.mod.txt"));
        assert_eq!(names(&gomod), ["github.com/gin-gonic/gin@1.6.3", "golang.org/x/text@0.3.5", "github.com/pkg/errors@0.9.1"]);
        // The go.mod of a folder with a go.sum does not count twice.
        let files = vec![
            ("svc/go.sum".to_owned(), fx!("go.sum.txt").to_owned()),
            ("svc/go.mod".to_owned(), fx!("go.mod.txt").to_owned()),
            ("other/go.mod".to_owned(), fx!("go.mod.txt").to_owned()),
        ];
        let c = collect_packages(&files);
        assert_eq!(c.packages.iter().filter(|p| p.file == "svc/go.mod").count(), 0);
        assert_eq!(c.packages.iter().filter(|p| p.file == "other/go.mod").count(), 3);
    }

    #[test]
    fn maven_gradle_lock_and_pom() {
        let gradle = parse(LockKind::Gradle, fx!("gradle.lockfile.txt"));
        assert_eq!(names(&gradle), ["org.springframework:spring-core@5.3.0", "com.google.guava:guava@30.0-jre"]);
        assert!(gradle.iter().all(|p| p.ecosystem == Maven));
        let pom = parse(LockKind::Pom, fx!("pom.xml.txt"));
        assert_eq!(names(&pom), ["org.apache.logging.log4j:log4j-core@2.14.1", "junit:junit@4.13.2"]);
        assert!(parse_lockfile(LockKind::Pom, "<project>", "pom.xml").is_err());
        assert!(parse_lockfile(LockKind::Pom, "<!DOCTYPE a [<!ENTITY b \"c\">]><a/>", "pom.xml").is_err());
    }

    #[test]
    fn ruby_and_php() {
        let gem = parse(LockKind::Gemfile, fx!("Gemfile.lock.txt"));
        assert_eq!(names(&gem), ["rails@6.0.0", "nokogiri@1.10.9"]);
        let php = parse(LockKind::Composer, fx!("composer.lock.txt"));
        assert_eq!(names(&php), ["symfony/http-kernel@4.4.0", "phpunit/phpunit@9.5.0"]);
    }

    #[test]
    fn garbage_gives_nothing_and_never_panics() {
        let long = "x".repeat(100_000);
        let texts = [
            "",
            "\0\0\0",
            "{",
            "[[package]]\nname = ",
            "[[package]]\nname = \"a\"\nversion = \"\u{1F600}\"\n",
            "\u{feff}\u{e9}\u{1F600}",
            long.as_str(),
            "  \n\t\n",
            "@@@\n  : :\n",
            "lockfileVersion: 9\npackages:\n  '':\n  '/':\n  ':':\n  '@/@':\n  \"@\":\n",
            "\"@\":\n  version \"1.0.0\"\n\"@@\":\n  resolution: \"@@\"\n",
            "{\"packages\": {\"node_modules/\": {\"version\": \"1.0.0\"}, \"node_modules/x\": 5, \"node_modules/y\": {\"version\": 7}}}",
            "<project><dependency><version>1</version></dependency></project>",
        ];
        for kind in [
            LockKind::Npm,
            LockKind::Pnpm,
            LockKind::Yarn,
            LockKind::Requirements,
            LockKind::Poetry,
            LockKind::Pipfile,
            LockKind::Uv,
            LockKind::GoSum,
            LockKind::GoMod,
            LockKind::Cargo,
            LockKind::Gemfile,
            LockKind::Composer,
            LockKind::Gradle,
            LockKind::Pom,
        ] {
            for t in texts {
                let _ = parse_lockfile(kind, t, "f");
            }
        }
    }

    #[test]
    fn collect_removes_doubles_and_tells_unreadable() {
        let files = vec![
            ("a/requirements.txt".to_owned(), "django==3.2.0\ndjango==3.2.0\n".to_owned()),
            ("b/package-lock.json".to_owned(), "{ broken".to_owned()),
            ("README.md".to_owned(), "x".to_owned()),
        ];
        let c = collect_packages(&files);
        assert_eq!(names(&c.packages), ["django@3.2.0"]);
        assert_eq!(c.unreadable, ["b/package-lock.json"]);
        assert!(!c.truncated);
    }
}
