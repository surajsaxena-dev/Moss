//! The numbers of processes for Gauge ("Now on this Mac"): threads, CPU, memory, open files and sockets
//! (`devtools/procstats.ts` of Rumi).
//!
//! - One `ps` for the numbers, one `ps -M` for the threads and one `lsof` for the files, each for all
//!   processes at once. They are fixed programs of macOS with fixed arguments, run with no shell, in
//!   `/`, with a clean environment.
//! - Each tool has a time limit of 3 s. A tool that fails gives null numbers. The functions never fail.
//! - Moss runs on a Mac, so there is no `/proc` reader: on another system the numbers are null.

use super::plan::util::{js_round, round1};
use crate::util;
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap, VecDeque};
use std::path::Path;
use std::sync::LazyLock;
use std::time::Duration;

#[derive(Debug, Clone, PartialEq)]
pub struct ProcStat {
    pub pid: u32,
    pub ppid: u32,
    /// The name of the program, for example "node".
    pub name: String,
    pub threads: Option<f64>,
    /// The CPU use as `ps` tells it (100 is one full core).
    pub cpu_percent: Option<f64>,
    /// The resident memory in MB.
    pub rss_mb: Option<f64>,
    /// The open file descriptors (numbered ones only).
    pub open_files: Option<f64>,
    /// The open sockets: IPv4, IPv6 and unix.
    pub sockets: Option<f64>,
}

const MAX_PIDS: usize = 200;
/// The highest pid of macOS. `ps` stops with no output when one pid of its list is higher.
const MAC_PID_MAX: u32 = 99_999;
const LIMIT: Duration = Duration::from_secs(3);
const MAX_BYTES: usize = 16 * 1024 * 1024;
const PS: &str = "/bin/ps";
const LSOF: &str = "/usr/sbin/lsof";

/// The environment of these tools: no secret, a fixed path, the C locale.
fn tool_env() -> Vec<(String, String)> {
    vec![
        ("PATH".into(), "/usr/bin:/bin:/usr/sbin:/sbin".into()),
        ("LC_ALL".into(), "C".into()),
        ("LANG".into(), "C".into()),
    ]
}

/// Run a tool with the time limit. None when it fails or takes too long.
async fn tool(program: &str, args: &[&str]) -> Option<String> {
    let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
    util::run(Path::new(program), &args, Path::new("/"), &tool_env(), LIMIT, MAX_BYTES).await.ok().map(|r| r.stdout)
}

fn re(pattern: &str) -> Regex {
    // The patterns of this file are fixed.
    Regex::new(pattern).unwrap_or_else(|_| Regex::new("$^").unwrap_or_else(|_| unreachable!()))
}

static PS_LINE: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(\d+)\s+(\d+)\s+([\d.,]+)\s+(\d+)\s+(.*?)\s*$"));

#[derive(Debug, Clone, PartialEq)]
pub struct PsRow {
    pub ppid: u32,
    pub cpu_percent: Option<f64>,
    pub rss_mb: Option<f64>,
    pub name: String,
}

/// Parse `ps -o pid= -o ppid= -o pcpu= -o rss= -o comm=`. The name is the last column and can hold
/// spaces. RSS is in KB.
pub fn parse_ps_stats(text: &str) -> HashMap<u32, PsRow> {
    let mut out = HashMap::new();
    for line in text.lines() {
        let Some(m) = PS_LINE.captures(line) else { continue };
        let (Ok(pid), Ok(ppid)) = (m[1].parse::<u32>(), m[2].parse::<u32>()) else { continue };
        let cpu = m[3].replace(',', ".").parse::<f64>().ok().filter(|c| c.is_finite());
        let rss = m[4].parse::<f64>().ok().map(|kb| round1(kb / 1024.0));
        let command = &m[5];
        let name = command.rsplit('/').next().unwrap_or(command).to_owned();
        out.insert(pid, PsRow { ppid, cpu_percent: cpu, rss_mb: rss, name });
    }
    out
}

/// Parse `ps -M -p <pids>`: a header line, then one line for each thread. The first line of a process
/// starts with the user. The next lines of the process start with spaces. They can repeat the pid or not.
pub fn parse_ps_threads(text: &str) -> HashMap<u32, u32> {
    let mut out: HashMap<u32, u32> = HashMap::new();
    let mut current = 0u32;
    for line in text.lines() {
        if line.trim().is_empty() {
            continue;
        }
        let words: Vec<&str> = line.split_whitespace().collect();
        if !line.starts_with(char::is_whitespace) {
            // The first line of a process: "<user> <pid> ...". The header has "PID" there.
            current = words.get(1).and_then(|w| w.parse::<u32>().ok()).filter(|p| *p > 0).unwrap_or(0);
        } else if let Some(first) = words.first().filter(|w| w.bytes().all(|b| b.is_ascii_digit())).and_then(|w| w.parse::<u32>().ok())
            && first != current
        {
            // A process line with no user.
            current = first;
        }
        if current != 0 {
            *out.entry(current).or_insert(0) += 1;
        }
    }
    out
}

/// Parse `lsof -F pft`: a "p<pid>" line for each process, then an "f<fd>" line and a "t<type>" line for
/// each file. Only numbered descriptors count as open files (not "cwd", "txt" or "mem"). Sockets are the
/// types IPv4, IPv6 and unix. Gives `(open files, sockets)` for each pid.
pub fn parse_lsof_counts(text: &str) -> HashMap<u32, (u32, u32)> {
    let mut out: HashMap<u32, (u32, u32)> = HashMap::new();
    let mut current: Option<u32> = None;
    let mut numbered = false;
    for line in text.lines() {
        let mut chars = line.chars();
        let Some(tag) = chars.next() else { continue };
        let value = chars.as_str().trim();
        match tag {
            'p' => {
                current = value.parse::<u32>().ok().filter(|p| *p > 0);
                if let Some(pid) = current {
                    out.entry(pid).or_insert((0, 0));
                }
                numbered = false;
            }
            'f' if current.is_some() => {
                numbered = !value.is_empty() && value.bytes().all(|b| b.is_ascii_digit());
                if numbered && let Some(pid) = current {
                    out.entry(pid).or_insert((0, 0)).0 += 1;
                }
            }
            't' if numbered && matches!(value, "IPv4" | "IPv6" | "unix") => {
                if let Some(pid) = current {
                    out.entry(pid).or_insert((0, 0)).1 += 1;
                }
            }
            _ => {}
        }
    }
    out
}

fn empty(pid: u32) -> ProcStat {
    ProcStat { pid, ppid: 0, name: String::new(), threads: None, cpu_percent: None, rss_mb: None, open_files: None, sockets: None }
}

async fn mac_stats(pids: &[u32]) -> Vec<ProcStat> {
    let list = pids.iter().map(u32::to_string).collect::<Vec<_>>().join(",");
    let ps_args = ["-o", "pid=", "-o", "ppid=", "-o", "pcpu=", "-o", "rss=", "-o", "comm=", "-p", list.as_str()];
    let thread_args = ["-M", "-p", list.as_str()];
    let lsof_args = ["-n", "-P", "-p", list.as_str(), "-F", "pft"];
    let (ps, threads, lsof) = tokio::join!(tool(PS, &ps_args), tool(PS, &thread_args), tool(LSOF, &lsof_args));
    let stats = ps.as_deref().map(parse_ps_stats);
    let counts = threads.as_deref().map(parse_ps_threads);
    let files = lsof.as_deref().map(parse_lsof_counts);
    // When ps works, a pid that it does not list has ended.
    pids.iter()
        .copied()
        .filter(|p| stats.as_ref().is_none_or(|s| s.contains_key(p)))
        .map(|pid| {
            let s = stats.as_ref().and_then(|m| m.get(&pid));
            let f = files.as_ref().and_then(|m| m.get(&pid));
            ProcStat {
                pid,
                ppid: s.map_or(0, |s| s.ppid),
                name: s.map_or_else(String::new, |s| s.name.clone()),
                threads: counts.as_ref().and_then(|m| m.get(&pid)).map(|n| f64::from(*n)),
                cpu_percent: s.and_then(|s| s.cpu_percent),
                rss_mb: s.and_then(|s| s.rss_mb),
                open_files: f.map(|f| f64::from(f.0)),
                sockets: f.map(|f| f64::from(f.1)),
            }
        })
        .collect()
}

/// The numbers of at most 200 processes. A process that has ended is not in the result. When a tool
/// fails, its numbers are None.
pub async fn proc_stats(pids: &[u32]) -> Vec<ProcStat> {
    let mut list: Vec<u32> = Vec::new();
    for p in pids {
        if *p > 0 && (!cfg!(target_os = "macos") || *p <= MAC_PID_MAX) && !list.contains(p) {
            list.push(*p);
        }
    }
    list.truncate(MAX_PIDS);
    if list.is_empty() {
        return Vec::new();
    }
    if cfg!(target_os = "macos") {
        return mac_stats(&list).await;
    }
    list.into_iter().map(empty).collect()
}

/// Parse `ps -A -o pid= -o ppid=` into a map from a pid to the pids of its children.
pub fn parse_ps(text: &str) -> HashMap<u32, Vec<u32>> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for line in text.lines() {
        let mut words = line.split_whitespace();
        let (Some(a), Some(b)) = (words.next(), words.next()) else { continue };
        let (Ok(pid), Ok(ppid)) = (a.parse::<u32>(), b.parse::<u32>()) else { continue };
        if pid == 0 {
            continue;
        }
        children.entry(ppid).or_default().push(pid);
    }
    children
}

/// A pid and all of its descendants (at most 10,000).
pub fn descendants(root: u32, children: &HashMap<u32, Vec<u32>>) -> BTreeSet<u32> {
    let mut out: BTreeSet<u32> = BTreeSet::from([root]);
    let mut queue: VecDeque<u32> = VecDeque::from([root]);
    while let Some(pid) = queue.pop_front() {
        for c in children.get(&pid).into_iter().flatten() {
            if out.len() < 10_000 && out.insert(*c) {
                queue.push_back(*c);
            }
        }
    }
    out
}

/// The descendants of each root process (not the root itself), from one `ps -A -o pid= -o ppid=`. Gauge
/// sums the processes of a terminal with them. When ps fails, each root has no descendants.
pub async fn process_tree(root_pids: &[u32]) -> BTreeMap<u32, Vec<u32>> {
    let text = tool(PS, &["-A", "-o", "pid=", "-o", "ppid="]).await;
    let children = text.as_deref().map(parse_ps).unwrap_or_default();
    let mut out = BTreeMap::new();
    for root in root_pids.iter().take(MAX_PIDS) {
        let mut all = descendants(*root, &children);
        all.remove(root);
        out.insert(*root, all.into_iter().collect());
    }
    out
}

/// The ports of the database servers, for the count of the connections.
const DB_PORTS: [(u16, &str); 7] = [
    (5432, "Postgres"),
    (3306, "MySQL"),
    (6379, "Redis"),
    (27017, "MongoDB"),
    (9200, "Elasticsearch"),
    (9092, "Kafka"),
    (5672, "RabbitMQ"),
];

static CONN_RE: LazyLock<Regex> = LazyLock::new(|| re(r"->[^\s]*:(\d+)\s"));

/// The TCP connections of processes to database ports, from `lsof`. The engines come in the order that
/// the first connection of each shows. None of them is a process, a path or an address.
pub fn parse_db_connections(text: &str) -> Vec<(String, u32)> {
    let mut counts: Vec<(String, u32)> = Vec::new();
    for line in text.lines() {
        let line = format!("{line} ");
        let Some(port) = CONN_RE.captures(&line).and_then(|m| m[1].parse::<u16>().ok()) else { continue };
        let Some((_, engine)) = DB_PORTS.iter().find(|(p, _)| *p == port) else { continue };
        match counts.iter_mut().find(|(e, _)| e == engine) {
            Some((_, n)) => *n += 1,
            None => counts.push(((*engine).to_owned(), 1)),
        }
    }
    counts
}

/// The connections of the processes to database servers: `(engine, count)`.
pub async fn db_connections(pids: &[u32]) -> Vec<(String, u32)> {
    if pids.is_empty() {
        return Vec::new();
    }
    let list = pids.iter().take(200).map(u32::to_string).collect::<Vec<_>>().join(",");
    let args = ["-nP", "-a", "-iTCP", "-sTCP:ESTABLISHED", "-p", list.as_str()];
    let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
    let r = util::run(Path::new(LSOF), &args, Path::new("/"), &tool_env(), Duration::from_secs(3), 4 * 1024 * 1024).await;
    r.map(|r| parse_db_connections(&r.stdout)).unwrap_or_default()
}

/// Sum a number over some processes, as `sum` of Gauge does: None when no process has the number. Rounded
/// to one digit.
pub fn sum_of(rows: &[&ProcStat], pick: impl Fn(&ProcStat) -> Option<f64>) -> Option<f64> {
    let mut total = 0.0;
    let mut any = false;
    for r in rows {
        if let Some(v) = pick(r) {
            total += v;
            any = true;
        }
    }
    any.then(|| js_round(total * 10.0) / 10.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ps() {
        let text = "  101     1   0.0  2048 /usr/sbin/cfprefsd\n  202   101   12.5 204800 /Applications/Some App/Contents/MacOS/Some App\n  garbage\n  303   202  0,5  1024 node\n";
        let m = parse_ps_stats(text);
        assert_eq!(m.len(), 3);
        assert_eq!(m[&101], PsRow { ppid: 1, cpu_percent: Some(0.0), rss_mb: Some(2.0), name: "cfprefsd".into() });
        assert_eq!(m[&202].name, "Some App");
        assert_eq!(m[&202].rss_mb, Some(200.0));
        assert_eq!(m[&303].cpu_percent, Some(0.5));
    }

    #[test]
    fn parses_threads() {
        let text = "USER    PID   TT   %CPU STAT PRI     STIME     UTIME COMMAND\nme      500 s001    0.0 S    31T   0:00.01   0:00.02 node\n        500         0.0 S    31T   0:00.00   0:00.00\n        500         0.0 S    31T   0:00.00   0:00.00\nme      600 s001    0.0 S    31T   0:00.01   0:00.02 sleep\n";
        let m = parse_ps_threads(text);
        assert_eq!(m.get(&500), Some(&3));
        assert_eq!(m.get(&600), Some(&1));
        assert_eq!(m.len(), 2);
    }

    #[test]
    fn parses_lsof() {
        let text = "p10\nfcwd\ntDIR\nf0\ntCHR\nf3\ntIPv4\nf4\ntunix\nftxt\ntREG\np11\nf5\ntREG\nf6\ntIPv6\n";
        let m = parse_lsof_counts(text);
        assert_eq!(m[&10], (3, 2));
        assert_eq!(m[&11], (2, 1));
    }

    #[test]
    fn parses_the_tree() {
        let children = parse_ps("1 0\n2 1\n3 2\n4 2\n5 4\n6 1\nx y\n");
        let d = descendants(2, &children);
        assert_eq!(d.into_iter().collect::<Vec<_>>(), [2, 3, 4, 5]);
        // A loop in the data does not hang.
        let looped = parse_ps("2 3\n3 2\n");
        assert_eq!(descendants(2, &looped).len(), 2);
    }

    #[test]
    fn counts_database_connections() {
        let text = "node 1 me 20u IPv4 0x1 0t0 TCP 127.0.0.1:51000->127.0.0.1:5432 (ESTABLISHED)\nnode 1 me 21u IPv4 0x2 0t0 TCP 127.0.0.1:51001->127.0.0.1:5432 (ESTABLISHED)\nnode 1 me 22u IPv4 0x3 0t0 TCP 127.0.0.1:51002->127.0.0.1:6379 (ESTABLISHED)\nnode 1 me 23u IPv4 0x4 0t0 TCP 127.0.0.1:51003->10.0.0.1:443 (ESTABLISHED)\n";
        assert_eq!(parse_db_connections(text), [("Postgres".to_owned(), 2), ("Redis".to_owned(), 1)]);
    }

    #[test]
    fn sums_like_gauge() {
        let a = ProcStat { rss_mb: Some(1.25), threads: None, ..empty(1) };
        let b = ProcStat { rss_mb: Some(2.0), threads: None, ..empty(2) };
        assert_eq!(sum_of(&[&a, &b], |s| s.rss_mb), Some(3.3));
        assert_eq!(sum_of(&[&a, &b], |s| s.threads), None);
    }

    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn reads_real_processes() {
        // This test process, and a child that it starts.
        let mut child = match tokio::process::Command::new("/bin/sleep").arg("30").kill_on_drop(true).spawn() {
            Ok(c) => c,
            Err(e) => panic!("sleep did not start: {e}"),
        };
        let me = std::process::id();
        let kid = child.id().unwrap_or(0);
        let stats = proc_stats(&[me, kid, 99_998, 0, me]).await;
        let mine = stats.iter().find(|s| s.pid == me);
        assert!(mine.is_some(), "{stats:?}");
        let mine = mine.cloned().unwrap_or_else(|| empty(me));
        assert!(mine.rss_mb.is_some_and(|m| m > 1.0), "{mine:?}");
        assert!(mine.threads.is_some_and(|t| t >= 1.0), "{mine:?}");
        assert!(mine.open_files.is_some_and(|t| t >= 3.0), "{mine:?}");
        assert!(stats.iter().any(|s| s.pid == kid && s.name == "sleep"), "{stats:?}");
        assert!(!stats.iter().any(|s| s.pid == 99_998 || s.pid == 0));
        let tree = process_tree(&[me]).await;
        assert!(tree[&me].contains(&kid), "{tree:?}");
        assert!(!tree[&me].contains(&me));
        let _ = child.kill().await;
        assert!(proc_stats(&[]).await.is_empty());
        assert!(db_connections(&[]).await.is_empty());
    }
}
