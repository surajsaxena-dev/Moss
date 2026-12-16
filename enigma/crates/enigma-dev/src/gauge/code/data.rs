//! The data stores of the project (`data.ts` of Rumi). The dependency files give the engines and the client
//! libraries. The code gives the place that makes each client, the size of its pool and what it stores. The
//! schema files and the model classes give the tables and the size of one row.

use super::manifest::{Dep, ManifestKind, major_minor};
use super::pools::{PoolFact, prisma_provider};
use super::repo::{Repo, re};
use super::sql::{SchemaModel, read_prisma, read_sql};
use super::syntax::{Source, base_of, dir_of, text_of, unquote_string};
use crate::gauge::plan::util::js_round;
use crate::gauge::types::{Column, CodeLanguage, DataStore, Engine, Table};
use regex::Regex;
use std::collections::{BTreeSet, HashSet};
use std::sync::LazyLock;
use tree_sitter::Node;

/// A store and the signs of its use: the modules that load its client, and the files that make it.
#[derive(Debug, Clone)]
pub struct StoreFact {
    pub store: DataStore,
    pub modules: BTreeSet<String>,
    pub files: HashSet<String>,
    /// The dependency names of its client, for the parts that list it.
    pub deps: HashSet<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Engine(Engine),
    Prisma,
    Orm,
}

struct Client {
    kind: Kind,
    display: String,
    /// The module that the code imports.
    module: String,
}

fn client(kind: Kind, display: &str, module: &str) -> Client {
    Client { kind, display: display.to_owned(), module: module.to_owned() }
}

/// Client libraries of npm, by dependency name: (name, kind, display, module).
const NPM: &[(&str, Kind, &str, &str)] = &[
    ("pg", Kind::Engine(Engine::Postgres), "pg", "pg"),
    ("postgres", Kind::Engine(Engine::Postgres), "postgres", "postgres"),
    ("@neondatabase/serverless", Kind::Engine(Engine::Postgres), "@neondatabase/serverless", "@neondatabase/serverless"),
    ("@prisma/client", Kind::Prisma, "prisma", "@prisma/client"),
    ("mysql2", Kind::Engine(Engine::Mysql), "mysql2", "mysql2"),
    ("mysql", Kind::Engine(Engine::Mysql), "mysql", "mysql"),
    ("mongodb", Kind::Engine(Engine::Mongodb), "mongodb", "mongodb"),
    ("mongoose", Kind::Engine(Engine::Mongodb), "mongoose", "mongoose"),
    ("ioredis", Kind::Engine(Engine::Redis), "ioredis", "ioredis"),
    ("redis", Kind::Engine(Engine::Redis), "redis", "redis"),
    ("better-sqlite3", Kind::Engine(Engine::Sqlite), "better-sqlite3", "better-sqlite3"),
    ("sqlite3", Kind::Engine(Engine::Sqlite), "sqlite3", "sqlite3"),
    ("kafkajs", Kind::Engine(Engine::Kafka), "kafkajs", "kafkajs"),
    ("amqplib", Kind::Engine(Engine::Rabbitmq), "amqplib", "amqplib"),
    ("@aws-sdk/client-dynamodb", Kind::Engine(Engine::Dynamodb), "@aws-sdk/client-dynamodb", "@aws-sdk/client-dynamodb"),
    ("@elastic/elasticsearch", Kind::Engine(Engine::Elasticsearch), "@elastic/elasticsearch", "@elastic/elasticsearch"),
    ("typeorm", Kind::Orm, "typeorm", "typeorm"),
    ("sequelize", Kind::Orm, "sequelize", "sequelize"),
    ("knex", Kind::Orm, "knex", "knex"),
    ("drizzle-orm", Kind::Orm, "drizzle-orm", "drizzle-orm"),
];

const PYTHON: &[(&str, Kind, &str, &str)] = &[
    ("psycopg", Kind::Engine(Engine::Postgres), "psycopg", "psycopg"),
    ("psycopg-binary", Kind::Engine(Engine::Postgres), "psycopg", "psycopg"),
    ("psycopg2", Kind::Engine(Engine::Postgres), "psycopg2", "psycopg2"),
    ("psycopg2-binary", Kind::Engine(Engine::Postgres), "psycopg2", "psycopg2"),
    ("asyncpg", Kind::Engine(Engine::Postgres), "asyncpg", "asyncpg"),
    ("pymysql", Kind::Engine(Engine::Mysql), "pymysql", "pymysql"),
    ("mysqlclient", Kind::Engine(Engine::Mysql), "mysqlclient", "MySQLdb"),
    ("mysql-connector-python", Kind::Engine(Engine::Mysql), "mysql-connector", "mysql"),
    ("pymongo", Kind::Engine(Engine::Mongodb), "pymongo", "pymongo"),
    ("motor", Kind::Engine(Engine::Mongodb), "motor", "motor"),
    ("redis", Kind::Engine(Engine::Redis), "redis", "redis"),
    ("kafka-python", Kind::Engine(Engine::Kafka), "kafka-python", "kafka"),
    ("confluent-kafka", Kind::Engine(Engine::Kafka), "confluent-kafka", "confluent_kafka"),
    ("aiokafka", Kind::Engine(Engine::Kafka), "aiokafka", "aiokafka"),
    ("pika", Kind::Engine(Engine::Rabbitmq), "pika", "pika"),
    ("aio-pika", Kind::Engine(Engine::Rabbitmq), "aio-pika", "aio_pika"),
    ("elasticsearch", Kind::Engine(Engine::Elasticsearch), "elasticsearch", "elasticsearch"),
    ("sqlalchemy", Kind::Orm, "sqlalchemy", "sqlalchemy"),
    ("sqlmodel", Kind::Orm, "sqlmodel", "sqlmodel"),
    ("django", Kind::Orm, "django", "django"),
];

/// Java dependencies by their artifact: "org.postgresql:postgresql" ends with ":postgresql".
static JAVA: LazyLock<Vec<(Regex, Engine, &'static str)>> = LazyLock::new(|| {
    [
        (r"^org\.postgresql:postgresql$", Engine::Postgres, "postgresql"),
        (r":mysql-connector-(?:java|j)$", Engine::Mysql, "mysql-connector"),
        (r":mariadb-java-client$", Engine::Mysql, "mariadb-java-client"),
        (r":spring-boot-starter-data-redis$", Engine::Redis, "spring-data-redis"),
        (r"^redis\.clients:jedis$", Engine::Redis, "jedis"),
        (r":lettuce-core$", Engine::Redis, "lettuce"),
        (r":mongodb-driver-sync$|:mongodb-driver-reactivestreams$", Engine::Mongodb, "mongodb-driver"),
        (r":spring-boot-starter-data-mongodb$", Engine::Mongodb, "spring-data-mongodb"),
        (r":kafka-clients$", Engine::Kafka, "kafka-clients"),
        (r":spring-kafka$", Engine::Kafka, "spring-kafka"),
        (r":spring-boot-starter-amqp$", Engine::Rabbitmq, "spring-amqp"),
        (r"^com\.rabbitmq:amqp-client$", Engine::Rabbitmq, "amqp-client"),
        (r"^com\.h2database:h2$", Engine::Other, "h2"),
        (r"^org\.xerial:sqlite-jdbc$", Engine::Sqlite, "sqlite-jdbc"),
    ]
    .into_iter()
    .filter_map(|(p, e, d)| Regex::new(p).ok().map(|r| (r, e, d)))
    .collect()
});

static GO: LazyLock<Vec<(Regex, Engine)>> = LazyLock::new(|| {
    [
        (r"^github\.com/lib/pq$", Engine::Postgres),
        (r"^github\.com/jackc/pgx", Engine::Postgres),
        (r"^gorm\.io/driver/postgres$", Engine::Postgres),
        (r"^github\.com/go-sql-driver/mysql$", Engine::Mysql),
        (r"^gorm\.io/driver/mysql$", Engine::Mysql),
        (r"^github\.com/mattn/go-sqlite3$", Engine::Sqlite),
        (r"^modernc\.org/sqlite$", Engine::Sqlite),
        (r"^gorm\.io/driver/sqlite$", Engine::Sqlite),
        (r"^github\.com/(?:redis|go-redis)/(?:go-)?redis", Engine::Redis),
        (r"^go\.mongodb\.org/mongo-driver", Engine::Mongodb),
        (r"^github\.com/segmentio/kafka-go$", Engine::Kafka),
        (r"^github\.com/rabbitmq/amqp091-go$", Engine::Rabbitmq),
        (r"^github\.com/elastic/go-elasticsearch", Engine::Elasticsearch),
    ]
    .into_iter()
    .filter_map(|(p, e)| Regex::new(p).ok().map(|r| (r, e)))
    .collect()
});

/// The short name of a Go module: "github.com/jackc/pgx/v5" gives "pgx".
fn go_name(path: &str) -> String {
    path.split('/').rfind(|p| !re!(r"^v\d+$").is_match(p)).unwrap_or(path).to_owned()
}

fn client_of(kind: ManifestKind, dep: &Dep) -> Option<Client> {
    let table = |t: &[(&str, Kind, &str, &str)]| t.iter().find(|r| r.0 == dep.name).map(|r| client(r.1, r.2, r.3));
    match kind {
        ManifestKind::Npm => table(NPM),
        ManifestKind::Python => table(PYTHON),
        ManifestKind::Go => GO.iter().find(|(r, _)| r.is_match(&dep.name)).map(|(_, e)| client(Kind::Engine(*e), &go_name(&dep.name), &dep.name)),
        ManifestKind::Maven | ManifestKind::Gradle => JAVA.iter().find(|(r, _, _)| r.is_match(&dep.name)).map(|(_, e, d)| client(Kind::Engine(*e), d, &dep.name)),
    }
}

const ENGINE_ORDER: [Engine; 10] = [
    Engine::Postgres,
    Engine::Mysql,
    Engine::Sqlite,
    Engine::Mongodb,
    Engine::Redis,
    Engine::Kafka,
    Engine::Rabbitmq,
    Engine::Dynamodb,
    Engine::Elasticsearch,
    Engine::Other,
];
const SQL: [Engine; 3] = [Engine::Postgres, Engine::Mysql, Engine::Sqlite];

const TSJS: &[CodeLanguage] = &[CodeLanguage::Ts, CodeLanguage::Js];
const PY: &[CodeLanguage] = &[CodeLanguage::Python];
const GOL: &[CodeLanguage] = &[CodeLanguage::Go];

/// The code that makes a client of each engine, by language.
struct Maker {
    engine: Engine,
    langs: &'static [CodeLanguage],
    module: Option<&'static str>,
    re: Regex,
}

static MAKERS: LazyLock<Vec<Maker>> = LazyLock::new(|| {
    let list: Vec<(Engine, &'static [CodeLanguage], Option<&'static str>, &str)> = vec![
        (Engine::Postgres, TSJS, Some("pg"), r"\bnew\s+(?:pg\.)?(?:Pool|Client)\s*[(<]"),
        (Engine::Postgres, TSJS, Some("postgres"), r"\bpostgres\s*\("),
        (Engine::Postgres, PY, None, r"\b(?:psycopg2?\.connect|asyncpg\.(?:connect|create_pool)|(?:Async)?ConnectionPool|create_(?:async_)?engine)\s*\("),
        (Engine::Postgres, GOL, None, r#"\bsql\.Open\s*\(\s*"(?:postgres|pgx)"|\bpgxpool\.New|\bpgx\.Connect\s*\(|\bgorm\.Open\s*\(\s*postgres\."#),
        (Engine::Mysql, TSJS, None, r"\b(?:mysql\.)?create(?:Pool|Connection)\s*\("),
        (Engine::Mysql, PY, None, r"\b(?:pymysql\.connect|MySQLdb\.connect|mysql\.connector\.connect|create_(?:async_)?engine)\s*\("),
        (Engine::Mysql, GOL, None, r#"\bsql\.Open\s*\(\s*"mysql"|\bgorm\.Open\s*\(\s*mysql\."#),
        (Engine::Sqlite, TSJS, None, r"\bnew\s+(?:sqlite3\.)?Database(?:Sync)?\s*\("),
        (Engine::Sqlite, PY, None, r"\bsqlite3\.connect\s*\("),
        (Engine::Sqlite, GOL, None, r#"\bsql\.Open\s*\(\s*"sqlite3?"|\bgorm\.Open\s*\(\s*sqlite\."#),
        (Engine::Mongodb, TSJS, None, r"\bnew\s+MongoClient\s*\(|\bmongoose\.(?:connect|createConnection)\s*\("),
        (Engine::Mongodb, PY, None, r"\b(?:MongoClient|AsyncIOMotorClient)\s*\("),
        (Engine::Mongodb, GOL, None, r"\bmongo\.(?:Connect|NewClient)\s*\("),
        (Engine::Redis, TSJS, None, r"\bnew\s+(?:IORedis|Redis)(?:\.Cluster)?\s*\(|\bcreateClient\s*\("),
        (Engine::Redis, PY, None, r"\b(?:redis\.(?:Redis|StrictRedis|from_url)|Redis(?:\.from_url)?)\s*\("),
        (Engine::Redis, GOL, None, r"\bredis\.New(?:Client|ClusterClient)\s*\("),
        (Engine::Kafka, TSJS, None, r"\bnew\s+Kafka\s*\("),
        (Engine::Kafka, PY, None, r"\b(?:AIO)?Kafka(?:Producer|Consumer)\s*\(|\bProducer\s*\("),
        (Engine::Kafka, GOL, None, r"\bkafka\.New(?:Writer|Reader)\s*\(|&kafka\.(?:Writer|Reader)\s*\{"),
        (Engine::Rabbitmq, TSJS, None, r#"\bamqp\.connect\s*\(|\bconnect\s*\(\s*['"`]amqps?:"#),
        (Engine::Rabbitmq, PY, None, r"\bpika\.BlockingConnection\s*\(|\bconnect_robust\s*\("),
        (Engine::Rabbitmq, GOL, None, r"\bamqp\.Dial\s*\("),
        (Engine::Dynamodb, TSJS, None, r"\bnew\s+DynamoDB(?:Client)?\s*\(|DynamoDBDocumentClient\.from\s*\("),
        (Engine::Dynamodb, PY, None, r#"\bboto3\.(?:resource|client)\s*\(\s*['"]dynamodb['"]"#),
        (Engine::Elasticsearch, TSJS, Some("@elastic/elasticsearch"), r"\bnew\s+Client\s*\("),
        (Engine::Elasticsearch, PY, None, r"\bElasticsearch\s*\("),
    ];
    list.into_iter().filter_map(|(engine, langs, module, p)| Regex::new(p).ok().map(|re| Maker { engine, langs, module, re })).collect()
});

/// The code that makes a client of a library that can serve more than one engine.
static LIBRARY_MAKERS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        ("@prisma/client", r"\bnew\s+PrismaClient\s*\("),
        ("sequelize", r"\bnew\s+Sequelize\s*\("),
        ("typeorm", r"\bnew\s+DataSource\s*\(|\bcreateConnection\s*\("),
        ("knex", r"\bknex\s*\(\s*\{"),
        ("drizzle-orm", r"\bdrizzle\s*\("),
        ("sqlalchemy", r"\bcreate_(?:async_)?engine\s*\("),
        ("bullmq", r"\bnew\s+(?:Queue|Worker)\s*\("),
        ("bull", r"\bnew\s+Queue\s*\("),
        ("celery", r"\bCelery\s*\("),
        ("rq", r"\bQueue\s*\("),
    ]
    .into_iter()
    .filter_map(|(m, p)| Regex::new(p).ok().map(|r| (m, r)))
    .collect()
});

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RawTable {
    name: String,
    columns: Vec<(String, String)>,
    file: String,
    line: u32,
}

/// Estimated bytes of one value of a column type.
pub fn column_bytes(ty: &str) -> f64 {
    let lower = ty.to_lowercase();
    let t = lower.strip_suffix('?').unwrap_or(&lower).trim();
    if t.ends_with("[]") && !t.starts_with("byte") {
        return 48.0;
    }
    let n: Option<f64> = re!(r"\(\s*(\d+)").captures(t).and_then(|c| c[1].parse().ok());
    if re!(r"^(?:big(?:int|serial|integer)|int8|long|int64|uint64|uint|int|bigautofield)$|^(?:bigint|bigserial)\b").is_match(t) {
        if t == "int" {
            return 4.0;
        }
        return 8.0;
    }
    if re!(r"^(?:small(?:int|serial|integer)|int2|int16|uint16|short)\b").is_match(t) {
        return 2.0;
    }
    if re!(r"^(?:tinyint|int8_t|byte)\b").is_match(t) {
        return 1.0;
    }
    if re!(r"^(?:int|integer|serial|int4|mediumint|int32|uint32|autofield)\b").is_match(t) {
        return 4.0;
    }
    if re!(r"^(?:bool|boolean|bit)\b").is_match(t) {
        return 1.0;
    }
    if re!(r"^uuid\b").is_match(t) {
        return 16.0;
    }
    if re!(r"^(?:timestamp|timestamptz|datetime|date-?time|instant|local-?date-?time|offset-?date-?time|zoned-?date-?time|time\.time|\*time\.time)").is_match(t) {
        return 8.0;
    }
    if re!(r"^(?:date|localdate)\b").is_match(t) {
        return 4.0;
    }
    if re!(r"^time\b").is_match(t) {
        return 8.0;
    }
    if re!(r"^(?:numeric|decimal|money|bigdecimal)\b").is_match(t) {
        return 16.0;
    }
    if re!(r"^(?:double|float8|float64)\b").is_match(t) {
        return 8.0;
    }
    if re!(r"^(?:real|float4|float32|float)\b").is_match(t) {
        return 4.0;
    }
    if let Some(n) = n {
        if re!(r"^(?:char|character|nchar|bpchar)\s*\(").is_match(t) {
            return n.min(255.0) + 1.0;
        }
        if re!(r"^(?:varchar|character varying|nvarchar|varchar2|string)\s*\(").is_match(t) {
            return js_round(n.min(255.0) / 2.0) + 2.0;
        }
    }
    if re!(r"^(?:text|string|varchar|character varying|citext|clob|tinytext|mediumtext|longtext|str|nvarchar|char)\b").is_match(t) {
        return 48.0;
    }
    if re!(r"^(?:jsonb?|map|dict|object|hstore)\b").is_match(t) {
        return 256.0;
    }
    if re!(r"^(?:bytea|blob|binary|varbinary|bytes|longblob|mediumblob|byte\[\]|\[\]byte|largebinary)").is_match(t) {
        return 512.0;
    }
    if re!(r"^enum\b").is_match(t) {
        return 4.0;
    }
    16.0
}

fn overhead(engine: Engine) -> f64 {
    match engine {
        Engine::Mysql => 20.0,
        Engine::Mongodb => 40.0,
        _ => 24.0,
    }
}

fn to_table(raw: &RawTable, engine: Engine) -> Table {
    let columns: Vec<Column> = raw.columns.iter().map(|(name, ty)| Column { name: name.clone(), ty: ty.clone(), bytes: column_bytes(ty) }).collect();
    let mut row_bytes = overhead(engine) + columns.iter().map(|c| c.bytes).sum::<f64>();
    if engine == Engine::Mongodb {
        row_bytes += columns.iter().map(|c| c.name.encode_utf16().count() as f64).sum::<f64>();
    }
    Table { name: raw.name.clone(), columns, row_bytes, file: raw.file.clone(), line: raw.line }
}

/// "OrderItem" gives "order_item".
fn snake(name: &str) -> String {
    let a = re!(r"([a-z0-9])([A-Z])").replace_all(name, "${1}_${2}");
    re!(r"([A-Z])([A-Z][a-z])").replace_all(&a, "${1}_${2}").to_lowercase()
}

/// The table name that gorm gives a struct: "OrderItem" gives "order_items".
fn plural(name: &str) -> String {
    if re!(r"(?:s|x|z|ch|sh)$").is_match(name) {
        return format!("{name}es");
    }
    if re!(r"[^aeiou]y$").is_match(name) {
        return format!("{}ies", &name[..name.len() - 1]);
    }
    format!("{name}s")
}

/// All nodes of a tree, depth first. `f` returns false to skip the children of a node.
fn visit(root: Node<'_>, f: &mut dyn FnMut(Node<'_>) -> bool) {
    let mut cursor = root.walk();
    let mut depth = 0usize;
    'walk: loop {
        let node = cursor.node();
        if f(node) && depth < 800 && cursor.goto_first_child() {
            depth += 1;
            continue;
        }
        loop {
            if cursor.goto_next_sibling() {
                continue 'walk;
            }
            if depth == 0 || !cursor.goto_parent() {
                break 'walk;
            }
            depth -= 1;
        }
    }
}

fn children<'t>(node: Node<'t>) -> Vec<Node<'t>> {
    let mut cursor = node.walk();
    node.children(&mut cursor).collect()
}

const PY_TYPES: &[(&str, &str)] = &[
    ("int", "integer"),
    ("str", "string"),
    ("bool", "boolean"),
    ("float", "float"),
    ("datetime", "timestamp"),
    ("date", "date"),
    ("Decimal", "numeric"),
    ("dict", "json"),
    ("bytes", "bytes"),
    ("UUID", "uuid"),
];

const DJANGO: &[(&str, &str)] = &[
    ("AutoField", "integer"),
    ("BigAutoField", "bigint"),
    ("SmallAutoField", "smallint"),
    ("IntegerField", "integer"),
    ("PositiveIntegerField", "integer"),
    ("BigIntegerField", "bigint"),
    ("PositiveBigIntegerField", "bigint"),
    ("SmallIntegerField", "smallint"),
    ("PositiveSmallIntegerField", "smallint"),
    ("BooleanField", "boolean"),
    ("NullBooleanField", "boolean"),
    ("TextField", "text"),
    ("DateTimeField", "timestamp"),
    ("DateField", "date"),
    ("TimeField", "time"),
    ("DurationField", "bigint"),
    ("DecimalField", "numeric"),
    ("FloatField", "double precision"),
    ("UUIDField", "uuid"),
    ("JSONField", "jsonb"),
    ("BinaryField", "bytea"),
    ("ForeignKey", "bigint"),
    ("OneToOneField", "bigint"),
];

/// The first top-level assignment `name = value` of a Python statement list: (name, assignment node).
fn py_assignments<'t>(body: Node<'t>) -> Vec<Node<'t>> {
    children(body)
        .into_iter()
        .filter(|n| n.kind() == "expression_statement")
        .filter_map(|n| children(n).into_iter().find(|c| c.kind() == "assignment"))
        .collect()
}

/// SQLAlchemy models (__tablename__ and Column or mapped_column) and Django models.
fn python_tables(src: &Source) -> Vec<RawTable> {
    let Some(tree) = &src.tree else { return Vec::new() };
    let text = |n: Option<Node>| n.map_or("", |n| text_of(&src.text, n));
    let mut out = Vec::new();
    for cls in children(tree.root_node()).into_iter().filter(|n| n.kind() == "class_definition") {
        let Some(body) = cls.child_by_field_name("body") else { continue };
        let bases = text(cls.child_by_field_name("superclasses"));
        let class_name = text(cls.child_by_field_name("name"));
        let assigns = py_assignments(body);
        let table_name = assigns
            .iter()
            .find_map(|a| (text(a.child_by_field_name("left")) == "__tablename__").then(|| unquote_string(text(a.child_by_field_name("right")))))
            .filter(|n| !n.is_empty());
        let django = re!(r"\bmodels\.Model\b|\(\s*Model\s*\)").is_match(bases);
        if table_name.is_none() && !django {
            continue;
        }
        let mut columns: Vec<(String, String)> = Vec::new();
        for a in &assigns {
            let name = text(a.child_by_field_name("left"));
            let Some(value) = a.child_by_field_name("right") else { continue };
            if value.kind() != "call" || name.starts_with("__") {
                continue;
            }
            let callee: String = text(value.child_by_field_name("function")).split_whitespace().collect();
            let (args, kwargs) = py_args(src, value);
            if table_name.is_some() && re!(r"(?:^|\.)(?:Column|mapped_column)$").is_match(&callee) {
                let type_arg = args.iter().find(|x| x.kind() != "string" && !text_of(&src.text, **x).contains("ForeignKey"));
                let mut ty = type_arg.map_or(String::new(), |x| text_of(&src.text, *x).to_owned());
                if ty.is_empty() {
                    let annot = re!(r"Mapped\[\s*(?:Optional\[)?\s*([\w.]+)").captures(text(a.child_by_field_name("type"))).map(|c| c[1].to_owned());
                    ty = match annot {
                        Some(an) => {
                            let last = an.rsplit('.').next().unwrap_or(&an).to_owned();
                            PY_TYPES.iter().find(|(k, _)| *k == last).map_or(an.clone(), |(_, v)| (*v).to_owned())
                        }
                        None => "string".to_owned(),
                    };
                }
                let col = kwargs.iter().find(|(k, _)| k == "name").map_or_else(|| name.to_owned(), |(_, v)| unquote_string(v));
                columns.push((col, ty));
            } else if django {
                let field = callee.rsplit('.').next().unwrap_or("").to_owned();
                if !(field.ends_with("Field") || field == "ForeignKey") || field == "ManyToManyField" {
                    continue;
                }
                let ty = match DJANGO.iter().find(|(k, _)| *k == field) {
                    Some((_, v)) => (*v).to_owned(),
                    None => {
                        let max = kwargs.iter().find(|(k, _)| k == "max_length").map(|(_, v)| v.clone());
                        let width = match field.as_str() {
                            "EmailField" => Some("254".to_owned()),
                            "SlugField" => Some("50".to_owned()),
                            "URLField" => Some("200".to_owned()),
                            _ => None,
                        };
                        format!("varchar({})", max.or(width).unwrap_or_else(|| "255".to_owned()))
                    }
                };
                let col = if field == "ForeignKey" || field == "OneToOneField" { format!("{name}_id") } else { name.to_owned() };
                columns.push((col, ty));
            }
        }
        if django && !columns.iter().any(|c| c.0 == "id") {
            columns.insert(0, ("id".to_owned(), "bigint".to_owned()));
        }
        let meta = re!(r#"db_table\s*=\s*['"]([^'"]+)['"]"#).captures(text_of(&src.text, body)).map(|c| c[1].to_owned());
        let app = match base_of(dir_of(&src.path)) {
            "" => "app",
            other => other,
        };
        out.push(RawTable {
            name: table_name.or(meta).unwrap_or_else(|| format!("{app}_{}", class_name.to_lowercase())),
            columns,
            file: src.path.clone(),
            line: src.line_at(cls.start_byte()),
        });
    }
    out
}

/// The positional arguments and the keyword arguments of a Python call.
fn py_args<'t>(src: &Source, call: Node<'t>) -> (Vec<Node<'t>>, Vec<(String, String)>) {
    let mut args = Vec::new();
    let mut kwargs = Vec::new();
    let Some(list) = call.child_by_field_name("arguments") else { return (args, kwargs) };
    if list.kind() != "argument_list" {
        return (args, kwargs);
    }
    for c in children(list) {
        match c.kind() {
            "(" | ")" | "," | "comment" => {}
            "keyword_argument" => {
                let name = c.child_by_field_name("name").map_or("", |n| text_of(&src.text, n));
                let value = c.child_by_field_name("value").map_or("", |n| text_of(&src.text, n));
                kwargs.push((name.to_owned(), value.to_owned()));
            }
            _ => args.push(c),
        }
    }
    (args, kwargs)
}

const JAVA_TYPES: &[(&str, &str)] = &[
    (r"^(?:Long|long)$", "bigint"),
    (r"^(?:Integer|int)$", "integer"),
    (r"^(?:Short|short)$", "smallint"),
    (r"^(?:Boolean|boolean)$", "boolean"),
    (r"^UUID$", "uuid"),
    (r"^(?:Instant|LocalDateTime|OffsetDateTime|ZonedDateTime|Date|Timestamp)$", "timestamp"),
    (r"^LocalDate$", "date"),
    (r"^BigDecimal$", "numeric"),
    (r"^(?:Double|double)$", "double"),
    (r"^(?:Float|float)$", "real"),
    (r"^byte\s*\[\s*\]$", "bytea"),
];

static JAVA_TYPE_RES: LazyLock<Vec<(Regex, &'static str)>> =
    LazyLock::new(|| JAVA_TYPES.iter().filter_map(|(p, t)| Regex::new(p).ok().map(|r| (r, *t))).collect());

/// JPA entities: @Entity classes and their fields.
fn jpa_tables(src: &Source) -> Vec<RawTable> {
    let Some(tree) = &src.tree else { return Vec::new() };
    let mut out = Vec::new();
    visit(tree.root_node(), &mut |cls| {
        if cls.kind() != "class_declaration" {
            return true;
        }
        let mods = children(cls).into_iter().find(|c| c.kind() == "modifiers").map_or("", |m| text_of(&src.text, m));
        if !re!(r"@Entity\b").is_match(mods) {
            return true;
        }
        let class_name = cls.child_by_field_name("name").map_or("", |n| text_of(&src.text, n));
        let table_name = re!(r#"@Table\s*\([^)]*\bname\s*=\s*"([^"]+)""#).captures(mods).map_or_else(|| snake(class_name), |c| c[1].to_owned());
        let mut columns: Vec<(String, String)> = Vec::new();
        let fields = cls.child_by_field_name("body").map(children).unwrap_or_default();
        for f in fields.into_iter().filter(|f| f.kind() == "field_declaration") {
            let kids = children(f);
            let fmods = kids.iter().find(|c| c.kind() == "modifiers").map_or("", |m| text_of(&src.text, *m));
            if re!(r"\bstatic\b|@Transient\b|@OneToMany\b|@ManyToMany\b").is_match(fmods) {
                continue;
            }
            let Some(decl) = kids.iter().find(|c| c.kind() == "variable_declarator") else { continue };
            let field = decl.child_by_field_name("name").map_or("", |n| text_of(&src.text, n));
            let ty: String = f.child_by_field_name("type").map_or("", |n| text_of(&src.text, n)).split_whitespace().collect();
            let col_name = re!(r#"@Column\s*\([^)]*\bname\s*=\s*"([^"]+)""#).captures(fmods).map(|c| c[1].to_owned());
            if re!(r"@(?:ManyToOne|OneToOne)\b").is_match(fmods) {
                columns.push((col_name.unwrap_or_else(|| format!("{}_id", snake(field))), "bigint".to_owned()));
                continue;
            }
            let mut sql_type = JAVA_TYPE_RES.iter().find(|(r, _)| r.is_match(&ty)).map(|(_, t)| (*t).to_owned());
            if sql_type.is_none() && ty == "String" {
                let len = re!(r"@Column\s*\([^)]*\blength\s*=\s*(\d+)").captures(fmods).map(|c| c[1].to_owned());
                sql_type = Some(if re!(r"@Lob\b").is_match(fmods) { "text".to_owned() } else { format!("varchar({})", len.unwrap_or_else(|| "255".to_owned())) });
            }
            if sql_type.is_none() && re!(r"@Enumerated\b").is_match(fmods) {
                sql_type = Some("varchar(255)".to_owned());
            }
            columns.push((col_name.unwrap_or_else(|| snake(field)), sql_type.unwrap_or(ty)));
        }
        out.push(RawTable { name: table_name, columns, file: src.path.clone(), line: src.line_at(cls.start_byte()) });
        false
    });
    out
}

const GO_TYPES: &[(&str, &str)] = &[
    ("int", "bigint"),
    ("int64", "bigint"),
    ("uint", "bigint"),
    ("uint64", "bigint"),
    ("int32", "integer"),
    ("uint32", "integer"),
    ("int16", "smallint"),
    ("uint16", "smallint"),
    ("bool", "boolean"),
    ("time.Time", "timestamp"),
    ("*time.Time", "timestamp"),
    ("gorm.DeletedAt", "timestamp"),
    ("float64", "double"),
    ("float32", "real"),
    ("[]byte", "bytea"),
    ("uuid.UUID", "uuid"),
    ("datatypes.JSON", "jsonb"),
];

/// Go structs with gorm tags, or with gorm.Model.
fn gorm_tables(src: &Source) -> Vec<RawTable> {
    let Some(tree) = &src.tree else { return Vec::new() };
    let text = |n: Option<Node>| n.map_or("", |n| text_of(&src.text, n));
    let mut out = Vec::new();
    for decl in children(tree.root_node()).into_iter().filter(|n| n.kind() == "type_declaration") {
        for spec in children(decl).into_iter().filter(|n| n.kind() == "type_spec") {
            let Some(st) = spec.child_by_field_name("type").filter(|t| t.kind() == "struct_type") else { continue };
            let Some(body) = children(st).into_iter().find(|c| c.kind() == "field_declaration_list") else { continue };
            if !re!(r#"gorm[:."]"#).is_match(text_of(&src.text, body)) {
                continue;
            }
            let name = text(spec.child_by_field_name("name"));
            let mut columns: Vec<(String, String)> = Vec::new();
            for field in children(body).into_iter().filter(|c| c.kind() == "field_declaration") {
                let mut names: Vec<&str> = Vec::new();
                let mut cursor = field.walk();
                for n in field.children_by_field_name("name", &mut cursor) {
                    names.push(text_of(&src.text, n));
                }
                let field_name = names.first().copied().unwrap_or("");
                let tag = text(field.child_by_field_name("tag"));
                let ty: String = text(field.child_by_field_name("type")).split_whitespace().collect();
                if tag.contains("gorm:\"-\"") {
                    continue;
                }
                if field_name.is_empty() && ty == "gorm.Model" {
                    for (n, t) in [("id", "bigint"), ("created_at", "timestamp"), ("updated_at", "timestamp"), ("deleted_at", "timestamp")] {
                        columns.push((n.to_owned(), t.to_owned()));
                    }
                    continue;
                }
                if field_name.is_empty() {
                    continue;
                }
                let mut sql_type = GO_TYPES.iter().find(|(k, _)| *k == ty).map(|(_, v)| (*v).to_owned());
                if sql_type.is_none() && (ty == "string" || ty == "*string") {
                    sql_type = Some(match re!(r"size:(\d+)").captures(tag) {
                        Some(s) => format!("varchar({})", &s[1]),
                        None => "text".to_owned(),
                    });
                }
                let Some(sql_type) = sql_type else { continue };
                let column = re!(r"column:(\w+)").captures(tag).map_or_else(|| snake(field_name), |c| c[1].to_owned());
                columns.push((column, sql_type));
            }
            let custom = Regex::new(&format!(
                r#"func\s*\(\s*\w*\s*\*?{}\s*\)\s*TableName\s*\(\s*\)\s*string\s*\{{\s*return\s*"([^"]+)""#,
                regex::escape(name)
            ))
            .ok()
            .and_then(|r| r.captures(&src.code).map(|c| c[1].to_owned()));
            out.push(RawTable { name: custom.unwrap_or_else(|| plural(&snake(name))), columns, file: src.path.clone(), line: src.line_at(spec.start_byte()) });
        }
    }
    out
}

struct Found {
    sql: Vec<RawTable>,
    prisma: Vec<RawTable>,
    models: Vec<RawTable>,
}

/// The tables of the project: SQL files, Prisma schemas and model classes.
fn find_tables(repo: &Repo) -> Found {
    let from_model = |model: &SchemaModel| -> Vec<RawTable> {
        let mut tables: Vec<_> = model.values().collect();
        tables.sort_by(|a, b| a.path.cmp(&b.path).then(a.start.cmp(&b.start)));
        tables
            .into_iter()
            .map(|t| RawTable {
                name: t.name.clone(),
                columns: t.columns.iter().map(|c| (c.name.clone(), c.ty.clone())).collect(),
                file: t.path.clone(),
                line: t.start,
            })
            .collect()
    };
    let mut sql_model = SchemaModel::new();
    let mut prisma_model = SchemaModel::new();
    for (path, body) in &repo.files {
        if path.ends_with(".sql") {
            read_sql(&mut sql_model, path, body);
        } else if path.ends_with(".prisma") {
            read_prisma(&mut prisma_model, path, body);
        }
    }
    let mut models = Vec::new();
    for src in &repo.sources {
        match src.lang {
            CodeLanguage::Python => models.extend(python_tables(src)),
            CodeLanguage::Java => models.extend(jpa_tables(src)),
            CodeLanguage::Go => models.extend(gorm_tables(src)),
            _ => {}
        }
    }
    Found { sql: from_model(&sql_model), prisma: from_model(&prisma_model), models }
}

// ---------------------------------------------------------------------------
// Purposes
// ---------------------------------------------------------------------------

fn uniq(list: &[String]) -> Vec<&str> {
    let mut seen = HashSet::new();
    list.iter().map(String::as_str).filter(|s| seen.insert(*s)).collect()
}

fn names(list: &[String]) -> String {
    let u = uniq(list);
    match u.len() {
        0 => String::new(),
        1 => u[0].to_owned(),
        n if n > 6 => format!("{} and {} more", u[..5].join(", "), n - 5),
        n => format!("{} and {}", u[..n - 1].join(", "), u[n - 1]),
    }
}

/// "the table orders" or "the tables orders and payments".
fn named(one: &str, many: &str, list: &[String]) -> String {
    format!("{} {}", if uniq(list).len() == 1 { one } else { many }, names(list))
}

fn captures(sources: &[&Source], re: &Regex) -> Vec<String> {
    let mut out = Vec::new();
    for src in sources {
        for m in re.captures_iter(&src.code) {
            if let Some(hit) = m.iter().skip(1).flatten().map(|g| g.as_str()).find(|g| !g.is_empty()) {
                out.push(hit.to_owned());
            }
        }
    }
    out
}

fn redis_purpose(repo: &Repo, sources: &[&Source], celery_broker: bool) -> String {
    let mut parts: Vec<String> = Vec::new();
    let cache = sources.iter().any(|s| {
        re!(r#"\.(?:setex|setEx|SetEX|SetEx|expire|Expire|psetex)\s*\(|['"]EX['"]|\{\s*EX\s*:|\bex\s*=\s*\d|\.Set\([^)\n]*time\.(?:Second|Minute|Hour)"#).is_match(&s.code)
    });
    if cache {
        parts.push("a cache".to_owned());
    }
    let queue_sources: Vec<&Source> = repo.sources.iter().filter(|s| ["bull", "bullmq", "rq"].iter().any(|lib| repo.imports(s, lib))).collect();
    let mut queues = captures(&queue_sources, re!(r#"\b(?:new\s+)?Queue\s*\(\s*['"`]([\w:.-]+)['"`]"#));
    if celery_broker {
        queues.push("celery".to_owned());
    }
    if !queues.is_empty() {
        parts.push(format!("the {} {}", names(&queues), if uniq(&queues).len() > 1 { "queues" } else { "queue" }));
    } else if sources.iter().any(|s| {
        re!(r"\.(?:lpush|rpush|brpop|blpop|xadd|xreadgroup|lPush|rPush|brPop|blPop|xAdd|xReadGroup|LPush|RPush|BRPop|BLPop|XAdd|XReadGroup)\s*\(").is_match(&s.code)
    }) {
        parts.push("a queue".to_owned());
    }
    if parts.is_empty() && sources.iter().any(|s| re!(r"\.(?:publish|subscribe|Publish|Subscribe)\s*\(").is_match(&s.code)) {
        parts.push("messages".to_owned());
    }
    if parts.is_empty() { "keys and values".to_owned() } else { parts.join(" and ") }
}

fn purpose_of(repo: &Repo, engine: Engine, tables: &[Table], sources: &[&Source], celery: bool) -> String {
    match engine {
        Engine::Redis => redis_purpose(repo, sources, celery),
        Engine::Mongodb => {
            let mut list: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();
            list.extend(captures(sources, re!(r#"\.collection\s*\(\s*['"`]([\w.-]+)['"`]"#)));
            list.extend(captures(sources, re!(r#"\bmodel\s*\(\s*['"`]([\w.-]+)['"`]"#)));
            if list.is_empty() { "documents".to_owned() } else { named("the collection", "the collections", &list) }
        }
        Engine::Kafka => {
            let list = captures(sources, re!(r#"\btopics?\s*[:=]\s*\[?\s*['"`]([\w.-]+)['"`]|\bTopic\s*:\s*"([\w.-]+)""#));
            if list.is_empty() { "events".to_owned() } else { named("the topic", "the topics", &list) }
        }
        Engine::Rabbitmq => {
            let list = captures(sources, re!(r#"\b(?:assertQueue|sendToQueue|QueueDeclare)\s*\(\s*['"`]([\w.-]+)['"`]|queue_declare\([^)]*queue\s*=\s*['"]([\w.-]+)"#));
            if list.is_empty() {
                return "messages".to_owned();
            }
            format!("the {} {}", names(&list), if uniq(&list).len() > 1 { "queues" } else { "queue" })
        }
        Engine::Dynamodb => {
            let list = captures(sources, re!(r#"\bTableName\s*:\s*['"`]([\w.-]+)['"`]|\.Table\s*\(\s*['"]([\w.-]+)['"]"#));
            if list.is_empty() { "items".to_owned() } else { named("the table", "the tables", &list) }
        }
        Engine::Elasticsearch => {
            let list = captures(sources, re!(r#"\bindex\s*[:=]\s*['"`]([\w.-]+)['"`]"#));
            if list.is_empty() { "search data".to_owned() } else { named("the index", "the indexes", &list) }
        }
        _ => {
            let list: Vec<String> = tables.iter().map(|t| t.name.clone()).collect();
            if list.is_empty() { "the data of the app".to_owned() } else { named("the table", "the tables", &list) }
        }
    }
}

// ---------------------------------------------------------------------------
// The stores
// ---------------------------------------------------------------------------

struct Candidate {
    client: String,
    dep: Option<Dep>,
    modules: BTreeSet<String>,
    deps: HashSet<String>,
}

/// The engine of an ORM from the code and the config: a URL, a Django ENGINE, a dialect.
fn orm_engine(repo: &Repo) -> Option<Engine> {
    for (path, body) in &repo.files {
        if (base_of(path) == "settings.py" || path.contains("settings"))
            && let Some(m) = re!(r#"['"]ENGINE['"]\s*:\s*['"]django\.db\.backends\.(\w+)"#).captures(body) {
                let e = &m[1];
                if e.starts_with("postgres") {
                    return Some(Engine::Postgres);
                }
                if e == "mysql" {
                    return Some(Engine::Mysql);
                }
                return Some(if e == "sqlite3" { Engine::Sqlite } else { Engine::Other });
            }
    }
    for src in &repo.sources {
        let m = re!(r#"\bcreate_(?:async_)?engine\s*\(\s*['"]([\w+]+):"#)
            .captures(&src.code)
            .or_else(|| re!(r#"\b(?:type|dialect|client)\s*:\s*['"`](postgres(?:ql)?|pg|mysql2?|mariadb|sqlite3?|better-sqlite3)['"`]"#).captures(&src.code));
        let Some(m) = m else { continue };
        let v = m[1].to_lowercase();
        if v.starts_with("postgres") || v.starts_with("pg") {
            return Some(Engine::Postgres);
        }
        if v.starts_with("mysql") || v.starts_with("mariadb") {
            return Some(Engine::Mysql);
        }
        if v.contains("sqlite") {
            return Some(Engine::Sqlite);
        }
    }
    None
}

/// Libraries that use a store but are not its client, when the project has no other client.
fn user_of_store(name: &str) -> Option<(Engine, &'static str)> {
    match name {
        "bullmq" => Some((Engine::Redis, "bullmq")),
        "bull" => Some((Engine::Redis, "bull")),
        "rq" => Some((Engine::Redis, "rq")),
        _ => None,
    }
}

fn label(display: &str, version: &str) -> String {
    format!("{display} {}", major_minor(version)).trim().to_owned()
}

/// The data stores of the project, with the signs of their use for the parts.
pub fn find_data(repo: &Repo, pools: &[PoolFact]) -> Vec<StoreFact> {
    let mut by_engine: Vec<(Engine, Candidate)> = Vec::new();
    let prisma = prisma_provider(repo);
    let orm = orm_engine(repo);
    let mut celery: Option<Engine> = None;

    fn add(by_engine: &mut Vec<(Engine, Candidate)>, engine: Engine, client: String, dep: Option<Dep>, module: Option<&str>, dep_name: Option<&str>) {
        let pos = match by_engine.iter().position(|(e, _)| *e == engine) {
            Some(p) => p,
            None => {
                by_engine.push((engine, Candidate { client, dep, modules: BTreeSet::new(), deps: HashSet::new() }));
                by_engine.len() - 1
            }
        };
        let c = &mut by_engine[pos].1;
        if let Some(m) = module {
            c.modules.insert(m.to_owned());
        }
        if let Some(d) = dep_name {
            c.deps.insert(d.to_owned());
        }
    }

    let mut orm_deps: Vec<(Dep, Client)> = Vec::new();
    let mut later: Vec<(Engine, Dep, &'static str, String)> = Vec::new();
    let mut manifests: Vec<&super::manifest::Manifest> = repo.manifests.iter().collect();
    manifests.sort_by(|a, b| a.file.split('/').count().cmp(&b.file.split('/').count()).then(a.file.cmp(&b.file)));
    for m in manifests {
        for dep in m.deps.iter() {
            if m.kind == ManifestKind::Python && dep.name == "celery" {
                let amqp = repo.sources.iter().any(|s| s.lang == CodeLanguage::Python && re!(r"amqps?://").is_match(&s.code));
                let engine = if amqp { Engine::Rabbitmq } else { Engine::Redis };
                celery = Some(engine);
                later.push((engine, dep.clone(), "celery", "celery".to_owned()));
                continue;
            }
            if m.kind == ManifestKind::Python && dep.name == "boto3" {
                if repo.sources.iter().any(|s| s.lang == CodeLanguage::Python && re!(r#"['"]dynamodb['"]"#).is_match(&s.code)) {
                    add(&mut by_engine, Engine::Dynamodb, label("boto3", &dep.version), Some(dep.clone()), Some("boto3"), Some(&dep.name));
                }
                continue;
            }
            let user = if !matches!(m.kind, ManifestKind::Go | ManifestKind::Maven | ManifestKind::Gradle) { user_of_store(&dep.name) } else { None };
            if let Some((engine, module)) = user {
                later.push((engine, dep.clone(), module, dep.name.clone()));
                continue;
            }
            let Some(c) = client_of(m.kind, dep) else { continue };
            let lab = label(&c.display, &dep.version);
            match c.kind {
                Kind::Orm => orm_deps.push((dep.clone(), c)),
                Kind::Prisma => add(&mut by_engine, prisma.unwrap_or(Engine::Other), lab, Some(dep.clone()), Some(&c.module), Some(&dep.name)),
                Kind::Engine(e) => add(&mut by_engine, e, lab, Some(dep.clone()), Some(&c.module), Some(&dep.name)),
            }
        }
    }
    // A queue library uses the store of a client library, or gives the store its name.
    for (engine, dep, module, display) in later {
        add(&mut by_engine, engine, label(&display, &dep.version), Some(dep.clone()), Some(module), Some(&dep.name));
    }
    // An ORM with no driver in the dependencies: the engine comes from the code or the config.
    for (dep, c) in orm_deps {
        let engine = orm.or_else(|| SQL.iter().copied().find(|e| by_engine.iter().any(|(x, _)| x == e))).unwrap_or(Engine::Other);
        add(&mut by_engine, engine, label(&c.display, &dep.version), Some(dep.clone()), Some(&c.module), Some(&dep.name));
    }
    // The Python sqlite3 module needs no dependency.
    let sqlite_use = repo.sources.iter().any(|s| s.lang == CodeLanguage::Python && re!(r"(?m)^\s*import\s+sqlite3\b").is_match(&s.code));
    if sqlite_use && !by_engine.iter().any(|(e, _)| *e == Engine::Sqlite) {
        add(&mut by_engine, Engine::Sqlite, "sqlite3".to_owned(), None, Some("sqlite3"), None);
    }

    let tables = find_tables(repo);
    let raw_sql: Vec<RawTable> = tables.sql.iter().chain(tables.models.iter()).cloned().collect();
    let has = |by: &[(Engine, Candidate)], e: Engine| by.iter().any(|(x, _)| *x == e);
    let needs_sql = !raw_sql.is_empty() || (!tables.prisma.is_empty() && prisma != Some(Engine::Mongodb));
    let sql_target: Option<Engine> = SQL.iter().copied().find(|e| has(&by_engine, *e)).or(if needs_sql { Some(Engine::Other) } else { None });
    if sql_target == Some(Engine::Other) && !has(&by_engine, Engine::Other) {
        add(&mut by_engine, Engine::Other, "schema only".to_owned(), None, None, None);
    }
    let mut prisma_target: Option<Engine> = None;
    if !tables.prisma.is_empty() {
        if prisma == Some(Engine::Mongodb) && !has(&by_engine, Engine::Mongodb) {
            add(&mut by_engine, Engine::Mongodb, "prisma".to_owned(), None, Some("@prisma/client"), None);
        }
        prisma_target = match prisma {
            Some(p) if has(&by_engine, p) => Some(p),
            _ => sql_target,
        };
    }

    let mut out = Vec::new();
    for engine in ENGINE_ORDER {
        let Some((_, c)) = by_engine.iter().find(|(e, _)| *e == engine) else { continue };
        let users: Vec<&Source> = repo.sources.iter().filter(|s| c.modules.iter().any(|m| repo.imports(s, m))).collect();
        let mut files: HashSet<String> = users.iter().map(|u| u.path.clone()).collect();
        let mut made: Option<(String, u32)> = None;
        for src in &repo.sources {
            for maker in MAKERS.iter() {
                if maker.engine != engine || !maker.langs.contains(&src.lang) {
                    continue;
                }
                if let Some(module) = maker.module
                    && !repo.imports(src, module) {
                        continue;
                    }
                if maker.module.is_none() && matches!(src.lang, CodeLanguage::Ts | CodeLanguage::Js) && !users.iter().any(|u| u.path == src.path) {
                    continue;
                }
                let Some(at) = maker.re.find(&src.code) else { continue };
                files.insert(src.path.clone());
                made.get_or_insert((src.path.clone(), src.line_at(at.start())));
            }
            for (module, re) in LIBRARY_MAKERS.iter() {
                if !c.modules.contains(*module) || !repo.imports(src, module) {
                    continue;
                }
                let Some(at) = re.find(&src.code) else { continue };
                files.insert(src.path.clone());
                made.get_or_insert((src.path.clone(), src.line_at(at.start())));
            }
        }
        let mut raw: Vec<&RawTable> = Vec::new();
        if Some(engine) == prisma_target {
            raw.extend(tables.prisma.iter());
        }
        if Some(engine) == sql_target {
            raw.extend(raw_sql.iter());
        }
        let mut seen = HashSet::new();
        let mut list: Vec<Table> = Vec::new();
        for t in &raw {
            if seen.insert(t.name.to_lowercase()) {
                list.push(to_table(t, engine));
            }
        }
        let (file, line) = made
            .or_else(|| c.dep.as_ref().map(|d| (d.file.clone(), d.line)))
            .or_else(|| raw.first().map(|t| (t.file.clone(), t.line)))
            .unwrap_or_else(|| (String::new(), 0));
        // A database pool with no known engine (a URL from the env) belongs to the SQL store.
        let sized = pools.iter().find(|p| {
            p.pool.size.is_some() && (p.engine == Some(engine) || (p.engine.is_none() && p.pool.kind == crate::gauge::types::PoolKind::DbPool && Some(engine) == sql_target))
        });
        let store = DataStore {
            engine,
            client: c.client.clone(),
            pool: sized.and_then(|p| p.pool.size),
            purpose: purpose_of(repo, engine, &list, &users, celery == Some(engine)),
            file,
            line,
            tables: list,
        };
        out.push(StoreFact { store, modules: c.modules.clone(), files, deps: c.deps.clone() });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bytes_of_types() {
        for (ty, bytes) in [
            ("UUID", 16.0),
            ("VARCHAR(20)", 12.0),
            ("varchar(120)", 62.0),
            ("varchar(255)", 130.0),
            ("INTEGER", 4.0),
            ("TIMESTAMPTZ", 8.0),
            ("bigint", 8.0),
            ("Int", 4.0),
            ("String", 48.0),
            ("Boolean", 1.0),
            ("DateTime", 8.0),
            ("text[]", 48.0),
            ("jsonb", 256.0),
            ("bytea", 512.0),
            ("numeric", 16.0),
            ("double precision", 8.0),
            ("char(3)", 4.0),
            ("string?", 48.0),
            ("something odd", 16.0),
            ("", 16.0),
        ] {
            assert_eq!(column_bytes(ty), bytes, "{ty}");
        }
    }

    #[test]
    fn names_of_things() {
        assert_eq!(snake("OrderItem"), "order_item");
        assert_eq!(snake("HTTPServer"), "http_server");
        assert_eq!(plural("order_item"), "order_items");
        assert_eq!(plural("category"), "categories");
        assert_eq!(plural("box"), "boxes");
        let l = |v: &[&str]| v.iter().map(|s| (*s).to_owned()).collect::<Vec<_>>();
        assert_eq!(names(&l(&["a", "b", "c"])), "a, b and c");
        assert_eq!(names(&l(&["a", "a"])), "a");
        assert_eq!(names(&l(&["a", "b", "c", "d", "e", "f", "g"])), "a, b, c, d, e and 2 more");
        assert_eq!(named("the table", "the tables", &l(&["x"])), "the table x");
        assert_eq!(named("the table", "the tables", &l(&["x", "y"])), "the tables x and y");
        assert_eq!(go_name("github.com/jackc/pgx/v5"), "pgx");
    }
}
