//! The read of the project-level parts, on the sample projects of Rumi and on small projects: the parts,
//! their ports and env, the pools, the data stores and their tables, and the limits of the read. The
//! language readers (costs and risks) have their own tests; here only the fields of this part count.

use super::*;
use crate::gauge::types::{DataStore, Engine, Part, PartKind, Pool, PoolKind, PoolUnit, Source as Origin};
use std::path::Path;

fn read_repo(name: &str) -> Vec<CodeFile> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<CodeFile>) {
        let mut entries: Vec<_> = std::fs::read_dir(dir).map(|d| d.flatten().collect()).unwrap_or_default();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let path = e.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else if let (Ok(text), Ok(rel)) = (std::fs::read_to_string(&path), path.strip_prefix(root)) {
                out.push(CodeFile { path: rel.to_string_lossy().replace('\\', "/"), text });
            }
        }
    }
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/gauge/code/fixtures").join(name);
    let mut out = Vec::new();
    walk(&root, &root, &mut out);
    out
}

/// Small files from a list of paths and lines.
fn repo(list: &[(&str, &[&str])]) -> Vec<CodeFile> {
    list.iter().map(|(p, lines)| CodeFile { path: (*p).to_owned(), text: format!("{}\n", lines.join("\n")) }).collect()
}

fn analyze(files: &[CodeFile]) -> GaugeCode {
    analyze_code(files, &AnalyzeOptions::default())
}

type PoolRow = (PoolKind, String, Option<u32>, Option<u32>, Option<String>, u32);

fn pool_rows(code: &GaugeCode) -> Vec<PoolRow> {
    code.pools.iter().map(|p| (p.kind, p.name.clone(), p.size, p.default_size.flatten(), p.file.clone(), p.line)).collect()
}

fn pr(kind: PoolKind, name: &str, size: Option<u32>, default: Option<u32>, file: Option<&str>, line: u32) -> PoolRow {
    (kind, name.to_owned(), size, default, file.map(str::to_owned), line)
}

fn strings(v: &[&str]) -> Vec<String> {
    v.iter().map(|s| (*s).to_owned()).collect()
}

fn table_rows(store: &DataStore) -> Vec<(String, usize, f64, u32)> {
    store.tables.iter().map(|t| (t.name.clone(), t.columns.len(), t.row_bytes, t.line)).collect()
}

fn part<'a>(code: &'a GaugeCode, id: &str) -> &'a Part {
    code.parts.iter().find(|p| p.id == id).unwrap_or_else(|| panic!("no part {id}: {:?}", code.parts.iter().map(|p| &p.id).collect::<Vec<_>>()))
}

// ---------------------------------------------------------------------------
// The shop sample: a Node API, a worker and a web app, with Python files
// ---------------------------------------------------------------------------

#[test]
fn shop_files_and_languages() {
    let code = analyze(&read_repo("shop"));
    assert_eq!(code.files, 22);
    assert_eq!(code.skipped, 0);
    assert_eq!(code.languages, [CodeLanguage::Ts, CodeLanguage::Python]);
}

#[test]
fn shop_pools() {
    let code = analyze(&read_repo("shop"));
    assert_eq!(
        code.pools,
        vec![
            Pool { kind: PoolKind::EventLoop, name: "event loop".into(), size: Some(1), default_size: Some(Some(1)), unit: PoolUnit::Threads, file: None, line: 0, source: Origin::Code },
            Pool { kind: PoolKind::Libuv, name: "libuv pool".into(), size: None, default_size: Some(Some(4)), unit: PoolUnit::Threads, file: None, line: 0, source: Origin::Assumed },
            Pool { kind: PoolKind::DbPool, name: "pg pool".into(), size: Some(20), default_size: Some(Some(10)), unit: PoolUnit::Connections, file: Some("db/orders-repo.ts".into()), line: 5, source: Origin::Code },
            Pool { kind: PoolKind::ThreadPool, name: "ThreadPoolExecutor".into(), size: Some(8), default_size: Some(None), unit: PoolUnit::Threads, file: Some("ledger.py".into()), line: 12, source: Origin::Code },
        ]
    );
    // The JSON that the screens read: a known default that is null stays null.
    let json = serde_json::to_value(&code.pools[3]).unwrap_or_default();
    assert_eq!(json["defaultSize"], serde_json::Value::Null);
    assert_eq!(json["source"], "code");
}

#[test]
fn shop_data_stores() {
    let code = analyze(&read_repo("shop"));
    assert_eq!(code.data.len(), 2);
    let (pg, redis) = (&code.data[0], &code.data[1]);
    assert_eq!((pg.engine, pg.client.as_str(), pg.pool), (Engine::Postgres, "pg 8.11", Some(20)));
    assert_eq!(pg.purpose, "the tables customers, orders and payments");
    assert_eq!((pg.file.as_str(), pg.line), ("db/orders-repo.ts", 5));
    assert_eq!(
        table_rows(pg),
        [("customers".to_owned(), 7, 248.0, 2), ("orders".to_owned(), 5, 80.0, 12), ("payments".to_owned(), 6, 120.0, 20)]
    );
    let cols: Vec<(&str, &str, f64)> = pg.tables[1].columns.iter().map(|c| (c.name.as_str(), c.ty.as_str(), c.bytes)).collect();
    assert_eq!(
        cols,
        [("id", "UUID", 16.0), ("customer_id", "UUID", 16.0), ("status", "VARCHAR(20)", 12.0), ("total_cents", "INTEGER", 4.0), ("created_at", "TIMESTAMPTZ", 8.0)]
    );
    assert_eq!(
        *redis,
        DataStore { engine: Engine::Redis, client: "ioredis 5".into(), pool: None, purpose: "a cache".into(), file: "api/cache.ts".into(), line: 5, tables: vec![] }
    );
}

#[allow(clippy::type_complexity)]
fn part_row(p: &Part) -> (String, PartKind, String, String, String, Option<String>, Option<u32>, Option<String>, Vec<String>, Vec<String>, Vec<usize>, Option<String>) {
    (p.id.clone(), p.kind, p.name.clone(), p.runtime.clone(), p.dir.clone(), p.entry.clone(), p.port, p.dockerfile.clone(), p.env.clone(), p.secrets.clone(), p.uses.clone(), p.health.clone())
}

#[test]
fn shop_parts_and_platforms() {
    let code = analyze(&read_repo("shop"));
    let rows: Vec<_> = code.parts.iter().map(part_row).collect();
    let s = |v: &str| Some(v.to_owned());
    assert_eq!(
        rows,
        vec![
            ("web".to_owned(), PartKind::Web, "web".to_owned(), "React".to_owned(), "web".to_owned(), s("web/src/main.tsx"), None, None, vec![], vec![], vec![], None),
            (
                "api".to_owned(),
                PartKind::Api,
                "api".to_owned(),
                "Node 22".to_owned(),
                "api".to_owned(),
                s("api/server.ts"),
                Some(4000),
                s("api/Dockerfile"),
                strings(&["API_KEYS_FILE", "DATABASE_URL", "PAY_URL", "PORT", "REDIS_URL", "STRIPE_KEY"]),
                strings(&["DATABASE_URL", "REDIS_URL", "STRIPE_KEY"]),
                vec![0, 1],
                None
            ),
            (
                "worker".to_owned(),
                PartKind::Worker,
                "worker".to_owned(),
                "Node 22".to_owned(),
                "worker".to_owned(),
                s("worker/emails.ts"),
                None,
                None,
                strings(&["DATABASE_URL", "MAIL_URL"]),
                strings(&["DATABASE_URL"]),
                vec![0],
                None
            ),
        ]
    );
    assert_eq!(code.platforms, crate::gauge::types::Platforms { web: true, ios: false, android: false, desktop: false, server: true });
}

// ---------------------------------------------------------------------------
// The Java and Go sample
// ---------------------------------------------------------------------------

#[test]
fn polyglot_pools_data_and_parts() {
    let code = analyze(&read_repo("polyglot"));
    assert_eq!(code.languages, [CodeLanguage::Java, CodeLanguage::Go]);
    assert_eq!(
        pool_rows(&code),
        [
            pr(PoolKind::ThreadPool, "cached thread pool", None, None, Some("src/main/java/com/shop/Ledger.java"), 14),
            pr(PoolKind::ThreadPool, "Tomcat threads", None, Some(200), None, 0),
            pr(PoolKind::DbPool, "Hikari pool", Some(15), Some(10), Some("src/main/resources/application.properties"), 5),
        ]
    );
    assert_eq!(code.data.len(), 1);
    let d = &code.data[0];
    assert_eq!((d.engine, d.client.as_str(), d.pool, d.purpose.as_str()), (Engine::Postgres, "postgresql 42.7", Some(15), "the table orders"));
    assert_eq!((d.file.as_str(), d.line), ("pom.xml", 28));
    let t = &d.tables[0];
    assert_eq!((t.name.as_str(), t.row_bytes, t.file.as_str(), t.line), ("orders", 135.0, "src/main/java/com/shop/Order.java", 12));
    let cols: Vec<(&str, &str, f64)> = t.columns.iter().map(|c| (c.name.as_str(), c.ty.as_str(), c.bytes)).collect();
    assert_eq!(
        cols,
        [("id", "uuid", 16.0), ("email", "varchar(120)", 62.0), ("total", "numeric", 16.0), ("paid", "boolean", 1.0), ("created_at", "timestamp", 8.0), ("customer_id", "bigint", 8.0)]
    );
    let rows: Vec<_> = code.parts.iter().map(part_row).collect();
    let s = |v: &str| Some(v.to_owned());
    assert_eq!(
        rows,
        vec![
            (
                "api".to_owned(),
                PartKind::Api,
                "ledger".to_owned(),
                "Java 21".to_owned(),
                String::new(),
                s("src/main/java/com/shop/LedgerApplication.java"),
                Some(8081),
                None,
                strings(&["BANK_URL", "DB_PASSWORD", "DB_USER"]),
                strings(&["DB_PASSWORD"]),
                vec![0],
                s("/actuator/health")
            ),
            (
                "api-go".to_owned(),
                PartKind::Api,
                "api".to_owned(),
                "Go 1.23".to_owned(),
                "cmd/api".to_owned(),
                s("cmd/api/main.go"),
                Some(8080),
                None,
                strings(&["PORT"]),
                vec![],
                vec![],
                None
            ),
        ]
    );
    assert!(code.platforms.server && !code.platforms.web);
}

// ---------------------------------------------------------------------------
// Small projects of each language
// ---------------------------------------------------------------------------

fn python_files() -> Vec<CodeFile> {
    repo(&[
        ("requirements.txt", &["fastapi==0.115.0", "sqlalchemy==2.0.31", "psycopg[binary]==3.2.1", "requests==2.32.3"]),
        ("Dockerfile", &["FROM python:3.12-slim", "CMD [\"uvicorn\", \"app.main:app\", \"--host\", \"0.0.0.0\", \"--port\", \"8000\", \"--workers\", \"4\"]"]),
        (
            "app/main.py",
            &[
                "import os",
                "import queue",
                "import threading",
                "import time",
                "from collections import deque",
                "from functools import lru_cache",
                "",
                "import requests",
                "from fastapi import FastAPI",
                "from sqlalchemy import Column, Integer, String, create_engine",
                "",
                "app = FastAPI()",
                "engine = create_engine(os.environ[\"DATABASE_URL\"], pool_size=5, max_overflow=5)",
                "jobs = queue.Queue()",
                "",
                "",
                "class Order(Base):",
                "    __tablename__ = \"orders\"",
                "    id = Column(Integer, primary_key=True)",
                "    email = Column(String(120))",
                "",
                "",
                "@app.get(\"/health\")",
                "async def health():",
                "    time.sleep(1)",
                "    return requests.get(\"https://x.example.com\")",
            ],
        ),
        (
            "app/models.py",
            &[
                "from django.db import models",
                "",
                "",
                "class Customer(models.Model):",
                "    name = models.CharField(max_length=100)",
                "    active = models.BooleanField(default=True)",
                "",
                "",
                "def every_customer():",
                "    return list(Customer.objects.all())",
            ],
        ),
    ])
}

#[test]
fn python_pools_tables_and_part() {
    let code = analyze(&python_files());
    assert_eq!(
        pool_rows(&code),
        [pr(PoolKind::DbPool, "SQLAlchemy pool", Some(10), Some(15), Some("app/main.py"), 13), pr(PoolKind::Workers, "uvicorn workers", Some(4), Some(1), Some("Dockerfile"), 2)]
    );
    assert_eq!(code.data.len(), 1);
    let d = &code.data[0];
    assert_eq!((d.engine, d.client.as_str(), d.pool), (Engine::Postgres, "psycopg 3.2", Some(10)));
    assert_eq!(d.purpose, "the tables orders and app_customer");
    assert_eq!(d.tables.iter().map(|t| (t.name.as_str(), t.row_bytes)).collect::<Vec<_>>(), [("orders", 90.0), ("app_customer", 85.0)]);
    assert_eq!(
        part_row(&code.parts[0]),
        (
            "api".to_owned(),
            PartKind::Api,
            "app".to_owned(),
            "Python 3.12".to_owned(),
            String::new(),
            Some("app/main.py".to_owned()),
            Some(8000),
            Some("Dockerfile".to_owned()),
            strings(&["DATABASE_URL"]),
            strings(&["DATABASE_URL"]),
            vec![0],
            Some("/health".to_owned())
        )
    );
}

#[test]
fn java_pools_store_and_part() {
    let code = analyze(&repo(&[
        (
            "build.gradle.kts",
            &[
                "plugins { id(\"org.springframework.boot\") version \"3.3.0\" }",
                "java { toolchain { languageVersion = JavaLanguageVersion.of(17) } }",
                "dependencies {",
                "  implementation(\"org.springframework.boot:spring-boot-starter-web\")",
                "  implementation(\"com.mysql:mysql-connector-j:8.4.0\")",
                "}",
            ],
        ),
        ("src/main/resources/application.yml", &["server:", "  port: 9090", "  tomcat:", "    threads:", "      max: 64"]),
        (
            "src/main/java/a/Svc.java",
            &[
                "package a;",
                "import java.util.*;",
                "import java.util.concurrent.*;",
                "public class Svc {",
                "  private final Map<String, Long> hits = new HashMap<>();",
                "  private final BlockingQueue<String> q = new LinkedBlockingQueue<>();",
                "  private final ExecutorService pool = Executors.newFixedThreadPool(16);",
                "  public static void main(String[] a) {}",
                "}",
            ],
        ),
    ]));
    assert_eq!(
        code.pools.iter().map(|p| (p.name.as_str(), p.size, p.line)).collect::<Vec<_>>(),
        [("fixed thread pool", Some(16), 7), ("Tomcat threads", Some(64), 5)]
    );
    assert_eq!(code.data.iter().map(|d| (d.engine, d.client.as_str(), d.purpose.as_str())).collect::<Vec<_>>(), [(Engine::Mysql, "mysql-connector 8.4", "the data of the app")]);
    let p = &code.parts[0];
    assert_eq!((p.kind, p.runtime.as_str(), p.port), (PartKind::Api, "Java 17", Some(9090)));
}

#[test]
fn go_pools_gorm_table_and_part() {
    let code = analyze(&repo(&[
        ("go.mod", &["module example.com/svc", "", "go 1.22.5", "", "require (", "\tgithub.com/lib/pq v1.10.9", "\tgorm.io/gorm v1.25.10", ")"]),
        (
            "main.go",
            &[
                "package main",
                "",
                "import (",
                "\t\"database/sql\"",
                "\t\"net/http\"",
                "\t\"sort\"",
                "\t\"time\"",
                "",
                "\t_ \"github.com/lib/pq\"",
                ")",
                "",
                "var seen = map[string]bool{}",
                "",
                "type Order struct {",
                "\tID    uint   `gorm:\"primaryKey\"`",
                "\tEmail string `gorm:\"size:120\"`",
                "\tTotal float64",
                "}",
                "",
                "func pairs(as, bs []string) int {",
                "\tn := 0",
                "\tfor _, a := range as {",
                "\t\tfor _, b := range bs {",
                "\t\t\tif a == b {",
                "\t\t\t\tn++",
                "\t\t\t}",
                "\t\t}",
                "\t}",
                "\treturn n",
                "}",
                "",
                "func order(xs []int) { sort.Slice(xs, func(i, j int) bool { return xs[i] < xs[j] }) }",
                "",
                "func load(db *sql.DB, ids []int) {",
                "\tdb.SetMaxOpenConns(25)",
                "\tfor _, id := range ids {",
                "\t\tdb.QueryRow(\"SELECT name FROM users WHERE id = $1\", id)",
                "\t}",
                "}",
                "",
                "func mark(key string) { seen[key] = true }",
                "",
                "func workers(jobs chan int) {",
                "\tfor i := 0; i < 8; i++ {",
                "\t\tgo func() { for range jobs {} }()",
                "\t}",
                "}",
                "",
                "func bounded(urls []string) {",
                "\tsem := make(chan struct{}, 4)",
                "\tfor _, u := range urls {",
                "\t\tsem <- struct{}{}",
                "\t\tgo func(u string) { defer func() { <-sem }(); _ = u }(u)",
                "\t}",
                "}",
                "",
                "func good() *http.Client { return &http.Client{Timeout: 5 * time.Second} }",
                "func bad() *http.Client { return &http.Client{} }",
                "",
                "func concat(parts []string) string {",
                "\ts := \"\"",
                "\tfor _, p := range parts {",
                "\t\ts += p",
                "\t}",
                "\treturn s",
                "}",
                "",
                "func main() {",
                "\tdb, _ := sql.Open(\"postgres\", \"postgres://localhost/svc\")",
                "\t_ = db",
                "\thttp.ListenAndServe(\":9000\", nil)",
                "}",
            ],
        ),
    ]));
    assert_eq!(
        code.pools.iter().map(|p| (p.kind, p.name.as_str(), p.size, p.line)).collect::<Vec<_>>(),
        [(PoolKind::DbPool, "database/sql pool", Some(25), 35), (PoolKind::Goroutines, "worker goroutines", Some(8), 44)]
    );
    assert_eq!(code.data.len(), 1);
    let d = &code.data[0];
    assert_eq!((d.engine, d.client.as_str(), d.pool, d.purpose.as_str(), d.file.as_str(), d.line), (Engine::Postgres, "pq 1.10", Some(25), "the table orders", "main.go", 69));
    let t = &d.tables[0];
    assert_eq!((t.name.as_str(), t.row_bytes, t.line), ("orders", 102.0, 14));
    assert_eq!(t.columns.iter().map(|c| (c.name.as_str(), c.ty.as_str(), c.bytes)).collect::<Vec<_>>(), [("id", "bigint", 8.0), ("email", "varchar(120)", 62.0), ("total", "double", 8.0)]);
    let p = &code.parts[0];
    assert_eq!((p.kind, p.name.as_str(), p.runtime.as_str(), p.entry.as_deref(), p.port, p.uses.clone()), (PartKind::Api, "svc", "Go 1.22", Some("main.go"), Some(9000), vec![0]));
}

// ---------------------------------------------------------------------------
// Other kinds of projects
// ---------------------------------------------------------------------------

#[test]
fn next_app_with_prisma_and_a_bullmq_queue() {
    let package = r#"{"name":"site","engines":{"node":"20.x"},"dependencies":{"next":"15.0.0","react":"19.0.0","@prisma/client":"^5.10.2","bullmq":"^5.1.0","ioredis":"^5.4.1"}}"#;
    let code = analyze(&repo(&[
        ("package.json", &[package]),
        ("app/page.tsx", &["export default function Page() { return <main>Hi</main>; }"]),
        (
            "app/api/orders/route.ts",
            &[
                "import { PrismaClient } from '@prisma/client';",
                "import { Queue } from 'bullmq';",
                "const prisma = new PrismaClient();",
                "const email = new Queue('email');",
                "export async function GET() {",
                "  return Response.json(await prisma.order.findMany({ where: { paid: true } }));",
                "}",
                "export async function POST() { await email.add('send', {}); }",
            ],
        ),
        (
            "prisma/schema.prisma",
            &[
                "datasource db {",
                "  provider = \"postgresql\"",
                "  url      = env(\"DATABASE_URL\")",
                "}",
                "model Order {",
                "  id        String   @id @default(uuid())",
                "  total     Int",
                "  paid      Boolean",
                "  createdAt DateTime @default(now())",
                "}",
            ],
        ),
        ("Dockerfile", &["FROM node:20-alpine", "EXPOSE 3000"]),
    ]));
    assert_eq!(code.parts.iter().map(|p| (p.id.as_str(), p.kind, p.runtime.as_str(), p.port)).collect::<Vec<_>>(), [("web", PartKind::Web, "Next.js", None), ("api", PartKind::Api, "Node 20", Some(3000))]);
    assert_eq!(
        code.data.iter().map(|d| (d.engine, d.client.as_str(), d.purpose.as_str(), d.file.as_str(), d.line)).collect::<Vec<_>>(),
        [
            (Engine::Postgres, "prisma 5.10", "the table Order", "app/api/orders/route.ts", 3),
            (Engine::Redis, "ioredis 5.4", "the email queue", "app/api/orders/route.ts", 4)
        ]
    );
    assert_eq!(code.data[0].tables[0].row_bytes, 85.0);
    // The web part of a full-stack framework sees the stores too.
    assert_eq!(part(&code, "web").uses, vec![0, 1]);
}

#[test]
fn mobile_desktop_cli_and_python_worker_parts() {
    let code = analyze(&repo(&[
        ("pubspec.yaml", &["name: app", "dependencies:", "  flutter:", "    sdk: flutter"]),
        ("ios/Runner.xcodeproj/project.pbxproj", &["// !$*UTF8*$!"]),
        ("android/app/src/main/AndroidManifest.xml", &["<manifest/>"]),
        ("android/app/build.gradle", &["plugins { id \"com.android.application\" }"]),
        ("desktop/package.json", &[r#"{"name":"desk","main":"main.js","dependencies":{"electron":"30.0.0"}}"#]),
        ("desktop/main.js", &["const { app } = require('electron');"]),
        ("tool/package.json", &[r#"{"name":"tool","bin":{"tool":"cli.js"}}"#]),
        ("tool/cli.js", &["console.log(process.argv);"]),
        ("worker/requirements.txt", &["celery[redis]==5.4.0", "redis==5.0.4"]),
        ("worker/tasks.py", &["from celery import Celery", "app = Celery(\"tasks\", broker=\"redis://localhost:6379/0\")"]),
    ]));
    assert_eq!(
        code.parts.iter().map(|p| (p.id.as_str(), p.kind, p.runtime.as_str(), p.dir.as_str(), p.entry.as_deref())).collect::<Vec<_>>(),
        [
            ("worker", PartKind::Worker, "Python", "worker", Some("worker/tasks.py")),
            ("ios", PartKind::Ios, "Flutter", "ios", None),
            ("android", PartKind::Android, "Flutter", "android", None),
            ("desktop", PartKind::Desktop, "Electron", "desktop", Some("desktop/main.js")),
            ("tool", PartKind::Cli, "Node", "tool", Some("tool/cli.js")),
        ]
    );
    assert_eq!(code.platforms, crate::gauge::types::Platforms { web: false, ios: true, android: true, desktop: true, server: true });
    assert_eq!(code.data.iter().map(|d| (d.engine, d.client.as_str(), d.purpose.as_str())).collect::<Vec<_>>(), [(Engine::Redis, "redis 5.0", "the celery queue")]);
}

fn stacks() -> Vec<CodeFile> {
    repo(&[
        (
            "package.json",
            &[r#"{"name":"svc","dependencies":{"express":"^4.19.0","mysql2":"^3.9.7","mongodb":"^6.5.0","kafkajs":"^2.2.4","amqplib":"^0.10.4","@prisma/client":"5.14.0"}}"#],
        ),
        ("Dockerfile", &["FROM node:20", "ENV UV_THREADPOOL_SIZE=16"]),
        (
            "prisma/schema.prisma",
            &["datasource db {", "  provider = \"mysql\"", "  url = \"mysql://u:p@db/shop?connection_limit=7\"", "}", "model Item {", "  id Int @id", "  name String", "}"],
        ),
        (
            "src/db.ts",
            &[
                "import mysql from 'mysql2/promise';",
                "import { MongoClient } from 'mongodb';",
                "import { Kafka } from 'kafkajs';",
                "import amqp from 'amqplib';",
                "export const pool = mysql.createPool({ uri: process.env.MYSQL_URL, connectionLimit: 12 });",
                "export const mongo = new MongoClient(process.env.MONGO_URI ?? '', { maxPoolSize: 50 });",
                "const kafka = new Kafka({ brokers: ['k:9092'] });",
                "export const publish = () => kafka.producer().send({ topic: 'orders', messages: [] });",
                "export const bus = async () => (await amqp.connect('amqp://mq')).assertQueue('emails');",
                "export const users = () => mongo.db().collection('users').find({ active: true });",
                "export const label = 'Select an item from the list';",
                "export const all = () => itemRepository.find();",
                "export const every = () => Order.findAll();",
                "import express from 'express';",
                "const app = express();",
                "app.listen(process.env.PORT || 3000);",
            ],
        ),
        ("Procfile", &["web: gunicorn app:app --workers 3 --threads 2"]),
        (
            "svc/Pools.java",
            &[
                "class Pools {",
                "  ExecutorService v = Executors.newVirtualThreadPerTaskExecutor();",
                "  ExecutorService t = new ThreadPoolExecutor(4, 32, 60L, TimeUnit.SECONDS, queue);",
                "}",
            ],
        ),
    ])
}

#[test]
fn pools_of_node_python_java_and_clients() {
    let code = analyze(&stacks());
    assert_eq!(
        pool_rows(&code),
        [
            pr(PoolKind::EventLoop, "event loop", Some(1), Some(1), None, 0),
            pr(PoolKind::Libuv, "libuv pool", Some(16), Some(4), Some("Dockerfile"), 2),
            pr(PoolKind::DbPool, "mysql2 pool", Some(12), Some(10), Some("src/db.ts"), 5),
            pr(PoolKind::DbPool, "MongoDB pool", Some(50), Some(100), Some("src/db.ts"), 6),
            pr(PoolKind::ThreadPool, "virtual threads", None, None, Some("svc/Pools.java"), 2),
            pr(PoolKind::ThreadPool, "ThreadPoolExecutor", Some(32), None, Some("svc/Pools.java"), 3),
            pr(PoolKind::Workers, "gunicorn workers", Some(3), Some(1), Some("Procfile"), 1),
            pr(PoolKind::ThreadPool, "gunicorn threads", Some(2), Some(1), Some("Procfile"), 1),
            pr(PoolKind::DbPool, "Prisma pool", Some(7), None, Some("prisma/schema.prisma"), 3),
        ]
    );
}

#[test]
fn mysql_mongodb_kafka_and_rabbitmq_with_what_they_store() {
    let code = analyze(&stacks());
    assert_eq!(
        code.data.iter().map(|d| (d.engine, d.client.as_str(), d.pool, d.purpose.as_str(), d.line)).collect::<Vec<_>>(),
        [
            (Engine::Mysql, "mysql2 3.9", Some(12), "the table Item", 5),
            (Engine::Mongodb, "mongodb 6.5", Some(50), "the collection users", 6),
            (Engine::Kafka, "kafkajs 2.2", None, "the topic orders", 7),
            (Engine::Rabbitmq, "amqplib 0.10", None, "the emails queue", 9),
        ]
    );
    assert_eq!(code.data[0].tables[0].row_bytes, 72.0);
    let p = &code.parts[0];
    assert_eq!((p.kind, p.entry.as_deref(), p.port), (PartKind::Api, Some("src/db.ts"), Some(3000)));
    assert_eq!(p.secrets, strings(&["MONGO_URI", "MYSQL_URL"]));
    assert_eq!(p.uses, vec![0, 1, 2, 3]);
}

#[test]
fn compose_gives_the_dockerfile_and_the_port() {
    let code = analyze(&repo(&[
        ("package.json", &[r#"{"name":"root","workspaces":["svc/*"]}"#]),
        ("svc/web/package.json", &[r#"{"name":"@x/web","dependencies":{"fastify":"4"},"engines":{"node":">=18"}}"#]),
        ("svc/web/index.ts", &["import f from 'fastify';", "const s = f();", "s.get('/healthz', async () => 'ok');"]),
        ("docker-compose.yml", &["services:", "  web:", "    build:", "      context: ./svc/web", "      dockerfile: Dockerfile.prod", "    ports:", "      - \"8088:3000/tcp\""]),
        ("svc/web/Dockerfile.prod", &["FROM node:22"]),
    ]));
    assert_eq!(code.parts.len(), 1, "the workspace root is not a part: {:?}", code.parts);
    let p = &code.parts[0];
    assert_eq!((p.id.as_str(), p.name.as_str(), p.runtime.as_str(), p.port), ("web", "web", "Node 18", Some(3000)));
    assert_eq!(p.dockerfile.as_deref(), Some("svc/web/Dockerfile.prod"));
    assert_eq!(p.health.as_deref(), Some("/healthz"));
}

#[test]
fn sql_files_and_orms_give_tables() {
    let code = analyze(&repo(&[
        ("package.json", &[r#"{"name":"a","dependencies":{"pg":"8.1.0","express":"4"}}"#]),
        ("server.js", &["const { Pool } = require('pg');", "const express = require('express');", "const pool = new Pool({ max: 5 });", "express().listen(8080);"]),
        ("db/001.sql", &["CREATE TABLE users (id uuid primary key, email varchar(64));", "ALTER TABLE users ADD COLUMN age int;"]),
        ("db/002.sql", &["CREATE TABLE posts (id bigint, user_id uuid references users(id));", "DROP TABLE IF EXISTS tmp;"]),
    ]));
    assert_eq!(code.data.len(), 1);
    let d = &code.data[0];
    assert_eq!((d.engine, d.pool, d.purpose.as_str()), (Engine::Postgres, Some(5), "the tables users and posts"));
    assert_eq!(table_rows(d), [("users".to_owned(), 3, 24.0 + 16.0 + 34.0 + 4.0, 1), ("posts".to_owned(), 2, 24.0 + 8.0 + 16.0, 1)]);
    assert_eq!(code.parts[0].port, Some(8080));
}

// ---------------------------------------------------------------------------
// The limits of the read
// ---------------------------------------------------------------------------

#[test]
fn skips_build_folders_and_large_files_and_the_files_over_the_limit() {
    let files = vec![
        CodeFile { path: "node_modules/x/index.js".into(), text: "x".into() },
        CodeFile { path: "pkg/dist/index.js".into(), text: "x".into() },
        CodeFile { path: "svc/target/A.java".into(), text: "class A {}".into() },
        CodeFile { path: ".venv/lib/a.py".into(), text: "x = 1".into() },
        CodeFile { path: "big.ts".into(), text: "x".repeat(2000) },
        CodeFile { path: "a.ts".into(), text: "export const a = 1;".into() },
        CodeFile { path: "b.ts".into(), text: "export const b = 1;".into() },
        CodeFile { path: "c.ts".into(), text: "export const c = 1;".into() },
    ];
    let code = analyze_code(&files, &AnalyzeOptions { max_file_bytes: 1000, max_files: 2 });
    assert_eq!(code.files, 2);
    assert_eq!(code.skipped, 6);
}

#[test]
fn names_the_language_of_a_path() {
    for (path, lang) in [
        ("api/server.ts", Some(CodeLanguage::Ts)),
        ("web/src/App.tsx", Some(CodeLanguage::Ts)),
        ("tool/cli.mjs", Some(CodeLanguage::Js)),
        ("analysis.py", Some(CodeLanguage::Python)),
        ("src/main/java/A.java", Some(CodeLanguage::Java)),
        ("cmd/api/main.go", Some(CodeLanguage::Go)),
        ("README.md", None),
    ] {
        assert_eq!(language_of(path), lang, "{path}");
    }
    assert!(wants_file("a/package.json") && wants_file("Dockerfile") && wants_file("x.sql") && wants_file(".env.example") && wants_file("src/a.ts"));
    assert!(!wants_file("README.md") && !wants_file("image.png") && !wants_file(".env"));
}

#[test]
fn priority_files_win_when_there_are_too_many() {
    let mut files: Vec<CodeFile> = (0..10).map(|i| CodeFile { path: format!("src/f{i}.ts"), text: "export const a = 1;".into() }).collect();
    files.push(CodeFile { path: "package.json".into(), text: r#"{"name":"x","dependencies":{"express":"4"}}"#.into() });
    let code = analyze_code(&files, &AnalyzeOptions { max_file_bytes: 1000, max_files: 3 });
    assert_eq!((code.files, code.skipped), (3, 8));
    assert_eq!(code.parts.len(), 1, "the package.json was read first");
}

#[test]
fn survives_empty_broken_and_odd_input() {
    let empty = analyze(&[]);
    assert_eq!((empty.files, empty.skipped), (0, 0));
    assert!(empty.parts.is_empty() && empty.pools.is_empty() && empty.data.is_empty() && empty.languages.is_empty());
    assert_eq!(empty.platforms, crate::gauge::types::Platforms::default());
    // Files that no reader expects: broken JSON, XML and SQL, binary text, a lone surrogate-like text, a long line.
    let junk = repo(&[
        ("package.json", &["{ \"dependencies\": {"]),
        ("a/package.json", &["null"]),
        ("pom.xml", &["<project><dependency><artifactId>"]),
        ("go.mod", &["require ("]),
        ("pyproject.toml", &["[project", "dependencies = ["]),
        ("x.sql", &["CREATE TABLE (", "ALTER TABLE ghost ADD", "DROP TABLE"]),
        ("schema.prisma", &["model {", "model A { id"]),
        ("main.go", &["package main", "func main() {"]),
        ("A.java", &["@Entity class {"]),
        ("app.py", &["class A(", "  __tablename__ = "]),
        ("application.yml", &["server:", "  port: [not a port"]),
        ("docker-compose.yml", &["services:", "  web:", "    ports:", "      - \"x:y\""]),
        ("Dockerfile", &["FROM", "ENV", "EXPOSE abc"]),
    ]);
    let mut files = junk;
    files.push(CodeFile { path: "bin.py".into(), text: "\u{0}\u{1}\u{2} import os \u{ffff}".into() });
    files.push(CodeFile { path: "long.ts".into(), text: format!("const x = '{}';\n", "é".repeat(50_000)) });
    let code = analyze(&files);
    assert_eq!(code.files as usize, files.len());
    let _ = serde_json::to_string(&code).map_err(|e| panic!("{e}"));
}

#[test]
fn json_shape_matches_the_screens() {
    let code = analyze(&read_repo("polyglot"));
    let json = serde_json::to_value(&code).unwrap_or_default();
    assert_eq!(json["parts"][0]["runtime"], "Java 21");
    assert_eq!(json["parts"][0]["uses"], serde_json::json!([0]));
    assert_eq!(json["pools"][1]["defaultSize"], 200);
    assert_eq!(json["pools"][1]["file"], serde_json::Value::Null);
    assert_eq!(json["pools"][0]["unit"], "threads");
    assert_eq!(json["pools"][2]["kind"], "db-pool");
    assert_eq!(json["data"][0]["engine"], "postgres");
    assert_eq!(json["data"][0]["tables"][0]["rowBytes"], 135.0);
    assert_eq!(json["platforms"]["server"], true);
}

#[test]
fn reads_two_thousand_files_in_good_time() {
    let mut files = Vec::new();
    for i in 0..2000 {
        files.push(match i % 4 {
            0 => CodeFile {
                path: format!("src/m{i}.ts"),
                text: format!("export function total{i}(rows: Row[], prices: Price[]): number {{\n  let sum = 0;\n  for (const row of rows) sum += prices.find((p) => p.id === row.id)?.cents ?? 0;\n  return sum;\n}}\n").repeat(4),
            },
            1 => CodeFile { path: format!("py/m{i}.py"), text: format!("def work_{i}(rows, ids):\n    out = []\n    for row in rows:\n        out.append(row)\n    return sorted(out)\n").repeat(4) },
            2 => CodeFile { path: format!("java/C{i}.java"), text: format!("public class C{i} {{\n  int m(List<String> a, List<String> b) {{\n    return 0;\n  }}\n}}\n") },
            _ => CodeFile { path: format!("go/p{i}/m.go"), text: "package p\n\nfunc f(as, bs []int) int {\n\treturn 0\n}\n".to_owned() },
        });
    }
    let start = std::time::Instant::now();
    let code = analyze(&files);
    assert_eq!(code.files, 2000);
    assert_eq!(code.languages, [CodeLanguage::Ts, CodeLanguage::Python, CodeLanguage::Java, CodeLanguage::Go]);
    assert!(start.elapsed() < std::time::Duration::from_secs(20), "{:?}", start.elapsed());
}

#[test]
fn sqlalchemy_two_models_and_django_keys() {
    let code = analyze(&repo(&[
        ("requirements.txt", &["flask==3.0", "sqlalchemy==2.0", "psycopg2-binary==2.9", "django==5.0"]),
        (
            "app/db.py",
            &[
                "from sqlalchemy.orm import Mapped, mapped_column",
                "class User(Base):",
                "    __tablename__ = 'users'",
                "    id: Mapped[int] = mapped_column(primary_key=True)",
                "    name: Mapped[Optional[str]] = mapped_column(String(50))",
                "    email: Mapped[str] = mapped_column('email_addr')",
                "    born: Mapped[datetime] = mapped_column(name='born_at')",
                "    note = 'not a column'",
            ],
        ),
        (
            "shop/models.py",
            &[
                "from django.db import models",
                "class Order(models.Model):",
                "    user = models.ForeignKey('auth.User', on_delete=models.CASCADE)",
                "    slug = models.SlugField()",
                "    tags = models.ManyToManyField('Tag')",
                "    class Meta:",
                "        db_table = 'shop_orders'",
            ],
        ),
    ]));
    let tables: Vec<(&str, Vec<(&str, &str)>)> = code.data[0].tables.iter().map(|t| (t.name.as_str(), t.columns.iter().map(|c| (c.name.as_str(), c.ty.as_str())).collect())).collect();
    assert_eq!(
        tables,
        [
            ("users", vec![("id", "integer"), ("name", "String(50)"), ("email", "string"), ("born_at", "timestamp")]),
            ("shop_orders", vec![("id", "bigint"), ("user_id", "bigint"), ("slug", "varchar(50)")]),
        ]
    );
    assert_eq!(code.data[0].engine, Engine::Postgres);
    assert_eq!(code.parts[0].runtime, "Python");
}

#[test]
fn celery_with_an_amqp_broker_gives_a_rabbitmq_store() {
    let code = analyze(&repo(&[
        ("requirements.txt", &["celery==5.4", "pika==1.3"]),
        ("tasks.py", &["from celery import Celery", "app = Celery('t', broker='amqp://guest@mq//')"]),
    ]));
    // As in Rumi, only the Redis store names the Celery queue; a RabbitMQ store with no named queue says "messages".
    assert_eq!(code.data.iter().map(|d| (d.engine, d.purpose.as_str())).collect::<Vec<_>>(), [(Engine::Rabbitmq, "messages")]);
    assert_eq!(code.parts.iter().map(|p| p.kind).collect::<Vec<_>>(), [PartKind::Worker]);
}

#[test]
fn a_mongodb_prisma_schema_makes_a_mongodb_store() {
    let code = analyze(&repo(&[
        ("package.json", &[r#"{"name":"m","dependencies":{"@prisma/client":"5.0.0","fastify":"4"}}"#]),
        ("schema.prisma", &["datasource db {", "  provider = \"mongodb\"", "  url = env(\"MONGO_URL\")", "}", "model Post {", "  id String @id", "  title String", "}"]),
        ("index.ts", &["import { PrismaClient } from '@prisma/client';", "const p = new PrismaClient();", "import fastify from 'fastify';", "fastify().listen({ port: 3100 });"]),
    ]));
    assert_eq!(code.data.len(), 1);
    let d = &code.data[0];
    assert_eq!((d.engine, d.client.as_str(), d.purpose.as_str()), (Engine::Mongodb, "prisma 5.0", "the collection Post"));
    // Mongo rows count the names of their fields: 40 + 48 + 48 + len("id") + len("title").
    assert_eq!(d.tables[0].row_bytes, 40.0 + 48.0 + 48.0 + 2.0 + 5.0);
    assert_eq!(code.parts[0].port, Some(3100));
    assert_eq!(code.pools.iter().map(|p| p.name.as_str()).collect::<Vec<_>>(), ["event loop", "libuv pool", "Prisma pool"]);
}
