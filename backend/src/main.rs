//! Nook Market backend — Axum 0.7 + SQLx (SQLite).
//!
//! Listens on 127.0.0.1:3001. The frontend (port 3000) is a separate static
//! server and is never touched by this service.
//!
//! Routes so far: `GET /health` only. Later workers add their routers
//! under `/api/v1/...` and register them in [`build_router`].

use axum::http::header;
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use nook_backend::config::Config;
use nook_backend::db;
use nook_backend::state::AppState;
use serde_json::json;
use std::net::SocketAddr;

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

/// Map plain-text client-error responses into the standard
/// `{"error": {"code", "message"}}` envelope. Handlers already return
/// that envelope via `ApiError`; only axum extractor rejections reach
/// here as `text/plain` — e.g. a missing required JSON field is a 422
/// "Failed to deserialize the JSON body into the target type: missing
/// field `country` …", which used to leak through unenveloped.
/// The status is preserved (400 syntax / 415 content-type / 422 data
/// errors); only the body shape is normalised. Non-plain-text
/// responses (JSON errors, images, empty 404s) pass through untouched.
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
        .layer(cors)
        .layer(middleware::from_fn(security_headers))
        .layer(middleware::from_fn(json_rejection_envelope))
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
