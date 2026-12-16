//! The risks under load (`risks.ts` of Rumi): the shared rules (a database call, an HTTP call, SQL that
//! reads a table), the texts of each risk, and the last order of the list. The readers of the
//! languages find the places.

use super::cost::re;
use super::scan::LockPair;
use super::syntax::flat;
use crate::gauge::types::{CodeLanguage, Place, Risk, RiskKind, Severity};
use std::collections::HashSet;

/// A risk before the reader names its language and its file.
#[derive(Debug, Clone)]
pub struct RiskInit {
    pub kind: RiskKind,
    pub severity: Severity,
    pub line: u32,
    pub other: Option<Place>,
    pub title: String,
    pub detail: String,
    pub code: Option<String>,
    pub fix: Option<String>,
}

impl RiskInit {
    pub fn into_risk(self, language: CodeLanguage, file: &str) -> Risk {
        Risk {
            kind: self.kind,
            severity: self.severity,
            language,
            file: file.to_owned(),
            line: self.line,
            other: self.other,
            title: self.title,
            detail: self.detail,
            code: self.code,
            fix: self.fix,
        }
    }
}

pub const MAX_RISKS: usize = 500;

// ---------------------------------------------------------------------------
// Shared rules
// ---------------------------------------------------------------------------

re!(
    DB_NAME,
    r"(?i)^(?:db|database|pool|client|conn|connection|knex|sequelize|repo|repository|session|cursor|cur|em|entitymanager|jdbctemplate|namedparameterjdbctemplate|sql|tx|trx|prisma|redis|mongo|collection|datasource|objects|stmt|statement|ps|pstmt|preparedstatement)$"
);
re!(DB_SUFFIX, r"(?:Repository|Repo|Dao|DAO)$");
re!(WRITE, r"(?i)^(?:insert|update|upsert|save|create|delete|remove|executeupdate|executebatch|bulk)");
re!(READ, r"(?i)^(?:query|execute|exec|find|get|select|fetch|load|count|exists|first|take|scan|hget|mget|lrange|search)");
re!(GO_HTTP, r"^(?:Get|Post|PostForm|Head)$");
re!(CLIENT, r"(?i)client");
re!(REST_TEMPLATE, r"(?i)restTemplate|webClient");
re!(SEND, r"^(?:send|sendAsync)$");

/// True when a receiver looks like a database: db, pool, prisma.order, orderRepository.
pub fn db_receiver(receiver: &str) -> bool {
    receiver.replace("?.", ".").split('.').any(|seg| {
        let seg = seg.split('(').next().unwrap_or("").trim();
        !seg.is_empty() && seg != "this" && seg != "self" && (DB_NAME.is_match(seg) || DB_SUFFIX.is_match(seg))
    })
}

/// True for an HTTP call of a client library: fetch, axios, requests, http.Get, client.send.
pub fn http_call(lang: CodeLanguage, callee: &str, receiver: &str, method: &str) -> bool {
    match lang {
        CodeLanguage::Ts | CodeLanguage::Js => {
            callee == "fetch" || callee == "axios" || receiver == "axios" || callee == "got" || receiver == "got" || receiver == "ky"
        }
        CodeLanguage::Python => {
            receiver == "requests" || receiver == "httpx" || callee == "urlopen" || callee == "urllib.request.urlopen"
        }
        CodeLanguage::Go => {
            (receiver == "http" && GO_HTTP.is_match(method)) || (method == "Do" && CLIENT.is_match(receiver))
        }
        CodeLanguage::Java => {
            (SEND.is_match(method) && CLIENT.is_match(receiver)) || REST_TEMPLATE.is_match(receiver)
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Trip {
    Read,
    Write,
    Http,
}

/// The kind of a round trip: a read or a write of a database, an HTTP call, or None.
pub fn round_trip(lang: CodeLanguage, callee: &str, receiver: &str, method: &str) -> Option<Trip> {
    if http_call(lang, callee, receiver, method) {
        return Some(Trip::Http);
    }
    if receiver.is_empty() || !db_receiver(receiver) {
        return None;
    }
    if WRITE.is_match(method) {
        Some(Trip::Write)
    } else if READ.is_match(method) {
        Some(Trip::Read)
    } else {
        None
    }
}

re!(SQL_HEAD, r#"(?i)^\(?\s*select\s+(.+?)\s+from\s+([A-Za-z_"`\[][\w."`\]]*)"#);
re!(SQL_UPPER, r"^\(?\s*SELECT\b");
re!(SQL_FROM, r"\sFROM\s");
re!(
    SQL_COLUMNS,
    r#"(?i)^[\w."`*]+(?:\s*,\s*[\w."`*()]+(?:\s+(?:as\s+)?\w+)?)*$"#
);
re!(
    SQL_LIMITS,
    r"(?i)\b(?:where|limit|fetch\s+(?:first|next)|top\s*\(?\s*\d|offset|group\s+by|having)\b"
);
re!(SQL_AGGREGATE, r"(?i)^\s*(?:distinct\s+)?(?:count|sum|avg|min|max|exists)\s*\(");

/// The table that a SQL text reads in full, or None. A query reads all rows when it has no WHERE, no
/// LIMIT and no GROUP BY, and it is not only a count.
pub fn sql_reads_all(text: &str) -> Option<String> {
    let sql = flat(text);
    let m = SQL_HEAD.captures(&sql)?;
    let columns_text = m.get(1)?.as_str();
    // Text for people, such as "Select an item from the list", is not SQL.
    let upper = SQL_UPPER.is_match(&sql) && SQL_FROM.is_match(&sql);
    let columns = SQL_COLUMNS.is_match(columns_text.trim());
    if !upper && !columns {
        return None;
    }
    if SQL_LIMITS.is_match(&sql) {
        return None;
    }
    if columns_text.split(',').all(|c| SQL_AGGREGATE.is_match(c)) {
        return None;
    }
    let table = m.get(2)?.as_str().rsplit('.').next().unwrap_or("");
    let name: String = table.chars().filter(|c| !matches!(c, '"' | '`' | '[' | ']')).collect();
    if name.is_empty() { None } else { Some(name) }
}

// ---------------------------------------------------------------------------
// Texts
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WaitFor {
    Disk,
    Process,
    Hash,
    Zip,
    Sleep,
    Network,
}

impl WaitFor {
    fn text(self) -> &'static str {
        match self {
            WaitFor::Disk => "the disk",
            WaitFor::Process => "the child process",
            WaitFor::Hash => "the hash",
            WaitFor::Zip => "the compression",
            WaitFor::Sleep => "the sleep",
            WaitFor::Network => "the network",
        }
    }
}

pub fn blocking_risk(call: &str, place: super::scan::Blocking, wait: WaitFor, line: u32, fix: &str) -> RiskInit {
    let place = match place {
        super::scan::Blocking::Handler => "a request handler",
        super::scan::Blocking::Async => "an async function",
    };
    RiskInit {
        kind: RiskKind::BlocksEventLoop,
        severity: Severity::High,
        line,
        other: None,
        title: "Blocks the event loop".to_owned(),
        detail: format!("{call} in {place}. Under load, all requests wait for {}.", wait.text()),
        code: Some(call.to_owned()),
        fix: Some(fix.to_owned()),
    }
}

pub fn locked_call_risk(fn_name: Option<&str>, call: &str, lock: &str, line: u32) -> RiskInit {
    let name = if lock == "this" { "the lock of the object" } else { lock };
    RiskInit {
        kind: RiskKind::BlocksThread,
        severity: Severity::Medium,
        line,
        other: None,
        title: "Waits while it holds a lock".to_owned(),
        detail: format!(
            "{} calls {call} while it holds {name} (line {line}). All other threads that need {name} wait too.",
            fn_name.unwrap_or("The code")
        ),
        code: Some(call.to_owned()),
        fix: Some("Do the slow call outside the lock.".to_owned()),
    }
}

pub fn round_trip_risk(fn_name: Option<&str>, call: &str, kind: Trip, label: Option<&str>, line: u32, receiver: &str) -> RiskInit {
    let each = label.map_or(" in a loop".to_owned(), |l| format!(" one time for each of the {l}"));
    let fix = if kind == Trip::Http || receiver.to_lowercase().contains("redis") || receiver.to_lowercase().contains("cache") {
        "Load them in one call."
    } else if kind == Trip::Write {
        "Write them in one batch."
    } else {
        "One query with IN does it."
    };
    RiskInit {
        kind: RiskKind::NPlusOne,
        severity: Severity::Medium,
        line,
        other: None,
        title: if kind == Trip::Http { "A request in a loop" } else { "A query in a loop" }.to_owned(),
        detail: format!(
            "{} calls {call}{each} (line {line}). Each call waits for one round trip.",
            fn_name.unwrap_or("The code")
        ),
        code: Some(call.to_owned()),
        fix: Some(fix.to_owned()),
    }
}

pub fn no_timeout_risk(code: &str, line: u32, fix: &str) -> RiskInit {
    RiskInit {
        kind: RiskKind::NoTimeout,
        severity: Severity::Medium,
        line,
        other: None,
        title: "No timeout".to_owned(),
        detail: format!("{code} has no timeout (line {line}). When the server does not answer, the call waits for ever."),
        code: Some(code.to_owned()),
        fix: Some(fix.to_owned()),
    }
}

/// "a Map", "an array".
pub fn with_article(word: &str) -> String {
    let vowel = word.chars().next().is_some_and(|c| "aeiouAEIOU".contains(c));
    format!("{} {word}", if vowel { "an" } else { "a" })
}

pub fn grows_risk(name: &str, kind: &str, noun: &str, line: u32, grow_line: u32) -> RiskInit {
    RiskInit {
        kind: RiskKind::NoLimit,
        severity: Severity::Medium,
        line,
        other: None,
        title: "Grows with no limit".to_owned(),
        detail: format!(
            "{name} is {} that grows with each {noun} and never shrinks (line {grow_line}). The memory use grows until the process stops.",
            with_article(kind)
        ),
        code: Some(name.to_owned()),
        fix: Some("Set a size limit.".to_owned()),
    }
}

pub fn queue_risk(name: &str, line: u32, fix: &str) -> RiskInit {
    RiskInit {
        kind: RiskKind::NoLimit,
        severity: Severity::Medium,
        line,
        other: None,
        title: "Grows with no limit".to_owned(),
        detail: format!(
            "{name} is a queue with no limit (line {line}). When jobs come faster than the worker takes them, it fills the memory."
        ),
        code: Some(name.to_owned()),
        fix: Some(fix.to_owned()),
    }
}

pub fn threads_risk(lang: CodeLanguage, fn_name: Option<&str>, label: Option<&str>, line: u32, code: &str, fix: &str) -> RiskInit {
    let what = if lang == CodeLanguage::Go { "goroutine" } else { "thread" };
    let each = label.map_or("in a loop".to_owned(), |l| format!("for each of the {l}"));
    RiskInit {
        kind: RiskKind::UnboundedThreads,
        severity: Severity::Medium,
        line,
        other: None,
        title: if lang == CodeLanguage::Go { "Goroutines with no limit" } else { "Threads with no limit" }.to_owned(),
        detail: format!(
            "{} starts a new {what} {each} (line {line}). A long list starts too many {what}s at one time.",
            fn_name.unwrap_or("The code")
        ),
        code: Some(code.to_owned()),
        fix: Some(fix.to_owned()),
    }
}

pub fn cached_pool_risk(line: u32) -> RiskInit {
    RiskInit {
        kind: RiskKind::UnboundedThreads,
        severity: Severity::Medium,
        line,
        other: None,
        title: "Threads with no limit".to_owned(),
        detail: format!(
            "Executors.newCachedThreadPool() starts a new thread when all threads are busy (line {line}). Under load, it can start thousands of threads."
        ),
        code: Some("Executors.newCachedThreadPool()".to_owned()),
        fix: Some("Use Executors.newFixedThreadPool(n) or virtual threads.".to_owned()),
    }
}

pub fn reads_all_risk(fn_name: Option<&str>, table: &str, line: u32, code: &str, fix: &str) -> RiskInit {
    RiskInit {
        kind: RiskKind::ReadsAllRows,
        severity: Severity::Medium,
        line,
        other: None,
        title: "Reads all rows".to_owned(),
        detail: format!(
            "{} reads all rows of {table} into memory (line {line}). It grows with the users.",
            fn_name.unwrap_or("The code")
        ),
        code: Some(code.to_owned()),
        fix: Some(fix.to_owned()),
    }
}

/// The short text of a SQL query for the `code` of a risk.
pub fn short_sql(sql: &str) -> String {
    let text = flat(sql);
    if text.chars().count() > 60 { format!("{}…", text.chars().take(59).collect::<String>()) } else { text }
}

pub const SQL_FIX: &str = "Add a WHERE or a LIMIT, and read the rows in pages.";

// ---------------------------------------------------------------------------
// The last list
// ---------------------------------------------------------------------------

pub struct FilePairs {
    pub file: String,
    pub lang: CodeLanguage,
    pub pairs: Vec<LockPair>,
}

/// Two places that take the same two locks in the other order. One risk for each pair of locks.
pub fn lock_order_risks(files: &[FilePairs]) -> Vec<Risk> {
    let mut out = Vec::new();
    for FilePairs { file, lang, pairs } in files {
        let mut done: HashSet<String> = HashSet::new();
        let mut sorted: Vec<&LockPair> = pairs.iter().collect();
        sorted.sort_by_key(|p| p.line);
        for p in &sorted {
            let mut both = [p.a.as_str(), p.b.as_str()];
            both.sort_unstable();
            let key = both.join("\n");
            if done.contains(&key) {
                continue;
            }
            let Some(q) = sorted.iter().find(|r| r.a == p.b && r.b == p.a) else { continue };
            done.insert(key);
            out.push(Risk {
                kind: RiskKind::LockOrder,
                severity: Severity::High,
                language: *lang,
                file: file.clone(),
                line: p.line,
                other: Some(Place { file: file.clone(), line: q.line }),
                title: "Locks taken in two orders".to_owned(),
                detail: format!(
                    "{} takes {}, then {}; {} takes {}, then {} ({file}:{}, {}). Two threads can block each other for ever.",
                    p.fn_name, p.a, p.b, q.fn_name, q.a, q.b, p.line, q.line
                ),
                code: Some(format!("{}, {}", p.a, p.b)),
                fix: Some("Take the locks in the same order everywhere.".to_owned()),
            });
        }
    }
    out
}

/// One risk of a kind on a line, the most severe first, then by file and line.
pub fn finish_risks(risks: Vec<Risk>) -> Vec<Risk> {
    let mut seen: HashSet<(RiskKind, String, u32)> = HashSet::new();
    let mut out: Vec<Risk> = Vec::new();
    for r in risks {
        if seen.insert((r.kind, r.file.clone(), r.line)) {
            out.push(r);
        }
    }
    out.sort_by(|a, b| a.severity.cmp(&b.severity).then_with(|| a.file.cmp(&b.file)).then_with(|| a.line.cmp(&b.line)));
    out.truncate(MAX_RISKS);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sql_that_reads_all() {
        assert_eq!(sql_reads_all("SELECT * FROM orders ORDER BY created_at DESC").as_deref(), Some("orders"));
        assert_eq!(sql_reads_all("select id, name from public.users").as_deref(), Some("users"));
        assert_eq!(sql_reads_all("SELECT * FROM orders WHERE id = $1"), None);
        assert_eq!(sql_reads_all("SELECT count(*) FROM orders"), None);
        assert_eq!(sql_reads_all("SELECT * FROM orders LIMIT 10"), None);
        assert_eq!(sql_reads_all("Select an item from the list"), None);
        assert_eq!(sql_reads_all("hello"), None);
    }

    #[test]
    fn receivers_and_trips() {
        assert!(db_receiver("pool"));
        assert!(db_receiver("this.orderRepository"));
        assert!(db_receiver("prisma.order"));
        assert!(!db_receiver("items"));
        assert_eq!(round_trip(CodeLanguage::Ts, "pool.query", "pool", "query"), Some(Trip::Read));
        assert_eq!(round_trip(CodeLanguage::Ts, "db.insert", "db", "insert"), Some(Trip::Write));
        assert_eq!(round_trip(CodeLanguage::Ts, "fetch", "", "fetch"), Some(Trip::Http));
        assert_eq!(round_trip(CodeLanguage::Ts, "a.b", "a", "b"), None);
        assert_eq!(with_article("Map"), "a Map");
        assert_eq!(with_article("array"), "an array");
    }
}
