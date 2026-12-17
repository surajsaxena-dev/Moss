//! The calls of the language servers, with a fake server that speaks LSP over stdio
//! (`examples/fake_lsp.rs`): real processes, real files, the real engine.

use enigma_core::bus::EventFrame;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, FixedHost, Registry};
use enigma_lsp::catalog::Recipe;
use enigma_lsp::discover::{Locator, LocatorOptions, is_executable};
use enigma_lsp::install::hex;
use enigma_lsp::{Downloaded, Downloader, LspHandle, LspOptions, ServerSpec};
use ring::digest;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

const WAIT: Duration = Duration::from_secs(20);

/// The fake server, built with the tests as an example of the crate. Cargo keeps the test in a folder
/// and the example in another one (`examples/`) of the same target folder: look up from the test.
fn fake_path() -> PathBuf {
    let exe = std::env::current_exe().expect("the path of the test");
    exe.ancestors()
        .map(|dir| dir.join("examples").join("fake_lsp"))
        .find(|path| path.is_file())
        .unwrap_or_else(|| panic!("the example fake_lsp is not built (cargo test builds it): {}", exe.display()))
}

fn locator(home: &Path, data: &Path) -> Arc<Locator> {
    Arc::new(Locator::new(LocatorOptions {
        user_home: home.to_path_buf(),
        home: data.to_path_buf(),
        // Only programs that a spec names with a full path: the tests do not depend on this computer.
        find: Some(Arc::new(|p| {
            let path = PathBuf::from(p);
            (path.is_absolute() && is_executable(&path)).then_some(path)
        })),
        env: Some(HashMap::new()),
        applications: Some(vec![]),
        java_dirs: Some(vec![]),
        brew_prefixes: Some(vec![]),
        tools_dirs: Some(vec![]),
        ..Default::default()
    }))
}

fn fake(id: &str, language: &str, runs_repo_code: bool, log: &Path) -> ServerSpec {
    let mut spec = ServerSpec::new(id, language, &format!("Fake {language}"), fake_path().to_str().expect("a path"), &[]);
    spec.runs_repo_code = runs_repo_code;
    spec.env = vec![("FAKE_LOG".into(), log.to_string_lossy().into_owned())];
    spec
}

struct Events {
    rx: broadcast::Receiver<EventFrame>,
    seen: Vec<EventFrame>,
}

impl Events {
    /// The first event after the start of the test that fits, now or in a few seconds.
    async fn wait(&mut self, what: &str, mut fits: impl FnMut(&EventFrame) -> bool) -> EventFrame {
        let end = Instant::now() + WAIT;
        let mut next = 0;
        loop {
            while next < self.seen.len() {
                if fits(&self.seen[next]) {
                    return self.seen[next].clone();
                }
                next += 1;
            }
            let left = end.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Ok(frame)) => self.seen.push(frame),
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                _ => panic!("no event for: {what}. Seen: {:?}", self.seen.iter().map(|f| f.event.as_str()).collect::<Vec<_>>()),
            }
        }
    }

    async fn diag(&mut self, path: &str, text: &str) -> Value {
        let (path, text) = (path.to_owned(), text.to_owned());
        let frame = self
            .wait(&format!("a diagnostic {text} for {path}"), move |f| {
                f.event == "lsp.diagnostics"
                    && f.data["path"] == path.as_str()
                    && f.data["diagnostics"].as_array().is_some_and(|d| d.iter().any(|d| d["message"].as_str().is_some_and(|m| m.contains(&text))))
            })
            .await;
        frame.data
    }

    /// Read what came and was not read yet.
    fn drain(&mut self) {
        while let Ok(frame) = self.rx.try_recv() {
            self.seen.push(frame);
        }
    }

    fn count(&mut self, event: &str) -> usize {
        self.drain();
        self.seen.iter().filter(|f| f.event == event).count()
    }
}

struct Env {
    dir: tempfile::TempDir,
    engine: Engine,
    conn: Arc<Conn>,
    handle: LspHandle,
    repo_id: String,
    root: PathBuf,
    events: Events,
}

impl Env {
    async fn new(allow: bool, options: impl FnOnce(&Path, &Path) -> LspOptions) -> Env {
        let dir = tempfile::tempdir().expect("a temp folder");
        let base = dir.path().canonicalize().expect("a path");
        let (data, home, root) = (base.join("data"), base.join("home"), base.join("project"));
        std::fs::create_dir_all(&home).expect("home");
        std::fs::create_dir_all(root.join("src")).expect("project");
        let core = Core::new(CoreOptions {
            data_dir: data.clone(),
            home: home.clone(),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(allow)),
        })
        .expect("the core");
        let events = Events { rx: core.bus.subscribe(), seen: Vec::new() };
        let mut registry = Registry::new();
        enigma_core::sys::register(&mut registry);
        let handle = enigma_lsp::register_with(&mut registry, &core, options(&home, &data));
        let engine = Engine::new(core.clone(), registry);
        let (repo, _) = core.repos.mount(&root).expect("mount");
        Env { dir, engine, conn: Conn::new(), handle, repo_id: repo.id, root: repo.root, events }
    }

    /// An engine with a fake server for Lua (no code of the repo) and one for Go (it runs code).
    async fn fakes(allow: bool) -> Env {
        Env::new(allow, |home, data| {
            let log = |name: &str| data.join(format!("{name}.log"));
            LspOptions {
                extra_servers: vec![fake("fake-lua", "lua", false, &log("lua")), fake("fake-go", "go", true, &log("go"))],
                locator: Some(locator(home, data)),
                ..Default::default()
            }
        })
        .await
    }

    async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(&self.conn, name, args).await
    }

    async fn ok(&self, name: &str, args: Value) -> Value {
        match self.call(name, args).await {
            Ok(v) => v,
            Err(e) => panic!("{name} failed: {e}"),
        }
    }

    async fn code(&self, name: &str, args: Value) -> String {
        match self.call(name, args).await {
            Ok(v) => panic!("{name} should fail, it gave {v}"),
            Err(e) => e.code.to_owned(),
        }
    }

    /// A consent through its dialog. A project gets three dialogs in a minute: use `grant` for more.
    async fn allow(&self, scope: &str) {
        self.ok("repo.allow", json!({ "repoId": self.repo_id, "scope": scope })).await;
    }

    /// A consent with no dialog.
    fn grant(&self, scope: enigma_core::Scope) {
        self.engine.core().repos.set(&self.repo_id, scope, true).expect("a consent");
    }

    fn write(&self, rel: &str, text: &str) {
        let path = self.root.join(rel);
        std::fs::create_dir_all(path.parent().expect("a folder")).expect("folder");
        std::fs::write(path, text).expect("file");
    }

    async fn open(&self, path: &str, text: &str) -> Value {
        self.ok("lsp.open", json!({ "repoId": self.repo_id, "path": path, "text": text })).await
    }

    async fn request(&self, path: &str, method: &str, params: Value) -> Value {
        self.ok("lsp.request", json!({ "repoId": self.repo_id, "path": path, "method": method, "params": params })).await["result"].clone()
    }

    fn log(&self, name: &str) -> String {
        std::fs::read_to_string(self.dir.path().join("data").join(format!("{name}.log"))).unwrap_or_default()
    }

    async fn log_has(&self, name: &str, line: &str) {
        let end = Instant::now() + WAIT;
        while !self.log(name).lines().any(|l| l.starts_with(line)) {
            assert!(Instant::now() < end, "the log of {name} has no \"{line}\": {}", self.log(name));
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn end(self) {
        self.handle.shutdown().await;
    }
}

fn language<'a>(status: &'a Value, id: &str) -> &'a Value {
    status["languages"].as_array().expect("a list").iter().find(|l| l["language"] == id).unwrap_or_else(|| panic!("no language {id}"))
}

// ---- Status --------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn status_tells_what_is_here_what_is_needed_and_what_moss_can_get() {
    let env = Env::fakes(true).await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    let languages = status["languages"].as_array().expect("a list");
    assert_eq!(languages.len(), 30);
    assert_eq!(languages[0]["language"], "typescript");

    // The shape of Rumi: these keys, no more and no less.
    let lua = language(&status, "lua");
    let keys: std::collections::BTreeSet<_> = lua.as_object().expect("an object").keys().map(String::as_str).collect();
    let wanted: std::collections::BTreeSet<_> =
        ["found", "hint", "install", "language", "languageLabel", "label", "message", "needs", "runsRepoCode", "runtime", "server", "state"].into_iter().collect();
    assert_eq!(keys, wanted);
    assert_eq!(lua["server"], "fake-lua");
    assert_eq!(lua["label"], "Fake lua");
    assert_eq!((&lua["runsRepoCode"], &lua["needs"], &lua["state"]), (&json!(false), &json!("write"), &json!("off")));
    assert_eq!(lua["found"]["source"], "path");
    assert_eq!(lua["found"]["recipe"], Value::Null);
    assert_eq!(language(&status, "go")["needs"], "write");

    // Nothing for Swift here: the words, and the command to run.
    let swift = language(&status, "swift");
    assert_eq!(swift["server"], Value::Null);
    assert_eq!(swift["message"], "No language server for this language is on this computer.");
    assert_eq!(swift["hint"], "xcode-select --install");
    assert_eq!(swift["install"], Value::Null);
    // Something that Moss can get: a download, and a package of npm.
    let rust = language(&status, "rust");
    assert_eq!(rust["install"]["id"], "rust-analyzer");
    assert_eq!(rust["install"]["via"], "download");
    assert_eq!(rust["install"]["installing"], false);
    assert!(rust["install"]["sizeMB"].as_u64().is_some_and(|mb| mb > 0));
    assert_eq!(rust["hint"], "rustup component add rust-analyzer");
    let yaml = language(&status, "yaml");
    assert_eq!((&yaml["install"]["id"], &yaml["install"]["via"]), (&json!("yaml-language-server"), &json!("npm")));
    assert_eq!(yaml["hint"], Value::Null);

    // The consents change what a language needs.
    env.allow("write").await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    assert_eq!(language(&status, "lua")["needs"], Value::Null);
    assert_eq!(language(&status, "go")["needs"], "shell");
    env.allow("shell").await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    assert_eq!(language(&status, "go")["needs"], Value::Null);

    assert_eq!(env.code("lsp.status", json!({ "repoId": "nope" })).await, "E_INVALID");
    assert_eq!(env.code("lsp.status", json!({ "repoId": "r_aaaaaaaaaa" })).await, "E_NOT_FOUND");
    assert_eq!(env.code("lsp.status", json!({ "repoId": env.repo_id, "extra": 1 })).await, "E_INVALID");
    env.end().await;
}

// ---- Consents and bad arguments --------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_starts_only_with_the_consents() {
    let env = Env::fakes(true).await;
    env.write("a.lua", "print(1)\n");
    env.write("main.go", "package main\n");
    let open = |path: &'static str| json!({ "repoId": env.repo_id, "path": path, "text": "x" });

    // No consent "write": no server, and the error offers the consent.
    let error = env.call("lsp.open", open("a.lua")).await.expect_err("no consent");
    assert_eq!(error.code, "E_DENIED");
    assert_eq!(error.details.expect("details"), json!({ "consent": "needed", "scope": "write", "repoId": env.repo_id }));
    assert!(env.handle.manager().list().is_empty());
    env.allow("write").await;

    // A server that can run code of the repo needs "shell" too.
    let error = env.call("lsp.open", open("main.go")).await.expect_err("no shell");
    assert_eq!(error.code, "E_DENIED");
    assert_eq!(error.details.expect("details"), json!({ "consent": "needed", "scope": "shell", "repoId": env.repo_id }));
    assert!(error.message.contains("Fake go can run code of the repo"), "{}", error.message);
    assert!(env.handle.manager().list().is_empty());

    // The other arguments.
    let r = &env.repo_id;
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "notes.txt", "text": "x" })).await, "E_NOT_FOUND");
    env.write("notes.txt", "x");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "notes.txt", "text": "x" })).await, "E_UNAVAILABLE");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "../a.lua", "text": "x" })).await, "E_PATH");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "/etc/hosts", "text": "x" })).await, "E_PATH");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": ".git/x.lua", "text": "x" })).await, "E_PATH");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "src", "text": "x" })).await, "E_INVALID");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "", "text": "x" })).await, "E_INVALID");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "a.lua" })).await, "E_INVALID");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "a.lua", "text": "x", "more": 1 })).await, "E_INVALID");
    assert_eq!(env.code("lsp.open", json!({ "repoId": "bad", "path": "a.lua", "text": "x" })).await, "E_INVALID");
    // A path through a link out of the project.
    let outside = tempfile::tempdir().expect("a folder");
    std::fs::write(outside.path().join("x.lua"), "x").expect("file");
    std::os::unix::fs::symlink(outside.path(), env.root.join("out")).expect("link");
    assert_eq!(env.code("lsp.open", json!({ "repoId": r, "path": "out/x.lua", "text": "x" })).await, "E_PATH");
    assert!(env.handle.manager().list().is_empty());

    // A request needs an open file, a method of the list and arguments in their limits.
    assert_eq!(
        env.code("lsp.request", json!({ "repoId": r, "path": "a.lua", "method": "textDocument/hover", "params": {} })).await,
        "E_NOT_FOUND"
    );
    for params in [
        json!({ "position": { "line": 0, "character": 0 }, "x": 1 }),
        json!({ "position": { "line": -1, "character": 0 } }),
        json!({ "position": { "line": 10_000_001, "character": 0 } }),
        json!({ "newName": "" }),
    ] {
        let args = json!({ "repoId": r, "path": "a.lua", "method": "textDocument/hover", "params": params });
        assert_eq!(env.code("lsp.request", args).await, "E_INVALID", "{params}");
    }
    for method in ["workspace/executeCommand", "textDocument/didOpen", "shutdown", ""] {
        let args = json!({ "repoId": r, "path": "a.lua", "method": method, "params": {} });
        assert_eq!(env.code("lsp.request", args).await, "E_INVALID", "{method}");
    }
    let args = json!({ "repoId": r, "path": "a.lua", "method": "codeAction/resolve", "params": {} });
    assert_eq!(env.code("lsp.request", args).await, "E_INVALID");
    env.end().await;
}

// ---- A server at work --------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_file_opens_changes_answers_and_closes_with_paths_of_the_project() {
    let mut env = Env::fakes(true).await;
    env.allow("write").await;
    env.write("a.lua", "print(1)\n");
    let root = env.root.to_string_lossy().into_owned();

    // lsp.open: the server starts, gets "initialize" and the text of the file.
    let opened = env.open("a.lua", "print(1)\n").await;
    assert_eq!((&opened["server"], &opened["state"]), (&json!("fake-lua"), &json!("ready")));
    assert!(opened["diagnostics"].is_array());
    let first = env.events.diag("a.lua", "opened 9").await;
    assert_eq!(first["repoId"], env.repo_id.as_str());
    let diag = &first["diagnostics"][0];
    assert_eq!((&diag["severity"], &diag["source"], &diag["code"]), (&json!(1), &json!("fake"), &json!("7")));
    assert_eq!(diag["range"]["end"]["character"], 3);
    let message = diag["message"].as_str().expect("a message");
    assert!(message.contains("client=Moss"), "{message}");
    assert!(message.contains(&format!("root=file://{root}")), "{message}");
    assert!(message.contains("folder=project"), "{message}");
    env.log_has("lua", &format!("start cwd={root}")).await;
    env.log_has("lua", "initialize client=Moss").await;
    env.log_has("lua", "initialized").await;
    env.log_has("lua", &format!("didOpen file://{root}/a.lua lang=lua v=1")).await;
    let ready = env.events.wait("lsp.state ready", |f| f.event == "lsp.state" && f.data["state"] == "ready").await;
    assert_eq!(ready.data, json!({ "repoId": env.repo_id, "server": "fake-lua", "state": "ready", "message": null }));

    // The server asks its client: a change of files is refused, the settings are answered, the folder is told.
    env.events.diag("a.lua", "applyEdit {\"applied\":false,\"failureReason\":\"Moss changes files only from the editor.\"}").await;
    env.events.diag("a.lua", "configuration [null,null]").await;
    env.events.diag("a.lua", &format!("folders [{{\"name\":\"project\",\"uri\":\"file://{root}\"}}]")).await;

    // A request: the server gets a file URL, and the answer has paths and no URL.
    let hover = env.request("a.lua", "textDocument/hover", json!({ "position": { "line": 2, "character": 5 } })).await;
    assert_eq!(hover["contents"]["value"], format!("hover at 2:5 uri=file://{root}/a.lua"));
    let definition = env.request("a.lua", "textDocument/definition", json!({ "position": { "line": 0, "character": 0 } })).await;
    assert_eq!(definition[0]["path"], "other.fake");
    assert_eq!(definition[0]["external"], Value::Null);
    assert!(definition[0].get("uri").is_none());
    assert_eq!((&definition[1]["targetPath"], &definition[1]["targetExternal"]), (&Value::Null, &json!("outside.d.fake")));
    // A key of the server that looks like ours keeps its value under "lsp:path"; the checked path is null.
    assert_eq!(definition[2]["path"], Value::Null);
    assert_eq!(definition[2]["external"], "x.fake");
    assert_eq!(definition[2]["lsp:path"], "../../etc/passwd");
    assert!(!definition.to_string().contains(&root));

    // A workspace edit: the keys of "changes" and the places of "documentChanges".
    let edit = env.request("a.lua", "textDocument/rename", json!({ "position": { "line": 0, "character": 0 }, "newName": "next" })).await;
    let mut paths: Vec<_> = edit["changes"].as_object().expect("changes").keys().cloned().collect();
    paths.sort();
    assert_eq!(paths, ["Helper.fake", "a.lua"], "a change of a file outside the project goes away");
    assert_eq!(edit["changes"]["a.lua"][0]["newText"], "next");
    let docs = edit["documentChanges"].as_array().expect("documentChanges");
    assert_eq!(docs[0]["textDocument"]["path"], "a.lua");
    assert_eq!((&docs[1]["textDocument"]["path"], &docs[1]["textDocument"]["external"]), (&Value::Null, &json!("hosts")));
    assert_eq!((&docs[2]["oldPath"], &docs[2]["newPath"]), (&json!("a.lua"), &json!("Renamed.fake")));
    assert_eq!((&docs[3]["oldPath"], &docs[3]["newPath"]), (&json!("a.lua"), &Value::Null));
    assert!(!edit.to_string().contains(&root) && !edit.to_string().contains("/etc/hosts"));

    // An item that the screens send back gets its file URL again, and the server's answer its path.
    let item = json!({ "name": "run", "path": "a.lua", "external": null, "range": {}, "data": { "path": "b.lua", "external": null } });
    let calls = env.request("a.lua", "callHierarchy/incomingCalls", json!({ "item": item })).await;
    assert_eq!(calls[0]["from"]["seen"]["path"], "a.lua", "the server got file://{root}/a.lua: {calls}");
    assert_eq!(calls[0]["from"]["data"]["path"], "b.lua");
    assert!(!calls.to_string().contains(&root));
    let action = json!({ "title": "Fix", "edit": { "path": "src/x.lua", "external": null } });
    let resolved = env.request("a.lua", "codeAction/resolve", json!({ "item": action })).await;
    assert_eq!(resolved["seen"]["path"], "src/x.lua");
    assert_eq!(resolved["edit"]["changes"].as_object().expect("changes").keys().collect::<Vec<_>>(), ["src/x.lua"]);
    // The item of a screen cannot bring a URL of its own.
    let sneaky = json!({ "title": "Fix", "edit": { "uri": "file:///etc/passwd" } });
    let resolved = env.request("a.lua", "codeAction/resolve", json!({ "item": sneaky })).await;
    assert_eq!(resolved["seen"]["uri"], Value::Null, "the server got no URL from the screen");
    let symbols = env.request("a.lua", "workspace/symbol", json!({ "query": "needle" })).await;
    assert_eq!((&symbols[0]["name"], &symbols[0]["location"]["path"]), (&json!("needle"), &json!("sym.fake")));
    // A path that item names beyond the project is refused.
    let leaving = json!({ "name": "run", "path": "../../etc/passwd", "external": null });
    let args = json!({ "repoId": env.repo_id, "path": "a.lua", "method": "callHierarchy/outgoingCalls", "params": { "item": leaving } });
    assert_eq!(env.code("lsp.request", args).await, "E_PATH");

    // lsp.change: the new text, with the next version.
    assert_eq!(env.ok("lsp.change", json!({ "repoId": env.repo_id, "path": "a.lua", "text": "print(2)\nprint(3)\n" })).await, json!({ "ok": true }));
    env.events.diag("a.lua", "changed v2 len=18").await;
    assert_eq!(env.ok("lsp.change", json!({ "repoId": env.repo_id, "path": "nope.lua", "text": "x" })).await, json!({ "ok": false }));

    // A second open of the same file counts: the file closes in the server after the second close.
    let again = env.open("a.lua", "print(2)\nprint(3)\n").await;
    assert_eq!(again["state"], "ready");
    let info = env.handle.manager().list();
    assert_eq!((info.len(), info[0].files, info[0].state), (1, 1, "ready"));
    assert!(info[0].pid.is_some());
    assert_eq!(env.ok("lsp.close", json!({ "repoId": env.repo_id, "path": "a.lua" })).await, json!({ "ok": true }));
    assert_eq!(env.count_log("lua", "didClose"), 0);
    assert_eq!(env.ok("lsp.close", json!({ "repoId": env.repo_id, "path": "a.lua" })).await, json!({ "ok": true }));
    env.log_has("lua", "didClose").await;
    assert_eq!(env.ok("lsp.close", json!({ "repoId": env.repo_id, "path": "a.lua" })).await, json!({ "ok": false }));
    let args = json!({ "repoId": env.repo_id, "path": "a.lua", "method": "textDocument/hover", "params": {} });
    assert_eq!(env.code("lsp.request", args).await, "E_NOT_FOUND");

    // The host stops the servers when it ends: the processes go, after "shutdown" and "exit".
    let pid = env.handle.manager().list()[0].pid.expect("a process");
    env.handle.shutdown().await;
    assert!(env.handle.manager().list().is_empty());
    env.log_has("lua", "shutdown").await;
    env.log_has("lua", "exit").await;
    let end = Instant::now() + WAIT;
    while std::process::Command::new("/bin/kill").args(["-0", &pid.to_string()]).output().is_ok_and(|o| o.status.success()) {
        assert!(Instant::now() < end, "the process {pid} is still there");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

impl Env {
    fn count_log(&self, name: &str, line: &str) -> usize {
        self.log(name).lines().filter(|l| l.starts_with(line)).count()
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_answers_in_the_error_of_the_call() {
    let env = Env::fakes(true).await;
    env.allow("write").await;
    env.write("a.lua", "x");
    env.open("a.lua", "x").await;
    // The fake server answers "no" (-32601) to a method that it does not know: the call fails with its words.
    let args = json!({ "repoId": env.repo_id, "path": "a.lua", "method": "textDocument/formatting", "params": { "options": { "tabSize": 2, "insertSpaces": true } } });
    let error = env.call("lsp.request", args).await.expect_err("the server says no");
    assert_eq!((error.code, error.message.as_str()), ("E_UNAVAILABLE", "no"));
    env.end().await;
}

// ---- Stopping -----------------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn servers_stop_with_their_consents_and_with_their_project() {
    let mut env = Env::fakes(true).await;
    env.allow("write").await;
    env.allow("shell").await;
    env.write("a.lua", "print(1)\n");
    env.write("main.go", "package main\n");
    env.open("a.lua", "print(1)\n").await;
    env.open("main.go", "package main\n").await;
    assert_eq!(env.handle.manager().list().len(), 2);
    let hover = json!({ "position": { "line": 0, "character": 1 } });

    // The consent "shell" ends: the server that can run code sleeps, with its open file. The other one stays.
    env.ok("repo.revoke", json!({ "repoId": env.repo_id, "scope": "shell" })).await;
    let list = env.handle.manager().list();
    assert_eq!(list.iter().map(|s| s.server.as_str()).collect::<Vec<_>>(), ["fake-lua"]);
    env.log_has("go", "shutdown").await;
    env.log_has("go", "exit").await;
    env.events.wait("lsp.state off for go", |f| f.event == "lsp.state" && f.data["server"] == "fake-go" && f.data["state"] == "off").await;
    let go = json!({ "repoId": env.repo_id, "path": "main.go", "method": "textDocument/hover", "params": hover });
    let error = env.call("lsp.request", go.clone()).await.expect_err("no shell");
    assert_eq!(error.code, "E_DENIED");
    assert_eq!(error.details.expect("details")["scope"], "shell");
    assert_eq!(env.request("a.lua", "textDocument/hover", hover.clone()).await["contents"]["value"].as_str().map(|v| v.starts_with("hover at 0:1")), Some(true));

    // The consent comes back: the next request starts the server again, with the file that stayed open.
    env.grant(enigma_core::Scope::Shell);
    let answer = env.ok("lsp.request", go).await;
    assert!(answer["result"]["contents"]["value"].as_str().is_some_and(|v| v.starts_with("hover at 0:1")));
    assert_eq!(env.count_log("go", "start"), 2);
    assert_eq!(env.count_log("go", "didOpen"), 2, "the open file goes to the new process");

    // The consent "write" ends: each server of the project stops, and the files are forgotten.
    env.ok("repo.revoke", json!({ "repoId": env.repo_id, "scope": "write" })).await;
    assert!(env.handle.manager().list().is_empty());
    env.log_has("lua", "exit").await;
    let lua = json!({ "repoId": env.repo_id, "path": "a.lua", "method": "textDocument/hover", "params": hover });
    assert_eq!(env.code("lsp.request", lua).await, "E_NOT_FOUND");

    // The project leaves the list: its servers stop.
    env.grant(enigma_core::Scope::Write);
    env.open("a.lua", "print(1)\n").await;
    assert_eq!(env.handle.manager().list().len(), 1);
    env.ok("repo.unmount", json!({ "repoId": env.repo_id })).await;
    assert!(env.handle.manager().list().is_empty());
    env.log_has("lua", "exit").await;
    assert_eq!(env.count_log("lua", "start"), 2);
    env.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn servers_with_no_open_file_stop_when_idle_and_the_others_sleep() {
    let env = Env::fakes(true).await;
    env.allow("write").await;
    env.write("a.lua", "x");
    env.open("a.lua", "x").await;
    assert_eq!(env.handle.manager().stop_idle(Duration::ZERO), 0, "a server with an open file stays");
    assert_eq!(env.handle.manager().stop_idle(Duration::from_secs(3600)), 0);
    env.ok("lsp.close", json!({ "repoId": env.repo_id, "path": "a.lua" })).await;
    assert_eq!(env.handle.manager().stop_idle(Duration::from_secs(3600)), 0, "not idle for an hour yet");
    assert_eq!(env.handle.manager().stop_idle(Duration::ZERO), 1);
    assert!(env.handle.manager().list().is_empty());
    env.log_has("lua", "exit").await;

    // A server that sleeps keeps its file: the next request starts it again.
    env.open("a.lua", "x").await;
    assert_eq!(env.handle.manager().stop_all(), 1);
    assert!(env.handle.manager().list().is_empty());
    let hover = env.request("a.lua", "textDocument/hover", json!({ "position": { "line": 1, "character": 2 } })).await;
    assert!(hover["contents"]["value"].as_str().is_some_and(|v| v.starts_with("hover at 1:2")));
    assert_eq!(env.handle.manager().list().len(), 1);
    env.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn files_that_open_at_once_share_one_process_and_a_new_text_is_sent() {
    let mut env = Env::fakes(true).await;
    env.allow("write").await;
    for name in ["a.lua", "b.lua", "c.lua", "d.lua"] {
        env.write(name, "x");
    }
    let tasks: Vec<_> = ["a.lua", "b.lua", "c.lua", "d.lua"]
        .into_iter()
        .map(|name| {
            let (engine, conn, repo_id) = (env.engine.clone(), env.conn.clone(), env.repo_id.clone());
            tokio::spawn(async move { engine.call(&conn, "lsp.open", json!({ "repoId": repo_id, "path": name, "text": "text" })).await })
        })
        .collect();
    let mut opened = Vec::new();
    for task in tasks {
        opened.push(task.await.expect("a task").expect("an open"));
    }
    assert!(opened.iter().all(|o| o["state"] == "ready" && o["server"] == "fake-lua"));
    assert_eq!(env.count_log("lua", "start"), 1, "one process for the four files");
    let end = Instant::now() + WAIT;
    while env.count_log("lua", "didOpen") < 4 {
        assert!(Instant::now() < end, "the server got {} files of 4", env.count_log("lua", "didOpen"));
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let info = env.handle.manager().list();
    assert_eq!((info.len(), info[0].files), (1, 4));
    // A file that is open already, with another text: the server gets the new text with the next version.
    env.open("a.lua", "text, and more").await;
    env.events.diag("a.lua", "changed v2 len=14").await;
    env.end().await;
}

/// The server of TypeScript sends nothing by itself: Moss asks it after each change, for each open file.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_waits_for_a_question_is_asked() {
    let mut env = Env::new(true, |home, data| {
        let mut spec = fake("fake-lua", "lua", false, &data.join("lua.log"));
        spec.env.push(("FAKE_ASK".into(), "1".into()));
        LspOptions { extra_servers: vec![spec], locator: Some(locator(home, data)), ..Default::default() }
    })
    .await;
    env.allow("write").await;
    env.write("a.lua", "abc");
    env.write("b.lua", "x");
    env.open("a.lua", "abc").await;
    // The answer of the question stands beside what the server sent by itself.
    let both = env.events.diag("a.lua", "asked len=3").await;
    assert_eq!((both["diagnostics"].as_array().map(Vec::len), &both["diagnostics"][0]["source"]), (Some(2), &json!("fake")), "{both}");
    env.open("b.lua", "x").await;
    env.events.diag("b.lua", "asked len=1").await;
    env.events.drain();
    env.events.seen.clear();
    // A change in one file: the server is asked for the other one too.
    env.ok("lsp.change", json!({ "repoId": env.repo_id, "path": "a.lua", "text": "abcde" })).await;
    env.events.diag("a.lua", "asked len=5").await;
    env.events.diag("b.lua", "asked len=1").await;
    env.end().await;
}

/// Is the process there? `kill -0` tells.
fn alive(pid: u32) -> bool {
    std::process::Command::new("/bin/kill").args(["-0", &pid.to_string()]).output().is_ok_and(|o| o.status.success())
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_ignores_exit_gets_sigterm_and_then_sigkill() {
    let env = Env::new(true, |home, data| {
        let log = |name: &str| data.join(format!("{name}.log"));
        // Lua: "exit" is ignored, SIGTERM ends it. Go: SIGTERM is ignored too, so only SIGKILL ends it.
        let mut term = fake("term-lua", "lua", false, &log("lua"));
        term.env.push(("FAKE_STUBBORN".into(), "term".into()));
        let mut kill = fake("kill-go", "go", false, &log("go"));
        kill.env.push(("FAKE_STUBBORN".into(), "kill".into()));
        LspOptions { extra_servers: vec![term, kill], locator: Some(locator(home, data)), ..Default::default() }
    })
    .await;
    env.allow("write").await;
    env.write("a.lua", "x");
    env.write("main.go", "x");
    env.open("a.lua", "x").await;
    env.open("main.go", "x").await;
    let pids: HashMap<String, u32> = env.handle.manager().list().into_iter().map(|s| (s.server, s.pid.expect("a process"))).collect();
    assert!(alive(pids["term-lua"]) && alive(pids["kill-go"]));

    let stopped = Instant::now();
    assert_eq!(env.handle.manager().stop_all(), 2);
    // "shutdown", then "exit" (ignored by both), then SIGTERM after half a second: Lua ends by it and says so.
    env.log_has("lua", "shutdown").await;
    env.log_has("lua", "exit ignored").await;
    env.log_has("lua", "sigterm").await;
    assert!(stopped.elapsed() >= Duration::from_millis(450), "SIGTERM does not come before the server had its time");
    let end = Instant::now() + WAIT;
    while alive(pids["term-lua"]) {
        assert!(Instant::now() < end, "the server of Lua is still there");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // Go ignores SIGTERM: it stays for the 5 seconds, and then SIGKILL ends it.
    env.log_has("go", "exit ignored").await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert!(alive(pids["kill-go"]), "it ignored SIGTERM, so it is still there");
    assert!(!env.log("go").contains("sigterm"));
    let end = Instant::now() + Duration::from_secs(15);
    while alive(pids["kill-go"]) {
        assert!(Instant::now() < end, "SIGKILL did not end the server of Go");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(stopped.elapsed() >= Duration::from_secs(5), "SIGKILL comes after 5 seconds of SIGTERM");
    assert!(!env.log("go").contains("sigterm"));
    env.end().await;
}

// ---- Servers that fail ----------------------------------------------------------------------------------------

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_stops_on_its_own_is_a_failure_that_the_screens_hear() {
    let mut env = Env::fakes(true).await;
    env.allow("write").await;
    env.write("a.lua", "x");
    env.open("a.lua", "x").await;
    env.ok("lsp.change", json!({ "repoId": env.repo_id, "path": "a.lua", "text": "x" })).await;
    // A start with this text makes the fake server stop with the code 3 (it did before for its "didOpen" too).
    env.write("crash.lua", "CRASH");
    env.open("crash.lua", "CRASH").await;
    let failed = env.events.wait("lsp.state failed", |f| f.event == "lsp.state" && f.data["state"] == "failed").await;
    assert_eq!(failed.data["server"], "fake-lua");
    assert_eq!(failed.data["message"], "Fake lua stopped (3).");
    // The next call says why, and does not start the process again at once.
    let args = json!({ "repoId": env.repo_id, "path": "a.lua", "method": "textDocument/hover", "params": {} });
    let error = env.call("lsp.request", args).await.expect_err("failed");
    assert_eq!((error.code, error.message.as_str()), ("E_UNAVAILABLE", "Fake lua stopped (3)."));
    assert_eq!(env.count_log("lua", "start"), 1);
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    assert_eq!((&language(&status, "lua")["state"], &language(&status, "lua")["message"]), (&json!("failed"), &json!("Fake lua stopped (3).")));
    env.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_server_that_does_not_start_fails_the_open_with_a_clear_message() {
    let mut env = Env::new(true, |home, data| {
        let mut broken = ServerSpec::new("broken-lua", "lua", "Broken Lua", "/usr/bin/true", &[]);
        broken.runs_repo_code = false;
        LspOptions { extra_servers: vec![broken], locator: Some(locator(home, data)), ..Default::default() }
    })
    .await;
    env.allow("write").await;
    env.write("a.lua", "x");
    // "true" ends at once: the start fails and the open says so.
    let error = env.call("lsp.open", json!({ "repoId": env.repo_id, "path": "a.lua", "text": "x" })).await.expect_err("no start");
    assert_eq!(error.code, "E_UNAVAILABLE");
    assert!(error.message.starts_with("Broken Lua did not start: "), "{}", error.message);
    let failed = env.events.wait("lsp.state failed", |f| f.event == "lsp.state" && f.data["state"] == "failed").await;
    assert_eq!(failed.data["message"], error.message.as_str());
    assert!(env.handle.manager().list().iter().all(|s| s.state == "failed"));
    // A second open within a minute gets the same answer without a new process.
    let again = env.call("lsp.open", json!({ "repoId": env.repo_id, "path": "a.lua", "text": "x" })).await.expect_err("failed");
    assert_eq!(again.message, error.message);
    assert_eq!(env.events.count("lsp.state"), 1, "one failure, one event");
    env.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_program_that_is_not_there_does_not_start() {
    let mut env = Env::new(true, |home, data| {
        let mut gone = ServerSpec::new("gone-lua", "lua", "Gone Lua", "/nonexistent/server", &[]);
        gone.runs_repo_code = false;
        LspOptions { extra_servers: vec![gone], locator: Some(locator(home, data)), ..Default::default() }
    })
    .await;
    env.allow("write").await;
    env.write("a.lua", "x");
    // The program is not found at all: the language has no server here.
    let error = env.call("lsp.open", json!({ "repoId": env.repo_id, "path": "a.lua", "text": "x" })).await.expect_err("no server");
    assert_eq!(error.code, "E_UNAVAILABLE");
    assert_eq!(error.message, "No language server for this language is on this computer.");
    assert_eq!(error.details.expect("details"), json!({ "language": "lua" }));
    assert_eq!(env.events.count("lsp.state"), 0);
    env.end().await;
}

// ---- Install and uninstall --------------------------------------------------------------------------------------

fn tar_gz(files: Vec<(&str, Vec<u8>, u32)>) -> Vec<u8> {
    let mut builder = tar::Builder::new(Vec::new());
    for (name, data, mode) in files {
        let mut header = tar::Header::new_gnu();
        header.set_size(data.len() as u64);
        header.set_mode(mode);
        header.set_entry_type(tar::EntryType::Regular);
        builder.append_data(&mut header, name, &data[..]).expect("an entry");
    }
    let tar = builder.into_inner().expect("the tar");
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&tar).expect("gzip");
    gz.finish().expect("gzip")
}

fn sha256_hex(bytes: &[u8]) -> String {
    hex(digest::digest(&digest::SHA256, bytes).as_ref())
}

fn sha512_integrity(bytes: &[u8]) -> String {
    // base64 of the SHA-512, as the lock file of npm writes it.
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let sum = digest::digest(&digest::SHA512, bytes);
    let mut out = String::from("sha512-");
    for chunk in sum.as_ref().chunks(3) {
        let n = (u32::from(chunk[0]) << 16) | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8) | u32::from(*chunk.get(2).unwrap_or(&0));
        for i in 0..4 {
            out.push(if i <= chunk.len() { ABC[((n >> (18 - 6 * i)) & 63) as usize] as char } else { '=' });
        }
    }
    out
}

/// A downloader that gives the bytes of an address from a table, and never goes to the network.
fn downloads(table: Vec<(String, Vec<u8>)>) -> (Downloader, Arc<std::sync::Mutex<Vec<String>>>) {
    let asked = Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = asked.clone();
    let table: Arc<HashMap<String, Vec<u8>>> = Arc::new(table.into_iter().collect());
    let download: Downloader = Arc::new(move |url, dest, options| {
        let (table, log) = (table.clone(), log.clone());
        Box::pin(async move {
            log.lock().expect("the log").push(url.clone());
            let Some(bytes) = table.get(&url) else { return Err(EngineError::unavailable("The server answered 404.")) };
            options.cancel.check()?;
            if bytes.len() as u64 > options.max_bytes {
                return Err(EngineError::limit("The file is larger than the catalog says."));
            }
            std::fs::write(&dest, bytes)?;
            (options.on_progress)(bytes.len() as u64, Some(bytes.len() as u64));
            Ok(Downloaded { sha256: sha256_hex(bytes), bytes: bytes.len() as u64 })
        })
    });
    (download, asked)
}

fn recipe(value: Value) -> Recipe {
    serde_json::from_value(value).expect("a recipe")
}

/// An archive with the fake server as the program "bin/fake-tool", below a top folder.
fn tool_archive() -> Vec<u8> {
    let program = std::fs::read(fake_path()).expect("the fake server");
    tar_gz(vec![("top/bin/fake-tool", program, 0o755), ("top/README", b"hello".to_vec(), 0o644)])
}

fn tool_recipe(archive: &[u8]) -> Recipe {
    recipe(json!({
        "id": "fake-tool", "label": "Fake Tool", "version": "1.2.0", "license": "MIT", "homepage": "https://example.com/",
        "source": "archive",
        "artifacts": { "any": { "url": "https://github.com/fake/tool/releases/tool.tar.gz", "sha256": sha256_hex(archive), "size": archive.len(), "format": "tar.gz", "strip": 1 } },
        "entry": "bin/fake-tool",
    }))
}

/// A server of TOML that is the fake server, once it is installed from the recipe "fake-tool".
fn installed_spec(log: &Path) -> ServerSpec {
    let mut spec = ServerSpec::new("fake-installed", "toml", "Fake Installed", "fake-tool-not-in-a-folder", &[]);
    spec.recipe = Some("fake-tool".into());
    spec.env = vec![("FAKE_LOG".into(), log.to_string_lossy().into_owned())];
    spec
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_install_asks_first_checks_the_hash_and_gives_a_working_server() {
    let archive = tool_archive();
    let recipe = tool_recipe(&archive);
    let (download, asked) = downloads(vec![(recipe.artifacts["any"].url.clone(), archive.clone())]);
    let mut env = Env::new(true, |home, data| LspOptions {
        extra_servers: vec![installed_spec(&data.join("tool.log"))],
        recipes: Some(vec![recipe.clone()]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    let data = env.dir.path().join("data");

    // Before: Moss offers the server, and nothing is installed.
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    let toml = language(&status, "toml");
    assert_eq!((&toml["server"], &toml["found"]), (&Value::Null, &Value::Null));
    assert_eq!(toml["install"]["id"], "fake-tool");
    assert_eq!(toml["install"]["version"], "1.2.0");
    assert_eq!(env.ok("lsp.installed", json!({})).await, json!({ "servers": [] }));

    // The install: the dialog (allowed here), the download, the unpack, the install folder.
    let done = env.ok("lsp.install", json!({ "id": "fake-tool" })).await;
    assert_eq!(done, json!({ "id": "fake-tool", "version": "1.2.0" }));
    assert_eq!(asked.lock().expect("the log").len(), 1);
    let folder = data.join("lsp/servers/fake-tool/1.2.0");
    assert!(is_executable(&folder.join("bin/fake-tool")));
    assert_eq!(std::fs::read_to_string(folder.join("README")).expect("README"), "hello");
    let meta: Value = serde_json::from_slice(&std::fs::read(folder.join("install.json")).expect("install.json")).expect("json");
    assert_eq!((&meta["id"], &meta["version"], &meta["source"]), (&json!("fake-tool"), &json!("1.2.0"), &json!("archive")));
    assert_eq!(meta["sha256"], sha256_hex(&archive));
    assert!(!data.join("lsp/tmp").read_dir().map(|mut d| d.next().is_some()).unwrap_or(false), "the work folder is gone");
    let listed = env.ok("lsp.installed", json!({})).await;
    assert_eq!(listed["servers"][0]["id"], "fake-tool");
    assert!(listed["servers"][0]["installedAt"].as_str().is_some_and(|t| t.ends_with('Z')));

    // The progress went to the screens, in order.
    let phases: Vec<String> = {
        env.events.wait("the end of the install", |f| f.event == "lsp.install" && f.data["phase"] == "done").await;
        env.events.seen.iter().filter(|f| f.event == "lsp.install").map(|f| f.data["phase"].as_str().unwrap_or("").to_owned()).collect()
    };
    let mut order: Vec<&str> = phases.iter().map(String::as_str).collect();
    order.dedup();
    assert_eq!(order, ["download", "check", "unpack", "install", "done"]);
    let last = env.events.seen.iter().rev().find(|f| f.event == "lsp.install").expect("an event");
    assert_eq!((&last.data["id"], &last.data["label"], &last.data["version"]), (&json!("fake-tool"), &json!("Fake Tool"), &json!("1.2.0")));

    // The status shows where the server comes from, and the server works.
    env.allow("write").await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    let toml = language(&status, "toml");
    assert_eq!(toml["server"], "fake-installed");
    assert_eq!(toml["found"], json!({ "source": "installed", "from": "Moss", "version": "1.2.0", "recipe": "fake-tool" }));
    env.write("Cargo.toml", "a = 1\n");
    let opened = env.open("Cargo.toml", "a = 1\n").await;
    assert_eq!((&opened["server"], &opened["state"]), (&json!("fake-installed"), &json!("ready")));
    assert!(std::fs::read_to_string(data.join("tool.log")).expect("the log").contains("initialize client=Moss"));

    // The same version again: no dialog, no download.
    env.ok("lsp.install", json!({ "id": "fake-tool" })).await;
    assert_eq!(asked.lock().expect("the log").len(), 2, "the file comes again: Moss installs it again");

    // Uninstall: the server that runs from it stops, the folder goes.
    assert_eq!(env.ok("lsp.uninstall", json!({ "id": "fake-tool" })).await, json!({ "removed": true }));
    assert!(!data.join("lsp/servers/fake-tool").exists());
    assert!(env.handle.manager().list().is_empty());
    assert_eq!(env.ok("lsp.uninstall", json!({ "id": "fake-tool" })).await, json!({ "removed": false }));
    assert_eq!(env.ok("lsp.installed", json!({})).await, json!({ "servers": [] }));
    env.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_install_refuses_what_does_not_match_and_what_the_user_does_not_allow() {
    let archive = tool_archive();
    let good = tool_recipe(&archive);
    let url = good.artifacts["any"].url.clone();
    // The same size, but other bytes: the SHA-256 does not match.
    let mut other = archive.clone();
    let last = other.len() - 1;
    other[last] ^= 0xff;
    let (download, asked) = downloads(vec![(url.clone(), other)]);
    let env = Env::new(true, |home, data| LspOptions {
        recipes: Some(vec![good.clone()]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    let data = env.dir.path().join("data");
    let error = env.call("lsp.install", json!({ "id": "fake-tool" })).await.expect_err("tampered");
    assert_eq!(error.code, "E_TAMPER");
    assert!(error.message.contains("SHA-256"), "{}", error.message);
    assert!(!data.join("lsp/servers").exists() || std::fs::read_dir(data.join("lsp/servers")).expect("dir").next().is_none());
    assert_eq!(asked.lock().expect("log").len(), 1);

    // A "no" in the dialog: nothing is downloaded.
    let (download, asked) = downloads(vec![(url.clone(), archive.clone())]);
    let denied = Env::new(false, |home, data| LspOptions {
        recipes: Some(vec![good.clone()]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    assert_eq!(denied.code("lsp.install", json!({ "id": "fake-tool" })).await, "E_CONFIRM_DENIED");
    assert!(asked.lock().expect("log").is_empty());
    // The same version is here already: there is no dialog to answer, so a "no" cannot stop it.
    let folder = denied.dir.path().join("data/lsp/servers/fake-tool/1.2.0");
    std::fs::create_dir_all(&folder).expect("folder");
    std::fs::write(folder.join("install.json"), "{}").expect("file");
    assert_eq!(denied.ok("lsp.install", json!({ "id": "fake-tool" })).await["version"], "1.2.0");
    assert_eq!(asked.lock().expect("log").len(), 1);
    assert!(is_executable(&folder.join("bin/fake-tool")));

    // The other refusals.
    assert_eq!(env.code("lsp.install", json!({ "id": "nothing-here" })).await, "E_NOT_FOUND");
    for id in ["", "../x", "A", "a b", "-a"] {
        assert_eq!(env.code("lsp.install", json!({ "id": id })).await, "E_INVALID", "{id}");
        assert_eq!(env.code("lsp.uninstall", json!({ "id": id })).await, "E_INVALID", "{id}");
    }
    assert_eq!(env.code("lsp.install", json!({ "id": "fake-tool", "more": 1 })).await, "E_INVALID");
    // A server that was not installed: nothing to remove, and it never leaves the folder of the servers.
    assert_eq!(env.ok("lsp.uninstall", json!({ "id": "fake-tool" })).await, json!({ "removed": false }));
    env.end().await;
    denied.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_install_that_leaves_the_folder_or_misses_its_program_is_refused() {
    // An archive whose program is not where the recipe says.
    let archive = tar_gz(vec![("top/bin/other", b"x".to_vec(), 0o755)]);
    let recipe_missing = tool_recipe(&archive);
    let (download, _) = downloads(vec![(recipe_missing.artifacts["any"].url.clone(), archive)]);
    let env = Env::new(true, |home, data| LspOptions {
        recipes: Some(vec![recipe_missing]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    let error = env.call("lsp.install", json!({ "id": "fake-tool" })).await.expect_err("no program");
    assert_eq!((error.code, error.message.as_str()), ("E_TAMPER", "The server is not in the files that came."));
    let failed = env.call("lsp.installed", json!({})).await.expect("the list");
    assert_eq!(failed, json!({ "servers": [] }));
    env.end().await;

    // An archive that tries to write beside the folder: it is refused after the hash matched.
    let mut evil = tar::Builder::new(Vec::new());
    let mut header = tar::Header::new_gnu();
    header.set_size(1);
    header.set_mode(0o755);
    header.set_entry_type(tar::EntryType::Regular);
    // The writer of the tar crate refuses a "..": the name goes in by its bytes.
    let name = b"top/../../escape";
    header.as_old_mut().name[..name.len()].copy_from_slice(name);
    header.set_cksum();
    evil.append(&header, &b"x"[..]).expect("an entry");
    let tar = evil.into_inner().expect("tar");
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&tar).expect("gzip");
    let evil = gz.finish().expect("gzip");
    let evil_recipe = tool_recipe(&evil);
    let (download, _) = downloads(vec![(evil_recipe.artifacts["any"].url.clone(), evil)]);
    let env = Env::new(true, |home, data| LspOptions {
        recipes: Some(vec![evil_recipe]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    let error = env.call("lsp.install", json!({ "id": "fake-tool" })).await.expect_err("evil");
    assert_eq!(error.code, "E_TAMPER");
    assert!(error.message.contains("\"..\""), "{}", error.message);
    assert!(!env.dir.path().join("data/lsp/escape").exists() && !env.dir.path().join("escape").exists());
    env.end().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_npm_server_installs_from_its_lock_file_with_links_and_no_script() {
    let package = tar_gz(vec![
        (
            "package/package.json",
            br#"{"name":"foo","version":"1.0.0","scripts":{"postinstall":"touch /tmp/enigma-should-not-run"},"bin":{"foo-cli":"bin/cli.js"}}"#.to_vec(),
            0o644,
        ),
        ("package/bin/cli.js", b"#!/usr/bin/env node\nconsole.log('hi')\n".to_vec(), 0o644),
    ]);
    let dep = tar_gz(vec![("package/index.js", b"module.exports = 1\n".to_vec(), 0o644)]);
    let lock = |foo: &str, dep_hash: &str| {
        json!({
            "name": "t", "lockfileVersion": 3, "requires": true,
            "packages": {
                "": { "name": "t", "dependencies": { "foo": "1.0.0" } },
                "node_modules/foo": { "version": "1.0.0", "resolved": "https://registry.npmjs.org/foo/-/foo-1.0.0.tgz", "integrity": foo, "bin": { "foo-cli": "bin/cli.js" } },
                "node_modules/foo/node_modules/@s/dep": { "version": "2.0.0", "resolved": "https://registry.npmjs.org/@s/dep/-/dep-2.0.0.tgz", "integrity": dep_hash },
                "node_modules/win-only": { "version": "1.0.0", "resolved": "https://registry.npmjs.org/win/-/win-1.0.0.tgz", "integrity": "sha512-AAAA", "optional": true, "os": ["win32"] },
                "node_modules/tooling": { "version": "1.0.0", "resolved": "https://registry.npmjs.org/tooling/-/tooling-1.0.0.tgz", "integrity": "sha512-AAAA", "dev": true },
            }
        })
        .to_string()
    };
    let with_lock = |lock: String| {
        let mut r = recipe(json!({
            "id": "fake-npm", "label": "Fake npm server", "version": "1.0.0", "license": "MIT", "homepage": "https://example.com/",
            "source": "npm", "package": "foo", "installedMB": 3, "entry": "node_modules/.bin/foo-cli",
        }));
        r.lock = lock;
        r.package_json = r#"{"name":"t","version":"1.0.0","private":true,"dependencies":{"foo":"1.0.0"}}"#.into();
        r
    };
    let good = with_lock(lock(&sha512_integrity(&package), &sha512_integrity(&dep)));
    let table = vec![
        ("https://registry.npmjs.org/foo/-/foo-1.0.0.tgz".to_owned(), package.clone()),
        ("https://registry.npmjs.org/@s/dep/-/dep-2.0.0.tgz".to_owned(), dep.clone()),
    ];
    let (download, asked) = downloads(table.clone());
    let env = Env::new(true, |home, data| LspOptions {
        recipes: Some(vec![good.clone()]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    let done = env.ok("lsp.install", json!({ "id": "fake-npm" })).await;
    assert_eq!(done["version"], "1.0.0");
    let folder = env.dir.path().join("data/lsp/servers/fake-npm/1.0.0");
    assert_eq!(std::fs::read_to_string(folder.join("node_modules/foo/node_modules/@s/dep/index.js")).expect("dep"), "module.exports = 1\n");
    assert!(folder.join("package.json").exists() && folder.join("package-lock.json").exists());
    let link = folder.join("node_modules/.bin/foo-cli");
    assert_eq!(std::fs::read_link(&link).expect("a link"), Path::new("../foo/bin/cli.js"));
    assert!(is_executable(&folder.join("node_modules/foo/bin/cli.js")));
    // No package for another computer, no package of development, and no script of a package ran.
    let asked = asked.lock().expect("log").clone();
    assert_eq!(asked.len(), 2, "{asked:?}");
    assert!(!Path::new("/tmp/enigma-should-not-run").exists());

    // A package with a hash that is not the one of the lock file: nothing is installed.
    let (download, _) = downloads(vec![table[0].clone(), ("https://registry.npmjs.org/@s/dep/-/dep-2.0.0.tgz".to_owned(), package.clone())]);
    let bad_lock = with_lock(lock(&sha512_integrity(&package), &sha512_integrity(&dep)));
    let env2 = Env::new(true, |home, data| LspOptions {
        recipes: Some(vec![bad_lock]),
        download: Some(download),
        locator: Some(locator(home, data)),
        ..Default::default()
    })
    .await;
    let error = env2.call("lsp.install", json!({ "id": "fake-npm" })).await.expect_err("a bad hash");
    assert_eq!(error.code, "E_TAMPER");
    assert!(error.message.contains("SHA-512 of the package @s/dep"), "{}", error.message);
    assert!(!env2.dir.path().join("data/lsp/servers/fake-npm").exists());
    env.end().await;
    env2.end().await;
}

// ---- Real servers and the network: only when they are asked for ----------------------------------------------------

/// With `ENIGMA_LSP_NET=1`: Moss gets taplo from github.com (4.6 MB, its SHA-256 pinned), checks it, unpacks it,
/// starts it, and opens a file of TOML in it. It needs the network, so it is not part of a normal run.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_real_download_of_taplo_and_a_real_server() {
    if std::env::var("ENIGMA_LSP_NET").ok().as_deref() != Some("1") {
        eprintln!("skipped: set ENIGMA_LSP_NET=1 to download taplo");
        return;
    }
    // The node of this computer, for the server of npm below.
    let node = std::env::var("PATH").unwrap_or_default().split(':').map(|d| Path::new(d).join("node")).find(|p| is_executable(p));
    let node_here = node.is_some();
    let mut env = Env::new(true, |home, data| LspOptions { locator: Some(locator_for_net(home, data)), node, ..Default::default() }).await;
    env.allow("write").await;
    let done = env.ok("lsp.install", json!({ "id": "taplo" })).await;
    eprintln!("net: taplo was downloaded and checked");
    assert_eq!(done["id"], "taplo");
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    let toml = language(&status, "toml");
    assert_eq!(toml["found"]["source"], "installed");
    assert_eq!(toml["found"]["recipe"], "taplo");
    env.write("Cargo.toml", "[package]\nname = \"x\"\nname = \"y\"\n");
    let opened = env.open("Cargo.toml", "[package]\nname = \"x\"\nname = \"y\"\n").await;
    assert_eq!((&opened["server"], &opened["state"]), (&json!("taplo"), &json!("ready")));
    let symbols = env.request("Cargo.toml", "textDocument/documentSymbol", json!({})).await;
    assert!(symbols.is_array() || symbols.is_null(), "{symbols}");
    env.events.wait("the end of the install", |f| f.event == "lsp.install" && f.data["phase"] == "done").await;
    assert_eq!(env.ok("lsp.uninstall", json!({ "id": "taplo" })).await, json!({ "removed": true }));

    // A server of npm: the packages of its lock file, from registry.npmjs.org, each one with its SHA-512.
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    if language(&status, "dockerfile")["install"]["via"] == "npm" && node_here {
        env.ok("lsp.install", json!({ "id": "docker-langserver" })).await;
        env.write("Dockerfile", "FROM alpine\nRUN echo hi\n");
        let opened = env.open("Dockerfile", "FROM alpine\nRUN echo hi\n").await;
        assert_eq!((&opened["server"], &opened["state"]), (&json!("docker-langserver"), &json!("ready")));
        let hover = env.request("Dockerfile", "textDocument/hover", json!({ "position": { "line": 0, "character": 1 } })).await;
        assert!(hover.is_null() || hover.is_object(), "{hover}");
        eprintln!("net: the npm server docker-langserver was installed, started and answered");
        assert_eq!(env.ok("lsp.uninstall", json!({ "id": "docker-langserver" })).await, json!({ "removed": true }));
    }
    env.end().await;
}

/// The finder of a computer that finds nothing on its own: the real download is the only way to a server.
fn locator_for_net(home: &Path, data: &Path) -> Arc<Locator> {
    Arc::new(Locator::new(LocatorOptions {
        user_home: home.to_path_buf(),
        home: data.to_path_buf(),
        find: Some(Arc::new(|_| None)),
        env: Some(HashMap::new()),
        ..Default::default()
    }))
}

/// With `ENIGMA_LSP_NET=1`: the web client of the downloads connects to github.com. Its answer tells the version
/// of TLS (the client shows it). The key exchange group is not shown by the client, so the same configuration
/// (rustls, aws-lc-rs, the verifier of the system) connects once more by itself, and rustls tells the group.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_real_tls_of_the_download_client() {
    if std::env::var("ENIGMA_LSP_NET").ok().as_deref() != Some("1") {
        eprintln!("skipped: set ENIGMA_LSP_NET=1 to connect to github.com");
        return;
    }
    // The client of the downloads, as it is. Through a proxy of the environment the client gives no TLS info (the
    // connection is a tunnel), so the proxy is left out here: the hosts are reached directly.
    let client = enigma_lsp::install::download_client_builder().no_proxy().build().expect("the client");
    // The key exchange group: rustls with the same provider and verifier, through the proxy of the environment if any.
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let verifier = rustls_platform_verifier::Verifier::new(provider.clone()).expect("the verifier");
    let config = Arc::new(
        rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .expect("versions")
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(verifier))
            .with_no_client_auth(),
    );
    // Hosts of the list: the GitHub files, the packages of npm, the files of HashiCorp.
    for host in ["github.com", "registry.npmjs.org", "releases.hashicorp.com"] {
        let response = client.head(format!("https://{host}/")).send().await.expect("the host answers");
        let info = response.extensions().get::<reqwest::tls::TlsInfo>().expect("the client gives the TLS info");
        let version = info.version().expect("rustls tells the version");
        eprintln!("net: the download client negotiated {version:?} with {host} (HTTP {})", response.status().as_u16());
        assert_eq!(version, reqwest::tls::Version::TLS_1_3, "{host}");

        let tcp = tunnel(host, 443).await;
        let name = rustls::pki_types::ServerName::try_from(host.to_owned()).expect("a name");
        let tls = tokio_rustls::TlsConnector::from(config.clone()).connect(name, tcp).await.expect("the handshake");
        let (_, connection) = tls.get_ref();
        let group = connection.negotiated_key_exchange_group().map(|g| format!("{:?}", g.name()));
        eprintln!(
            "net: rustls with the same provider: {:?}, {:?}, key exchange group {group:?}",
            connection.protocol_version(),
            connection.negotiated_cipher_suite().map(|c| c.suite())
        );
        assert_eq!(connection.protocol_version(), Some(rustls::ProtocolVersion::TLSv1_3), "{host}");
        assert!(group.is_some(), "{host}");
    }
}

/// A connection to a host, through the proxy of the environment (a CONNECT) when there is one.
async fn tunnel(host: &str, port: u16) -> tokio::net::TcpStream {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let proxy = std::env::var("HTTPS_PROXY").or_else(|_| std::env::var("https_proxy")).ok().filter(|p| !p.is_empty());
    let Some(proxy) = proxy else {
        return tokio::net::TcpStream::connect((host, port)).await.expect("a connection");
    };
    let address = proxy.trim_start_matches("http://").trim_end_matches('/').to_owned();
    let mut tcp = tokio::net::TcpStream::connect(address).await.expect("the proxy");
    tcp.write_all(format!("CONNECT {host}:{port} HTTP/1.1\r\nHost: {host}:{port}\r\n\r\n").as_bytes()).await.expect("CONNECT");
    let mut answer = Vec::new();
    let mut byte = [0u8; 1];
    while !answer.ends_with(b"\r\n\r\n") {
        assert_eq!(tcp.read(&mut byte).await.expect("the proxy answers"), 1);
        answer.push(byte[0]);
    }
    assert!(String::from_utf8_lossy(&answer).contains(" 200"), "the proxy refused the tunnel");
    tcp
}

/// With `typescript-language-server` on this computer (and a node for it): the real server, the real answers.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_typescript_language_server_when_one_is_here() {
    // The folders of your user are searched (nvm, Volta, Homebrew), not the temp folder of the test.
    let real_home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    let mut env = Env::new(true, |_, data| LspOptions {
        locator: Some(Arc::new(Locator::new(LocatorOptions { user_home: real_home, home: data.to_path_buf(), ..Default::default() }))),
        ..Default::default()
    })
    .await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    let ts = language(&status, "typescript");
    if ts["server"] != "typescript-language-server" || ts["found"].is_null() {
        eprintln!("skipped: no typescript-language-server on this computer");
        return;
    }
    env.allow("write").await;
    env.allow("shell").await;
    env.write("tsconfig.json", "{\"compilerOptions\":{\"strict\":true}}");
    let text = "export function total(a: number, b: number): number { return a + b }\nconst x: string = total(1, 2);\n";
    env.write("src/index.ts", text);
    let opened = env.open("src/index.ts", text).await;
    assert_eq!(opened["state"], "ready");
    let hover = env.request("src/index.ts", "textDocument/hover", json!({ "position": { "line": 1, "character": 18 } })).await;
    assert!(hover.to_string().contains("total"), "{hover}");
    let diag = env.events.diag("src/index.ts", "not assignable").await;
    assert_eq!(diag["path"], "src/index.ts");
    env.end().await;
}

/// With the developer tools of Apple here (they bring clangd): the real server, found by the discovery of this
/// computer, answers for a file of C with a mistake in it.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_clangd_when_the_developer_tools_are_here() {
    let real_home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    let finder = Arc::new(Locator::new(LocatorOptions { user_home: real_home.clone(), home: PathBuf::from("/nonexistent"), ..Default::default() }));
    if !finder.has_developer_tools() {
        eprintln!("skipped: the developer tools of Apple are not here");
        return;
    }
    let mut env = Env::new(true, |_, data| LspOptions {
        locator: Some(Arc::new(Locator::new(LocatorOptions { user_home: real_home, home: data.to_path_buf(), ..Default::default() }))),
        ..Default::default()
    })
    .await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    let cpp = language(&status, "cpp");
    if cpp["server"] != "clangd" || cpp["found"].is_null() {
        eprintln!("skipped: no clangd on this computer");
        return;
    }
    env.allow("write").await;
    let text = "int total(int a, int b) { return a + b; }\nint main(void) { return missing_name + total(1, 2); }\n";
    env.write("main.c", text);
    let opened = env.open("main.c", text).await;
    assert_eq!((&opened["server"], &opened["state"]), (&json!("clangd"), &json!("ready")));
    let diag = env.events.diag("main.c", "missing_name").await;
    assert_eq!(diag["path"], "main.c");
    assert_eq!(diag["diagnostics"][0]["range"]["start"]["line"], 1);
    let hover = env.request("main.c", "textDocument/hover", json!({ "position": { "line": 1, "character": 41 } })).await;
    assert!(hover.to_string().contains("total"), "{hover}");
    let definition = env.request("main.c", "textDocument/definition", json!({ "position": { "line": 1, "character": 41 } })).await;
    assert_eq!(definition[0]["path"], "main.c", "{definition}");
    assert!(!definition.to_string().contains("file://"));
    let symbols = env.request("main.c", "textDocument/documentSymbol", json!({})).await;
    assert!(symbols.to_string().contains("main"), "{symbols}");
    // Moss never lets the server change a file: it asks, and is refused. The files are as they were.
    assert_eq!(std::fs::read_to_string(env.root.join("main.c")).expect("file"), text);
    env.end().await;
}

/// `cargo test -p enigma-lsp --test lsp -- --ignored --nocapture`: what the discovery finds on this computer.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "it reads this computer, and prints"]
async fn the_servers_of_this_computer() {
    let real_home = PathBuf::from(std::env::var("HOME").unwrap_or_default());
    let env = Env::new(true, |_, data| LspOptions {
        locator: Some(Arc::new(Locator::new(LocatorOptions { user_home: real_home, home: data.to_path_buf(), ..Default::default() }))),
        ..Default::default()
    })
    .await;
    let status = env.ok("lsp.status", json!({ "repoId": env.repo_id })).await;
    for l in status["languages"].as_array().expect("a list") {
        let found = &l["found"];
        let line = if found.is_null() {
            let why = if !l["runtime"].is_null() { format!("needs Java {}", l["runtime"]["min"]) } else { "not found".to_owned() };
            format!("-  {:<10} {why}; install: {}; hint: {}", l["language"].as_str().unwrap_or(""), l["install"]["id"], l["hint"])
        } else {
            format!(
                "OK {:<10} {} ({}, {}) shell={}",
                l["language"].as_str().unwrap_or(""),
                l["server"].as_str().unwrap_or(""),
                found["source"].as_str().unwrap_or(""),
                found["from"].as_str().unwrap_or(""),
                l["runsRepoCode"]
            )
        };
        println!("{line}");
    }
    env.end().await;
}
