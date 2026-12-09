//! Admin Dashboard API (2026-12-09) — every endpoint under
//! `/api/v1/admin/...`, admin-role only (`require_role(&["admin"])`
//! first in every handler; `AuthUser` re-reads the live role).
//!
//! Honesty rules (brief §0/§10/§17, same as affiliate.rs/seller.rs):
//! * No payment gateway, ledger or settlement rail exists. Finance
//!   figures are DERIVED from `orders` / `seller_withdrawals` /
//!   dispute refunds and labelled as such; withdrawal/dispute
//!   mutations only change the record status and answer
//!   `money_moved: false`. Nothing here claims money was sent.
//! * Marketplace commission is the existing 5% fee on the GOODS
//!   total (`subtotal - discount_total - coins_discount`, shipping
//!   excluded) — `crate::models::seller::fee_for` / `goods_total`.
//!   `gross_sales` (order totals) is never labelled platform revenue;
//!   `commission_revenue` is that 5% on non-cancelled orders.
//! * Affiliate commission rate is NOT set anywhere
//!   (`affiliates.commission_rate` stays NULL until a campaign sets
//!   it, migration 031) — reported as-is, never invented.
//! * Statuses are the real DB CHECK values only:
//!   orders placed|confirmed|shipped|delivered|completed|cancelled
//!   (transitions = `models::seller::allowed_transition`),
//!   products active|draft, disputes
//!   open|waiting_seller|escalated|resolved|closed, ipr_reports
//!   received|under_review|action_taken|rejected|closed (same
//!   transition table as `slice_b4::review_ipr`), affiliates
//!   pending|approved|rejected|suspended, affiliate_commissions
//!   pending|approved|rejected, seller_withdrawals
//!   pending|completed|failed|cancelled (there is NO
//!   approved/rejected withdrawal status in the schema — the brief's
//!   wording cannot be stored, so those values are rejected 422),
//!   contact_messages new|read|resolved.
//! * Every mutation writes an `admin_audit_log` row (migration 027)
//!   in the same transaction as the change. The table has no reason
//!   column, so the admin-supplied reason is validated and echoed in
//!   the response but only before/after status is persisted (gap
//!   noted in `/settings`).
//! * `payout_account` is masked to last-4; `password_hash`, tokens
//!   and KYC document paths are never selected.
//! * Affiliate tables (migration 031) are guarded with a
//!   `sqlite_master` check: if absent, affiliate reads return
//!   empty/zero with a `gap` note instead of 500.
//!
//! Mount: coordinator adds `pub mod admin;` to `routes/mod.rs` and
//! `.merge(nook_backend::routes::admin::router())` in `main.rs`
//! (full paths inside, like contact.rs/affiliate.rs). No path here
//! collides with existing `GET /api/v1/admin/contact-messages`
//! (contact.rs) or `GET /api/v1/admin/ipr` (slice_b4.rs).

use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Path, Query, State};
use axum::routing::{delete, get, patch};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::seller::{allowed_transition, ORDER_STATUSES};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::state::AppState;

/// Existing marketplace fee: 5% of goods total.
/// Source: `crate::models::seller::fee_for` (`total * 5 / 100`),
/// policy B4-03/B4-08. Reused, not re-decided here.
const COMMISSION_RATE: f64 = 0.05;

/// SQL goods-total expression for an `orders` row aliased `o`
/// (mirrors `models::seller::goods_total`, floored at 0).
const GOODS_SQL: &str = "MAX(o.subtotal - o.discount_total - o.coins_discount, 0)";
/// SQL 5% fee on the goods total, integer-truncated per order
/// (mirrors `fee_for` exactly).
const FEE_SQL: &str = "(MAX(o.subtotal - o.discount_total - o.coins_discount, 0) * 5 / 100)";

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/admin/overview", get(overview))
        .route("/api/v1/admin/users", get(list_users))
        .route("/api/v1/admin/users/:id", get(get_user))
        .route("/api/v1/admin/users/:id/role", patch(patch_user_role))
        .route("/api/v1/admin/stores", get(list_stores))
        .route("/api/v1/admin/stores/:id", get(get_store))
        .route("/api/v1/admin/products", get(list_products))
        .route("/api/v1/admin/products/:id", get(get_product))
        .route(
            "/api/v1/admin/products/:id/status",
            patch(patch_product_status),
        )
        .route(
            "/api/v1/admin/categories",
            get(list_categories).post(create_category),
        )
        .route(
            "/api/v1/admin/categories/:id",
            patch(patch_category).delete(delete_category),
        )
        .route("/api/v1/admin/brands", get(list_brands))
        .route("/api/v1/admin/attributes", get(list_attributes))
        .route("/api/v1/admin/ipr-reports", get(list_ipr_reports))
        .route("/api/v1/admin/ipr-reports/:id", patch(patch_ipr_report))
        .route("/api/v1/admin/orders", get(list_orders))
        .route(
            "/api/v1/admin/orders/seller-summary",
            get(orders_seller_summary),
        )
        .route("/api/v1/admin/orders/:id", get(get_order))
        .route("/api/v1/admin/orders/:id/status", patch(patch_order_status))
        .route(
            "/api/v1/admin/orders/:id/shipping",
            patch(patch_order_shipping),
        )
        .route("/api/v1/admin/disputes", get(list_disputes))
        .route(
            "/api/v1/admin/disputes/:id",
            get(get_dispute).patch(patch_dispute),
        )
        // GET /admin/affiliates + PATCH /admin/affiliates/:id are owned by
        // routes::affiliate (affiliate system); only the detail read is here.
        .route("/api/v1/admin/affiliates/:id", get(get_affiliate))
        .route(
            "/api/v1/admin/affiliate-commissions",
            get(list_affiliate_commissions),
        )
        .route(
            "/api/v1/admin/affiliate-commissions/:id",
            patch(patch_affiliate_commission),
        )
        .route("/api/v1/admin/affiliate-links", get(list_affiliate_links))
        .route("/api/v1/admin/finance/summary", get(finance_summary))
        .route(
            "/api/v1/admin/finance/seller-settlements",
            get(finance_seller_settlements),
        )
        .route(
            "/api/v1/admin/finance/transactions",
            get(finance_transactions),
        )
        .route("/api/v1/admin/withdrawals", get(list_withdrawals))
        .route("/api/v1/admin/withdrawals/:id", patch(patch_withdrawal))
        .route("/api/v1/admin/coupons", get(list_coupons))
        .route("/api/v1/admin/coupons/:id", patch(patch_coupon))
        .route("/api/v1/admin/reviews", get(list_reviews))
        .route("/api/v1/admin/reviews/:id", delete(delete_review))
        .route(
            "/api/v1/admin/contact-messages/:id",
            patch(patch_contact_message),
        )
        .route("/api/v1/admin/audit-log", get(list_audit_log))
        .route("/api/v1/admin/admins", get(list_admins))
        .route("/api/v1/admin/settings", get(get_settings))
        .route(
            "/api/v1/admin/notifications/recent",
            get(notifications_recent),
        )
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

fn admin(auth: &AuthUser) -> Result<()> {
    require_role(auth, &["admin"])
}

type Tx<'a> = sqlx::Transaction<'a, sqlx::Sqlite>;

/// Append one `admin_audit_log` row inside the caller's transaction
/// (same pattern as seller.rs `record_admin_audit`).
#[allow(clippy::too_many_arguments)]
async fn audit(
    tx: &mut Tx<'_>,
    actor: &str,
    action: &str,
    target_type: &str,
    target_id: &str,
    before: Option<&str>,
    after: Option<&str>,
    ip: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, \
          before_status, after_status, ip_address) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(action)
    .bind(target_type)
    .bind(target_id)
    .bind(before)
    .bind(after)
    .bind(ip)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

fn ip_of(ip: &Option<ConnectInfo<SocketAddr>>) -> Option<String> {
    ip.as_ref().map(|ConnectInfo(a)| a.ip().to_string())
}

/// Escaped `%q%` LIKE pattern, or `None` for an absent/blank query.
fn like(q: &Option<String>) -> Option<String> {
    let q = q.as_deref().map(str::trim).filter(|s| !s.is_empty())?;
    let esc = q
        .replace('\\', "\\\\")
        .replace('%', "\\%")
        .replace('_', "\\_");
    Some(format!("%{esc}%"))
}

fn clean(v: &Option<String>) -> Option<String> {
    v.as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Validate an optional status filter against the real values.
fn check_filter(v: &Option<String>, allowed: &[&str], field: &str) -> Result<Option<String>> {
    match clean(v) {
        None => Ok(None),
        Some(s) if allowed.contains(&s.as_str()) => Ok(Some(s)),
        Some(s) => Err(ApiError::BadRequest(format!(
            "unknown {field} '{s}': expected one of {}",
            allowed.join(", ")
        ))),
    }
}

fn reason(v: &Option<String>) -> Result<String> {
    let r = clean(v).ok_or_else(|| ApiError::BadRequest("reason is required".into()))?;
    if r.chars().count() > 500 {
        return Err(ApiError::BadRequest(
            "reason is too long (max 500 chars)".into(),
        ));
    }
    Ok(r)
}

/// Mask a payout account to its last 4 characters.
fn mask_account(v: Option<String>) -> Option<String> {
    let v = v?;
    let chars: Vec<char> = v.chars().collect();
    if chars.len() <= 4 {
        return Some("••••".into());
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    Some(format!("••••{tail}"))
}

async fn table_exists(pool: &SqlitePool, name: &str) -> Result<bool> {
    let n: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name = ?")
            .bind(name)
            .fetch_one(pool)
            .await?;
    Ok(n > 0)
}

async fn scalar_i64(pool: &SqlitePool, sql: &str) -> Result<i64> {
    Ok(sqlx::query_scalar(sql).fetch_one(pool).await?)
}

fn s(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<String> {
    Ok(row.try_get(col)?)
}
fn os(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<Option<String>> {
    Ok(row.try_get(col)?)
}
fn i(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<i64> {
    Ok(row.try_get(col)?)
}
fn oi(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<Option<i64>> {
    Ok(row.try_get(col)?)
}
fn f(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<f64> {
    Ok(row.try_get(col)?)
}
fn of(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<Option<f64>> {
    Ok(row.try_get(col)?)
}

#[derive(Debug, Deserialize)]
struct DaysQuery {
    #[serde(default)]
    days: Option<i64>,
}

fn valid_days(days: Option<i64>) -> Result<i64> {
    match days.unwrap_or(30) {
        d @ (7 | 30 | 90 | 365) => Ok(d),
        _ => Err(ApiError::BadRequest(
            "days must be one of 7, 30, 90, 365".into(),
        )),
    }
}

#[derive(Debug, Deserialize)]
struct ListQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    category: Option<String>,
    #[serde(default)]
    store_id: Option<String>,
    #[serde(default)]
    action: Option<String>,
    // NOTE: explicit fields, not #[serde(flatten)] Pagination — flatten +
    // deserialize_with breaks serde_urlencoded (page/per_page -> 400).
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

impl ListQuery {
    fn pagination(&self) -> Pagination {
        Pagination {
            page: self.page.max(1),
            per_page: self.per_page.clamp(1, 100),
        }
    }
}

fn page_params(p: &Pagination) -> (i64, i64) {
    let (_, per_page) = p.normalized();
    (per_page as i64, p.offset() as i64)
}

// ---------------------------------------------------------------------------
// 1. Overview
// ---------------------------------------------------------------------------

async fn overview(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<DaysQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let days = valid_days(q.days)?;
    let since = format!("-{days} days");
    let pool = &state.pool;

    // KPIs: sales/orders are window-bound (non-cancelled orders);
    // people counts are all-time totals.
    let kpi = sqlx::query(&format!(
        "SELECT COALESCE(SUM(o.total), 0) AS total_sales, COUNT(*) AS orders, \
                COALESCE(SUM({FEE_SQL}), 0) AS commission_revenue \
         FROM orders o WHERE o.status <> 'cancelled' \
           AND date(o.placed_at) >= date('now', ?)"
    ))
    .bind(&since)
    .fetch_one(pool)
    .await?;
    let total_buyers = scalar_i64(pool, "SELECT COUNT(*) FROM users WHERE role = 'buyer'").await?;
    let total_sellers =
        scalar_i64(pool, "SELECT COUNT(*) FROM users WHERE role = 'seller'").await?;
    let total_affiliates = scalar_i64(pool, "SELECT COUNT(*) FROM affiliates").await?;

    // Daily series, gap-filled with honest zeros.
    let rows = sqlx::query(
        "SELECT date(placed_at) AS d, COALESCE(SUM(total), 0) AS sales, \
                COUNT(*) AS orders \
         FROM orders WHERE status <> 'cancelled' \
           AND date(placed_at) >= date('now', ?) \
         GROUP BY date(placed_at) ORDER BY d",
    )
    .bind(&since)
    .fetch_all(pool)
    .await?;
    let mut by_day = std::collections::HashMap::new();
    for r in &rows {
        by_day.insert(s(r, "d")?, (i(r, "sales")?, i(r, "orders")?));
    }
    let today = chrono::Utc::now().date_naive();
    let mut series = Vec::new();
    for back in (0..days).rev() {
        let d = today - chrono::Duration::days(back);
        let key = d.format("%Y-%m-%d").to_string();
        let (sales, orders) = by_day.get(&key).copied().unwrap_or((0, 0));
        series.push(json!({"date": key, "sales": sales, "orders": orders}));
    }

    let top_rows = sqlx::query(
        "SELECT oi.product_id AS id, MAX(oi.name) AS name, \
                (SELECT p.image_path FROM products p WHERE p.id = oi.product_id) AS image, \
                COALESCE(SUM(oi.line_total), 0) AS sales, \
                COALESCE(SUM(oi.qty), 0) AS qty \
         FROM order_items oi JOIN orders o ON o.id = oi.order_id \
         WHERE o.status <> 'cancelled' AND date(o.placed_at) >= date('now', ?) \
         GROUP BY oi.product_id ORDER BY sales DESC LIMIT 5",
    )
    .bind(&since)
    .fetch_all(pool)
    .await?;
    let mut top_products = Vec::new();
    for r in &top_rows {
        top_products.push(json!({
            "id": os(r, "id")?, "name": os(r, "name")?,
            "image": os(r, "image")?, "sales": i(r, "sales")?,
            "qty": i(r, "qty")?,
        }));
    }

    let cat_rows = sqlx::query(
        "SELECT COALESCE(NULLIF(p.category, ''), 'uncategorised') AS category, \
                COALESCE(SUM(oi.line_total), 0) AS sales \
         FROM order_items oi \
         JOIN orders o ON o.id = oi.order_id \
         LEFT JOIN products p ON p.id = oi.product_id \
         WHERE o.status <> 'cancelled' AND date(o.placed_at) >= date('now', ?) \
         GROUP BY category ORDER BY sales DESC LIMIT 10",
    )
    .bind(&since)
    .fetch_all(pool)
    .await?;
    let mut sales_by_category = Vec::new();
    for r in &cat_rows {
        sales_by_category.push(json!({
            "category": s(r, "category")?, "sales": i(r, "sales")?,
        }));
    }

    let pending = json!({
        "kyc": scalar_i64(pool,
            "SELECT COUNT(*) FROM seller_kyc WHERE status IN ('pending', 'under_review')").await?,
        "withdrawals": scalar_i64(pool,
            "SELECT COUNT(*) FROM seller_withdrawals WHERE status = 'pending'").await?,
        "disputes": scalar_i64(pool,
            "SELECT COUNT(*) FROM disputes WHERE status NOT IN ('resolved', 'closed')").await?,
        "contact_new": scalar_i64(pool,
            "SELECT COUNT(*) FROM contact_messages WHERE status = 'new'").await?,
        "ipr_open": scalar_i64(pool,
            "SELECT COUNT(*) FROM ipr_reports WHERE status IN ('received', 'under_review')").await?,
        "affiliate_pending": scalar_i64(pool,
            "SELECT COUNT(*) FROM affiliates WHERE status = 'pending'").await?,
    });

    // Recent activity: real rows only, newest first across sources.
    let act_rows = sqlx::query(
        "SELECT kind, text, at FROM ( \
           SELECT 'audit' AS kind, action || ' on ' || target_type || ' ' || target_id AS text, \
                  created_at AS at FROM admin_audit_log \
           UNION ALL \
           SELECT 'order', 'Order ' || order_number || ' (' || status || ')', placed_at \
                  FROM orders \
           UNION ALL \
           SELECT 'contact', 'Contact message: ' || topic, created_at FROM contact_messages \
           UNION ALL \
           SELECT 'dispute', 'Dispute (' || type || ', ' || status || ')', created_at \
                  FROM disputes \
         ) ORDER BY at DESC LIMIT 10",
    )
    .fetch_all(pool)
    .await?;
    let mut recent_activity = Vec::new();
    for r in &act_rows {
        recent_activity.push(json!({
            "kind": s(r, "kind")?, "text": s(r, "text")?, "at": s(r, "at")?,
        }));
    }

    Ok(Json(ApiResponse::new(json!({
        "days": days,
        "currency": "BDT",
        "kpis": {
            "total_sales": i(&kpi, "total_sales")?,
            "commission_revenue": i(&kpi, "commission_revenue")?,
            "total_buyers": total_buyers,
            "total_sellers": total_sellers,
            "total_affiliates": total_affiliates,
            "orders": i(&kpi, "orders")?,
        },
        "series": series,
        "top_products": top_products,
        "sales_by_category": sales_by_category,
        "pending": pending,
        "recent_activity": recent_activity,
    }))))
}

// ---------------------------------------------------------------------------
// 2. Users
// ---------------------------------------------------------------------------

const USER_COLS: &str = "u.id, u.email, u.name, u.phone, u.role, u.created_at, \
    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS order_count, \
    (SELECT COALESCE(SUM(o.total), 0) FROM orders o \
      WHERE o.user_id = u.id AND o.status <> 'cancelled') AS order_total";

fn user_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "email": s(r, "email")?, "name": os(r, "name")?,
        "phone": os(r, "phone")?, "role": s(r, "role")?,
        "created_at": s(r, "created_at")?,
        "order_count": i(r, "order_count")?, "order_total": i(r, "order_total")?,
    }))
}

async fn list_users(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let role = check_filter(&q.role, &["buyer", "seller", "admin"], "role")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM users u \
         WHERE (? IS NULL OR u.role = ?) \
           AND (? IS NULL OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' \
                OR u.phone LIKE ? ESCAPE '\\' OR u.id = ?)",
    )
    .bind(&role)
    .bind(&role)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT {USER_COLS} FROM users u \
         WHERE (? IS NULL OR u.role = ?) \
           AND (? IS NULL OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' \
                OR u.phone LIKE ? ESCAPE '\\' OR u.id = ?) \
         ORDER BY u.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&role)
    .bind(&role)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(user_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn fetch_user(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!("SELECT {USER_COLS} FROM users u WHERE u.id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    user_json(&row)
}

async fn get_user(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut user = fetch_user(&state.pool, &id).await?;

    let store = sqlx::query(
        "SELECT st.id, st.name, st.slug, st.status, \
                (SELECT k.status FROM seller_kyc k WHERE k.store_id = st.id) AS kyc_status \
         FROM stores st WHERE st.owner_user_id = ? LIMIT 1",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?;
    user["store"] = match store {
        Some(r) => json!({
            "id": s(&r, "id")?, "name": s(&r, "name")?, "slug": s(&r, "slug")?,
            "status": s(&r, "status")?, "kyc_status": os(&r, "kyc_status")?,
        }),
        None => Value::Null,
    };

    let aff = sqlx::query(
        "SELECT id, code, status, commission_rate, clicks, orders, commissions, created_at \
         FROM affiliates WHERE user_id = ? LIMIT 1",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?;
    user["affiliate"] = match aff {
        Some(r) => json!({
            "id": s(&r, "id")?, "code": s(&r, "code")?, "status": s(&r, "status")?,
            "commission_rate": of(&r, "commission_rate")?,
            "clicks": i(&r, "clicks")?, "orders": i(&r, "orders")?,
            "commissions": i(&r, "commissions")?, "created_at": s(&r, "created_at")?,
        }),
        None => Value::Null,
    };

    let rows = sqlx::query(
        "SELECT id, order_number, status, total, placed_at, store_id \
         FROM orders WHERE user_id = ? ORDER BY placed_at DESC LIMIT 10",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut recent = Vec::new();
    for r in &rows {
        recent.push(order_json(r)?);
    }
    user["recent_orders"] = json!(recent);
    Ok(Json(ApiResponse::new(user)))
}

#[derive(Debug, Deserialize)]
struct RoleBody {
    role: String,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_user_role(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<RoleBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let new_role = body.role.trim().to_ascii_lowercase();
    if !matches!(new_role.as_str(), "buyer" | "seller" | "admin") {
        return Err(ApiError::BadRequest(
            "role must be buyer, seller or admin".into(),
        ));
    }
    let why = reason(&body.reason)?;
    if id == auth.user_id && new_role != "admin" {
        return Err(ApiError::Conflict("you cannot demote yourself".into()));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    if current == new_role {
        return Err(ApiError::Conflict(format!(
            "user already has role '{new_role}'"
        )));
    }
    if current == "admin" && new_role != "admin" {
        let admins: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin'")
            .fetch_one(&mut *tx)
            .await?;
        if admins <= 1 {
            return Err(ApiError::Conflict("cannot remove the last admin".into()));
        }
    }
    // Bump token_version so existing sessions pick up the new role
    // only after re-login (AuthUser re-reads role, but revoking is
    // the safe default for a privilege change).
    sqlx::query(
        "UPDATE users SET role = ?, token_version = token_version + 1 \
         WHERE id = ? AND role = ?",
    )
    .bind(&new_role)
    .bind(&id)
    .bind(&current)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "user.role_change",
        "user",
        &id,
        Some(&current),
        Some(&new_role),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let mut user = fetch_user(&state.pool, &id).await?;
    user["reason"] = json!(why);
    Ok(Json(ApiResponse::new(user)))
}

// ---------------------------------------------------------------------------
// 3. Stores
// ---------------------------------------------------------------------------

const STORE_COLS: &str = "st.id, st.owner_user_id, st.name, st.slug, st.type, \
    st.description, st.phone, st.address, st.payout_method, st.payout_account, \
    st.status, st.rating, st.followers, st.created_at, st.tier, st.country, \
    st.seller_type, \
    (SELECT u.email FROM users u WHERE u.id = st.owner_user_id) AS owner_email, \
    (SELECT u.name FROM users u WHERE u.id = st.owner_user_id) AS owner_name, \
    (SELECT k.status FROM seller_kyc k WHERE k.store_id = st.id) AS kyc_status, \
    (SELECT COUNT(*) FROM products p WHERE p.store_id = st.id AND p.deleted = 0) \
        AS product_count, \
    (SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id) AS order_count, \
    (SELECT COALESCE(SUM(o.total), 0) FROM orders o \
      WHERE o.store_id = st.id AND o.status <> 'cancelled') AS sales, \
    (SELECT COALESCE(SUM(MAX(o.subtotal - o.discount_total - o.coins_discount, 0) * 5 / 100), 0) \
       FROM orders o WHERE o.store_id = st.id AND o.status <> 'cancelled') AS commission";

fn store_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "owner_user_id": s(r, "owner_user_id")?,
        "owner_email": os(r, "owner_email")?, "owner_name": os(r, "owner_name")?,
        "name": s(r, "name")?, "slug": s(r, "slug")?, "type": s(r, "type")?,
        "description": os(r, "description")?, "phone": os(r, "phone")?,
        "address": os(r, "address")?,
        "payout_method": os(r, "payout_method")?,
        "payout_account_masked": mask_account(os(r, "payout_account")?),
        "status": s(r, "status")?, "kyc_status": os(r, "kyc_status")?,
        "rating": of(r, "rating")?, "followers": i(r, "followers")?,
        "created_at": s(r, "created_at")?, "tier": os(r, "tier")?,
        "country": os(r, "country")?, "seller_type": os(r, "seller_type")?,
        "product_count": i(r, "product_count")?,
        "order_count": i(r, "order_count")?,
        "sales": i(r, "sales")?, "commission": i(r, "commission")?,
    }))
}

async fn list_stores(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &["pending", "active", "suspended"], "status")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM stores st \
         WHERE (? IS NULL OR st.status = ?) \
           AND (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.slug LIKE ? ESCAPE '\\' \
                OR st.id = ?)",
    )
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT {STORE_COLS} FROM stores st \
         WHERE (? IS NULL OR st.status = ?) \
           AND (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.slug LIKE ? ESCAPE '\\' \
                OR st.id = ?) \
         ORDER BY st.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(store_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn get_store(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let row = sqlx::query(&format!(
        "SELECT {STORE_COLS} FROM stores st WHERE st.id = ?"
    ))
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("store not found".into()))?;
    let mut store = store_json(&row)?;
    let rows = sqlx::query(
        "SELECT id, amount, method, status, reference, created_at \
         FROM seller_withdrawals WHERE store_id = ? \
         ORDER BY created_at DESC LIMIT 20",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut withdrawals = Vec::new();
    for r in &rows {
        withdrawals.push(json!({
            "id": s(r, "id")?, "amount": i(r, "amount")?,
            "method": s(r, "method")?, "status": s(r, "status")?,
            "reference": os(r, "reference")?, "created_at": s(r, "created_at")?,
            "money_moved": false,
        }));
    }
    store["withdrawals"] = json!(withdrawals);
    Ok(Json(ApiResponse::new(store)))
}

// ---------------------------------------------------------------------------
// 4. Products
// ---------------------------------------------------------------------------

const PRODUCT_COLS: &str = "p.id, p.store_id, p.category, p.sub, p.name, \
    p.description, p.price, p.original, p.discount, p.rating, p.reviews_count, \
    p.sold, p.stock, p.brand, p.choice, p.free_shipping, p.image_path, \
    p.created_at, p.deleted, p.status, \
    (SELECT st.name FROM stores st WHERE st.id = p.store_id) AS store_name";

fn product_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "store_id": os(r, "store_id")?,
        "store_name": os(r, "store_name")?,
        "category": os(r, "category")?, "sub": os(r, "sub")?,
        "name": s(r, "name")?, "description": os(r, "description")?,
        "price": i(r, "price")?, "original": i(r, "original")?,
        "discount": i(r, "discount")?, "rating": f(r, "rating")?,
        "reviews_count": i(r, "reviews_count")?, "sold": i(r, "sold")?,
        "stock": i(r, "stock")?, "brand": os(r, "brand")?,
        "choice": i(r, "choice")? != 0,
        "free_shipping": i(r, "free_shipping")? != 0,
        "image": os(r, "image_path")?, "created_at": os(r, "created_at")?,
        "deleted": i(r, "deleted")? != 0, "status": s(r, "status")?,
    }))
}

async fn list_products(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &["active", "draft"], "status")?;
    let category = clean(&q.category);
    let store_id = clean(&q.store_id);
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR p.status = ?) \
        AND (? IS NULL OR p.category = ? OR p.sub = ?) \
        AND (? IS NULL OR p.store_id = ?) \
        AND (? IS NULL OR p.name LIKE ? ESCAPE '\\' OR p.brand LIKE ? ESCAPE '\\' \
             OR p.id = ?)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM products p {where_sql}"))
        .bind(&status)
        .bind(&status)
        .bind(&category)
        .bind(&category)
        .bind(&category)
        .bind(&store_id)
        .bind(&store_id)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(clean(&q.q))
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT {PRODUCT_COLS} FROM products p {where_sql} \
         ORDER BY p.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&category)
    .bind(&category)
    .bind(&category)
    .bind(&store_id)
    .bind(&store_id)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(product_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn fetch_product(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!(
        "SELECT {PRODUCT_COLS} FROM products p WHERE p.id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("product not found".into()))?;
    product_json(&row)
}

async fn get_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut product = fetch_product(&state.pool, &id).await?;
    let rows = sqlx::query(
        "SELECT id, url, position FROM product_images \
         WHERE product_id = ? ORDER BY position",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut images = Vec::new();
    for r in &rows {
        images.push(json!({
            "id": s(r, "id")?, "url": s(r, "url")?, "position": i(r, "position")?,
        }));
    }
    product["images"] = json!(images);
    let rows = sqlx::query(
        "SELECT id, name, price_delta, stock FROM product_variants WHERE product_id = ?",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut variants = Vec::new();
    for r in &rows {
        variants.push(json!({
            "id": s(r, "id")?, "name": s(r, "name")?,
            "price_delta": i(r, "price_delta")?, "stock": i(r, "stock")?,
        }));
    }
    product["variants"] = json!(variants);
    Ok(Json(ApiResponse::new(product)))
}

#[derive(Debug, Deserialize)]
struct StatusBody {
    status: String,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_product_status(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !matches!(next.as_str(), "active" | "draft") {
        return Err(ApiError::BadRequest(
            "status must be active (approve/publish) or draft (unpublish)".into(),
        ));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> = sqlx::query_scalar("SELECT status FROM products WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("product not found".into()))?;
    if current == next {
        return Err(ApiError::Conflict(format!("product is already '{next}'")));
    }
    sqlx::query("UPDATE products SET status = ? WHERE id = ? AND status = ?")
        .bind(&next)
        .bind(&id)
        .bind(&current)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "product.status_change",
        "product",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let mut product = fetch_product(&state.pool, &id).await?;
    product["reason"] = json!(why);
    Ok(Json(ApiResponse::new(product)))
}

// ---------------------------------------------------------------------------
// 5. Categories / brands / attributes
// ---------------------------------------------------------------------------

fn category_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "name": s(r, "name")?,
        "parent_id": os(r, "parent_id")?,
        "product_count": i(r, "product_count")?,
        "child_count": i(r, "child_count")?,
    }))
}

const CATEGORY_COLS: &str = "c.id, c.name, c.parent_id, \
    (SELECT COUNT(*) FROM products p \
      WHERE (p.category = c.id OR p.sub = c.id) AND p.deleted = 0) AS product_count, \
    (SELECT COUNT(*) FROM categories ch WHERE ch.parent_id = c.id) AS child_count";

async fn list_categories(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM categories c \
         WHERE (? IS NULL OR c.name LIKE ? ESCAPE '\\' OR c.id LIKE ? ESCAPE '\\')",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT {CATEGORY_COLS} FROM categories c \
         WHERE (? IS NULL OR c.name LIKE ? ESCAPE '\\' OR c.id LIKE ? ESCAPE '\\') \
         ORDER BY c.parent_id IS NOT NULL, c.name LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(category_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

#[derive(Debug, Deserialize)]
struct CategoryBody {
    name: String,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    id: Option<String>,
}

fn slugify(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.ends_with('-') && !out.is_empty() {
            out.push('-');
        }
    }
    out.trim_matches('-').to_string()
}

async fn fetch_category(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!(
        "SELECT {CATEGORY_COLS} FROM categories c WHERE c.id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("category not found".into()))?;
    category_json(&row)
}

async fn create_category(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<CategoryBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let name = body.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(ApiError::BadRequest("name must be 1-120 chars".into()));
    }
    let parent_id = clean(&body.parent_id);
    let base = clean(&body.id)
        .map(|v| slugify(&v))
        .filter(|v| !v.is_empty())
        .unwrap_or_else(|| slugify(&name));
    if base.is_empty() {
        return Err(ApiError::BadRequest(
            "could not derive a category id from name; supply id".into(),
        ));
    }
    // Subcategory ids follow the taxonomy convention
    // `{department}-{slug}` (migration 017) when a parent is given
    // and the caller did not supply an explicit id.
    let id = match (&parent_id, clean(&body.id)) {
        (Some(parent), None) if !base.starts_with(&format!("{parent}-")) => {
            format!("{parent}-{base}")
        }
        _ => base,
    };
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(parent) = &parent_id {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ?")
            .bind(parent)
            .fetch_one(&mut *tx)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "parent category '{parent}' does not exist"
            )));
        }
    }
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ?")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    if exists > 0 {
        return Err(ApiError::Conflict(format!(
            "category '{id}' already exists"
        )));
    }
    sqlx::query("INSERT INTO categories (id, name, parent_id) VALUES (?, ?, ?)")
        .bind(&id)
        .bind(&name)
        .bind(&parent_id)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "category.create",
        "category",
        &id,
        None,
        Some(&name),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_category(&state.pool, &id).await?,
    )))
}

#[derive(Debug, Deserialize)]
struct CategoryPatchBody {
    name: String,
}

async fn patch_category(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<CategoryPatchBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let name = body.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(ApiError::BadRequest("name must be 1-120 chars".into()));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> = sqlx::query_scalar("SELECT name FROM categories WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("category not found".into()))?;
    sqlx::query("UPDATE categories SET name = ? WHERE id = ?")
        .bind(&name)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "category.rename",
        "category",
        &id,
        Some(&current),
        Some(&name),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_category(&state.pool, &id).await?,
    )))
}

#[derive(Debug, Deserialize)]
struct DeleteBody {
    #[serde(default)]
    reason: Option<String>,
}

async fn delete_category(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    body: Option<Json<DeleteBody>>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let why = body
        .as_ref()
        .and_then(|Json(b)| clean(&b.reason))
        .unwrap_or_default();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let name: Option<String> = sqlx::query_scalar("SELECT name FROM categories WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let name = name.ok_or_else(|| ApiError::NotFound("category not found".into()))?;
    let products: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE category = ? OR sub = ?")
            .bind(&id)
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
    let children: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE parent_id = ?")
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    if products > 0 || children > 0 {
        return Err(ApiError::Conflict(format!(
            "category is in use ({products} products, {children} subcategories); \
             move them before deleting"
        )));
    }
    sqlx::query("DELETE FROM categories WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "category.delete",
        "category",
        &id,
        Some(&name),
        None,
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "deleted": true, "reason": why,
    }))))
}

async fn list_brands(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    // Brands are not a table: derived from products.brand.
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT brand) FROM products \
         WHERE brand IS NOT NULL AND TRIM(brand) <> '' AND deleted = 0 \
           AND (? IS NULL OR brand LIKE ? ESCAPE '\\')",
    )
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(
        "SELECT brand AS name, COUNT(*) AS product_count, \
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_count, \
                COUNT(DISTINCT store_id) AS store_count \
         FROM products \
         WHERE brand IS NOT NULL AND TRIM(brand) <> '' AND deleted = 0 \
           AND (? IS NULL OR brand LIKE ? ESCAPE '\\') \
         GROUP BY brand ORDER BY product_count DESC, name LIMIT ? OFFSET ?",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "name": s(r, "name")?, "product_count": i(r, "product_count")?,
            "active_count": i(r, "active_count")?,
            "store_count": i(r, "store_count")?,
            "source": "derived_from_products.brand",
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn list_attributes(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT key) FROM product_attributes \
         WHERE (? IS NULL OR key LIKE ? ESCAPE '\\')",
    )
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(
        "SELECT key, COUNT(DISTINCT value) AS distinct_values, \
                COUNT(*) AS usage_count, COUNT(DISTINCT product_id) AS product_count \
         FROM product_attributes \
         WHERE (? IS NULL OR key LIKE ? ESCAPE '\\') \
         GROUP BY key ORDER BY usage_count DESC, key LIMIT ? OFFSET ?",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "key": s(r, "key")?,
            "distinct_values": i(r, "distinct_values")?,
            "usage": i(r, "usage_count")?,
            "product_count": i(r, "product_count")?,
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

// ---------------------------------------------------------------------------
// 6. IPR reports (real statuses; same transitions as slice_b4)
// ---------------------------------------------------------------------------

const IPR_STATUSES: [&str; 5] = [
    "received",
    "under_review",
    "action_taken",
    "rejected",
    "closed",
];

fn ipr_next(status: &str) -> &'static [&'static str] {
    match status {
        "received" => &["under_review", "rejected", "closed"],
        "under_review" => &["action_taken", "rejected", "closed"],
        _ => &[],
    }
}

fn ipr_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "ref": s(r, "ref")?,
        "user_id": os(r, "user_id")?, "right_type": s(r, "right_type")?,
        "holder_name": s(r, "holder_name")?,
        "contact_email": s(r, "contact_email")?,
        "listing": s(r, "listing")?, "description": s(r, "description")?,
        "evidence_urls": os(r, "evidence_urls")?,
        "status": s(r, "status")?,
        "created_at": s(r, "created_at")?, "updated_at": os(r, "updated_at")?,
    }))
}

async fn list_ipr_reports(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &IPR_STATUSES, "status")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM ipr_reports \
         WHERE (? IS NULL OR status = ?) \
           AND (? IS NULL OR ref LIKE ? ESCAPE '\\' OR holder_name LIKE ? ESCAPE '\\' \
                OR listing LIKE ? ESCAPE '\\')",
    )
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(
        "SELECT * FROM ipr_reports \
         WHERE (? IS NULL OR status = ?) \
           AND (? IS NULL OR ref LIKE ? ESCAPE '\\' OR holder_name LIKE ? ESCAPE '\\' \
                OR listing LIKE ? ESCAPE '\\') \
         ORDER BY created_at DESC LIMIT ? OFFSET ?",
    )
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(ipr_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn patch_ipr_report(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !IPR_STATUSES.contains(&next.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "status must be one of {}",
            IPR_STATUSES.join(", ")
        )));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    // Accept the row id or the public ref (slice_b4 keys on ref).
    let row = sqlx::query("SELECT id, status FROM ipr_reports WHERE id = ? OR ref = ? LIMIT 1")
        .bind(&id)
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("IPR report not found".into()))?;
    let row_id: String = row.try_get("id")?;
    let current: String = row.try_get("status")?;
    if !ipr_next(&current).contains(&next.as_str()) {
        return Err(ApiError::Conflict(format!(
            "cannot move an IPR report from '{current}' to '{next}'"
        )));
    }
    sqlx::query(
        "UPDATE ipr_reports SET status = ?, updated_at = datetime('now') \
         WHERE id = ? AND status = ?",
    )
    .bind(&next)
    .bind(&row_id)
    .bind(&current)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "ipr.status_change",
        "ipr_report",
        &row_id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM ipr_reports WHERE id = ?")
        .bind(&row_id)
        .fetch_one(&state.pool)
        .await?;
    let mut out = ipr_json(&row)?;
    out["reason"] = json!(why);
    Ok(Json(ApiResponse::new(out)))
}

// ---------------------------------------------------------------------------
// 7. Orders
// ---------------------------------------------------------------------------

const ORDER_COLS: &str = "o.id, o.user_id, o.store_id, o.order_number, o.status, \
    o.subtotal, o.discount_total, o.shipping_fee, o.coins_used, o.coins_discount, \
    o.total, o.recipient, o.phone, o.address, o.city, o.shipping_method, \
    o.payment_method, o.placed_at, o.updated_at, o.refund_total, \
    o.tracking_number, o.carrier, o.deleted, \
    (SELECT u.email FROM users u WHERE u.id = o.user_id) AS buyer_email, \
    (SELECT u.name FROM users u WHERE u.id = o.user_id) AS buyer_name, \
    (SELECT st.name FROM stores st WHERE st.id = o.store_id) AS store_name, \
    (SELECT COUNT(*) FROM order_items oi WHERE oi.order_id = o.id) AS item_count";

fn order_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    // List/detail rows carry ORDER_COLS; the recent-orders rows in
    // get_user carry a subset — missing columns read as null/0.
    Ok(json!({
        "id": s(r, "id")?,
        "user_id": os(r, "user_id").unwrap_or(None),
        "store_id": os(r, "store_id").unwrap_or(None),
        "store_name": os(r, "store_name").unwrap_or(None),
        "buyer_email": os(r, "buyer_email").unwrap_or(None),
        "buyer_name": os(r, "buyer_name").unwrap_or(None),
        "order_number": s(r, "order_number")?,
        "status": s(r, "status")?,
        "subtotal": oi(r, "subtotal").unwrap_or(None),
        "discount_total": oi(r, "discount_total").unwrap_or(None),
        "shipping_fee": oi(r, "shipping_fee").unwrap_or(None),
        "coins_used": oi(r, "coins_used").unwrap_or(None),
        "coins_discount": oi(r, "coins_discount").unwrap_or(None),
        "total": i(r, "total")?,
        "refund_total": oi(r, "refund_total").unwrap_or(None),
        "recipient": os(r, "recipient").unwrap_or(None),
        "phone": os(r, "phone").unwrap_or(None),
        "address": os(r, "address").unwrap_or(None),
        "city": os(r, "city").unwrap_or(None),
        "shipping_method": os(r, "shipping_method").unwrap_or(None),
        "payment_method": os(r, "payment_method").unwrap_or(None),
        "carrier": os(r, "carrier").unwrap_or(None),
        "tracking_number": os(r, "tracking_number").unwrap_or(None),
        "item_count": oi(r, "item_count").unwrap_or(None),
        "placed_at": s(r, "placed_at")?,
        "updated_at": os(r, "updated_at").unwrap_or(None),
    }))
}

async fn list_orders(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &ORDER_STATUSES, "status")?;
    let store_id = clean(&q.store_id);
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR o.status = ?) \
        AND (? IS NULL OR o.store_id = ?) \
        AND (? IS NULL OR o.order_number LIKE ? ESCAPE '\\' \
             OR o.recipient LIKE ? ESCAPE '\\' OR o.phone LIKE ? ESCAPE '\\' \
             OR o.id = ?)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM orders o {where_sql}"))
        .bind(&status)
        .bind(&status)
        .bind(&store_id)
        .bind(&store_id)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(clean(&q.q))
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT {ORDER_COLS} FROM orders o {where_sql} \
         ORDER BY o.placed_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&store_id)
    .bind(&store_id)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(order_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn fetch_order(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!("SELECT {ORDER_COLS} FROM orders o WHERE o.id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("order not found".into()))?;
    order_json(&row)
}

async fn get_order(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut order = fetch_order(&state.pool, &id).await?;
    let rows = sqlx::query(
        "SELECT id, product_id, name, variant_name, unit_price, qty, line_total \
         FROM order_items WHERE order_id = ?",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "id": s(r, "id")?, "product_id": os(r, "product_id")?,
            "name": s(r, "name")?, "variant_name": os(r, "variant_name")?,
            "unit_price": i(r, "unit_price")?, "qty": i(r, "qty")?,
            "line_total": i(r, "line_total")?,
        }));
    }
    order["items"] = json!(items);
    let rows = sqlx::query(
        "SELECT status, note, at FROM order_status_history \
         WHERE order_id = ? ORDER BY at, rowid",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut history = Vec::new();
    for r in &rows {
        history.push(json!({
            "status": s(r, "status")?, "note": os(r, "note")?, "at": s(r, "at")?,
        }));
    }
    order["status_history"] = json!(history);
    let dispute = sqlx::query(
        "SELECT id, type, status, reason, refund_amount, created_at \
         FROM disputes WHERE order_id = ? ORDER BY created_at DESC LIMIT 1",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?;
    order["dispute"] = match dispute {
        Some(r) => json!({
            "id": s(&r, "id")?, "type": s(&r, "type")?,
            "status": s(&r, "status")?, "reason": os(&r, "reason")?,
            "refund_amount": oi(&r, "refund_amount")?,
            "created_at": s(&r, "created_at")?,
        }),
        None => Value::Null,
    };
    Ok(Json(ApiResponse::new(order)))
}

async fn patch_order_status(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !ORDER_STATUSES.contains(&next.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "status must be one of {}",
            ORDER_STATUSES.join(", ")
        )));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT status, user_id, coins_used FROM orders WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("order not found".into()))?;
    let current: String = row.try_get("status")?;
    let buyer_id: String = row.try_get("user_id")?;
    let coins_used: i64 = row.try_get("coins_used")?;
    if !allowed_transition(&current, &next) {
        return Err(ApiError::Conflict(format!(
            "cannot move order from '{current}' to '{next}'"
        )));
    }
    let flipped = sqlx::query(
        "UPDATE orders SET status = ?, updated_at = datetime('now') \
         WHERE id = ? AND status = ?",
    )
    .bind(&next)
    .bind(&id)
    .bind(&current)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if flipped == 0 {
        return Err(ApiError::Conflict(
            "order status changed before this update; please reload and retry".into(),
        ));
    }
    // Same side effects as the buyer/seller paths: cancelling
    // restores stock + coins (shared orders.rs helper), delivering
    // grants the delivery coins (shared coins.rs helper).
    if next == "cancelled" {
        super::orders::restore_cancelled_order(&mut tx, &id, &buyer_id, coins_used).await?;
    }
    if next == "delivered" {
        super::coins::grant_delivery_coins(&mut tx, &buyer_id, &id).await?;
    }
    sqlx::query(
        "INSERT INTO order_status_history (id, order_id, status, note) \
         VALUES (?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&next)
    .bind(format!("Admin: {why}"))
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "order.status_change",
        "order",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let mut order = fetch_order(&state.pool, &id).await?;
    order["reason"] = json!(why);
    Ok(Json(ApiResponse::new(order)))
}

#[derive(Debug, Deserialize)]
struct ShippingBody {
    #[serde(default)]
    carrier: Option<String>,
    #[serde(default)]
    tracking_number: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_order_shipping(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<ShippingBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let carrier = clean(&body.carrier);
    let tracking = clean(&body.tracking_number);
    if carrier.is_none() && tracking.is_none() {
        return Err(ApiError::BadRequest(
            "carrier and/or tracking_number is required".into(),
        ));
    }
    for (label, v) in [("carrier", &carrier), ("tracking_number", &tracking)] {
        if v.as_deref().is_some_and(|x| x.chars().count() > 80) {
            return Err(ApiError::BadRequest(format!(
                "{label} is too long (max 80 chars)"
            )));
        }
    }
    let why = clean(&body.reason).unwrap_or_default();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT status, carrier, tracking_number FROM orders WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("order not found".into()))?;
    let before = format!(
        "{} / {}",
        os(&row, "carrier")?.unwrap_or_default(),
        os(&row, "tracking_number")?.unwrap_or_default()
    );
    sqlx::query(
        "UPDATE orders SET carrier = COALESCE(?, carrier), \
         tracking_number = COALESCE(?, tracking_number), \
         updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&carrier)
    .bind(&tracking)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let after = format!(
        "{} / {}",
        carrier
            .clone()
            .unwrap_or_else(|| os(&row, "carrier").ok().flatten().unwrap_or_default()),
        tracking
            .clone()
            .unwrap_or_else(|| os(&row, "tracking_number")
                .ok()
                .flatten()
                .unwrap_or_default())
    );
    audit(
        &mut tx,
        &auth.user_id,
        "order.shipping_update",
        "order",
        &id,
        Some(&before),
        Some(&after),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let mut order = fetch_order(&state.pool, &id).await?;
    order["reason"] = json!(why);
    Ok(Json(ApiResponse::new(order)))
}

async fn orders_seller_summary(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM stores st \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.id = ?)",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT st.id AS store_id, st.name AS store_name, st.status AS store_status, \
                COUNT(o.id) AS orders, \
                COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN o.total ELSE 0 END), 0) \
                    AS sales, \
                COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN {FEE_SQL} ELSE 0 END), 0) \
                    AS commission, \
                COALESCE(SUM(CASE WHEN o.status = 'cancelled' THEN 1 ELSE 0 END), 0) \
                    AS cancelled_orders \
         FROM stores st LEFT JOIN orders o ON o.store_id = st.id \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.id = ?) \
         GROUP BY st.id ORDER BY sales DESC LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "store_id": s(r, "store_id")?, "store_name": s(r, "store_name")?,
            "store_status": s(r, "store_status")?,
            "orders": i(r, "orders")?, "sales": i(r, "sales")?,
            "commission": i(r, "commission")?,
            "cancelled_orders": i(r, "cancelled_orders")?,
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

// ---------------------------------------------------------------------------
// 8. Disputes
// ---------------------------------------------------------------------------
// No admin resolve endpoint existed (seller resolve is
// POST /seller/disputes/:id/resolve, buyer counter-offer accept in
// disputes.rs). This PATCH records the admin decision; a refund
// amount is capped at the unrefunded goods total and added to
// orders.refund_total exactly like the seller path, but stock/coin
// side effects are NOT duplicated here (they belong to the seller
// resolve path) and no money moves — `money_moved: false`.

const DISPUTE_STATUSES: [&str; 5] = ["open", "waiting_seller", "escalated", "resolved", "closed"];

fn dispute_next(status: &str) -> &'static [&'static str] {
    match status {
        "open" => &["waiting_seller", "escalated", "resolved", "closed"],
        "waiting_seller" => &["escalated", "resolved", "closed"],
        "escalated" => &["resolved", "closed"],
        _ => &[],
    }
}

const DISPUTE_COLS: &str = "d.id, d.order_id, d.user_id, d.store_id, d.type, \
    d.status, d.reason, d.evidence_urls, d.seller_reply, d.resolution, \
    d.resolution_note, d.refund_amount, d.resolved_at, d.response_due_at, \
    d.counter_offer_amount, d.counter_offer_status, d.escalated_at, \
    d.created_at, d.updated_at, \
    (SELECT o.order_number FROM orders o WHERE o.id = d.order_id) AS order_number, \
    (SELECT o.total FROM orders o WHERE o.id = d.order_id) AS order_total, \
    (SELECT u.email FROM users u WHERE u.id = d.user_id) AS buyer_email, \
    (SELECT st.name FROM stores st WHERE st.id = d.store_id) AS store_name";

fn dispute_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "order_id": s(r, "order_id")?,
        "order_number": os(r, "order_number")?,
        "order_total": oi(r, "order_total")?,
        "user_id": s(r, "user_id")?, "buyer_email": os(r, "buyer_email")?,
        "store_id": os(r, "store_id")?, "store_name": os(r, "store_name")?,
        "type": s(r, "type")?, "status": s(r, "status")?,
        "reason": os(r, "reason")?, "evidence_urls": os(r, "evidence_urls")?,
        "seller_reply": os(r, "seller_reply")?,
        "resolution": os(r, "resolution")?,
        "resolution_note": os(r, "resolution_note")?,
        "refund_amount": oi(r, "refund_amount")?,
        "resolved_at": os(r, "resolved_at")?,
        "response_due_at": os(r, "response_due_at")?,
        "counter_offer_amount": oi(r, "counter_offer_amount")?,
        "counter_offer_status": os(r, "counter_offer_status")?,
        "escalated_at": os(r, "escalated_at")?,
        "created_at": s(r, "created_at")?, "updated_at": os(r, "updated_at")?,
        "money_moved": false,
    }))
}

async fn list_disputes(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &DISPUTE_STATUSES, "status")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR d.status = ?) \
        AND (? IS NULL OR d.id = ? OR d.order_id = ? \
             OR EXISTS (SELECT 1 FROM orders o WHERE o.id = d.order_id \
                        AND o.order_number LIKE ? ESCAPE '\\'))";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM disputes d {where_sql}"))
        .bind(&status)
        .bind(&status)
        .bind(&pat)
        .bind(clean(&q.q))
        .bind(clean(&q.q))
        .bind(&pat)
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT {DISPUTE_COLS} FROM disputes d {where_sql} \
         ORDER BY d.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(dispute_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn fetch_dispute(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!(
        "SELECT {DISPUTE_COLS} FROM disputes d WHERE d.id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("dispute not found".into()))?;
    dispute_json(&row)
}

async fn get_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut dispute = fetch_dispute(&state.pool, &id).await?;
    let rows = sqlx::query(
        "SELECT id, author_role, body, created_at FROM dispute_messages \
         WHERE dispute_id = ? ORDER BY created_at, rowid",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut messages = Vec::new();
    for r in &rows {
        messages.push(json!({
            "id": s(r, "id")?, "author_role": s(r, "author_role")?,
            "body": s(r, "body")?, "created_at": s(r, "created_at")?,
        }));
    }
    dispute["messages"] = json!(messages);
    Ok(Json(ApiResponse::new(dispute)))
}

#[derive(Debug, Deserialize)]
struct DisputeBody {
    status: String,
    #[serde(default)]
    resolution_note: Option<String>,
    #[serde(default)]
    refund_amount: Option<i64>,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<DisputeBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !DISPUTE_STATUSES.contains(&next.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "status must be one of {}",
            DISPUTE_STATUSES.join(", ")
        )));
    }
    let note = clean(&body.resolution_note).or_else(|| clean(&body.reason));
    if matches!(next.as_str(), "resolved" | "closed") && note.is_none() {
        return Err(ApiError::BadRequest(
            "resolution_note is required when resolving/closing".into(),
        ));
    }
    if let Some(amount) = body.refund_amount {
        if amount < 0 {
            return Err(ApiError::BadRequest("refund_amount must be >= 0".into()));
        }
        if next != "resolved" {
            return Err(ApiError::BadRequest(
                "refund_amount is only accepted with status 'resolved'".into(),
            ));
        }
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT status, order_id FROM disputes WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("dispute not found".into()))?;
    let current: String = row.try_get("status")?;
    let order_id: String = row.try_get("order_id")?;
    if !dispute_next(&current).contains(&next.as_str()) {
        return Err(ApiError::Conflict(format!(
            "cannot move a dispute from '{current}' to '{next}'"
        )));
    }
    // Refund cap mirrors seller resolve: unrefunded goods total
    // (shipping excluded), cancelled orders cannot be refunded again.
    let mut refund: Option<i64> = None;
    if let Some(amount) = body.refund_amount.filter(|a| *a > 0) {
        let order = sqlx::query(
            "SELECT status, subtotal - discount_total - coins_discount AS goods, \
                    refund_total FROM orders WHERE id = ?",
        )
        .bind(&order_id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("order not found".into()))?;
        let order_status: String = order.try_get("status")?;
        if order_status == "cancelled" {
            return Err(ApiError::Conflict(
                "cannot refund a dispute for a cancelled order".into(),
            ));
        }
        let goods: i64 = order.try_get("goods")?;
        let already: i64 = order.try_get("refund_total").unwrap_or(0);
        let cap = (goods - already).max(0);
        if amount > cap {
            return Err(ApiError::BadRequest(format!(
                "refund_amount must be no more than the unrefunded goods total ({cap}, excluding shipping)"
            )));
        }
        refund = Some(amount);
    }
    let flipped = sqlx::query(
        "UPDATE disputes SET status = ?, \
         resolution = CASE WHEN ? IS NOT NULL THEN 'refund' ELSE resolution END, \
         resolution_note = COALESCE(?, resolution_note), \
         refund_amount = COALESCE(?, refund_amount), \
         resolved_at = CASE WHEN ? IN ('resolved', 'closed') \
                            THEN datetime('now') ELSE resolved_at END, \
         escalated_at = CASE WHEN ? = 'escalated' \
                             THEN datetime('now') ELSE escalated_at END, \
         updated_at = datetime('now') \
         WHERE id = ? AND status = ?",
    )
    .bind(&next)
    .bind(refund)
    .bind(&note)
    .bind(refund)
    .bind(&next)
    .bind(&next)
    .bind(&id)
    .bind(&current)
    .execute(&mut *tx)
    .await?
    .rows_affected();
    if flipped == 0 {
        return Err(ApiError::Conflict(
            "dispute changed before this update; please reload and retry".into(),
        ));
    }
    if let Some(amount) = refund {
        sqlx::query("UPDATE orders SET refund_total = refund_total + ? WHERE id = ?")
            .bind(amount)
            .bind(&order_id)
            .execute(&mut *tx)
            .await?;
    }
    audit(
        &mut tx,
        &auth.user_id,
        "dispute.status_change",
        "dispute",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_dispute(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// 9. Affiliates (migration 031 tables guarded)
// ---------------------------------------------------------------------------

const AFFILIATE_STATUSES: [&str; 4] = ["pending", "approved", "rejected", "suspended"];

fn affiliate_next(status: &str) -> &'static [&'static str] {
    match status {
        "pending" => &["approved", "rejected"],
        "approved" => &["suspended"],
        "suspended" => &["approved"],
        "rejected" => &["pending"],
        _ => &[],
    }
}

fn affiliate_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "user_id": os(r, "user_id")?,
        "name": s(r, "name")?, "email": s(r, "email")?,
        "channel": os(r, "channel")?, "code": s(r, "code")?,
        "status": s(r, "status")?,
        "commission_rate": of(r, "commission_rate")?,
        "clicks": i(r, "clicks")?, "orders": i(r, "orders")?,
        "commissions": i(r, "commissions")?,
        "created_at": s(r, "created_at")?,
    }))
}

const AFFILIATE_COLS: &str = "id, user_id, name, email, channel, code, status, \
    commission_rate, clicks, orders, commissions, created_at";

#[allow(dead_code)] // superseded by routes::affiliate list
async fn list_affiliates(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &AFFILIATE_STATUSES, "status")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR status = ?) \
        AND (? IS NULL OR name LIKE ? ESCAPE '\\' OR email LIKE ? ESCAPE '\\' \
             OR code LIKE ? ESCAPE '\\' OR id = ?)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM affiliates {where_sql}"))
        .bind(&status)
        .bind(&status)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(clean(&q.q))
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT {AFFILIATE_COLS} FROM affiliates {where_sql} \
         ORDER BY created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(affiliate_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn fetch_affiliate(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!(
        "SELECT {AFFILIATE_COLS} FROM affiliates WHERE id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("affiliate not found".into()))?;
    affiliate_json(&row)
}

async fn get_affiliate(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut aff = fetch_affiliate(&state.pool, &id).await?;
    if !table_exists(&state.pool, "affiliate_links").await? {
        aff["links"] = json!([]);
        aff["clicks_total"] = json!(0);
        aff["commissions_summary"] = json!({
            "pending": 0, "approved": 0, "rejected": 0,
        });
        aff["gap"] = json!("affiliate center tables (migration 031) not present yet");
        return Ok(Json(ApiResponse::new(aff)));
    }
    let rows = sqlx::query(
        "SELECT l.id, l.product_id, l.code, l.label, l.status, l.clicks, \
                l.created_at, \
                (SELECT p.name FROM products p WHERE p.id = l.product_id) \
                    AS product_name, \
                (SELECT COUNT(*) FROM affiliate_commissions c \
                  WHERE c.link_id = l.id AND c.status IN ('pending', 'approved')) \
                    AS conversions, \
                (SELECT COALESCE(SUM(c.amount_taka), 0) FROM affiliate_commissions c \
                  WHERE c.link_id = l.id AND c.status IN ('pending', 'approved')) \
                    AS commission_taka \
         FROM affiliate_links l WHERE l.affiliate_id = ? \
         ORDER BY l.created_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut links = Vec::new();
    for r in &rows {
        links.push(affiliate_link_json(r)?);
    }
    aff["links"] = json!(links);
    let clicks: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_click_events WHERE affiliate_id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    aff["clicks_total"] = json!(clicks);
    let rows = sqlx::query(
        "SELECT status, COALESCE(SUM(amount_taka), 0) AS total, COUNT(*) AS n \
         FROM affiliate_commissions WHERE affiliate_id = ? GROUP BY status",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut summary = json!({"pending": 0, "approved": 0, "rejected": 0});
    for r in &rows {
        if let Some(obj) = summary.as_object_mut() {
            obj.insert(s(r, "status")?, json!(i(r, "total")?));
        }
    }
    aff["commissions_summary"] = summary;
    Ok(Json(ApiResponse::new(aff)))
}

#[allow(dead_code)] // superseded by routes::affiliate patch
async fn patch_affiliate(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !AFFILIATE_STATUSES.contains(&next.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "status must be one of {}",
            AFFILIATE_STATUSES.join(", ")
        )));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> = sqlx::query_scalar("SELECT status FROM affiliates WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("affiliate not found".into()))?;
    if !affiliate_next(&current).contains(&next.as_str()) {
        return Err(ApiError::Conflict(format!(
            "cannot move an affiliate from '{current}' to '{next}'"
        )));
    }
    sqlx::query("UPDATE affiliates SET status = ? WHERE id = ? AND status = ?")
        .bind(&next)
        .bind(&id)
        .bind(&current)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "affiliate.status_change",
        "affiliate",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let mut aff = fetch_affiliate(&state.pool, &id).await?;
    aff["reason"] = json!(why);
    Ok(Json(ApiResponse::new(aff)))
}

fn commission_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "affiliate_id": s(r, "affiliate_id")?,
        "affiliate_name": os(r, "affiliate_name").unwrap_or(None),
        "link_id": os(r, "link_id")?, "order_id": os(r, "order_id")?,
        "product_id": os(r, "product_id")?,
        "order_ref": os(r, "order_ref")?,
        "product_name": os(r, "product_name")?,
        "amount_taka": i(r, "amount_taka")?, "status": s(r, "status")?,
        "created_at": s(r, "created_at")?, "updated_at": s(r, "updated_at")?,
        "money_moved": false,
    }))
}

async fn list_affiliate_commissions(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &["pending", "approved", "rejected"], "status")?;
    if !table_exists(&state.pool, "affiliate_commissions").await? {
        return Ok(Json(Paginated::new(vec![], 0, &q.pagination())));
    }
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR c.status = ?) \
        AND (? IS NULL OR c.order_ref LIKE ? ESCAPE '\\' \
             OR c.product_name LIKE ? ESCAPE '\\' OR c.id = ? \
             OR c.affiliate_id = ?)";
    let total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM affiliate_commissions c {where_sql}"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT c.*, (SELECT a.name FROM affiliates a WHERE a.id = c.affiliate_id) \
             AS affiliate_name \
         FROM affiliate_commissions c {where_sql} \
         ORDER BY c.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(commission_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn patch_affiliate_commission(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !matches!(next.as_str(), "approved" | "rejected") {
        return Err(ApiError::BadRequest(
            "status must be approved or rejected".into(),
        ));
    }
    let why = reason(&body.reason)?;
    if !table_exists(&state.pool, "affiliate_commissions").await? {
        return Err(ApiError::NotFound(
            "affiliate commissions are not available yet (migration 031)".into(),
        ));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT status FROM affiliate_commissions WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("commission not found".into()))?;
    if current != "pending" {
        return Err(ApiError::Conflict(format!(
            "only a pending commission can be decided (status is '{current}')"
        )));
    }
    sqlx::query(
        "UPDATE affiliate_commissions \
         SET status = ?, updated_at = datetime('now') \
         WHERE id = ? AND status = 'pending'",
    )
    .bind(&next)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "affiliate_commission.decision",
        "affiliate_commission",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(
        "SELECT c.*, (SELECT a.name FROM affiliates a WHERE a.id = c.affiliate_id) \
             AS affiliate_name \
         FROM affiliate_commissions c WHERE c.id = ?",
    )
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    let mut out = commission_json(&row)?;
    out["reason"] = json!(why);
    Ok(Json(ApiResponse::new(out)))
}

fn affiliate_link_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?,
        "affiliate_id": os(r, "affiliate_id").unwrap_or(None),
        "affiliate_name": os(r, "affiliate_name").unwrap_or(None),
        "product_id": os(r, "product_id")?,
        "product_name": os(r, "product_name").unwrap_or(None),
        "code": s(r, "code")?, "label": os(r, "label")?,
        "status": s(r, "status")?, "clicks": i(r, "clicks")?,
        "conversions": oi(r, "conversions").unwrap_or(None),
        "commission_taka": oi(r, "commission_taka").unwrap_or(None),
        "created_at": s(r, "created_at")?,
    }))
}

async fn list_affiliate_links(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &["active", "inactive"], "status")?;
    if !table_exists(&state.pool, "affiliate_links").await? {
        return Ok(Json(Paginated::new(vec![], 0, &q.pagination())));
    }
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR l.status = ?) \
        AND (? IS NULL OR l.code LIKE ? ESCAPE '\\' OR l.label LIKE ? ESCAPE '\\' \
             OR l.id = ? OR l.affiliate_id = ?)";
    let total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM affiliate_links l {where_sql}"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT l.id, l.affiliate_id, l.product_id, l.code, l.label, l.status, \
                l.clicks, l.created_at, \
                (SELECT a.name FROM affiliates a WHERE a.id = l.affiliate_id) \
                    AS affiliate_name, \
                (SELECT p.name FROM products p WHERE p.id = l.product_id) \
                    AS product_name, \
                (SELECT COUNT(*) FROM affiliate_commissions c \
                  WHERE c.link_id = l.id AND c.status IN ('pending', 'approved')) \
                    AS conversions, \
                (SELECT COALESCE(SUM(c.amount_taka), 0) FROM affiliate_commissions c \
                  WHERE c.link_id = l.id AND c.status IN ('pending', 'approved')) \
                    AS commission_taka \
         FROM affiliate_links l {where_sql} \
         ORDER BY l.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(affiliate_link_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

// ---------------------------------------------------------------------------
// 10. Finance (derived only — no gateway/ledger/settlement rail)
// ---------------------------------------------------------------------------

async fn finance_summary(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<DaysQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let days = valid_days(q.days)?;
    let since = format!("-{days} days");
    let row = sqlx::query(&format!(
        "SELECT COALESCE(SUM(o.total), 0) AS gross_sales, \
                COALESCE(SUM({GOODS_SQL}), 0) AS goods_sales, \
                COALESCE(SUM({FEE_SQL}), 0) AS commission_revenue, \
                COALESCE(SUM(o.refund_total), 0) AS refunds, \
                COUNT(*) AS orders \
         FROM orders o WHERE o.status <> 'cancelled' \
           AND date(o.placed_at) >= date('now', ?)"
    ))
    .bind(&since)
    .fetch_one(&state.pool)
    .await?;
    let withdrawals_pending: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals \
         WHERE status = 'pending'",
    )
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(
        "SELECT COALESCE(NULLIF(payment_method, ''), 'unknown') AS method, \
                COUNT(*) AS orders, COALESCE(SUM(total), 0) AS total \
         FROM orders WHERE status <> 'cancelled' \
           AND date(placed_at) >= date('now', ?) \
         GROUP BY method ORDER BY total DESC",
    )
    .bind(&since)
    .fetch_all(&state.pool)
    .await?;
    let mut by_payment_method = Vec::new();
    for r in &rows {
        by_payment_method.push(json!({
            "method": s(r, "method")?, "orders": i(r, "orders")?,
            "total": i(r, "total")?,
        }));
    }
    Ok(Json(ApiResponse::new(json!({
        "days": days,
        "currency": "BDT",
        "gross_sales": i(&row, "gross_sales")?,
        "goods_sales": i(&row, "goods_sales")?,
        "commission_rate": COMMISSION_RATE,
        "commission_revenue": i(&row, "commission_revenue")?,
        "refunds": i(&row, "refunds")?,
        "orders": i(&row, "orders")?,
        "withdrawals_pending": withdrawals_pending,
        "by_payment_method": by_payment_method,
        "note": "no payment gateway: figures are derived from orders/withdrawal \
                 records; gross_sales is GMV, commission_revenue is the 5% \
                 marketplace fee on goods (shipping excluded) for \
                 non-cancelled orders; no money moves through Nook",
        "money_moved": false,
    }))))
}

async fn finance_seller_settlements(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM stores st \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.id = ?)",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    // Derived settlement view (no settlement table exists): gross /
    // commission / refunds from non-cancelled orders, withdrawn =
    // completed withdrawal records, pending = pending records.
    // `net` floors at 0 like seller finance (combine_finances).
    let rows = sqlx::query(&format!(
        "SELECT st.id AS store_id, st.name AS store_name, \
                st.payout_method, st.payout_account, \
                COALESCE((SELECT SUM(o.total) FROM orders o \
                           WHERE o.store_id = st.id \
                             AND o.status <> 'cancelled'), 0) AS gross, \
                COALESCE((SELECT SUM({FEE_SQL}) FROM orders o \
                           WHERE o.store_id = st.id \
                             AND o.status <> 'cancelled'), 0) AS commission, \
                COALESCE((SELECT SUM(o.refund_total) FROM orders o \
                           WHERE o.store_id = st.id \
                             AND o.status <> 'cancelled'), 0) AS refunds, \
                COALESCE((SELECT SUM(w.amount) FROM seller_withdrawals w \
                           WHERE w.store_id = st.id \
                             AND w.status = 'completed'), 0) AS withdrawn, \
                COALESCE((SELECT SUM(w.amount) FROM seller_withdrawals w \
                           WHERE w.store_id = st.id \
                             AND w.status = 'pending'), 0) AS pending \
         FROM stores st \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.id = ?) \
         ORDER BY gross DESC LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        let gross = i(r, "gross")?;
        let commission = i(r, "commission")?;
        let refunds = i(r, "refunds")?;
        let withdrawn = i(r, "withdrawn")?;
        let pending = i(r, "pending")?;
        let net = (gross - commission - refunds).max(0);
        items.push(json!({
            "store_id": s(r, "store_id")?, "store_name": s(r, "store_name")?,
            "payout_method": os(r, "payout_method")?,
            "payout_account_masked": mask_account(os(r, "payout_account")?),
            "gross": gross, "commission": commission, "refunds": refunds,
            "net": net, "withdrawn": withdrawn, "pending": pending,
            "available": (net - withdrawn - pending).max(0),
            "money_moved": false,
            "source": "derived_from_orders_and_withdrawal_records",
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

const WITHDRAWAL_STATUSES: [&str; 4] = ["pending", "completed", "failed", "cancelled"];

fn withdrawal_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "store_id": s(r, "store_id")?,
        "store_name": os(r, "store_name").unwrap_or(None),
        "user_id": s(r, "user_id")?, "amount": i(r, "amount")?,
        "method": s(r, "method")?,
        "payout_account_masked": mask_account(
            os(r, "payout_account").unwrap_or(None)),
        "status": s(r, "status")?, "reference": os(r, "reference")?,
        "created_at": s(r, "created_at")?,
        "money_moved": false,
    }))
}

const WITHDRAWAL_COLS: &str = "w.id, w.store_id, w.user_id, w.amount, w.method, \
    w.status, w.reference, w.created_at, \
    (SELECT st.name FROM stores st WHERE st.id = w.store_id) AS store_name, \
    (SELECT st.payout_account FROM stores st WHERE st.id = w.store_id) \
        AS payout_account";

async fn list_withdrawals(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &WITHDRAWAL_STATUSES, "status")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR w.status = ?) \
        AND (? IS NULL OR w.id = ? OR w.reference LIKE ? ESCAPE '\\' \
             OR w.store_id = ?)";
    let total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM seller_withdrawals w {where_sql}"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(&pat)
    .bind(clean(&q.q))
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT {WITHDRAWAL_COLS} FROM seller_withdrawals w {where_sql} \
         ORDER BY w.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(withdrawal_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn patch_withdrawal(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    // Schema reality (migrations 004/016): pending|completed|failed|
    // cancelled. 'approved'/'rejected' cannot be stored — say so
    // instead of faking a status the DB would reject.
    if matches!(next.as_str(), "approved" | "rejected") {
        return Err(ApiError::BadRequest(
            "seller_withdrawals has no 'approved'/'rejected' status; \
             use completed, failed or cancelled (record status only, \
             no payout rail exists)"
                .into(),
        ));
    }
    if !matches!(next.as_str(), "completed" | "failed" | "cancelled") {
        return Err(ApiError::BadRequest(
            "status must be completed, failed or cancelled".into(),
        ));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT status FROM seller_withdrawals WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("withdrawal not found".into()))?;
    if current != "pending" {
        return Err(ApiError::Conflict(format!(
            "only a pending withdrawal can change status (status is '{current}')"
        )));
    }
    sqlx::query(
        "UPDATE seller_withdrawals SET status = ? \
         WHERE id = ? AND status = 'pending'",
    )
    .bind(&next)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "withdrawal.status_change",
        "seller_withdrawal",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!(
        "SELECT {WITHDRAWAL_COLS} FROM seller_withdrawals w WHERE w.id = ?"
    ))
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    let mut out = withdrawal_json(&row)?;
    out["reason"] = json!(why);
    out["note"] = json!(
        "record status only: no payment gateway/payout rail exists, \
         no money was moved by Nook"
    );
    Ok(Json(ApiResponse::new(out)))
}

async fn finance_transactions(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let (limit, offset) = page_params(&q.pagination());
    // Derived union, each row labelled with its source. Refunds are
    // orders with refund_total > 0 (no refund transaction table).
    let union_sql = "SELECT source, id, reference, amount, status, party, at FROM ( \
        SELECT 'order' AS source, o.id AS id, o.order_number AS reference, \
               o.total AS amount, o.status AS status, \
               (SELECT st.name FROM stores st WHERE st.id = o.store_id) AS party, \
               o.placed_at AS at FROM orders o \
        UNION ALL \
        SELECT 'withdrawal', w.id, COALESCE(w.reference, w.id), w.amount, \
               w.status, \
               (SELECT st.name FROM stores st WHERE st.id = w.store_id), \
               w.created_at FROM seller_withdrawals w \
        UNION ALL \
        SELECT 'refund', o.id, o.order_number, o.refund_total, o.status, \
               (SELECT st.name FROM stores st WHERE st.id = o.store_id), \
               o.updated_at FROM orders o WHERE o.refund_total > 0 \
    )";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM ({union_sql})"))
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!("{union_sql} ORDER BY at DESC LIMIT ? OFFSET ?"))
        .bind(limit)
        .bind(offset)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "source": s(r, "source")?, "id": s(r, "id")?,
            "reference": os(r, "reference")?, "amount": i(r, "amount")?,
            "status": s(r, "status")?, "party": os(r, "party")?,
            "at": s(r, "at")?, "money_moved": false,
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

// ---------------------------------------------------------------------------
// 11. Coupons
// ---------------------------------------------------------------------------
// Platform coupons are product_coupons rows with scope='sitewide'
// (coupons.rs reads the same table; NOOK10 etc. are seeded rows,
// not code constants — expired NOOKBF370/500 stay expired rows).
// Both sections below are the same table split by scope, honestly.

fn coupon_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "product_id": os(r, "product_id")?,
        "store_id": os(r, "store_id")?,
        "store_name": os(r, "store_name").unwrap_or(None),
        "code": s(r, "code")?, "kind": s(r, "kind")?,
        "percent": oi(r, "percent")?, "off": oi(r, "off")?,
        "min_spend": oi(r, "min_spend")?, "scope": s(r, "scope")?,
        "max_discount": oi(r, "max_discount")?,
        "expires_at": os(r, "expires_at")?,
        "active": i(r, "active")? != 0,
        "is_select": oi(r, "is_select").unwrap_or(None).unwrap_or(0) != 0,
        "redemptions": oi(r, "redemptions").unwrap_or(None),
    }))
}

const COUPON_COLS: &str = "pc.id, pc.product_id, pc.store_id, pc.code, pc.kind, \
    pc.percent, pc.off, pc.min_spend, pc.scope, pc.max_discount, \
    pc.expires_at, pc.active, pc.is_select, \
    (SELECT st.name FROM stores st WHERE st.id = pc.store_id) AS store_name, \
    (SELECT COUNT(*) FROM coupons_redemptions cr WHERE cr.coupon_id = pc.id) \
        AS redemptions";

async fn list_coupons(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let rows = sqlx::query(&format!(
        "SELECT {COUPON_COLS} FROM product_coupons pc \
         WHERE (? IS NULL OR pc.code LIKE ? ESCAPE '\\') \
         ORDER BY pc.scope = 'sitewide' DESC, pc.code LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut platform = Vec::new();
    let mut product_coupons = Vec::new();
    for r in &rows {
        let v = coupon_json(r)?;
        if v["scope"] == "sitewide" {
            platform.push(v);
        } else {
            product_coupons.push(v);
        }
    }
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM product_coupons \
         WHERE (? IS NULL OR code LIKE ? ESCAPE '\\')",
    )
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(json!({
        "platform_coupons": platform,
        "product_coupons": product_coupons,
        "total": total,
        "page": q.pagination().normalized().0,
        "per_page": q.pagination().normalized().1,
        "note": "platform coupons are product_coupons rows with \
                 scope='sitewide' (seeded, not code constants)",
    }))))
}

#[derive(Debug, Deserialize)]
struct CouponBody {
    active: bool,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<CouponBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let why = clean(&body.reason).unwrap_or_default();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<i64> =
        sqlx::query_scalar("SELECT active FROM product_coupons WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("coupon not found".into()))?;
    let next: i64 = if body.active { 1 } else { 0 };
    if current == next {
        return Err(ApiError::Conflict(format!(
            "coupon is already {}",
            if body.active { "active" } else { "inactive" }
        )));
    }
    sqlx::query("UPDATE product_coupons SET active = ? WHERE id = ? AND active = ?")
        .bind(next)
        .bind(&id)
        .bind(current)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "coupon.active_change",
        "product_coupon",
        &id,
        Some(if current != 0 { "active" } else { "inactive" }),
        Some(if body.active { "active" } else { "inactive" }),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!(
        "SELECT {COUPON_COLS} FROM product_coupons pc WHERE pc.id = ?"
    ))
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    let mut out = coupon_json(&row)?;
    out["reason"] = json!(why);
    Ok(Json(ApiResponse::new(out)))
}

// ---------------------------------------------------------------------------
// 12. Reviews
// ---------------------------------------------------------------------------

async fn list_reviews(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR r.body LIKE ? ESCAPE '\\' \
        OR r.title LIKE ? ESCAPE '\\' OR r.reviewer_name LIKE ? ESCAPE '\\' \
        OR r.id = ? OR r.product_id = ?)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM reviews r {where_sql}"))
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(clean(&q.q))
        .bind(clean(&q.q))
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT r.id, r.product_id, r.user_id, r.reviewer_name, r.rating, \
                r.title, r.body, r.helpful, r.created_at, \
                (SELECT p.name FROM products p WHERE p.id = r.product_id) \
                    AS product_name \
         FROM reviews r {where_sql} \
         ORDER BY r.created_at DESC LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "id": s(r, "id")?, "product_id": s(r, "product_id")?,
            "product_name": os(r, "product_name")?,
            "user_id": os(r, "user_id")?,
            "reviewer_name": os(r, "reviewer_name")?,
            "rating": i(r, "rating")?, "title": os(r, "title")?,
            "body": os(r, "body")?, "helpful": i(r, "helpful")?,
            "created_at": s(r, "created_at")?,
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn delete_review(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    body: Option<Json<DeleteBody>>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let why = reason(&body.as_ref().and_then(|Json(b)| b.reason.clone()))?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT product_id, rating FROM reviews WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("review not found".into()))?;
    let product_id: String = row.try_get("product_id")?;
    let rating: i64 = row.try_get("rating")?;
    sqlx::query("DELETE FROM review_helpful WHERE review_id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM reviews WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    // Recompute exactly like products.rs (rating/reviews_count are
    // denormalised from the reviews table).
    sqlx::query(
        "UPDATE products SET \
         rating = COALESCE((SELECT AVG(rating) FROM reviews \
                             WHERE product_id = ?), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews WHERE product_id = ?) \
         WHERE id = ?",
    )
    .bind(&product_id)
    .bind(&product_id)
    .bind(&product_id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "review.delete",
        "review",
        &id,
        Some(&format!("rating {rating} on product {product_id}")),
        None,
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "deleted": true, "product_id": product_id, "reason": why,
    }))))
}

// ---------------------------------------------------------------------------
// 13. Contact messages (list exists in contact.rs; triage PATCH here)
// ---------------------------------------------------------------------------

async fn patch_contact_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<StatusBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body.status.trim().to_ascii_lowercase();
    if !matches!(next.as_str(), "read" | "resolved") {
        return Err(ApiError::BadRequest(
            "status must be read or resolved".into(),
        ));
    }
    let why = clean(&body.reason).unwrap_or_default();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<String> =
        sqlx::query_scalar("SELECT status FROM contact_messages WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    let current = current.ok_or_else(|| ApiError::NotFound("contact message not found".into()))?;
    let allowed = matches!(
        (current.as_str(), next.as_str()),
        ("new", "read") | ("new", "resolved") | ("read", "resolved")
    );
    if !allowed {
        return Err(ApiError::Conflict(format!(
            "cannot move a contact message from '{current}' to '{next}'"
        )));
    }
    sqlx::query("UPDATE contact_messages SET status = ? WHERE id = ? AND status = ?")
        .bind(&next)
        .bind(&id)
        .bind(&current)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "contact_message.status_change",
        "contact_message",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(
        "SELECT id, name, email, topic, order_number, message, status, created_at \
         FROM contact_messages WHERE id = ?",
    )
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(json!({
        "id": s(&row, "id")?, "name": s(&row, "name")?,
        "email": s(&row, "email")?, "topic": s(&row, "topic")?,
        "order_number": os(&row, "order_number")?,
        "message": s(&row, "message")?, "status": s(&row, "status")?,
        "created_at": s(&row, "created_at")?, "reason": why,
    }))))
}

// ---------------------------------------------------------------------------
// 14. Audit log / admins / settings / notifications
// ---------------------------------------------------------------------------

async fn list_audit_log(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let action = clean(&q.action);
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR a.action = ?) \
        AND (? IS NULL OR a.target_id = ? OR a.actor_user_id = ? \
             OR a.action LIKE ? ESCAPE '\\' OR a.target_type LIKE ? ESCAPE '\\')";
    let total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM admin_audit_log a {where_sql}"
    ))
    .bind(&action)
    .bind(&action)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT a.id, a.actor_user_id, \
                (SELECT u.email FROM users u WHERE u.id = a.actor_user_id) \
                    AS actor_email, \
                a.action, a.target_type, a.target_id, a.before_status, \
                a.after_status, a.ip_address, a.created_at \
         FROM admin_audit_log a {where_sql} \
         ORDER BY a.created_at DESC, a.rowid DESC LIMIT ? OFFSET ?"
    ))
    .bind(&action)
    .bind(&action)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(clean(&q.q))
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "id": s(r, "id")?, "actor_user_id": s(r, "actor_user_id")?,
            "actor_email": os(r, "actor_email")?,
            "action": s(r, "action")?, "target_type": s(r, "target_type")?,
            "target_id": s(r, "target_id")?,
            "before_status": os(r, "before_status")?,
            "after_status": os(r, "after_status")?,
            "ip_address": os(r, "ip_address")?,
            "created_at": s(r, "created_at")?,
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn list_admins(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM users u WHERE u.role = 'admin' \
         AND (? IS NULL OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT {USER_COLS} FROM users u WHERE u.role = 'admin' \
         AND (? IS NULL OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\') \
         ORDER BY u.created_at LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(user_json(r)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn get_settings(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let affiliate_tables = table_exists(&state.pool, "affiliate_links").await?;
    Ok(Json(ApiResponse::new(json!({
        "commission_rate": COMMISSION_RATE,
        "commission_basis": "5% of goods total (subtotal - discount - coins), \
                             shipping excluded; source models::seller::fee_for",
        "affiliate_commission_rate": Value::Null,
        "currency": "BDT",
        "payment_gateway": Value::Null,
        "payout_rail": Value::Null,
        "backup": Value::Null,
        "affiliate_center_tables_present": affiliate_tables,
        "gaps": [
            "no payment gateway / ledger / settlement rail: finance is derived, money_moved is always false",
            "affiliate commission rate not decided (affiliates.commission_rate is NULL); no order-attribution pipeline writes affiliate_commissions yet",
            "seller_withdrawals has no approved/rejected status (pending|completed|failed|cancelled only)",
            "admin_audit_log has no reason column: reasons are validated/echoed, only before/after status persists",
            "backup status is not readable from the backend (no backup service metadata table); backup is null rather than invented",
            "no platform settings table: commission/currency are code constants, read-only here",
            "admin dispute refund records refund_amount/orders.refund_total but does not restore stock/coins (seller resolve path owns those side effects)",
        ],
    }))))
}

async fn notifications_recent(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let (limit, offset) = page_params(&q.pagination());
    let rows = sqlx::query(
        "SELECT kind, COUNT(*) AS n, \
                SUM(CASE WHEN read = 0 THEN 1 ELSE 0 END) AS unread \
         FROM notifications GROUP BY kind ORDER BY n DESC",
    )
    .fetch_all(&state.pool)
    .await?;
    let mut kind_counts = Vec::new();
    for r in &rows {
        kind_counts.push(json!({
            "kind": s(r, "kind")?, "count": i(r, "n")?,
            "unread": i(r, "unread")?,
        }));
    }
    let total: i64 = scalar_i64(&state.pool, "SELECT COUNT(*) FROM notifications").await?;
    let rows = sqlx::query(
        "SELECT n.id, n.user_id, \
                (SELECT u.email FROM users u WHERE u.id = n.user_id) AS user_email, \
                n.kind, n.title, n.body, n.read, n.created_at, n.order_id, \
                n.target_url \
         FROM notifications n ORDER BY n.created_at DESC LIMIT ? OFFSET ?",
    )
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut recent = Vec::new();
    for r in &rows {
        recent.push(json!({
            "id": s(r, "id")?, "user_id": s(r, "user_id")?,
            "user_email": os(r, "user_email")?,
            "kind": s(r, "kind")?, "title": s(r, "title")?,
            "body": os(r, "body")?, "read": i(r, "read")? != 0,
            "created_at": s(r, "created_at")?,
            "order_id": os(r, "order_id")?,
            "target_url": os(r, "target_url")?,
        }));
    }
    Ok(Json(ApiResponse::new(json!({
        "kind_counts": kind_counts,
        "recent": recent,
        "total": total,
        "page": q.pagination().normalized().0,
        "per_page": q.pagination().normalized().1,
        "note": "read-only: no mass-send endpoint exists or is offered here",
    }))))
}

// ---------------------------------------------------------------------------
// Tests (temp sqlite + real migrations, like contact.rs/affiliate.rs)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    struct TestDir(std::path::PathBuf);
    impl Drop for TestDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    async fn test_state() -> (AppState, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-admin-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        (
            AppState {
                pool,
                jwt_secret: "test-secret".into(),
            },
            TestDir(dir),
        )
    }

    fn auth(id: &str, role: &str) -> AuthUser {
        AuthUser {
            user_id: id.into(),
            email: format!("{id}@example.com"),
            role: role.into(),
        }
    }

    async fn seed_user(pool: &SqlitePool, id: &str, role: &str) {
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES (?, ?, 'x', ?, ?)",
        )
        .bind(id)
        .bind(format!("{id}@example.com"))
        .bind(id)
        .bind(role)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn seed_store_product_order(pool: &SqlitePool) {
        seed_user(pool, "seller1", "seller").await;
        seed_user(pool, "buyer1", "buyer").await;
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status, \
                                 payout_method, payout_account) \
             VALUES ('store1', 'seller1', 'Store One', 'store-one', 'active', \
                     'bKash', '01712345678')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT OR IGNORE INTO categories (id, name, parent_id) \
             VALUES ('tech', 'Electronics', NULL)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, \
                                   original, stock, status) \
             VALUES ('prod1', 'store1', 'tech', 'Widget', 1000, 1000, 10, 'draft')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, \
                                 subtotal, total, payment_method) \
             VALUES ('order1', 'buyer1', 'store1', 'NK-1', 'placed', \
                     1000, 1060, 'cod')",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn non_admin_gets_403_on_overview_and_mutation() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "buyer1", "buyer").await;
        let err = overview(
            State(state.clone()),
            auth("buyer1", "buyer"),
            Query(DaysQuery { days: Some(7) }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let err = patch_product_status(
            State(state.clone()),
            auth("buyer1", "seller"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "active".into(),
                reason: Some("nope".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
    }

    #[tokio::test]
    async fn role_change_last_admin_and_self_demote_guards() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_user(&state.pool, "admin2", "admin").await;
        // Self-demote is refused even with another admin present.
        let err = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("admin1".into()),
            None,
            Json(RoleBody {
                role: "buyer".into(),
                reason: Some("test".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // Demoting the other admin works (one admin remains)...
        let out = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("admin2".into()),
            None,
            Json(RoleBody {
                role: "seller".into(),
                reason: Some("left the team".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["role"], "seller");
        // ...but now admin1 is the last admin: a second admin
        // account cannot be created by demotion games, and directly
        // demoting the last admin (as a stale second session) 409s.
        seed_user(&state.pool, "admin3", "admin").await;
        sqlx::query("DELETE FROM users WHERE id = 'admin3'")
            .execute(&state.pool)
            .await
            .unwrap();
        let err = patch_user_role(
            State(state.clone()),
            auth("admin2", "admin"),
            Path("admin1".into()),
            None,
            Json(RoleBody {
                role: "buyer".into(),
                reason: Some("test".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = 'admin1'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(role, "admin");
    }

    #[tokio::test]
    async fn product_status_transition_writes_audit_row() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let out = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "active".into(),
                reason: Some("moderation approved".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "active");
        let row = sqlx::query(
            "SELECT actor_user_id, action, target_type, target_id, \
                    before_status, after_status FROM admin_audit_log",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(s(&row, "actor_user_id").unwrap(), "admin1");
        assert_eq!(s(&row, "action").unwrap(), "product.status_change");
        assert_eq!(s(&row, "target_id").unwrap(), "prod1");
        assert_eq!(os(&row, "before_status").unwrap().as_deref(), Some("draft"));
        assert_eq!(os(&row, "after_status").unwrap().as_deref(), Some("active"));
        // Same-status repeat is a conflict, invented status a 400.
        let err = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "active".into(),
                reason: Some("again".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let err = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "banned".into(),
                reason: Some("nope".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
    }

    #[tokio::test]
    async fn order_invalid_transition_rejected_valid_one_audited() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        // placed -> delivered skips the lifecycle: 409, no history.
        let err = patch_order_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("order1".into()),
            None,
            Json(StatusBody {
                status: "delivered".into(),
                reason: Some("skip".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let out = patch_order_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("order1".into()),
            None,
            Json(StatusBody {
                status: "confirmed".into(),
                reason: Some("seller confirmed by phone".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "confirmed");
        let history: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM order_status_history \
             WHERE order_id = 'order1' AND status = 'confirmed'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(history, 1);
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log \
             WHERE action = 'order.status_change' AND target_id = 'order1'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(audits, 1);
    }

    #[tokio::test]
    async fn withdrawal_transition_money_moved_false_and_masked() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query(
            "INSERT INTO seller_withdrawals \
             (id, store_id, user_id, amount, method, status, reference) \
             VALUES ('wd1', 'store1', 'seller1', 500, 'bKash', 'pending', 'WD-1')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // 'approved' does not exist in the schema: honest 400.
        let err = patch_withdrawal(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("wd1".into()),
            None,
            Json(StatusBody {
                status: "approved".into(),
                reason: Some("ok".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let out = patch_withdrawal(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("wd1".into()),
            None,
            Json(StatusBody {
                status: "completed".into(),
                reason: Some("paid manually outside Nook".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "completed");
        assert_eq!(out.0.data["money_moved"], false);
        assert_eq!(out.0.data["payout_account_masked"], "••••5678");
        // Terminal now: a second transition 409s (no double payout).
        let err = patch_withdrawal(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("wd1".into()),
            None,
            Json(StatusBody {
                status: "failed".into(),
                reason: Some("again".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
    }

    #[tokio::test]
    async fn overview_and_finance_derive_real_figures() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let out = overview(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(DaysQuery { days: Some(7) }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["kpis"]["total_sales"], 1060);
        // 5% of goods 1000, not of total 1060.
        assert_eq!(out.0.data["kpis"]["commission_revenue"], 50);
        assert_eq!(out.0.data["kpis"]["orders"], 1);
        assert_eq!(out.0.data["series"].as_array().unwrap().len(), 7);
        let fin = finance_summary(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(DaysQuery { days: Some(30) }),
        )
        .await
        .unwrap();
        assert_eq!(fin.0.data["gross_sales"], 1060);
        assert_eq!(fin.0.data["commission_revenue"], 50);
        assert_eq!(fin.0.data["money_moved"], false);
    }
}
