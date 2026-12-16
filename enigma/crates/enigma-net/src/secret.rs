//! `secret.add`: save a new secret in the vault, and the masks of the secrets.
//!
//! A secret value goes into Enigma, but never comes out to a screen. A screen can
//! add only a secret with a name that the vault does not have: it cannot change,
//! list, copy or delete a secret. Each save needs a native dialog. The screens
//! can then name the secret in a request ("{{secret:name}}"); they never get the
//! value back.

use crate::Net;
use crate::mask::{MIN_SECRET_LENGTH, Masker};
use crate::vault::{MAX_VALUE, Vault, mask_hint, valid_name};
use enigma_core::{Confirm, Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use zeroize::Zeroizing;

/// The masks of the vault: kept for one minute, and a change in the vault drops them.
pub struct MaskCache {
    vault: Arc<dyn Vault>,
    value: Mutex<Option<(Instant, Masker)>>,
}

impl MaskCache {
    pub fn new(vault: Arc<dyn Vault>) -> Self {
        Self { vault, value: Mutex::new(None) }
    }

    pub async fn get(&self) -> Masker {
        {
            let v = self.value.lock().unwrap_or_else(|e| e.into_inner());
            if let Some((at, masker)) = v.as_ref()
                && at.elapsed() < Duration::from_secs(60)
            {
                return masker.clone();
            }
        }
        let vault = self.vault.clone();
        let masker = tokio::task::spawn_blocking(move || {
            let names = vault.names().unwrap_or_default();
            let values: Vec<Zeroizing<String>> = names
                .iter()
                .filter_map(|n| vault.get(n).ok().flatten())
                .map(|v| Zeroizing::new(String::from_utf8_lossy(&v).into_owned()))
                .collect();
            Masker::new(&values.iter().map(|v| v.as_str()).collect::<Vec<_>>())
        })
        .await
        .unwrap_or_else(|_| Masker::new::<&str>(&[]));
        *self.value.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), masker.clone()));
        masker
    }

    /// Forget the masks, for example after a change in the vault.
    pub fn clear(&self) {
        *self.value.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AddArgs {
    name: String,
    value: String,
}

pub fn register(r: &mut Registry, net: &Arc<Net>) {
    let n = net.clone();
    r.add("secret.add", move |_ctx: Ctx, a: AddArgs| {
        let net = n.clone();
        async move { add(&net, a).await }
    });
}

async fn exists(net: &Arc<Net>, name: &str) -> Result<bool> {
    let vault = net.vault.clone();
    let name = name.to_owned();
    tokio::task::spawn_blocking(move || vault.exists(&name))
        .await
        .map_err(|_| EngineError::internal("The vault stopped."))?
}

fn taken(name: &str) -> EngineError {
    EngineError::conflict(format!("Moss has a secret \"{name}\" already. Pick another name."))
}

async fn add(net: &Arc<Net>, a: AddArgs) -> Result<Value> {
    // The value is wiped from memory when this call ends.
    let value = Zeroizing::new(a.value);
    if !valid_name(&a.name) {
        return Err(EngineError::invalid("Use lowercase letters, digits, \".\", \"_\" or \"-\"."));
    }
    if value.encode_utf16().count() < MIN_SECRET_LENGTH {
        return Err(EngineError::invalid(format!(
            "A secret needs {MIN_SECRET_LENGTH} characters or more, so Moss can hide it."
        )));
    }
    if value.len() > MAX_VALUE && value.encode_utf16().count() > MAX_VALUE {
        return Err(EngineError::invalid("A secret value must be 16 KiB or less."));
    }
    if exists(net, &a.name).await? {
        return Err(taken(&a.name));
    }
    net.core
        .ask(Confirm {
            title: "Save a new secret".into(),
            message: format!(
                "Save a new secret \"{}\" in the Keychain?\n\nMoss asks for this. It can name the secret in its requests, but it never gets the value back.",
                a.name
            ),
            action: "Save".into(),
        })
        .await?;
    // One save at a time past its dialog; the name can come while the dialog is open: a screen never changes a secret.
    let _one_at_a_time = net.add_lock.lock().await;
    if exists(net, &a.name).await? {
        return Err(taken(&a.name));
    }
    let hint = mask_hint(&value);
    let vault = net.vault.clone();
    let name = a.name.clone();
    let bytes = Zeroizing::new(value.as_bytes().to_vec());
    tokio::task::spawn_blocking(move || vault.set(&name, &bytes))
        .await
        .map_err(|_| EngineError::internal("The vault stopped."))??;
    net.masks.clear();
    net.core.bus.publish("secret.changed", json!({ "name": a.name, "action": "set" }));
    Ok(json!({ "name": a.name, "hint": hint }))
}
