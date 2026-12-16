//! The parts of the project: an API, a web app, a worker, a mobile app, a desktop app or a command line
//! tool (`parts.ts` of Rumi). Each part has its folder, its runtime and its entry file, its port and its
//! Dockerfile, the env names that its code reads, and the data stores that it uses. The parts give the
//! platforms.

use super::data::StoreFact;
use super::manifest::{AndroidKind, Dockerfile, Manifest, ManifestKind, flatten_yaml, is_compose, is_spring_config, major, major_minor, read_spring_config};
use super::repo::{Repo, number_of, re};
use super::syntax::{Source, base_of, dir_of, in_dir, join_path};
use crate::gauge::types::{CodeLanguage, Part, PartKind, Platforms};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    Node,
    Python,
    Java,
    Go,
    Mobile,
    Desktop,
    Web,
}

/// A part before its env, secrets, uses and health.
#[derive(Debug, Clone)]
pub struct Draft {
    pub kind: PartKind,
    pub dir: String,
    pub name: String,
    pub runtime: String,
    /// The family of the runtime: node parts get the event loop pools.
    pub family: Family,
    /// The index of its dependency file in `Repo::manifests`.
    pub manifest: Option<usize>,
}

const KIND_ORDER: [PartKind; 8] = [PartKind::Web, PartKind::Api, PartKind::Worker, PartKind::Ios, PartKind::Android, PartKind::Desktop, PartKind::Cli, PartKind::Library];

const WEB_DEPS: &[(&str, &str)] = &[
    ("next", "Next.js"),
    ("nuxt", "Nuxt"),
    ("@sveltejs/kit", "Svelte"),
    ("@angular/core", "Angular"),
    ("react", "React"),
    ("vue", "Vue"),
    ("svelte", "Svelte"),
    ("solid-js", "Solid"),
    ("preact", "Preact"),
    ("astro", "Astro"),
    ("vite", "Vite"),
];
const API_DEPS: &[&str] = &["express", "fastify", "koa", "hono", "@nestjs/core", "@hapi/hapi", "restify", "polka", "h3"];
const PY_API: &[&str] = &["fastapi", "flask", "django", "starlette", "aiohttp", "sanic", "tornado", "litestar", "quart", "falcon", "bottle"];
const PY_WORKER: &[&str] = &["celery", "rq", "dramatiq", "arq", "huey"];
const JS_EXT: &[&str] = &[".ts", ".tsx", ".mts", ".js", ".jsx", ".mjs", ".cjs"];

fn workerish(text: &str) -> bool {
    re!(r"(?i)worker|queue|jobs?\b").is_match(text)
}

fn is_js(s: &Source) -> bool {
    matches!(s.lang, CodeLanguage::Ts | CodeLanguage::Js)
}

fn code_in<'a>(repo: &'a Repo, dir: &str) -> Vec<&'a Source> {
    repo.sources.iter().filter(|s| in_dir(&s.path, dir)).collect()
}

fn paths_in<'a>(repo: &'a Repo, dir: &str) -> Vec<&'a String> {
    repo.files.keys().filter(|p| in_dir(p, dir)).collect()
}

/// The item with the longest folder that holds `dir`.
fn nearest<'a>(items: &[&'a Manifest], dir: &str) -> Option<&'a Manifest> {
    let mut best: Option<&Manifest> = None;
    for item in items {
        if in_dir(dir, &item.dir) && best.is_none_or(|b| item.dir.len() > b.dir.len()) {
            best = Some(item);
        }
    }
    best
}

fn docker_from(repo: &Repo, dir: &str, image: &regex::Regex) -> Option<String> {
    for d in &repo.dockerfiles {
        if dir_of(&d.file) != dir {
            continue;
        }
        for from in &d.from {
            if let Some(m) = image.captures(from).and_then(|c| c.get(1)) {
                return Some(m.as_str().to_owned());
            }
        }
    }
    None
}

fn node_runtime(repo: &Repo, m: &Manifest) -> String {
    let root = repo.manifests.iter().find(|x| x.kind == ManifestKind::Npm && x.dir.is_empty());
    let file = |name: &str| {
        let own = if m.dir.is_empty() { name.to_owned() } else { format!("{}/{name}", m.dir) };
        repo.files.get(&own).or_else(|| repo.files.get(name)).map(String::as_str)
    };
    let version = major(m.runtime.as_deref())
        .or_else(|| major(root.and_then(|r| r.runtime.as_deref())))
        .or_else(|| major(file(".nvmrc")))
        .or_else(|| major(file(".node-version")))
        .or_else(|| major(docker_from(repo, &m.dir, re!(r"^node:(\d+)")).as_deref()));
    match version {
        Some(v) => format!("Node {v}"),
        None => "Node".to_owned(),
    }
}

fn python_runtime(repo: &Repo, dir: &str, spec: Option<&str>) -> String {
    let file = |name: &str| {
        let own = if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") };
        repo.files.get(&own).or_else(|| repo.files.get(name)).map(String::as_str)
    };
    let mut v = major_minor(spec.unwrap_or(""));
    if v.is_empty() {
        v = major_minor(file(".python-version").unwrap_or(""));
    }
    if v.is_empty() {
        let runtime = file("runtime.txt").unwrap_or("");
        v = major_minor(runtime.strip_prefix("python-").unwrap_or(runtime));
    }
    if v.is_empty() {
        v = major_minor(&docker_from(repo, dir, re!(r"^python:(\d+(?:\.\d+)?)")).unwrap_or_default());
    }
    if v.is_empty() { "Python".to_owned() } else { format!("Python {v}") }
}

fn java_runtime(repo: &Repo, m: &Manifest) -> String {
    let v = major(m.runtime.as_deref()).or_else(|| {
        major(docker_from(repo, &m.dir, re!(r"^(?:eclipse-temurin|openjdk|amazoncorretto|maven|gradle)[:/][^\d]*(\d+)")).as_deref())
    });
    match v {
        Some(v) => format!("Java {v}"),
        None => "Java".to_owned(),
    }
}

fn draft(kind: PartKind, dir: &str, name: &str, runtime: &str, family: Family, manifest: Option<usize>) -> Draft {
    Draft { kind, dir: dir.to_owned(), name: name.to_owned(), runtime: runtime.to_owned(), family, manifest }
}

/// The parts that the dependency files and the folders show.
pub fn find_parts(repo: &Repo) -> Vec<Draft> {
    let mut out: Vec<Draft> = Vec::new();
    let paths: Vec<&String> = repo.files.keys().collect();
    let has = |prefix: &str| paths.iter().any(|p| p.starts_with(prefix));
    let npm: Vec<(usize, &Manifest)> = repo.manifests.iter().enumerate().filter(|(_, m)| m.kind == ManifestKind::Npm).collect();
    for &(mi, m) in &npm {
        let depth = if m.dir.is_empty() { 0 } else { m.dir.split('/').count() };
        if depth > 2 || m.container {
            continue;
        }
        let dep = |n: &str| m.deps.has(n);
        let base = m.name.clone().unwrap_or_else(|| match base_of(&m.dir) {
            "" => "app".to_owned(),
            b => b.to_owned(),
        });
        let name = re!(r"^@[^/]+/").replace(&base, "").into_owned();
        let at = if m.dir.is_empty() { String::new() } else { format!("{}/", m.dir) };
        let code: Vec<&Source> = code_in(repo, &m.dir)
            .into_iter()
            .filter(|s| !npm.iter().any(|(_, o)| !std::ptr::eq(*o, m) && o.dir.len() > m.dir.len() && in_dir(&s.path, &o.dir)))
            .collect();
        let mut kinds: Vec<Draft> = Vec::new();
        let web = WEB_DEPS.iter().find(|(d, _)| dep(d));
        let page = repo.files.contains_key(&format!("{at}index.html"))
            || repo.files.contains_key(&format!("{at}public/index.html"))
            || repo.files.contains_key(&format!("{at}src/index.html"))
            || has(&format!("{at}app/"))
            || has(&format!("{at}pages/"))
            || has(&format!("{at}src/app/"))
            || has(&format!("{at}src/pages/"));
        let full_stack = dep("next") || dep("nuxt") || dep("@sveltejs/kit");
        if let Some((_, framework)) = web
            && (page || full_stack) {
                kinds.push(draft(PartKind::Web, &m.dir, &name, framework, Family::Web, Some(mi)));
            }
        let server = code.iter().any(|s| !re!(r"\.[jt]sx$").is_match(&s.path) && re!(r"\bcreateServer\s*\(|\.listen\s*\(").is_match(&s.code));
        let next_api = full_stack && (has(&format!("{at}app/api/")) || has(&format!("{at}pages/api/")) || has(&format!("{at}src/app/api/")) || has(&format!("{at}src/pages/api/")));
        if API_DEPS.iter().any(|d| dep(d)) || next_api || (server && kinds.is_empty()) {
            kinds.push(draft(PartKind::Api, &m.dir, &name, &node_runtime(repo, m), Family::Node, Some(mi)));
        }
        let bull = code.iter().any(|s| (repo.imports(s, "bullmq") || repo.imports(s, "bull")) && re!(r"\bnew\s+Worker\s*\(|\.process\s*\(").is_match(&s.code));
        let scripted = m.scripts.iter().any(|(k, v)| workerish(k) || workerish(v));
        let named = workerish(m.name.as_deref().unwrap_or("")) || workerish(base_of(&m.dir));
        let file_named = kinds.is_empty() && code.iter().any(|s| workerish(base_of(&s.path)));
        if bull || scripted || named || file_named {
            kinds.push(draft(PartKind::Worker, &m.dir, &name, &node_runtime(repo, m), Family::Node, Some(mi)));
        }
        let desktop = if dep("electron") {
            Some("Electron")
        } else if dep("@tauri-apps/api") || dep("@tauri-apps/cli") {
            Some("Tauri")
        } else {
            None
        };
        if let Some(d) = desktop {
            kinds.push(draft(PartKind::Desktop, &m.dir, &name, d, Family::Desktop, Some(mi)));
        }
        if m.bin && kinds.is_empty() {
            kinds.push(draft(PartKind::Cli, &m.dir, &name, &node_runtime(repo, m), Family::Node, Some(mi)));
        }
        let mobile = if dep("react-native") || dep("expo") {
            Some("React Native")
        } else if dep("@capacitor/core") {
            Some("Capacitor")
        } else {
            None
        };
        if let Some(mobile) = mobile {
            if has(&format!("{at}ios/")) {
                kinds.push(draft(PartKind::Ios, &format!("{at}ios"), &format!("{name} ios"), mobile, Family::Mobile, Some(mi)));
            }
            if has(&format!("{at}android/")) {
                kinds.push(draft(PartKind::Android, &format!("{at}android"), &format!("{name} android"), mobile, Family::Mobile, Some(mi)));
            }
        }
        out.extend(kinds);
    }

    // Python: one part for each folder with a dependency file.
    let mut py_dirs: Vec<(String, Vec<usize>)> = Vec::new();
    for (i, m) in repo.manifests.iter().enumerate().filter(|(_, m)| m.kind == ManifestKind::Python) {
        match py_dirs.iter_mut().find(|(d, _)| *d == m.dir) {
            Some((_, list)) => list.push(i),
            None => py_dirs.push((m.dir.clone(), vec![i])),
        }
    }
    for (dir, list) in &py_dirs {
        let deps: HashSet<&str> = list.iter().flat_map(|i| repo.manifests[*i].deps.names()).collect();
        let spec = list.iter().find_map(|i| repo.manifests[*i].runtime.as_deref().filter(|r| !r.is_empty()));
        let name = list
            .iter()
            .find_map(|i| repo.manifests[*i].name.as_deref().filter(|n| !n.is_empty()))
            .map_or_else(|| if base_of(dir).is_empty() { "app".to_owned() } else { base_of(dir).to_owned() }, str::to_owned);
        let runtime = python_runtime(repo, dir, spec);
        let manifest = list.first().copied();
        if PY_API.iter().any(|d| deps.contains(d)) {
            out.push(draft(PartKind::Api, dir, &name, &runtime, Family::Python, manifest));
        }
        if PY_WORKER.iter().any(|d| deps.contains(d)) {
            out.push(draft(PartKind::Worker, dir, &name, &runtime, Family::Python, manifest));
        }
    }

    // Java: Maven and Gradle builds.
    for (mi, m) in repo.manifests.iter().enumerate().filter(|(_, m)| matches!(m.kind, ManifestKind::Maven | ManifestKind::Gradle)) {
        if m.container && m.deps.is_empty() {
            continue;
        }
        let name = m.name.clone().unwrap_or_else(|| if base_of(&m.dir).is_empty() { "app".to_owned() } else { base_of(&m.dir).to_owned() });
        if m.android == Some(AndroidKind::App) {
            let kotlin = code_in(repo, &m.dir).is_empty() && paths_in(repo, &m.dir).iter().any(|p| p.ends_with(".kt"));
            out.push(draft(PartKind::Android, &m.dir, &name, if kotlin { "Kotlin" } else { "Java" }, Family::Mobile, Some(mi)));
            continue;
        }
        if m.android == Some(AndroidKind::Library) {
            continue;
        }
        let web = m.deps.names().any(|d| re!(r":spring-boot-starter-(?:web|webflux|jersey)$").is_match(d));
        let main = code_in(repo, &m.dir).iter().any(|s| s.lang == CodeLanguage::Java && re!(r"\bpublic\s+static\s+void\s+main\s*\(").is_match(&s.code));
        if web {
            out.push(draft(PartKind::Api, &m.dir, &name, &java_runtime(repo, m), Family::Java, Some(mi)));
        } else if main {
            out.push(draft(PartKind::Cli, &m.dir, &name, &java_runtime(repo, m), Family::Java, Some(mi)));
        }
    }

    // Go: each folder with a main package.
    let go_mod_indexes: Vec<usize> = repo.manifests.iter().enumerate().filter(|(_, m)| m.kind == ManifestKind::Go).map(|(i, _)| i).collect();
    let go_mods: Vec<&Manifest> = go_mod_indexes.iter().map(|i| &repo.manifests[*i]).collect();
    let main_dirs: BTreeSet<String> = repo
        .sources
        .iter()
        .filter(|s| s.lang == CodeLanguage::Go && re!(r"(?m)^\s*package\s+main\b").is_match(&s.code))
        .map(|s| dir_of(&s.path).to_owned())
        .collect();
    for dir in &main_dirs {
        let files: Vec<&Source> = repo.sources.iter().filter(|s| s.lang == CodeLanguage::Go && dir_of(&s.path) == dir).collect();
        let module = nearest(&go_mods, dir);
        let server = files.iter().any(|s| {
            (repo.imports(s, "net/http") && re!(r"\bListenAndServe(?:TLS)?\s*\(|\bhttp\.Server\s*\{|\bHandleFunc\s*\(").is_match(&s.code))
                || repo.imports_of(s).iter().any(|p| re!(r"github\.com/(?:gin-gonic/gin|labstack/echo|gofiber/fiber|go-chi/chi|gorilla/mux)").is_match(p))
        });
        let version = module.and_then(|m| m.runtime.clone()).or_else(|| docker_from(repo, dir, re!(r"^golang:(\d+\.\d+)")));
        let name = match base_of(dir) {
            "" => module.and_then(|m| m.name.as_deref()).and_then(|n| n.rsplit('/').next()).unwrap_or("app").to_owned(),
            b => b.to_owned(),
        };
        let manifest = module.and_then(|m| repo.manifests.iter().position(|x| std::ptr::eq(x, m)));
        out.push(draft(
            if server { PartKind::Api } else { PartKind::Cli },
            dir,
            &name,
            &version.map_or_else(|| "Go".to_owned(), |v| format!("Go {v}")),
            Family::Go,
            manifest,
        ));
    }

    // iOS and Android apps.
    let mut mobile_dirs: Vec<(String, Draft)> = Vec::new();
    let mut add_mobile = |kind: PartKind, dir: &str, runtime: &str| {
        let key = format!("{kind:?}\n{dir}");
        let replace = match mobile_dirs.iter().find(|(k, _)| *k == key) {
            None => true,
            Some((_, old)) => (old.runtime == "Swift" && runtime != "Swift") || (old.runtime == "Java" && runtime == "Flutter"),
        };
        if !replace {
            return;
        }
        let d = draft(kind, dir, if base_of(dir).is_empty() { if kind == PartKind::Ios { "ios" } else { "android" } } else { base_of(dir) }, runtime, Family::Mobile, None);
        match mobile_dirs.iter_mut().find(|(k, _)| *k == key) {
            Some(slot) => slot.1 = d,
            None => mobile_dirs.push((key, d)),
        }
    };
    for p in &paths {
        let text = repo.files.get(*p).map_or("", String::as_str);
        if let Some(xc) = re!(r"^(?:(.*)/)?[^/]+\.xcodeproj/").captures(p) {
            add_mobile(PartKind::Ios, xc.get(1).map_or("", |g| g.as_str()), "Swift");
        }
        if base_of(p) == "Package.swift" && re!(r"\.iOS\s*\(").is_match(text) {
            add_mobile(PartKind::Ios, dir_of(p), "Swift");
        }
        if base_of(p) == "Podfile" && base_of(dir_of(p)) == "ios" {
            add_mobile(PartKind::Ios, dir_of(p), "Swift");
        }
        if base_of(p) == "AndroidManifest.xml" {
            let d = re!(r"/src/main$").replace(dir_of(p), "");
            let d = re!(r"^src/main$").replace(&d, "").into_owned();
            let gradle = repo.manifests.iter().find(|m| m.kind == ManifestKind::Gradle && m.dir == d);
            if gradle.and_then(|g| g.android) != Some(AndroidKind::Library) && !out.iter().any(|x| x.kind == PartKind::Android && x.dir == d) {
                let kotlin = paths_in(repo, &d).iter().any(|x| x.ends_with(".kt"));
                add_mobile(PartKind::Android, &d, if kotlin { "Kotlin" } else { "Java" });
            }
        }
        if base_of(p) == "pubspec.yaml" && re!(r"(?m)^\s*flutter\s*:|sdk:\s*flutter").is_match(text) {
            let at = if dir_of(p).is_empty() { String::new() } else { format!("{}/", dir_of(p)) };
            if has(&format!("{at}ios/")) {
                add_mobile(PartKind::Ios, &format!("{at}ios"), "Flutter");
            }
            if has(&format!("{at}android/")) {
                add_mobile(PartKind::Android, &format!("{at}android"), "Flutter");
            }
        }
    }
    // One app for each folder: an app of a framework (Flutter, React Native) holds its native module.
    for (_, d) in mobile_dirs {
        let framework = !matches!(d.runtime.as_str(), "Swift" | "Java" | "Kotlin");
        if framework {
            out.retain(|o| !(o.kind == d.kind && o.dir != d.dir && in_dir(&o.dir, &d.dir)));
        }
        let taken = out.iter().any(|o| o.kind == d.kind && (o.dir == d.dir || in_dir(&d.dir, &o.dir) || in_dir(&o.dir, &d.dir)));
        if !taken {
            out.push(d);
        }
    }
    out.sort_by(|a, b| {
        let ka = KIND_ORDER.iter().position(|k| *k == a.kind);
        let kb = KIND_ORDER.iter().position(|k| *k == b.kind);
        ka.cmp(&kb).then_with(|| a.dir.cmp(&b.dir))
    });
    out
}

// ---------------------------------------------------------------------------
// The files of a part
// ---------------------------------------------------------------------------

/// The code files of a part: its folder (not the folders of other parts) and the files it imports.
fn part_files<'a>(repo: &'a Repo, d: &Draft, all: &[Draft]) -> Vec<&'a Source> {
    let others: Vec<&Draft> = all.iter().filter(|o| o.dir != d.dir && o.dir.len() > d.dir.len() && in_dir(&o.dir, &d.dir)).collect();
    let own: Vec<&Source> = repo.sources.iter().filter(|s| in_dir(&s.path, &d.dir) && !others.iter().any(|o| in_dir(&s.path, &o.dir))).collect();
    let by_path: HashMap<&str, &Source> = repo.sources.iter().map(|s| (s.path.as_str(), s)).collect();
    let mut seen: HashSet<&str> = own.iter().map(|s| s.path.as_str()).collect();
    let mut queue = own;
    let go_mods: Vec<&Manifest> = repo.manifests.iter().filter(|m| m.kind == ManifestKind::Go && m.name.is_some()).collect();
    let mut i = 0;
    while i < queue.len() && i < 2000 {
        let src = queue[i];
        i += 1;
        let mut next: Vec<&str> = Vec::new();
        if is_js(src) {
            for spec in repo.imports_of(src) {
                if !spec.starts_with('.') {
                    continue;
                }
                let Some(base) = join_path(dir_of(&src.path), spec) else { continue };
                let no_js = re!(r"\.(?:m|c)?jsx?$").replace(&base, "").into_owned();
                let mut candidates = vec![base.clone()];
                candidates.extend(JS_EXT.iter().map(|e| format!("{no_js}{e}")));
                candidates.extend(JS_EXT.iter().map(|e| format!("{base}/index{e}")));
                if let Some(hit) = candidates.iter().find_map(|c| by_path.get_key_value(c.as_str()).map(|(k, _)| *k)) {
                    next.push(hit);
                }
            }
        } else if src.lang == CodeLanguage::Go {
            for spec in repo.imports_of(src) {
                let Some(module) = go_mods.iter().find(|m| m.name.as_deref().is_some_and(|n| spec.starts_with(&format!("{n}/")))) else { continue };
                let name_len = module.name.as_deref().map_or(0, str::len);
                let Some(dir) = join_path(&module.dir, &spec[name_len + 1..]) else { continue };
                for s in &repo.sources {
                    if s.lang == CodeLanguage::Go && dir_of(&s.path) == dir {
                        next.push(s.path.as_str());
                    }
                }
            }
        }
        for p in next {
            if !seen.insert(p) {
                continue;
            }
            if let Some(s) = by_path.get(p) {
                queue.push(*s);
            }
        }
    }
    queue
}

// ---------------------------------------------------------------------------
// Env, secrets, ports, health
// ---------------------------------------------------------------------------

fn env_of(files: &[&Source], repo: &Repo, dir: &str) -> Vec<String> {
    let mut out: BTreeSet<String> = BTreeSet::new();
    for src in files {
        let pats: Vec<&regex::Regex> = match src.lang {
            CodeLanguage::Ts | CodeLanguage::Js => vec![
                re!(r"\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)"),
                re!(r#"\bprocess\.env\[\s*['"`]([A-Za-z_][A-Za-z0-9_]*)['"`]\s*\]"#),
                re!(r"\bimport\.meta\.env\.([A-Za-z_][A-Za-z0-9_]*)"),
            ],
            CodeLanguage::Python => vec![
                re!(r#"\bos\.environ\[\s*['"]([A-Za-z_]\w*)['"]\s*\]"#),
                re!(r#"\b(?:os\.)?environ\.get\(\s*['"]([A-Za-z_]\w*)['"]"#),
                re!(r#"\bos\.getenv\(\s*['"]([A-Za-z_]\w*)['"]"#),
            ],
            CodeLanguage::Java => vec![re!(r#"\bSystem\.getenv\(\s*"([A-Za-z_]\w*)"\s*\)"#)],
            CodeLanguage::Go => vec![re!(r#"\bos\.(?:Getenv|LookupEnv)\(\s*"([A-Za-z_]\w*)"\s*\)"#)],
        };
        for re in pats {
            for m in re.captures_iter(&src.code) {
                out.insert(m[1].to_owned());
            }
        }
        if is_js(src) {
            for m in re!(r"\{([^{}]*)\}\s*=\s*process\.env\b").captures_iter(&src.code) {
                for part in m[1].split(',') {
                    let name = part.split([':', '=']).next().unwrap_or("").trim();
                    if re!(r"^[A-Za-z_]\w*$").is_match(name) {
                        out.insert(name.to_owned());
                    }
                }
            }
        }
    }
    for (path, text) in &repo.files {
        if is_spring_config(path) && in_dir(path, dir) {
            for m in re!(r"\$\{([A-Z_][A-Z0-9_]*)(?::[^}]*)?\}").captures_iter(text) {
                out.insert(m[1].to_owned());
            }
        }
        if dir_of(path) == dir && re!(r"^\.env\.(?:example|sample|template|dist)$").is_match(base_of(path)) {
            for m in re!(r"(?m)^\s*(?:export\s+)?([A-Za-z_]\w*)\s*=").captures_iter(text) {
                out.insert(m[1].to_owned());
            }
        }
    }
    out.into_iter().collect()
}

const SECRET_WORDS: &[&str] = &[
    "KEY", "KEYS", "APIKEY", "SECRET", "SECRETS", "TOKEN", "TOKENS", "PASSWORD", "PASSWD", "PASS", "PWD", "PRIVATE", "CREDENTIAL", "CREDENTIALS", "CREDS", "DSN",
];
const NOT_SECRET_END: &[&str] = &["FILE", "PATH", "DIR", "NAME", "ID", "HOST", "PORT", "URL", "URI"];

/// True for an env name that looks like a secret: STRIPE_KEY, DATABASE_URL, SENTRY_DSN.
pub fn is_secret(name: &str) -> bool {
    let upper = name.to_uppercase();
    let words: Vec<&str> = upper.split(|c: char| !c.is_ascii_alphanumeric()).filter(|w| !w.is_empty()).collect();
    let last = words.last().copied().unwrap_or("");
    if let Some(hit) = words.iter().position(|w| SECRET_WORDS.contains(w))
        && !(hit + 1 < words.len() && NOT_SECRET_END.contains(&last)) {
            return true;
        }
    (last == "URL" || last == "URI")
        && words.iter().any(|w| matches!(*w, "DATABASE" | "DB" | "REDIS" | "MONGO" | "MONGODB" | "AMQP" | "RABBITMQ" | "POSTGRES" | "POSTGRESQL" | "PG" | "MYSQL"))
}

fn port(text: &str) -> Option<u32> {
    text.parse().ok()
}

fn node_port(files: &[&Source]) -> Option<u32> {
    for src in files {
        let code = src.code.as_str();
        if let Some(m) = re!(r#"process\.env\.PORT\s*(?:\?\?|\|\|)\s*['"`]?(\d{2,5})"#).captures(code) {
            return port(&m[1]);
        }
        if let Some(m) = re!(r"\.listen\(\s*(\d{2,5})\b").captures(code) {
            return port(&m[1]);
        }
        if let Some(m) = re!(r"\.listen\(\s*\{[^}]*\bport\s*:\s*(\d{2,5})").captures(code) {
            return port(&m[1]);
        }
        if let Some(m) = re!(r"\.listen\(\s*([A-Za-z_$][\w$]*)").captures(code)
            && let Some(n) = number_of(Some(&m[1]), code).filter(|n| *n >= 10) {
                return Some(n);
            }
    }
    None
}

fn python_port(files: &[&Source], commands: &[String]) -> Option<u32> {
    for src in files {
        let m = re!(r"\b(?:uvicorn\.run|app\.run|web\.run_app)\([^)]*\bport\s*=\s*(\d{2,5})")
            .captures(&src.code)
            .or_else(|| re!(r#"\b(?:os\.getenv|os\.environ\.get|environ\.get)\(\s*['"]PORT['"]\s*,\s*['"]?(\d{2,5})"#).captures(&src.code));
        if let Some(m) = m {
            return port(&m[1]);
        }
    }
    for c in commands {
        let m = re!(r"--port[=\s]+(\d{2,5})").captures(c).or_else(|| re!(r#"(?:--bind|-b)[=\s]+["']?[\w.]*:(\d{2,5})"#).captures(c));
        if let Some(m) = m {
            return port(&m[1]);
        }
    }
    None
}

fn go_port(files: &[&Source]) -> Option<u32> {
    for src in files {
        let m = re!(r#"\b(?:ListenAndServe(?:TLS)?|Run|Start|Listen)\(\s*"[\w.]*:(\d{2,5})""#)
            .captures(&src.code)
            .or_else(|| re!(r#"\bAddr\s*:\s*"[\w.]*:(\d{2,5})""#).captures(&src.code))
            .or_else(|| re!(r#"\bport\s*=\s*"(\d{2,5})""#).captures(&src.code));
        if let Some(m) = m {
            return port(&m[1]);
        }
    }
    None
}

fn spring_port(repo: &Repo, dir: &str, web: bool) -> Option<u32> {
    for (path, text) in &repo.files {
        if !is_spring_config(path) || !in_dir(path, dir) {
            continue;
        }
        if let Some(key) = read_spring_config(path, text).iter().find(|k| k.key == "server.port") {
            let v = re!(r"\$\{\w+:(\d+)\}").captures(&key.value).map_or_else(|| key.value.clone(), |c| c[1].to_owned());
            return number_of(Some(&v), text);
        }
    }
    if web { Some(8080) } else { None }
}

struct ComposeService {
    context: String,
    dockerfile: Option<String>,
    ports: Vec<u32>,
}

fn compose_services(repo: &Repo) -> Vec<ComposeService> {
    let mut out: Vec<(String, ComposeService)> = Vec::new();
    for (path, text) in &repo.files {
        if !is_compose(path) {
            continue;
        }
        let base = dir_of(path);
        for e in flatten_yaml(text) {
            let Some(m) = re!(r"^services\.([\w.-]+?)\.(build(?:\.context|\.dockerfile)?|ports\.-)$").captures(&e.key) else { continue };
            let name = m[1].to_owned();
            let pos = match out.iter().position(|(n, _)| *n == name) {
                Some(p) => p,
                None => {
                    out.push((name, ComposeService { context: String::new(), dockerfile: None, ports: Vec::new() }));
                    out.len() - 1
                }
            };
            let svc = &mut out[pos].1;
            match &m[2] {
                "build" | "build.context" if !e.value.is_empty() => svc.context = join_path(base, &e.value).unwrap_or_default(),
                "build.dockerfile" if !e.value.is_empty() => svc.dockerfile = Some(e.value.clone()),
                "ports.-" => {
                    if let Some(p) = re!(r"(\d{2,5})(?:/\w+)?\s*$").captures(&e.value).and_then(|c| port(&c[1])) {
                        svc.ports.push(p);
                    }
                }
                _ => {}
            }
        }
    }
    out.into_iter().map(|(_, s)| s).collect()
}

fn dockerfile_of<'a>(repo: &'a Repo, dir: &str, compose: &[ComposeService]) -> Option<&'a Dockerfile> {
    let own = if dir.is_empty() { "Dockerfile".to_owned() } else { format!("{dir}/Dockerfile") };
    if let Some(d) = repo.dockerfiles.iter().find(|d| d.file == own) {
        return Some(d);
    }
    for svc in compose {
        if svc.context != dir {
            continue;
        }
        let file = join_path(&svc.context, svc.dockerfile.as_deref().unwrap_or("Dockerfile"));
        if let Some(hit) = repo.dockerfiles.iter().find(|d| Some(&d.file) == file.as_ref()) {
            return Some(hit);
        }
    }
    repo.dockerfiles.iter().find(|d| dir_of(&d.file) == dir)
}

const HEALTH: &[&str] = &["/healthz", "/health", "/readyz", "/ready", "/livez", "/status"];

fn health_of(files: &[&Source], deps: &[&str]) -> Option<String> {
    let mut found: HashSet<String> = HashSet::new();
    for src in files {
        for m in re!(r#"['"`](/(?:healthz|health|readyz|ready|livez|status))['"`]"#).captures_iter(&src.code) {
            found.insert(m[1].to_owned());
        }
    }
    if let Some(hit) = HEALTH.iter().find(|h| found.contains(**h)) {
        return Some((*hit).to_owned());
    }
    deps.iter().any(|d| d.ends_with(":spring-boot-starter-actuator")).then(|| "/actuator/health".to_owned())
}

fn entry_of(repo: &Repo, d: &Draft, files: &[&Source]) -> Option<String> {
    let at = if d.dir.is_empty() { String::new() } else { format!("{}/", d.dir) };
    let exists = |p: Option<String>| p.filter(|p| repo.files.contains_key(p));
    let m = d.manifest.map(|i| &repo.manifests[i]);
    match d.family {
        Family::Node | Family::Desktop if m.is_some() => {
            let m = m?;
            if let Some(main) = m.main.as_deref().filter(|x| !x.is_empty())
                && let Some(hit) = exists(join_path(&d.dir, main)) {
                    return Some(hit);
                }
            let kind_key = match d.kind {
                PartKind::Api => "api",
                PartKind::Worker => "worker",
                PartKind::Web => "web",
                PartKind::Desktop => "desktop",
                PartKind::Cli => "cli",
                PartKind::Ios => "ios",
                PartKind::Android => "android",
                PartKind::Library => "library",
            };
            let mut order: Vec<&str> = vec![kind_key, "start", "dev", "serve"];
            order.extend(m.scripts.iter().map(|(k, _)| k.as_str()));
            for key in order {
                let Some(cmd) = m.script(key).filter(|c| !c.is_empty()) else { continue };
                for t in re!(r"([\w./-]+\.(?:ts|tsx|js|mjs|cjs))\b").captures_iter(cmd) {
                    if let Some(hit) = exists(join_path(&d.dir, &t[1])) {
                        return Some(hit);
                    }
                }
            }
            for name in ["server", "index", "main", "app", kind_key] {
                for sub in ["", "src/"] {
                    for ext in JS_EXT {
                        if let Some(hit) = exists(Some(format!("{at}{sub}{name}{ext}"))) {
                            return Some(hit);
                        }
                    }
                }
            }
            let js: Vec<&&Source> = files.iter().filter(|f| is_js(f)).collect();
            let starts = js.iter().find(|f| {
                if d.kind == PartKind::Worker { workerish(base_of(&f.path)) } else { re!(r"\bcreateServer\s*\(|\.listen\s*\(").is_match(&f.code) }
            });
            starts.or(js.first()).map(|s| s.path.clone())
        }
        Family::Web => {
            let html = repo.files.get(&format!("{at}index.html")).map_or("", String::as_str);
            let src = re!(r#"<script[^>]*\bsrc=["']/?([^"']+\.(?:tsx|ts|jsx|js))["']"#).captures(html).map(|c| c[1].to_owned());
            if let Some(hit) = src.and_then(|s| exists(join_path(&d.dir, &s))) {
                return Some(hit);
            }
            for p in ["src/main", "src/index", "app/page", "app/layout", "pages/index", "pages/_app", "src/App"] {
                for ext in JS_EXT {
                    if let Some(hit) = exists(Some(format!("{at}{p}{ext}"))) {
                        return Some(hit);
                    }
                }
            }
            exists(Some(format!("{at}index.html")))
        }
        Family::Python => {
            for p in ["main.py", "app.py", "manage.py", "wsgi.py", "asgi.py", "src/main.py", "app/main.py", "src/app.py"] {
                if let Some(hit) = exists(Some(format!("{at}{p}"))) {
                    return Some(hit);
                }
            }
            files.iter().find(|s| re!(r"\b(?:FastAPI|Flask|Celery)\s*\(").is_match(&s.code)).map(|s| s.path.clone())
        }
        Family::Java => files
            .iter()
            .find(|s| re!(r"@SpringBootApplication\b").is_match(&s.code))
            .or_else(|| files.iter().find(|s| re!(r"\bpublic\s+static\s+void\s+main\s*\(").is_match(&s.code)))
            .map(|s| s.path.clone()),
        Family::Go => exists(Some(format!("{at}main.go")))
            .or_else(|| files.iter().find(|s| dir_of(&s.path) == d.dir && re!(r"\bfunc\s+main\s*\(").is_match(&s.code)).map(|s| s.path.clone())),
        _ => None,
    }
}

fn port_of(repo: &Repo, d: &Draft, files: &[&Source], docker: Option<&Dockerfile>, compose: &[ComposeService]) -> Option<u32> {
    if d.kind != PartKind::Api {
        return None;
    }
    let mut found: Option<u32> = None;
    match d.family {
        Family::Node => found = node_port(files),
        Family::Python => {
            let mut commands: Vec<String> = docker.map(|x| x.commands.iter().map(|c| c.0.clone()).collect()).unwrap_or_default();
            let procfile = if d.dir.is_empty() { "Procfile".to_owned() } else { format!("{}/Procfile", d.dir) };
            commands.extend(repo.files.get(&procfile).map(|t| t.split('\n').map(str::to_owned).collect::<Vec<_>>()).unwrap_or_default());
            found = python_port(files, &commands);
        }
        Family::Go => found = go_port(files),
        Family::Java => {
            let m = d.manifest.map(|i| &repo.manifests[i]);
            let web = m.is_some_and(|m| m.deps.names().any(|n| re!(r":spring-boot-starter-(?:web|webflux)$").is_match(n)));
            found = spring_port(repo, &d.dir, web);
        }
        _ => {}
    }
    if found.is_none() {
        found = docker.and_then(|x| x.expose.first()).map(|e| e.0);
    }
    if found.is_none() {
        found = compose.iter().find(|s| s.context == d.dir).and_then(|s| s.ports.first().copied());
    }
    found
}

fn unique_id(d: &Draft, taken: &HashSet<String>) -> String {
    let kind = serde_json::to_value(d.kind).ok().and_then(|v| v.as_str().map(str::to_owned)).unwrap_or_default();
    let base = {
        let b = re!(r"[^a-z0-9-]+").replace_all(&base_of(&d.dir).to_lowercase(), "-").into_owned();
        if b.is_empty() { kind.clone() } else { b }
    };
    let lang = re!(r"[^a-z0-9]+").replace_all(&d.runtime.split(' ').next().unwrap_or("").to_lowercase(), "").into_owned();
    for id in [base.clone(), format!("{kind}-{lang}"), format!("{base}-{kind}")] {
        if !id.is_empty() && !taken.contains(&id) {
            return id;
        }
    }
    let mut i = 2;
    loop {
        let id = format!("{base}-{i}");
        if !taken.contains(&id) {
            return id;
        }
        i += 1;
    }
}

/// The parts with their env, secrets, ports, Dockerfiles, stores and health routes.
pub fn finish_parts(drafts: &[Draft], repo: &Repo, stores: &[StoreFact]) -> Vec<Part> {
    let compose = compose_services(repo);
    let mut taken: HashSet<String> = HashSet::new();
    let mut out = Vec::new();
    for d in drafts {
        let files = part_files(repo, d, drafts);
        let docker = dockerfile_of(repo, &d.dir, &compose);
        let env = if d.family == Family::Mobile { Vec::new() } else { env_of(&files, repo, &d.dir) };
        let deps: Vec<&str> = d.manifest.map(|i| repo.manifests[i].deps.names().collect()).unwrap_or_default();
        let paths: HashSet<&str> = files.iter().map(|f| f.path.as_str()).collect();
        let mut uses: Vec<usize> = Vec::new();
        for (i, s) in stores.iter().enumerate() {
            let listed = deps.iter().any(|dep| s.deps.contains(*dep));
            let touched = s.files.iter().any(|f| paths.contains(f.as_str()));
            if listed || touched {
                uses.push(i);
            }
        }
        let id = unique_id(d, &taken);
        taken.insert(id.clone());
        let no_uses = d.family == Family::Mobile || (d.kind == PartKind::Web && !re!(r"Next\.js|Nuxt").is_match(&d.runtime));
        out.push(Part {
            id,
            kind: d.kind,
            name: d.name.clone(),
            runtime: d.runtime.clone(),
            dir: d.dir.clone(),
            entry: entry_of(repo, d, &files),
            port: port_of(repo, d, &files, docker, &compose),
            dockerfile: docker.map(|x| x.file.clone()),
            secrets: env.iter().filter(|n| is_secret(n)).cloned().collect(),
            env,
            uses: if no_uses { Vec::new() } else { uses },
            health: if d.kind == PartKind::Api { health_of(&files, &deps) } else { None },
        });
    }
    out
}

pub fn platforms_of(parts: &[Part]) -> Platforms {
    let has = |kinds: &[PartKind]| parts.iter().any(|p| kinds.contains(&p.kind));
    Platforms {
        web: has(&[PartKind::Web]),
        ios: has(&[PartKind::Ios]),
        android: has(&[PartKind::Android]),
        desktop: has(&[PartKind::Desktop]),
        server: has(&[PartKind::Api, PartKind::Worker]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secret_names() {
        for yes in ["STRIPE_KEY", "DATABASE_URL", "SENTRY_DSN", "DB_PASSWORD", "REDIS_URL", "API_TOKEN", "MONGO_URI", "MYSQL_URL", "SECRET"] {
            assert!(is_secret(yes), "{yes}");
        }
        for no in ["PORT", "PAY_URL", "API_KEYS_FILE", "MAIL_URL", "BANK_URL", "DB_USER", "KEY_PATH", "NODE_ENV", ""] {
            assert!(!is_secret(no), "{no}");
        }
    }
}
