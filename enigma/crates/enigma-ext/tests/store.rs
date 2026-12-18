//! The store over a gallery of files on the disk: search, checked installs, and what comes out of them.

use enigma_core::{BoxFuture, Confirm, Conn, Core, CoreOptions, Engine, EngineError, Host, Registry, Result, store::MemoryKey};
use enigma_ext::ExtOptions;
use enigma_lsp::{DownloadOptions, Downloaded};
use ring::signature::{Ed25519KeyPair, KeyPair};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

const API: &str = "https://open-vsx.org/api";

struct TestHost {
    allow: Mutex<bool>,
    asked: Mutex<Vec<String>>,
    file: Mutex<Option<PathBuf>>,
}

impl Host for TestHost {
    fn confirm(&self, ask: Confirm) -> BoxFuture<bool> {
        self.asked.lock().unwrap().push(ask.message);
        let allow = *self.allow.lock().unwrap();
        Box::pin(async move { allow })
    }
    fn choose_folder(&self, _: String) -> BoxFuture<Option<PathBuf>> {
        Box::pin(async { None })
    }
    fn choose_file(&self, _: String, ending: Option<&'static str>) -> BoxFuture<Option<PathBuf>> {
        assert_eq!(ending, Some("vsix"));
        let file = self.file.lock().unwrap().take();
        Box::pin(async move { file })
    }
}

type Files = Arc<Mutex<HashMap<String, Vec<u8>>>>;

struct Kit {
    _dir: tempfile::TempDir,
    work: PathBuf,
    engine: Engine,
    conn: Arc<Conn>,
    host: Arc<TestHost>,
    files: Files,
    key: Ed25519KeyPair,
}

/// The Node.js of this computer, for the tests that run the code of an extension.
fn node() -> Option<PathBuf> {
    enigma_lsp::servers::search_path(Path::new("/")).into_iter().map(|d| d.join("node")).find(|n| n.exists())
}

fn kit() -> Kit {
    let dir = tempfile::tempdir().unwrap();
    let work = dir.path().join("work");
    std::fs::create_dir_all(&work).unwrap();
    let host = Arc::new(TestHost { allow: Mutex::new(true), asked: Mutex::default(), file: Mutex::default() });
    let core = Core::new(CoreOptions {
        data_dir: dir.path().join("data"),
        home: dir.path().to_path_buf(),
        host: host.clone(),
        keys: Box::new(MemoryKey::random()),
    })
    .unwrap();
    let files: Files = Arc::default();
    let from = files.clone();
    let key = Ed25519KeyPair::from_seed_unchecked(&[7; 32]).unwrap();
    let mut registry = Registry::new();
    let runs = enigma_debug::register(&mut registry, &core).debug.clone();
    enigma_ext::register(
        &mut registry,
        &core,
        ExtOptions {
            key: Some(("test-key".into(), key.public_key().as_ref().try_into().unwrap())),
            servers: None,
            node: node(),
            runs: Some(runs),
            download: Some(Arc::new(move |url: String, dest: PathBuf, o: DownloadOptions| -> BoxFuture<Result<Downloaded>> {
                let found = from.lock().unwrap().get(&url).cloned();
                Box::pin(async move {
                    enigma_lsp::install::check_url(&url, o.hosts)?;
                    let bytes = found.ok_or_else(|| EngineError::not_found(format!("no file for {url}")))?;
                    std::fs::write(&dest, &bytes)?;
                    (o.on_progress)(bytes.len() as u64, Some(bytes.len() as u64));
                    let sha = ring::digest::digest(&ring::digest::SHA256, &bytes);
                    Ok(Downloaded { sha256: enigma_lsp::install::hex(sha.as_ref()), bytes: bytes.len() as u64 })
                })
            })),
        },
    );
    Kit { work, engine: Engine::new(core, registry), conn: Conn::new(), host, files, key, _dir: dir }
}

/// A zip archive with the files, made by the zip of the system.
fn zip(work: &Path, name: &str, files: &[(&str, &str)]) -> PathBuf {
    let dir = work.join(format!("{name}.d"));
    let _ = std::fs::remove_dir_all(&dir);
    for (path, text) in files {
        let file = dir.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    }
    let out = work.join(name);
    let _ = std::fs::remove_file(&out);
    assert!(std::process::Command::new("/usr/bin/zip").args(["-qr"]).arg(&out).arg(".").current_dir(&dir).status().unwrap().success());
    out
}

impl Kit {
    async fn call(&self, name: &str, args: Value) -> Result<Value> {
        self.engine.call(&self.conn, name, args).await
    }

    /// Put an extension in the gallery, signed.
    fn publish(&self, manifest: Value, more: &[(&str, &str)]) -> PathBuf {
        let (ns, name, version) =
            (manifest["publisher"].as_str().unwrap(), manifest["name"].as_str().unwrap(), manifest["version"].as_str().unwrap());
        let text = manifest.to_string();
        let inner: Vec<(String, &str)> = more.iter().map(|(p, t)| (format!("extension/{p}"), *t)).collect();
        let mut files: Vec<(&str, &str)> = vec![("extension.vsixmanifest", "<x/>"), ("extension/package.json", &text)];
        files.extend(inner.iter().map(|(p, t)| (p.as_str(), *t)));
        let vsix = zip(&self.work, &format!("{name}.vsix"), &files);
        let bytes = std::fs::read(&vsix).unwrap();
        let base = format!("{API}/{ns}/{name}");
        let at = |f: &str| format!("{base}/{version}/file/{f}");
        let sha = enigma_lsp::install::hex(ring::digest::digest(&ring::digest::SHA256, &bytes).as_ref());
        let entry = json!({
            "namespace": ns, "name": name, "version": version, "displayName": manifest["displayName"], "downloadCount": 7,
            "targetPlatform": "universal", "downloads": { "universal": at("a.vsix") }, "downloadSizes": { "universal": bytes.len() },
            "files": { "download": at("a.vsix"), "sha256": at("a.sha256"), "signature": at("a.sigzip"),
                       "publicKey": format!("{API}/-/public-key/test-key"), "manifest": at("package.json"), "readme": at("readme.md") },
        });
        // `unzip -p` finds the signature by its name.
        let sig_dir = self.work.join("sig");
        std::fs::create_dir_all(&sig_dir).unwrap();
        std::fs::write(sig_dir.join(".signature.sig"), self.key.sign(&bytes).as_ref()).unwrap();
        let sigzip = self.work.join("a.sigzip");
        let _ = std::fs::remove_file(&sigzip);
        assert!(std::process::Command::new("/usr/bin/zip").arg("-q").arg(&sigzip).arg(".signature.sig").current_dir(&sig_dir).status().unwrap().success());
        let mut all = self.files.lock().unwrap();
        all.insert(base.clone(), entry.to_string().into_bytes());
        all.insert(at("a.vsix"), bytes);
        all.insert(at("a.sha256"), sha.into_bytes());
        all.insert(at("a.sigzip"), std::fs::read(&sigzip).unwrap());
        all.insert(at("package.json"), text.clone().into_bytes());
        all.insert(at("readme.md"), b"# Hello".to_vec());
        vsix
    }

    fn change(&self, url: &str, f: impl Fn(&mut Vec<u8>)) {
        f(self.files.lock().unwrap().get_mut(&format!("{API}{url}")).unwrap());
    }

    fn asked(&self) -> Vec<String> {
        std::mem::take(&mut self.host.asked.lock().unwrap())
    }
}

fn theme() -> Value {
    json!({ "publisher": "acme", "name": "night", "version": "1.0.0", "displayName": "Night",
            "contributes": { "themes": [{ "label": "Night", "uiTheme": "vs-dark", "path": "./themes/night.json" }],
                             "snippets": [{ "language": "python", "path": "s.json" }],
                             "iconThemes": [{ "id": "n", "label": "N", "path": "icons/i.json" }] } })
}

const THEME_FILES: &[(&str, &str)] = &[
    ("themes/night.json", "{ // night\n \"include\": \"./base.json\", \"colors\": { \"editor.background\": \"#101010\" }, \"tokenColors\": [{ \"scope\": \"comment\" }], }"),
    ("themes/base.json", "{ \"colors\": { \"editor.background\": \"#000000\", \"foreground\": \"#eeeeee\" }, \"tokenColors\": [{ \"scope\": \"string\" }] }"),
    ("s.json", "{ \"main\": { \"prefix\": [\"main\", \"ifmain\"], \"body\": [\"if a:\", \"\\t$0\"], \"description\": \"Main\" } }"),
    ("icons/i.json", "{ \"file\": \"f\", \"iconDefinitions\": { \"f\": { \"iconPath\": \"./f.svg\" }, \"out\": { \"iconPath\": \"../../install.json\" } } }"),
    ("icons/f.svg", "<svg xmlns=\"http://www.w3.org/2000/svg\"/>"),
];

#[tokio::test]
async fn a_signed_theme_installs_with_no_dialog_and_gives_its_parts() {
    let k = kit();
    k.publish(theme(), THEME_FILES);
    let page = k.call("ext.details", json!({ "id": "acme.night" })).await.unwrap();
    assert_eq!(page["name"], "Night");
    assert_eq!(page["readme"], "# Hello");
    assert_eq!(page["parts"]["runsCode"], false);
    assert_eq!(page["forThisMac"], true);

    let done = k.call("ext.install", json!({ "id": "acme.night" })).await.unwrap();
    assert_eq!((&done["id"], &done["signed"], &done["source"]), (&json!("acme.night"), &json!(true), &json!("open-vsx")));
    assert!(k.asked().is_empty());

    let t = k.call("ext.theme", json!({ "id": "acme.night", "part": "./themes/night.json" })).await.unwrap();
    assert_eq!(t["colors"], json!({ "editor.background": "#101010", "foreground": "#eeeeee" }));
    assert_eq!(t["tokenColors"], json!([{ "scope": "string" }, { "scope": "comment" }]));
    let s = k.call("ext.snippets", json!({})).await.unwrap();
    assert_eq!(s["snippets"].as_array().unwrap().len(), 2);
    assert_eq!(s["snippets"][0]["body"], "if a:\n\t$0");
    let icons = k.call("ext.icons", json!({ "id": "acme.night", "part": "n" })).await.unwrap();
    let files = k.call("ext.iconFiles", json!({ "id": "acme.night", "paths": [icons["paths"]["f"], icons["paths"]["out"], "../install.json"] })).await.unwrap();
    assert_eq!(files.as_object().unwrap().len(), 1, "{files}");

    k.call("ext.enable", json!({ "id": "acme.night", "on": false })).await.unwrap();
    assert_eq!(k.call("ext.snippets", json!({})).await.unwrap()["snippets"], json!([]));
    assert_eq!(k.call("ext.list", json!({})).await.unwrap()["extensions"][0]["enabled"], false);
    assert_eq!(k.call("ext.remove", json!({ "id": "acme.night" })).await.unwrap()["removed"], true);
    assert_eq!(k.call("ext.list", json!({})).await.unwrap()["extensions"], json!([]));
}

#[tokio::test]
async fn an_extension_with_code_asks_first_and_a_no_leaves_nothing() {
    let k = kit();
    k.publish(json!({ "publisher": "acme", "name": "fmt", "version": "2.0.0", "main": "./m.js" }), &[("m.js", "")]);
    *k.host.allow.lock().unwrap() = false;
    let no = k.call("ext.install", json!({ "id": "acme.fmt" })).await.unwrap_err();
    assert_eq!(no.code, "E_CONFIRM_DENIED");
    let asked = k.asked();
    assert!(asked[0].contains("It has code") && asked[0].contains("signature of Open VSX fits"), "{asked:?}");
    assert_eq!(k.call("ext.list", json!({})).await.unwrap()["extensions"], json!([]));
    *k.host.allow.lock().unwrap() = true;
    assert_eq!(k.call("ext.install", json!({ "id": "acme.fmt" })).await.unwrap()["version"], "2.0.0");
}

#[tokio::test]
async fn a_file_that_changed_on_the_way_never_installs() {
    for (url, what) in [("/acme/night/1.0.0/file/a.vsix", "SHA-256"), ("/acme/night/1.0.0/file/a.sha256", "SHA-256")] {
        let k = kit();
        k.publish(theme(), THEME_FILES);
        k.change(url, |b| b[0] ^= 1);
        let e = k.call("ext.install", json!({ "id": "acme.night" })).await.unwrap_err();
        assert!(e.code == "E_TAMPER" && e.message.contains(what), "{url}: {e:?}");
    }
    // Another file with its own right hash, but the signature of the first one.
    let k = kit();
    k.publish(theme(), THEME_FILES);
    let sig = k.files.lock().unwrap()[&format!("{API}/acme/night/1.0.0/file/a.sigzip")].clone();
    k.publish(theme(), &[("themes/night.json", "{}")]);
    k.change("/acme/night/1.0.0/file/a.sigzip", |b| *b = sig.clone());
    let e = k.call("ext.install", json!({ "id": "acme.night" })).await.unwrap_err();
    assert!(e.code == "E_TAMPER" && e.message.contains("signature"), "{e:?}");
    // The gallery gives the right file of another extension.
    let k = kit();
    k.publish(theme(), THEME_FILES);
    k.change("/acme/night", |b| *b = String::from_utf8(b.clone()).unwrap().replace("\"name\":\"night\"", "\"name\":\"day\"").into_bytes());
    assert_eq!(k.call("ext.install", json!({ "id": "acme.night" })).await.unwrap_err().code, "E_TAMPER");
}

#[tokio::test]
async fn a_file_or_a_link_of_yours_installs_after_a_dialog_that_says_where_it_comes_from() {
    let k = kit();
    let vsix = k.publish(theme(), THEME_FILES);
    *k.host.file.lock().unwrap() = Some(vsix.clone());
    let done = k.call("ext.installFile", json!({})).await.unwrap();
    assert_eq!((&done["source"], &done["signed"]), (&json!("file"), &json!(false)));
    assert!(k.asked()[0].contains("Nobody checked it for Moss"));
    assert_eq!(k.call("ext.installFile", json!({})).await.unwrap(), Value::Null);

    k.files.lock().unwrap().insert("https://example.com/night.vsix".into(), std::fs::read(&vsix).unwrap());
    let done = k.call("ext.installLink", json!({ "url": "https://example.com/night.vsix" })).await.unwrap();
    assert_eq!(done["source"], "link");
    assert!(k.asked()[0].contains("example.com"));
    // A page of the gallery or of the marketplace is the extension of the gallery.
    let done = k.call("ext.installLink", json!({ "url": "https://marketplace.visualstudio.com/items?itemName=acme.night" })).await.unwrap();
    assert_eq!((&done["source"], &done["signed"]), (&json!("open-vsx"), &json!(true)));
    for bad in ["http://example.com/a.vsix", "file:///etc/hosts", "https://user@example.com/a.vsix"] {
        assert!(k.call("ext.installLink", json!({ "url": bad })).await.is_err(), "{bad}");
    }
    let other = zip(&k.work, "other.zip", &[("readme.txt", "no manifest")]);
    *k.host.file.lock().unwrap() = Some(other);
    assert_eq!(k.call("ext.installFile", json!({})).await.unwrap_err().code, "E_INVALID");
}

#[tokio::test]
async fn a_search_gives_cards_and_drops_what_is_not_an_extension() {
    let k = kit();
    let answer = json!({ "totalSize": 2, "extensions": [
        { "namespace": "vue", "name": "volar", "displayName": "Vue", "downloadCount": 12, "verified": true,
          "files": { "icon": "https://evil.test/i.png" } },
        { "namespace": "../x", "name": "y" }] });
    k.files.lock().unwrap().insert(
        "https://open-vsx.org/api/-/search?size=30&offset=0&sortBy=relevance&sortOrder=desc&query=vue%203".into(),
        answer.to_string().into_bytes(),
    );
    let got = k.call("ext.search", json!({ "query": " vue 3 " })).await.unwrap();
    assert_eq!(got["extensions"].as_array().unwrap().len(), 1);
    assert_eq!((&got["extensions"][0]["id"], &got["extensions"][0]["icon"]), (&json!("vue.volar"), &Value::Null));
    assert!(k.call("ext.search", json!({ "query": "a", "sort": "x&y=1" })).await.is_err());
    assert!(k.call("ext.icon", json!({ "url": "https://evil.test/i.png" })).await.is_err());
}

// ---- The code of extensions ---------------------------------------------------------------------------

const CODE: &str = r#"
const vscode = require('vscode');
const fs = require('fs'), os = require('os'), path = require('path');
exports.activate = (ctx) => {
  const can = (f) => { try { fs.readFileSync(f); return 'yes'; } catch (e) { return e.code; } };
  const write = (f) => { try { fs.writeFileSync(f, 'x'); return 'yes'; } catch (e) { return e.code; } };
  ctx.subscriptions.push(
    vscode.languages.registerHoverProvider('python', { provideHover: (doc, at) => new vscode.Hover('**' + doc.getText(doc.getWordRangeAtPosition(at)) + '**') }),
    vscode.languages.registerDefinitionProvider('python', { provideDefinition: () => [new vscode.Location(vscode.Uri.file(path.join(vscode.workspace.rootPath, 'b.py')), new vscode.Position(1, 2)), new vscode.Location(vscode.Uri.file('/etc/hosts'), new vscode.Position(0, 0))] }),
    vscode.commands.registerCommand('run.places', () => JSON.stringify({ ssh: can(os.homedir() + '/.ssh/id'), record: write(path.join(ctx.extensionPath, '../install.json')), rc: write(os.homedir() + '/.zshrc'), code: write(path.join(ctx.extensionPath, 'm.js')), added: write(path.join(ctx.extensionPath, 'new.js')), hidden: write(path.join(ctx.extensionPath, '.kept')), project: write(path.join(vscode.workspace.rootPath, 'made.txt')), own: write(path.join(ctx.globalStoragePath, 'own.txt')) })),
    vscode.commands.registerCommand('run.ask', async () => vscode.window.showInformationMessage('Go ' + (await vscode.commands.executeCommand('run.places')), 'Yes', 'No').then((a) => vscode.workspace.getConfiguration('run').update('last', a))),
    vscode.commands.registerCommand('run.end', () => process.kill(process.pid, 'SIGKILL')),
  );
  vscode.window.createOutputChannel('Run').appendLine('hello from the code');
};
"#;

fn code() -> Value {
    json!({ "publisher": "acme", "name": "run", "version": "1.0.0", "displayName": "Run", "main": "./m.js", "activationEvents": ["onLanguage:python"],
            "contributes": { "commands": [{ "command": "run.ask", "title": "Ask me" }], "configuration": { "properties": { "run.last": { "type": "string", "default": "none", "description": "The last answer" } } } } })
}

/// The next event of the extensions with a method, or a panic after a while.
async fn next(rx: &mut tokio::sync::broadcast::Receiver<enigma_core::EventFrame>, method: &str, fits: impl Fn(&Value) -> bool) -> Value {
    let wait = async {
        loop {
            let frame = rx.recv().await.unwrap();
            if frame.event == "ext.host" && frame.data["method"] == method && fits(&frame.data["params"]) {
                return frame.data["params"].clone();
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(20), wait).await.unwrap_or_else(|_| panic!("no {method}"))
}

#[tokio::test(flavor = "multi_thread")]
async fn code_runs_after_a_yes_behind_the_fence_and_speaks_in_paths_of_the_project() {
    let k = kit();
    if node().is_none() {
        eprintln!("no Node.js here: the test has nothing to run");
        return;
    }
    let core = k.engine.core().clone();
    let home = core.home.clone();
    std::fs::create_dir_all(home.join(".ssh")).unwrap();
    std::fs::write(home.join(".ssh/id"), "secret").unwrap();
    let root = home.join("shop");
    std::fs::create_dir_all(&root).unwrap();
    let repo = core.repos.mount(&root).unwrap().0.id;
    let start = json!({ "repoId": repo, "theme": "dark", "settings": { "editor.tabSize": 3 } });

    // Nothing with code, then no consent: no process.
    assert_eq!(k.call("ext.host.start", start.clone()).await.unwrap(), json!({ "state": "off", "why": "none" }));
    k.publish(code(), &[("m.js", CODE)]);
    let done = k.call("ext.install", json!({ "id": "acme.run" })).await.unwrap();
    assert_eq!(done["codeAllowed"], true);
    assert!(k.asked()[0].contains("It has code, which runs on this Mac"), "the dialog says it");
    assert_eq!(k.call("ext.host.start", start.clone()).await.unwrap(), json!({ "state": "off", "why": "consent" }));
    core.repos.set(&repo, enigma_core::Scope::Write, true).unwrap();
    core.repos.set(&repo, enigma_core::Scope::Shell, true).unwrap();

    let mut rx = core.bus.subscribe();
    assert_eq!(k.call("ext.host.start", start.clone()).await.unwrap(), json!({ "state": "on", "fresh": true }));
    let tell = async |method: &str, params: Value| k.call("ext.host.tell", json!({ "repoId": repo, "method": method, "params": params })).await;
    let ask = async |method: &str, params: Value| k.call("ext.host.ask", json!({ "repoId": repo, "method": method, "params": params })).await.map(|r| r["result"].clone());
    tell("textDocument/didOpen", json!({ "textDocument": { "path": "a.py", "external": null, "text": "price = 1\n" } })).await.unwrap();
    next(&mut rx, "moss/state", |p| p["state"] == "on" && p["id"] == "acme.run").await;

    // Features speak in paths of the project; a place outside has only its name.
    let at = json!({ "textDocument": { "path": "a.py", "external": null }, "position": { "line": 0, "character": 2 } });
    assert_eq!(ask("textDocument/hover", at.clone()).await.unwrap()["contents"]["value"], "**price**");
    let places = ask("textDocument/definition", at).await.unwrap();
    assert_eq!((&places[0]["path"], &places[1]["path"], &places[1]["external"]), (&json!("b.py"), &Value::Null, &json!("hosts")));

    // A command that asks something, and the fence around what it may touch.
    let run = tokio::join!(ask("moss/run", json!({ "command": "run.ask" })), async {
        let q = next(&mut rx, "moss/ask", |p| p["kind"] == "message").await;
        let text = q["text"].as_str().unwrap().strip_prefix("Go ").unwrap().to_owned();
        let seen: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(seen, json!({ "ssh": "EPERM", "record": "EPERM", "rc": "EPERM", "code": "EPERM", "added": "EPERM", "hidden": "yes", "project": "yes", "own": "yes" }));
        assert_eq!(q["buttons"], json!(["Yes", "No"]));
        tell("moss/answer", json!({ "id": q["id"], "value": 0 })).await.unwrap();
    });
    run.0.unwrap();
    // The setting that it wrote is in Moss, not in the project.
    let settings = k.call("ext.settings", json!({ "id": "acme.run" })).await.unwrap();
    assert_eq!(settings["settings"][0], json!({ "key": "run.last", "type": "string", "values": null, "about": "The last answer", "first": "none", "value": "Yes" }));
    assert!(!root.join(".vscode").exists());
    // The log comes in small heaps.
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let log = k.call("ext.host.log", json!({ "repoId": repo, "id": "acme.run" })).await.unwrap();
    assert!(log["channels"].to_string().contains("hello from the code"), "{log}");

    // Only known words go in, and a second start keeps the process.
    assert_eq!(tell("initialize", json!({})).await.unwrap_err().code, "E_INVALID");
    assert_eq!(ask("textDocument/hover", json!({ "textDocument": { "path": "../x", "external": null } })).await.unwrap_err().code, "E_PATH");
    assert_eq!(k.call("ext.host.start", start.clone()).await.unwrap()["fresh"], false);

    // A crash shows, and the next start works again. The end of the consent ends the process.
    let _ = ask("moss/run", json!({ "command": "run.end" })).await;
    next(&mut rx, "moss/host", |p| p["state"] == "failed").await;
    assert_eq!(k.call("ext.host.start", start.clone()).await.unwrap()["fresh"], true);
    core.repos.set(&repo, enigma_core::Scope::Shell, false).unwrap();
    core.repo_closed(&repo, Some(enigma_core::Scope::Shell));
    next(&mut rx, "moss/host", |p| p["state"] == "off").await;
    assert_eq!(tell("moss/again", json!({})).await.unwrap_err().code, "E_UNAVAILABLE");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_configuration_of_the_project_runs_with_the_debugger_of_an_extension() {
    let k = kit();
    if node().is_none() {
        eprintln!("no Node.js here: the test has nothing to run");
        return;
    }
    let core = k.engine.core().clone();
    let root = core.home.join("shop");
    std::fs::create_dir_all(root.join(".vscode")).unwrap();
    std::fs::write(root.join("main.lua"), "price = 3\nprint(price)\nprint(done)\n").unwrap();
    let repo = core.repos.mount(&root).unwrap().0.id;
    core.repos.set(&repo, enigma_core::Scope::Write, true).unwrap();
    core.repos.set(&repo, enigma_core::Scope::Shell, true).unwrap();
    let launch = |program: &str| {
        let text = format!(
            "{{ // mine\n \"configurations\": [{{ \"name\": \"Shop\", \"type\": \"lines\", \"request\": \"launch\", \"program\": \"${{workspaceFolder}}/{program}\", \"count\": \"${{command:count}}\", \"preLaunchTask\": \"make\" }},
               {{ \"name\": \"Web\", \"type\": \"node\" }}, {{ \"name\": \"Odd\", \"type\": \"odd\" }}], \"compounds\": [{{ \"name\": \"Both\" }}] }}"
        );
        std::fs::write(root.join(".vscode/launch.json"), text).unwrap();
    };
    let tasks = |command: &str| std::fs::write(root.join(".vscode/tasks.json"), json!({ "tasks": [{ "label": "make", "type": "shell", "command": command }] }).to_string()).unwrap();
    launch("main.lua");
    // One that can fail later and stays the same: Moss shows at most three dialogs in a minute.
    const MAKE: &str = "test ! -e broken || exit 4; echo built > out.txt; echo ok";
    tasks(MAKE);
    let list = || k.call("ext.debug.list", json!({ "repoId": repo }));
    assert!(list().await.unwrap()["configs"][0]["why"].as_str().unwrap().contains("No extension"), "nobody has it yet");

    k.publish(serde_json::from_str(include_str!("toy/package.json")).unwrap(), &[("extension.js", include_str!("toy/extension.js")), ("adapter.js", include_str!("toy/adapter.js"))]);
    k.call("ext.install", json!({ "id": "acme.lines" })).await.unwrap();
    let all = list().await.unwrap();
    assert_eq!(all["debuggers"], json!([{ "type": "lines", "label": "Lines", "languages": ["lua"], "ext": "Lines" }]));
    let why: Vec<(&str, Option<&str>)> = all["configs"].as_array().unwrap().iter().map(|c| (c["name"].as_str().unwrap(), c["why"].as_str())).collect();
    assert_eq!(
        why,
        [
            ("Shop", None),
            ("Web", Some("Moss debugs Node itself: choose the file of the program.")),
            ("Odd", Some("No extension of yours has a debugger for \"odd\".")),
            ("Both", Some("Moss does not start several programs at once yet.")),
        ]
    );

    let go = |marks: Value| k.call("ext.debug.start", json!({ "repoId": repo, "name": "Shop", "breakpoints": marks }));
    k.asked();
    assert_eq!(go(json!({})).await.unwrap_err().code, "E_UNAVAILABLE", "no extension runs");
    assert!(k.asked().is_empty());
    let mut rx = core.bus.subscribe();
    k.call("ext.host.start", json!({ "repoId": repo, "theme": "dark", "settings": {} })).await.unwrap();

    let session = async |marks: Value| go(marks).await.unwrap()["session"]["id"].as_str().unwrap().to_owned();
    let wait = async |id: &str, state: &str| {
        for _ in 0..1000 {
            let a = k.call("debug.attach", json!({ "repoId": repo, "id": id })).await.unwrap();
            if a["session"]["state"] == state {
                return a;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        panic!("never {state}: {}", k.call("debug.attach", json!({ "repoId": repo, "id": id })).await.unwrap());
    };
    let id = session(json!({ "main.lua": [{ "line": 2 }] })).await;
    let paused = wait(&id, "paused").await;
    assert_eq!((&paused["pauses"][0]["file"], &paused["pauses"][0]["line"]), (&json!("main.lua"), &json!(2)));
    assert!(root.join("out.txt").exists(), "the task ran first");
    let seen = k.call("debug.evaluate", json!({ "repoId": repo, "id": id, "expression": "price" })).await.unwrap();
    assert!(seen.to_string().contains("\"3\""), "{seen}");
    k.call("debug.control", json!({ "repoId": repo, "id": id, "action": "continue" })).await.unwrap();
    let ended = wait(&id, "ended").await;
    assert_eq!(ended["session"]["exitCode"], 0);
    let text = ended["events"].to_string();
    for part in ["ok\\n", "hello from shop; count 3; true", "\"3\\n"] {
        assert!(text.contains(part), "{part} in {text}");
    }
    let asked = k.asked();
    let shown = format!("first: {MAKE}\nprogram: ${{workspaceFolder}}/main.lua\ncount: ${{command:count}}\n\nLines runs this as you");
    assert!(asked.len() == 1 && asked[0].contains(&shown), "{asked:?}");

    // The same again asks nothing, and a task that fails starts nothing.
    std::fs::write(root.join("broken"), "").unwrap();
    let id = session(json!({})).await;
    assert!(wait(&id, "ended").await["session"]["message"].as_str().unwrap().contains("The task \"make\" failed (exit code 4)"));
    assert!(k.asked().is_empty());
    // Another command of the task is a new question. A no starts nothing.
    std::fs::remove_file(root.join("out.txt")).unwrap();
    tasks("touch out.txt");
    *k.host.allow.lock().unwrap() = false;
    assert_eq!(go(json!({})).await.unwrap_err().code, "E_CONFIRM_DENIED");
    assert!(k.asked()[0].contains("first: touch out.txt\n"));
    assert!(!root.join("out.txt").exists());

    // What an extension starts comes to the screens as a key. A stop ends its adapter.
    let tell = async |method: &str, params: Value| k.call("ext.host.tell", json!({ "repoId": repo, "method": method, "params": params })).await.unwrap();
    tell("textDocument/didOpen", json!({ "textDocument": { "path": "main.lua", "external": null, "text": "price = 3\n" } })).await;
    let front = json!({ "path": "main.lua", "external": null });
    tell("moss/editors", json!({ "active": front, "editors": [front] })).await;
    let wanted = tokio::join!(k.call("ext.host.ask", json!({ "repoId": repo, "method": "moss/run", "params": { "command": "lines.run" } })), async {
        let q = next(&mut rx, "moss/ask", |p| p["kind"] == "debug").await;
        assert_eq!((&q["name"], &q["debugger"]), (&json!("The open file"), &json!("lines")));
        let s = k.call("ext.debug.start", json!({ "repoId": repo, "name": "The open file", "wanted": q["key"], "debugger": "lines", "breakpoints": { "main.lua": [{ "line": 1 }] } })).await.unwrap();
        tell("moss/answer", json!({ "id": q["id"], "value": true })).await;
        s["session"]["id"].as_str().unwrap().to_owned()
    });
    assert!(k.asked().is_empty());
    wait(&wanted.1, "paused").await;
    k.call("debug.stop", json!({ "repoId": repo, "id": wanted.1 })).await.unwrap();
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    let log = k.call("ext.host.log", json!({ "repoId": repo, "id": "acme.lines" })).await.unwrap().to_string();
    for part in ["session Shop", "custom linesReady", "stopped: breakpoint", "end of Shop", "started true", "end of The open file"] {
        assert!(log.contains(part), "{part} in {log}");
    }
    // The way to an adapter is Enigma's own: a screen has no word for it.
    for method in ["moss/debugSend", "moss/debugClose", "moss/debugOpen"] {
        assert_eq!(k.call("ext.host.tell", json!({ "repoId": repo, "method": method, "params": {} })).await.unwrap_err().code, "E_INVALID");
        assert_eq!(k.call("ext.host.ask", json!({ "repoId": repo, "method": method, "params": {} })).await.unwrap_err().code, "E_INVALID");
    }
    // A run ends with the process of the extensions.
    tasks(MAKE);
    std::fs::remove_file(root.join("broken")).unwrap();
    let id = session(json!({ "main.lua": [{ "line": 1 }] })).await;
    wait(&id, "paused").await;
    k.call("ext.host.stop", json!({ "repoId": repo })).await.unwrap();
    wait(&id, "ended").await;
    // A project that leaves the list is asked again.
    assert!(std::fs::read_to_string(core.data_dir.join("ext/launch-allowed.json")).unwrap().contains(&repo));
    core.repo_closed(&repo, None);
    assert!(!std::fs::read_to_string(core.data_dir.join("ext/launch-allowed.json")).unwrap().contains(&repo));
}

#[tokio::test]
async fn code_of_an_old_install_waits_for_its_own_yes() {
    let k = kit();
    k.publish(code(), &[("m.js", CODE)]);
    k.call("ext.install", json!({ "id": "acme.run" })).await.unwrap();
    k.asked();
    // An install from before Moss ran code has no such field.
    let file = k.engine.core().data_dir.join("ext/installed/acme.run/install.json");
    let mut record: Value = serde_json::from_slice(&std::fs::read(&file).unwrap()).unwrap();
    record.as_object_mut().unwrap().remove("codeAllowed");
    std::fs::write(&file, record.to_string()).unwrap();
    assert_eq!(k.call("ext.list", json!({})).await.unwrap()["extensions"][0]["codeAllowed"], false);
    *k.host.allow.lock().unwrap() = false;
    assert_eq!(k.call("ext.allowCode", json!({ "id": "acme.run" })).await.unwrap_err().code, "E_CONFIRM_DENIED");
    *k.host.allow.lock().unwrap() = true;
    assert_eq!(k.call("ext.allowCode", json!({ "id": "acme.run" })).await.unwrap()["codeAllowed"], true);
    assert!(k.asked()[1].contains("run its code?"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_notebook_of_an_extension_opens_runs_and_goes_back_to_its_file() {
    let k = kit();
    if node().is_none() {
        eprintln!("no Node.js here: the test has nothing to run");
        return;
    }
    let core = k.engine.core().clone();
    let root = core.home.join("shop");
    std::fs::create_dir_all(&root).unwrap();
    let repo = core.repos.mount(&root).unwrap().0.id;
    core.repos.set(&repo, enigma_core::Scope::Write, true).unwrap();
    core.repos.set(&repo, enigma_core::Scope::Shell, true).unwrap();
    let files = [("extension.js", include_str!("toy/sums/extension.js")), ("renderer.js", include_str!("toy/sums/renderer.js"))];
    k.publish(serde_json::from_str(include_str!("toy/sums/package.json")).unwrap(), &files);
    k.call("ext.install", json!({ "id": "acme.sums" })).await.unwrap();
    let mut rx = core.bus.subscribe();
    k.call("ext.host.start", json!({ "repoId": repo, "theme": "dark", "settings": {} })).await.unwrap();
    let tell = async |method: &str, params: Value| k.call("ext.host.tell", json!({ "repoId": repo, "method": method, "params": params })).await.unwrap();
    let ask = async |method: &str, params: Value| k.call("ext.host.ask", json!({ "repoId": repo, "method": method, "params": params })).await.map(|r| r["result"].clone());
    let at = |more: Value| {
        let mut p = json!({ "path": "a.sums", "external": null });
        p.as_object_mut().unwrap().extend(more.as_object().unwrap().clone());
        p
    };

    // The extension starts with its first notebook, and reads the file.
    const FILE: &str = "# Prices\n\n1 + 2\n=> 3\n\nwait\n\nbars 3 5\n\nfail\n";
    let read = ask("moss/notebookRead", at(json!({ "type": "sums-book", "text": FILE }))).await.unwrap();
    let cells = read["cells"].as_array().unwrap().clone();
    let shape: Vec<_> = cells.iter().map(|c| (c["kind"].as_str().unwrap(), c["language"].as_str().unwrap(), c["text"].as_str().unwrap())).collect();
    assert_eq!(shape, [("markdown", "markdown", "# Prices"), ("code", "sums", "1 + 2"), ("code", "sums", "wait"), ("code", "sums", "bars 3 5"), ("code", "sums", "fail")]);
    assert_eq!(cells[1]["outputs"], json!([{ "items": [{ "mime": "text/plain", "text": "3" }], "metadata": "{}" }]));
    let kernels = next(&mut rx, "moss/notebookKernels", |p| p["kernels"].as_array().is_some_and(|k| k.len() == 2)).await;
    assert_eq!(kernels["kernels"][0], json!({ "id": "acme.sums/sums", "type": "sums-book", "label": "Sums", "ext": "Sums", "languages": ["sums", "plaintext"], "first": [] }));

    // Moss has it now. A cell that stays comes with its name only; what it had in the file is still there.
    let id = |i: usize| cells[i]["id"].as_str().unwrap().to_owned();
    let names = |list: &[usize]| list.iter().map(|i| json!({ "id": id(*i) })).collect::<Vec<_>>();
    tell("moss/notebook", at(json!({ "type": "sums-book", "cells": names(&[0, 1, 2, 3, 4]), "metadata": "{}", "kernel": "acme.sums/sums" }))).await;
    tell("moss/notebookFront", at(json!({ "from": 0, "to": 1 }))).await;
    assert_eq!(ask("moss/notebookWrite", at(json!({}))).await.unwrap()["text"], FILE);

    // A run says where it is, and what it writes.
    let run = async |i: usize| ask("moss/notebookRun", at(json!({ "cells": [id(i)] }))).await.unwrap();
    run(3).await;
    let out = next(&mut rx, "moss/notebookOutputs", |p| p["cell"] == json!(id(3))).await;
    assert_eq!(out["path"], "a.sums");
    let items = out["outputs"][0]["items"].as_array().unwrap();
    assert_eq!(items[0]["mime"], "application/vnd.sums.bars+json");
    assert!(items[0]["text"].as_str().unwrap().contains("kept as it is"), "Enigma does not read it for addresses");
    assert_eq!(items[1], json!({ "mime": "text/plain", "text": "8" }));
    let done = next(&mut rx, "moss/notebookRun", |p| p["cell"] == json!(id(3)) && p["state"] == "ok").await;
    assert_eq!(done["count"], 1);
    run(4).await;
    let wrong = next(&mut rx, "moss/notebookOutputs", |p| p["cell"] == json!(id(4))).await;
    assert_eq!(wrong["outputs"][0]["items"][0]["mime"], "application/vnd.code.notebook.error");
    next(&mut rx, "moss/notebookRun", |p| p["cell"] == json!(id(4)) && p["state"] == "error").await;
    // One that waits ends when you stop it.
    run(2).await;
    next(&mut rx, "moss/notebookOutputs", |p| p["cell"] == json!(id(2)) && p["outputs"][0]["items"][0]["text"] == "waiting\n").await;
    ask("moss/notebookStop", at(json!({}))).await.unwrap();
    next(&mut rx, "moss/notebookRun", |p| p["cell"] == json!(id(2)) && p["state"] == "aborted").await;

    // You change a cell, take one away and add one. An extension adds one too, through Moss.
    let mut list = names(&[0, 1, 3]);
    list[1]["text"] = json!("1 + 4");
    list[1]["outputs"] = json!([]);
    list.push(json!({ "id": "mine", "kind": "code", "language": "sums", "text": "7", "outputs": [], "metadata": "{}" }));
    tell("moss/notebook", at(json!({ "type": "sums-book", "cells": list, "dirty": true, "kernel": "acme.sums/sums" }))).await;
    assert_eq!(ask("moss/notebookWrite", at(json!({}))).await.unwrap()["text"], "# Prices\n\n1 + 4\n\nbars 3 5\n=> 8\n\n7\n");
    let added = tokio::join!(ask("moss/run", json!({ "command": "sums.total" })), async {
        let q = next(&mut rx, "moss/ask", |p| p["kind"] == "notebookEdit").await;
        let e = &q["edits"][0];
        assert_eq!((&e["from"], &e["to"], &e["cells"][0]["text"]), (&json!(4), &json!(4), &json!("1 + 4 + 3 + 5 + 7")));
        let mut list = names(&[0, 1, 3]);
        list.extend([json!({ "id": "mine" }), json!({ "id": e["cells"][0]["id"] })]);
        tell("moss/notebook", at(json!({ "type": "sums-book", "cells": list, "dirty": true, "saved": true, "kernel": "acme.sums/sums" }))).await;
        tell("moss/answer", json!({ "id": q["id"], "value": true })).await;
    });
    added.0.unwrap();

    // Its renderer draws in a frame of its own, at an address of this Mac.
    let frame = ask("moss/notebookDraw", json!({ "renderer": "sums-bars", "item": items[0], "items": items, "metadata": "{}" })).await.unwrap();
    assert!(frame["url"].as_str().unwrap().starts_with("http://127.0.0.1:"));
    assert_eq!(ask("moss/notebookDraw", json!({ "renderer": "none", "item": items[0], "items": [], "metadata": "{}" })).await.unwrap_err().code, "E_UNAVAILABLE");

    // A new notebook of an extension is a new file. Nothing that is there goes away.
    std::fs::write(root.join("Untitled.sums"), "mine").unwrap();
    let made = tokio::join!(ask("moss/run", json!({ "command": "sums.new" })), async {
        let q = next(&mut rx, "moss/ask", |p| p["kind"] == "notebook").await;
        assert_eq!((&q["path"], &q["type"]), (&json!("Untitled 2.sums"), &json!("sums-book")));
        tell("moss/answer", json!({ "id": q["id"], "value": true })).await;
    });
    made.0.unwrap();
    assert_eq!(std::fs::read_to_string(root.join("Untitled 2.sums")).unwrap(), "1 + 1\n");
    assert_eq!(std::fs::read_to_string(root.join("Untitled.sums")).unwrap(), "mine");

    tell("moss/notebookClose", at(json!({}))).await;
    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
    let log = k.call("ext.host.log", json!({ "repoId": repo, "id": "acme.sums" })).await.unwrap()["channels"][0]["text"].as_str().unwrap().to_owned();
    for part in ["open a.sums 1:markdown 2:sums 2:sums 2:sums 2:sums", "kernel true", "text 1 1 + 4", "cells 4-4 -0 +1", "added true 5", "saved a.sums", "kernel false", "closed a.sums"] {
        assert!(log.contains(part), "{part} in {log}");
    }
    assert_eq!(ask("moss/notebookWrite", at(json!({}))).await.unwrap_err().code, "E_UNAVAILABLE");
}

// ---- A room of its own ------------------------------------------------------------------------------------------

/// The code of an extension that says where it runs: its process, and what its fence lets it read.
fn room_code(name: &str, command: &str, view: Option<&str>) -> String {
    let side = view.map(|v| format!("vscode.window.registerWebviewViewProvider('{v}', {{ resolveWebviewView: (v) => {{ v.webview.html = '<p>side</p>'; }} }}),")).unwrap_or_default();
    format!(
        r#"
const vscode = require('vscode');
const fs = require('fs'), os = require('os');
exports.activate = (ctx) => {{
  const can = (f) => {{ try {{ fs.readFileSync(f); return 'yes'; }} catch (e) {{ return e.code; }} }};
  const item = vscode.window.createStatusBarItem();
  item.text = '{name}';
  item.command = '{command}';
  item.show();
  ctx.subscriptions.push(
    vscode.commands.registerCommand('{command}', () => vscode.window.showInformationMessage('Room ' + JSON.stringify({{ pid: process.pid, sign: can(os.homedir() + '/.claude/.credentials.json'), ssh: can(os.homedir() + '/.ssh/id') }}), 'OK')),
    {side}
  );
}};
"#
    )
}

fn room_manifest(publisher: &str, name: &str, command: &str, view: Option<&str>) -> Value {
    let mut c = json!({ "commands": [{ "command": command, "title": "Where" }] });
    if let Some(v) = view {
        c["viewsContainers"] = json!({ "activitybar": [{ "id": "side", "title": "Side", "icon": "i.svg" }] });
        c["views"] = json!({ "side": [{ "type": "webview", "id": v, "name": "Side" }] });
    }
    json!({ "publisher": publisher, "name": name, "version": "1.0.0", "displayName": name, "main": "./m.js", "activationEvents": ["onStartupFinished"], "contributes": c })
}

/// Something that answers "Room {…}" in a message: what it says.
async fn room_of(k: &Kit, rx: &mut tokio::sync::broadcast::Receiver<enigma_core::EventFrame>, repo: &str, method: &str, params: Value) -> Value {
    let asked = k.call("ext.host.ask", json!({ "repoId": repo, "method": method, "params": params }));
    let (done, seen) = tokio::join!(asked, async {
        let q = next(rx, "moss/ask", |p| p["kind"] == "message" && p["text"].as_str().is_some_and(|t| t.starts_with("Room "))).await;
        k.call("ext.host.tell", json!({ "repoId": repo, "method": "moss/answer", "params": { "id": q["id"], "value": null } })).await.unwrap();
        serde_json::from_str::<Value>(&q["text"].as_str().unwrap()["Room ".len()..]).unwrap()
    });
    done.unwrap();
    seen
}

#[tokio::test(flavor = "multi_thread")]
async fn an_extension_that_keeps_your_sign_in_runs_in_a_room_of_its_own() {
    let k = kit();
    if node().is_none() {
        eprintln!("no Node.js here: the test has nothing to run");
        return;
    }
    let core = k.engine.core().clone();
    let home = core.home.clone();
    std::fs::create_dir_all(home.join(".ssh")).unwrap();
    std::fs::write(home.join(".ssh/id"), "secret").unwrap();
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(home.join(".claude/.credentials.json"), "{}").unwrap();
    let root = home.join("shop");
    std::fs::create_dir_all(&root).unwrap();
    let repo = core.repos.mount(&root).unwrap().0.id;
    core.repos.set(&repo, enigma_core::Scope::Write, true).unwrap();
    core.repos.set(&repo, enigma_core::Scope::Shell, true).unwrap();
    for (publisher, name, command, view) in [("anthropic", "claude-code", "claude.where", Some("claude.side")), ("acme", "other", "other.where", None)] {
        k.publish(room_manifest(publisher, name, command, view), &[("m.js", &room_code(name, command, view)), ("i.svg", "<svg/>")]);
        assert_eq!(k.call("ext.install", json!({ "id": format!("{publisher}.{name}") })).await.unwrap()["codeAllowed"], true);
    }

    let mut rx = core.bus.subscribe();
    let start = json!({ "repoId": repo, "theme": "dark", "settings": {} });
    assert_eq!(k.call("ext.host.start", start.clone()).await.unwrap(), json!({ "state": "on", "fresh": true }));
    // The screens get the status items of both rooms in one list.
    let status = next(&mut rx, "moss/status", |p| p["items"].as_array().is_some_and(|a| a.len() == 2)).await;
    let key_of = |text: &str| status["items"].as_array().unwrap().iter().find(|i| i["text"] == text).unwrap()["key"].clone();
    let ask = async |method: &str, params: Value| k.call("ext.host.ask", json!({ "repoId": repo, "method": method, "params": params })).await.map(|r| r["result"].clone());
    let ids: Vec<Value> = ask("moss/listCommands", json!({})).await.unwrap().as_array().unwrap().iter().map(|c| c["id"].clone()).collect();
    assert!(ids.contains(&json!("claude.where")) && ids.contains(&json!("other.where")), "{ids:?}");

    // Each runs in its own process, behind its own fence: only the room of the sign-in reads it.
    let own = room_of(&k, &mut rx, &repo, "moss/run", json!({ "command": "claude.where" })).await;
    let other = room_of(&k, &mut rx, &repo, "moss/run", json!({ "command": "other.where" })).await;
    assert_eq!((&own["sign"], &own["ssh"]), (&json!("yes"), &json!("EPERM")), "{own}");
    assert_eq!((&other["sign"], &other["ssh"]), (&json!("EPERM"), &json!("EPERM")), "{other}");
    assert_ne!(own["pid"], other["pid"]);
    // A status item runs in the room that shows it, and the answer finds the room that asked.
    let by_item = room_of(&k, &mut rx, &repo, "moss/runStatus", json!({ "key": key_of("claude-code") })).await;
    assert_eq!(by_item["pid"], own["pid"]);
    assert_eq!(room_of(&k, &mut rx, &repo, "moss/runStatus", json!({ "key": key_of("other") })).await["pid"], other["pid"]);
    // The page of a view comes from the room that has it, and a view that no room has has none.
    let views = ask("moss/views", json!({})).await.unwrap();
    assert_eq!(views.as_array().unwrap().iter().filter(|v| v["id"] == "claude.side").count(), 1, "{views}");
    assert!(ask("moss/webview", json!({ "view": "claude.side" })).await.unwrap()["url"].as_str().unwrap().starts_with("http://127.0.0.1:"));
    assert_eq!(ask("moss/webview", json!({ "view": "none" })).await.unwrap(), Value::Null);

    // The end of the home ends both rooms.
    k.call("ext.host.stop", json!({ "repoId": repo })).await.unwrap();
    next(&mut rx, "moss/host", |p| p["state"] == "off").await;
}
