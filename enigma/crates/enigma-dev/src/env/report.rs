//! The report (`checkEnv` of Rumi): the requirements against the tools on this computer. One check
//! for each tool. When files ask for different versions, the shallowest files count, the version must
//! be in each of their ranges, and the check shows the strictest range and its file. The notes tell
//! about the packages, the virtual environment, the .env file and the services of compose files.
//! A fix is a command for you to copy. Moss never runs it.

use super::requirements::{base_of, compose_why, considered, database_of, depth_of, dir_of, in_dir, parse_service_why, re};
use super::types::{CheckState, EnvCheck, EnvNote, EnvReport, NoteKind, NoteState, Requirement, ToolFound, ToolId};
use super::version::{Triple, bounded, lowest, parse_range, range_text, satisfies};
use regex::Regex;
use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

/// The Java versions that Homebrew has as versioned formulas.
const JDKS: &[&str] = &["8", "11", "17", "21"];
const PYTHONS: &[&str] = &["3.14", "3.13", "3.12", "3.11", "3.10", "3.9"];

/// A word in single quotes for the shell, when it needs them.
pub fn shell_word(word: &str) -> String {
    static PLAIN: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_:./@=+-]+$"));
    if PLAIN.is_match(word) { word.to_owned() } else { format!("'{}'", word.replace('\'', "'\\''")) }
}

/// A command for a package manager of Node. Node 25 and newer do not bring corepack.
fn corepack(tool: &str, node_version: Option<&str>) -> String {
    let major = node_version.and_then(|v| v.split('.').next()).and_then(|m| m.parse::<u64>().ok());
    if major.is_some_and(|m| m >= 25) {
        format!("npm install -g corepack && corepack enable {tool}")
    } else {
        format!("corepack enable {tool}")
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Fault {
    Missing,
    WrongVersion,
}

/// A command that you can run yourself, for macOS with Homebrew or for the tool itself.
fn fix_for(tool: ToolId, range: Option<&str>, fault: Fault, node_version: Option<&str>) -> String {
    static EXACT: LazyLock<Regex> = LazyLock::new(|| re(r"^[0-9]+\.[0-9]+(?:\.[0-9]+)?$"));
    let alternatives = range.and_then(parse_range);
    let lo: Option<Triple> = alternatives.as_deref().map(lowest);
    // The major (level 0) or minor (level 1) that all versions of the range share.
    let pinned = |level: u8| -> Option<String> {
        let (range, lo) = (range?, lo?);
        let next: Triple = if level == 0 { [lo[0].saturating_add(1), 0, 0] } else { [lo[0], lo[1].saturating_add(1), 0] };
        if satisfies(&format!("{}.{}.{}", next[0], next[1], next[2]), Some(range)) != Some(false) {
            return None;
        }
        Some(if level == 0 { lo[0].to_string() } else { format!("{}.{}", lo[0], lo[1]) })
    };
    match tool {
        ToolId::Node => match pinned(0) {
            Some(major) if major.parse::<u64>().is_ok_and(|m| m % 2 == 0) => format!("brew install node@{major}"),
            _ => "brew install node".to_owned(),
        },
        ToolId::Python => {
            let minor = pinned(1).or_else(|| {
                if alternatives.as_deref().is_some_and(bounded) {
                    PYTHONS.iter().find(|p| satisfies(&format!("{p}.0"), range) == Some(true)).map(|p| (*p).to_owned())
                } else {
                    None
                }
            });
            match minor {
                Some(m) => format!("brew install python@{m}"),
                None => "brew install python".to_owned(),
            }
        }
        ToolId::Java => match pinned(0) {
            Some(major) if JDKS.contains(&major.as_str()) => format!("brew install openjdk@{major}"),
            _ => "brew install openjdk".to_owned(),
        },
        ToolId::Rust => match range {
            Some(r) if EXACT.is_match(r) => format!("rustup toolchain install {r}"),
            _ if fault == Fault::WrongVersion => "rustup update".to_owned(),
            _ => "brew install rust".to_owned(),
        },
        ToolId::Pnpm | ToolId::Yarn => corepack(tool.id(), node_version),
        ToolId::Npm => match range {
            Some(r) if fault == Fault::WrongVersion => format!("npm install -g {}", shell_word(&format!("npm@{r}"))),
            _ => "brew install node".to_owned(),
        },
        ToolId::Dlv => "brew install delve".to_owned(),
        ToolId::Docker => "brew install --cask docker".to_owned(),
        other => format!("brew install {}", other.id()),
    }
}

/// How strict a range is: the higher its lowest version, the stricter. A closed range wins a tie.
fn strictness(r: &Requirement) -> (Triple, bool) {
    match r.range.as_deref().and_then(parse_range) {
        Some(alt) => (lowest(&alt), bounded(&alt)),
        None => ([0, 0, 0], false),
    }
}

fn by_strictness(a: &Requirement, b: &Requirement) -> std::cmp::Ordering {
    let (sa, sb) = (strictness(a), strictness(b));
    sb.0.cmp(&sa.0).then_with(|| sb.1.cmp(&sa.1))
}

fn check_tool(tool: ToolId, list: &[&Requirement], have: Option<&ToolFound>, paths: &[String], node_version: Option<&str>) -> EnvCheck {
    let label = tool.label();
    let readable: Vec<&Requirement> =
        list.iter().copied().filter(|r| r.range.as_deref().is_some_and(|x| parse_range(x).is_some())).collect();
    let unreadable: Vec<&Requirement> =
        list.iter().copied().filter(|r| r.range.as_deref().is_some_and(|x| parse_range(x).is_none())).collect();
    // The shallowest files speak for the repo: a root .nvmrc wins over one of a subfolder.
    let top = readable.iter().map(|r| depth_of(&r.file)).min();
    let mut active: Vec<&Requirement> = readable.iter().copied().filter(|r| Some(depth_of(&r.file)) == top).collect();
    active.sort_by(|a, b| by_strictness(a, b));
    let shown: &Requirement = active.first().copied().or_else(|| unreadable.first().copied()).unwrap_or(list[0]);
    let result = |requirement: &Requirement, state: CheckState, detail: String, fix: Option<String>| EnvCheck {
        requirement: requirement.clone(),
        found: have.cloned(),
        state,
        detail,
        fix,
    };

    let wrapper = match tool {
        ToolId::Gradle => Some("gradlew"),
        ToolId::Maven => Some("mvnw"),
        _ => None,
    };
    if let Some(wrapper) = wrapper.filter(|w| paths.iter().any(|p| base_of(p) == *w)) {
        let which = match &shown.range {
            None => label.to_owned(),
            Some(r) => format!("{label} {r}"),
        };
        return result(
            shown,
            CheckState::Ok,
            format!("The repo has the {label} wrapper ({wrapper}). It downloads {which} when you first run it."),
            None,
        );
    }
    let Some(have) = have else {
        let asks = match shown.range.as_deref() {
            Some(r) => format!("{} asks for {}.", shown.file, range_text(Some(r))),
            None if tool == ToolId::Git => "The repo needs it.".to_owned(),
            None => format!("{} needs it.", shown.file),
        };
        return result(
            shown,
            CheckState::Missing,
            format!("{label} is not on this computer. {asks}"),
            Some(fix_for(tool, shown.range.as_deref(), Fault::Missing, node_version)),
        );
    };
    let on = match &have.version {
        Some(v) => format!("{label} {v} is on this computer."),
        None => format!("{label} is on this computer."),
    };
    if active.is_empty() {
        if let Some(bad) = unreadable.first() {
            return result(
                bad,
                CheckState::Unknown,
                format!("{on} Moss cannot read the version \"{}\" of {}.", bad.range.as_deref().unwrap_or(""), bad.file),
                None,
            );
        }
        return result(shown, CheckState::Ok, on, None);
    }
    let Some(version) = have.version.as_deref() else {
        return result(
            shown,
            CheckState::Unknown,
            format!(
                "{label} is on this computer, but Moss cannot read its version. {} asks for {}.",
                shown.file,
                range_text(shown.range.as_deref())
            ),
            None,
        );
    };
    for r in &active {
        match satisfies(version, r.range.as_deref()) {
            None => {
                return result(r, CheckState::Unknown, format!("Moss cannot read the version \"{version}\" of {label}."), None);
            }
            Some(false) => {
                return result(
                    r,
                    CheckState::WrongVersion,
                    format!("{on} {} asks for {}.", r.file, range_text(r.range.as_deref())),
                    Some(fix_for(tool, r.range.as_deref(), Fault::WrongVersion, node_version)),
                );
            }
            Some(true) => {}
        }
    }
    result(shown, CheckState::Ok, format!("{on} {} asks for {}.", shown.file, range_text(shown.range.as_deref())), None)
}

/// The package manager of the repo: the one of the shallowest file.
fn package_manager_of(requirements: &[Requirement]) -> &'static str {
    let mut managers: Vec<&Requirement> = requirements
        .iter()
        .filter(|r| matches!(r.tool, ToolId::Pnpm | ToolId::Yarn | ToolId::Bun | ToolId::Npm))
        .collect();
    managers.sort_by_key(|r| depth_of(&r.file));
    managers.first().map_or("npm", |r| r.tool.id())
}

/// The command that starts compose services.
fn compose_up(file: &str, service: Option<&str>) -> String {
    static NAMED: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:docker-)?compose\.ya?ml$"));
    let base = if NAMED.is_match(file) { "docker compose up -d".to_owned() } else { format!("docker compose -f {} up -d", shell_word(file)) };
    match service {
        Some(s) => format!("{base} {}", shell_word(s)),
        None => base,
    }
}

fn notes_of(requirements: &[Requirement], found: &[ToolFound], paths: &[String]) -> Vec<EnvNote> {
    static VENV: LazyLock<Regex> = LazyLock::new(|| re(r"(?:^|/)\.?venv/pyvenv\.cfg$"));
    static ENV_EXAMPLE: LazyLock<Regex> = LazyLock::new(|| re(r"^\.env\.(example|sample|template|dist)$"));
    let mut notes: Vec<EnvNote> = Vec::new();
    let has: HashSet<&str> = paths.iter().map(String::as_str).collect();
    let tools: HashSet<ToolId> = requirements.iter().map(|r| r.tool).collect();
    let docker = found.iter().any(|f| f.tool == ToolId::Docker);

    if has.contains("package.json") {
        let installed = paths.iter().any(|p| p.starts_with("node_modules/")) || has.contains(".pnp.cjs");
        notes.push(if installed {
            EnvNote {
                kind: NoteKind::Dependencies,
                state: NoteState::Ok,
                title: "Packages".into(),
                detail: "The packages of package.json are in node_modules.".into(),
                fix: None,
            }
        } else {
            EnvNote {
                kind: NoteKind::Dependencies,
                state: NoteState::Missing,
                title: "Packages".into(),
                detail: "The packages of package.json are not installed. The repo has no node_modules.".into(),
                fix: Some(format!("{} install", package_manager_of(requirements))),
            }
        });
    }

    if tools.contains(&ToolId::Python) {
        let venv = paths.iter().find(|p| VENV.is_match(p));
        let fix = if has.contains("uv.lock") {
            "uv sync"
        } else if tools.contains(&ToolId::Poetry) {
            "poetry install"
        } else {
            "python3 -m venv .venv"
        };
        notes.push(match venv {
            Some(v) => EnvNote {
                kind: NoteKind::Venv,
                state: NoteState::Ok,
                title: "Virtual environment".into(),
                detail: format!("The virtual environment {} is there.", dir_of(v)),
                fix: None,
            },
            None => EnvNote {
                kind: NoteKind::Venv,
                state: NoteState::Missing,
                title: "Virtual environment".into(),
                detail: "The repo uses Python, but it has no virtual environment in .venv.".into(),
                fix: Some(fix.to_owned()),
            },
        });
    }

    let mut env_dirs: Vec<&str> = Vec::new();
    for p in paths {
        if !ENV_EXAMPLE.is_match(base_of(p)) || !considered(p) {
            continue;
        }
        let dir = dir_of(p);
        if env_dirs.contains(&dir) || env_dirs.len() >= 5 {
            continue;
        }
        env_dirs.push(dir);
        // Moss never reads a .env file. It only looks for its name.
        let target = in_dir(dir, ".env");
        let present = has.contains(target.as_str()) || has.contains(in_dir(dir, ".env.local").as_str());
        notes.push(if present {
            EnvNote {
                kind: NoteKind::EnvFile,
                state: NoteState::Ok,
                title: ".env file".into(),
                detail: format!("The repo has {p}, and your {target} is there."),
                fix: None,
            }
        } else {
            EnvNote {
                kind: NoteKind::EnvFile,
                state: NoteState::Missing,
                title: ".env file".into(),
                detail: format!("The repo has {p}, but there is no {target}. Copy the example, then put in your own values."),
                fix: Some(format!("cp {} {}", shell_word(p), shell_word(&target))),
            }
        });
    }

    // The databases first, then the compose files.
    let mut seen: HashSet<&str> = HashSet::new();
    let mut compose_notes: Vec<EnvNote> = Vec::new();
    for r in requirements {
        if r.tool != ToolId::Docker || !seen.insert(r.why.as_str()) {
            continue;
        }
        if let Some((name, file, image)) = parse_service_why(&r.why) {
            let db = database_of(&image).unwrap_or("A");
            let docker_words = if docker { "Docker must run before you start it." } else { "Docker is not on this computer." };
            notes.push(EnvNote {
                kind: NoteKind::Database,
                state: if docker { NoteState::Ok } else { NoteState::Missing },
                title: format!("{db} database"),
                detail: format!("The service \"{name}\" of {file} runs {image}. {docker_words}"),
                fix: Some(compose_up(&file, Some(&name))),
            });
        } else if r.why == compose_why(&r.file) {
            let docker_words = if docker { "Docker must run before you start them." } else { "Docker is not on this computer." };
            compose_notes.push(EnvNote {
                kind: NoteKind::Docker,
                state: if docker { NoteState::Ok } else { NoteState::Missing },
                title: "Docker Compose".into(),
                detail: format!("{} runs services in containers. {docker_words}", r.file),
                fix: Some(compose_up(&r.file, None)),
            });
        }
    }
    notes.extend(compose_notes);
    notes
}

/// Check the requirements against the tools on this computer. `paths` are the paths of the files of
/// the repo, and the markers of the folders that the walk does not list.
pub fn check_env(requirements: &[Requirement], found: &[ToolFound], paths: &[String]) -> EnvReport {
    let mut by_tool: HashMap<ToolId, Vec<&Requirement>> = HashMap::new();
    for r in requirements {
        by_tool.entry(r.tool).or_default().push(r);
    }
    let node_version = found.iter().find(|f| f.tool == ToolId::Node).and_then(|f| f.version.as_deref());
    let mut checks = Vec::new();
    for tool in ToolId::ORDER {
        let Some(list) = by_tool.get(&tool).filter(|l| !l.is_empty()) else { continue };
        let have = found.iter().find(|f| f.tool == tool);
        checks.push(check_tool(tool, list, have, paths, node_version));
    }
    EnvReport { checks, notes: notes_of(requirements, found, paths) }
}
