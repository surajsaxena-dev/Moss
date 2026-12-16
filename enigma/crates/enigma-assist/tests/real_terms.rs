//! The sign-in and the install through the real terminals of Enigma (`Terms::open_task`): one task id
//! is one live terminal, so a second click on "Sign in" never opens another.

use enigma_assist::{Options, Programs, register_with};
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, FixedHost, Registry, Scope};
use enigma_net::MemoryVault;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::sync::Arc;

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_second_click_attaches_to_the_same_terminal() {
    let dir = tempfile::tempdir().unwrap();
    let base = dir.path().canonicalize().unwrap();
    let project = base.join("project");
    std::fs::create_dir_all(&project).unwrap();
    // A program that stays for a while, as a sign-in that waits for the browser does.
    let bin = base.join("bin");
    std::fs::create_dir_all(&bin).unwrap();
    let program = bin.join("claude");
    std::fs::write(&program, "#!/bin/sh\necho 'open the link to sign in'\nsleep 20\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
    let core = Core::new(CoreOptions {
        data_dir: base.join("data"),
        home: base.join("userhome"),
        keys: Box::new(MemoryKey::random()),
        host: Arc::new(FixedHost::new(true)),
    })
    .unwrap();
    let mut r = Registry::new();
    enigma_core::sys::register(&mut r);
    let terms = enigma_term::register(&mut r, &core);
    let options = Options {
        vault: Arc::new(MemoryVault::new()),
        terms,
        programs: Some(Programs { home: base.join("userhome"), claude: Some(program.clone()), path_var: Some(String::new()), only_path: true, ..Programs::default() }),
    };
    register_with(&mut r, &core, options);
    let (repo, _) = core.repos.mount(&project).unwrap();
    let engine = Engine::new(core.clone(), r);
    let conn = Conn::new();
    let login = json!({ "provider": "claude", "repoId": repo.id, "cols": 80, "rows": 24 });
    // A terminal needs the consent "shell".
    let e = engine.call(&conn, "assist.auth.login", login.clone()).await.unwrap_err();
    assert_eq!(e.details.as_ref().unwrap()["scope"], "shell");
    core.repos.set(&repo.id, Scope::Shell, true).unwrap();
    let first = engine.call(&conn, "assist.auth.login", login.clone()).await.unwrap();
    let second = engine.call(&conn, "assist.auth.login", login.clone()).await.unwrap();
    assert_eq!(first["terminal"]["id"], second["terminal"]["id"], "one task id is one terminal");
    let list = engine.call(&conn, "term.list", json!({ "repoId": repo.id })).await.unwrap();
    assert_eq!(list["terminals"].as_array().map(Vec::len), Some(1), "{list}");
    assert_eq!(first["terminal"]["task"]["name"], "Sign in to Claude", "{first}");
    let _: &Value = &first;
    core.shutdown(std::time::Duration::from_secs(5)).await;
}
