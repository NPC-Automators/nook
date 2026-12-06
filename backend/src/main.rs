//! Nook Market backend — Axum 0.7 + SQLx (SQLite).
//!
//! Listens on 127.0.0.1:3001. The frontend (port 3000) is a separate static
//! server and is never touched by this service.
//!
//! Routes so far: `GET /health` only. Later workers add their routers
//! under `/api/v1/...` and register them in [`build_router`].

use axum::extract::ConnectInfo;
use axum::http::header;
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use nook_backend::config::Config;
use nook_backend::db;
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

/// First `X-Forwarded-For` entry that parses as an IP address, if any.
/// The frontend proxy (`server.mjs`) appends the TCP peer to the
/// chain, so the first entry is the client as the outermost proxy
/// (Pinggy) saw it. Entries that are not bare IPs are skipped, never
/// trusted blindly.
fn forwarded_client_ip(headers: &HeaderMap) -> Option<IpAddr> {
    let xff = headers.get("x-forwarded-for")?.to_str().ok()?;
    xff.split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .find_map(|s| s.parse::<IpAddr>().ok())
}

/// FX4 (full scan 2026-12-06, P0-2): every per-IP rate limit was
/// effectively global because all live traffic arrives via the
/// frontend proxy on 127.0.0.1, and the backend keyed limits on the
/// TCP peer. This middleware rewrites the `ConnectInfo` peer to the
/// real client IP taken from `X-Forwarded-For` — but ONLY when the
/// TCP peer is loopback (i.e. the trusted local frontend proxy).
/// A non-loopback peer's `X-Forwarded-For` is ignored outright, so a
/// direct caller can never spoof another user's IP bucket. When
/// there is no usable `X-Forwarded-For`, the peer IP is kept as-is.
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
        // FX4 (W23-H1): unmatched routes answer the enveloped 404
        // instead of axum's empty-body default.
        .fallback(fallback_404)
        .layer(cors)
        .layer(middleware::from_fn(security_headers))
        .layer(middleware::from_fn(json_rejection_envelope))
        // FX4 (P0-2): resolve the real client IP from X-Forwarded-For
        // (trusted only from the loopback proxy) before any handler
        // extracts ConnectInfo for rate limiting / audit logging.
        .layer(middleware::from_fn(trusted_proxy_ip))
        .with_state(state)
}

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
        let res = app.oneshot(req).await.unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&bytes), "127.0.0.1");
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
}
