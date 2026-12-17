//! The terminals of Enigma, for the sign-in and the install of an assistant. The agreed API of
//! `enigma-term` is `Terms::open_task`; a small trait stands before it so a test can use a double.

use enigma_core::{Ctx, Result};
use enigma_term::TaskSpec;
use serde_json::Value;
use std::future::Future;
use std::pin::Pin;

pub trait TaskTerms: Send + Sync {
    /// Open a terminal that runs one program of a project. One task id is one live terminal: a
    /// second call attaches to it and never starts another. Gives what `term.open` gives.
    fn open_task<'a>(
        &'a self,
        ctx: &'a Ctx,
        repo_id: &'a str,
        task: TaskSpec,
        cols: u16,
        rows: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>>;
}

impl TaskTerms for enigma_term::Terms {
    fn open_task<'a>(
        &'a self,
        ctx: &'a Ctx,
        repo_id: &'a str,
        task: TaskSpec,
        cols: u16,
        rows: u16,
    ) -> Pin<Box<dyn Future<Output = Result<Value>> + Send + 'a>> {
        Box::pin(self.open_task(ctx, repo_id, task, cols, rows))
    }
}
