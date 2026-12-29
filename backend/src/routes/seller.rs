//! Seller API (`/api/v1/seller`).
//!
//! Mount (parent): `app.nest("/api/v1/seller", seller::router())` —
//! `router()` returns `axum::Router<crate::state::AppState>`.
//!
//! Auth: every endpoint except `POST /register` and the `/register/draft`
//! endpoints requires `Authorization: Bearer <token>` with role `seller`
//! or `admin` (see `crate::auth::AuthUser` / `require_role`). A seller may
//! ONLY touch their own store: every query is scoped by joining
//! `stores.owner_user_id = <auth user>`; touching another store's record
//! is 403, unknown ids are 404.
//!
//! Money is INTEGER BDT taka; the marketplace fee is 5% of an order's
//! GOODS total (`subtotal − discounts − coins`, shipping excluded), and
//! the fee reverses on refunded amounts (see
//! `crate::models::seller::net_for` — decided policy, user may overrule).
//!
//! Known limitations (honest, by design):
//! * Registration drafts are keyed by e-mail AND a backend-minted
//!   secret token (backend phase, F-01): the token is returned on
//!   first save and required on every later read/write; a wrong or
//!   missing token reads as 404. Password-like keys are stripped
//!   server-side, payloads are capped at 64 KB, drafts older than 30
//!   days are purged on read/write. There is still no out-of-band
//!   channel (no email service), so a magic-link flow is out of
//!   scope — the token lives in the registering browser's storage.
//! * New stores are created `active`, but publishing is gated on KYC:
//!   a store whose verification is not `approved` can only create
//!   `draft` products (see `KYC_GATE_MESSAGE`); the gate is at publish
//!   time, and review is via the admin `/admin/kyc` endpoints
//!   (migration 013).
//! * Withdrawals are DEMO ONLY — a `seller_withdrawals` row with status
//!   `pending`; no real money moves.
//! * Orders have no tracking-number column, so a tracking number supplied
//!   on a status change is recorded in `order_status_history.note`.
//!   (Slice B2 added `orders.carrier` / `orders.tracking_number`;
//!   the note is still written for the human-readable history.)
//! * The seeded DB has 0 orders / 0 disputes, so dashboard, finances and
//!   analytics honestly return zeros until orders exist.

use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::{header, StatusCode};
use axum::response::IntoResponse;
use axum::routing::{delete, get, patch, post};
use axum::{Json, Router};
use chrono::{Datelike, Utc};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{FromRow, Row, SqlitePool};
use std::net::SocketAddr;
use std::path::PathBuf;
use uuid::Uuid;

use crate::auth::{
    decode_token, encode_token_full, hash_password_async, require_role, verify_password_async,
    AuthUser, ROLE_SELLER,
};
use crate::error::{ApiError, Result};
use crate::models::seller::*;
use crate::models::{de_page, de_per_page, ApiResponse, ListCounts, Paginated, Pagination};
use crate::ratelimit::{
    check_rate_window, check_rate_window_n, check_seller_heavy_write, check_write_churn,
    limits::REGISTER_PER_HOUR,
};
use crate::state::AppState;
use crate::upload_gate::{
    try_acquire_image, try_acquire_kyc, with_upload_deadline, IMAGE_UPLOAD_DEADLINE,
    KYC_UPLOAD_DEADLINE,
};
use crate::uploads::{
    image_dimensions_ok, image_extension, image_extension_from_bytes, kyc_upload_path,
    mime_for_extension, mime_for_video_extension, remove_local_upload, strip_image_metadata,
    upload_path, upload_url, video_extension_from_bytes, KYC_UPLOAD_DIR, MAX_IMAGE_BYTES,
    MAX_VIDEO_BYTES, UPLOAD_DIR,
};

/// Reserved affiliate-coupon prefix (P1, 2026-12-16): `AFF-` codes
/// are system-issued only (affiliate_plus sync). Sellers may not
/// create, rename into, edit the discount terms of, or delete such
/// rows through seller endpoints — a seller-minted `AFF-SALE` at
/// 100% would otherwise be reusable forever and hijack affiliate
/// attribution. Case-insensitive, mirroring coupons.rs/orders.rs.
fn is_aff_code(code: &str) -> bool {
    code.trim().to_ascii_uppercase().starts_with("AFF-")
}

fn reject_aff_code(code: &str) -> Result<()> {
    if is_aff_code(code) {
        return Err(ApiError::BadRequest(
            "coupon codes starting with AFF- are reserved for affiliate coupons".into(),
        ));
    }
    Ok(())
}

/// Platform coupon switch (owner decision 2026-12-03, migration 055):
/// while `coupons_enabled` is OFF no NEW active seller coupon may be
/// minted — via POST /seller/coupons, the product-create coupon, or
/// reactivating a deactivated one — matching the orders-side rule
/// that coupons do not redeem while OFF. Deactivating or editing an
/// existing coupon stays allowed so sellers can always switch one
/// off. Reads the same helper orders.rs uses (missing row = OFF).
async fn require_coupons_enabled(pool: &SqlitePool) -> Result<()> {
    if super::orders::coupons_enabled(pool).await {
        Ok(())
    } else {
        Err(ApiError::Forbidden(
            "coupons are currently disabled on Nook; new seller coupons cannot be created".into(),
        ))
    }
}

use super::coins::grant_delivery_coins;
use super::notifications::notify;
use super::products::escape_like;
use crate::routes::auth::is_valid_email;

/// Loop 16 (BE-3, E8 P2): per-route-group request-body caps. The
/// seller router used to `DefaultBodyLimit::disable()` for EVERY
/// route so the two multipart uploads could exceed Axum 0.7's
/// 2 MiB default — which also left the unauthenticated JSON routes
/// (`/register`, `/register/draft`) buffering unbounded bodies
/// before the 64 KB draft cap was ever checked. Each group now
/// carries the smallest cap its legitimate payload needs; anything
/// larger is a framework 413 before the handler (or its JSON parse)
/// runs. The handler-level caps (64 KB draft, 5 MB image, 50 MB
/// video) are unchanged and still produce their own 400s for
/// bodies inside these envelopes.
const UNAUTH_JSON_BODY_LIMIT: usize = 256 * 1024;
/// Authenticated JSON: the largest legitimate shape is one product
/// (10 000-char description, 10 image URLs ≤ 2048 chars, 50
/// attributes) — a few hundred KB even fully \u-escaped. 1 MiB is
/// generous headroom and still bounds per-request memory.
const JSON_BODY_LIMIT: usize = 1024 * 1024;
/// Bulk import is the one JSON route whose legitimate payload is
/// genuinely large: 500 products/request. 8 MiB ≈ 16 KB/product
/// (the frontend CSV shape is < 1 KB/product); authenticated only.
const BULK_JSON_BODY_LIMIT: usize = 8 * 1024 * 1024;
/// Multipart envelopes: the file cap plus 1 MiB for multipart
/// framing and sibling fields (`kind`), so a genuine max-size file
/// reaches the handler and an oversize one still gets the
/// handler's own "too large (max …)" 400; only bodies beyond the
/// envelope 413. The envelope also bounds repeated `file` fields
/// and the `kind` text field in aggregate (E8 §12).
const KYC_UPLOAD_BODY_LIMIT: usize = MAX_VIDEO_BYTES + 1024 * 1024;
const PRODUCT_IMAGE_BODY_LIMIT: usize = MAX_IMAGE_BYTES + 1024 * 1024;

pub fn router() -> Router<AppState> {
    // Unauthenticated JSON — the tightest cap (draft data itself is
    // capped at 64 KB stored; 256 KiB allows \u-escaped Bangla).
    let unauth = Router::new()
        .route("/register", post(register))
        .route("/register/draft", post(save_draft).get(get_draft))
        .layer(DefaultBodyLimit::max(UNAUTH_JSON_BODY_LIMIT));
    // The two multipart uploads, each with its own envelope.
    let kyc_upload = Router::new()
        .route("/kyc/documents", post(upload_kyc_document))
        .layer(DefaultBodyLimit::max(KYC_UPLOAD_BODY_LIMIT));
    let image_upload = Router::new()
        .route("/products/:id/images", post(upload_product_image))
        .layer(DefaultBodyLimit::max(PRODUCT_IMAGE_BODY_LIMIT));
    let bulk = Router::new()
        .route("/products/bulk", post(bulk_products))
        // 058 CSV bulk import/update (raw CSV, JSON {csv} or
        // multipart file; same 8 MiB envelope as JSON bulk).
        .route("/products/bulk-import", post(bulk_import_csv))
        .route("/products/bulk-update", post(bulk_update_csv))
        .layer(DefaultBodyLimit::max(BULK_JSON_BODY_LIMIT));
    let json = Router::new()
        .route("/store", get(get_store).patch(update_store))
        .route("/me", get(get_me))
        .route("/kyc", get(get_kyc))
        .route("/kyc/documents/:id/file", get(serve_kyc_document))
        .route("/kyc/resubmit", post(resubmit_kyc))
        .route("/admin/kyc", get(list_kyc_admin))
        .route("/admin/kyc/:store_id", get(get_kyc_admin))
        .route("/admin/kyc/:store_id/review", post(review_kyc_admin))
        .route("/dashboard", get(get_dashboard))
        .route("/reviews", get(list_seller_reviews))
        .route("/qa", get(list_seller_qa))
        .route("/products", get(list_products).post(create_product))
        .route("/products/bulk-template", get(bulk_template_csv))
        .route("/products/:id/clone", post(clone_product))
        .route("/products/:id/resubmit", post(resubmit_product))
        .route("/diagnosis", get(list_diagnosis))
        .route(
            "/products/:id",
            get(get_product)
                .patch(update_product)
                .delete(delete_product),
        )
        .route("/inventory", get(list_inventory))
        .route("/inventory/:product_id", patch(update_inventory))
        .route(
            "/inventory/variants/:variant_id",
            patch(update_variant_stock),
        )
        .route("/orders", get(list_orders))
        .route("/orders/:id", get(get_order))
        .route("/orders/:id/status", patch(update_order_status))
        .route("/orders/:id/shipping", patch(update_order_shipping))
        .route("/disputes", get(list_disputes))
        .route("/returns", get(list_returns))
        .route("/disputes/:id", get(get_dispute))
        .route("/disputes/:id/reply", post(reply_dispute))
        .route("/disputes/:id/resolve", post(resolve_dispute))
        .route("/disputes/:id/escalate", post(escalate_dispute))
        .route("/disputes/:id/messages", get(dispute_messages))
        .route("/disputes/:id/counter-offer", post(counter_offer_dispute))
        .route("/finances", get(get_finances))
        .route("/finances/withdraw", post(withdraw))
        .route("/finances/withdrawals", get(list_withdrawals))
        .route("/finances/withdrawals/:id", delete(cancel_withdrawal))
        .route("/analytics", get(get_analytics))
        .route("/coupons", get(list_coupons).post(create_coupon))
        .route("/coupons/:id", patch(update_coupon).delete(delete_coupon))
        .layer(DefaultBodyLimit::max(JSON_BODY_LIMIT));
    unauth
        .merge(kyc_upload)
        .merge(image_upload)
        .merge(bulk)
        .merge(json)
}

/// Loop 16 (BE-3): map a multipart read error. When the route's
/// body envelope (`KYC_UPLOAD_BODY_LIMIT` /
/// `PRODUCT_IMAGE_BODY_LIMIT`) is exceeded mid-stream, Axum reports
/// it as a multipart error whose `status()` is 413 — surface that
/// as the handler's own "too large" 400 (the shape the frontend
/// already handles for oversize files; `ApiError` has no 413
/// variant) instead of a misleading "could not read".
fn multipart_err(
    e: axum::extract::multipart::MultipartError,
    too_large: &str,
    fallback: &str,
) -> ApiError {
    if e.status() == StatusCode::PAYLOAD_TOO_LARGE {
        ApiError::BadRequest(too_large.into())
    } else {
        ApiError::BadRequest(fallback.into())
    }
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

fn is_admin(user: &AuthUser) -> bool {
    user.role == "admin"
}

fn require_seller(user: &AuthUser) -> Result<()> {
    require_role(user, &["seller", "admin"])
}

/// The store id owned by this user, if any.
async fn own_store_id(pool: &SqlitePool, user: &AuthUser) -> Result<Option<String>> {
    let row = sqlx::query("SELECT id FROM stores WHERE owner_user_id = ?")
        .bind(&user.user_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.try_get("id").unwrap_or_default()))
}

/// Own store id, or 404 when this seller has no store yet.
async fn require_own_store(pool: &SqlitePool, user: &AuthUser) -> Result<String> {
    match own_store_id(pool, user).await? {
        Some(id) => Ok(id),
        None => Err(ApiError::NotFound(
            "no store registered for this account".into(),
        )),
    }
}

/// For list endpoints: seller → own store only; admin without a store
/// sees everything (`None` = unscoped).
async fn list_scope(pool: &SqlitePool, user: &AuthUser) -> Result<Option<String>> {
    if is_admin(user) {
        Ok(own_store_id(pool, user).await?)
    } else {
        Ok(Some(require_own_store(pool, user).await?))
    }
}

/// 404 unless the record's store is the seller's own (admins bypass).
/// Backend phase, F-03: a 403 confirmed to a rival seller that the
/// record exists and belongs to another store; the buyer side already
/// returns 404 for the same case, and so do KYC documents and IPR
/// reports — cross-store reads now match them.
fn check_store_ownership(
    user: &AuthUser,
    own: &Option<String>,
    record_store: &Option<String>,
) -> Result<()> {
    if is_admin(user) {
        return Ok(());
    }
    match (own.as_deref(), record_store.as_deref()) {
        (Some(o), Some(s)) if o == s => Ok(()),
        _ => Err(ApiError::NotFound("record not found".into())),
    }
}

/// Normalise an identity value for duplicate comparison: trim,
/// uppercase, drop spaces/hyphens (NID/tax ids are typed with both).
fn normalize_identity(value: Option<&str>) -> String {
    value
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase()
        .chars()
        .filter(|c| *c != ' ' && *c != '-')
        .collect()
}

/// Duplicate-identity guard (full-scan 2026-12-18, seller reg/KYC):
/// the same rep_id (legal-rep ID), tax_number, store phone or payout
/// account on two stores is the classic ban-evasion / payout-farming
/// shape — a suspended seller re-registers with a new e-mail and
/// slug but the same identity and money destination. Runs inside
/// the caller's BEGIN IMMEDIATE transaction so two parallel
/// registrations cannot both pass the check (no UNIQUE index: live
/// data may already hold duplicates, migration 054). Empty values
/// never match. `exclude_store_id` is the caller's own store on
/// PATCH. The error is deliberately neutral about WHICH field
/// matched, so registration is not an identity-existence oracle.
#[allow(clippy::too_many_arguments)]
async fn check_duplicate_store_identity(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    exclude_store_id: Option<&str>,
    rep_id: Option<&str>,
    tax_number: Option<&str>,
    phone: Option<&str>,
    payout_account: Option<&str>,
) -> Result<()> {
    let rep = normalize_identity(rep_id);
    let tax = normalize_identity(tax_number);
    let phone = normalize_identity(phone);
    let payout = normalize_identity(payout_account);
    if rep.is_empty() && tax.is_empty() && phone.is_empty() && payout.is_empty() {
        return Ok(());
    }
    // SQL-side normalisation mirrors `normalize_identity` for the
    // stored side (TRIM/UPPER, strip spaces and hyphens).
    let norm =
        |col: &str| format!("REPLACE(REPLACE(UPPER(TRIM(COALESCE({col}, ''))), ' ', ''), '-', '')");
    // Phone matches the store phone OR the store owner's account
    // phone: registration may leave stores.phone NULL while the
    // wizard's account phone is the trading number.
    let sql = format!(
        "SELECT COUNT(*) FROM stores WHERE (? IS NULL OR id <> ?) AND ( \
           (? <> '' AND {rep} = ?) OR (? <> '' AND {tax} = ?) OR \
           (? <> '' AND ({phone} = ? OR EXISTS (SELECT 1 FROM users u \
               WHERE u.id = stores.owner_user_id AND {user_phone} = ?))) OR \
           (? <> '' AND {payout} = ?))",
        rep = norm("rep_id"),
        tax = norm("tax_number"),
        phone = norm("phone"),
        user_phone = norm("u.phone"),
        payout = norm("payout_account"),
    );
    let dup: i64 = sqlx::query_scalar(&sql)
        .bind(exclude_store_id)
        .bind(exclude_store_id)
        .bind(&rep)
        .bind(&rep)
        .bind(&tax)
        .bind(&tax)
        .bind(&phone)
        .bind(&phone)
        .bind(&phone)
        .bind(&payout)
        .bind(&payout)
        .fetch_one(&mut **tx)
        .await?;
    if dup > 0 {
        return Err(ApiError::Conflict(
            "an account with those details already exists".into(),
        ));
    }
    Ok(())
}

/// Image-ownership guard (full-scan 2026-12-18 P1 #12; hacker
/// batch C): a seller could reference another store's public
/// `/uploads/...` image URL on their own product, then delete
/// their product and delete the victim's underlying file — and
/// the same trick against the homepage hero-ad image, whose URL
/// is public and which no product referenced. Referencing a
/// local upload that another store's product/variant OR any
/// hero ad already uses is rejected at create/update;
/// `delete_product` additionally refuses to remove a file any
/// product, variant or hero ad still references (defence in
/// depth for rows written before this guard). Remote URLs and
/// unreferenced local uploads (just-uploaded, not yet attached)
/// pass. Runs in the caller's transaction.
async fn check_image_urls_owned(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    store_id: &str,
    urls: &[String],
) -> Result<()> {
    for url in urls {
        if !url.starts_with("/uploads/") {
            continue;
        }
        let foreign: i64 = sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM product_images pi \
                     JOIN products p ON p.id = pi.product_id \
                     WHERE pi.url = ? AND p.store_id <> ?) \
                  + (SELECT COUNT(*) FROM products \
                     WHERE image_path = ? AND store_id <> ?) \
                  + (SELECT COUNT(*) FROM product_variants v \
                     JOIN products p ON p.id = v.product_id \
                     WHERE v.image_path = ? AND p.store_id <> ?) \
                  + (SELECT COUNT(*) FROM hero_ads WHERE image_url = ?)",
        )
        .bind(url)
        .bind(store_id)
        .bind(url)
        .bind(store_id)
        .bind(url)
        .bind(store_id)
        .bind(url)
        .fetch_one(&mut **tx)
        .await?;
        if foreign > 0 {
            return Err(ApiError::BadRequest(
                "image URL belongs to another store; upload your own image".into(),
            ));
        }
    }
    Ok(())
}

/// Drop blank/duplicate image URLs, preserving order (the edit
/// form can resubmit the same URL twice; duplicates wasted the
/// 10-image budget and made delete-time reference counting lie).
fn dedupe_image_urls(images: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for url in images {
        let url = url.trim();
        if !url.is_empty() && !out.iter().any(|u| u == url) {
            out.push(url.to_string());
        }
    }
    out
}

fn store_view_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<StoreView> {
    // The migration-011 profile columns are read best-effort so a
    // store row from a DB that predates 011 still maps (NULLs).
    let categories_json: Option<String> = row.try_get("categories").unwrap_or(None);
    let categories: Vec<String> = categories_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
    let created_at: String = row.try_get("created_at")?;
    // S-BE-4 (Council Loop 1): `stores.since` is NULL for every store
    // created before the profile form could persist it, so the supplier
    // directory showed "—" for "In business since" on every card. Fall
    // back to the year the store was created on Nook — a real value,
    // never invented. An explicit `since` set by the seller wins.
    let since: Option<i64> = row
        .try_get::<Option<i64>, _>("since")
        .unwrap_or(None)
        .or_else(|| created_at.get(..4).and_then(|y| y.parse::<i64>().ok()));
    Ok(StoreView {
        id: row.try_get("id")?,
        owner_user_id: row.try_get("owner_user_id")?,
        name: row.try_get("name")?,
        slug: row.try_get("slug")?,
        store_type: row.try_get("type")?,
        description: row.try_get("description")?,
        phone: row.try_get("phone")?,
        address: row.try_get("address")?,
        payout_method: row.try_get("payout_method")?,
        payout_account: row.try_get("payout_account")?,
        status: row.try_get("status")?,
        rating: row.try_get("rating")?,
        followers: row.try_get("followers")?,
        created_at,
        since,
        country: row.try_get("country").unwrap_or(None),
        seller_type: row.try_get("seller_type").unwrap_or(None),
        company_name: row.try_get("company_name").unwrap_or(None),
        company_address: row.try_get("company_address").unwrap_or(None),
        tax_number: row.try_get("tax_number").unwrap_or(None),
        rep_name: row.try_get("rep_name").unwrap_or(None),
        rep_id: row.try_get("rep_id").unwrap_or(None),
        brand_auth: row.try_get::<i64, _>("brand_auth").unwrap_or(0) != 0,
        brand_type: row.try_get("brand_type").unwrap_or(None),
        categories,
        // KYC status (migration 013): best-effort so a store row from a
        // DB that predates 013, or a store with no seller_kyc row yet,
        // still maps — it reads as `pending`.
        kyc: KycSummary {
            status: row
                .try_get::<Option<String>, _>("kyc_status")
                .unwrap_or(None)
                .unwrap_or_else(|| KYC_STATUS_PENDING.to_string()),
            rejection_reason: row.try_get("kyc_rejection_reason").unwrap_or(None),
            submitted_at: row.try_get("kyc_submitted_at").unwrap_or(None),
            reviewed_at: row.try_get("kyc_reviewed_at").unwrap_or(None),
            // Documents are filled in by `fetch_store` (one
            // `current_kyc_documents` call); this row mapper stays
            // sync and never invents them.
            documents: Vec::new(),
        },
    })
}

async fn fetch_store(pool: &SqlitePool, store_id: &str) -> Result<StoreView> {
    let row = sqlx::query(
        "SELECT s.*, k.status AS kyc_status, k.rejection_reason AS kyc_rejection_reason,
                k.submitted_at AS kyc_submitted_at, k.reviewed_at AS kyc_reviewed_at
         FROM stores s LEFT JOIN seller_kyc k ON k.store_id = s.id WHERE s.id = ?",
    )
    .bind(store_id)
    .fetch_optional(pool)
    .await?;
    match row {
        Some(r) => {
            let mut view = store_view_from_row(&r)?;
            // Backend phase, audit P2-2: the KYC embed carries the
            // same documents `GET /seller/kyc` returns, so the seller
            // dashboard needs only this one call.
            view.kyc.documents = current_kyc_documents(pool, store_id).await?;
            Ok(view)
        }
        None => Err(ApiError::NotFound("store not found".into())),
    }
}

#[derive(Debug, Deserialize)]
struct StatusFilter {
    #[serde(default)]
    status: Option<String>,
    /// L4-B P1-3: name/id substring search, so the Products tab can
    /// filter server-side and paginate the filtered set (client-side
    /// filtering over a single page silently dropped matches).
    #[serde(default)]
    search: Option<String>,
    /// Department id filter (same values as the tab's dropdown).
    #[serde(default)]
    category: Option<String>,
    /// `newest` (default) | `price-asc` | `price-desc` | `bestsellers`.
    #[serde(default)]
    sort: Option<String>,
}

/// Seller order-list filters (slice B2, PK-E C-32): same search/date
/// filters as the buyer list, scoped to the seller's own store.
/// Pagination is kept flat here, NOT `#[serde(flatten)]` — flattened
/// structs fail to parse `?page=2&per_page=20` under serde_urlencoded.
#[derive(Debug, Deserialize)]
struct SellerOrderListQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    search: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default = "default_page", deserialize_with = "de_page")]
    page: u32,
    #[serde(default = "default_per_page", deserialize_with = "de_per_page")]
    per_page: u32,
}

fn default_page() -> u32 {
    1
}

fn default_per_page() -> u32 {
    20
}

#[derive(Debug, Deserialize)]
struct InventoryFilter {
    #[serde(default)]
    low_stock_only: Option<bool>,
    /// L4-B P1-3: server-side out-of-stock filter, so the Inventory
    /// tab can paginate the filtered set instead of filtering one
    /// loaded page client-side.
    #[serde(default)]
    out_of_stock_only: Option<bool>,
    /// Loop 15 P2: substring search on the product name, so the
    /// Inventory tab can find a product among hundreds without paging
    /// through them. (There is no SKU column in the schema — the SKU
    /// field on the add-product form is browser-only — so name is the
    /// only searchable text here.)
    #[serde(default)]
    q: Option<String>,
}

// ---------------------------------------------------------------------------
// Registration (public) + drafts (public, keyed by e-mail)
// ---------------------------------------------------------------------------

/// Seller attack-test 2026-12-29: store NAME had no uniqueness —
/// anyone could register/rename to exactly "AZ Shop" with a
/// lookalike slug. Normalized (lowercase, alphanumerics only)
/// duplicate names are rejected; `exclude_owner` lets a seller
/// keep/re-save their own name on rename.
async fn check_store_name_available(
    pool: &SqlitePool,
    name: &str,
    exclude_owner: Option<&str>,
) -> Result<()> {
    let norm = |s: &str| -> String {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(|c| c.to_lowercase())
            .collect()
    };
    let wanted = norm(name);
    if wanted.is_empty() {
        return Ok(());
    }
    let rows: Vec<(String, Option<String>)> =
        sqlx::query_as("SELECT name, owner_user_id FROM stores")
            .fetch_all(pool)
            .await?;
    for (existing, owner) in rows {
        if exclude_owner.is_some() && owner.as_deref() == exclude_owner {
            continue;
        }
        if norm(&existing) == wanted {
            return Err(ApiError::Conflict(
                "a store with this name already exists; choose a distinct store name".into(),
            ));
        }
    }
    Ok(())
}

async fn register(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    headers: axum::http::HeaderMap,
    Json(req): Json<RegisterRequest>,
) -> Result<Json<ApiResponse<RegisterResponse>>> {
    // FX4 (W23-M1): the seller-side email validator
    // (`models::seller::valid_email`) accepts malformed domains the
    // buyer side rejects ("a@b..c" — empty domain label). Both paths
    // now use the stricter buyer-side check (`is_valid_email`) here,
    // before `validate_register` runs. `models::seller::valid_email`
    // itself is NOT changed (that file is outside this fix batch) —
    // see the wave-2 report for the remaining dedup step.
    if !is_valid_email(&req.account.email) {
        return Err(ApiError::BadRequest("account email is invalid".into()));
    }
    // Backend phase, F-04: cap seller-store creation per IP (10/hour),
    // same rule as buyer registration — the auth lockout tracker only
    // counts failures. Only enforced when the peer IP is known
    // (production via ConnectInfo); direct handler calls in tests pass
    // None and skip it. Keyed by the IP address WITHOUT the ephemeral
    // port (`SocketAddr::to_string()` includes it, so every connection
    // would get a fresh key and the cap would never trigger). FX4:
    // the trusted-proxy middleware in `main.rs` rewrites ConnectInfo
    // to the real client IP from X-Forwarded-For, so this cap is
    // per-user, not one shared 127.0.0.1 bucket.
    if let Some(ip) = ip.as_ref() {
        check_rate_window(
            "seller-register",
            &ip.0.ip().to_string(),
            REGISTER_PER_HOUR,
            std::time::Duration::from_secs(3600),
        )?;
    }
    // B4-14: normalise the e-mail (trim + lowercase) before every use,
    // so `Seller@x` and `seller@x` are one account. The LOWER(email)
    // unique index in migration 005 is the backstop.
    let email = normalize_email(&req.account.email);
    // Signed-in upgrade (see below): a valid bearer token for the
    // account that owns this email proves ownership, so the form
    // password is not required (social-login accounts have none).
    // Look the account up before validation to know which applies.
    let existing: Option<(String, String, String, i64, Option<String>)> = sqlx::query_as(
        "SELECT id, role, password_hash, token_version, suspended_at FROM users WHERE email = ?",
    )
    .bind(&email)
    .fetch_optional(&state.pool)
    .await?;
    // Logical scan 2026-12-14 (seller P1): the bearer proof only
    // checked `sub`, so a revoked (token_version-bumped) or
    // suspended account's old token still proved ownership. Mirror
    // the AuthUser extractor: ver must match live token_version
    // and the account must not be suspended.
    let bearer_ok = existing
        .as_ref()
        .map(|(existing_id, _, _, token_version, suspended_at)| {
            suspended_at.is_none()
                && headers
                    .get(axum::http::header::AUTHORIZATION)
                    .and_then(|v| v.to_str().ok())
                    .and_then(|v| v.strip_prefix("Bearer "))
                    .and_then(|t| decode_token(t, &state.jwt_secret).ok())
                    .map(|claims| claims.sub == *existing_id && claims.ver == *token_version)
                    .unwrap_or(false)
        })
        .unwrap_or(false);
    let slug = validate_register_with_password(&req, !bearer_ok)?;
    // B1-06 (seller half): one neutral message for both conflicts, so
    // registration does not leak whether the e-mail or the slug is taken.
    // Account-type model (2026-12-10): one identity, many portals.
    // An existing BUYER (or affiliate) with this email is not a
    // duplicate — "Sell on Nook" UPGRADES that same account to
    // seller (store + KYC added atomically, buyer/affiliate roles
    // and all existing data kept). Ownership must be proven: either
    // a valid bearer token for that account (signed-in upgrade,
    // incl. Google/Facebook-created accounts) or the account's
    // current password in the form. Existing sellers/admins and
    // unproven claims keep the neutral conflict (no email/slug leak).
    let mut upgrade_user_id: Option<String> = None;
    if let Some((existing_id, existing_role, existing_hash, _, suspended_at)) = &existing {
        // Security scan 2026-12-16 P1-10: this password check was a
        // guessing oracle outside the per-email login lockout (only
        // the 10/hour per-IP register cap applied, so distributed
        // IPs meant unbounded stuffing, and success mints a full
        // JWT). Charge every password-proof attempt against a
        // per-email window matching login's budget (5 / 15 min),
        // keyed by email alone so IP rotation does not reset it.
        // `reserve_auth_attempt` itself is private to routes/auth.rs;
        // this counts attempts (incl. the successful one) rather
        // than failures only — stricter, never weaker. Exporting
        // the shared tracker from auth.rs is the cleaner follow-up.
        if !bearer_ok {
            check_rate_window(
                "seller-register-upgrade-email",
                &email,
                5,
                std::time::Duration::from_secs(900),
            )?;
        }
        let password_ok = !bearer_ok
            && verify_password_async(req.account.password.clone(), existing_hash.clone())
                .await
                .unwrap_or(false);
        let has_store: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE owner_user_id = ?")
                .bind(existing_id)
                .fetch_one(&state.pool)
                .await?;
        if existing_role == "admin"
            || suspended_at.is_some()
            || has_store > 0
            || !(bearer_ok || password_ok)
        {
            return Err(ApiError::Conflict(
                "an account with those details already exists".into(),
            ));
        }
        upgrade_user_id = Some(existing_id.clone());
    }
    let slug_taken: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE slug = ?")
        .bind(&slug)
        .fetch_one(&state.pool)
        .await?;
    if slug_taken > 0 {
        return Err(ApiError::Conflict(
            "an account with those details already exists".into(),
        ));
    }
    check_store_name_available(&state.pool, req.store.name.trim(), None).await?;
    let user_id = upgrade_user_id
        .clone()
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    // Hash BEFORE taking the write lock below: argon2 inside
    // BEGIN IMMEDIATE would stall every other writer.
    let new_user_hash = if upgrade_user_id.is_none() {
        Some(hash_password_async(req.account.password.clone()).await?)
    } else {
        None
    };
    // Full-scan 2026-12-18 P1 #3: parallel upgrade requests with
    // different slugs both passed the `has_store`/slug checks above
    // (plain pool reads) and created TWO stores for one owner —
    // there is no UNIQUE(owner_user_id) (migration 054 explains
    // why it cannot be added blind). BEGIN IMMEDIATE takes the
    // write lock up front; the authoritative rechecks run inside
    // it, so the loser queues on busy_timeout, then sees the
    // winner's committed store and conflicts instead of duplicating.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if upgrade_user_id.is_some() {
        let stores_now: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE owner_user_id = ?")
                .bind(&user_id)
                .fetch_one(&mut *tx)
                .await?;
        if stores_now > 0 {
            return Err(ApiError::Conflict(
                "an account with those details already exists".into(),
            ));
        }
    }
    let slug_now: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE slug = ?")
        .bind(&slug)
        .fetch_one(&mut *tx)
        .await?;
    if slug_now > 0 {
        return Err(ApiError::Conflict(
            "an account with those details already exists".into(),
        ));
    }
    // Duplicate identity/payout across stores (ban-evasion guard),
    // under the same write lock. Store phone falls back to the
    // account phone the wizard collected, when the store phone is
    // absent — that is the number the store will trade on.
    check_duplicate_store_identity(
        &mut tx,
        None,
        req.rep_id.as_deref(),
        req.tax_number.as_deref(),
        req.store.phone.as_deref().or(req.account.phone.as_deref()),
        req.payout.account.as_deref(),
    )
    .await?;
    if upgrade_user_id.is_some() {
        // Upgrade in place: primary type becomes seller; the
        // user_roles trigger grants 'seller' and buyer/affiliate
        // roles stay. Name/phone/password are NOT overwritten.
        sqlx::query("UPDATE users SET role = 'seller' WHERE id = ?")
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;
    } else {
        let hash = new_user_hash.as_deref().unwrap_or_default();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, phone, role) VALUES (?, ?, ?, ?, ?, 'seller')",
        )
        .bind(&user_id)
        .bind(&email)
        .bind(hash)
        .bind(req.account.name.trim())
        .bind(&req.account.phone)
        .execute(&mut *tx)
        .await?;
        // P1-15 email gate: a brand-new seller account is
        // unverified until inbox ownership is proven; the explicit
        // row overrides the pre-cutoff grandfather rule, so KYC
        // approval / withdrawal stay blocked until verification.
        // Upgrades of existing accounts are NOT stamped here: an
        // existing verified (or grandfathered, e.g. the live AZ
        // seller) account must never be downgraded by upgrading.
        crate::auth::set_email_verification_conn(
            &mut tx,
            &user_id,
            &email,
            false,
            "seller_password_unverified",
        )
        .await?;
    }
    // Store id = slug (matches the frontend, where registered stores use
    // the slug as their id, e.g. "urban").
    // B4-06: stores are created `active`. No approval flow exists, no
    // admin approve endpoint exists, and the frontend
    // (public/market-assets/seller.js) never shows a "pending approval"
    // state to the seller — `pending` was a dead fiction while pending
    // stores could already sell. Creating as `active` is the honest
    // behaviour until an approval flow is built as a product decision.
    // Steps 1–2 profile fields (migration 011) are stored on the
    // store row; `categories` as a JSON array string. All optional.
    let categories_json = req
        .categories
        .as_ref()
        .map(|c| serde_json::to_string(c).unwrap_or_else(|_| "[]".to_string()));
    sqlx::query(
        "INSERT INTO stores (id, owner_user_id, name, slug, type, description, phone, address, payout_method, payout_account, status,
         country, seller_type, company_name, company_address, tax_number, rep_name, rep_id, brand_auth, brand_type, categories)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&slug)
    .bind(&user_id)
    .bind(req.store.name.trim())
    .bind(&slug)
    .bind(&req.store_type)
    .bind(&req.store.description)
    .bind(&req.store.phone)
    .bind(&req.store.address)
    .bind(&req.payout.method)
    .bind(&req.payout.account)
    .bind(&req.country)
    .bind(&req.seller_type)
    .bind(&req.company_name)
    .bind(&req.company_address)
    .bind(&req.tax_number)
    .bind(&req.rep_name)
    .bind(&req.rep_id)
    .bind(req.brand_auth.unwrap_or(false))
    .bind(&req.brand_type)
    .bind(&categories_json)
    .execute(&mut *tx)
    .await?;
    // KYC record (migration 013): a store is born `pending` — the
    // verification flow starts after registration with the returned
    // JWT. `GET /kyc` treats a missing row as pending too, so this is
    // belt-and-braces for stores created here.
    sqlx::query("INSERT OR IGNORE INTO seller_kyc (store_id, status) VALUES (?, 'pending')")
        .bind(&slug)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    // Fix-wave-2: a seller whose email is unverified (brand-new
    // password account, or an unverified upgrade) gets the
    // verification-token email NOW — previously no email was sent
    // at seller registration, yet KYC approval was blocked until
    // verified, and confirming then claim-detached the store.
    // Confirming with the password they registered with is an
    // owner verify (store/role kept); see
    // routes::auth::confirm_email_verification. Best-effort like
    // buyer registration: a mailer outage never fails the store
    // creation — resend from the session. Already-verified
    // (incl. grandfathered) upgrades are not emailed.
    let email_verified = crate::auth::email_is_verified(&state.pool, &user_id)
        .await
        .unwrap_or(false);
    let email_verification_sent = if email_verified {
        false
    } else {
        crate::routes::auth::send_email_verification(&state.pool, &user_id, &email, "verify").await
    };
    // Drafts for this e-mail are spent once registration succeeds.
    sqlx::query("DELETE FROM seller_drafts WHERE email = ?")
        .bind(&email)
        .execute(&state.pool)
        .await?;
    let store = fetch_store(&state.pool, &slug).await?;
    // Logical scan 2026-12-14 (seller P1): an upgraded buyer whose
    // token_version had ever been bumped got a dead ver:0 token
    // (the extractor rejects ver != live). Mint with the account's
    // real token_version; a brand-new account is 0.
    let token_version = existing
        .as_ref()
        .filter(|_| upgrade_user_id.is_some())
        .map(|(_, _, _, ver, _)| *ver)
        .unwrap_or(0);
    let token = encode_token_full(
        &user_id,
        &email,
        ROLE_SELLER,
        &state.jwt_secret,
        None,
        token_version,
        None,
    )?;
    Ok(Json(ApiResponse::new(RegisterResponse {
        user: UserView {
            id: user_id,
            email,
            name: req.account.name.trim().to_string(),
            role: ROLE_SELLER.to_string(),
        },
        store,
        token,
        email_verified,
        email_verification_sent,
    })))
}

/// Draft payload cap (B4-01/B4-16): 64 KB of JSON per step.
const DRAFT_MAX_BYTES: usize = 64 * 1024;
/// Draft TTL (B4-01/B4-16): drafts older than 30 days are purged on
/// every read/write.
const DRAFT_TTL_SQL: &str = "datetime('now', '-30 days')";

/// B4-01: strip password-like keys from draft data before it is stored.
/// Anything the client sends is otherwise persisted verbatim, including
/// a password. Deny-list (case-insensitive): `password` (any key
/// containing it), `pass`, `pwd`, `account_password`.
fn scrub_draft_data(data: &serde_json::Value) -> serde_json::Value {
    // Seller attack-test 2026-12-29: recursive — nested objects/arrays
    // ({"account":{"password":…}}, {"steps":[{"otp":…}]}) previously
    // persisted verbatim for the draft TTL.
    match data {
        serde_json::Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                let lower = k.to_lowercase();
                if lower.contains("password")
                    || lower.contains("passwd")
                    || lower.contains("secret")
                    || matches!(lower.as_str(), "pass" | "pwd" | "pin" | "otp" | "code")
                {
                    continue;
                }
                out.insert(k.clone(), scrub_draft_data(v));
            }
            serde_json::Value::Object(out)
        }
        serde_json::Value::Array(rows) => {
            serde_json::Value::Array(rows.iter().map(scrub_draft_data).collect())
        }
        other => other.clone(),
    }
}

/// Loop 16 (BE-3, E8 P2): draft-save abuse windows. The wizard
/// saves once per step transition (5 steps + retries), so these
/// are far above legitimate use; they exist to bound the
/// unauthenticated storage-fill E8 found (unlimited distinct
/// e-mails × ~320 KB stored for 30 days) and per-e-mail hammering.
const DRAFT_SAVES_PER_IP_PER_HOUR: u32 = 120;
const DRAFT_SAVES_PER_EMAIL_PER_HOUR: u32 = 60;

async fn save_draft(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<DraftRequest>,
) -> Result<Json<ApiResponse<DraftResponse>>> {
    if !(1..=5).contains(&req.step) {
        return Err(ApiError::BadRequest("step must be 1–5".into()));
    }
    // FX4 (W23-M1): same strict email check as the buyer side and
    // seller registration (see `register` above).
    if !is_valid_email(&req.email) {
        return Err(ApiError::BadRequest("a valid email is required".into()));
    }
    if !req.data.is_object() {
        return Err(ApiError::BadRequest("data must be a JSON object".into()));
    }
    let email = normalize_email(&req.email);
    // Loop 16 (BE-3, E8 P2): rate windows, mirroring `register`
    // (per-IP, `check_rate_window`, IP without the ephemeral port,
    // skipped when the peer IP is unknown — direct handler calls
    // in tests). Every save counts against a generous per-IP and
    // per-e-mail window, so token probing / purge hammering on
    // existing drafts is bounded too; the tighter first-save cap
    // is below, where a new draft is actually minted.
    if let Some(ip) = ip.as_ref() {
        check_rate_window(
            "seller-draft-ip",
            &ip.0.ip().to_string(),
            DRAFT_SAVES_PER_IP_PER_HOUR,
            std::time::Duration::from_secs(3600),
        )?;
    }
    check_rate_window(
        "seller-draft-email",
        &email,
        DRAFT_SAVES_PER_EMAIL_PER_HOUR,
        std::time::Duration::from_secs(3600),
    )?;
    // Purge stale drafts on write (B4-16 TTL).
    sqlx::query(&format!(
        "DELETE FROM seller_drafts WHERE updated_at < {DRAFT_TTL_SQL}"
    ))
    .execute(&state.pool)
    .await?;
    // Backend phase, F-01: a draft is keyed by e-mail AND a secret
    // token minted by the backend on first save. A caller who only
    // knows the e-mail can neither read nor overwrite a FRESH draft:
    // wrong/missing token → 404 (never 403, so the response does not
    // confirm a draft exists). No rows yet → mint a fresh token here
    // and return it, so the browser can keep presenting it.
    // 2026-12-08: a draft untouched for 7d+ (was 24h; seller
    // attack-test 2026-12-29 — anyone knowing the email could
    // destroy a day-old draft unauthenticated) whose token this browser
    // no longer holds (cleared storage / another device / lost save
    // response) used to 404 forever, stranding the seller in a sync
    // error loop. Such a stale draft is reset instead: old rows are
    // deleted and a fresh token minted for the answers just submitted.
    // Reads still require the token, so nothing is disclosed; the
    // only loss is day-old form answers the owner cannot reach anyway.
    let stored: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT token, MAX(updated_at) FROM seller_drafts WHERE email = ? GROUP BY email",
    )
    .bind(&email)
    .fetch_optional(&state.pool)
    .await?;
    let stale = stored
        .as_ref()
        .and_then(|(_, updated)| updated.as_deref())
        .map(|updated| {
            // updated_at is UTC 'YYYY-MM-DD HH:MM:SS'; lexicographic
            // compare against a 24h-ago cutoff computed in SQL below
            // would need a second query — parse instead, fail closed.
            chrono::NaiveDateTime::parse_from_str(updated, "%Y-%m-%d %H:%M:%S")
                .map(|ts| ts < chrono::Utc::now().naive_utc() - chrono::Duration::days(7))
                .unwrap_or(false)
        })
        .unwrap_or(false);
    let stored_token = stored.map(|(token, _)| token);
    let token = match stored_token {
        Some(Some(t)) if req.token.as_deref() == Some(t.as_str()) => t,
        Some(_) if stale => {
            sqlx::query("DELETE FROM seller_drafts WHERE email = ?")
                .bind(&email)
                .execute(&state.pool)
                .await?;
            if let Some(ip) = ip.as_ref() {
                check_rate_window(
                    "seller-draft",
                    &ip.0.ip().to_string(),
                    REGISTER_PER_HOUR,
                    std::time::Duration::from_secs(3600),
                )?;
            }
            Uuid::new_v4().to_string()
        }
        Some(_) => return Err(ApiError::NotFound("draft not found".into())),
        None => {
            // Loop 16 (BE-3, E8 P2): minting a draft for a NEW
            // e-mail is the storage-fill step, so it carries the
            // same per-IP cap as registration itself
            // (`REGISTER_PER_HOUR`, 10/hour). Counting only
            // first-saves means a legitimate wizard (one mint +
            // 4 step saves, retries included) never trips it,
            // while minting drafts for unlimited distinct e-mails
            // from one IP does. Failed first-saves count too
            // (same friction rule as register/KYC).
            if let Some(ip) = ip.as_ref() {
                check_rate_window(
                    "seller-draft",
                    &ip.0.ip().to_string(),
                    REGISTER_PER_HOUR,
                    std::time::Duration::from_secs(3600),
                )?;
            }
            Uuid::new_v4().to_string()
        }
    };
    let scrubbed = scrub_draft_data(&req.data);
    let data = serde_json::to_string(&scrubbed)
        // FX4 (W23-H3): serde's Display text ("expected value at line
        // 1 column 1") is jargon to the caller — a fixed message.
        .map_err(|_| ApiError::BadRequest("invalid draft data".into()))?;
    if data.len() > DRAFT_MAX_BYTES {
        return Err(ApiError::BadRequest(
            "draft data is too large (max 64 KB per step)".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO seller_drafts (id, email, step, data, token, updated_at)
         VALUES (?, ?, ?, ?, ?, datetime('now'))
         ON CONFLICT(email, step) DO UPDATE SET data = excluded.data, token = excluded.token, updated_at = datetime('now')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&email)
    .bind(req.step as i64)
    .bind(&data)
    .bind(&token)
    .execute(&state.pool)
    .await?;
    get_draft_inner(&state.pool, &email, Some(token)).await
}

async fn get_draft(
    State(state): State<AppState>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<DraftResponse>>> {
    // Loop 54 (E7 P3-4): parse the raw query by hand so EVERY
    // malformed shape reads as the same uniform 404 — a
    // duplicated `email` used to be a distinct generic 400
    // (serde duplicate-field) while bogus / `email[]=` /
    // `Email=` params were silently ignored. Now: exactly one
    // `email` and at most one `token`, tracking/share params
    // ignored as everywhere else, anything else (duplicate,
    // unknown, array form, wrong casing) is the uniform 404,
    // never a distinct error that could oracle draft state.
    let mut email: Option<String> = None;
    let mut token: Option<String> = None;
    for (key, value) in raw_query {
        if crate::models::is_tracking_query_param(&key) {
            continue;
        }
        let slot = match key.as_str() {
            "email" => &mut email,
            "token" => &mut token,
            _ => return Err(ApiError::NotFound("draft not found".into())),
        };
        if slot.is_some() {
            return Err(ApiError::NotFound("draft not found".into()));
        }
        *slot = Some(value);
    }
    // Loop 53 (E7 P3-4, minimal oracle fix): missing/blank email
    // reads exactly like no-draft / wrong-token — uniform 404
    // "draft not found" — instead of a distinct 400. The draft
    // token requirement itself (F-01) is unchanged: email alone
    // never returns contents, and a real draft without its token
    // already 404'd identically to a fake email. Any deeper
    // draft-token redesign is a product decision, not done here.
    let email = email
        .filter(|e| !e.trim().is_empty())
        .ok_or_else(|| ApiError::NotFound("draft not found".into()))?;
    let email = normalize_email(&email);
    // Backend phase, F-01: the draft token is required on read, same
    // as on write. No token, wrong token, or no draft at all all read
    // as 404, so the response never confirms a draft exists.
    let stored_token: Option<Option<String>> =
        sqlx::query_scalar("SELECT token FROM seller_drafts WHERE email = ? LIMIT 1")
            .bind(&email)
            .fetch_optional(&state.pool)
            .await?;
    let token = match stored_token {
        Some(Some(t)) if token.as_deref() == Some(t.as_str()) => t,
        _ => return Err(ApiError::NotFound("draft not found".into())),
    };
    get_draft_inner(&state.pool, &email, Some(token)).await
}

/// Merge all saved steps for an e-mail into one draft object.
/// `token` is the already-verified draft token, echoed back so the
/// client can keep presenting it; callers must verify it first.
async fn get_draft_inner(
    pool: &SqlitePool,
    email: &str,
    token: Option<String>,
) -> Result<Json<ApiResponse<DraftResponse>>> {
    // Purge stale drafts on read (B4-16 TTL).
    sqlx::query(&format!(
        "DELETE FROM seller_drafts WHERE updated_at < {DRAFT_TTL_SQL}"
    ))
    .execute(pool)
    .await?;
    let rows = sqlx::query(
        "SELECT step, data, updated_at FROM seller_drafts WHERE email = ? ORDER BY step",
    )
    .bind(email)
    .fetch_all(pool)
    .await?;
    let mut merged = serde_json::Map::new();
    let mut max_step: u8 = 0;
    let mut updated_at: Option<String> = None;
    for row in &rows {
        let step: i64 = row.try_get("step")?;
        max_step = max_step.max(step as u8);
        updated_at = row.try_get("updated_at")?;
        let data: String = row.try_get("data")?;
        if let Ok(serde_json::Value::Object(map)) = serde_json::from_str(&data) {
            for (k, v) in map {
                merged.insert(k, v);
            }
        }
    }
    Ok(Json(ApiResponse::new(DraftResponse {
        email: email.to_string(),
        step: max_step,
        data: serde_json::Value::Object(merged),
        updated_at,
        token,
    })))
}

// ---------------------------------------------------------------------------
// Store profile
// ---------------------------------------------------------------------------

async fn get_store(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<StoreView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    Ok(Json(ApiResponse::new(
        fetch_store(&state.pool, &store_id).await?,
    )))
}

/// GET /seller/me — the authenticated seller's own profile/store
/// summary (FIX-B1: the route did not exist, 404 empty body).
/// Reuses the exact `GET /seller/store` shape (`StoreView`) — no new
/// fields are invented. A seller with no store yet gets the same 404
/// as `/store`; a non-seller gets a 403.
async fn get_me(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<StoreView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    Ok(Json(ApiResponse::new(
        fetch_store(&state.pool, &store_id).await?,
    )))
}

async fn update_store(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<UpdateStoreRequest>,
) -> Result<Json<ApiResponse<StoreView>>> {
    require_seller(&auth)?;
    if let Some(name) = &req.name {
        // Council Loop 2 (S-BE-1): char count, NOT byte count — the
        // registration check counts chars (W23-M4), and a Bangla name
        // is ~3 bytes/char, so `.len()` capped Bangla renames at ~13
        // chars while the message promises 40. "চট্টগ্রাম দোকান" is
        // 15 chars / 43 bytes: valid at registration, rejected here.
        if name.trim().chars().count() < 3 || name.trim().chars().count() > 40 {
            return Err(ApiError::BadRequest(
                "store name must be 3–40 characters".into(),
            ));
        }
        check_store_name_available(&state.pool, name.trim(), Some(&auth.user_id)).await?;
    }
    if let Some(phone) = &req.phone {
        if !phone.is_empty() && !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    // S-BE-4 (Council Loop 1): the seller profile form collects "In
    // business since (year)" but the backend used to drop it, so the
    // supplier directory showed "—" for every store. A seller may set
    // it; 2000..=current year (matches the form's min). Registration
    // itself is untouched — this is the post-registration profile
    // update only.
    if let Some(year) = req.since {
        let current_year = Utc::now().year() as i64;
        if !(2000..=current_year).contains(&year) {
            return Err(ApiError::BadRequest(format!(
                "in business since must be between 2000 and {current_year}"
            )));
        }
    }
    let store_id = require_own_store(&state.pool, &auth).await?;
    // Suspended sellers cannot edit the store (incl. payout).
    require_seller_not_suspended(&auth, &state.pool, &store_id).await?;
    // Loop 19 (E8 §15): own-row PATCH churn cap, after ownership.
    check_write_churn(&auth.user_id)?;
    let current = fetch_store(&state.pool, &store_id).await?;
    // Council Loop 2 (S-BE-1): the slug is the store's identity — it
    // IS `stores.id`, and products/orders/coupons/disputes/KYC rows all
    // reference it (migrations 001–004, 010, 013), so renaming a store
    // (even to a Bangla-only name, which slugifies to nothing) must
    // never change it: old URLs would break and every referencing row
    // would orphan. A rename updates `name` only; the slug stays.
    // Echoing the CURRENT slug back is a no-op (a profile form that
    // displays the slug round-trips it), but any DIFFERENT slug is
    // still a 400 — there is no safe rename path.
    if let Some(slug) = &req.slug {
        let sent = slug.trim().to_lowercase();
        if !sent.is_empty() && sent != current.slug {
            return Err(ApiError::BadRequest(
                "store slug is immutable after creation".into(),
            ));
        }
    }
    // B4-13: reuse the registration payout validation on update — the
    // merged (current + patch) method/account must pass the whitelist
    // and per-method account format checks.
    let merged_method = req
        .payout_method
        .as_deref()
        .or(current.payout_method.as_deref())
        .unwrap_or("");
    let merged_account = req
        .payout_account
        .as_deref()
        .or(current.payout_account.as_deref());
    if req.payout_method.is_some() || req.payout_account.is_some() {
        validate_payout(merged_method, merged_account)?;
    }
    // Logical scan 2026-12-14 (seller P1) + security scan
    // 2026-12-16 P1-7: the payout destination was changeable with a
    // stolen session alone, and social-linked sellers (most real
    // sellers, Google sign-in) skipped step-up entirely. Now:
    //  * an actual destination change requires `current_password`
    //    for EVERY non-admin account, social-linked included;
    //  * social-only accounts (random unknown hash, auth.rs marker
    //    / legacy identity-timing tell, mirrored below) must first
    //    set a password via POST /api/v1/auth/set-password, then
    //    retry with it — no bypass, and no permanent lockout;
    //  * step-up attempts are rate-limited per user (5 / 15 min);
    //  * pending withdrawals are cancelled in the same transaction
    //    (P1-6: a destination change must never redirect a payout
    //    requested under the old destination);
    //  * every change writes an audit row in the same transaction
    //    (masked account, never the full destination) and alerts
    //    the owner + all admins after commit.
    // Echoing the current destination back is not a change.
    let payout_changed = (req.payout_method.is_some() || req.payout_account.is_some())
        && (merged_method != current.payout_method.as_deref().unwrap_or("")
            || merged_account != current.payout_account.as_deref());
    if payout_changed && !is_admin(&auth) {
        check_rate_window(
            "payout-stepup",
            &auth.user_id,
            5,
            std::time::Duration::from_secs(900),
        )?;
        let password_hash: String =
            sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
                .bind(&auth.user_id)
                .fetch_one(&state.pool)
                .await?;
        // Social-only tell, mirroring routes/auth.rs
        // `is_social_only_user` (private there): marker-prefixed
        // hash, or a legacy identity row created with the account.
        // The marker is conclusive (no password was ever set). The
        // legacy timing tell is only a heuristic: a password
        // account that linked social within 2s of signup matches
        // it too, so a `current_password` that actually verifies
        // must satisfy step-up (a true social-only legacy hash is
        // random/unknown and cannot verify) instead of dead-ending
        // a password-set seller at set-password.
        let social_only_marker = password_hash.starts_with("!social-only!");
        let social_only = social_only_marker
            || sqlx::query_scalar::<_, i64>(
                "SELECT EXISTS(SELECT 1 FROM user_identities i \
                 JOIN users u ON u.id = i.user_id \
                 WHERE i.user_id = ? \
                   AND i.created_at <= datetime(u.created_at, '+2 seconds'))",
            )
            .bind(&auth.user_id)
            .fetch_one(&state.pool)
            .await?
                == 1;
        match req.current_password.as_deref() {
            Some(pw) if !pw.is_empty() && !social_only_marker => {
                if !verify_password_async(pw.to_string(), password_hash)
                    .await
                    .unwrap_or(false)
                {
                    return Err(ApiError::Unauthorized(
                        if social_only {
                            "set an account password first (POST /api/v1/auth/set-password), \
                             then retry with current_password to change the payout destination"
                        } else {
                            "current password is incorrect"
                        }
                        .into(),
                    ));
                }
            }
            _ if social_only => {
                return Err(ApiError::Unauthorized(
                    "set an account password first (POST /api/v1/auth/set-password), \
                     then retry with current_password to change the payout destination"
                        .into(),
                ));
            }
            _ => {
                return Err(ApiError::Unauthorized(
                    "current password is required to change the payout destination".into(),
                ));
            }
        }
    }
    let mask_account = |account: Option<&str>| -> String {
        let a = account.unwrap_or("");
        let tail: String = a
            .chars()
            .rev()
            .take(4)
            .collect::<String>()
            .chars()
            .rev()
            .collect();
        format!("***{tail}")
    };
    // Registration profile fields (migration 011): validated by the
    // same rules as `validate_register`, against the merged values so
    // a partial patch cannot leave an invalid combination behind.
    let merged_categories: Option<Vec<String>> = match &req.categories {
        Some(c) => Some(c.clone()),
        None => Some(current.categories.clone()),
    };
    validate_store_profile_fields(
        &req.country.clone().or(current.country.clone()),
        &req.seller_type.clone().or(current.seller_type.clone()),
        &req.company_name.clone().or(current.company_name.clone()),
        &req.company_address
            .clone()
            .or(current.company_address.clone()),
        &req.tax_number.clone().or(current.tax_number.clone()),
        &req.rep_name.clone().or(current.rep_name.clone()),
        &req.rep_id.clone().or(current.rep_id.clone()),
        &req.brand_type.clone().or(current.brand_type.clone()),
        &merged_categories,
    )?;
    let categories_json = merged_categories
        .as_ref()
        .map(|c| serde_json::to_string(c).unwrap_or_else(|_| "[]".to_string()));
    // Seller P2 (store-profile PATCH overwrites address with
    // city): the profile form's City select sends `address: <city>`
    // (seller.js seller-store-profile), and when the stored address
    // is a fuller address the select cannot represent it, defaults
    // to the first city, and saving any profile field silently
    // replaced the full address with e.g. "Dhaka". Guard: a bare
    // known-city value never overwrites a stored address that is
    // more than a bare city (optionally ", Bangladesh" suffixed, the
    // registration mirror shape). City-to-city changes and full-
    // address writes behave exactly as before; clearing a full
    // address to a bare city needs a fuller value first (deliberate
    // data-loss prevention over that edge).
    const PROFILE_CITIES: [&str; 9] = [
        "Dhaka",
        "Chattogram",
        "Sylhet",
        "Rajshahi",
        "Khulna",
        "Barishal",
        "Rangpur",
        "Mymensingh",
        "Other district",
    ];
    let bare_city = |v: &str| -> bool {
        let v = v.trim();
        let v = v.strip_suffix(", Bangladesh").unwrap_or(v).trim();
        PROFILE_CITIES.iter().any(|c| c.eq_ignore_ascii_case(v))
    };
    let merged_address: Option<String> = match (&req.address, &current.address) {
        (Some(incoming), Some(stored))
            if bare_city(incoming) && !stored.trim().is_empty() && !bare_city(stored) =>
        {
            Some(stored.clone())
        }
        _ => req.address.clone().or_else(|| current.address.clone()),
    };
    // Full-scan 2026-12-18 (seller reg/KYC): identity fields were
    // editable after KYC approval with no re-review — approve as
    // person A, then quietly become person B (new rep_id / tax
    // number / company) while keeping the verified badge and live
    // products. An actual identity change by a non-admin on an
    // APPROVED store now demotes KYC to `under_review` and
    // unpublishes, exactly like re-uploading a KYC document; an
    // admin re-approves (missing-doc override unchanged). Echoing
    // current values back is not a change. Name/description/phone/
    // address/categories stay freely editable.
    let field_changed = |incoming: &Option<String>, stored: &Option<String>| -> bool {
        match incoming {
            Some(v) => v.trim() != stored.as_deref().unwrap_or("").trim(),
            None => false,
        }
    };
    let identity_changed = field_changed(&req.rep_id, &current.rep_id)
        || field_changed(&req.rep_name, &current.rep_name)
        || field_changed(&req.tax_number, &current.tax_number)
        || field_changed(&req.company_name, &current.company_name)
        || field_changed(&req.seller_type, &current.seller_type);
    let identity_rereview =
        identity_changed && !is_admin(&auth) && current.kyc.status == KYC_STATUS_APPROVED;
    // Duplicate-identity guard applies when a guarded field
    // actually changes (a legacy duplicate must not freeze every
    // unrelated profile edit).
    let guard_changed = field_changed(&req.rep_id, &current.rep_id)
        || field_changed(&req.tax_number, &current.tax_number)
        || field_changed(&req.phone, &current.phone)
        || payout_changed;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if guard_changed {
        // Only the fields this patch actually changes are checked,
        // so a pre-existing legacy duplicate on an untouched field
        // cannot block an unrelated edit.
        check_duplicate_store_identity(
            &mut tx,
            Some(&store_id),
            field_changed(&req.rep_id, &current.rep_id)
                .then_some(req.rep_id.as_deref())
                .flatten(),
            field_changed(&req.tax_number, &current.tax_number)
                .then_some(req.tax_number.as_deref())
                .flatten(),
            field_changed(&req.phone, &current.phone)
                .then_some(req.phone.as_deref())
                .flatten(),
            payout_changed.then_some(merged_account).flatten(),
        )
        .await?;
    }
    sqlx::query(
        "UPDATE stores SET name = ?, description = ?, phone = ?, address = ?,
         payout_method = ?, payout_account = ?,
         country = ?, seller_type = ?, company_name = ?, company_address = ?,
         tax_number = ?, rep_name = ?, rep_id = ?, brand_auth = ?, brand_type = ?,
         categories = ?, since = COALESCE(?, since) WHERE id = ?",
    )
    .bind(req.name.as_deref().unwrap_or(&current.name))
    .bind(
        req.description
            .as_deref()
            .or(current.description.as_deref()),
    )
    .bind(req.phone.as_deref().or(current.phone.as_deref()))
    .bind(merged_address.as_deref())
    .bind(
        req.payout_method
            .as_deref()
            .or(current.payout_method.as_deref()),
    )
    .bind(
        req.payout_account
            .as_deref()
            .or(current.payout_account.as_deref()),
    )
    .bind(req.country.as_deref().or(current.country.as_deref()))
    .bind(
        req.seller_type
            .as_deref()
            .or(current.seller_type.as_deref()),
    )
    .bind(
        req.company_name
            .as_deref()
            .or(current.company_name.as_deref()),
    )
    .bind(
        req.company_address
            .as_deref()
            .or(current.company_address.as_deref()),
    )
    .bind(req.tax_number.as_deref().or(current.tax_number.as_deref()))
    .bind(req.rep_name.as_deref().or(current.rep_name.as_deref()))
    .bind(req.rep_id.as_deref().or(current.rep_id.as_deref()))
    .bind(req.brand_auth.unwrap_or(current.brand_auth))
    .bind(req.brand_type.as_deref().or(current.brand_type.as_deref()))
    .bind(&categories_json)
    // S-BE-4: COALESCE keeps the stored year when the patch omits
    // `since` — a partial update must not wipe it back to NULL.
    .bind(req.since)
    .bind(&store_id)
    .execute(&mut *tx)
    .await?;
    if payout_changed {
        // P1-6: pending withdrawals were requested against the OLD
        // destination; cancel them rather than let the new
        // destination redirect them. The seller re-requests against
        // the new destination (snapshot taken at request time).
        sqlx::query(
            "UPDATE seller_withdrawals SET status = 'cancelled' \
             WHERE store_id = ? AND status = 'pending'",
        )
        .bind(&store_id)
        .execute(&mut *tx)
        .await?;
        record_admin_audit(
            &mut tx,
            &auth.user_id,
            "payout_destination_change",
            "store",
            &store_id,
            Some(&format!(
                "{}:{}",
                current.payout_method.as_deref().unwrap_or(""),
                mask_account(current.payout_account.as_deref())
            )),
            Some(&format!(
                "{}:{}",
                merged_method,
                mask_account(merged_account)
            )),
            None,
            Some("seller changed payout destination via PATCH /seller/store"),
        )
        .await?;
    }
    if identity_rereview {
        // Conditional on still-approved inside the write lock: a
        // concurrent admin decision is never overwritten blindly.
        let demoted = sqlx::query(
            "UPDATE seller_kyc SET status = 'under_review', \
             submitted_at = datetime('now'), updated_at = datetime('now') \
             WHERE store_id = ? AND status = 'approved'",
        )
        .bind(&store_id)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if demoted > 0 {
            unpublish_store_products_tx(&mut tx, &store_id).await?;
            record_admin_audit(
                &mut tx,
                &auth.user_id,
                "kyc_identity_change_rereview",
                "store",
                &store_id,
                Some("approved"),
                Some("under_review"),
                None,
                Some("seller changed identity fields after KYC approval; re-review required"),
            )
            .await?;
        }
    }
    tx.commit().await?;
    if identity_rereview {
        let admin_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM users WHERE role = 'admin'")
                .fetch_all(&state.pool)
                .await
                .unwrap_or_default();
        for admin_id in admin_ids {
            let _ = notify(
                &state.pool,
                &admin_id,
                "kyc",
                "Seller identity changed — KYC re-review needed",
                &format!(
                    "Store {store_id} changed identity fields after KYC approval; \
                     its verification is back under review and products are unpublished."
                ),
                None,
                None,
                Some("kyc_re_review"),
                &json!({ "store_id": store_id }),
            )
            .await;
        }
    }
    if payout_changed {
        // Alert the owner (a hijacked session changing the
        // destination must be visible to the real owner) and every
        // admin. Best-effort after commit, like other notify sites.
        let mut recipients = vec![auth.user_id.clone()];
        let admin_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM users WHERE role = 'admin'")
                .fetch_all(&state.pool)
                .await
                .unwrap_or_default();
        for id in admin_ids {
            if !recipients.contains(&id) {
                recipients.push(id);
            }
        }
        for recipient in recipients {
            let _ = notify(
                &state.pool,
                &recipient,
                "payout",
                "Payout destination changed",
                &format!(
                    "Store {store_id} payout destination changed to {merged_method} {}. \
                     If this was not you, contact support immediately.",
                    mask_account(merged_account)
                ),
                None,
                None,
                Some("payout_destination_changed"),
                &json!({"store_id": store_id, "method": merged_method}),
            )
            .await;
        }
    }
    Ok(Json(ApiResponse::new(
        fetch_store(&state.pool, &store_id).await?,
    )))
}

// ---------------------------------------------------------------------------
// KYC — seller verification (migration 013, 2026-11-29)
// ---------------------------------------------------------------------------

/// Exact message the frontend keys off when publishing is gated.
pub const KYC_GATE_MESSAGE: &str =
    "seller verification (KYC) is required before publishing products";

/// A store's KYC status; a missing `seller_kyc` row reads as `pending`
/// (never a 404) — that is how pre-013 stores and the demo store read.
async fn kyc_status(pool: &SqlitePool, store_id: &str) -> Result<String> {
    let row: Option<String> =
        sqlx::query_scalar("SELECT status FROM seller_kyc WHERE store_id = ?")
            .bind(store_id)
            .fetch_optional(pool)
            .await?;
    Ok(row.unwrap_or_else(|| KYC_STATUS_PENDING.to_string()))
}

/// Fingerprint of exactly what an admin is about to decide on:
/// KYC status + submission time + the current (non-superseded)
/// document ids. The review handler snapshots this before its
/// transaction and re-reads it inside BEGIN IMMEDIATE; a seller
/// uploading/swapping a document mid-review changes the
/// fingerprint and the decision 409s for re-review instead of
/// approving evidence nobody looked at (full-scan 2026-12-18,
/// KYC review race). A missing `seller_kyc` row fingerprints as
/// `pending||` plus any documents.
async fn kyc_review_fingerprint(
    conn: &mut sqlx::SqliteConnection,
    store_id: &str,
) -> Result<String> {
    let fp: String = sqlx::query_scalar(
        "SELECT COALESCE((SELECT status || '|' || COALESCE(submitted_at, '') \
                          FROM seller_kyc WHERE store_id = ?), 'pending|') \
              || '|' || COALESCE((SELECT GROUP_CONCAT(id, ',') FROM \
                    (SELECT id FROM seller_kyc_documents \
                     WHERE store_id = ? AND superseded_at IS NULL ORDER BY id)), '')",
    )
    .bind(store_id)
    .bind(store_id)
    .fetch_one(conn)
    .await?;
    Ok(fp)
}

async fn kyc_approved(pool: &SqlitePool, store_id: &str) -> Result<bool> {
    Ok(kyc_status(pool, store_id).await? == KYC_STATUS_APPROVED)
}

/// 403 unless the store's KYC is `approved` — the publish gate (§4.5).
async fn require_publish_allowed(pool: &SqlitePool, store_id: &str) -> Result<()> {
    // Admin suspension (migration 039): a suspended store cannot
    // publish, whatever its KYC state.
    require_store_not_suspended(pool, store_id).await?;
    if kyc_approved(pool, store_id).await? {
        Ok(())
    } else {
        Err(ApiError::Forbidden(KYC_GATE_MESSAGE.into()))
    }
}

/// Publish gate rechecked INSIDE the write transaction
/// (full-scan 2026-12-18, publish gate race): the pool-level
/// `require_publish_allowed` check and the product write were
/// separate, so a KYC rejection/suspension landing between them
/// still published. Callers take BEGIN IMMEDIATE first — the
/// admin decision path takes the same write lock — then this
/// recheck and the write are atomic against it.
async fn require_publish_allowed_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    store_id: &str,
) -> Result<()> {
    let store_status: Option<String> = sqlx::query_scalar("SELECT status FROM stores WHERE id = ?")
        .bind(store_id)
        .fetch_optional(&mut **tx)
        .await?;
    if store_status.as_deref() == Some("suspended") {
        return Err(ApiError::Forbidden(
            "your store is suspended; contact support".into(),
        ));
    }
    let kyc: Option<String> =
        sqlx::query_scalar("SELECT status FROM seller_kyc WHERE store_id = ?")
            .bind(store_id)
            .fetch_optional(&mut **tx)
            .await?;
    if kyc.as_deref() == Some(KYC_STATUS_APPROVED) {
        Ok(())
    } else {
        Err(ApiError::Forbidden(KYC_GATE_MESSAGE.into()))
    }
}

/// Admin suspension (migration 039): suspended stores cannot create
/// products or move a product to active.
async fn require_store_not_suspended(pool: &SqlitePool, store_id: &str) -> Result<()> {
    let status: Option<String> = sqlx::query_scalar("SELECT status FROM stores WHERE id = ?")
        .bind(store_id)
        .fetch_optional(pool)
        .await?;
    if status.as_deref() == Some("suspended") {
        return Err(ApiError::Forbidden(
            "your store is suspended; contact support".into(),
        ));
    }
    Ok(())
}

/// Logical scan 2026-12-14 (seller, loops 5-10): suspension barely
/// suspended — a suspended seller could still edit products/store,
/// ship orders and withdraw. Every seller write path now calls
/// this (admins acting on a store are exempt; KYC upload/resubmit
/// and order cancel deliberately stay open as the appeal /
/// buyer-protection paths).
async fn require_seller_not_suspended(
    auth: &AuthUser,
    pool: &SqlitePool,
    store_id: &str,
) -> Result<()> {
    if is_admin(auth) {
        return Ok(());
    }
    require_store_not_suspended(pool, store_id).await
}

/// Unpublish every live product of a store inside the caller's
/// transaction (KYC demotion/rejection, logical scan 2026-12-14).
/// Status only — `moderation_*` is NOT touched, so this is not a
/// moderation hold: once KYC is approved again the seller may
/// republish without an admin product decision.
async fn unpublish_store_products_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    store_id: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE products SET status = 'draft' WHERE store_id = ? \
         AND status IN ('active', 'pending_review')",
    )
    .bind(store_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// True when an admin decision holds this product down: it is a
/// draft carrying a moderation record (admin reject = draft->draft
/// with `moderation_reason`, admin unpublish = active->draft), or
/// it was hidden by a store suspension. The seller may edit it but
/// may not republish until an admin approves (draft->active in
/// admin.rs, which also clears `hidden_by_suspension`). A seller's
/// own voluntary unpublish clears `moderation_*` in
/// `update_product`, so it never creates a hold.
async fn product_moderation_held(pool: &SqlitePool, product_id: &str) -> Result<bool> {
    let held: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM products WHERE id = ? AND status = 'draft' \
         AND (hidden_by_suspension != 0 \
              OR (moderation_reason IS NOT NULL AND moderated_at IS NOT NULL))",
    )
    .bind(product_id)
    .fetch_one(pool)
    .await?;
    Ok(held > 0)
}

fn kyc_doc_view_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<KycDocumentView> {
    let is_demo: i64 = row.try_get("is_demo")?;
    Ok(KycDocumentView {
        id: row.try_get("id")?,
        kind: row.try_get("kind")?,
        file_name: row.try_get("file_name")?,
        content_type: row.try_get("content_type")?,
        size_bytes: row.try_get("size_bytes")?,
        is_demo: is_demo != 0,
        created_at: row.try_get("created_at")?,
    })
}

/// Current (non-superseded) documents for a store, oldest first.
async fn current_kyc_documents(pool: &SqlitePool, store_id: &str) -> Result<Vec<KycDocumentView>> {
    let rows = sqlx::query(
        "SELECT * FROM seller_kyc_documents
         WHERE store_id = ? AND superseded_at IS NULL ORDER BY created_at, rowid",
    )
    .bind(store_id)
    .fetch_all(pool)
    .await?;
    rows.iter().map(kyc_doc_view_from_row).collect()
}

fn kyc_missing_kinds(documents: &[KycDocumentView]) -> Vec<String> {
    REQUIRED_KYC_KINDS
        .iter()
        .filter(|k| !documents.iter().any(|d| &d.kind == *k))
        .map(|k| (*k).to_string())
        .collect()
}

/// Full KYC state for a store. A missing row reads as `pending` with
/// zero documents — never a 404.
async fn fetch_kyc_view(pool: &SqlitePool, store_id: &str) -> Result<KycView> {
    let row = sqlx::query("SELECT * FROM seller_kyc WHERE store_id = ?")
        .bind(store_id)
        .fetch_optional(pool)
        .await?;
    let documents = current_kyc_documents(pool, store_id).await?;
    let missing_kinds = kyc_missing_kinds(&documents);
    let (status, rejection_reason, submitted_at, reviewed_at, reviewed_by, updated_at) = match &row
    {
        Some(r) => (
            r.try_get::<String, _>("status")?,
            r.try_get::<Option<String>, _>("rejection_reason")?,
            r.try_get::<Option<String>, _>("submitted_at")?,
            r.try_get::<Option<String>, _>("reviewed_at")?,
            r.try_get::<Option<String>, _>("reviewed_by")?,
            r.try_get::<Option<String>, _>("updated_at")?,
        ),
        None => (KYC_STATUS_PENDING.to_string(), None, None, None, None, None),
    };
    let can_resubmit = status == KYC_STATUS_REJECTED && missing_kinds.is_empty();
    Ok(KycView {
        store_id: store_id.to_string(),
        status,
        rejection_reason,
        submitted_at,
        reviewed_at,
        reviewed_by,
        updated_at,
        documents,
        missing_kinds,
        can_resubmit,
    })
}

async fn get_kyc(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<KycView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    Ok(Json(ApiResponse::new(
        fetch_kyc_view(&state.pool, &store_id).await?,
    )))
}

/// FX4 (full scan 2026-12-06, W02-P2-2): KYC upload abuse caps.
/// Per-file caps (5 MB image / 50 MB video) already existed; these
/// bound the total volume per seller — 20 uploads per store per hour,
/// and at most 100 stored document rows per store (current +
/// superseded).
const KYC_UPLOADS_PER_HOUR: u32 = 20;
const KYC_MAX_STORED_DOCS: i64 = 100;

/// Delete one superseded KYC file's bytes from disk, best-effort.
/// The stored path must stay inside `uploads/kyc/` with no `..` —
/// the same guard `serve_kyc_document` applies before serving a
/// file. The DB row stays as the audit trail; only the bytes go
/// (FX4, W02-P2-2: superseded files used to accumulate on disk
/// forever — cleanup happened only on account delete).
fn remove_superseded_kyc_file(file_path: &str) {
    if file_path.contains("..") || !file_path.starts_with("kyc/") {
        return;
    }
    let path = PathBuf::from(UPLOAD_DIR).join(file_path);
    let _ = std::fs::remove_file(path);
}

/// Consume the KYC multipart body (kind + file fields). Split out
/// of `upload_kyc_document` so the handler can run it under the
/// Loop 18 upload deadline (`with_upload_deadline`): a slow-drip
/// client must not park a gate permit. Behaviour is unchanged.
async fn read_kyc_multipart(
    mut multipart: Multipart,
) -> Result<(Option<String>, Option<(String, Vec<u8>)>)> {
    let mut kind: Option<String> = None;
    let mut file: Option<(String, Vec<u8>)> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| multipart_err(e, "file too large (max 50 MB)", "invalid multipart body"))?
    {
        match field.name() {
            Some("kind") => {
                let text = field.text().await.map_err(|e| {
                    multipart_err(e, "file too large (max 50 MB)", "invalid kind field")
                })?;
                // Loop 16 (BE-3, E8 §12): `kind` is one of five
                // short ids; anything longer is junk. The route
                // body envelope already bounds the allocation —
                // this rejects it instead of storing/comparing it.
                if text.len() > 64 {
                    return Err(ApiError::BadRequest("invalid kind field".into()));
                }
                kind = Some(text.trim().to_string());
            }
            Some("file") => {
                // Stream with a running total. The hard cap while
                // streaming is the video cap (50 MB) — the kind field
                // may arrive after the file field, so the per-kind
                // 5 MB image cap is enforced after the loop.
                let declared = field.content_type().unwrap_or("").to_string();
                let mut bytes = Vec::new();
                while let Some(chunk) = field.chunk().await.map_err(|e| {
                    // FX4 (W23-H3): no axum multipart internals in the message.
                    multipart_err(
                        e,
                        "file too large (max 50 MB)",
                        "could not read the uploaded file",
                    )
                })? {
                    bytes.extend_from_slice(&chunk);
                    if bytes.len() > MAX_VIDEO_BYTES {
                        return Err(ApiError::BadRequest("video too large (max 50 MB)".into()));
                    }
                }
                file = Some((declared, bytes));
            }
            _ => continue,
        }
    }
    Ok((kind, file))
}

/// `POST /api/v1/seller/kyc/documents` — upload one KYC document.
///
/// Multipart, one file per call: text field `kind` (one of the five
/// kinds) + file field `file` (named `file`, NOT `image`, so this
/// handler can never be confused with the product-image one).
/// Images jpg/png/webp ≤ 5 MB; the verification video mp4/webm ≤ 50 MB.
/// Type is decided by MAGIC BYTES, never by the client Content-Type.
/// The stored filename is server-generated `<uuid>.<ext>`; the
/// response carries no file path and no URL — the file is retrievable
/// only via the private file endpoint.
async fn upload_kyc_document(
    State(state): State<AppState>,
    auth: AuthUser,
    multipart: Multipart,
) -> Result<(StatusCode, Json<ApiResponse<KycDocumentView>>)> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    // Council Loop 18 (BE-C, E8 §12): parallel-upload gate (2 per
    // store / 4 global, try-acquire only), taken after ownership
    // and BEFORE the hourly window so a concurrency 429 burns no
    // hourly quota. Named binding: the guard releases both slots
    // on every handler exit (success, `?`, panic).
    let _upload_permits = try_acquire_kyc(&store_id)?;
    // FX4 (W02-P2-2): per-seller upload quota, checked before any
    // file is written — 20 uploads/hour per store, and a cap on
    // stored document rows, so one seller cannot fill the disk by
    // re-uploading 5 MB images / 50 MB videos without bound. Failed
    // uploads count too (abuse friction, same as the register cap).
    check_rate_window(
        "kyc-upload",
        &store_id,
        KYC_UPLOADS_PER_HOUR,
        std::time::Duration::from_secs(3600),
    )?;
    let stored_docs: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM seller_kyc_documents WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    if stored_docs >= KYC_MAX_STORED_DOCS {
        return Err(ApiError::BadRequest(
            "KYC document limit reached for this store".into(),
        ));
    }
    // Demo marker (contract §3.5): decided server-side from the JWT
    // email, never from a client field — see the INSERT below.
    let is_demo = auth.email.ends_with("@nook.demo");
    let (kind, file) =
        with_upload_deadline(KYC_UPLOAD_DEADLINE, read_kyc_multipart(multipart)).await?;
    let kind = kind
        .filter(|k| !k.is_empty())
        .ok_or_else(|| ApiError::BadRequest("kind is required".into()))?;
    if !valid_kyc_kind(&kind) {
        return Err(ApiError::BadRequest(format!(
            "unknown KYC document kind '{kind}'"
        )));
    }
    let Some((_declared, bytes)) = file else {
        return Err(ApiError::BadRequest(
            "missing multipart field \"file\"".into(),
        ));
    };
    if bytes.is_empty() {
        return Err(ApiError::BadRequest("uploaded file is empty".into()));
    }
    let is_video = kyc_kind_is_video(&kind);
    if is_video {
        if bytes.len() > MAX_VIDEO_BYTES {
            return Err(ApiError::BadRequest("video too large (max 50 MB)".into()));
        }
    } else if bytes.len() > MAX_IMAGE_BYTES {
        return Err(ApiError::BadRequest("image too large (max 5 MB)".into()));
    }
    // Magic-byte check: the declared Content-Type is attacker-controlled
    // and is ignored for the type decision; the bytes must be a real
    // image/video of the kind's family.
    let (ext, content_type): (&str, String) = if is_video {
        match video_extension_from_bytes(&bytes) {
            Some(ext) => (ext, mime_for_video_extension(ext).to_string()),
            None => {
                return Err(ApiError::BadRequest(
                    "uploaded file is not a valid video (mp4 or webm only)".into(),
                ));
            }
        }
    } else {
        match image_extension_from_bytes(&bytes) {
            Some(ext) => (ext, mime_for_extension(ext).to_string()),
            None => {
                return Err(ApiError::BadRequest(
                    "uploaded file is not a valid image (jpg, png or webp only)".into(),
                ));
            }
        }
    };
    if !is_video && !image_dimensions_ok(&bytes) {
        return Err(ApiError::BadRequest(
            "image dimensions are too large (max 10000px per side / 50 megapixels)".into(),
        ));
    }
    let file_name = format!("{}.{ext}", Uuid::new_v4());
    let file_path = format!("kyc/{store_id}/{file_name}");
    let dir = PathBuf::from(KYC_UPLOAD_DIR).join(&store_id);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| ApiError::Internal(format!("cannot create upload dir: {e}")))?;
    // Batch C: KYC photos must not retain EXIF/GPS metadata.
    let bytes = if is_video {
        bytes
    } else {
        strip_image_metadata(&bytes)
    };
    if let Err(e) = tokio::fs::write(kyc_upload_path(&store_id, &file_name), &bytes).await {
        return Err(ApiError::Internal(format!(
            "cannot store uploaded document: {e}"
        )));
    }
    // Insert the row + supersede the previous current row of the same
    // kind + advance the status, in one transaction. On DB failure the
    // orphan file is removed so storage and DB cannot diverge.
    let doc_id = Uuid::new_v4().to_string();
    let insert = async {
        // Loop 15 (BE-3, E8 P3): BEGIN IMMEDIATE + in-tx recount of
        // the stored-doc cap. The pre-body count above is only a fast
        // fail (it spares reading a 50 MB body for an already-capped
        // store); parallel uploads all pass it, so the authoritative
        // check must run under the write lock, where contenders queue
        // on busy_timeout and then see the winner's committed row.
        // Returning Err drops `tx` (rollback) and the caller removes
        // the just-written file, so a capped upload leaves no orphan.
        let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
        let stored_now: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM seller_kyc_documents WHERE store_id = ?")
                .bind(&store_id)
                .fetch_one(&mut *tx)
                .await?;
        if stored_now >= KYC_MAX_STORED_DOCS {
            return Err(ApiError::BadRequest(
                "KYC document limit reached for this store".into(),
            ));
        }
        sqlx::query("INSERT OR IGNORE INTO seller_kyc (store_id, status) VALUES (?, 'pending')")
            .bind(&store_id)
            .execute(&mut *tx)
            .await?;
        // FX4 (W02-P2-2): remember the file paths being superseded so
        // their bytes can be deleted from disk after the commit.
        let superseded_paths: Vec<String> = sqlx::query_scalar(
            "SELECT file_path FROM seller_kyc_documents
             WHERE store_id = ? AND kind = ? AND superseded_at IS NULL",
        )
        .bind(&store_id)
        .bind(&kind)
        .fetch_all(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE seller_kyc_documents SET superseded_at = datetime('now')
             WHERE store_id = ? AND kind = ? AND superseded_at IS NULL",
        )
        .bind(&store_id)
        .bind(&kind)
        .execute(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO seller_kyc_documents
             (id, store_id, kind, file_path, file_name, content_type, size_bytes, is_demo)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&doc_id)
        .bind(&store_id)
        .bind(&kind)
        .bind(&file_path)
        .bind(&file_name)
        .bind(&content_type)
        .bind(bytes.len() as i64)
        // Demo marker (contract §3.5): the server decides this, never the
        // client — a document counts as demo data exactly when the
        // uploading seller's account is a demo account (@nook.demo).
        // The demo-seller runbook (scripts/create-demo-sellers.sh) logs
        // in as demo-*@nook.demo, so its placeholder files land with
        // is_demo=1; a real seller's uploads can never set the flag.
        .bind(is_demo as i64)
        .execute(&mut *tx)
        .await?;
        // Status advance: a completed set flips `pending` →
        // `under_review`. A `rejected` seller stays `rejected` until
        // they explicitly resubmit (§4.3) — an upload alone must not
        // silently flip them back into review. `under_review` refreshes
        // `submitted_at`.
        // FX4 (W02-P1-1): `approved` is NO LONGER untouched — an
        // approved seller re-uploading a document goes back to
        // `under_review` (the evidence on file no longer matches what
        // the admin reviewed), and admins are notified after the
        // commit below. The publish gate re-applies until re-approved.
        // NOTE: these reads go through the transaction — a separate
        // pool connection could not see the row just inserted above.
        let status_row: Option<String> =
            sqlx::query_scalar("SELECT status FROM seller_kyc WHERE store_id = ?")
                .bind(&store_id)
                .fetch_optional(&mut *tx)
                .await?;
        let status = status_row.unwrap_or_else(|| KYC_STATUS_PENDING.to_string());
        let was_approved = status == KYC_STATUS_APPROVED;
        let kinds: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT kind FROM seller_kyc_documents
             WHERE store_id = ? AND superseded_at IS NULL",
        )
        .bind(&store_id)
        .fetch_all(&mut *tx)
        .await?;
        let complete = REQUIRED_KYC_KINDS
            .iter()
            .all(|k| kinds.iter().any(|d| d == *k));
        match status.as_str() {
            KYC_STATUS_PENDING if complete => {
                sqlx::query(
                    "UPDATE seller_kyc SET status = 'under_review',
                     submitted_at = datetime('now'), updated_at = datetime('now')
                     WHERE store_id = ?",
                )
                .bind(&store_id)
                .execute(&mut *tx)
                .await?;
            }
            KYC_STATUS_UNDER_REVIEW => {
                sqlx::query(
                    "UPDATE seller_kyc SET submitted_at = datetime('now'),
                     updated_at = datetime('now') WHERE store_id = ?",
                )
                .bind(&store_id)
                .execute(&mut *tx)
                .await?;
            }
            KYC_STATUS_APPROVED => {
                sqlx::query(
                    "UPDATE seller_kyc SET status = 'under_review',
                     submitted_at = datetime('now'), updated_at = datetime('now')
                     WHERE store_id = ?",
                )
                .bind(&store_id)
                .execute(&mut *tx)
                .await?;
                // Demotion unpublishes (logical scan 2026-12-14):
                // live products must not stay sellable while the
                // evidence behind approval is being re-reviewed.
                unpublish_store_products_tx(&mut tx, &store_id).await?;
            }
            _ => {}
        }
        tx.commit().await?;
        Ok::<(bool, Vec<String>), ApiError>((was_approved, superseded_paths))
    }
    .await;
    let (was_approved, superseded_paths) = match insert {
        Ok(v) => v,
        Err(e) => {
            let _ = tokio::fs::remove_file(kyc_upload_path(&store_id, &file_name)).await;
            return Err(e);
        }
    };
    // Delete the superseded files' bytes now that the replacement is
    // committed. Best-effort — a missing file is fine.
    for path in &superseded_paths {
        remove_superseded_kyc_file(path);
    }
    if was_approved {
        // Notify every admin that this store's KYC needs re-review.
        // Best-effort and after the commit, like every other notify
        // call site — a notification failure must never roll back
        // the upload.
        let admin_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM users WHERE role = 'admin'")
                .fetch_all(&state.pool)
                .await
                .unwrap_or_default();
        for admin_id in admin_ids {
            let _ = notify(
                &state.pool,
                &admin_id,
                "kyc",
                "KYC documents changed — re-review needed",
                &format!(
                    "Store {store_id} uploaded new KYC documents after approval; its verification is back under review."
                ),
                None,
                None,
                Some("kyc_re_review"),
                &json!({"store_id": store_id}),
            )
            .await;
        }
    }
    let row = sqlx::query("SELECT * FROM seller_kyc_documents WHERE id = ?")
        .bind(&doc_id)
        .fetch_one(&state.pool)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(kyc_doc_view_from_row(&row)?)),
    ))
}

/// `GET /api/v1/seller/kyc/documents/:id/file` — serve one KYC document
/// to its owner seller or an admin only. Another seller gets 404 (never
/// 403), so document ids cannot be used as an existence oracle.
/// Superseded documents' rows remain (audit trail) but their files are
/// deleted from disk on supersede (FX4), so serving one 404s.
async fn serve_kyc_document(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<impl IntoResponse> {
    require_seller(&auth)?;
    let row = sqlx::query("SELECT * FROM seller_kyc_documents WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("document not found".into()));
    };
    let doc_store: String = row.try_get("store_id")?;
    if !is_admin(&auth) {
        let own = own_store_id(&state.pool, &auth).await?;
        if own.as_deref() != Some(doc_store.as_str()) {
            return Err(ApiError::NotFound("document not found".into()));
        }
    }
    let file_path: String = row.try_get("file_path")?;
    // The stored path is server-generated, but never trust a DB value
    // blindly: it must stay inside uploads/kyc/ with a safe filename.
    if file_path.contains("..") || !file_path.starts_with("kyc/") {
        return Err(ApiError::NotFound("document not found".into()));
    }
    let content_type: String = row.try_get("content_type")?;
    let path = PathBuf::from(UPLOAD_DIR).join(&file_path);
    match tokio::fs::read(&path).await {
        Ok(bytes) => Ok((
            StatusCode::OK,
            [
                (header::CONTENT_TYPE, content_type),
                (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
                (header::CONTENT_SECURITY_POLICY, "sandbox".to_string()),
                (header::CONTENT_DISPOSITION, "inline".to_string()),
            ],
            Bytes::from(bytes),
        )
            .into_response()),
        Err(_) => Err(ApiError::NotFound("document not found".into())),
    }
}

/// `POST /api/v1/seller/kyc/resubmit` — a rejected seller asks for
/// re-review with a complete document set. Lands directly in
/// `under_review`; the stale rejection reason is cleared.
async fn resubmit_kyc(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<KycView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let view = fetch_kyc_view(&state.pool, &store_id).await?;
    match view.status.as_str() {
        KYC_STATUS_APPROVED => {
            return Err(ApiError::Conflict("kyc already approved".into()));
        }
        KYC_STATUS_PENDING | KYC_STATUS_UNDER_REVIEW => {
            if view.missing_kinds.is_empty() {
                return Err(ApiError::Conflict("kyc already under review".into()));
            }
            return Err(ApiError::BadRequest(format!(
                "missing documents: {}",
                view.missing_kinds.join(", ")
            )));
        }
        KYC_STATUS_REJECTED if !view.missing_kinds.is_empty() => {
            return Err(ApiError::BadRequest(format!(
                "missing documents: {}",
                view.missing_kinds.join(", ")
            )));
        }
        _ => {}
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE seller_kyc SET status = 'under_review', rejection_reason = NULL,
         submitted_at = datetime('now'), updated_at = datetime('now') WHERE store_id = ?",
    )
    .bind(&store_id)
    .execute(&mut *tx)
    .await?;
    // A rejected store must have nothing live (legacy rows from
    // before rejection unpublished products are caught here too).
    unpublish_store_products_tx(&mut tx, &store_id).await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_kyc_view(&state.pool, &store_id).await?,
    )))
}

// ---------------------------------------------------------------------------
// KYC admin review (endpoints only — no admin UI exists)
// ---------------------------------------------------------------------------

fn require_admin(user: &AuthUser) -> Result<()> {
    require_role(user, &["admin"])
}

#[derive(Debug, Deserialize)]
struct AdminKycQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(default = "default_page", deserialize_with = "de_page")]
    page: u32,
    #[serde(default = "default_per_page", deserialize_with = "de_per_page")]
    per_page: u32,
}

async fn admin_kyc_record(pool: &SqlitePool, store_id: &str) -> Result<AdminKycRecord> {
    let store = fetch_store(pool, store_id).await?;
    let owner_email: Option<String> = sqlx::query_scalar("SELECT email FROM users WHERE id = ?")
        .bind(store.owner_user_id.as_deref().unwrap_or(""))
        .fetch_optional(pool)
        .await?;
    let view = fetch_kyc_view(pool, store_id).await?;
    Ok(AdminKycRecord {
        store_id: store_id.to_string(),
        store_name: store.name,
        store_slug: store.slug,
        owner_email,
        status: view.status,
        rejection_reason: view.rejection_reason,
        submitted_at: view.submitted_at,
        reviewed_at: view.reviewed_at,
        reviewed_by: view.reviewed_by,
        documents: view.documents,
    })
}

/// `GET /api/v1/seller/admin/kyc?status=&page=&per_page=` — list
/// verification records, newest `submitted_at` first (NULLs last).
async fn list_kyc_admin(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<AdminKycQuery>,
) -> Result<Json<ApiResponse<AdminKycList>>> {
    require_admin(&auth)?;
    if let Some(s) = &q.status {
        if !matches!(
            s.as_str(),
            "pending" | "under_review" | "approved" | "rejected"
        ) {
            return Err(ApiError::BadRequest(format!("unknown kyc status '{s}'")));
        }
    }
    let page = q.page.max(1);
    let per_page = q.per_page.clamp(1, 100);
    let offset = (page - 1) * per_page;
    // A store with no seller_kyc row reads as `pending` — include it
    // when the filter is unset or `pending`.
    let status_sql = match q.status.as_deref() {
        Some(s) if s != "pending" => "AND COALESCE(k.status, 'pending') = ?".to_string(),
        Some(_) => "AND COALESCE(k.status, 'pending') = 'pending'".to_string(),
        None => String::new(),
    };
    let count_sql = format!(
        "SELECT COUNT(*) FROM stores s LEFT JOIN seller_kyc k ON k.store_id = s.id
         WHERE 1 = 1 {status_sql}"
    );
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
    if let Some(s) = &q.status {
        if s != "pending" {
            count_q = count_q.bind(s);
        }
    }
    let total = count_q.fetch_one(&state.pool).await? as u64;
    let list_sql = format!(
        "SELECT s.id FROM stores s LEFT JOIN seller_kyc k ON k.store_id = s.id
         WHERE 1 = 1 {status_sql}
         ORDER BY (k.submitted_at IS NULL), k.submitted_at DESC, s.id
         LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql);
    if let Some(s) = &q.status {
        if s != "pending" {
            list_q = list_q.bind(s);
        }
    }
    let rows = list_q
        .bind(per_page as i64)
        .bind(offset as i64)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        let id: String = r.try_get("id")?;
        items.push(admin_kyc_record(&state.pool, &id).await?);
    }
    let total_pages = total.div_ceil(per_page as u64);
    Ok(Json(ApiResponse::new(AdminKycList {
        items,
        total,
        page,
        per_page,
        total_pages,
    })))
}

async fn get_kyc_admin(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(store_id): Path<String>,
) -> Result<Json<ApiResponse<AdminKycRecord>>> {
    require_admin(&auth)?;
    Ok(Json(ApiResponse::new(
        admin_kyc_record(&state.pool, &store_id).await?,
    )))
}

/// Append one row to the admin audit log (migration 027, FX4).
/// Written inside the caller's transaction, next to the decision it
/// records, so the two can never diverge. `ip_address` is the real
/// client IP (already resolved from X-Forwarded-For by the
/// trusted-proxy middleware); `None` when the caller has no peer
/// info (e.g. direct handler calls in tests).
#[allow(clippy::too_many_arguments)]
async fn record_admin_audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    actor_user_id: &str,
    action: &str,
    target_type: &str,
    target_id: &str,
    before_status: Option<&str>,
    after_status: Option<&str>,
    ip_address: Option<&str>,
    reason: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO admin_audit_log
         (id, actor_user_id, action, target_type, target_id,
          before_status, after_status, ip_address, reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor_user_id)
    .bind(action)
    .bind(target_type)
    .bind(target_id)
    .bind(before_status)
    .bind(after_status)
    .bind(ip_address)
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// `POST /api/v1/seller/admin/kyc/:store_id/review` — approve or reject.
/// Review does NOT change `stores.status`: the KYC gate works at
/// publish time, not by suspending the store. Rejecting an
/// `approved` store is the revocation path (logical scan
/// 2026-12-14: approved KYC was irrevocable and demotion left
/// products live); any rejection unpublishes the store's live
/// products in the same transaction. Approval does not
/// auto-republish — the seller republishes through the gate.
async fn review_kyc_admin(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(store_id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<KycReviewRequest>,
) -> Result<Json<ApiResponse<AdminKycRecord>>> {
    require_admin(&auth)?;
    // Unknown store → 404 (fetch_store errors first).
    let store = fetch_store(&state.pool, &store_id).await?;
    let decision = req.decision.trim().to_ascii_lowercase();
    if decision != "approve" && decision != "reject" {
        return Err(ApiError::BadRequest(
            "decision must be 'approve' or 'reject'".into(),
        ));
    }
    let status = kyc_status(&state.pool, &store_id).await?;
    match decision.as_str() {
        "approve" => match status.as_str() {
            KYC_STATUS_APPROVED => {
                return Err(ApiError::Conflict("kyc already approved".into()));
            }
            KYC_STATUS_REJECTED => {
                return Err(ApiError::Conflict(
                    "kyc was rejected; the seller must resubmit before it can be approved".into(),
                ));
            }
            _ => {}
        },
        "reject" => {
            // Approved -> rejected is allowed: it is how an admin
            // revokes verification. Only re-rejecting is a conflict.
            if status == KYC_STATUS_REJECTED {
                return Err(ApiError::Conflict("kyc already rejected".into()));
            }
            let reason = req.reason.as_deref().unwrap_or("").trim();
            if reason.is_empty() {
                return Err(ApiError::BadRequest(
                    "a rejection reason is required".into(),
                ));
            }
            if reason.chars().count() > 500 {
                return Err(ApiError::BadRequest(
                    "rejection reason must be at most 500 characters".into(),
                ));
            }
        }
        _ => unreachable!(),
    }
    // P1-15 email gate: KYC approval is seller activation into
    // earning — the store owner must have a verified email.
    // Grandfathered existing sellers (live AZ) pass via
    // `require_email_verified`'s pre-cutoff rule; the admin
    // missing-documents override below is unchanged.
    if decision == "approve" {
        let owner_id: String = sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
        crate::auth::require_email_verified(&state.pool, &owner_id).await?;
    }
    // Snapshot what is being decided on (status + submitted_at +
    // current document ids) BEFORE reading the document list, so
    // any mid-review upload is caught by the in-transaction
    // recheck below (KYC review race, 2026-12-18).
    let review_fingerprint = {
        let mut conn = state.pool.acquire().await?;
        kyc_review_fingerprint(&mut conn, &store_id).await?
    };
    // Owner order 2026-12-14: admin may approve KYC even when some
    // (or all) documents are missing — no "document required" block.
    // Missing kinds are recorded in the audit reason instead.
    let missing_kinds: Vec<String> = if decision == "approve" {
        let documents = current_kyc_documents(&state.pool, &store_id).await?;
        kyc_missing_kinds(&documents)
    } else {
        Vec::new()
    };
    // FX4 (W02-P2-1): the status change AND its audit row land in
    // one transaction — a decision without a trail (or a trail
    // without the decision) is impossible. The IPR review path
    // (`routes/slice_b4.rs::review_ipr`) is NOT covered here: that
    // file is outside this fix batch; it needs the same treatment.
    // BEGIN IMMEDIATE + fingerprint recheck (2026-12-18): the
    // seller's document upload takes the same write lock, so a
    // swap either lands before this transaction (fingerprint
    // differs → 409, re-review the new evidence) or after it
    // (approved-store upload demotes back to under_review). There
    // is no interleaving that approves unreviewed documents.
    // The missing-documents override is untouched: approving with
    // some/all kinds missing still works, it just has to be the
    // same missing set the admin saw.
    let client_ip = ip.as_ref().map(|c| c.0.ip().to_string());
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO seller_kyc (store_id, status) VALUES (?, 'pending')
         ON CONFLICT(store_id) DO NOTHING",
    )
    .bind(&store_id)
    .execute(&mut *tx)
    .await?;
    if kyc_review_fingerprint(&mut tx, &store_id).await? != review_fingerprint {
        return Err(ApiError::Conflict(
            "kyc documents changed during review; reload and review the current documents".into(),
        ));
    }
    if decision == "approve" {
        let flipped = sqlx::query(
            "UPDATE seller_kyc SET status = 'approved', rejection_reason = NULL,
             reviewed_by = ?, reviewed_at = datetime('now'), updated_at = datetime('now')
             WHERE store_id = ? AND status = ?",
        )
        .bind(&auth.user_id)
        .bind(&store_id)
        .bind(&status)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if flipped == 0 {
            return Err(ApiError::Conflict(
                "kyc status changed during review; reload and retry".into(),
            ));
        }
        let audit_reason = {
            let base = req
                .reason
                .as_deref()
                .map(str::trim)
                .filter(|r| !r.is_empty())
                .map(str::to_string);
            if missing_kinds.is_empty() {
                base
            } else {
                let note = format!(
                    "approved with missing documents: {}",
                    missing_kinds.join(", ")
                );
                Some(match base {
                    Some(b) => format!("{b} ({note})"),
                    None => note,
                })
            }
        };
        record_admin_audit(
            &mut tx,
            &auth.user_id,
            "kyc_review_approve",
            "store",
            &store_id,
            Some(&status),
            Some("approved"),
            client_ip.as_deref(),
            audit_reason.as_deref(),
        )
        .await?;
    } else {
        let reason = req.reason.as_deref().unwrap_or("").trim().to_string();
        let flipped = sqlx::query(
            "UPDATE seller_kyc SET status = 'rejected', rejection_reason = ?,
             reviewed_by = ?, reviewed_at = datetime('now'), updated_at = datetime('now')
             WHERE store_id = ? AND status = ?",
        )
        .bind(&reason)
        .bind(&auth.user_id)
        .bind(&store_id)
        .bind(&status)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if flipped == 0 {
            return Err(ApiError::Conflict(
                "kyc status changed during review; reload and retry".into(),
            ));
        }
        record_admin_audit(
            &mut tx,
            &auth.user_id,
            "kyc_review_reject",
            "store",
            &store_id,
            Some(&status),
            Some("rejected"),
            client_ip.as_deref(),
            Some(&reason),
        )
        .await?;
        unpublish_store_products_tx(&mut tx, &store_id).await?;
    }
    tx.commit().await?;
    // Notify the store owner (best-effort, after commit; kind "kyc"
    // has no mute toggle — a verification decision always lands).
    if let Some(owner) = &store.owner_user_id {
        let (key, title, body) = if decision == "approve" {
            (
                "kyc_approved",
                format!("Your store {} is verified", store.name),
                "KYC approved — you can now publish products.".to_string(),
            )
        } else {
            (
                "kyc_rejected",
                format!("KYC for {} was not approved", store.name),
                req.reason.as_deref().unwrap_or("").trim().to_string(),
            )
        };
        let _ = notify(
            &state.pool,
            owner,
            "kyc",
            &title,
            &body,
            None,
            Some("/commerce.html?view=seller&tab=kyc"),
            Some(key),
            &json!({ "store": store.name }),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(
        admin_kyc_record(&state.pool, &store_id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

async fn get_dashboard(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<DashboardView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let total_products: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE store_id = ? AND deleted = 0")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    let total_orders: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM orders WHERE store_id = ?")
        .bind(&store_id)
        .fetch_one(&state.pool)
        .await?;
    let pending_orders: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM orders WHERE store_id = ? AND status IN ('placed', 'confirmed')",
    )
    .bind(&store_id)
    .fetch_one(&state.pool)
    .await?;
    // Low stock, unified definition (same as the products chip and
    // the inventory filter): stock 1–5 — product stock > 0 AND <=
    // threshold, OR any variant stock 1–5. Stock 0 is out of stock,
    // never low stock (Loop 5: the old query had no `stock > 0`
    // guard, so all 19 zero-stock products counted as "low stock").
    let low_stock_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM products p WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' \
         AND p.stock > 0 AND (p.stock <= ? OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.stock > 0 AND v.stock <= ?))",
    )
    .bind(&store_id)
    .bind(LOW_STOCK_THRESHOLD)
    .bind(LOW_STOCK_THRESHOLD)
    .fetch_one(&state.pool)
    .await?;
    // Revenue = completed orders, gross minus 5% fee minus refunds
    // (same definition as finances.net_revenue, so the two reconcile).
    let fin = compute_finances(&state.pool, &store_id).await?;
    let recent_rows = sqlx::query(
        "SELECT o.*, (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) AS item_count
         FROM orders o WHERE o.store_id = ? ORDER BY o.placed_at DESC LIMIT 5",
    )
    .bind(&store_id)
    .fetch_all(&state.pool)
    .await?;
    let mut recent_orders = Vec::new();
    for r in &recent_rows {
        recent_orders.push(order_row_from_row(r)?);
    }
    Ok(Json(ApiResponse::new(DashboardView {
        total_products,
        total_orders,
        revenue: fin.net_revenue,
        pending_orders,
        low_stock_count,
        recent_orders,
    })))
}

// ---------------------------------------------------------------------------
// Seller reviews + Q&A (Loop 9, K1)
// ---------------------------------------------------------------------------

/// One review on the seller's own product, shaped like the public
/// store-feedback item (`StoreFeedbackItem`) so the seller dashboard
/// renders it the same way. `buyer_name` resolves exactly as the
/// public endpoint does (`reviewer_name`, else the user's name, else
/// "Anonymous"); `verified_purchase` uses the same delivered/
/// completed-order check as the public review list. `helpful_count`
/// is the `reviews.helpful` column. Reviews live in the `reviews`
/// table (there is no `product_reviews` table).
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SellerReviewItem {
    pub id: String,
    pub product_id: String,
    pub product_name: String,
    pub buyer_name: String,
    pub rating: i64,
    pub title: Option<String>,
    pub body: String,
    pub verified_purchase: bool,
    pub helpful_count: i64,
    pub created_at: String,
}

/// Exact response shape for GET /api/v1/seller/reviews (bare object,
/// NOT the `{"data": ...}` envelope — the frontend `api()` helper
/// returns a bare object as-is). `store_rating` is the mean rating
/// over the seller's reviews, rounded to 2dp, or null when the seller
/// has no reviews.
#[derive(Debug, Serialize)]
pub struct SellerReviewsResponse {
    pub reviews: Vec<SellerReviewItem>,
    pub total: u64,
    pub store_rating: Option<f64>,
    pub review_count: u64,
}

/// GET /api/v1/seller/reviews — reviews on the calling seller's own
/// products, newest first, paginated (`?page=` / `?per_page=`,
/// default 20). Scoped strictly to the seller's store: another
/// seller's reviews never appear. Draft products' reviews are
/// included (a seller must see feedback even on a product they later
/// drafted); deleted products are excluded.
async fn list_seller_reviews(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
) -> Result<Json<SellerReviewsResponse>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let scope = "FROM reviews r JOIN products p ON p.id = r.product_id \
                 WHERE p.store_id = ? AND p.deleted = 0";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) {scope}"))
        .bind(&store_id)
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let reviews: Vec<SellerReviewItem> = sqlx::query_as(
        "SELECT r.id, r.product_id, p.name AS product_name, \
         COALESCE(r.reviewer_name, u.name, 'Anonymous') AS buyer_name, \
         r.rating, r.title, r.body, \
         EXISTS (SELECT 1 FROM orders o JOIN order_items oi ON oi.order_id = o.id \
          WHERE o.user_id = r.user_id AND oi.product_id = r.product_id \
          AND o.status IN ('delivered', 'completed')) AS verified_purchase, \
         r.helpful AS helpful_count, r.created_at \
         FROM reviews r JOIN products p ON p.id = r.product_id \
         LEFT JOIN users u ON u.id = r.user_id \
         WHERE p.store_id = ? AND p.deleted = 0 \
         ORDER BY r.created_at DESC, r.id DESC LIMIT ? OFFSET ?",
    )
    .bind(&store_id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    let avg: Option<f64> = sqlx::query_scalar(&format!("SELECT AVG(r.rating) {scope}"))
        .bind(&store_id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(SellerReviewsResponse {
        reviews,
        total: total.max(0) as u64,
        store_rating: avg.map(|a| (a * 100.0).round() / 100.0),
        review_count: total.max(0) as u64,
    }))
}

/// One buyer question on the seller's own product. `asker_name` is
/// the asking user's name, or "A buyer" when the question has no
/// recorded asker (migration-014 rows predate the `user_id` column) —
/// never an invented name. `answer` is null until answered.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct SellerQaItem {
    pub id: String,
    pub product_id: String,
    pub product_name: String,
    pub asker_name: String,
    pub question: String,
    pub answer: Option<String>,
    pub created_at: String,
}

/// Exact response shape for GET /api/v1/seller/qa (bare object, same
/// envelope note as [`SellerReviewsResponse`]).
#[derive(Debug, Serialize)]
pub struct SellerQaResponse {
    pub questions: Vec<SellerQaItem>,
    pub total: u64,
}

/// GET /api/v1/seller/qa — buyer questions on the calling seller's
/// own products, newest first, paginated (`?page=` / `?per_page=`,
/// default 20). Scoped strictly to the seller's store; deleted
/// products are excluded.
async fn list_seller_qa(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
) -> Result<Json<SellerQaResponse>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM product_qa q JOIN products p ON p.id = q.product_id \
         WHERE p.store_id = ? AND p.deleted = 0",
    )
    .bind(&store_id)
    .fetch_one(&state.pool)
    .await?;
    let (page, per_page) = pagination.normalized();
    let questions: Vec<SellerQaItem> = sqlx::query_as(
        "SELECT q.id, q.product_id, p.name AS product_name, \
         COALESCE(u.name, 'A buyer') AS asker_name, \
         q.question, q.answer, q.created_at \
         FROM product_qa q JOIN products p ON p.id = q.product_id \
         LEFT JOIN users u ON u.id = q.user_id \
         WHERE p.store_id = ? AND p.deleted = 0 \
         ORDER BY q.created_at DESC, q.id DESC LIMIT ? OFFSET ?",
    )
    .bind(&store_id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(SellerQaResponse {
        questions,
        total: total.max(0) as u64,
    }))
}

fn order_row_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<OrderRow> {
    Ok(OrderRow {
        id: row.try_get("id")?,
        order_number: row.try_get("order_number")?,
        status: row.try_get("status")?,
        subtotal: row.try_get("subtotal")?,
        discount_total: row.try_get("discount_total")?,
        shipping_fee: row.try_get("shipping_fee")?,
        total: row.try_get("total")?,
        refund_total: row.try_get("refund_total").unwrap_or(0),
        recipient: row.try_get("recipient")?,
        buyer_note: row.try_get("buyer_note").unwrap_or(None),
        city: row.try_get("city")?,
        payment_method: row.try_get("payment_method")?,
        shipping_method: row
            .try_get("shipping_method")
            .unwrap_or_else(|_| "standard".into()),
        carrier: row.try_get("carrier").unwrap_or(None),
        tracking_number: row.try_get("tracking_number").unwrap_or(None),
        ship_by: row.try_get("ship_by").unwrap_or(None),
        deleted: row.try_get::<i64, _>("deleted").unwrap_or(0) != 0,
        item_count: row.try_get("item_count").unwrap_or(0),
        placed_at: row.try_get("placed_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

fn product_row_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<ProductRow> {
    let choice: i64 = row.try_get("choice")?;
    let free_shipping: i64 = row.try_get("free_shipping")?;
    Ok(ProductRow {
        id: row.try_get("id")?,
        store_id: row.try_get("store_id")?,
        category: row.try_get("category")?,
        sub: row.try_get("sub")?,
        name: row.try_get("name")?,
        price: row.try_get("price")?,
        original: row.try_get("original")?,
        discount: row.try_get("discount")?,
        stock: row.try_get("stock")?,
        brand: row.try_get("brand")?,
        choice: choice != 0,
        free_shipping: free_shipping != 0,
        status: row
            .try_get("status")
            .unwrap_or_else(|_| "active".to_string()),
        sold: row.try_get("sold")?,
        rating: row.try_get("rating")?,
        created_at: row.try_get("created_at")?,
        // 058 fields; `try_get` with defaults so a partial SELECT
        // (none today) degrades to empty instead of 500ing.
        seller_sku: row.try_get("seller_sku").unwrap_or(None),
        slug: row.try_get("slug").unwrap_or(None),
        reject_reason: row.try_get("reject_reason").unwrap_or(None),
        video_url: row.try_get("video_url").unwrap_or(None),
        search_keywords: row.try_get("search_keywords").unwrap_or(None),
        condition: row.try_get("condition").unwrap_or(None),
        model_number: row.try_get("model_number").unwrap_or(None),
        origin_country: row.try_get("origin_country").unwrap_or(None),
        sale_start: row.try_get("sale_start").unwrap_or(None),
        sale_end: row.try_get("sale_end").unwrap_or(None),
        warranty_type: row
            .try_get::<Option<String>, _>("warranty_type")
            .unwrap_or(None)
            .unwrap_or_else(|| "none".to_string()),
        warranty_months: row.try_get("warranty_months").unwrap_or(None),
        warranty_policy: row.try_get("warranty_policy").unwrap_or(None),
        package_weight_g: row.try_get("package_weight_g").unwrap_or(None),
        package_length_cm: row.try_get("package_length_cm").unwrap_or(None),
        package_width_cm: row.try_get("package_width_cm").unwrap_or(None),
        package_height_cm: row.try_get("package_height_cm").unwrap_or(None),
        processing_days: row.try_get("processing_days").unwrap_or(None),
        shipping_template_id: row.try_get("shipping_template_id").unwrap_or(None),
        attribute_values: Vec::new(),
        // Only list_products selects this column (first-image
        // subquery); every other caller gets None.
        image_url: row.try_get("image_url").unwrap_or(None),
    })
}

/// Seller variant view from a `product_variants` row (058 matrix
/// fields included; `price` = absolute when product price known).
fn variant_view_from_row(
    row: &sqlx::sqlite::SqliteRow,
    product_price: Option<i64>,
) -> Result<VariantView> {
    let price_delta: i64 = row.try_get("price_delta")?;
    let options_json: Option<String> = row.try_get("options_json").unwrap_or(None);
    Ok(VariantView {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        price_delta,
        stock: row.try_get("stock")?,
        sku: row.try_get("sku").unwrap_or(None),
        image_path: row.try_get("image_path").unwrap_or(None),
        options: options_json
            .as_deref()
            .and_then(|t| serde_json::from_str(t).ok()),
        weight_g: row.try_get("weight_g").unwrap_or(None),
        price: product_price.map(|p| p + price_delta),
    })
}

/// Trimmed non-empty text or None (058 clearable-field normaliser).
fn clean_opt(v: Option<&str>) -> Option<String> {
    v.map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// A shipping template may only be bound to its owner's products.
async fn require_own_shipping_template(
    pool: &SqlitePool,
    store_id: &str,
    template_id: Option<&str>,
) -> Result<()> {
    let Some(template_id) = template_id.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let owner: Option<String> =
        sqlx::query_scalar("SELECT store_id FROM shipping_templates WHERE id = ?")
            .bind(template_id)
            .fetch_optional(pool)
            .await?;
    match owner {
        None => Err(ApiError::BadRequest(format!(
            "unknown shipping_template_id '{template_id}'"
        ))),
        Some(owner) if owner != store_id => Err(ApiError::BadRequest(
            "shipping_template_id belongs to another store".into(),
        )),
        _ => Ok(()),
    }
}

/// Seller SKU uniqueness within the store (058 partial unique index
/// is the backstop; this gives the friendly 409 first).
async fn require_seller_sku_free(
    pool: &SqlitePool,
    store_id: &str,
    seller_sku: Option<&str>,
    exclude_product_id: Option<&str>,
) -> Result<()> {
    let Some(sku) = seller_sku.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    let taken: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM products WHERE store_id = ? AND seller_sku = ? \
         AND deleted = 0 AND (? IS NULL OR id <> ?)",
    )
    .bind(store_id)
    .bind(sku)
    .bind(exclude_product_id)
    .bind(exclude_product_id)
    .fetch_one(pool)
    .await?;
    if taken > 0 {
        return Err(ApiError::Conflict(format!(
            "seller_sku '{sku}' is already used by another product in your store"
        )));
    }
    Ok(())
}

/// Normalise a coupon `expires_at` for storage (seller P2: expiry
/// string compare). Sellers may send RFC 3339 with an offset, a
/// `T`-separated datetime, or a bare date; stored verbatim, those
/// strings compare wrongly against SQLite `datetime('now')`
/// (`YYYY-MM-DD HH:MM:SS` UTC) in the product-listing query — a
/// bare date read as expired from 00:00 that day, a +06:00 offset
/// shifted by six hours. Store the canonical UTC form the shared
/// parser (`parse_coupon_expires`, bare date = end of day) yields,
/// so string comparison and parsed comparison agree. Unparsable
/// values pass through unchanged: validation rejects them on the
/// create/update paths before storage, and a legacy unparsable row
/// keeps failing closed at checkout.
fn normalize_coupon_expires(expires_at: Option<&str>) -> Option<String> {
    let raw = expires_at?;
    match parse_coupon_expires(raw.trim()) {
        Some(dt) => Some(dt.format("%Y-%m-%d %H:%M:%S").to_string()),
        None => Some(raw.to_string()),
    }
}

#[allow(clippy::too_many_arguments)]
async fn insert_coupon_row(
    pool: &SqlitePool,
    code: &str,
    kind: &str,
    percent: i64,
    off: i64,
    min_spend: i64,
    scope: &str,
    max_discount: Option<i64>,
    expires_at: Option<&str>,
    product_id: Option<&str>,
    store_id: Option<&str>,
    is_select: bool,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO product_coupons
         (id, product_id, store_id, code, kind, percent, off, min_spend, scope, max_discount, expires_at, active, is_select)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(product_id)
    .bind(store_id)
    .bind(code)
    .bind(kind)
    .bind(percent)
    .bind(off)
    .bind(min_spend)
    .bind(scope)
    // L11 P0: max_discount 0 means "no cap" (the seller form's
    // promise) — normalize it to NULL on write so a 0-cap row is
    // never stored. A genuine cap is always > 0.
    .bind(max_discount.filter(|m| *m != 0))
    .bind(normalize_coupon_expires(expires_at))
    .bind(is_select as i64)
    .execute(pool)
    .await?;
    Ok(())
}

/// Shared single-product insert (used by POST /products and bulk import).
async fn insert_product(
    pool: &SqlitePool,
    store_id: &str,
    req: &CreateProductRequest,
) -> Result<ProductRow> {
    validate_product(req)?;
    // Brand-impersonation guard (slice_b4): reserved platform names
    // and registered brands may only be claimed as the guard allows.
    super::slice_b4::guard_brand_claim(pool, store_id, req.brand.as_deref()).await?;
    // P1 AFF- reservation also covers the product-create coupon.
    if let Some(c) = &req.coupon {
        reject_aff_code(&c.code)?;
        // The product-create coupon is minted active: same OFF gate
        // as POST /seller/coupons.
        require_coupons_enabled(pool).await?;
    }
    let category_exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ?")
        .bind(&req.category)
        .fetch_one(pool)
        .await?;
    if category_exists == 0 {
        return Err(ApiError::BadRequest(format!(
            "unknown category '{}'",
            req.category
        )));
    }
    // B4-15: `sub`, when supplied, must be a subcategory of the category.
    // An empty string is a clear, not a subcategory id.
    let sub = req
        .sub
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if let Some(sub) = &sub {
        let sub_ok: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ? AND parent_id = ?")
                .bind(sub)
                .bind(&req.category)
                .fetch_one(pool)
                .await?;
        if sub_ok == 0 {
            return Err(ApiError::BadRequest(format!(
                "unknown subcategory '{sub}' for category '{}'",
                req.category
            )));
        }
    }
    // B4-15: validate_product already 400s when original < price, so no
    // silent raise here any more.
    let original = req.original.unwrap_or(req.price);
    // Full-scan 2026-12-18 P1 #14 (fake was-price): a NEW product
    // has no price history, so its was-price claim is capped at
    // 2x the selling price (50% off). Declaring original = 10x
    // price for an instant 90%-off SuperDeals badge is rejected;
    // a deeper was-price becomes available on update once the
    // product has actually carried that price (price history,
    // migration 054). Drafts are capped too — the claim is stored
    // on the row and would publish unchanged later.
    if !was_price_allowed(req.price, original, None) {
        return Err(ApiError::BadRequest(format!(
            "original price ৳{original} is more than 2x the selling price ৳{}; \
             a deeper was-price needs price history at that level first",
            req.price
        )));
    }
    // validate_product has bounded original/discount; i128 anyway.
    let discount = req.discount.unwrap_or_else(|| {
        if original > req.price {
            ((original - req.price) as i128 * 100 / original as i128) as i64
        } else {
            0
        }
    });
    // The `active` default here is only a fallback: both callers
    // (create + bulk) rewrite `req.status` to the *effective* status
    // through the KYC publish gate first — an omitted status reaches
    // here as `draft` for an unapproved seller, never as `active`.
    // 058 QC: `active`/`pending_review` are publish intent; the
    // stored status is `pending_review` while QC is required
    // (platform setting), else `active`. Draft stays draft.
    let requested = req.status.clone().unwrap_or_else(|| "active".to_string());
    let publish_intent = matches!(requested.as_str(), "active" | "pending_review");
    let status = if publish_intent {
        crate::product_ext::publish_status(pool).await.to_string()
    } else {
        "draft".to_string()
    };
    // 058: dynamic category attributes — validated against the
    // category schema; required attributes are enforced on publish
    // (drafts may be incomplete), bulk publish reports the row error.
    let attribute_values = crate::product_ext::validate_attribute_values(
        pool,
        &req.category,
        sub.as_deref(),
        req.attribute_values.as_deref().unwrap_or(&[]),
        publish_intent,
    )
    .await?;
    require_own_shipping_template(pool, store_id, req.shipping_template_id.as_deref()).await?;
    require_seller_sku_free(pool, store_id, req.seller_sku.as_deref(), None).await?;
    // Slug: seller-supplied must be free (409); absent auto-generates
    // from the name, uniquified with -2, -3, ...
    let slug = match clean_opt(req.slug.as_deref()) {
        Some(wanted) => {
            let taken: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE slug = ?")
                .bind(&wanted)
                .fetch_one(pool)
                .await?;
            if taken > 0 {
                return Err(ApiError::Conflict(format!(
                    "slug '{wanted}' is already used by another product"
                )));
            }
            wanted
        }
        None => crate::product_ext::unique_slug(pool, req.name.trim(), None).await?,
    };
    let id = Uuid::new_v4().to_string();
    // BEGIN IMMEDIATE: publish-gate recheck, image-ownership check
    // and the insert are atomic against KYC/suspension decisions
    // and rival image references (2026-12-18 races).
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    if publish_intent {
        require_publish_allowed_tx(&mut tx, store_id).await?;
    }
    if let Some(images) = &req.images {
        check_image_urls_owned(&mut tx, store_id, images).await?;
    }
    // Seller attack-test 2026-12-29: variant image_path skipped the
    // foreign-image ownership check product images get.
    if let Some(variants) = &req.variants {
        let urls: Vec<String> = variants
            .iter()
            .filter_map(|v| clean_opt(v.image_path.as_deref()))
            .collect();
        check_image_urls_owned(&mut tx, store_id, &urls).await?;
    }
    sqlx::query(
        "INSERT INTO products
         (id, store_id, category, sub, name, description, price, original, discount,
          stock, brand, choice, free_shipping, max_per_shopper, status,
          seller_sku, slug, search_keywords, condition, model_number, origin_country,
          sale_start, sale_end, video_url, warranty_type, warranty_months,
          warranty_policy, package_weight_g, package_length_cm, package_width_cm,
          package_height_cm, processing_days, shipping_template_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?,
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(store_id)
    .bind(&req.category)
    .bind(&sub)
    .bind(req.name.trim())
    .bind(req.description.clone().unwrap_or_default())
    .bind(req.price)
    .bind(original)
    .bind(discount)
    .bind(req.stock.unwrap_or(0))
    .bind(
        req.brand
            .as_deref()
            .map(str::trim)
            .filter(|v| !v.is_empty()),
    )
    // Logical scan 2026-12-14 (seller P1): Nook Choice is a
    // platform-awarded badge; a seller-supplied `choice: true`
    // was stored unchecked (self-award). Creation always starts
    // unbadged — only an admin/platform path may award it. The
    // field is ignored rather than 400d because the current
    // seller form always sends it.
    .bind(false)
    .bind(req.free_shipping.unwrap_or(false))
    .bind(req.max_per_shopper)
    .bind(&status)
    .bind(clean_opt(req.seller_sku.as_deref()))
    .bind(&slug)
    .bind(clean_opt(req.search_keywords.as_deref()))
    .bind(normalize_condition(req.condition.as_deref()))
    .bind(clean_opt(req.model_number.as_deref()))
    .bind(clean_opt(req.origin_country.as_deref()))
    .bind(clean_opt(req.sale_start.as_deref()))
    .bind(clean_opt(req.sale_end.as_deref()))
    .bind(clean_opt(req.video_url.as_deref()))
    .bind(
        clean_opt(req.warranty_type.as_deref())
            .map(|v| v.to_ascii_lowercase())
            .unwrap_or_else(|| "none".to_string()),
    )
    .bind(req.warranty_months)
    .bind(clean_opt(req.warranty_policy.as_deref()))
    .bind(req.package_weight_g)
    .bind(req.package_length_cm)
    .bind(req.package_width_cm)
    .bind(req.package_height_cm)
    .bind(req.processing_days)
    .bind(clean_opt(req.shipping_template_id.as_deref()))
    .execute(&mut *tx)
    .await?;
    if let Some(variants) = &req.variants {
        for v in variants {
            sqlx::query(
                "INSERT INTO product_variants
                 (id, product_id, name, price_delta, stock, sku, image_path, options_json, weight_g)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&id)
            .bind(v.effective_name())
            .bind(v.effective_delta(req.price))
            .bind(v.stock.unwrap_or(0))
            .bind(clean_opt(v.sku.as_deref()))
            .bind(clean_opt(v.image_path.as_deref()))
            .bind(v.options.as_ref().map(|o| o.to_string()))
            .bind(v.weight_g)
            .execute(&mut *tx)
            .await?;
        }
    }
    insert_attributes(&mut tx, &id, req.attributes.as_ref()).await?;
    crate::product_ext::replace_attribute_values_tx(&mut tx, &id, &attribute_values).await?;
    // Price history (migration 054): the birth price/original is
    // the first evidence row for future was-price claims.
    sqlx::query(
        "INSERT INTO product_price_history (id, product_id, price, original, status) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(req.price)
    .bind(original)
    .bind(&status)
    .execute(&mut *tx)
    .await?;
    if let Some(images) = &req.images {
        let images = dedupe_image_urls(images);
        for (i, url) in images.iter().enumerate() {
            sqlx::query(
                "INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&id)
            .bind(url)
            .bind(i as i64)
            .execute(&mut *tx)
            .await?;
        }
        if let Some(first) = images.first() {
            sqlx::query("UPDATE products SET image_path = ? WHERE id = ?")
                .bind(first)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
        }
    }
    if let Some(c) = &req.coupon {
        let code = c.code.trim().to_uppercase();
        sqlx::query(
            "INSERT INTO product_coupons
             (id, product_id, store_id, code, kind, percent, off, min_spend, scope, max_discount, expires_at, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'product', ?, ?, 1)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .bind(store_id)
        .bind(&code)
        .bind(&c.kind)
        .bind(c.percent.unwrap_or(0))
        .bind(c.off.unwrap_or(0))
        .bind(c.min_spend.unwrap_or(0))
        // L11 P0: a product coupon's max_discount 0 also means "no
        // cap" — normalize to NULL, same as insert_coupon_row.
        .bind(c.max_discount.filter(|m| *m != 0))
        .bind(normalize_coupon_expires(c.expires_at.as_deref()))
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM products WHERE id = ?")
        .bind(&id)
        .fetch_one(pool)
        .await?;
    let mut product = product_row_from_row(&row)?;
    product.attribute_values = crate::product_ext::attribute_values_for_product(pool, &id).await?;
    Ok(product)
}

async fn insert_attributes(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    product_id: &str,
    attributes: Option<&serde_json::Value>,
) -> Result<()> {
    let Some(attrs) = attributes else {
        return Ok(());
    };
    match attrs {
        serde_json::Value::Object(map) => {
            for (k, v) in map {
                if let Some(s) = v.as_str() {
                    sqlx::query(
                        "INSERT OR REPLACE INTO product_attributes (product_id, key, value) VALUES (?, ?, ?)",
                    )
                    .bind(product_id)
                    .bind(k.trim())
                    .bind(s)
                    .execute(&mut **tx)
                    .await?;
                }
            }
        }
        serde_json::Value::Array(rows) => {
            for item in rows {
                let (Some(k), Some(v)) = (
                    item.get("key").and_then(|x| x.as_str()),
                    item.get("value").and_then(|x| x.as_str()),
                ) else {
                    continue;
                };
                sqlx::query(
                    "INSERT OR REPLACE INTO product_attributes (product_id, key, value) VALUES (?, ?, ?)",
                )
                .bind(product_id)
                .bind(k.trim())
                .bind(v)
                .execute(&mut **tx)
                .await?;
            }
        }
        _ => {}
    }
    Ok(())
}

async fn fetch_product_detail(pool: &SqlitePool, product_id: &str) -> Result<ProductDetail> {
    let row = sqlx::query("SELECT * FROM products WHERE id = ? AND deleted = 0")
        .bind(product_id)
        .fetch_optional(pool)
        .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    let base = product_row_from_row(&row)?;
    let description: String = row.try_get("description")?;
    let max_per_shopper: Option<i64> = row.try_get("max_per_shopper")?;
    let variant_rows =
        sqlx::query("SELECT * FROM product_variants WHERE product_id = ? ORDER BY rowid")
            .bind(product_id)
            .fetch_all(pool)
            .await?;
    let mut variants = Vec::new();
    for v in &variant_rows {
        variants.push(variant_view_from_row(v, Some(base.price))?);
    }
    let attr_rows =
        sqlx::query("SELECT key, value FROM product_attributes WHERE product_id = ? ORDER BY key")
            .bind(product_id)
            .fetch_all(pool)
            .await?;
    let mut attrs = serde_json::Map::new();
    for a in &attr_rows {
        let k: String = a.try_get("key")?;
        let v: String = a.try_get("value")?;
        attrs.insert(k, serde_json::Value::String(v));
    }
    let img_rows =
        sqlx::query("SELECT url FROM product_images WHERE product_id = ? ORDER BY position")
            .bind(product_id)
            .fetch_all(pool)
            .await?;
    let images: Vec<String> = img_rows
        .iter()
        .map(|r| r.try_get("url"))
        .collect::<std::result::Result<_, _>>()?;
    let mut base = base;
    base.attribute_values =
        crate::product_ext::attribute_values_for_product(pool, product_id).await?;
    Ok(ProductDetail {
        row: base,
        description,
        max_per_shopper,
        attributes: serde_json::Value::Object(attrs),
        variants,
        images,
    })
}

/// Seller's own store id for a product, plus 404 when the product is unknown.
async fn product_store_id(pool: &SqlitePool, product_id: &str) -> Result<Option<String>> {
    let row = sqlx::query("SELECT store_id FROM products WHERE id = ? AND deleted = 0")
        .bind(product_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.try_get("store_id").unwrap_or_default()))
}

async fn list_products(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(filter): Query<StatusFilter>,
) -> Result<Json<Paginated<ProductRow>>> {
    require_seller(&auth)?;
    let scope = list_scope(&state.pool, &auth).await?;
    let (page, per_page) = pagination.normalized();
    let offset = pagination.offset();
    // Status is derived: draft = status column; out_of_stock / low_stock
    // from stock; active = listed with stock. `low_stock` uses the
    // unified definition (stock 1–5: product stock > 0 AND <=
    // threshold, OR any variant stock 1–5 — same as the dashboard and
    // the inventory filter). Stock 0 is out of stock, never low stock.
    let (status_sql, stock_sql): (String, String) = match filter.status.as_deref() {
        Some("draft") => ("AND status = 'draft'".to_string(), String::new()),
        Some("pending_review") => ("AND status = 'pending_review'".to_string(), String::new()),
        Some("rejected") => ("AND status = 'rejected'".to_string(), String::new()),
        Some("out_of_stock") => (String::new(), "AND stock = 0".to_string()),
        Some("low_stock") => (
            // Loop 6: active-only, like the dashboard — a draft is not
            // sellable, so a draft with stock 3 must not appear in a
            // filter whose chip/total excludes it.
            "AND status = 'active'".to_string(),
            format!(
                "AND stock > 0 AND (stock <= {LOW_STOCK_THRESHOLD} OR EXISTS \
                 (SELECT 1 FROM product_variants v WHERE v.product_id = products.id \
                 AND v.stock > 0 AND v.stock <= {LOW_STOCK_THRESHOLD}))"
            ),
        ),
        Some("active") => (
            "AND status = 'active'".to_string(),
            "AND stock > 0".to_string(),
        ),
        Some(other) => {
            return Err(ApiError::BadRequest(format!(
                "unknown status filter '{other}' \
                 (active|draft|pending_review|rejected|out_of_stock|low_stock)"
            )));
        }
        None => (String::new(), String::new()),
    };
    let store_sql = scope.as_deref().map(|_| "AND store_id = ?").unwrap_or("");
    // L4-B P1-3: whole-store chip counts (same definitions as the
    // tab's chips/filters), independent of the page and of any filter
    // the list itself is showing. Low stock is active-only (Loop 6):
    // the dashboard already required status='active', and a draft
    // with stock 3 split the chip (59) from the Overview alert (58).
    let counts_sql = format!(
        "SELECT
           SUM(CASE WHEN status = 'active' AND stock > 0 THEN 1 ELSE 0 END),
           SUM(CASE WHEN status = 'draft' THEN 1 ELSE 0 END),
           SUM(CASE WHEN status = 'active' AND stock > 0 AND (stock <= {LOW_STOCK_THRESHOLD} OR EXISTS \
             (SELECT 1 FROM product_variants v WHERE v.product_id = products.id \
              AND v.stock > 0 AND v.stock <= {LOW_STOCK_THRESHOLD})) THEN 1 ELSE 0 END),
           SUM(CASE WHEN stock = 0 THEN 1 ELSE 0 END),
           SUM(CASE WHEN status = 'pending_review' THEN 1 ELSE 0 END),
           SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END)
         FROM products WHERE deleted = 0 {store_sql}"
    );
    let mut counts_q = sqlx::query(&counts_sql);
    if let Some(s) = &scope {
        counts_q = counts_q.bind(s);
    }
    let counts_row = counts_q.fetch_one(&state.pool).await?;
    let counts = ListCounts {
        active: counts_row.try_get::<i64, _>(0).unwrap_or(0).max(0) as u64,
        draft: counts_row.try_get::<i64, _>(1).unwrap_or(0).max(0) as u64,
        low_stock: counts_row.try_get::<i64, _>(2).unwrap_or(0).max(0) as u64,
        out_of_stock: counts_row.try_get::<i64, _>(3).unwrap_or(0).max(0) as u64,
        pending_review: counts_row.try_get::<i64, _>(4).unwrap_or(0).max(0) as u64,
        rejected: counts_row.try_get::<i64, _>(5).unwrap_or(0).max(0) as u64,
    };
    // L4-B P1-3: search / department / sort run on the server, so a
    // filtered list paginates correctly instead of filtering one
    // loaded page client-side.
    let mut extra_sql = String::new();
    let mut search_like: Option<String> = None;
    if let Some(q) = filter
        .search
        .as_deref()
        .map(str::trim)
        .filter(|q| !q.is_empty())
    {
        let escaped = q
            .replace('\\', "\\\\")
            .replace('%', "\\%")
            .replace('_', "\\_");
        search_like = Some(format!("%{escaped}%"));
        extra_sql.push_str(
            " AND (name LIKE ? ESCAPE '\\' OR id LIKE ? ESCAPE '\\' \
             OR seller_sku LIKE ? ESCAPE '\\' OR slug LIKE ? ESCAPE '\\')",
        );
    }
    let mut category: Option<&str> = None;
    if let Some(c) = filter.category.as_deref().filter(|c| !c.is_empty()) {
        category = Some(c);
        extra_sql.push_str(" AND category = ?");
    }
    let order_sql = match filter.sort.as_deref() {
        None | Some("newest") => "ORDER BY created_at DESC, rowid DESC",
        Some("price-asc") => "ORDER BY price ASC, created_at DESC, rowid DESC",
        Some("price-desc") => "ORDER BY price DESC, created_at DESC, rowid DESC",
        Some("bestsellers") => "ORDER BY sold DESC, created_at DESC, rowid DESC",
        Some(other) => {
            return Err(ApiError::BadRequest(format!(
                "unknown sort '{other}' (newest|price-asc|price-desc|bestsellers)"
            )));
        }
    };
    let count_sql = format!(
        "SELECT COUNT(*) FROM products WHERE deleted = 0 {store_sql} {status_sql} {stock_sql} {extra_sql}"
    );
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
    if let Some(s) = &scope {
        count_q = count_q.bind(s);
    }
    if let Some(like) = &search_like {
        count_q = count_q.bind(like).bind(like).bind(like).bind(like);
    }
    if let Some(c) = category {
        count_q = count_q.bind(c);
    }
    let total = count_q.fetch_one(&state.pool).await? as u64;
    let list_sql = format!(
        "SELECT *, (SELECT url FROM product_images WHERE product_id = products.id ORDER BY position LIMIT 1) AS image_url \
         FROM products WHERE deleted = 0 {store_sql} {status_sql} {stock_sql} {extra_sql}
         {order_sql} LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql);
    if let Some(s) = &scope {
        list_q = list_q.bind(s);
    }
    if let Some(like) = &search_like {
        list_q = list_q.bind(like).bind(like).bind(like).bind(like);
    }
    if let Some(c) = category {
        list_q = list_q.bind(c);
    }
    let rows = list_q
        .bind(per_page as i64)
        .bind(offset as i64)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(product_row_from_row(r)?);
    }
    // 058: attribute values for the page in one batch query.
    let page_ids: Vec<String> = items.iter().map(|i| i.id.clone()).collect();
    let mut attr_map =
        crate::product_ext::attribute_values_for_products(&state.pool, &page_ids).await?;
    for item in &mut items {
        item.attribute_values = attr_map.remove(&item.id).unwrap_or_default();
    }
    let _ = page;
    Ok(Json(
        Paginated::new(items, total, &pagination).with_counts(counts),
    ))
}

/// One scored listing in the diagnosis view.
#[derive(Debug, Serialize)]
struct DiagnosisItem {
    id: String,
    name: String,
    score: i64,
    label: String,
    missing: Vec<String>,
}

#[derive(Debug, Serialize)]
struct DiagnosisCounts {
    good: u64,
    fair: u64,
    needs_work: u64,
    total: u64,
}

#[derive(Debug, Serialize)]
struct DiagnosisList {
    items: Vec<DiagnosisItem>,
    total: u64,
    page: u32,
    per_page: u32,
    total_pages: u32,
    counts: DiagnosisCounts,
}

#[derive(Debug, Deserialize)]
struct DiagnosisFilter {
    filter: Option<String>,
}

/// Score one listing exactly like the frontend `qualityScore()` in
/// seller.js (name 20, 3+ photos 25, description 50+ chars 20,
/// 3+ specs/attributes 20, any variant 15; Good 80+, Fair 50+,
/// else Needs work) — same thresholds, same `missing` wording, so the
/// server view and the editor's score can never disagree.
fn diagnose_product(
    id: &str,
    name: &str,
    desc_len: i64,
    img_n: i64,
    attr_n: i64,
    var_n: i64,
) -> DiagnosisItem {
    let mut score = 0;
    let mut missing: Vec<String> = Vec::new();
    if !name.trim().is_empty() {
        score += 20;
    } else {
        missing.push("product title".to_string());
    }
    if img_n >= 3 {
        score += 25;
    } else {
        missing.push(format!("{} more photo(s) to reach 3", 3 - img_n));
    }
    if desc_len >= 50 {
        score += 20;
    } else {
        missing.push("description of at least 50 characters".to_string());
    }
    if attr_n >= 3 {
        score += 20;
    } else {
        missing.push("at least 3 specification rows".to_string());
    }
    if var_n > 0 {
        score += 15;
    } else {
        missing.push("size or colour variants".to_string());
    }
    let label = if score >= 80 {
        "Good"
    } else if score >= 50 {
        "Fair"
    } else {
        "Needs work"
    };
    DiagnosisItem {
        id: id.to_string(),
        name: name.to_string(),
        score,
        label: label.to_string(),
        missing,
    }
}

/// `GET /api/v1/seller/diagnosis` (Loop 5 G2): whole-store product
/// diagnosis, scored on the server from the real listing detail
/// (photos, description, attributes, variants). The old view scored
/// only the 20 rows of the loaded Products page client-side, so a
/// 725-product store could never surface needs-work listings past
/// page 1. `filter` is all|needs_work|fair|good (default
/// needs_work); paginated like every other seller list.
async fn list_diagnosis(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(filter): Query<DiagnosisFilter>,
) -> Result<Json<DiagnosisList>> {
    require_seller(&auth)?;
    let scope = list_scope(&state.pool, &auth).await?;
    let want = filter.filter.as_deref().unwrap_or("needs_work");
    if !matches!(want, "all" | "needs_work" | "fair" | "good") {
        return Err(ApiError::BadRequest(format!(
            "unknown filter '{want}' (all|needs_work|fair|good)"
        )));
    }
    let store_sql = scope.as_deref().map(|_| "AND p.store_id = ?").unwrap_or("");
    let diagnosis_sql = format!(
        "SELECT p.id, p.name, LENGTH(COALESCE(p.description, '')) AS desc_len,
           (SELECT COUNT(*) FROM product_images i WHERE i.product_id = p.id) AS img_n,
           ((SELECT COUNT(*) FROM product_attributes a WHERE a.product_id = p.id)
            + (SELECT COUNT(*) FROM product_attribute_values pav
               WHERE pav.product_id = p.id)) AS attr_n,
           (SELECT COUNT(*) FROM product_variants v WHERE v.product_id = p.id) AS var_n
         FROM products p WHERE p.deleted = 0 {store_sql} ORDER BY p.name"
    );
    let rows = sqlx::query(&diagnosis_sql);
    let rows = match &scope {
        Some(s) => rows.bind(s).fetch_all(&state.pool).await?,
        None => rows.fetch_all(&state.pool).await?,
    };
    let mut all: Vec<DiagnosisItem> = Vec::with_capacity(rows.len());
    for r in &rows {
        let id: String = r.try_get("id")?;
        let name: String = r.try_get("name")?;
        let desc_len: i64 = r.try_get("desc_len")?;
        let img_n: i64 = r.try_get("img_n")?;
        let attr_n: i64 = r.try_get("attr_n")?;
        let var_n: i64 = r.try_get("var_n")?;
        all.push(diagnose_product(&id, &name, desc_len, img_n, attr_n, var_n));
    }
    let counts = DiagnosisCounts {
        good: all.iter().filter(|d| d.label == "Good").count() as u64,
        fair: all.iter().filter(|d| d.label == "Fair").count() as u64,
        needs_work: all.iter().filter(|d| d.label == "Needs work").count() as u64,
        total: all.len() as u64,
    };
    let filtered: Vec<&DiagnosisItem> = match want {
        "all" => all.iter().collect(),
        "good" => all.iter().filter(|d| d.label == "Good").collect(),
        "fair" => all.iter().filter(|d| d.label == "Fair").collect(),
        _ => all.iter().filter(|d| d.label == "Needs work").collect(),
    };
    let (page, per_page) = pagination.normalized();
    let total = filtered.len() as u64;
    let total_pages = total.div_ceil(per_page as u64).max(1) as u32;
    let offset = pagination.offset() as usize;
    let items: Vec<DiagnosisItem> = filtered
        .into_iter()
        .skip(offset)
        .take(per_page as usize)
        .map(|d| DiagnosisItem {
            id: d.id.clone(),
            name: d.name.clone(),
            score: d.score,
            label: d.label.clone(),
            missing: d.missing.clone(),
        })
        .collect();
    Ok(Json(DiagnosisList {
        items,
        total,
        page,
        per_page,
        total_pages,
        counts,
    }))
}

/// Council Loop 17 (BE-C, E8 §12): per-store product-creation rate.
/// Bulk import allowed 500 products/request with unlimited requests
/// and no per-store cap, so one approved seller could flood the
/// public catalogue (725 products total today) in minutes. The
/// window is charged PER PRODUCT (a bulk of 500 costs 500, via
/// `check_rate_window_n`), shared by single create and bulk.
/// 2000/day/store is a judgement call, sized generous: ~2.8× the
/// entire current catalogue per store per day, i.e. four full
/// 500-product bulk imports daily — a legitimate catalogue import
/// (even re-importing a whole large shop) never hits it, while
/// catalogue-flooding is bounded to a rate a human can review.
/// Rate only, deliberately NO hard per-store total cap: a legit
/// large seller must never be blocked from growing past an
/// arbitrary total. Like every window here it is process-local
/// and resets on restart (abuse friction, not a quota ledger).
const PRODUCT_CREATES_PER_DAY: u32 = 2000;

async fn create_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateProductRequest>,
) -> Result<(StatusCode, Json<ApiResponse<ProductRow>>)> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    require_store_not_suspended(&state.pool, &store_id).await?;
    validate_product(&req)?;
    // Publish gate (§4.5): the *effective* resulting status is gated,
    // never a silent default. An omitted `status` is `active` only for
    // an approved seller and `draft` otherwise, so an unapproved seller
    // can never publish by omitting the field.
    let approved = kyc_approved(&state.pool, &store_id).await?;
    let effective = match req.status.as_deref() {
        Some(s) => s.to_string(),
        None => {
            if approved {
                "active".to_string()
            } else {
                "draft".to_string()
            }
        }
    };
    if matches!(effective.as_str(), "active" | "pending_review") {
        require_publish_allowed(&state.pool, &store_id).await?;
    }
    // Loop 17 (BE-C): creation rate, charged after validation and
    // the publish gate so a rejected request never burns a legit
    // seller's window; a 429 here inserts nothing.
    check_rate_window_n(
        "seller-product-create",
        &store_id,
        PRODUCT_CREATES_PER_DAY,
        std::time::Duration::from_secs(24 * 3600),
        1,
    )?;
    let mut gated = req.clone();
    gated.status = Some(effective);
    let row = insert_product(&state.pool, &store_id, &gated).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(row))))
}

async fn bulk_products(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<BulkProductsRequest>,
) -> Result<Json<ApiResponse<BulkProductsResponse>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    require_store_not_suspended(&state.pool, &store_id).await?;
    if req.products.is_empty() {
        return Err(ApiError::BadRequest("products must not be empty".into()));
    }
    if req.products.len() > 500 {
        return Err(ApiError::BadRequest(
            "at most 500 products per bulk request".into(),
        ));
    }
    // Loop 17 (BE-C): pre-flight creation rate, charged per product
    // in the batch (500 = 500, not 1) BEFORE any insert. Bulk is
    // deliberately per-item below (created[]/failed[], the batch
    // never fails whole), so this check is what makes an
    // over-limit bulk insert ZERO products instead of a partial
    // flood. Items that later land in failed[] still counted —
    // the submitted batch is the spam surface being bounded.
    check_rate_window_n(
        "seller-product-create",
        &store_id,
        PRODUCT_CREATES_PER_DAY,
        std::time::Duration::from_secs(24 * 3600),
        req.products.len() as u32,
    )?;
    let mut created = Vec::new();
    let mut failed = Vec::new();
    // The publish gate applies per item (§4.5): an item that would
    // publish without approval lands in `failed[]` with the gate
    // message; draft items succeed. The whole batch never fails.
    let approved = kyc_approved(&state.pool, &store_id).await?;
    for (i, item) in req.products.iter().enumerate() {
        let effective = match item.status.as_deref() {
            Some(s) => s.to_string(),
            None => {
                if approved {
                    "active".to_string()
                } else {
                    "draft".to_string()
                }
            }
        };
        if matches!(effective.as_str(), "active" | "pending_review") && !approved {
            failed.push(BulkFailed {
                index: i,
                error: KYC_GATE_MESSAGE.to_string(),
            });
            continue;
        }
        let mut gated = item.clone();
        gated.status = Some(effective);
        match insert_product(&state.pool, &store_id, &gated).await {
            Ok(row) => created.push(row),
            Err(e) => failed.push(BulkFailed {
                index: i,
                error: e.to_string(),
            }),
        }
    }
    Ok(Json(ApiResponse::new(BulkProductsResponse {
        created,
        failed,
    })))
}

// ---------------------------------------------------------------------------
// 058: CSV bulk import/update/template, clone, resubmit
// ---------------------------------------------------------------------------

/// Extract CSV text from a bulk request body: raw CSV, JSON
/// `{"csv": "..."}` (or `content`), or a multipart form with a
/// `file` field. XLSX is honestly rejected (no XLSX crate in the
/// tree; adding one for this was judged riskier than CSV-only).
fn extract_csv_body(headers: &axum::http::HeaderMap, body: &Bytes) -> Result<String> {
    if body.starts_with(b"PK\x03\x04") {
        return Err(ApiError::BadRequest(
            "XLSX upload is not supported yet; save the sheet as CSV and upload that".into(),
        ));
    }
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_ascii_lowercase();
    if content_type.contains("multipart/form-data") {
        let boundary = content_type
            .split("boundary=")
            .nth(1)
            .map(|b| b.trim().trim_matches('"').to_string())
            .ok_or_else(|| ApiError::BadRequest("multipart boundary missing".into()))?;
        let text = String::from_utf8_lossy(body);
        let marker = format!("--{boundary}");
        for part in text.split(&marker) {
            let Some((part_headers, part_body)) = part.split_once("\r\n\r\n") else {
                continue;
            };
            let part_headers_lower = part_headers.to_ascii_lowercase();
            if part_headers_lower.contains("name=\"file\"")
                || part_headers_lower.contains("filename=")
                || part_headers_lower.contains("name=\"csv\"")
            {
                let content = part_body
                    .strip_suffix("\r\n")
                    .unwrap_or(part_body)
                    .strip_suffix("--")
                    .unwrap_or(part_body.strip_suffix("\r\n").unwrap_or(part_body));
                return Ok(content.to_string());
            }
        }
        return Err(ApiError::BadRequest(
            "multipart body has no file field".into(),
        ));
    }
    let text = String::from_utf8(body.to_vec())
        .map_err(|_| ApiError::BadRequest("CSV body must be UTF-8 text".into()))?;
    if content_type.contains("application/json") || text.trim_start().starts_with('{') {
        let value: serde_json::Value = serde_json::from_str(&text)
            .map_err(|_| ApiError::BadRequest("invalid JSON body".into()))?;
        for key in ["csv", "content", "data"] {
            if let Some(csv) = value.get(key).and_then(|v| v.as_str()) {
                return Ok(csv.to_string());
            }
        }
        return Err(ApiError::BadRequest(
            "JSON body must carry the CSV text in a \"csv\" field".into(),
        ));
    }
    Ok(text)
}

#[derive(Debug, Serialize)]
struct BulkRowError {
    row: usize,
    error: String,
}

#[derive(Debug, Serialize)]
struct BulkImportResponse {
    created: usize,
    created_count: usize,
    created_ids: Vec<String>,
    errors: Vec<BulkRowError>,
    /// Alias of `errors` (the JSON bulk endpoint's naming).
    failed: Vec<BulkRowError>,
    total: usize,
}

fn csv_cell(row: &[String], idx: Option<usize>) -> Option<&str> {
    idx.and_then(|i| row.get(i))
        .map(|v| v.trim())
        .filter(|v| !v.is_empty())
}

fn parse_csv_i64(
    row: &[String],
    idx: Option<usize>,
    label: &str,
) -> std::result::Result<Option<i64>, String> {
    match csv_cell(row, idx) {
        None => Ok(None),
        Some(v) => v
            .replace(',', "")
            .parse::<i64>()
            .map(Some)
            .map_err(|_| format!("{label} '{v}' is not a whole number")),
    }
}

/// `POST /api/v1/seller/products/bulk-import` — CSV bulk create.
/// Columns: the template's (see `bulk_template_csv`); `attr_<code>`
/// columns feed dynamic category attributes, `attributes` is
/// `Key=Value;Key2=Value2` legacy specs, `variants` is
/// `Name|price_delta|stock|sku;...`. Status defaults to draft;
/// `active`/`pending_review` rows go through the KYC gate, required
/// attributes and QC exactly like single create. Per-row errors are
/// reported with their CSV line number (header = row 1); good rows
/// still import.
async fn bulk_import_csv(
    State(state): State<AppState>,
    auth: AuthUser,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Result<Json<ApiResponse<BulkImportResponse>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    require_store_not_suspended(&state.pool, &store_id).await?;
    let text = extract_csv_body(&headers, &body)?;
    let rows = crate::product_ext::parse_csv(&text).map_err(ApiError::BadRequest)?;
    let Some((header_row, data_rows)) = rows.split_first() else {
        return Err(ApiError::BadRequest("CSV is empty".into()));
    };
    let headers_norm: Vec<String> = header_row
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .collect();
    let col = |name: &str| headers_norm.iter().position(|h| h == name);
    for required in ["name", "category", "price"] {
        if col(required).is_none() {
            return Err(ApiError::BadRequest(format!(
                "CSV header is missing the '{required}' column (download the bulk template)"
            )));
        }
    }
    let data: Vec<(usize, &Vec<String>)> = data_rows
        .iter()
        .enumerate()
        .map(|(i, r)| (i + 2, r))
        .filter(|(_, r)| r.iter().any(|c| !c.trim().is_empty()))
        .collect();
    if data.is_empty() {
        return Err(ApiError::BadRequest("CSV has no product rows".into()));
    }
    if data.len() > 500 {
        return Err(ApiError::BadRequest(
            "at most 500 products per bulk import".into(),
        ));
    }
    check_rate_window_n(
        "seller-product-create",
        &store_id,
        PRODUCT_CREATES_PER_DAY,
        std::time::Duration::from_secs(24 * 3600),
        data.len() as u32,
    )?;
    let approved = kyc_approved(&state.pool, &store_id).await?;
    let mut created_ids: Vec<String> = Vec::new();
    let mut errors: Vec<BulkRowError> = Vec::new();
    for (row_no, row) in &data {
        let build = |row: &[String]| -> std::result::Result<CreateProductRequest, String> {
            let price = parse_csv_i64(row, col("price"), "price")?
                .ok_or_else(|| "price is required".to_string())?;
            let mut attribute_values = Vec::new();
            for (i, h) in headers_norm.iter().enumerate() {
                if let Some(code) = h.strip_prefix("attr_") {
                    if let Some(v) = csv_cell(row, Some(i)) {
                        attribute_values.push(crate::product_ext::AttributeValueInput {
                            attribute_id: None,
                            code: Some(code.to_string()),
                            value: Some(serde_json::Value::String(v.to_string())),
                        });
                    }
                }
            }
            let attributes = csv_cell(row, col("attributes")).map(|raw| {
                let mut map = serde_json::Map::new();
                for pair in raw.split(';') {
                    if let Some((k, v)) = pair.split_once('=') {
                        map.insert(
                            k.trim().to_string(),
                            serde_json::Value::String(v.trim().to_string()),
                        );
                    }
                }
                serde_json::Value::Object(map)
            });
            let variants = match csv_cell(row, col("variants")) {
                None => None,
                Some(raw) => {
                    let mut out = Vec::new();
                    for part in raw.split(';').map(str::trim).filter(|p| !p.is_empty()) {
                        let fields: Vec<&str> = part.split('|').map(str::trim).collect();
                        out.push(VariantInput {
                            name: fields.first().copied().unwrap_or("").to_string(),
                            price_delta: fields
                                .get(1)
                                .filter(|v| !v.is_empty())
                                .map(|v| {
                                    v.parse::<i64>().map_err(|_| {
                                        format!("variant price_delta '{v}' is not a number")
                                    })
                                })
                                .transpose()?,
                            stock: fields
                                .get(2)
                                .filter(|v| !v.is_empty())
                                .map(|v| {
                                    v.parse::<i64>()
                                        .map_err(|_| format!("variant stock '{v}' is not a number"))
                                })
                                .transpose()?,
                            sku: fields
                                .get(3)
                                .filter(|v| !v.is_empty())
                                .map(|v| v.to_string()),
                            ..Default::default()
                        });
                    }
                    Some(out)
                }
            };
            let images = csv_cell(row, col("image_url"))
                .or_else(|| csv_cell(row, col("image")))
                .map(|raw| {
                    raw.split(';')
                        .map(|u| u.trim().to_string())
                        .filter(|u| !u.is_empty())
                        .collect::<Vec<_>>()
                });
            let free_shipping = csv_cell(row, col("free_shipping"))
                .map(|v| matches!(v.to_ascii_lowercase().as_str(), "true" | "yes" | "1"));
            Ok(CreateProductRequest {
                category: csv_cell(row, col("category")).unwrap_or("").to_string(),
                sub: csv_cell(row, col("sub")).map(str::to_string),
                name: csv_cell(row, col("name")).unwrap_or("").to_string(),
                description: csv_cell(row, col("description")).map(str::to_string),
                price,
                original: parse_csv_i64(row, col("original"), "original")?,
                stock: parse_csv_i64(row, col("stock"), "stock")?,
                brand: csv_cell(row, col("brand")).map(str::to_string),
                free_shipping,
                attributes,
                variants,
                images,
                status: Some(
                    csv_cell(row, col("status"))
                        .unwrap_or("draft")
                        .to_ascii_lowercase(),
                ),
                attribute_values: if attribute_values.is_empty() {
                    None
                } else {
                    Some(attribute_values)
                },
                seller_sku: csv_cell(row, col("seller_sku"))
                    .or_else(|| csv_cell(row, col("sku")))
                    .map(str::to_string),
                search_keywords: csv_cell(row, col("search_keywords")).map(str::to_string),
                condition: csv_cell(row, col("condition")).map(str::to_string),
                model_number: csv_cell(row, col("model_number")).map(str::to_string),
                origin_country: csv_cell(row, col("origin_country")).map(str::to_string),
                video_url: csv_cell(row, col("video_url")).map(str::to_string),
                warranty_type: csv_cell(row, col("warranty_type")).map(str::to_string),
                warranty_months: parse_csv_i64(row, col("warranty_months"), "warranty_months")?,
                warranty_policy: csv_cell(row, col("warranty_policy")).map(str::to_string),
                package_weight_g: parse_csv_i64(row, col("package_weight_g"), "package_weight_g")?,
                processing_days: parse_csv_i64(row, col("processing_days"), "processing_days")?,
                shipping_template_id: csv_cell(row, col("shipping_template_id"))
                    .map(str::to_string),
                ..Default::default()
            })
        };
        let req = match build(row) {
            Ok(req) => req,
            Err(error) => {
                errors.push(BulkRowError {
                    row: *row_no,
                    error,
                });
                continue;
            }
        };
        if matches!(
            req.status.as_deref(),
            Some("active") | Some("pending_review")
        ) && !approved
        {
            errors.push(BulkRowError {
                row: *row_no,
                error: KYC_GATE_MESSAGE.to_string(),
            });
            continue;
        }
        match insert_product(&state.pool, &store_id, &req).await {
            Ok(product) => created_ids.push(product.id),
            Err(e) => errors.push(BulkRowError {
                row: *row_no,
                error: e.message().to_string(),
            }),
        }
    }
    let failed: Vec<BulkRowError> = errors
        .iter()
        .map(|e| BulkRowError {
            row: e.row,
            error: e.error.clone(),
        })
        .collect();
    Ok(Json(ApiResponse::new(BulkImportResponse {
        created: created_ids.len(),
        created_count: created_ids.len(),
        created_ids,
        errors,
        failed,
        total: data.len(),
    })))
}

#[derive(Debug, Deserialize)]
struct BulkTemplateQuery {
    category: Option<String>,
}

/// `GET /api/v1/seller/products/bulk-template?category=<dept>` —
/// CSV template whose columns include `attr_<code>` for every
/// attribute of the category (required ones marked in the example
/// row), plus one example row. No category = base columns only.
async fn bulk_template_csv(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<BulkTemplateQuery>,
) -> Result<impl IntoResponse> {
    require_seller(&auth)?;
    let mut columns: Vec<String> = [
        "name",
        "category",
        "sub",
        "brand",
        "description",
        "price",
        "original",
        "stock",
        "seller_sku",
        "status",
        "free_shipping",
        "image_url",
        "video_url",
        "warranty_type",
        "warranty_months",
        "package_weight_g",
        "processing_days",
        "condition",
        "model_number",
        "origin_country",
        "search_keywords",
        "attributes",
        "variants",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let category = q
        .category
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut example: Vec<String> = vec![
        "Example product".into(),
        category.clone().unwrap_or_else(|| "women".into()),
        "".into(),
        "".into(),
        "Product description".into(),
        "1000".into(),
        "1200".into(),
        "10".into(),
        "SKU-001".into(),
        "draft".into(),
        "false".into(),
        "".into(),
        "".into(),
        "seller".into(),
        "12".into(),
        "500".into(),
        "2".into(),
        "new".into(),
        "".into(),
        "Bangladesh".into(),
        "".into(),
        "Material=Cotton".into(),
        "Size: M|0|5|SKU-001-M".into(),
    ];
    if let Some(category) = &category {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ?")
            .bind(category)
            .fetch_one(&state.pool)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "unknown category '{category}'"
            )));
        }
        let defs = crate::product_ext::applicable_attributes(&state.pool, category, None).await?;
        for def in &defs {
            columns.push(format!("attr_{}", def.code));
            let options = crate::product_ext::attribute_options(&state.pool, &def.id).await?;
            example.push(
                options
                    .first()
                    .map(|o| o.value_en.clone())
                    .unwrap_or_default(),
            );
        }
    }
    let body = format!(
        "{}\n{}\n",
        crate::product_ext::csv_row(&columns),
        crate::product_ext::csv_row(&example)
    );
    Ok((
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8".to_string()),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"nook-bulk-template.csv\"".to_string(),
            ),
        ],
        body,
    ))
}

#[derive(Debug, Serialize)]
struct BulkUpdateResponse {
    updated: usize,
    updated_count: usize,
    errors: Vec<BulkRowError>,
    failed: Vec<BulkRowError>,
    total: usize,
}

/// `POST /api/v1/seller/products/bulk-update` — CSV price/stock
/// update that actually applies. Columns: `sku` (seller_sku or
/// variant sku) or `id` (product id), plus `price` and/or `stock`.
/// A variant-sku row updates that variant (price = absolute variant
/// price); a product row updates the product (discount recomputes;
/// original is raised to the new price when it would fall below).
async fn bulk_update_csv(
    State(state): State<AppState>,
    auth: AuthUser,
    headers: axum::http::HeaderMap,
    body: Bytes,
) -> Result<Json<ApiResponse<BulkUpdateResponse>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    require_store_not_suspended(&state.pool, &store_id).await?;
    check_seller_heavy_write(&store_id)?;
    let text = extract_csv_body(&headers, &body)?;
    let rows = crate::product_ext::parse_csv(&text).map_err(ApiError::BadRequest)?;
    let Some((header_row, data_rows)) = rows.split_first() else {
        return Err(ApiError::BadRequest("CSV is empty".into()));
    };
    let headers_norm: Vec<String> = header_row
        .iter()
        .map(|h| h.trim().to_ascii_lowercase())
        .collect();
    let col = |name: &str| headers_norm.iter().position(|h| h == name);
    if col("sku").is_none() && col("seller_sku").is_none() && col("id").is_none() {
        return Err(ApiError::BadRequest(
            "CSV header needs a 'sku' or 'id' column".into(),
        ));
    }
    if col("price").is_none() && col("stock").is_none() {
        return Err(ApiError::BadRequest(
            "CSV header needs a 'price' and/or 'stock' column".into(),
        ));
    }
    let data: Vec<(usize, &Vec<String>)> = data_rows
        .iter()
        .enumerate()
        .map(|(i, r)| (i + 2, r))
        .filter(|(_, r)| r.iter().any(|c| !c.trim().is_empty()))
        .collect();
    if data.len() > 1000 {
        return Err(ApiError::BadRequest(
            "at most 1000 rows per bulk update".into(),
        ));
    }
    let mut updated = 0usize;
    let mut errors: Vec<BulkRowError> = Vec::new();
    for (row_no, row) in &data {
        let apply = async {
            let price = parse_csv_i64(row, col("price"), "price").map_err(ApiError::BadRequest)?;
            let stock = parse_csv_i64(row, col("stock"), "stock").map_err(ApiError::BadRequest)?;
            if price.is_none() && stock.is_none() {
                return Err(ApiError::BadRequest(
                    "row has neither price nor stock".into(),
                ));
            }
            if let Some(p) = price {
                if !(1..=1_000_000).contains(&p) {
                    return Err(ApiError::BadRequest(
                        "price must be between 1 and 1,000,000 BDT".into(),
                    ));
                }
            }
            if let Some(st) = stock {
                if !(0..=999_999).contains(&st) {
                    return Err(ApiError::BadRequest("stock must be 0-999,999".into()));
                }
            }
            let sku = csv_cell(row, col("sku")).or_else(|| csv_cell(row, col("seller_sku")));
            let id = csv_cell(row, col("id")).or_else(|| csv_cell(row, col("product_id")));
            // Resolve: product by id, else product by seller_sku,
            // else variant by sku — all scoped to the seller's store.
            let product: Option<(String, i64, i64)>; // id, price, original
            if let Some(id) = id {
                product = sqlx::query_as(
                    "SELECT id, price, original FROM products \
                     WHERE id = ? AND store_id = ? AND deleted = 0",
                )
                .bind(id)
                .bind(&store_id)
                .fetch_optional(&state.pool)
                .await?;
                if product.is_none() {
                    return Err(ApiError::BadRequest(format!(
                        "product id '{id}' not found in your store"
                    )));
                }
            } else if let Some(sku) = sku {
                product = sqlx::query_as(
                    "SELECT id, price, original FROM products \
                     WHERE seller_sku = ? AND store_id = ? AND deleted = 0",
                )
                .bind(sku)
                .bind(&store_id)
                .fetch_optional(&state.pool)
                .await?;
                if product.is_none() {
                    // Variant SKU?
                    let variant: Option<(String, String, i64)> = sqlx::query_as(
                        "SELECT v.id, v.product_id, p.price FROM product_variants v \
                         JOIN products p ON p.id = v.product_id \
                         WHERE v.sku = ? AND p.store_id = ? AND p.deleted = 0",
                    )
                    .bind(sku)
                    .bind(&store_id)
                    .fetch_optional(&state.pool)
                    .await?;
                    let Some((variant_id, _pid, product_price)) = variant else {
                        return Err(ApiError::BadRequest(format!(
                            "sku '{sku}' not found in your store"
                        )));
                    };
                    if let Some(p) = price {
                        sqlx::query("UPDATE product_variants SET price_delta = ? WHERE id = ?")
                            .bind(p - product_price)
                            .bind(&variant_id)
                            .execute(&state.pool)
                            .await?;
                    }
                    if let Some(st) = stock {
                        sqlx::query("UPDATE product_variants SET stock = ? WHERE id = ?")
                            .bind(st)
                            .bind(&variant_id)
                            .execute(&state.pool)
                            .await?;
                    }
                    return Ok(());
                }
            } else {
                return Err(ApiError::BadRequest("row has neither sku nor id".into()));
            }
            let (product_id, current_price, current_original) = product.unwrap();
            let new_price = price.unwrap_or(current_price);
            let new_original = current_original.max(new_price);
            let discount = if new_original > new_price {
                ((new_original - new_price) as i128 * 100 / new_original as i128) as i64
            } else {
                0
            };
            let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
            if price.is_some() {
                sqlx::query(
                    "UPDATE products SET price = ?, original = ?, discount = ? WHERE id = ?",
                )
                .bind(new_price)
                .bind(new_original)
                .bind(discount)
                .bind(&product_id)
                .execute(&mut *tx)
                .await?;
                let status: String = sqlx::query_scalar("SELECT status FROM products WHERE id = ?")
                    .bind(&product_id)
                    .fetch_one(&mut *tx)
                    .await?;
                sqlx::query(
                    "INSERT INTO product_price_history (id, product_id, price, original, status) \
                     VALUES (?, ?, ?, ?, ?)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(&product_id)
                .bind(new_price)
                .bind(new_original)
                .bind(&status)
                .execute(&mut *tx)
                .await?;
            }
            if let Some(st) = stock {
                sqlx::query("UPDATE products SET stock = ? WHERE id = ?")
                    .bind(st)
                    .bind(&product_id)
                    .execute(&mut *tx)
                    .await?;
            }
            tx.commit().await?;
            Ok::<(), ApiError>(())
        };
        match apply.await {
            Ok(()) => updated += 1,
            Err(e) => errors.push(BulkRowError {
                row: *row_no,
                error: e.message().to_string(),
            }),
        }
    }
    let failed: Vec<BulkRowError> = errors
        .iter()
        .map(|e| BulkRowError {
            row: e.row,
            error: e.error.clone(),
        })
        .collect();
    Ok(Json(ApiResponse::new(BulkUpdateResponse {
        updated,
        updated_count: updated,
        errors,
        failed,
        total: data.len(),
    })))
}

/// `POST /api/v1/seller/products/:id/clone` — full server-side copy
/// as a draft: variants (matrix fields), legacy + dynamic
/// attributes, images and all 058 fields. Sold/rating reset, Choice
/// cleared, fresh slug; seller_sku gets a `-COPY` suffix (uniquified)
/// so the clone never collides with the original.
async fn clone_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<(StatusCode, Json<ApiResponse<ProductDetail>>)> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &id).await?;
    let Some(s) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(s.clone()))?;
    require_seller_not_suspended(&auth, &state.pool, &s).await?;
    check_rate_window_n(
        "seller-product-create",
        &s,
        PRODUCT_CREATES_PER_DAY,
        std::time::Duration::from_secs(24 * 3600),
        1,
    )?;
    let source = fetch_product_detail(&state.pool, &id).await?;
    let new_id = Uuid::new_v4().to_string();
    let slug =
        crate::product_ext::unique_slug(&state.pool, &format!("{} copy", source.row.name), None)
            .await?;
    let seller_sku = match &source.row.seller_sku {
        None => None,
        Some(sku) => {
            let mut candidate = format!("{sku}-COPY");
            let mut n = 2;
            loop {
                let taken: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM products WHERE store_id = ? AND seller_sku = ? AND deleted = 0",
                )
                .bind(&s)
                .bind(&candidate)
                .fetch_one(&state.pool)
                .await?;
                if taken == 0 {
                    break;
                }
                candidate = format!("{sku}-COPY{n}");
                n += 1;
            }
            Some(candidate)
        }
    };
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO products
         (id, store_id, category, sub, name, description, price, original, discount,
          stock, brand, choice, free_shipping, max_per_shopper, status, image_path,
          seller_sku, slug, search_keywords, condition, model_number, origin_country,
          sale_start, sale_end, video_url, warranty_type, warranty_months,
          warranty_policy, package_weight_g, package_length_cm, package_width_cm,
          package_height_cm, processing_days, shipping_template_id)
         SELECT ?, store_id, category, sub, name, description, price, original, discount,
          stock, brand, 0, free_shipping, max_per_shopper, 'draft', image_path,
          ?, ?, search_keywords, condition, model_number, origin_country,
          sale_start, sale_end, video_url, warranty_type, warranty_months,
          warranty_policy, package_weight_g, package_length_cm, package_width_cm,
          package_height_cm, processing_days, shipping_template_id
         FROM products WHERE id = ?",
    )
    .bind(&new_id)
    .bind(&seller_sku)
    .bind(&slug)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let variant_rows =
        sqlx::query("SELECT * FROM product_variants WHERE product_id = ? ORDER BY rowid")
            .bind(&id)
            .fetch_all(&mut *tx)
            .await?;
    for v in &variant_rows {
        sqlx::query(
            "INSERT INTO product_variants
             (id, product_id, name, price_delta, stock, sku, image_path, options_json, weight_g)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&new_id)
        .bind(v.try_get::<String, _>("name")?)
        .bind(v.try_get::<i64, _>("price_delta")?)
        .bind(v.try_get::<i64, _>("stock")?)
        .bind(v.try_get::<Option<String>, _>("sku").unwrap_or(None))
        .bind(v.try_get::<Option<String>, _>("image_path").unwrap_or(None))
        .bind(
            v.try_get::<Option<String>, _>("options_json")
                .unwrap_or(None),
        )
        .bind(v.try_get::<Option<i64>, _>("weight_g").unwrap_or(None))
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO product_attributes (product_id, key, value) \
         SELECT ?, key, value FROM product_attributes WHERE product_id = ?",
    )
    .bind(&new_id)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO product_attribute_values (product_id, attribute_id, value_text) \
         SELECT ?, attribute_id, value_text FROM product_attribute_values WHERE product_id = ?",
    )
    .bind(&new_id)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO product_images (id, product_id, url, position) \
         SELECT lower(hex(randomblob(16))), ?, url, position \
         FROM product_images WHERE product_id = ?",
    )
    .bind(&new_id)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO product_price_history (id, product_id, price, original, status) \
         VALUES (?, ?, ?, ?, 'draft')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&new_id)
    .bind(source.row.price)
    .bind(source.row.original)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(
            fetch_product_detail(&state.pool, &new_id).await?,
        )),
    ))
}

/// `POST /api/v1/seller/products/:id/resubmit` — submit a draft or
/// QC-rejected product for review: KYC gate + required attributes
/// enforced, lands in `pending_review` (or `active` when QC
/// auto-approve is on), reject_reason cleared.
async fn resubmit_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<ProductDetail>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &id).await?;
    let Some(s) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(s.clone()))?;
    require_seller_not_suspended(&auth, &state.pool, &s).await?;
    let current = fetch_product_detail(&state.pool, &id).await?;
    if !matches!(current.row.status.as_str(), "draft" | "rejected") {
        return Err(ApiError::Conflict(format!(
            "only a draft or rejected product can be resubmitted (status is '{}')",
            current.row.status
        )));
    }
    require_publish_allowed(&state.pool, &s).await?;
    if !is_admin(&auth) && product_moderation_held(&state.pool, &id).await? {
        return Err(ApiError::Forbidden(
            "this product was rejected by moderation and cannot be republished \
             until Nook approves it"
                .into(),
        ));
    }
    // Required attributes against the stored values.
    let stored: Vec<crate::product_ext::AttributeValueInput> = current
        .row
        .attribute_values
        .iter()
        .map(|v| crate::product_ext::AttributeValueInput {
            attribute_id: Some(v.attribute_id.clone()),
            code: None,
            value: Some(serde_json::Value::String(v.value.clone())),
        })
        .collect();
    crate::product_ext::validate_attribute_values(
        &state.pool,
        &current.row.category,
        current.row.sub.as_deref(),
        &stored,
        true,
    )
    .await?;
    let next = crate::product_ext::publish_status(&state.pool).await;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    require_publish_allowed_tx(&mut tx, &s).await?;
    let done = sqlx::query(
        "UPDATE products SET status = ?, reject_reason = NULL \
         WHERE id = ? AND status IN ('draft', 'rejected')",
    )
    .bind(next)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::Conflict(
            "product status changed; reload and try again".into(),
        ));
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_product_detail(&state.pool, &id).await?,
    )))
}

async fn get_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<ProductDetail>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &id).await?;
    match store {
        None => Err(ApiError::NotFound("product not found".into())),
        Some(s) => {
            check_store_ownership(&auth, &own, &Some(s))?;
            Ok(Json(ApiResponse::new(
                fetch_product_detail(&state.pool, &id).await?,
            )))
        }
    }
}

/// Loop 15 (BE-3, E8 P2): product-image upload abuse caps, mirroring
/// the KYC protections (FX4). Create/update validation already caps a
/// product at ≤10 images (`models::seller` "at most 10 images"), but
/// this endpoint appended without any count check or rate window, so
/// a seller could append unbounded 5 MB images to their own product.
/// The rate window is per store per hour like KYC's, sized for the
/// legitimate shape of this endpoint: 100 = ten products filled to
/// the 10-image cap within the hour (KYC's 20/hr would block the
/// third such product). Worst case disk intake is thereby bounded
/// at 100 × 5 MB per store per hour, and the per-product cap bounds
/// what any one product can hold.
const PRODUCT_MAX_IMAGES: i64 = 10;
const PRODUCT_IMAGE_UPLOADS_PER_HOUR: u32 = 100;

/// Response for a successful product-image upload.
#[derive(Debug, Serialize)]
struct UploadedImage {
    url: String,
    filename: String,
    size_bytes: usize,
    content_type: String,
}

/// Consume the product-image multipart body (first `image` field
/// wins). Split out of `upload_product_image` so the handler can
/// run it under the Loop 18 upload deadline. Behaviour unchanged.
async fn read_product_image_multipart(
    mut multipart: Multipart,
) -> Result<Option<(String, String, Vec<u8>)>> {
    // First `image` field wins; any other form fields are ignored. The
    // field is fully consumed inside its loop iteration: a `Field`
    // borrows the multipart stream, so it cannot be held across
    // iterations.
    let mut found: Option<(String, String, Vec<u8>)> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| multipart_err(e, "image too large (max 5 MB)", "invalid multipart body"))?
    {
        if field.name() != Some("image") {
            continue;
        }
        let content_type = field.content_type().unwrap_or("").to_string();
        let Some(ext) = image_extension(&content_type) else {
            return Err(ApiError::BadRequest(
                "unsupported image type (jpg, png or webp only)".into(),
            ));
        };
        // Stream the bytes with a running total so an over-cap upload is
        // rejected before the whole body is buffered in memory.
        let mut bytes = Vec::new();
        while let Some(chunk) = field.chunk().await.map_err(|e| {
            multipart_err(
                e,
                "image too large (max 5 MB)",
                "could not read the uploaded image",
            )
        })? {
            bytes.extend_from_slice(&chunk);
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(ApiError::BadRequest("image too large (max 5 MB)".into()));
            }
        }
        if bytes.is_empty() {
            return Err(ApiError::BadRequest("uploaded image is empty".into()));
        }
        // Magic-byte check (2026-11-29 audit): the multipart
        // Content-Type is attacker-controlled, so the bytes themselves
        // must be a real image of the declared type — an HTML/script
        // file labelled image/png is rejected here, not stored.
        if image_extension_from_bytes(&bytes) != Some(ext) {
            return Err(ApiError::BadRequest(
                "uploaded file is not a valid image of the declared type".into(),
            ));
        }
        found = Some((ext.to_string(), content_type, bytes));
        break;
    }
    Ok(found)
}

/// `POST /api/v1/seller/products/:id/images` (W8, 2026-11-28).
///
/// Upload one product image: multipart form, field `"image"`, jpg/png/webp
/// only, max 5 MB. The file is stored as `<uuid>.<ext>` under
/// `backend/uploads/` and its public URL is appended to the product's
/// `product_images` (and becomes the thumbnail when the product has none
/// yet). Only the owning seller (or an admin) may upload to a product;
/// unknown product → 404, another store's product → 403. A product
/// holds at most 10 images (the create/update invariant) and uploads
/// are rate-limited per store — see `PRODUCT_MAX_IMAGES`.
async fn upload_product_image(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(product_id): Path<String>,
    multipart: Multipart,
) -> Result<(StatusCode, Json<ApiResponse<UploadedImage>>)> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &product_id).await?;
    let Some(store_id) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(store_id.clone()))?;
    require_seller_not_suspended(&auth, &state.pool, &store_id).await?;
    // Council Loop 18 (BE-C, E8 §12): parallel-upload gate (4 per
    // store / 12 global, try-acquire only), taken after ownership
    // (probing another store's product burns none of its slots)
    // and BEFORE the hourly window. Named binding = RAII release
    // on every handler exit.
    let _upload_permits = try_acquire_image(&store_id)?;
    // Loop 15 (BE-3, E8 P2): per-store upload quota + image-count
    // cap, both checked before any file is written, mirroring KYC.
    // The rate check runs AFTER ownership so probing another store's
    // product cannot burn that store's window; it is keyed by the
    // product's store so an admin uploading on a seller's behalf
    // counts against the same window. Failed uploads count too
    // (abuse friction, same as KYC). The count here is a fast fail;
    // the authoritative re-count runs inside the BEGIN IMMEDIATE
    // transaction below, where parallel uploads serialize.
    check_rate_window(
        "product-image-upload",
        &store_id,
        PRODUCT_IMAGE_UPLOADS_PER_HOUR,
        std::time::Duration::from_secs(3600),
    )?;
    let image_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
            .bind(&product_id)
            .fetch_one(&state.pool)
            .await?;
    if image_count >= PRODUCT_MAX_IMAGES {
        return Err(ApiError::BadRequest("at most 10 images".into()));
    }

    let found = with_upload_deadline(
        IMAGE_UPLOAD_DEADLINE,
        read_product_image_multipart(multipart),
    )
    .await?;
    let Some((ext, content_type, bytes)) = found else {
        return Err(ApiError::BadRequest(
            "missing multipart field \"image\"".into(),
        ));
    };
    // P1 #24 tail: reject decompression-bomb dimensions before
    // the bytes are stored/served at full size.
    if !image_dimensions_ok(&bytes) {
        return Err(ApiError::BadRequest(
            "image dimensions are too large (max 10000px per side / 50 megapixels)".into(),
        ));
    }
    // Batch C: strip EXIF/GPS + appended payloads before storing
    // (served publicly with a 1-year immutable cache).
    let bytes = strip_image_metadata(&bytes);
    let filename = format!("{}.{ext}", Uuid::new_v4());
    let url = upload_url(&filename);
    tokio::fs::create_dir_all(UPLOAD_DIR)
        .await
        .map_err(|e| ApiError::Internal(format!("cannot create upload dir: {e}")))?;
    if let Err(e) = tokio::fs::write(upload_path(&filename), &bytes).await {
        return Err(ApiError::Internal(format!(
            "cannot store uploaded image: {e}"
        )));
    }
    // Append the URL to the product's images; on DB failure remove the
    // orphan file so storage and DB cannot silently diverge.
    // Loop 15 (BE-3, E8 P2+P3): BEGIN IMMEDIATE (the cart.rs pattern)
    // takes the write lock up front — contenders queue on
    // busy_timeout instead of dying with BUSY_SNAPSHOT on the old
    // read-first deferred tx, and the in-tx re-count makes the
    // 10-image cap race-free (parallel uploads at 9 images: exactly
    // one wins, the rest see 10 and 400, orphan file removed by the
    // caller). It also serializes MAX(position)+1, so positions
    // cannot duplicate.
    let insert = async {
        let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
        let image_count_now: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
                .bind(&product_id)
                .fetch_one(&mut *tx)
                .await?;
        if image_count_now >= PRODUCT_MAX_IMAGES {
            return Err(ApiError::BadRequest("at most 10 images".into()));
        }
        let position: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(position), -1) + 1 FROM product_images WHERE product_id = ?",
        )
        .bind(&product_id)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&product_id)
        .bind(&url)
        .bind(position)
        .execute(&mut *tx)
        .await?;
        // First image becomes the product thumbnail, mirroring create.
        sqlx::query(
            "UPDATE products SET image_path = ? WHERE id = ? AND (image_path IS NULL OR image_path = '')",
        )
        .bind(&url)
        .bind(&product_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        Ok::<(), ApiError>(())
    }
    .await;
    if let Err(e) = insert {
        let _ = tokio::fs::remove_file(upload_path(&filename)).await;
        return Err(e);
    }
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(UploadedImage {
            url,
            filename,
            size_bytes: bytes.len(),
            content_type,
        })),
    ))
}

async fn update_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateProductRequest>,
) -> Result<Json<ApiResponse<ProductDetail>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &id).await?;
    let Some(s) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(s.clone()))?;
    // Suspended sellers cannot edit products at all.
    require_seller_not_suspended(&auth, &state.pool, &s).await?;
    // Loop 19 (E8 §15): heaviest uncapped write (full variant/
    // attribute/image rewrite) — per-store heavy-write cap, after
    // ownership so probing other stores burns no quota.
    check_seller_heavy_write(&s)?;
    if let Some(name) = &req.name {
        if name.trim().is_empty() || name.trim().chars().count() > 120 {
            return Err(ApiError::BadRequest(
                "product name is required (max 120 characters)".into(),
            ));
        }
    }
    if let Some(price) = req.price {
        if !(1..=1_000_000).contains(&price) {
            return Err(ApiError::BadRequest(
                "price must be between 1 and 1,000,000 BDT".into(),
            ));
        }
    }
    if let Some(status) = &req.status {
        if !matches!(status.as_str(), "active" | "draft" | "pending_review") {
            return Err(ApiError::BadRequest(
                "status must be 'active', 'pending_review' or 'draft'".into(),
            ));
        }
    }
    if let Some(category) = &req.category {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ?")
            .bind(category)
            .fetch_one(&state.pool)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "unknown category '{category}'"
            )));
        }
    }
    let current = fetch_product_detail(&state.pool, &id).await?;
    // Publish gate (§4.5): only a transition INTO `active` is gated.
    // A price-only (or any non-status) edit on an already-live product
    // is allowed, and a draft stays editable — the gate never strands
    // a seller mid-edit.
    let publish_transition = matches!(
        req.status.as_deref(),
        Some("active") | Some("pending_review")
    ) && current.row.status != "active";
    if publish_transition {
        require_publish_allowed(&state.pool, &s).await?;
        // Moderation hold (logical scan 2026-12-14, seller P1):
        // admin reject stored draft + moderation_reason and the
        // seller could republish instantly. A held product stays
        // down until an admin approves it; editing it is allowed.
        if !is_admin(&auth) && product_moderation_held(&state.pool, &id).await? {
            return Err(ApiError::Forbidden(
                "this product was rejected by moderation and cannot be republished \
                 until Nook approves it"
                    .into(),
            ));
        }
    }
    let price = req.price.unwrap_or(current.row.price);
    // Explicit clears (logical scan 2026-12-14): clearable fields
    // are double-options — absent keeps, explicit null clears.
    let original = match req.original {
        None => current.row.original,
        Some(None) => price,
        Some(Some(o)) => o,
    };
    let merged_category = req
        .category
        .clone()
        .unwrap_or_else(|| current.row.category.clone());
    let merged_sub: Option<String> = match &req.sub {
        Some(None) => None,
        Some(Some(v)) if v.trim().is_empty() => None,
        Some(Some(v)) => Some(v.trim().to_string()),
        None => {
            if merged_category == current.row.category {
                current.row.sub.clone()
            } else {
                // Category changed without a new sub: keep the old
                // subcategory only if it actually belongs to the
                // new category — otherwise it is the wrong
                // subcategory and is cleared, not kept.
                match &current.row.sub {
                    Some(old_sub) => {
                        let belongs: i64 = sqlx::query_scalar(
                            "SELECT COUNT(*) FROM categories WHERE id = ? AND parent_id = ?",
                        )
                        .bind(old_sub)
                        .bind(&merged_category)
                        .fetch_one(&state.pool)
                        .await?;
                        if belongs > 0 {
                            Some(old_sub.clone())
                        } else {
                            None
                        }
                    }
                    None => None,
                }
            }
        }
    };
    let merged_description = match &req.description {
        None => current.description.clone(),
        Some(None) => String::new(),
        Some(Some(d)) => d.clone(),
    };
    let merged_brand: Option<String> = match &req.brand {
        None => current.row.brand.clone(),
        Some(None) => None,
        Some(Some(b)) if b.trim().is_empty() => None,
        Some(Some(b)) => Some(b.clone()),
    };
    let supplied_discount: Option<i64> = match req.discount {
        Some(Some(d)) => Some(d),
        _ => None,
    };
    let merged_max_per_shopper: Option<i64> = match req.max_per_shopper {
        None => current.max_per_shopper,
        Some(v) => v,
    };
    // Nook Choice cannot be self-awarded on update either: the
    // seller may keep an awarded badge or turn it off, never gain
    // one. (Ignored, not 400d — the seller form always sends it.)
    let merged_choice = current.row.choice && req.choice.unwrap_or(true);
    // B4-07: run the same validation as create on the MERGED
    // (current + patch) product — including variant bounds and
    // max_per_shopper — and return 400s before the transaction starts.
    // A discount the patch does not supply is recomputed from the merged
    // price/original, so a price-only edit is not blocked by a stale
    // inherited discount; a discount the patch DOES supply must agree
    // with price/original (B4-15).
    let merged_variants: Option<Vec<VariantInput>> = match &req.variants {
        Some(v) => Some(v.clone()),
        None => Some(
            current
                .variants
                .iter()
                .map(|v| VariantInput {
                    name: v.name.clone(),
                    price_delta: Some(v.price_delta),
                    stock: Some(v.stock),
                    sku: v.sku.clone(),
                    image_path: v.image_path.clone(),
                    options: v.options.clone(),
                    weight_g: v.weight_g,
                    price: None,
                })
                .collect(),
        ),
    };
    // 058 merged extension fields (absent keeps, explicit null
    // clears clearable text; numeric null keeps).
    let merge_text = |patch: &Option<Option<String>>, current: &Option<String>| -> Option<String> {
        match patch {
            None => current.clone(),
            Some(v) => clean_opt(v.as_deref()),
        }
    };
    let merged_seller_sku = merge_text(&req.seller_sku, &current.row.seller_sku);
    let merged_search_keywords = merge_text(&req.search_keywords, &current.row.search_keywords);
    let merged_condition =
        normalize_condition(merge_text(&req.condition, &current.row.condition).as_deref());
    let merged_model_number = merge_text(&req.model_number, &current.row.model_number);
    let merged_origin_country = merge_text(&req.origin_country, &current.row.origin_country);
    let merged_sale_start = merge_text(&req.sale_start, &current.row.sale_start);
    let merged_sale_end = merge_text(&req.sale_end, &current.row.sale_end);
    let merged_video_url = merge_text(&req.video_url, &current.row.video_url);
    let merged_warranty_type = clean_opt(req.warranty_type.as_deref())
        .map(|v| v.to_ascii_lowercase())
        .unwrap_or_else(|| current.row.warranty_type.clone());
    let merged_warranty_months = req.warranty_months.or(current.row.warranty_months);
    let merged_warranty_policy = merge_text(&req.warranty_policy, &current.row.warranty_policy);
    let merged_package_weight_g = req.package_weight_g.or(current.row.package_weight_g);
    let merged_package_length_cm = req.package_length_cm.or(current.row.package_length_cm);
    let merged_package_width_cm = req.package_width_cm.or(current.row.package_width_cm);
    let merged_package_height_cm = req.package_height_cm.or(current.row.package_height_cm);
    let merged_processing_days = req.processing_days.or(current.row.processing_days);
    let merged_shipping_template_id =
        merge_text(&req.shipping_template_id, &current.row.shipping_template_id);
    // Slug: supplied wins (uniqueness checked below), explicit clear
    // regenerates from the (merged) name, absent keeps — and a
    // legacy NULL slug backfills on any update.
    let merged_name = req.name.clone().unwrap_or_else(|| current.row.name.clone());
    let merged_slug = match &req.slug {
        Some(Some(v)) if !v.trim().is_empty() => v.trim().to_string(),
        Some(_) => crate::product_ext::unique_slug(&state.pool, &merged_name, Some(&id)).await?,
        None => match &current.row.slug {
            Some(existing) => existing.clone(),
            None => crate::product_ext::unique_slug(&state.pool, &merged_name, Some(&id)).await?,
        },
    };
    validate_product(&CreateProductRequest {
        category: merged_category.clone(),
        sub: merged_sub.clone(),
        name: req.name.clone().unwrap_or_else(|| current.row.name.clone()),
        description: Some(merged_description.clone()),
        price,
        original: Some(original),
        discount: supplied_discount,
        stock: Some(req.stock.unwrap_or(current.row.stock)),
        brand: merged_brand.clone(),
        choice: Some(merged_choice),
        free_shipping: Some(req.free_shipping.unwrap_or(current.row.free_shipping)),
        max_per_shopper: merged_max_per_shopper,
        attributes: req.attributes.clone(),
        variants: merged_variants,
        images: req.images.clone(),
        coupon: None,
        // A rejected product being edited validates as a draft
        // (the seller is fixing it); active/pending keep the
        // publish gates.
        status: Some(req.status.clone().unwrap_or_else(|| {
            if current.row.status == "rejected" {
                "draft".to_string()
            } else {
                current.row.status.clone()
            }
        })),
        attribute_values: req.attribute_values.clone(),
        seller_sku: merged_seller_sku.clone(),
        slug: Some(merged_slug.clone()),
        search_keywords: merged_search_keywords.clone(),
        condition: merged_condition.clone(),
        model_number: merged_model_number.clone(),
        origin_country: merged_origin_country.clone(),
        sale_start: merged_sale_start.clone(),
        sale_end: merged_sale_end.clone(),
        video_url: merged_video_url.clone(),
        warranty_type: Some(merged_warranty_type.clone()),
        warranty_months: merged_warranty_months,
        warranty_policy: merged_warranty_policy.clone(),
        package_weight_g: merged_package_weight_g,
        package_length_cm: merged_package_length_cm,
        package_width_cm: merged_package_width_cm,
        package_height_cm: merged_package_height_cm,
        processing_days: merged_processing_days,
        shipping_template_id: merged_shipping_template_id.clone(),
    })?;
    // 058: slug/SKU/template ownership + attribute schema.
    if merged_slug != current.row.slug.clone().unwrap_or_default() {
        let taken: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE slug = ? AND id <> ?")
                .bind(&merged_slug)
                .bind(&id)
                .fetch_one(&state.pool)
                .await?;
        if taken > 0 {
            return Err(ApiError::Conflict(format!(
                "slug '{merged_slug}' is already used by another product"
            )));
        }
    }
    require_seller_sku_free(&state.pool, &s, merged_seller_sku.as_deref(), Some(&id)).await?;
    require_own_shipping_template(&state.pool, &s, merged_shipping_template_id.as_deref()).await?;
    // Attribute values: supplied values replace the stored set
    // (required enforced when the product is/becomes publishable);
    // a publish transition without supplied values enforces
    // required against the stored set. A price-only edit on a
    // legacy active product is never blocked by new required attrs.
    let validated_attribute_values: Option<Vec<(String, String)>> = match &req.attribute_values {
        Some(inputs) => Some(
            crate::product_ext::validate_attribute_values(
                &state.pool,
                &merged_category,
                merged_sub.as_deref(),
                inputs,
                publish_transition || current.row.status == "active",
            )
            .await?,
        ),
        None if publish_transition => {
            let stored: Vec<crate::product_ext::AttributeValueInput> = current
                .row
                .attribute_values
                .iter()
                .map(|v| crate::product_ext::AttributeValueInput {
                    attribute_id: Some(v.attribute_id.clone()),
                    code: None,
                    value: Some(serde_json::Value::String(v.value.clone())),
                })
                .collect();
            crate::product_ext::validate_attribute_values(
                &state.pool,
                &merged_category,
                merged_sub.as_deref(),
                &stored,
                true,
            )
            .await?;
            None
        }
        None => None,
    };
    // Brand-impersonation guard on the MERGED brand, before any
    // write (slice_b4): a price-only edit keeping a now-registered
    // brand the store may not claim is refused, not silently kept.
    super::slice_b4::guard_brand_claim(&state.pool, &s, merged_brand.as_deref()).await?;
    // B4-15: the merged `sub`, when present, must belong to the
    // merged category (covers a supplied sub and a kept one).
    if let Some(sub) = &merged_sub {
        let sub_ok: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ? AND parent_id = ?")
                .bind(sub)
                .bind(&merged_category)
                .fetch_one(&state.pool)
                .await?;
        if sub_ok == 0 {
            return Err(ApiError::BadRequest(format!(
                "unknown subcategory '{sub}' for category '{merged_category}'"
            )));
        }
    }
    let discount = supplied_discount.unwrap_or_else(|| {
        if original > price {
            ((original - price) as i128 * 100 / original as i128) as i64
        } else {
            0
        }
    });
    // Full-scan 2026-12-18 P1 #14 (fake was-price), update side:
    // when price/original actually change, a was-price deeper
    // than 2x the selling price must be a price this product
    // sustained before — highest history price at least 7 days
    // old (migration 054; existing listings seeded/grandfathered).
    // Raising the price today and "discounting" tomorrow does not
    // qualify. Unchanged price/original (e.g. a name-only edit on
    // a legacy listing) is never blocked by this.
    if price != current.row.price || original != current.row.original {
        let sustained: Option<i64> = sqlx::query_scalar(
            "SELECT MAX(price) FROM product_price_history              WHERE product_id = ? AND status = 'active' \
               AND recorded_at <= datetime('now', '-7 days')",
        )
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
        if !was_price_allowed(price, original, sustained) {
            return Err(ApiError::BadRequest(format!(
                "original price ৳{original} is more than 2x the selling price ৳{price} \
                 and this product has no sustained price history at that level"
            )));
        }
    }
    // 058 QC: publish intent from a non-active state lands in
    // pending_review while QC is required; an already-active
    // product stays active on edit (no re-QC of live listings);
    // no status in the patch keeps the current status (including
    // rejected, until resubmit/publish).
    let merged_status = match req.status.as_deref() {
        None => current.row.status.clone(),
        Some("draft") => "draft".to_string(),
        Some(_) if current.row.status == "active" => "active".to_string(),
        Some(_) => crate::product_ext::publish_status(&state.pool)
            .await
            .to_string(),
    };
    // A seller voluntarily unpublishing clears the moderation
    // record, so an old admin-approve reason cannot later read as
    // a rejection hold. Draft->draft edits keep it (the hold).
    let clear_moderation =
        !is_admin(&auth) && current.row.status == "active" && merged_status == "draft";
    // Reject reason clears when the product leaves `rejected`
    // (resubmit/publish or back to draft).
    let clear_reject_reason = current.row.status == "rejected" && merged_status != "rejected";
    // BEGIN IMMEDIATE + in-transaction rechecks (2026-12-18
    // publish gate race / P1 #12): the pool-level gate checks
    // above are fast-fail only; KYC rejection, suspension, a
    // moderation hold or a rival image reference landing between
    // them and this write must not publish/steal.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if publish_transition {
        require_publish_allowed_tx(&mut tx, &s).await?;
        if !is_admin(&auth) {
            let held: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM products WHERE id = ? AND status = 'draft' \
                 AND (hidden_by_suspension != 0 \
                      OR (moderation_reason IS NOT NULL AND moderated_at IS NOT NULL))",
            )
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
            if held > 0 {
                return Err(ApiError::Forbidden(
                    "this product was rejected by moderation and cannot be republished \
                     until Nook approves it"
                        .into(),
                ));
            }
        }
    }
    if let Some(images) = &req.images {
        check_image_urls_owned(&mut tx, &s, images).await?;
    }
    if let Some(variants) = &req.variants {
        let urls: Vec<String> = variants
            .iter()
            .filter_map(|v| clean_opt(v.image_path.as_deref()))
            .collect();
        check_image_urls_owned(&mut tx, &s, &urls).await?;
    }
    if price != current.row.price || original != current.row.original {
        sqlx::query(
            "INSERT INTO product_price_history (id, product_id, price, original, status) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .bind(price)
        .bind(original)
        .bind(&merged_status)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "UPDATE products SET category = ?, sub = ?, name = ?, description = ?, price = ?,
         original = ?, discount = ?, stock = ?, brand = ?, choice = ?, free_shipping = ?,
         max_per_shopper = ?, status = ?,
         seller_sku = ?, slug = ?, search_keywords = ?, condition = ?,
         model_number = ?, origin_country = ?, sale_start = ?, sale_end = ?,
         video_url = ?, warranty_type = ?, warranty_months = ?, warranty_policy = ?,
         package_weight_g = ?, package_length_cm = ?, package_width_cm = ?,
         package_height_cm = ?, processing_days = ?, shipping_template_id = ?,
         reject_reason = CASE WHEN ? THEN NULL ELSE reject_reason END,
         moderation_reason = CASE WHEN ? THEN NULL ELSE moderation_reason END,
         moderated_at = CASE WHEN ? THEN NULL ELSE moderated_at END,
         moderated_by = CASE WHEN ? THEN NULL ELSE moderated_by END
         WHERE id = ?",
    )
    .bind(&merged_category)
    .bind(&merged_sub)
    .bind(req.name.as_deref().unwrap_or(&current.row.name))
    .bind(&merged_description)
    .bind(price)
    .bind(original)
    .bind(discount)
    .bind(req.stock.unwrap_or(current.row.stock))
    .bind(&merged_brand)
    .bind(merged_choice)
    .bind(req.free_shipping.unwrap_or(current.row.free_shipping))
    .bind(merged_max_per_shopper)
    .bind(&merged_status)
    .bind(&merged_seller_sku)
    .bind(&merged_slug)
    .bind(&merged_search_keywords)
    .bind(&merged_condition)
    .bind(&merged_model_number)
    .bind(&merged_origin_country)
    .bind(&merged_sale_start)
    .bind(&merged_sale_end)
    .bind(&merged_video_url)
    .bind(&merged_warranty_type)
    .bind(merged_warranty_months)
    .bind(&merged_warranty_policy)
    .bind(merged_package_weight_g)
    .bind(merged_package_length_cm)
    .bind(merged_package_width_cm)
    .bind(merged_package_height_cm)
    .bind(merged_processing_days)
    .bind(&merged_shipping_template_id)
    .bind(clear_reject_reason)
    .bind(clear_moderation)
    .bind(clear_moderation)
    .bind(clear_moderation)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if let Some(variants) = &req.variants {
        // Preserve existing variant UUIDs AND their rows: the old
        // delete-all + re-insert kept the UUIDs but the DELETE fired
        // `order_items.variant_id ... ON DELETE SET NULL` (and
        // `carts.variant_id ... ON DELETE CASCADE`), so a later cancel
        // could no longer find the variant to restore — and buyers'
        // cart lines vanished. Sync in place instead: UPDATE rows that
        // survive, INSERT genuinely new ones, DELETE only variants the
        // patch truly removes.
        // Match first by (trimmed) name; leftovers pair up by position,
        // so a RENAMED variant keeps its UUID too (a rename is the same
        // variant under a new name, and the cancel path still finds it).
        // Genuinely new variants beyond the old count get fresh UUIDs,
        // and a duplicate name in one patch reuses the id only once.
        for v in variants {
            if v.effective_name().is_empty() {
                return Err(ApiError::BadRequest(
                    "variant name or options is required".into(),
                ));
            }
        }
        let mut ids_by_name: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        let mut ids_by_sku: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        for v in &current.variants {
            ids_by_name
                .entry(v.name.clone())
                .or_insert_with(|| v.id.clone());
            if let Some(sku) = &v.sku {
                ids_by_sku
                    .entry(sku.to_lowercase())
                    .or_insert_with(|| v.id.clone());
            }
        }
        let old_ids: std::collections::HashSet<String> =
            current.variants.iter().map(|v| v.id.clone()).collect();
        let mut reused: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut leftover_old: Vec<String> = current.variants.iter().map(|v| v.id.clone()).collect();
        for v in variants {
            // Match by SKU first (a renamed matrix variant keeps its
            // UUID), then by effective name.
            let keep_id = clean_opt(v.sku.as_deref())
                .and_then(|sku| ids_by_sku.get(&sku.to_lowercase()).cloned())
                .filter(|vid| reused.insert(vid.clone()))
                .or_else(|| {
                    ids_by_name
                        .get(&v.effective_name())
                        .filter(|vid| reused.insert((*vid).clone()))
                        .cloned()
                });
            let variant_id = match keep_id {
                Some(vid) => {
                    leftover_old.retain(|id| *id != vid);
                    vid.clone()
                }
                // No name match: pair with the next leftover old variant
                // (a rename), else a genuinely new variant id.
                None => leftover_old
                    .iter()
                    .position(|id| !reused.contains(id))
                    .map(|i| {
                        let id = leftover_old.remove(i);
                        reused.insert(id.clone());
                        id
                    })
                    .unwrap_or_else(|| Uuid::new_v4().to_string()),
            };
            if old_ids.contains(&variant_id) {
                sqlx::query(
                    "UPDATE product_variants SET name = ?, price_delta = ?, stock = ?, \
                     sku = ?, image_path = ?, options_json = ?, weight_g = ? WHERE id = ?",
                )
                .bind(v.effective_name())
                .bind(v.effective_delta(price))
                .bind(v.stock.unwrap_or(0))
                .bind(clean_opt(v.sku.as_deref()))
                .bind(clean_opt(v.image_path.as_deref()))
                .bind(v.options.as_ref().map(|o| o.to_string()))
                .bind(v.weight_g)
                .bind(&variant_id)
                .execute(&mut *tx)
                .await?;
            } else {
                sqlx::query(
                    "INSERT INTO product_variants
                     (id, product_id, name, price_delta, stock, sku, image_path, options_json, weight_g)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                )
                .bind(variant_id)
                .bind(&id)
                .bind(v.effective_name())
                .bind(v.effective_delta(price))
                .bind(v.stock.unwrap_or(0))
                .bind(clean_opt(v.sku.as_deref()))
                .bind(clean_opt(v.image_path.as_deref()))
                .bind(v.options.as_ref().map(|o| o.to_string()))
                .bind(v.weight_g)
                .execute(&mut *tx)
                .await?;
            }
        }
        // Delete only variants the patch truly removed. (A removed
        // variant's order_items link is SET NULL by the FK and its cart
        // lines CASCADE — correct, since the variant no longer exists.)
        for old_id in &leftover_old {
            sqlx::query("DELETE FROM product_variants WHERE id = ?")
                .bind(old_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    if let Some(attrs) = req.attributes.as_ref() {
        sqlx::query("DELETE FROM product_attributes WHERE product_id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        insert_attributes(&mut tx, &id, Some(attrs)).await?;
    }
    if let Some(values) = &validated_attribute_values {
        crate::product_ext::replace_attribute_values_tx(&mut tx, &id, values).await?;
    }
    if let Some(images) = &req.images {
        let images = dedupe_image_urls(images);
        sqlx::query("DELETE FROM product_images WHERE product_id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        for (i, url) in images.iter().enumerate() {
            sqlx::query(
                "INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&id)
            .bind(url)
            .bind(i as i64)
            .execute(&mut *tx)
            .await?;
        }
        let first = images.first().cloned();
        sqlx::query("UPDATE products SET image_path = ? WHERE id = ?")
            .bind(first)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_product_detail(&state.pool, &id).await?,
    )))
}

async fn delete_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &id).await?;
    let Some(s) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(s.clone()))?;
    require_seller_not_suspended(&auth, &state.pool, &s).await?;
    // Soft delete only when no non-cancelled order references the product.
    let referencing: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT o.id) FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE oi.product_id = ? AND o.status <> 'cancelled'",
    )
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    if referencing > 0 {
        return Err(ApiError::Conflict(format!(
            "cannot delete: {referencing} non-cancelled order(s) reference this product"
        )));
    }
    // Loop 15 P2: a deleted product's images must not survive it —
    // collect the stored file URLs BEFORE the rows go (product_images
    // + the primary image_path), then delete the rows and remove the
    // local files, exactly like Loop 14's account delete. Remote URLs
    // are ignored by the remover; a missing file is not an error.
    let mut image_urls: Vec<String> =
        sqlx::query_scalar("SELECT url FROM product_images WHERE product_id = ?")
            .bind(&id)
            .fetch_all(&state.pool)
            .await?;
    let thumb: Option<String> = sqlx::query_scalar("SELECT image_path FROM products WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    if let Some(t) = thumb {
        if !t.is_empty() {
            image_urls.push(t);
        }
    }
    // Full-scan 2026-12-18 P1 #12: the file removal used to be
    // unconditional — seller B referencing seller A's image URL
    // (rows written before the create/update ownership guard, or
    // any shared URL) deleted A's underlying file with B's
    // product. Now the soft-delete, image-row removal and the
    // remaining-reference count run under one write lock, and a
    // local file is removed ONLY when no other live product
    // references it (image row or thumbnail).
    let image_urls = dedupe_image_urls(&image_urls);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("UPDATE products SET deleted = 1 WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM product_images WHERE product_id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    let mut removable: Vec<String> = Vec::new();
    for url in &image_urls {
        if !url.starts_with("/uploads/") {
            continue;
        }
        // Batch C: hero-ad and variant references count too — a
        // seller product that referenced the public hero image
        // (row written before the ownership guard, or via any
        // other path) must not delete the homepage file.
        let refs: i64 = sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM product_images pi \
                     JOIN products p ON p.id = pi.product_id \
                     WHERE pi.url = ? AND p.deleted = 0) \
                  + (SELECT COUNT(*) FROM products \
                     WHERE image_path = ? AND deleted = 0) \
                  + (SELECT COUNT(*) FROM product_variants v \
                     JOIN products p ON p.id = v.product_id \
                     WHERE v.image_path = ? AND p.deleted = 0) \
                  + (SELECT COUNT(*) FROM hero_ads WHERE image_url = ?)",
        )
        .bind(url)
        .bind(url)
        .bind(url)
        .bind(url)
        .fetch_one(&mut *tx)
        .await?;
        if refs == 0 {
            removable.push(url.clone());
        }
    }
    tx.commit().await?;
    for url in &removable {
        remove_local_upload(url);
    }
    Ok(Json(ApiResponse::new(json!({ "deleted": true, "id": id }))))
}

// ---------------------------------------------------------------------------
// Inventory
// ---------------------------------------------------------------------------

async fn list_inventory(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(filter): Query<InventoryFilter>,
) -> Result<Json<Paginated<InventoryRow>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    // B4-17: paginated (reuse Pagination); variants fetched in one
    // `IN (...)` query instead of one query per product.
    // L4-B P1-3: low/out filters run in SQL (with the total), so a
    // filtered inventory paginates correctly instead of filtering one
    // loaded page client-side. Low-stock uses the unified definition
    // (stock 1–5: product stock > 0 AND <= threshold, OR any variant
    // stock 1–5), same as the dashboard and the products low_stock
    // filter. Stock 0 is out of stock, never low stock. Active-only
    // (Loop 6): drafts are not sellable, so a draft with stock 3 must
    // not appear in a filter whose total excludes it.
    let filter_sql = if filter.low_stock_only.unwrap_or(false) {
        format!(
            " AND status = 'active' AND stock > 0 AND (stock <= {LOW_STOCK_THRESHOLD} OR EXISTS \
             (SELECT 1 FROM product_variants v WHERE v.product_id = products.id \
              AND v.stock > 0 AND v.stock <= {LOW_STOCK_THRESHOLD}))"
        )
    } else if filter.out_of_stock_only.unwrap_or(false) {
        " AND stock = 0".to_string()
    } else {
        String::new()
    };
    // Loop 15 P2: `q` is a substring match on the product name
    // (LIKE-escaped, so `%`/`_` in the query cannot widen it).
    let search = filter.q.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let search_sql = if search.is_some() {
        " AND name LIKE ? ESCAPE '\\'".to_string()
    } else {
        String::new()
    };
    let search_pat = search.map(|q| format!("%{}%", escape_like(q)));
    let total_sql = format!(
        "SELECT COUNT(*) FROM products WHERE store_id = ? AND deleted = 0 {filter_sql}{search_sql}"
    );
    let total: i64 = {
        let mut qb = sqlx::query_scalar(&total_sql).bind(&store_id);
        if let Some(pat) = &search_pat {
            qb = qb.bind(pat);
        }
        qb.fetch_one(&state.pool).await?
    };
    let rows_sql = format!(
        "SELECT * FROM products WHERE store_id = ? AND deleted = 0 {filter_sql}{search_sql}
         ORDER BY name LIMIT ? OFFSET ?"
    );
    let rows = {
        let mut qb = sqlx::query(&rows_sql).bind(&store_id);
        if let Some(pat) = &search_pat {
            qb = qb.bind(pat);
        }
        qb.bind(pagination.limit() as i64)
            .bind(pagination.offset() as i64)
            .fetch_all(&state.pool)
            .await?
    };
    let product_ids: Vec<String> = rows
        .iter()
        .map(|r| r.try_get::<String, _>("id"))
        .collect::<std::result::Result<_, _>>()?;
    let mut variants_by_product: std::collections::HashMap<String, Vec<VariantView>> =
        std::collections::HashMap::new();
    if !product_ids.is_empty() {
        let placeholders = product_ids
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT * FROM product_variants WHERE product_id IN ({placeholders}) ORDER BY rowid"
        );
        let mut q = sqlx::query(&sql);
        for pid in &product_ids {
            q = q.bind(pid);
        }
        let variant_rows = q.fetch_all(&state.pool).await?;
        for v in &variant_rows {
            let pid: String = v.try_get("product_id")?;
            variants_by_product
                .entry(pid)
                .or_default()
                .push(variant_view_from_row(v, None)?);
        }
    }
    let mut out = Vec::new();
    for r in &rows {
        let product_id: String = r.try_get("id")?;
        let stock: i64 = r.try_get("stock")?;
        let variants = variants_by_product.remove(&product_id).unwrap_or_default();
        let low_stock = stock > 0
            && (stock <= LOW_STOCK_THRESHOLD
                || variants
                    .iter()
                    .any(|v| v.stock > 0 && v.stock <= LOW_STOCK_THRESHOLD));
        // (Low/out filtering already happened in SQL above — no
        // second client-side pass here, or a filtered page would
        // silently lose rows.)
        out.push(InventoryRow {
            product_id,
            name: r.try_get("name")?,
            stock,
            low_stock_threshold: LOW_STOCK_THRESHOLD,
            low_stock,
            variants,
        });
    }
    Ok(Json(Paginated::new(out, total as u64, &pagination)))
}

async fn update_inventory(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(product_id): Path<String>,
    Json(req): Json<UpdateStockRequest>,
) -> Result<Json<ApiResponse<InventoryRow>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &product_id).await?;
    let Some(s) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(s.clone()))?;
    require_seller_not_suspended(&auth, &state.pool, &s).await?;
    // Loop 19 (E8 §15): inventory PATCH shares the per-store
    // heavy-write bucket with product PATCH.
    check_seller_heavy_write(&s)?;
    match (req.stock, req.variant_id.as_deref()) {
        (Some(stock), None) => {
            if !(0..=999_999).contains(&stock) {
                return Err(ApiError::BadRequest("stock must be 0–999,999".into()));
            }
            sqlx::query("UPDATE products SET stock = ? WHERE id = ?")
                .bind(stock)
                .bind(&product_id)
                .execute(&state.pool)
                .await?;
        }
        (Some(stock), Some(variant_id)) => {
            // Seller P2: variant stock was unbounded above here
            // (only >= 0) while product stock caps at 999,999 —
            // same bound as validate_product's variant check.
            if !(0..=999_999).contains(&stock) {
                return Err(ApiError::BadRequest(
                    "variant stock must be 0–999,999".into(),
                ));
            }
            let n = sqlx::query(
                "UPDATE product_variants SET stock = ? WHERE id = ? AND product_id = ?",
            )
            .bind(stock)
            .bind(variant_id)
            .bind(&product_id)
            .execute(&state.pool)
            .await?
            .rows_affected();
            if n == 0 {
                return Err(ApiError::NotFound("variant not found".into()));
            }
        }
        (None, _) => {
            return Err(ApiError::BadRequest(
                "stock is required (and optional variant_id for variant stock)".into(),
            ));
        }
    }
    // Return the refreshed inventory row.
    let rows = sqlx::query("SELECT * FROM products WHERE id = ?")
        .bind(&product_id)
        .fetch_one(&state.pool)
        .await?;
    let name: String = rows.try_get("name")?;
    let stock: i64 = rows.try_get("stock")?;
    let variant_rows =
        sqlx::query("SELECT * FROM product_variants WHERE product_id = ? ORDER BY rowid")
            .bind(&product_id)
            .fetch_all(&state.pool)
            .await?;
    let mut variants = Vec::new();
    for v in &variant_rows {
        variants.push(variant_view_from_row(v, None)?);
    }
    let low_stock = stock > 0
        && (stock <= LOW_STOCK_THRESHOLD
            || variants
                .iter()
                .any(|v| v.stock > 0 && v.stock <= LOW_STOCK_THRESHOLD));
    Ok(Json(ApiResponse::new(InventoryRow {
        product_id,
        name,
        stock,
        low_stock_threshold: LOW_STOCK_THRESHOLD,
        low_stock,
        variants,
    })))
}

async fn update_variant_stock(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(variant_id): Path<String>,
    Json(req): Json<UpdateStockRequest>,
) -> Result<Json<ApiResponse<VariantView>>> {
    require_seller(&auth)?;
    let stock = req
        .stock
        .ok_or_else(|| ApiError::BadRequest("stock is required".into()))?;
    // Seller P2: same 0–999,999 bound as product/variant creation.
    if !(0..=999_999).contains(&stock) {
        return Err(ApiError::BadRequest(
            "variant stock must be 0–999,999".into(),
        ));
    }
    let row = sqlx::query(
        "SELECT v.*, p.store_id FROM product_variants v
         JOIN products p ON p.id = v.product_id
         WHERE v.id = ? AND p.deleted = 0",
    )
    .bind(&variant_id)
    .fetch_optional(&state.pool)
    .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("variant not found".into()));
    };
    let own = own_store_id(&state.pool, &auth).await?;
    let store_id: Option<String> = row.try_get("store_id")?;
    check_store_ownership(&auth, &own, &store_id)?;
    if let Some(sid) = &store_id {
        require_seller_not_suspended(&auth, &state.pool, sid).await?;
    }
    // Loop 19 (E8 §15): variant stock PATCH shares the per-store
    // heavy-write bucket; a storeless (seeded) product edited by
    // an admin keys on the admin instead.
    check_seller_heavy_write(store_id.as_deref().unwrap_or(&auth.user_id))?;
    sqlx::query("UPDATE product_variants SET stock = ? WHERE id = ?")
        .bind(stock)
        .bind(&variant_id)
        .execute(&state.pool)
        .await?;
    let row = sqlx::query("SELECT * FROM product_variants WHERE id = ?")
        .bind(&variant_id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(variant_view_from_row(&row, None)?)))
}

// ---------------------------------------------------------------------------
// Orders
// ---------------------------------------------------------------------------

async fn list_orders(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(filter): Query<SellerOrderListQuery>,
) -> Result<Json<Paginated<OrderRow>>> {
    require_seller(&auth)?;
    let scope = list_scope(&state.pool, &auth).await?;
    if let Some(status) = &filter.status {
        if !ORDER_STATUSES.contains(&status.as_str()) {
            return Err(ApiError::BadRequest(format!(
                "unknown order status '{status}'"
            )));
        }
    }
    let search = filter
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(s) = search {
        if s.len() > 100 {
            return Err(ApiError::BadRequest(
                "search is too long (max 100 chars)".into(),
            ));
        }
    }
    let parse_date = |v: &Option<String>, name: &str| -> Result<Option<String>> {
        match v {
            None => Ok(None),
            Some(raw) => {
                let d =
                    chrono::NaiveDate::parse_from_str(raw.trim(), "%Y-%m-%d").map_err(|_| {
                        ApiError::BadRequest(format!("{name} must be a date (YYYY-MM-DD)"))
                    })?;
                Ok(Some(d.format("%Y-%m-%d").to_string()))
            }
        }
    };
    let from = parse_date(&filter.from, "from")?;
    let to = parse_date(&filter.to, "to")?;
    if let (Some(f), Some(t)) = (&from, &to) {
        if f > t {
            return Err(ApiError::BadRequest("from must not be after to".into()));
        }
    }
    // Check-on-read auto-cancel (PK-E C-27), same sweep as the buyer
    // reads — the seller list never shows a stale placed order past
    // ship-by. (Buyer soft-deleted orders still appear here: deletion
    // only hides the order from the buyer's own view.)
    let _ = crate::routes::orders::sweep_overdue_orders(&state.pool).await;
    let pagination = Pagination {
        page: filter.page,
        per_page: filter.per_page,
    };
    let store_sql = scope.as_deref().map(|_| "AND o.store_id = ?").unwrap_or("");
    let status_sql = filter
        .status
        .as_deref()
        .map(|_| "AND o.status = ?")
        .unwrap_or("");
    // Search matches order number / order id / product name on the
    // order / buyer name. LIKE wildcards in the term are escaped.
    let search_sql = search.map(|_| {
        " AND (o.order_number LIKE ? ESCAPE '\\' OR o.id LIKE ? ESCAPE '\\' \
         OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.name LIKE ? ESCAPE '\\') \
         OR EXISTS (SELECT 1 FROM users u WHERE u.id = o.user_id AND u.name LIKE ? ESCAPE '\\'))"
    });
    let from_sql = from.as_deref().map(|_| " AND date(o.placed_at) >= ?");
    let to_sql = to.as_deref().map(|_| " AND date(o.placed_at) <= ?");
    let where_sql = format!(
        "WHERE 1 = 1 {store_sql} {status_sql}{}{}{}",
        search_sql.unwrap_or(""),
        from_sql.unwrap_or(""),
        to_sql.unwrap_or("")
    );
    let count_sql = format!("SELECT COUNT(*) FROM orders o {where_sql}");
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
    if let Some(s) = &scope {
        count_q = count_q.bind(s);
    }
    if let Some(s) = &filter.status {
        count_q = count_q.bind(s);
    }
    if let Some(s) = search {
        let pat = format!(
            "%{}%",
            s.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        count_q = count_q
            .bind(pat.clone())
            .bind(pat.clone())
            .bind(pat.clone())
            .bind(pat);
    }
    if let Some(f) = &from {
        count_q = count_q.bind(f);
    }
    if let Some(t) = &to {
        count_q = count_q.bind(t);
    }
    let total = count_q.fetch_one(&state.pool).await? as u64;
    let list_sql = format!(
        "SELECT o.*, (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) AS item_count \
         FROM orders o {where_sql} \
         ORDER BY o.placed_at DESC LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql);
    if let Some(s) = &scope {
        list_q = list_q.bind(s);
    }
    if let Some(s) = &filter.status {
        list_q = list_q.bind(s);
    }
    if let Some(s) = search {
        let pat = format!(
            "%{}%",
            s.replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_")
        );
        list_q = list_q
            .bind(pat.clone())
            .bind(pat.clone())
            .bind(pat.clone())
            .bind(pat);
    }
    if let Some(f) = &from {
        list_q = list_q.bind(f);
    }
    if let Some(t) = &to {
        list_q = list_q.bind(t);
    }
    let rows = list_q
        .bind(pagination.limit() as i64)
        .bind(pagination.offset() as i64)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(order_row_from_row(r)?);
    }
    Ok(Json(Paginated::new(items, total, &pagination)))
}

async fn fetch_order_detail(pool: &SqlitePool, order_id: &str) -> Result<OrderDetail> {
    let row = sqlx::query(
        "SELECT o.*, (SELECT COUNT(*) FROM order_items WHERE order_id = o.id) AS item_count
         FROM orders o WHERE o.id = ?",
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("order not found".into()));
    };
    let base = order_row_from_row(&row)?;
    let user_id: String = row.try_get("user_id")?;
    let phone: Option<String> = row.try_get("phone")?;
    let address: Option<String> = row.try_get("address")?;
    let shipping_method: String = row.try_get("shipping_method")?;
    let item_rows = sqlx::query("SELECT * FROM order_items WHERE order_id = ? ORDER BY rowid")
        .bind(order_id)
        .fetch_all(pool)
        .await?;
    let mut items = Vec::new();
    for it in &item_rows {
        items.push(OrderItemView {
            id: it.try_get("id")?,
            product_id: it.try_get("product_id")?,
            name: it.try_get("name")?,
            variant_name: it.try_get("variant_name")?,
            unit_price: it.try_get("unit_price")?,
            qty: it.try_get("qty")?,
            line_total: it.try_get("line_total")?,
        });
    }
    let hist_rows = sqlx::query(
        "SELECT status, note, at FROM order_status_history WHERE order_id = ? ORDER BY at, rowid",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?;
    let mut history = Vec::new();
    for h in &hist_rows {
        history.push(StatusHistoryView {
            status: h.try_get("status")?,
            note: h.try_get("note")?,
            at: h.try_get("at")?,
        });
    }
    Ok(OrderDetail {
        row: base,
        user_id,
        phone,
        address,
        shipping_method,
        items,
        history,
    })
}

async fn order_store_id(pool: &SqlitePool, order_id: &str) -> Result<Option<Option<String>>> {
    let row = sqlx::query("SELECT store_id FROM orders WHERE id = ?")
        .bind(order_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.try_get("store_id").unwrap_or(None)))
}

async fn get_order(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    require_seller(&auth)?;
    // Check-on-read auto-cancel (PK-E C-27), same sweep as the buyer
    // reads.
    let _ = crate::routes::orders::sweep_overdue_orders(&state.pool).await;
    let own = own_store_id(&state.pool, &auth).await?;
    match order_store_id(&state.pool, &id).await? {
        None => Err(ApiError::NotFound("order not found".into())),
        Some(store) => {
            check_store_ownership(&auth, &own, &store)?;
            Ok(Json(ApiResponse::new(
                fetch_order_detail(&state.pool, &id).await?,
            )))
        }
    }
}

// Stock/coin restoration on cancel and dispute refund lives in
// `routes::orders` (`restore_cancelled_order` /
// `apply_order_refund_in_tx` / `restore_order_stock`): one shared,
// refund_total-aware implementation, so a partial refund followed
// by a cancel (or another refund) restores each unit and coin
// exactly once. The seller-local full-restore copies that used to
// sit here double-restored after a partial refund.

async fn update_order_status(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateOrderStatusRequest>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = order_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("order not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    // Suspended sellers cannot ship (cancel stays open so buyers
    // are not stranded). Logical scan 2026-12-14.
    if req.status == "shipped" {
        if let Some(sid) = &store {
            require_seller_not_suspended(&auth, &state.pool, sid).await?;
        }
    }
    if !ORDER_STATUSES.contains(&req.status.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "unknown order status '{}'",
            req.status
        )));
    }
    let current = fetch_order_detail(&state.pool, &id).await?;
    // A second cancel of an already-cancelled order is a 409, matching
    // the buyer cancel path — not a 400 from the transition table.
    if req.status == "cancelled" && current.row.status == "cancelled" {
        return Err(ApiError::Conflict("order is already cancelled".into()));
    }
    if !allowed_transition(&current.row.status, &req.status) {
        return Err(ApiError::BadRequest(format!(
            "cannot move order from '{}' to '{}'",
            current.row.status, req.status
        )));
    }
    // Security scan 2026-12-16 P1-8: an order with an open dispute
    // must not be shipped out from under the dispute (refund +
    // restock, then ship/deliver/complete = double recovery).
    if req.status == "shipped" {
        let open_disputes: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM disputes WHERE order_id = ? \
             AND status IN ('open', 'waiting_seller', 'escalated')",
        )
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
        if open_disputes > 0 {
            return Err(ApiError::Conflict(
                "order has an open dispute; resolve it before shipping".into(),
            ));
        }
    }
    // Self-complete (logical scan 2026-12-14, orders P1): the
    // seller could mark delivered then completed immediately,
    // starting finance/protection clocks with no buyer receipt.
    // Completion is the buyer's confirm-receipt (orders.rs), or —
    // if the buyer never confirms — the seller may complete only
    // after the delivered timestamp is older than the buyer
    // protection window (platform setting, default 15 days).
    if req.status == "completed" && !is_admin(&auth) {
        let protection_days = crate::settings::buyer_protection_days(&state.pool).await;
        let window_passed: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM order_status_history \
             WHERE order_id = ? AND status = 'delivered' \
             AND datetime(at, '+' || ? || ' days') <= datetime('now')",
        )
        .bind(&id)
        .bind(protection_days)
        .fetch_one(&state.pool)
        .await?;
        if window_passed == 0 {
            return Err(ApiError::Conflict(format!(
                "order cannot be completed by the seller until the buyer confirms \
                 receipt or {protection_days} days pass after delivery"
            )));
        }
    }
    // Slice B2 (PK-E C-19): tracking is stored on the order row when
    // the seller ships it (carrier + tracking_number columns, migration
    // 008) — not only as a free-text history note. Either field may be
    // set alone; both are capped at 80 chars.
    let courier = req
        .courier
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let tracking = req
        .tracking_number
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(c) = courier {
        if c.len() > 80 {
            return Err(ApiError::BadRequest(
                "courier is too long (max 80 chars)".into(),
            ));
        }
    }
    if let Some(t) = tracking {
        if t.len() > 80 {
            return Err(ApiError::BadRequest(
                "tracking_number is too long (max 80 chars)".into(),
            ));
        }
    }
    // Seller-attested delivery (full-scan 2026-12-18, cross-
    // cutting): a seller could ship with no carrier/tracking and
    // mark delivered instantly, starting protection/finance
    // clocks and coins with zero courier proof. Now, for
    // non-admins:
    //  * `shipped` requires BOTH carrier and tracking number
    //    (supplied now or already on the order row);
    //  * `delivered` requires carrier+tracking on record (a
    //    legacy shipped order can backfill them in this request,
    //    so existing orders are not stranded) AND at least
    //    60 minutes since the shipped history row — instant
    //    ship→delivered is not a physical delivery. Orders with
    //    no shipped history row (legacy) skip the time guard.
    // Admins are exempt (ops correction path).
    if !is_admin(&auth) && (req.status == "shipped" || req.status == "delivered") {
        let has_carrier = courier.is_some()
            || current
                .row
                .carrier
                .as_deref()
                .is_some_and(|c| !c.trim().is_empty());
        let has_tracking = tracking.is_some()
            || current
                .row
                .tracking_number
                .as_deref()
                .is_some_and(|t| !t.trim().is_empty());
        if !has_carrier || !has_tracking {
            return Err(ApiError::BadRequest(
                "carrier and tracking_number are required to mark an order shipped/delivered"
                    .into(),
            ));
        }
        if req.status == "delivered" {
            let shipped_long_enough: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM order_status_history \
                 WHERE order_id = ? AND status = 'shipped' \
                   AND datetime(at, '+60 minutes') <= datetime('now')",
            )
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
            let shipped_rows: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM order_status_history \
                 WHERE order_id = ? AND status = 'shipped'",
            )
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
            if shipped_rows > 0 && shipped_long_enough == 0 {
                return Err(ApiError::Conflict(
                    "order was shipped less than 60 minutes ago; \
                     it cannot be marked delivered yet"
                        .into(),
                ));
            }
        }
    }
    // Council Loop 18 (BE-C, E8 §13): the history `note` had no
    // length cap (bounded only by the 1 MiB JSON body limit).
    // 500 chars beside the 80-char courier/tracking caps; chars,
    // not bytes (Bangla is ~3 bytes/char), like dispute replies.
    if let Some(n) = req.note.as_deref() {
        if n.chars().count() > 500 {
            return Err(ApiError::BadRequest(
                "note is too long (max 500 chars)".into(),
            ));
        }
    }
    let mut note = req.note.clone().unwrap_or_default();
    if let (Some(courier), Some(tracking)) = (courier, tracking) {
        if !note.is_empty() {
            note.push_str("; ");
        }
        note.push_str(&format!("tracking: {courier} {tracking}"));
    }
    // B4-02: the status change is guarded inside the transaction
    // (`WHERE status = <expected>`, same atomic pattern as the buyer
    // cancel in orders.rs) so two concurrent cancels cannot both apply.
    let mut tx = state.pool.begin().await?;
    let affected = sqlx::query(
        "UPDATE orders SET status = ?, updated_at = datetime('now') WHERE id = ? AND status = ?",
    )
    .bind(&req.status)
    .bind(&id)
    .bind(&current.row.status)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if affected == 0 {
        return Err(ApiError::Conflict(
            "order status changed before this update; please reload and retry".into(),
        ));
    }
    // Final-gap P1 #4 (migration 051): freeze the commission
    // snapshot at completion, in the same tx as the flip, so a
    // later rate edit cannot reprice this order. Stamped once
    // (NULL-guarded inside the helper).
    if req.status == "completed" {
        stamp_commission_snapshot(&mut tx, &id).await?;
    }
    // Slice B2 (PK-E C-19): persist tracking on the order row when
    // shipping (in addition to the history note above).
    if (req.status == "shipped" || req.status == "delivered")
        && (courier.is_some() || tracking.is_some())
    {
        sqlx::query(
            "UPDATE orders SET carrier = COALESCE(?, carrier), \
             tracking_number = COALESCE(?, tracking_number) WHERE id = ?",
        )
        .bind(courier)
        .bind(tracking)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    }
    if req.status == "cancelled" {
        // Seller-cancel mirrors buyer-cancel via the shared
        // orders.rs path, in the same tx (the guarded status flip
        // above is the once-only guard): restores only the stock/
        // coins a prior dispute refund has not already returned,
        // and releases coupons like buyer/admin cancel.
        let order_meta = sqlx::query("SELECT user_id, coins_used FROM orders WHERE id = ?")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
        let buyer_id: String = order_meta.try_get("user_id")?;
        let coins_used: i64 = order_meta.try_get("coins_used")?;
        super::orders::restore_cancelled_order(&mut tx, &id, &buyer_id, coins_used).await?;
    }
    if req.status == "delivered" {
        // B5-14: +5 delivery grant to the order's buyer, once per order
        // (guarded inside grant_delivery_coins); in the same tx.
        grant_delivery_coins(&mut tx, &current.user_id, &id).await?;
    }
    sqlx::query(
        "INSERT INTO order_status_history (id, order_id, status, note) VALUES (?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&req.status)
    .bind(if note.is_empty() { None } else { Some(note) })
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // Notify the buyer (B5-09/B5-19: linked to the order).
    let _ = notify(
        &state.pool,
        &current.user_id,
        "order",
        &format!("Order {} is now {}", current.row.order_number, req.status),
        "",
        Some(&id),
        Some(&format!("/commerce.html?view=order&id={id}")),
        Some("order_status_changed"),
        &json!({"order_number": current.row.order_number, "status": req.status}),
    )
    .await;
    Ok(Json(ApiResponse::new(
        fetch_order_detail(&state.pool, &id).await?,
    )))
}

/// Council Loop 18 (BE-C, E8 §13): genuine shipping-override
/// changes per user per minute, mirroring dispute-reply. No-op
/// calls (method+fee unchanged) skip the history insert entirely
/// and do not count against this window.
const SHIPPING_OVERRIDES_PER_MIN: u32 = 20;

/// PATCH /seller/orders/:id/shipping — per-order shipping override
/// (slice B2, PK-E C-11). The seller may change the shipping method
/// and/or fee for their own order while it is still `placed` or
/// `confirmed` (before shipment). The order total is recomputed from
/// the new fee (`subtotal − discount − coins + shipping`, floored at
/// 0) so the order still reconciles. The stored per-order fee is
/// authoritative once written — checkout's Economy=Standard default
/// (৳60 Dhaka / ৳120 elsewhere, free at ≥ ৳1,500) only applies at
/// placement. Shipped/delivered/completed/cancelled orders → 409;
/// another store's order → 403; unknown → 404.
async fn update_order_shipping(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateShippingRequest>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = order_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("order not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    if let Some(sid) = &store {
        require_seller_not_suspended(&auth, &state.pool, sid).await?;
    }
    let current = fetch_order_detail(&state.pool, &id).await?;
    if current.row.status != "placed" && current.row.status != "confirmed" {
        return Err(ApiError::Conflict(format!(
            "shipping can only be changed before shipment (status is {})",
            current.row.status
        )));
    }
    let method = match req.shipping_method.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(m) => {
            let m = m.to_ascii_lowercase();
            if !matches!(m.as_str(), "standard" | "express" | "economy") {
                return Err(ApiError::BadRequest(format!(
                    "unknown shipping_method '{m}' (standard|express|economy)"
                )));
            }
            Some(m)
        }
    };
    if let Some(fee) = req.shipping_fee {
        if !(0..=100_000).contains(&fee) {
            return Err(ApiError::BadRequest(
                "shipping_fee must be between 0 and 100000".into(),
            ));
        }
    }
    if method.is_none() && req.shipping_fee.is_none() {
        return Err(ApiError::BadRequest(
            "shipping_method or shipping_fee is required".into(),
        ));
    }
    // The seller's OrderDetail does not carry the coins discount, so
    // read the money columns directly for the recompute.
    let money = sqlx::query(
        "SELECT subtotal, discount_total, coins_discount, shipping_fee, shipping_method \
         FROM orders WHERE id = ?",
    )
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    let subtotal: i64 = money.try_get("subtotal")?;
    let discount_total: i64 = money.try_get("discount_total")?;
    let coins_discount: i64 = money.try_get("coins_discount")?;
    let old_fee: i64 = money.try_get("shipping_fee")?;
    let old_method: String = money.try_get("shipping_method")?;
    let new_fee = req.shipping_fee.unwrap_or(old_fee);
    // Logical scan 2026-12-14 (orders P1): the fee could be raised
    // to ৳100,000 after placement with no buyer consent, inflating
    // the total the buyer agreed to. Smallest safe rule (no
    // consent state exists): the seller may only lower the fee
    // (or change method at the same/lower fee), never raise it
    // above the amount on the placed order.
    if new_fee > old_fee {
        return Err(ApiError::BadRequest(format!(
            "shipping_fee cannot be increased after the order is placed \
             (placed fee is ৳{old_fee}); it can only be lowered"
        )));
    }
    let new_method = method.clone().unwrap_or_else(|| old_method.clone());
    // Council Loop 18 (BE-C, E8 §13): a no-op override used to
    // insert an order_status_history row on every call, unlimited
    // — history/DB flooding on the seller's own order. Unchanged
    // method+fee returns the current detail with no row written
    // and no rate-window charge.
    if new_method == old_method && new_fee == old_fee {
        return Ok(Json(ApiResponse::new(current)));
    }
    // Genuine changes are rate-limited per user (20/min, mirroring
    // dispute-reply), checked after validation/ownership and the
    // no-op return, before any write — a 429 writes no history
    // row and leaves method/fee/total untouched.
    check_rate_window(
        "seller-shipping-override",
        &auth.user_id,
        SHIPPING_OVERRIDES_PER_MIN,
        std::time::Duration::from_secs(60),
    )?;
    let new_total = (subtotal - discount_total - coins_discount + new_fee).max(0);
    let mut tx = state.pool.begin().await?;
    let flipped = sqlx::query(
        "UPDATE orders SET shipping_method = ?, shipping_fee = ?, total = ?, \
         updated_at = datetime('now') WHERE id = ? AND status IN ('placed', 'confirmed')",
    )
    .bind(&new_method)
    .bind(new_fee)
    .bind(new_total)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() == 0 {
        return Err(ApiError::Conflict(
            "order status changed before this update; please reload and retry".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO order_status_history (id, order_id, status, note) VALUES (?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&current.row.status)
    .bind(format!(
        "Shipping updated: {new_method} ৳{new_fee} (was {old_method} ৳{old_fee})",
    ))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_order_detail(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Disputes (seller side)
// ---------------------------------------------------------------------------

async fn dispute_store_id(pool: &SqlitePool, dispute_id: &str) -> Result<Option<Option<String>>> {
    let row = sqlx::query("SELECT store_id FROM disputes WHERE id = ?")
        .bind(dispute_id)
        .fetch_optional(pool)
        .await?;
    Ok(row.map(|r| r.try_get("store_id").unwrap_or(None)))
}

fn dispute_row_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<DisputeRow> {
    Ok(DisputeRow {
        id: row.try_get("id")?,
        order_id: row.try_get("order_id")?,
        user_id: row.try_get("user_id")?,
        store_id: row.try_get("store_id")?,
        dispute_type: row.try_get("type")?,
        status: row.try_get("status")?,
        reason: row.try_get("reason")?,
        seller_reply: row.try_get("seller_reply")?,
        resolution: row.try_get("resolution").unwrap_or(None),
        resolution_note: row.try_get("resolution_note").unwrap_or(None),
        refund_amount: row.try_get("refund_amount").unwrap_or(None),
        response_due_at: row.try_get("response_due_at").unwrap_or(None),
        counter_offer_amount: row.try_get("counter_offer_amount").unwrap_or(None),
        counter_offer_by: row.try_get("counter_offer_by").unwrap_or(None),
        counter_offer_status: row.try_get("counter_offer_status").unwrap_or(None),
        escalated_at: row.try_get("escalated_at").unwrap_or(None),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        buyer_name: row.try_get("buyer_name").unwrap_or(None),
        order_number: row.try_get("order_number").unwrap_or(None),
        return_state: row.try_get("return_state").unwrap_or(None),
        goods_received_at: row.try_get("goods_received_at").unwrap_or(None),
        replacement_order_id: row.try_get("replacement_order_id").unwrap_or(None),
    })
}

async fn list_disputes(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(filter): Query<StatusFilter>,
) -> Result<Json<Paginated<DisputeRow>>> {
    require_seller(&auth)?;
    let scope = list_scope(&state.pool, &auth).await?;
    let store_sql = scope.as_deref().map(|_| "AND d.store_id = ?").unwrap_or("");
    let status_sql = filter
        .status
        .as_deref()
        .map(|_| "AND d.status = ?")
        .unwrap_or("");
    let count_sql = format!("SELECT COUNT(*) FROM disputes d WHERE 1 = 1 {store_sql} {status_sql}");
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
    if let Some(s) = &scope {
        count_q = count_q.bind(s);
    }
    if let Some(s) = &filter.status {
        count_q = count_q.bind(s);
    }
    let total = count_q.fetch_one(&state.pool).await? as u64;
    let list_sql = format!(
        "SELECT d.*, u.name AS buyer_name, o.order_number AS order_number FROM disputes d \
         LEFT JOIN users u ON u.id = d.user_id LEFT JOIN orders o ON o.id = d.order_id \
         WHERE 1 = 1 {store_sql} {status_sql}
         ORDER BY d.created_at DESC, d.rowid DESC LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql);
    if let Some(s) = &scope {
        list_q = list_q.bind(s);
    }
    if let Some(s) = &filter.status {
        list_q = list_q.bind(s);
    }
    let rows = list_q
        .bind(pagination.limit() as i64)
        .bind(pagination.offset() as i64)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(dispute_row_from_row(r)?);
    }
    Ok(Json(Paginated::new(items, total, &pagination)))
}

/// GET /api/v1/seller/returns — the seller's return requests, newest
/// first, paginated (Loop 16 R2 P2). A return request IS a dispute of
/// type `return` (buyer opens it via POST /disputes); before this
/// endpoint the Returns tab read browser localStorage, which no buyer
/// flow ever writes, so it could never list a real return. Same
/// `DisputeRow` shape and store scoping as `list_disputes`, filtered
/// to `type = 'return'`; other dispute types stay on the Disputes tab.
/// A seller with no store gets 404 (via `list_scope`); a buyer gets
/// 403 (via `require_seller`).
async fn list_returns(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<DisputeRow>>> {
    require_seller(&auth)?;
    let scope = list_scope(&state.pool, &auth).await?;
    let store_sql = scope.as_deref().map(|_| "AND d.store_id = ?").unwrap_or("");
    let count_sql = format!("SELECT COUNT(*) FROM disputes d WHERE d.type = 'return' {store_sql}");
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
    if let Some(s) = &scope {
        count_q = count_q.bind(s);
    }
    let total = count_q.fetch_one(&state.pool).await? as u64;
    let list_sql = format!(
        "SELECT d.*, u.name AS buyer_name, o.order_number AS order_number FROM disputes d \
         LEFT JOIN users u ON u.id = d.user_id LEFT JOIN orders o ON o.id = d.order_id \
         WHERE d.type = 'return' {store_sql}
         ORDER BY d.created_at DESC, d.rowid DESC LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql);
    if let Some(s) = &scope {
        list_q = list_q.bind(s);
    }
    let rows = list_q
        .bind(pagination.limit() as i64)
        .bind(pagination.offset() as i64)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(dispute_row_from_row(r)?);
    }
    Ok(Json(Paginated::new(items, total, &pagination)))
}

async fn fetch_dispute(pool: &SqlitePool, id: &str) -> Result<DisputeRow> {
    let row = sqlx::query(
        "SELECT d.*, u.name AS buyer_name, o.order_number AS order_number FROM disputes d \
         LEFT JOIN users u ON u.id = d.user_id LEFT JOIN orders o ON o.id = d.order_id WHERE d.id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?;
    match row {
        Some(r) => dispute_row_from_row(&r),
        None => Err(ApiError::NotFound("dispute not found".into())),
    }
}

async fn get_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<DisputeRow>>> {
    require_seller(&auth)?;
    // Check-on-read auto-escalation (PK-E C-22), same rule as the buyer
    // reads.
    let _ = crate::routes::disputes::escalate_overdue_disputes(&state.pool).await;
    let own = own_store_id(&state.pool, &auth).await?;
    match dispute_store_id(&state.pool, &id).await? {
        None => Err(ApiError::NotFound("dispute not found".into())),
        Some(store) => {
            check_store_ownership(&auth, &own, &store)?;
            Ok(Json(ApiResponse::new(
                fetch_dispute(&state.pool, &id).await?,
            )))
        }
    }
}

/// Council Loop 17 (BE-C, E8 §12): seller dispute-reply caps,
/// mirroring the buyer side (`routes::disputes::reply_dispute`:
/// 2000 chars; BE-B adds the same 20/min per-user rate there).
/// The seller side had NO length cap at all, and every reply
/// appends onto the legacy `seller_reply` column, so unbounded
/// replies grew that column O(n²) in bytes written, each with a
/// buyer notification. 2000 chars / 20 per minute are judgement
/// calls only in that they copy the buyer numbers exactly — a
/// human seller answering disputes never approaches either.
const DISPUTE_REPLY_MAX_CHARS: usize = 2000;
const DISPUTE_REPLIES_PER_MIN: u32 = 20;

async fn reply_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<DisputeReplyRequest>,
) -> Result<Json<ApiResponse<DisputeRow>>> {
    require_seller(&auth)?;
    if req.message.trim().is_empty() {
        return Err(ApiError::BadRequest("message is required".into()));
    }
    // Chars, not bytes (Bangla is ~3 bytes/char) — same count and
    // same message as the buyer side.
    if req.message.trim().chars().count() > DISPUTE_REPLY_MAX_CHARS {
        return Err(ApiError::BadRequest(
            "message is too long (max 2000 chars)".into(),
        ));
    }
    let own = own_store_id(&state.pool, &auth).await?;
    let store = dispute_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("dispute not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    let current = fetch_dispute(&state.pool, &id).await?;
    // B4-09/B5-12: no replies to a resolved/closed dispute.
    if current.status == "resolved" || current.status == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    // Loop 17 (BE-C): per-user reply rate, checked after ownership
    // and status (probing another store's dispute or a resolved
    // one never burns the window) and before the insert/append/
    // notify below — a 429 reply writes no message row, does not
    // append to `seller_reply`, and sends no notification.
    check_rate_window(
        "seller-dispute-reply",
        &auth.user_id,
        DISPUTE_REPLIES_PER_MIN,
        std::time::Duration::from_secs(60),
    )?;
    // Guarded transition inside BEGIN IMMEDIATE, mirroring the
    // buyer reply in disputes.rs: the UPDATE only lands from a
    // non-terminal status, so a reply racing a resolve/close can
    // never resurrect the dispute (which would allow a second
    // refund). The legacy `seller_reply` append and the
    // open → waiting_seller move (waiting on the buyer; other
    // statuses left alone) happen in the same statement, so
    // parallel replies cannot lose each other's append either.
    // The message row is inserted only after the flip succeeds,
    // same tx (B5-12: timestamped thread row in dispute_messages
    // (005); seller_reply keeps the appended legacy string).
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let flipped = sqlx::query(
        "UPDATE disputes SET \
         seller_reply = CASE WHEN seller_reply IS NULL OR seller_reply = '' \
                             THEN ? ELSE seller_reply || char(10) || ? END, \
         status = CASE WHEN status = 'open' THEN 'waiting_seller' ELSE status END, \
         updated_at = datetime('now') \
         WHERE id = ? AND status NOT IN ('resolved', 'closed')",
    )
    .bind(req.message.trim())
    .bind(req.message.trim())
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    sqlx::query(
        "INSERT INTO dispute_messages (id, dispute_id, author_role, body) VALUES (?, ?, 'seller', ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(req.message.trim())
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // B5-09: notify the buyer that the seller replied.
    // Loop 3, E4 P2: title/params show the human order number, never
    // the raw order UUID (order_number comes from the orders JOIN in
    // fetch_dispute; fall back to the id only if the order is gone).
    let order_number = current.order_number.as_deref().unwrap_or(&current.order_id);
    let _ = notify(
        &state.pool,
        &current.user_id,
        "dispute",
        &format!("Seller replied on your dispute for order {}", order_number),
        req.message.trim(),
        Some(&current.order_id),
        Some("/commerce.html?view=orders&tab=disputes"),
        Some("dispute_seller_replied"),
        &json!({"order_number": order_number}),
    )
    .await;
    Ok(Json(ApiResponse::new(
        fetch_dispute(&state.pool, &id).await?,
    )))
}

/// Goods still refundable on an order: the GOODS total (`subtotal −
/// discount_total − coins_discount`, shipping excluded) minus refunds
/// already recorded. FIX2-B1 (L2-D N1): a refund is capped at this,
/// never at the order TOTAL — shipping is not part of the seller's net
/// (the 5% fee base excludes it), so refunding the shipping portion
/// drove `net_revenue` negative. Shipping is not refunded through
/// this path; a buyer refunded in full gets the goods total back.
async fn goods_unrefunded(pool: &SqlitePool, order_id: &str) -> Result<i64> {
    let row = sqlx::query(
        "SELECT subtotal - discount_total - coins_discount AS goods, refund_total \
         FROM orders WHERE id = ?",
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("order not found".into()));
    };
    let goods: i64 = row.try_get("goods")?;
    let refunded: i64 = row.try_get("refund_total").unwrap_or(0);
    // FIX-WAVE-2 P1: replacement goods recovered count too.
    let replacement = super::orders::replacement_value_goods(pool, order_id).await?;
    Ok((goods - refunded - replacement).max(0))
}

async fn resolve_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<DisputeResolveRequest>,
) -> Result<Json<ApiResponse<DisputeRow>>> {
    require_seller(&auth)?;
    if !matches!(req.resolution.as_str(), "refund" | "replace" | "reject") {
        return Err(ApiError::BadRequest(
            "resolution must be 'refund', 'replace' or 'reject'".into(),
        ));
    }
    let own = own_store_id(&state.pool, &auth).await?;
    let store = dispute_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("dispute not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    let current = fetch_dispute(&state.pool, &id).await?;
    if current.status == "resolved" || current.status == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    // Seller attack-test 2026-12-29: an escalated (mediation)
    // dispute is admin's to decide — the seller could previously
    // reject/counter it himself with no admin involved.
    if current.status == "escalated" && !is_admin(&auth) {
        return Err(ApiError::Conflict(
            "dispute is escalated to Nook mediation".into(),
        ));
    }
    // Loop 13 (BE-3): everything that decides money/stock/coins now
    // runs INSIDE a BEGIN IMMEDIATE transaction (the cart.rs Loop 11
    // pattern). Before, the resolved/cancelled checks and the refund
    // maths ran on the pool and the UPDATE inside a deferred
    // transaction was unguarded (`WHERE id = ?`), so parallel
    // resolves of the same dispute all passed the pre-check and each
    // refunded, restored stock and returned coins (test: 5 of 8 won).
    // BEGIN IMMEDIATE takes the write lock up front — contenders
    // queue on busy_timeout instead of racing, then the in-tx
    // re-check sees the winner's committed 'resolved' and 409s. The
    // guarded UPDATE below is the belt to that braces: even if a
    // writer outside this path flips the dispute first, a 0-row flip
    // aborts before any money moves. Returning early drops `tx`,
    // rolling back (same pattern as the shipping guard above).
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let status_now: String = sqlx::query_scalar("SELECT status FROM disputes WHERE id = ?")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    if status_now == "resolved" || status_now == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    if status_now == "escalated" && !is_admin(&auth) {
        return Err(ApiError::Conflict(
            "dispute is escalated to Nook mediation".into(),
        ));
    }
    let order = sqlx::query(
        "SELECT order_number, status,
         subtotal - discount_total - coins_discount AS goods, refund_total
         FROM orders WHERE id = ?",
    )
    .bind(&current.order_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(order) = order else {
        return Err(ApiError::NotFound("order not found".into()));
    };
    let order_number: String = order.try_get("order_number")?;
    let order_status: String = order.try_get("status")?;
    // B4-10: a dispute on an already-cancelled order cannot be resolved
    // with a refund — the buyer cancel already refunded its coins and
    // restored its stock, so resolving here would double-count.
    // Re-checked in-tx: a cancel committing between the pre-checks
    // and the write lock must not slip past.
    if order_status == "cancelled" {
        return Err(ApiError::Conflict(
            "cannot resolve a dispute for a cancelled order".into(),
        ));
    }
    // P1-8: `replace` restocks in full, so like a refund it needs a
    // delivered/completed order — replacing an unshipped order
    // restocked units that could then ship and complete.
    if req.resolution == "replace" && !matches!(order_status.as_str(), "delivered" | "completed") {
        return Err(ApiError::Conflict(
            "a replacement needs a delivered order; before delivery, cancel or refund in full"
                .into(),
        ));
    }
    // A refund defaults to the UNREFUNDED GOODS remainder (goods −
    // already refunded), not the full order total: the goods cap
    // (FIX2-B1 / N1) means shipping is never refunded through this
    // path, so a "full" refund can no longer exceed the goods total
    // and drive the seller's net negative. Computed from the in-tx
    // row, so a parallel refund on another dispute of this order
    // cannot make this one over-refund past the cap.
    let goods: i64 = order.try_get("goods")?;
    let already_refunded_total: i64 = order.try_get("refund_total").unwrap_or(0);
    // FIX-WAVE-2 P1: a prior replacement already recovered its
    // goods value — the refundable remainder excludes it, so
    // the default refund after a replace is 0/rejected, never
    // a second full recovery.
    let replacement_value =
        super::orders::replacement_value_goods(&mut *tx, &current.order_id).await?;
    let unrefunded_goods = (goods - already_refunded_total - replacement_value).max(0);
    let refund_amount = if req.resolution == "refund" {
        let amount = req.refund_amount.unwrap_or(unrefunded_goods);
        if amount <= 0 || amount > unrefunded_goods {
            return Err(ApiError::BadRequest(format!(
                "refund_amount must be > 0 and no more than the unrefunded goods total (৳{unrefunded_goods}, excluding shipping)"
            )));
        }
        Some(amount)
    } else {
        None
    };
    let flipped = sqlx::query(
        "UPDATE disputes SET status = 'resolved', resolution = ?, resolution_note = ?,
         refund_amount = ?, resolved_at = datetime('now'), updated_at = datetime('now')
         WHERE id = ? AND status NOT IN ('resolved', 'closed')",
    )
    .bind(&req.resolution)
    .bind(&req.note)
    .bind(refund_amount)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    if let Some(amount) = refund_amount {
        // Shared refund path, after the guarded flip above (the
        // flip is the once-only guard): refund_total, stock/`sold`
        // for the refunded fraction only (a partial refund no
        // longer restores the whole line) and the cumulative
        // pro-rata coins move together — identical to buyer
        // counter-offer accept and admin resolve. The helper
        // re-checks the cap/cancelled rules in-tx; an error drops
        // `tx`, rolling the flip back with it.
        super::orders::apply_order_refund_in_tx(&mut tx, &current.order_id, amount).await?;
    } else if req.resolution == "replace" {
        // B4-10: a replace returns the item to inventory in full —
        // minus whatever fraction a prior dispute refund already
        // restored, which `restore_order_stock` derives from
        // refund_total, so refund-then-replace cannot double-count
        // the refunded slice.
        //
        // FIX-WAVE-2 P1: a replace records no cash refund
        // (refund_total does not move, finances stay honest),
        // but the replacement order's goods value now counts
        // against every later refund cap
        // (orders::replacement_value_goods), and restock is
        // capped by restocked+pending units — so a later
        // dispute refund cannot double-recover.
        super::orders::restore_order_stock(&mut tx, &current.order_id).await?;
    }
    // "reject" restores nothing and returns no coins.
    tx.commit().await?;
    let _ = notify(
        &state.pool,
        &current.user_id,
        "dispute",
        &format!(
            "Your dispute on order {} was resolved ({})",
            order_number, req.resolution
        ),
        req.note.as_deref().unwrap_or(""),
        Some(&current.order_id),
        Some("/commerce.html?view=orders&tab=disputes"),
        Some("dispute_resolved"),
        &json!({"order_number": order_number, "resolution": req.resolution}),
    )
    .await;
    Ok(Json(ApiResponse::new(
        fetch_dispute(&state.pool, &id).await?,
    )))
}

/// POST /seller/disputes/:id/escalate — the seller sends an open
/// dispute to mediation, mirroring the buyer escalate in
/// `routes::disputes` (open/waiting_seller → escalated 200; already
/// escalated / resolved / closed → 409). Escalation moves no money;
/// it routes the dispute to mediation.
async fn escalate_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<DisputeRow>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = dispute_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("dispute not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    let current = fetch_dispute(&state.pool, &id).await?;
    if current.status != "open" && current.status != "waiting_seller" {
        return Err(ApiError::Conflict(format!(
            "cannot escalate a dispute in status '{}'",
            current.status
        )));
    }
    // Guarded single-statement transition, mirroring the buyer
    // escalate in disputes.rs: an escalate racing a resolve/close
    // must not resurrect the dispute into mediation.
    let flipped = sqlx::query(
        "UPDATE disputes SET status = 'escalated', escalated_at = datetime('now'), \
         updated_at = datetime('now') \
         WHERE id = ? AND status IN ('open', 'waiting_seller')",
    )
    .bind(&id)
    .execute(&state.pool)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict(
            "cannot escalate a dispute that is no longer open".into(),
        ));
    }
    // Loop 3, E4 P2: title/params show the human order number, never
    // the raw order UUID (see the seller-reply site above).
    let order_number = current.order_number.as_deref().unwrap_or(&current.order_id);
    let _ = notify(
        &state.pool,
        &current.user_id,
        "dispute",
        &format!(
            "Seller escalated the dispute on order {} to mediation",
            order_number
        ),
        "",
        Some(&current.order_id),
        Some("/commerce.html?view=orders&tab=disputes"),
        Some("dispute_seller_escalated"),
        &json!({"order_number": order_number}),
    )
    .await;
    Ok(Json(ApiResponse::new(
        fetch_dispute(&state.pool, &id).await?,
    )))
}

#[derive(Debug, Deserialize)]
struct CounterOfferRequest {
    amount: i64,
}

#[derive(Debug, Serialize)]
struct DisputeMessageView {
    id: String,
    dispute_id: String,
    author_role: String,
    body: String,
    created_at: String,
}

/// GET /seller/disputes/:id/messages — the message thread for a
/// dispute (slice B2). Seller (own store) or admin only; the buyer
/// reads the same thread at `GET /disputes/:id/messages`.
async fn dispute_messages(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<DisputeMessageView>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = dispute_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("dispute not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM dispute_messages WHERE dispute_id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    let rows = sqlx::query(
        "SELECT id, dispute_id, author_role, body, created_at \
         FROM dispute_messages WHERE dispute_id = ? \
         ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?",
    )
    .bind(&id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for r in &rows {
        items.push(DisputeMessageView {
            id: r.try_get("id")?,
            dispute_id: r.try_get("dispute_id")?,
            author_role: r.try_get("author_role")?,
            body: r.try_get("body")?,
            created_at: r.try_get("created_at")?,
        });
    }
    Ok(Json(Paginated::new(items, total as u64, &pagination)))
}

/// Council Loop 18 (BE-C, E8 §13): counter-offers per user per
/// minute, mirroring dispute-reply. Re-proposing the identical
/// pending amount skips the buyer notification (see handler).
const COUNTER_OFFERS_PER_MIN: u32 = 20;

/// POST /seller/disputes/:id/counter-offer — the seller proposes a
/// refund amount (slice B2, PK-E C-22). Only on an open dispute
/// (`open`/`waiting_seller`/`escalated`) for the seller's own store,
/// amount > 0 and no more than the order's unrefunded GOODS total
/// (FIX2-B1 / N1 — shipping excluded, same cap as resolve). Sets
/// `counter_offer_*` with status `pending`; proposing again replaces
/// the previous pending offer. The buyer accepts or rejects it at
/// `POST /disputes/:id/counter-offer/accept|reject`. No money moves
/// here — the refund happens only if the buyer accepts.
async fn counter_offer_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<CounterOfferRequest>,
) -> Result<Json<ApiResponse<DisputeRow>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = dispute_store_id(&state.pool, &id).await?;
    let Some(store) = store else {
        return Err(ApiError::NotFound("dispute not found".into()));
    };
    check_store_ownership(&auth, &own, &store)?;
    let current = fetch_dispute(&state.pool, &id).await?;
    if current.status == "resolved" || current.status == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    // Seller attack-test 2026-12-29: an escalated (mediation)
    // dispute is admin's to decide — the seller could previously
    // reject/counter it himself with no admin involved.
    if current.status == "escalated" && !is_admin(&auth) {
        return Err(ApiError::Conflict(
            "dispute is escalated to Nook mediation".into(),
        ));
    }
    if req.amount <= 0 {
        return Err(ApiError::BadRequest(
            "counter-offer amount must be greater than 0".into(),
        ));
    }
    let order = fetch_order_detail(&state.pool, &current.order_id).await?;
    if order.row.status == "cancelled" {
        return Err(ApiError::Conflict(
            "cannot make a counter-offer for a cancelled order".into(),
        ));
    }
    let unrefunded = goods_unrefunded(&state.pool, &current.order_id).await?;
    if req.amount > unrefunded {
        return Err(ApiError::BadRequest(format!(
            "counter-offer amount must be no more than the unrefunded goods total (৳{unrefunded}, excluding shipping)"
        )));
    }
    // Council Loop 18 (BE-C, E8 §13): re-proposing was unlimited
    // and notified the buyer on every call — notification spam.
    // 20/min per user (mirroring dispute-reply), checked after
    // validation/ownership and before the UPDATE+notify — a 429
    // changes no offer and sends no notification.
    check_rate_window(
        "seller-counter-offer",
        &auth.user_id,
        COUNTER_OFFERS_PER_MIN,
        std::time::Duration::from_secs(60),
    )?;
    // Re-proposing the identical amount while it is still the
    // pending seller offer is a no-op for the buyer: update the
    // row as before, but do not notify again. A rejected/accepted
    // (non-pending) offer re-proposed at the same amount DOES
    // notify — it is a genuinely new pending offer.
    let amount_unchanged = current.counter_offer_amount == Some(req.amount)
        && current.counter_offer_status.as_deref() == Some("pending")
        && current.counter_offer_by.as_deref() == Some("seller");
    sqlx::query(
        "UPDATE disputes SET counter_offer_amount = ?, counter_offer_by = 'seller', \
         counter_offer_status = 'pending', updated_at = datetime('now') WHERE id = ?",
    )
    .bind(req.amount)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    if !amount_unchanged {
        let _ = notify(
            &state.pool,
            &current.user_id,
            "dispute",
            &format!(
                "Seller proposed a ৳{} refund on your dispute for order {}",
                req.amount, order.row.order_number
            ),
            "",
            Some(&current.order_id),
            Some("/commerce.html?view=orders&tab=disputes"),
            Some("dispute_counter_offer"),
            &json!({"order_number": order.row.order_number, "amount": req.amount}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(
        fetch_dispute(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Finances
// ---------------------------------------------------------------------------

struct FinanceTotals {
    gross_revenue: i64,
    fee_5_percent: i64,
    net_revenue: i64,
    pending_payout: i64,
    available_balance: i64,
    pending_withdrawals: i64,
    /// Sum of `refund_total` over completed orders (L3-B-3).
    refunded_total: i64,
    /// Sum of pending + completed withdrawals (L3-B-3).
    withdrawn_total: i64,
    /// Admin-recorded payout-ledger settlements (migration 039).
    /// Subtracted from available balance (P1 double-pay): money an
    /// admin already settled outside Nook must not be withdrawable
    /// again through a seller withdrawal.
    ledger_paid: i64,
    per_order: Vec<FinanceOrderRow>,
}

/// Refund-reversed remaining goods for an `orders` row aliased
/// `o`: the commission/net basis (shipping excluded).
const REMAINING_GOODS_SQL: &str =
    "MAX(MAX(o.subtotal - o.discount_total - o.coins_discount, 0) - o.refund_total, 0)";

/// Canonical (computed, current-rate) per-order commission fee
/// SQL for an `orders` row aliased `o` (P1 three-nets
/// unification, 2026-12-16): rule precedence seller rule >
/// category rule (per item) > global `bp` (migration 045),
/// charged on the refund-reversed remaining goods total, with
/// the category share scaled by line_total/subtotal. Orders
/// without items fall back to seller/global.
/// FIX-WAVE-2 P1: cumulative rounding like affiliate
/// commissions — exact per-item fractions summed in REAL and
/// rounded ONCE (old integer division truncated every item,
/// many-small-item orders paid ~0 fee); REAL maths also
/// cannot integer-overflow on large line totals.
fn commission_canonical_sql(bp: i64) -> String {
    let bp = bp.clamp(0, 5000);
    let remaining = REMAINING_GOODS_SQL;
    format!(
        "COALESCE((SELECT MAX(CAST(ROUND(CAST({remaining} AS REAL) \
            * SUM(CAST(oi.line_total AS REAL) * MIN(MAX(COALESCE(\
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'seller' AND r.scope_id = o.store_id \
                AND r.status = 'active'), \
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'category' AND r.scope_id = COALESCE(oi.category_snapshot, p.category) \
                AND r.status = 'active'), {bp}), 0), 5000)) \
            / (10000.0 * MAX(o.subtotal, 1))) AS INTEGER), 0) \
         FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id \
         WHERE oi.order_id = o.id), \
         MAX(CAST(ROUND(CAST({remaining} AS REAL) * MIN(MAX(COALESCE(\
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'seller' AND r.scope_id = o.store_id \
                AND r.status = 'active'), {bp}), 0), 5000) / 10000.0) AS INTEGER), 0))"
    )
}

/// Per-order commission fee SQL used by every finance read
/// (final-gap P1 #4, migration 051). Byte-for-byte the admin
/// `commission_expr` formula, so seller finances, admin
/// settlements and both payout guards compute ONE net:
/// `SUM(MAX(remaining - fee, 0))` over credit-eligible orders
/// (completed + delivered history + non-self buyer).
///
/// An order that completed after 051 carries a frozen snapshot
/// (`seller_commission_bp` / `seller_commission_fee_taka`,
/// stamped once at the completed transition by
/// [`stamp_commission_snapshot`]): the fee is the snapshot fee,
/// capped at `remaining * snapshot_bp / 10000` so a refund after
/// completion still reverses the fee proportionally at the
/// FROZEN rate (with no later refund the cap never binds and the
/// fee is exactly the snapshot fee — the stamped bp is the
/// blended rate rounded up). A later rule/global rate edit
/// therefore cannot reprice a completed order. Orders without a
/// snapshot (not yet completed, or legacy completed before 051 —
/// deliberately not backfilled, see the migration) use the
/// computed canonical fee at current rates.
fn commission_fee_sql(bp: i64) -> String {
    format!(
        "CASE WHEN o.seller_commission_fee_taka IS NOT NULL \
                   AND o.seller_commission_bp IS NOT NULL \
              THEN MIN(MAX(o.seller_commission_fee_taka, 0), \
                       CAST(ROUND(CAST({REMAINING_GOODS_SQL} AS REAL) \
                       * MIN(MAX(o.seller_commission_bp, 0), 5000) / 10000.0) AS INTEGER)) \
              WHEN o.seller_commission_fee_taka IS NOT NULL \
              THEN MAX(o.seller_commission_fee_taka, 0) \
              ELSE {} END",
        commission_canonical_sql(bp)
    )
}

/// Effective blended commission rate (bp) for an `orders` row
/// aliased `o` at current rules: per-item precedence seller rule
/// > category rule > global `bp`, weighted by line_total over
/// > subtotal, rounded UP so `remaining * bp / 10000` never
/// > undercuts the canonical fee (the finance cap above then
/// > leaves the snapshot fee exact until a refund shrinks
/// > `remaining`). Orders without items: seller rule > global.
fn commission_blended_bp_sql(bp: i64) -> String {
    let bp = bp.clamp(0, 5000);
    format!(
        "COALESCE((SELECT CAST((SUM(CAST(oi.line_total AS REAL) * MIN(MAX(COALESCE(\
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'seller' AND r.scope_id = o.store_id \
                AND r.status = 'active'), \
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'category' AND r.scope_id = COALESCE(oi.category_snapshot, p.category) \
                AND r.status = 'active'), {bp}), 0), 5000)) \
            + MAX(o.subtotal, 1) - 1) / MAX(o.subtotal, 1) AS INTEGER) \
         FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id \
         WHERE oi.order_id = o.id), \
         MIN(MAX(COALESCE(\
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'seller' AND r.scope_id = o.store_id \
                AND r.status = 'active'), {bp}), 0), 5000))"
    )
}

/// Stamp the per-order commission snapshot (migration 051) in
/// the caller's transaction, at the transition to `completed`.
/// THE shared stamp for all three completion paths — buyer
/// confirm-receipt (orders.rs), seller status patch (here) and
/// admin status patch (admin.rs) — so the frozen bp/fee are
/// computed with the one canonical rule logic, at that moment,
/// from the global rate read inside the same transaction.
/// Only while the snapshot is NULL: an already-stamped order is
/// never overwritten (a second call is a no-op), and the guarded
/// UPDATE keeps that true under concurrency.
pub(crate) async fn stamp_commission_snapshot(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
) -> Result<()> {
    let bp: i64 = sqlx::query_scalar(
        "SELECT value FROM platform_settings WHERE key = 'seller_commission_percent'",
    )
    .fetch_optional(&mut **tx)
    .await
    .ok()
    .flatten()
    .and_then(|v: String| v.parse::<f64>().ok())
    .filter(|v| v.is_finite())
    .map(|v| (v.clamp(0.0, 50.0) * 100.0).round() as i64)
    .unwrap_or(500);
    let row = sqlx::query(&format!(
        "SELECT {} AS fee, {} AS bp FROM orders o \
         WHERE o.id = ? AND o.seller_commission_fee_taka IS NULL",
        commission_canonical_sql(bp),
        commission_blended_bp_sql(bp)
    ))
    .bind(order_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else {
        return Ok(());
    };
    let fee: i64 = row.try_get::<i64, _>("fee").unwrap_or(0).max(0);
    let eff_bp: i64 = row.try_get::<i64, _>("bp").unwrap_or(bp).clamp(0, 5000);
    sqlx::query(
        "UPDATE orders SET seller_commission_bp = ?, \
         seller_commission_fee_taka = ? \
         WHERE id = ? AND seller_commission_fee_taka IS NULL",
    )
    .bind(eff_bp)
    .bind(fee)
    .bind(order_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Combine fetched finance rows into totals. Completed rows carry
/// (id, number, goods, refund, fee, status, dispute_open) with the
/// fee already computed by `commission_fee_sql`; pending rows are
/// (goods, refund, fee). Per-order net floors at 0 (a fully
/// refunded order nets 0 and does not eat other orders' nets —
/// the same per-order floor admin settlements use, so the two
/// nets agree exactly). Available = net - withdrawals
/// (pending+completed) - ledger settlements - dispute hold,
/// floored at 0 (FIX2-B1).
fn combine_finances(
    completed: Vec<(String, String, i64, i64, i64, String, bool)>,
    pending: Vec<(i64, i64, i64)>,
    withdrawn: i64,
    pending_withdrawals: i64,
    ledger_paid: i64,
) -> FinanceTotals {
    let net_of =
        |goods: i64, refund: i64, fee: i64| -> i64 { ((goods - refund).max(0) - fee).max(0) };
    let mut gross = 0i64;
    let mut fee_total = 0i64;
    let mut refunded = 0i64;
    let mut net_revenue = 0i64;
    // P1-8 payout hold: net value of completed orders with an open
    // dispute is not withdrawable until the dispute resolves.
    let mut dispute_hold = 0i64;
    let mut per_order = Vec::new();
    for (order_id, order_number, goods, refund, fee, status, dispute_open) in completed {
        let net = net_of(goods, refund, fee);
        if dispute_open {
            dispute_hold += net;
        }
        gross += goods;
        fee_total += fee;
        refunded += refund;
        net_revenue += net;
        per_order.push(FinanceOrderRow {
            order_id,
            order_number,
            total: goods,
            fee,
            refunded: refund,
            net,
            status,
        });
    }
    let mut pending_payout = 0i64;
    for (goods, refund, fee) in pending {
        pending_payout += net_of(goods, refund, fee);
    }
    FinanceTotals {
        gross_revenue: gross,
        fee_5_percent: fee_total,
        net_revenue,
        pending_payout,
        available_balance: (net_revenue - withdrawn - ledger_paid - dispute_hold).max(0),
        pending_withdrawals,
        refunded_total: refunded,
        withdrawn_total: withdrawn,
        ledger_paid,
        per_order,
    }
}

/// Credit-eligible completed orders (wash guard): completed, with
/// a recorded delivery, bought by someone other than the store
/// owner. Shared verbatim by both compute variants so they agree.
fn completed_finances_sql(bp: i64, protection_days: i64) -> String {
    // Seller attack-test 2026-12-29: balance was withdrawable the
    // minute an (alt-buyer) order completed, then refundable via
    // dispute for 15 days — withdraw-then-refund double-pay with
    // no clawback. Hold net until the buyer-protection window
    // after delivery ends (same window disputes can open in).
    let protection_days = protection_days.clamp(1, 365);
    format!(
        "SELECT o.id, o.order_number, \
                MAX(o.subtotal - o.discount_total - o.coins_discount, 0) AS goods, \
                o.refund_total, {} AS fee, o.status, \
                (EXISTS(SELECT 1 FROM disputes d WHERE d.order_id = o.id \
                       AND d.status IN ('open', 'waiting_seller', 'escalated')) \
                 OR EXISTS(SELECT 1 FROM order_status_history h \
                      WHERE h.order_id = o.id AND h.status = 'delivered' \
                        AND h.created_at > datetime('now', '-{protection_days} days'))) \
                    AS dispute_open \
         FROM orders o JOIN stores s ON s.id = o.store_id \
         WHERE o.store_id = ? AND o.status = 'completed' \
           AND o.user_id IS NOT s.owner_user_id \
           AND EXISTS(SELECT 1 FROM order_status_history h \
                      WHERE h.order_id = o.id AND h.status = 'delivered') \
         ORDER BY o.placed_at",
        commission_fee_sql(bp)
    )
}

fn pending_finances_sql(bp: i64) -> String {
    format!(
        "SELECT MAX(o.subtotal - o.discount_total - o.coins_discount, 0) AS goods, \
                o.refund_total, {} AS fee \
         FROM orders o JOIN stores s ON s.id = o.store_id \
         WHERE o.store_id = ? AND o.user_id IS NOT s.owner_user_id \
           AND o.status IN ('placed', 'confirmed', 'shipped', 'delivered')",
        commission_fee_sql(bp)
    )
}

type CompletedFinanceRow = (String, String, i64, i64, i64, String, bool);

fn completed_rows(rows: &[sqlx::sqlite::SqliteRow]) -> Result<Vec<CompletedFinanceRow>> {
    let mut out = Vec::new();
    for o in rows {
        out.push((
            o.try_get::<String, _>("id")?,
            o.try_get::<String, _>("order_number")?,
            o.try_get::<i64, _>("goods")?.max(0),
            o.try_get::<i64, _>("refund_total").unwrap_or(0),
            o.try_get::<i64, _>("fee").unwrap_or(0).max(0),
            o.try_get::<String, _>("status")?,
            o.try_get::<i64, _>("dispute_open").unwrap_or(0) != 0,
        ));
    }
    Ok(out)
}

fn pending_rows(rows: &[sqlx::sqlite::SqliteRow]) -> Result<Vec<(i64, i64, i64)>> {
    let mut out = Vec::new();
    for o in rows {
        out.push((
            o.try_get::<i64, _>("goods")?.max(0),
            o.try_get::<i64, _>("refund_total").unwrap_or(0),
            o.try_get::<i64, _>("fee").unwrap_or(0).max(0),
        ));
    }
    Ok(out)
}

async fn compute_finances(pool: &SqlitePool, store_id: &str) -> Result<FinanceTotals> {
    let bp = crate::settings::commission_bp(pool).await;
    let protection_days = crate::settings::buyer_protection_days(pool).await;
    let completed = sqlx::query(&completed_finances_sql(bp, protection_days))
        .bind(store_id)
        .fetch_all(pool)
        .await?;
    let pending = sqlx::query(&pending_finances_sql(bp))
        .bind(store_id)
        .fetch_all(pool)
        .await?;
    let withdrawn: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals \
         WHERE store_id = ? AND status IN ('pending', 'completed')",
    )
    .bind(store_id)
    .fetch_one(pool)
    .await?;
    let pending_withdrawals: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals \
         WHERE store_id = ? AND status = 'pending'",
    )
    .bind(store_id)
    .fetch_one(pool)
    .await?;
    // P1 double-pay: admin ledger settlements reduce available.
    let ledger_paid: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_payout_ledger WHERE store_id = ?",
    )
    .bind(store_id)
    .fetch_one(pool)
    .await?;
    Ok(combine_finances(
        completed_rows(&completed)?,
        pending_rows(&pending)?,
        withdrawn,
        pending_withdrawals,
        ledger_paid,
    ))
}

/// Same as `compute_finances`, but reading inside the caller's
/// transaction (B4-04: the withdrawal check re-reads the balance
/// in-tx). Identical SQL/formula — the two variants must agree.
async fn compute_finances_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    store_id: &str,
) -> Result<FinanceTotals> {
    let bp: i64 = sqlx::query_scalar(
        "SELECT value FROM platform_settings WHERE key = 'seller_commission_percent'",
    )
    .fetch_optional(&mut **tx)
    .await
    .ok()
    .flatten()
    .and_then(|v: String| v.parse::<f64>().ok())
    .filter(|v| v.is_finite())
    .map(|v| (v.clamp(0.0, 50.0) * 100.0).round() as i64)
    .unwrap_or(500);
    let protection_days: i64 = sqlx::query_scalar(
        "SELECT value FROM platform_settings WHERE key = 'buyer_protection_days'",
    )
    .fetch_optional(&mut **tx)
    .await
    .ok()
    .flatten()
    .and_then(|v: String| v.parse::<i64>().ok())
    .unwrap_or(15);
    let completed = sqlx::query(&completed_finances_sql(bp, protection_days))
        .bind(store_id)
        .fetch_all(&mut **tx)
        .await?;
    let pending = sqlx::query(&pending_finances_sql(bp))
        .bind(store_id)
        .fetch_all(&mut **tx)
        .await?;
    let withdrawn: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals \
         WHERE store_id = ? AND status IN ('pending', 'completed')",
    )
    .bind(store_id)
    .fetch_one(&mut **tx)
    .await?;
    let pending_withdrawals: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals \
         WHERE store_id = ? AND status = 'pending'",
    )
    .bind(store_id)
    .fetch_one(&mut **tx)
    .await?;
    let ledger_paid: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_payout_ledger WHERE store_id = ?",
    )
    .bind(store_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(combine_finances(
        completed_rows(&completed)?,
        pending_rows(&pending)?,
        withdrawn,
        pending_withdrawals,
        ledger_paid,
    ))
}

async fn get_finances(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<FinancesView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let fin = compute_finances(&state.pool, &store_id).await?;
    Ok(Json(ApiResponse::new(FinancesView {
        gross_revenue: fin.gross_revenue,
        fee_5_percent: fin.fee_5_percent,
        net_revenue: fin.net_revenue,
        pending_payout: fin.pending_payout,
        available_balance: fin.available_balance,
        pending_withdrawals: fin.pending_withdrawals,
        refunded_total: fin.refunded_total,
        withdrawn_total: fin.withdrawn_total,
        per_order: fin.per_order,
    })))
}

/// Council Loop 17 (BE-C, E8 §12): pending-withdrawal cap. The
/// balance bound was already sound (re-read in-tx), but nothing
/// stopped ৳1 × N splitting into N pending rows + N
/// notifications. Max 5 pending per store is a judgement call:
/// a seller legitimately splitting a payout across methods/days
/// stays well under it, and cancelling or settling one frees a
/// slot immediately. Deliberately NO minimum withdrawal amount —
/// that is Mahin's business decision, not an abuse fix.
const MAX_PENDING_WITHDRAWALS: i64 = 5;

async fn withdraw(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<WithdrawRequest>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_seller(&auth)?;
    if req.amount <= 0 {
        return Err(ApiError::BadRequest("amount must be > 0".into()));
    }
    // B4-13: a method supplied on the request must pass the same
    // whitelist as registration / store update.
    if let Some(method) = &req.method {
        if !valid_payout_method(method) {
            return Err(ApiError::BadRequest(
                "payout method must be bKash, Nagad or Bank transfer".into(),
            ));
        }
    }
    let store_id = require_own_store(&state.pool, &auth).await?;
    // Suspended sellers cannot withdraw.
    require_seller_not_suspended(&auth, &state.pool, &store_id).await?;
    // Security scan 2026-12-16 P1-6: withdrawal requires KYC
    // approved and a payout destination on file. (The live AZ
    // seller is KYC-approved, so this does not break him; the
    // admin KYC override that approved him is untouched.)
    if !kyc_approved(&state.pool, &store_id).await? {
        return Err(ApiError::Forbidden(
            "seller verification (KYC) is required before withdrawing".into(),
        ));
    }
    // P1-15: earning/withdrawal also needs a verified email
    // (grandfathered existing sellers pass).
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    let store = fetch_store(&state.pool, &store_id).await?;
    let destination_method = store.payout_method.clone().unwrap_or_default();
    validate_payout(&destination_method, store.payout_account.as_deref()).map_err(|_| {
        ApiError::BadRequest(
            "set a payout method and account on your store before withdrawing".into(),
        )
    })?;
    // P1-6: no method override at request time — the request pays
    // the destination on file (snapshotted below) or nothing.
    // Changing destination goes through PATCH /seller/store with
    // step-up, which also cancels pending withdrawals.
    if let Some(method) = &req.method {
        if method != &destination_method {
            return Err(ApiError::BadRequest(format!(
                "withdrawals pay your store payout method ({destination_method}); \
                 change it in store settings first"
            )));
        }
    }
    // B4-04: the balance check and the insert happen inside ONE
    // transaction, and the balance is re-read inside that transaction.
    // The no-op write first forces SQLite to take the write (RESERVED)
    // lock before the balance is read, so a second concurrent withdrawal
    // blocks on the lock instead of passing the same stale balance check
    // (a deferred transaction alone would not serialize the check).
    let mut tx = state.pool.begin().await?;
    sqlx::query("UPDATE seller_withdrawals SET status = status WHERE store_id = ?")
        .bind(&store_id)
        .execute(&mut *tx)
        .await?;
    // Loop 17 (BE-C): pending-count cap, counted inside the same
    // transaction after the write lock above, so parallel splits
    // serialize and cannot race past it. Returning here drops
    // `tx` (rollback): no row, no notification. Cancelled /
    // completed / failed rows do not count.
    let pending_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM seller_withdrawals
         WHERE store_id = ? AND status = 'pending'",
    )
    .bind(&store_id)
    .fetch_one(&mut *tx)
    .await?;
    if pending_count >= MAX_PENDING_WITHDRAWALS {
        return Err(ApiError::Conflict(format!(
            "too many pending withdrawals (max {MAX_PENDING_WITHDRAWALS}); \
             wait for one to settle or cancel one first"
        )));
    }
    let fin = compute_finances_in_tx(&mut tx, &store_id).await?;
    if req.amount > fin.available_balance {
        return Err(ApiError::BadRequest(format!(
            "amount exceeds available balance ৳{}",
            fin.available_balance
        )));
    }
    let method = destination_method.clone();
    // DEMO ONLY: no real money moves. The row is a "withdrawal requested"
    // record (status pending); a real payout integration would settle it.
    let reference = format!(
        "PY-{}-{}",
        Utc::now().format("%Y"),
        Uuid::new_v4().to_string()[..8].to_uppercase()
    );
    let id = Uuid::new_v4().to_string();
    // Migration 050 adds seller_withdrawals.payout_account: stamp
    // the destination snapshot there when the column exists
    // (pragma-checked so a pre-050 DB still works); the audit-log
    // snapshot below is written either way as the fallback record.
    let has_snapshot_col: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pragma_table_info('seller_withdrawals') \
         WHERE name = 'payout_account'",
    )
    .fetch_one(&mut *tx)
    .await
    .unwrap_or(0);
    if has_snapshot_col > 0 {
        sqlx::query(
            "INSERT INTO seller_withdrawals \
             (id, store_id, user_id, amount, method, status, reference, payout_account) \
             VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)",
        )
        .bind(&id)
        .bind(&store_id)
        .bind(&auth.user_id)
        .bind(req.amount)
        .bind(&method)
        .bind(&reference)
        .bind(&store.payout_account)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO seller_withdrawals (id, store_id, user_id, amount, method, status, reference) \
             VALUES (?, ?, ?, ?, ?, 'pending', ?)",
        )
        .bind(&id)
        .bind(&store_id)
        .bind(&auth.user_id)
        .bind(req.amount)
        .bind(&method)
        .bind(&reference)
        .execute(&mut *tx)
        .await?;
    }
    // P1-6 destination snapshot: `seller_withdrawals` has no
    // payout_account column (migration needed — see report), so
    // the full destination at request time is snapshotted into
    // the admin-only audit log in the same transaction, keyed by
    // withdrawal id. Admin payout must pay THIS snapshot, never
    // the store's then-current destination.
    record_admin_audit(
        &mut tx,
        &auth.user_id,
        "seller_withdrawal_request",
        "seller_withdrawal",
        &id,
        None,
        Some(
            &json!({
                "method": method,
                "account": store.payout_account,
                "amount": req.amount,
                "reference": reference,
            })
            .to_string(),
        ),
        None,
        Some("payout destination snapshot at withdrawal request"),
    )
    .await?;
    tx.commit().await?;
    let _ = notify(
        &state.pool,
        &auth.user_id,
        "payout",
        &format!("Payout requested: ৳{} via {method}", req.amount),
        "Demo only — no real money moves. Arrives in 1–2 working days (demo).",
        None,
        None,
        Some("payout_requested"),
        &json!({"amount": req.amount, "method": method}),
    )
    .await;
    Ok(Json(ApiResponse::new(json!({
        "withdrawal": WithdrawalView {
            id,
            reference,
            store_id,
            amount: req.amount,
            method,
            status: "pending".to_string(),
            created_at: Utc::now().to_rfc3339(),
        },
        "available_balance": fin.available_balance - req.amount,
        "ledger_paid": fin.ledger_paid,
        "demo": true,
        "note": "Demo only — no real money moves.",
    }))))
}

/// DELETE /seller/finances/withdrawals/:id — cancel a PENDING
/// withdrawal (FIX2-B1, L2-D N11). The `:id` matches the withdrawal
/// UUID **or** its `PY-` reference (L3-B-2): a seller only ever sees
/// the reference, so reference-only cancel is the reachable path.
/// Pending only: an unknown id/reference, or a withdrawal belonging
/// to another store, is a 404 (no existence leak); a non-pending
/// withdrawal is a 409. Cancelling frees the amount back into the
/// available balance — the finance sums only count
/// `pending`/`completed` withdrawals, so the row is kept for the audit
/// trail with status `cancelled` (migration 015 added the value to the
/// `seller_withdrawals` CHECK constraint; L3-B-8). Demo only, like the
/// withdrawal itself — no real money moves.
async fn cancel_withdrawal(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<WithdrawalView>>> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let row = sqlx::query(
        "SELECT id, reference, store_id, amount, method, status, created_at \
         FROM seller_withdrawals WHERE id = ? OR reference = ?",
    )
    .bind(&id)
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("withdrawal not found".into()));
    };
    let store_id: String = row.try_get("store_id")?;
    if !is_admin(&auth) && own.as_deref() != Some(store_id.as_str()) {
        return Err(ApiError::NotFound("withdrawal not found".into()));
    }
    let status: String = row.try_get("status")?;
    if status != "pending" {
        return Err(ApiError::Conflict(format!(
            "only a pending withdrawal can be cancelled (status is '{status}')"
        )));
    }
    let row_id: String = row.try_get("id")?;
    // Atomic guard: only a still-pending row flips, so a concurrent
    // cancel/settle cannot both win.
    let updated = sqlx::query(
        "UPDATE seller_withdrawals SET status = 'cancelled' WHERE id = ? AND status = 'pending'",
    )
    .bind(&row_id)
    .execute(&state.pool)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(ApiError::Conflict(
            "only a pending withdrawal can be cancelled".into(),
        ));
    }
    Ok(Json(ApiResponse::new(WithdrawalView {
        id: row_id,
        reference: row.try_get("reference")?,
        store_id,
        amount: row.try_get("amount")?,
        method: row.try_get("method")?,
        status: "cancelled".to_string(),
        created_at: row.try_get("created_at")?,
    })))
}

/// GET /seller/finances/withdrawals — the seller's own withdrawals,
/// newest first (L3-B-2). Paginated (`?page=&per_page=`, defaults 1/20,
/// per_page capped at 100). Each item is a `WithdrawalView`:
/// `{id, reference, store_id, amount, method, status, created_at}` —
/// `status` is one of `pending` / `completed` / `failed` /
/// `cancelled`. The seller UI renders this as the withdrawals table
/// with a Cancel button (DELETE by `id` or `reference`) on pending rows.
async fn list_withdrawals(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<WithdrawalView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM seller_withdrawals WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    let rows = sqlx::query(
        "SELECT id, reference, store_id, amount, method, status, created_at \
         FROM seller_withdrawals WHERE store_id = ? \
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
    )
    .bind(&store_id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for row in &rows {
        items.push(WithdrawalView {
            id: row.try_get("id")?,
            reference: row.try_get("reference")?,
            store_id: row.try_get("store_id")?,
            amount: row.try_get("amount")?,
            method: row.try_get("method")?,
            status: row.try_get("status")?,
            created_at: row.try_get("created_at")?,
        });
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

/// `GET /seller/analytics?days=` (L3-B-9). `days` is the window in
/// Asia/Dhaka days, default 14, capped at 90 (1–90; anything else is
/// a 400). Any other query parameter is a 400 — the old handler
/// silently ignored `?days=`, so unknown params are rejected loudly
/// instead of being dropped.
#[derive(Debug, Deserialize)]
struct AnalyticsQuery {
    #[serde(default)]
    days: Option<String>,
}

async fn get_analytics(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<AnalyticsQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<AnalyticsView>>> {
    require_seller(&auth)?;
    for (key, _) in &raw_query {
        // Loop 52 (E7 P3-2): tracking params ignored uniformly.
        if crate::models::is_tracking_query_param(key) {
            continue;
        }
        if key != "days" {
            return Err(ApiError::BadRequest(format!(
                "unknown query parameter '{key}' (only 'days' is supported)"
            )));
        }
    }
    let days: u32 = match &query.days {
        None => 14,
        Some(raw) => raw
            .parse::<u32>()
            .map_err(|_| ApiError::BadRequest("days must be a number between 1 and 90".into()))?,
    };
    if !(1..=90).contains(&days) {
        return Err(ApiError::BadRequest("days must be between 1 and 90".into()));
    }
    let store_id = require_own_store(&state.pool, &auth).await?;
    // B4-11: bucket by the DHAKA calendar day (`placed_at` is UTC, so
    // shift +6h). The zero-fill loop keys off today's Dhaka date too.
    // Sales here are GROSS PLACED ORDERS (all non-cancelled orders,
    // goods + shipping, before fees/refunds) — labelled explicitly in
    // the response, since finances reports net revenue on completed
    // orders only and the two figures intentionally differ.
    let day_rows = sqlx::query(
        "SELECT date(placed_at, '+6 hours') AS d, COALESCE(SUM(total), 0) AS sales, COUNT(*) AS n
         FROM orders WHERE store_id = ? AND status <> 'cancelled'
         AND date(placed_at, '+6 hours') >= date('now', '+6 hours', ?)
         GROUP BY d ORDER BY d",
    )
    .bind(&store_id)
    .bind(format!("-{} days", days - 1))
    .fetch_all(&state.pool)
    .await?;
    let mut by_day: std::collections::HashMap<String, (i64, i64)> =
        std::collections::HashMap::new();
    for r in &day_rows {
        let d: String = r.try_get("d")?;
        let sales: i64 = r.try_get("sales")?;
        let n: i64 = r.try_get("n")?;
        by_day.insert(d, (sales, n));
    }
    let today = (Utc::now() + chrono::Duration::hours(6)).date_naive();
    let mut sales_by_day = Vec::new();
    for i in (0..days).rev() {
        let date = today - chrono::Duration::days(i64::from(i));
        let key = date.format("%Y-%m-%d").to_string();
        let (sales, orders) = by_day.get(&key).copied().unwrap_or((0, 0));
        sales_by_day.push(SalesDay {
            date: key,
            sales,
            orders,
        });
    }
    // L3-B-9: top-products revenue is on the SAME post-discount goods
    // basis as sales_by_day — each order's discount + coins are
    // allocated pro-rata across its items (line_total × goods-after-
    // discount / subtotal, rounded per line). Shipping is excluded
    // (it cannot be attributed to a product); sales_by_day includes
    // it, and the two definitions say so. Same `days` window.
    let top_rows = sqlx::query(
        "SELECT oi.product_id, oi.name, COALESCE(SUM(oi.qty), 0) AS qty,
                COALESCE(SUM(CAST(ROUND(CAST(oi.line_total AS REAL)
                    * (o.subtotal - o.discount_total - o.coins_discount)
                    / NULLIF(o.subtotal, 0)) AS INTEGER)), 0) AS revenue
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE o.store_id = ? AND o.status <> 'cancelled'
         AND date(o.placed_at, '+6 hours') >= date('now', '+6 hours', ?)
         GROUP BY oi.product_id, oi.name ORDER BY qty DESC LIMIT 10",
    )
    .bind(&store_id)
    .bind(format!("-{} days", days - 1))
    .fetch_all(&state.pool)
    .await?;
    let mut top_products = Vec::new();
    for r in &top_rows {
        top_products.push(TopProduct {
            product_id: r.try_get("product_id")?,
            name: r.try_get("name")?,
            qty: r.try_get("qty")?,
            revenue: r.try_get("revenue")?,
        });
    }
    let status_rows = sqlx::query(
        "SELECT status, COUNT(*) AS n FROM orders WHERE store_id = ? GROUP BY status ORDER BY status",
    )
    .bind(&store_id)
    .fetch_all(&state.pool)
    .await?;
    let mut orders_by_status = Vec::new();
    for r in &status_rows {
        orders_by_status.push(StatusCount {
            status: r.try_get("status")?,
            count: r.try_get("n")?,
        });
    }
    Ok(Json(ApiResponse::new(AnalyticsView {
        sales_definition: "gross placed orders (all non-cancelled orders, goods + shipping, before fees and refunds; bucketed by Asia/Dhaka day)"
            .to_string(),
        top_products_definition: "post-discount goods revenue over the same ?days window (each order's discount + coins allocated pro-rata across its items; shipping excluded)"
            .to_string(),
        sales_by_day,
        top_products,
        orders_by_status,
    })))
}

// ---------------------------------------------------------------------------
// Coupons (seller)
// ---------------------------------------------------------------------------

/// Coupon row + redemption count (L3-B-6) — the shared SELECT behind
/// `coupon_view_from_row`; append `WHERE pc.<key> = ?`.
const COUPON_VIEW_SQL: &str = "SELECT pc.*, COALESCE(rc.used, 0) AS used \
    FROM product_coupons pc LEFT JOIN \
    (SELECT coupon_id, COUNT(*) AS used FROM coupons_redemptions GROUP BY coupon_id) rc \
    ON rc.coupon_id = pc.id";

fn coupon_view_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<CouponView> {
    let active: i64 = row.try_get("active")?;
    let is_select: i64 = row.try_get("is_select")?;
    // `used` is only selected by list_coupons (redemption COUNT join);
    // every other caller selects `*` and reads 0 here. `deleted` is
    // only ever true in a DELETE response, set by delete_coupon after
    // the row is read.
    let used: i64 = row.try_get("used").unwrap_or(0);
    let deleted: bool = row.try_get("deleted").unwrap_or(0) != 0;
    Ok(CouponView {
        id: row.try_get("id")?,
        product_id: row.try_get("product_id")?,
        store_id: row.try_get("store_id")?,
        code: row.try_get("code")?,
        kind: row.try_get("kind")?,
        percent: row.try_get("percent")?,
        off: row.try_get("off")?,
        min_spend: row.try_get("min_spend")?,
        scope: row.try_get("scope")?,
        max_discount: row.try_get("max_discount")?,
        expires_at: row.try_get("expires_at")?,
        active: active != 0,
        is_select: is_select != 0,
        used,
        deleted,
    })
}

async fn list_coupons(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Vec<CouponView>>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    // L3-B-6: redemption counts ride along so the UI can show a Used
    // column (COUNT(*) over coupons_redemptions, 0 when never used).
    let rows = sqlx::query(&format!(
        "{COUPON_VIEW_SQL} WHERE pc.store_id = ? \
         OR pc.product_id IN (SELECT id FROM products WHERE store_id = ?) \
         ORDER BY pc.code"
    ))
    .bind(&store_id)
    .bind(&store_id)
    .fetch_all(&state.pool)
    .await?;
    let mut out = Vec::new();
    for r in &rows {
        out.push(coupon_view_from_row(r)?);
    }
    Ok(Json(ApiResponse::new(out)))
}

/// Council Loop 17 (BE-C, E8 §12): per-store coupon-creation
/// rate. Creation was unlimited and codes are globally unique
/// (3-char minimum), so one seller could squat short codes other
/// sellers/buyers might want or guess. 20/day/store is a
/// judgement call: far above any real promo cadence (a sale
/// event needs a handful of codes), while squatting is bounded
/// to 20 codes/day. Code-uniqueness behaviour is unchanged —
/// the rate check sits after validation/uniqueness/scope, just
/// before the insert, so a duplicate still 409s exactly as
/// before and never burns the window.
const COUPON_CREATES_PER_DAY: u32 = 20;

async fn create_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateCouponRequest>,
) -> Result<Json<ApiResponse<CouponView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    require_seller_not_suspended(&auth, &state.pool, &store_id).await?;
    let input = CouponInput {
        code: req.code.clone(),
        kind: req.kind.clone(),
        percent: req.percent,
        off: req.off,
        min_spend: req.min_spend,
        max_discount: req.max_discount,
        expires_at: req.expires_at.clone(),
        is_select: req.is_select,
    };
    validate_coupon_input(&input, req.product_id.as_deref())?;
    reject_aff_code(&req.code)?;
    // Minted active (insert_coupon_row hardcodes active=1): blocked
    // while the platform coupon switch is OFF.
    require_coupons_enabled(&state.pool).await?;
    let code = req.code.trim().to_uppercase();
    // B4-12: pre-check code uniqueness for a clear 409 (the DB UNIQUE
    // is the backstop; its generic message says nothing about the code).
    let code_taken: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM product_coupons WHERE UPPER(code) = UPPER(?)")
            .bind(&code)
            .fetch_one(&state.pool)
            .await?;
    if code_taken > 0 {
        return Err(ApiError::Conflict("coupon code already exists".into()));
    }
    let (scope, product_id) = match req.scope.as_str() {
        "store" => ("store", None),
        "product" => {
            let pid = req.product_id.clone().ok_or_else(|| {
                ApiError::BadRequest("product_id is required for scope 'product'".into())
            })?;
            let store = product_store_id(&state.pool, &pid).await?;
            match store {
                None => return Err(ApiError::NotFound("product not found".into())),
                Some(s) => {
                    let own = own_store_id(&state.pool, &auth).await?;
                    check_store_ownership(&auth, &own, &Some(s))?;
                }
            }
            ("product", Some(pid))
        }
        _ => {
            return Err(ApiError::BadRequest(
                "scope must be 'product' or 'store' (sellers cannot create sitewide coupons)"
                    .into(),
            ));
        }
    };
    // Loop 17 (BE-C): creation rate (see COUPON_CREATES_PER_DAY);
    // a 429 here inserts nothing and squats no code.
    check_rate_window(
        "seller-coupon-create",
        &store_id,
        COUPON_CREATES_PER_DAY,
        std::time::Duration::from_secs(24 * 3600),
    )?;
    insert_coupon_row(
        &state.pool,
        &code,
        &req.kind,
        req.percent.unwrap_or(0),
        req.off.unwrap_or(0),
        req.min_spend.unwrap_or(0),
        scope,
        req.max_discount,
        req.expires_at.as_deref(),
        product_id.as_deref(),
        Some(&store_id),
        req.is_select.unwrap_or(false),
    )
    .await?;
    let row = sqlx::query(&format!("{COUPON_VIEW_SQL} WHERE pc.code = ?"))
        .bind(&code)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(coupon_view_from_row(&row)?)))
}

/// Find a coupon the seller owns (store-scoped, or product-scoped via
/// an owned product). Admins bypass. 404 when unknown, 403 when another
/// store's.
async fn own_coupon(pool: &SqlitePool, user: &AuthUser, coupon_id: &str) -> Result<CouponView> {
    let row = sqlx::query(&format!("{COUPON_VIEW_SQL} WHERE pc.id = ?"))
        .bind(coupon_id)
        .fetch_optional(pool)
        .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound("coupon not found".into()));
    };
    let view = coupon_view_from_row(&row)?;
    if is_admin(user) {
        return Ok(view);
    }
    let own = own_store_id(pool, user).await?;
    let owned = match (&view.store_id, &view.product_id) {
        (Some(s), _) => own.as_deref() == Some(s.as_str()),
        (None, Some(pid)) => {
            matches!(product_store_id(pool, pid).await?, Some(s) if own.as_deref() == Some(s.as_str()))
        }
        (None, None) => false,
    };
    if !owned {
        // Backend phase, F-03: same 404 masking as
        // `check_store_ownership` — a 403 would confirm the coupon
        // exists under another store.
        return Err(ApiError::NotFound("coupon not found".into()));
    }
    Ok(view)
}

/// PATCH /seller/coupons/:id (B4-05) — percent/off/min_spend/
/// max_discount/expires_at/active, ownership-scoped. `kind` is
/// immutable: supplying a different kind is a 400.
async fn update_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<UpdateCouponRequest>,
) -> Result<Json<ApiResponse<CouponView>>> {
    require_seller(&auth)?;
    let current = own_coupon(&state.pool, &auth, &id).await?;
    if !is_admin(&auth) {
        let sid = require_own_store(&state.pool, &auth).await?;
        require_seller_not_suspended(&auth, &state.pool, &sid).await?;
    }
    // Loop 19 (E8 §15): own-row PATCH churn cap, after ownership.
    check_write_churn(&auth.user_id)?;
    // P1 AFF- reservation: a synced affiliate coupon's discount
    // terms are immutable via seller endpoints (percent/cap/code
    // edits past the 5%/৳200 cap were the bypass). Only an
    // active-toggle-only patch is allowed; terms change only via
    // the affiliate-coupon setting + re-sync.
    if is_aff_code(&current.code) {
        let terms_changed = req.percent.is_some_and(|v| v != current.percent)
            || req.off.is_some_and(|v| v != current.off)
            || req.min_spend.is_some_and(|v| v != current.min_spend)
            || req
                .max_discount
                .is_some_and(|v| Some(v).filter(|m| *m != 0) != current.max_discount)
            || req.expires_at.is_some()
            || req.is_select.is_some_and(|v| v != current.is_select)
            || req.kind.as_deref().is_some_and(|k| k != current.kind);
        if terms_changed {
            return Err(ApiError::Forbidden(
                "affiliate (AFF-) coupons are system-managed and cannot be edited; \
                 change the affiliate coupon setting instead"
                    .into(),
            ));
        }
    }
    if let Some(kind) = &req.kind {
        if kind != &current.kind {
            return Err(ApiError::BadRequest(
                "coupon kind is immutable (create a new coupon instead)".into(),
            ));
        }
    }
    // Seller P2 (expired coupon uneditable): when the patch does
    // not touch `expires_at`, the stored expiry is not re-validated
    // — validate_coupon_input requires a FUTURE expiry, so an
    // already-expired coupon could not even be deactivated or
    // repriced without inventing a new expiry. A supplied expiry
    // is still validated (parsable + future) exactly as before.
    let merged = CouponInput {
        code: current.code.clone(),
        kind: current.kind.clone(),
        percent: Some(req.percent.unwrap_or(current.percent)),
        off: Some(req.off.unwrap_or(current.off)),
        min_spend: Some(req.min_spend.unwrap_or(current.min_spend)),
        max_discount: req.max_discount.or(current.max_discount),
        expires_at: req.expires_at.clone(),
        is_select: req.is_select.or(Some(current.is_select)),
    };
    validate_coupon_input(&merged, current.product_id.as_deref())?;
    // Reactivating a deactivated coupon mints an active one: same
    // OFF gate as creation. Deactivating/editing stays allowed.
    if req.active == Some(true) && !current.active {
        require_coupons_enabled(&state.pool).await?;
    }
    let merged_expires_at =
        normalize_coupon_expires(req.expires_at.as_deref().or(current.expires_at.as_deref()));
    sqlx::query(
        "UPDATE product_coupons SET percent = ?, off = ?, min_spend = ?,
         max_discount = ?, expires_at = ?, active = ?, is_select = ? WHERE id = ?",
    )
    .bind(merged.percent.unwrap_or(0))
    .bind(merged.off.unwrap_or(0))
    .bind(merged.min_spend.unwrap_or(0))
    // L11 P0: max_discount 0 means "no cap" — normalize to NULL so
    // PATCHing a cap to 0 removes the cap instead of capping to ৳0.
    .bind(merged.max_discount.filter(|m| *m != 0))
    .bind(merged_expires_at.as_deref())
    .bind(req.active.unwrap_or(current.active) as i64)
    .bind(merged.is_select.unwrap_or(false) as i64)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    let row = sqlx::query(&format!("{COUPON_VIEW_SQL} WHERE pc.id = ?"))
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(coupon_view_from_row(&row)?)))
}

/// DELETE /seller/coupons/:id (B4-05, L3-B-5) — ownership-scoped.
/// Rule: a coupon with NO history is HARD-DELETED — the row is
/// gone, so the same code can be created again (no more 409). A
/// coupon WITH history is only deactivated (active = 0, soft
/// delete): the row is kept and the code stays reserved, so
/// re-creating the same code still 409s. The response is the coupon
/// view with `active: false`; `deleted: true` marks the hard-delete
/// case (the UI can then say "code freed" vs "code stays reserved").
///
/// Seller P2 (logical scan 2026-12-14): the history count used to
/// run OUTSIDE any transaction and only counted
/// `coupons_redemptions`, so a checkout redeeming the coupon
/// between the count and the DELETE had its redemption row erased
/// by the ON DELETE CASCADE — and `order_coupons` /
/// `user_coupons` history cascaded away even without a race
/// (e.g. after a cancel released the redemption). Like the admin
/// delete path, the count now runs inside BEGIN IMMEDIATE (a
/// concurrent checkout blocks on the write lock, then sees the
/// coupon gone/inactive) and counts every history table.
async fn delete_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<CouponView>>> {
    require_seller(&auth)?;
    let mut view = own_coupon(&state.pool, &auth, &id).await?;
    if is_aff_code(&view.code) {
        return Err(ApiError::Forbidden(
            "affiliate (AFF-) coupons are system-managed and cannot be deleted".into(),
        ));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let history: i64 = sqlx::query_scalar(
        "SELECT (SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = ?) \
              + (SELECT COUNT(*) FROM order_coupons WHERE coupon_id = ?) \
              + (SELECT COUNT(*) FROM user_coupons WHERE coupon_id = ?)",
    )
    .bind(&id)
    .bind(&id)
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    if history == 0 {
        sqlx::query("DELETE FROM product_coupons WHERE id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        tx.commit().await?;
        view.active = false;
        view.deleted = true;
        return Ok(Json(ApiResponse::new(view)));
    }
    sqlx::query("UPDATE product_coupons SET active = 0 WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    view.active = false;
    view.deleted = false;
    Ok(Json(ApiResponse::new(view)))
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite only — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    /// Loop 54: raw-query form of the draft read (see get_draft).
    fn draft_raw_query(email: Option<String>, token: Option<String>) -> Vec<(String, String)> {
        let mut out = Vec::new();
        if let Some(email) = email {
            out.push(("email".to_string(), email));
        }
        if let Some(token) = token {
            out.push(("token".to_string(), token));
        }
        out
    }

    use super::*;
    use crate::auth::hash_password;
    use crate::db::connect_and_migrate;

    /// RAII guard for a test's temp DB dir: removed when the test ends.
    /// Council Loop 2 (FX2-BE): every test leaked its ~684 KB temp DB
    /// (56 seller tests ≈ 38 MB per full run, ~180 MB suite-wide), and
    /// a full TMPDIR made random tests fail with SQLITE_FULL
    /// ("database or disk is full") at `connect_and_migrate` — that is
    /// why `update_store_bangla_rename_keeps_slug` was flaky under
    /// full-suite parallelism and green alone. Unlinking open SQLite
    /// files is safe on Linux, so drop order vs. the pool is harmless.
    struct TestDir(std::path::PathBuf);

    impl Drop for TestDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    async fn test_pool() -> (SqlitePool, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-seller-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES ('women', 'Women', NULL)")
            .execute(&pool)
            .await
            .unwrap();
        // Coupon minting is gated on the platform switch (OFF by
        // migration 055); seller coupon tests run with it ON.
        sqlx::query(
            "INSERT INTO platform_settings (key, value) VALUES ('coupons_enabled', '1') \
             ON CONFLICT(key) DO UPDATE SET value = '1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        // 058 defaults ON in production: QC pending_review on
        // publish + required category attributes. The pre-058
        // seller-flow tests publish straight to active without
        // attribute values, so the fixture opts out exactly like
        // coupons above; dedicated 058 tests flip these back on /
        // seed their own required attribute.
        sqlx::query(
            "INSERT INTO platform_settings (key, value) VALUES ('qc_auto_approve', '1') \
             ON CONFLICT(key) DO UPDATE SET value = '1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE category_attributes SET required = 0")
            .execute(&pool)
            .await
            .unwrap();
        (pool, TestDir(dir))
    }

    fn test_state(pool: SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    fn auth(id: &str, email: &str, role: &str) -> AuthUser {
        AuthUser {
            user_id: id.to_string(),
            email: email.to_string(),
            role: role.to_string(),
        }
    }

    /// Insert a seller user + owned store directly; returns (user_id, store_id).
    async fn make_seller(pool: &SqlitePool, email: &str, slug: &str) -> (String, String) {
        let user_id = Uuid::new_v4().to_string();
        let hash = hash_password("password123").unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
        )
        .bind(&user_id)
        .bind(email)
        .bind(&hash)
        .bind("Test Seller")
        .execute(pool)
        .await
        .unwrap();
        // Established-account fixture: verified email (mirrors
        // admin.rs seed_user). Without an explicit row the account
        // is unverified once past the grandfather cutoff
        // (2026-12-17), which now blocks KYC approval, coupon
        // minting and withdrawals (P1-15). Tests for the unverified
        // gates register fresh or flip this row explicitly.
        sqlx::query(
            "INSERT INTO user_email_verification \
             (user_id, email, verified_at, method) \
             VALUES (?, ?, datetime('now'), 'test')",
        )
        .bind(&user_id)
        .bind(email)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES (?, ?, ?, ?, 'marketplace', 'active')",
        )
        .bind(slug)
        .bind(&user_id)
        .bind(format!("{slug} store"))
        .bind(slug)
        .execute(pool)
        .await
        .unwrap();
        (user_id, slug.to_string())
    }

    fn register_req(email: &str, store_name: &str) -> RegisterRequest {
        RegisterRequest {
            account: RegisterAccount {
                name: "New Seller".into(),
                email: email.into(),
                password: "Str0ng-Passw0rd!".into(),
                phone: Some("01712345678".into()),
            },
            store_type: "marketplace".into(),
            agreement_accepted: true,
            store: RegisterStore {
                name: store_name.into(),
                slug: None,
                description: None,
                phone: None,
                address: None,
            },
            payout: RegisterPayout {
                method: "bKash".into(),
                account: Some("01712345678".into()),
            },
            country: None,
            seller_type: None,
            company_name: None,
            company_address: None,
            tax_number: None,
            rep_name: None,
            rep_id: None,
            brand_auth: None,
            brand_type: None,
            categories: None,
        }
    }

    #[tokio::test]
    async fn register_rejects_missing_agreement() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool);
        let mut req = register_req("agree@nook.test", "Agree Store");
        req.agreement_accepted = false;
        let err = register(State(state), None, axum::http::HeaderMap::new(), Json(req))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn register_duplicate_email_and_slug_conflict() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("dup@nook.test", "Dup Store")),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.store.slug, "dup-store");
        assert!(!ok.data.token.is_empty());
        // Same e-mail, different store name → 409.
        let err = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("dup@nook.test", "Other Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        // Different e-mail, same store name/slug → 409.
        let err = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("other@nook.test", "Dup Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn seller_b_cannot_read_seller_a_product() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (a_id, _) = make_seller(&pool, "a@nook.test", "store-a").await;
        let (b_id, _) = make_seller(&pool, "b@nook.test", "store-b").await;
        let (status, created) = create_product(
            State(state.clone()),
            auth(&a_id, "a@nook.test", "seller"),
            Json(CreateProductRequest {
                category: "women".into(),
                sub: None,
                name: "Kurta".into(),
                description: None,
                price: 1500,
                original: None,
                discount: None,
                stock: Some(10),
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                attributes: None,
                variants: None,
                images: None,
                coupon: None,
                status: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        let pid = created.data.id.clone();
        // Owner can read it.
        let got = get_product(
            State(state.clone()),
            auth(&a_id, "a@nook.test", "seller"),
            Path(pid.clone()),
        )
        .await
        .unwrap();
        assert_eq!(got.data.row.name, "Kurta");
        // Seller B gets 404 (backend phase, F-03): cross-store reads
        // must not confirm the record exists under another store.
        let err = get_product(
            State(state.clone()),
            auth(&b_id, "b@nook.test", "seller"),
            Path(pid.clone()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Unknown id is 404, not 403.
        let err = get_product(
            State(state.clone()),
            auth(&b_id, "b@nook.test", "seller"),
            Path("no-such-id".into()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
    }

    #[tokio::test]
    async fn finances_apply_5_percent_fee() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "fin@nook.test", "fin-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        // One completed order of ৳1,000 → fee ৳50, net ৳950.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-9001', 'completed', 1000, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let fin = get_finances(
            State(state.clone()),
            auth(&seller_id, "fin@nook.test", "seller"),
        )
        .await
        .unwrap();
        assert_eq!(fin.data.gross_revenue, 1000);
        assert_eq!(fin.data.fee_5_percent, 50);
        assert_eq!(fin.data.net_revenue, 950);
        assert_eq!(fin.data.available_balance, 950);
        assert_eq!(fin.data.per_order.len(), 1);
        assert_eq!(fin.data.per_order[0].net, 950);
        // Withdraw more than available → 400; exact amount → pending record.
        let err = withdraw(
            State(state.clone()),
            auth(&seller_id, "fin@nook.test", "seller"),
            Json(WithdrawRequest {
                amount: 951,
                method: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let w = withdraw(
            State(state.clone()),
            auth(&seller_id, "fin@nook.test", "seller"),
            Json(WithdrawRequest {
                amount: 950,
                method: Some("bKash".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(w.data["available_balance"], 0);
        assert_eq!(w.data["withdrawal"]["status"], "pending");
    }

    #[tokio::test]
    async fn order_status_transition_validation() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "ord@nook.test", "ord-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer2@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        let order_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-9002', 'placed', 500, 500)",
        )
        .bind(&order_id)
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let seller = auth(&seller_id, "ord@nook.test", "seller");
        // placed → delivered is illegal.
        let err = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "delivered".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // placed → confirmed is legal and writes history.
        let ok = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "confirmed".into(),
                note: Some("packing".into()),
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.row.status, "confirmed");
        assert_eq!(ok.data.history.len(), 1);
        assert_eq!(ok.data.history[0].status, "confirmed");
    }

    #[tokio::test]
    async fn finances_fully_refunded_order_nets_zero() {
        // B4-03: a fully-refunded order nets 0 (fee reverses), never −50.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "refund@nook.test", "refund-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer-refund@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        // Goods ৳1,000 + ৳120 shipping, fully refunded (refund_total 1,000).
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal,
             discount_total, shipping_fee, coins_discount, total, refund_total)
             VALUES (?, ?, ?, 'NK-9003', 'completed', 1000, 0, 120, 0, 1120, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let fin = get_finances(
            State(state.clone()),
            auth(&seller_id, "refund@nook.test", "seller"),
        )
        .await
        .unwrap();
        assert_eq!(fin.data.gross_revenue, 1000); // goods only, shipping excluded
        assert_eq!(fin.data.fee_5_percent, 0); // fee reversed on the refund
        assert_eq!(fin.data.net_revenue, 0);
        assert_eq!(fin.data.available_balance, 0);
        assert_eq!(fin.data.per_order[0].net, 0);
    }

    #[tokio::test]
    async fn finances_floored_after_refund_following_full_withdrawal() {
        // FIX2-B1 (L2-D N1, live Demo Store repro): completed order
        // goods ৳650 → fee ৳33 (5% = 32.5, cumulative rounding
        // FIX-WAVE-2) → net ৳617; withdraw the full ৳617; then a
        // ৳100 refund lands. Net drops to ৳522 but the available balance
        // must stay ≥ 0 (it used to read −95). A legacy over-refund
        // (refund_total = full order total incl. shipping) must floor
        // the net at 0, not go negative.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "floor@nook.test", "floor-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer-floor@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        let order_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal,
             discount_total, shipping_fee, coins_discount, total, refund_total)
             VALUES (?, ?, ?, 'NK-9004', 'completed', 650, 0, 60, 0, 710, 0)",
        )
        .bind(&order_id)
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let seller = auth(&seller_id, "floor@nook.test", "seller");
        let w = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 617,
                method: Some("bKash".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(w.data["available_balance"], 0);
        sqlx::query("UPDATE orders SET refund_total = 100 WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let fin = get_finances(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(fin.data.net_revenue, 522);
        assert_eq!(fin.data.available_balance, 0);
        // Legacy over-refund (full total incl. shipping): net floors.
        sqlx::query("UPDATE orders SET refund_total = 710 WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let fin = get_finances(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(fin.data.net_revenue, 0);
        assert_eq!(fin.data.available_balance, 0);
        assert_eq!(fin.data.per_order[0].net, 0);
    }

    #[test]
    fn combine_finances_floors_net_and_available() {
        // Pure-function form of the N1 floor: a refund larger than the
        // goods total (shipping included, legacy data) plus a prior
        // withdrawal must not produce negative totals.
        let fin = combine_finances(
            vec![(
                "o1".to_string(),
                "NK-1".to_string(),
                650,
                710,
                0,
                "completed".to_string(),
                false,
            )],
            vec![],
            618,
            618,
            0,
        );
        assert_eq!(fin.gross_revenue, 650);
        assert_eq!(fin.net_revenue, 0);
        assert_eq!(fin.available_balance, 0);
        assert_eq!(fin.per_order[0].net, 0);
        // L3-B-3: the refund and withdrawal that produced the floor
        // are visible as totals (650 goods − 710 refund, 618 withdrawn).
        assert_eq!(fin.refunded_total, 710);
        assert_eq!(fin.withdrawn_total, 618);
    }

    #[tokio::test]
    async fn resolve_dispute_refund_capped_at_goods_total() {
        // FIX2-B1 (L2-D N1): the test order's goods are ৳500, total
        // ৳560 (৳60 shipping). A ৳560 refund is a 400; ৳500 is the max
        // and lands; with no amount the default is the full goods
        // remainder, not the order total.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "cap@nook.test", "cap-store").await;
        let buyer_id = make_buyer(&pool, "cap-buyer@nook.test").await;
        let seller = auth(&seller_id, "cap@nook.test", "seller");
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let err = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: Some(560),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let resolved = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: Some(500),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resolved.data.refund_amount, Some(500));
        // Default (no amount) on a fresh order: full goods remainder.
        let order2 = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let d2 = make_dispute(&pool, &order2, &buyer_id, &store_id).await;
        let resolved = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d2.clone()),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(resolved.data.refund_amount, Some(500));
    }

    #[tokio::test]
    async fn parallel_resolve_dispute_refunds_once() {
        // Loop 13 (BE-3): the resolved-check used to run only BEFORE
        // the transaction and the UPDATE inside it was unguarded, so
        // parallel resolves of the same dispute all passed the check
        // and each refunded, restored stock and returned coins. Now
        // exactly one wins; the rest get 409 and money/stock/coins
        // move exactly once.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "race@nook.test", "race-store").await;
        let buyer_id = make_buyer(&pool, "race-buyer@nook.test").await;
        let seller = auth(&seller_id, "race@nook.test", "seller");
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        // Order spent 50 coins; goods stay ৳500 (coins_discount 0).
        // sold_counted = 1: the 2 units in `sold` below were counted.
        sqlx::query("UPDATE orders SET coins_used = 50, sold_counted = 1 WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        // Product: 8 left of 10 after this order took 2.
        let product_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, sold) \
             VALUES (?, ?, 'women', 'Race Scarf', 250, 250, 8, 2)",
        )
        .bind(&product_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES (?, ?, ?, 'Race Scarf', 250, 2, 500)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(&product_id)
        .execute(&pool)
        .await
        .unwrap();
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;

        let mut handles = Vec::new();
        for _ in 0..8 {
            let state = state.clone();
            let seller = seller.clone();
            let dispute_id = dispute_id.clone();
            handles.push(tokio::spawn(async move {
                resolve_dispute(
                    State(state),
                    seller,
                    Path(dispute_id),
                    Json(DisputeResolveRequest {
                        resolution: "refund".into(),
                        note: None,
                        refund_amount: None,
                    }),
                )
                .await
            }));
        }
        let mut wins = 0;
        let mut conflicts = 0;
        let mut other_errors = Vec::new();
        for h in handles {
            match h.await.expect("resolve task panicked") {
                Ok(resolved) => {
                    wins += 1;
                    assert_eq!(resolved.data.refund_amount, Some(500));
                }
                Err(ApiError::Conflict(_)) => conflicts += 1,
                Err(e) => other_errors.push(format!("{e:?}")),
            }
        }
        assert_eq!(wins, 1, "exactly one parallel resolve may win");
        assert_eq!(conflicts, 7, "losers must be 409, other: {other_errors:?}");
        assert!(other_errors.is_empty());
        let refund_total: i64 = sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(refund_total, 500, "refund must land exactly once");
        // Pending-restock semantics (migration 055): the delivered
        // refund parks both units pending (stock stays 8) and
        // decrements counted `sold` to 0 — exactly once, however
        // many resolves raced.
        let (stock, sold): (i64, i64) =
            sqlx::query_as("SELECT stock, sold FROM products WHERE id = ?")
                .bind(&product_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!((stock, sold), (8, 0), "units parked pending exactly once");
        let pending: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(pending_restock_qty), 0) FROM order_items \
             WHERE order_id = ?",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pending, 2);
        // Goods received: both units enter stock once; a second
        // receipt restocks nothing.
        let mut tx = pool.begin().await.unwrap();
        let restocked = crate::routes::orders::receive_returned_goods(&mut tx, &order_id)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 2);
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = ?")
            .bind(&product_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 10, "stock must be restored exactly once");
        let mut tx = pool.begin().await.unwrap();
        let restocked = crate::routes::orders::receive_returned_goods(&mut tx, &order_id)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 0, "second receipt restocks nothing");
        let refunded_coins: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger \
             WHERE order_id = ? AND reason = 'refund'",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(refunded_coins, 50, "coins must be returned exactly once");
    }

    #[tokio::test]
    async fn partial_refund_then_replace_restores_each_unit_once() {
        // Shared-helper wiring: a 50% seller refund restores 1 of 2
        // units and half the coins (not the whole line, as the old
        // seller-local full restore did); a later `replace` on a
        // second dispute restores only the unrefunded remainder and
        // records no refund money. Replying to the resolved dispute
        // is a 409 and writes no message row.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "pr@nook.test", "pr-store").await;
        let buyer_id = make_buyer(&pool, "pr-buyer@nook.test").await;
        let seller = auth(&seller_id, "pr@nook.test", "seller");
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        // sold_counted = 1: the 2 units in `sold` below were counted.
        sqlx::query("UPDATE orders SET coins_used = 50, sold_counted = 1 WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let product_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, sold) \
             VALUES (?, ?, 'women', 'Partial Scarf', 250, 250, 8, 2)",
        )
        .bind(&product_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES (?, ?, ?, 'Partial Scarf', 250, 2, 500)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(&product_id)
        .execute(&pool)
        .await
        .unwrap();
        let stock_sold = |pool: SqlitePool, pid: String| async move {
            sqlx::query_as::<_, (i64, i64)>("SELECT stock, sold FROM products WHERE id = ?")
                .bind(&pid)
                .fetch_one(&pool)
                .await
                .unwrap()
        };

        let d1 = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let _ = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d1),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: Some(250),
            }),
        )
        .await
        .unwrap();
        // Pending-restock (migration 055): stock stays 8, the
        // refunded unit parks pending, counted `sold` drops to 1.
        assert_eq!(stock_sold(pool.clone(), product_id.clone()).await, (8, 1));
        let pending: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(pending_restock_qty), 0) FROM order_items \
             WHERE order_id = ?",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pending, 1);

        let d2 = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let _ = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d2.clone()),
            Json(DisputeResolveRequest {
                resolution: "replace".into(),
                note: None,
                refund_amount: None,
            }),
        )
        .await
        .unwrap();
        // Replace-creates-order semantics: a real replacement
        // order for the 1 unrefunded unit is created (total 0,
        // linked), its unit is taken from stock (8 -> 7), the
        // returned remainder parks pending alongside the refunded
        // unit (pending 2), and counted `sold` reaches 0. Each
        // original unit is accounted exactly once.
        assert_eq!(
            stock_sold(pool.clone(), product_id.clone()).await,
            (7, 0),
            "replace ships only the remainder from stock"
        );
        let pending: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(pending_restock_qty), 0) FROM order_items \
             WHERE order_id = ?",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pending, 2, "both returned units pending receipt");
        let replacement: (i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), COALESCE(SUM(total), 0) FROM orders \
             WHERE replacement_of_order_id = ?",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(replacement, (1, 0), "one zero-total replacement order");
        let replacement_qty: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(oi.qty), 0) FROM order_items oi \
             JOIN orders o ON o.id = oi.order_id \
             WHERE o.replacement_of_order_id = ?",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(replacement_qty, 1, "replacement is the remainder only");
        // Goods received: both pending units restock once
        // (7 + 2 = 9; the replacement unit is with the buyer).
        let mut tx = pool.begin().await.unwrap();
        let restocked = crate::routes::orders::receive_returned_goods(&mut tx, &order_id)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 2);
        assert_eq!(stock_sold(pool.clone(), product_id.clone()).await, (9, 0));
        let mut tx = pool.begin().await.unwrap();
        let restocked = crate::routes::orders::receive_returned_goods(&mut tx, &order_id)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 0, "second receipt restocks nothing");
        let refund_total: i64 = sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(refund_total, 250, "replace records no refund money");
        let refunded_coins: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger \
             WHERE order_id = ? AND reason = 'refund'",
        )
        .bind(&order_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(refunded_coins, 25, "half the coins, once");

        assert!(matches!(
            reply_dispute(
                State(state.clone()),
                seller.clone(),
                Path(d2.clone()),
                Json(DisputeReplyRequest {
                    message: "too late".into(),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        let messages: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM dispute_messages WHERE dispute_id = ?")
                .bind(&d2)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(messages, 0, "rejected reply writes no message row");
    }

    #[tokio::test]
    async fn cancel_withdrawal_pending_only() {
        // FIX2-B1 (L2-D N11) + L3-B-2/L3-B-8: a pending withdrawal
        // cancels (200, kept as status 'cancelled' so the amount frees
        // back into the available balance); cancel works by UUID or
        // by the PY- reference the seller actually sees. A second
        // cancel is a 409, an unknown id or another store's
        // withdrawal is a 404.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "cx@nook.test", "cx-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer-cx@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-9005', 'completed', 1000, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let seller = auth(&seller_id, "cx@nook.test", "seller");
        let w = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 950,
                method: Some("bKash".into()),
            }),
        )
        .await
        .unwrap();
        let wid = w.data["withdrawal"]["id"]
            .as_str()
            .expect("withdrawal id")
            .to_string();
        let wref = w.data["withdrawal"]["reference"]
            .as_str()
            .expect("withdrawal reference")
            .to_string();
        assert!(wref.starts_with("PY-"));
        // Another store's seller sees a 404, not a 403 (no leak).
        let (other_id, _) = make_seller(&pool, "cx2@nook.test", "cx2-store").await;
        assert!(matches!(
            cancel_withdrawal(
                State(state.clone()),
                auth(&other_id, "cx2@nook.test", "seller"),
                Path(wid.clone()),
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        // Unknown id → 404.
        assert!(matches!(
            cancel_withdrawal(
                State(state.clone()),
                seller.clone(),
                Path(Uuid::new_v4().to_string()),
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        // Cancel by the PY- reference (L3-B-2) → 200, status 'cancelled'.
        let cancelled = cancel_withdrawal(State(state.clone()), seller.clone(), Path(wref.clone()))
            .await
            .unwrap();
        assert_eq!(cancelled.data.status, "cancelled");
        assert_eq!(cancelled.data.reference, wref);
        assert_eq!(cancelled.data.amount, 950);
        let fin = get_finances(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(fin.data.available_balance, 950);
        assert_eq!(fin.data.pending_withdrawals, 0);
        // Second cancel (by UUID this time) → 409.
        assert!(matches!(
            cancel_withdrawal(State(state.clone()), seller.clone(), Path(wid.clone()),)
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
    }

    #[tokio::test]
    async fn list_withdrawals_is_seller_scoped_and_paginated() {
        // L3-B-2: GET /finances/withdrawals lists the seller's own
        // withdrawals newest-first with id + reference + status; a
        // second seller sees none of them.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "lw@nook.test", "lw-store").await;
        let buyer_id = make_buyer(&pool, "lw-buyer@nook.test").await;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-9006', 'completed', 1000, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let seller = auth(&seller_id, "lw@nook.test", "seller");
        for amount in [100, 200] {
            let _ = withdraw(
                State(state.clone()),
                seller.clone(),
                Json(WithdrawRequest {
                    amount,
                    method: Some("bKash".into()),
                }),
            )
            .await
            .unwrap();
        }
        let page = list_withdrawals(
            State(state.clone()),
            seller.clone(),
            Query(Pagination {
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(page.total, 2);
        assert_eq!(page.items.len(), 2);
        assert!(page.items.iter().all(|w| w.reference.starts_with("PY-")));
        assert!(page.items.iter().all(|w| w.status == "pending"));
        assert_eq!(page.items.iter().map(|w| w.amount).sum::<i64>(), 300);
        // Cancel one by reference; the list now shows it as cancelled.
        let _ = cancel_withdrawal(
            State(state.clone()),
            seller.clone(),
            Path(page.items[0].reference.clone()),
        )
        .await
        .unwrap();
        let page = list_withdrawals(
            State(state.clone()),
            seller.clone(),
            Query(Pagination {
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(page.total, 2);
        assert_eq!(
            page.items
                .iter()
                .filter(|w| w.status == "cancelled")
                .count(),
            1
        );
        // Another seller's list is empty (no leak).
        let (other_id, _) = make_seller(&pool, "lw2@nook.test", "lw2-store").await;
        let other_page = list_withdrawals(
            State(state.clone()),
            auth(&other_id, "lw2@nook.test", "seller"),
            Query(Pagination {
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(other_page.total, 0);
    }

    #[tokio::test]
    async fn analytics_days_window_and_revenue_basis() {
        // L3-B-9: ?days= windows the series (default 14, cap 90);
        // unknown params and out-of-range/non-numeric days are 400s.
        // Top-products revenue is post-discount (pro-rata): an order
        // of ৳1000 goods with a ৳200 discount reports ৳800, while
        // sales_by_day reports the ৳860 total (goods + shipping).
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "an@nook.test", "an-store").await;
        let buyer_id = make_buyer(&pool, "an-buyer@nook.test").await;
        let seller = auth(&seller_id, "an@nook.test", "seller");
        let order_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, discount_total, coins_discount, total, shipping_fee)
             VALUES (?, ?, ?, 'NK-AN1', 'placed', 1000, 200, 0, 860, 60)",
        )
        .bind(&order_id)
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total)
             VALUES (?, ?, NULL, 'Widget', 500, 2, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .execute(&pool)
        .await
        .unwrap();
        let days = |d: &str| {
            (
                Query(AnalyticsQuery {
                    days: Some(d.to_string()),
                }),
                Query(vec![("days".to_string(), d.to_string())]),
            )
        };
        let (q, raw) = days("7");
        let view = get_analytics(State(state.clone()), seller.clone(), q, raw)
            .await
            .unwrap();
        assert_eq!(view.data.sales_by_day.len(), 7);
        let today = view.data.sales_by_day.last().unwrap();
        assert_eq!(today.sales, 860);
        assert_eq!(today.orders, 1);
        assert_eq!(view.data.top_products.len(), 1);
        assert_eq!(view.data.top_products[0].qty, 2);
        assert_eq!(view.data.top_products[0].revenue, 800);
        assert!(view.data.top_products_definition.contains("post-discount"));
        // Default window is 14 days.
        let view = get_analytics(
            State(state.clone()),
            seller.clone(),
            Query(AnalyticsQuery { days: None }),
            Query(vec![]),
        )
        .await
        .unwrap();
        assert_eq!(view.data.sales_by_day.len(), 14);
        // Out-of-range / non-numeric days → 400.
        for bad in ["0", "91", "abc"] {
            let (q, raw) = days(bad);
            assert!(matches!(
                get_analytics(State(state.clone()), seller.clone(), q, raw)
                    .await
                    .unwrap_err(),
                ApiError::BadRequest(_)
            ));
        }
        // Unknown parameter → 400.
        assert!(matches!(
            get_analytics(
                State(state.clone()),
                seller.clone(),
                Query(AnalyticsQuery { days: None }),
                Query(vec![("foo".to_string(), "1".to_string())]),
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
    }

    #[tokio::test]
    async fn withdraw_rereads_balance_and_validates_method() {
        // B4-04: after withdrawing the full balance, a second withdrawal
        // is rejected (balance re-read in-tx); B4-13: bad method is 400.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "wd@nook.test", "wd-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer-wd@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-9004', 'completed', 1000, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let seller = auth(&seller_id, "wd@nook.test", "seller");
        let err = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 100,
                method: Some("CashApp".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let _ = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 950,
                method: Some("bKash".into()),
            }),
        )
        .await
        .unwrap();
        let err = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 1,
                method: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn update_product_validates_merged_product() {
        // B4-07: PATCH cannot store stock −5, a discount that disagrees
        // with price/original, or an absurd variant price_delta.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "upd@nook.test", "upd-store").await;
        let seller = auth(&seller_id, "upd@nook.test", "seller");
        let (status, created) = create_product(
            State(state.clone()),
            seller.clone(),
            Json(CreateProductRequest {
                category: "women".into(),
                sub: None,
                name: "Kurta".into(),
                description: None,
                price: 1500,
                original: None,
                discount: None,
                stock: Some(10),
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                attributes: None,
                variants: None,
                images: None,
                coupon: None,
                status: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        let pid = created.data.id.clone();
        let patch = |req: UpdateProductRequest| {
            update_product(
                State(state.clone()),
                seller.clone(),
                Path(pid.clone()),
                Json(req),
            )
        };
        let base = || UpdateProductRequest {
            category: None,
            sub: None,
            name: None,
            description: None,
            price: None,
            original: None,
            discount: None,
            stock: None,
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: None,
            status: None,
            attributes: None,
            variants: None,
            images: None,
            ..Default::default()
        };
        let mut bad = base();
        bad.stock = Some(-5);
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = base();
        bad.discount = Some(Some(90)); // price == original → implies 0%
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = base();
        bad.variants = Some(vec![VariantInput {
            name: "XL".into(),
            price_delta: Some(-999_999),
            stock: Some(5),
            ..Default::default()
        }]);
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = base();
        bad.max_per_shopper = Some(Some(0));
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // A consistent patch succeeds and recomputes the discount.
        let mut good = base();
        good.price = Some(1200);
        good.original = Some(Some(2000));
        let ok = patch(good).await.unwrap();
        assert_eq!(ok.data.row.price, 1200);
        assert_eq!(ok.data.row.discount, 40);
    }

    #[tokio::test]
    async fn seller_cancel_restores_stock_and_coins() {
        // B4-02: seller-cancel mirrors buyer-cancel in the same tx.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "sc@nook.test", "sc-store").await;
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind("buyer-sc@nook.test")
        .bind("x")
        .execute(&pool)
        .await
        .unwrap();
        let seller = auth(&seller_id, "sc@nook.test", "seller");
        let (status, created) = create_product(
            State(state.clone()),
            seller.clone(),
            Json(CreateProductRequest {
                category: "women".into(),
                sub: None,
                name: "Scarf".into(),
                description: None,
                price: 500,
                original: None,
                discount: None,
                stock: Some(10),
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                attributes: None,
                variants: None,
                images: None,
                coupon: None,
                status: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        let pid = created.data.id.clone();
        // Buyer holds 100 coins; order spent 50 and took 2 units of stock.
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, balance_after) VALUES (?, ?, 100, 'checkin', 100)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .execute(&pool)
        .await
        .unwrap();
        let order_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, coins_used, coins_discount)
             VALUES (?, ?, ?, 'NK-9005', 'placed', 1000, 950, 50, 50)",
        )
        .bind(&order_id)
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total)
             VALUES (?, ?, ?, 'Scarf', 500, 2, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(&pid)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE products SET stock = 8 WHERE id = ?")
            .bind(&pid)
            .execute(&pool)
            .await
            .unwrap();
        let cancelled = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "cancelled".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(cancelled.data.row.status, "cancelled");
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 10);
        let balance: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger WHERE user_id = ?",
        )
        .bind(&buyer_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(balance, 150);
        // Second cancel → 409 (atomic guard), no double restore.
        let err = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "cancelled".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            ApiError::BadRequest(_) | ApiError::Conflict(_)
        ));
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 10);
    }

    #[tokio::test]
    async fn coupon_patch_delete_and_duplicate_code() {
        // B4-05 + B4-12: PATCH/DELETE are ownership-scoped; a duplicate
        // code is a 409 that names the code.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "cp@nook.test", "cp-store").await;
        let seller = auth(&seller_id, "cp@nook.test", "seller");
        let created = create_coupon(
            State(state.clone()),
            seller.clone(),
            Json(CreateCouponRequest {
                code: "SAVE20".into(),
                kind: "percent".into(),
                percent: Some(20),
                off: Some(0),
                min_spend: Some(0),
                scope: "store".into(),
                product_id: None,
                max_discount: None,
                expires_at: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        let cid = created.data.id.clone();
        let err = create_coupon(
            State(state.clone()),
            seller.clone(),
            Json(CreateCouponRequest {
                code: "save20".into(),
                kind: "percent".into(),
                percent: Some(10),
                off: Some(0),
                min_spend: Some(0),
                scope: "store".into(),
                product_id: None,
                max_discount: None,
                expires_at: None,
                is_select: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("coupon code already exists"));
        let updated = update_coupon(
            State(state.clone()),
            seller.clone(),
            Path(cid.clone()),
            Json(UpdateCouponRequest {
                percent: Some(15),
                off: None,
                min_spend: None,
                max_discount: Some(300),
                expires_at: None,
                active: None,
                kind: None,
                is_select: Some(true),
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.percent, 15);
        assert_eq!(updated.data.max_discount, Some(300));
        let deleted = delete_coupon(State(state.clone()), seller.clone(), Path(cid.clone()))
            .await
            .unwrap();
        assert!(!deleted.data.active);
        // L3-B-5: never redeemed → hard-deleted, so the same code can
        // be created again (no more 409).
        assert!(deleted.data.deleted);
        let recreated = create_coupon(
            State(state.clone()),
            seller.clone(),
            Json(CreateCouponRequest {
                code: "SAVE20".into(),
                kind: "percent".into(),
                percent: Some(20),
                off: Some(0),
                min_spend: Some(0),
                scope: "store".into(),
                product_id: None,
                max_discount: None,
                expires_at: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(recreated.data.code, "SAVE20");
        // A redeemed coupon is only deactivated: the code stays
        // reserved, and the Used count shows in the list (L3-B-6).
        let keep = create_coupon(
            State(state.clone()),
            seller.clone(),
            Json(CreateCouponRequest {
                code: "KEEP10".into(),
                kind: "percent".into(),
                percent: Some(10),
                off: Some(0),
                min_spend: Some(0),
                scope: "store".into(),
                product_id: None,
                max_discount: None,
                expires_at: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        let keep_id = keep.data.id.clone();
        let buyer_id = make_buyer(&pool, "cp-buyer@nook.test").await;
        sqlx::query("INSERT INTO coupons_redemptions (id, user_id, coupon_id) VALUES (?, ?, ?)")
            .bind(Uuid::new_v4().to_string())
            .bind(&buyer_id)
            .bind(&keep_id)
            .execute(&pool)
            .await
            .unwrap();
        let list = list_coupons(State(state.clone()), seller.clone())
            .await
            .unwrap();
        let kept = list
            .data
            .iter()
            .find(|c| c.code == "KEEP10")
            .expect("KEEP10 in list");
        assert_eq!(kept.used, 1);
        let deactivated = delete_coupon(State(state.clone()), seller.clone(), Path(keep_id))
            .await
            .unwrap();
        assert!(!deactivated.data.active);
        assert!(!deactivated.data.deleted);
        assert!(matches!(
            create_coupon(
                State(state.clone()),
                seller.clone(),
                Json(CreateCouponRequest {
                    code: "KEEP10".into(),
                    kind: "percent".into(),
                    percent: Some(10),
                    off: Some(0),
                    min_spend: Some(0),
                    scope: "store".into(),
                    product_id: None,
                    max_discount: None,
                    expires_at: None,
                    is_select: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
    }

    #[tokio::test]
    async fn zero_max_discount_stored_as_null_l11() {
        // L11 P0: the seller form sends max_discount 0 for "no cap".
        // Create AND update must store NULL, never a 0-cap row.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "zc@nook.test", "zc-store").await;
        let seller = auth(&seller_id, "zc@nook.test", "seller");
        let created = create_coupon(
            State(state.clone()),
            seller.clone(),
            Json(CreateCouponRequest {
                code: "WELCOME10".into(),
                kind: "percent".into(),
                percent: Some(10),
                off: Some(0),
                min_spend: Some(1000),
                scope: "store".into(),
                product_id: None,
                max_discount: Some(0),
                expires_at: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(created.data.max_discount, None);
        let stored: Option<i64> =
            sqlx::query_scalar("SELECT max_discount FROM product_coupons WHERE code = 'WELCOME10'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(stored, None, "a 0 cap must be stored as NULL");
        // PATCH the cap to 300, then back to 0 → NULL again.
        let cid = created.data.id.clone();
        let capped = update_coupon(
            State(state.clone()),
            seller.clone(),
            Path(cid.clone()),
            Json(UpdateCouponRequest {
                percent: None,
                off: None,
                min_spend: None,
                max_discount: Some(300),
                expires_at: None,
                active: None,
                kind: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(capped.data.max_discount, Some(300));
        let uncapped = update_coupon(
            State(state.clone()),
            seller.clone(),
            Path(cid.clone()),
            Json(UpdateCouponRequest {
                percent: None,
                off: None,
                min_spend: None,
                max_discount: Some(0),
                expires_at: None,
                active: None,
                kind: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(uncapped.data.max_discount, None);
        let stored: Option<i64> =
            sqlx::query_scalar("SELECT max_discount FROM product_coupons WHERE code = 'WELCOME10'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(stored, None);
    }

    #[tokio::test]
    async fn seller_reply_notifies_buyer_disputes_tab_l11() {
        // L11 P2: a seller reply notifies the BUYER with a target on
        // the buyer's Orders → Disputes tab, never /disputes/<uuid>.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "dn@nook.test", "dn-store").await;
        let buyer_id = make_buyer(&pool, "dn-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "dn@nook.test", "seller");
        let replied = reply_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(DisputeReplyRequest {
                message: "Sorry — refunding you now.".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(replied.data.status, "waiting_seller");
        let target: Option<String> = sqlx::query_scalar(
            "SELECT target_url FROM notifications WHERE user_id = ? AND kind = 'dispute' ORDER BY rowid DESC LIMIT 1",
        )
        .bind(&buyer_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            target.as_deref(),
            Some("/commerce.html?view=orders&tab=disputes")
        );
    }

    #[tokio::test]
    async fn dispute_notifications_show_order_number_not_uuid_l3() {
        // Loop 3, E4 P2: the seller reply + seller escalate notify the
        // buyer with the human order number (NK-…), never the raw
        // order UUID — in the stored title, the stored params, and the
        // EN/BN template rendering. This is the exact reported case:
        // "Seller escalated the dispute on order 85a113dc-…".
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "dn2@nook.test", "dn2-store").await;
        let buyer_id = make_buyer(&pool, "dn2-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let order_number: String =
            sqlx::query_scalar("SELECT order_number FROM orders WHERE id = ?")
                .bind(&order_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "dn2@nook.test", "seller");
        let _ = reply_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(DisputeReplyRequest {
                message: "Sorry — refunding you now.".into(),
            }),
        )
        .await
        .unwrap();
        let _ = escalate_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
        )
        .await
        .unwrap();
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT title, params, template_key FROM notifications \
             WHERE user_id = ? AND kind = 'dispute' ORDER BY rowid",
        )
        .bind(&buyer_id)
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            rows.len(),
            2,
            "seller reply + seller escalate notify once each"
        );
        for (title, params, key) in &rows {
            assert!(
                title.contains(&order_number),
                "{key} stored title must show the order number, got: {title}"
            );
            assert!(
                !title.contains(&order_id),
                "{key} stored title must not leak the raw order UUID, got: {title}"
            );
            assert!(
                params.contains(&format!("\"order_number\":\"{order_number}\"")),
                "{key} stored params must carry the order number, got: {params}"
            );
            assert!(
                !params.contains(&order_id),
                "{key} stored params must not leak the raw order UUID, got: {params}"
            );
            let parsed: serde_json::Value = serde_json::from_str(params).unwrap();
            for lang in ["en", "bn"] {
                let (rendered, _) =
                    crate::notif_templates::render_template(key, &parsed, lang).unwrap();
                assert!(
                    rendered.contains(&order_number),
                    "{key} [{lang}] rendering must show the order number, got: {rendered}"
                );
                assert!(
                    !rendered.contains(&order_id),
                    "{key} [{lang}] rendering must not leak the raw order UUID, got: {rendered}"
                );
            }
        }
    }

    #[tokio::test]
    async fn draft_strips_password_keys_and_caps_size() {
        // B4-01/B4-16: password-like keys never persist; >64 KB is 400.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool);
        let saved = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 1,
                email: "Draft@nook.test".into(),
                token: None,
                data: json!({"name": "Draft Seller", "password": "secret123", "account_password": "x"}),
            }),
        )
        .await
        .unwrap();
        // Backend phase, F-01: first save mints the draft token.
        let token = saved.data.token.clone().expect("first save mints a token");
        assert!(!token.is_empty());
        // No token / wrong token → 404, never the draft contents.
        let err = get_draft(
            State(state.clone()),
            Query(vec![("email".to_string(), "draft@nook.test".into())]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let err = get_draft(
            State(state.clone()),
            Query(vec![
                ("email".to_string(), "draft@nook.test".into()),
                ("token".to_string(), "wrong-token".into()),
            ]),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Loop 53 (E7 P3-4): missing/blank email is the same
        // uniform 404 as fake email / wrong token (was 400).
        for email in [None, Some("".into()), Some("   ".into())] {
            let err = get_draft(State(state.clone()), Query(draft_raw_query(email, None)))
                .await
                .unwrap_err();
            assert!(matches!(err, ApiError::NotFound(_)), "{err}");
        }
        // Loop 54 (E7 P3-4): duplicated / bogus / array-form /
        // wrong-casing params are the same uniform 404, never
        // the distinct generic 400 a duplicated email used to
        // produce — even alongside the real email + token.
        for raw in [
            vec![
                ("email".to_string(), "draft@nook.test".into()),
                ("email".to_string(), "other@nook.test".into()),
                ("token".to_string(), token.clone()),
            ],
            vec![
                ("email".to_string(), "draft@nook.test".into()),
                ("token".to_string(), token.clone()),
                ("bogus".to_string(), "1".into()),
            ],
            vec![
                ("email[]".to_string(), "draft@nook.test".into()),
                ("token".to_string(), token.clone()),
            ],
            vec![
                ("Email".to_string(), "draft@nook.test".into()),
                ("token".to_string(), token.clone()),
            ],
            vec![
                ("email".to_string(), "draft@nook.test".into()),
                ("token".to_string(), token.clone()),
                ("token".to_string(), token.clone()),
            ],
        ] {
            let err = get_draft(State(state.clone()), Query(raw))
                .await
                .unwrap_err();
            assert!(matches!(err, ApiError::NotFound(_)), "{err}");
            assert_eq!(err.message(), "draft not found");
        }
        let err = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 1,
                email: "draft@nook.test".into(),
                token: Some("wrong-token".into()),
                data: json!({"name": "Attacker"}),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let got = get_draft(
            State(state.clone()),
            Query(vec![
                ("email".to_string(), "draft@nook.test".into()),
                ("token".to_string(), token.clone()),
            ]),
        )
        .await
        .unwrap();
        assert_eq!(got.data.data["name"], "Draft Seller");
        assert!(got.data.data.get("password").is_none());
        assert!(got.data.data.get("account_password").is_none());
        let big = "x".repeat(70 * 1024);
        let err = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 2,
                email: "draft@nook.test".into(),
                token: Some(token),
                data: json!({"blob": big}),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn stale_orphaned_draft_self_heals_on_save() {
        // 2026-12-08: a draft untouched 24h+ whose token the browser
        // lost must not 404 forever — the save resets it and mints a
        // fresh token. A fresh draft with a wrong token still 404s
        // (covered in draft_strips_password_keys_and_caps_size).
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let saved = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 1,
                email: "stale@nook.test".into(),
                token: None,
                data: json!({"name": "Old Answers"}),
            }),
        )
        .await
        .unwrap();
        let old_token = saved.data.token.clone().expect("mint");
        sqlx::query(
            "UPDATE seller_drafts SET updated_at = datetime('now', '-2 days') WHERE email = ?",
        )
        .bind("stale@nook.test")
        .execute(&pool)
        .await
        .unwrap();
        // Browser lost the token: save with none must self-heal.
        let healed = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 3,
                email: "stale@nook.test".into(),
                token: None,
                data: json!({"name": "New Answers"}),
            }),
        )
        .await
        .unwrap();
        let new_token = healed.data.token.clone().expect("fresh mint");
        assert_ne!(new_token, old_token);
        assert_eq!(healed.data.data["name"], "New Answers");
        assert_eq!(healed.data.step, 3);
    }

    #[tokio::test]
    async fn register_normalizes_email_and_is_neutral_on_conflict() {
        // B4-14/B1-06: `Dup@...` registers once, lowercased; the second
        // attempt (either case) gets the same neutral 409.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("Dup@nook.test", "Case Store")),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.user.email, "dup@nook.test");
        assert_eq!(ok.data.store.status, "active");
        let err = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("DUP@nook.test", "Other Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("those details"));
    }

    #[tokio::test]
    async fn draft_roundtrip_merges_steps() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool);
        let saved = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 1,
                email: "draft@nook.test".into(),
                token: None,
                data: json!({"name": "Draft Seller"}),
            }),
        )
        .await
        .unwrap();
        // Backend phase, F-01: later steps must present the minted token.
        let token = saved.data.token.clone().expect("first save mints a token");
        let _ = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 4,
                email: "draft@nook.test".into(),
                token: Some(token.clone()),
                data: json!({"storeName": "Draft Store"}),
            }),
        )
        .await
        .unwrap();
        let got = get_draft(
            State(state.clone()),
            Query(vec![
                ("email".to_string(), "draft@nook.test".into()),
                ("token".to_string(), token),
            ]),
        )
        .await
        .unwrap();
        assert_eq!(got.data.step, 4);
        assert_eq!(got.data.data["name"], "Draft Seller");
        assert_eq!(got.data.data["storeName"], "Draft Store");
    }

    // --- Loop 16 (BE-3, E8 P2): draft rate limits + body caps ---------

    #[tokio::test]
    async fn draft_first_saves_rate_limited_per_ip() {
        // E8 P2: unauthenticated draft minting for unlimited distinct
        // e-mails was unbounded storage-fill. First-saves (new e-mail)
        // now carry the register cap per IP; step saves on an existing
        // draft and first-saves from another IP are unaffected. Unique
        // IPs/e-mails: the limiter is process-global across tests.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool);
        let ip: SocketAddr = "203.0.113.77:41001".parse().unwrap();
        let mut first_token = String::new();
        for i in 0..REGISTER_PER_HOUR {
            let saved = save_draft(
                State(state.clone()),
                Some(ConnectInfo(ip)),
                Json(DraftRequest {
                    step: 1,
                    email: format!("draft-fill-{i}@nook.test"),
                    token: None,
                    data: json!({"name": "Filler"}),
                }),
            )
            .await
            .unwrap_or_else(|e| panic!("first-save {i} within cap must pass: {e}"));
            if i == 0 {
                first_token = saved.data.token.clone().unwrap();
            }
        }
        // The next distinct e-mail from the same IP is 429, and no row
        // is minted for it.
        let err = save_draft(
            State(state.clone()),
            Some(ConnectInfo(ip)),
            Json(DraftRequest {
                step: 1,
                email: "draft-fill-over@nook.test".into(),
                token: None,
                data: json!({"name": "Filler"}),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)), "{err}");
        // Existing-draft step save from the capped IP still works
        // (only minting counts against the tight cap).
        let _ = save_draft(
            State(state.clone()),
            Some(ConnectInfo(ip)),
            Json(DraftRequest {
                step: 2,
                email: "draft-fill-0@nook.test".into(),
                token: Some(first_token),
                data: json!({"storeName": "Fill Store"}),
            }),
        )
        .await
        .unwrap();
        // A different IP can still mint.
        let other_ip: SocketAddr = "203.0.113.78:41001".parse().unwrap();
        let _ = save_draft(
            State(state.clone()),
            Some(ConnectInfo(other_ip)),
            Json(DraftRequest {
                step: 1,
                email: "draft-fill-other-ip@nook.test".into(),
                token: None,
                data: json!({"name": "Other"}),
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn draft_saves_rate_limited_per_email() {
        // Per-e-mail window bounds hammering one draft (incl. wrong
        // tokens) even with no peer IP. 60/hour is far above the
        // wizard's ~5 step saves + retries.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool);
        let saved = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 1,
                email: "draft-hammer@nook.test".into(),
                token: None,
                data: json!({"name": "Hammer"}),
            }),
        )
        .await
        .unwrap();
        let token = saved.data.token.clone().unwrap();
        for i in 1..DRAFT_SAVES_PER_EMAIL_PER_HOUR {
            let _ = save_draft(
                State(state.clone()),
                None,
                Json(DraftRequest {
                    step: 2,
                    email: "draft-hammer@nook.test".into(),
                    token: Some(token.clone()),
                    data: json!({"n": i}),
                }),
            )
            .await
            .unwrap_or_else(|e| panic!("save {i} within cap must pass: {e}"));
        }
        let err = save_draft(
            State(state.clone()),
            None,
            Json(DraftRequest {
                step: 2,
                email: "draft-hammer@nook.test".into(),
                token: Some(token),
                data: json!({"n": "over"}),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)), "{err}");
    }

    async fn post_json(
        app: &Router,
        uri: &str,
        token: Option<&str>,
        body: Vec<u8>,
    ) -> (StatusCode, serde_json::Value) {
        let mut req = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(token) = token {
            req = req.header(header::AUTHORIZATION, format!("Bearer {token}"));
        }
        let resp = app
            .clone()
            .oneshot(req.body(Body::from(body)).unwrap())
            .await
            .unwrap();
        let status = resp.status();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap_or(json!(null));
        (status, v)
    }

    #[tokio::test]
    async fn body_limits_cap_json_routes_but_not_bulk() {
        // E8 P2: `DefaultBodyLimit::disable()` covered every seller
        // route. Now unauth JSON caps at 256 KiB, authed JSON at
        // 1 MiB, bulk at 8 MiB — oversize is a framework 413 before
        // the handler runs; legitimate payloads still pass.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _store_id) = make_seller(&pool, "body-limit@nook.test", "body-limit").await;
        let token = seller_token(&seller_id, "body-limit@nook.test");
        let app = test_app(state.clone());

        // Normal draft save passes; >256 KiB draft body 413s.
        let (status, _) = post_json(
            &app,
            "/api/v1/seller/register/draft",
            None,
            serde_json::to_vec(&json!({
                "step": 1, "email": "body-limit-draft@nook.test",
                "data": {"name": "Small"}
            }))
            .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let big_draft = serde_json::to_vec(&json!({
            "step": 1, "email": "body-limit-big@nook.test",
            "data": {"blob": "x".repeat(300 * 1024)}
        }))
        .unwrap();
        let (status, _) = post_json(&app, "/api/v1/seller/register/draft", None, big_draft).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
        // Oversize unauth register body 413s too (never parsed).
        let (status, _) = post_json(
            &app,
            "/api/v1/seller/register",
            None,
            vec![b'x'; UNAUTH_JSON_BODY_LIMIT + 1],
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

        // Normal authed product create passes; >1 MiB JSON 413s.
        let (status, v) = post_json(
            &app,
            "/api/v1/seller/products",
            Some(&token),
            serde_json::to_vec(&json!({
                "category": "women", "name": "Body Limit Kurta",
                "price": 1500, "status": "draft"
            }))
            .unwrap(),
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        let big_product = serde_json::to_vec(&json!({
            "category": "women", "name": "Big", "price": 1500,
            "description": "x".repeat(1100 * 1024)
        }))
        .unwrap();
        let (status, _) =
            post_json(&app, "/api/v1/seller/products", Some(&token), big_product).await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

        // Bulk keeps its larger envelope: a ~2.5 MB batch (over the
        // 1 MiB JSON cap, under 8 MiB) reaches the handler — every
        // item fails validation (>10 000-char description) into
        // failed[], nothing is created.
        let items: Vec<serde_json::Value> = (0..100)
            .map(|i| {
                json!({
                    "category": "women", "name": format!("Bulk {i}"),
                    "price": 100, "status": "draft",
                    "description": "x".repeat(25 * 1024)
                })
            })
            .collect();
        let bulk_body = serde_json::to_vec(&json!({"products": items})).unwrap();
        assert!(bulk_body.len() > JSON_BODY_LIMIT && bulk_body.len() < BULK_JSON_BODY_LIMIT);
        let (status, v) = post_json(
            &app,
            "/api/v1/seller/products/bulk",
            Some(&token),
            bulk_body,
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{v}");
        assert_eq!(v["data"]["created"].as_array().unwrap().len(), 0);
        assert_eq!(v["data"]["failed"].as_array().unwrap().len(), 100);
        // Beyond the bulk envelope: 413.
        let (status, _) = post_json(
            &app,
            "/api/v1/seller/products/bulk",
            Some(&token),
            vec![b'x'; BULK_JSON_BODY_LIMIT + 1],
        )
        .await;
        assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[tokio::test]
    async fn body_limits_keep_upload_routes_working() {
        // The upload envelopes (file cap + 1 MiB) must let genuine
        // >2 MiB uploads through, keep the handler's own 400 for a
        // just-oversize file, and 413 only beyond the envelope.
        assert_eq!(KYC_UPLOAD_BODY_LIMIT, MAX_VIDEO_BYTES + 1024 * 1024);
        assert_eq!(PRODUCT_IMAGE_BODY_LIMIT, MAX_IMAGE_BYTES + 1024 * 1024);
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) =
            make_seller(&pool, "body-upload@nook.test", "body-upload").await;
        let token = seller_token(&seller_id, "body-upload@nook.test");
        let app = test_app(state.clone());
        let pid = make_product(&state, &seller_id, "body-upload@nook.test").await;
        let boundary = "----nookbodylimitboundary";

        // 3 MiB product image (over Axum's old 2 MiB default and the
        // 1 MiB JSON cap): still 201.
        let mut img = TINY_PNG.to_vec();
        img.resize(3 * 1024 * 1024, 0);
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", &img)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        let detail = get_product(
            State(state.clone()),
            auth(&seller_id, "body-upload@nook.test", "seller"),
            Path(pid.clone()),
        )
        .await
        .unwrap();
        let filename = detail.data.images[0].trim_start_matches("/uploads/");
        let _ = std::fs::remove_file(crate::uploads::upload_path(filename));

        // Just over the 5 MB file cap but inside the envelope: the
        // handler's own 400 naming the cap, not a framework 413.
        let mut over = TINY_PNG.to_vec();
        over.resize(MAX_IMAGE_BYTES + 1, 0);
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", &over)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        // Beyond the envelope (see assertion below).
        let mut huge = TINY_PNG.to_vec();
        huge.resize(PRODUCT_IMAGE_BODY_LIMIT + 1, 0);
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", &huge)))
                    .unwrap(),
            )
            .await
            .unwrap();
        // Beyond the envelope the stream aborts at the limit and
        // surfaces as the handler's "too large" 400 (ApiError has no
        // 413 variant) — bounded either way, never buffered whole.
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert!(
            v["error"]["message"]
                .as_str()
                .unwrap()
                .contains("too large"),
            "{v}"
        );

        // 3 MiB KYC video: still 201. Over-long `kind` text field:
        // 400 (E8 §12), not stored/compared.
        let mut video = TINY_MP4.to_vec();
        video.resize(3 * 1024 * 1024, 0);
        let (status, v) = kyc_upload(
            &app,
            &token,
            Some("verification_video"),
            "v.mp4",
            "video/mp4",
            &video,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some(&"k".repeat(65)),
            "doc.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        cleanup_kyc_files(&store_id);
    }

    // --- Product-image upload (W8) -------------------------------------

    use axum::body::Body;
    use axum::http::{header, Method, Request};
    use tower::ServiceExt;

    /// 1x1 transparent PNG (67 bytes).
    const TINY_PNG: &[u8] = &[
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44,
        0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1F,
        0x15, 0xC4, 0x89, 0x00, 0x00, 0x00, 0x0A, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9C, 0x63, 0x00,
        0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0D, 0x0A, 0x2D, 0xB4, 0x00, 0x00, 0x00, 0x00, 0x49,
        0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82,
    ];

    fn multipart_body(boundary: &str, content_type: &str, bytes: &[u8]) -> Vec<u8> {
        let mut body = Vec::new();
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"image\"; filename=\"tiny.png\"\r\n",
        );
        body.extend_from_slice(format!("Content-Type: {content_type}\r\n\r\n").as_bytes());
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        body
    }

    fn test_app(state: AppState) -> Router {
        Router::new()
            .nest("/api/v1/seller", router())
            .route("/uploads/:file", get(crate::uploads::serve_upload))
            .with_state(state)
    }

    async fn make_product(state: &AppState, seller_id: &str, email: &str) -> String {
        let (status, created) = create_product(
            State(state.clone()),
            auth(seller_id, email, "seller"),
            Json(CreateProductRequest {
                category: "women".into(),
                sub: None,
                name: "Kurta".into(),
                description: None,
                price: 1500,
                original: None,
                discount: None,
                stock: Some(10),
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                attributes: None,
                variants: None,
                images: None,
                coupon: None,
                status: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        created.data.id.clone()
    }

    fn seller_token(seller_id: &str, email: &str) -> String {
        crate::auth::encode_token(seller_id, email, "seller", "test-secret", None).unwrap()
    }

    // --- KYC (migration 013, 2026-11-29) ---------------------------------

    fn admin_token(admin_id: &str, email: &str) -> String {
        // P1-11: admin tokens are only honoured with the OTP-
        // verified scope claim (fail-closed extractor).
        crate::auth::encode_token_scoped(
            admin_id,
            email,
            "admin",
            "test-secret",
            None,
            0,
            None,
            Some(crate::admin_otp::ADMIN_OTP_VERIFIED_SCOPE),
        )
        .unwrap()
    }

    async fn make_admin(pool: &SqlitePool, email: &str) -> String {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, 'Admin', 'admin')",
        )
        .bind(&id)
        .bind(email)
        .bind("x")
        .execute(pool)
        .await
        .unwrap();
        // P1-11: role alone no longer admits an admin token; grant
        // the override the role-patch promotion path would write.
        let mut conn = pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(&mut conn, email, "granted", None, Some("test"))
            .await
            .unwrap();
        id
    }

    /// Approve a store's KYC directly in the test DB (the handler-level
    /// equivalent of an admin review — tests only, never a product path).
    async fn approve_kyc(pool: &SqlitePool, store_id: &str) {
        sqlx::query(
            "INSERT INTO seller_kyc (store_id, status, submitted_at, reviewed_at)
             VALUES (?, 'approved', datetime('now'), datetime('now'))
             ON CONFLICT(store_id) DO UPDATE SET status = 'approved'",
        )
        .bind(store_id)
        .execute(pool)
        .await
        .unwrap();
    }

    /// P1-2/P1-6 test seed: make a store's completed orders
    /// creditable (delivered history) and the store withdrawable
    /// (KYC approved + payout destination on file).
    async fn credit_ready(pool: &SqlitePool, store_id: &str) {
        approve_kyc(pool, store_id).await;
        sqlx::query(
            "UPDATE stores SET payout_method = 'bKash', payout_account = '01712345678' \
             WHERE id = ? AND payout_account IS NULL",
        )
        .bind(store_id)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status) \
             SELECT lower(hex(randomblob(16))), id, 'delivered' FROM orders \
             WHERE store_id = ? AND status = 'completed' \
               AND NOT EXISTS (SELECT 1 FROM order_status_history h \
                               WHERE h.order_id = orders.id AND h.status = 'delivered')",
        )
        .bind(store_id)
        .execute(pool)
        .await
        .unwrap();
    }

    /// Minimal MP4 (box size + `ftyp`) and WebM (EBML header) byte
    /// prefixes — the handlers only check magic bytes, so these suffice.
    const TINY_MP4: &[u8] = &[
        0, 0, 0, 24, b'f', b't', b'y', b'p', b'i', b's', b'o', b'm', 0, 0, 0, 0,
    ];
    const TINY_WEBM: &[u8] = &[0x1A, 0x45, 0xDF, 0xA3, 0x01, 0x00, 0x00, 0x00];

    fn kyc_multipart_body(
        boundary: &str,
        kind: Option<&str>,
        filename: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> Vec<u8> {
        let mut body = Vec::new();
        if let Some(kind) = kind {
            body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
            body.extend_from_slice(b"Content-Disposition: form-data; name=\"kind\"\r\n\r\n");
            body.extend_from_slice(kind.as_bytes());
            body.extend_from_slice(b"\r\n");
        }
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            format!("Content-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n")
                .as_bytes(),
        );
        body.extend_from_slice(format!("Content-Type: {content_type}\r\n\r\n").as_bytes());
        body.extend_from_slice(bytes);
        body.extend_from_slice(format!("\r\n--{boundary}--\r\n").as_bytes());
        body
    }

    async fn kyc_upload(
        app: &Router,
        token: &str,
        kind: Option<&str>,
        filename: &str,
        content_type: &str,
        bytes: &[u8],
    ) -> (StatusCode, serde_json::Value) {
        let boundary = "----nookkycboundary";
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/seller/kyc/documents")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(kyc_multipart_body(
                        boundary,
                        kind,
                        filename,
                        content_type,
                        bytes,
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        (status, v)
    }

    fn cleanup_kyc_files(store_id: &str) {
        let _ = std::fs::remove_dir_all(PathBuf::from(KYC_UPLOAD_DIR).join(store_id));
    }

    fn product_req(status: Option<&str>) -> CreateProductRequest {
        CreateProductRequest {
            category: "women".into(),
            sub: None,
            name: "Kurta".into(),
            description: None,
            price: 1500,
            original: None,
            discount: None,
            stock: Some(10),
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: None,
            attributes: None,
            variants: None,
            images: None,
            coupon: None,
            status: status.map(|s| s.to_string()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn create_product_accepts_every_frontend_taxonomy_pair() {
        // Loop 4 P0: 372 of the 465 subcategories the frontend offers
        // had no row in `categories`, so creation 400d "unknown
        // subcategory" for the default department (women) and ~80% of
        // pairs. Migration 017 seeds the full frontend taxonomy; every
        // (department, sub) pair the seller form can send must create.
        // Validation itself is unchanged -- a bogus sub still 400s.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "taxo@nook.test", "taxo-store").await;
        let seller = auth(&seller_id, "taxo@nook.test", "seller");
        // (department, sub id) pairs straight from taxonomy.js via
        // seller.js subIdFor, across 7 departments.
        let pairs = [
            ("women", "women-casual-and-day-dresses"), // default dept pair
            ("men", "men-jeans"),
            ("phones", "phones-mobile-phones"),
            ("tech", "tech-headphones-and-earphones"),
            ("home", "home-bedding-sets-and-components"),
            ("sports", "sports-running-and-walking-shoes"),
            ("motorcycles", "motorcycles-covers-and-weather-protection"),
        ];
        for (i, (category, sub)) in pairs.iter().enumerate() {
            let mut req = product_req(None);
            req.category = category.to_string();
            req.sub = Some(sub.to_string());
            req.name = format!("Taxonomy probe {i} ({category}/{sub})");
            let (status, created) = create_product(State(state.clone()), seller.clone(), Json(req))
                .await
                .unwrap_or_else(|e| panic!("create {category}/{sub} failed: {e}"));
            assert_eq!(status, StatusCode::CREATED, "{category}/{sub}");
            assert_eq!(created.data.category, *category);
            assert_eq!(created.data.sub.as_deref(), Some(*sub));
        }
        // Validation is NOT weakened: unknown dept / sub still 400.
        let mut bad = product_req(None);
        bad.category = "women".into();
        bad.sub = Some("women-not-a-real-sub".into());
        let err = create_product(State(state.clone()), seller.clone(), Json(bad))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("unknown subcategory"));
        let mut bad = product_req(None);
        bad.category = "not-a-department".into();
        bad.sub = None;
        let err = create_product(State(state.clone()), seller.clone(), Json(bad))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("unknown category"));
        // And a sub from another department is still rejected.
        let mut bad = product_req(None);
        bad.category = "women".into();
        bad.sub = Some("men-jeans".into());
        let err = create_product(State(state.clone()), seller.clone(), Json(bad))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("unknown subcategory"));
    }

    #[tokio::test]
    async fn diagnosis_scores_whole_store_on_server() {
        // Loop 5 G2: the old Diagnosis view scored only the 20 rows of
        // the loaded Products page client-side. GET /seller/diagnosis
        // scores EVERY product of the store on the server, with the
        // same thresholds as frontend qualityScore() (name 20, >=3
        // photos 25, description >=50 chars 20, >=3 specs 20, any
        // variant 15; Good >=80, Fair >=50, else Needs work).
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "diag@nook.test", "diag-store").await;
        let seller = auth(&seller_id, "diag@nook.test", "seller");
        // Bare: title only -> 20, Needs work.
        let mut bare = product_req(None);
        bare.name = "Diag Bare Product".into();
        let (_, created) = create_product(State(state.clone()), seller.clone(), Json(bare))
            .await
            .unwrap();
        let bare_id = created.data.id.clone();
        // Full: long description + 3 photos + 3 specs + 1 variant -> 100, Good.
        let mut full = product_req(None);
        full.name = "Diag Full Product".into();
        full.description =
            Some("A complete listing with a description well over fifty characters long.".into());
        full.images = Some(vec![
            "https://example.com/1.jpg".into(),
            "https://example.com/2.jpg".into(),
            "https://example.com/3.jpg".into(),
        ]);
        full.attributes =
            Some(serde_json::json!({"Material": "Cotton", "Colour": "Red", "Size": "M"}));
        full.variants = Some(vec![VariantInput {
            name: "Size: M".into(),
            price_delta: None,
            stock: Some(5),
            ..Default::default()
        }]);
        let (_, created) = create_product(State(state.clone()), seller.clone(), Json(full))
            .await
            .unwrap();
        let full_id = created.data.id.clone();
        // Mid: long description + 3 photos, no specs/variants -> 65, Fair.
        let mut mid = product_req(None);
        mid.name = "Diag Mid Product".into();
        mid.description =
            Some("A middling listing with a description well over fifty characters long.".into());
        mid.images = Some(vec![
            "https://example.com/1.jpg".into(),
            "https://example.com/2.jpg".into(),
            "https://example.com/3.jpg".into(),
        ]);
        let _ = create_product(State(state.clone()), seller.clone(), Json(mid))
            .await
            .unwrap();
        // Another seller's product must not leak in.
        let (other_id, _) = make_seller(&pool, "diag2@nook.test", "diag-store-2").await;
        let other = auth(&other_id, "diag2@nook.test", "seller");
        let mut alien = product_req(None);
        alien.name = "Diag Alien Product".into();
        let _ = create_product(State(state.clone()), other, Json(alien))
            .await
            .unwrap();

        let call = |filter: &str, page: u32, per_page: u32| {
            list_diagnosis(
                State(state.clone()),
                seller.clone(),
                Query(Pagination { page, per_page }),
                Query(DiagnosisFilter {
                    filter: Some(filter.to_string()),
                }),
            )
        };
        // Default filter is needs_work: only the bare listing.
        let Json(list) = call("needs_work", 1, 20).await.unwrap();
        assert_eq!(list.total, 1);
        assert_eq!(list.items[0].id, bare_id);
        assert_eq!(list.items[0].score, 20);
        assert_eq!(list.items[0].label, "Needs work");
        assert!(list.items[0]
            .missing
            .join("; ")
            .contains("more photo(s) to reach 3"));
        assert_eq!(list.counts.total, 3);
        assert_eq!(list.counts.needs_work, 1);
        assert_eq!(list.counts.fair, 1);
        assert_eq!(list.counts.good, 1);
        // Whole-store counts, and the good listing is findable.
        let Json(list) = call("all", 1, 20).await.unwrap();
        assert_eq!(list.total, 3);
        let good = list.items.iter().find(|d| d.id == full_id).unwrap();
        assert_eq!(good.score, 100);
        assert_eq!(good.label, "Good");
        assert!(good.missing.is_empty());
        // Pagination slices the filtered set, not one loaded page.
        let Json(list) = call("all", 2, 2).await.unwrap();
        assert_eq!(list.total, 3);
        assert_eq!(list.total_pages, 2);
        assert_eq!(list.items.len(), 1);
        // Unknown filter is a 400, not a silent empty list.
        let err = call("bogus", 1, 20).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn seller_me_returns_own_store_profile() {
        // FIX-B1: GET /seller/me returns the seller's own store
        // profile (same shape as GET /seller/store); a buyer gets 403.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("me@nook.test", "Me Store")),
        )
        .await
        .unwrap();
        let seller = auth(&ok.data.user.id, "me@nook.test", "seller");
        let me = get_me(State(state.clone()), seller.clone()).await.unwrap();
        assert_eq!(me.data.id, ok.data.store.id);
        assert_eq!(me.data.name, "Me Store");
        assert_eq!(me.data.slug, ok.data.store.slug);
        let err = get_me(
            State(state.clone()),
            auth("some-buyer", "b@nook.test", "buyer"),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
    }

    #[tokio::test]
    async fn kyc_new_store_reads_pending_with_all_kinds_missing() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("kyc-new@nook.test", "Kyc New Store")),
        )
        .await
        .unwrap();
        let seller = auth(&ok.data.user.id, "kyc-new@nook.test", "seller");
        // Registration creates the pending KYC row.
        let row: Option<String> =
            sqlx::query_scalar("SELECT status FROM seller_kyc WHERE store_id = ?")
                .bind(&ok.data.store.slug)
                .fetch_optional(&pool)
                .await
                .unwrap();
        assert_eq!(row.as_deref(), Some("pending"));
        // GET /kyc: pending, all five kinds missing, cannot resubmit.
        let view = get_kyc(State(state.clone()), seller.clone()).await.unwrap();
        assert_eq!(view.data.status, "pending");
        assert_eq!(view.data.missing_kinds.len(), 5);
        assert!(!view.data.can_resubmit);
        assert!(view.data.documents.is_empty());
        // GET /store carries the kyc block (the full-profile read).
        let store = get_store(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(store.data.kyc.status, "pending");
        assert_eq!(store.data.kyc.rejection_reason, None);
        // A store with NO row at all still reads as pending, not 404.
        let (other_id, other_slug) = make_seller(&pool, "kyc-norow@nook.test", "kyc-norow").await;
        sqlx::query("DELETE FROM seller_kyc WHERE store_id = ?")
            .bind(&other_slug)
            .execute(&pool)
            .await
            .unwrap();
        let view = get_kyc(
            State(state.clone()),
            auth(&other_id, "kyc-norow@nook.test", "seller"),
        )
        .await
        .unwrap();
        assert_eq!(view.data.status, "pending");
    }

    #[tokio::test]
    async fn kyc_upload_flow_flips_to_under_review_and_supersedes() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "kyc-flow@nook.test", "kyc-flow").await;
        let token = seller_token(&seller_id, "kyc-flow@nook.test");
        let app = test_app(state.clone());
        // Four kinds → still pending; the fifth completes the set.
        let kinds: [(&str, &[u8], &str); 4] = [
            ("nid_front", TINY_PNG, "image/png"),
            ("nid_back", TINY_PNG, "image/png"),
            ("owner_photo", TINY_PNG, "image/png"),
            ("trade_license", TINY_PNG, "image/png"),
        ];
        for (kind, bytes, ct) in kinds {
            let (status, v) = kyc_upload(&app, &token, Some(kind), "doc.png", ct, bytes).await;
            assert_eq!(status, StatusCode::CREATED, "{kind}: {v}");
            assert!(v["data"]["file_path"].is_null(), "no file_path leaks: {v}");
            assert!(v["data"]["url"].is_null(), "no URL leaks: {v}");
            assert_eq!(v["data"]["kind"], kind);
            assert_eq!(v["data"]["is_demo"], false);
        }
        let view = get_kyc(
            State(state.clone()),
            auth(&seller_id, "kyc-flow@nook.test", "seller"),
        )
        .await
        .unwrap();
        assert_eq!(view.data.status, "pending");
        assert_eq!(
            view.data.missing_kinds,
            vec!["verification_video".to_string()]
        );
        let (status, v) = kyc_upload(
            &app,
            &token,
            Some("verification_video"),
            "vid.mp4",
            "video/mp4",
            TINY_MP4,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        let view = get_kyc(
            State(state.clone()),
            auth(&seller_id, "kyc-flow@nook.test", "seller"),
        )
        .await
        .unwrap();
        assert_eq!(view.data.status, "under_review");
        assert!(view.data.submitted_at.is_some());
        assert!(view.data.missing_kinds.is_empty());
        // Re-upload nid_front: old row superseded, new row current.
        let old_id = view
            .data
            .documents
            .iter()
            .find(|d| d.kind == "nid_front")
            .unwrap()
            .id
            .clone();
        let (status, v) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "n2.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        let new_id = v["data"]["id"].as_str().unwrap().to_string();
        assert_ne!(old_id, new_id);
        let superseded: Option<String> =
            sqlx::query_scalar("SELECT superseded_at FROM seller_kyc_documents WHERE id = ?")
                .bind(&old_id)
                .fetch_optional(&pool)
                .await
                .unwrap();
        assert!(superseded.is_some());
        let current: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM seller_kyc_documents
             WHERE store_id = ? AND kind = 'nid_front' AND superseded_at IS NULL",
        )
        .bind(&store_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(current, 1);
        // FX4 (W02-P2-2): the superseded file's bytes are deleted from
        // disk on supersede, so serving the old document by id is now
        // a 404 — the ROW remains (audit trail), only the bytes go.
        // (The old expectation here was 200 "still servable".)
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/seller/kyc/documents/{old_id}/file"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        // Another seller gets 404, never 403.
        let (other_id, _) = make_seller(&pool, "kyc-other@nook.test", "kyc-other").await;
        let other_token = seller_token(&other_id, "kyc-other@nook.test");
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/seller/kyc/documents/{old_id}/file"))
                    .header(header::AUTHORIZATION, format!("Bearer {other_token}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        // Admin can fetch any document — but the superseded file's
        // bytes are deleted (FX4), so the OLD id 404s for the admin
        // too; the CURRENT document still serves 200.
        let admin_id = make_admin(&pool, "kyc-admin@nook.test").await;
        let admin = admin_token(&admin_id, "kyc-admin@nook.test");
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/seller/kyc/documents/{old_id}/file"))
                    .header(header::AUTHORIZATION, format!("Bearer {admin}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/api/v1/seller/kyc/documents/{new_id}/file"))
                    .header(header::AUTHORIZATION, format!("Bearer {admin}"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        // KYC files are NOT publicly servable via /uploads/.
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(format!("/uploads/kyc/{store_id}/guess.png"))
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
        cleanup_kyc_files(&store_id);
    }

    #[tokio::test]
    async fn kyc_upload_marks_demo_accounts_is_demo() {
        // Contract §3.5: demo document rows carry is_demo=1. The server
        // decides this from the uploader's JWT email (@nook.demo) —
        // never from a client field — so a real seller cannot set it.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let app = test_app(state.clone());
        let (demo_id, demo_store) = make_seller(&pool, "kyc-demo@nook.demo", "kyc-demo").await;
        let demo_token = seller_token(&demo_id, "kyc-demo@nook.demo");
        let (status, v) = kyc_upload(
            &app,
            &demo_token,
            Some("nid_front"),
            "demo.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        assert_eq!(v["data"]["is_demo"], true);
        // A non-demo seller uploading the same bytes stays is_demo=false.
        let (real_id, _) = make_seller(&pool, "kyc-real@nook.test", "kyc-real").await;
        let real_token = seller_token(&real_id, "kyc-real@nook.test");
        let (status, v) = kyc_upload(
            &app,
            &real_token,
            Some("nid_front"),
            "real.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        assert_eq!(v["data"]["is_demo"], false);
        cleanup_kyc_files(&demo_store);
    }

    #[tokio::test]
    async fn kyc_upload_rejects_bad_kind_type_size_and_empty() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "kyc-bad@nook.test", "kyc-bad").await;
        let token = seller_token(&seller_id, "kyc-bad@nook.test");
        let app = test_app(state.clone());
        // Bad kind → 400.
        let (status, v) = kyc_upload(
            &app,
            &token,
            Some("passport"),
            "x.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
        // Text bytes labelled image/png → 400 (magic bytes rule).
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "evil.png",
            "image/png",
            b"<script>alert(1)</script>",
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        // Image bytes as the video kind → 400, and vice versa.
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("verification_video"),
            "v.mp4",
            "video/mp4",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "n.mp4",
            "image/png",
            TINY_MP4,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        // Empty file → 400.
        let (status, _) =
            kyc_upload(&app, &token, Some("nid_front"), "e.png", "image/png", &[]).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        // Missing file field → 400 (kind-only body).
        let boundary = "----nookkycboundary";
        let mut body = Vec::new();
        body.extend_from_slice(format!("--{boundary}\r\n").as_bytes());
        body.extend_from_slice(
            b"Content-Disposition: form-data; name=\"kind\"\r\n\r\nnid_front\r\n",
        );
        body.extend_from_slice(format!("--{boundary}--\r\n").as_bytes());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/seller/kyc/documents")
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
        // Oversized image (> 5 MB, PNG magic + padding) → 400 naming 5 MB.
        let mut big = TINY_PNG.to_vec();
        big.resize(MAX_IMAGE_BYTES + 1, 0);
        let (status, v) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "big.png",
            "image/png",
            &big,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{v}");
        assert!(
            v["error"]["message"].as_str().unwrap().contains("5 MB"),
            "oversize error must name the 5 MB cap: {v}"
        );
        // Unauthenticated upload → 401.
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/api/v1/seller/kyc/documents")
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(kyc_multipart_body(
                        boundary,
                        Some("nid_front"),
                        "doc.png",
                        "image/png",
                        TINY_PNG,
                    )))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::UNAUTHORIZED);
        cleanup_kyc_files(&store_id);
    }

    #[tokio::test]
    async fn kyc_admin_review_and_resubmit_flow() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "kyc-rev@nook.test", "kyc-rev").await;
        let seller = auth(&seller_id, "kyc-rev@nook.test", "seller");
        let admin_id = make_admin(&pool, "kyc-rev-admin@nook.test").await;
        let admin = auth(&admin_id, "kyc-rev-admin@nook.test", "admin");
        // Seller calling admin endpoints → 403.
        let err = list_kyc_admin(
            State(state.clone()),
            seller.clone(),
            Query(AdminKycQuery {
                status: None,
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        // Admin list shows the pending store; unknown status filter → 400.
        let list = list_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Query(AdminKycQuery {
                status: Some("pending".into()),
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(list.data.total, 1);
        assert_eq!(list.data.items[0].store_slug, "kyc-rev");
        assert_eq!(list.data.items[0].status, "pending");
        assert!(matches!(
            list_kyc_admin(
                State(state.clone()),
                admin.clone(),
                Query(AdminKycQuery {
                    status: Some("bogus".into()),
                    page: 1,
                    per_page: 20,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // Unknown store → 404 on detail and review.
        assert!(matches!(
            get_kyc_admin(State(state.clone()), admin.clone(), Path("no-store".into()))
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        // Owner order 2026-12-14: approve with zero documents is
        // allowed (no document-required block); missing kinds go to
        // the audit reason. Reject it back to continue the flow.
        let approved_no_docs = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "approve".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(approved_no_docs.data.status, "approved");
        // Flow continues: the reject-with-reason below revokes it.
        // Reject without a reason → 400; with a reason → rejected.
        let err = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "reject".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let err = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "maybe".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let rejected = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "reject".into(),
                reason: Some("The trade license photo was unreadable.".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(rejected.data.status, "rejected");
        assert_eq!(
            rejected.data.rejection_reason.as_deref(),
            Some("The trade license photo was unreadable.")
        );
        assert_eq!(
            rejected.data.reviewed_by.as_deref(),
            Some(admin_id.as_str())
        );
        assert!(rejected.data.reviewed_at.is_some());
        // Reject of a rejected store → 409; approve of a rejected store → 409.
        assert!(matches!(
            review_kyc_admin(
                State(state.clone()),
                admin.clone(),
                Path(store_id.clone()),
                None,
                Json(KycReviewRequest {
                    decision: "reject".into(),
                    reason: Some("again".into()),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        assert!(matches!(
            review_kyc_admin(
                State(state.clone()),
                admin.clone(),
                Path(store_id.clone()),
                None,
                Json(KycReviewRequest {
                    decision: "approve".into(),
                    reason: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Resubmit with an incomplete set → 400 naming the missing kinds.
        let err = resubmit_kyc(State(state.clone()), seller.clone())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("nid_front"));
        // Complete the set via uploads (rejected stays rejected on upload).
        let token = seller_token(&seller_id, "kyc-rev@nook.test");
        let app = test_app(state.clone());
        for (kind, bytes, ct) in [
            ("nid_front", TINY_PNG, "image/png"),
            ("nid_back", TINY_PNG, "image/png"),
            ("owner_photo", TINY_PNG, "image/png"),
            ("trade_license", TINY_PNG, "image/png"),
        ] {
            let (status, v) = kyc_upload(&app, &token, Some(kind), "d.png", ct, bytes).await;
            assert_eq!(status, StatusCode::CREATED, "{v}");
        }
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("verification_video"),
            "v.webm",
            "video/webm",
            TINY_WEBM,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let view = get_kyc(State(state.clone()), seller.clone()).await.unwrap();
        assert_eq!(
            view.data.status, "rejected",
            "upload alone must not flip rejected"
        );
        assert!(view.data.can_resubmit);
        // Resubmit → under_review, reason cleared.
        let resub = resubmit_kyc(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(resub.data.status, "under_review");
        assert_eq!(resub.data.rejection_reason, None);
        // Resubmit while under review with a complete set → 409.
        assert!(matches!(
            resubmit_kyc(State(state.clone()), seller.clone())
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Approve → approved; approve again → 409.
        let approved = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "approve".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(approved.data.status, "approved");
        assert_eq!(approved.data.rejection_reason, None);
        assert!(matches!(
            review_kyc_admin(
                State(state.clone()),
                admin.clone(),
                Path(store_id.clone()),
                None,
                Json(KycReviewRequest {
                    decision: "approve".into(),
                    reason: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Resubmit when approved → 409.
        assert!(matches!(
            resubmit_kyc(State(state.clone()), seller.clone())
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        cleanup_kyc_files(&store_id);
    }

    #[tokio::test]
    async fn kyc_review_writes_admin_audit_log() {
        // FX4 (W02-P2-1): every KYC review appends an audit row (who,
        // when, action, before/after status) in the same transaction
        // as the decision.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "kyc-audit@nook.test", "kyc-audit").await;
        let seller = auth(&seller_id, "kyc-audit@nook.test", "seller");
        let admin_id = make_admin(&pool, "kyc-audit-admin@nook.test").await;
        let admin = auth(&admin_id, "kyc-audit-admin@nook.test", "admin");
        let token = seller_token(&seller_id, "kyc-audit@nook.test");
        let app = test_app(state.clone());
        for (kind, bytes, ct) in [
            ("nid_front", TINY_PNG, "image/png"),
            ("nid_back", TINY_PNG, "image/png"),
            ("owner_photo", TINY_PNG, "image/png"),
            ("trade_license", TINY_PNG, "image/png"),
        ] {
            let (status, v) = kyc_upload(&app, &token, Some(kind), "d.png", ct, bytes).await;
            assert_eq!(status, StatusCode::CREATED, "{v}");
        }
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("verification_video"),
            "v.webm",
            "video/webm",
            TINY_WEBM,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        // under_review → reject.
        let rejected = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "reject".into(),
                reason: Some("Unreadable licence.".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(rejected.data.status, "rejected");
        #[derive(sqlx::FromRow)]
        struct AuditRow {
            actor_user_id: String,
            action: String,
            target_id: String,
            before_status: Option<String>,
            after_status: Option<String>,
        }
        let rows: Vec<AuditRow> = sqlx::query_as(
            "SELECT actor_user_id, action, target_id, before_status, after_status \
             FROM admin_audit_log ORDER BY created_at, rowid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].actor_user_id, admin_id);
        assert_eq!(rows[0].action, "kyc_review_reject");
        assert_eq!(rows[0].target_id, store_id);
        assert_eq!(rows[0].before_status.as_deref(), Some("under_review"));
        assert_eq!(rows[0].after_status.as_deref(), Some("rejected"));
        // Resubmit → approve: a second row, approve action.
        let _ = resubmit_kyc(State(state.clone()), seller.clone())
            .await
            .unwrap();
        let approved = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "approve".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(approved.data.status, "approved");
        let rows: Vec<(String, String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT actor_user_id, action, before_status, after_status \
             FROM admin_audit_log ORDER BY created_at, rowid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[1].1, "kyc_review_approve");
        assert_eq!(rows[1].2.as_deref(), Some("under_review"));
        assert_eq!(rows[1].3.as_deref(), Some("approved"));
        cleanup_kyc_files(&store_id);
    }

    #[tokio::test]
    async fn kyc_reupload_after_approval_resets_to_under_review() {
        // FX4 (W02-P1-1 + P2-2): an approved seller swapping a KYC
        // document goes back to under_review, the superseded file's
        // bytes are deleted from disk, and admins are notified.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "kyc-swap@nook.test", "kyc-swap").await;
        let seller = auth(&seller_id, "kyc-swap@nook.test", "seller");
        let admin_id = make_admin(&pool, "kyc-swap-admin@nook.test").await;
        let admin = auth(&admin_id, "kyc-swap-admin@nook.test", "admin");
        let token = seller_token(&seller_id, "kyc-swap@nook.test");
        let app = test_app(state.clone());
        for (kind, bytes, ct) in [
            ("nid_front", TINY_PNG, "image/png"),
            ("nid_back", TINY_PNG, "image/png"),
            ("owner_photo", TINY_PNG, "image/png"),
            ("trade_license", TINY_PNG, "image/png"),
        ] {
            let (status, v) = kyc_upload(&app, &token, Some(kind), "d.png", ct, bytes).await;
            assert_eq!(status, StatusCode::CREATED, "{v}");
        }
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("verification_video"),
            "v.webm",
            "video/webm",
            TINY_WEBM,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED);
        let approved = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "approve".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(approved.data.status, "approved");
        // The current nid_front file exists on disk.
        let old_path: String = sqlx::query_scalar(
            "SELECT file_path FROM seller_kyc_documents \
             WHERE store_id = ? AND kind = 'nid_front' AND superseded_at IS NULL",
        )
        .bind(&store_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(PathBuf::from(UPLOAD_DIR).join(&old_path).exists());
        // Re-upload the same kind → 201, status back to under_review.
        let (status, v) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "new.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::CREATED, "{v}");
        let view = get_kyc(State(state.clone()), seller.clone()).await.unwrap();
        assert_eq!(view.data.status, "under_review");
        // The superseded file's bytes are gone from disk; the new
        // current document points at a different file.
        assert!(!PathBuf::from(UPLOAD_DIR).join(&old_path).exists());
        let new_path: String = sqlx::query_scalar(
            "SELECT file_path FROM seller_kyc_documents \
             WHERE store_id = ? AND kind = 'nid_front' AND superseded_at IS NULL",
        )
        .bind(&store_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_ne!(new_path, old_path);
        assert!(PathBuf::from(UPLOAD_DIR).join(&new_path).exists());
        // The admin was notified about the re-review.
        let notif: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id = ? AND kind = 'kyc'",
        )
        .bind(&admin_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(notif, 1);
        // The publish gate re-applies until re-approved.
        let err = create_product(
            State(state.clone()),
            seller.clone(),
            Json(product_req(Some("active"))),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        cleanup_kyc_files(&store_id);
    }

    #[tokio::test]
    async fn kyc_publish_gate_blocks_unapproved_publishing() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "kyc-gate@nook.test", "kyc-gate").await;
        let seller = auth(&seller_id, "kyc-gate@nook.test", "seller");
        // Explicit active → 403 with the exact gate message.
        let err = create_product(
            State(state.clone()),
            seller.clone(),
            Json(product_req(Some("active"))),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        assert_eq!(err.to_string(), format!("forbidden: {KYC_GATE_MESSAGE}"));
        // Omitted status → created as a draft, never as active.
        let (status, created) = create_product(
            State(state.clone()),
            seller.clone(),
            Json(product_req(None)),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(created.data.status, "draft");
        let pid = created.data.id.clone();
        // Bulk: the draft succeeds, the active item lands in failed[].
        let bulk = bulk_products(
            State(state.clone()),
            seller.clone(),
            Json(BulkProductsRequest {
                products: vec![product_req(Some("draft")), product_req(Some("active"))],
            }),
        )
        .await
        .unwrap();
        assert_eq!(bulk.data.created.len(), 1);
        assert_eq!(bulk.data.failed.len(), 1);
        assert_eq!(bulk.data.failed[0].index, 1);
        assert_eq!(bulk.data.failed[0].error, KYC_GATE_MESSAGE);
        // PATCH draft → active → 403; price-only PATCH on the draft → 200.
        let mut patch = UpdateProductRequest {
            category: None,
            sub: None,
            name: None,
            description: None,
            price: None,
            original: None,
            discount: None,
            stock: None,
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: None,
            status: Some("active".into()),
            attributes: None,
            variants: None,
            images: None,
            ..Default::default()
        };
        let err = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(patch.clone()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        patch.status = None;
        patch.price = Some(1200);
        let ok = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(patch),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.row.price, 1200);
        assert_eq!(ok.data.row.status, "draft");
        // After approval: create-as-active works, and draft → active works.
        approve_kyc(&pool, "kyc-gate").await;
        let (status, created) = create_product(
            State(state.clone()),
            seller.clone(),
            Json(product_req(Some("active"))),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(created.data.status, "active");
        let ok = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(UpdateProductRequest {
                category: None,
                sub: None,
                name: None,
                description: None,
                price: None,
                original: None,
                discount: None,
                stock: None,
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                status: Some("active".into()),
                attributes: None,
                variants: None,
                images: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.row.status, "active");
    }

    #[tokio::test]
    async fn kyc_product_update_covers_all_fields() {
        // Audit proof for §4: PATCH edits name, price, stock, description,
        // category, images (replace), variants (add/remove/rename) and
        // status — all real, all guarded, all persisted.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES ('electronics', 'Electronics', NULL)")
            .execute(&pool)
            .await
            .unwrap();
        let (seller_id, store_id) = make_seller(&pool, "kyc-upd@nook.test", "kyc-upd").await;
        approve_kyc(&pool, &store_id).await;
        let seller = auth(&seller_id, "kyc-upd@nook.test", "seller");
        let mut req = product_req(Some("draft"));
        req.description = Some("Original description".into());
        req.brand = Some("BrandA".into());
        req.attributes = Some(json!({"material": "cotton"}));
        req.variants = Some(vec![
            VariantInput {
                name: "S".into(),
                price_delta: Some(0),
                stock: Some(5),
                ..Default::default()
            },
            VariantInput {
                name: "M".into(),
                price_delta: Some(100),
                stock: Some(3),
                ..Default::default()
            },
        ]);
        req.images = Some(vec!["https://example.com/a.jpg".into()]);
        let (status, created) = create_product(State(state.clone()), seller.clone(), Json(req))
            .await
            .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        let pid = created.data.id.clone();
        let before = get_product(State(state.clone()), seller.clone(), Path(pid.clone()))
            .await
            .unwrap();
        let s_id = before
            .data
            .variants
            .iter()
            .find(|v| v.name == "S")
            .unwrap()
            .id
            .clone();
        // PATCH everything at once: rename S→Small (same UUID), drop M,
        // add L, change category/brand/images/status.
        let patched = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(UpdateProductRequest {
                category: Some("electronics".into()),
                sub: None,
                name: Some("Renamed Kurta".into()),
                description: Some(Some("New description".into())),
                price: Some(1800),
                original: Some(Some(2400)),
                discount: None,
                stock: Some(42),
                brand: Some(Some("BrandB".into())),
                choice: Some(true),
                free_shipping: Some(true),
                max_per_shopper: None,
                status: Some("active".into()),
                attributes: Some(json!({"material": "silk", "fit": "slim"})),
                variants: Some(vec![
                    VariantInput {
                        name: "Small".into(),
                        price_delta: Some(0),
                        stock: Some(7),
                        ..Default::default()
                    },
                    VariantInput {
                        name: "L".into(),
                        price_delta: Some(200),
                        stock: Some(2),
                        ..Default::default()
                    },
                ]),
                images: Some(vec![
                    "https://example.com/b.jpg".into(),
                    "https://example.com/c.jpg".into(),
                ]),
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(patched.data.row.name, "Renamed Kurta");
        assert_eq!(patched.data.row.price, 1800);
        assert_eq!(patched.data.row.stock, 42);
        assert_eq!(patched.data.row.category, "electronics");
        assert_eq!(patched.data.row.brand.as_deref(), Some("BrandB"));
        // Nook Choice is platform-awarded: choice:true in the patch
        // does not self-award the badge (logical scan 2026-12-14).
        assert!(!patched.data.row.choice);
        assert_eq!(patched.data.row.status, "active");
        assert_eq!(patched.data.description, "New description");
        assert_eq!(
            patched.data.images,
            vec!["https://example.com/b.jpg", "https://example.com/c.jpg"]
        );
        assert_eq!(patched.data.attributes["material"], "silk");
        assert_eq!(patched.data.variants.len(), 2);
        // The renamed variant kept its UUID; M is gone; L is new.
        assert!(patched
            .data
            .variants
            .iter()
            .any(|v| v.id == s_id && v.name == "Small"));
        assert!(!patched.data.variants.iter().any(|v| v.name == "M"));
        assert!(patched.data.variants.iter().any(|v| v.name == "L"));
        // Single-image add via the image endpoint lands in images[].
        let token = seller_token(&seller_id, "kyc-upd@nook.test");
        let boundary = "----nooktestboundary";
        let app = test_app(state.clone());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", TINY_PNG)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        let detail = get_product(State(state.clone()), seller.clone(), Path(pid.clone()))
            .await
            .unwrap();
        assert_eq!(detail.data.images.len(), 3);
        assert!(detail.data.images[2].starts_with("/uploads/"));
        let filename = detail.data.images[2].trim_start_matches("/uploads/");
        let _ = std::fs::remove_file(crate::uploads::upload_path(filename));
        // Another seller's PATCH → 403.
        let (other_id, _) = make_seller(&pool, "kyc-upd2@nook.test", "kyc-upd2").await;
        let err = update_product(
            State(state.clone()),
            auth(&other_id, "kyc-upd2@nook.test", "seller"),
            Path(pid.clone()),
            Json(UpdateProductRequest {
                category: None,
                sub: None,
                name: Some("Hijacked".into()),
                description: None,
                price: None,
                original: None,
                discount: None,
                stock: None,
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                status: None,
                attributes: None,
                variants: None,
                images: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap_err();
        // Backend phase, F-03: cross-store PATCH reads as 404, not 403.
        assert!(matches!(err, ApiError::NotFound(_)));
    }

    #[tokio::test]
    async fn update_store_accepts_profile_fields() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "prof-upd@nook.test", "prof-upd").await;
        let seller = auth(&seller_id, "prof-upd@nook.test", "seller");
        // S-BE-4 (Council Loop 1): a fresh store has no explicit `since`;
        // the view derives the join year from `created_at`, never null.
        let before = get_store(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(before.data.since, Some(Utc::now().year() as i64));
        let ok = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: None,
                description: None,
                phone: None,
                address: Some("Dhaka".into()),
                slug: None,
                payout_method: None,
                payout_account: None,
                country: Some("Bangladesh".into()),
                seller_type: Some("Business".into()),
                company_name: Some("Acme Ltd".into()),
                company_address: Some("1 Test Road".into()),
                tax_number: Some("TAX-9".into()),
                rep_name: Some("Rep".into()),
                rep_id: Some("ID-9".into()),
                brand_auth: Some(true),
                brand_type: Some("Both".into()),
                categories: Some(vec!["women".into(), "electronics".into()]),
                since: Some(2019),
                current_password: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.country.as_deref(), Some("Bangladesh"));
        assert_eq!(ok.data.seller_type.as_deref(), Some("Business"));
        assert_eq!(ok.data.company_name.as_deref(), Some("Acme Ltd"));
        assert_eq!(ok.data.tax_number.as_deref(), Some("TAX-9"));
        assert!(ok.data.brand_auth);
        assert_eq!(ok.data.categories, vec!["women", "electronics"]);
        // S-BE-4: the explicit year persists and wins over the derived
        // join year on later reads.
        assert_eq!(ok.data.since, Some(2019));
        let again = get_store(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(again.data.since, Some(2019));
        // Out-of-range year → 400.
        let err = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: None,
                description: None,
                phone: None,
                address: None,
                slug: None,
                payout_method: None,
                payout_account: None,
                country: None,
                seller_type: None,
                company_name: None,
                company_address: None,
                tax_number: None,
                rep_name: None,
                rep_id: None,
                brand_auth: None,
                brand_type: None,
                categories: None,
                since: Some(1999),
                current_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Bad enum → 400; slug → 400.
        let err = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: None,
                description: None,
                phone: None,
                address: None,
                slug: None,
                payout_method: None,
                payout_account: None,
                country: None,
                seller_type: Some("Sole".into()),
                company_name: None,
                company_address: None,
                tax_number: None,
                rep_name: None,
                rep_id: None,
                brand_auth: None,
                brand_type: None,
                categories: None,
                since: None,
                current_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let err = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: None,
                description: None,
                phone: None,
                address: None,
                slug: Some("new-slug".into()),
                payout_method: None,
                payout_account: None,
                country: None,
                seller_type: None,
                company_name: None,
                company_address: None,
                tax_number: None,
                rep_name: None,
                rep_id: None,
                brand_auth: None,
                brand_type: None,
                categories: None,
                since: None,
                current_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn update_store_bangla_rename_keeps_slug() {
        // Council Loop 2 (S-BE-1): renaming a store to a Bangla-only
        // name (e.g. চট্টগ্রাম দোকান, which slugifies to nothing)
        // updates the display name and NOTHING else — the slug is the
        // store's identity (`stores.id`, referenced by products /
        // orders / KYC), so it stays `my-shop` and the store URL is
        // unchanged.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "bn-rename@nook.test", "my-shop").await;
        let seller = auth(&seller_id, "bn-rename@nook.test", "seller");
        let ok = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: Some("চট্টগ্রাম দোকান".into()),
                description: None,
                phone: None,
                address: None,
                slug: None,
                payout_method: None,
                payout_account: None,
                country: None,
                seller_type: None,
                company_name: None,
                company_address: None,
                tax_number: None,
                rep_name: None,
                rep_id: None,
                brand_auth: None,
                brand_type: None,
                categories: None,
                since: None,
                current_password: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.name, "চট্টগ্রাম দোকান");
        assert_eq!(ok.data.slug, "my-shop");
        assert_eq!(ok.data.id, "my-shop");
        // A later read agrees — the rename persisted, the slug did not
        // move.
        let again = get_store(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(again.data.name, "চট্টগ্রাম দোকান");
        assert_eq!(again.data.slug, "my-shop");
        // Echoing the CURRENT slug back (a profile form that displays
        // the slug round-trips it) is a no-op 200, not a 400.
        let ok = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: None,
                description: None,
                phone: None,
                address: None,
                slug: Some("my-shop".into()),
                payout_method: None,
                payout_account: None,
                country: None,
                seller_type: None,
                company_name: None,
                company_address: None,
                tax_number: None,
                rep_name: None,
                rep_id: None,
                brand_auth: None,
                brand_type: None,
                categories: None,
                since: None,
                current_password: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.slug, "my-shop");
        // A DIFFERENT slug is still rejected.
        let err = update_store(
            State(state.clone()),
            seller.clone(),
            Json(UpdateStoreRequest {
                name: None,
                description: None,
                phone: None,
                address: None,
                slug: Some("chattogram-dokan".into()),
                payout_method: None,
                payout_account: None,
                country: None,
                seller_type: None,
                company_name: None,
                company_address: None,
                tax_number: None,
                rep_name: None,
                rep_id: None,
                brand_auth: None,
                brand_type: None,
                categories: None,
                since: None,
                current_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn upload_image_happy_path_serves_back_and_attaches() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "up@nook.test", "up-store").await;
        let pid = make_product(&state, &seller_id, "up@nook.test").await;
        let token = seller_token(&seller_id, "up@nook.test");
        let boundary = "----nooktestboundary";
        let app = test_app(state.clone());
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", TINY_PNG)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        let url = v["data"]["url"].as_str().unwrap().to_string();
        assert!(url.starts_with("/uploads/") && url.ends_with(".png"));
        assert_eq!(v["data"]["size_bytes"], TINY_PNG.len());
        // Served back byte-identical with the right content type.
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::GET)
                    .uri(url.clone())
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.headers()[header::CONTENT_TYPE], "image/png");
        let got = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(&got[..], TINY_PNG);
        // Product detail now lists the image.
        let detail = get_product(
            State(state.clone()),
            auth(&seller_id, "up@nook.test", "seller"),
            Path(pid),
        )
        .await
        .unwrap();
        assert_eq!(detail.data.images, vec![url.clone()]);
        // Leave no residue in the real uploads dir.
        let filename = url.trim_start_matches("/uploads/");
        let _ = std::fs::remove_file(crate::uploads::upload_path(filename));
    }

    #[tokio::test]
    async fn upload_image_rejects_non_image_type() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "up2@nook.test", "up2-store").await;
        let pid = make_product(&state, &seller_id, "up2@nook.test").await;
        let token = seller_token(&seller_id, "up2@nook.test");
        let boundary = "----nooktestboundary";
        let resp = test_app(state)
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "text/plain", b"hello")))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn upload_image_not_found_for_other_store() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (a_id, _) = make_seller(&pool, "up-a@nook.test", "up-a-store").await;
        let (b_id, _) = make_seller(&pool, "up-b@nook.test", "up-b-store").await;
        let pid = make_product(&state, &a_id, "up-a@nook.test").await;
        let token = seller_token(&b_id, "up-b@nook.test");
        let boundary = "----nooktestboundary";
        let resp = test_app(state)
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", TINY_PNG)))
                    .unwrap(),
            )
            .await
            .unwrap();
        // Backend phase, F-03: cross-store upload reads as 404, not 403.
        assert_eq!(resp.status(), StatusCode::NOT_FOUND);
    }

    async fn upload_image_status(app: &Router, token: &str, pid: &str) -> StatusCode {
        upload_image_response(app, token, pid).await.0
    }

    async fn upload_image_response(
        app: &Router,
        token: &str,
        pid: &str,
    ) -> (StatusCode, serde_json::Value) {
        let boundary = "----nooktestboundary";
        let resp = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", TINY_PNG)))
                    .unwrap(),
            )
            .await
            .unwrap();
        let status = resp.status();
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&body).unwrap();
        (status, v)
    }

    #[tokio::test]
    async fn upload_image_cap_10_enforced_under_parallel_uploads() {
        // Loop 15 (BE-3, E8 P2+P3): the endpoint used to append
        // unbounded images via a read-first deferred tx. Seed 9
        // images, race 8 uploads: exactly one may land (the
        // BEGIN IMMEDIATE in-tx re-count serializes the rest into
        // 400s), the product ends at exactly 10, positions unique.
        // Loop 18 (BE-C, E8 §12): the per-store upload gate admits
        // 4 concurrent image uploads, so the 8 racers run as two
        // batches of 4 (each batch still races the in-tx cap).
        // A 429 is also an honest loser outcome if the 12-global
        // gate is momentarily full from other tests; the
        // exactly-one-wins assertion is preserved, not weakened.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "up-cap15@nook.test", "up-cap15-store").await;
        let pid = make_product(&state, &seller_id, "up-cap15@nook.test").await;
        for i in 0..9 {
            sqlx::query(
                "INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&pid)
            .bind(format!("/uploads/seed-cap15-{i}.png"))
            .bind(i)
            .execute(&pool)
            .await
            .unwrap();
        }
        let token = seller_token(&seller_id, "up-cap15@nook.test");
        let app = test_app(state.clone());
        let mut created = 0;
        let mut rejected = 0;
        for _batch in 0..2 {
            let mut handles = Vec::new();
            for _ in 0..4 {
                let app = app.clone();
                let token = token.clone();
                let pid = pid.clone();
                handles.push(tokio::spawn(async move {
                    upload_image_status(&app, &token, &pid).await
                }));
            }
            for h in handles {
                match h.await.unwrap() {
                    StatusCode::CREATED => created += 1,
                    StatusCode::BAD_REQUEST | StatusCode::TOO_MANY_REQUESTS => rejected += 1,
                    other => panic!("parallel cap upload must be 201, 400 or 429, got {other}"),
                }
            }
        }
        assert_eq!(created, 1, "exactly one racer may take the 10th slot");
        assert_eq!(rejected, 7);
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
                .bind(&pid)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, PRODUCT_MAX_IMAGES);
        let distinct_positions: i64 = sqlx::query_scalar(
            "SELECT COUNT(DISTINCT position) FROM product_images WHERE product_id = ?",
        )
        .bind(&pid)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(distinct_positions, PRODUCT_MAX_IMAGES);
        // At the cap, a further sequential upload is a 400 and adds
        // nothing (pre-body fast fail).
        assert_eq!(
            upload_image_status(&app, &token, &pid).await,
            StatusCode::BAD_REQUEST
        );
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
                .bind(&pid)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, PRODUCT_MAX_IMAGES);
        // Leave no residue in the real uploads dir (winner's file;
        // losers' orphans were removed by the handler).
        let urls: Vec<String> =
            sqlx::query_scalar("SELECT url FROM product_images WHERE product_id = ?")
                .bind(&pid)
                .fetch_all(&pool)
                .await
                .unwrap();
        for url in urls {
            if !url.contains("seed-cap15-") {
                let filename = url.trim_start_matches("/uploads/");
                let _ = std::fs::remove_file(crate::uploads::upload_path(filename));
            }
        }
    }

    #[tokio::test]
    async fn upload_image_rate_limited_per_store_per_hour() {
        // Loop 15 (BE-3, E8 P2): mirroring KYC, failed uploads count
        // toward the window (abuse friction). Exhaust the window
        // with invalid-type uploads (400 each, no file/row written),
        // then even a valid upload is 429 and adds nothing.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "up-rate15@nook.test", "up-rate15-store").await;
        let pid = make_product(&state, &seller_id, "up-rate15@nook.test").await;
        let token = seller_token(&seller_id, "up-rate15@nook.test");
        let app = test_app(state.clone());
        let boundary = "----nooktestboundary";
        for i in 0..PRODUCT_IMAGE_UPLOADS_PER_HOUR {
            let resp = app
                .clone()
                .oneshot(
                    Request::builder()
                        .method(Method::POST)
                        .uri(format!("/api/v1/seller/products/{pid}/images"))
                        .header(header::AUTHORIZATION, format!("Bearer {token}"))
                        .header(
                            header::CONTENT_TYPE,
                            format!("multipart/form-data; boundary={boundary}"),
                        )
                        .body(Body::from(multipart_body(boundary, "text/plain", b"hello")))
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(
                resp.status(),
                StatusCode::BAD_REQUEST,
                "attempt {i} inside the window must be the type 400, not 429"
            );
        }
        assert_eq!(
            upload_image_status(&app, &token, &pid).await,
            StatusCode::TOO_MANY_REQUESTS,
            "upload past the hourly window must be 429"
        );
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
                .bind(&pid)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0, "rate-limited/invalid uploads add no images");
    }

    #[tokio::test]
    async fn kyc_stored_doc_cap_100_enforced_under_parallel_uploads() {
        // Loop 15 (BE-3, E8 P3): the 100-doc cap used to be checked
        // pre-tx only, so parallel uploads overshot it. Seed 99
        // stored docs, race 4 uploads: exactly one lands, the rest
        // 400 on the in-tx recount, total stays 100.
        // Loop 18 (BE-C, E8 §12): the per-store KYC gate admits 2
        // concurrent uploads, so the 4 racers run as two batches
        // of 2; a 429 (4-global momentarily full from other tests)
        // is an honest loser outcome. Exactly-one-wins preserved.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) =
            make_seller(&pool, "kyc-cap15@nook.test", "kyc-cap15-store").await;
        for i in 0..99 {
            sqlx::query(
                "INSERT INTO seller_kyc_documents
                 (id, store_id, kind, file_path, file_name, content_type, size_bytes, superseded_at)
                 VALUES (?, ?, 'nid_front', ?, ?, 'image/png', 67, datetime('now'))",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&store_id)
            .bind(format!("kyc/{store_id}/seed-cap15-{i}.png"))
            .bind(format!("seed-cap15-{i}.png"))
            .execute(&pool)
            .await
            .unwrap();
        }
        let token = seller_token(&seller_id, "kyc-cap15@nook.test");
        let app = test_app(state.clone());
        let mut created = 0;
        let mut rejected = 0;
        for _batch in 0..2 {
            let mut handles = Vec::new();
            for _ in 0..2 {
                let app = app.clone();
                let token = token.clone();
                handles.push(tokio::spawn(async move {
                    kyc_upload(
                        &app,
                        &token,
                        Some("nid_front"),
                        "doc.png",
                        "image/png",
                        TINY_PNG,
                    )
                    .await
                    .0
                }));
            }
            for h in handles {
                match h.await.unwrap() {
                    StatusCode::CREATED => created += 1,
                    StatusCode::BAD_REQUEST | StatusCode::TOO_MANY_REQUESTS => rejected += 1,
                    other => panic!("parallel KYC cap upload must be 201, 400 or 429, got {other}"),
                }
            }
        }
        assert_eq!(created, 1, "exactly one racer may take the 100th slot");
        assert_eq!(rejected, 3);
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM seller_kyc_documents WHERE store_id = ?")
                .bind(&store_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, KYC_MAX_STORED_DOCS);
        cleanup_kyc_files(&store_id);
    }

    // --- Council Loop 18 (BE-C, E8 §12): upload gate handlers ---

    #[tokio::test]
    async fn kyc_upload_gate_429_writes_nothing_and_burns_no_hourly_quota() {
        // Pre-hold both per-store KYC permits (unique store slug,
        // so no other test shares them): a valid upload must 429
        // with the exact FE-parity envelope, write no row, and —
        // proven by pre-burning 19 of the 20 hourly slots — burn
        // no hourly quota: after release the same upload is the
        // 20th and succeeds, the next is the hourly 429.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) =
            make_seller(&pool, "kyc-gate18@nook.test", "kyc-gate18-store").await;
        for _ in 0..KYC_UPLOADS_PER_HOUR - 1 {
            check_rate_window(
                "kyc-upload",
                &store_id,
                KYC_UPLOADS_PER_HOUR,
                std::time::Duration::from_secs(3600),
            )
            .unwrap();
        }
        let token = seller_token(&seller_id, "kyc-gate18@nook.test");
        let app = test_app(state.clone());
        let held: Vec<_> = (0..crate::upload_gate::KYC_PER_STORE_LIMIT)
            .map(|_| try_acquire_kyc(&store_id).unwrap())
            .collect();
        let (status, body) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "doc.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["error"]["code"], "too_many_requests");
        assert_eq!(
            body["error"]["message"],
            "too many uploads in progress; try again in a few seconds"
        );
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM seller_kyc_documents WHERE store_id = ?")
                .bind(&store_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0, "gate-rejected upload writes no row");
        drop(held);
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("nid_front"),
            "doc.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "20th hourly slot still available: the gate 429 burned no quota"
        );
        let (status, _) = kyc_upload(
            &app,
            &token,
            Some("nid_back"),
            "doc.png",
            "image/png",
            TINY_PNG,
        )
        .await;
        assert_eq!(
            status,
            StatusCode::TOO_MANY_REQUESTS,
            "hourly window now exhausted"
        );
        cleanup_kyc_files(&store_id);
    }

    #[tokio::test]
    async fn image_upload_gate_429_writes_nothing_and_burns_no_hourly_quota() {
        // Mirror of the KYC gate test: pre-hold all 4 per-store
        // image permits; valid upload 429s with the exact
        // envelope and adds no image; pre-burning 99 of 100
        // hourly slots proves the gate 429 burned no quota.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) =
            make_seller(&pool, "img-gate18@nook.test", "img-gate18-store").await;
        let pid = make_product(&state, &seller_id, "img-gate18@nook.test").await;
        for _ in 0..PRODUCT_IMAGE_UPLOADS_PER_HOUR - 1 {
            check_rate_window(
                "product-image-upload",
                &store_id,
                PRODUCT_IMAGE_UPLOADS_PER_HOUR,
                std::time::Duration::from_secs(3600),
            )
            .unwrap();
        }
        let token = seller_token(&seller_id, "img-gate18@nook.test");
        let app = test_app(state.clone());
        let held: Vec<_> = (0..crate::upload_gate::IMAGE_PER_STORE_LIMIT)
            .map(|_| try_acquire_image(&store_id).unwrap())
            .collect();
        let (status, body) = upload_image_response(&app, &token, &pid).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(body["error"]["code"], "too_many_requests");
        assert_eq!(
            body["error"]["message"],
            "too many uploads in progress; try again in a few seconds"
        );
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
                .bind(&pid)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0, "gate-rejected upload adds no image");
        drop(held);
        assert_eq!(
            upload_image_status(&app, &token, &pid).await,
            StatusCode::CREATED,
            "100th hourly slot still available: the gate 429 burned no quota"
        );
        assert_eq!(
            upload_image_status(&app, &token, &pid).await,
            StatusCode::TOO_MANY_REQUESTS,
            "hourly window now exhausted"
        );
        let urls: Vec<String> =
            sqlx::query_scalar("SELECT url FROM product_images WHERE product_id = ?")
                .bind(&pid)
                .fetch_all(&pool)
                .await
                .unwrap();
        for url in urls {
            let filename = url.trim_start_matches("/uploads/");
            let _ = std::fs::remove_file(crate::uploads::upload_path(filename));
        }
    }

    // --- Council Loop 18 (BE-C, E8 §13): creation-spam pair ---

    async fn history_count(pool: &SqlitePool, order_id: &str) -> i64 {
        sqlx::query_scalar("SELECT COUNT(*) FROM order_status_history WHERE order_id = ?")
            .bind(order_id)
            .fetch_one(pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn shipping_override_noop_writes_no_history_and_genuine_changes_rate_limited() {
        // E8 §13: every PATCH used to insert a history row, no-op
        // included, unlimited. Now: no-op returns current detail
        // with no row and no rate charge; genuine changes are
        // 20/min per user; the 21st 429s with no row and the
        // stored fee untouched; a no-op still succeeds after the
        // window is exhausted.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "ship18@nook.test", "ship18-store").await;
        let buyer_id = make_buyer(&pool, "ship18-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "placed").await;
        let seller = auth(&seller_id, "ship18@nook.test", "seller");
        // make_order seeds standard/৳60. All three no-op shapes.
        for req in [
            UpdateShippingRequest {
                shipping_method: Some("standard".into()),
                shipping_fee: Some(60),
            },
            UpdateShippingRequest {
                shipping_method: None,
                shipping_fee: Some(60),
            },
            UpdateShippingRequest {
                shipping_method: Some("Standard".into()),
                shipping_fee: None,
            },
        ] {
            let out = update_order_shipping(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(req),
            )
            .await
            .unwrap();
            assert_eq!(out.data.row.shipping_fee, 60);
            assert_eq!(out.data.shipping_method, "standard");
        }
        assert_eq!(
            history_count(&pool, &order_id).await,
            0,
            "no-op writes no history row"
        );
        // 20 genuine changes (fee only ever lowered — raising it
        // after placement is rejected, logical scan 2026-12-14),
        // each one row.
        for i in 0..SHIPPING_OVERRIDES_PER_MIN {
            let fee = 59 - i as i64;
            let out = update_order_shipping(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateShippingRequest {
                    shipping_method: None,
                    shipping_fee: Some(fee),
                }),
            )
            .await
            .unwrap();
            assert_eq!(out.data.row.shipping_fee, fee);
        }
        assert_eq!(history_count(&pool, &order_id).await, 20);
        // 21st genuine change in the minute: 429, no row, fee stays.
        assert!(matches!(
            update_order_shipping(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateShippingRequest {
                    shipping_method: None,
                    shipping_fee: Some(39),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::TooManyRequests(..)
        ));
        assert_eq!(
            history_count(&pool, &order_id).await,
            20,
            "429 writes no history row"
        );
        let fee: i64 = sqlx::query_scalar("SELECT shipping_fee FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(fee, 40, "429 leaves the stored fee untouched");
        // No-op is not charged: still succeeds with the window full.
        let out = update_order_shipping(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateShippingRequest {
                shipping_method: Some("standard".into()),
                shipping_fee: Some(40),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.data.row.shipping_fee, 40);
        assert_eq!(history_count(&pool, &order_id).await, 20);
    }

    async fn dispute_notify_count(pool: &SqlitePool, buyer_id: &str) -> i64 {
        sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id = ? AND kind = 'dispute'",
        )
        .bind(buyer_id)
        .fetch_one(pool)
        .await
        .unwrap()
    }

    #[tokio::test]
    async fn counter_offer_rate_limited_and_same_amount_skips_notify() {
        // E8 §13: re-proposing was unlimited and notified the
        // buyer every call. Now: identical pending amount skips
        // the notification; 20/min per user; the 21st 429s with
        // no offer change and no notification.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "co18@nook.test", "co18-store").await;
        let buyer_id = make_buyer(&pool, "co18-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "co18@nook.test", "seller");
        let offer = |amount: i64| {
            counter_offer_dispute(
                State(state.clone()),
                seller.clone(),
                Path(dispute_id.clone()),
                Json(CounterOfferRequest { amount }),
            )
        };
        // Normal flow: first offer notifies once.
        assert_eq!(
            offer(200).await.unwrap().data.counter_offer_amount,
            Some(200)
        );
        assert_eq!(dispute_notify_count(&pool, &buyer_id).await, 1);
        // Identical pending amount: no second notification.
        assert_eq!(
            offer(200).await.unwrap().data.counter_offer_amount,
            Some(200)
        );
        assert_eq!(
            dispute_notify_count(&pool, &buyer_id).await,
            1,
            "unchanged pending amount must not re-notify"
        );
        // Changed amount notifies again.
        assert_eq!(
            offer(201).await.unwrap().data.counter_offer_amount,
            Some(201)
        );
        assert_eq!(dispute_notify_count(&pool, &buyer_id).await, 2);
        // 17 more alternating genuine changes = 20 calls total,
        // 19 notifications (only the same-amount call skipped).
        for i in 0..17 {
            let amount = if i % 2 == 0 { 200 } else { 201 };
            let _ = offer(amount).await.unwrap();
        }
        assert_eq!(dispute_notify_count(&pool, &buyer_id).await, 19);
        // 21st call in the minute: 429, no notify, offer untouched
        // (last accepted amount was 200).
        assert!(matches!(
            offer(201).await.unwrap_err(),
            ApiError::TooManyRequests(..)
        ));
        assert_eq!(
            dispute_notify_count(&pool, &buyer_id).await,
            19,
            "429 sends no notification"
        );
        let amount: Option<i64> =
            sqlx::query_scalar("SELECT counter_offer_amount FROM disputes WHERE id = ?")
                .bind(&dispute_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(amount, Some(200), "429 leaves the offer untouched");
    }

    #[tokio::test]
    async fn counter_offer_repropose_after_reject_notifies_again() {
        // Same amount as a REJECTED offer is a genuinely new
        // pending offer, so the buyer is notified again.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "co18r@nook.test", "co18r-store").await;
        let buyer_id = make_buyer(&pool, "co18r-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "co18r@nook.test", "seller");
        let _ = counter_offer_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(CounterOfferRequest { amount: 200 }),
        )
        .await
        .unwrap();
        sqlx::query("UPDATE disputes SET counter_offer_status = 'rejected' WHERE id = ?")
            .bind(&dispute_id)
            .execute(&pool)
            .await
            .unwrap();
        let out = counter_offer_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(CounterOfferRequest { amount: 200 }),
        )
        .await
        .unwrap();
        assert_eq!(out.data.counter_offer_status.as_deref(), Some("pending"));
        assert_eq!(dispute_notify_count(&pool, &buyer_id).await, 2);
    }

    #[tokio::test]
    async fn order_status_note_capped_at_500_chars() {
        // E8 §13: note had no length cap. 501 chars → 400 with no
        // transition/history row; exactly 500 (Bangla, so chars
        // not bytes) goes through and lands in history.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "note18@nook.test", "note18-store").await;
        let buyer_id = make_buyer(&pool, "note18-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "placed").await;
        let seller = auth(&seller_id, "note18@nook.test", "seller");
        assert!(matches!(
            update_order_status(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateOrderStatusRequest {
                    status: "confirmed".into(),
                    note: Some("ক".repeat(501)),
                    courier: None,
                    tracking_number: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let status: String = sqlx::query_scalar("SELECT status FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            status, "placed",
            "over-cap note must not transition the order"
        );
        assert_eq!(history_count(&pool, &order_id).await, 0);
        let out = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "confirmed".into(),
                note: Some("ক".repeat(500)),
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.data.row.status, "confirmed");
        assert_eq!(history_count(&pool, &order_id).await, 1);
    }

    async fn make_buyer(pool: &SqlitePool, email: &str) -> String {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, 'x', 'Buyer', 'buyer')",
        )
        .bind(&id)
        .bind(email)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    async fn make_order(pool: &SqlitePool, buyer_id: &str, store_id: &str, status: &str) -> String {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, shipping_fee, shipping_method)
             VALUES (?, ?, ?, ?, ?, 500, 560, 60, 'standard')",
        )
        .bind(&id)
        .bind(buyer_id)
        .bind(store_id)
        .bind(format!("NK-{}", &id[..8]))
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    #[tokio::test]
    async fn tracking_persisted_when_marking_shipped() {
        // Slice B2 (PK-E C-19): carrier + tracking land on the order row.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "trk@nook.test", "trk-store").await;
        let buyer_id = make_buyer(&pool, "trk-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "confirmed").await;
        let seller = auth(&seller_id, "trk@nook.test", "seller");
        let shipped = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "shipped".into(),
                note: None,
                courier: Some("Pathao".into()),
                tracking_number: Some("TRK123".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(shipped.data.row.status, "shipped");
        assert_eq!(shipped.data.row.carrier.as_deref(), Some("Pathao"));
        assert_eq!(shipped.data.row.tracking_number.as_deref(), Some("TRK123"));
        assert!(shipped.data.history.iter().any(|h| h
            .note
            .as_deref()
            .unwrap_or("")
            .contains("TRK123")));
    }

    #[tokio::test]
    async fn per_order_shipping_override() {
        // Slice B2 (PK-E C-11): seller changes method/fee pre-shipment;
        // the total is recomputed; after shipment it is a 409.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "ship@nook.test", "ship-store").await;
        let buyer_id = make_buyer(&pool, "ship-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "placed").await;
        let seller = auth(&seller_id, "ship@nook.test", "seller");
        // Raising the fee above the placed ৳60 is rejected (no
        // buyer consent state exists); lowering is allowed.
        assert!(matches!(
            update_order_shipping(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateShippingRequest {
                    shipping_method: Some("express".into()),
                    shipping_fee: Some(150),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let updated = update_order_shipping(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateShippingRequest {
                shipping_method: Some("express".into()),
                shipping_fee: Some(50),
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.row.shipping_fee, 50);
        assert_eq!(updated.data.shipping_method, "express");
        assert_eq!(updated.data.row.total, 500 + 50);
        // Bad method → 400.
        assert!(matches!(
            update_order_shipping(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateShippingRequest {
                    shipping_method: Some("rocket".into()),
                    shipping_fee: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // Ship it, then the override is a 409.
        let _ = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "confirmed".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        let _ = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "shipped".into(),
                note: None,
                // 2026-12-18: shipping requires carrier+tracking.
                courier: Some("Pathao".into()),
                tracking_number: Some("TRK-SHIP-1".into()),
            }),
        )
        .await
        .unwrap();
        assert!(matches!(
            update_order_shipping(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateShippingRequest {
                    shipping_method: None,
                    shipping_fee: Some(10),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
    }

    async fn make_dispute(
        pool: &SqlitePool,
        order_id: &str,
        buyer_id: &str,
        store_id: &str,
    ) -> String {
        let id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, response_due_at)
             VALUES (?, ?, ?, ?, 'damaged', 'open', 'arrived broken', datetime('now', '+5 days'))",
        )
        .bind(&id)
        .bind(order_id)
        .bind(buyer_id)
        .bind(store_id)
        .execute(pool)
        .await
        .unwrap();
        id
    }

    #[tokio::test]
    async fn seller_counter_offer_and_messages() {
        // Slice B2 (PK-E C-22): seller proposes a counter-offer; the
        // thread is readable from the seller side too.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "co@nook.test", "co-store").await;
        let buyer_id = make_buyer(&pool, "co-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "co@nook.test", "seller");
        // Over the unrefunded total (500) → 400.
        assert!(matches!(
            counter_offer_dispute(
                State(state.clone()),
                seller.clone(),
                Path(dispute_id.clone()),
                Json(CounterOfferRequest { amount: 600 }),
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let offered = counter_offer_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(CounterOfferRequest { amount: 200 }),
        )
        .await
        .unwrap();
        assert_eq!(offered.data.counter_offer_amount, Some(200));
        assert_eq!(offered.data.counter_offer_by.as_deref(), Some("seller"));
        assert_eq!(
            offered.data.counter_offer_status.as_deref(),
            Some("pending")
        );
        assert!(offered.data.response_due_at.is_some());
        // Another store's seller → 404 (backend phase, F-03).
        let (other_id, _) = make_seller(&pool, "co2@nook.test", "co2-store").await;
        assert!(matches!(
            counter_offer_dispute(
                State(state.clone()),
                auth(&other_id, "co2@nook.test", "seller"),
                Path(dispute_id.clone()),
                Json(CounterOfferRequest { amount: 100 }),
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        // Thread readable from the seller side.
        sqlx::query(
            "INSERT INTO dispute_messages (id, dispute_id, author_role, body) VALUES (?, ?, 'buyer', 'hello')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&dispute_id)
        .execute(&pool)
        .await
        .unwrap();
        let page = dispute_messages(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Query(Pagination::default()),
        )
        .await
        .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].body, "hello");
    }

    #[tokio::test]
    async fn register_rejects_common_password_and_stores_profile() {
        // S1: "password123" is denylisted on the seller path, exactly
        // like the buyer path.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let mut req = register_req("common@nook.test", "Common Store");
        req.account.password = "password123".into();
        assert!(matches!(
            register(
                State(state.clone()),
                None,
                axum::http::HeaderMap::new(),
                Json(req)
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // S1 (profile): steps 1–2 fields round-trip onto the store.
        let mut req = register_req("prof@nook.test", "Profile Store");
        req.country = Some("Bangladesh".into());
        req.seller_type = Some("Business".into());
        req.company_name = Some("Acme Ltd".into());
        req.company_address = Some("1 Test Road, Dhaka".into());
        req.tax_number = Some("TAX-123".into());
        req.rep_name = Some("Rep Name".into());
        req.rep_id = Some("ID-1".into());
        req.brand_auth = Some(true);
        req.brand_type = Some("Both".into());
        req.categories = Some(vec!["women".into(), "home".into()]);
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(req),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.store.country.as_deref(), Some("Bangladesh"));
        assert_eq!(ok.data.store.seller_type.as_deref(), Some("Business"));
        assert_eq!(ok.data.store.company_name.as_deref(), Some("Acme Ltd"));
        assert_eq!(ok.data.store.tax_number.as_deref(), Some("TAX-123"));
        assert_eq!(ok.data.store.rep_name.as_deref(), Some("Rep Name"));
        assert!(ok.data.store.brand_auth);
        assert_eq!(ok.data.store.brand_type.as_deref(), Some("Both"));
        assert_eq!(ok.data.store.categories, vec!["women", "home"]);
    }

    #[tokio::test]
    async fn buyer_upgrades_to_seller_same_identity() {
        // Account-type model: an existing buyer joining Sell on Nook
        // keeps ONE identity; primary type becomes seller, buyer role
        // retained, store + KYC created atomically.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, 'up@nook.test', ?, 'Up Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind(crate::auth::hash_password("Str0ng-Passw0rd!").unwrap())
        .execute(&pool)
        .await
        .unwrap();
        let req = register_req("up@nook.test", "Upgrade Store");
        // Wrong password: neutral conflict, nothing created.
        let mut bad = register_req("up@nook.test", "Upgrade Store");
        bad.account.password = "Wrong-Password-9!".into();
        assert!(matches!(
            register(
                State(state.clone()),
                None,
                axum::http::HeaderMap::new(),
                Json(bad)
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(req),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.user.id, buyer_id, "same identity, no duplicate");
        assert_eq!(ok.data.user.role, "seller");
        let roles: Vec<String> =
            sqlx::query_scalar("SELECT role FROM user_roles WHERE user_id = ? ORDER BY role")
                .bind(&buyer_id)
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(roles, vec!["buyer".to_string(), "seller".to_string()]);
        let users: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = 'up@nook.test'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(users, 1);
        let kyc: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM seller_kyc WHERE store_id = ?")
            .bind(&ok.data.store.id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(kyc, 1);
    }

    #[tokio::test]
    async fn signed_in_buyer_upgrades_with_bearer_and_no_password() {
        // Signed-in upgrade: bearer token proves ownership, so the
        // form password may be empty (Google/Facebook accounts have
        // no password to re-enter). Same identity, store created.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, 'bearer@nook.test', ?, 'Bearer Buyer', 'buyer')",
        )
        .bind(&buyer_id)
        .bind(crate::auth::hash_password("Str0ng-Passw0rd!").unwrap())
        .execute(&pool)
        .await
        .unwrap();
        let token = crate::auth::encode_token(
            &buyer_id,
            "bearer@nook.test",
            "buyer",
            &state.jwt_secret,
            None,
        )
        .unwrap();
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        let mut req = register_req("bearer@nook.test", "Bearer Store");
        req.account.password = String::new();
        let ok = register(State(state.clone()), None, headers, Json(req))
            .await
            .unwrap();
        assert_eq!(ok.data.user.id, buyer_id, "same identity, no duplicate");
        assert_eq!(ok.data.user.role, "seller");
        // Empty password WITHOUT the bearer proof still fails validation.
        let mut req2 = register_req("nobody@nook.test", "Nobody Store");
        req2.account.password = String::new();
        assert!(
            register(State(state), None, axum::http::HeaderMap::new(), Json(req2))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn seller_escalate_dispute_flow() {
        // S9: open → escalated 200; repeat → 409; resolved → 409.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "esc@nook.test", "esc-store").await;
        let buyer_id = make_buyer(&pool, "esc-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "esc@nook.test", "seller");
        let escalated = escalate_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(escalated.data.status, "escalated");
        assert!(escalated.data.escalated_at.is_some());
        assert!(matches!(
            escalate_dispute(
                State(state.clone()),
                seller.clone(),
                Path(dispute_id.clone())
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Another store's seller → 404 (backend phase, F-03).
        let (other_id, _) = make_seller(&pool, "esc2@nook.test", "esc2-store").await;
        assert!(matches!(
            escalate_dispute(
                State(state.clone()),
                auth(&other_id, "esc2@nook.test", "seller"),
                Path(dispute_id.clone())
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        // Resolved disputes cannot escalate.
        let order2 = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let d2 = make_dispute(&pool, &order2, &buyer_id, &store_id).await;
        let resolved = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d2.clone()),
            Json(DisputeResolveRequest {
                resolution: "reject".into(),
                note: None,
                refund_amount: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(resolved.data.status, "resolved");
        assert!(matches!(
            escalate_dispute(State(state.clone()), seller.clone(), Path(d2.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
    }

    #[tokio::test]
    async fn seller_second_cancel_is_409() {
        // S10: a second seller cancel of an already-cancelled order is
        // a 409, matching the buyer cancel path.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "c2@nook.test", "c2-store").await;
        let buyer_id = make_buyer(&pool, "c2-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "placed").await;
        let seller = auth(&seller_id, "c2@nook.test", "seller");
        let ok = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "cancelled".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.row.status, "cancelled");
        assert!(matches!(
            update_order_status(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateOrderStatusRequest {
                    status: "cancelled".into(),
                    note: None,
                    courier: None,
                    tracking_number: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
    }

    #[tokio::test]
    async fn resolve_dispute_defaults_to_unrefunded_remainder() {
        // S9 (amended FIX2-B1 / N1): after a partial refund, a resolve
        // with no refund_amount defaults to the GOODS remainder (goods
        // 500 − already refunded 200 = 300), not the order total
        // remainder (360) — shipping is never refunded.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "rem@nook.test", "rem-store").await;
        let buyer_id = make_buyer(&pool, "rem-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        // Order goods are 500, total 560 (60 shipping); record a 200
        // partial refund first.
        sqlx::query("UPDATE orders SET refund_total = 200 WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "rem@nook.test", "seller");
        let resolved = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: None,
            }),
        )
        .await
        .unwrap();
        // Default is the 300 goods remainder, not the 360 total
        // remainder (and never the 560 full total).
        assert_eq!(resolved.data.refund_amount, Some(300));
        let refund_total: i64 = sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(refund_total, 500);
    }

    #[tokio::test]
    async fn update_product_preserves_variant_ids_on_rename() {
        // S2: a variant PATCH that renames a variant must keep its UUID
        // so a later cancel still restores that variant's stock.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "var@nook.test", "var-store").await;
        let seller = auth(&seller_id, "var@nook.test", "seller");
        let (status, created) = create_product(
            State(state.clone()),
            seller.clone(),
            Json(CreateProductRequest {
                category: "women".into(),
                sub: None,
                name: "Tee".into(),
                description: None,
                price: 500,
                original: None,
                discount: None,
                stock: Some(10),
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                attributes: None,
                variants: Some(vec![
                    VariantInput {
                        name: "Red".into(),
                        price_delta: Some(0),
                        stock: Some(5),
                        ..Default::default()
                    },
                    VariantInput {
                        name: "Blue".into(),
                        price_delta: Some(0),
                        stock: Some(5),
                        ..Default::default()
                    },
                ]),
                images: None,
                coupon: None,
                status: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        let pid = created.data.id.clone();
        let before = fetch_product_detail(&pool, &pid).await.unwrap();
        let red_id = before
            .variants
            .iter()
            .find(|v| v.name == "Red")
            .expect("Red variant")
            .id
            .clone();
        // Order FIRST (live order of events): a buyer orders Red ×2,
        // checkout decrements variant stock 5 → 3 and raises sold to 2.
        // The PATCH that follows must not sever the order item's link
        // to the variant — `order_items.variant_id` is
        // `REFERENCES product_variants(id) ON DELETE SET NULL`, so a
        // delete-all + re-insert PATCH nulled it even when the UUID was
        // re-inserted identically.
        let order_id = Uuid::new_v4().to_string();
        let buyer_id = make_buyer(&pool, "var-buyer@nook.test").await;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-VAR-1', 'placed', 500, 500)",
        )
        .bind(&order_id)
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, variant_name, variant_id, unit_price, qty, line_total)
             VALUES (?, ?, ?, 'Tee', 'Red', ?, 500, 2, 1000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(&pid)
        .bind(&red_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE product_variants SET stock = 3 WHERE id = ?")
            .bind(&red_id)
            .execute(&pool)
            .await
            .unwrap();
        // Legacy counted order: `sold` was raised by 2 and the
        // order is marked sold_counted (migration 055 backfill
        // shape), so a restore must decrement it back to 0. A
        // fresh placed order would have sold_counted = 0 and
        // never have raised `sold` at all.
        sqlx::query("UPDATE orders SET sold_counted = 1 WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE products SET sold = 2 WHERE id = ?")
            .bind(&pid)
            .execute(&pool)
            .await
            .unwrap();
        // Rename Red → Crimson, keep Blue. Both UUIDs must survive.
        let patched = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(UpdateProductRequest {
                category: None,
                sub: None,
                name: None,
                description: None,
                price: None,
                original: None,
                discount: None,
                stock: None,
                brand: None,
                choice: None,
                free_shipping: None,
                max_per_shopper: None,
                status: None,
                attributes: None,
                variants: Some(vec![
                    VariantInput {
                        name: "Crimson".into(),
                        price_delta: Some(0),
                        // Current post-order stock: the PATCH renames only,
                        // it must not reset the stock to the pre-order 5.
                        stock: Some(3),
                        ..Default::default()
                    },
                    VariantInput {
                        name: "Blue".into(),
                        price_delta: Some(0),
                        stock: Some(5),
                        ..Default::default()
                    },
                ]),
                images: None,
                ..Default::default()
            }),
        )
        .await
        .unwrap();
        let crimson = patched
            .data
            .variants
            .iter()
            .find(|v| v.name == "Crimson")
            .expect("Crimson variant");
        assert_eq!(crimson.id, red_id, "renamed variant keeps its UUID");
        // The PATCH must not have severed the order item's FK link:
        // with the old delete-all + re-insert, the DELETE fired
        // ON DELETE SET NULL and the item's variant_id became NULL.
        let linked: Option<String> =
            sqlx::query_scalar("SELECT variant_id FROM order_items WHERE order_id = ?")
                .bind(&order_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(
            linked.as_deref(),
            Some(red_id.as_str()),
            "order item still linked to the renamed variant after PATCH"
        );
        // Cancel-time restore: variant stock 3 → 5, sold 2 → 0.
        let mut tx = pool.begin().await.unwrap();
        crate::routes::orders::restore_order_stock(&mut tx, &order_id)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let variant_stock: i64 =
            sqlx::query_scalar("SELECT stock FROM product_variants WHERE id = ?")
                .bind(&red_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(variant_stock, 5, "variant stock restored after rename");
        let sold_after: i64 = sqlx::query_scalar("SELECT sold FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(sold_after, 0, "sold decremented on restore");
    }

    #[tokio::test]
    async fn seller_orders_parses_pagination_query() {
        // S8-01 (seller half): `GET /seller/orders?page=1&per_page=20`
        // used to 400 — the flattened `Pagination` could not parse the
        // query. Flat fields parse, including search/from/to.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "pg@nook.test", "pg-store").await;
        let token = seller_token(&seller_id, "pg@nook.test");
        let app = test_app(state.clone());
        for uri in [
            "/api/v1/seller/orders?page=1&per_page=20",
            "/api/v1/seller/orders?page=2&per_page=5&search=NK&from=2026-01-01&to=2026-12-31",
            "/api/v1/seller/orders",
        ] {
            let res = app
                .clone()
                .oneshot(
                    Request::builder()
                        .uri(uri)
                        .header(header::AUTHORIZATION, format!("Bearer {token}"))
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK, "GET {uri} must be 200");
        }
    }

    #[tokio::test]
    async fn upload_image_accepts_3mb_and_rejects_6mb() {
        // S2: the documented 5 MB limit was unreachable under Axum 0.7's
        // 2 MiB default body limit. A 3 MB image must reach the handler
        // (201); a 6 MB one must hit the handler's own max-5MB 400.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "big@nook.test", "big-store").await;
        let pid = make_product(&state, &seller_id, "big@nook.test").await;
        let token = seller_token(&seller_id, "big@nook.test");
        let app = test_app(state.clone());
        let boundary = "----nooktestboundary";
        // Valid PNG header + zero padding: the magic-byte check only
        // reads the prefix, so padding reaches any size.
        let mut three_mb = TINY_PNG.to_vec();
        three_mb.resize(3 * 1024 * 1024, 0);
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", &three_mb)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED, "3 MB upload must be 201");
        let mut six_mb = TINY_PNG.to_vec();
        six_mb.resize(6 * 1024 * 1024, 0);
        let res = app
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(format!("/api/v1/seller/products/{pid}/images"))
                    .header(header::AUTHORIZATION, format!("Bearer {token}"))
                    .header(
                        header::CONTENT_TYPE,
                        format!("multipart/form-data; boundary={boundary}"),
                    )
                    .body(Body::from(multipart_body(boundary, "image/png", &six_mb)))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            res.status(),
            StatusCode::BAD_REQUEST,
            "6 MB upload must be 400"
        );
        let body = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let text = String::from_utf8_lossy(&body);
        assert!(
            text.contains("max 5 MB"),
            "6 MB error must name the 5 MB limit, got: {text}"
        );
    }

    #[tokio::test]
    async fn low_stock_counts_agree_across_dashboard_products_and_inventory() {
        // Loop 5: low stock = stock 1–5 (product stock > 0 AND <= 5,
        // or any variant stock 1–5); stock 0 is out of stock, never
        // low. The dashboard count, the Products chip count, and the
        // Inventory low-stock filter total must all agree — they used
        // to disagree 58 vs 77 vs 77 because the dashboard and the
        // inventory filter had no `stock > 0` guard, so every
        // zero-stock product counted as "low stock".
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "low@nook.test", "low-store").await;
        let add_product = async |id: &str, stock: i64| {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, name, price, original, stock)
                 VALUES (?, ?, 'women', ?, 1000, 1000, ?)",
            )
            .bind(id)
            .bind(&store_id)
            .bind(format!("Product {id}"))
            .bind(stock)
            .execute(&pool)
            .await
            .unwrap();
        };
        add_product("low-3", 3).await; // low (product stock 3)
        add_product("low-5", 5).await; // low (product stock 5)
        add_product("low-var", 10).await; // low via variant stock 2
        add_product("out-0", 0).await; // out of stock, NOT low
        add_product("out-var", 0).await; // out, NOT low (variant 2 must not rescue stock 0)
        add_product("ok-10", 10).await; // neither
                                        // Loop 6: a DRAFT with stock 3 is not sellable, so it must not
                                        // count as low stock anywhere — the dashboard already required
                                        // status='active' while the chip counts and the inventory
                                        // filter did not, splitting 59 vs 58.
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, status)
             VALUES ('draft-3', ?, 'women', 'Draft Product draft-3', 1000, 1000, 3, 'draft')",
        )
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        for (vid, pid, stock) in [("v-low", "low-var", 2), ("v-out", "out-var", 2)] {
            sqlx::query(
                "INSERT INTO product_variants (id, product_id, name, price_delta, stock)
                 VALUES (?, ?, ?, 0, ?)",
            )
            .bind(vid)
            .bind(pid)
            .bind(vid)
            .bind(stock)
            .execute(&pool)
            .await
            .unwrap();
        }
        // 1. Dashboard Overview alert.
        let dash = get_dashboard(
            State(state.clone()),
            auth(&seller_id, "low@nook.test", "seller"),
        )
        .await
        .unwrap();
        assert_eq!(dash.data.low_stock_count, 3);
        // 2. Products chip counts + low_stock filter total.
        let listed = list_products(
            State(state.clone()),
            auth(&seller_id, "low@nook.test", "seller"),
            Query(Pagination::default()),
            Query(StatusFilter {
                status: Some("low_stock".into()),
                search: None,
                category: None,
                sort: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(listed.0.total, 3);
        let counts = listed.0.counts.expect("products list carries counts");
        assert_eq!(counts.low_stock, 3);
        assert_eq!(counts.out_of_stock, 2);
        // The draft low-stock product is counted as a draft, never low.
        assert_eq!(counts.draft, 1);
        assert!(
            !listed.0.items.iter().any(|p| p.id == "draft-3"),
            "draft must not appear in the low_stock filter list"
        );
        // 3. Inventory low-stock filter total + per-row flags.
        let inv = list_inventory(
            State(state.clone()),
            auth(&seller_id, "low@nook.test", "seller"),
            Query(Pagination::default()),
            Query(InventoryFilter {
                low_stock_only: Some(true),
                out_of_stock_only: None,
                q: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(inv.0.total, 3);
        assert!(inv.0.items.iter().all(|r| r.low_stock && r.stock > 0));
        assert!(
            !inv.0.items.iter().any(|r| r.product_id == "draft-3"),
            "draft must not appear in the inventory low-stock filter"
        );
        let inv_out = list_inventory(
            State(state.clone()),
            auth(&seller_id, "low@nook.test", "seller"),
            Query(Pagination::default()),
            Query(InventoryFilter {
                low_stock_only: None,
                out_of_stock_only: Some(true),
                q: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(inv_out.0.total, 2);
        assert!(inv_out.0.items.iter().all(|r| r.stock == 0 && !r.low_stock));
    }

    #[tokio::test]
    async fn inventory_search_matches_name_substring_l15() {
        // Loop 15 P2: GET /seller/inventory?q=<name> is a substring
        // match on the product name, so the Inventory tab can find one
        // product among hundreds without paging. It composes with the
        // low/out filters, and a LIKE wildcard in the query cannot
        // widen the match.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "invq@nook.test", "invq-store").await;
        for (id, name, stock) in [
            ("invq-1", "Blue Cotton Tote Bag", 10),
            ("invq-2", "Red Cotton Saree", 3),
            ("invq-3", "Blue Denim Jacket", 0),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, name, price, original, stock) \
                 VALUES (?, ?, 'women', ?, 1000, 1000, ?)",
            )
            .bind(id)
            .bind(&store_id)
            .bind(name)
            .bind(stock)
            .execute(&pool)
            .await
            .unwrap();
        }
        let search = async |q: &str| {
            list_inventory(
                State(state.clone()),
                auth(&seller_id, "invq@nook.test", "seller"),
                Query(Pagination::default()),
                Query(InventoryFilter {
                    low_stock_only: None,
                    out_of_stock_only: None,
                    q: Some(q.to_string()),
                }),
            )
            .await
            .unwrap()
            .0
        };
        let cotton = search("cotton").await;
        assert_eq!(cotton.total, 2);
        assert!(cotton.items.iter().all(|r| r.name.contains("Cotton")));
        // Case-insensitive substring.
        let blue = search("BLUE").await;
        assert_eq!(blue.total, 2);
        // No match is an honest empty page.
        assert_eq!(search("zzz-no-such").await.total, 0);
        // A literal `%` in the query must not widen the match.
        assert_eq!(search("%").await.total, 0);
        // Empty/blank q behaves like no q at all.
        let all = search("   ").await;
        assert_eq!(all.total, 3);
        // Composes with the low-stock filter: only the low cotton item.
        let low_cotton = list_inventory(
            State(state.clone()),
            auth(&seller_id, "invq@nook.test", "seller"),
            Query(Pagination::default()),
            Query(InventoryFilter {
                low_stock_only: Some(true),
                out_of_stock_only: None,
                q: Some("cotton".into()),
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(low_cotton.total, 1);
        assert_eq!(low_cotton.items[0].product_id, "invq-2");
    }

    #[tokio::test]
    async fn delete_product_removes_images_and_files_l15() {
        // Loop 15 P2: deleting a product must remove its
        // product_images rows AND its local image files — the old code
        // only set deleted=1, so GET /uploads/<file> kept serving the
        // image of a deleted product (audit orphan
        // 13e71bf6-9e2a-4599-b3a6-fb1c565b8edf.png).
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "delimg@nook.test", "delimg-store").await;
        // A real file under the uploads dir (uuid name, removed by the
        // code under test; defensively removed again at the end).
        let filename = format!("{}-l15.png", Uuid::new_v4());
        let path = std::path::Path::new(UPLOAD_DIR).join(&filename);
        // CI runs in a fresh checkout where `uploads/` may not exist yet
        // (locally it usually does, which is why this only failed in CI).
        std::fs::create_dir_all(UPLOAD_DIR).unwrap();
        std::fs::write(&path, b"fake-png").unwrap();
        let url = format!("/uploads/{filename}");
        let product_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, image_path) \
             VALUES (?, ?, 'women', 'Delete Me Tote', 500, 500, 5, ?)",
        )
        .bind(&product_id)
        .bind(&store_id)
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, 0)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&product_id)
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
        let res = delete_product(
            State(state.clone()),
            auth(&seller_id, "delimg@nook.test", "seller"),
            Path(product_id.clone()),
        )
        .await
        .unwrap();
        assert!(res.0.data["deleted"].as_bool().unwrap());
        let deleted: i64 = sqlx::query_scalar("SELECT deleted FROM products WHERE id = ?")
            .bind(&product_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(deleted, 1);
        let rows_left: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_images WHERE product_id = ?")
                .bind(&product_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(rows_left, 0, "product_images rows must go with the product");
        assert!(!path.exists(), "local image file must be removed");
        std::fs::remove_file(&path).ok();
    }

    #[tokio::test]
    async fn seller_cannot_delete_hero_ad_image_batch_c() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "herodel@nook.test", "herodel-store").await;
        let filename = format!("ad-{}-batchc.png", Uuid::new_v4());
        let path = std::path::Path::new(UPLOAD_DIR).join(&filename);
        std::fs::create_dir_all(UPLOAD_DIR).unwrap();
        std::fs::write(&path, b"hero-png").unwrap();
        let url = format!("/uploads/{filename}");
        sqlx::query(
            "INSERT INTO hero_ads (id, advertiser, title, image_url, status, created_at, updated_at) \
             VALUES ('hero-batch-c', 'Adv', 'T', ?, 'active', 0, 0)",
        )
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
        // Ownership guard rejects referencing the hero image.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        let err = check_image_urls_owned(&mut tx, &store_id, std::slice::from_ref(&url))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        tx.rollback().await.unwrap();
        // Even a pre-guard row referencing it cannot delete the
        // file by deleting the product.
        let product_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, image_path) \
             VALUES (?, ?, 'women', 'Hero Thief', 500, 500, 5, ?)",
        )
        .bind(&product_id)
        .bind(&store_id)
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, 0)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&product_id)
        .bind(&url)
        .execute(&pool)
        .await
        .unwrap();
        delete_product(
            State(state),
            auth(&seller_id, "herodel@nook.test", "seller"),
            Path(product_id),
        )
        .await
        .unwrap();
        assert!(path.exists(), "hero image file must survive seller delete");
        std::fs::remove_file(&path).ok();
    }

    // --- Seller reviews + Q&A (Loop 9, K1) ---------------------------

    /// Insert a review row directly (test DB only). `user_id = None`
    /// mimics a seeded catalogue review (reviewer_name shown, never
    /// verified); `Some(buyer)` ties it to a real user.
    /// Test-only seeding helper: one flat parameter list reads clearer
    /// at the three call sites than a one-off struct.
    #[allow(clippy::too_many_arguments)]
    async fn insert_review(
        pool: &SqlitePool,
        id: &str,
        product_id: &str,
        user_id: Option<&str>,
        reviewer_name: &str,
        rating: i64,
        title: &str,
        created_at: &str,
    ) {
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body, created_at) \
             VALUES (?, ?, ?, ?, ?, ?, 'body', ?)",
        )
        .bind(id)
        .bind(product_id)
        .bind(user_id)
        .bind(reviewer_name)
        .bind(rating)
        .bind(title)
        .bind(created_at)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn insert_qa(
        pool: &SqlitePool,
        id: &str,
        product_id: &str,
        user_id: Option<&str>,
        question: &str,
        answer: Option<&str>,
        created_at: &str,
    ) {
        sqlx::query(
            "INSERT INTO product_qa (id, product_id, user_id, question, answer, created_at) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(id)
        .bind(product_id)
        .bind(user_id)
        .bind(question)
        .bind(answer)
        .bind(created_at)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn seller_reviews_scoped_with_rating_summary() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (a_id, a_store) = make_seller(&pool, "ra@nook.test", "ra-store").await;
        let (b_id, _b_store) = make_seller(&pool, "rb@nook.test", "rb-store").await;
        let a_product = make_product(&state, &a_id, "ra@nook.test").await;
        let b_product = make_product(&state, &b_id, "rb@nook.test").await;
        // A verified 5★ from a real buyer with a completed order, plus
        // an unverified seeded-style 4★; B's 1★ must never leak into A.
        let buyer_id = make_buyer(&pool, "ra-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &a_store, "completed").await;
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES (?, ?, ?, 'item', 100, 1, 100)",
        )
        .bind(format!("oi-{order_id}"))
        .bind(&order_id)
        .bind(&a_product)
        .execute(&pool)
        .await
        .unwrap();
        insert_review(
            &pool,
            "r-a1",
            &a_product,
            Some(&buyer_id),
            "Buyer",
            5,
            "Great",
            "2026-01-02 10:00:00",
        )
        .await;
        insert_review(
            &pool,
            "r-a2",
            &a_product,
            None,
            "Seeded Sam",
            4,
            "Good",
            "2026-01-01 10:00:00",
        )
        .await;
        insert_review(
            &pool,
            "r-b1",
            &b_product,
            None,
            "Other Sam",
            1,
            "Bad",
            "2026-01-03 10:00:00",
        )
        .await;

        let res = list_seller_reviews(
            State(state.clone()),
            auth(&a_id, "ra@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(res.total, 2);
        assert_eq!(res.review_count, 2);
        assert_eq!(res.store_rating, Some(4.5));
        assert_eq!(res.reviews.len(), 2);
        // Newest first.
        assert_eq!(res.reviews[0].id, "r-a1");
        assert_eq!(res.reviews[0].buyer_name, "Buyer");
        assert!(res.reviews[0].verified_purchase);
        assert_eq!(res.reviews[1].id, "r-a2");
        assert_eq!(res.reviews[1].buyer_name, "Seeded Sam");
        assert!(!res.reviews[1].verified_purchase);
        assert!(res.reviews.iter().all(|r| r.product_id == a_product));

        // Pagination: per_page=1 still reports the full total.
        let page1 = list_seller_reviews(
            State(state.clone()),
            auth(&a_id, "ra@nook.test", "seller"),
            Query(Pagination {
                page: 1,
                per_page: 1,
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page1.total, 2);
        assert_eq!(page1.reviews.len(), 1);
        assert_eq!(page1.reviews[0].id, "r-a1");

        // B sees only their own 1★ review.
        let b_res = list_seller_reviews(
            State(state.clone()),
            auth(&b_id, "rb@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(b_res.total, 1);
        assert_eq!(b_res.store_rating, Some(1.0));
        assert_eq!(b_res.reviews[0].id, "r-b1");
    }

    #[tokio::test]
    async fn seller_reviews_empty_store_returns_null_rating() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "re@nook.test", "re-store").await;
        let res = list_seller_reviews(
            State(state.clone()),
            auth(&seller_id, "re@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(res.total, 0);
        assert_eq!(res.review_count, 0);
        assert_eq!(res.store_rating, None);
        assert!(res.reviews.is_empty());
    }

    #[tokio::test]
    async fn seller_reviews_rejects_non_seller_and_storeless_seller() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let buyer_id = make_buyer(&pool, "rn-buyer@nook.test").await;
        let err = list_seller_reviews(
            State(state.clone()),
            auth(&buyer_id, "rn-buyer@nook.test", "buyer"),
            Query(Pagination::default()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        // A seller with no store gets 404, not another seller's data.
        let (seller_id, _) = make_seller(&pool, "rn@nook.test", "rn-store").await;
        sqlx::query("DELETE FROM stores WHERE id = 'rn-store'")
            .execute(&pool)
            .await
            .unwrap();
        let err = list_seller_reviews(
            State(state.clone()),
            auth(&seller_id, "rn@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
    }

    #[tokio::test]
    async fn seller_qa_scoped_with_asker_names() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (a_id, _) = make_seller(&pool, "qa@nook.test", "qa-store").await;
        let (b_id, _) = make_seller(&pool, "qb@nook.test", "qb-store").await;
        let a_product = make_product(&state, &a_id, "qa@nook.test").await;
        let b_product = make_product(&state, &b_id, "qb@nook.test").await;
        let buyer_id = make_buyer(&pool, "qa-buyer@nook.test").await;
        insert_qa(
            &pool,
            "q-a1",
            &a_product,
            Some(&buyer_id),
            "True to size?",
            Some("Yes, runs true."),
            "2026-01-02 10:00:00",
        )
        .await;
        // Pre-migration-020 style row: no asker recorded.
        insert_qa(
            &pool,
            "q-a2",
            &a_product,
            None,
            "Delivery to Dhaka?",
            None,
            "2026-01-01 10:00:00",
        )
        .await;
        insert_qa(
            &pool,
            "q-b1",
            &b_product,
            Some(&buyer_id),
            "Other store question?",
            None,
            "2026-01-03 10:00:00",
        )
        .await;

        let res = list_seller_qa(
            State(state.clone()),
            auth(&a_id, "qa@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(res.total, 2);
        assert_eq!(res.questions.len(), 2);
        assert_eq!(res.questions[0].id, "q-a1");
        assert_eq!(res.questions[0].asker_name, "Buyer");
        assert_eq!(res.questions[0].answer.as_deref(), Some("Yes, runs true."));
        assert_eq!(res.questions[1].id, "q-a2");
        assert_eq!(res.questions[1].asker_name, "A buyer");
        assert_eq!(res.questions[1].answer, None);
        assert!(res.questions.iter().all(|q| q.product_id == a_product));

        // B sees only their own question.
        let b_res = list_seller_qa(
            State(state.clone()),
            auth(&b_id, "qb@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(b_res.total, 1);
        assert_eq!(b_res.questions[0].id, "q-b1");
    }

    #[tokio::test]
    async fn seller_qa_empty_store_returns_empty() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _) = make_seller(&pool, "qe@nook.test", "qe-store").await;
        let res = list_seller_qa(
            State(state.clone()),
            auth(&seller_id, "qe@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(res.total, 0);
        assert!(res.questions.is_empty());
    }

    #[tokio::test]
    async fn list_returns_only_return_type_disputes_for_own_store() {
        // Loop 16 R2 P2: GET /seller/returns lists the seller's
        // return-type disputes (a return request IS a dispute of type
        // `return`); refund/damaged disputes stay on the Disputes tab
        // and another store's returns never leak.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_a, store_a) = make_seller(&pool, "ra@nook.test", "ra-store").await;
        let (seller_b, store_b) = make_seller(&pool, "rb@nook.test", "rb-store").await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES ('buyer-r', 'rbuyer@nook.test', 'x', 'R Buyer', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) VALUES \
             ('o-ra', 'buyer-r', ?, 'NK-R1', 'delivered', 380, 380), \
             ('o-ra2', 'buyer-r', ?, 'NK-R3', 'delivered', 200, 200), \
             ('o-rb', 'buyer-r', ?, 'NK-R2', 'delivered', 100, 100)",
        )
        .bind(&store_a)
        .bind(&store_a)
        .bind(&store_b)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason) VALUES \
             ('d-ret', 'o-ra', 'buyer-r', ?, 'return', 'open', 'wrong size'), \
             ('d-ref', 'o-ra2', 'buyer-r', ?, 'refund', 'open', 'never arrived'), \
             ('d-ret2', 'o-ra', 'buyer-r', ?, 'return', 'resolved', 'damaged in transit'), \
             ('d-other', 'o-rb', 'buyer-r', ?, 'return', 'open', 'other store return')",
        )
        .bind(&store_a)
        .bind(&store_a)
        .bind(&store_a)
        .bind(&store_b)
        .execute(&pool)
        .await
        .unwrap();
        let mine = list_returns(
            State(state.clone()),
            auth(&seller_a, "ra@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(mine.total, 2, "only the own store's return disputes");
        assert!(mine.items.iter().all(|d| d.dispute_type == "return"));
        assert!(mine.items.iter().any(|d| d.id == "d-ret"));
        assert!(mine.items.iter().any(|d| d.id == "d-ret2"));
        assert_eq!(
            mine.items
                .iter()
                .find(|d| d.id == "d-ret")
                .unwrap()
                .order_number
                .as_deref(),
            Some("NK-R1")
        );
        assert_eq!(
            mine.items
                .iter()
                .find(|d| d.id == "d-ret")
                .unwrap()
                .buyer_name
                .as_deref(),
            Some("R Buyer")
        );
        // The other store sees only its own return.
        let theirs = list_returns(
            State(state.clone()),
            auth(&seller_b, "rb@nook.test", "seller"),
            Query(Pagination::default()),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(theirs.total, 1);
        assert_eq!(theirs.items[0].id, "d-other");
        // A buyer gets 403, a seller with no store gets 404.
        assert!(matches!(
            list_returns(
                State(state.clone()),
                auth("buyer-r", "rbuyer@nook.test", "buyer"),
                Query(Pagination::default()),
            )
            .await
            .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        let (nobody, _) = (Uuid::new_v4().to_string(), ());
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, 'nostore@nook.test', 'x', 'No Store', 'seller')",
        )
        .bind(&nobody)
        .execute(&pool)
        .await
        .unwrap();
        assert!(matches!(
            list_returns(
                State(state.clone()),
                auth(&nobody, "nostore@nook.test", "seller"),
                Query(Pagination::default()),
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
    }

    // -----------------------------------------------------------------
    // Council Loop 17 (BE-C, E8 §12): creation-spam caps. Store
    // slugs are unique to these tests because the rate limiter is
    // process-global and make_seller uses the slug as the store id.
    // -----------------------------------------------------------------

    #[tokio::test]
    async fn seller_dispute_reply_length_and_rate_caps_l17() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "bec17r@nook.test", "bec17-reply").await;
        let buyer_id = make_buyer(&pool, "bec17r-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        let dispute_id = make_dispute(&pool, &order_id, &buyer_id, &store_id).await;
        let seller = auth(&seller_id, "bec17r@nook.test", "seller");
        let reply = |message: String| {
            reply_dispute(
                State(state.clone()),
                seller.clone(),
                Path(dispute_id.clone()),
                Json(DisputeReplyRequest { message }),
            )
        };
        // 2001 chars -> 400, and nothing is written or notified.
        let err = reply("x".repeat(2001)).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("max 2000 chars"));
        // Exactly 2000 Bangla chars (~6000 bytes) is inside the cap:
        // chars are counted, not bytes, mirroring the buyer side.
        let _ = reply("ক".repeat(2000)).await.unwrap();
        // 19 more replies reach the 20/min cap exactly.
        for i in 0..19 {
            let _ = reply(format!("reply {i}")).await.unwrap();
        }
        // The 21st is a clean 429: no message row, no append to the
        // legacy seller_reply, no buyer notification.
        let err = reply("one too many".into()).await.unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let messages: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM dispute_messages WHERE dispute_id = ? AND author_role = 'seller'",
        )
        .bind(&dispute_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(messages, 20);
        let legacy: Option<String> =
            sqlx::query_scalar("SELECT seller_reply FROM disputes WHERE id = ?")
                .bind(&dispute_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert!(!legacy.unwrap_or_default().contains("one too many"));
        let notifs: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id = ? AND kind = 'dispute'",
        )
        .bind(&buyer_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(notifs, 20);
    }

    #[tokio::test]
    async fn seller_product_create_rate_counted_per_product_l17() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        // Normal use: single + small bulk on a fresh store pass.
        let (ok_id, _) = make_seller(&pool, "bec17p2@nook.test", "bec17-prod-ok").await;
        let ok_seller = auth(&ok_id, "bec17p2@nook.test", "seller");
        let _ = create_product(
            State(state.clone()),
            ok_seller.clone(),
            Json(product_req(Some("draft"))),
        )
        .await
        .unwrap();
        let bulk = bulk_products(
            State(state.clone()),
            ok_seller.clone(),
            Json(BulkProductsRequest {
                products: vec![product_req(Some("draft")), product_req(Some("draft"))],
            }),
        )
        .await
        .unwrap();
        assert_eq!(bulk.data.created.len(), 2);

        // Near the ceiling: charge the window to limit-2 directly
        // (creating 1998 real products would only test insert
        // speed), then prove the counting is per product.
        let (seller_id, store_id) = make_seller(&pool, "bec17p@nook.test", "bec17-prod").await;
        let seller = auth(&seller_id, "bec17p@nook.test", "seller");
        check_rate_window_n(
            "seller-product-create",
            &store_id,
            PRODUCT_CREATES_PER_DAY,
            std::time::Duration::from_secs(24 * 3600),
            PRODUCT_CREATES_PER_DAY - 2,
        )
        .unwrap();
        // A bulk of 3 would cross the ceiling: 429 pre-flight and
        // ZERO inserted (bulk is per-item, not atomic, so this
        // check is the only thing preventing a partial flood). If
        // bulk counted as 1 request, this would wrongly pass.
        let err = bulk_products(
            State(state.clone()),
            seller.clone(),
            Json(BulkProductsRequest {
                products: vec![
                    product_req(Some("draft")),
                    product_req(Some("draft")),
                    product_req(Some("draft")),
                ],
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 0, "over-limit bulk must insert nothing");
        // The blocked bulk burned no headroom: the 2 that fit pass.
        let bulk = bulk_products(
            State(state.clone()),
            seller.clone(),
            Json(BulkProductsRequest {
                products: vec![product_req(Some("draft")), product_req(Some("draft"))],
            }),
        )
        .await
        .unwrap();
        assert_eq!(bulk.data.created.len(), 2);
        // At the ceiling, single create and bulk alike are 429 and
        // insert nothing more.
        let err = create_product(
            State(state.clone()),
            seller.clone(),
            Json(product_req(Some("draft"))),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let err = bulk_products(
            State(state.clone()),
            seller.clone(),
            Json(BulkProductsRequest {
                products: vec![product_req(Some("draft"))],
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(count, 2);
    }

    #[tokio::test]
    async fn seller_coupon_create_rate_cap_l17() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "bec17c@nook.test", "bec17-coupon").await;
        let seller = auth(&seller_id, "bec17c@nook.test", "seller");
        let coupon = |code: String| {
            create_coupon(
                State(state.clone()),
                seller.clone(),
                Json(CreateCouponRequest {
                    code,
                    kind: "percent".into(),
                    percent: Some(10),
                    off: Some(0),
                    min_spend: Some(0),
                    scope: "store".into(),
                    product_id: None,
                    max_discount: None,
                    expires_at: None,
                    is_select: None,
                }),
            )
        };
        for i in 0..COUPON_CREATES_PER_DAY {
            let _ = coupon(format!("BEC17-{i:02}")).await.unwrap();
        }
        // The 21st in the window is a clean 429 and squats no code.
        let err = coupon("BEC17-OVER".into()).await.unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_coupons WHERE store_id = ?")
                .bind(&store_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, i64::from(COUPON_CREATES_PER_DAY));
        // Uniqueness behaviour is unchanged even with the window
        // exhausted: a duplicate code still 409s, not 429.
        let err = coupon("bec17-00".into()).await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn seller_write_churn_caps_l19() {
        // Loop 19 (E8 §15): inventory + product PATCH share the
        // 60/min per-store heavy-write bucket; store PATCH draws on
        // the separate 120/min per-user write-churn bucket; another
        // store is unaffected throughout.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, _store_id) = make_seller(&pool, "be2churn@nook.test", "be2-churn").await;
        let seller = auth(&seller_id, "be2churn@nook.test", "seller");
        let pid = make_product(&state, &seller_id, "be2churn@nook.test").await;
        let inventory = |stock: i64| {
            update_inventory(
                State(state.clone()),
                seller.clone(),
                Path(pid.clone()),
                Json(UpdateStockRequest {
                    stock: Some(stock),
                    variant_id: None,
                }),
            )
        };
        // The full heavy-write allowance passes.
        for _ in 0..crate::ratelimit::limits::SELLER_HEAVY_WRITE_PER_MIN {
            let _ = inventory(10).await.unwrap();
        }
        // The next inventory PATCH is a clean 429 and writes nothing.
        let err = inventory(99).await.unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 10);
        // Product PATCH shares the exhausted bucket.
        let err = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(serde_json::from_value(json!({ "price": 1500 })).unwrap()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        // Store PATCH is a different bucket: full write-churn
        // allowance passes, then 429.
        let store_patch = || {
            update_store(
                State(state.clone()),
                seller.clone(),
                Json(serde_json::from_value(json!({})).unwrap()),
            )
        };
        for _ in 0..crate::ratelimit::limits::WRITE_CHURN_PER_MIN {
            let _ = store_patch().await.unwrap();
        }
        let err = store_patch().await.unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        // Another seller/store is unaffected by either bucket.
        let (other_id, _other_store) =
            make_seller(&pool, "be2churn2@nook.test", "be2-churn-2").await;
        let other_pid = make_product(&state, &other_id, "be2churn2@nook.test").await;
        let _ = update_inventory(
            State(state.clone()),
            auth(&other_id, "be2churn2@nook.test", "seller"),
            Path(other_pid),
            Json(UpdateStockRequest {
                stock: Some(5),
                variant_id: None,
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn withdrawal_pending_count_cap_l17() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "bec17w@nook.test", "bec17-withdraw").await;
        let buyer_id = make_buyer(&pool, "bec17w-buyer@nook.test").await;
        // Completed ৳10,000 order -> ৳9,500 available, so the cap
        // (not the balance) is what stops the splitting below.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total)
             VALUES (?, ?, ?, 'NK-BEC17', 'completed', 10000, 10000)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        let seller = auth(&seller_id, "bec17w@nook.test", "seller");
        let split = |amount: i64| {
            withdraw(
                State(state.clone()),
                seller.clone(),
                Json(WithdrawRequest {
                    amount,
                    method: Some("bKash".into()),
                }),
            )
        };
        // ৳1 splits up to the pending cap pass (no invented minimum).
        let mut first_id = String::new();
        for i in 0..MAX_PENDING_WITHDRAWALS {
            let w = split(1).await.unwrap();
            if i == 0 {
                first_id = w.data["withdrawal"]["id"].as_str().unwrap().to_string();
            }
        }
        // The next split is a clean 409: no row, no notification.
        let err = split(1).await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("pending withdrawals"));
        let pending: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM seller_withdrawals WHERE store_id = ? AND status = 'pending'",
        )
        .bind(&store_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pending, MAX_PENDING_WITHDRAWALS);
        let notifs: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id = ? AND kind = 'payout'",
        )
        .bind(&seller_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(notifs, MAX_PENDING_WITHDRAWALS);
        // Cancelling one frees a slot immediately.
        let _ = cancel_withdrawal(State(state.clone()), seller.clone(), Path(first_id))
            .await
            .unwrap();
        let _ = split(1).await.unwrap();
    }

    // --- Logical scan 2026-12-14 seller batch ---------------------------

    fn blank_update_store() -> UpdateStoreRequest {
        UpdateStoreRequest {
            name: None,
            description: None,
            phone: None,
            address: None,
            slug: None,
            payout_method: None,
            payout_account: None,
            country: None,
            seller_type: None,
            company_name: None,
            company_address: None,
            tax_number: None,
            rep_name: None,
            rep_id: None,
            brand_auth: None,
            brand_type: None,
            categories: None,
            since: None,
            current_password: None,
        }
    }

    fn blank_update_product() -> UpdateProductRequest {
        UpdateProductRequest {
            category: None,
            sub: None,
            name: None,
            description: None,
            price: None,
            original: None,
            discount: None,
            stock: None,
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: None,
            status: None,
            attributes: None,
            variants: None,
            images: None,
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn wash_self_order_no_credit_dispute_hold_and_withdraw_gates() {
        // P1-2/P1-6/P1-8: a completed self-purchase earns no
        // balance; a real delivered+completed order does, minus
        // the open-dispute hold; withdrawal needs KYC + destination
        // on file, refuses method override, snapshots destination.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "wash@nook.test", "wash-store").await;
        let buyer_id = make_buyer(&pool, "wash-buyer@nook.test").await;
        for (oid, uid, num) in [
            ("wash-self", seller_id.as_str(), "NK-W1"),
            ("wash-real", buyer_id.as_str(), "NK-W2"),
        ] {
            sqlx::query(
                "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
                 VALUES (?, ?, ?, ?, 'completed', 1000, 1000)",
            )
            .bind(oid).bind(uid).bind(&store_id).bind(num)
            .execute(&pool).await.unwrap();
            sqlx::query(
                "INSERT INTO order_status_history (id, order_id, status) VALUES (?, ?, 'delivered')",
            )
            .bind(Uuid::new_v4().to_string()).bind(oid)
            .execute(&pool).await.unwrap();
        }
        let seller = auth(&seller_id, "wash@nook.test", "seller");
        let fin = get_finances(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(
            fin.data.available_balance, 950,
            "only the real order credits"
        );
        assert_eq!(fin.data.per_order.len(), 1);
        // Withdraw before KYC/destination: forbidden.
        assert!(matches!(
            withdraw(
                State(state.clone()),
                seller.clone(),
                Json(WithdrawRequest {
                    amount: 100,
                    method: None
                })
            )
            .await
            .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        credit_ready(&pool, &store_id).await;
        // Method override refused.
        assert!(matches!(
            withdraw(
                State(state.clone()),
                seller.clone(),
                Json(WithdrawRequest {
                    amount: 100,
                    method: Some("Nagad".into())
                })
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // Open dispute holds the whole net.
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason) \
             VALUES ('d-wash', 'wash-real', ?, ?, 'damaged', 'open', 'broken')",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let fin = get_finances(State(state.clone()), seller.clone())
            .await
            .unwrap();
        assert_eq!(fin.data.available_balance, 0, "disputed amount held");
        sqlx::query("UPDATE disputes SET status = 'resolved' WHERE id = 'd-wash'")
            .execute(&pool)
            .await
            .unwrap();
        // Withdrawal lands; destination snapshot in audit log.
        let w = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 950,
                method: None,
            }),
        )
        .await
        .unwrap();
        let wid = w.data["withdrawal"]["id"].as_str().unwrap().to_string();
        let snap: String = sqlx::query_scalar(
            "SELECT after_status FROM admin_audit_log \
             WHERE action = 'seller_withdrawal_request' AND target_id = ?",
        )
        .bind(&wid)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert!(
            snap.contains("01712345678") && snap.contains("bKash"),
            "{snap}"
        );
        // Destination change cancels the pending withdrawal (P1-6).
        let mut change = blank_update_store();
        change.payout_account = Some("01812345678".into());
        change.current_password = Some("password123".into());
        let _ = update_store(State(state), seller, Json(change))
            .await
            .unwrap();
        let status: String =
            sqlx::query_scalar("SELECT status FROM seller_withdrawals WHERE id = ?")
                .bind(&wid)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "cancelled");
    }

    #[tokio::test]
    async fn seller_register_upgrade_password_guessing_limited_per_email() {
        // P1-10: wrong-password upgrade attempts against an
        // existing account are capped per email (5/15min) across
        // IPs — the 6th is 429 even though each is a fresh call.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES (?, 'victim@nook.test', ?, 'Victim', 'buyer')",
        )
        .bind(&buyer_id)
        .bind(hash_password("correct-password-1").unwrap())
        .execute(&pool)
        .await
        .unwrap();
        for i in 0..5 {
            let mut req = register_req("victim@nook.test", "Guess Store");
            req.account.password = format!("wrong-password-{i}");
            let err = register(
                State(state.clone()),
                None,
                axum::http::HeaderMap::new(),
                Json(req),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::Conflict(_)), "attempt {i}: {err}");
        }
        let mut req = register_req("victim@nook.test", "Guess Store");
        req.account.password = "correct-password-1".into();
        let err = register(State(state), None, axum::http::HeaderMap::new(), Json(req))
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::TooManyRequests(..)),
            "6th attempt must be rate-limited, got {err}"
        );
    }

    #[tokio::test]
    async fn payout_change_requires_password_and_audits_and_alerts() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        // make_seller's password is "password123".
        let (seller_id, store_id) = make_seller(&pool, "pay@nook.test", "pay-store").await;
        sqlx::query(
            "UPDATE stores SET payout_method = 'bKash', payout_account = '01712345678' WHERE id = ?",
        )
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let seller = auth(&seller_id, "pay@nook.test", "seller");
        let change = |pw: Option<&str>| {
            let mut req = blank_update_store();
            req.payout_account = Some("01812345678".into());
            req.current_password = pw.map(str::to_string);
            update_store(State(state.clone()), seller.clone(), Json(req))
        };
        // No password / wrong password: 401, destination untouched.
        assert!(matches!(
            change(None).await.unwrap_err(),
            ApiError::Unauthorized(_)
        ));
        assert!(matches!(
            change(Some("wrong-password")).await.unwrap_err(),
            ApiError::Unauthorized(_)
        ));
        let account: Option<String> =
            sqlx::query_scalar("SELECT payout_account FROM stores WHERE id = ?")
                .bind(&store_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(account.as_deref(), Some("01712345678"));
        // Correct password: change lands, audit row + owner alert.
        let ok = change(Some("password123")).await.unwrap();
        assert_eq!(ok.data.payout_account.as_deref(), Some("01812345678"));
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log \
             WHERE action = 'payout_destination_change' AND target_id = ?",
        )
        .bind(&store_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(audits, 1);
        let alerts: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id = ? AND kind = 'payout'",
        )
        .bind(&seller_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(alerts, 1);
        // Echoing the current destination is not a change: no
        // step-up, no second audit row.
        let mut echo = blank_update_store();
        echo.payout_method = Some("bKash".into());
        echo.payout_account = Some("01812345678".into());
        let _ = update_store(State(state.clone()), seller.clone(), Json(echo))
            .await
            .unwrap();
        // Social-linked account (P1-7): no bypass — without a
        // verified current password the change is refused (a
        // social-only seller sets one via /auth/set-password
        // first), destination untouched, no audit row.
        sqlx::query(
            "INSERT INTO user_identities (id, user_id, provider, provider_user_id) \
             VALUES (?, ?, 'google', 'g-1')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&seller_id)
        .execute(&pool)
        .await
        .unwrap();
        let mut social = blank_update_store();
        social.payout_account = Some("01912345678".into());
        assert!(matches!(
            update_store(State(state.clone()), seller.clone(), Json(social))
                .await
                .unwrap_err(),
            ApiError::Unauthorized(_)
        ));
        let account: Option<String> =
            sqlx::query_scalar("SELECT payout_account FROM stores WHERE id = ?")
                .bind(&store_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(account.as_deref(), Some("01812345678"));
        // With the account password it still works for a
        // social-LINKED (password-set) account.
        let mut social_pw = blank_update_store();
        social_pw.payout_account = Some("01912345678".into());
        social_pw.current_password = Some("password123".into());
        let _ = update_store(State(state), seller, Json(social_pw))
            .await
            .unwrap();
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log \
             WHERE action = 'payout_destination_change' AND target_id = ?",
        )
        .bind(&store_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(audits, 2, "echo wrote none, social change wrote one");
    }

    #[tokio::test]
    async fn moderation_rejected_product_cannot_republish_until_admin_approves() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "mod@nook.test", "mod-store").await;
        approve_kyc(&pool, &store_id).await;
        let seller = auth(&seller_id, "mod@nook.test", "seller");
        let pid = make_product(&state, &seller_id, "mod@nook.test").await;
        // Admin reject exactly as admin.rs writes it: draft +
        // moderation record.
        sqlx::query(
            "UPDATE products SET status = 'draft', moderation_reason = 'blurry photos', \
             moderated_at = datetime('now'), moderated_by = 'admin-1' WHERE id = ?",
        )
        .bind(&pid)
        .execute(&pool)
        .await
        .unwrap();
        // Editing the held product is allowed...
        let mut edit = blank_update_product();
        edit.name = Some("Fixed Kurta".into());
        let _ = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(edit),
        )
        .await
        .unwrap();
        // ...republishing it is not.
        let mut publish = blank_update_product();
        publish.status = Some("active".into());
        assert!(matches!(
            update_product(
                State(state.clone()),
                seller.clone(),
                Path(pid.clone()),
                Json(publish)
            )
            .await
            .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        // Admin approves (draft->active); seller may then
        // unpublish and republish freely (voluntary draft clears
        // the moderation record, so no stale hold).
        sqlx::query(
            "UPDATE products SET status = 'active', moderation_reason = 'ok', \
             moderated_at = datetime('now'), hidden_by_suspension = 0 WHERE id = ?",
        )
        .bind(&pid)
        .execute(&pool)
        .await
        .unwrap();
        let mut unpublish = blank_update_product();
        unpublish.status = Some("draft".into());
        let _ = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(unpublish),
        )
        .await
        .unwrap();
        let mut publish = blank_update_product();
        publish.status = Some("active".into());
        let ok = update_product(State(state), seller, Path(pid), Json(publish))
            .await
            .unwrap();
        assert_eq!(ok.data.row.status, "active");
    }

    #[tokio::test]
    async fn kyc_rejection_and_revocation_unpublish_live_products() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "kycx@nook.test", "kycx-store").await;
        approve_kyc(&pool, &store_id).await;
        let pid = make_product(&state, &seller_id, "kycx@nook.test").await;
        let status: String = sqlx::query_scalar("SELECT status FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(status, "active");
        let admin_id = make_admin(&pool, "kycx-admin@nook.test").await;
        let admin = auth(&admin_id, "kycx-admin@nook.test", "admin");
        // Revoking approved KYC (reject from approved) unpublishes.
        let rejected = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "reject".into(),
                reason: Some("documents do not match".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(rejected.data.status, "rejected");
        let status: String = sqlx::query_scalar("SELECT status FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(status, "draft", "KYC revocation unpublishes live products");
        // Re-approve (direct helper), republish, reject again from
        // approved: same unpublish, no irrevocable approval.
        approve_kyc(&pool, &store_id).await;
        sqlx::query("UPDATE products SET status = 'active' WHERE id = ?")
            .bind(&pid)
            .execute(&pool)
            .await
            .unwrap();
        let _ = review_kyc_admin(
            State(state),
            admin,
            Path(store_id),
            None,
            Json(KycReviewRequest {
                decision: "reject".into(),
                reason: Some("revoked again".into()),
            }),
        )
        .await
        .unwrap();
        let status: String = sqlx::query_scalar("SELECT status FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(status, "draft");
    }

    #[tokio::test]
    async fn buyer_upgrade_token_carries_real_token_version() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let buyer_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role, token_version) \
             VALUES (?, 'ver@nook.test', ?, 'Ver Buyer', 'buyer', 3)",
        )
        .bind(&buyer_id)
        .bind(crate::auth::hash_password("Str0ng-Passw0rd!").unwrap())
        .execute(&pool)
        .await
        .unwrap();
        let ok = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("ver@nook.test", "Ver Store")),
        )
        .await
        .unwrap();
        let claims = decode_token(&ok.data.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.ver, 3, "upgraded token must not be dead ver:0");
        // A revoked bearer (ver 0 against live ver 2) no longer
        // proves ownership for a passwordless upgrade.
        let buyer2 = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role, token_version) \
             VALUES (?, 'ver2@nook.test', ?, 'Ver2', 'buyer', 2)",
        )
        .bind(&buyer2)
        .bind(crate::auth::hash_password("Str0ng-Passw0rd!").unwrap())
        .execute(&pool)
        .await
        .unwrap();
        let stale =
            crate::auth::encode_token(&buyer2, "ver2@nook.test", "buyer", &state.jwt_secret, None)
                .unwrap();
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            axum::http::header::AUTHORIZATION,
            format!("Bearer {stale}").parse().unwrap(),
        );
        let mut req = register_req("ver2@nook.test", "Ver2 Store");
        req.account.password = String::new();
        assert!(
            register(State(state), None, headers, Json(req))
                .await
                .is_err(),
            "revoked token must not prove ownership"
        );
    }

    #[tokio::test]
    async fn update_product_explicit_clears_and_wrong_sub_dropped() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        for (id, parent) in [("women-tops", Some("women")), ("electronics", None)] {
            sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES (?, ?, ?)")
                .bind(id)
                .bind(id)
                .bind(parent)
                .execute(&pool)
                .await
                .unwrap();
        }
        let (seller_id, store_id) = make_seller(&pool, "clr@nook.test", "clr-store").await;
        approve_kyc(&pool, &store_id).await;
        let seller = auth(&seller_id, "clr@nook.test", "seller");
        let mut req = product_req(Some("active"));
        req.sub = Some("women-tops".into());
        req.description = Some("nice".into());
        req.brand = Some("BrandA".into());
        req.original = Some(3000);
        req.max_per_shopper = Some(5);
        req.choice = Some(true);
        let (_, created) = create_product(State(state.clone()), seller.clone(), Json(req))
            .await
            .unwrap();
        // Choice self-award on create is ignored.
        assert!(!created.data.choice);
        assert_eq!(created.data.discount, 50);
        let pid = created.data.id.clone();
        // Explicit JSON nulls clear; absent fields keep.
        let patch: UpdateProductRequest = serde_json::from_value(json!({
            "sub": null, "description": null, "brand": null,
            "original": null, "max_per_shopper": null
        }))
        .unwrap();
        let ok = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(patch),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.row.sub, None);
        assert_eq!(ok.data.description, "");
        assert_eq!(ok.data.row.brand, None);
        assert_eq!(ok.data.row.original, ok.data.row.price);
        assert_eq!(ok.data.row.discount, 0);
        assert_eq!(ok.data.max_per_shopper, None);
        // Category change without a sub drops the now-wrong sub.
        let mut set_sub = blank_update_product();
        set_sub.sub = Some(Some("women-tops".into()));
        let _ = update_product(
            State(state.clone()),
            seller.clone(),
            Path(pid.clone()),
            Json(set_sub),
        )
        .await
        .unwrap();
        let mut move_cat = blank_update_product();
        move_cat.category = Some("electronics".into());
        let ok = update_product(State(state), seller, Path(pid), Json(move_cat))
            .await
            .unwrap();
        assert_eq!(ok.data.row.category, "electronics");
        assert_eq!(ok.data.row.sub, None, "wrong subcategory is not kept");
    }

    #[tokio::test]
    async fn seller_cannot_self_complete_before_protection_window() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "comp@nook.test", "comp-store").await;
        let buyer_id = make_buyer(&pool, "comp-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status) VALUES (?, ?, 'delivered')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .execute(&pool)
        .await
        .unwrap();
        let seller = auth(&seller_id, "comp@nook.test", "seller");
        let complete = |state: AppState| {
            update_order_status(
                State(state),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateOrderStatusRequest {
                    status: "completed".into(),
                    note: None,
                    courier: None,
                    tracking_number: None,
                }),
            )
        };
        assert!(matches!(
            complete(state.clone()).await.unwrap_err(),
            ApiError::Conflict(_)
        ));
        // After the protection window (default 15 days) the seller
        // may complete an order the buyer never confirmed.
        sqlx::query(
            "UPDATE order_status_history SET at = datetime('now', '-16 days') \
             WHERE order_id = ?",
        )
        .bind(&order_id)
        .execute(&pool)
        .await
        .unwrap();
        let ok = complete(state).await.unwrap();
        assert_eq!(ok.data.row.status, "completed");
    }

    #[tokio::test]
    async fn suspended_seller_cannot_edit_ship_or_withdraw() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "susp@nook.test", "susp-store").await;
        approve_kyc(&pool, &store_id).await;
        let seller = auth(&seller_id, "susp@nook.test", "seller");
        let pid = make_product(&state, &seller_id, "susp@nook.test").await;
        let buyer_id = make_buyer(&pool, "susp-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "placed").await;
        sqlx::query("UPDATE stores SET status = 'suspended' WHERE id = ?")
            .bind(&store_id)
            .execute(&pool)
            .await
            .unwrap();
        // Edit product / store.
        let mut edit = blank_update_product();
        edit.name = Some("Nope".into());
        assert!(matches!(
            update_product(State(state.clone()), seller.clone(), Path(pid), Json(edit))
                .await
                .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        let mut store_edit = blank_update_store();
        store_edit.description = Some("nope".into());
        assert!(matches!(
            update_store(State(state.clone()), seller.clone(), Json(store_edit))
                .await
                .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        // Ship.
        assert!(matches!(
            update_order_status(
                State(state.clone()),
                seller.clone(),
                Path(order_id.clone()),
                Json(UpdateOrderStatusRequest {
                    status: "shipped".into(),
                    note: None,
                    courier: None,
                    tracking_number: None,
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        // Withdraw.
        assert!(matches!(
            withdraw(
                State(state.clone()),
                seller.clone(),
                Json(WithdrawRequest {
                    amount: 1,
                    method: Some("bKash".into()),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        // Cancel stays open so the buyer is not stranded.
        let ok = update_order_status(
            State(state),
            seller,
            Path(order_id),
            Json(UpdateOrderStatusRequest {
                status: "cancelled".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.row.status, "cancelled");
    }

    #[tokio::test]
    async fn p2_batch_b_seller_guards() {
        // Logical scan P2 batch B: variant stock bound, coupon
        // expiry normalisation + expired-coupon edit, coupon delete
        // preserving order_coupons history, and the store-profile
        // bare-city address guard.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "p2b@nook.test", "p2b-store").await;
        let seller = auth(&seller_id, "p2b@nook.test", "seller");

        // Variant stock: 1,000,000 is a 400 on both inventory
        // paths; 999,999 (the product bound) passes.
        let pid = make_product(&state, &seller_id, "p2b@nook.test").await;
        sqlx::query(
            "INSERT INTO product_variants (id, product_id, name, price_delta, stock) \
             VALUES ('v-p2b', ?, 'M', 0, 5)",
        )
        .bind(&pid)
        .execute(&pool)
        .await
        .unwrap();
        for err in [
            update_variant_stock(
                State(state.clone()),
                seller.clone(),
                Path("v-p2b".to_string()),
                Json(UpdateStockRequest {
                    stock: Some(1_000_000),
                    variant_id: None,
                }),
            )
            .await
            .unwrap_err(),
            update_inventory(
                State(state.clone()),
                seller.clone(),
                Path(pid.clone()),
                Json(UpdateStockRequest {
                    stock: Some(1_000_000),
                    variant_id: Some("v-p2b".into()),
                }),
            )
            .await
            .unwrap_err(),
        ] {
            assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
            assert!(err.to_string().contains("999,999"), "{err}");
        }
        let ok = update_variant_stock(
            State(state.clone()),
            seller.clone(),
            Path("v-p2b".to_string()),
            Json(UpdateStockRequest {
                stock: Some(999_999),
                variant_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.stock, 999_999);

        // Coupon expiry: bare date and +06:00 RFC 3339 both store
        // as canonical UTC `YYYY-MM-DD HH:MM:SS`.
        let mk_coupon = |code: &str, expires_at: &str| {
            create_coupon(
                State(state.clone()),
                seller.clone(),
                Json(CreateCouponRequest {
                    code: code.into(),
                    kind: "percent".into(),
                    percent: Some(10),
                    off: Some(0),
                    min_spend: Some(0),
                    scope: "store".into(),
                    product_id: None,
                    max_discount: None,
                    expires_at: Some(expires_at.into()),
                    is_select: None,
                }),
            )
        };
        let bare = mk_coupon("P2BBARE", "2099-01-02").await.unwrap();
        assert_eq!(bare.data.expires_at.as_deref(), Some("2099-01-02 23:59:59"));
        let offset = mk_coupon("P2BOFF", "2099-01-02T06:00:00+06:00")
            .await
            .unwrap();
        assert_eq!(
            offset.data.expires_at.as_deref(),
            Some("2099-01-02 00:00:00")
        );

        // Expired coupon stays editable/deactivatable when the
        // patch does not touch expires_at.
        sqlx::query("UPDATE product_coupons SET expires_at = '2000-01-01 00:00:00' WHERE id = ?")
            .bind(&bare.data.id)
            .execute(&pool)
            .await
            .unwrap();
        let edited = update_coupon(
            State(state.clone()),
            seller.clone(),
            Path(bare.data.id.clone()),
            Json(UpdateCouponRequest {
                percent: Some(25),
                off: None,
                min_spend: None,
                max_discount: None,
                expires_at: None,
                active: Some(false),
                kind: None,
                is_select: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(edited.data.percent, 25);
        assert!(!edited.data.active);

        // Delete with only order_coupons history (redemption
        // released on cancel): soft-delete, history intact.
        let buyer_id = make_buyer(&pool, "p2b-buyer@nook.test").await;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-p2b', ?, ?, 'N-p2b', 'cancelled', 100, 100)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_coupons (id, order_id, coupon_id, code, amount) \
             VALUES ('oc-p2b', 'o-p2b', ?, 'P2BOFF', 10)",
        )
        .bind(&offset.data.id)
        .execute(&pool)
        .await
        .unwrap();
        let deleted = delete_coupon(
            State(state.clone()),
            seller.clone(),
            Path(offset.data.id.clone()),
        )
        .await
        .unwrap();
        assert!(!deleted.data.deleted, "history coupon must soft-delete");
        assert!(!deleted.data.active);
        let history: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM order_coupons WHERE coupon_id = ?")
                .bind(&offset.data.id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(history, 1, "order_coupons history must survive");

        // Store profile: a bare city never overwrites a fuller
        // stored address; a fuller address and city-to-city do.
        sqlx::query("UPDATE stores SET address = 'House 5, Road 2, Dhaka' WHERE id = ?")
            .bind(&store_id)
            .execute(&pool)
            .await
            .unwrap();
        let mut req = blank_update_store();
        req.address = Some("Chattogram".into());
        let ok = update_store(State(state.clone()), seller.clone(), Json(req))
            .await
            .unwrap();
        assert_eq!(ok.data.address.as_deref(), Some("House 5, Road 2, Dhaka"));
        let mut req = blank_update_store();
        req.address = Some("House 9, Sylhet".into());
        let ok = update_store(State(state.clone()), seller.clone(), Json(req))
            .await
            .unwrap();
        assert_eq!(ok.data.address.as_deref(), Some("House 9, Sylhet"));
        sqlx::query("UPDATE stores SET address = 'Dhaka' WHERE id = ?")
            .bind(&store_id)
            .execute(&pool)
            .await
            .unwrap();
        let mut req = blank_update_store();
        req.address = Some("Sylhet".into());
        let ok = update_store(State(state), seller, Json(req)).await.unwrap();
        assert_eq!(ok.data.address.as_deref(), Some("Sylhet"));
    }

    #[tokio::test]
    async fn aff_prefix_reserved_and_ledger_and_rules_in_finances() {
        // P1-1/3/4: seller cannot mint/edit AFF- coupons; ledger
        // settlements reduce available (both compute variants);
        // a seller commission rule drives the fee.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "aff@nook.test", "aff-store").await;
        let seller = auth(&seller_id, "aff@nook.test", "seller");
        let err = create_coupon(
            State(state.clone()),
            seller.clone(),
            Json(CreateCouponRequest {
                code: "aff-sale".into(),
                kind: "percent".into(),
                percent: Some(100),
                off: Some(0),
                min_spend: Some(0),
                scope: "store".into(),
                product_id: None,
                max_discount: None,
                expires_at: None,
                is_select: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Synced genuine row: terms immutable, active toggle ok.
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, off, \
             min_spend, scope, max_discount, active, is_select) \
             VALUES ('c-aff', ?, 'AFF-ABC-AFFSTORE-1234', 'percent', 5, 0, 0, \
                     'store', 200, 1, 0)",
        )
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let err = update_coupon(
            State(state.clone()),
            seller.clone(),
            Path("c-aff".into()),
            Json(UpdateCouponRequest {
                percent: Some(100),
                off: None,
                min_spend: None,
                max_discount: Some(0),
                expires_at: None,
                active: None,
                kind: None,
                is_select: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        assert!(matches!(
            delete_coupon(State(state.clone()), seller.clone(), Path("c-aff".into()))
                .await
                .unwrap_err(),
            ApiError::Forbidden(_)
        ));
        // Finances: completed+delivered 1000, seller rule 2% ->
        // fee 20, net 980; ledger 400 -> available 580.
        let buyer_id = make_buyer(&pool, "aff-buyer@nook.test").await;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('aff-o1', ?, ?, 'NK-AFF1', 'completed', 1000, 1000)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        credit_ready(&pool, &store_id).await;
        sqlx::query(
            "INSERT INTO seller_commission_rules (id, scope, scope_id, rate_bp, status) \
             VALUES ('rule1', 'seller', ?, 200, 'active')",
        )
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let fin = compute_finances(&pool, &store_id).await.unwrap();
        assert_eq!(
            (fin.fee_5_percent, fin.net_revenue, fin.available_balance),
            (20, 980, 980)
        );
        sqlx::query(
            "INSERT INTO seller_payout_ledger (id, store_id, amount, recorded_by) \
             VALUES ('led1', ?, 400, 'admin1')",
        )
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let fin = compute_finances(&pool, &store_id).await.unwrap();
        assert_eq!(fin.ledger_paid, 400);
        assert_eq!(
            fin.available_balance, 580,
            "ledger settlement caps double-pay"
        );
        // In-tx variant agrees.
        let mut tx = pool.begin().await.unwrap();
        let fin_tx = compute_finances_in_tx(&mut tx, &store_id).await.unwrap();
        assert_eq!(fin_tx.available_balance, fin.available_balance);
        assert_eq!(fin_tx.net_revenue, fin.net_revenue);
        tx.rollback().await.unwrap();
        // Withdrawal beyond ledger-reduced available refused.
        let err = withdraw(
            State(state.clone()),
            seller.clone(),
            Json(WithdrawRequest {
                amount: 581,
                method: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
    }

    #[tokio::test]
    async fn replace_then_refund_capped_and_99pct_replace_guard_fix_wave_2() {
        // FIX-WAVE-2 P1 (2): replacement goods count against
        // the refund cap; a 99% partial refund then replace on
        // a 1-unit line is refused (cash + full replacement).
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "rtr@nook.test", "rtr-store").await;
        let buyer_id = make_buyer(&pool, "rtr-buyer@nook.test").await;
        let seller = auth(&seller_id, "rtr@nook.test", "seller");
        let product_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, sold) \
             VALUES (?, ?, 'women', 'RTR Scarf', 500, 500, 10, 2)",
        )
        .bind(&product_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let mk_item = |order_id: String| {
            let pool = pool.clone();
            let product_id = product_id.clone();
            async move {
                sqlx::query(
                    "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
                     VALUES (?, ?, ?, 'RTR Scarf', 500, 1, 500)",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(&order_id)
                .bind(&product_id)
                .execute(&pool)
                .await
                .unwrap();
            }
        };

        // Order A: replace first (goods 500), then a second
        // dispute refund must be capped at 0.
        let order_a = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        mk_item(order_a.clone()).await;
        let d1 = make_dispute(&pool, &order_a, &buyer_id, &store_id).await;
        let resolved = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d1),
            Json(DisputeResolveRequest {
                resolution: "replace".into(),
                note: None,
                refund_amount: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            resolved.data.return_state.as_deref(),
            Some("replacement_created")
        );
        assert!(resolved.data.replacement_order_id.is_some());
        let d2 = make_dispute(&pool, &order_a, &buyer_id, &store_id).await;
        // Explicit ৳1 and default-amount refunds both refused.
        for amount in [Some(1), None] {
            let err = resolve_dispute(
                State(state.clone()),
                seller.clone(),
                Path(d2.clone()),
                Json(DisputeResolveRequest {
                    resolution: "refund".into(),
                    note: None,
                    refund_amount: amount,
                }),
            )
            .await
            .unwrap_err();
            assert!(
                matches!(err, ApiError::BadRequest(_)),
                "{amount:?}: {err:?}"
            );
        }
        // Counter-offer is capped the same way.
        let err = counter_offer_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d2.clone()),
            Json(CounterOfferRequest { amount: 1 }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let refund_total: i64 = sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = ?")
            .bind(&order_a)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(refund_total, 0, "no cash refund after full replacement");

        // Order B: 99% refund (495/500), then replace refused.
        let order_b = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        mk_item(order_b.clone()).await;
        let d3 = make_dispute(&pool, &order_b, &buyer_id, &store_id).await;
        resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d3),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: Some(495),
            }),
        )
        .await
        .unwrap();
        let d4 = make_dispute(&pool, &order_b, &buyer_id, &store_id).await;
        let err = resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d4.clone()),
            Json(DisputeResolveRequest {
                resolution: "replace".into(),
                note: None,
                refund_amount: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let (replacements, d4_status): (i64, String) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM orders WHERE replacement_of_order_id = ?), \
                    (SELECT status FROM disputes WHERE id = ?)",
        )
        .bind(&order_b)
        .bind(&d4)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(replacements, 0, "99% refunded line must not also replace");
        assert_eq!(
            d4_status, "open",
            "refused replace rolls the resolution back"
        );
        // The remaining ৳5 cash refund still works.
        resolve_dispute(
            State(state.clone()),
            seller.clone(),
            Path(d4),
            Json(DisputeResolveRequest {
                resolution: "refund".into(),
                note: None,
                refund_amount: Some(5),
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn commission_cumulative_rounding_and_overflow_fix_wave_2() {
        // FIX-WAVE-2 P1 (5): many small items — per-item integer
        // truncation paid 0; cumulative rounding pays the real
        // 5%. Huge line totals must not integer-overflow.
        let (pool, _test_dir) = test_pool().await;
        let (seller_id, store_id) = make_seller(&pool, "cum@nook.test", "cum-store").await;
        let _ = seller_id;
        let buyer_id = make_buyer(&pool, "cum-buyer@nook.test").await;
        // 100 items x ৳10, subtotal/goods 1000, global 5% -> 50.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('cum-o1', ?, ?, 'NK-CUM1', 'completed', 1000, 1000)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        for i in 0..100 {
            sqlx::query(
                "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
                 VALUES (?, 'cum-o1', NULL, 'Small', 10, 1, 10)",
            )
            .bind(format!("cum-item-{i}"))
            .execute(&pool)
            .await
            .unwrap();
        }
        let fee: i64 = sqlx::query_scalar(&format!(
            "SELECT {} FROM orders o WHERE o.id = 'cum-o1'",
            commission_fee_sql(500)
        ))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(fee, 50, "cumulative rounding: 100 x ৳10 at 5% = ৳50, not 0");
        // Overflow: subtotal 2^42, one line, 50% -> 2^41 exactly.
        let big: i64 = 1 << 42;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('cum-big', ?, ?, 'NK-CUMB', 'completed', ?, ?)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .bind(big)
        .bind(big)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('cum-big-item', 'cum-big', NULL, 'Big', ?, 1, ?)",
        )
        .bind(big)
        .bind(big)
        .execute(&pool)
        .await
        .unwrap();
        let fee: i64 = sqlx::query_scalar(&format!(
            "SELECT {} FROM orders o WHERE o.id = 'cum-big'",
            commission_fee_sql(5000)
        ))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(fee, big / 2, "huge line total must not overflow");
        // Snapshot cap rounding: remaining 999 at 5% -> 50 (was
        // truncated to 49).
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, \
                    seller_commission_bp, seller_commission_fee_taka) \
             VALUES ('cum-snap', ?, ?, 'NK-CUMS', 'completed', 999, 999, 500, 50)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        let fee: i64 = sqlx::query_scalar(&format!(
            "SELECT {} FROM orders o WHERE o.id = 'cum-snap'",
            commission_fee_sql(500)
        ))
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            fee, 50,
            "snapshot cap rounds, never truncates below the fee"
        );
    }

    #[tokio::test]
    async fn commission_snapshot_freezes_fee_at_completion() {
        // Final-gap P1 #4 (migration 051): completion stamps
        // bp/fee once; a later seller-rule AND global rate edit
        // must not move seller available (both compute variants);
        // a post-completion refund reverses at the frozen rate;
        // a legacy NULL-snapshot order stays computed.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "snap@nook.test", "snap-store").await;
        let seller = auth(&seller_id, "snap@nook.test", "seller");
        let buyer_id = make_buyer(&pool, "snap-buyer@nook.test").await;
        sqlx::query(
            "INSERT INTO seller_commission_rules (id, scope, scope_id, rate_bp, status) \
             VALUES ('snap-rule', 'seller', ?, 200, 'active')",
        )
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        // Delivered 20 days ago: past the buyer-protection window,
        // so the seller may complete it. Goods 1000, rule 2%.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('snap-o1', ?, ?, 'NK-SNAP1', 'delivered', 1000, 1000)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, at) \
             VALUES ('snap-h1', 'snap-o1', 'delivered', datetime('now', '-20 days'))",
        )
        .execute(&pool)
        .await
        .unwrap();
        let done = update_order_status(
            State(state.clone()),
            seller.clone(),
            Path("snap-o1".into()),
            Json(UpdateOrderStatusRequest {
                status: "completed".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(done.data.row.status, "completed");
        let snap: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT seller_commission_bp, seller_commission_fee_taka \
             FROM orders WHERE id = 'snap-o1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(snap, (Some(200), Some(20)), "stamped at completion");
        let fin = compute_finances(&pool, &store_id).await.unwrap();
        assert_eq!(
            (fin.fee_5_percent, fin.net_revenue, fin.available_balance),
            (20, 980, 980)
        );

        // Rate edits after completion: rule 2% -> 10%, global
        // 5% -> 10%. Neither may reprice the completed order.
        sqlx::query("UPDATE seller_commission_rules SET rate_bp = 1000 WHERE id = 'snap-rule'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO platform_settings (key, value) \
             VALUES ('seller_commission_percent', '10') \
             ON CONFLICT(key) DO UPDATE SET value = '10'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let fin = compute_finances(&pool, &store_id).await.unwrap();
        assert_eq!(
            (fin.fee_5_percent, fin.net_revenue, fin.available_balance),
            (20, 980, 980),
            "rule/global edit must not reprice a snapshotted order"
        );
        let mut tx = pool.begin().await.unwrap();
        let fin_tx = compute_finances_in_tx(&mut tx, &store_id).await.unwrap();
        assert_eq!(fin_tx.available_balance, 980, "in-tx variant agrees");
        // Stamp-once: re-stamping after the edit is a no-op.
        stamp_commission_snapshot(&mut tx, "snap-o1").await.unwrap();
        tx.commit().await.unwrap();
        let snap: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT seller_commission_bp, seller_commission_fee_taka \
             FROM orders WHERE id = 'snap-o1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(snap, (Some(200), Some(20)), "snapshot never overwritten");

        // Refund half after completion: fee reverses at the
        // FROZEN 2% (500 remaining -> fee 10, net 490), not at
        // the new 10% rule and not stuck at the stamped 20.
        sqlx::query("UPDATE orders SET refund_total = 500 WHERE id = 'snap-o1'")
            .execute(&pool)
            .await
            .unwrap();
        let fin = compute_finances(&pool, &store_id).await.unwrap();
        assert_eq!(
            (fin.fee_5_percent, fin.net_revenue, fin.available_balance),
            (10, 490, 490)
        );

        // Legacy order (completed before 051, NULL snapshot, no
        // backfill): fee computes at CURRENT rates (10% rule).
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('snap-legacy', ?, ?, 'NK-SNAPL', 'completed', 1000, 1000)",
        )
        .bind(&buyer_id)
        .bind(&store_id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status) \
             VALUES ('snap-h2', 'snap-legacy', 'delivered')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let fin = compute_finances(&pool, &store_id).await.unwrap();
        assert_eq!(
            (fin.fee_5_percent, fin.net_revenue),
            (110, 1390),
            "snapshotted 10 + legacy computed 100"
        );
    }

    #[tokio::test]
    async fn seller_register_unverified_blocks_kyc_approval_until_verified() {
        // P1-15: new seller account recorded unverified; KYC
        // approval (activation into earning) blocked until the
        // email is verified. Grandfathered sellers unaffected
        // (make_seller users have no row + pre-cutoff creation).
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let reg = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("new-seller@nook.test", "New Seller Store")),
        )
        .await
        .unwrap();
        let store_id = reg.data.store.id.clone();
        let verified = crate::auth::email_is_verified(&pool, &reg.data.user.id)
            .await
            .unwrap();
        assert!(!verified, "brand-new seller must start unverified");
        assert!(!reg.data.email_verified);
        // Fix-wave-2: registration issues the verification-token
        // email (mailer unconfigured in tests; the token row is
        // still issued, exactly like buyer registration).
        let verify_tokens: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM email_verification_tokens \
             WHERE user_id = ? AND purpose = 'verify' AND used_at IS NULL",
        )
        .bind(&reg.data.user.id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            verify_tokens, 1,
            "seller register must email a verify token"
        );
        // Admin approving KYC is blocked by the email gate, even
        // with the missing-documents override.
        let (admin_id, _) = make_seller(&pool, "gate-admin@nook.test", "gate-admin-store").await;
        let admin = auth(&admin_id, "gate-admin@nook.test", "admin");
        let err = review_kyc_admin(
            State(state.clone()),
            admin.clone(),
            Path(store_id.clone()),
            None,
            Json(KycReviewRequest {
                decision: "approve".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Verify the email: approval now lands.
        let mut conn = pool.acquire().await.unwrap();
        crate::auth::set_email_verification_conn(
            &mut conn,
            &reg.data.user.id,
            "new-seller@nook.test",
            true,
            "email_token",
        )
        .await
        .unwrap();
        drop(conn);
        let ok = review_kyc_admin(
            State(state.clone()),
            admin,
            Path(store_id),
            None,
            Json(KycReviewRequest {
                decision: "approve".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.status, "approved");
    }

    #[tokio::test]
    async fn antifraud_seller_guards_20261218() {
        // Full-scan P1 #3/#12/#14/#15 + duplicate identity +
        // identity re-review + seller-attested delivery.
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());

        // Duplicate payout/phone across stores -> 409; changing
        // both lets the second registration through.
        register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("dup1@nook.test", "Dup One Store")),
        )
        .await
        .unwrap();
        let err = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(register_req("dup2@nook.test", "Dup Two Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let mut req2 = register_req("dup2@nook.test", "Dup Two Store");
        req2.account.phone = Some("01812345678".into());
        req2.payout.account = Some("01812345678".into());
        register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(req2),
        )
        .await
        .unwrap();
        // Reserved slug -> 400.
        let mut req3 = register_req("dup3@nook.test", "Dup Three Store");
        req3.store.slug = Some("admin".into());
        req3.account.phone = Some("01912345678".into());
        req3.payout.account = Some("01912345678".into());
        let err = register(
            State(state.clone()),
            None,
            axum::http::HeaderMap::new(),
            Json(req3),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");

        let (a_id, a_store) = make_seller(&pool, "af-a@nook.test", "af-a-store").await;
        let (b_id, _b_store) = make_seller(&pool, "af-b@nook.test", "af-b-store").await;
        approve_kyc(&pool, &a_store).await;
        approve_kyc(&pool, &_b_store).await;
        let a = auth(&a_id, "af-a@nook.test", "seller");
        let b = auth(&b_id, "af-b@nook.test", "seller");
        let base = CreateProductRequest {
            category: "women".into(),
            sub: None,
            name: "Kurta".into(),
            description: None,
            price: 1000,
            original: None,
            discount: None,
            stock: Some(5),
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: None,
            attributes: None,
            variants: None,
            images: None,
            coupon: None,
            status: Some("active".into()),
            ..Default::default()
        };
        // P1 #14: fake 10x was-price rejected; 2x claim passes.
        let mut fake = base.clone();
        fake.original = Some(10_000);
        let err = create_product(State(state.clone()), a.clone(), Json(fake))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let mut deal = base.clone();
        deal.original = Some(2_000);
        deal.images = Some(vec!["/uploads/af-aaa-111.png".into()]);
        let (_, created) = create_product(State(state.clone()), a.clone(), Json(deal))
            .await
            .unwrap();
        // P1 #12: seller B cannot reference seller A's image.
        let mut steal = base.clone();
        steal.images = Some(vec!["/uploads/af-aaa-111.png".into()]);
        let err = create_product(State(state.clone()), b.clone(), Json(steal))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // P1 #15: prohibited content cannot publish; draft can hold it.
        let mut replica = base.clone();
        replica.name = "Replica watch".into();
        let err = create_product(State(state.clone()), a.clone(), Json(replica.clone()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        replica.status = Some("draft".into());
        create_product(State(state.clone()), a.clone(), Json(replica))
            .await
            .unwrap();
        // Fix-wave-2: plurals and attribute/variant text cannot
        // publish either.
        let mut replicas = base.clone();
        replicas.name = "Replicas bundle".into();
        assert!(
            create_product(State(state.clone()), a.clone(), Json(replicas))
                .await
                .is_err()
        );
        let mut attr = base.clone();
        attr.attributes = Some(serde_json::json!({"type": "sex toys"}));
        assert!(create_product(State(state.clone()), a.clone(), Json(attr))
            .await
            .is_err());
        let mut variant = base.clone();
        variant.variants = Some(vec![VariantInput {
            name: "Adult toys pack".into(),
            price_delta: None,
            stock: Some(1),
            ..Default::default()
        }]);
        assert!(
            create_product(State(state.clone()), a.clone(), Json(variant))
                .await
                .is_err()
        );
        // Deleting A's product leaves a manually-shared reference
        // row (pre-guard data) intact and does not error.
        let _ = delete_product(
            State(state.clone()),
            a.clone(),
            Path(created.data.id.clone()),
        )
        .await
        .unwrap();

        // Seller-attested delivery: ship needs carrier+tracking;
        // instant delivered is a 409.
        let buyer_id = make_buyer(&pool, "af-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &a_store, "confirmed").await;
        let err = update_order_status(
            State(state.clone()),
            a.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "shipped".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        update_order_status(
            State(state.clone()),
            a.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "shipped".into(),
                note: None,
                courier: Some("Pathao".into()),
                tracking_number: Some("AF-TRK-1".into()),
            }),
        )
        .await
        .unwrap();
        let err = update_order_status(
            State(state.clone()),
            a.clone(),
            Path(order_id.clone()),
            Json(UpdateOrderStatusRequest {
                status: "delivered".into(),
                note: None,
                courier: None,
                tracking_number: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");

        // Identity change after KYC approval -> back under review.
        let mut edit = blank_update_store();
        edit.rep_id = Some("1234567890123".into());
        update_store(State(state.clone()), a.clone(), Json(edit))
            .await
            .unwrap();
        let kyc: String = sqlx::query_scalar("SELECT status FROM seller_kyc WHERE store_id = ?")
            .bind(&a_store)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(kyc, "under_review");
    }

    // --- 058 product-upload gap-fix tests ---

    #[tokio::test]
    async fn gapfix_qc_required_attrs_variant_matrix_and_clone() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (uid, store) = make_seller(&pool, "qc@nook.test", "qc-store").await;
        sqlx::query("INSERT INTO seller_kyc (store_id, status) VALUES (?, 'approved')")
            .bind(&store)
            .execute(&pool)
            .await
            .unwrap();
        let seller = auth(&uid, "qc@nook.test", "seller");
        // Production defaults back on: QC + required women size/color.
        sqlx::query("UPDATE platform_settings SET value = '0' WHERE key = 'qc_auto_approve'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE platform_settings SET value = '1' WHERE key = 'qc_required'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE category_attributes SET required = 1 \
             WHERE category_id = 'women' AND code IN ('size', 'color')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let base = |status: &str| CreateProductRequest {
            category: "women".into(),
            name: "QC Kurta".into(),
            price: 1500,
            stock: Some(10),
            status: Some(status.into()),
            ..Default::default()
        };
        // Publish without required attributes -> 400.
        let err = create_product(State(state.clone()), seller.clone(), Json(base("active")))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Draft without them is fine.
        let (_, draft) = create_product(State(state.clone()), seller.clone(), Json(base("draft")))
            .await
            .unwrap();
        assert_eq!(draft.data.status, "draft");

        // Publish with attribute values + variant matrix -> QC queue.
        let mut req = base("active");
        req.seller_sku = Some("SKU-QC-1".into());
        req.warranty_type = Some("brand".into());
        req.warranty_months = Some(12);
        req.attribute_values = Some(vec![
            crate::product_ext::AttributeValueInput {
                attribute_id: None,
                code: Some("size".into()),
                value: Some(json!("M")),
            },
            crate::product_ext::AttributeValueInput {
                attribute_id: None,
                code: Some("color".into()),
                value: Some(json!("Red")),
            },
        ]);
        req.variants = Some(vec![VariantInput {
            sku: Some("VAR-QC-1".into()),
            options: Some(json!({"Size": "M", "Color": "Red"})),
            price: Some(1600),
            stock: Some(5),
            weight_g: Some(300),
            ..Default::default()
        }]);
        let (_, created) = create_product(State(state.clone()), seller.clone(), Json(req))
            .await
            .unwrap();
        assert_eq!(created.data.status, "pending_review");
        assert!(created.data.slug.as_deref().is_some_and(|s| !s.is_empty()));
        assert_eq!(created.data.warranty_type, "brand");
        assert_eq!(created.data.attribute_values.len(), 2);
        let pid = created.data.id.clone();
        let detail = get_product(State(state.clone()), seller.clone(), Path(pid.clone()))
            .await
            .unwrap();
        assert_eq!(detail.data.variants.len(), 1);
        assert_eq!(detail.data.variants[0].sku.as_deref(), Some("VAR-QC-1"));
        assert_eq!(detail.data.variants[0].price, Some(1600));

        // Duplicate seller_sku in the same store -> 409.
        let mut dup = base("draft");
        dup.seller_sku = Some("SKU-QC-1".into());
        let err = create_product(State(state.clone()), seller.clone(), Json(dup))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");

        // Clone: full copy as draft with fresh sku/slug.
        let (_, cloned) = clone_product(State(state.clone()), seller.clone(), Path(pid.clone()))
            .await
            .unwrap();
        assert_eq!(cloned.data.row.status, "draft");
        assert_ne!(cloned.data.row.id, pid);
        assert!(cloned
            .data
            .row
            .seller_sku
            .as_deref()
            .is_some_and(|s| s.contains("COPY")));
        assert_eq!(cloned.data.variants.len(), 1);
        assert_eq!(cloned.data.row.attribute_values.len(), 2);

        // Reject -> seller sees reason -> resubmit clears it, back to QC.
        sqlx::query(
            "UPDATE products SET status = 'rejected', reject_reason = 'blurry photos' \
             WHERE id = ?",
        )
        .bind(&pid)
        .execute(&pool)
        .await
        .unwrap();
        let resubmitted = resubmit_product(State(state.clone()), seller.clone(), Path(pid))
            .await
            .unwrap();
        assert_eq!(resubmitted.data.row.status, "pending_review");
        assert!(resubmitted.data.row.reject_reason.is_none());
    }

    #[tokio::test]
    async fn gapfix_bulk_csv_template_import_and_update() {
        let (pool, _test_dir) = test_pool().await;
        let state = test_state(pool.clone());
        let (uid, store) = make_seller(&pool, "bulk@nook.test", "bulk-store").await;
        sqlx::query("INSERT INTO seller_kyc (store_id, status) VALUES (?, 'approved')")
            .bind(&store)
            .execute(&pool)
            .await
            .unwrap();
        let seller = auth(&uid, "bulk@nook.test", "seller");

        // Template for women carries attribute columns.
        let resp = bulk_template_csv(
            State(state.clone()),
            seller.clone(),
            Query(BulkTemplateQuery {
                category: Some("women".into()),
            }),
        )
        .await
        .unwrap()
        .into_response();
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .unwrap();
        let template = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(template.contains("attr_size"), "{template}");
        assert!(template.contains("attr_color"), "{template}");

        // Import: quoted comma name, one bad row, one good row.
        let csv = "name,category,price,stock,seller_sku,attr_size,attr_color,status\n\
                   \"Kurta, Red\",women,1200,7,SKU-B1,M,Red,draft\n\
                   Broken,women,not-a-price,3,SKU-B2,M,Red,draft\n\
                   Saree,women,2500,4,SKU-B3,L,Blue,active\n";
        let out = bulk_import_csv(
            State(state.clone()),
            seller.clone(),
            axum::http::HeaderMap::new(),
            Bytes::from(csv),
        )
        .await
        .unwrap();
        assert_eq!(out.data.created, 2, "{:?}", out.data.errors.len());
        assert_eq!(out.data.errors.len(), 1);
        assert_eq!(out.data.errors[0].row, 3);

        // Bulk update actually applies by seller_sku; unknown sku errors.
        let upd = "sku,price,stock\nSKU-B1,999,11\nNOPE-1,100,1\n";
        let out = bulk_update_csv(
            State(state.clone()),
            seller.clone(),
            axum::http::HeaderMap::new(),
            Bytes::from(upd),
        )
        .await
        .unwrap();
        assert_eq!(out.data.updated, 1);
        assert_eq!(out.data.errors.len(), 1);
        let (price, stock): (i64, i64) =
            sqlx::query_as("SELECT price, stock FROM products WHERE seller_sku = 'SKU-B1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!((price, stock), (999, 11));
    }
}
