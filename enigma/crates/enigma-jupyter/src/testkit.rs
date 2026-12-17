//! A project in a temporary folder, with an engine that has the calls of this module, and a Python
//! with ipykernel when this computer has one.

use crate::{Jupyter, Options, SpecEnv, register_with};
use enigma_core::bus::EventFrame;
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, FixedHost, Registry, Repo, Scope};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tempfile::TempDir;
use tokio::sync::broadcast;

pub struct Kit {
    pub engine: Engine,
    pub core: Arc<Core>,
    pub conn: Arc<Conn>,
    pub repo: Repo,
    pub jupyter: Arc<Jupyter>,
    pub events: tokio::sync::Mutex<broadcast::Receiver<EventFrame>>,
    pub project: PathBuf,
    _project: TempDir,
    _data: TempDir,
}

/// A Python 3 with ipykernel and IPython: the one on the PATH, or a usual install. None: the tests that need
/// a real kernel are skipped.
pub fn python() -> Option<&'static Path> {
    static PY: OnceLock<Option<PathBuf>> = OnceLock::new();
    PY.get_or_init(|| {
        let mut candidates: Vec<PathBuf> = Vec::new();
        if let Some(p) = std::env::var_os("MOSS_TEST_PYTHON") {
            candidates.push(PathBuf::from(p));
        }
        candidates.push(PathBuf::from("python3"));
        candidates.extend(["/usr/local/bin/python3", "/opt/homebrew/bin/python3"].map(PathBuf::from));
        candidates.into_iter().find(|p| {
            std::process::Command::new(p)
                .args(["-c", "import ipykernel.kernelapp, IPython"])
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .is_ok_and(|s| s.success())
        })
    })
    .as_deref()
}

/// The program of a test kernel that is a script.
pub fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let p = dir.join(name);
    std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
    std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
    p
}

impl Kit {
    pub async fn new() -> Self {
        Self::with(Options::default(), &[]).await
    }

    /// `specs` are kernel specs in the folder of the user: a name and the content of its kernel.json.
    pub async fn with(options: Options, specs: &[(&str, String)]) -> Self {
        let project = tempfile::tempdir().unwrap();
        let data = tempfile::tempdir().unwrap();
        let home = data.path().join("home");
        let kernels = home.join("Library/Jupyter/kernels");
        std::fs::create_dir_all(&kernels).unwrap();
        for (name, json) in specs {
            std::fs::create_dir_all(kernels.join(name)).unwrap();
            std::fs::write(kernels.join(name).join("kernel.json"), json).unwrap();
        }
        let core = Core::new(CoreOptions {
            data_dir: data.path().join("enigma"),
            home: home.clone(),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .unwrap();
        let (repo, _) = core.repos.mount(project.path()).unwrap();
        let mut r = Registry::new();
        // The calls of the core: the consents of a project (repo.revoke, repo.unmount).
        enigma_core::sys::register(&mut r);
        let options = Options {
            spec_env: Some(options.spec_env.unwrap_or_else(|| SpecEnv {
                home: home.clone(),
                path: ["/usr/bin", "/bin", "/usr/sbin", "/sbin"].map(PathBuf::from).to_vec(),
                ..Default::default()
            })),
            boot: options.boot,
        };
        let jupyter = register_with(&mut r, &core, options);
        let events = tokio::sync::Mutex::new(core.bus.subscribe());
        Self {
            engine: Engine::new(core.clone(), r),
            core,
            conn: Conn::new(),
            project: repo.root.clone(),
            repo,
            jupyter,
            events,
            _project: project,
            _data: data,
        }
    }

    /// A kit with a kernel spec "testpy" for the Python of `python()`, and the consent "shell".
    pub async fn with_python(python: &Path) -> Self {
        Self::with_python_and(python, Options::default()).await
    }

    pub async fn with_python_and(python: &Path, options: Options) -> Self {
        Self::with_python_spec(python, options, json!({})).await
    }

    /// `extra` are more fields of the kernel.json (for example "interrupt_mode").
    pub async fn with_python_spec(python: &Path, options: Options, extra: Value) -> Self {
        // The kernel runs with the home of the test, so the packages that you installed for your user
        // (pip install --user) are where PYTHONUSERBASE says, as they are for a kernel of yours.
        let base = std::process::Command::new(python).args(["-c", "import site; print(site.getuserbase())"]).output().unwrap();
        let mut spec = json!({
            "argv": [python, "-m", "ipykernel_launcher", "-f", "{connection_file}"],
            "display_name": "Test Python",
            "language": "python",
            "env": { "PYTHONUSERBASE": String::from_utf8_lossy(&base.stdout).trim() },
        });
        spec.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let kit = Self::with(options, &[("testpy", spec.to_string())]).await;
        kit.allow_shell();
        kit
    }

    pub fn allow_shell(&self) {
        self.core.repos.set(&self.repo.id, Scope::Shell, true).unwrap();
    }

    pub fn id(&self) -> &str {
        &self.repo.id
    }

    pub fn run_dir(&self) -> PathBuf {
        self.core.data_dir.join("jupyter/run")
    }

    pub async fn call(&self, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(&self.conn, name, args).await
    }

    pub async fn call_as(&self, conn: &Arc<Conn>, name: &str, args: Value) -> Result<Value, EngineError> {
        self.engine.call(conn, name, args).await
    }

    /// The next event for which `pick` gives a value.
    pub async fn wait<T>(&self, secs: u64, mut pick: impl FnMut(&EventFrame) -> Option<T>) -> T {
        let mut rx = self.events.lock().await;
        let limit = tokio::time::Instant::now() + Duration::from_secs(secs);
        let mut skipped: Vec<String> = Vec::new();
        loop {
            match tokio::time::timeout_at(limit, rx.recv()).await {
                Ok(Ok(frame)) => {
                    if std::env::var_os("JUP_TRACE").is_some() {
                        let mut text = format!("{} {}", frame.event, frame.data);
                        text.truncate(300);
                        eprintln!("[bus {:?}] {text}", std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() % 100_000));
                    }
                    if let Some(v) = pick(&frame) {
                        return v;
                    }
                    let mut text = format!("{} {}", frame.event, frame.data);
                    text.truncate(260);
                    skipped.push(text);
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {}
                Ok(Err(e)) => panic!("the bus ended: {e}"),
                Err(_) => panic!("no event in {secs} seconds; the events that came instead: {skipped:#?}"),
            }
        }
    }

    /// Start the session of `testpy`, and give its id.
    pub async fn start_py(&self) -> String {
        let r = self.call("jupyter.start", json!({ "repoId": self.id(), "specId": "user:testpy" })).await.unwrap();
        r["session"]["id"].as_str().unwrap().to_owned()
    }

    /// Run code, and give the outputs of the run, up to its "done".
    pub async fn run(&self, id: &str, code: &str) -> Vec<Value> {
        self.run_secs(id, code, 30).await
    }

    pub async fn run_secs(&self, id: &str, code: &str, secs: u64) -> Vec<Value> {
        let r = self.call("jupyter.execute", json!({ "repoId": self.id(), "id": id, "code": code })).await.unwrap();
        let msg_id = r["msgId"].as_str().unwrap().to_owned();
        let mut out = Vec::new();
        let id = id.to_owned();
        self.wait(secs, |f| {
            if f.event == "jupyter.output" && f.data["id"] == id.as_str() && f.data["output"]["msgId"] == msg_id.as_str() {
                let o = f.data["output"].clone();
                let done = o["type"] == "done";
                out.push(o);
                done.then_some(())
            } else {
                None
            }
        })
        .await;
        out
    }
}

/// The first output of a kind in a run.
pub fn first<'a>(outputs: &'a [Value], kind: &str) -> &'a Value {
    outputs.iter().find(|o| o["type"] == kind).unwrap_or_else(|| panic!("no {kind} in {outputs:?}"))
}

/// Is a process still there? (kill -0)
pub fn alive(pid: u64) -> bool {
    // SAFETY: signal 0 only asks whether the process exists.
    unsafe { libc::kill(pid as i32, 0) == 0 }
}

/// Wait until a process is gone.
pub async fn gone(pid: u64) -> bool {
    for _ in 0..60 {
        if !alive(pid) {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    false
}
