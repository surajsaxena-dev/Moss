//! The container engine of this Mac: the Docker CLI, or the Podman CLI.
//!
//! - Enigma runs the CLI with a fixed list of arguments and no shell. An id or a name of a
//!   container must look like one.
//! - Lists and logs need no consent. An action changes your system, so the calls check a consent
//!   or ask you first (see `calls`).
//! - The values of the environment of a container whose name can be secret stay hidden, and so do
//!   the passwords inside an address ("redis://:pw@host").

use crate::proc::{Limits, Output, Runner};
use crate::util::{find_program, search_path};
use enigma_core::{EngineError, Result};
use regex::Regex;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Docker,
    Podman,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Docker => "docker",
            Kind::Podman => "podman",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Bin {
    pub file: PathBuf,
    pub kind: Kind,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerRow {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub ports: String,
    pub created_at: String,
    /// The compose project and service, from the labels.
    pub project: Option<String>,
    pub service: Option<String>,
    /// The folder of the compose project.
    pub working_dir: Option<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ImageRow {
    pub id: String,
    pub repository: String,
    pub tag: String,
    pub size: String,
    pub created: String,
}

/// The pattern of an id or a name of a container: it starts with a letter or a digit, so the CLI
/// cannot read it as an option.
pub fn valid_container_id(id: &str) -> bool {
    id.len() <= 128
        && id.bytes().next().is_some_and(|b| b.is_ascii_alphanumeric())
        && id.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
}

pub fn check_container_id(id: &str) -> Result<&str> {
    if valid_container_id(id) { Ok(id) } else { Err(EngineError::invalid("This is not the id or the name of a container.")) }
}

/// Labels from "k=v,k=v" (Docker). A value can hold a comma, so a part with no "=" joins the value before it.
pub fn parse_labels(text: &str) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for part in text.split(',') {
        match part.find('=') {
            Some(eq) if eq > 0 => out.push((part[..eq].to_owned(), part[eq + 1..].to_owned())),
            _ => {
                if let Some(last) = out.last_mut() {
                    last.1.push(',');
                    last.1.push_str(part);
                }
            }
        }
    }
    out
}

fn text_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn clip(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

/// A row of `ps --format '{{json .}}'` from Docker or Podman.
pub fn container_of(raw: &Value) -> ContainerRow {
    let labels: Vec<(String, String)> = match raw.get("Labels") {
        Some(Value::String(s)) => parse_labels(s),
        Some(Value::Object(o)) => o.iter().map(|(k, v)| (k.clone(), text_of(Some(v)))).collect(),
        _ => Vec::new(),
    };
    let label = |keys: &[&str]| keys.iter().find_map(|k| labels.iter().find(|(n, _)| n == k).map(|(_, v)| v.clone()));
    let names = match raw.get("Names") {
        Some(Value::Array(a)) => a.iter().map(|n| text_of(Some(n))).collect::<Vec<_>>().join(", "),
        other => text_of(other),
    };
    let ports = match raw.get("Ports") {
        Some(Value::Array(a)) => a
            .iter()
            .map(|p| {
                format!(
                    "{}:{}->{}/{}",
                    text_of(p.get("host_ip")),
                    text_of(p.get("host_port")),
                    text_of(p.get("container_port")),
                    p.get("protocol").map(|v| text_of(Some(v))).filter(|s| !s.is_empty()).unwrap_or_else(|| "tcp".to_owned())
                )
            })
            .collect::<Vec<_>>()
            .join(", "),
        other => text_of(other),
    };
    let id = {
        let id = text_of(raw.get("ID").or_else(|| raw.get("Id")));
        clip(&id, 64)
    };
    ContainerRow {
        id,
        name: names.trim_start_matches('/').to_owned(),
        image: text_of(raw.get("Image")),
        state: text_of(raw.get("State")).to_lowercase(),
        status: text_of(raw.get("Status")),
        ports,
        created_at: text_of(raw.get("CreatedAt").or_else(|| raw.get("Created"))),
        project: label(&["com.docker.compose.project", "io.podman.compose.project"]),
        service: label(&["com.docker.compose.service", "io.podman.compose.service"]),
        working_dir: label(&["com.docker.compose.project.working_dir"]),
    }
}

/// True when the name of a variable can hold a secret.
pub fn secret_name(name: &str) -> bool {
    let n = name.to_lowercase();
    ["pass", "secret", "token", "key", "auth", "credential", "private", "cookie", "session", "dsn", "database_url"].iter().any(|k| n.contains(k))
}

/// The password inside an address ("postgres://user:pw@host/db") is hidden.
pub fn mask_urls(text: &str) -> String {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"([A-Za-z][A-Za-z0-9+.-]*://[^\s:/@]*):([^\s/@]+)@").expect("a fixed pattern"));
    re.replace_all(text, "$1:••••@").into_owned()
}

/// The facts of one container, from `inspect`. `mask` hides the values of the vault secrets.
pub fn inspect_of(raw: &str, mask: &dyn Fn(&str) -> String) -> Option<Value> {
    let parsed: Value = serde_json::from_str(raw).ok()?;
    let c = parsed.as_array()?.first()?;
    let id = c.get("Id")?.as_str()?;
    let config = c.get("Config").cloned().unwrap_or(Value::Null);
    let state = c.get("State").cloned().unwrap_or(Value::Null);
    let safe = |t: &str| mask_urls(&mask(t));
    let env: Vec<Value> = config
        .get("Env")
        .and_then(|e| e.as_array())
        .map(|a| a.as_slice())
        .unwrap_or_default()
        .iter()
        .take(300)
        .map(|pair| {
            let pair = text_of(Some(pair));
            let (name, value) = pair.split_once('=').map_or((pair.as_str(), ""), |(n, v)| (n, v));
            let hidden = secret_name(name);
            json!({ "name": name, "value": if hidden { "••••••".to_owned() } else { clip(&safe(value), 500) }, "hidden": hidden })
        })
        .collect();
    let command = ["Entrypoint", "Cmd"]
        .iter()
        .filter_map(|k| config.get(*k).and_then(|v| v.as_array()))
        .flatten()
        .map(|v| text_of(Some(v)))
        .collect::<Vec<_>>()
        .join(" ");
    let mounts: Vec<Value> = c
        .get("Mounts")
        .and_then(|m| m.as_array())
        .map(|a| a.as_slice())
        .unwrap_or_default()
        .iter()
        .take(50)
        .map(|m| json!({ "source": text_of(m.get("Source")), "destination": text_of(m.get("Destination")), "mode": text_of(m.get("Mode")) }))
        .collect();
    let labels: serde_json::Map<String, Value> = config
        .get("Labels")
        .and_then(|l| l.as_object())
        .map(|o| o.iter().map(|(k, v)| (k.clone(), Value::String(mask(&text_of(Some(v)))))).collect())
        .unwrap_or_default();
    Some(json!({
        "id": clip(id, 64),
        "name": text_of(c.get("Name")).trim_start_matches('/'),
        "image": text_of(config.get("Image")),
        "state": {
            "status": text_of(state.get("Status")),
            "startedAt": text_of(state.get("StartedAt")),
            "exitCode": state.get("ExitCode").and_then(|e| e.as_i64()).unwrap_or(0),
        },
        "command": clip(&safe(&command), 1000),
        "env": env,
        "mounts": mounts,
        "ports": c.pointer("/NetworkSettings/Ports").cloned().filter(|p| p.is_object()).unwrap_or_else(|| json!({})),
        "restart": c.pointer("/HostConfig/RestartPolicy/Name").and_then(|n| n.as_str()).filter(|n| !n.is_empty()).map_or(Value::Null, |n| json!(n)),
        "labels": labels,
    }))
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct EngineInfo {
    pub kind: Option<&'static str>,
    pub version: Option<String>,
    pub message: Option<String>,
}

pub struct ContainerEngine {
    home: PathBuf,
    dirs: Vec<PathBuf>,
    runner: Arc<Runner>,
    found: Mutex<Option<(Instant, Option<Bin>)>>,
}

impl ContainerEngine {
    /// `dirs`: where to look for the CLI. None: the PATH of Enigma and the usual folders.
    pub fn new(home: &Path, dirs: Option<Vec<PathBuf>>, runner: Arc<Runner>) -> Self {
        let dirs = dirs.unwrap_or_else(|| {
            let mut d = search_path(home);
            // Where Docker Desktop, OrbStack and Rancher Desktop put their CLI and its credential helpers.
            for extra in [home.join(".docker/bin"), PathBuf::from("/Applications/Docker.app/Contents/Resources/bin"), home.join(".orbstack/bin"), home.join(".rd/bin")] {
                if !d.contains(&extra) {
                    d.push(extra);
                }
            }
            d
        });
        Self { home: home.to_path_buf(), dirs, runner, found: Mutex::new(None) }
    }

    /// The CLI on this computer: Docker first, then Podman. Looked up again after a minute.
    pub fn binary(&self) -> Option<Bin> {
        let mut found = self.found.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((at, bin)) = found.as_ref()
            && at.elapsed() < Duration::from_secs(60)
        {
            return bin.clone();
        }
        let bin = find_program("docker", &self.dirs)
            .map(|file| Bin { file, kind: Kind::Docker })
            .or_else(|| find_program("podman", &self.dirs).map(|file| Bin { file, kind: Kind::Podman }));
        *found = Some((Instant::now(), bin.clone()));
        bin
    }

    /// The environment of the CLI: where to find it and its helpers, and the settings of its connection.
    pub fn env(&self) -> Vec<(String, String)> {
        let path = self.dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>().join(":");
        let mut env = vec![
            ("PATH".to_owned(), path),
            ("HOME".to_owned(), self.home.to_string_lossy().into_owned()),
            ("LC_ALL".to_owned(), "C".to_owned()),
        ];
        env.extend(passed_settings());
        env
    }

    /// Run the CLI with these arguments.
    pub async fn run(&self, args: &[&str], limits: Limits) -> Result<Output> {
        let Some(bin) = self.binary() else {
            return Err(EngineError::unavailable("Docker and Podman are not on this computer."));
        };
        let args: Vec<String> = args.iter().map(|a| (*a).to_owned()).collect();
        self.runner.run(&bin.file, &args, &self.env(), Path::new("/"), limits).await
    }

    pub async fn info(&self) -> EngineInfo {
        let Some(bin) = self.binary() else {
            return EngineInfo { kind: None, version: None, message: Some("Docker and Podman are not on this computer.".into()) };
        };
        let r = self.run(&["version", "--format", "{{.Server.Version}}"], Limits::new(10_000, 64 * 1024)).await;
        match r {
            Ok(o) if o.code == 0 && !o.stdout.trim().is_empty() => {
                EngineInfo { kind: Some(bin.kind.as_str()), version: Some(clip(o.stdout.trim(), 40)), message: None }
            }
            _ => EngineInfo {
                kind: Some(bin.kind.as_str()),
                version: None,
                message: Some(format!("{} does not run. Start it, then look again.", if bin.kind == Kind::Docker { "Docker" } else { "Podman" })),
            },
        }
    }

    pub async fn containers(&self) -> Result<Vec<ContainerRow>> {
        let o = self.run(&["ps", "-a", "--no-trunc", "--format", "{{json .}}"], Limits::new(20_000, 16 * 1024 * 1024)).await?;
        if o.code != 0 {
            return Err(EngineError::unavailable(non_empty(&o.stderr, "The container list did not come.")));
        }
        Ok(o.stdout
            .lines()
            .filter(|l| l.trim_start().starts_with('{'))
            .take(500)
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .map(|v| container_of(&v))
            .collect())
    }

    pub async fn images(&self) -> Result<Vec<ImageRow>> {
        let o = self.run(&["images", "--format", "{{json .}}"], Limits::new(20_000, 16 * 1024 * 1024)).await?;
        if o.code != 0 {
            return Err(EngineError::unavailable(non_empty(&o.stderr, "The image list did not come.")));
        }
        Ok(o.stdout
            .lines()
            .filter(|l| l.trim_start().starts_with('{'))
            .take(500)
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .map(|raw| ImageRow {
                id: clip(&text_of(raw.get("ID").or_else(|| raw.get("Id"))), 80),
                repository: match raw.get("Repository") {
                    Some(v) => text_of(Some(v)),
                    None => raw.get("Names").and_then(|n| n.as_array()).and_then(|a| a.first()).map(|v| text_of(Some(v))).unwrap_or_default(),
                },
                tag: text_of(raw.get("Tag")),
                size: text_of(raw.get("Size")),
                created: text_of(raw.get("CreatedSince").or_else(|| raw.get("CreatedAt"))),
            })
            .collect())
    }

    /// The facts of one container.
    pub async fn inspect(&self, id: &str, mask: &(dyn Fn(&str) -> String + Sync)) -> Result<Value> {
        check_container_id(id)?;
        let not_found = || EngineError::not_found("No container has this id.");
        let o = self.run(&["inspect", "--type", "container", id], Limits::new(20_000, 16 * 1024 * 1024)).await?;
        if o.code != 0 {
            return Err(not_found());
        }
        inspect_of(&o.stdout, mask).ok_or_else(not_found)
    }

    /// The last lines of the logs of a container. `since` is a time from the answer before.
    pub async fn logs(&self, id: &str, tail: u32, since: Option<&str>, until: &str) -> Result<String> {
        check_container_id(id)?;
        let tail = tail.to_string();
        let mut args = vec!["logs", "--timestamps", "--tail", tail.as_str()];
        if let Some(s) = since {
            args.extend(["--since", s]);
        }
        args.extend(["--until", until, id]);
        let o = self.run(&args, Limits::new(30_000, 4 * 1024 * 1024)).await?;
        if o.code != 0 {
            return Err(EngineError::not_found(non_empty(&o.stderr, "The logs did not come.")));
        }
        // A container writes its logs to stdout and stderr. Both are its output.
        let mut text = crate::util::strip_ansi(&format!("{}{}", o.stdout, o.stderr));
        if o.truncated {
            text.push_str("\n[Moss cut the rest of the logs here. Ask for fewer lines.]\n");
        }
        Ok(text)
    }

    pub async fn action(&self, id: &str, action: &str) -> Result<String> {
        check_container_id(id)?;
        let verb = if action == "remove" { "rm" } else { action };
        let o = self.run(&[verb, id], Limits::new(60_000, 1024 * 1024)).await?;
        if o.code != 0 {
            return Err(EngineError::conflict(non_empty(&o.stderr, &format!("The {action} did not work."))));
        }
        Ok(clip(o.stdout.trim(), 500))
    }
}

/// The settings of the connection that the CLI reads from the environment of Enigma.
pub fn passed_settings() -> Vec<(String, String)> {
    ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_CONFIG", "CONTAINER_HOST", "XDG_RUNTIME_DIR"]
        .iter()
        .filter_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty()).map(|v| ((*k).to_owned(), v)))
        .collect()
}

fn non_empty(stderr: &str, fallback: &str) -> String {
    let t = stderr.trim();
    if t.is_empty() { fallback.to_owned() } else { clip(t, 300) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ids() {
        for ok in ["web", "a1b2c3", "my_app-1.2", "9f"] {
            assert!(valid_container_id(ok), "{ok}");
        }
        for bad in ["", "-v", "--all", ".x", "a b", "a/b", "a;b", "$(x)", &"x".repeat(129)] {
            assert!(!valid_container_id(bad), "{bad}");
            assert_eq!(check_container_id(bad).unwrap_err().code, "E_INVALID");
        }
    }

    #[test]
    fn labels_with_commas() {
        let l = parse_labels("a=1,b=x,y,c=3");
        assert_eq!(l, vec![("a".into(), "1".into()), ("b".into(), "x,y".into()), ("c".into(), "3".into())]);
        assert!(parse_labels("").is_empty());
    }

    #[test]
    fn a_docker_row() {
        let raw = json!({
            "ID": "abc123", "Names": "app-web-1", "Image": "floci/floci:2.7.0", "State": "Running", "Status": "Up 2 minutes (healthy)",
            "Ports": "127.0.0.1:4566->4566/tcp", "CreatedAt": "2026-12-16 10:00:00 +0100 CET",
            "Labels": "com.docker.compose.project=app,com.docker.compose.service=aws,com.docker.compose.project.working_dir=/work/app"
        });
        let c = container_of(&raw);
        assert_eq!((c.id.as_str(), c.name.as_str(), c.state.as_str()), ("abc123", "app-web-1", "running"));
        assert_eq!((c.project.as_deref(), c.service.as_deref(), c.working_dir.as_deref()), (Some("app"), Some("aws"), Some("/work/app")));
        assert_eq!(c.ports, "127.0.0.1:4566->4566/tcp");
    }

    #[test]
    fn a_podman_row() {
        let raw = json!({
            "Id": "deadbeef", "Names": ["/db"], "Image": "postgres:16", "State": "exited", "Status": "Exited (0)",
            "Ports": [{"host_ip": "", "host_port": 5432, "container_port": 5432, "protocol": "tcp"}], "Created": 1700000000,
            "Labels": {"io.podman.compose.project": "shop", "io.podman.compose.service": "db"}
        });
        let c = container_of(&raw);
        assert_eq!((c.name.as_str(), c.ports.as_str(), c.created_at.as_str()), ("db", ":5432->5432/tcp", "1700000000"));
        assert_eq!((c.project.as_deref(), c.service.as_deref(), c.working_dir.as_deref()), (Some("shop"), Some("db"), None));
    }

    #[test]
    fn secrets_stay_hidden_in_inspect() {
        let raw = json!([{
            "Id": "abc", "Name": "/web",
            "Config": {
                "Image": "x:1", "Env": ["DB_PASSWORD=hunter2", "API_KEY=k", "PLAIN=hello", "REDIS_URL=redis://:pw@cache:6379/0", "WITH_VAULT=vaultvalue", "NOEQ"],
                "Entrypoint": ["sh"], "Cmd": ["-c", "run postgres://u:secretpw@db/x"], "Labels": {"a": "vaultvalue"}
            },
            "State": {"Status": "running", "StartedAt": "t", "ExitCode": 0},
            "Mounts": [{"Source": "/a", "Destination": "/b", "Mode": "rw"}],
            "NetworkSettings": {"Ports": {"80/tcp": null}}, "HostConfig": {"RestartPolicy": {"Name": "always"}}
        }]);
        let mask = |t: &str| t.replace("vaultvalue", "••••");
        let v = inspect_of(&raw.to_string(), &mask).unwrap();
        let env = v["env"].as_array().unwrap();
        let get = |n: &str| env.iter().find(|e| e["name"] == n).unwrap().clone();
        assert_eq!(get("DB_PASSWORD")["value"], "••••••");
        assert_eq!(get("DB_PASSWORD")["hidden"], true);
        assert_eq!(get("API_KEY")["hidden"], true);
        assert_eq!(get("PLAIN")["value"], "hello");
        assert_eq!(get("REDIS_URL")["value"], "redis://:••••@cache:6379/0", "the password of an address");
        assert_eq!(get("WITH_VAULT")["value"], "••••");
        assert_eq!(get("NOEQ")["value"], "");
        assert_eq!(v["command"], "sh -c run postgres://u:••••@db/x");
        assert_eq!(v["labels"]["a"], "••••");
        assert_eq!(v["restart"], "always");
        assert_eq!(v["state"]["status"], "running");
        let text = v.to_string();
        assert!(!text.contains("hunter2") && !text.contains("secretpw"));
        assert!(inspect_of("[]", &mask).is_none() && inspect_of("not json", &mask).is_none());
    }

    #[test]
    fn secret_names() {
        for n in ["DB_PASSWORD", "api_key", "AUTH_HEADER", "SESSION_ID", "SENTRY_DSN", "DATABASE_URL", "TOKEN", "PRIVATE_X"] {
            assert!(secret_name(n), "{n}");
        }
        for n in ["PATH", "PORT", "HOME", "LANG"] {
            assert!(!secret_name(n), "{n}");
        }
    }
}
