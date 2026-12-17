//! The model of a deployment: the names, images, secrets and data stores that the Helm, Kustomize and
//! Terraform files share (`plan/shared.ts` of Rumi).
//!
//! No value of a secret is ever here. Secrets are names only.

use super::util::{format_rate, format_users, is_server_kind};
use crate::gauge::types::{DataPlan, DataStore, Engine, GaugeCode, LoadPlan, Part, PartKind, PartPlan};
use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;

/// Placeholders that the user changes.
pub const IMAGE_REGISTRY: &str = "registry.example.com";
pub const IMAGE_TAG: &str = "0.1.0";
pub const HOST_DOMAIN: &str = "example.com";
/// The pods run as this user. The image must allow it.
pub const RUN_AS_USER: u32 = 10001;

#[derive(Debug, Clone)]
pub struct ServerUnit {
    pub part: Part,
    pub plan: PartPlan,
    /// A DNS-safe id: "api".
    pub id: String,
    /// The name of its Kubernetes objects: "shop-api".
    pub name: String,
    /// The image with no tag: "registry.example.com/shop-api".
    pub image: String,
    pub port: Option<u32>,
    pub health: Option<String>,
    /// Names of the plain environment variables, sorted.
    pub env: Vec<String>,
    /// Names of the secret environment variables, sorted.
    pub secret_env: Vec<String>,
    /// The host of an API on the ingress: "api.example.com".
    pub host: Option<String>,
}

#[derive(Debug, Clone)]
pub struct StaticUnit {
    pub part: Part,
    pub id: String,
    pub host: String,
}

#[derive(Debug, Clone)]
pub struct StoreUnit {
    pub store: DataStore,
    pub plan: DataPlan,
    /// The key of the store in values.yaml: "postgres", "redis", "postgres-2".
    pub key: String,
    /// The environment variable that holds its address: "DATABASE_URL".
    pub env_name: String,
}

#[derive(Debug, Clone)]
pub struct DeployModel {
    pub app: String,
    /// The Secret that holds all secret values: "shop-secrets".
    pub secret_name: String,
    /// The Secret with the TLS certificate of the ingress: "shop-tls".
    pub tls_secret: String,
    /// "Gauge: 200,000 users · 1,330 requests a second".
    pub header: String,
    pub servers: Vec<ServerUnit>,
    pub statics: Vec<StaticUnit>,
    pub stores: Vec<StoreUnit>,
    /// All secret names, sorted.
    pub secrets: Vec<String>,
}

/// The name of an engine as the JSON of Gauge writes it: "postgres", "redis".
pub fn engine_key(engine: Engine) -> &'static str {
    match engine {
        Engine::Postgres => "postgres",
        Engine::Mysql => "mysql",
        Engine::Sqlite => "sqlite",
        Engine::Mongodb => "mongodb",
        Engine::Redis => "redis",
        Engine::Dynamodb => "dynamodb",
        Engine::Elasticsearch => "elasticsearch",
        Engine::Kafka => "kafka",
        Engine::Rabbitmq => "rabbitmq",
        Engine::Other => "other",
    }
}

/// A name for Kubernetes and Helm: lowercase a-z, 0-9 and "-", at most 40 characters.
pub fn app_name(raw: Option<&str>) -> String {
    dns_label(raw.unwrap_or(""), "app", 40)
}

/// A DNS-1123 label that starts with a letter.
pub fn dns_label(raw: &str, fallback: &str, max: usize) -> String {
    // Runs of other characters, and runs of "-", become one "-".
    let mut label = String::new();
    for c in raw.to_lowercase().chars() {
        let ok = c.is_ascii_lowercase() || c.is_ascii_digit();
        if ok {
            label.push(c);
        } else if !label.ends_with('-') {
            label.push('-');
        }
    }
    let mut label = label.trim_matches('-').to_owned();
    if !label.is_empty() && !label.starts_with(|c: char| c.is_ascii_lowercase()) {
        label = format!("{fallback}-{label}");
    }
    let cut: String = label.chars().take(max).collect();
    let label = cut.trim_end_matches('-').to_owned();
    if label.is_empty() { fallback.to_owned() } else { label }
}

/// Names that hold an address with a password: "DATABASE_URL", "REDIS_URL".
static ADDRESS: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?:^|_)(?:DATABASE|DB|POSTGRES|PG|MYSQL|REDIS|MONGO|AMQP|CACHE|QUEUE|BROKER)[A-Za-z0-9_]*_(?:URL|URI|DSN)$").expect("a fixed pattern")
});
/// Names that look like a secret.
static SECRET_WORD: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"PASSWORD|PASSWD|SECRET|TOKEN|PRIVATE|CREDENTIAL|API_?KEY|(?:^|_)KEY$").expect("a fixed pattern"));
static HEALTH_PATH: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/[A-Za-z0-9_./~%-]*$").expect("a fixed pattern"));
static ADDRESS_PART: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"URL|URI|DSN|HOST").expect("a fixed pattern"));
static REDIS_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|_)(?:REDIS|CACHE|QUEUE)").expect("a fixed pattern"));
static SQL_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|_)(?:DATABASE|POSTGRES|PG|MYSQL|DB)").expect("a fixed pattern"));

/// True when a variable must come from a Secret.
pub fn is_secret_name(name: &str, part: &Part) -> bool {
    let upper = name.to_uppercase();
    part.secrets.iter().any(|s| s == name) || ADDRESS.is_match(&upper) || SECRET_WORD.is_match(&upper)
}

pub fn deploy_model(code: &GaugeCode, plan: &LoadPlan, name: Option<&str>) -> DeployModel {
    let app = app_name(name);
    let mut used: BTreeSet<String> = BTreeSet::new();
    let mut unique_id = |raw: &str| -> String {
        let base = dns_label(raw, "part", 20);
        let mut id = base.clone();
        let mut n = 2;
        while used.contains(&id) {
            id = format!("{base}-{n}");
            n += 1;
        }
        used.insert(id.clone());
        id
    };

    let mut servers: Vec<ServerUnit> = Vec::new();
    let mut statics: Vec<StaticUnit> = Vec::new();
    for part in &code.parts {
        let part_plan = plan.parts.iter().find(|p| p.part_id == part.id);
        match part_plan {
            Some(part_plan) if is_server_kind(part.kind) && part_plan.replicas > 0 => {
                let id = unique_id(&part.id);
                let mut names: Vec<String> = Vec::new();
                for n in part.env.iter().chain(part.secrets.iter()) {
                    if !names.contains(n) {
                        names.push(n.clone());
                    }
                }
                let mut secret_env: Vec<String> = names.iter().filter(|n| is_secret_name(n, part)).cloned().collect();
                secret_env.sort();
                let mut env: Vec<String> = names.iter().filter(|n| !secret_env.contains(n)).cloned().collect();
                env.sort();
                let port = valid_port(part.port);
                servers.push(ServerUnit {
                    part: part.clone(),
                    plan: part_plan.clone(),
                    name: format!("{app}-{id}"),
                    image: format!("{IMAGE_REGISTRY}/{app}-{id}"),
                    port,
                    health: valid_path(part.health.as_deref()),
                    env,
                    secret_env,
                    host: (part.kind == PartKind::Api && port.is_some()).then(|| format!("{id}.{HOST_DOMAIN}")),
                    id,
                });
            }
            _ if part.kind == PartKind::Web => {
                let id = unique_id(&part.id);
                statics.push(StaticUnit { part: part.clone(), host: format!("{id}.{HOST_DOMAIN}"), id });
            }
            _ => {}
        }
    }

    let mut keys: BTreeSet<String> = BTreeSet::new();
    let mut stores: Vec<StoreUnit> = Vec::new();
    for (index, store) in code.data.iter().enumerate() {
        let Some(data_plan) = plan.data.get(index) else { continue };
        let mut key = engine_key(store.engine).to_owned();
        let mut n = 2;
        while keys.contains(&key) {
            key = format!("{}-{n}", engine_key(store.engine));
            n += 1;
        }
        keys.insert(key.clone());
        stores.push(StoreUnit { store: store.clone(), plan: data_plan.clone(), key, env_name: store_env_name(store, index, code) });
    }

    let secrets: Vec<String> = servers.iter().flat_map(|s| s.secret_env.iter().cloned()).collect::<BTreeSet<_>>().into_iter().collect();
    DeployModel {
        secret_name: format!("{app}-secrets"),
        tls_secret: format!("{app}-tls"),
        header: format!("Gauge: {} users · {} requests a second", format_users(plan.inputs.users), format_rate(plan.peak_rps)),
        app,
        servers,
        statics,
        stores,
        secrets,
    }
}

/// The variable that holds the address of a store, from the parts that use it.
fn store_env_name(store: &DataStore, index: usize, code: &GaugeCode) -> String {
    let names: Vec<String> = code
        .parts
        .iter()
        .filter(|p| p.uses.contains(&index))
        .flat_map(|p| p.secrets.iter().chain(p.env.iter()))
        .map(|n| n.to_uppercase())
        .collect();
    let engine = store.engine;
    let other;
    let pattern: &Regex = match engine {
        Engine::Redis => &REDIS_NAME,
        Engine::Postgres | Engine::Mysql | Engine::Sqlite => &SQL_NAME,
        _ => {
            // The name of the engine is a plain word, so it is a valid pattern.
            other = Regex::new(&regex::escape(&engine_key(engine).to_uppercase())).ok();
            match &other {
                Some(re) => re,
                None => &SQL_NAME,
            }
        }
    };
    if let Some(found) = names.iter().find(|n| pattern.is_match(n) && ADDRESS_PART.is_match(n)) {
        return found.clone();
    }
    match engine {
        Engine::Redis => "REDIS_URL".into(),
        Engine::Postgres | Engine::Mysql => "DATABASE_URL".into(),
        _ => format!("{}_URL", engine_key(engine).to_uppercase()),
    }
}

fn valid_port(port: Option<u32>) -> Option<u32> {
    port.filter(|p| *p > 0 && *p < 65536)
}

fn valid_path(path: Option<&str>) -> Option<String> {
    path.filter(|p| HEALTH_PATH.is_match(p)).map(str::to_owned)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dns_names() {
        assert_eq!(app_name(Some("Shop")), "shop");
        assert_eq!(app_name(Some("  My Shop!! 2026 ")), "my-shop-2026");
        assert_eq!(app_name(None), "app");
        assert_eq!(app_name(Some("")), "app");
        assert_eq!(app_name(Some(&"x".repeat(80))), "x".repeat(40));
        assert_eq!(app_name(Some("2fast")), "app-2fast");
        assert_eq!(app_name(Some("---")), "app");
        assert_eq!(dns_label("api--x", "part", 20), "api-x");
        assert_eq!(dns_label(&format!("{}-", "a".repeat(19)), "part", 20), "a".repeat(19));
    }

    #[test]
    fn secret_names() {
        let part = Part {
            id: "api".into(),
            kind: PartKind::Api,
            name: "api".into(),
            runtime: "Node 22".into(),
            dir: String::new(),
            entry: None,
            port: Some(8080),
            dockerfile: None,
            env: vec![],
            secrets: vec!["MY_NAME".into()],
            uses: vec![],
            health: None,
        };
        for yes in ["DATABASE_URL", "REDIS_URL", "STRIPE_KEY", "JWT_SECRET", "API_KEY", "APIKEY", "db_password", "MY_NAME", "AMQP_BROKER_URI"] {
            assert!(is_secret_name(yes, &part), "{yes}");
        }
        for no in ["PORT", "LOG_LEVEL", "SMTP_HOST", "PUBLIC_API_URL", "KEYBOARD"] {
            assert!(!is_secret_name(no, &part), "{no}");
        }
    }
}
