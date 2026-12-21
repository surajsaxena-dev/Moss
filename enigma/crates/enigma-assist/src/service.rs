//! The assistant panels of Moss: sessions with Claude, ChatGPT (Codex) or Antigravity, each in one
//! project. The calls are in `calls.rs`; the work is here.
//!
//! - A turn needs the consent of the provider for the project ("claude", "chatgpt" or
//!   "antigravity"). Each consent says where the code goes.
//! - **Enigma decides, never the assistant.** The session has a mode (Plan, Ask, Keep, Auto), and
//!   each call of the assistant goes through the guard and the mode:
//!   a change is a proposal that waits for you (Ask), or is written through the rules of
//!   `fs.write` and the consent "write" and can be undone (Keep, Auto), or is refused (Plan);
//!   a command waits for your answer and needs the consent "shell" (Auto runs a fixed list of
//!   read-only commands, and logs every step). The own auto and bypass modes of the assistants
//!   stay off.
//! - The provider reads the project and the stage of the session: copies of the files that you
//!   dropped.
//! - The sealed store keeps the sessions and their turns, and the ledger of each day.
//! - A budget stops a session, or the day of a profile, at a cost or at a number of tokens.

use crate::changes::{Applied, Suggestion};
use crate::claude;
use crate::codex;
use crate::antigravity;
use crate::ledger::Ledger;
use crate::programs::Programs;
use crate::store::{DEFAULT_PROFILE, DailyBudget, Profiles, Settings, consent_key};
use crate::terms::TaskTerms;
use crate::types::*;
use crate::util::{Cancel, Masker, TurnErrorCode, blocking, cut, new_id, now_iso};
use enigma_net::Vault;
use enigma_core::store::make_private_dir;
use enigma_core::{Core, EngineError, Repo, Result, Scope};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};
use tokio::sync::oneshot;

const NS: &str = "assist";
const MAX_SESSIONS: usize = 300;
const MAX_TURNS_KEPT: usize = 100;
const ASK_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const DEFAULT_MAX_TOKENS: u64 = 2_000_000;
const MAX_STAGE_FILES: usize = 20;
const MAX_STAGE_BYTES: usize = 10 * 1024 * 1024;
const STATUS_TTL: Duration = Duration::from_secs(30);
const MAX_EXTRAS: usize = 20;
const MAX_AUTO_LOG: u64 = 5 * 1024 * 1024;

/// Ultracode (Claude only: xhigh thinking and a standing orchestration of sub-agents) is built
/// only when every tool call of its sub-agents is shown to go through the checks of Enigma. It is
/// not shown, so it stays off: the screens get `ultracode: { available: false, reason }`.
pub const ULTRACODE_ENABLED: bool = false;
pub const ULTRACODE_REASON: &str = "Ultracode is off. It lets Claude Code start sub-agents that run as background tasks. Moss shows the checks of Enigma on each tool call of Claude and of a sub-agent of the Agent tool, but not on the agents of a workflow, so Moss keeps it off until it can.";

pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// The consent of each provider for a project, as the screens read it.
pub fn consent_scope(provider: ProviderId) -> &'static str {
    provider.as_str()
}

// ---------------------------------------------------------------------------
// The records

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Budget {
    pub max_usd: Option<f64>,
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUsage {
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    pub cost_usd: Option<f64>,
    pub turns: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Parent {
    pub session_id: String,
    pub turn_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WaitingChange {
    pub path: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionRow {
    pub id: String,
    pub provider: ProviderId,
    pub profile_id: String,
    pub repo_id: String,
    pub title: String,
    pub model: Option<String>,
    pub effort: Option<String>,
    #[serde(default)]
    pub mode: Mode,
    pub commands: bool,
    #[serde(default)]
    pub skills: Vec<String>,
    #[serde(default)]
    pub mcp: Vec<String>,
    pub budget: Budget,
    pub usage: SessionUsage,
    pub parent: Option<Parent>,
    pub created_at: String,
    pub updated_at: String,
    /// The session of the program, for the next turn.
    pub provider_session: Option<String>,
    /// The last mark of each turn, where a branch can start.
    #[serde(default)]
    pub marks: HashMap<String, String>,
    /// A branch: the first turn starts from this mark of `provider_session`.
    pub fork_at: Option<String>,
    /// Commands that you allowed for the whole session.
    #[serde(default)]
    pub allowed: Vec<String>,
    /// The changes of the session that wait for you, for the prompt of another session.
    #[serde(default)]
    pub waiting: Option<Vec<WaitingChange>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeState {
    Waiting,
    Kept,
    Skipped,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChangeRecord {
    #[serde(flatten)]
    pub s: Suggestion,
    pub state: ChangeState,
    /// How to undo a change that Enigma wrote. It never goes to a screen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub applied: Option<Applied>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnStep {
    pub id: String,
    pub tool: String,
    pub target: Option<String>,
    pub state: StepState,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// True for a command that the Auto mode ran without asking.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub auto: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TurnState {
    Running,
    Done,
    Failed,
    Cancelled,
    Limited,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TurnErrorRec {
    pub code: TurnErrorCode,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnRecord {
    pub id: String,
    pub at: String,
    pub prompt: String,
    pub text: String,
    pub thinking: String,
    pub steps: Vec<TurnStep>,
    pub changes: Vec<ChangeRecord>,
    pub usage: TurnUsage,
    /// The model of the turn: the one that the program tells at the start, else the choice of the session.
    pub model: Option<String>,
    #[serde(default)]
    pub mode: Mode,
    pub state: TurnState,
    pub error: Option<TurnErrorRec>,
    pub finished_at: Option<String>,
    /// The plan that a turn of the Plan mode ended with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plan: Option<String>,
}

impl TurnRecord {
    /// The record as the screens get it: no way to undo a change.
    pub fn view(&self) -> Value {
        let mut v = serde_json::to_value(self).unwrap_or(Value::Null);
        if let Some(changes) = v.get_mut("changes").and_then(Value::as_array_mut) {
            for c in changes {
                if let Some(o) = c.as_object_mut() {
                    o.remove("applied");
                }
            }
        }
        v
    }
}

pub(crate) fn change_view(c: &ChangeRecord) -> Value {
    let mut v = serde_json::to_value(c).unwrap_or(Value::Null);
    if let Some(o) = v.as_object_mut() {
        o.remove("applied");
    }
    v
}

pub(crate) fn waiting_in(turns: &[TurnRecord]) -> Vec<WaitingChange> {
    let all: Vec<&ChangeRecord> = turns.iter().flat_map(|t| t.changes.iter()).filter(|c| c.state == ChangeState::Waiting).collect();
    let squash = |s: &str, n: usize| cut(&s.split_whitespace().collect::<Vec<_>>().join(" "), n);
    all.iter().skip(all.len().saturating_sub(30)).map(|c| WaitingChange { path: squash(&c.s.path, 300), summary: squash(&c.s.summary, 200) }).collect()
}

pub(crate) fn iso_of_ms(ms: u64) -> String {
    enigma_core::time::iso(std::time::UNIX_EPOCH + Duration::from_millis(ms))
}

// ---------------------------------------------------------------------------
// The state

pub(crate) struct Pending {
    session_id: String,
    kind: PendingKind,
    /// The command that waits, for "allow for this session".
    command: Option<String>,
    tx: Option<oneshot::Sender<Answer>>,
}

pub(crate) enum PendingKind {
    Command,
    Question,
    Tool { source: ToolSource, name: String },
}

pub(crate) struct Buf {
    pub(crate) text: String,
    pub(crate) thinking: String,
    pub(crate) armed: bool,
}

/// A turn that runs.
pub(crate) struct Live {
    pub(crate) turn: Mutex<TurnRecord>,
    pub(crate) cancel: Cancel,
    /// The number of the last event of the turn (see `emit`).
    pub(crate) seq: Mutex<u64>,
    pub(crate) budget_stop: Mutex<Option<String>>,
    pub(crate) buf: Mutex<Buf>,
    pub(crate) files: Mutex<BTreeSet<String>>,
    pub(crate) mark: Mutex<Option<String>>,
    /// The process of Claude Code of this turn, for `set_model` and the like.
    pub(crate) proc_slot: Arc<Mutex<Option<Arc<claude::proc::Proc>>>>,
}

impl Live {
    pub(crate) fn id(&self) -> String {
        lock(&self.turn).id.clone()
    }
}

#[derive(Default)]
pub(crate) struct Inner {
    pub(crate) sessions: Vec<SessionRow>,
    pub(crate) live: HashMap<String, Arc<Live>>,
    pub(crate) starting: HashSet<String>,
    pub(crate) pending: HashMap<String, Pending>,
    pub(crate) status: HashMap<String, (Instant, ProviderStatus)>,
    pub(crate) masker: Option<(Instant, Arc<Masker>)>,
}

/// The step log of the Auto mode: one JSON line for each step, in `assist/auto.log`.
struct AutoLog {
    tx: std::sync::mpsc::Sender<String>,
}

impl AutoLog {
    fn start(dir: PathBuf) -> Self {
        let (tx, rx) = std::sync::mpsc::channel::<String>();
        let file = dir.join("auto.log");
        std::thread::spawn(move || {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            let _ = make_private_dir(&dir);
            for line in rx {
                if std::fs::metadata(&file).is_ok_and(|m| m.len() > MAX_AUTO_LOG) {
                    let _ = std::fs::rename(&file, dir.join("auto.log.1"));
                }
                if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).mode(0o600).open(&file) {
                    let _ = f.write_all(line.as_bytes());
                }
            }
        });
        Self { tx }
    }

    fn add(&self, entry: &Value) {
        let mut line = entry.to_string();
        line.push('\n');
        let _ = self.tx.send(line);
    }
}

/// What a host gives to `register_with`.
pub struct Options {
    /// The one vault of Enigma (the Keychain): the API keys of the assistants live in it, and its
    /// values are hidden in each prompt and each output.
    pub vault: Arc<dyn Vault>,
    /// The terminals, for the sign-in and the install of an assistant.
    pub terms: Arc<dyn TaskTerms>,
    /// Where the programs are. None: the PATH of Enigma, then the usual install folders, with your
    /// home folder from the core. A test names its own programs.
    pub programs: Option<Programs>,
}

impl Options {
    pub fn new(vault: Arc<dyn Vault>, terms: Arc<dyn TaskTerms>) -> Self {
        Self { vault, terms, programs: None }
    }
}

pub struct Assist {
    pub core: Arc<Core>,
    pub programs: Programs,
    pub profiles: Arc<Profiles>,
    pub settings: Settings,
    pub ledger: Ledger,
    pub models: claude::status::ModelCache,
    pub codex_cache: codex::CodexCache,
    pub terms: Arc<dyn TaskTerms>,
    pub(crate) dir: PathBuf,
    inner: Mutex<Inner>,
    persist_gate: tokio::sync::Mutex<()>,
    auto_log: AutoLog,
}

pub(crate) fn answer_deny(message: &str) -> Answer {
    Answer::Deny { message: message.to_owned() }
}

impl Assist {
    pub fn new(core: &Arc<Core>, o: Options) -> Arc<Self> {
        let dir = core.data_dir.join("assist");
        let _ = make_private_dir(&dir);
        let sessions: Vec<SessionRow> = core
            .sealed
            .get(NS, "sessions")
            .ok()
            .flatten()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_default();
        Arc::new(Self {
            core: core.clone(),
            programs: o.programs.unwrap_or_else(|| Programs::new(core.home.clone())),
            profiles: Arc::new(Profiles::load(&dir, o.vault)),
            settings: Settings::load(&dir),
            ledger: Ledger::new(core),
            models: Default::default(),
            codex_cache: Default::default(),
            terms: o.terms,
            auto_log: AutoLog::start(dir.clone()),
            dir,
            inner: Mutex::new(Inner { sessions, ..Inner::default() }),
            persist_gate: tokio::sync::Mutex::new(()),
        })
    }

    pub(crate) fn inner(&self) -> MutexGuard<'_, Inner> {
        lock(&self.inner)
    }

    // ---- providers and sign-in --------------------------------------------

    /// The state of a provider for one profile. A plain check is cached for 30 seconds.
    pub async fn provider_status(&self, provider: ProviderId, profile_id: &str, refresh: bool, deep: bool) -> Result<ProviderStatus> {
        let key = format!("{}|{profile_id}|{}", provider.as_str(), if deep { "deep" } else { "" });
        if !refresh
            && let Some((at, v)) = self.inner().status.get(&key)
            && at.elapsed() < STATUS_TTL
        {
            return Ok(v.clone());
        }
        let env = self.env_of(provider, profile_id).await?;
        let scratch = self.dir.join("probe");
        let value = match provider {
            ProviderId::Claude => claude::status::status(&self.programs, &self.models, &env, &scratch, deep).await,
            ProviderId::Chatgpt => codex::status(&self.programs, &self.codex_cache, &env, deep).await,
            ProviderId::Antigravity => antigravity::status(&self.programs, &env, deep).await,
            ProviderId::Own => crate::own::status(&self.programs, &env),
        };
        let mut inner = self.inner();
        // A fresh read makes the other reads of the profile old (a sign-in just ended): none of them
        // answers again until it is read anew.
        if refresh {
            let mine = format!("{}|{profile_id}|", provider.as_str());
            inner.status.retain(|k, _| !k.starts_with(&mine));
        }
        inner.status.insert(key, (Instant::now(), value.clone()));
        Ok(value)
    }

    /// The environment of a profile for its program. It reads the vault, so it runs off the async threads.
    pub(crate) async fn env_of(&self, provider: ProviderId, profile_id: &str) -> Result<ProfileEnv> {
        let (p, id) = (self.profiles.clone(), profile_id.to_owned());
        blocking(move || p.env(provider, &id)).await
    }

    pub fn forget_status(&self, provider: ProviderId) {
        self.inner().status.retain(|k, _| !k.starts_with(&format!("{}|", provider.as_str())));
    }

    // ---- consents -----------------------------------------------------------

    /// The consent of an assistant for a project. The profile counts only for an assistant of your
    /// own: each one has its own consent.
    pub fn has_consent(&self, repo_id: &str, provider: ProviderId, profile_id: &str) -> bool {
        self.settings.has_consent(repo_id, &consent_key(provider, profile_id))
    }

    pub fn grant_consent(&self, repo_id: &str, provider: ProviderId, profile_id: &str) -> Result<()> {
        self.core.repos.get(repo_id)?;
        self.settings.grant(repo_id, &consent_key(provider, profile_id))?;
        self.core.bus.publish("assist.consent", json!({ "repoId": repo_id, "provider": provider.as_str(), "profileId": profile_id }));
        Ok(())
    }

    /// Take back the consent of a provider for a project. The turns of its sessions in that
    /// project stop; the sessions stay, and the next turn asks again.
    pub fn revoke_consent(&self, repo_id: &str, provider: ProviderId, profile_id: &str) -> Result<usize> {
        self.core.repos.get(repo_id)?;
        self.settings.revoke(repo_id, &consent_key(provider, profile_id))?;
        let mine = |row: &SessionRow| row.provider == provider && (provider != ProviderId::Own || row.profile_id == profile_id);
        let stopped = self.stop_turns(|row| row.repo_id == repo_id && mine(row), "The consent for this project ended.");
        self.core.bus.publish("assist.consent", json!({ "repoId": repo_id, "provider": provider.as_str(), "profileId": profile_id, "granted": false }));
        Ok(stopped)
    }

    /// An assistant of your own went away: its turns stop, and its consents go.
    pub fn forget_own(&self, profile_id: &str) -> Result<()> {
        self.stop_turns(|row| row.provider == ProviderId::Own && row.profile_id == profile_id, "The assistant changed, or was removed.");
        self.settings.forget_key(&consent_key(ProviderId::Own, profile_id))
    }

    /// Stop the turns of the sessions that a test picks, and answer "no" to what they wait for.
    fn stop_turns(&self, pick: impl Fn(&SessionRow) -> bool, why: &str) -> usize {
        let ids: Vec<(String, Arc<Live>)> = {
            let inner = self.inner();
            inner
                .live
                .iter()
                .filter(|(id, _)| inner.sessions.iter().any(|r| &r.id == *id && pick(r)))
                .map(|(id, l)| (id.clone(), l.clone()))
                .collect()
        };
        for (id, live) in &ids {
            self.settle_session(id, why);
            live.cancel.cancel();
        }
        ids.len()
    }

    /// A consent of the project ended, or the project left the list.
    pub fn repo_closed(self: &Arc<Self>, repo_id: &str, scope: Option<Scope>) {
        match scope {
            None => {
                self.stop_turns(|r| r.repo_id == repo_id, "The project is not in Moss any more.");
                self.settings.drop_repo(repo_id);
            }
            Some(Scope::Write) => {
                // A session that writes loses its way to write.
                self.stop_turns(|r| r.repo_id == repo_id && r.mode.writes(), "The consent \"write\" of the project ended.");
            }
            Some(Scope::Shell) => {
                let ids: Vec<String> = {
                    let inner = self.inner();
                    inner.sessions.iter().filter(|r| r.repo_id == repo_id).map(|r| r.id.clone()).collect()
                };
                // The commands that wait for you get "no"; the turn goes on without commands.
                for id in ids {
                    self.settle_commands(&id, "The consent \"shell\" of the project ended.");
                }
                // A command allowed "for this chat" was allowed under the consent that ended: with
                // a new consent, it asks again.
                let cleared = {
                    let mut inner = self.inner();
                    let mut any = false;
                    for r in inner.sessions.iter_mut().filter(|r| r.repo_id == repo_id && !r.allowed.is_empty()) {
                        r.allowed.clear();
                        any = true;
                    }
                    any
                };
                if cleared && let Ok(rt) = tokio::runtime::Handle::try_current() {
                    let me = self.clone();
                    rt.spawn(async move { me.persist().await });
                }
                self.stop_turns(|r| r.repo_id == repo_id && r.mode == Mode::Auto, "The consent \"shell\" of the project ended.");
            }
        }
    }

    // ---- sessions -------------------------------------------------------------

    pub(crate) fn row(&self, session_id: &str) -> Result<SessionRow> {
        self.inner().sessions.iter().find(|r| r.id == session_id).cloned().ok_or_else(|| EngineError::not_found("The session does not exist."))
    }

    pub(crate) fn info(&self, row: &SessionRow) -> Value {
        let running = self.inner().live.contains_key(&row.id);
        json!({
            "id": row.id,
            "provider": row.provider,
            "profileId": row.profile_id,
            "repoId": row.repo_id,
            "title": row.title,
            "model": row.model,
            "effort": row.effort,
            "mode": row.mode,
            "commands": row.commands,
            "skills": row.skills,
            "mcp": row.mcp,
            "ultracode": false,
            "budget": row.budget,
            "state": if running { "running" } else { "idle" },
            "usage": row.usage,
            "parent": row.parent,
            "createdAt": row.created_at,
            "updatedAt": row.updated_at,
        })
    }

    pub fn list(&self, repo_id: Option<&str>) -> Vec<Value> {
        let rows: Vec<SessionRow> = self.inner().sessions.iter().filter(|r| repo_id.is_none_or(|id| r.repo_id == id)).cloned().collect();
        rows.iter().map(|r| self.info(r)).collect()
    }

    pub async fn get(&self, session_id: &str) -> Result<Value> {
        let row = self.row(session_id)?;
        let mut turns = self.read_turns(&row.id).await;
        let live = self.inner().live.get(&row.id).cloned();
        let mut views: Vec<Value> = turns.drain(..).map(|t| t.view()).collect();
        if let Some(l) = live {
            views.push(lock(&l.turn).view());
        }
        Ok(json!({ "session": self.info(&row), "turns": views }))
    }

    pub(crate) async fn persist(&self) {
        let _one = self.persist_gate.lock().await;
        let bytes = serde_json::to_vec(&self.inner().sessions).unwrap_or_default();
        let core = self.core.clone();
        let _ = blocking(move || core.sealed.put(NS, "sessions", &bytes)).await;
    }

    pub(crate) async fn read_turns(&self, session_id: &str) -> Vec<TurnRecord> {
        let core = self.core.clone();
        let name = format!("turns:{session_id}");
        blocking(move || Ok(core.sealed.get(NS, &name)?.and_then(|b| serde_json::from_slice::<Vec<TurnRecord>>(&b).ok()).unwrap_or_default()))
            .await
            .unwrap_or_default()
    }

    pub(crate) async fn write_turns(&self, session_id: &str, turns: Vec<TurnRecord>) {
        let kept: Vec<TurnRecord> = turns.into_iter().rev().take(MAX_TURNS_KEPT).collect::<Vec<_>>().into_iter().rev().collect();
        let waiting = waiting_in(&kept);
        let bytes = serde_json::to_vec(&kept).unwrap_or_default();
        let core = self.core.clone();
        let name = format!("turns:{session_id}");
        let _ = blocking(move || core.sealed.put(NS, &name, &bytes)).await;
        if let Some(r) = self.inner().sessions.iter_mut().find(|r| r.id == session_id) {
            r.waiting = Some(waiting);
        }
    }

    pub(crate) fn folder(&self, session_id: &str) -> PathBuf {
        self.dir.join("sessions").join(session_id)
    }

    pub(crate) fn stage_dir(&self, session_id: &str, make: bool) -> Option<PathBuf> {
        let dir = self.folder(session_id).join("stage");
        if make {
            let _ = make_private_dir(&dir);
        }
        if dir.is_dir() { Some(dir) } else { None }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn start(
        &self,
        provider: ProviderId,
        repo_id: &str,
        profile_id: Option<String>,
        model: Option<String>,
        effort: Option<String>,
        mode: Option<Mode>,
        commands: bool,
        budget: Budget,
    ) -> Result<Value> {
        let repo = self.core.repos.get(repo_id)?;
        let profile_id = profile_id.unwrap_or_else(|| DEFAULT_PROFILE.to_owned());
        self.profiles.get(provider, &profile_id)?;
        let mode = mode.unwrap_or_default();
        self.require_mode(&repo.id, mode)?;
        let model = model.filter(|m| m != "default");
        self.check_effort(provider, &profile_id, model.as_deref(), effort.as_deref()).await?;
        let at = now_iso();
        let row = SessionRow {
            id: new_id("as", 10),
            provider,
            profile_id,
            repo_id: repo.id.clone(),
            title: String::new(),
            model,
            effort,
            mode,
            commands,
            skills: Vec::new(),
            mcp: Vec::new(),
            budget,
            usage: SessionUsage::default(),
            parent: None,
            created_at: at.clone(),
            updated_at: at,
            provider_session: None,
            marks: HashMap::new(),
            fork_at: None,
            allowed: Vec::new(),
            waiting: None,
        };
        self.inner().sessions.push(row.clone());
        self.save_and_trim().await;
        Ok(self.info(&row))
    }

    /// Keep at most MAX_SESSIONS sessions: the oldest go first. Then persist.
    async fn save_and_trim(&self) {
        let gone: Vec<String> = {
            let mut inner = self.inner();
            if inner.sessions.len() <= MAX_SESSIONS {
                Vec::new()
            } else {
                let busy: HashSet<String> = inner.live.keys().cloned().collect();
                inner.sessions.sort_by(|a, b| a.updated_at.cmp(&b.updated_at));
                let over = inner.sessions.len() - MAX_SESSIONS;
                let mut gone = Vec::new();
                let mut i = 0;
                while gone.len() < over && i < inner.sessions.len() {
                    if busy.contains(&inner.sessions[i].id) {
                        i += 1;
                    } else {
                        gone.push(inner.sessions.remove(i).id);
                    }
                }
                gone
            }
        };
        for id in &gone {
            self.drop_session_data(id).await;
        }
        self.persist().await;
    }

    async fn drop_session_data(&self, id: &str) {
        let core = self.core.clone();
        let folder = self.folder(id);
        let name = format!("turns:{id}");
        let _ = blocking(move || {
            let _ = core.sealed.remove(NS, &name);
            let _ = std::fs::remove_dir_all(folder);
            Ok(())
        })
        .await;
    }

    /// A branch: a new session with the turns up to `turn_id`, from the mark of that turn.
    pub async fn fork(&self, session_id: &str, turn_id: &str) -> Result<Value> {
        let mut source = session_id.to_owned();
        let parent = loop {
            let parent = self.row(&source)?;
            if !parent.provider.can_fork() {
                return Err(EngineError::invalid(format!("{} cannot branch a session. Start a new session instead.", parent.provider.name())));
            }
            let turns = self.read_turns(&parent.id).await;
            let at = turns.iter().position(|t| t.id == turn_id);
            // A turn that a branch copied has its point in the session of its parent.
            if at.is_some()
                && !parent.marks.contains_key(turn_id)
                && let Some(up) = parent.parent.as_ref().map(|p| p.session_id.clone())
                && self.inner().sessions.iter().any(|r| r.id == up)
                && self.read_turns(&up).await.iter().any(|t| t.id == turn_id)
            {
                source = up;
                continue;
            }
            break (parent, turns, at);
        };
        let (parent, turns, at) = parent;
        let (Some(at), Some(mark)) = (at, parent.marks.get(turn_id).cloned()) else {
            return Err(EngineError::not_found("This turn has no point where a branch can start."));
        };
        if parent.provider_session.is_none() {
            return Err(EngineError::not_found("This turn has no point where a branch can start."));
        }
        let time = now_iso();
        let mut row = parent.clone();
        row.id = new_id("as", 10);
        row.usage = SessionUsage::default();
        row.parent = Some(Parent { session_id: parent.id.clone(), turn_id: turn_id.to_owned() });
        row.created_at = time.clone();
        row.updated_at = time;
        row.marks = HashMap::new();
        row.fork_at = Some(mark);
        row.allowed = Vec::new();
        row.waiting = None;
        // A copy of a session starts in Ask, whatever the mode of its parent.
        row.mode = Mode::Ask;
        self.inner().sessions.push(row.clone());
        self.write_turns(&row.id, turns.into_iter().take(at + 1).collect()).await;
        self.save_and_trim().await;
        Ok(self.info(&row))
    }

    /// Close a session: its turns, its stage and its work folder go away.
    pub async fn close(&self, session_id: &str) -> Result<()> {
        let row = self.row(session_id)?;
        self.cancel(session_id);
        self.inner().sessions.retain(|r| r.id != row.id);
        self.drop_session_data(&row.id).await;
        self.persist().await;
        Ok(())
    }

    /// The thinking levels that the program names for a model: None when they are not known (the
    /// list of models is empty, or the model is not in it).
    async fn levels_of(&self, provider: ProviderId, profile_id: &str, model: Option<&str>) -> Option<Vec<String>> {
        // The levels are the ones that the program tells: its models come from `initialize`.
        let status = self.provider_status(provider, profile_id, false, true).await.ok()?;
        let value = model.unwrap_or("default");
        let found = status.models.iter().find(|m| m.value == value).or_else(|| if model.is_none() { status.models.first() } else { None })?;
        Some(found.efforts.clone())
    }

    /// A thinking level must be one that the chosen model has. Auto (None) is always fine.
    async fn check_effort(&self, provider: ProviderId, profile_id: &str, model: Option<&str>, effort: Option<&str>) -> Result<()> {
        let Some(effort) = effort else { return Ok(()) };
        if effort.is_empty() || effort.len() > 20 || !effort.bytes().all(|b| b.is_ascii_lowercase()) {
            return Err(EngineError::invalid("A thinking level is a short word of small letters, for example \"high\"."));
        }
        match self.levels_of(provider, profile_id, model).await {
            Some(levels) if !levels.iter().any(|l| l == effort) => Err(EngineError::invalid(if levels.is_empty() {
                format!("{} has no thinking levels for {}. Choose Auto.", provider.name(), model.unwrap_or("the usual model"))
            } else {
                format!("The level \"{effort}\" is not one of the levels of {}: {}.", model.unwrap_or("the usual model"), levels.join(", "))
            })),
            _ => Ok(()),
        }
    }

    /// The consents that a mode needs: Keep writes ("write"); Auto writes and runs commands
    /// ("write" and "shell"). The error offers the consent to the screens.
    pub fn require_mode(&self, repo_id: &str, mode: Mode) -> Result<()> {
        match mode {
            Mode::Plan | Mode::Ask => Ok(()),
            Mode::Keep => self.core.require(repo_id, Scope::Write).map(|_| ()),
            Mode::Auto => {
                self.core.require(repo_id, Scope::Write)?;
                self.core.require(repo_id, Scope::Shell).map(|_| ())
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn update(
        &self,
        session_id: &str,
        model: Option<Option<String>>,
        effort: Option<Option<String>>,
        mode: Option<Mode>,
        commands: Option<bool>,
        budget: Option<Budget>,
    ) -> Result<Value> {
        let before = self.row(session_id)?;
        let new_mode = mode.unwrap_or(before.mode);
        if mode.is_some() && new_mode != before.mode {
            self.require_mode(&before.repo_id, new_mode)?;
        }
        let new_model = match &model {
            Some(m) => m.clone().filter(|m| m != "default"),
            None => before.model.clone(),
        };
        let mut new_effort = match &effort {
            Some(e) => e.clone(),
            None => before.effort.clone(),
        };
        if effort.is_some() {
            self.check_effort(before.provider, &before.profile_id, new_model.as_deref(), new_effort.as_deref()).await?;
        } else if model.is_some() && new_effort.is_some() {
            // A new model may not have the level: then the level goes back to Auto.
            if let Some(levels) = self.levels_of(before.provider, &before.profile_id, new_model.as_deref()).await
                && !levels.iter().any(|l| Some(l) == new_effort.as_ref())
            {
                new_effort = None;
            }
        }
        {
            let mut inner = self.inner();
            let Some(row) = inner.sessions.iter_mut().find(|r| r.id == session_id) else {
                return Err(EngineError::not_found("The session does not exist."));
            };
            row.model = new_model.clone();
            row.effort = new_effort;
            row.mode = new_mode;
            if let Some(c) = commands {
                row.commands = c;
            }
            if let Some(b) = budget {
                if b.max_usd.is_some() {
                    row.budget.max_usd = b.max_usd;
                }
                if b.max_tokens.is_some() {
                    row.budget.max_tokens = b.max_tokens;
                }
            }
            row.updated_at = now_iso();
        }
        // The turn that runs takes the new model at once (Claude: the `set_model` request).
        if model.is_some() && before.model != new_model {
            let live = self.inner().live.get(session_id).cloned();
            if let Some(live) = live {
                let proc = lock(&live.proc_slot).clone();
                if let Some(p) = proc {
                    let mut req = json!({ "subtype": "set_model" });
                    if let Some(m) = &new_model {
                        req["model"] = json!(m);
                    }
                    let _ = p.request(req, Duration::from_secs(5)).await;
                }
            }
        }
        self.persist().await;
        Ok(self.info(&self.row(session_id)?))
    }

    // ---- skills and MCP servers -----------------------------------------------

    fn find_extras(&self, row: &SessionRow, profile: &ProfileEnv, root: &Path) -> crate::extras::Extras {
        match row.provider {
            ProviderId::Claude => claude::extras(&self.programs, profile, root),
            ProviderId::Chatgpt => codex::extras(&self.programs, profile, root),
            ProviderId::Antigravity => antigravity::extras(),
            ProviderId::Own => crate::extras::Extras {
                skills_note: Some("An assistant of your own has no skills of Moss.".to_owned()),
                mcp_note: Some("An assistant of your own has no MCP servers of Moss.".to_owned()),
                ..Default::default()
            },
        }
    }

    async fn profile_env(&self, row: &SessionRow) -> Result<ProfileEnv> {
        self.env_of(row.provider, &row.profile_id).await
    }

    /// What a session can turn on, with the ones that are on. No definition leaves Enigma.
    pub async fn extras_view(&self, session_id: &str) -> Result<Value> {
        let row = self.row(session_id)?;
        let repo = self.core.repos.get(&row.repo_id)?;
        let profile = self.profile_env(&row).await?;
        let found = self.find_extras(&row, &profile, &repo.root);
        let masker = self.masker().await;
        Ok(json!({
            "skills": found.skills.iter().map(|s| json!({
                "name": s.name, "description": s.description, "source": s.source.as_str(), "files": s.files,
                "on": row.skills.contains(&s.name),
            })).collect::<Vec<_>>(),
            "mcp": found.mcp.iter().map(|m| json!({
                "name": m.name, "source": m.source.as_str(),
                "command": m.command.as_ref().map(|c| masker.mask(c)),
                "host": m.host,
                "on": row.mcp.contains(&m.name),
            })).collect::<Vec<_>>(),
            "skillsNote": found.skills_note,
            "mcpNote": found.mcp_note,
        }))
    }

    /// The skills and the servers that a change turns on and that were off: the dialog names them.
    /// The checks come first: a dialog never asks for a change that fails.
    pub async fn turns_on(&self, session_id: &str, skills: Option<&[String]>, mcp: Option<&[String]>) -> Result<(ProviderId, Vec<String>)> {
        let row = self.row(session_id)?;
        let repo = self.core.repos.get(&row.repo_id)?;
        let profile = self.profile_env(&row).await?;
        let found = self.find_extras(&row, &profile, &repo.root);
        self.check_extras(&row, &found, skills, mcp)?;
        let masker = self.masker().await;
        let name = row.provider.name();
        let mut lines = Vec::new();
        for s in found.skills.iter().filter(|s| skills.is_some_and(|l| l.contains(&s.name)) && !row.skills.contains(&s.name)) {
            lines.push(format!(
                "- The skill \"{}\" ({}): {name} reads its text{}.",
                s.name,
                if s.source == crate::extras::ExtraSource::Repo { "from the project" } else { "from your skills" },
                if s.files > 0 { format!(" and its {} other files", s.files) } else { String::new() }
            ));
        }
        for m in found.mcp.iter().filter(|m| mcp.is_some_and(|l| l.contains(&m.name)) && !row.mcp.contains(&m.name)) {
            lines.push(match (&m.command, &m.host) {
                (Some(c), _) => format!("- The MCP server \"{}\": it runs \"{}\" on your Mac, with your rights.", m.name, masker.mask(c)),
                (None, host) => format!("- The MCP server \"{}\": it sends requests to {}.", m.name, host.clone().unwrap_or_default()),
            });
        }
        Ok((row.provider, lines))
    }

    /// Each name is one that the program finds now; a new server with a program needs "shell".
    fn check_extras(&self, row: &SessionRow, found: &crate::extras::Extras, skills: Option<&[String]>, mcp: Option<&[String]>) -> Result<()> {
        let name = row.provider.name();
        for s in skills.unwrap_or(&[]) {
            if !found.skills.iter().any(|f| &f.name == s) {
                return Err(EngineError::invalid(found.skills_note.clone().unwrap_or_else(|| format!("{name} has no skill \"{}\" for this project.", cut(s, 80)))));
            }
        }
        for m in mcp.unwrap_or(&[]) {
            let Some(entry) = found.mcp.iter().find(|f| &f.name == m) else {
                return Err(EngineError::invalid(found.mcp_note.clone().unwrap_or_else(|| format!("{name} has no MCP server \"{}\" for this project.", cut(m, 80)))));
            };
            if entry.command.is_some() && !row.mcp.contains(m) {
                let repo = self.core.repos.get(&row.repo_id)?;
                if !repo.shell {
                    return Err(EngineError::denied(format!("The MCP server \"{m}\" runs a program on your Mac, so it needs the consent \"shell\" of the project."))
                        .with_details(json!({ "consent": "needed", "scope": "shell", "repoId": repo.id })));
                }
            }
        }
        Ok(())
    }

    /// Set the skills and the MCP servers that are on. The next turn uses the new set.
    pub async fn set_extras(&self, session_id: &str, skills: Option<Vec<String>>, mcp: Option<Vec<String>>) -> Result<()> {
        let row = self.row(session_id)?;
        let repo = self.core.repos.get(&row.repo_id)?;
        let profile = self.profile_env(&row).await?;
        let found = self.find_extras(&row, &profile, &repo.root);
        self.check_extras(&row, &found, skills.as_deref(), mcp.as_deref())?;
        {
            let mut inner = self.inner();
            if let Some(r) = inner.sessions.iter_mut().find(|r| r.id == session_id) {
                let dedupe = |v: Vec<String>| -> Vec<String> {
                    let mut seen = HashSet::new();
                    v.into_iter().filter(|n| seen.insert(n.clone())).take(MAX_EXTRAS).collect()
                };
                if let Some(s) = skills {
                    r.skills = dedupe(s);
                }
                if let Some(m) = mcp {
                    r.mcp = dedupe(m);
                }
                r.updated_at = now_iso();
            }
        }
        self.persist().await;
        Ok(())
    }

    /// The skills and the servers of a turn: the ones that are on and that the program still
    /// finds. A server with a program needs the consent "shell" now.
    pub(crate) fn extras_on(&self, row: &SessionRow, repo: &Repo, profile: &ProfileEnv, dir: &Path) -> ExtrasOn {
        if row.skills.is_empty() && row.mcp.is_empty() {
            return ExtrasOn { skills: Vec::new(), mcp: Vec::new(), dir: dir.to_path_buf() };
        }
        let found = self.find_extras(row, profile, &repo.root);
        ExtrasOn {
            skills: found.skills.iter().map(|s| s.name.clone()).filter(|n| row.skills.contains(n)).collect(),
            mcp: found.mcp.iter().filter(|m| row.mcp.contains(&m.name) && (m.command.is_none() || repo.shell)).map(|m| m.name.clone()).collect(),
            dir: dir.to_path_buf(),
        }
    }

    // ---- the stage: files that you dropped --------------------------------------

    pub async fn attach(&self, session_id: &str, name: &str, data: Vec<u8>) -> Result<Value> {
        use std::os::unix::fs::OpenOptionsExt;
        let row = self.row(session_id)?;
        if data.len() > MAX_STAGE_BYTES {
            return Err(EngineError::limit("A dropped file can have at most 10 MB."));
        }
        let stage = self.stage_dir(&row.id, true).ok_or_else(|| EngineError::internal("The stage of the session is not there."))?;
        let count = std::fs::read_dir(&stage).map(|d| d.count()).unwrap_or(0);
        if count >= MAX_STAGE_FILES {
            return Err(EngineError::limit(format!("A session can have at most {MAX_STAGE_FILES} dropped files.")));
        }
        let base = name.rsplit(['/', '\\']).next().unwrap_or("");
        let clean: String = base.chars().map(|c| if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ' ' | '-') { c } else { '_' }).collect();
        let clean = cut(clean.trim_start_matches('.'), 120);
        let clean = if clean.is_empty() { "file".to_owned() } else { clean };
        let id = new_id("fd", 8);
        let mut body = data;
        let mut masked = 0usize;
        // A text file loses the values of the vault before any provider sees it.
        if !body.contains(&0) {
            let text = String::from_utf8_lossy(&body).into_owned();
            let out = self.masker().await.mask(&text);
            if out != text {
                masked = out.matches(crate::util::MASK).count().max(1);
                body = out.into_bytes();
            }
        }
        let file = stage.join(format!("{id}-{clean}"));
        let size = body.len();
        blocking(move || {
            use std::io::Write;
            let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o400).open(&file)?;
            f.write_all(&body)?;
            Ok(())
        })
        .await?;
        Ok(json!({ "attachment": { "id": id, "name": clean, "size": size, "masked": masked } }))
    }

    // ---- masks --------------------------------------------------------------

    /// The masks of the vault values, kept for 10 seconds.
    pub async fn masker(&self) -> Arc<Masker> {
        if let Some((at, m)) = &self.inner().masker
            && at.elapsed() < Duration::from_secs(10)
        {
            return m.clone();
        }
        let vault = self.profiles.vault().clone();
        let values = blocking(move || Ok(crate::util::vault_values(&*vault))).await.unwrap_or_default();
        let m = Arc::new(Masker::new(&values));
        self.inner().masker = Some((Instant::now(), m.clone()));
        m
    }

    pub fn forget_masker(&self) {
        self.inner().masker = None;
    }

    // ---- budgets ------------------------------------------------------------

    pub(crate) fn over_budget(&self, message: &str) -> EngineError {
        EngineError::limit(format!("{message} Raise the budget to go on.")).with_details(json!({ "budget": true }))
    }

    /// The tokens that this turn may use, after the budget of the session and of the day.
    pub(crate) async fn budget_left(&self, row: &SessionRow) -> Result<u64> {
        let mut left = DEFAULT_MAX_TOKENS;
        let used = row.usage.input_tokens + row.usage.output_tokens;
        if let (Some(max), Some(cost)) = (row.budget.max_usd, row.usage.cost_usd)
            && cost >= max
        {
            return Err(self.over_budget(&format!("This session reached its budget of ${max}.")));
        }
        if let Some(max) = row.budget.max_tokens {
            if used >= max {
                return Err(self.over_budget("This session used all of its tokens."));
            }
            left = left.min(max - used);
        }
        let day = self.settings.budget(row.provider, &row.profile_id);
        let (tokens, cost) = self.today(row.provider, &row.profile_id).await;
        if let Some(max) = day.daily_usd
            && cost >= max
        {
            return Err(self.over_budget(&format!("This profile reached its budget of ${max} for today.")));
        }
        if let Some(max) = day.daily_tokens {
            if tokens >= max {
                return Err(self.over_budget("This profile used all of its tokens for today."));
            }
            left = left.min(max - tokens);
        }
        Ok(left)
    }

    pub(crate) async fn today(&self, provider: ProviderId, profile_id: &str) -> (u64, f64) {
        let core = self.core.clone();
        let profile_id = profile_id.to_owned();
        blocking(move || Ok(Ledger::new(&core).today(provider, &profile_id))).await.unwrap_or((0, 0.0))
    }

    /// The budget of a turn that its usage passed now, in words, or None.
    pub(crate) fn over_in_turn(&self, row: &SessionRow, usage: &TurnUsage, max_tokens: u64, today: (u64, f64)) -> Option<String> {
        if usage.input_tokens + usage.output_tokens > max_tokens {
            return Some("The turn used the tokens that the budget leaves.".to_owned());
        }
        if let (Some(max), Some(cost)) = (row.budget.max_usd, usage.cost_usd)
            && row.usage.cost_usd.unwrap_or(0.0) + cost > max
        {
            return Some(format!("The session passed its budget of ${max}."));
        }
        let day: DailyBudget = self.settings.budget(row.provider, &row.profile_id);
        if let (Some(max), Some(cost)) = (day.daily_usd, usage.cost_usd)
            && today.1 + cost > max
        {
            return Some(format!("The profile passed its budget of ${max} for today."));
        }
        None
    }

    // ---- commands and asks ------------------------------------------------------

    /// True when the session has a command tool: the mode runs commands, you turned them on (or
    /// the Auto mode is on), and the project has the consent "shell".
    pub fn commands_available(&self, row: &SessionRow) -> bool {
        if row.mode == Mode::Plan {
            return false;
        }
        let shell = self.core.repos.get(&row.repo_id).is_ok_and(|r| r.shell);
        shell && (row.commands || row.mode == Mode::Auto)
    }

    /// True when a command that waits for your answer may run: the mode, the switch and "shell".
    pub(crate) fn commands_allowed(&self, row: &SessionRow) -> bool {
        row.mode != Mode::Plan && row.commands && self.core.repos.get(&row.repo_id).is_ok_and(|r| r.shell)
    }

    pub(crate) fn tool_on(row: &SessionRow, source: ToolSource, name: &str) -> bool {
        match source {
            ToolSource::Skill => row.skills.iter().any(|s| s == name),
            ToolSource::Mcp => row.mcp.iter().any(|s| s == name) || (name == "MCP" && row.mcp.len() > 1),
        }
    }

    pub(crate) fn settle(&self, request_id: &str, answer: Answer) {
        let (pending, live) = {
            let mut inner = self.inner();
            let Some(p) = inner.pending.remove(request_id) else { return };
            let live = inner.live.get(&p.session_id).cloned();
            (p, live)
        };
        let allow = matches!(answer, Answer::Allow { .. });
        if let Some(tx) = pending.tx {
            let _ = tx.send(answer);
        }
        if let Some(live) = live {
            self.emit(&pending.session_id, &live, "answered", json!({ "requestId": request_id, "allow": allow }));
        }
    }

    pub(crate) fn settle_session(&self, session_id: &str, why: &str) {
        let ids: Vec<String> = self.inner().pending.iter().filter(|(_, p)| p.session_id == session_id).map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.settle(&id, answer_deny(why));
        }
    }

    pub(crate) fn settle_commands(&self, session_id: &str, why: &str) {
        let ids: Vec<String> = self
            .inner()
            .pending
            .iter()
            .filter(|(_, p)| p.session_id == session_id && matches!(p.kind, PendingKind::Command))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.settle(&id, answer_deny(why));
        }
    }

    /// Wait for your answer to a question of a turn.
    pub(crate) async fn ask_user(self: &Arc<Self>, session_id: &str, live: &Arc<Live>, kind: PendingKind, command: Option<String>, event: &str, data: Value) -> Answer {
        let request_id = new_id("rq", 10);
        let (tx, rx) = oneshot::channel();
        self.inner().pending.insert(request_id.clone(), Pending { session_id: session_id.to_owned(), kind, command, tx: Some(tx) });
        let me = self.clone();
        let timer_id = request_id.clone();
        let timer = tokio::spawn(async move {
            tokio::time::sleep(ASK_TIMEOUT).await;
            me.settle(&timer_id, answer_deny("The user did not answer in 15 minutes."));
        });
        let mut data = data;
        data["requestId"] = json!(request_id);
        self.emit(session_id, live, event, data);
        let answer = tokio::select! {
            a = rx => a.unwrap_or_else(|_| answer_deny("The turn stopped.")),
            () = live.cancel.cancelled() => {
                self.settle(&request_id, answer_deny("The turn stopped."));
                answer_deny("The turn stopped.")
            }
        };
        timer.abort();
        answer
    }

    /// The answer of the user to a command or a question (`assist.approve`).
    pub async fn answer(&self, session_id: &str, request_id: &str, decision: &str, answers: Option<std::collections::BTreeMap<String, String>>) -> Result<()> {
        let row = self.row(session_id)?;
        let (kind_command, tool) = {
            let inner = self.inner();
            match inner.pending.get(request_id) {
                Some(p) if p.session_id == row.id => match &p.kind {
                    PendingKind::Command => (true, None),
                    PendingKind::Question => (false, None),
                    PendingKind::Tool { source, name } => (false, Some((*source, name.clone()))),
                },
                _ => return Err(EngineError::not_found("Nothing waits for this answer.")),
            }
        };
        let mut allow = decision != "deny";
        // The mode and the consent decide again, whatever the screen sends.
        if kind_command && allow && !self.commands_allowed(&row) {
            allow = false;
        }
        if let Some((source, name)) = &tool
            && allow
            && !Self::tool_on(&row, *source, name)
        {
            allow = false;
        }
        if kind_command && allow && decision == "allow-session"
            && let Some(command) = self.pending_command(request_id)
        {
            {
                let mut inner = self.inner();
                if let Some(r) = inner.sessions.iter_mut().find(|r| r.id == row.id)
                    && !r.allowed.contains(&command)
                {
                    r.allowed.push(command);
                    let over = r.allowed.len().saturating_sub(50);
                    r.allowed.drain(..over);
                }
            }
            self.persist().await;
        }
        self.settle(
            request_id,
            if allow { Answer::Allow { answers } } else { answer_deny("The user said no.") },
        );
        Ok(())
    }

    fn pending_command(&self, request_id: &str) -> Option<String> {
        self.inner().pending.get(request_id).and_then(|p| p.command.clone())
    }

    /// Stop the turn of a session. A waiting question or command gets "no".
    pub fn cancel(&self, session_id: &str) -> bool {
        let Some(live) = self.inner().live.get(session_id).cloned() else { return false };
        self.settle_session(session_id, "The user stopped the turn.");
        live.cancel.cancel();
        true
    }

    pub fn close_all(&self) {
        let lives: Vec<(String, Arc<Live>)> = self.inner().live.iter().map(|(k, v)| (k.clone(), v.clone())).collect();
        for (id, live) in lives {
            self.settle_session(&id, "Moss stops.");
            live.cancel.cancel();
        }
    }

    /// Moss quits: end the turns, and every process of an assistant that is still there.
    pub async fn shutdown(&self) {
        self.close_all();
        // The turns end by themselves: Claude Code gets its interrupt, and each turn saves its record.
        for _ in 0..40 {
            if self.inner().live.is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        // What did not end goes with its whole group, so no program outlives the app.
        let _ = blocking(|| {
            crate::util::kill_tracked();
            Ok(())
        })
        .await;
    }

    // ---- events -----------------------------------------------------------------

    pub(crate) fn emit(&self, session_id: &str, live: &Live, kind: &str, data: Value) {
        let mut data = data;
        let turn_id = live.id();
        // The number and the publish go together, under one lock: tasks emit at once (the flush of
        // the text, the reader of the program, an approval), and the screens drop an event whose
        // number is not above the last one they got.
        let mut seq = lock(&live.seq);
        *seq += 1;
        if let Some(o) = data.as_object_mut() {
            // The fields of the session come last: the data of an event cannot change them.
            o.insert("id".to_owned(), json!(session_id));
            o.insert("sessionId".to_owned(), json!(session_id));
            o.insert("turnId".to_owned(), json!(turn_id));
            o.insert("seq".to_owned(), json!(*seq));
            o.insert("kind".to_owned(), json!(kind));
        }
        self.core.bus.publish("assist.event", data);
    }

    /// Log a step of the Auto mode.
    pub(crate) fn log_auto(&self, session_id: &str, repo_id: &str, turn_id: &str, step: Value) {
        self.auto_log.add(&json!({ "at": now_iso(), "sessionId": session_id, "repoId": repo_id, "turnId": turn_id, "step": step }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use enigma_core::store::MemoryKey;
    use enigma_core::{CoreOptions, Ctx, FixedHost};
    use enigma_net::MemoryVault;
    use enigma_term::TaskSpec;
    use std::future::Future;
    use std::pin::Pin;

    struct NoTerms;

    impl TaskTerms for NoTerms {
        fn open_task<'a>(
            &'a self,
            _ctx: &'a Ctx,
            _repo_id: &'a str,
            _task: TaskSpec,
            _cols: u16,
            _rows: u16,
        ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>> {
            Box::pin(async { Err(EngineError::invalid("This test has no terminals.")) })
        }
    }

    /// Tasks that emit at once still publish in the order of the numbers: the screens drop an event
    /// whose number is not above the last one, so a swap would lose text of the turn.
    #[test]
    fn events_that_tasks_emit_at_once_arrive_in_the_order_of_their_numbers() {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::new(CoreOptions {
            data_dir: dir.path().join("data"),
            home: dir.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(false)),
        })
        .unwrap();
        let assist = Assist::new(&core, Options::new(Arc::new(MemoryVault::new()), Arc::new(NoTerms)));
        let live = Live {
            turn: Mutex::new(TurnRecord {
                id: "at_test".to_owned(),
                at: now_iso(),
                prompt: String::new(),
                text: String::new(),
                thinking: String::new(),
                steps: Vec::new(),
                changes: Vec::new(),
                usage: TurnUsage::default(),
                model: None,
                mode: Mode::Ask,
                state: TurnState::Running,
                error: None,
                finished_at: None,
                plan: None,
            }),
            cancel: Cancel::new(),
            seq: Mutex::new(0),
            budget_stop: Mutex::new(None),
            buf: Mutex::new(Buf { text: String::new(), thinking: String::new(), armed: false }),
            files: Mutex::new(BTreeSet::new()),
            mark: Mutex::new(None),
            proc_slot: Default::default(),
        };
        let mut rx = core.bus.subscribe();
        // 8 × 1000 events stay inside the 8192 events that the bus keeps for a slow listener.
        const TASKS: usize = 8;
        const EACH: usize = 1000;
        std::thread::scope(|s| {
            for _ in 0..TASKS {
                s.spawn(|| {
                    for _ in 0..EACH {
                        assist.emit("as_test", &live, "text", json!({ "text": "x" }));
                    }
                });
            }
        });
        let mut last = 0;
        let mut got = 0;
        while let Ok(frame) = rx.try_recv() {
            let seq = frame.data["seq"].as_u64().unwrap();
            assert!(seq > last, "event {seq} came after event {last}");
            last = seq;
            got += 1;
        }
        assert_eq!(got, TASKS * EACH);
    }
}
