//! The calls of this module, and the state that they share.

use crate::emulators::{self, EMULATORS, Emulator};
use crate::engine::{ContainerEngine, ContainerRow, check_container_id, passed_settings};
use crate::files::{self, Proposed, RunLine};
use crate::plan::{self, PlanInput};
use crate::ports::{SnapshotCache, descendants};
use crate::proc::Runner;
use crate::ship::{self, ShipInput};
use crate::stack::{self, Role};
use crate::tasks::{self, RunTask};
use crate::tree::Tree;
use crate::util::{check_repo_id, login_shell, search_path, shell_word};
use crate::{probe, resources, sdks};
use enigma_core::host::{BoxFuture, Confirm};
use enigma_core::{Core, Ctx, EngineError, Registry, Repo, Result, Scope, paths};
use enigma_term::{TaskSpec, Terms};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, OnceLock};

/// Hides the values of the secrets in a text.
pub type MaskFn = Arc<dyn Fn(&str) -> String + Send + Sync>;
/// Gives the mask of the secrets of the vault (`enigma_net::Net::masker`), when a call needs it.
pub type MaskSource = Arc<dyn Fn() -> BoxFuture<MaskFn> + Send + Sync>;
/// Gives the terminals of the engine as `term.list` does: `{ "terminals": [{ id, repoId, pid, state, .. }] }`,
/// for one project or (None) for all. The host can answer with a call of the engine: `engine.call(conn, "term.list", ..)`.
pub type TermList = Arc<dyn Fn(Option<String>) -> BoxFuture<Value> + Send + Sync>;

/// What the host chooses for this module. All of it is optional.
#[derive(Default, Clone)]
pub struct RunOptions {
    /// Where to look for Docker, Podman and the tools: None is the PATH of Enigma and the usual folders.
    pub search_dirs: Option<Vec<PathBuf>>,
    /// The mask of the secrets of the vault: the logs and the facts of a container hide their values.
    /// None: only the names that can hold a secret, and the passwords of addresses, are hidden.
    pub mask: Option<MaskSource>,
    /// The terminals of the engine, for `run.ports`, so the shells show their ports too.
    /// None: only the tasks that this module started.
    pub terminals: Option<TermList>,
}

#[derive(Debug, Clone)]
struct TermRef {
    id: String,
    repo_id: String,
    pid: u32,
}

struct Run {
    terms: Arc<Terms>,
    runner: Arc<Runner>,
    engine: ContainerEngine,
    home: PathBuf,
    search_dirs: Vec<PathBuf>,
    tracked: Mutex<Vec<TermRef>>,
    snapshots: SnapshotCache,
    mask: Option<MaskSource>,
    term_list: Option<TermList>,
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T> {
    tokio::task::spawn_blocking(f).await.map_err(|_| EngineError::internal("The call stopped. Moss logged it."))
}

fn rx(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("a fixed pattern"))
}

impl Run {
    /// The repo of an id: a bad id is E_INVALID, an unknown one E_NOT_FOUND.
    fn repo(&self, core: &Core, id: &str) -> Result<Repo> {
        check_repo_id(id)?;
        core.repos.get(id)
    }

    fn engine_kind(&self) -> Option<&'static str> {
        self.engine.binary().map(|b| b.kind.as_str())
    }

    async fn mask(&self) -> MaskFn {
        match &self.mask {
            Some(source) => source().await,
            None => Arc::new(|t: &str| t.to_owned()),
        }
    }

    /// Remember a terminal that a task opened, for `run.ports`.
    fn track(&self, opened: &Value) {
        let t = &opened["terminal"];
        let (Some(id), Some(repo_id), Some(pid)) = (t["id"].as_str(), t["repoId"].as_str(), t["pid"].as_u64()) else { return };
        let mut tracked = self.tracked.lock().unwrap_or_else(|e| e.into_inner());
        tracked.retain(|r| r.id != id);
        tracked.push(TermRef { id: id.to_owned(), repo_id: repo_id.to_owned(), pid: pid as u32 });
        let extra = tracked.len().saturating_sub(200);
        tracked.drain(..extra);
    }

    fn forget_repo(&self, repo_id: &str) {
        self.tracked.lock().unwrap_or_else(|e| e.into_inner()).retain(|r| r.repo_id != repo_id);
    }

    /// The terminals that run now, for these projects.
    async fn running_terms(&self, repo_id: Option<&str>, alive: impl Fn(u32) -> bool) -> Vec<TermRef> {
        if let Some(list) = &self.term_list {
            let value = list(repo_id.map(str::to_owned)).await;
            return value["terminals"]
                .as_array()
                .map(|a| a.as_slice())
                .unwrap_or_default()
                .iter()
                .filter(|t| t["state"] == "running")
                .filter_map(|t| Some(TermRef { id: t["id"].as_str()?.to_owned(), repo_id: t["repoId"].as_str()?.to_owned(), pid: u32::try_from(t["pid"].as_u64()?).ok()? }))
                .filter(|t| repo_id.is_none_or(|id| t.repo_id == id))
                .collect();
        }
        let mut tracked = self.tracked.lock().unwrap_or_else(|e| e.into_inner());
        tracked.retain(|r| alive(r.pid));
        tracked.iter().filter(|r| repo_id.is_none_or(|id| r.repo_id == id)).cloned().collect()
    }
}

fn size_of(cols: i64, rows: i64) -> Result<(u16, u16)> {
    if !(2..=500).contains(&cols) || !(1..=300).contains(&rows) {
        return Err(EngineError::invalid("A terminal has 2 to 500 columns and 1 to 300 rows."));
    }
    Ok((cols as u16, rows as u16))
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

// ---- Arguments ------------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArg {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartArgs {
    repo_id: String,
    task_id: String,
    cols: i64,
    rows: i64,
    // Accepted as Rumi does. A task terminal always shows the colors of the terminal.
    #[serde(default)]
    #[allow(dead_code)]
    truecolor: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PortsArgs {
    #[serde(default)]
    repo_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArg {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct LogsArgs {
    id: String,
    #[serde(default)]
    tail: Option<i64>,
    #[serde(default)]
    since: Option<String>,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Act {
    Start,
    Stop,
    Restart,
    Remove,
}

impl Act {
    fn as_str(self) -> &'static str {
        match self {
            Act::Start => "start",
            Act::Stop => "stop",
            Act::Restart => "restart",
            Act::Remove => "remove",
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ActionArgs {
    id: String,
    action: Act,
    #[serde(default)]
    repo_id: Option<String>,
}

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum ComposeAct {
    Up,
    Down,
    Restart,
    Pull,
}

impl ComposeAct {
    fn as_str(self) -> &'static str {
        match self {
            ComposeAct::Up => "up",
            ComposeAct::Down => "down",
            ComposeAct::Restart => "restart",
            ComposeAct::Pull => "pull",
        }
    }

    fn words(self) -> &'static [&'static str] {
        match self {
            ComposeAct::Up => &["up", "-d"],
            ComposeAct::Down => &["down"],
            ComposeAct::Restart => &["restart"],
            ComposeAct::Pull => &["pull"],
        }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ComposeRunArgs {
    repo_id: String,
    path: String,
    action: ComposeAct,
    #[serde(default)]
    service: Option<String>,
    cols: i64,
    rows: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CloudFilesArgs {
    repo_id: String,
    providers: Vec<String>,
    #[serde(default)]
    heavy: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CloudMakeArgs {
    repo_id: String,
    provider: String,
}

// ---- Containers and repos -------------------------------------------------------------------------------

/// The canonical form of a folder of a compose project, when it is on this Mac.
fn real(path: &str) -> PathBuf {
    std::fs::canonicalize(path).unwrap_or_else(|_| PathBuf::from(path))
}

/// The repo whose folder holds the working folder of a compose project (the deepest one).
fn repo_of(repos: &[Repo], working_dir: Option<&str>) -> Option<String> {
    let dir = real(working_dir?);
    repos.iter().filter(|r| r.root.is_dir() && dir.starts_with(&r.root)).max_by_key(|r| r.root.components().count()).map(|r| r.id.clone())
}

fn row_json(c: &ContainerRow, repo_id: Option<String>) -> Value {
    let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
    if let Value::Object(o) = &mut v {
        o.insert("repoId".to_owned(), repo_id.map_or(Value::Null, Value::String));
    }
    v
}

/// The containers of the compose folders of a repo.
async fn repo_containers(run: &Run, repo: &Repo) -> Result<Vec<ContainerRow>> {
    let all = run.engine.containers().await?;
    let root = repo.root.clone();
    blocking(move || all.into_iter().filter(|c| c.working_dir.as_deref().is_some_and(|w| real(w).starts_with(&root))).collect()).await
}

fn is_ignored(root: &std::path::Path, rel: &str) -> bool {
    let mut b = ignore::gitignore::GitignoreBuilder::new(root);
    for file in [".gitignore", ".git/info/exclude"] {
        if let Ok(abs) = paths::resolve(root, file)
            && abs.is_file()
        {
            let _ = b.add(abs);
        }
    }
    b.build().is_ok_and(|g| g.matched(rel, false).is_ignore())
}

fn proposed_json(tree: &Tree, files: Vec<Proposed>) -> Vec<Value> {
    files
        .into_iter()
        .map(|p| json!({ "path": p.path, "text": p.text, "why": p.why, "explain": p.explain, "exists": tree.is_file(&p.path) }))
        .collect()
}

fn emulator_json(e: &Emulator) -> Value {
    json!({
        "provider": e.provider, "label": e.label, "name": e.name, "image": e.image_ref(), "port": e.port, "url": e.url(),
        "console": e.console_url(), "hasConsole": e.console, "health": e.health_url(), "offers": e.offers, "heavy": e.heavy,
    })
}

/// The name of the crate of a Rust stack, for the binary in a Dockerfile.
fn rust_bin(tree: &Tree, folder: &str) -> Option<String> {
    let doc: toml::Table = tree.read(&crate::util::join(folder, "Cargo.toml"))?.parse().ok()?;
    doc.get("package")?.get("name")?.as_str().map(str::to_owned)
}

pub fn register(r: &mut Registry, core: &Arc<Core>, terms: Arc<Terms>, options: RunOptions) {
    let runner = Arc::new(Runner::new());
    let search_dirs = options.search_dirs.clone().unwrap_or_else(|| search_path(&core.home));
    let run = Arc::new(Run {
        terms,
        runner: runner.clone(),
        engine: ContainerEngine::new(&core.home, options.search_dirs.clone(), runner.clone()),
        home: core.home.clone(),
        search_dirs,
        tracked: Mutex::new(Vec::new()),
        snapshots: SnapshotCache::default(),
        mask: options.mask,
        term_list: options.terminals,
    });

    // A project that loses its terminals, or leaves the list: Enigma forgets the terminals of its tasks.
    let hook = run.clone();
    core.on_repo_closed(move |repo_id, scope| {
        if scope != Some(Scope::Write) {
            hook.forget_repo(repo_id);
        }
    });
    // Moss quits: the programs that this module started for a call end. The containers that you
    // started stay: they are yours, and Docker keeps them.
    core.on_shutdown(move || {
        let runner = runner.clone();
        Box::pin(async move { runner.stop() })
    });

    // ---- Tasks and ports ---------------------------------------------------------------------------------

    let st = run.clone();
    r.add("run.tasks", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let engine = run.engine_kind();
            let tasks = blocking(move || tasks::discover(&Tree::new(&repo.root), engine)).await?;
            Ok(json!({ "tasks": tasks }))
        }
    });

    let st = run.clone();
    r.add("run.start", move |ctx: Ctx, a: StartArgs| {
        let run = st.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            let (cols, rows) = size_of(a.cols, a.rows)?;
            if a.task_id.is_empty() || a.task_id.chars().count() > 400 {
                return Err(EngineError::invalid("A task id has 1 to 400 characters."));
            }
            // A task is a program of the project: it needs the consent "shell" first.
            let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
            let engine = run.engine_kind();
            let root = repo.root.clone();
            let id = a.task_id.clone();
            let task = blocking(move || -> Result<RunTask> {
                let task = tasks::discover(&Tree::new(&root), engine)
                    .into_iter()
                    .find(|t| t.id == id)
                    .ok_or_else(|| EngineError::not_found("The repo has no task with this id now."))?;
                if !task.cwd.is_empty() && !paths::resolve(&root, &task.cwd)?.is_dir() {
                    return Err(EngineError::path("The folder of the task is not a folder."));
                }
                Ok(task)
            })
            .await??;
            // The task terminal starts in the folder of the project: a folder of a task is entered first.
            let line = if task.cwd.is_empty() { task.command.clone() } else { format!("cd {} && {}", shell_word(&task.cwd), task.command) };
            let spec = TaskSpec {
                id: clip(&task.id, 200),
                name: clip(&task.name, 200),
                program: login_shell(),
                args: vec!["-l".to_owned(), "-c".to_owned(), line],
                env: Vec::new(),
            };
            let opened = run.terms.open_task(&ctx, &repo.id, spec, cols, rows).await?;
            run.track(&opened);
            Ok(opened)
        }
    });

    let st = run.clone();
    r.add("run.ports", move |_ctx: Ctx, a: PortsArgs| {
        let run = st.clone();
        async move {
            if let Some(id) = &a.repo_id {
                check_repo_id(id)?;
            }
            // With no terminal that runs, there is nothing to ask the system.
            if run.term_list.is_none() && run.tracked.lock().unwrap_or_else(|e| e.into_inner()).is_empty() {
                return Ok(json!({ "ports": [] }));
            }
            let snap = run.snapshots.get(&run.runner).await?;
            let terms = run.running_terms(a.repo_id.as_deref(), |pid| snap.alive(pid)).await;
            let mut out: Vec<Value> = Vec::new();
            let mut seen = HashSet::new();
            for t in terms {
                let pids = descendants(t.pid, &snap.children);
                for p in &snap.ports {
                    if pids.contains(&p.pid) && seen.insert((t.id.clone(), p.port)) {
                        out.push(json!({ "termId": t.id, "repoId": t.repo_id, "pid": p.pid, "port": p.port, "address": p.address }));
                    }
                }
            }
            out.sort_by_key(|v| v["port"].as_u64().unwrap_or(0));
            out.truncate(200);
            Ok(json!({ "ports": out }))
        }
    });

    // ---- Containers ---------------------------------------------------------------------------------------

    let st = run.clone();
    r.add("containers.list", move |ctx: Ctx, _: Empty| {
        let run = st.clone();
        async move {
            let info = run.engine.info().await;
            if info.version.is_none() {
                return Ok(json!({ "engine": info, "containers": [], "images": [] }));
            }
            let (containers, images) = tokio::join!(run.engine.containers(), run.engine.images());
            let (containers, images) = (containers?, images?);
            let repos = ctx.core.repos.list();
            let rows = blocking(move || containers.iter().map(|c| row_json(c, repo_of(&repos, c.working_dir.as_deref()))).collect::<Vec<_>>()).await?;
            Ok(json!({ "engine": info, "containers": rows, "images": images }))
        }
    });

    let st = run.clone();
    r.add("containers.inspect", move |_ctx: Ctx, a: IdArg| {
        let run = st.clone();
        async move {
            check_container_id(&a.id)?;
            let mask = run.mask().await;
            run.engine.inspect(&a.id, &*mask).await
        }
    });

    let st = run.clone();
    r.add("containers.logs", move |_ctx: Ctx, a: LogsArgs| {
        let run = st.clone();
        async move {
            check_container_id(&a.id)?;
            let tail = a.tail.unwrap_or(300);
            if !(1..=5000).contains(&tail) {
                return Err(EngineError::invalid("The tail has 1 to 5000 lines."));
            }
            if let Some(since) = &a.since {
                static TIME: OnceLock<Regex> = OnceLock::new();
                if since.len() > 40 || !rx(&TIME, r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$").is_match(since) {
                    return Err(EngineError::invalid("\"since\" is a time like 2026-12-16T10:00:00Z."));
                }
            }
            let until = enigma_core::time::now_iso();
            let text = run.engine.logs(&a.id, tail as u32, a.since.as_deref(), &until).await?;
            let mask = run.mask().await;
            Ok(json!({ "text": mask(&text), "until": until }))
        }
    });

    let st = run.clone();
    r.add("containers.action", move |ctx: Ctx, a: ActionArgs| {
        let run = st.clone();
        async move {
            check_container_id(&a.id)?;
            if let Some(id) = &a.repo_id {
                check_repo_id(id)?;
            }
            let action = a.action.as_str();
            // The id that the CLI gets: the full id of a container that belongs to the repo.
            let mut target = a.id.clone();
            match &a.repo_id {
                Some(repo_id) => {
                    let repo = ctx.core.require(repo_id, Scope::Shell)?;
                    let all = run.engine.containers().await?;
                    match container_of_repo(&all, &repo, &a.id).await? {
                        Some(c) => target = c.id,
                        None => return Err(EngineError::denied("This container is not a part of this repo.")),
                    }
                }
                None => {
                    // A container of no repo that allows terminals: Moss asks you each time.
                    let verb = format!("{}{}", action[..1].to_uppercase(), &action[1..]);
                    ctx.core
                        .ask(Confirm {
                            title: "Change a container".to_owned(),
                            message: format!("{verb} the container \"{}\"?\n\nThe container is not a part of a mounted repo that allows terminals.", a.id),
                            action: if matches!(a.action, Act::Remove) { "Remove" } else { "Allow" }.to_owned(),
                        })
                        .await?;
                }
            }
            let output = run.engine.action(&target, action).await?;
            ctx.core.bus.publish("containers.changed", json!({ "id": a.id, "action": action }));
            Ok(json!({ "output": output }))
        }
    });

    let st = run.clone();
    r.add("containers.compose", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let files = blocking(move || {
                let tree = Tree::new(&repo.root);
                stack::compose_files(&tree)
                    .into_iter()
                    .map(|f| json!({ "path": f.path, "services": f.services.iter().map(|s| s.name.clone()).collect::<Vec<_>>() }))
                    .collect::<Vec<_>>()
            })
            .await?;
            Ok(json!({ "files": files, "engine": run.engine_kind() }))
        }
    });

    let st = run.clone();
    r.add("containers.compose.run", move |ctx: Ctx, a: ComposeRunArgs| {
        let run = st.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            paths::check_rel(&a.path)?;
            if a.path.is_empty() || a.path.len() > 1024 {
                return Err(EngineError::invalid("A compose path has 1 to 1024 characters."));
            }
            if let Some(s) = &a.service
                && !stack::valid_service(s)
            {
                return Err(EngineError::invalid("This is not the name of a compose service."));
            }
            let (cols, rows) = size_of(a.cols, a.rows)?;
            let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
            let root = repo.root.clone();
            let path = a.path.clone();
            let abs = blocking(move || -> Result<PathBuf> {
                if !stack::compose_paths(&Tree::new(&root)).contains(&path) {
                    return Err(EngineError::not_found("The repo has no compose file at this path."));
                }
                paths::resolve(&root, &path)
            })
            .await??;
            let Some(bin) = run.engine.binary() else {
                return Err(EngineError::unavailable("Docker and Podman are not on this computer."));
            };
            let dir = abs.parent().map(|p| p.to_string_lossy().into_owned()).unwrap_or_default();
            // The CLI starts with no shell: a list of arguments, with the compose file and its folder named in full.
            let mut args = vec!["compose".to_owned(), "-f".to_owned(), abs.to_string_lossy().into_owned(), "--project-directory".to_owned(), dir];
            args.extend(a.action.words().iter().map(|w| (*w).to_owned()));
            if let Some(s) = &a.service {
                args.push(s.clone());
            }
            let suffix = a.service.as_ref().map(|s| format!(" {s}")).unwrap_or_default();
            let spec = TaskSpec {
                id: clip(&format!("compose:{}:{}{}", a.path, a.action.as_str(), a.service.as_ref().map(|s| format!(":{s}")).unwrap_or_default()), 200),
                name: format!("compose {}{suffix}", a.action.as_str()),
                program: bin.file.to_string_lossy().into_owned(),
                args,
                env: passed_settings(),
            };
            let opened = run.terms.open_task(&ctx, &repo.id, spec, cols, rows).await?;
            run.track(&opened);
            Ok(opened)
        }
    });

    let st = run.clone();
    r.add("containers.compose.ps", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let info = run.engine.info().await;
            if info.version.is_none() {
                return Ok(json!({ "engine": info, "containers": [] }));
            }
            let rows = repo_containers(&run, &repo).await?;
            let containers: Vec<Value> = rows
                .iter()
                .map(|c| {
                    json!({
                        "id": c.id, "name": c.name, "image": c.image, "state": c.state, "status": c.status, "ports": c.ports,
                        "project": c.project, "service": c.service, "workingDir": c.working_dir,
                    })
                })
                .collect();
            Ok(json!({ "engine": info, "containers": containers }))
        }
    });

    // ---- The launch path and the local cloud ------------------------------------------------------------

    let st = run.clone();
    r.add("launch.plan", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let tree = Tree::new(&repo.root);
            let probes = {
                let tree = tree.clone();
                blocking(move || plan::probes_of(&tree)).await?
            };
            let (tools, engine) = tokio::join!(probe::run_probes(&run.runner, &run.home, &run.search_dirs, probes), run.engine.info());
            let shell = repo.shell;
            blocking(move || plan::make_plan(&PlanInput { tree: &tree, shell_allowed: shell, engine: &engine, tools: &tools })).await
        }
    });

    let st = run.clone();
    r.add("cloud.detect", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let (found, needed) = blocking(move || {
                let tree = Tree::new(&repo.root);
                let mut found = sdks::detect_clouds(&tree);
                let needed = resources::predict(&tree, &found);
                // A cloud that only the infrastructure code or the settings show is a cloud of the project too.
                resources::add_providers(&mut found, &needed);
                (found, needed)
            })
            .await?;
            let providers: Vec<Value> = found
                .iter()
                .map(|p| {
                    let mut v = plan::cloud_json(p);
                    if let (Value::Object(o), Some(e)) = (&mut v, emulators::find(p.provider)) {
                        o.insert("emulator".to_owned(), emulator_json(e));
                    }
                    v
                })
                .collect();
            Ok(json!({ "providers": providers, "resources": needed }))
        }
    });

    let st = run.clone();
    r.add("cloud.files", move |ctx: Ctx, a: CloudFilesArgs| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            if a.providers.is_empty() || a.providers.len() > 4 {
                return Err(EngineError::invalid("Choose 1 to 4 clouds: aws, azure, gcp or oci."));
            }
            let mut chosen: Vec<&'static Emulator> = Vec::new();
            for name in &a.providers {
                let Some(e) = emulators::find(name) else {
                    return Err(EngineError::invalid("A cloud is aws, azure, gcp or oci."));
                };
                if !chosen.contains(&e) {
                    chosen.push(e);
                }
            }
            // The same order each time: aws, azure, gcp, oci.
            chosen.sort_by_key(|e| EMULATORS.iter().position(|x| x == *e));
            let heavy = a.heavy.unwrap_or(false);
            let engine = run.engine_kind().unwrap_or("docker");
            let root = repo.root.clone();
            blocking(move || {
                let tree = Tree::new(&root);
                let stacks = stack::detect(&tree);
                let run_line = stack::primary(&stacks).and_then(|s| s.step(Role::Run).map(|r| RunLine { folder: s.folder.clone(), command: r.command.clone() }));
                let needed = resources::predict(&tree, &sdks::detect_clouds(&tree));
                let out = files::cloud_files(&chosen, heavy, engine, run_line.as_ref(), &needed);
                let ignored = is_ignored(&root, ".env.local");
                json!({
                    "files": proposed_json(&tree, out),
                    "providers": chosen.iter().map(|e| emulator_json(e)).collect::<Vec<_>>(),
                    "heavy": heavy,
                    "gitignore": {
                        "file": ".gitignore",
                        "line": ".env.local",
                        "needed": !ignored,
                        "why": if ignored { "Git already ignores .env.local." } else { "Add .env.local to .gitignore, so these settings never reach git." },
                    },
                })
            })
            .await
        }
    });

    // The resources come from the files of the repo again, never from the screens: the names that
    // a request carries are the ones that `resources::predict` checked.
    let st = run.clone();
    r.add("cloud.make", move |ctx: Ctx, a: CloudMakeArgs| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let Some(e) = emulators::find(&a.provider) else {
                return Err(EngineError::invalid("A cloud is aws, azure, gcp or oci."));
            };
            let root = repo.root.clone();
            let (needed, project) = blocking(move || {
                let tree = Tree::new(&root);
                (resources::predict(&tree, &sdks::detect_clouds(&tree)), resources::project_of(&tree))
            })
            .await?;
            let todo: Vec<resources::Resource> = needed.into_iter().filter(|r| r.provider == e.provider && r.make).collect();
            let made = if todo.is_empty() { Vec::new() } else { resources::make_all(e, &todo, &project).await? };
            let count = |state: &str| made.iter().filter(|m| m.state == state).count();
            Ok(json!({
                "provider": e.provider, "project": project, "results": made,
                "made": count("made"), "there": count("there"), "failed": count("failed"),
            }))
        }
    });

    let st = run.clone();
    r.add("cloud.status", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let info = run.engine.info().await;
            let rows = if info.version.is_some() { repo_containers(&run, &repo).await? } else { Vec::new() };
            let providers: Vec<Value> = EMULATORS
                .iter()
                .map(|e| {
                    let c = rows.iter().find(|c| e.is_image(&c.image) && c.state == "running").or_else(|| rows.iter().find(|c| e.is_image(&c.image)));
                    let mut v = emulator_json(e);
                    if let Value::Object(o) = &mut v {
                        o.insert("running".to_owned(), json!(c.is_some_and(|c| c.state == "running")));
                        o.insert("state".to_owned(), c.map_or(Value::Null, |c| json!(c.state)));
                        o.insert("status".to_owned(), c.map_or(Value::Null, |c| json!(c.status)));
                        o.insert("container".to_owned(), c.map_or(Value::Null, |c| json!({ "id": c.id, "name": c.name })));
                    }
                    v
                })
                .collect();
            Ok(json!({ "engine": info, "providers": providers }))
        }
    });

    let st = run.clone();
    r.add("ship.files", move |ctx: Ctx, a: RepoArg| {
        let run = st.clone();
        async move {
            let repo = run.repo(&ctx.core, &a.repo_id)?;
            let engine = run.engine_kind().unwrap_or("docker");
            blocking(move || {
                let tree = Tree::new(&repo.root);
                let stacks = stack::detect(&tree);
                let primary = stack::primary(&stacks);
                let bin = primary.filter(|s| s.rule.family == "rust").and_then(|s| rust_bin(&tree, &s.folder));
                let ports: Vec<u16> = sdks::detect_clouds(&tree).iter().filter_map(|c| emulators::find(c.provider)).map(|e| e.port).collect();
                let input = ShipInput {
                    app: &ship::image_name(&repo.name),
                    stack: primary,
                    bin_name: bin.as_deref(),
                    compose_local: tree.is_file("compose.local.yml"),
                    ports: &ports,
                    has_dockerfile: ["Dockerfile", "dockerfile", "Containerfile"].iter().any(|f| tree.is_file(f)),
                    has_dockerignore: tree.is_file(".dockerignore"),
                    engine,
                };
                let out = ship::ship_files(&input);
                json!({ "files": proposed_json(&tree, out), "app": input.app, "port": ship::default_port(primary) })
            })
            .await
        }
    });

}

/// The container of a repo that an id or a name names: its full id, a prefix of at least four
/// characters that only one container has, or its name.
async fn container_of_repo(all: &[ContainerRow], repo: &Repo, id: &str) -> Result<Option<ContainerRow>> {
    let candidates: Vec<ContainerRow> = all
        .iter()
        .filter(|c| c.id == id || c.name == id || (id.len() >= 4 && c.id.starts_with(id)))
        .cloned()
        .collect();
    let [one] = candidates.as_slice() else { return Ok(None) };
    let one = one.clone();
    let root = repo.root.clone();
    blocking(move || one.working_dir.as_deref().is_some_and(|w| real(w).starts_with(&root)).then_some(one)).await
}
