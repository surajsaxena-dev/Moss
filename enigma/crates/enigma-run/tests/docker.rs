//! The local AWS cloud, started from the files that Moss proposes, on the real Docker of this Mac.
//!
//! It runs only with `ENIGMA_RUN_DOCKER=1`, when Docker runs and port 4566 is free. It starts the
//! container of `floci/floci` with `containers.compose.run`, checks that port 4566 answers, and
//! stops it again. Whatever happens, the container is removed at the end.

mod common;

use common::{Opts, Rig};
use serde_json::{Value, json};
use std::path::PathBuf;
use std::process::Command;
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

fn enabled() -> bool {
    if std::env::var("ENIGMA_RUN_DOCKER").ok().as_deref() != Some("1") {
        eprintln!("skipped: set ENIGMA_RUN_DOCKER=1 to start the local AWS cloud on your Docker");
        return false;
    }
    let docker_runs = Command::new("docker").args(["version", "--format", "{{.Server.Version}}"]).output().is_ok_and(|o| o.status.success());
    if !docker_runs {
        eprintln!("skipped: Docker does not run");
        return false;
    }
    if std::net::TcpListener::bind("127.0.0.1:4566").is_err() {
        eprintln!("skipped: port 4566 is in use");
        return false;
    }
    true
}

/// Removes the containers of the test, also when the test fails.
struct Cleanup {
    compose: PathBuf,
    project: String,
}

impl Drop for Cleanup {
    fn drop(&mut self) {
        let _ = Command::new("docker")
            .args(["compose", "-p", &self.project, "-f"])
            .arg(&self.compose)
            .args(["down", "--remove-orphans", "--timeout", "3"])
            .output();
    }
}

async fn get(port: u16, path: &str) -> Option<String> {
    let mut s = tokio::time::timeout(Duration::from_secs(2), tokio::net::TcpStream::connect(("127.0.0.1", port))).await.ok()?.ok()?;
    s.write_all(format!("GET {path} HTTP/1.0\r\nHost: localhost\r\n\r\n").as_bytes()).await.ok()?;
    let mut out = Vec::new();
    tokio::time::timeout(Duration::from_secs(5), s.read_to_end(&mut out)).await.ok()?.ok()?;
    Some(String::from_utf8_lossy(&out).into_owned())
}

async fn wait_stopped(rig: &Rig, opened: &Value) -> i64 {
    let id = opened["terminal"]["id"].as_str().unwrap().to_owned();
    let mut rx = rig.rx.lock().await;
    let end = Instant::now() + Duration::from_secs(180);
    loop {
        let left = end.saturating_duration_since(Instant::now());
        match tokio::time::timeout(left, rx.recv()).await {
            Ok(Ok(f)) if f.event == "term.stopped" && f.data["id"] == id.as_str() => return f.data["exitCode"].as_i64().unwrap_or(-1),
            Ok(_) => {}
            Err(_) => panic!("the terminal did not end"),
        }
    }
}

#[tokio::test]
async fn the_local_aws_cloud_starts_from_the_proposed_files() {
    if !enabled() {
        return;
    }
    let rig = Rig::new(Opts {
        name: "moss-run-docker-test",
        real_docker: true,
        files: &[("pom.xml", "<project/>"), ("src/A.java", "import software.amazon.awssdk.services.s3.S3Client;\nclass A {}\n")],
        ..Default::default()
    });
    // The code uses AWS: the files are for AWS.
    let detected = rig.ok("cloud.detect", json!({ "repoId": rig.id() })).await;
    assert_eq!(detected["providers"][0]["provider"], "aws");
    let files = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await;
    // The screens save the files with fs.write. Here the test writes them as they are.
    for f in files["files"].as_array().unwrap() {
        let path = rig.root.join(f["path"].as_str().unwrap());
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, f["text"].as_str().unwrap()).unwrap();
    }
    let _cleanup = Cleanup { compose: rig.root.join("compose.local.yml"), project: "moss-run-docker-test".to_owned() };

    let status = rig.ok("cloud.status", json!({ "repoId": rig.id() })).await;
    assert_eq!(status["providers"][0]["running"], false, "nothing runs yet");

    let up = rig.ok("containers.compose.run", json!({ "repoId": rig.id(), "path": "compose.local.yml", "action": "up", "cols": 120, "rows": 30 })).await;
    let code = wait_stopped(&rig, &up).await;
    assert_eq!(code, 0, "compose up failed: {}", rig.wait_output(&up, "").await);

    // Port 4566 answers.
    let mut body = None;
    for _ in 0..60 {
        if let Some(b) = get(4566, "/_floci/health").await.filter(|b| b.contains("200")) {
            body = Some(b);
            break;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    let body = body.expect("port 4566 did not answer");
    assert!(body.contains("\"status\":\"UP\"") && body.contains("\"cloud\":\"aws\""), "{body}");
    let console = get(4566, "/_floci/ui").await.unwrap();
    assert!(console.starts_with("HTTP/1.") && console.contains("200"), "the console answers");

    // The engine shows it, and only on this Mac's loopback.
    let status = rig.ok("cloud.status", json!({ "repoId": rig.id() })).await;
    let aws = &status["providers"][0];
    assert_eq!((aws["running"].clone(), aws["image"].clone()), (json!(true), json!("floci/floci:2.7.0")), "{status}");
    let ps = rig.ok("containers.compose.ps", json!({ "repoId": rig.id() })).await;
    let c = ps["containers"].as_array().unwrap().iter().find(|c| c["service"] == "aws").expect("the aws container");
    assert!(c["ports"].as_str().unwrap().contains("127.0.0.1:4566->4566"), "{c}");

    // Stop it.
    let down = rig.ok("containers.compose.run", json!({ "repoId": rig.id(), "path": "compose.local.yml", "action": "down", "cols": 120, "rows": 30 })).await;
    assert_eq!(wait_stopped(&rig, &down).await, 0);
    assert!(get(4566, "/_floci/health").await.is_none(), "port 4566 is closed again");
    let status = rig.ok("cloud.status", json!({ "repoId": rig.id() })).await;
    assert_eq!(status["providers"][0]["running"], false);
}
