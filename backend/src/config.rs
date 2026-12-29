//! Runtime configuration, read from the environment.
//!
//! | Variable               | Default                 | Notes                          |
//! |------------------------|-------------------------|--------------------------------|
//! | `DATABASE_URL`         | `sqlite://nook.db`      | Relative to the backend dir    |
//! | `JWT_SECRET`           | **(required)**          | ≥ 32 chars; startup fails without it unless `NOOK_DEV=1` (B1-01) |
//! | `NOOK_DEV`             | unset                   | `1` = dev-only escape: allows a missing/short `JWT_SECRET` |
//! | `NOOK_ALLOWED_ORIGINS` | prod + localhost (below) | Comma-separated CORS origins (B1-08); setting it REPLACES the default allowlist |
//! | `PORT`                 | `3001`                  | Listens on 127.0.0.1           |
//! | `TRUST_PROXY`          | *(unset = trust none)*  | Peers whose `CF-Connecting-IP` / `X-Forwarded-For` may be trusted for the client IP (Loop 29, E7 P2-1). See [`TrustProxy`]. |
//!
//! # `TRUST_PROXY` — required for the production tunnel
//!
//! Safe default: **unset trusts nobody** — forwarded-IP headers are
//! ignored and every rate-limit / auth-lockout bucket keys on the TCP
//! peer. That is correct for a directly exposed backend, but behind
//! the production topology (browser → Cloudflare edge → cloudflared
//! on loopback → frontend proxy :3000 → this backend :3001) it would
//! collapse every client into the single loopback bucket. Production
//! must therefore set, in the environment the watchdog launches the
//! backend with (`.live-env`):
//!
//! ```text
//! TRUST_PROXY=loopback
//! ```
//!
//! `loopback` trusts forwarded headers only when the TCP peer is a
//! loopback address (the local frontend proxy / cloudflared). A
//! comma-separated list of IPs / CIDRs (e.g.
//! `TRUST_PROXY=127.0.0.1,::1,10.0.0.0/8`) names trusted proxy peers
//! explicitly; `loopback` may be mixed into the list. Invalid values
//! fail startup — a typo must never silently widen or drop trust.
//!
//! Hard deploy invariant that comes with `TRUST_PROXY=loopback`:
//! ports 3000/3001 must never be reachable except through the
//! Cloudflare tunnel. Anyone who can reach the frontend proxy
//! directly can still forge `CF-Connecting-IP` (the proxy forwards
//! it; only the Cloudflare edge overwrites it), so the tunnel must
//! remain the sole ingress — no LAN exposure, no port-forward, no
//! second (non-Cloudflare) tunnel to :3000.

use std::env;
use std::net::IpAddr;
use std::time::Duration;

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

/// Default CORS allowlist (Loop 30 P2): the production origin plus
/// the local frontend. Production previously defaulted to
/// localhost only (`.live-env` sets no `NOOK_ALLOWED_ORIGINS`), so
/// any cross-origin call from the real site was refused; the site
/// itself is same-origin via the frontend proxy, which masked it.
/// `NOOK_ALLOWED_ORIGINS`, when set, replaces this list entirely.
/// Loop 49 (E7 P3): `http://127.0.0.1:3000` joins `localhost:3000`
/// — opening the dev frontend by its loopback IP is the same
/// machine, but a different Origin, so any direct-:3001 call from
/// it was silently CORS-blocked while the localhost spelling worked.
pub const DEFAULT_CORS_ORIGINS: &[&str] = &[
    "https://nook.npcautomators.com",
    "http://localhost:3000",
    "http://127.0.0.1:3000",
];

/// Preflight cache lifetime (`Access-Control-Max-Age`, Loop 30
/// P2): without it browsers re-preflight every non-simple request.
/// 1 h is inside every browser cap (Chrome 2 h, Firefox 24 h) and
/// short enough that an allowlist change takes effect same-day.
pub const CORS_MAX_AGE: Duration = Duration::from_secs(3600);

/// Response headers cross-origin JS may read (Loop 31 P2-2). None
/// of these are CORS-safelisted, so without
/// `Access-Control-Expose-Headers` an allowlisted cross-origin
/// caller could see a 429/200 but not the `RateLimit-*` /
/// `Retry-After` values it needs to back off, nor `ETag` /
/// `Content-Range` for conditional/range reads, nor `Allow` on a
/// 405 (Loop 33, E7 P3-1). Single source of truth: the
/// `CorsLayer` below and the 429/404/405 stamp in `main.rs`
/// (those responses are produced outside the CORS route layer)
/// both use this list, so the two can never drift.
pub const CORS_EXPOSE_HEADERS: &[&str] = &[
    "ratelimit-limit",
    "ratelimit-remaining",
    "ratelimit-reset",
    "retry-after",
    "etag",
    "content-range",
    "allow",
];

/// Which TCP peers may speak for the real client via
/// `CF-Connecting-IP` / `X-Forwarded-For` (Loop 29, E7 P2-1).
///
/// The old rule — trust forwarded headers from ANY loopback peer,
/// unconditionally — meant any non-Cloudflare route to the stack
/// (LAN, port-forward, another tunnel, a local process) could rotate
/// the header per request and mint a fresh rate-limit / auth-lockout
/// IP bucket on demand. Trust is now explicit opt-in via
/// `TRUST_PROXY` (see module docs): unset/empty/`off` trusts nobody.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TrustProxy {
    entries: Vec<TrustEntry>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum TrustEntry {
    /// Any loopback peer (127.0.0.0/8, ::1) — the cloudflared +
    /// frontend-proxy topology, where both hops are local.
    Loopback,
    /// A single proxy IP or CIDR range.
    Net(IpAddr, u8),
}

impl TrustProxy {
    /// Trust nobody (the safe default).
    pub fn none() -> Self {
        Self::default()
    }

    /// Trust loopback peers only (production tunnel topology).
    pub fn loopback() -> Self {
        Self {
            entries: vec![TrustEntry::Loopback],
        }
    }

    /// Parse a `TRUST_PROXY` value; `None` on any invalid entry
    /// (never silently widen or drop trust). Thin wrapper over
    /// [`parse_trust_proxy`] for callers that do not need the
    /// diagnostic message.
    pub fn parse(raw: &str) -> Option<Self> {
        parse_trust_proxy(Some(raw)).ok()
    }

    pub fn is_trusted(&self, peer: IpAddr) -> bool {
        // An IPv4-mapped IPv6 peer (`::ffff:127.0.0.1`, as dual-stack
        // sockets report loopback) is the IPv4 peer it maps: judge it
        // as such, or `TRUST_PROXY=loopback` silently trusts nobody
        // behind a dual-stack listener.
        let peer = match peer {
            IpAddr::V6(v6) => v6
                .to_ipv4_mapped()
                .map(IpAddr::V4)
                .unwrap_or(IpAddr::V6(v6)),
            v4 => v4,
        };
        self.entries.iter().any(|entry| match entry {
            TrustEntry::Loopback => peer.is_loopback(),
            TrustEntry::Net(net, prefix) => ip_in_net(peer, *net, *prefix),
        })
    }

    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// One-line description for the startup log (no secrets).
    pub fn describe(&self) -> String {
        if self.entries.is_empty() {
            return "none (forwarded-IP headers ignored)".to_string();
        }
        self.entries
            .iter()
            .map(|entry| match entry {
                TrustEntry::Loopback => "loopback".to_string(),
                TrustEntry::Net(ip, prefix) => format!("{ip}/{prefix}"),
            })
            .collect::<Vec<_>>()
            .join(",")
    }
}

fn ip_in_net(peer: IpAddr, net: IpAddr, prefix: u8) -> bool {
    match (peer, net) {
        (IpAddr::V4(peer), IpAddr::V4(net)) => {
            let mask = if prefix == 0 {
                0
            } else {
                u32::MAX << (32 - prefix)
            };
            u32::from(peer) & mask == u32::from(net) & mask
        }
        (IpAddr::V6(peer), IpAddr::V6(net)) => {
            let mask = if prefix == 0 {
                0
            } else {
                u128::MAX << (128 - prefix)
            };
            u128::from(peer) & mask == u128::from(net) & mask
        }
        _ => false,
    }
}

/// Parse `TRUST_PROXY`. Pure function so it is unit-testable;
/// [`Config::from_env`] exits the process on `Err` (a typo must
/// never silently widen trust to everyone or drop it to nobody).
///
/// - `None` / empty / `off` / `false` / `0` / `none` → trust nobody.
/// - `loopback` → loopback peers (the production tunnel topology).
/// - Comma-separated IPs / CIDRs → those proxy peers; `loopback`
///   may be mixed in. Anything else is an error.
pub fn parse_trust_proxy(raw: Option<&str>) -> Result<TrustProxy, String> {
    let tokens: Vec<&str> = raw
        .unwrap_or_default()
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect();
    if tokens.is_empty() {
        return Ok(TrustProxy::none());
    }
    let is_off = |t: &str| {
        matches!(
            t.to_ascii_lowercase().as_str(),
            "off" | "false" | "0" | "none" | "no"
        )
    };
    if tokens.iter().any(|t| is_off(t)) {
        if tokens.len() == 1 {
            return Ok(TrustProxy::none());
        }
        return Err(
            "TRUST_PROXY mixes an off value with trusted proxies; set either TRUST_PROXY=off \
             or a list such as TRUST_PROXY=loopback"
                .to_string(),
        );
    }
    let mut entries = Vec::new();
    for token in tokens {
        if token.eq_ignore_ascii_case("loopback") {
            entries.push(TrustEntry::Loopback);
            continue;
        }
        let (ip_part, prefix_part) = match token.split_once('/') {
            Some((ip, prefix)) => (ip, Some(prefix)),
            None => (token, None),
        };
        let ip: IpAddr = ip_part.parse().map_err(|_| {
            format!(
                "TRUST_PROXY entry '{token}' is not 'loopback', an IP, or a CIDR range \
                 (example: TRUST_PROXY=loopback)"
            )
        })?;
        let max_prefix = if ip.is_ipv4() { 32 } else { 128 };
        let prefix = match prefix_part {
            None => max_prefix,
            Some(p) => {
                let parsed: u8 = p.parse().map_err(|_| {
                    format!("TRUST_PROXY entry '{token}' has an invalid CIDR prefix")
                })?;
                if parsed > max_prefix {
                    return Err(format!(
                        "TRUST_PROXY entry '{token}' has a CIDR prefix larger than /{max_prefix}"
                    ));
                }
                parsed
            }
        };
        entries.push(TrustEntry::Net(ip, prefix));
    }
    Ok(TrustProxy { entries })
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
        // Loop 29 (E7 P2-1): forwarded-IP trust is explicit opt-in.
        // Invalid TRUST_PROXY fails startup like a missing JWT_SECRET.
        let trust_proxy = match parse_trust_proxy(env::var("TRUST_PROXY").ok().as_deref()) {
            Ok(trust) => trust,
            Err(msg) => {
                eprintln!("FATAL: {msg}");
                std::process::exit(1);
            }
        };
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
                // Loop 43 (E7 P3): checkout sends Idempotency-Key;
                // without it here a cross-origin client failed
                // preflight outright and could never check out.
                // (Same-origin FE proxy traffic never preflights,
                // which masked the omission.)
                axum::http::HeaderName::from_static("idempotency-key"),
            ]))
            // Loop 31 (P2-2): let allowlisted cross-origin JS read
            // RateLimit-*/Retry-After/ETag/Content-Range.
            .expose_headers(ExposeHeaders::list(
                CORS_EXPOSE_HEADERS
                    .iter()
                    .filter_map(|h| h.parse::<axum::http::HeaderName>().ok()),
            ))
            .max_age(CORS_MAX_AGE)
    }
}

/// Dev-mode escape hatch (B1-01): `NOOK_DEV=1` only. Never set in any
/// shared/staging/production environment.
pub fn dev_mode() -> bool {
    env::var("NOOK_DEV").map(|v| v == "1").unwrap_or(false)
}

/// Production-hardening P0-2 (2026-12-29): startup config self-check.
/// The admin Google login loop that day was a missing egress env that
/// nothing reported until a human hit it. This validates presence
/// (never values) of every env the live features depend on, so
/// `/health` can report `config: ok|degraded` + failed check NAMES
/// and startup logs one loud line per failure.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ConfigHealth {
    pub failed: Vec<&'static str>,
    pub admin_allowlist_count: usize,
}

impl ConfigHealth {
    pub fn ok(&self) -> bool {
        self.failed.is_empty()
    }
}

/// Env vars that must be present and non-empty for live features:
/// Google/Facebook OAuth, SMTP/OTP mail, admin allowlist.
const REQUIRED_ENV: &[&str] = &[
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "FACEBOOK_APP_ID",
    "FACEBOOK_APP_SECRET",
    "SMTP_HOST",
    "SMTP_PORT",
    "SMTP_USER",
    "SMTP_PASS",
    "SMTP_FROM",
    "ADMIN_GOOGLE_EMAIL",
];

/// Egress CA bundle path on hosts whose only internet path is the
/// egress proxy. When this file exists, the proxy env MUST be set or
/// every outbound call (OAuth token exchange, SMTP) silently fails.
pub const EGRESS_CA_PATH: &str = "/run/hatch/egress-tls/ca-bundle.pem";

pub fn config_health_from(
    get: impl Fn(&str) -> Option<String>,
    egress_ca_exists: bool,
    ssl_cert_readable: impl Fn(&str) -> bool,
) -> ConfigHealth {
    let non_empty = |k: &str| get(k).map(|v| !v.trim().is_empty()).unwrap_or(false);
    let mut failed: Vec<&'static str> = REQUIRED_ENV
        .iter()
        .copied()
        .filter(|k| !non_empty(k))
        .collect();
    // JWT: startup already hard-fails without it (unless NOOK_DEV),
    // but report it here too so /health tells the whole story.
    let jwt_ok = get("JWT_SECRET")
        .map(|v| v.chars().count() >= JWT_MIN_SECRET_LEN)
        .unwrap_or(false)
        || get("NOOK_DEV").map(|v| v == "1").unwrap_or(false);
    if !jwt_ok {
        failed.push("JWT_SECRET");
    }
    if egress_ca_exists {
        if !non_empty("https_proxy") && !non_empty("HTTPS_PROXY") {
            failed.push("https_proxy");
        }
        match get("SSL_CERT_FILE") {
            Some(p) if !p.trim().is_empty() && ssl_cert_readable(p.trim()) => {}
            _ => failed.push("SSL_CERT_FILE"),
        }
    } else if let Some(p) = get("SSL_CERT_FILE") {
        if !p.trim().is_empty() && !ssl_cert_readable(p.trim()) {
            failed.push("SSL_CERT_FILE");
        }
    }
    let admin_allowlist_count = get("ADMIN_GOOGLE_EMAIL")
        .map(|v| {
            v.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .count()
        })
        .unwrap_or(0);
    ConfigHealth {
        failed,
        admin_allowlist_count,
    }
}

pub fn config_health() -> ConfigHealth {
    config_health_from(
        |k| env::var(k).ok(),
        std::path::Path::new(EGRESS_CA_PATH).exists(),
        |p| std::fs::File::open(p).is_ok(),
    )
}

/// CORS origins from `NOOK_ALLOWED_ORIGINS` (comma-separated); default is
/// the local frontend only.
pub fn cors_origins_from_env() -> Vec<String> {
    parse_cors_origins(env::var("NOOK_ALLOWED_ORIGINS").ok().as_deref())
}

/// Split a comma-separated origin list; empty input → the default
/// allowlist ([`DEFAULT_CORS_ORIGINS`]: production + localhost).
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
        DEFAULT_CORS_ORIGINS.iter().map(|s| s.to_string()).collect()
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
    fn config_health_flags_missing_egress_and_oauth() {
        // 2026-12-29 regression: egress CA exists but proxy/CA env
        // missing + no Google creds → degraded with those names.
        let get = |k: &str| match k {
            "JWT_SECRET" => Some("a".repeat(32)),
            "ADMIN_GOOGLE_EMAIL" => Some("a@example.com, b@example.com".to_string()),
            _ => None,
        };
        let h = config_health_from(get, true, |_| false);
        assert!(!h.ok());
        for name in [
            "GOOGLE_CLIENT_ID",
            "https_proxy",
            "SSL_CERT_FILE",
            "SMTP_HOST",
        ] {
            assert!(h.failed.contains(&name), "missing {name}: {:?}", h.failed);
        }
        assert_eq!(h.admin_allowlist_count, 2);
        // Complete env on an egress host → ok.
        let full = |k: &str| match k {
            "JWT_SECRET" => Some("a".repeat(32)),
            "ADMIN_GOOGLE_EMAIL" => Some("a@example.com".to_string()),
            "https_proxy" => Some("http://proxy:3128".to_string()),
            "SSL_CERT_FILE" => Some("/ca.pem".to_string()),
            _ => Some("x".to_string()),
        };
        let h = config_health_from(full, true, |_| true);
        assert!(h.ok(), "failed: {:?}", h.failed);
        assert_eq!(h.admin_allowlist_count, 1);
    }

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
    fn trust_proxy_defaults_to_trusting_nobody() {
        // Loop 29 (E7 P2-1): unset/empty/off = safe default, even
        // loopback peers may not speak for a forwarded client IP.
        for raw in [
            None,
            Some(""),
            Some("  "),
            Some("off"),
            Some("false"),
            Some("0"),
            Some("none"),
        ] {
            let trust = parse_trust_proxy(raw).unwrap();
            assert!(trust.is_empty(), "raw={raw:?}");
            assert!(!trust.is_trusted("127.0.0.1".parse().unwrap()));
            assert!(!trust.is_trusted("::1".parse().unwrap()));
            assert!(!trust.is_trusted("203.0.113.7".parse().unwrap()));
        }
    }

    #[test]
    fn trust_proxy_loopback_and_cidr() {
        let trust = parse_trust_proxy(Some("loopback")).unwrap();
        assert!(trust.is_trusted("127.0.0.1".parse().unwrap()));
        assert!(trust.is_trusted("127.5.0.9".parse().unwrap()));
        assert!(trust.is_trusted("::1".parse().unwrap()));
        assert!(!trust.is_trusted("192.168.1.10".parse().unwrap()));
        assert!(!trust.is_trusted("203.0.113.7".parse().unwrap()));

        let trust = parse_trust_proxy(Some("10.0.0.0/8, 192.0.2.10, ::1")).unwrap();
        assert!(trust.is_trusted("10.9.8.7".parse().unwrap()));
        assert!(!trust.is_trusted("11.0.0.1".parse().unwrap()));
        assert!(trust.is_trusted("192.0.2.10".parse().unwrap()));
        assert!(!trust.is_trusted("192.0.2.11".parse().unwrap()));
        assert!(trust.is_trusted("::1".parse().unwrap()));
        // Loopback is not implicitly trusted by a CIDR list.
        assert!(!trust.is_trusted("127.0.0.1".parse().unwrap()));

        // Mixed list keeps both forms.
        let trust = parse_trust_proxy(Some("loopback,10.0.0.0/8")).unwrap();
        assert!(trust.is_trusted("127.0.0.1".parse().unwrap()));
        assert!(trust.is_trusted("10.1.2.3".parse().unwrap()));
    }

    #[test]
    fn trust_proxy_rejects_garbage() {
        for raw in [
            "banana",
            "*",
            "true",
            "127.0.0.1/33",
            "10.0.0.0/x",
            "off,loopback",
            "localhost",
        ] {
            assert!(parse_trust_proxy(Some(raw)).is_err(), "raw={raw}");
        }
    }

    #[test]
    fn cors_origins_default_and_parsing() {
        // Loop 30 (P2): default allowlist is production + localhost.
        // Loop 49: + the 127.0.0.1 spelling of the dev frontend.
        let defaults = vec![
            "https://nook.npcautomators.com".to_string(),
            "http://localhost:3000".to_string(),
            "http://127.0.0.1:3000".to_string(),
        ];
        assert_eq!(parse_cors_origins(None), defaults);
        assert_eq!(parse_cors_origins(Some("")), defaults);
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
        assert_eq!(parse_cors_origins(Some("*")), defaults);
        assert_eq!(
            parse_cors_origins(Some("https://a.example.com, *, https://b.example.com")),
            vec![
                "https://a.example.com".to_string(),
                "https://b.example.com".to_string()
            ]
        );
        assert_eq!(parse_cors_origins(Some("https://*.example.com")), defaults);
    }
    #[tokio::test]
    async fn cors_preflight_allowlist_and_max_age() {
        // Loop 30 (P2): prod + localhost origins get a preflight
        // answer with Access-Control-Max-Age; other origins get no
        // Access-Control-Allow-Origin at all.
        use axum::body::Body;
        use axum::http::{Request, StatusCode};
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        let config = Config {
            database_url: "sqlite://unused.db".to_string(),
            jwt_secret: "x".repeat(32),
            port: 3001,
            cors_origins: parse_cors_origins(None),
            trust_proxy: TrustProxy::none(),
        };
        let app = Router::new()
            .route("/t", get(|| async { "ok" }))
            .route_layer(config.cors_layer());
        let preflight = |origin: &str| {
            Request::builder()
                .method("OPTIONS")
                .uri("/t")
                .header(header::ORIGIN, origin)
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, "GET")
                .body(Body::empty())
                .unwrap()
        };
        for origin in [
            "https://nook.npcautomators.com",
            "http://localhost:3000",
            "http://127.0.0.1:3000",
        ] {
            let res = app.clone().oneshot(preflight(origin)).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{origin}");
            assert_eq!(
                res.headers()
                    .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                    .unwrap()
                    .to_str()
                    .unwrap(),
                origin
            );
            assert_eq!(
                res.headers()
                    .get(header::ACCESS_CONTROL_MAX_AGE)
                    .unwrap()
                    .to_str()
                    .unwrap(),
                "3600"
            );
            // Loop 43: checkout's Idempotency-Key must survive
            // preflight for cross-origin clients.
            let allow_headers = res
                .headers()
                .get(header::ACCESS_CONTROL_ALLOW_HEADERS)
                .expect("allow-headers on preflight")
                .to_str()
                .unwrap()
                .to_ascii_lowercase();
            assert!(
                allow_headers.contains("idempotency-key"),
                "allow-headers missing idempotency-key: {allow_headers}"
            );
        }
        let res = app
            .clone()
            .oneshot(preflight("https://evil.example.com"))
            .await
            .unwrap();
        assert!(
            !res.headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            "non-allowlisted origin must get no ACAO"
        );
        // Loop 31 (P2-2): an actual (non-preflight) response for an
        // allowlisted origin exposes RateLimit-*/Retry-After/ETag/
        // Content-Range to cross-origin JS; a bogus origin gets no
        // ACAO (and therefore cannot read the exposed headers).
        let actual = |origin: &str| {
            Request::builder()
                .method("GET")
                .uri("/t")
                .header(header::ORIGIN, origin)
                .body(Body::empty())
                .unwrap()
        };
        let res = app
            .clone()
            .oneshot(actual("https://nook.npcautomators.com"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let expose = res
            .headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .expect("expose-headers on actual response")
            .to_str()
            .unwrap()
            .to_ascii_lowercase();
        for name in CORS_EXPOSE_HEADERS {
            assert!(expose.contains(name), "expose missing {name}: {expose}");
        }
        let res = app
            .oneshot(actual("https://evil.example.com"))
            .await
            .unwrap();
        assert!(
            !res.headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            "bogus origin must get no ACAO on actual response"
        );
    }
}
