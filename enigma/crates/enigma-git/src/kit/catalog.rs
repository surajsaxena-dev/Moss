//! The catalog: each action of the Simple mode, with its plain words, its
//! fields, its risk and its git commands. It is the catalog of Rumi (Gitkit).
//!
//! - A plan is a list of git commands as argument lists, never a shell line.
//!   Options come first; "--end-of-options" or "--" comes before the values
//!   of the user, so git cannot read a value as an option.
//! - Enigma makes the plan again with fresh facts before git runs, and it
//!   checks each value again (`check_values`).
//! - "save" actions add explicit paths from the facts. The facts never show
//!   secret files, so a secret file never goes into a save.

use super::types::*;
use crate::av;
use crate::rules::*;
use enigma_core::Scope::{Shell, Write};
use std::sync::LazyLock;

const EOO: &str = "--end-of-options";

/// "1 file", "3 files".
pub fn count(n: usize, word: &str) -> String {
    format!("{n} {word}{}", if n == 1 { "" } else { "s" })
}

/// The name of the place you are on, for plain text.
fn here(f: &Facts) -> String {
    if let Some(b) = &f.branch {
        return format!("\"{b}\"");
    }
    if let Some(h) = &f.head {
        return format!("the save {} (not an idea)", h.chars().take(7).collect::<String>());
    }
    "this repo".to_owned()
}

/// The remote to share with: the remote of the upstream, then "origin", then the first.
pub fn default_remote(f: &Facts) -> String {
    if let Some(up) = f.upstream.as_deref().and_then(|u| u.split('/').next())
        && f.remotes.iter().any(|r| r.0 == up)
    {
        return up.to_owned();
    }
    if f.remotes.iter().any(|r| r.0 == "origin") {
        return "origin".to_owned();
    }
    f.remotes.first().map(|r| r.0.clone()).unwrap_or_default()
}

/// The short name of a save for plain text.
fn save_name(f: &Facts, rev: &str) -> String {
    match f.recent.iter().find(|r| r.hash.starts_with(rev) || r.short == rev) {
        Some(c) => format!("\"{}\" ({})", c.subject.chars().take(60).collect::<String>(), c.short),
        None => format!("the save {rev}"),
    }
}

fn conflicts(f: &Facts) -> usize {
    f.files.iter().filter(|x| x.state == FileState::Conflict).count()
}
fn no_repo(f: &Facts) -> Option<String> {
    (!f.repo).then(|| "This folder has no git repo yet. Use \"Start tracking this folder\" in Setup.".to_owned())
}
fn need_conflicts_fixed(f: &Facts) -> Option<String> {
    (conflicts(f) > 0).then(|| "Some files have conflicts. Fix the conflicts first.".to_owned())
}
fn need_branch(f: &Facts) -> Option<String> {
    f.detached.then(|| "You are not on an idea (a branch). Go back to an idea first (Fix).".to_owned())
}
fn need_remote(f: &Facts) -> Option<String> {
    f.remotes.is_empty().then(|| "This repo has no shared place yet. Add one in Share.".to_owned())
}
fn need_save(f: &Facts) -> Option<String> {
    f.unborn.then(|| "This repo has no save yet.".to_owned())
}

macro_rules! first {
    ($f:expr; $($c:expr),+ $(,)?) => {{
        let mut r: Option<String> = None;
        $( if r.is_none() { r = ($c)($f); } )+
        r
    }};
}

/// Changed files that are not conflicts, as explicit paths.
fn changed_paths(f: &Facts) -> Vec<String> {
    f.files.iter().filter(|x| x.state != FileState::Conflict).map(|x| x.path.clone()).collect()
}

/// In a part of a larger repo, a read stays in the folder.
fn in_folder(f: &Facts) -> Vec<String> {
    if f.part_of.is_some() { av!["--", "."] } else { Vec::new() }
}

fn plan(steps: Vec<Step>, explain: String) -> Result<Plan, KitError> {
    Ok(Plan { steps, explain, removes: false })
}

fn s(v: &Values, id: &str) -> String {
    match v.get(id) {
        Some(Value::Str(t)) => t.clone(),
        _ => String::new(),
    }
}
fn flag(v: &Values, id: &str) -> bool {
    matches!(v.get(id), Some(Value::Bool(true)))
}
fn list(v: &Values, id: &str) -> Vec<String> {
    match v.get(id) {
        Some(Value::List(l)) => l.clone(),
        _ => Vec::new(),
    }
}

/// A field. A macro, not a function: a struct literal of constants lives in a static slice.
macro_rules! fld {
    ($id:expr, $kind:expr, $label:expr, $required:expr) => {
        Field { id: $id, kind: $kind, label: $label, required: $required, choices: &[] }
    };
}

#[allow(clippy::too_many_arguments)]
fn act(
    id: &'static str,
    title: &'static str,
    risk: Risk,
    consents: &'static [enigma_core::Scope],
    fields: &'static [Field],
    blocked: Option<Blocked>,
    plan: Option<PlanFn>,
    snapshot: bool,
) -> Action {
    Action { id, title, risk, force_is_history: false, consents, network: false, whole_repo: false, fields, blocked, plan, snapshot, special: None }
}

impl Action {
    fn whole(mut self) -> Self {
        self.whole_repo = true;
        self
    }
    fn net(mut self) -> Self {
        self.network = true;
        self
    }
    fn special(mut self, s: Special) -> Self {
        self.special = Some(s);
        self
    }
}

use FieldKind as K;
use Risk::{Danger, History, Read, Safe, Shared};

const W: &[enigma_core::Scope] = &[Write];
const WS: &[enigma_core::Scope] = &[Write, Shell];
const NONE: &[enigma_core::Scope] = &[];

const NOTE: Field = fld!("message", K::Message, "What did you change?", true);
const REMOTE: Field = fld!("remote", K::Remote, "The shared place", true);
const COMMIT: Field = fld!("commit", K::Commit, "The save", true);
const FILE: Field = fld!("file", K::File, "The file", true);
const FILES: Field = fld!("files", K::Files, "Files", true);

fn aside_paths(v: &Values, f: &Facts) -> Vec<String> {
    let with_new = flag(v, "newFiles");
    // The paths by name: a secret file never goes on the shelf.
    f.files
        .iter()
        .filter(|x| x.state != FileState::Conflict && (with_new || !(x.state == FileState::New && !x.staged)))
        .map(|x| x.path.clone())
        .collect()
}

/// The ideas whose saves are all in the idea you are on (not the main ideas).
fn done_ideas(f: &Facts) -> Vec<String> {
    f.branches
        .iter()
        .filter(|b| b.merged && !b.current && !["main", "master", "develop", "trunk"].contains(&b.name.as_str()))
        .map(|b| b.name.clone())
        .collect()
}

fn fresh_files(f: &Facts) -> Vec<String> {
    f.files.iter().filter(|x| x.state == FileState::New && !x.staged).map(|x| x.path.clone()).collect()
}

fn restore_known(f: &Facts, known: &[String]) -> Step {
    if f.unborn {
        let mut a = av!["rm", "--cached", "-r", "--quiet", "--"];
        a.extend(known.iter().cloned());
        Step::new(a)
    } else {
        let mut a = av!["restore", "--source=HEAD", "--staged", "--worktree", "--"];
        a.extend(known.iter().cloned());
        Step::new(a)
    }
}

fn build() -> Vec<Action> {
    vec![
        // ---- Save ------------------------------------------------------------------
        act(
            "save.all",
            "Save all my work",
            Safe,
            W,
            &[NOTE],
            Some(|f: &Facts| first!(f; no_repo, need_conflicts_fixed, |f: &Facts| changed_paths(f).is_empty().then(|| "Nothing changed since the last save.".to_owned()))),
            Some(|v, f| {
                let paths = changed_paths(f);
                if paths.len() > 1000 {
                    return Err(KitError::new("More than 1000 files changed. Save them in a terminal."));
                }
                let mut add = av!["add", "--all", "--"];
                add.extend(paths.iter().cloned());
                plan(
                    vec![Step::new(add), Step::new(av!["commit", "--cleanup=strip", "-F", "-"]).input(s(v, "message"))],
                    format!(
                        "Git makes one new save on {} with {} and the note \"{}\".",
                        here(f),
                        count(paths.len(), "changed file"),
                        s(v, "message").trim().lines().next().unwrap_or("")
                    ),
                )
            }),
            true,
        ),
        act(
            "save.some",
            "Save some files",
            Safe,
            W,
            &[FILES, NOTE],
            Some(|f: &Facts| first!(f; no_repo, need_conflicts_fixed, |f: &Facts| changed_paths(f).is_empty().then(|| "Nothing changed since the last save.".to_owned()))),
            Some(|v, f| {
                let files = list(v, "files");
                let mut add = av!["add", "--all", "--"];
                add.extend(files.iter().cloned());
                let mut commit = av!["commit", "--cleanup=strip", "-F", "-", "--"];
                commit.extend(files.iter().cloned());
                plan(
                    vec![Step::new(add), Step::new(commit).input(s(v, "message"))],
                    format!("Git makes one new save on {} with {}. The other changes stay as changes.", here(f), count(files.len(), "file")),
                )
            }),
            true,
        ),
        act(
            "save.ready",
            "Get files ready for the next save",
            Safe,
            W,
            &[FILES],
            Some(|f: &Facts| first!(f; no_repo, |f: &Facts| f.files.is_empty().then(|| "No changed file.".to_owned()))),
            Some(|v, _| {
                let files = list(v, "files");
                let mut add = av!["add", "--all", "--"];
                add.extend(files.iter().cloned());
                plan(vec![Step::new(add)], format!("Git puts {} in the next save. Your files do not change.", count(files.len(), "file")))
            }),
            true,
        ),
        act(
            "save.not-ready",
            "Take files out of the next save",
            Safe,
            W,
            &[FILES],
            Some(|f: &Facts| first!(f; no_repo, |f: &Facts| (!f.files.iter().any(|x| x.staged)).then(|| "No file is ready for the next save.".to_owned()))),
            Some(|v, f| {
                let files = list(v, "files");
                let mut a = if f.unborn { av!["rm", "--cached", "-r", "--quiet", "--"] } else { av!["restore", "--staged", "--"] };
                a.extend(files.iter().cloned());
                plan(vec![Step::new(a)], format!("Git takes {} out of the next save. The changes stay in your files.", count(files.len(), "file")))
            }),
            true,
        ),
        act(
            "save.add-to-last",
            "Add my changes to the last save",
            History,
            W,
            &[fld!("message", K::Message, "The note of the save", true)],
            Some(|f: &Facts| first!(f; no_repo, need_save, need_conflicts_fixed)),
            Some(|v, f| {
                let paths = changed_paths(f);
                let mut steps = Vec::new();
                if !paths.is_empty() {
                    let mut add = av!["add", "--all", "--"];
                    add.extend(paths.iter().cloned());
                    steps.push(Step::new(add));
                }
                steps.push(Step::new(av!["commit", "--amend", "--cleanup=strip", "-F", "-"]).input(s(v, "message")));
                let last = save_name(f, f.head.as_deref().unwrap_or("HEAD"));
                plan(
                    steps,
                    if paths.is_empty() {
                        format!("Git gives the last save {last} the note you wrote.")
                    } else {
                        format!("Git puts {} in the last save {last} and gives it the note you wrote.", count(paths.len(), "changed file"))
                    },
                )
            }),
            true,
        ),
        act(
            "save.rename-last",
            "Change the note of the last save",
            History,
            W,
            &[fld!("message", K::Message, "The new note", true)],
            Some(|f: &Facts| first!(f; no_repo, need_save)),
            Some(|v, f| {
                plan(
                    vec![Step::new(av!["commit", "--amend", "--only", "--cleanup=strip", "-F", "-"]).input(s(v, "message"))],
                    format!("Git gives the last save {} the new note. The files stay the same.", save_name(f, f.head.as_deref().unwrap_or("HEAD"))),
                )
            }),
            true,
        ),
        // ---- Look ------------------------------------------------------------------
        act("look.changes", "What did I change?", Read, NONE, &[], Some(no_repo), Some(|_, f| {
            let mut a = av!["status", "--short", "--branch"];
            a.extend(in_folder(f));
            plan(vec![Step::new(a)], format!("Git shows the changed files of {}. Nothing changes.", here(f)))
        }), false),
        act(
            "look.lines",
            "Show my changes line by line",
            Read,
            NONE,
            &[fld!("ready", K::Bool, "Only the changes that are ready for the next save", false)],
            Some(no_repo),
            Some(|v, f| {
                let mut a = av!["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", "--patch"];
                if flag(v, "ready") {
                    a.push("--cached".into());
                }
                a.extend(in_folder(f));
                plan(vec![Step::new(a)], "Git shows the changed lines. Nothing changes.".to_owned())
            }),
            false,
        ),
        act("look.saves", "Show the saves", Read, NONE, &[], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|_, f| {
            let mut a = av!["log", "--oneline", "--decorate", "--graph", "--no-color", "-n", "50"];
            a.extend(in_folder(f));
            plan(vec![Step::new(a)], "Git shows the last 50 saves. Nothing changes.".to_owned())
        }), false),
        act("look.one-save", "Look at one save", Read, NONE, &[COMMIT], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, f| {
            let mut a = av!["show", "--stat", "--no-color", "--no-textconv", "--format=fuller", EOO, s(v, "commit")];
            a.extend(in_folder(f));
            plan(vec![Step::new(a)], format!("Git shows {}. Nothing changes.", save_name(f, &s(v, "commit"))))
        }), false),
        act("look.who-lines", "Who changed each line of a file?", Read, NONE, &[FILE], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, _| {
            plan(
                vec![Step::new(av!["blame", "--no-textconv", "--date=short", "--", s(v, "file")])],
                format!("Git shows the last change of each line of {}. Nothing changes.", s(v, "file")),
            )
        }), false),
        act("look.ideas", "Show all the ideas", Read, NONE, &[], Some(no_repo), Some(|_, _| {
            plan(vec![Step::new(av!["branch", "-vv", "--all", "--no-color"])], "Git shows all the ideas (branches). Nothing changes.".to_owned())
        }), false),
        act("look.places", "Show the shared places", Read, NONE, &[], Some(no_repo), Some(|_, _| {
            plan(vec![Step::new(av!["remote", "-v"])], "Git shows the shared places. Nothing changes.".to_owned())
        }), false),
        act(
            "look.compare",
            "Compare two saves",
            Read,
            NONE,
            &[fld!("from", K::Commit, "The older save", true), fld!("to", K::Commit, "The newer save", true)],
            Some(|f: &Facts| first!(f; no_repo, need_save)),
            Some(|v, f| {
                let mut a = av!["diff", "--no-color", "--no-ext-diff", "--no-textconv", "--stat", "--patch", EOO, s(v, "from"), s(v, "to")];
                a.extend(in_folder(f));
                plan(
                    vec![Step::new(a)],
                    format!("Git shows what is different between {} and {}. Nothing changes.", save_name(f, &s(v, "from")), save_name(f, &s(v, "to"))),
                )
            }),
            false,
        ),
        act("look.file-then", "See a file as it was in a save", Read, NONE, &[COMMIT, FILE], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, f| {
            // "./" makes the path relative to the folder.
            plan(
                vec![Step::new(av!["show", "--no-color", "--no-textconv", EOO, format!("{}:./{}", s(v, "commit"), s(v, "file"))])],
                format!("Git shows {} as it was in {}. Nothing changes.", s(v, "file"), save_name(f, &s(v, "commit"))),
            )
        }), false),
        // ---- Undo ------------------------------------------------------------------
        act("undo.last-action", "Undo my last action here", Safe, W, &[], Some(|f: &Facts| (!f.can_undo).then(|| "Nothing to undo yet.".to_owned())), None, false).special(Special::Undo),
        act(
            "undo.files",
            "Throw away my changes to files",
            Safe,
            W,
            &[FILES],
            Some(|f: &Facts| first!(f; no_repo, |f: &Facts| f.files.is_empty().then(|| "No changed file.".to_owned()))),
            Some(|v, f| {
                let files = list(v, "files");
                let fresh: Vec<String> = files.iter().filter(|p| f.files.iter().any(|x| &x.path == *p && x.state == FileState::New && !x.staged)).cloned().collect();
                let known: Vec<String> = files.iter().filter(|p| !fresh.contains(p)).cloned().collect();
                let mut steps = Vec::new();
                if !known.is_empty() {
                    steps.push(restore_known(f, &known));
                }
                if !fresh.is_empty() {
                    let mut a = av!["clean", "-f", "-q", "--"];
                    a.extend(fresh.iter().cloned());
                    steps.push(Step::new(a));
                }
                let mut p = plan(
                    steps,
                    format!(
                        "{} go back to the last save{}. Undo brings your changes back.",
                        count(known.len(), "file"),
                        if fresh.is_empty() { String::new() } else { format!(", and {} go away", count(fresh.len(), "new file")) }
                    ),
                )?;
                p.removes = !fresh.is_empty();
                Ok(p)
            }),
            true,
        ),
        act(
            "undo.everything",
            "Throw away all my changes",
            Safe,
            W,
            &[fld!("newFiles", K::Bool, "Remove the new files too", false)],
            Some(|f: &Facts| first!(f; no_repo, need_save, |f: &Facts| f.files.is_empty().then(|| "No changed file.".to_owned()))),
            Some(|v, f| {
                let fresh = fresh_files(f);
                let known: Vec<String> = f.files.iter().filter(|x| !(x.state == FileState::New && !x.staged)).map(|x| x.path.clone()).collect();
                if known.len() + fresh.len() > 1000 {
                    return Err(KitError::new("More than 1000 files changed. Use a terminal."));
                }
                // The paths by name: a secret file keeps its changes.
                let mut steps = Vec::new();
                if !known.is_empty() {
                    let mut a = av!["restore", "--source=HEAD", "--staged", "--worktree", "--"];
                    a.extend(known.iter().cloned());
                    steps.push(Step::new(a));
                }
                if flag(v, "newFiles") && !fresh.is_empty() {
                    let mut a = av!["clean", "-f", "-q", "--"];
                    a.extend(fresh.iter().cloned());
                    steps.push(Step::new(a));
                }
                if steps.is_empty() {
                    return Err(KitError::field("Only new files changed. Choose \"Remove the new files too\".", "newFiles"));
                }
                let mut p = plan(
                    steps,
                    format!(
                        "All files go back to the last save {}{}. Undo brings your changes back.",
                        save_name(f, f.head.as_deref().unwrap_or("HEAD")),
                        if flag(v, "newFiles") && !fresh.is_empty() { format!(", and {} go away", count(fresh.len(), "new file")) } else { String::new() }
                    ),
                )?;
                p.removes = flag(v, "newFiles");
                Ok(p)
            }),
            true,
        ),
        act(
            "undo.last-save",
            "Undo my last save, keep the changes",
            History,
            W,
            &[],
            Some(|f: &Facts| {
                first!(f; no_repo, need_save, need_branch, |f: &Facts| (f.recent.len() < 2).then(|| "The first save of a repo cannot go away like this.".to_owned()))
            }),
            Some(|_, f| {
                plan(
                    vec![Step::new(av!["reset", "--soft", "-q", "HEAD~1"])],
                    format!(
                        "The save {} goes away from {}. Its changes stay in your files, ready for the next save.",
                        save_name(f, f.head.as_deref().unwrap_or("HEAD")),
                        here(f)
                    ),
                )
            }),
            true,
        )
        .whole(),
        act(
            "undo.save",
            "Undo a save with a new save",
            Safe,
            W,
            &[COMMIT],
            Some(|f: &Facts| first!(f; no_repo, need_save, need_conflicts_fixed)),
            Some(|v, f| {
                plan(
                    vec![Step::new(av!["revert", "--no-edit", EOO, s(v, "commit")])],
                    format!(
                        "Git makes a new save on {} that takes back the changes of {}. The old save stays in the history.",
                        here(f),
                        save_name(f, &s(v, "commit"))
                    ),
                )
            }),
            true,
        )
        .whole(),
        act(
            "undo.go-back",
            "Go back to an old save",
            History,
            W,
            &[
                fld!("commit", K::Commit, "Go back to", true),
                Field { id: "keep", kind: K::Choice, label: "The later work", required: false, choices: &["keep", "forget"] },
            ],
            Some(|f: &Facts| first!(f; no_repo, need_save, need_branch)),
            Some(|v, f| {
                let keep = s(v, "keep") != "forget";
                if !keep && f.hidden > 0 {
                    return Err(KitError::field(
                        "A secret file has changes. Moss does not throw them away: choose \"Keep it as changes\", or use a terminal.",
                        "keep",
                    ));
                }
                plan(
                    vec![Step::new(av!["reset", if keep { "--mixed" } else { "--hard" }, "-q", EOO, s(v, "commit")])],
                    if keep {
                        format!("{} goes back to {}. The work of the later saves stays in your files as changes.", here(f), save_name(f, &s(v, "commit")))
                    } else {
                        format!(
                            "{} goes back to {}. The later saves and your changes go away from it. Undo brings them back.",
                            here(f),
                            save_name(f, &s(v, "commit"))
                        )
                    },
                )
            }),
            true,
        )
        .whole(),
        act("undo.file-from-save", "Bring back a file from an old save", Safe, W, &[COMMIT, FILE], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, f| {
            plan(
                vec![Step::new(av!["restore", format!("--source={}", s(v, "commit")), "--staged", "--worktree", "--", s(v, "file")])],
                format!("{} becomes as it was in {}. Undo brings your version back.", s(v, "file"), save_name(f, &s(v, "commit"))),
            )
        }), true),
        // ---- Ideas (branches) ------------------------------------------------------
        act(
            "ideas.new",
            "Start a new idea",
            Safe,
            W,
            &[
                fld!("name", K::NewBranch, "Name of the idea", true),
                fld!("from", K::Commit, "Start from (empty: where you are now)", false),
                fld!("go", K::Bool, "Go to the new idea now", false),
            ],
            Some(|f: &Facts| first!(f; no_repo, need_save)),
            Some(|v, f| {
                let name = s(v, "name");
                let from = s(v, "from");
                let go = flag(v, "go");
                let mut a = if go { av!["switch", "-c", &name] } else { av!["branch", EOO, &name] };
                if go && !from.is_empty() {
                    a.push(EOO.into());
                    a.push(from.clone());
                } else if !go && !from.is_empty() {
                    a.push(from.clone());
                }
                plan(
                    vec![Step::new(a)],
                    format!(
                        "Git starts the idea \"{name}\" from {}{}",
                        if from.is_empty() { here(f) } else { save_name(f, &from) },
                        if go { ", and you go to it. Your changes come with you." } else { "." }
                    ),
                )
            }),
            true,
        )
        .whole(),
        act("ideas.go", "Go to another idea", Safe, W, &[fld!("branch", K::AnyBranch, "The idea", true)], Some(|f: &Facts| first!(f; no_repo, need_conflicts_fixed)), Some(|v, f| {
            let b = s(v, "branch");
            let remote = !f.branches.iter().any(|x| x.name == b);
            plan(
                vec![Step::new(if remote { av!["switch", "--track", EOO, &b] } else { av!["switch", EOO, &b] })],
                if remote {
                    format!("Git makes a local idea from \"{b}\" of the shared place, and you go to it.")
                } else {
                    format!("You go to the idea \"{b}\". Your files change to its files. Your changes come with you.")
                },
            )
        }), true).whole(),
        act(
            "ideas.rename",
            "Rename an idea",
            Safe,
            W,
            &[fld!("branch", K::Branch, "The idea", true), fld!("name", K::NewBranch, "The new name", true)],
            Some(|f: &Facts| first!(f; no_repo, need_save)),
            Some(|v, _| {
                plan(
                    vec![Step::new(av!["branch", "-m", EOO, s(v, "branch"), s(v, "name")])],
                    format!("The idea \"{}\" gets the name \"{}\".", s(v, "branch"), s(v, "name")),
                )
            }),
            true,
        ),
        {
            let mut a = act(
                "ideas.delete",
                "Delete an idea",
                Safe,
                W,
                &[fld!("branch", K::Branch, "The idea", true), fld!("force", K::Bool, "Delete it also when its saves are only in it", false)],
                Some(|f: &Facts| first!(f; no_repo, |f: &Facts| (f.branches.iter().filter(|b| !b.current).count() == 0).then(|| "No other idea to delete.".to_owned()))),
                Some(|v, f| {
                    let b = s(v, "branch");
                    if Some(&b) == f.branch.as_ref() {
                        return Err(KitError::field("You are on this idea. Go to another idea first.", "branch"));
                    }
                    plan(
                        vec![Step::new(av!["branch", if flag(v, "force") { "-D" } else { "-d" }, EOO, &b])],
                        if flag(v, "force") {
                            format!("The idea \"{b}\" goes away, also with saves that no other idea has. Undo brings it back.")
                        } else {
                            format!("The idea \"{b}\" goes away. Git stops when it has saves that no other idea has.")
                        },
                    )
                }),
                true,
            );
            a.force_is_history = true;
            a
        },
        act("ideas.bring-in", "Bring another idea into this one", Safe, W, &[fld!("branch", K::AnyBranch, "Bring in", true)], Some(|f: &Facts| first!(f; no_repo, need_save, need_branch, need_conflicts_fixed)), Some(|v, f| {
            plan(
                vec![Step::new(av!["merge", "--no-edit", EOO, s(v, "branch")])],
                format!("The saves of \"{}\" come into {}. When both changed the same lines, git asks you to fix conflicts.", s(v, "branch"), here(f)),
            )
        }), true).whole(),
        act(
            "ideas.move-onto",
            "Move my idea on top of another",
            History,
            W,
            &[fld!("onto", K::AnyBranch, "On top of", true)],
            Some(|f: &Facts| {
                first!(f; no_repo, need_save, need_branch, need_conflicts_fixed, |f: &Facts| f
                    .files
                    .iter()
                    .any(|x| x.state != FileState::New)
                    .then(|| "Save your changes or put them aside first.".to_owned()))
            }),
            Some(|v, f| {
                plan(
                    vec![Step::new(av!["rebase", EOO, s(v, "onto")])],
                    format!("Your saves of {} come again on top of \"{}\". Their hashes change.", here(f), s(v, "onto")),
                )
            }),
            true,
        )
        .whole(),
        act("ideas.copy-save", "Copy one save into this idea", Safe, W, &[fld!("commit", K::Commit, "The save to copy", true)], Some(|f: &Facts| first!(f; no_repo, need_save, need_conflicts_fixed)), Some(|v, f| {
            plan(
                vec![Step::new(av!["cherry-pick", EOO, s(v, "commit")])],
                format!("The changes of {} come into {} as a new save.", save_name(f, &s(v, "commit")), here(f)),
            )
        }), true).whole(),
        act("ideas.whats-new", "What is new in another idea?", Read, NONE, &[fld!("branch", K::AnyBranch, "The idea", true)], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, f| {
            let mut a = av!["log", "--oneline", "--no-color", EOO, format!("HEAD..{}", s(v, "branch"))];
            a.extend(in_folder(f));
            plan(vec![Step::new(a)], format!("Git shows the saves of \"{}\" that you do not have. Nothing changes.", s(v, "branch")))
        }), false),
        // ---- Share -----------------------------------------------------------------
        act("share.send", "Share my saves", Shared, WS, &[REMOTE], Some(|f: &Facts| first!(f; no_repo, need_save, need_branch, need_remote)), Some(|v, f| {
            let remote = s(v, "remote");
            let branch = f.branch.clone().unwrap_or_default();
            let fresh = f.upstream.is_none();
            let mut a = av!["push"];
            if fresh {
                a.push("--set-upstream".into());
            }
            a.extend(av![EOO, &remote, &branch]);
            plan(
                vec![Step::new(a).network()],
                if fresh {
                    format!("The idea \"{branch}\" goes to \"{remote}\" for the first time. Later, \"Share my saves\" sends new saves there.")
                } else {
                    format!("{} of \"{branch}\" go to \"{remote}\".", count(f.ahead as usize, "new save"))
                },
            )
        }), false).net(),
        act(
            "share.get",
            "Get the latest",
            Safe,
            WS,
            &[
                Field { id: "way", kind: K::Choice, label: "Put their saves and mine together by", required: false, choices: &["merge", "rebase"] },
                fld!("autostash", K::Bool, "Put my unsaved changes aside, and bring them back after", false),
            ],
            Some(|f: &Facts| first!(f; no_repo, need_save, need_branch, need_remote, need_conflicts_fixed)),
            Some(|v, f| {
                let rebase = s(v, "way") == "rebase";
                let stash = flag(v, "autostash");
                let remote = default_remote(f);
                // Both flags always: the config of the user (pull.rebase, rebase.autoStash) changes nothing.
                let mut a = av!["pull", if rebase { "--rebase" } else { "--no-rebase" }, if stash { "--autostash" } else { "--no-autostash" }, "--no-edit"];
                if f.upstream.is_none() {
                    a.extend(av![EOO, &remote, f.branch.clone().unwrap_or_default()]);
                }
                plan(
                    vec![Step::new(a).network()],
                    format!(
                        "Git gets the new saves of {} and puts them together with {}{}.{}",
                        f.upstream.as_ref().map_or(format!("\"{remote}\""), |u| format!("\"{u}\"")),
                        here(f),
                        if rebase { " (your saves come again on top)" } else { "" },
                        if stash { " Your unsaved changes go aside first and come back after." } else { "" }
                    ),
                )
            }),
            true,
        )
        .net()
        .whole(),
        act("share.check", "Check for new saves", Safe, WS, &[], Some(|f: &Facts| first!(f; no_repo, need_remote)), Some(|_, _| {
            plan(
                vec![Step::new(av!["fetch", "--all", "--prune"]).network()],
                "Git asks each shared place for its new saves. Your files and your ideas do not change.".to_owned(),
            )
        }), true).net(),
        act("share.replace", "Replace the shared saves with mine", Danger, WS, &[REMOTE], Some(|f: &Facts| first!(f; no_repo, need_save, need_branch, need_remote)), Some(|v, f| {
            plan(
                vec![Step::new(av!["push", "--force-with-lease", EOO, s(v, "remote"), f.branch.clone().unwrap_or_default()]).network()],
                format!(
                    "The idea \"{}\" on \"{}\" becomes the same as yours. Saves there that you do not have go away from it. Git stops when somebody shared new saves since you last checked (force with lease).",
                    f.branch.clone().unwrap_or_default(),
                    s(v, "remote")
                ),
            )
        }), false).net(),
        act("share.tags", "Share my tags", Shared, WS, &[REMOTE], Some(|f: &Facts| first!(f; no_repo, need_remote, |f: &Facts| f.tags.is_empty().then(|| "This repo has no tag.".to_owned()))), Some(|v, _| {
            plan(vec![Step::new(av!["push", "--tags", EOO, s(v, "remote")]).network()], format!("All tags go to \"{}\".", s(v, "remote")))
        }), false).net(),
        act(
            "share.add-place",
            "Add a shared place",
            Safe,
            W,
            &[fld!("name", K::NewRemote, "A short name", true), fld!("url", K::Url, "The address", true)],
            Some(no_repo),
            Some(|v, _| {
                plan(
                    vec![Step::new(av!["remote", "add", EOO, s(v, "name"), s(v, "url")])],
                    format!("This repo gets the shared place \"{}\" at {}. Nothing goes there yet.", s(v, "name"), crate::rules::show_url(&s(v, "url"))),
                )
            }),
            true,
        ),
        act("share.remove-place", "Remove a shared place", Safe, W, &[fld!("name", K::Remote, "The shared place", true)], Some(|f: &Facts| first!(f; no_repo, need_remote)), Some(|v, _| {
            plan(
                vec![Step::new(av!["remote", "remove", EOO, s(v, "name")])],
                format!("This repo forgets \"{}\". The shared place itself does not change.", s(v, "name")),
            )
        }), true),
        act(
            "share.change-place",
            "Change the address of a shared place",
            Safe,
            W,
            &[fld!("name", K::Remote, "The shared place", true), fld!("url", K::Url, "The new address", true)],
            Some(|f: &Facts| first!(f; no_repo, need_remote)),
            Some(|v, _| {
                plan(
                    vec![Step::new(av!["remote", "set-url", EOO, s(v, "name"), s(v, "url")])],
                    format!("\"{}\" gets the address {}.", s(v, "name"), crate::rules::show_url(&s(v, "url"))),
                )
            }),
            true,
        ),
        act(
            "share.delete-there",
            "Delete an idea on the shared place",
            Danger,
            WS,
            &[REMOTE, fld!("branch", K::Text, "The idea there", true)],
            Some(|f: &Facts| first!(f; no_repo, need_remote)),
            Some(|v, _| {
                let b = s(v, "branch");
                if !is_ref_chars(&b) || b.contains("..") {
                    return Err(KitError::field("Give the name of a branch, for example old-experiment.", "branch"));
                }
                plan(
                    vec![Step::new(av!["push", "--delete", EOO, s(v, "remote"), &b]).network()],
                    format!("The idea \"{b}\" goes away from \"{}\".", s(v, "remote")),
                )
            }),
            false,
        )
        .net(),
        act("share.get-project", "Get a project from a link", Safe, NONE, &[], None, None, false).net().special(Special::Clone),
        // ---- Fix -------------------------------------------------------------------
        act("fix.conflicts", "Fix the conflicts", Safe, W, &[], Some(|f: &Facts| (conflicts(f) == 0).then(|| "No file has a conflict.".to_owned())), None, false).special(Special::Conflicts),
        act(
            "fix.finish",
            "Finish the merge or the move",
            Safe,
            W,
            &[],
            Some(|f: &Facts| match f.operation {
                None | Some("bisect") => Some("No merge, move or copy waits now.".to_owned()),
                _ if conflicts(f) > 0 => Some("Some files have conflicts. Fix them first.".to_owned()),
                _ => None,
            }),
            Some(|_, f| {
                let step = match f.operation {
                    // The note of a merge keeps no "# Conflicts:" lines: git strips its comments with this flag.
                    Some("merge") => Step::new(av!["commit", "--no-edit", "--cleanup=strip"]),
                    Some("rebase") => Step::new(av!["rebase", "--continue"]).env("GIT_EDITOR", "true"),
                    Some("cherry-pick") => Step::new(av!["cherry-pick", "--continue"]).env("GIT_EDITOR", "true"),
                    Some("revert") => Step::new(av!["revert", "--continue"]).env("GIT_EDITOR", "true"),
                    _ => return Err(KitError::new("No merge, move or copy waits now.")),
                };
                plan(vec![step], format!("Git finishes the {} on {}.", f.operation.unwrap_or(""), here(f)))
            }),
            true,
        )
        .whole(),
        act(
            "fix.stop",
            "Stop the merge or the move and go back",
            Safe,
            W,
            &[],
            Some(|f: &Facts| match f.operation {
                Some(op) if op != "bisect" => None,
                _ => Some("No merge, move or copy waits now.".to_owned()),
            }),
            Some(|_, f| match f.operation {
                Some(op) if op != "bisect" => plan(vec![Step::new(av![op, "--abort"])], format!("Git stops the {op} and puts {} back as it was before.", here(f))),
                _ => Err(KitError::new("No merge, move or copy waits now.")),
            }),
            false,
        )
        .whole(),
        act("fix.skip", "Skip this save of the move", History, W, &[], Some(|f: &Facts| (f.operation != Some("rebase")).then(|| "No move (rebase) waits now.".to_owned())), Some(|_, _| {
            plan(vec![Step::new(av!["rebase", "--skip"])], "The move goes on. The save with the conflict does not come.".to_owned())
        }), true).whole(),
        act(
            "fix.keep-place",
            "Keep where I am as a new idea",
            Safe,
            W,
            &[fld!("name", K::NewBranch, "Name of the new idea", true)],
            Some(|f: &Facts| first!(f; no_repo, |f: &Facts| (!f.detached).then(|| "You are on an idea now.".to_owned()))),
            Some(|v, f| {
                plan(
                    vec![Step::new(av!["switch", "-c", s(v, "name")])],
                    format!("Git makes the idea \"{}\" at {}, and you go to it.", s(v, "name"), here(f)),
                )
            }),
            true,
        )
        .whole(),
        act(
            "fix.back-to-idea",
            "Go back to an idea",
            Safe,
            W,
            &[fld!("branch", K::Branch, "The idea", true)],
            Some(|f: &Facts| first!(f; no_repo, |f: &Facts| (!f.detached).then(|| "You are on an idea now.".to_owned()))),
            Some(|v, _| plan(vec![Step::new(av!["switch", EOO, s(v, "branch")])], format!("You go back to the idea \"{}\".", s(v, "branch")))),
            true,
        )
        .whole(),
        act(
            "fix.who-am-i",
            "Tell git who I am in this repo",
            Safe,
            W,
            &[fld!("name", K::Name, "Your name", true), fld!("email", K::Email, "Your email", true)],
            Some(no_repo),
            Some(|v, _| {
                let name = s(v, "name").trim().to_owned();
                let email = s(v, "email").trim().to_owned();
                if name.starts_with('-') {
                    return Err(KitError::field("A name cannot start with \"-\".", "name"));
                }
                if email.starts_with('-') {
                    return Err(KitError::field("An email cannot start with \"-\".", "email"));
                }
                plan(
                    vec![Step::new(av!["config", "--local", "user.name", &name]), Step::new(av!["config", "--local", "user.email", &email])],
                    format!("New saves in this repo show \"{name} <{email}>\"."),
                )
            }),
            true,
        ),
        act("fix.lost-saves", "Find lost saves", Read, NONE, &[], Some(|f: &Facts| {
            first!(f; no_repo, need_save, |f: &Facts| f.part_of.as_ref().map(|_| "This folder is a part of a larger repo: its places are those of the whole repo.".to_owned()))
        }), Some(|_, _| {
            plan(
                vec![Step::new(av!["reflog", "-n", "40", "--no-color", "--date=relative"])],
                "Git shows the last 40 places of your repo. To bring a save back, start a new idea from it (Ideas).".to_owned(),
            )
        }), false),
        // ---- Find ------------------------------------------------------------------
        act("find.text", "Find a text in the files", Read, NONE, &[fld!("pattern", K::Pattern, "The text", true)], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, _| {
            plan(
                vec![Step::new(av!["grep", "-n", "-I", "--no-color", "--no-textconv", "-F", "-e", s(v, "pattern"), "--"])],
                format!("Git shows each line with \"{}\". Nothing changes.", s(v, "pattern")),
            )
        }), false),
        act("find.text-history", "Find the save that added or removed a text", Read, NONE, &[fld!("pattern", K::Pattern, "The text", true)], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, f| {
            let mut a = av!["log", "--oneline", "--no-color", "--no-textconv", "-S", s(v, "pattern")];
            a.extend(in_folder(f));
            plan(vec![Step::new(a)], format!("Git shows the saves that added or removed \"{}\". Nothing changes.", s(v, "pattern")))
        }), false),
        act("find.file-saves", "Show the saves of one file", Read, NONE, &[FILE], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|v, _| {
            plan(
                vec![Step::new(av!["log", "--follow", "--oneline", "--no-color", "--no-textconv", "--", s(v, "file")])],
                format!("Git shows the saves of {}. Nothing changes.", s(v, "file")),
            )
        }), false),
        act(
            "find.bad-save",
            "Find the save that broke something",
            Safe,
            W,
            &[fld!("good", K::Commit, "An older save that worked", true), fld!("bad", K::Commit, "A save that does not work", true)],
            Some(|f: &Facts| {
                first!(f; no_repo, need_save, need_conflicts_fixed, |f: &Facts| if f.operation == Some("bisect") {
                    Some("A search runs now.".to_owned())
                } else if f.files.iter().any(|x| x.state != FileState::New) {
                    Some("Save your changes or put them aside first.".to_owned())
                } else {
                    None
                })
            }),
            Some(|v, f| {
                plan(
                    vec![
                        Step::new(av!["bisect", "start"]),
                        Step::new(av!["bisect", "bad", s(v, "bad")]),
                        Step::new(av!["bisect", "good", s(v, "good")]),
                    ],
                    format!(
                        "Git starts a search between {} (works) and {} (does not work). Test each save that it shows you.",
                        save_name(f, &s(v, "good")),
                        save_name(f, &s(v, "bad"))
                    ),
                )
            }),
            false,
        )
        .whole(),
        bisect_step("find.works", "This version works", "good"),
        bisect_step("find.breaks", "This version does not work", "bad"),
        bisect_step("find.cannot-test", "I cannot test this version", "skip"),
        bisect_step("find.stop-search", "Stop the search", "reset"),
        act("find.people", "Who made the saves?", Read, NONE, &[], Some(|f: &Facts| first!(f; no_repo, need_save)), Some(|_, f| {
            let mut a = av!["shortlog", "-sne", "HEAD"];
            a.extend(in_folder(f));
            plan(vec![Step::new(a)], "Git counts the saves of each person. Nothing changes.".to_owned())
        }), false),
        // ---- Tidy ------------------------------------------------------------------
        act(
            "tidy.aside",
            "Put my changes aside for later",
            Safe,
            W,
            &[fld!("message", K::Text, "A note (optional)", false), fld!("newFiles", K::Bool, "New files go on the shelf too", false)],
            Some(|f: &Facts| first!(f; no_repo, need_save, need_conflicts_fixed, |f: &Facts| f.files.is_empty().then(|| "No change to put aside.".to_owned()))),
            Some(|v, f| {
                let note = s(v, "message").trim().to_owned();
                let note = if note.is_empty() { "Put aside in Moss".to_owned() } else { note };
                let with_new = flag(v, "newFiles");
                let paths = aside_paths(v, f);
                if paths.is_empty() {
                    return Err(KitError::new("No change to put aside."));
                }
                if paths.len() > 1000 {
                    return Err(KitError::new("More than 1000 files changed. Use a terminal."));
                }
                let mut a = av!["stash", "push"];
                if with_new {
                    a.push("--include-untracked".into());
                }
                a.extend(av!["-m", &note, "--"]);
                a.extend(paths.iter().cloned());
                plan(
                    vec![Step::new(a)],
                    format!("{} go on the shelf with the note \"{note}\". These files go back to the last save.", count(paths.len(), "changed file")),
                )
            }),
            true,
        )
        .whole(),
        act(
            "tidy.back",
            "Bring back changes from the shelf",
            Safe,
            W,
            &[fld!("stash", K::Stash, "From the shelf", true), fld!("remove", K::Bool, "Take it off the shelf", false)],
            Some(|f: &Facts| first!(f; no_repo, need_conflicts_fixed, |f: &Facts| f.stashes.is_empty().then(|| "The shelf is empty.".to_owned()))),
            Some(|v, f| {
                let st = s(v, "stash");
                let note = f.stashes.iter().find(|x| x.0 == st).map_or(st.clone(), |x| x.1.clone());
                plan(
                    vec![Step::new(av!["stash", if flag(v, "remove") { "pop" } else { "apply" }, &st])],
                    format!("The changes \"{note}\" come back into your files{}.", if flag(v, "remove") { " and leave the shelf" } else { "" }),
                )
            }),
            true,
        )
        .whole(),
        act("tidy.throw-shelf", "Throw away changes from the shelf", Safe, W, &[fld!("stash", K::Stash, "From the shelf", true)], Some(|f: &Facts| first!(f; no_repo, |f: &Facts| f.stashes.is_empty().then(|| "The shelf is empty.".to_owned()))), Some(|v, f| {
            let st = s(v, "stash");
            let note = f.stashes.iter().find(|x| x.0 == st).map_or(st.clone(), |x| x.1.clone());
            plan(vec![Step::new(av!["stash", "drop", &st])], format!("\"{note}\" goes away from the shelf. Undo brings it back."))
        }), true),
        act("tidy.new-files", "Delete the new files that are not saved", Safe, W, &[], Some(|f: &Facts| first!(f; no_repo, |f: &Facts| fresh_files(f).is_empty().then(|| "No new file to delete.".to_owned()))), Some(|_, f| {
            let fresh = fresh_files(f);
            if fresh.len() > 1000 {
                return Err(KitError::new("More than 1000 new files. Use a terminal."));
            }
            let mut a = av!["clean", "-f", "-q", "--"];
            a.extend(fresh.iter().cloned());
            let mut p = plan(vec![Step::new(a)], format!("{} go away. Undo brings them back. Ignored and secret files stay.", count(fresh.len(), "new file")))?;
            p.removes = true;
            Ok(p)
        }), true),
        act("tidy.ignore", "Stop saving a file or a folder", Safe, W, &[fld!("path", K::File, "The file or folder", true)], Some(no_repo), None, true).special(Special::Ignore),
        act("tidy.old-ideas", "Delete the ideas that are done", Safe, W, &[], Some(|f: &Facts| first!(f; no_repo, need_branch, |f: &Facts| done_ideas(f).is_empty().then(|| "No idea is done.".to_owned()))), Some(|_, f| {
            let names = done_ideas(f);
            let mut a = av!["branch", "-d", EOO];
            a.extend(names.iter().cloned());
            plan(
                vec![Step::new(a)],
                format!(
                    "{} go away: {}{}. Their saves stay in {}.",
                    count(names.len(), "idea"),
                    names.iter().take(6).cloned().collect::<Vec<_>>().join(", "),
                    if names.len() > 6 { ", …" } else { "" },
                    here(f)
                ),
            )
        }), true),
        act("tidy.smaller", "Make the git folder smaller", Safe, W, &[], Some(no_repo), Some(|_, _| plan(vec![Step::new(av!["gc", "--quiet"])], "Git packs its data. Nothing else changes.".to_owned())), false),
        // ---- Setup -----------------------------------------------------------------
        act("setup.track", "Start tracking this folder", Safe, W, &[fld!("branch", K::Text, "Name of the first idea", false)], Some(|f: &Facts| f.repo.then(|| "This folder has git already.".to_owned())), Some(|v, _| {
            let b = if s(v, "branch").is_empty() { "main".to_owned() } else { s(v, "branch") };
            if !is_ref_chars(&b) || b.chars().count() > 100 || b.contains("..") {
                return Err(KitError::field("Use letters, digits, \"-\", \"_\" or \".\" (for example main).", "branch"));
            }
            plan(vec![Step::new(av!["init", "-q", "-b", &b])], format!("This folder becomes a git repo with the first idea \"{b}\"."))
        }), false),
        act(
            "setup.name-save",
            "Give a save a name",
            Safe,
            W,
            &[fld!("name", K::NewTag, "The name", true), COMMIT, fld!("note", K::Text, "A note (optional)", false)],
            Some(|f: &Facts| first!(f; no_repo, need_save)),
            Some(|v, f| {
                let note = s(v, "note").trim().to_owned();
                let a = if note.is_empty() {
                    av!["tag", EOO, s(v, "name"), s(v, "commit")]
                } else {
                    av!["tag", "-a", "-m", &note, EOO, s(v, "name"), s(v, "commit")]
                };
                plan(vec![Step::new(a)], format!("{} gets the name \"{}\".", save_name(f, &s(v, "commit")), s(v, "name")))
            }),
            true,
        ),
        act("setup.unname-save", "Remove the name of a save", Safe, W, &[fld!("tag", K::Tag, "The name", true)], Some(|f: &Facts| first!(f; no_repo, |f: &Facts| f.tags.is_empty().then(|| "This repo has no tag.".to_owned()))), Some(|v, _| {
            plan(vec![Step::new(av!["tag", "-d", EOO, s(v, "tag")])], format!("The name \"{}\" goes away. The save stays.", s(v, "tag")))
        }), true),
    ]
}

/// `[A-Za-z0-9][A-Za-z0-9._/-]*`, up to 200 characters: a name that git reads as a branch.
fn is_ref_chars(name: &str) -> bool {
    let mut chars = name.chars();
    chars.next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.len() <= 200
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '-'))
}

fn bisect_step(id: &'static str, title: &'static str, sub: &'static str) -> Action {
    // The plan needs the words of the step: one function for each of the four.
    let plan_fn: PlanFn = match sub {
        "good" => |_, _| plan(vec![Step::new(av!["bisect", "good"])], "Git marks this save as good and shows the next save to test.".to_owned()),
        "bad" => |_, _| plan(vec![Step::new(av!["bisect", "bad"])], "Git marks this save as bad and shows the next save to test.".to_owned()),
        "skip" => |_, _| plan(vec![Step::new(av!["bisect", "skip"])], "Git shows another save to test.".to_owned()),
        _ => |_, _| plan(vec![Step::new(av!["bisect", "reset"])], "Git ends the search, and you go back to where you were.".to_owned()),
    };
    act(id, title, Safe, W, &[], Some(|f: &Facts| (f.operation != Some("bisect")).then(|| "No search runs now.".to_owned())), Some(plan_fn), false).whole()
}

pub static CATALOG: LazyLock<Vec<Action>> = LazyLock::new(build);

pub fn action_by_id(id: &str) -> Option<&'static Action> {
    CATALOG.iter().find(|a| a.id == id)
}

impl Action {
    pub fn risk_of(&self, v: &Values) -> Risk {
        if self.force_is_history { if flag(v, "force") { History } else { Safe } } else { self.risk }
    }
}

/// The problem of a value of a field, or None when it is good.
pub fn check_value(field: &Field, value: Option<&Value>, facts: &Facts) -> Option<String> {
    let empty = match value {
        None => true,
        Some(Value::Str(t)) => t.is_empty(),
        Some(Value::List(l)) => l.is_empty(),
        Some(Value::Bool(_)) => false,
    };
    if empty {
        return field.required.then(|| format!("{}: give a value.", field.label));
    }
    let value = value?;
    if field.kind == K::Bool {
        return (!matches!(value, Value::Bool(_))).then(|| "Give yes or no.".to_owned());
    }
    if field.kind == K::Files {
        let Value::List(l) = value else { return Some("Choose files.".to_owned()) };
        if l.len() > 1000 {
            return Some("Choose 1000 files at most.".to_owned());
        }
        return (!l.iter().all(|p| is_repo_path(p))).then(|| "A path is not a path of this repo.".to_owned());
    }
    let Value::Str(v) = value else { return Some("Give a text.".to_owned()) };
    let v = v.as_str();
    match field.kind {
        K::Message => {
            if v.trim().is_empty() && field.required {
                Some(format!("{}: write a few words.", field.label))
            } else if v.chars().count() > 20_000 {
                Some("The text is too long.".to_owned())
            } else {
                None
            }
        }
        K::Text | K::Pattern => (has_control(v) || v.chars().count() > 200).then(|| "Use one short line.".to_owned()),
        K::Branch => (!facts.branches.iter().any(|b| b.name == v)).then(|| "Choose a branch of this repo.".to_owned()),
        K::AnyBranch => (!(facts.branches.iter().any(|b| b.name == v) || facts.remote_branches.iter().any(|b| b == v))).then(|| "Choose a branch of this repo.".to_owned()),
        K::NewBranch => {
            if !is_ref_name(v) {
                Some("Use letters, digits, \"-\", \"_\", \".\" or \"/\", with no space (for example new-login).".to_owned())
            } else if facts.branches.iter().any(|b| b.name == v) {
                Some("A branch has this name now.".to_owned())
            } else {
                None
            }
        }
        K::Commit => (!is_rev(v)).then(|| "Choose a save (a commit) from the list.".to_owned()),
        K::File => (!is_repo_path(v)).then(|| "Give a path in this repo.".to_owned()),
        K::Remote => (!facts.remotes.iter().any(|r| r.0 == v)).then(|| "Choose a remote of this repo.".to_owned()),
        K::NewRemote => {
            if !is_remote_name(v) {
                Some("Use letters, digits, \"-\", \"_\" or \".\" (for example origin).".to_owned())
            } else if facts.remotes.iter().any(|r| r.0 == v) {
                Some("A remote has this name now.".to_owned())
            } else {
                None
            }
        }
        K::Url => (!is_remote_url(v)).then(|| "Give an address such as https://github.com/you/project.git or git@github.com:you/project.git.".to_owned()),
        K::Tag => (!facts.tags.iter().any(|t| t == v)).then(|| "Choose a tag of this repo.".to_owned()),
        K::NewTag => {
            if !is_ref_name(v) {
                Some("Use letters, digits, \"-\", \"_\" or \".\" (for example v1.2.0).".to_owned())
            } else if facts.tags.iter().any(|t| t == v) {
                Some("A tag has this name now.".to_owned())
            } else {
                None
            }
        }
        K::Stash => (!(is_stash_ref(v) && facts.stashes.iter().any(|s| s.0 == v))).then(|| "Choose a shelf entry from the list.".to_owned()),
        K::Choice => (!field.choices.contains(&v)).then(|| "Choose one of the options.".to_owned()),
        K::Name => (!is_person_name(v)).then(|| "Give a name with no \"<\" or \">\".".to_owned()),
        K::Email => (!is_email(v)).then(|| "Give an email address.".to_owned()),
        K::Bool | K::Files => None,
    }
}

/// The plan of an action for the values and the facts: it checks that the
/// action fits now and that the values are good.
pub fn plan_of(action: &Action, values: &Values, facts: &Facts) -> Result<Plan, KitError> {
    if let Some(why) = action.blocked.and_then(|b| b(facts)) {
        return Err(KitError::new(why));
    }
    let Some(make) = action.plan else { return Err(KitError::new("This action has a flow of its own.")) };
    for f in action.fields {
        if let Some(problem) = check_value(f, values.get(f.id), facts) {
            return Err(KitError::field(problem, f.id));
        }
    }
    let p = make(values, facts)?;
    for st in &p.steps {
        if st.args.iter().any(|a| a.contains('\0')) {
            return Err(KitError::new("A value has a null character."));
        }
    }
    Ok(p)
}

/// One line for each git command of a plan, as you would type it.
pub fn command_lines(p: &Plan) -> Vec<String> {
    p.steps
        .iter()
        .map(|s| {
            let shown: Vec<String> = s
                .args
                .iter()
                .map(|a| {
                    if !a.is_empty() && a.chars().all(|c| c.is_ascii_alphanumeric() || "_./:=@%+,^~{}-".contains(c)) {
                        a.clone()
                    } else {
                        format!("'{}'", a.replace('\'', "'\\''"))
                    }
                })
                .collect();
            let line = crate::runner::mask(&format!("git {}", shown.join(" ")));
            if s.input.is_some() { format!("{line}   (the note goes to git as input)") } else { line }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn facts() -> Facts {
        Facts {
            repo: true,
            branch: Some("main".into()),
            head: Some("a".repeat(40)),
            files: vec![
                FileFact { path: "a.txt".into(), state: FileState::Changed, staged: false },
                FileFact { path: "new.txt".into(), state: FileState::New, staged: false },
            ],
            branches: vec![
                BranchFact { name: "main".into(), current: true, merged: true },
                BranchFact { name: "feature".into(), current: false, merged: true },
            ],
            remotes: vec![("origin".into(), "/tmp/x".into())],
            tags: vec!["v1".into()],
            stashes: vec![("stash@{0}".into(), "wip".into())],
            recent: vec![CommitFact { hash: "a".repeat(40), short: "aaaaaaa".into(), subject: "First".into() }, CommitFact { hash: "b".repeat(40), short: "bbbbbbb".into(), subject: "Zero".into() }],
            ..Facts::default()
        }
    }

    fn vals(pairs: &[(&str, Value)]) -> Values {
        pairs.iter().map(|(k, v)| ((*k).to_owned(), v.clone())).collect()
    }

    fn st(t: &str) -> Value {
        Value::Str(t.to_owned())
    }

    #[test]
    fn every_action_has_a_unique_id_and_a_plan_or_a_flow() {
        let mut seen = std::collections::HashSet::new();
        for a in CATALOG.iter() {
            assert!(seen.insert(a.id), "{} twice", a.id);
            assert_eq!(a.plan.is_some(), a.special.is_none(), "{}", a.id);
        }
        assert!(CATALOG.len() >= 60, "{}", CATALOG.len());
        for id in ["share.check", "share.get", "share.send", "ideas.bring-in", "ideas.move-onto", "fix.finish", "fix.stop", "fix.skip", "undo.last-save"] {
            assert!(action_by_id(id).is_some(), "{id}");
        }
    }

    #[test]
    fn a_save_adds_only_the_paths_of_the_facts() {
        let p = plan_of(action_by_id("save.all").unwrap(), &vals(&[("message", st("Fix it"))]), &facts()).unwrap();
        assert_eq!(p.steps[0].args, vec!["add", "--all", "--", "a.txt", "new.txt"]);
        assert_eq!(p.steps[1].input.as_deref(), Some("Fix it"));
        assert!(p.explain.contains("2 changed files"));
        let lines = command_lines(&p);
        assert_eq!(lines[0], "git add --all -- a.txt new.txt");
    }

    #[test]
    fn values_are_checked_and_never_read_as_options() {
        let f = facts();
        let go = action_by_id("ideas.go").unwrap();
        for bad in ["--upload-pack=x", "-x", "nope"] {
            let e = plan_of(go, &vals(&[("branch", st(bad))]), &f).unwrap_err();
            assert_eq!(e.field.as_deref(), Some("branch"), "{bad}");
        }
        let p = plan_of(go, &vals(&[("branch", st("feature"))]), &f).unwrap();
        assert_eq!(p.steps[0].args, vec!["switch", "--end-of-options", "feature"]);
        let e = plan_of(action_by_id("save.all").unwrap(), &Values::new(), &f).unwrap_err();
        assert_eq!(e.field.as_deref(), Some("message"));
        let e = plan_of(action_by_id("share.add-place").unwrap(), &vals(&[("name", st("up")), ("url", st("ext::sh -c id"))]), &f).unwrap_err();
        assert_eq!(e.field.as_deref(), Some("url"));
        let e = plan_of(action_by_id("find.text").unwrap(), &vals(&[("pattern", st("a\nb"))]), &f).unwrap_err();
        assert_eq!(e.field.as_deref(), Some("pattern"));
    }

    #[test]
    fn blocked_when_it_does_not_fit() {
        let mut f = facts();
        f.repo = false;
        assert!(plan_of(action_by_id("look.changes").unwrap(), &Values::new(), &f).unwrap_err().message.contains("no git repo"));
        let mut f = facts();
        f.files.push(FileFact { path: "c.txt".into(), state: FileState::Conflict, staged: false });
        assert!(plan_of(action_by_id("ideas.bring-in").unwrap(), &vals(&[("branch", st("feature"))]), &f).unwrap_err().message.contains("conflicts"));
        let mut f = facts();
        f.detached = true;
        f.branch = None;
        assert!(plan_of(action_by_id("share.send").unwrap(), &vals(&[("remote", st("origin"))]), &f).is_err());
        assert!(plan_of(action_by_id("fix.finish").unwrap(), &Values::new(), &facts()).is_err());
    }

    #[test]
    fn remote_actions_need_the_shell_and_danger_is_marked() {
        for id in ["share.send", "share.get", "share.check", "share.replace", "share.tags", "share.delete-there"] {
            let a = action_by_id(id).unwrap();
            assert!(a.network && a.consents.contains(&Shell), "{id}");
        }
        assert_eq!(action_by_id("share.replace").unwrap().risk, Risk::Danger);
        assert_eq!(action_by_id("share.delete-there").unwrap().risk, Risk::Danger);
        assert!(!action_by_id("share.add-place").unwrap().network);
        let del = action_by_id("ideas.delete").unwrap();
        assert_eq!(del.risk_of(&vals(&[("force", Value::Bool(true))])), Risk::History);
        assert_eq!(del.risk_of(&Values::new()), Risk::Safe);
    }

    #[test]
    fn pull_and_push_plans() {
        let mut f = facts();
        f.upstream = Some("origin/main".into());
        let p = plan_of(action_by_id("share.get").unwrap(), &vals(&[("way", st("rebase")), ("autostash", Value::Bool(true))]), &f).unwrap();
        assert_eq!(p.steps[0].args, vec!["pull", "--rebase", "--autostash", "--no-edit"]);
        assert!(p.steps[0].network);
        let p = plan_of(action_by_id("share.send").unwrap(), &vals(&[("remote", st("origin"))]), &facts()).unwrap();
        assert_eq!(p.steps[0].args, vec!["push", "--set-upstream", "--end-of-options", "origin", "main"]);
    }
}
