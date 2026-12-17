//! Terminals with real shells: /bin/sh for the most, zsh and bash for the marks.

use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Ctx, Engine, EngineError, EventFrame, FixedHost, Registry, Scope};
use enigma_term::{TaskSpec, Terms};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::broadcast;

const WAIT: Duration = Duration::from_secs(20);

struct Rig {
    dir: tempfile::TempDir,
    engine: Engine,
    terms: Arc<Terms>,
    conn: Arc<Conn>,
    repo_id: String,
    root: PathBuf,
    rx: broadcast::Receiver<EventFrame>,
    events: Vec<EventFrame>,
    /// The text that each connection got for each terminal.
    out: HashMap<(u64, String), String>,
    /// The characters (UTF-16 units) that each connection got for each terminal.
    chars: HashMap<(u64, String), usize>,
}

fn rig_with(shell_consent: bool) -> Rig {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    let project = dir.path().join("shop");
    std::fs::create_dir(&project).unwrap();
    let core = Core::new(CoreOptions {
        data_dir: dir.path().join("data"),
        home,
        keys: Box::new(MemoryKey::random()),
        host: Arc::new(FixedHost::new(true)),
    })
    .unwrap();
    let mut r = Registry::new();
    enigma_core::sys::register(&mut r);
    let terms = enigma_term::register(&mut r, &core);
    let rx = core.bus.subscribe();
    let (repo, _) = core.repos.mount(&project).unwrap();
    if shell_consent {
        core.repos.set(&repo.id, Scope::Shell, true).unwrap();
    }
    let engine = Engine::new(core, r);
    Rig {
        dir,
        engine,
        terms,
        conn: Conn::new(),
        repo_id: repo.id,
        root: repo.root,
        rx,
        events: Vec::new(),
        out: HashMap::new(),
        chars: HashMap::new(),
    }
}

fn rig() -> Rig {
    rig_with(true)
}

fn text_len(s: &str) -> usize {
    s.encode_utf16().count()
}

impl Rig {
    async fn call_as(&self, conn: &Arc<Conn>, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(conn, name, args).await
    }

    async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.call_as(&self.conn.clone(), name, args).await
    }

    async fn ok(&self, name: &str, args: Value) -> Value {
        self.call(name, args).await.unwrap_or_else(|e| panic!("{name} failed: {e}"))
    }

    async fn err(&self, name: &str, args: Value) -> EngineError {
        match self.call(name, args).await {
            Ok(v) => panic!("{name} should fail, it gave {v}"),
            Err(e) => e,
        }
    }

    /// Open a terminal of the shell `shell` ("sh"), 80 columns and 24 rows. Gives its id.
    async fn open(&self, shell: &str) -> String {
        let r = self
            .ok("term.open", json!({ "repoId": self.repo_id, "cols": 80, "rows": 24, "shell": shell }))
            .await;
        r["terminal"]["id"].as_str().unwrap().to_owned()
    }

    async fn input(&self, id: &str, data: &str) {
        self.ok("term.input", json!({ "repoId": self.repo_id, "id": id, "data": data })).await;
    }

    fn ingest(&mut self, frame: EventFrame) {
        if frame.event == "term.data" {
            let id = frame.data["id"].as_str().unwrap_or_default().to_owned();
            let data = frame.data["data"].as_str().unwrap_or_default();
            let conns: Vec<u64> = frame.to.as_deref().map(<[u64]>::to_vec).unwrap_or_default();
            for conn in conns {
                self.out.entry((conn, id.clone())).or_default().push_str(data);
                *self.chars.entry((conn, id.clone())).or_default() += text_len(data);
            }
        }
        self.events.push(frame);
    }

    /// Read events until `done` is true. Panics after 20 seconds.
    async fn wait(&mut self, what: &str, done: impl Fn(&Rig) -> bool) {
        let end = Instant::now() + WAIT;
        loop {
            if done(self) {
                return;
            }
            let left = end.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Ok(frame)) => self.ingest(frame),
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(broadcast::error::RecvError::Closed)) => panic!("the bus closed while waiting for {what}"),
                Err(_) => {
                    let names: Vec<&str> = self.events.iter().rev().take(8).map(|e| e.event.as_str()).collect();
                    let tails: Vec<String> = self
                        .out
                        .iter()
                        .map(|(k, v)| format!("{k:?}: {:?}", &v[v.len().saturating_sub(300)..]))
                        .collect();
                    panic!("timeout while waiting for {what}; last events {names:?}; output {tails:?}");
                }
            }
        }
    }

    /// Read what arrives in the next `ms` milliseconds.
    async fn settle(&mut self, ms: u64) {
        let end = Instant::now() + Duration::from_millis(ms);
        loop {
            let left = end.saturating_duration_since(Instant::now());
            match tokio::time::timeout(left, self.rx.recv()).await {
                Ok(Ok(frame)) => self.ingest(frame),
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                _ => return,
            }
        }
    }

    fn text_of(&self, conn: u64, id: &str) -> String {
        self.out.get(&(conn, id.to_owned())).cloned().unwrap_or_default()
    }

    fn text(&self, id: &str) -> String {
        self.text_of(self.conn.id, id)
    }

    async fn wait_text(&mut self, id: &str, needle: &str) {
        let (conn, id2, needle2) = (self.conn.id, id.to_owned(), needle.to_owned());
        self.wait(&format!("{needle:?} in the output"), move |r| r.text_of(conn, &id2).contains(&needle2)).await;
    }

    fn named(&self, event: &str) -> Vec<&EventFrame> {
        self.events.iter().filter(|e| e.event == event).collect()
    }

    async fn wait_event(&mut self, event: &'static str, id: &str) -> Value {
        let id2 = id.to_owned();
        self.wait(event, move |r| r.events.iter().any(|e| e.event == event && e.data["id"] == id2.as_str())).await;
        self.events.iter().find(|e| e.event == event && e.data["id"] == id).unwrap().data.clone()
    }

    fn terminal(&self, list: &Value, id: &str) -> Value {
        list["terminals"].as_array().unwrap().iter().find(|t| t["id"] == id).cloned().unwrap_or(Value::Null)
    }
}

fn pid_alive(pid: i64) -> bool {
    // SAFETY: signal 0 only checks that the process is there.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

async fn wait_dead(pid: i64, what: &str) {
    let end = Instant::now() + Duration::from_secs(10);
    while pid_alive(pid) {
        assert!(Instant::now() < end, "{what} (pid {pid}) is still alive");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
}

/// The number after `marker` in the text ("PID:1234").
fn number_after(text: &str, marker: &str) -> Option<i64> {
    let at = text.find(marker)? + marker.len();
    let digits: String = text[at..].chars().take_while(char::is_ascii_digit).collect();
    digits.parse().ok()
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shell_runs_commands_resizes_and_closes() {
    let mut rig = rig();
    let opened = rig
        .ok("term.open", json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh", "truecolor": true }))
        .await;
    let t = &opened["terminal"];
    let id = t["id"].as_str().unwrap().to_owned();
    assert!(id.starts_with("t_") && id.len() == 12, "{id}");
    assert_eq!(t["repoId"], rig.repo_id.as_str());
    assert_eq!(t["state"], "running");
    assert_eq!((t["shell"].as_str(), t["title"].as_str(), t["kind"].as_str()), (Some("sh"), Some("sh"), Some("shell")));
    assert_eq!((t["cwd"].as_str(), t["cols"].as_u64(), t["rows"].as_u64()), (Some(""), Some(80), Some(24)));
    assert!(t["pid"].as_i64().unwrap() > 1);
    assert!(t["exitCode"].is_null() && t["command"].is_null() && t["task"].is_null());
    assert_eq!(t["marks"], false);
    assert!(t["startedAt"].as_str().unwrap().ends_with('Z'));
    assert_eq!((opened["scrollback"].as_str(), opened["seq"].as_u64()), (Some(""), Some(0)));
    let pid = t["pid"].as_i64().unwrap();

    rig.wait_event("term.opened", &id).await;
    let ev = rig.named("term.opened")[0].data.clone();
    assert_eq!((ev["repoId"].as_str(), ev["shell"].as_str(), ev["kind"].as_str()), (Some(rig.repo_id.as_str()), Some("sh"), Some("shell")));

    rig.input(&id, "echo hello-$((40+2))\n").await;
    rig.wait_text(&id, "\r\nhello-42\r\n").await;

    // A resize reaches the shell.
    rig.ok("term.resize", json!({ "repoId": rig.repo_id, "id": id, "cols": 100, "rows": 30 })).await;
    rig.input(&id, "stty size\n").await;
    rig.wait_text(&id, "\r\n30 100\r\n").await;
    let list = rig.ok("term.list", json!({})).await;
    let listed = rig.terminal(&list, &id);
    assert_eq!((listed["cols"].as_u64(), listed["rows"].as_u64()), (Some(100), Some(30)));

    // The chunks have numbers 1, 2, 3, ...
    let seqs: Vec<u64> = rig.named("term.data").iter().map(|e| e.data["seq"].as_u64().unwrap()).collect();
    assert!(!seqs.is_empty());
    assert!(seqs.iter().enumerate().all(|(i, s)| *s == i as u64 + 1), "{seqs:?}");

    // Close: stopped, exit, closed. The shell is gone.
    let closed = rig.ok("term.close", json!({ "repoId": rig.repo_id, "id": id })).await;
    assert_eq!(closed, json!({ "closed": true }));
    let stopped = rig.wait_event("term.stopped", &id).await;
    assert!(stopped["exitCode"].is_null());
    let exit = rig.wait_event("term.exit", &id).await;
    assert_eq!((exit["repoId"].as_str(), exit["kind"].as_str()), (Some(rig.repo_id.as_str()), Some("shell")));
    rig.wait_event("term.closed", &id).await;
    wait_dead(pid, "the shell").await;
    let list = rig.ok("term.list", json!({})).await;
    assert!(list["terminals"].as_array().unwrap().is_empty());
    assert_eq!(rig.err("term.input", json!({ "repoId": rig.repo_id, "id": id, "data": "x" })).await.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread")]
async fn text_goes_both_ways_as_utf8() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    rig.input(&id, "printf 'h\\303\\251llo \\342\\202\\254 \\360\\237\\230\\200\\n'\n").await;
    rig.wait_text(&id, "\r\nhéllo € 😀\r\n").await;
    rig.input(&id, "echo wörld-✓-$((1+1))\n").await;
    rig.wait_text(&id, "\r\nwörld-✓-2\r\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_shell_starts_in_the_project_or_a_folder_of_it() {
    let mut rig = rig();
    std::fs::create_dir_all(rig.root.join("sub dir/deep")).unwrap();
    std::fs::write(rig.root.join("file.txt"), "x").unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(outside.path(), rig.root.join("out")).unwrap();

    let id = rig.open("sh").await;
    rig.input(&id, "echo here:$(pwd -P):end\n").await;
    rig.wait_text(&id, &format!("\r\nhere:{}:end\r\n", rig.root.display())).await;

    let r = rig
        .ok("term.open", json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh", "cwd": "sub dir/deep" }))
        .await;
    assert_eq!(r["terminal"]["cwd"], "sub dir/deep");
    let id2 = r["terminal"]["id"].as_str().unwrap().to_owned();
    rig.input(&id2, "echo here:$(pwd -P):end\n").await;
    rig.wait_text(&id2, &format!("\r\nhere:{}:end\r\n", rig.root.join("sub dir/deep").display())).await;

    let args = |cwd: &str| json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh", "cwd": cwd });
    for bad in ["../x", "/etc", "a//b", "./sub dir", "out", "out/x"] {
        assert_eq!(rig.err("term.open", args(bad)).await.code, "E_PATH", "{bad}");
    }
    assert_eq!(rig.err("term.open", args("file.txt")).await.code, "E_PATH");
    assert_eq!(rig.err("term.open", args("missing")).await.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_shell_gets_a_clean_environment() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    rig.input(&id, "env\n").await;
    rig.input(&id, "echo ENV-END-$((1+1))\n").await;
    rig.wait_text(&id, "\r\nENV-END-2\r\n").await;
    let text = rig.text(&id);
    let names: Vec<&str> = text
        .split("\r\n")
        .filter_map(|l| l.split_once('='))
        .map(|(k, _)| k)
        .filter(|k| !k.is_empty() && k.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
        .collect();
    // What the test process has, and the shell must not get.
    let own: Vec<String> = std::env::vars().map(|(k, _)| k).collect();
    assert!(own.iter().any(|k| k == "CARGO_MANIFEST_DIR"));
    let allowed = [
        "HOME", "USER", "LOGNAME", "PATH", "LANG", "TMPDIR", "SSH_AUTH_SOCK", "__CF_USER_TEXT_ENCODING", "EDITOR",
        "VISUAL", "XDG_RUNTIME_DIR", "SHELL", "TERM", "COLORTERM", "TERM_PROGRAM", "TERM_PROGRAM_VERSION",
        // The shell makes these itself.
        "PWD", "OLDPWD", "SHLVL", "_", "MANPATH", "PS1", "PS2", "PS4", "IFS", "OPTIND", "MAIL", "MAILCHECK",
    ];
    for name in &names {
        assert!(allowed.contains(name) || name.starts_with("LC_"), "the shell has {name}");
    }
    for name in own.iter().filter(|k| !allowed.contains(&k.as_str()) && !k.starts_with("LC_")) {
        assert!(!names.contains(&name.as_str()), "{name} of Enigma reached the shell");
    }
    assert!(text.contains("\r\nTERM=xterm-256color\r\n"));
    assert!(text.contains("\r\nCOLORTERM=truecolor\r\n"));
    assert!(text.contains(&format!("\r\nHOME={}\r\n", rig.dir.path().join("home").display())));
    assert!(text.contains("\r\nTERM_PROGRAM=Moss\r\n"));

    // With no WebGL on the screen: 256 colors only.
    let r = rig
        .ok("term.open", json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh", "truecolor": false }))
        .await;
    let id2 = r["terminal"]["id"].as_str().unwrap().to_owned();
    rig.input(&id2, "echo color-[${COLORTERM-none}]\n").await;
    rig.wait_text(&id2, "\r\ncolor-[none]\r\n").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn bad_arguments_are_refused() {
    let rig = rig();
    let id = rig.open("sh").await;
    let r = &rig.repo_id;
    let open = |extra: Value| {
        let mut a = json!({ "repoId": r, "cols": 80, "rows": 24 });
        for (k, v) in extra.as_object().unwrap() {
            a[k] = v.clone();
        }
        a
    };
    // Open.
    for bad in [
        json!({ "cols": 1 }),
        json!({ "cols": 501 }),
        json!({ "cols": 80.5 }),
        json!({ "rows": 0 }),
        json!({ "rows": 301 }),
        json!({ "cols": "80" }),
        json!({ "shell": "fish" }),
        json!({ "truecolor": "yes" }),
        json!({ "extra": 1 }),
        json!({ "repoId": "r_x" }),
        json!({ "repoId": "nope" }),
    ] {
        assert_eq!(rig.err("term.open", open(bad.clone())).await.code, "E_INVALID", "{bad}");
    }
    assert_eq!(rig.err("term.open", json!({ "repoId": r, "rows": 24 })).await.code, "E_INVALID");
    // An unknown project is not found.
    assert_eq!(rig.err("term.open", open(json!({ "repoId": "r_abcdefghij" }))).await.code, "E_NOT_FOUND");
    // Input: 1 to 65536 characters, a known terminal.
    let input = |data: Value| json!({ "repoId": r, "id": id, "data": data });
    assert_eq!(rig.err("term.input", input(json!(""))).await.code, "E_INVALID");
    assert_eq!(rig.err("term.input", input(json!("a".repeat(65537)))).await.code, "E_INVALID");
    assert_eq!(rig.err("term.input", input(json!(5))).await.code, "E_INVALID");
    // The limit counts UTF-16 units, as the screens do: this is 65538 of them in 32769 characters.
    assert_eq!(rig.err("term.input", input(json!("😀".repeat(32769)))).await.code, "E_INVALID");
    rig.ok("term.input", input(json!("a".repeat(65536)))).await;
    rig.ok("term.input", input(json!("\u{3}"))).await;
    // Ids.
    for bad in ["x", "t_abc", "t_ABCDEFGH", "t_abcdefghijklmnopqrstu", "r_abcdefghij"] {
        for call in ["term.attach", "term.detach", "term.close"] {
            assert_eq!(rig.err(call, json!({ "repoId": r, "id": bad })).await.code, "E_INVALID", "{call} {bad}");
        }
    }
    assert_eq!(rig.err("term.attach", json!({ "repoId": r, "id": "t_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.detach", json!({ "repoId": r, "id": "t_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.close", json!({ "repoId": r, "id": "t_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.input", json!({ "repoId": r, "id": "t_zzzzzzzzzz", "data": "x" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.resize", json!({ "repoId": r, "id": "t_zzzzzzzzzz", "cols": 80, "rows": 24 })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.ack", json!({ "repoId": r, "id": "t_zzzzzzzzzz", "chars": 5 })).await.code, "E_NOT_FOUND");
    // Resize and ack.
    for bad in [json!({ "cols": 1, "rows": 24 }), json!({ "cols": 80, "rows": 301 }), json!({ "cols": 80 })] {
        let mut a = json!({ "repoId": r, "id": id });
        for (k, v) in bad.as_object().unwrap() {
            a[k] = v.clone();
        }
        assert_eq!(rig.err("term.resize", a).await.code, "E_INVALID");
    }
    for bad in [json!(0), json!(-5), json!(64 * 1024 * 1024 + 1), json!(1.5), json!("5")] {
        assert_eq!(rig.err("term.ack", json!({ "repoId": r, "id": id, "chars": bad })).await.code, "E_INVALID", "{bad}");
    }
    rig.ok("term.ack", json!({ "repoId": r, "id": id, "chars": 1 })).await;
    rig.ok("term.ack", json!({ "repoId": r, "id": id, "chars": 64 * 1024 * 1024 })).await;
    // List.
    assert_eq!(rig.err("term.list", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("term.list", json!({ "x": 1 })).await.code, "E_INVALID");
    // A terminal of a project is not reachable with the id of another project.
    let other = tempfile::tempdir().unwrap();
    let engine_core = rig.engine.core();
    let (other_repo, _) = engine_core.repos.mount(other.path()).unwrap();
    engine_core.repos.set(&other_repo.id, Scope::Shell, true).unwrap();
    for call in ["term.attach", "term.detach", "term.close"] {
        assert_eq!(rig.err(call, json!({ "repoId": other_repo.id, "id": id })).await.code, "E_NOT_FOUND", "{call}");
    }
    assert_eq!(rig.err("term.input", json!({ "repoId": other_repo.id, "id": id, "data": "x" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.resize", json!({ "repoId": other_repo.id, "id": id, "cols": 80, "rows": 24 })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("term.ack", json!({ "repoId": other_repo.id, "id": id, "chars": 1 })).await.code, "E_NOT_FOUND");
    let none = rig.ok("term.list", json!({ "repoId": other_repo.id })).await;
    assert!(none["terminals"].as_array().unwrap().is_empty());
    let mine = rig.ok("term.list", json!({ "repoId": rig.repo_id })).await;
    assert_eq!(mine["terminals"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_terminal_needs_the_consent_shell() {
    let mut rig = rig_with(false);
    let args = json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh" });
    let e = rig.err("term.open", args.clone()).await;
    assert_eq!(e.code, "E_DENIED");
    let d = e.details.unwrap();
    assert_eq!(d, json!({ "consent": "needed", "scope": "shell", "repoId": rig.repo_id }));
    assert!(rig.terms.running() == 0);
    // The consent of "write" is not enough.
    rig.ok("repo.allow", json!({ "repoId": rig.repo_id, "scope": "write" })).await;
    assert_eq!(rig.err("term.open", args.clone()).await.code, "E_DENIED");
    // With "shell" it opens.
    rig.ok("repo.allow", json!({ "repoId": rig.repo_id, "scope": "shell" })).await;
    let id = rig.open("sh").await;
    rig.input(&id, "echo ok-$((1+1))\n").await;
    rig.wait_text(&id, "\r\nok-2\r\n").await;
    // Without it, attach and input are refused. Listing needs no consent.
    rig.ok("repo.revoke", json!({ "repoId": rig.repo_id, "scope": "shell" })).await;
    let e = rig.err("term.attach", json!({ "repoId": rig.repo_id, "id": id })).await;
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["consent"], "needed");
    assert_eq!(rig.err("term.input", json!({ "repoId": rig.repo_id, "id": id, "data": "x" })).await.details.unwrap()["scope"], "shell");
    assert_eq!(rig.err("term.open", args).await.code, "E_DENIED");
    let list = rig.ok("term.list", json!({})).await;
    assert_eq!(rig.terminal(&list, &id)["state"], "exited");
}

#[tokio::test(flavor = "multi_thread")]
async fn taking_back_the_consent_kills_the_shell_and_its_jobs() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    let pid = rig.terms_pid(&id).await;
    // A foreground command and a background job.
    rig.input(&id, "sleep 303 &\n").await;
    rig.input(&id, "echo BG:$!\n").await;
    rig.wait_text(&id, "\r\nBG:").await;
    let bg = number_after(&rig.text(&id), "\r\nBG:").unwrap();
    // A background job that ignores SIGHUP: it gets SIGKILL.
    rig.input(&id, "(trap '' HUP; exec sleep 308) &\n").await;
    rig.input(&id, "echo BG2:$!\n").await;
    rig.wait_text(&id, "\r\nBG2:").await;
    let stubborn_job = number_after(&rig.text(&id), "\r\nBG2:").unwrap();
    rig.input(&id, "sleep 302\n").await;
    rig.settle(300).await;
    assert!(pid_alive(pid) && pid_alive(bg) && pid_alive(stubborn_job));

    let revoked = rig.ok("repo.revoke", json!({ "repoId": rig.repo_id, "scope": "shell" })).await;
    assert_eq!(revoked["revoked"], true);
    let stopped = rig.wait_event("term.stopped", &id).await;
    assert!(stopped["exitCode"].is_null());
    let stopped_to = rig.named("term.stopped").last().unwrap().to.clone();
    assert_eq!(stopped_to.as_deref(), Some(&[rig.conn.id][..]));
    let exit = rig.wait_event("term.exit", &id).await;
    assert_eq!((exit["repoId"].as_str(), exit["kind"].as_str()), (Some(rig.repo_id.as_str()), Some("shell")));
    assert!(exit["exitCode"].is_null());
    assert!(rig.text(&id).contains("\r\n[Moss stopped this terminal: consent]\r\n"));
    wait_dead(pid, "the shell").await;
    wait_dead(bg, "the background job").await;
    wait_dead(stubborn_job, "the background job that ignores SIGHUP").await;
    let list = rig.ok("term.list", json!({})).await;
    let t = rig.terminal(&list, &id);
    assert_eq!((t["state"].as_str(), t["pid"].is_null()), (Some("exited"), true));
    // Input is refused: the consent is gone.
    assert_eq!(rig.err("term.input", json!({ "repoId": rig.repo_id, "id": id, "data": "x" })).await.code, "E_DENIED");
    // A terminal can be closed without the consent, and detaching is allowed.
    rig.ok("term.detach", json!({ "repoId": rig.repo_id, "id": id })).await;
    rig.ok("term.close", json!({ "repoId": rig.repo_id, "id": id })).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn taking_back_write_leaves_the_shell_and_unmounting_stops_it() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    let pid = rig.terms_pid(&id).await;
    rig.ok("repo.allow", json!({ "repoId": rig.repo_id, "scope": "write" })).await;
    rig.ok("repo.revoke", json!({ "repoId": rig.repo_id, "scope": "write" })).await;
    rig.settle(200).await;
    assert!(pid_alive(pid));
    rig.input(&id, "echo still-$((1+1))\n").await;
    rig.wait_text(&id, "\r\nstill-2\r\n").await;

    // The project leaves the list.
    rig.ok("repo.unmount", json!({ "repoId": rig.repo_id })).await;
    rig.wait_event("term.stopped", &id).await;
    let exit = rig.wait_event("term.exit", &id).await;
    assert!(exit["exitCode"].is_null());
    rig.wait_text(&id, "[Moss stopped this terminal: the repo is not mounted now]").await;
    wait_dead(pid, "the shell").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn a_shell_that_ends_gives_its_exit_code() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    rig.input(&id, "exit 3\n").await;
    let stopped = rig.wait_event("term.stopped", &id).await;
    assert_eq!(stopped["exitCode"], 3);
    let exit = rig.wait_event("term.exit", &id).await;
    assert_eq!(exit["exitCode"], 3);
    let list = rig.ok("term.list", json!({})).await;
    let t = rig.terminal(&list, &id);
    assert_eq!((t["state"].as_str(), t["exitCode"].as_i64(), t["pid"].is_null()), (Some("exited"), Some(3), true));
    // An ended terminal keeps its output, and refuses keys.
    let a = rig.ok("term.attach", json!({ "repoId": rig.repo_id, "id": id })).await;
    assert_eq!(a["terminal"]["state"], "exited");
    assert_eq!(rig.err("term.input", json!({ "repoId": rig.repo_id, "id": id, "data": "x" })).await.code, "E_CONFLICT");
    rig.ok("term.resize", json!({ "repoId": rig.repo_id, "id": id, "cols": 90, "rows": 20 })).await;
    assert_eq!(rig.ok("term.close", json!({ "repoId": rig.repo_id, "id": id })).await["closed"], true);
    assert_eq!(rig.err("term.close", json!({ "repoId": rig.repo_id, "id": id })).await.code, "E_NOT_FOUND");

    // A signal gives no exit code.
    let id2 = rig.open("sh").await;
    rig.input(&id2, "kill -9 $$\n").await;
    let exit = rig.wait_event("term.exit", &id2).await;
    assert!(exit["exitCode"].is_null());
}

#[tokio::test(flavor = "multi_thread")]
async fn connections_attach_detach_and_leave() {
    let mut rig = rig();
    let one = rig.conn.clone();
    let two = Conn::new();
    let three = Conn::new();
    let id = rig.open("sh").await;
    rig.input(&id, "echo first-$((1+1))\n").await;
    rig.wait_text(&id, "\r\nfirst-2\r\n").await;
    let seq_before = rig.named("term.data").last().unwrap().data["seq"].as_u64().unwrap();

    // The second connection gets the kept output and the number of its last chunk.
    let a = rig.call_as(&two, "term.attach", json!({ "repoId": rig.repo_id, "id": id })).await.unwrap();
    assert!(a["scrollback"].as_str().unwrap().contains("\r\nfirst-2\r\n"));
    let attach_seq = a["seq"].as_u64().unwrap();
    assert!(attach_seq >= seq_before);
    assert_eq!(a["terminal"]["id"], id.as_str());
    rig.input(&id, "echo second-$((1+1))\n").await;
    rig.wait_text(&id, "\r\nsecond-2\r\n").await;
    let last = (*rig.named("term.data").last().unwrap()).clone();
    assert_eq!(last.to.as_deref(), Some(&[one.id, two.id][..]));
    assert!(last.data["seq"].as_u64().unwrap() > attach_seq);

    // Detach: one connection stops, the terminal goes on.
    let d = rig.call_as(&one, "term.detach", json!({ "repoId": rig.repo_id, "id": id })).await.unwrap();
    assert_eq!(d, json!({ "detached": true }));
    let d = rig.call_as(&one, "term.detach", json!({ "repoId": rig.repo_id, "id": id })).await.unwrap();
    assert_eq!(d, json!({ "detached": false }));
    rig.input(&id, "echo third-$((1+1))\n").await;
    let (two_id, id2) = (two.id, id.clone());
    rig.wait("the third output for the second connection", move |r| {
        r.text_of(two_id, &id2).contains("\r\nthird-2\r\n")
    })
    .await;
    let last = (*rig.named("term.data").last().unwrap()).clone();
    assert_eq!(last.to.as_deref(), Some(&[two.id][..]));
    assert!(!rig.text_of(one.id, &id).contains("third-2"));

    // The second connection ends. The shell goes on, and nothing is sent to anybody.
    rig.engine.disconnect(&two);
    rig.input(&id, "echo unseen-$((1+1))\n").await;
    rig.settle(500).await;
    assert!(rig.text_of(two.id, &id).find("unseen-2").is_none());
    let list = rig.ok("term.list", json!({})).await;
    assert_eq!(rig.terminal(&list, &id)["state"], "running");

    // A third connection attaches later and gets what it missed.
    let a = rig.call_as(&three, "term.attach", json!({ "repoId": rig.repo_id, "id": id })).await.unwrap();
    let scrollback = a["scrollback"].as_str().unwrap();
    for needle in ["\r\nfirst-2\r\n", "\r\nsecond-2\r\n", "\r\nthird-2\r\n", "\r\nunseen-2\r\n"] {
        assert!(scrollback.contains(needle), "{needle:?}");
    }
    // `term.list` shows the terminal to every connection.
    let list = rig.call_as(&three, "term.list", json!({})).await.unwrap();
    assert_eq!(list["terminals"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn output_flows_only_while_the_screen_confirms_it() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    let conn = rig.conn.id;
    // About 6.3 million characters, then a marker.
    rig.input(&id, "yes 0123456789abcdef | head -c 6000000; echo DONE-$((40+2))\n").await;
    let key = (conn, id.clone());
    let key2 = key.clone();
    rig.wait("2 million characters of output", move |r| r.chars.get(&key2).copied().unwrap_or(0) >= 2_000_000).await;
    // Nothing is confirmed: the shell is paused, and the output stops.
    rig.settle(600).await;
    let stopped_at = rig.chars[&key];
    rig.settle(600).await;
    assert_eq!(rig.chars[&key], stopped_at, "the output went on without a confirmation");
    assert!((2_097_152..3_300_000).contains(&stopped_at), "{stopped_at} characters came with no confirmation");
    assert!(!rig.text(&id).contains("DONE-42"));
    let list = rig.ok("term.list", json!({})).await;
    assert_eq!(rig.terminal(&list, &id)["state"], "running");

    // The screen confirms what it showed: the output goes on until the end.
    let mut acked = 0usize;
    let end = Instant::now() + Duration::from_secs(60);
    loop {
        let got = rig.chars[&key];
        if got > acked {
            rig.ok("term.ack", json!({ "repoId": rig.repo_id, "id": id, "chars": got - acked })).await;
            acked = got;
        }
        if rig.text(&id).contains("DONE-42\r\n") {
            break;
        }
        assert!(Instant::now() < end, "the output did not end ({got} characters)");
        rig.settle(50).await;
    }
    assert!(rig.chars[&key] > 6_000_000);
    // The chunks have no gap.
    let seqs: Vec<u64> = rig.named("term.data").iter().map(|e| e.data["seq"].as_u64().unwrap()).collect();
    assert!(seqs.iter().enumerate().all(|(i, s)| *s == i as u64 + 1));
    // The kept output is the last part only.
    let a = rig.ok("term.attach", json!({ "repoId": rig.repo_id, "id": id })).await;
    let kept = a["scrollback"].as_str().unwrap();
    assert!(kept.len() <= 1_000_000 + 64 * 1024 && kept.len() > 900_000, "{}", kept.len());
    assert!(kept.contains("DONE-42\r\n"));
    assert_eq!(a["seq"].as_u64().unwrap(), *seqs.last().unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_screen_that_detaches_does_not_hold_the_shell_back() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    rig.settle(300).await;
    rig.ok("term.detach", json!({ "repoId": rig.repo_id, "id": id })).await;
    rig.settle(300).await;
    let before = rig.named("term.data").len();
    // Nobody shows the terminal: the shell runs on, with no wait for a confirmation.
    rig.input(&id, "yes 0123456789abcdef | head -c 3000000; echo DONE-$((40+2)); touch flood.done\n").await;
    let flag = rig.root.join("flood.done");
    let end = Instant::now() + WAIT;
    while !flag.exists() {
        assert!(Instant::now() < end, "the shell did not finish");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    rig.settle(300).await;
    assert_eq!(rig.named("term.data").len(), before, "output was sent to a connection that does not show the terminal");
    let a = rig.ok("term.attach", json!({ "repoId": rig.repo_id, "id": id })).await;
    assert!(a["scrollback"].as_str().unwrap().contains("DONE-42\r\n"));
    assert!(a["seq"].as_u64().unwrap() > 20);
}

#[tokio::test(flavor = "multi_thread")]
async fn at_most_eight_terminals_for_a_project_and_24_in_all() {
    let rig = rig();
    let mut ids = Vec::new();
    for _ in 0..8 {
        ids.push(rig.open("sh").await);
    }
    let e = rig.err("term.open", json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh" })).await;
    assert_eq!(e.code, "E_LIMIT");
    // Closing one makes room.
    rig.ok("term.close", json!({ "repoId": rig.repo_id, "id": ids[0] })).await;
    ids.push(rig.open("sh").await);
    assert_eq!(rig.terms.running(), 8);
    // Two more projects fill the 24.
    let core = rig.engine.core().clone();
    let mut folders = Vec::new();
    let mut repos = Vec::new();
    for _ in 0..3 {
        let f = tempfile::tempdir().unwrap();
        let (repo, _) = core.repos.mount(f.path()).unwrap();
        core.repos.set(&repo.id, Scope::Shell, true).unwrap();
        folders.push(f);
        repos.push(repo.id);
    }
    for repo in &repos[..2] {
        for _ in 0..8 {
            rig.ok("term.open", json!({ "repoId": repo, "cols": 80, "rows": 24, "shell": "sh" })).await;
        }
    }
    assert_eq!(rig.terms.running(), 24);
    let e = rig.err("term.open", json!({ "repoId": repos[2], "cols": 80, "rows": 24, "shell": "sh" })).await;
    assert_eq!(e.code, "E_LIMIT");
    // Ended terminals do not count.
    rig.ok("repo.revoke", json!({ "repoId": repos[0], "scope": "shell" })).await;
    rig.ok("term.open", json!({ "repoId": repos[2], "cols": 80, "rows": 24, "shell": "sh" })).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn zsh_and_bash_mark_the_commands() {
    for shell in ["zsh", "bash"] {
        let file = format!("/bin/{shell}");
        if !Path::new(&file).exists() {
            eprintln!("{file} is not on this computer: skipped");
            continue;
        }
        let mut rig = rig();
        let home = rig.dir.path().join("home");
        // Your own shell files run, and stay as they are.
        let (user_file, text) = match shell {
            "zsh" => (".zshrc", "export FROM_USER_FILE=zsh-$((20+1))\nPROMPT='%# '\n"),
            _ => (".bash_profile", "export FROM_USER_FILE=bash-$((20+1))\nPS1='$ '\n"),
        };
        std::fs::write(home.join(user_file), text).unwrap();
        let before = std::fs::read_dir(&home).unwrap().count();
        let id = rig.open(shell).await;
        rig.wait_event("term.updated", &id).await;
        let up = rig.named("term.updated")[0].data.clone();
        assert_eq!((up["marks"].clone(), up["repoId"].as_str()), (json!(true), Some(rig.repo_id.as_str())), "{shell}");
        assert_eq!(up["cwd"], "");
        let list = rig.ok("term.list", json!({})).await;
        assert_eq!(rig.terminal(&list, &id)["marks"], true, "{shell}");

        rig.input(&id, "echo marked-$((1+1))\n").await;
        let start = rig
            .wait_event_where("term.command", |d| d["id"] == id.as_str() && d["phase"] == "start")
            .await;
        assert_eq!(start["line"], "echo marked-$((1+1))", "{shell}");
        assert_eq!(start["repoId"], rig.repo_id.as_str());
        let end = rig.wait_event_where("term.command", |d| d["id"] == id.as_str() && d["phase"] == "end").await;
        assert_eq!((end["exitCode"].as_i64(), end["line"].as_str()), (Some(0), start["line"].as_str()), "{shell}");
        assert!(end["durationMs"].as_u64().is_some());
        rig.wait_text(&id, "marked-2\r\n").await;
        rig.wait_command_end(&id, "echo marked-$((1+1))").await;
        rig.input(&id, "echo user:$FROM_USER_FILE\n").await;
        rig.wait_text(&id, &format!("user:{shell}-21\r\n")).await;
        // The folder of a project changed on the disk: the screens check again.
        assert!(rig.named("fs.changed").iter().any(|e| e.data["kind"] == "terminal" && e.data["repoId"] == rig.repo_id.as_str()));

        // A failing command, and the title of the terminal while it runs.
        rig.input(&id, "false\n").await;
        rig.wait_command_end(&id, "false").await;
        let list = rig.ok("term.list", json!({})).await;
        assert_eq!(rig.terminal(&list, &id)["command"], Value::Null);
        let fail = rig.events.iter().rev().find(|e| e.event == "term.command" && e.data["line"] == "false" && e.data["phase"] == "end").unwrap();
        assert_eq!(fail.data["exitCode"], 1, "{shell}");
        rig.input(&id, "sleep 2\n").await;
        rig.wait_event_where("term.command", |d| d["line"] == "sleep 2" && d["phase"] == "start").await;
        let list = rig.ok("term.list", json!({})).await;
        let running = rig.terminal(&list, &id);
        assert_eq!((running["command"]["line"].as_str(), running["title"].as_str()), (Some("sleep 2"), Some("sleep 2")), "{shell}");
        rig.wait_command_end(&id, "sleep 2").await;
        let list = rig.ok("term.list", json!({})).await;
        assert_eq!(rig.terminal(&list, &id)["title"], shell);

        // The folder of the shell follows `cd`.
        std::fs::create_dir_all(rig.root.join("pkg/inner")).unwrap();
        rig.input(&id, "cd pkg/inner\n").await;
        rig.wait("the folder pkg/inner", |r| r.named("term.updated").iter().any(|e| e.data["cwd"] == "pkg/inner")).await;
        let list = rig.ok("term.list", json!({})).await;
        assert_eq!(rig.terminal(&list, &id)["cwd"], "pkg/inner", "{shell}");
        rig.input(&id, "cd /\n").await;
        rig.wait("a folder outside the project", |r| r.named("term.updated").iter().any(|e| e.data["cwd"].is_null())).await;
        let list = rig.ok("term.list", json!({})).await;
        assert!(rig.terminal(&list, &id)["cwd"].is_null(), "{shell}");

        // A command that is still running when the shell ends: its end comes with no exit code.
        rig.input(&id, "sleep 30\n").await;
        rig.wait_event_where("term.command", |d| d["line"] == "sleep 30" && d["phase"] == "start").await;
        rig.ok("term.close", json!({ "repoId": rig.repo_id, "id": id })).await;
        rig.wait_event_where("term.command", |d| d["line"] == "sleep 30" && d["phase"] == "end").await;
        let cut = rig.events.iter().find(|e| e.event == "term.command" && e.data["line"] == "sleep 30" && e.data["phase"] == "end").unwrap();
        assert!(cut.data["exitCode"].is_null());

        // The files of your home folder are as they were: the integration lives in the data folder of Enigma.
        assert_eq!(std::fs::read_to_string(home.join(user_file)).unwrap(), text);
        let names: Vec<String> = std::fs::read_dir(&home).unwrap().filter_map(|e| e.ok()).map(|e| e.file_name().to_string_lossy().into_owned()).collect();
        for created in [".zshenv", ".zprofile", ".zlogin", "moss.zsh", "moss.bash"] {
            assert!(!names.contains(&created.to_owned()), "{created} appeared in the home folder");
        }
        assert!(names.len() <= before + 2, "{names:?}");
        assert!(rig.dir.path().join("data/runtime/shell").join(if shell == "zsh" { "zsh/.zshrc" } else { "bash/moss.bash" }).is_file());
    }
}

impl Rig {
    async fn wait_event_where(&mut self, event: &'static str, test: impl Fn(&Value) -> bool) -> Value {
        self.wait(event, |r| r.events.iter().any(|e| e.event == event && test(&e.data))).await;
        self.events.iter().find(|e| e.event == event && test(&e.data)).unwrap().data.clone()
    }

    async fn wait_command_end(&mut self, id: &str, line: &str) {
        let (id, line) = (id.to_owned(), line.to_owned());
        self.wait_event_where("term.command", move |d| d["id"] == id.as_str() && d["phase"] == "end" && d["line"] == line.as_str()).await;
    }

    async fn terms_pid(&self, id: &str) -> i64 {
        let list = self.ok("term.list", json!({})).await;
        self.terminal(&list, id)["pid"].as_i64().unwrap()
    }
}

fn task(id: &str, script: &str) -> TaskSpec {
    TaskSpec {
        id: id.to_owned(),
        name: "Sign in to Claude".to_owned(),
        program: "/bin/sh".to_owned(),
        args: vec!["-c".to_owned(), script.to_owned()],
        env: vec![("MOSS_TASK".to_owned(), "token-123".to_owned())],
    }
}

fn ctx_of(rig: &Rig, conn: &Arc<Conn>) -> Ctx {
    Ctx { core: rig.engine.core().clone(), conn: conn.clone() }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_terminal_runs_a_program_and_one_id_is_one_terminal() {
    let mut rig = rig();
    let ctx = ctx_of(&rig, &rig.conn);
    let script = "echo task-$((20+22)):${MOSS_TASK}:[${CARGO_MANIFEST_DIR}]; read x; echo got-$x";
    let opened = rig.terms.open_task(&ctx, &rig.repo_id, task("assist:claude:login", script), 90, 20).await.unwrap();
    let t = &opened["terminal"];
    let id = t["id"].as_str().unwrap().to_owned();
    assert_eq!((t["kind"].as_str(), t["title"].as_str(), t["shell"].as_str()), (Some("task"), Some("Sign in to Claude"), Some("sh")));
    assert_eq!(t["task"]["id"], "assist:claude:login");
    assert_eq!(t["task"]["name"], "Sign in to Claude");
    assert_eq!(t["task"]["command"], format!("/bin/sh -c '{script}'"));
    // The value of a variable is not in the info.
    assert!(!opened.to_string().contains("token-123"));
    assert_eq!((t["state"].as_str(), t["cwd"].as_str(), t["cols"].as_u64(), t["rows"].as_u64()), (Some("running"), Some(""), Some(90), Some(20)));
    assert_eq!((opened["scrollback"].as_str(), opened["seq"].as_u64()), (Some(""), Some(0)));
    rig.wait_event("term.opened", &id).await;
    let ev = rig.named("term.opened")[0].data.clone();
    assert_eq!((ev["kind"].as_str(), ev["task"].as_str()), (Some("task"), Some("Sign in to Claude")));

    // The program has the variables of the task and the clean environment, and no shell file.
    rig.wait_text(&id, "task-42:token-123:[]").await;
    let list = rig.ok("term.list", json!({ "repoId": rig.repo_id })).await;
    let listed = rig.terminal(&list, &id);
    assert_eq!((listed["kind"].as_str(), listed["task"]["id"].as_str()), (Some("task"), Some("assist:claude:login")));

    // The same id again: the live terminal, with its output. No second terminal.
    let two = Conn::new();
    let again = rig
        .terms
        .open_task(&ctx_of(&rig, &two), &rig.repo_id, task("assist:claude:login", script), 90, 20)
        .await
        .unwrap();
    assert_eq!(again["terminal"]["id"], id.as_str());
    assert!(again["scrollback"].as_str().unwrap().contains("task-42:token-123:[]"));
    assert!(again["seq"].as_u64().unwrap() >= 1);
    assert_eq!(rig.named("term.opened").len(), 1);
    assert_eq!(rig.terms.running(), 1);
    // The connection that asked shows the terminal now.
    rig.input(&id, "abc\n").await;
    rig.wait_text(&id, "got-abc").await;
    assert!(rig.text_of(two.id, &id).contains("got-abc"));

    // The program ended: exit 0.
    let exit = rig.wait_event("term.exit", &id).await;
    assert_eq!((exit["exitCode"].as_i64(), exit["kind"].as_str()), (Some(0), Some("task")));
    // A new call with the id starts a new terminal, and the ended one goes away.
    let third = rig.terms.open_task(&ctx, &rig.repo_id, task("assist:claude:login", "echo again"), 80, 24).await.unwrap();
    let id3 = third["terminal"]["id"].as_str().unwrap().to_owned();
    assert_ne!(id3, id);
    rig.wait_event("term.closed", &id).await;
    let list = rig.ok("term.list", json!({})).await;
    assert_eq!(list["terminals"].as_array().unwrap().iter().filter(|t| t["task"]["id"] == "assist:claude:login").count(), 1);
    rig.wait_text(&id3, "again").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn many_calls_for_one_task_id_start_one_program() {
    let rig = rig();
    let ctx = ctx_of(&rig, &rig.conn);
    let mut calls = Vec::new();
    for _ in 0..10 {
        let (terms, ctx, repo) = (rig.terms.clone(), ctx.clone(), rig.repo_id.clone());
        calls.push(tokio::spawn(async move {
            terms.open_task(&ctx, &repo, task("assist:codex:install", "sleep 30"), 80, 24).await
        }));
    }
    let mut ids = Vec::new();
    for call in calls {
        let r = call.await.unwrap().unwrap();
        ids.push(r["terminal"]["id"].as_str().unwrap().to_owned());
    }
    assert!(ids.iter().all(|i| *i == ids[0]), "{ids:?}");
    assert_eq!(rig.terms.running(), 1);
    // Another task id is another terminal. The same id in another project too.
    let other = rig.terms.open_task(&ctx, &rig.repo_id, task("assist:codex:login", "sleep 30"), 80, 24).await.unwrap();
    assert_ne!(other["terminal"]["id"], ids[0].as_str());
    assert_eq!(rig.terms.running(), 2);
    let folder = tempfile::tempdir().unwrap();
    let (repo, _) = rig.engine.core().repos.mount(folder.path()).unwrap();
    rig.engine.core().repos.set(&repo.id, Scope::Shell, true).unwrap();
    let elsewhere = rig.terms.open_task(&ctx, &repo.id, task("assist:codex:install", "sleep 30"), 80, 24).await.unwrap();
    assert_ne!(elsewhere["terminal"]["id"], ids[0].as_str());
    assert_eq!(elsewhere["terminal"]["repoId"], repo.id.as_str());
    // Clicks do not leak terminals against the limit of eight.
    for _ in 0..20 {
        rig.terms.open_task(&ctx, &rig.repo_id, task("assist:codex:install", "sleep 30"), 80, 24).await.unwrap();
    }
    assert_eq!(rig.terms.running(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_task_terminal_needs_consent_a_program_and_valid_arguments() {
    let rig = rig_with(false);
    let ctx = ctx_of(&rig, &rig.conn);
    let e = rig.terms.open_task(&ctx, &rig.repo_id, task("a:b", "echo x"), 80, 24).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap(), json!({ "consent": "needed", "scope": "shell", "repoId": rig.repo_id }));
    rig.ok("repo.allow", json!({ "repoId": rig.repo_id, "scope": "shell" })).await;
    let call = |t: TaskSpec, cols: u16, rows: u16| {
        let (terms, ctx, repo) = (rig.terms.clone(), ctx.clone(), rig.repo_id.clone());
        async move { terms.open_task(&ctx, &repo, t, cols, rows).await }
    };
    let with = |f: fn(&mut TaskSpec)| {
        let mut t = task("a:b", "echo x");
        f(&mut t);
        t
    };
    assert_eq!(call(with(|t| t.program = "/no/such/program".into()), 80, 24).await.unwrap_err().code, "E_NOT_FOUND");
    assert_eq!(call(with(|t| t.program = "no-such-program-here".into()), 80, 24).await.unwrap_err().code, "E_NOT_FOUND");
    assert_eq!(call(with(|t| t.program = "bin/sh".into()), 80, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|t| t.program = "/etc/hosts".into()), 80, 24).await.unwrap_err().code, "E_NOT_FOUND");
    assert_eq!(call(with(|t| t.program = String::new()), 80, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|t| t.id = String::new()), 80, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|t| t.name = "a\nb".into()), 80, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|t| t.args.push("a\0b".into())), 80, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|t| t.env.push(("A=B".into(), "x".into()))), 80, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|_| {}), 1, 24).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(with(|_| {}), 80, 0).await.unwrap_err().code, "E_INVALID");
    let bad_repo = rig.terms.open_task(&ctx, "nope", task("a:b", "echo x"), 80, 24).await.unwrap_err();
    assert_eq!(bad_repo.code, "E_INVALID");
    assert_eq!(rig.terms.running(), 0);
    // A program that is on the PATH starts, also with a name. The arguments are not read by a shell.
    let mut t = task("a:c", "unused");
    t.program = "sh".into();
    t.args = vec!["-c".into(), "echo $0-$1;exit 4".into(), "a b".into(), "$(echo injected);x".into()];
    let mut rig = rig;
    let r = rig.terms.open_task(&ctx, &rig.repo_id, t, 80, 24).await.unwrap();
    let id = r["terminal"]["id"].as_str().unwrap().to_owned();
    rig.wait_text(&id, "a b-$(echo injected);x").await;
    let exit = rig.wait_event("term.exit", &id).await;
    assert_eq!(exit["exitCode"], 4);
    // The secret values of the variables do not show in a debug print.
    let dbg = format!("{:?}", task("a:b", "echo x"));
    assert!(dbg.contains("MOSS_TASK") && !dbg.contains("token-123"));
}

#[tokio::test(flavor = "multi_thread")]
async fn dropping_the_engine_stops_every_shell() {
    let mut rig = rig();
    let id = rig.open("sh").await;
    let pid = rig.terms_pid(&id).await;
    rig.input(&id, "sleep 305 &\n").await;
    rig.input(&id, "echo BG:$!\n").await;
    rig.wait_text(&id, "\r\nBG:").await;
    let bg = number_after(&rig.text(&id), "\r\nBG:").unwrap();
    rig.input(&id, "(trap '' HUP; exec sleep 309) &\n").await;
    rig.input(&id, "echo BG2:$!\n").await;
    rig.wait_text(&id, "\r\nBG2:").await;
    let stubborn_job = number_after(&rig.text(&id), "\r\nBG2:").unwrap();
    // A shell that ignores SIGHUP gets SIGKILL.
    let stubborn = rig.open("sh").await;
    rig.input(&stubborn, "trap '' HUP; echo ARMED-$((1+1))\n").await;
    rig.wait_text(&stubborn, "ARMED-2").await;
    let stubborn_pid = rig.terms_pid(&stubborn).await;
    assert!(pid_alive(pid) && pid_alive(bg) && pid_alive(stubborn_pid) && pid_alive(stubborn_job));
    let Rig { engine, terms, rx, .. } = rig;
    drop(rx);
    drop(terms);
    drop(engine);
    wait_dead(pid, "the shell").await;
    wait_dead(bg, "the job").await;
    wait_dead(stubborn_job, "the job that ignores SIGHUP").await;
    wait_dead(stubborn_pid, "the shell that ignores SIGHUP").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_stops_the_shells_and_refuses_new_ones() {
    let rig = rig();
    let id = rig.open("sh").await;
    let pid = rig.terms_pid(&id).await;
    let terms = rig.terms.clone();
    tokio::task::spawn_blocking(move || terms.shutdown()).await.unwrap();
    wait_dead(pid, "the shell").await;
    let e = rig.err("term.open", json!({ "repoId": rig.repo_id, "cols": 80, "rows": 24, "shell": "sh" })).await;
    assert_eq!(e.code, "E_UNAVAILABLE");
}
