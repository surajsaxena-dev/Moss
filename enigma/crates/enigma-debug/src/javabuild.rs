//! How a Java program is built and run, and which main classes a project has.
//!
//! - A project with a build tool (Gradle or Maven) is built with that tool, offline, and its
//!   classpath comes from the tool. The wrapper (gradlew, mvnw) runs only when its distribution is
//!   on this computer: a wrapper with no distribution would download it.
//! - A folder with no build tool is compiled with `javac` into the data folder of Enigma. Enigma
//!   never writes classes into the project itself.
//! - Nothing here downloads or installs a program.

use crate::javasrc::scan_java;
use crate::manager::make_private_dir;
use crate::repofiles::{Runner, at, base_of, build_roots, dir_of, list_files, read_small};
use crate::testruns::wrapper_ready;
use crate::types::Tools;
use enigma_core::{Core, EngineError, Repo, Result};
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::Arc;

const MAX_FILES: usize = 5000;
const MAX_FILE: u64 = 512 * 1024;

pub struct Step {
    pub argv: Vec<String>,
    pub cwd: PathBuf,
    pub label: String,
}

/// A function that reads the classpath from the output of the last step.
pub type ClasspathReader = Box<dyn Fn(&str) -> Vec<String> + Send + Sync>;

pub enum Classpath {
    Known(Vec<String>),
    /// The classpath comes from the output of the last step.
    FromOutput(ClasspathReader),
}

impl Classpath {
    pub fn resolve(&self, last_output: &str) -> Vec<String> {
        match self {
            Classpath::Known(v) => v.clone(),
            Classpath::FromOutput(f) => f(last_output),
        }
    }
}

pub struct Plan {
    pub steps: Vec<Step>,
    pub classpath: Classpath,
}

/// A main class of a Java project: its binary name, its file and the folder of its build.
#[derive(Debug, Clone)]
pub struct JavaMain {
    pub class_name: String,
    pub file: String,
    pub project: String,
}

fn within(path: &str, dir: &str) -> bool {
    dir.is_empty() || path == dir || path.starts_with(&format!("{dir}/"))
}

fn skipped_source(path: &str) -> bool {
    path.split('/').any(|s| s == "node_modules" || s == "buildSrc" || s.starts_with('.'))
}

/// The main classes of the Java files of a project, with the build root that owns each file.
pub fn java_mains(root: &Path, paths: &[String]) -> Vec<JavaMain> {
    let roots = build_roots(paths);
    let mut out = Vec::new();
    let mut budget = MAX_FILES;
    for p in paths.iter().filter(|p| p.ends_with(".java") && !skipped_source(p)) {
        if budget == 0 {
            break;
        }
        budget -= 1;
        let Some(text) = read_small(root, p, MAX_FILE) else { continue };
        let facts = scan_java(&text);
        if facts.mains.is_empty() {
            continue;
        }
        let owner = roots.iter().filter(|(d, _)| within(dir_of(p), d)).max_by_key(|(d, _)| d.len()).map(|(d, _)| d.clone()).unwrap_or_default();
        for m in facts.mains {
            out.push(JavaMain { class_name: m.class_name, file: p.clone(), project: owner.clone() });
        }
    }
    out.sort_by(|a, b| (&a.class_name, &a.file).cmp(&(&b.class_name, &b.file)));
    out
}

/// The output folders of a build that exist: build/classes/java/main, build/resources/main,
/// target/classes, and the folders in out/production. Use it when the build tool cannot print the
/// classpath. `modules` are the folders of the modules, relative to the project folder.
pub fn default_classpath(project_dir: &Path, modules: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for m in modules {
        let base = if m.is_empty() { project_dir.to_path_buf() } else { project_dir.join(m) };
        for rel in ["build/classes/java/main", "build/resources/main", "target/classes"] {
            let p = base.join(rel);
            if p.is_dir() {
                out.push(p.to_string_lossy().into_owned());
            }
        }
        let production = base.join("out").join("production");
        if let Ok(rd) = std::fs::read_dir(&production) {
            let mut names: Vec<_> = rd.flatten().map(|e| e.path()).filter(|p| p.is_dir()).collect();
            names.sort();
            out.extend(names.into_iter().map(|p| p.to_string_lossy().into_owned()));
        }
    }
    let mut seen = BTreeSet::new();
    out.retain(|p| seen.insert(p.clone()));
    out
}

/// The classpaths from the output of mossClasspath (Gradle: all MOSS_CP lines, for each project)
/// or from the classpath file of Maven. Only absolute paths count, each one once.
pub fn parse_classpath(text: &str) -> Vec<String> {
    let mut main: Vec<String> = Vec::new();
    let add = |main: &mut Vec<String>, value: &str| {
        for raw in value.split(':') {
            let e = raw.trim();
            if !e.is_empty() && Path::new(e).is_absolute() && !main.iter().any(|m| m == e) {
                main.push(e.to_owned());
            }
        }
    };
    let mut gradle = false;
    for line in text.lines() {
        if let Some(v) = line.strip_prefix("MOSS_CP=") {
            add(&mut main, v);
            gradle = true;
        } else if line.starts_with("MOSS_TEST_CP=") || line.starts_with("MOSS_CP_ERROR=") || line.starts_with("MOSS_TEST_CP_ERROR=") {
            gradle = true;
        }
    }
    if !gradle {
        for line in text.lines() {
            add(&mut main, line);
        }
    }
    main
}

/// A Gradle init script (Groovy). It adds the task "mossClasspath" to each project with the java
/// plugin. The task prints "MOSS_CP=<main runtime classpath>" and "MOSS_TEST_CP=<test runtime
/// classpath>". When a classpath does not resolve (offline, with a dependency that is not in the
/// cache), the task prints "MOSS_CP_ERROR=<message>" and does not fail.
pub const GRADLE_CLASSPATH_INIT: &str = "// Moss: print the runtime classpaths of each Java project of the build.
// Moss runs: gradle --offline -q --init-script <this file> mossClasspath
allprojects { project ->
  project.plugins.withId('java') {
    def sets = project.extensions.getByName('sourceSets')
    def line = { String key, String setName ->
      project.providers.provider {
        def files = sets.findByName(setName)?.runtimeClasspath
        if (files == null) return ''
        try {
          return key + '=' + files.asPath
        } catch (Exception e) {
          return key + '_ERROR=' + String.valueOf(e.message).readLines().join(' ')
        }
      }
    }
    def mainLine = line('MOSS_CP', 'main')
    def testLine = line('MOSS_TEST_CP', 'test')
    project.tasks.register('mossClasspath') { task ->
      task.group = 'help'
      task.description = 'Prints the runtime classpaths for Moss.'
      task.doLast {
        for (text in [mainLine.get(), testLine.get()]) {
          if (text) System.out.println(text)
        }
      }
    }
  }
}
";

/// The `javac` argument list for Java files with no build tool. `out_dir` must be a folder of the
/// data folder of Enigma, never a folder of the project. A file name that starts with "-" or "@"
/// gets "./", so javac does not read it as an option or as an argument file.
pub fn plain_compile_argv(javac: &str, files: &[String], out_dir: &str) -> Vec<String> {
    let mut argv = vec![javac.to_owned(), "-g".to_owned(), "-d".to_owned(), out_dir.to_owned()];
    argv.extend(files.iter().map(|f| if f.starts_with('-') || f.starts_with('@') { format!("./{f}") } else { f.clone() }));
    argv
}

fn is_test_root_path(p: &str) -> bool {
    let parts: Vec<&str> = p.split('/').collect();
    parts.windows(2).any(|w| w[0] == "src" && w[1].to_ascii_lowercase().contains("test")) || parts.iter().any(|s| *s == "test" || *s == "tests")
}

/// The plan to build and run a Java main class of a repo.
pub async fn plan(core: &Arc<Core>, repo: &Repo, project_dir: &str, main: &str, _tools: &Tools) -> Result<Plan> {
    let root = repo.root.clone();
    let paths = tokio::task::spawn_blocking({
        let root = root.clone();
        move || list_files(&root, 60_000)
    })
    .await
    .map_err(|_| EngineError::internal("The search for Java files stopped."))?;
    let mains = {
        let (root, paths) = (root.clone(), paths.clone());
        tokio::task::spawn_blocking(move || java_mains(&root, &paths)).await.map_err(|_| EngineError::internal("The search for Java files stopped."))?
    };
    let found = mains
        .iter()
        .find(|m| m.class_name == main && m.project == project_dir)
        .or_else(|| mains.iter().find(|m| m.class_name == main))
        .ok_or_else(|| EngineError::not_found(format!("The repo has no main class {main}.")))?
        .clone();
    let roots = build_roots(&paths);
    let owner = roots.iter().find(|(d, _)| *d == found.project).cloned();
    let dir = found.project.clone();
    let cwd = if dir.is_empty() { root.clone() } else { root.join(&dir) };
    let runtime = core.data_dir.join("runtime").join("java");
    make_private_dir(&runtime)?;
    let dirs = crate::proc::search_path(&core.home);
    let Some((_, build)) = owner else {
        // Compile into the data folder of Enigma: Enigma never writes classes into the project.
        let javac = crate::proc::find_jdk_program("javac", &dirs).ok_or_else(|| EngineError::unavailable("This computer has no javac (a JDK)."))?;
        let in_build = |p: &str| roots.iter().any(|(d, _)| within(dir_of(p), d));
        let main_in_tests = is_test_root_path(&found.file);
        let files: Vec<String> = paths
            .iter()
            .filter(|p| p.ends_with(".java") && !skipped_source(p) && !in_build(p) && (main_in_tests || !is_test_root_path(p)))
            .take(MAX_FILES)
            .map(|p| root.join(p).to_string_lossy().into_owned())
            .collect();
        if files.is_empty() {
            return Err(EngineError::not_found("The repo has no Java files."));
        }
        let out_dir = runtime.join(format!("classes-{}", repo.id));
        let _ = std::fs::remove_dir_all(&out_dir);
        make_private_dir(&out_dir)?;
        let argv = plain_compile_argv(&javac.to_string_lossy(), &files, &out_dir.to_string_lossy());
        return Ok(Plan { steps: vec![Step { argv, cwd: root, label: "Compiling with javac…".into() }], classpath: Classpath::Known(vec![out_dir.to_string_lossy().into_owned()]) });
    };
    let (tool, name) = if build == Runner::Gradle { ("gradle", "Gradle") } else { ("mvn", "Maven") };
    let wrapper = paths.iter().any(|p| *p == at(&dir, if build == Runner::Gradle { "gradlew" } else { "mvnw" }));
    let ready = wrapper && wrapper_ready(&root, &dir, build, &core.home);
    let computer = crate::proc::find_program(tool, &dirs);
    if !ready && computer.is_none() {
        return Err(EngineError::unavailable(if wrapper {
            format!("The wrapper of this repo would download {name}. Enigma downloads nothing: run the wrapper once in a terminal, or install {name}.")
        } else {
            format!("This computer has no {name}.")
        }));
    }
    // The wrapper (with its distribution on this computer), else the tool of the computer.
    let program = if ready { cwd.join(if build == Runner::Gradle { "gradlew" } else { "mvnw" }) } else { computer.unwrap_or_default() };
    let program = program.to_string_lossy().into_owned();
    let init = runtime.join("moss-classpath.gradle");
    std::fs::write(&init, GRADLE_CLASSPATH_INIT)?;
    let out_file = runtime.join(format!("classpath-{}.txt", repo.id));
    let _ = std::fs::remove_file(&out_file);
    let mut steps = Vec::new();
    let (compile, cp): (Vec<String>, Vec<String>) = if build == Runner::Gradle {
        (
            vec![program.clone(), "--offline".into(), "classes".into()],
            vec![program.clone(), "--offline".into(), "-q".into(), "--init-script".into(), init.to_string_lossy().into_owned(), "mossClasspath".into()],
        )
    } else {
        (
            vec![program.clone(), "-o".into(), "compile".into()],
            vec![
                program.clone(),
                "-o".into(),
                "-q".into(),
                "dependency:build-classpath".into(),
                format!("-Dmdep.outputFile={}", out_file.display()),
                "-Dmdep.includeScope=runtime".into(),
            ],
        )
    };
    steps.push(Step { argv: compile, cwd: cwd.clone(), label: format!("Building with {name} (offline)…") });
    steps.push(Step { argv: cp, cwd: cwd.clone(), label: "Reading the classpath…".into() });
    // The folders of the modules, relative to the folder of the build.
    let build_files: &[&str] = if build == Runner::Gradle { &["build.gradle", "build.gradle.kts"] } else { &["pom.xml"] };
    let mut modules: BTreeSet<String> = BTreeSet::from([String::new()]);
    for p in &paths {
        if within(p, &dir) && build_files.contains(&base_of(p)) && !skipped_source(p) {
            let d = dir_of(p);
            let rel = if d == dir { String::new() } else if dir.is_empty() { d.to_owned() } else { d[dir.len() + 1..].to_owned() };
            if !rel.split('/').any(|s| matches!(s, "build" | "target" | "out" | "bin")) {
                modules.insert(rel);
            }
        }
    }
    let modules: Vec<String> = modules.into_iter().collect();
    let is_maven = build == Runner::Maven;
    let own_cwd = cwd.clone();
    Ok(Plan {
        steps,
        classpath: Classpath::FromOutput(Box::new(move |output| {
            let text = if is_maven { std::fs::read_to_string(&out_file).unwrap_or_default() } else { output.to_owned() };
            let found = parse_classpath(&text);
            let mut all = default_classpath(&own_cwd, &modules);
            for f in found {
                if !all.contains(&f) {
                    all.push(f);
                }
            }
            all
        })),
    })
}

/// The source file of a Java class (by its dotted name), for the profile of a run.
pub fn class_file(root: &Path, _paths: &[String], class_name: &str) -> Option<String> {
    let outer = class_name.split('$').next().unwrap_or(class_name);
    let rel = format!("{}.java", outer.replace('.', "/"));
    for base in ["src/main/java", "src/test/java", "src", "app/src/main/java", ""] {
        let p = if base.is_empty() { root.join(&rel) } else { root.join(base).join(&rel) };
        if p.is_file() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn classpath_of_gradle_and_maven() {
        let g = "RUMI_CP=x\nMOSS_CP=/a/classes:/b/lib.jar:relative\nMOSS_TEST_CP=/t/classes\nMOSS_CP=/a/classes:/c.jar\nMOSS_CP_ERROR=offline\n";
        assert_eq!(parse_classpath(g), ["/a/classes", "/b/lib.jar", "/c.jar"]);
        // Maven writes one line with the classpath.
        assert_eq!(parse_classpath("/m/a.jar:/m/b.jar\n"), ["/m/a.jar", "/m/b.jar"]);
        assert!(parse_classpath("").is_empty());
    }

    #[test]
    fn plain_compile_is_safe() {
        let a = plain_compile_argv("/usr/bin/javac", &["-X.java".into(), "@args".into(), "/r/A.java".into()], "/h/out");
        assert_eq!(a, ["/usr/bin/javac", "-g", "-d", "/h/out", "./-X.java", "./@args", "/r/A.java"]);
    }

    #[test]
    fn finds_main_classes_by_project() {
        let d = tempfile::tempdir().unwrap();
        let w = |p: &str, t: &str| {
            let f = d.path().join(p);
            std::fs::create_dir_all(f.parent().unwrap()).unwrap();
            std::fs::write(f, t).unwrap();
        };
        w("app/build.gradle", "plugins { id 'java' }");
        w("app/src/main/java/com/shop/App.java", "package com.shop;\npublic class App { public static void main(String[] a) {} }\n");
        w("tools/Util.java", "public class Util { public static void main(String... a) {} }\n");
        w("tools/Lib.java", "class Lib { void f() {} }\n");
        let paths = list_files(d.path(), 100);
        let m = java_mains(d.path(), &paths);
        let got: Vec<(&str, &str, &str)> = m.iter().map(|m| (m.class_name.as_str(), m.file.as_str(), m.project.as_str())).collect();
        assert_eq!(got, [("Util", "tools/Util.java", ""), ("com.shop.App", "app/src/main/java/com/shop/App.java", "app")]);
        w("src/com/Foo.java", "package com;\nclass Foo {}\n");
        let paths = list_files(d.path(), 100);
        let found = class_file(d.path(), &paths, "com.Foo$Inner").unwrap();
        assert!(found.ends_with("src/com/Foo.java"));
        assert!(class_file(d.path(), &paths, "com.Missing").is_none());
    }

    #[test]
    fn default_classpath_has_the_output_folders() {
        let d = tempfile::tempdir().unwrap();
        for p in ["build/classes/java/main", "build/resources/main", "core/target/classes", "out/production/m1"] {
            std::fs::create_dir_all(d.path().join(p)).unwrap();
        }
        let cp = default_classpath(d.path(), &[String::new(), "core".to_owned()]);
        let rel: Vec<String> = cp.iter().map(|p| p.strip_prefix(d.path().to_str().unwrap()).unwrap().to_owned()).collect();
        assert_eq!(rel, ["/build/classes/java/main", "/build/resources/main", "/out/production/m1", "/core/target/classes"]);
    }
}
