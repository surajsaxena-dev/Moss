//! The calls of Gauge: `gauge.code`, `gauge.load`, `gauge.now`, `gauge.deploy` and `gauge.write`
//! (`services/gauge.ts` of Rumi).
//!
//! - `gauge.code` reads the code of a project with no run. The read is kept for each project until its
//!   files or its git state change, and only one read runs for a project at a time.
//! - `gauge.load` and `gauge.deploy` are pure calculations on that read.
//! - `gauge.now` measures the programs that Moss started for the project, with fixed `ps` and `lsof`
//!   commands. It shows program names, never a command line.
//! - `gauge.write` writes the deploy files under `deploy/` with the consent "write". Gauge never runs
//!   kubectl, helm or terraform, never sends anything to a cloud and never goes to the network. No file
//!   that it writes holds a secret value: the files name the secrets that the cluster must have.

use super::code::{AnalyzeOptions, analyze_code, wants_file};
use super::plan::util::js_round;
use super::plan::{DEFAULT_INPUTS, DeployOptions, deploy_plan, plan_load};
use super::procstats::{ProcStat, db_connections, proc_stats, process_tree, sum_of};
use super::types::{Cloud, DeployFile, DeployFormat, DeployPlan, GaugeCode, LoadInputs, LoadPlan, Machine, Measured};
use crate::neighbours::{Neighbours, ProcessKind};
use crate::util::{self, is_secret_name};
use enigma_core::store::write_atomic;
use enigma_core::{Core, Ctx, EngineError, Registry, Result, Scope};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

/// Time limits of the calls, as in Rumi.
const CODE_LIMIT: Duration = Duration::from_secs(120);
const NOW_LIMIT: Duration = Duration::from_secs(20);

/// What a read of the code may take: at most 60,000 files on the walk, 5,000 files read, 1 MB for a
/// file, 48 MB in all.
const WALK_FILES: usize = 60_000;
const READ_FILES: usize = 5000;
const FILE_BYTES: u64 = 1024 * 1024;
const TOTAL_BYTES: usize = 48 * 1024 * 1024;
/// The files that a deploy plan compares with the disk are read up to this size.
const COMPARE_BYTES: u64 = 4 * 1024 * 1024;
/// The path list of a change event.
const MAX_EVENT_PATHS: usize = 200;

/// The function that makes the deploy files. `plan::deploy_plan`, or a double in the tests.
pub type Deployer = Arc<dyn Fn(&GaugeCode, &LoadPlan, DeployFormat, Option<Cloud>, &DeployOptions) -> DeployPlan + Send + Sync>;

struct Cached {
    code: Arc<GaugeCode>,
    at: SystemTime,
    /// The number of changes of the project when the read started.
    gen_at_start: u64,
    started: Instant,
}

#[derive(Default)]
struct Maps {
    code: HashMap<String, Cached>,
    gen_of: HashMap<String, u64>,
    /// One read at a time for a project.
    locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    /// One write at a time for a project (a lock apart from the read: a write reads the code).
    write_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
}

struct Gauge {
    neighbours: Arc<dyn Neighbours>,
    deployer: Deployer,
    maps: Mutex<Maps>,
    listening: AtomicBool,
    machine: tokio::sync::OnceCell<Machine>,
}

// ---------------------------------------------------------------------------
// The arguments
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CodeArgs {
    repo_id: String,
    #[serde(default)]
    fresh: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LoadArgs {
    repo_id: String,
    #[serde(default)]
    inputs: Option<LoadInputs>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct NowArgs {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DeployArgs {
    repo_id: String,
    inputs: LoadInputs,
    format: DeployFormat,
    #[serde(default)]
    cloud: Option<Cloud>,
    #[serde(default)]
    name: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct WriteArgs {
    repo_id: String,
    inputs: LoadInputs,
    format: DeployFormat,
    #[serde(default)]
    cloud: Option<Cloud>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    paths: Option<Vec<String>>,
}

/// The ranges of the inputs, as the schema of Rumi has them.
fn check_inputs(i: &LoadInputs) -> Result<()> {
    let bad = |what: &str| Err(EngineError::invalid(format!("inputs.{what}")));
    if !(i.users.is_finite() && i.users.fract() == 0.0 && (1.0..=10_000_000_000.0).contains(&i.users)) {
        return bad("users is a whole number from 1 to 10,000,000,000.");
    }
    if !(0.0001..=1.0).contains(&i.online_at_peak) {
        return bad("onlineAtPeak is a number from 0.0001 to 1.");
    }
    if !(0.001..=100_000.0).contains(&i.requests_per_user_minute) {
        return bad("requestsPerUserMinute is a number from 0.001 to 100,000.");
    }
    if !(0.0..=100_000_000.0).contains(&i.data_per_user_month_kb) {
        return bad("dataPerUserMonthKb is a number from 0 to 100,000,000.");
    }
    if !(0.0..=10.0).contains(&i.growth_per_month) {
        return bad("growthPerMonth is a number from 0 to 10.");
    }
    if !(0.0..=10.0).contains(&i.headroom) {
        return bad("headroom is a number from 0 to 10.");
    }
    Ok(())
}

fn check_name(name: Option<&str>) -> Result<()> {
    if name.is_some_and(|n| n.chars().count() > 80) {
        return Err(EngineError::invalid("name has 80 characters at most."));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The read of the code
// ---------------------------------------------------------------------------

impl Gauge {
    fn lock_of(&self, repo_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut maps = self.maps.lock().unwrap_or_else(|e| e.into_inner());
        maps.locks.entry(repo_id.to_owned()).or_default().clone()
    }

    fn write_lock_of(&self, repo_id: &str) -> Arc<tokio::sync::Mutex<()>> {
        let mut maps = self.maps.lock().unwrap_or_else(|e| e.into_inner());
        maps.write_locks.entry(repo_id.to_owned()).or_default().clone()
    }

    fn gen_now(&self, repo_id: &str) -> u64 {
        self.maps.lock().unwrap_or_else(|e| e.into_inner()).gen_of.get(repo_id).copied().unwrap_or(0)
    }

    fn forget(&self, repo_id: &str) {
        let mut maps = self.maps.lock().unwrap_or_else(|e| e.into_inner());
        maps.code.remove(repo_id);
        maps.gen_of.remove(repo_id);
        maps.locks.remove(repo_id);
        maps.write_locks.remove(repo_id);
    }

    /// A change of the files or of git makes the read old. The listener starts with the first read.
    fn listen(self: &Arc<Self>, core: &Core) {
        if self.listening.swap(true, Ordering::SeqCst) {
            return;
        }
        let mut rx = core.bus.subscribe();
        let me = self.clone();
        tokio::spawn(async move {
            loop {
                match rx.recv().await {
                    Ok(frame) => {
                        if !matches!(frame.event.as_str(), "fs.changed" | "git.changed" | "repo.unmounted") {
                            continue;
                        }
                        let Some(repo_id) = frame.data.get("repoId").and_then(Value::as_str) else { continue };
                        let mut maps = me.maps.lock().unwrap_or_else(|e| e.into_inner());
                        *maps.gen_of.entry(repo_id.to_owned()).or_insert(0) += 1;
                        if frame.event == "repo.unmounted" {
                            maps.code.remove(repo_id);
                        }
                    }
                    // Events were lost: every read is old.
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                        let mut maps = me.maps.lock().unwrap_or_else(|e| e.into_inner());
                        let ids: Vec<String> = maps.code.keys().cloned().collect();
                        for id in ids {
                            *maps.gen_of.entry(id).or_insert(0) += 1;
                        }
                    }
                    Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                }
            }
        });
    }

    /// The read of a project: from the cache when no file changed since, else a new read.
    async fn read_code(self: &Arc<Self>, core: &Core, repo_id: &str, root: &Path, fresh: bool) -> Result<(Arc<GaugeCode>, SystemTime)> {
        self.listen(core);
        let asked = Instant::now();
        let lock = self.lock_of(repo_id);
        let _turn = lock.lock().await;
        let gen_at_start = self.gen_now(repo_id);
        {
            let maps = self.maps.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(hit) = maps.code.get(repo_id) {
                // A read that another call made while this one waited is as new as this one.
                let same = hit.gen_at_start == gen_at_start && (!fresh || hit.started >= asked);
                if same {
                    return Ok((hit.code.clone(), hit.at));
                }
            }
        }
        let started = Instant::now();
        let deadline = started + CODE_LIMIT;
        let root = root.to_path_buf();
        let code = tokio::task::spawn_blocking(move || read_project(&root, deadline))
            .await
            .map_err(|_| EngineError::internal("The read of the code stopped."))?;
        let code = Arc::new(code);
        let at = SystemTime::now();
        self.maps.lock().unwrap_or_else(|e| e.into_inner()).code.insert(
            repo_id.to_owned(),
            Cached { code: code.clone(), at, gen_at_start, started },
        );
        Ok((code, at))
    }

    async fn machine(&self) -> Machine {
        self.machine.get_or_init(read_machine).await.clone()
    }

    /// What Moss measured for the parts of the project: the debug runs that go on, with the numbers of
    /// their runtime. A run belongs to the part whose folder holds its program.
    async fn measured_of(&self, repo_id: &str, code: &GaugeCode) -> Vec<Measured> {
        let mut out: Vec<Measured> = Vec::new();
        let mut parts: Vec<&super::types::Part> = code.parts.iter().collect();
        parts.sort_by_key(|p| std::cmp::Reverse(p.dir.len()));
        for run in self.neighbours.debug_runs(repo_id) {
            let part = parts.iter().find(|p| p.dir.is_empty() || run.program == p.dir || run.program.starts_with(&format!("{}/", p.dir)));
            let Some(part) = part else { continue };
            if out.iter().any(|m| m.part_id == part.id) {
                continue;
            }
            let Some(m) = self.neighbours.runtime_metrics(repo_id, &run.id).await else { continue };
            let per_request = match (m.requests, m.cpu_ms) {
                (Some(requests), Some(cpu)) if requests >= 20.0 => Some(js_round(cpu / requests * 100.0) / 100.0),
                _ => None,
            };
            out.push(Measured {
                part_id: part.id.clone(),
                cpu_ms_per_request: per_request,
                memory_mb_per_request: None,
                rest_mb: m.rss_mb,
                threads: m.threads,
                how: format!("the run of {} in Moss", run.program),
            });
        }
        out
    }

    /// The deploy plan of a project for some inputs, with the checks of Rumi on its files.
    async fn plan_of(self: &Arc<Self>, ctx: &Ctx, repo_id: &str, root: &Path, ask: Ask) -> Result<DeployPlan> {
        let Ask { inputs, format, cloud, name } = ask;
        let (code, _) = self.read_code(&ctx.core, repo_id, root, false).await?;
        let measured = self.measured_of(repo_id, &code).await;
        let machine = self.machine().await;
        let deployer = self.deployer.clone();
        let plan = tokio::task::spawn_blocking(move || {
            let load = plan_load(&code, &inputs, &measured, &machine);
            deployer(&code, &load, format, cloud, &DeployOptions { name })
        })
        .await
        .map_err(|_| EngineError::internal("The deploy plan stopped."))?;
        for f in &plan.files {
            // The files stay in deploy/, and none has the name of a secret file.
            if !safe_deploy_path(&f.path) {
                return Err(EngineError::internal(format!("Gauge made a file with a path that it cannot write: {}", f.path)));
            }
        }
        Ok(plan)
    }
}

/// What a deploy plan is made for.
struct Ask {
    inputs: LoadInputs,
    format: DeployFormat,
    cloud: Option<Cloud>,
    name: Option<String>,
}

/// A path that Gauge may write: under "deploy/", with plain parts and no name of a secret file.
fn safe_deploy_path(path: &str) -> bool {
    path.starts_with("deploy/")
        && !path.contains("..")
        && enigma_core::paths::check_rel(path).is_ok()
        && !path.split('/').any(is_secret_name)
        && !enigma_core::paths::is_git_internal(path)
}

/// The files that Gauge reads: the walk of the project, the files that describe it or are code, at
/// most 5,000 of at most 1 MB and 48 MB in all. Then the read of the code itself.
fn read_project(root: &Path, deadline: Instant) -> GaugeCode {
    let files: Vec<util::WalkFile> = util::walk(root, WALK_FILES).into_iter().filter(|f| wants_file(&f.path)).collect();
    let mut texts: Vec<super::types::CodeFile> = Vec::new();
    let mut total = 0usize;
    let mut skipped = 0u32;
    for f in &files {
        if texts.len() >= READ_FILES || total > TOTAL_BYTES || Instant::now() >= deadline {
            skipped += 1;
            continue;
        }
        match util::read_text(root, &f.path, FILE_BYTES) {
            Some(text) => {
                total += text.len();
                texts.push(super::types::CodeFile { path: f.path.clone(), text });
            }
            None => skipped += 1,
        }
    }
    let mut code = analyze_code(&texts, &AnalyzeOptions { max_files: READ_FILES, ..AnalyzeOptions::default() });
    code.skipped += skipped;
    code
}

/// This computer: cores, memory and its name.
async fn read_machine() -> Machine {
    let cores = std::thread::available_parallelism().map_or(1, |n| n.get() as u32);
    let mut memory_gb = 0.0;
    let env = vec![("PATH".to_owned(), "/usr/bin:/bin:/usr/sbin:/sbin".to_owned())];
    let args = vec!["-n".to_owned(), "hw.memsize".to_owned()];
    if let Ok(r) = util::run(Path::new("/usr/sbin/sysctl"), &args, Path::new("/"), &env, Duration::from_secs(3), 4096).await
        && let Ok(bytes) = r.stdout.trim().parse::<f64>()
    {
        memory_gb = js_round(bytes / 1024f64.powi(3) * 10.0) / 10.0;
    }
    Machine { cores, memory_gb, label: if cfg!(target_os = "macos") { "this Mac".into() } else { "this computer".into() } }
}

// ---------------------------------------------------------------------------
// The files of a deploy plan on the disk
// ---------------------------------------------------------------------------

enum OnDisk {
    Missing,
    Text(String),
    /// A file that is not a small text file, or a folder.
    Other,
}

/// What a deploy file is on the disk now. A link in the path is an error: Gauge writes no file through a link.
fn on_disk(root: &Path, rel: &str) -> Result<(PathBuf, OnDisk)> {
    let abs = enigma_core::paths::resolve(root, rel)?;
    let mut at = root.to_path_buf();
    let parts: Vec<&str> = rel.split('/').collect();
    for (i, part) in parts.iter().enumerate() {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(EngineError::path(format!("\"{}\" is a link. Gauge writes no file through a link.", parts[..=i].join("/"))));
            }
            Ok(meta) => {
                if i + 1 == parts.len() {
                    if !meta.is_file() {
                        return Ok((abs, OnDisk::Other));
                    }
                    return Ok((abs, util::read_text(root, rel, COMPARE_BYTES).map_or(OnDisk::Other, OnDisk::Text)));
                } else if !meta.is_dir() {
                    return Err(EngineError::conflict(format!("\"{}\" is a file, not a folder.", parts[..=i].join("/"))));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok((abs, OnDisk::Missing)),
            Err(e) => return Err(e.into()),
        }
    }
    Ok((abs, OnDisk::Other))
}

/// Write the deploy files that differ. Gives the paths written and the paths that were the same.
fn write_files(root: &Path, files: &[&DeployFile]) -> Result<(Vec<String>, Vec<String>)> {
    use std::os::unix::fs::PermissionsExt;
    let mut written = Vec::new();
    let mut same = Vec::new();
    for f in files {
        if !safe_deploy_path(&f.path) {
            return Err(EngineError::path(format!("Gauge writes only under deploy/: {}", f.path)));
        }
        let (abs, state) = on_disk(root, &f.path)?;
        let mode = match state {
            OnDisk::Text(old) if old == f.text => {
                same.push(f.path.clone());
                continue;
            }
            OnDisk::Text(_) => std::fs::metadata(&abs).map_or(0o644, |m| m.permissions().mode() & 0o777),
            OnDisk::Missing => 0o644,
            OnDisk::Other => {
                return Err(EngineError::conflict(format!("\"{}\" is on your disk, but Gauge cannot compare it. Move it away first.", f.path)));
            }
        };
        if let Some(parent) = abs.parent() {
            make_folders(root, parent)?;
        }
        write_atomic(&abs, f.text.as_bytes(), mode)?;
        written.push(f.path.clone());
    }
    Ok((written, same))
}

/// Make the missing folders of a path in the project, one by one. The path was checked: no link.
fn make_folders(root: &Path, dir: &Path) -> Result<()> {
    let rel = dir.strip_prefix(root).map_err(|_| EngineError::path("The folder leaves the project."))?;
    let mut at = root.to_path_buf();
    for part in rel.components() {
        at.push(part);
        match std::fs::symlink_metadata(&at) {
            Ok(meta) if meta.is_dir() && !meta.file_type().is_symlink() => {}
            Ok(_) => return Err(EngineError::conflict("A part of the path is not a folder.")),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => match std::fs::create_dir(&at) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(e) => return Err(e.into()),
            },
            Err(e) => return Err(e.into()),
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The calls
// ---------------------------------------------------------------------------

async fn limited<T>(limit: Duration, what: &str, work: impl std::future::Future<Output = Result<T>>) -> Result<T> {
    match tokio::time::timeout(limit, work).await {
        Ok(r) => r,
        Err(_) => Err(EngineError::timeout(format!("{what} took too long."))),
    }
}

impl Gauge {
    async fn code(self: Arc<Self>, ctx: Ctx, a: CodeArgs) -> Result<Value> {
        let repo = util::repo_of(&ctx.core, &a.repo_id)?;
        let (code, at) = limited(CODE_LIMIT, "The read of the code", self.read_code(&ctx.core, &repo.id, &repo.root, a.fresh == Some(true))).await?;
        Ok(json!({ "code": &*code, "at": enigma_core::time::iso(at) }))
    }

    async fn load(self: Arc<Self>, ctx: Ctx, a: LoadArgs) -> Result<Value> {
        let repo = util::repo_of(&ctx.core, &a.repo_id)?;
        if let Some(inputs) = &a.inputs {
            check_inputs(inputs)?;
        }
        let (code, _) = limited(CODE_LIMIT, "The read of the code", self.read_code(&ctx.core, &repo.id, &repo.root, false)).await?;
        let measured = self.measured_of(&repo.id, &code).await;
        let machine = self.machine().await;
        let inputs = a.inputs.unwrap_or(DEFAULT_INPUTS);
        let (m2, mach2) = (measured.clone(), machine.clone());
        let plan = tokio::task::spawn_blocking(move || plan_load(&code, &inputs, &m2, &mach2))
            .await
            .map_err(|_| EngineError::internal("The load plan stopped."))?;
        Ok(json!({ "plan": plan, "measured": measured, "machine": machine, "defaults": DEFAULT_INPUTS }))
    }

    async fn now(self: Arc<Self>, ctx: Ctx, a: NowArgs) -> Result<Value> {
        let repo = util::repo_of(&ctx.core, &a.repo_id)?;
        limited(NOW_LIMIT, "Gauge now", async {
            let roots = self.neighbours.processes(&repo.id);
            let debug_runs = self.neighbours.debug_runs(&repo.id);
            // The debug runs are roots too, once.
            let mut roots: Vec<(ProcessKind, String, u32)> = roots.into_iter().map(|r| (r.kind, r.label, r.pid)).collect();
            for d in &debug_runs {
                if !roots.iter().any(|r| r.2 == d.pid) {
                    roots.push((ProcessKind::Debug, d.program.clone(), d.pid));
                }
            }
            roots.retain(|r| r.2 > 0);
            let pids: Vec<u32> = roots.iter().map(|r| r.2).collect();
            let tree = process_tree(&pids).await;
            let mut all: Vec<u32> = Vec::new();
            for (_, _, pid) in &roots {
                for p in std::iter::once(pid).chain(tree.get(pid).into_iter().flatten()) {
                    if !all.contains(p) {
                        all.push(*p);
                    }
                }
            }
            let stats: HashMap<u32, ProcStat> = proc_stats(&all).await.into_iter().map(|s| (s.pid, s)).collect();
            let mut rows: Vec<Value> = Vec::new();
            for (kind, label, pid) in &roots {
                let own: Vec<&ProcStat> =
                    std::iter::once(pid).chain(tree.get(pid).into_iter().flatten()).filter_map(|p| stats.get(p)).collect();
                // The busiest program names the row: "node" for a terminal that runs pnpm dev.
                let Some(top) = own.iter().max_by(|a, b| a.rss_mb.unwrap_or(0.0).total_cmp(&b.rss_mb.unwrap_or(0.0))) else { continue };
                let name = top.name.rsplit('/').next().unwrap_or(&top.name);
                rows.push(json!({
                    "kind": kind,
                    "label": label,
                    "name": name,
                    "pid": pid,
                    "processes": own.len(),
                    "threads": sum_of(&own, |s| s.threads),
                    "cpuPercent": sum_of(&own, |s| s.cpu_percent),
                    "rssMb": sum_of(&own, |s| s.rss_mb),
                    "openFiles": sum_of(&own, |s| s.open_files),
                    "sockets": sum_of(&own, |s| s.sockets),
                }));
            }
            let mut runtime: Vec<Value> = Vec::new();
            for d in &debug_runs {
                if let Some(metrics) = self.neighbours.runtime_metrics(&repo.id, &d.id).await {
                    runtime.push(json!({ "id": d.id, "program": d.program, "metrics": metrics }));
                }
            }
            let db: Vec<Value> = db_connections(&all).await.into_iter().map(|(engine, count)| json!({ "engine": engine, "count": count })).collect();
            Ok(json!({ "rows": rows, "runtime": runtime, "db": db, "machine": self.machine().await }))
        })
        .await
    }

    async fn deploy(self: Arc<Self>, ctx: Ctx, a: DeployArgs) -> Result<Value> {
        let repo = util::repo_of(&ctx.core, &a.repo_id)?;
        check_inputs(&a.inputs)?;
        check_name(a.name.as_deref())?;
        let plan = limited(CODE_LIMIT, "The deploy plan", self.plan_of(&ctx, &repo.id, &repo.root, Ask { inputs: a.inputs, format: a.format, cloud: a.cloud, name: a.name })).await?;
        let root = repo.root.clone();
        let files = plan.files.clone();
        let existing = tokio::task::spawn_blocking(move || {
            files
                .iter()
                .map(|f| {
                    let state = match on_disk(&root, &f.path) {
                        Ok((_, OnDisk::Missing)) => "new",
                        Ok((_, OnDisk::Text(old))) if old == f.text => "same",
                        _ => "changed",
                    };
                    json!({ "path": f.path, "state": state })
                })
                .collect::<Vec<Value>>()
        })
        .await
        .map_err(|_| EngineError::internal("The check of the files stopped."))?;
        Ok(json!({ "plan": plan, "existing": existing }))
    }

    async fn write(self: Arc<Self>, ctx: Ctx, a: WriteArgs) -> Result<Value> {
        util::repo_of(&ctx.core, &a.repo_id)?;
        let repo = ctx.core.require(&a.repo_id, Scope::Write)?;
        check_inputs(&a.inputs)?;
        check_name(a.name.as_deref())?;
        if let Some(paths) = &a.paths
            && (paths.len() > 200 || paths.iter().any(|p| p.is_empty() || p.chars().count() > 512))
        {
            return Err(EngineError::invalid("paths has 200 paths at most, of 1 to 512 characters."));
        }
        // One write at a time for a project.
        let lock = self.write_lock_of(&repo.id);
        let _turn = lock.lock().await;
        // The consent may have ended while this call waited for its turn.
        ctx.core.require(&repo.id, Scope::Write)?;
        let plan = limited(CODE_LIMIT, "The deploy plan", self.plan_of(&ctx, &repo.id, &repo.root, Ask { inputs: a.inputs, format: a.format, cloud: a.cloud, name: a.name })).await?;
        let wanted: Option<Vec<String>> = a.paths;
        let files: Vec<DeployFile> = plan.files.into_iter().filter(|f| wanted.as_ref().is_none_or(|w| w.contains(&f.path))).collect();
        let root = repo.root.clone();
        let (written, same) = tokio::task::spawn_blocking(move || {
            let refs: Vec<&DeployFile> = files.iter().collect();
            write_files(&root, &refs)
        })
        .await
        .map_err(|_| EngineError::internal("The write stopped."))??;
        if !written.is_empty() {
            let shown: Vec<&String> = written.iter().take(MAX_EVENT_PATHS).collect();
            ctx.core.bus.publish("fs.changed", json!({ "repoId": repo.id, "paths": shown, "kind": "write" }));
        }
        Ok(json!({ "written": written, "same": same }))
    }
}

/// Register the Gauge calls.
pub fn register(r: &mut Registry, core: &Arc<Core>, neighbours: Arc<dyn Neighbours>) {
    register_with(r, core, neighbours, Arc::new(deploy_plan));
}

/// Register the Gauge calls with the function that makes the deploy files (a double in the tests).
pub fn register_with(r: &mut Registry, core: &Arc<Core>, neighbours: Arc<dyn Neighbours>, deployer: Deployer) {
    let gauge = Arc::new(Gauge {
        neighbours,
        deployer,
        maps: Mutex::new(Maps::default()),
        listening: AtomicBool::new(false),
        machine: tokio::sync::OnceCell::new(),
    });
    // A project that left the list: what Gauge kept about it goes away.
    {
        let gauge = gauge.clone();
        core.on_repo_closed(move |repo_id, scope| {
            if scope.is_none() {
                gauge.forget(repo_id);
            }
        });
    }
    let g = gauge.clone();
    r.add("gauge.code", move |ctx: Ctx, a: CodeArgs| g.clone().code(ctx, a));
    let g = gauge.clone();
    r.add("gauge.load", move |ctx: Ctx, a: LoadArgs| g.clone().load(ctx, a));
    let g = gauge.clone();
    r.add("gauge.now", move |ctx: Ctx, a: NowArgs| g.clone().now(ctx, a));
    let g = gauge.clone();
    r.add("gauge.deploy", move |ctx: Ctx, a: DeployArgs| g.clone().deploy(ctx, a));
    let g = gauge;
    r.add("gauge.write", move |ctx: Ctx, a: WriteArgs| g.clone().write(ctx, a));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::neighbours::{DebugRun, ProcessRoot, RuntimeMetrics};
    use crate::gauge::types::{CheckKind, DeployCheck, PartKind, Severity};
    use enigma_core::store::MemoryKey;
    use enigma_core::{BoxFuture, Conn, CoreOptions, Engine, FixedHost};
    use std::collections::BTreeMap;

    /// Neighbours that know a few programs and runs, as the other modules would tell.
    #[derive(Default)]
    struct Fake {
        roots: Vec<(ProcessKind, String, u32)>,
        runs: Vec<DebugRun>,
        metrics: BTreeMap<String, RuntimeMetrics>,
    }

    impl Neighbours for Fake {
        fn processes(&self, _repo_id: &str) -> Vec<ProcessRoot> {
            self.roots.iter().map(|(kind, label, pid)| ProcessRoot { kind: *kind, label: label.clone(), pid: *pid }).collect()
        }
        fn debug_runs(&self, _repo_id: &str) -> Vec<DebugRun> {
            self.runs.clone()
        }
        fn runtime_metrics(&self, _repo_id: &str, run_id: &str) -> BoxFuture<Option<RuntimeMetrics>> {
            let m = self.metrics.get(run_id).cloned();
            Box::pin(async move { m })
        }
    }

    /// The deploy files that a test wants.
    fn plan_with(files: Vec<(&str, &str)>) -> Deployer {
        let files: Vec<DeployFile> = files.into_iter().map(|(p, t)| DeployFile { path: p.into(), text: t.into() }).collect();
        Arc::new(move |_code, _load, format, cloud, _opts| DeployPlan {
            format,
            cloud,
            files: files.clone(),
            checks: vec![DeployCheck {
                kind: CheckKind::Health,
                severity: Severity::Low,
                title: "t".into(),
                detail: "d".into(),
                part_id: None,
            }],
        })
    }

    struct Kit {
        _dir: tempfile::TempDir,
        core: Arc<Core>,
        engine: Engine,
        conn: Arc<Conn>,
        repo_id: String,
        root: PathBuf,
    }

    impl Kit {
        fn new(neighbours: Arc<dyn Neighbours>, deployer: Deployer) -> Kit {
            let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
            let base = dir.path().canonicalize().unwrap_or_else(|e| panic!("{e}"));
            std::fs::create_dir_all(base.join("home")).unwrap_or_else(|e| panic!("{e}"));
            std::fs::create_dir_all(base.join("shop/src")).unwrap_or_else(|e| panic!("{e}"));
            let core = Core::new(CoreOptions {
                data_dir: base.join("data"),
                home: base.join("home"),
                keys: Box::new(MemoryKey::random()),
                host: Arc::new(FixedHost::new(true)),
            })
            .unwrap_or_else(|e| panic!("{e}"));
            let (repo, _) = core.repos.mount(&base.join("shop")).unwrap_or_else(|e| panic!("{e}"));
            let mut registry = Registry::new();
            register_with(&mut registry, &core, neighbours, deployer);
            let engine = Engine::new(core.clone(), registry);
            let root = repo.root.clone();
            Kit { _dir: dir, core, engine, conn: Conn::new(), repo_id: repo.id, root }
        }

        fn put(&self, rel: &str, text: &str) {
            let path = self.root.join(rel);
            if let Some(parent) = path.parent() {
                std::fs::create_dir_all(parent).unwrap_or_else(|e| panic!("{e}"));
            }
            std::fs::write(path, text).unwrap_or_else(|e| panic!("{e}"));
        }

        fn read(&self, rel: &str) -> String {
            std::fs::read_to_string(self.root.join(rel)).unwrap_or_default()
        }

        fn allow_write(&self) {
            self.core.repos.set(&self.repo_id, Scope::Write, true).unwrap_or_else(|e| panic!("{e}"));
        }

        async fn call(&self, name: &str, args: Value) -> Result<Value> {
            self.engine.call(&self.conn, name, args).await
        }

        fn inputs() -> Value {
            json!({ "users": 50000, "onlineAtPeak": 0.1, "requestsPerUserMinute": 4, "dataPerUserMonthKb": 30, "growthPerMonth": 0.02, "headroom": 0.3 })
        }
    }

    fn fixture(kit: &Kit) {
        kit.put("package.json", r#"{ "name": "shop", "dependencies": { "express": "4.19.2", "pg": "8.11.0" } }"#);
        kit.put("src/server.ts", "import express from 'express';\nconst app = express();\napp.get('/health', (_q, r) => r.send('ok'));\napp.listen(8080);\n");
        kit.put(".env", "STRIPE_KEY=sk_live_abcdefghijklmnop1234\n");
        kit.put(".env.example", "PORT=8080\n");
        kit.put("node_modules/x/index.js", "module.exports = 1;\n");
    }

    fn plain() -> Arc<dyn Neighbours> {
        Arc::new(crate::NoNeighbours)
    }

    fn err_code(r: Result<Value>) -> &'static str {
        match r {
            Ok(v) => panic!("expected an error, got {v}"),
            Err(e) => e.code,
        }
    }

    // ----- gauge.code

    #[tokio::test]
    async fn code_gives_the_read_and_keeps_it_until_a_change() {
        let kit = Kit::new(plain(), plan_with(vec![]));
        fixture(&kit);
        let first = kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        let code = &first["code"];
        for key in ["files", "skipped", "languages", "estimates", "risks", "pools", "data", "parts", "platforms"] {
            assert!(!code[key].is_null(), "{key}: {first}");
        }
        assert!(first["at"].as_str().is_some_and(|t| t.ends_with('Z') && t.len() == 24), "{first}");
        if wants_file("package.json") {
            assert!(code["files"].as_u64().unwrap_or(0) >= 1, "{first}");
        }
        // The same read again: from the cache.
        let again = kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(again["at"], first["at"]);
        // A read that you ask for fresh is a new one.
        tokio::time::sleep(Duration::from_millis(5)).await;
        let fresh = kit.call("gauge.code", json!({ "repoId": kit.repo_id, "fresh": true })).await.unwrap_or_else(|e| panic!("{e}"));
        assert_ne!(fresh["at"], first["at"]);
        // A change of the files makes the read old.
        tokio::time::sleep(Duration::from_millis(5)).await;
        kit.core.bus.publish("fs.changed", json!({ "repoId": kit.repo_id, "paths": ["src/server.ts"], "kind": "write" }));
        let mut newer = fresh["at"].clone();
        for _ in 0..100 {
            tokio::time::sleep(Duration::from_millis(10)).await;
            let r = kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
            newer = r["at"].clone();
            if newer != fresh["at"] {
                break;
            }
        }
        assert_ne!(newer, fresh["at"]);
        // A change of another project leaves it alone.
        kit.core.bus.publish("fs.changed", json!({ "repoId": "r_zzzzzzzzzz", "paths": [], "kind": "write" }));
        tokio::time::sleep(Duration::from_millis(30)).await;
        let last = kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(last["at"], newer);
    }

    #[tokio::test]
    async fn code_reads_no_secret_file_and_no_tool_folder() {
        let kit = Kit::new(plain(), plan_with(vec![]));
        fixture(&kit);
        let files = tokio::task::spawn_blocking({
            let root = kit.root.clone();
            move || util::walk(&root, 1000).into_iter().map(|f| f.path).collect::<Vec<_>>()
        })
        .await
        .unwrap_or_default();
        assert!(!files.iter().any(|p| p == ".env" || p.starts_with("node_modules")), "{files:?}");
        assert!(files.iter().any(|p| p == ".env.example"));
        let r = kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert!(!r.to_string().contains("sk_live_"), "{r}");
    }

    #[tokio::test]
    async fn code_refuses_what_it_should() {
        let kit = Kit::new(plain(), plan_with(vec![]));
        assert_eq!(err_code(kit.call("gauge.code", json!({ "repoId": "nope" })).await), "E_INVALID");
        assert_eq!(err_code(kit.call("gauge.code", json!({ "repoId": "r_aaaaaaaaaa" })).await), "E_NOT_FOUND");
        assert_eq!(err_code(kit.call("gauge.code", json!({ "repoId": kit.repo_id, "extra": 1 })).await), "E_INVALID");
        assert_eq!(err_code(kit.call("gauge.code", json!({})).await), "E_INVALID");
        // A project that left the list: what Gauge kept goes away, and the call is a not found.
        kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        kit.core.repo_closed(&kit.repo_id, None);
        kit.core.repos.unmount(&kit.repo_id).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(err_code(kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await), "E_NOT_FOUND");
    }

    // ----- gauge.load

    #[tokio::test]
    async fn load_gives_the_plan_with_inputs_and_defaults() {
        let kit = Kit::new(plain(), plan_with(vec![]));
        fixture(&kit);
        let r = kit.call("gauge.load", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["plan"]["inputs"]["users"], 10_000.0);
        assert_eq!(r["plan"]["pricesDate"], "2026-10");
        assert_eq!(r["defaults"], json!({ "users": 10000.0, "onlineAtPeak": 0.08, "requestsPerUserMinute": 5.0, "dataPerUserMonthKb": 40.0, "growthPerMonth": 0.05, "headroom": 0.4 }));
        assert!(r["measured"].as_array().is_some_and(Vec::is_empty));
        assert!(r["machine"]["cores"].as_u64().is_some_and(|c| c >= 1), "{r}");
        assert!(r["machine"]["memoryGb"].as_f64().is_some_and(|m| m > 0.0), "{r}");
        assert_eq!(r["machine"]["label"], if cfg!(target_os = "macos") { "this Mac" } else { "this computer" });
        let r = kit.call("gauge.load", json!({ "repoId": kit.repo_id, "inputs": Kit::inputs() })).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["plan"]["inputs"]["users"], 50_000.0);
        assert_eq!(r["plan"]["peakRps"], 333.3);
    }

    #[tokio::test]
    async fn load_refuses_bad_inputs() {
        let kit = Kit::new(plain(), plan_with(vec![]));
        let with = |key: &str, value: Value| {
            let mut inputs = Kit::inputs();
            inputs[key] = value;
            json!({ "repoId": kit.repo_id, "inputs": inputs })
        };
        for (key, value) in [
            ("users", json!(0)),
            ("users", json!(1.5)),
            ("users", json!(20_000_000_000u64)),
            ("onlineAtPeak", json!(0)),
            ("onlineAtPeak", json!(2)),
            ("requestsPerUserMinute", json!(0)),
            ("dataPerUserMonthKb", json!(-1)),
            ("growthPerMonth", json!(11)),
            ("headroom", json!(-0.1)),
            ("users", json!("many")),
        ] {
            assert_eq!(err_code(kit.call("gauge.load", with(key, value.clone())).await), "E_INVALID", "{key} {value}");
        }
        let mut partial = Kit::inputs();
        partial.as_object_mut().map(|o| o.remove("headroom"));
        assert_eq!(err_code(kit.call("gauge.load", json!({ "repoId": kit.repo_id, "inputs": partial })).await), "E_INVALID");
        let mut extra = Kit::inputs();
        extra["more"] = json!(1);
        assert_eq!(err_code(kit.call("gauge.load", json!({ "repoId": kit.repo_id, "inputs": extra })).await), "E_INVALID");
        assert_eq!(err_code(kit.call("gauge.load", json!({ "repoId": "x" })).await), "E_INVALID");
        assert_eq!(err_code(kit.call("gauge.load", json!({ "repoId": "r_aaaaaaaaaa" })).await), "E_NOT_FOUND");
    }

    #[tokio::test]
    async fn measured_comes_from_the_debug_runs_of_the_part() {
        let run = |id: &str, program: &str| DebugRun { id: id.into(), program: program.into(), pid: 1 };
        let mut fake = Fake { runs: vec![run("a", "api/server.ts"), run("b", "api/other.ts"), run("c", "main.py"), run("d", "web/main.tsx")], ..Fake::default() };
        let metrics = |requests: Option<f64>, cpu: Option<f64>| RuntimeMetrics { requests, cpu_ms: cpu, rss_mb: Some(180.5), threads: Some(12.0), ..RuntimeMetrics::default() };
        fake.metrics.insert("a".into(), metrics(Some(100.0), Some(150.0)));
        fake.metrics.insert("b".into(), metrics(Some(100.0), Some(999.0)));
        fake.metrics.insert("c".into(), metrics(Some(10.0), Some(50.0)));
        let gauge = Gauge {
            neighbours: Arc::new(fake),
            deployer: plan_with(vec![]),
            maps: Mutex::new(Maps::default()),
            listening: AtomicBool::new(false),
            machine: tokio::sync::OnceCell::new(),
        };
        let part = |id: &str, dir: &str| super::super::types::Part {
            id: id.into(),
            kind: PartKind::Api,
            name: id.into(),
            runtime: "Node 22".into(),
            dir: dir.into(),
            entry: None,
            port: None,
            dockerfile: None,
            env: vec![],
            secrets: vec![],
            uses: vec![],
            health: None,
        };
        let mut code = empty_code();
        code.parts = vec![part("root", ""), part("api", "api")];
        let measured = gauge.measured_of("r_x", &code).await;
        // "api/server.ts" belongs to the part "api" (the longest folder). The second run of the same
        // part is left out. "main.py" belongs to the root part, with too few requests for a CPU number.
        // "web/main.tsx" has no metrics.
        assert_eq!(measured.len(), 2, "{measured:?}");
        assert_eq!(measured[0].part_id, "api");
        assert_eq!(measured[0].cpu_ms_per_request, Some(1.5));
        assert_eq!(measured[0].rest_mb, Some(180.5));
        assert_eq!(measured[0].threads, Some(12.0));
        assert_eq!(measured[0].how, "the run of api/server.ts in Moss");
        assert_eq!(measured[1].part_id, "root");
        assert_eq!(measured[1].cpu_ms_per_request, None);
    }

    fn empty_code() -> GaugeCode {
        GaugeCode {
            files: 0,
            skipped: 0,
            languages: vec![],
            estimates: vec![],
            risks: vec![],
            pools: vec![],
            data: vec![],
            parts: vec![],
            platforms: Default::default(),
        }
    }

    // ----- gauge.now

    #[tokio::test]
    #[cfg(target_os = "macos")]
    async fn now_measures_the_programs_that_moss_started() {
        // A shell that runs sleep, as a terminal that runs a command: two processes.
        let mut child = tokio::process::Command::new("/bin/sh")
            .args(["-c", "/bin/sleep 30; true"])
            .kill_on_drop(true)
            .spawn()
            .unwrap_or_else(|e| panic!("{e}"));
        let pid = child.id().unwrap_or(0);
        let fake = Fake { roots: vec![(ProcessKind::Terminal, "dev server".into(), pid), (ProcessKind::Test, "tests".into(), 99_998)], ..Fake::default() };
        let kit = Kit::new(Arc::new(fake), plan_with(vec![]));
        // The shell starts its child a moment later.
        let mut r = Value::Null;
        for _ in 0..50 {
            r = kit.call("gauge.now", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
            if r["rows"][0]["processes"].as_u64().unwrap_or(0) >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
        let rows = r["rows"].as_array().cloned().unwrap_or_default();
        // The process that ended (or never was) has no row.
        assert_eq!(rows.len(), 1, "{r}");
        let row = &rows[0];
        assert_eq!(row["kind"], "terminal");
        assert_eq!(row["label"], "dev server");
        assert_eq!(row["pid"], pid);
        assert!(row["processes"].as_u64().unwrap_or(0) >= 2, "{r}");
        assert!(row["rssMb"].as_f64().is_some_and(|m| m > 0.0), "{r}");
        assert!(row["threads"].as_f64().is_some_and(|m| m >= 2.0), "{r}");
        assert!(row["name"].is_string());
        assert!(r["runtime"].as_array().is_some_and(Vec::is_empty));
        assert!(r["db"].as_array().is_some());
        assert!(r["machine"]["cores"].as_u64().is_some());
        let _ = child.kill().await;
    }

    #[tokio::test]
    async fn now_with_nothing_running_and_a_bad_project() {
        let kit = Kit::new(plain(), plan_with(vec![]));
        let r = kit.call("gauge.now", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert!(r["rows"].as_array().is_some_and(Vec::is_empty), "{r}");
        assert!(r["db"].as_array().is_some_and(Vec::is_empty), "{r}");
        assert_eq!(err_code(kit.call("gauge.now", json!({ "repoId": "r_aaaaaaaaaa" })).await), "E_NOT_FOUND");
        assert_eq!(err_code(kit.call("gauge.now", json!({ "repoId": "nope" })).await), "E_INVALID");
        assert_eq!(err_code(kit.call("gauge.now", json!({ "repoId": kit.repo_id, "x": 1 })).await), "E_INVALID");
    }

    #[tokio::test]
    async fn now_reports_debug_runtime_numbers() {
        let mut fake = Fake { runs: vec![DebugRun { id: "dbg_1".into(), program: "api/server.ts".into(), pid: 99_997 }], ..Fake::default() };
        fake.metrics.insert("dbg_1".into(), RuntimeMetrics { rss_mb: Some(100.0), loop_use: Some(0.25), ..RuntimeMetrics::default() });
        let kit = Kit::new(Arc::new(fake), plan_with(vec![]));
        let r = kit.call("gauge.now", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["runtime"][0]["id"], "dbg_1");
        assert_eq!(r["runtime"][0]["program"], "api/server.ts");
        assert_eq!(r["runtime"][0]["metrics"]["loopUse"], 0.25);
        assert!(r["runtime"][0]["metrics"]["loopDelayMs"].is_null());
    }

    // ----- gauge.deploy

    fn deploy_args(kit: &Kit) -> Value {
        json!({ "repoId": kit.repo_id, "inputs": Kit::inputs(), "format": "helm", "cloud": "aws", "name": "shop" })
    }

    #[tokio::test]
    async fn deploy_tells_what_is_new_the_same_and_changed() {
        let kit = Kit::new(plain(), plan_with(vec![("deploy/helm/Chart.yaml", "name: shop\n"), ("deploy/helm/values.yaml", "a: 1\n"), ("deploy/README.md", "hi\n")]));
        fixture(&kit);
        kit.put("deploy/helm/Chart.yaml", "name: shop\n");
        kit.put("deploy/helm/values.yaml", "a: 2\n");
        let r = kit.call("gauge.deploy", deploy_args(&kit)).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["plan"]["format"], "helm");
        assert_eq!(r["plan"]["cloud"], "aws");
        assert_eq!(r["plan"]["files"].as_array().map(Vec::len), Some(3));
        assert_eq!(r["plan"]["checks"][0]["kind"], "health");
        assert_eq!(
            r["existing"],
            json!([
                { "path": "deploy/helm/Chart.yaml", "state": "same" },
                { "path": "deploy/helm/values.yaml", "state": "changed" },
                { "path": "deploy/README.md", "state": "new" },
            ])
        );
        // Nothing was written.
        assert!(!kit.root.join("deploy/README.md").exists());
    }

    #[tokio::test]
    async fn deploy_refuses_files_that_it_may_not_write_and_bad_arguments() {
        for bad in ["src/server.ts", "deploy/../evil.txt", "deploy/.env", "deploy/key.pem", "/etc/passwd", "deploy/.git/config", "deploy//x", "Deploy/x"] {
            let kit = Kit::new(plain(), plan_with(vec![("deploy/ok.txt", "ok"), (bad, "x")]));
            assert_eq!(err_code(kit.call("gauge.deploy", deploy_args(&kit)).await), "E_INTERNAL", "{bad}");
        }
        let kit = Kit::new(plain(), plan_with(vec![]));
        let mut bad_format = deploy_args(&kit);
        bad_format["format"] = json!("pulumi");
        assert_eq!(err_code(kit.call("gauge.deploy", bad_format).await), "E_INVALID");
        let mut bad_cloud = deploy_args(&kit);
        bad_cloud["cloud"] = json!("oracle");
        assert_eq!(err_code(kit.call("gauge.deploy", bad_cloud).await), "E_INVALID");
        let mut no_inputs = deploy_args(&kit);
        no_inputs.as_object_mut().map(|o| o.remove("inputs"));
        assert_eq!(err_code(kit.call("gauge.deploy", no_inputs).await), "E_INVALID");
        let mut long_name = deploy_args(&kit);
        long_name["name"] = json!("x".repeat(81));
        assert_eq!(err_code(kit.call("gauge.deploy", long_name).await), "E_INVALID");
        let mut no_cloud = deploy_args(&kit);
        no_cloud["cloud"] = Value::Null;
        assert!(kit.call("gauge.deploy", no_cloud).await.is_ok());
        let mut unknown = deploy_args(&kit);
        unknown["repoId"] = json!("r_aaaaaaaaaa");
        assert_eq!(err_code(kit.call("gauge.deploy", unknown).await), "E_NOT_FOUND");
    }

    // ----- gauge.write

    fn files() -> Deployer {
        plan_with(vec![("deploy/helm/Chart.yaml", "name: shop\n"), ("deploy/helm/templates/api.yaml", "kind: Deployment\n"), ("deploy/README.md", "hi\n")])
    }

    #[tokio::test]
    async fn write_needs_the_consent_write() {
        let kit = Kit::new(plain(), files());
        let e = kit.call("gauge.write", deploy_args(&kit)).await.err().unwrap_or_else(|| panic!("a write without the consent"));
        assert_eq!(e.code, "E_DENIED");
        let details = e.details.unwrap_or_default();
        assert_eq!(details["consent"], "needed");
        assert_eq!(details["scope"], "write");
        assert!(!kit.root.join("deploy").exists());
        // The consent is revoked again: the call stops.
        kit.allow_write();
        kit.call("gauge.write", deploy_args(&kit)).await.unwrap_or_else(|e| panic!("{e}"));
        kit.core.repos.set(&kit.repo_id, Scope::Write, false).unwrap_or_else(|e| panic!("{e}"));
        kit.put("deploy/README.md", "changed\n");
        assert_eq!(err_code(kit.call("gauge.write", deploy_args(&kit)).await), "E_DENIED");
        assert_eq!(kit.read("deploy/README.md"), "changed\n");
    }

    #[tokio::test]
    async fn write_makes_the_files_under_deploy_and_tells_the_screens() {
        let kit = Kit::new(plain(), files());
        kit.allow_write();
        let mut events = kit.core.bus.subscribe();
        let r = kit.call("gauge.write", deploy_args(&kit)).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["written"], json!(["deploy/helm/Chart.yaml", "deploy/helm/templates/api.yaml", "deploy/README.md"]));
        assert_eq!(r["same"], json!([]));
        assert_eq!(kit.read("deploy/helm/Chart.yaml"), "name: shop\n");
        assert_eq!(kit.read("deploy/helm/templates/api.yaml"), "kind: Deployment\n");
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(kit.root.join("deploy/README.md")).map(|m| m.permissions().mode() & 0o777).unwrap_or(0);
            assert_eq!(mode, 0o644);
        }
        // No temporary file stays.
        let names: Vec<String> = std::fs::read_dir(kit.root.join("deploy")).map(|d| d.flatten().map(|e| e.file_name().to_string_lossy().into_owned()).collect()).unwrap_or_default();
        assert!(names.iter().all(|n| !n.ends_with(".tmp")), "{names:?}");
        let frame = loop {
            match events.try_recv() {
                Ok(f) if f.event == "fs.changed" => break f,
                Ok(_) => {}
                Err(e) => panic!("no fs.changed event: {e}"),
            }
        };
        assert_eq!(frame.data["repoId"], kit.repo_id.as_str());
        assert_eq!(frame.data["kind"], "write");
        assert_eq!(frame.data["paths"].as_array().map(Vec::len), Some(3));
        // The same call again: the files are the same, nothing is written, no event.
        let again = kit.call("gauge.write", deploy_args(&kit)).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(again["written"], json!([]));
        assert_eq!(again["same"].as_array().map(Vec::len), Some(3));
        assert!(events.try_recv().is_err());
        // A changed file is written again, the others are the same.
        kit.put("deploy/README.md", "old text\n");
        let third = kit.call("gauge.write", deploy_args(&kit)).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(third["written"], json!(["deploy/README.md"]));
        assert_eq!(kit.read("deploy/README.md"), "hi\n");
    }

    #[tokio::test]
    async fn write_takes_only_the_paths_that_you_name() {
        let kit = Kit::new(plain(), files());
        kit.allow_write();
        let mut args = deploy_args(&kit);
        args["paths"] = json!(["deploy/README.md", "src/server.ts", "deploy/not-in-the-plan.txt"]);
        let r = kit.call("gauge.write", args).await.unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["written"], json!(["deploy/README.md"]));
        assert!(!kit.root.join("deploy/helm").exists());
        assert!(!kit.root.join("src/server.ts").exists());
        let mut many = deploy_args(&kit);
        many["paths"] = json!(vec!["deploy/a"; 201]);
        assert_eq!(err_code(kit.call("gauge.write", many).await), "E_INVALID");
        let mut empty = deploy_args(&kit);
        empty["paths"] = json!([""]);
        assert_eq!(err_code(kit.call("gauge.write", empty).await), "E_INVALID");
    }

    #[tokio::test]
    async fn write_refuses_a_path_outside_deploy_and_writes_nothing() {
        for bad in ["src/server.ts", "deploy/../evil.txt", "deploy/.env", "../evil.txt", "deploy/.git/hooks/pre-commit"] {
            let kit = Kit::new(plain(), plan_with(vec![("deploy/first.txt", "1"), (bad, "x")]));
            kit.allow_write();
            assert_eq!(err_code(kit.call("gauge.write", deploy_args(&kit)).await), "E_INTERNAL", "{bad}");
            assert!(!kit.root.join("deploy").exists(), "{bad}");
        }
    }

    #[tokio::test]
    async fn write_goes_through_no_link_and_over_no_folder() {
        // A folder "deploy" that is a link to .git (inside the project): refused.
        let kit = Kit::new(plain(), files());
        kit.allow_write();
        std::fs::create_dir_all(kit.root.join(".git/hooks")).unwrap_or_else(|e| panic!("{e}"));
        std::os::unix::fs::symlink(kit.root.join(".git"), kit.root.join("deploy")).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(err_code(kit.call("gauge.write", deploy_args(&kit)).await), "E_PATH");
        assert!(!kit.root.join(".git/README.md").exists());
        // A link to a folder outside of the project: refused.
        let other = Kit::new(plain(), files());
        other.allow_write();
        let outside = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        std::os::unix::fs::symlink(outside.path(), other.root.join("deploy")).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(err_code(other.call("gauge.write", deploy_args(&other)).await), "E_PATH");
        assert_eq!(std::fs::read_dir(outside.path()).map(Iterator::count).unwrap_or(9), 0);
        // A file link inside deploy/: refused.
        let third = Kit::new(plain(), files());
        third.allow_write();
        third.put("deploy/helm/real.txt", "r");
        std::os::unix::fs::symlink(third.root.join("deploy/helm/real.txt"), third.root.join("deploy/README.md")).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(err_code(third.call("gauge.write", deploy_args(&third)).await), "E_PATH");
        // A folder where a file belongs: a conflict.
        let fourth = Kit::new(plain(), files());
        fourth.allow_write();
        std::fs::create_dir_all(fourth.root.join("deploy/README.md")).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(err_code(fourth.call("gauge.write", deploy_args(&fourth)).await), "E_CONFLICT");
        // A file where a folder belongs: a conflict.
        let fifth = Kit::new(plain(), files());
        fifth.allow_write();
        fifth.put("deploy/helm", "a file");
        assert_eq!(err_code(fifth.call("gauge.write", deploy_args(&fifth)).await), "E_CONFLICT");
    }

    #[tokio::test]
    async fn write_refuses_bad_arguments() {
        let kit = Kit::new(plain(), files());
        kit.allow_write();
        let mut bad = deploy_args(&kit);
        bad["inputs"]["users"] = json!(0);
        assert_eq!(err_code(kit.call("gauge.write", bad).await), "E_INVALID");
        let mut extra = deploy_args(&kit);
        extra["force"] = json!(true);
        assert_eq!(err_code(kit.call("gauge.write", extra).await), "E_INVALID");
        let mut id = deploy_args(&kit);
        id["repoId"] = json!("nope");
        assert_eq!(err_code(kit.call("gauge.write", id).await), "E_INVALID");
        let mut missing = deploy_args(&kit);
        missing["repoId"] = json!("r_aaaaaaaaaa");
        assert_eq!(err_code(kit.call("gauge.write", missing).await), "E_NOT_FOUND");
        assert!(!kit.root.join("deploy").exists());
    }

    #[tokio::test]
    async fn the_calls_work_together_on_a_small_project() {
        // The real read of the code and the real deploy plan, no double.
        let kit = Kit::new(plain(), Arc::new(deploy_plan));
        kit.put("package.json", r#"{ "name": "shop", "engines": { "node": ">=22" }, "dependencies": { "express": "4.19.2", "pg": "8.11.0" } }"#);
        kit.put("src/server.ts", "import express from 'express';\nimport { Pool } from 'pg';\nconst pool = new Pool({ max: 20 });\nconst app = express();\napp.get('/health', (_q, r) => r.send('ok'));\napp.listen(8080);\n");
        kit.put(".env", "STRIPE_KEY=sk_live_abcdefghijklmnop1234\n");
        kit.put(".env.example", "STRIPE_KEY=\nPORT=8080\n");
        kit.allow_write();
        let code = kit.call("gauge.code", json!({ "repoId": kit.repo_id })).await.unwrap_or_else(|e| panic!("{e}"));
        assert!(code["code"]["files"].as_u64().unwrap_or(0) >= 2, "{code}");
        assert!(code["code"]["parts"].as_array().is_some_and(|p| !p.is_empty()), "{code}");
        let load = kit.call("gauge.load", json!({ "repoId": kit.repo_id, "inputs": Kit::inputs() })).await.unwrap_or_else(|e| panic!("{e}"));
        assert!(load["plan"]["parts"].as_array().is_some_and(|p| !p.is_empty()), "{load}");
        for format in ["helm", "kustomize", "terraform"] {
            let mut args = deploy_args(&kit);
            args["format"] = json!(format);
            let deploy = kit.call("gauge.deploy", args.clone()).await.unwrap_or_else(|e| panic!("{e}"));
            let files = deploy["plan"]["files"].as_array().cloned().unwrap_or_default();
            assert!(!files.is_empty(), "{format}");
            assert!(files.iter().all(|f| f["path"].as_str().is_some_and(|p| p.starts_with("deploy/"))), "{format}");
            let written = kit.call("gauge.write", args.clone()).await.unwrap_or_else(|e| panic!("{e}"));
            assert_eq!(written["written"].as_array().map(Vec::len), Some(files.len()), "{format}");
            // What Gauge wrote is what it showed, and the next plan finds all files the same.
            for f in &files {
                assert_eq!(kit.read(f["path"].as_str().unwrap_or("")), f["text"].as_str().unwrap_or("?"), "{format}");
            }
            let again = kit.call("gauge.deploy", args).await.unwrap_or_else(|e| panic!("{e}"));
            assert!(again["existing"].as_array().is_some_and(|e| e.iter().all(|x| x["state"] == "same")), "{format}");
        }
        // No file that Gauge wrote has the value of the secret of the .env file.
        let mut stack = vec![kit.root.join("deploy")];
        let mut seen = 0;
        while let Some(dir) = stack.pop() {
            for entry in std::fs::read_dir(&dir).map(|d| d.flatten().collect::<Vec<_>>()).unwrap_or_default() {
                let path = entry.path();
                if path.is_dir() {
                    stack.push(path);
                } else {
                    seen += 1;
                    assert!(!std::fs::read_to_string(&path).unwrap_or_default().contains("sk_live_abcdefghijklmnop1234"), "{}", path.display());
                }
            }
        }
        assert!(seen >= 3);
        // And the .env file itself is as it was.
        assert_eq!(kit.read(".env"), "STRIPE_KEY=sk_live_abcdefghijklmnop1234\n");
    }

    #[tokio::test]
    async fn the_default_register_uses_the_deploy_plan_of_the_module() {
        let dir = tempfile::tempdir().unwrap_or_else(|e| panic!("{e}"));
        let base = dir.path().canonicalize().unwrap_or_else(|e| panic!("{e}"));
        std::fs::create_dir_all(base.join("p")).unwrap_or_else(|e| panic!("{e}"));
        let core = Core::new(CoreOptions { data_dir: base.join("data"), home: base.clone(), keys: Box::new(MemoryKey::random()), host: Arc::new(FixedHost::new(true)) })
            .unwrap_or_else(|e| panic!("{e}"));
        let (repo, _) = core.repos.mount(&base.join("p")).unwrap_or_else(|e| panic!("{e}"));
        let mut registry = Registry::new();
        register(&mut registry, &core, plain());
        assert_eq!(registry.names(), ["gauge.code", "gauge.deploy", "gauge.load", "gauge.now", "gauge.write"]);
        let engine = Engine::new(core, registry);
        let r = engine
            .call(&Conn::new(), "gauge.deploy", json!({ "repoId": repo.id, "inputs": Kit::inputs(), "format": "kustomize" }))
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(r["plan"]["format"], "kustomize");
        assert!(r["plan"]["files"].is_array());
    }
}
