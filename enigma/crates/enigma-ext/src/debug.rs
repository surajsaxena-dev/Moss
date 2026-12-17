//! The debuggers of extensions, for the configurations of `.vscode/launch.json`.
//!
//! - The files of a project can name any program, with its arguments and with tasks before it. So Moss
//!   shows what a configuration runs in a native dialog the first time, and again when it changes. It
//!   remembers the SHA-256 of what you allowed, for each project.
//! - What you saw is what runs: the process of the extensions gets the configuration and the tasks from
//!   here, and does not read the files again.
//! - A configuration that an extension makes itself asks nothing more: you let its code run before, and it
//!   could start the program without Moss.

use crate::host::Hosts;
use crate::jsonc;
use crate::package::DebuggerPart;
use crate::shelf::Shelf;
use enigma_core::store::{make_private_dir, write_atomic};
use enigma_core::{Confirm, Core, EngineError, Repo, Result};
use enigma_debug::manager::{DebugManager, Info, StartOptions};
use enigma_debug::types::{ExceptionMode, Language, Mode, SourceBreakpoint};
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

const MAX_FILE: u64 = 1024 * 1024;
const MAX_ALLOWED: usize = 200;
/// The most that the dialog shows: what comes after it is there by name.
const LINES: usize = 12;
const LINE: usize = 160;

/// What to start: a configuration of launch.json by its name, or one that an extension wants.
pub enum What {
    Name(String),
    Wanted { key: String, name: String, debugger: String },
}

pub struct Debuggers {
    core: Arc<Core>,
    shelf: Arc<Shelf>,
    hosts: Arc<Hosts>,
    runs: Arc<DebugManager>,
    writing: Mutex<()>,
}

/// A configuration with everything that it runs.
#[derive(Debug)]
struct Plan {
    config: Value,
    /// The tasks before the program and after it, in their order.
    tasks: Vec<Value>,
    after: Vec<Value>,
    inputs: Value,
}

impl Debuggers {
    pub fn new(core: &Arc<Core>, shelf: Arc<Shelf>, hosts: Arc<Hosts>, runs: Arc<DebugManager>) -> Arc<Self> {
        Arc::new(Self { core: core.clone(), shelf, hosts, runs, writing: Mutex::new(()) })
    }

    /// The debuggers of the extensions that may run their code: the name of the extension, and its debugger.
    fn all(&self) -> Vec<(String, DebuggerPart)> {
        let on = |i: &crate::shelf::Installed| i.record.enabled && i.record.code_allowed && i.package.parts.runs_code;
        self.shelf.list().into_iter().filter(on).flat_map(|i| i.package.parts.debuggers.into_iter().map(move |d| (i.package.name.clone(), d))).collect()
    }

    /// The configurations of the project, with the ones that Moss cannot start and why, and the debuggers.
    pub fn list(&self, repo: &Repo) -> Value {
        let all = self.all();
        let debuggers: Vec<Value> = all.iter().map(|(ext, d)| json!({ "type": d.kind, "label": d.label, "languages": d.languages, "ext": ext })).collect();
        let (file, error) = match read(repo, "launch.json") {
            Ok(f) => (f, None),
            Err(e) => (None, Some(e.message)),
        };
        let launch = file.as_ref().unwrap_or(&Value::Null);
        let names = |v: &Value| v.as_array().cloned().unwrap_or_default().into_iter().filter(|c| c["name"].is_string());
        let mut configs: Vec<Value> = names(&launch["configurations"])
            .filter_map(|c| {
                let kind = c["type"].as_str()?;
                let by = all.iter().find(|(_, d)| d.kind == kind).map(|(ext, _)| ext.clone());
                let why = match (&by, own(kind)) {
                    (Some(_), _) => None,
                    (None, Some(name)) => Some(format!("Moss debugs {name} itself: choose the file of the program.")),
                    (None, None) => Some(format!("No extension of yours has a debugger for \"{}\".", cut(kind, 60))),
                };
                Some(json!({ "name": c["name"], "type": kind, "request": c["request"], "by": by, "own": own(kind).is_some(), "why": why }))
            })
            .collect();
        configs.extend(names(&launch["compounds"]).map(|c| {
            json!({ "name": c["name"], "type": "compound", "request": null, "by": null, "own": false, "why": "Moss does not start several programs at once yet." })
        }));
        json!({ "file": file.is_some(), "error": error, "configs": configs, "debuggers": debuggers })
    }

    /// Start a run with the debugger of an extension.
    pub async fn start(&self, repo: Repo, conn: u64, what: What, breakpoints: HashMap<String, Vec<SourceBreakpoint>>, exceptions: ExceptionMode) -> Result<Info> {
        let (kind, program, ask) = match what {
            What::Wanted { key, name, debugger } => (cut(&debugger, 60), cut(&name, 120), json!({ "wanted": key })),
            What::Name(name) => {
                let plan = plan(&repo, &name)?;
                let kind = plan.config["type"].as_str().unwrap_or("").to_owned();
                let Some((ext, _)) = self.all().into_iter().find(|(_, d)| d.kind == kind) else {
                    return Err(EngineError::unavailable(format!("No extension of yours has a debugger for \"{}\".", cut(&kind, 60))));
                };
                self.hosts.runs_in(&repo)?;
                self.allow(&repo, &name, &ext, &plan).await?;
                (kind, cut(&name, 120), json!({ "config": plan.config, "tasks": plan.tasks, "after": plan.after, "inputs": plan.inputs }))
            }
        };
        let given = self.hosts.adapter(&repo, kind, ask)?;
        let options = StartOptions {
            repo,
            conn,
            language: Language::Extension,
            mode: Mode::Debug,
            program,
            module: false,
            project: None,
            stop_on_entry: false,
            watch: false,
            breakpoints,
            exceptions,
        };
        self.runs.start(options, Some(given)).await
    }

    // ---- Your yes ----

    fn allowed_file(&self) -> PathBuf {
        self.core.data_dir.join("ext").join("launch-allowed.json")
    }

    fn allowed(&self) -> BTreeMap<String, Vec<String>> {
        std::fs::read(self.allowed_file()).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    /// Ask with what it runs, unless you allowed exactly this in this project before.
    async fn allow(&self, repo: &Repo, name: &str, ext: &str, plan: &Plan) -> Result<()> {
        let mut what = json!({ "config": plan.config, "tasks": plan.tasks, "after": plan.after, "inputs": plan.inputs });
        if what.to_string().contains("${config:") {
            // The settings of the project say a part of the command.
            what["settings"] = read(repo, "settings.json").ok().flatten().unwrap_or(Value::Null);
        }
        let sum = enigma_lsp::install::hex(ring::digest::digest(&ring::digest::SHA256, what.to_string().as_bytes()).as_ref());
        if self.allowed().get(&repo.id).is_some_and(|l| l.contains(&sum)) {
            return Ok(());
        }
        self.core
            .ask(Confirm {
                title: "Start a program of the project".into(),
                message: format!(
                    "Start \"{}\" of .vscode/launch.json in \"{}\"?\n\n{}\n\n{} runs this as you, like a terminal does. Moss asks again when it changes.",
                    plain(name, 80),
                    plain(&repo.name, 60),
                    runs(plan).join("\n"),
                    plain(ext, 60)
                ),
                action: "Start".into(),
            })
            .await?;
        let _one = self.writing.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.allowed();
        let list = all.entry(repo.id.clone()).or_default();
        list.push(sum);
        if list.len() > MAX_ALLOWED {
            list.remove(0);
        }
        make_private_dir(&self.core.data_dir.join("ext"))?;
        write_atomic(&self.allowed_file(), &serde_json::to_vec_pretty(&all).map_err(|e| EngineError::internal(e.to_string()))?, 0o600)
    }

    /// A project that left the list asks again when it comes back.
    pub fn forget(&self, repo_id: &str) {
        let _one = self.writing.lock().unwrap_or_else(|e| e.into_inner());
        let mut all = self.allowed();
        if all.remove(repo_id).is_some()
            && let Ok(bytes) = serde_json::to_vec_pretty(&all)
        {
            let _ = write_atomic(&self.allowed_file(), &bytes, 0o600);
        }
    }
}

/// The languages that Moss debugs itself, by the names that launch.json has for them.
fn own(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "node" | "pwa-node" | "node2" => "Node",
        "python" | "debugpy" => "Python",
        "go" => "Go",
        "java" => "Java",
        _ => return None,
    })
}

/// A file of the folder .vscode, or None when the project does not have it.
fn read(repo: &Repo, name: &str) -> Result<Option<Value>> {
    let file = enigma_core::paths::resolve(&repo.root, &format!(".vscode/{name}"))?;
    let Ok(meta) = std::fs::metadata(&file) else { return Ok(None) };
    if !meta.is_file() || meta.len() > MAX_FILE {
        return Err(EngineError::limit(format!(".vscode/{name} is not a file that Moss reads.")));
    }
    let text = String::from_utf8_lossy(&std::fs::read(&file)?).into_owned();
    jsonc::parse(&text).map(Some).map_err(|e| {
        let why = e.message.split_once(": ").map_or(e.message.as_str(), |(_, w)| w);
        EngineError::invalid(format!(".vscode/{name} has a mistake: {why}"))
    })
}

/// The parts for macOS take the place of the general ones.
fn on_mac(mut v: Value) -> Value {
    if let Some(o) = v.as_object_mut() {
        let mac = o.remove("osx");
        o.remove("windows");
        o.remove("linux");
        if let Some(Value::Object(mac)) = mac {
            o.extend(mac);
        }
    }
    v
}

fn plan(repo: &Repo, name: &str) -> Result<Plan> {
    let launch = read(repo, "launch.json")?.ok_or_else(|| EngineError::not_found("The project has no .vscode/launch.json."))?;
    let found = launch["configurations"].as_array().and_then(|l| l.iter().find(|c| c["name"] == name && c["type"].is_string()));
    let config = on_mac(found.cloned().ok_or_else(|| EngineError::not_found(format!(".vscode/launch.json has no configuration \"{}\" now.", cut(name, 80))))?);
    let (mut tasks, mut after, mut inputs) = (Vec::new(), Vec::new(), launch["inputs"].as_array().cloned().unwrap_or_default());
    if !config["preLaunchTask"].is_null() || !config["postDebugTask"].is_null() {
        let file = read(repo, "tasks.json")?.unwrap_or(Value::Null);
        inputs.extend(file["inputs"].as_array().cloned().unwrap_or_default());
        gather(&file, &config["preLaunchTask"], &mut Vec::new(), &mut tasks)?;
        gather(&file, &config["postDebugTask"], &mut Vec::new(), &mut after)?;
    }
    Ok(Plan { config, tasks, after, inputs: inputs.into() })
}

/// The task that a name means, after the ones that it depends on.
fn gather(file: &Value, name: &Value, seen: &mut Vec<String>, out: &mut Vec<Value>) -> Result<()> {
    let label = match name {
        Value::Null => return Ok(()),
        Value::String(s) => s.clone(),
        other => other["task"].as_str().unwrap_or("").to_owned(),
    };
    if seen.contains(&label) || seen.len() > 40 {
        return Ok(());
    }
    seen.push(label.clone());
    let default = label == "${defaultBuildTask}";
    let builds = |t: &Value| t["group"]["kind"] == "build" && t["group"]["isDefault"] == true;
    let fits = |t: &&Value| if default { builds(t) } else { t["label"] == *label || t["taskName"] == *label };
    let found = file["tasks"].as_array().and_then(|l| l.iter().find(fits)).cloned().map(on_mac);
    let script = |s: &str, at: Option<&str>| json!({ "label": label, "type": "process", "command": "npm", "args": ["run", s], "options": { "cwd": at.unwrap_or(".") } });
    let quoted = plain(&label, 80);
    let task = match (found, label.strip_prefix("npm: ")) {
        (Some(t), _) => {
            let needs = match &t["dependsOn"] {
                Value::Array(l) => l.clone(),
                one => vec![one.clone()],
            };
            for n in &needs {
                gather(file, n, seen, out)?;
            }
            if t["isBackground"] == true {
                return Err(EngineError::unavailable(format!("The task \"{quoted}\" never ends by itself, and Moss does not wait for such a task yet. Start it in a terminal, and take it out of launch.json.")));
            }
            match (t["type"].as_str(), t["script"].as_str()) {
                (Some("npm"), Some(s)) => script(s, t["path"].as_str()),
                _ if t["command"].is_null() && !t["dependsOn"].is_null() => return Ok(()),
                _ if t["command"].is_null() => return Err(no_task(&quoted)),
                (kind, _) => json!({
                    "label": label, "type": if matches!(kind, None | Some("shell")) { "shell" } else { "process" }, "command": t["command"], "args": t["args"],
                    "options": { "cwd": t["options"]["cwd"], "env": t["options"]["env"] },
                }),
            }
        }
        (None, Some(s)) => script(s, None),
        (None, None) => return Err(no_task(&quoted)),
    };
    out.push(task);
    Ok(())
}

fn no_task(label: &str) -> EngineError {
    EngineError::unavailable(format!("Moss found no task \"{label}\" in .vscode/tasks.json. It does not run the tasks of extensions yet."))
}

// ---- What the dialog shows -----------------------------------------------------------------------------------

fn cut(text: &str, most: usize) -> String {
    text.chars().take(most).collect()
}

/// A text in one line, with no sign that hides or turns another one, and not longer than it may be.
fn plain(text: &str, most: usize) -> String {
    let mut out = String::new();
    let (mut n, all) = (0, text.chars().count());
    for c in text.chars().take(most) {
        n += 1;
        let hides = c.is_control() || matches!(c, '\u{ad}' | '\u{61c}' | '\u{180e}' | '\u{200b}'..='\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{feff}' | '\u{e0000}'..='\u{e0fff}');
        if hides { out.extend(c.escape_unicode()) } else { out.push(c) }
    }
    if all > n {
        out.push_str(&format!("… ({} more characters)", all - n));
    }
    out
}

/// A word as a shell reads it.
fn word(v: &Value) -> String {
    let text = match v {
        Value::String(s) => s.clone(),
        Value::Object(o) if o.get("value").is_some_and(Value::is_string) => o["value"].as_str().unwrap_or("").to_owned(),
        other => other.to_string(),
    };
    if !text.is_empty() && !text.contains(|c: char| c.is_whitespace() || "'\"`;&|<>()\\*?!#~".contains(c)) { text } else { format!("'{}'", text.replace('\'', "'\\''")) }
}

fn line(command: &str, args: &Value) -> String {
    let args = args.as_array().into_iter().flatten().map(word);
    std::iter::once(command.to_owned()).chain(args).collect::<Vec<_>>().join(" ")
}

/// Every command, and then every other key of the configuration: none stays out, the long ones by name.
fn runs(plan: &Plan) -> Vec<String> {
    let empty = Map::new();
    let config = plan.config.as_object().unwrap_or(&empty);
    let task = |t: &Value| {
        let command = t["command"].as_str().map(str::to_owned).unwrap_or_else(|| word(&t["command"]));
        let more: Vec<String> = ["cwd", "env"].iter().filter(|k| !t["options"][**k].is_null()).map(|k| format!("{k}: {}", t["options"][*k])).collect();
        line(&command, &t["args"]) + &if more.is_empty() { String::new() } else { format!("   ({})", more.join(", ")) }
    };
    let mut rows: Vec<(String, String)> = plan.tasks.iter().map(|t| ("first".to_owned(), task(t))).collect();
    let program = config.get("program").filter(|p| p.is_string());
    if let Some(p) = program {
        rows.push(("program".into(), line(&word(p), config.get("args").unwrap_or(&Value::Null))));
    }
    rows.extend(plan.after.iter().map(|t| ("after it".to_owned(), task(t))));
    let shown = |k: &str| matches!(k, "name" | "type" | "preLaunchTask" | "postDebugTask" | "presentation" | "internalConsoleOptions") || (program.is_some() && (k == "program" || (k == "args" && config[k].is_array())));
    let value = |v: &Value| v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string());
    rows.extend(config.iter().filter(|(k, v)| !shown(k) && !(*k == "request" && *v == "launch")).map(|(k, v)| (k.clone(), value(v))));
    let used = plan.config.to_string() + &Value::from(plan.tasks.clone()).to_string();
    for i in plan.inputs.as_array().into_iter().flatten() {
        let id = i["id"].as_str().unwrap_or("");
        if i["type"] == "command" && used.contains(&format!("${{input:{id}}}")) {
            rows.push((format!("input {id}"), format!("command {} {}", value(&i["command"]), i["args"])));
        }
    }
    let late: Vec<String> = rows.iter().skip(LINES).map(|(k, _)| plain(k, 40)).collect();
    let mut out: Vec<String> = rows.iter().take(LINES).map(|(k, v)| format!("{}: {}", plain(k, 40), plain(v, LINE))).collect();
    if !late.is_empty() {
        out.push(format!("And more, see the file: {}", plain(&late.join(", "), 300)));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan_of(config: Value, tasks: Value) -> Result<Plan> {
        let (mut first, mut after) = (Vec::new(), Vec::new());
        let config = on_mac(config);
        gather(&tasks, &config["preLaunchTask"], &mut Vec::new(), &mut first)?;
        gather(&tasks, &config["postDebugTask"], &mut Vec::new(), &mut after)?;
        Ok(Plan { config, tasks: first, after, inputs: tasks["inputs"].clone() })
    }

    #[test]
    fn the_dialog_shows_every_command_and_every_key() {
        let p = plan_of(
            json!({ "name": "Demo", "type": "lldb", "request": "launch", "program": "${workspaceFolder}/a b", "args": ["--fast", "it's"], "cwd": "/tmp",
                    "preLaunchTask": "all", "postDebugTask": "clean", "initCommands": ["platform shell rm x"], "osx": { "cwd": "/private" }, "windows": { "cwd": "C:" } }),
            json!({ "tasks": [
                { "label": "all", "type": "shell", "command": "make", "args": ["demo"], "dependsOn": ["gen", "npm: css"], "options": { "env": { "CC": "clang" } } },
                { "label": "gen", "type": "process", "command": "./gen", "osx": { "command": "./gen-mac" }, "dependsOn": "all" },
                { "label": "clean", "command": "rm -rf build" }
            ] }),
        )
        .unwrap();
        assert_eq!(
            runs(&p),
            [
                "first: ./gen-mac",
                "first: npm run css   (cwd: \".\")",
                "first: make demo   (env: {\"CC\":\"clang\"})",
                "program: '${workspaceFolder}/a b' --fast 'it'\\''s'",
                "after it: rm -rf build",
                "cwd: /private",
                "initCommands: [\"platform shell rm x\"]",
            ]
        );
    }

    #[test]
    fn nothing_hides_in_the_dialog() {
        let mut config = json!({ "type": "t", "program": format!("{}\u{202e}\nrm", "x".repeat(10)), "request": "attach" });
        for i in 0..20 {
            config[format!("k{i:02}")] = json!("y".repeat(500));
        }
        config["zz"] = json!(["evil"]);
        let rows = runs(&plan_of(config, Value::Null).unwrap());
        assert!(rows[0].starts_with("program: 'xxxxxxxxxx\\u{202e}\\u{a}rm'"), "{}", rows[0]);
        assert!(rows.iter().any(|r| r.contains("… (340 more characters)")));
        assert!(rows.last().unwrap().contains("zz"), "a key that has no place is there by name: {rows:?}");
    }

    #[test]
    fn a_task_that_moss_cannot_run_says_so() {
        let tasks = json!({ "tasks": [{ "label": "watch", "command": "tsc -w", "isBackground": true }, { "label": "b", "type": "cargo" }, { "label": "d", "command": "x", "group": { "kind": "build", "isDefault": true } }] });
        for (name, why) in [("watch", "never ends"), ("b", "no task"), ("nope", "no task")] {
            let e = plan_of(json!({ "preLaunchTask": name }), tasks.clone()).unwrap_err();
            assert!(e.message.contains(why), "{name}: {}", e.message);
        }
        assert_eq!(plan_of(json!({ "preLaunchTask": "${defaultBuildTask}" }), tasks).unwrap().tasks[0]["command"], "x");
    }
}
