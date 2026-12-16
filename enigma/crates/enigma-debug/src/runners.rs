//! The argument lists that run tests of a repo, and where their results are.
//!
//! - `test_command` builds an argument list, never a shell line. The caller runs it in the folder
//!   of the runner, with the consent "shell".
//! - Nothing downloads: npm runs with "--offline --no", bun with "--no-install", Gradle with
//!   "--offline", Maven with "-o", and go test with GOPROXY=off.
//! - Test files are repo paths. `test_command` makes them relative to the folder of the runner.

use crate::manager::is_java_class_name;
use crate::repofiles::{PackageManager, Runner, dir_of};
use enigma_core::{EngineError, Result};
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReportKind {
    Junit,
    JestJson,
    GoJsonStdout,
}

/// Where the results are: a report file (path), the report files that a glob finds in the folder
/// of the runner (Gradle and Maven), or the standard output (go test).
#[derive(Debug, Clone)]
pub struct Reports {
    pub kind: ReportKind,
    pub path: Option<String>,
    pub glob: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TestCommand {
    pub argv: Vec<String>,
    pub reports: Reports,
    /// Environment values for the run. go test gets GOPROXY=off, so it downloads no module.
    pub env: Vec<(String, String)>,
}

pub struct TestCommandOptions {
    /// The folder of the runner, relative to the repo ("" for the root). The command runs there.
    pub dir: String,
    /// Repo paths of test files, or None for all.
    pub tests: Option<Vec<String>>,
    /// The report file of vitest, Jest, node --test and pytest.
    pub report: String,
    pub package_manager: Option<PackageManager>,
    /// Gradle and Maven: run the wrapper script of the folder (./gradlew or ./mvnw).
    pub wrapper: bool,
    /// The Python program for pytest. The default is "python3".
    pub python: Option<String>,
}

/// A repo path relative to a folder.
fn rel_to(dir: &str, path: &str) -> String {
    if dir.is_empty() {
        return path.to_owned();
    }
    if let Some(rest) = path.strip_prefix(&format!("{dir}/")) {
        return rest.to_owned();
    }
    let from: Vec<&str> = dir.split('/').collect();
    let to: Vec<&str> = path.split('/').collect();
    let mut k = 0;
    while k < from.len() && k + 1 < to.len() && from[k] == to[k] {
        k += 1;
    }
    let mut out: Vec<&str> = from[k..].iter().map(|_| "..").collect();
    out.extend(&to[k..]);
    out.join("/")
}

/// A file argument that starts with "-" gets "./", so a tool does not read it as an option.
fn arg_path(p: &str) -> String {
    if p.starts_with('-') { format!("./{p}") } else { p.to_owned() }
}

/// The program that runs a binary of the dependencies, with no download.
fn exec_args(pm: Option<PackageManager>, bin: &str) -> Vec<String> {
    let v: Vec<&str> = match pm {
        Some(PackageManager::Pnpm) => vec!["pnpm", "exec", bin],
        Some(PackageManager::Yarn) => vec!["yarn", "exec", bin],
        Some(PackageManager::Bun) => vec!["bun", "x", "--no-install", bin],
        _ => vec!["npm", "exec", "--offline", "--no", "--", bin],
    };
    v.into_iter().map(str::to_owned).collect()
}

/// The part of a JVM test path after "src/test/<lang>/": the module folder and the class name.
fn jvm_test(path: &str) -> Option<(String, String)> {
    let exts = [".java", ".kt", ".groovy", ".scala"];
    let langs = ["java", "kotlin", "groovy", "scala"];
    let mut best: Option<(String, String)> = None;
    for lang in langs {
        let marker = format!("src/test/{lang}/");
        for (i, _) in path.match_indices(&marker) {
            let module = if i == 0 {
                String::new()
            } else if path.as_bytes()[i - 1] == b'/' {
                path[..i - 1].to_owned()
            } else {
                continue;
            };
            let rest = &path[i + marker.len()..];
            let Some(ext) = exts.iter().find(|e| rest.ends_with(**e)) else { continue };
            let name = &rest[..rest.len() - ext.len()];
            if name.is_empty() {
                continue;
            }
            // The greedy module of the pattern: the longest one.
            if best.as_ref().is_none_or(|(m, _)| module.len() > m.len()) {
                best = Some((module, name.to_owned()));
            }
        }
    }
    best
}

/// The test classes of JVM test files, by module folder (relative to the folder of the runner).
fn jvm_classes(files: &[String]) -> BTreeMap<String, Vec<String>> {
    let mut out: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for f in files {
        if f.starts_with("../") {
            continue;
        }
        let Some((module, path)) = jvm_test(f) else { continue };
        let name = path.replace('/', ".");
        if !is_java_class_name(&name) {
            continue;
        }
        let list = out.entry(module).or_default();
        if !list.contains(&name) {
            list.push(name);
        }
    }
    for list in out.values_mut() {
        list.sort();
    }
    out
}

fn no_tests(runner: Runner) -> EngineError {
    EngineError::invalid(format!("No test file for {} in the list.", runner.as_str()))
}

/// The argument list that runs tests, and where the results are. The test files are repo paths;
/// the list has them relative to the folder of the runner. `None` runs all the tests of the folder.
///
/// - vitest: JUnit XML to the report file, and the default output.
/// - Jest: the JSON report (--runTestsByPath, so a path is not a pattern).
/// - node --test: JUnit XML to the report file, and the spec output.
/// - pytest: JUnit XML with the "file" and "line" attributes (junit_family=xunit1).
/// - go test: the JSON events on the standard output, for the packages of the files.
/// - Gradle: the test task of each module, with --tests for each class; the reports are
///   build/test-results/test/*.xml.
/// - Maven: -Dtest with the classes; the reports are target/surefire-reports/TEST-*.xml.
pub fn test_command(runner: Runner, o: &TestCommandOptions) -> Result<TestCommand> {
    let files: Vec<String> = match &o.tests {
        None => Vec::new(),
        Some(t) => {
            let mut v: Vec<String> = t.iter().map(|p| rel_to(&o.dir, p)).collect();
            v.sort();
            v.dedup();
            v
        }
    };
    if o.tests.is_some() && files.is_empty() {
        return Err(no_tests(runner));
    }
    let report = &o.report;
    let s = |v: &[&str]| -> Vec<String> { v.iter().map(|x| (*x).to_owned()).collect() };
    let junit = |path: &str| Reports { kind: ReportKind::Junit, path: Some(path.to_owned()), glob: None };
    Ok(match runner {
        Runner::Vitest => {
            let mut argv = exec_args(o.package_manager, "vitest");
            argv.push("run".into());
            argv.extend(files.iter().map(|f| arg_path(f)));
            argv.extend(s(&["--reporter=default", "--reporter=junit"]));
            argv.push(format!("--outputFile.junit={report}"));
            TestCommand { argv, reports: junit(report), env: Vec::new() }
        }
        Runner::Jest => {
            let mut argv = exec_args(o.package_manager, "jest");
            if !files.is_empty() {
                argv.push("--runTestsByPath".into());
                argv.extend(files.iter().map(|f| arg_path(f)));
            }
            argv.extend(s(&["--ci", "--json"]));
            argv.push(format!("--outputFile={report}"));
            TestCommand { argv, reports: Reports { kind: ReportKind::JestJson, path: Some(report.clone()), glob: None }, env: Vec::new() }
        }
        Runner::NodeTest => {
            let mut argv = s(&["node", "--test", "--test-reporter=junit"]);
            argv.push(format!("--test-reporter-destination={report}"));
            argv.extend(s(&["--test-reporter=spec", "--test-reporter-destination=stdout"]));
            argv.extend(files.iter().map(|f| arg_path(f)));
            TestCommand { argv, reports: junit(report), env: Vec::new() }
        }
        Runner::Pytest => {
            let mut argv = vec![o.python.clone().unwrap_or_else(|| "python3".to_owned()), "-m".into(), "pytest".into()];
            argv.extend(files.iter().map(|f| arg_path(f)));
            argv.push(format!("--junitxml={report}"));
            argv.extend(s(&["-q", "-o", "junit_family=xunit1"]));
            TestCommand { argv, reports: junit(report), env: Vec::new() }
        }
        Runner::GoTest => {
            let packages: Vec<String> = if files.is_empty() {
                vec!["./...".to_owned()]
            } else {
                let mut p: Vec<String> = files.iter().map(|f| if dir_of(f).is_empty() { ".".to_owned() } else { format!("./{}", dir_of(f)) }).collect();
                p.sort();
                p.dedup();
                p
            };
            let mut argv = s(&["go", "test", "-json"]);
            argv.extend(packages);
            TestCommand {
                argv,
                reports: Reports { kind: ReportKind::GoJsonStdout, path: None, glob: None },
                env: vec![("GOPROXY".into(), "off".into()), ("GOTOOLCHAIN".into(), "local".into())],
            }
        }
        Runner::Gradle => {
            let g = if o.wrapper { "./gradlew" } else { "gradle" };
            let results = "build/test-results/test/*.xml";
            if o.tests.is_none() {
                return Ok(TestCommand {
                    argv: s(&[g, "test", "--offline"]),
                    reports: Reports { kind: ReportKind::Junit, path: None, glob: Some(format!("**/{results}")) },
                    env: Vec::new(),
                });
            }
            let groups = jvm_classes(&files);
            if groups.is_empty() {
                return Err(no_tests(runner));
            }
            let mut argv = vec![g.to_owned()];
            for (module, classes) in &groups {
                // A task path names one project, so a filter does not fail in the other modules.
                argv.push(if module.is_empty() { ":test".to_owned() } else { format!(":{}:test", module.replace('/', ":")) });
                if argv.len() == 2 {
                    argv.push("--offline".into());
                }
                for c in classes {
                    argv.push("--tests".into());
                    argv.push(c.clone());
                }
            }
            let glob = match (groups.len() == 1).then(|| groups.keys().next()).flatten() {
                None => format!("**/{results}"),
                Some(m) if m.is_empty() => results.to_owned(),
                Some(m) => format!("{m}/{results}"),
            };
            TestCommand { argv, reports: Reports { kind: ReportKind::Junit, path: None, glob: Some(glob) }, env: Vec::new() }
        }
        Runner::Maven => {
            let m = if o.wrapper { "./mvnw" } else { "mvn" };
            let results = "target/surefire-reports/TEST-*.xml";
            if o.tests.is_none() {
                return Ok(TestCommand {
                    argv: s(&[m, "-o", "test"]),
                    reports: Reports { kind: ReportKind::Junit, path: None, glob: Some(format!("**/{results}")) },
                    env: Vec::new(),
                });
            }
            let groups = jvm_classes(&files);
            if groups.is_empty() {
                return Err(no_tests(runner));
            }
            let mut classes: Vec<String> = groups.values().flatten().cloned().collect();
            classes.sort();
            classes.dedup();
            let glob = match (groups.len() == 1).then(|| groups.keys().next()).flatten() {
                None => format!("**/{results}"),
                Some(mod_dir) if mod_dir.is_empty() => results.to_owned(),
                Some(mod_dir) => format!("{mod_dir}/{results}"),
            };
            TestCommand {
                argv: vec![
                    m.to_owned(),
                    "-o".into(),
                    "test".into(),
                    format!("-Dtest={}", classes.join(",")),
                    // A module without these classes passes.
                    "-Dsurefire.failIfNoSpecifiedTests=false".into(),
                ],
                reports: Reports { kind: ReportKind::Junit, path: None, glob: Some(glob) },
                env: Vec::new(),
            }
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn opts(dir: &str, tests: Option<&[&str]>) -> TestCommandOptions {
        TestCommandOptions {
            dir: dir.to_owned(),
            tests: tests.map(|t| t.iter().map(|s| (*s).to_owned()).collect()),
            report: "/h/report.xml".to_owned(),
            package_manager: Some(PackageManager::Pnpm),
            wrapper: false,
            python: Some("/usr/bin/python3".to_owned()),
        }
    }

    #[test]
    fn relative_paths() {
        assert_eq!(rel_to("", "a/b.ts"), "a/b.ts");
        assert_eq!(rel_to("api", "api/t/a.test.ts"), "t/a.test.ts");
        assert_eq!(rel_to("api", "web/a.test.ts"), "../web/a.test.ts");
        assert_eq!(rel_to("a/b", "a/c/x.ts"), "../c/x.ts");
    }

    #[test]
    fn js_commands() {
        let c = test_command(Runner::Vitest, &opts("web", Some(&["web/src/a.test.ts", "web/-weird.test.ts"]))).unwrap();
        assert_eq!(
            c.argv,
            ["pnpm", "exec", "vitest", "run", "./-weird.test.ts", "src/a.test.ts", "--reporter=default", "--reporter=junit", "--outputFile.junit=/h/report.xml"]
        );
        let c = test_command(Runner::Jest, &opts("", None)).unwrap();
        assert_eq!(c.argv, ["pnpm", "exec", "jest", "--ci", "--json", "--outputFile=/h/report.xml"]);
        assert_eq!(c.reports.kind, ReportKind::JestJson);
        let mut o = opts("", Some(&["a.test.js"]));
        o.package_manager = None;
        let c = test_command(Runner::Jest, &o).unwrap();
        assert_eq!(&c.argv[..6], ["npm", "exec", "--offline", "--no", "--", "jest"]);
        let c = test_command(Runner::NodeTest, &opts("", Some(&["t/a.test.js"]))).unwrap();
        assert_eq!(c.argv[..2], ["node", "--test"]);
        assert_eq!(c.argv.last().unwrap(), "t/a.test.js");
    }

    #[test]
    fn python_and_go() {
        let c = test_command(Runner::Pytest, &opts("", Some(&["tests/test_a.py"]))).unwrap();
        assert_eq!(c.argv, ["/usr/bin/python3", "-m", "pytest", "tests/test_a.py", "--junitxml=/h/report.xml", "-q", "-o", "junit_family=xunit1"]);
        let c = test_command(Runner::GoTest, &opts("", Some(&["a_test.go", "pkg/b_test.go"]))).unwrap();
        assert_eq!(c.argv, ["go", "test", "-json", ".", "./pkg"]);
        assert_eq!(c.env.len(), 2);
        let c = test_command(Runner::GoTest, &opts("", None)).unwrap();
        assert_eq!(c.argv, ["go", "test", "-json", "./..."]);
    }

    #[test]
    fn jvm_commands() {
        let files = ["app/src/test/java/com/shop/CartTest.java", "app/src/test/java/com/shop/OrderTest.java"];
        let c = test_command(Runner::Gradle, &opts("", Some(&files))).unwrap();
        assert_eq!(c.argv, ["gradle", ":app:test", "--offline", "--tests", "com.shop.CartTest", "--tests", "com.shop.OrderTest"]);
        assert_eq!(c.reports.glob.as_deref(), Some("app/build/test-results/test/*.xml"));
        let mut o = opts("", Some(&files));
        o.wrapper = true;
        let c = test_command(Runner::Maven, &o).unwrap();
        assert_eq!(c.argv, ["./mvnw", "-o", "test", "-Dtest=com.shop.CartTest,com.shop.OrderTest", "-Dsurefire.failIfNoSpecifiedTests=false"]);
        assert_eq!(c.reports.glob.as_deref(), Some("app/target/surefire-reports/TEST-*.xml"));
        assert!(test_command(Runner::Gradle, &opts("", Some(&["src/main/java/A.java"]))).is_err());
        let c = test_command(Runner::Gradle, &opts("", None)).unwrap();
        assert_eq!(c.argv, ["gradle", "test", "--offline"]);
    }
}
