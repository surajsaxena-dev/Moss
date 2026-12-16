//! The reach of a change (`dev.impact`): the test files that the changed files of git reach through the
//! imports of the file graph. Nothing runs: no test, no code of the project.
//!
//! - An edge from A to B means "A imports B". The walk goes backward, from each changed file to the
//!   files that import it, then to the files that import those, and so on.
//! - Go: the files of a folder are one package. A test file of the folder reaches each file of the
//!   package, and a file that imports one file of the package reaches them all.
//! - Java and Kotlin: src/main/java/x/Foo.java reaches src/test/java/x/FooTest.java and FooTests.java
//!   when they exist.
//! - For each test, "why" is one shortest path of imports, from a changed file to the test.

use crate::graph::{FileGraph, MAX_GRAPH_FILES, graph_of_project_until};
use crate::util::repo_of;
use enigma_core::{Core, Ctx, EngineError, Registry, Result};
use enigma_git::Git;
use regex::Regex;
use serde::{Deserialize, Serialize};
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock};
use std::time::{Duration, Instant};

/// The reach of a change, as the screens read it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Impact {
    /// The changed files (from git: staged, changed and new).
    pub changed: Vec<String>,
    /// The test files that a changed file reaches, through the imports, in path order.
    pub tests: Vec<String>,
    /// For each test file: one path of imports from a changed file, for "Why this test?".
    pub why: BTreeMap<String, Vec<String>>,
    /// All test files of the graph.
    pub total: usize,
}

/// Folders that hold data or mocks for tests, not tests.
const NOT_TESTS: &[&str] = &["node_modules", "fixtures", "__fixtures__", "__mocks__", "__snapshots__", "testdata"];

fn re(cell: &'static LazyLock<Regex>) -> &'static Regex {
    cell
}

static JS_CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.[cm]?[jt]sx?$").expect("a fixed pattern"));
static JS_TYPES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.d\.[cm]?ts$").expect("a fixed pattern"));
static JS_TEST_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.(?:test|spec)\.").expect("a fixed pattern"));
static JVM_CODE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\.(?:java|kt)$").expect("a fixed pattern"));
static JVM_TEST_END: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:Test|Tests|TestCase|IT)$").expect("a fixed pattern"));
static PAIRED: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^(.*/)?src/main/(java|kotlin)/(.+)\.(java|kt)$").expect("a fixed pattern"));

/// True for a test file of JavaScript or TypeScript, Python, Go, Java or Kotlin.
pub fn is_test_file(path: &str) -> bool {
    let mut parts: Vec<&str> = path.split('/').collect();
    let name = parts.pop().unwrap_or("");
    if parts.iter().any(|p| NOT_TESTS.contains(p)) {
        return false;
    }
    if re(&JS_CODE).is_match(name) {
        if re(&JS_TYPES).is_match(name) {
            return false;
        }
        return re(&JS_TEST_NAME).is_match(name) || parts.iter().any(|p| matches!(*p, "__tests__" | "test" | "tests"));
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
    if re(&JVM_CODE).is_match(name) {
        let under_src_test = parts.iter().enumerate().any(|(i, p)| *p == "src" && parts.get(i + 1) == Some(&"test"));
        let base = re(&JVM_CODE).replace(name, "");
        return under_src_test && (base.starts_with("Test") || re(&JVM_TEST_END).is_match(&base));
    }
    false
}

fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

/// The test files that pair with a main file of Java or Kotlin: Foo.java gives FooTest.java and FooTests.java.
fn paired_tests(path: &str) -> Vec<String> {
    let Some(c) = re(&PAIRED).captures(path) else { return Vec::new() };
    let (Some(kind), Some(rest), Some(ext)) = (c.get(2), c.get(3), c.get(4)) else { return Vec::new() };
    let base = format!("{}src/test/{}/{}", c.get(1).map_or("", |m| m.as_str()), kind.as_str(), rest.as_str());
    vec![format!("{base}Test.{}", ext.as_str()), format!("{base}Tests.{}", ext.as_str())]
}

/// The test files that a change reaches. A changed test file is in the result too, with the path
/// [itself]. `total` is the number of test files of the graph. The tests are in path order.
pub fn impacted_tests(graph: &FileGraph, changed: &[String]) -> Impact {
    let nodes: Vec<&str> = graph.nodes.iter().map(|n| n.path.as_str()).collect();
    let edges: Vec<(&str, &str)> = graph.edges.iter().map(|e| (e.from.as_str(), e.to.as_str())).collect();
    impacted_tests_in(&nodes, &edges, changed)
}

/// `impacted_tests` for a graph that is a list of file paths and a list of (importer, imported) pairs.
pub fn impacted_tests_in(node_paths: &[&str], edges: &[(&str, &str)], changed: &[String]) -> Impact {
    let nodes: HashSet<&str> = node_paths.iter().copied().collect();
    let mut importers: HashMap<&str, Vec<&str>> = HashMap::new();
    for (from, to) in edges {
        if from != to {
            importers.entry(to).or_default().push(from);
        }
    }

    // Go: the files and the test files of each package (folder).
    let mut go_files: HashMap<&str, Vec<&str>> = HashMap::new();
    let mut go_tests: HashMap<&str, Vec<&str>> = HashMap::new();
    for path in &nodes {
        if !path.ends_with(".go") || path.split('/').any(|p| p == "testdata") {
            continue;
        }
        let map = if path.ends_with("_test.go") { &mut go_tests } else { &mut go_files };
        map.entry(dir_of(path)).or_default().push(path);
    }
    // The files that import a file of a Go package, for each package.
    let package_importers: RefCell<HashMap<String, Vec<String>>> = RefCell::new(HashMap::new());
    let importers_of_package = |dir: &str| -> Vec<String> {
        package_importers
            .borrow_mut()
            .entry(dir.to_owned())
            .or_insert_with(|| {
                let files = go_files.get(dir).map(Vec::as_slice).unwrap_or(&[]);
                files.iter().flat_map(|f| importers.get(f).into_iter().flatten()).map(|s| (*s).to_owned()).collect()
            })
            .clone()
    };

    let dependents = |file: &str| -> Vec<String> {
        let mut out: BTreeSet<String> = importers.get(file).into_iter().flatten().map(|s| (*s).to_owned()).collect();
        if file.ends_with(".go") && !file.ends_with("_test.go") {
            let dir = dir_of(file);
            out.extend(go_tests.get(dir).into_iter().flatten().map(|s| (*s).to_owned()));
            out.extend(importers_of_package(dir));
        }
        for test in paired_tests(file) {
            if nodes.contains(test.as_str()) {
                out.insert(test);
            }
        }
        out.remove(file);
        out.into_iter().collect()
    };

    // A walk in breadth order from all changed files at once gives the shortest paths.
    let sources: Vec<String> = changed.iter().cloned().collect::<BTreeSet<_>>().into_iter().collect();
    let mut parent: HashMap<String, Option<String>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    let mut queue: VecDeque<String> = VecDeque::new();
    for s in &sources {
        parent.insert(s.clone(), None);
        order.push(s.clone());
        queue.push_back(s.clone());
    }
    while let Some(file) = queue.pop_front() {
        for next in dependents(&file) {
            if parent.contains_key(&next) {
                continue;
            }
            parent.insert(next.clone(), Some(file.clone()));
            order.push(next.clone());
            queue.push_back(next);
        }
    }

    let tests: Vec<String> = order.iter().filter(|p| is_test_file(p)).cloned().collect::<BTreeSet<_>>().into_iter().collect();
    let mut why = BTreeMap::new();
    for test in &tests {
        let mut path = Vec::new();
        let mut at = Some(test.clone());
        while let Some(cur) = at {
            at = parent.get(&cur).cloned().flatten();
            path.push(cur);
            if path.len() > parent.len() + 1 {
                break;
            }
        }
        path.reverse();
        why.insert(test.clone(), path);
    }
    let total = nodes.iter().filter(|p| is_test_file(p)).count();
    Impact { changed: sources, tests, why, total }
}

/// The paths that git says changed: staged, changed and new, with the old path of a rename. A file that
/// is only deleted in the work tree, with an unchanged index, does not count (`changedPaths` of Rumi).
/// Each entry is (path, old path, index state, work-tree state).
pub fn changed_paths<'a>(entries: impl IntoIterator<Item = (&'a str, Option<&'a str>, &'a str, &'a str)>) -> Vec<String> {
    let mut out = BTreeSet::new();
    for (path, orig, index, work) in entries {
        if work == "D" && index == "." {
            continue;
        }
        out.insert(path.to_owned());
        if let Some(o) = orig.filter(|o| !o.is_empty()) {
            out.insert(o.to_owned());
        }
    }
    out.into_iter().collect()
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Args {
    repo_id: String,
}

/// Turns the flag on when it is dropped: the graph then stops reading.
struct StopOnDrop(Arc<AtomicBool>);

impl Drop for StopOnDrop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// The most entries of the git status that count.
const MAX_STATUS: usize = 5000;
/// The time limit of the call.
const LIMIT: Duration = Duration::from_secs(90);

/// Register `dev.impact`. Reading needs no consent.
pub fn register(r: &mut Registry, core: &Arc<Core>) {
    let git = Git::new(core);
    r.add("dev.impact", move |ctx: Ctx, a: Args| {
        let git = git.clone();
        async move {
            let repo = repo_of(&ctx.core, &a.repo_id)?;
            let stop = StopOnDrop(Arc::new(AtomicBool::new(false)));
            let work = async {
                let deadline = Instant::now() + LIMIT;
                let (root, flag) = (repo.root.clone(), stop.0.clone());
                let graph = tokio::task::spawn_blocking(move || graph_of_project_until(&root, MAX_GRAPH_FILES, Some(deadline), Some(flag)));
                let status = git.status(&repo.root, MAX_STATUS, false).await?;
                let changed = changed_paths(status.entries.iter().map(|e| (e.path.as_str(), e.orig.as_deref(), e.index.as_str(), e.work.as_str())));
                let graph = graph.await.map_err(|_| EngineError::internal("The file graph stopped."))?;
                Ok::<_, EngineError>(impacted_tests(&graph, &changed))
            };
            let impact: Result<Impact> = match tokio::time::timeout(LIMIT, work).await {
                Ok(done) => done,
                Err(_) => Err(EngineError::timeout("The reach of the change took too long.")),
            };
            Ok(serde_json::json!({ "impact": impact? }))
        }
    });
}

#[cfg(test)]
mod tests;
