//! The calls that only read: status, diff, log, show, versions, a file in a
//! commit, activity, the graph, blame, branches and the merge preview.

mod common;
use common::*;
use serde_json::{Value, json};

fn entry<'a>(status: &'a Value, path: &str) -> &'a Value {
    status["entries"].as_array().unwrap().iter().find(|e| e["path"] == path).unwrap_or_else(|| panic!("no entry {path} in {status}"))
}

#[tokio::test]
async fn status_shows_the_changes_with_counts() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "README.md", "hello\nworld\n");
    fx.write(&p, "new.txt", "a\nb\n");
    // Moss shows secret files like any editor does.
    fx.write(&p, ".env", "TOKEN=1\n");
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!(s["branch"], "main");
    assert!(s["head"].as_str().unwrap().len() >= 40);
    assert_eq!(s["hidden"], 0);
    assert_eq!(s["mode"], "safe");
    assert_eq!(s["identity"], json!({ "name": "Test", "email": "test@example.com" }));
    assert_eq!(s["filters"], false);
    assert_eq!(s["hooks"], json!([]));
    assert_eq!(s["partOf"], Value::Null);
    assert_eq!(s["operation"], Value::Null);
    let readme = entry(&s, "README.md");
    assert_eq!((readme["kind"].as_str(), readme["index"].as_str(), readme["work"].as_str()), (Some("changed"), Some("."), Some("M")));
    assert_eq!((readme["added"].as_u64(), readme["deleted"].as_u64()), (Some(1), Some(0)));
    let new = entry(&s, "new.txt");
    assert_eq!((new["kind"].as_str(), new["added"].as_u64(), new["deleted"].as_u64()), (Some("untracked"), Some(2), Some(0)));
    assert!(entry(&s, ".env")["kind"] == "untracked");
}

#[tokio::test]
async fn status_refuses_what_is_not_a_repo() {
    let fx = Fx::new(true);
    assert_eq!(fx.code("git.status", json!({ "repoId": "r_zzzzzzzzzz" })).await, "E_NOT_FOUND");
    assert_eq!(fx.code("git.status", json!({ "repoId": "nope" })).await, "E_INVALID");
    let p = fx.project("shop");
    assert_eq!(fx.code("git.status", json!({ "repoId": p.id, "extra": 1 })).await, "E_INVALID");
    let plain = fx.dir.path().join("plain");
    std::fs::create_dir(&plain).unwrap();
    let (repo, _) = fx.core.repos.mount(&plain).unwrap();
    assert_eq!(fx.code("git.status", json!({ "repoId": repo.id })).await, "E_UNAVAILABLE");
    // A call that no module registered is not in this build.
    assert_eq!(fx.code("git.nothing", json!({})).await, "E_UNAVAILABLE");
}

#[tokio::test]
async fn status_of_a_repo_with_no_commit_and_a_rename() {
    let fx = Fx::new(true);
    let p = fx.bare_project("fresh");
    fx.write(&p, "a.txt", "one\n");
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!(s["head"], Value::Null);
    assert_eq!(s["branch"], "main");
    assert_eq!(entry(&s, "a.txt")["kind"], "untracked");
    let q = fx.project("moved");
    fx.git(&q, &["mv", "README.md", "READ.md"]);
    let s = fx.ok("git.status", json!({ "repoId": q.id })).await;
    let e = entry(&s, "READ.md");
    assert_eq!((e["kind"].as_str(), e["orig"].as_str(), e["index"].as_str()), (Some("renamed"), Some("README.md"), Some("R")));
}

#[tokio::test]
async fn diff_of_each_source() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "README.md", "hello\nworld\n");
    fx.write(&p, "new.txt", "fresh\n");
    fx.write(&p, ".env", "TOKEN=abc\n");
    let d = fx.ok("git.diff", json!({ "repoId": p.id, "path": "README.md", "source": "worktree" })).await;
    assert!(d["text"].as_str().unwrap().contains("+world"));
    assert_eq!((d["binary"].as_bool(), d["truncated"].as_bool(), d["path"].as_str()), (Some(false), Some(false), Some("README.md")));
    let u = fx.ok("git.diff", json!({ "repoId": p.id, "path": "new.txt", "source": "untracked" })).await;
    assert!(u["text"].as_str().unwrap().contains("+fresh"));
    // A secret file is readable.
    let e = fx.ok("git.diff", json!({ "repoId": p.id, "path": ".env", "source": "untracked" })).await;
    assert!(e["text"].as_str().unwrap().contains("TOKEN=abc"));
    fx.git(&p, &["add", "README.md"]);
    let s = fx.ok("git.diff", json!({ "repoId": p.id, "path": "README.md", "source": "staged" })).await;
    assert!(s["text"].as_str().unwrap().contains("+world"));
    let c = fx.ok("git.diff", json!({ "repoId": p.id, "path": "README.md", "source": "commit", "rev": "HEAD" })).await;
    assert!(c["text"].as_str().unwrap().contains("+hello"));
    std::fs::write(p.root.join("blob.bin"), [0u8, 1, 2, 0, 255]).unwrap();
    let b = fx.ok("git.diff", json!({ "repoId": p.id, "path": "blob.bin", "source": "untracked" })).await;
    assert_eq!(b["binary"], true);
}

#[tokio::test]
async fn diff_refuses_bad_paths_and_revisions() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    for path in [".git/config", "../x", "/etc/passwd", "a/../b", ".GIT/config", ""] {
        let code = fx.code("git.diff", json!({ "repoId": p.id, "path": path, "source": "worktree" })).await;
        assert!(code == "E_PATH" || code == "E_INVALID", "{path}: {code}");
    }
    assert_eq!(fx.code("git.diff", json!({ "repoId": p.id, "path": "README.md", "source": "bogus" })).await, "E_INVALID");
    assert_eq!(fx.code("git.diff", json!({ "repoId": p.id, "path": "README.md", "source": "commit" })).await, "E_INVALID");
    assert_eq!(fx.code("git.diff", json!({ "repoId": p.id, "path": "README.md", "source": "commit", "rev": "--output=x" })).await, "E_INVALID");
    // A link that leaves the folder is not read.
    let outside = fx.dir.path().join("outside.txt");
    std::fs::write(&outside, "secret").unwrap();
    std::os::unix::fs::symlink(&outside, p.root.join("link.txt")).unwrap();
    assert_eq!(fx.code("git.diff", json!({ "repoId": p.id, "path": "link.txt", "source": "untracked" })).await, "E_PATH");
}

#[tokio::test]
async fn log_show_and_the_files_of_a_commit() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.commit_file(&p, "src/a.rs", "fn a() {}\n", "Add a");
    let log = fx.ok("git.log", json!({ "repoId": p.id })).await;
    let commits = log["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 2);
    assert_eq!((commits[0]["subject"].as_str(), commits[0]["author"].as_str()), (Some("Add a"), Some("Test")));
    let one = fx.ok("git.log", json!({ "repoId": p.id, "limit": 1, "path": "README.md" })).await;
    assert_eq!(one["commits"].as_array().unwrap().len(), 1);
    assert_eq!(one["commits"][0]["subject"], "First");
    let show = fx.ok("git.show", json!({ "repoId": p.id, "rev": "HEAD" })).await;
    assert_eq!(show["message"], "Add a");
    assert_eq!(show["hidden"], 0);
    assert_eq!(show["files"], json!([{ "path": "src/a.rs", "added": 1, "deleted": 0, "status": "A" }]));
    assert_eq!(show["hash"].as_str().unwrap(), fx.git(&p, &["rev-parse", "HEAD"]).trim());
    let filtered = fx.ok("git.show", json!({ "repoId": p.id, "rev": "HEAD", "path": "README.md" })).await;
    assert_eq!(filtered["files"], json!([]));
}

#[tokio::test]
async fn log_and_show_refuse_what_is_not_allowed() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    assert_eq!(fx.code("git.log", json!({ "repoId": p.id, "limit": 0 })).await, "E_INVALID");
    assert_eq!(fx.code("git.log", json!({ "repoId": p.id, "limit": 51 })).await, "E_INVALID");
    assert_eq!(fx.code("git.log", json!({ "repoId": p.id, "path": ".git/HEAD" })).await, "E_PATH");
    assert_eq!(fx.code("git.log", json!({ "repoId": p.id, "path": "../x" })).await, "E_PATH");
    assert_eq!(fx.code("git.show", json!({ "repoId": p.id, "rev": "main" })).await, "E_INVALID");
    assert_eq!(fx.code("git.show", json!({ "repoId": p.id, "rev": "--help" })).await, "E_INVALID");
    assert_eq!(fx.code("git.show", json!({ "repoId": p.id, "rev": "deadbeef" })).await, "E_NOT_FOUND");
    let fresh = fx.bare_project("fresh");
    assert_eq!(fx.code("git.log", json!({ "repoId": fresh.id })).await, "E_UNAVAILABLE");
}

#[tokio::test]
async fn versions_follow_a_rename_and_file_at_reads_old_text() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let first = fx.commit_file(&p, "old.txt", "version one\n", "Add old");
    fx.git(&p, &["mv", "old.txt", "new.txt"]);
    fx.git(&p, &["commit", "-q", "-m", "Rename"]);
    let second = fx.commit_file(&p, "new.txt", "version two\n", "Change new");
    let v = fx.ok("git.file.versions", json!({ "repoId": p.id, "path": "new.txt" })).await;
    let list = v["versions"].as_array().unwrap();
    assert_eq!(list.len(), 3, "{v}");
    assert_eq!((list[0]["hash"].as_str(), list[0]["path"].as_str()), (Some(second.as_str()), Some("new.txt")));
    assert_eq!((list[2]["hash"].as_str(), list[2]["path"].as_str()), (Some(first.as_str()), Some("old.txt")));
    let at = fx.ok("git.file.at", json!({ "repoId": p.id, "rev": first, "path": "old.txt" })).await;
    assert_eq!(at, json!({ "text": "version one\n", "binary": false, "size": 12 }));
    // The text is as git keeps it, not the text of the disk.
    fx.write(&p, "new.txt", "changed on disk\n");
    let now = fx.ok("git.file.at", json!({ "repoId": p.id, "rev": second, "path": "new.txt" })).await;
    assert_eq!(now["text"], "version two\n");
    std::fs::write(p.root.join("b.bin"), [0u8, 159, 146, 150]).unwrap();
    fx.git(&p, &["add", "b.bin"]);
    fx.git(&p, &["commit", "-q", "-m", "Binary"]);
    let head = fx.git(&p, &["rev-parse", "HEAD"]);
    let bin = fx.ok("git.file.at", json!({ "repoId": p.id, "rev": head.trim(), "path": "b.bin" })).await;
    assert_eq!((bin["text"].clone(), bin["binary"].clone(), bin["size"].clone()), (Value::Null, json!(true), json!(4)));
}

#[tokio::test]
async fn versions_and_file_at_refuse_bad_input() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let head = fx.git(&p, &["rev-parse", "HEAD"]).trim().to_owned();
    assert_eq!(fx.code("git.file.at", json!({ "repoId": p.id, "rev": "main", "path": "README.md" })).await, "E_INVALID");
    assert_eq!(fx.code("git.file.at", json!({ "repoId": p.id, "rev": head, "path": "missing.txt" })).await, "E_NOT_FOUND");
    assert_eq!(fx.code("git.file.at", json!({ "repoId": p.id, "rev": head, "path": ".git/config" })).await, "E_PATH");
    assert_eq!(fx.code("git.file.versions", json!({ "repoId": p.id, "path": "" })).await, "E_INVALID");
    assert_eq!(fx.code("git.file.versions", json!({ "repoId": p.id, "path": "README.md", "limit": 201 })).await, "E_INVALID");
    assert_eq!(fx.code("git.file.versions", json!({ "repoId": p.id, "path": "../x" })).await, "E_PATH");
}

#[tokio::test]
async fn activity_counts_the_commits_of_each_folder() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.commit_file(&p, "src/a.rs", "a\n", "A");
    fx.commit_file(&p, "src/b.rs", "b\n", "B");
    fx.commit_file(&p, "docs/c.md", "c\n", "C");
    let a = fx.ok("git.activity", json!({ "repoId": p.id, "weeks": 4 })).await;
    assert_eq!(a["weeks"], 4);
    assert_eq!(a["folders"], json!([{ "name": "docs", "counts": [0, 0, 0, 1] }, { "name": "src", "counts": [0, 0, 0, 2] }]));
    // The end of the last week can be older: these commits are then in the future of it.
    let old = fx.ok("git.activity", json!({ "repoId": p.id, "end": "2020-01-01T00:00:00.000Z" })).await;
    assert_eq!(old["folders"], json!([]));
    assert_eq!(old["end"], "2020-01-01T00:00:00.000Z");
    assert_eq!(fx.code("git.activity", json!({ "repoId": p.id, "weeks": 0 })).await, "E_INVALID");
    assert_eq!(fx.code("git.activity", json!({ "repoId": p.id, "weeks": 53 })).await, "E_INVALID");
    assert_eq!(fx.code("git.activity", json!({ "repoId": p.id, "end": "yesterday" })).await, "E_INVALID");
    let fresh = fx.bare_project("fresh");
    let none = fx.ok("git.activity", json!({ "repoId": fresh.id })).await;
    assert_eq!(none["folders"], json!([]));
}

#[tokio::test]
async fn graph_branches_and_blame() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.git(&p, &["branch", "feature"]);
    fx.commit_file(&p, "a.txt", "line1\nline2\n", "Add a");
    let g = fx.ok("git.graph", json!({ "repoId": p.id })).await;
    let commits = g["commits"].as_array().unwrap();
    assert_eq!(commits.len(), 2);
    assert_eq!(commits[0]["parents"].as_array().unwrap().len(), 1);
    assert!(commits[0]["refs"].as_array().unwrap().iter().any(|r| r == "HEAD -> main"));
    assert!(commits[1]["refs"].as_array().unwrap().iter().any(|r| r == "feature"));
    let skipped = fx.ok("git.graph", json!({ "repoId": p.id, "limit": 1, "skip": 1 })).await;
    assert_eq!(skipped["commits"].as_array().unwrap().len(), 1);
    assert_eq!(skipped["commits"][0]["subject"], "First");
    assert_eq!(fx.code("git.graph", json!({ "repoId": p.id, "limit": 1001 })).await, "E_INVALID");
    let b = fx.ok("git.branches", json!({ "repoId": p.id })).await;
    assert_eq!(b["current"], "main");
    let local = b["local"].as_array().unwrap();
    assert_eq!(local.len(), 2);
    assert_eq!(local.iter().filter(|x| x["current"] == true).count(), 1);
    assert_eq!(b["remote"], json!([]));
    assert_eq!(b["head"].as_str().unwrap(), fx.git(&p, &["rev-parse", "HEAD"]).trim());
    let blame = fx.ok("git.blame", json!({ "repoId": p.id, "path": "a.txt" })).await;
    assert_eq!(blame["path"], "a.txt");
    assert_eq!(blame["lines"].as_array().unwrap().len(), 2);
    let hash = blame["lines"][0]["commit"].as_str().unwrap();
    assert_eq!((blame["commits"][hash]["author"].as_str(), blame["commits"][hash]["summary"].as_str()), (Some("Test"), Some("Add a")));
    assert_eq!(fx.code("git.blame", json!({ "repoId": p.id, "path": "missing.txt" })).await, "E_NOT_FOUND");
    assert_eq!(fx.code("git.blame", json!({ "repoId": p.id, "path": ".git/HEAD" })).await, "E_PATH");
    assert_eq!(fx.code("git.blame", json!({ "repoId": p.id, "path": "../x" })).await, "E_PATH");
    std::fs::create_dir(p.root.join("dir")).unwrap();
    assert_eq!(fx.code("git.blame", json!({ "repoId": p.id, "path": "dir" })).await, "E_PATH");
    std::fs::write(p.root.join("big.txt"), vec![b'x'; 2 * 1024 * 1024 + 1]).unwrap();
    assert_eq!(fx.code("git.blame", json!({ "repoId": p.id, "path": "big.txt" })).await, "E_LIMIT");
}

#[tokio::test]
async fn merge_preview_tells_each_kind_and_changes_nothing() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.git(&p, &["switch", "-q", "-c", "feature"]);
    fx.commit_file(&p, "f.txt", "feature\n", "Feature work");
    fx.git(&p, &["switch", "-q", "main"]);
    let pv = |from: &str, into: &str| json!({ "repoId": p.id, "from": from, "into": into });
    let ff = fx.ok("git.merge.preview", pv("feature", "main")).await;
    assert_eq!((ff["kind"].as_str(), ff["commits"].as_u64(), ff["moreFiles"].as_bool()), (Some("fast-forward"), Some(1), Some(false)));
    assert_eq!(ff["files"], json!([{ "path": "f.txt", "status": "A" }]));
    assert_eq!(ff["recent"][0]["subject"], "Feature work");
    assert_eq!(fx.ok("git.merge.preview", pv("main", "main")).await["kind"], "up-to-date");
    assert_eq!(fx.ok("git.merge.preview", pv("main", "feature")).await["kind"], "up-to-date");
    fx.commit_file(&p, "m.txt", "main\n", "Main work");
    let merge = fx.ok("git.merge.preview", pv("feature", "main")).await;
    assert_eq!((merge["kind"].as_str(), merge["conflicts"].clone()), (Some("merge"), json!([])));
    fx.commit_file(&p, "f.txt", "main version\n", "Main takes f");
    let conflict = fx.ok("git.merge.preview", pv("feature", "main")).await;
    assert_eq!((conflict["kind"].as_str(), conflict["conflicts"].clone()), (Some("conflict"), json!(["f.txt"])));
    // Nothing changed: no merge waits, no file changed.
    assert!(!fx.exists(&p, ".git/MERGE_HEAD"));
    assert_eq!(fx.read(&p, "f.txt"), "main version\n");
    assert_eq!(fx.git(&p, &["status", "--porcelain"]), "");
    assert_eq!(fx.code("git.merge.preview", pv("-x", "main")).await, "E_INVALID");
    assert_eq!(fx.code("git.merge.preview", pv("nope", "main")).await, "E_NOT_FOUND");
}
