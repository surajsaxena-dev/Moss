//! The ledger of the assistant panels: one sealed record for each day. Each turn adds a row: the
//! provider, the profile, the model, the tokens, the cost that the program reports, and the files
//! that went to the provider (the outbox). **A row has no prompt text and no answer.**
//!
//! Moss shows the usage of each day and of each model, and what left the Mac. The budget of a
//! profile reads the total of today. The ledger keeps 90 days. A day ends at midnight of this Mac.

use crate::types::{ProviderId, TurnUsage};
use enigma_core::{Core, EngineError, Result};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};

const NS: &str = "assist";
const KEEP_DAYS: usize = 90;
const MAX_RUNS_PER_DAY: usize = 5000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LedgerRun {
    pub at: String,
    pub provider: ProviderId,
    pub profile_id: String,
    pub repo_id: String,
    pub session_id: String,
    pub turn_id: String,
    pub model: Option<String>,
    pub usage: TurnUsage,
    /// The paths of the project (and the dropped files) that went to the provider.
    pub files: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DayTotal {
    pub date: String,
    pub provider: ProviderId,
    pub profile_id: String,
    /// The model that the program used, or null when it did not tell.
    pub model: Option<String>,
    pub turns: u64,
    pub input_tokens: u64,
    pub cached_tokens: u64,
    pub output_tokens: u64,
    /// The sum of the costs that the program reported, or null when it reported none.
    pub cost_usd: Option<f64>,
}

/// Days since 1970-01-01 of a civil date (Howard Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// The seconds since 1970 of a time like "2026-11-18T11:06:40.123Z".
pub fn parse_iso(iso: &str) -> Option<i64> {
    let b = iso.as_bytes();
    if b.len() < 19 || b[4] != b'-' || b[7] != b'-' || (b[10] != b'T' && b[10] != b' ') {
        return None;
    }
    let n = |a: usize, z: usize| iso.get(a..z)?.parse::<i64>().ok();
    let days = days_from_civil(n(0, 4)?, n(5, 7)?, n(8, 10)?);
    Some(days * 86_400 + n(11, 13)? * 3600 + n(14, 16)? * 60 + n(17, 19)?)
}

/// The date on this Mac ("2026-10-25") of a time in seconds since 1970.
pub fn local_day(secs: i64) -> String {
    let t = secs as libc::time_t;
    // SAFETY: `tm` is plain data; localtime_r fills it from `t` and writes nothing else.
    let tm = unsafe {
        let mut tm: libc::tm = std::mem::zeroed();
        if libc::localtime_r(&t, &mut tm).is_null() {
            return utc_day(secs);
        }
        tm
    };
    format!("{:04}-{:02}-{:02}", tm.tm_year + 1900, tm.tm_mon + 1, tm.tm_mday)
}

fn utc_day(secs: i64) -> String {
    let z = secs.div_euclid(86_400) + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!("{y:04}-{m:02}-{d:02}")
}

/// The day of a time of Enigma (an ISO string) on this Mac.
pub fn day_of(iso: &str) -> String {
    match parse_iso(iso) {
        Some(secs) => local_day(secs),
        None => iso.get(..10).unwrap_or("").to_owned(),
    }
}

pub struct Ledger {
    core: Arc<Core>,
    /// One write at a time: a day is a read, a push and a write.
    gate: Mutex<()>,
    now: Box<dyn Fn() -> i64 + Send + Sync>,
}

impl Ledger {
    pub fn new(core: &Arc<Core>) -> Self {
        Self::with_clock(core, Box::new(|| crate::util::now_ms() as i64 / 1000))
    }

    pub fn with_clock(core: &Arc<Core>, now: Box<dyn Fn() -> i64 + Send + Sync>) -> Self {
        Self { core: core.clone(), gate: Mutex::new(()), now }
    }

    fn key(date: &str) -> String {
        format!("ledger:{date}")
    }

    /// The rows of a day. Reads the sealed store: it may block.
    pub fn day(&self, date: &str) -> Vec<LedgerRun> {
        match self.core.sealed.get(NS, &Self::key(date)) {
            Ok(Some(bytes)) => serde_json::from_slice(&bytes).unwrap_or_default(),
            _ => Vec::new(),
        }
    }

    /// Add the row of a turn. Blocking.
    pub fn add(&self, run: LedgerRun) -> Result<()> {
        let _one = self.gate.lock().unwrap_or_else(|e| e.into_inner());
        let date = day_of(&run.at);
        let mut rows = self.day(&date);
        rows.push(run);
        let keep_from = rows.len().saturating_sub(MAX_RUNS_PER_DAY);
        let bytes = serde_json::to_vec(&rows[keep_from..]).map_err(|e| EngineError::internal(e.to_string()))?;
        self.core.sealed.put(NS, &Self::key(&date), &bytes)?;
        // Old days go away.
        let today = (self.now)();
        for back in KEEP_DAYS..KEEP_DAYS + 30 {
            let _ = self.core.sealed.remove(NS, &Self::key(&local_day(today - back as i64 * 86_400 + 43_200)));
        }
        Ok(())
    }

    /// The dates of the last `count` days, today first.
    fn dates(&self, count: usize) -> Vec<String> {
        let today = (self.now)();
        (0..count.clamp(1, KEEP_DAYS)).map(|back| local_day(today - back as i64 * 86_400)).collect()
    }

    /// The rows of the last `count` days, today first, the newest of each day first.
    pub fn recent(&self, count: usize) -> Vec<LedgerRun> {
        self.dates(count).iter().flat_map(|d| self.day(d).into_iter().rev()).collect()
    }

    pub fn totals(&self, count: usize) -> Vec<DayTotal> {
        let mut out: BTreeMap<String, DayTotal> = BTreeMap::new();
        for r in self.recent(count) {
            let date = day_of(&r.at);
            let key = format!("{date}|{}|{}|{}", r.provider.as_str(), r.profile_id, r.model.as_deref().unwrap_or(""));
            let t = out.entry(key).or_insert_with(|| DayTotal {
                date: date.clone(),
                provider: r.provider,
                profile_id: r.profile_id.clone(),
                model: r.model.clone(),
                turns: 0,
                input_tokens: 0,
                cached_tokens: 0,
                output_tokens: 0,
                cost_usd: None,
            });
            t.turns += 1;
            t.input_tokens += r.usage.input_tokens;
            t.cached_tokens += r.usage.cached_tokens;
            t.output_tokens += r.usage.output_tokens;
            if let Some(c) = r.usage.cost_usd {
                t.cost_usd = Some(t.cost_usd.unwrap_or(0.0) + c);
            }
        }
        out.into_values().collect()
    }

    /// What a profile used today: for its budget.
    pub fn today(&self, provider: ProviderId, profile_id: &str) -> (u64, f64) {
        let date = local_day((self.now)());
        let mut tokens = 0;
        let mut cost = 0.0;
        for r in self.day(&date) {
            if r.provider == provider && r.profile_id == profile_id {
                tokens += r.usage.input_tokens + r.usage.output_tokens;
                cost += r.usage.cost_usd.unwrap_or(0.0);
            }
        }
        (tokens, cost)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use enigma_core::store::MemoryKey;
    use enigma_core::{CoreOptions, FixedHost};

    pub(crate) fn core() -> (tempfile::TempDir, Arc<Core>) {
        let dir = tempfile::tempdir().unwrap();
        let core = Core::new(CoreOptions {
            data_dir: dir.path().join("data"),
            home: dir.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .unwrap();
        (dir, core)
    }

    fn run(at: &str, provider: ProviderId, model: Option<&str>, tokens: (u64, u64, u64), cost: Option<f64>) -> LedgerRun {
        LedgerRun {
            at: at.to_owned(),
            provider,
            profile_id: "default".to_owned(),
            repo_id: "r_abc".to_owned(),
            session_id: "as_abc".to_owned(),
            turn_id: "at_abc".to_owned(),
            model: model.map(str::to_owned),
            usage: TurnUsage { input_tokens: tokens.0, cached_tokens: tokens.1, output_tokens: tokens.2, cost_usd: cost },
            files: vec!["src/a.ts".to_owned()],
        }
    }

    #[test]
    fn dates() {
        assert_eq!(parse_iso("1970-01-01T00:00:00.000Z"), Some(0));
        assert_eq!(parse_iso("2026-11-18T11:06:40.123Z"), Some(1_795_000_000));
        assert_eq!(parse_iso("nope"), None);
        assert_eq!(utc_day(1_795_000_000), "2026-11-18");
        assert_eq!(utc_day(951_782_400), "2000-02-29");
        // The local day is the same day, give or take one: it depends on the zone of this Mac.
        let local = local_day(1_795_000_000);
        assert!(["2026-11-17", "2026-11-18", "2026-11-19"].contains(&local.as_str()), "{local}");
    }

    #[test]
    fn usage_per_model_with_no_prompt_text() {
        let (_d, core) = core();
        let at = |secs: i64| enigma_core::time::iso(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs as u64));
        let now = 1_795_000_000i64;
        let ledger = Ledger::with_clock(&core, Box::new(move || now));
        ledger.add(run(&at(now), ProviderId::Claude, Some("opus"), (100, 50, 20), Some(0.5))).unwrap();
        ledger.add(run(&at(now + 5), ProviderId::Claude, Some("opus"), (10, 0, 5), Some(0.25))).unwrap();
        ledger.add(run(&at(now + 9), ProviderId::Claude, Some("sonnet"), (1, 0, 1), None)).unwrap();
        ledger.add(run(&at(now + 12), ProviderId::Chatgpt, None, (7, 0, 7), None)).unwrap();
        let totals = ledger.totals(14);
        assert_eq!(totals.len(), 3, "{totals:?}");
        let opus = totals.iter().find(|t| t.model.as_deref() == Some("opus")).unwrap();
        assert_eq!((opus.turns, opus.input_tokens, opus.cached_tokens, opus.output_tokens), (2, 110, 50, 25));
        assert_eq!(opus.cost_usd, Some(0.75));
        let sonnet = totals.iter().find(|t| t.model.as_deref() == Some("sonnet")).unwrap();
        assert_eq!(sonnet.cost_usd, None, "no cost reported, no cost shown");
        assert!(totals.iter().any(|t| t.provider == ProviderId::Chatgpt && t.model.is_none()));
        assert_eq!(ledger.today(ProviderId::Claude, "default"), (110 + 25 + 2, 0.75));
        // The stored bytes hold the rows, and no prompt or answer field exists in a row.
        let json = serde_json::to_string(&ledger.recent(1)[0]).unwrap();
        assert!(!json.contains("prompt") && !json.contains("text"), "{json}");
        let sent: Vec<_> = ledger.recent(1).into_iter().filter(|r| !r.files.is_empty()).collect();
        assert_eq!(sent.len(), 4);
    }

    #[test]
    fn old_days_go_and_the_window_is_bounded() {
        let (_d, core) = core();
        let now = 1_795_000_000i64;
        let ledger = Ledger::with_clock(&core, Box::new(move || now));
        let old = now - 80 * 86_400;
        let older = now - 95 * 86_400;
        let iso = |secs: i64| enigma_core::time::iso(std::time::UNIX_EPOCH + std::time::Duration::from_secs(secs as u64));
        // A day inside the 90 days stays. A day past them goes when a row is added.
        ledger.add(run(&iso(old), ProviderId::Claude, None, (1, 0, 1), None)).unwrap();
        ledger.add(run(&iso(older), ProviderId::Claude, None, (1, 0, 1), None)).unwrap();
        assert_eq!(ledger.day(&day_of(&iso(old))).len(), 1);
        assert!(ledger.day(&day_of(&iso(older))).is_empty());
        assert_eq!(ledger.dates(500).len(), KEEP_DAYS);
    }
}
