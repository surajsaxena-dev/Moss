//! The engine: the shared state (`Core`), the calls that the modules register
//! (`Registry`), and the dispatch of one call (`Engine::call`).
//!
//! A call has a name ("fs.read") and JSON arguments, and gives JSON or an
//! `EngineError`. Each module registers its calls with typed arguments, so
//! serde checks the arguments before a handler runs. A name that no module
//! registered is a function that this build of Moss does not have yet.

use crate::bus::{Bus, Topics};
use crate::error::{EngineError, Result, Scope};
use crate::host::{BoxFuture, Confirm, Host};
use crate::repos::{Repo, Repos};
use crate::store::{KeySource, Sealed, make_private_dir};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, RwLock};
use std::time::{Duration, Instant};

pub struct CoreOptions {
    /// The data folder of Enigma. Only your user can open it.
    pub data_dir: PathBuf,
    /// The home folder of your user.
    pub home: PathBuf,
    pub keys: Box<dyn KeySource>,
    pub host: Arc<dyn Host>,
}

type RepoHook = Box<dyn Fn(&str, Option<Scope>) + Send + Sync>;
type ConnHook = Box<dyn Fn(u64) + Send + Sync>;
type StopHook = Box<dyn Fn() -> BoxFuture<()> + Send + Sync>;

/// The state that every module shares.
pub struct Core {
    pub data_dir: PathBuf,
    pub home: PathBuf,
    pub bus: Bus,
    pub repos: Repos,
    pub sealed: Sealed,
    pub host: Arc<dyn Host>,
    dialogs: Mutex<VecDeque<Instant>>,
    repo_hooks: RwLock<Vec<RepoHook>>,
    conn_hooks: RwLock<Vec<ConnHook>>,
    stop_hooks: RwLock<Vec<StopHook>>,
}

/// Native dialogs in one minute, at most. A page cannot flood you with dialogs.
const DIALOGS_PER_MINUTE: usize = 3;

impl Core {
    pub fn new(options: CoreOptions) -> Result<Arc<Self>> {
        make_private_dir(&options.data_dir)?;
        let data_dir = options.data_dir.canonicalize()?;
        let sealed = Sealed::open(data_dir.join("sealed"), options.keys.as_ref())?;
        let repos = Repos::load(data_dir.join("repos.json"), &data_dir, &options.home);
        Ok(Arc::new(Self {
            home: options.home,
            bus: Bus::new(),
            repos,
            sealed,
            host: options.host,
            dialogs: Mutex::new(VecDeque::new()),
            repo_hooks: RwLock::new(Vec::new()),
            conn_hooks: RwLock::new(Vec::new()),
            stop_hooks: RwLock::new(Vec::new()),
            data_dir,
        }))
    }

    /// Run `f` when a repo leaves the list (scope None), or loses a consent.
    pub fn on_repo_closed(&self, f: impl Fn(&str, Option<Scope>) + Send + Sync + 'static) {
        self.repo_hooks.write().unwrap_or_else(|e| e.into_inner()).push(Box::new(f));
    }

    /// Run `f` when a screen connection ends.
    pub fn on_disconnect(&self, f: impl Fn(u64) + Send + Sync + 'static) {
        self.conn_hooks.write().unwrap_or_else(|e| e.into_inner()).push(Box::new(f));
    }

    /// Run `f` when the host stops Enigma: a module ends the processes that it started.
    pub fn on_shutdown(&self, f: impl Fn() -> BoxFuture<()> + Send + Sync + 'static) {
        self.stop_hooks.write().unwrap_or_else(|e| e.into_inner()).push(Box::new(f));
    }

    /// Stop every module at once, and wait at most `limit` for them. The host calls it once,
    /// when Moss quits, so no terminal, server or kernel outlives the app.
    pub async fn shutdown(&self, limit: Duration) {
        let tasks: Vec<_> = self
            .stop_hooks
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .map(|hook| tokio::spawn(hook()))
            .collect();
        let all = async {
            for task in tasks {
                let _ = task.await;
            }
        };
        if tokio::time::timeout(limit, all).await.is_err() {
            tracing::warn!("a module did not stop in time");
        }
    }

    pub fn repo_closed(&self, repo_id: &str, scope: Option<Scope>) {
        for hook in self.repo_hooks.read().unwrap_or_else(|e| e.into_inner()).iter() {
            hook(repo_id, scope);
        }
    }

    pub fn disconnected(&self, conn: u64) {
        for hook in self.conn_hooks.read().unwrap_or_else(|e| e.into_inner()).iter() {
            hook(conn);
        }
    }

    /// Ask in a native dialog. A no is `E_CONFIRM_DENIED`; too many dialogs is `E_RATE`.
    pub async fn ask(&self, question: Confirm) -> Result<()> {
        {
            let mut shown = self.dialogs.lock().unwrap_or_else(|e| e.into_inner());
            let now = Instant::now();
            while shown.front().is_some_and(|t| now.duration_since(*t) > Duration::from_secs(60)) {
                shown.pop_front();
            }
            if shown.len() >= DIALOGS_PER_MINUTE {
                return Err(EngineError::rate(
                    "Moss shows at most three dialogs in a minute. Wait a moment, then try again.",
                ));
            }
            shown.push_back(now);
        }
        if self.host.confirm(question).await { Ok(()) } else { Err(EngineError::confirm_denied()) }
    }

    /// The repo, when it has the consent.
    pub fn require(&self, repo_id: &str, scope: Scope) -> Result<Repo> {
        self.repos.require(repo_id, scope)
    }
}

/// One connection of the screens: the window of Moss.app, or one page of the dev server.
pub struct Conn {
    pub id: u64,
    pub topics: Topics,
}

static NEXT_CONN: AtomicU64 = AtomicU64::new(1);

impl Conn {
    pub fn new() -> Arc<Self> {
        Arc::new(Self { id: NEXT_CONN.fetch_add(1, Ordering::Relaxed), topics: Topics::default() })
    }

    /// True when the host sends this event to this connection: its topic is subscribed, and
    /// the event is for every connection or names this one.
    pub fn wants(&self, frame: &crate::bus::EventFrame) -> bool {
        self.topics.matches(&frame.event) && frame.to.as_ref().is_none_or(|to| to.contains(&self.id))
    }
}

/// What a handler gets: the core, and the connection that called.
#[derive(Clone)]
pub struct Ctx {
    pub core: Arc<Core>,
    pub conn: Arc<Conn>,
}

type Handler = Arc<dyn Fn(Ctx, Value) -> BoxFuture<Result<Value>> + Send + Sync>;

#[derive(Default)]
pub struct Registry {
    handlers: HashMap<&'static str, Handler>,
}

impl Registry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Register a call. Its arguments must parse as `A`, or the call fails with `E_INVALID`.
    pub fn add<A, R, F, Fut>(&mut self, name: &'static str, f: F)
    where
        A: DeserializeOwned + Send + 'static,
        R: Serialize + Send + 'static,
        F: Fn(Ctx, A) -> Fut + Send + Sync + 'static,
        Fut: Future<Output = Result<R>> + Send + 'static,
    {
        assert!(!self.handlers.contains_key(name), "{name} is registered twice");
        let f = Arc::new(f);
        self.handlers.insert(
            name,
            Arc::new(move |ctx, args| {
                let f = f.clone();
                Box::pin(async move {
                    let args = if args.is_null() { Value::Object(Default::default()) } else { args };
                    let args: A = serde_json::from_value(args)
                        .map_err(|e| EngineError::invalid(format!("{name}: {e}")))?;
                    let out = f(ctx, args).await?;
                    serde_json::to_value(out).map_err(|e| EngineError::internal(e.to_string()))
                })
            }),
        );
    }

    pub fn names(&self) -> Vec<&'static str> {
        let mut names: Vec<_> = self.handlers.keys().copied().collect();
        names.sort_unstable();
        names
    }
}

#[derive(Clone)]
pub struct Engine {
    core: Arc<Core>,
    handlers: Arc<HashMap<&'static str, Handler>>,
}

impl Engine {
    pub fn new(core: Arc<Core>, registry: Registry) -> Self {
        Self { core, handlers: Arc::new(registry.handlers) }
    }

    pub fn core(&self) -> &Arc<Core> {
        &self.core
    }

    pub fn has(&self, name: &str) -> bool {
        self.handlers.contains_key(name)
    }

    /// Run one call. A panic in a handler fails only that call.
    pub async fn call(&self, conn: &Arc<Conn>, name: &str, args: Value) -> Result<Value> {
        let Some(handler) = self.handlers.get(name) else {
            return Err(EngineError::unavailable(format!("{name} is not in this build of Moss yet.")));
        };
        let ctx = Ctx { core: self.core.clone(), conn: conn.clone() };
        let task = tokio::spawn(handler(ctx, args));
        match task.await {
            Ok(result) => result,
            Err(_) => {
                tracing::error!(call = name, "a call stopped");
                Err(EngineError::internal(format!("{name} stopped. Moss logged it.")))
            }
        }
    }

    /// A screen connection ended: the modules let go of what it held.
    pub fn disconnect(&self, conn: &Conn) {
        self.core.disconnected(conn.id);
    }
}
