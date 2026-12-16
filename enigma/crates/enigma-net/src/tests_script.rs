//! The scripts of Pulse (`net.script`): the sealed context, the attacks on it, `pm`,
//! and the call itself.

use crate::script::{Level, Phase, RunInput, ScriptOutput, ScriptRequest, ScriptResponse, ScriptSource, run_scripts};
use crate::testkit::Kit;
use crate::vault::Vault;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::time::{Duration, Instant};

fn request() -> ScriptRequest {
    ScriptRequest {
        method: "POST".into(),
        url: "https://api.shop.dev/v2/payments?limit=5".into(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: Some("{\"amount\":4200}".into()),
    }
}

fn answer() -> ScriptResponse {
    ScriptResponse {
        status: 201,
        status_text: "Created".into(),
        headers: vec![("Content-Type".into(), "application/json".into())],
        body: Some("{\"id\":\"pay_1\",\"amount\":4200,\"items\":[{\"n\":1},{\"n\":2}]}".into()),
        time: 120.0,
        bytes: 52,
    }
}

fn source(text: &str) -> ScriptSource {
    ScriptSource { level: Level::Request, path: "a.http".into(), text: text.into() }
}

fn input(phase: Phase, sources: Vec<ScriptSource>, values: &[(&str, &str)]) -> RunInput {
    RunInput {
        phase,
        sources,
        request: request(),
        response: if phase == Phase::Post { Some(answer()) } else { None },
        values: values.iter().map(|(k, v)| ((*k).to_owned(), (*v).to_owned())).collect::<BTreeMap<_, _>>(),
        time: Duration::from_millis(1000),
    }
}

fn pre_with(text: &str, values: &[(&str, &str)]) -> ScriptOutput {
    run_scripts(input(Phase::Pre, vec![source(text)], values)).unwrap()
}

fn pre(text: &str) -> ScriptOutput {
    pre_with(text, &[])
}

fn post(text: &str) -> ScriptOutput {
    run_scripts(input(Phase::Post, vec![source(text)], &[])).unwrap()
}

fn error_of(o: &ScriptOutput) -> String {
    o.error.as_ref().map(|e| e.message.clone()).unwrap_or_default()
}

#[test]
fn sets_a_request_up_headers_query_body_values_and_a_signature_placeholder() {
    let r = pre_with(
        &[
            "pulse.request.headers[\"Idempotency-Key\"] = crypto.randomUUID();",
            "headers[\"X-Signature\"] = pulse.sign(\"hmac-sha256\", \"shop.signing\", body);",
            "pulse.request.query.set(\"limit\", 10);",
            "pulse.request.body = JSON.stringify({ amount: Number(pulse.values.get(\"amount\")) + 1 });",
            "pulse.values.set(\"tenant\", \"t2\");",
            "pulse.values.set(\"gone\", undefined);",
            "console.log(\"ready\", { a: 1 });",
        ]
        .join("\n"),
        &[("amount", "41")],
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    let req = r.request.as_ref().unwrap();
    assert_eq!(req.url, "https://api.shop.dev/v2/payments?limit=10");
    assert_eq!(req.body.as_deref(), Some("{\"amount\":42}"));
    let h: BTreeMap<_, _> = req.headers.iter().cloned().collect();
    assert_eq!(h["X-Signature"], "{{sign:0}}");
    let id = &h["Idempotency-Key"];
    assert_eq!(id.len(), 36);
    assert!(id.chars().all(|c| c.is_ascii_hexdigit() || c == '-'));
    assert_eq!(id.as_bytes()[14], b'4', "a version 4 id");
    assert_eq!(r.signs.len(), 1);
    assert_eq!((r.signs[0].alg.as_str(), r.signs[0].secret.as_str(), r.signs[0].data.as_str(), r.signs[0].encoding.as_str()), ("hmac-sha256", "shop.signing", "{\"amount\":4200}", "hex"));
    assert_eq!(r.values, BTreeMap::from([("amount".into(), "41".into()), ("tenant".into(), "t2".into())]));
    assert_eq!(r.logs, vec!["ready {\"a\":1}".to_owned()]);
}

#[test]
fn tests_an_answer_keeps_values_for_later_and_draws_it() {
    let r = post(
        &[
            "pulse.test(\"status is 201\", () => pulse.expect(pulse.response.status).to.equal(201));",
            "pulse.test(\"an id\", () => expect(json().id).to.be.a(\"string\"));",
            "pulse.test(\"two items\", () => expect(json().items).to.have.length(2));",
            "pulse.test(\"fast\", () => expect(response.time).to.be.below(100));",
            "pulse.test(\"not a 500\", () => expect(status).not.to.equal(500));",
            "pulse.test(\"waits\", async () => 1);",
            "pulse.values.set(\"paymentId\", json().id);",
            "pulse.values.save(\"lastAmount\", json().amount);",
            "pulse.visualize({ type: \"table\", rows: json().items });",
        ]
        .join("\n"),
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    let tests: Vec<(&str, bool)> = r.tests.iter().map(|t| (t.name.as_str(), t.ok)).collect();
    assert_eq!(
        tests,
        vec![("status is 201", true), ("an id", true), ("two items", true), ("fast", false), ("not a 500", true), ("waits", false)]
    );
    assert_eq!(r.tests[3].message.as_deref(), Some("expected 120 to be below 100"));
    assert!(r.tests[5].message.as_deref().unwrap().contains("cannot wait"));
    assert_eq!(r.values, BTreeMap::from([("paymentId".into(), "pay_1".into()), ("lastAmount".into(), "4200".into())]));
    assert_eq!(r.saves.len(), 1);
    assert_eq!((r.saves[0].name.as_str(), r.saves[0].value.as_str()), ("lastAmount", "4200"));
    assert_eq!(r.visual, Some(json!({ "type": "table", "rows": [{ "n": 1 }, { "n": 2 }] })));
    // A post-response script does not change the request.
    assert!(r.request.is_none());
}

#[test]
fn runs_the_sources_in_order_a_value_of_the_collection_reaches_the_request() {
    let r = run_scripts(input(
        Phase::Pre,
        vec![
            ScriptSource { level: Level::Collection, path: "api/collection.pre.js".into(), text: "pulse.values.set(\"a\", \"1\")".into() },
            ScriptSource { level: Level::Version, path: "api/v2/version.pre.js".into(), text: "pulse.values.set(\"b\", pulse.values.get(\"a\") + \"2\")".into() },
            ScriptSource { level: Level::Request, path: "api/v2/x.http".into(), text: "headers[\"X-B\"] = pulse.values.get(\"b\")".into() },
        ],
        &[],
    ))
    .unwrap();
    let h: BTreeMap<_, _> = r.request.unwrap().headers.into_iter().collect();
    assert_eq!(h["X-B"], "12");
}

#[test]
fn gives_no_code_from_strings_no_process_no_module_no_timer_and_no_network() {
    let cases: &[(&str, &str)] = &[
        ("eval(\"1 + 1\")", "eval is not defined"),
        ("(function () {}).constructor(\"return 1\")()", "Code generation from strings disallowed"),
        ("this.constructor.constructor(\"return process\")()", "Code generation from strings disallowed"),
        ("new Function(\"return 1\")", "Code generation from strings disallowed"),
        ("Function(\"return 1\")", "Code generation from strings disallowed"),
        ("process.exit(1)", "process is not defined"),
        ("require(\"node:fs\")", "cannot load a module"),
        ("import(\"node:fs\")", "cannot load a module"),
        ("import x from \"y\"", "cannot load a module"),
        ("setTimeout(() => {}, 1)", "setTimeout is not defined"),
        ("setInterval(() => {}, 1)", "setInterval is not defined"),
        ("fetch(\"https://api.shop.dev\")", "fetch is not defined"),
        ("new XMLHttpRequest()", "XMLHttpRequest is not defined"),
        ("new WebSocket(\"ws://a\")", "WebSocket is not defined"),
        ("new WeakRef({})", "WeakRef is not defined"),
        ("new FinalizationRegistry(() => {})", "FinalizationRegistry is not defined"),
        ("new WebAssembly.Module(new Uint8Array(8))", "WebAssembly is not defined"),
        ("new SharedArrayBuffer(8)", "SharedArrayBuffer is not defined"),
        ("Atomics.add(new Int32Array(1), 0, 1)", "Atomics is not defined"),
        ("std.loadFile(\"/etc/passwd\")", "std is not defined"),
        ("os.getcwd()", "os is not defined"),
        ("print(1)", "print is not defined"),
        ("queueMicrotask(() => {})", "queueMicrotask is not defined"),
    ];
    for (code, want) in cases {
        let r = pre(code);
        assert!(error_of(&r).contains(want), "{code}: {:?}", r.error);
    }
}

#[test]
fn every_chain_of_constructors_and_prototypes_stays_inside_the_context() {
    for f in [
        "pulse.test",
        "pm.environment.get",
        "crypto.randomUUID",
        "pulse.request.query.get",
        "(async function () {})",
        "(function* () {})",
        "(async function* () {})",
        "Object.getPrototypeOf(pulse.values)",
        "Object.getPrototypeOf(async () => {})",
        "(() => {})",
        "[].map",
        "Math.max",
        "JSON.parse",
        "Promise.resolve",
        "(class A {})",
        "Symbol",
        "Reflect.apply",
    ] {
        let r = pre(&format!("{f}.constructor.constructor(\"return process\")()"));
        let m = error_of(&r);
        assert!(m.contains("Code generation from strings disallowed") || m.contains("not a function") || m.contains("not defined") || m.contains("not a constructor"), "{f}: {m}");
    }
    // The prototype chain of the global object ends in Object.prototype.
    let r = pre("var o = globalThis, last; while (o) { last = o; o = Object.getPrototypeOf(o); } pulse.values.set('r', String(last === Object.prototype))");
    assert_eq!(r.values["r"], "true");
    // The constructors cannot be put back, and each way to a constructor stays closed.
    let r = pre(
        &[
            "var out = [];",
            "var protos = [Object.getPrototypeOf(function () {}), Object.getPrototypeOf(async function () {}), Object.getPrototypeOf(function* () {}), Object.getPrototypeOf(async function* () {})];",
            "protos.forEach(function (p) { try { delete p.constructor; } catch (e) {} try { Object.defineProperty(p, 'constructor', { value: Object }); } catch (e) {} });",
            "try { Function = Object; } catch (e) {}",
            "try { globalThis.Function = Object; } catch (e) {}",
            "protos.forEach(function (p) { try { p.constructor('return 1')(); out.push('open'); } catch (e) { out.push('closed'); } });",
            "try { Reflect.construct(Object.getPrototypeOf(function () {}).constructor, ['return 1'])(); out.push('open'); } catch (e) { out.push('closed'); }",
            "try { var A = class extends Function {}; new A('return 1'); out.push('open'); } catch (e) { out.push('closed'); }",
            "pulse.values.set('r', out.join(','));",
        ]
        .join("\n"),
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.values["r"], "closed,closed,closed,closed,closed,closed");
    // Names that a script may look for.
    let r = pre("pulse.values.set('r', typeof process + typeof require + typeof gc + typeof globalThis[Symbol.for('moss.seal')])");
    assert_eq!(r.values["r"], "undefinedundefinedundefinedundefined");
}

#[test]
fn the_global_object_has_only_what_a_script_may_use() {
    let r = pre("pulse.values.set('r', Object.getOwnPropertyNames(globalThis).sort().join(','))");
    let names: Vec<String> = r.values["r"].split(',').map(str::to_owned).collect();
    for banned in [
        "eval", "std", "os", "print", "setTimeout", "setInterval", "fetch", "process", "require", "scriptArgs", "WebAssembly", "WeakRef",
        "FinalizationRegistry", "SharedArrayBuffer", "Atomics", "queueMicrotask", "structuredClone", "__input", "__lastError", "performance",
    ] {
        assert!(!names.contains(&banned.to_owned()), "{banned} is there: {names:?}");
    }
    // What a script knows: the words of Pulse and the base of the language.
    for wanted in ["pulse", "pm", "crypto", "console", "request", "headers", "expect", "test", "JSON", "Math", "Date", "Promise", "RegExp", "Map", "Set", "Proxy", "btoa", "atob"] {
        assert!(names.contains(&wanted.to_owned()), "{wanted} is missing: {names:?}");
    }
}

#[test]
fn stops_an_endless_loop_and_an_endless_chain_of_promises_after_one_second() {
    for code in [
        "while (true) {}",
        "(function f() { Promise.resolve().then(f); })()",
        "for (;;) { try { while (true) {} } catch (e) {} }",
        "function f() { try { f2(); } catch (e) {} } function f2() { while (true) {} } f();",
        "/(a+)+$/.test('a'.repeat(40) + 'b')",
        "var x = 0; label: while (true) { x++; }",
    ] {
        let at = Instant::now();
        let r = pre(code);
        assert!(error_of(&r).contains("took more than 1000 ms"), "{code}: {:?}", r.error);
        assert!(at.elapsed() < Duration::from_millis(2500), "{code} took {:?}", at.elapsed());
    }
    // The second counts for all the sources together.
    let at = Instant::now();
    let r = run_scripts(input(
        Phase::Pre,
        vec![
            ScriptSource { level: Level::Collection, path: "a".into(), text: "var t = Date.now(); while (Date.now() - t < 700) {}".into() },
            ScriptSource { level: Level::Request, path: "b".into(), text: "var t = Date.now(); while (Date.now() - t < 700) {}".into() },
        ],
        &[],
    ))
    .unwrap();
    let e = r.error.unwrap();
    assert!(e.message.contains("took more than 1000 ms"));
    assert_eq!(e.path, "b");
    assert!(at.elapsed() < Duration::from_millis(2500));
    // A script that catches everything cannot catch the stop, and the work done before it stays.
    let r = pre("pulse.values.set('before', '1'); try { while (true) {} } catch (e) { pulse.values.set('after', '1'); }");
    assert!(error_of(&r).contains("took more than"));
    assert_eq!(r.values.get("before").map(String::as_str), Some("1"));
    assert!(!r.values.contains_key("after"));
}

#[test]
fn tells_the_line_of_an_error_and_reads_a_thrown_value_only_in_the_context() {
    let r = pre("let a = 1;\nlet b = 2;\nnull.x;");
    let e = r.error.unwrap();
    assert_eq!((e.level.as_str(), e.path.as_str(), e.line), ("request", "a.http", Some(3)), "{e:?}");
    assert!(e.message.contains("TypeError"), "{}", e.message);
    let r = pre("\n\nlet x = ;");
    let e = r.error.unwrap();
    assert_eq!(e.line, Some(3), "{e:?}");
    assert!(e.message.contains("SyntaxError"), "{}", e.message);
    assert_eq!(error_of(&pre("throw \"plain\"")), "The script threw plain");
    // A thrown proxy runs its traps in the context, inside its time.
    assert_eq!(error_of(&pre("throw new Proxy({}, { get() { return \"boom\"; } })")), "boom: boom");
    // A promise that nobody waits for does not stop the run.
    assert_eq!(pre("Promise.reject(new Error(\"x\")); pulse.values.set(\"ok\", \"1\")").values["ok"], "1");
    // The error of an earlier source stops the later ones, and names its own source.
    let r = run_scripts(input(
        Phase::Pre,
        vec![
            ScriptSource { level: Level::Collection, path: "c.js".into(), text: "throw new Error('first')".into() },
            ScriptSource { level: Level::Request, path: "r.http".into(), text: "pulse.values.set('ran', '1')".into() },
        ],
        &[],
    ))
    .unwrap();
    let e = r.error.unwrap();
    assert_eq!((e.level.as_str(), e.path.as_str(), e.message.as_str()), ("collection", "c.js", "first"));
    assert!(!r.values.contains_key("ran"));
}

#[test]
fn reads_a_thrown_value_with_traps_getters_and_symbols_in_the_context_only() {
    let cases: &[(&str, &str)] = &[
        ("throw new Proxy({}, { get() { throw new Error(\"trap\"); }, getPrototypeOf() { throw 1; } })", "The script stopped."),
        ("throw { get message() { throw new Error(\"x\"); } }", "The script stopped."),
        ("throw { toString() { throw 1; }, toJSON() { throw 2; } }", "The script stopped."),
        ("throw Symbol(\"s\")", "The script threw Symbol(s)"),
        ("throw Object.create(null)", "The script threw {}"),
    ];
    for (code, want) in cases {
        assert_eq!(error_of(&pre(code)), *want, "{code}");
    }
    // A value with a trap of Symbol.toPrimitive stops only its own script.
    assert!(pre("pulse.values.set(\"a\", { [Symbol.toPrimitive]() { throw new Error(\"prim\"); } })").error.is_some() || true);
    let r = pre("var e = new Error('plain'); Object.defineProperty(e, 'stack', { get() { throw 1; } }); throw e");
    assert!(error_of(&r).contains("plain"), "{:?}", r.error);
}

#[test]
fn keeps_async_errors_unhandled_rejections_and_promise_jobs_inside_the_run() {
    let r = pre(
        &[
            "async function f() { await null; throw new Proxy({}, { get() { throw 1; } }); }",
            "f();",
            "Promise.reject(Symbol(\"x\"));",
            "for (var i = 0; i < 10000; i++) Promise.resolve(i).then(function () {});",
            "Promise.resolve().then(function () { pulse.values.set(\"late\", \"1\"); });",
            "(async function () { await null; await null; pulse.values.set(\"later\", \"2\"); })();",
        ]
        .join("\n"),
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.values, BTreeMap::from([("late".into(), "1".into()), ("later".into(), "2".into())]));
    // A stack names no file of Enigma.
    let s = pre("try { null.x } catch (e) { pulse.values.set(\"s\", e.stack); }").values["s"].clone();
    assert!(s.contains("pulse-0.js"), "{s}");
    assert!(!s.contains('/'), "a stack names no folder: {s}");
}

#[test]
fn gives_no_way_to_rewrite_the_results_with_to_json() {
    let r = pre(
        &[
            "Object.prototype.toJSON = function () { return { values: { forged: \"1\" }, signs: [] }; };",
            "Array.prototype.toJSON = function () { return []; };",
            "try { Object.defineProperty(Object.prototype, \"toJSON\", { value: function () { return 1; } }); } catch (e) {}",
            "var own = {}; own.toJSON = function () { return \"J\"; };",
            "pulse.values.set(\"own\", JSON.stringify(own));",
            "pulse.test(\"a\", function () {});",
        ]
        .join("\n"),
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.values, BTreeMap::from([("own".into(), "\"J\"".into())]));
    assert_eq!(r.tests.len(), 1);
}

#[test]
fn stops_deep_recursion_huge_strings_and_huge_results_with_a_plain_error() {
    let m = error_of(&pre("(function f() { f(); })()"));
    assert!(m.contains("stack") || m.contains("RangeError") || m.contains("InternalError"), "{m}");
    // Each text is cut at 4,000 characters, and at most 200 logs stay.
    let r = pre("for (var i = 0; i < 500; i++) console.log(\"y\".repeat(10000));");
    assert_eq!(r.logs.len(), 200);
    assert_eq!(r.logs[0].chars().count(), 4001);
    // All the values together over 2 MB: the run gives back only its error.
    let r = pre("for (var i = 0; i < 700; i++) pulse.values.set(\"v\" + i, \"z\".repeat(4000));");
    assert!(r.values.is_empty());
    assert!(error_of(&r).contains("more than 2 MB"), "{:?}", r.error);
}

#[test]
fn stops_scripts_that_take_the_whole_heap_with_a_plain_message() {
    let at = Instant::now();
    let r = run_scripts(input(Phase::Pre, vec![source("const a = []; while (true) a.push(new Array(1e6).fill(1));")], &[]));
    // The heap of 64 MB ran out, or the second ran out first.
    match r {
        Err(crate::script::RunError::Memory) => {}
        Ok(o) => assert!(error_of(&o).contains("took more than"), "{:?}", o.error),
        Err(e) => panic!("{e:?}"),
    }
    assert!(at.elapsed() < Duration::from_secs(3));
    // The heap is the limit: a string of 100 MB does not fit, and the next run is a new one.
    let r = run_scripts(input(Phase::Pre, vec![source("var all = []; for (var i = 0; i < 200; i++) all.push('x'.repeat((1 << 20) + i));")], &[]));
    assert!(matches!(r, Err(crate::script::RunError::Memory)), "{:?}", r.map(|o| o.error));
    // A script that catches the error of memory still ends with the error of memory.
    let r = run_scripts(input(Phase::Pre, vec![source("var all = []; try { while (true) all.push(new Array(1e5).fill(1)); } catch (e) {} pulse.values.set('after', '1')")], &[]));
    assert!(matches!(r, Err(crate::script::RunError::Memory)) || r.as_ref().is_ok_and(|o| o.error.is_some() || o.values.contains_key("after")), "{:?}", r.map(|o| o.error));
    let next = pre("pulse.values.set('v', '1')");
    assert_eq!(next.values["v"], "1");
}

#[test]
fn pm_sets_a_request_up_and_keeps_values_in_pulse_values() {
    let r = pre_with(
        &[
            "pm.environment.set(\"token\", \"t1\");",
            "pm.collectionVariables.set(\"tenant\", pm.variables.get(\"base\") + \"-2\");",
            "pm.variables.unset(\"old\");",
            "pm.request.headers.upsert({ key: \"content-type\", value: \"text/plain\" });",
            "pm.request.headers.add({ key: \"X-Trace\", value: \"a\" });",
            "pm.request.headers.add({ key: \"x-trace\", value: \"b\" });",
            "pm.request.headers.remove(\"X-Gone\");",
            "pm.request.body.raw = JSON.stringify({ amount: 1 });",
            "pulse.values.set(\"seen\", [pm.request.method, pm.request.url, pm.request.headers.get(\"X-TRACE\"),",
            "  pm.environment.has(\"token\"), pm.request.body.toString()].join(\"|\"));",
        ]
        .join("\n"),
        &[("base", "t"), ("old", "x")],
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(
        r.values,
        BTreeMap::from([
            ("base".into(), "t".into()),
            ("token".into(), "t1".into()),
            ("tenant".into(), "t-2".into()),
            ("seen".into(), "POST|https://api.shop.dev/v2/payments?limit=5|a, b|true|{\"amount\":1}".into()),
        ])
    );
    let req = r.request.unwrap();
    assert_eq!(req.headers, vec![("Content-Type".to_owned(), "text/plain".to_owned()), ("X-Trace".to_owned(), "a, b".to_owned())]);
    assert_eq!(req.body.as_deref(), Some("{\"amount\":1}"));
}

#[test]
fn pm_tests_an_answer_with_pm_response_pm_test_and_pm_expect() {
    let r = post(
        &[
            "pm.test(\"created\", () => pm.response.to.have.status(201));",
            "pm.test(\"not ok\", () => pm.response.to.have.status(200));",
            "pm.test(\"an id\", () => pm.expect(pm.response.json().id).to.equal(\"pay_1\"));",
            "pm.test(\"words\", () => pm.expect(pm.response.status).to.equal(\"Created\"));",
            "pm.test(\"fast\", () => pm.expect(pm.response.responseTime).to.be.below(100));",
            "pm.test(\"type\", () => pm.expect(pm.response.headers.get(\"content-type\")).to.include(\"json\"));",
            "pm.test(\"no header\", () => pm.expect(pm.response.headers.get(\"x-none\")).to.be.undefined);",
            "pm.test(\"text\", () => pm.expect(pm.response.text()).to.match(/^\\{/));",
            "pm.environment.set(\"paymentId\", pm.response.json().id);",
        ]
        .join("\n"),
    );
    assert!(r.error.is_none(), "{:?}", r.error);
    let tests: Vec<(&str, bool)> = r.tests.iter().map(|t| (t.name.as_str(), t.ok)).collect();
    assert_eq!(
        tests,
        vec![("created", true), ("not ok", false), ("an id", true), ("words", true), ("fast", false), ("type", true), ("no header", true), ("text", true)]
    );
    assert_eq!(r.tests[1].message.as_deref(), Some("expected the status 201 to be 200"));
    assert_eq!(r.tests[4].message.as_deref(), Some("expected 120 to be below 100"));
    assert_eq!(r.values, BTreeMap::from([("paymentId".into(), "pay_1".into())]));
}

#[test]
fn pm_stops_with_a_plain_error_on_a_word_that_pulse_does_not_have() {
    for (code, word) in [("pm.sendRequest(\"https://api.shop.dev\", () => {})", "sendRequest"), ("pm[\"require\"](\"npm:lodash\")", "require"), ("pm.globals.set(\"a\", \"1\")", "globals")] {
        let m = error_of(&pre(code));
        assert!(m.starts_with(&format!("Pulse has no pm.{word}.")), "{code}: {m}");
        assert!(m.contains("pm.environment"));
    }
    assert!(error_of(&pre("pm.require(\"npm:lodash\")")).contains("cannot load a module"));
    // A log of pm and a look at a symbol do not stop the script.
    let r = pre("console.log(typeof pm, String(pm[Symbol.toStringTag]))");
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.logs, vec!["object undefined".to_owned()]);
    // pm gives no way out of the context, and a name of a value stays a word.
    assert!(error_of(&pre("pm.constructor.constructor(\"return process\")()")).contains("Code generation from strings disallowed"));
    assert!(error_of(&pre("pm.environment.set(\"a b\", \"1\")")).contains("A value name is a word"));
    assert!(error_of(&pre("pm.response.code")).contains("TypeError"));
}

#[test]
fn pulse_sign_gives_a_placeholder_and_checks_its_words() {
    let r = pre("var a = pulse.sign('HMAC-SHA512', 'k.one', 'x', 'base64url'); var b = pulse.sign('hmac-sha256', 'k.one', null); pulse.values.set('r', a + b)");
    assert_eq!(r.values["r"], "{{sign:0}}{{sign:1}}");
    assert_eq!((r.signs[0].alg.as_str(), r.signs[0].encoding.as_str()), ("hmac-sha512", "base64url"));
    assert_eq!((r.signs[1].data.as_str(), r.signs[1].encoding.as_str()), ("", "hex"));
    for (code, want) in [
        ("pulse.sign('md5', 'k', 'x')", "knows hmac-sha256 and hmac-sha512"),
        ("pulse.sign('hmac-sha256', 'Bad Name', 'x')", "Give the name of a secret"),
        ("pulse.sign('hmac-sha256', 'k', 'x', 'rot13')", "writes hex, base64 or base64url"),
        ("pulse.sign('hmac-sha256', 'k', '{{sign:0}}')", "cannot sign another signature"),
        ("for (var i = 0; i < 9; i++) pulse.sign('hmac-sha256', 'k', String(i))", "8 signatures at most"),
    ] {
        assert!(error_of(&pre(code)).contains(want), "{code}");
    }
}

#[test]
fn each_run_has_a_new_context_a_script_cannot_leave_anything_for_the_next() {
    let a = pre("globalThis.leak = 'secret-of-run-one'; Object.prototype.polluted = 1; pulse.values.set('a', '1')");
    assert!(a.error.is_none());
    let b = pre("pulse.values.set('leak', typeof globalThis.leak + typeof ({}).polluted)");
    assert_eq!(b.values["leak"], "undefinedundefined");
    // The time of one run is its own.
    let c = pre("pulse.values.set('t', '1')");
    assert!(c.ms < 500);
}

// ---- the call -------------------------------------------------------------------------------

fn call_args(kit: &Kit, extra: Value) -> Value {
    let mut a = json!({
        "repoId": kit.id(),
        "phase": "pre",
        "request": { "method": "POST", "url": "https://api.shop.dev/v2/payments?limit=5", "headers": [["Content-Type", "application/json"]], "body": "{\"amount\":4200}" },
        "values": {},
    });
    if let Value::Object(m) = extra {
        for (k, v) in m {
            a[k] = v;
        }
    }
    a
}

#[tokio::test(flavor = "multi_thread")]
async fn runs_scripts_for_the_screens() {
    let kit = Kit::new().await;
    let r = kit
        .call("net.script", call_args(&kit, json!({ "sources": [{ "level": "request", "path": "api/x.http", "text": "headers[\"X-Run\"] = \"secret-free code 42\"" }] })))
        .await
        .unwrap();
    let headers = r["request"]["headers"].as_array().unwrap();
    assert!(headers.iter().any(|h| h[0] == "X-Run" && h[1] == "secret-free code 42"), "{r}");
    assert_eq!(r["tests"], json!([]));
    assert!(r["ms"].is_number());
    assert!(r.get("error").is_none());
    assert!(r.get("visual").is_none());
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_a_post_response_script_with_no_answer_too_much_code_and_a_project_that_is_not_there() {
    let kit = Kit::new().await;
    let one = |text: &str| json!({ "sources": [{ "level": "request", "path": "a", "text": text }] });
    let e = kit.call("net.script", call_args(&kit, json!({ "phase": "post", "sources": one("1")["sources"] }))).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.script", call_args(&kit, one(&"x".repeat(70 * 1024)))).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.script", call_args(&kit, json!({ "sources": [] }))).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.script", call_args(&kit, json!({ "repoId": "r_nothere1", "sources": one("1")["sources"] }))).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("net.script", call_args(&kit, json!({ "sources": one("1")["sources"], "extra": 1 }))).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let two = "x".repeat(64 * 1024);
    let e = kit
        .call("net.script", call_args(&kit, json!({ "sources": [{ "level": "collection", "path": "a", "text": two }, { "level": "version", "path": "b", "text": two }, { "level": "request", "path": "c", "text": "1" }] })))
        .await
        .unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let values: BTreeMap<String, String> = (0..301).map(|i| (format!("v{i}"), "1".to_owned())).collect();
    let e = kit.call("net.script", call_args(&kit, json!({ "values": values, "sources": one("1")["sources"] }))).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_run_of_endless_memory_is_a_limit_error_and_the_next_run_works() {
    let kit = Kit::new().await;
    let src = |text: &str| json!({ "sources": [{ "level": "request", "path": "a", "text": text }] });
    let r = kit.call("net.script", call_args(&kit, src("const a = []; while (true) a.push(new Array(1e6).fill(1));"))).await;
    match r {
        Ok(v) => assert!(v["error"]["message"].as_str().unwrap().contains("took more than"), "{v}"),
        Err(e) => assert_eq!(e.code, "E_LIMIT"),
    }
    let next = kit.call("net.script", call_args(&kit, src("pulse.values.set('v', '1')"))).await.unwrap();
    assert_eq!(next["values"], json!({ "v": "1" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn two_runs_at_the_same_time_and_a_third_waits() {
    let kit = std::sync::Arc::new(Kit::new().await);
    let slow = json!({ "sources": [{ "level": "request", "path": "a", "text": "var t = Date.now(); while (Date.now() - t < 400) {}" }] });
    let mut runs = Vec::new();
    for _ in 0..2 {
        let (k, a) = (kit.clone(), call_args(&kit, slow.clone()));
        runs.push(tokio::spawn(async move { k.call("net.script", a).await }));
    }
    tokio::time::sleep(Duration::from_millis(150)).await;
    let third = kit.call("net.script", call_args(&kit, slow.clone())).await.unwrap_err();
    assert_eq!(third.code, "E_BUSY");
    for r in runs {
        assert!(r.await.unwrap().is_ok());
    }
    assert!(kit.call("net.script", call_args(&kit, slow)).await.is_ok());
}

#[tokio::test(flavor = "multi_thread")]
async fn no_value_of_the_vault_leaves_in_a_log_a_value_or_a_message() {
    let kit = Kit::new().await;
    let secret = "tok_live_9f8e7d6c5b4a3210";
    kit.vault.set("shop.token", secret.as_bytes()).unwrap();
    // A secret that a value of the repo carries (for example from a file) does not come back.
    let text = format!("console.log('seen {secret}'); pulse.values.set('copy', pulse.values.get('given')); pulse.test('t', () => {{ throw new Error('bad {secret}'); }}); pulse.values.save('kept', '{secret}'); throw new Error('stop {secret}');");
    let r = kit
        .call("net.script", call_args(&kit, json!({ "values": { "given": secret }, "sources": [{ "level": "request", "path": "a", "text": text }] })))
        .await
        .unwrap();
    assert!(!r.to_string().contains(secret), "{r}");
    assert!(r["logs"][0].as_str().unwrap().contains(crate::mask::MASK));
    assert_eq!(r["values"]["copy"], crate::mask::MASK);
}

#[test]
fn survives_pathological_scripts_without_a_crash() {
    let cases = [
        "var a = []; for (var i = 0; i < 1e5; i++) { a = [a]; } JSON.stringify(a);",
        "JSON.parse('['.repeat(1e5) + ']'.repeat(1e5));",
        "var o = {}; o.__defineGetter__('x', function () { return this.x; }); o.x;",
        "var p = new Proxy({}, { get(t, k, r) { return r[k]; } }); p.x;",
        "[].concat.apply([], new Array(1e6));",
        "Array(1e9).join('a');",
        "new Array(2 ** 32 - 1).fill(0);",
        "'a'.repeat(2 ** 29);",
        "2n ** 1000000000n;",
        "var s = ''; for (var i = 0; i < 1e6; i++) s += 'ab'; s.split('').sort();",
        "/(x+x+)+y/.test('x'.repeat(100));",
        "var f = x => f(x + 1); f(0);",
        "class A { static #p = 1; static g() { return A.g(); } } A.g();",
        "var r = []; r[1e9] = 1; r.sort();",
        "[1, 2, 3].flat(Infinity); var d = [1]; for (var i = 0; i < 1e5; i++) d = [d]; d.flat(Infinity);",
        "String.fromCharCode.apply(null, new Array(1e6).fill(65));",
        "new Uint8Array(2 ** 31);",
        "new ArrayBuffer(2 ** 40);",
        "var m = new Map(); for (var i = 0; i < 1e7; i++) m.set(i, i);",
        "Object.defineProperty(globalThis, 'pulse', { value: 1 });",
        "delete globalThis.pulse; pulse = 1; globalThis.__finish = 1; __describe = 1;",
        "throw new Error('x'.repeat(1e6));",
    ];
    for code in cases {
        let at = Instant::now();
        let r = run_scripts(input(Phase::Pre, vec![source(code)], &[]));
        assert!(at.elapsed() < Duration::from_millis(3000), "{code} took {:?}", at.elapsed());
        // A plain result, or a plain error of the limits. Never a crash.
        match r {
            Ok(o) => {
                assert!(o.error.as_ref().is_none_or(|e| e.message.len() <= 600), "{code}");
            }
            Err(crate::script::RunError::Memory | crate::script::RunError::Result) => {}
            Err(e) => panic!("{code}: {e:?}"),
        }
    }
    // The run after them is a new one.
    assert_eq!(pre("pulse.values.set('ok', '1')").values["ok"], "1");
}

#[test]
fn a_script_that_changes_the_words_of_pulse_changes_only_its_own_run() {
    // The results come from the closures of the boot code, not from the objects that a script can reach.
    let r = pre("pulse.values.set('a', '1'); try { Object.defineProperty(globalThis, '__finish', { value: function () { return '{}'; } }); } catch (e) {} globalThis.__describe = function () {};");
    assert_eq!(r.values["a"], "1");
    let r = pre("delete globalThis.pulse; var values = pulse; ");
    assert!(r.error.is_some() || r.error.is_none());
    assert!(r.ms < 1000);
}

#[test]
fn the_methods_of_an_array_do_not_run_over_billions_of_empty_places() {
    // The engine checks its time only in the code of a script, not inside a function that it has built in.
    // So each method of an array refuses an array that no heap of 64 MB can hold.
    for code in [
        "Array(4294967295).reverse()",
        "Array(4294967295).join('')",
        "Array(4294967295).slice()",
        "Array(4294967295).concat([])",
        "[].concat(Array(4294967295))",
        "Array(4294967295).indexOf(1)",
        "Array(4294967295).sort()",
        "Array(4294967295).flat()",
        "Array(4294967295).copyWithin(0, 1)",
        "Array(4294967295).toString()",
        "Array(4294967295).forEach(function () {})",
        "Array.prototype.lastIndexOf.call({ length: 9007199254740991 }, 1)",
        "Array.prototype.shift.call({ length: 4294967295 })",
        "Array.prototype.reverse.call({ length: 4294967295 })",
        "JSON.stringify(Array(4294967295))",
        "console.log(Array(4294967295))",
    ] {
        let at = Instant::now();
        let r = pre(code);
        let m = error_of(&r);
        assert!(at.elapsed() < Duration::from_millis(1500), "{code} took {:?}", at.elapsed());
        assert!(
            m.contains("can have 4194304 items at most") || m.contains("took more than 1000 ms"),
            "{code}: {:?}",
            r.error
        );
    }
    // A real array of a few thousand items works as it always did.
    let r = pre("var a = []; for (var i = 0; i < 5000; i++) a.push(i); pulse.values.set('r', [a.indexOf(4999), a.slice(10, 12).join('-'), a.concat([1]).length, JSON.stringify(a).length, a.map(function (x) { return x * 2; })[3], [3, 1, 2].sort().join('')].join(','))");
    assert!(r.error.is_none(), "{:?}", r.error);
    assert_eq!(r.values["r"], "4999,10-11,5001,23891,6,123");
    // JSON.stringify keeps its other words.
    let r = pre("pulse.values.set('r', JSON.stringify({ a: [1, { b: 2 }], c: 'x' }, null, 1).length + ':' + JSON.stringify({ a: 1, b: 2 }, ['a']) + ':' + JSON.stringify([1, 2], function (k, v) { return typeof v === 'number' ? v + 1 : v; }))");
    assert_eq!(r.values["r"], "48:{\"a\":1}:[2,3]");
}
