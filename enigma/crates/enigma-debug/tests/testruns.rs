//! The test runs: real `node --test` and real pytest (when this computer has it).

mod common;
use common::{Kit, python_with_pytest};
use serde_json::{Value, json};

const CART_TEST: &str = "const test = require('node:test');\nconst assert = require('node:assert');\n\ntest('adds', () => {\n  assert.strictEqual(1 + 1, 2);\n});\n\ntest('fails', () => {\n  assert.strictEqual(1 + 1, 3);\n});\n\ntest('later', { skip: true }, () => {});\n";

fn case<'a>(result: &'a Value, name: &str) -> &'a Value {
    result["cases"].as_array().unwrap().iter().find(|c| c["name"] == name).unwrap_or(&Value::Null)
}

#[tokio::test]
async fn lists_runners_and_test_files() {
    let kit = Kit::new().await;
    kit.put("package.json", "{\"scripts\":{\"test\":\"node --test\"}}");
    kit.put("tests/cart.test.js", CART_TEST);
    kit.put("tests/helper.js", "module.exports = 1;\n");
    kit.put("svc/pyproject.toml", "[tool.pytest.ini_options]\n");
    kit.put("svc/tests/test_a.py", "def test_a():\n    pass\n");
    kit.put("go/go.mod", "module x\n");
    kit.put("go/a_test.go", "package x\n");
    let r = kit.ok("dev.tests", json!({ "repoId": kit.id() })).await;
    let runners: Vec<(&str, &str)> = r["runners"].as_array().unwrap().iter().map(|x| (x["dir"].as_str().unwrap(), x["runner"].as_str().unwrap())).collect();
    assert_eq!(runners, [("", "node-test"), ("go", "go-test"), ("svc", "pytest")]);
    let groups = r["groups"].as_array().unwrap();
    assert_eq!(groups.len(), 3);
    assert_eq!(groups[0]["runner"], "node-test");
    // A file in a folder "tests" is a test file, as in the lanes of Rumi.
    assert_eq!(groups[0]["tests"], json!(["tests/cart.test.js", "tests/helper.js"]));
    assert_eq!(r["total"], 4);
    // Reading needs no consent.
    let ro = Kit::without_consent().await;
    assert!(ro.call("dev.tests", json!({ "repoId": ro.id() })).await.is_ok());
}

#[tokio::test]
async fn node_test_run_gives_each_result() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("package.json", "{\"scripts\":{\"test\":\"node --test\"}}");
    kit.put("tests/cart.test.js", CART_TEST);
    let id = kit.run_tests("node-test", "", json!(["tests/cart.test.js"])).await;
    let info = kit.wait_tests(&id).await;
    assert_eq!(info["exitCode"], 1);
    assert_eq!((info["passed"].as_u64(), info["failed"].as_u64(), info["skipped"].as_u64()), (Some(1), Some(1), Some(1)), "{info}");
    assert_eq!(info["tests"], 1);
    let a = kit.ok("dev.tests.attach", json!({ "repoId": kit.id(), "id": id })).await;
    let result = &a["result"];
    assert_eq!(result["runner"], "node-test");
    let adds = case(result, "adds");
    assert_eq!((adds["state"].as_str(), adds["file"].as_str()), (Some("passed"), Some("tests/cart.test.js")));
    let fails = case(result, "fails");
    assert_eq!(fails["state"], "failed");
    assert!(fails["message"].as_str().unwrap().contains("Expected values to be strictly equal"), "{fails}");
    // The files of the results are repo paths.
    assert!(result["cases"].as_array().unwrap().iter().all(|c| c["file"].is_null() || !c["file"].as_str().unwrap().starts_with('/')));
    assert_eq!(case(result, "later")["state"], "skipped");
    // The output came as events, to this connection only.
    let events = kit.test_events(&id);
    assert!(events.iter().all(|e| e["conns"] == json!([kit.conn.id])));
    assert!(events.iter().any(|e| e["event"]["type"] == "output"));
    assert!(events.iter().any(|e| e["event"]["type"] == "result"));
    assert_eq!(events.last().unwrap()["event"]["info"]["state"], "ended");
    assert!(kit.bus_events("dev.tests.state").iter().any(|s| s["state"] == "ended" && s["id"] == id.as_str()));
    // The history of the attach has the output.
    let text: String = a["events"].as_array().unwrap().iter().filter(|e| e["event"]["type"] == "output").map(|e| e["event"]["text"].as_str().unwrap().to_owned()).collect();
    assert!(text.contains("adds"), "{text}");
    // The last result is kept for the commit guard.
    assert_eq!(kit.debugger.tests.last_result(kit.id()).unwrap()["failed"], 1);
    kit.ok("dev.tests.forget", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(kit.test_info(&id).await.is_null());
}

#[tokio::test]
async fn all_tests_and_a_passing_run() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("package.json", "{\"scripts\":{\"test\":\"node --test\"}}");
    kit.put("tests/ok.test.js", "const test = require('node:test');\ntest('one', () => {});\ntest('two', () => {});\n");
    kit.put("tests/more/ok2.test.js", "const { describe, it } = require('node:test');\ndescribe('group', () => { it('three', () => {}); });\n");
    let id = kit.run_tests("node-test", "", json!("all")).await;
    let info = kit.wait_tests(&id).await;
    assert_eq!(info["exitCode"], 0);
    assert_eq!(info["tests"], "all");
    assert_eq!(info["passed"], 3, "{info}");
    let a = kit.ok("dev.tests.attach", json!({ "repoId": kit.id(), "id": id })).await;
    let three = case(&a["result"], "three");
    assert_eq!(three["state"], "passed");
    assert!(three["suite"].as_str().unwrap().contains("group"), "{three}");
}

#[tokio::test]
async fn refusals_and_stop() {
    need!("node");
    let kit = Kit::without_consent().await;
    kit.put("package.json", "{\"scripts\":{\"test\":\"node --test\"}}");
    kit.put("tests/cart.test.js", CART_TEST);
    kit.put("tests/slow.test.js", "const test = require('node:test');\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 30000)); });\n");
    let args = json!({ "repoId": kit.id(), "runner": "node-test", "dir": "", "tests": ["tests/slow.test.js"] });
    let e = kit.call("dev.tests.run", args.clone()).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["consent"], "needed");
    for name in ["dev.tests.attach", "dev.tests.stop", "dev.tests.forget", "dev.tests.detach"] {
        let e = kit.call(name, json!({ "repoId": kit.id(), "id": "tst_abcdefgh" })).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED", "{name}");
    }
    kit.core.repos.set(kit.id(), enigma_core::Scope::Shell, true).unwrap();
    // A runner or a folder that the project does not have; a file that is not a test.
    let e = kit.call("dev.tests.run", json!({ "repoId": kit.id(), "runner": "pytest", "dir": "", "tests": "all" })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("dev.tests.run", json!({ "repoId": kit.id(), "runner": "node-test", "dir": "nope", "tests": "all" })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("dev.tests.run", json!({ "repoId": kit.id(), "runner": "node-test", "dir": "", "tests": ["package.json", "../x.test.js"] })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("dev.tests.run", json!({ "repoId": kit.id(), "runner": "node-test; rm", "dir": "", "tests": "all" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    // The page cannot send a command: unknown fields are refused.
    let mut bad = args.clone();
    bad["command"] = json!("rm -rf /");
    assert_eq!(kit.call("dev.tests.run", bad).await.unwrap_err().code, "E_INVALID");
    let e = kit.call("dev.tests.run", json!({ "repoId": kit.id(), "runner": "node-test", "dir": "", "tests": "everything" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");

    let id = kit.run_tests("node-test", "", json!(["tests/slow.test.js"])).await;
    // One run for each project at a time.
    let e = kit.call("dev.tests.run", args).await.unwrap_err();
    assert_eq!(e.code, "E_CONFLICT");
    assert_eq!(kit.call("dev.tests.forget", json!({ "repoId": kit.id(), "id": id })).await.unwrap_err().code, "E_CONFLICT");
    kit.ok("dev.tests.stop", json!({ "repoId": kit.id(), "id": id })).await;
    let info = kit.wait_tests(&id).await;
    assert_eq!(info["message"], "You stopped the tests.");
    // A run that loses "shell" stops.
    let id = kit.run_tests("node-test", "", json!(["tests/slow.test.js"])).await;
    kit.core.repos.set(kit.id(), enigma_core::Scope::Shell, false).unwrap();
    kit.core.repo_closed(kit.id(), Some(enigma_core::Scope::Shell));
    let info = kit.wait_tests(&id).await;
    assert!(info["message"].as_str().unwrap().contains("consent"), "{info}");
    assert_eq!(kit.call("dev.tests.run", json!({ "repoId": kit.id(), "runner": "node-test", "dir": "", "tests": "all" })).await.unwrap_err().code, "E_DENIED");
}

#[tokio::test]
async fn pytest_run_with_real_pytest() {
    let Some(python) = python_with_pytest() else {
        eprintln!("skipped: no python3 with pytest on this computer");
        return;
    };
    let kit = Kit::with_real_home().await;
    // The project has its own python, as a virtual environment has: the run uses it.
    std::fs::create_dir_all(kit.path(".venv/bin")).unwrap();
    std::os::unix::fs::symlink(&python, kit.path(".venv/bin/python")).unwrap();
    kit.put("pytest.ini", "[pytest]\n");
    kit.put("shop.py", "def total(items):\n    return sum(items)\n");
    kit.put(
        "tests/test_shop.py",
        "import pytest\nfrom shop import total\n\n\ndef test_total():\n    assert total([1, 2]) == 3\n\n\ndef test_wrong():\n    assert total([1, 2]) == 4\n\n\n@pytest.mark.skip(reason='later')\ndef test_later():\n    pass\n",
    );
    let id = kit.run_tests("pytest", "", json!(["tests/test_shop.py"])).await;
    let info = kit.wait_tests(&id).await;
    let out: String = kit.test_events(&id).iter().filter(|e| e["event"]["type"] == "output").map(|e| e["event"]["text"].as_str().unwrap().to_owned()).collect();
    assert_eq!(info["exitCode"], 1, "{info}\n{out}");
    assert_eq!((info["passed"].as_u64(), info["failed"].as_u64(), info["skipped"].as_u64()), (Some(1), Some(1), Some(1)), "{info}\n{out}");
    let a = kit.ok("dev.tests.attach", json!({ "repoId": kit.id(), "id": id })).await;
    let ok = case(&a["result"], "test_total");
    assert_eq!((ok["state"].as_str(), ok["file"].as_str(), ok["line"].as_u64()), (Some("passed"), Some("tests/test_shop.py"), Some(5)), "{ok}");
    let bad = case(&a["result"], "test_wrong");
    assert_eq!(bad["state"], "failed");
    assert!(bad["message"].as_str().unwrap().contains("assert 3 == 4"), "{bad}");
    assert_eq!(case(&a["result"], "test_later")["state"], "skipped");
}

#[tokio::test]
async fn masks_secrets_in_output_and_failures() {
    need!("node");
    let kit = Kit::new().await;
    kit.debugger.set_masks(std::sync::Arc::new(enigma_debug::StaticMasks(vec!["sk-live-1234567890".to_owned()])));
    kit.put("package.json", "{\"scripts\":{\"test\":\"node --test\"}}");
    kit.put(
        "tests/leak.test.js",
        "const test = require('node:test');\nconst assert = require('node:assert');\ntest('leaks', () => {\n  console.log('key sk-live-1234567890');\n  assert.strictEqual('sk-live-1234567890', 'other');\n});\n",
    );
    let id = kit.run_tests("node-test", "", json!("all")).await;
    kit.wait_tests(&id).await;
    let a = kit.ok("dev.tests.attach", json!({ "repoId": kit.id(), "id": id })).await;
    let all = a.to_string();
    assert!(!all.contains("sk-live-1234567890"), "a secret shows: {all}");
    assert!(all.contains("••••••"));
}

#[tokio::test]
async fn vitest_run_with_the_vitest_of_moss() {
    // The node_modules of Moss itself have vitest: the project of the test links to them.
    let modules = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules");
    if !modules.join(".bin/vitest").exists() || !common::has("npm") {
        eprintln!("skipped: no vitest in the node_modules of Moss, or no npm");
        return;
    }
    let kit = Kit::new().await;
    std::os::unix::fs::symlink(modules.canonicalize().unwrap(), kit.path("node_modules")).unwrap();
    kit.put("package.json", "{\"devDependencies\":{\"vitest\":\"*\"},\"scripts\":{\"test\":\"vitest run\"}}");
    kit.put("package-lock.json", "{\"lockfileVersion\":3}");
    kit.put(
        "a.test.ts",
        "import { describe, expect, it } from 'vitest';\ndescribe('cart', () => {\n  it('adds', () => { expect(1 + 1).toBe(2); });\n  it('fails', () => { expect(1 + 1).toBe(3); });\n  it.skip('later', () => {});\n});\n",
    );
    let r = kit.ok("dev.tests", json!({ "repoId": kit.id() })).await;
    assert_eq!(r["runners"][0], json!({ "runner": "vitest", "dir": "", "packageManager": "npm" }));
    let id = kit.run_tests("vitest", "", json!(["a.test.ts"])).await;
    let info = kit.wait_tests(&id).await;
    assert_eq!((info["passed"].as_u64(), info["failed"].as_u64(), info["skipped"].as_u64()), (Some(1), Some(1), Some(1)), "{info}");
    let a = kit.ok("dev.tests.attach", json!({ "repoId": kit.id(), "id": id })).await;
    let ok = case(&a["result"], "cart > adds");
    assert_eq!((ok["state"].as_str(), ok["file"].as_str(), ok["suite"].as_str()), (Some("passed"), Some("a.test.ts"), Some("a.test.ts")), "{ok}");
    let bad = case(&a["result"], "cart > fails");
    assert_eq!(bad["state"], "failed");
    assert!(bad["message"].as_str().unwrap().contains("expected 2 to be 3"), "{bad}");
    assert_eq!(case(&a["result"], "cart > later")["state"], "skipped");
}
