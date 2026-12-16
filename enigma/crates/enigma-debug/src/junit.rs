//! The test reports of the test runners: JUnit XML (vitest, node --test, pytest, Gradle and
//! Maven), the JSON report of Jest and the JSON events of go test.
//!
//! - The XML reader is small and safe (see `xml`).
//! - A report can be 20 MB at most.
//! - The parsers read only the text that the caller gives them. They run nothing.

use crate::repofiles::Runner;
use crate::xml::{XmlElement, parse_xml};
use enigma_core::{EngineError, Result};
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;

/// The largest report that the parsers read, in bytes.
pub const MAX_REPORT: usize = 20 * 1024 * 1024;
/// The number of lines of a failure that a test case keeps.
const MESSAGE_LINES: usize = 20;
const MESSAGE_CHARS: usize = 4000;
/// The output lines that the Go parser keeps for each test and each package.
const MAX_OUTPUT_LINES: usize = 200;

/// The name of a case for a test file that failed outside its tests (it did not load, or a hook failed).
pub const FILE_ERROR: &str = "(test file)";
/// The name of a case for a Go package that failed outside its tests (a build error, for example).
pub const PACKAGE_ERROR: &str = "(package)";

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct TestCase {
    pub name: String,
    pub suite: String,
    /// The repo path of the test file, when Moss can find it.
    pub file: Option<String>,
    pub line: u32,
    /// "passed", "failed", "skipped" or "error".
    pub state: &'static str,
    pub ms: f64,
    /// The first lines of the failure (masked by the caller).
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct TestRun {
    pub runner: Runner,
    pub cases: Vec<TestCase>,
    pub passed: u32,
    pub failed: u32,
    pub skipped: u32,
    pub ms: f64,
}

fn check_size(text: &str, what: &str) -> Result<()> {
    if text.len() > MAX_REPORT {
        return Err(EngineError::limit(format!("The {what} is larger than 20 MB.")));
    }
    Ok(())
}

/// Text without the escape sequences of a terminal (colors, cursor moves, links).
pub fn strip_ansi(text: &str) -> String {
    if !text.contains('\u{1b}') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut it = text.chars().peekable();
    while let Some(c) = it.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        match it.peek() {
            Some('[') => {
                it.next();
                while let Some(p) = it.next_if(|p| ('\u{30}'..='\u{3f}').contains(p) || ('\u{20}'..='\u{2f}').contains(p)) {
                    let _ = p;
                }
                it.next_if(|p| ('\u{40}'..='\u{7e}').contains(p));
            }
            Some(']') => {
                it.next();
                while let Some(p) = it.next() {
                    if p == '\u{7}' {
                        break;
                    }
                    if p == '\u{1b}' {
                        it.next_if_eq(&'\\');
                        break;
                    }
                }
            }
            Some(_) => {
                it.next();
            }
            None => {}
        }
    }
    out
}

fn first_lines(text: &str) -> String {
    let joined = text.split('\n').take(MESSAGE_LINES).collect::<Vec<_>>().join("\n");
    let cut: String = joined.chars().take(MESSAGE_CHARS).collect();
    cut.trim_end().to_owned()
}

/// The message of a failure: the message attribute and the text, without the same words twice.
fn failure_text(attr: &str, body: &str) -> Option<String> {
    let head = attr.trim();
    let text = body.trim();
    let full = if text.is_empty() {
        head.to_owned()
    } else if head.is_empty() || text.contains(head) {
        text.to_owned()
    } else {
        format!("{head}\n{text}")
    };
    (!full.is_empty()).then(|| first_lines(&strip_ansi(&full)))
}

/// Seconds as a number of milliseconds (with a precision of one microsecond).
fn seconds(value: &str) -> f64 {
    let n: f64 = value.replace(',', "").trim().parse().unwrap_or(0.0);
    if n.is_finite() && n > 0.0 { (n * 1_000_000.0).round() / 1000.0 } else { 0.0 }
}

fn is_js_file(name: &str) -> bool {
    let Some((_, ext)) = name.rsplit_once('.') else { return false };
    let ext = ext.strip_prefix(['c', 'm']).unwrap_or(ext);
    matches!(ext, "js" | "ts" | "jsx" | "tsx")
}

fn base_name(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or(path)
}

fn junit_case(el: &XmlElement, runner: Runner, suites: &[String], suite_file: Option<&str>) -> TestCase {
    let failure = el.child("failure");
    let error = el.child("error");
    let state = if failure.is_some() {
        "failed"
    } else if error.is_some() {
        "error"
    } else if el.child("skipped").is_some() {
        "skipped"
    } else {
        "passed"
    };
    let problem = failure.or(error);
    let classname = el.attr("classname");
    // vitest names the class after the test file (a path from the folder of the run).
    let js = matches!(runner, Runner::Vitest | Runner::Jest | Runner::NodeTest);
    let file = Some(el.attr("file"))
        .filter(|f| !f.is_empty())
        .or_else(|| (js && is_js_file(classname)).then_some(classname))
        .or(suite_file)
        .map(str::to_owned);
    // node --test writes the class "test" for every case. Its suites are the describe blocks.
    let suite = if runner == Runner::NodeTest {
        if !suites.is_empty() {
            suites.join(" > ")
        } else if let Some(f) = &file {
            base_name(f).to_owned()
        } else {
            classname.to_owned()
        }
    } else if !classname.is_empty() {
        classname.to_owned()
    } else {
        suites.last().cloned().unwrap_or_default()
    };
    // pytest counts the lines from 0.
    let line = el.attr("line").trim().parse::<i64>().ok().filter(|l| *l >= 0).map_or(0, |l| (l + i64::from(runner == Runner::Pytest)) as u32);
    TestCase {
        name: el.attr("name").to_owned(),
        suite,
        file,
        line,
        state,
        ms: seconds(el.attr("time")),
        message: problem.and_then(|p| failure_text(p.attr("message"), &p.text)),
    }
}

/// The test cases of a JUnit XML report: <testsuites>, <testsuite> and <testcase> with
/// <failure>, <error> or <skipped>. The file comes from the "file" attribute (pytest with
/// junit_family=xunit1, node --test), or from the class name of vitest, which is a test file. It
/// is as the report writes it: an absolute path, or a path from the folder of the run.
pub fn parse_junit_xml(xml: &str, runner: Runner) -> Result<Vec<TestCase>> {
    check_size(xml, "XML report")?;
    let root = parse_xml(xml).ok_or_else(|| EngineError::invalid("The JUnit report has no XML element."))?;
    let mut out = Vec::new();
    fn visit(el: &XmlElement, runner: Runner, suites: &[String], file: Option<&str>, out: &mut Vec<TestCase>) {
        if el.name == "testcase" {
            out.push(junit_case(el, runner, suites, file));
            return;
        }
        let mut names: Vec<String> = suites.to_vec();
        let mut at = file;
        if el.name == "testsuite" {
            if !el.attr("name").is_empty() {
                names.push(el.attr("name").to_owned());
            }
            let f = Some(el.attr("file")).filter(|f| !f.is_empty()).or_else(|| Some(el.attr("filepath")).filter(|f| !f.is_empty()));
            at = f.or(file);
        }
        for c in &el.children {
            visit(c, runner, &names, at, out);
        }
    }
    visit(&root, runner, &[], None, &mut out);
    Ok(out)
}

fn jest_state(s: &str) -> &'static str {
    match s {
        "passed" | "focused" => "passed",
        "failed" => "failed",
        _ => "skipped",
    }
}

fn strs(v: Option<&Value>) -> Vec<String> {
    v.and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default()
}

/// The test cases of the JSON report of Jest ("jest --json"). The file is the absolute path that
/// Jest writes; the caller makes it relative. The suite is the name of the test file.
pub fn parse_jest_json(json: &str) -> Result<Vec<TestCase>> {
    check_size(json, "Jest report")?;
    let data: Value = serde_json::from_str(json).map_err(|_| EngineError::invalid("The Jest report is not valid JSON."))?;
    let mut out = Vec::new();
    for result in data.get("testResults").and_then(Value::as_array).into_iter().flatten() {
        let file = result.get("name").and_then(Value::as_str).filter(|n| !n.is_empty()).map(str::to_owned);
        let suite = file.as_deref().map(base_name).unwrap_or("").to_owned();
        let mut failed = false;
        for a in result.get("assertionResults").and_then(Value::as_array).into_iter().flatten() {
            let state = jest_state(a.get("status").and_then(Value::as_str).unwrap_or(""));
            if state == "failed" {
                failed = true;
            }
            let messages: Vec<String> = strs(a.get("failureMessages")).into_iter().filter(|m| !m.is_empty()).collect();
            let mut titles = strs(a.get("ancestorTitles"));
            titles.push(a.get("title").and_then(Value::as_str).unwrap_or("").to_owned());
            titles.retain(|t| !t.is_empty());
            let name = if titles.is_empty() { a.get("fullName").and_then(Value::as_str).unwrap_or("").to_owned() } else { titles.join(" > ") };
            out.push(TestCase {
                name,
                suite: suite.clone(),
                file: file.clone(),
                line: a.get("location").and_then(|l| l.get("line")).and_then(Value::as_u64).unwrap_or(0) as u32,
                state,
                ms: a.get("duration").and_then(Value::as_f64).filter(|d| d.is_finite()).unwrap_or(0.0),
                message: (state == "failed" && !messages.is_empty()).then(|| first_lines(strip_ansi(&messages.join("\n")).trim())),
            });
        }
        // A test file that did not load, or that failed outside its tests (in a hook, for example).
        let message = result
            .get("message")
            .and_then(Value::as_str)
            .filter(|m| !m.is_empty())
            .or_else(|| result.get("testExecError").and_then(|e| e.get("message")).and_then(Value::as_str))
            .unwrap_or("");
        if result.get("status").and_then(Value::as_str) == Some("failed") && !failed && !message.trim().is_empty() {
            out.push(TestCase {
                name: FILE_ERROR.to_owned(),
                suite,
                file,
                line: 0,
                state: "error",
                ms: 0.0,
                message: Some(first_lines(strip_ansi(message).trim())),
            });
        }
    }
    Ok(out)
}

fn push_limited(lines: &mut Vec<String>, text: &str) {
    if lines.len() < MAX_OUTPUT_LINES {
        lines.push(text.to_owned());
    }
}

/// The output of a failed Go test, without the lines that only frame the test.
fn go_message(output: &[String]) -> Option<String> {
    let joined = output.join("");
    let kept: Vec<&str> = joined
        .split('\n')
        .filter(|l| {
            let t = l.trim_start();
            !(t.starts_with("=== RUN") || t.starts_with("=== PAUSE") || t.starts_with("=== CONT") || t.starts_with("=== NAME") || t.starts_with("--- PASS:") || t.starts_with("--- FAIL:") || t.starts_with("--- SKIP:"))
        })
        .collect();
    let text = strip_ansi(&kept.join("\n"));
    let text = text.trim();
    (!text.is_empty()).then(|| first_lines(text))
}

/// The test cases of the JSON events of "go test -json". A test with a start and no result (the
/// test binary stopped) is an error. A package that failed with no failed test (a build error, a
/// panic in init) gives one error case. The file is None: the events do not name it.
pub fn parse_go_test_json(text: &str) -> Result<Vec<TestCase>> {
    check_size(text, "go test report")?;
    struct GoTest {
        pkg: String,
        name: String,
        state: Option<&'static str>,
        ms: f64,
        output: Vec<String>,
    }
    #[derive(Default)]
    struct GoPackage {
        failed: bool,
        ms: f64,
        build: String,
        output: Vec<String>,
    }
    let mut tests: Vec<GoTest> = Vec::new();
    let mut test_ix: HashMap<String, usize> = HashMap::new();
    let mut packages: Vec<(String, GoPackage)> = Vec::new();
    let mut package_ix: HashMap<String, usize> = HashMap::new();
    let mut builds: HashMap<String, Vec<String>> = HashMap::new();
    for raw in text.split('\n') {
        let line = raw.trim();
        if !line.starts_with('{') {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(line) else { continue };
        let s = |k: &str| event.get(k).and_then(Value::as_str).unwrap_or("");
        let action = s("Action");
        // Go 1.24 and later write the build output as events too.
        if action == "build-output" {
            push_limited(builds.entry(s("ImportPath").to_owned()).or_default(), s("Output"));
            continue;
        }
        let pkg = s("Package");
        if pkg.is_empty() {
            continue;
        }
        let name = s("Test");
        if name.is_empty() {
            let ix = *package_ix.entry(pkg.to_owned()).or_insert_with(|| {
                packages.push((pkg.to_owned(), GoPackage::default()));
                packages.len() - 1
            });
            let p = &mut packages[ix].1;
            if action == "output" {
                push_limited(&mut p.output, s("Output"));
            } else if action == "fail" {
                p.failed = true;
                p.ms = seconds(&event.get("Elapsed").map(|e| e.to_string()).unwrap_or_default());
                p.build = s("FailedBuild").to_owned();
            }
            continue;
        }
        let key = format!("{pkg}\n{name}");
        let ix = *test_ix.entry(key).or_insert_with(|| {
            tests.push(GoTest { pkg: pkg.to_owned(), name: name.to_owned(), state: None, ms: 0.0, output: Vec::new() });
            tests.len() - 1
        });
        let t = &mut tests[ix];
        if action == "output" {
            push_limited(&mut t.output, s("Output"));
        } else if matches!(action, "pass" | "fail" | "skip") {
            t.state = Some(match action {
                "pass" => "passed",
                "fail" => "failed",
                _ => "skipped",
            });
            t.ms = seconds(&event.get("Elapsed").map(|e| e.to_string()).unwrap_or_default());
        }
    }
    let mut out = Vec::new();
    let mut failing = std::collections::HashSet::new();
    for t in &tests {
        let state = t.state.unwrap_or("error");
        let bad = state == "failed" || state == "error";
        if bad {
            failing.insert(t.pkg.clone());
        }
        out.push(TestCase {
            name: t.name.clone(),
            suite: t.pkg.clone(),
            file: None,
            line: 0,
            state,
            ms: t.ms,
            message: if bad { go_message(&t.output) } else { None },
        });
    }
    for (pkg, p) in &packages {
        if !p.failed || failing.contains(pkg) {
            continue;
        }
        let build = if p.build.is_empty() { None } else { builds.get(&p.build) };
        let lines = match build {
            Some(b) if !b.is_empty() => b,
            _ => &p.output,
        };
        out.push(TestCase {
            name: PACKAGE_ERROR.to_owned(),
            suite: pkg.clone(),
            file: None,
            line: 0,
            state: "error",
            ms: p.ms,
            message: go_message(lines),
        });
    }
    Ok(out)
}

/// The counts of a run. An error counts as a failure. The time is the sum of the cases.
pub fn summarize(runner: Runner, cases: Vec<TestCase>) -> TestRun {
    let (mut passed, mut failed, mut skipped, mut ms) = (0, 0, 0, 0.0);
    for c in &cases {
        match c.state {
            "passed" => passed += 1,
            "skipped" => skipped += 1,
            _ => failed += 1,
        }
        ms += c.ms;
    }
    TestRun { runner, cases, passed, failed, skipped, ms: (ms * 1000.0).round() / 1000.0 }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn junit_of_pytest() {
        let xml = r#"<?xml version="1.0"?><testsuites><testsuite name="pytest" tests="3">
            <testcase classname="tests.test_cart" name="test_total" file="tests/test_cart.py" line="4" time="0.001"/>
            <testcase classname="tests.test_cart" name="test_empty" file="tests/test_cart.py" line="9" time="0.002"><failure message="assert 1 == 2">E   assert 1 == 2
            tests/test_cart.py:11: AssertionError</failure></testcase>
            <testcase classname="tests.test_cart" name="test_later" file="tests/test_cart.py" line="14" time="0"><skipped message="later"/></testcase>
        </testsuite></testsuites>"#;
        let cases = parse_junit_xml(xml, Runner::Pytest).unwrap();
        assert_eq!(cases.len(), 3);
        assert_eq!((cases[0].state, cases[0].line, cases[0].file.as_deref()), ("passed", 5, Some("tests/test_cart.py")));
        assert_eq!(cases[1].state, "failed");
        assert!(cases[1].message.as_deref().unwrap().contains("assert 1 == 2"));
        assert_eq!(cases[2].state, "skipped");
        let run = summarize(Runner::Pytest, cases);
        assert_eq!((run.passed, run.failed, run.skipped), (1, 1, 1));
    }

    #[test]
    fn junit_of_node_test_and_vitest() {
        let xml = r#"<testsuites><testsuite name="cart" file="/r/a.test.js"><testcase name="adds" classname="test" time="0.5"/><testsuite name="inner"><testcase name="x" classname="test"><error message="boom"/></testcase></testsuite></testsuite></testsuites>"#;
        let c = parse_junit_xml(xml, Runner::NodeTest).unwrap();
        assert_eq!(c[0].suite, "cart");
        assert_eq!(c[1].suite, "cart > inner");
        assert_eq!((c[1].state, c[1].file.as_deref()), ("error", Some("/r/a.test.js")));
        let v = r#"<testsuites><testsuite name="src/a.test.ts"><testcase classname="src/a.test.ts" name="works" time="0.01"/></testsuite></testsuites>"#;
        let c = parse_junit_xml(v, Runner::Vitest).unwrap();
        assert_eq!(c[0].file.as_deref(), Some("src/a.test.ts"));
    }

    #[test]
    fn jest_report() {
        let j = r#"{"testResults":[
            {"name":"/r/a.test.js","status":"failed","assertionResults":[
              {"title":"adds","ancestorTitles":["cart"],"status":"passed","duration":3,"location":{"line":4}},
              {"title":"fails","ancestorTitles":["cart"],"status":"failed","failureMessages":["\u001b[31mexpected 1\u001b[0m\n at x"],"duration":2}]},
            {"name":"/r/b.test.js","status":"failed","message":"Cannot find module './x'","assertionResults":[]}]}"#;
        let c = parse_jest_json(j).unwrap();
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].name, "cart > adds");
        assert_eq!(c[1].message.as_deref(), Some("expected 1\n at x"));
        assert_eq!((c[2].name.as_str(), c[2].state), (FILE_ERROR, "error"));
    }

    #[test]
    fn go_report() {
        let g = [
            r#"{"Action":"run","Package":"x/cart","Test":"TestTotal"}"#,
            r#"{"Action":"output","Package":"x/cart","Test":"TestTotal","Output":"=== RUN   TestTotal\n"}"#,
            r#"{"Action":"output","Package":"x/cart","Test":"TestTotal","Output":"    cart_test.go:9: got 1, want 2\n"}"#,
            r#"{"Action":"fail","Package":"x/cart","Test":"TestTotal","Elapsed":0.01}"#,
            r#"{"Action":"pass","Package":"x/cart","Test":"TestEmpty","Elapsed":0}"#,
            r#"{"Action":"run","Package":"x/cart","Test":"TestCut"}"#,
            r#"{"Action":"fail","Package":"x/cart","Elapsed":0.2}"#,
            r#"{"Action":"output","Package":"x/bad","Output":"bad.go:3:1: syntax error\n"}"#,
            r#"{"Action":"fail","Package":"x/bad","Elapsed":0,"FailedBuild":"x/bad"}"#,
        ]
        .join("\n");
        let c = parse_go_test_json(&g).unwrap();
        let by = |n: &str| c.iter().find(|t| t.name == n).unwrap();
        assert_eq!(by("TestTotal").state, "failed");
        assert_eq!(by("TestTotal").message.as_deref(), Some("cart_test.go:9: got 1, want 2"));
        assert_eq!(by("TestEmpty").state, "passed");
        assert_eq!(by("TestCut").state, "error");
        assert_eq!(by(PACKAGE_ERROR).suite, "x/bad");
        assert!(by(PACKAGE_ERROR).message.as_deref().unwrap().contains("syntax error"));
    }

    #[test]
    fn ansi_goes() {
        assert_eq!(strip_ansi("\u{1b}[31mred\u{1b}[0m \u{1b}]8;;http://x\u{7}link\u{1b}]8;;\u{7}"), "red link");
    }
}
