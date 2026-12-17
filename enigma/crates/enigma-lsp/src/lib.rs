//! Language servers for Enigma: the servers of the computer, with the paths of their answers in the project.
//!
//! Calls: `lsp.status`, `lsp.open`, `lsp.change`, `lsp.close`, `lsp.request`,
//! `lsp.install`, `lsp.uninstall` (and `lsp.installed`).
//! Events: `lsp.diagnostics`, `lsp.state` and `lsp.install` (the progress of an install).
//!
//! - A server starts only in a project that allows changes ("write"). A server
//!   that can run code of the project also needs "shell".
//! - The screens send paths of the project and positions. Enigma makes the file
//!   URLs, and changes each file URL of an answer to a path of the project.
//! - Only the requests in `LSP_METHODS` go to a server.
//! - `lsp.install` gets a server of the catalog after a dialog, and
//!   `lsp.uninstall` removes what Moss installed.

pub mod catalog;
pub mod discover;
pub mod install;
pub mod java;
pub mod languages;
pub mod manager;
pub mod npm;
pub mod rpc;
pub mod servers;
pub mod unpack;
pub mod uri;

pub use install::{DownloadOptions, Downloaded, Downloader, Hosts};
pub use manager::{Consents, LSP_METHODS, LspOptions, Manager, ServerInfo};
pub use servers::{ServerSpec, builtin_servers};

use enigma_core::repos::valid_id;
use enigma_core::{Confirm, Core, Ctx, EngineError, Registry, Repo, Result, Scope};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::sync::{Arc, Mutex, Weak};

/// The servers of one engine. The host stops them when it ends: `shutdown`.
#[derive(Clone)]
pub struct LspHandle {
    manager: Arc<Manager>,
}

impl LspHandle {
    pub fn manager(&self) -> &Arc<Manager> {
        &self.manager
    }

    /// Stop each server, and wait for its process to end (3 s at most).
    pub async fn shutdown(&self) {
        self.manager.close_all().await;
    }
}

static LIVE: Mutex<Vec<Weak<Manager>>> = Mutex::new(Vec::new());

/// Stop the servers of each engine of this process. The host calls it before it ends.
pub async fn shutdown_all() {
    let all: Vec<Arc<Manager>> = LIVE.lock().unwrap_or_else(|e| e.into_inner()).iter().filter_map(Weak::upgrade).collect();
    for m in all {
        m.close_all().await;
    }
}

/// Register the calls of this module.
pub fn register(r: &mut Registry, core: &Arc<Core>) {
    register_with(r, core, LspOptions::default());
}

/// Register the calls of this module, with the options that the host or a test gives.
pub fn register_with(r: &mut Registry, core: &Arc<Core>, options: LspOptions) -> LspHandle {
    let manager = Manager::new(core, options);
    {
        let mut live = LIVE.lock().unwrap_or_else(|e| e.into_inner());
        live.retain(|w| w.strong_count() > 0);
        live.push(Arc::downgrade(&manager));
    }
    {
        let m = manager.clone();
        core.on_repo_closed(move |repo_id, scope| match scope {
            // The project left the list, or its changes lost their consent: its servers stop.
            None | Some(Scope::Write) => {
                m.stop_repo(repo_id, false);
            }
            // The terminals lost their consent: the servers that can run code of the project sleep.
            Some(Scope::Shell) => {
                m.stop_repo(repo_id, true);
            }
        });
    }

    let m = manager.clone();
    r.add("lsp.status", move |ctx: Ctx, a: RepoArg| {
        let m = m.clone();
        async move {
            let repo = repo_of(&ctx, &a.repo_id)?;
            Ok(json!({ "languages": m.status(&repo).await? }))
        }
    });

    let m = manager.clone();
    r.add("lsp.open", move |ctx: Ctx, a: OpenArgs| {
        let m = m.clone();
        async move {
            let repo = repo_of(&ctx, &a.repo_id)?;
            check_path(&a.path)?;
            check_text(&a.text)?;
            manager::check_open_path(&repo, &a.path)?;
            m.open(&repo, &a.path, a.text, Consents::of(&repo)).await
        }
    });

    let m = manager.clone();
    r.add("lsp.change", move |ctx: Ctx, a: OpenArgs| {
        let m = m.clone();
        async move {
            let repo = repo_of(&ctx, &a.repo_id)?;
            check_path(&a.path)?;
            check_text(&a.text)?;
            Ok(json!({ "ok": m.change(&repo, &a.path, &a.text) }))
        }
    });

    let m = manager.clone();
    r.add("lsp.close", move |ctx: Ctx, a: CloseArgs| {
        let m = m.clone();
        async move {
            let repo = repo_of(&ctx, &a.repo_id)?;
            check_path(&a.path)?;
            Ok(json!({ "ok": m.close(&repo, &a.path) }))
        }
    });

    let m = manager.clone();
    r.add("lsp.request", move |ctx: Ctx, a: RequestArgs| {
        let m = m.clone();
        async move {
            let repo = repo_of(&ctx, &a.repo_id)?;
            check_path(&a.path)?;
            let Some(method) = LSP_METHODS.iter().find(|name| **name == a.method) else {
                return Err(EngineError::invalid("lsp.request: method is not one that Moss sends to a language server."));
            };
            a.params.check(method)?;
            let params = serde_json::to_value(&a.params).map_err(|e| EngineError::internal(e.to_string()))?;
            let result = m.request(&repo, &a.path, method, params, Consents::of(&repo)).await?;
            Ok(json!({ "result": result }))
        }
    });

    let m = manager.clone();
    r.add("lsp.install", move |ctx: Ctx, a: IdArg| {
        let m = m.clone();
        async move {
            check_recipe_id(&a.id)?;
            let recipe = m.recipe(&a.id).ok_or_else(|| EngineError::not_found("Moss has no server with this id."))?.clone();
            // The same version is here already: nothing to download, so no dialog.
            if m.installed_version(&recipe.id).as_deref() != Some(recipe.version.as_str()) {
                ctx.core.ask(install_dialog(&recipe, &m.target())).await?;
            }
            m.install(&a.id).await
        }
    });

    let m = manager.clone();
    r.add("lsp.uninstall", move |_ctx: Ctx, a: IdArg| {
        let m = m.clone();
        async move {
            check_recipe_id(&a.id)?;
            Ok(json!({ "removed": m.uninstall(&a.id) }))
        }
    });

    let m = manager.clone();
    r.add("lsp.installed", move |_ctx: Ctx, _a: Empty| {
        let m = m.clone();
        async move { Ok(json!({ "servers": m.installed() })) }
    });

    LspHandle { manager }
}

// ---- Arguments -----------------------------------------------------------------------------------------

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArg {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenArgs {
    repo_id: String,
    path: String,
    text: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct CloseArgs {
    repo_id: String,
    path: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct IdArg {
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RequestArgs {
    repo_id: String,
    path: String,
    method: String,
    params: Params,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy)]
#[serde(deny_unknown_fields)]
struct Position {
    line: u32,
    character: u32,
}

#[derive(Debug, Deserialize, Serialize, Clone, Copy)]
#[serde(deny_unknown_fields)]
struct Range {
    start: Position,
    end: Position,
}

/// The context of a completion, a references request or a code action.
#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Context {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trigger_kind: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    trigger_character: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    is_retrigger: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    include_declaration: Option<bool>,
    /// The problems at the place of a code action.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    diagnostics: Option<Vec<Map<String, Value>>>,
    /// The kinds of actions to show.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    only: Option<Vec<String>>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct FormatOptions {
    tab_size: u32,
    insert_spaces: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Params {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    position: Option<Position>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    range: Option<Range>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    context: Option<Context>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    options: Option<FormatOptions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    item: Option<Map<String, Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    query: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    new_name: Option<String>,
}

const MAX_POSITION: u32 = 10_000_000;

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

impl Params {
    /// The limits of the arguments of a request. A request that needs an item has one.
    fn check(&self, method: &str) -> Result<()> {
        let bad = |what: &str| Err(EngineError::invalid(format!("lsp.request: {what}")));
        let positions = self.position.iter().copied().chain(self.range.iter().flat_map(|r| [r.start, r.end]));
        for p in positions {
            if p.line > MAX_POSITION || p.character > MAX_POSITION {
                return bad("a position is too large.");
            }
        }
        if let Some(c) = &self.context {
            if c.trigger_kind.is_some_and(|k| !(1..=3).contains(&k)) {
                return bad("triggerKind is 1, 2 or 3.");
            }
            if c.trigger_character.as_ref().is_some_and(|t| utf16_len(t) > 4) {
                return bad("triggerCharacter is at most 4 characters.");
            }
            if c.diagnostics.as_ref().is_some_and(|d| d.len() > 50) {
                return bad("a request has at most 50 diagnostics.");
            }
            if c.only.as_ref().is_some_and(|o| o.len() > 10 || o.iter().any(|k| utf16_len(k) > 80)) {
                return bad("only has at most 10 kinds of 80 characters.");
            }
        }
        if self.options.as_ref().is_some_and(|o| !(1..=16).contains(&o.tab_size)) {
            return bad("tabSize is 1 to 16.");
        }
        if self.query.as_ref().is_some_and(|q| utf16_len(q) > 200) {
            return bad("query is at most 200 characters.");
        }
        if self.new_name.as_ref().is_some_and(|n| n.is_empty() || utf16_len(n) > 200) {
            return bad("newName has 1 to 200 characters.");
        }
        let needs_item = matches!(
            method,
            "completionItem/resolve" | "codeAction/resolve" | "callHierarchy/incomingCalls" | "callHierarchy/outgoingCalls"
        );
        if needs_item && self.item.is_none() {
            return bad("this request needs an item.");
        }
        Ok(())
    }
}

// ---- Checks ----------------------------------------------------------------------------------------------

fn repo_of(ctx: &Ctx, id: &str) -> Result<Repo> {
    if !valid_id(id) {
        return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
    }
    ctx.core.repos.get(id)
}

fn check_path(path: &str) -> Result<()> {
    if path.is_empty() || path.len() > 4096 {
        return Err(EngineError::invalid("A path has 1 to 4096 characters."));
    }
    enigma_core::paths::check_rel(path)
}

/// A text of a file: 8 million characters at most.
fn check_text(text: &str) -> Result<()> {
    if text.len() > 32 * 1024 * 1024 || utf16_len(text) > 8 * 1024 * 1024 {
        return Err(EngineError::invalid("The text of a file may have 8 million characters at most."));
    }
    Ok(())
}

fn check_recipe_id(id: &str) -> Result<()> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id.bytes().next().is_some_and(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        && id.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b));
    if ok { Ok(()) } else { Err(EngineError::invalid("A server id is lower case letters, digits and \"._-\".")) }
}

/// The dialog that comes before a download: what Moss gets, from where, and how it checks it.
fn install_dialog(recipe: &catalog::Recipe, target: &str) -> Confirm {
    let how = if recipe.is_archive() {
        let artifact = recipe.artifact_for(target);
        let mb = artifact.map_or(0, |a| a.size.div_ceil(1024 * 1024));
        let host = artifact
            .and_then(|a| a.url.strip_prefix("https://"))
            .map(|rest| rest.split('/').next().unwrap_or("").to_owned())
            .filter(|h| !h.is_empty())
            .unwrap_or_else(|| "the publisher".into());
        let sha: String = artifact.map(|a| a.sha256.chars().take(8).collect()).unwrap_or_default();
        format!(
            "Moss downloads {mb} MB from {host}. It checks the SHA-256 ({sha}…) that comes with this version of Moss before it unpacks the file."
        )
    } else {
        format!(
            "Moss installs the npm packages of this server (about {} MB) from {}. The lock file that comes with this version of Moss fixes each package and its hash, and no script of a package runs.",
            recipe.installed_mb.ceil() as u64,
            npm::REGISTRY
        )
    };
    Confirm {
        title: "Get a language server".into(),
        message: format!(
            "Get {} {}?\n\n{how}\n\nThe server runs on this computer as you, in the repos where you allow it. Licence: {}.",
            recipe.label, recipe.version, recipe.license
        ),
        action: "Get it".into(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(v: Value) -> Result<Params> {
        serde_json::from_value(v).map_err(|e| EngineError::invalid(e.to_string()))
    }

    #[test]
    fn the_arguments_of_a_request_have_limits() {
        let ok = params(json!({
            "position": { "line": 3, "character": 4 },
            "context": { "triggerKind": 2, "triggerCharacter": ".", "diagnostics": [{ "message": "x" }], "only": ["quickfix"] },
            "options": { "tabSize": 4, "insertSpaces": true },
            "newName": "next",
        }))
        .unwrap();
        assert!(ok.check("textDocument/completion").is_ok());
        let value = serde_json::to_value(&ok).unwrap();
        assert_eq!(value["position"]["line"], 3);
        assert_eq!(value["options"]["tabSize"], 4);
        assert_eq!(value["context"]["triggerCharacter"], ".");
        assert!(value.get("range").is_none() && value.get("item").is_none());
        // The screens may not send what Moss does not know.
        assert!(params(json!({ "position": { "line": 1, "character": 1 }, "extra": 1 })).is_err());
        assert!(params(json!({ "position": { "line": -1, "character": 1 } })).is_err());
        for bad in [
            json!({ "position": { "line": 10_000_001, "character": 0 } }),
            json!({ "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 10_000_001 } } }),
            json!({ "context": { "triggerKind": 4 } }),
            json!({ "context": { "triggerCharacter": "abcde" } }),
            json!({ "context": { "only": vec!["a"; 11] } }),
            json!({ "options": { "tabSize": 0, "insertSpaces": true } }),
            json!({ "query": "x".repeat(201) }),
            json!({ "newName": "" }),
        ] {
            assert!(params(bad.clone()).and_then(|p| p.check("textDocument/rename")).is_err(), "{bad}");
        }
        let item = params(json!({})).unwrap();
        assert!(item.check("codeAction/resolve").is_err());
        assert!(item.check("textDocument/hover").is_ok());
    }

    #[test]
    fn dialogs_say_what_is_downloaded() {
        let target = "darwin-arm64";
        let ra = catalog::recipes().iter().find(|r| r.id == "rust-analyzer").unwrap();
        let ask = install_dialog(ra, target);
        assert_eq!(ask.title, "Get a language server");
        assert_eq!(ask.action, "Get it");
        assert!(ask.message.contains("Get rust-analyzer 2026-10-19?"));
        assert!(ask.message.contains("14 MB from github.com"));
        assert!(ask.message.contains("SHA-256 (eedad08a…)"));
        assert!(!ask.message.contains("Rumi"));
        let pyright = catalog::recipes().iter().find(|r| r.id == "pyright").unwrap();
        let ask = install_dialog(pyright, target);
        assert!(ask.message.contains("registry.npmjs.org") && ask.message.contains("no script of a package runs"));
    }

    #[test]
    fn ids_of_recipes_and_texts() {
        assert!(check_recipe_id("rust-analyzer").is_ok());
        for bad in ["", "A", "-x", "a/b", "a b", "../x", &"a".repeat(65)] {
            assert!(check_recipe_id(bad).is_err(), "{bad}");
        }
        assert!(check_path("src/a.ts").is_ok());
        assert!(check_path("").is_err());
        assert!(check_path("../a").is_err());
        assert!(check_text("x").is_ok());
    }
}
