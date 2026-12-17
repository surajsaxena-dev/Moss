//! The load plan: what the parts of a project need for the users that you expect (`plan/load.ts` of
//! Rumi).
//!
//! Each step is one rule with plain numbers. A number comes from the code, from your input, from a
//! measure on this computer, or from `ASSUMED`. The comments show the numbers for one example: 200,000
//! users, 8% online at the peak, 5 requests a minute, and an API in Node.

use super::clouds::cloud_plans;
use super::prices::PRICES;
use super::util::{
    ceil_safe, engine_name, is_server_kind, is_sql_server, js_round, label_of, num_text, owner_of, round_down2, round_up_to, round1, round2,
};
use crate::gauge::types::{
    Autoscale, DataPlan, DataStore, Engine, Estimate, EstimateKind, GaugeCode, K8sSize, LoadInputs, LoadPlan, LocalPlan, Machine,
    Measured, Part, PartKind, PartPlan, PoolKind, Risk, RiskKind, Source, Table,
};
use regex::{Regex, RegexBuilder};
use std::sync::LazyLock;

pub use super::util::{format_rate, format_rows, format_users};

pub const DEFAULT_INPUTS: LoadInputs = LoadInputs {
    users: 10_000.0,
    online_at_peak: 0.08,
    requests_per_user_minute: 5.0,
    data_per_user_month_kb: 40.0,
    growth_per_month: 0.05,
    headroom: 0.4,
};

/// The runtimes that have their own assumed numbers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RuntimeKey {
    Node,
    Python,
    Java,
    Go,
    Other,
}

/// A number for each runtime.
#[derive(Debug, Clone, Copy)]
pub struct PerRuntime {
    pub node: f64,
    pub python: f64,
    pub java: f64,
    pub go: f64,
    pub other: f64,
}

impl PerRuntime {
    pub fn get(&self, key: RuntimeKey) -> f64 {
        match key {
            RuntimeKey::Node => self.node,
            RuntimeKey::Python => self.python,
            RuntimeKey::Java => self.java,
            RuntimeKey::Go => self.go,
            RuntimeKey::Other => self.other,
        }
    }
}

/// The numbers that Gauge uses when it has no measure.
#[derive(Debug, Clone, Copy)]
pub struct Assumptions {
    /// CPU time of one request, in ms.
    pub cpu_ms_per_request: PerRuntime,
    /// Memory of one process at rest, in MB.
    pub rest_mb: PerRuntime,
    /// Extra memory for one request in flight, in MB.
    pub mb_per_request: PerRuntime,
    /// The least memory that Gauge asks for one replica, in MB.
    pub min_memory_mb: PerRuntime,
    /// The average time of one request, in seconds.
    pub latency_seconds: f64,
    /// Database queries of one API request.
    pub db_queries_per_request: f64,
    /// More queries when the code runs a query in a loop.
    pub n_plus_one_factor: f64,
    /// The jobs of a worker, as a share of the API requests.
    pub worker_share: f64,
    /// The CPU request of one replica, in vCPU.
    pub replica_cpu: f64,
    /// The CPU limit of one replica, in vCPU.
    pub replica_cpu_limit: f64,
    pub min_replicas: f64,
    /// Spare memory on top of the estimate.
    pub memory_factor: f64,
    /// The memory limit, as a factor of the memory request.
    pub memory_limit_factor: f64,
    /// Memory sizes are a multiple of this, in MB.
    pub memory_step_mb: f64,
    pub autoscale_cpu_percent: u32,
    /// Connections of one replica when the code sets no pool size.
    pub default_pool: f64,
    /// Simple SQL queries that one vCPU of a database answers in one second.
    pub sql_queries_per_vcpu_second: f64,
    /// Indexes take this share on top of the data.
    pub index_share: f64,
    /// The share of the data that a database keeps in memory.
    pub working_set_share: f64,
    pub sql_memory_gb_min: f64,
    pub sql_memory_gb_max: f64,
    /// Each connection of Postgres is a process, so Gauge plans at most this many for each vCPU.
    pub connections_per_vcpu: f64,
    /// Gauge warns when the pools at the most replicas take more than this share of the connections.
    pub pool_edge_share: f64,
    /// The size of one job in a queue, in KB.
    pub queue_job_kb: f64,
    /// A queue holds this many seconds of jobs.
    pub queue_hold_seconds: f64,
    /// A cache holds this much for each online user, in KB.
    pub cache_kb_per_online_user: f64,
    /// Connections of one replica to Redis or another store, when the code sets no pool.
    pub store_connections_per_replica: f64,
    pub redis_max_connections: f64,
    pub other_max_connections: f64,
    /// Memory of a data store at rest on this computer, in MB.
    pub store_rest_mb_sql: f64,
    pub store_rest_mb_redis: f64,
    pub store_rest_mb_other: f64,
}

/// The assumed numbers. A typical request of an API reads and writes a few rows and makes JSON. The
/// CPU times keep the order Go < Java < Node < Python.
pub const ASSUMED: Assumptions = Assumptions {
    cpu_ms_per_request: PerRuntime { node: 2.4, python: 4.5, java: 1.8, go: 0.9, other: 3.0 },
    rest_mb: PerRuntime { node: 120.0, python: 150.0, java: 400.0, go: 40.0, other: 150.0 },
    mb_per_request: PerRuntime { node: 0.6, python: 1.5, java: 1.0, go: 0.3, other: 1.0 },
    min_memory_mb: PerRuntime { node: 512.0, python: 512.0, java: 512.0, go: 256.0, other: 512.0 },
    latency_seconds: 0.1,
    db_queries_per_request: 3.0,
    n_plus_one_factor: 1.5,
    worker_share: 0.08,
    replica_cpu: 0.75,
    replica_cpu_limit: 1.0,
    min_replicas: 2.0,
    memory_factor: 1.3,
    memory_limit_factor: 1.5,
    memory_step_mb: 64.0,
    autoscale_cpu_percent: 65,
    default_pool: 10.0,
    sql_queries_per_vcpu_second: 5000.0,
    index_share: 0.3,
    working_set_share: 0.1,
    sql_memory_gb_min: 8.0,
    sql_memory_gb_max: 64.0,
    connections_per_vcpu: 100.0,
    pool_edge_share: 0.8,
    queue_job_kb: 2.0,
    queue_hold_seconds: 3600.0,
    cache_kb_per_online_user: 20.0,
    store_connections_per_replica: 2.0,
    redis_max_connections: 10_000.0,
    other_max_connections: 1000.0,
    store_rest_mb_sql: 512.0,
    store_rest_mb_redis: 64.0,
    store_rest_mb_other: 256.0,
};

/// The user counts of "How it grows".
const GROWTH_USERS: [f64; 7] = [1e3, 1e4, 5e4, 1e5, 2e5, 5e5, 1e6];

fn re(pattern: &str) -> Regex {
    // The patterns of this file are fixed. A bad one would be a bug that the tests find.
    Regex::new(pattern).unwrap_or_else(|_| Regex::new("$^").unwrap_or_else(|_| unreachable!()))
}

static NODE_RE: LazyLock<Regex> = LazyLock::new(|| re(r"\bnode\b|javascript|typescript"));
static JAVA_RE: LazyLock<Regex> = LazyLock::new(|| re(r"\bjava\b|\bjvm\b"));
static GO_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^go\b|\bgo \d|\bgolang\b"));
static QUEUE_RE: LazyLock<Regex> = LazyLock::new(|| re(r"queue|job|task|mail|stream|worker"));
static CACHE_RE: LazyLock<Regex> = LazyLock::new(|| re(r"cache|session"));
static LOOP_REQUEST_RE: LazyLock<Regex> = LazyLock::new(|| RegexBuilder::new(r"request in a loop").case_insensitive(true).build().unwrap_or_else(|_| re("$^")));
static LEAD_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^([A-Za-z_$][\w$.]*) (?:reads|calls|runs|blocks|starts)\b"));
static IDENT_RE: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z_$][\w$.]*$"));
static NAMED_RE: LazyLock<Regex> = LazyLock::new(|| RegexBuilder::new(r#"reads all rows of ([\w."`\[\]]+)"#).case_insensitive(true).build().unwrap_or_else(|_| re("$^")));

/// The runtime of a part, from its runtime text ("Node 22", "Go 1.23").
pub fn runtime_key(runtime: &str) -> RuntimeKey {
    let text = runtime.to_lowercase();
    if NODE_RE.is_match(&text) {
        RuntimeKey::Node
    } else if text.contains("python") {
        RuntimeKey::Python
    } else if JAVA_RE.is_match(&text) {
        RuntimeKey::Java
    } else if GO_RE.is_match(&text) {
        RuntimeKey::Go
    } else {
        RuntimeKey::Other
    }
}

/// Requests a second at the peak: users x online at the peak x requests in a minute / 60.
pub fn peak_rps_of(inputs: &LoadInputs) -> f64 {
    (inputs.users * inputs.online_at_peak * inputs.requests_per_user_minute) / 60.0
}

// ---------------------------------------------------------------------------
// The plan
// ---------------------------------------------------------------------------

/// One part with the numbers that Gauge used for it.
struct PartWork<'a> {
    part: &'a Part,
    plan: PartPlan,
    /// Requests (or jobs) a second at the peak, with all digits.
    rps: f64,
    /// The share of the peak requests that this part takes.
    share: f64,
    cpu_ms: f64,
    rest_mb: f64,
    mb_per_request: f64,
}

struct StoreUser {
    /// The index of the part in the list of works.
    work: usize,
    pool: f64,
}

/// One data store with the parts that use it.
struct StoreWork<'a> {
    store: &'a DataStore,
    plan: DataPlan,
    users: Vec<StoreUser>,
    /// Queries for one request of a user (SQL only).
    queries_per_request: f64,
}

pub fn plan_load(code: &GaugeCode, inputs: &LoadInputs, measured: &[Measured], machine: &Machine) -> LoadPlan {
    let input = clean_inputs(inputs);

    // Step 1. Requests a second at the peak: 200,000 x 0.08 x 5 / 60 = 1,333.
    let peak_rps = peak_rps_of(&input);

    // Step 2. Each part. API parts share the peak. A worker gets 8% of it as jobs. Web, mobile,
    // desktop, CLI and library parts need no server CPU.
    let api_count = code.parts.iter().filter(|p| p.kind == PartKind::Api).count();
    let work: Vec<PartWork> = code.parts.iter().map(|part| plan_part(part, &input, measured, peak_rps, api_count)).collect();

    // Step 3. Each data store.
    let n_plus_one = code.risks.iter().any(|r| r.kind == RiskKind::NPlusOne);
    let stores: Vec<StoreWork> =
        code.data.iter().enumerate().map(|(index, store)| plan_store(store, index, code, &input, &work, peak_rps, n_plus_one)).collect();

    // Step 4. Totals. vCPU counts the CPU limit of each replica.
    let servers: Vec<&PartWork> = work.iter().filter(|w| is_server_kind(w.part.kind)).collect();
    let vcpu = round1(sum(servers.iter().map(|w| f64::from(w.plan.replicas) * ASSUMED.replica_cpu_limit)));
    let app_memory_gb = sum(servers.iter().map(|w| f64::from(w.plan.replicas) * w.plan.memory_mb / 1024.0));
    let data: Vec<DataPlan> = stores.iter().map(|s| s.plan.clone()).collect();
    let memory_gb = round1(app_memory_gb + sum(data.iter().map(|d| d.memory_gb)));
    let storage_gb_year = sum(data.iter().map(|d| d.storage_gb_year));
    let parts: Vec<PartPlan> = work.iter().map(|w| w.plan.clone()).collect();

    LoadPlan {
        inputs: input,
        peak_rps: round1(peak_rps),
        vcpu,
        memory_gb,
        storage_gb_year,
        clouds: cloud_plans(&parts, &data, code),
        parts,
        data,
        local: LocalPlan { users: local_users(&work, &stores, &input, machine), machine: machine.clone() },
        growth: growth_of(&work, &input),
        warnings: warnings_of(code, &input, &work, &stores, peak_rps),
        prices_date: PRICES.date.to_owned(),
    }
}

fn clean_inputs(inputs: &LoadInputs) -> LoadInputs {
    let d = DEFAULT_INPUTS;
    LoadInputs {
        users: finite(inputs.users, d.users).max(0.0),
        online_at_peak: clamp(finite(inputs.online_at_peak, d.online_at_peak), 0.0, 1.0),
        requests_per_user_minute: finite(inputs.requests_per_user_minute, d.requests_per_user_minute).max(0.0),
        data_per_user_month_kb: finite(inputs.data_per_user_month_kb, d.data_per_user_month_kb).max(0.0),
        growth_per_month: clamp(finite(inputs.growth_per_month, d.growth_per_month), 0.0, 1.0),
        headroom: clamp(finite(inputs.headroom, d.headroom), 0.0, 1.0),
    }
}

// ---------------------------------------------------------------------------
// Parts
// ---------------------------------------------------------------------------

fn share_of(kind: PartKind, api_count: usize) -> f64 {
    match kind {
        PartKind::Api if api_count > 0 => 1.0 / api_count as f64,
        PartKind::Worker => ASSUMED.worker_share,
        _ => 0.0,
    }
}

fn plan_part<'a>(part: &'a Part, input: &LoadInputs, measured: &[Measured], peak_rps: f64, api_count: usize) -> PartWork<'a> {
    let runtime = runtime_key(&part.runtime);
    if !is_server_kind(part.kind) {
        // A static web app goes to a CDN. The other kinds do not run on a server.
        return PartWork { part, plan: static_plan(part), rps: 0.0, share: 0.0, cpu_ms: 0.0, rest_mb: 0.0, mb_per_request: 0.0 };
    }

    // A measure on this computer wins over the assumed number.
    let measure = measured.iter().find(|m| m.part_id == part.id);
    let cpu_measured = positive(measure.and_then(|m| m.cpu_ms_per_request));
    let rest_measured = positive(measure.and_then(|m| m.rest_mb));
    let flight_measured = positive(measure.and_then(|m| m.memory_mb_per_request));
    let cpu_ms = cpu_measured.unwrap_or_else(|| ASSUMED.cpu_ms_per_request.get(runtime));
    let rest_mb = rest_measured.unwrap_or_else(|| ASSUMED.rest_mb.get(runtime));
    let mb_per_request = flight_measured.unwrap_or_else(|| ASSUMED.mb_per_request.get(runtime));
    let measured_any = cpu_measured.is_some() || rest_measured.is_some() || flight_measured.is_some();
    let source = if measured_any { Source::Measured } else { Source::Assumed };

    let share = share_of(part.kind, api_count);
    let rps = peak_rps * share;
    let (needed, replicas) = size_replicas(rps, cpu_ms, input.headroom);

    // Memory of one replica = memory at rest + requests in flight x MB of one request, x 1.3, in steps
    // of 64 MB. In flight = requests a second of one replica x the latency: (120 + 222 x 0.1 x 0.6) x
    // 1.3 = 173 MB. Gauge never asks for less than 512 MB (256 MB for Go), for spikes and for the
    // garbage collector.
    let in_flight = (rps / replicas) * ASSUMED.latency_seconds;
    let raw_mb = (rest_mb + in_flight * mb_per_request) * ASSUMED.memory_factor;
    let memory_mb = ASSUMED.min_memory_mb.get(runtime).max(round_up_to(raw_mb, ASSUMED.memory_step_mb));
    // The limit is 1.5 times the request: 512 MB gives 768 MB.
    let limit_mb = round_up_to(memory_mb * ASSUMED.memory_limit_factor, ASSUMED.memory_step_mb);

    // The autoscaler goes from half the replicas (at least 2) to 1.6 times the replicas (at least 2
    // more). 6 replicas gives 3 to 10, at 65% CPU.
    let autoscale = Autoscale {
        min: ASSUMED.min_replicas.max(ceil_safe(replicas / 2.0)) as u32,
        max: (replicas + 2.0).max(ceil_safe(replicas * 1.6)) as u32,
        cpu_percent: ASSUMED.autoscale_cpu_percent,
    };

    let plan = PartPlan {
        part_id: part.id.clone(),
        kind: part.kind,
        rps: round1(rps),
        replicas: replicas as u32,
        cpu: ASSUMED.replica_cpu,
        memory_mb,
        requests: K8sSize { cpu: cpu_text(ASSUMED.replica_cpu), memory: format!("{}Mi", num_text(memory_mb)) },
        limits: K8sSize { cpu: cpu_text(ASSUMED.replica_cpu_limit), memory: format!("{}Mi", num_text(limit_mb)) },
        autoscale: Some(autoscale),
        // Load at the peak = needed vCPU / (replicas x 0.75): 3.2 / 4.5 = 71%.
        load: round2(needed / (replicas * ASSUMED.replica_cpu)),
        source,
    };
    PartWork { part, plan, rps, share, cpu_ms, rest_mb, mb_per_request }
}

/// Replicas for a load. Needed vCPU = requests a second x CPU ms / 1000: 1,333 x 2.4 / 1000 = 3.2.
/// Replicas = needed x (1 + headroom) / 0.75 vCPU of one replica, at least 2: 3.2 x 1.4 / 0.75 = 5.97,
/// so 6. Gives `(needed, replicas)`.
fn size_replicas(rps: f64, cpu_ms: f64, headroom: f64) -> (f64, f64) {
    let needed = (rps * cpu_ms) / 1000.0;
    let replicas = ASSUMED.min_replicas.max(ceil_safe((needed * (1.0 + headroom)) / ASSUMED.replica_cpu));
    (needed, replicas)
}

fn static_plan(part: &Part) -> PartPlan {
    PartPlan {
        part_id: part.id.clone(),
        kind: part.kind,
        rps: 0.0,
        replicas: 0,
        cpu: 0.0,
        memory_mb: 0.0,
        requests: K8sSize { cpu: "0".into(), memory: "0Mi".into() },
        limits: K8sSize { cpu: "0".into(), memory: "0Mi".into() },
        autoscale: None,
        load: 0.0,
        source: Source::Code,
    }
}

/// A Kubernetes CPU quantity: 0.75 gives "750m", 1 gives "1".
fn cpu_text(vcpu: f64) -> String {
    if vcpu.fract() == 0.0 { num_text(vcpu) } else { format!("{}m", num_text(js_round(vcpu * 1000.0))) }
}

// ---------------------------------------------------------------------------
// Data stores
// ---------------------------------------------------------------------------

fn plan_store<'a>(
    store: &'a DataStore,
    index: usize,
    code: &GaugeCode,
    input: &LoadInputs,
    work: &[PartWork],
    peak_rps: f64,
    n_plus_one: bool,
) -> StoreWork<'a> {
    let sql = is_sql_server(store.engine) || store.engine == Engine::Sqlite;
    let users: Vec<StoreUser> = work
        .iter()
        .enumerate()
        .filter(|(_, w)| is_server_kind(w.part.kind) && w.part.uses.contains(&index))
        .map(|(i, w)| StoreUser { work: i, pool: if sql { sql_pool_of(w.part, store, code) } else { store_pool_of(store) } })
        .collect();

    // Connections at the peak = replicas x pool of each part that uses the store.
    let connections = sum(users.iter().map(|u| f64::from(work[u.work].plan.replicas) * u.pool));
    let user_rps = if users.is_empty() { peak_rps } else { sum(users.iter().map(|u| work[u.work].rps)) };
    let user_share = if users.is_empty() { 1.0 } else { sum(users.iter().map(|u| work[u.work].share)) };

    if sql {
        // Queries a second = requests a second x 3 queries, x 1.5 when the code runs a query in a
        // loop: (1,333 + 107) x 3 x 1.5 = 6,480.
        let factor = ASSUMED.db_queries_per_request * if n_plus_one { ASSUMED.n_plus_one_factor } else { 1.0 };
        let rps = user_rps * factor;
        let storage = storage_gb_year_of(input);
        if store.engine == Engine::Sqlite {
            // SQLite is a file in the app: it has no server of its own.
            let plan = data_plan(store, rps, 0.0, 0.0, storage, 0.0, 0.0);
            return StoreWork { store, plan, users, queries_per_request: user_share * factor };
        }
        // vCPU = queries a second / 5,000 x (1 + headroom), at least 2: 6,480 / 5,000 x 1.4 = 1.8, so 2.
        let vcpu = 2f64.max(ceil_safe((rps / ASSUMED.sql_queries_per_vcpu_second) * (1.0 + input.headroom)));
        let memory_gb = working_set_gb(storage);
        let max_connections = sql_max_connections(store, memory_gb, vcpu);
        let plan = data_plan(store, rps, vcpu, memory_gb, storage, connections, max_connections);
        return StoreWork { store, plan, users, queries_per_request: user_share * factor };
    }

    if store.engine == Engine::Redis {
        let plan = redis_plan(store, &users, work, input, peak_rps, connections);
        return StoreWork { store, plan, users, queries_per_request: 0.0 };
    }

    // Other engines get a minimal plan: 2 vCPU and 8 GB. Stores of documents or of search data also
    // keep the data of one year.
    let keeps_data = matches!(store.engine, Engine::Mongodb | Engine::Dynamodb | Engine::Elasticsearch);
    let plan = data_plan(
        store,
        user_rps,
        2.0,
        8.0,
        if keeps_data { storage_gb_year_of(input) } else { 0.0 },
        connections,
        ASSUMED.other_max_connections,
    );
    StoreWork { store, plan, users, queries_per_request: 0.0 }
}

fn data_plan(store: &DataStore, rps: f64, vcpu: f64, memory_gb: f64, storage_gb_year: f64, connections: f64, max_connections: f64) -> DataPlan {
    DataPlan { engine: store.engine, rps: round1(rps), vcpu, memory_gb, storage_gb_year, connections, max_connections }
}

/// Data of one year = users x (1 + growth)^12 x KB of one user in a month x 12 months. Indexes add 30%.
/// The result is in GB: 200,000 x 1.796 x 40 x 12 x 1.3 KB = 214 GB.
pub fn storage_gb_year_of(input: &LoadInputs) -> f64 {
    let kb = data_kb_of_year(input) * (1.0 + ASSUMED.index_share);
    1f64.max(ceil_safe(kb / 1024.0 / 1024.0))
}

/// The data of one year with no indexes, in KB.
fn data_kb_of_year(input: &LoadInputs) -> f64 {
    input.users * (1.0 + input.growth_per_month).powi(12) * input.data_per_user_month_kb * 12.0
}

/// The memory of a SQL database: its working set is 10% of the data of one year. Gauge takes the power
/// of two nearest to it, from 8 to 64 GB: 214 x 0.1 = 21 GB gives 16 GB.
fn working_set_gb(storage_gb: f64) -> f64 {
    let (min, max) = (ASSUMED.sql_memory_gb_min, ASSUMED.sql_memory_gb_max);
    let raw = storage_gb * ASSUMED.working_set_share;
    if raw <= min {
        return min;
    }
    clamp(2f64.powf(js_round(raw.log2())), min, max)
}

/// Connections that the database gives. Like RDS: memory in MB / 9.5 for Postgres (/ 12 for MySQL), at
/// most 5,000. Each connection takes memory and CPU. So Gauge also keeps at most 100 for each vCPU, and
/// at least 100. 16 GB and 2 vCPU gives min(1,724, 200) = 200.
fn sql_max_connections(store: &DataStore, memory_gb: f64, vcpu: f64) -> f64 {
    let per_mb = if store.engine == Engine::Mysql { 12.0 } else { 9.5 };
    let by_memory = 5000f64.min(((memory_gb * 1024.0) / per_mb).floor());
    100f64.max(by_memory.min(vcpu * ASSUMED.connections_per_vcpu))
}

/// The pool of one replica is the size of a db pool in the folder of the part. With no such pool, it is
/// the pool of the store when the part owns its file. Else it is 10.
fn sql_pool_of(part: &Part, store: &DataStore, code: &GaugeCode) -> f64 {
    let mut sizes: Vec<u32> = Vec::new();
    for pool in &code.pools {
        let Some(file) = &pool.file else { continue };
        if pool.kind != PoolKind::DbPool {
            continue;
        }
        if owner_of(file, &code.parts).map(|p| p.id.as_str()) != Some(part.id.as_str()) {
            continue;
        }
        let size = pool.size.or(pool.default_size.flatten());
        if let Some(size) = size.filter(|s| *s > 0) {
            sizes.push(size);
        }
    }
    if let Some(max) = sizes.iter().max() {
        return f64::from(*max);
    }
    if let Some(pool) = store.pool.filter(|p| *p > 0)
        && owner_of(&store.file, &code.parts).map(|p| p.id.as_str()) == Some(part.id.as_str())
    {
        return f64::from(pool);
    }
    ASSUMED.default_pool
}

fn store_pool_of(store: &DataStore) -> f64 {
    store.pool.filter(|p| *p > 0).map_or(ASSUMED.store_connections_per_replica, f64::from)
}

/// Redis: a queue holds one hour of jobs of 2 KB (107 jobs a second gives 0.73 GB). A cache holds 20 KB
/// for each online user. The memory is at least 1 GB.
fn redis_plan(store: &DataStore, users: &[StoreUser], work: &[PartWork], input: &LoadInputs, peak_rps: f64, connections: f64) -> DataPlan {
    let purpose = store.purpose.to_lowercase();
    let workers: Vec<&StoreUser> = users.iter().filter(|u| work[u.work].part.kind == PartKind::Worker).collect();
    let job_rps = if workers.is_empty() { peak_rps * ASSUMED.worker_share } else { sum(workers.iter().map(|u| work[u.work].rps)) };
    let mut estimate_gb = 0.0;
    let mut rps = peak_rps * 0.5;
    if QUEUE_RE.is_match(&purpose) {
        estimate_gb = (job_rps * ASSUMED.queue_hold_seconds * ASSUMED.queue_job_kb) / 1024.0 / 1024.0;
        // A job is three commands: add, take and finish.
        rps = job_rps * 3.0;
    } else if CACHE_RE.is_match(&purpose) {
        let online = input.users * input.online_at_peak;
        estimate_gb = (online * ASSUMED.cache_kb_per_online_user) / 1024.0 / 1024.0;
        rps = peak_rps;
    }
    let memory_gb = 1f64.max(power_of_two_up(estimate_gb));
    // Redis runs its commands on one thread, so one vCPU is enough.
    data_plan(store, rps, 1.0, memory_gb, 0.0, connections, ASSUMED.redis_max_connections)
}

// ---------------------------------------------------------------------------
// This computer
// ---------------------------------------------------------------------------

/// Users online at the same time that this computer serves, with all parts and data stores on it.
/// Users are online users, as in "8% online".
///
/// CPU: cores x (1 - headroom) / CPU seconds of one user in one second. One user makes 5 / 60 requests
/// a second. One request takes the CPU of each part for its share, and the database time of its
/// queries: 2.4 + 0.08 x 2.4 + 4.86 x 0.2 = 3.56 ms. 10 x 0.6 / (5 / 60 x 0.00356) = 20,000.
///
/// Memory: memory x (1 - headroom), less the memory at rest of each process, / the memory of one user.
/// That is its requests in flight and the working set of its data. The lower number wins, with two
/// significant digits.
fn local_users(work: &[PartWork], stores: &[StoreWork], input: &LoadInputs, machine: &Machine) -> f64 {
    let servers: Vec<&PartWork> = work.iter().filter(|w| is_server_kind(w.part.kind)).collect();
    let per_user_rps = input.requests_per_user_minute / 60.0;
    if servers.is_empty() || per_user_rps <= 0.0 {
        return 0.0;
    }

    let sql_stores: Vec<&StoreWork> = stores.iter().filter(|s| is_sql_server(s.store.engine) || s.store.engine == Engine::Sqlite).collect();
    let query_ms = 1000.0 / ASSUMED.sql_queries_per_vcpu_second;
    let cpu_ms = sum(servers.iter().map(|w| w.share * w.cpu_ms)) + sum(sql_stores.iter().map(|s| s.queries_per_request * query_ms));
    let cores = f64::from(machine.cores).max(0.0);
    let cpu_users = if cpu_ms > 0.0 { (cores * (1.0 - input.headroom)) / ((per_user_rps * cpu_ms) / 1000.0) } else { 0.0 };

    let usable_mb = finite(machine.memory_gb, 0.0).max(0.0) * 1024.0 * (1.0 - input.headroom);
    let rest_mb = sum(servers.iter().map(|w| w.rest_mb)) + sum(stores.iter().map(|s| store_rest_mb(s.store)));
    let flight_mb = per_user_rps * ASSUMED.latency_seconds * sum(servers.iter().map(|w| w.share * w.mb_per_request));
    let data_mb = if !sql_stores.is_empty() && input.online_at_peak > 0.0 {
        (input.data_per_user_month_kb * 12.0 * (1.0 + ASSUMED.index_share) * ASSUMED.working_set_share) / 1024.0 / input.online_at_peak
    } else {
        0.0
    };
    let per_user_mb = flight_mb + data_mb;
    let memory_users = if per_user_mb > 0.0 { (usable_mb - rest_mb).max(0.0) / per_user_mb } else { cpu_users };

    round_down2(cpu_users.min(memory_users))
}

fn store_rest_mb(store: &DataStore) -> f64 {
    if is_sql_server(store.engine) {
        ASSUMED.store_rest_mb_sql
    } else if store.engine == Engine::Redis {
        ASSUMED.store_rest_mb_redis
    } else if store.engine == Engine::Sqlite {
        0.0
    } else {
        ASSUMED.store_rest_mb_other
    }
}

// ---------------------------------------------------------------------------
// How it grows
// ---------------------------------------------------------------------------

/// Replicas of the busiest part for 1,000 to 1,000,000 users, and for the input.
fn growth_of(work: &[PartWork], input: &LoadInputs) -> Vec<crate::gauge::types::Growth> {
    let mut busiest: Option<&PartWork> = None;
    for w in work {
        if !is_server_kind(w.part.kind) {
            continue;
        }
        if busiest.is_none_or(|b| w.rps > b.rps) {
            busiest = Some(w);
        }
    }
    let mut points: Vec<f64> = GROWTH_USERS.to_vec();
    let own = js_round(input.users);
    if !points.contains(&own) {
        points.push(own);
    }
    points.retain(|users| *users > 0.0);
    points.sort_by(f64::total_cmp);
    points
        .into_iter()
        .map(|users| {
            let replicas = busiest.map_or(0.0, |b| {
                let rps = peak_rps_of(&LoadInputs { users, ..*input }) * b.share;
                size_replicas(rps, b.cpu_ms, input.headroom).1
            });
            crate::gauge::types::Growth { users, replicas: replicas as u32 }
        })
        .collect()
}

// ---------------------------------------------------------------------------
// Warnings
// ---------------------------------------------------------------------------

fn warnings_of(code: &GaugeCode, input: &LoadInputs, work: &[PartWork], stores: &[StoreWork], peak_rps: f64) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for s in stores {
        if let Some(line) = pool_edge_warning(s, work) {
            out.push(line);
        }
    }
    for s in stores {
        if let Some(line) = file_store_warning(s, work) {
            out.push(line);
        }
    }
    let of_kind = |kind: RiskKind| code.risks.iter().filter(move |r| r.kind == kind);
    for risk in of_kind(RiskKind::ReadsAllRows) {
        out.push(reads_all_warning(risk, code, input, stores));
    }
    for risk in of_kind(RiskKind::NPlusOne) {
        out.push(n_plus_one_warning(risk, code, stores));
    }
    for risk in of_kind(RiskKind::NoTimeout) {
        out.push(no_timeout_warning(risk, code, work, peak_rps));
    }
    for risk in of_kind(RiskKind::BlocksEventLoop) {
        out.push(blocks_warning(risk, code, work));
    }
    let mut seen: Vec<String> = Vec::new();
    for line in out {
        if !seen.contains(&line) {
            seen.push(line);
        }
    }
    seen
}

/// "6 replicas x pool 20 = 120 of the 200 connections of Postgres. 10 replicas would go over." Gauge
/// warns when the autoscaler runs the most replicas and their pools take more than 80% of the
/// connections.
fn pool_edge_warning(s: &StoreWork, work: &[PartWork]) -> Option<String> {
    if !is_sql_server(s.store.engine) || s.plan.max_connections <= 0.0 || s.users.is_empty() {
        return None;
    }
    let max = s.plan.max_connections;
    let most_of = |u: &StoreUser| work[u.work].plan.autoscale.as_ref().map_or_else(|| f64::from(work[u.work].plan.replicas), |a| f64::from(a.max));
    let now_of = |u: &StoreUser| f64::from(work[u.work].plan.replicas) * u.pool;
    let at_most = sum(s.users.iter().map(|u| most_of(u) * u.pool));
    if at_most <= ASSUMED.pool_edge_share * max {
        return None;
    }

    let mut ranked: Vec<&StoreUser> = s.users.iter().collect();
    ranked.sort_by(|a, b| now_of(b).total_cmp(&now_of(a)));
    let top = *ranked.first()?;
    let top_now = now_of(top);
    let mut lines = vec![format!(
        "{} replicas × pool {} = {} of the {} connections of {}.",
        work[top.work].plan.replicas,
        num_text(top.pool),
        format_users(top_now),
        format_users(max),
        engine_name(s.store.engine)
    )];
    let rest = s.plan.connections - top_now;
    if rest > 0.0 {
        let others: Vec<&&StoreUser> = ranked.iter().skip(1).filter(|u| now_of(u) > 0.0).collect();
        match others.as_slice() {
            [only] => lines.push(format!("The {} takes {} more.", label_of(work[only.work].part), format_users(rest))),
            _ => lines.push(format!("The other parts take {} more.", format_users(rest))),
        }
    }
    lines.push(if at_most > max {
        format!("{} replicas would go over.", num_text(most_of(top)))
    } else {
        format!("At {} replicas the pools take {} of them.", num_text(most_of(top)), format_users(at_most))
    });
    lines.push("Make the pools smaller, or add a connection pooler.".into());
    Some(lines.join(" "))
}

fn file_store_warning(s: &StoreWork, work: &[PartWork]) -> Option<String> {
    if s.store.engine != Engine::Sqlite {
        return None;
    }
    let replicas = sum(s.users.iter().map(|u| f64::from(work[u.work].plan.replicas)));
    if replicas <= 1.0 {
        return None;
    }
    Some(format!(
        "SQLite keeps its data in a file of the app. With {} replicas, each replica has its own file. Use a database server.",
        num_text(replicas)
    ))
}

/// "listOrders reads all orders with no limit. At 200,000 users it returns about 490 M rows after one
/// year. Read the rows in pages."
fn reads_all_warning(risk: &Risk, code: &GaugeCode, input: &LoadInputs, stores: &[StoreWork]) -> String {
    let wher = function_of(risk, code);
    let found = table_of(risk, &wher, stores);
    let rows = found.map_or(0.0, |(table, store)| rows_after_year(table, store, input));
    match found {
        Some((table, _)) if rows > 0.0 => format!(
            "{wher} reads all {} with no limit. At {} users it returns about {} rows after one year. Read the rows in pages.",
            table.name,
            format_users(input.users),
            format_rows(rows)
        ),
        _ => format!("{wher} reads a whole table with no limit. The table grows with the users. Read the rows in pages."),
    }
}

/// Rows of one table after one year: the data of one year (no indexes) split over the tables of the
/// store by row size. So each table gets the same number of rows: the bytes / the sum of the row sizes.
fn rows_after_year(table: &Table, store: &DataStore, input: &LoadInputs) -> f64 {
    let row_bytes = sum(store.tables.iter().map(|t| t.row_bytes.max(0.0)));
    if row_bytes <= 0.0 || table.row_bytes <= 0.0 {
        return 0.0;
    }
    (data_kb_of_year(input) * 1024.0) / row_bytes
}

fn n_plus_one_warning(risk: &Risk, code: &GaugeCode, stores: &[StoreWork]) -> String {
    let wher = function_of(risk, code);
    if LOOP_REQUEST_RE.is_match(&risk.title) {
        return format!("{wher} calls a service in a loop. Each request waits for one round trip for each item.");
    }
    let Some(sql) = stores.iter().find(|s| is_sql_server(s.store.engine)) else {
        return format!("{wher} runs a query in a loop. Each request waits for one round trip for each item.");
    };
    let engine = engine_name(sql.store.engine);
    if sql.plan.rps <= 0.0 {
        return format!("{wher} runs a query in a loop. Gauge counts 1.5 times the queries for {engine}.");
    }
    format!("{wher} runs a query in a loop. Gauge counts 1.5 times the queries: about {} a second for {engine}.", format_rate(sql.plan.rps))
}

fn no_timeout_warning(risk: &Risk, code: &GaugeCode, work: &[PartWork], peak_rps: f64) -> String {
    let wher = function_of(risk, code);
    let owner = owner_of(&risk.file, &code.parts);
    let part = work.iter().find(|w| owner.is_some_and(|o| std::ptr::eq(w.part, o)) && w.rps > 0.0);
    let rps = part.map_or(peak_rps, |p| p.rps);
    format!(
        "{wher} calls the network with no timeout. If the other side stops, about {} requests a second wait for it and fill the memory. Set a timeout.",
        format_rate(rps)
    )
}

fn blocks_warning(risk: &Risk, code: &GaugeCode, work: &[PartWork]) -> String {
    let wher = function_of(risk, code);
    let owner = owner_of(&risk.file, &code.parts);
    let servers: Vec<&PartWork> = work.iter().filter(|w| is_server_kind(w.part.kind) && w.plan.replicas > 0).collect();
    let part = servers.iter().find(|w| owner.is_some_and(|o| std::ptr::eq(w.part, o))).or(servers.first());
    let Some(part) = part else {
        return format!("{wher} blocks the event loop. All requests wait while it blocks.");
    };
    let per_replica = part.rps / f64::from(part.plan.replicas);
    format!(
        "{wher} blocks the event loop. Each {} replica takes about {} requests a second, and they all wait while it blocks.",
        label_of(part.part),
        format_rate(per_replica)
    )
}

/// The function around a risk: from the estimates, else from the risk text.
fn function_of(risk: &Risk, code: &GaugeCode) -> String {
    let mut best: Option<&Estimate> = None;
    for e in &code.estimates {
        if e.file != risk.file || e.line > risk.line {
            continue;
        }
        if e.kind != EstimateKind::Function && e.kind != EstimateKind::Method {
            continue;
        }
        if best.is_none_or(|b| e.line > b.line) {
            best = Some(e);
        }
    }
    if let Some(best) = best {
        return best.name.clone();
    }
    if let Some(lead) = LEAD_RE.captures(&risk.detail).and_then(|c| c.get(1)).map(|m| m.as_str())
        && lead != "The"
    {
        return lead.to_owned();
    }
    if let Some(code_text) = &risk.code
        && IDENT_RE.is_match(code_text)
    {
        return code_text.clone();
    }
    format!("The code at {}:{}", risk.file, risk.line)
}

/// The table that a risk reads: named in its text, or in the name of its function.
fn table_of<'a>(risk: &Risk, wher: &str, stores: &'a [StoreWork]) -> Option<(&'a Table, &'a DataStore)> {
    let mut all: Vec<(&Table, &DataStore)> = stores.iter().flat_map(|s| s.store.tables.iter().map(move |t| (t, s.store))).collect();
    all.sort_by_key(|(t, _)| std::cmp::Reverse(t.name.chars().count()));
    if all.is_empty() {
        return None;
    }
    let bare = |name: &str| {
        let cleaned: String = name.chars().filter(|c| !matches!(c, '"' | '`' | '[' | ']')).collect();
        cleaned.rsplit('.').next().unwrap_or("").to_lowercase()
    };
    if let Some(named) = NAMED_RE.captures(&risk.detail).and_then(|c| c.get(1)).map(|m| m.as_str()) {
        let wanted = bare(named);
        if let Some(hit) = all.iter().find(|(t, _)| t.name.to_lowercase() == wanted) {
            return Some(*hit);
        }
    }
    let text = format!("{} {} {}", risk.code.as_deref().unwrap_or(""), risk.detail, risk.title);
    let by_word = all.iter().find(|(t, _)| {
        RegexBuilder::new(&format!(r"\b{}\b", regex::escape(&t.name))).case_insensitive(true).build().is_ok_and(|r| r.is_match(&text))
    });
    if let Some(hit) = by_word {
        return Some(*hit);
    }
    let function = wher.to_lowercase();
    all.iter().find(|(t, _)| function.contains(&t.name.to_lowercase())).copied()
}

// ---------------------------------------------------------------------------
// Numbers
// ---------------------------------------------------------------------------

fn sum(values: impl Iterator<Item = f64>) -> f64 {
    values.fold(0.0, |a, v| a + v)
}

fn clamp(value: f64, min: f64, max: f64) -> f64 {
    max.min(min.max(value))
}

fn finite(value: f64, fallback: f64) -> f64 {
    if value.is_finite() { value } else { fallback }
}

fn positive(value: Option<f64>) -> Option<f64> {
    value.filter(|v| v.is_finite() && *v > 0.0)
}

fn power_of_two_up(value: f64) -> f64 {
    if value <= 1.0 { 1.0 } else { 2f64.powf((value.log2() - 1e-9).ceil()) }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gauge::types::{
        CodeLanguage, Column, EstimateKind, Pool, PoolUnit, Platforms, Severity, Tone,
    };

    /// The project of the sketch: an API in Node, a worker, a web app, Postgres and Redis.
    fn sketch_code() -> GaugeCode {
        let table = |name: &str, row_bytes: f64, line: u32| Table { name: name.into(), columns: Vec::<Column>::new(), row_bytes, file: "migrations/001_init.sql".into(), line };
        let part = |id: &str, kind: PartKind, runtime: &str, dir: &str, port: Option<u32>, uses: Vec<usize>| Part {
            id: id.into(),
            kind,
            name: id.into(),
            runtime: runtime.into(),
            dir: dir.into(),
            entry: None,
            port,
            dockerfile: None,
            env: vec![],
            secrets: vec![],
            uses,
            health: None,
        };
        GaugeCode {
            files: 42,
            skipped: 0,
            languages: vec![CodeLanguage::Ts],
            estimates: vec![Estimate {
                name: "listOrders".into(),
                kind: EstimateKind::Function,
                language: CodeLanguage::Ts,
                file: "db/orders-repo.ts".into(),
                line: 10,
                time: "O(n)".into(),
                space: "O(n)".into(),
                time_tone: Tone::Grows,
                space_tone: Tone::Grows,
                why: "reads all rows of orders (line 12)".into(),
                fix: None,
                hot_line: 12,
            }],
            risks: vec![
                Risk {
                    kind: RiskKind::ReadsAllRows,
                    severity: Severity::Medium,
                    language: CodeLanguage::Ts,
                    file: "db/orders-repo.ts".into(),
                    line: 12,
                    other: None,
                    title: "Reads all rows".into(),
                    detail: "listOrders reads all rows of orders into memory (line 12). It grows with the users.".into(),
                    code: Some("SELECT * FROM orders".into()),
                    fix: None,
                },
                Risk {
                    kind: RiskKind::NPlusOne,
                    severity: Severity::Medium,
                    language: CodeLanguage::Ts,
                    file: "routes/orders.ts".into(),
                    line: 30,
                    other: None,
                    title: "A query in a loop".into(),
                    detail: "ordersWithCustomers calls getCustomer one time for each of the orders (line 30).".into(),
                    code: Some("getCustomer".into()),
                    fix: None,
                },
            ],
            pools: vec![
                Pool {
                    kind: PoolKind::DbPool,
                    name: "pg pool".into(),
                    size: Some(20),
                    default_size: None,
                    unit: PoolUnit::Connections,
                    file: Some("db/orders-repo.ts".into()),
                    line: 4,
                    source: Source::Code,
                },
                Pool {
                    kind: PoolKind::EventLoop,
                    name: "event loop".into(),
                    size: Some(1),
                    default_size: None,
                    unit: PoolUnit::Threads,
                    file: None,
                    line: 0,
                    source: Source::Assumed,
                },
            ],
            data: vec![
                DataStore {
                    engine: Engine::Postgres,
                    client: "pg 8.11".into(),
                    pool: Some(20),
                    purpose: "orders, payments, customers".into(),
                    file: "db/orders-repo.ts".into(),
                    line: 4,
                    tables: vec![table("orders", 120.0, 1), table("payments", 100.0, 12), table("customers", 140.0, 20)],
                },
                DataStore {
                    engine: Engine::Redis,
                    client: "ioredis 5".into(),
                    pool: None,
                    purpose: "the email queue".into(),
                    file: "worker/queue.ts".into(),
                    line: 3,
                    tables: vec![],
                },
            ],
            parts: vec![
                part("api", PartKind::Api, "Node 22", "", Some(8080), vec![0, 1]),
                part("worker", PartKind::Worker, "Node 22", "worker", None, vec![0, 1]),
                part("web", PartKind::Web, "React", "web", Some(5173), vec![]),
            ],
            platforms: Platforms { web: true, ios: false, android: false, desktop: false, server: true },
        }
    }

    const MAC: fn() -> Machine = || Machine { cores: 10, memory_gb: 32.0, label: "this Mac".into() };

    fn sketch_inputs() -> LoadInputs {
        LoadInputs { users: 200_000.0, ..DEFAULT_INPUTS }
    }

    fn sketch_plan(measured: &[Measured]) -> LoadPlan {
        plan_load(&sketch_code(), &sketch_inputs(), measured, &MAC())
    }

    fn part_of<'a>(plan: &'a LoadPlan, id: &str) -> &'a PartPlan {
        plan.parts.iter().find(|p| p.part_id == id).unwrap_or_else(|| panic!("no part {id}"))
    }

    #[test]
    fn counts_about_1333_requests_a_second_at_the_peak() {
        let plan = sketch_plan(&[]);
        assert_eq!(plan.peak_rps, 1333.3);
        assert_eq!(plan.inputs.users, 200_000.0);
        assert_eq!(plan.prices_date, "2026-10");
    }

    #[test]
    fn sizes_the_api() {
        let plan = sketch_plan(&[]);
        let api = part_of(&plan, "api");
        assert!((5..=8).contains(&api.replicas), "{}", api.replicas);
        assert_eq!(api.requests, K8sSize { cpu: "750m".into(), memory: "512Mi".into() });
        assert_eq!(api.limits, K8sSize { cpu: "1".into(), memory: "768Mi".into() });
        assert_eq!(api.autoscale, Some(Autoscale { min: 3, max: 10, cpu_percent: 65 }));
        assert!(api.load > 0.5 && api.load < 0.9, "{}", api.load);
        assert_eq!(api.source, Source::Assumed);
        // The numbers of the comments: 3.2 vCPU x 1.4 / 0.75 = 5.97, so 6 replicas.
        assert_eq!(api.replicas, 6);
        assert_eq!(api.cpu, 0.75);
    }

    #[test]
    fn gives_the_worker_two_replicas_and_the_web_app_no_server() {
        let plan = sketch_plan(&[]);
        assert_eq!(part_of(&plan, "worker").replicas, 2);
        let web = part_of(&plan, "web");
        assert_eq!((web.rps, web.replicas), (0.0, 0));
        assert_eq!(web.autoscale, None);
        assert_eq!(web.source, Source::Code);
    }

    #[test]
    fn plans_postgres_and_redis() {
        let plan = sketch_plan(&[]);
        let (postgres, redis) = (&plan.data[0], &plan.data[1]);
        assert_eq!((postgres.engine, postgres.vcpu, postgres.memory_gb), (Engine::Postgres, 2.0, 16.0));
        assert!(postgres.storage_gb_year > 100.0 && postgres.storage_gb_year < 300.0, "{}", postgres.storage_gb_year);
        // 6 API replicas x pool 20 + 2 worker replicas x the default pool 10.
        assert_eq!(postgres.connections, 140.0);
        assert_eq!(postgres.max_connections, 200.0);
        assert_eq!((redis.engine, redis.memory_gb), (Engine::Redis, 1.0));
        assert_eq!(plan.vcpu, 8.0);
        assert_eq!(plan.storage_gb_year, postgres.storage_gb_year);
    }

    #[test]
    fn warns_that_the_pools_reach_the_edge_of_the_connections() {
        let plan = sketch_plan(&[]);
        let line = plan.warnings.iter().find(|w| w.contains("connections of Postgres")).cloned().unwrap_or_default();
        assert!(line.contains("6 replicas × pool 20 = 120 of the 200 connections of Postgres."), "{line}");
        assert!(line.contains("The worker takes 20 more."), "{line}");
        assert!(line.contains("10 replicas would go over."), "{line}");
    }

    #[test]
    fn warns_that_list_orders_reads_all_orders_with_millions_of_rows() {
        let plan = sketch_plan(&[]);
        let line = plan.warnings.iter().find(|w| w.starts_with("listOrders reads all orders")).cloned().unwrap_or_default();
        let re = Regex::new(r"^listOrders reads all orders with no limit\. At 200,000 users it returns about ([\d.]+) M rows after one year\. Read the rows in pages\.$")
            .unwrap_or_else(|_| unreachable!());
        let caps = re.captures(&line).unwrap_or_else(|| panic!("{line}"));
        let rows: f64 = caps[1].parse().unwrap_or(0.0);
        assert!(rows > 1.0, "{rows}");
    }

    #[test]
    fn counts_the_queries_in_a_loop() {
        let plan = sketch_plan(&[]);
        let line = plan.warnings.iter().find(|w| w.starts_with("ordersWithCustomers")).cloned().unwrap_or_default();
        assert_eq!(
            line,
            "ordersWithCustomers runs a query in a loop. Gauge counts 1.5 times the queries: about 6,480 a second for Postgres."
        );
    }

    #[test]
    fn prices_each_cloud_with_types_and_a_plausible_total() {
        use crate::gauge::types::Cloud;
        let plan = sketch_plan(&[]);
        for (cloud, node, db, ha) in [
            (Cloud::Aws, "m7g.xlarge", "db.r7g.large", "Multi-AZ"),
            (Cloud::Gcp, "n2-standard-4", "db-custom-4-16384", "HA"),
            (Cloud::Azure, "D4s v5", "E2ds v5", "HA"),
        ] {
            let cloud_plan = &plan.clouds[&cloud];
            assert_eq!(cloud_plan.cloud, cloud);
            let kube = cloud_plan.lines.iter().find(|l| l.role == "Kubernetes" && l.ty == node).unwrap_or_else(|| panic!("{cloud:?}"));
            assert_eq!(kube.count, 3);
            assert!(kube.detail.contains("4 vCPU · 16 GB each"), "{}", kube.detail);
            let pg = cloud_plan.lines.iter().find(|l| l.role == "Postgres").unwrap_or_else(|| panic!("{cloud:?}"));
            assert_eq!(pg.ty, db);
            assert!(pg.detail.contains(ha), "{}", pg.detail);
            assert!(cloud_plan.lines.iter().any(|l| l.role == "Redis" && !l.ty.is_empty()));
            assert!(cloud_plan.lines.iter().any(|l| l.role == "Web"));
            assert!(cloud_plan.lines.iter().any(|l| l.role == "Load balancer"));
            let total = cloud_plan.monthly_usd.unwrap_or(0.0);
            assert!(total > 500.0 && total < 2000.0, "{cloud:?} {total}");
            let sum: f64 = cloud_plan.lines.iter().map(|l| l.monthly_usd.unwrap_or(0.0)).sum();
            assert_eq!(total, sum);
        }
        let cache = plan.clouds[&Cloud::Aws].lines.iter().find(|l| l.service == "ElastiCache");
        assert_eq!(cache.map(|l| l.ty.as_str()), Some("cache.t4g.small"));
    }

    #[test]
    fn tells_how_many_users_this_computer_serves() {
        let plan = sketch_plan(&[]);
        assert_eq!(plan.local.machine, MAC());
        assert!(plan.local.users >= 3000.0 && plan.local.users <= 30_000.0, "{}", plan.local.users);
    }

    #[test]
    fn grows_with_the_users_and_never_shrinks() {
        let plan = sketch_plan(&[]);
        let users: Vec<f64> = plan.growth.iter().map(|g| g.users).collect();
        assert_eq!(users, [1000.0, 10_000.0, 50_000.0, 100_000.0, 200_000.0, 500_000.0, 1_000_000.0]);
        for pair in plan.growth.windows(2) {
            assert!(pair[1].replicas >= pair[0].replicas);
        }
        let at = plan.growth.iter().find(|g| g.users == 200_000.0).map(|g| g.replicas);
        assert_eq!(at, Some(part_of(&plan, "api").replicas));
        // The users of the input join the list.
        let other = plan_load(&sketch_code(), &LoadInputs { users: 30_000.0, ..sketch_inputs() }, &[], &MAC());
        assert!(other.growth.iter().any(|g| g.users == 30_000.0));
    }

    #[test]
    fn uses_a_measure_before_an_assumed_number() {
        let measured = [Measured {
            part_id: "api".into(),
            cpu_ms_per_request: Some(1.2),
            memory_mb_per_request: None,
            rest_mb: None,
            threads: None,
            how: "the last run of pnpm dev".into(),
        }];
        let base = sketch_plan(&[]);
        let plan = sketch_plan(&measured);
        let api = part_of(&plan, "api");
        assert_eq!(api.source, Source::Measured);
        assert!(api.replicas < part_of(&base, "api").replicas);
        assert_eq!(part_of(&plan, "worker").source, Source::Assumed);
    }

    #[test]
    fn gives_the_same_plan_for_the_same_input() {
        let a = serde_json::to_string(&sketch_plan(&[])).unwrap_or_default();
        let b = serde_json::to_string(&sketch_plan(&[])).unwrap_or_default();
        assert!(!a.is_empty());
        assert_eq!(a, b);
    }

    #[test]
    fn the_json_has_the_shape_of_rumi() {
        let v = serde_json::to_value(sketch_plan(&[])).unwrap_or_default();
        assert_eq!(v["pricesDate"], "2026-10");
        assert!(v["clouds"]["aws"]["lines"][0]["type"].is_string());
        assert_eq!(v["parts"][0]["requests"]["cpu"], "750m");
        assert!(v["parts"][2]["autoscale"].is_null());
        assert_eq!(v["local"]["machine"]["label"], "this Mac");
        assert!(v["growth"][0]["users"].is_number());
    }

    #[test]
    fn handles_odd_inputs_and_an_empty_project() {
        let empty = GaugeCode { parts: vec![], data: vec![], risks: vec![], pools: vec![], estimates: vec![], ..sketch_code() };
        let odd = LoadInputs { users: f64::NAN, online_at_peak: 5.0, requests_per_user_minute: -1.0, data_per_user_month_kb: f64::INFINITY, growth_per_month: 9.0, headroom: -3.0 };
        let plan = plan_load(&empty, &odd, &[], &MAC());
        assert_eq!(plan.inputs.users, 10_000.0);
        assert_eq!(plan.inputs.online_at_peak, 1.0);
        assert_eq!(plan.inputs.requests_per_user_minute, 0.0);
        assert_eq!(plan.inputs.growth_per_month, 1.0);
        assert_eq!(plan.inputs.headroom, 0.0);
        assert_eq!(plan.local.users, 0.0);
        assert!(plan.growth.iter().all(|g| g.replicas == 0));
        assert_eq!(plan.clouds[&crate::gauge::types::Cloud::Aws].monthly_usd, None);
    }

    #[test]
    fn runtimes_and_formats() {
        assert_eq!(runtime_key("Node 22"), RuntimeKey::Node);
        assert_eq!(runtime_key("Python 3.12"), RuntimeKey::Python);
        assert_eq!(runtime_key("Java 21"), RuntimeKey::Java);
        assert_eq!(runtime_key("Go 1.23"), RuntimeKey::Go);
        assert_eq!(runtime_key("Swift"), RuntimeKey::Other);
        assert_eq!(cpu_text(0.75), "750m");
        assert_eq!(cpu_text(1.0), "1");
        assert_eq!(power_of_two_up(0.73), 1.0);
        assert_eq!(power_of_two_up(5.0), 8.0);
        assert_eq!(working_set_gb(214.0), 16.0);
        assert_eq!(working_set_gb(10.0), 8.0);
        assert_eq!(working_set_gb(5000.0), 64.0);
    }
}
