//! `repo.create`: a new project with a git repo and its starter files.

mod common;
use common::*;
use serde_json::json;

#[tokio::test]
async fn a_new_project_has_a_repo_on_main_and_its_starter_files() {
    let fx = Fx::new(true);
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let mut events = fx.core.bus.subscribe();
    let files = json!([
        { "path": "README.md", "text": "# Shop\n" },
        { "path": "src/app.ts", "text": "export {};\n" },
        { "path": ".gitignore", "text": "node_modules/\n" }
    ]);
    let r = fx.ok("repo.create", json!({ "parent": parent.to_str().unwrap(), "name": "shop", "files": files })).await;
    let root = std::path::PathBuf::from(r["repo"]["root"].as_str().unwrap());
    assert_eq!(r["repo"]["name"], "shop");
    assert_eq!(std::fs::read_to_string(root.join("src/app.ts")).unwrap(), "export {};\n");
    assert_eq!(git(&root, &fx.home, &["symbolic-ref", "--short", "HEAD"]).trim(), "main");
    assert_eq!(git(&root, &fx.home, &["status", "--porcelain"]).lines().count(), 3);
    // The options of the safe mode are not written into the config of the new repo.
    let config = std::fs::read_to_string(root.join(".git/config")).unwrap();
    assert!(!config.contains("hooksPath") && !config.contains("fsmonitor") && !config.contains("symlinks = false"), "{config}");
    let repo = fx.core.repos.get(r["repo"]["id"].as_str().unwrap()).unwrap();
    // The new project is read-only, as each project that you open.
    assert!(!repo.write && !repo.shell);
    assert!(Fx::events(&mut events).iter().any(|e| e.event == "repo.mounted"));
    // The repo works at once for the other calls.
    let s = fx.ok("git.status", json!({ "repoId": repo.id })).await;
    assert_eq!(s["branch"], "main");
    assert_eq!(s["head"], serde_json::Value::Null);
    // With no starter files it is an empty repo.
    let e = fx.ok("repo.create", json!({ "parent": parent.to_str().unwrap(), "name": "empty" })).await;
    assert!(parent.join("empty/.git").is_dir());
    assert_eq!(e["repo"]["name"], "empty");
}

#[tokio::test]
async fn a_new_project_refuses_bad_requests_before_it_asks() {
    let fx = Fx::new(true);
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let p = parent.to_str().unwrap();
    let make = |name: &str, files: serde_json::Value| json!({ "parent": p, "name": name, "files": files });
    assert_eq!(fx.code("repo.create", make("../x", json!([]))).await, "E_INVALID");
    assert_eq!(fx.code("repo.create", make("-x", json!([]))).await, "E_INVALID");
    assert_eq!(fx.code("repo.create", json!({ "parent": "relative", "name": "x" })).await, "E_PATH");
    assert_eq!(fx.code("repo.create", json!({ "parent": "/does/not/exist", "name": "x" })).await, "E_NOT_FOUND");
    assert_eq!(fx.code("repo.create", json!({ "parent": p, "name": "x", "extra": 1 })).await, "E_INVALID");
    for bad in [".env", ".git/config", "../a", "a b", "/etc/passwd", "keys/id_rsa"] {
        let code = fx.code("repo.create", make("x", json!([{ "path": bad, "text": "x" }]))).await;
        assert!(code == "E_SECRET_FILE" || code == "E_INVALID" || code == "E_PATH", "{bad}: {code}");
    }
    assert_eq!(fx.code("repo.create", make("x", json!([{ "path": "a", "text": "1" }, { "path": "A", "text": "2" }]))).await, "E_INVALID");
    assert_eq!(fx.code("repo.create", make("x", json!([{ "path": "a", "text": "1" }, { "path": "a/b", "text": "2" }]))).await, "E_INVALID");
    let many: Vec<serde_json::Value> = (0..41).map(|i| json!({ "path": format!("f{i}"), "text": "x" })).collect();
    assert_eq!(fx.code("repo.create", make("x", json!(many))).await, "E_LIMIT");
    assert!(!parent.join("x").exists());
    fx.ok("repo.create", json!({ "parent": p, "name": "taken" })).await;
    assert_eq!(fx.code("repo.create", json!({ "parent": p, "name": "taken" })).await, "E_CONFLICT");
}

#[tokio::test]
async fn a_new_project_needs_your_yes_in_the_dialog() {
    let fx = Fx::new(false);
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    assert_eq!(fx.code("repo.create", json!({ "parent": parent.to_str().unwrap(), "name": "shop" })).await, "E_CONFIRM_DENIED");
    assert!(!parent.join("shop").exists());
    assert!(fx.core.repos.list().is_empty());
}
