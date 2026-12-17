//! Debugging for Enigma: debug adapters for Node, Python, Go and Java, profiles, and test runs.
//!
//! The calls are those of Rumi, with the same arguments and results:
//!
//! - The debugger: `debug.start`, `debug.stop`, `debug.attach`, `debug.detach`, `debug.targets`,
//!   `debug.list`, `debug.forget`, `debug.breakpoints`, `debug.exceptions`, `debug.control`,
//!   `debug.threads`, `debug.stack`, `debug.scopes`, `debug.variables`, `debug.evaluate`,
//!   `debug.input`, `debug.deadlocks`, `debug.metrics`.
//! - The profiles: `debug.profile` and `debug.profile.diff`.
//! - The test runs: `dev.tests`, `dev.tests.run`, `dev.tests.list`, `dev.tests.attach`,
//!   `dev.tests.detach`, `dev.tests.stop`, `dev.tests.forget`.
//!
//! The events:
//!
//! - `debug.event` is `{ id, seq, event, conns }`: one event of a run (its state, its output, a
//!   pause...). It goes only to the connections that started or attached the run. The field
//!   `conns` lists the ids of these connections: the host of Enigma sends the event only to them,
//!   and the screens ignore the field. `debug.state` goes to all connections.
//! - `dev.tests.event` is `{ id, seq, event, conns }` for the test runs, in the same way, and
//!   `dev.tests.state` goes to all connections.
//!
//! Rules:
//!
//! - Every run starts code of the project, so it needs the consent "shell". Losing "shell", or
//!   the project leaving the list, stops the runs of the project.
//! - Adapters listen only on 127.0.0.1 or on pipes.
//! - The screens name a file, a class or a test, never a command. Enigma builds the command from
//!   fixed parts.
//! - Values, output and failure texts get the masks of the secrets of the vault (`MaskSource`).

mod adapter;
mod dap;
mod dapadapter;
mod go;
mod java;
mod javabuild;
mod javasrc;
mod jdwp;
mod jexpr;
mod junit;
pub mod manager;
pub mod mask;
mod node;
pub mod profile;
pub mod proc;
mod python;
pub mod repofiles;
mod runners;
mod targets;
mod testruns;
pub mod types;
mod util;
mod ws;
mod xml;

use enigma_core::{Core, Ctx, EngineError, Registry, Result, Scope};
use manager::{DebugManager, StartOptions, valid_run_id};
use serde::Deserialize;
use serde_json::json;
use std::collections::HashMap;
use std::sync::Arc;
use testruns::{TestRuns, valid_test_id};
use types::{ExceptionMode, Language, Mode, SourceBreakpoint};

pub use mask::{FnMasks, MaskSource, Masker, NoMasks, SecretMasker, StaticMasks};

/// The handle that the host keeps: the hook for the masks, and the end of all runs.
pub struct Debugger {
    pub debug: Arc<DebugManager>,
    pub tests: Arc<TestRuns>,
}

impl Debugger {
    /// The hook for the masks of secrets (the vault). Runs that start later use it.
    pub fn set_masks(&self, source: Arc<dyn MaskSource>) {
        self.debug.set_masks(source.clone());
        self.tests.set_masks(source);
    }

    /// Stop every run (Enigma ends).
    pub async fn shutdown(&self) {
        self.debug.shutdown().await;
        self.tests.shutdown().await;
    }
}

fn check_repo(repo_id: &str) -> Result<()> {
    if enigma_core::repos::valid_id(repo_id) { Ok(()) } else { Err(EngineError::invalid("This is not the id of a project.")) }
}

fn check_run(id: &str) -> Result<()> {
    if valid_run_id(id) { Ok(()) } else { Err(EngineError::invalid("This is not the id of a run.")) }
}

fn check_test_run(id: &str) -> Result<()> {
    if valid_test_id(id) { Ok(()) } else { Err(EngineError::invalid("This is not the id of a test run.")) }
}

fn check_path(path: &str) -> Result<()> {
    if path.is_empty() || path.len() > 1024 {
        return Err(EngineError::invalid("Give the path of a file in the project."));
    }
    Ok(())
}

fn check_breakpoints(list: &[SourceBreakpoint]) -> Result<()> {
    if list.len() > 500 {
        return Err(EngineError::invalid("A file can have 500 breakpoints at most."));
    }
    for b in list {
        if b.line < 1 || b.line > 10_000_000 {
            return Err(EngineError::invalid("A breakpoint needs a line from 1 to 10,000,000."));
        }
        for t in [&b.condition, &b.log_message].into_iter().flatten() {
            if t.chars().count() > 2000 {
                return Err(EngineError::invalid("A condition or a log message has 2,000 characters at most."));
            }
        }
    }
    Ok(())
}

/// The breakpoints that a screen sends for a start, by the path of their file.
pub fn checked_breakpoints(all: HashMap<String, Vec<SourceBreakpoint>>) -> Result<HashMap<String, Vec<SourceBreakpoint>>> {
    for (path, list) in &all {
        check_path(path)?;
        check_breakpoints(list)?;
    }
    Ok(all)
}

/// The consent "shell" of the project, and the form of the ids.
fn shell(ctx: &Ctx, repo_id: &str) -> Result<()> {
    check_repo(repo_id)?;
    ctx.core.require(repo_id, Scope::Shell).map(|_| ())
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArgs {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListArgs {
    #[serde(default)]
    repo_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartArgs {
    repo_id: String,
    language: Language,
    mode: Mode,
    program: String,
    #[serde(default)]
    module: Option<bool>,
    #[serde(default)]
    project: Option<String>,
    #[serde(default)]
    stop_on_entry: Option<bool>,
    #[serde(default)]
    watch: Option<bool>,
    #[serde(default)]
    breakpoints: Option<HashMap<String, Vec<SourceBreakpoint>>>,
    #[serde(default)]
    exceptions: Option<ExceptionMode>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ByIdArgs {
    repo_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ControlArgs {
    repo_id: String,
    id: String,
    action: String,
    #[serde(default)]
    thread_id: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BreakpointsArgs {
    repo_id: String,
    id: String,
    path: String,
    breakpoints: Vec<SourceBreakpoint>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ExceptionsArgs {
    repo_id: String,
    id: String,
    mode: ExceptionMode,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StackArgs {
    repo_id: String,
    id: String,
    thread_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ScopesArgs {
    repo_id: String,
    id: String,
    frame_id: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VariablesArgs {
    repo_id: String,
    id: String,
    #[serde(rename = "ref")]
    reference: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct EvaluateArgs {
    repo_id: String,
    id: String,
    #[serde(default)]
    frame_id: Option<i64>,
    expression: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InputArgs {
    repo_id: String,
    id: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DiffArgs {
    repo_id: String,
    a: String,
    b: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TestRunArgs {
    repo_id: String,
    runner: String,
    dir: String,
    tests: TestSelection,
}

#[derive(Deserialize)]
#[serde(untagged)]
enum TestSelection {
    All(String),
    Files(Vec<String>),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TestByIdArgs {
    repo_id: String,
    id: String,
}

/// Register the calls of this module. Gives the handle that the host keeps for the hook of the
/// masks (`Debugger::set_masks`) and for the end of all runs (`Debugger::shutdown`).
pub fn register(r: &mut Registry, core: &Arc<Core>) -> Arc<Debugger> {
    let debug = DebugManager::new(core.clone());
    let tests = TestRuns::new(core.clone());
    let handle = Arc::new(Debugger { debug: debug.clone(), tests: tests.clone() });

    // The runs of a project stop when it loses its consent "shell", or leaves the list.
    let (d, t) = (debug.clone(), tests.clone());
    core.on_repo_closed(move |repo_id, scope| match scope {
        None => {
            d.kill_repo(repo_id, "the project is not open now");
            t.kill_repo(repo_id, "the project is not open now");
        }
        Some(Scope::Shell) => {
            d.kill_repo(repo_id, "the project has no consent for terminals now");
            t.kill_repo(repo_id, "the project has no consent for terminals now");
        }
        Some(Scope::Write) => {}
    });
    // A connection that ends shows no run any more. The runs go on.
    let (d, t) = (debug.clone(), tests.clone());
    core.on_disconnect(move |conn| {
        d.disconnected(conn);
        t.disconnected(conn);
    });

    // ---- The debugger ----------------------------------------------------------------------

    r.add("debug.targets", |ctx: Ctx, a: RepoArgs| async move {
        check_repo(&a.repo_id)?;
        let repo = ctx.core.repos.get(&a.repo_id)?;
        let home = ctx.core.home.clone();
        tokio::task::spawn_blocking(move || targets::targets_result(&repo.root, &home))
            .await
            .map_err(|_| EngineError::internal("The search for programs stopped."))
    });

    let m = debug.clone();
    r.add("debug.start", move |ctx: Ctx, a: StartArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_path(&a.program)?;
            if let Some(p) = &a.project
                && p.len() > 1024 {
                    return Err(EngineError::invalid("The folder of the build is too long."));
                }
            let breakpoints = checked_breakpoints(a.breakpoints.unwrap_or_default())?;
            let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
            let info = m
                .start(
                    StartOptions {
                        repo,
                        conn: ctx.conn.id,
                        language: a.language,
                        mode: a.mode,
                        program: a.program,
                        module: a.module == Some(true),
                        project: a.project,
                        stop_on_entry: a.stop_on_entry == Some(true),
                        watch: a.watch == Some(true),
                        breakpoints,
                        exceptions: a.exceptions.unwrap_or(ExceptionMode::Uncaught),
                    },
                    None,
                )
                .await?;
            Ok(json!({ "session": info }))
        }
    });

    let m = debug.clone();
    r.add("debug.list", move |_ctx: Ctx, a: ListArgs| {
        let m = m.clone();
        async move {
            if let Some(id) = &a.repo_id {
                check_repo(id)?;
            }
            Ok(json!({ "sessions": m.list(a.repo_id.as_deref()) }))
        }
    });

    let m = debug.clone();
    r.add("debug.attach", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            m.attach(&a.id, &a.repo_id, ctx.conn.id)
        }
    });

    let m = debug.clone();
    r.add("debug.detach", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "detached": m.detach(&a.id, &a.repo_id, ctx.conn.id)? }))
        }
    });

    let m = debug.clone();
    r.add("debug.control", move |ctx: Ctx, a: ControlArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            if !["continue", "next", "stepIn", "stepOut", "pause"].contains(&a.action.as_str()) {
                return Err(EngineError::invalid("The action is continue, next, stepIn, stepOut or pause."));
            }
            m.control(&a.id, &a.repo_id, &a.action, a.thread_id).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let m = debug.clone();
    r.add("debug.breakpoints", move |ctx: Ctx, a: BreakpointsArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            check_path(&a.path)?;
            check_breakpoints(&a.breakpoints)?;
            let list = m.breakpoints(&a.id, &a.repo_id, &a.path, a.breakpoints).await?;
            Ok(json!({ "breakpoints": list }))
        }
    });

    let m = debug.clone();
    r.add("debug.exceptions", move |ctx: Ctx, a: ExceptionsArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            m.exceptions(&a.id, &a.repo_id, a.mode).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let m = debug.clone();
    r.add("debug.threads", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "threads": m.threads(&a.id, &a.repo_id).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.stack", move |ctx: Ctx, a: StackArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "frames": m.stack(&a.id, &a.repo_id, a.thread_id).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.scopes", move |ctx: Ctx, a: ScopesArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "scopes": m.scopes(&a.id, &a.repo_id, a.frame_id).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.variables", move |ctx: Ctx, a: VariablesArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            if a.reference < 1 {
                return Err(EngineError::invalid("A ref is 1 or more."));
            }
            Ok(json!({ "variables": m.variables(&a.id, &a.repo_id, a.reference).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.evaluate", move |ctx: Ctx, a: EvaluateArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            if a.expression.is_empty() || a.expression.chars().count() > 2000 {
                return Err(EngineError::invalid("An expression has 1 to 2,000 characters."));
            }
            Ok(json!({ "variable": m.evaluate(&a.id, &a.repo_id, a.frame_id, &a.expression).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.input", move |ctx: Ctx, a: InputArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            if a.text.chars().count() > 100_000 {
                return Err(EngineError::invalid("The input has 100,000 characters at most."));
            }
            m.input(&a.id, &a.repo_id, &a.text).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let m = debug.clone();
    r.add("debug.deadlocks", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "deadlocks": m.deadlocks(&a.id, &a.repo_id).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.metrics", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "metrics": m.metrics(&a.id, &a.repo_id).await? }))
        }
    });

    let m = debug.clone();
    r.add("debug.profile", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            Ok(json!({ "profile": m.profile(&a.id, &a.repo_id)? }))
        }
    });

    let m = debug.clone();
    r.add("debug.profile.diff", move |ctx: Ctx, a: DiffArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.a)?;
            check_run(&a.b)?;
            Ok(json!({ "diff": m.profile_diff(&a.a, &a.b, &a.repo_id)? }))
        }
    });

    let m = debug.clone();
    r.add("debug.stop", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            m.stop(&a.id, &a.repo_id).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let m = debug.clone();
    r.add("debug.forget", move |ctx: Ctx, a: ByIdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_run(&a.id)?;
            m.forget(&a.id, &a.repo_id)?;
            Ok(json!({ "ok": true }))
        }
    });

    // ---- The test runs ----------------------------------------------------------------------

    let t = tests.clone();
    r.add("dev.tests", move |ctx: Ctx, a: RepoArgs| {
        let t = t.clone();
        async move {
            check_repo(&a.repo_id)?;
            let repo = ctx.core.repos.get(&a.repo_id)?;
            t.runners(&repo).await
        }
    });

    let t = tests.clone();
    r.add("dev.tests.run", move |ctx: Ctx, a: TestRunArgs| {
        let t = t.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
            let selection = match a.tests {
                TestSelection::All(s) if s == "all" => None,
                TestSelection::All(_) => return Err(EngineError::invalid("Give \"all\" or a list of test files.")),
                TestSelection::Files(f) => {
                    if f.is_empty() || f.len() > 2000 {
                        return Err(EngineError::invalid("Give 1 to 2,000 test files."));
                    }
                    for p in &f {
                        check_path(p)?;
                    }
                    Some(f)
                }
            };
            if a.dir.len() > 1024 {
                return Err(EngineError::invalid("The folder is too long."));
            }
            let run = t.start(repo, ctx.conn.id, &a.runner, &a.dir, selection).await?;
            Ok(json!({ "run": run }))
        }
    });

    let t = tests.clone();
    r.add("dev.tests.list", move |_ctx: Ctx, a: ListArgs| {
        let t = t.clone();
        async move {
            if let Some(id) = &a.repo_id {
                check_repo(id)?;
            }
            Ok(json!({ "runs": t.list(a.repo_id.as_deref()) }))
        }
    });

    let t = tests.clone();
    r.add("dev.tests.attach", move |ctx: Ctx, a: TestByIdArgs| {
        let t = t.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_test_run(&a.id)?;
            t.attach(&a.id, &a.repo_id, ctx.conn.id)
        }
    });

    let t = tests.clone();
    r.add("dev.tests.detach", move |ctx: Ctx, a: TestByIdArgs| {
        let t = t.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_test_run(&a.id)?;
            Ok(json!({ "detached": t.detach(&a.id, &a.repo_id, ctx.conn.id)? }))
        }
    });

    let t = tests.clone();
    r.add("dev.tests.stop", move |ctx: Ctx, a: TestByIdArgs| {
        let t = t.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_test_run(&a.id)?;
            t.stop(&a.id, &a.repo_id)?;
            Ok(json!({ "ok": true }))
        }
    });

    let t = tests.clone();
    r.add("dev.tests.forget", move |ctx: Ctx, a: TestByIdArgs| {
        let t = t.clone();
        async move {
            shell(&ctx, &a.repo_id)?;
            check_test_run(&a.id)?;
            t.forget(&a.id, &a.repo_id)?;
            Ok(json!({ "ok": true }))
        }
    });

    handle
}
