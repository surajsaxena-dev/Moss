//! The Java projects of a repo (`javaProjects` of Rumi's `devtools/java.ts`): one for each build root,
//! and one with the build "none" for the Java files outside all build roots. The model reads at most
//! 5,000 Java files, and no file larger than 512 KB. It reads files only: it runs nothing.

use super::buildfiles::{catalog_plugins, gradle_includes, gradle_main_class, gradle_plugins, gradle_release, pom_facts};
use super::model::{JavaBuild, JavaMain, JavaModule, JavaProject, JavaTestClass};
use super::scan::{JavaFacts, scan_java};
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::sync::LazyLock;

/// The most Java files that the model reads, and the largest file that it reads.
pub const MAX_FILES: usize = 5000;
pub const MAX_FILE: usize = 512 * 1024;

/// Folders that never hold a build root or a source file of the project.
const IGNORED: &[&str] = &["node_modules", "buildSrc", "build", "target", "out"];
/// The output folders of a module.
const OUTPUT: &[&str] = &["build", "target", "out", "bin"];

/// A file of the standard layout: src/<set>/java/...
static STANDARD: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"(?:^|/)src/[^/]+/java/").ok());
static SRC_JAVA: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"^(.*?src/[^/]+/java)/").ok());

pub fn dir_of(path: &str) -> &str {
    path.rfind('/').map_or("", |i| &path[..i])
}

pub fn base_name(path: &str) -> &str {
    path.rfind('/').map_or(path, |i| &path[i + 1..])
}

pub fn join_repo(dir: &str, name: &str) -> String {
    if dir.is_empty() { name.to_owned() } else { format!("{dir}/{name}") }
}

/// True when the path is the folder or is in it.
pub fn within(path: &str, dir: &str) -> bool {
    dir.is_empty() || path == dir || (path.starts_with(dir) && path.as_bytes().get(dir.len()) == Some(&b'/'))
}

fn rel_to<'a>(path: &'a str, dir: &str) -> &'a str {
    if dir.is_empty() { path } else { path.get(dir.len() + 1..).unwrap_or("") }
}

fn ignored_path(dir: &str) -> bool {
    !dir.is_empty() && dir.split('/').any(|s| IGNORED.contains(&s) || s.starts_with('.'))
}

/// The folders above a folder, from the root down. The root has none.
fn ancestors(dir: &str) -> Vec<String> {
    if dir.is_empty() {
        return Vec::new();
    }
    let parts: Vec<&str> = dir.split('/').collect();
    let mut out = vec![String::new()];
    for i in 1..parts.len() {
        out.push(parts[..i].join("/"));
    }
    out
}

/// The project path of a Gradle subproject: ":" for the root, ":libs:core" for "libs/core".
fn gradle_path(root_dir: &str, module_dir: &str) -> String {
    let rel = if module_dir == root_dir { "" } else { rel_to(module_dir, root_dir) };
    if rel.is_empty() { ":".to_owned() } else { format!(":{}", rel.split('/').collect::<Vec<_>>().join(":")) }
}

/// A build root: the folder of a Gradle or a Maven build.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuildRoot {
    pub dir: String,
    pub build: JavaBuild,
}

/// The build roots of a repo. A Gradle root is a folder with a settings file, or a folder with a build
/// file and no settings file above it. A Maven root is a folder with a pom.xml and no pom.xml above it.
/// When a folder has both, Gradle wins.
pub fn build_roots<S: AsRef<str>>(paths: &[S]) -> Vec<BuildRoot> {
    let mut settings: HashSet<String> = HashSet::new();
    let mut gradle: BTreeSet<String> = BTreeSet::new();
    let mut maven: BTreeSet<String> = BTreeSet::new();
    for p in paths {
        let p = p.as_ref();
        let dir = dir_of(p);
        if ignored_path(dir) {
            continue;
        }
        match base_name(p) {
            "settings.gradle" | "settings.gradle.kts" => {
                settings.insert(dir.to_owned());
            }
            "build.gradle" | "build.gradle.kts" => {
                gradle.insert(dir.to_owned());
            }
            "pom.xml" => {
                maven.insert(dir.to_owned());
            }
            _ => {}
        }
    }
    let under = |dir: &str, set: &dyn Fn(&str) -> bool| ancestors(dir).iter().any(|a| set(a));
    let mut roots: BTreeMap<String, JavaBuild> = BTreeMap::new();
    for d in &settings {
        roots.insert(d.clone(), JavaBuild::Gradle);
    }
    for d in &gradle {
        if !settings.contains(d) && !under(d, &|a| settings.contains(a)) {
            roots.insert(d.clone(), JavaBuild::Gradle);
        }
    }
    for d in &maven {
        if !roots.contains_key(d) && !under(d, &|a| maven.contains(a)) {
            roots.insert(d.clone(), JavaBuild::Maven);
        }
    }
    roots.into_iter().map(|(dir, build)| BuildRoot { dir, build }).collect()
}

/// The folder of the package root of a file: "a/src/main/java" for a/src/main/java/x/y/Foo.java in package x.y.
fn source_root(path: &str, pkg: Option<&str>) -> String {
    let dir = dir_of(path);
    match pkg {
        None => SRC_JAVA.as_ref().and_then(|r| r.captures(path)).map_or_else(|| dir.to_owned(), |c| c[1].to_owned()),
        Some("") => dir.to_owned(),
        Some(pkg) => {
            let tail = pkg.replace('.', "/");
            if dir == tail {
                String::new()
            } else if dir.ends_with(&format!("/{tail}")) {
                dir[..dir.len() - tail.len() - 1].to_owned()
            } else {
                dir.to_owned()
            }
        }
    }
}

/// A folder of tests: src/test/java, src/integrationTest/java, or a folder named test or tests.
fn is_test_root(root: &str) -> bool {
    let parts: Vec<&str> = root.split('/').collect();
    if let Some(src) = parts.iter().rposition(|p| *p == "src")
        && parts.get(src + 1).is_some_and(|p| p.to_lowercase().contains("test"))
    {
        return true;
    }
    parts.iter().any(|p| *p == "test" || *p == "tests")
}

/// A file that was read, and what it holds. `facts` is None for a file that was not read.
struct Scanned {
    path: String,
    facts: Option<JavaFacts>,
}

struct Found {
    source_roots: Vec<String>,
    test_roots: Vec<String>,
    mains: Vec<JavaMain>,
    test_classes: Vec<JavaTestClass>,
}

/// The roots, the mains and the test classes of a list of scanned files.
fn collect(scanned: Vec<Scanned>) -> Found {
    let mut roots: BTreeSet<String> = BTreeSet::new();
    let mut mains: Vec<JavaMain> = Vec::new();
    let mut test_classes: Vec<JavaTestClass> = Vec::new();
    for Scanned { path, facts } in scanned {
        roots.insert(source_root(&path, facts.as_ref().map(|f| f.pkg.as_str())));
        for m in facts.iter().flat_map(|f| f.mains.iter()) {
            mains.push(JavaMain { class_name: m.class_name.clone(), file: path.clone(), line: m.line, spring: m.spring });
        }
        for t in facts.iter().flat_map(|f| f.tests.iter()) {
            test_classes.push(JavaTestClass { class_name: t.class_name.clone(), file: path.clone(), methods: t.methods.clone() });
        }
    }
    mains.sort_by(|a, b| (&a.class_name, &a.file).cmp(&(&b.class_name, &b.file)));
    test_classes.sort_by(|a, b| (&a.class_name, &a.file).cmp(&(&b.class_name, &b.file)));
    let (test_roots, source_roots): (Vec<String>, Vec<String>) = roots.into_iter().partition(|r| is_test_root(r));
    Found { source_roots, test_roots, mains, test_classes }
}

/// Reads and scans files, with a budget of files.
struct Scanner<'a> {
    read: &'a dyn Fn(&str) -> Option<String>,
    budget: usize,
}

impl Scanner<'_> {
    fn scan(&mut self, path: &str) -> Scanned {
        if self.budget == 0 {
            return Scanned { path: path.to_owned(), facts: None };
        }
        self.budget -= 1;
        let facts = (self.read)(path).filter(|t| t.len() <= MAX_FILE).map(|t| scan_java(&t));
        Scanned { path: path.to_owned(), facts }
    }
}

fn build_project(
    root: &BuildRoot,
    files: &[String],
    all: &HashSet<&str>,
    read: &dyn Fn(&str) -> Option<String>,
    scanner: &mut Scanner<'_>,
    owner: &dyn Fn(&str) -> Option<String>,
) -> JavaProject {
    let BuildRoot { dir, build } = root;
    let gradle = *build == JavaBuild::Gradle;
    // The modules: the root, the folders with a build file, and the projects of settings.gradle.
    let mut module_dirs: BTreeSet<String> = BTreeSet::new();
    module_dirs.insert(dir.clone());
    let build_names: &[&str] = if gradle { &["build.gradle.kts", "build.gradle"] } else { &["pom.xml"] };
    for p in all {
        if !within(p, dir) || !build_names.contains(&base_name(p)) || owner(p).as_deref() != Some(dir.as_str()) {
            continue;
        }
        let d = dir_of(p);
        if !ignored_path(rel_to(d, dir)) {
            module_dirs.insert(d.to_owned());
        }
    }
    if gradle {
        let settings = read(&join_repo(dir, "settings.gradle.kts")).or_else(|| read(&join_repo(dir, "settings.gradle"))).unwrap_or_default();
        for rel in gradle_includes(&settings) {
            let d = join_repo(dir, &rel);
            if files.iter().any(|f| within(f, &d)) {
                module_dirs.insert(d);
            }
        }
    }
    let catalog = if gradle { catalog_plugins(&read(&join_repo(dir, "gradle/libs.versions.toml")).unwrap_or_default()) } else { HashMap::new() };
    let mut releases: Vec<Option<String>> = Vec::new();
    let mut modules: Vec<JavaModule> = Vec::new();
    for m in &module_dirs {
        if gradle {
            let file = ["build.gradle.kts", "build.gradle"].iter().map(|name| join_repo(m, name)).find(|f| all.contains(f.as_str()));
            let text = file.and_then(|f| read(&f)).unwrap_or_default();
            releases.push(gradle_release(&text));
            modules.push(JavaModule { dir: m.clone(), name: gradle_path(dir, m), plugins: gradle_plugins(&text, &catalog), main_class: gradle_main_class(&text) });
        } else {
            let facts = pom_facts(&read(&join_repo(m, "pom.xml")).unwrap_or_default());
            releases.push(facts.release);
            let name = if facts.artifact_id.is_empty() { base_name(m).to_owned() } else { facts.artifact_id };
            modules.push(JavaModule { dir: m.clone(), name, plugins: facts.plugins, main_class: None });
        }
    }

    // Leave out the output folders of each module (generated sources, for example).
    let mut deepest: Vec<&String> = module_dirs.iter().collect();
    deepest.sort_by_key(|m| std::cmp::Reverse(m.len()));
    let sources: Vec<&String> = files
        .iter()
        .filter(|p| {
            let module = deepest.iter().find(|m| within(p, m)).map_or(dir.as_str(), |m| m.as_str());
            !OUTPUT.contains(&rel_to(p, module).split('/').next().unwrap_or(""))
        })
        .collect();
    // A build with the standard layout compiles only src/<set>/java. Other files are not its code.
    let standard: Vec<&String> = sources.iter().copied().filter(|p| STANDARD.as_ref().is_some_and(|r| r.is_match(p))).collect();
    let chosen = if standard.is_empty() { &sources } else { &standard };
    let found = collect(chosen.iter().map(|p| scanner.scan(p)).collect());

    let mut plugins: Vec<String> = Vec::new();
    for p in modules.iter().flat_map(|m| m.plugins.iter()) {
        if !plugins.contains(p) {
            plugins.push(p.clone());
        }
    }
    let wrapper_name = if gradle { "gradlew" } else { "mvnw" };
    JavaProject {
        dir: dir.clone(),
        build: *build,
        wrapper: all.contains(join_repo(dir, wrapper_name).as_str()),
        kotlin_dsl: gradle && (all.contains(join_repo(dir, "build.gradle.kts").as_str()) || all.contains(join_repo(dir, "settings.gradle.kts").as_str())),
        source_roots: found.source_roots,
        test_roots: found.test_roots,
        mains: found.mains,
        test_classes: found.test_classes,
        plugins,
        java_release: releases.into_iter().flatten().next(),
        modules,
    }
}

/// The deepest folder that holds all the folders.
fn common_folder(folders: &[String]) -> String {
    let mut parts: Option<Vec<&str>> = None;
    for folder in folders {
        let dir: Vec<&str> = folder.split('/').filter(|p| !p.is_empty()).collect();
        parts = Some(match parts {
            None => dir,
            Some(prev) => {
                let k = prev.iter().zip(dir.iter()).take_while(|(a, b)| a == b).count();
                prev[..k].to_vec()
            }
        });
    }
    parts.unwrap_or_default().join("/")
}

/// The Java projects of a repo. `read` gives the text of a file of `paths` (None for a file that is not
/// there, is large or is binary). `paths` are the files of the project, with "/".
pub fn java_projects_from<S: AsRef<str>>(read: &dyn Fn(&str) -> Option<String>, paths: &[S]) -> Vec<JavaProject> {
    let paths: Vec<&str> = paths.iter().map(AsRef::as_ref).collect();
    let all: HashSet<&str> = paths.iter().copied().collect();
    let roots = build_roots(&paths);
    let mut deepest: Vec<&BuildRoot> = roots.iter().collect();
    deepest.sort_by_key(|r| std::cmp::Reverse(r.dir.len()));
    let owner = |path: &str| deepest.iter().find(|r| within(dir_of(path), &r.dir)).map(|r| r.dir.clone());
    let mut owned: HashMap<String, Vec<String>> = HashMap::new();
    let mut loose: Vec<String> = Vec::new();
    let mut sorted = paths.clone();
    sorted.sort_unstable();
    for p in sorted {
        if !p.ends_with(".java") || p.split('/').any(|s| s == "node_modules" || s == "buildSrc" || s.starts_with('.')) {
            continue;
        }
        match owner(p) {
            None => loose.push(p.to_owned()),
            Some(dir) => owned.entry(dir).or_default().push(p.to_owned()),
        }
    }
    let mut scanner = Scanner { read, budget: MAX_FILES };
    let none: Vec<String> = Vec::new();
    let mut projects: Vec<JavaProject> =
        roots.iter().map(|r| build_project(r, owned.get(&r.dir).unwrap_or(&none), &all, read, &mut scanner, &owner)).collect();
    // Build output can be anywhere in a folder with no build tool.
    let plain: Vec<&String> = loose.iter().filter(|p| !p.split('/').any(|s| IGNORED.contains(&s))).collect();
    if !plain.is_empty() {
        let found = collect(plain.iter().map(|p| scanner.scan(p)).collect());
        let folders: Vec<String> = found.source_roots.iter().chain(found.test_roots.iter()).cloned().collect();
        projects.push(JavaProject {
            // The folder that holds all the source roots.
            dir: common_folder(&folders),
            build: JavaBuild::None,
            wrapper: false,
            kotlin_dsl: false,
            source_roots: found.source_roots,
            test_roots: found.test_roots,
            mains: found.mains,
            test_classes: found.test_classes,
            plugins: Vec::new(),
            java_release: None,
            modules: Vec::new(),
        });
    }
    projects.sort_by(|a, b| a.dir.cmp(&b.dir));
    projects
}
