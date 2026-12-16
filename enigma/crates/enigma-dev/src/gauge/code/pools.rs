//! The threads and pools that the code and its config set: the event loop and the libuv pool of Node,
//! thread pools, process pools and server workers, database pools and HTTP agents (`pools.ts` of Rumi).
//!
//! A pool with no size in the code gets the default of its runtime, when Gauge knows the default.

use super::manifest::{flatten_yaml, is_compose, is_spring_config, plain_command, read_spring_config};
use super::repo::{Repo, calls, line_of, number_of, re};
use super::syntax::{Source, base_of, split_args};
use crate::gauge::types::{CodeLanguage, Engine, Pool, PoolKind, PoolUnit, Source as Origin};
use regex::Regex;

/// A pool and the data engine that it connects to, when it is a database pool.
#[derive(Debug, Clone)]
pub struct PoolFact {
    pub pool: Pool,
    pub engine: Option<Engine>,
}

fn pool(kind: PoolKind, name: &str, size: Option<u32>, default: Option<u32>, unit: PoolUnit, file: Option<&str>, line: u32) -> Pool {
    Pool {
        kind,
        name: name.to_owned(),
        size,
        default_size: Some(default),
        unit,
        file: file.map(str::to_owned),
        line,
        source: if size.is_some() { Origin::Code } else { Origin::Assumed },
    }
}

fn fact(pool: Pool, engine: Option<Engine>) -> PoolFact {
    PoolFact { pool, engine }
}

/// The value of a key in the arguments: "max: 20" or "max_workers=8".
fn arg(args: &str, key: &str) -> Option<String> {
    let re = Regex::new(&format!(r"\b{}\s*[:=]\s*([^,)}}\n]+)", regex::escape(key))).ok()?;
    re.captures(args).map(|m| m[1].trim().to_owned())
}

fn engine_of_url(text: &str) -> Option<Engine> {
    if re!(r"(?i)postgres").is_match(text) {
        Some(Engine::Postgres)
    } else if re!(r"(?i)mysql|mariadb").is_match(text) {
        Some(Engine::Mysql)
    } else if re!(r"(?i)sqlite").is_match(text) {
        Some(Engine::Sqlite)
    } else if re!(r"(?i)mongodb").is_match(text) {
        Some(Engine::Mongodb)
    } else {
        None
    }
}

fn is_js(src: &Source) -> bool {
    matches!(src.lang, CodeLanguage::Ts | CodeLanguage::Js)
}

fn node_pools(repo: &Repo) -> Vec<PoolFact> {
    let mut out = vec![fact(pool(PoolKind::EventLoop, "event loop", Some(1), Some(1), PoolUnit::Threads, None, 0), None)];
    let mut uv: Option<Pool> = None;
    let libuv = |size: u32, file: &str, line: u32| pool(PoolKind::Libuv, "libuv pool", Some(size), Some(4), PoolUnit::Threads, Some(file), line);
    for src in repo.sources.iter().filter(|s| is_js(s)) {
        for m in re!(r#"process\.env\.UV_THREADPOOL_SIZE\s*=\s*['"`]?(\d+)"#).captures_iter(&src.code) {
            if uv.is_none()
                && let Ok(n) = m[1].parse() {
                    uv = Some(libuv(n, &src.path, src.line_at(m.get(0).map_or(0, |g| g.start()))));
                }
        }
    }
    for d in &repo.dockerfiles {
        for e in &d.env {
            if e.name == "UV_THREADPOOL_SIZE" && !e.value.is_empty() && e.value.bytes().all(|b| b.is_ascii_digit()) && uv.is_none()
                && let Ok(n) = e.value.parse() {
                    uv = Some(libuv(n, &d.file, e.line));
                }
        }
    }
    for (path, text) in &repo.files {
        if base_of(path) != "package.json" && !is_compose(path) {
            continue;
        }
        if let Some(m) = re!(r#"UV_THREADPOOL_SIZE['"]?\s*[=:]\s*['"]?(\d+)"#).captures(text)
            && uv.is_none()
                && let Ok(n) = m[1].parse() {
                    uv = Some(libuv(n, path, line_of(text, m.get(0).map_or(0, |g| g.start()))));
                }
    }
    out.push(fact(uv.unwrap_or_else(|| pool(PoolKind::Libuv, "libuv pool", None, Some(4), PoolUnit::Threads, None, 0)), None));
    out
}

fn js_pools(repo: &Repo, src: &Source, prisma: Option<Engine>) -> Vec<PoolFact> {
    let mut out = Vec::new();
    let code = src.code.as_str();
    let size_of = |a: Option<String>| number_of(a.as_deref(), code);
    if repo.imports(src, "pg") {
        for (args, line) in calls(src, re!(r"\bnew\s+(?:pg\.)?Pool\s*(?:<[^>]*>)?\s*\(")) {
            out.push(fact(pool(PoolKind::DbPool, "pg pool", size_of(arg(&args, "max")), Some(10), PoolUnit::Connections, Some(&src.path), line), Some(Engine::Postgres)));
        }
    }
    if repo.imports(src, "mysql2") || repo.imports(src, "mysql") {
        for (args, line) in calls(src, re!(r"\bcreatePool\s*\(")) {
            out.push(fact(pool(PoolKind::DbPool, "mysql2 pool", size_of(arg(&args, "connectionLimit")), Some(10), PoolUnit::Connections, Some(&src.path), line), Some(Engine::Mysql)));
        }
    }
    if repo.imports(src, "mongodb") || repo.imports(src, "mongoose") {
        for (args, line) in calls(src, re!(r"\b(?:new\s+MongoClient|mongoose\.connect|mongoose\.createConnection)\s*\(")) {
            let size = size_of(arg(&args, "maxPoolSize")).or_else(|| number_of(re!(r"maxPoolSize=(\d+)").captures(&args).map(|c| c[1].to_owned()).as_deref(), code));
            out.push(fact(pool(PoolKind::DbPool, "MongoDB pool", size, Some(100), PoolUnit::Connections, Some(&src.path), line), Some(Engine::Mongodb)));
        }
    }
    for m in re!(r"connection_limit=(\d+)").captures_iter(code) {
        let line = src.line_at(m.get(0).map_or(0, |g| g.start()));
        out.push(fact(pool(PoolKind::DbPool, "Prisma pool", m[1].parse().ok(), None, PoolUnit::Connections, Some(&src.path), line), prisma));
    }
    for (args, line) in calls(src, re!(r"\bnew\s+(?:https?\.)?Agent\s*\(")) {
        let size = size_of(arg(&args, "maxSockets").or_else(|| arg(&args, "connections")));
        if size.is_some() {
            out.push(fact(pool(PoolKind::HttpAgent, "http agent", size, None, PoolUnit::Connections, Some(&src.path), line), None));
        }
    }
    out
}

fn python_pools(repo: &Repo, src: &Source) -> Vec<PoolFact> {
    let mut out = Vec::new();
    let code = src.code.as_str();
    let first = |args: &str| split_args(args).into_iter().next().filter(|a| !a.contains('='));
    for (args, line) in calls(src, re!(r"\bThreadPoolExecutor\s*\(")) {
        let size = number_of(arg(&args, "max_workers").or_else(|| first(&args)).as_deref(), code);
        out.push(fact(pool(PoolKind::ThreadPool, "ThreadPoolExecutor", size, None, PoolUnit::Threads, Some(&src.path), line), None));
    }
    for (args, line) in calls(src, re!(r"\bProcessPoolExecutor\s*\(")) {
        let size = number_of(arg(&args, "max_workers").or_else(|| first(&args)).as_deref(), code);
        out.push(fact(pool(PoolKind::ProcessPool, "ProcessPoolExecutor", size, None, PoolUnit::Processes, Some(&src.path), line), None));
    }
    if repo.imports(src, "multiprocessing") {
        for (args, line) in calls(src, re!(r"\b(?:multiprocessing\.)?Pool\s*\(")) {
            let size = number_of(arg(&args, "processes").or_else(|| first(&args)).as_deref(), code);
            out.push(fact(pool(PoolKind::ProcessPool, "multiprocessing pool", size, None, PoolUnit::Processes, Some(&src.path), line), None));
        }
    }
    for (args, line) in calls(src, re!(r"\bcreate_(?:async_)?engine\s*\(")) {
        let size = number_of(arg(&args, "pool_size").as_deref(), code);
        let overflow = number_of(arg(&args, "max_overflow").as_deref(), code);
        let total = if size.is_none() && overflow.is_none() { None } else { Some(size.unwrap_or(5) + overflow.unwrap_or(10)) };
        out.push(fact(pool(PoolKind::DbPool, "SQLAlchemy pool", total, Some(15), PoolUnit::Connections, Some(&src.path), line), engine_of_url(&args)));
    }
    if repo.imports(src, "psycopg_pool") {
        for (args, line) in calls(src, re!(r"\b(?:Async)?ConnectionPool\s*\(")) {
            out.push(fact(pool(PoolKind::DbPool, "psycopg pool", number_of(arg(&args, "max_size").as_deref(), code), Some(4), PoolUnit::Connections, Some(&src.path), line), Some(Engine::Postgres)));
        }
    }
    for (args, line) in calls(src, re!(r"\basyncpg\.create_pool\s*\(")) {
        out.push(fact(pool(PoolKind::DbPool, "asyncpg pool", number_of(arg(&args, "max_size").as_deref(), code), Some(10), PoolUnit::Connections, Some(&src.path), line), Some(Engine::Postgres)));
    }
    if repo.imports(src, "pymongo") || repo.imports(src, "motor") {
        for (args, line) in calls(src, re!(r"\b(?:MongoClient|AsyncIOMotorClient)\s*\(")) {
            out.push(fact(pool(PoolKind::DbPool, "MongoDB pool", number_of(arg(&args, "maxPoolSize").as_deref(), code), Some(100), PoolUnit::Connections, Some(&src.path), line), Some(Engine::Mongodb)));
        }
    }
    for (args, line) in calls(src, re!(r"\buvicorn\.run\s*\(")) {
        if let Some(workers) = number_of(arg(&args, "workers").as_deref(), code) {
            out.push(fact(pool(PoolKind::Workers, "uvicorn workers", Some(workers), Some(1), PoolUnit::Processes, Some(&src.path), line), None));
        }
    }
    if re!(r"^gunicorn[\w.-]*\.py$").is_match(base_of(&src.path)) {
        for m in re!(r"(?m)^[ \t]*workers[ \t]*=[ \t]*(.+)$").captures_iter(code) {
            let line = src.line_at(m.get(0).map_or(0, |g| g.start()));
            out.push(fact(pool(PoolKind::Workers, "gunicorn workers", number_of(Some(&m[1]), code), Some(1), PoolUnit::Processes, Some(&src.path), line), None));
        }
        for m in re!(r"(?m)^[ \t]*threads[ \t]*=[ \t]*(.+)$").captures_iter(code) {
            let line = src.line_at(m.get(0).map_or(0, |g| g.start()));
            out.push(fact(pool(PoolKind::ThreadPool, "gunicorn threads", number_of(Some(&m[1]), code), Some(1), PoolUnit::Threads, Some(&src.path), line), None));
        }
    }
    out
}

struct JavaFactory {
    re: &'static Regex,
    name: &'static str,
    /// The index of the argument that is the size, or None when the factory has no size.
    size_arg: Option<usize>,
    fixed: Option<u32>,
}

fn java_pools(src: &Source) -> Vec<PoolFact> {
    let mut out = Vec::new();
    let code = src.code.as_str();
    let factories = [
        JavaFactory { re: re!(r"\bExecutors\.newFixedThreadPool\s*\("), name: "fixed thread pool", size_arg: Some(0), fixed: None },
        JavaFactory { re: re!(r"\bExecutors\.newScheduledThreadPool\s*\("), name: "scheduled thread pool", size_arg: Some(0), fixed: None },
        JavaFactory { re: re!(r"\bExecutors\.newCachedThreadPool\s*\("), name: "cached thread pool", size_arg: None, fixed: None },
        JavaFactory { re: re!(r"\bExecutors\.newSingleThread(?:Scheduled)?Executor\s*\("), name: "single thread executor", size_arg: None, fixed: Some(1) },
        JavaFactory { re: re!(r"\bExecutors\.newVirtualThreadPerTaskExecutor\s*\("), name: "virtual threads", size_arg: None, fixed: None },
        JavaFactory { re: re!(r"\bExecutors\.newWorkStealingPool\s*\("), name: "work stealing pool", size_arg: Some(0), fixed: None },
        JavaFactory { re: re!(r"\bnew\s+ThreadPoolExecutor\s*\("), name: "ThreadPoolExecutor", size_arg: Some(1), fixed: None },
        JavaFactory { re: re!(r"\bnew\s+ForkJoinPool\s*\("), name: "ForkJoinPool", size_arg: Some(0), fixed: None },
    ];
    for f in &factories {
        for (args, line) in calls(src, f.re) {
            let size = match f.size_arg {
                Some(i) => number_of(split_args(&args).get(i).map(String::as_str), code),
                None => f.fixed,
            };
            out.push(fact(pool(PoolKind::ThreadPool, f.name, size, f.fixed, PoolUnit::Threads, Some(&src.path), line), None));
        }
    }
    out
}

fn go_pools(repo: &Repo, src: &Source, driver: Option<Engine>) -> Vec<PoolFact> {
    let mut out = Vec::new();
    let code = src.code.as_str();
    for (args, line) in calls(src, re!(r"\.SetMaxOpenConns\s*\(")) {
        out.push(fact(pool(PoolKind::DbPool, "database/sql pool", number_of(Some(&args), code), None, PoolUnit::Connections, Some(&src.path), line), driver));
    }
    for (_, line) in calls(src, re!(r"\bpgxpool\.New(?:WithConfig)?\s*\(")) {
        let size = number_of(re!(r"pool_max_conns=(\d+)").captures(code).map(|c| c[1].to_owned()).as_deref(), code)
            .or_else(|| number_of(re!(r"\.MaxConns\s*=\s*(\w+)").captures(code).map(|c| c[1].to_owned()).as_deref(), code));
        out.push(fact(pool(PoolKind::DbPool, "pgx pool", size, None, PoolUnit::Connections, Some(&src.path), line), Some(Engine::Postgres)));
    }
    for (args, line) in calls(src, re!(r"\.SetLimit\s*\(")) {
        out.push(fact(pool(PoolKind::Goroutines, "errgroup limit", number_of(Some(&args), code), None, PoolUnit::Goroutines, Some(&src.path), line), None));
    }
    for m in re!(r"\bfor\s+\w+\s*:=\s*0\s*;\s*\w+\s*<\s*(\w+)\s*;[^{]*\{\s*go\s").captures_iter(code) {
        if let Some(size) = number_of(Some(&m[1]), code) {
            let line = src.line_at(m.get(0).map_or(0, |g| g.start()));
            out.push(fact(pool(PoolKind::Goroutines, "worker goroutines", Some(size), None, PoolUnit::Goroutines, Some(&src.path), line), None));
        }
    }
    for m in re!(r"\bPoolSize\s*:\s*(\w+)").captures_iter(code) {
        if repo.imports(src, "github.com/redis/go-redis") || repo.imports(src, "github.com/go-redis/redis") {
            let line = src.line_at(m.get(0).map_or(0, |g| g.start()));
            out.push(fact(pool(PoolKind::DbPool, "go-redis pool", number_of(Some(&m[1]), code), None, PoolUnit::Connections, Some(&src.path), line), Some(Engine::Redis)));
        }
    }
    out
}

/// gunicorn and uvicorn flags in a command line: --workers 4, -w 4, --threads 2.
fn server_flags(text: &str, file: &str, line: u32) -> Vec<PoolFact> {
    let mut out = Vec::new();
    if re!(r"\bgunicorn\b").is_match(text) {
        if let Some(w) = re!(r#"(?:--workers|-w)[=\s]+["']?(\d+)"#).captures(text) {
            out.push(fact(pool(PoolKind::Workers, "gunicorn workers", w[1].parse().ok(), Some(1), PoolUnit::Processes, Some(file), line), None));
        }
        if let Some(t) = re!(r#"--threads[=\s]+["']?(\d+)"#).captures(text) {
            out.push(fact(pool(PoolKind::ThreadPool, "gunicorn threads", t[1].parse().ok(), Some(1), PoolUnit::Threads, Some(file), line), None));
        }
    }
    if re!(r"\buvicorn\b").is_match(text)
        && let Some(w) = re!(r#"--workers[=\s]+["']?(\d+)"#).captures(text) {
            out.push(fact(pool(PoolKind::Workers, "uvicorn workers", w[1].parse().ok(), Some(1), PoolUnit::Processes, Some(file), line), None));
        }
    out
}

fn spring_pools(repo: &Repo) -> Vec<PoolFact> {
    let mut out = Vec::new();
    let deps: Vec<&str> = repo.manifests.iter().flat_map(|m| m.deps.names()).collect();
    let has = |artifact: &str| deps.iter().any(|d| d.ends_with(&format!(":{artifact}")));
    let mut tomcat: Option<Pool> = None;
    let mut hikari: Option<PoolFact> = None;
    for (path, text) in &repo.files {
        if !is_spring_config(path) {
            continue;
        }
        let keys = read_spring_config(path, text);
        let get = |key: &str| keys.iter().find(|k| k.key == key);
        let threads = get("server.tomcat.threads.max").or_else(|| get("server.tomcat.max-threads"));
        if let (Some(threads), None) = (threads, &tomcat) {
            tomcat = Some(pool(PoolKind::ThreadPool, "Tomcat threads", number_of(Some(&threads.value), text), Some(200), PoolUnit::Threads, Some(path), threads.line));
        }
        if let (Some(size), None) = (get("spring.datasource.hikari.maximum-pool-size"), &hikari) {
            let url = get("spring.datasource.url").map_or("", |k| k.value.as_str());
            hikari = Some(fact(
                pool(PoolKind::DbPool, "Hikari pool", number_of(Some(&size.value), text), Some(10), PoolUnit::Connections, Some(path), size.line),
                engine_of_url(url),
            ));
        }
    }
    if tomcat.is_none() && (has("spring-boot-starter-web") || has("spring-boot-starter-tomcat")) {
        tomcat = Some(pool(PoolKind::ThreadPool, "Tomcat threads", None, Some(200), PoolUnit::Threads, None, 0));
    }
    if let Some(t) = tomcat {
        out.push(fact(t, None));
    }
    if hikari.is_none() && (has("spring-boot-starter-data-jpa") || has("spring-boot-starter-jdbc")) {
        hikari = Some(fact(pool(PoolKind::DbPool, "Hikari pool", None, Some(10), PoolUnit::Connections, None, 0), None));
    }
    out.extend(hikari);
    out
}

/// The provider of the Prisma schema: postgresql gives postgres.
pub fn prisma_provider(repo: &Repo) -> Option<Engine> {
    for (path, text) in &repo.files {
        if !path.ends_with(".prisma") {
            continue;
        }
        let Some(m) = re!(r#"datasource\s+\w+\s*\{[^}]*provider\s*=\s*"(\w+)""#).captures(text) else { continue };
        return Some(match m[1].to_lowercase().as_str() {
            "postgresql" | "postgres" | "cockroachdb" => Engine::Postgres,
            "mysql" => Engine::Mysql,
            "sqlite" => Engine::Sqlite,
            "mongodb" => Engine::Mongodb,
            _ => Engine::Other,
        });
    }
    None
}

/// The engine of the database/sql driver of a Go project: sql.Open("pgx", ...).
fn go_driver(repo: &Repo) -> Option<Engine> {
    for src in repo.sources.iter().filter(|s| s.lang == CodeLanguage::Go) {
        if let Some(m) = re!(r#"\bsql\.Open\s*\(\s*"(\w+)""#).captures(&src.code) {
            return engine_of_url(if &m[1] == "pgx" { "postgres" } else { &m[1] });
        }
    }
    None
}

/// The pools of the project. `node_server` is true when a Node part serves requests or runs jobs.
pub fn find_pools(repo: &Repo, node_server: bool) -> Vec<PoolFact> {
    let mut out = if node_server { node_pools(repo) } else { Vec::new() };
    let prisma = prisma_provider(repo);
    let driver = go_driver(repo);
    for src in &repo.sources {
        match src.lang {
            CodeLanguage::Ts | CodeLanguage::Js => out.extend(js_pools(repo, src, prisma)),
            CodeLanguage::Python => out.extend(python_pools(repo, src)),
            CodeLanguage::Java => out.extend(java_pools(src)),
            CodeLanguage::Go => out.extend(go_pools(repo, src, driver)),
        }
    }
    for (path, text) in &repo.files {
        if base_of(path) == "Procfile" {
            for (i, l) in text.split('\n').enumerate() {
                out.extend(server_flags(l, path, i as u32 + 1));
            }
        } else if is_compose(path) {
            for entry in flatten_yaml(text) {
                if re!(r"\.(?:command|entrypoint)(?:\.-)?$").is_match(&entry.key) {
                    out.extend(server_flags(&plain_command(&entry.value), path, entry.line));
                }
            }
        }
    }
    for d in &repo.dockerfiles {
        for (text, line) in &d.commands {
            out.extend(server_flags(text, &d.file, *line));
        }
    }
    out.extend(spring_pools(repo));
    // A Prisma URL can set the pool: postgresql://...?connection_limit=5.
    for (path, text) in &repo.files {
        if !re!(r"\.(?:prisma|ya?ml|toml)$|^\.env\.(?:example|sample|template)$").is_match(base_of(path)) {
            continue;
        }
        let Some(m) = re!(r"connection_limit=(\d+)").captures(text) else { continue };
        if out.iter().any(|p| p.pool.name == "Prisma pool") {
            continue;
        }
        let line = line_of(text, m.get(0).map_or(0, |g| g.start()));
        out.push(fact(pool(PoolKind::DbPool, "Prisma pool", m[1].parse().ok(), None, PoolUnit::Connections, Some(path), line), prisma));
    }
    let has_prisma = repo.manifests.iter().any(|m| m.deps.has("@prisma/client"));
    if has_prisma && !out.iter().any(|p| p.pool.name == "Prisma pool") {
        out.push(fact(pool(PoolKind::DbPool, "Prisma pool", None, None, PoolUnit::Connections, None, 0), prisma));
    }
    if driver.is_some() && !out.iter().any(|p| p.pool.name == "database/sql pool") {
        let open = re!(r"\bsql\.Open\s*\(");
        if let Some((src, at)) = repo.sources.iter().filter(|s| s.lang == CodeLanguage::Go).find_map(|s| open.find(&s.code).map(|m| (s, m.start()))) {
            out.push(fact(pool(PoolKind::DbPool, "database/sql pool", None, None, PoolUnit::Connections, Some(&src.path), src.line_at(at)), driver));
        }
    }
    out
}
