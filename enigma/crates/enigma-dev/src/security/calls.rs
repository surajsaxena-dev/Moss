//! The calls of the security check: `security.consent`, `security.scan`, `security.get`,
//! `security.last` and `security.upgrade`. The steps and the findings of a check come as
//! "security.event" events.

use super::osv::valid_osv_id;
use super::service::{ScanPart, Security, valid_scan_id};
use enigma_core::{Confirm, Core, Ctx, EngineError, Registry, Result};
use serde::Deserialize;
use serde_json::{Value, json};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ConsentArgs {
    repo_id: String,
    #[serde(default)]
    allow: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct ScanArgs {
    repo_id: String,
    #[serde(default)]
    parts: Option<Vec<ScanPart>>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct GetArgs {
    scan_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct LastArgs {
    repo_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct UpgradeArgs {
    repo_id: String,
    finding_ids: Vec<String>,
}

/// One line of a dialog: no control character, no change of the writing direction, at most `max`
/// characters.
fn short(text: &str, max: usize) -> String {
    let clean: String = text
        .chars()
        .map(|c| if c.is_control() || matches!(c, '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}') { ' ' } else { c })
        .collect();
    let line = clean.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() > max { format!("{}…", line.chars().take(max - 1).collect::<String>()) } else { line }
}

/// Register the calls of this module. `Security::new` makes no request: the web client starts when a
/// check first needs it.
pub fn register(r: &mut Registry, core: &Arc<Core>) {
    register_with(r, core, Security::new(core));
}

pub(crate) fn register_with(r: &mut Registry, core: &Arc<Core>, svc: Arc<Security>) {
    {
        // A project that left the list takes its consent and its last result with it.
        let svc = svc.clone();
        core.on_repo_closed(move |repo_id, scope| {
            if scope.is_none() {
                svc.forget_repo(repo_id);
            }
        });
    }

    r.add("security.consent", {
        let svc = svc.clone();
        move |ctx: Ctx, a: ConsentArgs| {
            let svc = svc.clone();
            async move {
                let repo = svc.repo(&a.repo_id)?;
                if a.allow == Some(false) {
                    svc.revoke_consent(&repo.id);
                    return Ok(json!({ "repoId": repo.id, "granted": false }));
                }
                if !svc.has_consent(&repo.id) {
                    ctx.core
                        .ask(Confirm {
                            title: "Check the packages of a project".to_owned(),
                            message: [
                                format!("Send the names and versions of the packages of \"{}\" to OSV.dev?", short(&repo.name, 60)),
                                String::new(),
                                "OSV.dev is an open database of known vulnerabilities, run by Google. Moss sends only the names and the versions of the packages, also of private packages. No code and no paths leave the Mac.".to_owned(),
                            ]
                            .join("\n"),
                            action: "Allow".to_owned(),
                        })
                        .await?;
                    svc.grant_consent(&repo.id)?;
                }
                Ok(json!({ "repoId": repo.id, "granted": true }))
            }
        }
    });

    r.add("security.scan", {
        let svc = svc.clone();
        move |_ctx: Ctx, a: ScanArgs| {
            let svc = svc.clone();
            async move {
                let repo = svc.repo(&a.repo_id)?;
                if a.parts.as_ref().is_some_and(|p| p.is_empty() || p.len() > 3) {
                    return Err(EngineError::invalid("Choose one to three parts of the check."));
                }
                let scan_id = svc.scan(&repo, a.parts.as_deref())?;
                Ok(json!({ "scanId": scan_id }))
            }
        }
    });

    r.add("security.get", {
        let svc = svc.clone();
        move |_ctx: Ctx, a: GetArgs| {
            let svc = svc.clone();
            async move {
                if !valid_scan_id(&a.scan_id) {
                    return Err(EngineError::invalid("A check id looks like \"sc_ab12cd34ef56\"."));
                }
                let scan = svc.get(&a.scan_id)?;
                Ok(json!({ "scan": scan }))
            }
        }
    });

    r.add("security.last", {
        let svc = svc.clone();
        move |_ctx: Ctx, a: LastArgs| {
            let svc = svc.clone();
            async move {
                let repo = svc.repo(&a.repo_id)?;
                let scan: Value = match svc.last(&repo.id).await {
                    Some(s) => serde_json::to_value(s).map_err(|e| EngineError::internal(e.to_string()))?,
                    None => Value::Null,
                };
                Ok(json!({ "scan": scan }))
            }
        }
    });

    r.add("security.upgrade", {
        let svc = svc.clone();
        move |_ctx: Ctx, a: UpgradeArgs| {
            let svc = svc.clone();
            async move {
                let repo = svc.repo(&a.repo_id)?;
                if a.finding_ids.is_empty() || a.finding_ids.len() > 200 || !a.finding_ids.iter().all(|id| valid_osv_id(id)) {
                    return Err(EngineError::invalid("Give 1 to 200 ids of findings."));
                }
                let r: Result<_> = svc.upgrade(&repo, a.finding_ids).await;
                let r = r?;
                Ok(json!({ "changes": r.changes, "skipped": r.skipped }))
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::super::net::Net;
    use super::super::net::mock::{Reply, Seen, Server};
    use super::super::service::TestParts;
    use super::super::updates::{ProgramId, ToolProbe};
    use super::*;
    use enigma_core::bus::EventFrame;
    use enigma_core::store::MemoryKey;
    use enigma_core::{BoxFuture, Conn, CoreOptions, Engine, FixedHost, Repo};
    use std::path::{Path, PathBuf};
    use std::process::Command;
    use std::sync::Mutex;
    use std::time::Duration;
    use tempfile::TempDir;
    use tokio::sync::broadcast;

    // The fixture secrets are made at run time, so no scanner sees a token in this source.
    fn token() -> String {
        format!("ghp_{}", "a1B2c3D4".repeat(5))
    }

    const LODASH: &str = r#"{
      "id": "GHSA-aaaa-bbbb-cccc", "summary": "Prototype pollution in lodash", "aliases": ["CVE-2020-8203"],
      "severity": [{"type": "CVSS_V3", "score": "CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H"}],
      "affected": [{"package": {"ecosystem": "npm", "name": "lodash"},
        "ranges": [{"type": "SEMVER", "events": [{"introduced": "0"}, {"fixed": "4.17.21"}]}]}],
      "references": [{"type": "ADVISORY", "url": "https://github.com/advisories/GHSA-aaaa-bbbb-cccc"}]
    }"#;

    struct FakeProbe;

    impl ToolProbe for FakeProbe {
        fn installed(&self, id: ProgramId) -> BoxFuture<Option<String>> {
            let v = (id == ProgramId::ClaudeCode).then(|| "2.0.1".to_owned());
            Box::pin(async move { v })
        }
        fn extension_dirs(&self) -> Vec<PathBuf> {
            Vec::new()
        }
    }

    /// The server of OSV.dev and of the registries. `delay` makes the batch answer slow.
    fn handler(delay: Duration) -> impl Fn(&Seen) -> Reply + Send + Sync + 'static {
        move |r| {
            if r.path == "/v1/querybatch" {
                std::thread::sleep(delay);
                let body: Value = serde_json::from_str(&r.body).unwrap();
                let results: Vec<Value> = body["queries"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|q| match q["package"]["name"].as_str() {
                        Some("lodash") => json!({ "vulns": [{ "id": "GHSA-aaaa-bbbb-cccc" }] }),
                        Some("evil") => json!({ "vulns": [{ "id": "MAL-2024-1" }] }),
                        _ => json!({}),
                    })
                    .collect();
                return Reply::json(&json!({ "results": results }).to_string());
            }
            match r.path.as_str() {
                "/v1/vulns/GHSA-aaaa-bbbb-cccc" => Reply::json(LODASH),
                "/v1/vulns/MAL-2024-1" => Reply::json(r#"{"id":"MAL-2024-1","summary":"Malicious code in evil"}"#),
                "/@anthropic-ai/claude-code/latest" => Reply::json("{\"version\":\"2.0.5\"}"),
                _ => Reply::status(404),
            }
        }
    }

    struct Rig {
        engine: Engine,
        core: Arc<Core>,
        conn: Arc<Conn>,
        svc: Arc<Security>,
        repo: Repo,
        server: Server,
        events: tokio::sync::Mutex<broadcast::Receiver<EventFrame>>,
        project: TempDir,
        _data: TempDir,
    }

    impl Rig {
        async fn new(allow: bool) -> Rig {
            Rig::with(allow, Duration::ZERO).await
        }

        async fn with(allow: bool, delay: Duration) -> Rig {
            let project = tempfile::tempdir().unwrap();
            let data = tempfile::tempdir().unwrap();
            let core = Core::new(CoreOptions {
                data_dir: data.path().join("enigma"),
                home: data.path().join("home"),
                keys: Box::new(MemoryKey::random()),
                host: Arc::new(FixedHost::new(allow)),
            })
            .unwrap();
            let (repo, _) = core.repos.mount(project.path()).unwrap();
            let server = Server::start(handler(delay)).await;
            let svc = Security::for_test(
                &core,
                TestParts {
                    net: Arc::new(Net::local().unwrap()),
                    osv_base: server.base.clone(),
                    registry: (server.base.clone(), server.base.clone()),
                    probe: Arc::new(FakeProbe),
                },
            );
            let mut r = Registry::new();
            register_with(&mut r, &core, svc.clone());
            let events = tokio::sync::Mutex::new(core.bus.subscribe());
            Rig { engine: Engine::new(core.clone(), r), core, conn: Conn::new(), svc, repo, server, events, project, _data: data }
        }

        async fn call(&self, name: &str, args: Value) -> Result<Value> {
            self.engine.call(&self.conn, name, args).await
        }

        fn put(&self, rel: &str, text: &str) {
            let p = self.project.path().join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, text).unwrap();
        }

        fn id(&self) -> &str {
            &self.repo.id
        }

        /// The frames of one check, up to its end.
        async fn until_end(&self, scan_id: &str) -> Vec<Value> {
            let mut rx = self.events.lock().await;
            let mut frames = Vec::new();
            loop {
                let frame = tokio::time::timeout(Duration::from_secs(60), rx.recv()).await.expect("the check ends").unwrap();
                if frame.event != "security.event" || frame.data["id"] != scan_id {
                    continue;
                }
                let end = matches!(frame.data["kind"].as_str(), Some("done" | "error"));
                frames.push(frame.data);
                if end {
                    return frames;
                }
            }
        }

        async fn scan(&self, args: Value) -> String {
            self.call("security.scan", args).await.unwrap()["scanId"].as_str().unwrap().to_owned()
        }

        async fn allow_packages(&self) {
            assert_eq!(self.call("security.consent", json!({ "repoId": self.id() })).await.unwrap()["granted"], true);
        }
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .args(["-c", "user.name=T", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"])
            .args(args)
            .current_dir(dir)
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_CONFIG_SYSTEM", "/dev/null")
            .output()
            .unwrap();
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    const LOCK: &str = r#"{
  "lockfileVersion": 3,
  "packages": {
    "": { "name": "demo" },
    "node_modules/lodash": { "version": "4.17.15" },
    "node_modules/evil": { "version": "1.0.0" }
  }
}
"#;

    fn project(rig: &Rig) {
        rig.put("package.json", "{ \"name\": \"demo\", \"dependencies\": { \"lodash\": \"^4.17.15\", \"evil\": \"1.0.0\" } }\n");
        rig.put("package-lock.json", LOCK);
        rig.put("src/old.ts", &format!("export const t = '{}';\n", token()));
        rig.put(".env", "API_TOKEN=Zx9fQ3kLm82pVb7NwQ41\n");
        rig.put("keys/server.pem", "not a real key\n");
        let root = rig.project.path();
        git(root, &["init", "-q"]);
        git(root, &["add", "-A", "-f"]);
        git(root, &["commit", "-q", "-m", "first"]);
        git(root, &["rm", "-q", "--cached", "src/old.ts", ".env"]);
        std::fs::remove_file(root.join("src/old.ts")).unwrap();
        std::fs::remove_file(root.join(".env")).unwrap();
        rig.put("src/live.ts", &format!("export const live = '{}';\n", token()));
        git(root, &["add", "-A"]);
        git(root, &["commit", "-q", "-m", "second"]);
    }

    /// Collects what Moss logs, to check that no secret reaches a log.
    #[derive(Clone, Default)]
    struct Logs(Arc<Mutex<Vec<String>>>);

    impl tracing::Subscriber for Logs {
        fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
            true
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            struct V(String);
            impl tracing::field::Visit for V {
                fn record_debug(&mut self, f: &tracing::field::Field, v: &dyn std::fmt::Debug) {
                    self.0.push_str(&format!("{}={v:?} ", f.name()));
                }
            }
            let mut v = V(String::new());
            event.record(&mut v);
            self.0.lock().unwrap().push(v.0);
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }

    #[tokio::test]
    async fn consent_needs_a_dialog_and_lasts() {
        let yes = Rig::new(true).await;
        assert!(!yes.svc.has_consent(yes.id()));
        let out = yes.call("security.consent", json!({ "repoId": yes.id() })).await.unwrap();
        assert_eq!(out, json!({ "repoId": yes.id(), "granted": true }));
        assert!(yes.svc.has_consent(yes.id()));
        // A restart: another service on the same data keeps the consent.
        let again = Security::new(&yes.core);
        assert!(again.has_consent(yes.id()));
        // allow false ends it, with no dialog (a host that says no still ends it).
        let out = yes.call("security.consent", json!({ "repoId": yes.id(), "allow": false })).await.unwrap();
        assert_eq!(out["granted"], false);
        assert!(!yes.svc.has_consent(yes.id()));
        // The same call when the user says no in the dialog.
        let no = Rig::new(false).await;
        let e = no.call("security.consent", json!({ "repoId": no.id() })).await.unwrap_err();
        assert_eq!(e.code, "E_CONFIRM_DENIED");
        assert!(!no.svc.has_consent(no.id()));
        assert_eq!(no.call("security.consent", json!({ "repoId": no.id(), "allow": false })).await.unwrap()["granted"], false);
    }

    #[tokio::test]
    async fn refusals_of_the_calls() {
        let rig = Rig::new(true).await;
        for (name, args, code) in [
            ("security.consent", json!({ "repoId": "nope" }), "E_INVALID"),
            ("security.consent", json!({ "repoId": "r_zzzzzzzzzz" }), "E_NOT_FOUND"),
            ("security.consent", json!({ "repoId": rig.id(), "extra": 1 }), "E_INVALID"),
            ("security.scan", json!({ "repoId": "nope" }), "E_INVALID"),
            ("security.scan", json!({ "repoId": "r_zzzzzzzzzz" }), "E_NOT_FOUND"),
            ("security.scan", json!({ "repoId": rig.id(), "parts": [] }), "E_INVALID"),
            ("security.scan", json!({ "repoId": rig.id(), "parts": ["deps", "secrets", "updates", "deps"] }), "E_INVALID"),
            ("security.scan", json!({ "repoId": rig.id(), "parts": ["packages"] }), "E_INVALID"),
            ("security.get", json!({ "scanId": "x" }), "E_INVALID"),
            ("security.get", json!({ "scanId": "sc_abcdef123456" }), "E_NOT_FOUND"),
            ("security.last", json!({ "repoId": "nope" }), "E_INVALID"),
            ("security.last", json!({ "repoId": "r_zzzzzzzzzz" }), "E_NOT_FOUND"),
            ("security.upgrade", json!({ "repoId": rig.id(), "findingIds": [] }), "E_INVALID"),
            ("security.upgrade", json!({ "repoId": rig.id(), "findingIds": ["bad id"] }), "E_INVALID"),
            ("security.upgrade", json!({ "repoId": rig.id(), "findingIds": ["GHSA-1"] }), "E_NOT_FOUND"),
            ("security.upgrade", json!({ "repoId": "r_zzzzzzzzzz", "findingIds": ["GHSA-1"] }), "E_NOT_FOUND"),
        ] {
            let e = rig.call(name, args.clone()).await.unwrap_err();
            assert_eq!(e.code, code, "{name} {args}: {}", e.message);
        }
        // No result yet.
        assert_eq!(rig.call("security.last", json!({ "repoId": rig.id() })).await.unwrap(), json!({ "scan": null }));
    }

    #[tokio::test]
    async fn the_package_check_needs_the_consent_the_others_do_not() {
        let rig = Rig::new(true).await;
        rig.put("package-lock.json", LOCK);
        let e = rig.call("security.scan", json!({ "repoId": rig.id() })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
        let details = e.details.unwrap();
        assert_eq!(details, json!({ "consent": "needed", "scope": "osv", "repoId": rig.id() }));
        let e = rig.call("security.scan", json!({ "repoId": rig.id(), "parts": ["updates", "deps"] })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
        // Nothing went to the server.
        assert!(rig.server.requests().is_empty());
        // The secrets and the updates need no consent.
        let id = rig.scan(json!({ "repoId": rig.id(), "parts": ["secrets", "updates"] })).await;
        let frames = rig.until_end(&id).await;
        assert_eq!(frames.last().unwrap()["kind"], "done");
        let scan = rig.call("security.get", json!({ "scanId": id })).await.unwrap()["scan"].clone();
        assert_eq!(scan["state"], "done");
        assert_eq!(scan["parts"], json!(["secrets", "updates"]));
        assert!(scan["deps"].is_null() && scan["secrets"]["git"] == false);
        assert!(rig.server.requests().iter().all(|r| r.path != "/v1/querybatch"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_full_check_gives_findings_events_and_a_last_result_without_any_secret() {
        static LOGS: std::sync::OnceLock<Logs> = std::sync::OnceLock::new();
        let logs = LOGS.get_or_init(Logs::default).clone();
        let logging = tracing::subscriber::set_global_default(logs.clone()).is_ok();
        let rig = Rig::new(true).await;
        project(&rig);
        rig.allow_packages().await;
        let id = rig.scan(json!({ "repoId": rig.id() })).await;
        assert!(id.starts_with("sc_") && valid_scan_id(&id));
        let frames = rig.until_end(&id).await;
        let end = frames.last().unwrap();
        assert_eq!(end["kind"], "done");
        assert_eq!(end["state"], "done");
        assert_eq!(end["repoId"], rig.id());
        // The steps come in order: each part runs, then ends.
        let steps: Vec<(String, String)> = frames
            .iter()
            .filter(|f| f["kind"] == "step")
            .map(|f| (f["part"].as_str().unwrap().to_owned(), f["state"].as_str().unwrap().to_owned()))
            .collect();
        assert_eq!(steps.first().unwrap(), &("deps".to_owned(), "running".to_owned()));
        for part in ["deps", "secrets", "updates"] {
            assert!(steps.contains(&(part.to_owned(), "done".to_owned())), "{part}: {steps:?}");
        }
        let finding_parts: Vec<&str> = frames.iter().filter(|f| f["kind"] == "finding").map(|f| f["part"].as_str().unwrap()).collect();
        assert!(finding_parts.contains(&"deps") && finding_parts.contains(&"secrets") && finding_parts.contains(&"updates"), "{finding_parts:?}");

        let scan = rig.call("security.get", json!({ "scanId": id })).await.unwrap()["scan"].clone();
        assert_eq!(scan["state"], "done");
        assert_eq!(scan["repoId"], rig.id());
        assert_eq!(scan["parts"], json!(["deps", "secrets", "updates"]));
        assert!(scan["endedAt"].is_string() && scan["message"].is_null());
        // deps: the malicious package first, then by severity.
        let deps = &scan["deps"];
        assert_eq!(deps["files"], json!(["package-lock.json"]));
        assert_eq!(deps["packages"], 2);
        assert_eq!(deps["truncated"], false);
        let found: Vec<(&str, &str, bool)> = deps["findings"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| (f["id"].as_str().unwrap(), f["severity"].as_str().unwrap(), f["malicious"].as_bool().unwrap()))
            .collect();
        assert_eq!(found, [("MAL-2024-1", "critical", true), ("GHSA-aaaa-bbbb-cccc", "critical", false)]);
        let lodash = &deps["findings"][1];
        assert_eq!(lodash["fixed"], "4.17.21");
        assert_eq!(lodash["package"], json!({ "ecosystem": "npm", "name": "lodash", "version": "4.17.15", "file": "package-lock.json" }));
        assert_eq!(lodash["aliases"], json!(["CVE-2020-8203"]));
        // secrets: the tree, the tracked secret file, and the history.
        let secrets = &scan["secrets"];
        assert_eq!((secrets["git"].clone(), secrets["commits"].clone()), (json!(true), json!(2)));
        let list = secrets["findings"].as_array().unwrap();
        let has = |kind: &str, place: &str, path: &str| list.iter().any(|f| f["kind"] == kind && f["where"] == place && f["path"] == path);
        assert!(has("github-token", "tree", "src/live.ts"), "{list:?}");
        assert!(has("secret-file", "tree", "keys/server.pem"), "{list:?}");
        assert!(has("github-token", "history", "src/old.ts"), "{list:?}");
        assert!(has("secret-file", "history", ".env"), "{list:?}");
        let old = list.iter().find(|f| f["path"] == "src/old.ts").unwrap();
        assert_eq!(old["line"], 1);
        assert_eq!(old["commit"].as_str().map(str::len), Some(40));
        assert_eq!(old["preview"], "ghp_…D4");
        assert!(list.iter().all(|f| f["id"].as_str().unwrap().starts_with("sec_")));
        // updates: Claude Code has a new version; the others are not installed.
        let tools = scan["updates"].as_array().unwrap();
        let claude = tools.iter().find(|t| t["id"] == "claude-code").unwrap();
        assert_eq!((claude["installed"].clone(), claude["latest"].clone(), claude["update"].clone()), (json!("2.0.1"), json!("2.0.5"), json!(true)));
        // counts
        let counts = &scan["counts"];
        assert_eq!(counts["packages"], 2);
        assert_eq!(counts["problems"], 2);
        assert_eq!(counts["malicious"], 1);
        assert_eq!(counts["critical"], 2);
        assert_eq!(counts["high"], 0);
        assert_eq!(counts["secrets"], list.len());
        assert_eq!(counts["updates"], 1);
        // Moss sent only names, ecosystems and versions to OSV.dev.
        let batch = rig.server.requests().into_iter().find(|r| r.path == "/v1/querybatch").unwrap();
        assert!(!batch.body.contains("package-lock.json") && !batch.body.contains("demo") && !batch.body.contains(&token()));
        // The last result is the same, and a new check of one part keeps the others.
        let last = rig.call("security.last", json!({ "repoId": rig.id() })).await.unwrap()["scan"].clone();
        assert_eq!(last["id"], id);
        assert_eq!(last["counts"], scan["counts"]);
        assert_eq!(last["deps"], scan["deps"]);

        // No result, event or log holds a secret.
        let all = serde_json::to_string(&json!({ "scan": scan, "last": last, "frames": frames })).unwrap();
        assert!(!all.contains(&token()) && !all.contains("Zx9fQ3kLm82pVb7NwQ41"), "a secret is in a result");
        if logging {
            let logged = logs.0.lock().unwrap().join("\n");
            assert!(!logged.contains(&token()) && !logged.contains("Zx9fQ3kLm82pVb7NwQ41"), "a secret is in a log");
        }

        // The upgrade: a bump of package.json for lodash, and a reason for the malicious package.
        let ids = json!([lodash["id"], "MAL-2024-1", "GHSA-none"]);
        let up = rig.call("security.upgrade", json!({ "repoId": rig.id(), "findingIds": ids })).await.unwrap();
        let changes = up["changes"].as_array().unwrap();
        assert_eq!(changes.len(), 1);
        assert_eq!(changes[0]["path"], "package.json");
        assert!(changes[0]["diff"].as_str().unwrap().contains("+{ \"name\": \"demo\", \"dependencies\": { \"lodash\": \"^4.17.21\""), "{}", changes[0]["diff"]);
        assert_eq!(changes[0]["isNew"], false);
        let skipped = up["skipped"].as_array().unwrap();
        assert!(skipped.iter().any(|s| s["findingId"] == "MAL-2024-1" && s["reason"].as_str().unwrap().contains("malicious")));
        assert!(skipped.iter().any(|s| s["findingId"] == "GHSA-none"));
        // Nothing changed on the disk.
        let on_disk = std::fs::read_to_string(rig.project.path().join("package.json")).unwrap();
        assert!(on_disk.contains("^4.17.15"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn one_check_of_a_project_at_a_time() {
        let rig = Rig::with(true, Duration::from_millis(1500)).await;
        rig.put("package-lock.json", LOCK);
        rig.allow_packages().await;
        let first = rig.scan(json!({ "repoId": rig.id(), "parts": ["deps"] })).await;
        let e = rig.call("security.scan", json!({ "repoId": rig.id(), "parts": ["secrets"] })).await.unwrap_err();
        assert_eq!(e.code, "E_BUSY");
        assert_eq!(e.details.unwrap()["scanId"], first);
        rig.until_end(&first).await;
        // A check that ended frees the project.
        let second = rig.scan(json!({ "repoId": rig.id(), "parts": ["secrets"] })).await;
        assert_ne!(first, second);
        rig.until_end(&second).await;
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn ending_the_consent_stops_a_running_package_check() {
        let rig = Rig::with(true, Duration::from_secs(3)).await;
        rig.put("package-lock.json", LOCK);
        rig.allow_packages().await;
        let id = rig.scan(json!({ "repoId": rig.id(), "parts": ["deps"] })).await;
        // Wait until OSV.dev has the question, then end the consent while it thinks.
        for _ in 0..600 {
            if rig.server.requests().iter().any(|r| r.path == "/v1/querybatch") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        rig.call("security.consent", json!({ "repoId": rig.id(), "allow": false })).await.unwrap();
        let frames = rig.until_end(&id).await;
        let end = frames.last().unwrap();
        assert_eq!((end["kind"].as_str(), end["state"].as_str(), end["code"].as_str()), (Some("error"), Some("cancelled"), Some("E_CANCELLED")));
        let scan = rig.call("security.get", json!({ "scanId": id })).await.unwrap()["scan"].clone();
        assert_eq!(scan["state"], "cancelled");
        assert_eq!(scan["message"], "The check stopped.");
        // A stopped check leaves no last result.
        assert!(rig.call("security.last", json!({ "repoId": rig.id() })).await.unwrap()["scan"].is_null());
    }

    #[tokio::test]
    async fn a_project_that_leaves_the_list_takes_its_consent_and_result_with_it() {
        let rig = Rig::new(true).await;
        rig.put("package-lock.json", "{ \"lockfileVersion\": 3, \"packages\": {} }\n");
        rig.allow_packages().await;
        let id = rig.scan(json!({ "repoId": rig.id(), "parts": ["deps", "secrets"] })).await;
        rig.until_end(&id).await;
        assert!(rig.call("security.last", json!({ "repoId": rig.id() })).await.unwrap()["scan"].is_object());
        // A check of a lockfile with no package says so, and asks OSV.dev nothing.
        let scan = rig.call("security.get", json!({ "scanId": id })).await.unwrap()["scan"].clone();
        assert_eq!(scan["steps"][0]["message"], "No lockfile names a package.");
        assert!(rig.server.requests().is_empty());
        rig.core.repo_closed(rig.id(), None);
        assert!(!rig.svc.has_consent(rig.id()));
        assert!(rig.call("security.last", json!({ "repoId": rig.id() })).await.unwrap()["scan"].is_null());
        assert_eq!(rig.call("security.get", json!({ "scanId": id })).await.unwrap_err().code, "E_NOT_FOUND");
    }

    #[tokio::test]
    async fn a_part_that_fails_does_not_stop_the_others() {
        // OSV.dev answers with an error: the packages part fails, the secrets part is done.
        let rig = Rig::new(true).await;
        let broken = Server::start(|_| Reply::status(503)).await;
        let svc = Security::for_test(
            &rig.core,
            TestParts {
                net: Arc::new(Net::local().unwrap()),
                osv_base: broken.base.clone(),
                registry: (broken.base.clone(), broken.base.clone()),
                probe: Arc::new(FakeProbe),
            },
        );
        let mut r = Registry::new();
        register_with(&mut r, &rig.core, svc);
        let engine = Engine::new(rig.core.clone(), r);
        rig.put("package-lock.json", LOCK);
        rig.allow_packages().await;
        let out = engine.call(&rig.conn, "security.scan", json!({ "repoId": rig.id(), "parts": ["deps", "secrets"] })).await.unwrap();
        let id = out["scanId"].as_str().unwrap().to_owned();
        let frames = rig.until_end(&id).await;
        assert_eq!(frames.last().unwrap()["kind"], "done");
        let scan = engine.call(&rig.conn, "security.get", json!({ "scanId": id })).await.unwrap()["scan"].clone();
        assert_eq!(scan["state"], "done");
        assert_eq!(scan["steps"][0]["state"], "failed");
        assert_eq!(scan["steps"][0]["message"], "OSV.dev answered 503.");
        assert_eq!(scan["steps"][1]["state"], "done");
        // The result keeps only the part that ended well.
        let last = engine.call(&rig.conn, "security.last", json!({ "repoId": rig.id() })).await.unwrap()["scan"].clone();
        assert_eq!(last["parts"], json!(["secrets"]));
        // Only failed parts: the check failed, and no result is kept.
        let id2 = engine.call(&rig.conn, "security.scan", json!({ "repoId": rig.id(), "parts": ["deps"] })).await.unwrap()["scanId"].as_str().unwrap().to_owned();
        let frames = rig.until_end(&id2).await;
        let end = frames.last().unwrap();
        assert_eq!((end["kind"].as_str(), end["state"].as_str()), (Some("error"), Some("failed")));
        assert_eq!(end["message"], "OSV.dev answered 503.");
        let last = engine.call(&rig.conn, "security.last", json!({ "repoId": rig.id() })).await.unwrap()["scan"].clone();
        assert_eq!(last["id"], id);
    }
}
