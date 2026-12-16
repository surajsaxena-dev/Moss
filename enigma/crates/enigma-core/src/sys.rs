//! The calls of the core: the events of a connection, the list of projects,
//! their consents, the folder chooser, and what Moss opens at its start.

use crate::bus::{MAX_TOPICS, valid_topic};
use crate::engine::{Core, Ctx, Registry};
use crate::error::{EngineError, Result, Scope};
use crate::host::Confirm;
use crate::repos::{Repo, valid_id};
use crate::store::write_atomic;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::Path;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Subscribe {
    topics: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Unsubscribe {
    subscription_id: String,
}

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
struct MaybeRepo {
    repo_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ScopeArg {
    repo_id: String,
    scope: Scope,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Prompt {
    prompt: Option<String>,
}

/// Where Moss was: the project in front and its room. Moss opens it again at its start.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Place {
    pub repo_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub room: Option<String>,
}

fn checked(id: &str) -> Result<&str> {
    if valid_id(id) { Ok(id) } else { Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\".")) }
}

/// Text for a dialog: no control character and no change of the writing direction.
fn plain(text: &str) -> bool {
    !text.chars().any(|c| c.is_control() || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}'))
}

pub fn register(r: &mut Registry) {
    r.add("engine.hello", |_ctx: Ctx, _: Empty| async {
        Ok(json!({ "name": "Enigma", "version": env!("CARGO_PKG_VERSION") }))
    });

    r.add("bus.subscribe", |ctx: Ctx, a: Subscribe| async move {
        if a.topics.is_empty() || a.topics.len() > MAX_TOPICS || !a.topics.iter().all(|t| valid_topic(t)) {
            return Err(EngineError::invalid("Give 1 to 32 topics, like \"fs.*\" or \"repo.access\"."));
        }
        let Some(id) = ctx.conn.topics.add(&a.topics) else {
            return Err(EngineError::limit("A connection can have at most 10 subscriptions."));
        };
        Ok(json!({ "subscriptionId": id, "topics": a.topics }))
    });

    r.add("bus.unsubscribe", |ctx: Ctx, a: Unsubscribe| async move {
        Ok(json!({ "closed": ctx.conn.topics.remove(&a.subscription_id) }))
    });

    r.add("repo.list", |ctx: Ctx, _: Empty| async move {
        Ok(json!({ "repos": ctx.core.repos.list().iter().map(Repo::out).collect::<Vec<_>>() }))
    });

    r.add("repo.open", |ctx: Ctx, _: Empty| async move {
        let Some(path) = ctx.core.host.choose_folder("Choose a folder to open in Moss.".into()).await else {
            return Ok(json!({ "repo": Value::Null, "created": false }));
        };
        let (repo, created) = open_folder(&ctx.core, &path)?;
        Ok(json!({ "repo": repo.out(), "created": created }))
    });

    r.add("dialog.folder", |ctx: Ctx, a: Prompt| async move {
        let message = match a.prompt {
            Some(p) if !p.is_empty() && p.len() <= 100 && plain(&p) => format!("Moss: {p}"),
            Some(_) => return Err(EngineError::invalid("A prompt has 1 to 100 plain characters.")),
            None => "Choose a folder for Moss.".to_owned(),
        };
        let path = ctx.core.host.choose_folder(message).await;
        Ok(json!({ "path": path.map(|p| p.to_string_lossy().into_owned()) }))
    });

    r.add("repo.access", |ctx: Ctx, a: MaybeRepo| async move {
        let repos = match a.repo_id {
            Some(id) => vec![ctx.core.repos.get(checked(&id)?)?],
            None => ctx.core.repos.list(),
        };
        Ok(json!({ "access": repos.iter().map(Repo::access).collect::<Vec<_>>() }))
    });

    r.add("repo.allow", |ctx: Ctx, a: ScopeArg| async move {
        let repo = ctx.core.repos.get(checked(&a.repo_id)?)?;
        if !repo.has(a.scope) {
            let root = repo.root.to_string_lossy();
            ctx.core
                .ask(match a.scope {
                    Scope::Write => Confirm {
                        title: "Allow changes to a project".into(),
                        message: format!(
                            "Allow Moss to change the files of \"{}\"?\n\n{root}\n\nMoss can then edit, create and remove files, and make commits. Removed files go to the trash of Moss first.",
                            repo.name
                        ),
                        action: "Allow changes".into(),
                    },
                    Scope::Shell => Confirm {
                        title: "Allow terminals in a project".into(),
                        message: format!(
                            "Allow terminals in \"{}\"?\n\n{root}\n\nA terminal runs any command as your user. The tasks, the language servers that run code of the project and the git hooks can then run too.",
                            repo.name
                        ),
                        action: "Allow terminals".into(),
                    },
                })
                .await?;
        }
        let (repo, _) = ctx.core.repos.set(&repo.id, a.scope, true)?;
        ctx.core.bus.publish("repo.access", repo.access());
        Ok(json!({ "access": repo.access() }))
    });

    r.add("repo.revoke", |ctx: Ctx, a: ScopeArg| async move {
        let (repo, revoked) = ctx.core.repos.set(checked(&a.repo_id)?, a.scope, false)?;
        // What needs the consent stops: the terminals for "shell", the writers for "write".
        ctx.core.repo_closed(&repo.id, Some(a.scope));
        ctx.core.bus.publish("repo.access", repo.access());
        Ok(json!({ "access": repo.access(), "revoked": revoked }))
    });

    r.add("repo.unmount", |ctx: Ctx, a: RepoArg| async move {
        let id = checked(&a.repo_id)?.to_owned();
        ctx.core.repos.get(&id)?;
        // The tools of the project stop first; its folder stays on your disk.
        ctx.core.repo_closed(&id, None);
        let removed = ctx.core.repos.unmount(&id)?;
        if removed {
            ctx.core.bus.publish("repo.unmounted", json!({ "repoId": id }));
        }
        Ok(json!({ "removed": removed }))
    });

    r.add("app.ready", |ctx: Ctx, _: Empty| async move {
        // The project of the last session, when it is still in the list and on the disk.
        let open = last_place(&ctx.core).filter(|p| ctx.core.repos.get(&p.repo_id).is_ok_and(|r| r.root.is_dir()));
        Ok(json!({ "open": open }))
    });

    r.add("app.remember", |ctx: Ctx, place: Place| async move {
        checked(&place.repo_id)?;
        ctx.core.repos.get(&place.repo_id)?;
        if place.room.as_ref().is_some_and(|room| room.len() > 32 || !room.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')) {
            return Err(EngineError::invalid("A room is a short name, like \"soul\"."));
        }
        remember(&ctx.core, &place)?;
        Ok(json!({}))
    });
}

/// Add a folder to the projects (the menu, a drop, `repo.open`), and remember it as the last one.
pub fn open_folder(core: &Core, path: &Path) -> Result<(Repo, bool)> {
    let (repo, created) = core.repos.mount(path)?;
    if created {
        core.bus.publish("repo.mounted", json!({ "repo": repo.out() }));
    }
    remember(core, &Place { repo_id: repo.id.clone(), room: None })?;
    Ok((repo, created))
}

fn last_file(core: &Core) -> std::path::PathBuf {
    core.data_dir.join("last.json")
}

pub fn last_place(core: &Core) -> Option<Place> {
    let bytes = std::fs::read(last_file(core)).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn remember(core: &Core, place: &Place) -> Result<()> {
    let bytes = serde_json::to_vec(place).map_err(|e| EngineError::internal(e.to_string()))?;
    write_atomic(&last_file(core), &bytes, 0o600)
}
