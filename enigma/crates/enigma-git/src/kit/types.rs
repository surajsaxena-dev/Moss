//! The types of the Simple mode: the facts of a repo, the actions of the
//! catalog, their fields and their plans.

use enigma_core::Scope;
use serde::Deserialize;
use std::collections::HashMap;

/// A value that a screen sends for a field of an action.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum Value {
    Bool(bool),
    Str(String),
    List(Vec<String>),
}

pub type Values = HashMap<String, Value>;

/// How much an action changes:
/// - read: nothing changes.
/// - safe: your files or your saves change, and Undo brings them back.
/// - history: the saves themselves change, and Undo brings them back.
/// - shared: a shared place (a remote) changes. Undo cannot take it back from there.
/// - danger: the action can replace work on a shared place. Moss asks you in a dialog.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Risk {
    Read,
    Safe,
    History,
    Shared,
    Danger,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FieldKind {
    Message,
    Text,
    Branch,
    AnyBranch,
    NewBranch,
    Commit,
    Files,
    File,
    Remote,
    NewRemote,
    Url,
    Tag,
    NewTag,
    Stash,
    Bool,
    Choice,
    Name,
    Email,
    Pattern,
}

#[derive(Debug, Clone, Copy)]
pub struct Field {
    pub id: &'static str,
    pub kind: FieldKind,
    pub label: &'static str,
    pub required: bool,
    pub choices: &'static [&'static str],
}

/// One git command of a plan: arguments only, never a shell line.
#[derive(Debug, Clone, Default)]
pub struct Step {
    pub args: Vec<String>,
    /// Text for the input of git (a commit message).
    pub input: Option<String>,
    /// The step talks to a remote: it runs with your own git config.
    pub network: bool,
    /// The action goes on when this step fails.
    pub optional: bool,
    /// Extra environment, for example GIT_EDITOR=true for a "continue".
    pub env: Vec<(String, String)>,
}

impl Step {
    pub fn new(args: Vec<String>) -> Self {
        Self { args, ..Self::default() }
    }
    pub fn input(mut self, text: String) -> Self {
        self.input = Some(text);
        self
    }
    pub fn network(mut self) -> Self {
        self.network = true;
        self
    }
    pub fn env(mut self, key: &str, value: &str) -> Self {
        self.env.push((key.to_owned(), value.to_owned()));
        self
    }
}

#[derive(Debug, Clone)]
pub struct Plan {
    pub steps: Vec<Step>,
    /// What happens, in plain words.
    pub explain: String,
    /// Paths that the action can remove from the working tree.
    pub removes: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Special {
    Conflicts,
    Clone,
    Undo,
    Ignore,
}

/// A problem with a value or with the moment of an action.
#[derive(Debug, Clone)]
pub struct KitError {
    pub message: String,
    /// The field with the problem, when there is one.
    pub field: Option<String>,
}

impl KitError {
    pub fn new(message: impl Into<String>) -> Self {
        Self { message: message.into(), field: None }
    }
    pub fn field(message: impl Into<String>, field: &str) -> Self {
        Self { message: message.into(), field: Some(field.to_owned()) }
    }
}

pub type Blocked = fn(&Facts) -> Option<String>;
pub type PlanFn = fn(&Values, &Facts) -> Result<Plan, KitError>;

pub struct Action {
    pub id: &'static str,
    pub title: &'static str,
    pub risk: Risk,
    /// "ideas.delete" is a history change with "force".
    pub force_is_history: bool,
    pub consents: &'static [Scope],
    /// The action talks to a remote. It needs the consent "shell" too.
    pub network: bool,
    /// The action changes the whole git repo, not only the folder.
    pub whole_repo: bool,
    pub fields: &'static [Field],
    pub blocked: Option<Blocked>,
    pub plan: Option<PlanFn>,
    /// Undo works for it: a snapshot before the action.
    pub snapshot: bool,
    pub special: Option<Special>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FileState {
    New,
    Changed,
    Deleted,
    Renamed,
    Conflict,
}

#[derive(Debug, Clone)]
pub struct FileFact {
    pub path: String,
    pub state: FileState,
    pub staged: bool,
}

#[derive(Debug, Clone)]
pub struct CommitFact {
    pub hash: String,
    pub short: String,
    pub subject: String,
}

#[derive(Debug, Clone)]
pub struct BranchFact {
    pub name: String,
    pub current: bool,
    /// True when its saves are all in the branch in front.
    pub merged: bool,
}

/// What the catalog knows about a repo: Enigma reads it with git before each action.
#[derive(Debug, Clone, Default)]
pub struct Facts {
    /// True when the folder is in a git repo.
    pub repo: bool,
    /// The name of the top folder of a larger git repo, when the folder is a part of it.
    pub part_of: Option<String>,
    pub branch: Option<String>,
    pub head: Option<String>,
    pub detached: bool,
    /// True when the branch has no save yet.
    pub unborn: bool,
    pub upstream: Option<String>,
    pub ahead: u64,
    pub files: Vec<FileFact>,
    /// Changed secret files. A save never takes them, and Undo never throws them away.
    pub hidden: u64,
    /// "merge", "rebase", "cherry-pick", "revert" or "bisect".
    pub operation: Option<&'static str>,
    pub branches: Vec<BranchFact>,
    pub remote_branches: Vec<String>,
    pub remotes: Vec<(String, String)>,
    pub tags: Vec<String>,
    pub stashes: Vec<(String, String)>,
    pub recent: Vec<CommitFact>,
    /// The last action that Undo can take back.
    pub can_undo: bool,
}
