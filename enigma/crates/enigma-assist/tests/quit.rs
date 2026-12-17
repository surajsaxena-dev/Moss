//! Moss quits: the turns end, and so does every program of an assistant.
//!
//! This test has a file of its own, so it runs in a process of its own. The quit stops every
//! program of an assistant that the process started (`util::kill_tracked`): Moss.app and the dev
//! server have one engine each, but the tests of one file run side by side in one process, and the
//! quit would stop their programs too.

mod common;

use common::*;
use serde_json::{Value, json};

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn when_moss_quits_the_turns_and_their_programs_end() {
    let mut kit = Kit::new().await;
    kit.allow_claude();
    let mut s = script(models());
    s["steps"] = json!([{ "say": "Working" }, { "wait_interrupt": true }]);
    kit.set_script(s);
    let session = kit.session(json!({})).await;
    kit.ok("assist.send", json!({ "sessionId": session, "text": "long" })).await;
    kit.next_kind(&session, "text").await;
    let pid = kit.log().iter().find_map(|l| l.get("pid").and_then(Value::as_i64)).unwrap() as i32;
    // SAFETY: signal 0 only asks whether the process is there.
    assert_eq!(unsafe { libc_kill(pid, 0) }, 0, "the fake runs");
    kit.core.shutdown(std::time::Duration::from_secs(10)).await;
    // The program is gone (a zombie that is not reaped yet does not count: wait a little).
    let mut gone = false;
    for _ in 0..60 {
        if unsafe { libc_kill(pid, 0) } != 0 {
            gone = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    }
    assert!(gone, "the program of the assistant outlived Moss");
    let got = kit.ok("assist.session.get", json!({ "sessionId": session })).await;
    assert_eq!(got["session"]["state"], "idle");
}

unsafe extern "C" {
    #[link_name = "kill"]
    fn libc_kill(pid: i32, sig: i32) -> i32;
}
