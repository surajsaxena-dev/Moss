//! Terraform for one cloud: versions.tf, variables.tf, main.tf and outputs.tf (`plan/terraform.ts` of
//! Rumi).
//!
//! The sizes come from the load plan. No file holds a password: the cloud or random_password makes
//! it, and the secret store of the cloud keeps it. Moss never runs Terraform.

use super::clouds::{NodeChoice, choose_cache, choose_nodes, choose_sql};
use super::hcl::{HclItem, attr, block, blank, comment, list, obj, str_, to_hcl, tpl};
use super::prices::PRICES;
use super::shared::{DeployModel, StoreUnit};
use super::util::{engine_name, is_sql_server, num_text};
use crate::gauge::types::{Cloud, DeployFile, Engine, LoadPlan, PartPlan};

struct TfContext<'a> {
    model: &'a DeployModel,
    /// The first SQL database with a server.
    sql: Option<&'a StoreUnit>,
    /// The first Redis.
    redis: Option<&'a StoreUnit>,
    /// Stores that these files do not make.
    others: Vec<&'a StoreUnit>,
    nodes: Option<NodeChoice>,
    /// Nodes when the autoscaler runs the most replicas.
    nodes_max: f64,
    web: bool,
}

struct TfFiles {
    versions: Vec<HclItem>,
    variables: Vec<HclItem>,
    main: Vec<HclItem>,
    outputs: Vec<HclItem>,
}

pub fn terraform_files(model: &DeployModel, plan: &LoadPlan, cloud: Cloud) -> Vec<DeployFile> {
    let ctx = context_of(model, plan, cloud);
    let files = match cloud {
        Cloud::Aws => aws_files(&ctx),
        Cloud::Gcp => gcp_files(&ctx),
        Cloud::Azure => azure_files(&ctx),
    };
    let name = match cloud {
        Cloud::Aws => "aws",
        Cloud::Gcp => "gcp",
        Cloud::Azure => "azure",
    };
    let dir = format!("deploy/terraform/{name}");
    let mut main = readme(&ctx);
    main.push(blank());
    main.extend(files.main);
    vec![
        DeployFile { path: format!("{dir}/versions.tf"), text: to_hcl(&files.versions) },
        DeployFile { path: format!("{dir}/variables.tf"), text: to_hcl(&files.variables) },
        DeployFile { path: format!("{dir}/main.tf"), text: to_hcl(&main) },
        DeployFile { path: format!("{dir}/outputs.tf"), text: to_hcl(&files.outputs) },
    ]
}

fn context_of<'a>(model: &'a DeployModel, plan: &LoadPlan, cloud: Cloud) -> TfContext<'a> {
    let sql = model.stores.iter().find(|s| is_sql_server(s.store.engine));
    let redis = model.stores.iter().find(|s| s.store.engine == Engine::Redis);
    let others: Vec<&StoreUnit> = model
        .stores
        .iter()
        .filter(|s| !sql.is_some_and(|x| std::ptr::eq(x, *s)) && !redis.is_some_and(|x| std::ptr::eq(x, *s)) && s.store.engine != Engine::Sqlite)
        .collect();
    let nodes = choose_nodes(cloud, &plan.parts);
    let at_most: Vec<PartPlan> = plan
        .parts
        .iter()
        .map(|p| match &p.autoscale {
            None => p.clone(),
            Some(a) => PartPlan { replicas: a.max, ..p.clone() },
        })
        .collect();
    let most = choose_nodes(cloud, &at_most).map_or(0.0, |n| n.count);
    let nodes_max = match &nodes {
        None => 0.0,
        Some(n) => (n.count + if cloud == Cloud::Gcp { 3.0 } else { 1.0 }).max(most),
    };
    TfContext { model, sql, redis, others, nodes, nodes_max, web: !model.statics.is_empty() }
}

// ---------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------

fn readme(ctx: &TfContext) -> Vec<HclItem> {
    let mut lines: Vec<String> = vec![
        format!("Gauge made these files from the code and the load plan. Prices of {}.", PRICES.date),
        format!("{}.", ctx.model.header),
        "Moss never runs Terraform. To make the parts in the cloud:".into(),
        "  1. Read each file. Change the values in variables.tf to fit your account.".into(),
        "  2. Run \"terraform init\" in this folder.".into(),
        "  3. Run \"terraform plan -out plan.tfplan\" and read the plan.".into(),
        "  4. Run \"terraform apply plan.tfplan\".".into(),
        "No file holds a password. The cloud or random_password makes each one.".into(),
        "The Terraform state holds the passwords, so keep the state in a private, encrypted backend.".into(),
    ];
    if !ctx.others.is_empty() {
        let names: Vec<&str> = ctx.others.iter().map(|s| engine_name(s.store.engine)).collect();
        lines.push(format!("These files do not make {}. Add it by hand.", names.join(", ")));
    }
    vec![comment(&lines.join("\n"))]
}

fn versions(providers: &[(&str, &str, &str)]) -> Vec<HclItem> {
    vec![block(
        "terraform",
        vec![
            attr("required_version", str_(">= 1.6")),
            blank(),
            block(
                "required_providers",
                providers.iter().map(|(name, source, version)| attr(name, obj(vec![("source", str_(source).into()), ("version", str_(version).into())]))).collect(),
            ),
        ],
    )]
}

fn variable(name: &str, ty: &str, description: &str, value: Option<String>) -> HclItem {
    let mut body = vec![attr("description", str_(description)), attr("type", ty)];
    if let Some(v) = value {
        body.push(attr("default", v));
    }
    block(format!("variable \"{name}\""), body)
}

fn output(name: &str, value: &str, description: &str, sensitive: bool) -> HclItem {
    let mut body = vec![attr("description", str_(description)), attr("value", value)];
    if sensitive {
        body.push(attr("sensitive", "true"));
    }
    block(format!("output \"{name}\""), body)
}

fn resource(ty: &str, name: &str, body: Vec<HclItem>) -> HclItem {
    block(format!("resource \"{ty}\" \"{name}\""), body)
}

fn data(ty: &str, name: &str, body: Vec<HclItem>) -> HclItem {
    block(format!("data \"{ty}\" \"{name}\""), body)
}

/// Blocks with an empty line between them.
fn spaced(items: Vec<HclItem>) -> Vec<HclItem> {
    let mut out: Vec<HclItem> = Vec::new();
    for item in items {
        if !out.is_empty() {
            out.push(blank());
        }
        out.push(item);
    }
    out
}

fn random_password(name: &str) -> HclItem {
    resource("random_password", name, vec![attr("length", "32"), attr("special", "false")])
}

const ARGS_NAME: &str = "A short name for the cloud parts. Use lowercase letters, digits and \"-\".";

/// A list of quoted words on one line: `["GET", "HEAD"]`.
fn words(values: &[&str]) -> String {
    list(&values.iter().map(|v| format!("\"{v}\"")).collect::<Vec<_>>())
}

fn text_value(v: &str) -> Option<String> {
    Some(str_(v))
}

fn num_value(n: f64) -> Option<String> {
    Some(num_text(n))
}

// ---------------------------------------------------------------------------
// AWS
// ---------------------------------------------------------------------------

fn aws_files(ctx: &TfContext) -> TfFiles {
    let model = ctx.model;
    let nodes = ctx.nodes.as_ref();
    let (sql, redis) = (ctx.sql, ctx.redis);
    let sql_choice = sql.map(|s| choose_sql(Cloud::Aws, &s.plan));
    let cache_choice = redis.map(|r| choose_cache(Cloud::Aws, &r.plan));
    let needs_vpc = nodes.is_some() || sql.is_some() || redis.is_some();

    let mut variables: Vec<HclItem> = vec![
        variable("region", "string", "The AWS region.", text_value(PRICES.region(Cloud::Aws))),
        variable("name", "string", ARGS_NAME, text_value(&model.app)),
    ];
    if let Some(nodes) = nodes {
        variables.push(variable("cluster_name", "string", "The name of the EKS cluster.", text_value(&model.app)));
        variables.push(variable("kubernetes_version", "string", "A Kubernetes version that EKS supports now.", text_value("1.34")));
        variables.push(variable(
            "node_type",
            "string",
            "The node type. m7g nodes are arm64, so build the images for linux/arm64.",
            text_value(&nodes.ty),
        ));
        variables.push(variable("node_count", "number", "Nodes for the planned replicas.", num_value(nodes.count)));
        variables.push(variable("node_max_count", "number", "Nodes when the autoscaler runs the most replicas.", num_value(ctx.nodes_max)));
    }
    if let (Some(sql), Some(choice)) = (sql, &sql_choice) {
        variables.push(variable("db_instance_class", "string", &format!("The RDS type for {}.", engine_name(sql.store.engine)), text_value(&choice.ty)));
        variables.push(variable("db_storage_gb", "number", "The gp3 storage for the data of one year, in GB.", num_value(choice.storage_gb)));
    }
    if let (Some(_), Some(choice)) = (redis, &cache_choice) {
        variables.push(variable("cache_node_type", "string", "The ElastiCache node type.", text_value(&choice.ty)));
    }

    let mut main: Vec<HclItem> = vec![block(
        "provider \"aws\"",
        vec![
            attr("region", "var.region"),
            blank(),
            block("default_tags", vec![attr("tags", obj(vec![("app", "var.name".into())]))]),
        ],
    )];
    if needs_vpc {
        main.push(data("aws_availability_zones", "available", vec![attr("state", str_("available"))]));
        main.push(block("locals", vec![attr("azs", "slice(data.aws_availability_zones.available.names, 0, 3)")]));
        main.push(block(
            "module \"vpc\"",
            vec![
                attr("source", str_("terraform-aws-modules/vpc/aws")),
                attr("version", str_("~> 6.0")),
                blank(),
                attr("name", "var.name"),
                attr("cidr", str_("10.0.0.0/16")),
                attr("azs", "local.azs"),
                attr("private_subnets", words(&["10.0.0.0/19", "10.0.32.0/19", "10.0.64.0/19"])),
                attr("public_subnets", words(&["10.0.96.0/22", "10.0.100.0/22", "10.0.104.0/22"])),
                attr("database_subnets", words(&["10.0.112.0/24", "10.0.113.0/24", "10.0.114.0/24"])),
                attr("elasticache_subnets", words(&["10.0.116.0/24", "10.0.117.0/24", "10.0.118.0/24"])),
                blank(),
                comment("One NAT gateway lets the private nodes reach the internet."),
                attr("enable_nat_gateway", "true"),
                attr("single_nat_gateway", "true"),
                blank(),
                attr("public_subnet_tags", obj(vec![("kubernetes.io/role/elb", "1".into())])),
                blank(),
                attr("private_subnet_tags", obj(vec![("kubernetes.io/role/internal-elb", "1".into())])),
            ],
        ));
    }
    if nodes.is_some() {
        main.push(block(
            "module \"eks\"",
            vec![
                attr("source", str_("terraform-aws-modules/eks/aws")),
                attr("version", str_("~> 21.0")),
                blank(),
                attr("name", "var.cluster_name"),
                attr("kubernetes_version", "var.kubernetes_version"),
                attr("endpoint_public_access", "true"),
                attr("enable_cluster_creator_admin_permissions", "true"),
                blank(),
                attr("vpc_id", "module.vpc.vpc_id"),
                attr("subnet_ids", "module.vpc.private_subnets"),
                blank(),
                attr(
                    "addons",
                    obj(vec![
                        ("coredns", obj(vec![])),
                        ("kube-proxy", obj(vec![])),
                        ("vpc-cni", obj(vec![("before_compute", "true".into())])),
                    ]),
                ),
                blank(),
                attr(
                    "eks_managed_node_groups",
                    obj(vec![(
                        "main",
                        obj(vec![
                            ("ami_type", str_("AL2023_ARM_64_STANDARD").into()),
                            ("instance_types", "[var.node_type]".into()),
                            ("min_size", "var.node_count".into()),
                            ("max_size", "var.node_max_count".into()),
                            ("desired_size", "var.node_count".into()),
                        ]),
                    )]),
                ),
            ],
        ));
    }
    if sql.is_some() || redis.is_some() {
        main.push(aws_data_group(ctx));
    }
    if let Some(sql) = sql {
        main.push(aws_database(sql));
    }
    if redis.is_some() {
        main.push(random_password("redis"));
        main.push(resource(
            "aws_elasticache_replication_group",
            "redis",
            vec![
                attr("replication_group_id", tpl("${var.name}-redis")),
                attr("description", tpl("Redis for ${var.name}")),
                attr("engine", str_("redis")),
                attr("engine_version", str_("7.1")),
                attr("node_type", "var.cache_node_type"),
                attr("num_cache_clusters", "1"),
                attr("port", "6379"),
                attr("subnet_group_name", "module.vpc.elasticache_subnet_group_name"),
                attr("security_group_ids", "[aws_security_group.data.id]"),
                attr("at_rest_encryption_enabled", "true"),
                attr("transit_encryption_enabled", "true"),
                attr("auth_token", "random_password.redis.result"),
            ],
        ));
        main.push(resource(
            "aws_secretsmanager_secret",
            "redis",
            vec![attr("name_prefix", tpl("${var.name}-redis-auth-")), attr("description", str_("The auth token of Redis."))],
        ));
        main.push(resource(
            "aws_secretsmanager_secret_version",
            "redis",
            vec![attr("secret_id", "aws_secretsmanager_secret.redis.id"), attr("secret_string", "random_password.redis.result")],
        ));
    }
    if ctx.web {
        main.extend(aws_web());
    }

    let mut outputs: Vec<HclItem> = Vec::new();
    if nodes.is_some() {
        outputs.push(output("cluster_name", "module.eks.cluster_name", "The name of the EKS cluster.", false));
        outputs.push(output("cluster_endpoint", "module.eks.cluster_endpoint", "The API address of the cluster.", false));
    }
    if sql.is_some() {
        outputs.push(output("db_address", "aws_db_instance.main.address", "The host name of the database.", false));
        outputs.push(output(
            "db_secret_arn",
            "aws_db_instance.main.master_user_secret[0].secret_arn",
            "The secret in Secrets Manager with the master password that RDS made.",
            true,
        ));
    }
    if redis.is_some() {
        outputs.push(output(
            "redis_address",
            "aws_elasticache_replication_group.redis.primary_endpoint_address",
            "The host name of Redis. Connect with TLS.",
            false,
        ));
        outputs.push(output("redis_auth_secret_arn", "aws_secretsmanager_secret.redis.arn", "The secret in Secrets Manager with the auth token of Redis.", true));
    }
    if ctx.web {
        outputs.push(output("web_bucket", "aws_s3_bucket.web.bucket", "Copy the files of the web app here.", false));
        outputs.push(output("web_domain", "aws_cloudfront_distribution.web.domain_name", "The CDN address of the web app.", false));
    }

    TfFiles {
        versions: versions(&[("aws", "hashicorp/aws", "~> 6.0"), ("random", "hashicorp/random", "~> 3.6")]),
        variables: spaced(variables),
        main: spaced(main),
        outputs: spaced(outputs),
    }
}

fn aws_data_group(ctx: &TfContext) -> HclItem {
    let from = if ctx.nodes.is_some() {
        attr("security_groups", "[module.eks.node_security_group_id]")
    } else {
        attr("cidr_blocks", "[module.vpc.vpc_cidr_block]")
    };
    let rule = |what: &str, port: u32| {
        block(
            "ingress",
            vec![
                attr("description", str_(&format!("{what} from the nodes"))),
                attr("from_port", port.to_string()),
                attr("to_port", port.to_string()),
                attr("protocol", str_("tcp")),
                from.clone(),
            ],
        )
    };
    let mut body = vec![
        attr("name_prefix", tpl("${var.name}-data-")),
        attr("description", str_("The databases. Only the nodes of the cluster reach them.")),
        attr("vpc_id", "module.vpc.vpc_id"),
    ];
    if let Some(sql) = ctx.sql {
        let port = if sql.store.engine == Engine::Mysql { 3306 } else { 5432 };
        body.push(blank());
        body.push(rule(engine_name(sql.store.engine), port));
    }
    if ctx.redis.is_some() {
        body.push(blank());
        body.push(rule("Redis", 6379));
    }
    resource("aws_security_group", "data", body)
}

fn aws_database(sql: &StoreUnit) -> HclItem {
    let mysql = sql.store.engine == Engine::Mysql;
    resource(
        "aws_db_instance",
        "main",
        vec![
            attr("identifier", tpl(&format!("${{var.name}}-{}", if mysql { "mysql" } else { "postgres" }))),
            attr("engine", str_(if mysql { "mysql" } else { "postgres" })),
            attr("engine_version", str_(if mysql { "8.4" } else { "17" })),
            attr("instance_class", "var.db_instance_class"),
            blank(),
            attr("allocated_storage", "var.db_storage_gb"),
            attr("max_allocated_storage", "var.db_storage_gb * 2"),
            attr("storage_type", str_("gp3")),
            attr("storage_encrypted", "true"),
            blank(),
            comment("RDS makes the password and keeps it in Secrets Manager."),
            attr("db_name", str_("app")),
            attr("username", str_("app")),
            attr("manage_master_user_password", "true"),
            blank(),
            attr("multi_az", "true"),
            attr("db_subnet_group_name", "module.vpc.database_subnet_group_name"),
            attr("vpc_security_group_ids", "[aws_security_group.data.id]"),
            blank(),
            attr("backup_retention_period", "7"),
            attr("deletion_protection", "true"),
            attr("skip_final_snapshot", "false"),
            attr("final_snapshot_identifier", tpl("${var.name}-db-final")),
            attr("performance_insights_enabled", "true"),
            attr("auto_minor_version_upgrade", "true"),
        ],
    )
}

fn aws_web() -> Vec<HclItem> {
    vec![
        resource("aws_s3_bucket", "web", vec![attr("bucket_prefix", tpl("${var.name}-web-"))]),
        resource(
            "aws_s3_bucket_public_access_block",
            "web",
            vec![
                attr("bucket", "aws_s3_bucket.web.id"),
                attr("block_public_acls", "true"),
                attr("block_public_policy", "true"),
                attr("ignore_public_acls", "true"),
                attr("restrict_public_buckets", "true"),
            ],
        ),
        resource(
            "aws_s3_bucket_server_side_encryption_configuration",
            "web",
            vec![
                attr("bucket", "aws_s3_bucket.web.id"),
                blank(),
                block("rule", vec![block("apply_server_side_encryption_by_default", vec![attr("sse_algorithm", str_("AES256"))])]),
            ],
        ),
        resource(
            "aws_cloudfront_origin_access_control",
            "web",
            vec![
                attr("name", tpl("${var.name}-web")),
                attr("origin_access_control_origin_type", str_("s3")),
                attr("signing_behavior", str_("always")),
                attr("signing_protocol", str_("sigv4")),
            ],
        ),
        data("aws_cloudfront_cache_policy", "optimized", vec![attr("name", str_("Managed-CachingOptimized"))]),
        resource(
            "aws_cloudfront_distribution",
            "web",
            vec![
                attr("enabled", "true"),
                attr("default_root_object", str_("index.html")),
                attr("price_class", str_("PriceClass_100")),
                blank(),
                block(
                    "origin",
                    vec![
                        attr("origin_id", str_("web")),
                        attr("domain_name", "aws_s3_bucket.web.bucket_regional_domain_name"),
                        attr("origin_access_control_id", "aws_cloudfront_origin_access_control.web.id"),
                    ],
                ),
                blank(),
                block(
                    "default_cache_behavior",
                    vec![
                        attr("target_origin_id", str_("web")),
                        attr("viewer_protocol_policy", str_("redirect-to-https")),
                        attr("allowed_methods", words(&["GET", "HEAD"])),
                        attr("cached_methods", words(&["GET", "HEAD"])),
                        attr("cache_policy_id", "data.aws_cloudfront_cache_policy.optimized.id"),
                        attr("compress", "true"),
                    ],
                ),
                blank(),
                comment("The app routes in the browser. For a file that does not exist, the CDN sends index.html."),
                block(
                    "custom_error_response",
                    vec![attr("error_code", "403"), attr("response_code", "200"), attr("response_page_path", str_("/index.html"))],
                ),
                blank(),
                block("restrictions", vec![block("geo_restriction", vec![attr("restriction_type", str_("none"))])]),
                blank(),
                block("viewer_certificate", vec![attr("cloudfront_default_certificate", "true")]),
            ],
        ),
        data(
            "aws_iam_policy_document",
            "web",
            vec![block(
                "statement",
                vec![
                    attr("actions", words(&["s3:GetObject"])),
                    attr("resources", list(&[tpl("${aws_s3_bucket.web.arn}/*")])),
                    blank(),
                    block("principals", vec![attr("type", str_("Service")), attr("identifiers", words(&["cloudfront.amazonaws.com"]))]),
                    blank(),
                    block(
                        "condition",
                        vec![
                            attr("test", str_("StringEquals")),
                            attr("variable", str_("AWS:SourceArn")),
                            attr("values", "[aws_cloudfront_distribution.web.arn]"),
                        ],
                    ),
                ],
            )],
        ),
        resource(
            "aws_s3_bucket_policy",
            "web",
            vec![attr("bucket", "aws_s3_bucket.web.id"), attr("policy", "data.aws_iam_policy_document.web.json")],
        ),
    ]
}

// ---------------------------------------------------------------------------
// GCP
// ---------------------------------------------------------------------------

fn gcp_files(ctx: &TfContext) -> TfFiles {
    let model = ctx.model;
    let nodes = ctx.nodes.as_ref();
    let (sql, redis) = (ctx.sql, ctx.redis);
    let sql_choice = sql.map(|s| choose_sql(Cloud::Gcp, &s.plan));
    let cache_choice = redis.map(|r| choose_cache(Cloud::Gcp, &r.plan));
    let needs_network = nodes.is_some() || sql.is_some() || redis.is_some();
    let private_services = sql.is_some() || redis.is_some();

    let mut variables: Vec<HclItem> = vec![
        variable("project_id", "string", "The ID of your GCP project.", None),
        variable("region", "string", "The GCP region.", text_value(PRICES.region(Cloud::Gcp))),
        variable("name", "string", ARGS_NAME, text_value(&model.app)),
    ];
    if let Some(nodes) = nodes {
        variables.push(variable("cluster_name", "string", "The name of the GKE cluster.", text_value(&model.app)));
        variables.push(variable("node_type", "string", "The machine type of the nodes.", text_value(&nodes.ty)));
        variables.push(variable(
            "nodes_per_zone",
            "number",
            "Nodes in each of the 3 zones, for the planned replicas.",
            num_value((nodes.count / 3.0).ceil().max(1.0)),
        ));
        variables.push(variable(
            "nodes_per_zone_max",
            "number",
            "Nodes in each zone when the autoscaler runs the most replicas.",
            num_value((ctx.nodes_max / 3.0).ceil().max(1.0)),
        ));
    }
    if let Some(choice) = &sql_choice {
        variables.push(variable("db_tier", "string", "The Cloud SQL machine type.", text_value(&choice.ty)));
        variables.push(variable("db_storage_gb", "number", "The SSD storage for the data of one year, in GB.", num_value(choice.storage_gb)));
    }
    if let Some(choice) = &cache_choice {
        variables.push(variable("redis_memory_gb", "number", "The memory of Memorystore, in GB.", num_value(choice.memory_gb)));
    }
    if ctx.web {
        let host = model.statics.first().map_or("www.example.com", |s| s.host.as_str());
        variables.push(variable("web_domain", "string", "The domain of the web app. Google makes its TLS certificate.", text_value(host)));
    }

    let mut apis: Vec<&str> = vec!["compute.googleapis.com"];
    if nodes.is_some() {
        apis.push("container.googleapis.com");
    }
    if sql.is_some() {
        apis.push("sqladmin.googleapis.com");
        apis.push("secretmanager.googleapis.com");
    }
    if redis.is_some() {
        apis.push("redis.googleapis.com");
    }
    if private_services {
        apis.push("servicenetworking.googleapis.com");
    }
    apis.sort_unstable();

    let mut main: Vec<HclItem> = vec![
        block("provider \"google\"", vec![attr("project", "var.project_id"), attr("region", "var.region")]),
        resource(
            "google_project_service",
            "apis",
            vec![attr("for_each", format!("toset({})", words(&apis))), attr("service", "each.value"), attr("disable_on_destroy", "false")],
        ),
    ];
    if needs_network {
        main.push(resource(
            "google_compute_network",
            "main",
            vec![
                attr("name", "var.name"),
                attr("auto_create_subnetworks", "false"),
                attr("depends_on", "[google_project_service.apis]"),
            ],
        ));
        main.push(resource(
            "google_compute_subnetwork",
            "main",
            vec![
                attr("name", "var.name"),
                attr("region", "var.region"),
                attr("network", "google_compute_network.main.id"),
                attr("ip_cidr_range", str_("10.10.0.0/20")),
                blank(),
                block("secondary_ip_range", vec![attr("range_name", str_("pods")), attr("ip_cidr_range", str_("10.20.0.0/14"))]),
                blank(),
                block("secondary_ip_range", vec![attr("range_name", str_("services")), attr("ip_cidr_range", str_("10.24.0.0/20"))]),
            ],
        ));
    }
    if private_services {
        main.push(resource(
            "google_compute_global_address",
            "private_services",
            vec![
                attr("name", tpl("${var.name}-private-services")),
                attr("purpose", str_("VPC_PEERING")),
                attr("address_type", str_("INTERNAL")),
                attr("prefix_length", "16"),
                attr("network", "google_compute_network.main.id"),
            ],
        ));
        main.push(resource(
            "google_service_networking_connection",
            "private_services",
            vec![
                attr("network", "google_compute_network.main.id"),
                attr("service", str_("servicenetworking.googleapis.com")),
                attr("reserved_peering_ranges", "[google_compute_global_address.private_services.name]"),
            ],
        ));
    }
    if nodes.is_some() {
        main.push(resource(
            "google_container_cluster",
            "main",
            vec![
                attr("name", "var.cluster_name"),
                attr("location", "var.region"),
                attr("network", "google_compute_network.main.id"),
                attr("subnetwork", "google_compute_subnetwork.main.id"),
                attr("remove_default_node_pool", "true"),
                attr("initial_node_count", "1"),
                attr("deletion_protection", "true"),
                blank(),
                block(
                    "ip_allocation_policy",
                    vec![attr("cluster_secondary_range_name", str_("pods")), attr("services_secondary_range_name", str_("services"))],
                ),
                blank(),
                block("release_channel", vec![attr("channel", str_("REGULAR"))]),
                blank(),
                block("workload_identity_config", vec![attr("workload_pool", tpl("${var.project_id}.svc.id.goog"))]),
            ],
        ));
        main.push(resource(
            "google_container_node_pool",
            "main",
            vec![
                attr("name", str_("main")),
                attr("cluster", "google_container_cluster.main.id"),
                attr("location", "var.region"),
                attr("initial_node_count", "var.nodes_per_zone"),
                blank(),
                block("autoscaling", vec![attr("min_node_count", "var.nodes_per_zone"), attr("max_node_count", "var.nodes_per_zone_max")]),
                blank(),
                block("management", vec![attr("auto_repair", "true"), attr("auto_upgrade", "true")]),
                blank(),
                block(
                    "node_config",
                    vec![
                        attr("machine_type", "var.node_type"),
                        attr("disk_size_gb", "50"),
                        attr("oauth_scopes", words(&["https://www.googleapis.com/auth/cloud-platform"])),
                        blank(),
                        block("workload_metadata_config", vec![attr("mode", str_("GKE_METADATA"))]),
                        blank(),
                        block("shielded_instance_config", vec![attr("enable_secure_boot", "true")]),
                    ],
                ),
            ],
        ));
    }
    if let Some(sql) = sql {
        main.extend(gcp_database(sql));
    }
    if redis.is_some() {
        main.push(resource(
            "google_redis_instance",
            "main",
            vec![
                attr("name", tpl("${var.name}-redis")),
                attr("tier", str_("BASIC")),
                attr("memory_size_gb", "var.redis_memory_gb"),
                attr("region", "var.region"),
                attr("redis_version", str_("REDIS_7_2")),
                attr("authorized_network", "google_compute_network.main.id"),
                attr("connect_mode", str_("PRIVATE_SERVICE_ACCESS")),
                attr("auth_enabled", "true"),
                attr("transit_encryption_mode", str_("SERVER_AUTHENTICATION")),
                attr("depends_on", "[google_service_networking_connection.private_services]"),
            ],
        ));
    }
    if ctx.web {
        main.extend(gcp_web());
    }

    let mut outputs: Vec<HclItem> = Vec::new();
    if nodes.is_some() {
        outputs.push(output("cluster_name", "google_container_cluster.main.name", "The name of the GKE cluster.", false));
    }
    if sql.is_some() {
        outputs.push(output("db_connection_name", "google_sql_database_instance.main.connection_name", "The connection name of Cloud SQL.", false));
        outputs.push(output("db_private_ip", "google_sql_database_instance.main.private_ip_address", "The private address of the database.", false));
        outputs.push(output(
            "db_password_secret",
            "google_secret_manager_secret.db_password.id",
            "The secret in Secret Manager with the password of the database user.",
            true,
        ));
    }
    if redis.is_some() {
        outputs.push(output("redis_host", "google_redis_instance.main.host", "The private address of Redis.", false));
        outputs.push(output("redis_auth_string", "google_redis_instance.main.auth_string", "The auth string of Redis. Put it in the Kubernetes Secret.", true));
    }
    if ctx.web {
        outputs.push(output("web_bucket", "google_storage_bucket.web.name", "Copy the files of the web app here.", false));
        outputs.push(output("web_ip", "google_compute_global_address.web.address", "Point the domain of the web app to this address.", false));
    }

    TfFiles {
        versions: versions(&[("google", "hashicorp/google", "~> 6.0"), ("random", "hashicorp/random", "~> 3.6")]),
        variables: spaced(variables),
        main: spaced(main),
        outputs: spaced(outputs),
    }
}

fn gcp_database(sql: &StoreUnit) -> Vec<HclItem> {
    let mysql = sql.store.engine == Engine::Mysql;
    let backup = if mysql {
        block("backup_configuration", vec![attr("enabled", "true"), attr("binary_log_enabled", "true")])
    } else {
        block("backup_configuration", vec![attr("enabled", "true"), attr("point_in_time_recovery_enabled", "true")])
    };
    vec![
        resource(
            "google_sql_database_instance",
            "main",
            vec![
                attr("name", tpl(&format!("${{var.name}}-{}", if mysql { "mysql" } else { "postgres" }))),
                attr("database_version", str_(if mysql { "MYSQL_8_4" } else { "POSTGRES_17" })),
                attr("region", "var.region"),
                attr("deletion_protection", "true"),
                attr("depends_on", "[google_service_networking_connection.private_services]"),
                blank(),
                block(
                    "settings",
                    vec![
                        attr("tier", "var.db_tier"),
                        attr("edition", str_("ENTERPRISE")),
                        attr("availability_type", str_("REGIONAL")),
                        attr("disk_type", str_("PD_SSD")),
                        attr("disk_size", "var.db_storage_gb"),
                        attr("disk_autoresize", "true"),
                        attr("deletion_protection_enabled", "true"),
                        blank(),
                        backup,
                        blank(),
                        block(
                            "ip_configuration",
                            vec![
                                attr("ipv4_enabled", "false"),
                                attr("private_network", "google_compute_network.main.id"),
                                attr("ssl_mode", str_("ENCRYPTED_ONLY")),
                            ],
                        ),
                    ],
                ),
            ],
        ),
        resource(
            "google_sql_database",
            "app",
            vec![attr("name", str_("app")), attr("instance", "google_sql_database_instance.main.name")],
        ),
        random_password("db"),
        resource(
            "google_sql_user",
            "app",
            vec![
                attr("name", str_("app")),
                attr("instance", "google_sql_database_instance.main.name"),
                attr("password", "random_password.db.result"),
            ],
        ),
        resource(
            "google_secret_manager_secret",
            "db_password",
            vec![
                attr("secret_id", tpl("${var.name}-db-password")),
                blank(),
                block("replication", vec![block("auto", vec![])]),
                blank(),
                attr("depends_on", "[google_project_service.apis]"),
            ],
        ),
        resource(
            "google_secret_manager_secret_version",
            "db_password",
            vec![attr("secret", "google_secret_manager_secret.db_password.id"), attr("secret_data", "random_password.db.result")],
        ),
    ]
}

fn gcp_web() -> Vec<HclItem> {
    vec![
        resource(
            "google_storage_bucket",
            "web",
            vec![
                attr("name", tpl("${var.project_id}-${var.name}-web")),
                attr("location", str_("US")),
                attr("uniform_bucket_level_access", "true"),
                blank(),
                block("website", vec![attr("main_page_suffix", str_("index.html")), attr("not_found_page", str_("index.html"))]),
            ],
        ),
        resource(
            "google_storage_bucket_iam_member",
            "web_public",
            vec![
                comment("The files of the web app are public. A policy of your organization can stop this."),
                attr("bucket", "google_storage_bucket.web.name"),
                attr("role", str_("roles/storage.objectViewer")),
                attr("member", str_("allUsers")),
            ],
        ),
        resource(
            "google_compute_backend_bucket",
            "web",
            vec![
                attr("name", tpl("${var.name}-web")),
                attr("bucket_name", "google_storage_bucket.web.name"),
                attr("enable_cdn", "true"),
                attr("depends_on", "[google_project_service.apis]"),
            ],
        ),
        resource("google_compute_global_address", "web", vec![attr("name", tpl("${var.name}-web"))]),
        resource(
            "google_compute_url_map",
            "web",
            vec![attr("name", tpl("${var.name}-web")), attr("default_service", "google_compute_backend_bucket.web.id")],
        ),
        resource(
            "google_compute_managed_ssl_certificate",
            "web",
            vec![attr("name", tpl("${var.name}-web")), blank(), block("managed", vec![attr("domains", "[var.web_domain]")])],
        ),
        resource(
            "google_compute_target_https_proxy",
            "web",
            vec![
                attr("name", tpl("${var.name}-web")),
                attr("url_map", "google_compute_url_map.web.id"),
                attr("ssl_certificates", "[google_compute_managed_ssl_certificate.web.id]"),
            ],
        ),
        resource(
            "google_compute_global_forwarding_rule",
            "web",
            vec![
                attr("name", tpl("${var.name}-web")),
                attr("target", "google_compute_target_https_proxy.web.id"),
                attr("port_range", str_("443")),
                attr("ip_address", "google_compute_global_address.web.id"),
                attr("load_balancing_scheme", str_("EXTERNAL_MANAGED")),
            ],
        ),
    ]
}

// ---------------------------------------------------------------------------
// Azure
// ---------------------------------------------------------------------------

/// "D4s v5" gives "Standard_D4s_v5".
fn azure_vm_size(ty: &str) -> String {
    format!("Standard_{}", ty.replace(' ', "_"))
}

/// "E2ds v5" gives "MO_Standard_E2ds_v5" (memory optimized), "D2ds v5" gives "GP_Standard_D2ds_v5".
fn azure_db_sku(ty: &str) -> String {
    format!("{}_Standard_{}", if ty.starts_with('E') { "MO" } else { "GP" }, ty.replace(' ', "_"))
}

struct CacheSku {
    sku: String,
    family: String,
    capacity: f64,
}

/// "Basic C1" gives Basic, C, 1.
fn azure_cache_sku(ty: &str) -> CacheSku {
    let parsed = ty.split_once(' ').and_then(|(sku, rest)| {
        let word = !sku.is_empty() && sku.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
        let family = rest.chars().next().filter(|c| *c == 'C' || *c == 'P')?;
        let digits = &rest[1..];
        let number = !digits.is_empty() && digits.chars().all(|c| c.is_ascii_digit());
        (word && number).then(|| CacheSku { sku: sku.to_owned(), family: family.to_string(), capacity: digits.parse().unwrap_or(1.0) })
    });
    parsed.unwrap_or(CacheSku { sku: "Basic".into(), family: "C".into(), capacity: 1.0 })
}

fn azure_files(ctx: &TfContext) -> TfFiles {
    let model = ctx.model;
    let nodes = ctx.nodes.as_ref();
    let (sql, redis) = (ctx.sql, ctx.redis);
    let sql_choice = sql.map(|s| choose_sql(Cloud::Azure, &s.plan));
    let cache_choice = redis.map(|r| choose_cache(Cloud::Azure, &r.plan));
    let place = || vec![attr("location", "azurerm_resource_group.main.location"), attr("resource_group_name", "azurerm_resource_group.main.name")];
    let group_only = || attr("resource_group_name", "azurerm_resource_group.main.name");

    let mut variables: Vec<HclItem> = vec![
        variable("subscription_id", "string", "The ID of your Azure subscription.", None),
        variable("location", "string", "The Azure region.", text_value(PRICES.region(Cloud::Azure))),
        variable("name", "string", ARGS_NAME, text_value(&model.app)),
    ];
    if let Some(nodes) = nodes {
        variables.push(variable("cluster_name", "string", "The name of the AKS cluster.", text_value(&model.app)));
        variables.push(variable("node_vm_size", "string", "The VM size of the nodes.", text_value(&azure_vm_size(&nodes.ty))));
        variables.push(variable("node_count", "number", "Nodes for the planned replicas.", num_value(nodes.count)));
        variables.push(variable("node_max_count", "number", "Nodes when the autoscaler runs the most replicas.", num_value(ctx.nodes_max)));
    }
    if let Some(choice) = &sql_choice {
        variables.push(variable("db_sku", "string", "The size of the Flexible Server.", text_value(&azure_db_sku(&choice.ty))));
        variables.push(variable(
            "db_storage_mb",
            "number",
            "The storage for the data of one year, in MB. Azure allows only some sizes.",
            num_value(choice.storage_gb * 1024.0),
        ));
    }
    if let Some(choice) = &cache_choice {
        let sku = azure_cache_sku(&choice.ty);
        variables.push(variable("redis_sku", "string", "The tier of Azure Cache for Redis.", text_value(&sku.sku)));
        variables.push(variable("redis_capacity", "number", "The size of the cache in its tier.", num_value(sku.capacity)));
    }

    let mut main: Vec<HclItem> = vec![
        block("provider \"azurerm\"", vec![block("features", vec![]), attr("subscription_id", "var.subscription_id")]),
        data("azurerm_client_config", "current", vec![]),
        resource(
            "random_string",
            "suffix",
            vec![attr("length", "6"), attr("special", "false"), attr("upper", "false")],
        ),
        resource(
            "azurerm_resource_group",
            "main",
            vec![attr("name", tpl("${var.name}-rg")), attr("location", "var.location")],
        ),
    ];
    if nodes.is_some() || sql.is_some() {
        let mut body = vec![attr("name", "var.name")];
        body.extend(place());
        body.push(attr("address_space", words(&["10.10.0.0/16"])));
        main.push(resource("azurerm_virtual_network", "main", body));
    }
    if nodes.is_some() {
        main.push(resource(
            "azurerm_subnet",
            "aks",
            vec![
                attr("name", str_("aks")),
                group_only(),
                attr("virtual_network_name", "azurerm_virtual_network.main.name"),
                attr("address_prefixes", words(&["10.10.0.0/20"])),
            ],
        ));
        let mut body = vec![attr("name", "var.cluster_name")];
        body.extend(place());
        body.extend(vec![
            attr("dns_prefix", "var.name"),
            attr("sku_tier", str_("Standard")),
            attr("oidc_issuer_enabled", "true"),
            attr("workload_identity_enabled", "true"),
            blank(),
            block(
                "default_node_pool",
                vec![
                    attr("name", str_("main")),
                    attr("vm_size", "var.node_vm_size"),
                    attr("node_count", "var.node_count"),
                    attr("auto_scaling_enabled", "true"),
                    attr("min_count", "var.node_count"),
                    attr("max_count", "var.node_max_count"),
                    attr("zones", words(&["1", "2", "3"])),
                    attr("vnet_subnet_id", "azurerm_subnet.aks.id"),
                    blank(),
                    block("upgrade_settings", vec![attr("max_surge", str_("10%"))]),
                ],
            ),
            blank(),
            block("identity", vec![attr("type", str_("SystemAssigned"))]),
            blank(),
            block(
                "network_profile",
                vec![
                    attr("network_plugin", str_("azure")),
                    attr("network_plugin_mode", str_("overlay")),
                    attr("load_balancer_sku", str_("standard")),
                ],
            ),
            blank(),
            comment("The autoscaler changes the node count, so Terraform does not reset it."),
            block("lifecycle", vec![attr("ignore_changes", "[default_node_pool[0].node_count]")]),
        ]);
        main.push(resource("azurerm_kubernetes_cluster", "main", body));
    }
    if let Some(sql) = sql {
        main.extend(azure_database(sql, &place(), &group_only()));
    }
    if redis.is_some() {
        let family = cache_choice.as_ref().map_or_else(|| "C".to_owned(), |c| azure_cache_sku(&c.ty).family);
        let mut body = vec![
            comment("Azure moves new caches to Azure Managed Redis. Check which Redis service your subscription can make."),
            attr("name", tpl("${var.name}-redis-${random_string.suffix.result}")),
        ];
        body.extend(place());
        body.extend(vec![
            attr("sku_name", "var.redis_sku"),
            attr("family", str_(&family)),
            attr("capacity", "var.redis_capacity"),
            attr("minimum_tls_version", str_("1.2")),
            attr("non_ssl_port_enabled", "false"),
            blank(),
            block("redis_configuration", vec![]),
        ]);
        main.push(resource("azurerm_redis_cache", "main", body));
    }
    if ctx.web {
        main.extend(azure_web(&place(), &group_only()));
    }

    let mut outputs: Vec<HclItem> = Vec::new();
    if nodes.is_some() {
        outputs.push(output("cluster_name", "azurerm_kubernetes_cluster.main.name", "The name of the AKS cluster.", false));
        outputs.push(output("kube_config", "azurerm_kubernetes_cluster.main.kube_config_raw", "The kubeconfig of the cluster. It holds a credential.", true));
    }
    if let Some(sql) = sql {
        let server = if sql.store.engine == Engine::Mysql { "azurerm_mysql_flexible_server.main" } else { "azurerm_postgresql_flexible_server.main" };
        outputs.push(output("db_host", &format!("{server}.fqdn"), "The host name of the database.", false));
        outputs.push(output(
            "db_password_secret_id",
            "azurerm_key_vault_secret.db_password.id",
            "The secret in Key Vault with the password of the database.",
            true,
        ));
    }
    if redis.is_some() {
        outputs.push(output("redis_host", "azurerm_redis_cache.main.hostname", "The host name of Redis. Use TLS.", false));
        outputs.push(output(
            "redis_primary_key",
            "azurerm_redis_cache.main.primary_access_key",
            "The access key of Redis. Put it in the Kubernetes Secret.",
            true,
        ));
    }
    if ctx.web {
        outputs.push(output(
            "web_storage_account",
            "azurerm_storage_account.web.name",
            "Copy the files of the web app to its $web container.",
            false,
        ));
        outputs.push(output("web_endpoint", "azurerm_cdn_frontdoor_endpoint.web.host_name", "The CDN address of the web app.", false));
    }

    TfFiles {
        versions: versions(&[("azurerm", "hashicorp/azurerm", "~> 4.0"), ("random", "hashicorp/random", "~> 3.6")]),
        variables: spaced(variables),
        main: spaced(main),
        outputs: spaced(outputs),
    }
}

fn azure_database(sql: &StoreUnit, place: &[HclItem], group_only: &HclItem) -> Vec<HclItem> {
    let mysql = sql.store.engine == Engine::Mysql;
    let kind = if mysql { "mysql" } else { "postgres" };
    let delegation = if mysql { "Microsoft.DBforMySQL/flexibleServers" } else { "Microsoft.DBforPostgreSQL/flexibleServers" };
    let mut server: Vec<HclItem> = vec![attr("name", tpl(&format!("${{var.name}}-{kind}-${{random_string.suffix.result}}")))];
    server.extend(place.iter().cloned());
    server.push(attr("version", str_(if mysql { "8.0.21" } else { "16" })));
    server.push(attr("sku_name", "var.db_sku"));
    if !mysql {
        server.push(attr("storage_mb", "var.db_storage_mb"));
    }
    server.push(attr("administrator_login", str_("app")));
    server.push(attr("administrator_password", "random_password.db.result"));
    server.push(attr("delegated_subnet_id", "azurerm_subnet.db.id"));
    server.push(attr("private_dns_zone_id", "azurerm_private_dns_zone.db.id"));
    if !mysql {
        server.push(attr("public_network_access_enabled", "false"));
    }
    server.push(attr("zone", str_("1")));
    server.push(attr("backup_retention_days", "7"));
    server.push(attr("depends_on", "[azurerm_private_dns_zone_virtual_network_link.db]"));
    if mysql {
        server.push(blank());
        server.push(comment("Check that Azure Database for MySQL has this size in your region."));
        server.push(block("storage", vec![attr("size_gb", "var.db_storage_mb / 1024"), attr("auto_grow_enabled", "true")]));
    }
    server.push(blank());
    server.push(block("high_availability", vec![attr("mode", str_("ZoneRedundant")), attr("standby_availability_zone", str_("2"))]));
    server.push(blank());
    server.push(block("lifecycle", vec![attr("prevent_destroy", "true")]));

    let mut vault = vec![attr("name", tpl("${trimsuffix(substr(var.name, 0, 14), \"-\")}-kv-${random_string.suffix.result}"))];
    vault.extend(place.iter().cloned());
    vault.extend(vec![
        attr("tenant_id", "data.azurerm_client_config.current.tenant_id"),
        attr("sku_name", str_("standard")),
        attr("purge_protection_enabled", "true"),
        attr("soft_delete_retention_days", "7"),
        blank(),
        block(
            "access_policy",
            vec![
                attr("tenant_id", "data.azurerm_client_config.current.tenant_id"),
                attr("object_id", "data.azurerm_client_config.current.object_id"),
                attr("secret_permissions", words(&["Get", "List", "Set", "Delete", "Purge", "Recover"])),
            ],
        ),
    ]);

    vec![
        resource(
            "azurerm_subnet",
            "db",
            vec![
                attr("name", str_("db")),
                group_only.clone(),
                attr("virtual_network_name", "azurerm_virtual_network.main.name"),
                attr("address_prefixes", words(&["10.10.16.0/24"])),
                blank(),
                block(
                    "delegation",
                    vec![
                        attr("name", str_(kind)),
                        blank(),
                        block(
                            "service_delegation",
                            vec![
                                attr("name", str_(delegation)),
                                attr("actions", words(&["Microsoft.Network/virtualNetworks/subnets/join/action"])),
                            ],
                        ),
                    ],
                ),
            ],
        ),
        resource(
            "azurerm_private_dns_zone",
            "db",
            vec![attr("name", tpl(&format!("${{var.name}}.{kind}.database.azure.com"))), group_only.clone()],
        ),
        resource(
            "azurerm_private_dns_zone_virtual_network_link",
            "db",
            vec![
                attr("name", str_("db")),
                group_only.clone(),
                attr("private_dns_zone_name", "azurerm_private_dns_zone.db.name"),
                attr("virtual_network_id", "azurerm_virtual_network.main.id"),
            ],
        ),
        random_password("db"),
        resource(if mysql { "azurerm_mysql_flexible_server" } else { "azurerm_postgresql_flexible_server" }, "main", server),
        resource("azurerm_key_vault", "main", vault),
        resource(
            "azurerm_key_vault_secret",
            "db_password",
            vec![attr("name", str_("db-password")), attr("value", "random_password.db.result"), attr("key_vault_id", "azurerm_key_vault.main.id")],
        ),
    ]
}

fn azure_web(place: &[HclItem], group_only: &HclItem) -> Vec<HclItem> {
    let mut account = vec![attr("name", "substr(\"${replace(var.name, \"-\", \"\")}web${random_string.suffix.result}\", 0, 24)")];
    account.extend(place.iter().cloned());
    account.extend(vec![
        attr("account_tier", str_("Standard")),
        attr("account_replication_type", str_("ZRS")),
        attr("min_tls_version", str_("TLS1_2")),
        attr("https_traffic_only_enabled", "true"),
        attr("allow_nested_items_to_be_public", "false"),
    ]);
    vec![
        resource("azurerm_storage_account", "web", account),
        resource(
            "azurerm_storage_account_static_website",
            "web",
            vec![
                attr("storage_account_id", "azurerm_storage_account.web.id"),
                attr("index_document", str_("index.html")),
                attr("error_404_document", str_("index.html")),
            ],
        ),
        resource(
            "azurerm_cdn_frontdoor_profile",
            "web",
            vec![attr("name", tpl("${var.name}-web")), group_only.clone(), attr("sku_name", str_("Standard_AzureFrontDoor"))],
        ),
        resource(
            "azurerm_cdn_frontdoor_endpoint",
            "web",
            vec![
                attr("name", tpl("${var.name}-web-${random_string.suffix.result}")),
                attr("cdn_frontdoor_profile_id", "azurerm_cdn_frontdoor_profile.web.id"),
            ],
        ),
        resource(
            "azurerm_cdn_frontdoor_origin_group",
            "web",
            vec![
                attr("name", str_("web")),
                attr("cdn_frontdoor_profile_id", "azurerm_cdn_frontdoor_profile.web.id"),
                blank(),
                block("load_balancing", vec![]),
            ],
        ),
        resource(
            "azurerm_cdn_frontdoor_origin",
            "web",
            vec![
                attr("name", str_("web")),
                attr("cdn_frontdoor_origin_group_id", "azurerm_cdn_frontdoor_origin_group.web.id"),
                attr("enabled", "true"),
                attr("host_name", "azurerm_storage_account.web.primary_web_host"),
                attr("origin_host_header", "azurerm_storage_account.web.primary_web_host"),
                attr("certificate_name_check_enabled", "true"),
                attr("http_port", "80"),
                attr("https_port", "443"),
            ],
        ),
        resource(
            "azurerm_cdn_frontdoor_route",
            "web",
            vec![
                attr("name", str_("web")),
                attr("cdn_frontdoor_endpoint_id", "azurerm_cdn_frontdoor_endpoint.web.id"),
                attr("cdn_frontdoor_origin_group_id", "azurerm_cdn_frontdoor_origin_group.web.id"),
                attr("cdn_frontdoor_origin_ids", "[azurerm_cdn_frontdoor_origin.web.id]"),
                attr("supported_protocols", words(&["Http", "Https"])),
                attr("patterns_to_match", words(&["/*"])),
                attr("forwarding_protocol", str_("HttpsOnly")),
                attr("https_redirect_enabled", "true"),
                attr("link_to_default_domain", "true"),
                blank(),
                block(
                    "cache",
                    vec![
                        attr("query_string_caching_behavior", str_("IgnoreQueryString")),
                        attr("compression_enabled", "true"),
                        attr("content_types_to_compress", words(&["text/html", "text/css", "application/javascript", "application/json"])),
                    ],
                ),
            ],
        ),
    ]
}
