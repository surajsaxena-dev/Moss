//! The debugger of Java: a real JVM (JDWP), a real `javac`, and the build of a folder with no
//! build tool.

mod common;
use common::{Kit, var};
use serde_json::json;

const APP: &str = "package com.shop;\n\npublic class App {\n    static int total;\n    int count = 3;\n\n    static int add(int a, int b) {\n        int sum = a + b;\n        return sum;\n    }\n\n    public static void main(String[] args) {\n        String name = \"A-17\";\n        int[] xs = {1, 2, 3};\n        for (int i = 0; i < xs.length; i++) {\n            total = add(total, xs[i]);\n        }\n        System.out.println(\"total \" + total + \" \" + name);\n    }\n}\n";
const FILE: &str = "src/com/shop/App.java";

#[tokio::test]
async fn breakpoint_stack_variables_evaluate_step_continue() {
    need!("java", "javac");
    let kit = Kit::new().await;
    kit.put(FILE, APP);
    let t = kit.ok("debug.targets", json!({ "repoId": kit.id() })).await;
    assert!(t["targets"].as_array().unwrap().iter().any(|x| x["language"] == "java" && x["program"] == "com.shop.App" && x["label"] == FILE));
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "java", "mode": "debug", "program": "com.shop.App",
            "breakpoints": { FILE: [{ "line": 8 }] },
        }))
        .await;
    // The build comes first: a state "building" or later is in the events.
    let pause = kit.wait_pause(&id, 1).await;
    assert_eq!(pause["reason"], "breakpoint");
    assert_eq!((pause["file"].as_str(), pause["line"].as_i64()), (Some(FILE), Some(8)), "{pause}");
    assert_eq!(var(&pause["values"], "a")["value"], "0");
    assert_eq!(var(&pause["values"], "b")["value"], "1");
    assert_eq!(var(&pause["values"], "b")["type"], "int");
    let info = kit.wait_state(&id, "paused").await;
    let thread = info["pausedThread"].as_i64().unwrap();
    assert!(kit.run_events(&id).iter().any(|d| d["event"]["type"] == "state" && d["event"]["info"]["state"] == "building"));
    assert!(kit.output(&id, "console").contains("Compiling with javac"));

    let stack = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": thread })).await;
    let frames = stack["frames"].as_array().unwrap();
    assert_eq!((frames[0]["name"].as_str(), frames[0]["file"].as_str(), frames[0]["line"].as_i64()), (Some("App.add"), Some(FILE), Some(8)));
    assert_eq!((frames[1]["name"].as_str(), frames[1]["line"].as_i64()), (Some("App.main"), Some(16)));
    assert!(!stack.to_string().contains(kit.root().to_str().unwrap()), "no absolute path");

    // The values of main: strings, arrays, static fields.
    let main_frame = frames[1]["id"].as_i64().unwrap();
    let eval = |expr: &'static str, frame: i64| {
        let kit = &kit;
        let id = id.clone();
        async move { kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame, "expression": expr })).await["variable"].clone() }
    };
    assert_eq!(eval("xs[1]", main_frame).await["value"], "2");
    assert_eq!(eval("xs.length", main_frame).await["value"], "3");
    assert_eq!(eval("name", main_frame).await["value"], "\"A-17\"");
    assert_eq!(eval("name", main_frame).await["type"], "java.lang.String");
    assert_eq!(eval("total", main_frame).await["value"], "0");
    assert_eq!(eval("i < 2 && xs[0] == 1", main_frame).await["value"], "true");
    assert_eq!(eval("name == \"A-17\"", main_frame).await["value"], "true");
    let xs = eval("xs", main_frame).await;
    assert_eq!(xs["value"], "int[3]");
    let items = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": xs["ref"] })).await;
    assert_eq!(items["variables"][2], json!({ "name": "[2]", "value": "3", "type": "int", "ref": 0 }));
    // Moss calls no method, so an expression with a call is refused with the help text.
    let e = kit.call("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": main_frame, "expression": "name.length()" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    assert!(e.message.contains("calls no method"));
    let e = kit.call("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": main_frame, "expression": "nope" })).await.unwrap_err();
    assert!(e.message.contains("does not know the name"), "{e}");
    // The scopes: locals, and no "this" in a static method.
    let scopes = kit.ok("debug.scopes", json!({ "repoId": kit.id(), "id": id, "frameId": main_frame })).await;
    assert_eq!(scopes["scopes"].as_array().unwrap().len(), 1);
    let locals = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": scopes["scopes"][0]["ref"] })).await;
    assert_eq!(var(&locals["variables"], "i")["value"], "0");
    assert_eq!(var(&locals["variables"], "xs")["type"], "int[]");
    // Threads: main is paused.
    let threads = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(threads["threads"].as_array().unwrap().iter().any(|t| t["name"] == "main" && t["state"] == "paused"), "{threads}");

    kit.control(&id, "next").await;
    let p2 = kit.wait_pause(&id, 2).await;
    assert_eq!((p2["reason"].as_str(), p2["line"].as_i64()), (Some("step"), Some(9)), "{p2}");
    assert_eq!(var(&p2["values"], "sum")["value"], "1");
    kit.control(&id, "stepOut").await;
    let p3 = kit.wait_pause(&id, 3).await;
    assert_eq!((p3["reason"].as_str(), p3["frames"][0]["name"].as_str()), (Some("step"), Some("App.main")), "{p3}");
    // Remove the breakpoint and let the program end.
    kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": FILE, "breakpoints": [] })).await;
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0, "{info}\n{}", kit.output(&id, "stderr"));
    assert!(kit.output(&id, "stdout").contains("total 6 A-17"), "{}", kit.output(&id, "stdout"));
    // The classes went to the data folder of Enigma, not into the project.
    assert!(!kit.path("src/com/shop/App.class").exists());
    assert!(std::fs::read_dir(kit.root()).unwrap().all(|e| e.unwrap().file_name() == "src"));
}

#[tokio::test]
async fn conditions_log_points_and_lines_without_code() {
    need!("java", "javac");
    let kit = Kit::new().await;
    kit.put(FILE, APP);
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "java", "mode": "debug", "program": "com.shop.App",
            // Line 7 has no code: the breakpoint goes to line 8. The log point prints and goes on.
            "breakpoints": { FILE: [{ "line": 7, "condition": "b == 3" }, { "line": 16, "logMessage": "i={i} total={total} name={name}" }] },
        }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!((p["line"].as_i64(), p["reason"].as_str()), (Some(8), Some("breakpoint")));
    assert_eq!(var(&p["values"], "b")["value"], "3");
    assert_eq!(var(&p["values"], "a")["value"], "3");
    // The reply of debug.breakpoints tells where the breakpoint really is, and why one is refused.
    let r = kit
        .ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": FILE, "breakpoints": [
            { "line": 7 }, { "line": 8, "condition": "a +" }, { "line": 99 }, { "line": 16, "logMessage": "x={a b}" },
        ] }))
        .await;
    let b = &r["breakpoints"];
    assert_eq!((b[0]["line"].as_i64(), b[0]["verified"].as_bool()), (Some(8), Some(true)));
    assert_eq!(b[1]["verified"], false);
    assert!(b[1]["message"].as_str().unwrap().contains("condition"));
    assert_eq!(b[2]["verified"], false);
    assert_eq!(b[2]["message"], "This line has no code.");
    assert_eq!(b[3]["verified"], false);
    kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": FILE, "breakpoints": [] })).await;
    kit.control(&id, "continue").await;
    kit.wait_state(&id, "ended").await;
    let console = kit.output(&id, "console");
    assert!(console.contains("i=0 total=0 name=A-17") && console.contains("i=1 total=1") , "{console}");
    // A bad path is refused.
    let e = kit.call("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "../x.java", "breakpoints": [] })).await.unwrap_err();
    assert_eq!(e.code, "E_PATH");
}

#[tokio::test]
async fn exceptions_entry_this_and_objects() {
    need!("java", "javac");
    let kit = Kit::new().await;
    kit.put(
        "Boom.java",
        "import java.util.*;\n\npublic class Boom {\n    enum Kind { SMALL, BIG }\n    static class Item { String id; double price; Kind kind; Item(String id, double price, Kind kind) { this.id = id; this.price = price; this.kind = kind; } }\n    private final List<Item> items = new ArrayList<>();\n    private Integer boxed = 42;\n\n    void run() {\n        items.add(new Item(\"A-1\", 9.5, Kind.BIG));\n        Item first = items.get(0);\n        check(first.price);\n    }\n\n    void check(double p) {\n        if (p > 5) throw new IllegalStateException(\"too big: \" + p);\n    }\n\n    public static void main(String[] args) {\n        new Boom().run();\n    }\n}\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "java", "mode": "debug", "program": "Boom", "stopOnEntry": true })).await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!(p["reason"], "entry");
    assert_eq!((p["file"].as_str(), p["line"].as_i64()), (Some("Boom.java"), Some(20)));
    kit.ok("debug.exceptions", json!({ "repoId": kit.id(), "id": id, "mode": "all" })).await;
    // A step in the middle: stop at the line in run() where the item is read.
    kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": "Boom.java", "breakpoints": [{ "line": 12 }] })).await;
    kit.control(&id, "continue").await;
    let p = kit.wait_pause(&id, 2).await;
    assert_eq!((p["reason"].as_str(), p["line"].as_i64()), (Some("breakpoint"), Some(12)), "{p}");
    let thread = p["threadId"].as_i64().unwrap();
    let stack = kit.ok("debug.stack", json!({ "repoId": kit.id(), "id": id, "threadId": thread })).await;
    let frame = stack["frames"][0]["id"].as_i64().unwrap();
    let scopes = kit.ok("debug.scopes", json!({ "repoId": kit.id(), "id": id, "frameId": frame })).await;
    // This: the fields of the object, with a boxed Integer shown as its value, and a list.
    let this = scopes["scopes"].as_array().unwrap().iter().find(|s| s["name"] == "this").unwrap();
    let fields = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": this["ref"] })).await;
    assert_eq!(var(&fields["variables"], "boxed")["value"], "42");
    assert_eq!(var(&fields["variables"], "boxed")["type"], "java.lang.Integer");
    assert_eq!(var(&fields["variables"], "items")["type"], "java.util.ArrayList");
    let ev = |expr: &'static str| {
        let (kit, id) = (&kit, id.clone());
        async move { kit.ok("debug.evaluate", json!({ "repoId": kit.id(), "id": id, "frameId": frame, "expression": expr })).await["variable"].clone() }
    };
    assert_eq!(ev("first.id").await["value"], "\"A-1\"");
    assert_eq!(ev("first.price").await["value"], "9.5");
    assert_eq!(ev("first.kind").await["value"], "BIG");
    assert_eq!(ev("this.boxed").await["value"], "42");
    assert_eq!(ev("first.price > 5").await["value"], "true");
    assert_eq!(ev("first == null").await["value"], "false");
    let first = ev("first").await;
    let item_fields = kit.ok("debug.variables", json!({ "repoId": kit.id(), "id": id, "ref": first["ref"] })).await;
    assert_eq!(var(&item_fields["variables"], "price")["value"], "9.5");
    // Pause on the exception, in the code of the project.
    kit.control(&id, "continue").await;
    let p = kit.wait_pause(&id, 3).await;
    assert_eq!(p["reason"], "exception");
    assert_eq!(p["text"], "java.lang.IllegalStateException: too big: 9.5");
    assert_eq!((p["file"].as_str(), p["line"].as_i64()), (Some("Boom.java"), Some(16)));
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 1);
    assert!(kit.output(&id, "stderr").contains("too big: 9.5"));
}

#[tokio::test]
async fn watch_mode_finds_a_deadlock_of_monitors() {
    need!("java", "javac");
    let kit = Kit::new().await;
    kit.put(
        "Dead.java",
        "public class Dead {\n    static final Object A = new Object();\n    static final Object B = new Object();\n\n    static void sleep(long ms) { try { Thread.sleep(ms); } catch (InterruptedException e) { } }\n\n    public static void main(String[] args) throws Exception {\n        Thread one = new Thread(() -> { synchronized (A) { sleep(300); synchronized (B) { } } }, \"one\");\n        Thread two = new Thread(() -> { synchronized (B) { sleep(300); synchronized (A) { } } }, \"two\");\n        one.setDaemon(true);\n        two.setDaemon(true);\n        one.start();\n        two.start();\n        Thread.sleep(60000);\n    }\n}\n",
    );
    let id = kit.start(json!({ "repoId": kit.id(), "language": "java", "mode": "watch", "program": "Dead" })).await;
    let end = std::time::Instant::now() + std::time::Duration::from_secs(30);
    let d = loop {
        if let Some(d) = kit.run_events(&id).into_iter().find(|d| d["event"]["type"] == "deadlock") {
            break d["event"]["deadlock"].clone();
        }
        assert!(std::time::Instant::now() < end, "no deadlock seen");
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    };
    let cycle = d["cycle"].as_array().unwrap();
    assert_eq!(cycle.len(), 2);
    let names: Vec<&str> = cycle.iter().map(|l| l["thread"].as_str().unwrap()).collect();
    assert!(names.contains(&"one") && names.contains(&"two"), "{names:?}");
    assert!(cycle.iter().all(|l| l["file"] == "Dead.java" && l["line"].as_i64().unwrap() >= 8), "{cycle:?}");
    assert!(cycle[0]["waitsFor"].as_str().unwrap().starts_with("the monitor of java.lang.Object@"));
    // The call finds it too, and the same deadlock is told once.
    let r = kit.ok("debug.deadlocks", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(r["deadlocks"].as_array().unwrap().len(), 1);
    let threads = kit.ok("debug.threads", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(threads["threads"].as_array().unwrap().iter().filter(|t| t["state"] == "blocked").count() >= 2, "{threads}");
    let m = kit.ok("debug.metrics", json!({ "repoId": kit.id(), "id": id })).await;
    assert!(m["metrics"]["threads"].as_f64().unwrap() >= 3.0);
    kit.ok("debug.stop", json!({ "repoId": kit.id(), "id": id })).await;
    assert_eq!(kit.info(&id).await["state"], "ended");
    assert_eq!(kit.run_events(&id).iter().filter(|d| d["event"]["type"] == "deadlock").count(), 1);
}

#[tokio::test]
async fn refusals() {
    need!("java", "javac");
    let kit = Kit::new().await;
    kit.put(FILE, APP);
    let base = json!({ "repoId": kit.id(), "language": "java", "mode": "debug" });
    let with = |program: &str| {
        let mut a = base.clone();
        a["program"] = json!(program);
        a
    };
    // A main class is a name, never a command.
    for bad in ["com.shop.App; rm -rf /", "-jar x.jar", "com..App", "../x"] {
        assert_eq!(kit.call("debug.start", with(bad)).await.unwrap_err().code, "E_INVALID", "{bad}");
    }
    // A class that is not in the project: the run starts, and ends with the reason.
    let id = kit.start(with("com.shop.Missing")).await;
    let info = kit.wait_state(&id, "ended").await;
    assert!(info["message"].as_str().unwrap().contains("no main class com.shop.Missing"), "{info}");
    // A build that fails ends the run with the reason, and the compiler's output.
    kit.put("src/Broken.java", "public class Broken { void f( { } }\n");
    let id = kit.start(with("com.shop.App")).await;
    let info = kit.wait_state(&id, "ended").await;
    assert!(info["message"].as_str().unwrap().contains("The build failed"), "{info}");
    assert!(kit.output(&id, "stderr").contains("Broken.java"), "{}", kit.output(&id, "stderr"));
}

#[tokio::test]
async fn a_gradle_project_builds_offline_and_runs() {
    need!("java", "gradle");
    let kit = Kit::new().await;
    kit.put("build.gradle", "plugins { id 'java' }\n");
    kit.put("settings.gradle", "rootProject.name = 'shop'\n");
    // No daemon stays on this computer after the test.
    kit.put("gradle.properties", "org.gradle.daemon=false\n");
    kit.put("src/main/java/com/shop/App.java", APP);
    let t = kit.ok("debug.targets", json!({ "repoId": kit.id() })).await;
    let target = t["targets"].as_array().unwrap().iter().find(|x| x["language"] == "java").unwrap().clone();
    assert_eq!((target["program"].as_str(), target["project"].as_str()), (Some("com.shop.App"), Some("")));
    let path = "src/main/java/com/shop/App.java";
    let id = kit
        .start(json!({
            "repoId": kit.id(), "language": "java", "mode": "debug", "program": "com.shop.App", "project": "",
            "breakpoints": { path: [{ "line": 8 }] },
        }))
        .await;
    let p = kit.wait_pause(&id, 1).await;
    assert_eq!((p["file"].as_str(), p["line"].as_i64()), (Some(path), Some(8)), "{p}\n{}{}", kit.output(&id, "stdout"), kit.output(&id, "stderr"));
    assert!(kit.output(&id, "console").contains("Building with Gradle (offline)"));
    assert!(kit.output(&id, "console").contains("Reading the classpath"));
    kit.ok("debug.breakpoints", json!({ "repoId": kit.id(), "id": id, "path": path, "breakpoints": [] })).await;
    kit.control(&id, "continue").await;
    let info = kit.wait_state(&id, "ended").await;
    assert_eq!(info["exitCode"], 0);
    assert!(kit.output(&id, "stdout").contains("total 6 A-17"));
    // Gradle wrote its build folder in the project, as the build of the project does.
    assert!(kit.path("build/classes/java/main/com/shop/App.class").exists());
}
