//! The address of the dev server of a browser run, and the pages to look at.

use enigma_core::{EngineError, Result};

/// A port that Moss gives to a proxy that does not exist: a dev server never uses it.
pub const DEAD_PORT: u16 = 9;

/// The address of a dev server on this computer: http, a loopback host and a port.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProofUrl {
    /// "http://127.0.0.1:5173"
    pub origin: String,
    /// "127.0.0.1", "localhost" or "[::1]"
    pub hostname: String,
    pub port: u16,
    /// The path and the query, at least "/".
    pub path: String,
}

impl ProofUrl {
    pub fn href(&self) -> String {
        format!("{}{}", self.origin, self.path)
    }

    /// "127.0.0.1:5173"
    pub fn host(&self) -> String {
        format!("{}:{}", self.hostname, self.port)
    }
}

fn invalid(message: &str) -> EngineError {
    EngineError::invalid(message)
}

/// The address of the dev server: http on this computer, with a port.
pub fn check_proof_url(text: &str) -> Result<ProofUrl> {
    let not_url = || invalid("The address of the page is not a URL.");
    if text.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(not_url());
    }
    let (scheme, rest) = text.split_once("://").ok_or_else(not_url)?;
    if !scheme.eq_ignore_ascii_case("http") {
        return if scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+-.".contains(c)) && !scheme.is_empty() {
            Err(invalid("The address of the page must start with \"http://\"."))
        } else {
            Err(not_url())
        };
    }
    let end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
    let (authority, tail) = rest.split_at(end);
    if authority.contains('@') {
        return Err(invalid("The address of the page has a user name or a password."));
    }
    let (hostname, port_text) = if let Some(inner) = authority.strip_prefix('[') {
        let close = inner.find(']').ok_or_else(not_url)?;
        let after = &inner[close + 1..];
        (format!("[{}]", &inner[..close]), after.strip_prefix(':').map(str::to_owned))
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h.to_owned(), Some(p.to_owned())),
            None => (authority.to_owned(), None),
        }
    };
    if hostname.is_empty() {
        return Err(not_url());
    }
    let hostname = hostname.to_lowercase();
    if !["127.0.0.1", "localhost", "[::1]"].contains(&hostname.as_str()) {
        return Err(invalid("The page must be on this computer: 127.0.0.1, localhost or [::1]."));
    }
    let port: Option<u16> = match port_text.as_deref() {
        None | Some("") => None,
        Some(p) if p.bytes().all(|b| b.is_ascii_digit()) && p.len() <= 5 => match p.parse::<u32>() {
            Ok(n) if n <= 65535 => Some(n as u16),
            _ => return Err(not_url()),
        },
        Some(_) => return Err(not_url()),
    };
    // The default port of http is no port in a URL.
    let port = match port {
        None | Some(80) => {
            return Err(invalid("Give the port of the dev server in the address, for example http://127.0.0.1:5173/."));
        }
        Some(p) => p,
    };
    if port == DEAD_PORT {
        return Err(invalid(&format!("Moss uses the port {port} itself. Give the port of the dev server.")));
    }
    let tail = tail.split('#').next().unwrap_or("");
    let path = if tail.is_empty() || tail.starts_with('?') { format!("/{tail}") } else { tail.to_owned() };
    Ok(ProofUrl { origin: format!("http://{hostname}:{port}"), hostname, port, path })
}

/// A page path starts with "/" and has no spaces, for example "/settings".
pub fn check_page_path(path: &str) -> Result<String> {
    if !path.starts_with('/')
        || path.starts_with("//")
        || path.len() > 2000
        || path.chars().any(|c| c.is_whitespace() || c == '\\' || c.is_control())
    {
        return Err(invalid("A page path starts with \"/\" and has no spaces, for example \"/settings\"."));
    }
    Ok(path.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn takes_a_dev_server_on_this_computer_with_a_port() {
        for url in ["http://127.0.0.1:5173/", "http://localhost:3000/app?x=1", "http://[::1]:8080/"] {
            assert_eq!(check_proof_url(url).unwrap().href(), url);
        }
        assert_eq!(check_proof_url("http://localhost:3000").unwrap().href(), "http://localhost:3000/");
        assert_eq!(check_proof_url("HTTP://LocalHost:3000/x#top").unwrap().href(), "http://localhost:3000/x");
        assert_eq!(check_proof_url("http://127.0.0.1:5173/").unwrap().host(), "127.0.0.1:5173");
    }

    #[test]
    fn refuses_all_other_addresses() {
        for url in [
            "https://127.0.0.1:5173/",
            "http://127.0.0.1/",
            "http://example.com:80/",
            "http://192.168.1.2:5173/",
            "http://10.0.0.1:5173/",
            "http://localhost.example.com:5173/",
            "http://user:pw@127.0.0.1:5173/",
            "http://127.0.0.1:9/",
            "http://127.0.0.1:99999/",
            "http://127.0.0.1:80/",
            "file:///etc/hosts",
            "not a url",
        ] {
            assert_eq!(check_proof_url(url).unwrap_err().code, "E_INVALID", "{url}");
        }
    }

    #[test]
    fn page_paths() {
        assert!(check_page_path("/settings").is_ok());
        assert!(check_page_path("/a?b=1").is_ok());
        for bad in ["settings", "//host/x", "/a b", "/a\\b", "/a\nb"] {
            assert_eq!(check_page_path(bad).unwrap_err().code, "E_INVALID", "{bad}");
        }
    }
}
