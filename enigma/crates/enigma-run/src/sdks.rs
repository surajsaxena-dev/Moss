//! What the code of a project talks to: the cloud SDKs (AWS, Azure, Google Cloud, Oracle Cloud)
//! from its manifests and its imports, and the services that it needs on this Mac (a database,
//! a queue). The signs are data (`PROVIDERS`, `SERVICES`, `AWS_SERVICES`, `NEEDS`).

use crate::stack;
use crate::tree::Tree;
use crate::util::join;
use regex::Regex;
use std::collections::BTreeMap;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Eco {
    Js,
    Java,
    Python,
    Go,
    Rust,
}

/// A sign of a provider in a manifest or a source file, with no service named.
struct ProviderSign {
    provider: &'static str,
    eco: Option<Eco>,
    pattern: &'static str,
    /// The sign is a whole word: what follows is not a letter, a digit, "_" or "-".
    whole: bool,
}

const fn sign(provider: &'static str, eco: Option<Eco>, pattern: &'static str, whole: bool) -> ProviderSign {
    ProviderSign { provider, eco, pattern, whole }
}

const PROVIDERS: &[ProviderSign] = &[
    // AWS
    sign("aws", Some(Eco::Js), "@aws-sdk/", false),
    sign("aws", Some(Eco::Js), "aws-sdk", true),
    sign("aws", Some(Eco::Java), "software.amazon.awssdk", false),
    sign("aws", Some(Eco::Java), "com.amazonaws", false),
    sign("aws", Some(Eco::Java), "io.awspring.cloud", false),
    sign("aws", Some(Eco::Python), "boto3", true),
    sign("aws", Some(Eco::Python), "botocore", true),
    sign("aws", Some(Eco::Go), "github.com/aws/aws-sdk-go-v2", false),
    sign("aws", Some(Eco::Go), "github.com/aws/aws-sdk-go", false),
    sign("aws", Some(Eco::Rust), "aws-sdk-", false),
    sign("aws", Some(Eco::Rust), "aws_sdk_", false),
    // Azure
    sign("azure", Some(Eco::Js), "@azure/", false),
    sign("azure", Some(Eco::Java), "com.azure", false),
    sign("azure", Some(Eco::Java), "com.microsoft.azure", false),
    sign("azure", Some(Eco::Python), "azure-", false),
    sign("azure", Some(Eco::Python), "azure.", false),
    sign("azure", Some(Eco::Go), "github.com/Azure/azure-sdk-for-go", false),
    // Google Cloud
    sign("gcp", Some(Eco::Js), "@google-cloud/", false),
    sign("gcp", Some(Eco::Java), "com.google.cloud", false),
    sign("gcp", Some(Eco::Java), "spring-cloud-gcp", false),
    sign("gcp", Some(Eco::Python), "google-cloud-", false),
    sign("gcp", Some(Eco::Python), "google.cloud", false),
    sign("gcp", Some(Eco::Go), "cloud.google.com/go", false),
    // Oracle Cloud
    sign("oci", Some(Eco::Js), "oci-", false),
    sign("oci", Some(Eco::Java), "com.oracle.oci.sdk", false),
    sign("oci", Some(Eco::Java), "com.oracle.bmc", false),
    sign("oci", Some(Eco::Python), "oci-", false),
    sign("oci", Some(Eco::Python), "import oci", true),
    sign("oci", Some(Eco::Python), "from oci", true),
    sign("oci", Some(Eco::Go), "github.com/oracle/oci-go-sdk", false),
];

/// A sign of one service of a provider.
struct ServiceSign {
    provider: &'static str,
    service: &'static str,
    patterns: &'static [&'static str],
}

const fn svc(provider: &'static str, service: &'static str, patterns: &'static [&'static str]) -> ServiceSign {
    ServiceSign { provider, service, patterns }
}

const SERVICES: &[ServiceSign] = &[
    // AWS packages that do not follow the pattern "<prefix><service>".
    svc("aws", "S3", &["@aws-sdk/lib-storage", "@aws-sdk/s3-request-presigner", "software.amazon.awssdk.transfer.s3", "software.amazon.awssdk.s3", "io.awspring.cloud.s3"]),
    svc("aws", "DynamoDB", &["@aws-sdk/lib-dynamodb", "software.amazon.awssdk.enhanced.dynamodb", "com.amazonaws.services.dynamodbv2", "io.awspring.cloud.dynamodb"]),
    // Spring Cloud AWS, by the packages that its code imports.
    svc("aws", "SQS", &["io.awspring.cloud.sqs"]),
    svc("aws", "SNS", &["io.awspring.cloud.sns"]),
    // Azure
    svc("azure", "Blob Storage", &["@azure/storage-blob", "com.azure.storage.blob", "azure-storage-blob", "azure.storage.blob", "azure-sdk-for-go/sdk/storage/azblob"]),
    svc("azure", "Queue Storage", &["@azure/storage-queue", "com.azure.storage.queue", "azure-storage-queue", "azure.storage.queue", "azure-sdk-for-go/sdk/storage/azqueue"]),
    svc("azure", "Table Storage", &["@azure/data-tables", "com.azure.data.tables", "azure-data-tables", "azure.data.tables", "azure-sdk-for-go/sdk/data/aztables"]),
    svc("azure", "File Storage", &["@azure/storage-file-share", "com.azure.storage.file.share", "azure-storage-file-share", "azure.storage.fileshare"]),
    svc("azure", "Service Bus", &["@azure/service-bus", "com.azure.messaging.servicebus", "azure-servicebus", "azure.servicebus", "azure-sdk-for-go/sdk/messaging/azservicebus"]),
    svc("azure", "Event Hubs", &["@azure/event-hubs", "com.azure.messaging.eventhubs", "azure-eventhub", "azure.eventhub", "azure-sdk-for-go/sdk/messaging/azeventhubs"]),
    svc("azure", "Cosmos DB", &["@azure/cosmos", "com.azure.cosmos", "azure-cosmos", "azure.cosmos", "azure-sdk-for-go/sdk/data/azcosmos", "spring-cloud-azure-starter-cosmos"]),
    svc("azure", "Key Vault", &["@azure/keyvault-", "com.azure.security.keyvault", "azure-keyvault", "azure.keyvault", "azure-sdk-for-go/sdk/security/keyvault"]),
    svc("azure", "Functions", &["@azure/functions", "azure-functions", "azure.functions", "com.microsoft.azure.functions"]),
    // Google Cloud
    svc("gcp", "Cloud Storage", &["@google-cloud/storage", "com.google.cloud.storage", "google-cloud-storage", "google.cloud.storage", "cloud.google.com/go/storage", "spring-cloud-gcp-starter-storage"]),
    svc("gcp", "Pub/Sub", &["@google-cloud/pubsub", "com.google.cloud.pubsub", "google-cloud-pubsub", "google.cloud.pubsub", "cloud.google.com/go/pubsub", "spring-cloud-gcp-starter-pubsub", "spring-cloud-gcp-pubsub"]),
    svc("gcp", "Firestore", &["@google-cloud/firestore", "com.google.cloud.firestore", "google-cloud-firestore", "google.cloud.firestore", "cloud.google.com/go/firestore", "spring-cloud-gcp-starter-data-firestore"]),
    svc("gcp", "Datastore", &["@google-cloud/datastore", "com.google.cloud.datastore", "google-cloud-datastore", "google.cloud.datastore", "cloud.google.com/go/datastore"]),
    svc("gcp", "Secret Manager", &["@google-cloud/secret-manager", "com.google.cloud.secretmanager", "google-cloud-secret-manager", "google.cloud.secretmanager", "cloud.google.com/go/secretmanager", "spring-cloud-gcp-starter-secretmanager"]),
    svc("gcp", "BigQuery", &["@google-cloud/bigquery", "com.google.cloud.bigquery", "google-cloud-bigquery", "google.cloud.bigquery", "cloud.google.com/go/bigquery"]),
    svc("gcp", "Spanner", &["@google-cloud/spanner", "com.google.cloud.spanner", "google-cloud-spanner", "google.cloud.spanner", "cloud.google.com/go/spanner"]),
    // Oracle Cloud
    svc("oci", "Object Storage", &["oci-objectstorage", "oci-java-sdk-objectstorage", "com.oracle.bmc.objectstorage", "oci.object_storage", "oci-go-sdk/v65/objectstorage", "oci-go-sdk/objectstorage"]),
    svc("oci", "Queue", &["oci-queue", "oci-java-sdk-queue", "com.oracle.bmc.queue", "oci.queue", "oci-go-sdk/v65/queue"]),
    svc("oci", "Streaming", &["oci-streaming", "oci-java-sdk-streaming", "com.oracle.bmc.streaming", "oci.streaming", "oci-go-sdk/v65/streaming"]),
    svc("oci", "Functions", &["oci-functions", "oci-java-sdk-functions", "com.oracle.bmc.functions", "oci.functions", "oci-go-sdk/v65/functions"]),
    svc("oci", "IAM", &["oci-identity", "oci-java-sdk-identity", "com.oracle.bmc.identity", "oci.identity", "oci-go-sdk/v65/identity"]),
    svc("oci", "Vault", &["oci-vault", "oci-secrets", "oci-java-sdk-vault", "oci-java-sdk-secrets", "com.oracle.bmc.vault", "com.oracle.bmc.secrets", "oci.vault", "oci.secrets"]),
];

/// The services of AWS by their package names: the SDK for Java (v1 and v2), JavaScript (v3),
/// Go (v2), Rust and Spring Cloud AWS name them with these keys.
const AWS_SERVICES: &[(&str, &[&str])] = &[
    ("S3", &["s3"]),
    ("SQS", &["sqs"]),
    ("SNS", &["sns"]),
    ("DynamoDB", &["dynamodb", "dynamodbv2"]),
    ("Lambda", &["lambda"]),
    ("Secrets Manager", &["secretsmanager"]),
    ("SSM", &["ssm", "simplesystemsmanagement"]),
    ("KMS", &["kms"]),
    ("Kinesis", &["kinesis"]),
    ("EventBridge", &["eventbridge"]),
    ("SES", &["ses", "sesv2", "simpleemail", "simpleemailv2"]),
    ("STS", &["sts"]),
    ("RDS", &["rds", "rdsdata"]),
    ("Cognito", &["cognitoidentityprovider", "cognitoidp", "cognitoidentity"]),
    ("Step Functions", &["sfn", "stepfunctions"]),
    ("CloudWatch Logs", &["cloudwatchlogs"]),
    ("ECR", &["ecr"]),
    ("ECS", &["ecs"]),
    ("IAM", &["iam", "identitymanagement"]),
    ("Athena", &["athena"]),
    ("Glue", &["glue"]),
    ("Firehose", &["firehose"]),
    ("API Gateway", &["apigateway", "apigatewayv2"]),
    ("OpenSearch", &["opensearch", "opensearchservice"]),
    ("ElastiCache", &["elasticache"]),
    ("EC2", &["ec2"]),
    ("Route 53", &["route53"]),
    ("CloudFormation", &["cloudformation"]),
    ("Bedrock", &["bedrock", "bedrockruntime"]),
];

/// The names that boto3 gives to a service ("s3", "cognito-idp").
const BOTO_NAMES: &[(&str, &str)] = &[
    ("s3", "S3"),
    ("sqs", "SQS"),
    ("sns", "SNS"),
    ("dynamodb", "DynamoDB"),
    ("lambda", "Lambda"),
    ("secretsmanager", "Secrets Manager"),
    ("ssm", "SSM"),
    ("kms", "KMS"),
    ("kinesis", "Kinesis"),
    ("events", "EventBridge"),
    ("ses", "SES"),
    ("sesv2", "SES"),
    ("sts", "STS"),
    ("rds", "RDS"),
    ("rds-data", "RDS"),
    ("cognito-idp", "Cognito"),
    ("stepfunctions", "Step Functions"),
    ("logs", "CloudWatch Logs"),
    ("ecr", "ECR"),
    ("ecs", "ECS"),
    ("iam", "IAM"),
    ("athena", "Athena"),
    ("glue", "Glue"),
    ("firehose", "Firehose"),
    ("apigateway", "API Gateway"),
    ("opensearch", "OpenSearch"),
    ("elasticache", "ElastiCache"),
    ("ec2", "EC2"),
    ("route53", "Route 53"),
    ("cloudformation", "CloudFormation"),
    ("bedrock-runtime", "Bedrock"),
];

/// The prefixes of an AWS package name, before the key of the service.
const AWS_PREFIXES: &[&str] = &[
    "software.amazon.awssdk.services.",
    "software.amazon.awssdk:",
    "com.amazonaws.services.",
    "aws-java-sdk-",
    "@aws-sdk/client-",
    "github.com/aws/aws-sdk-go-v2/service/",
    "aws-sdk-",
    "aws_sdk_",
    "spring-cloud-aws-starter-",
    "spring-cloud-aws-",
];

/// The names of the providers, for people.
pub fn label(provider: &str) -> &'static str {
    match provider {
        "aws" => "AWS",
        "azure" => "Azure",
        "gcp" => "Google Cloud",
        "oci" => "Oracle Cloud",
        _ => "Cloud",
    }
}

fn is_word(c: char) -> bool {
    c.is_alphanumeric() || c == '_'
}

/// True when `text` has `pattern` as a token: no letter, digit, "_", "-" or "." comes just before
/// it (when it starts with a letter or a digit), and, for a whole word, none just after it.
pub fn has_token(text: &str, pattern: &str, whole: bool) -> bool {
    let first_word = pattern.chars().next().is_some_and(is_word);
    text.match_indices(pattern).any(|(i, _)| {
        let before_ok = !first_word || text[..i].chars().next_back().is_none_or(|c| !(is_word(c) || c == '-' || c == '.'));
        let after_ok = !whole || text[i + pattern.len()..].chars().next().is_none_or(|c| !(is_word(c) || c == '-'));
        before_ok && after_ok
    })
}

type Pattern = (String, &'static str, &'static str);

/// The patterns of the services of AWS, from the keys: (pattern, provider, service).
fn aws_patterns() -> &'static [Pattern] {
    static CELL: OnceLock<Vec<Pattern>> = OnceLock::new();
    CELL.get_or_init(|| {
        let mut out = Vec::new();
        for (name, keys) in AWS_SERVICES {
            for key in *keys {
                for prefix in AWS_PREFIXES {
                    out.push((format!("{prefix}{key}"), "aws", *name));
                }
            }
        }
        out
    })
}

fn rx(cell: &'static OnceLock<Regex>, pattern: &str) -> &'static Regex {
    cell.get_or_init(|| Regex::new(pattern).expect("a fixed pattern"))
}

/// What one file shows: (provider, service or None, the sign that matched).
pub type Hit = (&'static str, Option<&'static str>, String);

/// The lines of a source file that import something. A cloud SDK that a source file only names in a
/// string, a comment or a table of signs (like this file) is not a use of the SDK.
pub fn import_lines(text: &str, eco: Eco) -> String {
    static GO: OnceLock<Regex> = OnceLock::new();
    let go = rx(&GO, r#"^(?:import\s+)?(?:[\w._]+\s+)?"[\w./~-]+"$"#);
    text.lines()
        .filter(|line| {
            let t = line.trim();
            match eco {
                Eco::Java => t.starts_with("import "),
                Eco::Python => t.starts_with("import ") || t.starts_with("from "),
                Eco::Rust => t.starts_with("use ") || t.starts_with("pub use ") || t.starts_with("extern crate "),
                Eco::Go => t.starts_with("import") || go.is_match(t),
                Eco::Js => {
                    t.starts_with("import ") || t.contains("require(") || t.contains("import(") || t.contains(" from '") || t.contains(" from \"")
                }
            }
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The signs of the cloud SDKs in a text, for a file of an ecosystem. A manifest is read as it
/// is; a source file only by its import lines (and by the calls of an SDK that it imports).
pub fn scan_text(text: &str, eco: Eco, manifest: bool) -> Vec<Hit> {
    static ROOTS: OnceLock<Regex> = OnceLock::new();
    // Most files talk to no cloud: one pass tells.
    if !rx(&ROOTS, r"(?i)aws|amazon|azure|google|boto|oci|oracle|bmc").is_match(text) {
        return Vec::new();
    }
    let hay_owned = if manifest {
        if eco == Eco::Python { python_requirements(text) } else { text.to_owned() }
    } else {
        let imports = import_lines(text, eco);
        if imports.is_empty() {
            return Vec::new();
        }
        imports
    };
    let hay = hay_owned.as_str();
    let mut out: Vec<Hit> = Vec::new();
    for s in PROVIDERS {
        if s.eco.is_some_and(|e| e != eco) {
            continue;
        }
        if has_token(hay, s.pattern, s.whole) {
            out.push((s.provider, None, s.pattern.to_owned()));
        }
    }
    for s in SERVICES {
        for p in s.patterns {
            if has_token(hay, p, false) {
                out.push((s.provider, Some(s.service), (*p).to_owned()));
                break;
            }
        }
    }
    for (p, provider, service) in aws_patterns() {
        if has_token(hay, p, true) {
            out.push((provider, Some(service), p.clone()));
        }
    }
    out.extend(special_hits(text, hay, eco, manifest));
    out
}

/// The services that only a call shows: `boto3.client("s3")`, `new AWS.S3()`, and
/// `<artifactId>s3</artifactId>` in a pom that uses the AWS SDK.
fn special_hits(text: &str, hay: &str, eco: Eco, manifest: bool) -> Vec<Hit> {
    static BOTO: OnceLock<Regex> = OnceLock::new();
    static JS2: OnceLock<Regex> = OnceLock::new();
    static ART: OnceLock<Regex> = OnceLock::new();
    static GCP_PY: OnceLock<Regex> = OnceLock::new();
    static OCI_PY: OnceLock<Regex> = OnceLock::new();
    let mut out: Vec<Hit> = Vec::new();
    match eco {
        Eco::Python if manifest => {
            // A package that is named "oci" and nothing more.
            if hay.lines().any(|l| l.trim() == "oci") {
                out.push(("oci", None, "oci".to_owned()));
            }
        }
        Eco::Python => {
            let boto = hay.contains("boto3") || hay.contains("botocore");
            for c in rx(&BOTO, r#"(?:client|resource)\(\s*['"]([a-z0-9-]+)['"]"#).captures_iter(text) {
                if boto && let Some((_, name)) = BOTO_NAMES.iter().find(|(k, _)| *k == &c[1]) {
                    out.push(("aws", Some(*name), format!("client(\"{}\")", &c[1])));
                }
            }
            if hay.lines().any(|l| l.trim().starts_with("import oci") || l.trim().starts_with("from oci")) {
                for c in rx(&OCI_PY, r"\boci\.([a-z_]+)\.").captures_iter(text) {
                    let name = match &c[1] {
                        "object_storage" => "Object Storage",
                        "queue" => "Queue",
                        "streaming" => "Streaming",
                        "functions" => "Functions",
                        "identity" => "IAM",
                        "vault" | "secrets" => "Vault",
                        _ => continue,
                    };
                    out.push(("oci", Some(name), format!("oci.{}", &c[1])));
                }
            }
            for c in rx(&GCP_PY, r"from\s+google\.cloud\s+import\s+([A-Za-z0-9_, ]+)").captures_iter(hay) {
                for word in c[1].split(',').map(str::trim) {
                    let name = match word {
                        "storage" => "Cloud Storage",
                        "pubsub_v1" | "pubsub" => "Pub/Sub",
                        "firestore" => "Firestore",
                        "datastore" => "Datastore",
                        "secretmanager" => "Secret Manager",
                        "bigquery" => "BigQuery",
                        "spanner" => "Spanner",
                        _ => continue,
                    };
                    out.push(("gcp", Some(name), format!("from google.cloud import {word}")));
                }
            }
        }
        Eco::Js if !manifest => {
            if hay.contains("aws-sdk") {
                for c in rx(&JS2, r"\bAWS\.([A-Za-z0-9]+)\(").captures_iter(text) {
                    let key = c[1].to_lowercase();
                    if let Some((name, _)) = AWS_SERVICES.iter().find(|(_, keys)| keys.contains(&key.as_str())) {
                        out.push(("aws", Some(*name), format!("AWS.{}", &c[1])));
                    }
                }
            }
        }
        Eco::Java if manifest && text.contains("software.amazon.awssdk") => {
            for c in rx(&ART, r"<artifactId>\s*([a-z0-9-]+)\s*</artifactId>").captures_iter(text) {
                if let Some((name, _)) = AWS_SERVICES.iter().find(|(_, keys)| keys.contains(&&c[1])) {
                    out.push(("aws", Some(*name), format!("software.amazon.awssdk:{}", &c[1])));
                }
            }
        }
        _ => {}
    }
    out
}

/// The names of the packages of a Python manifest as plain words, so `oci>=2` and `"oci"` read the
/// same. A line of requirements.txt starts with its package; in a pyproject.toml, a setup.py or a
/// Pipfile a package is a quoted string that starts with a name.
fn python_requirements(text: &str) -> String {
    static QUOTED: OnceLock<Regex> = OnceLock::new();
    static LINE: OnceLock<Regex> = OnceLock::new();
    let mut out = String::new();
    for c in rx(&QUOTED, r#"["']([A-Za-z][A-Za-z0-9_.-]*)(?:\[[^\]]*\])?\s*(?:[=<>~!;][^"']*)?["']"#).captures_iter(text) {
        out.push_str(&c[1]);
        out.push('\n');
    }
    for c in rx(&LINE, r"(?m)^\s*([A-Za-z][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*(?:[=<>~!;#].*)?$").captures_iter(text) {
        out.push_str(&c[1]);
        out.push('\n');
    }
    out
}

pub fn eco_of_file(name: &str) -> Option<Eco> {
    let ext = name.rsplit('.').next().unwrap_or("");
    match ext {
        "java" | "kt" | "kts" | "scala" | "groovy" => Some(Eco::Java),
        "js" | "jsx" | "mjs" | "cjs" | "ts" | "tsx" | "mts" | "cts" | "vue" | "svelte" => Some(Eco::Js),
        "py" => Some(Eco::Python),
        "go" => Some(Eco::Go),
        "rs" => Some(Eco::Rust),
        _ => None,
    }
}

fn eco_of_manifest(name: &str) -> Option<Eco> {
    match name {
        "package.json" => Some(Eco::Js),
        "pom.xml" | "build.gradle" | "build.gradle.kts" | "libs.versions.toml" => Some(Eco::Java),
        "pyproject.toml" | "setup.py" | "Pipfile" | "setup.cfg" => Some(Eco::Python),
        "go.mod" => Some(Eco::Go),
        "Cargo.toml" => Some(Eco::Rust),
        n if n.starts_with("requirements") && n.ends_with(".txt") => Some(Eco::Python),
        _ => None,
    }
}

/// One file that shows a sign.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Evidence {
    pub name: String,
    pub file: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProviderUse {
    pub provider: &'static str,
    /// The SDK packages that a manifest names.
    pub sdks: Vec<Evidence>,
    /// The services, each with the first file that shows it (a source file before a manifest).
    pub services: Vec<Evidence>,
    /// Every file that shows the provider, at most 12.
    pub files: Vec<String>,
}

/// The cloud SDKs that the project uses. Manifests of the root and of the folders one level down
/// (and `packages/*`), then the source files (at most 3000 files, 3 seconds).
pub fn detect_clouds(tree: &Tree) -> Vec<ProviderUse> {
    let mut found: BTreeMap<&'static str, ProviderUse> = BTreeMap::new();
    // (service name, file, from a source file)
    let mut record = |file: &str, hits: Vec<Hit>, source: bool| {
        for (provider, service, sign) in hits {
            let entry = found.entry(provider).or_insert_with(|| ProviderUse { provider, ..Default::default() });
            if !entry.files.iter().any(|f| f == file) && entry.files.len() < 12 {
                entry.files.push(file.to_owned());
            }
            match service {
                Some(name) => match entry.services.iter_mut().find(|e| e.name == name) {
                    // A source file shows more than a manifest does.
                    Some(e) if source && is_manifest(&e.file) => {
                        e.file = file.to_owned();
                    }
                    Some(_) => {}
                    None => entry.services.push(Evidence { name: name.to_owned(), file: file.to_owned() }),
                },
                None if !source && entry.sdks.len() < 8 && !entry.sdks.iter().any(|e| e.name == sign) => {
                    entry.sdks.push(Evidence { name: sign, file: file.to_owned() });
                }
                None => {}
            }
        }
    };
    for folder in stack::folders(tree) {
        for name in tree.files(&folder) {
            let Some(eco) = eco_of_manifest(&name) else { continue };
            let rel = join(&folder, &name);
            if let Some(text) = tree.read(&rel) {
                record(&rel, scan_text(&text, eco, true), false);
            }
        }
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    for rel in source_files(tree, 3000, deadline) {
        let Some(eco) = rel.rsplit('/').next().and_then(eco_of_file) else { continue };
        if let Some(text) = tree.read_max(&rel, 300 * 1024) {
            record(&rel, scan_text(&text, eco, false), true);
        }
    }
    let mut out: Vec<ProviderUse> = found.into_values().collect();
    for p in &mut out {
        p.services.sort_by(|a, b| a.name.cmp(&b.name));
    }
    out
}

fn is_manifest(file: &str) -> bool {
    eco_of_manifest(file.rsplit('/').next().unwrap_or(file)).is_some()
}

/// The source files of a project, sorted: the walk follows .gitignore and skips the folders of tools.
pub fn source_files(tree: &Tree, max: usize, deadline: Instant) -> Vec<String> {
    walk_files(tree, max, deadline, |name| eco_of_file(name).is_some())
}

/// The files of a project whose name `keep` takes, sorted, by the same walk as `source_files`.
pub fn walk_files(tree: &Tree, max: usize, deadline: Instant, keep: impl Fn(&str) -> bool) -> Vec<String> {
    let root = tree.root().to_path_buf();
    let walk = ignore::WalkBuilder::new(&root)
        .hidden(false)
        .parents(false)
        .ignore(false)
        .git_ignore(true)
        .git_exclude(true)
        .git_global(false)
        .require_git(false)
        .follow_links(false)
        .max_depth(Some(14))
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            if e.depth() == 0 {
                return true;
            }
            if e.file_type().is_some_and(|t| t.is_dir()) {
                return name != ".git" && !crate::tree::SKIP.contains(&name.as_ref());
            }
            true
        })
        .build();
    let mut out = Vec::new();
    for entry in walk.filter_map(Result::ok) {
        if Instant::now() > deadline || out.len() >= max {
            break;
        }
        if !entry.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        let Some(name) = entry.file_name().to_str() else { continue };
        if !keep(name) {
            continue;
        }
        if let Some(rel) = enigma_core::paths::rel_of(&root, entry.path()) {
            out.push(rel);
        }
    }
    out
}

// ---- Services that the app needs on this Mac -------------------------------------------------------------

struct NeedSign {
    name: &'static str,
    kind: &'static str,
    /// A pattern in a manifest or a config file.
    patterns: &'static [&'static str],
    /// The name of a container image of a compose file.
    images: &'static [&'static str],
}

const fn need(name: &'static str, kind: &'static str, patterns: &'static [&'static str], images: &'static [&'static str]) -> NeedSign {
    NeedSign { name, kind, patterns, images }
}

const NEEDS: &[NeedSign] = &[
    need(
        "PostgreSQL",
        "database",
        &["jdbc:postgresql", "org.postgresql", "postgresql://", "postgres://", "\"pg\"", "pg-promise", "psycopg", "asyncpg", "lib/pq", "jackc/pgx", "tokio-postgres", "spring.datasource.platform=postgres"],
        &["postgres", "postgis/postgis", "bitnami/postgresql"],
    ),
    need(
        "MySQL",
        "database",
        &["jdbc:mysql", "jdbc:mariadb", "mysql-connector", "mysql://", "\"mysql2\"", "\"mysql\"", "pymysql", "mysqlclient", "go-sql-driver/mysql", "mariadb-java-client"],
        &["mysql", "mariadb", "bitnami/mysql"],
    ),
    need(
        "MongoDB",
        "database",
        &["mongodb://", "mongodb+srv://", "spring-boot-starter-data-mongodb", "\"mongoose\"", "\"mongodb\"", "pymongo", "mongo-driver", "mongodb-driver", "motor"],
        &["mongo", "bitnami/mongodb"],
    ),
    need(
        "Redis",
        "cache",
        &["redis://", "rediss://", "spring-boot-starter-data-redis", "\"ioredis\"", "\"redis\"", "go-redis", "jedis", "lettuce", "redis-py", "redis"],
        &["redis", "valkey/valkey", "bitnami/redis"],
    ),
    need(
        "Kafka",
        "queue",
        &["spring-kafka", "kafka-clients", "\"kafkajs\"", "confluent-kafka", "kafka-python", "kafka-go", "sarama"],
        &["bitnami/kafka", "confluentinc/cp-kafka", "apache/kafka", "redpandadata/redpanda"],
    ),
    need(
        "RabbitMQ",
        "queue",
        &["spring-boot-starter-amqp", "amqplib", "amqp://", "amqps://", "pika", "rabbitmq"],
        &["rabbitmq"],
    ),
    need("Elasticsearch", "search", &["elasticsearch", "spring-boot-starter-data-elasticsearch"], &["elasticsearch", "docker.elastic.co/elasticsearch/elasticsearch"]),
    need("OpenSearch", "search", &["opensearch"], &["opensearchproject/opensearch"]),
    need("SQL Server", "database", &["jdbc:sqlserver", "mssql-jdbc", "\"mssql\"", "tedious"], &["mcr.microsoft.com/mssql/server"]),
    need("Oracle Database", "database", &["jdbc:oracle", "ojdbc", "oracledb", "cx_oracle"], &["gvenzl/oracle-free", "gvenzl/oracle-xe"]),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Need {
    pub name: &'static str,
    pub kind: &'static str,
    /// The files that show it, at most 3.
    pub files: Vec<String>,
    /// The version of its image in a compose file ("16" of "postgres:16").
    pub version: Option<String>,
}

/// The config files that name a service: Spring and Rails style settings, and the examples of .env.
fn config_files(tree: &Tree) -> Vec<String> {
    let mut out = Vec::new();
    for folder in stack::folders(tree) {
        for name in tree.files(&folder) {
            let env_example = name.starts_with(".env") && (name.contains("example") || name.contains("sample") || name.contains("template"))
                || name.ends_with(".env.example");
            if env_example {
                out.push(join(&folder, &name));
            }
        }
        for dir in [join(&folder, "src/main/resources"), join(&folder, "config"), join(&folder, "src/main/resources/config")] {
            for name in tree.files(&dir) {
                let app = name.starts_with("application") && (name.ends_with(".yml") || name.ends_with(".yaml") || name.ends_with(".properties"));
                if app || (dir.ends_with("config") && (name.ends_with(".yml") || name.ends_with(".yaml") || name.ends_with(".json"))) {
                    out.push(join(&dir, &name));
                }
            }
        }
    }
    out.truncate(80);
    out
}

/// The services that the app needs, from its manifests, its config and the images of its compose files.
pub fn detect_needs(tree: &Tree, compose: &[stack::ComposeFile]) -> Vec<Need> {
    let mut texts: Vec<(String, String)> = Vec::new();
    for folder in stack::folders(tree) {
        for name in tree.files(&folder) {
            if eco_of_manifest(&name).is_some() {
                let rel = join(&folder, &name);
                if let Some(t) = tree.read(&rel) {
                    texts.push((rel, t));
                }
            }
        }
    }
    for rel in config_files(tree) {
        if let Some(t) = tree.read(&rel) {
            texts.push((rel, t));
        }
    }
    let mut out = Vec::new();
    for n in NEEDS {
        let mut files: Vec<String> = Vec::new();
        for (rel, text) in &texts {
            let lower = text.to_lowercase();
            if n.patterns.iter().any(|p| has_token(&lower, &p.to_lowercase(), p.chars().all(char::is_alphanumeric))) && files.len() < 3 {
                files.push(rel.clone());
            }
        }
        let mut version = None;
        for file in compose {
            for s in &file.services {
                let Some(image) = &s.image else { continue };
                let (repo, tag) = image.rsplit_once(':').map_or((image.as_str(), ""), |(r, t)| (r, t));
                let repo = repo.trim_start_matches("docker.io/").trim_start_matches("library/");
                if n.images.contains(&repo) {
                    if files.len() < 3 && !files.contains(&file.path) {
                        files.push(file.path.clone());
                    }
                    if version.is_none() && !tag.is_empty() && tag != "latest" {
                        version = Some(tag.split('-').next().unwrap_or(tag).to_owned());
                    }
                }
            }
        }
        if !files.is_empty() {
            out.push(Need { name: n.name, kind: n.kind, files, version });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testkit::fixture;

    fn services(hits: &[Hit], provider: &str) -> Vec<String> {
        let mut v: Vec<String> = hits.iter().filter(|h| h.0 == provider).filter_map(|h| h.1.map(str::to_owned)).collect();
        v.sort();
        v.dedup();
        v
    }

    fn providers(hits: &[Hit]) -> Vec<&'static str> {
        let mut v: Vec<&'static str> = hits.iter().map(|h| h.0).collect();
        v.sort_unstable();
        v.dedup();
        v
    }

    #[test]
    fn tokens() {
        assert!(has_token("import oci\n", "import oci", true));
        assert!(!has_token("import ocimd\n", "import oci", true));
        assert!(has_token("\"@aws-sdk/client-s3\"", "@aws-sdk/client-s3", true));
        assert!(!has_token("my-aws-sdk-thing", "aws-sdk", true));
        assert!(has_token("\"aws-sdk\": \"^2\"", "aws-sdk", true));
        assert!(!has_token("\"aws-sdk-go\"", "aws-sdk", true));
        assert!(!has_token("x.com.amazonaws", "com.amazonaws", false), "a package that merely ends like one");
        assert!(has_token("import com.amazonaws.services.s3.AmazonS3;", "com.amazonaws", false));
    }

    #[test]
    fn aws_for_every_language() {
        let java2 = scan_text("import software.amazon.awssdk.services.s3.S3Client;\nimport software.amazon.awssdk.services.sqs.SqsClient;\n", Eco::Java, false);
        assert_eq!(services(&java2, "aws"), vec!["S3", "SQS"]);
        let java1 = scan_text("import com.amazonaws.services.dynamodbv2.AmazonDynamoDB;\nimport com.amazonaws.services.sns.AmazonSNS;", Eco::Java, false);
        assert_eq!(services(&java1, "aws"), vec!["DynamoDB", "SNS"]);
        let node3 = scan_text("import { S3Client } from '@aws-sdk/client-s3';\nimport { SQSClient } from \"@aws-sdk/client-sqs\";\nimport { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';", Eco::Js, false);
        assert_eq!(services(&node3, "aws"), vec!["DynamoDB", "S3", "SQS"]);
        let node2 = scan_text("const AWS = require('aws-sdk');\nconst s3 = new AWS.S3();\nconst q = new AWS.SQS({});", Eco::Js, false);
        assert_eq!(services(&node2, "aws"), vec!["S3", "SQS"]);
        assert_eq!(providers(&node2), vec!["aws"]);
        let py = scan_text("import boto3\ns3 = boto3.client('s3')\ndb = boto3.resource(\"dynamodb\")\nq = boto3.client(\"sqs\", region_name='x')\n", Eco::Python, false);
        assert_eq!(services(&py, "aws"), vec!["DynamoDB", "S3", "SQS"]);
        let go = scan_text("import (\n\t\"github.com/aws/aws-sdk-go-v2/service/s3\"\n\t\"github.com/aws/aws-sdk-go-v2/service/sqs\"\n)", Eco::Go, false);
        assert_eq!(services(&go, "aws"), vec!["S3", "SQS"]);
        let rust = scan_text("aws-sdk-s3 = \"1\"\naws-config = \"1\"\n", Eco::Rust, true);
        assert_eq!(services(&rust, "aws"), vec!["S3"]);
    }

    #[test]
    fn aws_in_manifests() {
        let pom = "<dependencies><dependency><groupId>software.amazon.awssdk</groupId><artifactId>s3</artifactId></dependency><dependency><groupId>software.amazon.awssdk</groupId><artifactId>sqs</artifactId></dependency><dependency><artifactId>postgresql</artifactId></dependency></dependencies>";
        let hits = scan_text(pom, Eco::Java, true);
        assert_eq!(services(&hits, "aws"), vec!["S3", "SQS"]);
        let gradle = scan_text("implementation 'software.amazon.awssdk:s3:2.25.0'\nimplementation(\"io.awspring.cloud:spring-cloud-aws-starter-sqs:3.1.0\")", Eco::Java, true);
        assert_eq!(services(&gradle, "aws"), vec!["S3", "SQS"]);
        let pkg = scan_text("{\"dependencies\":{\"@aws-sdk/client-s3\":\"^3\",\"aws-sdk\":\"^2\"}}", Eco::Js, true);
        assert_eq!(services(&pkg, "aws"), vec!["S3"]);
        let reqs = scan_text("boto3==1.34\nbotocore>=1.3\nrequests\n", Eco::Python, true);
        assert_eq!(providers(&reqs), vec!["aws"]);
        let go = scan_text("require github.com/aws/aws-sdk-go-v2 v1.30.0\nrequire github.com/aws/aws-sdk-go-v2/service/s3 v1.58.0\n", Eco::Go, true);
        assert_eq!(services(&go, "aws"), vec!["S3"]);
    }

    #[test]
    fn azure_for_every_language() {
        let js = scan_text("import { BlobServiceClient } from '@azure/storage-blob';\nimport { ServiceBusClient } from \"@azure/service-bus\";", Eco::Js, false);
        assert_eq!(services(&js, "azure"), vec!["Blob Storage", "Service Bus"]);
        let java = scan_text("import com.azure.storage.blob.BlobClient;\nimport com.azure.cosmos.CosmosClient;", Eco::Java, false);
        assert_eq!(services(&java, "azure"), vec!["Blob Storage", "Cosmos DB"]);
        let py = scan_text("azure-storage-blob==12.19\nazure-identity\n", Eco::Python, true);
        assert_eq!(services(&py, "azure"), vec!["Blob Storage"]);
        assert_eq!(providers(&py), vec!["azure"]);
        let py_src = scan_text("from azure.storage.blob import BlobServiceClient\nfrom azure.keyvault.secrets import SecretClient\n", Eco::Python, false);
        assert_eq!(services(&py_src, "azure"), vec!["Blob Storage", "Key Vault"]);
        let go = scan_text("\"github.com/Azure/azure-sdk-for-go/sdk/storage/azblob\"", Eco::Go, false);
        assert_eq!(services(&go, "azure"), vec!["Blob Storage"]);
        // "azure-" is a Python package prefix only.
        assert!(scan_text("{\"devDependencies\":{\"azure-pipelines-task-lib\":\"^4\"}}", Eco::Js, true).is_empty());
    }

    #[test]
    fn gcp_for_every_language() {
        let js = scan_text("const {Storage} = require('@google-cloud/storage');\nconst {PubSub} = require('@google-cloud/pubsub');", Eco::Js, false);
        assert_eq!(services(&js, "gcp"), vec!["Cloud Storage", "Pub/Sub"]);
        let java = scan_text("import com.google.cloud.pubsub.v1.Publisher;\nimport com.google.cloud.firestore.Firestore;", Eco::Java, false);
        assert_eq!(services(&java, "gcp"), vec!["Firestore", "Pub/Sub"]);
        let py = scan_text("google-cloud-storage==2.1\ngoogle-cloud-pubsub\n", Eco::Python, true);
        assert_eq!(services(&py, "gcp"), vec!["Cloud Storage", "Pub/Sub"]);
        let py_src = scan_text("from google.cloud import storage, pubsub_v1\n", Eco::Python, false);
        assert_eq!(services(&py_src, "gcp"), vec!["Cloud Storage", "Pub/Sub"]);
        let go = scan_text("\"cloud.google.com/go/storage\"\n\"cloud.google.com/go/pubsub\"", Eco::Go, false);
        assert_eq!(services(&go, "gcp"), vec!["Cloud Storage", "Pub/Sub"]);
    }

    #[test]
    fn oci_for_every_language() {
        let js = scan_text("{\"dependencies\":{\"oci-objectstorage\":\"^2\",\"oci-common\":\"^2\"}}", Eco::Js, true);
        assert_eq!(services(&js, "oci"), vec!["Object Storage"]);
        assert_eq!(providers(&js), vec!["oci"]);
        let java = scan_text("<dependency><groupId>com.oracle.oci.sdk</groupId><artifactId>oci-java-sdk-objectstorage</artifactId></dependency>", Eco::Java, true);
        assert_eq!(services(&java, "oci"), vec!["Object Storage"]);
        let py = scan_text("oci>=2.100\nrequests\n", Eco::Python, true);
        assert_eq!(providers(&py), vec!["oci"]);
        let py_src = scan_text("import oci\nclient = oci.object_storage.ObjectStorageClient(config)\n", Eco::Python, false);
        assert_eq!(services(&py_src, "oci"), vec!["Object Storage"]);
        let go = scan_text("import \"github.com/oracle/oci-go-sdk/v65/objectstorage\"", Eco::Go, false);
        assert_eq!(services(&go, "oci"), vec!["Object Storage"]);
        assert!(scan_text("import ocimd\n", Eco::Python, false).is_empty());
        assert!(scan_text("an oci registry\n", Eco::Python, true).is_empty());
    }

    #[test]
    fn a_project_shows_the_file_of_each_service() {
        let f = fixture(&[
            ("pom.xml", "<project><dependency><groupId>software.amazon.awssdk</groupId><artifactId>s3</artifactId></dependency><dependency><groupId>software.amazon.awssdk</groupId><artifactId>sqs</artifactId></dependency></project>"),
            ("src/main/java/com/shop/ReceiptStore.java", "import software.amazon.awssdk.services.s3.S3Client;\nclass ReceiptStore {}\n"),
            ("src/main/java/com/shop/RefundEvents.java", "import software.amazon.awssdk.services.sqs.SqsClient;\nclass RefundEvents {}\n"),
            ("node_modules/x/index.js", "require('@aws-sdk/client-sns')"),
            ("src/main/java/com/shop/Other.java", "class Other {}\n"),
        ]);
        let found = detect_clouds(&f.tree);
        assert_eq!(found.len(), 1);
        let aws = &found[0];
        assert_eq!(aws.provider, "aws");
        assert_eq!(
            aws.services,
            vec![
                Evidence { name: "S3".into(), file: "src/main/java/com/shop/ReceiptStore.java".into() },
                Evidence { name: "SQS".into(), file: "src/main/java/com/shop/RefundEvents.java".into() },
            ]
        );
        assert!(aws.sdks.iter().any(|e| e.file == "pom.xml"), "{:?}", aws.sdks);
        assert!(!aws.files.iter().any(|f| f.contains("node_modules")));
        assert!(detect_clouds(&fixture(&[("main.go", "package main\n")]).tree).is_empty());
    }

    #[test]
    fn needs_from_manifests_config_and_compose() {
        let f = fixture(&[
            ("pom.xml", "<project><dependency><groupId>org.postgresql</groupId><artifactId>postgresql</artifactId></dependency></project>"),
            ("src/main/resources/application.yml", "spring:\n  datasource:\n    url: jdbc:postgresql://localhost:5432/orders\n  data:\n    redis:\n      host: localhost\n"),
            (".env.example", "KAFKA_BROKERS=\nREDIS_URL=redis://localhost\n"),
            ("compose.yml", "services:\n  db:\n    image: postgres:16-alpine\n"),
        ]);
        let compose = stack::compose_files(&f.tree);
        let needs = detect_needs(&f.tree, &compose);
        let names: Vec<_> = needs.iter().map(|n| n.name).collect();
        assert_eq!(names, vec!["PostgreSQL", "Redis"]);
        assert_eq!(needs[0].version.as_deref(), Some("16"));
        assert!(needs[0].files.contains(&"pom.xml".to_owned()) && needs[0].files.contains(&"compose.yml".to_owned()));
        assert!(needs[1].files.contains(&".env.example".to_owned()));
    }
}
