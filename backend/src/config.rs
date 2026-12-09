//! Runtime configuration, read from the environment.
//!
//! | Variable               | Default                 | Notes                          |
//! |------------------------|-------------------------|--------------------------------|
//! | `DATABASE_URL`         | `sqlite://nook.db`      | Relative to the backend dir    |
//! | `JWT_SECRET`           | **(required)**          | ≥ 32 chars; startup fails without it unless `NOOK_DEV=1` (B1-01) |
//! | `NOOK_DEV`             | unset                   | `1` = dev-only escape: allows a missing/short `JWT_SECRET` |
//! | `NOOK_ALLOWED_ORIGINS` | `http://localhost:3000` | Comma-separated CORS origins (B1-08) |
//! | `TRUST_PROXY`         | unset                   | Trusted proxy peers (`loopback`, IP addresses, or CIDRs) |
//! | `PORT`                 | `3001`                  | Listens on 127.0.0.1           |

use std::env;
use std::net::IpAddr;

use axum::http::{header, HeaderValue, Method};
use tower_http::cors::{AllowHeaders, AllowMethods, AllowOrigin, CorsLayer, ExposeHeaders};

/// JWT lifetime for freshly issued tokens: 30 days.
pub const JWT_TTL_SECS: i64 = 30 * 24 * 60 * 60;

/// Absolute session cap (B1-04): a refresh is rejected once the token's
/// `iat` — the session's original login time, preserved across refreshes —
/// is older than this. Also 30 days.
pub const JWT_MAX_SESSION_SECS: i64 = 30 * 24 * 60 * 60;

/// Minimum JWT secret length, in characters (B1-01).
pub const JWT_MIN_SECRET_LEN: usize = 32;

/// Default CORS origin (local frontend).
pub const DEFAULT_CORS_ORIGIN: &str = "http://localhost:3000";

pub const CORS_EXPOSE_HEADERS: &[&str] = &[
    "allow",
    "etag",
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "retry-after",
    "server-timing",
];

#[derive(Debug, Clone, Default)]
pub struct TrustProxy {
    loopback: bool,
    networks: Vec<TrustedNetwork>,
}

#[derive(Debug, Clone)]
struct TrustedNetwork {
    address: IpAddr,
    prefix: u32,
}

impl TrustProxy {
    pub fn none() -> Self {
        Self::default()
    }

    pub fn loopback() -> Self {
        Self {
            loopback: true,
            ..Self::default()
        }
    }

    fn parse(raw: &str) -> Option<Self> {
        let raw = raw.trim().to_ascii_lowercase();
        let off = ["off", "false", "0", "none", "no"];
        if raw.is_empty() || off.contains(&raw.as_str()) {
            return Some(Self::none());
        }

        let mut trust = Self::none();
        for value in raw.split(',').map(str::trim).filter(|value| !value.is_empty()) {
            if ["loopback", "1", "true", "yes", "on"].contains(&value) {
                trust.loopback = true;
            } else {
                trust.networks.push(TrustedNetwork::parse(value)?);
            }
        }
        Some(trust)
    }

    pub fn is_trusted(&self, address: IpAddr) -> bool {
        let address = address.to_canonical();
        (self.loopback && address.is_loopback())
            || self
                .networks
                .iter()
                .any(|network| network.contains(address))
    }

    pub fn describe(&self) -> String {
        let mut values = Vec::new();
        if self.loopback {
            values.push("loopback".to_owned());
        }
        values.extend(
            self.networks
                .iter()
                .map(|network| format!("{}/{}", network.address, network.prefix)),
        );
        if values.is_empty() {
            return "none".to_owned();
        }
        values.join(",")
    }
}

impl TrustedNetwork {
    fn parse(value: &str) -> Option<Self> {
        let (host, prefix) = value
            .split_once('/')
            .map_or((value, None), |(host, prefix)| (host, Some(prefix)));
        let address = host.parse::<IpAddr>().ok()?.to_canonical();
        let bits = if address.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix {
            Some(prefix) if prefix.bytes().all(|c| c.is_ascii_digit()) => prefix.parse().ok()?,
            Some(_) => return None,
            None => bits,
        };
        (prefix <= bits).then_some(Self { address, prefix })
    }

    fn contains(&self, peer: IpAddr) -> bool {
        match (self.address, peer) {
            (IpAddr::V4(network), IpAddr::V4(peer)) => {
                self.prefix == 0
                    || (u32::from(network) >> (32 - self.prefix))
                        == (u32::from(peer) >> (32 - self.prefix))
            }
            (IpAddr::V6(network), IpAddr::V6(peer)) => {
                self.prefix == 0
                    || (u128::from(network) >> (128 - self.prefix))
                        == (u128::from(peer) >> (128 - self.prefix))
            }
            _ => false,
        }
    }
}

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub jwt_secret: String,
    pub port: u16,
    pub cors_origins: Vec<String>,
    pub trust_proxy: TrustProxy,
}

impl Config {
    pub fn from_env() -> Self {
        let database_url =
            env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://nook.db".to_string());
        // B1-01: no default secret. Startup fails (non-zero exit) when the
        // secret is unset or too short, unless NOOK_DEV=1 (dev-only escape).
        let jwt_secret =
            match validate_jwt_secret(env::var("JWT_SECRET").ok().as_deref(), dev_mode()) {
                Ok(secret) => secret,
                Err(msg) => {
                    eprintln!("FATAL: {msg}");
                    std::process::exit(1);
                }
            };
        // Loud, unmissable warning when the dev escape is active: the
        // server is signing tokens with a publicly-known secret and
        // must never be exposed beyond localhost (2026-11-29 audit).
        if dev_mode() {
            eprintln!(
                "WARNING: NOOK_DEV=1 is set — JWTs are signed with a weak/known dev secret. \
                 NEVER expose this process to a network or set NOOK_DEV=1 outside local dev."
            );
        }
        let port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3001);
        let cors_origins = cors_origins_from_env();
        let trust_proxy = TrustProxy::parse(&env::var("TRUST_PROXY").unwrap_or_default())
            .unwrap_or_else(|| {
                tracing::warn!(
                    "invalid TRUST_PROXY value; forwarded client IP headers are ignored"
                );
                TrustProxy::none()
            });
        Self {
            database_url,
            jwt_secret,
            port,
            cors_origins,
            trust_proxy,
        }
    }

    /// Restrictive CORS layer (B1-08): only the configured origins, only
    /// the methods/headers the API uses. Credentials stay disabled (the
    /// API uses `Authorization: Bearer` headers, not cookies).
    ///
    /// Wiring note: `main.rs` must call this instead of building an
    /// `allow_origin(Any)` layer (one-line change, outside this worker's
    /// files — see `scan2/workers/FX-B1-auth.md`).
    pub fn cors_layer(&self) -> CorsLayer {
        let origins: Vec<HeaderValue> = self
            .cors_origins
            .iter()
            .filter_map(|o| o.parse().ok())
            .collect();
        CorsLayer::new()
            .allow_origin(AllowOrigin::list(origins))
            .allow_methods(AllowMethods::list([
                Method::GET,
                Method::HEAD,
                Method::POST,
                Method::PUT,
                Method::PATCH,
                Method::DELETE,
            ]))
            .allow_headers(AllowHeaders::list([
                header::AUTHORIZATION,
                header::CONTENT_TYPE,
                header::ACCEPT,
                header::ACCEPT_LANGUAGE,
                header::IF_NONE_MATCH,
                header::IF_RANGE,
                header::RANGE,
                header::HeaderName::from_static("idempotency-key"),
            ]))
            .max_age(std::time::Duration::from_secs(3600))
            .expose_headers(ExposeHeaders::list(
                CORS_EXPOSE_HEADERS
                    .iter()
                    .copied()
                    .map(header::HeaderName::from_static),
            ))
    }
}

/// Dev-mode escape hatch (B1-01): `NOOK_DEV=1` only. Never set in any
/// shared/staging/production environment.
pub fn dev_mode() -> bool {
    env::var("NOOK_DEV").map(|v| v == "1").unwrap_or(false)
}

/// CORS origins from `NOOK_ALLOWED_ORIGINS` (comma-separated); default is
/// the local frontend only.
pub fn cors_origins_from_env() -> Vec<String> {
    parse_cors_origins(env::var("NOOK_ALLOWED_ORIGINS").ok().as_deref())
}

/// Split a comma-separated origin list; empty input → default origin only.
/// Wildcard entries (`*`, `*.example.com`) are DROPPED (2026-11-29 audit):
/// `AllowOrigin::list(["*"])` would let any website call the API from a
/// victim's browser; origins must be named explicitly.
pub fn parse_cors_origins(raw: Option<&str>) -> Vec<String> {
    let origins: Vec<String> = raw
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter(|s| !s.contains('*'))
        .map(str::to_string)
        .collect();
    if origins.is_empty() {
        vec![DEFAULT_CORS_ORIGIN.to_string()]
    } else {
        origins
    }
}

/// Validate a JWT secret candidate (B1-01). Pure function so it is
/// unit-testable; [`Config::from_env`] exits the process on `Err`.
///
/// - `Some(secret)` with ≥ 32 chars → accepted as-is.
/// - `Some(short)` → accepted only in dev mode (with a warning).
/// - `None` → accepted only in dev mode, falling back to the dev default
///   (with a warning); otherwise startup must fail.
pub fn validate_jwt_secret(secret: Option<&str>, dev: bool) -> Result<String, String> {
    match secret {
        Some(s) if s.chars().count() >= JWT_MIN_SECRET_LEN => Ok(s.to_string()),
        Some(s) => {
            if dev {
                tracing::warn!(
                    "JWT_SECRET is only {} chars (min {JWT_MIN_SECRET_LEN}) — \
                     accepted only because NOOK_DEV=1. Never use a short secret outside local dev.",
                    s.chars().count()
                );
                Ok(s.to_string())
            } else {
                Err(format!(
                    "JWT_SECRET is set but shorter than {JWT_MIN_SECRET_LEN} characters. \
                     Set a long random value (at least {JWT_MIN_SECRET_LEN} characters) \
                     or run with NOOK_DEV=1 for local dev only."
                ))
            }
        }
        None => {
            if dev {
                tracing::warn!(
                    "JWT_SECRET not set — using insecure dev default. \
                     Accepted only because NOOK_DEV=1. Set JWT_SECRET before deploying."
                );
                Ok("dev-secret-change-me".to_string())
            } else {
                Err(format!(
                    "JWT_SECRET is not set. Refusing to start: the server must never sign \
                     tokens with a default secret. Set JWT_SECRET to a long random value \
                     (at least {JWT_MIN_SECRET_LEN} characters) or run with NOOK_DEV=1 \
                     for local dev only."
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trusted_proxy_matches_only_configured_peers() {
        let loopback = "::ffff:127.0.0.1".parse().unwrap();
        let named_peer = "192.0.2.24".parse().unwrap();
        let other_peer = "192.0.2.40".parse().unwrap();
        let ipv6_peer = "2001:db8:1::2".parse().unwrap();
        let trust = TrustProxy::parse("loopback, 192.0.2.16/28, 2001:db8:1::/64").unwrap();

        assert!(trust.is_trusted(loopback));
        assert!(trust.is_trusted(named_peer));
        assert!(trust.is_trusted(ipv6_peer));
        assert!(!trust.is_trusted(other_peer));
        assert!(!TrustProxy::parse("off").unwrap().is_trusted(loopback));
        assert!(TrustProxy::parse("loopback, invalid").is_none());
        assert!(TrustProxy::parse("192.0.2.24/33").is_none());
    }

    #[test]
    fn jwt_secret_validation() {
        // Long secret accepted in both modes.
        let long = "a".repeat(32);
        assert_eq!(validate_jwt_secret(Some(&long), false).unwrap(), long);
        assert!(validate_jwt_secret(Some(&"b".repeat(64)), true).is_ok());
        // 31 chars is too short.
        assert!(validate_jwt_secret(Some(&"c".repeat(31)), false).is_err());
        // Multibyte chars count as chars, not bytes.
        assert!(validate_jwt_secret(Some(&"é".repeat(32)), false).is_ok());
        assert!(validate_jwt_secret(Some(&"é".repeat(31)), false).is_err());
        // Missing secret: fails unless dev mode.
        assert!(validate_jwt_secret(None, false).is_err());
        assert_eq!(
            validate_jwt_secret(None, true).unwrap(),
            "dev-secret-change-me"
        );
        // Short secret: fails unless dev mode.
        assert!(validate_jwt_secret(Some("short"), false).is_err());
        assert_eq!(validate_jwt_secret(Some("short"), true).unwrap(), "short");
    }

    #[test]
    fn cors_origins_default_and_parsing() {
        assert_eq!(
            parse_cors_origins(None),
            vec!["http://localhost:3000".to_string()]
        );
        assert_eq!(
            parse_cors_origins(Some("")),
            vec!["http://localhost:3000".to_string()]
        );
        assert_eq!(
            parse_cors_origins(Some("https://nook.example.com, http://localhost:3000 ")),
            vec![
                "https://nook.example.com".to_string(),
                "http://localhost:3000".to_string(),
            ]
        );
        // Empty entries are dropped, never become an origin.
        assert_eq!(
            parse_cors_origins(Some("https://a.example.com,, ")),
            vec!["https://a.example.com".to_string()]
        );
        // Wildcards are dropped, never become an origin (2026-11-29 audit).
        assert_eq!(
            parse_cors_origins(Some("*")),
            vec!["http://localhost:3000".to_string()]
        );
        assert_eq!(
            parse_cors_origins(Some("https://a.example.com, *, https://b.example.com")),
            vec![
                "https://a.example.com".to_string(),
                "https://b.example.com".to_string()
            ]
        );
        assert_eq!(
            parse_cors_origins(Some("https://*.example.com")),
            vec!["http://localhost:3000".to_string()]
        );
    }
}
