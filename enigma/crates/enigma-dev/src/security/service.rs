//! The security check of a project (`service.ts` of Rumi), for the assistant panels of Moss. One check
//! has up to three parts:
//!
//! - "deps": the known vulnerabilities and the malicious packages of the lockfiles, from OSV.dev. It
//!   needs the consent "osv" of the project: only the names, the ecosystems and the versions of the
//!   packages leave the Mac.
//! - "secrets": keys and secret files in the working tree and in the last 200 commits, found on the Mac
//!   only (`secrets.rs`).
//! - "updates": new versions of Claude Code, Codex, the Antigravity CLI and the assistant extensions of
//!   the room.
//!
//! A check runs as a background task. Its steps and findings are "security.event" events. The last
//! result of each project stays in the sealed store. A finding never holds a secret.

use super::cancel::Cancel;
use super::lockfiles::{Collected, collect_packages, lockfile_kind};
use super::net::Net;
use super::osv::{DepFinding, OsvClient, Severity};
use super::secrets::{HistoryScan, SecretFinding, scan_history, scan_tree, tracked_files, tracked_secret_files};
use super::updates::{LocalProbe, ToolProbe, ToolUpdate, check_updates};
use super::upgrade::{UpgradeResult, plan_upgrades};
use super::walk::{WalkOptions, read_small, walk_repo};
use enigma_core::{Core, EngineError, Repo, Result};
use enigma_git::Git;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::sync::OnceCell;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanPart {
    Deps,
    Secrets,
    Updates,
}

pub const SCAN_PARTS: [ScanPart; 3] = [ScanPart::Deps, ScanPart::Secrets, ScanPart::Updates];

/// The name of the consent of a project for the package check.
pub const OSV_SCOPE: &str = "osv";
const NS: &str = "security";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum StepState {
    Waiting,
    Running,
    Done,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanStep {
    pub part: ScanPart,
    pub state: StepState,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ScanState {
    Running,
    Done,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DepsInfo {
    pub files: Vec<String>,
    pub packages: usize,
    pub truncated: bool,
    pub findings: Vec<DepFinding>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SecretsInfo {
    pub files: usize,
    pub commits: usize,
    /// False when the folder is not in a git repo (no history, no tracked files).
    pub git: bool,
    pub truncated: bool,
    pub findings: Vec<SecretFinding>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ScanCounts {
    pub packages: usize,
    /// The known problems of the packages, malicious ones too.
    pub problems: usize,
    pub malicious: usize,
    pub critical: usize,
    pub high: usize,
    pub secrets: usize,
    pub updates: usize,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanInfo {
    pub id: String,
    pub repo_id: String,
    pub parts: Vec<ScanPart>,
    pub state: ScanState,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub message: Option<String>,
    pub steps: Vec<ScanStep>,
    pub deps: Option<DepsInfo>,
    pub secrets: Option<SecretsInfo>,
    pub updates: Option<Vec<ToolUpdate>>,
    pub counts: ScanCounts,
}

/// The checks by id, and their ids in the order in which they started.
type Scans = (HashMap<String, Arc<Scan>>, VecDeque<String>);

/// What the lockfile reader gives: the packages, the files that it read, the count of lockfiles that
/// are too large, and whether a limit stopped the walk or the list.
struct Lockfiles {
    collected: Collected,
    files: Vec<String>,
    large: usize,
    truncated: bool,
}

struct Scan {
    info: Mutex<ScanInfo>,
    cancel: Cancel,
    /// The finding events of the check.
    events: AtomicUsize,
}

impl Scan {
    fn info(&self) -> std::sync::MutexGuard<'_, ScanInfo> {
        self.info.lock().unwrap_or_else(|e| e.into_inner())
    }
}

const KEEP_SCANS: usize = 50;
const MAX_RUNNING: usize = 4;
const MAX_LOCKFILES: usize = 500;
const MAX_LOCK_BYTES: u64 = 32 * 1024 * 1024;
const MAX_DEP_FINDINGS: usize = 2000;
/// The most finding events of one check. `security.get` gives all findings.
const MAX_EVENTS: usize = 200;
const SCAN_TIMEOUT: Duration = Duration::from_secs(10 * 60);

fn rank(s: Severity) -> u8 {
    match s {
        Severity::Critical => 0,
        Severity::High => 1,
        Severity::Medium => 2,
        Severity::Low => 3,
        Severity::Unknown => 4,
    }
}

/// "12,345".
fn thousands(n: usize) -> String {
    let digits = n.to_string();
    let mut out = String::new();
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i).is_multiple_of(3) {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn plural(n: usize, one: &str, many: &str) -> String {
    format!("{} {}", thousands(n), if n == 1 { one } else { many })
}

fn counts_of(info: &ScanInfo) -> ScanCounts {
    let deps: &[DepFinding] = info.deps.as_ref().map_or(&[], |d| &d.findings);
    ScanCounts {
        packages: info.deps.as_ref().map_or(0, |d| d.packages),
        problems: deps.len(),
        malicious: deps.iter().filter(|f| f.malicious).count(),
        critical: deps.iter().filter(|f| f.severity == Severity::Critical).count(),
        high: deps.iter().filter(|f| f.severity == Severity::High).count(),
        secrets: info.secrets.as_ref().map_or(0, |s| s.findings.len()),
        updates: info.updates.as_ref().map_or(0, |u| u.iter().filter(|t| t.update).count()),
    }
}

fn new_scan_id() -> String {
    const ALPHABET: &[u8] = b"abcdefghijkmnpqrstuvwxyz23456789";
    let bytes: [u8; 12] = enigma_core::store::random_bytes();
    format!("sc_{}", bytes.iter().map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char).collect::<String>())
}

/// A scan id from a screen: "sc_" and 6 to 24 lowercase letters or digits.
pub fn valid_scan_id(id: &str) -> bool {
    id.strip_prefix("sc_").is_some_and(|t| (6..=24).contains(&t.len()) && t.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit()))
}

/// Changes of a test: the web client, the addresses of the registries and the programs.
#[cfg(test)]
pub struct TestParts {
    pub net: Arc<Net>,
    pub osv_base: String,
    pub registry: (String, String),
    pub probe: Arc<dyn ToolProbe>,
}

pub struct Security {
    core: Arc<Core>,
    git: Arc<Git>,
    probe: Arc<dyn ToolProbe>,
    web: OnceCell<(Arc<Net>, Arc<OsvClient>)>,
    #[cfg(test)]
    test: Option<(Arc<Net>, String, (String, String))>,
    scans: Mutex<Scans>,
}

impl Security {
    pub fn new(core: &Arc<Core>) -> Arc<Self> {
        let probe: Arc<dyn ToolProbe> = Arc::new(LocalProbe::new(core.home.clone(), core.data_dir.clone()));
        Arc::new(Self {
            core: core.clone(),
            git: Git::new(core),
            probe,
            web: OnceCell::new(),
            #[cfg(test)]
            test: None,
            scans: Mutex::new((HashMap::new(), VecDeque::new())),
        })
    }

    #[cfg(test)]
    pub fn for_test(core: &Arc<Core>, parts: TestParts) -> Arc<Self> {
        Arc::new(Self {
            core: core.clone(),
            git: Git::new(core),
            probe: parts.probe,
            web: OnceCell::new(),
            test: Some((parts.net, parts.osv_base, parts.registry)),
            scans: Mutex::new((HashMap::new(), VecDeque::new())),
        })
    }

    /// The web client, made when a check first needs it.
    async fn web(&self) -> Result<(Arc<Net>, Arc<OsvClient>)> {
        let pair = self
            .web
            .get_or_try_init(|| async {
                #[cfg(test)]
                if let Some((net, base, _)) = &self.test {
                    return Ok::<_, EngineError>((net.clone(), Arc::new(OsvClient::with_base(net.clone(), base))));
                }
                let net = Arc::new(Net::new()?);
                Ok::<_, EngineError>((net.clone(), Arc::new(OsvClient::new(net))))
            })
            .await?;
        Ok(pair.clone())
    }

    fn registry(&self) -> Option<(String, String)> {
        #[cfg(test)]
        if let Some((_, _, registry)) = &self.test {
            return Some(registry.clone());
        }
        None
    }

    fn scans(&self) -> std::sync::MutexGuard<'_, Scans> {
        self.scans.lock().unwrap_or_else(|e| e.into_inner())
    }

    // The consent of a project for the package check.

    fn consent_name(repo_id: &str) -> String {
        format!("{OSV_SCOPE}:{repo_id}")
    }

    pub fn has_consent(&self, repo_id: &str) -> bool {
        matches!(self.core.sealed.get(NS, &Self::consent_name(repo_id)), Ok(Some(_)))
    }

    pub fn grant_consent(&self, repo_id: &str) -> Result<()> {
        self.core.sealed.put(NS, &Self::consent_name(repo_id), enigma_core::time::now_iso().as_bytes())
    }

    /// End the consent of a project: its running package checks stop. Its last result stays.
    pub fn revoke_consent(&self, repo_id: &str) {
        if let Err(error) = self.core.sealed.remove(NS, &Self::consent_name(repo_id)) {
            tracing::debug!(code = error.code, "the consent of a project was not removed");
        }
        for s in self.scans().0.values() {
            let info = s.info();
            if info.repo_id == repo_id && info.state == ScanState::Running && info.parts.contains(&ScanPart::Deps) {
                s.cancel.cancel();
            }
        }
    }

    /// A project that left the list takes its consent and its last result with it.
    pub fn forget_repo(&self, repo_id: &str) {
        let mut scans = self.scans();
        let ids: Vec<String> = scans.0.iter().filter(|(_, s)| s.info().repo_id == repo_id).map(|(id, _)| id.clone()).collect();
        for id in ids {
            if let Some(s) = scans.0.remove(&id) {
                s.cancel.cancel();
            }
            scans.1.retain(|x| x != &id);
        }
        drop(scans);
        for name in [Self::consent_name(repo_id), Self::last_name(repo_id)] {
            if let Err(error) = self.core.sealed.remove(NS, &name) {
                tracing::debug!(code = error.code, "a record of the security check was not removed");
            }
        }
    }

    fn last_name(repo_id: &str) -> String {
        format!("scan:{repo_id}")
    }

    /// Start a check of a project. The steps and the findings come as "security.event" events.
    pub fn scan(self: &Arc<Self>, repo: &Repo, parts: Option<&[ScanPart]>) -> Result<String> {
        let wanted: &[ScanPart] = parts.unwrap_or(&SCAN_PARTS);
        let parts: Vec<ScanPart> = SCAN_PARTS.iter().copied().filter(|p| wanted.contains(p)).collect();
        if parts.is_empty() {
            return Err(EngineError::invalid("Choose at least one part of the check."));
        }
        if parts.contains(&ScanPart::Deps) && !self.has_consent(&repo.id) {
            return Err(EngineError::denied("Allow the package check first: Moss sends the names and versions of the packages to OSV.dev.")
                .with_details(json!({ "consent": "needed", "scope": OSV_SCOPE, "repoId": repo.id })));
        }
        let scan = {
            let mut scans = self.scans();
            let running: Vec<&Arc<Scan>> = scans.0.values().filter(|s| s.info().state == ScanState::Running).collect();
            if let Some(same) = running.iter().find(|s| s.info().repo_id == repo.id) {
                return Err(EngineError::busy("A check of this project runs already.").with_details(json!({ "retryable": true, "scanId": same.info().id })));
            }
            if running.len() >= MAX_RUNNING {
                return Err(EngineError::busy("Moss runs 4 checks already. Try again soon.").with_details(json!({ "retryable": true })));
            }
            let info = ScanInfo {
                id: new_scan_id(),
                repo_id: repo.id.clone(),
                parts: parts.clone(),
                state: ScanState::Running,
                started_at: enigma_core::time::now_iso(),
                ended_at: None,
                message: None,
                steps: parts.iter().map(|p| ScanStep { part: *p, state: StepState::Waiting, message: None }).collect(),
                deps: None,
                secrets: None,
                updates: None,
                counts: ScanCounts::default(),
            };
            let scan = Arc::new(Scan { info: Mutex::new(info), cancel: Cancel::new(), events: AtomicUsize::new(0) });
            let id = scan.info().id.clone();
            scans.0.insert(id.clone(), scan.clone());
            scans.1.push_back(id);
            // Only the checks that ended go: the oldest first.
            while scans.0.len() > KEEP_SCANS {
                let Some(old) = scans.1.iter().find(|id| scans.0.get(*id).is_some_and(|s| s.info().state != ScanState::Running)).cloned() else {
                    break;
                };
                scans.0.remove(&old);
                scans.1.retain(|x| x != &old);
            }
            scan
        };
        let id = scan.info().id.clone();
        let this = self.clone();
        let root = repo.root.clone();
        let task = tokio::spawn({
            let (this, scan) = (this.clone(), scan.clone());
            async move {
                match tokio::time::timeout(SCAN_TIMEOUT, this.execute(&scan, &root)).await {
                    Ok(()) => {}
                    Err(_) => {
                        scan.cancel.cancel();
                        this.finish(&scan, ScanState::Failed, Some("The check took too long.".to_owned())).await;
                    }
                }
            }
        });
        // A check whose task stops (a bug) still gets its end.
        tokio::spawn(async move {
            if task.await.is_err() {
                tracing::error!("a security check stopped");
                this.finish(&scan, ScanState::Failed, Some("The check stopped. Moss logged it.".to_owned())).await;
            }
        });
        Ok(id)
    }

    /// A check that Moss started.
    pub fn get(&self, scan_id: &str) -> Result<ScanInfo> {
        let scan = self.scans().0.get(scan_id).cloned();
        scan.map(|s| s.info().clone()).ok_or_else(|| EngineError::not_found("No check has this id."))
    }

    /// The last result of a project, or None. Each part comes from the last check that did it well.
    pub async fn last(self: &Arc<Self>, repo_id: &str) -> Option<ScanInfo> {
        let (this, id) = (self.clone(), repo_id.to_owned());
        tokio::task::spawn_blocking(move || this.read_last(&id)).await.ok().flatten()
    }

    fn read_last(&self, repo_id: &str) -> Option<ScanInfo> {
        let bytes = match self.core.sealed.get(NS, &Self::last_name(repo_id)) {
            Ok(Some(b)) => b,
            Ok(None) => return None,
            Err(error) => {
                tracing::debug!(code = error.code, "could not open the last security check");
                return None;
            }
        };
        let info: ScanInfo = serde_json::from_slice(&bytes).ok()?;
        (info.repo_id == repo_id).then_some(info)
    }

    /// The changes that bump the packages of findings of the last check.
    pub async fn upgrade(self: &Arc<Self>, repo: &Repo, finding_ids: Vec<String>) -> Result<UpgradeResult> {
        let Some(last) = self.last(&repo.id).await else {
            return Err(EngineError::not_found("Check the packages of this project first."));
        };
        let Some(deps) = last.deps else {
            return Err(EngineError::not_found("Check the packages of this project first."));
        };
        let root = repo.root.clone();
        let cancel = Cancel::new();
        tokio::task::spawn_blocking(move || plan_upgrades(&root, &deps.findings, &finding_ids, &cancel))
            .await
            .map_err(|_| EngineError::internal("The upgrade stopped. Moss logged it."))?
    }

    fn publish(&self, scan: &Scan, data: Value) {
        let (id, repo_id) = {
            let info = scan.info();
            (info.id.clone(), info.repo_id.clone())
        };
        let mut frame = json!({ "id": id, "repoId": repo_id });
        if let (Some(f), Some(d)) = (frame.as_object_mut(), data.as_object()) {
            f.extend(d.iter().map(|(k, v)| (k.clone(), v.clone())));
        }
        self.core.bus.publish("security.event", frame);
    }

    fn step(&self, scan: &Scan, part: ScanPart, state: StepState, message: Option<String>) {
        if let Some(step) = scan.info().steps.iter_mut().find(|s| s.part == part) {
            step.state = state;
            step.message = message.clone();
        }
        self.publish(scan, json!({ "kind": "step", "part": part, "state": state, "message": message }));
    }

    fn finding(&self, scan: &Scan, part: ScanPart, finding: Value) {
        if scan.events.fetch_add(1, Ordering::Relaxed) >= MAX_EVENTS {
            return;
        }
        self.publish(scan, json!({ "kind": "finding", "part": part, "finding": finding }));
    }

    async fn execute(self: &Arc<Self>, scan: &Arc<Scan>, root: &std::path::Path) {
        let cancel = scan.cancel.clone();
        let parts = scan.info().parts.clone();
        for part in parts {
            if cancel.is_set() {
                self.finish(scan, ScanState::Cancelled, Some("The check stopped.".to_owned())).await;
                return;
            }
            self.step(scan, part, StepState::Running, None);
            let result = match part {
                ScanPart::Deps => self.run_deps(scan, root, &cancel).await,
                ScanPart::Secrets => self.run_secrets(scan, root, &cancel).await,
                ScanPart::Updates => self.run_updates(scan, &cancel).await,
            };
            if let Err(error) = result {
                if cancel.is_set() || error.code == "E_CANCELLED" {
                    self.finish(scan, ScanState::Cancelled, Some("The check stopped.".to_owned())).await;
                    return;
                }
                self.step(scan, part, StepState::Failed, Some(error.message));
            }
        }
        // A check is done when one part at least is done. Each step tells its own end.
        let (any_done, failed) = {
            let info = scan.info();
            (info.steps.iter().any(|s| s.state == StepState::Done), info.steps.iter().find(|s| s.state == StepState::Failed).and_then(|s| s.message.clone()))
        };
        if any_done {
            self.finish(scan, ScanState::Done, None).await;
        } else {
            self.finish(scan, ScanState::Failed, Some(failed.unwrap_or_else(|| "The check failed.".to_owned()))).await;
        }
    }

    async fn run_deps(self: &Arc<Self>, scan: &Arc<Scan>, root: &std::path::Path, cancel: &Cancel) -> Result<()> {
        let repo_id = scan.info().repo_id.clone();
        // The consent can end while the check waits.
        if !self.has_consent(&repo_id) {
            return Err(EngineError::denied("The package check has no consent for this project."));
        }
        self.step(scan, ScanPart::Deps, StepState::Running, Some("Reading the lockfiles.".to_owned()));
        let (root_owned, c) = (root.to_path_buf(), cancel.clone());
        let read = tokio::task::spawn_blocking(move || -> Result<Lockfiles> {
            let only = |n: &str| lockfile_kind(n).is_some();
            let walk = walk_repo(&root_owned, "", &WalkOptions { max_entries: 200_000, max_depth: 30, names: Some(&only) }, &c)?;
            let more = walk.files.len() > MAX_LOCKFILES;
            let mut texts = Vec::new();
            let mut large = 0usize;
            for f in walk.files.iter().take(MAX_LOCKFILES) {
                c.check()?;
                match read_small(&f.abs, MAX_LOCK_BYTES) {
                    Some(bytes) => texts.push((f.rel.clone(), String::from_utf8_lossy(&bytes).into_owned())),
                    None => large += 1,
                }
            }
            let files = texts.iter().map(|(p, _)| p.clone()).collect();
            Ok(Lockfiles { collected: collect_packages(&texts), files, large, truncated: walk.truncated || more })
        })
        .await
        .map_err(|_| EngineError::internal("The check stopped. Moss logged it."))??;
        let Lockfiles { collected, files, large, truncated: walk_truncated } = read;
        let packages = collected.packages;
        let mut deps = DepsInfo { files, packages: packages.len(), truncated: collected.truncated || walk_truncated, findings: Vec::new() };
        scan.info().deps = Some(deps.clone());
        let mut notes: Vec<String> = Vec::new();
        if !collected.unreadable.is_empty() {
            notes.push(format!("Moss could not read {}.", plural(collected.unreadable.len(), "lockfile", "lockfiles")));
        }
        if large > 0 {
            notes.push(format!("{} too large.", plural(large, "lockfile is", "lockfiles are")));
        }
        if packages.is_empty() {
            let mut all = vec!["No lockfile names a package.".to_owned()];
            all.extend(notes);
            self.step(scan, ScanPart::Deps, StepState::Done, Some(all.join(" ")));
            return Ok(());
        }
        let counted = plural(packages.len(), "package", "packages");
        self.step(scan, ScanPart::Deps, StepState::Running, Some(format!("Asking OSV.dev about {counted}.")));
        let (_, osv) = self.web().await?;
        let (mut findings, unread) = osv.check(&packages, cancel).await?;
        findings.sort_by(|a, b| {
            b.malicious
                .cmp(&a.malicious)
                .then(rank(a.severity).cmp(&rank(b.severity)))
                .then_with(|| a.package.name.to_lowercase().cmp(&b.package.name.to_lowercase()))
        });
        let total = findings.len();
        if total > MAX_DEP_FINDINGS {
            deps.truncated = true;
        }
        findings.truncate(MAX_DEP_FINDINGS);
        for f in &findings {
            if let Ok(v) = serde_json::to_value(f) {
                self.finding(scan, ScanPart::Deps, v);
            }
        }
        deps.findings = findings;
        scan.info().deps = Some(deps);
        let found = if total == 0 { format!("No known problem in {counted}.") } else { format!("{} in {counted}.", plural(total, "known problem", "known problems")) };
        if unread > 0 {
            notes.push(format!("Moss could not read {} of OSV.dev.", plural(unread, "record", "records")));
        }
        let mut all = vec![found];
        all.extend(notes);
        self.step(scan, ScanPart::Deps, StepState::Done, Some(all.join(" ")));
        Ok(())
    }

    async fn run_secrets(self: &Arc<Self>, scan: &Arc<Scan>, root: &std::path::Path, cancel: &Cancel) -> Result<()> {
        self.step(scan, ScanPart::Secrets, StepState::Running, Some("Reading the files of the project.".to_owned()));
        let (root_owned, c) = (root.to_path_buf(), cancel.clone());
        let tree = tokio::task::spawn_blocking(move || scan_tree(&root_owned, &c))
            .await
            .map_err(|_| EngineError::internal("The check stopped. Moss logged it."))??;
        let mut notes: Vec<String> = Vec::new();
        let tracked = match tracked_files(&self.git, root, cancel).await {
            Ok(t) => t,
            Err(error) => {
                if cancel.is_set() || error.code == "E_CANCELLED" {
                    return Err(error);
                }
                notes.push("Moss could not read git.".to_owned());
                None
            }
        };
        let mut history = HistoryScan { findings: Vec::new(), commits: 0, truncated: false };
        if let Some(list) = &tracked {
            self.step(scan, ScanPart::Secrets, StepState::Running, Some("Reading the last 200 commits.".to_owned()));
            let set: std::collections::HashSet<String> = list.iter().cloned().collect();
            match scan_history(&self.git, root, &set, cancel).await {
                Ok(h) => history = h,
                Err(error) => {
                    if cancel.is_set() || error.code == "E_CANCELLED" {
                        return Err(error);
                    }
                    notes.push("Moss could not read the history.".to_owned());
                }
            }
        }
        let mut findings: Vec<SecretFinding> = Vec::new();
        if let Some(list) = &tracked {
            findings.extend(tracked_secret_files(list));
        }
        findings.extend(tree.findings);
        findings.extend(history.findings);
        let info = SecretsInfo { files: tree.files, commits: history.commits, git: tracked.is_some(), truncated: tree.truncated || history.truncated, findings };
        for f in &info.findings {
            if let Ok(v) = serde_json::to_value(f) {
                self.finding(scan, ScanPart::Secrets, v);
            }
        }
        let files = plural(info.files, "file", "files");
        let place = if info.git { format!("{files} and {}", plural(info.commits, "commit", "commits")) } else { files };
        let found = if info.findings.is_empty() { format!("No secret in {place}.") } else { format!("{} in {place}.", plural(info.findings.len(), "secret", "secrets")) };
        scan.info().secrets = Some(info);
        let mut all = vec![found];
        all.extend(notes);
        self.step(scan, ScanPart::Secrets, StepState::Done, Some(all.join(" ")));
        Ok(())
    }

    async fn run_updates(self: &Arc<Self>, scan: &Arc<Scan>, cancel: &Cancel) -> Result<()> {
        self.step(scan, ScanPart::Updates, StepState::Running, Some("Reading the versions of the tools.".to_owned()));
        let (net, _) = self.web().await?;
        let registry = self.registry();
        let tools = check_updates(&self.probe, &net, cancel, registry.as_ref().map(|(a, b)| (a.as_str(), b.as_str()))).await?;
        for t in tools.iter().filter(|t| t.update) {
            if let Ok(v) = serde_json::to_value(t) {
                self.finding(scan, ScanPart::Updates, v);
            }
        }
        let n = tools.iter().filter(|t| t.update).count();
        let message = if n > 0 {
            format!("{}.", plural(n, "tool has an update", "tools have an update"))
        } else if tools.iter().any(|t| t.installed.is_some()) {
            "Each installed tool is up to date.".to_owned()
        } else {
            "No tool is installed.".to_owned()
        };
        scan.info().updates = Some(tools);
        self.step(scan, ScanPart::Updates, StepState::Done, Some(message));
        Ok(())
    }

    async fn finish(self: &Arc<Self>, scan: &Arc<Scan>, state: ScanState, message: Option<String>) {
        let info = {
            let mut info = scan.info();
            if info.state != ScanState::Running {
                return;
            }
            info.state = state;
            info.ended_at = Some(enigma_core::time::now_iso());
            info.message = message.clone();
            for s in info.steps.iter_mut() {
                if matches!(s.state, StepState::Waiting | StepState::Running) {
                    s.state = StepState::Failed;
                    s.message = Some(message.clone().unwrap_or_else(|| "The check stopped.".to_owned()));
                }
            }
            info.counts = counts_of(&info);
            info.clone()
        };
        if state == ScanState::Done {
            let this = self.clone();
            let sealed = info.clone();
            if tokio::task::spawn_blocking(move || this.seal(&sealed)).await.is_err() {
                tracing::debug!("could not keep the result of a security check");
            }
            self.publish(scan, json!({ "kind": "done", "state": state, "counts": info.counts }));
        } else {
            let code = if state == ScanState::Cancelled { "E_CANCELLED" } else { "E_UNAVAILABLE" };
            self.publish(scan, json!({ "kind": "error", "state": state, "code": code, "message": message }));
        }
        tracing::debug!(parts = info.parts.len(), problems = info.counts.problems, secrets = info.counts.secrets, "a security check ended");
    }

    /// Keep the parts of a check that ended well; the other parts stay from the checks before.
    fn seal(&self, info: &ScanInfo) {
        let before = self.read_last(&info.repo_id);
        let ok = |part: ScanPart| info.steps.iter().any(|s| s.part == part && s.state == StepState::Done);
        let steps: Vec<ScanStep> = SCAN_PARTS
            .iter()
            .filter_map(|part| {
                if ok(*part) {
                    info.steps.iter().find(|s| s.part == *part).cloned()
                } else {
                    before.as_ref().and_then(|b| b.steps.iter().find(|s| s.part == *part).cloned())
                }
            })
            .collect();
        let mut merged = ScanInfo {
            parts: steps.iter().map(|s| s.part).collect(),
            steps,
            deps: if ok(ScanPart::Deps) { info.deps.clone() } else { before.as_ref().and_then(|b| b.deps.clone()) },
            secrets: if ok(ScanPart::Secrets) { info.secrets.clone() } else { before.as_ref().and_then(|b| b.secrets.clone()) },
            updates: if ok(ScanPart::Updates) { info.updates.clone() } else { before.as_ref().and_then(|b| b.updates.clone()) },
            ..info.clone()
        };
        merged.counts = counts_of(&merged);
        match serde_json::to_vec(&merged) {
            Ok(bytes) => {
                if let Err(error) = self.core.sealed.put(NS, &Self::last_name(&info.repo_id), &bytes) {
                    tracing::debug!(code = error.code, "could not keep the result of a security check");
                }
            }
            Err(_) => tracing::debug!("could not write the result of a security check"),
        }
    }

    /// The projects of the list that the check may read.
    pub fn repo(&self, repo_id: &str) -> Result<Repo> {
        crate::util::repo_of(&self.core, repo_id)
    }
}
