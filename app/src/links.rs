//! Links. Moss.app opens http and https links only, in your browser, and the
//! page asks for it with the call `app.openUrl {url}`. A link of another kind
//! (`file:`, `javascript:`, `x-apple.systempreferences:`, an app of your Mac)
//! never opens: it could start a program or leak a file.
//!
//! A link is never written to the log.

use enigma::{Core, EngineError, Registry};
use serde::Deserialize;
use serde_json::json;
use std::sync::Arc;
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;
use url::Url;

/// A link is at most this long.
const MAX_LEN: usize = 2048;

/// The link, when it is a web link that Moss opens: http or https, with a host, with no
/// password in it, and with no space or control character.
pub fn web_url(text: &str) -> Option<Url> {
    if text.is_empty() || text.len() > MAX_LEN || text.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let url = Url::parse(text).ok()?;
    let web = matches!(url.scheme(), "http" | "https");
    let named = url.host_str().is_some_and(|h| !h.is_empty());
    // "https://paypal.com@evil.example" shows one host and goes to another.
    let plain = url.username().is_empty() && url.password().is_none();
    (web && named && plain).then_some(url)
}

/// Open a web link in the browser of your Mac. False when the link is not a web link, or the
/// browser did not start.
pub fn open_in_browser(app: &AppHandle, text: &str) -> bool {
    let Some(url) = web_url(text) else { return false };
    match app.opener().open_url(url.as_str(), None::<&str>) {
        Ok(()) => true,
        Err(_) => {
            // The link itself stays out of the log.
            tracing::warn!("a web link did not open in the browser");
            false
        }
    }
}

/// The calls of this host: `app.openUrl`.
pub fn register(r: &mut Registry, _core: &Arc<Core>, app: AppHandle) {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct OpenUrl {
        url: String,
    }

    r.add("app.openUrl", move |_ctx: enigma::Ctx, a: OpenUrl| {
        let app = app.clone();
        async move {
            if web_url(&a.url).is_none() {
                return Err(EngineError::invalid("Moss opens web links only: a link that starts with http:// or https://."));
            }
            let opened = tokio::task::spawn_blocking(move || open_in_browser(&app, &a.url))
                .await
                .map_err(|_| EngineError::internal("The link did not open."))?;
            Ok(json!({ "opened": opened }))
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_links_open() {
        assert_eq!(web_url("https://example.com/a?b=c#d").unwrap().as_str(), "https://example.com/a?b=c#d");
        assert!(web_url("http://127.0.0.1:7340/").is_some());
        assert!(web_url("HTTPS://Example.com").is_some());
        assert!(web_url("http://[::1]:8080/x").is_some());
    }

    #[test]
    fn other_links_never_open() {
        for text in [
            "",
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,<b>x</b>",
            "mailto:me@example.com",
            "ftp://example.com/",
            "x-apple.systempreferences:com.apple.preference.security",
            "ssh://example.com",
            "tauri://localhost",
            "vscode://file/etc/passwd",
            "https://",
            "example.com",
            "//example.com",
            "https://paypal.com@evil.example/",
            "https://user:pw@example.com/",
            "https://example.com/a b",
            "https://example.com/\n",
            "https://example.com/\u{0}",
            " https://example.com",
        ] {
            assert!(web_url(text).is_none(), "{text:?} must not open");
        }
        assert!(web_url(&format!("https://example.com/{}", "a".repeat(MAX_LEN))).is_none());
    }
}
