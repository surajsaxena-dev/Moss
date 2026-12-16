//! A project in a temporary folder, with an engine that has the calls of this module.
#![allow(dead_code)]

use enigma_core::bus::EventFrame;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, FixedHost, Registry, Repo, Scope};
use enigma_debug::Debugger;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::TempDir;

pub struct Kit {
    pub engine: Engine,
    pub core: Arc<Core>,
    pub conn: Arc<Conn>,
    pub repo: Repo,
    pub debugger: Arc<Debugger>,
    events: Mutex<(tokio::sync::broadcast::Receiver<EventFrame>, Vec<EventFrame>)>,
    _project: TempDir,
    _data: TempDir,
}

/// True when a program is on this computer (the tests skip what they cannot run).
pub fn has(program: &str) -> bool {
    enigma_debug::proc::find_jdk_program(program, &enigma_debug::proc::search_path(Path::new("/nonexistent"))).is_some()
}

#[macro_export]
macro_rules! need {
    ($($tool:expr),+) => {
        $(if !$crate::common::has($tool) {
            eprintln!("skipped: {} is not on this computer", $tool);
            return;
        })+
    };
}

impl Kit {
    /// A project that may run programs.
    pub async fn new() -> Self {
        let kit = Self::without_consent().await;
        kit.core.repos.set(&kit.repo.id, Scope::Shell, true).unwrap();
        kit
    }

    pub async fn without_consent() -> Self {
        Self::build(None).await
    }

    /// A project that may run programs, with the real home folder of this user (for the tools
    /// that keep their packages there).
    pub async fn with_real_home() -> Self {
        let kit = Self::build(std::env::var_os("HOME").map(PathBuf::from)).await;
        kit.core.repos.set(&kit.repo.id, Scope::Shell, true).unwrap();
        kit
    }

    async fn build(home: Option<PathBuf>) -> Self {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let core = Core::new(CoreOptions {
            data_dir: data.path().join("enigma"),
            home: home.unwrap_or_else(|| data.path().join("home")),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .unwrap();
        let (repo, _) = core.repos.mount(project.path()).unwrap();
        let mut r = Registry::new();
        let debugger = enigma_debug::register(&mut r, &core);
        let events = Mutex::new((core.bus.subscribe(), Vec::new()));
        Self { engine: Engine::new(core.clone(), r), core, conn: Conn::new(), repo, debugger, events, _project: project, _data: data }
    }

    /// All the events so far. What was published before this call is in the list.
    pub fn all_events(&self) -> Vec<EventFrame> {
        let mut g = self.events.lock().unwrap();
        loop {
            match g.0.try_recv() {
                Ok(e) => g.1.push(e),
                Err(tokio::sync::broadcast::error::TryRecvError::Lagged(_)) => continue,
                Err(_) => break,
            }
        }
        g.1.clone()
    }

    pub fn id(&self) -> &str {
        &self.repo.id
    }

    pub fn root(&self) -> &Path {
        &self.repo.root
    }

    pub fn path(&self, rel: &str) -> PathBuf {
        self.repo.root.join(rel)
    }

    pub fn put(&self, rel: &str, text: &str) {
        let p = self.path(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, text).unwrap();
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(&self.conn, name, args).await
    }

    pub async fn ok(&self, name: &str, args: Value) -> Value {
        match self.call(name, args).await {
            Ok(v) => v,
            Err(e) => panic!("{name} failed: {e}"),
        }
    }

    /// The events `debug.event` of a run, so far.
    pub fn run_events(&self, id: &str) -> Vec<Value> {
        self.all_events()
            .iter()
            .filter(|e| e.event == "debug.event" && e.data["id"] == id)
            .map(with_route)
            .collect()
    }

    pub fn bus_events(&self, name: &str) -> Vec<Value> {
        self.all_events().iter().filter(|e| e.event == name).map(|e| e.data.clone()).collect()
    }

    /// All the text that a run printed, from its output events, without the colors of a terminal.
    pub fn output(&self, id: &str, stream: &str) -> String {
        let raw: String = self
            .run_events(id)
            .iter()
            .filter(|d| d["event"]["type"] == "output" && d["event"]["stream"] == stream)
            .map(|d| d["event"]["text"].as_str().unwrap_or("").to_owned())
            .collect();
        strip_ansi(&raw)
    }

    /// The record of a run now.
    pub async fn info(&self, id: &str) -> Value {
        let list = self.ok("debug.list", json!({ "repoId": self.id() })).await;
        list["sessions"].as_array().unwrap().iter().find(|s| s["id"] == id).cloned().unwrap_or(Value::Null)
    }

    /// Wait until a run is in a state ("paused", "ended"...). Gives its record.
    pub async fn wait_state(&self, id: &str, state: &str) -> Value {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            let info = self.info(id).await;
            if info["state"] == state {
                return info;
            }
            if Instant::now() > end {
                panic!("the run never was {state}: {info}\noutput: {}{}", self.output(id, "stdout"), self.output(id, "stderr"));
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// Wait for the next pause (the number of pauses grows) and give it.
    pub async fn wait_pause(&self, id: &str, count: usize) -> Value {
        let end = Instant::now() + Duration::from_secs(30);
        loop {
            let a = self.ok("debug.attach", json!({ "repoId": self.id(), "id": id })).await;
            let pauses = a["pauses"].as_array().unwrap();
            if pauses.len() >= count {
                return pauses[count - 1].clone();
            }
            if Instant::now() > end {
                panic!(
                    "no pause number {count}: {}\noutput: {}{}",
                    a["session"],
                    self.output(id, "stdout"),
                    self.output(id, "stderr")
                );
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    pub async fn start(&self, args: Value) -> String {
        let r = self.ok("debug.start", args).await;
        r["session"]["id"].as_str().unwrap().to_owned()
    }

    pub async fn control(&self, id: &str, action: &str) {
        self.ok("debug.control", json!({ "repoId": self.id(), "id": id, "action": action })).await;
    }

    pub async fn stop_all(&self) {
        self.debugger.shutdown().await;
    }
}

/// The value of a variable by name in a list of variables.
pub fn var<'a>(list: &'a Value, name: &str) -> &'a Value {
    list.as_array().unwrap().iter().find(|v| v["name"] == name).unwrap_or(&Value::Null)
}

pub fn strip_ansi(text: &str) -> String {
    let mut out = String::new();
    let mut it = text.chars();
    while let Some(c) = it.next() {
        if c == '\u{1b}' {
            for x in it.by_ref() {
                if x == 'm' {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

impl Kit {
    /// The record of a test run now.
    pub async fn test_info(&self, id: &str) -> Value {
        let list = self.ok("dev.tests.list", json!({ "repoId": self.id() })).await;
        list["runs"].as_array().unwrap().iter().find(|s| s["id"] == id).cloned().unwrap_or(Value::Null)
    }

    pub async fn wait_tests(&self, id: &str) -> Value {
        let end = Instant::now() + Duration::from_secs(60);
        loop {
            let info = self.test_info(id).await;
            if info["state"] == "ended" {
                return info;
            }
            if Instant::now() > end {
                panic!("the tests never ended: {info}");
            }
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    /// The `dev.tests.event` events of a test run, so far.
    pub fn test_events(&self, id: &str) -> Vec<Value> {
        self.all_events()
            .iter()
            .filter(|e| e.event == "dev.tests.event" && e.data["id"] == id)
            .map(with_route)
            .collect()
    }

    pub async fn run_tests(&self, runner: &str, dir: &str, tests: Value) -> String {
        let r = self.ok("dev.tests.run", json!({ "repoId": self.id(), "runner": runner, "dir": dir, "tests": tests })).await;
        r["run"]["id"].as_str().unwrap().to_owned()
    }
}

/// A python program that has pytest, or None.
pub fn python_with_pytest() -> Option<std::path::PathBuf> {
    let mut dirs = enigma_debug::proc::search_path(Path::new("/nonexistent"));
    dirs.push(PathBuf::from("/usr/local/bin"));
    for d in dirs {
        let p = d.join("python3");
        if p.is_file() {
            let ok = std::process::Command::new(&p).args(["-c", "import pytest"]).output().map(|o| o.status.success()).unwrap_or(false);
            if ok {
                return Some(p);
            }
        }
    }
    None
}

/// The data of an event, with the connections it goes to as "conns" (from `EventFrame::to`),
/// so the tests check where the host sends it.
fn with_route(e: &enigma_core::EventFrame) -> Value {
    let mut d = e.data.clone();
    if let Some(to) = &e.to {
        d["conns"] = serde_json::json!(to.to_vec());
    }
    d
}
