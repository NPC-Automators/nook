//! Nook Market backend — Axum 0.7 + SQLx (SQLite).
//!
//! Listens on 127.0.0.1:3001. The frontend (port 3000) is a separate static
//! server and is never touched by this service.
//!
//! Routes so far: `GET /health` only. Later workers add their routers
//! under `/api/v1/...` and register them in [`build_router`].

use axum::http::header;
use axum::middleware::{self, Next};
use axum::response::Response;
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
