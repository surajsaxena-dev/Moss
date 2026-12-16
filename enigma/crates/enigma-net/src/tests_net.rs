//! The calls `net.allow`, `net.hosts`, `net.revoke` and `net.send`, with a web server on 127.0.0.1.
//!
//! A local server answers each request: never the network. The tests check the
//! consent of each host, the secrets that only a consent names, the masks in the
//! answer, the timings, the limits, the redirects that Enigma does not follow, the
//! cookies that it does not keep, the cut at 10 MB, binary answers in base64, gzip,
//! the end of a consent, and the logs with no secret.

use crate::mask::MASK;
use crate::testkit::{Kit, TestServer};
use crate::vault::Vault;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use serde_json::{Value, json};
use std::time::Duration;

const TOKEN: &str = "tok_live_9f8e7d6c5b4a3210";
const OTHER: &str = "key_live_ABCDEF123456";

async fn send(kit: &Kit, url: &str, extra: Value) -> Result<Value, enigma_core::EngineError> {
    let mut a = json!({ "method": "GET", "repoId": kit.id(), "url": url });
    if let Value::Object(m) = extra {
        for (k, v) in m {
            a[k] = v;
        }
    }
    kit.call("net.send", a).await
}

async fn allow(kit: &Kit, host: &str, secrets: &[&str]) -> Value {
    kit.call("net.allow", json!({ "repoId": kit.id(), "host": host, "secrets": secrets })).await.unwrap()
}

fn body_json(r: &Value) -> Value {
    serde_json::from_str(r["body"].as_str().unwrap()).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_only_to_a_host_that_you_allowed_after_a_dialog() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    let denied = send(&kit, &format!("{origin}/echo"), json!({})).await.unwrap_err();
    assert_eq!(denied.code, "E_DENIED");
    assert_eq!(denied.details.unwrap(), json!({ "consent": "needed", "host": origin, "repoId": kit.id(), "secrets": [] }));
    assert_eq!(server.hits(), 0, "no request went out without the consent");

    let allowed = allow(&kit, &origin, &[]).await;
    let name = kit.repo.name.clone();
    assert_eq!(allowed["changed"], true);
    assert_eq!(allowed["consent"]["app"], "moss");
    assert_eq!(allowed["consent"]["repoId"], kit.id());
    assert_eq!(allowed["consent"]["repoName"], name.as_str());
    assert_eq!(allowed["consent"]["host"], origin.as_str());
    assert_eq!(allowed["consent"]["label"], origin.as_str());
    assert_eq!(allowed["consent"]["secrets"], json!([]));
    let dialogs = kit.host.dialogs();
    assert_eq!(dialogs.len(), 1);
    assert_eq!((dialogs[0].title.as_str(), dialogs[0].action.as_str()), ("Allow web requests", "Allow"));
    assert!(dialogs[0].message.contains(&format!("Allow Moss to send web requests to {origin} for the repo {name}?")));
    assert!(dialogs[0].message.contains("It may use no secret with this host."));

    let r = send(&kit, &format!("{origin}/echo?page=2"), json!({})).await.unwrap();
    assert_eq!(r["status"], 200);
    assert_eq!(body_json(&r)["method"], "GET");
    assert_eq!(body_json(&r)["url"], "/echo?page=2");
    // The same consent again: nothing changes, so no dialog.
    let same = allow(&kit, &origin, &[]).await;
    assert_eq!(same["changed"], false);
    assert_eq!(kit.host.dialogs().len(), 1);
    // Another name of the same server is another host.
    let port = server.addr.port();
    let other = send(&kit, &format!("http://localhost:{port}/echo"), json!({})).await.unwrap_err();
    assert_eq!(other.details.unwrap()["host"], format!("http://localhost:{port}"));
    let event = kit.event("net.changed").await.unwrap();
    assert_eq!(event, json!({ "app": "moss", "host": origin, "repoId": kit.id(), "action": "allowed" }));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_no_in_the_dialog_gives_no_consent() {
    let kit = Kit::new().await;
    kit.host.allow.store(false, std::sync::atomic::Ordering::SeqCst);
    let e = kit.call("net.allow", json!({ "repoId": kit.id(), "host": "http://127.0.0.1:9", "secrets": [] })).await.unwrap_err();
    assert_eq!(e.code, "E_CONFIRM_DENIED");
    assert_eq!(kit.call("net.hosts", json!({})).await.unwrap()["hosts"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn puts_in_a_secret_only_when_the_consent_names_it_and_the_answer_hides_it() {
    let kit = Kit::new().await;
    kit.vault.set("shop.token", TOKEN.as_bytes()).unwrap();
    kit.vault.set("other.key", OTHER.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    let args = json!({
        "method": "POST",
        "headers": [["X-Token", "{{secret:shop.token}}"], ["Content-Type", "application/json"]],
        "body": "{\"token\":\"{{secret:shop.token}}\"}",
    });
    let url = format!("{origin}/echo?t={{{{secret:shop.token}}}}");
    let denied = send(&kit, &url, args.clone()).await.unwrap_err();
    assert_eq!(denied.code, "E_DENIED");
    assert_eq!(denied.details.unwrap(), json!({ "consent": "needed", "host": origin, "repoId": kit.id(), "secrets": ["shop.token"] }));
    assert_eq!(server.hits(), 0);
    allow(&kit, &origin, &[]).await;
    // The host is allowed, the secret is not.
    let half = send(&kit, &url, args.clone()).await.unwrap_err();
    assert_eq!(half.details.unwrap()["secrets"], json!(["shop.token"]));
    let more = allow(&kit, &origin, &["shop.token"]).await;
    assert_eq!(more["changed"], true);
    let dialogs = kit.host.dialogs();
    let last = dialogs.last().unwrap();
    assert!(last.message.contains(&format!("Allow Moss to use more secrets with {origin} for the repo {}?", kit.repo.name)));
    assert!(last.message.contains("shop.token"));
    // The dialog says who gets the value: the host, never the screens.
    assert!(last.message.contains(&format!("{origin} gets the value of each secret that a request names.")));

    let r = send(&kit, &url, args).await.unwrap();
    // The server got the value in the query, the header and the body.
    let got = server.last();
    assert_eq!(got.url, format!("/echo?t={TOKEN}"));
    assert_eq!(got.header("x-token"), Some(TOKEN));
    assert_eq!(got.text(), format!("{{\"token\":\"{TOKEN}\"}}"));
    // The screens get no value: not in the body, not in the headers.
    let text = r.to_string();
    assert!(!text.contains(TOKEN), "{text}");
    assert!(r["body"].as_str().unwrap().contains(MASK));
    let headers = r["headers"].as_array().unwrap();
    assert!(headers.iter().any(|h| h[0] == "x-echo" && h[1] == MASK));
    // The words of the status line are masked too.
    assert_eq!(r["statusText"], format!("OK {MASK}"));
    // A secret that the consent does not name.
    let other = send(&kit, &format!("{origin}/echo"), json!({ "headers": [["X-Key", "{{secret:other.key}}"]] })).await.unwrap_err();
    assert_eq!(other.details.unwrap(), json!({ "consent": "needed", "host": origin, "repoId": kit.id(), "secrets": ["other.key"] }));
    // A wrong form is an error, never plain text on the network.
    let hits = server.hits();
    for bad in ["{{ secret: shop.token }}", "{{secret:Shop}}", "{{SECRET:shop.token}}"] {
        let wrong = send(&kit, &format!("{origin}/echo"), json!({ "headers": [["X-Key", bad]] })).await.unwrap_err();
        assert_eq!(wrong.code, "E_INVALID", "{bad}");
    }
    assert_eq!(server.hits(), hits);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_in_the_consent_with_no_value_in_the_vault_is_not_found() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &["gone.key"]).await;
    let e = send(&kit, &format!("{origin}/echo"), json!({ "headers": [["X-Key", "{{secret:gone.key}}"]] })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    assert_eq!(e.details.unwrap(), json!({ "secret": "gone.key" }));
    // A secret that is too short to hide in the answer, before it sends.
    kit.vault.set("tiny.key", b"k7q2x").unwrap();
    allow(&kit, &origin, &["tiny.key"]).await;
    let hits = server.hits();
    let e = send(&kit, &format!("{origin}/echo"), json!({ "headers": [["X-Token", "{{secret:tiny.key}}"]] })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    assert_eq!(e.details.unwrap(), json!({ "secret": "tiny.key" }));
    assert!(e.message.contains("6 characters or more"));
    assert_eq!(server.hits(), hits);
}

#[tokio::test(flavor = "multi_thread")]
async fn hides_a_secret_of_the_user_part_also_in_the_basic_auth_that_it_builds_from_it() {
    let kit = Kit::new().await;
    kit.vault.set("shop.token", TOKEN.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &["shop.token"]).await;
    let r = send(&kit, &format!("http://alice:{{{{secret:shop.token}}}}@{}/echo", server.addr), json!({})).await.unwrap();
    let basic = STANDARD.encode(format!("alice:{TOKEN}"));
    // The server got the user and the secret as Basic auth, and no user part in the address.
    assert_eq!(server.last().header("authorization"), Some(format!("Basic {basic}").as_str()));
    assert_eq!(server.last().url, "/echo");
    // The answer echoes the header: the screens get no part of it.
    let body = r["body"].as_str().unwrap();
    assert!(!body.contains(TOKEN));
    assert!(!body.contains(&basic[4..basic.len() - 4]));
    assert_eq!(body_json(&r)["headers"]["authorization"], format!("Basic {MASK}"));
}

#[tokio::test(flavor = "multi_thread")]
async fn checks_a_host_before_a_consent_and_asks_nothing_for_a_refusal() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let cases: Vec<(String, &str, Vec<&str>)> = vec![
        // Secrets go only to https hosts and to this computer.
        ("http://api.example.invalid".into(), "E_DENIED", vec!["shop.token"]),
        // "Any address" is no host.
        ("http://0.0.0.0:8080".into(), "E_INVALID", vec![]),
        ("http://[::]:8080".into(), "E_INVALID", vec![]),
        (format!("{}/v1", server.origin()), "E_INVALID", vec![]),
        ("https://user:pw@api.shop.dev".into(), "E_INVALID", vec![]),
        ("ftp://api.shop.dev".into(), "E_INVALID", vec![]),
        // The metadata service of a cloud, by its IP address, and the ports of the VS Code servers.
        ("http://169.254.169.254".into(), "E_DENIED", vec![]),
        ("http://[fd00:ec2::254]".into(), "E_DENIED", vec![]),
        ("http://127.0.0.1:7340".into(), "E_DENIED", vec![]),
        ("http://localhost:7349".into(), "E_DENIED", vec![]),
    ];
    for (host, code, secrets) in cases {
        let e = kit.call("net.allow", json!({ "repoId": kit.id(), "host": host, "secrets": secrets })).await.unwrap_err();
        assert_eq!(e.code, code, "{host}");
    }
    // A bad secret name, too many secrets, a project that Enigma does not have, a wrong id, no project.
    let e = kit.call("net.allow", json!({ "repoId": kit.id(), "host": server.origin(), "secrets": ["Bad Name"] })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let many: Vec<String> = (0..21).map(|i| format!("s{i}")).collect();
    let e = kit.call("net.allow", json!({ "repoId": kit.id(), "host": server.origin(), "secrets": many })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.allow", json!({ "repoId": "r_nothere1", "host": server.origin(), "secrets": [] })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("net.allow", json!({ "repoId": "nope", "host": server.origin(), "secrets": [] })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.allow", json!({ "host": server.origin(), "secrets": [] })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    // Secrets are fine for https and for this computer.
    allow(&kit, "https://api.shop.dev", &["shop.token"]).await;
    // No check asked you, except the last one.
    assert_eq!(kit.host.dialogs().len(), 1);
    // The consent of a project that is not in the list: the call fails before a dialog.
    assert_eq!(kit.call("net.hosts", json!({ "repoId": "r_nothere1" })).await.unwrap()["hosts"], json!([]));
}

#[tokio::test(flavor = "multi_thread")]
async fn gives_the_timings_the_address_and_the_version_of_http() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let r = send(&kit, &format!("{origin}/slow?ms=80"), json!({})).await.unwrap();
    let t = &r["timings"];
    assert!(t["lookup"].is_null(), "an IP address needs no lookup");
    assert!(t["secure"].is_null(), "http has no secure link");
    assert!(t["connect"].as_f64().unwrap() >= 0.0);
    assert!(t["firstByte"].as_f64().unwrap() >= 70.0, "{t}");
    assert!(t["total"].as_f64().unwrap() >= t["firstByte"].as_f64().unwrap());
    assert_eq!(r["remoteAddress"], "127.0.0.1");
    assert_eq!(r["httpVersion"], "1.1");
    assert_eq!(r["body"], "slow");
    assert_eq!(r["statusText"], "OK");
    assert_eq!(r["bytes"], 4);
    assert_eq!(r["truncated"], false);
}

#[tokio::test(flavor = "multi_thread")]
async fn follows_no_redirect_keeps_no_cookie_and_sends_the_headers_in_order() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let hits = server.hits();
    let r = send(&kit, &format!("{origin}/redirect"), json!({})).await.unwrap();
    assert_eq!(r["status"], 302);
    assert!(r["headers"].as_array().unwrap().iter().any(|h| h[0] == "location" && h[1] == "/echo?from=redirect"));
    assert_eq!(server.hits(), hits + 1, "the redirect was not followed");
    // A cookie that the host sets does not come back.
    let c = send(&kit, &format!("{origin}/cookie"), json!({})).await.unwrap();
    assert!(c["headers"].as_array().unwrap().iter().any(|h| h[0] == "set-cookie"));
    send(&kit, &format!("{origin}/echo"), json!({})).await.unwrap();
    assert_eq!(server.last().header("cookie"), None);
    // The headers of the person go as they are; Moss sets the others.
    send(&kit, &format!("{origin}/echo"), json!({ "headers": [["X-One", "1"], ["X-One", "2"], ["Accept", "text/plain"]] })).await.unwrap();
    let got = server.last();
    assert_eq!(got.header("accept"), Some("text/plain"));
    assert_eq!(got.header("user-agent"), Some("Moss"));
    assert_eq!(got.header("connection"), Some("close"));
    assert_eq!(got.header("accept-encoding"), Some("gzip, deflate, br"));
    assert_eq!(got.headers.iter().filter(|(n, _)| n == "x-one").map(|(_, v)| v.as_str()).collect::<Vec<_>>(), vec!["1", "2"]);
    // An answer with two headers of one name gives both.
    let d = send(&kit, &format!("{origin}/dup"), json!({})).await.unwrap();
    let xa: Vec<&Value> = d["headers"].as_array().unwrap().iter().filter(|h| h[0] == "x-a").map(|h| &h[1]).collect();
    assert_eq!(xa, vec!["one", "two"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn cuts_an_answer_at_10_mb() {
    let kit = Kit::new().await;
    kit.vault.set("shop.token", TOKEN.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let r = send(&kit, &format!("{origin}/big"), json!({ "timeoutMs": 60_000 })).await.unwrap();
    assert_eq!(r["truncated"], true);
    assert_eq!(r["bytes"], 10 * 1024 * 1024);
    // The masks keep back a cut end that can start a form of a secret (a base64 form can start with "a").
    let len = r["body"].as_str().unwrap().len();
    assert!(len <= 10 * 1024 * 1024);
    assert!(len > 10 * 1024 * 1024 - 64, "{len}");
}

#[tokio::test(flavor = "multi_thread")]
async fn gives_a_binary_answer_as_base64_masked_and_text_that_is_not_utf8_as_base64() {
    let kit = Kit::new().await;
    kit.vault.set("shop.token", TOKEN.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &["shop.token"]).await;
    let r = send(&kit, &format!("{origin}/bin"), json!({ "method": "POST", "body": "key={{secret:shop.token}}" })).await.unwrap();
    assert!(r.get("body").is_none());
    let bytes = STANDARD.decode(r["bodyBase64"].as_str().unwrap()).unwrap();
    assert_eq!(&bytes[..4], &[0, 159, 146, 150]);
    assert!(!bytes.windows(TOKEN.len()).any(|w| w == TOKEN.as_bytes()));
    assert!(bytes.windows(MASK.len()).any(|w| w == MASK.as_bytes()));
    let latin = send(&kit, &format!("{origin}/latin"), json!({})).await.unwrap();
    assert_eq!(STANDARD.decode(latin["bodyBase64"].as_str().unwrap()).unwrap(), vec![0x63, 0x61, 0x66, 0xe9]);
    // A binary body goes as it is.
    let up = send(&kit, &format!("{origin}/echo"), json!({ "method": "PUT", "bodyBase64": STANDARD.encode("hello") })).await.unwrap();
    assert_eq!(body_json(&up)["body"], "hello");
    // An answer with no body has an empty text.
    let none = send(&kit, &format!("{origin}/nothing"), json!({})).await.unwrap();
    assert_eq!(none["status"], 404);
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_a_body_of_4_mb_and_refuses_a_body_of_more_than_5_mb() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let big = "b".repeat(4 * 1024 * 1024);
    let r = send(&kit, &format!("{origin}/size"), json!({ "method": "POST", "body": big })).await.unwrap();
    assert_eq!(r["body"], (4 * 1024 * 1024).to_string());
    let binary = send(&kit, &format!("{origin}/size"), json!({ "method": "POST", "bodyBase64": STANDARD.encode(vec![7u8; 3 * 1024 * 1024]) })).await.unwrap();
    assert_eq!(binary["body"], (3 * 1024 * 1024).to_string());
    let over = send(&kit, &format!("{origin}/size"), json!({ "method": "POST", "body": "c".repeat(5 * 1024 * 1024 + 1) })).await.unwrap_err();
    assert_eq!(over.code, "E_INVALID");
}

#[tokio::test(flavor = "multi_thread")]
async fn decodes_a_gzip_answer_itself_so_the_masks_see_the_text() {
    let kit = Kit::new().await;
    kit.vault.set("shop.token", TOKEN.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &["shop.token"]).await;
    let r = send(&kit, &format!("{origin}/gzip"), json!({ "headers": [["X-Token", "{{secret:shop.token}}"]] })).await.unwrap();
    assert_eq!(server.last().header("accept-encoding"), Some("gzip, deflate, br"));
    let body = r["body"].as_str().unwrap();
    assert!(!body.contains(TOKEN));
    assert_eq!(body_json(&r)["headers"]["x-token"], MASK);
    // The header of the answer stays, so Pulse can show it.
    assert!(r["headers"].as_array().unwrap().iter().any(|h| h[0] == "content-encoding" && h[1] == "gzip"));
    // A body that is not what its coding says.
    let bad = send(&kit, &format!("{origin}/badgzip"), json!({})).await.unwrap_err();
    assert_eq!(bad.code, "E_UNAVAILABLE");
    assert!(bad.message.contains("cannot decode"), "{}", bad.message);
}

#[tokio::test(flavor = "multi_thread")]
async fn refuses_the_headers_that_enigma_sets_itself_and_a_wrong_method_body_or_address() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    for name in ["Host", "Content-Length", "Transfer-Encoding", "Accept-Encoding", "Connection", "Upgrade", "Proxy-Authorization"] {
        let e = send(&kit, &format!("{origin}/echo"), json!({ "headers": [[name, "x"]] })).await.unwrap_err();
        assert_eq!(e.code, "E_INVALID", "{name}");
    }
    let e = send(&kit, &format!("{origin}/echo"), json!({ "method": "CONNECT" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, &format!("{origin}/echo"), json!({ "method": "GE T" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, &format!("{origin}/echo"), json!({ "body": "a", "bodyBase64": "YQ==" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, &format!("{origin}/echo"), json!({ "bodyBase64": "not base64!" })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, "ftp://127.0.0.1/x", json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, "http://{{secret:shop.token}}/x", json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, &format!("{origin}/echo"), json!({ "headers": [["X-A", "a\r\nX-B: b"]] })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = send(&kit, &format!("{origin}/echo"), json!({ "timeoutMs": 5 })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.send", json!({ "method": "GET", "url": format!("{origin}/echo") })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.send", json!({ "method": "GET", "url": format!("{origin}/echo"), "repoId": kit.id(), "extra": 1 })).await.unwrap_err();
    assert_eq!(e.code, "E_INVALID");
    let e = kit.call("net.send", json!({ "method": "GET", "url": format!("{origin}/echo"), "repoId": "r_nothere1" })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread")]
async fn limits_to_6_requests_at_the_same_time_and_120_in_each_minute() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let kit = std::sync::Arc::new(kit);
    let mut six = Vec::new();
    for _ in 0..6 {
        let (k, url) = (kit.clone(), format!("{origin}/hold"));
        six.push(tokio::spawn(async move { send(&k, &url, json!({})).await }));
    }
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    while server.held() < 6 {
        assert!(tokio::time::Instant::now() < until, "the six requests did not arrive");
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let seventh = send(&kit, &format!("{origin}/hold"), json!({})).await.unwrap_err();
    assert_eq!(seventh.code, "E_BUSY");
    server.release();
    for t in six {
        assert_eq!(t.await.unwrap().unwrap()["body"], "done");
    }
    // 6 in this minute so far: 114 more go, then the limit of each minute.
    for i in 0..114 {
        send(&kit, &format!("{origin}/echo"), json!({})).await.unwrap_or_else(|e| panic!("request {i}: {e}"));
    }
    let over = send(&kit, &format!("{origin}/echo"), json!({})).await.unwrap_err();
    assert_eq!(over.code, "E_BUSY");
    assert!(over.message.contains("in each minute"));
}

#[tokio::test(flavor = "multi_thread")]
async fn ends_a_consent_after_a_dialog_and_the_requests_that_run_stop() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &["gone.key"]).await;
    let hosts = kit.call("net.hosts", json!({})).await.unwrap();
    assert_eq!(hosts["hosts"].as_array().unwrap().len(), 1);
    assert_eq!(hosts["hosts"][0]["secrets"], json!(["gone.key"]));
    // Another app sees nothing of ours.
    assert_eq!(kit.call("net.hosts", json!({ "app": "burst" })).await.unwrap()["hosts"], json!([]));
    assert_eq!(kit.call("net.revoke", json!({ "host": origin, "app": "burst" })).await.unwrap_err().code, "E_DENIED");
    // A request that runs now stops when its consent ends.
    let kit = std::sync::Arc::new(kit);
    let running = {
        let (k, url) = (kit.clone(), format!("{origin}/hold"));
        tokio::spawn(async move { send(&k, &url, json!({})).await })
    };
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    while server.held() < 1 {
        assert!(tokio::time::Instant::now() < until);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let ended = kit.call("net.revoke", json!({ "host": origin, "repoId": kit.id() })).await.unwrap();
    assert_eq!(ended, json!({ "revoked": true }));
    let dialogs = kit.host.dialogs();
    let last = dialogs.last().unwrap();
    assert_eq!((last.title.as_str(), last.action.as_str()), ("End web requests", "End"));
    assert!(last.message.contains(&format!("End the web requests of Moss to {origin} for the repo {}?", kit.repo.name)));
    let e = running.await.unwrap().unwrap_err();
    assert_eq!(e.code, "E_CANCELLED");
    server.release();
    let denied = send(&kit, &format!("{origin}/echo"), json!({})).await.unwrap_err();
    assert_eq!(denied.details.unwrap()["consent"], "needed");
    // Nothing to end: no dialog.
    let asked = kit.host.dialogs().len();
    assert_eq!(kit.call("net.revoke", json!({ "host": origin })).await.unwrap(), json!({ "revoked": false }));
    assert_eq!(kit.host.dialogs().len(), asked);
    let mut ended_events = 0;
    for f in kit.events_now().await {
        if f.event == "net.changed" && f.data["action"] == "ended" {
            ended_events += 1;
        }
    }
    assert_eq!(ended_events, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_no_in_the_end_dialog_keeps_the_consent() {
    let kit = Kit::new().await;
    allow(&kit, "https://api.shop.dev", &[]).await;
    kit.host.allow.store(false, std::sync::atomic::Ordering::SeqCst);
    let e = kit.call("net.revoke", json!({ "host": "https://api.shop.dev", "repoId": kit.id() })).await.unwrap_err();
    assert_eq!(e.code, "E_CONFIRM_DENIED");
    assert_eq!(kit.call("net.hosts", json!({})).await.unwrap()["hosts"].as_array().unwrap().len(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn keeps_a_consent_to_its_project() {
    let kit = Kit::new().await;
    kit.vault.set("shop.token", TOKEN.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    let other_dir = tempfile::tempdir().unwrap();
    let cloned = other_dir.path().join("cloned");
    std::fs::create_dir(&cloned).unwrap();
    let (cloned_repo, _) = kit.core.repos.mount(&cloned).unwrap();
    allow(&kit, &origin, &["shop.token"]).await;
    let headers = json!({ "headers": [["X-Token", "{{secret:shop.token}}"]] });
    send(&kit, &format!("{origin}/echo"), headers.clone()).await.unwrap();
    // A request file of the cloned project cannot use the host and the secret of the first project.
    let hits = server.hits();
    let mut a = json!({ "method": "GET", "url": format!("{origin}/echo"), "repoId": cloned_repo.id });
    a["headers"] = headers["headers"].clone();
    let denied = kit.call("net.send", a.clone()).await.unwrap_err();
    assert_eq!(denied.code, "E_DENIED");
    assert_eq!(denied.details.unwrap(), json!({ "consent": "needed", "host": origin, "repoId": cloned_repo.id, "secrets": ["shop.token"] }));
    assert_eq!(server.hits(), hits);
    // The consent of the cloned project asks again, and the dialog names the project.
    kit.call("net.allow", json!({ "repoId": cloned_repo.id, "host": origin, "secrets": [] })).await.unwrap();
    assert!(kit.host.dialogs().last().unwrap().message.contains(&format!("for the repo {}?", cloned_repo.name)));
    // The secret is still only for the first project.
    let e = kit.call("net.send", a).await.unwrap_err();
    assert_eq!(e.details.unwrap(), json!({ "consent": "needed", "host": origin, "repoId": cloned_repo.id, "secrets": ["shop.token"] }));
    let all = kit.call("net.hosts", json!({})).await.unwrap();
    let by_name: std::collections::HashMap<String, Value> =
        all["hosts"].as_array().unwrap().iter().map(|h| (h["repoName"].as_str().unwrap().to_owned(), h["secrets"].clone())).collect();
    assert_eq!(by_name.len(), 2);
    assert_eq!(by_name["cloned"], json!([]));
    assert_eq!(by_name[&kit.repo.name], json!(["shop.token"]));
    let one = kit.call("net.hosts", json!({ "repoId": cloned_repo.id })).await.unwrap();
    assert_eq!(one["hosts"].as_array().unwrap().len(), 1);
    assert_eq!(one["hosts"][0]["repoName"], "cloned");
}

#[tokio::test(flavor = "multi_thread")]
async fn ends_the_consents_of_a_project_when_it_leaves_the_list() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    let other_dir = tempfile::tempdir().unwrap();
    let leaving = other_dir.path().join("leaving");
    std::fs::create_dir(&leaving).unwrap();
    let (leaving_repo, _) = kit.core.repos.mount(&leaving).unwrap();
    kit.call("net.allow", json!({ "repoId": leaving_repo.id, "host": origin, "secrets": [] })).await.unwrap();
    allow(&kit, &origin, &[]).await;
    assert_eq!(kit.call("net.hosts", json!({ "repoId": leaving_repo.id })).await.unwrap()["hosts"].as_array().unwrap().len(), 1);
    // The core module is not in this registry: do what repo.unmount does.
    kit.core.repo_closed(&leaving_repo.id, None);
    kit.core.repos.unmount(&leaving_repo.id).unwrap();
    assert_eq!(kit.call("net.hosts", json!({ "repoId": leaving_repo.id })).await.unwrap()["hosts"], json!([]));
    // The consents of the other projects stay.
    assert_eq!(kit.call("net.hosts", json!({ "repoId": kit.id() })).await.unwrap()["hosts"].as_array().unwrap().len(), 1);
    let mut seen = false;
    for f in kit.events_now().await {
        if f.event == "net.changed" && f.data["repoId"] == leaving_repo.id.as_str() && f.data["action"] == "ended" {
            seen = true;
        }
    }
    assert!(seen);
    // A mount of the folder again gives no consent back.
    let (again, _) = kit.core.repos.mount(&leaving).unwrap();
    let e = kit.call("net.send", json!({ "method": "GET", "url": format!("{origin}/echo"), "repoId": again.id })).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_consents_stay_after_a_restart_and_a_project_that_is_gone_loses_its_own() {
    let kit = Kit::new().await;
    allow(&kit, "https://api.shop.dev", &["shop.token"]).await;
    let again = crate::consent::Hosts::load(&kit.core);
    assert_eq!(again.list(None).len(), 1);
    assert_eq!(again.get(kit.id(), "https://api.shop.dev").unwrap().secrets, vec!["shop.token".to_owned()]);
    kit.core.repos.unmount(kit.id()).unwrap();
    assert!(crate::consent::Hosts::load(&kit.core).list(None).is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn signs_a_request_with_a_secret_that_the_screens_never_see() {
    let kit = Kit::new().await;
    let key = "sign_key_7d6c5b4a39281706";
    kit.vault.set("shop.signing", key.as_bytes()).unwrap();
    let server = TestServer::start().await;
    let origin = server.origin();
    let body = "{\"amount\":4200}";
    let signs = json!([{ "alg": "hmac-sha256", "secret": "shop.signing", "data": body, "encoding": "hex" }]);
    let args = json!({ "method": "POST", "headers": [["X-Signature", "{{sign:0}}"]], "body": body, "signs": signs });
    let url = format!("{origin}/pay?sig={{{{sign:0}}}}");
    // The secret of a signature needs the consent of the host.
    let denied = send(&kit, &url, args.clone()).await.unwrap_err();
    assert_eq!(denied.details.unwrap()["secrets"], json!(["shop.signing"]));
    allow(&kit, &origin, &["shop.signing"]).await;
    let r = send(&kit, &url, args.clone()).await.unwrap();
    let want = {
        let k = ring::hmac::Key::new(ring::hmac::HMAC_SHA256, key.as_bytes());
        ring::hmac::sign(&k, body.as_bytes()).as_ref().iter().map(|b| format!("{b:02x}")).collect::<String>()
    };
    assert_eq!(server.last().method, "POST");
    assert_eq!(server.last().header("x-signature"), Some(want.as_str()));
    assert_eq!(server.last().url, format!("/pay?sig={want}"));
    assert!(!r.to_string().contains(key));
    // A placeholder with no signature, a signature of a signature, a wrong form.
    let mut bad1 = args.clone();
    bad1["headers"] = json!([["X-Signature", "{{sign:1}}"]]);
    let mut bad2 = args.clone();
    bad2["signs"][0]["data"] = json!("{{sign:0}}");
    let mut bad3 = args.clone();
    bad3["headers"] = json!([["X-Signature", "{{ sign: 0 }}"]]);
    for bad in [bad1, bad2, bad3] {
        let e = send(&kit, &url, bad).await.unwrap_err();
        assert_eq!(e.code, "E_INVALID");
    }
    // The signature knows other forms.
    let mut b64 = args.clone();
    b64["signs"][0]["encoding"] = json!("base64url");
    b64["signs"][0]["alg"] = json!("hmac-sha512");
    send(&kit, &format!("{origin}/pay"), b64).await.unwrap();
    assert!(server.last().header("x-signature").unwrap().len() == 86);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_host_name_that_points_to_this_computer_is_refused_at_the_lookup() {
    // "localhost" resolves on this computer, so this test needs no network.
    let origin = crate::origin::NetOrigin { kind: crate::origin::HostKind::Name, ..crate::origin::parse_origin("http://localhost:9").unwrap() };
    let e = crate::http::send_request(
        crate::http::HttpRequest {
            origin,
            method: "GET".into(),
            url: reqwest::Url::parse("http://localhost:9/").unwrap(),
            headers: vec![],
            body: None,
            timeout: Duration::from_secs(5),
            own_ports: vec![],
            cancel: tokio_util::sync::CancellationToken::new(),
        },
        &crate::TlsOptions::default(),
    )
    .await
    .err()
    .unwrap();
    assert_eq!(e.code, "E_DENIED");
    assert!(e.message.contains("points to this computer"), "{}", e.message);
}

#[tokio::test(flavor = "multi_thread")]
async fn no_request_goes_to_a_server_of_enigma() {
    let server = TestServer::start().await;
    let port = server.addr.port();
    let kit = Kit::new().await;
    // The dev server tells Enigma its port.
    kit.net.add_own_port(port);
    let e = kit.call("net.allow", json!({ "repoId": kit.id(), "host": server.origin(), "secrets": [] })).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert!(e.message.contains("own servers"));
    // A consent that was there before the port was named still sends nothing.
    let kit2 = Kit::new().await;
    allow(&kit2, &server.origin(), &[]).await;
    kit2.net.add_own_port(port);
    let e = send(&kit2, &format!("{}/echo", server.origin()), json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(server.hits(), 0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_closed_port_and_a_host_that_is_not_there_have_plain_errors() {
    let kit = Kit::new().await;
    // A port that nothing listens on.
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    drop(l);
    let origin = format!("http://127.0.0.1:{port}");
    allow(&kit, &origin, &[]).await;
    let e = send(&kit, &format!("{origin}/x"), json!({})).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert_eq!(e.message, "The host refused the connection.");
    // A slow host: the time limit.
    let server = TestServer::start().await;
    allow(&kit, &server.origin(), &[]).await;
    let e = send(&kit, &format!("{}/slow?ms=3000", server.origin()), json!({ "timeoutMs": 200 })).await.unwrap_err();
    assert_eq!(e.code, "E_TIMEOUT");
    assert!(e.details.unwrap()["timings"]["total"].as_f64().unwrap() >= 150.0);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_request_stops_when_its_screen_goes_away() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let kit = std::sync::Arc::new(kit);
    let other = enigma_core::Conn::new();
    let (k, o, url) = (kit.clone(), other.clone(), format!("{origin}/hold"));
    let running = tokio::spawn(async move {
        k.call_on(&o, "net.send", json!({ "method": "GET", "repoId": k.id(), "url": url })).await
    });
    let until = tokio::time::Instant::now() + Duration::from_secs(10);
    while server.held() < 1 {
        assert!(tokio::time::Instant::now() < until);
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // The screen of another connection ends: this request goes on.
    kit.engine.disconnect(&kit.conn);
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!running.is_finished());
    // The screen that sent it ends: it stops.
    kit.engine.disconnect(&other);
    assert_eq!(running.await.unwrap().unwrap_err().code, "E_CANCELLED");
    server.release();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_name_has_a_lookup_and_a_host_that_is_not_there_has_a_plain_error() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let port = server.addr.port();
    // "localhost" goes only to this computer, and its lookup has a time.
    let local = format!("http://localhost:{port}");
    allow(&kit, &local, &[]).await;
    let r = send(&kit, &format!("{local}/echo"), json!({})).await.unwrap();
    assert_eq!(r["status"], 200);
    assert!(r["timings"]["lookup"].as_f64().unwrap() >= 0.0, "{}", r["timings"]);
    assert!(r["timings"]["connect"].as_f64().unwrap() >= r["timings"]["lookup"].as_f64().unwrap());
    let from = r["remoteAddress"].as_str().unwrap();
    assert!(from == "127.0.0.1" || from == "::1", "{from}");
    // A name that does not exist.
    let host = "http://no-such-host.invalid";
    allow(&kit, host, &[]).await;
    let e = send(&kit, &format!("{host}/x"), json!({ "timeoutMs": 15_000 })).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert_eq!(e.message, "Moss cannot find the host no-such-host.invalid.");
    assert_eq!(e.details.unwrap(), json!({ "reason": "ENOTFOUND" }));
}

#[test]
fn a_name_for_a_dialog_has_no_control_character_and_no_change_of_direction() {
    assert_eq!(crate::consent::dialog_text("shop"), "shop");
    assert_eq!(crate::consent::dialog_text("sh\nop\u{202e}x\u{7}"), "sh?op?x?");
    assert_eq!(crate::consent::dialog_text("café 日本"), "café 日本");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_small_gzip_body_that_grows_to_60_mb_is_cut_at_10_mb() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    let at = std::time::Instant::now();
    let r = send(&kit, &format!("{origin}/bomb"), json!({ "timeoutMs": 60_000 })).await.unwrap();
    assert_eq!(r["truncated"], true);
    assert_eq!(r["bytes"], 10 * 1024 * 1024);
    assert!(at.elapsed() < Duration::from_secs(20));
    // The text is the zeros of the body, as plain text.
    assert!(r["body"].as_str().unwrap().len() >= 10 * 1024 * 1024 - 64);
}

#[tokio::test(flavor = "multi_thread")]
async fn head_and_other_methods_go_as_they_are() {
    let kit = Kit::new().await;
    let server = TestServer::start().await;
    let origin = server.origin();
    allow(&kit, &origin, &[]).await;
    for m in ["head", "DELETE", "patch", "OPTIONS"] {
        let r = send(&kit, &format!("{origin}/echo"), json!({ "method": m })).await.unwrap();
        assert_eq!(r["status"], 200, "{m}");
        assert_eq!(server.last().method, m.to_ascii_uppercase());
    }
    // A POST with no body has a length of 0.
    send(&kit, &format!("{origin}/echo"), json!({ "method": "POST" })).await.unwrap();
    assert_eq!(server.last().header("content-length"), Some("0"));
}
