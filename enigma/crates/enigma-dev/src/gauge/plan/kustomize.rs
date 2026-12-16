//! Kustomize: a base with the planned sizes, and two overlays (`plan/kustomize.ts` of Rumi).
//!
//! Staging runs one replica of each part with smaller resources. Production runs the replicas and the
//! resources of the load plan. Secrets come only from a secretKeyRef to a Secret that the user makes.

use super::shared::{DeployModel, IMAGE_TAG, RUN_AS_USER, ServerUnit};
use super::util::{num_text, round_up_to};
use super::yaml::{Yaml, YamlOptions, list, map, note, to_yaml, to_yaml_plain};
use crate::gauge::types::DeployFile;

const KUSTOMIZE_API: &str = "kustomize.config.k8s.io/v1beta1";

pub fn kustomize_files(model: &DeployModel) -> Vec<DeployFile> {
    let base = "deploy/kustomize/base";
    let mut files: Vec<DeployFile> = Vec::new();
    let mut resources: Vec<String> = Vec::new();
    for unit in &model.servers {
        files.push(DeployFile { path: format!("{base}/{}/deployment.yaml", unit.id), text: to_yaml_plain(&deployment(model, unit)) });
        resources.push(format!("{}/deployment.yaml", unit.id));
        if unit.port.is_some() {
            files.push(DeployFile { path: format!("{base}/{}/service.yaml", unit.id), text: to_yaml_plain(&service(model, unit)) });
            resources.push(format!("{}/service.yaml", unit.id));
        }
        if unit.plan.autoscale.is_some() {
            files.push(DeployFile { path: format!("{base}/{}/hpa.yaml", unit.id), text: to_yaml_plain(&hpa(model, unit)) });
            resources.push(format!("{}/hpa.yaml", unit.id));
        }
    }
    if model.servers.iter().any(|s| s.host.is_some()) {
        files.push(DeployFile { path: format!("{base}/ingress.yaml"), text: to_yaml_plain(&ingress(model)) });
        resources.push("ingress.yaml".to_owned());
    }
    files.push(DeployFile { path: format!("{base}/kustomization.yaml"), text: base_kustomization(model, &resources) });
    files.push(DeployFile { path: "deploy/kustomize/overlays/staging/kustomization.yaml".into(), text: overlay(model, true) });
    files.push(DeployFile { path: "deploy/kustomize/overlays/production/kustomization.yaml".into(), text: overlay(model, false) });
    files
}

// ---------------------------------------------------------------------------
// Base
// ---------------------------------------------------------------------------

fn labels_of(model: &DeployModel, unit: &ServerUnit) -> Yaml {
    map(vec![("app.kubernetes.io/name", Yaml::from(&model.app)), ("app.kubernetes.io/component", Yaml::from(&unit.id))])
}

fn probe_of(unit: &ServerUnit, extra: Vec<(&str, Yaml)>) -> Yaml {
    let mut pairs: Vec<(&str, Yaml)> = match &unit.health {
        Some(path) => vec![("httpGet", map(vec![("path", Yaml::from(path)), ("port", Yaml::from("http"))]))],
        None => vec![("tcpSocket", map(vec![("port", Yaml::from("http"))]))],
    };
    pairs.extend(extra);
    map(pairs)
}

fn requests_limits(unit: &ServerUnit) -> Yaml {
    map(vec![
        ("requests", map(vec![("cpu", Yaml::from(&unit.plan.requests.cpu)), ("memory", Yaml::from(&unit.plan.requests.memory))])),
        ("limits", map(vec![("cpu", Yaml::from(&unit.plan.limits.cpu)), ("memory", Yaml::from(&unit.plan.limits.memory))])),
    ])
}

fn deployment(model: &DeployModel, unit: &ServerUnit) -> Yaml {
    let labels = labels_of(model, unit);
    let uses_port = unit.env.iter().any(|n| n == "PORT") && unit.port.is_some();
    let mut env: Vec<Yaml> = Vec::new();
    if let (true, Some(port)) = (uses_port, unit.port) {
        env.push(map(vec![("name", Yaml::from("PORT")), ("value", Yaml::from(num_text(f64::from(port))))]));
    }
    for name in &unit.secret_env {
        env.push(map(vec![
            ("name", Yaml::from(name)),
            ("valueFrom", map(vec![("secretKeyRef", map(vec![("name", Yaml::from(&model.secret_name)), ("key", Yaml::from(name))]))])),
        ]));
    }
    let plain: Vec<&String> = unit.env.iter().filter(|n| !(n.as_str() == "PORT" && uses_port)).collect();
    let mut container: Vec<(&str, Yaml)> = vec![
        ("name", Yaml::from(&unit.id)),
        ("image", Yaml::from(format!("{}:{IMAGE_TAG}", unit.image))),
        ("imagePullPolicy", Yaml::from("IfNotPresent")),
    ];
    if let Some(port) = unit.port {
        container.push(("ports", list(vec![map(vec![("name", Yaml::from("http")), ("containerPort", Yaml::from(port))])])));
    }
    container.push((
        "env",
        if plain.is_empty() {
            list(env)
        } else {
            let names: Vec<&str> = plain.iter().map(|s| s.as_str()).collect();
            note(format!("The code also reads {}. Add them here with their values. They are not secret.", names.join(", ")), list(env))
        },
    ));
    container.push(("resources", requests_limits(unit)));
    if unit.port.is_some() {
        container.push(("readinessProbe", probe_of(unit, vec![("periodSeconds", Yaml::from(10u32))])));
        container.push(("livenessProbe", probe_of(unit, vec![("initialDelaySeconds", Yaml::from(10u32)), ("periodSeconds", Yaml::from(20u32))])));
    }
    container.push((
        "securityContext",
        map(vec![
            ("allowPrivilegeEscalation", Yaml::Bool(false)),
            ("readOnlyRootFilesystem", Yaml::Bool(true)),
            ("runAsNonRoot", Yaml::Bool(true)),
            ("capabilities", map(vec![("drop", list(vec![Yaml::from("ALL")]))])),
        ]),
    ));
    container.push(("volumeMounts", list(vec![map(vec![("name", Yaml::from("tmp")), ("mountPath", Yaml::from("/tmp"))])])));

    map(vec![
        ("apiVersion", Yaml::from("apps/v1")),
        ("kind", Yaml::from("Deployment")),
        ("metadata", map(vec![("name", Yaml::from(&unit.name)), ("labels", labels.clone())])),
        (
            "spec",
            map(vec![
                ("replicas", Yaml::from(unit.plan.replicas)),
                ("selector", map(vec![("matchLabels", labels.clone())])),
                (
                    "template",
                    map(vec![
                        ("metadata", map(vec![("labels", labels)])),
                        (
                            "spec",
                            map(vec![
                                ("automountServiceAccountToken", Yaml::Bool(false)),
                                (
                                    "securityContext",
                                    note(
                                        "The pods run as a user that is not root. The image must allow it.",
                                        map(vec![
                                            ("runAsNonRoot", Yaml::Bool(true)),
                                            ("runAsUser", Yaml::from(RUN_AS_USER)),
                                            ("runAsGroup", Yaml::from(RUN_AS_USER)),
                                            ("seccompProfile", map(vec![("type", Yaml::from("RuntimeDefault"))])),
                                        ]),
                                    ),
                                ),
                                ("containers", list(vec![map(container)])),
                                ("volumes", list(vec![map(vec![("name", Yaml::from("tmp")), ("emptyDir", map(Vec::<(String, Yaml)>::new()))])])),
                            ]),
                        ),
                    ]),
                ),
            ]),
        ),
    ])
}

fn service(model: &DeployModel, unit: &ServerUnit) -> Yaml {
    let labels = labels_of(model, unit);
    map(vec![
        ("apiVersion", Yaml::from("v1")),
        ("kind", Yaml::from("Service")),
        ("metadata", map(vec![("name", Yaml::from(&unit.name)), ("labels", labels.clone())])),
        (
            "spec",
            map(vec![
                ("type", Yaml::from("ClusterIP")),
                ("selector", labels),
                ("ports", list(vec![map(vec![("name", Yaml::from("http")), ("port", Yaml::from(unit.port)), ("targetPort", Yaml::from("http"))])])),
            ]),
        ),
    ])
}

fn hpa(model: &DeployModel, unit: &ServerUnit) -> Yaml {
    let scale = unit.plan.autoscale.as_ref();
    map(vec![
        ("apiVersion", Yaml::from("autoscaling/v2")),
        ("kind", Yaml::from("HorizontalPodAutoscaler")),
        ("metadata", map(vec![("name", Yaml::from(&unit.name)), ("labels", labels_of(model, unit))])),
        (
            "spec",
            map(vec![
                (
                    "scaleTargetRef",
                    map(vec![("apiVersion", Yaml::from("apps/v1")), ("kind", Yaml::from("Deployment")), ("name", Yaml::from(&unit.name))]),
                ),
                ("minReplicas", Yaml::from(scale.map_or(unit.plan.replicas, |s| s.min))),
                ("maxReplicas", Yaml::from(scale.map_or(unit.plan.replicas, |s| s.max))),
                (
                    "metrics",
                    list(vec![map(vec![
                        ("type", Yaml::from("Resource")),
                        (
                            "resource",
                            map(vec![
                                ("name", Yaml::from("cpu")),
                                (
                                    "target",
                                    map(vec![
                                        ("type", Yaml::from("Utilization")),
                                        ("averageUtilization", Yaml::from(scale.map_or(65, |s| s.cpu_percent))),
                                    ]),
                                ),
                            ]),
                        ),
                    ])]),
                ),
            ]),
        ),
    ])
}

fn ingress(model: &DeployModel) -> Yaml {
    let hosted: Vec<&ServerUnit> = model.servers.iter().filter(|s| s.host.is_some()).collect();
    map(vec![
        ("apiVersion", Yaml::from("networking.k8s.io/v1")),
        ("kind", Yaml::from("Ingress")),
        ("metadata", map(vec![("name", Yaml::from(&model.app)), ("labels", map(vec![("app.kubernetes.io/name", Yaml::from(&model.app))]))])),
        (
            "spec",
            map(vec![
                (
                    "tls",
                    note(
                        format!("Make the TLS Secret {} with the certificate of the hosts.", model.tls_secret),
                        list(vec![map(vec![
                            ("secretName", Yaml::from(&model.tls_secret)),
                            ("hosts", list(hosted.iter().map(|s| Yaml::from(s.host.clone())).collect())),
                        ])]),
                    ),
                ),
                (
                    "rules",
                    list(
                        hosted
                            .iter()
                            .map(|s| {
                                map(vec![
                                    ("host", Yaml::from(s.host.clone())),
                                    (
                                        "http",
                                        map(vec![(
                                            "paths",
                                            list(vec![map(vec![
                                                ("path", Yaml::from("/")),
                                                ("pathType", Yaml::from("Prefix")),
                                                (
                                                    "backend",
                                                    map(vec![(
                                                        "service",
                                                        map(vec![("name", Yaml::from(&s.name)), ("port", map(vec![("name", Yaml::from("http"))]))]),
                                                    )]),
                                                ),
                                            ])]),
                                        )]),
                                    ),
                                ])
                            })
                            .collect(),
                    ),
                ),
            ]),
        ),
    ])
}

/// The lines of the `kubectl create secret` command: one `--from-file` for each secret.
fn from_file_lines(secrets: &[String], indent: &str) -> Vec<String> {
    secrets
        .iter()
        .enumerate()
        .map(|(i, name)| format!("{indent}--from-file={name}=./secrets/{name}{}", if i + 1 < secrets.len() { " \\" } else { "" }))
        .collect()
}

fn base_kustomization(model: &DeployModel, resources: &[String]) -> String {
    let mut header = vec![model.header.clone()];
    if !model.secrets.is_empty() {
        header.push(format!("Make the Secret {} in each namespace before you apply.", model.secret_name));
        header.push("Put each value in a file that you do not commit. Then run:".into());
        header.push(format!("  kubectl create secret generic {} --namespace <namespace> \\", model.secret_name));
        header.extend(from_file_lines(&model.secrets, "    "));
        header.push("These files hold no secret value. The pods read each secret with a secretKeyRef.".into());
    }
    to_yaml(
        &map(vec![
            ("apiVersion", Yaml::from(KUSTOMIZE_API)),
            ("kind", Yaml::from("Kustomization")),
            (
                "labels",
                list(vec![map(vec![
                    ("pairs", map(vec![("app.kubernetes.io/part-of", Yaml::from(&model.app))])),
                    ("includeSelectors", Yaml::Bool(false)),
                ])]),
            ),
            ("resources", list(resources.iter().map(Yaml::from).collect())),
        ]),
        &YamlOptions::header(header),
    )
}

// ---------------------------------------------------------------------------
// Overlays
// ---------------------------------------------------------------------------

fn json_patch(op: &str, path: &str, value: Yaml) -> Yaml {
    map(vec![("op", Yaml::from(op)), ("path", Yaml::from(path)), ("value", value)])
}

fn overlay(model: &DeployModel, staging: bool) -> String {
    let mut patches: Vec<Yaml> = Vec::new();
    for unit in &model.servers {
        let resources = if staging { staging_resources(unit) } else { requests_limits(unit) };
        patches.push(map(vec![
            ("target", map(vec![("kind", Yaml::from("Deployment")), ("name", Yaml::from(&unit.name))])),
            ("patch", Yaml::from(to_yaml_plain(&list(vec![json_patch("replace", "/spec/template/spec/containers/0/resources", resources)])))),
        ]));
        if let Some(scale) = &unit.plan.autoscale {
            let (min, max) = if staging { (1, 2) } else { (scale.min, scale.max) };
            patches.push(map(vec![
                ("target", map(vec![("kind", Yaml::from("HorizontalPodAutoscaler")), ("name", Yaml::from(&unit.name))])),
                (
                    "patch",
                    Yaml::from(to_yaml_plain(&list(vec![
                        json_patch("replace", "/spec/minReplicas", Yaml::from(min)),
                        json_patch("replace", "/spec/maxReplicas", Yaml::from(max)),
                    ]))),
                ),
            ]));
        }
    }
    let doc = map(vec![
        ("apiVersion", Yaml::from(KUSTOMIZE_API)),
        ("kind", Yaml::from("Kustomization")),
        ("namespace", Yaml::from(if staging { format!("{}-staging", model.app) } else { model.app.clone() })),
        ("resources", list(vec![Yaml::from("../../base")])),
        (
            "images",
            note(
                "Change the names and the tags to the images that you push.",
                list(
                    model
                        .servers
                        .iter()
                        .map(|s| map(vec![("name", Yaml::from(&s.image)), ("newName", Yaml::from(&s.image)), ("newTag", Yaml::from(IMAGE_TAG))]))
                        .collect(),
                ),
            ),
        ),
        (
            "replicas",
            list(
                model
                    .servers
                    .iter()
                    .map(|s| map(vec![("name", Yaml::from(&s.name)), ("count", Yaml::from(if staging { 1 } else { s.plan.replicas }))]))
                    .collect(),
            ),
        ),
        ("patches", list(patches)),
    ]);
    let header = if staging {
        vec!["Staging: one replica of each part, and smaller resources.".to_owned()]
    } else {
        vec![format!("Production: the replicas and the resources of the load plan. {}.", model.header)]
    };
    to_yaml(&doc, &YamlOptions::header(header))
}

/// A third of the planned CPU and half of the planned memory.
fn staging_resources(unit: &ServerUnit) -> Yaml {
    let memory = round_up_to(unit.plan.memory_mb / 2.0, 64.0).max(128.0);
    map(vec![
        ("requests", map(vec![("cpu", Yaml::from("250m")), ("memory", Yaml::from(format!("{}Mi", num_text(memory))))])),
        ("limits", map(vec![("cpu", Yaml::from("500m")), ("memory", Yaml::from(format!("{}Mi", num_text(round_up_to(memory * 1.5, 64.0)))))])),
    ])
}
