//! The data of Gauge, a port of `services/gauge/src/types.ts` of Rumi.
//!
//! The screens of Moss read these as JSON, so the names of the fields (camelCase) and the values of
//! the enums (the strings of Rumi) stay as they are. All paths are paths of the project ("api/server.ts").
//! Lines start at 1. An optional field that is `None` is left out of the JSON, as Rumi leaves out
//! an `undefined` field.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// A file of the project, as the reader got it.
#[derive(Debug, Clone)]
pub struct CodeFile {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CodeLanguage {
    Ts,
    Js,
    Python,
    Java,
    Go,
}

/// Where a number comes from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Measured,
    Code,
    Input,
    Assumed,
}

/// How a cost grows: "ok" stays flat, "grows" grows with n, "heavy" grows faster than n, or has no limit.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Tone {
    Ok,
    Grows,
    Heavy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EstimateKind {
    Function,
    Method,
    Class,
    Component,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Estimate {
    pub name: String,
    pub kind: EstimateKind,
    pub language: CodeLanguage,
    pub file: String,
    pub line: u32,
    /// Big-O of the time, for example "O(n·m)".
    pub time: String,
    /// Big-O of the extra space, or "no limit" for a store that only grows.
    pub space: String,
    pub time_tone: Tone,
    pub space_tone: Tone,
    pub why: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
    pub hot_line: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum RiskKind {
    #[serde(rename = "blocks-event-loop")]
    BlocksEventLoop,
    #[serde(rename = "blocks-thread")]
    BlocksThread,
    #[serde(rename = "lock-order")]
    LockOrder,
    #[serde(rename = "n-plus-one")]
    NPlusOne,
    #[serde(rename = "no-timeout")]
    NoTimeout,
    #[serde(rename = "pool-edge")]
    PoolEdge,
    #[serde(rename = "no-limit")]
    NoLimit,
    #[serde(rename = "unbounded-threads")]
    UnboundedThreads,
    #[serde(rename = "reads-all-rows")]
    ReadsAllRows,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    High,
    Medium,
    Low,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Place {
    pub file: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Risk {
    pub kind: RiskKind,
    pub severity: Severity,
    pub language: CodeLanguage,
    pub file: String,
    pub line: u32,
    /// The second place, for "lock-order".
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other: Option<Place>,
    pub title: String,
    pub detail: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fix: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PoolKind {
    #[serde(rename = "event-loop")]
    EventLoop,
    #[serde(rename = "libuv")]
    Libuv,
    #[serde(rename = "thread-pool")]
    ThreadPool,
    #[serde(rename = "process-pool")]
    ProcessPool,
    #[serde(rename = "db-pool")]
    DbPool,
    #[serde(rename = "http-agent")]
    HttpAgent,
    #[serde(rename = "goroutines")]
    Goroutines,
    #[serde(rename = "workers")]
    Workers,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PoolUnit {
    Threads,
    Connections,
    Processes,
    Goroutines,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Pool {
    pub kind: PoolKind,
    pub name: String,
    /// The size, or null when the code sets no size (then `default_size` tells the runtime default).
    pub size: Option<u32>,
    /// `None` leaves the field out; `Some(None)` is a JSON null.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_size: Option<Option<u32>>,
    pub unit: PoolUnit,
    pub file: Option<String>,
    pub line: u32,
    pub source: Source,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Engine {
    Postgres,
    Mysql,
    Sqlite,
    Mongodb,
    Redis,
    Dynamodb,
    Elasticsearch,
    Kafka,
    Rabbitmq,
    Other,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Column {
    pub name: String,
    /// The type as the schema writes it.
    #[serde(rename = "type")]
    pub ty: String,
    /// Estimated bytes of one value.
    pub bytes: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Table {
    pub name: String,
    pub columns: Vec<Column>,
    /// Estimated bytes of one row, with the overhead of the engine.
    pub row_bytes: f64,
    pub file: String,
    pub line: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DataStore {
    pub engine: Engine,
    /// The client library and its version: "pg 8.11", "ioredis 5".
    pub client: String,
    pub pool: Option<u32>,
    pub purpose: String,
    pub file: String,
    pub line: u32,
    pub tables: Vec<Table>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum PartKind {
    Web,
    Api,
    Worker,
    Ios,
    Android,
    Desktop,
    Cli,
    Library,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Part {
    pub id: String,
    pub kind: PartKind,
    pub name: String,
    /// "Node 22", "Python 3.12", "Java 21", "Go 1.23", "React", "Swift".
    pub runtime: String,
    /// The folder of the part. "" for the root.
    pub dir: String,
    pub entry: Option<String>,
    pub port: Option<u32>,
    pub dockerfile: Option<String>,
    /// The environment variables that the code reads (names only).
    pub env: Vec<String>,
    /// The names of the env variables that look like secrets.
    pub secrets: Vec<String>,
    /// The data stores that this part uses (index into `GaugeCode::data`).
    pub uses: Vec<usize>,
    pub health: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Platforms {
    pub web: bool,
    pub ios: bool,
    pub android: bool,
    pub desktop: bool,
    pub server: bool,
}

/// The result of the read of the code.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct GaugeCode {
    pub files: u32,
    /// Files that Gauge did not read: too large, or too many.
    pub skipped: u32,
    pub languages: Vec<CodeLanguage>,
    pub estimates: Vec<Estimate>,
    pub risks: Vec<Risk>,
    pub pools: Vec<Pool>,
    pub data: Vec<DataStore>,
    pub parts: Vec<Part>,
    pub platforms: Platforms,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LoadInputs {
    pub users: f64,
    pub online_at_peak: f64,
    pub requests_per_user_minute: f64,
    pub data_per_user_month_kb: f64,
    pub growth_per_month: f64,
    pub headroom: f64,
}

/// What Moss measured on this computer for one part (from a run with Gauge).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Measured {
    pub part_id: String,
    pub cpu_ms_per_request: Option<f64>,
    pub memory_mb_per_request: Option<f64>,
    pub rest_mb: Option<f64>,
    pub threads: Option<f64>,
    pub how: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Machine {
    pub cores: u32,
    pub memory_gb: f64,
    /// "this Mac".
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct K8sSize {
    pub cpu: String,
    pub memory: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Autoscale {
    pub min: u32,
    pub max: u32,
    pub cpu_percent: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PartPlan {
    pub part_id: String,
    pub kind: PartKind,
    /// Requests a second at the peak (0 for a static web app).
    pub rps: f64,
    pub replicas: u32,
    /// vCPU of one replica.
    pub cpu: f64,
    /// Memory of one replica, in MB.
    pub memory_mb: f64,
    pub requests: K8sSize,
    pub limits: K8sSize,
    pub autoscale: Option<Autoscale>,
    /// The share of the capacity in use at the peak (0..1).
    pub load: f64,
    pub source: Source,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DataPlan {
    pub engine: Engine,
    pub rps: f64,
    pub vcpu: f64,
    pub memory_gb: f64,
    pub storage_gb_year: f64,
    /// Connections at the peak: replicas x pool.
    pub connections: f64,
    pub max_connections: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Cloud {
    Aws,
    Gcp,
    Azure,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudLine {
    /// "Kubernetes", "Postgres", "Redis", "Web".
    pub role: String,
    /// "EKS", "RDS", "ElastiCache", "S3 + CloudFront".
    pub service: String,
    /// "m7g.xlarge", "db.r7g.large".
    #[serde(rename = "type")]
    pub ty: String,
    pub count: u32,
    /// "4 vCPU · 16 GB each".
    pub detail: String,
    /// About a month, in USD, from the price table. Null when the table has no price.
    pub monthly_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudPlan {
    pub cloud: Cloud,
    pub lines: Vec<CloudLine>,
    pub monthly_usd: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LocalPlan {
    pub users: f64,
    pub machine: Machine,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Growth {
    pub users: f64,
    pub replicas: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoadPlan {
    pub inputs: LoadInputs,
    pub peak_rps: f64,
    pub vcpu: f64,
    pub memory_gb: f64,
    pub storage_gb_year: f64,
    pub parts: Vec<PartPlan>,
    pub data: Vec<DataPlan>,
    /// Keys "aws", "gcp", "azure".
    pub clouds: BTreeMap<Cloud, CloudPlan>,
    pub local: LocalPlan,
    /// Replicas of the busiest part for 1,000 to 1,000,000 users.
    pub growth: Vec<Growth>,
    pub warnings: Vec<String>,
    /// The date of the price table, for example "2026-10".
    pub prices_date: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeployFormat {
    Helm,
    Kustomize,
    Terraform,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployFile {
    pub path: String,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CheckKind {
    Secret,
    Health,
    Dockerfile,
    Port,
    Tls,
    Image,
    Migrations,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeployCheck {
    pub kind: CheckKind,
    pub severity: Severity,
    pub title: String,
    pub detail: String,
    pub part_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeployPlan {
    pub format: DeployFormat,
    pub cloud: Option<Cloud>,
    pub files: Vec<DeployFile>,
    pub checks: Vec<DeployCheck>,
}
