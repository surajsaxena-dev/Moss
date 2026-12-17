//! A clone, its progress and its stop, and the stop of work that needs the
//! consent "shell". The remote is a bare repo in a temporary folder. A slow
//! remote is a remote whose upload-pack waits (a hook of the global config of
//! the temporary home), so a stop has something to stop.

mod common;
use common::*;
use enigma_core::bus::EventFrame;
use enigma_core::Scope;
use serde_json::{Value, json};
use std::path::PathBuf;
use std::time::Duration;

/// A bare repo with one commit, and its `file://` address.
fn source(fx: &Fx, name: &str) -> (PathBuf, String) {
    let work = fx.project(&format!("{name}-work"));
    let bare = fx.dir.path().join(format!("{name}.git"));
    git(fx.dir.path(), &fx.home, &["clone", "-q", "--bare", work.root.to_str().unwrap(), bare.to_str().unwrap()]);
    let url = format!("file://{}", bare.display());
    (bare, url)
}

fn slow(fx: &Fx) {
    std::fs::write(fx.home.join(".gitconfig"), "[uploadpack]\n\tpackObjectsHook = sleep 30 &&\n").unwrap();
}

async fn wait_for(rx: &mut tokio::sync::broadcast::Receiver<EventFrame>, event: &str, phase: &str) -> EventFrame {
    let found = tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match rx.recv().await {
                Ok(e) if e.event == event && e.data["phase"] == phase => return e,
                Ok(_) => {}
                Err(e) => panic!("the bus ended: {e}"),
            }
        }
    })
    .await;
    found.unwrap_or_else(|_| panic!("no {event} with the phase {phase}"))
}

#[tokio::test]
async fn a_clone_copies_the_project_and_opens_it() {
    let fx = Fx::new(true);
    let (_, url) = source(&fx, "origin");
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let mut events = fx.core.bus.subscribe();
    let r = fx
        .ok("gitx.clone", json!({ "url": url, "parent": parent.to_str().unwrap(), "name": "copy", "progressId": "clone-1" }))
        .await;
    assert_eq!(r["repo"]["name"], "copy");
    let root = PathBuf::from(r["repo"]["root"].as_str().unwrap());
    assert_eq!(std::fs::read_to_string(root.join("README.md")).unwrap(), "hello\n");
    assert!(fx.core.repos.get(r["repo"]["id"].as_str().unwrap()).is_ok());
    assert!(r["output"].is_string());
    // The remote of the copy is "origin".
    let remote = git(&root, &fx.home, &["remote", "get-url", "origin"]);
    assert_eq!(remote.trim(), url);
    let all = Fx::events(&mut events);
    let steps: Vec<&EventFrame> = all.iter().filter(|e| e.event == "clone.progress").collect();
    assert_eq!(steps.first().unwrap().data["phase"], "start");
    assert_eq!(steps.last().unwrap().data["phase"], "done");
    assert_eq!(steps.last().unwrap().data["percent"], 100);
    assert!(steps.iter().all(|e| e.data["progressId"] == "clone-1" && e.to.as_deref() == Some(&[fx.conn.id][..])));
    assert!(all.iter().any(|e| e.event == "repo.mounted"));
    // A clone with no progressId sends no progress.
    let before = Fx::events(&mut events).len();
    assert_eq!(before, 0);
    fx.ok("gitx.clone", json!({ "url": url, "parent": parent.to_str().unwrap(), "name": "copy2" })).await;
    assert!(Fx::events(&mut events).iter().all(|e| e.event != "clone.progress"));
}

#[tokio::test]
async fn a_clone_refuses_bad_addresses_and_bad_folders() {
    let fx = Fx::new(true);
    let (bare, url) = source(&fx, "origin");
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let p = parent.to_str().unwrap();
    let marker = fx.dir.path().join("ext-ran");
    for bad in [
        format!("ext::sh -c 'touch {}'", marker.display()),
        "-oProxyCommand=touch x".to_owned(),
        "https://host/\u{202e}repo".to_owned(),
        "https://host/repo\u{200b}.git".to_owned(),
        "https://host/a b".to_owned(),
        "relative/path".to_owned(),
        "fd::17".to_owned(),
    ] {
        assert_eq!(fx.code("gitx.clone", json!({ "url": bad, "parent": p, "name": "x" })).await, "E_INVALID", "{bad:?}");
    }
    assert!(!marker.exists());
    assert!(!parent.join("x").exists());
    let c = |parent: &str, name: &str| json!({ "url": url, "parent": parent, "name": name });
    assert_eq!(fx.code("gitx.clone", c(p, "../escape")).await, "E_INVALID");
    assert_eq!(fx.code("gitx.clone", c(p, "-x")).await, "E_INVALID");
    assert_eq!(fx.code("gitx.clone", c("relative", "x")).await, "E_PATH");
    assert_eq!(fx.code("gitx.clone", c("/does/not/exist/at/all", "x")).await, "E_NOT_FOUND");
    assert_eq!(fx.code("gitx.clone", c("/", "x")).await, "E_PATH");
    std::fs::create_dir(parent.join("taken")).unwrap();
    assert_eq!(fx.code("gitx.clone", c(p, "taken")).await, "E_CONFLICT");
    // A hidden folder of your home, the data of Moss, and the inside of an open project.
    let hidden = fx.home.join(".cache");
    std::fs::create_dir(&hidden).unwrap();
    assert_eq!(fx.code("gitx.clone", c(hidden.to_str().unwrap(), "x")).await, "E_PATH");
    assert_eq!(fx.code("gitx.clone", c(fx.core.data_dir.to_str().unwrap(), "x")).await, "E_PATH");
    let proj = fx.project("open");
    assert_eq!(fx.code("gitx.clone", c(proj.root.to_str().unwrap(), "inside")).await, "E_CONFLICT");
    assert_eq!(fx.code("gitx.clone", json!({ "url": url, "parent": p, "name": "x", "progressId": "Bad Id" })).await, "E_INVALID");
    assert_eq!(fx.code("gitx.clone", json!({ "url": url, "parent": p, "name": "x", "profileId": "gp_abcd" })).await, "E_INVALID");
    // An address that does not work gives the words of git, and no folder stays.
    let missing = format!("file://{}/nothing.git", bare.parent().unwrap().display());
    let e = fx.err("gitx.clone", json!({ "url": missing, "parent": p, "name": "lost" })).await;
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(e.details.unwrap()["output"].as_str().unwrap().contains("nothing.git"));
    assert!(!parent.join("lost").exists());
}

#[tokio::test]
async fn a_clone_needs_your_yes_in_the_dialog() {
    let fx = Fx::new(false);
    let (_, url) = source(&fx, "origin");
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let mut events = fx.core.bus.subscribe();
    let code = fx.code("gitx.clone", json!({ "url": url, "parent": parent.to_str().unwrap(), "name": "copy", "progressId": "c1" })).await;
    assert_eq!(code, "E_CONFIRM_DENIED");
    assert!(!parent.join("copy").exists());
    // Before the yes, no progress is sent: the screen waits for the dialog.
    assert!(Fx::events(&mut events).iter().all(|e| e.event != "clone.progress"));
}

#[tokio::test]
async fn a_clone_can_be_stopped_and_its_folder_goes() {
    let fx = Fx::new(true);
    let (_, url) = source(&fx, "origin");
    slow(&fx);
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let mut events = fx.core.bus.subscribe();
    let (engine, conn) = (fx.engine.clone(), fx.conn.clone());
    let args = json!({ "url": url, "parent": parent.to_str().unwrap(), "name": "copy", "progressId": "slow-1" });
    let clone = tokio::spawn(async move { engine.call(&conn, "gitx.clone", args).await });
    wait_for(&mut events, "clone.progress", "start").await;
    // A second clone with the same progressId is refused.
    assert_eq!(fx.code("gitx.clone", json!({ "url": url, "parent": parent.to_str().unwrap(), "name": "other", "progressId": "slow-1" })).await, "E_CONFLICT");
    // A stop of a clone that does not run says so.
    assert_eq!(fx.ok("clone.stop", json!({ "progressId": "nothing" })).await, json!({ "stopped": false }));
    assert_eq!(fx.code("clone.stop", json!({ "progressId": "Bad Id" })).await, "E_INVALID");
    tokio::time::sleep(Duration::from_millis(600)).await;
    let started = std::time::Instant::now();
    assert_eq!(fx.ok("clone.stop", json!({ "progressId": "slow-1" })).await, json!({ "stopped": true }));
    assert!(started.elapsed() < Duration::from_secs(15), "the stop was slow: {:?}", started.elapsed());
    let e = clone.await.unwrap().unwrap_err();
    assert_eq!(e.code, "E_CANCELLED");
    assert!(!parent.join("copy").exists(), "the unfinished folder is still there");
    let last = Fx::events(&mut events).into_iter().rfind(|e| e.event == "clone.progress").unwrap();
    assert_eq!(last.data["phase"], "stopped");
    assert!(fx.core.repos.list().iter().all(|r| r.name != "copy"));
}

#[tokio::test]
async fn a_clone_of_another_connection_cannot_be_stopped_by_you() {
    let fx = Fx::new(true);
    let (_, url) = source(&fx, "origin");
    slow(&fx);
    let parent = fx.dir.path().join("projects");
    std::fs::create_dir(&parent).unwrap();
    let mut events = fx.core.bus.subscribe();
    let (engine, conn) = (fx.engine.clone(), fx.conn.clone());
    let args = json!({ "url": url, "parent": parent.to_str().unwrap(), "name": "copy", "progressId": "mine" });
    let clone = tokio::spawn(async move { engine.call(&conn, "gitx.clone", args).await });
    wait_for(&mut events, "clone.progress", "start").await;
    let other = enigma_core::Conn::new();
    let r = fx.engine.call(&other, "clone.stop", json!({ "progressId": "mine" })).await.unwrap();
    assert_eq!(r, json!({ "stopped": false }));
    // The end of the connection of the clone stops it, as a screen that closes.
    tokio::time::sleep(Duration::from_millis(300)).await;
    fx.engine.disconnect(&fx.conn);
    let e = tokio::time::timeout(Duration::from_secs(20), clone).await.expect("the clone ended").unwrap().unwrap_err();
    assert_eq!(e.code, "E_CANCELLED");
    assert!(!parent.join("copy").exists());
}

#[tokio::test]
async fn work_that_needs_the_shell_stops_when_the_consent_goes() {
    let fx = Fx::new(true);
    let p = fx.project("shop");
    fx.allow(&p, Scope::Shell);
    let remote = fx.remote("origin.git");
    fx.git(&p, &["remote", "add", "origin", remote.to_str().unwrap()]);
    fx.git(&p, &["push", "-q", "-u", "origin", "main"]);
    let other = fx.dir.path().join("other");
    git(fx.dir.path(), &fx.home, &["clone", "-q", remote.to_str().unwrap(), "other"]);
    std::fs::write(other.join("t.txt"), "t\n").unwrap();
    git(&other, &fx.home, &["add", "."]);
    git(&other, &fx.home, &["commit", "-q", "-m", "Theirs"]);
    git(&other, &fx.home, &["push", "-q", "origin", "main"]);
    slow(&fx);
    let (engine, conn, id) = (fx.engine.clone(), fx.conn.clone(), p.id.clone());
    let pull = tokio::spawn(async move { engine.call(&conn, "gitx.run", json!({ "repoId": id, "action": "share.check", "values": {} })).await });
    tokio::time::sleep(Duration::from_millis(1500)).await;
    // The repo loses the consent "shell": what runs with it stops.
    fx.core.repos.set(&p.id, Scope::Shell, false).unwrap();
    fx.core.repo_closed(&p.id, Some(Scope::Shell));
    let started = std::time::Instant::now();
    let e = tokio::time::timeout(Duration::from_secs(20), pull).await.expect("the fetch ended").unwrap().unwrap_err();
    assert_eq!(e.code, "E_CANCELLED");
    assert!(started.elapsed() < Duration::from_secs(15));
    let v: Value = fx.ok("git.status", json!({ "repoId": p.id })).await;
    assert_eq!(v["mode"], "safe");
}
