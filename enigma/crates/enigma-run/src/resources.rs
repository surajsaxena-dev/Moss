//! The resources that a project needs in the cloud: its buckets, queues, topics, tables, secrets
//! and more, with their names when the files tell them. Moss reads, from the most certain to the
//! least:
//!
//! 1. Infrastructure as code: Terraform (`*.tf`), CloudFormation and SAM templates, `serverless.yml`
//!    and the constructs of the AWS CDK.
//! 2. The calls of a cloud SDK with a literal name (`Bucket: "uploads"`, `.tableName("orders")`), in
//!    the files that import that SDK.
//! 3. Settings: `.env` files (not `.env.local`, which Moss writes), Spring `application.*` and the
//!    `environment` of compose files (`ORDERS_QUEUE_URL=…`, `S3_BUCKET=uploads`).
//! 4. The settings that the code reads (`process.env.ORDERS_TABLE`, `os.getenv("Q", "jobs")`): the
//!    default, else a name made from the setting ("orders").
//! 5. A service that the code uses with no name found: one entry with no name.
//!
//! The files of a repo are not trusted: a name is kept only when it has the characters that its
//! cloud allows, so it can go into a request or a shell script as it is.
//!
//! The same table of requests (`call_of`) makes the resources from the engine (`make_all`) and from
//! the script that Moss proposes (`init_script`), so the two never differ.

use crate::emulators::{EMULATORS, Emulator};
use crate::files::Proposed;
use crate::sdks::{self, Eco, Evidence, ProviderUse};
use crate::stack;
use crate::tree::Tree;
use enigma_core::{EngineError, Result};
use regex::{Captures, Regex};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::btree_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

macro_rules! rx {
    ($p:expr) => {{
        static CELL: OnceLock<Regex> = OnceLock::new();
        CELL.get_or_init(|| Regex::new($p).expect("a fixed pattern"))
    }};
}

/// The project of the local Google Cloud, when `.env.local` names none.
pub const DEFAULT_PROJECT: &str = "moss-local";
/// The account and the region of the local AWS (its queue URLs and ARNs use them).
const AWS_ACCOUNT: &str = "000000000000";
const AWS_REGION: &str = "us-east-1";
/// At most this many resources: a repo that names more is shown its first ones.
const MAX_RESOURCES: usize = 200;

// ---- What a resource is -----------------------------------------------------------------------

/// How certain Moss is.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Certainty {
    /// Made from a sign: a service in use, or the name of a setting.
    Guess,
    /// A value of a setting, a default in the code, a name with a variable in it.
    Likely,
    /// A literal name in infrastructure code or in a call of an SDK.
    Sure,
}

/// An attribute of the key of a table: its name and its type ("S", "N" or "B").
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct Key {
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Resource {
    pub provider: &'static str,
    /// The service, named as `cloud.detect` names it: "S3", "Pub/Sub".
    pub service: &'static str,
    /// "bucket", "queue", "topic", "subscription", "table", "secret", "parameter", "stream",
    /// "event bus", "function", "container", "database", "event hub".
    pub kind: &'static str,
    pub name: Option<String>,
    /// Where it comes from: "terraform", "cloudformation", "serverless", "cdk", "call" (an SDK call),
    /// "settings", "env" (a setting that the code reads) or "sdk" (a service in use).
    pub from: &'static str,
    pub file: String,
    /// 1-based; 0 when the place in the file is not known.
    pub line: u32,
    pub sure: Certainty,
    /// How many places name it.
    pub places: u32,
    /// The setting that holds it, when one does ("ORDERS_QUEUE_URL").
    pub env: Option<String>,
    /// The key of a table (DynamoDB), when the files tell it.
    pub hash: Option<Key>,
    pub range: Option<Key>,
    /// The topic of a subscription (Pub/Sub).
    pub topic: Option<String>,
    /// True when Moss can make it in the local cloud.
    pub make: bool,
}

/// How a name is checked before Moss makes the resource: the rules of each cloud.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rule {
    S3,
    Sqs,
    Sns,
    Dynamo,
    AwsSecret,
    Ssm,
    Kinesis,
    Bus,
    Gcs,
    PubSub,
    GcpSecret,
    /// A blob container or a queue of Azure Storage.
    AzName,
    AzTable,
    ServiceBus,
    /// Moss does not make it (a function needs its code; a vault, its keys).
    Never,
}

pub struct Kind {
    pub provider: &'static str,
    pub service: &'static str,
    pub kind: &'static str,
    /// The word of a setting that names one ("bucket"); "" when no setting does.
    word: &'static str,
    rule: Rule,
}

const fn k(provider: &'static str, service: &'static str, kind: &'static str, word: &'static str, rule: Rule) -> Kind {
    Kind { provider, service, kind, word, rule }
}

/// Every kind of resource, in the order that they are shown (a topic before its subscriptions).
const KINDS: &[Kind] = &[
    k("aws", "S3", "bucket", "bucket", Rule::S3),
    k("aws", "SQS", "queue", "queue", Rule::Sqs),
    k("aws", "SNS", "topic", "topic", Rule::Sns),
    k("aws", "DynamoDB", "table", "table", Rule::Dynamo),
    k("aws", "Secrets Manager", "secret", "secret", Rule::AwsSecret),
    k("aws", "SSM", "parameter", "parameter", Rule::Ssm),
    k("aws", "Kinesis", "stream", "stream", Rule::Kinesis),
    k("aws", "EventBridge", "event bus", "event bus", Rule::Bus),
    k("aws", "Lambda", "function", "", Rule::Never),
    k("azure", "Blob Storage", "container", "container", Rule::AzName),
    k("azure", "Queue Storage", "queue", "queue", Rule::AzName),
    k("azure", "Table Storage", "table", "table", Rule::AzTable),
    k("azure", "Service Bus", "queue", "queue", Rule::ServiceBus),
    k("azure", "Service Bus", "topic", "topic", Rule::ServiceBus),
    k("azure", "Event Hubs", "event hub", "", Rule::Never),
    k("azure", "Cosmos DB", "database", "", Rule::Never),
    k("azure", "Key Vault", "secret", "secret", Rule::Never),
    k("azure", "Functions", "function", "", Rule::Never),
    k("gcp", "Cloud Storage", "bucket", "bucket", Rule::Gcs),
    k("gcp", "Pub/Sub", "topic", "topic", Rule::PubSub),
    k("gcp", "Pub/Sub", "subscription", "subscription", Rule::PubSub),
    k("gcp", "Secret Manager", "secret", "secret", Rule::GcpSecret),
    k("oci", "Object Storage", "bucket", "bucket", Rule::Never),
    k("oci", "Queue", "queue", "queue", Rule::Never),
    k("oci", "Streaming", "stream", "stream", Rule::Never),
    k("oci", "Vault", "secret", "secret", Rule::Never),
    k("oci", "Functions", "function", "", Rule::Never),
];

fn kind_of(provider: &str, service: &str, kind: &str) -> Option<&'static Kind> {
    KINDS.iter().find(|k| k.provider == provider && k.service == service && k.kind == kind)
}

/// The first kind of a service: what a service in use with no name found needs.
fn first_kind(provider: &str, service: &str) -> Option<&'static Kind> {
    KINDS.iter().find(|k| k.provider == provider && k.service == service)
}

fn kind_index(r: &Resource) -> usize {
    KINDS.iter().position(|k| k.provider == r.provider && k.service == r.service && k.kind == r.kind).unwrap_or(usize::MAX)
}

impl Resource {
    fn new(k: &'static Kind, name: Option<String>, from: &'static str, file: &str, line: u32, sure: Certainty) -> Self {
        Resource {
            provider: k.provider,
            service: k.service,
            kind: k.kind,
            name,
            from,
            file: file.to_owned(),
            line,
            sure,
            places: 1,
            env: None,
            hash: None,
            range: None,
            topic: None,
            make: false,
        }
    }

    fn rule(&self) -> Rule {
        kind_of(self.provider, self.service, self.kind).map_or(Rule::Never, |k| k.rule)
    }
}

/// A name that Moss shows: the characters that the clouds allow in a name, and nothing that a shell
/// or a URL reads in a special way.
fn shown(name: &str) -> bool {
    rx!(r"^[A-Za-z0-9/][A-Za-z0-9._~+=@/-]{0,254}$").is_match(name)
}

/// True when the cloud accepts this name for this kind of resource.
fn rule_ok(rule: Rule, name: &str) -> bool {
    match rule {
        Rule::Never => false,
        Rule::S3 => rx!(r"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$").is_match(name) && !name.contains(".."),
        Rule::Sqs => rx!(r"^[A-Za-z0-9_-]{1,75}(\.fifo)?$").is_match(name),
        Rule::Sns => rx!(r"^[A-Za-z0-9_-]{1,251}(\.fifo)?$").is_match(name),
        Rule::Dynamo => rx!(r"^[A-Za-z0-9_.-]{3,255}$").is_match(name),
        Rule::AwsSecret => rx!(r"^[A-Za-z0-9/_+=.@-]{1,512}$").is_match(name),
        Rule::Ssm => name.len() <= 1011 && rx!(r"^/?[A-Za-z0-9_.-]+(/[A-Za-z0-9_.-]+)*$").is_match(name),
        Rule::Kinesis => rx!(r"^[A-Za-z0-9_.-]{1,128}$").is_match(name),
        Rule::Bus => name != "default" && rx!(r"^[A-Za-z0-9._-]{1,256}$").is_match(name),
        Rule::Gcs => rx!(r"^[a-z0-9][a-z0-9_.-]{1,61}[a-z0-9]$").is_match(name) && !name.starts_with("goog"),
        Rule::PubSub => rx!(r"^[A-Za-z][A-Za-z0-9._~+-]{2,254}$").is_match(name) && !name.starts_with("goog"),
        Rule::GcpSecret => rx!(r"^[A-Za-z0-9_-]{1,255}$").is_match(name),
        Rule::AzName => rx!(r"^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$").is_match(name) && !name.contains("--"),
        Rule::AzTable => rx!(r"^[A-Za-z][A-Za-z0-9]{2,62}$").is_match(name),
        Rule::ServiceBus => rx!(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,258}$").is_match(name),
    }
}

fn makeable(r: &Resource) -> bool {
    let Some(name) = r.name.as_deref() else { return false };
    if !rule_ok(r.rule(), name) {
        return false;
    }
    // A subscription needs its topic.
    r.kind != "subscription" || r.topic.as_deref().is_some_and(|t| rule_ok(Rule::PubSub, t))
}

/// A name made from a label of the code (a construct id, a logical id): the rules of buckets and
/// containers allow no capitals and no "_".
fn from_label(label: &str, kind: &Kind) -> String {
    match kind.rule {
        Rule::S3 | Rule::Gcs | Rule::AzName => kebab(label),
        Rule::AzTable => label.chars().filter(char::is_ascii_alphanumeric).collect(),
        _ => label.to_owned(),
    }
}

/// "UploadsBucket" and "uploads_bucket" read "uploads-bucket".
fn kebab(label: &str) -> String {
    words(label).iter().map(|w| w.to_ascii_lowercase()).collect::<Vec<_>>().join("-")
}

/// The words of a name: split at what is not a letter or a digit, and between a lower case
/// letter (or a digit) and a capital. "ordersQueue_URL" reads ["orders", "Queue", "URL"].
fn words(text: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut prev_lower = false;
    for c in text.chars() {
        if !c.is_ascii_alphanumeric() {
            if !cur.is_empty() {
                out.push(std::mem::take(&mut cur));
            }
            prev_lower = false;
            continue;
        }
        if c.is_ascii_uppercase() && prev_lower && !cur.is_empty() {
            out.push(std::mem::take(&mut cur));
        }
        prev_lower = c.is_ascii_lowercase() || c.is_ascii_digit();
        cur.push(c);
    }
    if !cur.is_empty() {
        out.push(cur);
    }
    out
}

// ---- Values: a name, an ARN, a URL -------------------------------------------------------------

/// What a value names: the name, and its kind when the value tells it (an ARN, a queue URL,
/// `gs://`). None for a value that names nothing (another URL, a number, "true").
fn read_value(raw: &str) -> Option<(String, Option<&'static Kind>)> {
    let v = raw.trim().trim_matches(|c| c == '"' || c == '\'');
    if v.is_empty() || v.len() > 400 {
        return None;
    }
    if let Some(rest) = v.strip_prefix("arn:aws:") {
        return arn(rest);
    }
    let bucket = |rest: &str, provider: &str, service: &str| {
        let name = rest.split('/').next().unwrap_or("");
        (!name.is_empty()).then(|| (name.to_owned(), first_kind(provider, service)))
    };
    if let Some(rest) = v.strip_prefix("s3://") {
        return bucket(rest, "aws", "S3");
    }
    if let Some(rest) = v.strip_prefix("gs://") {
        return bucket(rest, "gcp", "Cloud Storage");
    }
    if let Some(c) = rx!(r"^projects/[^/]+/(topics|subscriptions|secrets)/([^/]+)").captures(v) {
        let kind = match &c[1] {
            "topics" => kind_of("gcp", "Pub/Sub", "topic"),
            "subscriptions" => kind_of("gcp", "Pub/Sub", "subscription"),
            _ => first_kind("gcp", "Secret Manager"),
        };
        return Some((c[2].to_owned(), kind));
    }
    if let Some(c) = rx!(r"^https?://[^/\s]+/\d{12}/([A-Za-z0-9_.-]+)/?$").captures(v) {
        return Some((c[1].to_owned(), first_kind("aws", "SQS")));
    }
    if let Some(c) = rx!(r"^https?://[a-z0-9-]+\.(blob|queue)\.core\.windows\.net/([a-z0-9-]+)").captures(v) {
        let service = if &c[1] == "blob" { "Blob Storage" } else { "Queue Storage" };
        return Some((c[2].to_owned(), first_kind("azure", service)));
    }
    if let Some(c) = rx!(r"^https?://([a-z0-9.-]+)\.s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com").captures(v) {
        return Some((c[1].to_owned(), first_kind("aws", "S3")));
    }
    if let Some(c) = rx!(r"^https?://s3[.-](?:[a-z0-9-]+\.)?amazonaws\.com/([a-z0-9.-]+)").captures(v) {
        return Some((c[1].to_owned(), first_kind("aws", "S3")));
    }
    if v.contains("://") || v.chars().any(char::is_whitespace) {
        return None;
    }
    if v.eq_ignore_ascii_case("true") || v.eq_ignore_ascii_case("false") || v.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((v.to_owned(), None))
}

/// The name in an ARN, after "arn:aws:": "sqs:us-east-1:123456789012:orders" names the queue "orders".
fn arn(rest: &str) -> Option<(String, Option<&'static Kind>)> {
    let mut parts = rest.splitn(4, ':');
    let (service, _region, _account, resource) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    let (svc, name) = match service {
        "s3" => ("S3", resource.split('/').next()?.to_owned()),
        "sqs" => ("SQS", resource.to_owned()),
        // A subscription of a topic has one part more.
        "sns" if !resource.contains(':') => ("SNS", resource.to_owned()),
        "dynamodb" => ("DynamoDB", resource.strip_prefix("table/")?.split('/').next()?.to_owned()),
        "secretsmanager" => {
            let n = resource.strip_prefix("secret:")?;
            // The ARN of a secret ends with "-" and six characters that AWS adds.
            let n = rx!(r"^(.+)-[A-Za-z0-9]{6}$").captures(n).map_or(n.to_owned(), |c| c[1].to_owned());
            ("Secrets Manager", n)
        }
        "ssm" => {
            let p = resource.strip_prefix("parameter/")?;
            ("SSM", if p.contains('/') { format!("/{p}") } else { p.to_owned() })
        }
        "kinesis" => ("Kinesis", resource.strip_prefix("stream/")?.to_owned()),
        "events" => ("EventBridge", resource.strip_prefix("event-bus/")?.to_owned()),
        "lambda" => ("Lambda", resource.strip_prefix("function:")?.split(':').next()?.to_owned()),
        _ => return None,
    };
    (!name.is_empty()).then(|| (name, first_kind("aws", svc)))
}

/// A value with Spring placeholders: `${X:default}` reads its default; a placeholder with no
/// default makes the value unknown.
fn unplaceholder(v: &str) -> Option<String> {
    if !v.contains("${") {
        return Some(v.to_owned());
    }
    let mut known = true;
    let out = rx!(r"\$\{[^:}]*(?::([^}]*))?\}").replace_all(v, |c: &Captures| match c.get(1) {
        Some(d) => d.as_str().to_owned(),
        None => {
            known = false;
            String::new()
        }
    });
    known.then(|| out.into_owned())
}

// ---- Settings: their names tell the kind -------------------------------------------------------

/// Words of a setting that hint at a provider and maybe a service: (word, provider, service).
const HINTS: &[(&str, &str, Option<&str>)] = &[
    ("S3", "aws", Some("S3")),
    ("SQS", "aws", Some("SQS")),
    ("SNS", "aws", Some("SNS")),
    ("DYNAMO", "aws", Some("DynamoDB")),
    ("DYNAMODB", "aws", Some("DynamoDB")),
    ("DDB", "aws", Some("DynamoDB")),
    ("KINESIS", "aws", Some("Kinesis")),
    ("SSM", "aws", Some("SSM")),
    ("EVENTBRIDGE", "aws", Some("EventBridge")),
    ("AWS", "aws", None),
    ("GCS", "gcp", Some("Cloud Storage")),
    ("PUBSUB", "gcp", Some("Pub/Sub")),
    ("GCP", "gcp", None),
    ("GOOGLE", "gcp", None),
    ("BLOB", "azure", Some("Blob Storage")),
    ("SERVICEBUS", "azure", Some("Service Bus")),
    ("COSMOS", "azure", Some("Cosmos DB")),
    ("KEYVAULT", "azure", Some("Key Vault")),
    ("AZURE", "azure", None),
    ("OCI", "oci", None),
    ("ORACLE", "oci", None),
];

/// Words of a setting that name something other than a cloud resource: a broker, a database, a
/// container image, or a property of a resource (its region, its size, a key in a bucket).
const NOT_A_NAME: &[&str] = &[
    "KAFKA", "RABBIT", "RABBITMQ", "AMQP", "MQTT", "NATS", "REDIS", "CELERY", "SIDEKIQ", "BULL", "BULLMQ", "RESQUE", "JMS",
    "ACTIVEMQ", "PULSAR", "SQL", "POSTGRES", "POSTGRESQL", "PG", "MYSQL", "MONGO", "MONGODB", "SQLITE", "ELASTIC", "DOCKER",
    "REGISTRY", "K8S", "KUBE", "BIGQUERY", "PORT", "HOST", "ENDPOINT", "REGION", "TIMEOUT", "SIZE", "COUNT", "MAX",
    "MIN", "DELAY", "RETRY", "RETRIES", "TTL", "INTERVAL", "ENABLED", "ENABLE", "BATCH", "VISIBILITY", "POLL", "WAIT",
    "CONCURRENCY", "PREFIX", "KEY", "FOLDER", "DIR", "FILE", "LIMIT", "THREADS", "WORKERS", "PARTITIONS", "SHARDS",
    "RETENTION", "TYPE", "MODE", "CLASS", "ACL", "POLICY", "EXPIRY", "EXPIRATION", "CAPACITY", "CLIENT", "JWT", "ACCESS",
    "SESSION", "COOKIE", "OAUTH", "SIGNING", "ENCRYPTION", "WEBHOOK", "PASSWORD", "TOKEN", "USER", "USERNAME",
];

/// Words that only say what a setting is, and not which one: left out of a name made from a setting.
const QUALIFIERS: &[&str] = &[
    "BUCKET", "BUCKETS", "QUEUE", "QUEUES", "TOPIC", "TOPICS", "SUBSCRIPTION", "SUBSCRIPTIONS", "TABLE", "TABLES", "SECRET",
    "SECRETS", "PARAMETER", "PARAMETERS", "PARAM", "PARAMS", "STREAM", "STREAMS", "EVENT", "BUS", "EVENTBUS", "CONTAINER",
    "NAME", "URL", "URI", "ARN", "ID", "PATH", "PUB", "SUB", "SERVICE", "STORAGE", "KEYVAULT", "VAULT",
];

fn upper_words(key: &str) -> Vec<String> {
    words(key).into_iter().map(|w| w.to_ascii_uppercase()).collect()
}

/// The words of a setting with the pairs joined too, so "SERVICE_BUS" reads "SERVICEBUS" as well.
fn with_pairs(t: &[String]) -> Vec<String> {
    let mut out = t.to_vec();
    out.extend(t.windows(2).map(|w| format!("{}{}", w[0], w[1])));
    out
}

fn skipped(t: &[String]) -> bool {
    let has = |w: &str| t.iter().any(|x| x == w);
    t.iter().any(|x| NOT_A_NAME.contains(&x.as_str())) || ((has("DB") || has("DATABASE")) && !has("DYNAMO") && !has("DYNAMODB"))
}

/// The kind word of a setting: "ORDERS_QUEUE_URL" names a queue.
fn word_of(t: &[String]) -> Option<&'static str> {
    let has = |w: &str| t.iter().any(|x| x == w);
    let named = has("NAME") || has("ID") || has("ARN");
    if has("EVENTBUS") || (has("EVENT") && has("BUS")) {
        Some("event bus")
    } else if has("SUBSCRIPTION") || has("SUBSCRIPTIONS") {
        Some("subscription")
    } else if has("TOPIC") || has("TOPICS") {
        Some("topic")
    } else if has("QUEUE") || has("QUEUES") {
        Some("queue")
    } else if has("BUCKET") || has("BUCKETS") {
        Some("bucket")
    } else if has("CONTAINER") && !has("IMAGE") {
        // CONTAINER_IMAGE is the image of a container, not a container of blobs.
        Some("container")
    } else if has("TABLE") || has("TABLES") {
        Some("table")
    } else if (has("SECRET") || has("SECRETS")) && named {
        Some("secret")
    } else if (has("PARAMETER") || has("PARAM") || has("SSM")) && (named || has("PATH")) {
        Some("parameter")
    } else if has("STREAM") || has("STREAMS") {
        Some("stream")
    } else {
        None
    }
}

/// The provider and the service that the words of a setting hint at.
fn hints(t: &[String]) -> (Option<&'static str>, Option<&'static str>) {
    let all = with_pairs(t);
    let mut provider = None;
    for (word, p, s) in HINTS {
        if all.iter().any(|x| x == word) {
            if s.is_some() {
                return (Some(*p), *s);
            }
            provider = provider.or(Some(*p));
        }
    }
    (provider, None)
}

fn uses_service(clouds: &[ProviderUse], k: &Kind) -> bool {
    clouds.iter().any(|c| c.provider == k.provider && c.services.iter().any(|s| s.name == k.service))
}

/// The kind of resource that a setting names, from its word and its hints, or from what the code
/// uses: with no hint, the kind must be the only one of that word among the services in use.
fn resolve(word: &str, provider: Option<&str>, service: Option<&str>, clouds: &[ProviderUse]) -> Option<&'static Kind> {
    let cands: Vec<&'static Kind> = KINDS.iter().filter(|k| k.word == word).collect();
    if let Some(s) = service {
        return cands.into_iter().find(|k| k.service == s);
    }
    if let Some(p) = provider {
        let of: Vec<&'static Kind> = cands.into_iter().filter(|k| k.provider == p).collect();
        return of.iter().copied().find(|k| uses_service(clouds, k)).or_else(|| of.first().copied());
    }
    let used: Vec<&'static Kind> = cands.iter().copied().filter(|k| uses_service(clouds, k)).collect();
    match used.as_slice() {
        [one] => Some(*one),
        [] => {
            let of_provider: Vec<&'static Kind> = cands.into_iter().filter(|k| clouds.iter().any(|c| c.provider == k.provider)).collect();
            match of_provider.as_slice() {
                [one] => Some(*one),
                _ => None,
            }
        }
        _ => None,
    }
}

fn is_env_key(key: &str) -> bool {
    rx!(r"^[A-Z_][A-Z0-9_]{0,127}$").is_match(key)
}

/// A name made from the words of a setting: "ORDERS_QUEUE_URL" gives "orders". A setting with no
/// word of its own ("BUCKET_NAME") gives "local-bucket".
fn derived_name(t: &[String], k: &Kind) -> String {
    let rest: Vec<String> = t
        .iter()
        .filter(|w| !QUALIFIERS.contains(&w.as_str()) && !HINTS.iter().any(|(h, _, _)| *h == w.as_str()))
        .map(|w| w.to_ascii_lowercase())
        .collect();
    let base = if rest.is_empty() { vec!["local".to_owned(), k.kind.replace(' ', "-")] } else { rest };
    if k.rule == Rule::AzTable { base.concat().chars().filter(char::is_ascii_alphanumeric).collect() } else { base.join("-") }
}

// ---- What the walk gathers ---------------------------------------------------------------------

/// A setting with a value: `S3_BUCKET=uploads` in a `.env` file.
struct Setting {
    key: String,
    value: String,
    file: String,
    line: u32,
    /// A kind that the place tells (a `!Ref` to a table in serverless.yml).
    kind: Option<&'static Kind>,
    /// True for a setting of the environment (`.env`, compose, serverless.yml), which `.env.local`
    /// can set; false for a property file or a constant of the code.
    env: bool,
}

/// A setting that the code reads, with its default when it has one.
struct CodeRef {
    key: String,
    default: Option<String>,
    file: String,
    line: u32,
}

/// The line of each byte of a text, found by a binary search over the starts of its lines.
struct Lines(Vec<usize>);

impl Lines {
    fn new(text: &str) -> Self {
        Lines(std::iter::once(0).chain(text.match_indices('\n').map(|(i, _)| i + 1)).collect())
    }

    fn at(&self, pos: usize) -> u32 {
        self.0.partition_point(|&s| s <= pos) as u32
    }
}

/// The line of the first place where `needle` is, or 0.
fn line_of(text: &str, needle: &str) -> u32 {
    text.find(needle).map_or(0, |i| Lines::new(&text[..i]).0.len() as u32)
}

/// The files that the walk reads for resources.
fn is_resource_file(name: &str) -> bool {
    name.ends_with(".tf")
        || is_env_name(name)
        || is_spring_name(name)
        || (stack::is_compose_name(name) && name != "compose.local.yml")
        || is_yaml(name)
        || is_template_json(name)
        || sdks::eco_of_file(name).is_some()
}

/// A test, or the data of tests: its names are often made up ("test-bucket"), so Moss leaves it out.
fn is_test_path(rel: &str) -> bool {
    let mut parts = rel.split('/').rev();
    let name = parts.next().unwrap_or("");
    let in_tests = parts.any(|d| matches!(d, "test" | "tests" | "__tests__" | "spec" | "specs" | "testdata" | "fixtures" | "__mocks__" | "e2e"));
    in_tests || rx!(r"(?:\.(?:test|spec)\.[a-z]+$|_test\.[a-z]+$|^test_.*\.py$|(?:Test|Tests|IT)\.(?:java|kt|scala|groovy)$)").is_match(name)
}

fn is_env_name(name: &str) -> bool {
    name == ".env" || (name.starts_with(".env.") && name != ".env.local")
}

fn is_spring_name(name: &str) -> bool {
    (name.starts_with("application") || name.starts_with("bootstrap")) && (name.ends_with(".properties") || is_yaml(name))
}

fn is_yaml(name: &str) -> bool {
    name.ends_with(".yml") || name.ends_with(".yaml")
}

fn is_template_json(name: &str) -> bool {
    let n = name.to_ascii_lowercase();
    n.ends_with(".json") && ["template", "cfn", "cloudformation", "stack", "sam"].iter().any(|w| n.contains(w))
}

struct Found<'a> {
    clouds: &'a [ProviderUse],
    out: Vec<Resource>,
    settings: Vec<Setting>,
    refs: Vec<CodeRef>,
}

/// The resources that a project needs, from its files and from the services that its code uses
/// (`clouds`, from `sdks::detect_clouds`). At most 4000 files, for at most 3 seconds.
pub fn predict(tree: &Tree, clouds: &[ProviderUse]) -> Vec<Resource> {
    let deadline = Instant::now() + Duration::from_secs(3);
    let mut found = Found { clouds, out: Vec::new(), settings: Vec::new(), refs: Vec::new() };
    let mut tf: Vec<(String, String)> = Vec::new();
    for rel in sdks::walk_files(tree, 4000, deadline, is_resource_file) {
        if Instant::now() > deadline {
            break;
        }
        if is_test_path(&rel) {
            continue;
        }
        let name = rel.rsplit('/').next().unwrap_or(&rel).to_owned();
        let Some(text) = tree.read_max(&rel, 512 * 1024) else { continue };
        if name.ends_with(".tf") {
            tf.push((rel, text));
        } else if is_env_name(&name) {
            env_file(&rel, &text, &mut found.settings);
        } else if is_spring_name(&name) && name.ends_with(".properties") {
            properties(&rel, &text, &mut found.settings);
        } else if is_spring_name(&name) {
            spring_yaml(&rel, &text, &mut found.settings);
        } else if stack::is_compose_name(&name) {
            compose_env(&rel, &text, &mut found.settings);
        } else if name.starts_with("serverless.") && is_yaml(&name) {
            serverless(&rel, &text, &mut found);
        } else if (is_yaml(&name) || is_template_json(&name)) && text.contains("AWS::") {
            cloudformation(&rel, &text, &mut found);
        } else if let Some(eco) = sdks::eco_of_file(&name) {
            code_file(&rel, &text, eco, &mut found);
        }
    }
    terraform(&tf, &mut found.out);
    apply_settings(&mut found);
    finish(found.out, clouds)
}

/// The resources of the settings, then of the settings that the code reads. A setting that has a
/// value somewhere is not made up from its name.
fn apply_settings(found: &mut Found) {
    let mut valued: HashSet<String> = HashSet::new();
    let settings = std::mem::take(&mut found.settings);
    for s in &settings {
        if let Some(r) = setting(&s.key, &s.value, s.kind, found.clouds) {
            valued.insert(s.key.clone());
            let from = if s.kind.is_some() { "serverless" } else { "settings" };
            let env = if s.env { r.env.clone() } else { None };
            found.out.push(Resource { from, file: s.file.clone(), line: s.line, env, ..r });
        }
    }
    let refs = std::mem::take(&mut found.refs);
    let mut seen: HashSet<(&str, &str)> = HashSet::new();
    for c in &refs {
        if !seen.insert((c.key.as_str(), c.file.as_str())) {
            continue;
        }
        let made = match c.default.as_deref().filter(|d| !d.is_empty()) {
            Some(d) => setting(&c.key, d, None, found.clouds).map(|r| Resource { sure: Certainty::Likely, ..r }),
            None if valued.contains(&c.key) => None,
            None => derived(&c.key, found.clouds),
        };
        if let Some(r) = made {
            found.out.push(Resource { from: "env", file: c.file.clone(), line: c.line, ..r });
        }
    }
}

/// The resource that a setting with a value names.
fn setting(key: &str, value: &str, hint: Option<&'static Kind>, clouds: &[ProviderUse]) -> Option<Resource> {
    let t = upper_words(key);
    if hint.is_none() && skipped(&t) {
        return None;
    }
    let (name, vkind) = read_value(&unplaceholder(value)?)?;
    let kind = match hint.or(vkind) {
        Some(k) => k,
        None => {
            let (p, s) = hints(&t);
            resolve(word_of(&t)?, p, s, clouds)?
        }
    };
    if !shown(&name) {
        return None;
    }
    let mut r = Resource::new(kind, Some(name), "settings", "", 0, Certainty::Likely);
    r.env = is_env_key(key).then(|| key.to_owned());
    Some(r)
}

/// The resource that a setting with no value names, with a name made from the setting.
fn derived(key: &str, clouds: &[ProviderUse]) -> Option<Resource> {
    let t = upper_words(key);
    if skipped(&t) {
        return None;
    }
    let (p, s) = hints(&t);
    let kind = resolve(word_of(&t)?, p, s, clouds)?;
    let name = derived_name(&t, kind);
    if !shown(&name) {
        return None;
    }
    let mut r = Resource::new(kind, Some(name), "env", "", 0, Certainty::Guess);
    r.env = is_env_key(key).then(|| key.to_owned());
    Some(r)
}

// ---- Settings files ----------------------------------------------------------------------------

fn env_file(file: &str, text: &str, out: &mut Vec<Setting>) {
    for (i, line) in text.lines().enumerate() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') {
            continue;
        }
        let t = t.strip_prefix("export ").unwrap_or(t);
        let Some((key, value)) = t.split_once('=') else { continue };
        let key = key.trim();
        if !is_env_key(key) {
            continue;
        }
        let value = value.trim();
        let value = match value.chars().next() {
            Some(q @ ('"' | '\'')) => value[1..].split(q).next().unwrap_or(""),
            _ => value.split(" #").next().unwrap_or("").trim(),
        };
        out.push(Setting { key: key.to_owned(), value: value.to_owned(), file: file.to_owned(), line: i as u32 + 1, kind: None, env: true });
    }
}

fn properties(file: &str, text: &str, out: &mut Vec<Setting>) {
    for (i, line) in text.lines().enumerate() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('#') || t.starts_with('!') {
            continue;
        }
        let Some(c) = rx!(r"^([A-Za-z0-9_.\-\[\]]+)\s*[=:]\s*(.*)$").captures(t) else { continue };
        out.push(Setting { key: c[1].to_owned(), value: c[2].trim().to_owned(), file: file.to_owned(), line: i as u32 + 1, kind: None, env: false });
    }
}

fn spring_yaml(file: &str, text: &str, out: &mut Vec<Setting>) {
    let mut flat = Vec::new();
    for doc in yaml_docs(text) {
        flatten("", &doc, &mut flat);
    }
    for (key, value) in flat {
        let last = key.rsplit('.').next().unwrap_or(&key).to_owned();
        out.push(Setting { line: line_of(text, &format!("{last}:")), key, value, file: file.to_owned(), kind: None, env: false });
    }
}

fn flatten(prefix: &str, v: &Value, out: &mut Vec<(String, String)>) {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                let key = if prefix.is_empty() { k.clone() } else { format!("{prefix}.{k}") };
                flatten(&key, x, out);
            }
        }
        Value::String(s) => out.push((prefix.to_owned(), s.clone())),
        Value::Number(n) => out.push((prefix.to_owned(), n.to_string())),
        _ => {}
    }
}

/// The `environment` of each service of a compose file, as a map or as a list of `KEY=value`.
fn compose_env(file: &str, text: &str, out: &mut Vec<Setting>) {
    let Some(doc) = yaml_doc(text) else { return };
    let Some(services) = doc.get("services").and_then(Value::as_object) else { return };
    for service in services.values() {
        for (key, value) in env_pairs(service.get("environment")) {
            out.push(Setting { line: line_of(text, &key), key, value, file: file.to_owned(), kind: None, env: true });
        }
    }
}

/// The pairs of an `environment` block: `{KEY: value}` or `["KEY=value"]`.
fn env_pairs(v: Option<&Value>) -> Vec<(String, String)> {
    match v {
        Some(Value::Object(m)) => m
            .iter()
            .filter_map(|(k, v)| match v {
                Value::String(s) => Some((k.clone(), s.clone())),
                Value::Number(n) => Some((k.clone(), n.to_string())),
                _ => None,
            })
            .collect(),
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|x| x.as_str()?.split_once('=').map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned())))
            .collect(),
        _ => Vec::new(),
    }
}

// ---- YAML, as JSON -----------------------------------------------------------------------------

fn yaml_doc(text: &str) -> Option<Value> {
    serde_yaml_ng::from_str::<serde_yaml_ng::Value>(text).ok().map(|v| yaml_json(&v))
}

/// Each document of a YAML file (`---` between them), as JSON.
fn yaml_docs(text: &str) -> Vec<Value> {
    use serde::Deserialize;
    serde_yaml_ng::Deserializer::from_str(text).filter_map(|d| serde_yaml_ng::Value::deserialize(d).ok()).map(|v| yaml_json(&v)).collect()
}

/// A YAML value as JSON. A tag of CloudFormation reads as its long form: `!Ref X` is
/// `{"Ref": "X"}`, `!Sub "…"` is `{"Fn::Sub": "…"}`.
fn yaml_json(v: &serde_yaml_ng::Value) -> Value {
    use serde_yaml_ng::Value as Y;
    match v {
        Y::Null => Value::Null,
        Y::Bool(b) => Value::Bool(*b),
        Y::Number(n) => n.as_i64().map(Value::from).or_else(|| n.as_f64().map(Value::from)).unwrap_or(Value::Null),
        Y::String(s) => Value::String(s.clone()),
        Y::Sequence(s) => Value::Array(s.iter().map(yaml_json).collect()),
        Y::Mapping(m) => Value::Object(
            m.iter()
                .filter_map(|(k, v)| {
                    let key = match k {
                        Y::String(s) => s.clone(),
                        Y::Number(n) => n.to_string(),
                        Y::Bool(b) => b.to_string(),
                        _ => return None,
                    };
                    Some((key, yaml_json(v)))
                })
                .collect(),
        ),
        Y::Tagged(t) => {
            let tag = t.tag.to_string();
            let tag = tag.trim_start_matches('!');
            let key = if tag == "Ref" { "Ref".to_owned() } else { format!("Fn::{tag}") };
            let mut m = Map::new();
            m.insert(key, yaml_json(&t.value));
            Value::Object(m)
        }
    }
}

fn is_true(v: &Value) -> bool {
    v.as_bool() == Some(true) || v.as_str().is_some_and(|s| s.eq_ignore_ascii_case("true"))
}

// ---- Terraform ---------------------------------------------------------------------------------

/// The resources of Terraform: (type, provider, service, kind, the attribute of the name).
const TF: &[(&str, &str, &str, &str, &str)] = &[
    ("aws_s3_bucket", "aws", "S3", "bucket", "bucket"),
    ("aws_sqs_queue", "aws", "SQS", "queue", "name"),
    ("aws_sns_topic", "aws", "SNS", "topic", "name"),
    ("aws_dynamodb_table", "aws", "DynamoDB", "table", "name"),
    ("aws_secretsmanager_secret", "aws", "Secrets Manager", "secret", "name"),
    ("aws_ssm_parameter", "aws", "SSM", "parameter", "name"),
    ("aws_kinesis_stream", "aws", "Kinesis", "stream", "name"),
    ("aws_cloudwatch_event_bus", "aws", "EventBridge", "event bus", "name"),
    ("aws_lambda_function", "aws", "Lambda", "function", "function_name"),
    ("google_storage_bucket", "gcp", "Cloud Storage", "bucket", "name"),
    ("google_pubsub_topic", "gcp", "Pub/Sub", "topic", "name"),
    ("google_pubsub_subscription", "gcp", "Pub/Sub", "subscription", "name"),
    ("google_secret_manager_secret", "gcp", "Secret Manager", "secret", "secret_id"),
    ("azurerm_storage_container", "azure", "Blob Storage", "container", "name"),
    ("azurerm_storage_queue", "azure", "Queue Storage", "queue", "name"),
    ("azurerm_storage_table", "azure", "Table Storage", "table", "name"),
    ("azurerm_servicebus_queue", "azure", "Service Bus", "queue", "name"),
    ("azurerm_servicebus_topic", "azure", "Service Bus", "topic", "name"),
    ("azurerm_eventhub", "azure", "Event Hubs", "event hub", "name"),
    ("azurerm_cosmosdb_sql_database", "azure", "Cosmos DB", "database", "name"),
    ("azurerm_key_vault_secret", "azure", "Key Vault", "secret", "name"),
    ("oci_objectstorage_bucket", "oci", "Object Storage", "bucket", "name"),
    ("oci_queue_queue", "oci", "Queue", "queue", "display_name"),
    ("oci_streaming_stream", "oci", "Streaming", "stream", "name"),
];

/// The modules of the Terraform registry that make one resource: (part of the source, provider,
/// service, kind, the attribute of the name).
const TF_MODULES: &[(&str, &str, &str, &str, &str)] = &[
    ("terraform-aws-modules/s3-bucket/", "aws", "S3", "bucket", "bucket"),
    ("terraform-aws-modules/sqs/", "aws", "SQS", "queue", "name"),
    ("terraform-aws-modules/sns/", "aws", "SNS", "topic", "name"),
    ("terraform-aws-modules/dynamodb-table/", "aws", "DynamoDB", "table", "name"),
    ("terraform-aws-modules/secrets-manager/", "aws", "Secrets Manager", "secret", "name"),
    ("terraform-aws-modules/lambda/", "aws", "Lambda", "function", "function_name"),
];

/// A block of Terraform: `resource "aws_s3_bucket" "uploads" { … }`.
struct TfBlock {
    what: String,
    labels: Vec<String>,
    line: u32,
    attrs: Vec<(String, String)>,
    /// The blocks inside it, with their attributes (`attribute { name = "id" }`).
    subs: Vec<(String, Vec<(String, String)>)>,
}

impl TfBlock {
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }
}

/// The part of a line before its comment (`#` or `//` outside a string).
fn before_comment(line: &str) -> &str {
    let (mut in_str, mut esc) = (false, false);
    let b = line.as_bytes();
    for (i, &c) in b.iter().enumerate() {
        if in_str {
            if esc {
                esc = false;
            } else if c == b'\\' {
                esc = true;
            } else if c == b'"' {
                in_str = false;
            }
            continue;
        }
        match c {
            b'"' => in_str = true,
            b'#' => return &line[..i],
            b'/' if b.get(i + 1) == Some(&b'/') => return &line[..i],
            _ => {}
        }
    }
    line
}

/// `{` minus `}` in a line, outside strings and before a comment.
fn braces(line: &str) -> i32 {
    let (mut n, mut in_str, mut esc) = (0, false, false);
    for c in before_comment(line).bytes() {
        if in_str {
            if esc {
                esc = false;
            } else if c == b'\\' {
                esc = true;
            } else if c == b'"' {
                in_str = false;
            }
            continue;
        }
        match c {
            b'"' => in_str = true,
            b'{' => n += 1,
            b'}' => n -= 1,
            _ => {}
        }
    }
    n
}

/// `name = value` in a line, without a comment after the value.
fn tf_attr(line: &str) -> Option<(String, String)> {
    let c = rx!(r"^\s*([A-Za-z_][\w-]*)\s*=\s*(.+?)\s*$").captures(before_comment(line))?;
    Some((c[1].to_owned(), c[2].to_owned()))
}

fn tf_blocks(text: &str) -> Vec<TfBlock> {
    let head = rx!(r#"^\s*(resource|module|variable|locals)((?:\s+"[^"]*")*)\s*\{(.*)$"#);
    let label = rx!(r#""([^"]*)""#);
    let sub_head = rx!(r"^\s*([A-Za-z_][\w-]*)\s*\{\s*$");
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let Some(c) = head.captures(lines[i]) else {
            i += 1;
            continue;
        };
        let mut block = TfBlock {
            what: c[1].to_owned(),
            labels: label.captures_iter(&c[2]).map(|l| l[1].to_owned()).collect(),
            line: i as u32 + 1,
            attrs: Vec::new(),
            subs: Vec::new(),
        };
        let rest = c.get(3).map_or("", |m| m.as_str());
        let mut depth = 1 + braces(rest);
        i += 1;
        if depth <= 0 {
            // A block on one line: `variable "env" { default = "dev" }`.
            let inner = rest.rsplit_once('}').map_or(rest, |(a, _)| a);
            block.attrs.extend(tf_attr(inner));
            out.push(block);
            continue;
        }
        let mut sub: Option<(String, Vec<(String, String)>)> = None;
        while i < lines.len() && depth > 0 {
            let line = lines[i];
            if depth == 1 {
                if let Some(c) = sub_head.captures(line) {
                    sub = Some((c[1].to_owned(), Vec::new()));
                } else if let Some(a) = tf_attr(line) {
                    block.attrs.push(a);
                }
            } else if depth == 2
                && let (Some((_, attrs)), Some(a)) = (sub.as_mut(), tf_attr(line))
            {
                attrs.push(a);
            }
            depth += braces(line);
            if depth <= 1
                && let Some(s) = sub.take()
            {
                block.subs.push(s);
            }
            i += 1;
        }
        out.push(block);
    }
    out
}

fn quoted(raw: &str) -> Option<&str> {
    let raw = raw.trim();
    (raw.len() >= 2 && raw.starts_with('"') && raw.ends_with('"')).then(|| &raw[1..raw.len() - 1])
}

/// The value of an attribute: a string, with its variables read from their defaults (an unknown
/// one reads "local"), or a variable. The flag is true for a literal.
fn tf_eval(raw: &str, dir: &str, vars: &HashMap<String, String>) -> Option<(String, bool)> {
    if let Some(inner) = quoted(raw) {
        let mut literal = true;
        let out = rx!(r"\$\{([^}]*)\}").replace_all(inner, |c: &Captures| {
            literal = false;
            vars.get(&format!("{dir}\0{}", c[1].trim())).cloned().unwrap_or_else(|| "local".to_owned())
        });
        return Some((out.into_owned(), literal));
    }
    vars.get(&format!("{dir}\0{}", raw.trim())).map(|v| (v.clone(), false))
}

fn folder_of(file: &str) -> &str {
    file.rsplit_once('/').map_or("", |(d, _)| d)
}

fn tf_key_type(t: &str) -> String {
    match t {
        "N" | "B" => t.to_owned(),
        _ => "S".to_owned(),
    }
}

fn terraform(files: &[(String, String)], out: &mut Vec<Resource>) {
    let parsed: Vec<(&str, Vec<TfBlock>)> = files.iter().map(|(f, t)| (f.as_str(), tf_blocks(t))).collect();
    // The variables of a folder (a module): "dir\0var.env" and "dir\0local.prefix".
    let mut vars: HashMap<String, String> = HashMap::new();
    for (file, blocks) in &parsed {
        let dir = folder_of(file);
        for b in blocks.iter().filter(|b| b.what == "variable") {
            if let (Some(name), Some(v)) = (b.labels.first(), b.attr("default").and_then(quoted))
                && !v.contains("${")
            {
                vars.insert(format!("{dir}\0var.{name}"), v.to_owned());
            }
        }
    }
    for (file, blocks) in &parsed {
        let dir = folder_of(file);
        for b in blocks.iter().filter(|b| b.what == "locals") {
            for (k, raw) in &b.attrs {
                if let Some((v, _)) = tf_eval(raw, dir, &vars)
                    && quoted(raw).is_some()
                {
                    vars.insert(format!("{dir}\0local.{k}"), v);
                }
            }
        }
    }
    // "dir\0google_pubsub_topic.orders" → the name, for the topics of subscriptions.
    let mut names: HashMap<String, String> = HashMap::new();
    let mut topics: Vec<(usize, String, String)> = Vec::new();
    for (file, blocks) in &parsed {
        let dir = folder_of(file);
        for b in blocks {
            let (kind, attr, label, tf_type) = match b.what.as_str() {
                "resource" => {
                    let Some(t) = b.labels.first() else { continue };
                    let Some(row) = TF.iter().find(|r| r.0 == t) else { continue };
                    (kind_of(row.1, row.2, row.3), row.4, b.labels.get(1).map(String::as_str).unwrap_or(""), t.as_str())
                }
                "module" => {
                    let source = b.attr("source").and_then(quoted).unwrap_or("");
                    let Some(row) = TF_MODULES.iter().find(|r| source.contains(r.0)) else { continue };
                    (kind_of(row.1, row.2, row.3), row.4, b.labels.first().map(String::as_str).unwrap_or(""), "module")
                }
                _ => continue,
            };
            let Some(kind) = kind else { continue };
            let (name, sure) = match b.attr(attr).and_then(|raw| tf_eval(raw, dir, &vars)) {
                Some((n, true)) => (n, Certainty::Sure),
                Some((n, false)) => (n, Certainty::Likely),
                None => (from_label(label, kind), Certainty::Guess),
            };
            if !shown(&name) {
                continue;
            }
            names.insert(format!("{dir}\0{tf_type}.{label}"), name.clone());
            let mut r = Resource::new(kind, Some(name), "terraform", file, b.line, sure);
            if kind.service == "DynamoDB" {
                let types: HashMap<&str, &str> = b
                    .subs
                    .iter()
                    .filter(|(n, _)| n == "attribute")
                    .filter_map(|(_, a)| {
                        let get = |k: &str| a.iter().find(|(x, _)| x == k).and_then(|(_, v)| quoted(v));
                        Some((get("name")?, get("type").unwrap_or("S")))
                    })
                    .collect();
                let key = |attr: &str| {
                    let (n, _) = b.attr(attr).and_then(|raw| tf_eval(raw, dir, &vars))?;
                    let t = tf_key_type(types.get(n.as_str()).copied().unwrap_or("S"));
                    Some(Key { name: n, kind: t })
                };
                r.hash = key("hash_key");
                r.range = key("range_key");
            }
            if kind.kind == "subscription"
                && let Some(raw) = b.attr("topic")
            {
                topics.push((out.len(), dir.to_owned(), raw.to_owned()));
            }
            out.push(r);
        }
    }
    for (i, dir, raw) in topics {
        let inner = quoted(&raw).map(|q| q.trim_start_matches("${").trim_end_matches('}')).unwrap_or(raw.trim());
        let topic = match rx!(r"^google_pubsub_topic\.([\w-]+)\.(?:name|id)$").captures(inner) {
            Some(c) => names.get(&format!("{dir}\0google_pubsub_topic.{}", &c[1])).cloned(),
            None => quoted(&raw).filter(|q| !q.contains("${")).map(|q| q.rsplit('/').next().unwrap_or(q).to_owned()),
        };
        out[i].topic = topic.filter(|t| shown(t));
    }
}

// ---- CloudFormation, SAM and serverless.yml ----------------------------------------------------

/// The resources of CloudFormation: (type, provider, service, kind, the property of the name).
const CFN: &[(&str, &str, &str, &str, &str)] = &[
    ("AWS::S3::Bucket", "aws", "S3", "bucket", "BucketName"),
    ("AWS::SQS::Queue", "aws", "SQS", "queue", "QueueName"),
    ("AWS::SNS::Topic", "aws", "SNS", "topic", "TopicName"),
    ("AWS::DynamoDB::Table", "aws", "DynamoDB", "table", "TableName"),
    ("AWS::DynamoDB::GlobalTable", "aws", "DynamoDB", "table", "TableName"),
    ("AWS::Serverless::SimpleTable", "aws", "DynamoDB", "table", "TableName"),
    ("AWS::SecretsManager::Secret", "aws", "Secrets Manager", "secret", "Name"),
    ("AWS::SSM::Parameter", "aws", "SSM", "parameter", "Name"),
    ("AWS::Kinesis::Stream", "aws", "Kinesis", "stream", "Name"),
    ("AWS::Events::EventBus", "aws", "EventBridge", "event bus", "Name"),
    ("AWS::Lambda::Function", "aws", "Lambda", "function", "FunctionName"),
    ("AWS::Serverless::Function", "aws", "Lambda", "function", "FunctionName"),
];

/// The variables of serverless.yml: `${self:service}`, `${sls:stage}`, `${self:custom.x}`.
struct Sls {
    service: String,
    stage: String,
    custom: Value,
}

impl Sls {
    /// A text with its variables read. An unknown variable reads "local"; the flag is true when the
    /// text had none.
    fn resolve(&self, s: &str) -> (String, bool) {
        let mut text = s.to_owned();
        let mut literal = true;
        // Inner variables first: `${opt:stage, self:provider.stage}`.
        for _ in 0..5 {
            let mut changed = false;
            let next = rx!(r"\$\{([^{}]+)\}").replace_all(&text, |c: &Captures| {
                let expr = c[1].trim();
                if expr.starts_with("AWS::") {
                    // A variable of CloudFormation (`Fn::Sub`): it stays.
                    return c[0].to_owned();
                }
                changed = true;
                literal = false;
                // An option of the command line has no value here: its fallback, else the default.
                expr.split(',').map(str::trim).find_map(|e| self.var(e)).unwrap_or_else(|| {
                    if expr.starts_with("opt:stage") {
                        self.stage.clone()
                    } else if expr.starts_with("opt:region") {
                        AWS_REGION.to_owned()
                    } else {
                        "local".to_owned()
                    }
                })
            });
            text = next.into_owned();
            if !changed {
                break;
            }
        }
        (text, literal)
    }

    fn var(&self, e: &str) -> Option<String> {
        let quoted = e.trim_matches(|c| c == '\'' || c == '"');
        if quoted.len() != e.len() {
            return Some(quoted.to_owned());
        }
        match e {
            "self:service" => Some(self.service.clone()),
            "sls:stage" | "self:provider.stage" => Some(self.stage.clone()),
            "self:provider.region" | "aws:region" => Some(AWS_REGION.to_owned()),
            "aws:accountId" => Some(AWS_ACCOUNT.to_owned()),
            _ => {
                let path = e.strip_prefix("self:custom.")?;
                let mut v = &self.custom;
                for part in path.split('.') {
                    v = v.get(part)?;
                }
                v.as_str().map(str::to_owned)
            }
        }
    }
}

/// Reads the values of a template: a string, `Ref`, `Fn::Sub` and `Fn::Join`.
struct Cfn<'a> {
    params: HashMap<String, String>,
    sls: Option<&'a Sls>,
}

impl Cfn<'_> {
    fn text(&self, s: &str) -> (String, bool) {
        match self.sls {
            Some(sls) => sls.resolve(s),
            None => (s.to_owned(), true),
        }
    }

    fn pseudo(&self, name: &str) -> Option<String> {
        match name {
            "AWS::Region" => Some(AWS_REGION.to_owned()),
            "AWS::AccountId" => Some(AWS_ACCOUNT.to_owned()),
            "AWS::StackName" => Some("local".to_owned()),
            "AWS::Partition" => Some("aws".to_owned()),
            "AWS::URLSuffix" => Some("amazonaws.com".to_owned()),
            _ => self.params.get(name).cloned(),
        }
    }

    fn eval(&self, v: &Value) -> Option<(String, bool)> {
        match v {
            Value::String(s) => Some(self.text(s)),
            Value::Object(o) if o.len() == 1 => {
                let (k, x) = o.iter().next()?;
                match k.as_str() {
                    "Ref" => Some((self.pseudo(x.as_str()?)?, false)),
                    "Fn::Sub" => {
                        let (s, vars) = match x {
                            Value::String(s) => (s.as_str(), None),
                            Value::Array(a) => (a.first()?.as_str()?, a.get(1)),
                            _ => return None,
                        };
                        let (s, _) = self.text(s);
                        let out = rx!(r"\$\{([^}!]+)\}").replace_all(&s, |c: &Captures| {
                            let key = c[1].trim();
                            vars.and_then(|m| m.get(key))
                                .and_then(|v| self.eval(v))
                                .map(|(t, _)| t)
                                .or_else(|| self.pseudo(key))
                                .unwrap_or_else(|| "local".to_owned())
                        });
                        Some((out.into_owned(), false))
                    }
                    "Fn::Join" => {
                        let a = x.as_array()?;
                        let sep = a.first()?.as_str()?;
                        let parts: Option<Vec<String>> = a.get(1)?.as_array()?.iter().map(|p| self.eval(p).map(|(t, _)| t)).collect();
                        Some((parts?.join(sep), false))
                    }
                    _ => None,
                }
            }
            _ => None,
        }
    }
}

fn cfn_key_type(t: &str) -> String {
    match t {
        "N" | "Number" => "N".to_owned(),
        "B" | "Binary" => "B".to_owned(),
        _ => "S".to_owned(),
    }
}

/// The resources of a template (`Resources` of CloudFormation, or of serverless.yml). Gives the
/// logical id of each, with its kind and its name, for the `!Ref` of the settings.
fn template(file: &str, text: &str, doc: &Value, sls: Option<&Sls>, out: &mut Vec<Resource>) -> HashMap<String, (&'static Kind, String)> {
    let mut ids = HashMap::new();
    let resources = if sls.is_some() { doc.get("resources").and_then(|r| r.get("Resources")) } else { doc.get("Resources") };
    let Some(map) = resources.and_then(Value::as_object) else { return ids };
    let params = doc
        .get("Parameters")
        .and_then(Value::as_object)
        .map(|m| {
            m.iter()
                .filter_map(|(k, v)| {
                    let d = v.get("Default")?;
                    Some((k.clone(), d.as_str().map(str::to_owned).unwrap_or_else(|| d.to_string())))
                })
                .collect()
        })
        .unwrap_or_default();
    let cfn = Cfn { params, sls };
    for (id, res) in map {
        let Some(t) = res.get("Type").and_then(Value::as_str) else { continue };
        let Some(row) = CFN.iter().find(|r| r.0 == t) else { continue };
        let Some(kind) = kind_of(row.1, row.2, row.3) else { continue };
        let props = res.get("Properties");
        let (mut name, sure) = match props.and_then(|p| p.get(row.4)).and_then(|v| cfn.eval(v)) {
            Some((n, true)) => (n, Certainty::Sure),
            Some((n, false)) => (n, Certainty::Likely),
            None => (from_label(id, kind), Certainty::Guess),
        };
        if kind.service == "SQS" && props.and_then(|p| p.get("FifoQueue")).is_some_and(is_true) && !name.ends_with(".fifo") {
            name.push_str(".fifo");
        }
        if !shown(&name) {
            continue;
        }
        let from = if sls.is_some() { "serverless" } else { "cloudformation" };
        let needle = if file.ends_with(".json") { format!("\"{id}\"") } else { format!("{id}:") };
        let mut r = Resource::new(kind, Some(name.clone()), from, file, line_of(text, &needle), sure);
        if kind.service == "DynamoDB" {
            if t == "AWS::Serverless::SimpleTable" {
                let pk = props.and_then(|p| p.get("PrimaryKey"));
                let n = pk.and_then(|k| k.get("Name")).and_then(Value::as_str).unwrap_or("id");
                let ty = pk.and_then(|k| k.get("Type")).and_then(Value::as_str).unwrap_or("String");
                r.hash = Some(Key { name: n.to_owned(), kind: cfn_key_type(ty) });
            } else {
                let defs: HashMap<&str, &str> = props
                    .and_then(|p| p.get("AttributeDefinitions"))
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(|d| Some((d.get("AttributeName")?.as_str()?, d.get("AttributeType")?.as_str()?))).collect())
                    .unwrap_or_default();
                for k in props.and_then(|p| p.get("KeySchema")).and_then(Value::as_array).into_iter().flatten() {
                    let (Some(n), Some(role)) = (k.get("AttributeName").and_then(Value::as_str), k.get("KeyType").and_then(Value::as_str)) else {
                        continue;
                    };
                    let key = Key { name: n.to_owned(), kind: cfn_key_type(defs.get(n).copied().unwrap_or("S")) };
                    if role == "HASH" {
                        r.hash = Some(key);
                    } else if role == "RANGE" {
                        r.range = Some(key);
                    }
                }
            }
        }
        ids.insert(id.clone(), (kind, name));
        out.push(r);
    }
    ids
}

fn cloudformation(file: &str, text: &str, found: &mut Found) {
    let doc = if file.ends_with(".json") { serde_json::from_str::<Value>(text).ok() } else { yaml_doc(text) };
    if let Some(doc) = doc {
        template(file, text, &doc, None, &mut found.out);
    }
}

/// serverless.yml: its functions and their events, its settings, and its CloudFormation resources.
fn serverless(file: &str, text: &str, found: &mut Found) {
    let Some(doc) = yaml_doc(text) else { return };
    let service = match doc.get("service") {
        Some(Value::String(s)) => s.clone(),
        Some(v) => v.get("name").and_then(Value::as_str).unwrap_or("app").to_owned(),
        None => "app".to_owned(),
    };
    let provider = doc.get("provider");
    let custom = doc.get("custom").cloned().unwrap_or(Value::Null);
    let stage_raw = provider.and_then(|p| p.get("stage")).and_then(Value::as_str).unwrap_or("dev").to_owned();
    let mut sls = Sls { service, stage: "dev".to_owned(), custom };
    sls.stage = sls.resolve(&stage_raw).0;
    let ids = template(file, text, &doc, Some(&sls), &mut found.out);
    let lambda = first_kind("aws", "Lambda").expect("Lambda is a kind");
    // The settings of the provider and of each function.
    let mut env: Vec<(String, Value)> = Vec::new();
    let pairs = |v: Option<&Value>| v.and_then(Value::as_object).map(|m| m.iter().map(|(k, v)| (k.clone(), v.clone())).collect::<Vec<_>>()).unwrap_or_default();
    env.extend(pairs(provider.and_then(|p| p.get("environment"))));
    if let Some(functions) = doc.get("functions").and_then(Value::as_object) {
        for (fname, f) in functions {
            let line = line_of(text, &format!("{fname}:"));
            let (name, literal) = match f.get("name").and_then(Value::as_str) {
                Some(n) => sls.resolve(n),
                None => (format!("{}-{}-{fname}", sls.service, sls.stage), true),
            };
            if shown(&name) {
                let sure = if literal { Certainty::Sure } else { Certainty::Likely };
                found.out.push(Resource::new(lambda, Some(name), "serverless", file, line, sure));
            }
            for e in f.get("events").and_then(Value::as_array).into_iter().flatten() {
                if let Some(r) = event(e, &sls, file, line) {
                    found.out.push(r);
                }
            }
            env.extend(pairs(f.get("environment")));
        }
    }
    for (key, v) in env {
        let line = line_of(text, &format!("{key}:"));
        // `!Ref OrdersTable`: the setting holds a resource of the template.
        let referred = v.get("Ref").and_then(Value::as_str).and_then(|id| ids.get(id));
        let (value, kind) = match (referred, &v) {
            (Some((k, name)), _) => (name.clone(), Some(*k)),
            (None, Value::String(s)) => (sls.resolve(s).0, None),
            _ => continue,
        };
        found.settings.push(Setting { key, value, file: file.to_owned(), line, kind, env: true });
    }
}

/// The resource of an event of a function: `- s3: photos`, `- sqs: arn:…`, `- sns: topic`.
fn event(e: &Value, sls: &Sls, file: &str, line: u32) -> Option<Resource> {
    let (kind_name, v) = e.as_object()?.iter().next()?;
    let pick = |v: &Value, keys: &[&str]| -> Option<String> {
        match v {
            Value::String(s) => Some(s.clone()),
            Value::Object(m) => keys.iter().find_map(|k| m.get(*k)?.as_str().map(str::to_owned)),
            _ => None,
        }
    };
    let raw = match kind_name.as_str() {
        "s3" => pick(v, &["bucket"]),
        "sqs" => pick(v, &["arn"]),
        "sns" => pick(v, &["topicName", "arn"]),
        "stream" => pick(v, &["arn"]),
        _ => None,
    }?;
    let (text, literal) = sls.resolve(&raw);
    let (name, vkind) = read_value(&text)?;
    let kind = vkind.or(match kind_name.as_str() {
        "s3" => first_kind("aws", "S3"),
        "sns" => first_kind("aws", "SNS"),
        _ => None,
    })?;
    if !shown(&name) {
        return None;
    }
    Some(Resource::new(kind, Some(name), "serverless", file, line, if literal { Certainty::Sure } else { Certainty::Likely }))
}

// ---- The code: SDK calls, the AWS CDK, the settings that it reads -------------------------------

/// The calls of the SDKs that hold a name: (provider, service, kind, pattern). The pattern takes the
/// name in its first group. It is tried in the files that import that service only.
const CALLS: &[(&str, &str, &str, &str)] = &[
    ("aws", "S3", "bucket", r#"\bBucket\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "S3", "bucket", r#"\.bucket\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "S3", "bucket", r#"\.Bucket\(\s*["']([^"'\s$]+)["']\s*\)"#),
    ("aws", "SQS", "queue", r#"\bQueue(?:Url|Name)\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "SQS", "queue", r#"\.queue(?:Url|Name)\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "SQS", "queue", r#"@SqsListener\(\s*(?:(?:value|queueNames)\s*=\s*)?\{?\s*"([^"\s$]+)""#),
    ("aws", "SNS", "topic", r#"\bTopicArn\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "SNS", "topic", r#"\.topicArn\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "SNS", "topic", r#"create_topic\(\s*Name\s*=\s*["']([^"'\s$]+)["']"#),
    ("aws", "DynamoDB", "table", r#"\bTableName\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "DynamoDB", "table", r#"\.tableName\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "DynamoDB", "table", r#"\.Table\(\s*["']([^"'\s$]+)["']\s*\)"#),
    ("aws", "DynamoDB", "table", r#"\.table\(\s*"([^"\s$]+)"\s*,"#),
    ("aws", "Secrets Manager", "secret", r#"\bSecretId\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "Secrets Manager", "secret", r#"\.secretId\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "SSM", "parameter", r#"get_parameters?\(\s*Names?\s*=\s*\[?\s*["']([^"'\s$]+)["']"#),
    ("aws", "SSM", "parameter", r#"GetParameterCommand\(\s*\{\s*Name\s*:\s*["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "Kinesis", "stream", r#"\bStreamName\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "Kinesis", "stream", r#"\.streamName\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "EventBridge", "event bus", r#"\bEventBusName\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "EventBridge", "event bus", r#"\.eventBusName\(\s*"([^"\s$]+)"\s*\)"#),
    ("aws", "Lambda", "function", r#"\bFunctionName\s*[:=]\s*(?:aws\.String\(\s*)?["'`]([^"'`\s$]+)["'`]"#),
    ("aws", "Lambda", "function", r#"\.functionName\(\s*"([^"\s$]+)"\s*\)"#),
    ("gcp", "Cloud Storage", "bucket", r#"\.(?:get_)?[bB]ucket\(\s*["']([^"'\s$]+)["']\s*\)"#),
    ("gcp", "Cloud Storage", "bucket", r#"BlobId\.of\(\s*"([^"\s$]+)""#),
    ("gcp", "Cloud Storage", "bucket", r#"BucketInfo\.(?:of|newBuilder)\(\s*"([^"\s$]+)""#),
    ("gcp", "Pub/Sub", "topic", r#"\.[tT]opic\(\s*["']([^"'\s$]+)["']"#),
    ("gcp", "Pub/Sub", "topic", r#"topic_path\(\s*[^,()]+,\s*["']([^"'\s$]+)["']"#),
    ("gcp", "Pub/Sub", "topic", r#"(?:Project)?TopicName\.of\(\s*[^,()]+,\s*"([^"\s$]+)""#),
    ("gcp", "Pub/Sub", "subscription", r#"\.[sS]ubscription\(\s*["']([^"'\s$]+)["']"#),
    ("gcp", "Pub/Sub", "subscription", r#"subscription_path\(\s*[^,()]+,\s*["']([^"'\s$]+)["']"#),
    ("gcp", "Pub/Sub", "subscription", r#"(?:Project)?SubscriptionName\.of\(\s*[^,()]+,\s*"([^"\s$]+)""#),
    ("gcp", "Secret Manager", "secret", r#"secret_version_path\(\s*[^,()]+,\s*["']([^"'\s$]+)["']"#),
    ("gcp", "Secret Manager", "secret", r#"SecretVersionName\.of\(\s*[^,()]+,\s*"([^"\s$]+)""#),
    ("gcp", "Secret Manager", "secret", r#"["'`]projects/[^/"'`]+/secrets/([A-Za-z0-9_-]+)"#),
    ("azure", "Blob Storage", "container", r#"[gG]et_?[cC]ontainer_?[cC]lient\(\s*(?:container(?:_name)?\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Blob Storage", "container", r#"\.containerName\(\s*"([^"\s$]+)"\s*\)"#),
    ("azure", "Queue Storage", "queue", r#"[gG]et_?[qQ]ueue_?[cC]lient\(\s*(?:queue(?:_name)?\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Queue Storage", "queue", r#"\.queueName\(\s*"([^"\s$]+)"\s*\)"#),
    ("azure", "Table Storage", "table", r#"[gG]et_?[tT]able_?[cC]lient\(\s*(?:table_name\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Table Storage", "table", r#"\.tableName\(\s*"([^"\s$]+)"\s*\)"#),
    ("azure", "Table Storage", "table", r#"create_table(?:_if_not_exists)?\(\s*(?:table_name\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Service Bus", "queue", r#"get_queue_(?:sender|receiver)\(\s*(?:queue_name\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Service Bus", "queue", r#"create(?:Sender|Receiver)\(\s*["']([^"'\s$]+)["']\s*\)"#),
    ("azure", "Service Bus", "queue", r#"\.queueName\(\s*"([^"\s$]+)"\s*\)"#),
    ("azure", "Service Bus", "topic", r#"get_topic_sender\(\s*(?:topic_name\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Service Bus", "topic", r#"\.topicName\(\s*"([^"\s$]+)"\s*\)"#),
    ("azure", "Cosmos DB", "database", r#"(?:get_database_client|create_database_if_not_exists|getDatabase|\.database)\(\s*(?:id\s*=\s*)?["']([^"'\s$]+)["']"#),
    ("azure", "Key Vault", "secret", r#"\.(?:get_secret|getSecret)\(\s*["']([^"'\s$]+)["']"#),
    ("oci", "Object Storage", "bucket", r#"\.bucketName\(\s*"([^"\s$]+)"\s*\)"#),
    ("oci", "Object Storage", "bucket", r#"bucket_name\s*=\s*["']([^"'\s$]+)["']"#),
];

type CallPattern = (&'static str, &'static str, &'static str, Regex);

fn call_patterns() -> &'static [CallPattern] {
    static CELL: OnceLock<Vec<CallPattern>> = OnceLock::new();
    CELL.get_or_init(|| CALLS.iter().map(|(p, s, k, re)| (*p, *s, *k, Regex::new(re).expect("a fixed pattern"))).collect())
}

/// The settings that the code reads: (pattern, Java only). The key is the first group, the default
/// (when there is one) the second.
const ENV_READS: &[(&str, bool)] = &[
    (r#"process\.env\.([A-Z][A-Z0-9_]*)(?:\s*(?:\?\?|\|\|)\s*["'`]([^"'`$]*)["'`])?"#, false),
    (r#"process\.env\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\](?:\s*(?:\?\?|\|\|)\s*["'`]([^"'`$]*)["'`])?"#, false),
    (r#"import\.meta\.env\.([A-Z][A-Z0-9_]*)"#, false),
    (r#"os\.(?:getenv|environ\.get)\(\s*["']([A-Z][A-Z0-9_]*)["'](?:\s*,\s*["']([^"']*)["'])?"#, false),
    (r#"os\.environ\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\]"#, false),
    (r#"os\.(?:Getenv|LookupEnv)\(\s*"([A-Z][A-Z0-9_]*)"\s*\)"#, false),
    (r#"System\.getenv\(\s*"([A-Z][A-Z0-9_]*)"\s*\)(?:\s*\?:\s*"([^"]*)")?"#, false),
    (r#"getOrDefault\(\s*"([A-Z][A-Z0-9_]*)"\s*,\s*"([^"]*)"\s*\)"#, false),
    (r#"env::var\(\s*"([A-Z][A-Z0-9_]*)"\s*\)(?:\s*\.unwrap_or(?:_else)?\(\s*(?:\|_\|\s*)?"([^"]*)")?"#, false),
    (r#"(?:^|[^.\w])(?i:get_?env\w*)\(\s*["']([A-Z][A-Z0-9_]*)["']\s*,\s*["']([^"']*)["']"#, false),
    (r#"@Value\(\s*"\$\{([A-Za-z][A-Za-z0-9_.\-]*)(?::([^}$"]*))?\}"#, true),
];

fn env_patterns() -> &'static [(Regex, bool)] {
    static CELL: OnceLock<Vec<(Regex, bool)>> = OnceLock::new();
    CELL.get_or_init(|| ENV_READS.iter().map(|(re, java)| (Regex::new(re).expect("a fixed pattern"), *java)).collect())
}

fn code_file(file: &str, text: &str, eco: Eco, found: &mut Found) {
    let lines = Lines::new(text);
    // Calls with a literal name, in the files that import the service.
    let hits = sdks::scan_text(text, eco, false);
    let services: HashSet<(&str, &str)> = hits.iter().filter_map(|(p, s, _)| s.map(|s| (*p, s))).collect();
    if !services.is_empty() {
        for (p, s, kind, re) in call_patterns() {
            if !services.contains(&(*p, *s)) {
                continue;
            }
            let Some(kind) = kind_of(p, s, kind) else { continue };
            for c in re.captures_iter(text) {
                let m = c.get(1).expect("a group");
                let Some((name, vkind)) = read_value(m.as_str()) else { continue };
                if shown(&name) {
                    found.out.push(Resource::new(vkind.unwrap_or(kind), Some(name), "call", file, lines.at(m.start()), Certainty::Sure));
                }
            }
        }
    }
    // The AWS CDK has no Rust version: a Rust file that names it is a test or a tool.
    if eco != Eco::Rust && ["aws-cdk-lib", "aws_cdk", "@aws-cdk/", "software.amazon.awscdk"].iter().any(|s| text.contains(s)) {
        cdk(file, text, &lines, &mut found.out);
    }
    // A file that talks to a broker names its topics and queues: they are not of a cloud.
    if rx!(r"(?i)kafka|rabbitmq|amqp|\bnats\b|pulsar|\bjms\b|activemq").is_match(text) {
        return;
    }
    // Constants that name a resource: `UPLOADS_BUCKET = "uploads"` in a config.py, a
    // `static final String ORDERS_QUEUE = "orders"`. The code reads them, not the environment.
    let constant = rx!(
        r#"(?m)^[ \t]*(?:export[ \t]+)?(?:(?:const[ \t]+val|const|let|var|val)[ \t]+|(?:(?:public|private|protected|internal|static|final|readonly)[ \t]+)+(?:String[ \t]+)?)?([A-Z][A-Z0-9_]*)[ \t]*(?::[ \t]*[\w\[\]]+[ \t]*)?=[ \t]*["'`]([^"'`\s$]+)["'`]"#
    );
    if ["BUCKET", "QUEUE", "TOPIC", "SUBSCRIPTION", "TABLE", "STREAM", "CONTAINER", "SECRET", "PARAM"].iter().any(|w| text.contains(w)) {
        for c in constant.captures_iter(text) {
            let key = c.get(1).expect("a group");
            found.settings.push(Setting {
                key: key.as_str().to_owned(),
                value: c[2].to_owned(),
                file: file.to_owned(),
                line: lines.at(key.start()),
                kind: None,
                env: false,
            });
        }
    }
    // The settings that the code reads.
    if !["env", "@Value"].iter().any(|s| text.contains(s)) {
        return;
    }
    for (re, java) in env_patterns() {
        if *java && eco != Eco::Java {
            continue;
        }
        for c in re.captures_iter(text) {
            let key = c.get(1).expect("a group");
            found.refs.push(CodeRef {
                key: key.as_str().to_owned(),
                default: c.get(2).map(|d| d.as_str().to_owned()),
                file: file.to_owned(),
                line: lines.at(key.start()),
            });
        }
    }
}

/// The constructs of the AWS CDK: (class, service, the property of the name, in camel case and
/// in snake case).
const CDK: &[(&str, &str, &str, &str)] = &[
    ("Bucket", "S3", "bucketName", "bucket_name"),
    ("Queue", "SQS", "queueName", "queue_name"),
    ("Topic", "SNS", "topicName", "topic_name"),
    ("TableV2", "DynamoDB", "tableName", "table_name"),
    ("Table", "DynamoDB", "tableName", "table_name"),
    ("Secret", "Secrets Manager", "secretName", "secret_name"),
    ("StringParameter", "SSM", "parameterName", "parameter_name"),
    ("Stream", "Kinesis", "streamName", "stream_name"),
    ("EventBus", "EventBridge", "eventBusName", "event_bus_name"),
    ("Function", "Lambda", "functionName", "function_name"),
    ("NodejsFunction", "Lambda", "functionName", "function_name"),
    ("PythonFunction", "Lambda", "functionName", "function_name"),
    ("DockerImageFunction", "Lambda", "functionName", "function_name"),
];

/// The largest char boundary at or before `i`.
fn floor(text: &str, mut i: usize) -> usize {
    i = i.min(text.len());
    while !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}

fn cdk(file: &str, text: &str, lines: &Lines, out: &mut Vec<Resource>) {
    let head = rx!(
        r#"\b(Bucket|Queue|Topic|TableV2|Table|Secret|StringParameter|Stream|EventBus|NodejsFunction|PythonFunction|DockerImageFunction|Function)(?:\.Builder\.create)?\s*\(\s*(?:this|self|scope|stack)\s*,\s*["']([A-Za-z0-9_.-]+)["']"#
    );
    let prop = rx!(r#"\b(\w+)\s*[:=(]\s*["'`]([^"'`]+)["'`]"#);
    let matches: Vec<Captures> = head.captures_iter(text).collect();
    for (i, c) in matches.iter().enumerate() {
        let Some(row) = CDK.iter().find(|r| r.0 == &c[1]) else { continue };
        let Some(kind) = first_kind("aws", row.1) else { continue };
        let end = c.get(0).expect("a match").end();
        let stop = matches.get(i + 1).map_or(text.len(), |n| n.get(0).expect("a match").start()).min(floor(text, end + 1500));
        let window = &text[end..stop.max(end)];
        let given = prop.captures_iter(window).find(|p| &p[1] == row.2 || &p[1] == row.3).map(|p| p[2].to_owned());
        let (mut name, sure) = match given {
            Some(v) if v.contains("${") => (rx!(r"\$\{[^}]*\}").replace_all(&v, "local").into_owned(), Certainty::Likely),
            Some(v) => (v, Certainty::Sure),
            None => (from_label(&c[2], kind), Certainty::Guess),
        };
        if kind.service == "SQS" && rx!(r"\bfifo\s*[:=(]\s*(?:true|True)").is_match(window) && !name.ends_with(".fifo") {
            name.push_str(".fifo");
        }
        if !shown(&name) {
            continue;
        }
        let mut r = Resource::new(kind, Some(name), "cdk", file, lines.at(c.get(1).expect("a group").start()), sure);
        if kind.service == "DynamoDB" {
            let key = |words: &[&str]| -> Option<Key> {
                let at = words.iter().find_map(|w| window.find(w))?;
                let part = &window[at..floor(window, at + 240)];
                let n = rx!(r#"name\s*[:=(]\s*["']([\w.-]+)["']"#).captures(part)?[1].to_owned();
                let t = rx!(r"AttributeType\.(STRING|NUMBER|BINARY)").captures(part).map_or("S", |t| match &t[1] {
                    "NUMBER" => "N",
                    "BINARY" => "B",
                    _ => "S",
                });
                Some(Key { name: n, kind: t.to_owned() })
            };
            r.hash = key(&["partitionKey", "partition_key"]);
            r.range = key(&["sortKey", "sort_key"]);
        }
        out.push(r);
    }
}

// ---- The list ----------------------------------------------------------------------------------

/// Where a resource comes from, from the most certain: the place that a merge keeps.
fn rank(from: &str) -> u8 {
    match from {
        "terraform" | "cloudformation" | "serverless" | "cdk" => 0,
        "call" => 1,
        "settings" => 2,
        "env" => 3,
        _ => 4,
    }
}

/// The list: the topics of the subscriptions, one entry for each service in use that names
/// nothing, one entry for each resource (the most certain place kept), in the order of `KINDS`.
fn finish(mut all: Vec<Resource>, clouds: &[ProviderUse]) -> Vec<Resource> {
    // A subscription needs its topic.
    let extra: Vec<Resource> = all
        .iter()
        .filter(|r| r.kind == "subscription")
        .filter_map(|r| {
            let topic = r.topic.clone()?;
            let k = kind_of(r.provider, r.service, "topic")?;
            Some(Resource::new(k, Some(topic), r.from, &r.file, r.line, r.sure))
        })
        .collect();
    all.extend(extra);
    let mut merged: BTreeMap<(usize, Option<String>), Resource> = BTreeMap::new();
    for r in all {
        match merged.entry((kind_index(&r), r.name.clone())) {
            Entry::Vacant(v) => {
                v.insert(r);
            }
            Entry::Occupied(mut o) => {
                let have = o.get_mut();
                let places = have.places + r.places;
                let better = (r.sure, std::cmp::Reverse(rank(r.from))) > (have.sure, std::cmp::Reverse(rank(have.from)));
                let (mut win, lose) = if better { (r, have.clone()) } else { (have.clone(), r) };
                win.places = places;
                win.env = win.env.or(lose.env);
                win.hash = win.hash.or(lose.hash);
                win.range = win.range.or(lose.range);
                win.topic = win.topic.or(lose.topic);
                *have = win;
            }
        }
    }
    // A service in use that names nothing still needs one of its resources.
    for c in clouds {
        for s in &c.services {
            let Some(k) = first_kind(c.provider, &s.name) else { continue };
            if merged.values().any(|r| r.provider == c.provider && r.service == k.service) {
                continue;
            }
            let i = KINDS.iter().position(|x| std::ptr::eq(x, k)).unwrap_or(usize::MAX);
            merged.insert((i, None), Resource::new(k, None, "sdk", &s.file, 0, Certainty::Guess));
        }
    }
    let order = |p: &str| EMULATORS.iter().position(|e| e.provider == p).unwrap_or(usize::MAX);
    let mut out: Vec<Resource> = merged.into_values().collect();
    for r in &mut out {
        r.make = makeable(r);
    }
    out.sort_by(|a, b| (order(a.provider), kind_index(a), &a.name).cmp(&(order(b.provider), kind_index(b), &b.name)));
    out.truncate(MAX_RESOURCES);
    out
}

/// The providers and the services that only the resources show (Terraform with no SDK in the
/// code, for example), added to what the code calls.
pub fn add_providers(found: &mut Vec<ProviderUse>, resources: &[Resource]) {
    for r in resources.iter().filter(|r| r.sure != Certainty::Guess) {
        let i = match found.iter().position(|p| p.provider == r.provider) {
            Some(i) => i,
            None => {
                found.push(ProviderUse { provider: r.provider, ..Default::default() });
                found.len() - 1
            }
        };
        let p = &mut found[i];
        if !p.services.iter().any(|s| s.name == r.service) {
            p.services.push(Evidence { name: r.service.to_owned(), file: r.file.clone() });
            p.services.sort_by(|a, b| a.name.cmp(&b.name));
        }
        if !p.files.contains(&r.file) && p.files.len() < 12 {
            p.files.push(r.file.clone());
        }
    }
    found.sort_by_key(|p| p.provider);
}

// ---- Making them -------------------------------------------------------------------------------

/// One request to a local cloud that makes one resource. `path` and `body` may hold `$project`,
/// the project of the local Google Cloud.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Call {
    pub method: &'static str,
    pub path: String,
    /// The service that the local AWS reads from the header `Authorization` (it checks no
    /// signature): "s3", "sqs".
    pub sig: Option<&'static str>,
    pub headers: Vec<(&'static str, String)>,
    pub body: String,
}

fn aws_json(sig: &'static str, target: &str, version: &str, body: Value) -> Call {
    Call {
        method: "POST",
        path: "/".to_owned(),
        sig: Some(sig),
        headers: vec![("X-Amz-Target", target.to_owned()), ("Content-Type", format!("application/x-amz-json-{version}"))],
        body: body.to_string(),
    }
}

fn plain_call(method: &'static str, path: String, sig: Option<&'static str>, headers: Vec<(&'static str, String)>, body: String) -> Call {
    Call { method, path, sig, headers, body }
}

const AZ_VERSION: (&str, &str) = ("x-ms-version", "2021-12-02");

fn service_bus_entry(what: &str) -> String {
    format!(
        "<entry xmlns=\"http://www.w3.org/2005/Atom\"><content type=\"application/xml\"><{what} xmlns=\"http://schemas.microsoft.com/netservices/2010/10/servicebus/connect\"/></content></entry>"
    )
}

/// The request that makes a resource, when Moss can make it.
pub fn call_of(r: &Resource, project: &str) -> Option<Call> {
    if !makeable(r) {
        return None;
    }
    let name = r.name.as_deref()?;
    let json_type = || vec![("Content-Type", "application/json".to_owned())];
    let az = |mut h: Vec<(&'static str, String)>| {
        h.insert(0, (AZ_VERSION.0, AZ_VERSION.1.to_owned()));
        h
    };
    let call = match (r.provider, r.service, r.kind) {
        ("aws", "S3", _) => plain_call("PUT", format!("/{name}"), Some("s3"), Vec::new(), String::new()),
        ("aws", "SQS", _) => {
            let fifo = if name.ends_with(".fifo") { "&Attribute.1.Name=FifoQueue&Attribute.1.Value=true" } else { "" };
            plain_call("GET", format!("/?Action=CreateQueue&QueueName={name}{fifo}"), Some("sqs"), Vec::new(), String::new())
        }
        ("aws", "SNS", _) => {
            let fifo = if name.ends_with(".fifo") { "&Attributes.entry.1.key=FifoTopic&Attributes.entry.1.value=true" } else { "" };
            plain_call("GET", format!("/?Action=CreateTopic&Name={name}{fifo}"), Some("sns"), Vec::new(), String::new())
        }
        ("aws", "DynamoDB", _) => {
            let hash = r.hash.clone().unwrap_or(Key { name: "id".to_owned(), kind: "S".to_owned() });
            let mut defs = vec![json!({ "AttributeName": hash.name, "AttributeType": hash.kind })];
            let mut schema = vec![json!({ "AttributeName": hash.name, "KeyType": "HASH" })];
            if let Some(range) = r.range.as_ref().filter(|k| k.name != hash.name) {
                defs.push(json!({ "AttributeName": range.name, "AttributeType": range.kind }));
                schema.push(json!({ "AttributeName": range.name, "KeyType": "RANGE" }));
            }
            let body = json!({ "TableName": name, "AttributeDefinitions": defs, "KeySchema": schema, "BillingMode": "PAY_PER_REQUEST" });
            aws_json("dynamodb", "DynamoDB_20120810.CreateTable", "1.0", body)
        }
        ("aws", "Secrets Manager", _) => aws_json("secretsmanager", "secretsmanager.CreateSecret", "1.1", json!({ "Name": name, "SecretString": "local" })),
        ("aws", "SSM", _) => aws_json("ssm", "AmazonSSM.PutParameter", "1.1", json!({ "Name": name, "Value": "local", "Type": "String" })),
        ("aws", "Kinesis", _) => aws_json("kinesis", "Kinesis_20131202.CreateStream", "1.1", json!({ "StreamName": name, "ShardCount": 1 })),
        ("aws", "EventBridge", _) => aws_json("events", "AWSEvents.CreateEventBus", "1.1", json!({ "Name": name })),
        ("gcp", "Cloud Storage", _) => plain_call("POST", format!("/storage/v1/b?project={project}"), None, json_type(), json!({ "name": name }).to_string()),
        ("gcp", "Pub/Sub", "topic") => plain_call("PUT", format!("/v1/projects/{project}/topics/{name}"), None, json_type(), "{}".to_owned()),
        ("gcp", "Pub/Sub", "subscription") => {
            let topic = r.topic.as_deref()?;
            let body = json!({ "topic": format!("projects/{project}/topics/{topic}") }).to_string();
            plain_call("PUT", format!("/v1/projects/{project}/subscriptions/{name}"), None, json_type(), body)
        }
        ("gcp", "Secret Manager", _) => {
            plain_call("POST", format!("/v1/projects/{project}/secrets?secretId={name}"), None, json_type(), json!({ "replication": { "automatic": {} } }).to_string())
        }
        ("azure", "Blob Storage", _) => plain_call("PUT", format!("/devstoreaccount1/{name}?restype=container"), None, az(Vec::new()), String::new()),
        ("azure", "Queue Storage", _) => plain_call("PUT", format!("/devstoreaccount1-queue/{name}"), None, az(Vec::new()), String::new()),
        ("azure", "Table Storage", _) => plain_call(
            "POST",
            "/devstoreaccount1-table/Tables".to_owned(),
            None,
            az(vec![("Content-Type", "application/json".to_owned()), ("Accept", "application/json;odata=nometadata".to_owned())]),
            json!({ "TableName": name }).to_string(),
        ),
        ("azure", "Service Bus", "queue") => plain_call(
            "PUT",
            format!("/{name}?api-version=2021-05"),
            None,
            vec![("Content-Type", "application/atom+xml".to_owned())],
            service_bus_entry("QueueDescription"),
        ),
        ("azure", "Service Bus", "topic") => plain_call(
            "PUT",
            format!("/{name}?api-version=2021-05"),
            None,
            vec![("Content-Type", "application/atom+xml".to_owned())],
            service_bus_entry("TopicDescription"),
        ),
        _ => return None,
    };
    Some(call)
}

/// The header that routes a request of the local AWS to its service.
fn aws_sig(service: &str) -> String {
    format!("AWS4-HMAC-SHA256 Credential=local/20260101/{AWS_REGION}/{service}/aws4_request, SignedHeaders=host, Signature=0")
}

/// What an answer means: "made", "there" (it was there already) or "failed". The script of
/// `init_script` reads answers the same way.
pub fn outcome(status: u16, body: &str) -> &'static str {
    let b = body.to_ascii_lowercase();
    if (200..300).contains(&status) {
        "made"
    } else if status == 409 || b.contains("already exists") || b.contains("alreadyexists") || b.contains("resourceinuse") {
        "there"
    } else {
        "failed"
    }
}

/// What happened to one resource.
#[derive(Debug, Clone, Serialize)]
pub struct Made {
    pub service: &'static str,
    pub kind: &'static str,
    pub name: String,
    pub state: &'static str,
    /// What the local cloud answered, when it failed.
    pub message: String,
}

/// The project of the local Google Cloud: `GOOGLE_CLOUD_PROJECT` of `.env.local`, else
/// `DEFAULT_PROJECT`.
pub fn project_of(tree: &Tree) -> String {
    let mut settings = Vec::new();
    if let Some(text) = tree.read(".env.local") {
        env_file(".env.local", &text, &mut settings);
    }
    settings
        .into_iter()
        .find(|s| s.key == "GOOGLE_CLOUD_PROJECT")
        .map(|s| s.value)
        .filter(|p| rx!(r"^[a-z][a-z0-9-]{4,29}$").is_match(p))
        .unwrap_or_else(|| DEFAULT_PROJECT.to_owned())
}

/// Make these resources in the local cloud of `e`, one request each, in order. Fails when the local
/// cloud does not answer on its port. Only 127.0.0.1 is called, with no proxy.
pub async fn make_all(e: &Emulator, todo: &[Resource], project: &str) -> Result<Vec<Made>> {
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(10))
        .build()
        .map_err(|err| EngineError::internal(format!("No HTTP client: {err}")))?;
    let base = format!("http://127.0.0.1:{}", e.port);
    let health = client.get(format!("{base}/_floci/health")).send().await;
    if !health.is_ok_and(|r| r.status().is_success()) {
        return Err(EngineError::unavailable(format!("{} does not answer on port {}. Start it first.", e.name, e.port)));
    }
    let mut out = Vec::new();
    for r in todo.iter().filter(|r| r.provider == e.provider) {
        let Some(call) = call_of(r, project) else { continue };
        let method = reqwest::Method::from_bytes(call.method.as_bytes()).unwrap_or(reqwest::Method::GET);
        let mut req = client.request(method, format!("{base}{}", call.path.replace("$project", project)));
        if let Some(s) = call.sig {
            req = req.header("Authorization", aws_sig(s));
        }
        for (k, v) in &call.headers {
            req = req.header(*k, v);
        }
        if call.method != "GET" {
            req = req.body(call.body.replace("$project", project));
        }
        let (state, message) = match req.send().await {
            Ok(resp) => {
                let status = resp.status().as_u16();
                let body = resp.text().await.unwrap_or_default();
                let state = outcome(status, &body);
                let message = if state == "failed" { format!("HTTP {status}: {}", clip_plain(&body, 300)) } else { String::new() };
                (state, message)
            }
            Err(_) => ("failed", "The local cloud did not answer.".to_owned()),
        };
        out.push(Made { service: r.service, kind: r.kind, name: r.name.clone().unwrap_or_default(), state, message });
    }
    Ok(out)
}

/// At most `max` characters of a text, with no control character.
fn clip_plain(text: &str, max: usize) -> String {
    text.chars().map(|c| if c.is_control() { ' ' } else { c }).take(max).collect()
}

// ---- The settings and the script that Moss proposes ---------------------------------------------

/// The value of a setting in the local cloud: a queue URL or an ARN of the local AWS when the
/// setting holds one ("…_QUEUE_URL", "…_ARN"), else the name.
fn local_value(r: &Resource, key: &str, name: &str, e: &Emulator) -> String {
    let t = upper_words(key);
    let last = t.last().map(String::as_str).unwrap_or("");
    if r.provider != "aws" {
        return name.to_owned();
    }
    match last {
        "URL" | "URI" if r.service == "SQS" => format!("http://localhost:{}/{AWS_ACCOUNT}/{name}", e.port),
        "ARN" => match r.service {
            "S3" => format!("arn:aws:s3:::{name}"),
            "SQS" => format!("arn:aws:sqs:{AWS_REGION}:{AWS_ACCOUNT}:{name}"),
            "SNS" => format!("arn:aws:sns:{AWS_REGION}:{AWS_ACCOUNT}:{name}"),
            "DynamoDB" => format!("arn:aws:dynamodb:{AWS_REGION}:{AWS_ACCOUNT}:table/{name}"),
            "Secrets Manager" => format!("arn:aws:secretsmanager:{AWS_REGION}:{AWS_ACCOUNT}:secret:{name}"),
            "Kinesis" => format!("arn:aws:kinesis:{AWS_REGION}:{AWS_ACCOUNT}:stream/{name}"),
            "EventBridge" => format!("arn:aws:events:{AWS_REGION}:{AWS_ACCOUNT}:event-bus/{name}"),
            _ => name.to_owned(),
        },
        _ => name.to_owned(),
    }
}

/// The settings of `.env.local` that point the code at the resources of the local cloud: each
/// setting that names a resource that Moss makes, once.
pub fn env_lines(resources: &[Resource], providers: &[&Emulator]) -> Vec<(String, String)> {
    let mut out: Vec<(String, String)> = Vec::new();
    for r in resources.iter().filter(|r| r.make) {
        let (Some(key), Some(name)) = (r.env.as_deref(), r.name.as_deref()) else { continue };
        let Some(e) = providers.iter().find(|e| e.provider == r.provider) else { continue };
        if out.iter().any(|(k, _)| k == key) {
            continue;
        }
        out.push((key.to_owned(), local_value(r, key, name, e)));
    }
    out
}

/// A text in single quotes for the shell, with `$project` left out of the quotes so the shell reads it.
fn sh_text(s: &str) -> String {
    s.split("$project").map(|part| format!("'{}'", part.replace('\'', "'\\''"))).collect::<Vec<_>>().join("\"$project\"")
}

/// A line of a comment: no control character can end it.
fn comment(text: &str) -> String {
    text.chars().map(|c| if c.is_control() { '?' } else { c }).collect()
}

fn source_words(from: &str) -> &'static str {
    match from {
        "terraform" => "Terraform",
        "cloudformation" => "CloudFormation",
        "serverless" => "serverless.yml",
        "cdk" => "AWS CDK",
        "call" => "a call of the SDK",
        "settings" => "settings",
        "env" => "a setting that the code reads",
        _ => "the SDK in use",
    }
}

/// `scripts/local-cloud-init.sh`: makes the resources that Moss can make in the local clouds of
/// `providers`. None when there are none.
pub fn init_script(resources: &[Resource], providers: &[&Emulator]) -> Option<Proposed> {
    let chosen: Vec<&Resource> = resources.iter().filter(|r| r.make && providers.iter().any(|e| e.provider == r.provider)).collect();
    if chosen.is_empty() {
        return None;
    }
    let uses = |p: &str| chosen.iter().any(|r| r.provider == p);
    let mut t = String::new();
    t.push_str("#!/bin/sh\n");
    t.push_str("# Moss: make the resources that your code needs in the local cloud: its buckets, queues, tables and more.\n");
    t.push_str("# Moss found them in your code and settings. Remove a line you do not need, or add one.\n");
    t.push_str("# Running it again is safe: what is there already stays as it is.\n");
    t.push_str("# Run it once the local cloud answers: sh scripts/local-cloud-init.sh\n");
    t.push_str("set -u\n\n");
    for e in providers.iter().filter(|e| uses(e.provider)) {
        t.push_str(&format!("{}=http://127.0.0.1:{}\n", e.service, e.port));
    }
    if uses("gcp") {
        t.push_str(&format!("project=\"${{GOOGLE_CLOUD_PROJECT:-{DEFAULT_PROJECT}}}\"\n"));
    }
    t.push_str("failed=0\n");
    t.push_str("answer=$(mktemp)\n");
    t.push_str("trap 'rm -f \"$answer\"' EXIT\n\n");
    if uses("aws") {
        t.push_str("# The local AWS reads the service from this header. It checks no signature.\n");
        t.push_str("sig() {\n");
        t.push_str(&format!("  echo \"Authorization: {}\"\n", aws_sig("$1")));
        t.push_str("}\n\n");
    }
    t.push_str("# create <what> <method> <url> <body> [curl options]: one request, then what happened.\n");
    t.push_str("create() {\n");
    t.push_str("  what=$1 method=$2 url=$3 body=$4\n");
    t.push_str("  shift 4\n");
    t.push_str("  if [ -n \"$body\" ]; then\n");
    t.push_str("    code=$(curl -sS -o \"$answer\" -w '%{http_code}' -X \"$method\" \"$@\" --data-binary \"$body\" \"$url\") || code=000\n");
    t.push_str("  elif [ \"$method\" = GET ]; then\n");
    t.push_str("    code=$(curl -sS -o \"$answer\" -w '%{http_code}' \"$@\" \"$url\") || code=000\n");
    t.push_str("  else\n");
    t.push_str("    code=$(curl -sS -o \"$answer\" -w '%{http_code}' -X \"$method\" -H 'Content-Length: 0' \"$@\" \"$url\") || code=000\n");
    t.push_str("  fi\n");
    t.push_str("  case \"$code\" in\n");
    t.push_str("    2??) echo \"Ready: $what\" ;;\n");
    t.push_str("    409) echo \"Already there: $what\" ;;\n");
    t.push_str("    *)\n");
    t.push_str("      if grep -qiE 'already ?exists|ResourceInUse' \"$answer\"; then\n");
    t.push_str("        echo \"Already there: $what\"\n");
    t.push_str("      else\n");
    t.push_str("        echo \"Not made: $what (HTTP $code) $(head -c 300 \"$answer\")\" >&2\n");
    t.push_str("        failed=1\n");
    t.push_str("      fi\n");
    t.push_str("      ;;\n");
    t.push_str("  esac\n");
    t.push_str("}\n");
    let mut provider = "";
    for r in &chosen {
        let Some(call) = call_of(r, "$project") else { continue };
        let Some(e) = providers.iter().find(|e| e.provider == r.provider) else { continue };
        if provider != r.provider {
            provider = r.provider;
            t.push_str(&format!("\n# {}\n", e.label));
        }
        let name = r.name.as_deref().unwrap_or("");
        let what = format!("{} {} {name}", r.service, r.kind);
        let place = if r.line > 0 { format!("{}:{}", r.file, r.line) } else { r.file.clone() };
        t.push_str(&format!("# {what}: from {}, {}\n", source_words(r.from), comment(&place)));
        let mut line = format!("create {} {} \"${}{}\" {}", sh_text(&what), call.method, e.service, call.path, sh_text(&call.body));
        if let Some(s) = call.sig {
            line.push_str(&format!(" -H \"$(sig {s})\""));
        }
        for (k, v) in &call.headers {
            line.push_str(&format!(" -H {}", sh_text(&format!("{k}: {v}"))));
        }
        t.push_str(&line);
        t.push('\n');
    }
    t.push_str("\nexit \"$failed\"\n");
    let count = chosen.len();
    let explain = vec![
        format!("Each create line sends one request to the local cloud on this Mac and makes one resource ({count} in all). Nothing reaches a real cloud."),
        "The comment above each line says where Moss found the name.".to_owned(),
        "Already there means an earlier run made it, so running the script again is safe.".to_owned(),
        "The names come from your files, and only the characters that each cloud allows are kept.".to_owned(),
        "scripts/run-local.sh runs this script once the local cloud answers.".to_owned(),
    ];
    Some(Proposed {
        path: "scripts/local-cloud-init.sh".to_owned(),
        text: t,
        why: "Makes the buckets, queues, tables and other resources that your code needs, in the local cloud.".to_owned(),
        explain,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::emulators::find;
    use crate::testkit::fixture;

    fn uses(provider: &'static str, services: &[&str]) -> ProviderUse {
        ProviderUse {
            provider,
            services: services.iter().map(|s| Evidence { name: (*s).to_owned(), file: "x".to_owned() }).collect(),
            ..Default::default()
        }
    }

    fn named<'a>(list: &'a [Resource], service: &str, name: &str) -> &'a Resource {
        list.iter()
            .find(|r| r.service == service && r.name.as_deref() == Some(name))
            .unwrap_or_else(|| panic!("no {service} {name} in {:#?}", list.iter().map(|r| (r.service, r.name.clone())).collect::<Vec<_>>()))
    }

    #[test]
    fn every_table_names_a_known_kind() {
        for (_, p, s, k, _) in TF.iter().chain(TF_MODULES).chain(CFN) {
            assert!(kind_of(p, s, k).is_some(), "{p} {s} {k}");
        }
        for (p, s, k, _) in CALLS {
            assert!(kind_of(p, s, k).is_some(), "{p} {s} {k}");
        }
        for (_, s, _, _) in CDK {
            assert!(first_kind("aws", s).is_some(), "{s}");
        }
        assert_eq!(call_patterns().len(), CALLS.len());
        assert_eq!(env_patterns().len(), ENV_READS.len());
    }

    #[test]
    fn values_name_their_resources() {
        let svc = |v: &str| read_value(v).map(|(n, k)| (n, k.map(|k| k.service)));
        assert_eq!(svc("arn:aws:sqs:eu-west-1:123456789012:orders"), Some(("orders".into(), Some("SQS"))));
        assert_eq!(svc("arn:aws:sns:us-east-1:123456789012:events.fifo"), Some(("events.fifo".into(), Some("SNS"))));
        assert_eq!(svc("arn:aws:sns:us-east-1:123:events:5f2c"), None);
        assert_eq!(svc("arn:aws:s3:::media/uploads/*"), Some(("media".into(), Some("S3"))));
        assert_eq!(svc("arn:aws:dynamodb:us-east-1:1:table/Orders/stream/2026"), Some(("Orders".into(), Some("DynamoDB"))));
        assert_eq!(svc("arn:aws:secretsmanager:us-east-1:1:secret:prod/db-AbC123"), Some(("prod/db".into(), Some("Secrets Manager"))));
        assert_eq!(svc("arn:aws:ssm:us-east-1:1:parameter/app/db/url"), Some(("/app/db/url".into(), Some("SSM"))));
        assert_eq!(svc("https://sqs.us-east-1.amazonaws.com/123456789012/jobs"), Some(("jobs".into(), Some("SQS"))));
        assert_eq!(svc("http://localhost:4566/000000000000/jobs"), Some(("jobs".into(), Some("SQS"))));
        assert_eq!(svc("gs://photos/2026/"), Some(("photos".into(), Some("Cloud Storage"))));
        assert_eq!(svc("projects/p1/subscriptions/worker"), Some(("worker".into(), Some("Pub/Sub"))));
        assert_eq!(svc("https://acct.blob.core.windows.net/files"), Some(("files".into(), Some("Blob Storage"))));
        assert_eq!(svc("https://uploads.s3.eu-west-1.amazonaws.com"), Some(("uploads".into(), Some("S3"))));
        assert_eq!(svc("postgres://u:p@localhost/db"), None);
        assert_eq!(svc("true"), None);
        assert_eq!(svc("8080"), None);
        assert_eq!(svc("orders"), Some(("orders".into(), None)));
        assert_eq!(unplaceholder("${QUEUE:orders}").as_deref(), Some("orders"));
        assert_eq!(unplaceholder("${QUEUE}"), None);
    }

    #[test]
    fn settings_read_by_their_words() {
        let aws = [uses("aws", &["S3", "SQS", "DynamoDB"])];
        let get = |k: &str, v: &str| setting(k, v, None, &aws).map(|r| (r.service, r.name.unwrap(), r.env));
        assert_eq!(get("ORDERS_QUEUE_URL", "https://sqs.us-east-1.amazonaws.com/123456789012/orders"), Some(("SQS", "orders".into(), Some("ORDERS_QUEUE_URL".into()))));
        assert_eq!(get("UPLOADS_BUCKET", "uploads"), Some(("S3", "uploads".into(), Some("UPLOADS_BUCKET".into()))));
        assert_eq!(get("app.aws.s3.bucket-name", "media"), Some(("S3", "media".into(), None)));
        assert_eq!(get("USERS_TABLE", "users"), Some(("DynamoDB", "users".into(), Some("USERS_TABLE".into()))));
        // Not resources: a broker, a property of a bucket, a database, a secret value.
        assert_eq!(get("KAFKA_TOPIC", "orders"), None);
        assert_eq!(get("S3_BUCKET_REGION", "eu-west-1"), None);
        assert_eq!(get("DB_TABLE", "users"), None);
        assert_eq!(get("JWT_SECRET", "abc"), None);
        assert_eq!(get("CONTAINER_NAME", "web"), None);
        // A topic, in a project that uses AWS: the topics of AWS. In a project with no cloud: nothing.
        assert_eq!(get("ALERTS_TOPIC", "alerts").map(|r| r.0), Some("SNS"));
        assert!(setting("ALERTS_TOPIC", "alerts", None, &[]).is_none());
        // A hint tells the service.
        assert_eq!(get("SNS_ALERTS_TOPIC", "alerts").map(|r| r.0), Some("SNS"));
        // Two services of queues in use: the setting must say which.
        let two = [uses("aws", &["SQS"]), uses("azure", &["Service Bus"])];
        assert!(setting("JOBS_QUEUE", "jobs", None, &two).is_none());
        assert_eq!(setting("AZURE_JOBS_QUEUE", "jobs", None, &two).map(|r| r.service), Some("Service Bus"));
        // A name made from a setting.
        let d = derived("ORDERS_QUEUE_URL", &aws).unwrap();
        assert_eq!((d.service, d.name.as_deref(), d.sure), ("SQS", Some("orders"), Certainty::Guess));
        assert_eq!(derived("S3_BUCKET_NAME", &aws).unwrap().name.as_deref(), Some("local-bucket"));
    }

    #[test]
    fn terraform_with_variables_modules_and_keys() {
        let f = fixture(&[
            (
                "infra/main.tf",
                r#"variable "env" {
  default = "dev"
}
locals { prefix = "shop-${var.env}" }

resource "aws_s3_bucket" "uploads" {
  bucket = "${local.prefix}-uploads" # the uploads
  tags = {
    Name = "x"
  }
}

resource "aws_sqs_queue" "jobs" {
  name = "jobs.fifo"
  fifo_queue = true
}

resource "aws_dynamodb_table" "orders" {
  name     = "orders"
  hash_key = "pk"
  range_key = "sk"
  attribute {
    name = "pk"
    type = "S"
  }
  attribute {
    name = "sk"
    type = "N"
  }
}

resource "google_pubsub_topic" "events" {
  name = "events"
}

resource "google_pubsub_subscription" "worker" {
  name  = "events-worker"
  topic = google_pubsub_topic.events.name
}

module "audit" {
  source = "terraform-aws-modules/sns/aws"
  name   = "audit"
}

resource "aws_lambda_function" "api" {
  function_name = var.missing
}
"#,
            ),
        ]);
        let list = predict(&f.tree, &[]);
        let b = named(&list, "S3", "shop-dev-uploads");
        assert_eq!((b.sure, b.from, b.line, b.make), (Certainty::Likely, "terraform", 6, true));
        assert_eq!(named(&list, "SQS", "jobs.fifo").sure, Certainty::Sure);
        let t = named(&list, "DynamoDB", "orders");
        assert_eq!(t.hash, Some(Key { name: "pk".into(), kind: "S".into() }));
        assert_eq!(t.range, Some(Key { name: "sk".into(), kind: "N".into() }));
        let s = named(&list, "Pub/Sub", "events-worker");
        assert_eq!((s.topic.as_deref(), s.make), (Some("events"), true));
        assert_eq!(named(&list, "SNS", "audit").sure, Certainty::Sure);
        let l = named(&list, "Lambda", "api");
        assert_eq!((l.sure, l.make), (Certainty::Guess, false));
        // A topic comes before its subscriptions.
        let ti = list.iter().position(|r| r.name.as_deref() == Some("events")).unwrap();
        let si = list.iter().position(|r| r.name.as_deref() == Some("events-worker")).unwrap();
        assert!(ti < si);
    }

    #[test]
    fn cloudformation_and_serverless() {
        let f = fixture(&[
            (
                "template.yaml",
                r#"AWSTemplateFormatVersion: "2010-09-09"
Parameters:
  Stage:
    Type: String
    Default: test
Resources:
  Media:
    Type: AWS::S3::Bucket
    Properties:
      BucketName: !Sub "media-${Stage}-${AWS::Region}"
  Jobs:
    Type: AWS::SQS::Queue
    Properties:
      FifoQueue: true
  Users:
    Type: AWS::Serverless::SimpleTable
    Properties:
      TableName: users
      PrimaryKey:
        Name: userId
        Type: String
"#,
            ),
            (
                "api/serverless.yml",
                r#"service: shop
provider:
  name: aws
  stage: ${opt:stage, 'beta'}
  environment:
    ORDERS_TABLE: !Ref OrdersTable
    EVENTS_TOPIC: ${self:service}-${sls:stage}-events
functions:
  hello:
    handler: handler.hello
    events:
      - s3: photos
      - sqs: arn:aws:sqs:us-east-1:123456789012:incoming
resources:
  Resources:
    OrdersTable:
      Type: AWS::DynamoDB::Table
      Properties:
        TableName: ${self:service}-orders-${sls:stage}
        AttributeDefinitions:
          - AttributeName: id
            AttributeType: S
        KeySchema:
          - AttributeName: id
            KeyType: HASH
"#,
            ),
        ]);
        let aws = [uses("aws", &["SNS"])];
        let list = predict(&f.tree, &aws);
        assert_eq!(named(&list, "S3", "media-test-us-east-1").sure, Certainty::Likely);
        let jobs = named(&list, "SQS", "Jobs.fifo");
        assert_eq!((jobs.sure, jobs.line), (Certainty::Guess, 11));
        assert_eq!(named(&list, "DynamoDB", "users").hash, Some(Key { name: "userId".into(), kind: "S".into() }));
        let orders = named(&list, "DynamoDB", "shop-orders-beta");
        assert_eq!((orders.from, orders.env.as_deref()), ("serverless", Some("ORDERS_TABLE")));
        assert_eq!(named(&list, "Lambda", "shop-beta-hello").sure, Certainty::Sure);
        assert_eq!(named(&list, "S3", "photos").sure, Certainty::Sure);
        assert_eq!(named(&list, "SQS", "incoming").from, "serverless");
        assert_eq!(named(&list, "SNS", "shop-beta-events").env.as_deref(), Some("EVENTS_TOPIC"));
    }

    #[test]
    fn code_calls_cdk_and_settings() {
        let f = fixture(&[
            (
                "src/store.ts",
                r#"import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { SQSClient } from "@aws-sdk/client-sqs";
const s3 = new S3Client({});
await s3.send(new PutObjectCommand({ Bucket: "invoices", Key: "a" }));
const queue = process.env.ORDERS_QUEUE_URL;
const table = process.env.SESSIONS_TABLE ?? "sessions";
"#,
            ),
            (
                "worker/app.py",
                "import boto3\nddb = boto3.resource('dynamodb')\nt = ddb.Table('ledger')\nname = os.getenv('AUDIT_BUCKET', 'audit-logs')\n",
            ),
            (
                "Service.java",
                "import io.awspring.cloud.sqs.annotation.SqsListener;\nclass S {\n  @SqsListener(\"payments\")\n  void on(String m) {}\n}\n",
            ),
            (
                "infra/stack.ts",
                r#"import * as cdk from "aws-cdk-lib";
import * as dynamodb from "aws-cdk-lib/aws-dynamodb";
new s3.Bucket(this, "AssetsBucket");
new dynamodb.Table(this, "Carts", {
  tableName: "carts",
  partitionKey: { name: "cartId", type: dynamodb.AttributeType.STRING },
  sortKey: { name: "at", type: dynamodb.AttributeType.NUMBER },
});
new sqs.Queue(this, "Dlq", { queueName: "dlq", fifo: true });
"#,
            ),
            (".env.example", "# Settings\nexport MEDIA_BUCKET=\"media-files\" # the media\nAWS_REGION=us-east-1\n"),
            ("config.py", "class Config:\n    S3_BUCKET_REGION = 'ap-southeast-1'\n    IMAGE_UPLOAD_S3_BUCKET: str = 'images-prod'\n"),
            ("Names.java", "class Names {\n  public static final String PAYMENTS_DLQ_QUEUE = \"payments-dlq\";\n}\n"),
            ("tool.rs", "// new s3.Bucket(this, \"FromRust\") with aws-cdk-lib\n"),
            ("src/test/java/OrdersTest.java", "class OrdersTest {\n  static final String ORDERS_QUEUE = \"test-orders\";\n}\n"),
            ("src/events.ts", "import { Kafka } from 'kafkajs';\nconst ALERTS_TOPIC = 'alerts-kafka';\n"),
            (".env.local", "UPLOADS_BUCKET=not-read\n"),
            ("node_modules/x/index.js", "await s3.send({ Bucket: \"vendored\" })\n"),
        ]);
        let clouds = sdks::detect_clouds(&f.tree);
        let list = predict(&f.tree, &clouds);
        let inv = named(&list, "S3", "invoices");
        assert_eq!((inv.from, inv.line, inv.sure), ("call", 4, Certainty::Sure));
        let q = named(&list, "SQS", "orders");
        assert_eq!((q.from, q.sure, q.env.as_deref()), ("env", Certainty::Guess, Some("ORDERS_QUEUE_URL")));
        assert_eq!(named(&list, "DynamoDB", "sessions").sure, Certainty::Likely);
        assert_eq!(named(&list, "DynamoDB", "ledger").from, "call");
        assert_eq!(named(&list, "S3", "audit-logs").env.as_deref(), Some("AUDIT_BUCKET"));
        assert_eq!(named(&list, "SQS", "payments").from, "call");
        assert_eq!(named(&list, "S3", "assets-bucket").sure, Certainty::Guess);
        let carts = named(&list, "DynamoDB", "carts");
        assert_eq!(carts.hash, Some(Key { name: "cartId".into(), kind: "S".into() }));
        assert_eq!(carts.range, Some(Key { name: "at".into(), kind: "N".into() }));
        assert_eq!(named(&list, "SQS", "dlq.fifo").from, "cdk");
        let images = named(&list, "S3", "images-prod");
        assert_eq!((images.from, images.line, images.env.as_deref()), ("settings", 3, None));
        assert_eq!(named(&list, "SQS", "payments-dlq").from, "settings");
        for absent in ["from-rust", "ap-southeast-1", "test-orders", "alerts-kafka"] {
            assert!(!list.iter().any(|r| r.name.as_deref() == Some(absent)), "{absent}");
        }
        assert!(is_test_path("a/__tests__/x.ts") && is_test_path("x.spec.ts") && is_test_path("pkg/x_test.go") && is_test_path("test_app.py"));
        assert!(!is_test_path("src/contest.py") && !is_test_path("src/latest/app.ts"));
        let media = named(&list, "S3", "media-files");
        assert_eq!((media.from, media.line), ("settings", 2));
        assert!(!list.iter().any(|r| matches!(r.name.as_deref(), Some("not-read" | "vendored" | "us-east-1"))));
    }

    #[test]
    fn a_service_with_no_name_is_one_guess_and_names_are_checked() {
        let f = fixture(&[("a.js", "const s = process.env.WEIRD_BUCKET;\n")]);
        let list = predict(&f.tree, &[uses("aws", &["SQS", "S3", "STS"])]);
        let sqs = list.iter().find(|r| r.service == "SQS").unwrap();
        assert_eq!((sqs.name.as_deref(), sqs.sure, sqs.make, sqs.from), (None, Certainty::Guess, false, "sdk"));
        // S3 has a name, so no entry with no name; STS has no resources.
        assert!(!list.iter().any(|r| r.service == "S3" && r.name.is_none()));
        assert!(!list.iter().any(|r| r.service == "STS"));
        assert!(named(&list, "S3", "weird").make);
        // Names that a cloud does not allow, or that a shell would read, are never made.
        let k = |p, s, kind| kind_of(p, s, kind).unwrap();
        let mut r = Resource::new(k("aws", "S3", "bucket"), Some("Has_Caps".into()), "call", "a", 1, Certainty::Sure);
        assert!(!makeable(&r));
        r.name = Some("ok-name".into());
        assert!(makeable(&r));
        assert!(!shown("a'b") && !shown("$(rm)") && !shown("a b") && !shown("a;b") && !shown("`x`") && !shown("a\"b"));
        let mut t = Resource::new(k("azure", "Table Storage", "table"), Some("orders-2".into()), "call", "a", 1, Certainty::Sure);
        assert!(!makeable(&t));
        t.name = Some("Orders2".into());
        assert!(makeable(&t));
    }

    #[test]
    fn calls_and_answers() {
        let k = |p, s, kind| kind_of(p, s, kind).unwrap();
        let mut table = Resource::new(k("aws", "DynamoDB", "table"), Some("orders".into()), "call", "a", 1, Certainty::Sure);
        table.make = true;
        let c = call_of(&table, "p").unwrap();
        assert_eq!((c.method, c.sig, c.path.as_str()), ("POST", Some("dynamodb"), "/"));
        let body: Value = serde_json::from_str(&c.body).unwrap();
        assert_eq!(body["KeySchema"], json!([{ "AttributeName": "id", "KeyType": "HASH" }]));
        let q = Resource::new(k("aws", "SQS", "queue"), Some("jobs.fifo".into()), "call", "a", 1, Certainty::Sure);
        assert_eq!(call_of(&q, "p").unwrap().path, "/?Action=CreateQueue&QueueName=jobs.fifo&Attribute.1.Name=FifoQueue&Attribute.1.Value=true");
        let mut sub = Resource::new(k("gcp", "Pub/Sub", "subscription"), Some("worker".into()), "call", "a", 1, Certainty::Sure);
        assert!(call_of(&sub, "p").is_none());
        sub.topic = Some("events".into());
        let c = call_of(&sub, "$project").unwrap();
        assert_eq!(c.path, "/v1/projects/$project/subscriptions/worker");
        assert_eq!(c.body, r#"{"topic":"projects/$project/topics/events"}"#);
        let lambda = Resource::new(k("aws", "Lambda", "function"), Some("api".into()), "call", "a", 1, Certainty::Sure);
        assert!(call_of(&lambda, "p").is_none());
        assert_eq!(outcome(201, ""), "made");
        assert_eq!(outcome(409, ""), "there");
        assert_eq!(outcome(400, r#"{"__type":"ResourceInUseException","message":"Stream already exists: clicks"}"#), "there");
        assert_eq!(outcome(400, r#"{"__type":"ParameterAlreadyExists"}"#), "there");
        assert_eq!(outcome(500, "boom"), "failed");
    }

    #[test]
    fn the_script_and_the_settings() {
        let k = |p, s, kind| kind_of(p, s, kind).unwrap();
        let mut list = vec![
            Resource::new(k("aws", "SQS", "queue"), Some("orders".into()), "env", "src/a.ts", 5, Certainty::Guess),
            Resource::new(k("aws", "SNS", "topic"), Some("alerts".into()), "terraform", "main.tf", 3, Certainty::Sure),
            Resource::new(k("gcp", "Pub/Sub", "topic"), Some("events".into()), "call", "b.py", 2, Certainty::Sure),
            Resource::new(k("aws", "Lambda", "function"), Some("api".into()), "terraform", "main.tf", 9, Certainty::Sure),
        ];
        list[0].env = Some("ORDERS_QUEUE_URL".into());
        list[1].env = Some("ALERTS_TOPIC_ARN".into());
        for r in &mut list {
            r.make = makeable(r);
        }
        let aws = find("aws").unwrap();
        let gcp = find("gcp").unwrap();
        let p = init_script(&list, &[aws]).unwrap();
        assert!(p.text.starts_with("#!/bin/sh\n") && p.text.ends_with("exit \"$failed\"\n"));
        assert!(p.text.contains("aws=http://127.0.0.1:4566\n") && !p.text.contains("gcp=") && !p.text.contains("project="));
        assert!(p.text.contains("create 'SQS queue orders' GET \"$aws/?Action=CreateQueue&QueueName=orders\" '' -H \"$(sig sqs)\"\n"));
        assert!(p.text.contains("# SQS queue orders: from a setting that the code reads, src/a.ts:5\n"));
        assert!(!p.text.contains("Lambda"));
        let both = init_script(&list, &[aws, gcp]).unwrap();
        assert!(both.text.contains("project=\"${GOOGLE_CLOUD_PROJECT:-moss-local}\"\n"));
        assert!(both.text.contains("create 'Pub/Sub topic events' PUT \"$gcp/v1/projects/$project/topics/events\" '{}' -H 'Content-Type: application/json'\n"));
        assert!(init_script(&list[3..], &[aws]).is_none());
        let lines = env_lines(&list, &[aws]);
        assert_eq!(
            lines,
            vec![
                ("ORDERS_QUEUE_URL".to_owned(), "http://localhost:4566/000000000000/orders".to_owned()),
                ("ALERTS_TOPIC_ARN".to_owned(), "arn:aws:sns:us-east-1:000000000000:alerts".to_owned()),
            ]
        );
        assert_eq!(sh_text(r#"{"topic":"projects/$project/topics/t"}"#), r#"'{"topic":"projects/'"$project"'/topics/t"}'"#);
        assert_eq!(comment("a\nb"), "a?b");
    }

    #[test]
    fn the_script_runs_in_sh() {
        // The script parses in sh, and each create line calls curl with the request of `call_of`.
        let k = |p, s, kind| kind_of(p, s, kind).unwrap();
        let mut list = vec![
            Resource::new(k("aws", "DynamoDB", "table"), Some("orders".into()), "call", "a", 1, Certainty::Sure),
            Resource::new(k("gcp", "Pub/Sub", "subscription"), Some("worker".into()), "call", "a", 1, Certainty::Sure),
        ];
        list[1].topic = Some("events".into());
        for r in &mut list {
            r.make = makeable(r);
        }
        let p = init_script(&list, &[find("aws").unwrap(), find("gcp").unwrap()]).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let bin = dir.path().join("bin");
        std::fs::create_dir(&bin).unwrap();
        // A curl that writes its arguments, one a line, and answers 201.
        let fake = bin.join("curl");
        std::fs::write(&fake, "#!/bin/sh\nfor a in \"$@\"; do printf '%s\\n' \"$a\" >> \"$LOG\"; done\necho '--' >> \"$LOG\"\nprintf 201\n").unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&fake, std::fs::Permissions::from_mode(0o755)).unwrap();
        let script = dir.path().join("init.sh");
        std::fs::write(&script, &p.text).unwrap();
        let log = dir.path().join("log");
        let out = std::process::Command::new("/bin/sh")
            .arg(&script)
            .env("PATH", format!("{}:/usr/bin:/bin", bin.display()))
            .env("LOG", &log)
            .env("GOOGLE_CLOUD_PROJECT", "demo-project")
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(out.status.success(), "{stdout} {}", String::from_utf8_lossy(&out.stderr));
        assert!(stdout.contains("Ready: DynamoDB table orders") && stdout.contains("Ready: Pub/Sub subscription worker"), "{stdout}");
        let args = std::fs::read_to_string(&log).unwrap();
        let table = call_of(&list[0], "p").unwrap();
        assert!(args.contains(&format!("{}\n", table.body)), "{args}");
        assert!(args.contains(&format!("Authorization: {}\n", aws_sig("dynamodb"))));
        assert!(args.contains("http://127.0.0.1:4588/v1/projects/demo-project/subscriptions/worker\n"));
        assert!(args.contains("{\"topic\":\"projects/demo-project/topics/events\"}\n"));
    }

    #[test]
    fn the_project_and_new_providers() {
        let f = fixture(&[(".env.local", "GOOGLE_CLOUD_PROJECT=demo-project\n")]);
        assert_eq!(project_of(&f.tree), "demo-project");
        let f = fixture(&[(".env.local", "GOOGLE_CLOUD_PROJECT=$(rm -rf)\n")]);
        assert_eq!(project_of(&f.tree), DEFAULT_PROJECT);
        let k = kind_of("gcp", "Cloud Storage", "bucket").unwrap();
        let mut found = vec![uses("aws", &["S3"])];
        add_providers(&mut found, &[Resource::new(k, Some("b".into()), "terraform", "main.tf", 1, Certainty::Sure)]);
        assert_eq!(found.iter().map(|p| p.provider).collect::<Vec<_>>(), vec!["aws", "gcp"]);
        assert_eq!(found[1].services[0].name, "Cloud Storage");
    }
}
