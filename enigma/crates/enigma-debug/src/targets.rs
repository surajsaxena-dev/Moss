//! The programs of a repo that Moss can run with the debugger: entry files of Node and Python,
//! Go main packages and Java main classes. Nothing runs.

use crate::proc;
use crate::repofiles::{base_of, dir_of, list_files, read_small};
use serde::Serialize;
use serde_json::{Value, json};
use std::path::Path;

const MAX_FILE: u64 = 512 * 1024;

#[derive(Debug, Clone, Serialize)]
pub struct Target {
    pub language: &'static str,
    pub program: String,
    pub label: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project: Option<String>,
}

fn is_node_entry(path: &str) -> bool {
    let depth = path.split('/').count();
    if depth > 3 {
        return false;
    }
    let name = base_of(path);
    let Some((stem, ext)) = name.rsplit_once('.') else { return false };
    ["server", "index", "main", "app", "cli"].contains(&stem) && matches!(ext, "js" | "mjs" | "ts" | "mts")
}

fn is_python_skipped(path: &str) -> bool {
    path.split('/').rev().skip(1).any(|p| matches!(p, "test" | "tests" | ".venv" | "venv"))
}

/// A line `if __name__ == "__main__"` at the start of a line.
fn has_main_block(text: &str) -> bool {
    text.lines().any(|l| {
        let Some(rest) = l.strip_prefix("if") else { return false };
        if !rest.starts_with(char::is_whitespace) {
            return false;
        }
        let rest: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
        rest == "__name__==\"__main__\":" || rest == "__name__=='__main__':" || rest.starts_with("__name__==\"__main__\"") || rest.starts_with("__name__=='__main__'")
    })
}

fn is_go_main(text: &str) -> bool {
    text.lines().any(|l| l.strip_prefix("package").is_some_and(|r| r.starts_with(char::is_whitespace) && r.trim_start().strip_prefix("main").is_some_and(|t| !t.starts_with(|c: char| c.is_alphanumeric() || c == '_'))))
}

pub fn find_targets(root: &Path) -> Vec<Target> {
    let paths = list_files(root, 20_000);
    let read = |p: &str| read_small(root, p, MAX_FILE);
    let mut targets: Vec<Target> = Vec::new();
    let target = |language: &'static str, program: String, label: &str| Target { language, program, label: label.to_owned(), project: None };
    // Node: the main file of package.json, and server, index or main files near the root.
    if let Some(pkg) = read("package.json").and_then(|t| serde_json::from_str::<Value>(&t).ok())
        && let Some(main) = pkg.get("main").and_then(Value::as_str) {
            let main = main.strip_prefix("./").unwrap_or(main);
            if paths.iter().any(|p| p == main) {
                targets.push(target("node", main.to_owned(), "main of package.json"));
            }
        }
    for p in &paths {
        if targets.len() > 60 {
            break;
        }
        if is_node_entry(p) && !targets.iter().any(|t| &t.program == p) {
            targets.push(target("node", p.clone(), "an entry file"));
        }
    }
    // Python: files with a main block, at most 400 files read.
    let mut read_py = 0;
    for p in &paths {
        if !p.ends_with(".py") || read_py >= 400 || is_python_skipped(p) {
            continue;
        }
        read_py += 1;
        if read(p).is_some_and(|t| has_main_block(&t)) {
            targets.push(target("python", p.clone(), "a main block"));
        }
    }
    // Go: folders with a main package, at most 600 files read.
    let mut go_dirs: Vec<String> = Vec::new();
    let mut read_go = 0;
    for p in &paths {
        if !p.ends_with(".go") || p.ends_with("_test.go") || go_dirs.len() > 30 || read_go >= 600 {
            continue;
        }
        let dir = if p.contains('/') { dir_of(p).to_owned() } else { ".".to_owned() };
        if go_dirs.contains(&dir) {
            continue;
        }
        read_go += 1;
        if read(p).is_some_and(|t| is_go_main(&t)) {
            go_dirs.push(dir);
        }
    }
    for d in go_dirs {
        targets.push(target("go", d, "a main package"));
    }
    // Java: the main classes of the projects.
    let mut java: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for m in crate::javabuild::java_mains(root, &paths) {
        let n = java.entry(m.project.clone()).or_default();
        if *n >= 40 {
            continue;
        }
        *n += 1;
        targets.push(Target { language: "java", program: m.class_name, label: m.file, project: Some(m.project) });
    }
    targets.truncate(120);
    targets
}

/// The result of `debug.targets`.
pub fn targets_result(root: &Path, home: &Path) -> Value {
    let targets = find_targets(root);
    let dirs = proc::search_path(home);
    let has = |p: &str| proc::find_program(p, &dirs).is_some();
    let java = proc::find_jdk_program("java", &dirs).is_some();
    json!({
        "targets": targets,
        "tools": {
            "node": has("node"),
            "python": has("python3") || has("python"),
            "go": has("dlv") && has("go"),
            "java": java,
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_programs() {
        let d = tempfile::tempdir().unwrap();
        let w = |p: &str, t: &str| {
            let f = d.path().join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        };
        w("package.json", r#"{"main":"./lib/start.js"}"#);
        w("lib/start.js", "");
        w("server.js", "");
        w("deep/a/b/index.js", "");
        w("tools/run.py", "def f():\n  pass\nif __name__ == \"__main__\":\n  f()\n");
        w("tools/lib.py", "x = 1\n");
        w("tests/t.py", "if __name__ == '__main__':\n  pass\n");
        w("cmd/api/main.go", "package main\n\nfunc main() {}\n");
        w("pkg/util/u.go", "package util\n");
        let t = find_targets(d.path());
        let got: Vec<(&str, &str)> = t.iter().map(|t| (t.language, t.program.as_str())).collect();
        assert_eq!(got, vec![("node", "lib/start.js"), ("node", "server.js"), ("python", "tools/run.py"), ("go", "cmd/api")]);
        let r = targets_result(d.path(), Path::new("/Users/x"));
        assert!(r["tools"]["node"].is_boolean());
    }
}
