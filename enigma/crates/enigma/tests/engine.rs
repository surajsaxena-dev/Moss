//! The whole engine starts with every module: no call is registered twice (that panics), and
//! each module's calls are there. The vault is in memory, so the Keychain is never touched.

use enigma::store::MemoryKey;
use enigma::{CoreOptions, FixedHost, MemoryVault, Modules};
use std::sync::Arc;

#[tokio::test]
async fn every_module_is_in_the_engine() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("home")).unwrap();
    let engine = enigma::build_with(
        CoreOptions {
            data_dir: dir.path().join("data"),
            home: dir.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(false)),
        },
        Modules { vault: Some(Arc::new(MemoryVault::new())), ..Default::default() },
        |_, _| {},
    )
    .unwrap();
    for call in [
        "repo.open", "bus.subscribe", "app.ready",
        "fs.read", "fs.search", "drafts.put", "world.get",
        "git.status", "gitx.run", "repo.create", "dev.guard",
        "term.open", "lsp.request", "lsp.install",
        "debug.start", "dev.tests.run", "debug.profile",
        "jupyter.start", "jupyter.variables",
        "net.send", "net.script", "secret.add", "vscode.start",
        "gauge.code", "dev.env", "dev.impact", "dev.java", "security.scan",
        "assist.providers", "assist.session.start", "assist.send", "proof.run", "relay.places", "pulse.assist",
        "run.tasks", "run.start", "run.ports", "containers.list", "containers.compose.run", "containers.compose.ps",
        "launch.plan", "cloud.detect", "cloud.files", "cloud.status", "ship.files",
    ] {
        assert!(engine.has(call), "{call} is not in the engine");
    }
    engine.core().shutdown(std::time::Duration::from_secs(5)).await;
}

/// The commit guard knows the vault: a commit with the value of a secret stops, also in a line that
/// no rule of shapes finds, and in its URL form. Both guards stop it: the sheet's `dev.guard`, and
/// `git.commit`, which checks again.
#[tokio::test]
async fn the_commit_guard_stops_a_value_of_the_vault() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::create_dir_all(dir.path().join("home")).unwrap();
    let repo = dir.path().join("shop");
    std::fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let out = std::process::Command::new("git")
            .args(["-c", "user.name=Test", "-c", "user.email=test@example.com"])
            .args(args)
            .current_dir(&repo)
            .env("HOME", dir.path().join("home"))
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    };
    git(&["init", "-q", "-b", "main"]);
    let vault = Arc::new(MemoryVault::new());
    enigma::Vault::set(&*vault, "shop.key", b"q7 plain/vault value").unwrap();
    let engine = enigma::build_with(
        CoreOptions {
            data_dir: dir.path().join("data"),
            home: dir.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(false)),
        },
        Modules { vault: Some(vault), ..Default::default() },
        |_, _| {},
    )
    .unwrap();
    let (opened, _) = enigma::sys::open_folder(engine.core(), &repo).unwrap();
    engine.core().repos.set(&opened.id, enigma::Scope::Write, true).unwrap();
    let conn = enigma::Conn::new();

    // As typed, and as a URL writes it: neither line looks like a secret by its shape.
    for (n, line) in ["const region = 'q7 plain/vault value';", "fetch('/x?r=q7%20plain%2Fvault%20value')"].iter().enumerate() {
        let name = format!("a{n}.js");
        std::fs::write(repo.join(&name), format!("{line}\n")).unwrap();
        git(&["add", &name]);
        let out = engine.call(&conn, "dev.guard", serde_json::json!({ "repoId": opened.id })).await.unwrap();
        let report = &out["report"];
        assert_eq!(report["ok"], false, "{line}: {out}");
        let text = report.to_string();
        assert!(text.contains("A secret from your vault is on line 1."), "{text}");
        assert!(!text.contains("plain/vault") && !text.contains("plain%2Fvault"), "{text}");
        let refused = engine
            .call(&conn, "git.commit", serde_json::json!({ "repoId": opened.id, "message": "Add the region" }))
            .await
            .unwrap_err();
        assert_eq!(refused.details.as_ref().map(|d| d["guard"].clone()), Some(serde_json::json!("blocked")), "{refused:?}");
        git(&["rm", "-q", "--cached", &name]);
    }
    engine.core().shutdown(std::time::Duration::from_secs(5)).await;
}
