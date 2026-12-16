//! Programs that Enigma starts itself and reads the answer of: the Docker CLI, `ps`, `lsof`,
//! the version of a tool. An argument list and a clean environment, never a shell, with a
//! time limit and a size limit. They stop when Moss quits.

use enigma_core::{EngineError, Result};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::sync::watch;

#[derive(Debug, Clone)]
pub struct Output {
    pub stdout: String,
    pub stderr: String,
    /// The exit code, or -1 when the program was stopped, or was ended by a signal.
    pub code: i32,
    /// True when the answer was longer than the limit.
    pub truncated: bool,
}

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub timeout: Duration,
    pub max_bytes: usize,
}

impl Limits {
    pub fn new(timeout_ms: u64, max_bytes: usize) -> Self {
        Self { timeout: Duration::from_millis(timeout_ms), max_bytes }
    }
}

pub struct Runner {
    stop: watch::Sender<bool>,
}

impl Default for Runner {
    fn default() -> Self {
        Self::new()
    }
}

impl Runner {
    pub fn new() -> Self {
        Self { stop: watch::channel(false).0 }
    }

    /// Moss quits: the programs that run now end, and no new one starts.
    pub fn stop(&self) {
        let _ = self.stop.send(true);
    }

    pub async fn run(
        &self,
        program: &Path,
        args: &[String],
        env: &[(String, String)],
        cwd: &Path,
        limits: Limits,
    ) -> Result<Output> {
        let mut stop = self.stop.subscribe();
        if *stop.borrow() {
            return Err(EngineError::unavailable("Moss stops."));
        }
        let mut cmd = tokio::process::Command::new(program);
        cmd.args(args)
            .env_clear()
            .envs(env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        let mut child = cmd.spawn().map_err(|e| {
            tracing::debug!("a program did not start: {e}");
            match e.kind() {
                std::io::ErrorKind::NotFound => EngineError::unavailable("The program is not installed."),
                std::io::ErrorKind::PermissionDenied => EngineError::denied("macOS did not allow the program to start."),
                _ => EngineError::unavailable("The program did not start."),
            }
        })?;
        let max = limits.max_bytes;
        let out = tokio::spawn(read_capped(child.stdout.take(), max));
        let err = tokio::spawn(read_capped(child.stderr.take(), max));
        let status = tokio::select! {
            s = child.wait() => s.ok().and_then(|s| s.code()).unwrap_or(-1),
            _ = tokio::time::sleep(limits.timeout) => {
                let _ = child.kill().await;
                out.abort();
                err.abort();
                return Err(EngineError::timeout("The program did not answer in time."));
            }
            _ = stop.changed() => {
                let _ = child.kill().await;
                out.abort();
                err.abort();
                return Err(EngineError::unavailable("Moss stops."));
            }
        };
        // A program that left a child with its pipes open must not hold us.
        let both = async { (out.await.unwrap_or_default(), err.await.unwrap_or_default()) };
        let ((stdout, t1), (stderr, t2)) = tokio::time::timeout(Duration::from_secs(2), both).await.unwrap_or_default();
        Ok(Output {
            stdout: String::from_utf8_lossy(&stdout).into_owned(),
            stderr: String::from_utf8_lossy(&stderr).into_owned(),
            code: status,
            truncated: t1 || t2,
        })
    }
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(pipe: Option<R>, max: usize) -> (Vec<u8>, bool) {
    let Some(pipe) = pipe else { return (Vec::new(), false) };
    let mut buf = Vec::new();
    let mut limited = pipe.take(max as u64 + 1);
    let _ = limited.read_to_end(&mut buf).await;
    let cut = buf.len() > max;
    buf.truncate(max);
    (buf, cut)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn sh(script: &str) -> (PathBuf, Vec<String>) {
        (PathBuf::from("/bin/sh"), vec!["-c".to_owned(), script.to_owned()])
    }

    #[tokio::test]
    async fn runs_with_a_clean_environment() {
        // The test process has a HOME; the child must not.
        assert!(std::env::var_os("HOME").is_some());
        let runner = Runner::new();
        let (p, a) = sh("echo out; echo err >&2; echo \"v=${HOME:-none} a=$A\"; exit 3");
        let o = runner.run(&p, &a, &[("A".into(), "1".into())], Path::new("/"), Limits::new(5000, 1000)).await.unwrap();
        assert_eq!(o.code, 3);
        assert!(o.stdout.contains("out") && o.stdout.contains("v=none a=1"), "{o:?}");
        assert_eq!(o.stderr.trim(), "err");
    }

    #[tokio::test]
    async fn a_long_answer_is_cut() {
        let runner = Runner::new();
        let (p, a) = sh("yes | head -c 100000");
        let o = runner.run(&p, &a, &[], Path::new("/"), Limits::new(5000, 1000)).await.unwrap();
        assert!(o.truncated && o.stdout.len() == 1000);
    }

    #[tokio::test]
    async fn a_slow_program_times_out_and_stop_ends_it() {
        let runner = Runner::new();
        let (p, a) = sh("sleep 30");
        let e = runner.run(&p, &a, &[], Path::new("/"), Limits::new(200, 100)).await.unwrap_err();
        assert_eq!(e.code, "E_TIMEOUT");
        let runner = std::sync::Arc::new(Runner::new());
        let r2 = runner.clone();
        let task = tokio::spawn(async move { r2.run(&p, &a, &[], Path::new("/"), Limits::new(20_000, 100)).await });
        tokio::time::sleep(Duration::from_millis(200)).await;
        runner.stop();
        assert_eq!(task.await.unwrap().unwrap_err().code, "E_UNAVAILABLE");
        let (p, a) = sh("true");
        assert_eq!(runner.run(&p, &a, &[], Path::new("/"), Limits::new(1000, 100)).await.unwrap_err().code, "E_UNAVAILABLE");
    }

    #[tokio::test]
    async fn a_missing_program_is_unavailable() {
        let runner = Runner::new();
        let e = runner.run(Path::new("/nonexistent/prog"), &[], &[], Path::new("/"), Limits::new(1000, 100)).await.unwrap_err();
        assert_eq!(e.code, "E_UNAVAILABLE");
    }
}
