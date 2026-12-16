//! https: a server with TLS on 127.0.0.1, a certificate that the test trusts, and the key exchange that the client offers.

use crate::testkit::Kit;
use crate::{TlsOptions, Vault};
use rcgen::{BasicConstraints, CertificateParams, DnType, ExtendedKeyUsagePurpose, IsCa, KeyPair, KeyUsagePurpose, SanType, date_time_ymd};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use serde_json::{Value, json};
use std::net::{IpAddr, Ipv4Addr};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

struct TlsServer {
    port: u16,
    ca_pem: String,
    groups: Arc<Mutex<Vec<String>>>,
    versions: Arc<Mutex<Vec<String>>>,
}

fn year() -> i32 {
    enigma_core::time::now_iso()[..4].parse().unwrap()
}

async fn tls_server() -> TlsServer {
    let (y, ca_key) = (year(), KeyPair::generate().unwrap());
    let mut ca = CertificateParams::new(Vec::<String>::new()).unwrap();
    ca.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    ca.key_usages = vec![KeyUsagePurpose::KeyCertSign, KeyUsagePurpose::CrlSign];
    ca.distinguished_name.push(DnType::CommonName, "Moss test CA");
    ca.not_before = date_time_ymd(y - 1, 1, 1);
    ca.not_after = date_time_ymd(y + 1, 12, 31);
    let ca_cert = ca.self_signed(&ca_key).unwrap();
    let leaf_key = KeyPair::generate().unwrap();
    let mut leaf = CertificateParams::new(vec!["localhost".to_owned()]).unwrap();
    leaf.subject_alt_names.push(SanType::IpAddress(IpAddr::V4(Ipv4Addr::LOCALHOST)));
    leaf.distinguished_name.push(DnType::CommonName, "localhost");
    leaf.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
    leaf.key_usages = vec![KeyUsagePurpose::DigitalSignature];
    leaf.not_before = date_time_ymd(y, 1, 1);
    leaf.not_after = date_time_ymd(y + 1, 1, 1);
    let issuer = rcgen::Issuer::new(ca.clone(), ca_key);
    let leaf_cert = leaf.signed_by(&leaf_key, &issuer).unwrap();

    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    let config = rustls::ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(leaf_cert.der().to_vec())],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(leaf_key.serialize_der())),
        )
        .unwrap();
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(config));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let groups = Arc::new(Mutex::new(Vec::new()));
    let versions = Arc::new(Mutex::new(Vec::new()));
    let (g2, v2) = (groups.clone(), versions.clone());
    tokio::spawn(async move {
        loop {
            let Ok((sock, _)) = listener.accept().await else { return };
            let (acceptor, g, v) = (acceptor.clone(), g2.clone(), v2.clone());
            tokio::spawn(async move {
                let Ok(mut tls) = acceptor.accept(sock).await else { return };
                {
                    let conn = tls.get_ref().1;
                    if let Some(group) = conn.negotiated_key_exchange_group() {
                        g.lock().unwrap().push(format!("{:?}", group.name()));
                    }
                    if let Some(version) = conn.protocol_version() {
                        v.lock().unwrap().push(format!("{version:?}"));
                    }
                }
                let mut buf = vec![0u8; 8192];
                let mut head = Vec::new();
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match tls.read(&mut buf).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => head.extend_from_slice(&buf[..n]),
                    }
                }
                let text = String::from_utf8_lossy(&head).into_owned();
                let auth = text.lines().find(|l| l.to_ascii_lowercase().starts_with("authorization:")).unwrap_or("").to_owned();
                let body = json!({ "secure": true, "auth": auth }).to_string();
                let out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                let _ = tls.write_all(out.as_bytes()).await;
                let _ = tls.shutdown().await;
            });
        }
    });
    TlsServer { port, ca_pem: ca_cert.pem(), groups, versions }
}

async fn kit_trusting(server: &TlsServer) -> Kit {
    let cert = reqwest::Certificate::from_pem(server.ca_pem.as_bytes()).unwrap();
    Kit::with(move |o| o.tls = TlsOptions { extra_roots: vec![cert] }).await
}

#[test]
fn the_client_offers_the_post_quantum_key_exchange_of_rustls() {
    // The provider that reqwest builds its configuration with offers X25519MLKEM768 first.
    let provider = rustls::crypto::aws_lc_rs::default_provider();
    let names: Vec<String> = provider.kx_groups.iter().map(|g| format!("{:?}", g.name())).collect();
    assert_eq!(names.first().map(String::as_str), Some("X25519MLKEM768"), "{names:?}");
    assert!(names.contains(&"X25519".to_owned()), "classic groups stay for servers without it: {names:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn sends_over_https_with_the_trust_store_and_a_hybrid_post_quantum_key_exchange() {
    let server = tls_server().await;
    let kit = kit_trusting(&server).await;
    kit.vault.set("shop.token", b"tok_live_9f8e7d6c5b4a3210").unwrap();
    let origin = format!("https://127.0.0.1:{}", server.port);
    kit.call("net.allow", json!({ "repoId": kit.id(), "host": origin, "secrets": ["shop.token"] })).await.unwrap();
    // A secret goes over https, in a Basic auth, and the answer holds none of it.
    let r: Value = kit
        .call("net.send", json!({ "method": "GET", "repoId": kit.id(), "url": format!("https://alice:{{{{secret:shop.token}}}}@127.0.0.1:{}/x", server.port) }))
        .await
        .unwrap();
    assert_eq!(r["status"], 200);
    assert_eq!(r["httpVersion"], "1.1");
    assert!(r["body"].as_str().unwrap().contains("\"secure\":true"));
    assert!(!r.to_string().contains("tok_live_9f8e7d6c5b4a3210"));
    // The authorization went through the secure link, and is masked in the answer.
    assert!(r["body"].as_str().unwrap().contains(crate::mask::MASK));
    // The timings: no separate "connect" for https; the secure link covers the connection and the handshake.
    let t = &r["timings"];
    assert!(t["connect"].is_null(), "{t}");
    assert!(t["secure"].as_f64().unwrap() > 0.0, "{t}");
    assert!(t["lookup"].is_null());
    assert!(t["firstByte"].as_f64().unwrap() >= t["secure"].as_f64().unwrap());
    // TLS 1.3, with the hybrid key exchange of X25519 and ML-KEM-768.
    assert_eq!(server.versions.lock().unwrap().as_slice(), ["TLSv1_3"]);
    assert_eq!(server.groups.lock().unwrap().as_slice(), ["X25519MLKEM768"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_certificate_that_the_system_does_not_trust_has_a_plain_error() {
    let server = tls_server().await;
    // This client trusts only its system, not the CA of the test.
    let kit = Kit::new().await;
    let origin = format!("https://127.0.0.1:{}", server.port);
    kit.call("net.allow", json!({ "repoId": kit.id(), "host": origin, "secrets": [] })).await.unwrap();
    let e = kit.call("net.send", json!({ "method": "GET", "repoId": kit.id(), "url": format!("{origin}/x") })).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert_eq!(e.message, "The host has no valid certificate for 127.0.0.1.");
    assert_eq!(e.details.unwrap(), json!({ "reason": "CERT" }));
}
