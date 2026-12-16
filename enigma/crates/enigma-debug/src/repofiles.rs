//! The files of a project, for the targets of the debugger and the test runners. Nothing here
//! runs a program of the project.
//!
//! - `list_files` walks the project (never through a link, never into a tool folder).
//! - `is_test_file` and `detect_runners` read small manifest files (package.json, the config
//!   files of vitest and Jest, pyproject.toml, pytest.ini, go.mod, the build files of Gradle and
//!   Maven) to say which runner runs which test files.

use serde::Serialize;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::Path;

/// Folders that hold tools or downloads, not the code of a project.
pub const SKIP_DIRS: &[&str] = &[
    "node_modules",
    "dist",
    "build",
    ".next",
    ".turbo",
    "target",
    "vendor",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    "coverage",
    ".hg",
    ".svn",
    ".gradle",
    ".mypy_cache",
    ".pytest_cache",
    ".tox",
    ".terraform",
    ".git",
    ".idea",
];

/// The files of a project, as paths with "/", at most `max`. Sorted. It follows no link.
pub fn list_files(root: &Path, max: usize) -> Vec<String> {
    let mut out = Vec::new();
    let mut stack = vec![(root.to_path_buf(), String::new())];
    while let Some((dir, rel)) = stack.pop() {
        let Ok(rd) = std::fs::read_dir(&dir) else { continue };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name().to_string_lossy().into_owned();
            let Ok(ft) = e.file_type() else { continue };
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            if ft.is_dir() {
                if !SKIP_DIRS.contains(&name.as_str()) {
                    stack.push((e.path(), path));
                }
            } else if ft.is_file() {
                out.push(path);
                if out.len() >= max {
                    out.sort();
                    return out;
                }
            }
        }
    }
    out.sort();
    out
}

/// A text file of at most `limit` bytes, or None.
pub fn read_small(root: &Path, rel: &str, limit: u64) -> Option<String> {
    let abs = root.join(rel);
    let meta = std::fs::symlink_metadata(&abs).ok()?;
    if !meta.is_file() || meta.len() > limit {
        return None;
    }
    String::from_utf8(std::fs::read(abs).ok()?).ok()
}

pub fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub fn base_of(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}

pub fn at(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

fn is_word(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// True when `text` has `word` standing alone (a regular expression `\bword\b`).
pub fn has_word(text: &str, word: &str) -> bool {
    text.match_indices(word).any(|(i, _)| {
        let before = text[..i].chars().next_back();
        let after = text[i + word.len()..].chars().next();
        !before.is_some_and(is_word) && !after.is_some_and(is_word)
    })
}

// ---------------------------------------------------------------------------------------------
// Test files

const NOT_TESTS: &[&str] = &["node_modules", "fixtures", "__fixtures__", "__mocks__", "__snapshots__", "testdata"];

fn is_js_code(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else { return false };
    let ext = ext.strip_prefix(['c', 'm']).unwrap_or(ext);
    matches!(ext, "js" | "ts" | "jsx" | "tsx")
}

fn is_jvm_code(name: &str) -> bool {
    name.ends_with(".java") || name.ends_with(".kt")
}

/// True for a test file of JavaScript or TypeScript, Python, Go, Java or Kotlin.
pub fn is_test_file(path: &str) -> bool {
    let mut parts: Vec<&str> = path.split('/').collect();
    let name = parts.pop().unwrap_or("");
    if parts.iter().any(|p| NOT_TESTS.contains(p)) {
        return false;
    }
    if is_js_code(name) {
        if name.contains(".d.") && (name.ends_with(".d.ts") || name.ends_with(".d.mts") || name.ends_with(".d.cts")) {
            return false;
        }
        return name.contains(".test.")
            || name.contains(".spec.")
            || parts.iter().any(|p| *p == "__tests__" || *p == "test" || *p == "tests");
    }
    if name.ends_with(".py") {
        if name == "conftest.py" || name == "__init__.py" {
            return false;
        }
        return name.starts_with("test_") || name.ends_with("_test.py") || parts.contains(&"tests");
    }
    if name.ends_with(".go") {
        return name.ends_with("_test.go");
    }
    if is_jvm_code(name) {
        let under_src_test = parts.windows(2).any(|w| w[0] == "src" && w[1] == "test");
        let base = name.trim_end_matches(".java").trim_end_matches(".kt");
        let tail = ["Test", "Tests", "TestCase", "IT"].iter().any(|s| base.ends_with(s));
        return under_src_test && (base.starts_with("Test") || tail);
    }
    false
}

// ---------------------------------------------------------------------------------------------
// Test runners

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
pub enum Runner {
    #[serde(rename = "vitest")]
    Vitest,
    #[serde(rename = "jest")]
    Jest,
    #[serde(rename = "node-test")]
    NodeTest,
    #[serde(rename = "pytest")]
    Pytest,
    #[serde(rename = "go-test")]
    GoTest,
    #[serde(rename = "gradle")]
    Gradle,
    #[serde(rename = "maven")]
    Maven,
}

impl Runner {
    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "vitest" => Self::Vitest,
            "jest" => Self::Jest,
            "node-test" => Self::NodeTest,
            "pytest" => Self::Pytest,
            "go-test" => Self::GoTest,
            "gradle" => Self::Gradle,
            "maven" => Self::Maven,
            _ => return None,
        })
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Vitest => "vitest",
            Self::Jest => "jest",
            Self::NodeTest => "node-test",
            Self::Pytest => "pytest",
            Self::GoTest => "go-test",
            Self::Gradle => "gradle",
            Self::Maven => "maven",
        }
    }

    fn runs(self, path: &str) -> bool {
        let name = base_of(path);
        match self {
            Self::Vitest | Self::Jest | Self::NodeTest => is_js_code(name),
            Self::Pytest => name.ends_with(".py"),
            Self::GoTest => name.ends_with(".go"),
            Self::Gradle | Self::Maven => [".java", ".kt", ".groovy", ".scala"].iter().any(|e| name.ends_with(e)),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum PackageManager {
    Pnpm,
    Npm,
    Yarn,
    Bun,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedRunner {
    pub runner: Runner,
    /// The folder of the project, relative to the repo ("" for the root).
    pub dir: String,
    /// Gradle and Maven: true when the folder has the wrapper script (gradlew or mvnw).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wrapper: Option<bool>,
    /// vitest and Jest: the package manager, from the lock file of the folder or of the root.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub package_manager: Option<PackageManager>,
}

/// The folders of a monorepo that hold packages one more level down.
const CONTAINERS: &[&str] = &["packages", "apps", "services", "libs", "modules"];
const RUNNER_SKIP: &[&str] = &["node_modules", "dist", "build", "target", "out", "vendor", "venv", "coverage"];

fn workspace_patterns(yaml: Option<&str>, pkg: &Value) -> Vec<String> {
    let mut out = Vec::new();
    let mut in_list = false;
    for line in yaml.unwrap_or("").lines() {
        if line.starts_with("packages") && line["packages".len()..].trim_start().starts_with(':') {
            in_list = true;
            continue;
        }
        if !in_list {
            continue;
        }
        let t = line.trim_start();
        if line.starts_with(char::is_whitespace) && t.starts_with('-') {
            let v = t[1..].trim().trim_matches(['\'', '"']);
            let v = v.split('#').next().unwrap_or("").trim().trim_matches(['\'', '"']);
            if !v.is_empty() {
                out.push(v.to_owned());
            }
        } else if line.starts_with(|c: char| !c.is_whitespace()) {
            in_list = false;
        }
    }
    let ws = pkg.get("workspaces");
    let list = match ws {
        Some(Value::Array(a)) => Some(a),
        Some(Value::Object(o)) => o.get("packages").and_then(Value::as_array),
        _ => None,
    };
    for w in list.into_iter().flatten().filter_map(Value::as_str) {
        out.push(w.to_owned());
    }
    out.into_iter()
        .filter(|p| !p.starts_with('!'))
        .map(|p| p.trim_start_matches("./").trim_end_matches('/').to_owned())
        .collect()
}

fn in_workspace(dir: &str, patterns: &[String]) -> bool {
    patterns.iter().any(|p| {
        let base = p.strip_suffix("/**").or_else(|| p.strip_suffix("/*")).unwrap_or(p);
        if base.contains('*') {
            return false;
        }
        if base == p { dir == p } else { dir_of(dir) == base }
    })
}

fn is_vitest_config(n: &str) -> bool {
    let Some(rest) = n.strip_prefix("vitest.") else { return false };
    let Some((kind, ext)) = rest.split_once('.') else { return false };
    matches!(kind, "config" | "workspace") && is_config_ext(ext)
}

fn is_config_ext(ext: &str) -> bool {
    let e = ext.strip_prefix(['c', 'm']).unwrap_or(ext);
    matches!(e, "js" | "ts")
}

fn is_jest_config(n: &str) -> bool {
    let Some(ext) = n.strip_prefix("jest.config.") else { return false };
    is_config_ext(ext) || ext == "json"
}

fn is_requirements(n: &str) -> bool {
    let simple = n.ends_with(".txt") && n.contains("requirements") && !n.contains('/') && n.chars().all(|c| is_word(c) || c == '.' || c == '-');
    let dir = n.strip_prefix("requirements/").is_some_and(|r| r.ends_with(".txt") && !r.contains('/') && r.chars().all(|c| is_word(c) || c == '.' || c == '-'));
    simple || dir
}

/// A line of `text` that starts (after spaces) with `head`.
fn has_line_starting(text: &str, head: &str) -> bool {
    text.lines().any(|l| l.trim_start().starts_with(head))
}

fn script_runs_node_test(script: &str) -> bool {
    script.match_indices("node").any(|(i, _)| {
        let before = script[..i].chars().next_back();
        let after = &script[i + 4..];
        if before.is_some_and(is_word) || after.chars().next().is_some_and(is_word) {
            return false;
        }
        let span = after.split(['&', '|', ';']).next().unwrap_or("");
        span.match_indices("--test").any(|(j, _)| {
            span[..j].chars().next_back().is_some_and(char::is_whitespace) && !span[j + 6..].chars().next().is_some_and(is_word)
        })
    })
}

/// The `[A-Za-z0-9_.-]` word that a line of requirements starts with, as `pytest`.
fn requirement_is_pytest(text: &str) -> bool {
    text.lines().any(|l| {
        let t = l.trim_start();
        t.starts_with("pytest") && !t["pytest".len()..].chars().next().is_some_and(is_word)
    })
}

/// The directories of Gradle and Maven builds: a root has a settings file, or a build file with
/// no settings file above it. A Maven root is a folder with a pom.xml and no pom.xml above it.
pub fn build_roots(paths: &[String]) -> Vec<(String, Runner)> {
    fn ignored(dir: &str) -> bool {
        !dir.is_empty()
            && dir.split('/').any(|s| matches!(s, "node_modules" | "buildSrc" | "build" | "target" | "out") || s.starts_with('.'))
    }
    fn ancestors(dir: &str) -> Vec<String> {
        if dir.is_empty() {
            return Vec::new();
        }
        let mut out = vec![String::new()];
        let mut at = String::new();
        let parts: Vec<&str> = dir.split('/').collect();
        for p in &parts[..parts.len() - 1] {
            at = if at.is_empty() { (*p).to_owned() } else { format!("{at}/{p}") };
            out.push(at.clone());
        }
        out
    }
    let (mut settings, mut gradle, mut maven) = (BTreeSet::new(), BTreeSet::new(), BTreeSet::new());
    for p in paths {
        let dir = dir_of(p);
        if ignored(dir) {
            continue;
        }
        match base_of(p) {
            "settings.gradle" | "settings.gradle.kts" => {
                settings.insert(dir.to_owned());
            }
            "build.gradle" | "build.gradle.kts" => {
                gradle.insert(dir.to_owned());
            }
            "pom.xml" => {
                maven.insert(dir.to_owned());
            }
            _ => {}
        }
    }
    let under = |dir: &str, set: &BTreeSet<String>| ancestors(dir).iter().any(|a| set.contains(a));
    let mut roots: BTreeMap<String, Runner> = BTreeMap::new();
    for d in &settings {
        roots.insert(d.clone(), Runner::Gradle);
    }
    for d in &gradle {
        if !settings.contains(d) && !under(d, &settings) {
            roots.insert(d.clone(), Runner::Gradle);
        }
    }
    for d in &maven {
        if !roots.contains_key(d) && !under(d, &maven) {
            roots.insert(d.clone(), Runner::Maven);
        }
    }
    roots.into_iter().collect()
}

/// The test runners of a repo: vitest and Jest (a dependency, a config file or the test script),
/// node --test (the test script), pytest (pytest.ini, conftest.py, [tool.pytest] or a dependency
/// on pytest), go test (go.mod), Gradle and Maven (the build roots). A runner is in the root, in
/// a folder one level down, or in a package folder of a monorepo.
pub fn detect_runners(read: &dyn Fn(&str) -> Option<String>, paths: &[String]) -> Vec<DetectedRunner> {
    let files: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let cache: std::cell::RefCell<HashMap<String, Option<String>>> = Default::default();
    let text = |dir: &str, name: &str| -> Option<String> {
        let path = at(dir, name);
        if !files.contains(path.as_str()) {
            return None;
        }
        cache.borrow_mut().entry(path.clone()).or_insert_with(|| read(&path)).clone()
    };
    let parse_json = |t: Option<String>| -> Value { t.and_then(|t| serde_json::from_str(&t).ok()).unwrap_or(Value::Null) };
    let patterns = workspace_patterns(text("", "pnpm-workspace.yaml").as_deref(), &parse_json(text("", "package.json")));
    let candidate = |dir: &str| -> bool {
        if dir.is_empty() {
            return true;
        }
        let parts: Vec<&str> = dir.split('/').collect();
        if parts.iter().any(|p| RUNNER_SKIP.contains(p) || p.starts_with('.')) {
            return false;
        }
        if parts.len() == 1 {
            return true;
        }
        (parts.len() == 2 && CONTAINERS.contains(&parts[0])) || in_workspace(dir, &patterns)
    };

    // The files of each candidate folder, by name.
    let mut names: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    let mut note = |dir: &str, name: &str| {
        if candidate(dir) {
            names.entry(dir.to_owned()).or_default().insert(name.to_owned());
        }
    };
    for p in paths {
        let dir = dir_of(p);
        let name = base_of(p);
        note(dir, name);
        if dir.is_empty() {
            continue;
        }
        let sub = base_of(dir);
        if sub == "requirements" || ((sub == "tests" || sub == "test") && name == "conftest.py") {
            note(dir_of(dir), &format!("{sub}/{name}"));
        }
    }

    let lock_of = |dir: &str| -> Option<PackageManager> {
        if files.contains(at(dir, "pnpm-lock.yaml").as_str()) {
            Some(PackageManager::Pnpm)
        } else if files.contains(at(dir, "yarn.lock").as_str()) {
            Some(PackageManager::Yarn)
        } else if files.contains(at(dir, "bun.lock").as_str()) || files.contains(at(dir, "bun.lockb").as_str()) {
            Some(PackageManager::Bun)
        } else if files.contains(at(dir, "package-lock.json").as_str()) {
            Some(PackageManager::Npm)
        } else {
            None
        }
    };
    let declared = |dir: &str| -> Option<PackageManager> {
        let pkg = parse_json(text(dir, "package.json"));
        let pm = pkg.get("packageManager")?.as_str()?;
        let name = pm.split('@').next()?;
        if !pm.contains('@') {
            return None;
        }
        match name {
            "pnpm" => Some(PackageManager::Pnpm),
            "yarn" => Some(PackageManager::Yarn),
            "bun" => Some(PackageManager::Bun),
            "npm" => Some(PackageManager::Npm),
            _ => None,
        }
    };

    let mut out: Vec<DetectedRunner> = Vec::new();
    let plain = |runner: Runner, dir: &str| DetectedRunner { runner, dir: dir.to_owned(), wrapper: None, package_manager: None };
    for (dir, set) in &names {
        let any = |f: &dyn Fn(&str) -> bool| set.iter().any(|n| f(n));
        if set.contains("package.json") || any(&is_vitest_config) || any(&is_jest_config) {
            let pkg = parse_json(text(dir, "package.json"));
            let has_dep = |name: &str| ["dependencies", "devDependencies"].iter().any(|k| pkg.get(k).and_then(Value::as_object).is_some_and(|o| o.contains_key(name)));
            let script = pkg.get("scripts").and_then(|s| s.get("test")).and_then(Value::as_str).unwrap_or("").to_owned();
            let pm = lock_of(dir).or_else(|| lock_of("")).or_else(|| declared(dir)).or_else(|| declared("")).unwrap_or(PackageManager::Npm);
            if has_dep("vitest") || any(&is_vitest_config) || has_word(&script, "vitest") {
                out.push(DetectedRunner { runner: Runner::Vitest, dir: dir.clone(), wrapper: None, package_manager: Some(pm) });
            }
            if has_dep("jest") || pkg.get("jest").is_some() || any(&is_jest_config) || has_word(&script, "jest") {
                out.push(DetectedRunner { runner: Runner::Jest, dir: dir.clone(), wrapper: None, package_manager: Some(pm) });
            }
            if script_runs_node_test(&script) {
                out.push(plain(Runner::NodeTest, dir));
            }
        }
        let pyproject = text(dir, "pyproject.toml").unwrap_or_default();
        let requirements: Vec<String> = set.iter().filter(|n| is_requirements(n)).take(10).map(|n| text(dir, n).unwrap_or_default()).collect();
        if set.contains("pytest.ini")
            || set.contains("conftest.py")
            || set.contains("tests/conftest.py")
            || set.contains("test/conftest.py")
            || has_word(&pyproject, "pytest")
            || has_line_starting(&text(dir, "setup.cfg").unwrap_or_default(), "[tool:pytest]")
            || has_line_starting(&text(dir, "tox.ini").unwrap_or_default(), "[pytest]")
            || requirements.iter().any(|r| requirement_is_pytest(r))
        {
            out.push(plain(Runner::Pytest, dir));
        }
        if set.contains("go.mod") {
            out.push(plain(Runner::GoTest, dir));
        }
    }
    for (dir, build) in build_roots(paths) {
        if !candidate(&dir) {
            continue;
        }
        let wrapper = files.contains(at(&dir, if build == Runner::Gradle { "gradlew" } else { "mvnw" }).as_str());
        out.push(DetectedRunner { runner: build, dir, wrapper: Some(wrapper), package_manager: None });
    }
    out.sort_by(|a, b| a.dir.cmp(&b.dir).then(a.runner.cmp(&b.runner)));
    out
}

#[derive(Debug, Clone, Serialize)]
pub struct TestGroup {
    #[serde(flatten)]
    pub runner: DetectedRunner,
    pub tests: Vec<String>,
}

/// Give each test file to a runner: the runner with the deepest folder that holds the file and
/// that runs its kind of file. A file that no runner runs is left out. The groups keep the order
/// of the runners.
pub fn group_tests(runners: &[DetectedRunner], tests: &[String]) -> Vec<TestGroup> {
    let mut order: Vec<&DetectedRunner> = runners.iter().collect();
    order.sort_by(|a, b| b.dir.len().cmp(&a.dir.len()).then(a.runner.cmp(&b.runner)));
    let mut groups: HashMap<&DetectedRunner, Vec<String>> = HashMap::new();
    let unique: BTreeSet<&String> = tests.iter().collect();
    for t in unique {
        let found = order.iter().find(|x| (x.dir.is_empty() || t.starts_with(&format!("{}/", x.dir))) && x.runner.runs(t));
        if let Some(r) = found {
            groups.entry(r).or_default().push(t.clone());
        }
    }
    runners
        .iter()
        .filter_map(|r| groups.remove(r).map(|tests| TestGroup { runner: r.clone(), tests }))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read_from(files: &[(&str, &str)]) -> impl Fn(&str) -> Option<String> {
        let m: HashMap<String, String> = files.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect();
        move |p: &str| m.get(p).cloned()
    }

    fn paths(files: &[(&str, &str)]) -> Vec<String> {
        files.iter().map(|(p, _)| (*p).to_owned()).collect()
    }

    #[test]
    fn test_files() {
        for yes in ["src/a.test.ts", "tests/b.py", "x/test_c.py", "y/c_test.py", "pkg/d_test.go", "src/test/java/com/A_B/CartTest.java", "app/src/test/kotlin/FooTests.kt", "__tests__/e.js"] {
            assert!(is_test_file(yes), "{yes}");
        }
        for no in ["src/a.ts", "conftest.py", "tests/__init__.py", "pkg/d.go", "src/main/java/CartTest.java", "tests/fixtures/x.py", "types/a.d.ts", "src/test/java/Helper.java"] {
            assert!(!is_test_file(no), "{no}");
        }
    }

    #[test]
    fn detects_runners() {
        let files = [
            ("package.json", r#"{"scripts":{"test":"vitest run"},"devDependencies":{"vitest":"1"}}"#),
            ("pnpm-lock.yaml", ""),
            ("api/package.json", r#"{"scripts":{"test":"node --test tests/"}}"#),
            ("svc/pyproject.toml", "[tool.pytest.ini_options]\n"),
            ("go/go.mod", "module x\n"),
            ("jvm/pom.xml", "<project/>"),
            ("jvm/mvnw", ""),
            ("jvm/core/pom.xml", "<project/>"),
        ];
        let r = detect_runners(&read_from(&files), &paths(&files));
        let got: Vec<(String, &str)> = r.iter().map(|d| (d.dir.clone(), d.runner.as_str())).collect();
        assert_eq!(
            got,
            vec![
                ("".to_owned(), "vitest"),
                ("api".to_owned(), "node-test"),
                ("go".to_owned(), "go-test"),
                ("jvm".to_owned(), "maven"),
                ("svc".to_owned(), "pytest"),
            ]
        );
        assert_eq!(r[0].package_manager, Some(PackageManager::Pnpm));
        assert_eq!(r[3].wrapper, Some(true));
        let groups = group_tests(&r, &["a.test.ts".into(), "api/t.test.js".into(), "svc/test_a.py".into(), "go/a_test.go".into(), "docs/x.md".into()]);
        let g: Vec<(&str, usize)> = groups.iter().map(|g| (g.runner.runner.as_str(), g.tests.len())).collect();
        assert_eq!(g, vec![("vitest", 1), ("node-test", 1), ("go-test", 1), ("pytest", 1)]);
    }

    #[test]
    fn walks_without_tool_folders() {
        let d = tempfile::tempdir().unwrap();
        for f in ["a.js", "src/b.js", "node_modules/x/c.js", ".git/config", "build/out.js"] {
            let p = d.path().join(f);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, "x").unwrap();
        }
        assert_eq!(list_files(d.path(), 100), vec!["a.js", "src/b.js"]);
        assert_eq!(list_files(d.path(), 1).len(), 1);
    }

    #[test]
    fn words() {
        assert!(has_word("run vitest now", "vitest"));
        assert!(!has_word("vitestx", "vitest"));
        assert!(script_runs_node_test("node --test tests/"));
        assert!(script_runs_node_test("NODE_ENV=x node --experimental --test"));
        assert!(!script_runs_node_test("echo node; --test"));
    }
}
