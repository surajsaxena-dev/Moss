//! The tasks of a Java project and the argument lists that build, test and run it (`javaTasks`,
//! `compileCommand`, `classpathCommand`, `parseClasspath`, `defaultClasspath`, `plainCompileArgv` of
//! Rumi's `devtools/java.ts`), and the check of a wrapper (`wrapperReady` of Rumi's `services/debug.ts`).
//!
//! This file builds argument lists only. It starts nothing and downloads nothing: a module that runs a
//! task (the debug module) runs the list itself, with the consent "shell". Gradle runs with "--offline"
//! and Maven with "-o". A build with no build tool compiles into a folder of the data of Enigma, never
//! into the project (`plain_compile_argv`).

use super::model::{JavaBuild, JavaProject, JavaTask, SPRING_BOOT_GRADLE, SPRING_BOOT_MAVEN};
use super::project::within;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

fn gradle_program(p: &JavaProject) -> String {
    if p.wrapper { "./gradlew" } else { "gradle" }.to_owned()
}

fn maven_program(p: &JavaProject) -> String {
    if p.wrapper { "./mvnw" } else { "mvn" }.to_owned()
}

fn task(id: String, label: String, argv: Vec<String>) -> JavaTask {
    JavaTask { id, label, argv, needs_classpath: false, main_class: None, test_classpath: false }
}

fn strings(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|s| (*s).to_owned()).collect()
}

/// The tasks of a project: build, test and run with Gradle or Maven, and one "java:main:<class>" task
/// for each main class. A main class that the application plugin names runs with Gradle "run". A Spring
/// Boot main class runs with "bootRun" (Gradle) or "spring-boot:run" (a Maven build with one module).
/// Any other main class runs with "java -cp": its task has an empty argument list and `needs_classpath`.
/// Each argument list runs in the folder of the project.
pub fn java_tasks(project: &JavaProject) -> Vec<JavaTask> {
    let mut out: Vec<JavaTask> = Vec::new();
    let multi = project.modules.len() > 1;
    let has = |plugin: &str| project.plugins.iter().any(|p| p == plugin);
    match project.build {
        JavaBuild::Gradle => {
            let g = gradle_program(project);
            let mut add = |name: &str, label: &str| out.push(task(format!("gradle:{name}"), label.to_owned(), vec![g.clone(), "--offline".to_owned(), name.to_owned()]));
            add("build", "Gradle build");
            add("test", "Gradle test");
            if has("application") {
                add("run", "Gradle run");
            }
            if has(SPRING_BOOT_GRADLE) {
                add("bootRun", "Gradle bootRun");
            }
        }
        JavaBuild::Maven => {
            let m = maven_program(project);
            let mut add = |name: &str, label: &str| out.push(task(format!("maven:{name}"), label.to_owned(), vec![m.clone(), "-o".to_owned(), name.to_owned()]));
            add("compile", "Maven compile");
            add("test", "Maven test");
            add("package", "Maven package");
            if has(SPRING_BOOT_MAVEN) {
                add("spring-boot:run", "Maven spring-boot:run");
            }
        }
        JavaBuild::None => {}
    }
    let mut modules: Vec<_> = project.modules.iter().collect();
    modules.sort_by_key(|m| std::cmp::Reverse(m.dir.len()));
    for main in &project.mains {
        let base = |argv: Vec<String>| JavaTask {
            id: format!("java:main:{}", main.class_name),
            label: format!("Run {}", main.class_name),
            argv,
            needs_classpath: false,
            main_class: Some(main.class_name.clone()),
            test_classpath: false,
        };
        let module = modules.iter().find(|m| within(&main.file, &m.dir)).copied();
        if let (JavaBuild::Gradle, Some(module)) = (project.build, module) {
            // In a build with subprojects, a task path names the one project.
            let prefix = if !multi {
                String::new()
            } else if module.name == ":" {
                ":".to_owned()
            } else {
                format!("{}:", module.name)
            };
            let g = gradle_program(project);
            let has_module = |plugin: &str| module.plugins.iter().any(|p| p == plugin);
            if has_module("application") && module.main_class.as_deref() == Some(main.class_name.as_str()) {
                out.push(base(vec![g, "--offline".to_owned(), format!("{prefix}run")]));
                continue;
            }
            if main.spring && has_module(SPRING_BOOT_GRADLE) {
                out.push(base(vec![g, "--offline".to_owned(), format!("{prefix}bootRun")]));
                continue;
            }
        }
        if project.build == JavaBuild::Maven && !multi && main.spring && module.is_some_and(|m| m.plugins.iter().any(|p| p == SPRING_BOOT_MAVEN)) {
            out.push(base(vec![maven_program(project), "-o".to_owned(), "spring-boot:run".to_owned()]));
            continue;
        }
        let in_tests = project.test_roots.iter().any(|r| within(&main.file, r));
        let mut t = base(Vec::new());
        t.needs_classpath = true;
        t.test_classpath = in_tests;
        out.push(t);
    }
    out
}

/// A Gradle init script (Groovy). It adds the task "mossClasspath" to each project with the java plugin.
/// The task prints "MOSS_CP=<main runtime classpath>" and "MOSS_TEST_CP=<test runtime classpath>". The
/// paths resolve in a provider, so the script works with the configuration cache. When a classpath does
/// not resolve (offline, with a dependency that is not in the cache), the task prints
/// "MOSS_CP_ERROR=<message>" and does not fail.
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

/// The argument list that prints the classpaths of a project. Gradle prints them with the init script;
/// Maven writes the runtime classpath to `out_file`. None for a folder with no build tool.
pub fn classpath_command(project: &JavaProject, init_script_path: &str, out_file: &str) -> Option<Vec<String>> {
    match project.build {
        JavaBuild::Gradle => {
            Some(vec![gradle_program(project), "--offline".into(), "-q".into(), "--init-script".into(), init_script_path.to_owned(), "mossClasspath".into()])
        }
        JavaBuild::Maven => Some(vec![
            maven_program(project),
            "-o".into(),
            "-q".into(),
            "dependency:build-classpath".into(),
            format!("-Dmdep.outputFile={out_file}"),
            "-Dmdep.includeScope=runtime".into(),
        ]),
        JavaBuild::None => None,
    }
}

/// The classpaths of a project, main and test.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Classpaths {
    pub main: Vec<String>,
    pub test: Vec<String>,
}

/// The classpaths from the output of mossClasspath (Gradle: all MOSS_CP and MOSS_TEST_CP lines, for each
/// project) or from the classpath file of Maven (only the main classpath). Only absolute paths count,
/// each one once.
pub fn parse_classpath(text: &str) -> Classpaths {
    let mut out = Classpaths::default();
    fn add_all(list: &mut Vec<String>, value: &str) {
        for raw in value.split(':') {
            let entry = raw.trim();
            if entry.is_empty() || !Path::new(entry).is_absolute() || list.iter().any(|e| e == entry) {
                continue;
            }
            list.push(entry.to_owned());
        }
    }
    let lines: Vec<&str> = text.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l)).collect();
    let mut gradle = false;
    for line in &lines {
        if let Some(v) = line.strip_prefix("MOSS_CP=") {
            add_all(&mut out.main, v);
        } else if let Some(v) = line.strip_prefix("MOSS_TEST_CP=") {
            add_all(&mut out.test, v);
        } else if !line.starts_with("MOSS_CP_ERROR=") && !line.starts_with("MOSS_TEST_CP_ERROR=") {
            continue;
        }
        gradle = true;
    }
    if !gradle {
        for line in &lines {
            add_all(&mut out.main, line);
        }
    }
    out
}

fn is_dir(path: &Path) -> bool {
    std::fs::metadata(path).is_ok_and(|m| m.is_dir())
}

/// The output folders of a build that exist: build/classes/java/main, build/resources/main,
/// target/classes, and the folders in out/production. Use it when the build tool cannot print the
/// classpath. `modules` are the folders of the modules, relative to the project folder ("" for the root).
pub fn default_classpath(project_dir_abs: &Path, modules: &[&str]) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    let mut add = |p: PathBuf| {
        if !out.contains(&p) {
            out.push(p);
        }
    };
    for m in modules {
        let base = if m.is_empty() { project_dir_abs.to_path_buf() } else { project_dir_abs.join(m) };
        for rel in ["build/classes/java/main", "build/resources/main", "target/classes"] {
            let path = base.join(rel);
            if is_dir(&path) {
                add(path);
            }
        }
        let production = base.join("out").join("production");
        if !is_dir(&production) {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&production) else { continue };
        let mut names: Vec<String> = entries.flatten().filter_map(|e| e.file_name().into_string().ok()).collect();
        names.sort();
        for name in names {
            let path = production.join(name);
            if is_dir(&path) {
                add(path);
            }
        }
    }
    out
}

/// Which classes to compile.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompileScope {
    Main,
    Test,
}

/// The argument list that compiles a project with its build tool: the main classes, or the main and the
/// test classes. None for a folder with no build tool: it compiles into the data folder of Enigma with
/// `plain_compile_argv`. Enigma never writes into the project.
pub fn compile_command(project: &JavaProject, scope: CompileScope) -> Option<Vec<String>> {
    match (project.build, scope) {
        (JavaBuild::Gradle, CompileScope::Test) => Some(vec![gradle_program(project), "--offline".into(), "testClasses".into()]),
        (JavaBuild::Gradle, CompileScope::Main) => Some(vec![gradle_program(project), "--offline".into(), "classes".into()]),
        (JavaBuild::Maven, CompileScope::Test) => Some(vec![maven_program(project), "-o".into(), "test-compile".into()]),
        (JavaBuild::Maven, CompileScope::Main) => Some(vec![maven_program(project), "-o".into(), "compile".into()]),
        (JavaBuild::None, _) => None,
    }
}

/// The javac argument list for Java files with no build tool. `out_dir` must be a folder of the data of
/// Enigma, never a folder of the project. A file name that starts with "-" or "@" gets "./", so javac
/// does not read it as an option or as an argument file.
pub fn plain_compile_argv(files: &[String], out_dir: &str) -> Vec<String> {
    let mut argv = strings(&["javac", "-g", "-d", out_dir]);
    argv.extend(files.iter().map(|f| if f.starts_with('-') || f.starts_with('@') { format!("./{f}") } else { f.clone() }));
    argv
}

static DISTRIBUTION_URL: LazyLock<Option<Regex>> = LazyLock::new(|| Regex::new(r"distributionUrl\s*=\s*(\S+)").ok());

/// True when the wrapper of a JVM build (gradlew, mvnw) has its distribution on this computer. A wrapper
/// with no distribution would download it: Enigma then uses the build tool of the computer, or stops.
///
/// `root` is the folder of the project, `dir` the folder of the build in it ("" for the root), `home` the
/// home folder of the user. A folder with no build tool has no wrapper.
pub fn wrapper_ready(root: &Path, dir: &str, build: JavaBuild, home: &Path) -> bool {
    let base = if dir.is_empty() { String::new() } else { format!("{dir}/") };
    let (props, dists) = match build {
        JavaBuild::Gradle => (format!("{base}gradle/wrapper/gradle-wrapper.properties"), home.join(".gradle").join("wrapper").join("dists")),
        JavaBuild::Maven => (format!("{base}.mvn/wrapper/maven-wrapper.properties"), home.join(".m2").join("wrapper").join("dists")),
        JavaBuild::None => return false,
    };
    let text = crate::util::read_text(root, &props, 512 * 1024).unwrap_or_default();
    let url = DISTRIBUTION_URL.as_ref().and_then(|r| r.captures(&text)).map(|c| c[1].to_owned()).unwrap_or_default();
    // "gradle-8.10-bin.zip" gives "gradle-8.10"; "apache-maven-3.9.9-bin.zip" gives "apache-maven-3.9.9".
    let last = url.rsplit('/').next().unwrap_or("");
    let name = last.strip_suffix(".zip").unwrap_or(last);
    let name = name.strip_suffix("-bin").or_else(|| name.strip_suffix("-all")).unwrap_or(name);
    if name.is_empty() {
        return false;
    }
    let prefix = format!("{name}-");
    std::fs::read_dir(dists).is_ok_and(|entries| {
        entries.flatten().filter_map(|e| e.file_name().into_string().ok()).any(|d| d == name || d.starts_with(&prefix))
    })
}
