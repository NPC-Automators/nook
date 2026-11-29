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
//! * Registration drafts are keyed by e-mail with no auth (pre-registration
//!   flow); anyone who knows the e-mail could read a draft. Mitigations
//!   in place: password-like keys are stripped server-side, payloads are
//!   capped at 64 KB, drafts older than 30 days are purged on read/write.
//!   There is still no out-of-band channel (no email service), so a
//!   magic-link flow is out of scope — residual risk, see BACKEND.md.
//! * New stores are created `active` (no approval flow exists and the
//!   frontend never shows a pending state — the `pending` fiction was
//!   dropped in round-2 fixes, B4-06).
//! * Withdrawals are DEMO ONLY — a `seller_withdrawals` row with status
//!   `pending`; no real money moves.
//! * Orders have no tracking-number column, so a tracking number supplied
//!   on a status change is recorded in `order_status_history.note`.
//!   (Slice B2 added `orders.carrier` / `orders.tracking_number`;
//!   the note is still written for the human-readable history.)
//! * The seeded DB has 0 orders / 0 disputes, so dashboard, finances and
//!   analytics honestly return zeros until orders exist.

use axum::extract::{DefaultBodyLimit, Multipart, Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{encode_token, hash_password, require_role, AuthUser, ROLE_SELLER};
use crate::error::{ApiError, Result};
use crate::models::seller::*;
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::state::AppState;
use crate::uploads::{
    image_extension, image_extension_from_bytes, upload_path, upload_url, MAX_IMAGE_BYTES,
    UPLOAD_DIR,
};

use super::cart::coins_balance;
use super::coins::grant_delivery_coins;
use super::notifications::notify;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/register", post(register))
        .route("/register/draft", post(save_draft).get(get_draft))
        .route("/store", get(get_store).patch(update_store))
        .route("/dashboard", get(get_dashboard))
        .route("/products", get(list_products).post(create_product))
        .route("/products/bulk", post(bulk_products))
        .route(
            "/products/:id",
            get(get_product)
                .patch(update_product)
                .delete(delete_product),
        )
        .route("/products/:id/images", post(upload_product_image))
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
        .route("/disputes/:id", get(get_dispute))
        .route("/disputes/:id/reply", post(reply_dispute))
        .route("/disputes/:id/resolve", post(resolve_dispute))
        .route("/disputes/:id/escalate", post(escalate_dispute))
        .route("/disputes/:id/messages", get(dispute_messages))
        .route("/disputes/:id/counter-offer", post(counter_offer_dispute))
        .route("/finances", get(get_finances))
        .route("/finances/withdraw", post(withdraw))
        .route("/analytics", get(get_analytics))
        .route("/coupons", get(list_coupons).post(create_coupon))
        .route("/coupons/:id", patch(update_coupon).delete(delete_coupon))
        // The documented 5 MB image limit is unreachable under Axum
        // 0.7's 2 MiB default body limit, which rejects a 3–5 MB
        // multipart upload before the handler ever sees it. The
        // framework limit is therefore disabled here — NOT set to
        // exactly 5 MiB: a 5 MiB framework cap would 413 a genuine 5 MB
        // image (multipart framing pushes it over) and any oversize
        // upload, so the handler's own `image too large (max 5 MB)`
        // 400 could never surface. The handler enforces the 5 MB cap
        // itself while streaming (it bails as soon as the running total
        // passes the cap), so an unbounded upload cannot buffer
        // unbounded memory.
        .layer(DefaultBodyLimit::disable())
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

/// 403 unless the record's store is the seller's own (admins bypass).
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
        _ => Err(ApiError::Forbidden(
            "this record belongs to another store".into(),
        )),
    }
}

fn store_view_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<StoreView> {
    // The migration-011 profile columns are read best-effort so a
    // store row from a DB that predates 011 still maps (NULLs).
    let categories_json: Option<String> = row.try_get("categories").unwrap_or(None);
    let categories: Vec<String> = categories_json
        .as_deref()
        .and_then(|s| serde_json::from_str(s).ok())
        .unwrap_or_default();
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
        created_at: row.try_get("created_at")?,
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
    })
}

async fn fetch_store(pool: &SqlitePool, store_id: &str) -> Result<StoreView> {
    let row = sqlx::query("SELECT * FROM stores WHERE id = ?")
        .bind(store_id)
        .fetch_optional(pool)
        .await?;
    match row {
        Some(r) => store_view_from_row(&r),
        None => Err(ApiError::NotFound("store not found".into())),
    }
}

#[derive(Debug, Deserialize)]
struct StatusFilter {
    #[serde(default)]
    status: Option<String>,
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
    #[serde(default = "default_page")]
    page: u32,
    #[serde(default = "default_per_page")]
    per_page: u32,
}

fn default_page() -> u32 {
    1
}

fn default_per_page() -> u32 {
    20
}

#[derive(Debug, Deserialize)]
struct DraftQuery {
    #[serde(default)]
    email: Option<String>,
}

#[derive(Debug, Deserialize)]
struct InventoryFilter {
    #[serde(default)]
    low_stock_only: Option<bool>,
}

// ---------------------------------------------------------------------------
// Registration (public) + drafts (public, keyed by e-mail)
// ---------------------------------------------------------------------------

async fn register(
    State(state): State<AppState>,
    Json(req): Json<RegisterRequest>,
) -> Result<Json<ApiResponse<RegisterResponse>>> {
    let slug = validate_register(&req)?;
    // B4-14: normalise the e-mail (trim + lowercase) before every use,
    // so `Seller@x` and `seller@x` are one account. The LOWER(email)
    // unique index in migration 005 is the backstop.
    let email = normalize_email(&req.account.email);
    // B1-06 (seller half): one neutral message for both conflicts, so
    // registration does not leak whether the e-mail or the slug is taken.
    let email_taken: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email = ?")
        .bind(&email)
        .fetch_one(&state.pool)
        .await?;
    if email_taken > 0 {
        return Err(ApiError::Conflict(
            "an account with those details already exists".into(),
        ));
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
    let user_id = Uuid::new_v4().to_string();
    let hash = hash_password(&req.account.password)?;
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO users (id, email, password_hash, name, phone, role) VALUES (?, ?, ?, ?, ?, 'seller')",
    )
    .bind(&user_id)
    .bind(&email)
    .bind(&hash)
    .bind(req.account.name.trim())
    .bind(&req.account.phone)
    .execute(&mut *tx)
    .await?;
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
    tx.commit().await?;
    // Drafts for this e-mail are spent once registration succeeds.
    sqlx::query("DELETE FROM seller_drafts WHERE email = ?")
        .bind(&email)
        .execute(&state.pool)
        .await?;
    let store = fetch_store(&state.pool, &slug).await?;
    let token = encode_token(&user_id, &email, ROLE_SELLER, &state.jwt_secret, None)?;
    Ok(Json(ApiResponse::new(RegisterResponse {
        user: UserView {
            id: user_id,
            email,
            name: req.account.name.trim().to_string(),
            role: ROLE_SELLER.to_string(),
        },
        store,
        token,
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
    let serde_json::Value::Object(map) = data else {
        return data.clone();
    };
    let mut out = serde_json::Map::new();
    for (k, v) in map {
        let lower = k.to_lowercase();
        if lower.contains("password")
            || lower == "pass"
            || lower == "pwd"
            || lower == "account_password"
        {
            continue;
        }
        out.insert(k.clone(), v.clone());
    }
    serde_json::Value::Object(out)
}

async fn save_draft(
    State(state): State<AppState>,
    Json(req): Json<DraftRequest>,
) -> Result<Json<ApiResponse<DraftResponse>>> {
    if !(1..=5).contains(&req.step) {
        return Err(ApiError::BadRequest("step must be 1–5".into()));
    }
    if !valid_email(&req.email) {
        return Err(ApiError::BadRequest("a valid email is required".into()));
    }
    if !req.data.is_object() {
        return Err(ApiError::BadRequest("data must be a JSON object".into()));
    }
    let email = normalize_email(&req.email);
    // Purge stale drafts on write (B4-16 TTL).
    sqlx::query(&format!(
        "DELETE FROM seller_drafts WHERE updated_at < {DRAFT_TTL_SQL}"
    ))
    .execute(&state.pool)
    .await?;
    let scrubbed = scrub_draft_data(&req.data);
    let data = serde_json::to_string(&scrubbed)
        .map_err(|e| ApiError::BadRequest(format!("invalid draft data: {e}")))?;
    if data.len() > DRAFT_MAX_BYTES {
        return Err(ApiError::BadRequest(
            "draft data is too large (max 64 KB per step)".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO seller_drafts (id, email, step, data, updated_at)
         VALUES (?, ?, ?, ?, datetime('now'))
         ON CONFLICT(email, step) DO UPDATE SET data = excluded.data, updated_at = datetime('now')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&email)
    .bind(req.step as i64)
    .bind(&data)
    .execute(&state.pool)
    .await?;
    get_draft_inner(&state.pool, &email).await
}

async fn get_draft(
    State(state): State<AppState>,
    Query(q): Query<DraftQuery>,
) -> Result<Json<ApiResponse<DraftResponse>>> {
    let email = q
        .email
        .filter(|e| !e.trim().is_empty())
        .ok_or_else(|| ApiError::BadRequest("?email= is required".into()))?;
    get_draft_inner(&state.pool, &normalize_email(&email)).await
}

/// Merge all saved steps for an e-mail into one draft object.
async fn get_draft_inner(
    pool: &SqlitePool,
    email: &str,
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

async fn update_store(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<UpdateStoreRequest>,
) -> Result<Json<ApiResponse<StoreView>>> {
    require_seller(&auth)?;
    if let Some(slug) = &req.slug {
        if !slug.trim().is_empty() {
            return Err(ApiError::BadRequest(
                "store slug is immutable after creation".into(),
            ));
        }
    }
    if let Some(name) = &req.name {
        if name.trim().len() < 3 || name.trim().len() > 40 {
            return Err(ApiError::BadRequest(
                "store name must be 3–40 characters".into(),
            ));
        }
    }
    if let Some(phone) = &req.phone {
        if !phone.is_empty() && !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    let store_id = require_own_store(&state.pool, &auth).await?;
    let current = fetch_store(&state.pool, &store_id).await?;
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
    sqlx::query(
        "UPDATE stores SET name = ?, description = ?, phone = ?, address = ?,
         payout_method = ?, payout_account = ? WHERE id = ?",
    )
    .bind(req.name.as_deref().unwrap_or(&current.name))
    .bind(
        req.description
            .as_deref()
            .or(current.description.as_deref()),
    )
    .bind(req.phone.as_deref().or(current.phone.as_deref()))
    .bind(req.address.as_deref().or(current.address.as_deref()))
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
    .bind(&store_id)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(
        fetch_store(&state.pool, &store_id).await?,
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
    // Low stock, unified definition (same as inventory): product stock
    // <= threshold OR any variant stock <= threshold.
    let low_stock_count: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM products p WHERE p.store_id = ? AND p.deleted = 0 AND p.status = 'active' \
         AND (p.stock <= ? OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id = p.id AND v.stock <= ?))",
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
    })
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
    .bind(max_discount)
    .bind(expires_at)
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
    if let Some(sub) = &req.sub {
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
    let discount = req.discount.unwrap_or_else(|| {
        if original > req.price {
            (original - req.price) * 100 / original
        } else {
            0
        }
    });
    let status = req.status.clone().unwrap_or_else(|| "active".to_string());
    let id = Uuid::new_v4().to_string();
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO products
         (id, store_id, category, sub, name, description, price, original, discount,
          stock, brand, choice, free_shipping, max_per_shopper, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(store_id)
    .bind(&req.category)
    .bind(&req.sub)
    .bind(req.name.trim())
    .bind(req.description.clone().unwrap_or_default())
    .bind(req.price)
    .bind(original)
    .bind(discount)
    .bind(req.stock.unwrap_or(0))
    .bind(&req.brand)
    .bind(req.choice.unwrap_or(false))
    .bind(req.free_shipping.unwrap_or(false))
    .bind(req.max_per_shopper)
    .bind(&status)
    .execute(&mut *tx)
    .await?;
    if let Some(variants) = &req.variants {
        for v in variants {
            sqlx::query(
                "INSERT INTO product_variants (id, product_id, name, price_delta, stock)
                 VALUES (?, ?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&id)
            .bind(v.name.trim())
            .bind(v.price_delta.unwrap_or(0))
            .bind(v.stock.unwrap_or(0))
            .execute(&mut *tx)
            .await?;
        }
    }
    insert_attributes(&mut tx, &id, req.attributes.as_ref()).await?;
    if let Some(images) = &req.images {
        for (i, url) in images.iter().enumerate() {
            if url.trim().is_empty() {
                continue;
            }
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
        .bind(c.max_discount)
        .bind(&c.expires_at)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM products WHERE id = ?")
        .bind(&id)
        .fetch_one(pool)
        .await?;
    product_row_from_row(&row)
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
                    .bind(k)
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
                .bind(k)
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
        variants.push(VariantView {
            id: v.try_get("id")?,
            name: v.try_get("name")?,
            price_delta: v.try_get("price_delta")?,
            stock: v.try_get("stock")?,
        });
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
    // unified definition (product stock <= threshold OR any variant
    // stock <= threshold — same as inventory), not product stock alone.
    let (status_sql, stock_sql): (String, String) = match filter.status.as_deref() {
        Some("draft") => ("AND status = 'draft'".to_string(), String::new()),
        Some("out_of_stock") => (String::new(), "AND stock = 0".to_string()),
        Some("low_stock") => (
            String::new(),
            format!(
                "AND (stock <= {LOW_STOCK_THRESHOLD} OR EXISTS \
                 (SELECT 1 FROM product_variants v WHERE v.product_id = products.id \
                 AND v.stock <= {LOW_STOCK_THRESHOLD}))"
            ),
        ),
        Some("active") => (
            "AND status = 'active'".to_string(),
            "AND stock > 0".to_string(),
        ),
        Some(other) => {
            return Err(ApiError::BadRequest(format!(
                "unknown status filter '{other}' (active|draft|out_of_stock|low_stock)"
            )));
        }
        None => (String::new(), String::new()),
    };
    let store_sql = scope.as_deref().map(|_| "AND store_id = ?").unwrap_or("");
    let count_sql = format!(
        "SELECT COUNT(*) FROM products WHERE deleted = 0 {store_sql} {status_sql} {stock_sql}"
    );
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql);
    if let Some(s) = &scope {
        count_q = count_q.bind(s);
    }
    let total = count_q.fetch_one(&state.pool).await? as u64;
    let list_sql = format!(
        "SELECT * FROM products WHERE deleted = 0 {store_sql} {status_sql} {stock_sql}
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql);
    if let Some(s) = &scope {
        list_q = list_q.bind(s);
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
    let _ = page;
    Ok(Json(Paginated::new(items, total, &pagination)))
}

async fn create_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateProductRequest>,
) -> Result<(StatusCode, Json<ApiResponse<ProductRow>>)> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let row = insert_product(&state.pool, &store_id, &req).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(row))))
}

async fn bulk_products(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<BulkProductsRequest>,
) -> Result<Json<ApiResponse<BulkProductsResponse>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    if req.products.is_empty() {
        return Err(ApiError::BadRequest("products must not be empty".into()));
    }
    if req.products.len() > 500 {
        return Err(ApiError::BadRequest(
            "at most 500 products per bulk request".into(),
        ));
    }
    let mut created = Vec::new();
    let mut failed = Vec::new();
    for (i, item) in req.products.iter().enumerate() {
        match insert_product(&state.pool, &store_id, item).await {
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

/// Response for a successful product-image upload.
#[derive(Debug, Serialize)]
struct UploadedImage {
    url: String,
    filename: String,
    size_bytes: usize,
    content_type: String,
}

/// `POST /api/v1/seller/products/:id/images` (W8, 2026-11-28).
///
/// Upload one product image: multipart form, field `"image"`, jpg/png/webp
/// only, max 5 MB. The file is stored as `<uuid>.<ext>` under
/// `backend/uploads/` and its public URL is appended to the product's
/// `product_images` (and becomes the thumbnail when the product has none
/// yet). Only the owning seller (or an admin) may upload to a product;
/// unknown product → 404, another store's product → 403.
async fn upload_product_image(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(product_id): Path<String>,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<ApiResponse<UploadedImage>>)> {
    require_seller(&auth)?;
    let own = own_store_id(&state.pool, &auth).await?;
    let store = product_store_id(&state.pool, &product_id).await?;
    let Some(store_id) = store else {
        return Err(ApiError::NotFound("product not found".into()));
    };
    check_store_ownership(&auth, &own, &Some(store_id))?;

    // First `image` field wins; any other form fields are ignored. The
    // field is fully consumed inside its loop iteration: a `Field`
    // borrows the multipart stream, so it cannot be held across
    // iterations.
    let mut found: Option<(String, String, Vec<u8>)> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|e| ApiError::BadRequest(format!("invalid multipart body: {e}")))?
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
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|e| ApiError::BadRequest(format!("failed to read uploaded image: {e}")))?
        {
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
    let Some((ext, content_type, bytes)) = found else {
        return Err(ApiError::BadRequest(
            "missing multipart field \"image\"".into(),
        ));
    };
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
    let insert = async {
        let mut tx = state.pool.begin().await?;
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
    check_store_ownership(&auth, &own, &Some(s))?;
    if let Some(name) = &req.name {
        if name.trim().is_empty() || name.len() > 120 {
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
        if status != "active" && status != "draft" {
            return Err(ApiError::BadRequest(
                "status must be 'active' or 'draft'".into(),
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
    let price = req.price.unwrap_or(current.row.price);
    let original = req.original.unwrap_or(current.row.original);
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
                })
                .collect(),
        ),
    };
    validate_product(&CreateProductRequest {
        category: req
            .category
            .clone()
            .unwrap_or_else(|| current.row.category.clone()),
        sub: req.sub.clone().or_else(|| current.row.sub.clone()),
        name: req.name.clone().unwrap_or_else(|| current.row.name.clone()),
        description: req
            .description
            .clone()
            .or(Some(current.description.clone())),
        price,
        original: Some(original),
        discount: req.discount,
        stock: Some(req.stock.unwrap_or(current.row.stock)),
        brand: req.brand.clone().or_else(|| current.row.brand.clone()),
        choice: Some(req.choice.unwrap_or(current.row.choice)),
        free_shipping: Some(req.free_shipping.unwrap_or(current.row.free_shipping)),
        max_per_shopper: req.max_per_shopper.or(current.max_per_shopper),
        attributes: req.attributes.clone(),
        variants: merged_variants,
        images: req.images.clone(),
        coupon: None,
        status: req.status.clone().or(Some(current.row.status.clone())),
    })?;
    // B4-15: `sub`, when supplied, must belong to the merged category.
    if let Some(sub) = &req.sub {
        let category = req.category.as_deref().unwrap_or(&current.row.category);
        let sub_ok: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ? AND parent_id = ?")
                .bind(sub)
                .bind(category)
                .fetch_one(&state.pool)
                .await?;
        if sub_ok == 0 {
            return Err(ApiError::BadRequest(format!(
                "unknown subcategory '{sub}' for category '{category}'"
            )));
        }
    }
    let discount = req.discount.unwrap_or_else(|| {
        if original > price {
            (original - price) * 100 / original
        } else {
            0
        }
    });
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE products SET category = ?, sub = ?, name = ?, description = ?, price = ?,
         original = ?, discount = ?, stock = ?, brand = ?, choice = ?, free_shipping = ?,
         max_per_shopper = ?, status = ? WHERE id = ?",
    )
    .bind(req.category.as_deref().unwrap_or(&current.row.category))
    .bind(req.sub.as_ref().or(current.row.sub.as_ref()))
    .bind(req.name.as_deref().unwrap_or(&current.row.name))
    .bind(req.description.as_deref().unwrap_or(&current.description))
    .bind(price)
    .bind(original)
    .bind(discount)
    .bind(req.stock.unwrap_or(current.row.stock))
    .bind(req.brand.as_ref().or(current.row.brand.as_ref()))
    .bind(req.choice.unwrap_or(current.row.choice))
    .bind(req.free_shipping.unwrap_or(current.row.free_shipping))
    .bind(req.max_per_shopper.or(current.max_per_shopper))
    .bind(req.status.as_deref().unwrap_or(&current.row.status))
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
            if v.name.trim().is_empty() {
                return Err(ApiError::BadRequest("variant name is required".into()));
            }
        }
        let mut ids_by_name: std::collections::HashMap<String, String> =
            std::collections::HashMap::new();
        for v in &current.variants {
            ids_by_name
                .entry(v.name.clone())
                .or_insert_with(|| v.id.clone());
        }
        let old_ids: std::collections::HashSet<String> =
            current.variants.iter().map(|v| v.id.clone()).collect();
        let mut reused: std::collections::HashSet<String> = std::collections::HashSet::new();
        let mut leftover_old: Vec<String> = current.variants.iter().map(|v| v.id.clone()).collect();
        for v in variants {
            let keep_id = ids_by_name
                .get(v.name.trim())
                .filter(|vid| reused.insert((*vid).clone()));
            let variant_id = match keep_id {
                Some(vid) => {
                    leftover_old.retain(|id| id != vid);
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
                    "UPDATE product_variants SET name = ?, price_delta = ?, stock = ? WHERE id = ?",
                )
                .bind(v.name.trim())
                .bind(v.price_delta.unwrap_or(0))
                .bind(v.stock.unwrap_or(0))
                .bind(&variant_id)
                .execute(&mut *tx)
                .await?;
            } else {
                sqlx::query(
                    "INSERT INTO product_variants (id, product_id, name, price_delta, stock)
                     VALUES (?, ?, ?, ?, ?)",
                )
                .bind(variant_id)
                .bind(&id)
                .bind(v.name.trim())
                .bind(v.price_delta.unwrap_or(0))
                .bind(v.stock.unwrap_or(0))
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
    if let Some(images) = &req.images {
        sqlx::query("DELETE FROM product_images WHERE product_id = ?")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        for (i, url) in images.iter().enumerate() {
            if url.trim().is_empty() {
                continue;
            }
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
    check_store_ownership(&auth, &own, &Some(s))?;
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
    sqlx::query("UPDATE products SET deleted = 1 WHERE id = ?")
        .bind(&id)
        .execute(&state.pool)
        .await?;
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
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE store_id = ? AND deleted = 0")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    let rows = sqlx::query(
        "SELECT * FROM products WHERE store_id = ? AND deleted = 0
         ORDER BY name LIMIT ? OFFSET ?",
    )
    .bind(&store_id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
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
                .push(VariantView {
                    id: v.try_get("id")?,
                    name: v.try_get("name")?,
                    price_delta: v.try_get("price_delta")?,
                    stock: v.try_get("stock")?,
                });
        }
    }
    let mut out = Vec::new();
    for r in &rows {
        let product_id: String = r.try_get("id")?;
        let stock: i64 = r.try_get("stock")?;
        let variants = variants_by_product.remove(&product_id).unwrap_or_default();
        let low_stock =
            stock <= LOW_STOCK_THRESHOLD || variants.iter().any(|v| v.stock <= LOW_STOCK_THRESHOLD);
        if filter.low_stock_only.unwrap_or(false) && !low_stock {
            continue;
        }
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
    check_store_ownership(&auth, &own, &Some(s))?;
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
            if stock < 0 {
                return Err(ApiError::BadRequest("variant stock must be >= 0".into()));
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
        variants.push(VariantView {
            id: v.try_get("id")?,
            name: v.try_get("name")?,
            price_delta: v.try_get("price_delta")?,
            stock: v.try_get("stock")?,
        });
    }
    let low_stock =
        stock <= LOW_STOCK_THRESHOLD || variants.iter().any(|v| v.stock <= LOW_STOCK_THRESHOLD);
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
    if stock < 0 {
        return Err(ApiError::BadRequest("variant stock must be >= 0".into()));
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
    sqlx::query("UPDATE product_variants SET stock = ? WHERE id = ?")
        .bind(stock)
        .bind(&variant_id)
        .execute(&state.pool)
        .await?;
    let row = sqlx::query("SELECT * FROM product_variants WHERE id = ?")
        .bind(&variant_id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(VariantView {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        price_delta: row.try_get("price_delta")?,
        stock: row.try_get("stock")?,
    })))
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

/// Restore product + variant stock for every item of an order, inside
/// the caller's transaction (mirrors the buyer-cancel path in
/// `orders.rs`). Variants are matched by `variant_id` when recorded
/// (migration 005); when that id matches 0 rows — e.g. the variant was
/// renamed after a variant-UUID-preserving update, or the row predates
/// the id — fall back to a variant-name match (B3-11). `sold` is
/// decremented by the restored quantity, floored at 0.
async fn restore_order_stock(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
) -> Result<()> {
    let items = sqlx::query(
        "SELECT product_id, variant_id, variant_name, qty FROM order_items WHERE order_id = ?",
    )
    .bind(order_id)
    .fetch_all(&mut **tx)
    .await?;
    for r in &items {
        let product_id: Option<String> = r.try_get("product_id")?;
        let qty: i64 = r.try_get("qty")?;
        let Some(pid) = product_id else { continue };
        // `sold` falls by the restored quantity, floored at 0.
        sqlx::query("UPDATE products SET stock = stock + ?, sold = MAX(sold - ?, 0) WHERE id = ?")
            .bind(qty)
            .bind(qty)
            .bind(&pid)
            .execute(&mut **tx)
            .await?;
        let variant_id: Option<String> = r.try_get("variant_id").unwrap_or(None);
        let variant_name: Option<String> = r.try_get("variant_name").unwrap_or(None);
        // Variant first by id; a 0-row id match falls back to the name
        // (renamed variant / legacy row without a recorded id).
        let mut vid = variant_id.clone();
        if let Some(id) = &vid {
            let hit = sqlx::query("UPDATE product_variants SET stock = stock + ? WHERE id = ?")
                .bind(qty)
                .bind(id)
                .execute(&mut **tx)
                .await?;
            if hit.rows_affected() == 0 {
                vid = None;
            }
        }
        if vid.is_none() {
            if let Some(vname) = variant_name {
                vid = sqlx::query_scalar(
                    "SELECT id FROM product_variants WHERE product_id = ? AND name = ?",
                )
                .bind(&pid)
                .bind(&vname)
                .fetch_optional(&mut **tx)
                .await?;
                if let Some(id) = &vid {
                    sqlx::query("UPDATE product_variants SET stock = stock + ? WHERE id = ?")
                        .bind(qty)
                        .bind(id)
                        .execute(&mut **tx)
                        .await?;
                }
            }
        }
    }
    Ok(())
}

/// Refund `coins` (coin units) to a user inside the caller's
/// transaction: a `coins_ledger` row (reason `refund`) with a
/// recomputed `balance_after`. No-op when `coins <= 0`.
async fn refund_coins_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    order_id: &str,
    coins: i64,
) -> Result<()> {
    if coins <= 0 {
        return Ok(());
    }
    let balance = coins_balance(&mut **tx, user_id).await?;
    sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after)
         VALUES (?, ?, ?, 'refund', ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(coins)
    .bind(order_id)
    .bind(balance + coins)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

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
    // Slice B2 (PK-E C-19): persist tracking on the order row when
    // shipping (in addition to the history note above).
    if req.status == "shipped" && (courier.is_some() || tracking.is_some()) {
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
        // Seller-cancel mirrors buyer-cancel: restore product + variant
        // stock and refund the buyer's spent coins, in the same tx.
        let order_meta = sqlx::query("SELECT user_id, coins_used FROM orders WHERE id = ?")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
        let buyer_id: String = order_meta.try_get("user_id")?;
        let coins_used: i64 = order_meta.try_get("coins_used")?;
        restore_order_stock(&mut tx, &id).await?;
        refund_coins_in_tx(&mut tx, &buyer_id, &id, coins_used).await?;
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
        Some(&format!("/orders/{id}")),
    )
    .await;
    Ok(Json(ApiResponse::new(
        fetch_order_detail(&state.pool, &id).await?,
    )))
}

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
    let new_method = method.clone().unwrap_or_else(|| old_method.clone());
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
        "SELECT d.* FROM disputes d WHERE 1 = 1 {store_sql} {status_sql}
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

async fn fetch_dispute(pool: &SqlitePool, id: &str) -> Result<DisputeRow> {
    let row = sqlx::query("SELECT * FROM disputes WHERE id = ?")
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
    let reply = match &current.seller_reply {
        Some(prev) if !prev.is_empty() => format!("{prev}\n{}", req.message.trim()),
        _ => req.message.trim().to_string(),
    };
    // A seller reply moves an open dispute to waiting_seller (waiting on
    // the buyer); other statuses are left alone.
    let new_status = if current.status == "open" {
        "waiting_seller"
    } else {
        current.status.as_str()
    };
    // B5-12: the reply is also stored as a timestamped thread row in
    // dispute_messages (005); seller_reply keeps the appended legacy
    // string for existing readers.
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO dispute_messages (id, dispute_id, author_role, body) VALUES (?, ?, 'seller', ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(req.message.trim())
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE disputes SET seller_reply = ?, status = ?, updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&reply)
    .bind(new_status)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // B5-09: notify the buyer that the seller replied.
    let _ = notify(
        &state.pool,
        &current.user_id,
        "dispute",
        &format!(
            "Seller replied on your dispute for order {}",
            current.order_id
        ),
        req.message.trim(),
        Some(&current.order_id),
        Some(&format!("/disputes/{id}")),
    )
    .await;
    Ok(Json(ApiResponse::new(
        fetch_dispute(&state.pool, &id).await?,
    )))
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
    let order = fetch_order_detail(&state.pool, &current.order_id).await?;
    // B4-10: a dispute on an already-cancelled order cannot be resolved
    // with a refund — the buyer cancel already refunded its coins and
    // restored its stock, so resolving here would double-count.
    if order.row.status == "cancelled" {
        return Err(ApiError::Conflict(
            "cannot resolve a dispute for a cancelled order".into(),
        ));
    }
    let coins_used: i64 = sqlx::query_scalar("SELECT coins_used FROM orders WHERE id = ?")
        .bind(&current.order_id)
        .fetch_one(&state.pool)
        .await?;
    // A refund defaults to the UNREFUNDED remainder (total − already
    // refunded), not the full order total: defaulting to the full total
    // after a partial refund tripped the `amount > unrefunded` check
    // and 400d a legitimate resolve.
    let refund_amount = if req.resolution == "refund" {
        let unrefunded = (order.row.total - order.row.refund_total).max(0);
        let amount = req.refund_amount.unwrap_or(unrefunded);
        if amount <= 0 || amount > order.row.total - order.row.refund_total {
            return Err(ApiError::BadRequest(
                "refund_amount must be > 0 and no more than the unrefunded order total".into(),
            ));
        }
        Some(amount)
    } else {
        None
    };
    // B4-10/B5-13: coins to return. A full refund returns all coins not
    // already refunded; a partial refund returns a pro-rata share of
    // the remaining coins.
    let refund_coins = match refund_amount {
        Some(amount) if coins_used > 0 => {
            let already_refunded: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger
                 WHERE order_id = ? AND reason = 'refund'",
            )
            .bind(&current.order_id)
            .fetch_one(&state.pool)
            .await?;
            let remaining_coins = (coins_used - already_refunded).max(0);
            let unrefunded = (order.row.total - order.row.refund_total).max(1);
            if amount >= unrefunded {
                remaining_coins
            } else {
                remaining_coins * amount / unrefunded
            }
        }
        _ => 0,
    };
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "UPDATE disputes SET status = 'resolved', resolution = ?, resolution_note = ?,
         refund_amount = ?, resolved_at = datetime('now'), updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&req.resolution)
    .bind(&req.note)
    .bind(refund_amount)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if let Some(amount) = refund_amount {
        sqlx::query("UPDATE orders SET refund_total = refund_total + ? WHERE id = ?")
            .bind(amount)
            .bind(&current.order_id)
            .execute(&mut *tx)
            .await?;
    }
    // B4-10: refund/replace resolutions return the item to inventory.
    if req.resolution == "refund" || req.resolution == "replace" {
        restore_order_stock(&mut tx, &current.order_id).await?;
    }
    refund_coins_in_tx(&mut tx, &order.user_id, &current.order_id, refund_coins).await?;
    tx.commit().await?;
    let _ = notify(
        &state.pool,
        &current.user_id,
        "dispute",
        &format!(
            "Your dispute on order {} was resolved ({})",
            order.row.order_number, req.resolution
        ),
        req.note.as_deref().unwrap_or(""),
        Some(&current.order_id),
        Some(&format!("/disputes/{id}")),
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
    sqlx::query(
        "UPDATE disputes SET status = 'escalated', escalated_at = datetime('now'), \
         updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&id)
    .execute(&state.pool)
    .await?;
    let _ = notify(
        &state.pool,
        &current.user_id,
        "dispute",
        &format!(
            "Seller escalated the dispute on order {} to mediation",
            current.order_id
        ),
        "",
        Some(&current.order_id),
        Some(&format!("/disputes/{id}")),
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

/// POST /seller/disputes/:id/counter-offer — the seller proposes a
/// refund amount (slice B2, PK-E C-22). Only on an open dispute
/// (`open`/`waiting_seller`/`escalated`) for the seller's own store,
/// amount > 0 and no more than the order's unrefunded total. Sets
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
    let unrefunded = (order.row.total - order.row.refund_total).max(0);
    if req.amount > unrefunded {
        return Err(ApiError::BadRequest(format!(
            "counter-offer amount must be no more than the unrefunded order total (৳{unrefunded})"
        )));
    }
    sqlx::query(
        "UPDATE disputes SET counter_offer_amount = ?, counter_offer_by = 'seller', \
         counter_offer_status = 'pending', updated_at = datetime('now') WHERE id = ?",
    )
    .bind(req.amount)
    .bind(&id)
    .execute(&state.pool)
    .await?;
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
        Some(&format!("/disputes/{id}")),
    )
    .await;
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
    per_order: Vec<FinanceOrderRow>,
}

/// Combine fetched finance rows into totals. Fee policy (B4-03/B4-08,
/// decided): fee = 5% of the GOODS total (`subtotal − discount_total −
/// coins_discount`, shipping excluded); on a refund the fee reverses on
/// the refunded amount and the net is floored at 0, so
/// `net_revenue = gross − fee − refunded` still reconciles exactly.
fn combine_finances(
    completed: Vec<(String, String, i64, i64, String)>,
    pending: Vec<(i64, i64)>,
    withdrawn: i64,
    pending_withdrawals: i64,
) -> FinanceTotals {
    let mut gross = 0i64;
    let mut fee = 0i64;
    let mut refunded = 0i64;
    let mut per_order = Vec::new();
    for (order_id, order_number, goods, refund, status) in completed {
        let f = fee_for(goods.saturating_sub(refund));
        gross += goods;
        fee += f;
        refunded += refund;
        per_order.push(FinanceOrderRow {
            order_id,
            order_number,
            total: goods,
            fee: f,
            refunded: refund,
            net: net_for(goods, refund),
            status,
        });
    }
    let mut pending_payout = 0i64;
    for (goods, refund) in pending {
        pending_payout += net_for(goods, refund);
    }
    let net_revenue = gross - fee - refunded;
    FinanceTotals {
        gross_revenue: gross,
        fee_5_percent: fee,
        net_revenue,
        pending_payout,
        available_balance: net_revenue - withdrawn,
        pending_withdrawals,
        per_order,
    }
}

async fn compute_finances(pool: &SqlitePool, store_id: &str) -> Result<FinanceTotals> {
    let completed_rows = sqlx::query(
        "SELECT id, order_number,
                subtotal - discount_total - coins_discount AS goods,
                refund_total, status FROM orders
         WHERE store_id = ? AND status = 'completed' ORDER BY placed_at",
    )
    .bind(store_id)
    .fetch_all(pool)
    .await?;
    let mut completed = Vec::new();
    for o in &completed_rows {
        completed.push((
            o.try_get::<String, _>("id")?,
            o.try_get::<String, _>("order_number")?,
            o.try_get::<i64, _>("goods")?.max(0),
            o.try_get::<i64, _>("refund_total").unwrap_or(0),
            o.try_get::<String, _>("status")?,
        ));
    }
    // Pending payout: net value of orders not yet completed/cancelled.
    let pending_rows = sqlx::query(
        "SELECT subtotal - discount_total - coins_discount AS goods, refund_total FROM orders
         WHERE store_id = ? AND status IN ('placed', 'confirmed', 'shipped', 'delivered')",
    )
    .bind(store_id)
    .fetch_all(pool)
    .await?;
    let mut pending = Vec::new();
    for o in &pending_rows {
        pending.push((
            o.try_get::<i64, _>("goods")?.max(0),
            o.try_get::<i64, _>("refund_total").unwrap_or(0),
        ));
    }
    let withdrawn: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals
         WHERE store_id = ? AND status IN ('pending', 'completed')",
    )
    .bind(store_id)
    .fetch_one(pool)
    .await?;
    let pending_withdrawals: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals
         WHERE store_id = ? AND status = 'pending'",
    )
    .bind(store_id)
    .fetch_one(pool)
    .await?;
    Ok(combine_finances(
        completed,
        pending,
        withdrawn,
        pending_withdrawals,
    ))
}

/// Same as `compute_finances`, but reading inside the caller's
/// transaction (B4-04: the withdrawal check re-reads the balance in-tx).
async fn compute_finances_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    store_id: &str,
) -> Result<FinanceTotals> {
    let completed_rows = sqlx::query(
        "SELECT id, order_number,
                subtotal - discount_total - coins_discount AS goods,
                refund_total, status FROM orders
         WHERE store_id = ? AND status = 'completed' ORDER BY placed_at",
    )
    .bind(store_id)
    .fetch_all(&mut **tx)
    .await?;
    let mut completed = Vec::new();
    for o in &completed_rows {
        completed.push((
            o.try_get::<String, _>("id")?,
            o.try_get::<String, _>("order_number")?,
            o.try_get::<i64, _>("goods")?.max(0),
            o.try_get::<i64, _>("refund_total").unwrap_or(0),
            o.try_get::<String, _>("status")?,
        ));
    }
    let pending_rows = sqlx::query(
        "SELECT subtotal - discount_total - coins_discount AS goods, refund_total FROM orders
         WHERE store_id = ? AND status IN ('placed', 'confirmed', 'shipped', 'delivered')",
    )
    .bind(store_id)
    .fetch_all(&mut **tx)
    .await?;
    let mut pending = Vec::new();
    for o in &pending_rows {
        pending.push((
            o.try_get::<i64, _>("goods")?.max(0),
            o.try_get::<i64, _>("refund_total").unwrap_or(0),
        ));
    }
    let withdrawn: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals
         WHERE store_id = ? AND status IN ('pending', 'completed')",
    )
    .bind(store_id)
    .fetch_one(&mut **tx)
    .await?;
    let pending_withdrawals: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals
         WHERE store_id = ? AND status = 'pending'",
    )
    .bind(store_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(combine_finances(
        completed,
        pending,
        withdrawn,
        pending_withdrawals,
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
        per_order: fin.per_order,
    })))
}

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
    let store = fetch_store(&state.pool, &store_id).await?;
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
    let fin = compute_finances_in_tx(&mut tx, &store_id).await?;
    if req.amount > fin.available_balance {
        return Err(ApiError::BadRequest(format!(
            "amount exceeds available balance ৳{}",
            fin.available_balance
        )));
    }
    let method = req
        .method
        .clone()
        .or(store.payout_method.clone())
        .unwrap_or_else(|| "bKash".to_string());
    // DEMO ONLY: no real money moves. The row is a "withdrawal requested"
    // record (status pending); a real payout integration would settle it.
    let reference = format!(
        "PY-{}-{}",
        Utc::now().format("%Y"),
        Uuid::new_v4().to_string()[..8].to_uppercase()
    );
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO seller_withdrawals (id, store_id, user_id, amount, method, status, reference)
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
    tx.commit().await?;
    let _ = notify(
        &state.pool,
        &auth.user_id,
        "payout",
        &format!("Payout requested: ৳{} via {method}", req.amount),
        "Demo only — no real money moves. Arrives in 1–2 working days (demo).",
        None,
        None,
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
        "demo": true,
        "note": "Demo only — no real money moves.",
    }))))
}

// ---------------------------------------------------------------------------
// Analytics
// ---------------------------------------------------------------------------

async fn get_analytics(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<AnalyticsView>>> {
    require_seller(&auth)?;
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
         AND date(placed_at, '+6 hours') >= date('now', '+6 hours', '-13 days')
         GROUP BY d ORDER BY d",
    )
    .bind(&store_id)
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
    for i in (0..14).rev() {
        let date = today - chrono::Duration::days(i);
        let key = date.format("%Y-%m-%d").to_string();
        let (sales, orders) = by_day.get(&key).copied().unwrap_or((0, 0));
        sales_by_day.push(SalesDay {
            date: key,
            sales,
            orders,
        });
    }
    let top_rows = sqlx::query(
        "SELECT oi.product_id, oi.name, COALESCE(SUM(oi.qty), 0) AS qty,
                COALESCE(SUM(oi.line_total), 0) AS revenue
         FROM order_items oi JOIN orders o ON o.id = oi.order_id
         WHERE o.store_id = ? AND o.status <> 'cancelled'
         GROUP BY oi.product_id, oi.name ORDER BY qty DESC LIMIT 10",
    )
    .bind(&store_id)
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
        sales_by_day,
        top_products,
        orders_by_status,
    })))
}

// ---------------------------------------------------------------------------
// Coupons (seller)
// ---------------------------------------------------------------------------

fn coupon_view_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<CouponView> {
    let active: i64 = row.try_get("active")?;
    let is_select: i64 = row.try_get("is_select")?;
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
    })
}

async fn list_coupons(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Vec<CouponView>>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
    let rows = sqlx::query(
        "SELECT * FROM product_coupons
         WHERE store_id = ? OR product_id IN (SELECT id FROM products WHERE store_id = ?)
         ORDER BY code",
    )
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

async fn create_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateCouponRequest>,
) -> Result<Json<ApiResponse<CouponView>>> {
    require_seller(&auth)?;
    let store_id = require_own_store(&state.pool, &auth).await?;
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
    let row = sqlx::query("SELECT * FROM product_coupons WHERE code = ?")
        .bind(&code)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(coupon_view_from_row(&row)?)))
}

/// Find a coupon the seller owns (store-scoped, or product-scoped via
/// an owned product). Admins bypass. 404 when unknown, 403 when another
/// store's.
async fn own_coupon(pool: &SqlitePool, user: &AuthUser, coupon_id: &str) -> Result<CouponView> {
    let row = sqlx::query("SELECT * FROM product_coupons WHERE id = ?")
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
        return Err(ApiError::Forbidden(
            "this coupon belongs to another store".into(),
        ));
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
    if let Some(kind) = &req.kind {
        if kind != &current.kind {
            return Err(ApiError::BadRequest(
                "coupon kind is immutable (create a new coupon instead)".into(),
            ));
        }
    }
    let merged = CouponInput {
        code: current.code.clone(),
        kind: current.kind.clone(),
        percent: Some(req.percent.unwrap_or(current.percent)),
        off: Some(req.off.unwrap_or(current.off)),
        min_spend: Some(req.min_spend.unwrap_or(current.min_spend)),
        max_discount: req.max_discount.or(current.max_discount),
        expires_at: req.expires_at.clone().or(current.expires_at.clone()),
        is_select: req.is_select.or(Some(current.is_select)),
    };
    validate_coupon_input(&merged, current.product_id.as_deref())?;
    sqlx::query(
        "UPDATE product_coupons SET percent = ?, off = ?, min_spend = ?,
         max_discount = ?, expires_at = ?, active = ?, is_select = ? WHERE id = ?",
    )
    .bind(merged.percent.unwrap_or(0))
    .bind(merged.off.unwrap_or(0))
    .bind(merged.min_spend.unwrap_or(0))
    .bind(merged.max_discount)
    .bind(merged.expires_at.as_deref())
    .bind(req.active.unwrap_or(current.active) as i64)
    .bind(merged.is_select.unwrap_or(false) as i64)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    let row = sqlx::query("SELECT * FROM product_coupons WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(coupon_view_from_row(&row)?)))
}

/// DELETE /seller/coupons/:id (B4-05) — deactivates the coupon
/// (ownership-scoped); the row is kept for redemption history.
async fn delete_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<CouponView>>> {
    require_seller(&auth)?;
    own_coupon(&state.pool, &auth, &id).await?;
    sqlx::query("UPDATE product_coupons SET active = 0 WHERE id = ?")
        .bind(&id)
        .execute(&state.pool)
        .await?;
    let row = sqlx::query("SELECT * FROM product_coupons WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    let mut view = coupon_view_from_row(&row)?;
    view.active = false;
    Ok(Json(ApiResponse::new(view)))
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite only — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> SqlitePool {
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
        pool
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
        let pool = test_pool().await;
        let state = test_state(pool);
        let mut req = register_req("agree@nook.test", "Agree Store");
        req.agreement_accepted = false;
        let err = register(State(state), Json(req)).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn register_duplicate_email_and_slug_conflict() {
        let pool = test_pool().await;
        let state = test_state(pool.clone());
        let ok = register(
            State(state.clone()),
            Json(register_req("dup@nook.test", "Dup Store")),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.store.slug, "dup-store");
        assert!(!ok.data.token.is_empty());
        // Same e-mail, different store name → 409.
        let err = register(
            State(state.clone()),
            Json(register_req("dup@nook.test", "Other Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        // Different e-mail, same store name/slug → 409.
        let err = register(
            State(state.clone()),
            Json(register_req("other@nook.test", "Dup Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn seller_b_cannot_read_seller_a_product() {
        let pool = test_pool().await;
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
        // Seller B gets 403.
        let err = get_product(
            State(state.clone()),
            auth(&b_id, "b@nook.test", "seller"),
            Path(pid.clone()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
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
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
    async fn withdraw_rereads_balance_and_validates_method() {
        // B4-04: after withdrawing the full balance, a second withdrawal
        // is rejected (balance re-read in-tx); B4-13: bad method is 400.
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
        };
        let mut bad = base();
        bad.stock = Some(-5);
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = base();
        bad.discount = Some(90); // price == original → implies 0%
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = base();
        bad.variants = Some(vec![VariantInput {
            name: "XL".into(),
            price_delta: Some(-999_999),
            stock: Some(5),
        }]);
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = base();
        bad.max_per_shopper = Some(0);
        assert!(matches!(
            patch(bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        // A consistent patch succeeds and recomputes the discount.
        let mut good = base();
        good.price = Some(1200);
        good.original = Some(2000);
        let ok = patch(good).await.unwrap();
        assert_eq!(ok.data.row.price, 1200);
        assert_eq!(ok.data.row.discount, 40);
    }

    #[tokio::test]
    async fn seller_cancel_restores_stock_and_coins() {
        // B4-02: seller-cancel mirrors buyer-cancel in the same tx.
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
    }

    #[tokio::test]
    async fn draft_strips_password_keys_and_caps_size() {
        // B4-01/B4-16: password-like keys never persist; >64 KB is 400.
        let pool = test_pool().await;
        let state = test_state(pool);
        let _ = save_draft(
            State(state.clone()),
            Json(DraftRequest {
                step: 1,
                email: "Draft@nook.test".into(),
                data: json!({"name": "Draft Seller", "password": "secret123", "account_password": "x"}),
            }),
        )
        .await
        .unwrap();
        let got = get_draft(
            State(state.clone()),
            Query(DraftQuery {
                email: Some("draft@nook.test".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(got.data.data["name"], "Draft Seller");
        assert!(got.data.data.get("password").is_none());
        assert!(got.data.data.get("account_password").is_none());
        let big = "x".repeat(70 * 1024);
        let err = save_draft(
            State(state.clone()),
            Json(DraftRequest {
                step: 2,
                email: "draft@nook.test".into(),
                data: json!({"blob": big}),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn register_normalizes_email_and_is_neutral_on_conflict() {
        // B4-14/B1-06: `Dup@...` registers once, lowercased; the second
        // attempt (either case) gets the same neutral 409.
        let pool = test_pool().await;
        let state = test_state(pool.clone());
        let ok = register(
            State(state.clone()),
            Json(register_req("Dup@nook.test", "Case Store")),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.user.email, "dup@nook.test");
        assert_eq!(ok.data.store.status, "active");
        let err = register(
            State(state.clone()),
            Json(register_req("DUP@nook.test", "Other Store")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("those details"));
    }

    #[tokio::test]
    async fn draft_roundtrip_merges_steps() {
        let pool = test_pool().await;
        let state = test_state(pool);
        let _ = save_draft(
            State(state.clone()),
            Json(DraftRequest {
                step: 1,
                email: "draft@nook.test".into(),
                data: json!({"name": "Draft Seller"}),
            }),
        )
        .await
        .unwrap();
        let _ = save_draft(
            State(state.clone()),
            Json(DraftRequest {
                step: 4,
                email: "draft@nook.test".into(),
                data: json!({"storeName": "Draft Store"}),
            }),
        )
        .await
        .unwrap();
        let got = get_draft(
            State(state.clone()),
            Query(DraftQuery {
                email: Some("draft@nook.test".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(got.data.step, 4);
        assert_eq!(got.data.data["name"], "Draft Seller");
        assert_eq!(got.data.data["storeName"], "Draft Store");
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

    #[tokio::test]
    async fn upload_image_happy_path_serves_back_and_attaches() {
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
    async fn upload_image_forbidden_for_other_store() {
        let pool = test_pool().await;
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
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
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
        let pool = test_pool().await;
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
        let pool = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "ship@nook.test", "ship-store").await;
        let buyer_id = make_buyer(&pool, "ship-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "placed").await;
        let seller = auth(&seller_id, "ship@nook.test", "seller");
        let updated = update_order_shipping(
            State(state.clone()),
            seller.clone(),
            Path(order_id.clone()),
            Json(UpdateShippingRequest {
                shipping_method: Some("express".into()),
                shipping_fee: Some(150),
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.row.shipping_fee, 150);
        assert_eq!(updated.data.shipping_method, "express");
        assert_eq!(updated.data.row.total, 500 + 150);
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
                courier: None,
                tracking_number: None,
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
        let pool = test_pool().await;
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
        // Another store's seller → 403.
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
            ApiError::Forbidden(_)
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
        let pool = test_pool().await;
        let state = test_state(pool.clone());
        let mut req = register_req("common@nook.test", "Common Store");
        req.account.password = "password123".into();
        assert!(matches!(
            register(State(state.clone()), Json(req)).await.unwrap_err(),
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
        let ok = register(State(state.clone()), Json(req)).await.unwrap();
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
    async fn seller_escalate_dispute_flow() {
        // S9: open → escalated 200; repeat → 409; resolved → 409.
        let pool = test_pool().await;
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
        // Another store's seller → 403.
        let (other_id, _) = make_seller(&pool, "esc2@nook.test", "esc2-store").await;
        assert!(matches!(
            escalate_dispute(
                State(state.clone()),
                auth(&other_id, "esc2@nook.test", "seller"),
                Path(dispute_id.clone())
            )
            .await
            .unwrap_err(),
            ApiError::Forbidden(_)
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
        let pool = test_pool().await;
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
        // S9: after a partial refund, a resolve with no refund_amount
        // defaults to total − already refunded, not the full total.
        let pool = test_pool().await;
        let state = test_state(pool.clone());
        let (seller_id, store_id) = make_seller(&pool, "rem@nook.test", "rem-store").await;
        let buyer_id = make_buyer(&pool, "rem-buyer@nook.test").await;
        let order_id = make_order(&pool, &buyer_id, &store_id, "delivered").await;
        // Order total is 560; record a 200 partial refund first.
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
        // Default is the 360 remainder, not the 560 full total.
        assert_eq!(resolved.data.refund_amount, Some(360));
        let refund_total: i64 = sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(refund_total, 560);
    }

    #[tokio::test]
    async fn update_product_preserves_variant_ids_on_rename() {
        // S2: a variant PATCH that renames a variant must keep its UUID
        // so a later cancel still restores that variant's stock.
        let pool = test_pool().await;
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
                    },
                    VariantInput {
                        name: "Blue".into(),
                        price_delta: Some(0),
                        stock: Some(5),
                    },
                ]),
                images: None,
                coupon: None,
                status: None,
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
        // Pretend the order had raised `sold` by 2 at checkout.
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
                    },
                    VariantInput {
                        name: "Blue".into(),
                        price_delta: Some(0),
                        stock: Some(5),
                    },
                ]),
                images: None,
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
        restore_order_stock(&mut tx, &order_id).await.unwrap();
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
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
}
