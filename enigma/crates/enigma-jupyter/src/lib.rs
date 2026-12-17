//! Notebooks for Enigma: Jupyter kernels of the computer, over their own wire protocol.
//!
//! The calls are those of Rumi: `jupyter.specs`, `jupyter.list`, `jupyter.start`, `jupyter.attach`,
//! `jupyter.detach`, `jupyter.execute`, `jupyter.input`, `jupyter.interrupt`, `jupyter.restart`,
//! `jupyter.stop`, `jupyter.complete`, `jupyter.inspect`, `jupyter.is-complete`, `jupyter.variables`
//! and `jupyter.variable`, with the same arguments and results.
//!
//! - A kernel runs your code in the folder of a project, so each call that reaches a kernel needs the
//!   consent "shell". `jupyter.specs` only reads, and `jupyter.list` shows what runs.
//! - The kernel starts from a kernel spec of this computer (the folders of Jupyter, the Python installs
//!   on the PATH, and the virtual environments of the project). The screens send the id of a spec, never a command.
//! - Enigma talks to the kernel with its own ZMTP client (`zmtp`) and the Jupyter protocol (`wire`,
//!   `client`). The five ports are on 127.0.0.1, the connection file has the mode 0600 and a new
//!   HMAC key each time, and a message with a wrong signature is dropped.
//! - Events: `jupyter.started`, `jupyter.state`, `jupyter.stopped` go to all connections.
//!   `jupyter.output` is `{ id, seq, output, conns }`: the output of a session, with the ids of the
//!   connections that started or attached it in `conns`. The host sends it only to them, and the screens
//!   ignore the field (as for `term.data`). Code and output are never in a log.
//! - A kernel stops when the project loses the consent "shell", when the project leaves the list, and
//!   when the engine ends.

mod client;
mod manager;
pub mod specs;
mod variables;
mod wire;
mod zmtp;

#[cfg(test)]
mod fake;
#[cfg(test)]
mod testkit;
#[cfg(test)]
mod tests;

use enigma_core::repos::valid_id;
use enigma_core::{Core, Ctx, EngineError, Registry, Result, Scope};
use manager::{Mgr, valid_session_id};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

pub use manager::{Info, MAX_PER_REPO, MAX_RUNNING, Masker, Options, State, strip_ansi};
pub use specs::{KernelSpec, SpecEnv};
pub use variables::VARIABLES_HELPER;

/// The handle of the module that `register` gives back.
pub struct Jupyter {
    mgr: Arc<Mgr>,
}

impl Jupyter {
    /// Hide secrets (for example the values of a vault) in the text of the output of a kernel.
    /// A secret that comes in two chunks of a stream is not found: the masker sees one chunk at a time.
    pub fn set_masker(&self, masker: Arc<dyn Masker>) {
        self.mgr.set_masker(masker);
    }

    /// The kernels of a project (or of every project), as `jupyter.list` gives them.
    pub fn list(&self, repo_id: Option<&str>) -> Vec<Info> {
        self.mgr.list(repo_id)
    }

    /// Stop every kernel, and let no new one start. The kernels also stop when the module is dropped.
    pub async fn close_all(&self) {
        self.mgr.close_all().await;
    }
}

/// The largest code of a run, in UTF-16 units.
const MAX_CODE: usize = 1024 * 1024;
/// The largest answer to an input request, in UTF-16 units.
const MAX_INPUT: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArg {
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
    spec_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct IdArgs {
    repo_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ExecuteArgs {
    repo_id: String,
    id: String,
    code: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InputArgs {
    repo_id: String,
    id: String,
    value: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct PlaceArgs {
    repo_id: String,
    id: String,
    code: String,
    cursor: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VariablesArgs {
    repo_id: String,
    id: String,
    #[serde(default)]
    preview: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct VariableArgs {
    repo_id: String,
    id: String,
    name: String,
}

fn check_repo(id: &str) -> Result<()> {
    if valid_id(id) { Ok(()) } else { Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\".")) }
}

fn check_session(id: &str) -> Result<()> {
    if valid_session_id(id) { Ok(()) } else { Err(EngineError::invalid("A Jupyter session id looks like \"jk_ab12cd34ef\".")) }
}

fn check_code(code: &str) -> Result<()> {
    if manager::u16_len(code) <= MAX_CODE { Ok(()) } else { Err(EngineError::invalid("The code has at most 1048576 characters.")) }
}

/// The ids of a call that reaches a kernel: valid, and the project has the consent "shell".
fn shell(ctx: &Ctx, repo_id: &str, id: &str) -> Result<()> {
    check_repo(repo_id)?;
    check_session(id)?;
    ctx.core.require(repo_id, Scope::Shell)?;
    Ok(())
}

fn place(a: &PlaceArgs) -> Result<usize> {
    check_code(&a.code)?;
    let cursor = usize::try_from(a.cursor).unwrap_or(usize::MAX);
    Ok(cursor.min(manager::u16_len(&a.code)))
}

// ---- The results of the Variable Explorer: the form that the screens read, and no more -----------------

#[derive(Deserialize, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Preview {
    Nums { values: Vec<f64> },
    Table { columns: Vec<String>, rows: Vec<Vec<String>> },
    Text { text: String },
}

impl Preview {
    fn within_limits(&self) -> bool {
        match self {
            Preview::Nums { values } => values.len() <= 60,
            Preview::Table { columns, rows } => columns.len() <= 4 && rows.len() <= 2 && rows.iter().all(|r| r.len() <= 4),
            Preview::Text { text } => manager::u16_len(text) <= 200,
        }
    }
}

#[derive(Deserialize, Serialize)]
struct VarRow {
    name: String,
    #[serde(rename = "type")]
    type_name: String,
    module: String,
    size: String,
    value: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    preview: Option<Value>,
}

/// The rows of the listing. A preview that is not in its form is left out; a row that is not a row is an error.
fn clean_rows(v: Value) -> Result<Vec<VarRow>> {
    let Value::Array(rows) = v else { return Ok(Vec::new()) };
    rows.into_iter()
        .map(|row| {
            let mut row: VarRow = serde_json::from_value(row).map_err(|_| EngineError::internal("Moss could not read the variables."))?;
            row.preview = row
                .preview
                .take()
                .and_then(|p| serde_json::from_value::<Preview>(p).ok())
                .filter(Preview::within_limits)
                .and_then(|p| serde_json::to_value(p).ok());
            Ok(row)
        })
        .collect()
}

#[derive(Deserialize, Serialize)]
struct VarDetail {
    name: String,
    #[serde(default, rename = "type", skip_serializing_if = "Option::is_none")]
    type_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    module: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    size: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    missing: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    columns: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    index: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    rows: Option<Vec<Vec<Value>>>,
}

fn clean_detail(v: Value) -> Result<VarDetail> {
    let bad = || EngineError::internal("Moss could not read the variable.");
    let d: VarDetail = serde_json::from_value(v).map_err(|_| bad())?;
    let scalar = |c: &Value| matches!(c, Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Null);
    if d.kind.as_deref().is_some_and(|k| k != "table" && k != "text") || d.rows.iter().flatten().flatten().any(|c| !scalar(c)) {
        return Err(bad());
    }
    Ok(d)
}

// ---- The calls -----------------------------------------------------------------------------------------

/// Register the calls of this module. The kernels stop when a project loses its consent or leaves the list,
/// and when the handle that this gives back (and the engine) is dropped.
pub fn register(r: &mut Registry, core: &Arc<Core>) -> Arc<Jupyter> {
    register_with(r, core, Options::default())
}

pub fn register_with(r: &mut Registry, core: &Arc<Core>, options: Options) -> Arc<Jupyter> {
    let mgr = Mgr::new(core, options);

    let m = mgr.clone();
    core.on_repo_closed(move |repo_id, scope| match scope {
        None => {
            m.kill_repo(repo_id, "the repo is not mounted now");
        }
        Some(Scope::Shell) => {
            m.kill_repo(repo_id, "consent");
        }
        Some(Scope::Write) => {}
    });
    // A connection that ends shows no session any more. The kernels go on.
    let m = mgr.clone();
    core.on_disconnect(move |conn| m.disconnected(conn));

    let m = mgr.clone();
    r.add("jupyter.specs", move |ctx: Ctx, a: RepoArg| {
        let m = m.clone();
        async move {
            check_repo(&a.repo_id)?;
            let repo = ctx.core.repos.get(&a.repo_id)?;
            let specs: Vec<Value> = m
                .specs(&repo.root)
                .await
                .iter()
                .map(|s| {
                    json!({
                        "id": s.id,
                        "displayName": s.display_name,
                        "language": s.language,
                        "source": s.source.as_str(),
                        "program": s.program,
                    })
                })
                .collect();
            Ok(json!({ "specs": specs }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.list", move |_ctx: Ctx, a: ListArgs| {
        let m = m.clone();
        async move {
            if let Some(id) = &a.repo_id {
                check_repo(id)?;
            }
            Ok(json!({ "sessions": m.list(a.repo_id.as_deref()) }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.start", move |ctx: Ctx, a: StartArgs| {
        let m = m.clone();
        async move {
            check_repo(&a.repo_id)?;
            if a.spec_id.is_empty() || manager::u16_len(&a.spec_id) > 200 {
                return Err(EngineError::invalid("A kernel id has 1 to 200 characters."));
            }
            let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
            let info = m.start(repo, &a.spec_id, ctx.conn.id).await?;
            Ok(json!({ "session": info }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.attach", move |ctx: Ctx, a: IdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id, &a.id)?;
            m.attach(&a.id, &a.repo_id, ctx.conn.id)
        }
    });

    let m = mgr.clone();
    r.add("jupyter.detach", move |ctx: Ctx, a: IdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id, &a.id)?;
            Ok(json!({ "detached": m.detach(&a.id, &a.repo_id, ctx.conn.id)? }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.execute", move |ctx: Ctx, a: ExecuteArgs| {
        let m = m.clone();
        async move {
            check_code(&a.code)?;
            shell(&ctx, &a.repo_id, &a.id)?;
            Ok(json!({ "msgId": m.execute(&a.id, &a.repo_id, &a.code)? }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.input", move |ctx: Ctx, a: InputArgs| {
        let m = m.clone();
        async move {
            if manager::u16_len(&a.value) > MAX_INPUT {
                return Err(EngineError::invalid("An answer has at most 65536 characters."));
            }
            shell(&ctx, &a.repo_id, &a.id)?;
            m.input(&a.id, &a.repo_id, &a.value)?;
            Ok(json!({ "ok": true }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.interrupt", move |ctx: Ctx, a: IdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id, &a.id)?;
            m.interrupt(&a.id, &a.repo_id).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.restart", move |ctx: Ctx, a: IdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id, &a.id)?;
            Ok(json!({ "session": m.restart(&a.id, &a.repo_id).await? }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.stop", move |ctx: Ctx, a: IdArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id, &a.id)?;
            Ok(json!({ "stopped": m.stop(&a.id, &a.repo_id).await? }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.complete", move |ctx: Ctx, a: PlaceArgs| {
        let m = m.clone();
        async move {
            let cursor = place(&a)?;
            shell(&ctx, &a.repo_id, &a.id)?;
            m.complete(&a.id, &a.repo_id, &a.code, cursor).await
        }
    });

    let m = mgr.clone();
    r.add("jupyter.inspect", move |ctx: Ctx, a: PlaceArgs| {
        let m = m.clone();
        async move {
            let cursor = place(&a)?;
            shell(&ctx, &a.repo_id, &a.id)?;
            m.inspect(&a.id, &a.repo_id, &a.code, cursor).await
        }
    });

    let m = mgr.clone();
    r.add("jupyter.is-complete", move |ctx: Ctx, a: ExecuteArgs| {
        let m = m.clone();
        async move {
            check_code(&a.code)?;
            shell(&ctx, &a.repo_id, &a.id)?;
            m.is_complete(&a.id, &a.repo_id, &a.code).await
        }
    });

    let m = mgr.clone();
    r.add("jupyter.variables", move |ctx: Ctx, a: VariablesArgs| {
        let m = m.clone();
        async move {
            shell(&ctx, &a.repo_id, &a.id)?;
            let rows = m.variables(&a.id, &a.repo_id, a.preview == Some(true)).await?;
            Ok(json!({ "variables": clean_rows(rows)? }))
        }
    });

    let m = mgr.clone();
    r.add("jupyter.variable", move |ctx: Ctx, a: VariableArgs| {
        let m = m.clone();
        async move {
            if a.name.is_empty() || manager::u16_len(&a.name) > 200 {
                return Err(EngineError::invalid("A name has 1 to 200 characters."));
            }
            shell(&ctx, &a.repo_id, &a.id)?;
            let v = m.variable(&a.id, &a.repo_id, &a.name).await?;
            Ok(json!({ "variable": clean_detail(v)? }))
        }
    });

    Arc::new(Jupyter { mgr })
}
