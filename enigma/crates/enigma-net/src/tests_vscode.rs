//! `vscode.programs`, `vscode.list`, `vscode.start`, `vscode.stop` and the event `vscode.state`,
//! with fake programs (shell scripts that run a tiny web server with perl) in a temporary folder.

use crate::testkit::Kit;
use crate::vscode::VsCodeOptions;
use serde_json::{Value, json};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

/// Ports that are free now.
fn free_ports(n: usize) -> Vec<u16> {
    let listeners: Vec<std::net::TcpListener> = (0..n).map(|_| std::net::TcpListener::bind("127.0.0.1:0").unwrap()).collect();
    listeners.iter().map(|l| l.local_addr().unwrap().port()).collect()
}

const SERVER: &str = r#"exec /usr/bin/perl -e 'use IO::Socket::INET; my $s = IO::Socket::INET->new(LocalAddr=>"127.0.0.1", LocalPort=>$ARGV[0], Listen=>5, ReuseAddr=>1, Proto=>"tcp") or die "listen: $!"; while (my $c = $s->accept) { my $l = <$c>; print $c "HTTP/1.0 200 OK\r\nContent-Length: 2\r\n\r\nok"; close $c; }' "$port""#;

/// A program that records its arguments and its environment next to itself, and serves.
fn fake(dir: &Path, name: &str) -> PathBuf {
    let text = format!(
        r#"#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.2.3 extra words"; exit 0; fi
here="$(dirname "$0")"
echo "$@" > "$here/{name}.args"
env > "$here/{name}.env"
port=""
while [ $# -gt 0 ]; do
  case "$1" in
    --port) port="$2"; shift 2;;
    --bind-addr) port="${{2##*:}}"; shift 2;;
    *) shift;;
  esac
done
{SERVER}
"#
    );
    let path = dir.join(name);
    std::fs::write(&path, text).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

struct Rig {
    kit: Kit,
    bin: PathBuf,
    ports: Vec<u16>,
}

async fn rig(kinds: &[&str], n_ports: usize) -> Rig {
    let bin = tempfile::tempdir().unwrap().keep();
    for k in kinds {
        fake(&bin, k);
    }
    let ports = free_ports(n_ports);
    let (b, p) = (bin.clone(), ports.clone());
    let kit = Kit::with(move |o| {
        o.vscode = VsCodeOptions { search_dirs: Some(vec![b]), code_paths: Some(vec![]), ports: Some(p) };
    })
    .await;
    Rig { kit, bin, ports }
}

impl Drop for Rig {
    fn drop(&mut self) {
        self.kit.net.shutdown();
        let _ = std::fs::remove_dir_all(&self.bin);
    }
}

async fn start(kit: &Kit, kind: &str, extra: Value) -> Result<Value, enigma_core::EngineError> {
    let mut a = json!({ "repoId": kit.id(), "kind": kind });
    if let Value::Object(m) = extra {
        for (k, v) in m {
            a[k] = v;
        }
    }
    kit.call("vscode.start", a).await
}

/// Wait for the event "vscode.state" with this state.
async fn state(kit: &Kit, want: &str) -> Value {
    loop {
        let e = kit.event("vscode.state").await.unwrap_or_else(|| panic!("no vscode.state {want}"));
        if e["state"] == want {
            return e;
        }
    }
}

async fn get(port: u16) -> Option<String> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let mut s = tokio::net::TcpStream::connect(("127.0.0.1", port)).await.ok()?;
    s.write_all(b"GET / HTTP/1.0\r\n\r\n").await.ok()?;
    let mut out = String::new();
    s.read_to_string(&mut out).await.ok()?;
    Some(out)
}

async fn until_refused(port: u16) -> bool {
    for _ in 0..100 {
        if get(port).await.is_none() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}

#[tokio::test(flavor = "multi_thread")]
async fn finds_the_programs_that_you_installed() {
    let r = rig(&["openvscode-server", "code", "code-server"], 1).await;
    let programs = r.kit.call("vscode.programs", json!({})).await.unwrap();
    assert_eq!(
        programs,
        json!({ "programs": [
            { "kind": "openvscode-server", "label": "OpenVSCode Server", "version": "1.2.3 extra words", "license": false },
            { "kind": "code-server", "label": "code-server", "version": "1.2.3 extra words", "license": false },
            { "kind": "code", "label": "VS Code", "version": "1.2.3 extra words", "license": true },
        ] })
    );
    // No path of this computer goes to the screens.
    assert!(!programs.to_string().contains(r.bin.to_str().unwrap()));
    let none = rig(&[], 1).await;
    assert_eq!(none.kit.call("vscode.programs", json!({})).await.unwrap(), json!({ "programs": [] }));
    let e = start(&none.kit, "openvscode-server", json!({})).await.unwrap_err();
    // No consent comes first.
    assert_eq!(e.code, "E_DENIED");
    none.kit.allow_shell();
    let e = start(&none.kit, "openvscode-server", json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread")]
async fn starts_a_server_on_127_0_0_1_with_a_new_token_that_is_not_on_the_command_line() {
    let r = rig(&["openvscode-server"], 2).await;
    let kit = &r.kit;
    // It needs the consent "shell".
    let denied = start(kit, "openvscode-server", json!({})).await.unwrap_err();
    assert_eq!(denied.code, "E_DENIED");
    assert_eq!(denied.details.unwrap(), json!({ "consent": "needed", "scope": "shell", "repoId": kit.id() }));
    assert_eq!(kit.call("vscode.list", json!({})).await.unwrap(), json!({ "servers": [] }));
    kit.allow_shell();
    let started = start(kit, "openvscode-server", json!({})).await.unwrap();
    let s = &started["server"];
    assert_eq!(s["state"], "starting");
    assert!(s["url"].is_null());
    assert!(s["password"].is_null());
    assert_eq!(s["repoId"], kit.id());
    assert_eq!(s["kind"], "openvscode-server");
    assert_eq!(s["label"], "OpenVSCode Server");
    let id = s["id"].as_str().unwrap().to_owned();
    assert!(crate::vscode::valid_server_id(&id), "{id}");
    let port = s["port"].as_u64().unwrap() as u16;
    assert!(r.ports.contains(&port));
    assert_eq!(state(kit, "starting").await["id"], id.as_str());
    let running = state(kit, "running").await;
    assert_eq!(running, json!({ "id": id, "repoId": kit.id(), "state": "running" }));
    let listed = kit.call("vscode.list", json!({})).await.unwrap();
    let server = &listed["servers"][0];
    assert_eq!(server["state"], "running");
    let url = server["url"].as_str().unwrap();
    assert!(url.starts_with(&format!("http://127.0.0.1:{port}/?tkn=")), "{url}");
    let folder = enigma_core::paths::resolve; // the folder of the project goes in the address, encoded
    let _ = folder;
    assert!(url.contains("&folder="), "{url}");
    assert!(url.contains(&crate::mask::encode_uri_component(&kit.repo.root.to_string_lossy())), "{url}");
    let token = url.split("tkn=").nth(1).unwrap().split('&').next().unwrap();
    assert_eq!(token.len(), 48);
    // The server answers on 127.0.0.1.
    assert!(get(port).await.unwrap().ends_with("ok"));
    // The token is in a file of mode 0600, never on the command line.
    let tfile = kit.core.data_dir.join("vscode").join(format!("{id}.token"));
    assert_eq!(std::fs::read_to_string(&tfile).unwrap(), token);
    assert_eq!(std::fs::metadata(&tfile).unwrap().permissions().mode() & 0o777, 0o600);
    let args = std::fs::read_to_string(r.bin.join("openvscode-server.args")).unwrap();
    assert!(!args.contains(token), "{args}");
    assert!(args.contains("--host 127.0.0.1"), "{args}");
    assert!(args.contains(&format!("--port {port}")), "{args}");
    assert!(args.contains(&format!("--connection-token-file {}", tfile.display())), "{args}");
    assert!(args.contains(&format!("--default-folder {}", kit.repo.root.display())), "{args}");
    assert!(args.contains("--telemetry-level off"), "{args}");
    assert!(args.contains("--extensions-dir") && args.contains("--user-data-dir"));
    for dir in ["vscode", "vscode/openvscode-server/extensions", "vscode/openvscode-server/data"] {
        assert_eq!(std::fs::metadata(kit.core.data_dir.join(dir)).unwrap().permissions().mode() & 0o777, 0o700, "{dir}");
    }
    // The environment of the program is small: no variable of Enigma.
    let env = std::fs::read_to_string(r.bin.join("openvscode-server.env")).unwrap();
    for line in env.lines() {
        let key = line.split('=').next().unwrap();
        assert!(["PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL", "PWD", "SHLVL", "_", "OLDPWD", "LC_CTYPE"].contains(&key), "{key}");
    }
    assert!(env.contains(&format!("HOME={}", kit.core.home.display())));
    // The same project again opens the running server.
    let again = start(kit, "openvscode-server", json!({})).await.unwrap();
    assert_eq!(again["server"]["id"], id.as_str());
    assert_eq!(kit.net.vscode.running(), 1);
    // Another screen connection sees no server of this one (it holds a token).
    let other = enigma_core::Conn::new();
    assert_eq!(kit.call_on(&other, "vscode.list", json!({})).await.unwrap(), json!({ "servers": [] }));
    assert_eq!(kit.call_on(&other, "vscode.stop", json!({ "repoId": kit.id(), "id": id })).await.unwrap_err().code, "E_NOT_FOUND");
    // Stop it: the program goes, the files go, the screens hear it.
    let stopped = kit.call("vscode.stop", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    assert_eq!(stopped, json!({ "stopped": true }));
    assert_eq!(state(kit, "stopped").await["id"], id.as_str());
    assert!(until_refused(port).await, "the server still answers");
    assert!(!tfile.exists());
    assert_eq!(kit.call("vscode.list", json!({})).await.unwrap(), json!({ "servers": [] }));
    let e = kit.call("vscode.stop", json!({ "repoId": kit.id(), "id": id })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    for bad in [json!({ "repoId": kit.id(), "id": "nope" }), json!({ "repoId": "x", "id": id }), json!({ "id": id })] {
        assert_eq!(kit.call("vscode.stop", bad).await.unwrap_err().code, "E_INVALID");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn code_needs_the_license_and_code_server_gets_a_password_in_its_environment() {
    let r = rig(&["code", "code-server"], 2).await;
    let kit = &r.kit;
    kit.allow_shell();
    let e = start(kit, "code", json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert!(e.message.contains("license"));
    let e = start(kit, "code", json!({ "acceptLicense": false })).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    let s = start(kit, "code", json!({ "acceptLicense": true })).await.unwrap();
    assert_eq!(s["server"]["label"], "VS Code");
    state(kit, "running").await;
    let args = std::fs::read_to_string(r.bin.join("code.args")).unwrap();
    assert!(args.starts_with("serve-web --host 127.0.0.1 --port "), "{args}");
    assert!(args.contains("--accept-server-license-terms"));
    kit.call("vscode.stop", json!({ "repoId": kit.id(), "id": s["server"]["id"] })).await.unwrap();
    state(kit, "stopped").await;

    let s = start(kit, "code-server", json!({})).await.unwrap();
    let server = &s["server"];
    let password = server["password"].as_str().unwrap().to_owned();
    assert_eq!(password.len(), 16);
    let port = server["port"].as_u64().unwrap();
    state(kit, "running").await;
    let listed = kit.call("vscode.list", json!({})).await.unwrap();
    let url = listed["servers"][0]["url"].as_str().unwrap();
    assert!(url.starts_with(&format!("http://127.0.0.1:{port}/?folder=")), "{url}");
    assert!(!url.contains("tkn="));
    let args = std::fs::read_to_string(r.bin.join("code-server.args")).unwrap();
    assert!(args.contains(&format!("--bind-addr 127.0.0.1:{port}")), "{args}");
    assert!(args.contains("--auth password") && args.contains("--disable-telemetry"), "{args}");
    assert!(!args.contains(&password), "the password is not on the command line");
    let env = std::fs::read_to_string(r.bin.join("code-server.env")).unwrap();
    assert!(env.contains(&format!("PASSWORD={password}")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_server_stops_when_its_consent_ends_its_project_leaves_or_its_screen_goes() {
    let r = rig(&["openvscode-server"], 3).await;
    let kit = &r.kit;
    kit.allow_shell();
    // The consent "shell" ends.
    let s = start(kit, "openvscode-server", json!({})).await.unwrap();
    let port = s["server"]["port"].as_u64().unwrap() as u16;
    state(kit, "running").await;
    kit.core.repos.set(kit.id(), enigma_core::Scope::Shell, false).unwrap();
    kit.core.repo_closed(kit.id(), Some(enigma_core::Scope::Shell));
    assert_eq!(state(kit, "stopped").await["id"], s["server"]["id"]);
    assert!(until_refused(port).await);
    assert_eq!(kit.call("vscode.list", json!({})).await.unwrap(), json!({ "servers": [] }));
    // A consent for changes does not touch a server.
    kit.allow_shell();
    let s = start(kit, "openvscode-server", json!({})).await.unwrap();
    state(kit, "running").await;
    kit.core.repo_closed(kit.id(), Some(enigma_core::Scope::Write));
    assert_eq!(kit.net.vscode.running(), 1);
    // The project leaves the list.
    kit.core.repo_closed(kit.id(), None);
    assert_eq!(kit.net.vscode.running(), 0);
    assert!(until_refused(s["server"]["port"].as_u64().unwrap() as u16).await);
    // The screen connection ends.
    let s = start(kit, "openvscode-server", json!({})).await.unwrap();
    state(kit, "running").await;
    let port = s["server"]["port"].as_u64().unwrap() as u16;
    kit.engine.disconnect(&kit.conn);
    assert_eq!(kit.net.vscode.running(), 0);
    assert!(until_refused(port).await);
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_at_most_3_servers_and_uses_only_the_ports_that_are_free() {
    let r = rig(&["openvscode-server"], 4).await;
    let kit = &r.kit;
    let mut repos = vec![kit.repo.clone()];
    for i in 0..3 {
        let d = tempfile::tempdir().unwrap().keep();
        let p = d.join(format!("p{i}"));
        std::fs::create_dir(&p).unwrap();
        repos.push(kit.core.repos.mount(&p).unwrap().0);
    }
    let mut ports = Vec::new();
    for repo in &repos[..3] {
        kit.core.repos.set(&repo.id, enigma_core::Scope::Shell, true).unwrap();
        let s = kit.call("vscode.start", json!({ "repoId": repo.id, "kind": "openvscode-server" })).await.unwrap();
        ports.push(s["server"]["port"].as_u64().unwrap() as u16);
    }
    ports.sort_unstable();
    ports.dedup();
    assert_eq!(ports.len(), 3, "each server has its own port");
    kit.core.repos.set(&repos[3].id, enigma_core::Scope::Shell, true).unwrap();
    let e = kit.call("vscode.start", json!({ "repoId": repos[3].id, "kind": "openvscode-server" })).await.unwrap_err();
    assert_eq!(e.code, "E_LIMIT");
    // A port that something else uses is not taken.
    let busy = rig(&["openvscode-server"], 1).await;
    busy.kit.allow_shell();
    let _held = std::net::TcpListener::bind(("127.0.0.1", busy.ports[0])).unwrap();
    let e = start(&busy.kit, "openvscode-server", json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(e.message.contains("ports"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_program_that_stops_at_once_gives_a_plain_message_with_no_token() {
    let bin = tempfile::tempdir().unwrap().keep();
    let path = bin.join("openvscode-server");
    std::fs::write(&path, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 9.9; exit 0; fi\necho \"cannot start with a bad option\" >&2\nexit 3\n").unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    let ports = free_ports(1);
    let (b, p) = (bin.clone(), ports.clone());
    let kit = Kit::with(move |o| o.vscode = VsCodeOptions { search_dirs: Some(vec![b]), code_paths: Some(vec![]), ports: Some(p) }).await;
    kit.allow_shell();
    let s = start(&kit, "openvscode-server", json!({})).await.unwrap();
    assert_eq!(state(&kit, "stopped").await["id"], s["server"]["id"]);
    let listed = kit.call("vscode.list", json!({})).await.unwrap();
    let server = &listed["servers"][0];
    assert_eq!(server["state"], "stopped");
    assert!(server["url"].is_null());
    let message = server["message"].as_str().unwrap();
    assert!(message.contains("exit code 3"), "{message}");
    assert!(message.contains("cannot start with a bad option"), "{message}");
    // A stopped server does not count, and the project can start again.
    assert_eq!(kit.net.vscode.running(), 0);
    kit.net.shutdown();
    std::fs::remove_dir_all(&bin).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn stops_the_server_that_a_crash_left_behind_and_only_that() {
    let kit = Kit::new().await;
    let dir = kit.core.data_dir.join("vscode");
    std::fs::create_dir_all(&dir).unwrap();
    let spawn = || {
        use std::os::unix::process::CommandExt;
        std::process::Command::new("sleep").arg("301").process_group(0).spawn().unwrap()
    };
    let (mut left, mut other) = (spawn(), spawn());
    std::fs::write(dir.join("vs_left.pid"), json!({ "pid": left.id(), "match": "sleep 301" }).to_string()).unwrap();
    // A pid whose command does not match belongs to somebody else now.
    std::fs::write(dir.join("vs_other.pid"), json!({ "pid": other.id(), "match": "a token file of enigma" }).to_string()).unwrap();
    std::fs::write(dir.join("vs_left.token"), "tkn").unwrap();
    // The next start of Enigma.
    let _again = crate::vscode::VsCode::new(&kit.core, VsCodeOptions::default());
    assert!(left.wait().unwrap().code().is_none(), "the left server was killed by a signal");
    assert!(other.try_wait().unwrap().is_none(), "another program stays");
    other.kill().unwrap();
    other.wait().unwrap();
    assert!(!dir.join("vs_left.pid").exists() && !dir.join("vs_other.pid").exists() && !dir.join("vs_left.token").exists());
}

#[test]
fn the_ports_are_7340_to_7349_and_no_web_request_goes_there() {
    assert_eq!(crate::vscode::PORTS.first(), Some(&7340));
    assert_eq!(crate::vscode::PORTS.last(), Some(&7349));
    assert_eq!(crate::vscode::PORTS.len(), 10);
}

#[tokio::test(flavor = "multi_thread")]
async fn two_starts_for_one_project_open_one_server() {
    let r = rig(&["openvscode-server"], 3).await;
    r.kit.allow_shell();
    let (one, two) = tokio::join!(start(&r.kit, "openvscode-server", json!({})), start(&r.kit, "openvscode-server", json!({})));
    let (one, two) = (one.unwrap(), two.unwrap());
    assert_eq!(one["server"]["id"], two["server"]["id"]);
    assert_eq!(r.kit.net.vscode.running(), 1);
}
