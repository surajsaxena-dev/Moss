//! The tools on this Mac, for the step "Prepare": which version of Java, Node, Python, Go, Rust
//! or the container engine is there, and what the repo asks for.
//!
//! Enigma starts a tool only to read its version: a fixed argument list ("--version"), a clean
//! environment, a folder that is not the project (a version manager that reads a file of the
//! project could otherwise start a program that the project names), and 5 seconds at most.

use crate::proc::{Limits, Runner};
use crate::stack::{Found, Stack};
use crate::util::find_program;
use regex::Regex;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// One tool to look for.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Probe {
    /// What people call it: "JDK", "Node", "Python".
    pub label: &'static str,
    pub program: &'static str,
    pub args: &'static [&'static str],
    /// The command as a person types it, for the source of a fact.
    pub source: &'static str,
    /// What the repo asks for, when the repo says.
    pub asked: Option<Found>,
    /// A bare version of the repo is the least that works.
    pub minimum: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolResult {
    pub probe: Probe,
    /// The version that this Mac has. None: the tool is not there, or did not answer.
    pub version: Option<String>,
    /// The tool is there, but did not give a version.
    pub present: bool,
}

const fn probe(label: &'static str, program: &'static str, args: &'static [&'static str], source: &'static str, minimum: bool) -> Probe {
    Probe { label, program, args, source, asked: None, minimum }
}

/// The tools that a stack needs on this Mac.
pub fn probes_for(stack: &Stack) -> Vec<Probe> {
    let mut out = Vec::new();
    // A version of the repo is compared with the tool. An edition of Rust ("2024 edition") is not a version.
    let asked = |mut p: Probe| {
        p.asked = stack.version.clone().filter(|v| !v.text.ends_with("edition"));
        p
    };
    match stack.rule.family {
        "jvm" => {
            out.push(asked(probe("JDK", "java", &["-version"], "java -version", true)));
            if !stack.wrapper {
                out.push(if stack.rule.id == "maven" {
                    probe("Maven", "mvn", &["-version"], "mvn -version", true)
                } else {
                    probe("Gradle", "gradle", &["--version"], "gradle --version", true)
                });
            }
        }
        "node" => {
            out.push(asked(probe("Node", "node", &["--version"], "node --version", false)));
            match stack.rule.id {
                "pnpm" => out.push(probe("pnpm", "pnpm", &["--version"], "pnpm --version", true)),
                "yarn" => out.push(probe("Yarn", "yarn", &["--version"], "yarn --version", true)),
                "bun" => out.push(probe("Bun", "bun", &["--version"], "bun --version", true)),
                _ => {}
            }
        }
        "python" => {
            out.push(asked(probe("Python", "python3", &["--version"], "python3 --version", false)));
            match stack.rule.id {
                "uv" => out.push(probe("uv", "uv", &["--version"], "uv --version", true)),
                "poetry" => out.push(probe("Poetry", "poetry", &["--version"], "poetry --version", true)),
                _ => {}
            }
        }
        "go" => out.push(asked(probe("Go", "go", &["version"], "go version", true))),
        "rust" => out.push(asked(probe("Rust", "cargo", &["--version"], "cargo --version", true))),
        "swift" => out.push(asked(probe("Swift", "swift", &["--version"], "swift --version", true))),
        _ => {}
    }
    out
}

/// The first version number in the output of a tool: "21.0.5" of `openjdk version "21.0.5" 2024-10-15`.
pub fn first_version(text: &str) -> Option<String> {
    static RE: OnceLock<Regex> = OnceLock::new();
    let re = RE.get_or_init(|| Regex::new(r"\d+(?:\.\d+){0,3}").expect("a fixed pattern"));
    // The text of Java: the line with "version" first.
    let line = text.lines().find(|l| l.contains("version") && re.is_match(l)).or_else(|| text.lines().find(|l| re.is_match(l)))?;
    re.find(line).map(|m| m.as_str().to_owned())
}

/// The `java` of this Mac without the stub of macOS. `asked` is the version that the repo asks for
/// ("Java 21"): a JDK of this version or a newer one comes first, then JAVA_HOME, then the default
/// JDK of `java_home`.
async fn find_java(runner: &Runner, dirs: &[PathBuf], env: &[(String, String)], asked: Option<&str>) -> Option<PathBuf> {
    let java_home = Path::new("/usr/libexec/java_home");
    let major: Option<String> = asked.and_then(|a| a.split(|c: char| !c.is_ascii_digit()).find(|p| !p.is_empty()).map(str::to_owned));
    let mut ways: Vec<Vec<String>> = Vec::new();
    if let Some(m) = major {
        ways.push(vec!["-v".to_owned(), format!("{m}+")]);
    }
    if let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) {
        let java = home.join("bin/java");
        if crate::util::runs(&java) && ways.is_empty() {
            return Some(java);
        }
    }
    ways.push(Vec::new());
    for args in ways {
        if crate::util::runs(java_home)
            && let Ok(o) = runner.run(java_home, &args, env, Path::new("/"), Limits::new(5000, 16 * 1024)).await
            && o.code == 0
        {
            let java = PathBuf::from(o.stdout.trim()).join("bin/java");
            if crate::util::runs(&java) {
                return Some(java);
            }
        }
    }
    if let Some(home) = std::env::var_os("JAVA_HOME").map(PathBuf::from) {
        let java = home.join("bin/java");
        if crate::util::runs(&java) {
            return Some(java);
        }
    }
    // Any other java on the PATH. The one in /usr/bin is the stub of macOS: it can open a dialog.
    let others: Vec<PathBuf> = dirs.iter().filter(|d| *d != Path::new("/usr/bin")).cloned().collect();
    find_program("java", &others)
}

/// `/usr/bin/python3` and its like are stubs on a Mac with no developer tools: they open a dialog.
async fn is_stub(runner: &Runner, program: &Path, env: &[(String, String)]) -> bool {
    if program.parent() != Some(Path::new("/usr/bin")) {
        return false;
    }
    let select = Path::new("/usr/bin/xcode-select");
    if !crate::util::runs(select) {
        return false;
    }
    match runner.run(select, &["-p".to_owned()], env, Path::new("/"), Limits::new(3000, 4096)).await {
        Ok(o) => o.code != 0,
        Err(_) => true,
    }
}

/// Look for each tool, and read its version.
pub async fn run_probes(runner: &Runner, home: &Path, dirs: &[PathBuf], probes: Vec<Probe>) -> Vec<ToolResult> {
    let path = dirs.iter().map(|d| d.to_string_lossy().into_owned()).collect::<Vec<_>>().join(":");
    let env = vec![
        ("PATH".to_owned(), path),
        ("HOME".to_owned(), home.to_string_lossy().into_owned()),
        ("LC_ALL".to_owned(), "C".to_owned()),
    ];
    let one = |p: Probe| {
        let env = env.clone();
        async move {
            let file = if p.program == "java" {
                find_java(runner, dirs, &env, p.asked.as_ref().map(|a| a.text.as_str())).await
            } else {
                find_program(p.program, dirs)
            };
            let Some(file) = file else { return ToolResult { probe: p, version: None, present: false } };
            if is_stub(runner, &file, &env).await {
                return ToolResult { probe: p, version: None, present: false };
            }
            let args: Vec<String> = p.args.iter().map(|a| (*a).to_owned()).collect();
            // A neutral folder: the home folder of your user, never the project.
            let result = runner.run(&file, &args, &env, home, Limits::new(5000, 64 * 1024)).await;
            let version = result.ok().filter(|o| o.code == 0 || !o.stderr.is_empty() || !o.stdout.is_empty()).and_then(|o| first_version(&format!("{}\n{}", o.stdout, o.stderr)));
            ToolResult { probe: p, present: true, version }
        }
    };
    let mut out = Vec::new();
    for p in probes {
        out.push(one(p).await);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::stack;
    use crate::testkit::fixture;

    #[test]
    fn versions_in_the_output_of_tools() {
        for (text, want) in [
            ("openjdk version \"21.0.5\" 2024-10-15\nOpenJDK Runtime Environment Temurin-21.0.5+11", "21.0.5"),
            ("java version \"1.8.0_392\"", "1.8.0"),
            ("v22.3.0\n", "22.3.0"),
            ("Python 3.12.1\n", "3.12.1"),
            ("go version go1.22.3 darwin/arm64\n", "1.22.3"),
            ("cargo 1.100.1 (3acc79c0c 2026-11-05)\n", "1.100.1"),
            ("Apache Maven 3.9.6 (bc0240f)\n", "3.9.6"),
            ("Poetry (version 1.8.3)\n", "1.8.3"),
            ("9.1.4\n", "9.1.4"),
        ] {
            assert_eq!(first_version(text).as_deref(), Some(want), "{text}");
        }
        assert_eq!(first_version("command not found"), None);
        assert_eq!(first_version(""), None);
    }

    #[test]
    fn a_stack_names_its_tools() {
        let f = fixture(&[("pom.xml", "<project><properties><java.version>21</java.version></properties></project>")]);
        let s = &stack::detect(&f.tree)[0];
        let p = probes_for(s);
        assert_eq!(p.iter().map(|p| p.program).collect::<Vec<_>>(), vec!["java", "mvn"]);
        assert_eq!(p[0].asked.as_ref().unwrap().text, "Java 21");
        let f = fixture(&[("pom.xml", "<project/>"), ("mvnw*", "")]);
        assert_eq!(probes_for(&stack::detect(&f.tree)[0]).iter().map(|p| p.program).collect::<Vec<_>>(), vec!["java"], "the wrapper needs no mvn");
        let f = fixture(&[("package.json", "{}"), ("pnpm-lock.yaml", "")]);
        assert_eq!(probes_for(&stack::detect(&f.tree)[0]).iter().map(|p| p.program).collect::<Vec<_>>(), vec!["node", "pnpm"]);
    }

    #[tokio::test]
    async fn real_tools_in_a_folder_of_fakes() {
        let bin = tempfile::tempdir().unwrap();
        let script = |name: &str, body: &str| {
            use std::os::unix::fs::PermissionsExt;
            let p = bin.path().join(name);
            std::fs::write(&p, format!("#!/bin/sh\n{body}\n")).unwrap();
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o755)).unwrap();
        };
        script("node", "echo v22.3.0");
        script("go", "echo go version go1.22.3 darwin/arm64");
        let home = tempfile::tempdir().unwrap();
        let probes = vec![
            probe("Node", "node", &["--version"], "node --version", false),
            probe("Go", "go", &["version"], "go version", true),
            probe("Cargo", "cargo", &["--version"], "cargo --version", true),
        ];
        let r = run_probes(&Runner::new(), home.path(), &[bin.path().to_path_buf()], probes).await;
        assert_eq!(r[0].version.as_deref(), Some("22.3.0"));
        assert_eq!(r[1].version.as_deref(), Some("1.22.3"));
        assert!(!r[2].present && r[2].version.is_none());
    }
}
