//! The scan of a project (`job.submit` with the kind `fs.scan`) and the world
//! that comes from its newest result (`world.get`).
//!
//! A scan counts the files and bytes of a project, for each file type and
//! each top folder. It runs as a job: the screens see `job.queued`,
//! `job.started`, `job.progress` and then `job.done` (or `job.failed`,
//! `job.cancelled`). Two scans run at the same time at most. The kinds of
//! other jobs are not in this build of Moss: they give `E_UNAVAILABLE`.

use crate::{Fs, blocking, check_id, walk};
use enigma_core::store::random_bytes;
use enigma_core::time::now_iso;
use enigma_core::{Core, Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Semaphore;

/// The most scans that run at the same time.
const LANE: usize = 2;
const MAX_QUEUED: usize = 1000;
const TIMEOUT: Duration = Duration::from_secs(10 * 60);
const DISTRICTS: usize = 48;

struct Row {
    id: String,
    repo_id: String,
    priority: u64,
    state: &'static str,
    created_at: String,
    started_at: Option<String>,
    finished_at: Option<String>,
    progress: Option<(u64, u64)>,
    error: Option<(String, String)>,
    has_result: bool,
}

impl Row {
    /// The job as the screens see it.
    fn json(&self) -> Value {
        json!({
            "id": self.id,
            "kind": "fs.scan",
            "lane": "index",
            "priority": self.priority,
            "repoId": self.repo_id,
            "owner": "moss",
            "state": self.state,
            "attempts": u8::from(self.started_at.is_some()),
            "createdAt": self.created_at,
            "startedAt": self.started_at,
            "finishedAt": self.finished_at,
            "progress": self.progress.map(|(done, total)| json!({ "done": done, "total": total, "label": "files" })),
            "error": self.error.as_ref().map(|(code, message)| json!({ "code": code, "message": message })),
            "hasResult": self.has_result,
        })
    }
}

struct Job {
    row: Mutex<Row>,
    cancel: AtomicBool,
}

impl Job {
    fn snapshot(&self) -> Value {
        self.row.lock().unwrap_or_else(|e| e.into_inner()).json()
    }

    fn update(&self, f: impl FnOnce(&mut Row)) -> Value {
        let mut row = self.row.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut row);
        row.json()
    }
}

/// The newest finished scan of a project.
struct Latest {
    finished_at: String,
    found: Found,
}

/// A job that ended, for `job.get`.
struct Ended {
    id: String,
    repo_id: String,
    job: Value,
    result: Value,
}

/// How many ended jobs `job.get` remembers.
const REMEMBERED: usize = 20;

pub(crate) struct Jobs {
    active: Mutex<HashMap<String, Arc<Job>>>,
    ended: Mutex<VecDeque<Ended>>,
    latest: Mutex<HashMap<String, Latest>>,
    lane: Arc<Semaphore>,
}

impl Default for Jobs {
    fn default() -> Self {
        Self {
            active: Mutex::default(),
            ended: Mutex::default(),
            latest: Mutex::default(),
            lane: Arc::new(Semaphore::new(LANE)),
        }
    }
}

impl Jobs {
    /// A project left the list: its scans stop, and its result goes.
    pub fn forget_repo(&self, repo_id: &str) {
        for job in self.active.lock().unwrap_or_else(|e| e.into_inner()).values() {
            if job.row.lock().unwrap_or_else(|e| e.into_inner()).repo_id == repo_id {
                job.cancel.store(true, Ordering::Relaxed);
            }
        }
        self.latest.lock().unwrap_or_else(|e| e.into_inner()).remove(repo_id);
        self.ended.lock().unwrap_or_else(|e| e.into_inner()).retain(|j| j.repo_id != repo_id);
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SubmitArgs {
    kind: String,
    #[serde(default)]
    repo_id: Option<String>,
    #[serde(default)]
    args: Option<Value>,
    #[serde(default)]
    priority: Option<u64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GetArgs {
    job_id: String,
}

pub(crate) fn register(r: &mut Registry, fs: &Arc<Fs>) {
    let f = fs.clone();
    r.add("job.submit", move |ctx, a: SubmitArgs| submit(f.clone(), ctx, a));
    let f = fs.clone();
    r.add("world.get", move |ctx, _: Empty| world(f.clone(), ctx));
    let f = fs.clone();
    r.add("job.get", move |_ctx, a: GetArgs| job_get(f.clone(), a));
}

/// One job and its result: a job that runs, or one of the last that ended.
async fn job_get(fs: Arc<Fs>, a: GetArgs) -> Result<Value> {
    let valid = a.job_id.strip_prefix("j_").is_some_and(|t| {
        (6..=20).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    });
    if !valid {
        return Err(EngineError::invalid("A job id looks like \"j_ab12cd34ef56\"."));
    }
    if let Some(job) = fs.jobs.active.lock().unwrap_or_else(|e| e.into_inner()).get(&a.job_id) {
        return Ok(json!({ "job": job.snapshot(), "result": Value::Null }));
    }
    let ended = fs.jobs.ended.lock().unwrap_or_else(|e| e.into_inner());
    match ended.iter().find(|j| j.id == a.job_id) {
        Some(j) => Ok(json!({ "job": j.job, "result": j.result })),
        None => Err(EngineError::not_found("The job does not exist.")),
    }
}

/// A job kind looks like "fs.scan": lower case words joined with ".".
fn valid_kind(kind: &str) -> bool {
    let mut parts = kind.split('.');
    let first_ok = parts.next().is_some_and(|p| {
        p.starts_with(|c: char| c.is_ascii_lowercase()) && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
    });
    let mut more = 0;
    let rest_ok = parts.all(|p| {
        more += 1;
        !p.is_empty() && p.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    });
    first_ok && rest_ok && more > 0 && kind.len() <= 100
}

/// The arguments of a scan: `{ maxFiles?: 1 to 1,000,000 }`.
fn scan_args(args: Option<Value>) -> Result<usize> {
    let bad = |path: &str, message: &str| {
        EngineError::invalid("The job arguments are not valid.").with_details(json!({ "issues": [{ "path": path, "message": message }] }))
    };
    let map = match args {
        None | Some(Value::Null) => Map::new(),
        Some(Value::Object(m)) => m,
        Some(_) => return Err(bad("", "Expected an object.")),
    };
    let mut max = 200_000usize;
    for (key, value) in map {
        if key != "maxFiles" {
            return Err(bad("", &format!("Unrecognized key: \"{key}\"")));
        }
        match value.as_u64() {
            Some(n) if (1..=1_000_000).contains(&n) => max = n as usize,
            _ => return Err(bad("maxFiles", "Expected a whole number from 1 to 1000000.")),
        }
    }
    Ok(max)
}

async fn submit(fs: Arc<Fs>, ctx: Ctx, a: SubmitArgs) -> Result<Value> {
    if !valid_kind(&a.kind) {
        return Err(EngineError::invalid("A job kind looks like \"fs.scan\"."));
    }
    if let Some(id) = &a.repo_id {
        check_id(id)?;
    }
    if a.priority.is_some_and(|p| p > 9) {
        return Err(EngineError::invalid("A priority is a number from 0 to 9."));
    }
    if a.kind != "fs.scan" {
        return Err(EngineError::unavailable(format!("{} is not in this build of Moss yet.", a.kind)));
    }
    let Some(repo_id) = a.repo_id else {
        return Err(EngineError::invalid("This job needs a \"repoId\"."));
    };
    let repo = fs.reader(&ctx, &repo_id).await?;
    let max_files = scan_args(a.args)?;

    let id = format!("j_{}", crate::hex(&random_bytes::<6>()));
    let job = Arc::new(Job {
        row: Mutex::new(Row {
            id: id.clone(),
            repo_id: repo.id.clone(),
            priority: a.priority.unwrap_or(5),
            state: "queued",
            created_at: now_iso(),
            started_at: None,
            finished_at: None,
            progress: None,
            error: None,
            has_result: false,
        }),
        cancel: AtomicBool::new(false),
    });
    {
        let mut active = fs.jobs.active.lock().unwrap_or_else(|e| e.into_inner());
        let waiting = active.values().filter(|j| j.row.lock().unwrap_or_else(|e| e.into_inner()).state == "queued").count();
        if waiting >= MAX_QUEUED {
            return Err(EngineError::busy("The job queue is full. Try again later."));
        }
        active.insert(id.clone(), job.clone());
    }
    let queued = job.snapshot();
    ctx.core.bus.publish("job.queued", queued.clone());
    tokio::spawn(run(fs.clone(), ctx.core.clone(), job, repo.root, max_files));
    Ok(json!({ "job": queued }))
}

async fn run(fs: Arc<Fs>, core: Arc<Core>, job: Arc<Job>, root: std::path::PathBuf, max_files: usize) {
    let id = job.snapshot()["id"].as_str().unwrap_or_default().to_owned();
    let repo_id = job.row.lock().unwrap_or_else(|e| e.into_inner()).repo_id.clone();
    let finish = |state: &'static str, error: Option<(String, String)>, result: Value| {
        let row = job.update(|r| {
            r.state = state;
            r.finished_at = Some(now_iso());
            r.error = error;
            r.has_result = state == "done";
        });
        fs.jobs.active.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        {
            let mut ended = fs.jobs.ended.lock().unwrap_or_else(|e| e.into_inner());
            ended.push_back(Ended { id: id.clone(), repo_id: repo_id.clone(), job: row.clone(), result });
            while ended.len() > REMEMBERED {
                ended.pop_front();
            }
        }
        core.bus.publish(&format!("job.{state}"), row);
    };
    let Ok(_permit) = fs.jobs.lane.clone().acquire_owned().await else {
        return finish("failed", Some(("E_UNAVAILABLE".into(), "The scheduler is stopped.".into())), Value::Null);
    };
    if job.cancel.load(Ordering::Relaxed) {
        return finish("cancelled", None, Value::Null);
    }
    let started = job.update(|r| {
        r.state = "running";
        r.started_at = Some(now_iso());
    });
    core.bus.publish("job.started", started);

    let progress = {
        let (job, core) = (job.clone(), core.clone());
        let last = Mutex::new(Instant::now());
        move |done: u64| {
            let mut last = last.lock().unwrap_or_else(|e| e.into_inner());
            if last.elapsed() < Duration::from_millis(250) {
                return;
            }
            *last = Instant::now();
            let row = job.update(|r| r.progress = Some((done, 0)));
            core.bus.publish("job.progress", row);
        }
    };
    let cancel_job = job.clone();
    let scanned = blocking(move || scan(&root, max_files, &cancel_job.cancel, Instant::now() + TIMEOUT, &progress)).await;
    match scanned {
        Ok(found) => {
            if job.cancel.load(Ordering::Relaxed) {
                return finish("cancelled", None, Value::Null);
            }
            let (files, result) = (found.files, found.json());
            fs.jobs.latest.lock().unwrap_or_else(|e| e.into_inner()).insert(repo_id.clone(), Latest { finished_at: now_iso(), found });
            job.update(|r| r.progress = Some((files, files)));
            finish("done", None, result);
        }
        Err(e) if e.code == "E_CANCELLED" => finish("cancelled", None, Value::Null),
        Err(e) => finish("failed", Some((e.code.to_owned(), e.message)), Value::Null),
    }
}

/// What a scan counted. `json` gives the result as Rumi does.
#[derive(Default)]
pub(crate) struct Found {
    pub files: u64,
    pub bytes: u64,
    dirs: u64,
    by_ext: BTreeMap<String, (u64, u64)>,
    by_top: BTreeMap<String, (u64, u64)>,
    tool_dirs: u64,
    links: u64,
    links_outside: u64,
    large: u64,
    truncated: bool,
}

impl Found {
    pub fn json(&self) -> Value {
        let table = |m: &BTreeMap<String, (u64, u64)>| -> Value {
            m.iter().map(|(k, (f, b))| (k.clone(), json!({ "files": f, "bytes": b }))).collect::<Map<String, Value>>().into()
        };
        json!({
            "files": self.files,
            "bytes": self.bytes,
            "dirs": self.dirs,
            "byExtension": table(&self.by_ext),
            "byTop": table(&self.by_top),
            // Moss opens secret files like any file, so none stays out.
            "skipped": {
                "secret": 0,
                "toolDirs": self.tool_dirs,
                "linksOutside": self.links_outside,
                "links": self.links,
                "large": self.large,
            },
            "truncated": self.truncated,
        })
    }
}

/// The extension of a name as Node reads it: ".ts", and none for ".gitignore".
fn extension(name: &str) -> String {
    match name.rfind('.') {
        Some(i) if i > 0 => name[i..].to_lowercase(),
        _ => "(none)".to_owned(),
    }
}

/// Walk the project and count its files and bytes.
pub(crate) fn scan(root: &Path, max_files: usize, cancel: &AtomicBool, deadline: Instant, progress: &dyn Fn(u64)) -> Result<Found> {
    let tool_dirs = Arc::new(AtomicU64::new(0));
    let mut out = Found::default();
    for (i, entry) in walk::build(root, Some(tool_dirs.clone())).enumerate() {
        if i % 128 == 0 {
            if cancel.load(Ordering::Relaxed) {
                return Err(EngineError::new("E_CANCELLED", "The task was cancelled."));
            }
            if Instant::now() >= deadline {
                return Err(EngineError::timeout("The scan took more than 10 minutes."));
            }
        }
        let Ok(entry) = entry else { continue };
        let Some(kind) = entry.file_type() else { continue };
        if kind.is_dir() {
            out.dirs += 1;
            continue;
        }
        if kind.is_symlink() {
            out.links += 1;
            if entry.path().canonicalize().map_or(true, |real| !real.starts_with(root)) {
                out.links_outside += 1;
            }
            continue;
        }
        if !kind.is_file() {
            continue;
        }
        if out.files >= max_files as u64 {
            out.truncated = true;
            break;
        }
        let size = entry.metadata().map_or(0, |m| m.len());
        if size > 50 * 1024 * 1024 {
            out.large += 1;
        }
        let Some(rel) = enigma_core::paths::rel_of(root, entry.path()) else { continue };
        let top = rel.split_once('/').map_or("", |(first, _)| first).to_owned();
        let ext = out.by_ext.entry(extension(crate::base_of(&rel))).or_default();
        ext.0 += 1;
        ext.1 += size;
        let area = out.by_top.entry(top).or_default();
        area.0 += 1;
        area.1 += size;
        out.files += 1;
        out.bytes += size;
        if out.files % 250 == 0 {
            progress(out.files);
        }
    }
    out.tool_dirs = tool_dirs.load(Ordering::Relaxed);
    Ok(out)
}

async fn world(fs: Arc<Fs>, ctx: Ctx) -> Result<Value> {
    let islands: Vec<Value> = ctx
        .core
        .repos
        .list()
        .iter()
        .map(|repo| {
            let latest = fs.jobs.latest.lock().unwrap_or_else(|e| e.into_inner());
            let scan = latest.get(&repo.id);
            let mut districts: Vec<(&String, &(u64, u64))> = scan.map(|s| s.found.by_top.iter().collect()).unwrap_or_default();
            districts.sort_by(|a, b| b.1.0.cmp(&a.1.0).then_with(|| a.0.cmp(b.0)));
            let districts: Vec<Value> = districts
                .into_iter()
                .take(DISTRICTS)
                .map(|(name, (files, bytes))| json!({ "name": name, "files": files, "bytes": bytes, "maps": 0 }))
                .collect();
            json!({
                "repoId": repo.id,
                "name": repo.name,
                "state": if repo.root.is_dir() { "ready" } else { "missing" },
                "files": scan.map_or(0, |s| s.found.files),
                "bytes": scan.map_or(0, |s| s.found.bytes),
                "scannedAt": scan.map(|s| s.finished_at.clone()),
                "maps": 0,
                "districts": districts,
            })
        })
        .collect();
    Ok(json!({ "islands": islands }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::Kit;
    use serde_json::json;

    fn code(r: Result<Value>) -> String {
        r.unwrap_err().code.to_owned()
    }

    fn project(kit: &Kit) {
        kit.put(".gitignore", "*.log\n");
        kit.put("src/a.ts", "aaaa");
        kit.put("src/b.ts", "bb");
        kit.put("src/deep/c.rs", "c");
        kit.put("docs/readme.md", "# hi");
        kit.put("top.txt", "12345");
        kit.put(".env", "K=1");
        kit.put("noext", "x");
        kit.put("skip.log", "log");
        kit.put("node_modules/p/i.js", "i");
        kit.put(".git/HEAD", "ref");
        std::os::unix::fs::symlink(kit.path("src/a.ts"), kit.path("link.ts")).unwrap();
        std::os::unix::fs::symlink("/etc", kit.path("etc")).unwrap();
    }

    #[test]
    fn the_scan_counts_like_rumi() {
        let kit = tokio::runtime::Builder::new_current_thread().build().unwrap().block_on(Kit::new());
        project(&kit);
        let found = scan(kit.root(), 1000, &AtomicBool::new(false), Instant::now() + Duration::from_secs(60), &|_| {}).unwrap();
        let r = found.json();
        assert_eq!(r["files"], 8);
        assert_eq!(r["bytes"], 6 + 4 + 2 + 1 + 4 + 5 + 3 + 1);
        assert_eq!(r["byExtension"][".ts"], json!({ "files": 2, "bytes": 6 }));
        assert_eq!(r["byExtension"]["(none)"]["files"], 3, "{r}");
        assert_eq!(r["byExtension"][".rs"]["files"], 1);
        assert_eq!(r["byTop"]["src"], json!({ "files": 3, "bytes": 7 }));
        assert_eq!(r["byTop"]["docs"]["files"], 1);
        assert_eq!(r["byTop"][""]["files"], 4, "files in the root count under the empty name");
        assert_eq!(r["skipped"], json!({ "secret": 0, "toolDirs": 1, "linksOutside": 1, "links": 2, "large": 0 }));
        assert_eq!(r["truncated"], false);
        assert!(r["dirs"].as_u64().unwrap() >= 4);
        let capped = scan(kit.root(), 3, &AtomicBool::new(false), Instant::now() + Duration::from_secs(60), &|_| {}).unwrap().json();
        assert_eq!(capped["files"], 3);
        assert_eq!(capped["truncated"], true);
        let stopped = scan(kit.root(), 3, &AtomicBool::new(true), Instant::now() + Duration::from_secs(60), &|_| {});
        assert_eq!(stopped.err().unwrap().code, "E_CANCELLED");
    }

    #[tokio::test]
    async fn a_scan_runs_as_a_job_and_feeds_the_world() {
        let kit = Kit::new().await;
        project(&kit);
        let id = kit.id().to_owned();
        // No scan yet: the island has no counts.
        let w = kit.call("world.get", json!({})).await.unwrap();
        let island = &w["islands"][0];
        assert_eq!(island["repoId"], id);
        assert_eq!(island["state"], "ready");
        assert_eq!(island["files"], 0);
        assert!(island["scannedAt"].is_null());
        assert_eq!(island["districts"], json!([]));

        let mut all = kit.core.bus.subscribe();
        let r = kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id })).await.unwrap();
        let job = &r["job"];
        assert!(job["id"].as_str().unwrap().starts_with("j_"));
        assert_eq!(job["kind"], "fs.scan");
        assert_eq!(job["state"], "queued");
        assert_eq!(job["repoId"], id);
        assert_eq!(job["lane"], "index");
        assert_eq!(job["hasResult"], false);
        assert!(job["error"].is_null() && job["progress"].is_null());
        let done = kit.wait_for("job.done", |d| d["id"] == job["id"]).await.expect("job.done");
        assert_eq!(done.data["kind"], "fs.scan");
        assert_eq!(done.data["state"], "done");
        assert_eq!(done.data["hasResult"], true);
        let got = kit.call("job.get", json!({ "jobId": job["id"] })).await.unwrap();
        assert_eq!(got["job"]["state"], "done");
        assert_eq!(got["result"]["files"], 8);
        assert_eq!(got["result"]["byTop"]["src"]["files"], 3);
        assert_eq!(code(kit.call("job.get", json!({ "jobId": "j_nonenonenone" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("job.get", json!({ "jobId": "x" })).await), "E_INVALID");
        assert!(done.data["finishedAt"].is_string() && done.data["startedAt"].is_string());
        let mut events = Vec::new();
        while let Ok(e) = all.try_recv() {
            events.push(e.event);
        }
        assert_eq!(events[..2], ["job.queued", "job.started"], "{events:?}");
        assert!(events.contains(&"job.done".to_owned()), "{events:?}");

        let w = kit.call("world.get", json!({})).await.unwrap();
        let island = &w["islands"][0];
        assert_eq!(island["files"], 8);
        assert_eq!(island["maps"], 0);
        assert!(island["scannedAt"].as_str().unwrap().ends_with('Z'));
        let names: Vec<(&str, u64)> =
            island["districts"].as_array().unwrap().iter().map(|d| (d["name"].as_str().unwrap(), d["files"].as_u64().unwrap())).collect();
        // Most files first, then the name.
        assert_eq!(names, [("", 4), ("src", 3), ("docs", 1)]);
        assert_eq!(island["districts"][1]["bytes"], 7);
        assert_eq!(island["districts"][1]["maps"], 0);
    }

    #[tokio::test]
    async fn job_submit_refusals() {
        let kit = Kit::new().await;
        let id = kit.id().to_owned();
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "hash.files", "repoId": id })).await), "E_UNAVAILABLE");
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "Bad Kind" })).await), "E_INVALID");
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "fs.scan" })).await), "E_INVALID");
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": "r_nonenone" })).await), "E_NOT_FOUND");
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id, "priority": 10 })).await), "E_INVALID");
        let e = kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id, "args": { "maxFiles": 0 } })).await.unwrap_err();
        assert_eq!(e.code, "E_INVALID");
        assert_eq!(e.details.unwrap()["issues"][0]["path"], "maxFiles");
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id, "args": { "other": 1 } })).await), "E_INVALID");
        assert_eq!(code(kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id, "nope": 1 })).await), "E_INVALID");
        // The consent for changes is not needed: a scan only reads.
        kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id, "args": { "maxFiles": 10 }, "priority": 9 })).await.unwrap();
    }

    #[tokio::test]
    async fn a_project_that_leaves_loses_its_scan() {
        let kit = Kit::new().await;
        kit.put("a.txt", "a");
        let id = kit.id().to_owned();
        let r = kit.call("job.submit", json!({ "kind": "fs.scan", "repoId": id })).await.unwrap();
        kit.wait_for("job.done", |d| d["id"] == r["job"]["id"]).await.expect("job.done");
        assert_eq!(kit.call("world.get", json!({})).await.unwrap()["islands"][0]["files"], 1);
        kit.core.repo_closed(&id, None);
        assert_eq!(kit.call("world.get", json!({})).await.unwrap()["islands"][0]["files"], 0);
    }

    #[test]
    fn kinds() {
        for ok in ["fs.scan", "hash.files", "a1.b-c.d"] {
            assert!(valid_kind(ok), "{ok}");
        }
        for bad in ["fs", "Fs.scan", "fs.", ".scan", "fs.Scan", "1a.b", "fs scan.x", ""] {
            assert!(!valid_kind(bad), "{bad}");
        }
    }
}
