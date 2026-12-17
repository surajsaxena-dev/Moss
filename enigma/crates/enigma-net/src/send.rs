//! `net.send`: one web request to a host that you allowed for a project.
//!
//! - A request goes only to a host (the scheme, the host and the port) that you
//!   allowed for the project of the request (`consent.rs`).
//! - A request can name a user secret: "{{secret:<name>}}" in the address, in
//!   the value of a header or in a text body. Enigma puts in the value only when
//!   the consent of the host names that secret. The screens never get a value:
//!   Enigma masks the values of the vault in the answer. For a secret in the
//!   user part of the address, it also masks "user:password" and its base64
//!   form, which goes in the header Authorization.
//! - A secret goes only over https, or to this computer.
//! - A request can carry signatures: "{{sign:N}}" stands for the HMAC of a text
//!   (signs[N].data, with its secrets filled) with a user secret as the key. The
//!   secret of a signature needs the consent of the host too, but only the
//!   signature goes out. A script of Pulse asks for one with `pulse.sign`; it
//!   never gets the key.
//! - A body can be made of pieces (`pieces`): texts, with their secrets, and files. Enigma reads the files
//!   itself, and only files of the project or files that you allowed (`files.rs`).
//! - The addresses of a host pass the checks of `origin.rs`: a name of the
//!   network never points to this computer, and no request goes to a server of
//!   Enigma. No redirect, no cookie, no proxy (`http.rs`).
//! - Limits: 6 requests at the same time and 120 in each minute.
//! - The logs keep the method, the host, the path with no query, the status,
//!   the size and the time. Never a header, a body or a secret.

use crate::consent::{dialog_text, secrets_may_go};
use crate::files::{self, Found};
use crate::http::{HttpRequest, Timings, send_request};
use crate::mask::{MIN_SECRET_LENGTH, Masker, decode_uri_component, encode_uri_component};
use crate::origin::{host_label, origin_of_url};
use crate::vault::valid_name;
use crate::Net;
use base64::Engine as _;
use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE_NO_PAD};
use enigma_core::repos::valid_id;
use enigma_core::{Ctx, EngineError, Registry, Result};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio_util::sync::CancellationToken;
use zeroize::{Zeroize, Zeroizing};

/// The limits of a request.
pub const MAX_BODY_BYTES: usize = 5 * 1024 * 1024;
pub const DEFAULT_TIMEOUT_MS: u64 = 30_000;
pub const MAX_TIMEOUT_MS: u64 = 120_000;
pub const PARALLEL: usize = 6;
pub const PER_MINUTE: usize = 120;
/// The most secret names in one request (each place counts).
pub const MAX_PLACEHOLDERS: usize = 50;
/// The most pieces of a body: a form with files has two or three for each part.
const MAX_PIECES: usize = 400;
/// The most signatures of one request.
pub const MAX_SIGNS: usize = 8;

/// The headers that Enigma sets itself.
const KERNEL_HEADERS: &[&str] = &[
    "host",
    "connection",
    "content-length",
    "transfer-encoding",
    "upgrade",
    "keep-alive",
    "te",
    "trailer",
    "proxy-authorization",
    "proxy-connection",
    "expect",
    "accept-encoding",
    "http2-settings",
];

/// The words of a method and of a header name (a "token" of HTTP).
pub fn is_token(s: &str) -> bool {
    !s.is_empty()
        && s.bytes().all(|b| {
            b.is_ascii_alphanumeric()
                || matches!(b, b'!' | b'#' | b'$' | b'%' | b'&' | b'\'' | b'*' | b'+' | b'.' | b'^' | b'_' | b'`' | b'|' | b'~' | b'-')
        })
}

// ---- the places of a secret and of a signature --------------------------------------------

/// The places of "{{<word>:" in a text, as the start of a placeholder: `{{`, spaces, the word in
/// any case, spaces, ":". Each place ends where its start ends, so two starts never overlap.
fn starts(text: &str, word: &str) -> usize {
    let b = text.as_bytes();
    let mut count = 0;
    let mut i = 0;
    while i + 1 < b.len() {
        if b[i] == b'{' && b[i + 1] == b'{' {
            let rest = &text[i + 2..];
            let trimmed = rest.trim_start_matches(char::is_whitespace);
            if trimmed.len() >= word.len() && trimmed.as_bytes()[..word.len()].eq_ignore_ascii_case(word.as_bytes()) {
                let after = trimmed[word.len()..].trim_start_matches(char::is_whitespace);
                if after.starts_with(':') {
                    count += 1;
                    i = text.len() - after.len() + 1;
                    continue;
                }
            }
        }
        i += 1;
    }
    count
}

/// One placeholder of the right form: its start and end in the text, and its name.
struct Place<'a> {
    start: usize,
    end: usize,
    name: &'a str,
}

fn places<'a>(text: &'a str, word: &str, valid: impl Fn(&str) -> bool) -> Vec<Place<'a>> {
    let open = format!("{{{{{word}:");
    let mut out = Vec::new();
    let mut i = 0;
    while let Some(found) = text[i..].find(&open) {
        let start = i + found;
        let name_start = start + open.len();
        let name_len = text[name_start..].find("}}").unwrap_or(0);
        let name = &text[name_start..name_start + name_len];
        if name_len > 0 && text[name_start..].contains("}}") && valid(name) {
            let end = name_start + name_len + 2;
            out.push(Place { start, end, name });
            i = end;
        } else {
            i = start + 1;
        }
    }
    out
}

fn secret_places(text: &str) -> Vec<Place<'_>> {
    places(text, "secret", valid_name)
}

fn sign_places(text: &str) -> Vec<Place<'_>> {
    places(text, "sign", |n| n.len() == 1 && n.as_bytes()[0].is_ascii_digit())
}

/// The secret names of some texts, with a check of their form and their number.
fn secret_names_in(texts: &[&str]) -> Result<Vec<String>> {
    let mut names: Vec<String> = Vec::new();
    let mut count = 0;
    for text in texts {
        let found = secret_places(text);
        if starts(text, "secret") != found.len() {
            return Err(EngineError::invalid(
                "Write a secret as {{secret:name}}, with the name of a user secret of Moss.",
            ));
        }
        count += found.len();
        for p in found {
            if !names.iter().any(|n| n == p.name) {
                names.push(p.name.to_owned());
            }
        }
    }
    if count > MAX_PLACEHOLDERS {
        return Err(EngineError::limit(format!("A request can name secrets at most {MAX_PLACEHOLDERS} times.")));
    }
    Ok(names)
}

/// The signatures of a request: each {{sign:N}} names one of them, in the right form.
fn check_signs(texts: &[&str], signs: &[SignSpec]) -> Result<()> {
    if signs.len() > MAX_SIGNS {
        return Err(EngineError::limit(format!("A request can have {MAX_SIGNS} signatures at most.")));
    }
    for text in texts {
        let found = sign_places(text);
        if starts(text, "sign") != found.len() {
            return Err(EngineError::invalid("Write a signature as {{sign:N}}, with N its place in signs."));
        }
        for p in found {
            let n = usize::from(p.name.as_bytes()[0] - b'0');
            if n >= signs.len() {
                return Err(EngineError::invalid(format!("The request names {{{{sign:{n}}}}}, but it has no signature {n}.")));
            }
        }
    }
    if signs.iter().any(|g| starts(&g.data, "sign") > 0) {
        return Err(EngineError::invalid("A signature cannot sign another signature."));
    }
    Ok(())
}

type Values = HashMap<String, Zeroizing<String>>;

/// Put the values of the secrets in a text.
fn fill(text: &str, values: &Values, encode: &dyn Fn(&str) -> String) -> String {
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for p in secret_places(text) {
        out.push_str(&text[at..p.start]);
        out.push_str(&encode(values.get(p.name).map(|v| v.as_str()).unwrap_or("")));
        at = p.end;
    }
    out.push_str(&text[at..]);
    out
}

/// Put the signatures in a text.
fn signed(text: &str, sigs: &[String], encode: &dyn Fn(&str) -> String) -> String {
    if sigs.is_empty() {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut at = 0;
    for p in sign_places(text) {
        out.push_str(&text[at..p.start]);
        let n = usize::from(p.name.as_bytes()[0] - b'0');
        out.push_str(&encode(sigs.get(n).map(String::as_str).unwrap_or("")));
        at = p.end;
    }
    out.push_str(&text[at..]);
    out
}

fn plain(s: &str) -> String {
    s.to_owned()
}

// ---- the limits of the requests -----------------------------------------------------------

struct OpenSend {
    host: String,
    repo_id: String,
    conn: u64,
    token: CancellationToken,
}

#[derive(Default)]
struct SendsState {
    times: VecDeque<Instant>,
    open: HashMap<u64, OpenSend>,
    next: u64,
}

/// The requests that run now, and the times of the last minute.
#[derive(Default)]
pub struct Sends(Mutex<SendsState>);

impl std::fmt::Debug for SendsState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("SendsState").field("open", &self.open.len()).finish()
    }
}

impl std::fmt::Debug for Sends {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Sends")
    }
}

/// A place for one request. It gives the place back when it ends.
#[derive(Debug)]
pub struct SendSlot {
    sends: Arc<Sends>,
    id: u64,
    pub token: CancellationToken,
}

impl Drop for SendSlot {
    fn drop(&mut self) {
        self.sends.state().open.remove(&self.id);
    }
}

impl Sends {
    fn state(&self) -> std::sync::MutexGuard<'_, SendsState> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Take a place for one request, or E_BUSY.
    fn take(self: &Arc<Self>, host: &str, repo_id: &str, conn: u64) -> Result<SendSlot> {
        let mut s = self.state();
        if s.open.len() >= PARALLEL {
            return Err(EngineError::busy(format!(
                "Moss can send {PARALLEL} web requests at the same time. Wait for one to end."
            ))
            .with_details(json!({ "retryable": true })));
        }
        let now = Instant::now();
        while s.times.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60)) {
            s.times.pop_front();
        }
        if s.times.len() >= PER_MINUTE {
            return Err(EngineError::busy(format!("Moss can send {PER_MINUTE} web requests in each minute. Wait a moment."))
                .with_details(json!({ "retryable": true })));
        }
        s.times.push_back(now);
        s.next += 1;
        let id = s.next;
        let token = CancellationToken::new();
        s.open.insert(id, OpenSend { host: host.to_owned(), repo_id: repo_id.to_owned(), conn, token: token.clone() });
        Ok(SendSlot { sends: self.clone(), id, token })
    }

    /// Stop the requests that run now: to one host, of one project, or to all.
    pub fn stop(&self, host: Option<&str>, repo_id: Option<&str>) -> usize {
        let s = self.state();
        let mut n = 0;
        for e in s.open.values() {
            if host.is_none_or(|h| e.host == h) && repo_id.is_none_or(|r| e.repo_id == r) {
                e.token.cancel();
                n += 1;
            }
        }
        n
    }

    /// Stop the requests of a screen that went away.
    pub fn stop_conn(&self, conn: u64) -> usize {
        let s = self.state();
        let mut n = 0;
        for e in s.open.values() {
            if e.conn == conn {
                e.token.cancel();
                n += 1;
            }
        }
        n
    }

    #[cfg(test)]
    pub fn open_count(&self) -> usize {
        self.state().open.len()
    }
}

// ---- the body of an answer ----------------------------------------------------------------

/// A text type: text/*, JSON, XML, YAML, JavaScript, forms, CSV and similar.
pub fn is_text_type(content_type: Option<&str>) -> bool {
    let Some(ct) = content_type else { return false };
    let t = ct.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    if t.starts_with("text/") {
        return true;
    }
    if let Some(sub) = t.strip_prefix("application/") {
        let base = sub.rsplit('+').next().unwrap_or(sub);
        // application/json, application/problem+json, application/xml, application/yaml ...
        if matches!(base, "json" | "xml" | "yaml") {
            return true;
        }
    }
    if t.ends_with("+json") || t.ends_with("+xml") {
        return true;
    }
    matches!(
        t.as_str(),
        "application/javascript"
            | "application/ecmascript"
            | "application/x-javascript"
            | "application/x-www-form-urlencoded"
            | "application/graphql"
            | "application/x-yaml"
            | "application/toml"
            | "application/sql"
            | "application/csv"
            | "application/x-ndjson"
            | "application/ndjson"
            | "application/jsonl"
            | "application/x-sh"
    )
}

/// The bytes as UTF-8 text, or None. A cut body loses the part of a character at its end.
pub fn utf8_text(body: &[u8], cut: bool) -> Option<String> {
    let mut end = body.len();
    if cut && end > 0 {
        // Go back to the start of the last character, and keep it only when it is whole.
        let mut i = end - 1;
        while i > 0 && i + 4 > end && (body[i] & 0xc0) == 0x80 {
            i -= 1;
        }
        let lead = body[i];
        let need = if lead >= 0xf0 {
            4
        } else if lead >= 0xe0 {
            3
        } else if lead >= 0xc0 {
            2
        } else {
            1
        };
        if end - i < need {
            end = i;
        }
    }
    std::str::from_utf8(&body[..end]).ok().map(str::to_owned)
}

// ---- the call -----------------------------------------------------------------------------

/// A signature that Enigma makes when it sends: the HMAC of `data` with a user secret.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct SignSpec {
    pub alg: SignAlg,
    /// The name of the user secret that is the key.
    pub secret: String,
    /// The text to sign. Its {{secret:name}} names get their values first.
    pub data: String,
    pub encoding: SignEncoding,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
pub enum SignAlg {
    #[serde(rename = "hmac-sha256")]
    HmacSha256,
    #[serde(rename = "hmac-sha512")]
    HmacSha512,
}

#[derive(Debug, Clone, Copy, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SignEncoding {
    Hex,
    Base64,
    Base64url,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct SendArgs {
    method: String,
    url: String,
    repo_id: String,
    #[serde(default)]
    headers: Option<Vec<(String, String)>>,
    #[serde(default)]
    body: Option<String>,
    #[serde(default)]
    body_base64: Option<String>,
    #[serde(default)]
    pieces: Option<Vec<Piece>>,
    #[serde(default)]
    timeout_ms: Option<u64>,
    #[serde(default)]
    signs: Option<Vec<SignSpec>>,
}

/// One piece of a body: a text (with the secrets that it names), or the path of a file.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Piece {
    Text(String),
    File(String),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SendResult {
    status: u16,
    status_text: String,
    http_version: &'static str,
    headers: Vec<(String, String)>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    body_base64: Option<String>,
    bytes: usize,
    truncated: bool,
    timings: Timings,
    remote_address: Option<String>,
}

fn too_long(s: &str, max: usize) -> bool {
    // The length of a text on the web: UTF-16 code units. The bytes are an upper bound.
    s.len() > max && s.encode_utf16().count() > max
}

impl SendArgs {
    /// The shape that the screens must send (the same limits as Rumi).
    fn check(&self) -> Result<()> {
        if self.method.is_empty() || self.method.len() > 20 || !is_token(&self.method) {
            return Err(EngineError::invalid("Use a method such as GET or POST."));
        }
        if self.url.is_empty() || too_long(&self.url, 16_384) {
            return Err(EngineError::invalid("The address has 1 to 16384 characters."));
        }
        if !valid_id(&self.repo_id) {
            return Err(EngineError::invalid("A project id looks like \"r_ab12cd34ef\"."));
        }
        let headers = self.headers.as_deref().unwrap_or(&[]);
        if headers.len() > 100 {
            return Err(EngineError::invalid("A request can have 100 headers at most."));
        }
        for (name, value) in headers {
            if name.is_empty() || name.len() > 100 || !is_token(name) {
                return Err(EngineError::invalid("A header name is a word such as Accept."));
            }
            if too_long(value, 16_384) {
                return Err(EngineError::invalid(format!("The value of the header \"{name}\" is too long.")));
            }
        }
        if self.body.as_ref().is_some_and(|b| b.len() > MAX_BODY_BYTES && too_long(b, MAX_BODY_BYTES)) {
            return Err(EngineError::invalid("The body of a request can have 5 MB at most."));
        }
        let pieces = self.pieces.as_deref().unwrap_or(&[]);
        if pieces.len() > MAX_PIECES {
            return Err(EngineError::limit(format!("A body can have {MAX_PIECES} pieces at most.")));
        }
        if pieces.iter().map(|p| if let Piece::Text(t) = p { t.len() } else { 0 }).sum::<usize>() > MAX_BODY_BYTES {
            return Err(EngineError::invalid("The text of a request can have 5 MB at most."));
        }
        if let Some(b) = &self.body_base64 {
            if b.len() > MAX_BODY_BYTES.div_ceil(3) * 4 {
                return Err(EngineError::invalid("The body of a request can have 5 MB at most."));
            }
            let body = b.trim_end_matches('=');
            if b.len() - body.len() > 2 || !body.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/') {
                return Err(EngineError::invalid("This is not base64."));
            }
        }
        if self.timeout_ms.is_some_and(|t| !(100..=MAX_TIMEOUT_MS).contains(&t)) {
            return Err(EngineError::invalid("The time limit is 100 ms to 120000 ms."));
        }
        let signs = self.signs.as_deref().unwrap_or(&[]);
        if signs.len() > MAX_SIGNS {
            return Err(EngineError::limit(format!("A request can have {MAX_SIGNS} signatures at most.")));
        }
        for g in signs {
            if !valid_name(&g.secret) {
                return Err(EngineError::invalid(
                    "Use the name of a user secret: small letters, digits, \".\", \"_\" or \"-\".",
                ));
            }
            if g.data.len() > MAX_BODY_BYTES && too_long(&g.data, MAX_BODY_BYTES) {
                return Err(EngineError::invalid("The text of a signature is too long."));
            }
        }
        Ok(())
    }
}

pub fn register(r: &mut Registry, net: &Arc<Net>) {
    let n = net.clone();
    r.add("net.send", move |ctx: Ctx, a: SendArgs| {
        let net = n.clone();
        async move { send(&net, &ctx, a).await }
    });
}

/// The path of an address for the logs: no query, no user part.
fn log_target(raw: &str) -> String {
    match reqwest::Url::parse(raw) {
        Ok(u) => format!("{}{}", u.origin().ascii_serialization(), u.path().chars().take(300).collect::<String>()),
        Err(_) => String::new(),
    }
}

/// The HMAC of a text, in the encoding of the signature.
fn sign_text(g: &SignSpec, key: &[u8], text: &str) -> String {
    let alg = match g.alg {
        SignAlg::HmacSha256 => ring::hmac::HMAC_SHA256,
        SignAlg::HmacSha512 => ring::hmac::HMAC_SHA512,
    };
    let key = ring::hmac::Key::new(alg, key);
    let tag = ring::hmac::sign(&key, text.as_bytes());
    let bytes = tag.as_ref();
    match g.encoding {
        SignEncoding::Hex => bytes.iter().map(|b| format!("{b:02x}")).collect(),
        SignEncoding::Base64 => STANDARD.encode(bytes),
        SignEncoding::Base64url => URL_SAFE_NO_PAD.encode(bytes),
    }
}

/// A part of a body that goes out: its bytes, or a file to read.
enum Part {
    Bytes(Vec<u8>),
    File(Found, String),
}

/// The bytes of a body that has files: each file is read now, as it is on the disk.
fn joined(parts: Vec<Part>) -> Result<Vec<u8>> {
    let mut out = Vec::new();
    let mut room = files::MAX_FILE_BYTES;
    for p in parts {
        match p {
            Part::Bytes(b) => out.extend_from_slice(&b),
            Part::File(f, name) => {
                let data = files::read(&f, &name, room)?;
                room -= data.len() as u64;
                out.extend_from_slice(&data);
            }
        }
    }
    Ok(out)
}

/// Load the values of the secrets of a request from the vault.
async fn secret_values(net: &Arc<Net>, names: &[String]) -> Result<Values> {
    let vault = net.vault.clone();
    let names = names.to_vec();
    tokio::task::spawn_blocking(move || {
        let mut values: Values = HashMap::new();
        for name in &names {
            let Some(value) = vault.get(name)? else {
                return Err(EngineError::not_found(format!("Moss has no secret with the name \"{name}\"."))
                    .with_details(json!({ "secret": name })));
            };
            let text = Zeroizing::new(String::from_utf8_lossy(&value).into_owned());
            // The masks skip short values (they are too common), so a short secret could come back plain.
            if text.encode_utf16().count() < MIN_SECRET_LENGTH {
                return Err(EngineError::invalid(format!(
                    "The secret \"{name}\" is too short for Moss to hide it in an answer. Give it {MIN_SECRET_LENGTH} characters or more."
                ))
                .with_details(json!({ "secret": name })));
            }
            values.insert(name.clone(), text);
        }
        Ok(values)
    })
    .await
    .map_err(|_| EngineError::internal("The vault stopped."))?
}

async fn send(net: &Arc<Net>, ctx: &Ctx, args: SendArgs) -> Result<serde_json::Value> {
    args.check()?;
    let method = args.method.to_ascii_uppercase();
    if method == "CONNECT" {
        return Err(EngineError::invalid("Use a method such as GET, POST, PUT, PATCH or DELETE."));
    }
    if [args.body.is_some(), args.body_base64.is_some(), args.pieces.is_some()].into_iter().filter(|x| *x).count() > 1 {
        return Err(EngineError::invalid("Give one of body, bodyBase64 and pieces."));
    }
    let pieces = args.pieces.clone().unwrap_or_default();
    let piece_texts: Vec<&str> = pieces.iter().filter_map(|p| if let Piece::Text(t) = p { Some(t.as_str()) } else { None }).collect();
    let headers_in = args.headers.clone().unwrap_or_default();
    for (name, value) in &headers_in {
        if KERNEL_HEADERS.contains(&name.to_ascii_lowercase().as_str()) {
            return Err(EngineError::invalid(format!("Moss sets the header \"{name}\" itself. Remove it.")));
        }
        if value.contains(['\r', '\n', '\0']) {
            return Err(EngineError::invalid(format!("The header \"{name}\" has a line break.")));
        }
    }

    // 1. The host and the project decide the consent, before any secret goes in.
    let url0 = reqwest::Url::parse(&args.url).map_err(|_| {
        // A secret in the host or the port also ends here: the host is plain text.
        EngineError::invalid("The address is not valid. A secret can go only in the path, the query or the user part.")
    })?;
    let origin = origin_of_url(&url0)?;
    let label = host_label(&origin);
    let repo = net.core.repos.get(&args.repo_id)?;
    let signs = args.signs.clone().unwrap_or_default();
    {
        let mut texts: Vec<&str> = vec![args.url.as_str()];
        texts.extend(headers_in.iter().map(|(_, v)| v.as_str()));
        texts.push(args.body.as_deref().unwrap_or(""));
        texts.extend(&piece_texts);
        check_signs(&texts, &signs)?;
    }
    let mut names = {
        let mut texts: Vec<&str> = vec![args.url.as_str()];
        texts.extend(headers_in.iter().map(|(_, v)| v.as_str()));
        texts.push(args.body.as_deref().unwrap_or(""));
        texts.extend(&piece_texts);
        texts.extend(signs.iter().map(|g| g.data.as_str()));
        secret_names_in(&texts)?
    };
    for g in &signs {
        if !names.contains(&g.secret) {
            names.push(g.secret.clone());
        }
    }
    let repo_name = dialog_text(&repo.name);
    let Some(consent) = net.hosts.get(&repo.id, &origin.origin) else {
        return Err(EngineError::denied(format!("Allow web requests to {label} for the repo {repo_name} first.")).with_details(
            json!({ "consent": "needed", "host": origin.origin, "repoId": repo.id, "secrets": names }),
        ));
    };

    // 2. Each secret needs the consent of this host for this project.
    let missing: Vec<&String> = names.iter().filter(|n| !consent.secrets.contains(n)).collect();
    if !missing.is_empty() {
        let list = missing.iter().map(|n| format!("\"{n}\"")).collect::<Vec<_>>().join(", ");
        return Err(EngineError::denied(format!(
            "Allow the use of {list} with {label} for the repo {repo_name} first."
        ))
        .with_details(json!({ "consent": "needed", "host": origin.origin, "repoId": repo.id, "secrets": missing })));
    }
    if !names.is_empty() && !secrets_may_go(&origin) {
        return Err(EngineError::denied("Moss sends a secret only over https, or to this computer."));
    }

    // A file outside the project needs your OK. The path in the request can come from a cloned project.
    let mut found: Vec<Found> = Vec::new();
    for p in &pieces {
        if let Piece::File(raw) = p {
            let f = files::find(net, &repo, raw)?;
            if !f.allowed {
                return Err(files::needed(net, &repo, &f));
            }
            found.push(f);
        }
    }

    // 3. A place in the limits. A revoke of the host stops the request.
    let slot = net.sends.take(&origin.origin, &repo.id, ctx.conn.id)?;
    let started = Instant::now();
    let mut values = secret_values(net, &names).await?;

    let result = async {
        // The signatures, with the values of the secrets in their texts.
        let sigs: Vec<String> = signs
            .iter()
            .map(|g| {
                let key = values.get(&g.secret).map(|v| v.as_bytes().to_vec()).unwrap_or_default();
                let key = Zeroizing::new(key);
                sign_text(g, &key, &fill(&g.data, &values, &plain))
            })
            .collect();

        // 4. The request with the secrets. The origin must stay the same.
        let mut url = reqwest::Url::parse(&signed(&fill(&args.url, &values, &encode_uri_component), &sigs, &encode_uri_component))
            .map_err(|_| EngineError::invalid("The address is not valid with its secrets."))?;
        if url.origin().ascii_serialization() != origin.origin {
            return Err(EngineError::invalid("A secret cannot change the host of the address."));
        }
        let mut auth: Option<Zeroizing<String>> = None;
        if !url.username().is_empty() || url.password().is_some() {
            let user = decode_uri_component(url.username());
            let pass = decode_uri_component(url.password().unwrap_or(""));
            match (user, pass) {
                (Some(u), Some(p)) => auth = Some(Zeroizing::new(format!("{u}:{p}"))),
                _ => return Err(EngineError::invalid("The user part of the address is not valid.")),
            }
        }
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_fragment(None);
        let mut headers: Vec<(String, String)> = Vec::with_capacity(headers_in.len() + 4);
        for (name, value) in &headers_in {
            let filled = signed(&fill(value, &values, &plain), &sigs, &plain);
            if filled.contains(['\r', '\n', '\0']) {
                return Err(EngineError::invalid(format!("A secret in the header \"{name}\" has a line break.")));
            }
            headers.push((name.clone(), filled));
        }
        let body: Option<Vec<u8>> = match (&args.body, &args.body_base64) {
            (Some(b), _) => Some(signed(&fill(b, &values, &plain), &sigs, &plain).into_bytes()),
            (None, Some(b)) => Some(
                STANDARD_NO_PAD
                    .decode(b.trim_end_matches('='))
                    .map_err(|_| EngineError::invalid("This is not base64."))?,
            ),
            _ => None,
        };
        if body.as_ref().is_some_and(|b| b.len() > MAX_BODY_BYTES) {
            return Err(EngineError::limit("The body of a request can have 5 MB at most."));
        }
        let sends_files = !found.is_empty();
        let body = if pieces.is_empty() {
            body
        } else {
            let mut files = std::mem::take(&mut found).into_iter();
            let parts: Vec<Part> = pieces
                .iter()
                .filter_map(|p| match p {
                    Piece::Text(t) => Some(Part::Bytes(signed(&fill(t, &values, &plain), &sigs, &plain).into_bytes())),
                    Piece::File(raw) => files.next().map(|f| Part::File(f, raw.clone())),
                })
                .collect();
            let read = tokio::task::spawn_blocking(move || joined(parts)).await;
            Some(read.map_err(|_| EngineError::internal("The files stopped."))??)
        };
        let has = |n: &str, h: &[(String, String)]| h.iter().any(|(k, _)| k.eq_ignore_ascii_case(n));
        if let Some(a) = &auth
            && !has("authorization", &headers)
        {
            headers.push(("Authorization".into(), format!("Basic {}", STANDARD.encode(a.as_bytes()))));
        }
        if !has("user-agent", &headers) {
            headers.push(("User-Agent".into(), "Moss".into()));
        }
        if !has("accept", &headers) {
            headers.push(("Accept".into(), "*/*".into()));
        }
        // Enigma decodes the answer itself, so the masks see its text. One request, one connection.
        headers.push(("Accept-Encoding".into(), "gzip, deflate, br".into()));
        headers.push(("Connection".into(), "close".into()));

        let raw = send_request(
            HttpRequest {
                origin: origin.clone(),
                method: method.clone(),
                url,
                headers,
                body,
                // A file takes its time on a slow line.
                timeout: Duration::from_millis(args.timeout_ms.unwrap_or(if sends_files { MAX_TIMEOUT_MS } else { DEFAULT_TIMEOUT_MS })),
                own_ports: net.own_ports(),
                cancel: slot.token.clone(),
            },
            &net.tls,
        )
        .await?;

        // 5. The answer leaves Enigma only with the masks of the vault. A secret in the user part
        // also goes as base64 of "user:password" (Basic auth): the masks of this request find that too.
        let vault_masker: Masker = net.masks.get().await;
        let masker = match &auth {
            Some(a) if !names.is_empty() => vault_masker.with(&[a.as_str()]),
            _ => vault_masker,
        };
        let text = if raw.body.is_empty() {
            Some(String::new())
        } else if is_text_type(raw.content_type.as_deref()) {
            utf8_text(&raw.body, raw.truncated)
        } else {
            None
        };
        let mut out = SendResult {
            status: raw.status,
            status_text: masker.mask(&raw.status_text),
            http_version: raw.http_version,
            headers: raw.headers.iter().map(|(n, v)| (n.clone(), masker.mask(v))).collect(),
            body: None,
            body_base64: None,
            bytes: raw.body.len(),
            truncated: raw.truncated,
            timings: raw.timings,
            remote_address: raw.remote_address.clone(),
        };
        match text {
            // A cut body loses an end that can be the start of a secret.
            Some(t) => out.body = Some(if raw.truncated { masker.mask_cut(&t) } else { masker.mask(&t) }),
            None => out.body_base64 = Some(STANDARD.encode(masker.mask_bytes(&raw.body, raw.truncated))),
        }
        tracing::debug!(
            method = %method,
            target = %log_target(&args.url),
            status = out.status,
            bytes = out.bytes,
            ms = started.elapsed().as_millis() as u64,
            "a web request ended"
        );
        serde_json::to_value(out).map_err(|e| EngineError::internal(e.to_string()))
    }
    .await;

    // The request ended, or stopped: the values of the secrets do not stay in memory.
    for v in values.values_mut() {
        v.zeroize();
    }
    values.clear();
    match result {
        Err(e) if e.code == "E_CANCELLED" && slot.token.is_cancelled() => {
            Err(EngineError::new("E_CANCELLED", format!("The consent for {label} ended. The request stopped.")))
        }
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_secret_places_and_refuses_a_wrong_form() {
        let t = "a {{secret:shop.token}} b {{secret:other}}";
        let p = secret_places(t);
        assert_eq!(p.iter().map(|x| x.name).collect::<Vec<_>>(), vec!["shop.token", "other"]);
        assert_eq!(starts(t, "secret"), 2);
        // A wrong form is an error, never plain text.
        for bad in ["{{ secret: shop.token }}", "{{SECRET:a}}", "{{secret:Bad}}", "{{secret:}}", "{{secret:a", "{{secret:{{secret:a}}"] {
            assert!(secret_names_in(&[bad]).is_err(), "{bad}");
        }
        assert_eq!(secret_names_in(&["x", "{{secret:a}}{{secret:a}}"]).unwrap(), vec!["a"]);
        let many = "{{secret:a}}".repeat(51);
        assert_eq!(secret_names_in(&[many.as_str()]).unwrap_err().code, "E_LIMIT");
        assert!(secret_names_in(&["no secret {{ here }} {not} {{sec}}"]).unwrap().is_empty());
    }

    #[test]
    fn finds_signature_places_in_the_right_form_only() {
        let signs = vec![SignSpec { alg: SignAlg::HmacSha256, secret: "k".into(), data: "d".into(), encoding: SignEncoding::Hex }];
        assert!(check_signs(&["x {{sign:0}} y"], &signs).is_ok());
        assert!(check_signs(&["{{sign:1}}"], &signs).is_err());
        assert!(check_signs(&["{{ sign: 0 }}"], &signs).is_err());
        assert!(check_signs(&["{{sign:00}}"], &signs).is_err());
        let nested = vec![SignSpec { data: "{{sign:0}}".into(), ..signs[0].clone() }];
        assert!(check_signs(&["{{sign:0}}"], &nested).is_err());
    }

    #[test]
    fn fills_secrets_and_signatures_with_the_encoding_of_the_place() {
        let mut values: Values = HashMap::new();
        values.insert("a".into(), Zeroizing::new("p q/&".into()));
        assert_eq!(fill("x={{secret:a}}", &values, &encode_uri_component), "x=p%20q%2F%26");
        assert_eq!(fill("x={{secret:a}}", &values, &plain), "x=p q/&");
        assert_eq!(fill("{{secret:missing}}!", &values, &plain), "!");
        assert_eq!(signed("s={{sign:1}}{{sign:0}}", &["A".into(), "B".into()], &plain), "s=BA");
        assert_eq!(signed("s={{sign:0}}", &[], &plain), "s={{sign:0}}");
    }

    #[test]
    fn signs_as_node_does() {
        // HMAC-SHA256("key", "The quick brown fox jumps over the lazy dog").
        let g = SignSpec { alg: SignAlg::HmacSha256, secret: "k".into(), data: String::new(), encoding: SignEncoding::Hex };
        assert_eq!(
            sign_text(&g, b"key", "The quick brown fox jumps over the lazy dog"),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
        let b64 = SignSpec { encoding: SignEncoding::Base64, ..g.clone() };
        assert_eq!(sign_text(&b64, b"key", "The quick brown fox jumps over the lazy dog"), "97yD9DBThCSxMpjmqm+xQ+9NWaFJRhdZl0edvC0aPNg=");
        let url = SignSpec { encoding: SignEncoding::Base64url, ..g };
        assert_eq!(sign_text(&url, b"key", "The quick brown fox jumps over the lazy dog"), "97yD9DBThCSxMpjmqm-xQ-9NWaFJRhdZl0edvC0aPNg");
    }

    #[test]
    fn knows_text_types_and_utf8_text_with_a_cut_character() {
        for t in ["application/json; charset=utf-8", "application/problem+json", "text/html", "image/svg+xml", "application/xml", "application/yaml"] {
            assert!(is_text_type(Some(t)), "{t}");
        }
        for t in ["application/octet-stream", "image/png", "application/pdf"] {
            assert!(!is_text_type(Some(t)), "{t}");
        }
        assert!(!is_text_type(None));
        let euro = "price: 5€".as_bytes();
        assert_eq!(utf8_text(euro, false).as_deref(), Some("price: 5€"));
        assert_eq!(utf8_text(&euro[..euro.len() - 1], true).as_deref(), Some("price: 5"));
        assert_eq!(utf8_text(&euro[..euro.len() - 1], false), None);
        assert_eq!(utf8_text(&[0xff, 0xfe], false), None);
        assert_eq!(utf8_text(b"", true).as_deref(), Some(""));
    }

    #[test]
    fn counts_the_requests_of_a_minute_and_of_a_moment() {
        let sends = Arc::new(Sends::default());
        let slots: Vec<SendSlot> = (0..PARALLEL).map(|_| sends.take("http://h", "r_abc12345", 1).unwrap()).collect();
        assert_eq!(sends.take("http://h", "r_abc12345", 1).unwrap_err().code, "E_BUSY");
        assert_eq!(sends.stop(Some("http://h"), Some("r_other123")), 0);
        assert_eq!(sends.stop(Some("http://h"), None), PARALLEL);
        assert!(slots.iter().all(|s| s.token.is_cancelled()));
        drop(slots);
        assert_eq!(sends.open_count(), 0);
        // 6 went in this minute: 114 more go, then the limit of each minute.
        for _ in 0..(PER_MINUTE - PARALLEL) {
            drop(sends.take("http://h", "r_abc12345", 1).unwrap());
        }
        let e = sends.take("http://h", "r_abc12345", 1).unwrap_err();
        assert_eq!(e.code, "E_BUSY");
        assert!(e.message.contains("in each minute"));
    }
}
