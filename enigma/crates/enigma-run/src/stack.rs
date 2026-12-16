//! The stack of a project: its languages, its build tools, the versions that it asks for, and
//! where it starts, read from its files.
//!
//! The rules are data (`RULES`): a row says which files start it, which rows it competes with,
//! and which commands it gives for each role (prepare, build, test, run). A few small functions
//! read the details that a row cannot hold (the Java version, the entry point). Nothing runs.

use crate::tree::Tree;
use crate::util::join;
use regex::Regex;
use std::sync::OnceLock;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Role {
    Prepare,
    Build,
    Test,
    Run,
}

/// When a step of a rule applies.
#[derive(Clone, Copy, Debug)]
pub enum When {
    Always,
    /// package.json has this script.
    Script(&'static str),
    /// package.json has one of these scripts; `{script}` is the first that it has.
    AnyScript(&'static [&'static str]),
    /// The project has pytest.
    Pytest,
    /// pyproject.toml has a `[build-system]`.
    BuildSystem,
    /// pyproject.toml has no `[build-system]`.
    NoBuildSystem,
    /// The project has a Python program to start; `{entry}` is its arguments.
    PyEntry,
    /// A Go program to start; `{main}` is its package.
    GoMain,
    /// This file is in the folder.
    File(&'static str),
    /// The folder uses this framework.
    Framework(&'static str),
}

/// One command of a rule.
pub struct Step {
    pub role: Role,
    /// The name of the task (the id of the task is "<source>:<folder>:<name>").
    pub name: &'static str,
    pub cmd: &'static str,
    pub detail: &'static str,
    pub when: When,
}

impl std::fmt::Debug for Rule {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.id)
    }
}

pub struct Rule {
    pub id: &'static str,
    pub language: &'static str,
    /// The tool for people: "pnpm", "Maven".
    pub tool: &'static str,
    /// Rules of one family compete in a folder: the one with the highest rank wins.
    pub family: &'static str,
    pub rank: u8,
    /// Files that must all be in the folder.
    pub requires: &'static [&'static str],
    /// Any of these files in the folder starts the rule...
    pub files: &'static [&'static str],
    /// ...or this file with this text.
    pub contains: Option<(&'static str, &'static str)>,
    /// A folder with no such file looks in the root of the project too (the lock file of a workspace).
    pub inherit: bool,
    /// The files that show the rule, for people: the first that exists.
    pub manifest: &'static [&'static str],
    /// The program that the commands need on this Mac.
    pub program: &'static str,
    /// The wrapper of the project that comes before the program ("mvnw").
    pub wrapper: Option<&'static str>,
    /// The source of the tasks: "maven", "cargo".
    pub source: &'static str,
    pub steps: &'static [Step],
}

const fn step(role: Role, name: &'static str, cmd: &'static str, detail: &'static str, when: When) -> Step {
    Step { role, name, cmd, detail, when }
}

const COMPILE: &str = "-m compileall -q -x '(^|/)(\\.venv|venv|node_modules|\\.git|build|dist)(/|$)' .";

const NODE_STEPS: &[Step] = &[
    step(Role::Prepare, "deps", "{tool} install", "Install the packages of package.json.", When::Always),
    step(Role::Build, "build", "{tool} run build", "", When::Script("build")),
    step(Role::Test, "test", "{tool} run test", "", When::Script("test")),
    step(Role::Run, "{script}", "{tool} run {script}", "", When::AnyScript(&["dev", "start", "serve"])),
];

const MAVEN_STEPS: &[Step] = &[
    step(Role::Build, "build", "{tool} -q -DskipTests package", "Build the app without the tests.", When::Always),
    step(Role::Test, "test", "{tool} test", "Run the tests of the Maven project.", When::Always),
    step(Role::Run, "run", "{tool} spring-boot:run", "Start the Spring Boot app.", When::Framework("Spring Boot")),
    step(Role::Run, "run", "{tool} quarkus:dev", "Start the Quarkus app in dev mode.", When::Framework("Quarkus")),
    step(Role::Run, "run", "{tool} mn:run", "Start the Micronaut app.", When::Framework("Micronaut")),
];

const GRADLE_STEPS: &[Step] = &[
    step(Role::Build, "build", "{tool} assemble", "Build the app without the tests.", When::Always),
    step(Role::Test, "test", "{tool} test", "Run the tests of the Gradle project.", When::Always),
    step(Role::Run, "run", "{tool} bootRun", "Start the Spring Boot app.", When::Framework("Spring Boot")),
    step(Role::Run, "run", "{tool} quarkusDev", "Start the Quarkus app in dev mode.", When::Framework("Quarkus")),
    step(Role::Run, "run", "{tool} run", "Start the app.", When::Framework("Micronaut")),
    step(Role::Run, "run", "{tool} run", "Start the app.", When::Framework("Gradle application")),
];

const UV_STEPS: &[Step] = &[
    step(Role::Prepare, "deps", "uv sync", "Install the packages of the project.", When::Always),
    step(Role::Build, "build", "uv build", "Build the package.", When::BuildSystem),
    step(Role::Build, "build", "uv run python {compile}", "Check that every Python file compiles.", When::NoBuildSystem),
    step(Role::Test, "pytest", "uv run pytest", "Run the tests with pytest.", When::Pytest),
    step(Role::Run, "run", "uv run python {entry}", "Start the Python program.", When::PyEntry),
];

const POETRY_STEPS: &[Step] = &[
    step(Role::Prepare, "deps", "poetry install", "Install the packages of the project.", When::Always),
    step(Role::Build, "build", "poetry build", "Build the package.", When::BuildSystem),
    step(Role::Build, "build", "poetry run python {compile}", "Check that every Python file compiles.", When::NoBuildSystem),
    step(Role::Test, "pytest", "poetry run pytest", "Run the tests with pytest.", When::Pytest),
    step(Role::Run, "run", "poetry run python {entry}", "Start the Python program.", When::PyEntry),
];

const PIP_STEPS: &[Step] = &[
    step(Role::Prepare, "deps", "{install}", "Install the packages of the project in .venv.", When::Always),
    step(Role::Build, "build", "{py} {compile}", "Check that every Python file compiles.", When::Always),
    step(Role::Test, "pytest", "{py} -m pytest", "Run the tests with pytest.", When::Pytest),
    step(Role::Run, "run", "{py} {entry}", "Start the Python program.", When::PyEntry),
];

const GO_STEPS: &[Step] = &[
    step(Role::Build, "build", "go build ./...", "Build all Go packages.", When::Always),
    step(Role::Test, "test", "go test ./...", "Run the tests of all Go packages.", When::Always),
    step(Role::Run, "run", "go run {main}", "Build and run the Go program.", When::GoMain),
];

const CARGO_STEPS: &[Step] = &[
    step(Role::Build, "build", "cargo build", "Build the Rust crate.", When::Always),
    step(Role::Test, "test", "cargo test", "Run the tests of the Rust crate.", When::Always),
    step(Role::Run, "run", "cargo run", "Build and run the Rust program.", When::File("src/main.rs")),
];

const SWIFT_STEPS: &[Step] = &[
    step(Role::Build, "build", "swift build", "Build the Swift package.", When::Always),
    step(Role::Test, "test", "swift test", "Run the tests of the Swift package.", When::Always),
];

const NODE_REQ: &[&str] = &["package.json"];
const NODE_MANIFEST: &[&str] = &["package.json"];

macro_rules! node_rule {
    ($id:literal, $tool:literal, $rank:literal, $files:expr) => {
        Rule {
            id: $id,
            language: "Node",
            tool: $tool,
            family: "node",
            rank: $rank,
            requires: NODE_REQ,
            files: $files,
            contains: None,
            inherit: true,
            manifest: NODE_MANIFEST,
            program: $tool,
            wrapper: None,
            source: "npm",
            steps: NODE_STEPS,
        }
    };
}

pub const RULES: &[Rule] = &[
    node_rule!("bun", "bun", 4, &["bun.lockb", "bun.lock"]),
    node_rule!("pnpm", "pnpm", 3, &["pnpm-lock.yaml", "pnpm-workspace.yaml"]),
    node_rule!("yarn", "yarn", 2, &["yarn.lock", ".yarnrc.yml"]),
    node_rule!("npm", "npm", 1, &[]),
    Rule {
        id: "uv",
        language: "Python",
        tool: "uv",
        family: "python",
        rank: 3,
        requires: &[],
        files: &["uv.lock"],
        contains: Some(("pyproject.toml", "[tool.uv")),
        inherit: false,
        manifest: &["pyproject.toml", "uv.lock"],
        program: "uv",
        wrapper: None,
        source: "python",
        steps: UV_STEPS,
    },
    Rule {
        id: "poetry",
        language: "Python",
        tool: "Poetry",
        family: "python",
        rank: 2,
        requires: &[],
        files: &["poetry.lock"],
        contains: Some(("pyproject.toml", "[tool.poetry")),
        inherit: false,
        manifest: &["pyproject.toml", "poetry.lock"],
        program: "poetry",
        wrapper: None,
        source: "python",
        steps: POETRY_STEPS,
    },
    Rule {
        id: "pip",
        language: "Python",
        tool: "pip",
        family: "python",
        rank: 1,
        requires: &[],
        files: &["requirements.txt", "pyproject.toml", "setup.py", "setup.cfg"],
        contains: None,
        inherit: false,
        manifest: &["requirements.txt", "pyproject.toml", "setup.py", "setup.cfg"],
        program: "python3",
        wrapper: None,
        source: "python",
        steps: PIP_STEPS,
    },
    Rule {
        id: "maven",
        language: "Java",
        tool: "Maven",
        family: "jvm",
        rank: 2,
        requires: &["pom.xml"],
        files: &[],
        contains: None,
        inherit: false,
        manifest: &["pom.xml"],
        program: "mvn",
        wrapper: Some("mvnw"),
        source: "maven",
        steps: MAVEN_STEPS,
    },
    Rule {
        id: "gradle",
        language: "Java",
        tool: "Gradle",
        family: "jvm",
        rank: 1,
        requires: &[],
        files: &["build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts"],
        contains: None,
        inherit: false,
        manifest: &["build.gradle.kts", "build.gradle", "settings.gradle.kts", "settings.gradle"],
        program: "gradle",
        wrapper: Some("gradlew"),
        source: "gradle",
        steps: GRADLE_STEPS,
    },
    Rule {
        id: "go",
        language: "Go",
        tool: "Go",
        family: "go",
        rank: 1,
        requires: &["go.mod"],
        files: &[],
        contains: None,
        inherit: false,
        manifest: &["go.mod"],
        program: "go",
        wrapper: None,
        source: "go",
        steps: GO_STEPS,
    },
    Rule {
        id: "cargo",
        language: "Rust",
        tool: "Cargo",
        family: "rust",
        rank: 1,
        requires: &["Cargo.toml"],
        files: &[],
        contains: None,
        inherit: false,
        manifest: &["Cargo.toml"],
        program: "cargo",
        wrapper: None,
        source: "cargo",
        steps: CARGO_STEPS,
    },
    Rule {
        id: "swiftpm",
        language: "Swift",
        tool: "SwiftPM",
        family: "swift",
        rank: 1,
        requires: &["Package.swift"],
        files: &[],
        contains: None,
        inherit: false,
        manifest: &["Package.swift"],
        program: "swift",
        wrapper: None,
        source: "swift",
        steps: SWIFT_STEPS,
    },
];

/// A fact that a file shows: the text, and the file.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Found {
    pub text: String,
    pub source: String,
}

impl Found {
    fn new(text: impl Into<String>, source: impl Into<String>) -> Self {
        Self { text: text.into(), source: source.into() }
    }
}

/// One command of a stack, ready to become a task.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub role: Role,
    pub source: &'static str,
    pub name: String,
    pub command: String,
    pub detail: String,
}

#[derive(Debug, Clone)]
pub struct Stack {
    pub rule: &'static Rule,
    /// The folder of the stack, relative to the project ("" for the root).
    pub folder: String,
    /// The file that shows it, relative to the project ("pom.xml", "api/pom.xml").
    pub manifest: String,
    /// What starts the build tool: "./mvnw", "mvn", "pnpm".
    pub tool: String,
    /// True when the project has the wrapper of its tool.
    pub wrapper: bool,
    pub language: &'static str,
    pub version: Option<Found>,
    pub framework: Option<Found>,
    pub entry: Option<Found>,
    pub steps: Vec<Resolved>,
    /// The test tools that the project uses ("JUnit 5", "pytest", "Jest").
    pub test_tools: Vec<String>,
    /// The packages are installed: node_modules, .venv.
    pub deps_ready: Option<bool>,
}

impl Stack {
    pub fn step(&self, role: Role) -> Option<&Resolved> {
        self.steps.iter().find(|s| s.role == role)
    }

    /// "Java 21 · Maven" for people.
    pub fn label(&self) -> String {
        match &self.version {
            Some(v) => format!("{} · {}", v.text, self.rule.tool),
            None => format!("{} · {}", self.language, self.rule.tool),
        }
    }
}

fn re(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("a fixed pattern"))
}

/// The folders to look at: the root, the folders one level down, and the folders of a workspace
/// (`packages/*`, `apps/*`, `services/*`). At most 60.
pub fn folders(tree: &Tree) -> Vec<String> {
    let mut out = vec![String::new()];
    for name in tree.dirs("") {
        out.push(name.clone());
        if matches!(name.as_str(), "packages" | "apps" | "services") {
            for sub in tree.dirs(&name) {
                out.push(format!("{name}/{sub}"));
            }
        }
    }
    out.truncate(60);
    out
}

/// Every stack of the project: the root first, then the folders. A folder gets the best rule of
/// each family that matches.
pub fn detect(tree: &Tree) -> Vec<Stack> {
    let mut out = Vec::new();
    for folder in folders(tree) {
        let mut best: Vec<&'static Rule> = Vec::new();
        for rule in RULES {
            if !matches(rule, tree, &folder) {
                continue;
            }
            match best.iter().position(|b| b.family == rule.family) {
                Some(i) if best[i].rank < rule.rank => best[i] = rule,
                Some(_) => {}
                None => best.push(rule),
            }
        }
        for rule in best {
            out.push(build(tree, &folder, rule));
        }
    }
    out
}

fn matches(rule: &Rule, tree: &Tree, folder: &str) -> bool {
    if !rule.requires.iter().all(|f| tree.is_file(&join(folder, f))) {
        return false;
    }
    if rule.files.is_empty() && rule.contains.is_none() {
        return true;
    }
    let has = |dir: &str, f: &&str| tree.is_file(&join(dir, f));
    if rule.files.iter().any(|f| has(folder, f)) {
        return true;
    }
    if rule.inherit && !folder.is_empty() && rule.files.iter().any(|f| has("", f)) {
        return true;
    }
    rule.contains.is_some_and(|(file, text)| tree.read(&join(folder, file)).is_some_and(|t| t.contains(text)))
}

fn build(tree: &Tree, folder: &str, rule: &'static Rule) -> Stack {
    let manifest = rule
        .manifest
        .iter()
        .map(|m| join(folder, m))
        .find(|m| tree.is_file(m))
        .unwrap_or_else(|| join(folder, rule.manifest.first().copied().unwrap_or("")));
    let (tool, wrapper) = tool_of(rule, tree, folder);
    let framework = framework(tree, folder, rule);
    let version = version(tree, folder, rule);
    let entry = entry(tree, folder, rule);
    let language = language_of(rule, tree, folder);
    let mut stack = Stack {
        rule,
        folder: folder.to_owned(),
        manifest,
        tool,
        wrapper,
        language,
        version,
        framework,
        entry,
        steps: Vec::new(),
        test_tools: test_tools(tree, folder, rule),
        deps_ready: deps_ready(tree, folder, rule),
    };
    stack.steps = resolve(tree, &stack);
    stack
}

/// What starts the tool: the wrapper of the project when it has one (`./mvnw`), else the program.
fn tool_of(rule: &Rule, tree: &Tree, folder: &str) -> (String, bool) {
    if let Some(wrapper) = rule.wrapper {
        let rel = join(folder, wrapper);
        if tree.is_exec(&rel) {
            return (format!("./{wrapper}"), true);
        }
        if tree.is_file(&rel) {
            // A wrapper that git left with no run bit still works through sh.
            return (format!("sh {wrapper}"), true);
        }
    }
    (rule.program.to_owned(), false)
}

fn language_of(rule: &'static Rule, tree: &Tree, folder: &str) -> &'static str {
    if rule.family == "jvm" && is_kotlin(tree, folder, rule) { "Kotlin" } else { rule.language }
}

fn is_kotlin(tree: &Tree, folder: &str, rule: &Rule) -> bool {
    if tree.is_dir(&join(folder, "src/main/kotlin")) && !tree.is_dir(&join(folder, "src/main/java")) {
        return true;
    }
    let text = rule.manifest.iter().find_map(|m| tree.read(&join(folder, m))).unwrap_or_default();
    text.contains("kotlin(\"jvm\")")
        || text.contains("org.jetbrains.kotlin.jvm")
        || (text.contains("kotlin-maven-plugin") && !tree.is_dir(&join(folder, "src/main/java")))
}

// ---- Frameworks -----------------------------------------------------------------------------------------

struct Framework {
    name: &'static str,
    family: &'static str,
    files: &'static [&'static str],
    needles: &'static [&'static str],
}

const FRAMEWORKS: &[Framework] = &[
    Framework { name: "Spring Boot", family: "jvm", files: &["pom.xml", "build.gradle", "build.gradle.kts"], needles: &["spring-boot", "org.springframework.boot"] },
    Framework { name: "Quarkus", family: "jvm", files: &["pom.xml", "build.gradle", "build.gradle.kts"], needles: &["io.quarkus"] },
    Framework { name: "Micronaut", family: "jvm", files: &["pom.xml", "build.gradle", "build.gradle.kts"], needles: &["io.micronaut"] },
    Framework { name: "Gradle application", family: "jvm", files: &["build.gradle", "build.gradle.kts"], needles: &["mainClass", "application'", "application\")", "\"application\""] },
    Framework { name: "Next.js", family: "node", files: &["package.json"], needles: &["\"next\""] },
    Framework { name: "NestJS", family: "node", files: &["package.json"], needles: &["\"@nestjs/core\""] },
    Framework { name: "Express", family: "node", files: &["package.json"], needles: &["\"express\""] },
    Framework { name: "Fastify", family: "node", files: &["package.json"], needles: &["\"fastify\""] },
    Framework { name: "Nuxt", family: "node", files: &["package.json"], needles: &["\"nuxt\""] },
    Framework { name: "Vite", family: "node", files: &["package.json"], needles: &["\"vite\""] },
    Framework { name: "Django", family: "python", files: &["requirements.txt", "pyproject.toml", "setup.py"], needles: &["django"] },
    Framework { name: "FastAPI", family: "python", files: &["requirements.txt", "pyproject.toml", "setup.py"], needles: &["fastapi"] },
    Framework { name: "Flask", family: "python", files: &["requirements.txt", "pyproject.toml", "setup.py"], needles: &["flask"] },
];

fn framework(tree: &Tree, folder: &str, rule: &Rule) -> Option<Found> {
    FRAMEWORKS.iter().filter(|f| f.family == rule.family).find_map(|f| {
        f.files.iter().find_map(|file| {
            let rel = join(folder, file);
            let text = tree.read(&rel)?;
            let hay = if f.family == "python" { text.to_lowercase() } else { text };
            f.needles.iter().any(|n| hay.contains(n)).then(|| Found::new(f.name, rel))
        })
    })
}

// ---- Versions -------------------------------------------------------------------------------------------

/// The major of a Java version text: "1.8" is 8.
fn java_major(text: &str) -> Option<String> {
    let t = text.trim().trim_matches(|c| c == '\'' || c == '"');
    let t = t.strip_prefix("1.").filter(|r| r.chars().next().is_some_and(|c| c.is_ascii_digit())).unwrap_or(t);
    let digits: String = t.chars().take_while(char::is_ascii_digit).collect();
    (!digits.is_empty()).then_some(digits)
}

fn version(tree: &Tree, folder: &str, rule: &Rule) -> Option<Found> {
    static RE_POM: OnceLock<Regex> = OnceLock::new();
    static RE_GRADLE: OnceLock<Regex> = OnceLock::new();
    static RE_GO: OnceLock<Regex> = OnceLock::new();
    let at = |name: &str| join(folder, name);
    match rule.family {
        "jvm" => {
            if let Some(text) = tree.read(&at("pom.xml")) {
                let pom = re(
                    &RE_POM,
                    r"<(?:java\.version|maven\.compiler\.release|release|maven\.compiler\.source|source|maven\.compiler\.target)>\s*([0-9][0-9.]*)\s*<",
                );
                if let Some(m) = pom.captures(&text).and_then(|c| c.get(1)).and_then(|m| java_major(m.as_str())) {
                    return Some(Found::new(format!("Java {m}"), at("pom.xml")));
                }
            }
            for file in ["build.gradle.kts", "build.gradle"] {
                if let Some(text) = tree.read(&at(file)) {
                    let gradle = re(
                        &RE_GRADLE,
                        r#"(?:JavaLanguageVersion\.of\(\s*|jvmToolchain\(\s*|JavaVersion\.VERSION_|sourceCompatibility\s*=?\s*['"]?|jvmTarget\s*=\s*['"])(\d+(?:[._]\d+)?)"#,
                    );
                    if let Some(m) = gradle.captures(&text).and_then(|c| c.get(1)).and_then(|m| java_major(&m.as_str().replace('_', "."))) {
                        return Some(Found::new(format!("Java {m}"), at(file)));
                    }
                }
            }
            if let Some(v) = tree.read(&at(".java-version")).and_then(|t| java_major(t.trim())) {
                return Some(Found::new(format!("Java {v}"), at(".java-version")));
            }
            if let Some(text) = tree.read(&at(".sdkmanrc"))
                && let Some(v) = text.lines().find_map(|l| l.trim().strip_prefix("java=")).and_then(java_major)
            {
                return Some(Found::new(format!("Java {v}"), at(".sdkmanrc")));
            }
            tool_versions(tree, folder, &["java"]).and_then(|(v, src)| {
                let v = v.rsplit('-').next().unwrap_or(&v).to_owned();
                java_major(&v).map(|m| Found::new(format!("Java {m}"), src))
            })
        }
        "node" => {
            for file in [".nvmrc", ".node-version"] {
                if let Some(t) = tree.read(&at(file)).map(|t| t.trim().to_owned()).filter(|t| !t.is_empty() && t.len() < 40) {
                    return Some(Found::new(format!("Node {}", t.trim_start_matches('v')), at(file)));
                }
            }
            if let Some((v, src)) = tool_versions(tree, folder, &["nodejs", "node"]) {
                return Some(Found::new(format!("Node {v}"), src));
            }
            let pkg: serde_json::Value = serde_json::from_str(&tree.read(&at("package.json"))?).ok()?;
            let engine = pkg.pointer("/engines/node")?.as_str()?.trim();
            (!engine.is_empty() && engine.len() < 40).then(|| Found::new(format!("Node {engine}"), at("package.json")))
        }
        "python" => {
            if let Some(t) = tree.read(&at(".python-version")).map(|t| t.trim().to_owned()).filter(|t| !t.is_empty() && t.len() < 40) {
                return Some(Found::new(format!("Python {t}"), at(".python-version")));
            }
            if let Some((v, src)) = tool_versions(tree, folder, &["python"]) {
                return Some(Found::new(format!("Python {v}"), src));
            }
            if let Some(t) = tree.read(&at("runtime.txt"))
                && let Some(v) = t.trim().strip_prefix("python-")
            {
                return Some(Found::new(format!("Python {v}"), at("runtime.txt")));
            }
            let text = tree.read(&at("pyproject.toml"))?;
            let doc: toml::Table = text.parse().ok()?;
            let req = doc
                .get("project")
                .and_then(|p| p.get("requires-python"))
                .or_else(|| doc.get("tool").and_then(|t| t.get("poetry")).and_then(|p| p.get("dependencies")).and_then(|d| d.get("python")))
                .and_then(|v| v.as_str())?;
            (req.len() < 40).then(|| Found::new(format!("Python {req}"), at("pyproject.toml")))
        }
        "go" => {
            let text = tree.read(&at("go.mod"))?;
            let m = re(&RE_GO, r"(?m)^go\s+(\d+\.\d+(?:\.\d+)?)").captures(&text)?;
            Some(Found::new(format!("Go {}", &m[1]), at("go.mod")))
        }
        "rust" => {
            for file in ["rust-toolchain.toml", "rust-toolchain"] {
                if let Some(text) = tree.read(&at(file)) {
                    let channel = text
                        .parse::<toml::Table>()
                        .ok()
                        .and_then(|d| d.get("toolchain").and_then(|t| t.get("channel")).and_then(|c| c.as_str()).map(str::to_owned))
                        .or_else(|| Some(text.trim().to_owned()).filter(|t| !t.is_empty() && !t.contains('\n') && !t.contains('=')));
                    if let Some(c) = channel {
                        return Some(Found::new(format!("Rust {c}"), at(file)));
                    }
                }
            }
            let doc: toml::Table = tree.read(&at("Cargo.toml"))?.parse().ok()?;
            let pkg = doc.get("package").or_else(|| doc.get("workspace").and_then(|w| w.get("package")))?;
            if let Some(v) = pkg.get("rust-version").and_then(|v| v.as_str()) {
                return Some(Found::new(format!("Rust {v}"), at("Cargo.toml")));
            }
            let edition = pkg.get("edition").and_then(|e| e.as_str())?;
            Some(Found::new(format!("Rust {edition} edition"), at("Cargo.toml")))
        }
        "swift" => {
            let text = tree.read(&at("Package.swift"))?;
            let v = text.lines().next()?.split("swift-tools-version:").nth(1)?.trim().to_owned();
            Some(Found::new(format!("Swift {v}"), at("Package.swift")))
        }
        _ => None,
    }
}

/// The version that `.tool-versions` (asdf, mise) gives to one of these tools.
fn tool_versions(tree: &Tree, folder: &str, tools: &[&str]) -> Option<(String, String)> {
    let rel = join(folder, ".tool-versions");
    let text = tree.read(&rel)?;
    text.lines().find_map(|line| {
        let mut parts = line.split_whitespace();
        let tool = parts.next()?;
        let v = parts.next()?;
        tools.contains(&tool).then(|| (v.to_owned(), rel.clone()))
    })
}

/// How a version that a repo asks for compares with the one on this Mac.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Verdict {
    /// What the repo asks for is there.
    Fits,
    /// This Mac has a newer version than the repo pins.
    Newer,
    /// This Mac has an older version than the repo needs.
    Older,
    /// The text of the repo cannot be compared ("lts/*").
    Unknown,
}

fn parts(text: &str) -> Vec<u64> {
    text.trim_start_matches(|c: char| !c.is_ascii_digit())
        .split(|c: char| !c.is_ascii_digit())
        .take_while(|p| !p.is_empty())
        .filter_map(|p| p.parse().ok())
        .collect()
}

fn cmp(a: &[u64], b: &[u64]) -> std::cmp::Ordering {
    for i in 0..a.len().max(b.len()) {
        match a.get(i).unwrap_or(&0).cmp(b.get(i).unwrap_or(&0)) {
            std::cmp::Ordering::Equal => {}
            o => return o,
        }
    }
    std::cmp::Ordering::Equal
}

/// Compare what a repo asks for ("21", ">=18", "^3.11", "1.22") with the version on this Mac
/// ("21.0.5"). `minimum`: a bare version is the least that works (Java, Go, Rust); else it is the
/// version that the repo pins, to the number of parts it names (Node, Python).
pub fn verdict(asked: &str, have: &str, minimum: bool) -> Verdict {
    let asked = asked.trim();
    let want = parts(asked);
    let got = parts(have);
    if want.is_empty() || got.is_empty() {
        return Verdict::Unknown;
    }
    let op: String = asked.chars().take_while(|c| matches!(c, '>' | '<' | '=' | '^' | '~')).collect();
    let ord = cmp(&got, &want);
    match op.as_str() {
        ">=" | ">" => {
            if ord == std::cmp::Ordering::Less || (op == ">" && ord == std::cmp::Ordering::Equal) { Verdict::Older } else { Verdict::Fits }
        }
        "^" => {
            if got[0] == want[0] && ord != std::cmp::Ordering::Less { Verdict::Fits } else if got[0] > want[0] { Verdict::Newer } else { Verdict::Older }
        }
        "~" => {
            let same_minor = got.first() == want.first() && (want.len() < 2 || got.get(1) == want.get(1));
            if same_minor && ord != std::cmp::Ordering::Less { Verdict::Fits } else if ord == std::cmp::Ordering::Greater { Verdict::Newer } else { Verdict::Older }
        }
        "<=" | "<" => {
            if ord == std::cmp::Ordering::Greater { Verdict::Newer } else { Verdict::Fits }
        }
        _ if minimum => {
            if ord == std::cmp::Ordering::Less { Verdict::Older } else { Verdict::Fits }
        }
        _ => {
            let n = want.len().min(got.len());
            match cmp(&got[..n], &want[..n]) {
                std::cmp::Ordering::Equal => Verdict::Fits,
                std::cmp::Ordering::Greater => Verdict::Newer,
                std::cmp::Ordering::Less => Verdict::Older,
            }
        }
    }
}

// ---- Entry points ---------------------------------------------------------------------------------------

fn entry(tree: &Tree, folder: &str, rule: &Rule) -> Option<Found> {
    let at = |name: &str| join(folder, name);
    match rule.family {
        "jvm" => jvm_entry(tree, folder),
        "node" => {
            let pkg: serde_json::Value = serde_json::from_str(&tree.read(&at("package.json"))?).ok()?;
            if let Some(main) = pkg.get("main").and_then(|m| m.as_str()).filter(|m| m.len() < 100 && !m.contains('\n')) {
                return Some(Found::new(main, at("package.json")));
            }
            if let Some(start) = pkg.pointer("/scripts/start").and_then(|s| s.as_str()).filter(|s| s.len() < 120 && !s.contains('\n')) {
                return Some(Found::new(start, at("package.json")));
            }
            ["server.js", "index.js", "app.js", "src/index.ts", "src/main.ts", "src/server.ts", "src/index.js"]
                .iter()
                .find(|f| tree.is_file(&at(f)))
                .map(|f| Found::new(*f, at(f)))
        }
        "python" => ["manage.py", "main.py", "app.py", "wsgi.py", "app/main.py", "src/main.py", "__main__.py"]
            .iter()
            .find(|f| tree.is_file(&at(f)))
            .map(|f| Found::new(*f, at(f))),
        "go" => {
            if tree.is_file(&at("main.go")) {
                return Some(Found::new("main.go", at("main.go")));
            }
            tree.dirs(&at("cmd")).into_iter().find(|d| tree.is_file(&at(&format!("cmd/{d}/main.go")))).map(|d| Found::new(format!("cmd/{d}"), at(&format!("cmd/{d}/main.go"))))
        }
        "rust" => {
            if tree.is_file(&at("src/main.rs")) {
                return Some(Found::new("src/main.rs", at("src/main.rs")));
            }
            let doc: toml::Table = tree.read(&at("Cargo.toml"))?.parse().ok()?;
            let bin = doc.get("bin")?.as_array()?.first()?;
            let name = bin.get("name")?.as_str()?;
            Some(Found::new(name, at("Cargo.toml")))
        }
        _ => None,
    }
}

/// The class that starts a JVM app: `@SpringBootApplication` first, then any `main`.
fn jvm_entry(tree: &Tree, folder: &str) -> Option<Found> {
    let mut files = Vec::new();
    for base in ["src/main/java", "src/main/kotlin"] {
        collect_sources(tree, &join(folder, base), &mut files, 0);
    }
    files.sort();
    let mut main_class = None;
    for rel in files.iter().take(600) {
        let Some(text) = tree.read_max(rel, 200 * 1024) else { continue };
        let stem = rel.rsplit('/').next().and_then(|f| f.split('.').next()).unwrap_or(rel).to_owned();
        if text.contains("@SpringBootApplication") || text.contains("@QuarkusMain") || text.contains("@MicronautApplication") {
            return Some(Found::new(stem, rel.clone()));
        }
        if main_class.is_none() && (text.contains("static void main(") || text.contains("fun main(")) {
            main_class = Some(Found::new(stem, rel.clone()));
        }
    }
    main_class
}

fn collect_sources(tree: &Tree, dir: &str, out: &mut Vec<String>, depth: usize) {
    if depth > 12 || out.len() > 2000 {
        return;
    }
    for f in tree.files(dir) {
        if f.ends_with(".java") || f.ends_with(".kt") {
            out.push(join(dir, &f));
        }
    }
    for d in tree.dirs(dir) {
        collect_sources(tree, &join(dir, &d), out, depth + 1);
    }
}

// ---- Tests and packages ---------------------------------------------------------------------------------

fn test_tools(tree: &Tree, folder: &str, rule: &Rule) -> Vec<String> {
    let at = |name: &str| join(folder, name);
    let mut out = Vec::new();
    let mut add = |name: &str| {
        if !out.iter().any(|o| o == name) {
            out.push(name.to_owned());
        }
    };
    match rule.family {
        "jvm" => {
            let text: String = ["pom.xml", "build.gradle", "build.gradle.kts"].iter().filter_map(|f| tree.read(&at(f))).collect();
            if text.contains("junit-jupiter") || text.contains("junit-bom") || (text.contains("spring-boot-starter-test") && !text.contains("junit-vintage")) {
                add("JUnit 5");
            }
            if text.contains("testng") {
                add("TestNG");
            }
            if text.contains("kotest") {
                add("Kotest");
            }
        }
        "node" => {
            let text = tree.read(&at("package.json")).unwrap_or_default();
            for (needle, name) in [("\"vitest\"", "Vitest"), ("\"jest\"", "Jest"), ("\"mocha\"", "Mocha"), ("\"@playwright/test\"", "Playwright"), ("\"cypress\"", "Cypress")] {
                if text.contains(needle) {
                    add(name);
                }
            }
        }
        "python" if has_pytest(tree, folder) => add("pytest"),
        "go" => add("go test"),
        "rust" => add("cargo test"),
        _ => {}
    }
    out
}

/// pytest.ini, a `[tool.pytest` table, pytest in the packages, or a tests folder next to a project file.
pub fn has_pytest(tree: &Tree, folder: &str) -> bool {
    let at = |name: &str| join(folder, name);
    let pyproject = tree.read(&at("pyproject.toml")).unwrap_or_default();
    if tree.is_file(&at("pytest.ini")) || pyproject.contains("[tool.pytest") || pyproject.to_lowercase().contains("pytest") {
        return true;
    }
    let reqs: String = ["requirements.txt", "requirements-dev.txt", "requirements/dev.txt", "requirements-test.txt"]
        .iter()
        .filter_map(|f| tree.read(&at(f)))
        .collect();
    if reqs.to_lowercase().contains("pytest") {
        return true;
    }
    (tree.is_dir(&at("tests")) || tree.is_dir(&at("test")))
        && (!pyproject.is_empty() || tree.is_file(&at("requirements.txt")) || tree.is_file(&at("setup.py")))
}

fn deps_ready(tree: &Tree, folder: &str, rule: &Rule) -> Option<bool> {
    match rule.family {
        "node" => Some(tree.is_dir(&join(folder, "node_modules")) || (!folder.is_empty() && tree.is_dir("node_modules"))),
        "python" => Some(tree.is_dir(&join(folder, ".venv")) || tree.is_dir(&join(folder, "venv"))),
        _ => None,
    }
}

fn package_scripts(tree: &Tree, folder: &str) -> Vec<String> {
    let Some(text) = tree.read(&join(folder, "package.json")) else { return Vec::new() };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) else { return Vec::new() };
    v.get("scripts").and_then(|s| s.as_object()).map(|o| o.keys().cloned().collect()).unwrap_or_default()
}

fn has_build_system(tree: &Tree, folder: &str) -> bool {
    tree.read(&join(folder, "pyproject.toml")).is_some_and(|t| t.contains("[build-system]"))
}

/// The arguments that start a Python program, after the interpreter.
fn python_entry(tree: &Tree, folder: &str, stack_entry: Option<&Found>) -> Option<String> {
    let at = |name: &str| join(folder, name);
    let deps: String = ["requirements.txt", "pyproject.toml"].iter().filter_map(|f| tree.read(&at(f))).collect::<String>().to_lowercase();
    let file = stack_entry?.text.as_str();
    if file == "manage.py" && deps.contains("django") {
        return Some("manage.py runserver".to_owned());
    }
    if deps.contains("uvicorn") || deps.contains("fastapi") {
        let text = tree.read(&at(file)).unwrap_or_default();
        if text.contains("FastAPI(") {
            let module = file.trim_end_matches(".py").replace('/', ".");
            return Some(format!("-m uvicorn {module}:app"));
        }
    }
    if file == "wsgi.py" {
        return None;
    }
    Some(file.to_owned())
}

fn go_main(tree: &Tree, folder: &str, entry: Option<&Found>) -> Option<String> {
    let entry = entry?;
    if entry.text == "main.go" {
        return Some(".".to_owned());
    }
    entry.text.starts_with("cmd/").then(|| format!("./{}", entry.text)).filter(|_| tree.is_dir(&join(folder, &entry.text)))
}

/// The commands of a stack, from its rule: a step whose condition holds, once for each role
/// (the first step of a role that holds wins).
fn resolve(tree: &Tree, stack: &Stack) -> Vec<Resolved> {
    let rule = stack.rule;
    let folder = stack.folder.as_str();
    let scripts = if rule.family == "node" { package_scripts(tree, folder) } else { Vec::new() };
    let py = if tree.is_file(&join(folder, ".venv/bin/python")) { ".venv/bin/python".to_owned() } else { "python3".to_owned() };
    let install = if tree.is_file(&join(folder, "requirements.txt")) {
        "python3 -m venv .venv && .venv/bin/python -m pip install -r requirements.txt"
    } else {
        "python3 -m venv .venv && .venv/bin/python -m pip install -e ."
    };
    let mut out: Vec<Resolved> = Vec::new();
    for s in rule.steps {
        if out.iter().any(|r| r.role == s.role) {
            continue;
        }
        let mut vars: Vec<(&str, String)> = vec![
            ("tool", stack.tool.clone()),
            ("py", py.clone()),
            ("compile", COMPILE.to_owned()),
            ("install", install.to_owned()),
        ];
        let holds = match s.when {
            When::Always => true,
            When::Script(name) => scripts.iter().any(|x| x == name),
            When::AnyScript(names) => match names.iter().find(|n| scripts.iter().any(|x| x == *n)) {
                Some(n) => {
                    vars.push(("script", (*n).to_owned()));
                    true
                }
                None => false,
            },
            When::Pytest => has_pytest(tree, folder),
            When::BuildSystem => has_build_system(tree, folder),
            When::NoBuildSystem => !has_build_system(tree, folder),
            When::PyEntry => match python_entry(tree, folder, stack.entry.as_ref()) {
                Some(e) => {
                    vars.push(("entry", e));
                    true
                }
                None => false,
            },
            When::GoMain => match go_main(tree, folder, stack.entry.as_ref()) {
                Some(m) => {
                    vars.push(("main", m));
                    true
                }
                None => false,
            },
            When::File(f) => tree.is_file(&join(folder, f)),
            When::Framework(name) => stack.framework.as_ref().is_some_and(|f| f.text == name),
        };
        if !holds {
            continue;
        }
        let fill = |t: &str| vars.iter().fold(t.to_owned(), |acc, (k, v)| acc.replace(&format!("{{{k}}}"), v));
        let name = fill(s.name);
        let detail = if s.detail.is_empty() {
            match s.role {
                Role::Build | Role::Test | Role::Run => script_detail(tree, folder, &name),
                Role::Prepare => String::new(),
            }
        } else {
            s.detail.to_owned()
        };
        // Node commands for scripts are listed by the scripts themselves: the id is the same.
        out.push(Resolved { role: s.role, source: source_of(rule, s), name, command: fill(s.cmd), detail });
    }
    out
}

/// The source of the task of a step: the packages of every stack are installed by an "install" task.
fn source_of(rule: &Rule, s: &Step) -> &'static str {
    if s.role == Role::Prepare { "install" } else { rule.source }
}

fn script_detail(tree: &Tree, folder: &str, name: &str) -> String {
    let Some(text) = tree.read(&join(folder, "package.json")) else { return String::new() };
    serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|v| v.pointer(&format!("/scripts/{}", name.replace('~', "~0").replace('/', "~1"))).and_then(|s| s.as_str().map(str::to_owned)))
        .map(|s| s.chars().take(400).collect())
        .unwrap_or_default()
}

// ---- Compose files --------------------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComposeService {
    pub name: String,
    pub image: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ComposeFile {
    pub path: String,
    pub services: Vec<ComposeService>,
}

/// The name of a compose file: `compose.yml`, `docker-compose.override.yaml`, `compose.local.yml`.
pub fn is_compose_name(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"^(docker-)?compose(\.[A-Za-z0-9_-]+)?\.ya?ml$").is_match(name)
}

/// The compose files of a project: in the root and in the folders one level down. At most 40.
pub fn compose_paths(tree: &Tree) -> Vec<String> {
    let mut out = Vec::new();
    let mut look = |dir: &str| {
        for f in tree.files(dir) {
            if is_compose_name(&f) {
                out.push(join(dir, &f));
            }
        }
    };
    look("");
    for d in tree.dirs("") {
        look(&d);
    }
    out.truncate(40);
    out
}

/// The services of a compose file, read from its text.
pub fn compose_services(text: &str) -> Vec<ComposeService> {
    let Ok(doc) = serde_yaml_ng::from_str::<serde_yaml_ng::Value>(text) else { return Vec::new() };
    let Some(services) = doc.get("services").and_then(|s| s.as_mapping()) else { return Vec::new() };
    services
        .iter()
        .filter_map(|(k, v)| {
            let name = k.as_str()?.to_owned();
            valid_service(&name).then(|| ComposeService { name, image: v.get("image").and_then(|i| i.as_str()).map(str::to_owned) })
        })
        .take(100)
        .collect()
}

/// A compose service name. It never starts with "-", so compose cannot read it as an option ("-v").
pub fn valid_service(name: &str) -> bool {
    static RE: OnceLock<Regex> = OnceLock::new();
    re(&RE, r"^[A-Za-z0-9_.][A-Za-z0-9_.-]{0,79}$").is_match(name)
}

pub fn compose_files(tree: &Tree) -> Vec<ComposeFile> {
    compose_paths(tree)
        .into_iter()
        .map(|path| {
            let services = tree.read(&path).map(|t| compose_services(&t)).unwrap_or_default();
            ComposeFile { path, services }
        })
        .collect()
}

/// The compose file that starts the project: `compose.local.yml` first, then the plain names in the root.
pub fn preferred_compose(files: &[ComposeFile]) -> Option<&ComposeFile> {
    const ORDER: &[&str] = &["compose.local.yml", "compose.local.yaml", "compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];
    ORDER
        .iter()
        .find_map(|n| files.iter().find(|f| f.path == *n))
        .or_else(|| files.iter().find(|f| !f.path.contains('/')))
        .or_else(|| files.first())
}

/// The stack that stands for the project: a stack of the root first (a JVM, Go, Rust or Python
/// stack before a Node one that may only hold tools), else the first folder.
pub fn primary(stacks: &[Stack]) -> Option<&Stack> {
    let weight = |s: &Stack| match s.rule.family {
        "jvm" => 5,
        "go" | "rust" | "python" => 4,
        "swift" => 3,
        _ => 2,
    };
    let root = stacks.iter().filter(|s| s.folder.is_empty()).max_by_key(|s| weight(s));
    root.or_else(|| stacks.iter().max_by_key(|s| (weight(s), std::cmp::Reverse(s.folder.len()))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::fixture;

    fn one(files: &[(&str, &str)]) -> Stack {
        let f = fixture(files);
        let mut stacks = detect(&f.tree);
        assert_eq!(stacks.len(), 1, "{stacks:?}");
        stacks.remove(0)
    }

    fn cmds(s: &Stack) -> Vec<(Role, String)> {
        s.steps.iter().map(|r| (r.role, r.command.clone())).collect()
    }

    #[test]
    fn node_picks_its_package_manager_from_the_lock_file() {
        for (lock, id) in [("pnpm-lock.yaml", "pnpm"), ("yarn.lock", "yarn"), ("bun.lockb", "bun"), ("bun.lock", "bun"), ("package-lock.json", "npm")] {
            let s = one(&[("package.json", r#"{"scripts":{"build":"tsc","test":"vitest","dev":"vite"}}"#), (lock, "")]);
            assert_eq!(s.rule.id, id, "{lock}");
            let tool = s.tool.clone();
            assert!(cmds(&s).contains(&(Role::Build, format!("{tool} run build"))));
            assert!(cmds(&s).contains(&(Role::Test, format!("{tool} run test"))));
            assert!(cmds(&s).contains(&(Role::Run, format!("{tool} run dev"))));
            assert_eq!(s.language, "Node");
        }
        assert_eq!(one(&[("package.json", "{}")]).rule.id, "npm", "no lock file is npm");
    }

    #[test]
    fn node_scripts_decide_the_roles() {
        let s = one(&[("package.json", r#"{"scripts":{"start":"node server.js"},"main":"server.js"}"#)]);
        assert_eq!(s.step(Role::Run).unwrap().command, "npm run start");
        assert!(s.step(Role::Build).is_none() && s.step(Role::Test).is_none());
        assert_eq!(s.entry.as_ref().unwrap().text, "server.js");
        assert_eq!(s.step(Role::Prepare).unwrap().source, "install");
        assert_eq!(s.step(Role::Run).unwrap().source, "npm");
        assert_eq!(s.deps_ready, Some(false));
    }

    #[test]
    fn a_workspace_folder_uses_the_lock_file_of_the_root() {
        let f = fixture(&[
            ("package.json", r#"{"private":true}"#),
            ("pnpm-lock.yaml", ""),
            ("packages/web/package.json", r#"{"scripts":{"build":"vite build"}}"#),
        ]);
        let stacks = detect(&f.tree);
        let web = stacks.iter().find(|s| s.folder == "packages/web").unwrap();
        assert_eq!(web.rule.id, "pnpm");
        assert_eq!(web.step(Role::Build).unwrap().command, "pnpm run build");
    }

    #[test]
    fn python_flavors() {
        let s = one(&[("requirements.txt", "flask\npytest\n"), ("app.py", "from flask import Flask\n")]);
        assert_eq!(s.rule.id, "pip");
        assert_eq!(s.step(Role::Test).unwrap().command, "python3 -m pytest");
        assert_eq!(s.step(Role::Run).unwrap().command, "python3 app.py");
        assert!(s.step(Role::Prepare).unwrap().command.contains("pip install -r requirements.txt"));
        assert_eq!(s.framework.as_ref().unwrap().text, "Flask");
        assert_eq!(s.test_tools, vec!["pytest".to_owned()]);

        let s = one(&[("pyproject.toml", "[project]\nname='x'\nrequires-python='>=3.11'\n[tool.uv]\ndev-dependencies=['pytest']\n"), ("uv.lock", "")]);
        assert_eq!(s.rule.id, "uv");
        assert_eq!(s.step(Role::Prepare).unwrap().command, "uv sync");
        assert_eq!(s.step(Role::Test).unwrap().command, "uv run pytest");
        assert!(s.step(Role::Build).unwrap().command.starts_with("uv run python -m compileall"), "no build system: a compile check");
        assert_eq!(s.version.as_ref().unwrap().text, "Python >=3.11");

        let s = one(&[("pyproject.toml", "[tool.poetry]\nname='x'\n[tool.poetry.dependencies]\npython='^3.12'\n[build-system]\nrequires=['poetry-core']\n")]);
        assert_eq!(s.rule.id, "poetry");
        assert_eq!(s.step(Role::Build).unwrap().command, "poetry build");
        assert_eq!(s.version.as_ref().unwrap().text, "Python ^3.12");
        assert!(s.step(Role::Test).is_none(), "no pytest here");

        let s = one(&[("pyproject.toml", "[project]\nname='x'\n"), ("tests/test_a.py", "")]);
        assert_eq!(s.rule.id, "pip");
        assert!(s.step(Role::Test).is_some(), "a tests folder next to a project file");
        assert!(s.step(Role::Prepare).unwrap().command.ends_with("pip install -e ."));
    }

    #[test]
    fn python_entries() {
        let s = one(&[("requirements.txt", "django\n"), ("manage.py", "")]);
        assert_eq!(s.step(Role::Run).unwrap().command, "python3 manage.py runserver");
        let s = one(&[("requirements.txt", "fastapi\nuvicorn\n"), ("main.py", "app = FastAPI()\n")]);
        assert_eq!(s.step(Role::Run).unwrap().command, "python3 -m uvicorn main:app");
        let s = one(&[("requirements.txt", "requests\n")]);
        assert!(s.step(Role::Run).is_none(), "no entry file");
    }

    #[test]
    fn maven_with_the_wrapper() {
        let s = one(&[
            ("pom.xml", "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><properties><java.version>21</java.version></properties><dependency><artifactId>junit-jupiter</artifactId></dependency></project>"),
            ("mvnw*", "#!/bin/sh\n"),
            ("src/main/java/com/shop/OrdersApplication.java", "@SpringBootApplication\npublic class OrdersApplication {}\n"),
        ]);
        assert_eq!(s.rule.id, "maven");
        assert!(s.wrapper);
        assert_eq!(s.step(Role::Build).unwrap().command, "./mvnw -q -DskipTests package");
        assert_eq!(s.step(Role::Test).unwrap().command, "./mvnw test");
        assert_eq!(s.step(Role::Run).unwrap().command, "./mvnw spring-boot:run");
        assert_eq!(s.version.as_ref().unwrap(), &Found::new("Java 21", "pom.xml"));
        assert_eq!(s.entry.as_ref().unwrap(), &Found::new("OrdersApplication", "src/main/java/com/shop/OrdersApplication.java"));
        assert_eq!(s.framework.as_ref().unwrap().text, "Spring Boot");
        assert_eq!(s.test_tools, vec!["JUnit 5".to_owned()]);
        assert_eq!(s.label(), "Java 21 · Maven");
    }

    #[test]
    fn maven_without_an_executable_wrapper() {
        let s = one(&[("pom.xml", "<project/>"), ("mvnw", "#!/bin/sh\n")]);
        assert_eq!(s.step(Role::Build).unwrap().command, "sh mvnw -q -DskipTests package");
        let s = one(&[("pom.xml", "<project/>")]);
        assert!(!s.wrapper);
        assert_eq!(s.step(Role::Build).unwrap().command, "mvn -q -DskipTests package");
        assert!(s.step(Role::Run).is_none(), "no framework: no run command");
    }

    #[test]
    fn gradle_and_kotlin() {
        let s = one(&[
            ("build.gradle.kts", "plugins { kotlin(\"jvm\") version \"2.0.0\"\n id(\"org.springframework.boot\") version \"3.3.0\" }\nkotlin { jvmToolchain(17) }\n"),
            ("gradlew*", ""),
            ("src/main/kotlin/App.kt", "fun main(args: Array<String>) {}\n"),
        ]);
        assert_eq!(s.rule.id, "gradle");
        assert_eq!(s.language, "Kotlin");
        assert_eq!(s.step(Role::Build).unwrap().command, "./gradlew assemble");
        assert_eq!(s.step(Role::Test).unwrap().command, "./gradlew test");
        assert_eq!(s.step(Role::Run).unwrap().command, "./gradlew bootRun");
        assert_eq!(s.version.as_ref().unwrap().text, "Java 17");
        assert_eq!(s.entry.as_ref().unwrap().text, "App");
        let s = one(&[("build.gradle", "plugins { id 'java' }\nsourceCompatibility = '1.8'\n"), ("src/main/java/A.java", "")]);
        assert_eq!(s.language, "Java");
        assert_eq!(s.version.as_ref().unwrap().text, "Java 8");
    }

    #[test]
    fn go_rust_and_swift() {
        let s = one(&[("go.mod", "module x\n\ngo 1.22.3\n"), ("main.go", "package main\n")]);
        assert_eq!(cmds(&s), vec![(Role::Build, "go build ./...".into()), (Role::Test, "go test ./...".into()), (Role::Run, "go run .".into())]);
        assert_eq!(s.version.as_ref().unwrap().text, "Go 1.22.3");
        let s = one(&[("go.mod", "module x\ngo 1.23\n"), ("cmd/api/main.go", "package main\n")]);
        assert_eq!(s.step(Role::Run).unwrap().command, "go run ./cmd/api");
        let s = one(&[("Cargo.toml", "[package]\nname='x'\nedition='2024'\nrust-version='1.85'\n"), ("src/main.rs", "fn main(){}\n")]);
        assert_eq!(s.step(Role::Run).unwrap().command, "cargo run");
        assert_eq!(s.version.as_ref().unwrap().text, "Rust 1.85");
        let s = one(&[("Cargo.toml", "[package]\nname='x'\nedition='2021'\n"), ("src/lib.rs", "")]);
        assert!(s.step(Role::Run).is_none(), "a library has nothing to run");
        assert_eq!(s.version.as_ref().unwrap().text, "Rust 2021 edition");
        let s = one(&[("Package.swift", "// swift-tools-version: 5.9\n")]);
        assert_eq!(s.step(Role::Test).unwrap().command, "swift test");
        assert_eq!(s.version.as_ref().unwrap().text, "Swift 5.9");
    }

    #[test]
    fn a_monorepo_has_a_stack_for_each_folder() {
        let f = fixture(&[
            ("backend/pom.xml", "<project/>"),
            ("backend/mvnw*", ""),
            ("web/package.json", r#"{"scripts":{"build":"vite build"}}"#),
            ("web/node_modules/x/package.json", "{}"),
        ]);
        let stacks = detect(&f.tree);
        let names: Vec<_> = stacks.iter().map(|s| (s.folder.as_str(), s.rule.id)).collect();
        assert_eq!(names, vec![("backend", "maven"), ("web", "npm")]);
        assert_eq!(stacks[0].step(Role::Build).unwrap().command, "./mvnw -q -DskipTests package");
        assert_eq!(stacks[1].deps_ready, Some(true));
        assert_eq!(primary(&stacks).unwrap().folder, "backend", "the JVM stack stands for the project");
        assert!(detect(&fixture(&[("README.md", "")]).tree).is_empty());
    }

    #[test]
    fn versions_from_dot_files() {
        let s = one(&[("package.json", "{}"), (".nvmrc", "v20.11.0\n")]);
        assert_eq!(s.version.as_ref().unwrap(), &Found::new("Node 20.11.0", ".nvmrc"));
        let s = one(&[("package.json", r#"{"engines":{"node":">=18"}}"#)]);
        assert_eq!(s.version.as_ref().unwrap(), &Found::new("Node >=18", "package.json"));
        let s = one(&[("pom.xml", "<project/>"), (".tool-versions", "java temurin-21.0.5+11\nnodejs 20\n")]);
        assert_eq!(s.version.as_ref().unwrap().text, "Java 21");
        let s = one(&[("pom.xml", "<project><properties><maven.compiler.source>1.8</maven.compiler.source></properties></project>")]);
        assert_eq!(s.version.as_ref().unwrap().text, "Java 8");
    }

    #[test]
    fn versions_compare() {
        use Verdict::*;
        assert_eq!(verdict("21", "21.0.5", true), Fits);
        assert_eq!(verdict("21", "17.0.1", true), Older);
        assert_eq!(verdict("17", "21.0.5", true), Fits, "a minimum");
        assert_eq!(verdict("20", "22.1.0", false), Newer);
        assert_eq!(verdict("20.11.0", "20.5.0", false), Older);
        assert_eq!(verdict("20", "20.5.0", false), Fits);
        assert_eq!(verdict(">=18", "20.1.0", false), Fits);
        assert_eq!(verdict(">=18", "16.0.0", false), Older);
        assert_eq!(verdict("^3.11", "3.12.1", false), Fits);
        assert_eq!(verdict("3.11", "3.12.1", false), Newer);
        assert_eq!(verdict("~3.11", "3.12.1", false), Newer);
        assert_eq!(verdict("1.22.3", "1.23.1", true), Fits);
        assert_eq!(verdict("lts/*", "20.1.0", false), Unknown);
        assert_eq!(verdict("21", "", true), Unknown);
    }

    #[test]
    fn compose_files_and_their_services() {
        let f = fixture(&[
            ("compose.yml", "services:\n  db:\n    image: postgres:16\n  app:\n    build: .\n"),
            ("compose.local.yml", "services:\n  aws:\n    image: floci/floci:2.7.0\n"),
            ("docker-compose.override.yaml", "services: {}\n"),
            ("deploy/compose.prod.yml", "services:\n  web:\n    image: x\n"),
            ("deploy/notes.yml", "services:\n  nope: {}\n"),
            ("Dockerfile", ""),
        ]);
        let files = compose_files(&f.tree);
        let paths: Vec<_> = files.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths, vec!["compose.local.yml", "compose.yml", "docker-compose.override.yaml", "deploy/compose.prod.yml"]);
        assert_eq!(files[1].services, vec![ComposeService { name: "db".into(), image: Some("postgres:16".into()) }, ComposeService { name: "app".into(), image: None }]);
        assert_eq!(preferred_compose(&files).unwrap().path, "compose.local.yml");
        assert!(is_compose_name("compose.local.yml") && is_compose_name("docker-compose.yml") && !is_compose_name("compose.txt"));
        assert!(valid_service("db-1") && !valid_service("-v") && !valid_service(""));
        assert!(compose_services("not: [valid").is_empty());
    }
}
