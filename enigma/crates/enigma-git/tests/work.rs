//! The calls that change a repo: stage, unstage, discard, commit, branches and
//! the commit guard. Each change needs the consent "write".

mod common;
use common::*;
use enigma_core::Scope;
use serde_json::{Value, json};

#[tokio::test]
async fn stage_and_commit_a_change() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let mut events = fx.core.bus.subscribe();
    fx.write(&p, "new.txt", "one\ntwo\n");
    assert_eq!(fx.ok("git.stage", json!({ "repoId": p.id, "paths": ["new.txt"] })).await, json!({ "staged": 1 }));
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!(s["entries"][0]["index"], "A");
    let done = fx.ok("git.commit", json!({ "repoId": p.id, "message": "Add new\n\nWith a body" })).await;
    assert_eq!((done["branch"].as_str(), done["files"].as_u64(), done["insertions"].as_u64(), done["deletions"].as_u64()), (Some("main"), Some(1), Some(2), Some(0)));
    assert_eq!(done["hooks"], "none");
    assert_eq!(done["hash"].as_str().unwrap(), fx.git(&p, &["rev-parse", "HEAD"]).trim());
    assert_eq!(fx.git(&p, &["log", "-1", "--format=%an <%ae>%n%B"]).trim(), "Test <test@example.com>\nAdd new\n\nWith a body");
    let ops: Vec<String> = Fx::events(&mut events)
        .into_iter()
        .filter(|e| e.event == "git.changed")
        .map(|e| format!("{}:{}", e.data["repoId"].as_str().unwrap(), e.data["op"].as_str().unwrap()))
        .collect();
    assert_eq!(ops, vec![format!("{}:stage", p.id), format!("{}:commit", p.id)]);
    // An amend changes the note of the last commit.
    let amended = fx.ok("git.commit", json!({ "repoId": p.id, "message": "Add new, better", "amend": true })).await;
    assert_ne!(amended["hash"], done["hash"]);
    assert_eq!(fx.git(&p, &["log", "-1", "--format=%s"]).trim(), "Add new, better");
}

#[tokio::test]
async fn every_change_needs_the_consent_write() {
    let fx = Fx::new(true);
    let p = fx.bare_project("shop");
    fx.write(&p, "a.txt", "a\n");
    for (name, args) in [
        ("git.stage", json!({ "repoId": p.id, "paths": ["a.txt"] })),
        ("git.unstage", json!({ "repoId": p.id, "paths": ["a.txt"] })),
        ("git.discard", json!({ "repoId": p.id, "paths": ["a.txt"] })),
        ("git.commit", json!({ "repoId": p.id, "message": "x" })),
        ("git.branch.create", json!({ "repoId": p.id, "name": "x" })),
        ("git.switch", json!({ "repoId": p.id, "name": "main" })),
        ("gitx.undo", json!({ "repoId": p.id })),
    ] {
        let e = fx.err(name, args).await;
        assert_eq!(e.code, "E_DENIED", "{name}");
        assert_eq!(e.details.unwrap(), json!({ "consent": "needed", "scope": "write", "repoId": p.id }), "{name}");
    }
    // Reading needs none.
    fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert!(fx.core.repos.get(&p.id).unwrap().root.join("a.txt").exists());
}

#[tokio::test]
async fn stage_refuses_secret_files_and_bad_paths() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, ".env", "TOKEN=1\n");
    fx.write(&p, "keys/server.pem", "pem\n");
    fx.write(&p, "ok.txt", "ok\n");
    for path in [".env", "keys/server.pem", ".ENV"] {
        assert_eq!(fx.code("git.stage", json!({ "repoId": p.id, "paths": [path] })).await, "E_SECRET_FILE", "{path}");
    }
    // One secret file stops the whole list: nothing is staged.
    assert_eq!(fx.code("git.stage", json!({ "repoId": p.id, "paths": ["ok.txt", ".env"] })).await, "E_SECRET_FILE");
    assert_eq!(fx.git(&p, &["diff", "--cached", "--name-only"]), "");
    for path in [".git/config", "../x", "/abs", "a//b"] {
        assert_eq!(fx.code("git.stage", json!({ "repoId": p.id, "paths": [path] })).await, "E_PATH", "{path}");
    }
    assert_eq!(fx.code("git.stage", json!({ "repoId": p.id, "paths": [] })).await, "E_INVALID");
    let many: Vec<String> = (0..1001).map(|i| format!("f{i}")).collect();
    assert_eq!(fx.code("git.stage", json!({ "repoId": p.id, "paths": many })).await, "E_LIMIT");
    // A link that leaves the folder is not staged.
    let outside = fx.dir.path().join("outside.txt");
    std::fs::write(&outside, "x").unwrap();
    std::os::unix::fs::symlink(&outside, p.root.join("link.txt")).unwrap();
    assert_eq!(fx.code("git.stage", json!({ "repoId": p.id, "paths": ["link.txt"] })).await, "E_PATH");
}

#[tokio::test]
async fn unstage_takes_a_file_out_also_a_secret_one() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, ".env", "TOKEN=1\n");
    fx.write(&p, "a.txt", "a\n");
    fx.git(&p, &["add", ".env", "a.txt"]);
    assert_eq!(fx.ok("git.unstage", json!({ "repoId": p.id, "paths": [".env", "a.txt"] })).await, json!({ "unstaged": 2 }));
    assert_eq!(fx.git(&p, &["diff", "--cached", "--name-only"]), "");
    assert!(fx.exists(&p, ".env"));
    // In a repo with no commit it takes the file out of the index too.
    let fresh = fx.bare_project("fresh");
    fx.allow(&fresh, Scope::Write);
    fx.write(&fresh, "a.txt", "a\n");
    fx.git(&fresh, &["add", "a.txt"]);
    fx.ok("git.unstage", json!({ "repoId": fresh.id, "paths": ["a.txt"] })).await;
    assert_eq!(fx.git(&fresh, &["status", "--porcelain"]).trim(), "?? a.txt");
    assert_eq!(fx.code("git.unstage", json!({ "repoId": p.id, "paths": [".git/index"] })).await, "E_PATH");
}

#[tokio::test]
async fn discard_throws_changes_away_and_keeps_a_copy() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "README.md", "changed text\n");
    fx.write(&p, "new.txt", "new text\n");
    let mut events = fx.core.bus.subscribe();
    let r = fx.ok("git.discard", json!({ "repoId": p.id, "paths": ["README.md", "new.txt"] })).await;
    assert_eq!(r, json!({ "restored": 1, "removed": 1 }));
    let seen = Fx::events(&mut events);
    assert!(seen.iter().any(|e| e.event == "git.changed" && e.data["op"] == "discard"));
    let files = seen.iter().find(|e| e.event == "fs.changed").expect("the files changed");
    assert_eq!((files.data["kind"].clone(), files.data["paths"].clone()), (json!("git"), json!(["README.md", "new.txt"])));
    assert_eq!(fx.read(&p, "README.md"), "hello\n");
    assert!(!fx.exists(&p, "new.txt"));
    // Both files are in the trash of Moss.
    let trash = fx.core.data_dir.join("trash").join(&p.id);
    let stamp = std::fs::read_dir(&trash).unwrap().next().unwrap().unwrap().path();
    assert_eq!(std::fs::read_to_string(stamp.join("README.md")).unwrap(), "changed text\n");
    assert_eq!(std::fs::read_to_string(stamp.join("new.txt")).unwrap(), "new text\n");
    // A file with no change is left alone.
    assert_eq!(fx.ok("git.discard", json!({ "repoId": p.id, "paths": ["README.md"] })).await, json!({ "restored": 0, "removed": 0 }));
}

#[tokio::test]
async fn discard_refuses_secret_files_and_conflicts() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, ".env", "TOKEN=1\n");
    assert_eq!(fx.code("git.discard", json!({ "repoId": p.id, "paths": [".env"] })).await, "E_SECRET_FILE");
    assert!(fx.exists(&p, ".env"));
    assert_eq!(fx.code("git.discard", json!({ "repoId": p.id, "paths": ["../x"] })).await, "E_PATH");
    // A file with a merge conflict is not thrown away.
    fx.git(&p, &["switch", "-q", "-c", "other"]);
    fx.commit_file(&p, "README.md", "other\n", "Other");
    fx.git(&p, &["switch", "-q", "main"]);
    fx.commit_file(&p, "README.md", "main\n", "Main");
    let merge = std::process::Command::new("git").current_dir(&p.root).args(["merge", "other"]).env("GIT_CONFIG_GLOBAL", "/dev/null").output().unwrap();
    assert!(!merge.status.success());
    assert_eq!(fx.code("git.discard", json!({ "repoId": p.id, "paths": ["README.md"] })).await, "E_CONFLICT");
    assert!(fx.read(&p, "README.md").contains("<<<<<<<"));
}

#[tokio::test]
async fn commit_refuses_an_empty_stage_an_empty_note_and_an_unknown_name() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    assert_eq!(fx.code("git.commit", json!({ "repoId": p.id, "message": "x" })).await, "E_INVALID");
    fx.write(&p, "a.txt", "a\n");
    fx.git(&p, &["add", "a.txt"]);
    assert_eq!(fx.code("git.commit", json!({ "repoId": p.id, "message": "  \n " })).await, "E_INVALID");
    assert_eq!(fx.code("git.commit", json!({ "repoId": p.id, "message": "" })).await, "E_INVALID");
    // With no name and email in your git config, Enigma says so and does not guess.
    fx.git(&p, &["config", "--local", "--unset", "user.name"]);
    fx.git(&p, &["config", "--local", "--unset", "user.email"]);
    let e = fx.err("git.commit", json!({ "repoId": p.id, "message": "x" })).await;
    assert_eq!(e.code, "E_INVALID");
    assert!(e.message.contains("name and email"), "{}", e.message);
    // A staged secret file never goes into a commit, also when it was staged outside Moss.
    fx.git(&p, &["config", "--local", "user.name", "Test"]);
    fx.git(&p, &["config", "--local", "user.email", "test@example.com"]);
    fx.write(&p, ".env", "A=1\n");
    fx.git(&p, &["add", ".env"]);
    let e = fx.err("git.commit", json!({ "repoId": p.id, "message": "x" })).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["guard"], "blocked");
    assert_eq!(fx.git(&p, &["rev-list", "--count", "HEAD"]).trim(), "1");
}

#[tokio::test]
async fn the_commit_guard_stops_a_secret_a_large_file_and_a_conflict_marker() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let token = format!("const t = \"ghp_{}\";\n", "a1B2c3D4".repeat(5));
    fx.write(&p, "src/token.js", &token);
    fx.git(&p, &["add", "src/token.js"]);
    let guard = fx.ok("dev.guard", json!({ "repoId": p.id })).await;
    assert_eq!(guard["files"], 1);
    assert_eq!(guard["report"]["ok"], false);
    assert_eq!(guard["report"]["findings"][0]["kind"], "secret");
    assert_eq!(guard["report"]["findings"][0]["line"], 1);
    // The finding does not show the value.
    assert!(!guard.to_string().contains("a1B2c3D4"));
    let e = fx.err("git.commit", json!({ "repoId": p.id, "message": "token" })).await;
    assert_eq!((e.code, e.details.unwrap()["blocks"].clone()), ("E_DENIED", json!(1)));
    fx.ok("git.unstage", json!({ "repoId": p.id, "paths": ["src/token.js"] })).await;

    fx.write(&p, "merge.txt", "a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> other\n");
    fx.git(&p, &["add", "merge.txt"]);
    let g = fx.ok("dev.guard", json!({ "repoId": p.id })).await;
    assert_eq!(g["report"]["findings"].as_array().unwrap().iter().filter(|f| f["kind"] == "conflict-marker").count(), 3);
    assert_eq!(fx.code("git.commit", json!({ "repoId": p.id, "message": "markers" })).await, "E_DENIED");
    fx.ok("git.unstage", json!({ "repoId": p.id, "paths": ["merge.txt"] })).await;

    let big = std::fs::File::create(p.root.join("big.dat")).unwrap();
    big.set_len(51 * 1024 * 1024).unwrap();
    fx.git(&p, &["add", "big.dat"]);
    let g = fx.ok("dev.guard", json!({ "repoId": p.id })).await;
    assert_eq!((g["report"]["findings"][0]["kind"].as_str(), g["report"]["findings"][0]["severity"].as_str()), (Some("large-file"), Some("block")));
    assert_eq!(fx.code("git.commit", json!({ "repoId": p.id, "message": "big" })).await, "E_DENIED");
    fx.ok("git.unstage", json!({ "repoId": p.id, "paths": ["big.dat"] })).await;

    // A clean change goes through.
    fx.write(&p, "fine.txt", "just text\n");
    fx.git(&p, &["add", "fine.txt"]);
    let g = fx.ok("dev.guard", json!({ "repoId": p.id })).await;
    assert_eq!((g["report"]["ok"].clone(), g["report"]["findings"].clone()), (json!(true), json!([])));
    fx.ok("git.commit", json!({ "repoId": p.id, "message": "fine" })).await;
}

#[tokio::test]
async fn hooks_run_only_with_the_consent_shell() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let hook = p.root.join(".git/hooks/pre-commit");
    std::fs::write(&hook, "#!/bin/sh\ntouch hook-ran\n").unwrap();
    std::fs::set_permissions(&hook, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    fx.write(&p, "a.txt", "a\n");
    fx.git(&p, &["add", "a.txt"]);
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!((s["mode"].clone(), s["hooks"].clone()), (json!("safe"), json!(["pre-commit"])));
    let done = fx.ok("git.commit", json!({ "repoId": p.id, "message": "no shell" })).await;
    assert_eq!(done["hooks"], "skipped");
    assert!(!fx.exists(&p, "hook-ran"));
    fx.allow(&p, Scope::Shell);
    fx.write(&p, "b.txt", "b\n");
    fx.git(&p, &["add", "b.txt"]);
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!(s["mode"], "full");
    let done = fx.ok("git.commit", json!({ "repoId": p.id, "message": "with shell" })).await;
    assert_eq!(done["hooks"], "ran");
    assert!(fx.exists(&p, "hook-ran"));
    // Hooks of your own config (a global hooks path) do not run in the safe mode either.
}

#[tokio::test]
async fn programs_of_the_config_never_run_in_the_safe_mode() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let marker = fx.dir.path().join("marker");
    let run = format!("sh -c 'echo ran >> {}; cat'", marker.display());
    let touch = format!("sh -c 'echo ran >> {}'", marker.display());
    fx.git(&p, &["config", "--local", "filter.x.clean", &run]);
    fx.git(&p, &["config", "--local", "filter.x.smudge", &run]);
    fx.git(&p, &["config", "--local", "diff.x.textconv", &run]);
    fx.git(&p, &["config", "--local", "diff.external", &touch]);
    fx.git(&p, &["config", "--local", "core.fsmonitor", &touch]);
    fx.git(&p, &["config", "--local", "merge.x.driver", &format!("{touch} %A %O %B")]);
    fx.write(&p, ".gitattributes", "*.txt filter=x diff=x merge=x\n");
    fx.write(&p, "a.txt", "one\n");
    fx.git(&p, &["add", ".gitattributes", "a.txt"]);
    fx.git(&p, &["commit", "-q", "-m", "With a filter"]);
    std::fs::remove_file(&marker).ok();
    fx.write(&p, "a.txt", "two\n");
    // The control: the same git, run plainly, runs the programs of the config.
    fx.git(&p, &["blame", "a.txt"]);
    assert!(marker.exists(), "the control did not run a program: the test would prove nothing");
    std::fs::remove_file(&marker).unwrap();
    // These calls look at a file that matches the filter and the diff driver.
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!(s["filters"], true);
    assert_eq!(s["entries"][0]["path"], "a.txt");
    fx.ok("git.diff", json!({ "repoId": p.id, "path": "a.txt", "source": "worktree" })).await;
    fx.ok("git.blame", json!({ "repoId": p.id, "path": "a.txt" })).await;
    fx.ok("git.show", json!({ "repoId": p.id, "rev": "HEAD" })).await;
    fx.ok("git.graph", json!({ "repoId": p.id })).await;
    assert!(!marker.exists(), "a program ran in a read");
    // A change of a file with a filter needs the consent "shell": git without its filter writes wrong data.
    let e = fx.err("git.stage", json!({ "repoId": p.id, "paths": ["a.txt"] })).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap(), json!({ "consent": "needed", "scope": "shell" }));
    assert!(!marker.exists(), "a program ran in a stage");
    let e = fx.err("git.switch", json!({ "repoId": p.id, "name": "main" })).await;
    assert_eq!(e.details.unwrap()["scope"], "shell");
    // With the consent "shell" git runs the filter, as in a terminal.
    fx.allow(&p, Scope::Shell);
    fx.ok("git.stage", json!({ "repoId": p.id, "paths": ["a.txt"] })).await;
    assert!(marker.exists(), "the filter did not run with the consent shell");
}

#[tokio::test]
async fn branches_are_made_and_switched() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let made = fx.ok("git.branch.create", json!({ "repoId": p.id, "name": "feature/login", "switch": true })).await;
    assert_eq!(made, json!({ "name": "feature/login", "switched": true }));
    assert_eq!(fx.git(&p, &["branch", "--show-current"]).trim(), "feature/login");
    let again = fx.ok("git.branch.create", json!({ "repoId": p.id, "name": "plain", "from": "main" })).await;
    assert_eq!(again["switched"], false);
    assert_eq!(fx.ok("git.switch", json!({ "repoId": p.id, "name": "main" })).await, json!({ "name": "main" }));
    assert_eq!(fx.git(&p, &["branch", "--show-current"]).trim(), "main");
    assert_eq!(fx.code("git.switch", json!({ "repoId": p.id, "name": "missing" })).await, "E_NOT_FOUND");
    assert_eq!(fx.code("git.branch.create", json!({ "repoId": p.id, "name": "-bad" })).await, "E_INVALID");
    assert_eq!(fx.code("git.branch.create", json!({ "repoId": p.id, "name": "a..b" })).await, "E_INVALID");
    assert_eq!(fx.code("git.branch.create", json!({ "repoId": p.id, "name": "plain" })).await, "E_CONFLICT");
    assert_eq!(fx.code("git.branch.create", json!({ "repoId": p.id, "name": "x", "from": "nope" })).await, "E_NOT_FOUND");
    assert_eq!(fx.code("git.branch.create", json!({ "repoId": p.id, "name": "x", "from": "--upload-pack=a" })).await, "E_NOT_FOUND");
}

#[tokio::test]
async fn switch_stops_when_a_change_is_in_the_way_and_follows_a_remote_branch() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.git(&p, &["switch", "-q", "-c", "other"]);
    fx.commit_file(&p, "README.md", "other\n", "Other");
    fx.git(&p, &["switch", "-q", "main"]);
    fx.write(&p, "README.md", "my change\n");
    assert_eq!(fx.code("git.switch", json!({ "repoId": p.id, "name": "other" })).await, "E_CONFLICT");
    assert_eq!(fx.read(&p, "README.md"), "my change\n");
    fx.git(&p, &["checkout", "--", "README.md"]);
    // A branch that only the remote has comes as a local branch that follows it.
    let remote = fx.remote("origin.git");
    fx.git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
    fx.git(&p, &["push", "-q", "origin", "main", "other"]);
    fx.git(&p, &["fetch", "-q", "origin"]);
    fx.git(&p, &["branch", "-q", "-D", "other"]);
    let b = fx.ok("git.branches", json!({ "repoId": p.id })).await;
    assert!(b["remote"].as_array().unwrap().iter().any(|x| x["name"] == "origin/other"));
    fx.ok("git.switch", json!({ "repoId": p.id, "name": "origin/other" })).await;
    assert_eq!(fx.git(&p, &["branch", "--show-current"]).trim(), "other");
    assert_eq!(fx.git(&p, &["rev-parse", "--abbrev-ref", "other@{upstream}"]).trim(), "origin/other");
}

#[tokio::test]
async fn work_in_a_part_of_a_larger_repo_stays_in_its_folder() {
    let fx = Fx::new(true);
    let outer = fx.project("outer");
    fx.write(&outer, "inner/a.txt", "a\n");
    fx.write(&outer, "other.txt", "o\n");
    fx.git(&outer, &["add", "."]);
    fx.git(&outer, &["commit", "-q", "-m", "inner"]);
    let (repo, _) = fx.core.repos.mount(&outer.root.join("inner")).unwrap();
    fx.core.repos.set(&repo.id, Scope::Write, true).unwrap();
    fx.write(&outer, "inner/b.txt", "b\n");
    fx.write(&outer, "other.txt", "changed\n");
    let s = fx.ok("git.status", json!({ "repoId": repo.id })).await;
    assert_eq!(s["partOf"], "outer");
    let paths: Vec<&str> = s["entries"].as_array().unwrap().iter().map(|e| e["path"].as_str().unwrap()).collect();
    assert_eq!(paths, vec!["b.txt"]);
    // A change of branch changes files outside the folder: Enigma does not do it.
    assert_eq!(fx.code("git.switch", json!({ "repoId": repo.id, "name": "main" })).await, "E_DENIED");
    // A staged change outside the folder stops the commit.
    fx.git(&outer, &["add", "other.txt"]);
    fx.ok("git.stage", json!({ "repoId": repo.id, "paths": ["b.txt"] })).await;
    let e = fx.err("git.commit", json!({ "repoId": repo.id, "message": "x" })).await;
    assert_eq!(e.code, "E_DENIED");
    assert!(e.message.contains("outside this folder"), "{}", e.message);
    let _: Value = fx.ok("git.log", json!({ "repoId": repo.id })).await;
}

#[tokio::test]
async fn names_and_notes_with_unicode_round_trip() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "café ☕.txt", "un café\n");
    fx.ok("git.stage", json!({ "repoId": p.id, "paths": ["café ☕.txt"] })).await;
    let s = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!((s["entries"][0]["path"].as_str(), s["entries"][0]["index"].as_str()), (Some("café ☕.txt"), Some("A")));
    fx.ok("git.commit", json!({ "repoId": p.id, "message": "Ajoute le café ☕ — très bien" })).await;
    let log = fx.ok("git.log", json!({ "repoId": p.id, "limit": 1 })).await;
    assert_eq!(log["commits"][0]["subject"], "Ajoute le café ☕ — très bien");
    let show = fx.ok("git.show", json!({ "repoId": p.id, "rev": "HEAD" })).await;
    assert_eq!(show["files"][0]["path"], "café ☕.txt");
    let d = fx.ok("git.diff", json!({ "repoId": p.id, "path": "café ☕.txt", "source": "commit", "rev": "HEAD" })).await;
    assert!(d["text"].as_str().unwrap().contains("+un café"));
}

#[tokio::test]
async fn the_changes_of_one_repo_go_one_at_a_time() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    for i in 0..6 {
        fx.write(&p, &format!("f{i}.txt"), "x\n");
    }
    let calls: Vec<_> = (0..6)
        .map(|i| {
            let (engine, conn, id) = (fx.engine.clone(), fx.conn.clone(), p.id.clone());
            tokio::spawn(async move { engine.call(&conn, "git.stage", json!({ "repoId": id, "paths": [format!("f{i}.txt")] })).await })
        })
        .collect();
    for c in calls {
        c.await.unwrap().expect("each stage works, with no lock error of git");
    }
    assert_eq!(fx.git(&p, &["diff", "--cached", "--name-only"]).lines().count(), 6);
}

#[tokio::test]
async fn a_switch_keeps_links_as_links() {
    // Without "shell", git runs in the safe mode. A tracked link must still come back as a link,
    // or git shows it as a changed file (a type change) in a terminal.
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.git(&p, &["switch", "-c", "links"]);
    fx.write(&p, "target.txt", "hello\n");
    std::os::unix::fs::symlink("target.txt", p.root.join("link.txt")).unwrap();
    fx.git(&p, &["add", "target.txt", "link.txt"]);
    fx.git(&p, &["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "a link"]);
    fx.ok("git.switch", json!({ "repoId": p.id, "name": "main" })).await;
    assert!(!p.root.join("link.txt").exists());
    fx.ok("git.switch", json!({ "repoId": p.id, "name": "links" })).await;
    let meta = std::fs::symlink_metadata(p.root.join("link.txt")).unwrap();
    assert!(meta.file_type().is_symlink(), "the link came back as a plain file");
    assert_eq!(fx.git(&p, &["status", "--porcelain"]).trim(), "");
}
