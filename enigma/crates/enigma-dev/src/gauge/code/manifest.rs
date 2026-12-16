//! The readers of the files that describe a part of a project: package.json and the Python dependency
//! files, pom.xml, build.gradle and go.mod, Dockerfiles, compose files and the Spring config (`manifest.ts`
//! of Rumi). Each reader is small and runs no tool. A file that does not parse gives what the reader found
//! so far.

use super::repo::re;
use super::syntax::{base_of, dir_of, line_in, line_starts};
use serde::Deserialize;
use serde::de::{MapAccess, SeqAccess, Visitor};
use std::collections::{BTreeMap, HashMap};

/// A dependency: a package name, its version spec and its line in the file.
#[derive(Debug, Clone, PartialEq)]
pub struct Dep {
    pub name: String,
    pub version: String,
    pub file: String,
    pub line: u32,
}

/// The dependencies by name, in the order of the file (the order decides which client a store shows).
#[derive(Debug, Clone, Default)]
pub struct DepMap {
    list: Vec<Dep>,
    index: HashMap<String, usize>,
}

impl DepMap {
    pub fn has(&self, name: &str) -> bool {
        self.index.contains_key(name)
    }

    pub fn get(&self, name: &str) -> Option<&Dep> {
        self.index.get(name).map(|i| &self.list[*i])
    }

    /// Add a dependency that is not there yet.
    pub fn add(&mut self, dep: Dep) {
        if !self.has(&dep.name) {
            self.set(dep);
        }
    }

    /// Add a dependency, or replace the one with its name (it keeps its place).
    pub fn set(&mut self, dep: Dep) {
        match self.index.get(&dep.name) {
            Some(i) => self.list[*i] = dep,
            None => {
                self.index.insert(dep.name.clone(), self.list.len());
                self.list.push(dep);
            }
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = &Dep> {
        self.list.iter()
    }

    pub fn names(&self) -> impl Iterator<Item = &str> {
        self.list.iter().map(|d| d.name.as_str())
    }

    pub fn len(&self) -> usize {
        self.list.len()
    }

    pub fn is_empty(&self) -> bool {
        self.list.is_empty()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ManifestKind {
    Npm,
    Python,
    Maven,
    Gradle,
    Go,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AndroidKind {
    App,
    Library,
}

#[derive(Debug, Clone)]
pub struct Manifest {
    pub kind: ManifestKind,
    pub file: String,
    /// The folder of the part that the file describes.
    pub dir: String,
    pub name: Option<String>,
    /// The dependencies by name. Python names are in lowercase; Java names are "group:artifact".
    pub deps: DepMap,
    /// The scripts of package.json, in the order of the file.
    pub scripts: Vec<(String, String)>,
    /// The node version spec from engines, the Python spec, the Java release or the Go version.
    pub runtime: Option<String>,
    pub main: Option<String>,
    pub bin: bool,
    /// A workspace root or a parent build: it holds parts, it is not a part.
    pub container: bool,
    /// Gradle: an Android app or an Android library.
    pub android: Option<AndroidKind>,
}

impl Manifest {
    pub fn script(&self, key: &str) -> Option<&str> {
        self.scripts.iter().find(|(k, _)| k == key).map(|(_, v)| v.as_str())
    }
}

fn blank(kind: ManifestKind, file: &str, dir: &str) -> Manifest {
    Manifest {
        kind,
        file: file.to_owned(),
        dir: dir.to_owned(),
        name: None,
        deps: DepMap::default(),
        scripts: Vec::new(),
        runtime: None,
        main: None,
        bin: false,
        container: false,
        android: None,
    }
}

/// The text without a byte order mark at its start. JavaScript's `trim` and `\s` treat it as a space, Rust's do not.
fn no_bom(text: &str) -> &str {
    text.strip_prefix('\u{feff}').unwrap_or(text)
}

/// "8.11" from "^8.11.3", "5" from "^5", "" from "latest".
pub fn major_minor(spec: &str) -> String {
    match re!(r"(\d+)(?:\.(\d+))?").captures(spec) {
        None => String::new(),
        Some(m) => match m.get(2) {
            Some(minor) => format!("{}.{}", &m[1], minor.as_str()),
            None => m[1].to_owned(),
        },
    }
}

/// The major version of a spec: 22 from ">=22" or "22.x".
pub fn major(spec: Option<&str>) -> Option<String> {
    re!(r"(\d+)").captures(spec?).map(|m| m[1].to_owned())
}

// ---------------------------------------------------------------------------
// JSON, in the order of the file
// ---------------------------------------------------------------------------

/// A JSON value whose objects keep the order of the file (`serde_json::Value` sorts the keys).
#[derive(Debug)]
enum Json {
    Null,
    Bool,
    Num,
    Str(String),
    Arr,
    Obj(Vec<(String, Json)>),
}

impl Json {
    fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(pairs) => pairs.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    fn str(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }
}

impl<'de> Deserialize<'de> for Json {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Json;
            fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("JSON")
            }
            fn visit_unit<E>(self) -> Result<Json, E> {
                Ok(Json::Null)
            }
            fn visit_bool<E>(self, _: bool) -> Result<Json, E> {
                Ok(Json::Bool)
            }
            fn visit_i64<E>(self, _: i64) -> Result<Json, E> {
                Ok(Json::Num)
            }
            fn visit_u64<E>(self, _: u64) -> Result<Json, E> {
                Ok(Json::Num)
            }
            fn visit_f64<E>(self, _: f64) -> Result<Json, E> {
                Ok(Json::Num)
            }
            fn visit_str<E>(self, s: &str) -> Result<Json, E> {
                Ok(Json::Str(s.to_owned()))
            }
            fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Json, A::Error> {
                while seq.next_element::<Json>()?.is_some() {}
                Ok(Json::Arr)
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Json, A::Error> {
                let mut out: Vec<(String, Json)> = Vec::new();
                while let Some((k, v)) = map.next_entry::<String, Json>()? {
                    // A key twice: the last value wins, at the place of the first (as in JavaScript).
                    match out.iter_mut().find(|(key, _)| *key == k) {
                        Some(slot) => slot.1 = v,
                        None => out.push((k, v)),
                    }
                }
                Ok(Json::Obj(out))
            }
        }
        d.deserialize_any(V)
    }
}

fn read_package_json(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Npm, file, dir_of(file));
    let Ok(json) = serde_json::from_str::<Json>(text) else { return m };
    let Json::Obj(_) = &json else { return m };
    let starts = line_starts(text);
    m.name = json.get("name").and_then(Json::str).map(str::to_owned);
    m.container = match json.get("workspaces") {
        Some(Json::Arr) => true,
        Some(ws @ Json::Obj(_)) => ws.get("packages").is_some(),
        _ => false,
    };
    m.main = json.get("main").and_then(Json::str).map(str::to_owned);
    m.bin = json.get("bin").is_some();
    m.runtime = json.get("engines").and_then(|e| e.get("node")).and_then(Json::str).map(str::to_owned);
    if let Some(Json::Obj(scripts)) = json.get("scripts") {
        for (k, v) in scripts {
            if let Json::Str(v) = v {
                m.scripts.push((k.clone(), v.clone()));
            }
        }
    }
    for key in ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"] {
        let Some(Json::Obj(deps)) = json.get(key) else { continue };
        for (name, version) in deps {
            if m.deps.has(name) {
                continue;
            }
            let at = regex::Regex::new(&format!(r#""{}"\s*:"#, regex::escape(name))).ok().and_then(|r| r.find(text)).map_or(0, |f| f.start());
            m.deps.add(Dep {
                name: name.clone(),
                version: version.str().unwrap_or("").to_owned(),
                file: file.to_owned(),
                line: line_in(&starts, at),
            });
        }
    }
    m
}

// ---------------------------------------------------------------------------
// Python
// ---------------------------------------------------------------------------

/// "psycopg[binary]==3.1.18" gives the name "psycopg" and the version "==3.1.18".
fn py_spec(raw: &str) -> Option<(String, String)> {
    let m = re!(r"^\s*([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*(.*)$").captures(raw)?;
    let version = m[2].split(';').next().unwrap_or("").trim().to_owned();
    Some((m[1].to_lowercase().replace('_', "-"), version))
}

fn py_dir(file: &str) -> String {
    let dir = dir_of(file);
    if base_of(dir) == "requirements" { dir_of(dir).to_owned() } else { dir.to_owned() }
}

fn read_requirements(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Python, file, &py_dir(file));
    for (i, raw) in text.split('\n').enumerate() {
        let line = re!(r"\s#.*$").replace(raw, "");
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with('-') {
            continue;
        }
        if let Some((name, version)) = py_spec(line) {
            m.deps.add(Dep { name, version, file: file.to_owned(), line: i as u32 + 1 });
        }
    }
    m
}

/// The lines of a TOML table, with their numbers: [project], [tool.poetry.dependencies].
fn toml_table(text: &str, table: &str) -> Vec<(String, u32)> {
    let mut out = Vec::new();
    let mut inside = false;
    for (i, raw) in text.split('\n').enumerate() {
        if let Some(head) = re!(r"^\s*\[([^\]]+)\]\s*$").captures(raw) {
            inside = head[1].trim() == table;
            continue;
        }
        if inside {
            out.push((raw.to_owned(), i as u32 + 1));
        }
    }
    out
}

fn read_pyproject(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Python, file, dir_of(file));
    let project = toml_table(text, "project");
    let project_text = project.iter().map(|l| l.0.as_str()).collect::<Vec<_>>().join("\n");
    m.name = re!(r#"(?m)^\s*name\s*=\s*["']([^"']+)"#).captures(&project_text).map(|c| c[1].to_owned());
    m.runtime = re!(r#"(?m)^\s*requires-python\s*=\s*["']([^"']+)"#).captures(&project_text).map(|c| c[1].to_owned());
    let mut in_deps = false;
    for (line_text, line) in &project {
        if re!(r"^\s*dependencies\s*=\s*\[").is_match(line_text) {
            in_deps = true;
        }
        if in_deps {
            for s in re!(r#"["']([^"']+)["']"#).captures_iter(line_text) {
                if let Some((name, version)) = py_spec(&s[1]) {
                    m.deps.add(Dep { name, version, file: file.to_owned(), line: *line });
                }
            }
            if line_text.contains(']') && re!(r"\[[^\]]*\]").replace_all(line_text, "").contains(']') {
                in_deps = false;
            }
        }
    }
    for table in ["tool.poetry.dependencies", "tool.poetry.group.main.dependencies"] {
        for (line_text, line) in toml_table(text, table) {
            let Some(d) = re!(r#"^\s*([A-Za-z0-9][\w.-]*)\s*=\s*(?:["']([^"']*)["']|\{[^}]*version\s*=\s*["']([^"']*)["'])"#).captures(&line_text) else {
                continue;
            };
            let name = d[1].to_lowercase().replace('_', "-");
            let version = d.get(2).or(d.get(3)).map_or("", |v| v.as_str()).to_owned();
            if name == "python" {
                if m.runtime.is_none() {
                    m.runtime = Some(version);
                }
            } else {
                m.deps.add(Dep { name, version, file: file.to_owned(), line });
            }
        }
    }
    if m.name.is_none() {
        let poetry = toml_table(text, "tool.poetry").iter().map(|l| l.0.as_str()).collect::<Vec<_>>().join("\n");
        m.name = re!(r#"(?m)^\s*name\s*=\s*["']([^"']+)"#).captures(&poetry).map(|c| c[1].to_owned());
    }
    m
}

fn read_pipfile(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Python, file, dir_of(file));
    for (line_text, line) in toml_table(text, "packages") {
        let Some(d) = re!(r#"^\s*["']?([A-Za-z0-9][\w.-]*)["']?\s*=\s*(?:["']([^"']*)["']|\{[^}]*version\s*=\s*["']([^"']*)["'])"#).captures(&line_text) else {
            continue;
        };
        let name = d[1].to_lowercase().replace('_', "-");
        let version = d.get(2).or(d.get(3)).map_or("", |v| v.as_str()).to_owned();
        m.deps.set(Dep { name, version, file: file.to_owned(), line });
    }
    m.runtime = re!(r#"python_version\s*=\s*["']([^"']+)"#).captures(text).map(|c| c[1].to_owned());
    m
}

// ---------------------------------------------------------------------------
// Maven, Gradle and Go
// ---------------------------------------------------------------------------

fn read_pom(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Maven, file, dir_of(file));
    let starts = line_starts(text);
    let mut props: HashMap<String, String> = HashMap::new();
    let block = re!(r"<properties>([\s\S]*?)</properties>").captures(text).map_or("", |c| c.get(1).map_or("", |g| g.as_str()));
    for p in re!(r"<([\w.-]+)>([^<]*)</([\w.-]+)>").captures_iter(block) {
        if p[1] == p[3] {
            props.insert(p[1].to_owned(), p[2].trim().to_owned());
        }
    }
    let resolve = |v: &str| re!(r"\$\{([^}]+)\}").replace_all(v, |c: &regex::Captures| props.get(&c[1]).cloned().unwrap_or_default()).into_owned();
    for d in re!(r"<dependency>([\s\S]*?)</dependency>").captures_iter(text) {
        let body = &d[1];
        let tag = |t: &str| {
            regex::Regex::new(&format!(r"<{t}>([^<]+)</{t}>")).ok().and_then(|r| r.captures(body).map(|c| c[1].trim().to_owned())).unwrap_or_default()
        };
        let group = tag("groupId");
        let artifact = tag("artifactId");
        if artifact.is_empty() {
            continue;
        }
        let version = resolve(&tag("version"));
        let at = d.get(0).map_or(0, |g| g.start());
        m.deps.add(Dep { name: format!("{group}:{artifact}"), version, file: file.to_owned(), line: line_in(&starts, at) });
    }
    m.runtime = ["java.version", "maven.compiler.release", "maven.compiler.target", "maven.compiler.source"]
        .iter()
        .find_map(|k| props.get(*k).cloned())
        .or_else(|| re!(r"<release>(\d+)</release>").captures(text).map(|c| c[1].to_owned()));
    let own = re!(r"<parent>[\s\S]*?</parent>").replace_all(text, "");
    let own = re!(r"<dependencies>[\s\S]*?</dependencies>").replace_all(&own, "");
    let own = re!(r"<dependencyManagement>[\s\S]*?</dependencyManagement>").replace_all(&own, "");
    let own = re!(r"<build>[\s\S]*?</build>").replace_all(&own, "");
    m.name = re!(r"<artifactId>([^<]+)</artifactId>").captures(&own).map(|c| c[1].trim().to_owned());
    m.container = re!(r"<modules>[\s\S]*?<module>").is_match(text) || re!(r"<packaging>\s*pom\s*<").is_match(text);
    m
}

fn read_gradle(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Gradle, file, dir_of(file));
    let starts = line_starts(text);
    for d in re!(r#"\b(?:implementation|api|compileOnly|runtimeOnly|developmentOnly|kapt|ksp|annotationProcessor)\s*\(?\s*["']([^"':\s]+):([^"':\s]+)(?::([^"'\s]+))?["']"#).captures_iter(text) {
        let name = format!("{}:{}", &d[1], &d[2]);
        let at = d.get(0).map_or(0, |g| g.start());
        m.deps.add(Dep { name, version: d.get(3).map_or("", |v| v.as_str()).to_owned(), file: file.to_owned(), line: line_in(&starts, at) });
    }
    if re!(r"com\.android\.application|android\.application").is_match(text) {
        m.android = Some(AndroidKind::App);
    } else if re!(r"com\.android\.library|android\.library").is_match(text) {
        m.android = Some(AndroidKind::Library);
    }
    if let Some(boot) = re!(r"org\.springframework\.boot").find(text)
        && !m.deps.has("org.springframework.boot:plugin") {
            let version = re!(r#"org\.springframework\.boot['"]?\)?\s*version\s*['"]([^'"]+)"#).captures(text).map_or("", |c| c.get(1).map_or("", |g| g.as_str())).to_owned();
            m.deps.set(Dep { name: "org.springframework.boot:plugin".into(), version, file: file.to_owned(), line: line_in(&starts, boot.start()) });
        }
    m.runtime = [
        r"JavaLanguageVersion\.of\(\s*(\d+)\s*\)",
        r"JavaVersion\.VERSION_(\d+)",
        r"jvmToolchain\(\s*(\d+)\s*\)",
        r#"sourceCompatibility\s*=\s*['"]?(\d+)"#,
    ]
    .iter()
    .find_map(|p| regex::Regex::new(p).ok().and_then(|r| r.captures(text).map(|c| c[1].to_owned())));
    m
}

fn read_go_mod(file: &str, text: &str) -> Manifest {
    let mut m = blank(ManifestKind::Go, file, dir_of(file));
    m.name = re!(r"(?m)^\s*module\s+(\S+)").captures(text).map(|c| c[1].to_owned());
    m.runtime = re!(r"(?m)^\s*go\s+(\d+\.\d+)").captures(text).map(|c| c[1].to_owned());
    let mut block = false;
    for (i, raw) in text.split('\n').enumerate() {
        let line = re!(r"//.*$").replace(raw, "");
        let line = line.trim();
        if re!(r"^require\s*\($").is_match(line) {
            block = true;
            continue;
        }
        if block && line == ")" {
            block = false;
            continue;
        }
        let d = if block { re!(r"^(\S+)\s+(v\S+)").captures(line) } else { re!(r"^require\s+(\S+)\s+(v\S+)").captures(line) };
        if let Some(d) = d {
            m.deps.add(Dep { name: d[1].to_owned(), version: d[2].to_owned(), file: file.to_owned(), line: i as u32 + 1 });
        }
    }
    m
}

/// The kind of a dependency file, from its name.
pub fn manifest_kind(path: &str) -> Option<ManifestKind> {
    let name = base_of(path);
    if name == "package.json" {
        return Some(ManifestKind::Npm);
    }
    if re!(r"^requirements[\w.-]*\.(?:txt|in)$").is_match(name)
        || (base_of(dir_of(path)) == "requirements" && name.ends_with(".txt"))
        || name == "pyproject.toml"
        || name == "Pipfile"
    {
        return Some(ManifestKind::Python);
    }
    match name {
        "pom.xml" => Some(ManifestKind::Maven),
        "build.gradle" | "build.gradle.kts" => Some(ManifestKind::Gradle),
        "go.mod" => Some(ManifestKind::Go),
        _ => None,
    }
}

/// Read each dependency file of the project.
pub fn read_manifests(files: &BTreeMap<String, String>) -> Vec<Manifest> {
    let mut out = Vec::new();
    for (path, text) in files {
        let Some(kind) = manifest_kind(path) else { continue };
        let name = base_of(path);
        // A package.json with a mark does not parse as JSON, in Rumi either: it gives an empty manifest.
        let text = if kind == ManifestKind::Npm { text.as_str() } else { no_bom(text) };
        out.push(match kind {
            ManifestKind::Npm => read_package_json(path, text),
            ManifestKind::Python => match name {
                "pyproject.toml" => read_pyproject(path, text),
                "Pipfile" => read_pipfile(path, text),
                _ => read_requirements(path, text),
            },
            ManifestKind::Maven => read_pom(path, text),
            ManifestKind::Gradle => read_gradle(path, text),
            ManifestKind::Go => read_go_mod(path, text),
        });
    }
    out
}

// ---------------------------------------------------------------------------
// Dockerfiles, compose files and the Spring config
// ---------------------------------------------------------------------------

/// True for a Dockerfile: "Dockerfile", "api.Dockerfile", "Dockerfile.prod".
pub fn is_dockerfile(path: &str) -> bool {
    re!(r"(?i)^(?:Dockerfile(?:\.[\w-]+)?|[\w-]+\.Dockerfile)$").is_match(base_of(path))
}

pub fn is_compose(path: &str) -> bool {
    re!(r"(?i)^(?:docker-)?compose(?:\.[\w-]+)?\.ya?ml$").is_match(base_of(path))
}

#[derive(Debug, Clone, Default)]
pub struct Dockerfile {
    pub file: String,
    /// The images of the FROM lines: "node:22-alpine".
    pub from: Vec<String>,
    pub expose: Vec<(u32, u32)>,
    pub env: Vec<DockerEnv>,
    /// The text of the CMD, ENTRYPOINT and RUN lines.
    pub commands: Vec<(String, u32)>,
}

#[derive(Debug, Clone)]
pub struct DockerEnv {
    pub name: String,
    pub value: String,
    pub line: u32,
}

/// A command in the exec form, ["uvicorn", "--port", "8000"], as plain words.
pub fn plain_command(text: &str) -> String {
    let t = text.trim();
    if !t.starts_with('[') {
        return t.to_owned();
    }
    let t = t.strip_prefix('[').unwrap_or(t);
    let t = t.strip_suffix(']').unwrap_or(t);
    re!(r#""\s*,\s*""#).replace_all(t, " ").replace('"', "").trim().to_owned()
}

fn unquote_edge(s: &str) -> String {
    let s = s.strip_prefix(['"', '\'']).unwrap_or(s);
    s.strip_suffix(['"', '\'']).unwrap_or(s).to_owned()
}

pub fn read_dockerfile(file: &str, text: &str) -> Dockerfile {
    let text = no_bom(text);
    let mut out = Dockerfile { file: file.to_owned(), ..Dockerfile::default() };
    // Join the lines that end with a backslash, and keep the number of the first line.
    let mut lines: Vec<(String, u32)> = Vec::new();
    let mut carry: Option<(String, u32)> = None;
    for (i, raw) in text.split('\n').enumerate() {
        let part = raw.strip_suffix('\r').unwrap_or(raw);
        let mut cur = match carry.take() {
            Some((t, n)) => (format!("{t} {}", part.trim()), n),
            None => (part.trim().to_owned(), i as u32 + 1),
        };
        if part.ends_with('\\') {
            if cur.0.ends_with('\\') {
                cur.0.pop();
            }
            carry = Some(cur);
        } else {
            lines.push(cur);
        }
    }
    lines.extend(carry);
    for (line_text, line) in lines {
        let Some(m) = re!(r"^(\w+)\s+(.*)$").captures(&line_text) else { continue };
        let op = m[1].to_uppercase();
        let rest = &m[2];
        match op.as_str() {
            "FROM" => {
                let rest = re!(r"^--\S+\s+").replace(rest, "");
                out.from.push(rest.split_whitespace().next().unwrap_or("").to_owned());
            }
            "EXPOSE" => {
                for p in re!(r"(\d{2,5})(?:/\w+)?").captures_iter(rest) {
                    if let Ok(port) = p[1].parse() {
                        out.expose.push((port, line));
                    }
                }
            }
            "ENV" => {
                let pairs: Vec<(String, String)> = if rest.contains('=') {
                    re!(r#"([A-Za-z_]\w*)=("[^"]*"|'[^']*'|\S+)"#).captures_iter(rest).map(|p| (p[1].to_owned(), p[2].to_owned())).collect()
                } else {
                    let mut words = rest.split_whitespace();
                    let name = words.next().unwrap_or("").to_owned();
                    vec![(name, words.collect::<Vec<_>>().join(" "))]
                };
                for (name, value) in pairs {
                    if !name.is_empty() {
                        out.env.push(DockerEnv { name, value: unquote_edge(&value), line });
                    }
                }
            }
            "CMD" | "ENTRYPOINT" | "RUN" => out.commands.push((plain_command(rest), line)),
            _ => {}
        }
    }
    out
}

#[derive(Debug, Clone)]
pub struct YamlEntry {
    pub key: String,
    pub value: String,
    pub line: u32,
}

/// The lines of a YAML file as key paths: "services.api.build.context" and its value.
pub fn flatten_yaml(text: &str) -> Vec<YamlEntry> {
    let mut out = Vec::new();
    let mut stack: Vec<(usize, String)> = Vec::new();
    for (i, raw) in no_bom(text).split('\n').enumerate() {
        let no_comment = re!(r"\s+#.*$").replace(raw, "");
        let trimmed = no_comment.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let indent = no_comment.chars().count() - no_comment.trim_start().chars().count();
        let mut body = trimmed;
        let mut list = false;
        if let Some(rest) = body.strip_prefix("- ") {
            list = true;
            body = rest.trim();
        }
        while stack.last().is_some_and(|s| s.0 >= indent + usize::from(list)) {
            stack.pop();
        }
        let path: Vec<&str> = stack.iter().map(|s| s.1.as_str()).collect();
        if let Some(kv) = re!(r#"^([\w.$/-]+|"[^"]+"|'[^']+')\s*:(?:\s+(.*))?$"#).captures(body) {
            let key = unquote_edge(&kv[1]);
            let value = unquote_edge(kv.get(2).map_or("", |v| v.as_str()).trim());
            let mut full = path.clone();
            full.push(&key);
            out.push(YamlEntry { key: full.join("."), value: value.clone(), line: i as u32 + 1 });
            if value.is_empty() {
                stack.push((if list { indent + 2 } else { indent }, key));
            }
        } else if list {
            let mut full = path.clone();
            full.push("-");
            out.push(YamlEntry { key: full.join("."), value: unquote_edge(body), line: i as u32 + 1 });
        }
    }
    out
}

/// The keys of a Spring config: application.properties or application.yml.
pub fn read_spring_config(path: &str, text: &str) -> Vec<YamlEntry> {
    if re!(r"(?i)\.ya?ml$").is_match(path) {
        return flatten_yaml(text);
    }
    let mut out = Vec::new();
    for (i, raw) in no_bom(text).split('\n').enumerate() {
        if let Some(m) = re!(r"^\s*([\w.\[\]-]+)\s*[=:]\s*(.*)$").captures(raw)
            && !raw.trim().starts_with('#') {
                out.push(YamlEntry { key: m[1].to_owned(), value: m[2].trim().to_owned(), line: i as u32 + 1 });
            }
    }
    out
}

pub fn is_spring_config(path: &str) -> bool {
    re!(r"^application(?:-[\w]+)?\.(?:properties|ya?ml)$").is_match(base_of(path))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn files(list: &[(&str, &str)]) -> BTreeMap<String, String> {
        list.iter().map(|(p, t)| ((*p).to_owned(), (*t).to_owned())).collect()
    }

    #[test]
    fn versions() {
        assert_eq!(major_minor("^8.11.3"), "8.11");
        assert_eq!(major_minor("^5"), "5");
        assert_eq!(major_minor("latest"), "");
        assert_eq!(major_minor("v3.2.1"), "3.2");
        assert_eq!(major(Some(">=22")).as_deref(), Some("22"));
        assert_eq!(major(Some("22.x")).as_deref(), Some("22"));
        assert_eq!(major(Some("*")), None);
        assert_eq!(major(None), None);
    }

    #[test]
    fn npm_keeps_the_order_of_the_file() {
        let text = "{\n \"name\": \"@a/b\",\n \"main\": \"x.js\",\n \"bin\": {\"b\": \"c.js\"},\n \"engines\": {\"node\": \">=20\"},\n \"scripts\": {\"start\": \"node x.js\", \"build\": \"tsc\", \"dev\": \"y\"},\n \"dependencies\": {\"zeta\": \"1\", \"alpha\": \"^2.1.0\"},\n \"devDependencies\": {\"alpha\": \"9\", \"mid\": 3}\n}\n";
        let m = read_package_json("svc/package.json", text);
        assert_eq!(m.dir, "svc");
        assert_eq!(m.name.as_deref(), Some("@a/b"));
        assert!(m.bin && !m.container);
        assert_eq!(m.runtime.as_deref(), Some(">=20"));
        assert_eq!(m.scripts.iter().map(|s| s.0.as_str()).collect::<Vec<_>>(), ["start", "build", "dev"]);
        assert_eq!(m.deps.names().collect::<Vec<_>>(), ["zeta", "alpha", "mid"]);
        assert_eq!(m.deps.get("alpha").map(|d| (d.version.as_str(), d.line)), Some(("^2.1.0", 7)));
        assert_eq!(m.deps.get("mid").map(|d| d.version.as_str()), Some(""));
        let ws = read_package_json("package.json", r#"{"workspaces": {"packages": ["a"]}}"#);
        assert!(ws.container);
        assert!(read_package_json("package.json", r#"{"workspaces": ["a"]}"#).container);
        // A broken or odd file gives an empty manifest, and no error.
        assert!(read_package_json("package.json", "{ not json").deps.is_empty());
        assert!(read_package_json("package.json", "[1,2]").name.is_none());
        assert!(read_package_json("package.json", "").deps.is_empty());
    }

    #[test]
    fn python_files() {
        let req = read_requirements("api/requirements/base.txt", "# c\nFastAPI==0.115.0  # api\npsycopg[binary]==3.2.1\n-r other.txt\nSome_Pkg>=1 ; python_version>'3'\n");
        assert_eq!(req.dir, "api");
        assert_eq!(req.deps.names().collect::<Vec<_>>(), ["fastapi", "psycopg", "some-pkg"]);
        assert_eq!(req.deps.get("psycopg").map(|d| (d.version.as_str(), d.line)), Some(("==3.2.1", 3)));
        assert_eq!(req.deps.get("some-pkg").map(|d| d.version.as_str()), Some(">=1"));
        let py = read_pyproject(
            "pyproject.toml",
            "[project]\nname = \"svc\"\nrequires-python = \">=3.12\"\ndependencies = [\n  \"fastapi>=0.1\",\n  \"celery[redis]==5.4\",\n]\n\n[tool.poetry.dependencies]\npython = \"^3.11\"\nrequests = { version = \"^2.0\" }\nflask = \"3.0\"\n",
        );
        assert_eq!(py.name.as_deref(), Some("svc"));
        assert_eq!(py.runtime.as_deref(), Some(">=3.12"));
        assert_eq!(py.deps.names().collect::<Vec<_>>(), ["fastapi", "celery", "requests", "flask"]);
        let poetry = read_pyproject("p/pyproject.toml", "[tool.poetry]\nname = \"po\"\n[tool.poetry.dependencies]\npython = \"^3.10\"\nDjango = \"4.2\"\n");
        assert_eq!((poetry.name.as_deref(), poetry.runtime.as_deref()), (Some("po"), Some("^3.10")));
        assert!(poetry.deps.has("django"));
        let pipfile = read_pipfile("Pipfile", "[packages]\nflask = \"*\"\nrequests = {version = \"==2.0\"}\n[requires]\npython_version = \"3.11\"\n");
        assert_eq!(pipfile.runtime.as_deref(), Some("3.11"));
        assert_eq!(pipfile.deps.get("requests").map(|d| d.version.as_str()), Some("==2.0"));
    }

    #[test]
    fn maven_gradle_and_go() {
        let pom = read_pom(
            "pom.xml",
            "<project>\n<parent><artifactId>starter-parent</artifactId></parent>\n<artifactId>ledger</artifactId>\n<properties><java.version>21</java.version><pg.v>42.7</pg.v></properties>\n<dependencies>\n<dependency>\n<groupId>org.postgresql</groupId><artifactId>postgresql</artifactId><version>${pg.v}</version>\n</dependency>\n<dependency><groupId>x</groupId></dependency>\n</dependencies>\n</project>",
        );
        assert_eq!(pom.name.as_deref(), Some("ledger"));
        assert_eq!(pom.runtime.as_deref(), Some("21"));
        assert_eq!(pom.deps.get("org.postgresql:postgresql").map(|d| (d.version.as_str(), d.line)), Some(("42.7", 6)));
        assert_eq!(pom.deps.len(), 1);
        assert!(!pom.container);
        assert!(read_pom("pom.xml", "<project><packaging>pom</packaging></project>").container);
        let gradle = read_gradle(
            "app/build.gradle.kts",
            "plugins { id(\"org.springframework.boot\") version \"3.3.0\" }\njava { toolchain { languageVersion = JavaLanguageVersion.of(17) } }\ndependencies {\n  implementation(\"org.springframework.boot:spring-boot-starter-web\")\n  runtimeOnly 'com.mysql:mysql-connector-j:8.4.0'\n}\n",
        );
        assert_eq!(gradle.runtime.as_deref(), Some("17"));
        assert!(gradle.deps.has("org.springframework.boot:spring-boot-starter-web"));
        assert_eq!(gradle.deps.get("com.mysql:mysql-connector-j").map(|d| d.version.as_str()), Some("8.4.0"));
        assert_eq!(gradle.deps.get("org.springframework.boot:plugin").map(|d| d.version.as_str()), Some("3.3.0"));
        assert_eq!(read_gradle("build.gradle", "plugins { id 'com.android.application' }").android, Some(AndroidKind::App));
        assert_eq!(read_gradle("build.gradle", "apply plugin: 'com.android.library'").android, Some(AndroidKind::Library));
        let go = read_go_mod("go.mod", "module example.com/svc\n\ngo 1.22.5\n\nrequire (\n\tgithub.com/lib/pq v1.10.9 // indirect\n\tgorm.io/gorm v1.25.10\n)\nrequire github.com/a/b v2.0.0\n");
        assert_eq!((go.name.as_deref(), go.runtime.as_deref()), (Some("example.com/svc"), Some("1.22")));
        assert_eq!(go.deps.names().collect::<Vec<_>>(), ["github.com/lib/pq", "gorm.io/gorm", "github.com/a/b"]);
        assert_eq!(go.deps.get("github.com/lib/pq").map(|d| (d.version.as_str(), d.line)), Some(("v1.10.9", 6)));
    }

    #[test]
    fn a_byte_order_mark_and_windows_line_ends() {
        let all = read_manifests(&files(&[
            ("requirements.txt", "\u{feff}fastapi==0.1\r\nredis>=5\r\n"),
            ("go.mod", "\u{feff}module m/x\r\n\r\ngo 1.21\r\n"),
            ("package.json", "\u{feff}{\"name\": \"x\"}"),
        ]));
        let go = all.iter().find(|m| m.kind == ManifestKind::Go);
        assert_eq!(go.and_then(|m| m.name.as_deref()), Some("m/x"));
        let py = all.iter().find(|m| m.kind == ManifestKind::Python);
        assert_eq!(py.map(|m| m.deps.names().collect::<Vec<_>>()), Some(vec!["fastapi", "redis"]));
        // As in Rumi, a package.json with a mark is not JSON for the reader.
        assert!(all.iter().find(|m| m.kind == ManifestKind::Npm).is_some_and(|m| m.name.is_none()));
        let d = read_dockerfile("Dockerfile", "\u{feff}FROM node:20\r\nEXPOSE 80\r\n");
        assert_eq!((d.from.as_slice(), d.expose.len()), (&["node:20".to_owned()][..], 1));
    }

    #[test]
    fn kinds_of_files() {
        for (path, kind) in [
            ("a/package.json", ManifestKind::Npm),
            ("requirements.txt", ManifestKind::Python),
            ("requirements-dev.in", ManifestKind::Python),
            ("x/requirements/prod.txt", ManifestKind::Python),
            ("pyproject.toml", ManifestKind::Python),
            ("Pipfile", ManifestKind::Python),
            ("pom.xml", ManifestKind::Maven),
            ("build.gradle.kts", ManifestKind::Gradle),
            ("go.mod", ManifestKind::Go),
        ] {
            assert_eq!(manifest_kind(path), Some(kind), "{path}");
        }
        assert_eq!(manifest_kind("README.md"), None);
        assert!(is_dockerfile("api/Dockerfile") && is_dockerfile("x.Dockerfile") && is_dockerfile("Dockerfile.prod") && !is_dockerfile("Dockerfiles"));
        assert!(is_compose("docker-compose.yml") && is_compose("compose.prod.yaml") && !is_compose("compose.json"));
        assert!(is_spring_config("src/main/resources/application-dev.yml") && !is_spring_config("app.yml"));
        let all = read_manifests(&files(&[("package.json", "{}"), ("go.mod", "module m"), ("a.txt", "x")]));
        assert_eq!(all.len(), 2);
    }

    #[test]
    fn dockerfile_and_yaml() {
        let d = read_dockerfile(
            "api/Dockerfile",
            "FROM --platform=linux/amd64 node:22-alpine AS build\nENV A=1 B=\"two words\"\nENV OLD value here\nEXPOSE 4000/tcp 9000\nRUN npm install \\\n  --omit=dev\nCMD [\"node\", \"server.ts\"]\n",
        );
        assert_eq!(d.from, ["node:22-alpine"]);
        assert_eq!(d.expose, [(4000, 4), (9000, 4)]);
        assert_eq!(d.env.iter().map(|e| (e.name.as_str(), e.value.as_str())).collect::<Vec<_>>(), [("A", "1"), ("B", "two words"), ("OLD", "value here")]);
        assert_eq!(d.commands, [("npm install  --omit=dev".to_owned(), 5), ("node server.ts".to_owned(), 7)]);
        assert_eq!(plain_command("[\"uvicorn\", \"app:app\", \"--port\", \"8000\"]"), "uvicorn app:app --port 8000");
        let y = flatten_yaml("services:\n  api:\n    build:\n      context: ./api\n    ports:\n      - \"8080:80\"\n  db:\n    image: postgres # x\n");
        let keys: Vec<(&str, &str)> = y.iter().map(|e| (e.key.as_str(), e.value.as_str())).collect();
        assert!(keys.contains(&("services.api.build.context", "./api")));
        assert!(keys.contains(&("services.api.ports.-", "8080:80")));
        assert!(keys.contains(&("services.db.image", "postgres")));
        let s = read_spring_config("application.properties", "# c\nserver.port=8081\nspring.datasource.url: jdbc:x\n");
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].value, "8081");
    }
}
