//! The TCP ports that the processes of a terminal listen on, for the Run app.
//!
//! - `ps` gives the tree of processes, so Enigma finds the processes that a shell started (its
//!   descendants).
//! - `lsof` (macOS) or `ss` (Linux) gives the listening sockets of your user.
//! - Enigma asks only when a screen asks, and keeps the answer for 1 second.

use crate::proc::{Limits, Runner};
use enigma_core::Result;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ListenPort {
    pub pid: u32,
    pub port: u16,
    /// The address, for example "127.0.0.1", "*" or "::1".
    pub address: String,
}

fn split_address(text: &str) -> Option<(String, u16)> {
    let (addr, port) = text.rsplit_once(':')?;
    let port = port.parse().ok()?;
    Some((addr.trim_start_matches('[').trim_end_matches(']').to_owned(), port))
}

/// Parse `lsof -nP -iTCP -sTCP:LISTEN -Fpn`: "p<pid>" lines, then "n<address>:<port>" lines.
pub fn parse_lsof(text: &str) -> Vec<ListenPort> {
    let mut out = Vec::new();
    let mut pid = 0u32;
    for line in text.lines() {
        if let Some(p) = line.strip_prefix('p') {
            pid = p.parse().unwrap_or(0);
        } else if let Some(n) = line.strip_prefix('n')
            && pid != 0
            && let Some((address, port)) = split_address(n)
        {
            out.push(ListenPort { pid, port, address });
        }
    }
    out
}

/// Parse `ss -ltnpH`: the local address and port, and "pid=<n>" in the users column.
pub fn parse_ss(text: &str) -> Vec<ListenPort> {
    let mut out = Vec::new();
    for line in text.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        let Some((address, port)) = cols.get(3).and_then(|c| split_address(c)) else { continue };
        for part in line.split("pid=").skip(1) {
            let digits: String = part.chars().take_while(char::is_ascii_digit).collect();
            if let Ok(pid) = digits.parse() {
                out.push(ListenPort { pid, port, address: address.clone() });
            }
        }
    }
    out
}

/// Parse `ps -A -o pid= -o ppid=` into a map from a pid to the pids of its children.
pub fn parse_ps(text: &str) -> HashMap<u32, Vec<u32>> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for line in text.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (parts.next().and_then(|p| p.parse::<u32>().ok()), parts.next().and_then(|p| p.parse::<u32>().ok())) else {
            continue;
        };
        if pid != 0 {
            children.entry(ppid).or_default().push(pid);
        }
    }
    children
}

/// A pid and all of its descendants.
pub fn descendants(root: u32, children: &HashMap<u32, Vec<u32>>) -> HashSet<u32> {
    let mut out = HashSet::from([root]);
    let mut queue = vec![root];
    while let Some(pid) = queue.pop() {
        for c in children.get(&pid).into_iter().flatten() {
            if out.len() < 10_000 && out.insert(*c) {
                queue.push(*c);
            }
        }
    }
    out
}

#[derive(Debug, Clone, Default)]
pub struct Snapshot {
    pub ports: Vec<ListenPort>,
    pub children: HashMap<u32, Vec<u32>>,
}

impl Snapshot {
    pub fn alive(&self, pid: u32) -> bool {
        self.children.values().any(|c| c.contains(&pid))
    }
}

const SYSTEM_DIRS: &[&str] = &["/usr/sbin", "/usr/bin", "/bin", "/sbin"];

fn system_program(name: &str) -> Option<PathBuf> {
    SYSTEM_DIRS.iter().map(|d| Path::new(d).join(name)).find(|p| crate::util::runs(p))
}

fn env() -> Vec<(String, String)> {
    vec![("PATH".to_owned(), SYSTEM_DIRS.join(":")), ("LC_ALL".to_owned(), "C".to_owned())]
}

async fn read_snapshot(runner: &Runner) -> Result<Snapshot> {
    let limits = Limits::new(5000, 8 * 1024 * 1024);
    let cwd = Path::new("/");
    let ps = async {
        match system_program("ps") {
            Some(p) => runner.run(&p, &["-A".into(), "-o".into(), "pid=".into(), "-o".into(), "ppid=".into()], &env(), cwd, limits).await.map(|o| o.stdout),
            None => Ok(String::new()),
        }
    };
    let listen = async {
        if cfg!(target_os = "linux") {
            match system_program("ss") {
                Some(p) => runner.run(&p, &["-ltnpH".into()], &env(), cwd, limits).await.map(|o| parse_ss(&o.stdout)),
                None => Ok(Vec::new()),
            }
        } else {
            match system_program("lsof") {
                Some(p) => runner
                    .run(&p, &["-nP".into(), "-iTCP".into(), "-sTCP:LISTEN".into(), "-Fpn".into()], &env(), cwd, limits)
                    .await
                    .map(|o| parse_lsof(&o.stdout)),
                None => Ok(Vec::new()),
            }
        }
    };
    let (ps, ports) = tokio::join!(ps, listen);
    Ok(Snapshot { ports: ports?, children: parse_ps(&ps?) })
}

/// The listening ports of your user and the tree of processes, read at most once each second.
#[derive(Default)]
pub struct SnapshotCache {
    last: tokio::sync::Mutex<Option<(Instant, Snapshot)>>,
}

impl SnapshotCache {
    pub async fn get(&self, runner: &Runner) -> Result<Snapshot> {
        let mut last = self.last.lock().await;
        if let Some((at, s)) = last.as_ref()
            && at.elapsed() < Duration::from_secs(1)
        {
            return Ok(s.clone());
        }
        let s = read_snapshot(runner).await?;
        *last = Some((Instant::now(), s.clone()));
        Ok(s)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lsof_output() {
        let text = "p123\nn*:3000\nn127.0.0.1:9229\np456\nn[::1]:5432\nnbad\np0\nn*:1\n";
        assert_eq!(
            parse_lsof(text),
            vec![
                ListenPort { pid: 123, port: 3000, address: "*".into() },
                ListenPort { pid: 123, port: 9229, address: "127.0.0.1".into() },
                ListenPort { pid: 456, port: 5432, address: "::1".into() },
            ]
        );
    }

    #[test]
    fn ss_output() {
        let text = "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:* users:((\"node\",pid=88,fd=20))\nLISTEN 0 4096 [::]:8080 [::]:* users:((\"a\",pid=5,fd=3),(\"b\",pid=6,fd=3))\n";
        assert_eq!(
            parse_ss(text),
            vec![
                ListenPort { pid: 88, port: 3000, address: "127.0.0.1".into() },
                ListenPort { pid: 5, port: 8080, address: "::".into() },
                ListenPort { pid: 6, port: 8080, address: "::".into() },
            ]
        );
    }

    #[test]
    fn the_tree_of_processes() {
        let children = parse_ps("  1     0\n 10     1\n 11    10\n 12    11\n 20     1\n bad\n");
        let d = descendants(10, &children);
        assert_eq!(d, HashSet::from([10, 11, 12]));
        let snap = Snapshot { ports: Vec::new(), children };
        assert!(snap.alive(12) && !snap.alive(99));
        // A loop in the table does not hang.
        let looped = parse_ps("1 2\n2 1\n");
        assert!(descendants(1, &looped).len() <= 2);
    }

    #[tokio::test]
    async fn the_real_snapshot_sees_a_listener_of_this_process() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let runner = Runner::new();
        let snap = SnapshotCache::default().get(&runner).await.unwrap();
        let me = std::process::id();
        assert!(snap.ports.iter().any(|p| p.pid == me && p.port == port), "{port} not in {:?}", snap.ports.iter().filter(|p| p.pid == me).collect::<Vec<_>>());
        assert!(snap.alive(me));
    }
}
