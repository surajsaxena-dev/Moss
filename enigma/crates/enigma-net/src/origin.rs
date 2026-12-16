//! The hosts of web requests, and the addresses that no request may reach.
//! This is a port of `net/origin.ts` of Rumi: the same rules, the same words.
//!
//! A consent names an origin: the scheme, the host and the port, for example
//! "https://api.shop.dev" or "http://localhost:3000". A request goes only to
//! the origin of a consent, and only to an address that fits its host:
//!
//! - A name of the network (for example api.shop.dev) never goes to this
//!   computer (127.0.0.0/8, ::1), to "any address" (0.0.0.0, ::) or to a
//!   link-local address (169.254.0.0/16, fe80::/10, for example the metadata
//!   service of a cloud). So a name cannot point to a service of this
//!   computer later (DNS rebinding). Addresses of a local network are fine.
//! - "localhost" and the names that end with ".localhost" go only to this
//!   computer.
//! - An IP address goes only to itself, and never to "any address".
//! - No request goes to a link-local address or to the metadata service of a
//!   cloud, by a name or by an IP address (169.254.169.254, fd00:ec2::254,
//!   100.100.100.200, and these addresses inside the NAT64 prefix 64:ff9b::/96).
//! - No request goes to a server of Enigma itself.

use enigma_core::{EngineError, Result};
use reqwest::Url;
use std::net::{IpAddr, Ipv6Addr};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostKind {
    /// A name of the network.
    Name,
    /// "localhost", or a name that ends with ".localhost".
    Local,
    /// An IP address.
    Ip,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scheme {
    Http,
    Https,
}

impl Scheme {
    pub fn as_str(self) -> &'static str {
        match self {
            Scheme::Http => "http",
            Scheme::Https => "https",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NetOrigin {
    /// The origin, for example "https://api.shop.dev" or "http://127.0.0.1:8080".
    pub origin: String,
    pub scheme: Scheme,
    /// The host name or the IP address, with no brackets, in small letters.
    pub hostname: String,
    pub port: u16,
    pub kind: HostKind,
}

impl NetOrigin {
    /// The address of the host, when it is an IP address.
    pub fn ip(&self) -> Option<IpAddr> {
        if self.kind == HostKind::Ip { self.hostname.parse().ok() } else { None }
    }

    /// True for this computer: "localhost", or 127.0.0.0/8 and ::1.
    pub fn is_local(&self) -> bool {
        self.kind == HostKind::Local || self.ip().is_some_and(is_loopback)
    }
}

/// The origin of an address that the URL parser read. Only http and https.
pub fn origin_of_url(url: &Url) -> Result<NetOrigin> {
    let scheme = match url.scheme() {
        "http" => Scheme::Http,
        "https" => Scheme::Https,
        _ => return Err(EngineError::invalid("Moss sends web requests only to http and https addresses.")),
    };
    let host = url.host_str().unwrap_or("");
    let hostname = host.trim_start_matches('[').trim_end_matches(']').to_ascii_lowercase();
    if hostname.is_empty() {
        return Err(EngineError::invalid("The address has no host."));
    }
    let port = url
        .port_or_known_default()
        .unwrap_or(if scheme == Scheme::Https { 443 } else { 80 });
    let kind = if hostname.parse::<IpAddr>().is_ok() {
        HostKind::Ip
    } else if hostname == "localhost" || hostname.ends_with(".localhost") {
        HostKind::Local
    } else {
        HostKind::Name
    };
    Ok(NetOrigin { origin: url.origin().ascii_serialization(), scheme, hostname, port, kind })
}

/// Read the host of a consent: an origin such as "https://api.shop.dev" or
/// "http://localhost:3000", with no path, no query and no user name.
pub fn parse_origin(input: &str) -> Result<NetOrigin> {
    let url = Url::parse(input).map_err(|_| {
        EngineError::invalid(
            "Give the host as an origin, for example https://api.shop.dev or http://localhost:3000.",
        )
    })?;
    // The checks of the URL class of the web: an empty query or fragment is no query or fragment.
    let has_path = url.path() != "/" && !url.path().is_empty();
    if !url.username().is_empty()
        || url.password().is_some_and(|p| !p.is_empty())
        || url.query().is_some_and(|q| !q.is_empty())
        || url.fragment().is_some_and(|f| !f.is_empty())
        || has_path
    {
        return Err(EngineError::invalid(
            "Give only the scheme, the host and the port, for example https://api.shop.dev.",
        ));
    }
    origin_of_url(&url)
}

/// The host for people: "api.shop.dev" for https on its normal port, else the full origin.
pub fn host_label(o: &NetOrigin) -> String {
    if o.scheme == Scheme::Https && o.port == 443 { o.hostname.clone() } else { o.origin.clone() }
}

/// The four numbers of an IPv4 address, also in an IPv6 form such as "::ffff:127.0.0.1".
fn v4_of(ip: IpAddr) -> Option<[u8; 4]> {
    match ip {
        IpAddr::V4(a) => Some(a.octets()),
        IpAddr::V6(a) => a.to_ipv4_mapped().map(|v| v.octets()),
    }
}

fn v6_of(ip: IpAddr) -> Option<[u16; 8]> {
    match ip {
        IpAddr::V6(a) => Some(a.segments()),
        IpAddr::V4(_) => None,
    }
}

/// True for an address of this computer: 127.0.0.0/8 and ::1.
pub fn is_loopback(ip: IpAddr) -> bool {
    if let Some(v4) = v4_of(ip) {
        return v4[0] == 127;
    }
    v6_of(ip).is_some_and(|g| g[..7].iter().all(|x| *x == 0) && g[7] == 1)
}

/// True for "any address": 0.0.0.0/8 and ::. A connection there goes to this computer.
pub fn is_unspecified(ip: IpAddr) -> bool {
    if let Some(v4) = v4_of(ip) {
        return v4[0] == 0;
    }
    v6_of(ip).is_some_and(|g| g.iter().all(|x| *x == 0))
}

/// True for a link-local address: 169.254.0.0/16 and fe80::/10.
pub fn is_link_local(ip: IpAddr) -> bool {
    if let Some(v4) = v4_of(ip) {
        return v4[0] == 169 && v4[1] == 254;
    }
    v6_of(ip).is_some_and(|g| g[0] & 0xffc0 == 0xfe80)
}

/// The IPv4 address inside the NAT64 prefix 64:ff9b::/96, or None.
fn nat64_of(ip: IpAddr) -> Option<[u8; 4]> {
    let g = v6_of(ip)?;
    if g[0] != 0x64 || g[1] != 0xff9b || g[2..6].iter().any(|x| *x != 0) {
        return None;
    }
    Some([(g[6] >> 8) as u8, (g[6] & 255) as u8, (g[7] >> 8) as u8, (g[7] & 255) as u8])
}

/// The metadata service of a cloud that is not link-local (Alibaba).
const METADATA_V4: [u8; 4] = [100, 100, 100, 200];
/// The metadata service of AWS on IPv6.
const METADATA_V6: Ipv6Addr = Ipv6Addr::new(0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254);

/// True for an address that no web request may reach: link-local (the
/// metadata service of most clouds), the other metadata services, and these
/// addresses inside the NAT64 prefix.
pub fn is_closed_address(ip: IpAddr) -> bool {
    if is_link_local(ip) {
        return true;
    }
    if let Some(v4) = v4_of(ip).or_else(|| nat64_of(ip)) {
        return (v4[0] == 169 && v4[1] == 254) || v4 == METADATA_V4;
    }
    matches!(ip, IpAddr::V6(a) if a == METADATA_V6)
}

/// Why a request to this address and port must not go out, or None. `own`
/// are the ports of the servers of Enigma on this computer.
pub fn address_problem(ip: IpAddr, kind: HostKind, port: u16, own: &[u16]) -> Option<&'static str> {
    let local = is_loopback(ip) || is_unspecified(ip);
    if local && own.contains(&port) {
        return Some("Moss does not send web requests to its own servers.");
    }
    if is_closed_address(ip) {
        return Some("Moss sends no request to a link-local address or to the metadata service of a cloud.");
    }
    if is_unspecified(ip) {
        return Some("Give 127.0.0.1 or ::1 for this computer, not \"any address\".");
    }
    if kind == HostKind::Local && !is_loopback(ip) {
        return Some("This name must point to this computer, and it does not.");
    }
    if kind == HostKind::Name && (is_loopback(ip) || is_link_local(ip)) {
        return Some(
            "This host name points to this computer or to a link-local address. Moss sends no request there.",
        );
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(s: &str) -> IpAddr {
        s.parse().unwrap()
    }

    #[test]
    fn reads_an_origin_and_refuses_a_path_a_user_or_another_scheme() {
        let o = parse_origin("HTTPS://API.Shop.DEV:443/").unwrap();
        assert_eq!(o.origin, "https://api.shop.dev");
        assert_eq!((o.scheme, o.hostname.as_str(), o.port, o.kind), (Scheme::Https, "api.shop.dev", 443, HostKind::Name));
        assert_eq!(parse_origin("http://localhost:3000").unwrap().kind, HostKind::Local);
        assert_eq!(parse_origin("http://app.localhost:3000").unwrap().kind, HostKind::Local);
        let v6 = parse_origin("http://[::1]:8080").unwrap();
        assert_eq!((v6.hostname.as_str(), v6.kind, v6.origin.as_str()), ("::1", HostKind::Ip, "http://[::1]:8080"));
        assert_eq!(host_label(&parse_origin("https://api.shop.dev").unwrap()), "api.shop.dev");
        assert_eq!(host_label(&parse_origin("http://api.shop.dev").unwrap()), "http://api.shop.dev");
        assert_eq!(host_label(&parse_origin("https://api.shop.dev:8443").unwrap()), "https://api.shop.dev:8443");
        for bad in [
            "api.shop.dev",
            "ftp://api.shop.dev",
            "https://api.shop.dev/v1",
            "https://user:pw@api.shop.dev",
            "https://api.shop.dev/?q=1",
            "https://api.shop.dev/#x",
            "",
            "file:///etc/passwd",
        ] {
            let e = parse_origin(bad).unwrap_err();
            assert_eq!(e.code, "E_INVALID", "{bad}");
        }
        // An empty query is no query, as in the URL class of the web.
        assert!(parse_origin("https://api.shop.dev/?").is_ok());
        // Odd forms of an IPv4 address become the dotted form first.
        assert_eq!(parse_origin("http://0x7f.1").unwrap().hostname, "127.0.0.1");
        assert_eq!(parse_origin("http://2130706433").unwrap().hostname, "127.0.0.1");
    }

    #[test]
    fn classifies_addresses() {
        for a in ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "::ffff:7f00:1"] {
            assert!(is_loopback(ip(a)), "{a}");
        }
        assert!(!is_loopback(ip("10.0.0.1")));
        assert!(!is_loopback(ip("::2")));
        assert!(is_unspecified(ip("0.0.0.0")));
        assert!(is_unspecified(ip("::")));
        assert!(is_unspecified(ip("::ffff:0.0.0.0")));
        assert!(is_unspecified(ip("0.1.2.3")));
        assert!(is_link_local(ip("169.254.169.254")));
        assert!(is_link_local(ip("fe80::1")));
        assert!(is_link_local(ip("febf::1")));
        assert!(!is_link_local(ip("fec0::1")));
    }

    #[test]
    fn keeps_a_host_name_away_from_this_computer_and_from_link_local_addresses() {
        let own = [7337u16];
        // A name of the network: never this computer, "any address" or link-local.
        assert!(address_problem(ip("127.0.0.1"), HostKind::Name, 443, &own).is_some());
        assert!(address_problem(ip("::1"), HostKind::Name, 443, &own).is_some());
        assert!(address_problem(ip("0.0.0.0"), HostKind::Name, 443, &own).is_some());
        assert!(address_problem(ip("169.254.169.254"), HostKind::Name, 80, &own).is_some());
        assert!(address_problem(ip("10.0.0.5"), HostKind::Name, 443, &own).is_none());
        assert!(address_problem(ip("93.184.216.34"), HostKind::Name, 443, &own).is_none());
        // "localhost": only this computer.
        assert!(address_problem(ip("127.0.0.1"), HostKind::Local, 3000, &own).is_none());
        assert!(address_problem(ip("10.0.0.5"), HostKind::Local, 3000, &own).is_some());
        // An IP address: itself, but never a server of Enigma or "any address".
        assert!(address_problem(ip("127.0.0.1"), HostKind::Ip, 3000, &own).is_none());
        assert!(address_problem(ip("127.0.0.1"), HostKind::Ip, 7337, &own).is_some());
        assert!(address_problem(ip("::1"), HostKind::Ip, 7337, &own).is_some());
        assert!(address_problem(ip("0.0.0.0"), HostKind::Ip, 3000, &own).is_some());
        // Link-local addresses and the metadata services of the clouds: by no name and by no IP address.
        for a in [
            "169.254.169.254",
            "169.254.170.2",
            "fe80::1",
            "::ffff:a9fe:a9fe",
            "64:ff9b::a9fe:a9fe",
            "fd00:ec2::254",
            "100.100.100.200",
            "64:ff9b::6464:64c8",
            "::ffff:100.100.100.200",
        ] {
            assert!(is_closed_address(ip(a)), "{a}");
            for kind in [HostKind::Ip, HostKind::Name, HostKind::Local] {
                assert!(address_problem(ip(a), kind, 80, &own).is_some(), "{a} {kind:?}");
            }
        }
        assert!(!is_closed_address(ip("10.0.0.5")));
        assert!(!is_closed_address(ip("fd00:ec2::253")));
        assert!(!is_closed_address(ip("64:ff9b::a00:5")));
    }

    #[test]
    fn own_ports_are_closed_on_this_computer_only() {
        let own = [7340u16];
        // The same port on another computer is a different server.
        assert!(address_problem(ip("10.0.0.5"), HostKind::Ip, 7340, &own).is_none());
        // "any address" goes to this computer too.
        assert!(address_problem(ip("0.0.0.0"), HostKind::Ip, 7340, &own).is_some());
        assert!(address_problem(ip("::ffff:127.0.0.1"), HostKind::Ip, 7340, &own).is_some());
    }

    #[test]
    fn the_kind_of_a_host() {
        let o = |s: &str| origin_of_url(&Url::parse(s).unwrap()).unwrap();
        assert!(o("http://127.0.0.1:1").is_local());
        assert!(o("http://localhost").is_local());
        assert!(!o("http://10.0.0.1").is_local());
        assert!(!o("https://api.shop.dev").is_local());
        assert_eq!(o("http://example.com/x").port, 80);
        assert_eq!(o("https://example.com/x").port, 443);
        assert!(origin_of_url(&Url::parse("ftp://example.com").unwrap()).is_err());
    }
}
