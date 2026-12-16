//! The messages of the Jupyter protocol (version 5.3) as ZMTP frames.
//!
//! A message is the routing ids, the delimiter `<IDS|MSG>`, a HMAC-SHA256
//! signature (hex), four JSON parts (header, parent header, metadata,
//! content) and the buffers. The signature covers the four JSON parts. A
//! message with a wrong signature is dropped.

use ring::hmac;
use serde::Serialize;
use serde_json::Value;

pub const DELIM: &[u8] = b"<IDS|MSG>";

/// The connection file of a kernel, as Jupyter reads it.
#[derive(Debug, Clone, Serialize, serde::Deserialize)]
pub struct ConnectionInfo {
    pub ip: String,
    pub transport: String,
    pub shell_port: u16,
    pub iopub_port: u16,
    pub stdin_port: u16,
    pub control_port: u16,
    pub hb_port: u16,
    pub key: String,
    pub signature_scheme: String,
    pub kernel_name: String,
}

#[derive(Debug, Clone, PartialEq)]
pub struct JupyterMessage {
    pub header: Value,
    pub parent_header: Value,
    pub metadata: Value,
    pub content: Value,
    pub buffers: Vec<Vec<u8>>,
}

impl JupyterMessage {
    pub fn msg_type(&self) -> &str {
        self.header.get("msg_type").and_then(Value::as_str).unwrap_or("")
    }

    /// The id of the request that this message answers, or "".
    pub fn parent_id(&self) -> &str {
        self.parent_header.get("msg_id").and_then(Value::as_str).unwrap_or("")
    }
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push(DIGITS[usize::from(b >> 4)] as char);
        out.push(DIGITS[usize::from(b & 15)] as char);
    }
    out
}

/// The signature of the parts: HMAC-SHA256 as lower case hex. An empty key gives an empty signature.
pub fn sign(key: &[u8], parts: &[&[u8]]) -> String {
    if key.is_empty() {
        return String::new();
    }
    let k = hmac::Key::new(hmac::HMAC_SHA256, key);
    let mut ctx = hmac::Context::with_key(&k);
    for p in parts {
        ctx.update(p);
    }
    hex(ctx.sign().as_ref())
}

/// Equal bytes, in a time that does not depend on where they differ (the length is not secret).
fn same_bytes(a: &[u8], b: &[u8]) -> bool {
    a.len() == b.len() && a.iter().zip(b).fold(0u8, |diff, (x, y)| diff | (x ^ y)) == 0
}

/// The frames of a message after the routing ids: delimiter, signature, four JSON parts, buffers.
pub fn serialize(key: &[u8], header: &Value, parent: &Value, metadata: &Value, content: &Value) -> Vec<Vec<u8>> {
    let parts: Vec<Vec<u8>> = [header, parent, metadata, content]
        .iter()
        .map(|p| serde_json::to_vec(p).unwrap_or_else(|_| b"{}".to_vec()))
        .collect();
    let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
    let signature = sign(key, &refs);
    let mut out = vec![DELIM.to_vec(), signature.into_bytes()];
    out.extend(parts);
    out
}

/// A message from its frames, or None when it is not valid or its signature is wrong.
pub fn deserialize(key: &[u8], frames: &[Vec<u8>]) -> Option<JupyterMessage> {
    let at = frames.iter().position(|f| f == DELIM)?;
    if frames.len() < at + 6 {
        return None;
    }
    let sig = &frames[at + 1];
    let parts = &frames[at + 2..at + 6];
    if !key.is_empty() {
        let refs: Vec<&[u8]> = parts.iter().map(Vec::as_slice).collect();
        let want = sign(key, &refs);
        if !same_bytes(sig, want.as_bytes()) {
            return None;
        }
    }
    let mut json = parts.iter().map(|p| serde_json::from_slice::<Value>(p).ok());
    let header = json.next()??;
    let parent = json.next()?;
    let metadata = json.next()?;
    let content = json.next()?;
    if !header.get("msg_type").is_some_and(Value::is_string) {
        return None;
    }
    let object = |v: Option<Value>| match v {
        Some(v) if !v.is_null() => v,
        _ => Value::Object(Default::default()),
    };
    Some(JupyterMessage {
        header,
        parent_header: object(parent),
        metadata: object(metadata),
        content: object(content),
        buffers: frames[at + 6..].to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn hmac_sha256_vectors() {
        // RFC 4231, test case 2.
        assert_eq!(
            sign(b"Jefe", &[b"what do ya want for nothing?"]),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // The same data in two parts gives the same signature.
        assert_eq!(
            sign(b"Jefe", &[b"what do ya want ", b"for nothing?"]),
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
        // RFC 4231, test case 1.
        assert_eq!(
            sign(&[0x0b; 20], &[b"Hi There"]),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        assert_eq!(sign(b"", &[b"anything"]), "");
    }

    /// The four parts of a message, signed by hand with Python's hmac and by jupyter_client (`Session.sign`) with this key.
    #[test]
    fn jupyter_signature_vector() {
        let key = b"a0436f6c-1916-498b-8eb9-e81ab9368e84";
        let header = br#"{"msg_id":"1","msg_type":"kernel_info_request","session":"s","username":"u","date":"2026-01-01T00:00:00.000Z","version":"5.3"}"#;
        let parent = b"{}";
        let metadata = b"{}";
        let content = b"{}";
        assert_eq!(
            sign(key, &[header, parent, metadata, content]),
            "77092efd2236359132bc61a2d20019d44ecf93ba6a957fab14474b6658c2bdce"
        );
    }

    fn msg(key: &[u8]) -> Vec<Vec<u8>> {
        serialize(
            key,
            &json!({"msg_id": "m1", "msg_type": "execute_request", "session": "s", "username": "moss", "date": "d", "version": "5.3"}),
            &json!({}),
            &json!({}),
            &json!({"code": "1+1"}),
        )
    }

    #[test]
    fn round_trip() {
        let frames = msg(b"secret");
        assert_eq!(frames[0], DELIM);
        assert_eq!(frames.len(), 6);
        assert_eq!(frames[1].len(), 64);
        let m = deserialize(b"secret", &frames).unwrap();
        assert_eq!(m.msg_type(), "execute_request");
        assert_eq!(m.content["code"], "1+1");
        assert_eq!(m.parent_id(), "");
        // Routing ids before the delimiter and buffers after the parts are kept apart.
        let mut with = vec![b"id1".to_vec(), b"id2".to_vec()];
        with.extend(frames.clone());
        with.push(vec![1, 2, 3]);
        let m = deserialize(b"secret", &with).unwrap();
        assert_eq!(m.buffers, vec![vec![1, 2, 3]]);
    }

    #[test]
    fn a_wrong_signature_is_dropped() {
        let frames = msg(b"secret");
        assert!(deserialize(b"other key", &frames).is_none());
        // A part that changed after the signature.
        let mut tampered = frames.clone();
        tampered[5] = br#"{"code":"import os"}"#.to_vec();
        assert!(deserialize(b"secret", &tampered).is_none());
        // A signature of another case or length.
        let mut upper = frames.clone();
        upper[1] = upper[1].to_ascii_uppercase();
        assert!(deserialize(b"secret", &upper).is_none());
        let mut short = frames.clone();
        short[1].truncate(10);
        assert!(deserialize(b"secret", &short).is_none());
        let mut empty = frames.clone();
        empty[1] = Vec::new();
        assert!(deserialize(b"secret", &empty).is_none());
    }

    #[test]
    fn malformed_messages_are_dropped() {
        let frames = msg(b"k");
        assert!(deserialize(b"k", &frames[1..]).is_none(), "no delimiter");
        assert!(deserialize(b"k", &frames[..5]).is_none(), "a part is missing");
        // Parts that are not JSON, signed right.
        let parts: Vec<&[u8]> = vec![b"not json", b"{}", b"{}", b"{}"];
        let mut bad = vec![DELIM.to_vec(), sign(b"k", &parts).into_bytes()];
        bad.extend(parts.iter().map(|p| p.to_vec()));
        assert!(deserialize(b"k", &bad).is_none());
        // A header with no msg_type.
        let parts: Vec<&[u8]> = vec![b"{}", b"{}", b"{}", b"{}"];
        let mut bad = vec![DELIM.to_vec(), sign(b"k", &parts).into_bytes()];
        bad.extend(parts.iter().map(|p| p.to_vec()));
        assert!(deserialize(b"k", &bad).is_none());
    }

    #[test]
    fn hex_form() {
        assert_eq!(hex(&[0, 1, 0xab, 0xff]), "0001abff");
    }
}
