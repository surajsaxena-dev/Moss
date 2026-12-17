//! The test runs of Moss (the test lanes): a test runner of the project runs as a child process,
//! its output goes to the screens, and its report gives the result of each test.
//!
//! Security:
//!
//! - A test run starts code of the project, as a terminal does, so it needs the consent "shell".
//!   Enigma checks it again just before the spawn, and the runs of a project stop when the consent
//!   ends and when the project leaves the list.
//! - The screens name a runner and test files. Enigma makes the argument list (`runners`) and
//!   spawns it with no shell.
//! - The runners download nothing: npm exec --offline --no, bun x --no-install, go test with
//!   GOPROXY=off, Gradle --offline, Maven -o. A wrapper (gradlew, mvnw) runs only when its
//!   distribution is on this computer.
//! - The report files are in the data folder of Enigma (vitest, Jest, node --test, pytest), or in
//!   the build folders of the project (Gradle, Maven): Enigma reads only the reports that are
//!   newer than the start of the run.
//! - Output and failure texts get the masks of the secrets. The screens never see an absolute path.

use crate::junit::{MAX_REPORT, TestCase, TestRun, parse_go_test_json, parse_jest_json, parse_junit_xml, summarize};
use crate::manager::make_private_dir;
use crate::mask::{MaskSource, MaskStream, Masker, NoMasks};
use crate::proc::{self, Exit};
use crate::repofiles::{DetectedRunner, Runner, detect_runners, group_tests, is_test_file, list_files, read_small};
use crate::runners::{ReportKind, TestCommand, TestCommandOptions, test_command};
use enigma_core::{Core, EngineError, Repo, Result};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeSet, HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, RwLock};
use std::time::{Duration, SystemTime};

pub const MAX_RUNNING: usize = 4;
const RUN_MS: u64 = 30 * 60_000;
const HISTORY_CHARS: usize = 1_000_000;
/// go test prints its JSON events on the standard output: Enigma keeps at most this much.
const MAX_GO_OUTPUT: usize = 20 * 1024 * 1024;
const MAX_REPORTS: usize = 400;
const REPORT_SKIP: &[&str] = &["node_modules", ".git", ".gradle", ".idea", ".venv", "venv", "__pycache__"];
const FLUSH_AFTER_MS: u64 = 150;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RunInfo {
    pub id: String,
    pub repo_id: String,
    pub runner: Runner,
    /// The folder of the runner (a repo path, "" for the root).
    pub dir: String,
    /// The number of test files, or "all".
    pub tests: Value,
    /// "running" or "ended".
    pub state: &'static str,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub exit_code: Option<i64>,
    /// What went wrong, or why the run stopped.
    pub message: Option<String>,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
}

struct Inner {
    info: RunInfo,
    viewers: BTreeSet<u64>,
    history: VecDeque<(u64, Value, usize)>,
    history_size: usize,
    seq: u64,
    stream: MaskStream,
    scheduled: bool,
    result: Option<TestRun>,
}

struct Run {
    core: Arc<Core>,
    repo: Repo,
    report_dir: PathBuf,
    dir: String,
    masker: Arc<dyn Masker>,
    inner: Mutex<Inner>,
    child_pid: AtomicU32,
    stopped: AtomicBool,
    /// The message of a stop that has not ended the run yet.
    stop_message: Mutex<Option<String>>,
    /// The JSON events of go test, for the result.
    go_out: Mutex<String>,
}

pub fn valid_test_id(id: &str) -> bool {
    id.strip_prefix("tst_").is_some_and(|t| (6..=20).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

fn new_test_id() -> String {
    const ABC: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let bytes: [u8; 12] = enigma_core::store::random_bytes();
    let tail: String = bytes.iter().map(|b| ABC[*b as usize % ABC.len()] as char).collect();
    format!("tst_{tail}")
}

fn no_run() -> EngineError {
    EngineError::not_found("No test run has this id.")
}

/// A glob of the runners ("**/build/test-results/test/*.xml") against a path with "/".
pub fn glob_matches(glob: &str, path: &str) -> bool {
    fn segment(g: &[char], p: &[char]) -> bool {
        match (g.first(), p.first()) {
            (None, None) => true,
            (Some('*'), _) => segment(&g[1..], p) || (!p.is_empty() && segment(g, &p[1..])),
            (Some('?'), Some(_)) => segment(&g[1..], &p[1..]),
            (Some(a), Some(b)) if a == b => segment(&g[1..], &p[1..]),
            _ => false,
        }
    }
    fn parts(g: &[&str], p: &[&str]) -> bool {
        match g.first() {
            None => p.is_empty(),
            Some(&"**") => (0..=p.len()).any(|k| parts(&g[1..], &p[k..])),
            Some(first) => {
                !p.is_empty() && segment(&first.chars().collect::<Vec<_>>(), &p[0].chars().collect::<Vec<_>>()) && parts(&g[1..], &p[1..])
            }
        }
    }
    let g: Vec<&str> = glob.split('/').collect();
    let p: Vec<&str> = path.split('/').collect();
    parts(&g, &p)
}

/// Find the report files of a glob in a folder: newer than `since`, at most 400.
pub fn find_reports(root: &Path, glob: &str, since: SystemTime) -> Vec<PathBuf> {
    let mut out = Vec::new();
    let limit = since.checked_sub(Duration::from_secs(1)).unwrap_or(since);
    fn walk(dir: &Path, rel: &str, depth: usize, glob: &str, limit: SystemTime, out: &mut Vec<PathBuf>) {
        if depth > 10 || out.len() >= MAX_REPORTS {
            return;
        }
        let Ok(rd) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            if out.len() >= MAX_REPORTS {
                return;
            }
            let name = e.file_name().to_string_lossy().into_owned();
            let path = if rel.is_empty() { name.clone() } else { format!("{rel}/{name}") };
            let Ok(ft) = e.file_type() else { continue };
            if ft.is_dir() {
                if !REPORT_SKIP.contains(&name.as_str()) {
                    walk(&e.path(), &path, depth + 1, glob, limit, out);
                }
            } else if ft.is_file() && glob_matches(glob, &path)
                && let Ok(meta) = e.metadata()
                    && meta.modified().is_ok_and(|m| m >= limit) && meta.len() as usize <= MAX_REPORT {
                        out.push(e.path());
                    }
        }
    }
    walk(root, "", 0, glob, limit, &mut out);
    out.sort();
    out
}

/// True when the wrapper of a JVM build (gradlew, mvnw) has its distribution on this computer. A
/// wrapper with no distribution would download it: Enigma then uses the build tool of the
/// computer, or stops.
pub fn wrapper_ready(root: &Path, dir: &str, build: Runner, home: &Path) -> bool {
    let base = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    let props = if build == Runner::Gradle { format!("{base}gradle/wrapper/gradle-wrapper.properties") } else { format!("{base}.mvn/wrapper/maven-wrapper.properties") };
    let text = read_small(root, &props, 64 * 1024).unwrap_or_default();
    let url = text
        .lines()
        .find_map(|l| {
            let l = l.trim_start();
            let rest = l.strip_prefix("distributionUrl")?.trim_start().strip_prefix('=')?;
            rest.split_whitespace().next().map(str::to_owned)
        })
        .unwrap_or_default();
    let last = url.rsplit('/').next().unwrap_or("");
    let name = last.strip_suffix(".zip").unwrap_or(last);
    let name = name.strip_suffix("-bin").or_else(|| name.strip_suffix("-all")).unwrap_or(name);
    if name.is_empty() {
        return false;
    }
    let dists = if build == Runner::Gradle { home.join(".gradle/wrapper/dists") } else { home.join(".m2/wrapper/dists") };
    std::fs::read_dir(dists).is_ok_and(|rd| {
        rd.flatten().any(|e| {
            let d = e.file_name().to_string_lossy().into_owned();
            d == name || d.starts_with(&format!("{name}-"))
        })
    })
}

/// A clean environment for a test run: no secret of Enigma, downloads of the tools off.
fn test_env(home: &Path) -> std::collections::BTreeMap<String, String> {
    let mut env = proc::clean_env(home, None);
    env.remove("FORCE_COLOR");
    env.insert("npm_config_offline".into(), "true".into());
    env.insert("COREPACK_ENABLE_DOWNLOAD_PROMPT".into(), "0".into());
    env.insert("COREPACK_ENABLE_NETWORK".into(), "0".into());
    env.insert("PIP_NO_INDEX".into(), "1".into());
    env
}

/// The normal form of a path with "/": no "." part, ".." parts resolved. None when it leaves.
fn normalize(path: &str) -> Option<String> {
    let mut out: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                out.pop()?;
            }
            p => out.push(p),
        }
    }
    (!out.is_empty()).then(|| out.join("/"))
}

impl Run {
    fn inner(&self) -> MutexGuard<'_, Inner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn mask(&self, t: &str) -> String {
        self.masker.mask(t)
    }

    fn push_locked(&self, inner: &mut Inner, event: Value) {
        inner.seq += 1;
        let size = event.to_string().len();
        inner.history.push_back((inner.seq, event.clone(), size));
        inner.history_size += size;
        while inner.history_size > HISTORY_CHARS && inner.history.len() > 1 {
            if let Some((_, _, s)) = inner.history.pop_front() {
                inner.history_size -= s;
            }
        }
        if !inner.viewers.is_empty() {
            let conns: Vec<u64> = inner.viewers.iter().copied().collect();
            self.core.bus.publish_to("dev.tests.event", json!({ "id": inner.info.id, "seq": inner.seq, "event": event }), &conns);
        }
    }

    fn push(&self, event: Value) {
        let mut inner = self.inner();
        self.push_locked(&mut inner, event);
    }

    fn set_state(&self, patch: impl FnOnce(&mut RunInfo)) {
        let mut inner = self.inner();
        patch(&mut inner.info);
        let info = inner.info.clone();
        self.push_locked(&mut inner, json!({ "type": "state", "info": info }));
        self.core.bus.publish("dev.tests.state", json!({ "id": info.id, "repoId": info.repo_id, "state": info.state }));
    }

    fn output(self: &Arc<Self>, text: &str) {
        if text.is_empty() {
            return;
        }
        let mut schedule = false;
        {
            let mut inner = self.inner();
            let out = inner.stream.write(text);
            if !out.is_empty() {
                self.push_locked(&mut inner, json!({ "type": "output", "text": out }));
            }
            if inner.stream.has_held() && !inner.scheduled {
                inner.scheduled = true;
                schedule = true;
            }
        }
        if schedule {
            let me = self.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(FLUSH_AFTER_MS)).await;
                me.flush();
            });
        }
    }

    fn flush(&self) {
        let mut inner = self.inner();
        inner.scheduled = false;
        let out = inner.stream.flush();
        if !out.is_empty() {
            self.push_locked(&mut inner, json!({ "type": "output", "text": out }));
        }
    }

    /// A repo path for a file of a report, or None for a place outside the repo.
    fn repo_path(&self, file: Option<&str>) -> Option<String> {
        let file = file?;
        if file.is_empty() {
            return None;
        }
        if Path::new(file).is_absolute() {
            return crate::util::rel_in(&self.repo.root, file);
        }
        let joined = format!("{}/{}", if self.dir.is_empty() { "." } else { &self.dir }, file.replace('\\', "/"));
        normalize(&joined)
    }

    fn clean_case(&self, c: TestCase) -> TestCase {
        TestCase {
            name: self.mask(&c.name),
            suite: self.mask(&c.suite),
            file: self.repo_path(c.file.as_deref()),
            message: c.message.as_deref().map(|m| self.mask(m)),
            ..c
        }
    }

    fn end(&self, exit_code: Option<i32>, message: Option<String>) {
        if self.inner().info.state == "ended" {
            return;
        }
        self.flush();
        let message = message.or_else(|| self.stop_message.lock().unwrap_or_else(|e| e.into_inner()).clone());
        self.stopped.store(true, Ordering::SeqCst);
        self.set_state(|i| {
            i.state = "ended";
            i.ended_at = Some(enigma_core::time::now_iso());
            i.exit_code = exit_code.map(i64::from);
            if message.is_some() {
                i.message = message;
            }
        });
        let _ = std::fs::remove_dir_all(&self.report_dir);
    }

    async fn collect(&self, command: &TestCommand, cwd: &Path, since: SystemTime, go_out: &str, runner: Runner) -> Result<TestRun> {
        let mut cases: Vec<TestCase> = Vec::new();
        let reports = &command.reports;
        if reports.kind == ReportKind::GoJsonStdout {
            cases = parse_go_test_json(go_out)?;
        } else if let Some(path) = &reports.path {
            let path = path.clone();
            let text = tokio::task::spawn_blocking(move || std::fs::read_to_string(path).unwrap_or_default()).await.unwrap_or_default();
            if !text.is_empty() {
                cases = if reports.kind == ReportKind::JestJson { parse_jest_json(&text)? } else { parse_junit_xml(&text, runner)? };
            }
        } else if let Some(glob) = &reports.glob {
            let (cwd, glob) = (cwd.to_path_buf(), glob.clone());
            let files = tokio::task::spawn_blocking(move || find_reports(&cwd, &glob, since)).await.unwrap_or_default();
            for f in files {
                let text = tokio::task::spawn_blocking(move || std::fs::read_to_string(f).unwrap_or_default()).await.unwrap_or_default();
                // A broken report file: the other files count.
                if let Ok(c) = parse_junit_xml(&text, runner) {
                    cases.extend(c);
                }
            }
        }
        cases.truncate(20_000);
        Ok(summarize(runner, cases.into_iter().map(|c| self.clean_case(c)).collect()))
    }
}

pub struct TestRuns {
    core: Arc<Core>,
    masks: RwLock<Arc<dyn MaskSource>>,
    runs: Mutex<HashMap<String, Arc<Run>>>,
    closed: AtomicBool,
}

impl TestRuns {
    pub fn new(core: Arc<Core>) -> Arc<Self> {
        Arc::new(Self { core, masks: RwLock::new(Arc::new(NoMasks)), runs: Mutex::new(HashMap::new()), closed: AtomicBool::new(false) })
    }

    /// The hook for the masks of secrets (the vault). Runs that start later use it.
    pub fn set_masks(&self, source: Arc<dyn MaskSource>) {
        *self.masks.write().unwrap_or_else(|e| e.into_inner()) = source;
    }

    fn runs(&self) -> MutexGuard<'_, HashMap<String, Arc<Run>>> {
        self.runs.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn get(&self, id: &str, repo_id: &str) -> Result<Arc<Run>> {
        match self.runs().get(id).cloned() {
            Some(r) if r.repo.id == repo_id => Ok(r),
            _ => Err(no_run()),
        }
    }

    /// The test runners of a repo and its test files, by runner. Nothing runs.
    pub async fn runners(&self, repo: &Repo) -> Result<Value> {
        let root = repo.root.clone();
        tokio::task::spawn_blocking(move || {
            let paths = list_files(&root, 30_000);
            let read = |p: &str| read_small(&root, p, 512 * 1024);
            let runners = detect_runners(&read, &paths);
            let tests: Vec<String> = paths.iter().filter(|p| is_test_file(p)).cloned().collect();
            let groups: Vec<Value> = group_tests(&runners, &tests)
                .into_iter()
                .map(|mut g| {
                    g.tests.truncate(3000);
                    serde_json::to_value(g).unwrap_or(Value::Null)
                })
                .collect();
            json!({ "runners": runners, "groups": groups, "total": tests.len() })
        })
        .await
        .map_err(|_| EngineError::internal("The search for tests stopped."))
    }

    pub fn list(&self, repo_id: Option<&str>) -> Vec<RunInfo> {
        let mut list: Vec<RunInfo> = self.runs().values().map(|r| r.inner().info.clone()).filter(|i| repo_id.is_none_or(|r| i.repo_id == r)).collect();
        list.sort_by(|a, b| a.started_at.cmp(&b.started_at).then(a.id.cmp(&b.id)));
        list
    }

    /// The last result of a project: the failing tests, for the commit guard.
    pub fn last_result(&self, repo_id: &str) -> Option<Value> {
        let mut done: Vec<(String, Value)> = self
            .runs()
            .values()
            .filter(|r| r.repo.id == repo_id)
            .filter_map(|r| {
                let i = r.inner();
                i.result.as_ref().map(|res| (i.info.ended_at.clone().unwrap_or_default(), serde_json::to_value(res).unwrap_or(Value::Null)))
            })
            .collect();
        done.sort_by(|a, b| a.0.cmp(&b.0));
        done.pop().map(|d| d.1)
    }

    fn allowed(&self, repo_id: &str) -> bool {
        self.core.repos.get(repo_id).is_ok_and(|r| r.shell)
    }

    /// Run tests of a repo with its test runner. `tests` None runs all tests of the folder.
    pub async fn start(self: &Arc<Self>, repo: Repo, conn: u64, runner: &str, dir: &str, tests: Option<Vec<String>>) -> Result<RunInfo> {
        if self.closed.load(Ordering::SeqCst) {
            return Err(EngineError::unavailable("Enigma is stopping."));
        }
        let runner = Runner::parse(runner).ok_or_else(|| EngineError::invalid("Unknown test runner."))?;
        // The runner must be one that the repo has: Enigma reads the files again.
        let root = repo.root.clone();
        let want_dir = dir.to_owned();
        let (found, known): (Option<DetectedRunner>, HashSet<String>) = tokio::task::spawn_blocking(move || {
            let paths = list_files(&root, 30_000);
            let read = |p: &str| read_small(&root, p, 512 * 1024);
            let found = detect_runners(&read, &paths).into_iter().find(|r| r.runner == runner && r.dir == want_dir);
            (found, paths.into_iter().collect())
        })
        .await
        .map_err(|_| EngineError::internal("The search for tests stopped."))?;
        let found = found.ok_or_else(|| EngineError::not_found("The repo has no such test runner now."))?;
        let tests = match tests {
            None => None,
            Some(list) => {
                let kept: Vec<String> = list.into_iter().filter(|t| known.contains(t) && is_test_file(t)).collect();
                if kept.is_empty() {
                    return Err(EngineError::not_found("The repo has none of these test files."));
                }
                Some(kept)
            }
        };
        {
            let runs = self.runs();
            let running: Vec<&Arc<Run>> = runs.values().filter(|r| r.inner().info.state == "running").collect();
            if running.iter().any(|r| r.repo.id == repo.id) {
                return Err(EngineError::conflict("The tests of this project run now. Stop them first."));
            }
            if running.len() >= MAX_RUNNING {
                return Err(EngineError::limit(format!("Enigma can run the tests of {MAX_RUNNING} projects at once.")));
            }
        }
        let id = new_test_id();
        let report_dir = self.core.data_dir.join("runtime").join("tests").join(&id);
        make_private_dir(&report_dir)?;
        let setup = || -> Result<(TestCommand, PathBuf)> {
            let cwd = if dir.is_empty() { repo.root.clone() } else { repo.root.join(dir) };
            let tool_dirs = proc::search_path(&self.core.home);
            let jvm = matches!(runner, Runner::Gradle | Runner::Maven);
            let ready = jvm && found.wrapper == Some(true) && wrapper_ready(&repo.root, dir, runner, &self.core.home);
            let venv = [".venv/bin/python", "venv/bin/python"].iter().map(|p| cwd.join(p)).find(|p| p.is_file());
            let python = venv.or_else(|| proc::find_program("python3", &tool_dirs)).map(|p| p.to_string_lossy().into_owned());
            let report = report_dir.join(if runner == Runner::Jest { "report.json" } else { "report.xml" });
            let mut cmd = test_command(
                runner,
                &TestCommandOptions {
                    dir: dir.to_owned(),
                    tests: tests.clone(),
                    report: report.to_string_lossy().into_owned(),
                    package_manager: found.package_manager,
                    wrapper: ready,
                    python,
                },
            )?;
            let first = cmd.argv.first().cloned().ok_or_else(|| EngineError::invalid("The runner has no command."))?;
            let program: Option<PathBuf> = if let Some(rest) = first.strip_prefix("./") {
                Some(cwd.join(rest))
            } else if first.starts_with('/') {
                Some(PathBuf::from(&first))
            } else {
                proc::find_program(&first, &tool_dirs)
            };
            let Some(program) = program else {
                let what = if jvm && found.wrapper == Some(true) && !ready {
                    format!("The wrapper of this project would download its build tool. Enigma downloads nothing: run the wrapper once in a terminal, or install {first}.")
                } else {
                    format!("This computer has no {first}.")
                };
                return Err(EngineError::unavailable(what));
            };
            cmd.argv[0] = program.to_string_lossy().into_owned();
            Ok((cmd, cwd))
        };
        let (command, cwd) = match setup() {
            Ok(v) => v,
            Err(e) => {
                let _ = std::fs::remove_dir_all(&report_dir);
                return Err(e);
            }
        };
        let source = self.masks.read().unwrap_or_else(|e| e.into_inner()).clone();
        let masker = source.masker().await;
        let run = Arc::new(Run {
            core: self.core.clone(),
            repo: repo.clone(),
            report_dir,
            dir: dir.to_owned(),
            masker: masker.clone(),
            inner: Mutex::new(Inner {
                info: RunInfo {
                    id: id.clone(),
                    repo_id: repo.id.clone(),
                    runner,
                    dir: dir.to_owned(),
                    tests: tests.as_ref().map_or(json!("all"), |t| json!(t.len())),
                    state: "running",
                    started_at: enigma_core::time::now_iso(),
                    ended_at: None,
                    exit_code: None,
                    message: None,
                    passed: 0,
                    failed: 0,
                    skipped: 0,
                },
                viewers: BTreeSet::from([conn]),
                history: VecDeque::new(),
                history_size: 0,
                seq: 0,
                stream: MaskStream::new(masker),
                scheduled: false,
                result: None,
            }),
            child_pid: AtomicU32::new(0),
            stopped: AtomicBool::new(false),
            stop_message: Mutex::new(None),
            go_out: Mutex::new(String::new()),
        });
        // Keep the ended runs of a repo short: the last 5.
        {
            let mut runs = self.runs();
            let mut old: Vec<Arc<Run>> = runs.values().filter(|r| r.repo.id == repo.id && r.inner().info.state == "ended").cloned().collect();
            old.sort_by(|a, b| a.inner().info.started_at.cmp(&b.inner().info.started_at));
            let drop_n = old.len().saturating_sub(4);
            for r in old.into_iter().take(drop_n) {
                runs.remove(&r.inner().info.id);
                let _ = std::fs::remove_dir_all(&r.report_dir);
            }
            runs.insert(id, run.clone());
        }
        if !self.allowed(&repo.id) {
            run.end(None, Some("The project has no consent for terminals now.".to_owned()));
            return Err(EngineError::new("E_DENIED", "The project has no consent for terminals now.").with_details(json!({ "consent": "needed", "scope": "shell" })));
        }
        let started = SystemTime::now();
        let mut env = test_env(&self.core.home);
        for (k, v) in &command.env {
            env.insert(k.clone(), v.clone());
        }
        let Some((program, args)) = command.argv.split_first() else {
            run.end(None, Some("The runner has no command.".to_owned()));
            return Err(EngineError::invalid("The runner has no command."));
        };
        let cmd = proc::command(Path::new(program), args, &cwd, &env);
        let mut sp = match proc::spawn(cmd, false) {
            Ok(sp) => sp,
            Err(e) => {
                let message = format!("The runner did not start: {e}");
                run.end(None, Some(message.clone()));
                return Ok(self.info_of(&run));
            }
        };
        run.child_pid.store(sp.pid, Ordering::SeqCst);
        let is_go = command.reports.kind == ReportKind::GoJsonStdout;
        let mut readers = Vec::new();
        if let Some(out) = sp.stdout.take() {
            let r = run.clone();
            let mut rest = String::new();
            readers.push(proc::read_text(out, move |text| {
                if !is_go {
                    r.output(&text);
                    return;
                }
                // The JSON events: Enigma keeps them for the result, the screens get the text of the tests.
                {
                    let mut all = r.go_out.lock().unwrap_or_else(|e| e.into_inner());
                    if all.len() < MAX_GO_OUTPUT {
                        all.push_str(&text);
                    }
                }
                rest.push_str(&text);
                let mut shown = String::new();
                while let Some(i) = rest.find('\n') {
                    let line: String = rest.drain(..=i).collect();
                    let l = line.trim_end_matches('\n');
                    match serde_json::from_str::<Value>(l) {
                        Ok(e) => {
                            if e.get("Action").and_then(Value::as_str) == Some("output")
                                && let Some(t) = e.get("Output").and_then(Value::as_str) {
                                    shown.push_str(t);
                                }
                        }
                        Err(_) => {
                            if !l.is_empty() {
                                shown.push_str(l);
                                shown.push('\n');
                            }
                        }
                    }
                }
                if !shown.is_empty() {
                    r.output(&shown);
                }
            }));
        }
        if let Some(err) = sp.stderr.take() {
            let r = run.clone();
            readers.push(proc::read_text(err, move |t| r.output(&t)));
        }
        // The run ends after the time limit.
        let timeout_run = run.clone();
        let pid = sp.pid;
        let timer = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(RUN_MS)).await;
            *timeout_run.stop_message.lock().unwrap_or_else(|e| e.into_inner()) = Some("The tests took more than 30 minutes.".to_owned());
            timeout_run.inner().info.message = Some("The tests took more than 30 minutes.".to_owned());
            proc::kill_group(pid, libc::SIGTERM);
            tokio::time::sleep(Duration::from_secs(3)).await;
            proc::kill_group(pid, libc::SIGKILL);
        });
        run.set_state(|_| {});
        let info = self.info_of(&run);
        let r = run.clone();
        tokio::spawn(async move {
            let mut exit_rx = sp.exit.clone();
            proc::wait_exit(&mut exit_rx, Duration::from_secs(60 * 60 * 24)).await;
            timer.abort();
            proc::join_all(readers, Duration::from_secs(1)).await;
            let exit: Exit = (*exit_rx.borrow()).unwrap_or(Exit { code: None, signal: None });
            r.child_pid.store(0, Ordering::SeqCst);
            r.flush();
            if r.stopped.load(Ordering::SeqCst) {
                let m = r.stop_message.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| "You stopped the tests.".to_owned());
                r.end(exit.code, Some(m));
                return;
            }
            let go_text = std::mem::take(&mut *r.go_out.lock().unwrap_or_else(|e| e.into_inner()));
            match r.collect(&command, &cwd, started, &go_text, runner).await {
                Ok(result) => {
                    let value = serde_json::to_value(&result).unwrap_or(Value::Null);
                    {
                        let mut inner = r.inner();
                        inner.info.passed = result.passed;
                        inner.info.failed = result.failed;
                        inner.info.skipped = result.skipped;
                        inner.result = Some(result.clone());
                    }
                    r.push(json!({ "type": "result", "run": value }));
                    let none = result.cases.is_empty();
                    let message = (none && exit.code != Some(0)).then(|| "The runner failed before the tests ran. See the output.".to_owned());
                    r.end(exit.code, message);
                }
                Err(e) => {
                    tracing::debug!(code = e.code, "a test report did not read");
                    r.end(exit.code, Some("Enigma could not read the report of the tests.".to_owned()));
                }
            }
        });
        Ok(info)
    }

    fn info_of(&self, run: &Run) -> RunInfo {
        run.inner().info.clone()
    }

    pub fn attach(&self, id: &str, repo_id: &str, conn: u64) -> Result<Value> {
        let r = self.get(id, repo_id)?;
        let mut inner = r.inner();
        inner.viewers.insert(conn);
        Ok(json!({
            "run": inner.info,
            "events": inner.history.iter().map(|(seq, e, _)| json!({ "seq": seq, "event": e })).collect::<Vec<_>>(),
            "seq": inner.seq,
            "result": inner.result,
        }))
    }

    pub fn detach(&self, id: &str, repo_id: &str, conn: u64) -> Result<bool> {
        Ok(self.get(id, repo_id)?.inner().viewers.remove(&conn))
    }

    pub fn disconnected(&self, conn: u64) {
        for r in self.runs().values() {
            r.inner().viewers.remove(&conn);
        }
    }

    pub fn stop(&self, id: &str, repo_id: &str) -> Result<()> {
        let r = self.get(id, repo_id)?;
        Self::kill(&r, "You stopped the tests.");
        Ok(())
    }

    pub fn forget(&self, id: &str, repo_id: &str) -> Result<()> {
        let r = self.get(id, repo_id)?;
        if r.inner().info.state != "ended" {
            return Err(EngineError::conflict("Stop the tests first."));
        }
        self.runs().remove(id);
        let _ = std::fs::remove_dir_all(&r.report_dir);
        Ok(())
    }

    /// The process ids of the running tests of a project ("Now on this Mac").
    pub fn pids(&self, repo_id: &str) -> Vec<(String, u32)> {
        self.runs()
            .values()
            .filter(|r| r.repo.id == repo_id)
            .filter_map(|r| {
                let pid = r.child_pid.load(Ordering::SeqCst);
                (pid != 0).then(|| (r.inner().info.id.clone(), pid))
            })
            .collect()
    }

    fn kill(r: &Arc<Run>, message: &str) {
        if r.inner().info.state == "ended" {
            return;
        }
        r.stopped.store(true, Ordering::SeqCst);
        *r.stop_message.lock().unwrap_or_else(|e| e.into_inner()) = Some(message.to_owned());
        r.inner().info.message = Some(message.to_owned());
        let pid = r.child_pid.load(Ordering::SeqCst);
        if pid == 0 {
            r.end(None, Some(message.to_owned()));
            return;
        }
        proc::kill_group(pid, libc::SIGTERM);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(3)).await;
            proc::kill_group(pid, libc::SIGKILL);
        });
    }

    /// Stop the runs of a project, for example when its consent ends.
    pub fn kill_repo(&self, repo_id: &str, reason: &str) -> usize {
        let list: Vec<Arc<Run>> = self.runs().values().filter(|r| r.repo.id == repo_id && r.inner().info.state != "ended").cloned().collect();
        for r in &list {
            Self::kill(r, &format!("The tests stopped: {reason}."));
        }
        list.len()
    }

    /// Stop every run (Enigma ends).
    pub async fn shutdown(&self) {
        self.closed.store(true, Ordering::SeqCst);
        let all: Vec<Arc<Run>> = self.runs().values().cloned().collect();
        for r in &all {
            Self::kill(r, "Enigma stopped.");
        }
        for _ in 0..40 {
            if all.iter().all(|r| r.inner().info.state == "ended") {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        self.runs().clear();
        let _ = std::fs::remove_dir_all(self.core.data_dir.join("runtime").join("tests"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn globs() {
        let g = "**/build/test-results/test/*.xml";
        assert!(glob_matches(g, "build/test-results/test/TEST-a.xml"));
        assert!(glob_matches(g, "app/core/build/test-results/test/TEST-a.xml"));
        assert!(!glob_matches(g, "app/build/test-results/test/sub/TEST-a.xml"));
        assert!(!glob_matches(g, "app/build/test-results/test/a.txt"));
        assert!(glob_matches("target/surefire-reports/TEST-*.xml", "target/surefire-reports/TEST-x.y.Z.xml"));
        assert!(glob_matches("a/?.xml", "a/b.xml"));
        assert!(!glob_matches("a/?.xml", "a/bc.xml"));
    }

    #[test]
    fn normal_paths() {
        assert_eq!(normalize("./api/t/a.js").as_deref(), Some("api/t/a.js"));
        assert_eq!(normalize("api/../web/a.js").as_deref(), Some("web/a.js"));
        assert_eq!(normalize("../x"), None);
        assert_eq!(normalize("."), None);
    }

    #[test]
    fn test_ids() {
        assert!(valid_test_id(&new_test_id()));
        assert!(!valid_test_id("dbg_abcdef"));
    }

    #[test]
    fn wrapper_needs_its_distribution() {
        let d = tempfile::tempdir().unwrap();
        let home = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(d.path().join("gradle/wrapper")).unwrap();
        std::fs::write(
            d.path().join("gradle/wrapper/gradle-wrapper.properties"),
            "distributionUrl=https\\://services.gradle.org/distributions/gradle-8.10-bin.zip\n",
        )
        .unwrap();
        assert!(!wrapper_ready(d.path(), "", Runner::Gradle, home.path()));
        std::fs::create_dir_all(home.path().join(".gradle/wrapper/dists/gradle-8.10-bin/abc")).unwrap();
        assert!(wrapper_ready(d.path(), "", Runner::Gradle, home.path()));
    }
}
