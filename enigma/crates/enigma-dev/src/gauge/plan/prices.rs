//! The price table of the load plan (`plan/prices.ts` of Rumi).
//!
//! These are approximate public list prices. Rumi compiled them for the date of the table (2026-10),
//! on demand, in one region of each cloud. Moss never fetches prices, so the numbers do not change by
//! themselves. Each plan shows the date of the table.

use super::util::js_round;
use crate::gauge::types::Cloud;

/// One price. A server type also tells its vCPU and memory.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct PriceItem {
    /// USD for one hour of one unit.
    pub hourly: Option<f64>,
    /// USD for one month of one unit.
    pub monthly: Option<f64>,
    /// USD for one GB in one month (storage), or for one GB of data.
    pub per_gb_month: Option<f64>,
    pub vcpu: Option<f64>,
    pub memory_gb: Option<f64>,
}

pub struct PriceTable {
    /// The month of the prices, "2026-10".
    pub date: &'static str,
    pub currency: &'static str,
    pub note: &'static str,
    regions: [&'static str; 3],
    aws: &'static [(&'static str, PriceItem)],
    gcp: &'static [(&'static str, PriceItem)],
    azure: &'static [(&'static str, PriceItem)],
}

impl PriceTable {
    /// The region that the prices are for: "us-east-1", "us-central1", "eastus".
    pub fn region(&self, cloud: Cloud) -> &'static str {
        self.regions[cloud_index(cloud)]
    }

    /// The items of a cloud, with their keys.
    pub fn items(&self, cloud: Cloud) -> &'static [(&'static str, PriceItem)] {
        match cloud {
            Cloud::Aws => self.aws,
            Cloud::Gcp => self.gcp,
            Cloud::Azure => self.azure,
        }
    }
}

fn cloud_index(cloud: Cloud) -> usize {
    match cloud {
        Cloud::Aws => 0,
        Cloud::Gcp => 1,
        Cloud::Azure => 2,
    }
}

/// Hours in one month, as the clouds count them.
pub const HOURS_A_MONTH: f64 = 730.0;

const NONE: PriceItem = PriceItem { hourly: None, monthly: None, per_gb_month: None, vcpu: None, memory_gb: None };

/// A server with an hourly price, vCPU and memory.
const fn server(hourly: f64, vcpu: f64, memory_gb: f64) -> PriceItem {
    PriceItem { hourly: Some(hourly), vcpu: Some(vcpu), memory_gb: Some(memory_gb), ..NONE }
}

/// A service with only an hourly price.
const fn hourly(hourly: f64) -> PriceItem {
    PriceItem { hourly: Some(hourly), ..NONE }
}

/// A cache with an hourly price and memory.
const fn cache(hourly: f64, memory_gb: f64) -> PriceItem {
    PriceItem { hourly: Some(hourly), memory_gb: Some(memory_gb), ..NONE }
}

const fn per_gb(per_gb_month: f64) -> PriceItem {
    PriceItem { per_gb_month: Some(per_gb_month), ..NONE }
}

const fn monthly(monthly: f64) -> PriceItem {
    PriceItem { monthly: Some(monthly), ..NONE }
}

const AWS: &[(&str, PriceItem)] = &[
    // Kubernetes nodes (arm64).
    ("m7g.large", server(0.0816, 2.0, 8.0)),
    ("m7g.xlarge", server(0.1632, 4.0, 16.0)),
    ("m7g.2xlarge", server(0.3264, 8.0, 32.0)),
    ("c7g.xlarge", server(0.145, 4.0, 8.0)),
    ("r7g.xlarge", server(0.2142, 4.0, 32.0)),
    // RDS for PostgreSQL, Single-AZ. Multi-AZ costs two times this price.
    ("db.t4g.medium", server(0.065, 2.0, 4.0)),
    ("db.m7g.large", server(0.168, 2.0, 8.0)),
    ("db.r7g.large", server(0.239, 2.0, 16.0)),
    ("db.r7g.xlarge", server(0.478, 4.0, 32.0)),
    ("db.r7g.2xlarge", server(0.956, 8.0, 64.0)),
    // RDS gp3 storage, Single-AZ. Multi-AZ costs two times this price.
    ("rds-gp3", per_gb(0.115)),
    // ElastiCache, one node.
    ("cache.t4g.small", server(0.032, 2.0, 1.37)),
    ("cache.t4g.medium", server(0.065, 2.0, 3.09)),
    ("cache.m7g.large", server(0.158, 2.0, 6.38)),
    ("eks-control-plane", hourly(0.1)),
    ("alb", hourly(0.0225)),
    // One load balancer capacity unit (LCU) for one hour.
    ("alb-lcu", hourly(0.008)),
    ("nat-gateway", hourly(0.045)),
    // A small static site: storage, requests and the free first TB of transfer.
    ("s3-cloudfront-small-site", monthly(10.0)),
];

const GCP: &[(&str, PriceItem)] = &[
    // Kubernetes nodes.
    ("n2-standard-2", server(0.0971, 2.0, 8.0)),
    ("n2-standard-4", server(0.1942, 4.0, 16.0)),
    ("n2-standard-8", server(0.3885, 8.0, 32.0)),
    ("e2-standard-4", server(0.134, 4.0, 16.0)),
    // Cloud SQL for PostgreSQL, Enterprise edition. HA costs two times these prices.
    ("cloudsql-vcpu", hourly(0.0413)),
    ("cloudsql-memory-gb", hourly(0.007)),
    ("cloudsql-ssd", per_gb(0.17)),
    // Memorystore for Redis, Basic tier, for one GB.
    ("memorystore-basic-gb", hourly(0.049)),
    ("gke-cluster-fee", hourly(0.1)),
    // Up to five forwarding rules of a load balancer.
    ("lb-forwarding-rule", hourly(0.025)),
    ("lb-data", per_gb(0.008)),
    ("storage-cdn-small-site", monthly(10.0)),
];

const AZURE: &[(&str, PriceItem)] = &[
    // Kubernetes nodes.
    ("D2s v5", server(0.096, 2.0, 8.0)),
    ("D4s v5", server(0.192, 4.0, 16.0)),
    ("D8s v5", server(0.384, 8.0, 32.0)),
    // Flexible Server for PostgreSQL. Zone-redundant HA costs two times this price.
    ("D2ds v5", server(0.178, 2.0, 8.0)),
    ("E2ds v5", server(0.244, 2.0, 16.0)),
    ("D4ds v5", server(0.356, 4.0, 16.0)),
    ("E4ds v5", server(0.488, 4.0, 32.0)),
    ("E8ds v5", server(0.976, 8.0, 64.0)),
    ("postgres-storage", per_gb(0.115)),
    // Azure Cache for Redis.
    ("Basic C0", PriceItem { hourly: Some(0.022), memory_gb: Some(0.25), ..NONE }),
    ("Basic C1", cache(0.055, 1.0)),
    ("Standard C1", cache(0.138, 1.0)),
    ("aks-standard-tier", hourly(0.1)),
    // Load Balancer Standard: up to five rules, and the data it carries.
    ("lb-standard", hourly(0.025)),
    ("lb-data", per_gb(0.005)),
    // A storage static website with Front Door Standard in front of it.
    ("storage-cdn-small-site", monthly(40.0)),
];

pub static PRICES: PriceTable = PriceTable {
    date: "2026-10",
    currency: "USD",
    note: "Approximate public on-demand list prices. They change. Check the price page of the cloud before you buy.",
    regions: ["us-east-1", "us-central1", "eastus"],
    aws: AWS,
    gcp: GCP,
    azure: AZURE,
};

/// The price of one month from the price of one hour (730 hours).
pub fn monthly_from_hourly(hourly: f64) -> f64 {
    round4(hourly * HOURS_A_MONTH)
}

/// One item of the table, or None when the table does not have it.
pub fn price_of(cloud: Cloud, key: &str) -> Option<PriceItem> {
    PRICES.items(cloud).iter().find(|(k, _)| *k == key).map(|(_, item)| *item)
}

fn round4(value: f64) -> f64 {
    js_round(value * 10_000.0) / 10_000.0
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn table() {
        assert_eq!(PRICES.date, "2026-10");
        assert_eq!(PRICES.region(Cloud::Gcp), "us-central1");
        assert_eq!(price_of(Cloud::Aws, "m7g.xlarge").and_then(|i| i.hourly), Some(0.1632));
        assert_eq!(price_of(Cloud::Aws, "m7g.xlarge").and_then(|i| i.vcpu), Some(4.0));
        assert_eq!(price_of(Cloud::Azure, "Basic C0").and_then(|i| i.memory_gb), Some(0.25));
        assert_eq!(price_of(Cloud::Azure, "storage-cdn-small-site").and_then(|i| i.monthly), Some(40.0));
        assert!(price_of(Cloud::Aws, "nope").is_none());
        assert_eq!(monthly_from_hourly(0.1632), 119.136);
    }
}
