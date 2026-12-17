//! The place finder, file by file (the cases of Rumi's `places.test.ts`), and the call
//! `relay.places` with a real engine, real files and the cache.

use super::address::read_address;
use super::compose::host_port;
use super::normalize::{clean_origin, to_env};
use super::types::{Place, PlaceFile};
use super::{PLACES_MAX_AGE, PlacesCache, find_places, place_json, read_project, register_with, wants_file};
use enigma_core::store::MemoryKey;
use enigma_core::{Conn, Core, CoreOptions, Engine, EngineError, FixedHost, Registry, Repo};
use serde_json::{Value, json};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tempfile::TempDir;

fn one(path: &str, text: &str) -> Vec<Place> {
    find_places(&[PlaceFile { path: path.to_owned(), text: text.to_owned() }])
}

/// "env origin+basePath confidence" of each place.
fn brief(path: &str, text: &str) -> Vec<String> {
    one(path, text)
        .iter()
        .map(|c| format!("{} {}{} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.confidence))
        .collect()
}

fn with_lines(places: &[Place]) -> Vec<String> {
    places
        .iter()
        .map(|c| format!("{} {}{} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.line))
        .collect()
}

// ---------------------------------------------------------------------------
// .env files

#[test]
fn env_files_keep_only_the_origin_and_the_base_path_of_an_address() {
    let found = one(
        ".env.staging",
        "API_URL=https://user:pass@staging.shop.dev/v2?token=abc#x\nDB_PASSWORD=supersecret\n",
    );
    assert_eq!(found.len(), 1);
    let p = &found[0];
    assert_eq!(
        (p.env, p.origin.as_str(), p.base_path.as_deref(), p.path.as_str(), p.line, p.kind, p.confidence, p.more),
        ("staging", "https://staging.shop.dev", Some("/v2"), ".env.staging", 1, "a .env file, the web address only", 2, 0)
    );
    let json = place_json(p).to_string();
    for word in ["pass", "supersecret", "token", "abc", "user"] {
        assert!(!json.contains(word), "{word}");
    }
}

#[test]
fn env_files_read_the_environment_from_the_key_then_the_file() {
    let text = [
        "export API_BASE=\"http://localhost:4000/api\" # dev server",
        "PROD_API_URL=https://api.shop.dev",
        "ORDERS_ENDPOINT='https://orders.shop.dev/v1'",
        "API_KEY=https://key.shop.dev",
        "SLACK_WEBHOOK_URL=https://hooks.chat.dev/services/T0000/B0000/XXXXXXXXXXXXXXXXXXXXXXXX",
        "DATABASE_URL=https://db.shop.dev",
        "API_TIMEOUT=30",
        "REDIRECT_URL=ftp://files.shop.dev",
    ]
    .join("\n");
    assert_eq!(
        brief(".env", &text),
        ["prod https://api.shop.dev 2", "local http://localhost:4000/api 2", "local https://orders.shop.dev/v1 2"]
    );
    assert_eq!(
        brief("apps/web/.env.production.local", "NEXT_PUBLIC_API_URL=https://api.shop.dev/v2"),
        ["prod https://api.shop.dev/v2 2"]
    );
    assert_eq!(brief("deploy/qa.env", "API_HOST=https://qa.shop.dev"), ["qa https://qa.shop.dev 2"]);
    // A file with Windows line ends reads like any other.
    assert_eq!(brief(".env.qa", "API_URL=https://qa.shop.dev\r\nOTHER=1\r\n"), ["qa https://qa.shop.dev 2"]);
}

#[test]
fn env_files_drop_an_address_whose_password_ends_the_host_too_soon() {
    for bad in [
        "API_URL=https://deploy.bot:12#x@staging.shop.dev/v2",
        "API_URL=https://bot:p/ss@staging.shop.dev",
        // A password with "@" and then "/" or "?": its end is not a host.
        "API_URL=https://bot:p@ss/w0rd@staging.shop.dev/v2",
        "API_URL=https://bot:p@ss?x@staging.shop.dev",
        // "user:password" with no host is not a host and a port.
        "API_URL=https://bot:hunter2secret",
    ] {
        assert!(one(".env.staging", bad).is_empty(), "{bad}");
    }
    assert!(read_address("https://staging.shop.dev:99999/v2", None).is_none());
    let a = read_address("https://[::1]:8443/v1", None).expect("an address");
    assert_eq!((a.origin.as_str(), a.base_path.as_deref()), ("https://[::1]:8443", Some("/v1")));
    let a = read_address("https://a:b@staging.shop.dev:443/v1/x?y=1#z", None).expect("an address");
    assert_eq!((a.origin.as_str(), a.base_path.as_deref()), ("https://staging.shop.dev", Some("/v1/x")));
    // A part of the path that looks like a key ends the base path.
    let a = read_address("https://api.shop.dev/v1/4f9a8c7d2e1b0a93/orders", None).expect("an address");
    assert_eq!((a.origin.as_str(), a.base_path.as_deref()), ("https://api.shop.dev", Some("/v1")));
}

#[test]
fn an_env_file_goes_to_the_env_reader_only() {
    // As a README, this line would give a place; as an .env file it gives none.
    assert!(one(".env.staging", "Staging: https://staging.shop.dev").is_empty());
}

// ---------------------------------------------------------------------------
// Spring, config files

#[test]
fn spring_reads_the_address_keys_of_a_profile_file_with_the_default_of_a_placeholder() {
    let text = [
        "orders:",
        "  base-url: https://staging.api.shop.dev/v2",
        "search:",
        "  host: ${SEARCH_HOST:https://search.staging.shop.dev}",
        "spring:",
        "  datasource:",
        "    url: jdbc:postgresql://db:5432/shop",
        "    password: hunter2",
    ]
    .join("\n");
    let found = one("src/main/resources/application-staging.yml", &text);
    assert_eq!(
        with_lines(&found),
        ["staging https://search.staging.shop.dev 4", "staging https://staging.api.shop.dev/v2 2"]
    );
    assert_eq!(found[0].kind, "Spring profile");
    assert!(!found.iter().any(|p| place_json(p).to_string().contains("hunter2")));
}

#[test]
fn spring_reads_the_profiles_of_the_documents_of_one_file_and_properties() {
    let yml = [
        "payments:",
        "  url: https://pay.shop.dev",
        "---",
        "spring:",
        "  config:",
        "    activate:",
        "      on-profile: prod",
        "payments:",
        "  url: https://pay.shop.dev/v3",
    ]
    .join("\n");
    assert_eq!(with_lines(&one("application.yml", &yml)), ["prod https://pay.shop.dev/v3 9"]);
    assert_eq!(
        brief("application-uat.properties", "clients.orders.url=https://uat.shop.dev/orders"),
        ["preprod https://uat.shop.dev/orders 2"]
    );
}

#[test]
fn config_files_by_folder_and_by_name() {
    let json = serde_json::to_string_pretty(&json!({
        "api": { "baseUrl": "https://api.shop.dev/v1" },
        "db": { "url": "https://db.shop.dev" }
    }))
    .expect("json");
    let found = one("config/production.json", &json);
    assert_eq!(with_lines(&found), ["prod https://api.shop.dev/v1 3"]);
    assert_eq!(found[0].kind, "config file of an environment");
    assert_eq!(
        brief("src/Shop/appsettings.Staging.json", "{\"Services\":{\"OrdersUrl\":\"https://stg.shop.dev\"}}"),
        ["staging https://stg.shop.dev 2"]
    );
    assert_eq!(brief("config/dev.yaml", "api:\n  url: https://dev.shop.dev/api\n"), ["dev https://dev.shop.dev/api 2"]);
    assert!(!wants_file("config/default.json"));
}

#[test]
fn angular_environment_files() {
    let prod = "export const environment = {\n  production: true,\n  apiUrl: 'https://api.shop.dev/v1',\n};\n";
    let found = one("src/environments/environment.prod.ts", prod);
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].env, found[0].origin.as_str(), found[0].kind), ("prod", "https://api.shop.dev", "Angular environment file"));
    assert_eq!(found[0].base_path.as_deref(), Some("/v1"));
    assert_eq!(
        brief("src/environments/environment.ts", "export const environment = { apiUrl: 'https://dev-api.shop.dev' };"),
        ["dev https://dev-api.shop.dev 2"]
    );
}

// ---------------------------------------------------------------------------
// Kubernetes, Terraform, Compose

#[test]
fn an_ingress_gives_its_hosts_https_when_tls_covers_them() {
    let text = [
        "apiVersion: networking.k8s.io/v1",
        "kind: Ingress",
        "metadata:",
        "  name: shop",
        "  namespace: shop-staging",
        "spec:",
        "  tls:",
        "    - hosts:",
        "        - \"*.staging.shop.dev\"",
        "      secretName: shop-tls",
        "  rules:",
        "    - host: api.staging.shop.dev",
        "      http:",
        "        paths:",
        "          - path: /v2(/|$)(.*)",
        "    - host: admin.shop-internal.dev",
        "      http:",
        "        paths:",
        "          - path: /",
        "          - path: /admin",
        "---",
        "kind: Service",
        "metadata:",
        "  name: other",
    ]
    .join("\n");
    let found = one("deploy/k8s/ingress.yaml", &text);
    let got: Vec<String> = found
        .iter()
        .map(|c| format!("{} {}{} {} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.confidence, c.line))
        .collect();
    assert_eq!(got, ["staging http://admin.shop-internal.dev/admin 3 16", "staging https://api.staging.shop.dev/v2 3 12"]);
    assert_eq!(found[0].kind, "Kubernetes ingress");
}

#[test]
fn a_route_and_an_ingress_with_no_word_is_prod() {
    let route = "kind: Route\nmetadata:\n  name: shop\nspec:\n  host: shop.apps.example.org\n";
    assert!(one("openshift/route.yaml", route).is_empty());
    let ingress = "kind: Ingress\nspec:\n  rules:\n    - host: api.shop.dev\n";
    assert_eq!(brief("k8s/ingress.yaml", ingress), ["prod http://api.shop.dev 2"]);
    let gateway = "kind: HTTPRoute\nmetadata:\n  namespace: qa\nspec:\n  hostnames:\n    - api.shop.dev\n";
    let found = one("deploy/gateway.yaml", gateway);
    assert_eq!((found[0].env, found[0].origin.as_str(), found[0].kind), ("qa", "https://api.shop.dev", "Kubernetes HTTP route"));
}

#[test]
fn helm_values_give_hosts_and_drop_a_template_or_an_example_host() {
    let text = [
        "image:",
        "  repository: ghcr.io/shop/api",
        "ingress:",
        "  enabled: true",
        "  hosts:",
        "    - host: qa.shop.dev",
        "  tls:",
        "    - secretName: qa-tls",
        "postgresql:",
        "  host: db.qa.shop.dev",
        "publicUrl: https://qa.shop.dev/api",
    ]
    .join("\n");
    let found = one("charts/shop/values-qa.yaml", &text);
    let got: Vec<String> =
        found.iter().map(|c| format!("{} {}{} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.kind)).collect();
    assert_eq!(got, ["qa https://qa.shop.dev Helm values", "qa https://qa.shop.dev/api Helm values"]);
    assert!(one("charts/shop/values.yaml", "ingress:\n  hosts:\n    - host: chart-example.local\n").is_empty());
    assert!(one("k8s/ingress.yaml", "kind: Ingress\nspec:\n  rules:\n    - host: \"{{ .Values.host }}\"\n").is_empty());
}

#[test]
fn terraform_reads_the_names_of_a_and_cname_records_with_their_zone() {
    let text = [
        "variable \"domain\" { default = \"shop.dev\" }",
        "resource \"aws_route53_zone\" \"main\" {",
        "  name = \"${var.domain}\"",
        "}",
        "resource \"aws_route53_record\" \"api_staging\" {",
        "  zone_id = aws_route53_zone.main.zone_id",
        "  name    = \"api\"",
        "  type    = \"A\"",
        "  alias {",
        "    name = aws_lb.api.dns_name",
        "  }",
        "}",
        "resource \"aws_route53_record\" \"verify\" {",
        "  zone_id = aws_route53_zone.main.zone_id",
        "  name    = \"_acme\"",
        "  type    = \"TXT\"",
        "}",
        "# resource \"aws_route53_record\" \"old\" { name = \"old.shop.dev\" }",
        "resource \"cloudflare_record\" \"root\" {",
        "  zone_id = var.zone",
        "  name    = \"@\"",
        "  type    = \"CNAME\"",
        "  content = \"shop.pages.dev\"",
        "}",
    ]
    .join("\n");
    let found = one("infra/dns.tf", &text);
    let got: Vec<String> =
        found.iter().map(|c| format!("{} {} {} {}", c.env, c.origin, c.confidence, c.line)).collect();
    assert_eq!(got, ["prod https://shop.dev 1 21", "staging https://api.shop.dev 2 7"]);
    assert_eq!(found[0].kind, "DNS record in Terraform");
}

#[test]
fn terraform_reads_a_google_record_set_and_uses_the_folders() {
    let text = "resource \"google_dns_record_set\" \"api\" {\n  name = \"api.shop.io.\"\n  type = \"A\"\n  managed_zone = \"shop\"\n}\n";
    assert_eq!(brief("envs/preprod/dns.tf", text), ["preprod https://api.shop.io 2"]);
    let unresolved = "resource \"aws_route53_record\" \"x\" {\n  name = \"${var.env}.shop.dev\"\n}\n";
    assert!(one("dns.tf", unresolved).is_empty());
}

#[test]
fn compose_gives_the_host_ports_of_the_services_without_the_data_stores() {
    let text = [
        "services:",
        "  api:",
        "    build: .",
        "    ports:",
        "      - \"8080:8080\"",
        "      - \"${API_PORT:-8081}:8080\"",
        "      - \"9229:9229\"",
        "  web:",
        "    image: nginx:1.27",
        "    ports:",
        "      - target: 80",
        "        published: \"3000\"",
        "  db:",
        "    image: postgres:16",
        "    ports:",
        "      - \"5432:5432\"",
        "  cache:",
        "    image: redis",
        "    ports: [\"6379:6379\"]",
    ]
    .join("\n");
    let found = one("docker-compose.yml", &text);
    let got: Vec<String> =
        found.iter().map(|c| format!("{} {} {} {}", c.env, c.origin, c.confidence, c.line)).collect();
    assert_eq!(
        got,
        ["local http://localhost:8080 2 5", "local http://localhost:8081 2 6", "local http://localhost:3000 1 12"]
    );
    assert_eq!(found[0].kind, "port in Compose");
    assert_eq!(host_port("127.0.0.1:8081:80/tcp"), Some(8081));
    assert_eq!(host_port("8000-8010:8000-8010"), Some(8000));
    assert_eq!(host_port("3000"), None);
    assert_eq!(host_port("53:53/udp"), None);
}

// ---------------------------------------------------------------------------
// CI, platforms, API descriptions, API clients, docs

#[test]
fn a_github_deploy_job_names_its_environment() {
    let text = [
        "on: push",
        "jobs:",
        "  staging:",
        "    runs-on: ubuntu-latest",
        "    environment:",
        "      name: staging",
        "      url: https://staging.shop.dev/api",
        "  prod:",
        "    environment: { name: production, url: https://shop.dev }",
        "  preview:",
        "    environment:",
        "      name: preview",
        "      url: ${{ steps.deploy.outputs.url }}",
    ]
    .join("\n");
    let found = one(".github/workflows/deploy.yml", &text);
    let got: Vec<String> = found
        .iter()
        .map(|c| format!("{} {}{} {} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.confidence, c.line))
        .collect();
    assert_eq!(got, ["prod https://shop.dev 3 9", "staging https://staging.shop.dev/api 3 7"]);
    assert_eq!(found[0].kind, "GitHub environment");
}

#[test]
fn a_gitlab_environment_and_a_url_that_the_pipeline_fills() {
    let text = [
        "deploy_qa:",
        "  script: ./deploy.sh",
        "  environment:",
        "    name: qa",
        "    url: https://qa.shop.dev",
        "review:",
        "  environment:",
        "    name: review/$CI_COMMIT_REF_SLUG",
        "    url: https://$CI_ENVIRONMENT_SLUG.shop.dev",
    ]
    .join("\n");
    let found = one(".gitlab-ci.yml", &text);
    let got: Vec<String> = found.iter().map(|c| format!("{} {} {}", c.env, c.origin, c.kind)).collect();
    assert_eq!(got, ["qa https://qa.shop.dev GitLab environment"]);
}

#[test]
fn vercel_json_and_netlify_toml() {
    let vercel = serde_json::to_string_pretty(&json!({
        "alias": ["shop.dev"],
        "rewrites": [{ "source": "/api/(.*)", "destination": "https://api.staging.shop.dev/v1/$1" }]
    }))
    .expect("json");
    assert_eq!(
        brief("web/vercel.json", &vercel),
        ["prod https://shop.dev 2", "staging https://api.staging.shop.dev/v1 2"]
    );
    let netlify = [
        "[[redirects]]",
        "  from = \"/api/*\"",
        "  to = \"https://api.shop.dev/v2/:splat\"",
        "[context.staging.environment]",
        "  API_URL = \"https://stg-api.shop.dev\"",
        "[context.deploy-preview.environment]",
        "  API_URL = \"https://preview-api.shop.dev\"",
    ]
    .join("\n");
    assert_eq!(brief("netlify.toml", &netlify), ["prod https://api.shop.dev/v2 1", "staging https://stg-api.shop.dev 2"]);
}

#[test]
fn serverless_fly_and_app_yaml() {
    let sls = [
        "service: shop",
        "provider:",
        "  stage: ${opt:stage, \"dev\"}",
        "  environment:",
        "    ORDERS_URL: https://orders.dev.shop.dev",
        "custom:",
        "  domains:",
        "    prod: api.shop.dev",
        "    staging: staging-api.shop.dev",
        "  customDomain:",
        "    domainName: ${self:custom.domains.${sls:stage}}",
        "    basePath: v2",
    ]
    .join("\n");
    assert_eq!(
        brief("serverless.yml", &sls),
        ["prod https://api.shop.dev 2", "staging https://staging-api.shop.dev 2", "dev https://orders.dev.shop.dev 2"]
    );
    assert_eq!(
        brief("fly.staging.toml", "app = \"shop-api-staging\"\n[http_service]\n  internal_port = 8080\n"),
        ["staging https://shop-api-staging.fly.dev 2"]
    );
    assert_eq!(brief("fly.toml", "app = \"shop-api\"\n"), ["prod https://shop-api.fly.dev 1"]);
    let app = "name: shop\ndomains:\n- domain: api.shop.dev\n  type: PRIMARY\n";
    assert_eq!(brief("app.yaml", app), ["prod https://api.shop.dev 1"]);
}

#[test]
fn openapi_3_servers_with_the_values_of_a_variable() {
    let text = [
        "openapi: 3.0.3",
        "info:",
        "  title: Shop",
        "  version: \"1\"",
        "servers:",
        "  - url: https://api.shop.dev/v2",
        "    description: Production",
        "  # A comment line.",
        "  - description: Sandbox for partners",
        "    url: https://sandbox.shop.dev/v2",
        "  - url: https://{region}.shop.dev/v2",
        "    variables:",
        "      region:",
        "        default: eu",
        "        enum:",
        "          - eu",
        "          - us",
        "  - url: /v2",
        "paths: {}",
    ]
    .join("\n");
    let found = one("api/openapi.yaml", &text);
    let got: Vec<String> = found
        .iter()
        .map(|c| format!("{} {}{} {} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.confidence, c.line))
        .collect();
    assert_eq!(
        got,
        [
            "prod https://api.shop.dev/v2 3 6",
            "prod https://eu.shop.dev/v2 2 11",
            "prod https://us.shop.dev/v2 2 11",
            "qa https://sandbox.shop.dev/v2 3 10",
        ]
    );
    assert_eq!(found[0].kind, "servers in the API description");
}

#[test]
fn swagger_2_json_and_an_openapi_json_on_one_line() {
    let swagger = json!({ "swagger": "2.0", "host": "api.staging.shop.dev", "basePath": "/v1", "schemes": ["https"] });
    assert_eq!(brief("swagger.json", &swagger.to_string()), ["staging https://api.staging.shop.dev/v1 3"]);
    let oas = json!({ "openapi": "3.1.0", "servers": [{ "url": "http://localhost:8080/api", "description": "Local" }] });
    assert_eq!(brief("docs/api.json", &oas.to_string()), ["local http://localhost:8080/api 3"]);
    assert!(one("api/other.yaml", "servers:\n  - url: https://api.shop.dev\n").is_empty());
    let yaml = "swagger: \"2.0\"\nhost: api.qa.shop.dev\nbasePath: /v3\nschemes:\n  - http\n";
    assert_eq!(brief("swagger.yaml", yaml), ["qa http://api.qa.shop.dev/v3 3"]);
}

#[test]
fn api_client_environments_by_their_shape() {
    // The keys stay in the order that an API client writes them.
    let text = r#"{
  "name": "Shop Staging",
  "values": [
    {
      "key": "baseUrl",
      "value": "https://staging.shop.dev/api",
      "enabled": true
    },
    { "key": "token", "value": "https://not-this.shop.dev", "type": "secret" },
    { "key": "apiKey", "value": "k-123" },
    { "key": "otherHost", "value": "{{baseUrl}}/x" }
  ]
}"#;
    let found = one("clients/Shop.staging_environment.json", text);
    let got: Vec<String> = found
        .iter()
        .map(|c| format!("{} {}{} {} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.line, c.kind))
        .collect();
    assert_eq!(got, ["staging https://staging.shop.dev/api 6 environment of an API client"]);
    assert!(!place_json(&found[0]).to_string().contains("k-123"));
}

#[test]
fn api_client_lists_of_sets_a_data_map_and_a_vars_block() {
    let list = json!([
        { "name": "Production", "variables": [{ "key": "host", "value": "https://api.shop.dev" }] },
        { "name": "Local", "data": { "base_url": "http://localhost:3000" } }
    ]);
    assert_eq!(
        brief("environments.json", &list.to_string()),
        ["prod https://api.shop.dev 2", "local http://localhost:3000 2"]
    );
    let bru = "vars {\n  baseUrl: https://qa.shop.dev/v1\n  secretToken: abc\n}\nvars:secret [\n  apiKey\n]\n";
    assert_eq!(brief("api/environments/QA.bru", bru), ["qa https://qa.shop.dev/v1 2"]);
}

#[test]
fn readmes_and_docs_give_an_address_on_a_line_that_names_an_environment() {
    let text = [
        "# Shop",
        "[![build](https://img.shields.io/badge/build-passing.svg)](https://github.com/acme/shop)",
        "",
        "| Staging | https://staging.shop.dev/api/v2/orders/7 |",
        "",
        "## Production",
        "https://shop.dev/v1/orders",
        "",
        "Run it locally at http://localhost:3000.",
        "We test the API against https://partner.shop.dev on each release.",
        "It is slow in dev builds, see [the guide](https://guide.shop.dev/build).",
    ]
    .join("\n");
    let found = one("README.md", &text);
    let got: Vec<String> = found
        .iter()
        .map(|c| format!("{} {}{} {} {}", c.env, c.origin, c.base_path.as_deref().unwrap_or(""), c.confidence, c.line))
        .collect();
    assert_eq!(
        got,
        ["prod https://shop.dev/v1 1 7", "staging https://staging.shop.dev/api/v2 1 4", "local http://localhost:3000 1 9"]
    );
    assert_eq!(found[0].kind, "line in a README");
    assert_eq!(one("docs/deploy/notes.md", "QA: https://qa.shop.dev")[0].kind, "line in the docs");
}

// ---------------------------------------------------------------------------
// The merge

#[test]
fn the_merge_maps_raw_words_and_drops_placeholders() {
    assert_eq!(to_env(Some("stg")), Some("staging"));
    assert_eq!(to_env(Some("canary")), None);
    assert_eq!(clean_origin("https://api.example.com"), None);
    let env = |text: &str| one(".env.staging", text);
    assert!(env("API_URL=https://api.example.com/v1\nAPI_HOST=https://${HOST}/v1").is_empty());
}

#[test]
fn the_merge_keeps_at_most_200_places() {
    let many: Vec<String> = (0..300).map(|i| format!("API_{i}_URL=https://a{i}.shop.dev")).collect();
    assert_eq!(one(".env.staging", &many.join("\n")).len(), 200);
}

#[test]
fn only_the_files_that_a_detector_reads_are_wanted() {
    for path in [
        ".env",
        ".env.staging",
        "src/main/resources/application-prod.yml",
        "config/staging.json",
        "deploy/k8s/ingress.yaml",
        "charts/api/values-prod.yaml",
        "infra/dns.tf",
        "docker-compose.yml",
        "compose.yaml",
        ".github/workflows/deploy.yml",
        ".gitlab-ci.yml",
        "vercel.json",
        "netlify.toml",
        "serverless.yml",
        "fly.toml",
        "app.yaml",
        "openapi.yaml",
        "docs/swagger.json",
        "Shop.staging_environment.json",
        "README.md",
        "docs/setup.md",
    ] {
        assert!(wants_file(path), "{path}");
    }
    for path in ["src/index.ts", "package.json", "src/app.yaml.ts", "notes.txt", "server.pem"] {
        assert!(!wants_file(path), "{path}");
    }
}

// ---------------------------------------------------------------------------
// The call, with a real engine and real files

struct Kit {
    engine: Engine,
    core: Arc<Core>,
    conn: Arc<Conn>,
    repo: Repo,
    outside: TempDir,
    _data: TempDir,
    project: TempDir,
}

impl Kit {
    fn new(max_age: Duration) -> Self {
        let project = tempfile::tempdir().expect("a folder");
        let data = tempfile::tempdir().expect("a folder");
        let core = Core::new(CoreOptions {
            data_dir: data.path().join("enigma"),
            home: data.path().join("home"),
            keys: Box::new(MemoryKey::random()),
            host: Arc::new(FixedHost::new(true)),
        })
        .expect("a core");
        let (repo, _) = core.repos.mount(project.path()).expect("a mount");
        let mut r = Registry::new();
        register_with(&mut r, &core, max_age);
        Self {
            engine: Engine::new(core.clone(), r),
            core,
            conn: Conn::new(),
            repo,
            outside: tempfile::tempdir().expect("a folder"),
            _data: data,
            project,
        }
    }

    fn put(&self, rel: &str, text: &str) {
        let path = self.project.path().join(rel);
        std::fs::create_dir_all(path.parent().expect("a parent")).expect("folders");
        std::fs::write(path, text).expect("a file");
    }

    async fn places(&self, extra: Value) -> Result<Value, EngineError> {
        let mut args = json!({ "repoId": self.repo.id });
        if let (Some(a), Some(e)) = (args.as_object_mut(), extra.as_object()) {
            a.extend(e.clone());
        }
        self.engine.call(&self.conn, "relay.places", args).await
    }

    /// Read again until the call stops answering from the cache (the listener of the bus is a task).
    async fn until_read(&self) -> Value {
        for _ in 0..100 {
            let out = self.places(json!({})).await.expect("places");
            if out["cached"] == json!(false) {
                return out;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("the cache never went");
    }
}

fn brief_of(out: &Value) -> Vec<String> {
    out["candidates"]
        .as_array()
        .expect("a list")
        .iter()
        .map(|c| {
            format!(
                "{} {}{} {}",
                c["env"].as_str().unwrap_or(""),
                c["origin"].as_str().unwrap_or(""),
                c["basePath"].as_str().unwrap_or(""),
                c["source"]["kind"].as_str().unwrap_or("")
            )
        })
        .collect()
}

/// The project of the tests of Rumi: four files that count, and files that never count.
fn shop() -> Kit {
    let k = Kit::new(PLACES_MAX_AGE);
    k.put(
        "src/main/resources/application-staging.yml",
        "orders:\n  base-url: https://staging.api.shop.dev/v2\nspring:\n  datasource:\n    url: jdbc:postgresql://db:5432/shop\n    password: hunter2\n",
    );
    k.put(
        "openapi.yaml",
        "openapi: 3.0.3\ninfo:\n  title: Shop\n  version: \"1\"\nservers:\n  - url: https://api.shop.dev/v2\n    description: Production\n  - url: https://qa.api.shop.dev/v2\n    description: QA\npaths: {}\n",
    );
    k.put(".env.staging", "API_URL=https://deploy:s3cr3tpw@staging.shop.dev/v2?token=abc123#frag\nDB_PASSWORD=supersecret\n");
    k.put("docker-compose.yml", "services:\n  api:\n    build: .\n    ports:\n      - \"8080:8080\"\n  db:\n    image: postgres:16\n    ports:\n      - \"5432:5432\"\n");
    // Secret files that a detector would read if they were not secret.
    k.put(".env.pem", "API_URL=https://pem-leak.shop.dev\n");
    k.put("certs/server.pem", "API_URL=https://pem-leak.shop.dev\n");
    k.put(
        "environments/credentials.json",
        "{\"name\":\"Production\",\"values\":[{\"key\":\"baseUrl\",\"value\":\"https://creds-leak.shop.dev\"}]}",
    );
    k.put("secrets.env", "API_URL=https://secrets-leak.shop.dev\n");
    k.put("node_modules/x/.env.staging", "API_URL=https://module-leak.shop.dev\n");
    // A link to a file outside the project.
    let target = k.outside.path().join("outside.env");
    std::fs::write(&target, "API_URL=https://link-leak.shop.dev\n").expect("a file");
    std::os::unix::fs::symlink(&target, k.project.path().join(".env.local")).expect("a link");
    k
}

#[tokio::test]
async fn relay_places_finds_the_places_of_the_api_in_the_files_of_the_project() {
    let k = shop();
    let out = k.places(json!({})).await.expect("places");
    assert_eq!(
        brief_of(&out),
        [
            "prod https://api.shop.dev/v2 servers in the API description",
            "staging https://staging.api.shop.dev/v2 Spring profile",
            "staging https://staging.shop.dev/v2 a .env file, the web address only",
            "qa https://qa.api.shop.dev/v2 servers in the API description",
            "local http://localhost:8080 port in Compose",
        ]
    );
    assert_eq!(
        out["candidates"][2]["source"],
        json!({ "path": ".env.staging", "line": 1, "kind": "a .env file, the web address only" })
    );
    assert_eq!(out["files"], json!(4));
    assert_eq!(out["truncated"], json!(false));
    assert_eq!(out["cached"], json!(false));
    assert_eq!(out["candidates"][0]["more"], json!(0));
    assert_eq!(out["candidates"][0]["confidence"], json!(3));
}

#[tokio::test]
async fn relay_places_lets_no_password_user_query_or_other_secret_value_leave() {
    let k = shop();
    let out = k.places(json!({ "fresh": true })).await.expect("places");
    let text = out.to_string();
    for word in ["s3cr3tpw", "deploy:", "token", "abc123", "frag", "supersecret", "DB_PASSWORD", "hunter2", "leak"] {
        assert!(!text.contains(word), "{word}");
    }
}

#[test]
fn the_walk_reads_no_secret_file_but_the_env_files_no_link_and_no_tool_folder() {
    let k = shop();
    let found = read_project(&k.repo.root);
    assert_eq!(found.files, 4);
    assert!(!found.truncated);
}

#[test]
fn the_walk_leaves_out_large_binary_and_deep_dot_folders() {
    let k = Kit::new(PLACES_MAX_AGE);
    k.put("README.md", "Staging: https://staging.shop.dev\n");
    // Over 1 MB.
    k.put("docs/big.md", &format!("QA: https://qa.shop.dev\n{}", "x".repeat(1024 * 1024 + 10)));
    // A NUL byte in the first 8,000 bytes.
    k.put("docs/binary.md", "Dev: https://dev.shop.dev\0\n");
    // A dot folder of a tool, and a folder of the CI.
    k.put(".idea/README.md", "Prod: https://idea.shop.dev\n");
    k.put(".github/workflows/deploy.yml", "jobs:\n  p:\n    environment:\n      name: production\n      url: https://shop.dev\n");
    let found = read_project(&k.repo.root);
    assert_eq!(found.files, 2);
    let got: Vec<String> = found.places.iter().map(|p| format!("{} {}", p.env, p.origin)).collect();
    assert_eq!(got, ["prod https://shop.dev", "staging https://staging.shop.dev"]);
}

#[tokio::test]
async fn relay_places_refuses_a_bad_id_a_missing_project_and_other_input() {
    let k = Kit::new(PLACES_MAX_AGE);
    let bad = k.engine.call(&k.conn, "relay.places", json!({ "repoId": "nope" })).await.unwrap_err();
    assert_eq!(bad.code, "E_INVALID");
    let missing = k.engine.call(&k.conn, "relay.places", json!({ "repoId": "r_zzzzzzzzzz" })).await.unwrap_err();
    assert_eq!(missing.code, "E_NOT_FOUND");
    let other = k.places(json!({ "path": ".env" })).await.unwrap_err();
    assert_eq!(other.code, "E_INVALID");
    let none = k.engine.call(&k.conn, "relay.places", json!({})).await.unwrap_err();
    assert_eq!(none.code, "E_INVALID");
    // A project with no useful file gives an empty list, and a project whose folder went gives an error.
    let empty = k.places(json!({})).await.expect("places");
    assert_eq!(empty["candidates"], json!([]));
    assert_eq!(empty["files"], json!(0));
    let root = k.repo.root.clone();
    std::fs::remove_dir_all(&root).expect("remove");
    let gone = k.places(json!({ "fresh": true })).await.unwrap_err();
    assert_eq!(gone.code, "E_NOT_FOUND");
}

#[tokio::test]
async fn the_cache_holds_until_files_or_git_change_and_fresh_reads_again() {
    let k = shop();
    k.places(json!({ "fresh": true })).await.expect("places");
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(true));
    assert_eq!(k.places(json!({ "fresh": true })).await.expect("places")["cached"], json!(false));
    k.put(
        ".github/workflows/deploy.yml",
        "jobs:\n  prod:\n    environment:\n      name: production\n      url: https://shop.dev\n",
    );
    // The file is there, but no event came: the cache still holds.
    let stale = k.places(json!({})).await.expect("places");
    assert_eq!(stale["cached"], json!(true));
    assert!(!brief_of(&stale).contains(&"prod https://shop.dev GitHub environment".to_owned()));
    // An event of another project changes nothing.
    k.core.bus.publish("fs.changed", json!({ "repoId": "r_other00000", "paths": ["a"], "kind": "write" }));
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(true));
    // An event of this project makes the next call read again.
    k.core.bus.publish("fs.changed", json!({ "repoId": k.repo.id, "paths": [".github/workflows/deploy.yml"], "kind": "create" }));
    let fresh = k.until_read().await;
    assert!(brief_of(&fresh).contains(&"prod https://shop.dev GitHub environment".to_owned()));
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(true));
    // Git does the same.
    k.core.bus.publish("git.changed", json!({ "repoId": k.repo.id, "op": "checkout" }));
    k.until_read().await;
    // And a project that leaves the list.
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(true));
    k.core.repo_closed(&k.repo.id, None);
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(false));
}

#[tokio::test]
async fn the_cache_holds_at_most_its_age() {
    let k = Kit::new(Duration::from_millis(80));
    k.put("README.md", "Staging: https://staging.shop.dev\n");
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(false));
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(true));
    tokio::time::sleep(Duration::from_millis(150)).await;
    assert_eq!(k.places(json!({})).await.expect("places")["cached"], json!(false));
}

#[tokio::test]
async fn two_calls_at_the_same_time_share_one_read() {
    let cache = PlacesCache::new(PLACES_MAX_AGE);
    let reads = Arc::new(AtomicUsize::new(0));
    let slow = |reads: Arc<AtomicUsize>| async move {
        reads.fetch_add(1, Ordering::SeqCst);
        tokio::time::sleep(Duration::from_millis(100)).await;
        Ok(super::Found { places: Vec::new(), files: 7, truncated: false })
    };
    let (a, b, c) = tokio::join!(
        cache.get("r_one", false, slow(reads.clone())),
        cache.get("r_one", false, slow(reads.clone())),
        cache.get("r_two", false, slow(reads.clone())),
    );
    assert_eq!(reads.load(Ordering::SeqCst), 2, "one read for each project");
    assert_eq!((a.expect("a").0.files, b.expect("b").0.files, c.expect("c").0.files), (7, 7, 7));
    // A read that started before a change is not kept.
    let during = cache.get("r_three", false, async {
        cache.changed("r_three");
        Ok(super::Found { places: Vec::new(), files: 1, truncated: false })
    });
    during.await.expect("a read");
    let again = cache.get("r_three", false, async { Ok(super::Found { places: Vec::new(), files: 2, truncated: false }) });
    let (found, cached) = again.await.expect("a read");
    assert_eq!((found.files, cached), (2, false));
}

#[tokio::test]
async fn a_failed_read_is_not_kept() {
    let cache = PlacesCache::new(PLACES_MAX_AGE);
    let failed = cache.get("r_one", false, async { Err(EngineError::internal("no")) }).await;
    assert!(failed.is_err());
    let (found, cached) = cache
        .get("r_one", false, async { Ok(super::Found { places: Vec::new(), files: 3, truncated: false }) })
        .await
        .expect("a read");
    assert_eq!((found.files, cached), (3, false));
}
