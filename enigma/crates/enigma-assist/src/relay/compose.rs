//! Compose files: each published port of a service is a place on this computer,
//! http://localhost:<host port>. Data stores and tools (Postgres, Redis, Kafka, a mail
//! catcher, ...) are not an API, so their ports do not count. A service that Compose builds
//! from the repo is surer than one that only runs an image.

use super::address::{Address, base_name, key_words, re, strip_quotes};
use super::types::{Candidate, Detector, PlaceFile};
use super::yaml::flatten;
use regex::Regex;
use std::sync::LazyLock;

pub const KIND: &str = "port in Compose";

static FILE: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^(?:docker-)?compose(?:\.[A-Za-z0-9_-]+)?\.ya?ml$"));
static SERVICE: LazyLock<Regex> = LazyLock::new(|| re(r"^services\.([^.]+)(?:\.(.+))?$"));
static DEFAULT: LazyLock<Regex> = LazyLock::new(|| re(r"\$\{[A-Za-z0-9_]+:?-([^}]*)\}"));
static PROTOCOL: LazyLock<Regex> = LazyLock::new(|| re(r"/[A-Za-z0-9_]+$"));
static UDP: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)/udp$"));
static IPV6_HEAD: LazyLock<Regex> = LazyLock::new(|| re(r"^\[[^\]]*\]:"));
static HOST_PORT: LazyLock<Regex> = LazyLock::new(|| re(r"^([0-9]{1,5})(?:-[0-9]{1,5})?$"));
static IMAGE_TAG: LazyLock<Regex> = LazyLock::new(|| re(r":[^/]*$"));

/// Words of an image or a service name that is a data store or a tool.
const TOOLS: &[&str] = &[
    "postgres", "postgresql", "postgis", "mysql", "mariadb", "mongo", "mongodb", "redis", "valkey", "memcached",
    "rabbitmq", "kafka", "zookeeper", "elasticsearch", "opensearch", "kibana", "minio", "localstack", "mailhog",
    "mailpit", "smtp", "jaeger", "zipkin", "prometheus", "grafana", "adminer", "pgadmin", "pgadmin4", "nats", "etcd",
    "consul", "vault", "keycloak", "cassandra", "clickhouse", "influxdb", "neo4j", "dynamodb", "azurite", "mssql",
    "sqlserver", "oracle", "db", "database", "cache", "queue",
];

/// Ports of data stores, brokers and debuggers.
const TOOL_PORTS: &[u16] =
    &[5432, 3306, 6379, 27017, 11211, 5672, 9092, 2181, 1433, 1521, 9042, 4222, 2379, 8500, 9200, 9229, 5005];

pub fn is_compose(path: &str) -> bool {
    FILE.is_match(base_name(path))
}

struct Service {
    name: String,
    image: String,
    build: bool,
    ports: Vec<(String, usize)>,
}

/// "8080" from "${API_PORT:-8080}", the text itself otherwise.
fn with_default(text: &str) -> String {
    DEFAULT.replace_all(text, "$1").into_owned()
}

/// The host port of a port entry: 8080 from "8080:80", "127.0.0.1:8080:80/tcp" or
/// "8000-8010:8000-8010".
pub fn host_port(entry: &str) -> Option<u16> {
    let text = with_default(&strip_quotes(entry.trim()));
    if UDP.is_match(&text) {
        return None;
    }
    let plain = PROTOCOL.replace(&text, "");
    let plain = IPV6_HEAD.replace(&plain, "");
    let parts: Vec<&str> = plain.split(':').collect();
    if parts.len() < 2 {
        return None;
    }
    let host = if parts.len() >= 3 { parts[parts.len() - 2] } else { parts[0] };
    let m = HOST_PORT.captures(host)?;
    let port: u32 = m[1].parse().ok()?;
    u16::try_from(port).ok().filter(|p| *p >= 1)
}

fn services_of(text: &str) -> Vec<Service> {
    let mut out: Vec<Service> = Vec::new();
    for e in flatten(text) {
        let Some(m) = SERVICE.captures(&e.key) else { continue };
        let name = m[1].to_owned();
        let at = match out.iter().position(|s| s.name == name) {
            Some(i) => i,
            None => {
                out.push(Service { name, image: String::new(), build: false, ports: Vec::new() });
                out.len() - 1
            }
        };
        let s = &mut out[at];
        let rest = m.get(2).map_or("", |g| g.as_str());
        if rest == "image" {
            s.image = e.value;
        } else if rest == "build" || rest.starts_with("build.") {
            s.build = true;
        } else if rest == "ports.-" {
            s.ports.push((e.value, e.line));
        } else if rest == "ports.published" {
            s.ports.push((format!("{}:0", e.value), e.line));
        }
    }
    out
}

fn find(file: &PlaceFile) -> Vec<Candidate> {
    let mut out = Vec::new();
    for s in services_of(&file.text) {
        // The image without its tag: "postgres" from "postgres:16".
        let image = IMAGE_TAG.replace(&s.image, "");
        let words: Vec<String> = key_words(&s.name).into_iter().chain(key_words(&image)).collect();
        if words.iter().any(|w| TOOLS.contains(&w.as_str())) {
            continue;
        }
        for (text, line) in &s.ports {
            let Some(port) = host_port(text) else { continue };
            if TOOL_PORTS.contains(&port) {
                continue;
            }
            let address = Address { origin: format!("http://localhost:{port}"), base_path: None };
            out.push(Candidate::new("local", address, file, *line, KIND, if s.build { 2 } else { 1 }));
        }
    }
    out
}

pub const DETECTOR: Detector = Detector { wants: is_compose, find };
