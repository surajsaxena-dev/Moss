//! Web requests for Enigma: Pulse requests and scripts, hosts that you allow,
//! secrets in the Keychain, and your VS Code in a frame.
//!
//! The calls of this module:
//!
//! - `net.allow`, `net.hosts`, `net.revoke`: the hosts that a project may send
//!   web requests to, with the secrets that each host may get (`consent.rs`).
//! - `net.file.pick`, `net.file.allow`, `net.file.stat`, `net.file.list`, `net.file.forget`: the files
//!   outside a project that its requests may send (`files.rs`).
//! - `net.send`: one web request to such a host. Secrets go in as
//!   `{{secret:name}}`, signatures as `{{sign:N}}`; the answer hides the secrets.
//!   No redirect, no cookie, no proxy (`send.rs`, `http.rs`, `origin.rs`).
//! - `net.script`: the scripts of Pulse, in QuickJS: no network, no files, no
//!   secrets, one second, 64 MB (`script.rs`).
//! - `secret.add`: save a new secret in the Keychain, after a dialog (`secret.rs`,
//!   `vault.rs`). No call gives a value back.
//! - `vscode.programs`, `vscode.list`, `vscode.start`, `vscode.stop`, and the
//!   event `vscode.state` (`vscode.rs`).
//!
//! Events: `net.changed`, `secret.changed`, `vscode.state`.

pub mod consent;
pub mod files;
pub mod http;
pub mod mask;
pub mod origin;
pub mod script;
pub mod secret;
pub mod send;
pub mod vault;
pub mod vscode;

#[cfg(test)]
mod testkit;
#[cfg(test)]
mod tests_files;
#[cfg(test)]
mod tests_net;
#[cfg(test)]
mod tests_script;
#[cfg(test)]
mod tests_secret;
#[cfg(test)]
mod tests_tls;
#[cfg(test)]
mod tests_vscode;

use enigma_core::repos::valid_id;
use enigma_core::{Core, Ctx, EngineError, Registry, Result, Scope};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{Arc, RwLock, Weak};

pub use http::TlsOptions;
pub use mask::Masker;
pub use vault::{KeychainVault, MemoryVault, Vault};
pub use vscode::VsCodeOptions;

/// The id of the app in the records of the hosts (Moss is the only app of Enigma).
pub const APP: &str = "moss";

#[derive(Default)]
pub struct NetOptions {
    /// Where the secrets live. None: the Keychain of macOS (service `dev.moss.enigma.vault`).
    pub vault: Option<Arc<dyn Vault>>,
    /// The ports of the other servers of Enigma on this computer (for example the dev server).
    /// No web request goes there. The ports of the VS Code servers (7340 to 7349) are always closed.
    pub own_ports: Vec<u16>,
    pub tls: TlsOptions,
    pub vscode: VsCodeOptions,
}

/// The state of the module, behind an `Arc`. The handlers of the calls hold it.
pub struct Net {
    pub(crate) core: Arc<Core>,
    pub(crate) vault: Arc<dyn Vault>,
    pub(crate) hosts: consent::Hosts,
    pub(crate) files: files::Files,
    pub(crate) sends: Arc<send::Sends>,
    pub(crate) masks: secret::MaskCache,
    pub(crate) tls: TlsOptions,
    pub(crate) scripts: Arc<tokio::sync::Semaphore>,
    /// One `secret.add` at a time past its dialog: a name is added once.
    pub(crate) add_lock: tokio::sync::Mutex<()>,
    own_ports: RwLock<Vec<u16>>,
    pub vscode: vscode::VsCode,
}

impl Net {
    /// The ports of the servers of Enigma on this computer: no web request goes there.
    pub fn own_ports(&self) -> Vec<u16> {
        let mut ports = vscode::PORTS.to_vec();
        ports.extend(self.vscode_ports());
        ports.extend(self.own_ports.read().unwrap_or_else(|e| e.into_inner()).iter().copied());
        ports.sort_unstable();
        ports.dedup();
        ports
    }

    fn vscode_ports(&self) -> Vec<u16> {
        self.vscode.configured_ports()
    }

    /// Name one more server of Enigma on this computer (for example the port of the dev server).
    pub fn add_own_port(&self, port: u16) {
        self.own_ports.write().unwrap_or_else(|e| e.into_inner()).push(port);
    }

    /// The masker of the secrets in the vault. Terminals and logs can hide the same values.
    pub async fn masker(&self) -> Masker {
        self.masks.get().await
    }

    /// Stop what runs: the VS Code servers, and the web requests. Call it when Moss quits.
    pub fn shutdown(&self) {
        self.sends.stop(None, None);
        self.vscode.close_all();
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Empty {}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StartArgs {
    repo_id: String,
    kind: vscode::Kind,
    #[serde(default)]
    accept_license: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct StopArgs {
    repo_id: String,
    id: String,
}

/// Register the calls of this module, with the Keychain as the vault.
pub fn register(r: &mut Registry, core: &Arc<Core>) -> Arc<Net> {
    register_with(r, core, NetOptions::default())
}

/// Register the calls of this module with other options (a vault in memory, for the tests).
pub fn register_with(r: &mut Registry, core: &Arc<Core>, options: NetOptions) -> Arc<Net> {
    let vault: Arc<dyn Vault> = options.vault.unwrap_or_else(|| Arc::new(KeychainVault::new()));
    let net = Arc::new(Net {
        core: core.clone(),
        vault: vault.clone(),
        hosts: consent::Hosts::load(core),
        files: files::Files::load(core),
        sends: Arc::new(send::Sends::default()),
        masks: secret::MaskCache::new(vault),
        tls: options.tls,
        scripts: Arc::new(tokio::sync::Semaphore::new(script::PARALLEL)),
        add_lock: tokio::sync::Mutex::new(()),
        own_ports: RwLock::new(options.own_ports),
        vscode: vscode::VsCode::new(core, options.vscode),
    });

    consent::register(r, &net);
    files::register(r, &net);
    send::register(r, &net);
    script::register(r, &net);
    secret::register(r, &net);
    register_vscode(r, &net);

    // What needs a consent stops when it ends. The hooks hold the module weakly: no cycle with the core.
    let weak: Weak<Net> = Arc::downgrade(&net);
    core.on_repo_closed(move |repo_id, scope| {
        let Some(net) = weak.upgrade() else { return };
        match scope {
            // The project left the list: its hosts end, and so do its servers.
            None => {
                consent::end_repo_hosts(&net, repo_id);
                net.files.delete_repo(repo_id);
                net.vscode.kill_repo(repo_id, "the project left the list");
            }
            // The terminals lost their consent: a VS Code server gives a terminal.
            Some(Scope::Shell) => {
                net.vscode.kill_repo(repo_id, "terminals are not allowed any more");
            }
            Some(Scope::Write) => {}
        }
    });
    let weak: Weak<Net> = Arc::downgrade(&net);
    core.on_disconnect(move |conn| {
        let Some(net) = weak.upgrade() else { return };
        net.sends.stop_conn(conn);
        net.vscode.kill_owner(conn);
    });
    net
}

fn register_vscode(r: &mut Registry, net: &Arc<Net>) {
    let n = net.clone();
    r.add("vscode.programs", move |_ctx: Ctx, _a: Empty| {
        let net = n.clone();
        async move {
            let programs: Vec<Value> = net.vscode.programs().await.iter().map(vscode::Program::out).collect();
            Ok(json!({ "programs": programs }))
        }
    });
    let n = net.clone();
    r.add("vscode.list", move |ctx: Ctx, _a: Empty| {
        let net = n.clone();
        async move { Ok(json!({ "servers": net.vscode.list(ctx.conn.id) })) }
    });
    let n = net.clone();
    r.add("vscode.start", move |ctx: Ctx, a: StartArgs| {
        let net = n.clone();
        async move {
            if !valid_id(&a.repo_id) {
                return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
            }
            // The server gives a terminal, so it needs the consent "shell".
            let repo = ctx.core.require(&a.repo_id, Scope::Shell)?;
            let server = net.vscode.start(&repo, a.kind, a.accept_license == Some(true), ctx.conn.id).await?;
            Ok(json!({ "server": server }))
        }
    });
    let n = net.clone();
    r.add("vscode.stop", move |ctx: Ctx, a: StopArgs| {
        let net = n.clone();
        async move {
            if !valid_id(&a.repo_id) {
                return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
            }
            if !vscode::valid_server_id(&a.id) {
                return Err(EngineError::invalid("A VS Code server id looks like \"vs_ab12cd34ef\"."));
            }
            let stopped: Result<bool> = net.vscode.stop(&a.id, &a.repo_id, ctx.conn.id);
            Ok(json!({ "stopped": stopped? }))
        }
    });
}
