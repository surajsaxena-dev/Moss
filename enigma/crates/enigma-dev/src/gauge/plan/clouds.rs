//! Cloud plans: the services of each cloud for a load plan, and their price for one month from the
//! price table (`plan/clouds.ts` of Rumi).
//!
//! In a choice, the field `ty` is the "type" of Rumi.

use super::prices::{HOURS_A_MONTH, price_of};
use super::util::{ceil_safe, engine_name, format_users, is_server_kind, is_sql_server, js_round, num_text};
use crate::gauge::types::{Cloud, CloudLine, CloudPlan, DataPlan, Engine, GaugeCode, PartKind, PartPlan};
use std::collections::BTreeMap;

pub const CLOUDS: [Cloud; 3] = [Cloud::Aws, Cloud::Gcp, Cloud::Azure];

/// The Kubernetes node of each cloud: 4 vCPU and 16 GB.
pub const NODE_TYPES: [(Cloud, &str); 3] =
    [(Cloud::Aws, "m7g.xlarge"), (Cloud::Gcp, "n2-standard-4"), (Cloud::Azure, "D4s v5")];

/// The Kubernetes node type of a cloud.
pub fn node_type(cloud: Cloud) -> &'static str {
    match cloud {
        Cloud::Aws => "m7g.xlarge",
        Cloud::Gcp => "n2-standard-4",
        Cloud::Azure => "D4s v5",
    }
}

/// Pods use at most 80% of a node. The rest is for the system.
const NODE_USE: f64 = 0.8;
const MIN_NODES: f64 = 3.0;
/// The size of one answer, for the data through the load balancer.
const ANSWER_KB: f64 = 2.0;

const SQL_AWS: [&str; 5] = ["db.t4g.medium", "db.m7g.large", "db.r7g.large", "db.r7g.xlarge", "db.r7g.2xlarge"];
const SQL_AZURE: [&str; 5] = ["D2ds v5", "E2ds v5", "D4ds v5", "E4ds v5", "E8ds v5"];

/// The storage sizes that Flexible Server allows, in GB.
pub const AZURE_STORAGE_GB: [f64; 11] =
    [32.0, 64.0, 128.0, 256.0, 512.0, 1024.0, 2048.0, 4096.0, 8192.0, 16384.0, 32768.0];

const CACHE_AWS: [&str; 3] = ["cache.t4g.small", "cache.t4g.medium", "cache.m7g.large"];
const CACHE_AZURE: [&str; 3] = ["Basic C0", "Basic C1", "Standard C1"];

#[derive(Debug, Clone, PartialEq)]
pub struct NodeChoice {
    pub ty: String,
    pub count: f64,
    pub vcpu: f64,
    pub memory_gb: f64,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SqlChoice {
    pub ty: String,
    pub vcpu: f64,
    pub memory_gb: f64,
    pub storage_gb: f64,
    /// USD for one hour of one instance, with no high availability.
    pub hourly: f64,
    pub per_gb_month: f64,
    /// False when even the largest type is smaller than the plan.
    pub fits: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CacheChoice {
    pub ty: String,
    pub memory_gb: f64,
    pub hourly: f64,
    pub fits: bool,
}

/// Nodes: max(3, requested CPU / (4 x 0.8), requested memory / (16 GB x 0.8)). 6 x 0.75 + 2 x 0.75 = 6
/// vCPU gives 2 nodes, so 3. A regional GKE cluster has the same number of nodes in each of its 3 zones.
pub fn choose_nodes(cloud: Cloud, parts: &[PartPlan]) -> Option<NodeChoice> {
    let servers: Vec<&PartPlan> = parts.iter().filter(|p| is_server_kind(p.kind) && p.replicas > 0).collect();
    if servers.is_empty() {
        return None;
    }
    let ty = node_type(cloud);
    let item = price_of(cloud, ty);
    let vcpu = item.and_then(|i| i.vcpu).unwrap_or(4.0);
    let memory_gb = item.and_then(|i| i.memory_gb).unwrap_or(16.0);
    let (mut cpu, mut memory) = (0.0, 0.0);
    for p in servers {
        cpu += f64::from(p.replicas) * p.cpu;
        memory += f64::from(p.replicas) * p.memory_mb / 1024.0;
    }
    let mut count = MIN_NODES.max(ceil_safe(cpu / (vcpu * NODE_USE))).max(ceil_safe(memory / (memory_gb * NODE_USE)));
    if cloud == Cloud::Gcp {
        count = (count / 3.0).ceil() * 3.0;
    }
    Some(NodeChoice { ty: ty.to_owned(), count, vcpu, memory_gb })
}

struct SqlType {
    ty: &'static str,
    hourly: f64,
    vcpu: f64,
    memory_gb: f64,
}

/// The managed SQL type: the cheapest type with the vCPU and the memory of the plan.
pub fn choose_sql(cloud: Cloud, plan: &DataPlan) -> SqlChoice {
    if cloud == Cloud::Gcp {
        // Cloud SQL has custom types: 1 or an even number of vCPU, and 0.9 to 6.5 GB of memory for
        // each vCPU. 16 GB needs 4 vCPU.
        let mut vcpu = 1f64.max(plan.vcpu).max(ceil_safe(plan.memory_gb / 6.5));
        if vcpu > 1.0 && vcpu % 2.0 == 1.0 {
            vcpu += 1.0;
        }
        let memory_gb = plan.memory_gb.max((vcpu * 0.9).ceil());
        let hourly = vcpu * price_of(Cloud::Gcp, "cloudsql-vcpu").and_then(|i| i.hourly).unwrap_or(0.0)
            + memory_gb * price_of(Cloud::Gcp, "cloudsql-memory-gb").and_then(|i| i.hourly).unwrap_or(0.0);
        return SqlChoice {
            ty: format!("db-custom-{}-{}", num_text(vcpu), num_text(memory_gb * 1024.0)),
            vcpu,
            memory_gb,
            storage_gb: 10f64.max(plan.storage_gb_year),
            hourly,
            per_gb_month: price_of(Cloud::Gcp, "cloudsql-ssd").and_then(|i| i.per_gb_month).unwrap_or(0.0),
            fits: true,
        };
    }
    let names: &[&'static str] = if cloud == Cloud::Aws { &SQL_AWS } else { &SQL_AZURE };
    let priced: Vec<SqlType> = names
        .iter()
        .filter_map(|ty| {
            let item = price_of(cloud, ty)?;
            Some(SqlType { ty, hourly: item.hourly?, vcpu: item.vcpu.unwrap_or(0.0), memory_gb: item.memory_gb.unwrap_or(0.0) })
        })
        .collect();
    let mut fitting: Vec<&SqlType> = priced.iter().filter(|t| t.vcpu >= plan.vcpu && t.memory_gb >= plan.memory_gb).collect();
    fitting.sort_by(|a, b| a.hourly.total_cmp(&b.hourly));
    let chosen = fitting.first().copied().or(priced.last());
    let storage_gb = if cloud == Cloud::Aws {
        20f64.max(plan.storage_gb_year)
    } else {
        AZURE_STORAGE_GB.iter().copied().find(|size| *size >= plan.storage_gb_year).unwrap_or(32768.0)
    };
    let storage_key = if cloud == Cloud::Aws { "rds-gp3" } else { "postgres-storage" };
    SqlChoice {
        ty: chosen.map_or_else(String::new, |c| c.ty.to_owned()),
        vcpu: chosen.map_or(0.0, |c| c.vcpu),
        memory_gb: chosen.map_or(0.0, |c| c.memory_gb),
        storage_gb,
        hourly: chosen.map_or(0.0, |c| c.hourly),
        per_gb_month: price_of(cloud, storage_key).and_then(|i| i.per_gb_month).unwrap_or(0.0),
        fits: !fitting.is_empty(),
    }
}

/// The managed Redis type: the cheapest cache with the memory of the plan.
pub fn choose_cache(cloud: Cloud, plan: &DataPlan) -> CacheChoice {
    if cloud == Cloud::Gcp {
        // Memorystore Basic: a size in whole GB, at least 1 GB.
        let memory_gb = 1f64.max(plan.memory_gb.ceil());
        let per_gb = price_of(Cloud::Gcp, "memorystore-basic-gb").and_then(|i| i.hourly).unwrap_or(0.0);
        return CacheChoice { ty: format!("Basic {} GB", num_text(memory_gb)), memory_gb, hourly: memory_gb * per_gb, fits: true };
    }
    let names: &[&'static str] = if cloud == Cloud::Aws { &CACHE_AWS } else { &CACHE_AZURE };
    let mut priced: Vec<(&'static str, f64, f64)> = names
        .iter()
        .filter_map(|ty| {
            let item = price_of(cloud, ty)?;
            Some((*ty, item.hourly?, item.memory_gb.unwrap_or(0.0)))
        })
        .collect();
    let mut fitting: Vec<(&'static str, f64, f64)> = priced.iter().copied().filter(|t| t.2 >= plan.memory_gb).collect();
    fitting.sort_by(|a, b| a.1.total_cmp(&b.1));
    let fits = !fitting.is_empty();
    priced.sort_by(|a, b| b.2.total_cmp(&a.2));
    let chosen = fitting.first().copied().or(priced.first().copied());
    CacheChoice {
        ty: chosen.map_or_else(String::new, |c| c.0.to_owned()),
        memory_gb: chosen.map_or(0.0, |c| c.2),
        hourly: chosen.map_or(0.0, |c| c.1),
        fits,
    }
}

/// Load balancer data at the peak, in GB for one hour: requests x 2 KB x 3,600 s.
pub fn balancer_gb_per_hour(parts: &[PartPlan]) -> f64 {
    let rps: f64 = parts.iter().filter(|p| p.kind == PartKind::Api).map(|p| p.rps).sum();
    (rps * ANSWER_KB * 3600.0) / 1024.0 / 1024.0
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

pub fn cloud_plans(parts: &[PartPlan], data: &[DataPlan], _code: &GaugeCode) -> BTreeMap<Cloud, CloudPlan> {
    CLOUDS.iter().map(|c| (*c, cloud_plan(*c, parts, data))).collect()
}

struct Services {
    kubernetes: &'static str,
    /// The key of the price, the type and the detail of the cluster fee.
    control_plane: (&'static str, &'static str, &'static str),
    sql: &'static str,
    cache: &'static str,
    /// The service and the key of the price of a small static site.
    web: (&'static str, &'static str),
    balancer: &'static str,
}

fn services(cloud: Cloud) -> Services {
    match cloud {
        Cloud::Aws => Services {
            kubernetes: "EKS",
            control_plane: ("eks-control-plane", "control plane", "Cluster fee"),
            sql: "RDS",
            cache: "ElastiCache",
            web: ("S3 + CloudFront", "s3-cloudfront-small-site"),
            balancer: "ALB",
        },
        Cloud::Gcp => Services {
            kubernetes: "GKE",
            control_plane: ("gke-cluster-fee", "cluster fee", "Regional cluster"),
            sql: "Cloud SQL",
            cache: "Memorystore",
            web: ("Cloud Storage + Cloud CDN", "storage-cdn-small-site"),
            balancer: "Cloud Load Balancing",
        },
        Cloud::Azure => Services {
            kubernetes: "AKS",
            control_plane: ("aks-standard-tier", "Standard tier", "Cluster fee with an uptime SLA"),
            sql: "Flexible Server",
            cache: "Azure Cache for Redis",
            web: ("Storage + Front Door", "storage-cdn-small-site"),
            balancer: "Load Balancer",
        },
    }
}

fn cloud_plan(cloud: Cloud, parts: &[PartPlan], data: &[DataPlan]) -> CloudPlan {
    let names = services(cloud);
    let mut lines: Vec<CloudLine> = Vec::new();
    let nodes = choose_nodes(cloud, parts);

    if let Some(nodes) = &nodes {
        let node_hourly = price_of(cloud, &nodes.ty).and_then(|i| i.hourly);
        lines.push(CloudLine {
            role: "Kubernetes".into(),
            service: names.kubernetes.into(),
            ty: nodes.ty.clone(),
            count: nodes.count as u32,
            detail: format!(
                "{} vCPU · {} GB each{}",
                num_text(nodes.vcpu),
                num_text(nodes.memory_gb),
                if cloud == Cloud::Aws { " · arm64" } else { "" }
            ),
            monthly_usd: hourly_month(node_hourly, nodes.count),
        });
        let (key, ty, detail) = names.control_plane;
        lines.push(CloudLine {
            role: "Kubernetes".into(),
            service: names.kubernetes.into(),
            ty: ty.into(),
            count: 1,
            detail: detail.into(),
            monthly_usd: hourly_month(price_of(cloud, key).and_then(|i| i.hourly), 1.0),
        });
    }

    for plan in data {
        if is_sql_server(plan.engine) {
            lines.push(sql_line(cloud, plan));
        } else if plan.engine == Engine::Redis {
            lines.push(cache_line(cloud, plan));
        } else if plan.engine != Engine::Sqlite {
            lines.push(unpriced_line(plan));
        }
    }

    if parts.iter().any(|p| p.kind == PartKind::Web) {
        let (service, key) = names.web;
        let monthly = price_of(cloud, key).and_then(|i| i.monthly);
        lines.push(CloudLine {
            role: "Web".into(),
            service: service.into(),
            ty: "static site".into(),
            count: 1,
            detail: "Static files on a CDN · a small site".into(),
            monthly_usd: monthly.map(js_round),
        });
    }

    if nodes.is_some() && parts.iter().any(|p| p.kind == PartKind::Api && p.replicas > 0) {
        lines.push(balancer_line(cloud, parts));
    }

    if nodes.is_some() && cloud == Cloud::Aws {
        lines.push(CloudLine {
            role: "Network".into(),
            service: "VPC".into(),
            ty: "NAT gateway".into(),
            count: 1,
            detail: "The private nodes reach the internet through it".into(),
            monthly_usd: hourly_month(price_of(Cloud::Aws, "nat-gateway").and_then(|i| i.hourly), 1.0),
        });
    }

    let priced: Vec<f64> = lines.iter().filter_map(|l| l.monthly_usd).collect();
    let total = if priced.is_empty() { None } else { Some(priced.iter().sum()) };
    CloudPlan { cloud, lines, monthly_usd: total }
}

/// Managed SQL with a standby in a second zone: two times the price.
fn sql_line(cloud: Cloud, plan: &DataPlan) -> CloudLine {
    let names = services(cloud);
    let choice = choose_sql(cloud, plan);
    let monthly = (choice.hourly * HOURS_A_MONTH + choice.storage_gb * choice.per_gb_month) * 2.0;
    let unit = if cloud == Cloud::Azure { "vCore" } else { "vCPU" };
    let disk = match cloud {
        Cloud::Aws => " gp3",
        Cloud::Gcp => " SSD",
        Cloud::Azure => "",
    };
    let ha = match cloud {
        Cloud::Aws => "Multi-AZ",
        Cloud::Gcp => "HA",
        Cloud::Azure => "HA (zone-redundant)",
    };
    let mut notes = vec![
        format!("{} {unit}", num_text(choice.vcpu)),
        format!("{} GB", num_text(choice.memory_gb)),
        format!("{} GB{disk}", format_users(choice.storage_gb)),
        ha.to_owned(),
    ];
    if plan.engine == Engine::Mysql {
        notes.push("priced as Postgres".into());
    }
    if !choice.fits {
        notes.push("smaller than the plan needs".into());
    }
    CloudLine {
        role: engine_name(plan.engine).into(),
        service: names.sql.into(),
        monthly_usd: if choice.ty.is_empty() { None } else { Some(js_round(monthly)) },
        ty: choice.ty,
        count: 1,
        detail: notes.join(" · "),
    }
}

fn cache_line(cloud: Cloud, plan: &DataPlan) -> CloudLine {
    let choice = choose_cache(cloud, plan);
    let mut notes = vec![format!("{} GB", num_text(choice.memory_gb))];
    if !choice.fits {
        notes.push("smaller than the plan needs".into());
    }
    CloudLine {
        role: "Redis".into(),
        service: services(cloud).cache.into(),
        monthly_usd: if choice.ty.is_empty() { None } else { hourly_month(Some(choice.hourly), 1.0) },
        ty: choice.ty,
        count: 1,
        detail: notes.join(" · "),
    }
}

fn unpriced_line(plan: &DataPlan) -> CloudLine {
    CloudLine {
        role: engine_name(plan.engine).into(),
        service: "Not in the price table".into(),
        ty: engine_key(plan.engine),
        count: 1,
        detail: format!("{} vCPU · {} GB · Gauge has no price for it", num_text(plan.vcpu), num_text(plan.memory_gb)),
        monthly_usd: None,
    }
}

/// The key of an engine, as the JSON of Rumi writes it.
fn engine_key(engine: Engine) -> String {
    serde_json::to_value(engine).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default()
}

/// The load balancer of the API. AWS: the hourly fee + load balancer capacity units (LCU), one LCU for
/// each GB in an hour. GCP and Azure: the hourly fee of the rules + the data. Data is at the peak, 2 KB
/// for each answer.
fn balancer_line(cloud: Cloud, parts: &[PartPlan]) -> CloudLine {
    let gb_hour = balancer_gb_per_hour(parts);
    let service = services(cloud).balancer;
    if cloud == Cloud::Aws {
        let lcu = 1f64.max(ceil_safe(gb_hour));
        let hourly = price_of(Cloud::Aws, "alb").and_then(|i| i.hourly).unwrap_or(0.0)
            + lcu * price_of(Cloud::Aws, "alb-lcu").and_then(|i| i.hourly).unwrap_or(0.0);
        return CloudLine {
            role: "Load balancer".into(),
            service: service.into(),
            ty: "Application Load Balancer".into(),
            count: 1,
            detail: format!("{} LCU at the peak (2 KB for each answer)", num_text(lcu)),
            monthly_usd: hourly_month(Some(hourly), 1.0),
        };
    }
    let rule_key = if cloud == Cloud::Gcp { "lb-forwarding-rule" } else { "lb-standard" };
    let gb_month = js_round(gb_hour * HOURS_A_MONTH);
    let monthly = price_of(cloud, rule_key).and_then(|i| i.hourly).unwrap_or(0.0) * HOURS_A_MONTH
        + gb_month * price_of(cloud, "lb-data").and_then(|i| i.per_gb_month).unwrap_or(0.0);
    CloudLine {
        role: "Load balancer".into(),
        service: service.into(),
        ty: if cloud == Cloud::Gcp { "forwarding rules".into() } else { "Standard".into() },
        count: 1,
        detail: format!("{} GB a month at the peak (2 KB for each answer)", format_users(gb_month)),
        monthly_usd: Some(js_round(monthly)),
    }
}

fn hourly_month(hourly: Option<f64>, count: f64) -> Option<f64> {
    hourly.map(|h| js_round(h * HOURS_A_MONTH * count))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gauge::types::{Autoscale, K8sSize, Source};

    fn api(replicas: u32, cpu: f64, memory_mb: f64, rps: f64) -> PartPlan {
        PartPlan {
            part_id: "api".into(),
            kind: PartKind::Api,
            rps,
            replicas,
            cpu,
            memory_mb,
            requests: K8sSize { cpu: "750m".into(), memory: "768Mi".into() },
            limits: K8sSize { cpu: "1500m".into(), memory: "1Gi".into() },
            autoscale: Some(Autoscale { min: replicas, max: replicas * 3, cpu_percent: 70 }),
            load: 0.5,
            source: Source::Assumed,
        }
    }

    fn pg(vcpu: f64, memory_gb: f64, storage: f64) -> DataPlan {
        DataPlan { engine: Engine::Postgres, rps: 100.0, vcpu, memory_gb, storage_gb_year: storage, connections: 40.0, max_connections: 100.0 }
    }

    #[test]
    fn nodes_follow_the_rule() {
        // 6 x 0.75 + 2 x 0.75 = 6 vCPU gives 2 nodes by CPU, so the minimum of 3.
        let parts = [api(6, 0.75, 512.0, 100.0), PartPlan { part_id: "worker".into(), kind: PartKind::Worker, ..api(2, 0.75, 512.0, 0.0) }];
        let n = choose_nodes(Cloud::Aws, &parts).unwrap_or_else(|| unreachable!());
        assert_eq!((n.count, n.ty.as_str(), n.vcpu, n.memory_gb), (3.0, "m7g.xlarge", 4.0, 16.0));
        // GKE: a multiple of 3 (a regional cluster).
        let big = [api(20, 1.0, 1024.0, 100.0)];
        assert_eq!(choose_nodes(Cloud::Aws, &big).map(|n| n.count), Some(7.0));
        assert_eq!(choose_nodes(Cloud::Gcp, &big).map(|n| n.count), Some(9.0));
        assert!(choose_nodes(Cloud::Aws, &[]).is_none());
        let web = PartPlan { kind: PartKind::Web, ..api(1, 0.1, 64.0, 0.0) };
        assert!(choose_nodes(Cloud::Aws, &[web]).is_none());
    }

    #[test]
    fn sql_types() {
        let s = choose_sql(Cloud::Aws, &pg(2.0, 8.0, 100.0));
        assert_eq!((s.ty.as_str(), s.storage_gb, s.fits), ("db.m7g.large", 100.0, true));
        let s = choose_sql(Cloud::Aws, &pg(2.0, 100.0, 5.0));
        assert_eq!((s.ty.as_str(), s.storage_gb, s.fits), ("db.r7g.2xlarge", 20.0, false));
        let s = choose_sql(Cloud::Azure, &pg(2.0, 16.0, 100.0));
        assert_eq!((s.ty.as_str(), s.storage_gb), ("E2ds v5", 128.0));
        let s = choose_sql(Cloud::Gcp, &pg(2.0, 16.0, 5.0));
        assert_eq!((s.ty.as_str(), s.vcpu, s.memory_gb, s.storage_gb), ("db-custom-4-16384", 4.0, 16.0, 10.0));
        let s = choose_sql(Cloud::Gcp, &pg(1.0, 2.0, 50.0));
        assert_eq!(s.ty, "db-custom-1-2048");
    }

    #[test]
    fn cache_types() {
        let redis = |gb: f64| DataPlan { engine: Engine::Redis, ..pg(1.0, gb, 1.0) };
        assert_eq!(choose_cache(Cloud::Aws, &redis(1.0)).ty, "cache.t4g.small");
        assert_eq!(choose_cache(Cloud::Aws, &redis(2.0)).ty, "cache.t4g.medium");
        let c = choose_cache(Cloud::Aws, &redis(20.0));
        assert_eq!((c.ty.as_str(), c.fits), ("cache.m7g.large", false));
        assert_eq!(choose_cache(Cloud::Azure, &redis(0.2)).ty, "Basic C0");
        let g = choose_cache(Cloud::Gcp, &redis(2.5));
        assert_eq!((g.ty.as_str(), g.memory_gb), ("Basic 3 GB", 3.0));
    }

    #[test]
    fn the_aws_plan_adds_up() {
        let parts = [api(4, 0.75, 512.0, 100.0)];
        let data = [pg(2.0, 8.0, 100.0)];
        let plans = cloud_plans(&parts, &data, &empty_code());
        let aws = &plans[&Cloud::Aws];
        let roles: Vec<&str> = aws.lines.iter().map(|l| l.role.as_str()).collect();
        assert_eq!(roles, ["Kubernetes", "Kubernetes", "Postgres", "Load balancer", "Network"]);
        // 3 nodes: 0.1632 x 730 x 3 = 357.4 -> 357. Control plane: 73. NAT: 33.
        assert_eq!(aws.lines[0].count, 3);
        assert_eq!(aws.lines[0].monthly_usd, Some(357.0));
        assert_eq!(aws.lines[0].detail, "4 vCPU · 16 GB each · arm64");
        assert_eq!(aws.lines[1].monthly_usd, Some(73.0));
        // RDS: (0.168 x 730 + 100 x 0.115) x 2 = 268.28 -> 268.
        assert_eq!(aws.lines[2].monthly_usd, Some(268.0));
        assert_eq!(aws.lines[2].detail, "2 vCPU · 8 GB · 100 GB gp3 · Multi-AZ");
        assert_eq!(aws.lines[4].monthly_usd, Some(33.0));
        let sum: f64 = aws.lines.iter().filter_map(|l| l.monthly_usd).sum();
        assert_eq!(aws.monthly_usd, Some(sum));
        let gcp = &plans[&Cloud::Gcp];
        assert_eq!(gcp.lines[0].count, 3);
        assert_eq!(gcp.lines.iter().find(|l| l.role == "Load balancer").map(|l| l.ty.as_str()), Some("forwarding rules"));
        let azure = &plans[&Cloud::Azure];
        assert_eq!(azure.lines.iter().find(|l| l.role == "Postgres").map(|l| l.service.as_str()), Some("Flexible Server"));
    }

    #[test]
    fn engines_without_a_price_and_static_sites() {
        let mongo = DataPlan { engine: Engine::Mongodb, ..pg(2.0, 4.0, 10.0) };
        let lite = DataPlan { engine: Engine::Sqlite, ..pg(1.0, 1.0, 1.0) };
        let web = PartPlan { kind: PartKind::Web, ..api(1, 0.1, 64.0, 0.0) };
        let plans = cloud_plans(&[web], &[mongo, lite], &empty_code());
        let aws = &plans[&Cloud::Aws];
        assert_eq!(aws.lines.len(), 2);
        assert_eq!(aws.lines[0].service, "Not in the price table");
        assert_eq!(aws.lines[0].ty, "mongodb");
        assert_eq!(aws.lines[0].monthly_usd, None);
        assert_eq!(aws.lines[1].role, "Web");
        assert_eq!(aws.monthly_usd, Some(10.0));
        assert_eq!(plans[&Cloud::Azure].monthly_usd, Some(40.0));
        let none = cloud_plans(&[], &[], &empty_code());
        assert_eq!(none[&Cloud::Aws].monthly_usd, None);
    }

    fn empty_code() -> GaugeCode {
        GaugeCode {
            files: 0,
            skipped: 0,
            languages: vec![],
            estimates: vec![],
            risks: vec![],
            pools: vec![],
            data: vec![],
            parts: vec![],
            platforms: Default::default(),
        }
    }
}
