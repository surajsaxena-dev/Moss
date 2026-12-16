//! Terminals for Enigma: shells and tasks of a project in pseudo terminals.
//!
//! The calls are those of Rumi (`term.open`, `term.attach`, `term.detach`, `term.input`,
//! `term.resize`, `term.ack`, `term.close`, `term.list`), with the same arguments and results.
//!
//! The protocol of the screens:
//! - `term.open` and `term.attach` give `{ terminal, scrollback, seq }`. The scrollback is the
//!   last part of the output (about 1 000 000 characters) as text; `seq` is the number of its last chunk.
//! - `term.data` is `{ id, seq, data }`: a chunk of output as text, with the next number. A screen
//!   drops a chunk with a number up to the `seq` of its attach. `term.stopped` is `{ id, exitCode }`.
//!   Both go only to the connections that show the terminal (`Bus::publish_to`).
//! - Flow control: the screen counts the characters (UTF-16 units) that it showed, and tells
//!   Enigma with `term.ack`. When more than 2 000 000 characters are not confirmed, the shell is
//!   paused (it blocks on its output) until fewer than 500 000 are not.
//! - `term.opened`, `term.exit`, `term.closed`, `term.updated` and `term.command` go to all connections.
//!   `term.command` is made from the marks of the shell integration (OSC 133 and 633 E).
//!
//! Rules:
//! - A terminal needs the consent "shell" of its project. It stops when the consent ends, or when the
//!   project leaves the list. Its shell and the programs in it get SIGHUP, and SIGKILL after 3 seconds.
//! - A shell starts with a clean environment (see `env`), as a login shell, in the folder of the project.
//! - A connection that ends leaves its terminals running; the next connection attaches again.
//! - When `Terms` is dropped (the engine ends), every shell is stopped.

mod env;
mod marks;
mod pty;
mod term;

use enigma_core::{Core, Ctx, EngineError, Registry};
use env::ShellChoice;
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;
use term::{Kind, MAX_INPUT_CHARS, check_repo_id, check_size, check_term_id, u16_len};

pub use term::{MAX_PER_REPO, MAX_RUNNING, SCROLLBACK_CHARS, TaskSpec, Terms};

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct OpenArgs {
    repo_id: String,
    cols: i64,
    rows: i64,
    #[serde(default)]
    cwd: Option<String>,
    #[serde(default)]
    shell: Option<ShellChoice>,
    #[serde(default)]
    truecolor: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct TermArgs {
    repo_id: String,
    id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct InputArgs {
    repo_id: String,
    id: String,
    data: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ResizeArgs {
    repo_id: String,
    id: String,
    cols: i64,
    rows: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct AckArgs {
    repo_id: String,
    id: String,
    chars: i64,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ListArgs {
    #[serde(default)]
    repo_id: Option<String>,
}

/// Register the calls of this module. Gives the terminals back: `Terms::open_task` opens a task
/// terminal for another module, and `Terms::shutdown` stops every shell at once.
pub fn register(r: &mut Registry, core: &Arc<Core>) -> Arc<Terms> {
    let terms = Terms::new();

    // The shells of a project stop when it loses its consent, or leaves the list.
    let t = terms.clone();
    core.on_repo_closed(move |repo_id, scope| match scope {
        None => {
            t.kill_repo(repo_id, "the repo is not mounted now");
        }
        Some(enigma_core::Scope::Shell) => {
            t.kill_repo(repo_id, "consent");
        }
        Some(enigma_core::Scope::Write) => {}
    });
    // A connection that ends shows no terminal any more. The shells go on.
    let t = terms.clone();
    core.on_disconnect(move |conn| t.disconnected(conn));

    let t = terms.clone();
    r.add("term.open", move |ctx: Ctx, a: OpenArgs| {
        let t = t.clone();
        async move {
            let kind = Kind::Shell {
                choice: a.shell.unwrap_or(ShellChoice::Default),
                cwd: a.cwd,
                // False when the screen draws with no WebGL: its renderer shows only the 256 colors.
                truecolor: a.truecolor != Some(false),
            };
            t.open(&ctx, &a.repo_id, (a.cols, a.rows), kind).await
        }
    });

    let t = terms.clone();
    r.add("term.attach", move |ctx: Ctx, a: TermArgs| {
        let t = t.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            check_term_id(&a.id)?;
            ctx.core.require(&a.repo_id, enigma_core::Scope::Shell)?;
            t.attach(ctx.conn.id, &a.id, &a.repo_id)
        }
    });

    let t = terms.clone();
    r.add("term.detach", move |ctx: Ctx, a: TermArgs| {
        let t = t.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            check_term_id(&a.id)?;
            Ok(json!({ "detached": t.detach(ctx.conn.id, &a.id, &a.repo_id)? }))
        }
    });

    let t = terms.clone();
    r.add("term.input", move |ctx: Ctx, a: InputArgs| {
        let t = t.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            check_term_id(&a.id)?;
            let chars = u16_len(&a.data);
            if chars == 0 || chars > MAX_INPUT_CHARS {
                return Err(EngineError::invalid("The input of a terminal has 1 to 65536 characters."));
            }
            ctx.core.require(&a.repo_id, enigma_core::Scope::Shell)?;
            t.input(&a.id, &a.repo_id, &a.data)?;
            Ok(json!({ "ok": true }))
        }
    });

    let t = terms.clone();
    r.add("term.resize", move |_ctx: Ctx, a: ResizeArgs| {
        let t = t.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            check_term_id(&a.id)?;
            let (cols, rows) = check_size(a.cols, a.rows)?;
            t.resize(&a.id, &a.repo_id, cols, rows)?;
            Ok(json!({ "ok": true }))
        }
    });

    let t = terms.clone();
    r.add("term.ack", move |ctx: Ctx, a: AckArgs| {
        let t = t.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            check_term_id(&a.id)?;
            let chars = usize::try_from(a.chars)
                .ok()
                .filter(|c| (1..=64 * 1024 * 1024).contains(c))
                .ok_or_else(|| EngineError::invalid("An ack has 1 to 67108864 characters."))?;
            t.ack(ctx.conn.id, &a.id, &a.repo_id, chars)?;
            Ok(json!({ "ok": true }))
        }
    });

    let t = terms.clone();
    r.add("term.close", move |_ctx: Ctx, a: TermArgs| {
        let t = t.clone();
        async move {
            check_repo_id(&a.repo_id)?;
            check_term_id(&a.id)?;
            Ok(json!({ "closed": t.close(&a.id, &a.repo_id)? }))
        }
    });

    let t = terms.clone();
    r.add("term.list", move |_ctx: Ctx, a: ListArgs| {
        let t = t.clone();
        async move {
            let repo_id = a.repo_id.as_deref().map(check_repo_id).transpose()?;
            Ok::<Value, EngineError>(t.list(repo_id))
        }
    });

    terms
}
