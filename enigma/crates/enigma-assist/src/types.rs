//! The shapes that the providers and the service share.

use crate::guard::Guard;
use crate::util::{Cancel, TurnErrorCode};
use enigma_core::BoxFuture;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;

/// The assistants of Moss. "chatgpt" is Codex. "own" holds the assistants that you add: each one
/// is a profile of it, with its own consent for each project (see `OwnSpec`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderId {
    Claude,
    Chatgpt,
    Antigravity,
    Own,
}

impl ProviderId {
    pub const ALL: [ProviderId; 4] = [ProviderId::Claude, ProviderId::Chatgpt, ProviderId::Antigravity, ProviderId::Own];
    /// The assistants that Moss knows by their program, with a sign-in of their own.
    pub const BUILT_IN: [ProviderId; 3] = [ProviderId::Claude, ProviderId::Chatgpt, ProviderId::Antigravity];

    pub fn as_str(self) -> &'static str {
        match self {
            ProviderId::Claude => "claude",
            ProviderId::Chatgpt => "chatgpt",
            ProviderId::Antigravity => "antigravity",
            ProviderId::Own => "own",
        }
    }

    /// The name in the screens.
    pub fn name(self) -> &'static str {
        match self {
            ProviderId::Claude => "Claude",
            ProviderId::Chatgpt => "ChatGPT",
            ProviderId::Antigravity => "Antigravity",
            ProviderId::Own => "Your own",
        }
    }

    /// The program that runs, for a sentence.
    pub fn program(self) -> &'static str {
        match self {
            ProviderId::Claude => "Claude Code",
            ProviderId::Chatgpt => "Codex",
            ProviderId::Antigravity => "the Antigravity CLI",
            ProviderId::Own => "your own assistant",
        }
    }

    /// True when a session can branch from a mark.
    pub fn can_fork(self) -> bool {
        self == ProviderId::Claude
    }

    /// True for the providers that take an API key. Antigravity signs in with Google only. An
    /// assistant of your own keeps the key of its address (a model), or none (a program).
    pub fn takes_key(self) -> bool {
        self != ProviderId::Antigravity
    }
}

/// An assistant that you add. Moss never lets it decide: its reads, its changes and its commands
/// go through the same checks as those of the other assistants.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub enum OwnSpec {
    /// A program of your Mac that speaks the Agent Client Protocol on its stdin and stdout. It
    /// runs as you, with its own sign-in.
    #[serde(rename_all = "camelCase")]
    Agent { command: String, args: Vec<String> },
    /// A model behind an address that speaks the chat API of OpenAI (`/chat/completions`). Moss
    /// runs the loop of the tools itself. Its key, if it needs one, is in the vault.
    #[serde(rename_all = "camelCase")]
    Model { base_url: String, model: String },
}

/// The four modes of a session. Enigma enforces each one; the assistant never decides.
///
/// | mode | files | commands |
/// |------|-------|----------|
/// | plan | none: it writes nothing, and ends with a plan | none |
/// | ask  | a proposal that waits for you | ask each, when commands are on (needs "shell") |
/// | keep | written as they come, undoable (needs "write") | ask each |
/// | auto | as keep | a fixed read-only list runs, every step is logged (needs "write" and "shell"); the rest asks |
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Plan,
    #[default]
    Ask,
    Keep,
    Auto,
}

impl Mode {
    pub fn as_str(self) -> &'static str {
        match self {
            Mode::Plan => "plan",
            Mode::Ask => "ask",
            Mode::Keep => "keep",
            Mode::Auto => "auto",
        }
    }

    /// True when a proposed change is written at once.
    pub fn writes(self) -> bool {
        matches!(self, Mode::Keep | Mode::Auto)
    }
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnUsage {
    /// Input tokens that the model read fresh, cache writes included.
    pub input_tokens: u64,
    /// Input tokens that came from the cache of the provider.
    pub cached_tokens: u64,
    pub output_tokens: u64,
    /// The cost that the program reports, or null when it reports none.
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepState {
    Running,
    Done,
    Denied,
    Failed,
}

/// What a provider tells during a turn. The service adds the session, the turn and an order.
#[derive(Debug, Clone)]
pub enum ProviderEvent {
    Start { session: Option<String>, model: Option<String> },
    Text(String),
    Thinking(String),
    Step { id: String, tool: String, target: Option<String>, state: StepState, reason: Option<String>, auto: bool },
    Usage(TurnUsage),
    Limit { status: String, resets_at: Option<u64>, used_percent: Option<f64>, window: Option<String> },
    /// A point of the session that a branch can start from.
    Mark(String),
}

/// A change that a provider proposes for one file.
#[derive(Debug, Clone)]
pub enum ProposedChange {
    Edits { path: String, edits: Vec<crate::diff::Edit>, summary: String },
    /// The whole new text of the file.
    Content { path: String, content: String, summary: String },
    /// A unified diff of one file.
    Patch { path: String, diff: String, summary: String },
}

#[derive(Debug, Clone)]
pub struct ProposeResult {
    pub ok: bool,
    /// For the model: what happened to the change.
    pub message: String,
    pub id: Option<String>,
    pub added: usize,
    pub removed: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    pub description: String,
}

/// A question that the assistant asks you, with choices (the tool AskUserQuestion).
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Question {
    pub question: String,
    pub header: String,
    pub options: Vec<QuestionOption>,
    pub multi_select: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToolSource {
    Skill,
    Mcp,
}

/// A call that waits for you (a command goes through `TurnHost::command`).
#[derive(Debug, Clone)]
pub enum Ask {
    Question { questions: Vec<Question> },
    /// A skill, or a tool of an MCP server, that you turned on: each use asks.
    Tool { source: ToolSource, name: String, tool: Option<String>, input: String },
}

#[derive(Debug, Clone)]
pub enum Answer {
    Allow { answers: Option<BTreeMap<String, String>> },
    Deny { message: String },
}

/// The decision about one command.
#[derive(Debug, Clone)]
pub enum CommandAnswer {
    /// Run this command (the one that was checked, or its rewrite in the Auto mode).
    Allow { command: String, auto: bool },
    Deny { message: String },
}

/// What a turn needs from Enigma while it runs. Enigma decides: the provider only asks.
pub trait TurnHost: Send + Sync {
    fn event(&self, e: ProviderEvent);
    /// A command waits for the decision of the mode and of the user.
    fn command(&self, command: String, description: Option<String>, cancel: Cancel) -> BoxFuture<CommandAnswer>;
    /// A question or a tool of a skill or a server waits for the user.
    fn ask(&self, ask: Ask, cancel: Cancel) -> BoxFuture<Answer>;
    /// Give a change to Enigma. It checks the change, and keeps it for the user (Plan: refuses it;
    /// Keep and Auto: writes it, undoable).
    fn propose(&self, change: ProposedChange) -> BoxFuture<ProposeResult>;
    fn guard(&self) -> Arc<Guard>;
}

/// What a program needs of a profile: its own config folder and its API key.
#[derive(Debug, Clone, Default)]
pub struct ProfileEnv {
    /// The config folder of the profile, or None for the default folder of the program.
    pub home: Option<PathBuf>,
    /// The API key from the vault, or None for the sign-in of the program.
    pub api_key: Option<String>,
    /// What an assistant of your own is, or None for the others.
    pub own: Option<OwnSpec>,
}

/// The skills and the MCP servers that a turn has on. All others stay off.
#[derive(Debug, Clone, Default)]
pub struct ExtrasOn {
    pub skills: Vec<String>,
    pub mcp: Vec<String>,
    /// An empty folder of the session. A provider copies the skills that are on into it.
    pub dir: PathBuf,
}

pub struct TurnRequest {
    pub turn_id: String,
    pub prompt: String,
    /// The instructions of the panel: its role and the rules of Moss.
    pub instructions: String,
    /// An empty folder of the session. A program that needs a folder starts here.
    pub work_dir: PathBuf,
    /// The real path of the project. The program can read only here and in the stage.
    pub repo_root: PathBuf,
    /// The real path of the stage: read-only copies of the files that you dropped.
    pub stage_dir: Option<PathBuf>,
    pub model: Option<String>,
    /// The thinking level, or None for Auto: the flag is left out.
    pub effort: Option<String>,
    /// The session of the program to continue, or None for a new session.
    pub resume: Option<String>,
    /// A branch: a new session from this mark of `resume`.
    pub fork_at: Option<String>,
    pub profile: ProfileEnv,
    pub mode: Mode,
    /// True when the session has a command tool: the mode runs commands, you turned them on (or
    /// the Auto mode is on), and the project has the consent "shell".
    pub commands: bool,
    /// Stop the turn when it uses more tokens than this.
    pub max_tokens: u64,
    pub extras: ExtrasOn,
    pub host: Arc<dyn TurnHost>,
    pub cancel: Cancel,
    /// Claude Code: where the driver puts its process, so the service can send it `set_model`.
    pub proc_slot: Arc<std::sync::Mutex<Option<Arc<crate::claude::proc::Proc>>>>,
    /// Claude Code keeps the session on this Mac, so the next turn can continue it.
    pub persist: bool,
}

#[derive(Debug, Clone)]
pub struct TurnError {
    pub code: TurnErrorCode,
    pub message: String,
}

pub struct TurnResult {
    pub ok: bool,
    pub text: String,
    /// The session of the program, for the next turn.
    pub session: Option<String>,
    pub usage: TurnUsage,
    /// The usage of each model, when the program tells it: the ledger keeps one row for each.
    pub by_model: Vec<(String, TurnUsage)>,
    /// Set when the turn stopped at a plan limit: when it resets, in ms.
    pub limited: Option<Limited>,
    pub error: Option<TurnError>,
}

#[derive(Debug, Clone, Copy)]
pub struct Limited {
    pub resets_at: Option<u64>,
}

impl TurnResult {
    pub fn failed(code: TurnErrorCode, message: impl Into<String>, session: Option<String>) -> Self {
        Self {
            ok: false,
            text: String::new(),
            session,
            usage: TurnUsage::default(),
            by_model: Vec::new(),
            limited: None,
            error: Some(TurnError { code, message: message.into() }),
        }
    }
}

/// One model of a provider, with the thinking levels of this model.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ModelChoice {
    pub value: String,
    pub name: String,
    pub description: String,
    /// The thinking levels that this model has, from the program. Empty: this model has none.
    pub efforts: Vec<String>,
    /// The level that the program uses when none is set, when it tells.
    pub default_effort: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Auth {
    pub signed_in: bool,
    /// "subscription" or "apiKey".
    pub method: Option<&'static str>,
    pub plan: Option<String>,
    /// The email, masked ("s•••@gmail.com"), as Rumi gave it.
    pub account: Option<String>,
    /// The email as the program tells it. The screens mask it.
    pub email: Option<String>,
    /// The account id (Claude: the `accountUuid` of `.claude.json`).
    pub account_id: Option<String>,
    /// The organization id (Claude: the `organizationUuid` of `.claude.json`).
    pub org_id: Option<String>,
    /// The organization name, when the program tells it.
    pub org: Option<String>,
}

/// Show only the first letter and the domain of an email address.
pub fn mask_email(email: &str) -> String {
    match email.find('@') {
        Some(0) | None => "•••".to_owned(),
        Some(at) => {
            let first: String = email.chars().take(1).collect();
            format!("{first}•••{}", &email[at..])
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProviderStatus {
    pub installed: bool,
    pub path: Option<String>,
    pub version: Option<String>,
    pub auth: Auth,
    /// The official install command. Moss shows it and runs it in a terminal after a dialog.
    pub install: String,
    pub models: Vec<ModelChoice>,
    /// Why the provider cannot run now, in words for the user, or None.
    pub problem: Option<String>,
    pub checked_at: String,
    /// Where the thinking levels of the models come from, for the screens and the report.
    pub effort_source: &'static str,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn email_masks() {
        assert_eq!(mask_email("sam@example.com"), "s•••@example.com");
        assert_eq!(mask_email("@example.com"), "•••");
        assert_eq!(mask_email("nope"), "•••");
    }

    #[test]
    fn providers_and_modes_in_json() {
        assert_eq!(serde_json::to_string(&ProviderId::Chatgpt).unwrap(), "\"chatgpt\"");
        assert_eq!(serde_json::from_str::<Mode>("\"keep\"").unwrap(), Mode::Keep);
        assert!(serde_json::from_str::<Mode>("\"bypass\"").is_err());
        assert_eq!(Mode::default(), Mode::Ask);
        assert!(Mode::Auto.writes() && !Mode::Ask.writes() && !Mode::Plan.writes());
    }
}
