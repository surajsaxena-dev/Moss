//! The passed, failed and skipped tests in the output of a test run (a best effort).

use regex::Regex;
use serde::Serialize;
use std::collections::HashMap;
use std::sync::LazyLock;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize)]
pub struct Summary {
    pub passed: u64,
    pub failed: u64,
    pub skipped: u64,
}

fn re(pattern: &str) -> Regex {
    Regex::new(pattern).unwrap_or_else(|e| panic!("a bad pattern {pattern}: {e}"))
}

static ANSI: LazyLock<Regex> =
    LazyLock::new(|| re(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[@-_]"));
/// vitest: "      Tests  1 failed | 12 passed | 2 skipped (15)"
static VITEST: LazyLock<Regex> =
    LazyLock::new(|| re(r"(?i)^\s*Tests\s+(\d+ [a-z]+(?:\s*\|\s*\d+ [a-z]+)*)\s+\(\d+\)$"));
/// jest: "Tests:       1 failed, 2 skipped, 10 passed, 13 total"
static JEST: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*Tests:\s+(.*\d+ total)$"));
/// mocha: "  10 passing (25ms)", "  2 failing", "  1 pending"
static MOCHA: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*(\d+) (passing|failing|pending)\b"));
/// pytest: "==== 2 failed, 10 passed, 1 skipped in 0.12s ====", or the same line with -q.
static PYTEST: LazyLock<Regex> =
    LazyLock::new(|| re(r"^(?:=+ )?(\d+ [a-z]+(?:, \d+ [a-z]+)*) in \d+(?:\.\d+)?s\b"));
static PYTEST_NONE: LazyLock<Regex> = LazyLock::new(|| re(r"^(?:=+ )?no tests ran in \d+(?:\.\d+)?s\b"));
const PYTEST_WORDS: &[&str] = &[
    "passed", "failed", "skipped", "deselected", "xfailed", "xpassed", "warning", "warnings", "error", "errors", "rerun",
];
/// node --test: "ℹ pass 4" (spec) or "# pass 4" (tap).
static NODE_TEST: LazyLock<Regex> =
    LazyLock::new(|| re(r"^\s*(?:ℹ|#)\s+(pass|fail|skipped|todo|cancelled)\s+(\d+)$"));
/// go test: "--- FAIL: TestAdd (0.00s)", also for subtests.
static GO_TEST: LazyLock<Regex> = LazyLock::new(|| re(r"^\s*--- (PASS|FAIL|SKIP): "));
static GO_OK: LazyLock<Regex> = LazyLock::new(|| re(r"^ok\s+\S+\s+(?:\(cached\)|\d+(?:\.\d+)?s)"));
static GO_FAIL: LazyLock<Regex> = LazyLock::new(|| re(r"^FAIL\s+\S+\s+(?:\d+(?:\.\d+)?s|\[[^\]]+\])"));
static GO_JSON: LazyLock<Regex> = LazyLock::new(|| re(r#"^\{.*"Action":"(pass|fail|skip)".*"Test":""#));
static WORDS: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)(\d+)\s+([a-z]+)"));

/// The count of each word of a summary part, for example "3 failed | 120 passed".
fn count_words(text: &str) -> HashMap<String, u64> {
    let mut out = HashMap::new();
    for m in WORDS.captures_iter(text) {
        let n: u64 = m[1].parse().unwrap_or(0);
        *out.entry(m[2].to_lowercase()).or_insert(0) += n;
    }
    out
}

fn split_lines(text: &str) -> impl Iterator<Item = &str> {
    text.split("\r\n").flat_map(|l| l.split(['\r', '\n']))
}

/// The passed, failed and skipped tests in the output of vitest, Jest, mocha, pytest, go test
/// or node --test (a best effort). Several summaries (a run of each package) add up. None
/// when the output has no summary.
pub fn parse_summary(output: &str) -> Option<Summary> {
    let mut sum = Summary::default();
    let mut found = false;
    let mut add = |passed: u64, failed: u64, skipped: u64| {
        sum.passed += passed;
        sum.failed += failed;
        sum.skipped += skipped;
        found = true;
    };
    let n = |c: &HashMap<String, u64>, words: &[&str]| words.iter().map(|w| c.get(*w).copied().unwrap_or(0)).sum::<u64>();
    let (mut mocha, mut mocha_seen) = ([0u64; 3], false);
    let (mut node, mut node_seen) = ([0u64; 5], false);
    // pass, fail, skip, ok, failed
    let (mut go, mut go_tests, mut go_packages) = ([0u64; 5], false, false);
    let clean = ANSI.replace_all(output, "");
    for raw in split_lines(&clean) {
        let line = raw.trim_end();
        if let Some(m) = VITEST.captures(line).or_else(|| JEST.captures(line)) {
            let c = count_words(&m[1]);
            add(n(&c, &["passed"]), n(&c, &["failed"]), n(&c, &["skipped", "todo"]));
            continue;
        }
        if let Some(m) = PYTEST.captures(line) {
            let c = count_words(&m[1]);
            if c.keys().all(|w| PYTEST_WORDS.contains(&w.as_str())) {
                add(n(&c, &["passed", "xpassed"]), n(&c, &["failed", "error", "errors"]), n(&c, &["skipped", "xfailed"]));
                continue;
            }
        }
        if PYTEST_NONE.is_match(line) {
            add(0, 0, 0);
            continue;
        }
        if let Some(m) = MOCHA.captures(line) {
            let at = match &m[2] {
                "passing" => 0,
                "failing" => 1,
                _ => 2,
            };
            mocha[at] += m[1].parse().unwrap_or(0);
            mocha_seen = true;
            continue;
        }
        if let Some(m) = NODE_TEST.captures(line) {
            let at = match &m[1] {
                "pass" => 0,
                "fail" => 1,
                "skipped" => 2,
                "todo" => 3,
                _ => 4,
            };
            node[at] += m[2].parse().unwrap_or(0);
            if &m[1] == "pass" {
                node_seen = true;
            }
            continue;
        }
        if let Some(m) = GO_TEST.captures(line).or_else(|| GO_JSON.captures(line)) {
            match m[1].to_lowercase().as_str() {
                "pass" => go[0] += 1,
                "fail" => go[1] += 1,
                _ => go[2] += 1,
            }
            go_tests = true;
            continue;
        }
        if GO_OK.is_match(line) {
            go[3] += 1;
            go_packages = true;
        } else if GO_FAIL.is_match(line) {
            go[4] += 1;
            go_packages = true;
        }
    }
    if mocha_seen {
        add(mocha[0], mocha[1], mocha[2]);
    }
    if node_seen {
        add(node[0], node[1] + node[4], node[2] + node[3]);
    }
    // Without -v, go test names only the packages.
    if go_tests {
        add(go[0], go[1], go[2]);
    } else if go_packages {
        add(go[3], go[4], 0);
    }
    found.then_some(sum)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(passed: u64, failed: u64, skipped: u64) -> Option<Summary> {
        Some(Summary { passed, failed, skipped })
    }

    #[test]
    fn reads_vitest_with_colors_todo_and_several_runs() {
        let vitest = [
            " \u{1b}[32m✓\u{1b}[39m test/a.test.ts (3 tests) 5ms",
            "",
            " \u{1b}[2mTest Files\u{1b}[22m  \u{1b}[1m\u{1b}[32m1 passed\u{1b}[39m\u{1b}[22m\u{1b}[90m (1)\u{1b}[39m",
            "\u{1b}[2m      Tests\u{1b}[22m  \u{1b}[1m\u{1b}[31m1 failed\u{1b}[39m\u{1b}[22m\u{1b}[2m | \u{1b}[22m\u{1b}[1m\u{1b}[32m3 passed\u{1b}[39m\u{1b}[22m\u{1b}[2m | \u{1b}[22m\u{1b}[33m2 skipped\u{1b}[39m\u{1b}[90m (6)\u{1b}[39m",
            "   Start at  10:00:00",
            "   Duration  1.20s (transform 50ms)",
        ]
        .join("\n");
        assert_eq!(parse_summary(&vitest), s(3, 1, 2));
        assert_eq!(parse_summary("      Tests  4 passed (4)\n      Tests  2 passed | 1 todo (3)\n"), s(6, 0, 1));
    }

    #[test]
    fn reads_jest_mocha_pytest_and_node_test() {
        assert_eq!(
            parse_summary("Test Suites: 1 failed, 3 passed, 4 total\nTests:       1 failed, 2 skipped, 1 todo, 10 passed, 14 total\nSnapshots:   0 total\n"),
            s(10, 1, 3)
        );
        assert_eq!(parse_summary("\n  10 passing (25ms)\n  2 pending\n  1 failing\n\n  1) a test:\n"), s(10, 1, 2));
        assert_eq!(
            parse_summary("=========== 2 failed, 10 passed, 1 skipped, 1 xfailed, 1 error, 2 warnings in 0.12s ==========="),
            s(10, 3, 2)
        );
        assert_eq!(parse_summary("5 passed, 1 deselected in 0.03s\n"), s(5, 0, 0));
        assert_eq!(parse_summary("=== no tests ran in 0.01s ==="), s(0, 0, 0));
        assert_eq!(
            parse_summary("ℹ tests 5\nℹ suites 0\nℹ pass 3\nℹ fail 1\nℹ cancelled 0\nℹ skipped 1\nℹ todo 0\n"),
            s(3, 1, 1)
        );
        assert_eq!(parse_summary("# tests 2\n# pass 2\n# fail 0\n"), s(2, 0, 0));
    }

    #[test]
    fn reads_go_test_tests_json_and_packages() {
        let verbose = [
            "=== RUN   TestAdd",
            "--- PASS: TestAdd (0.00s)",
            "=== RUN   TestSub",
            "    --- PASS: TestSub/neg (0.00s)",
            "--- FAIL: TestSub (0.00s)",
            "--- SKIP: TestMul (0.00s)",
            "FAIL",
            "FAIL\texample.com/m\t0.003s",
        ]
        .join("\n");
        assert_eq!(parse_summary(&verbose), s(2, 1, 1));
        let json = [
            r#"{"Time":"2026-10-25T10:00:00Z","Action":"run","Package":"m","Test":"TestA"}"#,
            r#"{"Time":"2026-10-25T10:00:00Z","Action":"pass","Package":"m","Test":"TestA","Elapsed":0}"#,
            r#"{"Time":"2026-10-25T10:00:00Z","Action":"fail","Package":"m","Test":"TestB","Elapsed":0}"#,
            r#"{"Time":"2026-10-25T10:00:00Z","Action":"pass","Package":"m","Elapsed":0.01}"#,
        ]
        .join("\n");
        assert_eq!(parse_summary(&json), s(1, 1, 0));
        assert_eq!(
            parse_summary("ok  \texample.com/a\t0.012s\nok  \texample.com/b\t(cached)\n?   \texample.com/c\t[no test files]\nFAIL\texample.com/d [build failed]\n"),
            s(2, 1, 0)
        );
    }

    #[test]
    fn gives_none_for_an_output_with_no_summary() {
        assert_eq!(parse_summary(""), None);
        assert_eq!(parse_summary("Compiled in 1.2s\nThe tests of the docs pass in a browser.\n"), None);
        assert_eq!(parse_summary("Test Files  1 passed (1)"), None);
    }
}
