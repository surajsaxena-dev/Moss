//! One web request, with reqwest and rustls. A port of `net/request.ts` of Rumi.
//!
//! - No redirect: a 3xx answer comes back with its Location header.
//! - No cookie store, and no proxy: each request has its own client, so the
//!   proxy settings of the environment do not apply. No pool, no keep-alive.
//! - Each address of the host passes the checks of `origin.rs` before the
//!   connection (also each address of a DNS answer): the DNS resolver of the
//!   client is ours, and the client connects to the addresses that it gave.
//! - Enigma decodes gzip, deflate and br bodies itself, so the masks of the
//!   vault see the real text of an answer.
//! - At most 10 MB of body. The rest does not come in (`truncated`).
//! - The timings are in ms from the start.
//! - An error has a message of Enigma, never the text of the library: that
//!   text could hold a part of the address.
//! - TLS: rustls with aws-lc-rs, so the post-quantum key exchange
//!   X25519MLKEM768 is offered where the server has it. The trust store is the
//!   one of macOS.

use crate::origin::{HostKind, NetOrigin, address_problem};
use async_compression::tokio::bufread::{BrotliDecoder, GzipDecoder, ZlibDecoder};
use enigma_core::{EngineError, Result};
use futures_util::TryStreamExt;
use reqwest::dns::{Addrs, Name, Resolve, Resolving};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::redirect::Policy;
use serde::Serialize;
use std::error::Error as StdError;
use std::future::Future;
use std::net::SocketAddr;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio_util::io::StreamReader;
use tokio_util::sync::CancellationToken;
use tower_layer::Layer;
use tower_service::Service;

/// The most bytes of an answer body that Enigma reads.
pub const MAX_ANSWER_BYTES: usize = 10 * 1024 * 1024;

/// The time of each phase, in ms from the start of the request, or null when
/// the phase did not happen.
#[derive(Debug, Clone, Copy, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Timings {
    /// The DNS lookup ended, or null for an IP address.
    pub lookup: Option<f64>,
    /// The connection was open (http). For https this is null: the time of the
    /// connection and the TLS handshake together is `secure`.
    pub connect: Option<f64>,
    /// The secure link was open (https), or null for http.
    pub secure: Option<f64>,
    /// The head of the answer came.
    pub first_byte: Option<f64>,
    /// The answer ended.
    pub total: f64,
}

/// TLS settings that the tests and a later settings screen can change.
#[derive(Clone, Default)]
pub struct TlsOptions {
    /// Roots to trust besides those of the system.
    pub extra_roots: Vec<reqwest::Certificate>,
}

pub struct HttpRequest {
    pub origin: NetOrigin,
    pub method: String,
    /// The address, with no user, no password and no fragment.
    pub url: reqwest::Url,
    pub headers: Vec<(String, String)>,
    pub body: Option<Vec<u8>>,
    pub timeout: Duration,
    /// The ports of the servers of Enigma on this computer.
    pub own_ports: Vec<u16>,
    /// Stops the request: its consent ended, or its screen went away.
    pub cancel: CancellationToken,
}

pub struct RawAnswer {
    pub status: u16,
    pub status_text: String,
    pub http_version: &'static str,
    pub headers: Vec<(String, String)>,
    /// The body, decoded (gzip, deflate, br), at most 10 MB.
    pub body: Vec<u8>,
    pub truncated: bool,
    pub content_type: Option<String>,
    pub timings: Timings,
    pub remote_address: Option<String>,
}

/// An address that the checks refused, in the DNS answer.
#[derive(Debug)]
struct AddressDenied(&'static str);

impl std::fmt::Display for AddressDenied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.0)
    }
}

impl StdError for AddressDenied {}

/// The DNS lookup found nothing, or failed.
#[derive(Debug)]
struct LookupFailed;

impl std::fmt::Display for LookupFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("lookup failed")
    }
}

impl StdError for LookupFailed {}

/// A failure of the stream of the answer body (not of its decoder).
#[derive(Debug)]
struct StreamFailed(String);

impl std::fmt::Display for StreamFailed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl StdError for StreamFailed {}

/// When each phase ended.
#[derive(Default)]
struct Marks {
    lookup: Mutex<Option<Instant>>,
    connected: Mutex<Option<Instant>>,
}

fn mark(slot: &Mutex<Option<Instant>>) {
    let mut s = slot.lock().unwrap_or_else(|e| e.into_inner());
    s.get_or_insert_with(Instant::now);
}

fn ms_since(start: Instant, at: Instant) -> f64 {
    (at.saturating_duration_since(start).as_secs_f64() * 10_000.0).round() / 10.0
}

fn read(slot: &Mutex<Option<Instant>>) -> Option<Instant> {
    *slot.lock().unwrap_or_else(|e| e.into_inner())
}

/// A DNS lookup that refuses each address that the checks of `origin.rs` refuse.
struct GuardedResolver {
    kind: HostKind,
    port: u16,
    own: Vec<u16>,
    marks: Arc<Marks>,
}

impl Resolve for GuardedResolver {
    fn resolve(&self, name: Name) -> Resolving {
        let host = name.as_str().to_owned();
        let (kind, port, own, marks) = (self.kind, self.port, self.own.clone(), self.marks.clone());
        Box::pin(async move {
            let found = tokio::net::lookup_host((host.as_str(), 0)).await.map_err(|_| Box::new(LookupFailed) as Box<dyn StdError + Send + Sync>)?;
            let list: Vec<SocketAddr> = found.collect();
            if list.is_empty() {
                return Err(Box::new(LookupFailed) as Box<dyn StdError + Send + Sync>);
            }
            for a in &list {
                if let Some(why) = address_problem(a.ip(), kind, port, &own) {
                    return Err(Box::new(AddressDenied(why)) as Box<dyn StdError + Send + Sync>);
                }
            }
            mark(&marks.lookup);
            Ok(Box::new(list.into_iter()) as Addrs)
        })
    }
}

/// A layer around the connector of the client: it notes when the connection is open.
#[derive(Clone)]
struct ConnectedLayer(Arc<Marks>);

#[derive(Clone)]
struct Connected<S> {
    inner: S,
    marks: Arc<Marks>,
}

impl<S> Layer<S> for ConnectedLayer {
    type Service = Connected<S>;

    fn layer(&self, inner: S) -> Connected<S> {
        Connected { inner, marks: self.0.clone() }
    }
}

impl<S, R> Service<R> for Connected<S>
where
    S: Service<R>,
    S::Future: Send + 'static,
    S::Response: Send + 'static,
    S::Error: Send + 'static,
{
    type Response = S::Response;
    type Error = S::Error;
    type Future = Pin<Box<dyn Future<Output = std::result::Result<S::Response, S::Error>> + Send>>;

    fn poll_ready(&mut self, cx: &mut Context<'_>) -> Poll<std::result::Result<(), Self::Error>> {
        self.inner.poll_ready(cx)
    }

    fn call(&mut self, req: R) -> Self::Future {
        let fut = self.inner.call(req);
        let marks = self.marks.clone();
        Box::pin(async move {
            let out = fut.await;
            if out.is_ok() {
                mark(&marks.connected);
            }
            out
        })
    }
}

fn build_client(r: &HttpRequest, marks: &Arc<Marks>, tls: &TlsOptions) -> Result<reqwest::Client> {
    let guard = GuardedResolver { kind: r.origin.kind, port: r.origin.port, own: r.own_ports.clone(), marks: marks.clone() };
    let mut b = reqwest::Client::builder()
        // No redirect, no proxy, no pool: a request is one connection.
        .redirect(Policy::none())
        .no_proxy()
        .pool_max_idle_per_host(0)
        .http1_only()
        .referer(false)
        .min_tls_version(reqwest::tls::Version::TLS_1_2)
        .dns_resolver(guard)
        .connector_layer(ConnectedLayer(marks.clone()));
    if !tls.extra_roots.is_empty() {
        b = b.tls_certs_merge(tls.extra_roots.iter().cloned());
    }
    b.build().map_err(|_| EngineError::internal("Moss could not make a web client."))
}

fn denied(why: &str) -> EngineError {
    EngineError::denied(why)
}

fn unavailable(message: impl Into<String>, reason: &str) -> EngineError {
    EngineError::unavailable(message).with_details(serde_json::json!({ "reason": reason }))
}

/// The error of Enigma for an error of a request. It never repeats the text of the library.
fn request_error(error: &(dyn StdError + 'static), origin: &NetOrigin) -> EngineError {
    let mut cur: Option<&(dyn StdError + 'static)> = Some(error);
    let mut certificate = false;
    while let Some(e) = cur {
        if let Some(a) = e.downcast_ref::<AddressDenied>() {
            return denied(a.0);
        }
        if e.downcast_ref::<LookupFailed>().is_some() {
            return unavailable(format!("Moss cannot find the host {}.", origin.hostname), "ENOTFOUND");
        }
        if let Some(io) = e.downcast_ref::<std::io::Error>() {
            use std::io::ErrorKind as K;
            match io.kind() {
                K::ConnectionRefused => return unavailable("The host refused the connection.", "ECONNREFUSED"),
                K::ConnectionReset | K::BrokenPipe | K::ConnectionAborted | K::UnexpectedEof => {
                    return unavailable("The connection closed before the answer ended.", "ECONNRESET");
                }
                K::HostUnreachable | K::NetworkUnreachable | K::TimedOut | K::NetworkDown => {
                    return unavailable("Moss cannot reach the host.", "EHOSTUNREACH");
                }
                _ => {}
            }
        }
        // A certificate error of rustls: its text names the certificate, never the address. The text of
        // the error of the client holds the address, so it is not read.
        if e.downcast_ref::<reqwest::Error>().is_none() {
            let text = e.to_string().to_ascii_lowercase();
            if text.contains("certificate") || text.contains("unknownissuer") || text.contains("notvalidforname") {
                certificate = true;
            }
        }
        cur = e.source();
    }
    if certificate {
        return unavailable(format!("The host has no valid certificate for {}.", origin.hostname), "CERT");
    }
    if let Some(re) = (error as &dyn StdError).downcast_ref::<reqwest::Error>() {
        if re.is_timeout() {
            return unavailable("Moss cannot reach the host.", "ETIMEDOUT");
        }
        if re.is_connect() {
            return unavailable("Moss cannot reach the host.", "ECONNECT");
        }
        if re.is_body() || re.is_decode() {
            return unavailable("The connection closed before the answer ended.", "ECONNRESET");
        }
    }
    unavailable("The web request failed.", "unknown")
}

type Chunks = Pin<Box<dyn futures_util::Stream<Item = std::io::Result<bytes::Bytes>> + Send>>;

/// The decoder of a content coding, or None for one that Enigma does not know.
fn decoder_of(coding: &str, reader: StreamReader<Chunks, bytes::Bytes>) -> Option<Pin<Box<dyn AsyncRead + Send>>> {
    match coding.trim().to_ascii_lowercase().as_str() {
        "gzip" | "x-gzip" => {
            let mut d = GzipDecoder::new(reader);
            d.multiple_members(true);
            Some(Box::pin(d))
        }
        "deflate" => Some(Box::pin(ZlibDecoder::new(reader))),
        "br" => Some(Box::pin(BrotliDecoder::new(reader))),
        _ => None,
    }
}

/// Send one request. The caller checked the origin, the headers and the size of the body.
pub async fn send_request(mut r: HttpRequest, tls: &TlsOptions) -> Result<RawAnswer> {
    let started = Instant::now();
    let at = move || ms_since(started, Instant::now());
    // An IP address needs no lookup: its check comes now.
    if let Some(ip) = r.origin.ip()
        && let Some(why) = address_problem(ip, HostKind::Ip, r.origin.port, &r.own_ports)
    {
        return Err(denied(why));
    }
    let marks = Arc::new(Marks::default());
    let client = build_client(&r, &marks, tls)?;
    let method = reqwest::Method::from_bytes(r.method.as_bytes()).map_err(|_| EngineError::invalid("Use a method such as GET, POST, PUT, PATCH or DELETE."))?;
    // The headers keep their order. Two headers with one name go as two lines.
    let mut map = HeaderMap::new();
    for (name, value) in &r.headers {
        let n = HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| EngineError::invalid(format!("The header \"{name}\" is not valid.")))?;
        let v = HeaderValue::from_bytes(value.as_bytes())
            .map_err(|_| EngineError::invalid(format!("The value of the header \"{name}\" is not valid.")))?;
        map.append(n, v);
    }
    let timings_of = |first_byte: Option<f64>, total: f64| -> Timings {
        let lookup = read(&marks.lookup).map(|t| ms_since(started, t));
        let connected = read(&marks.connected).map(|t| ms_since(started, t));
        let secure = r.origin.scheme == crate::origin::Scheme::Https;
        Timings {
            lookup,
            connect: if secure { None } else { connected },
            secure: if secure { connected } else { None },
            first_byte,
            total,
        }
    };

    let body = r.body.take();
    let work = async {
        let mut req = client.request(method, r.url.clone()).headers(map);
        match body {
            Some(body) if !body.is_empty() => req = req.body(body),
            // A method that takes a body, with no body, says so: "Content-Length: 0", as a browser or a command-line tool does.
            _ if !matches!(r.method.as_str(), "GET" | "HEAD" | "DELETE" | "OPTIONS" | "TRACE") => {
                req = req.header(reqwest::header::CONTENT_LENGTH, "0").body(Vec::<u8>::new());
            }
            _ => {}
        }
        let resp = req.send().await.map_err(|e| request_error(&e, &r.origin))?;
        let first_byte = at();
        let status = resp.status();
        let remote_address = resp.remote_addr().map(|a| a.ip().to_string());
        let http_version = match resp.version() {
            reqwest::Version::HTTP_09 => "0.9",
            reqwest::Version::HTTP_10 => "1.0",
            reqwest::Version::HTTP_2 => "2.0",
            reqwest::Version::HTTP_3 => "3.0",
            _ => "1.1",
        };
        let headers: Vec<(String, String)> = resp
            .headers()
            .iter()
            .map(|(n, v)| (n.as_str().to_owned(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
            .collect();
        let content_type = resp.headers().get(reqwest::header::CONTENT_TYPE).map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned());
        let coding: String = resp
            .headers()
            .get_all(reqwest::header::CONTENT_ENCODING)
            .iter()
            .map(|v| String::from_utf8_lossy(v.as_bytes()).into_owned())
            .collect::<Vec<_>>()
            .join(", ");
        // The words that the server wrote in its status line; the canonical words when it wrote those.
        let status_text = resp
            .extensions()
            .get::<hyper::ext::ReasonPhrase>()
            .map(|r| String::from_utf8_lossy(r.as_bytes()).into_owned())
            .unwrap_or_else(|| status.canonical_reason().unwrap_or("").to_owned());
        let stream_origin = r.origin.clone();
        let stream = resp.bytes_stream().map_err(move |e| std::io::Error::other(StreamFailed(request_error(&e, &stream_origin).message)));
        let plain = StreamReader::new(Box::pin(stream) as Chunks);
        let decoded = !coding.is_empty();
        let mut reader: Pin<Box<dyn AsyncRead + Send>> = if decoded {
            match decoder_of(&coding, plain) {
                Some(d) => d,
                None => return Err(unavailable("The host sent a body with a coding that Moss does not know.", "ECODING")),
            }
        } else {
            Box::pin(plain)
        };
        let mut body: Vec<u8> = Vec::new();
        let mut truncated = false;
        let mut chunk = vec![0u8; 64 * 1024];
        loop {
            let n = match reader.read(&mut chunk).await {
                Ok(n) => n,
                Err(e) => {
                    // The stream failed (the connection), or the decoder did (a body that is not what its coding says).
                    let from_stream = e.get_ref().is_some_and(|inner| inner.is::<StreamFailed>());
                    return Err(if decoded && !from_stream {
                        unavailable(format!("The host sent a body that Moss cannot decode ({coding})."), "EDECODE")
                    } else {
                        unavailable("The connection closed before the answer ended.", "ECONNRESET")
                    });
                }
            };
            if n == 0 {
                break;
            }
            if body.len() + n > MAX_ANSWER_BYTES {
                body.extend_from_slice(&chunk[..MAX_ANSWER_BYTES - body.len()]);
                truncated = true;
                break;
            }
            body.extend_from_slice(&chunk[..n]);
        }
        Ok(RawAnswer {
            status: status.as_u16(),
            status_text,
            http_version,
            headers,
            body,
            truncated,
            content_type,
            timings: timings_of(Some(first_byte), at()),
            remote_address,
        })
    };

    tokio::select! {
        out = work => out,
        _ = r.cancel.cancelled() => Err(EngineError::new("E_CANCELLED", "The request stopped.")),
        _ = tokio::time::sleep(r.timeout) => Err(
            EngineError::timeout(format!("The host did not answer in {} s.", (r.timeout.as_secs_f64() * 10.0).round() / 10.0))
                .with_details(serde_json::json!({ "timings": timings_of(None, at()) })),
        ),
    }
}
