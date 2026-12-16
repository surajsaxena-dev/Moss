//! Checks before a deploy: what the user must do or fix so that the files work (`plan/checks.ts`).

use super::shared::{IMAGE_TAG, RUN_AS_USER, deploy_model};
use super::util::label_of;
use crate::gauge::types::{Cloud, CheckKind, DeployCheck, GaugeCode, LoadPlan, PartKind, Severity};
use regex::Regex;
use std::collections::BTreeSet;
use std::sync::LazyLock;

#[derive(Debug, Clone, Default)]
pub struct CheckOptions {
    /// The name of the app, as in `deploy_plan`.
    pub name: Option<String>,
    /// The target cloud, when there is one.
    pub cloud: Option<Cloud>,
}

pub fn deploy_checks(code: &GaugeCode, plan: &LoadPlan, options: &CheckOptions) -> Vec<DeployCheck> {
    let model = deploy_model(code, plan, options.name.as_deref());
    let mut checks: Vec<DeployCheck> = Vec::new();

    if !model.secrets.is_empty() {
        let count = model.secrets.len();
        checks.push(DeployCheck {
            kind: CheckKind::Secret,
            severity: Severity::High,
            title: if count == 1 { "Make one secret".to_owned() } else { format!("Make {count} secrets") },
            detail: format!(
                "The files name these secrets but never hold their values: {}. Make the Secret {} with these keys before you install.",
                model.secrets.join(", "),
                model.secret_name
            ),
            part_id: None,
        });
    }

    for unit in &model.servers {
        let label = label_of(&unit.part);
        if unit.health.is_none() && unit.port.is_some() {
            checks.push(DeployCheck {
                kind: CheckKind::Health,
                severity: if unit.part.kind == PartKind::Api { Severity::Medium } else { Severity::Low },
                title: "No health check".into(),
                detail: format!(
                    "No health check: the {label} has no /healthz route. The chart needs one for its probes. Until then, the probes only check the TCP port."
                ),
                part_id: Some(unit.part.id.clone()),
            });
        }
        if unit.part.dockerfile.is_none() {
            let other = model.servers.iter().find(|s| s.id != unit.id && s.part.dockerfile.is_some());
            checks.push(DeployCheck {
                kind: CheckKind::Dockerfile,
                severity: Severity::High,
                title: format!("No Dockerfile for the {label}"),
                detail: match other {
                    Some(other) => format!("No Dockerfile for the {label}. Moss can write one from the {} Dockerfile.", label_of(&other.part)),
                    None => format!("No Dockerfile for the {label}. The cluster needs an image of it."),
                },
                part_id: Some(unit.part.id.clone()),
            });
        }
        if unit.port.is_none() && unit.part.kind == PartKind::Api {
            checks.push(DeployCheck {
                kind: CheckKind::Port,
                severity: Severity::Medium,
                title: format!("No port for the {label}"),
                detail: format!(
                    "Gauge found no port for the {label}. Set the port in the values. Without it, the chart makes no Service, no probes and no ingress."
                ),
                part_id: Some(unit.part.id.clone()),
            });
        }
    }

    let hosts: Vec<&str> = model.servers.iter().filter_map(|s| s.host.as_deref()).collect();
    if !hosts.is_empty() {
        checks.push(DeployCheck {
            kind: CheckKind::Tls,
            severity: Severity::Medium,
            title: "The ingress needs a TLS certificate".into(),
            detail: format!(
                "The ingress serves {} with HTTPS. Change the hosts to your domain. Then make the TLS Secret {} with a certificate for them.",
                hosts.join(", "),
                model.tls_secret
            ),
            part_id: None,
        });
    }

    if !model.servers.is_empty() {
        let images: Vec<String> = model.servers.iter().map(|s| format!("{}:{IMAGE_TAG}", s.image)).collect();
        let arm = if options.cloud == Some(Cloud::Aws) {
            " The AWS nodes are arm64 (m7g), so build each image for linux/arm64."
        } else {
            ""
        };
        checks.push(DeployCheck {
            kind: CheckKind::Image,
            severity: Severity::Medium,
            title: if images.len() == 1 { "Push one image".to_owned() } else { format!("Push {} images", images.len()) },
            detail: format!(
                "The cluster pulls these images: {}. The names are placeholders. Change registry.example.com to your registry. The pods run as user {RUN_AS_USER} with a read-only file system, so the app can write only to /tmp.{arm}",
                images.join(", ")
            ),
            part_id: None,
        });
    }

    let migrations = migration_files(code);
    if !migrations.is_empty() {
        let first: Vec<&str> = migrations.iter().take(3).map(String::as_str).collect();
        checks.push(DeployCheck {
            kind: CheckKind::Migrations,
            severity: Severity::Medium,
            title: "Run the migrations before a release".into(),
            detail: format!(
                "The repo has migrations ({}). Run them as a Kubernetes Job before each release, so that the new code finds its tables.",
                first.join(", ")
            ),
            part_id: None,
        });
    }

    checks
}

static MIGRATIONS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)(?:^|/)migrat[^/]*/").expect("a fixed pattern"));

/// Files of the schema that are in a folder of migrations.
fn migration_files(code: &GaugeCode) -> Vec<String> {
    let files: BTreeSet<&str> = code
        .data
        .iter()
        .flat_map(|store| std::iter::once(store.file.as_str()).chain(store.tables.iter().map(|t| t.file.as_str())))
        .filter(|f| MIGRATIONS.is_match(f))
        .collect();
    files.into_iter().map(str::to_owned).collect()
}
