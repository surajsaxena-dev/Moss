//! Tests of the proof runs: real folders, real files and real processes.

use super::*;
use enigma_net::MemoryVault;
use enigma_core::bus::EventFrame;
use enigma_core::host::{BoxFuture, Host};
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, CoreOptions, Engine};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use tempfile::TempDir;

const SECRET: &str = "sk-live-proof-0123456789";

/// A host that counts its dialogs.
struct CountingHost {
    allow: bool,
    asked: AtomicUsize,
    last: Mutex<Option<Confirm>>,
}

impl Host for CountingHost {
    fn confirm(&self, ask: Confirm) -> BoxFuture<bool> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        *self.last.lock().unwrap() = Some(ask);
        let allow = self.allow;
        Box::pin(async move { allow })
    }

    fn choose_folder(&self, _message: String) -> BoxFuture<Option<PathBuf>> {
        Box::pin(async { None })
    }
}

struct Kit {
    engine: Engine,
    core: Arc<Core>,
    conn: Arc<Conn>,
    repo: Repo,
    proofs: Arc<Proofs>,
    vault: Arc<MemoryVault>,
    host: Arc<CountingHost>,
    events: Arc<Mutex<Vec<EventFrame>>>,
    project: TempDir,
    _data: TempDir,
}

impl Kit {
    async fn new() -> Self {
        Self::with(true, |_| {}).await
    }

    /// A project with the consent "shell". `setup` puts files in it first.
    async fn with(allow: bool, setup: impl FnOnce(&Path)) -> Self {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        setup(project.path());
        Self::build(project, data, allow, None, Options { chrome: Arc::new(|| None), ..Options::default() }).await
    }

    async fn build(project: TempDir, data: TempDir, allow: bool, data_dir: Option<PathBuf>, options: Options) -> Self {
        let host = Arc::new(CountingHost { allow, asked: AtomicUsize::new(0), last: Mutex::new(None) });
        let core = Core::new(CoreOptions {
            data_dir: data_dir.unwrap_or_else(|| data.path().join("enigma")),
            home: data.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: host.clone(),
        })
        .unwrap();
        let (repo, _) = core.repos.mount(project.path()).unwrap();
        core.repos.set(&repo.id, Scope::Shell, true).unwrap();
        let vault = Arc::new(MemoryVault::new());
        let mut r = Registry::new();
        let proofs = register_with(&mut r, &core, vault.clone(), options);
        let events = Arc::new(Mutex::new(Vec::new()));
        let mut rx = core.bus.subscribe();
        let sink = events.clone();
        tokio::spawn(async move {
            while let Ok(e) = rx.recv().await {
                sink.lock().unwrap().push(e);
            }
        });
        Self { engine: Engine::new(core.clone(), r), core, conn: Conn::new(), repo, proofs, vault, host, events, project, _data: data }
    }

    async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.engine.call(&self.conn, name, args).await
    }

    async fn run(&self, changes: Value, command: &str) -> Result<String> {
        let out = self
            .call("proof.run", json!({ "repoId": self.repo.id, "changes": changes, "command": command }))
            .await?;
        Ok(out["proofId"].as_str().unwrap().to_owned())
    }

    fn proof_events(&self, id: &str) -> Vec<Value> {
        self.events
            .lock()
            .unwrap()
            .iter()
            .filter(|e| e.event == "proof.event" && e.data["id"] == id)
            .map(|e| e.data.clone())
            .collect()
    }

    async fn until<T>(&self, what: &str, mut f: impl FnMut() -> Option<T>) -> T {
        for _ in 0..600 {
            if let Some(v) = f() {
                return v;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("timeout: {what}");
    }

    async fn result(&self, id: &str) -> Value {
        self.until("the result", || self.proof_events(id).into_iter().find(|d| d["kind"] == "result")).await
    }

    async fn cleaned(&self, id: &str) {
        self.until("the clean step", || {
            self.proof_events(id).into_iter().find(|d| d["kind"] == "step" && d["step"] == "clean" && d["state"] != "running")
        })
        .await;
    }

    fn output(&self, id: &str) -> String {
        self.proof_events(id).iter().filter(|d| d["kind"] == "output").map(|d| d["text"].as_str().unwrap().to_owned()).collect()
    }

    fn proof_dir(&self, id: &str) -> PathBuf {
        self.core.data_dir.join("assist").join("proof").join(id)
    }

    fn snapshot(&self) -> BTreeMap<String, String> {
        let mut out = BTreeMap::new();
        let mut stack = vec![self.project.path().to_path_buf()];
        while let Some(dir) = stack.pop() {
            for e in std::fs::read_dir(&dir).unwrap().flatten() {
                let p = e.path();
                let rel = p.strip_prefix(self.project.path()).unwrap().to_string_lossy().into_owned();
                let t = e.file_type().unwrap();
                if t.is_dir() {
                    stack.push(p);
                } else if t.is_symlink() {
                    out.insert(rel, format!("-> {}", std::fs::read_link(&p).unwrap().display()));
                } else {
                    out.insert(rel, std::fs::read_to_string(&p).unwrap_or_default());
                }
            }
        }
        out
    }
}

fn alive(pid: i32) -> bool {
    // SAFETY: kill with signal 0 only checks that the process exists.
    unsafe { libc::kill(pid, 0) == 0 }
}

fn code(r: Result<impl std::fmt::Debug>) -> String {
    r.unwrap_err().code.to_owned()
}

#[tokio::test]
async fn runs_a_command_in_a_scratch_copy_with_the_changes_and_the_project_stays_the_same() {
    let kit = Kit::with(true, |root| {
        std::fs::create_dir_all(root.join("src/api")).unwrap();
        std::fs::write(root.join("src/api/orders.ts"), "old orders\n").unwrap();
        std::fs::write(root.join("README.md"), "readme\n").unwrap();
        std::fs::write(root.join("note.txt"), format!("value {SECRET}\n")).unwrap();
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::os::unix::fs::symlink("src/api", root.join("lib")).unwrap();
    })
    .await;
    kit.vault.set("demo", SECRET.as_bytes()).unwrap();
    let before = kit.snapshot();
    let command = "cat src/api/orders.ts src/new/added.ts lib/orders.ts note.txt; test ! -e README.md && echo readme-gone; test ! -e .git && echo no-git; \
                   echo '      Tests  3 passed | 1 skipped (4)'; pwd";
    let id = kit
        .run(
            json!([
                { "path": "src/api/orders.ts", "content": "new orders\n" },
                { "path": "src/new/added.ts", "content": "added\n" },
                { "path": "README.md", "content": null },
            ]),
            command,
        )
        .await
        .unwrap();
    assert!(valid_id("pf", &id));
    let done = kit.result(&id).await;
    assert_eq!(done["exitCode"], 0, "{}", kit.output(&id));
    assert_eq!(done["state"], "done");
    assert!(done["signal"].is_null());
    assert!(done["durationMs"].is_u64());
    assert_eq!(done["summary"], json!({ "passed": 3, "failed": 0, "skipped": 1 }));
    kit.cleaned(&id).await;
    let steps: Vec<String> = kit
        .proof_events(&id)
        .iter()
        .filter(|d| d["kind"] == "step")
        .map(|d| format!("{}:{}", d["step"].as_str().unwrap(), d["state"].as_str().unwrap()))
        .collect();
    assert_eq!(
        steps,
        ["copy:running", "copy:done", "apply:running", "apply:done", "run:running", "run:done", "clean:running", "clean:done"]
    );
    let out = kit.output(&id);
    // The command saw the changes, the link, no git folder.
    assert!(out.contains("new orders\nadded\nnew orders\n"), "{out}");
    assert!(out.contains("readme-gone") && out.contains("no-git"), "{out}");
    // The masks of the vault: the secret is in the file, never in the output.
    assert!(out.contains("value ••••••"), "{out}");
    assert!(!serde_json::to_string(&kit.proof_events(&id)).unwrap().contains(SECRET));
    // The command ran in the copy, in the data folder of Moss.
    assert!(out.contains("/assist/proof/") && out.contains("/repo"), "{out}");
    // The project did not change, and nothing of the run stays on disk.
    assert_eq!(kit.snapshot(), before);
    assert!(!kit.proof_dir(&id).exists());
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    let proof = &got["proof"];
    assert_eq!(proof["id"], id.as_str());
    assert_eq!(proof["repoId"], kit.repo.id.as_str());
    assert_eq!(proof["state"], "done");
    assert_eq!(proof["files"], 3);
    assert_eq!(proof["exitCode"], 0);
    assert!(proof["output"].as_str().unwrap().contains("Tests  3 passed | 1 skipped (4)"));
    assert!(!proof["output"].as_str().unwrap().contains(SECRET));
    assert!(proof["browser"].is_null());
    assert!(proof["startedAt"].as_str().unwrap().ends_with('Z'));
    assert!(proof["endedAt"].is_string());
    assert_eq!(proof["steps"].as_array().unwrap().len(), 4);
    // One dialog, with the words of the run.
    assert_eq!(kit.host.asked.load(Ordering::SeqCst), 1);
    let dialog = kit.host.last.lock().unwrap().clone().unwrap();
    assert_eq!(dialog.title, "Run a proof in a scratch copy");
    assert_eq!(dialog.action, "Run proof");
    assert!(dialog.message.contains("Try 3 changed files in a scratch copy of"));
    assert!(dialog.message.contains("Command: cat src/api/orders.ts"));
    assert!(dialog.message.contains("The copy is in the data folder of Moss."));
    assert!(dialog.message.contains("The project does not change."));
    assert!(dialog.message.len() <= 600, "{}", dialog.message.len());
}

#[tokio::test]
async fn needs_the_consent_shell_before_any_dialog() {
    let kit = Kit::new().await;
    kit.core.repos.set(&kit.repo.id, Scope::Shell, false).unwrap();
    let err = kit.run(json!([]), "true").await.unwrap_err();
    assert_eq!(err.code, "E_DENIED");
    assert_eq!(err.details.unwrap()["scope"], "shell");
    assert_eq!(kit.host.asked.load(Ordering::SeqCst), 0);
    assert!(!kit.core.data_dir.join("assist").join("proof").exists());
}

#[tokio::test]
async fn a_no_in_the_dialog_stops_the_run_before_anything_is_copied() {
    let kit = Kit::with(false, |_| {}).await;
    let err = kit.run(json!([]), "true").await.unwrap_err();
    assert_eq!(err.code, "E_CONFIRM_DENIED");
    assert_eq!(kit.host.asked.load(Ordering::SeqCst), 1);
    assert!(std::fs::read_dir(kit.core.data_dir.join("assist/proof")).map_or(true, |mut d| d.next().is_none()));
}

#[tokio::test]
async fn refuses_bad_paths_secret_files_the_git_folder_and_links_that_leave_the_project() {
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("x.ts"), "outside").unwrap();
    let out_path = outside.path().to_path_buf();
    let kit = Kit::with(true, move |root| {
        std::os::unix::fs::symlink(&out_path, root.join("outside")).unwrap();
        std::os::unix::fs::symlink("nowhere", root.join("dangling")).unwrap();
    })
    .await;
    let k = &kit;
    let run = |path: &str, content: Value| {
        let changes = json!([{ "path": path, "content": content }]);
        async move { k.run(changes, "true").await }
    };
    assert_eq!(code(run("../escape.ts", json!("x")).await), "E_PATH");
    assert_eq!(code(run("src/../../escape.ts", json!("x")).await), "E_PATH");
    assert_eq!(code(run("/etc/hosts", json!("x")).await), "E_PATH");
    assert_eq!(code(run(".env", json!("x")).await), "E_SECRET_FILE");
    assert_eq!(code(run("config/.ENV", json!("x")).await), "E_SECRET_FILE");
    assert_eq!(code(run("keys/server.pem", json!("x")).await), "E_SECRET_FILE");
    assert_eq!(code(run(".git/config", json!("x")).await), "E_PATH");
    assert_eq!(code(run("outside/x.ts", json!("x")).await), "E_PATH");
    assert_eq!(code(run("outside", json!("x")).await), "E_PATH");
    assert_eq!(code(run("dangling", json!("x")).await), "E_PATH");
    assert_eq!(code(run("missing.ts", Value::Null).await), "E_NOT_FOUND");
    assert_eq!(code(run("a.ts", json!("text with a \0 byte")).await), "E_INVALID");
    let two = json!([{ "path": "src/a.ts", "content": "1" }, { "path": "SRC/A.ts", "content": "2" }]);
    assert_eq!(code(kit.run(two, "true").await), "E_INVALID");
    // A missing "content" is not a removal.
    let missing = json!([{ "path": "a.ts" }]);
    assert_eq!(code(kit.run(missing, "true").await), "E_INVALID");
    let many: Vec<Value> = (0..51).map(|i| json!({ "path": format!("f{i}.txt"), "content": "x" })).collect();
    assert_eq!(code(kit.run(json!(many), "true").await), "E_INVALID");
    assert_eq!(code(kit.run(json!([]), "").await), "E_INVALID");
    assert_eq!(code(kit.run(json!([]), &"x".repeat(1001)).await), "E_INVALID");
    // The address of a dev server is checked before Chrome is.
    let args = |url: &str| json!({ "repoId": kit.repo.id, "changes": [], "command": "true", "browser": { "serve": "true", "url": url } });
    assert_eq!(code(kit.call("proof.run", args("http://example.com:8080/")).await), "E_INVALID");
    assert_eq!(code(kit.call("proof.run", args("http://127.0.0.1:8080/")).await), "E_UNAVAILABLE");
    let bad_time = json!({ "repoId": kit.repo.id, "changes": [], "command": "true", "timeoutMs": 10 });
    assert_eq!(code(kit.call("proof.run", bad_time).await), "E_INVALID");
    let unknown = json!({ "repoId": kit.repo.id, "changes": [], "command": "true", "extra": 1 });
    assert_eq!(code(kit.call("proof.run", unknown).await), "E_INVALID");
    // Nothing reached the folder outside, no dialog was shown, no copy was made.
    assert_eq!(std::fs::read_to_string(outside.path().join("x.ts")).unwrap(), "outside");
    assert_eq!(std::fs::read_dir(outside.path()).unwrap().count(), 1);
    assert_eq!(kit.host.asked.load(Ordering::SeqCst), 0);
    assert!(!kit.core.data_dir.join("assist").join("proof").exists());
}

#[tokio::test]
async fn fails_a_command_with_its_exit_code_and_stops_one_at_its_time_limit() {
    let kit = Kit::new().await;
    let id = kit.run(json!([]), "echo '  1 passing (2ms)'; echo '  2 failing'; exit 3").await.unwrap();
    let done = kit.result(&id).await;
    assert_eq!(done["exitCode"], 3);
    assert_eq!(done["state"], "failed");
    assert_eq!(done["summary"], json!({ "passed": 1, "failed": 2, "skipped": 0 }));
    assert_eq!(done["message"], "The command ended with code 3.");
    kit.cleaned(&id).await;

    let args = json!({ "repoId": kit.repo.id, "changes": [], "command": "sleep 30", "timeoutMs": 1000 });
    let slow = kit.call("proof.run", args).await.unwrap()["proofId"].as_str().unwrap().to_owned();
    let done = kit.result(&slow).await;
    assert!(done["exitCode"].is_null());
    assert_eq!(done["signal"], "SIGTERM");
    assert_eq!(done["state"], "failed");
    assert!(done["message"].as_str().unwrap().contains("took more than 1 second"), "{done}");
    kit.cleaned(&slow).await;
    assert!(!kit.proof_dir(&slow).exists());
}

#[tokio::test]
async fn stops_a_long_command_and_its_process_group_and_allows_one_run_for_each_project() {
    let kit = Kit::new().await;
    let id = kit.run(json!([]), "sleep 300 & echo \"child:$! shell:$$\"; wait").await.unwrap();
    let re = regex::Regex::new(r"child:(\d+) shell:(\d+)").unwrap();
    let pids = kit.until("the pids", || re.captures(&kit.output(&id)).map(|c| (c[1].parse::<i32>().unwrap(), c[2].parse::<i32>().unwrap()))).await;
    assert!(alive(pids.0));
    // One run for each project at a time, and no dialog for the one that is refused.
    assert_eq!(code(kit.run(json!([]), "true").await), "E_CONFLICT");
    assert_eq!(kit.host.asked.load(Ordering::SeqCst), 1);
    assert_eq!(kit.call("proof.cancel", json!({ "proofId": id })).await.unwrap(), json!({ "cancelled": true }));
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "cancelled");
    assert_eq!(done["message"], "You stopped the proof run.");
    kit.until("the process group to stop", || (!alive(pids.0) && !alive(pids.1)).then_some(())).await;
    kit.cleaned(&id).await;
    assert!(!kit.proof_dir(&id).exists());
    assert_eq!(kit.call("proof.cancel", json!({ "proofId": id })).await.unwrap(), json!({ "cancelled": false }));
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    assert_eq!(got["proof"]["state"], "cancelled");
    // A stop before the first result: no counts at all.
    assert!(got["proof"]["summary"].is_null(), "{got}");
}

/// The states that the page must read before the counts: the counts of a run that did not end
/// well are only a part of the story. (The page maps these in `proofVerdict`.)
#[tokio::test]
async fn the_state_of_a_run_comes_first_and_its_counts_are_a_detail() {
    let kit = Kit::new().await;
    // A stop after three passing tests: the counts say 3 passed and 0 failed, the state says stopped.
    let pass = "'--- PASS: TestOne (0.00s)' '--- PASS: TestTwo (0.00s)' '--- PASS: TestThree (0.00s)'";
    let id = kit.run(json!([]), &format!("printf '%s\\n' {pass}; sleep 300")).await.unwrap();
    kit.until("three passes", || (kit.output(&id).matches("--- PASS").count() == 3).then_some(())).await;
    assert_eq!(kit.call("proof.cancel", json!({ "proofId": id })).await.unwrap(), json!({ "cancelled": true }));
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "cancelled");
    assert_eq!(done["summary"], json!({ "passed": 3, "failed": 0, "skipped": 0 }));
    kit.cleaned(&id).await;
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    let run = got["proof"]["steps"].as_array().unwrap().iter().find(|s| s["step"] == "run").cloned().unwrap();
    assert_eq!(run["state"], "failed");
    assert_eq!(run["message"], "You stopped the proof run.");

    // A process that fails with no failed test: the summary says 5 passed and 0 failed.
    let id = kit.run(json!([]), "echo '      Tests  5 passed (5)'; echo 'Error: an unhandled rejection'; exit 1").await.unwrap();
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "failed");
    assert_eq!(done["exitCode"], 1);
    assert_eq!(done["summary"], json!({ "passed": 5, "failed": 0, "skipped": 0 }));
    assert_eq!(done["message"], "The command ended with code 1.");
    kit.cleaned(&id).await;

    // A command that ends well and says nothing about tests: done, with no counts.
    let id = kit.run(json!([]), "echo built").await.unwrap();
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "done");
    assert_eq!(done["exitCode"], 0);
    assert!(done["summary"].is_null(), "{done}");
    kit.cleaned(&id).await;
}

/// The receipt binds a result to what the run tested: the kept hunks on their base, the project
/// and the toolchain. A change of any of them makes the result out of date.
#[tokio::test]
async fn a_receipt_binds_the_result_to_the_change_the_project_and_the_toolchain() {
    use std::os::unix::fs::PermissionsExt;
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(project.path().join("src")).unwrap();
    std::fs::write(project.path().join("src/a.ts"), "old\n").unwrap();
    // A program of the toolchain, on the search path of the runs.
    let bin = data.path().join("home/.local/bin");
    std::fs::create_dir_all(&bin).unwrap();
    let tool = bin.join("moss-proof-tool");
    std::fs::write(&tool, "#!/bin/sh\necho tool 1\n").unwrap();
    std::fs::set_permissions(&tool, std::fs::Permissions::from_mode(0o755)).unwrap();
    let options = Options { chrome: Arc::new(|| None), tools: &["moss-proof-tool"], ..Options::default() };
    let kit = Kit::build(project, data, true, None, options).await;
    let changes = json!([{ "path": "src/a.ts", "content": "new\n" }]);
    let id = kit.run(changes.clone(), "moss-proof-tool").await.unwrap();
    assert_eq!(kit.result(&id).await["state"], "done", "{}", kit.output(&id));
    assert!(kit.output(&id).contains("tool 1"));
    kit.cleaned(&id).await;
    let receipt = kit.call("proof.get", json!({ "proofId": id })).await.unwrap()["proof"]["receipt"].clone();
    for part in ["patch", "checks", "base", "toolchain"] {
        assert_eq!(receipt[part].as_str().map(str::len), Some(64), "{receipt}");
    }

    let check = |changes: Value| kit.call("proof.check", json!({ "proofId": id, "changes": changes }));
    let fresh = json!({ "bound": true, "stale": [] });
    assert_eq!(check(changes.clone()).await.unwrap(), fresh);
    // Another hunk, a file more or a file less: the patch changed.
    assert_eq!(check(json!([{ "path": "src/a.ts", "content": "newer\n" }])).await.unwrap()["stale"], json!(["patch"]));
    assert_eq!(check(json!([])).await.unwrap()["stale"], json!(["patch"]));
    // The base: a file of the project comes. The same project again matches again.
    std::fs::write(kit.project.path().join("src/b.ts"), "b\n").unwrap();
    assert_eq!(check(changes.clone()).await.unwrap()["stale"], json!(["base"]));
    std::fs::remove_file(kit.project.path().join("src/b.ts")).unwrap();
    assert_eq!(check(changes.clone()).await.unwrap(), fresh);
    // The toolchain: a new version of a program.
    std::fs::write(&tool, "#!/bin/sh\necho tool 2, a new version\n").unwrap();
    assert_eq!(check(changes.clone()).await.unwrap()["stale"], json!(["toolchain"]));
    // The checks of the changes hold, and an unknown run is not found.
    assert_eq!(code(check(json!([{ "path": "../escape.ts", "content": "x" }])).await), "E_PATH");
    assert_eq!(code(kit.call("proof.check", json!({ "proofId": "pf_000000000000", "changes": [] })).await), "E_NOT_FOUND");
    // The check reads, and never writes: the project has only its own files.
    assert_eq!(kit.snapshot().keys().collect::<Vec<_>>(), ["src/a.ts"]);
}

#[tokio::test]
async fn runs_two_projects_at_once_and_no_more() {
    let kit = Kit::new().await;
    let other = tempfile::tempdir().unwrap();
    let third = tempfile::tempdir().unwrap();
    let (r2, _) = kit.core.repos.mount(other.path()).unwrap();
    let (r3, _) = kit.core.repos.mount(third.path()).unwrap();
    kit.core.repos.set(&r2.id, Scope::Shell, true).unwrap();
    kit.core.repos.set(&r3.id, Scope::Shell, true).unwrap();
    let a = kit.run(json!([]), "sleep 20").await.unwrap();
    let b = kit.call("proof.run", json!({ "repoId": r2.id, "changes": [], "command": "sleep 20" })).await.unwrap();
    let b = b["proofId"].as_str().unwrap().to_owned();
    let third_run = kit.call("proof.run", json!({ "repoId": r3.id, "changes": [], "command": "true" })).await;
    assert_eq!(code(third_run), "E_LIMIT");
    for id in [&a, &b] {
        kit.call("proof.cancel", json!({ "proofId": id })).await.unwrap();
        kit.result(id).await;
        kit.cleaned(id).await;
    }
}

#[tokio::test]
async fn gives_the_command_the_small_environment_of_a_terminal() {
    let kit = Kit::new().await;
    // SAFETY: the name is only for this test; no other test reads it.
    unsafe {
        std::env::set_var("MOSS_PROOF_TEST_SECRET", "hunter2-hunter2");
        std::env::set_var("SSH_AUTH_SOCK", "/tmp/not-a-real-agent.sock");
        std::env::set_var("ANTHROPIC_API_KEY", "sk-ant-should-not-pass");
    }
    kit.vault.set("assist.claude.default.api-key", SECRET.as_bytes()).unwrap();
    let id = kit.run(json!([]), "env | sort").await.unwrap();
    let done = kit.result(&id).await;
    assert_eq!(done["exitCode"], 0);
    let out = kit.output(&id);
    assert!(out.contains("CI=true") && out.contains("NO_COLOR=1") && out.contains("TERM=dumb"), "{out}");
    assert!(out.contains(&format!("MOSS_PROOF={id}")), "{out}");
    assert!(out.contains(&format!("HOME={}", kit.core.home.display())), "{out}");
    assert!(out.contains("PATH=") && out.contains("/usr/bin"), "{out}");
    for never in ["MOSS_PROOF_TEST_SECRET", "hunter2", "SSH_AUTH_SOCK", "ANTHROPIC_API_KEY", "sk-ant-should-not-pass", SECRET] {
        assert!(!out.contains(never), "{never} in {out}");
    }
    kit.cleaned(&id).await;
}

#[tokio::test]
async fn masks_a_secret_that_comes_in_two_pieces() {
    let kit = Kit::new().await;
    kit.vault.set("demo", SECRET.as_bytes()).unwrap();
    // The secret is in two writes, with a pause between them.
    let command = format!("printf 'start {}'; sleep 0.4; printf '{} end\\n'", &SECRET[..10], &SECRET[10..]);
    let id = kit.run(json!([]), &command).await.unwrap();
    kit.result(&id).await;
    let out = kit.output(&id);
    assert!(out.contains("start ••••••"), "{out}");
    assert!(!out.contains("0123456789") && !out.contains("sk-live"), "{out}");
    assert!(out.contains("end"));
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    assert!(!got["proof"]["output"].as_str().unwrap().contains("sk-live"));
    kit.cleaned(&id).await;
}

#[tokio::test]
async fn stops_when_the_consent_shell_ends_and_when_the_screen_goes_away() {
    let kit = Kit::new().await;
    let id = kit.run(json!([]), "sleep 60").await.unwrap();
    kit.until("the run", || kit.proof_events(&id).into_iter().find(|d| d["step"] == "run" && d["state"] == "running")).await;
    kit.core.repos.set(&kit.repo.id, Scope::Shell, false).unwrap();
    kit.core.repo_closed(&kit.repo.id, Some(Scope::Shell));
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "cancelled");
    assert_eq!(done["message"], "The consent \"shell\" of the project ended.");
    kit.cleaned(&id).await;

    kit.core.repos.set(&kit.repo.id, Scope::Shell, true).unwrap();
    let id = kit.run(json!([]), "sleep 60").await.unwrap();
    kit.until("the run", || kit.proof_events(&id).into_iter().find(|d| d["step"] == "run" && d["state"] == "running")).await;
    kit.engine.disconnect(&kit.conn);
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "cancelled");
    assert_eq!(done["message"], "The screen of this run went away.");
    kit.cleaned(&id).await;

    // A project that leaves the list stops its runs too.
    kit.core.repos.set(&kit.repo.id, Scope::Shell, true).unwrap();
    let conn2 = Conn::new();
    let out = kit.engine.call(&conn2, "proof.run", json!({ "repoId": kit.repo.id, "changes": [], "command": "sleep 60" })).await.unwrap();
    let id = out["proofId"].as_str().unwrap().to_owned();
    kit.until("the run", || kit.proof_events(&id).into_iter().find(|d| d["step"] == "run" && d["state"] == "running")).await;
    kit.core.repo_closed(&kit.repo.id, None);
    let done = kit.result(&id).await;
    assert_eq!(done["message"], "The project is not open now.");
    kit.cleaned(&id).await;
}

#[tokio::test]
async fn refuses_a_data_folder_inside_the_project_and_unknown_ids() {
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let inside = project.path().join(".moss-data");
    let kit = Kit::build(project, data, true, Some(inside), Options { chrome: Arc::new(|| None), ..Options::default() }).await;
    assert_eq!(code(kit.run(json!([]), "true").await), "E_INVALID");

    let kit = Kit::new().await;
    for call in ["proof.get", "proof.cancel"] {
        assert_eq!(code(kit.call(call, json!({ "proofId": "pf_abcdef123456" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call(call, json!({ "proofId": "nope" })).await), "E_INVALID");
    }
    assert_eq!(code(kit.call("proof.shot", json!({ "proofId": "pf_abcdef123456", "name": "shot-1.png" })).await), "E_NOT_FOUND");
    assert_eq!(code(kit.call("proof.shot", json!({ "proofId": "pf_abcdef123456", "name": "../x" })).await), "E_INVALID");
    // A run with no browser has no screenshot.
    let id = kit.run(json!([]), "true").await.unwrap();
    kit.result(&id).await;
    assert_eq!(code(kit.call("proof.shot", json!({ "proofId": id, "name": "shot-1.png" })).await), "E_NOT_FOUND");
    kit.cleaned(&id).await;
}

#[tokio::test]
async fn a_large_output_keeps_its_end_and_a_flood_names_what_it_left_out() {
    let kit = Kit::new().await;
    // 3 MB of output.
    let id = kit.run(json!([]), "head -c 3000000 /dev/zero | tr '\\0' 'a'; echo; echo the-end").await.unwrap();
    let done = kit.result(&id).await;
    assert_eq!(done["exitCode"], 0);
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    let out = got["proof"]["output"].as_str().unwrap();
    assert!(out.len() <= MAX_OUTPUT);
    assert!(out.ends_with("the-end\n"));
    // The events carry the output in batches, and say what a flood left out.
    let texts: Vec<String> = kit.proof_events(&id).iter().filter(|d| d["kind"] == "output").map(|d| d["text"].as_str().unwrap().to_owned()).collect();
    assert!(texts.iter().all(|t| t.len() <= MAX_BATCH + 100), "an event is too large");
    assert!(texts.concat().ends_with("the-end\n"));
    kit.cleaned(&id).await;
}

#[tokio::test]
async fn removes_what_old_runs_left_and_the_screenshots_after_24_hours() {
    let kit = Kit::new().await;
    let base = kit.core.data_dir.join("assist/proof");
    let make = |id: &str, parts: &[&str]| {
        for part in parts {
            std::fs::create_dir_all(base.join(id).join(part)).unwrap();
            std::fs::write(base.join(id).join(part).join("x"), "x").unwrap();
        }
    };
    make("pf_leftover1111", &["repo", "chrome", "shots"]);
    make("pf_leftover2222", &["repo"]);
    make("pf_leftover3333", &["shots"]);
    std::fs::create_dir_all(base.join("not-a-proof")).unwrap();
    let old = SystemTime::now() - Duration::from_secs(25 * 60 * 60);
    std::fs::File::open(base.join("pf_leftover3333/shots")).unwrap().set_modified(old).unwrap();
    kit.proofs.sweep().await;
    // A copy and a Chrome profile go; fresh screenshots stay; old screenshots go.
    let names: Vec<String> = std::fs::read_dir(base.join("pf_leftover1111")).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(names, ["shots"]);
    assert!(!base.join("pf_leftover2222").exists());
    assert!(!base.join("pf_leftover3333").exists());
    assert!(base.join("not-a-proof").exists());
    // A day later, the fresh screenshots go too.
    kit.proofs.sweep_at(SystemTime::now() + Duration::from_secs(25 * 60 * 60)).await;
    assert!(!base.join("pf_leftover1111").exists());
}

#[test]
fn reads_text_that_comes_in_pieces() {
    let mut bytes = "a€b".as_bytes()[..2].to_vec();
    assert_eq!(take_utf8(&mut bytes), "a");
    assert_eq!(bytes.len(), 1);
    bytes.extend_from_slice(&"a€b".as_bytes()[2..]);
    assert_eq!(take_utf8(&mut bytes), "€b");
    assert!(bytes.is_empty());
    let mut bad = vec![b'x', 0xff, b'y'];
    assert_eq!(take_utf8(&mut bad), "x\u{fffd}y");
}

#[test]
fn small_helpers() {
    assert_eq!(minutes(Duration::from_secs(1)), "1 second");
    assert_eq!(minutes(Duration::from_secs(600)), "10 minutes");
    assert_eq!(minutes(Duration::from_secs(60)), "1 minute");
    assert_eq!(short("a  b\nc", 10), "a b c");
    assert_eq!(short(&"x".repeat(20), 10), format!("{}…", "x".repeat(9)));
    assert_eq!(signal_name(libc::SIGTERM), "SIGTERM");
    assert_eq!(signal_name(40), "SIG40");
    let env = proof_env("pf_abc", Path::new("/tmp/user-home"));
    let get = |k: &str| env.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone());
    assert_eq!(get("HOME").as_deref(), Some("/tmp/user-home"));
    assert_eq!(get("MOSS_PROOF").as_deref(), Some("pf_abc"));
    assert!(get("PATH").unwrap().contains("/usr/bin"));
    assert!(get("SSH_AUTH_SOCK").is_none());
}

/// A server of the project that serves its files: a few lines of perl, which macOS always has.
const SERVER: &str = r#"
use strict; use IO::Socket::INET;
my ($port, $other) = @ARGV;
my $s = IO::Socket::INET->new(Listen => 5, LocalAddr => '127.0.0.1', LocalPort => $port, ReuseAddr => 1, Proto => 'tcp') or die "listen: $!";
$| = 1;
print "serving pid:$$\n";
while (my $c = $s->accept) {
  my $req = <$c>;
  while (my $h = <$c>) { last if $h =~ /^\r?\n$/ }
  my ($path) = ($req || '') =~ m{^GET (\S+)};
  my ($type, $body);
  if (($path || '') eq '/message.txt') {
    open(my $f, '<', 'site/message.txt') or die; local $/; $body = <$f>; $type = 'text/plain';
  } else {
    $type = 'text/html';
    $body = "<!doctype html><title>Shop</title><h1>Shop</h1><script>"
      . "fetch('/message.txt').then(r => r.text()).then(t => console.error('message: ' + t.trim()));"
      . "fetch('http://example.com/x').catch(() => {});"
      . "fetch('http://127.0.0.1:$other/y').catch(() => {});"
      . "try { new WebSocket('ws://127.0.0.1:$other/ws'); } catch (e) {}"
      . "</script>";
  }
  print $c "HTTP/1.1 200 OK\r\nContent-Type: $type\r\nContent-Length: " . length($body) . "\r\nConnection: close\r\n\r\n$body";
  close $c;
}
"#;

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

#[tokio::test]
async fn a_browser_run_serves_the_copy_takes_a_screenshot_and_blocks_other_requests() {
    if browser::find_chrome().is_none() {
        eprintln!("no Chrome on this computer: the browser run is not tested");
        return;
    }
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(project.path().join("site")).unwrap();
    std::fs::write(project.path().join("site/message.txt"), "the text of the project\n").unwrap();
    std::fs::write(project.path().join("site/server.pl"), SERVER).unwrap();
    let kit = Kit::build(project, data, true, None, Options { chrome: Arc::new(browser::find_chrome), ..Options::default() }).await;
    // Another server on this computer: no request of the page may reach it.
    let other = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let other_port = other.local_addr().unwrap().port();
    let hits = Arc::new(AtomicUsize::new(0));
    let counter = hits.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = other.accept().await {
            counter.fetch_add(1, Ordering::SeqCst);
            let _ = tokio::io::AsyncWriteExt::shutdown(&mut s).await;
        }
    });
    let port = free_port();
    let args = json!({
        "repoId": kit.repo.id,
        "changes": [{ "path": "site/message.txt", "content": "the text of the proof\n" }],
        "command": "echo built",
        "browser": {
            "serve": format!("perl site/server.pl {port} {other_port}"),
            "url": format!("http://127.0.0.1:{port}/"),
            "paths": ["/"],
            "waitMs": 1500,
        },
    });
    let id = kit.call("proof.run", args).await.unwrap()["proofId"].as_str().unwrap().to_owned();
    let done = kit.until("the result", || kit.proof_events(&id).into_iter().find(|d| d["kind"] == "result")).await;
    assert_eq!(done["state"], "done", "{done} {}", kit.output(&id));
    assert_eq!(done["exitCode"], 0);
    let events = kit.proof_events(&id);
    let shot = events.iter().find(|d| d["kind"] == "shot").expect("a shot event");
    assert_eq!(shot["path"], "/");
    assert_eq!(shot["name"], "shot-1.png");
    assert_eq!(shot["width"], 1280);
    assert_eq!(shot["height"], 800);
    kit.cleaned(&id).await;
    let steps: Vec<String> = kit
        .proof_events(&id)
        .iter()
        .filter(|d| d["kind"] == "step" && d["state"] != "running" && d["step"] != "clean")
        .map(|d| format!("{}:{}", d["step"].as_str().unwrap(), d["state"].as_str().unwrap()))
        .collect();
    assert_eq!(steps, ["copy:done", "apply:done", "run:done", "serve:done", "browse:done"]);

    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    let page = &got["proof"]["browser"]["pages"][0];
    // The server of the copy served the changed file.
    let console: Vec<&str> = page["console"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
    assert!(console.contains(&"message: the text of the proof"), "{page}");
    let blocked = |url: String| page["requests"].as_array().unwrap().iter().any(|r| r["url"] == url.as_str() && r["reason"] == "blocked");
    assert!(blocked("http://example.com/x".to_owned()), "{page}");
    assert!(blocked(format!("http://127.0.0.1:{other_port}/y")), "{page}");
    // No request reached the other server, not even the WebSocket.
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(hits.load(Ordering::SeqCst), 0);

    let png = kit.call("proof.shot", json!({ "proofId": id, "name": "shot-1.png" })).await.unwrap();
    assert_eq!(png["width"], 1280);
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(png["data"].as_str().unwrap()).unwrap();
    assert_eq!(&bytes[1..4], b"PNG");
    assert_eq!(code(kit.call("proof.shot", json!({ "proofId": id, "name": "shot-2.png" })).await), "E_NOT_FOUND");

    // The dev server stopped; the copy and the profile went; the screenshot stays.
    let out = kit.output(&id);
    let pid: i32 = regex::Regex::new(r"serving pid:(\d+)").unwrap().captures(&out).expect("the server said its pid")[1].parse().unwrap();
    kit.until("the dev server to stop", || (!alive(pid)).then_some(())).await;
    let left: Vec<String> = std::fs::read_dir(kit.proof_dir(&id)).unwrap().flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect();
    assert_eq!(left, ["shots"]);
    assert_eq!(std::fs::read_to_string(kit.project.path().join("site/message.txt")).unwrap(), "the text of the project\n");
}

async fn browser_kit(chrome: Arc<dyn Fn() -> Option<PathBuf> + Send + Sync>) -> Kit {
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(project.path().join("site")).unwrap();
    std::fs::write(project.path().join("site/message.txt"), "the text of the project\n").unwrap();
    std::fs::write(project.path().join("site/server.pl"), SERVER).unwrap();
    Kit::build(project, data, true, None, Options { chrome, ..Options::default() }).await
}

fn browser_args(kit: &Kit, serve: String, port: u16, wait_ms: u64) -> Value {
    json!({
        "repoId": kit.repo.id,
        "changes": [],
        "command": "true",
        "browser": { "serve": serve, "url": format!("http://127.0.0.1:{port}/"), "waitMs": wait_ms },
    })
}

#[tokio::test]
async fn a_dev_server_that_stops_or_that_is_taken_fails_its_step() {
    let kit = browser_kit(Arc::new(|| Some(PathBuf::from("/usr/bin/true")))).await;
    let port = free_port();
    let id = kit.call("proof.run", browser_args(&kit, "echo no; exit 4".to_owned(), port, 0)).await.unwrap()["proofId"].as_str().unwrap().to_owned();
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "failed");
    assert_eq!(done["exitCode"], 0, "the command itself passed");
    let message = done["message"].as_str().unwrap();
    assert!(message.contains("The dev server did not answer: it ended with code 4."), "{message}");
    kit.cleaned(&id).await;
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    let steps = got["proof"]["steps"].as_array().unwrap();
    let serve = steps.iter().find(|s| s["step"] == "serve").unwrap();
    assert_eq!(serve["state"], "failed");
    assert!(steps.iter().all(|s| s["step"] != "browse"));
    assert!(got["proof"]["browser"]["pages"].as_array().unwrap().is_empty());

    // Something answers at the address already: Moss does not start a second server.
    let taken = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let taken_port = taken.local_addr().unwrap().port();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = taken.accept().await {
            let _ = tokio::io::AsyncWriteExt::write_all(&mut s, b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n").await;
        }
    });
    let id = kit.call("proof.run", browser_args(&kit, "sleep 5".to_owned(), taken_port, 0)).await.unwrap()["proofId"].as_str().unwrap().to_owned();
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "failed");
    assert!(done["message"].as_str().unwrap().contains("answers at 127.0.0.1:"), "{done}");
    kit.cleaned(&id).await;
}

#[tokio::test]
async fn stopping_a_browser_run_stops_chrome_and_the_dev_server() {
    if browser::find_chrome().is_none() {
        eprintln!("no Chrome on this computer: the browser run is not tested");
        return;
    }
    let kit = browser_kit(Arc::new(browser::find_chrome)).await;
    let port = free_port();
    let serve = format!("perl site/server.pl {port} {}", free_port());
    let mut args = browser_args(&kit, serve, port, 20_000);
    // The tests passed before the browser check: the stop still decides the state.
    args["command"] = json!("echo '      Tests  4 passed (4)'");
    let id = kit.call("proof.run", args).await.unwrap()["proofId"].as_str().unwrap().to_owned();
    kit.until("the page", || kit.proof_events(&id).into_iter().find(|d| d["step"] == "browse" && d["state"] == "running")).await;
    // Chrome is up: its profile is in the folder of the run.
    let profile = kit.proof_dir(&id).join("chrome");
    kit.until("the profile", || profile.is_dir().then_some(())).await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(kit.call("proof.cancel", json!({ "proofId": id })).await.unwrap(), json!({ "cancelled": true }));
    let done = kit.result(&id).await;
    assert_eq!(done["state"], "cancelled");
    assert_eq!(done["exitCode"], 0);
    assert_eq!(done["summary"], json!({ "passed": 4, "failed": 0, "skipped": 0 }));
    kit.cleaned(&id).await;
    let pid: i32 = regex::Regex::new(r"serving pid:(\d+)").unwrap().captures(&kit.output(&id)).expect("the server said its pid")[1].parse().unwrap();
    kit.until("the dev server to stop", || (!alive(pid)).then_some(())).await;
    assert!(!profile.exists());
    let listing = std::process::Command::new("/bin/ps").args(["-ax", "-o", "command"]).output().unwrap();
    assert!(!String::from_utf8_lossy(&listing.stdout).contains(profile.to_string_lossy().as_ref()), "Chrome still runs");
    // No screenshot: nothing of the run stays on disk.
    assert!(!kit.proof_dir(&id).exists());
}

#[tokio::test]
async fn keeps_the_last_ended_runs_only_and_refuses_a_project_that_is_too_large() {
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    for i in 0..6 {
        std::fs::write(project.path().join(format!("f{i}.txt")), "x").unwrap();
    }
    let options = Options { chrome: Arc::new(|| None), keep_ended: 1, max_entries: 5, ..Options::default() };
    let kit = Kit::build(project, data, true, None, options).await;
    // Six files are more than the limit of five: no dialog, no copy.
    assert_eq!(code(kit.run(json!([]), "true").await), "E_LIMIT");
    assert_eq!(kit.host.asked.load(Ordering::SeqCst), 0);
    assert!(!kit.core.data_dir.join("assist").join("proof").exists());
    std::fs::remove_file(kit.project.path().join("f5.txt")).unwrap();
    let mut ids = Vec::new();
    for _ in 0..3 {
        let id = kit.run(json!([]), "true").await.unwrap();
        kit.result(&id).await;
        kit.until("the run to finish", || kit.proofs.runs().get(&id).is_some_and(|r| r.st().finished).then_some(())).await;
        ids.push(id);
    }
    // Only the last ended run stays for proof.get.
    assert_eq!(code(kit.call("proof.get", json!({ "proofId": ids[0] })).await), "E_NOT_FOUND");
    assert_eq!(code(kit.call("proof.get", json!({ "proofId": ids[1] })).await), "E_NOT_FOUND");
    assert_eq!(kit.call("proof.get", json!({ "proofId": ids[2] })).await.unwrap()["proof"]["state"], "done");
}

#[tokio::test]
async fn a_bad_project_id_is_invalid() {
    let kit = Kit::new().await;
    let out = kit.call("proof.run", json!({ "repoId": "nope", "changes": [], "command": "true" })).await;
    assert_eq!(code(out), "E_INVALID");
    let out = kit.call("proof.run", json!({ "repoId": "r_abcdefgh12", "changes": [], "command": "true" })).await;
    assert_eq!(code(out), "E_NOT_FOUND");
}

#[tokio::test]
async fn a_flood_of_output_names_what_the_events_left_out() {
    let project = tempfile::tempdir().unwrap();
    let data = tempfile::tempdir().unwrap();
    let options = Options { chrome: Arc::new(|| None), max_batch: 1024, ..Options::default() };
    let kit = Kit::build(project, data, true, None, options).await;
    let id = kit.run(json!([]), "head -c 400000 /dev/zero | tr '\\0' 'a'; echo; echo the-end").await.unwrap();
    kit.result(&id).await;
    kit.cleaned(&id).await;
    let texts: Vec<String> = kit.proof_events(&id).iter().filter(|d| d["kind"] == "output").map(|d| d["text"].as_str().unwrap().to_owned()).collect();
    assert!(texts.iter().all(|t| t.len() <= 1024 + 100), "an event is too large");
    assert!(texts.iter().any(|t| t.starts_with("[Moss left out ")), "no note of a flood");
    // The run itself keeps the whole end of the output.
    let got = kit.call("proof.get", json!({ "proofId": id })).await.unwrap();
    assert!(got["proof"]["output"].as_str().unwrap().len() > 400_000);
    assert!(got["proof"]["output"].as_str().unwrap().ends_with("the-end\n"));
}
