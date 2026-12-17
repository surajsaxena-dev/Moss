//! The hosts that you allow: `net.allow`, `net.revoke` and `net.hosts`.
//!
//! - A request goes only to a host (the scheme, the host and the port) that you
//!   allowed for one project. A consent is for a project and a host: a request
//!   for another project cannot use it, so a file of a cloned project cannot
//!   send your secret to a host that you allowed in another project. Each
//!   consent needs a native dialog that names the project, and so does each end
//!   of a consent. A project that leaves the list loses its consents.
//! - A consent names the secrets that a request may use with its host.
//! - A host passes the checks of `origin.rs` before it gets a consent.
//!
//! The consents live in the sealed store, so another program cannot add one.

use crate::origin::{self, NetOrigin, host_label, parse_origin};
use crate::vault::valid_name;
use crate::{APP, Net};
use enigma_core::bus::Bus;
use enigma_core::repos::valid_id;
use enigma_core::time::now_iso;
use enigma_core::{Confirm, Core, Ctx, EngineError, Registry, Repo, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::{Arc, RwLock};

/// The most secrets for one host.
pub const MAX_SECRETS: usize = 20;
const NS: &str = "net.hosts";

/// One consent: a project, a host, and the secrets that the host may get.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRow {
    pub repo_id: String,
    /// The origin, for example "https://api.shop.dev".
    pub host: String,
    pub secrets: Vec<String>,
    pub allowed_at: String,
}

/// The consents, in memory and in the sealed store.
pub struct Hosts {
    core: Arc<Core>,
    rows: RwLock<HashMap<(String, String), HostRow>>,
}

impl Hosts {
    /// Load the consents. A consent of a project that is not in the list any more is dropped.
    pub fn load(core: &Arc<Core>) -> Self {
        let mut rows = HashMap::new();
        for (name, bytes) in core.sealed.list(NS).unwrap_or_default() {
            let Ok(row) = serde_json::from_slice::<HostRow>(&bytes) else { continue };
            if core.repos.get(&row.repo_id).is_err() {
                let _ = core.sealed.remove(NS, &name);
                continue;
            }
            rows.insert((row.repo_id.clone(), row.host.clone()), row);
        }
        Self { core: core.clone(), rows: RwLock::new(rows) }
    }

    fn key(repo_id: &str, host: &str) -> String {
        format!("{repo_id}\n{host}")
    }

    pub fn get(&self, repo_id: &str, host: &str) -> Option<HostRow> {
        self.read().get(&(repo_id.to_owned(), host.to_owned())).cloned()
    }

    pub fn put(&self, row: HostRow) -> Result<()> {
        let bytes = serde_json::to_vec(&row).map_err(|e| EngineError::internal(e.to_string()))?;
        self.core.sealed.put(NS, &Self::key(&row.repo_id, &row.host), &bytes)?;
        self.write().insert((row.repo_id.clone(), row.host.clone()), row);
        Ok(())
    }

    pub fn delete(&self, repo_id: &str, host: &str) -> bool {
        let _ = self.core.sealed.remove(NS, &Self::key(repo_id, host));
        self.write().remove(&(repo_id.to_owned(), host.to_owned())).is_some()
    }

    /// End the consents of a host for each project. The ended consents.
    pub fn delete_everywhere(&self, host: &str) -> Vec<HostRow> {
        let hit: Vec<HostRow> = self.read().values().filter(|r| r.host == host).cloned().collect();
        for r in &hit {
            self.delete(&r.repo_id, &r.host);
        }
        hit
    }

    /// End the consents of a project. The ended consents.
    pub fn delete_repo(&self, repo_id: &str) -> Vec<HostRow> {
        let hit: Vec<HostRow> = self.read().values().filter(|r| r.repo_id == repo_id).cloned().collect();
        for r in &hit {
            self.delete(&r.repo_id, &r.host);
        }
        hit
    }

    /// The consents of one project, or of each project, the oldest first.
    pub fn list(&self, repo_id: Option<&str>) -> Vec<HostRow> {
        let mut rows: Vec<HostRow> =
            self.read().values().filter(|r| repo_id.is_none_or(|id| r.repo_id == id)).cloned().collect();
        rows.sort_by(|a, b| a.allowed_at.cmp(&b.allowed_at).then(a.host.cmp(&b.host)).then(a.repo_id.cmp(&b.repo_id)));
        rows
    }

    fn read(&self) -> std::sync::RwLockReadGuard<'_, HashMap<(String, String), HostRow>> {
        self.rows.read().unwrap_or_else(|e| e.into_inner())
    }

    fn write(&self) -> std::sync::RwLockWriteGuard<'_, HashMap<(String, String), HostRow>> {
        self.rows.write().unwrap_or_else(|e| e.into_inner())
    }
}

/// True when a secret may go to this host: https, or this computer.
pub fn secrets_may_go(o: &NetOrigin) -> bool {
    o.scheme == origin::Scheme::Https || o.is_local()
}

/// Text from a folder name, for a dialog: no control character and no change of the writing direction.
pub fn dialog_text(text: &str) -> String {
    text.chars()
        .map(|c| {
            if c.is_control() || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') {
                '?'
            } else {
                c
            }
        })
        .collect()
}

fn host_info(core: &Core, row: &HostRow) -> Value {
    let label = parse_origin(&row.host).map(|o| host_label(&o)).unwrap_or_else(|_| row.host.clone());
    let repo_name = core.repos.get(&row.repo_id).map(|r| r.name).unwrap_or_else(|_| row.repo_id.clone());
    json!({
        "app": APP,
        "repoId": row.repo_id,
        "repoName": repo_name,
        "host": row.host,
        "label": label,
        "secrets": row.secrets,
        "allowedAt": row.allowed_at,
    })
}

fn checked_repo(core: &Core, repo_id: &str) -> Result<Repo> {
    if !valid_id(repo_id) {
        return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
    }
    core.repos.get(repo_id)
}

fn check_secret_names(secrets: &[String]) -> Result<()> {
    if secrets.len() > MAX_SECRETS {
        return Err(EngineError::invalid(format!("Name at most {MAX_SECRETS} secrets for one host.")));
    }
    if secrets.iter().any(|s| !valid_name(s)) {
        return Err(EngineError::invalid(
            "Use the name of a user secret: small letters, digits, \".\", \"_\" or \"-\".",
        ));
    }
    Ok(())
}

/// Check a host before a consent: never "any address", never a server of Enigma.
fn check_host(net: &Net, o: &NetOrigin, secrets: &[String]) -> Result<()> {
    let ip = o.ip();
    if let Some(ip) = ip {
        if origin::is_unspecified(ip) {
            return Err(EngineError::invalid("Give 127.0.0.1 or ::1 for this computer, not \"any address\"."));
        }
        if origin::is_closed_address(ip) {
            return Err(EngineError::denied(
                "Moss sends no request to a link-local address or to the metadata service of a cloud.",
            ));
        }
    }
    if o.is_local() && net.own_ports().contains(&o.port) {
        return Err(EngineError::denied("Moss does not send web requests to its own servers."));
    }
    if !secrets.is_empty() && !secrets_may_go(o) {
        return Err(EngineError::denied(
            "Moss gives secrets only to https hosts and to this computer. Use https for this host.",
        ));
    }
    Ok(())
}

fn merged(current: Option<&HostRow>, secrets: &[String]) -> Vec<String> {
    let mut all: Vec<String> = current.map(|c| c.secrets.clone()).unwrap_or_default();
    all.extend(secrets.iter().cloned());
    all.sort();
    all.dedup();
    all
}

/// End the consents of a project (it left the list), and stop its requests that run.
pub fn end_repo_hosts(net: &Net, repo_id: &str) -> usize {
    let rows = net.hosts.delete_repo(repo_id);
    for row in &rows {
        net.sends.stop(Some(&row.host), Some(&row.repo_id));
        publish_changed(&net.core.bus, &row.host, &row.repo_id, "ended");
    }
    rows.len()
}

pub(crate) fn publish_changed(bus: &Bus, host: &str, repo_id: &str, action: &str) {
    bus.publish("net.changed", json!({ "app": APP, "host": host, "repoId": repo_id, "action": action }));
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AllowArgs {
    host: String,
    secrets: Vec<String>,
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RevokeArgs {
    host: String,
    #[serde(default)]
    repo_id: Option<String>,
    #[serde(default)]
    app: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct HostsArgs {
    #[serde(default)]
    app: Option<String>,
    #[serde(default)]
    repo_id: Option<String>,
}

pub fn register(r: &mut Registry, net: &Arc<Net>) {
    let n = net.clone();
    r.add("net.allow", move |_ctx: Ctx, a: AllowArgs| {
        let net = n.clone();
        async move { allow(&net, a).await }
    });
    let n = net.clone();
    r.add("net.revoke", move |_ctx: Ctx, a: RevokeArgs| {
        let net = n.clone();
        async move { revoke(&net, a).await }
    });
    let n = net.clone();
    r.add("net.hosts", move |_ctx: Ctx, a: HostsArgs| {
        let net = n.clone();
        async move {
            if a.app.as_deref().is_some_and(|app| app != APP) {
                return Ok(json!({ "hosts": [] }));
            }
            let repo = match &a.repo_id {
                Some(id) => {
                    if !valid_id(id) {
                        return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
                    }
                    Some(id.as_str())
                }
                None => None,
            };
            let hosts: Vec<Value> = net.hosts.list(repo).iter().map(|row| host_info(&net.core, row)).collect();
            Ok(json!({ "hosts": hosts }))
        }
    });
}

async fn allow(net: &Arc<Net>, a: AllowArgs) -> Result<Value> {
    if a.host.is_empty() || a.host.chars().count() > 300 {
        return Err(EngineError::invalid("Give the host as an origin, for example https://api.shop.dev."));
    }
    check_secret_names(&a.secrets)?;
    let o = parse_origin(&a.host)?;
    check_host(net, &o, &a.secrets)?;
    let repo = checked_repo(&net.core, &a.repo_id)?;
    let covered = |current: &Option<HostRow>| {
        current.as_ref().is_some_and(|c| a.secrets.iter().all(|s| c.secrets.contains(s)))
    };
    let current = net.hosts.get(&repo.id, &o.origin);
    // The consent covers the request already: nothing changes, so no dialog.
    if covered(&current) {
        return Ok(json!({ "consent": host_info(&net.core, current.as_ref().ok_or_else(missing)?), "changed": false }));
    }
    let label = host_label(&o);
    let all = merged(current.as_ref(), &a.secrets);
    let plain = if o.scheme == origin::Scheme::Http && !secrets_may_go(&o) {
        "\n\nThe address uses http, so the requests are not encrypted."
    } else {
        ""
    };
    let uses = if all.is_empty() {
        "\n\nIt may use no secret with this host.".to_owned()
    } else {
        format!(
            "\n\nIt may use these secrets with this host: {}. Moss puts each value in the request; the screens never see it.\n\n{label} gets the value of each secret that a request names.",
            all.join(", ")
        )
    };
    let name = dialog_text(&repo.name);
    let message = if current.is_some() {
        format!("Allow Moss to use more secrets with {label} for the repo {name}?{uses}")
    } else {
        format!(
            "Allow Moss to send web requests to {label} for the repo {name}?{uses}{plain}\n\nYou can end this later in Pulse, in the hosts of the repo."
        )
    };
    net.core.ask(Confirm { title: "Allow web requests".into(), message, action: "Allow".into() }).await?;
    // The consent can change while the dialog is open, and so can the repo.
    checked_repo(&net.core, &repo.id)?;
    let current = net.hosts.get(&repo.id, &o.origin);
    if covered(&current) {
        return Ok(json!({ "consent": host_info(&net.core, current.as_ref().ok_or_else(missing)?), "changed": false }));
    }
    let row = HostRow {
        repo_id: repo.id.clone(),
        host: o.origin.clone(),
        secrets: merged(current.as_ref(), &a.secrets),
        allowed_at: now_iso(),
    };
    net.hosts.put(row.clone())?;
    publish_changed(&net.core.bus, &o.origin, &repo.id, "allowed");
    Ok(json!({ "consent": host_info(&net.core, &row), "changed": true }))
}

fn missing() -> EngineError {
    EngineError::internal("The consent is not there.")
}

async fn revoke(net: &Arc<Net>, a: RevokeArgs) -> Result<Value> {
    if a.host.is_empty() || a.host.chars().count() > 300 {
        return Err(EngineError::invalid("Give the host as an origin, for example https://api.shop.dev."));
    }
    if a.app.as_deref().is_some_and(|app| app != APP) {
        return Err(EngineError::denied("Moss ends only its own hosts."));
    }
    let o = parse_origin(&a.host)?;
    let repo_id = match &a.repo_id {
        Some(id) => {
            if !valid_id(id) {
                return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
            }
            Some(id.clone())
        }
        None => None,
    };
    let rows: Vec<HostRow> = net
        .hosts
        .list(repo_id.as_deref())
        .into_iter()
        .filter(|r| r.host == o.origin)
        .collect();
    // Nothing to end: no dialog.
    if rows.is_empty() {
        return Ok(json!({ "revoked": false }));
    }
    let where_ = match &repo_id {
        Some(id) => {
            let name = net.core.repos.get(id).map(|r| dialog_text(&r.name)).unwrap_or_else(|_| id.clone());
            format!(" for the repo {name}")
        }
        None if rows.len() > 1 => format!(" for each repo ({} repos)", rows.len()),
        None => String::new(),
    };
    net.core
        .ask(Confirm {
            title: "End web requests".into(),
            message: format!(
                "End the web requests of Moss to {}{where_}?\n\nMoss can then send no request to this host, and use no secret with it{}.",
                host_label(&o),
                if repo_id.is_some() { ", for this repo" } else { "" }
            ),
            action: "End".into(),
        })
        .await?;
    // With a repo: that one consent. With no repo: the consents of this host for each repo.
    let ended: Vec<String> = match &repo_id {
        Some(id) => {
            if net.hosts.delete(id, &o.origin) {
                vec![id.clone()]
            } else {
                Vec::new()
            }
        }
        None => net.hosts.delete_everywhere(&o.origin).into_iter().map(|r| r.repo_id).collect(),
    };
    // The requests to this host that run now stop too.
    net.sends.stop(Some(&o.origin), repo_id.as_deref());
    for id in &ended {
        publish_changed(&net.core.bus, &o.origin, id, "ended");
    }
    Ok(json!({ "revoked": !ended.is_empty() }))
}
