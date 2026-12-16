//! Helm: a chart for the server parts of a project (`plan/helm.ts` of Rumi).
//!
//! values.yaml holds the sizes of the load plan. The templates name each secret with a secretKeyRef,
//! so no file holds a secret value. A static web app gets no Deployment: it goes to the CDN of the
//! cloud.

use super::clouds::{choose_cache, choose_sql};
use super::shared::{DeployModel, IMAGE_TAG, RUN_AS_USER, ServerUnit, StoreUnit};
use super::util::{engine_name, format_rate, format_users, is_sql_server, js_round, num_text};
use super::yaml::{Yaml, YamlOptions, map, note, to_yaml};
use crate::gauge::types::{Cloud, DeployFile, Engine, PartKind};

pub fn helm_files(model: &DeployModel, cloud: Option<Cloud>) -> Vec<DeployFile> {
    let root = format!("deploy/helm/{}", model.app);
    let mut files: Vec<DeployFile> = vec![
        DeployFile { path: format!("{root}/Chart.yaml"), text: chart_yaml(model) },
        DeployFile { path: format!("{root}/values.yaml"), text: values_yaml(model, cloud) },
        DeployFile { path: format!("{root}/templates/_helpers.tpl"), text: helpers_tpl(&model.app) },
    ];
    for unit in &model.servers {
        files.push(DeployFile { path: format!("{root}/templates/{}-deployment.yaml", unit.id), text: deployment_template(&model.app, unit) });
        if unit.port.is_some() {
            files.push(DeployFile { path: format!("{root}/templates/{}-service.yaml", unit.id), text: service_template(&model.app, unit) });
        }
    }
    if !model.servers.is_empty() {
        files.push(DeployFile { path: format!("{root}/templates/hpa.yaml"), text: hpa_template(model) });
    }
    if model.servers.iter().any(|s| s.host.is_some()) {
        files.push(DeployFile { path: format!("{root}/templates/ingress.yaml"), text: ingress_template(model) });
    }
    files.push(DeployFile { path: format!("{root}/templates/NOTES.txt"), text: notes_text(model, cloud) });
    files
}

// ---------------------------------------------------------------------------
// Chart.yaml and values.yaml
// ---------------------------------------------------------------------------

fn chart_yaml(model: &DeployModel) -> String {
    to_yaml(
        &map(vec![
            ("apiVersion", Yaml::from("v2")),
            ("name", Yaml::from(&model.app)),
            ("description", Yaml::from(format!("Kubernetes chart for {}. Gauge made it from the code and the load plan.", model.app))),
            ("type", Yaml::from("application")),
            ("version", Yaml::from("0.1.0")),
            ("appVersion", Yaml::from(IMAGE_TAG)),
        ]),
        &YamlOptions::header(vec![model.header.clone()]),
    )
}

fn values_yaml(model: &DeployModel, cloud: Option<Cloud>) -> String {
    let mut values: Vec<(String, Yaml)> = vec![
        ("nameOverride".into(), Yaml::from("")),
        ("fullnameOverride".into(), Yaml::from("")),
        (
            "podSecurityContext".into(),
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
        ("secrets".into(), note("Make this Secret before you install. NOTES.txt shows how.", map(vec![("name", Yaml::from(&model.secret_name))]))),
        (
            "ingress".into(),
            map(vec![
                ("enabled", Yaml::Bool(model.servers.iter().any(|s| s.host.is_some()))),
                ("className", Yaml::from("")),
                ("tlsSecret", note("The Secret with the TLS certificate of the hosts.", Yaml::from(&model.tls_secret))),
            ]),
        ),
        ("parts".into(), map(model.servers.iter().map(|unit| (unit.id.clone(), note(part_note(unit), part_values(model, unit)))).collect())),
    ];
    if !model.statics.is_empty() {
        values.push((
            "static".into(),
            map(model
                .statics
                .iter()
                .map(|unit| {
                    (
                        unit.id.clone(),
                        note("A static web app. Host its files on the CDN of the cloud. The chart does not run it.", map(vec![("host", Yaml::from(&unit.host))])),
                    )
                })
                .collect()),
        ));
    }
    for unit in &model.stores {
        if unit.store.engine == Engine::Sqlite {
            continue;
        }
        values.push((
            unit.key.clone(),
            note(
                managed_note(unit, cloud),
                map(vec![
                    ("external", Yaml::Bool(true)),
                    ("secretRef", map(vec![("name", Yaml::from(&model.secret_name)), ("key", Yaml::from(&unit.env_name))])),
                ]),
            ),
        ));
    }
    to_yaml(
        &map(values),
        &YamlOptions::header(vec![
            model.header.clone(),
            "Gauge sized these values from the load plan. Change them to fit your cluster.".into(),
            "The files name the secrets. They never hold a secret value.".into(),
        ]),
    )
}

fn part_note(unit: &ServerUnit) -> String {
    let what = if unit.part.kind == PartKind::Worker { "jobs" } else { "requests" };
    format!(
        "{} · {} {what} a second at the peak · {}% CPU use",
        unit.part.runtime,
        format_rate(unit.plan.rps),
        num_text(js_round(unit.plan.load * 100.0))
    )
}

fn part_values(model: &DeployModel, unit: &ServerUnit) -> Yaml {
    let plan = &unit.plan;
    let env = map(unit
        .env
        .iter()
        .map(|name| {
            let value = match unit.port {
                Some(port) if name == "PORT" => num_text(f64::from(port)),
                _ => String::new(),
            };
            (name.clone(), Yaml::from(value))
        })
        .collect());
    let secret_env = map(unit
        .secret_env
        .iter()
        .map(|name| (name.clone(), map(vec![("secret", Yaml::from(&model.secret_name)), ("key", Yaml::from(name))])))
        .collect());
    let health = if unit.health.is_some() {
        format!("The probes call {}.", unit.health.as_deref().unwrap_or(""))
    } else if unit.port.is_some() {
        "No health route in the code. The probes check the TCP port.".to_owned()
    } else {
        "No port in the code. The chart makes no Service and no probes.".to_owned()
    };
    let autoscaling = match &plan.autoscale {
        None => map(vec![
            ("enabled", Yaml::Bool(false)),
            ("min", Yaml::from(plan.replicas)),
            ("max", Yaml::from(plan.replicas)),
            ("cpuPercent", Yaml::from(65u32)),
        ]),
        Some(a) => map(vec![
            ("enabled", Yaml::Bool(true)),
            ("min", Yaml::from(a.min)),
            ("max", Yaml::from(a.max)),
            ("cpuPercent", Yaml::from(a.cpu_percent)),
        ]),
    };
    let mut pairs: Vec<(&str, Yaml)> = vec![
        (
            "image",
            map(vec![("repository", Yaml::from(&unit.image)), ("tag", Yaml::from(IMAGE_TAG)), ("pullPolicy", Yaml::from("IfNotPresent"))]),
        ),
        ("replicas", Yaml::from(plan.replicas)),
        ("port", Yaml::from(unit.port)),
        (
            "resources",
            map(vec![
                ("requests", map(vec![("cpu", Yaml::from(&plan.requests.cpu)), ("memory", Yaml::from(&plan.requests.memory))])),
                ("limits", map(vec![("cpu", Yaml::from(&plan.limits.cpu)), ("memory", Yaml::from(&plan.limits.memory))])),
            ]),
        ),
        ("autoscaling", autoscaling),
        ("env", note("Fill these values. They are not secret. The chart skips an empty value.", env)),
        ("secretEnv", note("Each name gets its value from a key of a Secret.", secret_env)),
        ("health", note(health, Yaml::from(unit.health.clone()))),
    ];
    if let Some(host) = &unit.host {
        pairs.push(("ingress", map(vec![("host", Yaml::from(host)), ("path", Yaml::from("/"))])));
    }
    map(pairs)
}

/// "Managed Postgres in the plan: RDS db.r7g.large, a standby in a second zone, 214 GB."
fn managed_note(unit: &StoreUnit, cloud: Option<Cloud>) -> String {
    let engine = engine_name(unit.store.engine);
    if is_sql_server(unit.store.engine) {
        let one = |c: Cloud| {
            let choice = choose_sql(c, &unit.plan);
            let service = match c {
                Cloud::Aws => "RDS",
                Cloud::Gcp => "Cloud SQL",
                Cloud::Azure => "Flexible Server",
            };
            format!("{service} {}", choice.ty)
        };
        let storage = format!("{} GB", format_users(unit.plan.storage_gb_year));
        return match cloud {
            Some(c) => format!("Managed {engine} in the plan: {}, a standby in a second zone, {storage}.", one(c)),
            None => format!(
                "Managed {engine} in the plan: {} (AWS), {} (GCP) or {} (Azure). Each has a standby in a second zone and {storage}.",
                one(Cloud::Aws),
                one(Cloud::Gcp),
                one(Cloud::Azure)
            ),
        };
    }
    if unit.store.engine == Engine::Redis {
        let one = |c: Cloud| {
            let service = match c {
                Cloud::Aws => "ElastiCache",
                Cloud::Gcp => "Memorystore",
                Cloud::Azure => "Azure Cache",
            };
            format!("{service} {}", choose_cache(c, &unit.plan).ty)
        };
        return match cloud {
            Some(c) => format!("Managed Redis in the plan: {}.", one(c)),
            None => format!("Managed Redis in the plan: {} (AWS), {} (GCP) or {} (Azure).", one(Cloud::Aws), one(Cloud::Gcp), one(Cloud::Azure)),
        };
    }
    format!("{engine} runs outside this chart. Gauge has no managed type for it.")
}

// ---------------------------------------------------------------------------
// Templates
// ---------------------------------------------------------------------------

const HELPERS: &str = r#"{{/* The name of the chart. */}}
{{- define "__APP__.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" }}
{{- end }}

{{/* The full name: the release and the chart, at most 63 characters. */}}
{{- define "__APP__.fullname" -}}
{{- if .Values.fullnameOverride }}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- $name := default .Chart.Name .Values.nameOverride }}
{{- if contains $name .Release.Name }}
{{- .Release.Name | trunc 63 | trimSuffix "-" }}
{{- else }}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" }}
{{- end }}
{{- end }}
{{- end }}

{{/* The labels of all objects. */}}
{{- define "__APP__.labels" -}}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{ include "__APP__.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end }}

{{/* The labels that select the pods. */}}
{{- define "__APP__.selectorLabels" -}}
app.kubernetes.io/name: {{ include "__APP__.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end }}

{{/* The probe of a part: an HTTP call to its health path, else a TCP check of its port. */}}
{{- define "__APP__.probe" -}}
{{- if .health -}}
httpGet:
  path: {{ .health }}
  port: http
{{- else -}}
tcpSocket:
  port: http
{{- end -}}
{{- end }}
"#;

fn helpers_tpl(app: &str) -> String {
    HELPERS.replace("__APP__", app)
}

const DEPLOYMENT: &str = r#"{{- with index .Values.parts "__ID__" }}
apiVersion: apps/v1
kind: Deployment
metadata:
  name: {{ include "__APP__.fullname" $ }}-__ID__
  labels:
    {{- include "__APP__.labels" $ | nindent 4 }}
    app.kubernetes.io/component: __ID__
spec:
  {{- if not .autoscaling.enabled }}
  replicas: {{ .replicas }}
  {{- end }}
  selector:
    matchLabels:
      {{- include "__APP__.selectorLabels" $ | nindent 6 }}
      app.kubernetes.io/component: __ID__
  template:
    metadata:
      labels:
        {{- include "__APP__.selectorLabels" $ | nindent 8 }}
        app.kubernetes.io/component: __ID__
    spec:
      automountServiceAccountToken: false
      securityContext:
        {{- toYaml $.Values.podSecurityContext | nindent 8 }}
      containers:
        - name: __ID__
          image: "{{ .image.repository }}:{{ .image.tag }}"
          imagePullPolicy: {{ .image.pullPolicy }}
          {{- if .port }}
          ports:
            - name: http
              containerPort: {{ .port }}
          {{- end }}
          env:
            {{- range $name, $value := .env }}
            {{- if $value }}
            - name: {{ $name }}
              value: {{ $value | quote }}
            {{- end }}
            {{- end }}
            {{- range $name, $ref := .secretEnv }}
            - name: {{ $name }}
              valueFrom:
                secretKeyRef:
                  name: {{ $ref.secret }}
                  key: {{ $ref.key }}
            {{- end }}
          resources:
            {{- toYaml .resources | nindent 12 }}
          {{- if .port }}
          readinessProbe:
            {{- include "__APP__.probe" . | nindent 12 }}
            periodSeconds: 10
          livenessProbe:
            {{- include "__APP__.probe" . | nindent 12 }}
            initialDelaySeconds: 10
            periodSeconds: 20
          {{- end }}
          securityContext:
            allowPrivilegeEscalation: false
            readOnlyRootFilesystem: true
            runAsNonRoot: true
            capabilities:
              drop:
                - ALL
          volumeMounts:
            - name: tmp
              mountPath: /tmp
      volumes:
        - name: tmp
          emptyDir: {}
{{- end }}
"#;

fn deployment_template(app: &str, unit: &ServerUnit) -> String {
    DEPLOYMENT.replace("__APP__", app).replace("__ID__", &unit.id)
}

const SERVICE: &str = r#"{{- with index .Values.parts "__ID__" }}
apiVersion: v1
kind: Service
metadata:
  name: {{ include "__APP__.fullname" $ }}-__ID__
  labels:
    {{- include "__APP__.labels" $ | nindent 4 }}
    app.kubernetes.io/component: __ID__
spec:
  type: ClusterIP
  selector:
    {{- include "__APP__.selectorLabels" $ | nindent 4 }}
    app.kubernetes.io/component: __ID__
  ports:
    - name: http
      port: {{ .port }}
      targetPort: http
{{- end }}
"#;

fn service_template(app: &str, unit: &ServerUnit) -> String {
    SERVICE.replace("__APP__", app).replace("__ID__", &unit.id)
}

const HPA: &str = r#"{{- with index .Values.parts "__ID__" }}
{{- if .autoscaling.enabled }}
---
apiVersion: autoscaling/v2
kind: HorizontalPodAutoscaler
metadata:
  name: {{ include "__APP__.fullname" $ }}-__ID__
  labels:
    {{- include "__APP__.labels" $ | nindent 4 }}
    app.kubernetes.io/component: __ID__
spec:
  scaleTargetRef:
    apiVersion: apps/v1
    kind: Deployment
    name: {{ include "__APP__.fullname" $ }}-__ID__
  minReplicas: {{ .autoscaling.min }}
  maxReplicas: {{ .autoscaling.max }}
  metrics:
    - type: Resource
      resource:
        name: cpu
        target:
          type: Utilization
          averageUtilization: {{ .autoscaling.cpuPercent }}
{{- end }}
{{- end }}
"#;

fn hpa_template(model: &DeployModel) -> String {
    model.servers.iter().map(|unit| HPA.replace("__APP__", &model.app).replace("__ID__", &unit.id)).collect()
}

const INGRESS_RULE: &str = r#"    - host: {{ __HOST__ | quote }}
      http:
        paths:
          - path: {{ __PATH__ | default "/" }}
            pathType: Prefix
            backend:
              service:
                name: {{ include "__APP__.fullname" . }}-__ID__
                port:
                  name: http"#;

const INGRESS: &str = r#"{{- if .Values.ingress.enabled }}
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: {{ include "__APP__.fullname" . }}
  labels:
    {{- include "__APP__.labels" . | nindent 4 }}
spec:
  {{- with .Values.ingress.className }}
  ingressClassName: {{ . }}
  {{- end }}
  tls:
    - secretName: {{ .Values.ingress.tlsSecret }}
      hosts:
__TLS_HOSTS__
  rules:
__RULES__
{{- end }}
"#;

fn ingress_template(model: &DeployModel) -> String {
    let app = &model.app;
    let hosted: Vec<&ServerUnit> = model.servers.iter().filter(|s| s.host.is_some()).collect();
    let value = |id: &str, key: &str| format!("(index .Values.parts \"{id}\").ingress.{key}");
    let tls_hosts: Vec<String> = hosted.iter().map(|s| format!("        - {{{{ {} | quote }}}}", value(&s.id, "host"))).collect();
    let rules: Vec<String> = hosted
        .iter()
        .map(|s| {
            INGRESS_RULE
                .replace("__HOST__", &value(&s.id, "host"))
                .replace("__PATH__", &value(&s.id, "path"))
                .replace("__APP__", app)
                .replace("__ID__", &s.id)
        })
        .collect();
    // The names are DNS labels, so no value holds one of the tokens.
    INGRESS.replace("__APP__", app).replace("__TLS_HOSTS__", &tls_hosts.join("\n")).replace("__RULES__", &rules.join("\n"))
}

fn notes_text(model: &DeployModel, cloud: Option<Cloud>) -> String {
    let mut lines: Vec<String> = vec![
        "Gauge made this chart from the code and the load plan.".into(),
        format!("{}.", model.header),
        String::new(),
        "Do these steps before the pods can start:".into(),
        String::new(),
    ];
    let mut step = 1;
    if !model.secrets.is_empty() {
        lines.push(format!("{step}. Make the Secret {}. Put each value in a file that you do not commit. Then run:", model.secret_name));
        step += 1;
        lines.push(String::new());
        lines.push(format!("   kubectl create secret generic {} --namespace {{{{ .Release.Namespace }}}} \\", model.secret_name));
        for (i, name) in model.secrets.iter().enumerate() {
            lines.push(format!("     --from-file={name}=./secrets/{name}{}", if i + 1 < model.secrets.len() { " \\" } else { "" }));
        }
        lines.push(String::new());
    }
    let hosts: Vec<&str> = model.servers.iter().filter_map(|s| s.host.as_deref()).collect();
    if !hosts.is_empty() {
        lines.push(format!("{step}. Make the TLS Secret {} with the certificate of {}.", model.tls_secret, hosts.join(", ")));
        step += 1;
        lines.push(String::new());
    }
    lines.push(format!("{step}. Push the images. Change registry.example.com to the name of your registry:"));
    step += 1;
    lines.push(String::new());
    lines.extend(model.servers.iter().map(|s| format!("   {}:{IMAGE_TAG}", s.image)));
    lines.push(String::new());
    let managed: Vec<&StoreUnit> = model.stores.iter().filter(|s| s.store.engine != Engine::Sqlite).collect();
    if !managed.is_empty() {
        let mut names: Vec<&str> = Vec::new();
        for s in &managed {
            let n = engine_name(s.store.engine);
            if !names.contains(&n) {
                names.push(n);
            }
        }
        lines.push(format!(
            "{step}. Make the managed {}. The Terraform files of Gauge can make them. Put their addresses in the Secret.",
            names.join(" and ")
        ));
        step += 1;
        lines.push(String::new());
    }
    lines.push(format!("{step}. Install the chart, or upgrade it after a change:"));
    step += 1;
    lines.push(String::new());
    lines.push(format!(
        "   helm upgrade --install {{{{ .Release.Name }}}} ./deploy/helm/{} --namespace {{{{ .Release.Namespace }}}} --create-namespace",
        model.app
    ));
    lines.push(String::new());
    if !model.statics.is_empty() {
        let cdn = match cloud {
            Some(Cloud::Aws) => "S3 + CloudFront",
            Some(Cloud::Gcp) => "Cloud Storage + Cloud CDN",
            Some(Cloud::Azure) => "Storage + Front Door",
            None => "the CDN of your cloud",
        };
        let names: Vec<&str> = model.statics.iter().map(|s| s.id.as_str()).collect();
        lines.push(format!("{step}. The {} part is static files. Host them on {cdn}. The chart does not run it.", names.join(", ")));
        lines.push(String::new());
    }
    format!("{}\n", lines.join("\n").trim_end())
}
