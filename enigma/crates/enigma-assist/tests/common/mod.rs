//! The kit of the tests of a whole session: an Enigma core with a project, the assistant module
//! registered with the fake programs, a double for the terminals, and a vault in memory. The
//! tests never run a real assistant program, and never touch the real Keychain.
#![allow(dead_code)]

use enigma_assist::{Assist, Options, Programs, TaskTerms, register_with};
use enigma_core::bus::EventFrame;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Ctx, Engine, FixedHost, Registry, Result, Scope};
use enigma_net::MemoryVault;
use enigma_term::TaskSpec;
use serde_json::{Value, json};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::broadcast;

pub const FAKE_CLAUDE: &str = env!("CARGO_BIN_EXE_fake-claude");

/// The double of the terminals: it keeps each task that a call opens.
#[derive(Default)]
pub struct Terms {
    pub tasks: Mutex<Vec<(String, TaskSpec)>>,
}

impl TaskTerms for Terms {
    fn open_task<'a>(
        &'a self,
        ctx: &'a Ctx,
        repo_id: &'a str,
        task: TaskSpec,
        _cols: u16,
        _rows: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>> {
        Box::pin(async move {
            // As the real terminals do: a task needs the consent "shell".
            ctx.core.require(repo_id, Scope::Shell)?;
            let id = task.id.clone();
            self.tasks.lock().unwrap().push((repo_id.to_owned(), task));
            Ok(json!({ "terminal": { "id": "t_fake", "task": id }, "scrollback": "", "seq": 0 }))
        })
    }
}

pub struct Kit {
    pub _dir: tempfile::TempDir,
    pub engine: Engine,
    pub core: Arc<Core>,
    pub conn: Arc<Conn>,
    pub svc: Arc<Assist>,
    pub home: PathBuf,
    pub project: PathBuf,
    pub repo_id: String,
    pub rx: broadcast::Receiver<EventFrame>,
    pub terms: Arc<Terms>,
    pub vault: Arc<MemoryVault>,
}

pub fn script(models: Value) -> Value {
    json!({
        "model": "claude-fake-1",
        "auth": { "loggedIn": true, "authMethod": "claude.ai", "apiProvider": "firstParty", "email": "sam@example.com", "orgName": "Acme", "subscriptionType": "max" },
        "account": { "email": "sam@example.com" },
        "models": models,
        "steps": [],
    })
}

pub fn models() -> Value {
    json!([
        { "value": "default", "displayName": "Default", "description": "Use the default", "supportsEffort": true, "supportedEffortLevels": ["low", "medium", "high"] },
        { "value": "opus", "displayName": "Opus", "description": "Big", "supportsEffort": true, "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"] },
        { "value": "haiku", "displayName": "Haiku", "description": "Small", "supportsEffort": false }
    ])
}

impl Kit {
    pub async fn new() -> Self {
        Self::with(true).await
    }

    /// `allow`: what the dialogs answer.
    pub async fn with(allow: bool) -> Self {
        Self::build(allow, |_, _, _| {}).await
    }

    /// `tweak` may name more fake programs: it gets the programs, the home and the project folder.
    pub async fn build(allow: bool, tweak: impl FnOnce(&mut Programs, &Path, &Path)) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let base = dir.path().canonicalize().unwrap();
        let home = base.join("home");
        let project = base.join("project");
        std::fs::create_dir_all(home.join(".fake-claude")).unwrap();
        std::fs::create_dir_all(project.join("src")).unwrap();
        std::fs::write(project.join("src/a.ts"), "one\ntwo\nthree\n").unwrap();
        std::fs::write(project.join(".env"), "SECRET=1\n").unwrap();
        let core = Core::new(CoreOptions {
            data_dir: base.join("data"),
            home: base.join("userhome"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(allow)),
        })
        .unwrap();
        let mut r = Registry::new();
        enigma_core::sys::register(&mut r);
        let terms = Arc::new(Terms::default());
        let vault = Arc::new(MemoryVault::new());
        let mut programs = Programs {
            home: home.clone(),
            claude: Some(PathBuf::from(FAKE_CLAUDE)),
            // No program of this Mac: only the fakes of the test.
            path_var: Some(String::new()),
            only_path: true,
            ..Programs::default()
        };
        tweak(&mut programs, &home, &project);
        let svc = register_with(&mut r, &core, Options { vault: vault.clone(), terms: terms.clone(), programs: Some(programs) });
        let (repo, _) = core.repos.mount(&project).unwrap();
        let rx = core.bus.subscribe();
        let engine = Engine::new(core.clone(), r);
        Self { _dir: dir, engine, core, conn: Conn::new(), svc, home, project: repo.root.clone(), repo_id: repo.id, rx, terms, vault }
    }

    pub fn set_script(&self, script: Value) {
        std::fs::write(self.home.join(".fake-claude/script.json"), script.to_string()).unwrap();
    }

    pub fn log(&self) -> Vec<Value> {
        std::fs::read_to_string(self.home.join(".fake-claude/log.jsonl"))
            .unwrap_or_default()
            .lines()
            .filter_map(|l| serde_json::from_str(l).ok())
            .collect()
    }

    /// The arguments of the last run of the fake.
    pub fn last_argv(&self) -> Vec<String> {
        self.log()
            .iter()
            .rev()
            .find_map(|l| l.get("argv").and_then(Value::as_array).map(|a| a.iter().filter_map(|x| x.as_str().map(str::to_owned)).collect()))
            .unwrap_or_default()
    }

    pub fn last_env(&self) -> Value {
        self.log().iter().rev().find_map(|l| l.get("env").cloned()).unwrap_or(Value::Null)
    }

    pub fn outcomes(&self) -> Vec<Value> {
        self.log().iter().filter_map(|l| l.get("outcome").cloned()).collect()
    }

    pub fn flag(&self, name: &str) -> Option<String> {
        let argv = self.last_argv();
        argv.iter().position(|a| a == name).and_then(|i| argv.get(i + 1).cloned())
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.engine.call(&self.conn, name, args).await
    }

    pub async fn ok(&self, name: &str, args: Value) -> Value {
        match self.call(name, args).await {
            Ok(v) => v,
            Err(e) => panic!("{name} failed: {e} {:?}", e.details),
        }
    }

    pub async fn err(&self, name: &str, args: Value) -> enigma_core::EngineError {
        match self.call(name, args).await {
            Ok(v) => panic!("{name} should fail, it gave {v}"),
            Err(e) => e,
        }
    }

    /// The consents of the project, and the consent of Claude to read it (set without dialogs).
    pub fn allow(&self, write: bool, shell: bool) {
        if write {
            self.core.repos.set(&self.repo_id, Scope::Write, true).unwrap();
        }
        if shell {
            self.core.repos.set(&self.repo_id, Scope::Shell, true).unwrap();
        }
    }

    pub fn allow_claude(&self) {
        self.svc.grant_consent(&self.repo_id, enigma_assist::types::ProviderId::Claude, "default").unwrap();
    }

    pub async fn session(&self, extra: Value) -> String {
        let mut args = json!({ "provider": "claude", "repoId": self.repo_id });
        for (k, v) in extra.as_object().cloned().unwrap_or_default() {
            args[k] = v;
        }
        self.ok("assist.session.start", args).await["session"]["id"].as_str().unwrap().to_owned()
    }

    /// The next `assist.event` of a session that a test picks, or a panic after 30 seconds.
    pub async fn next_event(&mut self, session: &str, pick: impl Fn(&Value) -> bool) -> Value {
        let wait = async {
            loop {
                match self.rx.recv().await {
                    Ok(f) if f.event == "assist.event" && f.data["sessionId"] == session && { if std::env::var("KIT_DEBUG").is_ok() { eprintln!("EVENT {}", f.data); } pick(&f.data) } => return f.data,
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(e) => panic!("the bus ended: {e}"),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), wait).await.expect("an event did not come in 30 s")
    }

    pub async fn next_kind(&mut self, session: &str, kind: &str) -> Value {
        self.next_event(session, |d| d["kind"] == kind).await
    }

    /// Send a message and collect the events of the turn until it ends.
    pub async fn turn(&mut self, session: &str, text: &str) -> Vec<Value> {
        self.ok("assist.send", json!({ "sessionId": session, "text": text })).await;
        self.until_end(session).await
    }

    pub async fn until_end(&mut self, session: &str) -> Vec<Value> {
        let mut events = Vec::new();
        loop {
            let e = self.next_event(session, |_| true).await;
            let end = e["kind"] == "done" || e["kind"] == "error";
            events.push(e);
            if end {
                return events;
            }
        }
    }

    /// Wait until the fake has started the turn (its log has the message of the user).
    pub async fn fake_started(&self) {
        for _ in 0..200 {
            if self.log().iter().any(|l| l.get("user").is_some()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("the fake did not start the turn");
    }

    pub fn a_file(&self, rel: &str) -> String {
        std::fs::read_to_string(self.project.join(rel)).unwrap()
    }

    pub fn write_project(&self, rel: &str, text: &str) {
        let path = self.project.join(rel);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
    }
}

pub fn text_of(events: &[Value]) -> String {
    events.iter().filter(|e| e["kind"] == "text").map(|e| e["delta"].as_str().unwrap_or("")).collect()
}

pub fn kinds(events: &[Value]) -> Vec<String> {
    events.iter().map(|e| e["kind"].as_str().unwrap_or("").to_owned()).collect()
}

pub fn suggest(path: &str, old: &str, new: &str) -> Value {
    json!({ "mcp": { "server": "moss", "tool": "suggest_change", "args": { "path": path, "edits": [{ "old": old, "new": new }], "summary": "a change" } } })
}

pub fn exists(p: &Path) -> bool {
    p.exists()
}

impl Kit {
    /// The next event of the bus with this name that a test picks.
    pub async fn next_bus(&mut self, name: &str, pick: impl Fn(&Value) -> bool) -> Value {
        let wait = async {
            loop {
                match self.rx.recv().await {
                    Ok(f) if f.event == name && pick(&f.data) => return f.data,
                    Ok(_) => {}
                    Err(broadcast::error::RecvError::Lagged(_)) => {}
                    Err(e) => panic!("the bus ended: {e}"),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(30), wait).await.expect("an event did not come in 30 s")
    }
}
