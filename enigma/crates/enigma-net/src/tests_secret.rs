//! `secret.add`, the vault, and the masks of the vault.

use crate::testkit::Kit;
use crate::vault::Vault;
use serde_json::json;

const TOKEN: &str = "tok_live_5b4a39281706f9e8";

#[tokio::test(flavor = "multi_thread")]
async fn saves_only_a_new_secret_after_a_dialog_and_never_gives_it_back() {
    let kit = Kit::new().await;
    let r = kit.call("secret.add", json!({ "name": "pulsey.token", "value": TOKEN })).await.unwrap();
    assert_eq!(r, json!({ "name": "pulsey.token", "hint": "••••f9e8" }));
    assert!(!r.to_string().contains(TOKEN));
    let dialogs = kit.host.dialogs();
    assert_eq!(dialogs.len(), 1);
    assert_eq!((dialogs[0].title.as_str(), dialogs[0].action.as_str()), ("Save a new secret", "Save"));
    assert!(dialogs[0].message.contains("\"pulsey.token\""));
    assert!(!dialogs[0].message.contains(TOKEN), "the dialog never shows the value");
    assert_eq!(kit.vault.get("pulsey.token").unwrap().unwrap().as_slice(), TOKEN.as_bytes());
    let event = kit.event("secret.changed").await.unwrap();
    assert_eq!(event, json!({ "name": "pulsey.token", "action": "set" }));
    // A name that the vault has already: a screen never changes a secret. No dialog for it.
    let again = kit.call("secret.add", json!({ "name": "pulsey.token", "value": format!("{TOKEN}x") })).await.unwrap_err();
    assert_eq!(again.code, "E_CONFLICT");
    assert_eq!(kit.vault.get("pulsey.token").unwrap().unwrap().as_slice(), TOKEN.as_bytes());
    assert_eq!(kit.host.dialogs().len(), 1);
    // A secret that is too short to hide in an answer, a bad name, no value.
    let short = kit.call("secret.add", json!({ "name": "pulsey.short", "value": "abc" })).await.unwrap_err();
    assert_eq!(short.code, "E_INVALID");
    let bad = kit.call("secret.add", json!({ "name": "Bad Name", "value": TOKEN })).await.unwrap_err();
    assert_eq!(bad.code, "E_INVALID");
    let none = kit.call("secret.add", json!({ "name": "pulsey.none" })).await.unwrap_err();
    assert_eq!(none.code, "E_INVALID");
    let big = kit.call("secret.add", json!({ "name": "pulsey.big", "value": "x".repeat(16 * 1024 + 1) })).await.unwrap_err();
    assert_eq!(big.code, "E_INVALID");
    assert!(!kit.vault.exists("pulsey.short").unwrap());
    // A screen cannot set, list, copy or delete a secret: Enigma has no such call.
    for call in ["secret.set", "secret.list", "secret.delete", "secret.copy"] {
        let e = kit.call(call, json!({ "name": "pulsey.token" })).await.unwrap_err();
        assert_eq!(e.code, "E_UNAVAILABLE", "{call}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_no_in_the_dialog_saves_nothing() {
    let kit = Kit::new().await;
    kit.host.allow.store(false, std::sync::atomic::Ordering::SeqCst);
    let e = kit.call("secret.add", json!({ "name": "pulsey.token", "value": TOKEN })).await.unwrap_err();
    assert_eq!(e.code, "E_CONFIRM_DENIED");
    assert!(!kit.vault.exists("pulsey.token").unwrap());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_new_secret_is_hidden_in_the_masks_at_once() {
    let kit = Kit::new().await;
    assert!(kit.net.masker().await.is_empty());
    kit.call("secret.add", json!({ "name": "pulsey.token", "value": TOKEN })).await.unwrap();
    let m = kit.net.masker().await;
    assert_eq!(m.mask(&format!("a {TOKEN} b")), format!("a {} b", crate::mask::MASK));
}

#[tokio::test(flavor = "multi_thread")]
async fn two_saves_of_one_name_keep_the_first() {
    let kit = std::sync::Arc::new(Kit::new().await);
    let (a, b) = (kit.clone(), kit.clone());
    let one = tokio::spawn(async move { a.call("secret.add", json!({ "name": "race.key", "value": "first-value-1234" })).await });
    let two = tokio::spawn(async move { b.call("secret.add", json!({ "name": "race.key", "value": "second-value-5678" })).await });
    let (one, two) = (one.await.unwrap(), two.await.unwrap());
    assert!(one.is_ok() ^ two.is_ok(), "exactly one save wins: {one:?} {two:?}");
    let kept = kit.vault.get("race.key").unwrap().unwrap();
    let want = if one.is_ok() { "first-value-1234" } else { "second-value-5678" };
    assert_eq!(kept.as_slice(), want.as_bytes());
}
