//! The container calls, with a fake `docker` CLI on the search path. The CLI writes each call
//! that it gets into a log, so the tests see the exact list of arguments.

mod common;

use common::{Opts, Rig, docker_row};
use serde_json::{Value, json};

fn rows(v: &Value) -> Vec<&Value> {
    v["containers"].as_array().unwrap().iter().collect()
}

#[tokio::test]
async fn list_shows_the_engine_the_containers_and_the_images() {
    let rig = Rig::with_files(&[]);
    let (other_id, other_root) = rig.add_repo("shop", &[]);
    rig.set_ps(&[
        docker_row("aaa111", "orders-aws-1", "floci/floci:2.7.0", "running", Some(&rig.root), "aws"),
        docker_row("bbb222", "shop-db-1", "postgres:16", "exited", Some(&other_root), "db"),
        docker_row("ccc333", "loose", "nginx:1", "running", None, ""),
    ]);
    rig.set_images(&[json!({ "ID": "sha256:abc", "Repository": "floci/floci", "Tag": "2.7.0", "Size": "90MB", "CreatedSince": "2 days ago" })]);
    let v = rig.ok("containers.list", json!({})).await;
    assert_eq!(v["engine"], json!({ "kind": "docker", "version": "29.0.1", "message": null }));
    let c = rows(&v);
    assert_eq!(c.len(), 3);
    assert_eq!(c[0]["name"], "orders-aws-1");
    assert_eq!(c[0]["state"], "running");
    assert_eq!(c[0]["repoId"], rig.id());
    assert_eq!((c[0]["project"].clone(), c[0]["service"].clone()), (json!("shop"), json!("aws")));
    assert_eq!(c[0]["workingDir"], rig.root.to_string_lossy().as_ref());
    assert_eq!(c[1]["repoId"], other_id.as_str(), "a container is of the repo that holds its folder");
    assert_eq!(c[2]["repoId"], Value::Null);
    let mut keys: Vec<_> = c[0].as_object().unwrap().keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["createdAt", "id", "image", "name", "ports", "project", "repoId", "service", "state", "status", "workingDir"]);
    assert_eq!(v["images"][0], json!({ "id": "sha256:abc", "repository": "floci/floci", "tag": "2.7.0", "size": "90MB", "created": "2 days ago" }));
    // The CLI got fixed argument lists.
    let calls = rig.docker_calls();
    assert!(calls.contains(&"ps -a --no-trunc --format {{json .}}".to_owned()), "{calls:?}");
    assert!(calls.contains(&"version --format {{.Server.Version}}".to_owned()));
    assert!(calls.contains(&"images --format {{json .}}".to_owned()));
}

#[tokio::test]
async fn list_says_when_the_engine_is_missing_or_stopped() {
    let rig = Rig::new(Opts { docker: false, ..Default::default() });
    let v = rig.ok("containers.list", json!({})).await;
    assert_eq!(v, json!({ "engine": { "kind": null, "version": null, "message": "Docker and Podman are not on this computer." }, "containers": [], "images": [] }));
    let rig = Rig::with_files(&[]);
    rig.engine_down(true);
    let v = rig.ok("containers.list", json!({})).await;
    assert_eq!(v["engine"], json!({ "kind": "docker", "version": null, "message": "Docker does not run. Start it, then look again." }));
    assert_eq!(v["containers"], json!([]));
    assert_eq!(rig.err("containers.list", json!({ "all": true })).await.code, "E_INVALID");
}

#[tokio::test]
async fn inspect_hides_what_can_be_secret() {
    let rig = Rig::with_files(&[]);
    rig.set_inspect(
        "web",
        &json!([{
            "Id": "abc123def", "Name": "/web",
            "Config": { "Image": "x:1", "Env": ["DB_PASSWORD=hunter2", "PLAIN=hello", "REDIS_URL=redis://:pw123@cache:6379"], "Entrypoint": ["sh"], "Cmd": ["-c", "go"], "Labels": { "a": "b" } },
            "State": { "Status": "running", "StartedAt": "2026-12-16T10:00:00Z", "ExitCode": 0 },
            "Mounts": [{ "Source": "/a", "Destination": "/b", "Mode": "rw" }],
            "NetworkSettings": { "Ports": { "80/tcp": [{ "HostIp": "127.0.0.1", "HostPort": "8080" }] } },
            "HostConfig": { "RestartPolicy": { "Name": "unless-stopped" } }
        }]),
    );
    let v = rig.ok("containers.inspect", json!({ "id": "web" })).await;
    let text = v.to_string();
    assert!(!text.contains("hunter2") && !text.contains("pw123"), "{text}");
    assert_eq!(v["id"], "abc123def");
    assert_eq!(v["name"], "web");
    assert_eq!(v["command"], "sh -c go");
    assert_eq!(v["state"], json!({ "status": "running", "startedAt": "2026-12-16T10:00:00Z", "exitCode": 0 }));
    assert_eq!(v["mounts"][0], json!({ "source": "/a", "destination": "/b", "mode": "rw" }));
    assert_eq!(v["restart"], "unless-stopped");
    assert_eq!(v["env"][0], json!({ "name": "DB_PASSWORD", "value": "••••••", "hidden": true }));
    assert_eq!(v["env"][1], json!({ "name": "PLAIN", "value": "hello", "hidden": false }));
    assert_eq!(v["env"][2]["value"], "redis://:••••@cache:6379");
    assert_eq!(rig.docker_calls().last().unwrap(), "inspect --type container web");
    assert_eq!(rig.err("containers.inspect", json!({ "id": "missing" })).await.code, "E_NOT_FOUND");
}

#[tokio::test]
async fn ids_are_checked_before_the_cli_runs() {
    let rig = Rig::with_files(&[]);
    for bad in ["", "-v", "--all", "a b", "a;rm -rf /", "$(id)", "../x", &"x".repeat(129)] {
        assert_eq!(rig.err("containers.inspect", json!({ "id": bad })).await.code, "E_INVALID", "{bad}");
        assert_eq!(rig.err("containers.logs", json!({ "id": bad })).await.code, "E_INVALID", "{bad}");
        assert_eq!(rig.err("containers.action", json!({ "id": bad, "action": "stop" })).await.code, "E_INVALID", "{bad}");
    }
    assert!(rig.docker_calls().is_empty(), "no bad id reached the CLI: {:?}", rig.docker_calls());
    assert_eq!(rig.err("containers.action", json!({ "id": "web", "action": "kill" })).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.action", json!({ "id": "web", "action": "stop", "repoId": "bad" })).await.code, "E_INVALID");
}

#[tokio::test]
async fn logs_come_without_colors() {
    let rig = Rig::with_files(&[]);
    let v = rig.ok("containers.logs", json!({ "id": "web" })).await;
    let text = v["text"].as_str().unwrap();
    assert!(text.contains("hello from the container") && text.contains("red error") && !text.contains('\u{1b}'), "{text:?}");
    let until = v["until"].as_str().unwrap();
    assert!(until.ends_with('Z') && until.len() == 24, "{until}");
    let call = rig.docker_calls().into_iter().find(|c| c.starts_with("logs")).unwrap();
    assert_eq!(call, format!("logs --timestamps --tail 300 --until {until} web"));
    rig.ok("containers.logs", json!({ "id": "web", "tail": 5000, "since": "2026-12-16T10:00:00Z" })).await;
    let call = rig.docker_calls().into_iter().rfind(|c| c.starts_with("logs")).unwrap();
    assert!(call.starts_with("logs --timestamps --tail 5000 --since 2026-12-16T10:00:00Z --until "), "{call}");
    for bad in [json!({ "tail": 0 }), json!({ "tail": 5001 }), json!({ "since": "yesterday" }), json!({ "since": "2026-12-16 10:00:00" }), json!({ "since": "2026-12-16T10:00:00+01:00" }), json!({ "extra": 1 })] {
        let mut args = json!({ "id": "web" });
        for (k, v) in bad.as_object().unwrap() {
            args[k] = v.clone();
        }
        assert_eq!(rig.err("containers.logs", args).await.code, "E_INVALID", "{bad}");
    }
}

#[tokio::test]
async fn an_action_on_a_loose_container_asks_first() {
    let rig = Rig::with_files(&[]);
    let mut events = rig.core.bus.subscribe();
    let v = rig.ok("containers.action", json!({ "id": "web", "action": "restart" })).await;
    assert_eq!(v, json!({ "output": "web" }));
    assert!(rig.docker_calls().contains(&"restart web".to_owned()));
    let frame = events.recv().await.unwrap();
    assert_eq!((frame.event.as_str(), frame.data.clone()), ("containers.changed", json!({ "id": "web", "action": "restart" })));
    rig.ok("containers.action", json!({ "id": "web", "action": "remove" })).await;
    assert!(rig.docker_calls().contains(&"rm web".to_owned()), "remove is rm");
    // The dialog says no: the CLI does not run.
    let rig = Rig::new(Opts { allow_dialogs: false, ..Default::default() });
    assert_eq!(rig.err("containers.action", json!({ "id": "web", "action": "stop" })).await.code, "E_CONFIRM_DENIED");
    assert!(!rig.docker_calls().iter().any(|c| c.starts_with("stop")));
    // A failure of the CLI is a conflict with its words.
    let rig = Rig::with_files(&[]);
    let e = rig.err("containers.action", json!({ "id": "broken", "action": "start" })).await;
    assert_eq!(e.code, "E_CONFLICT");
    assert!(e.message.contains("boom"));
}

#[tokio::test]
async fn an_action_on_a_container_of_a_repo_needs_the_consent_of_that_repo() {
    let rig = Rig::with_files(&[]);
    let (other_id, other_root) = rig.add_repo("shop", &[]);
    rig.set_ps(&[
        docker_row("aaa111bbb222", "orders-aws-1", "floci/floci:2.7.0", "running", Some(&rig.root), "aws"),
        docker_row("ddd444eee555", "shop-db-1", "postgres:16", "running", Some(&other_root), "db"),
        docker_row("ddd444fff666", "shop-db-2", "postgres:16", "running", Some(&other_root), "db2"),
    ]);
    // By name, by full id, and by a prefix: the CLI gets the full id.
    for by in ["orders-aws-1", "aaa111bbb222", "aaa1"] {
        rig.ok("containers.action", json!({ "id": by, "action": "stop", "repoId": rig.id() })).await;
        assert_eq!(rig.docker_calls().last().unwrap(), "stop aaa111bbb222", "{by}");
    }
    // A container of another repo, or of none, is not a part of this one.
    for id in ["shop-db-1", "ddd444eee555", "nothing-here"] {
        let e = rig.err("containers.action", json!({ "id": id, "action": "stop", "repoId": rig.id() })).await;
        assert_eq!((e.code, e.message.as_str()), ("E_DENIED", "This container is not a part of this repo."), "{id}");
    }
    // A prefix that two containers have names none of them.
    assert_eq!(rig.err("containers.action", json!({ "id": "ddd444", "action": "stop", "repoId": other_id })).await.code, "E_DENIED");
    // No consent, no action.
    rig.core.repos.set(&rig.repo_id, enigma_core::Scope::Shell, false).unwrap();
    let e = rig.err("containers.action", json!({ "id": "orders-aws-1", "action": "stop", "repoId": rig.id() })).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["consent"], "needed");
}

#[tokio::test]
async fn compose_lists_files_and_services_without_the_cli() {
    let rig = Rig::new(Opts {
        docker: false,
        files: &[
            ("compose.yml", "services:\n  db:\n    image: postgres:16\n  app:\n    build: .\n"),
            ("compose.local.yml", "services:\n  aws:\n    image: floci/floci:2.7.0\n"),
            ("deploy/docker-compose.prod.yaml", "services:\n  web:\n    image: x\n"),
            ("deploy/other.yml", "services:\n  no: {}\n"),
            ("node_modules/x/compose.yml", "services:\n  evil: {}\n"),
        ],
        ..Default::default()
    });
    let v = rig.ok("containers.compose", json!({ "repoId": rig.id() })).await;
    assert_eq!(v["engine"], Value::Null);
    let files: Vec<(String, Vec<String>)> = v["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (f["path"].as_str().unwrap().to_owned(), f["services"].as_array().unwrap().iter().map(|s| s.as_str().unwrap().to_owned()).collect()))
        .collect();
    assert_eq!(
        files,
        vec![
            ("compose.local.yml".to_owned(), vec!["aws".to_owned()]),
            ("compose.yml".to_owned(), vec!["db".to_owned(), "app".to_owned()]),
            ("deploy/docker-compose.prod.yaml".to_owned(), vec!["web".to_owned()]),
        ]
    );
    let rig = Rig::with_files(&[("compose.yml", "services: {}\n")]);
    assert_eq!(rig.ok("containers.compose", json!({ "repoId": rig.id() })).await["engine"], "docker");
    assert_eq!(rig.err("containers.compose", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
}

#[tokio::test]
async fn compose_run_starts_the_cli_in_a_task_terminal() {
    let rig = Rig::with_files(&[("compose.local.yml", "services:\n  aws:\n    image: floci/floci:2.7.0\n"), ("deploy/compose.yml", "services: {}\n")]);
    let opened = rig.ok("containers.compose.run", json!({ "repoId": rig.id(), "path": "compose.local.yml", "action": "up", "cols": 100, "rows": 30 })).await;
    assert_eq!(opened["terminal"]["kind"], "task");
    assert_eq!(opened["terminal"]["task"]["id"], "compose:compose.local.yml:up");
    assert_eq!(opened["terminal"]["task"]["name"], "compose up");
    let file = common::real(&rig.root).join("compose.local.yml");
    let want = format!("FAKE-COMPOSE compose -f {} --project-directory {} up -d", file.display(), common::real(&rig.root).display());
    let out = rig.wait_output(&opened, "up -d").await;
    assert!(out.replace("\r\n", "\n").replace('\n', "").contains(&want.replace('\n', "")), "{out:?} should hold {want:?}");
    // A service, and a file in a folder.
    let opened = rig.ok("containers.compose.run", json!({ "repoId": rig.id(), "path": "deploy/compose.yml", "action": "restart", "service": "web-1", "cols": 100, "rows": 30 })).await;
    assert_eq!(opened["terminal"]["task"]["id"], "compose:deploy/compose.yml:restart:web-1");
    assert_eq!(opened["terminal"]["task"]["name"], "compose restart web-1");
    let out = rig.wait_output(&opened, "web-1").await;
    assert!(out.contains("restart web-1"), "{out:?}");
}

#[tokio::test]
async fn compose_run_refuses_what_it_should() {
    let rig = Rig::with_files(&[("compose.yml", "services: {}\n"), ("notes.yml", "services: {}\n")]);
    let run = |extra: Value| {
        let mut base = json!({ "repoId": rig.id(), "path": "compose.yml", "action": "up", "cols": 80, "rows": 24 });
        for (k, v) in extra.as_object().unwrap() {
            base[k] = v.clone();
        }
        base
    };
    assert_eq!(rig.err("containers.compose.run", run(json!({ "repoId": "bad" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "path": "../x.yml" }))).await.code, "E_PATH");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "path": "/etc/passwd" }))).await.code, "E_PATH");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "path": "" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "path": "notes.yml" }))).await.code, "E_NOT_FOUND", "not a compose file name");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "path": "missing.yml" }))).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "action": "exec" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "service": "-v" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "service": "a b" }))).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "cols": 1 }))).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.run", run(json!({ "extra": 1 }))).await.code, "E_INVALID");
    rig.core.repos.set(&rig.repo_id, enigma_core::Scope::Shell, false).unwrap();
    let e = rig.err("containers.compose.run", run(json!({}))).await;
    assert_eq!((e.code, e.details.unwrap()["scope"].clone()), ("E_DENIED", json!("shell")));
    // No CLI on the computer.
    let rig = Rig::new(Opts { docker: false, files: &[("compose.yml", "services: {}\n")], ..Default::default() });
    assert_eq!(rig.err("containers.compose.run", json!({ "repoId": rig.id(), "path": "compose.yml", "action": "up", "cols": 80, "rows": 24 })).await.code, "E_UNAVAILABLE");
}

#[tokio::test]
async fn compose_ps_has_only_the_containers_of_that_repo() {
    let rig = Rig::with_files(&[("compose.local.yml", "services:\n  aws:\n    image: floci/floci:2.7.0\n")]);
    let (other_id, other_root) = rig.add_repo("shop", &[]);
    let nested = rig.root.join("deploy/api");
    std::fs::create_dir_all(&nested).unwrap();
    rig.set_ps(&[
        docker_row("aaa111", "orders-aws-1", "floci/floci:2.7.0", "running", Some(&rig.root), "aws"),
        docker_row("aaa222", "orders-api-1", "x:1", "exited", Some(&nested), "api"),
        docker_row("bbb333", "shop-db-1", "postgres:16", "running", Some(&other_root), "db"),
        docker_row("ccc444", "loose", "nginx:1", "running", None, ""),
        // A folder that only has a similar name is not inside the repo.
        docker_row("ddd555", "sibling", "x:1", "running", Some(&rig.root.with_file_name("orders-service-2")), "s"),
    ]);
    let v = rig.ok("containers.compose.ps", json!({ "repoId": rig.id() })).await;
    assert_eq!(v["engine"]["kind"], "docker");
    let names: Vec<_> = rows(&v).iter().map(|c| c["name"].as_str().unwrap().to_owned()).collect();
    assert_eq!(names, vec!["orders-aws-1", "orders-api-1"]);
    let first = rows(&v)[0].clone();
    assert_eq!(first["image"], "floci/floci:2.7.0");
    assert_eq!((first["state"].clone(), first["service"].clone(), first["project"].clone()), (json!("running"), json!("aws"), json!("shop")));
    assert_eq!(first["status"], "Up 2 minutes (healthy)");
    assert_eq!(first["ports"], "127.0.0.1:4566->4566/tcp");
    let other = rig.ok("containers.compose.ps", json!({ "repoId": other_id })).await;
    assert_eq!(rows(&other).iter().map(|c| c["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["shop-db-1"]);
    // It needs only read access: a project with no consent may ask.
    let rig = Rig::new(Opts { shell: false, ..Default::default() });
    assert_eq!(rig.ok("containers.compose.ps", json!({ "repoId": rig.id() })).await["containers"], json!([]));
    // The engine is stopped, or missing.
    rig.engine_down(true);
    let v = rig.ok("containers.compose.ps", json!({ "repoId": rig.id() })).await;
    assert_eq!((v["containers"].clone(), v["engine"]["message"].clone()), (json!([]), json!("Docker does not run. Start it, then look again.")));
    assert_eq!(rig.err("containers.compose.ps", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("containers.compose.ps", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
}

fn vault_mask() -> enigma_run::MaskSource {
    use std::sync::Arc;
    Arc::new(|| {
        let mask: enigma_run::MaskFn = Arc::new(|t: &str| t.replace("vaultvalue", "••••"));
        Box::pin(async move { mask })
    })
}

#[tokio::test]
async fn the_secrets_of_the_vault_are_masked_in_logs_and_facts() {
    let rig = Rig::new(Opts { mask: Some(vault_mask()), ..Default::default() });
    let v = rig.ok("containers.logs", json!({ "id": "web" })).await;
    let text = v["text"].as_str().unwrap();
    assert!(text.contains("with ••••") && !text.contains("vaultvalue"), "{text}");
    rig.set_inspect(
        "web",
        &json!([{ "Id": "abc", "Name": "/web", "Config": { "Image": "x", "Env": ["PLAIN=vaultvalue"], "Cmd": ["echo", "vaultvalue"], "Labels": {} }, "State": {} }]),
    );
    let v = rig.ok("containers.inspect", json!({ "id": "web" })).await;
    assert_eq!(v["env"][0]["value"], "••••");
    assert_eq!(v["command"], "echo ••••");
    // With no vault the text stays as it is.
    let rig = Rig::with_files(&[]);
    assert!(rig.ok("containers.logs", json!({ "id": "web" })).await["text"].as_str().unwrap().contains("vaultvalue"));
}

#[tokio::test]
async fn when_moss_quits_the_programs_of_a_call_end() {
    let rig = Rig::with_files(&[]);
    let slow = {
        let engine = rig.engine.clone();
        let conn = rig.conn.clone();
        tokio::spawn(async move { engine.call(&conn, "containers.logs", json!({ "id": "slow" })).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(500)).await;
    let started = std::time::Instant::now();
    rig.core.shutdown(std::time::Duration::from_secs(5)).await;
    let e = slow.await.unwrap().unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(started.elapsed() < std::time::Duration::from_secs(10), "the slow program was stopped, not waited for");
    assert_eq!(rig.err("containers.logs", json!({ "id": "web" })).await.code, "E_UNAVAILABLE", "nothing starts after the stop");
}
