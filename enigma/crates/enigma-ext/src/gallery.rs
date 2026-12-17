//! Open VSX, the public gallery of extensions: search, the page of an extension, its icon and its
//! files. Nothing here runs or installs an extension.
//!
//! Enigma asks the gallery only when you use the store. A question has the words that you typed and
//! nothing of your projects.

use crate::package::{self, check_id, check_version};
use enigma_core::{EngineError, Result};
use enigma_lsp::unpack::Cancel;
use enigma_lsp::{DownloadOptions, Downloaded, Downloader, Hosts};
use ring::signature::{ED25519, UnparsedPublicKey};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::Arc;

pub const BASE: &str = "https://open-vsx.org";
/// The gallery, and the store of its files.
pub const HOSTS: &[&str] = &["open-vsx.org", "openvsx.eclipsecontent.org"];
/// The key that Open VSX signs extensions with, and its id there.
pub const KEY_ID: &str = "14ccb407-4e79-41ed-be5a-6d608325c45a";
pub const KEY: [u8; 32] = [
    0x8d, 0xef, 0xaf, 0x01, 0xa4, 0x92, 0xd7, 0x31, 0xd5, 0xe5, 0x61, 0xc2, 0x25, 0x26, 0xb9, 0x51, 0x7b, 0xf1, 0x46, 0x8e, 0xbe, 0xc9,
    0xea, 0xc4, 0x53, 0x72, 0x04, 0x9a, 0xdb, 0x84, 0xb8, 0x5e,
];

/// The most that a VSIX may have.
pub const MAX_VSIX: u64 = 300 * 1024 * 1024;
const MAX_JSON: u64 = 4 * 1024 * 1024;
const MAX_ICON: u64 = 1024 * 1024;
const MAX_TEXT: u64 = 1024 * 1024;
pub const PAGE: u64 = 30;

/// A place of the gallery: the network, or the files of a test.
pub struct Gallery {
    pub download: Downloader,
    /// The keys of the gallery that Moss knows, by their id.
    pub keys: Vec<(String, [u8; 32])>,
    pub tmp: PathBuf,
    /// "darwin-arm64" or "darwin-x64".
    pub target: &'static str,
}

/// The files of one version of an extension for this computer.
#[derive(Debug, Clone)]
pub struct Release {
    pub id: String,
    pub version: String,
    pub vsix: String,
    pub sha256: Option<String>,
    /// The address of the signature and the key for it. None: there is none, or its key is not one that
    /// Moss knows, so the install says that it is not signed.
    pub signature: Option<(String, [u8; 32])>,
}

/// The words of a question in an address: letters and digits stay, each other byte is %XX.
fn escape(text: &str) -> String {
    text.bytes()
        .map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") })
        .collect()
}

/// An address of the gallery in one of its answers. Any other address is dropped.
fn own(v: &Value) -> Option<String> {
    v.as_str().filter(|u| HOSTS.iter().any(|h| u.strip_prefix("https://").and_then(|r| r.strip_prefix(h)).is_some_and(|r| r.starts_with('/')))).map(str::to_owned)
}

fn short(v: &Value, max: usize) -> String {
    v.as_str().unwrap_or("").chars().filter(|c| !c.is_control()).take(max).collect()
}

/// A web address that a page may show as a link.
fn link(v: &Value) -> Option<String> {
    let url = v.as_str()?.trim_start_matches("git+").trim_end_matches(".git");
    (url.starts_with("https://") && url.len() < 500).then(|| url.to_owned())
}

/// One extension in a list.
fn card(e: &Value) -> Option<Value> {
    let id = format!("{}.{}", e["namespace"].as_str()?, e["name"].as_str()?);
    check_id(&id).ok()?;
    let name = Some(short(&e["displayName"], 120)).filter(|n| !n.is_empty()).unwrap_or_else(|| short(&e["name"], 120));
    Some(json!({
        "id": id,
        "name": name,
        "publisher": Some(short(&e["namespaceDisplayName"], 80)).filter(|n| !n.is_empty()).unwrap_or_else(|| short(&e["namespace"], 80)),
        "description": short(&e["description"], 300),
        "version": short(&e["version"], 64),
        "downloads": e["downloadCount"].as_u64().unwrap_or(0),
        "rating": e["averageRating"].as_f64(),
        "reviews": e["reviewCount"].as_u64().unwrap_or(0),
        "verified": e["verified"].as_bool().unwrap_or(false),
        "deprecated": e["deprecated"].as_bool().unwrap_or(false),
        "updated": short(&e["timestamp"], 40),
        "icon": own(&e["files"]["icon"]),
    }))
}

/// The data address of a picture, when its first bytes are of a kind that Moss shows.
pub fn picture(bytes: &[u8], svg: bool) -> Option<String> {
    use base64::Engine as _;
    let kind = match bytes {
        [0x89, b'P', b'N', b'G', ..] => "png",
        [0xff, 0xd8, 0xff, ..] => "jpeg",
        [b'G', b'I', b'F', b'8', ..] => "gif",
        [b'R', b'I', b'F', b'F', _, _, _, _, b'W', b'E', b'B', b'P', ..] => "webp",
        _ if svg && std::str::from_utf8(bytes).is_ok_and(|t| t.contains("<svg")) => "svg+xml",
        _ => return None,
    };
    Some(format!("data:image/{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(bytes)))
}

impl Gallery {
    /// Get a file of the gallery into memory.
    async fn get(&self, url: &str, max: u64) -> Result<Vec<u8>> {
        let name: String = enigma_core::store::random_bytes::<8>().iter().map(|b| format!("{b:02x}")).collect();
        let file = self.tmp.join(format!("get-{name}"));
        enigma_core::store::make_private_dir(&self.tmp)?;
        let got = self.fetch(url, &file, max, Arc::new(|_, _| {}), Cancel::new(), Hosts::Only(HOSTS)).await;
        let bytes = match got {
            Ok(_) => tokio::fs::read(&file).await.map_err(EngineError::from),
            Err(e) => Err(e),
        };
        let _ = tokio::fs::remove_file(&file).await;
        bytes
    }

    pub async fn fetch(
        &self,
        url: &str,
        to: &Path,
        max: u64,
        on_progress: Arc<dyn Fn(u64, Option<u64>) + Send + Sync>,
        cancel: Cancel,
        hosts: Hosts,
    ) -> Result<Downloaded> {
        (self.download)(url.to_owned(), to.to_path_buf(), DownloadOptions { hosts, max_bytes: max, cancel, on_progress }).await
    }

    async fn json(&self, path: &str) -> Result<Value> {
        let bytes = self.get(&format!("{BASE}{path}"), MAX_JSON).await.map_err(|e| {
            if e.code == "E_NOT_FOUND" { EngineError::not_found("Open VSX does not have this extension.") } else { e }
        })?;
        serde_json::from_slice(&bytes).map_err(|_| EngineError::unavailable("Open VSX gave an answer that Moss cannot read."))
    }

    async fn text(&self, url: Option<String>) -> String {
        let Some(url) = url else { return String::new() };
        self.get(&url, MAX_TEXT).await.map(|b| String::from_utf8_lossy(&b).into_owned()).unwrap_or_default()
    }

    pub async fn search(&self, query: &str, category: Option<&str>, sort: &str, offset: u64) -> Result<Value> {
        let mut path = format!("/api/-/search?size={PAGE}&offset={offset}&sortBy={sort}&sortOrder=desc");
        if !query.is_empty() {
            path.push_str(&format!("&query={}", escape(query)));
        }
        if let Some(c) = category {
            path.push_str(&format!("&category={}", escape(c)));
        }
        let found = self.json(&path).await?;
        let list: Vec<Value> = found["extensions"].as_array().map(|l| l.iter().filter_map(card).collect()).unwrap_or_default();
        Ok(json!({ "extensions": list, "total": found["totalSize"].as_u64().unwrap_or(0) }))
    }

    /// The page of an extension: what it is, what it does in Moss, and its own words.
    pub async fn details(&self, id: &str) -> Result<Value> {
        let (ns, name) = check_id(id)?;
        let e = self.json(&format!("/api/{}/{}", escape(ns), escape(name))).await?;
        let mut out = card(&e).ok_or_else(|| EngineError::unavailable("Open VSX gave an answer that Moss cannot read."))?;
        let files = &e["files"];
        let (manifest, readme) = tokio::join!(self.text(own(&files["manifest"])), self.text(own(&files["readme"])));
        let parts = crate::jsonc::parse(&manifest).ok().and_then(|m| package::read(&m, &Value::Null).ok()).map(|p| p.parts);
        let size = [self.target, "universal"].iter().find_map(|t| e["downloadSizes"][*t].as_u64());
        out["parts"] = json!(parts);
        out["readme"] = json!(readme);
        out["size"] = json!(size);
        out["license"] = json!(short(&e["license"], 80));
        out["repository"] = json!(link(&e["repository"]).or_else(|| link(&e["homepage"])));
        out["page"] = json!(format!("{BASE}/extension/{ns}/{name}"));
        out["categories"] = json!(e["categories"].as_array().map(|l| l.iter().map(|c| short(c, 40)).collect::<Vec<_>>()).unwrap_or_default());
        out["forThisMac"] = json!([self.target, "universal"].iter().any(|t| own(&e["downloads"][*t]).is_some()));
        Ok(out)
    }

    pub async fn icon(&self, url: &str) -> Result<Option<String>> {
        let url = own(&json!(url)).ok_or_else(|| EngineError::invalid("ext.icon: the address is not one of the gallery."))?;
        Ok(picture(&self.get(&url, MAX_ICON).await?, false))
    }

    /// The newest version of an extension that this computer can use.
    pub async fn release(&self, id: &str) -> Result<Release> {
        let (ns, name) = check_id(id)?;
        let base = format!("/api/{}/{}", escape(ns), escape(name));
        let e = self.json(&base).await?;
        let target = [self.target, "universal"]
            .into_iter()
            .find(|t| own(&e["downloads"][*t]).is_some())
            .ok_or_else(|| EngineError::unavailable("This extension has no version for this Mac."))?;
        let version = short(&e["version"], 64);
        check_version(&version)?;
        // The address of a target has the checks of the file of that target.
        let e = if e["targetPlatform"].as_str() == Some(target) { e } else { self.json(&format!("{base}/{target}/{version}")).await? };
        let files = &e["files"];
        Ok(Release {
            id: format!("{}.{}", short(&e["namespace"], 128), short(&e["name"], 128)),
            version,
            vsix: own(&files["download"]).ok_or_else(|| EngineError::unavailable("Open VSX has no file for this extension."))?,
            sha256: match own(&files["sha256"]) {
                Some(url) => self.get(&url, 1024).await.ok().and_then(|b| String::from_utf8(b).ok()).and_then(|t| t.split_whitespace().next().map(str::to_lowercase)),
                None => None,
            },
            signature: own(&files["signature"]).zip(self.key_of(&files["publicKey"])),
        })
    }

    fn key_of(&self, address: &Value) -> Option<[u8; 32]> {
        let id = own(address)?;
        self.keys.iter().find(|(known, _)| id.ends_with(&format!("/{known}"))).map(|(_, key)| *key)
    }

    /// Check the signature of Open VSX over a file. False: Moss knows no signature for it. A signature
    /// that does not fit is an error.
    pub async fn check_signature(&self, release: &Release, file: &Path) -> Result<bool> {
        let Some((url, key)) = &release.signature else { return Ok(false) };
        let zip = file.with_extension("sigzip");
        tokio::fs::write(&zip, self.get(url, MAX_JSON).await?).await?;
        let out = tokio::process::Command::new("/usr/bin/unzip")
            .arg("-p")
            .arg(&zip)
            .arg(".signature.sig")
            .stdin(std::process::Stdio::null())
            .kill_on_drop(true)
            .output()
            .await
            .map_err(|_| EngineError::unavailable("Moss could not read the signature."))?;
        let _ = tokio::fs::remove_file(&zip).await;
        let (signature, file, key) = (out.stdout, file.to_path_buf(), *key);
        let fits = tokio::task::spawn_blocking(move || -> Result<bool> {
            let bytes = std::fs::read(&file)?;
            Ok(UnparsedPublicKey::new(&ED25519, key).verify(&bytes, &signature).is_ok())
        })
        .await
        .map_err(|_| EngineError::internal("The check stopped."))??;
        if fits { Ok(true) } else { Err(EngineError::new("E_TAMPER", "The signature of Open VSX does not fit this file. Moss deleted it.")) }
    }
}

/// The id in an address of a page of an extension: Open VSX, or the marketplace of VS Code.
pub fn id_in(url: &str) -> Option<String> {
    let rest = url.strip_prefix("https://")?;
    let id = if let Some(path) = rest.strip_prefix("open-vsx.org/extension/") {
        let mut parts = path.split(['/', '?', '#']);
        format!("{}.{}", parts.next()?, parts.next()?)
    } else {
        let query = rest.strip_prefix("marketplace.visualstudio.com/items?")?;
        query.split(['&', '#']).find_map(|p| p.strip_prefix("itemName="))?.to_owned()
    };
    check_id(&id).ok()?;
    Some(id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_address_of_a_page_has_an_id() {
        assert_eq!(id_in("https://open-vsx.org/extension/vue/volar").as_deref(), Some("vue.volar"));
        assert_eq!(id_in("https://marketplace.visualstudio.com/items?itemName=esbenp.prettier-vscode&ssr=false").as_deref(), Some("esbenp.prettier-vscode"));
        assert_eq!(id_in("https://example.com/a.vsix"), None);
    }

    #[test]
    fn only_addresses_of_the_gallery_pass() {
        assert!(own(&json!("https://open-vsx.org/api/a")).is_some());
        for bad in ["http://open-vsx.org/a", "https://open-vsx.org.evil.test/a", "https://evil.test/open-vsx.org/", "x"] {
            assert!(own(&json!(bad)).is_none(), "{bad}");
        }
        assert_eq!(escape("c++ & vue"), "c%2B%2B%20%26%20vue");
        assert_eq!(link(&json!("git+https://github.com/a/b.git")).as_deref(), Some("https://github.com/a/b"));
        assert!(link(&json!("javascript:x")).is_none());
    }

    #[test]
    fn a_picture_is_known_by_its_bytes() {
        assert!(picture(b"\x89PNG....", false).unwrap().starts_with("data:image/png;base64,"));
        assert!(picture(b"<svg xmlns=''/>", false).is_none());
        assert!(picture(b"<svg xmlns=''/>", true).unwrap().starts_with("data:image/svg+xml"));
        assert!(picture(b"<html>", true).is_none());
    }

    #[test]
    fn the_key_is_the_public_key_of_open_vsx() {
        use base64::Engine as _;
        let der = base64::engine::general_purpose::STANDARD.decode("MCowBQYDK2VwAyEAje+vAaSS1zHV5WHCJSa5UXvxRo6+yerEU3IEmtuEuF4=").unwrap();
        assert_eq!(&der[der.len() - 32..], KEY);
    }
}
