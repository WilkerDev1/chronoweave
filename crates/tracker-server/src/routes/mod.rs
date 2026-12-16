//! HTTP handlers. All JSON is `snake_case`; errors use the envelope in
//! [`crate::error`].

pub mod account;
pub mod admin;
pub mod auth;
pub mod catalog;
pub mod entries;
pub mod google;
pub mod insights;
pub mod pomodoro;
pub mod supabase;

use std::net::{IpAddr, SocketAddr};

use axum::extract::{ConnectInfo, FromRequestParts};
use axum::http::HeaderMap;
use axum::http::request::Parts;

use crate::AppState;

/// Client IP used for rate limiting.
///
/// The peer address comes from connect-info (absent in unit tests). When the
/// peer is a loopback reverse proxy (Caddy on the same host) — or
/// `CHRONOWEAVE_TRUST_PROXY=true` — the rightmost `X-Forwarded-For` address
/// that is not loopback is used instead: proxies append the address they
/// saw, so spoofed entries a client adds on the left are ignored.
#[derive(Debug, Clone, Copy)]
pub struct ClientIp(pub Option<IpAddr>);

impl ClientIp {
    /// Stable string for rate-limit keys.
    pub fn key(&self) -> String {
        self.0.map_or_else(|| "unknown".into(), |i| i.to_string())
    }
}

/// Resolves the client address from the peer and the forwarding headers.
pub fn resolve_client_ip(
    peer: Option<IpAddr>,
    headers: &HeaderMap,
    trust_proxy: bool,
) -> Option<IpAddr> {
    let from_proxy = trust_proxy || peer.is_some_and(|p| p.is_loopback());
    if !from_proxy {
        return peer;
    }
    let forwarded = headers
        .get_all("x-forwarded-for")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|s| s.trim().parse::<IpAddr>().ok())
        .collect::<Vec<_>>();
    forwarded
        .into_iter()
        .rev()
        .find(|ip| !ip.is_loopback())
        .or(peer)
}

impl FromRequestParts<AppState> for ClientIp {
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let peer = parts
            .extensions
            .get::<ConnectInfo<SocketAddr>>()
            .map(|c| c.0.ip());
        Ok(ClientIp(resolve_client_ip(
            peer,
            &parts.headers,
            state.config.trust_proxy,
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::HeaderValue;

    fn h(xff: &str) -> HeaderMap {
        let mut m = HeaderMap::new();
        m.insert("x-forwarded-for", HeaderValue::from_str(xff).unwrap());
        m
    }

    #[test]
    fn forwarded_for_only_from_a_local_proxy() {
        let lo: IpAddr = "127.0.0.1".parse().unwrap();
        let remote: IpAddr = "203.0.113.9".parse().unwrap();
        let spoof = h("1.2.3.4, 198.51.100.7");
        // Behind Caddy on loopback: the rightmost (proxy-appended) address.
        assert_eq!(
            resolve_client_ip(Some(lo), &spoof, false),
            Some("198.51.100.7".parse().unwrap())
        );
        // A direct client cannot spoof its address.
        assert_eq!(resolve_client_ip(Some(remote), &spoof, false), Some(remote));
        // Explicit trust.
        assert_eq!(
            resolve_client_ip(Some(remote), &spoof, true),
            Some("198.51.100.7".parse().unwrap())
        );
        // Loopback proxy without header, or with garbage.
        assert_eq!(
            resolve_client_ip(Some(lo), &HeaderMap::new(), false),
            Some(lo)
        );
        assert_eq!(resolve_client_ip(Some(lo), &h("nonsense"), false), Some(lo));
        assert_eq!(resolve_client_ip(None, &spoof, false), None);
    }
}
