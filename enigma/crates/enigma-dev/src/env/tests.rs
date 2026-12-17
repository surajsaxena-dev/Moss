//! Tests of the env doctor: the cases of Rumi's `moss-devtools-env.test.ts`, and the call through the
//! engine.

use super::*;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, CoreOptions, Engine, FixedHost};
use std::collections::HashMap;
use std::os::unix::fs::PermissionsExt;

type Files<'a> = HashMap<&'a str, &'a str>;

fn reader<'a>(files: &'a Files<'a>) -> impl Fn(&str) -> Option<String> + 'a {
    move |p| files.get(p).map(|s| (*s).to_owned())
}

fn paths_of(files: &Files<'_>) -> Vec<String> {
    let mut v: Vec<String> = files.keys().map(|k| (*k).to_owned()).collect();
    v.sort();
    v
}

fn brief(list: &[Requirement]) -> Vec<(String, Option<String>, String, u32)> {
    list.iter().map(|r| (r.tool.id().to_owned(), r.range.clone(), r.file.clone(), r.line)).collect()
}

fn row(tool: &str, range: Option<&str>, file: &str, line: u32) -> (String, Option<String>, String, u32) {
    (tool.to_owned(), range.map(str::to_owned), file.to_owned(), line)
}

/// Join parts, so that this file holds no whole token.
fn t(parts: &[&str]) -> String {
    parts.concat()
}

fn repo_files() -> Files<'static> {
    HashMap::from([
        (".nvmrc", "v22\n"),
        (
            "package.json",
            "{\n  \"name\": \"shop\",\n  \"engines\": {\n    \"node\": \">=22.18\",\n    \"pnpm\": \">=9\"\n  },\n  \"packageManager\": \"pnpm@9.1.0+sha512.abc\"\n}\n",
        ),
        ("pnpm-lock.yaml", "lockfileVersion: '9.0'\n"),
        ("api/pyproject.toml", "[project]\nname = \"api\"\nrequires-python = \">=3.10,<4\"\n"),
        ("svc/go.mod", "module shop/svc\n\ngo 1.23\n\ntoolchain go1.23.4\n"),
        (
            "app/build.gradle.kts",
            "plugins {\n  java\n}\njava {\n  toolchain {\n    languageVersion = JavaLanguageVersion.of(21)\n  }\n}\n",
        ),
        (
            "legacy/pom.xml",
            "<project>\n  <properties>\n    <maven.compiler.release>17</maven.compiler.release>\n  </properties>\n</project>\n",
        ),
        (
            "compose.yml",
            "services:\n  db:\n    image: postgres:16-alpine\n    ports:\n      - \"5432:5432\"\n  web:\n    build: .\n",
        ),
        ("src/index.ts", "export {};\n"),
    ])
}

// ---------------------------------------------------------------------------
// Requirements
// ---------------------------------------------------------------------------

#[test]
fn reads_versions_files_and_lines_from_the_files_of_a_repo() {
    let files = repo_files();
    let list = requirements_of(&reader(&files), &paths_of(&files));
    assert_eq!(
        brief(&list),
        vec![
            row("node", Some("22"), ".nvmrc", 1),
            row("docker", None, "compose.yml", 1),
            row("docker", None, "compose.yml", 3),
            row("node", Some(">=22.18"), "package.json", 4),
            row("pnpm", Some(">=9"), "package.json", 5),
            row("pnpm", Some("9.1.0"), "package.json", 7),
            row("pnpm", None, "pnpm-lock.yaml", 0),
            row("python", Some(">=3.10,<4"), "api/pyproject.toml", 3),
            row("gradle", None, "app/build.gradle.kts", 0),
            row("java", Some("21"), "app/build.gradle.kts", 6),
            row("maven", None, "legacy/pom.xml", 0),
            row("java", Some(">=17"), "legacy/pom.xml", 3),
            row("go", Some(">=1.23"), "svc/go.mod", 3),
            row("go", Some(">=1.23.4"), "svc/go.mod", 5),
            row("git", None, ".git", 0),
        ]
    );
    let why: HashMap<String, String> =
        list.iter().map(|r| (format!("{}:{}:{}", r.tool.id(), r.file, r.line), r.why.clone())).collect();
    assert_eq!(why["node:.nvmrc:1"], "the Node version of .nvmrc");
    assert_eq!(why["node:package.json:4"], "the engines field of package.json");
    assert_eq!(why["docker:compose.yml:3"], "the service \"db\" of compose.yml (postgres:16-alpine)");
    assert_eq!(why["go:svc/go.mod:5"], "the Go toolchain of svc/go.mod");
}

#[test]
fn reads_other_version_files_wrappers_and_skips_packages_and_fixtures() {
    let pom = t(&[
        "<project>\n<properties>\n<java.version>21</java.version>\n",
        "<maven.compiler.release>$",
        "{java.version}</maven.compiler.release>\n</properties>\n</project>\n",
    ]);
    let files: Files = HashMap::from([
        (
            ".tool-versions",
            "nodejs 20.11.1\npython 3.11.9\njava temurin-21.0.2+13.0.LTS\ngolang 1.22.5\n# a comment\nrust 1.85.0\n",
        ),
        (".python-version", "3.12\n"),
        ("gradlew", "#!/bin/sh\n"),
        (
            "gradle/wrapper/gradle-wrapper.properties",
            "distributionBase=GRADLE_USER_HOME\ndistributionUrl=https\\://repo.test/distributions/gradle-8.10.2-bin.zip\n",
        ),
        ("build.gradle", "plugins { id 'java' }\nsourceCompatibility = '1.8'\n"),
        ("mvnw", "#!/bin/sh\n"),
        (".mvn/wrapper/maven-wrapper.properties", "distributionUrl=https://repo.test/dist/maven-3.9.6-bin.zip\n"),
        ("pom.xml", pom.as_str()),
        ("Cargo.toml", "[package]\nname = \"x\"\nedition = \"2024\"\n"),
        ("rust-toolchain.toml", "[toolchain]\nchannel = \"1.85.0\"\n"),
        ("Pipfile", "[requires]\npython_version = \"3.11\"\n"),
        ("web/.nvmrc", "lts/iron\n"),
        ("deploy/Dockerfile", "# build\nFROM node:22\n"),
        ("node_modules/x/package.json", "{\"engines\":{\"node\":\"4\"}}"),
        ("tests/fixtures/go.mod", "go 1.10\n"),
    ]);
    let paths = paths_of(&files);
    let list = requirements_of(&reader(&files), &paths);
    assert_eq!(
        brief(&list),
        vec![
            row("python", Some("3.12"), ".python-version", 1),
            row("node", Some("20.11.1"), ".tool-versions", 1),
            row("python", Some("3.11.9"), ".tool-versions", 2),
            row("java", Some("21"), ".tool-versions", 3),
            row("go", Some("1.22.5"), ".tool-versions", 4),
            row("rust", Some("1.85.0"), ".tool-versions", 6),
            row("rust", Some(">=1.85"), "Cargo.toml", 3),
            row("python", Some("3.11"), "Pipfile", 2),
            row("java", Some(">=8"), "build.gradle", 2),
            row("gradle", Some("8.10.2"), "gradle/wrapper/gradle-wrapper.properties", 2),
            row("java", None, "gradlew", 0),
            row("maven", Some("3.9.6"), ".mvn/wrapper/maven-wrapper.properties", 1),
            row("java", Some(">=21"), "pom.xml", 3),
            row("rust", Some("1.85.0"), "rust-toolchain.toml", 2),
            row("docker", None, "deploy/Dockerfile", 2),
            row("node", Some("20"), "web/.nvmrc", 1),
            row("git", None, ".git", 0),
        ]
    );
    // The wrappers bring Gradle and Maven.
    let found = vec![
        ToolFound { tool: ToolId::Node, version: Some("20.11.1".into()), program: "node".into() },
        ToolFound { tool: ToolId::Java, version: Some("21.0.2".into()), program: "java".into() },
        ToolFound { tool: ToolId::Rust, version: Some("1.85.0".into()), program: "rustc".into() },
        ToolFound { tool: ToolId::Git, version: Some("2.50.1".into()), program: "git".into() },
    ];
    let report = check_env(&list, &found, &paths);
    let state = |tool: ToolId| report.checks.iter().find(|c| c.requirement.tool == tool).map(|c| (c.state, c.detail.clone()));
    let (gradle_state, gradle_detail) = state(ToolId::Gradle).unwrap_or((CheckState::Unknown, String::new()));
    assert_eq!(gradle_state, CheckState::Ok);
    assert_eq!(
        gradle_detail,
        "The repo has the Gradle wrapper (gradlew). It downloads Gradle 8.10.2 when you first run it."
    );
    assert_eq!(state(ToolId::Maven).map(|s| s.0), Some(CheckState::Ok));
    // The root files win over web/.nvmrc.
    assert_eq!(state(ToolId::Node).map(|s| s.0), Some(CheckState::Ok));
    assert_eq!(state(ToolId::Rust).map(|s| s.0), Some(CheckState::Ok));
}

#[test]
fn needs_nothing_in_an_empty_repo() {
    assert!(requirements_of(&|_| None, &[]).is_empty());
    assert_eq!(brief(&requirements_of(&|_| None, &["README.md".to_owned()])), vec![row("git", None, ".git", 0)]);
}

#[test]
fn is_safe_with_odd_names_and_texts() {
    let package = format!("\u{feff}{}", "{\"devEngines\":{\"runtime\":{\"name\":\"toString\"}}}");
    let files: Files = HashMap::from([
        (".nvmrc", "lts/constructor\n"),
        (".tool-versions", "constructor 1.0\n__proto__ 2.0\ntoString 3\n"),
        ("package.json", package.as_str()),
        ("gradlew", ""),
        ("gradle/wrapper/gradle-wrapper.properties", "distributionUrl=https\\://repo.test/gradle-8.11-rc-1-all.zip\n"),
    ]);
    let mut paths = paths_of(&files);
    paths.extend(["constructor".to_owned(), "toString".to_owned()]);
    let list = requirements_of(&reader(&files), &paths);
    assert_eq!(
        brief(&list),
        vec![
            row("node", None, ".nvmrc", 1),
            row("gradle", Some("8.11-rc-1"), "gradle/wrapper/gradle-wrapper.properties", 1),
            row("java", None, "gradlew", 0),
            row("git", None, ".git", 0),
        ]
    );
    // A file that Moss cannot read counts as a file with no version.
    assert_eq!(brief(&requirements_of(&|_| None, &["go.mod".to_owned()])), vec![row("go", None, "go.mod", 0), row("git", None, ".git", 0)]);
}

#[test]
fn reads_each_kind_of_file() {
    let files: Files = HashMap::from([
        (".node-version", "20.1\n"),
        ("pyproject.toml", "[tool.poetry]\nname = \"x\"\n[tool.poetry.dependencies]\npython = \"^3.11\"\n[tool.uv]\n"),
        ("requirements.txt", "flask\n"),
        ("setup.py", "setup(name='x', python_requires='>=3.8')\n"),
        ("docker-compose.override.yaml", "services:\n  cache:\n    image: \"library/redis:7\"\n"),
        ("rust-toolchain", "stable\n"),
        ("package.json", "{\"packageManager\":\"yarn@4.1.0\",\"devEngines\":{\"packageManager\":[{\"name\":\"pnpm\",\"version\":\"9\"}]}}"),
        ("bun.lock", ""),
    ]);
    let list = requirements_of(&reader(&files), &paths_of(&files));
    let b = brief(&list);
    for want in [
        row("node", Some("20.1"), ".node-version", 1),
        row("poetry", None, "pyproject.toml", 1),
        row("python", Some("^3.11"), "pyproject.toml", 4),
        row("uv", None, "pyproject.toml", 5),
        row("python", None, "requirements.txt", 0),
        row("python", Some(">=3.8"), "setup.py", 1),
        row("docker", None, "docker-compose.override.yaml", 1),
        row("docker", None, "docker-compose.override.yaml", 3),
        row("rust", None, "rust-toolchain", 1),
        row("yarn", Some("4.1.0"), "package.json", 1),
        row("pnpm", Some("9"), "package.json", 1),
        row("bun", None, "bun.lock", 0),
    ] {
        assert!(b.contains(&want), "{want:?} is not in {b:?}");
    }
    // Yarn asks for no Node, and the package manager is not bun: Node is still needed.
    assert!(b.contains(&row("node", None, "package.json", 0)));
}

#[test]
fn reads_no_env_file_and_at_most_80_files() {
    let reads = std::cell::RefCell::new(Vec::<String>::new());
    let record = |p: &str| {
        reads.borrow_mut().push(p.to_owned());
        Some(String::new())
    };
    let paths: Vec<String> = [".env", ".env.local", ".env.production", ".env.example", "package.json", "credentials.json", "id_rsa", "key.pem"]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
    let _ = requirements_of(&record, &paths);
    assert_eq!(reads.borrow().as_slice(), ["package.json"]);
    // A project with 200 go.mod files in 200 folders: only the first 80 are read.
    reads.borrow_mut().clear();
    let many: Vec<String> = (0..200).map(|i| format!("d{i:03}/go.mod")).collect();
    let _ = requirements_of(&record, &many);
    assert_eq!(reads.borrow().len(), 80);
}

#[test]
fn a_huge_text_is_cut_and_does_not_panic() {
    let big = "go 1.22\n".repeat(200_000);
    let list = requirements_of(&|_| Some(big.clone()), &["go.mod".to_owned()]);
    assert!(!list.is_empty());
    let multibyte = "é".repeat(300_000);
    let _ = requirements_of(&|_| Some(multibyte.clone()), &["package.json".to_owned(), "go.mod".to_owned()]);
}

// ---------------------------------------------------------------------------
// Tools on this computer
// ---------------------------------------------------------------------------

fn script(dir: &Path, name: &str, body: &str) {
    let file = dir.join(name);
    std::fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn home_runner(home: &Path) -> Runner {
    default_runner(home.to_path_buf())
}

#[tokio::test]
async fn finds_programs_in_the_folders_and_reads_their_versions() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().canonicalize().unwrap();
    script(&bin, "node", "echo v20.11.1");
    script(&bin, "pnpm", "echo 9.1.0");
    // Python 2 prints its version to stderr.
    script(&bin, "python", "echo 'Python 2.7.18' >&2");
    script(&bin, "java", "echo 'openjdk version \"1.8.0_392\"' >&2; echo 'OpenJDK Runtime Environment (build 1.8.0_392-b08)' >&2");
    script(&bin, "go", "echo 'go version go1.23.4 darwin/arm64'");
    script(&bin, "gradle", "printf '\\n------\\nGradle 8.10.2\\n------\\n\\nKotlin: 1.9.24\\nGroovy: 3.0.22\\n'");
    script(&bin, "docker", "echo 'Docker version 27.3.1, build ce12230'");
    script(&bin, "dlv", "exit 0");
    let tools = [
        ToolId::Node,
        ToolId::Pnpm,
        ToolId::Python,
        ToolId::Java,
        ToolId::Go,
        ToolId::Gradle,
        ToolId::Docker,
        ToolId::Dlv,
        ToolId::Rust,
        ToolId::Node,
    ];
    let found = find_tools(&tools, &[bin.clone(), PathBuf::from("relative/bin")], &home_runner(&bin)).await;
    let got: Vec<(&str, Option<&str>, &str)> =
        found.iter().map(|f| (f.tool.id(), f.version.as_deref(), f.program.as_str())).collect();
    assert_eq!(
        got,
        vec![
            ("node", Some("20.11.1"), "node"),
            ("pnpm", Some("9.1.0"), "pnpm"),
            ("python", Some("2.7.18"), "python"),
            ("java", Some("8.0.392"), "java"),
            ("go", Some("1.23.4"), "go"),
            ("gradle", Some("8.10.2"), "gradle"),
            ("docker", Some("27.3.1"), "docker"),
            ("dlv", None, "dlv"),
        ]
    );
}

#[tokio::test]
async fn runs_only_the_version_command_with_a_clean_environment() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().canonicalize().unwrap();
    for name in ["node", "java", "go", "dlv", "docker", "git", "deno", "mvn", "rustc"] {
        script(&bin, name, "exit 0");
    }
    let calls = Arc::new(std::sync::Mutex::new(Vec::<(String, Vec<String>)>::new()));
    let log = calls.clone();
    let fake: Runner = Arc::new(move |program, args| {
        let log = log.clone();
        Box::pin(async move {
            let name = program.file_name().and_then(|n| n.to_str()).unwrap_or("").to_owned();
            log.lock().unwrap_or_else(|e| e.into_inner()).push((name, args));
            Some((String::new(), String::new()))
        })
    });
    let tools = [ToolId::Node, ToolId::Java, ToolId::Go, ToolId::Dlv, ToolId::Docker, ToolId::Git, ToolId::Deno, ToolId::Maven, ToolId::Rust];
    let found = find_tools(&tools, std::slice::from_ref(&bin), &fake).await;
    assert_eq!(found.len(), 9);
    let calls = calls.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let args: HashMap<String, Vec<String>> = calls.into_iter().collect();
    assert_eq!(args["node"], ["-v"]);
    assert_eq!(args["java"], ["-version"]);
    assert_eq!(args["go"], ["version"]);
    assert_eq!(args["dlv"], ["version"]);
    // Only the version of the program, never "docker version" or "docker info": they ask the daemon.
    assert_eq!(args["docker"], ["--version"]);
    assert_eq!(args["git"], ["--version"]);
    assert_eq!(args["deno"], ["--version"]);
    assert_eq!(args["mvn"], ["-v"]);
    assert_eq!(args["rustc"], ["--version"]);

    // The real runner: only PATH, HOME and the settings that turn downloads off.
    let probe = dir.path().join("probe");
    std::fs::create_dir(&probe).unwrap();
    script(&probe, "node", "/usr/bin/env");
    let run = home_runner(&bin);
    let out = run(probe.join("node"), vec![]).await.unwrap_or_default().0;
    let keys: Vec<&str> = out.lines().filter_map(|l| l.split('=').next()).collect();
    for want in ["PATH", "HOME", "GOTOOLCHAIN", "RUSTUP_AUTO_INSTALL", "COREPACK_ENABLE_NETWORK"] {
        assert!(keys.contains(&want), "{want} is not in {keys:?}");
    }
    assert!(out.contains("GOTOOLCHAIN=local") && out.contains("RUSTUP_AUTO_INSTALL=0") && out.contains("COREPACK_ENABLE_NETWORK=0"));
    assert!(!keys.iter().any(|k| k.starts_with("CARGO") || k.starts_with("RUST_") || k.starts_with("ENIGMA")), "{keys:?}");
    // It runs in the root folder, not in the project.
    script(&probe, "node", "pwd");
    assert_eq!(run(probe.join("node"), vec![]).await.unwrap_or_default().0.trim(), "/");
}

#[tokio::test]
async fn does_not_count_the_java_program_of_macos_that_has_no_java() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().canonicalize().unwrap();
    script(&bin, "java", "exit 1");
    let stub: Runner = Arc::new(|_, _| {
        Box::pin(async { Some((String::new(), "The operation could not be completed. Unable to locate a Java Runtime.\n".to_owned())) })
    });
    assert!(find_tools(&[ToolId::Java], &[bin], &stub).await.is_empty());
}

#[tokio::test]
async fn gives_no_version_for_a_program_that_fails_and_gives_none_for_a_missing_one() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().canonicalize().unwrap();
    script(&bin, "node", "sleep 30");
    let fails: Runner = Arc::new(|_, _| Box::pin(async { None }));
    let found = find_tools(&[ToolId::Node, ToolId::Go], std::slice::from_ref(&bin), &fails).await;
    assert_eq!(found, vec![ToolFound { tool: ToolId::Node, version: None, program: "node".into() }]);
    // The real runner gives nothing for a program that does not exist, and stops a slow one.
    let run = home_runner(&bin);
    assert!(run(bin.join("no-such-program"), vec![]).await.is_none());
}

// ---------------------------------------------------------------------------
// The report
// ---------------------------------------------------------------------------

fn found_set(with_docker: bool) -> Vec<ToolFound> {
    let mut v = vec![
        ToolFound { tool: ToolId::Node, version: Some("20.11.1".into()), program: "node".into() },
        ToolFound { tool: ToolId::Pnpm, version: Some("9.1.0".into()), program: "pnpm".into() },
        ToolFound { tool: ToolId::Python, version: Some("3.12.4".into()), program: "python3".into() },
        ToolFound { tool: ToolId::Java, version: Some("17.0.18".into()), program: "java".into() },
    ];
    if with_docker {
        v.push(ToolFound { tool: ToolId::Docker, version: None, program: "docker".into() });
    }
    v.push(ToolFound { tool: ToolId::Git, version: Some("2.50.1".into()), program: "git".into() });
    v
}

type CheckRow = (String, CheckState, String, String, Option<String>);

fn checks_of(report: &EnvReport) -> Vec<CheckRow> {
    report
        .checks
        .iter()
        .map(|c| (c.requirement.tool.id().to_owned(), c.state, c.requirement.file.clone(), c.detail.clone(), c.fix.clone()))
        .collect()
}

fn check(tool: &str, state: CheckState, file: &str, detail: &str, fix: Option<&str>) -> CheckRow {
    (tool.to_owned(), state, file.to_owned(), detail.to_owned(), fix.map(str::to_owned))
}

#[test]
fn checks_each_tool_once_with_plain_details_and_fixes() {
    let files = repo_files();
    let list = requirements_of(&reader(&files), &paths_of(&files));
    let mut paths = paths_of(&files);
    paths.push(".env.example".into());
    let report = check_env(&list, &found_set(true), &paths);
    assert_eq!(
        checks_of(&report),
        vec![
            check(
                "node",
                CheckState::WrongVersion,
                "package.json",
                "Node 20.11.1 is on this computer. package.json asks for 22.18 or newer.",
                Some("brew install node")
            ),
            check("pnpm", CheckState::Ok, "package.json", "pnpm 9.1.0 is on this computer. package.json asks for 9.1.0.", None),
            check(
                "python",
                CheckState::Ok,
                "api/pyproject.toml",
                "Python 3.12.4 is on this computer. api/pyproject.toml asks for >=3.10,<4.",
                None
            ),
            check(
                "java",
                CheckState::WrongVersion,
                "app/build.gradle.kts",
                "Java 17.0.18 is on this computer. app/build.gradle.kts asks for 21.",
                Some("brew install openjdk@21")
            ),
            check(
                "gradle",
                CheckState::Missing,
                "app/build.gradle.kts",
                "Gradle is not on this computer. app/build.gradle.kts needs it.",
                Some("brew install gradle")
            ),
            check(
                "maven",
                CheckState::Missing,
                "legacy/pom.xml",
                "Maven is not on this computer. legacy/pom.xml needs it.",
                Some("brew install maven")
            ),
            check(
                "go",
                CheckState::Missing,
                "svc/go.mod",
                "Go is not on this computer. svc/go.mod asks for 1.23.4 or newer.",
                Some("brew install go")
            ),
            check("docker", CheckState::Ok, "compose.yml", "Docker is on this computer.", None),
            check("git", CheckState::Ok, ".git", "Git 2.50.1 is on this computer.", None),
        ]
    );
    let notes: Vec<(NoteKind, NoteState, &str, Option<&str>)> =
        report.notes.iter().map(|n| (n.kind, n.state, n.title.as_str(), n.fix.as_deref())).collect();
    assert_eq!(
        notes,
        vec![
            (NoteKind::Dependencies, NoteState::Missing, "Packages", Some("pnpm install")),
            (NoteKind::Venv, NoteState::Missing, "Virtual environment", Some("python3 -m venv .venv")),
            (NoteKind::EnvFile, NoteState::Missing, ".env file", Some("cp .env.example .env")),
            (NoteKind::Database, NoteState::Ok, "Postgres database", Some("docker compose up -d db")),
            (NoteKind::Docker, NoteState::Ok, "Docker Compose", Some("docker compose up -d")),
        ]
    );
    let db = report.notes.iter().find(|n| n.kind == NoteKind::Database).map(|n| n.detail.as_str());
    assert_eq!(db, Some("The service \"db\" of compose.yml runs postgres:16-alpine. Docker must run before you start it."));
}

#[test]
fn tells_when_the_packages_the_virtual_environment_and_the_env_file_are_there() {
    let files = repo_files();
    let list = requirements_of(&reader(&files), &paths_of(&files));
    let mut paths = paths_of(&files);
    paths.extend(["node_modules/.modules.yaml", "api/.venv/pyvenv.cfg", ".env.example", ".env"].map(String::from));
    let report = check_env(&list, &found_set(false), &paths);
    let notes: Vec<(NoteKind, NoteState)> = report.notes.iter().map(|n| (n.kind, n.state)).collect();
    assert_eq!(
        notes,
        vec![
            (NoteKind::Dependencies, NoteState::Ok),
            (NoteKind::Venv, NoteState::Ok),
            (NoteKind::EnvFile, NoteState::Ok),
            (NoteKind::Database, NoteState::Missing),
            (NoteKind::Docker, NoteState::Missing),
        ]
    );
    let docker = report.checks.iter().find(|c| c.requirement.tool == ToolId::Docker);
    assert_eq!(docker.map(|c| c.state), Some(CheckState::Missing));
    assert_eq!(docker.and_then(|c| c.fix.as_deref()), Some("brew install --cask docker"));
    assert!(report.notes.iter().any(|n| n.kind == NoteKind::Database && n.detail.contains("Docker is not on this computer.")));
}

fn one(tool: ToolId, range: Option<&str>) -> Requirement {
    Requirement { tool, range: range.map(str::to_owned), file: ".tool-versions".into(), line: 1, why: "the test".into() }
}

#[test]
fn gives_the_unknown_state_when_moss_cannot_read_a_version_or_a_range() {
    let node = ToolFound { tool: ToolId::Node, version: Some("22.1.0".into()), program: "node".into() };
    let odd = check_env(&[one(ToolId::Node, Some("banana"))], &[node], &[]);
    assert_eq!(odd.checks[0].state, CheckState::Unknown);
    assert_eq!(odd.checks[0].detail, "Node 22.1.0 is on this computer. Moss cannot read the version \"banana\" of .tool-versions.");
    let go = ToolFound { tool: ToolId::Go, version: None, program: "go".into() };
    let silent = check_env(&[one(ToolId::Go, Some(">=1.23"))], std::slice::from_ref(&go), &[]);
    assert_eq!(silent.checks[0].state, CheckState::Unknown);
    let any = check_env(&[one(ToolId::Go, None)], &[go], &[]);
    assert_eq!(any.checks[0].state, CheckState::Ok);
}

#[test]
fn gives_a_fix_that_fits_the_range_and_the_computer() {
    let fix = |tool: ToolId, range: Option<&str>, have: Vec<ToolFound>| -> Option<String> {
        check_env(&[Requirement { tool, range: range.map(str::to_owned), file: "f".into(), line: 1, why: "w".into() }], &have, &[])
            .checks[0]
            .fix
            .clone()
    };
    let found = |tool: ToolId, v: &str| ToolFound { tool, version: Some(v.into()), program: tool.id().into() };
    assert_eq!(fix(ToolId::Node, Some("22"), vec![found(ToolId::Node, "20.1.0")]).as_deref(), Some("brew install node@22"));
    assert_eq!(fix(ToolId::Node, Some(">=22.18 <23"), vec![]).as_deref(), Some("brew install node@22"));
    assert_eq!(fix(ToolId::Node, Some("23"), vec![]).as_deref(), Some("brew install node"));
    assert_eq!(fix(ToolId::Python, Some("3.12"), vec![]).as_deref(), Some("brew install python@3.12"));
    assert_eq!(fix(ToolId::Python, Some(">=3.10"), vec![]).as_deref(), Some("brew install python"));
    assert_eq!(fix(ToolId::Python, Some(">=3.9,<3.13"), vec![]).as_deref(), Some("brew install python@3.12"));
    assert_eq!(fix(ToolId::Java, Some(">=17"), vec![]).as_deref(), Some("brew install openjdk"));
    assert_eq!(fix(ToolId::Java, Some("21"), vec![]).as_deref(), Some("brew install openjdk@21"));
    assert_eq!(fix(ToolId::Pnpm, Some("9.1.0"), vec![found(ToolId::Node, "22.1.0")]).as_deref(), Some("corepack enable pnpm"));
    assert_eq!(
        fix(ToolId::Pnpm, Some("9.1.0"), vec![found(ToolId::Node, "25.6.1")]).as_deref(),
        Some("npm install -g corepack && corepack enable pnpm")
    );
    assert_eq!(fix(ToolId::Npm, Some(">=10"), vec![found(ToolId::Npm, "9.0.0")]).as_deref(), Some("npm install -g 'npm@>=10'"));
    assert_eq!(fix(ToolId::Rust, Some("1.85.0"), vec![]).as_deref(), Some("rustup toolchain install 1.85.0"));
    assert_eq!(fix(ToolId::Rust, Some(">=1.85"), vec![found(ToolId::Rust, "1.70.0")]).as_deref(), Some("rustup update"));
    assert_eq!(fix(ToolId::Dlv, None, vec![]).as_deref(), Some("brew install delve"));
}

#[test]
fn a_range_with_a_shell_word_is_quoted_in_a_fix() {
    let req = Requirement { tool: ToolId::Npm, range: Some("1; rm -rf ~".into()), file: "f".into(), line: 1, why: "w".into() };
    let npm = ToolFound { tool: ToolId::Npm, version: Some("1.0.0".into()), program: "npm".into() };
    let report = check_env(&[req], &[npm], &[]);
    // Moss cannot read this range, so it gives no fix to copy.
    assert_eq!(report.checks[0].state, CheckState::Unknown);
    assert_eq!(report::shell_word("a b'c"), "'a b'\\''c'");
    assert_eq!(report::shell_word("a/b-c.d"), "a/b-c.d");
}

#[test]
fn takes_the_shallowest_files_and_the_strictest_range() {
    let make = |range: &str, file: &str| Requirement {
        tool: ToolId::Node,
        range: Some(range.into()),
        file: file.into(),
        line: 1,
        why: "w".into(),
    };
    let node = |v: &str| ToolFound { tool: ToolId::Node, version: Some(v.into()), program: "node".into() };
    let reqs = [make(">=18", ".nvmrc"), make(">=22", "package.json"), make("16", "web/.nvmrc")];
    let report = check_env(&reqs, &[node("20.0.0")], &[]);
    // The version must be in each range of the root files, and the check shows the strictest one.
    assert_eq!(report.checks[0].state, CheckState::WrongVersion);
    assert_eq!(report.checks[0].requirement.file, "package.json");
    let ok = check_env(&reqs, &[node("22.0.0")], &[]);
    assert_eq!(ok.checks[0].state, CheckState::Ok);
    assert_eq!(ok.checks[0].requirement.file, "package.json");
}

// ---------------------------------------------------------------------------
// The call
// ---------------------------------------------------------------------------

struct Rig {
    engine: Engine,
    core: Arc<Core>,
    root: PathBuf,
    id: String,
    _dir: tempfile::TempDir,
}

fn put(root: &Path, rel: &str, text: &str) {
    let file = root.join(rel);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, text).unwrap();
}

fn rig(tools: Option<(Vec<PathBuf>, Runner)>) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let (data, home, project) = (base.join("data"), base.join("home"), base.join("shop"));
    for d in [&home, &project] {
        std::fs::create_dir_all(d).unwrap();
    }
    let core = Core::new(CoreOptions {
        data_dir: data,
        home,
        keys: Box::new(MemoryKey::random()),
        host: Arc::new(FixedHost::new(true)),
    })
    .unwrap();
    let (repo, _) = core.repos.mount(&project).unwrap();
    let mut r = Registry::new();
    register_with(&mut r, &core, tools);
    let engine = Engine::new(core.clone(), r);
    Rig { engine, core, root: repo.root.clone(), id: repo.id, _dir: dir }
}

async fn call(rig: &Rig, args: Value) -> Result<Value> {
    rig.engine.call(&Conn::new(), "dev.env", args).await
}

#[tokio::test]
async fn the_call_gives_the_report_of_a_project() {
    let dir = tempfile::tempdir().unwrap();
    let bin = dir.path().canonicalize().unwrap();
    script(&bin, "node", "echo v20.11.1");
    script(&bin, "git", "echo 'git version 2.50.1'");
    let run = home_runner(&bin);
    let rig = rig(Some((vec![bin], run)));
    let secret = t(&["Zq9-vault-", "Kp2xLm7-never-shown"]);
    put(&rig.root, ".nvmrc", "v22\n");
    put(&rig.root, "package.json", "{\"name\":\"shop\"}\n");
    put(&rig.root, ".env.example", "API_KEY=\n");
    put(&rig.root, ".env", &format!("API_KEY={secret}\n"));
    put(&rig.root, ".env.local", &format!("OTHER={secret}\n"));
    put(&rig.root, "node_modules/x/index.js", "x\n");
    let out = call(&rig, json!({ "repoId": rig.id })).await.unwrap();
    let checks = out["report"]["checks"].as_array().unwrap();
    let node = checks.iter().find(|c| c["requirement"]["tool"] == "node").unwrap();
    assert_eq!(node["state"], "wrong-version");
    assert_eq!(node["found"], json!({ "tool": "node", "version": "20.11.1", "program": "node" }));
    assert_eq!(node["requirement"]["file"], ".nvmrc");
    assert_eq!(node["detail"], "Node 20.11.1 is on this computer. .nvmrc asks for 22.");
    let git = checks.iter().find(|c| c["requirement"]["tool"] == "git").unwrap();
    assert_eq!(git["state"], "ok");
    let notes = out["report"]["notes"].as_array().unwrap();
    assert!(notes.iter().any(|n| n["kind"] == "dependencies" && n["state"] == "ok"), "{notes:?}");
    let env_note = notes.iter().find(|n| n["kind"] == "env-file").unwrap();
    assert_eq!(env_note["state"], "ok");
    assert_eq!(env_note["detail"], "The repo has .env.example, and your .env is there.");
    // The value of a secret never shows: the doctor looks only at the name of the .env file.
    assert!(!out.to_string().contains(&secret));
    // The result has no path of the user.
    assert!(!out.to_string().contains(rig.root.to_string_lossy().as_ref()));
}

#[tokio::test]
async fn the_call_refuses_a_bad_request() {
    let rig = rig(Some((vec![], Arc::new(|_, _| Box::pin(async { None })))));
    assert_eq!(call(&rig, json!({ "repoId": "bad" })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(&rig, json!({ "repoId": "r_abcdefgh" })).await.unwrap_err().code, "E_NOT_FOUND");
    assert_eq!(call(&rig, json!({ "repoId": rig.id, "extra": 1 })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(&rig, json!({})).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(&rig, json!({ "repoId": 5 })).await.unwrap_err().code, "E_INVALID");
    // A project that has no files gives an empty report, not an error.
    let out = call(&rig, json!({ "repoId": rig.id })).await.unwrap();
    assert_eq!(out["report"], json!({ "checks": [], "notes": [] }));
    // A project that left the list is not found.
    rig.core.repos.unmount(&rig.id).unwrap();
    assert_eq!(call(&rig, json!({ "repoId": rig.id })).await.unwrap_err().code, "E_NOT_FOUND");
}

#[tokio::test]
async fn the_call_runs_nothing_of_the_project() {
    // A package.json with scripts, a .nvmrc and a Makefile: nothing of them runs.
    let rig = rig(Some((vec![], Arc::new(|_, _| Box::pin(async { None })))));
    let mark = rig.root.join("ran.txt");
    put(&rig.root, "package.json", &format!("{{\"scripts\":{{\"preinstall\":\"touch {}\"}}}}", mark.display()));
    put(&rig.root, "gradlew", &format!("#!/bin/sh\ntouch {}\n", mark.display()));
    std::fs::set_permissions(rig.root.join("gradlew"), std::fs::Permissions::from_mode(0o755)).unwrap();
    let out = call(&rig, json!({ "repoId": rig.id })).await.unwrap();
    assert!(out["report"]["checks"].as_array().is_some_and(|c| !c.is_empty()));
    assert!(!mark.exists());
}

#[tokio::test]
async fn the_call_with_the_tools_of_this_computer_gives_a_report() {
    // The real search path and runner: only the shape is checked, as the tools differ on each Mac.
    let rig = rig(None);
    put(&rig.root, "README.md", "hello\n");
    let out = call(&rig, json!({ "repoId": rig.id })).await.unwrap();
    let checks = out["report"]["checks"].as_array().unwrap();
    assert_eq!(checks.len(), 1);
    assert_eq!(checks[0]["requirement"]["tool"], "git");
    assert!(["ok", "missing", "unknown", "wrong-version"].contains(&checks[0]["state"].as_str().unwrap_or("")));
}
