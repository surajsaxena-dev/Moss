//! The assistants that you add (the provider "own"). Each one is a profile with what it is:
//!
//! - **A program** of your Mac that speaks the Agent Client Protocol on its stdin and stdout
//!   (`agent.rs`): Gemini CLI, Goose, an adapter of Claude Code and the like.
//! - **A model** behind an address with the chat API of OpenAI (`model.rs`): Ollama, LM Studio,
//!   OpenRouter, or any other. Moss runs the loop of the tools itself.
//!
//! Both go through Enigma as the other assistants do: a read of the project goes through the guard
//! (no secret file, nothing outside the project and the stage), a change is a proposal that the
//! mode decides, and a command is decided by the mode and by you. Each one has its own consent for
//! each project, since each one sends the code to its own place.

pub mod agent;
pub mod model;

use crate::programs::Programs;
use crate::store::ProfileRow;
use crate::types::*;
use crate::util::{Cancel, TurnErrorCode, now_iso};
use enigma_core::{EngineError, Result};
use serde_json::json;
use std::path::{Component, Path, PathBuf};

/// The words that an assistant of your own gets with the rules of the panel.
pub(crate) const NOTE: &str = "Moss keeps each change to a file as a proposal, and the user decides what happens to it. After you write a file, the file on disk can still show the old text: do not write it again. Read only the files of the project; Moss never gives secret files such as .env.";

const MAX_ARGS: usize = 32;
const MAX_WORD: usize = 1024;
/// A file that an assistant reads: larger ones are read by parts (a line and a number of lines).
const MAX_READ: u64 = 1024 * 1024;
const MAX_COMMAND: usize = 4000;

fn invalid(message: &str) -> EngineError {
    EngineError::invalid(message)
}

/// Check and tidy what you typed for an assistant of your own.
pub fn check_spec(spec: OwnSpec) -> Result<OwnSpec> {
    match spec {
        OwnSpec::Agent { command, args } => {
            let command = command.trim().to_owned();
            if command.is_empty() || command.len() > MAX_WORD || command.chars().any(char::is_control) {
                return Err(invalid("Give the program by its name or by its absolute path, on one line."));
            }
            if !command.starts_with('/') && (command.contains('/') || command.contains(char::is_whitespace)) {
                return Err(invalid("Give the program by its name (found on your PATH) or by its absolute path, and its arguments in their own field."));
            }
            if args.len() > MAX_ARGS || args.iter().any(|a| a.len() > MAX_WORD || a.chars().any(char::is_control)) {
                return Err(invalid("A program has at most 32 arguments, each on one line."));
            }
            Ok(OwnSpec::Agent { command, args })
        }
        OwnSpec::Model { base_url, model } => {
            let base_url = model::check_base(&base_url)?;
            let model = model.trim().to_owned();
            if model.is_empty() || model.len() > 200 || !model.chars().all(|c| c.is_ascii_graphic()) {
                return Err(invalid("A model name has 1 to 200 characters, with no spaces."));
            }
            Ok(OwnSpec::Model { base_url, model })
        }
    }
}

/// Where the code goes, for the dialog of the consent.
pub fn consent_words(row: &ProfileRow, has_key: bool) -> String {
    match &row.own {
        Some(OwnSpec::Agent { command, args }) => {
            let shown = std::iter::once(command.as_str()).chain(args.iter().map(String::as_str)).collect::<Vec<_>>().join(" ");
            format!(
                "Moss runs \"{}\" as your assistant. It runs as you, with its own sign-in: it can read the files of your user and use the network, as your own programs can. What it asks of Moss goes through the checks of Moss: reads of this project (no secret files), each change as a proposal, each command. The code goes wherever this program sends it.",
                crate::util::cut(&shown, 300)
            )
        }
        Some(OwnSpec::Model { base_url, model }) => format!(
            "Moss sends the files that the model asks to read (no secret files) to {} (model {model}){}. Each change comes as a proposal, and each command asks first.",
            model::host_of(base_url),
            if has_key { ", with the key in your vault" } else { "" }
        ),
        None => "This profile is not an assistant of your own.".to_owned(),
    }
}

/// The state of an assistant of your own. It runs no program and sends no request.
pub fn status(programs: &Programs, profile: &ProfileEnv) -> ProviderStatus {
    let mut s = ProviderStatus {
        installed: false,
        path: None,
        version: None,
        auth: Auth::default(),
        install: String::new(),
        models: Vec::new(),
        problem: None,
        checked_at: now_iso(),
        effort_source: "none",
    };
    match &profile.own {
        // The default row of the list (no assistant of your own yet) is ready for nothing.
        None => s.problem = Some("Add an assistant of your own: a program or a model.".to_owned()),
        Some(OwnSpec::Agent { command, .. }) => match programs.locate(command) {
            Some(path) => {
                s.installed = true;
                s.path = Some(path.to_string_lossy().into_owned());
                // The program signs in its own way: Moss learns of a missing sign-in at the start of a turn.
                s.auth.signed_in = true;
            }
            None => s.problem = Some(format!("Moss does not find \"{command}\" on this Mac.")),
        },
        Some(OwnSpec::Model { base_url, model }) => {
            s.installed = true;
            let local = model::is_local(base_url);
            s.auth.signed_in = local || profile.api_key.is_some();
            s.auth.method = profile.api_key.as_ref().map(|_| "apiKey");
            if !s.auth.signed_in {
                s.problem = Some(format!("Give the key of {}.", model::host_of(base_url)));
            }
            s.models = vec![ModelChoice {
                value: model.clone(),
                name: model.clone(),
                description: model::host_of(base_url),
                efforts: Vec::new(),
                default_effort: None,
            }];
        }
    }
    s
}

/// A turn of an assistant of your own.
pub async fn turn(programs: &Programs, req: TurnRequest) -> TurnResult {
    match req.profile.own.clone() {
        Some(OwnSpec::Agent { command, args }) => agent::turn(programs, &command, &args, req).await,
        Some(OwnSpec::Model { base_url, model }) => model::turn(&base_url, &model, req).await,
        None => TurnResult::failed(TurnErrorCode::Missing, "This profile is not an assistant of your own.", None),
    }
}

// ---- what both kinds share ------------------------------------------------------

/// An absolute path with no "..", "~" or "$": a relative one starts at the root of the project.
pub(crate) fn absolute(req: &TurnRequest, raw: &str) -> std::result::Result<PathBuf, String> {
    let raw = raw.trim();
    if raw.is_empty() || raw.contains('\0') || raw.starts_with('~') || raw.contains('$') {
        return Err("Name the file by its path in the project.".to_owned());
    }
    let path = if Path::new(raw).is_absolute() { PathBuf::from(raw) } else { req.repo_root.join(raw) };
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::ParentDir => return Err("A path has no \"..\".".to_owned()),
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}

/// The path of a file of the project, from its root, with "/".
pub(crate) fn rel_of(req: &TurnRequest, abs: &Path) -> Option<String> {
    let rel = abs.strip_prefix(&req.repo_root).ok()?;
    let parts: Vec<String> = rel.components().map(|c| c.as_os_str().to_string_lossy().into_owned()).collect();
    (!parts.is_empty()).then(|| parts.join("/"))
}

/// Read a text file of the project or of the stage. The guard decides; `line` counts from 1.
pub(crate) fn read_text(req: &TurnRequest, abs: &Path, line: Option<usize>, limit: Option<usize>) -> std::result::Result<String, String> {
    let d = req.host.guard().before("Read", &json!({ "file_path": abs.to_string_lossy() }));
    if !d.allow {
        return Err(d.reason.unwrap_or_else(|| "Moss does not let you read this file.".to_owned()));
    }
    let meta = std::fs::metadata(abs).map_err(|_| "The file does not exist.".to_owned())?;
    if !meta.is_file() {
        return Err("This is not a file.".to_owned());
    }
    if meta.len() > MAX_READ && line.is_none() && limit.is_none() {
        return Err("The file is larger than 1 MB: read a part of it, with a line and a number of lines.".to_owned());
    }
    let bytes = std::fs::read(abs).map_err(|e| format!("The file does not read: {e}"))?;
    if bytes.contains(&0) {
        return Err("This is not a text file.".to_owned());
    }
    let text = String::from_utf8_lossy(&bytes).into_owned();
    if line.is_none() && limit.is_none() {
        return Ok(text);
    }
    let start = line.unwrap_or(1).max(1) - 1;
    let lines: Vec<&str> = text.split_inclusive('\n').skip(start).take(limit.unwrap_or(usize::MAX)).collect();
    let part = lines.concat();
    if part.len() as u64 > MAX_READ {
        return Err("This part is larger than 1 MB: read fewer lines.".to_owned());
    }
    Ok(part)
}

/// Give the whole new text of a file of the project to Enigma, as a proposal.
pub(crate) async fn propose(req: &TurnRequest, abs: &Path, content: String) -> std::result::Result<String, String> {
    let Some(rel) = rel_of(req, abs) else { return Err("Moss lets you change only the files of the project.".to_owned()) };
    let r = req.host.propose(ProposedChange::Content { path: rel.clone(), content, summary: format!("Change {rel}") }).await;
    if r.ok { Ok(r.message) } else { Err(r.message) }
}

/// A command: the mode and the user decide. Moss runs an allowed command at the root of the
/// project, where the question says it runs, and gives back its exit code and output.
pub(crate) async fn run_command(req: &TurnRequest, command: &str, description: Option<String>, cancel: &Cancel) -> String {
    if !req.commands {
        return "The user did not allow commands in this session.".to_owned();
    }
    if command.len() > MAX_COMMAND || command.contains('\0') {
        return format!("Moss runs only a command of at most {MAX_COMMAND} characters.");
    }
    match req.host.command(command.to_owned(), description, cancel.clone()).await {
        CommandAnswer::Allow { command, .. } => {
            let (code, output) = crate::antigravity::run_command(&command, &req.repo_root, cancel).await;
            format!("Moss ran the command (exit code {}). Its output:\n{output}", code.map_or("none".to_owned(), |c| c.to_string()))
        }
        CommandAnswer::Deny { message } => format!("The command did not run: {message}"),
    }
}

/// A step of the turn, for the thread of the panel.
pub(crate) fn step(req: &TurnRequest, id: &str, tool: &str, target: Option<String>, state: StepState, reason: Option<String>) {
    req.host.event(ProviderEvent::Step { id: id.to_owned(), tool: tool.to_owned(), target, state, reason, auto: false });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_program_is_a_name_or_an_absolute_path_with_its_arguments_apart() {
        let ok = check_spec(OwnSpec::Agent { command: " gemini ".to_owned(), args: vec!["--experimental-acp".to_owned()] }).unwrap();
        assert_eq!(ok, OwnSpec::Agent { command: "gemini".to_owned(), args: vec!["--experimental-acp".to_owned()] });
        assert!(check_spec(OwnSpec::Agent { command: "/opt/homebrew/bin/goose".to_owned(), args: vec!["acp".to_owned()] }).is_ok());
        for bad in ["", "gemini --experimental-acp", "./agent", "bin/agent", "a\nb"] {
            assert!(check_spec(OwnSpec::Agent { command: bad.to_owned(), args: vec![] }).is_err(), "{bad:?}");
        }
        assert!(check_spec(OwnSpec::Agent { command: "x".to_owned(), args: vec!["a\nb".to_owned()] }).is_err());
        assert!(check_spec(OwnSpec::Agent { command: "x".to_owned(), args: vec!["a".to_owned(); 33] }).is_err());
    }

    #[test]
    fn a_model_has_a_name_with_no_spaces() {
        let ok = check_spec(OwnSpec::Model { base_url: "http://localhost:11434/v1/".to_owned(), model: "qwen3:8b".to_owned() }).unwrap();
        assert_eq!(ok, OwnSpec::Model { base_url: "http://localhost:11434/v1".to_owned(), model: "qwen3:8b".to_owned() });
        assert!(check_spec(OwnSpec::Model { base_url: "https://openrouter.ai/api/v1".to_owned(), model: "two words".to_owned() }).is_err());
    }
}
