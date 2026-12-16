//! The pseudo terminal of one shell: start it, signal it, and read its output.

use enigma_core::{EngineError, Result};
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::ffi::OsString;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Condvar, Mutex};

/// What `spawn` needs to start a shell.
pub struct Launch<'a> {
    pub file: &'a str,
    pub args: &'a [String],
    pub cwd: &'a Path,
    /// The whole environment of the shell. Nothing else goes in.
    pub env: &'a [(OsString, OsString)],
    pub cols: u16,
    pub rows: u16,
}

/// A shell in its pseudo terminal.
pub struct Spawned {
    pub master: Box<dyn MasterPty + Send>,
    pub writer: Box<dyn Write + Send>,
    pub reader: Box<dyn Read + Send>,
    pub child: Box<dyn Child + Send + Sync>,
    pub pid: u32,
}

/// Start `file` in a new pseudo terminal. The shell leads a new session (and its own process group).
pub fn spawn(launch: &Launch) -> Result<Spawned> {
    let fail = |what: &str, e: &dyn std::fmt::Display| {
        EngineError::internal(format!("Moss could not start the shell: {what}: {e}"))
    };
    let pair = native_pty_system()
        .openpty(PtySize { rows: launch.rows, cols: launch.cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| fail("no terminal", &e))?;
    let mut cmd = CommandBuilder::new(launch.file);
    // A clean environment: the builder starts with the one of Enigma, and none of it stays.
    cmd.env_clear();
    cmd.args(launch.args);
    for (key, value) in launch.env {
        cmd.env(key, value);
    }
    cmd.cwd(launch.cwd);
    let child = pair.slave.spawn_command(cmd).map_err(|e| fail("the program did not start", &e))?;
    // Only the shell holds the slave end now. When it stops, the output ends.
    drop(pair.slave);
    let reader = pair.master.try_clone_reader().map_err(|e| fail("no reader", &e))?;
    let writer = pair.master.take_writer().map_err(|e| fail("no writer", &e))?;
    let Some(pid) = child.process_id() else {
        return Err(EngineError::internal("Moss could not start the shell: it has no process id."));
    };
    Ok(Spawned { master: pair.master, writer, reader, child, pid })
}

/// The signals that Enigma sends to a shell and its jobs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sig {
    Hup,
    Cont,
    Kill,
}

impl Sig {
    fn number(self) -> libc::c_int {
        match self {
            Sig::Hup => libc::SIGHUP,
            Sig::Cont => libc::SIGCONT,
            Sig::Kill => libc::SIGKILL,
        }
    }
}

/// Send a signal to a process group. False when there is no such group.
/// A group id of 1 or less never goes to the system: `kill(-1)` is every process of your user.
pub fn signal_group(pgid: i32, sig: Sig) -> bool {
    if pgid <= 1 {
        return false;
    }
    // SAFETY: kill(2) only sends a signal. `pgid > 1`, so `-pgid` names one process group.
    unsafe { libc::kill(-pgid, sig.number()) == 0 }
}

/// The process groups of the programs that run in the terminal `tty` (the slave device of a pty):
/// the shell, its jobs in the foreground and in the background. A program that left the session
/// (a daemon) is not in the list. Only macOS can list them; elsewhere the list is empty.
pub fn groups_on_tty(tty: &Path) -> Vec<i32> {
    #[cfg(target_os = "macos")]
    {
        groups_on_tty_macos(tty)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = tty;
        Vec::new()
    }
}

#[cfg(target_os = "macos")]
fn groups_on_tty_macos(tty: &Path) -> Vec<i32> {
    use std::os::unix::fs::MetadataExt;
    let Ok(meta) = std::fs::metadata(tty) else { return Vec::new() };
    let Ok(device) = u32::try_from(meta.rdev()) else { return Vec::new() };
    // SAFETY: with no buffer, proc_listallpids only gives the number of processes.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    let Ok(count) = usize::try_from(count) else { return Vec::new() };
    if count == 0 {
        return Vec::new();
    }
    let mut pids: Vec<libc::pid_t> = vec![0; count + 64];
    let Ok(bytes) = libc::c_int::try_from(pids.len() * size_of::<libc::pid_t>()) else { return Vec::new() };
    // SAFETY: the buffer has `bytes` bytes, and the call writes at most that many.
    let got = unsafe { libc::proc_listallpids(pids.as_mut_ptr().cast(), bytes) };
    let got = usize::try_from(got).unwrap_or(0).min(pids.len());
    let size = size_of::<libc::proc_bsdinfo>();
    let Ok(size_arg) = libc::c_int::try_from(size) else { return Vec::new() };
    let mut groups = Vec::new();
    for &pid in &pids[..got] {
        if pid <= 0 {
            continue;
        }
        let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::zeroed();
        // SAFETY: the buffer is a proc_bsdinfo, and `size_arg` is its size.
        let n = unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTBSDINFO, 0, info.as_mut_ptr().cast(), size_arg) };
        if usize::try_from(n) != Ok(size) {
            // The process ended, or is not yours.
            continue;
        }
        // SAFETY: proc_pidinfo filled the whole struct (it gave its size back).
        let info = unsafe { info.assume_init() };
        if info.e_tdev == device
            && let Ok(group) = i32::try_from(info.pbi_pgid)
            && group > 1
            && !groups.contains(&group)
        {
            groups.push(group);
        }
    }
    groups
}

/// True when a process with this id is there (also one that you may not signal).
#[cfg(test)]
pub fn process_alive(pid: u32) -> bool {
    let Ok(pid) = i32::try_from(pid) else { return false };
    if pid <= 1 {
        return false;
    }
    // SAFETY: signal 0 only checks that the process is there.
    unsafe { libc::kill(pid, 0) == 0 || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM) }
}

/// A wait for the reader of a terminal: it stops reading while the screen is behind.
/// The shell then blocks on its own output when the buffer of the pty is full.
#[derive(Default)]
pub struct Gate {
    state: Mutex<GateState>,
    changed: Condvar,
}

#[derive(Default)]
struct GateState {
    paused: bool,
    closed: bool,
}

impl Gate {
    pub fn set_paused(&self, paused: bool) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if g.paused != paused {
            g.paused = paused;
            self.changed.notify_all();
        }
    }

    /// The terminal ended: the reader stops.
    pub fn close(&self) {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        g.closed = true;
        self.changed.notify_all();
    }

    /// Wait while paused. False when the gate closed.
    pub fn wait_open(&self) -> bool {
        let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
        while g.paused && !g.closed {
            g = self.changed.wait(g).unwrap_or_else(|e| e.into_inner());
        }
        !g.closed
    }
}

/// Turns the bytes of a shell into text. A character can come in two reads.
#[derive(Default)]
pub struct Utf8Stream {
    carry: Vec<u8>,
}

impl Utf8Stream {
    /// The text of `bytes` after the bytes that were left. A wrong byte becomes U+FFFD.
    pub fn push(&mut self, bytes: &[u8]) -> String {
        let mut input = std::mem::take(&mut self.carry);
        input.extend_from_slice(bytes);
        let mut out = String::with_capacity(input.len());
        let mut rest: &[u8] = &input;
        loop {
            match std::str::from_utf8(rest) {
                Ok(text) => {
                    out.push_str(text);
                    break;
                }
                Err(e) => {
                    let (good, bad) = rest.split_at(e.valid_up_to());
                    out.push_str(&String::from_utf8_lossy(good));
                    match e.error_len() {
                        // The end of a character that the next read finishes.
                        None => {
                            self.carry = bad.to_vec();
                            break;
                        }
                        Some(n) => {
                            out.push('\u{FFFD}');
                            rest = &bad[n..];
                        }
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_across_reads() {
        let mut s = Utf8Stream::default();
        let euro = "€".as_bytes();
        assert_eq!(s.push(&euro[..1]), "");
        assert_eq!(s.push(&euro[1..2]), "");
        assert_eq!(s.push(&euro[2..]), "€");
        assert_eq!(s.push(b"abc\xe2\x82"), "abc");
        assert_eq!(s.push(b"\xacx"), "€x");
    }

    #[test]
    fn utf8_wrong_bytes() {
        let mut s = Utf8Stream::default();
        assert_eq!(s.push(b"a\xffb\xc0\xafc"), "a\u{FFFD}b\u{FFFD}\u{FFFD}c");
        // A start that never ends: the next byte is a wrong one.
        assert_eq!(s.push(b"\xe2\x82"), "");
        assert_eq!(s.push(b"A"), "\u{FFFD}A");
    }

    #[test]
    fn groups_below_two_never_get_a_signal() {
        for pgid in [-5, -1, 0, 1] {
            assert!(!signal_group(pgid, Sig::Kill), "{pgid}");
        }
        assert!(!process_alive(0));
        assert!(!process_alive(1));
        assert!(process_alive(std::process::id()));
    }

    #[test]
    fn gate_waits_and_closes() {
        let gate = std::sync::Arc::new(Gate::default());
        assert!(gate.wait_open());
        gate.set_paused(true);
        let g = gate.clone();
        let waiter = std::thread::spawn(move || g.wait_open());
        std::thread::sleep(std::time::Duration::from_millis(50));
        gate.set_paused(false);
        assert!(waiter.join().unwrap_or(false));
        gate.set_paused(true);
        let g = gate.clone();
        let waiter = std::thread::spawn(move || g.wait_open());
        std::thread::sleep(std::time::Duration::from_millis(50));
        gate.close();
        assert!(!waiter.join().unwrap_or(true));
    }
}
