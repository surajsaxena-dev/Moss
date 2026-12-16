//! The Simple mode: the actions of the catalog, Undo, the conflict helper, and
//! the actions that talk to a remote (a bare repo in a temporary folder).

mod common;
use common::*;
use enigma_core::Scope;
use serde_json::{Value, json};

fn run(p: &Proj, action: &str, values: Value) -> Value {
    json!({ "repoId": p.id, "action": action, "values": values })
}

#[tokio::test]
async fn save_all_makes_a_commit_and_undo_takes_it_back() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "a.txt", "a\n");
    fx.write(&p, "README.md", "changed\n");
    let before = fx.git(&p, &["rev-parse", "HEAD"]);
    let r = fx.ok("gitx.run", run(&p, "save.all", json!({ "message": "Save my work" }))).await;
    assert_eq!((r["ok"].clone(), r["actionId"].clone(), r["undo"].clone()), (json!(true), json!("save.all"), json!(true)));
    assert!(r["summary"].as_str().unwrap().contains("2 changed files"), "{r}");
    assert!(r["commands"][0].as_str().unwrap().starts_with("git add --all --"));
    assert!(r["historyId"].as_str().unwrap().starts_with("ga"));
    assert_eq!(fx.git(&p, &["log", "-1", "--format=%s"]).trim(), "Save my work");
    assert_eq!(fx.git(&p, &["status", "--porcelain"]), "");
    // Undo: the repo is as it was before the action. The files keep their changes.
    let u = fx.ok("gitx.undo", json!({ "repoId": p.id })).await;
    assert_eq!((u["ok"].clone(), u["undo"].clone()), (json!(true), json!(false)));
    assert_eq!(fx.git(&p, &["rev-parse", "HEAD"]), before);
    assert_eq!(fx.read(&p, "a.txt"), "a\n");
    assert_eq!(fx.read(&p, "README.md"), "changed\n");
    assert_eq!(fx.git(&p, &["status", "--porcelain"]).lines().count(), 2);
    // Nothing is left to undo.
    assert_eq!(fx.code("gitx.undo", json!({ "repoId": p.id })).await, "E_NOT_FOUND");
    // The action can also be run as "undo.last-action": there is nothing to undo.
    assert_eq!(fx.code("gitx.run", run(&p, "undo.last-action", json!({}))).await, "E_NOT_FOUND");
}

#[tokio::test]
async fn undo_brings_back_a_file_that_was_thrown_away_and_the_branches() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "notes.txt", "my notes\n");
    fx.write(&p, "README.md", "edited\n");
    fx.ok("gitx.run", run(&p, "undo.everything", json!({ "newFiles": true }))).await;
    assert!(!fx.exists(&p, "notes.txt"));
    assert_eq!(fx.read(&p, "README.md"), "hello\n");
    fx.ok("gitx.undo", json!({ "repoId": p.id })).await;
    // The new file comes back from the snapshot (or from the trash), the edit too.
    assert_eq!(fx.read(&p, "notes.txt"), "my notes\n");
    assert_eq!(fx.read(&p, "README.md"), "edited\n");
    // A branch that an action deleted comes back.
    fx.git(&p, &["branch", "side"]);
    fx.ok("gitx.run", run(&p, "ideas.delete", json!({ "branch": "side" }))).await;
    assert_eq!(fx.git(&p, &["branch", "--list", "side"]).trim(), "");
    fx.ok("gitx.undo", json!({ "repoId": p.id })).await;
    assert_eq!(fx.git(&p, &["branch", "--list", "side"]).trim(), "side");
}

#[tokio::test]
async fn a_save_never_takes_a_secret_file() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, ".env", "TOKEN=abc\n");
    fx.write(&p, "a.txt", "a\n");
    fx.ok("gitx.run", run(&p, "save.all", json!({ "message": "Save" }))).await;
    let files = fx.git(&p, &["show", "--name-only", "--format=", "HEAD"]);
    assert_eq!(files.trim(), "a.txt");
    assert_eq!(fx.git(&p, &["status", "--porcelain"]).trim(), "?? .env");
    // Undo does not touch it either, and "throw away" keeps it.
    fx.write(&p, "b.txt", "b\n");
    fx.ok("gitx.run", run(&p, "undo.everything", json!({ "newFiles": true }))).await;
    assert_eq!(fx.read(&p, ".env"), "TOKEN=abc\n");
    assert!(!fx.exists(&p, "b.txt"));
    // Only a secret file changed: there is nothing to save.
    let e = fx.err("gitx.run", run(&p, "save.all", json!({ "message": "Save" }))).await;
    assert_eq!(e.code, "E_INVALID");
    assert!(e.message.contains("Nothing changed"), "{}", e.message);
}

#[tokio::test]
async fn the_catalog_checks_the_action_the_values_and_the_consent() {
    let fx = Fx::new(true);
    let p = fx.bare_project("shop");
    fx.write(&p, "a.txt", "a\n");
    assert_eq!(fx.code("gitx.run", run(&p, "nothing.here", json!({}))).await, "E_INVALID");
    assert_eq!(fx.code("gitx.run", run(&p, "Bad Id", json!({}))).await, "E_INVALID");
    assert_eq!(fx.code("gitx.run", run(&p, "share.get-project", json!({}))).await, "E_INVALID");
    assert_eq!(fx.code("gitx.run", run(&p, "fix.conflicts", json!({}))).await, "E_INVALID");
    let e = fx.err("gitx.run", run(&p, "save.all", json!({}))).await;
    assert_eq!((e.code, e.details.unwrap()), ("E_INVALID", json!({ "field": "message" })));
    assert_eq!(fx.code("gitx.run", json!({ "repoId": p.id, "action": "save.all", "values": { "mes sage": "x" } })).await, "E_INVALID");
    assert_eq!(fx.code("gitx.run", json!({ "repoId": p.id, "action": "save.all", "values": { "message": 5 } })).await, "E_INVALID");
    // A read action needs no consent; a change needs "write".
    let look = fx.ok("gitx.run", run(&p, "look.changes", json!({}))).await;
    assert!(look["output"].as_str().unwrap().contains("main"), "{look}");
    assert_eq!((look["historyId"].clone(), look["undo"].clone()), (Value::Null, json!(false)));
    let e = fx.err("gitx.run", run(&p, "save.all", json!({ "message": "x" }))).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["scope"], "write");
    assert_eq!(fx.git(&p, &["rev-list", "--all", "--count"]).trim(), "0");
    // A folder that is not a repo has no actions, but "Start tracking".
    let plain = fx.dir.path().join("plain");
    std::fs::create_dir(&plain).unwrap();
    let (repo, _) = fx.core.repos.mount(&plain).unwrap();
    let q = Proj { id: repo.id.clone(), root: repo.root.clone() };
    fx.allow(&q, Scope::Write);
    let e = fx.err("gitx.run", run(&q, "look.changes", json!({}))).await;
    assert!(e.message.contains("no git repo"), "{}", e.message);
    fx.ok("gitx.run", run(&q, "setup.track", json!({ "branch": "trunk" }))).await;
    assert_eq!(fx.git(&q, &["branch", "--show-current"]).trim(), "trunk");
    assert_eq!(fx.code("gitx.run", run(&q, "setup.track", json!({ "branch": "-x" }))).await, "E_INVALID");
}

#[tokio::test]
async fn ideas_go_new_rename_delete_and_tags() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.ok("gitx.run", run(&p, "ideas.new", json!({ "name": "login", "go": true }))).await;
    assert_eq!(fx.git(&p, &["branch", "--show-current"]).trim(), "login");
    fx.commit_file(&p, "l.txt", "l\n", "Login");
    fx.ok("gitx.run", run(&p, "ideas.go", json!({ "branch": "main" }))).await;
    fx.ok("gitx.run", run(&p, "ideas.bring-in", json!({ "branch": "login" }))).await;
    assert!(fx.exists(&p, "l.txt"));
    fx.ok("gitx.run", run(&p, "ideas.rename", json!({ "branch": "login", "name": "signin" }))).await;
    assert!(!fx.git(&p, &["branch", "--list", "signin"]).trim().is_empty());
    // The ideas that are done go away together.
    fx.ok("gitx.run", run(&p, "tidy.old-ideas", json!({}))).await;
    assert_eq!(fx.git(&p, &["branch", "--list", "signin"]).trim(), "");
    fx.ok("gitx.run", run(&p, "setup.name-save", json!({ "name": "v1.0.0", "commit": "HEAD", "note": "First release" }))).await;
    assert_eq!(fx.git(&p, &["tag", "--list"]).trim(), "v1.0.0");
    fx.ok("gitx.run", run(&p, "setup.unname-save", json!({ "tag": "v1.0.0" }))).await;
    assert_eq!(fx.git(&p, &["tag", "--list"]).trim(), "");
    // Values that could be read as options, or that are not of this repo, are refused.
    for (action, field, bad) in [("ideas.go", "branch", "--detach"), ("ideas.go", "branch", "-f"), ("ideas.new", "name", "-x"), ("ideas.new", "name", "a..b"), ("setup.name-save", "name", "--force")] {
        let e = fx.err("gitx.run", run(&p, action, json!({ field: bad, "commit": "HEAD" }))).await;
        assert_eq!(e.code, "E_INVALID", "{action} {bad}");
    }
    assert_eq!(fx.code("gitx.run", run(&p, "ideas.delete", json!({ "branch": "main" }))).await, "E_INVALID");
}

#[tokio::test]
async fn history_actions_go_back_reverse_and_restore_a_file() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let first = fx.git(&p, &["rev-parse", "HEAD"]).trim().to_owned();
    fx.commit_file(&p, "a.txt", "one\n", "One");
    fx.commit_file(&p, "a.txt", "two\n", "Two");
    fx.ok("gitx.run", run(&p, "undo.file-from-save", json!({ "commit": "HEAD~1", "file": "a.txt" }))).await;
    assert_eq!(fx.read(&p, "a.txt"), "one\n");
    fx.git(&p, &["reset", "-q", "--hard", "HEAD"]);
    let r = fx.ok("gitx.run", run(&p, "undo.save", json!({ "commit": "HEAD" }))).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(fx.git(&p, &["log", "-1", "--format=%s"]).trim(), "Revert \"Two\"");
    assert_eq!(fx.read(&p, "a.txt"), "one\n");
    fx.ok("gitx.run", run(&p, "undo.last-save", json!({}))).await;
    assert_eq!(fx.git(&p, &["log", "-1", "--format=%s"]).trim(), "Two");
    fx.ok("gitx.run", run(&p, "undo.go-back", json!({ "commit": first, "keep": "keep" }))).await;
    assert_eq!(fx.git(&p, &["rev-parse", "HEAD"]).trim(), first);
    assert!(fx.exists(&p, "a.txt"));
    // "Forget it" is refused while a secret file has changes.
    fx.write(&p, ".env", "A=1\n");
    let e = fx.err("gitx.run", run(&p, "undo.go-back", json!({ "commit": first, "keep": "forget" }))).await;
    assert_eq!(e.code, "E_INVALID");
    assert_eq!(fx.code("gitx.run", run(&p, "undo.go-back", json!({ "commit": "--hard" }))).await, "E_INVALID");
    let e = fx.err("gitx.run", run(&p, "undo.go-back", json!({ "commit": "HEAD", "keep": "bogus" }))).await;
    assert_eq!(e.details.unwrap(), json!({ "field": "keep" }));
}

#[tokio::test]
async fn the_shelf_ignore_and_the_other_tidy_actions() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.write(&p, "README.md", "edited\n");
    fx.write(&p, "new.txt", "new\n");
    fx.ok("gitx.run", run(&p, "tidy.aside", json!({ "message": "Half done", "newFiles": true }))).await;
    assert_eq!(fx.git(&p, &["status", "--porcelain"]), "");
    assert!(fx.git(&p, &["stash", "list"]).contains("Half done"));
    fx.ok("gitx.run", run(&p, "tidy.back", json!({ "stash": "stash@{0}", "remove": true }))).await;
    assert_eq!(fx.read(&p, "README.md"), "edited\n");
    assert_eq!(fx.git(&p, &["stash", "list"]), "");
    fx.ok("gitx.run", run(&p, "tidy.new-files", json!({}))).await;
    assert!(!fx.exists(&p, "new.txt"));
    // "Stop saving" adds a line to .gitignore and takes the path out of the index. The files stay.
    fx.commit_file(&p, "build/out.js", "x\n", "Build output");
    let r = fx.ok("gitx.run", run(&p, "tidy.ignore", json!({ "path": "build/" }))).await;
    assert_eq!((r["undo"].clone(), r["ok"].clone()), (json!(true), json!(true)));
    assert_eq!(fx.read(&p, ".gitignore"), "/build/\n");
    assert!(fx.exists(&p, "build/out.js"));
    assert_eq!(fx.git(&p, &["ls-files", "build"]), "");
    let e = fx.err("gitx.run", run(&p, "tidy.ignore", json!({ "path": "../x" }))).await;
    assert_eq!(e.code, "E_INVALID");
    fx.ok("gitx.undo", json!({ "repoId": p.id })).await;
    assert_eq!(fx.git(&p, &["ls-files", "build"]).trim(), "build/out.js");
    // Reading actions of the catalog.
    for (action, values) in [
        ("look.lines", json!({})),
        ("look.saves", json!({})),
        ("look.one-save", json!({ "commit": "HEAD" })),
        ("look.who-lines", json!({ "file": "README.md" })),
        ("look.ideas", json!({})),
        ("look.places", json!({})),
        ("look.compare", json!({ "from": "HEAD~1", "to": "HEAD" })),
        ("look.file-then", json!({ "commit": "HEAD", "file": "README.md" })),
        ("fix.lost-saves", json!({})),
        ("find.text", json!({ "pattern": "edited" })),
        ("find.text-history", json!({ "pattern": "hello" })),
        ("find.file-saves", json!({ "file": "README.md" })),
        ("find.people", json!({})),
        ("ideas.whats-new", json!({ "branch": "main" })),
    ] {
        let r = fx.ok("gitx.run", run(&p, action, values)).await;
        assert_eq!(r["ok"], true, "{action}: {r}");
        assert_eq!(r["undo"], false);
    }
    let who = fx.ok("gitx.run", run(&p, "look.who-lines", json!({ "file": "build/out.js" }))).await;
    assert!(who["output"].as_str().unwrap().contains("Test"), "{who}");
    let grep = fx.ok("gitx.run", run(&p, "find.text", json!({ "pattern": "edited" }))).await;
    assert!(grep["output"].as_str().unwrap().contains("README.md"), "{grep}");
    // A search text that looks like an option is a text.
    let odd = fx.ok("gitx.run", run(&p, "find.text", json!({ "pattern": "--version" }))).await;
    assert_eq!(odd["output"], "");
    assert!(!odd["output"].as_str().unwrap().contains("git version"));
    let who_am_i = fx.ok("gitx.run", run(&p, "fix.who-am-i", json!({ "name": "Ada Lovelace", "email": "ada@example.com" }))).await;
    assert_eq!(who_am_i["ok"], true);
    assert_eq!(fx.git(&p, &["config", "--local", "user.name"]).trim(), "Ada Lovelace");
    assert_eq!(fx.code("gitx.run", run(&p, "fix.who-am-i", json!({ "name": "-x", "email": "a@b.co" }))).await, "E_INVALID");
}

#[tokio::test]
async fn a_merge_with_a_conflict_is_fixed_with_the_conflict_helper() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.commit_file(&p, "notes.txt", "start\nline two\nend\n", "Notes");
    fx.git(&p, &["switch", "-q", "-c", "other"]);
    fx.commit_file(&p, "notes.txt", "start\nother two\nend\n", "Other");
    fx.git(&p, &["switch", "-q", "main"]);
    fx.commit_file(&p, "notes.txt", "start\nmain two\nend\n", "Main");
    let r = fx.ok("gitx.run", run(&p, "ideas.bring-in", json!({ "branch": "other" }))).await;
    // Git stopped for the conflict: the action ran, and the repo waits for you.
    assert_eq!(r["ok"], false);
    assert_eq!(fx.ok("git.status", json!({ "repoId": p.id })).await["operation"], "merge");
    let c = fx.ok("gitx.conflicts", json!({ "repoId": p.id })).await;
    let file = &c["files"][0];
    assert_eq!(file["path"], "notes.txt");
    assert_eq!(file["note"], Value::Null);
    let block = &file["blocks"][0];
    assert_eq!((block["line"].clone(), block["ours"].clone(), block["theirs"].clone(), block["base"].clone()), (json!(2), json!("main two"), json!("other two"), Value::Null));
    assert_eq!((block["oursLabel"].as_str(), block["theirsLabel"].as_str()), (Some("HEAD"), Some("other")));
    let sha = file["sha"].as_str().unwrap().to_owned();
    assert_eq!(sha.len(), 64);
    // A stale file is not overwritten, and a wrong number of choices is refused.
    let stale = fx.code("gitx.resolve", json!({ "repoId": p.id, "path": "notes.txt", "sha": "0".repeat(64), "choices": ["ours"] })).await;
    assert_eq!(stale, "E_CONFLICT");
    assert_eq!(fx.code("gitx.resolve", json!({ "repoId": p.id, "path": "notes.txt", "sha": sha, "choices": ["ours", "theirs"] })).await, "E_INVALID");
    assert_eq!(fx.code("gitx.resolve", json!({ "repoId": p.id, "path": "notes.txt", "sha": sha })).await, "E_INVALID");
    // The page cannot finish before the conflict is fixed.
    assert_eq!(fx.code("gitx.run", run(&p, "fix.finish", json!({}))).await, "E_INVALID");
    let done = fx.ok("gitx.resolve", json!({ "repoId": p.id, "path": "notes.txt", "sha": sha, "choices": ["both"] })).await;
    assert_eq!(done, json!({ "resolved": true, "left": 0 }));
    assert_eq!(fx.read(&p, "notes.txt"), "start\nmain two\nother two\nend\n");
    let fin = fx.ok("gitx.run", run(&p, "fix.finish", json!({}))).await;
    assert_eq!(fin["ok"], true, "{fin}");
    assert!(!fx.exists(&p, ".git/MERGE_HEAD"));
    assert_eq!(fx.git(&p, &["log", "-1", "--format=%P"]).split_whitespace().count(), 2);
    assert!(!fx.git(&p, &["log", "-1", "--format=%B"]).contains("Conflicts"));
    assert_eq!(fx.ok("gitx.conflicts", json!({ "repoId": p.id })).await, json!({ "files": [] }));
    assert_eq!(fx.code("gitx.resolve", json!({ "repoId": p.id, "path": "notes.txt", "whole": "ours" })).await, "E_INVALID");
}

#[tokio::test]
async fn a_whole_version_stop_and_skip() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.commit_file(&p, "f.txt", "base\n", "Base");
    fx.git(&p, &["switch", "-q", "-c", "other"]);
    fx.commit_file(&p, "f.txt", "other\n", "Other");
    fx.git(&p, &["switch", "-q", "main"]);
    fx.commit_file(&p, "f.txt", "main\n", "Main");
    let r = fx.ok("gitx.run", run(&p, "ideas.bring-in", json!({ "branch": "other" }))).await;
    assert_eq!(r["ok"], false);
    fx.ok("gitx.resolve", json!({ "repoId": p.id, "path": "f.txt", "whole": "theirs" })).await;
    assert_eq!(fx.read(&p, "f.txt"), "other\n");
    // Stop the merge: the branch is as it was.
    let main = fx.git(&p, &["rev-parse", "HEAD"]);
    fx.ok("gitx.run", run(&p, "fix.stop", json!({}))).await;
    assert!(!fx.exists(&p, ".git/MERGE_HEAD"));
    assert_eq!(fx.git(&p, &["rev-parse", "HEAD"]), main);
    assert_eq!(fx.read(&p, "f.txt"), "main\n");
    // A move (rebase) with a conflict: skip the save that conflicts.
    fx.git(&p, &["switch", "-q", "other"]);
    let r = fx.ok("gitx.run", run(&p, "ideas.move-onto", json!({ "onto": "main" }))).await;
    assert_eq!(r["ok"], false);
    assert_eq!(fx.ok("git.status", json!({ "repoId": p.id })).await["operation"], "rebase");
    fx.ok("gitx.run", run(&p, "fix.skip", json!({}))).await;
    assert_eq!(fx.ok("git.status", json!({ "repoId": p.id })).await["operation"], Value::Null);
    assert_eq!(fx.git(&p, &["rev-parse", "HEAD"]), main);
}

#[tokio::test]
async fn a_move_with_commands_to_run_needs_the_consent_shell() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.commit_file(&p, "f.txt", "base\n", "Base");
    fx.git(&p, &["switch", "-q", "-c", "other"]);
    fx.commit_file(&p, "f.txt", "other\n", "Other");
    fx.git(&p, &["switch", "-q", "main"]);
    fx.commit_file(&p, "f.txt", "main\n", "Main");
    fx.git(&p, &["switch", "-q", "other"]);
    fx.ok("gitx.run", run(&p, "ideas.move-onto", json!({ "onto": "main" }))).await;
    // The list of the move got an "exec" line, as an interactive rebase can have.
    let todo = p.root.join(".git/rebase-merge/git-rebase-todo");
    let marker = fx.dir.path().join("exec-ran");
    std::fs::write(&todo, format!("exec touch {}\n", marker.display())).unwrap();
    fx.write(&p, "f.txt", "fixed\n");
    fx.git(&p, &["add", "f.txt"]);
    let e = fx.err("gitx.run", run(&p, "fix.finish", json!({}))).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["scope"], "shell");
    assert!(!marker.exists());
}

#[tokio::test]
async fn merge_drivers_and_filters_do_not_run_in_a_merge_without_the_shell() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let marker = fx.dir.path().join("driver-ran");
    fx.write(&p, ".gitattributes", "*.dat merge=x\n");
    fx.commit_file(&p, "a.dat", "base\n", "Base");
    fx.git(&p, &["switch", "-q", "-c", "other"]);
    fx.commit_file(&p, "a.dat", "other\n", "Other");
    fx.git(&p, &["switch", "-q", "main"]);
    fx.commit_file(&p, "a.dat", "main\n", "Main");
    fx.git(&p, &["config", "--local", "merge.x.driver", &format!("sh -c 'echo ran >> {}; exit 0' -- %A %O %B", marker.display())]);
    let r = fx.ok("gitx.run", run(&p, "ideas.bring-in", json!({ "branch": "other" }))).await;
    // No driver ran. The file is in conflict, never quietly one of the two versions.
    assert!(!marker.exists());
    assert_eq!(r["ok"], false);
    assert_eq!(fx.git(&p, &["diff", "--name-only", "--diff-filter=U"]).trim(), "a.dat");
}

#[tokio::test]
async fn remote_actions_need_the_consent_shell_and_use_the_git_of_the_computer() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    let remote = fx.remote("origin.git");
    fx.git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
    for action in ["share.send", "share.check", "share.get"] {
        let e = fx.err("gitx.run", run(&p, action, json!({ "remote": "origin" }))).await;
        let e = if e.code == "E_INVALID" {
            // "share.get" has no upstream yet: it is blocked, not denied.
            continue;
        } else {
            e
        };
        assert_eq!(e.code, "E_DENIED", "{action}");
        assert_eq!(e.details.unwrap()["scope"], "shell", "{action}");
    }
    fx.allow(&p, Scope::Shell);
    let r = fx.ok("gitx.run", run(&p, "share.send", json!({ "remote": "origin" }))).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(fx.git(&p, &["rev-parse", "main"]), git(&remote, &fx.home, &["rev-parse", "main"]));
    assert_eq!(fx.git(&p, &["rev-parse", "--abbrev-ref", "main@{upstream}"]).trim(), "origin/main");
    // A second clone shares a commit. "Check" fetches it, "Get the latest" brings it in.
    let other = fx.dir.path().join("other");
    git(fx.dir.path(), &fx.home, &["clone", "-q", remote.to_str().unwrap(), "other"]);
    std::fs::write(other.join("theirs.txt"), "from them\n").unwrap();
    git(&other, &fx.home, &["add", "theirs.txt"]);
    git(&other, &fx.home, &["commit", "-q", "-m", "Theirs"]);
    git(&other, &fx.home, &["push", "-q", "origin", "main"]);
    let r = fx.ok("gitx.run", run(&p, "share.check", json!({}))).await;
    assert_eq!(r["ok"], true, "{r}");
    let st = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!((st["behind"].clone(), st["ahead"].clone(), st["upstream"].clone()), (json!(1), json!(0), json!("origin/main")));
    assert!(!fx.exists(&p, "theirs.txt"));
    let r = fx.ok("gitx.run", run(&p, "share.get", json!({ "way": "merge" }))).await;
    assert_eq!((r["ok"].clone(), r["undo"].clone()), (json!(true), json!(true)));
    assert_eq!(fx.read(&p, "theirs.txt"), "from them\n");
    // Undo takes the pull back.
    fx.ok("gitx.undo", json!({ "repoId": p.id })).await;
    assert!(!fx.exists(&p, "theirs.txt"));
    // Sharing again sends nothing new, and a rebase pull works.
    fx.commit_file(&p, "mine.txt", "mine\n", "Mine");
    let r = fx.ok("gitx.run", run(&p, "share.get", json!({ "way": "rebase" }))).await;
    assert_eq!(r["ok"], true, "{r}");
    fx.ok("gitx.run", run(&p, "share.send", json!({ "remote": "origin" }))).await;
    assert_eq!(fx.git(&p, &["rev-parse", "main"]), git(&remote, &fx.home, &["rev-parse", "main"]));
    // Tags go to the remote too.
    fx.git(&p, &["tag", "v1"]);
    fx.ok("gitx.run", run(&p, "share.tags", json!({ "remote": "origin" }))).await;
    assert_eq!(git(&remote, &fx.home, &["tag", "--list"]).trim(), "v1");
}

#[tokio::test]
async fn an_action_that_can_replace_shared_work_asks_first() {
    // The dialog says no: nothing is sent.
    let fx = Fx::new(false);
    let p = fx.project("shop");
    fx.allow(&p, Scope::Shell);
    let remote = fx.remote("origin.git");
    fx.git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
    fx.git(&p, &["push", "-q", "-u", "origin", "main"]);
    fx.git(&p, &["switch", "-q", "-c", "old"]);
    fx.git(&p, &["push", "-q", "origin", "old"]);
    fx.git(&p, &["switch", "-q", "main"]);
    fx.git(&p, &["commit", "-q", "--amend", "-m", "Changed history"]);
    let before = git(&remote, &fx.home, &["rev-parse", "main"]);
    assert_eq!(fx.code("gitx.run", run(&p, "share.replace", json!({ "remote": "origin" }))).await, "E_CONFIRM_DENIED");
    assert_eq!(fx.code("gitx.run", run(&p, "share.delete-there", json!({ "remote": "origin", "branch": "old" }))).await, "E_CONFIRM_DENIED");
    assert_eq!(git(&remote, &fx.home, &["rev-parse", "main"]), before);
    assert!(git(&remote, &fx.home, &["branch", "--list", "old"]).contains("old"));
    // The dialog says yes.
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.allow(&p, Scope::Shell);
    let remote = fx.remote("origin.git");
    fx.git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
    fx.git(&p, &["push", "-q", "-u", "origin", "main"]);
    fx.git(&p, &["branch", "old"]);
    fx.git(&p, &["push", "-q", "origin", "old"]);
    fx.git(&p, &["commit", "-q", "--amend", "-m", "Changed history"]);
    let r = fx.ok("gitx.run", run(&p, "share.replace", json!({ "remote": "origin" }))).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(git(&remote, &fx.home, &["log", "-1", "--format=%s", "main"]).trim(), "Changed history");
    let r = fx.ok("gitx.run", run(&p, "share.delete-there", json!({ "remote": "origin", "branch": "old" }))).await;
    assert_eq!(r["ok"], true, "{r}");
    assert_eq!(git(&remote, &fx.home, &["branch", "--list", "old"]).trim(), "");
    assert_eq!(fx.code("gitx.run", run(&p, "share.delete-there", json!({ "remote": "origin", "branch": "--all" }))).await, "E_INVALID");
}

#[tokio::test]
async fn a_transport_helper_never_runs_not_even_when_the_repo_config_allows_it() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.allow(&p, Scope::Shell);
    let marker = fx.dir.path().join("ext-ran");
    fx.git(&p, &["remote", "add", "evil", &format!("ext::sh -c touch% {}", marker.display())]);
    fx.git(&p, &["config", "--local", "protocol.ext.allow", "always"]);
    // The control: plain git, with this config, runs the program of the address.
    let plain = std::process::Command::new("git")
        .current_dir(&p.root)
        .args(["fetch", "evil"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("HOME", &fx.home)
        .output()
        .unwrap();
    let _ = plain;
    assert!(marker.exists(), "the control did not run the helper: the test would prove nothing");
    std::fs::remove_file(&marker).unwrap();
    let r = fx.ok("gitx.run", run(&p, "share.check", json!({}))).await;
    assert_eq!(r["ok"], false, "{r}");
    assert!(!marker.exists(), "a transport helper ran");
    // An address of that kind cannot be added through the catalog either.
    let e = fx.err("gitx.run", run(&p, "share.add-place", json!({ "name": "evil2", "url": "ext::sh -c id" }))).await;
    assert_eq!(e.details.unwrap(), json!({ "field": "url" }));
}
