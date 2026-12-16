//! The language readers: they find the cost of each function and the risks under load in the parsed
//! code files of a project. `analyzeCode` of Rumi reads each source with the reader of its language,
//! then finishes the estimates, the risks and the lock orders; `read_sources` does the same here.

use super::estimate::{file_estimates, finish_estimates, store_risks};
use super::golang::read_go;
use super::java::read_java;
use super::js::read_js;
use super::python::read_python;
use super::risks::{FilePairs, finish_risks, lock_order_risks};
use super::scan::Scan;
use super::syntax::Source;
use crate::gauge::types::{CodeLanguage, Estimate, Risk};
use std::panic::{AssertUnwindSafe, catch_unwind};

/// What the language readers found in the code files of a project.
#[derive(Debug, Default)]
pub struct Readout {
    /// Already finished (`finish_estimates` of Rumi): sorted, with the classes added.
    pub estimates: Vec<Estimate>,
    /// Already finished (`finish_risks`, with the lock-order risks): sorted, with no duplicate.
    pub risks: Vec<Risk>,
}

/// The stack of the thread that reads: a tree can nest deeply, and the readers walk it by recursion.
const STACK_BYTES: usize = 256 * 1024 * 1024;

fn read_source(scan: &mut Scan<'_>) {
    match scan.lang() {
        CodeLanguage::Ts | CodeLanguage::Js => read_js(scan),
        CodeLanguage::Python => read_python(scan),
        CodeLanguage::Java => read_java(scan),
        CodeLanguage::Go => read_go(scan),
    }
}

fn read_all(sources: &[Source]) -> Readout {
    let mut estimates: Vec<Estimate> = Vec::new();
    let mut risks: Vec<Risk> = Vec::new();
    let mut pairs: Vec<FilePairs> = Vec::new();
    for src in sources {
        let mut scan = Scan::new(src);
        // A tree that a reader does not expect must not stop the read of the other files.
        if catch_unwind(AssertUnwindSafe(|| read_source(&mut scan))).is_err() {
            tracing::debug!(file = %src.path, "a reader stopped on a file");
        }
        estimates.extend(file_estimates(&scan));
        risks.extend(scan.risks.iter().cloned());
        risks.extend(store_risks(&scan));
        if !scan.pairs.is_empty() {
            pairs.push(FilePairs { file: src.path.clone(), lang: src.lang, pairs: std::mem::take(&mut scan.pairs) });
        }
    }
    risks.extend(lock_order_risks(&pairs));
    Readout { estimates: finish_estimates(estimates), risks: finish_risks(risks) }
}

/// Read the parsed code files of a project (in path order).
pub fn read_sources(sources: &[Source]) -> Readout {
    let work = || std::thread::scope(|scope| {
        let handle = std::thread::Builder::new().stack_size(STACK_BYTES).spawn_scoped(scope, || read_all(sources));
        match handle {
            Ok(h) => h.join().unwrap_or_default(),
            // No thread, no big stack: read here, with the stack that we have.
            Err(_) => read_all(sources),
        }
    });
    work()
}

/// Helpers of the tests of the readers.
#[cfg(test)]
pub(crate) mod testkit {
    use super::{Readout, read_sources};
    use crate::gauge::code::syntax::{Source, ext_of, parse_source};
    use crate::gauge::types::{CodeLanguage, Estimate, Risk, RiskKind};
    use std::path::Path;

    pub fn lang_of(path: &str) -> Option<CodeLanguage> {
        match ext_of(path).as_str() {
            ".ts" | ".tsx" | ".mts" | ".cts" => Some(CodeLanguage::Ts),
            ".js" | ".jsx" | ".mjs" | ".cjs" => Some(CodeLanguage::Js),
            ".py" | ".pyw" => Some(CodeLanguage::Python),
            ".java" => Some(CodeLanguage::Java),
            ".go" => Some(CodeLanguage::Go),
            _ => None,
        }
    }

    pub fn sources(files: &[(String, String)]) -> Vec<Source> {
        let mut list: Vec<&(String, String)> = files.iter().collect();
        list.sort_by(|a, b| a.0.cmp(&b.0));
        list.into_iter()
            .filter_map(|(path, text)| lang_of(path).filter(|_| !path.ends_with(".d.ts")).map(|l| parse_source(path, l, text)))
            .collect()
    }

    pub fn read(files: &[(String, String)]) -> Readout {
        read_sources(&sources(files))
    }

    /// Small files from a list of paths and lines.
    pub fn snippets(map: &[(&str, &[&str])]) -> Readout {
        let files: Vec<(String, String)> = map.iter().map(|(p, lines)| ((*p).to_owned(), format!("{}\n", lines.join("\n")))).collect();
        read(&files)
    }

    fn walk(root: &Path, dir: &Path, out: &mut Vec<(String, String)>) {
        let Ok(entries) = std::fs::read_dir(dir) else { return };
        let mut entries: Vec<_> = entries.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let path = e.path();
            if path.is_dir() {
                walk(root, &path, out);
            } else if let Ok(text) = std::fs::read_to_string(&path) {
                let rel = path.strip_prefix(root).map(|r| r.to_string_lossy().replace('\\', "/")).unwrap_or_default();
                out.push((rel, text));
            }
        }
    }

    /// The files of a sample project under `fixtures/`.
    pub fn fixture(name: &str) -> Vec<(String, String)> {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src/gauge/code/fixtures").join(name);
        let mut out = Vec::new();
        walk(&root, &root, &mut out);
        out
    }

    pub fn estimate<'a>(r: &'a Readout, name: &str) -> &'a Estimate {
        r.estimates.iter().find(|e| e.name == name).unwrap_or_else(|| panic!("no estimate for {name}"))
    }

    pub fn risks_of(r: &Readout, kind: RiskKind) -> Vec<&Risk> {
        r.risks.iter().filter(|x| x.kind == kind).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::testkit::{estimate, fixture, lang_of, read, risks_of, snippets};
    
    use crate::gauge::types::{RiskKind, Severity, Tone};

    #[test]
    fn the_shop_sample_gives_the_estimates_and_the_risks_of_rumi_in_the_same_order() {
        let code = read(&fixture("shop"));
        let got: Vec<(&str, &str, &str, &str)> =
            code.estimates.iter().map(|e| (e.name.as_str(), e.file.as_str(), e.time.as_str(), e.space.as_str())).collect();
        assert_eq!(
            got,
            vec![
                ("OrderCache", "api/cache.ts", "O(1)", "no limit"),
                ("findDuplicates", "api/import.ts", "O(n²)", "O(n)"),
                ("totalOf", "web/src/cart.tsx", "O(n·m)", "O(1)"),
                ("weeklyTotals", "analysis.py", "O(n log n)", "O(n)"),
                ("importOrders", "api/import.ts", "O(n)", "O(n)"),
                ("CartList", "web/src/CartList.tsx", "O(n)", "O(n)"),
                ("queueReceipts", "worker/emails.ts", "O(n)", "O(1)"),
            ]
        );
        let risks: Vec<(RiskKind, Severity, &str, u32)> =
            code.risks.iter().map(|r| (r.kind, r.severity, r.file.as_str(), r.line)).collect();
        assert_eq!(
            risks,
            vec![
                (RiskKind::BlocksEventLoop, Severity::High, "api/auth.ts", 9),
                (RiskKind::LockOrder, Severity::High, "ledger.py", 30),
                (RiskKind::NoLimit, Severity::Medium, "api/cache.ts", 9),
                (RiskKind::ReadsAllRows, Severity::Medium, "api/orders.ts", 12),
                (RiskKind::NoTimeout, Severity::Medium, "api/payments.ts", 4),
                (RiskKind::NPlusOne, Severity::Medium, "worker/emails.ts", 21),
                (RiskKind::NoLimit, Severity::Medium, "worker/queue.ts", 8),
            ]
        );
    }

    #[test]
    fn the_polyglot_sample_gives_the_risks_of_java_and_go() {
        let code = read(&fixture("polyglot"));
        let got: Vec<(RiskKind, &str, u32, Option<u32>)> =
            code.risks.iter().map(|r| (r.kind, r.file.as_str(), r.line, r.other.as_ref().map(|o| o.line))).collect();
        assert_eq!(
            got,
            vec![
                (RiskKind::LockOrder, "cmd/api/main.go", 21, Some(31)),
                (RiskKind::LockOrder, "src/main/java/com/shop/Ledger.java", 23, Some(32)),
                (RiskKind::UnboundedThreads, "cmd/api/main.go", 38, None),
                (RiskKind::NoTimeout, "cmd/api/main.go", 39, None),
                (RiskKind::UnboundedThreads, "src/main/java/com/shop/Ledger.java", 14, None),
                (RiskKind::NoTimeout, "src/main/java/com/shop/Ledger.java", 43, None),
            ]
        );
        let titles: Vec<&str> = risks_of(&code, RiskKind::UnboundedThreads).iter().map(|r| r.title.as_str()).collect();
        assert_eq!(titles, ["Goroutines with no limit", "Threads with no limit"]);
        let codes: Vec<&str> = risks_of(&code, RiskKind::NoTimeout).iter().filter_map(|r| r.code.as_deref()).collect();
        assert_eq!(codes, ["http.Get(u)", "HttpRequest.newBuilder()"]);
    }

    #[test]
    fn lock_order_with_acquire_full_reads_of_orms_and_no_sql_in_plain_text() {
        let code = snippets(&[
            (
                "src/db.ts",
                &[
                    "export const label = 'Select an item from the list';",
                    "export const all = () => itemRepository.find();",
                    "export const every = () => Order.findAll();",
                ],
            ),
            (
                "locks.py",
                &[
                    "import threading",
                    "a = threading.Lock()",
                    "b = threading.Lock()",
                    "",
                    "def one():",
                    "    a.acquire()",
                    "    b.acquire()",
                    "    b.release()",
                    "    a.release()",
                    "",
                    "def two():",
                    "    b.acquire()",
                    "    a.acquire()",
                    "    a.release()",
                    "    b.release()",
                    "",
                    "def fast(xs, allowed):",
                    "    ok = set(allowed)",
                    "    return [x for x in xs if x in ok]",
                ],
            ),
        ]);
        let got: Vec<(RiskKind, &str, u32, &str)> =
            code.risks.iter().map(|r| (r.kind, r.file.as_str(), r.line, r.code.as_deref().unwrap_or(""))).collect();
        assert_eq!(
            got,
            vec![
                (RiskKind::LockOrder, "locks.py", 7, "a, b"),
                (RiskKind::ReadsAllRows, "src/db.ts", 2, "itemRepository.find()"),
                (RiskKind::ReadsAllRows, "src/db.ts", 3, "Order.findAll()"),
            ]
        );
        let fast = estimate(&code, "fast");
        assert_eq!((fast.time.as_str(), fast.time_tone), ("O(n)", Tone::Grows));
    }

    #[test]
    fn the_quirks_of_the_python_parser_of_rumi_stay_the_same() {
        let code = snippets(&[(
            "q.py",
            &[
                "def gen(xs):",
                "    return tuple(x for x in xs)",
                "",
                "def chain(registry, items):",
                "    for item in items:",
                "        last = registry[item] = item",
                "",
                "def pair(xs):",
                "    out = []",
                "    for x in xs:",
                "        out.append(x)",
                "    return [y for y in xs]",
            ],
        )]);
        let names: Vec<&str> = code.estimates.iter().map(|e| e.name.as_str()).collect();
        assert!(!names.contains(&"gen"), "{names:?}");
        assert!(names.contains(&"pair") && names.contains(&"chain"));
    }

    /// A small generator of bytes that look like nothing (the same on each run).
    fn noise(len: usize, seed: u64) -> String {
        let mut x = seed | 1;
        let bytes: Vec<u8> = (0..len)
            .map(|_| {
                x ^= x << 13;
                x ^= x >> 7;
                x ^= x << 17;
                (x >> 24) as u8
            })
            .collect();
        String::from_utf8_lossy(&bytes).into_owned()
    }

    fn all_languages(body: &dyn Fn(&str) -> String) -> Vec<(String, String)> {
        ["a.ts", "a.tsx", "a.js", "a.py", "A.java", "a.go"].iter().map(|p| ((*p).to_owned(), body(p))).collect()
    }

    #[test]
    fn empty_files_and_garbage_never_panic() {
        // Empty and blank files.
        for text in ["", "\n", "   \n\t\n", "\u{feff}"] {
            let files = all_languages(&|_| text.to_owned());
            let code = read(&files);
            assert!(code.estimates.is_empty() && code.risks.is_empty());
        }
        // Noise, and code that stops in the middle.
        for seed in 1..40u64 {
            let files = all_languages(&|_| noise(3000, seed));
            let _ = read(&files);
        }
        let cut = [
            "function f(x) { for (const a of ",
            "def f(x):\n    for a in ",
            "class A { void f() { for (X x : ",
            "func f() { for _, a := range ",
            "export const a = <div>{items.map((i) =>",
            "package main\nfunc (s *S) f() {\n\tgo func() {",
        ];
        for text in cut {
            let files = all_languages(&|_| text.to_owned());
            let _ = read(&files);
        }
        // Text in other writing systems and long lines.
        let long = format!("const s = '{}';\n", "é".repeat(50_000));
        let _ = read(&all_languages(&|_| long.clone()));
    }

    #[test]
    fn very_deep_nesting_never_overflows_the_stack() {
        let depth = 20_000;
        let cases: Vec<(&str, String)> = vec![
            ("a.ts", format!("function f() {{ x = {}1{}; }}", "[".repeat(depth), "]".repeat(depth))),
            ("a.js", format!("function f() {{ g({}1{}); }}", "f(".repeat(depth), ")".repeat(depth))),
            ("a.js", format!("function f() {{ {}1{} }}", "{".repeat(depth), "}".repeat(depth))),
            ("a.ts", format!("function f() {{ return {}; }}", vec!["a"; depth * 2].join(" + "))),
            ("a.py", format!("def f():\n    x = {}1{}\n", "(".repeat(depth), ")".repeat(depth))),
            ("a.py", format!("def f(a):\n    return {}\n", vec!["a"; depth * 2].join(" + "))),
            ("a.py", format!("def f():\n    return {}1{}\n", "[".repeat(depth), "]".repeat(depth))),
            ("A.java", format!("class A {{ void f() {{ {}x(){} }} }}", "{".repeat(depth), "}".repeat(depth))),
            ("A.java", format!("class A {{ int f() {{ return {}; }} }}", vec!["a"; depth * 2].join(" + "))),
            ("a.go", format!("package a\nfunc f() {{ {} }}", "{".repeat(depth) + &"}".repeat(depth))),
            ("a.go", format!("package a\nfunc f() int {{ return {} }}", vec!["a"; depth * 2].join(" + "))),
        ];
        for (path, text) in cases {
            assert!(lang_of(path).is_some());
            let code = read(&[(path.to_owned(), text)]);
            // The read ends, with whatever it found: the point is that it does end.
            assert!(code.estimates.len() <= 2, "{path}");
        }
    }

    #[test]
    fn a_reader_that_stops_does_not_stop_the_others() {
        let files = vec![
            ("a.ts".to_owned(), format!("function f() {{ x = {}1{}; }}", "[".repeat(5000), "]".repeat(5000))),
            ("b.py".to_owned(), "def total(rows):\n    for a in rows:\n        for b in rows:\n            pass\n".to_owned()),
        ];
        let code = read(&files);
        assert_eq!(estimate(&code, "total").time, "O(n²)");
    }
}
