//! `enigma-devserver --dist <dir> --data-dir <dir> --home <dir> [--port 0] [--allow] [--folder <path>] [--tsc <path>] [--test-hooks <file.json>]`
//!
//! `--test-hooks` is for the tests of the screens only (a fake language server, a download with no
//! network, where Jupyter looks for kernels, the VS Code programs). Moss.app has no such argument.
//!
//! It prints one JSON line, `{"port":N,"token":"..."}`, on stdout when it is ready. The page is
//! then at `http://127.0.0.1:<port>/#enigma=<token>`.

use enigma_devserver::{Config, Hooks, start_with};
use std::path::PathBuf;
use std::process::ExitCode;

const USAGE: &str = "Usage: enigma-devserver --dist <dir> --data-dir <dir> --home <dir> [--port 0] [--allow] [--folder <path>] [--tsc <path>] [--test-hooks <file.json>]";

fn parse(args: impl Iterator<Item = String>) -> Result<(Config, Option<PathBuf>), String> {
    let mut dist = None;
    let mut data_dir = None;
    let mut home = None;
    let mut port = 0u16;
    let mut allow = false;
    let mut folder = None;
    let mut tsc = None;
    let mut hooks = None;
    let mut args = args;
    while let Some(arg) = args.next() {
        let mut value = |name: &str| args.next().ok_or_else(|| format!("{name} needs a value."));
        match arg.as_str() {
            "--dist" => dist = Some(PathBuf::from(value("--dist")?)),
            "--data-dir" => data_dir = Some(PathBuf::from(value("--data-dir")?)),
            "--home" => home = Some(PathBuf::from(value("--home")?)),
            "--port" => port = value("--port")?.parse().map_err(|_| "--port is a number from 0 to 65535.".to_owned())?,
            "--folder" => folder = Some(PathBuf::from(value("--folder")?)),
            "--tsc" => tsc = Some(PathBuf::from(value("--tsc")?)),
            "--test-hooks" => hooks = Some(PathBuf::from(value("--test-hooks")?)),
            "--allow" => allow = true,
            "--help" | "-h" => return Err(USAGE.to_owned()),
            other => return Err(format!("Unknown argument {other}.\n{USAGE}")),
        }
    }
    let need = |v: Option<PathBuf>, name: &str| v.ok_or_else(|| format!("{name} is needed.\n{USAGE}"));
    let config = Config {
        dist: need(dist, "--dist")?,
        data_dir: need(data_dir, "--data-dir")?,
        home: need(home, "--home")?,
        port,
        allow,
        folder,
        tsc,
    };
    Ok((config, hooks))
}

#[tokio::main]
async fn main() -> ExitCode {
    let (config, hooks) = match parse(std::env::args().skip(1)) {
        Ok(parsed) => parsed,
        Err(message) => {
            eprintln!("{message}");
            return ExitCode::from(2);
        }
    };
    let hooks = match hooks.map(|path| Hooks::load(&path)).transpose() {
        Ok(hooks) => hooks.unwrap_or_default(),
        Err(message) => {
            eprintln!("enigma-devserver: {message}");
            return ExitCode::from(2);
        }
    };
    let server = match start_with(config, hooks).await {
        Ok(server) => server,
        Err(error) => {
            eprintln!("enigma-devserver: {error}");
            return ExitCode::FAILURE;
        }
    };
    println!("{}", serde_json::json!({ "port": server.port, "token": server.token }));
    // The server runs until the process ends: Ctrl-C, or the SIGTERM with which a test stops it. Both
    // stop the server and every process that the modules started (kernels, language servers, terminals).
    let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).ok();
    let terminated = async {
        match term.as_mut() {
            Some(term) => {
                term.recv().await;
            }
            None => std::future::pending().await,
        }
    };
    tokio::select! {
        _ = tokio::signal::ctrl_c() => {}
        () = terminated => {}
    }
    server.stop().await;
    ExitCode::SUCCESS
}
