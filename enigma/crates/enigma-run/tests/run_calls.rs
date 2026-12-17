//! `run.tasks`, `run.start` and `run.ports` with real files, real shells and real processes.

mod common;

use common::{Opts, Rig};
use serde_json::{Value, json};

fn task<'a>(tasks: &'a Value, id: &str) -> &'a Value {
    tasks["tasks"].as_array().unwrap().iter().find(|t| t["id"] == id).unwrap_or_else(|| panic!("no task {id}"))
}

#[tokio::test]
async fn tasks_have_the_shape_of_rumi() {
    let rig = Rig::with_files(&[
        ("package.json", r#"{"scripts":{"build":"tsc","dev":"vite"}}"#),
        ("yarn.lock", ""),
        ("Makefile", "## Build it\nbuild:\n\techo\n"),
        ("Procfile", "web: node server.js\n"),
        ("go.mod", "module x\ngo 1.22\n"),
        ("pom.xml", "<project/>"),
        ("mvnw*", "#!/bin/sh\n"),
        ("scripts/run-local.sh", "echo"),
        ("scripts/deploy.sh", "echo"),
    ]);
    let tasks = rig.ok("run.tasks", json!({ "repoId": rig.id() })).await;
    let t = task(&tasks, "npm::build");
    assert_eq!(t, &json!({ "id": "npm::build", "source": "npm", "name": "build", "cwd": "", "command": "yarn run build", "detail": "tsc" }));
    assert_eq!(task(&tasks, "make::build")["detail"], "Build it");
    assert_eq!(task(&tasks, "procfile::web")["command"], "node server.js");
    assert_eq!(task(&tasks, "go::test")["command"], "go test ./...");
    assert_eq!(task(&tasks, "maven::build")["command"], "./mvnw -q -DskipTests package");
    assert_eq!(task(&tasks, "maven::test")["command"], "./mvnw test");
    assert_eq!(task(&tasks, "launch::run-local")["command"], "sh scripts/run-local.sh");
    assert_eq!(task(&tasks, "launch::deploy")["command"], "sh scripts/deploy.sh --target local");
    for t in tasks["tasks"].as_array().unwrap() {
        let mut keys: Vec<_> = t.as_object().unwrap().keys().cloned().collect();
        keys.sort();
        assert_eq!(keys, ["command", "cwd", "detail", "id", "name", "source"]);
    }
}

#[tokio::test]
async fn tasks_refuse_bad_arguments() {
    let rig = Rig::with_files(&[]);
    assert_eq!(rig.err("run.tasks", json!({ "repoId": "nope" })).await.code, "E_INVALID");
    assert_eq!(rig.err("run.tasks", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("run.tasks", json!({ "repoId": rig.id(), "command": "rm -rf /" })).await.code, "E_INVALID");
    assert_eq!(rig.err("run.tasks", json!({})).await.code, "E_INVALID");
    // Reading the tasks needs no consent.
    let no_shell = Rig::new(Opts { shell: false, ..Default::default() });
    assert!(no_shell.ok("run.tasks", json!({ "repoId": no_shell.id() })).await["tasks"].as_array().unwrap().is_empty());
}

#[tokio::test]
async fn a_task_runs_in_a_task_terminal() {
    let rig = Rig::with_files(&[("Procfile", "web: echo moss-ran-this-task\nother: echo not-this\n")]);
    let opened = rig.ok("run.start", json!({ "repoId": rig.id(), "taskId": "procfile::web", "cols": 100, "rows": 30 })).await;
    let term = &opened["terminal"];
    assert_eq!(term["kind"], "task");
    assert_eq!(term["repoId"], rig.id());
    assert_eq!(term["task"]["id"], "procfile::web");
    assert_eq!(term["task"]["name"], "web");
    // The command runs in the login shell of the user: `-l -c <command>`, as in Rumi.
    let shown = term["task"]["command"].as_str().unwrap();
    assert!(shown.ends_with(" -l -c 'echo moss-ran-this-task'"), "{shown}");
    assert!(shown.starts_with('/') && !shown.contains("moss-ran-this-task'  "), "{shown}");
    assert!(opened["seq"].is_number() && opened["scrollback"].is_string());
    let out = rig.wait_output(&opened, "moss-ran-this-task").await;
    assert!(out.contains("moss-ran-this-task") && !out.contains("not-this"), "{out:?}");
}

#[tokio::test]
async fn a_task_of_a_folder_runs_in_that_folder() {
    let rig = Rig::with_files(&[("backend/pom.xml", "<project/>"), ("backend/mvnw*", "#!/bin/sh\necho \"in $(pwd) with $*\"\n")]);
    let tasks = rig.ok("run.tasks", json!({ "repoId": rig.id() })).await;
    assert_eq!(task(&tasks, "maven:backend:build")["cwd"], "backend");
    let opened = rig.ok("run.start", json!({ "repoId": rig.id(), "taskId": "maven:backend:build", "cols": 120, "rows": 30 })).await;
    let out = rig.wait_output(&opened, "skipTests").await;
    let backend = common::real(&rig.root.join("backend"));
    assert!(out.contains(&format!("in {} with -q -DskipTests package", backend.display())), "{out:?}");
}

#[tokio::test]
async fn a_task_needs_the_consent_shell() {
    let rig = Rig::new(Opts { files: &[("Procfile", "web: echo hi\n")], shell: false, ..Default::default() });
    let e = rig.err("run.start", json!({ "repoId": rig.id(), "taskId": "procfile::web", "cols": 80, "rows": 24 })).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap(), json!({ "consent": "needed", "scope": "shell", "repoId": rig.id() }));
    // The consent ends: the call is refused again.
    let rig = Rig::with_files(&[("Procfile", "web: echo hi\n")]);
    rig.core.repos.set(rig.id(), enigma_core::Scope::Shell, false).unwrap();
    assert_eq!(rig.err("run.start", json!({ "repoId": rig.id(), "taskId": "procfile::web", "cols": 80, "rows": 24 })).await.code, "E_DENIED");
}

#[tokio::test]
async fn a_task_refuses_bad_ids_and_sizes() {
    let rig = Rig::with_files(&[("Procfile", "web: echo hi\n")]);
    let start = |extra: Value| {
        let mut base = json!({ "repoId": rig.id(), "taskId": "procfile::web", "cols": 80, "rows": 24 });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    };
    assert_eq!(rig.err("run.start", start(json!({ "repoId": "x" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("run.start", start(json!({ "repoId": "r_zzzzzzzzzz" }))).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("run.start", start(json!({ "taskId": "" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("run.start", start(json!({ "taskId": "x".repeat(401) }))).await.code, "E_INVALID");
    assert_eq!(rig.err("run.start", start(json!({ "taskId": "procfile::missing" }))).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("run.start", start(json!({ "cols": 1 }))).await.code, "E_INVALID");
    assert_eq!(rig.err("run.start", start(json!({ "rows": 0 }))).await.code, "E_INVALID");
    assert_eq!(rig.err("run.start", start(json!({ "cols": 501 }))).await.code, "E_INVALID");
    // A command from the page is not a field of the call.
    assert_eq!(rig.err("run.start", start(json!({ "command": "rm -rf /" }))).await.code, "E_INVALID");
    // A task id cannot name a folder that leaves the project.
    assert_eq!(rig.err("run.start", start(json!({ "taskId": "npm:../x:build" }))).await.code, "E_NOT_FOUND");
    // truecolor is a field of Rumi.
    let opened = rig.ok("run.start", start(json!({ "truecolor": false }))).await;
    assert_eq!(opened["terminal"]["task"]["id"], "procfile::web");
}

#[tokio::test]
async fn a_task_that_was_removed_is_not_run() {
    let rig = Rig::with_files(&[("Procfile", "web: echo hi\n")]);
    std::fs::remove_file(rig.root.join("Procfile")).unwrap();
    assert_eq!(rig.err("run.start", json!({ "repoId": rig.id(), "taskId": "procfile::web", "cols": 80, "rows": 24 })).await.code, "E_NOT_FOUND");
}

fn perl_exists() -> bool {
    std::path::Path::new("/usr/bin/perl").exists()
}

#[tokio::test]
async fn ports_of_a_running_task() {
    if !perl_exists() {
        return;
    }
    let listener = r#"web: perl -MIO::Socket::INET -e '$s=IO::Socket::INET->new(Listen=>1,LocalAddr=>"127.0.0.1",LocalPort=>0,ReuseAddr=>1) or die; print "LISTENING=",$s->sockport,"=END\n"; sleep 60'
"#;
    let rig = Rig::with_files(&[("Procfile", listener)]);
    assert_eq!(rig.ok("run.ports", json!({})).await, json!({ "ports": [] }));
    let opened = rig.ok("run.start", json!({ "repoId": rig.id(), "taskId": "procfile::web", "cols": 120, "rows": 30 })).await;
    let out = rig.wait_output(&opened, "=END").await;
    let port: u64 = out.split("LISTENING=").nth(1).and_then(|s| s.split("=END").next()).and_then(|p| p.trim().parse().ok()).unwrap_or_else(|| panic!("no port in {out:?}"));
    let term_id = opened["terminal"]["id"].as_str().unwrap();
    let ports = rig.ok("run.ports", json!({ "repoId": rig.id() })).await;
    let found = ports["ports"].as_array().unwrap().iter().find(|p| p["port"] == port).unwrap_or_else(|| panic!("port {port} not in {ports}"));
    assert_eq!(found["termId"], term_id);
    assert_eq!(found["repoId"], rig.id());
    assert_eq!(found["address"], "127.0.0.1");
    assert!(found["pid"].as_u64().unwrap() > 1);
    // Another project has no such port.
    let (other, _) = rig.add_repo("other", &[]);
    assert_eq!(rig.ok("run.ports", json!({ "repoId": other })).await, json!({ "ports": [] }));
    // The terminal closes: its port is gone.
    rig.ok("term.close", json!({ "repoId": rig.id(), "id": term_id })).await;
    let mut gone = false;
    for _ in 0..40 {
        let p = rig.ok("run.ports", json!({})).await;
        if !p["ports"].as_array().unwrap().iter().any(|p| p["port"] == port) {
            gone = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    }
    assert!(gone, "the port stayed after the terminal closed");
}

#[tokio::test]
async fn ports_refuse_a_bad_id() {
    let rig = Rig::with_files(&[]);
    assert_eq!(rig.err("run.ports", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("run.ports", json!({ "port": 1 })).await.code, "E_INVALID");
}

#[tokio::test]
async fn ports_of_the_terminals_that_the_host_names() {
    if !perl_exists() {
        return;
    }
    // A program that listens, started outside any terminal of this module (a shell of the engine would be one).
    let mut child = std::process::Command::new("/usr/bin/perl")
        .args(["-MIO::Socket::INET", "-e", "$s=IO::Socket::INET->new(Listen=>1,LocalAddr=>'127.0.0.1',LocalPort=>0,ReuseAddr=>1) or die; print $s->sockport,\"\\n\"; $|=1; sleep 60"])
        .stdout(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let mut line = String::new();
    std::io::BufRead::read_line(&mut std::io::BufReader::new(child.stdout.take().unwrap()), &mut line).unwrap();
    let port: u64 = line.trim().parse().unwrap();
    let pid = child.id();
    let shell_id = std::sync::Arc::new(std::sync::Mutex::new(String::new()));
    let terminals: enigma_run::TermList = {
        let shell_id = shell_id.clone();
        std::sync::Arc::new(move |repo: Option<String>| {
            let repo_id = shell_id.lock().unwrap().clone();
            let all = json!({ "terminals": [
                { "id": "t_shell", "repoId": repo_id, "pid": pid, "state": "running" },
                { "id": "t_done", "repoId": repo_id, "pid": pid, "state": "exited" },
            ] });
            let _ = repo;
            Box::pin(async move { all })
        })
    };
    let rig = Rig::new(Opts { terminals: Some(terminals), ..Default::default() });
    *shell_id.lock().unwrap() = rig.id().to_owned();
    let ports = rig.ok("run.ports", json!({})).await;
    let found: Vec<&Value> = ports["ports"].as_array().unwrap().iter().filter(|p| p["port"] == port).collect();
    assert_eq!(found.len(), 1, "{ports}");
    assert_eq!((found[0]["termId"].clone(), found[0]["pid"].clone()), (json!("t_shell"), json!(pid)), "only the running terminal counts");
    let (other, _) = rig.add_repo("other", &[]);
    assert_eq!(rig.ok("run.ports", json!({ "repoId": other })).await, json!({ "ports": [] }), "the project filter holds even when the host ignores it");
    child.kill().unwrap();
    child.wait().unwrap();
}
