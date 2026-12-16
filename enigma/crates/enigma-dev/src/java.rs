//! `dev.java`: the Java model of a project (the build: Gradle, Maven or none; the modules; the main
//! classes; the test classes; the tasks). A port of `devJava` of Rumi's `services/dev.ts`, of
//! `devtools/java.ts`, of the worker task `java.projects` and of `wrapperReady` of `services/debug.ts`.
//!
//! The model reads files only. It runs nothing: no Gradle, no Maven, no wrapper, no build, no `java`.
//! Reading needs no consent. The call gives the screens the id, the label and the main class of each
//! task, never an argument list.
//!
//! The debug module uses the same model: `java_projects` (the projects of a folder), `java_tasks` (the
//! tasks with the argument lists that run them), `compile_command`, `classpath_command`,
//! `parse_classpath`, `default_classpath`, `plain_compile_argv`, `GRADLE_CLASSPATH_INIT` and
//! `wrapper_ready`.

mod buildfiles;
mod model;
mod project;
mod scan;
mod tasks;
mod xml;

#[cfg(test)]
mod tests;

pub use buildfiles::{PomFacts, catalog_plugins, gradle_includes, gradle_main_class, gradle_plugins, gradle_release, pom_facts, strip_build_comments};
pub use model::{JavaBuild, JavaMain, JavaModule, JavaProject, JavaTask, JavaTestClass, SPRING_BOOT_GRADLE, SPRING_BOOT_MAVEN};
pub use project::{BuildRoot, build_roots, java_projects_from};
pub use scan::{JavaFacts, Method, blank_java, scan_java};
pub use tasks::{
    Classpaths, CompileScope, GRADLE_CLASSPATH_INIT, classpath_command, compile_command, default_classpath, java_tasks, parse_classpath,
    plain_compile_argv, wrapper_ready,
};

use enigma_core::{Core, Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// The most files that the walk lists for the model (Rumi: 30,000 by default, 60,000 at most).
const MAX_PATHS: usize = 30_000;
/// The time limit of the call (Rumi: 90 s).
const LIMIT: Duration = Duration::from_secs(90);

/// The Java projects of a folder: the walk over its files, then the model. It blocks: call it from a
/// blocking thread.
pub fn java_projects(root: &Path) -> Vec<JavaProject> {
    java_projects_until(root, None)
}

/// Like `java_projects`, and a read that has not ended at `deadline` goes on with the files that it has
/// read already: the files after the deadline count as unreadable.
pub fn java_projects_until(root: &Path, deadline: Option<Instant>) -> Vec<JavaProject> {
    let files = crate::util::walk(root, MAX_PATHS);
    let sizes: HashMap<&str, u64> = files.iter().map(|f| (f.path.as_str(), f.size)).collect();
    let read = |path: &str| -> Option<String> {
        if deadline.is_some_and(|d| Instant::now() >= d) {
            return None;
        }
        // A file that the walk did not list is not read.
        let size = *sizes.get(path)?;
        if size > project::MAX_FILE as u64 {
            return None;
        }
        crate::util::read_text(root, path, project::MAX_FILE as u64)
    };
    let paths: Vec<&str> = files.iter().map(|f| f.path.as_str()).collect();
    java_projects_from(&read, &paths)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Args {
    repo_id: String,
}

/// The project as the screens get it: all its fields and the tasks (id, label and main class only).
fn out(project: &JavaProject) -> Result<Value> {
    let mut value = serde_json::to_value(project).map_err(|e| EngineError::internal(e.to_string()))?;
    let tasks: Vec<Value> = java_tasks(project)
        .iter()
        .map(|t| {
            let mut task = json!({ "id": t.id, "label": t.label });
            if let (Some(class), Some(map)) = (&t.main_class, task.as_object_mut()) {
                map.insert("mainClass".to_owned(), json!(class));
            }
            task
        })
        .collect();
    if let Some(map) = value.as_object_mut() {
        map.insert("tasks".to_owned(), Value::Array(tasks));
    }
    Ok(value)
}

/// Register the calls of this module.
pub fn register(r: &mut Registry, _core: &Arc<Core>) {
    r.add("dev.java", |ctx: Ctx, a: Args| async move {
        let repo = crate::util::repo_of(&ctx.core, &a.repo_id)?;
        let root = repo.root;
        let deadline = Instant::now() + LIMIT.saturating_sub(Duration::from_secs(5));
        let work = tokio::task::spawn_blocking(move || java_projects_until(&root, Some(deadline)));
        let projects = match tokio::time::timeout(LIMIT, work).await {
            Ok(Ok(projects)) => projects,
            Ok(Err(_)) => return Err(EngineError::internal("The Java model stopped. Moss logged it.")),
            Err(_) => return Err(EngineError::timeout("The Java model took too long.")),
        };
        let projects: Result<Vec<Value>> = projects.iter().map(out).collect();
        Ok(json!({ "projects": projects? }))
    });
}
