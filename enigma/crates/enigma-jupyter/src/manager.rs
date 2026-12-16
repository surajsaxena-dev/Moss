//! The Jupyter sessions of Atman, an IDE of Moss (a console, the variables
//! and the plots).
//!
//! - A Jupyter kernel runs your code in the folder of a repo, as a terminal
//!   does, so it needs the consent "shell" of the repo.
//! - Enigma starts the kernel of a kernel spec with a connection file in its
//!   data folder (mode 0600, a new HMAC key each time), and talks to it with
//!   its own ZMTP client. The kernel listens only on 127.0.0.1.
//! - Output goes only to the connections that started or attached the session
//!   (the field `conns` of the event `jupyter.output`; the host sends the event
//!   only to them). It never goes into a log.
//! - A session keeps the last part of its output (about 4 MB), so a screen
//!   can attach again after a reload.
//! - Sessions stop when the consent ends, when the repo leaves the list, and
//!   when Enigma ends. A kernel that a crash left behind stops at the next start.

use crate::client::{Channel, ClientEvent, JupyterClient, lock};
use crate::specs::{KernelSpec, SpecEnv, find_kernel_specs};
use crate::variables::{HELPER_NAME, LISTING_KEY, VARIABLES_HELPER};
use crate::wire::{ConnectionInfo, JupyterMessage, hex};
use enigma_core::store::{make_private_dir, random_bytes};
use enigma_core::time::now_iso;
use enigma_core::{Core, EngineError, Repo, Result, Scope};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::{BTreeSet, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, RwLock, Weak};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{mpsc, watch};

pub const MAX_PER_REPO: usize = 4;
pub const MAX_RUNNING: usize = 8;
/// A start or a restart ends before its limit of 90 seconds.
const BOOT: Duration = Duration::from_secs(75);
const HISTORY_CHARS: usize = 4_000_000;
const TEXT_MAX: usize = 1_000_000;
const IMAGE_MAX: usize = 10 * 1024 * 1024;
/// How long a "done" waits for the "idle" of its run on iopub.
const IDLE_WAIT: Duration = Duration::from_millis(1500);
const MIME_OK: &[&str] = &[
    "text/plain",
    "text/html",
    "text/markdown",
    "text/latex",
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/svg+xml",
    "application/json",
];
const MASKED_MIME: &[&str] = &["text/plain", "text/html", "text/markdown", "text/latex"];

/// Hides secrets (for example the values of a vault) in the text of the output.
/// Enigma has none by default: see `Jupyter::set_masker`.
pub trait Masker: Send + Sync {
    fn mask(&self, text: &str) -> String;
}

/// The settings of the module. The defaults are those of Moss; the tests change them.
#[derive(Default)]
pub struct Options {
    /// Where the kernels are searched, and the home and the PATH of a kernel. None: this process, and the home of the core.
    pub spec_env: Option<SpecEnv>,
    /// The time limit of a start (the default is 75 seconds).
    pub boot: Option<Duration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum State {
    Starting,
    Idle,
    Busy,
    Restarting,
    Dead,
}

/// The record of a session, as the screens get it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Info {
    pub id: String,
    pub repo_id: String,
    pub spec_id: String,
    pub display_name: String,
    pub language: String,
    /// "ipython" for an IPython kernel (from kernel_info), or null.
    pub implementation: Option<String>,
    pub state: State,
    pub pid: Option<u32>,
    pub started_at: String,
    /// True when the Variable Explorer works: an IPython kernel.
    pub variables: bool,
    pub banner: Option<String>,
    /// Why the kernel stopped, when it is dead.
    pub message: Option<String>,
}

type ExitWatch = watch::Receiver<Option<String>>;

/// A try to start a kernel that did not end well, and whether new ports could help.
struct Launch {
    error: EngineError,
    retry: bool,
}

/// A kernel that its client has connected to.
struct Launched {
    client: Arc<JupyterClient>,
    exit: ExitWatch,
}

struct St {
    info: Info,
    child_pid: Option<i32>,
    exit: Option<ExitWatch>,
    client: Option<Arc<JupyterClient>>,
    /// Where the replies of runs go, to the loop of the events.
    done: Option<mpsc::UnboundedSender<(String, JupyterMessage)>>,
    stderr: String,
    history: VecDeque<(u64, Value, usize)>,
    history_size: usize,
    seq: u64,
    viewers: BTreeSet<u64>,
    pending_input: Option<(Value, bool)>,
    helper: bool,
    generation: u64,
}

pub struct Session {
    id: String,
    repo_id: String,
    root: PathBuf,
    spec: KernelSpec,
    conn_file: PathBuf,
    st: Mutex<St>,
}

impl Session {
    fn info(&self) -> Info {
        lock(&self.st).info.clone()
    }
}

pub struct Mgr {
    core: Weak<Core>,
    sessions: Mutex<Vec<Arc<Session>>>,
    run_dir: PathBuf,
    spec_env: SpecEnv,
    boot: Duration,
    closed: AtomicBool,
    masker: RwLock<Option<Arc<dyn Masker>>>,
}

/// The masker of one event, or none.
#[derive(Clone)]
struct Mask(Option<Arc<dyn Masker>>);

impl Mask {
    fn text(&self, s: &str) -> String {
        match &self.0 {
            Some(m) => m.mask(s),
            None => s.to_owned(),
        }
    }

    /// Hide the secrets in the strings of a JSON value, in its values and its keys. A number that holds a secret
    /// becomes a string with the mask. The value keeps its form, so it stays valid JSON.
    fn deep(&self, v: Value) -> Value {
        if self.0.is_none() {
            return v;
        }
        self.deep_at(v, 0)
    }

    fn deep_at(&self, v: Value, depth: usize) -> Value {
        match v {
            Value::String(s) => Value::String(self.text(&s)),
            Value::Number(n) => {
                let text = n.to_string();
                let masked = self.text(&text);
                if masked == text { Value::Number(n) } else { Value::String(masked) }
            }
            Value::Array(a) if depth <= 64 => Value::Array(a.into_iter().map(|x| self.deep_at(x, depth + 1)).collect()),
            Value::Object(o) if depth <= 64 => {
                Value::Object(o.into_iter().map(|(k, x)| (self.text(&k), self.deep_at(x, depth + 1))).collect())
            }
            other => other,
        }
    }
}

// ---- Text helpers ----------------------------------------------------------------------------------

/// The length in UTF-16 units, as the screens count a text.
pub fn u16_len(s: &str) -> usize {
    s.chars().map(char::len_utf16).sum()
}

/// The text cut to at most `n` UTF-16 units, at a character.
pub fn trunc16(s: &str, n: usize) -> String {
    let mut units = 0;
    let mut out = String::new();
    for c in s.chars() {
        units += c.len_utf16();
        if units > n {
            break;
        }
        out.push(c);
    }
    out
}

/// A position in UTF-16 units as Jupyter counts it: in code points.
pub fn to_code_points(text: &str, offset: usize) -> usize {
    let mut units = 0;
    let mut n = 0;
    for c in text.chars() {
        if units >= offset {
            break;
        }
        units += c.len_utf16();
        n += 1;
    }
    n
}

/// A position in code points as a UTF-16 offset.
pub fn from_code_points(text: &str, points: usize) -> usize {
    text.chars().take(points).map(char::len_utf16).sum()
}

/// The text with no ANSI sequence (colors, cursor moves, and the title of a window).
pub fn strip_ansi(text: &str) -> String {
    let c: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < c.len() {
        if c[i] == '\u{1b}' {
            if c.get(i + 1) == Some(&'[') {
                let mut j = i + 2;
                while j < c.len() && (c[j].is_ascii_digit() || c[j] == ';' || c[j] == '?') {
                    j += 1;
                }
                if j < c.len() && c[j].is_ascii_alphabetic() {
                    i = j + 1;
                    continue;
                }
            } else if c.get(i + 1) == Some(&']')
                && let Some(end) = c[i + 2..].iter().position(|x| *x == '\u{7}')
            {
                i = i + 2 + end + 1;
                continue;
            }
        }
        out.push(c[i]);
        i += 1;
    }
    out
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// What `String(x)` of a JSON value gives in the screens, for a text field.
fn js_text(v: Option<&Value>) -> String {
    match v {
        None | Some(Value::Null) => String::new(),
        Some(Value::String(s)) => s.clone(),
        Some(other) => other.to_string(),
    }
}

fn session_id() -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes: [u8; 10] = random_bytes();
    let tail: String = bytes.iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect();
    format!("jk_{tail}")
}

/// A session id: "jk_" and 6 to 20 letters and digits.
pub fn valid_session_id(id: &str) -> bool {
    id.strip_prefix("jk_").is_some_and(|t| (6..=20).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

fn killpg(pid: i32, signal: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    // SAFETY: kill(2) with a process group of a kernel that Enigma started; no memory is touched.
    unsafe { libc::kill(-pid, signal) == 0 }
}

fn kill_pid(pid: i32, signal: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    // SAFETY: as above, for the process itself.
    unsafe { libc::kill(pid, signal) == 0 }
}

fn exit_text(status: std::process::ExitStatus) -> String {
    use std::os::unix::process::ExitStatusExt;
    if let Some(sig) = status.signal() {
        let name = match sig {
            1 => "SIGHUP",
            2 => "SIGINT",
            6 => "SIGABRT",
            9 => "SIGKILL",
            11 => "SIGSEGV",
            15 => "SIGTERM",
            _ => return format!("signal {sig}"),
        };
        return name.to_owned();
    }
    format!("exit code {}", status.code().unwrap_or(-1))
}

async fn wait_exit(mut rx: ExitWatch) -> String {
    loop {
        if let Some(m) = rx.borrow_and_update().clone() {
            return m;
        }
        if rx.changed().await.is_err() {
            return rx.borrow().clone().unwrap_or_else(|| "The Jupyter kernel stopped.".to_owned());
        }
    }
}

/// A connection that failed because the process stopped: say why the process stopped.
async fn explain(e: EngineError, exit: &ExitWatch) -> EngineError {
    if e.code != "E_UNAVAILABLE" {
        return e;
    }
    match tokio::time::timeout(Duration::from_millis(500), wait_exit(exit.clone())).await {
        Ok(why) => EngineError::unavailable(why),
        Err(_) => e,
    }
}

/// Free TCP ports on 127.0.0.1 for the five sockets of a kernel.
fn free_ports(n: usize) -> Result<Vec<u16>> {
    let mut held = Vec::with_capacity(n);
    for _ in 0..n {
        let l = std::net::TcpListener::bind(("127.0.0.1", 0))?;
        held.push(l);
    }
    Ok(held.iter().filter_map(|l| l.local_addr().ok().map(|a| a.port())).collect())
}

/// The kernels that a crash of Enigma left behind stop. A kernel is ours when its command names our connection file.
fn reap_orphans(run_dir: &Path) {
    let Ok(entries) = std::fs::read_dir(run_dir) else { return };
    for entry in entries.flatten() {
        let pid_file = entry.path();
        if pid_file.extension().and_then(|e| e.to_str()) != Some("pid") {
            continue;
        }
        let conn_file = pid_file.with_extension("json");
        if let Some(pid) = std::fs::read_to_string(&pid_file).ok().and_then(|t| t.trim().parse::<i32>().ok()).filter(|p| *p > 1) {
            let command = std::process::Command::new("/bin/ps").args(["-o", "command=", "-p", &pid.to_string()]).output();
            if let Ok(out) = command
                && String::from_utf8_lossy(&out.stdout).contains(conn_file.to_string_lossy().as_ref())
            {
                killpg(pid, libc::SIGKILL);
                tracing::info!(pid, "stopped a Jupyter kernel that an earlier run left");
            }
        }
        let _ = std::fs::remove_file(&pid_file);
        let _ = std::fs::remove_file(&conn_file);
    }
}

impl Mgr {
    pub fn new(core: &Arc<Core>, options: Options) -> Arc<Self> {
        let run_dir = core.data_dir.join("jupyter").join("run");
        reap_orphans(&run_dir);
        Arc::new(Self {
            core: Arc::downgrade(core),
            sessions: Mutex::new(Vec::new()),
            run_dir,
            spec_env: options.spec_env.unwrap_or_else(|| SpecEnv::from_process(&core.home)),
            boot: options.boot.unwrap_or(BOOT),
            closed: AtomicBool::new(false),
            masker: RwLock::new(None),
        })
    }

    pub fn set_masker(&self, masker: Arc<dyn Masker>) {
        *self.masker.write().unwrap_or_else(|e| e.into_inner()) = Some(masker);
    }

    fn mask(&self) -> Mask {
        Mask(self.masker.read().unwrap_or_else(|e| e.into_inner()).clone())
    }

    fn publish(&self, event: &str, data: Value) {
        if let Some(core) = self.core.upgrade() {
            core.bus.publish(event, data);
        }
    }

    // ---- Lookup ----------------------------------------------------------------------------------

    pub async fn specs(&self, root: &Path) -> Vec<KernelSpec> {
        let env = self.spec_env.clone();
        let root = root.to_path_buf();
        tokio::task::spawn_blocking(move || find_kernel_specs(&env, Some(&root))).await.unwrap_or_default()
    }

    pub fn list(&self, repo_id: Option<&str>) -> Vec<Info> {
        let all = lock(&self.sessions).clone();
        all.iter().filter(|s| repo_id.is_none_or(|r| s.repo_id == r)).map(|s| s.info()).collect()
    }

    fn get(&self, id: &str, repo_id: &str) -> Result<Arc<Session>> {
        lock(&self.sessions)
            .iter()
            .find(|s| s.id == id && s.repo_id == repo_id)
            .cloned()
            .ok_or_else(|| EngineError::not_found("No Jupyter session has this id."))
    }

    fn live(st: &St) -> Result<Arc<JupyterClient>> {
        match (&st.client, st.info.state) {
            (Some(c), State::Idle | State::Busy) => Ok(c.clone()),
            _ => Err(EngineError::conflict("The Jupyter kernel is not ready.")),
        }
    }

    // ---- Start, restart, stop --------------------------------------------------------------------

    pub async fn start(self: &Arc<Self>, repo: Repo, spec_id: &str, conn: u64) -> Result<Info> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(EngineError::unavailable("Enigma stops."));
        }
        let spec = self
            .specs(&repo.root)
            .await
            .into_iter()
            .find(|s| s.id == spec_id)
            .ok_or_else(|| EngineError::not_found("No installed Jupyter kernel has this id."))?;
        let id = session_id();
        let s = Arc::new(Session {
            id: id.clone(),
            repo_id: repo.id.clone(),
            root: repo.root.clone(),
            conn_file: self.run_dir.join(format!("{id}.json")),
            st: Mutex::new(St {
                info: Info {
                    id: id.clone(),
                    repo_id: repo.id.clone(),
                    spec_id: spec.id.clone(),
                    display_name: spec.display_name.clone(),
                    language: spec.language.clone(),
                    implementation: None,
                    state: State::Starting,
                    pid: None,
                    started_at: now_iso(),
                    variables: false,
                    banner: None,
                    message: None,
                },
                child_pid: None,
                exit: None,
                client: None,
                done: None,
                stderr: String::new(),
                history: VecDeque::new(),
                history_size: 0,
                seq: 0,
                viewers: BTreeSet::from([conn]),
                pending_input: None,
                helper: false,
                generation: 0,
            }),
            spec,
        });
        {
            let mut list = lock(&self.sessions);
            let running: Vec<&Arc<Session>> = list.iter().filter(|x| lock(&x.st).info.state != State::Dead).collect();
            if running.iter().filter(|x| x.repo_id == repo.id).count() >= MAX_PER_REPO {
                return Err(EngineError::limit(format!("A repo can have at most {MAX_PER_REPO} Jupyter kernels.")));
            }
            if running.len() >= MAX_RUNNING {
                return Err(EngineError::limit(format!("Moss can have at most {MAX_RUNNING} Jupyter kernels.")));
            }
            // Forget the oldest dead sessions of the repo, so the list does not grow.
            let dead: Vec<String> = list
                .iter()
                .filter(|x| x.repo_id == repo.id && lock(&x.st).info.state == State::Dead)
                .map(|x| x.id.clone())
                .collect();
            let forget = dead.len().saturating_sub(3);
            list.retain(|x| !dead[..forget].contains(&x.id));
            list.push(s.clone());
        }
        self.publish("jupyter.started", json!({ "id": id, "repoId": repo.id, "displayName": s.spec.display_name }));
        if let Err(e) = self.boot(&s).await {
            // A start that fails leaves no process.
            self.fail(&s, &e.message).await;
            return Err(e);
        }
        Ok(s.info())
    }

    /// Start the process of a session and wait until the kernel answers. When the ports that Enigma chose
    /// were taken in the meantime (by another program: Enigma frees them before the kernel binds them), the
    /// kernel starts again with new ports, at most three times.
    async fn boot(self: &Arc<Self>, s: &Arc<Session>) -> Result<()> {
        let core = self.core.upgrade().ok_or_else(|| EngineError::unavailable("Enigma stops."))?;
        let deadline = Instant::now() + self.boot;
        make_private_dir(&self.run_dir)?;
        let mut attempt = 0;
        let launched = loop {
            attempt += 1;
            match self.launch(&core, s, deadline).await {
                Ok(l) => break l,
                Err(f) if f.retry && attempt < 3 && Instant::now() + Duration::from_secs(10) < deadline => {
                    tracing::debug!(session = %s.id, "the ports of a kernel were taken; trying again with new ports");
                    self.kill(s).await;
                }
                Err(mut f) => {
                    f.error.details = None;
                    return Err(f.error);
                }
            }
        };
        let Launched { client, exit: exit_rx } = launched;
        // The kernel answers kernel_info when it is ready. iopub works when its first status arrives.
        let mut reply: Option<JupyterMessage> = None;
        let mut tries = 0;
        while tries < 40 && (reply.is_none() || client.iopub_seen() == 0) && Instant::now() < deadline {
            tries += 1;
            let wait = deadline.saturating_duration_since(Instant::now()).clamp(Duration::from_millis(500), Duration::from_secs(5));
            let sent = client.request(Channel::Shell, "kernel_info_request", json!({}), true)?;
            let got = tokio::select! {
                r = client.wait(sent, Some(wait)) => r,
                why = wait_exit(exit_rx.clone()) => return Err(EngineError::unavailable(why)),
            };
            match got {
                Ok(r) => reply = Some(r),
                Err(e) if e.code == "E_TIMEOUT" => {}
                Err(e) => return Err(explain(e, &exit_rx).await),
            }
            if reply.is_some() && client.iopub_seen() == 0 {
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
        }
        let Some(reply) = reply else {
            return Err(EngineError::timeout("The Jupyter kernel did not answer in time."));
        };
        let c = &reply.content;
        let mask = self.mask();
        {
            let mut st = lock(&s.st);
            st.info.implementation = c.get("implementation").and_then(Value::as_str).map(|v| trunc16(v, 40));
            st.info.banner = c.get("banner").and_then(Value::as_str).map(|b| trunc16(&mask.text(&strip_ansi(b)), 2000));
            if let Some(name) = c.pointer("/language_info/name").and_then(Value::as_str).filter(|n| !n.is_empty()) {
                st.info.language = trunc16(name, 40).to_lowercase();
            }
            st.info.variables = st.info.implementation.as_deref() == Some("ipython") && st.info.language == "python";
            st.helper = false;
        }
        self.set_state(s, State::Idle);
        Ok(())
    }

    /// One try: new ports and a connection file, the process, and the four sockets.
    async fn launch(self: &Arc<Self>, core: &Arc<Core>, s: &Arc<Session>, deadline: Instant) -> std::result::Result<Launched, Launch> {
        let fail = |error: EngineError| Launch { error, retry: false };
        let generation = {
            let mut st = lock(&s.st);
            st.generation += 1;
            st.generation
        };
        let ports = free_ports(5).map_err(fail)?;
        let &[shell, iopub, stdin, control, hb] = ports.as_slice() else {
            return Err(fail(EngineError::internal("Moss did not get ports for the kernel.")));
        };
        // A stop, the end of the consent or the end of Enigma can come in the meantime.
        let cancelled = || EngineError::new("E_CANCELLED", "The start of the Jupyter kernel stopped.");
        if lock(&s.st).generation != generation || !lock(&self.sessions).iter().any(|x| x.id == s.id) || self.closed.load(Ordering::SeqCst) {
            return Err(fail(cancelled()));
        }
        // The consent again, just before the spawn.
        core.require(&s.repo_id, Scope::Shell).map_err(fail)?;
        let info = ConnectionInfo {
            ip: "127.0.0.1".into(),
            transport: "tcp".into(),
            shell_port: shell,
            iopub_port: iopub,
            stdin_port: stdin,
            control_port: control,
            hb_port: hb,
            key: hex(&random_bytes::<32>()),
            signature_scheme: "hmac-sha256".into(),
            kernel_name: s.spec.name.clone(),
        };
        write_private(&s.conn_file, &serde_json::to_vec(&info).map_err(|e| EngineError::internal(e.to_string())).map_err(fail)?).map_err(fail)?;

        let argv: Vec<String> = s.spec.argv.iter().map(|a| a.replace("{connection_file}", &s.conn_file.to_string_lossy())).collect();
        let mut cmd = tokio::process::Command::new(&argv[0]);
        cmd.args(&argv[1..])
            .current_dir(&s.root)
            .env_clear()
            .envs(self.kernel_env(s))
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            // Its own process group: an interrupt and a stop reach the processes that the kernel starts.
            .process_group(0)
            .kill_on_drop(true);
        let mut child = cmd.spawn().map_err(|e| {
            let _ = std::fs::remove_file(&s.conn_file);
            fail(EngineError::unavailable(format!("The Jupyter kernel did not start: {e}")))
        })?;
        let pid = child.id().and_then(|p| i32::try_from(p).ok());
        let (exit_tx, exit_rx) = watch::channel::<Option<String>>(None);
        {
            let mut st = lock(&s.st);
            if st.generation != generation {
                drop(st);
                if let Some(p) = pid {
                    killpg(p, libc::SIGKILL);
                }
                return Err(fail(cancelled()));
            }
            st.child_pid = pid;
            st.exit = Some(exit_rx.clone());
            st.info.pid = pid.and_then(|p| u32::try_from(p).ok());
            st.stderr.clear();
        }
        if let Some(p) = pid {
            let _ = write_private(&s.conn_file.with_extension("pid"), p.to_string().as_bytes());
        }
        // The output of the process stays out of the logs. Its end can say why the kernel stopped.
        let mut drains = Vec::new();
        if let Some(out) = child.stdout.take() {
            drains.push(tokio::spawn(drain(s.clone(), out)));
        }
        if let Some(err) = child.stderr.take() {
            drains.push(tokio::spawn(drain(s.clone(), err)));
        }
        {
            let (mgr, s, pid_file) = (Arc::downgrade(self), s.clone(), s.conn_file.with_extension("pid"));
            tokio::spawn(async move {
                let status = child.wait().await;
                let _ = std::fs::remove_file(&pid_file);
                // The last output of the process may still come.
                for d in drains {
                    let _ = tokio::time::timeout(Duration::from_millis(300), d).await;
                }
                let why = match status {
                    Ok(status) => format!("The Jupyter kernel stopped ({}).", exit_text(status)),
                    Err(_) => "The Jupyter kernel stopped.".to_owned(),
                };
                let tail = {
                    let st = lock(&s.st);
                    let clean = strip_ansi(&st.stderr);
                    let lines: Vec<&str> = clean.trim().lines().collect();
                    trunc16(&lines[lines.len().saturating_sub(3)..].join(" "), 300)
                };
                let message = if tail.is_empty() { why } else { format!("{why} {tail}") };
                let _ = exit_tx.send(Some(message.clone()));
                if lock(&s.st).generation == generation
                    && let Some(mgr) = mgr.upgrade()
                {
                    mgr.dead(&s, &message);
                }
            });
        }

        let (tx, rx) = mpsc::unbounded_channel();
        let client = tokio::select! {
            r = JupyterClient::connect(&info, tx, deadline) => match r {
                Ok(c) => c,
                Err(e) => {
                    let handshake = e.details.is_some();
                    let e = explain(e, &exit_rx).await;
                    // A connection that failed in its handshake with a process that is still there: not a kernel on this port.
                    let retry = (handshake && exit_rx.borrow().is_none()) || e.message.contains("Address already in use");
                    return Err(Launch { error: e, retry });
                }
            },
            why = wait_exit(exit_rx.clone()) => {
                let retry = why.contains("Address already in use");
                return Err(Launch { error: EngineError::unavailable(why), retry });
            }
        };
        let client = Arc::new(client);
        let (done_tx, done_rx) = mpsc::unbounded_channel();
        {
            let mut st = lock(&s.st);
            if st.generation != generation {
                drop(st);
                client.close();
                return Err(fail(cancelled()));
            }
            st.client = Some(client.clone());
            st.done = Some(done_tx);
        }
        tokio::spawn(run_events(Arc::downgrade(self), s.clone(), Arc::downgrade(&client), generation, rx, done_rx, exit_rx.clone()));
        Ok(Launched { client, exit: exit_rx })
    }

    /// The environment of a kernel: a clean list, as that of a terminal.
    fn kernel_env(&self, s: &Session) -> Vec<(String, String)> {
        let var = |k: &str, d: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).unwrap_or_else(|| d.to_owned());
        let path: Vec<String> = self.spec_env.path.iter().map(|p| p.to_string_lossy().into_owned()).collect();
        let mut env: Vec<(String, String)> = vec![
            ("PATH".into(), path.join(":")),
            ("HOME".into(), self.spec_env.home.to_string_lossy().into_owned()),
            ("LANG".into(), var("LANG", "en_US.UTF-8")),
            ("TMPDIR".into(), var("TMPDIR", "/tmp")),
            ("USER".into(), var("USER", "")),
            ("LOGNAME".into(), var("LOGNAME", "")),
            // Tracebacks with colors, as in a terminal.
            ("TERM".into(), "xterm-256color".into()),
            // debugpy warns about frozen modules without this.
            ("PYDEVD_DISABLE_FILE_VALIDATION".into(), "1".into()),
            ("MOSS_JUPYTER".into(), s.id.clone()),
        ];
        for (k, v) in std::env::vars() {
            // The user site of Python moves with HOME; PYTHONUSERBASE keeps it where you set it.
            if !v.is_empty() && (k.starts_with("LC_") || k == "PYTHONUSERBASE") {
                env.push((k, v));
            }
        }
        env.extend(s.spec.env.iter().map(|(k, v)| (k.clone(), v.clone())));
        env
    }

    fn set_state(&self, s: &Session, state: State) {
        {
            let mut st = lock(&s.st);
            if st.info.state == state {
                return;
            }
            st.info.state = state;
        }
        self.publish("jupyter.state", json!({ "id": s.id, "repoId": s.repo_id, "state": state }));
    }

    fn dead(&self, s: &Session, message: &str) {
        let client = {
            let mut st = lock(&s.st);
            if st.info.state == State::Dead {
                return;
            }
            st.info.message = Some(message.to_owned());
            st.info.pid = None;
            st.pending_input = None;
            st.done = None;
            st.client.take()
        };
        if let Some(c) = client {
            c.close();
        }
        let _ = std::fs::remove_file(&s.conn_file);
        self.set_state(s, State::Dead);
    }

    /// Stop the process of a session that failed, then mark the session dead.
    async fn fail(&self, s: &Arc<Session>, message: &str) {
        self.kill(s).await;
        self.dead(s, message);
    }

    /// Stop the process of a session: a shutdown request, then SIGKILL for its process group after 2 s.
    async fn kill(&self, s: &Arc<Session>) {
        let (client, pid, exit) = {
            let mut st = lock(&s.st);
            st.generation += 1;
            st.pending_input = None;
            st.done = None;
            (st.client.take(), st.child_pid.take(), st.exit.take())
        };
        // A kernel that connected is asked to shut down. One that did not has nobody to ask.
        let polite = client.is_some();
        if let Some(client) = client {
            // The kernel is gone, or does not answer: the close follows.
            let _ = client.call(Channel::Control, "shutdown_request", json!({ "restart": false }), Duration::from_millis(1500), true).await;
            client.close();
        }
        if let (Some(pid), Some(exit)) = (pid, exit) {
            // A process that exited already has no group to stop (its number may be another one by now).
            if exit.borrow().is_none() {
                if !polite || tokio::time::timeout(Duration::from_secs(2), wait_exit(exit.clone())).await.is_err() {
                    killpg(pid, libc::SIGKILL);
                    kill_pid(pid, libc::SIGKILL);
                    let _ = tokio::time::timeout(Duration::from_secs(1), wait_exit(exit)).await;
                }
                // The processes that the kernel started go with it.
                killpg(pid, libc::SIGKILL);
            }
        }
        let _ = std::fs::remove_file(&s.conn_file);
        let _ = std::fs::remove_file(s.conn_file.with_extension("pid"));
        lock(&s.st).info.pid = None;
    }

    /// Start the kernel again: a new process with no variables. The output starts again.
    pub async fn restart(self: &Arc<Self>, id: &str, repo_id: &str) -> Result<Info> {
        let s = self.get(id, repo_id)?;
        {
            let mut st = lock(&s.st);
            if matches!(st.info.state, State::Starting | State::Restarting) {
                return Err(EngineError::conflict("The Jupyter kernel is starting."));
            }
            st.info.state = State::Restarting;
        }
        self.publish("jupyter.state", json!({ "id": s.id, "repoId": s.repo_id, "state": State::Restarting }));
        self.kill(&s).await;
        {
            let mut st = lock(&s.st);
            st.info.message = None;
            st.history.clear();
            st.history_size = 0;
            st.info.started_at = now_iso();
        }
        self.push(&s, json!({ "type": "restart", "msgId": "" }));
        if let Err(e) = self.boot(&s).await {
            self.fail(&s, &e.message).await;
            return Err(e);
        }
        Ok(s.info())
    }

    pub async fn stop(&self, id: &str, repo_id: &str) -> Result<bool> {
        let s = self.get(id, repo_id)?;
        lock(&self.sessions).retain(|x| x.id != id);
        self.kill(&s).await;
        self.publish("jupyter.stopped", json!({ "id": id, "repoId": repo_id }));
        Ok(true)
    }

    /// Stop all sessions of a repo, for example when its consent ends. The kernels stop in the background.
    pub fn kill_repo(self: &Arc<Self>, repo_id: &str, reason: &str) -> usize {
        let gone: Vec<Arc<Session>> = {
            let mut list = lock(&self.sessions);
            let gone = list.iter().filter(|s| s.repo_id == repo_id).cloned().collect();
            list.retain(|s| s.repo_id != repo_id);
            gone
        };
        for s in &gone {
            self.publish("jupyter.stopped", json!({ "id": s.id, "repoId": repo_id, "reason": reason }));
        }
        let n = gone.len();
        match tokio::runtime::Handle::try_current() {
            Ok(h) => {
                for s in gone {
                    let mgr = self.clone();
                    h.spawn(async move { mgr.kill(&s).await });
                }
            }
            // No runtime to wait in: the process groups get SIGKILL at once.
            Err(_) => gone.iter().for_each(|s| hard_kill(s)),
        }
        n
    }

    /// Stop every session. Used when Enigma ends.
    pub async fn close_all(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let all: Vec<Arc<Session>> = std::mem::take(&mut *lock(&self.sessions));
        for s in all {
            self.kill(&s).await;
        }
    }

    pub fn disconnected(&self, conn: u64) {
        for s in lock(&self.sessions).iter() {
            lock(&s.st).viewers.remove(&conn);
        }
    }

    // ---- Output ----------------------------------------------------------------------------------

    /// Keep an output in the history of the session, and send it to the connections that show the session.
    fn push(&self, s: &Session, output: Value) {
        let size = output.to_string().len();
        // The publish stays under the lock that gives the number: the reader of the kernel, a restart
        // and the end of the kernel push at once, and a screen drops an output whose number is not
        // above the last one it got.
        let mut st = lock(&s.st);
        st.seq += 1;
        let seq = st.seq;
        st.history.push_back((seq, output.clone(), size));
        st.history_size += size;
        while st.history_size > HISTORY_CHARS && st.history.len() > 1 {
            if let Some((_, _, old)) = st.history.pop_front() {
                st.history_size -= old;
            }
        }
        // Only the screens that show the session get its output.
        let conns: Vec<u64> = st.viewers.iter().copied().collect();
        if let Some(core) = self.core.upgrade() {
            core.bus.publish_to("jupyter.output", json!({ "id": s.id, "seq": seq, "output": output }), &conns);
        }
    }

    /// Keep the known types of a MIME bundle, in their limits, with the secrets hidden.
    fn bundle(data: Option<&Value>, m: &Mask) -> Value {
        let mut out = Map::new();
        let Some(data) = data.and_then(Value::as_object) else { return Value::Object(out) };
        for (mime, value) in data {
            if !MIME_OK.contains(&mime.as_str()) {
                continue;
            }
            if mime == "application/json" {
                if value.to_string().len() <= TEXT_MAX {
                    out.insert(mime.clone(), m.deep(value.clone()));
                }
                continue;
            }
            let text = match value {
                Value::Array(a) => a.iter().map(|x| js_text(Some(x))).collect::<String>(),
                Value::String(s) => s.clone(),
                _ => continue,
            };
            if mime.starts_with("image/") && mime != "image/svg+xml" {
                if u16_len(&text) <= IMAGE_MAX {
                    out.insert(mime.clone(), Value::String(text.split_whitespace().collect()));
                }
                continue;
            }
            if u16_len(&text) > if mime == "image/svg+xml" { IMAGE_MAX } else { TEXT_MAX } {
                continue;
            }
            let text = if MASKED_MIME.contains(&mime.as_str()) { m.text(&text) } else { text };
            out.insert(mime.clone(), Value::String(text));
        }
        Value::Object(out)
    }

    /// One message of iopub. Gives the id of the run when it was "idle" for it.
    fn on_iopub(&self, s: &Arc<Session>, client: &JupyterClient, msg: &JupyterMessage) -> Option<String> {
        let parent = msg.parent_id().to_owned();
        let c = &msg.content;
        let typ = msg.msg_type();
        // A kernel that is dead does not come back with a late status.
        if lock(&s.st).info.state == State::Dead {
            return None;
        }
        if client.is_internal(&parent) {
            if typ == "status" && c.get("execution_state").and_then(Value::as_str) == Some("idle") {
                client.forget_internal(&parent);
            }
            return None;
        }
        let m = self.mask();
        let count = || c.get("execution_count").filter(|n| n.is_number()).cloned().unwrap_or(Value::Null);
        match typ {
            "status" => match c.get("execution_state").and_then(Value::as_str) {
                Some("busy") => self.set_state(s, State::Busy),
                Some("idle") => {
                    self.set_state(s, State::Idle);
                    return Some(parent);
                }
                _ => {}
            },
            "execute_input" => self.push(
                s,
                json!({
                    "type": "input",
                    "msgId": parent,
                    // The echo of the code gets the masks too, as the echo of a terminal does.
                    "code": m.text(&trunc16(&js_text(c.get("code")), TEXT_MAX)),
                    "count": count(),
                    "at": now_ms(),
                }),
            ),
            "stream" => self.push(
                s,
                json!({
                    "type": "stream",
                    "msgId": parent,
                    "name": if c.get("name").and_then(Value::as_str) == Some("stderr") { "stderr" } else { "stdout" },
                    "text": m.text(&trunc16(&js_text(c.get("text")), TEXT_MAX)),
                }),
            ),
            "execute_result" => self.push(s, json!({ "type": "result", "msgId": parent, "count": count(), "data": Self::bundle(c.get("data"), &m) })),
            "display_data" | "update_display_data" => {
                let display_id = c.pointer("/transient/display_id").and_then(Value::as_str);
                let data = Self::bundle(c.get("data"), &m);
                match (typ, display_id) {
                    ("update_display_data", Some(id)) => self.push(s, json!({ "type": "update", "msgId": parent, "data": data, "displayId": id })),
                    _ => self.push(s, json!({ "type": "display", "msgId": parent, "data": data, "displayId": display_id })),
                }
            }
            "error" => {
                let traceback: Vec<String> = c
                    .get("traceback")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().take(200).map(|x| js_text(Some(x))).collect())
                    .unwrap_or_default();
                let joined = m.text(&trunc16(&traceback.join("\n"), TEXT_MAX));
                self.push(
                    s,
                    json!({
                        "type": "error",
                        "msgId": parent,
                        "ename": m.text(&trunc16(&c.get("ename").map(|e| js_text(Some(e))).unwrap_or_else(|| "Error".into()), 200)),
                        "evalue": m.text(&trunc16(&js_text(c.get("evalue")), 20_000)),
                        "traceback": joined.split('\n').collect::<Vec<_>>(),
                    }),
                );
            }
            "clear_output" => self.push(s, json!({ "type": "clear", "msgId": parent, "wait": c.get("wait") == Some(&Value::Bool(true)) })),
            _ => {}
        }
        None
    }

    fn on_stdin(&self, s: &Arc<Session>, client: &JupyterClient, msg: &JupyterMessage) {
        if msg.msg_type() != "input_request" {
            return;
        }
        let parent = msg.parent_id().to_owned();
        if client.is_internal(&parent) {
            let _ = client.input_reply(&msg.header, "");
            return;
        }
        let password = msg.content.get("password") == Some(&Value::Bool(true));
        lock(&s.st).pending_input = Some((msg.header.clone(), password));
        let m = self.mask();
        self.push(
            s,
            json!({
                "type": "input-request",
                "msgId": parent,
                "prompt": m.text(&trunc16(&js_text(msg.content.get("prompt")), 2000)),
                "password": password,
            }),
        );
    }

    /// The "done" of a run: its status, and the variables after it from the user expression of the run.
    fn done_output(&self, s: &Session, msg_id: &str, reply: &JupyterMessage) -> Value {
        let c = &reply.content;
        let mut vars = Value::Null;
        if let Some(v) = c.pointer(&format!("/user_expressions/{LISTING_KEY}")) {
            if v.get("status").and_then(Value::as_str) == Some("ok") {
                if let Some(rows) = v.pointer("/data/application~1json").filter(|r| r.is_array()) {
                    vars = self.mask().deep(rows.clone());
                }
            } else {
                // The helper is gone, for example after "%reset". It loads again at the next run.
                lock(&s.st).helper = false;
            }
        }
        json!({
            "type": "done",
            "msgId": msg_id,
            "status": c.get("status").map(|x| js_text(Some(x))).unwrap_or_else(|| "ok".into()),
            "count": c.get("execution_count").filter(|n| n.is_number()).cloned().unwrap_or(Value::Null),
            "at": now_ms(),
            "vars": vars,
        })
    }

    // ---- Run code --------------------------------------------------------------------------------

    /// Run code in the console. The output comes as "jupyter.output" events.
    ///
    /// In an IPython kernel, the run also asks for the listing of the variables as a user expression of the
    /// same request, so the values after the run come with its end ("done"), with no second request that
    /// could see other values. The helper loads first, in silence, when it is not in the kernel yet.
    pub fn execute(self: &Arc<Self>, id: &str, repo_id: &str, code: &str) -> Result<String> {
        let s = self.get(id, repo_id)?;
        let (client, snapshot, load_helper, done) = {
            let mut st = lock(&s.st);
            let client = Self::live(&st)?;
            let load = st.info.variables && !st.helper;
            if load {
                st.helper = true;
            }
            (client, st.info.variables, load, st.done.clone())
        };
        if load_helper {
            let setup = client.request(
                Channel::Shell,
                "execute_request",
                json!({ "code": VARIABLES_HELPER, "silent": true, "store_history": false, "user_expressions": {}, "allow_stdin": false }),
                true,
            )?;
            let (c, s) = (client.clone(), s.clone());
            tokio::spawn(async move {
                let ok = matches!(c.wait(setup, None).await, Ok(r) if r.content.get("status").and_then(Value::as_str) == Some("ok"));
                if !ok {
                    lock(&s.st).helper = false;
                }
            });
        }
        let expressions = if snapshot { json!({ LISTING_KEY: format!("{HELPER_NAME}.listing()") }) } else { json!({}) };
        let sent = client.request(
            Channel::Shell,
            "execute_request",
            json!({
                "code": code,
                "silent": false,
                "store_history": true,
                "user_expressions": expressions,
                "allow_stdin": true,
                "stop_on_error": true,
            }),
            false,
        )?;
        let msg_id = sent.msg_id.clone();
        let (c, run) = (client.clone(), msg_id.clone());
        tokio::spawn(async move {
            // A kernel that ends has no reply: no "done".
            if let (Ok(reply), Some(done)) = (c.wait(sent, None).await, done) {
                let _ = done.send((run, reply));
            }
        });
        Ok(msg_id)
    }

    /// The answer to an input request (input() in Python).
    pub fn input(&self, id: &str, repo_id: &str, value: &str) -> Result<()> {
        let s = self.get(id, repo_id)?;
        let (client, pending) = {
            let mut st = lock(&s.st);
            let client = Self::live(&st)?;
            let Some(p) = st.pending_input.take() else {
                return Err(EngineError::conflict("The kernel does not wait for input."));
            };
            (client, p)
        };
        client.input_reply(&pending.0, value)?;
        // A password does not go into the output.
        self.push(&s, json!({ "type": "input-reply", "msgId": "", "value": if pending.1 { "" } else { value } }));
        Ok(())
    }

    /// Stop the code that runs now (KeyboardInterrupt in Python).
    pub async fn interrupt(&self, id: &str, repo_id: &str) -> Result<()> {
        let s = self.get(id, repo_id)?;
        let (client, pid) = {
            let mut st = lock(&s.st);
            let client = Self::live(&st)?;
            st.pending_input = None;
            (client, st.child_pid)
        };
        if s.spec.interrupt_message {
            client.call(Channel::Control, "interrupt_request", json!({}), Duration::from_secs(5), false).await?;
        } else if let Some(pid) = pid
            && !killpg(pid, libc::SIGINT)
        {
            kill_pid(pid, libc::SIGINT);
        }
        Ok(())
    }

    pub fn attach(&self, id: &str, repo_id: &str, conn: u64) -> Result<Value> {
        let s = self.get(id, repo_id)?;
        let mut st = lock(&s.st);
        st.viewers.insert(conn);
        let outputs: Vec<Value> = st.history.iter().map(|(seq, out, _)| json!({ "seq": seq, "output": out })).collect();
        Ok(json!({ "session": st.info, "outputs": outputs, "seq": st.seq }))
    }

    pub fn detach(&self, id: &str, repo_id: &str, conn: u64) -> Result<bool> {
        let s = self.get(id, repo_id)?;
        Ok(lock(&s.st).viewers.remove(&conn))
    }

    // ---- Questions to the kernel -----------------------------------------------------------------

    fn client(&self, id: &str, repo_id: &str) -> Result<Arc<JupyterClient>> {
        let s = self.get(id, repo_id)?;
        Self::live(&lock(&s.st))
    }

    /// Completions at a place in the code (a UTF-16 offset).
    pub async fn complete(&self, id: &str, repo_id: &str, code: &str, cursor: usize) -> Result<Value> {
        let client = self.client(id, repo_id)?;
        let reply = client
            .call(Channel::Shell, "complete_request", json!({ "code": code, "cursor_pos": to_code_points(code, cursor) }), Duration::from_secs(5), true)
            .await?;
        let c = &reply.content;
        let matches: Vec<String> = c
            .get("matches")
            .and_then(Value::as_array)
            .map(|a| a.iter().take(200).map(|m| trunc16(&js_text(Some(m)), 200)).collect())
            .unwrap_or_default();
        let point = |key: &str| c.get(key).and_then(Value::as_u64).map_or(cursor, |p| from_code_points(code, p as usize));
        Ok(json!({ "matches": matches, "from": point("cursor_start"), "to": point("cursor_end") }))
    }

    /// The help of the name at a place in the code.
    pub async fn inspect(&self, id: &str, repo_id: &str, code: &str, cursor: usize) -> Result<Value> {
        let client = self.client(id, repo_id)?;
        let reply = client
            .call(
                Channel::Shell,
                "inspect_request",
                json!({ "code": code, "cursor_pos": to_code_points(code, cursor), "detail_level": 0 }),
                Duration::from_secs(5),
                true,
            )
            .await?;
        let text = reply.content.pointer("/data/text~1plain").and_then(Value::as_str).unwrap_or("");
        Ok(json!({
            "found": reply.content.get("found") == Some(&Value::Bool(true)),
            "text": self.mask().text(&trunc16(&strip_ansi(text), 100_000)),
        }))
    }

    /// Is the code complete, or does the console need more lines?
    pub async fn is_complete(&self, id: &str, repo_id: &str, code: &str) -> Result<Value> {
        let client = self.client(id, repo_id)?;
        let reply = client.call(Channel::Shell, "is_complete_request", json!({ "code": code }), Duration::from_secs(3), true).await?;
        let c = &reply.content;
        Ok(json!({
            "status": c.get("status").and_then(Value::as_str).unwrap_or("unknown"),
            "indent": trunc16(&js_text(c.get("indent")), 40),
        }))
    }

    /// Evaluate one expression of the helper in silence (no output, no history).
    async fn expression(&self, id: &str, repo_id: &str, expression: &str) -> Result<Value> {
        let s = self.get(id, repo_id)?;
        let (client, variables, helper) = {
            let st = lock(&s.st);
            (Self::live(&st)?, st.info.variables, st.helper)
        };
        if !variables {
            return Err(EngineError::unavailable("The Variable Explorer needs an IPython kernel (Python)."));
        }
        let busy = |e: EngineError| {
            if e.code == "E_TIMEOUT" { EngineError::busy("The kernel is busy. Moss shows the variables when it is free.") } else { e }
        };
        if !helper {
            let setup = client
                .call(
                    Channel::Shell,
                    "execute_request",
                    json!({ "code": VARIABLES_HELPER, "silent": true, "store_history": false, "user_expressions": {}, "allow_stdin": false }),
                    Duration::from_secs(15),
                    true,
                )
                .await
                .map_err(busy)?;
            if setup.content.get("status").and_then(Value::as_str) != Some("ok") {
                lock(&s.st).info.variables = false;
                return Err(EngineError::unavailable("The Variable Explorer does not work in this kernel."));
            }
            lock(&s.st).helper = true;
        }
        let reply = client
            .call(
                Channel::Shell,
                "execute_request",
                json!({ "code": "", "silent": true, "store_history": false, "user_expressions": { "v": expression }, "allow_stdin": false }),
                Duration::from_secs(15),
                true,
            )
            .await
            .map_err(busy)?;
        let v = reply.content.pointer("/user_expressions/v");
        if v.and_then(|v| v.get("status")).and_then(Value::as_str) != Some("ok") {
            // The helper is gone, for example after "%reset". It loads again next time.
            lock(&s.st).helper = false;
            let why = v.and_then(|v| v.get("evalue")).and_then(Value::as_str).unwrap_or("no answer");
            return Err(EngineError::unavailable(format!("Moss could not read the variables: {why}.")));
        }
        let data = v.and_then(|v| v.pointer("/data/application~1json")).cloned().unwrap_or(Value::Null);
        Ok(self.mask().deep(data))
    }

    pub async fn variables(&self, id: &str, repo_id: &str, preview: bool) -> Result<Value> {
        self.expression(id, repo_id, &format!("{HELPER_NAME}.listing({})", if preview { "True" } else { "" })).await
    }

    pub async fn variable(&self, id: &str, repo_id: &str, name: &str) -> Result<Value> {
        // A JSON string is a valid Python string literal.
        let literal = serde_json::to_string(name).map_err(|e| EngineError::internal(e.to_string()))?;
        self.expression(id, repo_id, &format!("{HELPER_NAME}.detail({literal})")).await
    }
}

/// What the loop of the events woke up for.
enum Wake {
    Client(ClientEvent),
    Done(String, JupyterMessage),
    Tick,
}

/// The loop of one boot: the messages of iopub and stdin, in their order. It ends with the kernel.
/// It holds the manager only while it handles an event, so the kernels stop when the manager is dropped.
async fn run_events(
    mgr: Weak<Mgr>,
    s: Arc<Session>,
    client: Weak<JupyterClient>,
    generation: u64,
    mut rx: mpsc::UnboundedReceiver<ClientEvent>,
    mut done_rx: mpsc::UnboundedReceiver<(String, JupyterMessage)>,
    exit: ExitWatch,
) {
    // The "done" of a run waits for the "idle" of the run on iopub, so the last output comes first.
    let mut idle: VecDeque<String> = VecDeque::new();
    let mut waiting: Vec<(String, Value, Instant)> = Vec::new();
    let mut done_open = true;
    loop {
        let next = waiting.iter().map(|w| w.2).min();
        let wake = tokio::select! {
            biased;
            ev = rx.recv() => match ev { Some(ev) => Wake::Client(ev), None => break },
            d = done_rx.recv(), if done_open => match d {
                Some((msg_id, reply)) => Wake::Done(msg_id, reply),
                None => {
                    done_open = false;
                    Wake::Tick
                }
            },
            _ = tokio::time::sleep_until(next.unwrap_or_else(|| Instant::now() + Duration::from_secs(3600)).into()), if next.is_some() => Wake::Tick,
        };
        let Some(mgr) = mgr.upgrade() else { break };
        if lock(&s.st).generation != generation {
            break;
        }
        match wake {
            Wake::Done(msg_id, reply) => {
                let out = mgr.done_output(&s, &msg_id, &reply);
                if idle.contains(&msg_id) {
                    mgr.push(&s, out);
                } else {
                    waiting.push((msg_id, out, Instant::now() + IDLE_WAIT));
                }
            }
            Wake::Tick => {}
            Wake::Client(event) => {
                let Some(client) = client.upgrade() else { break };
                match event {
                    ClientEvent::Iopub(msg) => {
                        if let Some(parent) = mgr.on_iopub(&s, &client, &msg) {
                            // "idle": the run is over on iopub.
                            idle.push_back(parent.clone());
                            if idle.len() > 64 {
                                idle.pop_front();
                            }
                            if let Some(at) = waiting.iter().position(|w| w.0 == parent) {
                                let (_, out, _) = waiting.remove(at);
                                mgr.push(&s, out);
                            }
                        }
                    }
                    ClientEvent::Stdin(msg) => mgr.on_stdin(&s, &client, &msg),
                    ClientEvent::Closed(reason) => {
                        let alive = {
                            let st = lock(&s.st);
                            st.generation == generation && st.info.state != State::Dead
                        };
                        if alive {
                            // The process may say why it stopped, a moment after its sockets closed.
                            let message = match tokio::time::timeout(Duration::from_millis(500), wait_exit(exit.clone())).await {
                                Ok(m) => m,
                                Err(_) => format!("The connection to the kernel closed: {reason}"),
                            };
                            drop(client);
                            mgr.fail(&s, &message).await;
                        }
                        break;
                    }
                }
            }
        }
        // A "done" that waited long enough for its "idle" goes out without it.
        let now = Instant::now();
        let mut i = 0;
        while i < waiting.len() {
            if waiting[i].2 <= now {
                let (_, out, _) = waiting.remove(i);
                mgr.push(&s, out);
            } else {
                i += 1;
            }
        }
    }
}

/// Stop a session at once, with no wait: its process group gets SIGKILL.
fn hard_kill(s: &Session) {
    let st = lock(&s.st);
    if let (Some(pid), Some(exit)) = (st.child_pid, &st.exit)
        && exit.borrow().is_none()
    {
        killpg(pid, libc::SIGKILL);
    }
    drop(st);
    let _ = std::fs::remove_file(&s.conn_file);
    let _ = std::fs::remove_file(s.conn_file.with_extension("pid"));
}

impl Drop for Mgr {
    /// When Enigma ends, every kernel stops.
    fn drop(&mut self) {
        let list = std::mem::take(&mut *lock(&self.sessions));
        list.iter().for_each(|s| hard_kill(s));
    }
}

/// Write a file that only your user can read, new.
fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let _ = std::fs::remove_file(path);
    let mut f = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(path)?;
    f.write_all(bytes)?;
    Ok(())
}

/// Read the output of the process of a session into its tail (the last 4000 characters).
/// A kernel that nobody reads would block on a full pipe, so this goes on until the end.
async fn drain(s: Arc<Session>, mut r: impl AsyncRead + Unpin) {
    let mut buf = vec![0u8; 4096];
    loop {
        match r.read(&mut buf).await {
            Ok(0) | Err(_) => return,
            Ok(n) => {
                let text = String::from_utf8_lossy(&buf[..n]).into_owned();
                let mut st = lock(&s.st);
                st.stderr.push_str(&text);
                let extra = st.stderr.chars().count().saturating_sub(4000);
                if extra > 0 {
                    st.stderr = st.stderr.chars().skip(extra).collect();
                }
            }
        }
    }
}
