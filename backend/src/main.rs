//! Nook Market backend — Axum 0.7 + SQLx (SQLite).
//!
//! Listens on 127.0.0.1:3001. The frontend (port 3000) is a separate static
//! server and is never touched by this service.
//!
//! All API routers mount under `/api/v1/...` in [`build_router`].
//!
//! # Response envelope contract (Council Loop 9, E3-P3-1)
//!
//! * Paginated lists (`Json<Paginated<T>>`) are UNWRAPPED:
//!   `{"items": [...], "total": N, "page": P, "per_page": PP,
//!   "total_pages": TP}` — no `"data"` key.
//! * Single resources / actions (`Json<ApiResponse<T>>`) are wrapped:
//!   `{"data": ...}` (batch arrays included, e.g. `/orders/details`).
//! * Errors: `{"error": {"code": ..., "message": ...}}`, including the
//!   unmatched-route 404 and normalised rejections below.
//! * Sole exception in this file: `GET /health` → `{"status": "ok"}`
//!   (a liveness probe, not an API resource).
//!
//! The frontend `api()` helper unwraps `data` when present and passes
//! paginated objects through, so both shapes reach UI callers as the
//! payload itself. Raw consumers must branch on the shape above;
//! reading `body.data.items` on a paginated list yields `undefined`
//! (the Loop 8 orders-`[]` false alarm). Any unification must wrap
//! every `Paginated` return site API-wide in one change — see the
//! fuller contract in `routes::orders` module docs.

use axum::extract::ConnectInfo;
use axum::http::header::{self, HeaderValue};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use nook_backend::config::Config;
use nook_backend::db;
use nook_backend::error::ApiError;
use nook_backend::state::AppState;
use serde_json::json;
use std::net::{IpAddr, SocketAddr};

/// Security headers on every API response (2026-11-29 audit). The API
/// serves JSON + uploaded images only — no HTML pages, no cookies — so
/// these break nothing: no MIME sniffing, no framing, no referrer leak.
/// `Content-Security-Policy: default-src 'none'; sandbox` is safe here
/// because JSON is not rendered as a document; uploaded images carry
/// their own stricter headers in `uploads::serve_upload`.
async fn security_headers(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, "nosniff".parse().unwrap());
    h.insert(header::X_FRAME_OPTIONS, "DENY".parse().unwrap());
    h.insert(
        header::REFERRER_POLICY,
        "strict-origin-when-cross-origin".parse().unwrap(),
    );
    h.insert(
        header::CONTENT_SECURITY_POLICY,
        "default-src 'none'; sandbox".parse().unwrap(),
    );
    res
}

async fn health() -> Json<serde_json::Value> {
    Json(json!({ "status": "ok" }))
}

/// Real client IP from proxy headers (account-fix 2026-12-09).
///
/// Topology: browser → Cloudflare edge → cloudflared (loopback) →
/// `server.mjs` :3000 → this backend :3001. The old code took the
/// FIRST `X-Forwarded-For` entry, which is client-supplied and
/// spoofable (Cloudflare appends the real client to any incoming
/// chain), so anyone could pick their own rate-limit bucket.
///
/// Now, in order:
/// 1. `CF-Connecting-IP` — set/overwritten by Cloudflare itself, so
///    a client cannot forge it through the edge. Preferred.
/// 2. `X-Forwarded-For`, walked from the RIGHT (last trusted hop):
///    trailing loopback hops are our own proxies (cloudflared /
///    `server.mjs` appends its TCP peer); the first non-loopback
///    entry from the right is the client as the outermost trusted
///    proxy saw it. Spoofed entries a client prepends sit left of
///    that and are ignored. An all-loopback chain yields `None`
///    (keep the peer).
fn forwarded_client_ip(headers: &HeaderMap) -> Option<IpAddr> {
    if let Some(cf) = headers.get("cf-connecting-ip").and_then(|v| v.to_str().ok()) {
        if let Ok(ip) = cf.trim().parse::<IpAddr>() {
            return Some(ip);
        }
    }
    let xff = headers.get("x-forwarded-for")?.to_str().ok()?;
    xff.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(|s| s.parse::<IpAddr>().ok())
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
        .find(|ip| !ip.is_loopback() && !ip.is_unspecified())
}

/// FX4 (full scan 2026-12-06, P0-2): every per-IP rate limit was
/// effectively global because all live traffic arrives via the
/// frontend proxy on 127.0.0.1, and the backend keyed limits on the
/// TCP peer. This middleware rewrites the `ConnectInfo` peer to the
/// real client IP (see [`forwarded_client_ip`]: `CF-Connecting-IP`
/// first, else the last trusted `X-Forwarded-For` hop) — but ONLY
/// when the TCP peer is loopback (i.e. the trusted local frontend
/// proxy). A non-loopback peer's proxy headers are ignored outright,
/// so a direct caller can never spoof another user's IP bucket.
/// When there is no usable header, the peer IP is kept as-is.
async fn trusted_proxy_ip(mut req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    if let Some(peer) = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0)
    {
        if peer.ip().is_loopback() {
            if let Some(real_ip) = forwarded_client_ip(req.headers()) {
                req.extensions_mut()
                    .insert(ConnectInfo(SocketAddr::new(real_ip, peer.port())));
            }
        }
    }
    next.run(req).await
}

/// Account-fix 2026-12-09: minimal request log to stdout (the
/// watchdog redirects it to /tmp/nook-backend.log) — method, path,
/// status, wall ms, resolved client IP. No query string (draft /
/// reset tokens ride there), no bodies, no headers, no secrets.
/// `/health` is skipped: the watchdog polls it every 2 minutes and
/// it would drown real traffic. Layered INSIDE `trusted_proxy_ip`
/// so the IP logged is the resolved client, and OUTSIDE the rate
/// limiters/handlers so 429s and errors are logged too.
async fn request_log(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip().to_string())
        .unwrap_or_else(|| "-".to_string());
    let start = std::time::Instant::now();
    let res = next.run(req).await;
    if path != "/health" {
        println!(
            "req method={method} path={path} status={} ms={} ip={ip}",
            res.status().as_u16(),
            start.elapsed().as_millis()
        );
    }
    res
}

/// Council Loop 4 (S-BE-1, E6/E8): store first content swings
/// 1.9–8.6s while backend timings measure 3–280ms, so the council
/// needs to separate backend time from browser/render time on every
/// load. This outermost middleware stamps `Server-Timing: app;dur=<ms>`
/// (whole backend stack: routing + rate limit + handler + JSON) on
/// every response, including 429s — read it in the browser's network
/// panel or `curl -D -`. It measures wall time only; no query
/// breakdown is emitted.
async fn server_timing(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    let start = std::time::Instant::now();
    let mut res = next.run(req).await;
    let ms = start.elapsed().as_millis();
    if let Ok(value) = format!("app;dur={ms}").parse() {
        res.headers_mut().insert("server-timing", value);
    }
    res
}

/// Unmatched routes: the standard `{"error": {...}}` envelope
/// (FX4, W23-H1). Without this, axum's default unmatched-route 404
/// has an empty body and no content-type, so the envelope middleware
/// passes it through untouched and API clients get nothing to parse.
async fn fallback_404() -> (StatusCode, Json<serde_json::Value>) {
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": { "code": "not_found", "message": "route not found" } })),
    )
}

/// Turn an axum/serde rejection sentence into a message a human can
/// act on (FX4, W23-H3). The raw texts name Rust/serde concepts
/// ("Failed to deserialize the JSON body into the target type:
/// missing field `country` at line 1 column 2") and leak internal
/// field names; the mapped versions keep the useful bit (which field,
/// what kind of failure) and drop the jargon. Unrecognised texts fall
/// back to a short generic message for the status — the raw text is
/// never passed through for 400/415/422.
fn friendly_rejection_message(status: StatusCode, raw: &str) -> String {
    fn backticked_after<'a>(text: &'a str, marker: &str) -> Option<&'a str> {
        let start = text.find(marker)? + marker.len();
        let rest = text[start..].trim_start();
        let rest = rest.strip_prefix('`')?;
        Some(rest.split('`').next().unwrap_or(rest))
    }
    if status == StatusCode::NOT_FOUND {
        // Plain-text 404s come from our own handlers (e.g. uploads
        // "not found") — short, safe, and asserted by tests.
        return if raw.is_empty() {
            "not found".to_string()
        } else {
            raw.to_string()
        };
    }
    if let Some(field) = backticked_after(raw, "missing field") {
        return format!("missing required field: {field}");
    }
    if let Some(field) = backticked_after(raw, "unknown field") {
        return format!("unknown field: {field}");
    }
    if raw.contains("Failed to parse the request body as JSON")
        || raw.contains("expected value")
        || raw.contains("expected ident")
    {
        return "request body is not valid JSON".to_string();
    }
    if raw.contains("Failed to deserialize the JSON body") {
        return "request body is not valid".to_string();
    }
    if raw.contains("Failed to deserialize the query string")
        || raw.contains("Failed to deserialize query string")
    {
        return "invalid query parameter".to_string();
    }
    if raw.contains("Expected request with") && raw.contains("Content-Type") {
        return "request must use Content-Type: application/json".to_string();
    }
    match status.as_u16() {
        400 => "invalid request".to_string(),
        415 => "unsupported media type".to_string(),
        422 => "request body is not valid".to_string(),
        _ => "invalid request".to_string(),
    }
}

/// Axum's default 405 (path matches, method doesn't) is an empty body
/// with no content-type — the same hole the enveloped 404 fixed (FX4,
/// W23-H1), and it fires on EVERY route, not just `/stores` (Council
/// Loop 5, S-BE-1, E8-P3-3). Rewrite it into the standard
/// `{"error": {"code": "method_not_allowed", "message": ...}}` envelope,
/// preserving the `Allow` header so clients still learn which methods
/// the route accepts. A body that already carries the envelope passes
/// through untouched (defensive: a future handler could 405 in JSON).
async fn method_not_allowed_response(res: Response) -> Response {
    let allow = res.headers().get(header::ALLOW).cloned();
    let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .unwrap_or_default();
    let already_enveloped = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v.get("error").and_then(|e| e.get("code")).map(|_| ()))
        .is_some();
    let mut out = if already_enveloped {
        let mut rebuilt = Response::new(axum::body::Body::from(bytes));
        *rebuilt.status_mut() = StatusCode::METHOD_NOT_ALLOWED;
        rebuilt.headers_mut().insert(
            header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
        rebuilt
    } else {
        ApiError::MethodNotAllowed("this method is not supported on this route".into())
            .into_response()
    };
    if let Some(allow) = allow {
        out.headers_mut().insert(header::ALLOW, allow);
    }
    out
}

/// Map plain-text client-error responses into the standard
/// `{"error": {"code", "message"}}` envelope. Handlers already return
/// that envelope via `ApiError`; only axum extractor rejections reach
/// here as `text/plain`. The status is preserved (400 syntax / 415
/// content-type / 422 data errors); the body shape is normalised AND
/// the message is mapped to friendly wording by
/// [`friendly_rejection_message`] (FX4, W23-H3) — a missing required
/// JSON field used to leak through as "Failed to deserialize the JSON
/// body into the target type: missing field `country` …".
/// Non-plain-text responses (JSON errors, images, empty 404s) pass
/// through untouched.
/// FIX-B1: a plain-text 404 (e.g. `GET /uploads/<missing>`) maps to
/// code "not_found", not the old catch-all "bad_request".
async fn json_rejection_envelope(
    req: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    let res = next.run(req).await;
    let status = res.status();
    // Council Loop 5 (S-BE-1, E8-P3-3): axum's empty-body 405 goes
    // through the same envelope, whatever its content-type is (it has
    // none). Handled before the plain-text check below, which would
    // pass an empty body through untouched.
    if status == StatusCode::METHOD_NOT_ALLOWED {
        return method_not_allowed_response(res).await;
    }
    let is_plain_text = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("text/plain"));
    if !status.is_client_error() || !is_plain_text {
        return res;
    }
    let message = axum::body::to_bytes(res.into_body(), usize::MAX)
        .await
        .map(|b| String::from_utf8_lossy(&b).trim().to_string())
        .unwrap_or_default();
    let code = match status.as_u16() {
        400 => "bad_request",
        404 => "not_found",
        415 => "unsupported_media_type",
        422 => "unprocessable_entity",
        _ => "bad_request",
    };
    // FX4 (W23-H3): axum/serde rejection text goes out verbatim no
    // more — map it to a friendly message first.
    let message = friendly_rejection_message(status, &message);
    (
        status,
        Json(json!({ "error": { "code": code, "message": message } })),
    )
        .into_response()
}

fn build_router(state: AppState, config: &Config) -> Router {
    let cors = config.cors_layer();
    Router::new()
        .route("/health", get(health))
        // Uploaded product images (W8): stored under backend/uploads/.
        .route("/uploads/:file", get(nook_backend::uploads::serve_upload))
        // Nest-style routers (relative paths inside).
        .nest("/api/v1/auth", nook_backend::routes::auth::router())
        .nest("/api/v1", nook_backend::routes::products::router())
        .nest("/api/v1/seller", nook_backend::routes::seller::router())
        // Merge-style routers (full /api/v1/... paths inside).
        .merge(nook_backend::routes::cart::router())
        .merge(nook_backend::routes::orders::router())
        .merge(nook_backend::routes::account::router())
        .merge(nook_backend::routes::coupons::router())
        .merge(nook_backend::routes::coins::router())
        .merge(nook_backend::routes::wishlist::router())
        .merge(nook_backend::routes::disputes::router())
        .merge(nook_backend::routes::notifications::router())
        .merge(nook_backend::routes::slice_b4::router())
        .merge(nook_backend::routes::contact::router())
        // FX4 (W23-H1): unmatched routes answer the enveloped 404
        // instead of axum's empty-body default.
        .fallback(fallback_404)
        .layer(cors)
        .layer(middleware::from_fn(security_headers))
        .layer(middleware::from_fn(json_rejection_envelope))
        // Council Loop 1 (S-BE-2, F17): per-IP rate limit on public
        // read GETs. Runs AFTER trusted_proxy_ip (added below, so it
        // executes first) so the limiter keys on the real client IP
        // from X-Forwarded-For, not the loopback proxy.
        .layer(middleware::from_fn(
            nook_backend::ratelimit::read_rate_limit,
        ))
        // Account-fix 2026-12-09: request log. Added before
        // trusted_proxy_ip so it executes after it (layers run in
        // reverse) and logs the resolved client IP.
        .layer(middleware::from_fn(request_log))
        // FX4 (P0-2): resolve the real client IP from
        // CF-Connecting-IP / X-Forwarded-For (trusted only from the
        // loopback proxy) before any handler extracts ConnectInfo
        // for rate limiting / audit logging.
        .layer(middleware::from_fn(trusted_proxy_ip))
        // Council Loop 4 (S-BE-1): Server-Timing on every response so
        // the council can split backend time from render time. Added
        // last, so it runs first (outermost) and measures the whole
        // stack below it.
        .layer(middleware::from_fn(server_timing))
        .with_state(state)
}

/// Operational note (Council Loop 9, E3-P3-2): password hashing is
/// Argon2id at the crate defaults (m=19456 KiB, t=2, p=1) and runs
/// synchronously inside the auth handlers. In a RELEASE build one
/// verify measures ~30–100 ms; in a DEBUG build the same verify
/// measures ~2.0–2.8 s on this host, and stretches past 12 s under
/// council-level CPU load — that, not any language-specific path, is
/// why a wrong-password error can appear to hang. Serve live traffic
/// from a release binary; do not lower the Argon2 cost to compensate
/// for a debug build.
#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(
            std::env::var("RUST_LOG")
                .unwrap_or_else(|_| "nook_backend=info,tower_http=info".into()),
        )
        .init();
    let config = Config::from_env();
    let pool = db::connect_and_migrate(&config.database_url).await?;
    let state = AppState {
        pool,
        jwt_secret: config.jwt_secret.clone(),
    };
    let app = build_router(state, &config);
    let addr = format!("127.0.0.1:{}", config.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("nook-backend listening on http://{addr}");
    // ConnectInfo so the auth rate limiter (B1-02) sees the real peer IP.
    axum::serve(
        listener,
        app.into_make_service_with_connect_info::<SocketAddr>(),
    )
    .await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::http::StatusCode;
    use axum::routing::post;
    use serde::Deserialize;
    use tower::ServiceExt;

    #[derive(Deserialize)]
    #[allow(dead_code)] // test fixture: the field exists only to be required
    struct NeedsCountry {
        country: String,
    }

    async fn needs_country(Json(_body): Json<NeedsCountry>) -> Json<serde_json::Value> {
        Json(json!({ "ok": true }))
    }

    #[tokio::test]
    async fn json_rejection_is_enveloped() {
        // A missing required field is a 422 whose body must be the
        // standard {"error": {...}} envelope, not axum's plain text.
        let app = Router::new()
            .route("/t", post(needs_country))
            .layer(middleware::from_fn(json_rejection_envelope));
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/t")
                    .header(header::CONTENT_TYPE, "application/json")
                    .body(axum::body::Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "unprocessable_entity");
        assert!(v["error"]["message"].as_str().unwrap().contains("country"));
        // FX4: the message is the friendly mapping, not axum's raw text.
        assert_eq!(
            v["error"]["message"].as_str().unwrap(),
            "missing required field: country"
        );
    }

    #[tokio::test]
    async fn rejection_messages_are_friendly() {
        // Invalid JSON syntax → friendly, no serde jargon.
        assert_eq!(
            friendly_rejection_message(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Failed to parse the request body as JSON: expected value at line 1 column 1"
            ),
            "request body is not valid JSON"
        );
        // Bad query param → friendly, no serde jargon. (axum 0.7's
        // Query rejection body is the bare "Failed to deserialize
        // query string" — no "the", no detail — so the mapping must
        // match that exact shape.)
        assert_eq!(
            friendly_rejection_message(
                StatusCode::BAD_REQUEST,
                "Failed to deserialize query string"
            ),
            "invalid query parameter"
        );
        assert_eq!(
            friendly_rejection_message(
                StatusCode::BAD_REQUEST,
                "Failed to deserialize the query string into the target type: invalid digit found in string"
            ),
            "invalid query parameter"
        );
        // Wrong content-type → friendly.
        assert_eq!(
            friendly_rejection_message(
                StatusCode::UNSUPPORTED_MEDIA_TYPE,
                "Expected request with `Content-Type: application/json`"
            ),
            "request must use Content-Type: application/json"
        );
        // Unknown field → names the field, drops the rest.
        assert_eq!(
            friendly_rejection_message(
                StatusCode::UNPROCESSABLE_ENTITY,
                "Failed to deserialize the JSON body into the target type: unknown field `emai`, expected `email` at line 1 column 10"
            ),
            "unknown field: emai"
        );
        // Plain-text 404s (our own short messages) pass through.
        assert_eq!(
            friendly_rejection_message(StatusCode::NOT_FOUND, "not found"),
            "not found"
        );
    }

    #[tokio::test]
    async fn fallback_returns_enveloped_404() {
        let app = Router::new()
            .route("/t", get(health))
            .fallback(fallback_404)
            .layer(middleware::from_fn(json_rejection_envelope));
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/nope")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "not_found");
        assert_eq!(v["error"]["message"], "route not found");
    }

    #[tokio::test]
    async fn trusted_proxy_ip_rewrites_loopback_peer_only() {
        use axum::extract::ConnectInfo;
        async fn echo_ip(ip: Option<ConnectInfo<SocketAddr>>) -> String {
            ip.map(|c| c.0.ip().to_string())
                .unwrap_or_else(|| "none".to_string())
        }
        let app = Router::new()
            .route("/t", get(echo_ip))
            .layer(middleware::from_fn(trusted_proxy_ip));
        // Loopback peer + XFF → the XFF client IP wins.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/t")
            .header("x-forwarded-for", "203.0.113.7, 127.0.0.1")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 51234))));
        let res = app.clone().oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "203.0.113.7");
        // Non-loopback peer + XFF → the XFF is ignored, peer kept.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/t")
            .header("x-forwarded-for", "203.0.113.7")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([192, 0, 2, 10], 51234))));
        let res = app.clone().oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "192.0.2.10");
        // Loopback peer, no XFF → peer kept.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/t")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 51234))));
        let res = app.clone().oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "127.0.0.1");
        // Account-fix 2026-12-09: a client-prepended spoofed XFF
        // entry is ignored — the last non-loopback hop (the client
        // as Cloudflare saw it) wins, not the first entry.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/t")
            .header("x-forwarded-for", "198.51.100.99, 203.0.113.7, 127.0.0.1")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 51234))));
        let res = app.clone().oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "203.0.113.7");
        // CF-Connecting-IP (set by Cloudflare, unforgeable through
        // the edge) beats any XFF chain.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/t")
            .header("cf-connecting-ip", "203.0.113.42")
            .header("x-forwarded-for", "198.51.100.99, 203.0.113.7, 127.0.0.1")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 51234))));
        let res = app.clone().oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "203.0.113.42");
        // Non-loopback peer: CF-Connecting-IP is ignored too.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/t")
            .header("cf-connecting-ip", "203.0.113.42")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([192, 0, 2, 10], 51234))));
        let res = app.oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "192.0.2.10");
    }

    #[tokio::test]
    async fn server_timing_header_is_present() {
        // Council Loop 4 (S-BE-1): every response carries
        // `Server-Timing: app;dur=<ms>` so render profiling can split
        // backend time from browser time.
        let app = Router::new()
            .route("/t", get(health))
            .layer(middleware::from_fn(server_timing));
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/t")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let timing = res
            .headers()
            .get("server-timing")
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(timing.starts_with("app;dur="), "got {timing}");
        let ms: u128 = timing.trim_start_matches("app;dur=").parse().unwrap();
        assert!(
            ms < 60_000,
            "dur must be a sane millisecond count, got {ms}"
        );
    }

    #[tokio::test]
    async fn read_limit_buckets_are_per_xff_client_ip() {
        // Council Loop 4 (S-BE-1, E4/E5/E8): single page loads were
        // 429'd because every client arrives via the loopback frontend
        // proxy — if `read_rate_limit` runs BEFORE `trusted_proxy_ip`
        // rewrites `ConnectInfo`, every caller shares the 127.0.0.1
        // bucket. This test drives the REAL `build_router` stack:
        // exhausting XFF client A must leave XFF client B untouched.
        // Fresh TEST-NET IPs so this never shares a bucket with any
        // other test in the process.
        use tower::ServiceExt;
        let dir = std::env::temp_dir().join(format!("nook-test-xff-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = Config {
            database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
            jwt_secret: "x".repeat(32),
            port: 3001,
            cors_origins: vec!["http://localhost:3000".to_string()],
        };
        let pool = db::connect_and_migrate(&config.database_url)
            .await
            .expect("migrations must run");
        let state = AppState {
            pool,
            jwt_secret: config.jwt_secret.clone(),
        };
        let app = build_router(state, &config);
        let peer = SocketAddr::from(([127, 0, 0, 1], 51234));
        let req_for = |xff: &str| {
            let mut req = axum::http::Request::builder()
                .method("GET")
                .uri("/api/v1/products")
                .header("x-forwarded-for", xff)
                .body(axum::body::Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(peer));
            req
        };
        let limit = nook_backend::ratelimit::limits::READ_GETS_PER_MIN;
        for _ in 0..limit {
            let res = app.clone().oneshot(req_for("203.0.113.210")).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
        }
        let res = app.clone().oneshot(req_for("203.0.113.210")).await.unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        // A different XFF client is a separate bucket: still 200,
        // full allowance minus this one request.
        let res = app.clone().oneshot(req_for("203.0.113.211")).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap(),
            (limit - 1).to_string()
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn plain_text_404_maps_to_not_found_code() {
        // FIX-B1: GET /uploads/<missing> is a plain-text 404 from
        // serve_upload; the envelope must say "not_found", not
        // "bad_request".
        async fn missing() -> (StatusCode, &'static str) {
            (StatusCode::NOT_FOUND, "not found")
        }
        let app = Router::new()
            .route("/t", get(missing))
            .layer(middleware::from_fn(json_rejection_envelope));
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/t")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "not_found");
        assert_eq!(v["error"]["message"], "not found");
    }

    #[tokio::test]
    async fn method_not_allowed_returns_enveloped_405() {
        // Council Loop 5 (S-BE-1, E8-P3-3): DELETE /api/v1/stores (a
        // GET-only route) answered 405 with an empty body. Every
        // wrong-method call must answer the standard envelope, with
        // the `Allow` header preserved.
        let app = Router::new()
            .route("/t", get(health))
            .layer(middleware::from_fn(json_rejection_envelope));
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("DELETE")
                    .uri("/t")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);
        // Axum names the allowed methods; the envelope must not drop it.
        let allow = res.headers().get(header::ALLOW).unwrap().to_str().unwrap();
        assert!(allow.contains("GET"), "Allow must list GET, got {allow}");
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "method_not_allowed");
        assert_eq!(
            v["error"]["message"],
            "method not allowed: this method is not supported on this route"
        );
    }

    #[tokio::test]
    async fn method_not_allowed_keeps_existing_json_envelope() {
        // Defensive branch: a handler that 405s in JSON already keeps
        // its own envelope (only the Allow header is added).
        async fn already_json() -> (StatusCode, Json<serde_json::Value>) {
            (
                StatusCode::METHOD_NOT_ALLOWED,
                Json(json!({ "error": { "code": "custom_405", "message": "nope" } })),
            )
        }
        let app = Router::new()
            .route("/t", get(health).post(already_json))
            .layer(middleware::from_fn(json_rejection_envelope));
        // POST /t hits the handler (not axum's default 405), so the
        // middleware must pass its JSON envelope through untouched.
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/t")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::METHOD_NOT_ALLOWED);
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "custom_405");
    }
}
