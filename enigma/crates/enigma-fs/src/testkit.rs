//! A project in a temporary folder, with an engine that has the calls of this module.

use crate::Options;
use enigma_core::bus::EventFrame;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, FixedHost, Registry, Repo, Scope};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::broadcast;

pub(crate) struct Kit {
    pub engine: Engine,
    pub core: Arc<Core>,
    pub conn: Arc<Conn>,
    pub repo: Repo,
    pub events: tokio::sync::Mutex<broadcast::Receiver<EventFrame>>,
    _project: TempDir,
    _data: TempDir,
}

impl Kit {
    /// A project that Moss may read.
    pub async fn new() -> Self {
        Self::with(Options::default()).await
    }

    pub async fn with(options: Options) -> Self {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let core = Core::new(CoreOptions {
            data_dir: data.path().join("enigma"),
            home: data.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .unwrap();
        let (repo, _) = core.repos.mount(project.path()).unwrap();
        let mut r = Registry::new();
        crate::register_with(&mut r, &core, options);
        let events = tokio::sync::Mutex::new(core.bus.subscribe());
        Self {
            engine: Engine::new(core.clone(), r),
            core,
            conn: Conn::new(),
            repo,
            events,
            _project: project,
            _data: data,
        }
    }

    /// A project that Moss may change too.
    pub async fn writable() -> Self {
        let kit = Self::new().await;
        kit.allow_write();
        kit
    }

    pub fn allow_write(&self) {
        self.core.repos.set(&self.repo.id, Scope::Write, true).unwrap();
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

    /// Put a file in the project, with its folders.
    pub fn put(&self, rel: &str, bytes: impl AsRef<[u8]>) {
        let p = self.path(rel);
        std::fs::create_dir_all(p.parent().unwrap()).unwrap();
        std::fs::write(p, bytes.as_ref()).unwrap();
    }

    pub fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.path(rel)).unwrap()
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(&self.conn, name, args).await
    }

    /// The events that came so far.
    pub async fn drain(&self) -> Vec<EventFrame> {
        let mut rx = self.events.lock().await;
        let mut out = Vec::new();
        while let Ok(e) = rx.try_recv() {
            out.push(e);
        }
        out
    }

    /// Wait for an event with this name, up to a few seconds.
    pub async fn wait_for(&self, name: &str, pick: impl Fn(&Value) -> bool) -> Option<EventFrame> {
        let mut rx = self.events.lock().await;
        let end = tokio::time::Instant::now() + Duration::from_secs(8);
        loop {
            let left = end.saturating_duration_since(tokio::time::Instant::now());
            match tokio::time::timeout(left, rx.recv()).await {
                Ok(Ok(e)) if e.event == name && pick(&e.data) => return Some(e),
                Ok(Ok(_)) | Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                _ => return None,
            }
        }
    }
}
