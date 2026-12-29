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
//! * Sole exception in this file: the probes `GET /health` →
//!   `{"status": "ok"}` and `GET /ready` →
//!   `{"status": "ready", "db": "ok"}` (not API resources).
//!
//! The frontend `api()` helper unwraps `data` when present and passes
//! paginated objects through, so both shapes reach UI callers as the
//! payload itself. Raw consumers must branch on the shape above;
//! reading `body.data.items` on a paginated list yields `undefined`
//! (the Loop 8 orders-`[]` false alarm). Any unification must wrap
//! every `Paginated` return site API-wide in one change — see the
//! fuller contract in `routes::orders` module docs.

use axum::extract::{ConnectInfo, FromRequestParts, State};
use axum::http::header::{self, HeaderValue};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use axum::{Json, Router};
use nook_backend::config::{Config, TrustProxy};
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
/// Loop 50 (E7 P3-2): HSTS on BE-direct responses too, same
/// value the FE static server sends. Browsers ignore it over
/// plain http, so stamping it on :3001 is safe; if the BE is
/// ever exposed behind TLS directly, the policy is already
/// there. No `preload` (that is a domain-owner decision).
const HSTS_VALUE: &str = "max-age=31536000; includeSubDomains";

async fn security_headers(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    let mut res = next.run(req).await;
    let h = res.headers_mut();
    // Fill-missing, never overwrite: uploads carry their own CSP;
    // API responses set none of these and get the strict defaults.
    h.entry(header::STRICT_TRANSPORT_SECURITY)
        .or_insert(HeaderValue::from_static(HSTS_VALUE));
    h.entry(header::X_CONTENT_TYPE_OPTIONS)
        .or_insert("nosniff".parse().unwrap());
    h.entry(header::X_FRAME_OPTIONS)
        .or_insert("DENY".parse().unwrap());
    h.entry(header::REFERRER_POLICY)
        .or_insert("strict-origin-when-cross-origin".parse().unwrap());
    h.entry(header::CONTENT_SECURITY_POLICY)
        .or_insert("default-src 'none'; sandbox".parse().unwrap());
    // Loop 31 (P3-5): the API is JSON + images, never a document
    // that needs device features or a cross-origin opener.
    // Permissions-Policy denies the powerful features outright;
    // COOP same-origin only affects document browsing contexts,
    // so <img>/fetch consumers of uploads/API are unaffected
    // (CORP is deliberately NOT set — it would block cross-origin
    // image embedding).
    h.entry("permissions-policy").or_insert(
        "camera=(), microphone=(), geolocation=(), payment=(), usb=()"
            .parse()
            .unwrap(),
    );
    h.entry("cross-origin-opener-policy")
        .or_insert("same-origin".parse().unwrap());
    res
}

/// Loop 31 (P2-2) + Loop 33 (E7 P3-1): stamp the CORS grant on
/// 429/404/405 responses. The read limiter sits OUTSIDE the CORS
/// `route_layer` (so it can count unmatched paths too), so its
/// 429s — read, coupon-validate, auth-refresh — never passed the
/// CORS layer; likewise the fallback 404 and axum's 405 bypass
/// the `route_layer`. All three carried no
/// `Access-Control-Allow-Origin`: an allowlisted cross-origin
/// caller got an opaque CORS failure instead of a readable error
/// envelope (+ Retry-After on 429, `Allow` on 405, RateLimit-*).
/// This layer wraps the limiter and, only on a 429/404/405 whose
/// `Origin` exactly matches the configured allowlist, fills in
/// ACAO + `Access-Control-Expose-Headers` (same list as the
/// CorsLayer, `config::CORS_EXPOSE_HEADERS`, which includes
/// `allow`) when absent. Loop 46 (E7 carried nit): with NO
/// `Origin` at all it fills in expose-headers only — the
/// CorsLayer emits them unconditionally on matched routes, so
/// an unknown-route 404 was the one error class missing them
/// for a plain non-browser caller; no ACAO is minted without
/// an allowlisted origin. Bogus origins still get nothing; other
/// responses are untouched (matched routes already carry the
/// grant from the CorsLayer). Handler 404s on matched routes
/// already carry the grant, so the `or_insert` fill is a no-op
/// there — no duplicate ACAO is minted. Preflights take the
/// Loop 49 scoping branch in the body (route-scoped methods for
/// allowlisted origins, no grant disclosure for the rest); a
/// bogus-path preflight stays a grant-less 404 (Loop 30), never
/// looks like a CORS grant.
///
/// Loop 48 (E7 P3-9): widened from 429/404/405 to EVERY
/// non-preflight response. Extractor/validation 400s
/// (`page=0`, `page=abc`, `per_page=0`, duplicate `q`, facets
/// `page=0`) carried neither ACAO nor expose-headers even for
/// an allowlisted origin, while handler-raised errors were
/// correct: `json_rejection_envelope` sits OUTSIDE the CORS
/// `route_layer` and rebuilt the rejection from scratch,
/// discarding the grant the CorsLayer had stamped (that
/// rebuild now carries the original headers over — the root
/// fix). This stamp is the guarantee behind it: whatever path
/// a response took (limiter 429, fallback 404, axum 405,
/// extractor rejection, handler error, 200), an allowlisted
/// origin ends up with ACAO + expose-headers, no Origin ends
/// up with expose-headers only, and a non-allowlisted origin
/// ends up with neither (the CorsLayer emits expose-headers
/// unconditionally on matched routes; without ACAO they grant
/// nothing, so they are stripped for a uniform no-grant).
/// Route → methods table for preflight scoping (Loop 49, E7
/// P3): axum stamps the route's `Allow` header only in the
/// outermost RouteFuture, AFTER every middleware has run, so a
/// middleware cannot read it off the preflight response (live
/// responses carry it; inside the stack it is absent — verified
/// by the Loop 49 test failure that prompted this table). The
/// table mirrors the `.route(...)` definitions across
/// `routes/*.rs` + `build_router` (GET implies HEAD, as axum's
/// Allow does; duplicate registrations merged). Keep it in step
/// when adding a route: an unlisted path falls back to granting
/// only the requested method, never the full list, so drift
/// fails narrow, not wide.
const ROUTE_METHODS: &[(&str, &str)] = &[
    ("/api/v1/addresses", "GET,HEAD,POST"),
    ("/api/v1/addresses/:id", "PATCH,DELETE"),
    ("/api/v1/addresses/:id/set-default", "POST"),
    ("/api/v1/admin/admins", "GET,HEAD"),
    ("/api/v1/admin/affiliate-analytics", "GET,HEAD"),
    ("/api/v1/admin/affiliate-demo-connections", "GET,HEAD"),
    ("/api/v1/admin/affiliate-demo-connections/:provider", "PUT"),
    ("/api/v1/admin/affiliate-ranking", "GET,HEAD"),
    ("/api/v1/admin/affiliate-overview", "GET,HEAD"),
    ("/api/v1/admin/affiliate-wallets", "GET,HEAD"),
    ("/api/v1/admin/affiliate-fraud-signals", "GET,HEAD"),
    ("/api/v1/admin/affiliate-fraud-alerts", "GET,HEAD"),
    ("/api/v1/admin/affiliate-support-tickets", "GET,HEAD"),
    ("/api/v1/admin/affiliate-support-tickets/:id/reply", "POST"),
    (
        "/api/v1/admin/affiliate-support-tickets/:id/status",
        "PATCH",
    ),
    ("/api/v1/admin/affiliate-audit-logs", "GET,HEAD"),
    ("/api/v1/admin/affiliate-campaigns", "GET,HEAD,POST"),
    ("/api/v1/admin/affiliate-campaigns/:id", "PATCH"),
    ("/api/v1/admin/affiliate-kyc", "GET,HEAD"),
    ("/api/v1/admin/affiliate-kyc/:id", "PATCH"),
    ("/api/v1/admin/affiliate-commission-rules", "GET,HEAD,POST"),
    ("/api/v1/admin/affiliate-commission-rules/:id", "PUT,DELETE"),
    ("/api/v1/admin/affiliate-commissions", "GET,HEAD"),
    ("/api/v1/admin/affiliate-commissions/:id", "PATCH"),
    ("/api/v1/admin/affiliate-commissions/:id/approve", "POST"),
    ("/api/v1/admin/affiliate-commissions/:id/reject", "POST"),
    ("/api/v1/admin/affiliate-links", "GET,HEAD"),
    ("/api/v1/admin/affiliate-settings", "GET,HEAD,PUT"),
    ("/api/v1/admin/affiliate-withdrawals", "GET,HEAD"),
    ("/api/v1/admin/affiliate-withdrawals/:id", "PATCH"),
    ("/api/v1/admin/affiliates", "GET,HEAD"),
    ("/api/v1/admin/affiliates/bulk-approve", "POST"),
    ("/api/v1/admin/affiliates/:id", "GET,HEAD,PATCH"),
    ("/api/v1/admin/attributes", "GET,HEAD"),
    ("/api/v1/admin/audit-log", "GET,HEAD"),
    ("/api/v1/admin/backup", "POST"),
    ("/api/v1/admin/backup/download/:name", "GET,HEAD"),
    ("/api/v1/admin/backup/status", "GET,HEAD"),
    ("/api/v1/admin/brands", "GET,HEAD,POST,DELETE"),
    ("/api/v1/admin/brands/rename", "POST"),
    ("/api/v1/admin/categories", "GET,HEAD,POST"),
    ("/api/v1/admin/categories/:id", "PATCH,DELETE"),
    ("/api/v1/admin/contact-messages", "GET,HEAD"),
    ("/api/v1/admin/contact-messages/:id", "PATCH"),
    ("/api/v1/admin/coupons", "GET,HEAD,POST"),
    ("/api/v1/ads/hero", "GET,HEAD"),
    ("/api/v1/ads/:id/impression", "POST"),
    ("/api/v1/ads/:id/click", "POST"),
    ("/api/v1/admin/ads", "GET,HEAD,POST"),
    ("/api/v1/admin/ads/image", "POST"),
    ("/api/v1/admin/ads/:id", "PATCH,DELETE"),
    ("/api/v1/admin/coupons/:id", "PATCH,DELETE"),
    ("/api/v1/admin/disputes", "GET,HEAD"),
    ("/api/v1/admin/disputes/:id", "GET,HEAD,PATCH"),
    ("/api/v1/admin/disputes/:id/messages", "POST"),
    ("/api/v1/admin/finance/payout-ledger", "GET,HEAD,POST"),
    ("/api/v1/admin/finance/seller-settlements", "GET,HEAD"),
    ("/api/v1/admin/finance/summary", "GET,HEAD"),
    ("/api/v1/admin/finance/transactions", "GET,HEAD"),
    ("/api/v1/admin/ipr", "GET,HEAD"),
    ("/api/v1/admin/ipr-reports", "GET,HEAD"),
    ("/api/v1/admin/ipr-reports/:id", "PATCH"),
    ("/api/v1/admin/notifications/broadcast", "POST"),
    ("/api/v1/admin/notifications/purge", "POST"),
    ("/api/v1/admin/notifications/recent", "GET,HEAD"),
    ("/api/v1/admin/orders", "GET,HEAD"),
    ("/api/v1/admin/orders/:id", "GET,HEAD"),
    ("/api/v1/admin/orders/:id/shipping", "PATCH"),
    ("/api/v1/admin/orders/:id/status", "PATCH"),
    ("/api/v1/admin/orders/seller-summary", "GET,HEAD"),
    ("/api/v1/admin/overview", "GET,HEAD"),
    ("/api/v1/admin/products", "GET,HEAD"),
    ("/api/v1/admin/products/:id", "GET,HEAD"),
    ("/api/v1/admin/products/:id/choice", "PATCH"),
    ("/api/v1/admin/products/:id/status", "PATCH"),
    ("/api/v1/admin/products/:id/approve", "POST"),
    ("/api/v1/admin/products/:id/reject", "POST"),
    ("/api/v1/admin/category-attributes", "GET,HEAD,POST,PUT"),
    (
        "/api/v1/admin/category-attributes/:id",
        "GET,HEAD,PUT,PATCH,DELETE",
    ),
    ("/api/v1/categories/:id/attributes", "GET,HEAD"),
    ("/api/v1/admin/reviews", "GET,HEAD"),
    ("/api/v1/admin/reviews/:id", "PATCH,DELETE"),
    ("/api/v1/admin/settings", "GET,HEAD,PUT"),
    ("/api/v1/admin/stores", "GET,HEAD"),
    ("/api/v1/admin/stores/:id", "GET,HEAD"),
    ("/api/v1/admin/stores/:id/strikes", "GET,HEAD"),
    ("/api/v1/admin/stores/:id/suspension", "PATCH"),
    ("/api/v1/admin/seller-overview", "GET,HEAD"),
    ("/api/v1/admin/seller-health", "GET,HEAD"),
    ("/api/v1/admin/seller-ranking", "GET,HEAD"),
    ("/api/v1/admin/stores/:id/profile", "GET,HEAD"),
    ("/api/v1/admin/stores/bulk-warning", "POST"),
    ("/api/v1/admin/seller-commission-rules", "GET,HEAD,POST"),
    ("/api/v1/admin/seller-commission-rules/:id", "PUT,DELETE"),
    ("/api/v1/admin/users", "GET,HEAD"),
    ("/api/v1/admin/users/:id", "GET,HEAD"),
    ("/api/v1/admin/users/:id/role", "PATCH"),
    ("/api/v1/admin/users/:id/strikes", "GET,HEAD"),
    ("/api/v1/admin/users/:id/suspension", "PATCH"),
    ("/api/v1/admin/withdrawals", "GET,HEAD"),
    ("/api/v1/admin/withdrawals/:id", "PATCH"),
    ("/api/v1/affiliate/api-tokens", "POST,GET,HEAD"),
    ("/api/v1/affiliate/api-tokens/:id", "DELETE"),
    ("/api/v1/affiliate/campaigns", "GET,HEAD"),
    ("/api/v1/affiliate/commission-tiers", "GET,HEAD"),
    ("/api/v1/affiliate/creatives", "GET,HEAD"),
    ("/api/v1/affiliate/dashboard", "GET,HEAD"),
    ("/api/v1/affiliate/earnings", "GET,HEAD"),
    ("/api/v1/affiliate/earnings/export", "GET,HEAD"),
    ("/api/v1/affiliate/events", "POST"),
    ("/api/v1/affiliate/help", "GET,HEAD"),
    ("/api/v1/affiliate/orders", "GET,HEAD"),
    ("/api/v1/affiliate/analytics", "GET,HEAD"),
    ("/api/v1/affiliate/leaderboard", "GET,HEAD"),
    ("/api/v1/public/affiliate-leaderboard", "GET,HEAD"),
    ("/api/v1/affiliate/ab-test", "GET,HEAD"),
    ("/api/v1/affiliate/payouts/:id/receipt", "GET,HEAD"),
    ("/api/v1/affiliate/webhooks", "GET,HEAD,POST"),
    ("/api/v1/affiliate/webhooks/:id", "DELETE"),
    ("/api/v1/affiliate/webhooks/:id/deliveries", "GET,HEAD"),
    (
        "/api/v1/affiliate/webhooks/:id/deliveries/:delivery_id/retry",
        "POST",
    ),
    ("/api/v1/affiliate/campaigns/:id/join", "POST"),
    ("/api/v1/affiliate/kyc", "GET,HEAD,PUT"),
    ("/api/v1/affiliate/links", "POST,GET,HEAD"),
    ("/api/v1/affiliate/links/:id", "DELETE"),
    ("/api/v1/affiliate/links/:id/status", "PATCH"),
    ("/api/v1/affiliate/plus", "GET,HEAD"),
    ("/api/v1/affiliate/social", "PUT"),
    ("/api/v1/affiliate/support-tickets", "GET,HEAD,POST"),
    ("/api/v1/affiliate/support-tickets/:id/reply", "POST"),
    ("/api/v1/seller/affiliate-coupon", "GET,HEAD,PUT"),
    ("/api/v1/affiliate/me", "GET,HEAD"),
    ("/api/v1/affiliate/me/stats", "GET,HEAD"),
    ("/api/v1/affiliate/partner/stats", "GET,HEAD"),
    ("/api/v1/affiliate/payments", "GET,HEAD"),
    ("/api/v1/affiliate/referral", "GET,HEAD"),
    ("/api/v1/affiliate/referral/claim", "POST"),
    ("/api/v1/affiliate/signup", "POST"),
    ("/api/v1/affiliate/track/:code", "GET,HEAD"),
    ("/api/v1/affiliate/withdrawals", "POST"),
    ("/api/v1/auth/account", "DELETE"),
    ("/api/v1/auth/change-password", "POST"),
    ("/api/v1/auth/login", "POST"),
    ("/api/v1/auth/me", "GET,HEAD,PATCH"),
    ("/api/v1/auth/password-reset/confirm", "POST"),
    ("/api/v1/auth/password-reset/request", "POST"),
    ("/api/v1/auth/refresh", "POST"),
    ("/api/v1/auth/register", "POST"),
    ("/api/v1/cart", "GET,HEAD,POST,DELETE"),
    ("/api/v1/cart/:product_id", "PUT,DELETE"),
    ("/api/v1/checkout", "POST"),
    ("/api/v1/checkout/preview", "POST"),
    ("/api/v1/coins", "GET,HEAD"),
    ("/api/v1/coins/check-in", "POST"),
    ("/api/v1/coins/exchange", "POST"),
    ("/api/v1/coins/ledger", "GET,HEAD"),
    ("/api/v1/contact", "POST"),
    ("/api/v1/coupons", "GET,HEAD"),
    ("/api/v1/coupons/:code", "GET,HEAD"),
    ("/api/v1/coupons/:code/collect", "POST"),
    ("/api/v1/coupons/public", "GET,HEAD"),
    ("/api/v1/coupons/validate", "POST"),
    ("/api/v1/coupons/validate-many", "POST"),
    ("/api/v1/departments", "GET,HEAD"),
    ("/api/v1/departments/:id", "GET,HEAD"),
    ("/api/v1/disputes", "GET,HEAD,POST"),
    ("/api/v1/disputes/:id", "GET,HEAD"),
    ("/api/v1/disputes/:id/counter-offer/accept", "POST"),
    ("/api/v1/disputes/:id/counter-offer/reject", "POST"),
    ("/api/v1/disputes/:id/escalate", "POST"),
    ("/api/v1/disputes/:id/messages", "GET,HEAD"),
    ("/api/v1/disputes/:id/reply", "POST"),
    ("/api/v1/ipr", "POST,GET,HEAD"),
    ("/api/v1/ipr/:ref", "GET,HEAD,PATCH"),
    ("/api/v1/notifications", "GET,HEAD"),
    ("/api/v1/notifications/:id/read", "POST"),
    ("/api/v1/notifications/read-all", "POST"),
    ("/api/v1/notifications/unread-count", "GET,HEAD"),
    // Live rider tracking V1 FROZEN (migration 059, routes/deliveries.rs).
    ("/api/v1/seller/riders/invite", "POST"),
    ("/api/v1/seller/riders", "GET,HEAD"),
    ("/api/v1/seller/riders/:id", "PATCH"),
    ("/api/v1/seller/orders/:id/assign-rider", "POST"),
    ("/api/v1/seller/deliveries", "GET,HEAD"),
    ("/api/v1/seller/deliveries/:id/handover-otp", "POST"),
    ("/api/v1/seller/deliveries/:id/confirm-return", "POST"),
    ("/api/v1/seller/deliveries/:id/cod-receipt", "POST"),
    ("/api/v1/rider/invitations/:id/accept", "POST"),
    ("/api/v1/rider/deliveries", "GET,HEAD"),
    ("/api/v1/rider/deliveries/:id/handover", "POST"),
    ("/api/v1/rider/deliveries/:id/current", "POST"),
    ("/api/v1/rider/deliveries/:id/location", "POST"),
    ("/api/v1/rider/deliveries/:id/complete", "POST"),
    ("/api/v1/rider/deliveries/:id/fail", "POST"),
    ("/api/v1/rider/deliveries/:id/start-return", "POST"),
    ("/api/v1/rider/deliveries/:id/cod-remittance", "POST"),
    ("/api/v1/rider/deliveries/:id/release-transfer", "POST"),
    ("/api/v1/rider/deliveries/:id/accept-transfer", "POST"),
    ("/api/v1/buyer/orders/:id/tracking", "GET,HEAD"),
    ("/api/v1/buyer/orders/:id/receipt", "POST"),
    ("/api/v1/admin/deliveries/:id/emergency-transfer", "POST"),
    (
        "/api/v1/admin/deliveries/:id/emergency-transfer/cancel",
        "POST",
    ),
    ("/api/v1/admin/deliveries/:id/override-complete", "POST"),
    ("/api/v1/admin/deliveries/:id/timeline", "GET,HEAD"),
    ("/api/v1/orders", "GET,HEAD"),
    ("/api/v1/orders/:id", "GET,HEAD,DELETE"),
    ("/api/v1/orders/:id/cancel", "POST"),
    ("/api/v1/orders/:id/confirm-receipt", "POST"),
    ("/api/v1/orders/:id/invoice", "GET,HEAD"),
    ("/api/v1/orders/:id/protection", "GET,HEAD"),
    ("/api/v1/orders/details", "GET,HEAD"),
    ("/api/v1/orders/maintenance/sweep", "POST"),
    ("/api/v1/payment-methods", "GET,HEAD,POST"),
    ("/api/v1/platform-settings", "GET,HEAD"),
    ("/api/v1/payment-methods/:id", "DELETE"),
    ("/api/v1/payment-methods/:id/set-default", "POST"),
    ("/api/v1/products", "GET,HEAD"),
    ("/api/v1/products/:id", "GET,HEAD"),
    ("/api/v1/products/:id/qa", "GET,HEAD,POST"),
    ("/api/v1/products/:id/related", "GET,HEAD"),
    ("/api/v1/products/:id/reviews", "GET,HEAD,POST"),
    ("/api/v1/products/facets", "GET,HEAD"),
    ("/api/v1/public/stats", "GET,HEAD"),
    ("/api/v1/reviews/:id", "PATCH"),
    ("/api/v1/reviews/:id/helpful", "POST"),
    ("/api/v1/search/suggestions", "GET,HEAD"),
    ("/api/v1/seller/admin/kyc", "GET,HEAD"),
    ("/api/v1/seller/admin/kyc/:store_id", "GET,HEAD"),
    ("/api/v1/seller/admin/kyc/:store_id/review", "POST"),
    ("/api/v1/seller/analytics", "GET,HEAD"),
    ("/api/v1/seller/coupons", "GET,HEAD,POST"),
    ("/api/v1/seller/coupons/:id", "PATCH,DELETE"),
    ("/api/v1/seller/dashboard", "GET,HEAD"),
    ("/api/v1/seller/diagnosis", "GET,HEAD"),
    ("/api/v1/seller/disputes", "GET,HEAD"),
    ("/api/v1/seller/disputes/:id", "GET,HEAD"),
    ("/api/v1/seller/disputes/:id/counter-offer", "POST"),
    ("/api/v1/seller/disputes/:id/escalate", "POST"),
    ("/api/v1/seller/disputes/:id/messages", "GET,HEAD"),
    ("/api/v1/seller/disputes/:id/reply", "POST"),
    ("/api/v1/seller/disputes/:id/resolve", "POST"),
    ("/api/v1/seller/finances", "GET,HEAD"),
    ("/api/v1/seller/finances/withdraw", "POST"),
    ("/api/v1/seller/finances/withdrawals", "GET,HEAD"),
    ("/api/v1/seller/finances/withdrawals/:id", "DELETE"),
    ("/api/v1/seller/inventory", "GET,HEAD"),
    ("/api/v1/seller/inventory/:product_id", "PATCH"),
    ("/api/v1/seller/inventory/variants/:variant_id", "PATCH"),
    ("/api/v1/seller/kyc", "GET,HEAD"),
    ("/api/v1/seller/kyc/documents", "POST"),
    ("/api/v1/seller/kyc/documents/:id/file", "GET,HEAD"),
    ("/api/v1/seller/kyc/resubmit", "POST"),
    ("/api/v1/seller/me", "GET,HEAD"),
    ("/api/v1/seller/orders", "GET,HEAD"),
    ("/api/v1/seller/orders/:id", "GET,HEAD"),
    ("/api/v1/seller/orders/:id/shipping", "PATCH"),
    ("/api/v1/seller/orders/:id/status", "PATCH"),
    ("/api/v1/seller/products", "GET,HEAD,POST"),
    ("/api/v1/seller/products/:id", "GET,HEAD,PATCH,DELETE"),
    ("/api/v1/seller/products/:id/images", "POST"),
    ("/api/v1/seller/products/bulk", "POST"),
    ("/api/v1/seller/products/bulk-import", "POST"),
    ("/api/v1/seller/products/bulk-update", "POST"),
    ("/api/v1/seller/products/bulk-template", "GET,HEAD"),
    ("/api/v1/seller/products/:id/clone", "POST"),
    ("/api/v1/seller/products/:id/resubmit", "POST"),
    ("/api/v1/seller/shipping-templates", "GET,HEAD,POST"),
    (
        "/api/v1/seller/shipping-templates/:id",
        "GET,HEAD,PUT,PATCH,DELETE",
    ),
    ("/api/v1/seller/qa", "GET,HEAD"),
    ("/api/v1/seller/register", "POST"),
    ("/api/v1/seller/register/draft", "POST,GET,HEAD"),
    ("/api/v1/seller/returns", "GET,HEAD"),
    ("/api/v1/seller/reviews", "GET,HEAD"),
    ("/api/v1/seller/store", "GET,HEAD,PATCH"),
    ("/api/v1/seller/uploads/:file", "GET,HEAD"),
    ("/api/v1/stores", "GET,HEAD"),
    ("/api/v1/stores/:id", "GET,HEAD"),
    ("/api/v1/stores/:id/feedback", "GET,HEAD"),
    ("/api/v1/stores/:id/feedback-summary", "GET,HEAD"),
    ("/api/v1/stores/:id/follow", "POST,DELETE"),
    ("/api/v1/stores/:id/follow-status", "GET,HEAD"),
    ("/api/v1/stores/:id/products", "GET,HEAD"),
    ("/api/v1/stores/:id/unfollow", "POST"),
    ("/api/v1/users/me/followed-stores", "GET,HEAD"),
    ("/api/v1/users/me/notifications", "GET,HEAD,PATCH"),
    ("/api/v1/users/me/service-records", "GET,HEAD"),
    ("/api/v1/wishlist", "GET,HEAD,POST"),
    ("/api/v1/wishlist/share", "POST,DELETE"),
    ("/api/v1/wishlist/:product_id", "DELETE"),
    ("/api/v1/wishlist/shared/:token", "GET,HEAD"),
    ("/health", "GET,HEAD"),
    ("/health/", "GET,HEAD"),
    ("/healthz", "GET,HEAD"),
    ("/ready", "GET,HEAD"),
    ("/ready/", "GET,HEAD"),
    ("/readyz", "GET,HEAD"),
    ("/uploads/:file", "GET,HEAD"),
];

/// Methods `path` serves, per [`ROUTE_METHODS`]: exact match
/// first, then the `:param` pattern with the most literal
/// segments (`/products/facets` beats `/products/:id`).
fn route_methods(path: &str) -> Option<&'static str> {
    if let Some((_, methods)) = ROUTE_METHODS.iter().find(|(p, _)| *p == path) {
        return Some(methods);
    }
    let segments: Vec<&str> = path.split('/').collect();
    let mut best: Option<(usize, &'static str)> = None;
    for (pattern, methods) in ROUTE_METHODS {
        let parts: Vec<&str> = pattern.split('/').collect();
        if parts.len() != segments.len() {
            continue;
        }
        let mut literals = 0;
        let mut matches = true;
        for (part, segment) in parts.iter().zip(&segments) {
            if part.starts_with(':') {
                if segment.is_empty() {
                    matches = false;
                    break;
                }
            } else if part == segment {
                literals += 1;
            } else {
                matches = false;
                break;
            }
        }
        if matches && best.is_none_or(|(score, _)| literals > score) {
            best = Some((literals, methods));
        }
    }
    best.map(|(_, methods)| methods)
}

async fn cors_stamp_on_errors(
    State(origins): State<Vec<String>>,
    req: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    // Loop 49 (E7 P3): tower-http answers a bare OPTIONS carrying
    // an Origin exactly like a preflight (200 + the full grant
    // list), so both shapes get the scoping below; an OPTIONS
    // with neither Origin nor Access-Control-Request-Method is
    // not a CORS request and keeps the plain non-preflight path.
    let is_preflight = *req.method() == axum::http::Method::OPTIONS
        && (req
            .headers()
            .contains_key(header::ACCESS_CONTROL_REQUEST_METHOD)
            || origin.is_some());
    let preflight_path = req.uri().path().to_owned();
    let requested_method = req
        .headers()
        .get(header::ACCESS_CONTROL_REQUEST_METHOD)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut res = next.run(req).await;
    if is_preflight {
        // Loop 49 (E7 P3): preflight over-disclosure. The
        // CorsLayer stamps allow-methods (the FULL method list,
        // even on GET-only routes) + allow-headers + max-age on
        // every preflight, including from origins it refuses
        // (no ACAO, so browsers block — but the grant shape was
        // disclosed to anyone). Scope it here against
        // [`ROUTE_METHODS`] (axum stamps the route's `Allow`
        // only after middleware, so it cannot be read off this
        // response — see the table's docs):
        // - non-allowlisted origin: strip every CORS allow-*/
        //   max-age header — no grant, no disclosure. (Plain
        //   HTTP `Allow` is stamped by axum after middleware and
        //   stays: it is the standard OPTIONS answer, not a
        //   CORS grant.)
        // - allowlisted origin: allow-methods becomes the route's
        //   method list (GET-only route → `GET,HEAD`, auth/cart
        //   writes keep their POST/PUT/DELETE), allow-headers and
        //   max-age stay as the CorsLayer set them, so real
        //   preflights from the site are unchanged in effect.
        // A bogus-path preflight is the enveloped 404 with none
        // of these headers; stripping is a no-op there.
        let allowlisted = origin
            .as_deref()
            .is_some_and(|o| origins.iter().any(|a| a == o));
        let h = res.headers_mut();
        if allowlisted {
            // Route-scoped methods; an unlisted path grants only
            // the requested method (drift fails narrow), and a
            // bare OPTIONS on an unlisted path grants none —
            // never the CorsLayer's full list.
            let scoped = route_methods(&preflight_path)
                .map(str::to_owned)
                .or(requested_method);
            match scoped.and_then(|m| HeaderValue::from_str(&m).ok()) {
                Some(methods) => {
                    h.insert(header::ACCESS_CONTROL_ALLOW_METHODS, methods);
                }
                None => {
                    h.remove(header::ACCESS_CONTROL_ALLOW_METHODS);
                }
            }
        } else {
            h.remove(header::ACCESS_CONTROL_ALLOW_ORIGIN);
            h.remove(header::ACCESS_CONTROL_ALLOW_METHODS);
            h.remove(header::ACCESS_CONTROL_ALLOW_HEADERS);
            h.remove(header::ACCESS_CONTROL_MAX_AGE);
            h.remove(header::ACCESS_CONTROL_EXPOSE_HEADERS);
        }
    } else {
        let allowlisted = origin.as_deref().filter(|o| origins.iter().any(|a| a == o));
        if origin.is_some() && allowlisted.is_none() {
            // Loop 48: non-allowlisted origin — no grant at all,
            // on any status (see doc comment).
            let h = res.headers_mut();
            h.remove(header::ACCESS_CONTROL_ALLOW_ORIGIN);
            h.remove(header::ACCESS_CONTROL_EXPOSE_HEADERS);
        } else {
            let h = res.headers_mut();
            if let Some(origin) = allowlisted {
                if let Ok(value) = HeaderValue::from_str(origin) {
                    h.entry(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                        .or_insert(value);
                }
            }
            if let Ok(value) =
                HeaderValue::from_str(&nook_backend::config::CORS_EXPOSE_HEADERS.join(", "))
            {
                h.entry(header::ACCESS_CONTROL_EXPOSE_HEADERS)
                    .or_insert(value);
            }
            merge_vary(h, &["Origin"]);
        }
    }
    res
}

/// Probe paths (Loop 39 B2): liveness + readiness, with the
/// trailing-slash / `*z` spellings monitors commonly try. All are
/// JSON, never the FE HTML page (`/health/` used to fall through to
/// it). The FE (`server.mjs`, FE-owned) proxies exact `/health`
/// only, so the other spellings are BE-direct until it proxies them.
const PROBE_PATHS: &[&str] = &[
    "/health", "/health/", "/healthz", "/ready", "/ready/", "/readyz",
];

fn is_probe_path(path: &str) -> bool {
    PROBE_PATHS.contains(&path)
}

/// Cheap DB ping for the probes: one `SELECT 1`, bounded so a wedged
/// pool answers 503 instead of hanging the watchdog.
async fn db_ok(pool: &sqlx::SqlitePool) -> bool {
    matches!(
        tokio::time::timeout(
            std::time::Duration::from_secs(2),
            sqlx::query_scalar::<_, i64>("SELECT 1").fetch_one(pool),
        )
        .await,
        Ok(Ok(1))
    )
}

/// `GET /health` (+ `/health/`, `/healthz`): watchdog-compatible —
/// success body is exactly the historical `{"status": "ok"}` — but
/// it now checks the DB (Loop 39 B2): a live process with a dead DB
/// answers 503 `{"status": "error", "db": "error"}` instead of
/// reporting healthy.
async fn health(State(state): State<AppState>) -> Response {
    // P0-2 (2026-12-29): config posture rides along (names only, no
    // values) so smoke tests/monitors catch a broken launch env —
    // e.g. missing egress proxy — without a human hitting login.
    // Still 200 when the DB answers: degraded config must alert,
    // not trigger restart loops.
    let cfg = nook_backend::config::config_health();
    if db_ok(&state.pool).await {
        Json(json!({
            "status": "ok",
            "config": if cfg.ok() { "ok" } else { "degraded" },
            "config_failed": cfg.failed,
            "admin_allowlist": cfg.admin_allowlist_count,
        }))
        .into_response()
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({
                "status": "error",
                "db": "error",
                "config": if cfg.ok() { "ok" } else { "degraded" },
                "config_failed": cfg.failed,
                "admin_allowlist": cfg.admin_allowlist_count,
            })),
        )
            .into_response()
    }
}

/// `GET /ready` (+ `/ready/`, `/readyz`): readiness — 200
/// `{"status": "ready", "db": "ok"}` only when the DB answers,
/// else 503 `{"status": "not_ready", "db": "error"}`.
async fn ready(State(state): State<AppState>) -> Response {
    if db_ok(&state.pool).await {
        Json(json!({ "status": "ready", "db": "ok" })).into_response()
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "not_ready", "db": "error" })),
        )
            .into_response()
    }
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
    if let Some(cf) = headers
        .get("cf-connecting-ip")
        .and_then(|v| v.to_str().ok())
    {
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
/// first, else the last trusted `X-Forwarded-For` hop).
///
/// Loop 29 (E7 P2-1): the rewrite happens ONLY when the TCP peer is
/// a trusted proxy named by `TRUST_PROXY` (see
/// `config::TrustProxy`). The previous unconditional loopback trust
/// let any non-Cloudflare ingress rotate `CF-Connecting-IP` /
/// `X-Forwarded-For` per request and mint a fresh rate-limit /
/// auth-lockout IP bucket on demand. The safe default (env unset)
/// trusts nobody: forwarded headers are ignored and buckets key on
/// the TCP peer. Production behind the Cloudflare tunnel sets
/// `TRUST_PROXY=loopback` (cloudflared + the frontend proxy are
/// both local hops) — and must keep :3000/:3001 unreachable except
/// through the tunnel, since only the Cloudflare edge overwrites
/// `CF-Connecting-IP`. When there is no usable header, the peer IP
/// is kept as-is.
async fn trusted_proxy_ip(
    State(trust): State<TrustProxy>,
    mut req: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    if let Some(peer) = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0)
    {
        if trust.is_trusted(peer.ip()) {
            if let Some(real_ip) = forwarded_client_ip(req.headers()) {
                req.extensions_mut()
                    .insert(ConnectInfo(SocketAddr::new(real_ip, peer.port())));
            }
        }
    }
    next.run(req).await
}

/// Admin authz BEFORE body/query validation (Loop 43, E7 P3).
/// Every admin handler checks `require_role(&["admin"])` first
/// in its body — but Axum runs the `Json<T>` extractor before
/// the handler, so a buyer sending `{}` to an admin write got
/// 422 "missing required field: name/role/status/…" instead of
/// 403, leaking the required-field names and breaking the
/// 401/403-first contract every other surface keeps. This
/// guard runs inside the CORS route layer (so its 401/403
/// still carry the CORS grant) and before routing extractors:
/// any non-OPTIONS request under `/api/v1/admin/` or
/// `/api/v1/seller/admin/` (KYC review) must authenticate as
/// an admin — guest 401, buyer/seller 403, no field leak —
/// whatever the body or query contains. OPTIONS is exempt so
/// CORS preflight still answers. Handlers keep their own
/// in-body role check as defense in depth; this layer only
/// moves the same decision earlier. It also covers future
/// admin routes by prefix, so a new admin write cannot
/// reintroduce the extractor-order hole.
async fn admin_authz_guard(
    State(state): State<AppState>,
    req: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    let path = req.uri().path();
    let is_admin_path = path == "/api/v1/admin"
        || path.starts_with("/api/v1/admin/")
        || path == "/api/v1/seller/admin"
        || path.starts_with("/api/v1/seller/admin/");
    if !is_admin_path || *req.method() == axum::http::Method::OPTIONS {
        return next.run(req).await;
    }
    let (mut parts, body) = req.into_parts();
    let auth = match nook_backend::auth::AuthUser::from_request_parts(&mut parts, &state).await {
        Ok(auth) => auth,
        Err(err) => return err.into_response(),
    };
    if let Err(err) = nook_backend::auth::require_role(&auth, &["admin"]) {
        return err.into_response();
    }
    next.run(axum::http::Request::from_parts(parts, body)).await
}

/// HEAD `Content-Length` parity (Loop 43, E7 P3): a HEAD
/// response must carry the same headers a GET would, body
/// excluded — BE HEAD omitted `Content-Length` where the FE
/// proxy added it (products 766, departments 53043), so a
/// client could not learn the size without downloading it.
/// Buffer the (already in-memory) body, stamp its length when
/// absent, and return headers only. 304 keeps its body-less
/// framing untouched. Layered outside `response_policy` so a
/// Bangla error rewrite is measured at its final length.
async fn head_content_length(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    let is_head = *req.method() == axum::http::Method::HEAD;
    let res = next.run(req).await;
    if !is_head || res.status() == StatusCode::NOT_MODIFIED {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let bytes = axum::body::to_bytes(body, usize::MAX)
        .await
        .unwrap_or_default();
    if !parts.headers.contains_key(header::CONTENT_LENGTH) {
        if let Ok(value) = HeaderValue::from_str(&bytes.len().to_string()) {
            parts.headers.insert(header::CONTENT_LENGTH, value);
        }
    }
    Response::from_parts(parts, axum::body::Body::empty())
}

/// Account-fix 2026-12-09: minimal request log to stdout (the
/// watchdog redirects it to /tmp/nook-backend.log) — method, path,
/// status, wall ms, resolved client IP. No query string (draft /
/// reset tokens ride there), no bodies, no headers, no secrets.
/// Probe paths are skipped: the watchdog polls them every 2 minutes and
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
    if !is_probe_path(&path) {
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
    // Loop 30 (P2): our own pagination guard's wording is safe
    // and specific — pass it through instead of the generic line.
    // Longest first: "per_page must…" contains "page must…".
    for marker in [
        "per_page must be at least 1",
        "page must be at least 1",
        "limit must be at least 1",
    ] {
        if raw.contains(marker) {
            return marker.to_string();
        }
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
/// Loop 48 (E7 P3-9): carry a rebuilt response's original
/// headers over (CORS grant, security headers, `Vary`, …),
/// minus the ones describing the old body (`Content-Length`,
/// `Content-Type`, `ETag` — the envelope body differs). The
/// rejection/405 rebuilds used to drop everything, which is
/// how extractor 400s lost the ACAO + expose-headers the
/// CorsLayer had stamped while handler errors kept theirs.
fn carry_headers(from: &HeaderMap, out: &mut Response) {
    for (name, value) in from.iter() {
        if matches!(
            *name,
            header::CONTENT_LENGTH | header::CONTENT_TYPE | header::ETAG
        ) {
            continue;
        }
        out.headers_mut().append(name.clone(), value.clone());
    }
}

async fn method_not_allowed_response(res: Response) -> Response {
    let allow = res.headers().get(header::ALLOW).cloned();
    let original_headers = res.headers().clone();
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
    carry_headers(&original_headers, &mut out);
    if let Some(allow) = allow {
        out.headers_mut().insert(header::ALLOW, allow);
    }
    out.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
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
    let original_headers = res.headers().clone();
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
    let mut out = (
        status,
        Json(json!({ "error": { "code": code, "message": message } })),
    )
        .into_response();
    // Loop 48 (E7 P3-9): keep the CORS grant / security
    // headers the inner layers stamped (see `carry_headers`).
    carry_headers(&original_headers, &mut out);
    out
}

/// Loop 28 (E7 P3-3): responses that carry credentials or account
/// data must never be stored by any cache. That is every
/// `/api/v1/auth/*` response (login/register/refresh bodies carry a
/// JWT, `/me` carries the profile, errors included), the seller
/// register response (also mints a token), and ANY response to a
/// request that presented an `Authorization` header. The old stack
/// sent no Cache-Control from the backend at all (the FE proxy
/// stamped `no-cache` — storable, revalidate-only). Public catalogue
/// reads keep their ETag/`no-cache` policy untouched.
fn needs_no_store(path: &str, has_authorization: bool) -> bool {
    has_authorization
        || path == "/api/v1/auth"
        || path.starts_with("/api/v1/auth/")
        || path == "/api/v1/seller/register"
}

/// Loop 28 (E7 P3-5): does `Accept-Language` prefer Bangla? Highest
/// q wins; `bn`, `bn-BD`, … count, `bn;q=0` does not, and a higher-q
/// other language beats a lower-q bn.
fn prefers_bangla(headers: &HeaderMap) -> bool {
    let Some(raw) = headers
        .get(header::ACCEPT_LANGUAGE)
        .and_then(|v| v.to_str().ok())
    else {
        return false;
    };
    let mut best: Option<(f32, bool)> = None;
    for part in raw.split(',') {
        let mut bits = part.split(';');
        let tag = bits.next().unwrap_or("").trim().to_ascii_lowercase();
        if tag.is_empty() || tag == "*" {
            continue;
        }
        let mut q = 1.0f32;
        for param in bits {
            if let Some(v) = param.trim().strip_prefix("q=") {
                q = v.parse().unwrap_or(0.0);
            }
        }
        if q <= 0.0 {
            continue;
        }
        let is_bn = tag == "bn" || tag.starts_with("bn-");
        if best.is_none_or(|(bq, _)| q > bq) {
            best = Some((q, is_bn));
        }
    }
    best.is_some_and(|(_, is_bn)| is_bn)
}

/// Bangla rendering of an error envelope message (Loop 28, E7
/// P3-5). Additive by design: the English `message` is NEVER
/// replaced, because the frontend mappers key on it
/// (`auth.js` AUTH_ERRORS, `api.js` CREDENTIAL_401_RE distinguishing
/// a wrong-current-password 401 from a dead session, suite/seller
/// server-error maps) and browsers send `Accept-Language` from the
/// OS locale, not the UI language — swapping `message` would break
/// those paths for bn-locale browsers in EN UI mode. API consumers
/// that ask for bn get `error.message_bn` alongside.
fn bangla_error_message(code: &str, message: &str) -> String {
    // Strip an ApiError Display prefix ("bad request: …") if
    // one is present — wire messages are bare since Loop 45,
    // this stays as a defensive no-op for any prefixed text.
    let bare = [
        "bad request: ",
        "unauthorized: ",
        "forbidden: ",
        "not found: ",
        "conflict: ",
        "too many requests: ",
        "method not allowed: ",
        "internal error: ",
    ]
    .iter()
    .find_map(|prefix| message.strip_prefix(prefix))
    .unwrap_or(message)
    .trim();
    let lower = bare.to_ascii_lowercase();
    let exact = match lower.as_str() {
        "route not found" | "not found" | "record not found" => Some("পাওয়া যায়নি।"),
        "invalid token" => Some("সেশনের মেয়াদ শেষ হয়েছে — অনুগ্রহ করে আবার সাইন ইন করুন।"),
        "missing or malformed authorization header" => {
            Some("সাইন ইন করা প্রয়োজন। অনুগ্রহ করে সাইন ইন করুন।")
        }
        "user no longer exists" => Some("অ্যাকাউন্টটি আর নেই।"),
        "invalid email or password" => Some("ভুল ইমেইল বা পাসওয়ার্ড।"),
        "current password is incorrect" => Some("বর্তমান পাসওয়ার্ডটি ভুল — আবার চেষ্টা করুন।"),
        "invalid email address" | "account email is invalid" => Some("সঠিক ইমেইল ঠিকানা লিখুন।"),
        "too many failed attempts; try again later" => {
            Some("অনেকবার ব্যর্থ চেষ্টা হয়েছে; পরে আবার চেষ্টা করুন।")
        }
        "too many requests; try again later" => Some("অনেক বেশি অনুরোধ হয়েছে; পরে আবার চেষ্টা করুন।"),
        "too many reset attempts; try again later" => {
            Some("অনেকবার রিসেটের চেষ্টা হয়েছে; পরে আবার চেষ্টা করুন।")
        }
        "too many uploads in progress; try again in a few seconds" => {
            Some("একসঙ্গে অনেক আপলোড চলছে; কয়েক সেকেন্ড পর আবার চেষ্টা করুন।")
        }
        "internal error" => Some("অভ্যন্তরীণ ত্রুটি হয়েছে। আবার চেষ্টা করুন।"),
        "invalid query parameter" => Some("অনুরোধের প্যারামিটার সঠিক নয়।"),
        "invalid request" => Some("অনুরোধটি সঠিক নয়।"),
        "request body is not valid json" | "request body is not valid" => {
            Some("অনুরোধের তথ্য সঠিক নয়।")
        }
        "request must use content-type: application/json" => {
            Some("অনুরোধে Content-Type: application/json থাকতে হবে।")
        }
        "unsupported media type" => Some("এই ধরনের ফাইল/তথ্য সমর্থিত নয়।"),
        "request body too large" | "payload too large" => Some("অনুরোধটি অনেক বড়।"),
        "this method is not supported on this route" | "method not allowed" => {
            Some("এই পদ্ধতিতে অনুরোধ করা যাবে না।")
        }
        "name must not be empty" => Some("নাম খালি রাখা যাবে না।"),
        "an account with this email already exists. sign in instead."
        | "could not create the account with the provided details."
        | "a record with that unique value already exists" => {
            Some("এই ইমেইলে ইতিমধ্যে অ্যাকাউন্ট আছে। সাইন ইন করুন।")
        }
        _ => None,
    };
    if let Some(bn) = exact {
        return bn.to_string();
    }
    // Parameterised messages: keep the useful identifier, translate
    // the frame.
    if let Some(field) = bare.strip_prefix("missing required field: ") {
        return format!("প্রয়োজনীয় তথ্য দেওয়া হয়নি: {field}");
    }
    if let Some(field) = bare.strip_prefix("unknown field: ") {
        return format!("অজানা তথ্য দেওয়া হয়েছে: {field}");
    }
    // Loop 54 (E7 P3-3): named-field query errors keep the
    // field name in Bangla too.
    if let Some(field) = bare
        .strip_prefix("invalid query parameter '")
        .and_then(|rest| rest.split('\'').next())
    {
        return format!("অনুরোধের '{field}' প্যারামিটারটি সঠিক নয়।");
    }
    if let Some(field) = bare
        .strip_prefix("duplicate query parameter '")
        .and_then(|rest| rest.split('\'').next())
    {
        return format!("অনুরোধের '{field}' প্যারামিটারটি একবারের বেশি দেওয়া হয়েছে।");
    }
    if lower.starts_with("unknown sort") {
        return "সাজানোর ধরনটি সঠিক নয়।".to_string();
    }
    if lower.starts_with("unknown ") && lower.contains("status") {
        return "অবস্থাটি সঠিক নয়।".to_string();
    }
    if lower.starts_with("unknown choice")
        || lower.starts_with("unknown free_shipping")
        || lower.starts_with("unknown in_stock")
    {
        return "ফিল্টারের মান সঠিক নয়।".to_string();
    }
    // Loop 29 (E7 P3-8): strict numeric range params.
    if lower.starts_with("invalid min_price")
        || lower.starts_with("invalid max_price")
        || lower.starts_with("invalid price range")
    {
        return "দামের সীমা সঠিক নয়।".to_string();
    }
    if lower.starts_with("invalid rating") || lower.starts_with("invalid min_rating") {
        return "রেটিংয়ের মান সঠিক নয় (০ থেকে ৫-এর মধ্যে হতে হবে)।".to_string();
    }
    if lower.contains("not found") {
        return "পাওয়া যায়নি।".to_string();
    }
    // Fallback by stable code — the English `message` beside it
    // keeps the specific detail.
    match code {
        "bad_request" | "unprocessable_entity" => "অনুরোধটি সঠিক নয়।",
        "unauthorized" => "সাইন ইন করা প্রয়োজন। অনুগ্রহ করে সাইন ইন করুন।",
        "forbidden" => "এটি করার অনুমতি আপনার নেই।",
        "not_found" => "পাওয়া যায়নি।",
        "conflict" => "এটি ইতিমধ্যে বিদ্যমান।",
        "too_many_requests" => "অনেক বেশি অনুরোধ হয়েছে; পরে আবার চেষ্টা করুন।",
        "method_not_allowed" => "এই পদ্ধতিতে অনুরোধ করা যাবে না।",
        "payload_too_large" => "অনুরোধটি অনেক বড়।",
        "unsupported_media_type" => "এই ধরনের ফাইল/তথ্য সমর্থিত নয়।",
        _ => "কিছু ভুল হয়েছে — অনুগ্রহ করে আবার চেষ্টা করুন।",
    }
    .to_string()
}

/// Merge tokens into a `Vary` header without duplicating existing
/// ones (case-insensitive). Creates the header when absent.
fn merge_vary(headers: &mut HeaderMap, tokens: &[&str]) {
    let existing = headers
        .get(header::VARY)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let mut parts: Vec<String> = existing
        .as_deref()
        .map(|v| {
            v.split(',')
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    for token in tokens {
        if !parts.iter().any(|p| p.eq_ignore_ascii_case(token)) {
            parts.push((*token).to_string());
        }
    }
    if let Ok(value) = HeaderValue::from_str(&parts.join(", ")) {
        headers.insert(header::VARY, value);
    }
}

/// Loop 28 response policy (E7 P3-3 + P3-5): stamp
/// `Cache-Control: no-store` on auth/credentialed responses (see
/// [`needs_no_store`]) and, when the client prefers Bangla, add
/// `error.message_bn` to JSON error envelopes (see
/// [`bangla_error_message`] for why `message` itself is untouched).
/// Layered just inside `server_timing` so it wraps the rate
/// limiters, the rejection envelope and the ETag layer — every
/// error shape the stack can produce passes through here.
///
/// Loop 29 (E7 P3-1 + P3-3): this layer is also the guarantee of
/// last resort for headers the inner layers miss. Axum's
/// MethodRouter 405 bypasses the route layers (`security_headers`,
/// CORS, ETag), so a 405 used to ship with no CSP, no
/// X-Frame-Options, no Vary and no Cache-Control; and BE error
/// responses in general carried no Cache-Control, leaving heuristic
/// caching to intermediaries. Now every error response (405
/// included) gets `Cache-Control: no-store` and a merged
/// `Vary: Origin, Accept-Language` (error bodies vary by both:
/// CORS reflects Origin, `message_bn` follows Accept-Language), and
/// any response missing the security-header set gets it filled in
/// here — existing values (e.g. uploads' own CSP) are never
/// overwritten.
async fn response_policy(req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    // Loop 31 (P3-6): /health had no Cache-Control at all (the FE
    // mints no-cache for it, direct BE did not) — a liveness answer
    // must never be heuristically cached.
    let no_store = is_probe_path(req.uri().path())
        || needs_no_store(
            req.uri().path(),
            req.headers().contains_key(header::AUTHORIZATION),
        );
    let wants_bn = prefers_bangla(req.headers());
    let mut res = next.run(req).await;
    let status = res.status();
    let is_error = status.is_client_error() || status.is_server_error();
    if no_store {
        res.headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    } else if is_error {
        res.headers_mut()
            .entry(header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static("no-store"));
    }
    {
        let h = res.headers_mut();
        // Fill only what is missing: the normal stack stamps these
        // in `security_headers`; the 405 path never reaches it.
        h.entry(header::X_CONTENT_TYPE_OPTIONS)
            .or_insert(HeaderValue::from_static("nosniff"));
        h.entry(header::X_FRAME_OPTIONS)
            .or_insert(HeaderValue::from_static("DENY"));
        h.entry(header::REFERRER_POLICY)
            .or_insert(HeaderValue::from_static("strict-origin-when-cross-origin"));
        h.entry(header::CONTENT_SECURITY_POLICY)
            .or_insert(HeaderValue::from_static("default-src 'none'; sandbox"));
        // Loop 31 (P3-5): same fill-missing guarantee for the new
        // hardening headers (405 path bypasses security_headers).
        h.entry("permissions-policy")
            .or_insert(HeaderValue::from_static(
                "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
            ));
        h.entry("cross-origin-opener-policy")
            .or_insert(HeaderValue::from_static("same-origin"));
        // Loop 50 (E7 P3-2): HSTS fill-missing, same guarantee
        // (405/429 paths bypass security_headers).
        h.entry(header::STRICT_TRANSPORT_SECURITY)
            .or_insert(HeaderValue::from_static(HSTS_VALUE));
        if is_error {
            merge_vary(h, &["Origin", "Accept-Language"]);
        }
    }
    let is_json = res
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.starts_with("application/json"));
    if !wants_bn || !(status.is_client_error() || status.is_server_error()) || !is_json {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    // Error envelopes are a few hundred bytes; the cap only guards
    // against buffering something that is not an envelope at all.
    let bytes = match axum::body::to_bytes(body, 1024 * 1024).await {
        Ok(bytes) => bytes,
        Err(_) => {
            return (
                status,
                Json(json!({ "error": {
                    "code": "internal_error",
                    "message": "internal error",
                    "message_bn": bangla_error_message("internal_error", "internal error"),
                } })),
            )
                .into_response();
        }
    };
    let parsed = serde_json::from_slice::<serde_json::Value>(&bytes).ok();
    let Some(mut value) = parsed else {
        return Response::from_parts(parts, axum::body::Body::from(bytes));
    };
    let Some(error) = value.get_mut("error").and_then(|e| e.as_object_mut()) else {
        return Response::from_parts(parts, axum::body::Body::from(bytes));
    };
    let code = error
        .get("code")
        .and_then(|c| c.as_str())
        .unwrap_or("")
        .to_string();
    let message = error
        .get("message")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .to_string();
    error.insert(
        "message_bn".to_string(),
        json!(bangla_error_message(&code, &message)),
    );
    let out = serde_json::to_vec(&value).unwrap_or_else(|_| bytes.to_vec());
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.remove(header::ETAG);
    // The body now varies by Accept-Language; say so for any cache
    // that is allowed to store it (no-store responses included —
    // harmless, and correct if the policy ever relaxes). The error
    // branch above already merged it; this keeps the invariant
    // local to the body rewrite.
    merge_vary(&mut parts.headers, &["Accept-Language"]);
    Response::from_parts(parts, axum::body::Body::from(out))
}

/// Loop 54 (E7 P3-3): query-parameter guard — name the field,
/// accept Bangla digits where numeric.
///
/// Axum's `Query<T>` rejection body is the bare "Failed to
/// deserialize query string" with no field detail, so
/// `page=abc`, `page=1.5`, `min_price=1,000`, a duplicated
/// `q=shoe&q=watch` and every Bangla-digit value
/// (`page=২`, `min_price=১০০০`) all collapsed into the same
/// field-less 400 "invalid query parameter" — unactionable,
/// and hostile to exactly the Bangla-digit-typing clients
/// and shared links this API serves. This guard runs before
/// extraction (inside the admin-authz guard, so admin
/// 401/403 still precedes validation; inside CORS/security
/// so its 400 carries the same headers as handler errors):
///
/// - Bangla digits (০–৯) in a known numeric param are
///   rewritten to ASCII in the URI, so `page=২` pages like
///   `page=2` everywhere, not just on products.
/// - A type-invalid known numeric/bool param is a 400
///   NAMING the field and the expected type.
/// - A duplicated known single-value param is a 400 naming
///   the field. Multi-value params stay multi: `attr_*`
///   facets and tracking/share params (ignored everywhere).
/// - Empty values pass through (the Loop 50 empty=absent
///   contract), `page=0` passes to the existing named
///   "page must be at least 1" guard, unknown params pass
///   to each endpoint's strict unknown-param contract, and
///   the seller-draft read is exempt entirely (its uniform
///   404 oracle, Loop 54 E7 P3-4, must not become a 400).
fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' if i + 2 < bytes.len() => {
                let hex = |b: u8| match b {
                    b'0'..=b'9' => Some(b - b'0'),
                    b'a'..=b'f' => Some(b - b'a' + 10),
                    b'A'..=b'F' => Some(b - b'A' + 10),
                    _ => None,
                };
                match (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    (Some(hi), Some(lo)) => {
                        out.push(hi * 16 + lo);
                        i += 3;
                    }
                    _ => {
                        out.push(bytes[i]);
                        i += 1;
                    }
                }
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Bangla digits ০–৯ → ASCII; every other char untouched.
fn bangla_digits_to_ascii(value: &str) -> String {
    value
        .chars()
        .map(|c| match c {
            '\u{09e6}'..='\u{09ef}' => char::from_digit(c as u32 - 0x09e6, 10).unwrap_or(c),
            _ => c,
        })
        .collect()
}

async fn query_param_guard(mut req: axum::http::Request<axum::body::Body>, next: Next) -> Response {
    // Known single-value params (every typed query struct in
    // the API); duplicates of anything else are left to the
    // endpoint's own unknown-param contract.
    const SINGLE: &[&str] = &[
        "q",
        "category",
        "department",
        "sub",
        "brand",
        "store",
        "sort",
        "choice",
        "free_shipping",
        "in_stock",
        "status",
        "search",
        "from",
        "to",
        "lang",
        "ids",
        "variant_id",
        "email",
        "token",
        "role",
        "store_id",
        "action",
        "page",
        "per_page",
        "limit",
        "min_price",
        "max_price",
        "min_rating",
        "rating",
        "days",
        "deleted",
        "low_stock_only",
        "out_of_stock_only",
    ];
    let path = req.uri().path();
    if req.method() == axum::http::Method::OPTIONS
        || !path.starts_with("/api/v1/")
        || path == "/api/v1/seller/register/draft"
    {
        return next.run(req).await;
    }
    let Some(query) = req.uri().query().map(str::to_string) else {
        return next.run(req).await;
    };
    let mut seen: Vec<String> = Vec::new();
    let mut rewritten: Vec<String> = Vec::new();
    let mut changed = false;
    for pair in query.split('&') {
        if pair.is_empty() {
            rewritten.push(pair.to_string());
            continue;
        }
        let (raw_key, raw_value) = pair.split_once('=').unwrap_or((pair, ""));
        let key = percent_decode(raw_key);
        let value = percent_decode(raw_value);
        if nook_backend::models::is_tracking_query_param(&key) || key.starts_with("attr_") {
            rewritten.push(pair.to_string());
            continue;
        }
        if SINGLE.contains(&key.as_str()) {
            if seen.contains(&key) {
                return ApiError::BadRequest(format!(
                    "duplicate query parameter '{key}': expected at most one value"
                ))
                .into_response();
            }
            seen.push(key.clone());
        }
        // Type-check + Bangla-digit rewrite for known
        // numeric/bool params. Empty = absent (Loop 50).
        let trimmed = value.trim();
        let mut out_pair = pair.to_string();
        if !trimmed.is_empty() {
            let ascii = bangla_digits_to_ascii(trimmed);
            let invalid: Option<&str> = match key.as_str() {
                "page" | "per_page" | "limit" => ascii
                    .parse::<u32>()
                    .err()
                    .map(|_| "expected a whole number of at least 1"),
                "min_price" | "max_price" | "days" => ascii
                    .parse::<i64>()
                    .err()
                    .map(|_| "expected a whole number"),
                "min_rating" | "rating" => ascii.parse::<f64>().err().map(|_| "expected a number"),
                "deleted" | "low_stock_only" | "out_of_stock_only" => match trimmed {
                    "true" | "false" => None,
                    _ => Some("expected true or false"),
                },
                _ => None,
            };
            if let Some(expected) = invalid {
                return ApiError::BadRequest(format!(
                    "invalid query parameter '{key}': {expected}"
                ))
                .into_response();
            }
            if ascii != trimmed {
                // Valid after digit conversion (checked
                // above): the value is digits/sign/dot only,
                // safe to splice back unencoded.
                out_pair = format!("{raw_key}={ascii}");
                changed = true;
            }
        }
        rewritten.push(out_pair);
    }
    if changed {
        let mut parts = req.uri().clone().into_parts();
        let path_and_query = format!("{}?{}", path, rewritten.join("&"));
        if let Ok(pq) = path_and_query.parse() {
            parts.path_and_query = Some(pq);
            if let Ok(uri) = axum::http::Uri::from_parts(parts) {
                *req.uri_mut() = uri;
            }
        }
    }
    next.run(req).await
}

/// Affiliate program on/off + approval mode at registration
/// (2026-12-16). The signup handler itself lives in `slice_b4`;
/// this guard enforces `affiliate_program_controls` around it:
///
/// * enabled = 0: a NEW registration is refused with a clear 403.
///   A repeat signup from someone already registered is an
///   idempotent read of their existing record and still passes,
///   so existing affiliates are never locked out of their status.
/// * approval_mode = 'auto': a fresh registration is approved
///   immediately (the row slice_b4 just created as 'pending' is
///   flipped, and the response is patched to say so). KYC is
///   untouched: earning/withdrawal still need approved KYC
///   (CEO middle model). 'manual' leaves the row pending.
///
/// An absent/invalid token passes through untouched: the handler's
/// own auth extractor produces the 401.
async fn affiliate_signup_guard(
    State(state): State<AppState>,
    req: axum::http::Request<axum::body::Body>,
    next: Next,
) -> Response {
    if req.uri().path() != "/api/v1/affiliate/signup" || *req.method() != axum::http::Method::POST {
        return next.run(req).await;
    }
    let (mut parts, body) = req.into_parts();
    let auth = match nook_backend::auth::AuthUser::from_request_parts(&mut parts, &state).await {
        Ok(auth) => auth,
        Err(_) => return next.run(axum::http::Request::from_parts(parts, body)).await,
    };
    let req = axum::http::Request::from_parts(parts, body);
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM affiliates WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten();
    if existing.is_some() {
        return next.run(req).await;
    }
    let controls = match nook_backend::routes::affiliate::program_controls(&state.pool).await {
        Ok(c) => c,
        // Controls unreadable: do not invent a block; the
        // handler + DB remain the source of truth.
        Err(_) => return next.run(req).await,
    };
    if !controls.enabled {
        return ApiError::Forbidden(
            "the affiliate program is currently paused by admin, so new affiliate \
             registration is not open right now. Please try again later."
                .into(),
        )
        .into_response();
    }
    let res = next.run(req).await;
    if controls.approval_mode != "auto" || res.status() != StatusCode::CREATED {
        return res;
    }
    // Auto-approve the just-created pending row, then patch the
    // response so it never claims "pending manual approval".
    let flipped = sqlx::query(
        "UPDATE affiliates SET status = 'approved' \
         WHERE user_id = ? AND status = 'pending'",
    )
    .bind(&auth.user_id)
    .execute(&state.pool)
    .await;
    if !matches!(flipped, Ok(done) if done.rows_affected() == 1) {
        return res;
    }
    let (mut parts, body) = res.into_parts();
    let bytes = match axum::body::to_bytes(body, 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return Response::from_parts(parts, axum::body::Body::empty()),
    };
    let mut value: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or_else(|_| json!({}));
    if let Some(data) = value.get_mut("data").and_then(|d| d.as_object_mut()) {
        data.insert("status".into(), json!("approved"));
        data.insert("approval_mode".into(), json!("auto"));
        data.insert(
            "approval_note".into(),
            json!(
                "Auto-approved: your affiliate account is approved. KYC verification \
                 is still required before earning or withdrawing commission."
            ),
        );
    }
    let body = serde_json::to_vec(&value).unwrap_or_else(|_| bytes.to_vec());
    parts.headers.remove(header::CONTENT_LENGTH);
    parts.headers.remove(header::ETAG);
    Response::from_parts(parts, axum::body::Body::from(body))
}

fn build_router(state: AppState, config: &Config) -> Router {
    let cors = config.cors_layer();
    Router::new()
        .route("/health", get(health))
        .route("/health/", get(health))
        .route("/healthz", get(health))
        .route("/ready", get(ready))
        .route("/ready/", get(ready))
        .route("/readyz", get(ready))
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
        .merge(nook_backend::routes::affiliate::router())
        .merge(nook_backend::routes::affiliate_plus::router())
        .merge(nook_backend::routes::affiliate_studio::router())
        .merge(nook_backend::routes::admin::router())
        .merge(nook_backend::routes::gapfix::router())
        .merge(nook_backend::routes::contact::router())
        .merge(nook_backend::routes::deliveries::router())
        .merge(nook_backend::routes::ads::router())
        .merge(nook_backend::routes::chat::router())
        .fallback(fallback_404)
        // Loop 54 (E7 P3-3): named-field / Bangla-digit query
        // guard. Innermost layer, so the admin-authz guard
        // above it still answers 401/403 before validation
        // and CORS/security/response-policy still stamp its
        // 400s like any handler error.
        .layer(middleware::from_fn(query_param_guard))
        // Affiliate program controls at registration (2026-12-16):
        // enabled=0 blocks new signups, approval_mode=auto approves
        // a fresh signup (KYC still gates earning/withdrawal).
        .layer(middleware::from_fn_with_state(
            state.clone(),
            affiliate_signup_guard,
        ))
        // Loop 43 (E7 P3): admin authz before extractor
        // validation. Innermost layer, inside the CORS
        // route_layer below, so guard 401/403s carry the CORS
        // grant like handler 403s always did.
        .layer(middleware::from_fn_with_state(
            state.clone(),
            admin_authz_guard,
        ))
        // Council Loop 27 (E8 P3): strong body-hash ETag +
        // If-None-Match 304 for uploads and the catalogue
        // products/departments endpoints (see etag.rs). Innermost
        // layer, so the validator covers the handler's exact bytes;
        // outer layers (security headers, Server-Timing) still stamp
        // the 304.
        .layer(middleware::from_fn(nook_backend::etag::etag_middleware))
        // Loop 30 (P2): route_layer, NOT layer — a plain layer lets
        // tower-http answer preflights for ANY path, so OPTIONS
        // /api/v1/bogus returned a CORS 200 instead of the enveloped
        // 404. route_layer applies only to matched routes; the
        // fallback 404 (preflight or not) stays a 404. Loop 33: the fallback 404 /
        // 405 still get ACAO + expose-headers for allowlisted
        // origins from `cors_stamp_on_errors` below, so the error
        // envelope stays readable cross-origin.
        .route_layer(cors)
        .layer(middleware::from_fn(security_headers))
        .layer(middleware::from_fn(json_rejection_envelope))
        // Council Loop 1 (S-BE-2, F17): per-IP rate limit on public
        // read GETs. Runs AFTER trusted_proxy_ip (added below, so it
        // executes first) so the limiter keys on the real client IP
        // from X-Forwarded-For, not the loopback proxy.
        .layer(middleware::from_fn(
            nook_backend::ratelimit::read_rate_limit,
        ))
        // Loop 31 (P2-2) + Loop 33 (E7 P3-1): added after the
        // limiter so it wraps it — stamps ACAO + expose-headers
        // for allowlisted origins (the CORS route_layer is
        // inside the limiter and never sees limiter 429s, the
        // fallback 404, or axum's 405). Loop 48: every
        // non-preflight response, incl. extractor 400s.
        .layer(middleware::from_fn_with_state(
            config.cors_origins.clone(),
            cors_stamp_on_errors,
        ))
        // Account-fix 2026-12-09: request log. Added before
        // trusted_proxy_ip so it executes after it (layers run in
        // reverse) and logs the resolved client IP.
        .layer(middleware::from_fn(request_log))
        // FX4 (P0-2) + Loop 29 (E7 P2-1): resolve the real client
        // IP from CF-Connecting-IP / X-Forwarded-For, but ONLY from
        // a peer named by TRUST_PROXY (default: nobody; production
        // tunnel: loopback), before any handler extracts
        // ConnectInfo for rate limiting / audit logging.
        .layer(middleware::from_fn_with_state(
            config.trust_proxy.clone(),
            trusted_proxy_ip,
        ))
        // Loop 28 (E7 P3-3/P3-5): no-store on auth/credentialed
        // responses + additive `message_bn` on error envelopes for
        // Accept-Language: bn. Inside server_timing, outside
        // everything else, so 429s/rejections/fallback 404s are
        // covered too.
        .layer(middleware::from_fn(response_policy))
        // Loop 43 (E7 P3): HEAD Content-Length parity with GET.
        // Outside response_policy (final body length), inside
        // server_timing.
        .layer(middleware::from_fn(head_content_length))
        // Council Loop 4 (S-BE-1): Server-Timing on every response so
        // the council can split backend time from render time. Added
        // last, so it runs first (outermost) and measures the whole
        // stack below it.
        .layer(middleware::from_fn(server_timing))
        .with_state(state)
}

/// Operational note (Council Loop 9, E3-P3-2; updated Loop 27,
/// E8 P2): password hashing is Argon2id at the crate defaults
/// (m=19456 KiB, t=2, p=1) and now runs on Tokio's blocking pool
/// behind a bounded semaphore (`auth::hash_password_async` /
/// `verify_password_async`), never inline on an async worker. In a RELEASE build one
/// verify measures ~30–100 ms; in a DEBUG build the same verify
/// measures ~2.0–2.8 s on this host, and stretches past 12 s under
/// council-level CPU load — that, not any language-specific path, is
/// why a wrong-password error can appear to hang. Serve live traffic
/// from a release binary; do not lower the Argon2 cost to compensate
/// for a debug build.
/// P1 (2026-12-16 scan #16/#17): migration safety around
/// `db::connect_and_migrate` (the runner itself lives in `db.rs`).
///
/// Before migrating, this guard:
/// 1. Writes a `<db>.migrating` marker (pid + start epoch) beside the
///    DB file. `watchdog-live.sh` checks it and will NOT pkill/restart
///    the backend while a live, fresh (<30 min) marker exists — a slow
///    migration used to exceed the watchdog's ~36 s health window, get
///    killed mid-transaction, roll back, restart, and livelock.
/// 2. If the DB file already exists and embedded migrations are
///    pending (or the applied set cannot be determined), takes an
///    automatic pre-migration snapshot via `VACUUM INTO` to
///    `<db>.pre-migration-<UTC timestamp>-v<max pending>.bak` beside
///    the DB, keeping the oldest plus the newest 4 (pruned only
///    after a successful migration — P1 #17). Snapshot failure aborts startup
///    BEFORE any migration runs (fail safe); a missing/empty DB file
///    is a fresh install and needs no snapshot.
///
/// Rollback / restore: stop the backend, delete `<db>-wal`/`<db>-shm`,
/// copy the chosen `.pre-migration-*.bak` over `<db>`, then start the
/// binary version that matches that snapshot's schema (an older binary
/// against a newer DB dies with sqlx VersionMissing — restore the
/// snapshot, don't just downgrade the binary).
const MIGRATION_SNAPSHOTS_KEPT: usize = 5;

/// Filesystem path from a `sqlite:` URL, or `None` for in-memory /
/// unparseable URLs (nothing to snapshot or mark).
fn sqlite_db_path(database_url: &str) -> Option<std::path::PathBuf> {
    let rest = database_url
        .strip_prefix("sqlite://")
        .or_else(|| database_url.strip_prefix("sqlite:"))?;
    let path = rest.split('?').next().unwrap_or("");
    if path.is_empty() || path == ":memory:" {
        return None;
    }
    Some(std::path::PathBuf::from(path))
}

fn migrating_marker_path(db_path: &std::path::Path) -> std::path::PathBuf {
    let mut name = db_path.file_name().unwrap_or_default().to_os_string();
    name.push(".migrating");
    db_path.with_file_name(name)
}

fn snapshot_prefix(db_path: &std::path::Path) -> String {
    format!(
        "{}.pre-migration-",
        db_path.file_name().unwrap_or_default().to_string_lossy()
    )
}

/// Which snapshot file names to delete so the OLDEST snapshot
/// (the original pre-migration rollback point) plus the newest
/// `keep - 1` (by embedded timestamp, i.e. lexicographic)
/// survive. Scan P1 #17: pruning to newest-5 after EVERY
/// snapshot meant five failed restarts (each snapshotting the
/// same unmigrated DB) deleted the original rollback snapshot.
/// Keeping the oldest forever + pruning only after a SUCCESSFUL
/// migration (see `prune_migration_snapshots`, called from
/// `main` after `connect_and_migrate` returns Ok) closes both
/// halves: failed restarts never prune at all, and even a long
/// run of successful migrations never deletes the first
/// rollback point.
fn snapshots_to_prune(mut names: Vec<String>, keep: usize) -> Vec<String> {
    if keep == 0 || names.len() <= keep {
        return Vec::new();
    }
    names.sort();
    // Keep names[0] (oldest) and the newest keep-1; prune the
    // middle excess.
    let excess = names.len() - keep;
    names.into_iter().skip(1).take(excess).collect()
}

/// Delete excess pre-migration snapshots beside `db_path`.
/// ONLY called after migrations have applied successfully —
/// never from the snapshot path itself, so a boot loop against
/// a failing migration cannot prune away the rollback snapshot
/// it keeps re-taking (P1 #17).
fn prune_migration_snapshots(db_path: &std::path::Path) {
    let prefix = snapshot_prefix(db_path);
    let Some(dir) = db_path.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return;
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let names: Vec<String> = entries
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .filter(|n| n.starts_with(&prefix) && n.ends_with(".bak"))
        .collect();
    for name in snapshots_to_prune(names, MIGRATION_SNAPSHOTS_KEPT) {
        let _ = std::fs::remove_file(dir.join(&name));
    }
}

async fn vacuum_into(pool: &sqlx::SqlitePool, dest: &std::path::Path) -> anyhow::Result<()> {
    // VACUUM INTO takes a bound filename parameter in SQLite.
    sqlx::query("VACUUM INTO ?")
        .bind(dest.to_string_lossy().as_ref())
        .execute(pool)
        .await?;
    Ok(())
}

/// Write the migrating marker; returns its path for later removal.
/// Marker failure is a warning only — snapshot failure is the
/// fail-safe gate, and a missing marker just reverts to the old
/// watchdog behaviour.
fn write_migrating_marker(db_path: &std::path::Path) -> Option<std::path::PathBuf> {
    let marker = migrating_marker_path(db_path);
    let epoch = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let body = format!("pid={}\nstarted_epoch={epoch}\n", std::process::id());
    match std::fs::write(&marker, body) {
        Ok(()) => Some(marker),
        Err(e) => {
            tracing::warn!("could not write migrating marker {}: {e}", marker.display());
            None
        }
    }
}

/// Pre-migration guard (see block comment above). On `Ok`, returns the
/// marker path to remove after `connect_and_migrate` finishes; on
/// snapshot failure returns `Err` and startup must abort unmigrated.
async fn pre_migration_guard(database_url: &str) -> anyhow::Result<Option<std::path::PathBuf>> {
    let Some(db_path) = sqlite_db_path(database_url) else {
        return Ok(None);
    };
    let marker = write_migrating_marker(&db_path);
    let existing = std::fs::metadata(&db_path)
        .map(|m| m.is_file() && m.len() > 0)
        .unwrap_or(false);
    if !existing {
        tracing::info!(
            "fresh database at {} — no pre-migration snapshot needed",
            db_path.display()
        );
        return Ok(marker);
    }
    let guard = async {
        let options = sqlx::sqlite::SqliteConnectOptions::new()
            .filename(&db_path)
            .create_if_missing(false)
            .busy_timeout(std::time::Duration::from_secs(5));
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(options)
            .await?;
        let result = snapshot_if_pending(&pool, &db_path).await;
        pool.close().await;
        result
    }
    .await;
    if let Err(e) = guard {
        if let Some(marker) = &marker {
            let _ = std::fs::remove_file(marker);
        }
        return Err(anyhow::anyhow!(
            "pre-migration snapshot failed ({e:#}) — refusing to migrate without a rollback snapshot"
        ));
    }
    Ok(marker)
}

async fn snapshot_if_pending(
    pool: &sqlx::SqlitePool,
    db_path: &std::path::Path,
) -> anyhow::Result<()> {
    // Same embedded set db::connect_and_migrate will apply.
    let embedded: Vec<i64> = sqlx::migrate!("./migrations")
        .migrations
        .iter()
        .map(|m| m.version)
        .collect();
    let has_table: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='_sqlx_migrations'",
    )
    .fetch_optional(pool)
    .await?;
    let applied: Vec<i64> = if has_table.is_some() {
        // A failed (success=0) row means a previous migration died;
        // treat it as pending so we snapshot before retrying it.
        sqlx::query_scalar("SELECT version FROM _sqlx_migrations WHERE success = 1")
            .fetch_all(pool)
            .await?
    } else {
        Vec::new()
    };
    let pending: Vec<i64> = embedded
        .iter()
        .copied()
        .filter(|v| !applied.contains(v))
        .collect();
    if pending.is_empty() {
        tracing::info!("no pending migrations — no pre-migration snapshot needed");
        return Ok(());
    }
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let max_pending = pending.iter().max().copied().unwrap_or(0);
    let mut dest = db_path.with_file_name(format!(
        "{}{stamp}-v{max_pending}.bak",
        snapshot_prefix(db_path)
    ));
    if dest.exists() {
        // Same-second restart: never overwrite an earlier snapshot.
        dest = db_path.with_file_name(format!(
            "{}{stamp}-v{max_pending}-p{}.bak",
            snapshot_prefix(db_path),
            std::process::id()
        ));
    }
    vacuum_into(pool, &dest).await?;
    tracing::info!(
        "pre-migration snapshot: {} (pending migrations: {:?})",
        dest.display(),
        pending
    );
    // NO pruning here (P1 #17): this runs BEFORE the migration
    // whose success is not yet known, and a failing migration
    // restart-loop would snapshot + prune repeatedly until the
    // original rollback snapshot was gone. Pruning happens in
    // `main` after `connect_and_migrate` succeeds.
    Ok(())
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
    // Council Loop 27 (E8 P2): precompute the dummy Argon2 hash
    // before accepting traffic, so the first unknown-email login
    // after a restart does not pay hash-generation + verify (~2x)
    // as a one-shot account-enumeration timing tell.
    nook_backend::auth::prewarm_dummy_password_hash();
    // P1 #16/#17: migrating marker (watchdog must not kill us
    // mid-migration) + pre-migration snapshot before any pending
    // migration applies. Marker removed once migration finishes,
    // success or failure (watchdog backoff throttles repeat failures).
    let migrating_marker = pre_migration_guard(&config.database_url).await?;
    let pool = match db::connect_and_migrate(&config.database_url).await {
        Ok(pool) => pool,
        Err(e) => {
            if let Some(marker) = &migrating_marker {
                let _ = std::fs::remove_file(marker);
            }
            return Err(e.into());
        }
    };
    if let Some(marker) = &migrating_marker {
        let _ = std::fs::remove_file(marker);
    }
    // Migrations applied successfully: NOW it is safe to prune
    // excess pre-migration snapshots (P1 #17 — never prune on
    // the snapshot/failure path; oldest snapshot always kept).
    if let Some(db_path) = sqlite_db_path(&config.database_url) {
        prune_migration_snapshots(&db_path);
    }
    // Affiliate webhook delivery worker (2026-12-16): drains the
    // queued deliveries with backoff; see affiliate_studio.
    nook_backend::routes::affiliate_studio::spawn_webhook_worker(pool.clone());
    let state = AppState {
        pool,
        jwt_secret: config.jwt_secret.clone(),
    };
    let app = build_router(state, &config);
    let addr = format!("127.0.0.1:{}", config.port);
    let listener = tokio::net::TcpListener::bind(&addr).await?;
    tracing::info!("nook-backend listening on http://{addr}");
    // Loop 29 (E7 P2-1): make the forwarded-IP trust posture
    // visible in every startup log — "none" behind the tunnel means
    // TRUST_PROXY=loopback is missing from the launch env and all
    // clients share one rate-limit bucket.
    tracing::info!(
        "trusted proxy peers (TRUST_PROXY): {}",
        config.trust_proxy.describe()
    );
    // Admin OTP posture, visible every startup: enforced only when
    // the SMTP_* sender set is configured (see admin_otp). Each
    // code goes to the logging-in admin's own verified email.
    // P0-2 (2026-12-29): config self-check, loud at every startup.
    // A missing egress/OAuth/SMTP env must be visible here and in
    // /health, not discovered by a failed admin login.
    let cfg_health = nook_backend::config::config_health();
    if cfg_health.ok() {
        tracing::info!(
            "config self-check: OK (admin allowlist: {} entries)",
            cfg_health.admin_allowlist_count
        );
    } else {
        for name in &cfg_health.failed {
            tracing::error!("config self-check: MISSING/INVALID env {name}");
        }
        tracing::error!(
            "config self-check: DEGRADED — {} check(s) failed; OAuth/OTP may be broken",
            cfg_health.failed.len()
        );
    }
    if nook_backend::admin_otp::admin_otp_enforced() {
        tracing::info!("admin login OTP: ENFORCED (code emailed to admin's own email)");
    } else {
        tracing::warn!(
            "admin login OTP: NOT configured — SMTP_* incomplete, admin Google login is single-factor until they are set"
        );
    }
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

    /// Generic 200 stub for middleware tests (the real `health`
    /// handler needs `State<AppState>` since Loop 39 B2).
    async fn ok_stub() -> Json<serde_json::Value> {
        Json(json!({ "status": "ok" }))
    }

    #[test]
    fn sqlite_db_path_parsing() {
        assert_eq!(
            sqlite_db_path("sqlite://nook.db"),
            Some(std::path::PathBuf::from("nook.db"))
        );
        assert_eq!(
            sqlite_db_path("sqlite:///home/x/db/nook.db?mode=rwc"),
            Some(std::path::PathBuf::from("/home/x/db/nook.db"))
        );
        assert_eq!(sqlite_db_path("sqlite::memory:"), None);
        assert_eq!(sqlite_db_path("postgres://x"), None);
    }

    #[test]
    fn snapshot_prune_keeps_oldest_and_newest() {
        // P1 #17: the oldest (original rollback) snapshot is
        // never pruned; only the middle excess goes.
        let names: Vec<String> = (1..=7)
            .map(|i| format!("nook.db.pre-migration-2026121{i}-000000-v49.bak"))
            .collect();
        let pruned = snapshots_to_prune(names, 5);
        assert_eq!(pruned.len(), 2);
        assert!(pruned[0].contains("20261212"), "{pruned:?}");
        assert!(pruned[1].contains("20261213"), "{pruned:?}");
        assert!(snapshots_to_prune(vec!["a".into()], 5).is_empty());
        assert!(snapshots_to_prune(vec!["a".into(), "b".into()], 0).is_empty());
    }

    /// P1 #17: pending migrations on an existing DB produce a
    /// queryable snapshot beside it; marker is written and the
    /// snapshot carries the pre-migration data.
    #[tokio::test]
    async fn pre_migration_guard_snapshots_existing_db() {
        let dir = std::env::temp_dir().join(format!(
            "nook-premig-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("nook.db");
        let url = format!("sqlite://{}", db.display());
        // Existing DB with data but no _sqlx_migrations → all pending.
        let pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(&db)
                    .create_if_missing(true),
            )
            .await
            .unwrap();
        sqlx::query("CREATE TABLE t (v TEXT)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO t VALUES ('keep-me')")
            .execute(&pool)
            .await
            .unwrap();
        pool.close().await;

        let marker = pre_migration_guard(&url).await.unwrap();
        let marker = marker.expect("marker path returned");
        assert!(marker.exists(), "migrating marker written");
        let body = std::fs::read_to_string(&marker).unwrap();
        assert!(body.contains(&format!("pid={}", std::process::id())));

        let snaps: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .contains(".pre-migration-")
            })
            .collect();
        assert_eq!(snaps.len(), 1, "exactly one snapshot: {snaps:?}");
        let snap_pool = sqlx::sqlite::SqlitePoolOptions::new()
            .max_connections(1)
            .connect_with(
                sqlx::sqlite::SqliteConnectOptions::new()
                    .filename(&snaps[0])
                    .read_only(true),
            )
            .await
            .unwrap();
        let v: String = sqlx::query_scalar("SELECT v FROM t")
            .fetch_one(&snap_pool)
            .await
            .unwrap();
        assert_eq!(v, "keep-me");
        snap_pool.close().await;
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Fresh DB (no file): guard succeeds, writes marker, no snapshot.
    #[tokio::test]
    async fn pre_migration_guard_fresh_db_no_snapshot() {
        let dir = std::env::temp_dir().join(format!(
            "nook-premig-fresh-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("nook.db");
        let marker = pre_migration_guard(&format!("sqlite://{}", db.display()))
            .await
            .unwrap()
            .expect("marker path returned");
        assert!(marker.exists());
        let snaps = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .filter(|e| e.file_name().to_string_lossy().contains(".pre-migration-"))
            .count();
        assert_eq!(snaps, 0);
        std::fs::remove_dir_all(&dir).ok();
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
    async fn query_param_guard_names_field_and_accepts_bn_digits_l54() {
        // Loop 54 (E7 P3-3): type-invalid / duplicate params
        // name the field; Bangla digits rewrite to ASCII;
        // attr_*/tracking duplicates and the draft path pass.
        async fn echo_query(req: axum::http::Request<axum::body::Body>) -> String {
            req.uri().query().unwrap_or("").to_string()
        }
        let app = Router::new()
            .route("/api/v1/products", get(echo_query))
            .route("/api/v1/seller/register/draft", get(echo_query))
            .layer(middleware::from_fn(query_param_guard));
        let get_uri = |uri: &str| {
            let app = app.clone();
            let uri = uri.to_string();
            async move {
                let res = app
                    .oneshot(
                        axum::http::Request::builder()
                            .method("GET")
                            .uri(&uri)
                            .body(axum::body::Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                let status = res.status();
                let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                    .await
                    .unwrap();
                (status, String::from_utf8_lossy(&bytes).into_owned())
            }
        };
        // Bangla digits accepted where numeric (page=২,
        // per_page=৫, min_price=১০০০, rating=৪.৫).
        let (status, body) = get_uri(
            "/api/v1/products?page=%E0%A7%A8&per_page=%E0%A7%AB&min_price=%E0%A7%A7%E0%A7%A6%E0%A7%A6%E0%A7%A6&rating=%E0%A7%AA.5",
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body, "page=2&per_page=5&min_price=1000&rating=4.5");
        // Type-invalid names the field.
        for (uri, field) in [
            ("/api/v1/products?page=abc", "page"),
            ("/api/v1/products?page=1.5", "page"),
            ("/api/v1/products?page=-1", "page"),
            ("/api/v1/products?page=99999999999999999999", "page"),
            ("/api/v1/products?per_page=abc", "per_page"),
            ("/api/v1/products?min_price=1,000", "min_price"),
            ("/api/v1/products?min_price=1000.50", "min_price"),
            ("/api/v1/products?days=abc", "days"),
        ] {
            let (status, body) = get_uri(uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert!(
                body.contains(&format!("invalid query parameter '{field}'")),
                "{uri}: {body}"
            );
        }
        // Duplicates name the field; multi-value params pass.
        for (uri, field) in [
            ("/api/v1/products?page=1&page=2", "page"),
            ("/api/v1/products?q=shoe&q=watch", "q"),
            ("/api/v1/products?sort=a&sort=b", "sort"),
        ] {
            let (status, body) = get_uri(uri).await;
            assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
            assert!(
                body.contains(&format!("duplicate query parameter '{field}'")),
                "{uri}: {body}"
            );
        }
        for uri in [
            "/api/v1/products?attr_Color=Red&attr_Color=Blue",
            "/api/v1/products?utm_source=a&utm_source=b&spm=x&spm=y",
            "/api/v1/products?page=&min_price=",
            "/api/v1/products?page=0",
            "/api/v1/seller/register/draft?email=a&email=b",
        ] {
            let (status, body) = get_uri(uri).await;
            assert_eq!(status, StatusCode::OK, "{uri}: {body}");
        }
        // Bangla message keeps the field name.
        assert!(bangla_error_message(
            "bad_request",
            "invalid query parameter 'page': expected a whole number of at least 1"
        )
        .contains("page"));
        assert!(bangla_error_message(
            "bad_request",
            "duplicate query parameter 'q': expected at most one value"
        )
        .contains("'q'"));
    }

    #[tokio::test]
    async fn fallback_returns_enveloped_404() {
        let app = Router::new()
            .route("/t", get(ok_stub))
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
        // Loop 29 (E7 P2-1): the production posture, explicitly
        // opted in — TRUST_PROXY=loopback.
        let app = Router::new()
            .route("/t", get(echo_ip))
            .layer(middleware::from_fn_with_state(
                TrustProxy::loopback(),
                trusted_proxy_ip,
            ));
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
    async fn trusted_proxy_ip_default_trusts_nobody() {
        // Loop 29 (E7 P2-1): with TRUST_PROXY unset (the safe
        // default) even a loopback peer cannot speak for a
        // forwarded client — rotating CF-Connecting-IP / XFF must
        // not mint a fresh rate-limit bucket. This is the exact
        // spoof E7 demonstrated live against the old stack.
        use axum::extract::ConnectInfo;
        async fn echo_ip(ip: Option<ConnectInfo<SocketAddr>>) -> String {
            ip.map(|c| c.0.ip().to_string())
                .unwrap_or_else(|| "none".to_string())
        }
        let app = Router::new()
            .route("/t", get(echo_ip))
            .layer(middleware::from_fn_with_state(
                TrustProxy::none(),
                trusted_proxy_ip,
            ));
        for (name, value) in [
            ("cf-connecting-ip", "203.0.113.201"),
            ("x-forwarded-for", "203.0.113.202"),
        ] {
            let mut req = axum::http::Request::builder()
                .method("GET")
                .uri("/t")
                .header(name, value)
                .body(axum::body::Body::empty())
                .unwrap();
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from(([127, 0, 0, 1], 51234))));
            let res = app.clone().oneshot(req).await.unwrap();
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(String::from_utf8_lossy(&bytes), "127.0.0.1", "{name}");
        }
    }

    #[tokio::test]
    async fn server_timing_header_is_present() {
        // Council Loop 4 (S-BE-1): every response carries
        // `Server-Timing: app;dur=<ms>` so render profiling can split
        // backend time from browser time.
        let app = Router::new()
            .route("/t", get(ok_stub))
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

    #[test]
    fn prefers_bangla_parses_accept_language() {
        let h = |v: &str| {
            let mut headers = HeaderMap::new();
            headers.insert(header::ACCEPT_LANGUAGE, v.parse().unwrap());
            headers
        };
        assert!(prefers_bangla(&h("bn")));
        assert!(prefers_bangla(&h("bn-BD,bn;q=0.9,en;q=0.8")));
        assert!(prefers_bangla(&h("en;q=0.5,bn;q=0.9")));
        assert!(!prefers_bangla(&h("en-US,en;q=0.9,bn;q=0.8")));
        assert!(!prefers_bangla(&h("bn;q=0,en;q=0.5")));
        assert!(!prefers_bangla(&h("en")));
        assert!(!prefers_bangla(&HeaderMap::new()));
    }

    #[test]
    fn bangla_error_message_maps_known_and_falls_back_by_code() {
        assert_eq!(
            bangla_error_message("not_found", "route not found"),
            "পাওয়া যায়নি।"
        );
        assert_eq!(
            bangla_error_message("unauthorized", "invalid email or password"),
            "ভুল ইমেইল বা পাসওয়ার্ড।"
        );
        assert_eq!(
            bangla_error_message(
                "bad_request",
                "bad request: missing required field: country"
            ),
            "প্রয়োজনীয় তথ্য দেওয়া হয়নি: country"
        );
        // Unknown specific message: code-level Bangla, EN detail
        // stays in `message` beside it.
        assert_eq!(
            bangla_error_message("bad_request", "bad request: some new validation"),
            "অনুরোধটি সঠিক নয়।"
        );
    }

    #[tokio::test]
    async fn response_policy_no_store_and_message_bn() {
        // Loop 28 (E7 P3-3/P3-5): auth + credentialed responses are
        // no-store; bn error envelopes gain message_bn while the
        // English message the FE mappers key on is byte-unchanged.
        async fn ok() -> Json<serde_json::Value> {
            Json(json!({ "data": { "token": "x" } }))
        }
        async fn fail() -> Result<Json<serde_json::Value>, ApiError> {
            Err(ApiError::Unauthorized("invalid email or password".into()))
        }
        let app = Router::new()
            .route("/api/v1/auth/login", post(ok))
            .route("/api/v1/auth/me", get(fail))
            .route("/api/v1/products", get(ok))
            .layer(middleware::from_fn(response_policy));
        let req = |method: &str, uri: &str, auth: bool, lang: Option<&str>| {
            let mut b = axum::http::Request::builder().method(method).uri(uri);
            if auth {
                b = b.header(header::AUTHORIZATION, "Bearer test");
            }
            if let Some(lang) = lang {
                b = b.header(header::ACCEPT_LANGUAGE, lang);
            }
            b.body(axum::body::Body::empty()).unwrap()
        };
        // Auth path, no Authorization header yet (login): no-store.
        let res = app
            .clone()
            .oneshot(req("POST", "/api/v1/auth/login", false, None))
            .await
            .unwrap();
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        // Credentialed non-auth path: no-store.
        let res = app
            .clone()
            .oneshot(req("GET", "/api/v1/products", true, None))
            .await
            .unwrap();
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        // Public catalogue read: untouched (ETag layer owns it).
        let res = app
            .clone()
            .oneshot(req("GET", "/api/v1/products", false, None))
            .await
            .unwrap();
        assert!(!res.headers().contains_key(header::CACHE_CONTROL));
        // BN error: message_bn added, message unchanged, Vary set.
        let res = app
            .clone()
            .oneshot(req("GET", "/api/v1/auth/me", false, Some("bn-BD")))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        // Loop 29: error Vary merges Origin + Accept-Language.
        assert_eq!(
            res.headers().get(header::VARY).unwrap(),
            "Origin, Accept-Language"
        );
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "unauthorized");
        assert_eq!(v["error"]["message"], "invalid email or password");
        assert_eq!(v["error"]["message_bn"], "ভুল ইমেইল বা পাসওয়ার্ড।");
        // EN error: no message_bn, envelope byte-shape unchanged.
        let res = app
            .oneshot(req("GET", "/api/v1/auth/me", false, Some("en")))
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(v["error"].get("message_bn").is_none());
    }

    #[tokio::test]
    async fn error_and_405_responses_carry_full_header_set() {
        // Loop 29 (E7 P3-1 + P3-3): axum's MethodRouter 405
        // bypasses the route layers, so it shipped with no CSP /
        // X-Frame-Options / Vary / Cache-Control, and BE errors in
        // general had no Cache-Control. Drive the same layer order
        // as build_router (security inside, response_policy
        // outside) and assert the guarantee holds for both.
        let app = Router::new()
            .route("/t", get(ok_stub))
            .fallback(fallback_404)
            .layer(middleware::from_fn(security_headers))
            .layer(middleware::from_fn(json_rejection_envelope))
            .layer(middleware::from_fn(response_policy));
        let check = |res: &Response| {
            assert_eq!(
                res.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
                "default-src 'none'; sandbox"
            );
            assert_eq!(res.headers().get(header::X_FRAME_OPTIONS).unwrap(), "DENY");
            assert_eq!(
                res.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(),
                "nosniff"
            );
            // Loop 50 (E7 P3-2): HSTS present on error + 405 too.
            assert_eq!(
                res.headers()
                    .get(header::STRICT_TRANSPORT_SECURITY)
                    .unwrap(),
                "max-age=31536000; includeSubDomains"
            );
            assert_eq!(
                res.headers().get(header::CACHE_CONTROL).unwrap(),
                "no-store"
            );
            let vary = res
                .headers()
                .get(header::VARY)
                .unwrap()
                .to_str()
                .unwrap()
                .to_ascii_lowercase();
            assert!(vary.contains("origin"), "Vary={vary}");
            assert!(vary.contains("accept-language"), "Vary={vary}");
        };
        // 405: wrong method on a GET-only route.
        let res = app
            .clone()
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
        assert!(res.headers().contains_key(header::ALLOW));
        check(&res);
        // 404 fallback error: same header set.
        let res = app
            .clone()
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
        check(&res);
        // Success stays cacheable-policy-free here (ETag layer owns
        // catalogue reads; response_policy must not no-store a 200).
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
        assert!(!res.headers().contains_key(header::CACHE_CONTROL));
    }

    #[tokio::test]
    async fn unmatched_paths_share_bucket_and_429_carries_cors_grant() {
        // Loop 31 (P2-1 + P2-2): distinct bogus paths from one IP
        // draw down ONE __unmatched__ bucket (no per-path key
        // minting), and the resulting 429 carries ACAO +
        // expose-headers for an allowlisted Origin but nothing
        // for a bogus one. Drives the REAL build_router stack.
        // Fresh TEST-NET IPs so this never shares a bucket with
        // any other test in the process.
        use tower::ServiceExt;
        let dir =
            std::env::temp_dir().join(format!("nook-test-unmatched-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = Config {
            database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
            jwt_secret: "test-secret-test-secret-test-secret-0123456789".to_string(),
            port: 3001,
            cors_origins: nook_backend::config::parse_cors_origins(None),
            trust_proxy: TrustProxy::none(),
        };
        let pool = db::connect_and_migrate(&config.database_url)
            .await
            .expect("migrations must run");
        let state = AppState {
            pool,
            jwt_secret: config.jwt_secret.clone(),
        };
        let app = build_router(state, &config);
        let limit = nook_backend::ratelimit::limits::READ_GETS_PER_MIN;
        let req_for = |ip: [u8; 4], uri: String, origin: &'static str| {
            let mut req = axum::http::Request::builder()
                .method("GET")
                .uri(uri)
                .header(header::ORIGIN, origin)
                .body(axum::body::Body::empty())
                .unwrap();
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from((ip, 51234))));
            req
        };
        // Allowlisted origin: bogus paths decrement one bucket.
        let ip_ok = [203, 0, 113, 220];
        for (i, uri) in [
            "/api/v1/bogus-a",
            "/api/v1/bogus-b",
            "/api/v1/BOGUS-A",
            "/api/v1/deep/bogus/path",
        ]
        .iter()
        .enumerate()
        {
            let res = app
                .clone()
                .oneshot(req_for(
                    ip_ok,
                    uri.to_string(),
                    "https://nook.npcautomators.com",
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND, "{uri}");
            assert_eq!(
                res.headers()
                    .get("ratelimit-remaining")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                (limit - 1 - i as u32).to_string(),
                "{uri} must share the unmatched bucket"
            );
        }
        // Burn the rest of the unmatched allowance with rotating
        // bogus names, then the next bogus path is a 429 WITH the
        // CORS grant + exposed RateLimit/Retry-After headers.
        for i in 4..limit {
            let res = app
                .clone()
                .oneshot(req_for(
                    ip_ok,
                    format!("/api/v1/bogus-{i}"),
                    "https://nook.npcautomators.com",
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND);
        }
        let res = app
            .clone()
            .oneshot(req_for(
                ip_ok,
                "/api/v1/bogus-final".to_string(),
                "https://nook.npcautomators.com",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .expect("429 must carry ACAO for allowlisted origin")
                .to_str()
                .unwrap(),
            "https://nook.npcautomators.com"
        );
        let expose = res
            .headers()
            .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
            .expect("429 must expose ratelimit headers")
            .to_str()
            .unwrap()
            .to_ascii_lowercase();
        for name in nook_backend::config::CORS_EXPOSE_HEADERS {
            assert!(expose.contains(name), "429 expose missing {name}: {expose}");
        }
        assert!(res.headers().contains_key("retry-after"));
        // Matched endpoint for the same IP is a separate bucket:
        // still 200, with ACAO + expose + P3 hardening headers.
        let res = app
            .clone()
            .oneshot(req_for(
                ip_ok,
                "/api/v1/products".to_string(),
                "https://nook.npcautomators.com",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap(),
            (limit - 1).to_string()
        );
        assert!(res
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        assert!(res
            .headers()
            .contains_key(header::ACCESS_CONTROL_EXPOSE_HEADERS));
        assert!(res.headers().contains_key("permissions-policy"));
        assert_eq!(
            res.headers()
                .get("cross-origin-opener-policy")
                .unwrap()
                .to_str()
                .unwrap(),
            "same-origin"
        );
        // Loop 33 (E7 P3-1): fallback 404 + axum 405 carry ACAO
        // + expose (incl. `allow`) for an allowlisted origin,
        // and nothing for a bogus one.
        for (ip, origin, granted) in [
            ([203, 0, 113, 222], "https://nook.npcautomators.com", true),
            ([203, 0, 113, 223], "https://evil.example.com", false),
        ] {
            for (uri, status) in [
                ("/api/v1/bogus-l33", StatusCode::NOT_FOUND),
                ("/api/v1/auth/login", StatusCode::METHOD_NOT_ALLOWED),
            ] {
                let res = app
                    .clone()
                    .oneshot(req_for(ip, uri.to_string(), origin))
                    .await
                    .unwrap();
                assert_eq!(res.status(), status, "{uri}");
                if status == StatusCode::METHOD_NOT_ALLOWED {
                    assert!(res.headers().contains_key(header::ALLOW), "{uri}");
                }
                if granted {
                    assert_eq!(
                        res.headers()
                            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                            .expect("404/405 must carry ACAO for allowlisted origin")
                            .to_str()
                            .unwrap(),
                        origin,
                        "{uri}"
                    );
                    let expose = res
                        .headers()
                        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
                        .expect("404/405 must expose headers")
                        .to_str()
                        .unwrap()
                        .to_ascii_lowercase();
                    for name in nook_backend::config::CORS_EXPOSE_HEADERS {
                        assert!(expose.contains(name), "{uri} expose missing {name}");
                    }
                } else {
                    assert!(
                        !res.headers()
                            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
                        "{uri} bogus origin must get no ACAO"
                    );
                    assert!(
                        !res.headers()
                            .contains_key(header::ACCESS_CONTROL_EXPOSE_HEADERS),
                        "{uri} bogus origin must get no expose grant"
                    );
                }
            }
        }
        // Loop 46 (E7 carried nit): no Origin at all — the
        // fallback 404 / 405 carry expose-headers like matched
        // routes do (CorsLayer emits them unconditionally),
        // but no ACAO is minted without an allowlisted origin.
        for (uri, status) in [
            ("/api/v1/bogus-l46", StatusCode::NOT_FOUND),
            ("/api/v1/auth/login", StatusCode::METHOD_NOT_ALLOWED),
        ] {
            let mut req = axum::http::Request::builder()
                .method("GET")
                .uri(uri)
                .body(axum::body::Body::empty())
                .unwrap();
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from(([203, 0, 113, 226], 51234))));
            let res = app.clone().oneshot(req).await.unwrap();
            assert_eq!(res.status(), status, "{uri}");
            assert!(
                !res.headers()
                    .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
                "{uri} no-origin must get no ACAO"
            );
            let expose = res
                .headers()
                .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
                .expect("404/405 must expose headers even without Origin")
                .to_str()
                .unwrap()
                .to_ascii_lowercase();
            for name in nook_backend::config::CORS_EXPOSE_HEADERS {
                assert!(expose.contains(name), "{uri} expose missing {name}");
            }
        }
        // Loop 33 (E7 P3-5 + P3-6): coupons/public carries
        // Cache-Control: no-cache + ETag and answers 304 on
        // revalidation; its trailing-slash 404 drains the
        // unmatched bucket, not the real coupons/public bucket
        // (remaining 599 -> 598 on the 304 -> still 597 after
        // the slash 404, for a 600/min limit).
        let ip_coupons = [203, 0, 113, 224];
        let res = app
            .clone()
            .oneshot(req_for(
                ip_coupons,
                "/api/v1/coupons/public".to_string(),
                "https://nook.npcautomators.com",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-cache"
        );
        let etag = res
            .headers()
            .get(header::ETAG)
            .expect("coupons/public must carry an ETag")
            .to_str()
            .unwrap()
            .to_string();
        assert_eq!(
            res.headers().get("ratelimit-remaining").unwrap(),
            (limit - 1).to_string().as_str()
        );
        let mut req = req_for(
            ip_coupons,
            "/api/v1/coupons/public".to_string(),
            "https://nook.npcautomators.com",
        );
        req.headers_mut()
            .insert(header::IF_NONE_MATCH, etag.parse().unwrap());
        let res = app.clone().oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::NOT_MODIFIED);
        assert_eq!(res.headers().get(header::ETAG).unwrap(), etag.as_str());
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-cache"
        );
        assert_eq!(
            res.headers().get("ratelimit-remaining").unwrap(),
            (limit - 2).to_string().as_str()
        );
        let res = app
            .clone()
            .oneshot(req_for(
                ip_coupons,
                "/api/v1/coupons/public/".to_string(),
                "https://nook.npcautomators.com",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert_eq!(
            res.headers().get("ratelimit-remaining").unwrap(),
            (limit - 1).to_string().as_str(),
            "trailing-slash 404 must draw the unmatched bucket"
        );
        let res = app
            .clone()
            .oneshot(req_for(
                ip_coupons,
                "/api/v1/coupons/public".to_string(),
                "https://nook.npcautomators.com",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get("ratelimit-remaining").unwrap(),
            (limit - 3).to_string().as_str(),
            "trailing-slash 404 must not drain coupons/public"
        );
        // Bogus origin: exhaust its unmatched bucket, 429 gets
        // NO ACAO and NO expose grant.
        let ip_evil = [203, 0, 113, 221];
        for i in 0..limit {
            let res = app
                .clone()
                .oneshot(req_for(
                    ip_evil,
                    format!("/api/v1/evil-{i}"),
                    "https://evil.example.com",
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::NOT_FOUND);
        }
        let res = app
            .clone()
            .oneshot(req_for(
                ip_evil,
                "/api/v1/evil-final".to_string(),
                "https://evil.example.com",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(
            !res.headers()
                .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
            "bogus origin must get no ACAO on 429"
        );
        assert!(
            !res.headers()
                .contains_key(header::ACCESS_CONTROL_EXPOSE_HEADERS),
            "bogus origin must get no expose grant on 429"
        );
        // P3-6: /health carries Cache-Control: no-store.
        let res = app
            .oneshot(
                axum::http::Request::builder()
                    .method("GET")
                    .uri("/health")
                    .body(axum::body::Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers().get(header::CACHE_CONTROL).unwrap(),
            "no-store"
        );
        std::fs::remove_dir_all(&dir).ok();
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
            // Loop 29 (E7 P2-1): this test drives the production
            // posture — forwarded headers trusted from loopback.
            trust_proxy: TrustProxy::loopback(),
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
    async fn bogus_preflight_404s_and_valid_preflight_carries_max_age() {
        // Loop 30 (P2): OPTIONS on an unknown path must be the
        // enveloped 404, not a tower-http CORS 200; OPTIONS on a
        // real route from the prod origin is a 200 preflight with
        // Access-Control-Max-Age. Drives the REAL build_router.
        use tower::ServiceExt;
        let dir = std::env::temp_dir().join(format!("nook-test-cors-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = Config {
            database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
            jwt_secret: "x".repeat(32),
            port: 3001,
            cors_origins: nook_backend::config::parse_cors_origins(None),
            trust_proxy: TrustProxy::none(),
        };
        let pool = db::connect_and_migrate(&config.database_url)
            .await
            .expect("migrations must run");
        let state = AppState {
            pool,
            jwt_secret: config.jwt_secret.clone(),
        };
        let app = build_router(state, &config);
        let preflight = |uri: &str, method: &str| {
            axum::http::Request::builder()
                .method("OPTIONS")
                .uri(uri)
                .header(header::ORIGIN, "https://nook.npcautomators.com")
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, method)
                .body(axum::body::Body::empty())
                .unwrap()
        };
        // Valid route preflight: 200 + ACAO echo + Max-Age.
        let res = app
            .clone()
            .oneshot(preflight("/api/v1/products", "GET"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                .unwrap()
                .to_str()
                .unwrap(),
            "https://nook.npcautomators.com"
        );
        assert_eq!(
            res.headers()
                .get(header::ACCESS_CONTROL_MAX_AGE)
                .unwrap()
                .to_str()
                .unwrap(),
            "3600"
        );
        // Nested-router route preflight also works (route_layer
        // reaches merged/nested routes, not just top-level ones).
        let res = app
            .clone()
            .oneshot(preflight("/api/v1/auth/login", "POST"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(res
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        // Loop 49 (E7 P3): preflight grant is route-scoped for
        // allowlisted origins and undisclosed to the rest.
        let preflight_o = |uri: &str, method: &str, origin: &str| {
            axum::http::Request::builder()
                .method("OPTIONS")
                .uri(uri)
                .header(header::ORIGIN, origin)
                .header(header::ACCESS_CONTROL_REQUEST_METHOD, method)
                .header(
                    header::ACCESS_CONTROL_REQUEST_HEADERS,
                    "authorization,content-type",
                )
                .body(axum::body::Body::empty())
                .unwrap()
        };
        let header_str = |res: &Response, name: header::HeaderName| {
            res.headers()
                .get(name)
                .map(|v| v.to_str().unwrap().to_string())
        };
        // GET-only route: allow-methods is the route's list, not
        // the full GET,HEAD,POST,PUT,PATCH,DELETE.
        let res = app
            .clone()
            .oneshot(preflight_o(
                "/api/v1/products",
                "GET",
                "http://localhost:3000",
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            header_str(&res, header::ACCESS_CONTROL_ALLOW_METHODS).as_deref(),
            Some("GET,HEAD")
        );
        assert_eq!(
            header_str(&res, header::ACCESS_CONTROL_MAX_AGE).as_deref(),
            Some("3600")
        );
        // 127.0.0.1 dev origin is allowlisted (Loop 49) and real
        // write preflights keep working: auth login POST-only,
        // cart GET+HEAD+POST+DELETE.
        for (uri, method, want_methods) in [
            ("/api/v1/auth/login", "POST", "POST"),
            ("/api/v1/cart", "POST", "GET,HEAD,POST,DELETE"),
        ] {
            let res = app
                .clone()
                .oneshot(preflight_o(uri, method, "http://127.0.0.1:3000"))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{uri}");
            assert_eq!(
                header_str(&res, header::ACCESS_CONTROL_ALLOW_ORIGIN).as_deref(),
                Some("http://127.0.0.1:3000"),
                "{uri}"
            );
            assert_eq!(
                header_str(&res, header::ACCESS_CONTROL_ALLOW_METHODS).as_deref(),
                Some(want_methods),
                "{uri}"
            );
            let allow_headers = header_str(&res, header::ACCESS_CONTROL_ALLOW_HEADERS)
                .unwrap_or_default()
                .to_ascii_lowercase();
            assert!(
                allow_headers.contains("authorization") && allow_headers.contains("content-type"),
                "{uri} allow-headers: {allow_headers}"
            );
        }
        // Disallowed origin: no allow-methods/headers/max-age
        // disclosure (and no ACAO) on any route shape. Plain
        // `Allow` remains — axum stamps it outermost, after
        // middleware; it is not a CORS grant.
        for (uri, method) in [
            ("/api/v1/products", "GET"),
            ("/api/v1/auth/login", "POST"),
            ("/api/v1/cart", "POST"),
        ] {
            let res = app
                .clone()
                .oneshot(preflight_o(uri, method, "https://evil.example.com"))
                .await
                .unwrap();
            for name in [
                header::ACCESS_CONTROL_ALLOW_ORIGIN,
                header::ACCESS_CONTROL_ALLOW_METHODS,
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                header::ACCESS_CONTROL_MAX_AGE,
            ] {
                assert!(
                    !res.headers().contains_key(name.clone()),
                    "{uri} evil preflight must not disclose {name}"
                );
            }
        }
        // Bogus path preflight: enveloped 404, no CORS grant.
        let res = app
            .clone()
            .oneshot(preflight("/api/v1/bogus-xyz", "GET"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::NOT_FOUND);
        assert!(!res
            .headers()
            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN));
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "not_found");
        // Loop 30 (P2) on the same stack: page=0 and an unknown
        // query param are 400s, not silent page-1 / unfiltered 200s.
        for (uri, needle) in [
            ("/api/v1/products?page=0", "page must be at least 1"),
            ("/api/v1/products?per_page=0", "per_page must be at least 1"),
            ("/api/v1/products?limit=0", "limit must be at least 1"),
            (
                "/api/v1/products?bogus=1",
                "unknown query parameter 'bogus'",
            ),
            ("/api/v1/stores?page=0", "page must be at least 1"),
        ] {
            let res = app
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .method("GET")
                        .uri(uri)
                        .body(axum::body::Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{uri}");
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["error"]["code"], "bad_request", "{uri}");
            assert!(
                v["error"]["message"].as_str().unwrap().contains(needle),
                "{uri}: {}",
                v["error"]["message"]
            );
        }
        // Loop 48 (E7 P3-9): extractor/validation 400s carry
        // the same CORS grant as handler errors and 200s for an
        // allowlisted origin (they used to carry neither ACAO
        // nor expose-headers — the rejection rebuild discarded
        // them); a non-allowlisted origin gets neither, on any
        // of them.
        for (origin, granted) in [
            ("http://localhost:3000", true),
            ("https://evil.example.com", false),
        ] {
            for (uri, status) in [
                ("/api/v1/products?page=0", StatusCode::BAD_REQUEST),
                ("/api/v1/products?page=abc", StatusCode::BAD_REQUEST),
                ("/api/v1/products?per_page=0", StatusCode::BAD_REQUEST),
                ("/api/v1/products?q=a&q=b", StatusCode::BAD_REQUEST),
                ("/api/v1/products/facets?page=0", StatusCode::BAD_REQUEST),
                // Handler-raised error + plain 200 controls.
                ("/api/v1/products?sort=banana", StatusCode::BAD_REQUEST),
                ("/api/v1/products?per_page=1", StatusCode::OK),
            ] {
                let res = app
                    .clone()
                    .oneshot(
                        axum::http::Request::builder()
                            .method("GET")
                            .uri(uri)
                            .header(header::ORIGIN, origin)
                            .body(axum::body::Body::empty())
                            .unwrap(),
                    )
                    .await
                    .unwrap();
                assert_eq!(res.status(), status, "{uri} origin={origin}");
                if granted {
                    assert_eq!(
                        res.headers()
                            .get(header::ACCESS_CONTROL_ALLOW_ORIGIN)
                            .unwrap_or_else(|| panic!("{uri} must carry ACAO"))
                            .to_str()
                            .unwrap(),
                        origin,
                        "{uri}"
                    );
                    let expose = res
                        .headers()
                        .get(header::ACCESS_CONTROL_EXPOSE_HEADERS)
                        .unwrap_or_else(|| panic!("{uri} must expose headers"))
                        .to_str()
                        .unwrap()
                        .to_ascii_lowercase();
                    for name in nook_backend::config::CORS_EXPOSE_HEADERS {
                        assert!(expose.contains(name), "{uri} expose missing {name}");
                    }
                } else {
                    assert!(
                        !res.headers()
                            .contains_key(header::ACCESS_CONTROL_ALLOW_ORIGIN),
                        "{uri} evil origin must get no ACAO"
                    );
                    assert!(
                        !res.headers()
                            .contains_key(header::ACCESS_CONTROL_EXPOSE_HEADERS),
                        "{uri} evil origin must get no expose grant"
                    );
                }
            }
        }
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
            .route("/t", get(ok_stub))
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
            "this method is not supported on this route"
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
            .route("/t", get(ok_stub).post(already_json))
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

    #[tokio::test]
    async fn health_and_ready_check_db() {
        // Loop 39 (B2): /health keeps the watchdog shape
        // {"status":"ok"} but checks the DB; /ready is the readiness
        // JSON; /health/ is JSON, not HTML. Dead DB -> 503 both.
        let dir = std::env::temp_dir().join(format!("nook-test-probes-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let config = Config {
            database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
            jwt_secret: "test-secret".to_string(),
            port: 3001,
            cors_origins: vec!["http://localhost:3000".to_string()],
            trust_proxy: TrustProxy::loopback(),
        };
        let pool = db::connect_and_migrate(&config.database_url)
            .await
            .expect("migrations must run");
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: config.jwt_secret.clone(),
        };
        let app = build_router(state, &config);
        let get = |uri: &'static str| {
            axum::http::Request::builder()
                .method("GET")
                .uri(uri)
                .body(axum::body::Body::empty())
                .unwrap()
        };
        for (uri, status_field) in [
            ("/health", "ok"),
            ("/health/", "ok"),
            ("/healthz", "ok"),
            ("/ready", "ready"),
            ("/ready/", "ready"),
            ("/readyz", "ready"),
        ] {
            let res = app.clone().oneshot(get(uri)).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{uri}");
            assert_eq!(
                res.headers().get(header::CACHE_CONTROL).unwrap(),
                "no-store",
                "{uri}"
            );
            let ct = res
                .headers()
                .get(header::CONTENT_TYPE)
                .unwrap()
                .to_str()
                .unwrap()
                .to_string();
            assert!(ct.starts_with("application/json"), "{uri} ct {ct}");
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["status"], status_field, "{uri}");
            if uri.starts_with("/ready") {
                assert_eq!(v["db"], "ok", "{uri}");
            }
        }
        // Dead DB: both probes fail closed with 503 JSON.
        pool.close().await;
        for uri in ["/health", "/ready"] {
            let res = app.clone().oneshot(get(uri)).await.unwrap();
            assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE, "{uri}");
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["db"], "error", "{uri}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn admin_authz_before_validation_and_head_parity_l43() {
        // Loop 43 (E7 P3): buyer + {} on an admin write was 422
        // "missing required field" (Json extractor before the
        // in-handler role check); now guest 401 / buyer 403 with
        // no field leak, admin still reaches validation (422).
        // HEAD carries GET's Content-Length with an empty body.
        use tower::ServiceExt;
        let dir = std::env::temp_dir().join(format!("nook-test-l43-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let secret = "l43-test-secret-0123456789abcdef";
        let config = Config {
            database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
            jwt_secret: secret.to_string(),
            port: 3001,
            cors_origins: nook_backend::config::parse_cors_origins(None),
            trust_proxy: TrustProxy::none(),
        };
        let pool = db::connect_and_migrate(&config.database_url)
            .await
            .expect("migrations must run");
        for (id, email, role) in [
            ("l43-buyer", "l43-buyer@nook.test", "buyer"),
            ("l43-admin", "l43-admin@nook.test", "admin"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, 'x', 'L43', ?)",
            )
            .bind(id)
            .bind(email)
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
        }
        // Batch A: extractor re-checks admin eligibility per
        // request; grant the override a role-patch promotion
        // would write (env allowlist is unset in tests).
        {
            let mut conn = pool.acquire().await.unwrap();
            nook_backend::auth::set_admin_override_conn(
                &mut conn,
                "l43-admin@nook.test",
                "granted",
                None,
                Some("test"),
            )
            .await
            .unwrap();
        }
        let token = |id: &str, email: &str, role: &str| {
            nook_backend::auth::encode_token(id, email, role, secret, None).unwrap()
        };
        let buyer = token("l43-buyer", "l43-buyer@nook.test", "buyer");
        // Admin tokens are only honoured with the OTP-verified
        // scope claim (fail-closed second factor).
        let admin = nook_backend::auth::encode_token_scoped(
            "l43-admin",
            "l43-admin@nook.test",
            "admin",
            secret,
            None,
            0,
            None,
            Some(nook_backend::admin_otp::ADMIN_OTP_VERIFIED_SCOPE),
        )
        .unwrap();
        let state = AppState {
            pool,
            jwt_secret: secret.to_string(),
        };
        let app = build_router(state, &config);
        let ip = SocketAddr::from(([203, 0, 113, 244], 51234));
        let req_for = |method: &'static str, uri: &'static str, tok: Option<&str>| {
            let mut builder = axum::http::Request::builder()
                .method(method)
                .uri(uri)
                .header(header::CONTENT_TYPE, "application/json");
            if let Some(tok) = tok {
                builder = builder.header(header::AUTHORIZATION, format!("Bearer {tok}"));
            }
            let mut req = builder.body(axum::body::Body::from("{}")).unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        // Guest 401, buyer 403 (no required-field leak), on both
        // an admin.rs write and the seller-admin KYC write.
        for (method, uri) in [
            ("POST", "/api/v1/admin/categories"),
            ("PATCH", "/api/v1/admin/users/l43-buyer/role"),
            ("POST", "/api/v1/seller/admin/kyc/some-store/review"),
        ] {
            let res = app
                .clone()
                .oneshot(req_for(method, uri, None))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "guest {uri}");
            let res = app
                .clone()
                .oneshot(req_for(method, uri, Some(&buyer)))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::FORBIDDEN, "buyer {uri}");
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            let body = String::from_utf8_lossy(&bytes);
            assert!(
                !body.contains("missing required field"),
                "buyer {uri} leaked validation: {body}"
            );
        }
        // Admin reaches the handler: {} is the usual 422.
        let res = app
            .clone()
            .oneshot(req_for("POST", "/api/v1/admin/categories", Some(&admin)))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNPROCESSABLE_ENTITY);
        // HEAD parity: same Content-Length as GET, empty body.
        let get_res = app
            .clone()
            .oneshot(req_for("GET", "/api/v1/products?per_page=1", None))
            .await
            .unwrap();
        let get_len = get_res
            .headers()
            .get(header::CONTENT_LENGTH)
            .map(|v| v.to_str().unwrap().to_string());
        let get_bytes = axum::body::to_bytes(get_res.into_body(), usize::MAX)
            .await
            .unwrap();
        let head_res = app
            .oneshot(req_for("HEAD", "/api/v1/products?per_page=1", None))
            .await
            .unwrap();
        assert_eq!(head_res.status(), StatusCode::OK);
        assert_eq!(
            head_res
                .headers()
                .get(header::CONTENT_LENGTH)
                .map(|v| v.to_str().unwrap().to_string()),
            get_len.or_else(|| Some(get_bytes.len().to_string()))
        );
        let head_bytes = axum::body::to_bytes(head_res.into_body(), usize::MAX)
            .await
            .unwrap();
        assert!(head_bytes.is_empty());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn affiliate_signup_guard_program_off_and_auto_approve() {
        // Program controls at registration (2026-12-16), through
        // the real router: enabled=0 blocks a NEW signup (existing
        // record still readable), approval_mode=auto approves a
        // fresh signup at once, manual stays pending.
        use tower::ServiceExt;
        let dir = std::env::temp_dir().join(format!("nook-test-affguard-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let secret = "affguard-test-secret-0123456789abcdef";
        let config = Config {
            database_url: format!("sqlite://{}/test.db?mode=rwc", dir.display()),
            jwt_secret: secret.to_string(),
            port: 3001,
            cors_origins: nook_backend::config::parse_cors_origins(None),
            trust_proxy: TrustProxy::none(),
        };
        let pool = db::connect_and_migrate(&config.database_url)
            .await
            .expect("migrations must run");
        for id in ["guard-u1", "guard-u2", "guard-u3"] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'Guard', 'buyer')",
            )
            .bind(id)
            .bind(format!("{id}@nook.test"))
            .execute(&pool)
            .await
            .unwrap();
        }
        // Affiliate signup requires a verified email.
        for id in ["guard-u1", "guard-u2", "guard-u3"] {
            sqlx::query(
                "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
                 VALUES (?, ?, datetime('now'), 'test')",
            )
            .bind(id)
            .bind(format!("{id}@nook.test"))
            .execute(&pool)
            .await
            .unwrap();
        }
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: secret.to_string(),
        };
        let app = build_router(state, &config);
        let signup = |user: &'static str| {
            let token = nook_backend::auth::encode_token(
                user,
                &format!("{user}@nook.test"),
                "buyer",
                secret,
                None,
            )
            .unwrap();
            let mut req = axum::http::Request::builder()
                .method("POST")
                .uri("/api/v1/affiliate/signup")
                .header(header::CONTENT_TYPE, "application/json")
                .header(header::AUTHORIZATION, format!("Bearer {token}"))
                .body(axum::body::Body::from(
                    r#"{"name":"Guard User","email":"g@nook.test","channel":"Influencer"}"#,
                ))
                .unwrap();
            req.extensions_mut()
                .insert(ConnectInfo(SocketAddr::from(([203, 0, 113, 245], 51234))));
            req
        };
        let body_json = |res: Response| async move {
            let status = res.status();
            let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            (status, v)
        };

        // Manual (default): pending.
        let (status, v) = body_json(app.clone().oneshot(signup("guard-u1")).await.unwrap()).await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        assert_eq!(v["data"]["status"], "pending");

        // Program off: new signup refused, existing record passes.
        sqlx::query("UPDATE affiliate_program_controls SET enabled=0 WHERE id=1")
            .execute(&pool)
            .await
            .unwrap();
        let (status, v) = body_json(app.clone().oneshot(signup("guard-u2")).await.unwrap()).await;
        assert_eq!(status, StatusCode::FORBIDDEN, "{v}");
        assert!(
            v["error"]["message"].as_str().unwrap().contains("paused"),
            "{v}"
        );
        let (status, v) = body_json(app.clone().oneshot(signup("guard-u1")).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK, "existing record readable: {v}");
        assert_eq!(v["data"]["already_signed_up"], true);

        // Auto: fresh signup approved immediately, KYC note honest.
        sqlx::query(
            "UPDATE affiliate_program_controls SET enabled=1, approval_mode='auto' WHERE id=1",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (status, v) = body_json(app.clone().oneshot(signup("guard-u2")).await.unwrap()).await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        assert_eq!(v["data"]["status"], "approved");
        assert_eq!(v["data"]["approval_mode"], "auto");
        assert!(
            v["data"]["approval_note"].as_str().unwrap().contains("KYC"),
            "{v}"
        );
        let db_status: String =
            sqlx::query_scalar("SELECT status FROM affiliates WHERE user_id='guard-u2'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(db_status, "approved");
        // The earlier manual signup is untouched by auto mode.
        let db_status: String =
            sqlx::query_scalar("SELECT status FROM affiliates WHERE user_id='guard-u1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(db_status, "pending");

        // Public leaderboard route is wired and needs no auth.
        let mut req = axum::http::Request::builder()
            .method("GET")
            .uri("/api/v1/public/affiliate-leaderboard?period=week")
            .body(axum::body::Body::empty())
            .unwrap();
        req.extensions_mut()
            .insert(ConnectInfo(SocketAddr::from(([203, 0, 113, 245], 51234))));
        let (status, v) = body_json(app.clone().oneshot(req).await.unwrap()).await;
        assert_eq!(status, StatusCode::OK, "{v}");
        assert_eq!(v["data"]["period"], "week");
        std::fs::remove_dir_all(&dir).ok();
    }
}
