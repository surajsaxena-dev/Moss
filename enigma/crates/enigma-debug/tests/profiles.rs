//! CPU profiles of runs, and the comparison of two profiles: real `node` and `python3`.

mod common;
use common::Kit;
use serde_json::{Value, json};

fn find<'a>(node: &'a Value, name: &str) -> Option<&'a Value> {
    if node["name"] == name {
        return Some(node);
    }
    node["children"].as_array()?.iter().find_map(|c| find(c, name))
}

const NODE_WORK: &str = "function spin(ms) {\n  const end = Date.now() + ms;\n  let x = 0;\n  while (Date.now() < end) x += Math.sqrt(x + 1);\n  return x;\n}\nfunction hot() { return spin(Number(process.env.HOT_MS || 400)); }\nfunction cold() { return spin(Number(process.env.COLD_MS || 50)); }\nhot();\ncold();\n";

#[tokio::test]
async fn node_profile_and_diff() {
    need!("node");
    let kit = Kit::new().await;
    kit.put("work.js", &NODE_WORK.replace("process.env.HOT_MS || 400", "400").replace("process.env.COLD_MS || 50", "50"));
    let a = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "profile", "program": "work.js" })).await;
    let info = kit.wait_state(&a, "ended").await;
    assert_eq!(info["exitCode"], 0, "{info}");
    let p = kit.ok("debug.profile", json!({ "repoId": kit.id(), "id": a })).await;
    let profile = &p["profile"];
    assert_eq!((profile["language"].as_str(), profile["unit"].as_str()), (Some("node"), Some("ms")));
    assert!(profile["total"].as_f64().unwrap() > 200.0, "{profile}");
    let hot = find(&profile["root"], "hot").expect("hot is in the profile");
    assert_eq!((hot["file"].as_str(), hot["line"].as_i64()), (Some("work.js"), Some(7)));
    let cold = find(&profile["root"], "cold").unwrap();
    assert!(hot["total"].as_f64().unwrap() > cold["total"].as_f64().unwrap() * 2.0);
    assert!(!profile.to_string().contains(kit.root().to_str().unwrap()), "repo paths only");
    // The summary came as an event.
    let events = kit.run_events(&a);
    assert!(events.iter().any(|d| d["event"]["type"] == "profile" && d["event"]["summary"]["unit"] == "ms"));
    // A second run that spends the time on the other function.
    kit.put("work2.js", &NODE_WORK.replace("process.env.HOT_MS || 400", "50").replace("process.env.COLD_MS || 50", "400").replace("work.js", "work2.js"));
    let b = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "profile", "program": "work2.js" })).await;
    kit.wait_state(&b, "ended").await;
    let d = kit.ok("debug.profile.diff", json!({ "repoId": kit.id(), "a": a, "b": b })).await;
    let changes = d["diff"]["changes"].as_array().unwrap();
    let c = |n: &str| changes.iter().find(|c| c["name"] == n).unwrap_or(&Value::Null).clone();
    assert!(c("hot")["before"].as_f64().unwrap() > c("hot")["after"].as_f64().unwrap(), "{d}");
    assert!(c("cold")["after"].as_f64().unwrap() > c("cold")["before"].as_f64().unwrap(), "{d}");
    // A run with no profile, or an id that is not a run.
    let none = kit.start(json!({ "repoId": kit.id(), "language": "node", "mode": "debug", "program": "work.js" })).await;
    kit.wait_state(&none, "ended").await;
    assert_eq!(kit.call("debug.profile", json!({ "repoId": kit.id(), "id": none })).await.unwrap_err().code, "E_NOT_FOUND");
    assert_eq!(kit.call("debug.profile.diff", json!({ "repoId": kit.id(), "a": a, "b": "dbg_zzzzzzzz" })).await.unwrap_err().code, "E_NOT_FOUND");
}

#[tokio::test]
async fn python_profile() {
    need!("python3");
    let kit = Kit::new().await;
    kit.put(
        "work.py",
        "import time\n\n\ndef spin(ms):\n    end = time.time() + ms / 1000\n    x = 0\n    while time.time() < end:\n        x += 1\n    return x\n\n\ndef hot():\n    return spin(400)\n\n\ndef cold():\n    return spin(60)\n\n\nhot()\ncold()\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "python", "mode": "profile", "program": "work.py" })).await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0, "{info}\n{}", kit.output(&id, "stderr"));
    let p = kit.ok("debug.profile", json!({ "repoId": kit.id(), "id": id })).await;
    let profile = &p["profile"];
    assert_eq!((profile["language"].as_str(), profile["unit"].as_str()), (Some("python"), Some("ms")));
    let hot = find(&profile["root"], "hot").expect("hot is in the profile");
    assert_eq!(hot["file"], "work.py");
    let spin = find(hot, "spin").unwrap();
    assert!(spin["total"].as_f64().unwrap() > 200.0, "{profile}");
    assert!(!profile.to_string().contains(kit.root().to_str().unwrap()));
    // A module profiles too.
    kit.put("pkg/__init__.py", "");
    kit.put("pkg/run.py", "total = sum(i * i for i in range(6000000))\nprint('total', total)\n");
    let m = kit.start(json!({ "repoId": kit.id(), "language": "python", "mode": "profile", "program": "pkg.run", "module": true })).await;
    let info = kit.wait_state(&m, "ended").await;
    assert_eq!(info["exitCode"], 0);
    assert!(kit.output(&m, "stdout").contains("total"));
    assert!(kit.ok("debug.profile", json!({ "repoId": kit.id(), "id": m })).await["profile"]["samples"].as_u64().unwrap() > 0);
}

#[tokio::test]
async fn java_profile() {
    need!("java", "javac", "jfr");
    let kit = Kit::new().await;
    kit.put(
        "src/com/shop/Work.java",
        "package com.shop;\n\npublic class Work {\n    static long spin(long ms) {\n        long end = System.currentTimeMillis() + ms;\n        long x = 0;\n        while (System.currentTimeMillis() < end) { x += Math.sqrt(x + 1); }\n        return x;\n    }\n\n    static long hot() { return spin(3000); }\n\n    static long cold() { return spin(200); }\n\n    public static void main(String[] args) {\n        hot();\n        cold();\n        System.out.println(\"done\");\n    }\n}\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "java", "mode": "profile", "program": "com.shop.Work" })).await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0, "{info}\n{}{}", kit.output(&id, "stdout"), kit.output(&id, "stderr"));
    assert!(kit.output(&id, "stdout").contains("done"));
    let p = kit.ok("debug.profile", json!({ "repoId": kit.id(), "id": id })).await;
    let profile = &p["profile"];
    assert_eq!((profile["language"].as_str(), profile["unit"].as_str()), (Some("java"), Some("samples")));
    assert!(!profile.to_string().contains(kit.root().to_str().unwrap()), "repo paths only");
    // JFR samples a short run only a few times, and on some JVMs of macOS not at all: the tree is
    // checked when it has samples.
    if profile["samples"].as_u64().unwrap() == 0 {
        eprintln!("JFR took no sample of this run: the tree is not checked");
        return;
    }
    let hot = find(&profile["root"], "Work.hot").expect("hot is in the profile");
    assert_eq!(hot["file"], "src/com/shop/Work.java");
    assert_eq!(hot["line"], 11);
    let cold = find(&profile["root"], "Work.cold").map_or(0.0, |c| c["total"].as_f64().unwrap());
    assert!(hot["total"].as_f64().unwrap() >= cold);
}
