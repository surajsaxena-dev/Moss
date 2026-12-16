//! The data of the env doctor (`devtools/types.ts` of Rumi). The screens read it as JSON, so the
//! names of the fields (camelCase) and the strings of the enums stay as Rumi has them.

use serde::Serialize;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolId {
    Node,
    Pnpm,
    Npm,
    Yarn,
    Bun,
    Deno,
    Python,
    Uv,
    Poetry,
    Java,
    Gradle,
    Maven,
    Go,
    Dlv,
    Rust,
    Docker,
    Git,
}

impl ToolId {
    /// The order of the checks in a report.
    pub const ORDER: [ToolId; 17] = [
        ToolId::Node,
        ToolId::Pnpm,
        ToolId::Npm,
        ToolId::Yarn,
        ToolId::Bun,
        ToolId::Deno,
        ToolId::Python,
        ToolId::Uv,
        ToolId::Poetry,
        ToolId::Java,
        ToolId::Gradle,
        ToolId::Maven,
        ToolId::Go,
        ToolId::Dlv,
        ToolId::Rust,
        ToolId::Docker,
        ToolId::Git,
    ];

    /// The name for a text: "Node", "Yarn", "Java".
    pub fn label(self) -> &'static str {
        match self {
            ToolId::Node => "Node",
            ToolId::Pnpm => "pnpm",
            ToolId::Npm => "npm",
            ToolId::Yarn => "Yarn",
            ToolId::Bun => "Bun",
            ToolId::Deno => "Deno",
            ToolId::Python => "Python",
            ToolId::Uv => "uv",
            ToolId::Poetry => "Poetry",
            ToolId::Java => "Java",
            ToolId::Gradle => "Gradle",
            ToolId::Maven => "Maven",
            ToolId::Go => "Go",
            ToolId::Dlv => "dlv",
            ToolId::Rust => "Rust",
            ToolId::Docker => "Docker",
            ToolId::Git => "Git",
        }
    }

    /// The id as the screens write it ("node", "maven").
    pub fn id(self) -> &'static str {
        match self {
            ToolId::Node => "node",
            ToolId::Pnpm => "pnpm",
            ToolId::Npm => "npm",
            ToolId::Yarn => "yarn",
            ToolId::Bun => "bun",
            ToolId::Deno => "deno",
            ToolId::Python => "python",
            ToolId::Uv => "uv",
            ToolId::Poetry => "poetry",
            ToolId::Java => "java",
            ToolId::Gradle => "gradle",
            ToolId::Maven => "maven",
            ToolId::Go => "go",
            ToolId::Dlv => "dlv",
            ToolId::Rust => "rust",
            ToolId::Docker => "docker",
            ToolId::Git => "git",
        }
    }
}

/// A tool that the project needs, and why.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Requirement {
    pub tool: ToolId,
    /// A version range as the project writes it (">=22.18", "3.12", "21"), or null for any version.
    pub range: Option<String>,
    /// The file that asks for it: ".nvmrc", "package.json", "go.mod".
    pub file: String,
    /// 0 for the whole file.
    pub line: u32,
    /// Plain words: "the Node version of .nvmrc".
    pub why: String,
}

/// A tool that Moss found on this computer.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ToolFound {
    pub tool: ToolId,
    pub version: Option<String>,
    /// The file name only, never a full path of the user (for example "node").
    pub program: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum CheckState {
    Ok,
    Missing,
    WrongVersion,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EnvCheck {
    pub requirement: Requirement,
    pub found: Option<ToolFound>,
    pub state: CheckState,
    /// Plain words: "Node 20.11 is on this computer. .nvmrc asks for 22."
    pub detail: String,
    /// A command that you can run yourself, for example "brew install go". Moss never runs it.
    pub fix: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum NoteKind {
    Venv,
    Dependencies,
    EnvFile,
    Database,
    Docker,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum NoteState {
    Ok,
    Missing,
}

/// Things in the project that a new developer needs too: a virtual environment, the dependencies.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EnvNote {
    pub kind: NoteKind,
    pub state: NoteState,
    pub title: String,
    pub detail: String,
    pub fix: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct EnvReport {
    pub checks: Vec<EnvCheck>,
    pub notes: Vec<EnvNote>,
}
