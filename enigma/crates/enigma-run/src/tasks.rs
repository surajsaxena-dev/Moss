//! The tasks of a project for the Run app: the scripts of package.json, the targets of a
//! Makefile, the processes of a Procfile, the recipes of a justfile, the tasks of deno.json, the
//! commands of the toolchains (Maven, Gradle, Cargo, Go, SwiftPM, Python), the launch files that
//! Moss writes, and the compose files.
//!
//! - A task id names its source, its folder and its name: "<source>:<folder>:<name>". To run a task,
//!   the screens send the id, and Enigma finds the command again from the files. A screen never
//!   sends a command line.
//! - A task runs in the login shell of your user (`-l -c <command>`), as in Rumi, in a task terminal.

use crate::stack;
use crate::tree::Tree;
use crate::util::{is_arg_name, join, plain, shell_word};
use regex::Regex;
use serde::Serialize;
use std::sync::OnceLock;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RunTask {
    /// "<source>:<folder>:<name>".
    pub id: String,
    pub source: String,
    pub name: String,
    /// The folder of the task, relative to the project ("" for the root).
    pub cwd: String,
    /// The command line that the shell runs.
    pub command: String,
    /// What the task does: the script, the recipe or a short text.
    pub detail: String,
}

fn task(source: &str, folder: &str, name: &str, command: String, detail: &str) -> RunTask {
    RunTask {
        id: format!("{source}:{folder}:{name}"),
        source: source.to_owned(),
        name: name.to_owned(),
        cwd: folder.to_owned(),
        command,
        detail: detail.chars().take(400).collect(),
    }
}

fn rx(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("a fixed pattern"))
}

/// The targets of a Makefile, with the "##" comment of each target as its detail.
pub fn make_targets(text: &str) -> Vec<(String, String)> {
    static TARGET: OnceLock<Regex> = OnceLock::new();
    static INLINE: OnceLock<Regex> = OnceLock::new();
    static ABOVE: OnceLock<Regex> = OnceLock::new();
    let mut out: Vec<(String, String)> = Vec::new();
    let lines: Vec<&str> = text.lines().collect();
    for (i, line) in lines.iter().enumerate() {
        let Some(c) = rx(&TARGET, r"^([A-Za-z0-9][A-Za-z0-9_./-]*)\s*:(.*)$").captures(line) else { continue };
        let rest = &c[2];
        // "name := value" and "name ::= value" are variables.
        if rest.starts_with('=') || rest.starts_with(':') {
            continue;
        }
        let name = c[1].to_owned();
        if out.iter().any(|(n, _)| *n == name) {
            continue;
        }
        let inline = rx(&INLINE, r"##\s*(.+)$").captures(rest).map(|m| m[1].trim().to_owned());
        let above = i.checked_sub(1).and_then(|j| rx(&ABOVE, r"^\s*##?\s*(.+)$").captures(lines[j]).map(|m| m[1].trim().to_owned()));
        let detail: String = inline.or(above).unwrap_or_default().chars().take(200).collect();
        out.push((name, detail));
    }
    out.truncate(200);
    out
}

/// The recipes of a justfile.
pub fn just_recipes(text: &str) -> Vec<String> {
    static RECIPE: OnceLock<Regex> = OnceLock::new();
    let mut out: Vec<String> = Vec::new();
    for line in text.lines() {
        // A recipe can have parameters with defaults ("serve port='80':"). "name := value" is a variable.
        let Some(c) = rx(&RECIPE, r"^@?([A-Za-z0-9_][A-Za-z0-9_-]*)(?:\s+[^:]*)?:(=?)").captures(line) else { continue };
        if &c[2] == "=" {
            continue;
        }
        let name = c[1].to_owned();
        if !out.contains(&name) {
            out.push(name);
        }
    }
    out.truncate(200);
    out
}

/// The processes of a Procfile.
pub fn procfile_entries(text: &str) -> Vec<(String, String)> {
    static ENTRY: OnceLock<Regex> = OnceLock::new();
    text.lines()
        .filter_map(|line| {
            let c = rx(&ENTRY, r"^([A-Za-z0-9_-]+):\s*(.+)$").captures(line.trim())?;
            Some((c[1].to_owned(), c[2].trim().to_owned()))
        })
        .take(50)
        .collect()
}

fn npm_tasks(tree: &Tree, stacks: &[stack::Stack]) -> Vec<RunTask> {
    let mut out = Vec::new();
    for s in stacks.iter().filter(|s| s.rule.family == "node") {
        let Some(text) = tree.read(&join(&s.folder, "package.json")) else { continue };
        let Ok(json) = serde_json::from_str::<serde_json::Value>(&text) else { continue };
        let Some(scripts) = json.get("scripts").and_then(|s| s.as_object()) else { continue };
        for (name, body) in scripts.iter().take(200) {
            let Some(body) = body.as_str() else { continue };
            if !is_arg_name(name) {
                continue;
            }
            out.push(task("npm", &s.folder, name, format!("{} run {}", s.tool, shell_word(name)), body));
        }
    }
    out
}

/// The tasks of a project. `engine` is "docker" or "podman" when the computer has one: compose
/// files then give "up" and "down" tasks.
pub fn discover(tree: &Tree, engine: Option<&str>) -> Vec<RunTask> {
    let stacks = stack::detect(tree);
    let mut tasks = npm_tasks(tree, &stacks);

    let make = ["Makefile", "makefile", "GNUmakefile"].iter().find_map(|n| tree.read(n));
    if let Some(text) = make {
        for (name, detail) in make_targets(&text) {
            let detail = if detail.is_empty() { format!("make {name}") } else { detail };
            tasks.push(task("make", "", &name, format!("make {}", shell_word(&name)), &detail));
        }
    }
    if let Some(text) = tree.read("Procfile") {
        for (name, command) in procfile_entries(&text) {
            tasks.push(task("procfile", "", &name, command.clone(), &command));
        }
    }
    if let Some(text) = tree.read("justfile").or_else(|| tree.read("Justfile")) {
        for name in just_recipes(&text) {
            tasks.push(task("just", "", &name, format!("just {}", shell_word(&name)), &format!("just {name}")));
        }
    }
    if let Some(text) = tree.read("deno.json").or_else(|| tree.read("deno.jsonc")) {
        let stripped: String = text.lines().filter(|l| !l.trim_start().starts_with("//")).collect::<Vec<_>>().join("\n");
        // A deno.json with comments that Enigma cannot read gives no tasks.
        if let Ok(json) = serde_json::from_str::<serde_json::Value>(&stripped)
            && let Some(map) = json.get("tasks").and_then(|t| t.as_object())
        {
            for (name, body) in map.iter().take(100) {
                if !is_arg_name(name) {
                    continue;
                }
                let detail = body.as_str().map_or_else(|| format!("deno task {name}"), str::to_owned);
                tasks.push(task("deno", "", name, format!("deno task {}", shell_word(name)), &detail));
            }
        }
    }
    for s in &stacks {
        for step in s.steps.iter().filter(|r| r.source != "npm") {
            let detail = if step.detail.is_empty() { step.command.clone() } else { step.detail.clone() };
            tasks.push(task(step.source, &s.folder, &step.name, step.command.clone(), &detail));
        }
    }
    if tree.is_file("scripts/run-local.sh") {
        tasks.push(task("launch", "", "run-local", "sh scripts/run-local.sh".to_owned(), "Start the local cloud and the app: scripts/run-local.sh."));
    }
    if tree.is_file("scripts/deploy.sh") {
        tasks.push(task("launch", "", "deploy", "sh scripts/deploy.sh --target local".to_owned(), "Rehearse a deploy on the local cloud: scripts/deploy.sh."));
    }
    if let Some(engine) = engine {
        for file in stack::compose_paths(tree) {
            let (dir, name) = match file.rsplit_once('/') {
                Some((d, n)) => (d.to_owned(), n.to_owned()),
                None => (String::new(), file.clone()),
            };
            for (verb, flags, detail) in [("up", "up -d", "Start the services of this compose file."), ("down", "down", "Stop and remove the services of this compose file.")] {
                tasks.push(task("compose", &dir, &format!("{verb} {name}"), format!("{engine} compose -f {} {flags}", shell_word(&name)), detail));
            }
        }
    }
    // The first task with an id keeps it.
    let mut seen = std::collections::HashSet::new();
    tasks.retain(|t| plain(&t.id) && plain(&t.command) && t.id.chars().count() <= 200 && seen.insert(t.id.clone()));
    tasks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::fixture;

    fn ids(tasks: &[RunTask]) -> Vec<&str> {
        tasks.iter().map(|t| t.id.as_str()).collect()
    }

    fn find<'a>(tasks: &'a [RunTask], id: &str) -> &'a RunTask {
        tasks.iter().find(|t| t.id == id).unwrap_or_else(|| panic!("no task {id} in {:?}", ids(tasks)))
    }

    #[test]
    fn npm_scripts_in_a_monorepo() {
        let f = fixture(&[
            ("package.json", r#"{"scripts":{"build":"tsc","--version":"x","say hi":"echo $(id)"}}"#),
            ("pnpm-lock.yaml", ""),
            ("web/package.json", r#"{"scripts":{"dev":"vite"}}"#),
            ("packages/ui/package.json", r#"{"scripts":{"test":"vitest"}}"#),
            ("node_modules/x/package.json", r#"{"scripts":{"evil":"x"}}"#),
        ]);
        let tasks = discover(&f.tree, None);
        assert_eq!(find(&tasks, "npm::build").command, "pnpm run build");
        assert_eq!(find(&tasks, "npm::build").detail, "tsc");
        assert_eq!(find(&tasks, "npm::say hi").command, "pnpm run 'say hi'");
        assert_eq!(find(&tasks, "npm:web:dev").cwd, "web");
        assert_eq!(find(&tasks, "npm:web:dev").command, "pnpm run dev", "the lock file of the root counts");
        assert_eq!(find(&tasks, "npm:packages/ui:test").command, "pnpm run test");
        assert!(!ids(&tasks).iter().any(|i| i.contains("--version") || i.contains("evil")));
        assert_eq!(find(&tasks, "install::deps").command, "pnpm install");
    }

    #[test]
    fn make_just_procfile_and_deno() {
        let f = fixture(&[
            ("Makefile", "CC := gcc\n.PHONY: all\n# Build everything\nall: main.o\n\techo hi\ntest: ## Run the tests\n\tgo test\nvar::= x\n"),
            ("justfile", "set shell := [\"bash\"]\nname := \"x\"\nbuild:\n  cargo build\n@serve port='80':\n  run\n"),
            ("Procfile", "web: node server.js\nworker: node worker.js --fast\n# comment\n"),
            ("deno.json", "{\n// the tasks\n\"tasks\": {\"dev\": \"deno run main.ts\"}}"),
        ]);
        let tasks = discover(&f.tree, None);
        assert_eq!(find(&tasks, "make::all").detail, "Build everything");
        assert_eq!(find(&tasks, "make::test").detail, "Run the tests");
        assert!(!ids(&tasks).contains(&"make::CC") && !ids(&tasks).contains(&"make::var"));
        assert_eq!(find(&tasks, "just::build").command, "just build");
        assert_eq!(find(&tasks, "just::serve").command, "just serve");
        assert!(!ids(&tasks).contains(&"just::name"), "a variable is not a recipe");
        assert_eq!(find(&tasks, "procfile::worker").command, "node worker.js --fast");
        assert_eq!(find(&tasks, "deno::dev").command, "deno task dev");
    }

    #[test]
    fn toolchain_tasks_match_rumi_and_add_maven_and_gradle() {
        let f = fixture(&[
            ("Cargo.toml", "[package]\nname='x'\n"),
            ("src/main.rs", ""),
            ("go.mod", "module x\ngo 1.22\n"),
            ("Package.swift", "// swift-tools-version: 5.9\n"),
            ("requirements.txt", "pytest\n"),
        ]);
        let tasks = discover(&f.tree, None);
        for (id, command) in [
            ("cargo::build", "cargo build"),
            ("cargo::test", "cargo test"),
            ("cargo::run", "cargo run"),
            ("go::build", "go build ./..."),
            ("go::test", "go test ./..."),
            ("swift::build", "swift build"),
            ("swift::test", "swift test"),
            ("python::pytest", "python3 -m pytest"),
        ] {
            assert_eq!(find(&tasks, id).command, command, "{id}");
        }
        let f = fixture(&[("pom.xml", "<project/>"), ("mvnw*", ""), ("service/build.gradle", "plugins { id 'java' }"), ("service/gradlew*", "")]);
        let tasks = discover(&f.tree, None);
        assert_eq!(find(&tasks, "maven::build").command, "./mvnw -q -DskipTests package");
        assert_eq!(find(&tasks, "maven::test").command, "./mvnw test");
        assert_eq!(find(&tasks, "gradle:service:build").command, "./gradlew assemble");
        assert_eq!(find(&tasks, "gradle:service:test").cwd, "service");
    }

    #[test]
    fn the_launch_files_and_compose_files() {
        let f = fixture(&[
            ("scripts/run-local.sh", "echo"),
            ("scripts/deploy.sh", "echo"),
            ("compose.local.yml", "services: {}\n"),
            ("deploy/docker-compose.yml", "services: {}\n"),
        ]);
        let tasks = discover(&f.tree, Some("docker"));
        assert_eq!(find(&tasks, "launch::run-local").command, "sh scripts/run-local.sh");
        assert_eq!(find(&tasks, "launch::deploy").command, "sh scripts/deploy.sh --target local");
        assert_eq!(find(&tasks, "compose::up compose.local.yml").command, "docker compose -f compose.local.yml up -d");
        assert_eq!(find(&tasks, "compose:deploy:down docker-compose.yml").cwd, "deploy");
        assert!(!ids(&discover(&f.tree, None)).iter().any(|i| i.starts_with("compose:")), "no engine, no compose tasks");
        assert!(discover(&fixture(&[("README.md", "")]).tree, None).is_empty());
    }
}
