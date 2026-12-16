//! The plan of Gauge: the load for the users that you expect, the cloud plans with their prices, and
//! the deploy files (Helm, Kustomize, Terraform). All functions are pure: the same input always gives
//! the same output.
//!
//! The files of this module are written by two builders: `util`, `prices`, `clouds` and `load` are the
//! load and the clouds; `shared`, `yaml`, `hcl`, `helm`, `kustomize`, `terraform`, `checks` and this
//! file are the deploy files.

pub mod checks;
pub mod clouds;
pub mod hcl;
pub mod helm;
pub mod kustomize;
pub mod load;
pub mod prices;
pub mod shared;
pub mod terraform;
pub mod util;
pub mod yaml;

#[cfg(test)]
mod deploy_tests;

use super::types::{Cloud, DeployFormat, DeployPlan, GaugeCode, LoadPlan};

pub use checks::{CheckOptions, deploy_checks};
pub use clouds::{CLOUDS, NODE_TYPES, choose_cache, choose_nodes, choose_sql, cloud_plans};
pub use load::{DEFAULT_INPUTS, plan_load};
pub use prices::{HOURS_A_MONTH, PRICES, monthly_from_hourly, price_of};
pub use shared::app_name;
pub use yaml::{Yaml, YamlOptions, to_yaml};

#[derive(Debug, Clone, Default)]
pub struct DeployOptions {
    /// The name of the app. It becomes a DNS name: lowercase a-z, 0-9 and "-", at most 40.
    pub name: Option<String>,
}

/// The deploy files for a format. Terraform needs a cloud: with no cloud, Gauge writes it for AWS. Helm
/// and Kustomize use the cloud only for notes.
pub fn deploy_plan(code: &GaugeCode, plan: &LoadPlan, format: DeployFormat, cloud: Option<Cloud>, options: &DeployOptions) -> DeployPlan {
    let model = shared::deploy_model(code, plan, options.name.as_deref());
    let target: Option<Cloud> = if format == DeployFormat::Terraform { Some(cloud.unwrap_or(Cloud::Aws)) } else { cloud };
    let mut files = match format {
        DeployFormat::Helm => helm::helm_files(&model, target),
        DeployFormat::Kustomize => kustomize::kustomize_files(&model),
        DeployFormat::Terraform => terraform::terraform_files(&model, plan, target.unwrap_or(Cloud::Aws)),
    };
    files.sort_by(|a, b| a.path.cmp(&b.path));
    DeployPlan {
        format,
        cloud: target,
        files,
        checks: deploy_checks(code, plan, &CheckOptions { name: options.name.clone(), cloud: target }),
    }
}
