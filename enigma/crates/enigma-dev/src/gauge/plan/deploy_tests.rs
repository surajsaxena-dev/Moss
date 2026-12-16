//! Tests of the deploy files and the checks.
//!
//! `fixtures/deploy-golden.json` holds four small projects (the sketch of Rumi's tests with an API, a
//! worker, a web app, Postgres and Redis; a MySQL shop with no web part; a web app alone; a mix with odd
//! names), each with its `GaugeCode`, the `LoadPlan` that Rumi's `planLoad` made for it, and the
//! `DeployPlan` that Rumi's `deployPlan` wrote for each format. The files must be the same text, so the
//! screens show what Rumi showed. The golden file was made by running Rumi's own code on these inputs.

use super::{CheckOptions, DeployOptions, deploy_checks, deploy_plan};
use crate::gauge::types::{Cloud, DeployFormat, DeployPlan, GaugeCode, LoadPlan};
use regex::Regex;
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Deserialize)]
struct Scenario {
    code: GaugeCode,
    plan: LoadPlan,
    runs: BTreeMap<String, Value>,
}

fn golden() -> BTreeMap<String, Scenario> {
    serde_json::from_str(include_str!("fixtures/deploy-golden.json")).unwrap_or_else(|e| panic!("the golden file does not parse: {e}"))
}

fn sketch() -> (GaugeCode, LoadPlan) {
    let mut all = golden();
    let s = all.remove("sketch").unwrap_or_else(|| panic!("no sketch"));
    (s.code, s.plan)
}

/// The arguments of a run from its key: "helm-aws-Shop", "terraform-gcp", "kustomize".
fn args_of(scenario: &str, key: &str) -> (DeployFormat, Option<Cloud>, DeployOptions) {
    let mut parts = key.split('-');
    let format = match parts.next() {
        Some("helm") => DeployFormat::Helm,
        Some("kustomize") => DeployFormat::Kustomize,
        _ => DeployFormat::Terraform,
    };
    let cloud = match parts.next() {
        Some("aws") => Some(Cloud::Aws),
        Some("gcp") => Some(Cloud::Gcp),
        Some("azure") => Some(Cloud::Azure),
        _ => None,
    };
    let name = match scenario {
        "sketch" => (key != "terraform-null-app").then(|| "Shop".to_owned()),
        "other" => Some("Other shop".to_owned()),
        "webOnly" => Some("web only".to_owned()),
        _ => Some("9 Lives".to_owned()),
    };
    (format, cloud, DeployOptions { name })
}

fn files_of(plan: &DeployPlan) -> BTreeMap<String, String> {
    plan.files.iter().map(|f| (f.path.clone(), f.text.clone())).collect()
}

fn file<'a>(files: &'a BTreeMap<String, String>, path: &str) -> &'a str {
    files.get(path).map_or_else(|| panic!("no file {path}"), String::as_str)
}

fn yaml(text: &str) -> Value {
    serde_yaml_ng::from_str(text).unwrap_or_else(|e| panic!("the YAML does not parse: {e}\n{text}"))
}

fn run(code: &GaugeCode, plan: &LoadPlan, format: DeployFormat, cloud: Option<Cloud>, name: Option<&str>) -> DeployPlan {
    deploy_plan(code, plan, format, cloud, &DeployOptions { name: name.map(str::to_owned) })
}

#[test]
fn writes_the_same_files_as_rumi_for_every_golden_run() {
    let mut runs = 0;
    for (scenario, s) in golden() {
        for (key, want) in &s.runs {
            let (format, cloud, options) = args_of(&scenario, key);
            let got = deploy_plan(&s.code, &s.plan, format, cloud, &options);
            let got = serde_json::to_value(&got).unwrap_or(Value::Null);
            runs += 1;
            assert_eq!(got["format"], want["format"], "{scenario}/{key}");
            assert_eq!(got["cloud"], want["cloud"], "{scenario}/{key}");
            let paths = |v: &Value| v["files"].as_array().map(|a| a.iter().map(|f| f["path"].as_str().unwrap_or("").to_owned()).collect::<Vec<_>>());
            assert_eq!(paths(&got), paths(want), "{scenario}/{key}: the files");
            for (g, w) in got["files"].as_array().into_iter().flatten().zip(want["files"].as_array().into_iter().flatten()) {
                let (gt, wt) = (g["text"].as_str().unwrap_or(""), w["text"].as_str().unwrap_or(""));
                // The one change of words: the product is Moss now.
                let wt = &wt.replace("Rumi never runs Terraform.", "Moss never runs Terraform.");
                if gt != wt {
                    let line = gt.lines().zip(wt.lines()).position(|(a, b)| a != b).map_or(0, |i| i + 1);
                    let (a, b) = (gt.lines().nth(line.saturating_sub(1)).unwrap_or(""), wt.lines().nth(line.saturating_sub(1)).unwrap_or(""));
                    panic!("{scenario}/{key}: {} differs at line {line}\n  mine:  {a}\n  rumi:  {b}", g["path"]);
                }
            }
            assert_eq!(got["checks"], want["checks"], "{scenario}/{key}: the checks");
        }
    }
    assert!(runs >= 23, "{runs} golden runs");
}

#[test]
fn writes_a_helm_chart_for_the_server_parts_and_none_for_the_web_app() {
    let (code, plan) = sketch();
    let helm = run(&code, &plan, DeployFormat::Helm, Some(Cloud::Aws), Some("Shop"));
    let paths: Vec<&str> = helm.files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(
        paths,
        [
            "deploy/helm/shop/Chart.yaml",
            "deploy/helm/shop/templates/NOTES.txt",
            "deploy/helm/shop/templates/_helpers.tpl",
            "deploy/helm/shop/templates/api-deployment.yaml",
            "deploy/helm/shop/templates/api-service.yaml",
            "deploy/helm/shop/templates/hpa.yaml",
            "deploy/helm/shop/templates/ingress.yaml",
            "deploy/helm/shop/templates/worker-deployment.yaml",
            "deploy/helm/shop/values.yaml",
        ]
    );
    assert!(!paths.iter().any(|p| p.contains("web-deployment")));
    assert_eq!(helm.cloud, Some(Cloud::Aws));
}

#[test]
fn puts_the_plan_into_values_yaml() {
    let (code, plan) = sketch();
    let helm = run(&code, &plan, DeployFormat::Helm, Some(Cloud::Aws), Some("Shop"));
    let files = files_of(&helm);
    let text = file(&files, "deploy/helm/shop/values.yaml");
    assert_eq!(text.lines().next(), Some("# Gauge: 200,000 users · 1,330 requests a second"));
    let values = yaml(text);
    let api = &values["parts"]["api"];
    assert_eq!(api["replicas"], 6);
    assert_eq!(api["image"]["repository"], "registry.example.com/shop-api");
    assert_eq!(api["resources"]["requests"], serde_json::json!({ "cpu": "750m", "memory": "512Mi" }));
    assert_eq!(api["autoscaling"], serde_json::json!({ "enabled": true, "min": 3, "max": 10, "cpuPercent": 65 }));
    assert_eq!(api["env"], serde_json::json!({ "LOG_LEVEL": "", "PORT": "8080" }));
    assert_eq!(api["secretEnv"]["STRIPE_KEY"], serde_json::json!({ "secret": "shop-secrets", "key": "STRIPE_KEY" }));
    assert_eq!(api["health"], Value::Null);
    assert_eq!(api["ingress"]["host"], "api.example.com");
    assert_eq!(values["postgres"], serde_json::json!({ "external": true, "secretRef": { "name": "shop-secrets", "key": "DATABASE_URL" } }));
    assert!(text.contains("# Managed Postgres in the plan: RDS db.r7g.large"));
    assert_eq!(values["redis"]["external"], true);
    assert_eq!(values["static"]["web"]["host"], "web.example.com");
}

#[test]
fn keeps_secrets_out_of_the_helm_files() {
    let (code, plan) = sketch();
    let helm = run(&code, &plan, DeployFormat::Helm, Some(Cloud::Aws), Some("Shop"));
    let files = files_of(&helm);
    let deployment = file(&files, "deploy/helm/shop/templates/api-deployment.yaml");
    for want in ["secretKeyRef", "readOnlyRootFilesystem: true", "allowPrivilegeEscalation: false", "- ALL"] {
        assert!(deployment.contains(want), "{want}");
    }
    let helpers = file(&files, "deploy/helm/shop/templates/_helpers.tpl");
    assert!(helpers.contains("httpGet:") && helpers.contains("tcpSocket:"));
    let password = Regex::new(r"(?i)password:\s*\S").unwrap_or_else(|e| panic!("{e}"));
    for f in &helm.files {
        assert!(!password.is_match(&f.text), "{}", f.path);
        assert!(!f.text.contains("--from-literal"), "{}", f.path);
    }
    let notes = file(&files, "deploy/helm/shop/templates/NOTES.txt");
    assert!(notes.contains("kubectl create secret generic shop-secrets"));
    for name in ["DATABASE_URL", "REDIS_URL", "STRIPE_KEY"] {
        assert!(notes.contains(&format!("--from-file={name}=./secrets/{name}")), "{name}");
    }
    assert!(notes.contains("registry.example.com/shop-worker:0.1.0"));
    assert!(notes.contains("helm upgrade --install"));
    assert!(notes.contains("Host them on S3 + CloudFront"));
}

#[test]
fn writes_yaml_that_parses_except_the_helm_templates() {
    let (code, plan) = sketch();
    for format in [DeployFormat::Helm, DeployFormat::Kustomize] {
        let out = run(&code, &plan, format, None, Some("Shop"));
        for f in &out.files {
            if !f.path.ends_with(".yaml") || f.path.contains("/templates/") {
                continue;
            }
            yaml(&f.text);
        }
    }
    // The patches of an overlay are YAML too.
    let k = run(&code, &plan, DeployFormat::Kustomize, None, Some("Shop"));
    let files = files_of(&k);
    let production = yaml(file(&files, "deploy/kustomize/overlays/production/kustomization.yaml"));
    for patch in production["patches"].as_array().into_iter().flatten() {
        let inner = yaml(patch["patch"].as_str().unwrap_or(""));
        assert!(inner.is_array(), "{inner}");
    }
}

#[test]
fn writes_a_kustomize_base_and_two_overlays_with_secret_references_only() {
    let (code, plan) = sketch();
    let k = run(&code, &plan, DeployFormat::Kustomize, None, Some("Shop"));
    let files = files_of(&k);
    for path in [
        "deploy/kustomize/base/kustomization.yaml",
        "deploy/kustomize/base/api/deployment.yaml",
        "deploy/kustomize/base/api/service.yaml",
        "deploy/kustomize/base/api/hpa.yaml",
        "deploy/kustomize/base/worker/deployment.yaml",
    ] {
        assert!(files.contains_key(path), "{path}");
    }
    let password = Regex::new(r"(?i)password:\s*\S").unwrap_or_else(|e| panic!("{e}"));
    for f in &k.files {
        assert!(!f.text.contains("secretGenerator"), "{}", f.path);
        assert!(!password.is_match(&f.text), "{}", f.path);
    }
    let deployment = yaml(file(&files, "deploy/kustomize/base/api/deployment.yaml"));
    let env = &deployment["spec"]["template"]["spec"]["containers"][0]["env"];
    assert!(env.as_array().is_some_and(|e| e.contains(&serde_json::json!({
        "name": "STRIPE_KEY",
        "valueFrom": { "secretKeyRef": { "name": "shop-secrets", "key": "STRIPE_KEY" } }
    }))));
    assert!(file(&files, "deploy/kustomize/base/kustomization.yaml").contains("# Make the Secret shop-secrets in each namespace before you apply."));
    let staging = yaml(file(&files, "deploy/kustomize/overlays/staging/kustomization.yaml"));
    assert!(staging["replicas"].as_array().is_some_and(|r| r.contains(&serde_json::json!({ "name": "shop-api", "count": 1 }))));
    assert!(staging["patches"].as_array().is_some_and(|p| !p.is_empty()));
    let production = yaml(file(&files, "deploy/kustomize/overlays/production/kustomization.yaml"));
    assert!(production["replicas"].as_array().is_some_and(|r| r.contains(&serde_json::json!({ "name": "shop-api", "count": 6 }))));
    assert_eq!(production["namespace"], "shop");
}

#[test]
fn writes_terraform_for_each_cloud_with_no_password_in_the_files() {
    let (code, plan) = sketch();
    let expected: [(Cloud, &str, &[&str]); 3] = [
        (
            Cloud::Aws,
            "aws",
            &["manage_master_user_password = true", "multi_az               = true", "terraform-aws-modules/eks/aws", "aws_cloudfront_origin_access_control"],
        ),
        (Cloud::Gcp, "gcp", &["availability_type           = \"REGIONAL\"", "random_password", "google_redis_instance"]),
        (Cloud::Azure, "azure", &["random_password", "azurerm_key_vault_secret", "ZoneRedundant", "azurerm_redis_cache"]),
    ];
    let password = Regex::new(r#"(?i)password\s*=\s*""#).unwrap_or_else(|e| panic!("{e}"));
    let value = Regex::new(r#"(?:secret_string|secret_data|value)\s*=\s*""#).unwrap_or_else(|e| panic!("{e}"));
    let version = Regex::new(r#"version\s+= "~> \d"#).unwrap_or_else(|e| panic!("{e}"));
    for (cloud, name, wants) in expected {
        let tf = run(&code, &plan, DeployFormat::Terraform, Some(cloud), Some("Shop"));
        let dir = format!("deploy/terraform/{name}");
        let paths: Vec<&str> = tf.files.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths, [format!("{dir}/main.tf"), format!("{dir}/outputs.tf"), format!("{dir}/variables.tf"), format!("{dir}/versions.tf")]);
        let files = files_of(&tf);
        let versions = file(&files, &format!("{dir}/versions.tf"));
        assert!(versions.contains("required_providers") && version.is_match(versions));
        assert!(file(&files, &format!("{dir}/outputs.tf")).contains("sensitive   = true"));
        let main = file(&files, &format!("{dir}/main.tf"));
        assert!(main.contains("Moss never runs Terraform."));
        for want in wants {
            assert!(main.contains(want), "{name}: {want}");
        }
        for f in &tf.files {
            assert!(!password.is_match(&f.text) && !value.is_match(&f.text), "{}", f.path);
            // The braces of each file are balanced.
            let (open, close) = (f.text.matches('{').count(), f.text.matches('}').count());
            assert_eq!(open, close, "{}", f.path);
        }
    }
    let aws = run(&code, &plan, DeployFormat::Terraform, Some(Cloud::Aws), None);
    let files = files_of(&aws);
    let variables = file(&files, "deploy/terraform/aws/variables.tf");
    assert!(variables.contains("default     = \"db.r7g.large\""));
    assert!(variables.contains("default     = \"m7g.xlarge\""));
    assert!(!variables.contains("variable \"db_password\""));
}

#[test]
fn writes_terraform_for_aws_when_no_cloud_is_given() {
    let (code, plan) = sketch();
    let tf = run(&code, &plan, DeployFormat::Terraform, None, None);
    assert_eq!(tf.cloud, Some(Cloud::Aws));
    assert!(tf.files.first().is_some_and(|f| f.path.starts_with("deploy/terraform/aws/")));
}

#[test]
fn lists_the_checks_before_a_deploy() {
    let (code, plan) = sketch();
    let checks = deploy_checks(&code, &plan, &CheckOptions { name: Some("Shop".into()), cloud: Some(Cloud::Aws) });
    let find = |kind: &str| checks.iter().find(|c| serde_json::to_value(c.kind).ok().and_then(|v| v.as_str().map(str::to_owned)).as_deref() == Some(kind));
    let secret = find("secret").map(|c| c.detail.clone()).unwrap_or_default();
    assert!(secret.contains("STRIPE_KEY") && secret.contains("DATABASE_URL"));
    let health = checks.iter().find(|c| c.part_id.as_deref() == Some("api") && c.title == "No health check").map(|c| c.detail.clone()).unwrap_or_default();
    assert!(health.contains("No health check: the API has no /healthz route. The chart needs one for its probes."));
    let docker = find("dockerfile");
    assert_eq!(docker.and_then(|c| c.part_id.as_deref()), Some("worker"));
    assert_eq!(docker.map(|c| c.detail.as_str()), Some("No Dockerfile for the worker. Moss can write one from the API Dockerfile."));
    assert!(find("tls").is_some());
    assert!(find("image").is_some_and(|c| c.detail.contains("linux/arm64")));
    assert!(find("migrations").is_some_and(|c| c.detail.contains("migrations/001_init.sql")));
    let helm = run(&code, &plan, DeployFormat::Helm, Some(Cloud::Aws), Some("Shop"));
    assert_eq!(helm.checks, checks);
    // No arm64 note for the other clouds.
    let gcp = deploy_checks(&code, &plan, &CheckOptions { name: Some("Shop".into()), cloud: Some(Cloud::Gcp) });
    assert!(gcp.iter().all(|c| !c.detail.contains("arm64")));
}

#[test]
fn gives_the_same_files_for_the_same_input() {
    let formats = [
        (DeployFormat::Helm, None),
        (DeployFormat::Kustomize, None),
        (DeployFormat::Terraform, Some(Cloud::Aws)),
        (DeployFormat::Terraform, Some(Cloud::Gcp)),
        (DeployFormat::Terraform, Some(Cloud::Azure)),
    ];
    for (format, cloud) in formats {
        let (code, plan) = sketch();
        let (code2, plan2) = sketch();
        assert_eq!(run(&code, &plan, format, cloud, Some("Shop")), run(&code2, &plan2, format, cloud, Some("Shop")));
    }
}

#[test]
fn makes_a_dns_name_from_the_name_of_the_app() {
    let (code, plan) = sketch();
    let named = run(&code, &plan, DeployFormat::Helm, None, Some("  My Shop!! 2026 "));
    assert_eq!(named.files.first().map(|f| f.path.as_str()), Some("deploy/helm/my-shop-2026/Chart.yaml"));
    let plain = run(&code, &plan, DeployFormat::Helm, None, None);
    assert_eq!(plain.files.first().map(|f| f.path.as_str()), Some("deploy/helm/app/Chart.yaml"));
    let long = run(&code, &plan, DeployFormat::Kustomize, None, Some(&"x".repeat(80)));
    let files = files_of(&long);
    let base = yaml(file(&files, "deploy/kustomize/base/kustomization.yaml"));
    assert_eq!(base["labels"][0]["pairs"]["app.kubernetes.io/part-of"].as_str().map(str::len), Some(40));
}

#[test]
fn every_path_is_under_deploy_and_no_file_holds_a_secret_value() {
    // The code names its secrets. A value of a secret never reaches the files: the only text that comes
    // from the code is a name, so a secret-looking value in a name of a part must not leak either.
    let (mut code, plan) = sketch();
    for part in &mut code.parts {
        part.secrets.push("TOPSECRETVALUE_TOKEN".into());
    }
    for format in [DeployFormat::Helm, DeployFormat::Kustomize, DeployFormat::Terraform] {
        for cloud in [None, Some(Cloud::Aws), Some(Cloud::Gcp), Some(Cloud::Azure)] {
            let out = run(&code, &plan, format, cloud, Some("Shop"));
            for f in &out.files {
                assert!(f.path.starts_with("deploy/") && !f.path.contains(".."), "{}", f.path);
                assert!(!f.path.split('/').any(crate::util::is_secret_name), "{}", f.path);
            }
        }
    }
}

#[test]
fn deploys_the_plan_that_plan_load_makes() {
    // End to end: the load plan of this crate for the sketch gives the same files as Rumi's plan did.
    let all = golden();
    let Some(s) = all.get("sketch") else { panic!("no sketch") };
    let machine = crate::gauge::types::Machine { cores: 10, memory_gb: 32.0, label: "this Mac".into() };
    let inputs = crate::gauge::types::LoadInputs { users: 200_000.0, ..super::DEFAULT_INPUTS };
    let plan = super::plan_load(&s.code, &inputs, &[], &machine);
    for key in ["helm-aws-Shop", "kustomize-Shop", "terraform-aws-Shop", "terraform-gcp-Shop", "terraform-azure-Shop"] {
        let (format, cloud, options) = args_of("sketch", key);
        let mine = deploy_plan(&s.code, &plan, format, cloud, &options);
        let want = &s.runs[key];
        for (g, w) in mine.files.iter().zip(want["files"].as_array().into_iter().flatten()) {
            let wt = w["text"].as_str().unwrap_or("").replace("Rumi never runs Terraform.", "Moss never runs Terraform.");
            assert_eq!(g.text, wt, "{key}: {}", g.path);
        }
        assert_eq!(mine.files.len(), want["files"].as_array().map_or(0, Vec::len), "{key}");
    }
}
