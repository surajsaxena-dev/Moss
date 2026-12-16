//! `relay.places`: the places of the APIs of a project (prod, staging, a port on this
//! computer), found in the files of the project itself: CI environments, ingresses, DNS
//! records, API descriptions, config files, .env files, Compose ports and the docs. Nothing
//! goes to the network.
//!
//! - Each detector reads one kind of file and gives candidates (`relay/*.rs`). The merge
//!   (`normalize`) names one environment for each place, drops the doubles and the
//!   placeholders, and keeps at most 200 places.
//! - Of an `.env` file, only the origin and the base path of an address leave the code. No
//!   other value of the file is ever returned, and no other reader sees its text.
//! - The result stays in a cache for each project until its files or its git change, or for
//!   10 minutes at most. With `fresh`, the files are read again.
//! - Reading needs no consent. The walk stays inside the project, follows no link, and leaves
//!   out the tool folders and the secret files (an `.env` file is the one exception).

mod address;
mod ci;
mod collections;
mod compose;
mod configs;
mod docs;
mod dotenv;
mod k8s;
mod normalize;
mod openapi;
mod platforms;
mod spring;
mod terraform;
mod types;
mod yaml;

#[cfg(test)]
mod tests;

use enigma_core::bus::EventFrame;
use enigma_core::paths;
use enigma_core::repos::valid_id;
use enigma_core::{Core, Ctx, EngineError, Registry, Result};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::io::Read;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::{OnceCell, broadcast};
use types::{Candidate, Detector, Place, PlaceFile};

/// The longest time that a read of the places stays in the cache.
pub(crate) const PLACES_MAX_AGE: Duration = Duration::from_secs(10 * 60);

/// The most files, the most bytes of a file, the most bytes of all files, and the most entries
/// of the disk that a read looks at.
const MAX_FILES: usize = 5000;
const MAX_BYTES: u64 = 1024 * 1024;
const MAX_TOTAL: u64 = 48 * 1024 * 1024;
const MAX_SEEN: usize = 200_000;

/// Folders that hold tools or downloads, not project code.
const SKIP_DIRS: &[&str] = &[
    "node_modules", "dist", "build", ".next", ".turbo", "target", "vendor", "__pycache__", ".venv", "venv", ".cache",
    "coverage",
];

/// Dot folders that hold deploy jobs. The place finder reads them; other dot folders hold tools.
const PLACE_DOT_DIRS: &[&str] = &[".github", ".gitlab"];

/// The detectors, the surest kinds of file first.
const DETECTORS: [Detector; 11] = [
    ci::DETECTOR,
    k8s::DETECTOR,
    openapi::DETECTOR,
    platforms::DETECTOR,
    terraform::DETECTOR,
    spring::DETECTOR,
    configs::DETECTOR,
    collections::DETECTOR,
    dotenv::DETECTOR,
    compose::DETECTOR,
    docs::DETECTOR,
];

/// True for a file that a detector reads.
pub(crate) fn wants_file(path: &str) -> bool {
    DETECTORS.iter().any(|d| (d.wants)(path))
}

/// The places of an API in the files of its project.
pub(crate) fn find_places(files: &[PlaceFile]) -> Vec<Place> {
    let mut all: Vec<Candidate> = Vec::new();
    for file in files {
        // An .env file goes to the .env reader only: no other reader sees its text.
        let only_env = [dotenv::DETECTOR];
        let readers: &[Detector] = if (dotenv::DETECTOR.wants)(&file.path) { &only_env } else { &DETECTORS };
        for d in readers {
            if (d.wants)(&file.path) {
                all.extend((d.find)(file));
            }
        }
    }
    normalize::normalize(&all, 200)
}

// ---------------------------------------------------------------------------
// The walk

static ENV_NAME: LazyLock<Regex> =
    LazyLock::new(|| address::re(r"^\.env(?:\.[a-z0-9_-]+){1,3}$"));

fn is_secret_name(name: &str) -> bool {
    crate::secrets::secret_reason(name).is_some()
}

/// The one exception to the secret rules. A file named ".env" or ".env.<name>" holds the web
/// addresses of the environments. It is read only to give its text to the .env reader of the
/// place finder; only the addresses that the reader keeps leave. No other secret file is read:
/// not "credentials.json", not a key, not even a key file named ".env.pem".
fn env_file_for_places(name: &str) -> bool {
    let lower = name.to_lowercase();
    if lower != ".env" && !ENV_NAME.is_match(&lower) {
        return false;
    }
    // Without its first dot, the name must not be a secret by any other rule.
    !is_secret_name(&lower[1..])
}

/// What one read of a project gives.
pub(crate) struct Found {
    pub places: Vec<Place>,
    pub files: usize,
    pub truncated: bool,
}

/// Text of a file of the project, or None for a large or a binary file, or for a path that is
/// not a plain file inside the project.
fn read_text(root: &Path, rel: &str, size: u64, max: u64) -> Option<String> {
    if size > max {
        return None;
    }
    let abs = paths::resolve(root, rel).ok()?;
    let mut file = std::fs::OpenOptions::new().read(true).custom_flags(libc::O_NOFOLLOW).open(abs).ok()?;
    let mut bytes = Vec::new();
    file.by_ref().take(max + 1).read_to_end(&mut bytes).ok()?;
    if bytes.len() as u64 > max || bytes.iter().take(8000).any(|b| *b == 0) {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).into_owned())
}

/// Read the project: at most 5,000 files of at most 1 MB (48 MB in all), and only the files
/// that a detector wants.
pub(crate) fn read_project(root: &Path) -> Found {
    let mut wanted: Vec<(String, u64)> = Vec::new();
    let mut truncated = false;
    let mut seen = 0usize;
    let mut stack: Vec<std::path::PathBuf> = vec![root.to_path_buf()];
    while seen < MAX_SEEN {
        let Some(dir) = stack.pop() else { break };
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            let Ok(name) = entry.file_name().into_string() else { continue };
            // The type of the entry itself: a link is neither a file nor a folder here.
            let Ok(kind) = entry.file_type() else { continue };
            if kind.is_dir() {
                if is_secret_name(&name) || SKIP_DIRS.contains(&name.as_str()) {
                    continue;
                }
                if name.starts_with('.') && !PLACE_DOT_DIRS.contains(&name.as_str()) {
                    continue;
                }
                stack.push(entry.path());
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > MAX_BYTES {
                continue;
            }
            if is_secret_name(&name) && !env_file_for_places(&name) {
                continue;
            }
            let Some(rel) = paths::rel_of(root, &entry.path()) else { continue };
            if !wants_file(&rel) {
                continue;
            }
            if wanted.len() >= MAX_FILES {
                truncated = true;
            } else {
                wanted.push((rel, meta.len()));
            }
        }
    }
    if !stack.is_empty() {
        truncated = true;
    }
    wanted.sort_by(|a, b| normalize::collate(&a.0, &b.0));
    let mut files: Vec<PlaceFile> = Vec::new();
    let mut total = 0u64;
    for (rel, size) in wanted {
        if total + size > MAX_TOTAL {
            truncated = true;
            break;
        }
        let Some(text) = read_text(root, &rel, size, MAX_BYTES) else { continue };
        total += size;
        files.push(PlaceFile { path: rel, text });
    }
    Found { places: find_places(&files), files: files.len(), truncated }
}

// ---------------------------------------------------------------------------
// The cache

struct Hit {
    value: Arc<Found>,
    at: Instant,
    gen_: u64,
}

struct Running {
    gen_: u64,
    cell: Arc<OnceCell<Arc<Found>>>,
}

#[derive(Default)]
struct State {
    /// The number of changes of each project, and of all projects (after a lost event).
    gens: HashMap<String, u64>,
    all: u64,
    hits: HashMap<String, Hit>,
    running: HashMap<String, Running>,
}

impl State {
    fn gen_of(&self, repo_id: &str) -> u64 {
        self.gens.get(repo_id).copied().unwrap_or(0) + self.all
    }
}

/// The cache of the places of each project. An event of the bus about the files or git of a
/// project makes its read old. A read that started before such an event is not kept.
pub(crate) struct PlacesCache {
    max_age: Duration,
    state: Mutex<State>,
    listening: AtomicBool,
}

impl PlacesCache {
    pub(crate) fn new(max_age: Duration) -> Arc<Self> {
        Arc::new(Self { max_age, state: Mutex::new(State::default()), listening: AtomicBool::new(false) })
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The files or git of a project changed, or the project went.
    pub(crate) fn changed(&self, repo_id: &str) {
        let mut s = self.lock();
        *s.gens.entry(repo_id.to_owned()).or_insert(0) += 1;
        s.hits.remove(repo_id);
    }

    fn changed_all(&self) {
        let mut s = self.lock();
        s.all += 1;
        s.hits.clear();
    }

    fn on_event(&self, frame: &EventFrame) {
        if !matches!(frame.event.as_str(), "fs.changed" | "git.changed" | "repo.unmounted") {
            return;
        }
        if let Some(id) = frame.data.get("repoId").and_then(Value::as_str) {
            self.changed(id);
        }
    }

    /// Listen to the events of the bus, once. The first call of the module starts it.
    fn listen(self: &Arc<Self>, core: &Core) {
        if self.listening.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut rx = core.bus.subscribe();
        let cache = Arc::clone(self);
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(frame) => cache.on_event(&frame),
                    // Events were lost: no read is sure now.
                    Err(broadcast::error::RecvError::Lagged(_)) => cache.changed_all(),
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    /// The places of a project: from the cache, or from a new read. The second value is true
    /// for a result from the cache. Two calls at the same time share one read.
    pub(crate) async fn get(
        &self,
        repo_id: &str,
        fresh: bool,
        read: impl std::future::Future<Output = Result<Found>>,
    ) -> Result<(Arc<Found>, bool)> {
        // Let the listener see the events that came just before this call.
        tokio::task::yield_now().await;
        let (gen_, cell) = {
            let mut s = self.lock();
            let gen_ = s.gen_of(repo_id);
            if !fresh
                && let Some(hit) = s.hits.get(repo_id)
                    && hit.gen_ == gen_ && hit.at.elapsed() < self.max_age {
                        return Ok((Arc::clone(&hit.value), true));
                    }
            let cell = match s.running.get(repo_id) {
                Some(r) if r.gen_ == gen_ => Arc::clone(&r.cell),
                _ => {
                    let cell = Arc::new(OnceCell::new());
                    s.running.insert(repo_id.to_owned(), Running { gen_, cell: Arc::clone(&cell) });
                    cell
                }
            };
            (gen_, cell)
        };
        let result = cell
            .get_or_try_init(|| async {
                let value = Arc::new(read.await?);
                Ok::<_, EngineError>(value)
            })
            .await
            .cloned();
        {
            let mut s = self.lock();
            if s.running.get(repo_id).is_some_and(|r| Arc::ptr_eq(&r.cell, &cell)) {
                s.running.remove(repo_id);
            }
            if let Ok(value) = &result
                && s.gen_of(repo_id) == gen_ {
                    s.hits.insert(repo_id.to_owned(), Hit { value: Arc::clone(value), at: Instant::now(), gen_ });
                }
        }
        result.map(|value| (value, false))
    }
}

// ---------------------------------------------------------------------------
// The call

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PlacesArgs {
    repo_id: String,
    #[serde(default)]
    fresh: Option<bool>,
}

/// A place as the screens read it.
fn place_json(p: &Place) -> Value {
    let mut out = json!({
        "env": p.env,
        "origin": p.origin,
        "source": { "path": p.path, "line": p.line, "kind": p.kind },
        "confidence": p.confidence,
        "more": p.more,
    });
    if let (Some(base), Some(map)) = (&p.base_path, out.as_object_mut()) {
        map.insert("basePath".to_owned(), json!(base));
    }
    out
}

async fn places(cache: Arc<PlacesCache>, ctx: Ctx, a: PlacesArgs) -> Result<Value> {
    if !valid_id(&a.repo_id) {
        return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
    }
    let repo = ctx.core.repos.get(&a.repo_id)?;
    if !repo.root.is_dir() {
        return Err(EngineError::not_found("The folder of the project is not there."));
    }
    cache.listen(&ctx.core);
    let root = repo.root.clone();
    // The read does not depend on the connection of this call: a second call can share it.
    let read = async move {
        tokio::task::spawn_blocking(move || read_project(&root))
            .await
            .map_err(|_| EngineError::internal("Moss stopped while it looked for the places of the API."))
    };
    let (found, cached) = cache.get(&repo.id, a.fresh == Some(true), read).await?;
    Ok(json!({
        "candidates": found.places.iter().map(place_json).collect::<Vec<_>>(),
        "files": found.files,
        "truncated": found.truncated,
        "cached": cached,
    }))
}

/// Register `relay.places`.
pub(crate) fn register(r: &mut Registry, core: &Arc<Core>) {
    register_with(r, core, PLACES_MAX_AGE);
}

pub(crate) fn register_with(r: &mut Registry, core: &Arc<Core>, max_age: Duration) {
    let cache = PlacesCache::new(max_age);
    // A project that left the list takes its result with it.
    let c = Arc::clone(&cache);
    core.on_repo_closed(move |repo_id, scope| {
        if scope.is_none() {
            c.changed(repo_id);
        }
    });
    r.add("relay.places", move |ctx: Ctx, a: PlacesArgs| places(Arc::clone(&cache), ctx, a));
}
