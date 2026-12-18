//! `launch.plan` for every stack, `cloud.detect` for every SDK, `cloud.files`, `cloud.status` and
//! `ship.files` (with golden files in tests/golden; `ENIGMA_RUN_BLESS=1` writes them again).

mod common;

use common::{Opts, Rig, docker_row};
use serde_json::{Value, json};
use std::path::PathBuf;

// ---- Golden files ---------------------------------------------------------------------------------------

fn golden(name: &str, got: &str) {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{name}.golden"));
    if std::env::var("ENIGMA_RUN_BLESS").is_ok_and(|v| v == "1") {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, got).unwrap();
        return;
    }
    let want = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("no golden file {}: run the tests with ENIGMA_RUN_BLESS=1", path.display()));
    assert!(want == got, "the golden file {name} differs. Run with ENIGMA_RUN_BLESS=1 to write it again.\n--- want ---\n{want}\n--- got ---\n{got}");
}

/// The files of a result as text: the path, the why, the text, and each line in plain words.
fn render(result: &Value) -> String {
    let mut out = String::new();
    for f in result["files"].as_array().unwrap() {
        out.push_str(&format!("===== {} =====\nwhy: {}\n----- text -----\n{}----- explain -----\n", f["path"].as_str().unwrap(), f["why"].as_str().unwrap(), f["text"].as_str().unwrap()));
        for e in f["explain"].as_array().unwrap() {
            out.push_str(&format!("- {}\n", e.as_str().unwrap()));
        }
        out.push('\n');
    }
    out
}

// ---- Fixtures -------------------------------------------------------------------------------------------

const SPRING_POM: &str = "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent><properties><java.version>21</java.version></properties><dependencies><dependency><groupId>software.amazon.awssdk</groupId><artifactId>s3</artifactId></dependency><dependency><groupId>software.amazon.awssdk</groupId><artifactId>sqs</artifactId></dependency><dependency><artifactId>junit-jupiter</artifactId></dependency></dependencies></project>";

fn java_maven() -> Vec<(&'static str, &'static str)> {
    vec![
        ("pom.xml", SPRING_POM),
        ("mvnw*", "#!/bin/sh\n"),
        ("src/main/java/com/shop/OrdersApplication.java", "@SpringBootApplication\npublic class OrdersApplication {}\n"),
        ("src/main/java/com/shop/ReceiptStore.java", "import software.amazon.awssdk.services.s3.S3Client;\nclass ReceiptStore {}\n"),
        ("src/main/java/com/shop/RefundEvents.java", "import software.amazon.awssdk.services.sqs.SqsClient;\nclass RefundEvents {}\n"),
    ]
}

fn step<'a>(plan: &'a Value, id: &str) -> &'a Value {
    plan["steps"].as_array().unwrap().iter().find(|s| s["id"] == id).unwrap()
}

// ---- launch.plan ----------------------------------------------------------------------------------------

struct Case {
    name: &'static str,
    files: Vec<(&'static str, &'static str)>,
    /// The first fact of Read.
    language: &'static str,
    build: Option<&'static str>,
    test: Option<&'static str>,
    /// The command of "Run locally", when it can run.
    run: Option<&'static str>,
}

#[tokio::test]
async fn the_plan_for_every_stack() {
    let node = |lock: &'static str| vec![("package.json", r#"{"scripts":{"build":"tsc","test":"vitest","dev":"vite"},"devDependencies":{"vitest":"1"}}"#), (lock, "")];
    let cases = vec![
        Case { name: "npm", files: node("package-lock.json"), language: "Node", build: Some("npm run build"), test: Some("npm run test"), run: Some("npm run dev") },
        Case { name: "pnpm", files: node("pnpm-lock.yaml"), language: "Node", build: Some("pnpm run build"), test: Some("pnpm run test"), run: Some("pnpm run dev") },
        Case { name: "yarn", files: node("yarn.lock"), language: "Node", build: Some("yarn run build"), test: Some("yarn run test"), run: Some("yarn run dev") },
        Case { name: "bun", files: node("bun.lockb"), language: "Node", build: Some("bun run build"), test: Some("bun run test"), run: Some("bun run dev") },
        Case {
            name: "python pip",
            files: vec![("requirements.txt", "flask\npytest\n"), ("app.py", "from flask import Flask\n")],
            language: "Python",
            build: Some("python3 -m compileall -q -x '(^|/)(\\.venv|venv|node_modules|\\.git|build|dist)(/|$)' ."),
            test: Some("python3 -m pytest"),
            run: Some("python3 app.py"),
        },
        Case {
            name: "python uv",
            files: vec![("pyproject.toml", "[project]\nname='x'\nrequires-python='>=3.12'\n[build-system]\nrequires=['hatchling']\n"), ("uv.lock", ""), ("tests/test_a.py", ""), ("main.py", "")],
            language: "Python >=3.12",
            build: Some("uv build"),
            test: Some("uv run pytest"),
            run: Some("uv run python main.py"),
        },
        Case {
            name: "python poetry",
            files: vec![("pyproject.toml", "[tool.poetry]\nname='x'\n[tool.pytest.ini_options]\n"), ("poetry.lock", "")],
            language: "Python",
            build: Some("poetry run python -m compileall -q -x '(^|/)(\\.venv|venv|node_modules|\\.git|build|dist)(/|$)' ."),
            test: Some("poetry run pytest"),
            run: None,
        },
        Case { name: "java maven", files: java_maven(), language: "Java 21", build: Some("./mvnw -q -DskipTests package"), test: Some("./mvnw test"), run: None },
        Case {
            name: "java maven without a cloud",
            files: vec![("pom.xml", "<project><parent><artifactId>spring-boot-starter-parent</artifactId></parent></project>"), ("mvnw*", "")],
            language: "Java",
            build: Some("./mvnw -q -DskipTests package"),
            test: Some("./mvnw test"),
            run: Some("./mvnw spring-boot:run"),
        },
        Case {
            name: "java gradle",
            files: vec![("build.gradle", "plugins { id 'java' }\nsourceCompatibility = '17'\n"), ("gradlew*", ""), ("src/main/java/A.java", "")],
            language: "Java 17",
            build: Some("./gradlew assemble"),
            test: Some("./gradlew test"),
            run: None,
        },
        Case {
            name: "kotlin gradle",
            files: vec![("build.gradle.kts", "plugins { kotlin(\"jvm\") version \"2.0.0\"\n id(\"org.springframework.boot\") version \"3.3.0\" }\nkotlin { jvmToolchain(21) }\n"), ("gradlew*", ""), ("src/main/kotlin/App.kt", "fun main() {}\n")],
            language: "Java 21",
            build: Some("./gradlew assemble"),
            test: Some("./gradlew test"),
            run: Some("./gradlew bootRun"),
        },
        Case { name: "go", files: vec![("go.mod", "module x\ngo 1.22\n"), ("main.go", "package main\n")], language: "Go 1.22", build: Some("go build ./..."), test: Some("go test ./..."), run: Some("go run .") },
        Case {
            name: "rust",
            files: vec![("Cargo.toml", "[package]\nname='x'\nedition='2024'\nrust-version='1.85'\n"), ("src/main.rs", "fn main() {}\n")],
            language: "Rust 1.85",
            build: Some("cargo build"),
            test: Some("cargo test"),
            run: Some("cargo run"),
        },
        Case { name: "compose only", files: vec![("compose.yml", "services:\n  web:\n    image: nginx:1\n")], language: "No language that Moss knows", build: None, test: None, run: Some("docker compose -f compose.yml up -d") },
    ];
    for c in cases {
        let rig = Rig::new(Opts { files: &c.files, ..Default::default() });
        let plan = rig.ok("launch.plan", json!({ "repoId": rig.id() })).await;
        let steps = plan["steps"].as_array().unwrap();
        let ids: Vec<_> = steps.iter().map(|s| s["id"].as_str().unwrap()).collect();
        assert_eq!(ids, ["read", "prepare", "build", "test", "run", "ship"], "{}", c.name);
        for s in steps {
            let mut keys: Vec<_> = s.as_object().unwrap().keys().cloned().collect();
            keys.sort();
            assert_eq!(keys, ["command", "cwd", "does", "facts", "id", "name", "needs", "runnable", "taskId", "why"], "{}", c.name);
            assert!(s["does"].as_str().is_some_and(|d| !d.is_empty()) && s["why"].as_str().is_some_and(|d| !d.is_empty()), "{}", c.name);
            for f in s["facts"].as_array().unwrap() {
                assert!(f["text"].is_string() && f["source"].is_string() && ["ok", "warn", "bad", "info"].contains(&f["level"].as_str().unwrap()), "{} {f}", c.name);
            }
        }
        assert_eq!(step(&plan, "read")["facts"][0]["text"], c.language, "{}", c.name);
        assert_eq!(step(&plan, "build")["command"], json!(c.build), "{}", c.name);
        assert_eq!(step(&plan, "build")["runnable"], c.build.is_some(), "{}", c.name);
        assert_eq!(step(&plan, "test")["command"], json!(c.test), "{}", c.name);
        assert_eq!(step(&plan, "run")["command"], json!(c.run), "{}", c.name);
        assert_eq!(step(&plan, "run")["runnable"], c.run.is_some(), "{}", c.name);
        // Every step that can run has the id of a task that `run.tasks` lists, with the same command.
        let tasks = rig.ok("run.tasks", json!({ "repoId": rig.id() })).await;
        for s in steps.iter().filter(|s| s["taskId"].is_string()) {
            let t = tasks["tasks"].as_array().unwrap().iter().find(|t| t["id"] == s["taskId"]).unwrap_or_else(|| panic!("{}: no task {}", c.name, s["taskId"]));
            assert_eq!((&t["command"], &t["cwd"]), (&s["command"], &s["cwd"]), "{} {}", c.name, s["id"]);
        }
    }
}

#[tokio::test]
async fn the_plan_of_the_board_repo() {
    let mut files = java_maven();
    files.push(("src/main/resources/application.yml", "spring:\n  datasource:\n    url: jdbc:postgresql://localhost:5432/orders\n"));
    files.push((".env.example", "DB_PASSWORD=\nAWS_REGION=\nRECEIPTS_BUCKET=\n"));
    let rig = Rig::new(Opts { files: &files, ..Default::default() });
    let plan = rig.ok("launch.plan", json!({ "repoId": rig.id() })).await;
    let texts = |id: &str| -> Vec<String> { step(&plan, id)["facts"].as_array().unwrap().iter().map(|f| f["text"].as_str().unwrap().to_owned()).collect() };
    let read = texts("read");
    for want in ["Java 21", "Builds with the Maven wrapper", "Spring Boot", "Starts at OrdersApplication", "Talks to PostgreSQL, AWS S3 and AWS SQS"] {
        assert!(read.contains(&want.to_owned()), "{want} not in {read:?}");
    }
    let prepare = texts("prepare");
    assert!(prepare.contains(&"3 settings have no value yet: DB_PASSWORD, AWS_REGION, RECEIPTS_BUCKET".to_owned()), "{prepare:?}");
    assert!(prepare.contains(&"Docker 29.0.1 runs".to_owned()));
    assert_eq!(step(&plan, "build")["needs"], json!(["shell"]));
    assert_eq!(step(&plan, "run")["runnable"], false);
    assert_eq!(step(&plan, "run")["facts"][0]["text"], "No way to start it here yet");
    assert_eq!(step(&plan, "ship")["command"], "sh scripts/deploy.sh --target local");
    assert_eq!(step(&plan, "ship")["runnable"], false);
    // Moss writes the launch files: the steps can run.
    rig.put("scripts/run-local.sh", "echo");
    rig.put("scripts/deploy.sh", "echo");
    let plan = rig.ok("launch.plan", json!({ "repoId": rig.id() })).await;
    assert_eq!((step(&plan, "run")["runnable"].clone(), step(&plan, "run")["command"].clone()), (json!(true), json!("sh scripts/run-local.sh")));
    assert_eq!((step(&plan, "ship")["runnable"].clone(), step(&plan, "ship")["taskId"].clone()), (json!(true), json!("launch::deploy")));
}

#[tokio::test]
async fn the_plan_reads_the_tools_of_this_mac() {
    let rig = Rig::new(Opts { files: &[("package.json", "{}"), (".nvmrc", "20\n")], tools: &[("node", "echo v22.3.0")], ..Default::default() });
    let plan = rig.ok("launch.plan", json!({ "repoId": rig.id() })).await;
    let node = step(&plan, "prepare")["facts"].as_array().unwrap().iter().find(|f| f["text"].as_str().unwrap().starts_with("Node")).unwrap().clone();
    assert_eq!((node["text"].clone(), node["level"].clone()), (json!("Node 22.3.0 found, the repo pins 20"), json!("warn")));
    // No Docker: the plan says so.
    let rig = Rig::new(Opts { files: &[("compose.yml", "services: {}\n")], docker: false, ..Default::default() });
    let plan = rig.ok("launch.plan", json!({ "repoId": rig.id() })).await;
    assert!(step(&plan, "prepare")["facts"].as_array().unwrap().iter().any(|f| f["text"] == "Docker and Podman are not installed" && f["level"] == "warn"));
    assert_eq!(step(&plan, "run")["runnable"], false, "no engine: no compose task");
}

#[tokio::test]
async fn the_plan_refuses_bad_arguments_and_needs_no_consent() {
    let rig = Rig::new(Opts { shell: false, files: &[("go.mod", "module x\ngo 1.22\n")], ..Default::default() });
    let plan = rig.ok("launch.plan", json!({ "repoId": rig.id() })).await;
    assert_eq!(step(&plan, "build")["facts"][0]["source"], "not allowed yet", "the plan says that terminals are not allowed yet");
    assert_eq!(rig.err("launch.plan", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("launch.plan", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("launch.plan", json!({ "repoId": rig.id(), "x": 1 })).await.code, "E_INVALID");
}

// ---- cloud.detect ---------------------------------------------------------------------------------------

struct Sdk {
    name: &'static str,
    files: Vec<(&'static str, &'static str)>,
    provider: &'static str,
    services: Vec<&'static str>,
}

fn sdk_cases() -> Vec<Sdk> {
    vec![
        Sdk { name: "aws java v2", files: java_maven(), provider: "aws", services: vec!["S3", "SQS"] },
        Sdk {
            name: "aws java v1",
            files: vec![("pom.xml", "<dependency><artifactId>aws-java-sdk-s3</artifactId></dependency>"), ("src/A.java", "import com.amazonaws.services.s3.AmazonS3;\nimport com.amazonaws.services.sns.AmazonSNS;\n")],
            provider: "aws",
            services: vec!["S3", "SNS"],
        },
        Sdk {
            name: "aws gradle",
            files: vec![("build.gradle.kts", "dependencies { implementation(\"software.amazon.awssdk:dynamodb:2.25.0\")\n implementation(\"io.awspring.cloud:spring-cloud-aws-starter-sqs:3.1.0\") }")],
            provider: "aws",
            services: vec!["DynamoDB", "SQS"],
        },
        Sdk {
            name: "aws node v3",
            files: vec![("package.json", r#"{"dependencies":{"@aws-sdk/client-s3":"^3","@aws-sdk/client-sqs":"^3"}}"#), ("src/store.ts", "import { S3Client } from '@aws-sdk/client-s3';\n")],
            provider: "aws",
            services: vec!["S3", "SQS"],
        },
        Sdk {
            name: "aws node v2",
            files: vec![("package.json", r#"{"dependencies":{"aws-sdk":"^2"}}"#), ("index.js", "const AWS = require('aws-sdk');\nconst s3 = new AWS.S3();\nconst db = new AWS.DynamoDB.DocumentClient();\n")],
            provider: "aws",
            services: vec!["S3"],
        },
        Sdk {
            name: "aws python",
            files: vec![("requirements.txt", "boto3==1.34\n"), ("app.py", "import boto3\ns3 = boto3.client('s3')\nq = boto3.client(\"sqs\")\n")],
            provider: "aws",
            services: vec!["S3", "SQS"],
        },
        Sdk {
            name: "aws go",
            files: vec![("go.mod", "require github.com/aws/aws-sdk-go-v2 v1.30.0\n"), ("main.go", "import (\n\t\"github.com/aws/aws-sdk-go-v2/service/s3\"\n\t\"github.com/aws/aws-sdk-go-v2/service/sqs\"\n)\n")],
            provider: "aws",
            services: vec!["S3", "SQS"],
        },
        Sdk {
            name: "azure node",
            files: vec![("package.json", r#"{"dependencies":{"@azure/storage-blob":"^12","@azure/service-bus":"^7"}}"#), ("a.js", "require('@azure/storage-blob')")],
            provider: "azure",
            services: vec!["Blob Storage", "Service Bus"],
        },
        Sdk {
            name: "azure java",
            files: vec![("pom.xml", "<groupId>com.azure</groupId>"), ("src/A.java", "import com.azure.storage.blob.BlobClient;\nimport com.azure.cosmos.CosmosClient;\n")],
            provider: "azure",
            services: vec!["Blob Storage", "Cosmos DB"],
        },
        Sdk {
            name: "azure python",
            files: vec![("requirements.txt", "azure-storage-blob\nazure-identity\n"), ("a.py", "from azure.storage.blob import BlobServiceClient\n")],
            provider: "azure",
            services: vec!["Blob Storage"],
        },
        Sdk {
            name: "azure go",
            files: vec![("go.mod", "require github.com/Azure/azure-sdk-for-go/sdk/storage/azblob v1.0.0\n")],
            provider: "azure",
            services: vec!["Blob Storage"],
        },
        Sdk {
            name: "gcp node",
            files: vec![("package.json", r#"{"dependencies":{"@google-cloud/storage":"^7","@google-cloud/pubsub":"^4"}}"#), ("a.js", "require('@google-cloud/pubsub')")],
            provider: "gcp",
            services: vec!["Cloud Storage", "Pub/Sub"],
        },
        Sdk {
            name: "gcp java",
            files: vec![("pom.xml", "<groupId>com.google.cloud</groupId>"), ("src/A.java", "import com.google.cloud.pubsub.v1.Publisher;\nimport com.google.cloud.firestore.Firestore;\n")],
            provider: "gcp",
            services: vec!["Firestore", "Pub/Sub"],
        },
        Sdk {
            name: "gcp python",
            files: vec![("requirements.txt", "google-cloud-storage\n"), ("a.py", "from google.cloud import storage, pubsub_v1\n")],
            provider: "gcp",
            services: vec!["Cloud Storage", "Pub/Sub"],
        },
        Sdk {
            name: "gcp go",
            files: vec![("go.mod", "require cloud.google.com/go/storage v1.40.0\n"), ("main.go", "import \"cloud.google.com/go/pubsub\"\n")],
            provider: "gcp",
            services: vec!["Cloud Storage", "Pub/Sub"],
        },
        Sdk {
            name: "oci node",
            files: vec![("package.json", r#"{"dependencies":{"oci-objectstorage":"^2","oci-common":"^2"}}"#)],
            provider: "oci",
            services: vec!["Object Storage"],
        },
        Sdk {
            name: "oci java",
            files: vec![("pom.xml", "<groupId>com.oracle.oci.sdk</groupId><artifactId>oci-java-sdk-objectstorage</artifactId>"), ("src/A.java", "import com.oracle.bmc.objectstorage.ObjectStorageClient;\n")],
            provider: "oci",
            services: vec!["Object Storage"],
        },
        Sdk {
            name: "oci python",
            files: vec![("requirements.txt", "oci>=2.100\n"), ("a.py", "import oci\nclient = oci.object_storage.ObjectStorageClient(config)\n")],
            provider: "oci",
            services: vec!["Object Storage"],
        },
        Sdk { name: "oci go", files: vec![("go.mod", "require github.com/oracle/oci-go-sdk/v65 v65.1.0\n"), ("main.go", "import \"github.com/oracle/oci-go-sdk/v65/objectstorage\"\n")], provider: "oci", services: vec!["Object Storage"] },
    ]
}

#[tokio::test]
async fn cloud_detect_for_every_sdk() {
    for c in sdk_cases() {
        let rig = Rig::new(Opts { files: &c.files, ..Default::default() });
        let v = rig.ok("cloud.detect", json!({ "repoId": rig.id() })).await;
        let providers = v["providers"].as_array().unwrap();
        assert_eq!(providers.len(), 1, "{}: {v}", c.name);
        let p = &providers[0];
        assert_eq!(p["provider"], c.provider, "{}", c.name);
        let services: Vec<&str> = p["services"].as_array().unwrap().iter().map(|s| s["name"].as_str().unwrap()).collect();
        assert_eq!(services, c.services, "{}: {v}", c.name);
        for s in p["services"].as_array().unwrap() {
            let file = s["file"].as_str().unwrap();
            assert!(rig.root.join(file).is_file(), "{}: the file {file} is in the project", c.name);
        }
        assert!(!p["files"].as_array().unwrap().is_empty() && p["emulator"]["port"].is_number(), "{}", c.name);
        assert_eq!(p["emulator"]["provider"], c.provider);
    }
}

#[tokio::test]
async fn cloud_detect_shows_the_file_of_each_service_and_skips_tool_folders() {
    let mut files = java_maven();
    files.push(("node_modules/x/index.js", "require('@aws-sdk/client-sns')"));
    files.push(("target/classes/B.java", "import com.google.cloud.pubsub.v1.Publisher;\n"));
    files.push((".gitignore", "generated/\n"));
    files.push(("generated/C.java", "import com.azure.storage.blob.BlobClient;\n"));
    let rig = Rig::new(Opts { files: &files, ..Default::default() });
    let v = rig.ok("cloud.detect", json!({ "repoId": rig.id() })).await;
    assert_eq!(v["providers"].as_array().unwrap().len(), 1, "{v}");
    let aws = &v["providers"][0];
    assert_eq!(aws["services"][0], json!({ "name": "S3", "file": "src/main/java/com/shop/ReceiptStore.java" }));
    assert_eq!(aws["services"][1], json!({ "name": "SQS", "file": "src/main/java/com/shop/RefundEvents.java" }));
    assert!(aws["sdks"].as_array().unwrap().iter().any(|s| s["file"] == "pom.xml"));
    // Two clouds in one project.
    let rig = Rig::with_files(&[("requirements.txt", "boto3\ngoogle-cloud-storage\n"), ("a.py", "import boto3\nboto3.client('s3')\nfrom google.cloud import storage\n")]);
    let v = rig.ok("cloud.detect", json!({ "repoId": rig.id() })).await;
    let names: Vec<&str> = v["providers"].as_array().unwrap().iter().map(|p| p["provider"].as_str().unwrap()).collect();
    assert_eq!(names, ["aws", "gcp"]);
    // No cloud.
    let rig = Rig::with_files(&[("README.md", "boto3 and aws are words here")]);
    assert_eq!(rig.ok("cloud.detect", json!({ "repoId": rig.id() })).await, json!({ "providers": [], "resources": [] }));
    assert_eq!(rig.err("cloud.detect", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("cloud.detect", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
}

// ---- cloud.files ----------------------------------------------------------------------------------------

fn tree_of(root: &std::path::Path) -> Vec<String> {
    fn walk(dir: &std::path::Path, root: &std::path::Path, out: &mut Vec<String>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir).unwrap().map(|e| e.unwrap().path()).collect();
        entries.sort();
        for p in entries {
            out.push(p.strip_prefix(root).unwrap().to_string_lossy().into_owned());
            if p.is_dir() {
                walk(&p, root, out);
            }
        }
    }
    let mut out = Vec::new();
    walk(root, root, &mut out);
    out
}

#[tokio::test]
async fn cloud_files_golden() {
    // The Java service of the board, with the local AWS cloud.
    let rig = Rig::new(Opts { files: &java_maven(), docker: false, ..Default::default() });
    let before = tree_of(&rig.root);
    let v = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await;
    golden("cloud-aws-java", &render(&v));
    assert_eq!(tree_of(&rig.root), before, "cloud.files writes nothing");
    assert_eq!(v["heavy"], false);
    assert_eq!(v["gitignore"]["needed"], true);
    assert_eq!(v["files"][0]["exists"], false);

    // Every cloud, with the Docker socket, in any order.
    let rig = Rig::new(Opts { files: &[("package.json", r#"{"scripts":{"dev":"vite"}}"#)], docker: false, ..Default::default() });
    let v = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["oci", "gcp", "azure", "aws"], "heavy": true })).await;
    golden("cloud-all-heavy-node", &render(&v));
    assert_eq!(v["providers"].as_array().unwrap().iter().map(|p| p["provider"].as_str().unwrap()).collect::<Vec<_>>(), ["aws", "azure", "gcp", "oci"]);

    // Azure for a Python app in a folder; a project with nothing that Moss can start.
    let rig = Rig::new(Opts { files: &[("api/requirements.txt", "fastapi\nuvicorn\n"), ("api/main.py", "app = FastAPI()\n")], docker: false, ..Default::default() });
    let v = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["azure"] })).await;
    golden("cloud-azure-python-folder", &render(&v));
    let rig = Rig::new(Opts { files: &[("README.md", "")], docker: false, ..Default::default() });
    let v = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["gcp"] })).await;
    golden("cloud-gcp-no-run", &render(&v));
}

#[tokio::test]
async fn the_resources_from_detect_to_files_to_make() {
    let rig = Rig::with_files(&[
        ("pom.xml", SPRING_POM),
        ("src/main/java/com/shop/Store.java", "import software.amazon.awssdk.services.s3.S3Client;\nclass Store {\n  void put() { PutObjectRequest.builder().bucket(\"receipts\").key(\"k\"); }\n}\n"),
        ("src/main/java/com/shop/Events.java", "import software.amazon.awssdk.services.sqs.SqsClient;\nclass Events {\n  String url = System.getenv(\"REFUNDS_QUEUE_URL\");\n}\n"),
        ("infra/main.tf", "resource \"aws_dynamodb_table\" \"orders\" {\n  name     = \"orders\"\n  hash_key = \"orderId\"\n  attribute {\n    name = \"orderId\"\n    type = \"S\"\n  }\n}\nresource \"google_storage_bucket\" \"media\" {\n  name = \"media-files\"\n}\n"),
    ]);
    let v = rig.ok("cloud.detect", json!({ "repoId": rig.id() })).await;
    let rows: Vec<(String, String, String, String)> = v["resources"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| (r["provider"].as_str().unwrap().to_owned(), r["service"].as_str().unwrap().to_owned(), r["name"].as_str().unwrap_or("-").to_owned(), r["sure"].as_str().unwrap().to_owned()))
        .collect();
    let row = |p: &str, s: &str, n: &str, c: &str| (p.to_owned(), s.to_owned(), n.to_owned(), c.to_owned());
    assert_eq!(
        rows,
        [row("aws", "S3", "receipts", "sure"), row("aws", "SQS", "refunds", "guess"), row("aws", "DynamoDB", "orders", "sure"), row("gcp", "Cloud Storage", "media-files", "sure")],
        "{v}"
    );
    let table = &v["resources"][2];
    assert_eq!((table["file"].as_str(), table["line"].as_u64(), table["hash"]["name"].as_str(), table["make"].as_bool()), (Some("infra/main.tf"), Some(1), Some("orderId"), Some(true)));
    // Google Cloud shows in Terraform only: it is a cloud of the project too.
    let providers: Vec<&str> = v["providers"].as_array().unwrap().iter().map(|p| p["provider"].as_str().unwrap()).collect();
    assert_eq!(providers, ["aws", "gcp"]);

    let files = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await;
    let text = |path: &str| files["files"].as_array().unwrap().iter().find(|f| f["path"] == path).map(|f| f["text"].as_str().unwrap().to_owned());
    let init = text("scripts/local-cloud-init.sh").unwrap();
    assert!(init.contains("create 'S3 bucket receipts' PUT \"$aws/receipts\""), "{init}");
    assert!(init.contains("create 'DynamoDB table orders' POST") && init.contains("\"AttributeName\":\"orderId\""));
    assert!(!init.contains("media-files"), "only the clouds asked for");
    assert!(text(".env.local").unwrap().ends_with("REFUNDS_QUEUE_URL=http://localhost:4566/000000000000/refunds\n"));

    assert_eq!(rig.err("cloud.make", json!({ "repoId": rig.id(), "provider": "nope" })).await.code, "E_INVALID");
    assert_eq!(rig.err("cloud.make", json!({ "repoId": rig.id(), "provider": "aws", "names": ["x"] })).await.code, "E_INVALID");
    // A cloud with nothing to make answers at once, with no request.
    let none = rig.ok("cloud.make", json!({ "repoId": rig.id(), "provider": "oci" })).await;
    assert_eq!((none["made"].as_u64(), none["results"].as_array().map(Vec::len)), (Some(0), Some(0)));
    // A local cloud that does not run: Moss says so.
    if std::net::TcpStream::connect("127.0.0.1:4566").is_err() {
        assert_eq!(rig.err("cloud.make", json!({ "repoId": rig.id(), "provider": "aws" })).await.code, "E_UNAVAILABLE");
    }
}

#[tokio::test]
async fn cloud_files_know_what_is_there_and_what_git_ignores() {
    let rig = Rig::with_files(&[("compose.local.yml", "services: {}\n"), (".gitignore", "node_modules\n.env*\n")]);
    let v = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await;
    let exists: Vec<(&str, bool)> = v["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap(), f["exists"].as_bool().unwrap())).collect();
    assert_eq!(exists, [("compose.local.yml", true), (".env.local", false), ("scripts/run-local.sh", false)]);
    assert_eq!(v["gitignore"]["needed"], false, ".env* covers .env.local");
    assert_eq!(std::fs::read_to_string(rig.root.join("compose.local.yml")).unwrap(), "services: {}\n", "an existing file is left as it is");
    let rig = Rig::with_files(&[(".gitignore", ".env.local\n")]);
    assert_eq!(rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await["gitignore"]["needed"], false);
    let rig = Rig::with_files(&[(".gitignore", "target\n")]);
    assert_eq!(rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await["gitignore"]["needed"], true);
}

#[tokio::test]
async fn cloud_files_refuse_bad_arguments() {
    let rig = Rig::with_files(&[]);
    let call = |args: Value| rig.call("cloud.files", args);
    assert_eq!(call(json!({ "repoId": rig.id(), "providers": [] })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(json!({ "repoId": rig.id(), "providers": ["ibm"] })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(json!({ "repoId": rig.id(), "providers": ["aws", "aws", "azure", "gcp", "oci"] })).await.unwrap_err().code, "E_INVALID", "five names");
    assert_eq!(call(json!({ "repoId": rig.id(), "providers": "aws" })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(json!({ "repoId": rig.id() })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(json!({ "repoId": rig.id(), "providers": ["aws"], "write": true })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(json!({ "repoId": "bad", "providers": ["aws"] })).await.unwrap_err().code, "E_INVALID");
    assert_eq!(call(json!({ "repoId": "r_zzzzzzzzzz", "providers": ["aws"] })).await.unwrap_err().code, "E_NOT_FOUND");
    // A name twice counts once.
    let v = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws", "aws"] })).await;
    assert_eq!(v["providers"].as_array().unwrap().len(), 1);
    // It needs no consent: it only makes text.
    let rig = Rig::new(Opts { shell: false, ..Default::default() });
    rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws"] })).await;
}

// ---- cloud.status ---------------------------------------------------------------------------------------

#[tokio::test]
async fn cloud_status_from_the_containers_of_the_repo() {
    let rig = Rig::with_files(&[]);
    let (_, other_root) = rig.add_repo("shop", &[]);
    rig.set_ps(&[
        docker_row("aaa111", "orders-aws-1", "floci/floci:2.7.0", "running", Some(&rig.root), "aws"),
        docker_row("bbb222", "orders-azure-1", "floci/floci-az:0.20.0", "exited", Some(&rig.root), "azure"),
        // An emulator that another project started is not the one of this project.
        docker_row("ccc333", "shop-gcp-1", "floci/floci-gcp:0.16.0", "running", Some(&other_root), "gcp"),
        docker_row("ddd444", "orders-db-1", "postgres:16", "running", Some(&rig.root), "db"),
    ]);
    let v = rig.ok("cloud.status", json!({ "repoId": rig.id() })).await;
    assert_eq!(v["engine"]["version"], "29.0.1");
    let p = v["providers"].as_array().unwrap();
    assert_eq!(p.iter().map(|p| p["provider"].as_str().unwrap()).collect::<Vec<_>>(), ["aws", "azure", "gcp", "oci"]);
    assert_eq!((p[0]["running"].clone(), p[0]["state"].clone(), p[0]["container"]["name"].clone()), (json!(true), json!("running"), json!("orders-aws-1")));
    assert_eq!(p[0]["console"], "http://localhost:4566/_floci/ui");
    assert_eq!(p[0]["health"], "http://localhost:4566/_floci/health");
    assert_eq!((p[0]["image"].clone(), p[0]["port"].clone(), p[0]["name"].clone()), (json!("floci/floci:2.7.0"), json!(4566), json!("Local AWS")));
    assert_eq!((p[1]["running"].clone(), p[1]["state"].clone()), (json!(false), json!("exited")));
    assert_eq!(p[1]["console"], "http://localhost:4577/_floci/ui");
    assert_eq!((p[2]["running"].clone(), p[2]["container"].clone()), (json!(false), Value::Null));
    assert_eq!(p[2]["console"], "http://localhost:4588/_floci/ui");
    assert_eq!((p[2]["hasConsole"].clone(), p[3]["hasConsole"].clone(), p[0]["hasConsole"].clone()), (json!(false), json!(false), json!(true)));
    assert_eq!(p[3]["console"], "http://localhost:4599/_floci/ui");
    // The engine does not run, or is not there: nothing runs, and the addresses are still known.
    rig.engine_down(true);
    let v = rig.ok("cloud.status", json!({ "repoId": rig.id() })).await;
    assert!(v["providers"].as_array().unwrap().iter().all(|p| p["running"] == false));
    assert_eq!(v["engine"]["message"], "Docker does not run. Start it, then look again.");
    let rig = Rig::new(Opts { docker: false, ..Default::default() });
    let v = rig.ok("cloud.status", json!({ "repoId": rig.id() })).await;
    assert_eq!(v["engine"]["kind"], Value::Null);
    assert_eq!(v["providers"].as_array().unwrap().len(), 4);
    assert_eq!(rig.err("cloud.status", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("cloud.status", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
}

// ---- ship.files -----------------------------------------------------------------------------------------

#[tokio::test]
async fn ship_files_golden() {
    let mut java = java_maven();
    java.push(("compose.local.yml", "services:\n  aws:\n    image: floci/floci:2.7.0\n"));
    let cases: Vec<(&str, Vec<(&str, &str)>)> = vec![
        ("ship-java-maven", java),
        ("ship-gradle-wrapper", vec![("build.gradle", "plugins { id 'java' }\nsourceCompatibility = '17'\n"), ("gradlew*", ""), ("src/main/java/A.java", "")]),
        ("ship-node-pnpm", vec![("package.json", r#"{"scripts":{"build":"tsc","start":"node dist/index.js"}}"#), ("pnpm-lock.yaml", ""), (".nvmrc", "20\n")]),
        ("ship-python-fastapi", vec![("requirements.txt", "fastapi\nuvicorn\n"), ("main.py", "app = FastAPI()\n"), ("a.py", "import boto3\nboto3.client('s3')\n")]),
        ("ship-go", vec![("go.mod", "module x\ngo 1.22\n"), ("cmd/api/main.go", "package main\n")]),
        ("ship-rust", vec![("Cargo.toml", "[package]\nname='orders-tool'\nedition='2024'\n"), ("src/main.rs", "fn main() {}\n")]),
        ("ship-no-stack", vec![("README.md", "hello")]),
        ("ship-dockerfile-exists", vec![("go.mod", "module x\ngo 1.22\n"), ("Dockerfile", "FROM scratch\n"), (".dockerignore", ".git\n")]),
    ];
    for (name, files) in cases {
        let rig = Rig::new(Opts { files: &files, docker: false, ..Default::default() });
        let before = tree_of(&rig.root);
        let v = rig.ok("ship.files", json!({ "repoId": rig.id() })).await;
        golden(name, &render(&v));
        assert_eq!(tree_of(&rig.root), before, "{name}: ship.files writes nothing");
        assert_eq!(v["app"], "orders-service");
    }
}

#[tokio::test]
async fn ship_files_know_what_is_there() {
    let rig = Rig::with_files(&[("go.mod", "module x\ngo 1.22\n"), ("scripts/deploy.sh", "echo old\n")]);
    let v = rig.ok("ship.files", json!({ "repoId": rig.id() })).await;
    let files: Vec<(&str, bool)> = v["files"].as_array().unwrap().iter().map(|f| (f["path"].as_str().unwrap(), f["exists"].as_bool().unwrap())).collect();
    assert_eq!(files, [("scripts/deploy.sh", true), ("Dockerfile", false), (".dockerignore", false)]);
    assert_eq!(std::fs::read_to_string(rig.root.join("scripts/deploy.sh")).unwrap(), "echo old\n");
    assert_eq!(v["port"], 8080);
    assert_eq!(rig.err("ship.files", json!({ "repoId": "bad" })).await.code, "E_INVALID");
    assert_eq!(rig.err("ship.files", json!({ "repoId": "r_zzzzzzzzzz" })).await.code, "E_NOT_FOUND");
    assert_eq!(rig.err("ship.files", json!({ "repoId": rig.id(), "real": true })).await.code, "E_INVALID");
}

// ---- The scripts that Moss proposes run -----------------------------------------------------------------

/// The proposed scripts are real shell scripts: `sh -n` reads them, and the deploy script prints
/// the lines of a real cloud and runs none of them.
#[tokio::test]
async fn the_proposed_scripts_are_valid_shell() {
    let rig = Rig::with_files(&[
        ("go.mod", "module x\ngo 1.22\n"),
        ("main.go", "package main\n"),
        ("compose.local.yml", "services: {}\n"),
        ("infra/main.tf", "resource \"aws_s3_bucket\" \"a\" {\n  bucket = \"files\"\n}\nresource \"azurerm_storage_queue\" \"q\" {\n  name = \"jobs\"\n}\nresource \"google_pubsub_topic\" \"t\" {\n  name = \"events\"\n}\n"),
    ]);
    let cloud = rig.ok("cloud.files", json!({ "repoId": rig.id(), "providers": ["aws", "azure", "gcp", "oci"], "heavy": true })).await;
    assert!(cloud["files"].as_array().unwrap().iter().any(|f| f["path"] == "scripts/local-cloud-init.sh"));
    let ship = rig.ok("ship.files", json!({ "repoId": rig.id() })).await;
    let scripts = rig.dir.path().join("scripts");
    std::fs::create_dir_all(&scripts).unwrap();
    for f in cloud["files"].as_array().unwrap().iter().chain(ship["files"].as_array().unwrap()) {
        let path = f["path"].as_str().unwrap();
        if path.ends_with(".sh") {
            let file = scripts.join(path.rsplit('/').next().unwrap());
            std::fs::write(&file, f["text"].as_str().unwrap()).unwrap();
            let out = std::process::Command::new("/bin/sh").arg("-n").arg(&file).output().unwrap();
            assert!(out.status.success(), "{path}: {}", String::from_utf8_lossy(&out.stderr));
        }
    }
    // A real target only prints: the CLI of the cloud is a program that fails the test when it runs.
    let deploy = scripts.join("deploy.sh");
    let trap = rig.dir.path().join("trap");
    std::fs::create_dir(&trap).unwrap();
    for cli in ["docker", "aws", "az", "gcloud", "oci", "podman"] {
        common::write_exec(&trap.join(cli), &format!("#!/bin/sh\necho {cli} was run >> \"{}/ran\"\nexit 9\n", trap.display()));
    }
    let project = rig.dir.path().join("project");
    std::fs::create_dir_all(project.join("scripts")).unwrap();
    std::fs::copy(&deploy, project.join("scripts/deploy.sh")).unwrap();
    for target in ["aws", "azure", "gcp", "oci"] {
        let out = std::process::Command::new("/bin/sh")
            .arg("scripts/deploy.sh")
            .args(["--target", target])
            .current_dir(&project)
            .env_clear()
            .env("PATH", format!("{}:/usr/bin:/bin", trap.display()))
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).into_owned();
        assert!(out.status.success(), "{target}: {}", String::from_utf8_lossy(&out.stderr));
        assert!(text.contains("Moss does not run these lines") && text.contains("docker build"), "{target}: {text}");
        assert!(!trap.join("ran").exists(), "{target} ran a program of a cloud");
    }
    for bad in [vec![], vec!["--target", "mars"], vec!["--wat"], vec!["--target"]] {
        let out = std::process::Command::new("/bin/sh").arg("scripts/deploy.sh").args(&bad).current_dir(&project).env_clear().env("PATH", format!("{}:/usr/bin:/bin", trap.display())).output().unwrap();
        assert_eq!(out.status.code(), Some(2), "{bad:?}");
    }
    assert!(!trap.join("ran").exists());
}
