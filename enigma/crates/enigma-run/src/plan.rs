//! `launch.plan`: the six steps of the launch path of Gusto for a project: Read, Prepare, Build,
//! Test, Run locally and Ship. Each step says what it does, the exact command and where it runs,
//! the facts it stands on (each with its source), why it is there, and whether it can run now.
//!
//! The commands come from the same discovery as `run.tasks`, so a step runs with `run.start`
//! and the id of its task. Nothing here runs a program of the project, and nothing writes.

use crate::engine::EngineInfo;
use crate::probe::{ToolResult, probes_for};
use crate::sdks::{self, Need, ProviderUse};
use crate::stack::{self, ComposeFile, Resolved, Role, Stack, Verdict};
use crate::tasks::{self, RunTask};
use crate::tree::Tree;
use crate::util::join;
use serde_json::{Value, json};

const OK: &str = "ok";
const WARN: &str = "warn";
const BAD: &str = "bad";
const INFO: &str = "info";

fn fact(text: impl Into<String>, source: impl Into<String>, level: &str) -> Value {
    json!({ "text": text.into(), "source": source.into(), "level": level })
}

/// "A, B and C".
pub fn list_words(items: &[String]) -> String {
    match items {
        [] => String::new(),
        [one] => one.clone(),
        [init @ .., last] => format!("{} and {}", init.join(", "), last),
    }
}

fn base(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn files_word(files: &[String]) -> String {
    let mut out: Vec<&str> = Vec::new();
    for f in files {
        let b = base(f);
        if !out.contains(&b) && out.len() < 4 {
            out.push(b);
        }
    }
    out.join(", ")
}

/// The size of a file for people: "58 MB".
pub fn size_word(bytes: u64) -> String {
    const KB: f64 = 1024.0;
    let b = bytes as f64;
    if b >= KB * KB * KB {
        format!("{:.1} GB", b / (KB * KB * KB))
    } else if b >= KB * KB {
        format!("{:.0} MB", b / (KB * KB))
    } else if b >= KB {
        format!("{:.0} KB", b / KB)
    } else {
        format!("{bytes} B")
    }
}

/// A key of a `.env.example` with no value, and no value in `.env.local` or `.env` either.
pub struct EnvSettings {
    pub file: String,
    pub total: usize,
    pub empty: Vec<String>,
}

fn env_pairs(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let line = line.strip_prefix("export ").unwrap_or(line);
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            let (k, v) = line.split_once('=')?;
            let k = k.trim();
            let ok = !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
            ok.then(|| (k.to_owned(), v.trim().trim_matches(|c| c == '"' || c == '\'').to_owned()))
        })
        .collect()
}

/// The settings that the example names, and which of them have no value. Only the names are read out.
pub fn env_settings(tree: &Tree) -> Option<EnvSettings> {
    let (file, text) = tree.read_first(&[".env.example", ".env.sample", ".env.template", "env.example", "example.env", ".env.dist"])?;
    let example = env_pairs(&text);
    let mut have: Vec<String> = Vec::new();
    for f in [".env.local", ".env", ".env.development.local", ".env.development"] {
        if let Some(t) = tree.read(f) {
            have.extend(env_pairs(&t).into_iter().filter(|(_, v)| !v.is_empty()).map(|(k, _)| k));
        }
    }
    let empty = example.iter().filter(|(k, v)| v.is_empty() && !have.contains(k)).map(|(k, _)| k.clone()).collect();
    Some(EnvSettings { file, total: example.len(), empty })
}

/// What the plan reads from the project.
struct Gathered {
    stacks: Vec<Stack>,
    compose: Vec<ComposeFile>,
    needs: Vec<Need>,
    clouds: Vec<ProviderUse>,
    tasks: Vec<RunTask>,
    env: Option<EnvSettings>,
    has_dockerfile: bool,
}

impl Gathered {
    fn primary(&self) -> Option<&Stack> {
        stack::primary(&self.stacks)
    }

    fn task_of(&self, s: &Stack, step: &Resolved) -> Option<&RunTask> {
        let id = format!("{}:{}:{}", step.source, s.folder, step.name);
        self.tasks.iter().find(|t| t.id == id)
    }
}

pub struct PlanInput<'a> {
    pub tree: &'a Tree,
    /// The project allows terminals (the consent "shell").
    pub shell_allowed: bool,
    pub engine: &'a EngineInfo,
    /// The tools of the main stack on this Mac (`probe::run_probes` of `probes_for`).
    pub tools: &'a [ToolResult],
}

/// The tools to look for, for the main stack of the project.
pub fn probes_of(tree: &Tree) -> Vec<crate::probe::Probe> {
    let stacks = stack::detect(tree);
    stack::primary(&stacks).map(probes_for).unwrap_or_default()
}

pub fn make_plan(i: &PlanInput<'_>) -> Value {
    let compose = stack::compose_files(i.tree);
    let g = Gathered {
        stacks: stack::detect(i.tree),
        needs: sdks::detect_needs(i.tree, &compose),
        clouds: sdks::detect_clouds(i.tree),
        tasks: tasks::discover(i.tree, i.engine.kind),
        env: env_settings(i.tree),
        has_dockerfile: i.tree.is_file("Dockerfile") || i.tree.is_file("dockerfile") || i.tree.is_file("Containerfile"),
        compose,
    };
    let steps = vec![read_step(&g), prepare_step(&g, i), build_step(&g, i), test_step(&g, i), run_step(&g, i), ship_step(&g, i)];
    json!({
        "steps": steps,
        "stacks": g.stacks.iter().map(stack_json).collect::<Vec<_>>(),
        "services": g.needs.iter().map(|n| json!({ "name": n.name, "kind": n.kind, "version": n.version, "files": n.files })).collect::<Vec<_>>(),
        "clouds": g.clouds.iter().map(cloud_json).collect::<Vec<_>>(),
        "compose": g.compose.iter().map(|c| json!({ "path": c.path, "services": c.services.iter().map(|s| &s.name).collect::<Vec<_>>() })).collect::<Vec<_>>(),
    })
}

fn found_json(f: &Option<stack::Found>) -> Value {
    f.as_ref().map_or(Value::Null, |f| json!({ "text": f.text, "source": f.source }))
}

fn stack_json(s: &Stack) -> Value {
    json!({
        "folder": s.folder,
        "language": s.language,
        "tool": s.rule.tool,
        "id": s.rule.id,
        "label": s.label(),
        "manifest": s.manifest,
        "wrapper": s.wrapper,
        "version": found_json(&s.version),
        "framework": found_json(&s.framework),
        "entry": found_json(&s.entry),
        "testTools": s.test_tools,
    })
}

pub fn cloud_json(p: &ProviderUse) -> Value {
    json!({
        "provider": p.provider,
        "label": sdks::label(p.provider),
        "sdks": p.sdks.iter().map(|e| json!({ "name": e.name, "file": e.file })).collect::<Vec<_>>(),
        "services": p.services.iter().map(|e| json!({ "name": e.name, "file": e.file })).collect::<Vec<_>>(),
        "files": p.files,
    })
}

/// The consent that a step needs, as a fact.
fn needs_fact(allowed: bool) -> Value {
    if allowed { fact("Needs: terminals for this repo", "allowed", OK) } else { fact("Needs: terminals for this repo", "not allowed yet", WARN) }
}

#[allow(clippy::too_many_arguments)]
fn step(id: &str, name: &str, does: String, command: Option<&str>, cwd: &str, needs: &[&str], facts: Vec<Value>, why: &str, runnable: bool, task_id: Option<&str>) -> Value {
    json!({
        "id": id, "name": name, "does": does, "command": command, "cwd": cwd, "needs": needs,
        "facts": facts, "why": why, "runnable": runnable, "taskId": task_id,
    })
}

// ---- 1. Read --------------------------------------------------------------------------------------------

fn read_step(g: &Gathered) -> Value {
    let mut facts = Vec::new();
    match g.primary() {
        Some(p) => {
            match &p.version {
                Some(v) => facts.push(fact(v.text.clone(), v.source.clone(), OK)),
                None => facts.push(fact(p.language.to_owned(), p.manifest.clone(), OK)),
            }
            let (text, source) = match p.rule.family {
                "node" | "python" => (format!("Gets its packages with {}", p.rule.tool), p.manifest.clone()),
                _ if p.wrapper => (format!("Builds with the {} wrapper", p.rule.tool), join(&p.folder, p.rule.wrapper.unwrap_or(""))),
                _ => (format!("Builds with {}", p.rule.tool), p.manifest.clone()),
            };
            facts.push(fact(text, source, OK));
            if let Some(f) = &p.framework {
                facts.push(fact(f.text.clone(), f.source.clone(), OK));
            }
            if let Some(e) = &p.entry {
                facts.push(fact(format!("Starts at {}", e.text), e.source.clone(), OK));
            }
            for other in g.stacks.iter().filter(|s| !std::ptr::eq(*s, p)).take(3) {
                let place = if other.folder.is_empty() { String::new() } else { format!(" in {}/", other.folder) };
                facts.push(fact(format!("Also {}{}", other.label(), place), other.manifest.clone(), INFO));
            }
        }
        None => facts.push(fact("No language that Moss knows", "no pom.xml, package.json, go.mod, Cargo.toml or pyproject.toml", WARN)),
    }
    let mut talks: Vec<String> = g.needs.iter().map(|n| n.name.to_owned()).collect();
    let mut sources: Vec<String> = g.needs.iter().flat_map(|n| n.files.iter().cloned()).collect();
    for c in &g.clouds {
        let label = sdks::label(c.provider);
        if c.services.is_empty() {
            talks.push(label.to_owned());
        }
        talks.extend(c.services.iter().map(|s| format!("{label} {}", s.name)));
        sources.extend(c.sdks.iter().map(|s| s.file.clone()));
        sources.extend(c.services.iter().map(|s| s.file.clone()));
    }
    if talks.is_empty() {
        facts.push(fact("Talks to no database or cloud service", "the manifests and the imports", INFO));
    } else {
        facts.push(fact(format!("Talks to {}", list_words(&talks)), files_word(&sources), WARN));
    }
    if !g.compose.is_empty() {
        let names: Vec<String> = g.compose.iter().map(|c| c.path.clone()).collect();
        facts.push(fact(format!("Has a compose file: {}", list_words(&names)), "compose".to_owned(), OK));
    }
    if g.has_dockerfile {
        facts.push(fact("Has a Dockerfile", "Dockerfile", OK));
    }
    step(
        "read",
        "Read",
        "Moss reads the repo: its languages, how it builds, where it starts and what it talks to. It runs nothing.".to_owned(),
        None,
        "",
        &[],
        facts,
        "Every later step comes from this reading. When Moss reads something wrong, fix it here and the steps change with it.",
        true,
        None,
    )
}

// ---- 2. Prepare -----------------------------------------------------------------------------------------

fn tool_fact(r: &ToolResult) -> Value {
    let p = &r.probe;
    if !r.present {
        let asked = p.asked.as_ref().map(|a| format!(" The repo asks for {}.", a.text)).unwrap_or_default();
        return fact(format!("{} is not installed.{asked}", p.label), p.source, BAD);
    }
    let Some(have) = &r.version else {
        return fact(format!("{} is installed, but Moss could not read its version", p.label), p.source, WARN);
    };
    match &p.asked {
        Some(a) => {
            let wanted = a.text.split_once(' ').map_or(a.text.as_str(), |(_, v)| v);
            match stack::verdict(wanted, have, p.minimum) {
                Verdict::Older => fact(format!("{} {have} found, the repo needs {wanted}", p.label), format!("{} · {}", p.source, a.source), BAD),
                Verdict::Newer => fact(format!("{} {have} found, the repo pins {wanted}", p.label), format!("{} · {}", p.source, a.source), WARN),
                Verdict::Fits | Verdict::Unknown => fact(format!("{} {have} found", p.label), p.source, OK),
            }
        }
        None => fact(format!("{} {have} found", p.label), p.source, OK),
    }
}

fn engine_fact(e: &EngineInfo, needed: bool) -> Value {
    match (e.kind, &e.version) {
        (Some(kind), Some(v)) => fact(format!("{} {v} runs", if kind == "docker" { "Docker" } else { "Podman" }), format!("{kind} version"), OK),
        (Some(kind), None) => fact(
            format!("{} is installed, but does not run", if kind == "docker" { "Docker" } else { "Podman" }),
            format!("{kind} version"),
            if needed { WARN } else { INFO },
        ),
        (None, _) => fact("Docker and Podman are not installed", "docker version", if needed { WARN } else { INFO }),
    }
}

fn prepare_step(g: &Gathered, i: &PlanInput<'_>) -> Value {
    let mut facts = Vec::new();
    let primary = g.primary();
    for t in i.tools {
        facts.push(tool_fact(t));
    }
    if let Some(p) = primary
        && p.wrapper
    {
        facts.push(fact(format!("The {} wrapper is in the repo, so {} is not needed", p.rule.tool, p.rule.program), join(&p.folder, p.rule.wrapper.unwrap_or("")), OK));
    }
    let containers_needed = !g.compose.is_empty() || !g.clouds.is_empty() || !g.needs.is_empty();
    facts.push(engine_fact(i.engine, containers_needed));
    let mut command = None;
    let mut task_id = None;
    let mut cwd = String::new();
    if let Some(p) = primary
        && p.deps_ready == Some(false)
        && let Some(prep) = p.step(Role::Prepare)
    {
        let dir = if p.rule.family == "node" { "node_modules" } else { ".venv" };
        facts.push(fact("The packages are not installed yet", join(&p.folder, dir), WARN));
        if let Some(t) = g.task_of(p, prep) {
            command = Some(t.command.clone());
            task_id = Some(t.id.clone());
            cwd = t.cwd.clone();
        }
    }
    match &g.env {
        Some(env) if env.empty.is_empty() => facts.push(fact(format!("All {} settings have a value", env.total), env.file.clone(), OK)),
        Some(env) => {
            let shown: Vec<String> = env.empty.iter().take(6).cloned().collect();
            let more = env.empty.len().saturating_sub(shown.len());
            let names = if more > 0 { format!("{}, and {more} more", shown.join(", ")) } else { shown.join(", ") };
            let n = env.empty.len();
            let text = if n == 1 { format!("1 setting has no value yet: {names}") } else { format!("{n} settings have no value yet: {names}") };
            facts.push(fact(text, env.file.clone(), WARN));
        }
        None => facts.push(fact("The repo has no .env.example, so Moss cannot tell which settings it needs", ".env.example", INFO)),
    }
    let allowed = i.shell_allowed;
    let needs: &[&str] = if command.is_some() { &["shell"] } else { &[] };
    if command.is_some() {
        facts.insert(0, needs_fact(allowed));
    }
    step(
        "prepare",
        "Prepare",
        "Moss checks the tools on this Mac against what the repo asks for, and the settings it needs to start.".to_owned(),
        command.as_deref(),
        &cwd,
        needs,
        facts,
        "Most \"it does not run on my machine\" problems are a missing tool or a missing setting. This step finds them before the build does.",
        true,
        task_id.as_deref(),
    )
}

// ---- 3. Build and 4. Test -------------------------------------------------------------------------------

/// The command of a role in the main stack: the task, its command, its folder.
fn command_of(g: &Gathered, role: Role) -> Option<(&Stack, &Resolved, &RunTask)> {
    let p = g.primary()?;
    let step = p.step(role)?;
    let task = g.task_of(p, step)?;
    Some((p, step, task))
}

fn artifact_fact(g: &Gathered, i: &PlanInput<'_>) -> Option<Value> {
    let p = g.primary()?;
    let dir = match p.rule.id {
        "maven" => "target",
        "gradle" => "build/libs",
        _ => return None,
    };
    let dir = join(&p.folder, dir);
    let jar = i.tree.files(&dir).into_iter().find(|f| f.ends_with(".jar") && !f.starts_with("original-") && !f.ends_with("-sources.jar") && !f.ends_with("-javadoc.jar") && !f.ends_with("-plain.jar"))?;
    let rel = join(&dir, &jar);
    let size = i.tree.size(&rel).map(size_word).unwrap_or_default();
    Some(fact(format!("Makes {rel}"), size, OK))
}

fn build_step(g: &Gathered, i: &PlanInput<'_>) -> Value {
    let does = match g.primary().map(|p| p.rule.family) {
        Some("python") => "Python has no compile step. Moss checks that every file compiles, and builds the package when the repo has a build system.".to_owned(),
        _ => "Moss builds the app without the tests, with the build tool of the repo.".to_owned(),
    };
    let why = "A build that passes alone tells you that the code compiles and the libraries come down. A test failure later is then about the logic.";
    match command_of(g, Role::Build) {
        Some((_, _, task)) => {
            let mut facts = vec![needs_fact(i.shell_allowed)];
            facts.extend(artifact_fact(g, i));
            step("build", "Build", does, Some(&task.command), &task.cwd, &["shell"], facts, why, true, Some(&task.id))
        }
        None => {
            let facts = match g.primary() {
                Some(p) if p.rule.family == "node" => vec![fact("No \"build\" script, so there is nothing to build", p.manifest.clone(), INFO)],
                Some(p) => vec![fact("Moss knows no build command for this repo", p.manifest.clone(), WARN)],
                None => vec![fact("Moss knows no build command for this repo", "no language found", WARN)],
            };
            step("build", "Build", does, None, "", &["shell"], facts, why, false, None)
        }
    }
}

fn test_step(g: &Gathered, i: &PlanInput<'_>) -> Value {
    let does = "Moss runs every test of the repo and shows each one in the lanes of the last runs.".to_owned();
    let why = "Tests are the cheapest proof that the app does what it says. A failure here would be a bug for a customer later.";
    match command_of(g, Role::Test) {
        Some((p, _, task)) => {
            let mut facts = vec![needs_fact(i.shell_allowed)];
            if p.test_tools.is_empty() {
                facts.push(fact("Moss found no test framework, and runs the usual test command", p.manifest.clone(), INFO));
            } else {
                facts.push(fact(format!("Tests use {}", list_words(&p.test_tools)), p.manifest.clone(), OK));
            }
            step("test", "Test", does, Some(&task.command), &task.cwd, &["shell"], facts, why, true, Some(&task.id))
        }
        None => {
            let facts = match g.primary() {
                Some(p) if p.rule.family == "node" => vec![fact("No \"test\" script", p.manifest.clone(), WARN)],
                Some(p) if p.rule.family == "python" => vec![fact("No pytest found", p.manifest.clone(), WARN)],
                Some(p) => vec![fact("Moss knows no test command for this repo", p.manifest.clone(), WARN)],
                None => vec![fact("Moss knows no test command for this repo", "no language found", WARN)],
            };
            step("test", "Test", does, None, "", &["shell"], facts, why, false, None)
        }
    }
}

// ---- 5. Run locally -------------------------------------------------------------------------------------

/// How the app starts here: the launch script, a compose file, or the run command of the app when
/// it needs no other service.
struct Start {
    command: String,
    task_id: String,
    cwd: String,
    fact: Value,
}

fn start_of(g: &Gathered) -> Option<Start> {
    if let Some(t) = g.tasks.iter().find(|t| t.id == "launch::run-local") {
        return Some(Start { command: t.command.clone(), task_id: t.id.clone(), cwd: t.cwd.clone(), fact: fact("Starts with scripts/run-local.sh", "scripts/run-local.sh", OK) });
    }
    if let Some(file) = stack::preferred_compose(&g.compose)
        && let Some(t) = g.tasks.iter().find(|t| t.source == "compose" && t.name == format!("up {}", base(&file.path)) && join(&t.cwd, base(&file.path)) == file.path)
    {
        let services: Vec<String> = file.services.iter().map(|s| s.name.clone()).collect();
        let text = if services.is_empty() { format!("Starts with {}", file.path) } else { format!("Starts with {}: {}", file.path, list_words(&services)) };
        return Some(Start { command: t.command.clone(), task_id: t.id.clone(), cwd: t.cwd.clone(), fact: fact(text, file.path.clone(), OK) });
    }
    if g.needs.is_empty()
        && g.clouds.is_empty()
        && let Some((p, _, t)) = command_of(g, Role::Run)
    {
        return Some(Start { command: t.command.clone(), task_id: t.id.clone(), cwd: t.cwd.clone(), fact: fact(format!("Starts with {}", t.command), p.manifest.clone(), OK) });
    }
    None
}

fn run_step(g: &Gathered, i: &PlanInput<'_>) -> Value {
    let mut parts: Vec<String> = g.needs.iter().map(|n| format!("{} in a container", n.name)).collect();
    for c in &g.clouds {
        let label = sdks::label(c.provider);
        let names: Vec<String> = c.services.iter().map(|s| s.name.clone()).collect();
        // With several clouds, each name says which cloud it is of.
        let named = match (names.is_empty(), g.clouds.len()) {
            (true, _) => label.to_owned(),
            (false, 1) => list_words(&names),
            (false, _) => format!("{label} {}", list_words(&names)),
        };
        parts.push(format!("{named} on the local cloud"));
    }
    let does = if parts.is_empty() {
        "Moss starts the app on this Mac.".to_owned()
    } else {
        format!("Moss starts the app with everything it talks to, on this Mac: {}.", list_words(&parts))
    };
    let why = "Running it here, with copies of its services, lets you try every change before anyone else sees it. Nothing reaches a real cloud.";
    let mut facts = Vec::new();
    let start = start_of(g);
    match &start {
        Some(s) => {
            facts.push(needs_fact(i.shell_allowed));
            facts.push(s.fact.clone());
            if i.engine.kind.is_none() && (s.task_id.starts_with("compose:") || s.task_id == "launch::run-local") {
                facts.push(fact("Docker or Podman must be installed to start the services", "docker version", BAD));
            }
        }
        None => {
            let mut missing = Vec::new();
            if g.compose.is_empty() {
                missing.push("no compose file");
            }
            missing.push("no run script");
            facts.push(fact("No way to start it here yet", missing.join(", "), WARN));
        }
    }
    for n in &g.needs {
        let text = match &n.version {
            Some(v) => format!("Needs {} {v}", n.name),
            None => format!("Needs {}", n.name),
        };
        facts.push(fact(text, files_word(&n.files), INFO));
    }
    for c in &g.clouds {
        let label = sdks::label(c.provider);
        let names: Vec<String> = c.services.iter().map(|s| s.name.clone()).collect();
        let text = if names.is_empty() { format!("Needs {label}") } else { format!("Needs {label} {}", list_words(&names)) };
        let source = c.sdks.first().map(|s| s.name.clone()).unwrap_or_else(|| files_word(&c.files));
        facts.push(fact(text, source, INFO));
    }
    match start {
        Some(s) => step("run", "Run locally", does, Some(&s.command), &s.cwd, &["shell"], facts, why, true, Some(&s.task_id)),
        None => step("run", "Run locally", does, None, "", &["shell"], facts, why, false, None),
    }
}

// ---- 6. Ship --------------------------------------------------------------------------------------------

fn ship_step(g: &Gathered, i: &PlanInput<'_>) -> Value {
    let does = "Moss rehearses the deploy on the local cloud: it builds the image, pushes it to the local registry and starts it as a service. Nothing leaves your Mac.".to_owned();
    let why = "A rehearsal finds a missing setting or a wrong port before a real deploy. Moss never holds the keys of a real cloud account.";
    let deploy = g.tasks.iter().find(|t| t.id == "launch::deploy");
    let mut facts = Vec::new();
    if deploy.is_some() {
        facts.push(needs_fact(i.shell_allowed));
    } else {
        facts.push(fact("No deploy script yet", "scripts/deploy.sh", WARN));
    }
    if !g.has_dockerfile {
        facts.push(fact("No Dockerfile yet", "Moss can write one", WARN));
    }
    let local = g.clouds.iter().filter_map(|c| crate::emulators::find(c.provider)).map(|e| e.name).collect::<Vec<_>>();
    facts.push(fact("Rehearse on the local cloud", if local.is_empty() { "a registry on this Mac".to_owned() } else { local.join(", ") }, INFO));
    facts.push(fact("A real cloud: Moss writes the script, you run it", "your own sign-in", INFO));
    step(
        "ship",
        "Ship",
        does,
        Some("sh scripts/deploy.sh --target local"),
        "",
        &["shell"],
        facts,
        why,
        deploy.is_some(),
        deploy.map(|t| t.id.as_str()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::probe::Probe;
    use crate::testkit::fixture;

    fn engine(kind: Option<&'static str>, version: Option<&str>) -> EngineInfo {
        EngineInfo { kind, version: version.map(str::to_owned), message: None }
    }

    fn plan_of(files: &[(&str, &str)], shell: bool, tools: &[ToolResult]) -> Value {
        let f = fixture(files);
        make_plan(&PlanInput { tree: &f.tree, shell_allowed: shell, engine: &engine(Some("docker"), Some("29.0.1")), tools })
    }

    fn step_of<'a>(plan: &'a Value, id: &str) -> &'a Value {
        plan["steps"].as_array().unwrap().iter().find(|s| s["id"] == id).unwrap()
    }

    fn texts(step: &Value) -> Vec<String> {
        step["facts"].as_array().unwrap().iter().map(|f| f["text"].as_str().unwrap().to_owned()).collect()
    }

    fn tool(label: &'static str, source: &'static str, asked: Option<(&str, &str)>, have: Option<&str>, minimum: bool) -> ToolResult {
        ToolResult {
            probe: Probe { label, program: "x", args: &[], source, asked: asked.map(|(t, s)| stack::Found { text: t.into(), source: s.into() }), minimum },
            version: have.map(str::to_owned),
            present: true,
        }
    }

    /// The Spring service of the board: Java 21, Maven wrapper, PostgreSQL, S3 and SQS.
    fn orders() -> Vec<(&'static str, &'static str)> {
        vec![
            ("pom.xml", "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><properties><java.version>21</java.version></properties><dependencies><dependency><groupId>org.postgresql</groupId><artifactId>postgresql</artifactId></dependency><dependency><groupId>software.amazon.awssdk</groupId><artifactId>s3</artifactId></dependency><dependency><groupId>software.amazon.awssdk</groupId><artifactId>sqs</artifactId></dependency><dependency><artifactId>junit-jupiter</artifactId></dependency></dependencies></project>"),
            ("mvnw*", "#!/bin/sh\n"),
            ("src/main/java/com/shop/OrdersApplication.java", "@SpringBootApplication\npublic class OrdersApplication {}\n"),
            ("src/main/java/com/shop/ReceiptStore.java", "import software.amazon.awssdk.services.s3.S3Client;\nclass ReceiptStore {}\n"),
            ("src/main/java/com/shop/RefundEvents.java", "import software.amazon.awssdk.services.sqs.SqsClient;\nclass RefundEvents {}\n"),
            ("src/main/resources/application.yml", "spring:\n  datasource:\n    url: jdbc:postgresql://localhost:5432/orders\n"),
            (".env.example", "DB_PASSWORD=\nAWS_REGION=\nRECEIPTS_BUCKET=\nPORT=8080\n"),
        ]
    }

    #[test]
    fn the_board_repo_gives_the_six_steps() {
        let tools = [tool("JDK", "java -version", Some(("Java 21", "pom.xml")), Some("21.0.5"), true)];
        let p = plan_of(&orders(), true, &tools);
        let ids: Vec<_> = p["steps"].as_array().unwrap().iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(ids, vec!["read", "prepare", "build", "test", "run", "ship"]);
        let names: Vec<_> = p["steps"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
        assert_eq!(names, vec!["Read", "Prepare", "Build", "Test", "Run locally", "Ship"]);

        let read = step_of(&p, "read");
        assert_eq!(read["command"], Value::Null);
        assert_eq!(read["needs"], json!([]));
        let t = texts(read);
        assert_eq!(t[0], "Java 21");
        assert!(t.contains(&"Builds with the Maven wrapper".to_owned()));
        assert!(t.contains(&"Spring Boot".to_owned()));
        assert!(t.contains(&"Starts at OrdersApplication".to_owned()));
        assert!(t.contains(&"Talks to PostgreSQL, AWS S3 and AWS SQS".to_owned()), "{t:?}");
        let src = |text: &str| read["facts"].as_array().unwrap().iter().find(|f| f["text"] == text).unwrap()["source"].as_str().unwrap().to_owned();
        assert_eq!(src("Java 21"), "pom.xml");
        assert_eq!(src("Builds with the Maven wrapper"), "mvnw");

        let prepare = step_of(&p, "prepare");
        let t = texts(prepare);
        assert!(t.contains(&"JDK 21.0.5 found".to_owned()), "{t:?}");
        assert!(t.contains(&"Docker 29.0.1 runs".to_owned()));
        assert!(t.contains(&"3 settings have no value yet: DB_PASSWORD, AWS_REGION, RECEIPTS_BUCKET".to_owned()), "{t:?}");

        let build = step_of(&p, "build");
        assert_eq!(build["command"], "./mvnw -q -DskipTests package");
        assert_eq!(build["taskId"], "maven::build");
        assert_eq!(build["needs"], json!(["shell"]));
        assert_eq!(build["runnable"], true);
        assert_eq!(texts(build)[0], "Needs: terminals for this repo");

        let test = step_of(&p, "test");
        assert_eq!(test["command"], "./mvnw test");
        assert!(texts(test).contains(&"Tests use JUnit 5".to_owned()));

        let run = step_of(&p, "run");
        assert_eq!(run["runnable"], false, "no compose file and no run script");
        assert_eq!(run["command"], Value::Null);
        assert_eq!(run["does"], "Moss starts the app with everything it talks to, on this Mac: PostgreSQL in a container and S3 and SQS on the local cloud.");
        let t = texts(run);
        assert_eq!(t[0], "No way to start it here yet");
        assert_eq!(run["facts"][0]["source"], "no compose file, no run script");
        assert!(t.contains(&"Needs PostgreSQL".to_owned()) && t.contains(&"Needs AWS S3 and SQS".to_owned()), "{t:?}");

        let ship = step_of(&p, "ship");
        assert_eq!(ship["command"], "sh scripts/deploy.sh --target local");
        assert_eq!(ship["runnable"], false, "no deploy script yet");
        assert!(texts(ship).contains(&"No deploy script yet".to_owned()));
        assert!(texts(ship).contains(&"Rehearse on the local cloud".to_owned()));
        assert_eq!(p["services"][0]["name"], "PostgreSQL");
        assert_eq!(p["clouds"][0]["services"][0]["file"], "src/main/java/com/shop/ReceiptStore.java");
    }

    #[test]
    fn run_locally_is_runnable_only_with_a_way_to_start() {
        // A run script.
        let mut files = orders();
        files.push(("scripts/run-local.sh", "echo"));
        let p = plan_of(&files, true, &[]);
        let run = step_of(&p, "run");
        assert_eq!((run["runnable"].clone(), run["command"].clone(), run["taskId"].clone()), (json!(true), json!("sh scripts/run-local.sh"), json!("launch::run-local")));
        // A compose file.
        let mut files = orders();
        files.push(("compose.local.yml", "services:\n  aws:\n    image: floci/floci:2.7.0\n"));
        let p = plan_of(&files, true, &[]);
        let run = step_of(&p, "run");
        assert_eq!(run["command"], "docker compose -f compose.local.yml up -d");
        assert_eq!(run["runnable"], true);
        assert!(texts(run).contains(&"Starts with compose.local.yml: aws".to_owned()));
        // A run command, when the app needs nothing else.
        let p = plan_of(&[("package.json", r#"{"scripts":{"dev":"vite"}}"#)], true, &[]);
        let run = step_of(&p, "run");
        assert_eq!((run["runnable"].clone(), run["command"].clone()), (json!(true), json!("npm run dev")));
        // The same app with a database and no compose file cannot start.
        let p = plan_of(&[("package.json", r#"{"scripts":{"dev":"vite"},"dependencies":{"pg":"8"}}"#)], true, &[]);
        assert_eq!(step_of(&p, "run")["runnable"], false);
        // Nothing to start.
        let p = plan_of(&[("go.mod", "module x\ngo 1.22\n")], true, &[]);
        assert_eq!(step_of(&p, "run")["runnable"], false);
        assert_eq!(step_of(&p, "run")["does"], "Moss starts the app on this Mac.");
    }

    #[test]
    fn ship_is_runnable_with_the_deploy_script() {
        let mut files = orders();
        files.push(("scripts/deploy.sh", "echo"));
        files.push(("Dockerfile", "FROM x\n"));
        let p = plan_of(&files, false, &[]);
        let ship = step_of(&p, "ship");
        assert_eq!((ship["runnable"].clone(), ship["taskId"].clone()), (json!(true), json!("launch::deploy")));
        assert!(!texts(ship).contains(&"No Dockerfile yet".to_owned()));
        let build = step_of(&p, "build");
        assert_eq!(build["facts"][0]["level"], "warn", "the consent is not given");
        assert_eq!(build["facts"][0]["source"], "not allowed yet");
    }

    #[test]
    fn prepare_compares_the_tools_with_the_repo() {
        let tools = [tool("JDK", "java -version", Some(("Java 21", "pom.xml")), Some("17.0.1"), true), tool("Node", "node --version", Some(("Node 20", ".nvmrc")), Some("22.3.0"), false)];
        let p = plan_of(&orders(), true, &tools);
        let prepare = step_of(&p, "prepare");
        let facts = prepare["facts"].as_array().unwrap();
        let jdk = facts.iter().find(|f| f["text"].as_str().unwrap().starts_with("JDK")).unwrap();
        assert_eq!((jdk["text"].as_str().unwrap(), jdk["level"].as_str().unwrap()), ("JDK 17.0.1 found, the repo needs 21", "bad"));
        assert_eq!(jdk["source"], "java -version · pom.xml");
        let node = facts.iter().find(|f| f["text"].as_str().unwrap().starts_with("Node")).unwrap();
        assert_eq!((node["text"].as_str().unwrap(), node["level"].as_str().unwrap()), ("Node 22.3.0 found, the repo pins 20", "warn"));
        let missing = ToolResult { probe: tools[0].probe.clone(), version: None, present: false };
        let p = plan_of(&orders(), true, &[missing]);
        assert!(texts(step_of(&p, "prepare")).contains(&"JDK is not installed. The repo asks for Java 21.".to_owned()));
    }

    #[test]
    fn prepare_offers_the_install_when_the_packages_are_missing() {
        let p = plan_of(&[("package.json", r#"{"scripts":{"build":"tsc"}}"#), ("pnpm-lock.yaml", "")], true, &[]);
        let prepare = step_of(&p, "prepare");
        assert_eq!((prepare["command"].clone(), prepare["taskId"].clone(), prepare["needs"].clone()), (json!("pnpm install"), json!("install::deps"), json!(["shell"])));
        assert!(texts(prepare).contains(&"The packages are not installed yet".to_owned()));
        let p = plan_of(&[("package.json", "{}"), ("node_modules/x/index.js", "")], true, &[]);
        assert_eq!(step_of(&p, "prepare")["command"], Value::Null);
    }

    #[test]
    fn a_project_with_nothing_known_has_six_steps_that_say_so() {
        let p = plan_of(&[("README.md", "hello")], true, &[]);
        assert_eq!(p["steps"].as_array().unwrap().len(), 6);
        assert_eq!(step_of(&p, "build")["runnable"], false);
        assert_eq!(step_of(&p, "test")["runnable"], false);
        assert_eq!(step_of(&p, "run")["runnable"], false);
        assert_eq!(step_of(&p, "read")["facts"][0]["level"], "warn");
        assert_eq!(step_of(&p, "read")["runnable"], true);
    }

    #[test]
    fn env_settings_hide_the_values() {
        let f = fixture(&[
            (".env.example", "# comment\nA=\nB=value\nexport C=\nD=\"\"\nbad key=1\n"),
            (".env.local", "C=set\nSECRET=hunter2\n"),
        ]);
        let s = env_settings(&f.tree).unwrap();
        assert_eq!((s.total, s.empty.clone()), (4, vec!["A".to_owned(), "D".to_owned()]));
        assert_eq!(s.file, ".env.example");
        assert!(env_settings(&fixture(&[("a", "")]).tree).is_none());
    }

    #[test]
    fn words() {
        assert_eq!(list_words(&["a".into()]), "a");
        assert_eq!(list_words(&["a".into(), "b".into(), "c".into()]), "a, b and c");
        assert_eq!(size_word(58 * 1024 * 1024 + 100), "58 MB");
        assert_eq!(size_word(2048), "2 KB");
        assert_eq!(size_word(12), "12 B");
    }
}
