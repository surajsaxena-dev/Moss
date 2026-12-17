//! Extensions for Enigma.
//!
//! Calls: `ext.search`, `ext.details`, `ext.icon` (the gallery, Open VSX); `ext.install`,
//! `ext.installFile`, `ext.installLink`, `ext.cancel`, `ext.remove`, `ext.enable`, `ext.list` (the
//! extensions on this computer); `ext.theme`, `ext.icons`, `ext.iconFiles`, `ext.grammar`,
//! `ext.snippets` (what they give to the screens).
//! Calls for the code of extensions: `ext.allowCode`, `ext.host.start`, `ext.host.stop`, `ext.host.tell`,
//! `ext.host.ask`, `ext.host.log`, `ext.settings` and `ext.set`.
//! Calls for the debuggers of extensions: `ext.debug.list` (the configurations of .vscode/launch.json) and
//! `ext.debug.start`. The run itself is one of `debug.*`.
//! Events: `ext.install` (the progress of an install), `ext.changed`, and `ext.host` (what the extensions
//! of a project say).
//!
//! - Enigma asks the gallery only when you use the store.
//! - An extension with code, or without a signature, installs only after a dialog.

pub mod data;
pub mod debug;
pub mod gallery;
pub mod host;
pub mod jsonc;
pub mod package;
pub mod shelf;

use crate::debug::{Debuggers, What};
use crate::gallery::Gallery;
use crate::host::{Hosts, Start};
use crate::shelf::{Shelf, summary};
use enigma_core::{Core, Ctx, EngineError, Registry, Repo, Result, Scope};
use enigma_debug::manager::DebugManager;
use enigma_debug::types::{ExceptionMode, SourceBreakpoint};
use enigma_lsp::{Downloader, Manager};
use serde::Deserialize;
use serde_json::{Map, Value, json};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

#[derive(Default)]
pub struct ExtOptions {
    /// A test has its own files in place of the network, and its own key of the signatures.
    pub download: Option<Downloader>,
    pub key: Option<(String, [u8; 32])>,
    /// The language servers of the engine: they know the programs of this computer and what Moss got.
    pub servers: Option<Arc<Manager>>,
    /// The Node.js for the extensions. None: Moss looks for one.
    pub node: Option<PathBuf>,
    /// The runs with a debugger. None: the extensions give none.
    pub runs: Option<Arc<DebugManager>>,
}

const SORTS: [&str; 4] = ["relevance", "downloadCount", "averageRating", "timestamp"];

/// Register the calls of this module.
pub fn register(r: &mut Registry, core: &Arc<Core>, options: ExtOptions) -> Arc<Shelf> {
    let gallery = Arc::new(Gallery {
        download: options.download.unwrap_or_else(enigma_lsp::install::network_downloader),
        keys: vec![options.key.unwrap_or_else(|| (gallery::KEY_ID.to_owned(), gallery::KEY))],
        tmp: core.data_dir.join("ext").join("tmp"),
        target: if cfg!(target_arch = "x86_64") { "darwin-x64" } else { "darwin-arm64" },
    });
    let shelf = Shelf::new(core, gallery.clone());
    let hosts = Hosts::new(core, shelf.clone(), options.servers, options.node);

    let g = gallery.clone();
    r.add("ext.search", move |_: Ctx, a: SearchArgs| {
        let g = g.clone();
        async move {
            let query = a.query.trim().to_owned();
            if query.len() > 200 || a.category.as_ref().is_some_and(|c| c.len() > 60) || a.offset > 10_000 {
                return Err(EngineError::invalid("ext.search: the question is too long."));
            }
            let sort = a.sort.as_deref().unwrap_or(if query.is_empty() { "downloadCount" } else { "relevance" });
            if !SORTS.contains(&sort) {
                return Err(EngineError::invalid("ext.search: sort is not one that Open VSX has."));
            }
            g.search(&query, a.category.as_deref(), sort, a.offset).await
        }
    });
    let g = gallery.clone();
    r.add("ext.details", move |_: Ctx, a: IdArg| {
        let g = g.clone();
        async move { g.details(&a.id).await }
    });
    let g = gallery;
    r.add("ext.icon", move |_: Ctx, a: UrlArg| {
        let g = g.clone();
        async move { Ok(json!({ "data": g.icon(&a.url).await? })) }
    });

    let s = shelf.clone();
    r.add("ext.install", move |_: Ctx, a: IdArg| {
        let s = s.clone();
        async move { Ok(summary(&s.install(&a.id).await?)) }
    });
    let s = shelf.clone();
    r.add("ext.installFile", move |ctx: Ctx, _: Empty| {
        let s = s.clone();
        async move {
            let Some(file) = ctx.core.host.choose_file("Choose an extension (a .vsix file).".into(), Some("vsix")).await else {
                return Ok(Value::Null);
            };
            Ok(summary(&s.install_file(file).await?))
        }
    });
    let s = shelf.clone();
    r.add("ext.installLink", move |_: Ctx, a: UrlArg| {
        let s = s.clone();
        async move { Ok(summary(&s.install_link(a.url.trim()).await?)) }
    });
    let s = shelf.clone();
    r.add("ext.cancel", move |_: Ctx, a: IdArg| {
        let s = s.clone();
        async move { Ok(json!({ "ok": s.cancel(&a.id) })) }
    });
    let s = shelf.clone();
    r.add("ext.remove", move |_: Ctx, a: IdArg| {
        let s = s.clone();
        async move { Ok(json!({ "removed": s.remove(&a.id).await? })) }
    });
    let s = shelf.clone();
    r.add("ext.enable", move |_: Ctx, a: EnableArgs| {
        let s = s.clone();
        async move { Ok(summary(&s.enable(&a.id, a.on)?)) }
    });

    let s = shelf.clone();
    r.add("ext.list", move |_: Ctx, _: Empty| {
        let s = s.clone();
        blocking(move || Ok(json!({ "extensions": s.list().iter().map(summary).collect::<Vec<_>>() })))
    });
    let s = shelf.clone();
    r.add("ext.theme", move |_: Ctx, a: PartArgs| {
        let s = s.clone();
        blocking(move || data::theme(&s.get(&a.id)?, &a.part))
    });
    let s = shelf.clone();
    r.add("ext.icons", move |_: Ctx, a: PartArgs| {
        let s = s.clone();
        blocking(move || data::icons(&s.get(&a.id)?, &a.part))
    });
    let s = shelf.clone();
    r.add("ext.iconFiles", move |_: Ctx, a: FilesArgs| {
        let s = s.clone();
        blocking(move || data::icon_files(&s.get(&a.id)?, &a.paths))
    });
    let s = shelf.clone();
    r.add("ext.grammar", move |_: Ctx, a: PartArgs| {
        let s = s.clone();
        blocking(move || data::grammar(&s.get(&a.id)?, &a.part))
    });
    let s = shelf.clone();
    r.add("ext.snippets", move |_: Ctx, _: Empty| {
        let s = s.clone();
        blocking(move || Ok(data::snippets(&s.list())))
    });

    // ---- The code of extensions ----
    let s = shelf.clone();
    r.add("ext.allowCode", move |_: Ctx, a: IdArg| {
        let s = s.clone();
        async move { Ok(summary(&s.allow_code(&a.id).await?)) }
    });
    let h = hosts.clone();
    r.add("ext.host.start", move |ctx: Ctx, a: StartArgs| {
        let h = h.clone();
        async move {
            let repo = repo_of(&ctx, &a.repo_id)?;
            h.start(&repo, Start { theme: if a.theme == "light" { "light" } else { "dark" }.into(), colors: a.colors, settings: a.settings }).await
        }
    });
    let h = hosts.clone();
    r.add("ext.host.stop", move |ctx: Ctx, a: RepoArg| {
        let h = h.clone();
        async move { Ok(json!({ "ok": h.stop(&repo_of(&ctx, &a.repo_id)?.id) })) }
    });
    let h = hosts.clone();
    r.add("ext.host.tell", move |ctx: Ctx, a: SayArgs| {
        let h = h.clone();
        async move {
            h.tell(&repo_of(&ctx, &a.repo_id)?, &a.method, a.params)?;
            Ok(json!({ "ok": true }))
        }
    });
    let h = hosts.clone();
    r.add("ext.host.ask", move |ctx: Ctx, a: SayArgs| {
        let h = h.clone();
        async move { Ok(json!({ "result": h.ask(&repo_of(&ctx, &a.repo_id)?, &a.method, a.params).await? })) }
    });
    let h = hosts.clone();
    r.add("ext.host.log", move |ctx: Ctx, a: LogArgs| {
        let h = h.clone();
        async move { Ok(h.log(&repo_of(&ctx, &a.repo_id)?.id, &a.id)) }
    });
    let (h, s) = (hosts.clone(), shelf.clone());
    r.add("ext.settings", move |_: Ctx, a: IdArg| {
        let (h, s) = (h.clone(), s.clone());
        blocking(move || data::settings(&s.get(&a.id)?, &h.settings()))
    });
    if let Some(runs) = options.runs {
        let d = Debuggers::new(core, shelf.clone(), hosts.clone(), runs);
        let gone = d.clone();
        core.on_repo_closed(move |repo, scope| {
            if scope.is_none() {
                gone.forget(repo);
            }
        });
        let all = d.clone();
        r.add("ext.debug.list", move |ctx: Ctx, a: RepoArg| {
            let d = all.clone();
            async move {
                let repo = repo_of(&ctx, &a.repo_id)?;
                blocking(move || Ok(d.list(&repo))).await
            }
        });
        r.add("ext.debug.start", move |ctx: Ctx, a: DebugArgs| {
            let d = d.clone();
            async move {
                repo_of(&ctx, &a.repo_id)?;
                let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
                let breakpoints = enigma_debug::checked_breakpoints(a.breakpoints)?;
                let what = match a.wanted {
                    Some(key) => What::Wanted { key, name: a.name, debugger: a.debugger.unwrap_or_default() },
                    None => What::Name(a.name),
                };
                let info = d.start(repo, ctx.conn.id, what, breakpoints, a.exceptions.unwrap_or(ExceptionMode::Uncaught)).await?;
                Ok(json!({ "session": info }))
            }
        });
    }
    let h = hosts;
    r.add("ext.set", move |_: Ctx, a: SetArgs| {
        let h = h.clone();
        async move {
            h.set(&a.key, a.value)?;
            Ok(json!({ "ok": true }))
        }
    });
    shelf
}

fn repo_of(ctx: &Ctx, id: &str) -> Result<Repo> {
    if !enigma_core::repos::valid_id(id) {
        return Err(EngineError::invalid("repoId is wrong."));
    }
    ctx.core.repos.get(id)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArg {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartArgs {
    repo_id: String,
    theme: String,
    #[serde(default)]
    colors: Value,
    #[serde(default)]
    settings: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SayArgs {
    repo_id: String,
    method: String,
    #[serde(default)]
    params: Value,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LogArgs {
    repo_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct DebugArgs {
    repo_id: String,
    /// The name of a configuration of launch.json, or of the one that an extension wants.
    name: String,
    /// What an extension wants to start: the key that it gave.
    #[serde(default)]
    wanted: Option<String>,
    #[serde(default)]
    debugger: Option<String>,
    #[serde(default)]
    breakpoints: HashMap<String, Vec<SourceBreakpoint>>,
    #[serde(default)]
    exceptions: Option<ExceptionMode>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SetArgs {
    key: String,
    #[serde(default)]
    value: Value,
}

/// Work with files, away from the threads of the runtime.
async fn blocking(work: impl FnOnce() -> Result<Value> + Send + 'static) -> Result<Value> {
    tokio::task::spawn_blocking(work).await.map_err(|_| EngineError::internal("The work stopped."))?
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchArgs {
    query: String,
    category: Option<String>,
    sort: Option<String>,
    #[serde(default)]
    offset: u64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArg {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UrlArg {
    url: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EnableArgs {
    id: String,
    on: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PartArgs {
    id: String,
    part: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct FilesArgs {
    id: String,
    paths: Vec<String>,
}
