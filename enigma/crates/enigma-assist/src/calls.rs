//! The calls `assist.*` and `agent.consent`: they check the arguments, ask in the native dialogs,
//! and give the work to `Assist`.
//!
//! - The consent of a provider for a project asks you in a dialog. It says where the code goes.
//! - An API key of Claude or ChatGPT goes into the vault after a dialog. No call returns it.
//!   Antigravity signs in with Google only: it takes no key.
//! - The sign-in and the install of a program run in a task terminal of a project
//!   (`Terms::open_task`: one task id is one terminal), so they need the consent "shell". The
//!   install asks you first.
//! - A session needs the right to read its project: Moss shows the files of the changes.
//! - An assistant of your own (`assist.own.add`, `assist.own.update`): a program that Moss starts
//!   only after a dialog shows its command, or a model whose key goes into the vault after a
//!   dialog. Each one has its own consent for each project; a change of what it is, or of where its
//!   code goes, takes its consents back.

use crate::programs::{install_command, install_host};
use crate::service::{Assist, Budget, ChangeState, ULTRACODE_ENABLED, ULTRACODE_REASON, consent_scope};
use crate::turns::{SendContext, Selection};
use crate::types::{Mode, OwnSpec, ProfileEnv, ProviderId};
use crate::util::{blocking, valid_id};
use enigma_core::repos::valid_id as valid_repo_id;
use enigma_core::{Confirm, Ctx, EngineError, Registry, Result, Scope};
use enigma_term::TaskSpec;
use serde::{Deserialize, Deserializer};
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;

// ---- the arguments ----------------------------------------------------------------

/// `null` and a missing field are not the same: `Some(None)` is an explicit null.
fn double_option<'de, D, T>(d: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::deserialize(d)?))
}

fn repo_id(id: &str) -> Result<&str> {
    if valid_repo_id(id) { Ok(id) } else { Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\".")) }
}

fn profile_id(id: &str) -> Result<&str> {
    if id == "default" || valid_id("pf", id) { Ok(id) } else { Err(EngineError::invalid("A profile id is \"default\" or looks like \"pf_ab12cd34ef\".")) }
}

fn session_id(id: &str) -> Result<&str> {
    if valid_id("as", id) { Ok(id) } else { Err(EngineError::invalid("A session id looks like \"as_ab12cd34ef\".")) }
}

fn model_name(m: &str) -> Result<()> {
    let ok = !m.is_empty() && m.len() <= 80 && m.bytes().all(|b| b.is_ascii_alphanumeric() || b"._:/-[]".contains(&b));
    if ok { Ok(()) } else { Err(EngineError::invalid("A model name has 1 to 80 letters, digits and \"._:/-\".")) }
}

fn extra_names(list: &[String]) -> Result<()> {
    if list.len() > 20 || !list.iter().all(|n| crate::extras::extra_name_ok(n)) {
        return Err(EngineError::invalid("Name at most 20 skills or servers, each with letters, digits, \"-\" and \"_\"."));
    }
    Ok(())
}

fn size(cols: u32, rows: u32) -> Result<(u16, u16)> {
    if !(2..=500).contains(&cols) || !(1..=300).contains(&rows) {
        return Err(EngineError::invalid("A terminal has 2 to 500 columns and 1 to 300 rows."));
    }
    Ok((cols as u16, rows as u16))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Providers {
    #[serde(default)]
    refresh: bool,
    #[serde(default)]
    deep: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Consent {
    repo_id: String,
    provider: ProviderId,
    /// Which assistant of your own (the provider "own" only).
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    allow: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OwnAdd {
    name: String,
    spec: OwnSpec,
    /// The key of a model's address, for the vault.
    #[serde(default)]
    api_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OwnUpdate {
    profile_id: String,
    name: String,
    spec: OwnSpec,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AuthStatus {
    provider: ProviderId,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    refresh: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AuthKey {
    provider: ProviderId,
    #[serde(default)]
    profile_id: Option<String>,
    value: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Login {
    provider: ProviderId,
    #[serde(default)]
    profile_id: Option<String>,
    repo_id: String,
    cols: u32,
    rows: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Install {
    provider: ProviderId,
    repo_id: String,
    cols: u32,
    rows: u32,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileAdd {
    provider: ProviderId,
    name: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ProfileRemove {
    provider: ProviderId,
    profile_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BudgetArgs {
    provider: ProviderId,
    #[serde(default)]
    profile_id: Option<String>,
    daily_usd: Option<f64>,
    daily_tokens: Option<u64>,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct BudgetIn {
    #[serde(default, deserialize_with = "double_option")]
    max_usd: Option<Option<f64>>,
    #[serde(default, deserialize_with = "double_option")]
    max_tokens: Option<Option<u64>>,
}

impl BudgetIn {
    fn check(&self) -> Result<()> {
        let usd_ok = self.max_usd.flatten().is_none_or(|v| v > 0.0 && v <= 10_000.0);
        let tokens_ok = self.max_tokens.flatten().is_none_or(|v| v > 0 && v <= 1_000_000_000);
        if usd_ok && tokens_ok { Ok(()) } else { Err(EngineError::invalid("A budget is a cost up to $10,000 or up to a billion tokens.")) }
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Start {
    provider: ProviderId,
    repo_id: String,
    #[serde(default)]
    profile_id: Option<String>,
    #[serde(default)]
    model: Option<String>,
    #[serde(default)]
    effort: Option<String>,
    #[serde(default)]
    mode: Option<Mode>,
    #[serde(default)]
    commands: Option<bool>,
    #[serde(default)]
    ultracode: Option<bool>,
    #[serde(default)]
    budget: Option<BudgetIn>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Update {
    session_id: String,
    #[serde(default, deserialize_with = "double_option")]
    model: Option<Option<String>>,
    #[serde(default, deserialize_with = "double_option")]
    effort: Option<Option<String>>,
    #[serde(default)]
    mode: Option<Mode>,
    #[serde(default)]
    commands: Option<bool>,
    #[serde(default)]
    ultracode: Option<bool>,
    #[serde(default)]
    budget: Option<BudgetIn>,
    #[serde(default)]
    skills: Option<Vec<String>>,
    #[serde(default)]
    mcp: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SessionArg {
    session_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Fork {
    session_id: String,
    turn_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Sessions {
    #[serde(default)]
    repo_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SelectionIn {
    path: String,
    from: u64,
    to: u64,
    text: String,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ContextIn {
    #[serde(default)]
    files: Vec<String>,
    #[serde(default)]
    selection: Option<SelectionIn>,
    #[serde(default)]
    attachments: Vec<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Send {
    session_id: String,
    text: String,
    #[serde(default)]
    context: Option<ContextIn>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Attach {
    session_id: String,
    name: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Approve {
    session_id: String,
    request_id: String,
    decision: String,
    #[serde(default)]
    answers: Option<BTreeMap<String, String>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Mark {
    session_id: String,
    change_id: String,
    state: ChangeState,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Ledger {
    #[serde(default)]
    days: Option<u32>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct RepoArg {
    repo_id: String,
}

// ---- the words of the dialogs -----------------------------------------------------

/// Where the code goes, and how the program reads it, for the consent dialog.
fn consent_words(p: ProviderId) -> &'static str {
    match p {
        ProviderId::Claude => "Moss runs your own Claude Code. Claude can read the files of this project, but no secret files. The code goes to Anthropic under your Claude plan or your API key.",
        ProviderId::Chatgpt => "Moss runs your own Codex. Codex reads the files with its own commands, in its read-only sandbox with no network, and it can read other files of your user too. The code goes to OpenAI under your ChatGPT plan or your API key.",
        ProviderId::Antigravity => "Moss runs your own Antigravity CLI. Moss checks each read of Antigravity, so it reads no secret file, and a command runs only after you allow it. The code goes to Google through the Antigravity CLI, under your Google account.",
        // Each assistant of your own says it in its own words (`crate::own::consent_words`).
        ProviderId::Own => "",
    }
}

/// A key: 8 to 512 visible characters.
fn check_key(v: &str) -> Result<()> {
    if v.len() < 8 || v.len() > 512 || !v.bytes().all(|b| (0x21..=0x7e).contains(&b)) {
        return Err(EngineError::invalid("A key has 8 to 512 characters, with no spaces and no line breaks."));
    }
    Ok(())
}

/// The command of a program, as the dialogs show it.
fn shown_command(path: &std::path::Path, args: &[String]) -> String {
    let words: Vec<String> = std::iter::once(path.to_string_lossy().into_owned()).chain(args.iter().map(|a| crate::util::shell_quote(a))).collect();
    crate::util::cut(&words.join(" "), 600)
}

/// Ask before Moss may start a program as your assistant: the dialog shows what will run.
async fn ask_to_run(ctx: &Ctx, svc: &Assist, name: &str, spec: &OwnSpec) -> Result<()> {
    let OwnSpec::Agent { command, args } = spec else { return Ok(()) };
    let Some(path) = svc.programs.locate(command) else {
        return Err(EngineError::not_found(format!("Moss does not find \"{command}\" on this Mac.")));
    };
    ctx.core
        .ask(Confirm {
            title: "Run a program as your assistant".to_owned(),
            message: format!(
                "Let Moss start this program for each turn of \"{name}\"?\n\n{}\n\nIt runs as you, with its own sign-in, and speaks the Agent Client Protocol. What it asks of Moss goes through the checks of Moss; what it does by itself does not.",
                shown_command(&path, args)
            ),
            action: "Allow".to_owned(),
        })
        .await
}

/// The place where the code of an assistant of your own goes: when it changes, its consents end.
fn reach_of(spec: &Option<OwnSpec>) -> String {
    match spec {
        Some(OwnSpec::Agent { command, args }) => format!("agent:{command}\n{}", args.join("\n")),
        Some(OwnSpec::Model { base_url, .. }) => format!("model:{base_url}"),
        None => String::new(),
    }
}

fn own_json(row: &crate::store::ProfileRow) -> Value {
    json!({ "id": row.id, "provider": row.provider, "name": row.name, "createdAt": row.created_at, "own": row.own })
}

fn session_ultracode(want: Option<bool>) -> Result<()> {
    if want == Some(true) && !ULTRACODE_ENABLED {
        return Err(EngineError::unavailable(ULTRACODE_REASON));
    }
    Ok(())
}

fn provider_json(svc: &Assist, p: ProviderId, main: &crate::types::ProviderStatus, profiles: Vec<Value>) -> Value {
    let _ = svc;
    json!({
        "id": p,
        "name": p.name(),
        "installed": main.installed,
        "version": main.version,
        "install": main.install,
        "path": main.path,
        "models": main.models,
        "effortSource": main.effort_source,
        "problem": if main.installed { Value::Null } else { json!(main.problem) },
        "consentScope": consent_scope(p),
        "canFork": p.can_fork(),
        "modes": ["plan", "ask", "keep", "auto"],
        "ultracode": { "available": p == ProviderId::Claude && ULTRACODE_ENABLED, "reason": if p == ProviderId::Claude { json!(ULTRACODE_REASON) } else { Value::Null } },
        "profiles": profiles,
    })
}

pub(crate) fn register(r: &mut Registry, svc: &Arc<Assist>) {
    let s = svc.clone();
    r.add("assist.providers", move |_ctx: Ctx, a: Providers| {
        let svc = s.clone();
        async move {
            let mut tasks = Vec::new();
            for p in ProviderId::ALL {
                let svc = svc.clone();
                tasks.push(tokio::spawn(async move {
                    let rows = svc.profiles.list(Some(p));
                    let mut handles = Vec::new();
                    for row in &rows {
                        let (svc, id) = (svc.clone(), row.id.clone());
                        handles.push(tokio::spawn(async move { svc.provider_status(p, &id, a.refresh, a.deep).await }));
                    }
                    let mut profiles = Vec::new();
                    let mut main = None;
                    for (row, h) in rows.iter().zip(handles) {
                        let status = h.await.map_err(|_| EngineError::internal("A check of an assistant stopped."))??;
                        let (svc2, id) = (svc.clone(), row.id.clone());
                        let has_key = blocking(move || Ok(svc2.profiles.has_key(p, &id))).await.unwrap_or(false);
                        if row.id == crate::store::DEFAULT_PROFILE {
                            main = Some(status.clone());
                        }
                        let b = svc.settings.budget(p, &row.id);
                        let mut profile = json!({
                            "id": row.id, "name": row.name, "createdAt": row.created_at,
                            "hasKey": has_key, "auth": status.auth, "problem": status.problem,
                            "budget": { "dailyUsd": b.daily_usd, "dailyTokens": b.daily_tokens },
                        });
                        if row.own.is_some() {
                            profile["own"] = json!(row.own);
                            profile["installed"] = json!(status.installed);
                            profile["models"] = json!(status.models);
                        }
                        profiles.push(profile);
                    }
                    // Your own assistants have no default profile: the provider is there when you added one.
                    let main = match main {
                        Some(m) => m,
                        None if p == ProviderId::Own => {
                            let mut m = crate::own::status(&svc.programs, &ProfileEnv::default());
                            m.installed = !rows.is_empty();
                            if m.installed {
                                m.problem = None;
                            }
                            m
                        }
                        None => return Err(EngineError::internal("The default profile is missing.")),
                    };
                    Ok::<Value, EngineError>(provider_json(&svc, p, &main, profiles))
                }));
            }
            let mut providers = Vec::new();
            for t in tasks {
                providers.push(t.await.map_err(|_| EngineError::internal("A check of an assistant stopped."))??);
            }
            Ok(json!({ "providers": providers }))
        }
    });

    let s = svc.clone();
    r.add("assist.consent", move |ctx: Ctx, a: Consent| {
        let svc = s.clone();
        async move {
            let repo = ctx.core.repos.get(repo_id(&a.repo_id)?)?;
            let profile = profile_id(a.profile_id.as_deref().unwrap_or("default"))?.to_owned();
            // The consent of an assistant of your own is for that one: it must exist.
            let own = if a.provider == ProviderId::Own { Some(svc.profiles.get(ProviderId::Own, &profile)?) } else { None };
            if a.allow == Some(false) {
                svc.revoke_consent(&repo.id, a.provider, &profile)?;
                return Ok(json!({ "repoId": repo.id, "provider": a.provider, "profileId": profile, "granted": false }));
            }
            if !svc.has_consent(&repo.id, a.provider, &profile) {
                let (name, words) = match &own {
                    Some(row) => {
                        let (svc2, id) = (svc.clone(), profile.clone());
                        let has_key = blocking(move || Ok(svc2.profiles.has_key(ProviderId::Own, &id))).await.unwrap_or(false);
                        (row.name.clone(), crate::own::consent_words(row, has_key))
                    }
                    None => (a.provider.name().to_owned(), consent_words(a.provider).to_owned()),
                };
                ctx.core
                    .ask(Confirm {
                        title: format!("Allow {name} to read a project"),
                        message: format!("Allow {name} to read the code of \"{}\"?\n\n{words}", repo.name),
                        action: "Allow".to_owned(),
                    })
                    .await?;
                svc.grant_consent(&repo.id, a.provider, &profile)?;
            }
            Ok(json!({ "repoId": repo.id, "provider": a.provider, "profileId": profile, "granted": true }))
        }
    });

    let s = svc.clone();
    r.add("agent.consent", move |ctx: Ctx, a: RepoArg| {
        let svc = s.clone();
        async move {
            let repo = ctx.core.repos.get(repo_id(&a.repo_id)?)?;
            if !svc.has_consent(&repo.id, ProviderId::Claude, crate::store::DEFAULT_PROFILE) {
                ctx.core
                    .ask(Confirm {
                        title: "Allow Claude to read a project".to_owned(),
                        message: format!("Allow Claude to read the code of \"{}\"?\n\n{}", repo.name, consent_words(ProviderId::Claude)),
                        action: "Allow".to_owned(),
                    })
                    .await?;
                svc.grant_consent(&repo.id, ProviderId::Claude, crate::store::DEFAULT_PROFILE)?;
            }
            ctx.core.bus.publish("agent.consent", json!({ "repoId": repo.id }));
            Ok(json!({ "repoId": repo.id, "granted": true }))
        }
    });

    let s = svc.clone();
    r.add("assist.auth.status", move |_ctx: Ctx, a: AuthStatus| {
        let svc = s.clone();
        async move {
            let id = profile_id(a.profile_id.as_deref().unwrap_or("default"))?.to_owned();
            svc.profiles.get(a.provider, &id)?;
            let status = svc.provider_status(a.provider, &id, a.refresh, false).await?;
            let (svc2, id2, p) = (svc.clone(), id.clone(), a.provider);
            let has_key = blocking(move || Ok(svc2.profiles.has_key(p, &id2))).await.unwrap_or(false);
            Ok(json!({ "auth": status.auth, "installed": status.installed, "problem": status.problem, "hasKey": has_key }))
        }
    });

    let s = svc.clone();
    r.add("assist.auth.key", move |ctx: Ctx, a: AuthKey| {
        let svc = s.clone();
        async move {
            let id = profile_id(a.profile_id.as_deref().unwrap_or("default"))?.to_owned();
            let profile = svc.profiles.get(a.provider, &id)?;
            let name = a.provider.name();
            if let Some(v) = &a.value {
                // Antigravity signs in with Google only, so no dialog offers a key for it.
                if !a.provider.takes_key() {
                    return Err(EngineError::invalid("Antigravity signs in with Google. It takes no API key."));
                }
                if matches!(profile.own, Some(OwnSpec::Agent { .. })) {
                    return Err(EngineError::invalid("A program of your own signs in its own way. It takes no key from Moss."));
                }
                check_key(v)?;
            }
            // Where the key goes: the program, or the address of a model of your own.
            let goes_to = match &profile.own {
                Some(OwnSpec::Model { base_url, .. }) => crate::own::model::host_of(base_url),
                _ => format!("{} on this Mac", a.provider.program()),
            };
            let name = if a.provider == ProviderId::Own { profile.name.clone() } else { name.to_owned() };
            let ask = match &a.value {
                None => Confirm {
                    title: format!("Remove an API key for {name}"),
                    message: format!("Remove the API key of \"{}\" for {name} from the vault?", profile.name),
                    action: "Remove".to_owned(),
                },
                Some(_) => Confirm {
                    title: format!("Save an API key for {name}"),
                    message: format!(
                        "Save an API key for {name} (\"{}\") in the vault?\n\nMoss gives it only to {goes_to}. No call can read it back. Your code then goes to the account of this key.",
                        profile.name,
                    ),
                    action: "Save".to_owned(),
                },
            };
            ctx.core.ask(ask).await?;
            let (svc2, p, id2, value) = (svc.clone(), a.provider, id.clone(), a.value.clone());
            blocking(move || svc2.profiles.set_key(p, &id2, value.as_deref())).await?;
            svc.forget_status(a.provider);
            svc.forget_masker();
            ctx.core.bus.publish(
                "secret.changed",
                json!({ "name": crate::store::key_name(a.provider, &id), "action": if a.value.is_some() { "set" } else { "delete" } }),
            );
            Ok(json!({ "provider": a.provider, "profileId": id, "hasKey": a.value.is_some() }))
        }
    });

    let s = svc.clone();
    r.add("assist.auth.login", move |ctx: Ctx, a: Login| {
        let svc = s.clone();
        async move {
            let id = profile_id(a.profile_id.as_deref().unwrap_or("default"))?.to_owned();
            repo_id(&a.repo_id)?;
            let (cols, rows) = size(a.cols, a.rows)?;
            svc.profiles.get(a.provider, &id)?;
            // The terminal never gets the API key: only the folder of the profile.
            let mut profile = svc.env_of(a.provider, &id).await?;
            profile.api_key = None;
            // The program is an absolute path: a task does not read your shell files for a PATH.
            let spec = match a.provider {
                ProviderId::Claude => crate::claude::login_spec(&svc.programs, &profile),
                ProviderId::Chatgpt => crate::codex::login_spec(&svc.programs, &profile),
                ProviderId::Antigravity => crate::antigravity::login_spec(&svc.programs, &profile),
                ProviderId::Own => return Err(EngineError::invalid("An assistant of your own signs in its own way, outside Moss.")),
            };
            let Some((program, args, env)) = spec else {
                return Err(EngineError::not_found(format!("{} is not installed.", a.provider.program())));
            };
            svc.forget_status(a.provider);
            let task = TaskSpec {
                id: format!("assist:{}:{id}:login", a.provider.as_str()),
                name: format!("Sign in to {}", a.provider.name()),
                program: program.to_string_lossy().into_owned(),
                args,
                env,
            };
            svc.terms.open_task(&ctx, &a.repo_id, task, cols, rows).await
        }
    });

    let s = svc.clone();
    r.add("assist.install", move |ctx: Ctx, a: Install| {
        let svc = s.clone();
        async move {
            if a.provider == ProviderId::Own {
                return Err(EngineError::invalid("Moss installs only Claude Code, Codex and the Antigravity CLI. Install your own program yourself."));
            }
            let repo = ctx.core.require(repo_id(&a.repo_id)?, Scope::Shell)?;
            let (cols, rows) = size(a.cols, a.rows)?;
            let program = a.provider.program();
            let command = install_command(a.provider);
            ctx.core
                .ask(Confirm {
                    title: format!("Install {program}"),
                    message: format!(
                        "Install {program} with its official command?\n\n{command}\n\nThe command gets the program from {} and runs in a terminal of \"{}\". Moss does not bundle it.",
                        install_host(a.provider),
                        repo.name
                    ),
                    action: "Install".to_owned(),
                })
                .await?;
            svc.forget_status(a.provider);
            let task = TaskSpec {
                id: format!("assist:{}:install", a.provider.as_str()),
                name: format!("Install {program}"),
                program: "/bin/sh".to_owned(),
                args: vec!["-c".to_owned(), command.to_owned()],
                env: Vec::new(),
            };
            svc.terms.open_task(&ctx, &a.repo_id, task, cols, rows).await
        }
    });

    let s = svc.clone();
    r.add("assist.profile.add", move |_ctx: Ctx, a: ProfileAdd| {
        let svc = s.clone();
        async move {
            if a.name.is_empty() || a.name.chars().count() > 40 {
                return Err(EngineError::invalid("A profile name has 1 to 40 characters."));
            }
            let row = svc.profiles.add(a.provider, &a.name)?;
            Ok(json!({ "profile": { "id": row.id, "provider": row.provider, "name": row.name, "createdAt": row.created_at } }))
        }
    });

    let s = svc.clone();
    r.add("assist.own.add", move |ctx: Ctx, a: OwnAdd| {
        let svc = s.clone();
        async move {
            if a.name.trim().is_empty() || a.name.chars().count() > 40 {
                return Err(EngineError::invalid("A name has 1 to 40 characters."));
            }
            let spec = crate::own::check_spec(a.spec)?;
            if let Some(k) = &a.api_key {
                if !matches!(spec, OwnSpec::Model { .. }) {
                    return Err(EngineError::invalid("A program of your own signs in its own way. It takes no key from Moss."));
                }
                check_key(k)?;
            }
            ask_to_run(&ctx, &svc, a.name.trim(), &spec).await?;
            if let (Some(_), OwnSpec::Model { base_url, .. }) = (&a.api_key, &spec) {
                ctx.core
                    .ask(Confirm {
                        title: format!("Save an API key for {}", a.name.trim()),
                        message: format!(
                            "Save the key of {} in the vault?\n\nMoss gives it only to that address. No call can read it back.",
                            crate::own::model::host_of(base_url)
                        ),
                        action: "Save".to_owned(),
                    })
                    .await?;
            }
            let (svc2, name, spec2, key) = (svc.clone(), a.name.clone(), spec.clone(), a.api_key.clone());
            let row = blocking(move || {
                let row = svc2.profiles.add_own(&name, spec2)?;
                if let Some(k) = key.as_deref() {
                    svc2.profiles.set_key(ProviderId::Own, &row.id, Some(k))?;
                }
                Ok(row)
            })
            .await?;
            svc.forget_status(ProviderId::Own);
            if a.api_key.is_some() {
                svc.forget_masker();
            }
            Ok(json!({ "profile": own_json(&row) }))
        }
    });

    let s = svc.clone();
    r.add("assist.own.update", move |ctx: Ctx, a: OwnUpdate| {
        let svc = s.clone();
        async move {
            let id = profile_id(&a.profile_id)?.to_owned();
            if a.name.trim().is_empty() || a.name.chars().count() > 40 {
                return Err(EngineError::invalid("A name has 1 to 40 characters."));
            }
            let before = svc.profiles.get(ProviderId::Own, &id)?;
            let spec = crate::own::check_spec(a.spec)?;
            let moved = reach_of(&before.own) != reach_of(&Some(spec.clone()));
            if moved {
                ask_to_run(&ctx, &svc, a.name.trim(), &spec).await?;
            }
            let (svc2, id2, name, spec2) = (svc.clone(), id.clone(), a.name.clone(), spec);
            let row = blocking(move || svc2.profiles.update_own(&id2, &name, spec2)).await?;
            // The code would go elsewhere now: each project asks again.
            if moved {
                svc.forget_own(&id)?;
            }
            svc.forget_status(ProviderId::Own);
            Ok(json!({ "profile": own_json(&row), "consentsEnded": moved }))
        }
    });

    let s = svc.clone();
    r.add("assist.profile.remove", move |ctx: Ctx, a: ProfileRemove| {
        let svc = s.clone();
        async move {
            let id = profile_id(&a.profile_id)?.to_owned();
            let profile = svc.profiles.get(a.provider, &id)?;
            ctx.core
                .ask(Confirm {
                    title: "Remove a profile".to_owned(),
                    message: format!("Remove the profile \"{}\" of {}?\n\nIts sign-in, its sessions and its API key go away.", profile.name, a.provider.name()),
                    action: "Remove".to_owned(),
                })
                .await?;
            let (svc2, p, id2) = (svc.clone(), a.provider, id.clone());
            blocking(move || svc2.profiles.remove(p, &id2)).await?;
            if a.provider == ProviderId::Own {
                svc.forget_own(&id)?;
            }
            svc.forget_status(a.provider);
            svc.forget_masker();
            Ok(json!({ "removed": true }))
        }
    });

    let s = svc.clone();
    r.add("assist.budget", move |_ctx: Ctx, a: BudgetArgs| {
        let svc = s.clone();
        async move {
            let id = profile_id(a.profile_id.as_deref().unwrap_or("default"))?.to_owned();
            if a.daily_usd.is_some_and(|v| !(v > 0.0 && v <= 10_000.0)) || a.daily_tokens.is_some_and(|v| v == 0 || v > 1_000_000_000) {
                return Err(EngineError::invalid("A budget is a cost up to $10,000 or up to a billion tokens."));
            }
            svc.profiles.get(a.provider, &id)?;
            let budget = crate::store::DailyBudget { daily_usd: a.daily_usd, daily_tokens: a.daily_tokens };
            svc.settings.set_budget(a.provider, &id, budget.clone())?;
            Ok(json!({ "budget": { "dailyUsd": budget.daily_usd, "dailyTokens": budget.daily_tokens } }))
        }
    });

    let s = svc.clone();
    r.add("assist.session.start", move |ctx: Ctx, a: Start| {
        let svc = s.clone();
        async move {
            let repo = ctx.core.repos.get(repo_id(&a.repo_id)?)?;
            if let Some(id) = &a.profile_id {
                profile_id(id)?;
            }
            if let Some(m) = &a.model {
                model_name(m)?;
            }
            session_ultracode(a.ultracode)?;
            let budget = match &a.budget {
                Some(b) => {
                    b.check()?;
                    Budget { max_usd: b.max_usd.flatten(), max_tokens: b.max_tokens.flatten() }
                }
                None => Budget::default(),
            };
            let session = svc.start(a.provider, &repo.id, a.profile_id, a.model, a.effort, a.mode, a.commands == Some(true), budget).await?;
            Ok(json!({ "session": session }))
        }
    });

    let s = svc.clone();
    r.add("assist.session.update", move |ctx: Ctx, a: Update| {
        let svc = s.clone();
        async move {
            let sid = session_id(&a.session_id)?.to_owned();
            if let Some(Some(m)) = &a.model {
                model_name(m)?;
            }
            if let Some(b) = &a.budget {
                b.check()?;
            }
            for list in [&a.skills, &a.mcp].into_iter().flatten() {
                extra_names(list)?;
            }
            session_ultracode(a.ultracode)?;
            // A skill or a server that goes on asks you, with the command that runs and the host.
            if a.skills.is_some() || a.mcp.is_some() {
                let (provider, lines) = svc.turns_on(&sid, a.skills.as_deref(), a.mcp.as_deref()).await?;
                if !lines.is_empty() {
                    let name = provider.name();
                    ctx.core
                        .ask(Confirm {
                            title: format!("Turn on tools for {name}"),
                            message: format!(
                                "Turn these on for this chat with {name}?\n\n{}\n\nEach use asks you first. The text of a skill and the answers of a server go to {name}.",
                                lines.join("\n")
                            ),
                            action: "Turn on".to_owned(),
                        })
                        .await?;
                }
                svc.set_extras(&sid, a.skills.clone(), a.mcp.clone()).await?;
            }
            let budget = a.budget.map(|b| Budget { max_usd: b.max_usd.flatten(), max_tokens: b.max_tokens.flatten() });
            let session = svc.update(&sid, a.model, a.effort, a.mode, a.commands, budget).await?;
            Ok(json!({ "session": session }))
        }
    });

    let s = svc.clone();
    r.add("assist.extras", move |_ctx: Ctx, a: SessionArg| {
        let svc = s.clone();
        async move { svc.extras_view(session_id(&a.session_id)?).await }
    });

    let s = svc.clone();
    r.add("assist.session.fork", move |_ctx: Ctx, a: Fork| {
        let svc = s.clone();
        async move {
            if !valid_id("at", &a.turn_id) {
                return Err(EngineError::invalid("A turn id looks like \"at_ab12cd34ef\"."));
            }
            Ok(json!({ "session": svc.fork(session_id(&a.session_id)?, &a.turn_id).await? }))
        }
    });

    let s = svc.clone();
    r.add("assist.session.close", move |_ctx: Ctx, a: SessionArg| {
        let svc = s.clone();
        async move {
            svc.close(session_id(&a.session_id)?).await?;
            Ok(json!({ "closed": true }))
        }
    });

    let s = svc.clone();
    r.add("assist.sessions", move |_ctx: Ctx, a: Sessions| {
        let svc = s.clone();
        async move {
            if let Some(id) = &a.repo_id {
                repo_id(id)?;
            }
            Ok(json!({ "sessions": svc.list(a.repo_id.as_deref()) }))
        }
    });

    let s = svc.clone();
    r.add("assist.session.get", move |_ctx: Ctx, a: SessionArg| {
        let svc = s.clone();
        async move { svc.get(session_id(&a.session_id)?).await }
    });

    let s = svc.clone();
    r.add("assist.send", move |_ctx: Ctx, a: Send| {
        let svc = s.clone();
        async move {
            let sid = session_id(&a.session_id)?.to_owned();
            if a.text.is_empty() || a.text.len() > 64 * 1024 {
                return Err(EngineError::invalid("A message has 1 to 65536 bytes."));
            }
            let c = a.context.unwrap_or_default();
            if c.files.len() > 20 || c.files.iter().any(|f| f.is_empty() || f.len() > 500) {
                return Err(EngineError::invalid("Point at most 20 files, each with a path of 1 to 500 characters."));
            }
            if c.attachments.len() > 20 || !c.attachments.iter().all(|id| valid_id("fd", id)) {
                return Err(EngineError::invalid("An attachment id looks like \"fd_ab12cd34\"."));
            }
            let selection = match c.selection {
                Some(s) if s.path.is_empty() || s.path.len() > 500 || s.from < 1 || s.to < 1 || s.text.len() > 20_000 => {
                    return Err(EngineError::invalid("A selection has a path, lines from 1 and at most 20000 bytes of text."));
                }
                Some(s) => Some(Selection { path: s.path, from: s.from, to: s.to, text: s.text }),
                None => None,
            };
            svc.send(&sid, &a.text, SendContext { files: c.files, selection, attachments: c.attachments }).await
        }
    });

    let s = svc.clone();
    r.add("assist.attach", move |_ctx: Ctx, a: Attach| {
        let svc = s.clone();
        async move {
            use base64::Engine;
            let sid = session_id(&a.session_id)?.to_owned();
            if a.name.is_empty() || a.name.len() > 200 || a.data.len() > 14 * 1024 * 1024 {
                return Err(EngineError::invalid("A dropped file has a name of 1 to 200 characters and at most 10 MB."));
            }
            let data = base64::engine::general_purpose::STANDARD
                .decode(a.data.as_bytes())
                .map_err(|_| EngineError::invalid("This is not base64."))?;
            svc.attach(&sid, &a.name, data).await
        }
    });

    let s = svc.clone();
    r.add("assist.approve", move |_ctx: Ctx, a: Approve| {
        let svc = s.clone();
        async move {
            let sid = session_id(&a.session_id)?.to_owned();
            if !valid_id("rq", &a.request_id) {
                return Err(EngineError::invalid("A request id looks like \"rq_ab12cd34ef\"."));
            }
            if !["allow", "allow-session", "deny"].contains(&a.decision.as_str()) {
                return Err(EngineError::invalid("A decision is \"allow\", \"allow-session\" or \"deny\"."));
            }
            if a.answers.as_ref().is_some_and(|m| m.len() > 8 || m.iter().any(|(k, v)| k.len() > 600 || v.len() > 4000)) {
                return Err(EngineError::invalid("At most 8 answers, each of at most 4000 characters."));
            }
            svc.answer(&sid, &a.request_id, &a.decision, a.answers).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let s = svc.clone();
    r.add("assist.cancel", move |_ctx: Ctx, a: SessionArg| {
        let svc = s.clone();
        async move {
            let sid = session_id(&a.session_id)?.to_owned();
            svc.row(&sid)?;
            Ok(json!({ "cancelled": svc.cancel(&sid) }))
        }
    });

    let s = svc.clone();
    r.add("assist.change.mark", move |_ctx: Ctx, a: Mark| {
        let svc = s.clone();
        async move {
            if !valid_id("sg", &a.change_id) {
                return Err(EngineError::invalid("A change id looks like \"sg_ab12cd34ef\"."));
            }
            if a.state == ChangeState::Waiting {
                return Err(EngineError::invalid("A change is marked \"kept\" or \"skipped\"."));
            }
            svc.mark_change(session_id(&a.session_id)?, &a.change_id, a.state).await?;
            Ok(json!({ "ok": true }))
        }
    });

    let s = svc.clone();
    r.add("assist.ledger", move |_ctx: Ctx, a: Ledger| {
        let svc = s.clone();
        async move {
            let count = a.days.unwrap_or(14);
            if !(1..=90).contains(&count) {
                return Err(EngineError::invalid("Ask for 1 to 90 days."));
            }
            let mine: std::collections::HashSet<String> = svc.list(None).iter().filter_map(|s| s["id"].as_str().map(str::to_owned)).collect();
            let core = svc.core.clone();
            let (totals, sent) = blocking(move || {
                let ledger = crate::ledger::Ledger::new(&core);
                let totals = ledger.totals(count as usize);
                let sent: Vec<Value> = ledger
                    .recent(count as usize)
                    .into_iter()
                    .filter(|r| mine.contains(&r.session_id) && !r.files.is_empty())
                    .map(|r| json!({ "at": r.at, "provider": r.provider, "profileId": r.profile_id, "repoId": r.repo_id, "sessionId": r.session_id, "files": r.files }))
                    .collect();
                Ok((totals, sent))
            })
            .await?;
            Ok(json!({ "days": totals, "sent": sent }))
        }
    });
}
