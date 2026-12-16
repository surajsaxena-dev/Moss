use super::*;
use crate::graph::{EdgeKind, FileEdge, FileNode};
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, CoreOptions, Engine, FixedHost};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Command;

#[test]
fn knows_the_test_files_of_each_language() {
    let tests = [
        "src/math.test.ts",
        "src/view.spec.tsx",
        "lib/__tests__/util.js",
        "test/helpers.mjs",
        "tests/e2e/flow.cts",
        "packages/a/test/run.mts",
        "test_calc.py",
        "pkg/calc_test.py",
        "tests/helpers.py",
        "pkg/calc/add_test.go",
        "app/src/test/java/demo/FooTest.java",
        "src/test/java/demo/FooTests.java",
        "src/test/java/demo/FooIT.java",
        "src/test/java/demo/TestFoo.java",
        "src/test/kotlin/demo/BarTest.kt",
    ];
    let others = [
        "src/math.ts",
        "src/latest.ts",
        "test/fixtures/data.js",
        "test/types.d.ts",
        "src/__mocks__/api.ts",
        "docs/test.md",
        "tests/conftest.py",
        "tests/__init__.py",
        "src/calc.py",
        "pkg/contest.py",
        "pkg/calc/add.go",
        "pkg/testdata/case_test.go",
        "src/test/java/demo/Helper.java",
        "src/main/java/demo/FooTest.java",
        "test/java/demo/FooTest.java",
        "",
        "test",
    ];
    for p in tests {
        assert!(is_test_file(p), "{p}");
    }
    for p in others {
        assert!(!is_test_file(p), "{p}");
    }
}

fn fixture() -> FileGraph {
    let nodes = [
        "src/a.ts",
        "src/b.ts",
        "src/c.ts",
        "src/x.ts",
        "src/y.ts",
        "test/b.test.ts",
        "test/c.test.ts",
        "test/cycle.test.ts",
        "test/other.test.ts",
        "pkg/calc/add.go",
        "pkg/calc/sub.go",
        "pkg/calc/add_test.go",
        "cmd/main.go",
        "cmd/main_test.go",
        "other/other_test.go",
        "app/src/main/java/demo/Foo.java",
        "app/src/main/java/demo/Bar.java",
        "app/src/test/java/demo/FooTest.java",
        "app/src/test/java/demo/FooTests.java",
    ];
    let edges = [
        ("src/b.ts", "src/a.ts"),
        ("src/c.ts", "src/b.ts"),
        ("test/b.test.ts", "src/b.ts"),
        ("test/c.test.ts", "src/c.ts"),
        ("src/x.ts", "src/y.ts"),
        ("src/y.ts", "src/x.ts"),
        ("test/cycle.test.ts", "src/y.ts"),
        // The file graph links a Go import to some files of the package, here add.go only.
        ("cmd/main.go", "pkg/calc/add.go"),
        ("app/src/main/java/demo/Bar.java", "app/src/main/java/demo/Foo.java"),
    ];
    FileGraph {
        nodes: nodes.iter().map(|p| FileNode { path: (*p).to_owned(), lang: "x".into(), size: 0 }).collect(),
        edges: edges
            .iter()
            .map(|(f, t)| FileEdge { from: (*f).to_owned(), to: (*t).to_owned(), kind: EdgeKind::Import, line: None, via: None })
            .collect(),
        scanned: nodes.len(),
        truncated: false,
    }
}

fn strings(list: &[&str]) -> Vec<String> {
    list.iter().map(|s| (*s).to_owned()).collect()
}

fn why(list: &[(&str, &[&str])]) -> BTreeMap<String, Vec<String>> {
    list.iter().map(|(k, v)| ((*k).to_owned(), strings(v))).collect()
}

#[test]
fn walks_back_through_the_imports_with_a_shortest_path_for_each_test() {
    let g = fixture();
    assert_eq!(
        impacted_tests(&g, &strings(&["src/a.ts"])),
        Impact {
            changed: strings(&["src/a.ts"]),
            tests: strings(&["test/b.test.ts", "test/c.test.ts"]),
            why: why(&[
                ("test/b.test.ts", &["src/a.ts", "src/b.ts", "test/b.test.ts"]),
                ("test/c.test.ts", &["src/a.ts", "src/b.ts", "src/c.ts", "test/c.test.ts"]),
            ]),
            total: 9,
        }
    );
    // With two changed files, the path starts at the nearer one.
    let two = impacted_tests(&g, &strings(&["src/a.ts", "src/b.ts"]));
    assert_eq!(two.why["test/c.test.ts"], strings(&["src/b.ts", "src/c.ts", "test/c.test.ts"]));
}

#[test]
fn stops_in_a_cycle_of_imports() {
    let impact = impacted_tests(&fixture(), &strings(&["src/x.ts"]));
    assert_eq!(impact.tests, strings(&["test/cycle.test.ts"]));
    assert_eq!(impact.why["test/cycle.test.ts"], strings(&["src/x.ts", "src/y.ts", "test/cycle.test.ts"]));
}

#[test]
fn reaches_the_tests_of_a_go_package_and_of_the_packages_that_import_it() {
    let impact = impacted_tests(&fixture(), &strings(&["pkg/calc/sub.go"]));
    assert_eq!(impact.tests, strings(&["cmd/main_test.go", "pkg/calc/add_test.go"]));
    assert_eq!(
        impact.why,
        why(&[
            ("pkg/calc/add_test.go", &["pkg/calc/sub.go", "pkg/calc/add_test.go"]),
            ("cmd/main_test.go", &["pkg/calc/sub.go", "cmd/main.go", "cmd/main_test.go"]),
        ])
    );
}

#[test]
fn reaches_foo_test_and_foo_tests_from_a_changed_foo() {
    let impact = impacted_tests(&fixture(), &strings(&["app/src/main/java/demo/Foo.java"]));
    assert_eq!(impact.tests, strings(&["app/src/test/java/demo/FooTest.java", "app/src/test/java/demo/FooTests.java"]));
    assert_eq!(
        impact.why["app/src/test/java/demo/FooTest.java"],
        strings(&["app/src/main/java/demo/Foo.java", "app/src/test/java/demo/FooTest.java"])
    );
    // Bar imports Foo: its own test is not in the graph, so a change in Bar reaches nothing.
    assert!(impacted_tests(&fixture(), &strings(&["app/src/main/java/demo/Bar.java"])).tests.is_empty());
}

#[test]
fn keeps_a_changed_test_file_and_counts_the_test_files_of_the_graph() {
    let g = fixture();
    let impact = impacted_tests(&g, &strings(&["test/other.test.ts", "README.md", "README.md"]));
    assert_eq!(
        impact,
        Impact {
            changed: strings(&["README.md", "test/other.test.ts"]),
            tests: strings(&["test/other.test.ts"]),
            why: why(&[("test/other.test.ts", &["test/other.test.ts"])]),
            total: 9,
        }
    );
    // A new test file that the graph does not have yet is in the result too.
    assert_eq!(impacted_tests(&g, &strings(&["test/new.test.ts"])).tests, strings(&["test/new.test.ts"]));
    assert_eq!(impacted_tests(&g, &[]).tests, Vec::<String>::new());
}

#[test]
fn changed_paths_follow_git() {
    let entries = [
        ("src/a.ts", None, ".", "M"),
        ("gone.ts", None, ".", "D"),
        ("staged-gone.ts", None, "D", "."),
        ("new.ts", Some("old.ts"), "R", "."),
        ("u.txt", None, "?", "?"),
        ("src/a.ts", None, "M", "M"),
    ];
    assert_eq!(changed_paths(entries), strings(&["new.ts", "old.ts", "src/a.ts", "staged-gone.ts", "u.txt"]));
}

// ---------------------------------------------------------------------------
// The call, with a real git repo
// ---------------------------------------------------------------------------

fn git(dir: &Path, args: &[&str]) {
    let out = Command::new("/usr/bin/git")
        .current_dir(dir)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", dir)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .args(["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
        .args(args)
        .output()
        .unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
}

fn put(root: &Path, rel: &str, text: &str) {
    let p = root.join(rel);
    std::fs::create_dir_all(p.parent().unwrap()).unwrap();
    std::fs::write(p, text).unwrap();
}

struct Env {
    _dir: tempfile::TempDir,
    root: PathBuf,
    engine: Engine,
    conn: Arc<Conn>,
    repo_id: String,
}

fn env() -> Env {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    std::fs::create_dir_all(base.join("home")).unwrap();
    let core = Core::new(CoreOptions {
        data_dir: base.join("data"),
        home: base.join("home"),
        keys: Box::new(MemoryKey::random()),
        host: Arc::new(FixedHost::new(true)),
    })
    .unwrap();
    let root = base.join("proj");
    std::fs::create_dir_all(&root).unwrap();
    put(&root, "lib/sum.js", "exports.sum = (a, b) => a + b;\n");
    put(&root, "lib/other.js", "exports.other = () => 1;\n");
    put(&root, "test/sum.test.js", "const { sum } = require('../lib/sum.js');\n");
    put(&root, "test/other.test.js", "const { other } = require('../lib/other.js');\n");
    git(&root, &["init", "-q", "-b", "main"]);
    git(&root, &["add", "-A"]);
    git(&root, &["commit", "-q", "-m", "base"]);
    let (repo, _) = core.repos.mount(&root).unwrap();
    let mut registry = Registry::new();
    register(&mut registry, &core);
    Env { _dir: dir, root, engine: Engine::new(core, registry), conn: Conn::new(), repo_id: repo.id }
}

impl Env {
    async fn impact(&self) -> Value {
        let out = self.engine.call(&self.conn, "dev.impact", json!({ "repoId": self.repo_id })).await.unwrap();
        out["impact"].clone()
    }
}

#[tokio::test]
async fn finds_the_tests_that_a_change_reaches() {
    let e = env();
    // Nothing changed: nothing is reached, and the graph still counts the tests.
    let none = e.impact().await;
    assert_eq!(none, json!({ "changed": [], "tests": [], "why": {}, "total": 2 }));
    put(&e.root, "lib/sum.js", "exports.sum = (a, b) => b + a;\n");
    let impact = e.impact().await;
    assert_eq!(impact["changed"], json!(["lib/sum.js"]));
    assert_eq!(impact["tests"], json!(["test/sum.test.js"]));
    assert_eq!(impact["why"]["test/sum.test.js"], json!(["lib/sum.js", "test/sum.test.js"]));
    assert_eq!(impact["total"], 2);
}

#[tokio::test]
async fn counts_staged_new_and_renamed_files_and_skips_a_file_that_is_only_deleted() {
    let e = env();
    put(&e.root, "lib/other.js", "exports.other = () => 2;\n");
    git(&e.root, &["add", "lib/other.js"]);
    // A new file that git does not know yet, and a new test that reaches the changed sum.js.
    put(&e.root, "lib/extra.js", "exports.extra = 1;\n");
    put(&e.root, "test/extra.test.js", "require('../lib/extra.js');\n");
    // Deleted in the work tree only: not a change that a test must follow.
    std::fs::remove_file(e.root.join("test/sum.test.js")).unwrap();
    let impact = e.impact().await;
    assert_eq!(impact["changed"], json!(["lib/extra.js", "lib/other.js", "test/extra.test.js"]));
    assert_eq!(impact["tests"], json!(["test/extra.test.js", "test/other.test.js"]));
    // The new test is changed itself, so its path is itself; the old test is reached from the staged file.
    assert_eq!(impact["why"]["test/extra.test.js"], json!(["test/extra.test.js"]));
    assert_eq!(impact["why"]["test/other.test.js"], json!(["lib/other.js", "test/other.test.js"]));
    // A staged rename gives both paths.
    git(&e.root, &["checkout", "-q", "--", "."]);
    git(&e.root, &["mv", "lib/sum.js", "lib/total.js"]);
    let impact = e.impact().await;
    let changed: Vec<String> = impact["changed"].as_array().unwrap().iter().map(|v| v.as_str().unwrap().to_owned()).collect();
    assert!(changed.contains(&"lib/sum.js".to_owned()) && changed.contains(&"lib/total.js".to_owned()), "{changed:?}");
}

#[tokio::test]
async fn refuses_a_folder_that_is_not_in_a_git_repo_a_bad_id_and_an_unknown_field() {
    let e = env();
    let core = e.engine.core().clone();
    let plain = e.root.parent().unwrap().join("plain");
    std::fs::create_dir_all(&plain).unwrap();
    put(&plain, "a.js", "x\n");
    let (repo, _) = core.repos.mount(&plain).unwrap();
    let err = e.engine.call(&e.conn, "dev.impact", json!({ "repoId": repo.id })).await.unwrap_err();
    assert_eq!(err.code, "E_UNAVAILABLE");
    let err = e.engine.call(&e.conn, "dev.impact", json!({ "repoId": "nope" })).await.unwrap_err();
    assert_eq!(err.code, "E_INVALID");
    let err = e.engine.call(&e.conn, "dev.impact", json!({ "repoId": "r_aaaaaaaaaa" })).await.unwrap_err();
    assert_eq!(err.code, "E_NOT_FOUND");
    let err = e.engine.call(&e.conn, "dev.impact", json!({ "repoId": e.repo_id, "extra": 1 })).await.unwrap_err();
    assert_eq!(err.code, "E_INVALID");
    let err = e.engine.call(&e.conn, "dev.impact", json!({})).await.unwrap_err();
    assert_eq!(err.code, "E_INVALID");
}

#[tokio::test]
async fn needs_no_consent_and_changes_nothing() {
    let e = env();
    // The project has no consent "write" or "shell", and the call still works.
    assert!(!e.engine.core().repos.get(&e.repo_id).unwrap().write);
    put(&e.root, "lib/sum.js", "exports.sum = 0;\n");
    let before = std::fs::read_to_string(e.root.join("lib/sum.js")).unwrap();
    e.impact().await;
    assert_eq!(std::fs::read_to_string(e.root.join("lib/sum.js")).unwrap(), before);
    assert!(!e.root.join(".git/index.lock").exists());
}

#[tokio::test]
async fn a_hook_or_a_filter_of_the_project_does_not_run() {
    let e = env();
    let marker = e.root.parent().unwrap().join("RAN");
    put(&e.root, ".gitattributes", "*.js filter=evil\n");
    git(&e.root, &["config", "filter.evil.clean", &format!("touch {}; cat", marker.display())]);
    put(&e.root, "lib/sum.js", "exports.sum = 1;\n");
    let impact = e.impact().await;
    assert_eq!(impact["tests"], json!(["test/sum.test.js"]));
    assert!(!marker.exists(), "a filter of the project ran");
}
