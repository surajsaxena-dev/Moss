//! The tests: the ZMTP socket and the Jupyter client against a fake kernel in this process, the calls with
//! their refusals, kernels that stop at once or hang (real processes), and a real IPython kernel when this
//! computer has ipykernel (the tests skip themselves when it does not).

use crate::client::{Channel, ClientEvent, JupyterClient};
use crate::fake::Fake;
use crate::testkit::{Kit, alive, first, gone, python, script};
use crate::wire::{self, ConnectionInfo};
use crate::zmtp::{COMMAND, SocketType, ZmtpOptions, ZmtpSocket, encode_command, encode_frame, greeting};
use crate::{Masker, Options};
use enigma_core::Conn;
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc;

fn soon(ms: u64) -> Instant {
    Instant::now() + Duration::from_millis(ms)
}

fn zopts(port: u16, kind: SocketType, identity: Option<&[u8]>, handshake_ms: u64) -> ZmtpOptions {
    ZmtpOptions { host: "127.0.0.1".into(), port, kind, identity: identity.map(<[u8]>::to_vec), handshake: Duration::from_millis(handshake_ms) }
}

// ---- The ZMTP socket against a fake peer -------------------------------------------------------------------

#[tokio::test]
async fn a_dealer_does_the_handshake_and_sends_and_gets_many_frames() {
    let (l, port) = Fake::bind().await;
    let server = tokio::spawn(async move {
        let mut f = Fake::accept(&l, "ROUTER").await;
        let got = f.recv().await.unwrap();
        // A message of many frames with a long one, back to the client.
        f.send(&[b"a".to_vec(), vec![5u8; 70_000], Vec::new(), b"z".to_vec()]).await;
        (f.prop("Socket-Type").map(<[u8]>::to_vec), f.prop("Identity").map(<[u8]>::to_vec), got)
    });
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sock = ZmtpSocket::open(zopts(port, SocketType::Dealer, Some(b"Rid-0123456789ab"), 2000), move |m| drop(tx.send(m)), |_| {}, soon(2000))
        .await
        .unwrap();
    sock.send(&[b"x".to_vec(), vec![1u8; 300], Vec::new()]).unwrap();
    let back = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
    assert_eq!(back.len(), 4);
    assert_eq!((back[0].as_slice(), back[1].len(), back[2].len(), back[3].as_slice()), (&b"a"[..], 70_000, 0, &b"z"[..]));
    let (kind, identity, got) = server.await.unwrap();
    assert_eq!(kind.as_deref(), Some(&b"DEALER"[..]));
    assert_eq!(identity.as_deref(), Some(&b"Rid-0123456789ab"[..]));
    assert_eq!(got, vec![b"x".to_vec(), vec![1u8; 300], Vec::new()]);
}

#[tokio::test]
async fn a_sub_socket_sends_its_subscription() {
    let (l, port) = Fake::bind().await;
    let server = tokio::spawn(async move {
        let mut f = Fake::accept(&l, "PUB").await;
        let all = f.recv().await.unwrap();
        let some = f.recv().await.unwrap();
        (f.prop("Socket-Type").map(<[u8]>::to_vec), f.prop("Identity").is_none(), all, some)
    });
    let sock = ZmtpSocket::open(zopts(port, SocketType::Sub, Some(b"ignored"), 2000), |_| {}, |_| {}, soon(2000)).await.unwrap();
    sock.subscribe(b"").unwrap();
    sock.subscribe(b"kernel.").unwrap();
    let (kind, no_identity, all, some) = server.await.unwrap();
    assert_eq!(kind.as_deref(), Some(&b"SUB"[..]));
    // A SUB socket has no routing id.
    assert!(no_identity);
    assert_eq!(all, vec![vec![1u8]]);
    assert_eq!(some, vec![b"\x01kernel.".to_vec()]);
}

async fn raw_peer(bytes: Vec<u8>) -> u16 {
    let l = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = l.local_addr().unwrap().port();
    tokio::spawn(async move {
        let (mut s, _) = l.accept().await.unwrap();
        let _ = s.write_all(&bytes).await;
        // Keep the connection open for a while.
        tokio::time::sleep(Duration::from_secs(3)).await;
    });
    port
}

#[tokio::test]
async fn a_peer_that_is_not_a_zmtp_peer_or_wants_another_mechanism_is_refused() {
    let port = raw_peer(vec![b'x'; 64]).await;
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, |_| {}, soon(1000)).await.err().unwrap();
    assert_eq!((e.code, e.message.as_str()), ("E_UNAVAILABLE", "The peer does not speak ZMTP."));

    let mut g = greeting();
    g[12..17].copy_from_slice(b"PLAIN");
    let port = raw_peer(g.to_vec()).await;
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, |_| {}, soon(1000)).await.err().unwrap();
    assert!(e.message.contains("PLAIN"), "{}", e.message);

    let mut g = greeting();
    g[10] = 2;
    let port = raw_peer(g.to_vec()).await;
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, |_| {}, soon(1000)).await.err().unwrap();
    assert!(e.message.contains("old ZMTP"), "{}", e.message);

    // An ERROR command in place of READY.
    let mut bytes = greeting().to_vec();
    bytes.extend(encode_command("ERROR", &[]));
    let port = raw_peer(bytes).await;
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, |_| {}, soon(1000)).await.err().unwrap();
    assert!(e.message.contains("refused"), "{}", e.message);

    // Data before READY.
    let mut bytes = greeting().to_vec();
    bytes.extend(encode_frame(b"hi", 0));
    let port = raw_peer(bytes).await;
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, |_| {}, soon(1000)).await.err().unwrap();
    assert!(e.message.contains("before READY"), "{}", e.message);
}

#[tokio::test]
async fn a_peer_that_does_not_answer_the_handshake_times_out() {
    let port = raw_peer(Vec::new()).await;
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 300), |_| {}, |_| {}, soon(1000)).await.err().unwrap();
    assert_eq!(e.code, "E_TIMEOUT");
}

#[tokio::test]
async fn the_socket_waits_for_a_port_that_refuses_and_gives_up_at_the_deadline() {
    // A port with no listener, and a short deadline.
    let (l, port) = Fake::bind().await;
    drop(l);
    let e = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 500), |_| {}, |_| {}, soon(300)).await.err().unwrap();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(e.message.contains("could not connect"), "{}", e.message);

    // The kernel binds its port a moment later: the socket connects then.
    let (l, port) = Fake::bind().await;
    drop(l);
    let late = tokio::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let l = tokio::net::TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        Fake::accept(&l, "ROUTER").await.prop("Socket-Type").map(<[u8]>::to_vec)
    });
    let sock = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, |_| {}, soon(5000)).await;
    assert!(sock.is_ok());
    assert_eq!(late.await.unwrap().as_deref(), Some(&b"DEALER"[..]));
}

#[tokio::test]
async fn a_lost_connection_is_reported_once_and_sending_fails() {
    let (l, port) = Fake::bind().await;
    let server = tokio::spawn(async move { drop(Fake::accept(&l, "ROUTER").await) });
    let (tx, mut rx) = mpsc::unbounded_channel();
    let sock = ZmtpSocket::open(zopts(port, SocketType::Dealer, None, 2000), |_| {}, move |why| drop(tx.send(why)), soon(2000)).await.unwrap();
    server.await.unwrap();
    let why = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap().unwrap();
    assert!(why.contains("closed"), "{why}");
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(sock.send(&[b"x".to_vec()]).unwrap_err().code, "E_UNAVAILABLE");
    // Closing again says nothing more.
    sock.close();
    assert!(rx.try_recv().is_err());
}

// ---- The Jupyter client against a fake kernel -----------------------------------------------------------------

struct Kernel {
    shell: Fake,
    control: Fake,
    stdin: Fake,
    iopub: Fake,
}

const KEY: &str = "0f2a-test-key-9d1c";

async fn fake_kernel() -> (ConnectionInfo, tokio::task::JoinHandle<Kernel>) {
    let (ls, shell_port) = Fake::bind().await;
    let (lc, control_port) = Fake::bind().await;
    let (li, stdin_port) = Fake::bind().await;
    let (lp, iopub_port) = Fake::bind().await;
    let info = ConnectionInfo {
        ip: "127.0.0.1".into(),
        transport: "tcp".into(),
        shell_port,
        iopub_port,
        stdin_port,
        control_port,
        hb_port: 1,
        key: KEY.into(),
        signature_scheme: "hmac-sha256".into(),
        kernel_name: "fake".into(),
    };
    let task = tokio::spawn(async move {
        let (shell, control, stdin, iopub) =
            tokio::join!(Fake::accept(&ls, "ROUTER"), Fake::accept(&lc, "ROUTER"), Fake::accept(&li, "ROUTER"), Fake::accept(&lp, "PUB"));
        Kernel { shell, control, stdin, iopub }
    });
    (info, task)
}

fn reply(key: &str, msg_type: &str, parent: &Value, content: Value) -> Vec<Vec<u8>> {
    let header = json!({ "msg_id": format!("k-{msg_type}"), "msg_type": msg_type, "session": "kernel", "username": "kernel", "date": "now", "version": "5.3" });
    wire::serialize(key.as_bytes(), &header, parent, &json!({}), &content)
}

#[tokio::test]
async fn the_client_signs_what_it_sends_and_drops_what_has_a_wrong_signature() {
    let (info, kernel) = fake_kernel().await;
    let (tx, mut rx) = mpsc::unbounded_channel();
    let client = JupyterClient::connect(&info, tx, soon(5000)).await.unwrap();
    let mut k = kernel.await.unwrap();

    // The sockets: types, and one routing id for shell and stdin.
    assert_eq!(k.shell.prop("Socket-Type"), Some(&b"DEALER"[..]));
    assert_eq!(k.control.prop("Socket-Type"), Some(&b"DEALER"[..]));
    assert_eq!(k.stdin.prop("Socket-Type"), Some(&b"DEALER"[..]));
    assert_eq!(k.iopub.prop("Socket-Type"), Some(&b"SUB"[..]));
    let id = k.shell.prop("Identity").unwrap().to_vec();
    assert_eq!((id.len(), id[0]), (16, b'R'));
    assert_eq!(k.stdin.prop("Identity"), Some(&id[..]));
    assert!(k.control.prop("Identity").is_none());
    // iopub takes all topics.
    assert_eq!(k.iopub.recv().await.unwrap(), vec![vec![1u8]]);

    // A request goes out signed, and its reply finds it.
    let sent = client.request(Channel::Shell, "kernel_info_request", json!({}), false).unwrap();
    let frames = k.shell.recv().await.unwrap();
    let m = wire::deserialize(KEY.as_bytes(), &frames).expect("the request has a right signature");
    assert_eq!(m.msg_type(), "kernel_info_request");
    assert_eq!(m.header["msg_id"], sent.msg_id.as_str());
    assert_eq!((m.header["username"].as_str(), m.header["version"].as_str()), (Some("moss"), Some("5.3")));
    let session = m.header["session"].as_str().unwrap();
    assert_eq!((session.len(), session.as_bytes()[14]), (36, b'4'), "a UUID of version 4");
    // A reply with a wrong signature comes first: it is dropped. Then the right one.
    k.shell.send(&reply("other-key", "kernel_info_reply", &m.header, json!({ "implementation": "evil" }))).await;
    k.shell.send(&reply(KEY, "kernel_info_reply", &m.header, json!({ "implementation": "ipython" }))).await;
    let r = client.wait(sent, Some(Duration::from_secs(3))).await.unwrap();
    assert_eq!(r.content["implementation"], "ipython");
    assert_eq!(r.parent_id(), m.header["msg_id"].as_str().unwrap());

    // iopub: a wrong signature is dropped and not counted.
    k.iopub.send(&reply("other-key", "status", &json!({}), json!({ "execution_state": "busy" }))).await;
    k.iopub.send(&reply(KEY, "status", &json!({ "msg_id": "p1" }), json!({ "execution_state": "idle" }))).await;
    let Some(ClientEvent::Iopub(m)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap() else { panic!("an iopub message") };
    assert_eq!((m.msg_type(), m.parent_id(), m.content["execution_state"].as_str()), ("status", "p1", Some("idle")));
    assert_eq!(client.iopub_seen(), 1);

    // stdin: an input request comes as an event, and the answer carries the request as its parent.
    let req = json!({ "msg_id": "in1", "msg_type": "input_request", "session": "kernel", "username": "kernel", "date": "now", "version": "5.3" });
    k.stdin.send(&wire::serialize(KEY.as_bytes(), &req, &json!({ "msg_id": "run1" }), &json!({}), &json!({ "prompt": "name? ", "password": false }))).await;
    let Some(ClientEvent::Stdin(m)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap() else { panic!("a stdin message") };
    assert_eq!(m.content["prompt"], "name? ");
    client.input_reply(&m.header, "bob").unwrap();
    let a = wire::deserialize(KEY.as_bytes(), &k.stdin.recv().await.unwrap()).unwrap();
    assert_eq!(a.msg_type(), "input_reply");
    assert_eq!(a.parent_header, req);
    assert_eq!(a.content, json!({ "value": "bob" }));

    // A request that gets no reply times out, and a late reply is ignored.
    let sent = client.request(Channel::Control, "interrupt_request", json!({}), false).unwrap();
    let e = client.wait(sent, Some(Duration::from_millis(100))).await.unwrap_err();
    assert_eq!(e.code, "E_TIMEOUT");
    assert!(e.message.contains("interrupt_request"));
    let late = wire::deserialize(KEY.as_bytes(), &k.control.recv().await.unwrap()).unwrap();
    k.control.send(&reply(KEY, "interrupt_reply", &late.header, json!({}))).await;

    // Requests of Moss itself are marked before they go out, and not more than 200 are kept in mind.
    let first_id = client.request(Channel::Shell, "kernel_info_request", json!({}), true).unwrap().msg_id;
    assert!(client.is_internal(&first_id));
    client.forget_internal(&first_id);
    assert!(!client.is_internal(&first_id));
    let kept = client.request(Channel::Shell, "kernel_info_request", json!({}), true).unwrap().msg_id;
    for _ in 0..205 {
        client.request(Channel::Shell, "kernel_info_request", json!({}), true).unwrap();
    }
    assert!(!client.is_internal(&kept), "the oldest is forgotten");

    // A socket of the kernel closes: the client says so. Closing the client ends its requests.
    drop(k.control);
    let Some(ClientEvent::Closed(_)) = tokio::time::timeout(Duration::from_secs(3), rx.recv()).await.unwrap() else { panic!("a close") };
    let pending = client.request(Channel::Shell, "kernel_info_request", json!({}), false).unwrap();
    client.close();
    assert_eq!(client.wait(pending, None).await.unwrap_err().code, "E_UNAVAILABLE");
    assert_eq!(client.request(Channel::Shell, "x", json!({}), false).err().unwrap().code, "E_UNAVAILABLE");
    assert_eq!(client.input_reply(&json!({}), "x").unwrap_err().code, "E_UNAVAILABLE");
    drop(k.shell);
}

#[tokio::test]
async fn a_client_that_cannot_connect_one_socket_fails_and_the_others_close() {
    let (info, kernel) = fake_kernel().await;
    drop(kernel);
    let mut broken = info.clone();
    // Nobody listens on this port.
    let (l, gone_port) = Fake::bind().await;
    drop(l);
    broken.control_port = gone_port;
    let (tx, _rx) = mpsc::unbounded_channel();
    let e = JupyterClient::connect(&broken, tx, soon(300)).await.err().unwrap();
    assert_eq!(e.code, "E_UNAVAILABLE");
}

// ---- The calls: refusals and lists -------------------------------------------------------------------------

#[tokio::test]
async fn a_call_that_reaches_a_kernel_needs_the_consent_shell_and_a_session() {
    let kit = Kit::new().await;
    let r = kit.id();
    let s = "jk_abcdef1234";
    let calls: Vec<(&str, Value)> = vec![
        ("jupyter.start", json!({ "repoId": r, "specId": "user:x" })),
        ("jupyter.attach", json!({ "repoId": r, "id": s })),
        ("jupyter.detach", json!({ "repoId": r, "id": s })),
        ("jupyter.execute", json!({ "repoId": r, "id": s, "code": "1" })),
        ("jupyter.input", json!({ "repoId": r, "id": s, "value": "x" })),
        ("jupyter.interrupt", json!({ "repoId": r, "id": s })),
        ("jupyter.restart", json!({ "repoId": r, "id": s })),
        ("jupyter.stop", json!({ "repoId": r, "id": s })),
        ("jupyter.complete", json!({ "repoId": r, "id": s, "code": "pri", "cursor": 3 })),
        ("jupyter.inspect", json!({ "repoId": r, "id": s, "code": "len", "cursor": 3 })),
        ("jupyter.is-complete", json!({ "repoId": r, "id": s, "code": "1" })),
        ("jupyter.variables", json!({ "repoId": r, "id": s })),
        ("jupyter.variable", json!({ "repoId": r, "id": s, "name": "x" })),
    ];
    // Without the consent: the screen is offered the consent.
    for (name, args) in &calls {
        let e = kit.call(name, args.clone()).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED", "{name}");
        let d = e.details.unwrap();
        assert_eq!((d["consent"].as_str(), d["scope"].as_str(), d["repoId"].as_str()), (Some("needed"), Some("shell"), Some(r)), "{name}");
    }
    // With it: an id that no session has.
    kit.allow_shell();
    for (name, args) in &calls {
        let e = kit.call(name, args.clone()).await.unwrap_err();
        assert_eq!(e.code, "E_NOT_FOUND", "{name}: {}", e.message);
    }
    assert_eq!(kit.call(calls[0].0, calls[0].1.clone()).await.unwrap_err().message, "No installed Jupyter kernel has this id.");
    assert_eq!(kit.call(calls[1].0, calls[1].1.clone()).await.unwrap_err().message, "No Jupyter session has this id.");
}

#[tokio::test]
async fn bad_arguments_are_refused_before_anything_runs() {
    let kit = Kit::new().await;
    kit.allow_shell();
    let r = kit.id();
    let s = "jk_abcdef1234";
    let invalid = |name: &'static str, args: Value| {
        let kit = &kit;
        async move {
            let e = kit.call(name, args).await.unwrap_err();
            assert_eq!(e.code, "E_INVALID", "{name}: {}", e.message);
        }
    };
    invalid("jupyter.specs", json!({})).await;
    invalid("jupyter.specs", json!({ "repoId": "../x" })).await;
    invalid("jupyter.specs", json!({ "repoId": r, "extra": 1 })).await;
    invalid("jupyter.list", json!({ "repoId": "nope" })).await;
    invalid("jupyter.start", json!({ "repoId": r, "specId": "" })).await;
    invalid("jupyter.start", json!({ "repoId": r, "specId": "x".repeat(201) })).await;
    invalid("jupyter.start", json!({ "repoId": r })).await;
    for bad in ["", "jk_", "jk_abc", "JK_abcdef1234", "jk_ABCDEF1234", "jk_abcdef123456789012345", "x_abcdef1234", "jk_abcdef-1234"] {
        invalid("jupyter.stop", json!({ "repoId": r, "id": bad })).await;
    }
    invalid("jupyter.attach", json!({ "repoId": "bad", "id": s })).await;
    invalid("jupyter.execute", json!({ "repoId": r, "id": s })).await;
    invalid("jupyter.execute", json!({ "repoId": r, "id": s, "code": "x".repeat(1024 * 1024 + 1) })).await;
    invalid("jupyter.is-complete", json!({ "repoId": r, "id": s, "code": "x".repeat(1024 * 1024 + 1) })).await;
    invalid("jupyter.input", json!({ "repoId": r, "id": s, "value": "x".repeat(64 * 1024 + 1) })).await;
    invalid("jupyter.complete", json!({ "repoId": r, "id": s, "code": "x", "cursor": -1 })).await;
    invalid("jupyter.complete", json!({ "repoId": r, "id": s, "code": "x", "cursor": 1.5 })).await;
    invalid("jupyter.inspect", json!({ "repoId": r, "id": s, "code": "x" })).await;
    invalid("jupyter.variables", json!({ "repoId": r, "id": s, "preview": "yes" })).await;
    invalid("jupyter.variable", json!({ "repoId": r, "id": s, "name": "" })).await;
    invalid("jupyter.variable", json!({ "repoId": r, "id": s, "name": "n".repeat(201) })).await;
    // A code of exactly 1 MiB of UTF-16 units passes (up to the session that is not there).
    let e = kit.call("jupyter.execute", json!({ "repoId": r, "id": s, "code": "x".repeat(1024 * 1024) })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    // A project that is not in the list.
    let e = kit.call("jupyter.specs", json!({ "repoId": "r_abcdefgh12" })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
    let e = kit.call("jupyter.start", json!({ "repoId": "r_abcdefgh12", "specId": "user:x" })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
}

#[tokio::test]
async fn specs_lists_the_kernels_of_the_computer_and_the_repo_and_needs_no_consent() {
    let dir = tempfile::tempdir().unwrap();
    let prog = script(dir.path(), "mykernel", "exit 0");
    let spec = json!({ "argv": [prog, "{connection_file}"], "display_name": "Mine", "language": "Ruby" });
    let kit = Kit::with(Options::default(), &[("mine", spec.to_string())]).await;
    // A virtual environment of the project, with ipykernel.
    let venv = kit.project.join(".venv");
    std::fs::create_dir_all(venv.join("bin")).unwrap();
    std::os::unix::fs::symlink("/usr/bin/true", venv.join("bin/python3")).unwrap();
    std::fs::write(venv.join("pyvenv.cfg"), "home = /usr/bin\n").unwrap();
    std::fs::create_dir_all(venv.join("lib/python3.12/site-packages/ipykernel")).unwrap();
    std::fs::write(venv.join("lib/python3.12/site-packages/ipykernel/__init__.py"), "").unwrap();

    let r = kit.call("jupyter.specs", json!({ "repoId": kit.id() })).await.unwrap();
    let specs = r["specs"].as_array().unwrap();
    assert_eq!(specs[0]["id"], "repo:.venv", "the virtual environment of the project comes first: {specs:?}");
    assert_eq!(specs[0], json!({ "id": "repo:.venv", "displayName": "Python (.venv)", "language": "python", "source": "repo", "program": "python3" }));
    let mine = specs.iter().find(|s| s["id"] == "user:mine").unwrap();
    assert_eq!(*mine, json!({ "id": "user:mine", "displayName": "Mine", "language": "ruby", "source": "user", "program": "mykernel" }));

    let r = kit.call("jupyter.list", json!({})).await.unwrap();
    assert_eq!(r, json!({ "sessions": [] }));
    let r = kit.call("jupyter.list", json!({ "repoId": kit.id() })).await.unwrap();
    assert_eq!(r, json!({ "sessions": [] }));
    let r = kit.call("jupyter.list", json!({ "repoId": "r_abcdefgh12" })).await.unwrap();
    assert_eq!(r, json!({ "sessions": [] }));
}

// ---- Kernels that stop at once or hang (real processes) ----------------------------------------------------

fn spec_of(program: &std::path::Path) -> (&'static str, String) {
    ("custom", json!({ "argv": [program, "{connection_file}"], "display_name": "Custom", "language": "python" }).to_string())
}

#[tokio::test]
async fn a_kernel_that_stops_at_once_is_dead_with_its_reason_and_can_be_stopped() {
    let dir = tempfile::tempdir().unwrap();
    let prog = script(dir.path(), "boom", "echo 'Traceback: No module named zzz' >&2\nexit 3");
    let kit = Kit::with(Options::default(), &[spec_of(&prog)]).await;
    kit.allow_shell();
    let args = json!({ "repoId": kit.id(), "specId": "user:custom" });
    let e = kit.call("jupyter.start", args.clone()).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(e.message.contains("exit code 3"), "{}", e.message);
    assert!(e.message.contains("No module named zzz"), "{}", e.message);

    let sessions = kit.call("jupyter.list", json!({ "repoId": kit.id() })).await.unwrap()["sessions"].clone();
    let s = &sessions[0];
    assert_eq!((s["state"].as_str(), s["pid"].is_null(), s["implementation"].is_null()), (Some("dead"), true, true));
    assert_eq!(s["message"], e.message.as_str());
    assert_eq!((s["displayName"].as_str(), s["specId"].as_str(), s["variables"].as_bool()), (Some("Custom"), Some("user:custom"), Some(false)));
    let id = s["id"].as_str().unwrap().to_owned();
    // Its connection file is gone, with its pid file.
    assert!(std::fs::read_dir(kit.run_dir()).unwrap().next().is_none());

    // The events: started, then dead.
    kit.wait(5, |f| (f.event == "jupyter.started" && f.data["id"] == id.as_str() && f.data["displayName"] == "Custom").then_some(())).await;
    kit.wait(5, |f| (f.event == "jupyter.state" && f.data["id"] == id.as_str() && f.data["state"] == "dead").then_some(())).await;

    // A dead session runs nothing, starts again when asked (and stops again the same way), and can be stopped.
    let e = kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "1" })).await.unwrap_err();
    assert_eq!((e.code, e.message.as_str()), ("E_CONFLICT", "The Jupyter kernel is not ready."));
    let e = kit.call("jupyter.restart", json!({ "repoId": kit.id(), "id": id })).await.unwrap_err();
    assert!(e.message.contains("exit code 3"), "{}", e.message);
    let r = kit.call("jupyter.stop", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    assert_eq!(r, json!({ "stopped": true }));
    kit.wait(5, |f| (f.event == "jupyter.stopped" && f.data["id"] == id.as_str()).then_some(())).await;
    let r = kit.call("jupyter.list", json!({})).await.unwrap();
    assert_eq!(r["sessions"].as_array().unwrap().len(), 0);
    let e = kit.call("jupyter.stop", json!({ "repoId": kit.id(), "id": id })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
}

#[tokio::test]
async fn a_kernel_that_does_not_answer_is_stopped_at_the_time_limit() {
    let dir = tempfile::tempdir().unwrap();
    let pids = dir.path().join("pids");
    let prog = script(dir.path(), "hang", &format!("echo $$ >> {}\nexec sleep 60", pids.display()));
    let kit = Kit::with(Options { boot: Some(Duration::from_millis(1500)), ..Default::default() }, &[spec_of(&prog)]).await;
    kit.allow_shell();
    let started = Instant::now();
    let e = kit.call("jupyter.start", json!({ "repoId": kit.id(), "specId": "user:custom" })).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE", "{}", e.message);
    assert!(started.elapsed() < Duration::from_secs(10));
    let pid: u64 = std::fs::read_to_string(&pids).unwrap().trim().parse().unwrap();
    assert!(gone(pid).await, "a start that fails leaves no process");
    let sessions = kit.call("jupyter.list", json!({})).await.unwrap()["sessions"].clone();
    assert_eq!(sessions[0]["state"], "dead");
    assert!(std::fs::read_dir(kit.run_dir()).unwrap().next().is_none(), "no connection file stays");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_repo_has_at_most_four_kernels_and_they_stop_with_the_consent() {
    let dir = tempfile::tempdir().unwrap();
    let pids = dir.path().join("pids");
    let prog = script(dir.path(), "hang", &format!("echo $$ >> {}\nexec sleep 60", pids.display()));
    let kit = Arc::new(Kit::with(Options { boot: Some(Duration::from_secs(30)), ..Default::default() }, &[spec_of(&prog)]).await);
    kit.allow_shell();
    let args = json!({ "repoId": kit.id(), "specId": "user:custom" });
    let starts: Vec<_> = (0..4)
        .map(|_| {
            let (kit, args) = (kit.clone(), args.clone());
            tokio::spawn(async move { kit.call("jupyter.start", args).await })
        })
        .collect();
    let mut tries = 0;
    while kit.call("jupyter.list", json!({})).await.unwrap()["sessions"].as_array().unwrap().len() < 4 {
        tries += 1;
        assert!(tries < 100, "four sessions start");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let e = kit.call("jupyter.start", args).await.unwrap_err();
    assert_eq!(e.code, "E_LIMIT");
    assert_eq!(e.message, "A repo can have at most 4 Jupyter kernels.");

    // Wait for the four processes, then take back the consent: they stop, and the starts end.
    let mut tries = 0;
    let pid_list = loop {
        let text = std::fs::read_to_string(&pids).unwrap_or_default();
        if text.lines().count() == 4 {
            break text.lines().map(|l| l.trim().parse::<u64>().unwrap()).collect::<Vec<_>>();
        }
        tries += 1;
        assert!(tries < 100, "four processes");
        tokio::time::sleep(Duration::from_millis(50)).await;
    };
    kit.call("repo.revoke", json!({ "repoId": kit.id(), "scope": "shell" })).await.unwrap();
    for pid in pid_list {
        assert!(gone(pid).await, "{pid} stopped with the consent");
    }
    for s in starts {
        assert!(s.await.unwrap().is_err());
    }
    let list = kit.call("jupyter.list", json!({})).await.unwrap();
    assert_eq!(list["sessions"].as_array().unwrap().len(), 0);
    for _ in 0..4 {
        let reason = kit.wait(5, |f| (f.event == "jupyter.stopped").then(|| f.data["reason"].clone())).await;
        assert_eq!(reason, "consent");
    }
    // A start now needs the consent again.
    let e = kit.call("jupyter.start", json!({ "repoId": kit.id(), "specId": "user:custom" })).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
}

#[tokio::test]
async fn kernels_of_a_crash_that_were_left_behind_stop_at_the_next_start() {
    // A process in its own group, as a kernel is, that the connection file names in its command.
    let dir = tempfile::tempdir().unwrap();
    let kit = Kit::new().await;
    let run = kit.run_dir();
    std::fs::create_dir_all(&run).unwrap();
    let conn = run.join("jk_left000001.json");
    std::fs::write(&conn, "{}").unwrap();
    let prog = script(dir.path(), "left", "sleep 60");
    use std::os::unix::process::CommandExt;
    let mut ours = std::process::Command::new(&prog).arg(&conn).process_group(0).spawn().unwrap();
    // A process that is not ours has a pid file too: it must stay.
    let mut other = std::process::Command::new(&prog).arg("some-other-file").process_group(0).spawn().unwrap();
    std::fs::write(run.join("jk_left000001.pid"), ours.id().to_string()).unwrap();
    std::fs::write(conn.with_file_name("jk_left000002.json"), "{}").unwrap();
    std::fs::write(run.join("jk_left000002.pid"), other.id().to_string()).unwrap();
    // The next start of the module.
    let mut r = enigma_core::Registry::new();
    let _again = crate::register(&mut r, &kit.core);
    assert!(ours.wait().is_ok(), "our process stopped");
    assert!(alive(u64::from(other.id())), "the other process did not");
    assert!(std::fs::read_dir(&run).unwrap().next().is_none(), "the files are gone");
    // The other process, and the sleep that it started, stop here (they are in their own group).
    // SAFETY: kill(2) on the process group of a process that this test started.
    unsafe { libc::kill(-(other.id() as i32), libc::SIGKILL) };
    let _ = other.wait();
}

// ---- A real IPython kernel ------------------------------------------------------------------------------------

macro_rules! needs_ipykernel {
    () => {
        match python() {
            Some(p) => p,
            None => {
                eprintln!("skipped: no Python with ipykernel on this computer");
                return;
            }
        }
    };
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_kernel_starts_runs_code_and_shows_what_it_made() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python(py).await;

    // Start: the session, and its connection file that only you can read.
    let r = kit.call("jupyter.start", json!({ "repoId": kit.id(), "specId": "user:testpy" })).await.unwrap();
    let s = &r["session"];
    let id = s["id"].as_str().unwrap().to_owned();
    assert!(crate::manager::valid_session_id(&id));
    assert_eq!(
        (s["state"].as_str(), s["implementation"].as_str(), s["language"].as_str(), s["variables"].as_bool(), s["displayName"].as_str()),
        (Some("idle"), Some("ipython"), Some("python"), Some(true), Some("Test Python"))
    );
    assert_eq!((s["repoId"].as_str(), s["specId"].as_str(), s["message"].is_null()), (Some(kit.id()), Some("user:testpy"), true));
    assert!(s["banner"].as_str().is_some_and(|b| b.contains("Python")));
    assert!(s["startedAt"].as_str().is_some_and(|t| t.ends_with('Z')));
    let pid = s["pid"].as_u64().unwrap();
    kit.wait(5, |f| (f.event == "jupyter.state" && f.data["id"] == id.as_str() && f.data["state"] == "idle").then_some(())).await;

    use std::os::unix::fs::PermissionsExt;
    let conn_file = kit.run_dir().join(format!("{id}.json"));
    assert_eq!(std::fs::metadata(&conn_file).unwrap().permissions().mode() & 0o777, 0o600);
    assert_eq!(std::fs::metadata(kit.run_dir()).unwrap().permissions().mode() & 0o777, 0o700);
    let info: Value = serde_json::from_slice(&std::fs::read(&conn_file).unwrap()).unwrap();
    assert_eq!((info["ip"].as_str(), info["transport"].as_str(), info["signature_scheme"].as_str()), (Some("127.0.0.1"), Some("tcp"), Some("hmac-sha256")));
    let key = info["key"].as_str().unwrap();
    assert!(key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()));
    let ports: std::collections::BTreeSet<u64> = ["shell_port", "iopub_port", "stdin_port", "control_port", "hb_port"].iter().map(|k| info[*k].as_u64().unwrap()).collect();
    assert_eq!(ports.len(), 5);
    assert_eq!(std::fs::read_to_string(conn_file.with_extension("pid")).unwrap(), pid.to_string());
    // The kernel has its own process group, so an interrupt reaches what it starts and nothing else.
    // SAFETY: getpgid(2) only reads.
    assert_eq!(unsafe { libc::getpgid(pid as i32) }, pid as i32);
    // Another start gets another key.
    let id2 = kit.start_py().await;
    let info2: Value = serde_json::from_slice(&std::fs::read(kit.run_dir().join(format!("{id2}.json"))).unwrap()).unwrap();
    assert_ne!(info2["key"], info["key"]);
    kit.call("jupyter.stop", json!({ "repoId": kit.id(), "id": id2 })).await.unwrap();

    // 1+1.
    let out = kit.run(&id, "1+1").await;
    let kinds: Vec<&str> = out.iter().map(|o| o["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["input", "result", "done"], "{out:?}");
    assert_eq!((out[0]["code"].as_str(), out[0]["count"].as_u64()), (Some("1+1"), Some(1)));
    assert!(out[0]["at"].as_u64().unwrap() > 1_700_000_000_000);
    assert_eq!((out[1]["data"]["text/plain"].as_str(), out[1]["count"].as_u64()), (Some("2"), Some(1)));
    assert_eq!((out[2]["status"].as_str(), out[2]["count"].as_u64()), (Some("ok"), Some(1)));
    // The variables come with the end of the run: none yet.
    assert_eq!(out[2]["vars"], json!([]));
    assert!(out[2]["at"].as_u64().unwrap() >= out[0]["at"].as_u64().unwrap());

    // Streams, variables after the run.
    let out = kit.run(&id, "x = [1.5, 2, 3]\nname = 'moss'\nimport sys\nprint('hello')\nprint('oops', file=sys.stderr)").await;
    let streams: Vec<(String, String)> = out
        .iter()
        .filter(|o| o["type"] == "stream")
        .map(|o| (o["name"].as_str().unwrap().to_owned(), o["text"].as_str().unwrap().to_owned()))
        .collect();
    assert!(streams.contains(&("stdout".into(), "hello\n".into())), "{streams:?}");
    assert!(streams.contains(&("stderr".into(), "oops\n".into())), "{streams:?}");
    let done = out.last().unwrap();
    assert_eq!(done["type"], "done", "the done comes after the last output");
    assert_eq!(
        done["vars"],
        json!([
            { "name": "name", "type": "str", "module": "builtins", "size": "4", "value": "'moss'" },
            { "name": "x", "type": "list", "module": "builtins", "size": "3", "value": "[1.5, 2, 3]" },
        ]),
        "modules and functions stay out, as do names that start with an underscore"
    );

    // The Variable Explorer.
    let r = kit.call("jupyter.variables", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    assert_eq!(r["variables"], done["vars"]);
    let r = kit.call("jupyter.variables", json!({ "repoId": kit.id(), "id": id, "preview": true })).await.unwrap();
    let rows = r["variables"].as_array().unwrap();
    assert_eq!(rows[0]["preview"], json!({ "kind": "text", "text": "'moss'" }));
    assert_eq!(rows[1]["preview"], json!({ "kind": "nums", "values": [1.5, 2.0, 3.0] }));
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "x" })).await.unwrap();
    assert_eq!(
        r["variable"],
        json!({
            "name": "x", "type": "list", "module": "builtins", "size": "3", "kind": "table",
            "columns": ["type", "value"], "index": ["0", "1", "2"],
            "rows": [["float", "1.5"], ["int", "2"], ["int", "3"]],
        })
    );
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "name" })).await.unwrap();
    assert_eq!(r["variable"]["kind"], "text");
    assert_eq!(r["variable"]["text"], "moss");
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "nothing" })).await.unwrap();
    assert_eq!(r["variable"], json!({ "name": "nothing", "missing": true }));
    // A name with quotes and a backslash cannot leave its string.
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "a\"); import os; (\"\\" })).await.unwrap();
    assert_eq!(r["variable"]["missing"], true);

    // An error: the traceback, and no variables.
    let out = kit.run(&id, "1/0").await;
    let err = first(&out, "error");
    assert_eq!((err["ename"].as_str(), err["evalue"].as_str()), (Some("ZeroDivisionError"), Some("division by zero")));
    assert!(err["traceback"].as_array().unwrap().len() >= 2);
    let done = out.last().unwrap();
    assert_eq!((done["status"].as_str(), done["vars"].is_null()), (Some("error"), true));

    // What a cell can show: html, a display that updates, a clear, an image, and a type that Moss does not keep.
    let out = kit
        .run(
            &id,
            "from IPython.display import display, HTML, clear_output\n\
             display(HTML('<b>hi</b>'))\n\
             h = display('first', display_id='abc')\n\
             h.update('second')\n\
             clear_output(wait=True)\n\
             display({'image/png': 'iVBOR\\nw0KGgo=', 'application/x-bogus': 'no', 'text/plain': 'img'}, raw=True)",
        )
        .await;
    let html = out.iter().find(|o| o["type"] == "display" && o["data"]["text/html"].is_string()).unwrap();
    assert_eq!(html["data"]["text/html"], "<b>hi</b>");
    let shown = out.iter().find(|o| o["type"] == "display" && o["displayId"] == "abc").unwrap();
    assert_eq!(shown["data"]["text/plain"], "'first'");
    let update = first(&out, "update");
    assert_eq!((update["displayId"].as_str(), update["data"]["text/plain"].as_str()), (Some("abc"), Some("'second'")));
    assert_eq!(first(&out, "clear")["wait"], true);
    let img = out.iter().find(|o| o["data"]["image/png"].is_string()).unwrap();
    assert_eq!(img["data"], json!({ "image/png": "iVBORw0KGgo=", "text/plain": "img" }));

    // Help, completions (UTF-16 positions, with an emoji before them), and the lines that a console needs.
    let r = kit.call("jupyter.inspect", json!({ "repoId": kit.id(), "id": id, "code": "len", "cursor": 3 })).await.unwrap();
    assert_eq!(r["found"], true);
    assert!(r["text"].as_str().unwrap().contains("number of items"), "{r}");
    assert!(!r["text"].as_str().unwrap().contains('\u{1b}'), "no ANSI");
    let r = kit.call("jupyter.inspect", json!({ "repoId": kit.id(), "id": id, "code": "zzqqxx", "cursor": 6 })).await.unwrap();
    assert_eq!(r["found"], false);
    // A cursor after the end of the code is held at its end.
    let r = kit.call("jupyter.inspect", json!({ "repoId": kit.id(), "id": id, "code": "len", "cursor": 99 })).await.unwrap();
    assert_eq!(r["found"], true);
    let r = kit.call("jupyter.complete", json!({ "repoId": kit.id(), "id": id, "code": "pri", "cursor": 3 })).await.unwrap();
    assert!(r["matches"].as_array().unwrap().contains(&json!("print")), "{r}");
    assert_eq!((r["from"].as_u64(), r["to"].as_u64()), (Some(0), Some(3)));
    let r = kit.call("jupyter.complete", json!({ "repoId": kit.id(), "id": id, "code": "x='\u{1F600}'\npri", "cursor": 10 })).await.unwrap();
    assert!(r["matches"].as_array().unwrap().contains(&json!("print")), "{r}");
    assert_eq!((r["from"].as_u64(), r["to"].as_u64()), (Some(7), Some(10)), "the emoji counts as two units");
    let r = kit.call("jupyter.is-complete", json!({ "repoId": kit.id(), "id": id, "code": "for i in range(3):" })).await.unwrap();
    assert_eq!((r["status"].as_str(), r["indent"].as_str()), (Some("incomplete"), Some("    ")));
    let r = kit.call("jupyter.is-complete", json!({ "repoId": kit.id(), "id": id, "code": "1+1" })).await.unwrap();
    assert_eq!(r["status"], "complete");
    let r = kit.call("jupyter.is-complete", json!({ "repoId": kit.id(), "id": id, "code": "def f(:" })).await.unwrap();
    assert_eq!(r["status"], "invalid");

    // None of these questions went into the output of the console.
    let r = kit.call("jupyter.attach", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    let all: Vec<&str> = r["outputs"].as_array().unwrap().iter().map(|o| o["output"]["code"].as_str().unwrap_or("")).collect();
    assert!(all.iter().all(|c| !c.contains("_moss_") && !c.contains("inspect") && *c != "len"), "{all:?}");

    // Stop: the process, its group and its files are gone.
    let r = kit.call("jupyter.stop", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    assert_eq!(r, json!({ "stopped": true }));
    kit.wait(5, |f| (f.event == "jupyter.stopped" && f.data["id"] == id.as_str() && f.data["repoId"] == kit.id()).then_some(())).await;
    assert!(gone(pid).await);
    assert!(!conn_file.exists() && !conn_file.with_extension("pid").exists());
    let e = kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "1" })).await.unwrap_err();
    assert_eq!(e.code, "E_NOT_FOUND");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_kernel_asks_for_input_is_interrupted_and_restarts() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python(py).await;
    let id = kit.start_py().await;
    let r = kit.call("jupyter.attach", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    let pid = r["session"]["pid"].as_u64().unwrap();
    let args = |extra: Value| {
        let mut a = json!({ "repoId": kit.id(), "id": id });
        a.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        a
    };

    // No request is waiting.
    let e = kit.call("jupyter.input", args(json!({ "value": "x" }))).await.unwrap_err();
    assert_eq!((e.code, e.message.as_str()), ("E_CONFLICT", "The kernel does not wait for input."));

    // input(): the prompt comes as an output, the answer goes back, and the run ends.
    let run = kit.call("jupyter.execute", args(json!({ "code": "who = input('name? ')\nprint('hi', who)" }))).await.unwrap()["msgId"].as_str().unwrap().to_owned();
    let prompt = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "input-request").then(|| f.data["output"].clone())).await;
    assert_eq!((prompt["prompt"].as_str(), prompt["password"].as_bool(), prompt["msgId"].as_str()), (Some("name? "), Some(false), Some(run.as_str())));
    kit.call("jupyter.input", args(json!({ "value": "Zed" }))).await.unwrap();
    let reply = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "input-reply").then(|| f.data["output"].clone())).await;
    assert_eq!(reply["value"], "Zed");
    let text = kit
        .wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "stream" && f.data["output"]["name"] == "stdout").then(|| f.data["output"]["text"].clone()))
        .await;
    assert_eq!(text, "hi Zed\n");
    kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "done" && f.data["output"]["msgId"] == run.as_str()).then_some(())).await;
    let e = kit.call("jupyter.input", args(json!({ "value": "x" }))).await.unwrap_err();
    assert_eq!(e.code, "E_CONFLICT", "the answer was taken");

    // A password does not go into the output.
    let run = kit.call("jupyter.execute", args(json!({ "code": "import getpass\nsecret = getpass.getpass('pw: ')" }))).await.unwrap()["msgId"].as_str().unwrap().to_owned();
    let prompt = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "input-request").then(|| f.data["output"].clone())).await;
    assert_eq!((prompt["prompt"].as_str(), prompt["password"].as_bool()), (Some("pw: "), Some(true)));
    kit.call("jupyter.input", args(json!({ "value": "hunter2" }))).await.unwrap();
    let reply = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "input-reply").then(|| f.data["output"].clone())).await;
    assert_eq!(reply["value"], "");
    kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "done" && f.data["output"]["msgId"] == run.as_str()).then_some(())).await;
    let r = kit.call("jupyter.variable", args(json!({ "name": "secret" }))).await.unwrap();
    assert_eq!(r["variable"]["text"], "hunter2", "the kernel got the password");

    // An interrupt stops a sleep.
    let run = kit.call("jupyter.execute", args(json!({ "code": "import time\nx = 1\nprint('sleeping', flush=True)\ntime.sleep(60)" }))).await.unwrap()["msgId"].as_str().unwrap().to_owned();
    // An interrupt before the cell runs would be lost: the cell says when it sleeps.
    kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "stream" && f.data["output"]["text"] == "sleeping\n").then_some(())).await;
    // And not while Python still flushes the line: a signal in there is lost, or breaks a lock of the kernel.
    tokio::time::sleep(Duration::from_millis(400)).await;
    let r = kit.call("jupyter.interrupt", args(json!({}))).await.unwrap();
    assert_eq!(r, json!({ "ok": true }));
    let err = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "error" && f.data["output"]["msgId"] == run.as_str()).then(|| f.data["output"].clone())).await;
    assert_eq!(err["ename"], "KeyboardInterrupt");
    let done = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "done" && f.data["output"]["msgId"] == run.as_str()).then(|| f.data["output"].clone())).await;
    assert_eq!(done["status"], "error");
    // The "done" comes after the "idle" of its run: the kernel is idle again.
    let list = kit.call("jupyter.list", json!({})).await.unwrap();
    assert_eq!(list["sessions"][0]["state"], "idle");
    // The kernel lives, and kept what it had.
    let out = kit.run(&id, "x + 1").await;
    assert_eq!(first(&out, "result")["data"]["text/plain"], "2");

    // Restart: a new process, no variables, and the output starts again.
    let r = kit.call("jupyter.restart", args(json!({}))).await.unwrap();
    let s = &r["session"];
    assert_eq!((s["state"].as_str(), s["id"].as_str(), s["message"].is_null()), (Some("idle"), Some(id.as_str()), true));
    let pid2 = s["pid"].as_u64().unwrap();
    assert_ne!(pid2, pid);
    assert!(gone(pid).await, "the old process stopped");
    kit.wait(5, |f| (f.event == "jupyter.state" && f.data["id"] == id.as_str() && f.data["state"] == "restarting").then_some(())).await;
    let r = kit.call("jupyter.variables", args(json!({}))).await.unwrap();
    assert_eq!(r["variables"], json!([]), "the variables went away");
    let r = kit.call("jupyter.attach", args(json!({}))).await.unwrap();
    let outputs = r["outputs"].as_array().unwrap();
    assert_eq!(outputs.len(), 1, "{outputs:?}");
    assert_eq!(outputs[0]["output"], json!({ "type": "restart", "msgId": "" }));
    assert!(outputs[0]["seq"].as_u64().unwrap() > 1, "the numbers go on");
    assert_eq!(r["seq"], outputs[0]["seq"]);
    let out = kit.run(&id, "1+2").await;
    assert_eq!(first(&out, "result")["data"]["text/plain"], "3");
    // A kernel that is still running when the engine goes away stops with it.
    drop(kit);
    assert!(gone(pid2).await, "a kernel stops when the engine is dropped");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn output_goes_to_the_connections_that_show_the_session() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python(py).await;
    let id = kit.start_py().await;
    let other = Conn::new();
    let a = kit.conn.id;
    let args = json!({ "repoId": kit.id(), "id": id });

    let conns_of = |out: &Value| out.as_array().unwrap().iter().map(|c| c.as_u64().unwrap()).collect::<Vec<_>>();
    let conns_after = |code: &'static str| {
        let (kit, id) = (&kit, id.clone());
        async move {
            kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": code })).await.unwrap();
            kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "done").then(|| serde_json::json!(f.to.as_deref().unwrap_or_default()))).await
        }
    };
    // The connection that started the session shows it.
    assert_eq!(conns_of(&conns_after("1").await), [a]);
    // Another one attaches, and gets the history first.
    let r = kit.call_as(&other, "jupyter.attach", args.clone()).await.unwrap();
    let kinds: Vec<&str> = r["outputs"].as_array().unwrap().iter().map(|o| o["output"]["type"].as_str().unwrap()).collect();
    assert_eq!(kinds, ["input", "result", "done"]);
    let seqs: Vec<u64> = r["outputs"].as_array().unwrap().iter().map(|o| o["seq"].as_u64().unwrap()).collect();
    assert_eq!((seqs[0] < seqs[1] && seqs[1] < seqs[2], r["seq"].as_u64()), (true, Some(seqs[2])));
    let mut both = vec![a, other.id];
    both.sort_unstable();
    assert_eq!(conns_of(&conns_after("2").await), both);
    // It detaches (once), or its connection ends: the output stops going to it.
    assert_eq!(kit.call_as(&other, "jupyter.detach", args.clone()).await.unwrap(), json!({ "detached": true }));
    assert_eq!(kit.call_as(&other, "jupyter.detach", args.clone()).await.unwrap(), json!({ "detached": false }));
    assert_eq!(conns_of(&conns_after("3").await), [a]);
    kit.call_as(&other, "jupyter.attach", args.clone()).await.unwrap();
    kit.engine.disconnect(&other);
    assert_eq!(conns_of(&conns_after("4").await), [a]);
    // The kernel goes on when the connection that started it ends: the next connection attaches.
    kit.engine.disconnect(&kit.conn);
    let out = kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "5" })).await.unwrap();
    assert!(out["msgId"].is_string());
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let r = kit.call("jupyter.attach", args).await.unwrap();
    let results: Vec<&str> = r["outputs"].as_array().unwrap().iter().filter(|o| o["output"]["type"] == "result").map(|o| o["output"]["data"]["text/plain"].as_str().unwrap()).collect();
    assert_eq!(results, ["1", "2", "3", "4", "5"], "nothing was lost while no connection showed it");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_real_kernel_that_crashes_is_dead_and_starts_again_and_stops_with_the_consent() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python(py).await;
    let id = kit.start_py().await;
    let args = json!({ "repoId": kit.id(), "id": id });
    let before = kit.call("jupyter.list", json!({})).await.unwrap()["sessions"][0]["pid"].as_u64().unwrap();

    kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "import os\nos._exit(7)" })).await.unwrap();
    kit.wait(20, |f| (f.event == "jupyter.state" && f.data["id"] == id.as_str() && f.data["state"] == "dead").then_some(())).await;
    let s = kit.call("jupyter.list", json!({ "repoId": kit.id() })).await.unwrap()["sessions"][0].clone();
    assert_eq!((s["state"].as_str(), s["pid"].is_null()), (Some("dead"), true));
    assert!(s["message"].as_str().unwrap().contains("exit code 7"), "{s}");
    assert!(gone(before).await);
    let dead_calls = [
        ("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "1" })),
        ("jupyter.variables", args.clone()),
        ("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "x" })),
        ("jupyter.interrupt", args.clone()),
        ("jupyter.inspect", json!({ "repoId": kit.id(), "id": id, "code": "1", "cursor": 1 })),
        ("jupyter.input", json!({ "repoId": kit.id(), "id": id, "value": "x" })),
    ];
    for (call, a) in dead_calls {
        let e = kit.call(call, a).await.unwrap_err();
        assert_eq!((e.code, e.message.as_str()), ("E_CONFLICT", "The Jupyter kernel is not ready."), "{call}");
    }
    // A history that a screen can still attach.
    assert!(kit.call("jupyter.attach", args.clone()).await.is_ok());

    // Start again: a new process, in the same session.
    let r = kit.call("jupyter.restart", args.clone()).await.unwrap();
    assert_eq!((r["session"]["state"].as_str(), r["session"]["message"].is_null()), (Some("idle"), true));
    let pid = r["session"]["pid"].as_u64().unwrap();
    let out = kit.run(&id, "40+2").await;
    assert_eq!(first(&out, "result")["data"]["text/plain"], "42");

    // The consent goes: the kernel stops, and so does its session.
    kit.call("repo.revoke", json!({ "repoId": kit.id(), "scope": "shell" })).await.unwrap();
    assert!(gone(pid).await, "the kernel stopped with the consent");
    let reason = kit.wait(5, |f| (f.event == "jupyter.stopped" && f.data["id"] == id.as_str()).then(|| f.data["reason"].clone())).await;
    assert_eq!(reason, "consent");
    let e = kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "1" })).await.unwrap_err();
    assert_eq!(e.code, "E_DENIED");
    assert_eq!(e.details.unwrap()["consent"], "needed");
    // The list still shows what runs, with no consent: nothing.
    assert_eq!(kit.call("jupyter.list", json!({})).await.unwrap(), json!({ "sessions": [] }));

    // A new consent and a new session; then the project leaves the list: the kernel stops too.
    kit.allow_shell();
    let id = kit.start_py().await;
    let pid = kit.call("jupyter.list", json!({})).await.unwrap()["sessions"][0]["pid"].as_u64().unwrap();
    let _ = id;
    kit.call("repo.unmount", json!({ "repoId": kit.id() })).await.unwrap();
    assert!(gone(pid).await, "the kernel stopped when the project left the list");
    let reason = kit.wait(5, |f| (f.event == "jupyter.stopped").then(|| f.data["reason"].clone())).await;
    assert_eq!(reason, "the repo is not mounted now");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kernel_with_the_interrupt_mode_message_is_interrupted_by_a_message() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python_spec(py, Options::default(), json!({ "interrupt_mode": "message" })).await;
    let id = kit.start_py().await;
    let args = json!({ "repoId": kit.id(), "id": id });
    let run = kit.call("jupyter.execute", json!({ "repoId": kit.id(), "id": id, "code": "import time\nprint('sleeping', flush=True)\ntime.sleep(60)" })).await.unwrap()["msgId"].as_str().unwrap().to_owned();
    kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "stream" && f.data["output"]["text"] == "sleeping\n").then_some(())).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(kit.call("jupyter.interrupt", args.clone()).await.unwrap(), json!({ "ok": true }));
    let err = kit.wait(20, |f| (f.event == "jupyter.output" && f.data["output"]["type"] == "error" && f.data["output"]["msgId"] == run.as_str()).then(|| f.data["output"].clone())).await;
    assert_eq!(err["ename"], "KeyboardInterrupt");
    // A restart of a kernel that is starting is refused: the screen waits for the start.
    let kit = Arc::new(kit);
    let (a, b) = tokio::join!(kit.call("jupyter.restart", args.clone()), kit.call("jupyter.restart", args.clone()));
    let (ok, refused) = if a.is_ok() { (a, b) } else { (b, a) };
    assert_eq!(ok.unwrap()["session"]["state"], "idle");
    let e = refused.unwrap_err();
    assert_eq!((e.code, e.message.as_str()), ("E_CONFLICT", "The Jupyter kernel is starting."));
}

/// A kernel that comes up at the third try: the first two fail because of their ports.
fn flaky_ports(dir: &std::path::Path, py: &std::path::Path, tries_that_fail: u32) -> std::path::PathBuf {
    // The second try: another program answers on the shell port.
    std::fs::write(
        dir.join("foreign.py"),
        "import json, socket, sys, time\nc = json.load(open(sys.argv[1]))\ns = socket.socket()\ns.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)\ns.bind(('127.0.0.1', c['shell_port']))\ns.listen()\nconn, _ = s.accept()\nconn.sendall(b'x' * 64)\ntime.sleep(30)\n",
    )
    .unwrap();
    script(
        dir,
        "flaky",
        &format!(
            "n=$(cat {count} 2>/dev/null || echo 0)\nn=$((n+1))\necho $n > {count}\n\
             if [ $n -eq 1 ]; then echo \"zmq.error.ZMQError: Address already in use (addr='tcp://127.0.0.1:1')\" >&2; exit 1; fi\n\
             if [ $n -eq 2 ] && [ {fail} -ge 2 ]; then exec {py} {foreign} \"$1\"; fi\n\
             if [ $n -le {fail} ]; then echo \"zmq.error.ZMQError: Address already in use\" >&2; exit 1; fi\n\
             exec {py} -m ipykernel_launcher -f \"$1\"",
            count = dir.join("count").display(),
            fail = tries_that_fail,
            py = py.display(),
            foreign = dir.join("foreign.py").display(),
        ),
    )
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_kernel_whose_ports_were_taken_starts_again_with_new_ports() {
    let py = needs_ipykernel!();
    let dir = tempfile::tempdir().unwrap();
    let prog = flaky_ports(dir.path(), py, 2);
    let base = std::process::Command::new(py).args(["-c", "import site; print(site.getuserbase())"]).output().unwrap();
    let spec = json!({
        "argv": [prog, "{connection_file}"], "display_name": "Flaky", "language": "python",
        "env": { "PYTHONUSERBASE": String::from_utf8_lossy(&base.stdout).trim() },
    });
    let kit = Kit::with(Options::default(), &[("flaky", spec.to_string())]).await;
    kit.allow_shell();
    // Try 1: the process says that a port is in use. Try 2: a program that is not a kernel answers on the shell port.
    // Try 3: a kernel. The screen sees one start.
    let r = kit.call("jupyter.start", json!({ "repoId": kit.id(), "specId": "user:flaky" })).await.unwrap();
    assert_eq!((r["session"]["state"].as_str(), r["session"]["implementation"].as_str()), (Some("idle"), Some("ipython")));
    assert_eq!(std::fs::read_to_string(dir.path().join("count")).unwrap().trim(), "3");
    let id = r["session"]["id"].as_str().unwrap().to_owned();
    let out = kit.run(&id, "6*7").await;
    assert_eq!(first(&out, "result")["data"]["text/plain"], "42");
    // The tries left no state event of a dead kernel.
    let list = kit.call("jupyter.list", json!({})).await.unwrap();
    assert_eq!(list["sessions"].as_array().unwrap().len(), 1);
    let mut rx = kit.events.lock().await;
    let mut states = Vec::new();
    while let Ok(f) = rx.try_recv() {
        if f.event == "jupyter.state" {
            states.push(f.data["state"].as_str().unwrap().to_owned());
        }
    }
    assert!(!states.contains(&"dead".to_owned()), "{states:?}");
    drop(rx);

    // A start that is refused at each try gives the last reason, after three tries.
    let dir = tempfile::tempdir().unwrap();
    let prog = flaky_ports(dir.path(), py, 9);
    let spec = json!({ "argv": [prog, "{connection_file}"], "display_name": "Taken", "language": "python" });
    let kit = Kit::with(Options::default(), &[("taken", spec.to_string())]).await;
    kit.allow_shell();
    let e = kit.call("jupyter.start", json!({ "repoId": kit.id(), "specId": "user:taken" })).await.unwrap_err();
    assert_eq!(e.code, "E_UNAVAILABLE");
    assert!(e.details.is_none(), "the mark of the handshake stays inside");
    assert_eq!(std::fs::read_to_string(dir.path().join("count")).unwrap().trim(), "3");
    assert!(e.message.contains("Address already in use") || e.message.contains("speak ZMTP"), "{}", e.message);
}

struct Redact;

impl Masker for Redact {
    fn mask(&self, text: &str) -> String {
        text.replace("s3cr3t-value", "******")
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_masker_hides_secrets_in_everything_that_a_kernel_shows() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python(py).await;
    kit.jupyter.set_masker(Arc::new(Redact));
    let id = kit.start_py().await;
    let out = kit.run(&id, "token = 's3cr3t-value'\nprint(token)\ntoken").await;
    let seen = serde_json::to_string(&out).unwrap();
    assert!(!seen.contains("s3cr3t-value"), "{seen}");
    assert_eq!(first(&out, "input")["code"], "token = '******'\nprint(token)\ntoken");
    assert_eq!(first(&out, "stream")["text"], "******\n");
    assert_eq!(first(&out, "result")["data"]["text/plain"], "'******'");
    let done = out.last().unwrap();
    assert_eq!(done["vars"][0]["value"], "'******'");
    let out = kit.run(&id, "raise ValueError(token)").await;
    assert_eq!(first(&out, "error")["evalue"], "******");
    assert!(!serde_json::to_string(&out).unwrap().contains("s3cr3t-value"));
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "token" })).await.unwrap();
    assert_eq!(r["variable"]["text"], "******");
    let r = kit.call("jupyter.variables", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    assert_eq!(r["variables"][0]["value"], "'******'");
    let r = kit.call("jupyter.attach", json!({ "repoId": kit.id(), "id": id })).await.unwrap();
    assert!(!r.to_string().contains("s3cr3t-value"), "the history is masked too");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_variable_explorer_shows_tables_and_arrays_when_pandas_and_numpy_are_there() {
    let py = needs_ipykernel!();
    let kit = Kit::with_python(py).await;
    let id = kit.start_py().await;
    let out = kit.run(&id, "import pandas as pd, numpy as np\ndf = pd.DataFrame({'a': [1, 2, 3], 'b': ['x', 'y', 'z']})\narr = np.arange(5)\nm = np.zeros((2, 3))").await;
    if first(&out, "done")["status"] != "ok" {
        eprintln!("skipped: no pandas or numpy in this kernel");
        return;
    }
    let r = kit.call("jupyter.variables", json!({ "repoId": kit.id(), "id": id, "preview": true })).await.unwrap();
    let rows = r["variables"].as_array().unwrap();
    let get = |name: &str| rows.iter().find(|v| v["name"] == name).unwrap_or_else(|| panic!("no {name}"));
    assert_eq!((get("df")["type"].as_str(), get("df")["size"].as_str()), (Some("DataFrame"), Some("3 x 2")));
    assert_eq!(get("df")["preview"]["kind"], "table");
    assert_eq!(get("df")["preview"]["columns"], json!(["a", "b"]));
    assert_eq!(get("df")["preview"]["rows"].as_array().unwrap().len(), 2);
    assert_eq!(get("arr")["preview"], json!({ "kind": "nums", "values": [0.0, 1.0, 2.0, 3.0, 4.0] }));
    assert_eq!(get("m")["size"], "2 x 3");
    assert!(get("m")["preview"].is_null() || get("m").get("preview").is_none());
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "df" })).await.unwrap();
    let v = &r["variable"];
    assert_eq!((v["kind"].as_str(), v["columns"].clone(), v["index"].clone()), (Some("table"), json!(["a", "b"]), json!(["0", "1", "2"])));
    assert_eq!(v["rows"].as_array().unwrap().len(), 3);
    assert_eq!(v["rows"][0][1], "'x'");
    let r = kit.call("jupyter.variable", json!({ "repoId": kit.id(), "id": id, "name": "m" })).await.unwrap();
    assert_eq!(r["variable"]["columns"], json!(["0", "1", "2"]));
    assert_eq!(r["variable"]["rows"], json!([[0.0, 0.0, 0.0], [0.0, 0.0, 0.0]]));
}

#[tokio::test]
async fn frames_of_the_wire_are_what_the_other_side_reads() {
    // A command frame and a data frame, byte by byte, as the Fake reads them.
    let bytes = [encode_command("READY", &[("Socket-Type", b"SUB")]), encode_frame(b"abc", 0)].concat();
    assert_eq!(bytes[0], COMMAND);
    let mut r = crate::zmtp::FrameReader::new();
    r.push(&bytes);
    assert_eq!(r.frame().unwrap().unwrap().flags, COMMAND);
    assert_eq!(r.frame().unwrap().unwrap().body, b"abc");
    assert!(r.frame().unwrap().is_none());
}
