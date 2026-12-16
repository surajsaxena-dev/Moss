//! Web requests of the security check (`net.ts` of Rumi):
//!
//! - Only https, and only fixed hosts. A redirect of a GET must go to an allowed host too. A POST
//!   follows no redirect: its body would go to another address.
//! - One time limit for the request and its answer (30 seconds).
//! - The answer stops at its size limit, before it holds more bytes.
//! - No cookie, no key and no header of the user goes with a request, and no proxy is used.
//! - Tests use a server on 127.0.0.1; nothing else reaches the network in a test.

use super::cancel::Cancel;
use enigma_core::{EngineError, Result};
use reqwest::{Method, StatusCode, Url, redirect};
use serde_json::Value;
use std::time::Duration;

pub const OSV_HOSTS: &[&str] = &["api.osv.dev"];
pub const NPM_HOSTS: &[&str] = &["registry.npmjs.org"];
pub const OPEN_VSX_HOSTS: &[&str] = &["open-vsx.org"];

pub struct JsonRequest<'a> {
    pub url: &'a str,
    pub hosts: &'a [&'a str],
    /// The name of the service, for the messages: "OSV.dev".
    pub label: &'a str,
    /// The largest answer, in bytes.
    pub max: usize,
    pub body: Option<&'a Value>,
    pub timeout: Duration,
}

impl<'a> JsonRequest<'a> {
    pub fn get(url: &'a str, hosts: &'a [&'a str], label: &'a str, max: usize) -> Self {
        Self { url, hosts, label, max, body: None, timeout: Duration::from_secs(30) }
    }

    pub fn post(url: &'a str, hosts: &'a [&'a str], label: &'a str, max: usize, body: &'a Value) -> Self {
        Self { url, hosts, label, max, body: Some(body), timeout: Duration::from_secs(30) }
    }
}

pub struct Net {
    client: reqwest::Client,
    /// Only a test turns this on: it lets a request go to http://127.0.0.1.
    allow_local: bool,
}

/// True for an address that a request may go to.
fn allowed_url(url: &Url, hosts: &[&str], allow_local: bool) -> bool {
    if !url.username().is_empty() || url.password().is_some() {
        return false;
    }
    match url.scheme() {
        "https" => url.host_str().is_some_and(|h| hosts.contains(&h)) && url.port().is_none(),
        "http" => allow_local && url.host_str() == Some("127.0.0.1"),
        _ => false,
    }
}

impl Net {
    /// The client of Moss: https only, no redirect that the code did not look at, no cookie, no proxy.
    pub fn new() -> Result<Self> {
        Self::build(false)
    }

    #[cfg(test)]
    pub fn local() -> Result<Self> {
        Self::build(true)
    }

    fn build(allow_local: bool) -> Result<Self> {
        let client = reqwest::Client::builder()
            .redirect(redirect::Policy::none())
            .https_only(!allow_local)
            .connect_timeout(Duration::from_secs(10))
            .build()
            .map_err(|e| EngineError::internal(format!("The web client did not start: {e}")))?;
        Ok(Self { client, allow_local })
    }

    /// Send a request and read its JSON answer. The answer is None for 404.
    pub async fn fetch_json(&self, req: &JsonRequest<'_>, cancel: &Cancel) -> Result<Option<Value>> {
        let work = self.fetch_inner(req);
        tokio::select! {
            () = cancel.cancelled() => Err(super::cancel::stopped()),
            r = tokio::time::timeout(req.timeout, work) => match r {
                Ok(r) => r,
                Err(_) => Err(EngineError::unavailable(format!("{} did not answer in time.", req.label))),
            },
        }
    }

    async fn fetch_inner(&self, req: &JsonRequest<'_>) -> Result<Option<Value>> {
        let label = req.label;
        let reach = || EngineError::unavailable(format!("Moss cannot reach {label}. Check the network."));
        let method = if req.body.is_some() { Method::POST } else { Method::GET };
        let mut url = Url::parse(req.url).map_err(|_| EngineError::invalid("A bad web address."))?;
        for _ in 0..4 {
            if !allowed_url(&url, req.hosts, self.allow_local) {
                return Err(EngineError::denied(format!(
                    "Moss does not send this request to {}.",
                    url.host_str().unwrap_or("this host")
                )));
            }
            let mut builder = self
                .client
                .request(method.clone(), url.clone())
                .header(reqwest::header::ACCEPT, "application/json")
                .header(reqwest::header::USER_AGENT, "Moss");
            if let Some(body) = req.body {
                builder = builder.json(body);
            }
            let mut res = builder.send().await.map_err(|_| reach())?;
            let status = res.status();
            if status.is_redirection() {
                let location = res
                    .headers()
                    .get(reqwest::header::LOCATION)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_owned);
                let Some(location) = location.filter(|_| method == Method::GET) else {
                    return Err(EngineError::unavailable(format!("{label} sent a redirect that Moss does not follow.")));
                };
                url = url
                    .join(&location)
                    .map_err(|_| EngineError::unavailable(format!("{label} sent a redirect that Moss does not follow.")))?;
                continue;
            }
            if status == StatusCode::NOT_FOUND {
                return Ok(None);
            }
            if !status.is_success() {
                return Err(EngineError::unavailable(format!("{label} answered {}.", status.as_u16())));
            }
            let big = || EngineError::limit(format!("The answer of {label} is larger than Moss takes."));
            if res.content_length().is_some_and(|n| n > req.max as u64) {
                return Err(big());
            }
            let mut bytes: Vec<u8> = Vec::new();
            while let Some(chunk) = res.chunk().await.map_err(|_| reach())? {
                if bytes.len() + chunk.len() > req.max {
                    return Err(big());
                }
                bytes.extend_from_slice(&chunk);
            }
            return serde_json::from_slice(&bytes)
                .map(Some)
                .map_err(|_| EngineError::unavailable(format!("{label} sent an answer that Moss cannot read.")));
        }
        Err(EngineError::unavailable(format!("{label} sent too many redirects.")))
    }
}

/// A tiny HTTP/1.1 server on 127.0.0.1 for the tests.
#[cfg(test)]
pub mod mock {
    use std::sync::{Arc, Mutex};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    #[derive(Debug, Clone)]
    pub struct Seen {
        pub method: String,
        pub path: String,
        pub headers: Vec<(String, String)>,
        pub body: String,
    }

    pub struct Reply {
        pub status: u16,
        pub headers: Vec<(String, String)>,
        pub body: String,
        /// Say a larger Content-Length than the body.
        pub declared: Option<usize>,
    }

    impl Reply {
        pub fn json(body: &str) -> Self {
            Reply { status: 200, headers: vec![("content-type".into(), "application/json".into())], body: body.to_owned(), declared: None }
        }
        pub fn status(status: u16) -> Self {
            Reply { status, headers: Vec::new(), body: String::new(), declared: None }
        }
    }

    pub struct Server {
        pub base: String,
        pub seen: Arc<Mutex<Vec<Seen>>>,
    }

    impl Server {
        pub async fn start(handler: impl Fn(&Seen) -> Reply + Send + Sync + 'static) -> Server {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let seen = Arc::new(Mutex::new(Vec::new()));
            let handler = Arc::new(handler);
            let log = seen.clone();
            tokio::spawn(async move {
                loop {
                    let Ok((mut sock, _)) = listener.accept().await else { return };
                    let (handler, log) = (handler.clone(), log.clone());
                    tokio::spawn(async move {
                        let mut buf = Vec::new();
                        let mut chunk = [0u8; 8192];
                        let head_end = loop {
                            let n = sock.read(&mut chunk).await.unwrap_or(0);
                            if n == 0 {
                                return;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                            if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                                break p + 4;
                            }
                        };
                        let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
                        let mut lines = head.split("\r\n");
                        let mut first = lines.next().unwrap_or("").split(' ');
                        let (method, path) = (first.next().unwrap_or("").to_owned(), first.next().unwrap_or("").to_owned());
                        let headers: Vec<(String, String)> = lines
                            .filter_map(|l| l.split_once(':').map(|(k, v)| (k.trim().to_lowercase(), v.trim().to_owned())))
                            .collect();
                        let want: usize = headers.iter().find(|(k, _)| k == "content-length").and_then(|(_, v)| v.parse().ok()).unwrap_or(0);
                        while buf.len() < head_end + want {
                            let n = sock.read(&mut chunk).await.unwrap_or(0);
                            if n == 0 {
                                break;
                            }
                            buf.extend_from_slice(&chunk[..n]);
                        }
                        let body = String::from_utf8_lossy(&buf[head_end.min(buf.len())..]).into_owned();
                        let seen = Seen { method, path, headers, body };
                        // The request is on the list while the handler works: a test can wait for it.
                        log.lock().unwrap().push(seen.clone());
                        let reply = handler(&seen);
                        let mut out = format!("HTTP/1.1 {} X\r\ncontent-length: {}\r\nconnection: close\r\n", reply.status, reply.declared.unwrap_or(reply.body.len()));
                        for (k, v) in &reply.headers {
                            out.push_str(&format!("{k}: {v}\r\n"));
                        }
                        out.push_str("\r\n");
                        let _ = sock.write_all(out.as_bytes()).await;
                        let _ = sock.write_all(reply.body.as_bytes()).await;
                        let _ = sock.shutdown().await;
                    });
                }
            });
            Server { base, seen }
        }

        pub fn requests(&self) -> Vec<Seen> {
            self.seen.lock().unwrap().clone()
        }
    }
}

#[cfg(test)]
mod tests {
    use super::mock::{Reply, Server};
    use super::*;
    use serde_json::json;

    #[test]
    fn only_https_to_fixed_hosts() {
        let ok = |u: &str, local: bool| allowed_url(&Url::parse(u).unwrap(), OSV_HOSTS, local);
        assert!(ok("https://api.osv.dev/v1/querybatch", false));
        assert!(!ok("http://api.osv.dev/v1", false));
        assert!(!ok("https://evil.test/v1", false));
        assert!(!ok("https://api.osv.dev:8443/v1", false));
        assert!(!ok("https://user:pass@api.osv.dev/v1", false));
        assert!(!ok("http://127.0.0.1:9/x", false));
        assert!(ok("http://127.0.0.1:9/x", true));
        assert!(!ok("http://localhost:9/x", true));
        assert!(!ok("ftp://api.osv.dev/x", false));
    }

    #[tokio::test]
    async fn production_client_refuses_plain_http() {
        let net = Net::new().unwrap();
        let hosts = ["127.0.0.1"];
        let e = net.fetch_json(&JsonRequest::get("http://127.0.0.1:9/x", &hosts, "X", 100), &Cancel::new()).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
    }

    #[tokio::test]
    async fn gets_and_posts_json_and_reads_404_as_none() {
        let server = Server::start(|r| match r.path.as_str() {
            "/a" => Reply::json("{\"ok\":true}"),
            "/post" => Reply::json(&format!("{{\"got\":{}}}", r.body)),
            "/missing" => Reply::status(404),
            "/err" => Reply::status(500),
            "/junk" => Reply::json("not json"),
            "/big" => Reply { declared: Some(10_000), ..Reply::json("{}") },
            _ => Reply::status(404),
        })
        .await;
        let net = Net::local().unwrap();
        let cancel = Cancel::new();
        let get = |p: &str| format!("{}{p}", server.base);
        let hosts: [&str; 0] = [];
        let one = net.fetch_json(&JsonRequest::get(&get("/a"), &hosts, "X", 1000), &cancel).await.unwrap();
        assert_eq!(one, Some(json!({ "ok": true })));
        let body = json!({ "n": 1 });
        let two = net.fetch_json(&JsonRequest::post(&get("/post"), &hosts, "X", 1000, &body), &cancel).await.unwrap();
        assert_eq!(two, Some(json!({ "got": { "n": 1 } })));
        assert_eq!(net.fetch_json(&JsonRequest::get(&get("/missing"), &hosts, "X", 1000), &cancel).await.unwrap(), None);
        let e = net.fetch_json(&JsonRequest::get(&get("/err"), &hosts, "X", 1000), &cancel).await.unwrap_err();
        assert_eq!((e.code, e.message.as_str()), ("E_UNAVAILABLE", "X answered 500."));
        let e = net.fetch_json(&JsonRequest::get(&get("/junk"), &hosts, "X", 1000), &cancel).await.unwrap_err();
        assert_eq!(e.code, "E_UNAVAILABLE");
        let e = net.fetch_json(&JsonRequest::get(&get("/big"), &hosts, "X", 100), &cancel).await.unwrap_err();
        assert_eq!(e.code, "E_LIMIT");
        // No header of the user, no cookie.
        let seen = server.requests();
        assert!(seen.iter().all(|r| r.headers.iter().all(|(k, _)| k != "cookie" && k != "authorization")));
        assert!(seen.iter().all(|r| r.headers.iter().any(|(k, v)| k == "user-agent" && v == "Moss")));
    }

    #[tokio::test]
    async fn a_post_follows_no_redirect_and_a_get_stays_on_allowed_hosts() {
        let server = Server::start(|r| match r.path.as_str() {
            "/hop" => Reply { status: 302, headers: vec![("location".into(), "/a".into())], body: String::new(), declared: None },
            "/away" => Reply { status: 302, headers: vec![("location".into(), "https://evil.test/x".into())], body: String::new(), declared: None },
            "/a" => Reply::json("[1]"),
            _ => Reply::status(404),
        })
        .await;
        let net = Net::local().unwrap();
        let cancel = Cancel::new();
        let hosts: [&str; 0] = [];
        let url = |p: &str| format!("{}{p}", server.base);
        let followed = net.fetch_json(&JsonRequest::get(&url("/hop"), &hosts, "X", 100), &cancel).await.unwrap();
        assert_eq!(followed, Some(json!([1])));
        let e = net.fetch_json(&JsonRequest::get(&url("/away"), &hosts, "X", 100), &cancel).await.unwrap_err();
        assert_eq!(e.code, "E_DENIED");
        let body = json!({});
        let e = net.fetch_json(&JsonRequest::post(&url("/hop"), &hosts, "X", 100, &body), &cancel).await.unwrap_err();
        assert_eq!(e.code, "E_UNAVAILABLE");
        assert!(e.message.contains("redirect"), "{}", e.message);
    }

    #[tokio::test]
    async fn times_out_and_stops() {
        let server = Server::start(|_| Reply::json("{}")).await;
        let net = Net::local().unwrap();
        let hosts: [&str; 0] = [];
        let stopped = Cancel::new();
        stopped.cancel();
        let url = format!("{}/a", server.base);
        let e = net.fetch_json(&JsonRequest::get(&url, &hosts, "X", 100), &stopped).await.unwrap_err();
        assert_eq!(e.code, "E_CANCELLED");
        // Nothing listens there: the network is unreachable for the check.
        let mut req = JsonRequest::get("http://127.0.0.1:1/x", &hosts, "X", 100);
        req.timeout = Duration::from_secs(5);
        let e = net.fetch_json(&req, &Cancel::new()).await.unwrap_err();
        assert_eq!(e.code, "E_UNAVAILABLE");
    }
}
