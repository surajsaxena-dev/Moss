//! The files that a request sends (`files.rs`): a file of the project, a file outside of it after your
//! consent, the file chooser, the limits, and the end of a consent.

use crate::Vault;
use crate::testkit::{Kit, TestServer};
use enigma_core::EngineError;
use serde_json::{Value, json};
use std::path::PathBuf;

async fn ready() -> (Kit, TestServer) {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    kit.call("net.allow", json!({ "repoId": kit.id(), "host": server.origin(), "secrets": ["shop.token"] })).await.unwrap();
    (kit, server)
}

async fn post(kit: &Kit, server: &TestServer, pieces: Value) -> Result<Value, EngineError> {
    let url = format!("{}/size", server.origin());
    kit.call("net.send", json!({ "method": "POST", "repoId": kit.id(), "url": url, "pieces": pieces })).await
}

/// A file in the home folder of the kit, outside the project.
fn outside(kit: &Kit, name: &str, bytes: &[u8]) -> PathBuf {
    let path = kit.core.home.join(name);
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, bytes).unwrap();
    path
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_the_texts_and_the_files_of_the_project_as_one_body() {
    let (kit, server) = ready().await;
    kit.vault.set("shop.token", b"tok_live_9f8e7d6c5b4a3210").unwrap();
    std::fs::write(kit.repo.root.join("pic.bin"), [0u8, 159, 146, 150, 13, 10]).unwrap();
    let r = post(&kit, &server, json!([{ "text": "a={{secret:shop.token}};" }, { "file": "pic.bin" }, { "text": ";end" }])).await.unwrap();
    assert_eq!(r["status"], 200);
    let mut want = b"a=tok_live_9f8e7d6c5b4a3210;".to_vec();
    want.extend_from_slice(&[0u8, 159, 146, 150, 13, 10]);
    want.extend_from_slice(b";end");
    assert_eq!(server.last().body, want, "the bytes of the file go as they are");
    assert_eq!(kit.host.dialogs().len(), 1, "a file of the project asks nothing");
    // A secret's place in a file is no place: the file goes as it is.
    std::fs::write(kit.repo.root.join("t.txt"), "{{secret:shop.token}}").unwrap();
    post(&kit, &server, json!([{ "file": "t.txt" }])).await.unwrap();
    assert_eq!(server.last().text(), "{{secret:shop.token}}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_file_outside_the_project_goes_only_after_your_consent() {
    let (kit, server) = ready().await;
    let file = outside(&kit, "Documents/data.json", b"{\"a\":1}");
    let denied = post(&kit, &server, json!([{ "file": "~/Documents/data.json" }])).await.unwrap_err();
    assert_eq!(denied.code, "E_DENIED");
    assert_eq!(denied.details.unwrap(), json!({ "consent": "needed", "file": "~/Documents/data.json", "repoId": kit.id() }));
    let stat = |path: &str| kit.call("net.file.stat", json!({ "repoId": kit.id(), "path": path }));
    assert_eq!(stat("~/Documents/data.json").await.unwrap(), json!({ "state": "ask", "path": "~/Documents/data.json" }), "its size stays in Enigma");
    assert_eq!(server.hits(), 0);

    // A no is no consent.
    kit.host.allow.store(false, std::sync::atomic::Ordering::SeqCst);
    let no = kit.call("net.file.allow", json!({ "repoId": kit.id(), "path": "~/Documents/data.json" })).await.unwrap_err();
    assert_eq!(no.code, "E_CONFIRM_DENIED");
    assert!(post(&kit, &server, json!([{ "file": "~/Documents/data.json" }])).await.is_err());

    kit.host.allow.store(true, std::sync::atomic::Ordering::SeqCst);
    let yes = kit.call("net.file.allow", json!({ "repoId": kit.id(), "path": file })).await.unwrap();
    assert_eq!(yes["file"], json!({ "path": "~/Documents/data.json", "name": "data.json", "bytes": 7, "inRepo": false }));
    let dialog = kit.host.dialogs().pop().unwrap();
    assert!(dialog.message.contains("/Documents/data.json (7 bytes)"), "{}", dialog.message);
    post(&kit, &server, json!([{ "file": "~/Documents/data.json" }])).await.unwrap();
    assert_eq!(server.last().text(), "{\"a\":1}");
    assert_eq!(stat("~/Documents/data.json").await.unwrap()["file"]["bytes"], 7);

    // A link in the project is no way around: it counts as the file that it points to.
    let other = outside(&kit, "other.txt", b"x");
    std::os::unix::fs::symlink(&other, kit.repo.root.join("link.txt")).unwrap();
    assert!(post(&kit, &server, json!([{ "file": "link.txt" }])).await.is_err());

    // You take it back.
    let list = kit.call("net.file.list", json!({ "repoId": kit.id() })).await.unwrap();
    assert_eq!(list["files"][0]["path"], "~/Documents/data.json");
    let gone = kit.call("net.file.forget", json!({ "repoId": kit.id(), "path": "~/Documents/data.json" })).await.unwrap();
    assert_eq!(gone["forgotten"], true);
    assert_eq!(post(&kit, &server, json!([{ "file": "~/Documents/data.json" }])).await.unwrap_err().code, "E_DENIED");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_file_that_you_choose_is_allowed_for_this_project() {
    let (kit, server) = ready().await;
    let pick = || kit.call("net.file.pick", json!({ "repoId": kit.id() }));
    assert_eq!(pick().await.unwrap(), json!({ "file": null }), "you pressed Cancel");
    *kit.host.chosen.lock().unwrap() = Some(outside(&kit, "photo one.png", b"png"));
    assert_eq!(pick().await.unwrap()["file"]["path"], "~/photo one.png");
    post(&kit, &server, json!([{ "file": "~/photo one.png" }])).await.unwrap();
    assert_eq!(server.last().text(), "png");
    // A file of the project gets its short path and needs no consent.
    std::fs::write(kit.repo.root.join("in.txt"), "in").unwrap();
    *kit.host.chosen.lock().unwrap() = Some(kit.repo.root.join("in.txt"));
    assert_eq!(pick().await.unwrap()["file"], json!({ "path": "in.txt", "name": "in.txt", "bytes": 2, "inRepo": true }));
    let list = kit.call("net.file.list", json!({ "repoId": kit.id() })).await.unwrap();
    assert_eq!(list["files"].as_array().unwrap().len(), 1);

    // The consent is for this project only, and it stays after a restart.
    let more = tempfile::tempdir().unwrap();
    let (second, _) = kit.core.repos.mount(more.path()).unwrap();
    let url = format!("{}/size", server.origin());
    kit.call("net.allow", json!({ "repoId": second.id, "host": server.origin(), "secrets": [] })).await.unwrap();
    let e = kit
        .call("net.send", json!({ "method": "PUT", "repoId": second.id, "url": url, "pieces": [{ "file": "~/photo one.png" }] }))
        .await
        .unwrap_err();
    assert_eq!(e.details.unwrap()["repoId"], second.id);
    let again = crate::files::Files::load(&kit.core);
    assert_eq!(again.list(kit.id()).len(), 1);
    again.delete_repo(kit.id());
    assert_eq!(crate::files::Files::load(&kit.core).list(kit.id()).len(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_a_missing_file_a_folder_and_too_much() {
    let (kit, server) = ready().await;
    let missing = post(&kit, &server, json!([{ "file": "none.txt" }])).await.unwrap_err();
    assert_eq!(missing.code, "E_NOT_FOUND");
    assert_eq!(missing.details.unwrap()["file"], "none.txt");
    std::fs::create_dir(kit.repo.root.join("dir")).unwrap();
    for bad in ["dir", "", "../x"] {
        assert!(post(&kit, &server, json!([{ "file": bad }])).await.is_err(), "{bad}");
    }
    let big = std::fs::File::create(kit.repo.root.join("big.bin")).unwrap();
    big.set_len(crate::files::MAX_FILE_BYTES - 4).unwrap();
    std::fs::write(kit.repo.root.join("ten.txt"), "0123456789").unwrap();
    let much = post(&kit, &server, json!([{ "file": "big.bin" }, { "file": "ten.txt" }])).await.unwrap_err();
    assert_eq!(much.code, "E_LIMIT");
    let two = kit
        .call("net.send", json!({ "method": "POST", "repoId": kit.id(), "url": server.origin(), "body": "x", "pieces": [] }))
        .await
        .unwrap_err();
    assert_eq!(two.code, "E_INVALID");
    assert_eq!(server.hits(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_a_file_larger_than_the_text_limit() {
    let (kit, server) = ready().await;
    let big = std::fs::File::create(kit.repo.root.join("big.bin")).unwrap();
    big.set_len(12 * 1024 * 1024).unwrap();
    let r = post(&kit, &server, json!([{ "file": "big.bin" }])).await.unwrap();
    assert_eq!(r["body"], (12 * 1024 * 1024).to_string());
}
