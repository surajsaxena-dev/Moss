//! The state of Claude Code: where it is, its version, who signed in, and its models with the
//! thinking levels of each model.
//!
//! - Moss has no login of its own. It reads only what `claude --version` and
//!   `claude auth status --json` print, and from `.claude.json` of the config folder these
//!   named fields only: `oauthAccount.accountUuid`, `organizationUuid`, `emailAddress` and
//!   `organizationName`. It never reads a token.
//! - **The models and their levels come from Claude Code itself**: the `initialize` request of
//!   the control protocol answers with the models, and for each one `supportsEffort` and
//!   `supportedEffortLevels`. The request sends no prompt, so it uses no tokens.
//! - When that request fails (or answers with no model) the list is not empty all the same: it is
//!   built from `claude --help` (the aliases that `--model` names, and the levels that `--effort`
//!   names).

use super::proc::{ControlHandler, Proc, ProcOptions};
use super::run::claude_env;
use crate::programs::{Programs, install_command};
use crate::types::{Auth, ModelChoice, ProfileEnv, ProviderId, ProviderStatus, mask_email};
use crate::util::{now_iso, run_capture};
use regex::Regex;
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

const MODELS_TTL: Duration = Duration::from_secs(10 * 60);

/// The models that Claude Code told, for each config folder, for ten minutes.
#[derive(Default)]
pub struct ModelCache {
    list: Mutex<HashMap<String, (Instant, Vec<ModelChoice>)>>,
    help: Mutex<HashMap<PathBuf, Arc<Help>>>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Help {
    /// The levels that `--effort` names.
    pub levels: Vec<String>,
    /// The aliases that `--model` names.
    pub aliases: Vec<String>,
}

static RE_LEVELS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"--effort <[a-z]+>[\s\S]*?\(([a-z, ]+)\)").expect("regex"));
static RE_ALIAS_BLOCK: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"--model <[a-z]+>([\s\S]*?)\n\s*(?:-[a-zA-Z-]|--)").expect("regex"));
static RE_QUOTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"'([A-Za-z0-9][A-Za-z0-9._-]*)'").expect("regex"));
static RE_VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\d+\.\d+\.\d+)").expect("regex"));

/// The levels and the aliases in the text of `claude --help`.
pub fn parse_help(text: &str) -> Help {
    let levels = RE_LEVELS
        .captures(text)
        .map(|c| c[1].split(',').map(|s| s.trim().to_owned()).filter(|s| !s.is_empty()).collect())
        .unwrap_or_default();
    let aliases = RE_ALIAS_BLOCK
        .captures(text)
        .map(|c| {
            let block = c[1].split_whitespace().collect::<Vec<_>>().join(" ");
            // The aliases are the quoted words before "or a model's full name".
            let upto = block.find("full name").map_or(block.as_str(), |at| &block[..at]);
            let mut seen: Vec<String> = Vec::new();
            for q in RE_QUOTED.captures_iter(upto) {
                let name = q[1].to_owned();
                if !seen.contains(&name) {
                    seen.push(name);
                }
            }
            seen
        })
        .unwrap_or_default();
    Help { levels, aliases }
}

/// The models of the `initialize` answer. `fallback_levels` are for a model that supports a
/// thinking level and does not name them.
pub fn models_from_initialize(models: &Value, fallback_levels: &[String]) -> Vec<ModelChoice> {
    let Some(list) = models.as_array() else { return Vec::new() };
    list.iter()
        .filter_map(|m| {
            let value = m["value"].as_str()?.to_owned();
            let named: Vec<String> = m["supportedEffortLevels"]
                .as_array()
                .map(|l| l.iter().filter_map(|v| v.as_str().map(str::to_owned)).collect())
                .unwrap_or_default();
            let supports = m["supportsEffort"].as_bool().unwrap_or(!named.is_empty());
            let efforts = if !named.is_empty() {
                named
            } else if supports {
                fallback_levels.to_vec()
            } else {
                Vec::new()
            };
            Some(ModelChoice {
                name: m["displayName"].as_str().unwrap_or(&value).to_owned(),
                description: m["description"].as_str().unwrap_or("").to_owned(),
                value,
                efforts,
                default_effort: None,
            })
        })
        .collect()
}

/// The models that the help of Claude Code names: the usual model and one for each alias.
pub fn models_from_help(help: &Help) -> Vec<ModelChoice> {
    let mut out = vec![ModelChoice {
        value: "default".to_owned(),
        name: "Default".to_owned(),
        description: "The usual model of your Claude Code".to_owned(),
        efforts: help.levels.clone(),
        default_effort: None,
    }];
    for alias in &help.aliases {
        let mut name = alias.clone();
        if let Some(first) = name.get_mut(..1) {
            first.make_ascii_uppercase();
        }
        out.push(ModelChoice {
            value: alias.clone(),
            name,
            description: format!("The latest \"{alias}\" model"),
            efforts: help.levels.clone(),
            default_effort: None,
        });
    }
    out
}

/// What `claude auth status --json` tells.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AuthJson {
    pub logged_in: bool,
    pub auth_method: Option<String>,
    pub api_provider: Option<String>,
    pub email: Option<String>,
    pub org_name: Option<String>,
    pub subscription_type: Option<String>,
}

pub fn parse_auth(text: &str) -> Option<AuthJson> {
    let v: Value = serde_json::from_str(text.trim()).ok()?;
    let s = |k: &str| v[k].as_str().map(str::to_owned);
    Some(AuthJson {
        logged_in: v["loggedIn"] == true,
        auth_method: s("authMethod"),
        api_provider: s("apiProvider"),
        email: s("email"),
        org_name: s("orgName"),
        subscription_type: s("subscriptionType"),
    })
}

/// The named fields that Moss reads of `.claude.json`. Nothing else is kept.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Account {
    pub account_id: Option<String>,
    pub org_id: Option<String>,
    pub email: Option<String>,
    pub org_name: Option<String>,
}

#[derive(Deserialize, Default)]
struct ClaudeJson {
    #[serde(rename = "oauthAccount", default)]
    oauth_account: Option<OAuth>,
}

#[derive(Deserialize, Default)]
struct OAuth {
    #[serde(rename = "accountUuid", default)]
    account_uuid: Option<String>,
    #[serde(rename = "organizationUuid", default)]
    organization_uuid: Option<String>,
    #[serde(rename = "emailAddress", default)]
    email_address: Option<String>,
    #[serde(rename = "organizationName", default)]
    organization_name: Option<String>,
}

/// The account of a config folder (`CLAUDE_CONFIG_DIR`, or your home folder).
pub fn read_account(config_dir: Option<&Path>, user_home: &Path) -> Account {
    let file = config_dir.unwrap_or(user_home).join(".claude.json");
    let Ok(meta) = std::fs::metadata(&file) else { return Account::default() };
    if meta.len() > 20 * 1024 * 1024 {
        return Account::default();
    }
    let Ok(bytes) = std::fs::read(&file) else { return Account::default() };
    let clean = |v: Option<String>| v.filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control));
    match serde_json::from_slice::<ClaudeJson>(&bytes).ok().and_then(|j| j.oauth_account) {
        Some(o) => Account {
            account_id: clean(o.account_uuid),
            org_id: clean(o.organization_uuid),
            email: clean(o.email_address),
            org_name: clean(o.organization_name),
        },
        None => Account::default(),
    }
}

/// The environment of a profile for Claude Code: its config folder, or its API key.
pub fn profile_env(profile: &ProfileEnv) -> Vec<(String, String)> {
    let mut env = Vec::new();
    if let Some(home) = &profile.home {
        env.push(("CLAUDE_CONFIG_DIR".to_owned(), home.to_string_lossy().into_owned()));
    }
    if let Some(key) = &profile.api_key {
        env.push(("ANTHROPIC_API_KEY".to_owned(), key.clone()));
    }
    env
}

impl ModelCache {
    async fn help(&self, claude: &Path, home: &Path) -> Arc<Help> {
        if let Some(h) = self.help.lock().unwrap_or_else(|e| e.into_inner()).get(claude) {
            return h.clone();
        }
        let env = claude_env(claude, home, &[]);
        let help = match run_capture(claude, &["--help"], &env, home, Duration::from_secs(10)).await {
            Some(c) => parse_help(&c.stdout),
            None => Help::default(),
        };
        let help = Arc::new(help);
        self.help.lock().unwrap_or_else(|e| e.into_inner()).insert(claude.to_path_buf(), help.clone());
        help
    }

    /// Ask Claude Code for its models (`initialize`). It sends no prompt, so it uses no tokens.
    async fn probe(&self, claude: &Path, home: &Path, profile: &ProfileEnv, scratch: &Path, levels: &[String]) -> Vec<ModelChoice> {
        let _ = std::fs::create_dir_all(scratch);
        let args: Vec<String> = [
            "--output-format", "stream-json", "--verbose", "--input-format", "stream-json", "--tools", "",
            "--permission-mode", "dontAsk", "--setting-sources=", "--strict-mcp-config", "--no-session-persistence",
        ]
        .iter()
        .map(|s| (*s).to_owned())
        .collect();
        let handler: ControlHandler = Arc::new(|_, _| Box::pin(async { Err("Moss answers no request here.".to_owned()) }));
        let Ok(spawned) = Proc::spawn(
            ProcOptions { path: claude.to_path_buf(), args, env: claude_env(claude, home, &profile_env(profile)), cwd: scratch.to_path_buf() },
            handler,
        ) else {
            return Vec::new();
        };
        let answer = spawned.proc.request(json!({ "subtype": "initialize", "skills": [] }), Duration::from_secs(25)).await;
        spawned.proc.end_input().await;
        spawned.proc.kill();
        match answer {
            Ok(v) => models_from_initialize(&v["models"], levels),
            Err(e) => {
                tracing::debug!(error = %cut_for_log(&e), "the model probe of Claude Code failed");
                Vec::new()
            }
        }
    }

    /// The models: the list that Claude Code told (cached ten minutes) when `deep`, else the cache
    /// or the list of the help. Never empty for a Claude Code that is signed in.
    pub async fn models(&self, claude: &Path, home: &Path, profile: &ProfileEnv, scratch: &Path, deep: bool) -> (Vec<ModelChoice>, &'static str) {
        let key = profile.home.as_ref().map_or_else(|| "default".to_owned(), |h| h.to_string_lossy().into_owned());
        let cached = self.list.lock().unwrap_or_else(|e| e.into_inner()).get(&key).filter(|(at, _)| at.elapsed() < MODELS_TTL).cloned();
        if let Some((_, list)) = cached {
            return (list, "initialize");
        }
        let help = self.help(claude, home).await;
        if deep {
            let list = self.probe(claude, home, profile, scratch, &help.levels).await;
            if !list.is_empty() {
                self.list.lock().unwrap_or_else(|e| e.into_inner()).insert(key, (Instant::now(), list.clone()));
                return (list, "initialize");
            }
        }
        (models_from_help(&help), "help")
    }
}

fn cut_for_log(s: &str) -> String {
    crate::util::cut(s, 120)
}

pub async fn version(claude: &Path, home: &Path) -> Option<String> {
    let env = claude_env(claude, home, &[]);
    let out = run_capture(claude, &["--version"], &env, home, Duration::from_secs(10)).await?;
    RE_VERSION.captures(&out.stdout).map(|c| c[1].to_owned())
}

fn missing(problem: &str) -> ProviderStatus {
    ProviderStatus {
        installed: false,
        path: None,
        version: None,
        auth: Auth::default(),
        install: install_command(ProviderId::Claude).to_owned(),
        models: Vec::new(),
        problem: Some(problem.to_owned()),
        checked_at: now_iso(),
        effort_source: "none",
    }
}

/// The state of Claude Code for one profile.
pub async fn status(programs: &Programs, cache: &ModelCache, profile: &ProfileEnv, scratch: &Path, deep: bool) -> ProviderStatus {
    let Some(path) = programs.find(ProviderId::Claude) else { return missing("Claude Code is not installed.") };
    let home = &programs.home;
    let Some(version) = version(&path, home).await else { return missing("Claude Code did not start.") };
    let base = |auth: Auth, models: Vec<ModelChoice>, problem: Option<String>, source: &'static str| ProviderStatus {
        installed: true,
        path: Some(path.to_string_lossy().into_owned()),
        version: Some(version.clone()),
        auth,
        install: install_command(ProviderId::Claude).to_owned(),
        models,
        problem,
        checked_at: now_iso(),
        effort_source: source,
    };
    let env = claude_env(&path, home, &profile_env(profile));
    let auth = run_capture(&path, &["auth", "status", "--json"], &env, home, Duration::from_secs(15))
        .await
        .and_then(|c| parse_auth(&c.stdout));
    let Some(auth) = auth.filter(|a| a.logged_in) else {
        return base(Auth::default(), Vec::new(), Some("Sign in to Claude Code first.".to_owned()), "none");
    };
    let plan = auth.subscription_type.clone();
    let via_account = auth.auth_method.as_deref() == Some("claude.ai") || (auth.auth_method.is_none() && plan.is_some());
    // A plan that is known not to include Claude Code. An unknown plan name goes on: a new plan
    // of Anthropic must not shut Claude out of Moss.
    if via_account && profile.api_key.is_none() && plan.as_deref().is_some_and(|p| p.eq_ignore_ascii_case("free")) {
        let auth = Auth { signed_in: false, method: Some("subscription"), plan: plan.clone(), ..Auth::default() };
        return base(auth, Vec::new(), Some("Your Claude plan (free) does not include Claude Code.".to_owned()), "none");
    }
    let account = read_account(profile.home.as_deref(), home);
    let email = auth.email.clone().or(account.email.clone());
    let auth_out = Auth {
        signed_in: true,
        method: Some(if profile.api_key.is_some() || auth.auth_method.as_deref().is_some_and(|m| m != "claude.ai") { "apiKey" } else { "subscription" }),
        plan,
        account: email.as_deref().map(mask_email),
        email,
        account_id: account.account_id,
        org_id: account.org_id,
        org: auth.org_name.clone().or(account.org_name),
    };
    let (models, source) = cache.models(&path, home, profile, scratch, deep).await;
    base(auth_out, models, None, source)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HELP: &str = "  --effort <level>                      Effort level for the current session\n                                        (low, medium, high, xhigh, max)\n  --environment <environment_id>        Create a new cloud session\n  --model <model>                       Model for the current session. Use an\n                                        alias for the latest model (e.g.\n                                        'fable', 'opus', or 'sonnet') or a\n                                        model's full name.\n  -n, --name <name>                     Set a display name\n";

    #[test]
    fn levels_and_aliases_come_from_the_help() {
        let h = parse_help(HELP);
        assert_eq!(h.levels, ["low", "medium", "high", "xhigh", "max"]);
        assert_eq!(h.aliases, ["fable", "opus", "sonnet"]);
        assert_eq!(parse_help("nothing here"), Help::default());
    }

    #[test]
    fn the_list_of_the_help_is_never_empty() {
        let models = models_from_help(&parse_help(HELP));
        assert_eq!(models.len(), 4);
        assert_eq!(models[0].value, "default");
        assert_eq!(models[2].name, "Opus");
        assert!(models.iter().all(|m| m.efforts.len() == 5));
        // Even a help that names nothing leaves the usual model.
        assert_eq!(models_from_help(&Help::default()).len(), 1);
    }

    #[test]
    fn the_levels_of_each_model_come_from_initialize() {
        let models = json!([
            { "value": "default", "displayName": "Default", "description": "Use the default", "supportsEffort": true, "supportedEffortLevels": ["low", "medium", "high"] },
            { "value": "opus", "displayName": "Opus", "description": "Big", "supportsEffort": true, "supportedEffortLevels": ["low", "medium", "high", "xhigh", "max"] },
            { "value": "haiku", "displayName": "Haiku", "description": "Small", "supportsEffort": false },
            { "value": "odd", "supportsEffort": true },
            { "displayName": "no value" }
        ]);
        let list = models_from_initialize(&models, &["low".to_owned(), "high".to_owned()]);
        assert_eq!(list.len(), 4);
        assert_eq!(list[0].efforts, ["low", "medium", "high"]);
        assert_eq!(list[1].efforts.len(), 5);
        assert!(list[2].efforts.is_empty(), "a model with no thinking has no level");
        assert_eq!(list[3].efforts, ["low", "high"], "supports a level but names none: the levels of the help");
        assert_eq!(list[3].name, "odd");
    }

    #[test]
    fn auth_and_account() {
        let a = parse_auth(r#"{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty","email":"sam@example.com","orgName":"Acme","subscriptionType":"max"}"#).unwrap();
        assert!(a.logged_in && a.subscription_type.as_deref() == Some("max"));
        assert!(parse_auth("not json").is_none());
        assert!(!parse_auth(r#"{"loggedIn":false}"#).unwrap().logged_in);
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join(".claude.json"),
            r#"{"oauthAccount":{"accountUuid":"acc-1","organizationUuid":"org-1","emailAddress":"sam@example.com","organizationName":"Acme","accessToken":"SHOULD-NOT-BE-READ"},"projects":{"x":{}},"userID":"u"}"#,
        )
        .unwrap();
        let acc = read_account(Some(dir.path()), Path::new("/nowhere"));
        assert_eq!(acc, Account { account_id: Some("acc-1".into()), org_id: Some("org-1".into()), email: Some("sam@example.com".into()), org_name: Some("Acme".into()) });
        assert_eq!(read_account(None, dir.path()).account_id.as_deref(), Some("acc-1"));
        assert_eq!(read_account(Some(Path::new("/nowhere")), Path::new("/nowhere")), Account::default());
        std::fs::write(dir.path().join(".claude.json"), "{ broken").unwrap();
        assert_eq!(read_account(Some(dir.path()), Path::new("/x")), Account::default());
    }

    #[test]
    fn the_profile_environment() {
        let env = profile_env(&ProfileEnv { home: Some(PathBuf::from("/p")), api_key: Some("k".to_owned()), own: None });
        assert_eq!(env, [("CLAUDE_CONFIG_DIR".to_owned(), "/p".to_owned()), ("ANTHROPIC_API_KEY".to_owned(), "k".to_owned())]);
        assert!(profile_env(&ProfileEnv::default()).is_empty());
    }
}
