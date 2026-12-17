//! The log of the app: a small text file in `~/Library/Logs/dev.moss.ide/`
//! that starts again at 1 MB (the old file stays as `moss.log.1`).
//!
//! The log holds what happened, never what it was about: no link, no token and
//! no content of a file. Calls are named only at debug level, and never with
//! their arguments.

use std::fs::{File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing_subscriber::filter::{LevelFilter, Targets};
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;
use tracing_subscriber::{Layer, fmt};

pub const FILE_NAME: &str = "moss.log";
pub const MAX_BYTES: u64 = 1024 * 1024;

struct Inner {
    path: PathBuf,
    file: File,
    size: u64,
    max: u64,
}

/// A file that rotates by size. It is cheap to clone: each clone writes to the same file.
#[derive(Clone)]
pub struct RotatingFile(Arc<Mutex<Inner>>);

fn open(path: &Path) -> io::Result<File> {
    OpenOptions::new().create(true).append(true).mode(0o600).open(path)
}

impl RotatingFile {
    pub fn new(dir: &Path, max: u64) -> io::Result<Self> {
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
        let path = dir.join(FILE_NAME);
        let file = open(&path)?;
        let size = file.metadata()?.len();
        Ok(Self(Arc::new(Mutex::new(Inner { path, file, size, max }))))
    }
}

impl Inner {
    fn rotate(&mut self) -> io::Result<()> {
        let old = self.path.with_extension("log.1");
        // The file that was there before is gone: the log keeps two files at most.
        std::fs::rename(&self.path, old)?;
        self.file = open(&self.path)?;
        self.size = 0;
        Ok(())
    }
}

impl Write for RotatingFile {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut inner = self.0.lock().unwrap_or_else(|e| e.into_inner());
        if inner.size > 0 && inner.size + buf.len() as u64 > inner.max {
            // A log that cannot rotate still writes (to the same file): losing a line is worse.
            let _ = inner.rotate();
        }
        let n = inner.file.write(buf)?;
        inner.size += n as u64;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).file.flush()
    }
}

impl<'a> MakeWriter<'a> for RotatingFile {
    type Writer = RotatingFile;

    fn make_writer(&'a self) -> Self::Writer {
        self.clone()
    }
}

/// Start the log in `dir`. A log that cannot start leaves the app without a log, not without the app.
/// A second call does nothing.
pub fn init(dir: &Path) -> Option<PathBuf> {
    static STARTED: std::sync::Once = std::sync::Once::new();
    let mut started = false;
    STARTED.call_once(|| started = true);
    if !started {
        return None;
    }
    let file = match RotatingFile::new(dir, MAX_BYTES) {
        Ok(file) => file,
        Err(e) => {
            eprintln!("Moss: the log could not start: {e}");
            return None;
        }
    };
    // Our own code and Enigma at info (debug with MOSS_LOG=debug). The rest of the crates at warn.
    let ours = if std::env::var("MOSS_LOG").is_ok_and(|v| v == "debug") { LevelFilter::DEBUG } else { LevelFilter::INFO };
    let filter = Targets::new().with_default(LevelFilter::WARN).with_targets(
        ["moss_app", "enigma", "enigma_core", "enigma_fs", "enigma_git", "enigma_term", "enigma_lsp"]
            .map(|target| (target, ours)),
    );
    let layer = fmt::layer().with_writer(file).with_ansi(false).with_target(true).with_filter(filter);
    if tracing_subscriber::registry().with(layer).try_init().is_err() {
        return None;
    }
    // A panic goes to the log with its place only: its text can hold a part of a file.
    std::panic::set_hook(Box::new(|info| {
        let place = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        tracing::error!(place, "a part of Moss stopped unexpectedly");
    }));
    Some(dir.join(FILE_NAME))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rotates_at_the_limit_and_keeps_two_files() {
        let dir = tempfile::tempdir().unwrap();
        let mut log = RotatingFile::new(dir.path(), 100).unwrap();
        for i in 0..30 {
            writeln!(log, "line {i:02} of the log").unwrap();
        }
        log.flush().unwrap();
        let now = std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap();
        let old = std::fs::read_to_string(dir.path().join("moss.log.1")).unwrap();
        assert!(now.len() <= 100 && !now.is_empty());
        assert!(old.len() <= 100 && !old.is_empty());
        // The newest line is in the new file, and no third file exists.
        assert!(now.contains("line 29"));
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn continues_a_file_that_is_there() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join(FILE_NAME), "first\n").unwrap();
        let mut log = RotatingFile::new(dir.path(), 1000).unwrap();
        writeln!(log, "second").unwrap();
        assert_eq!(std::fs::read_to_string(dir.path().join(FILE_NAME)).unwrap(), "first\nsecond\n");
    }
}
