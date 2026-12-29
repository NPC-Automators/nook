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
//!   in the same transaction as the change, including the
//!   admin-supplied reason (migration 039 `reason` column).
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
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{
    admin_override_state_conn, email_is_verified_conn, require_role, set_admin_override_conn,
    AuthUser,
};
use crate::error::{ApiError, Result};
use crate::models::seller::{allowed_transition, ORDER_STATUSES};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::ratelimit::check_rate_window;
use crate::state::AppState;

/// SQL goods-total expression for an `orders` row aliased `o`
/// (mirrors `models::seller::goods_total`, floored at 0).
const GOODS_SQL: &str = "MAX(o.subtotal - o.discount_total - o.coins_discount, 0)";

/// Refund-reversed remaining goods: the commission/net basis.
const REMAINING_SQL: &str =
    "MAX(MAX(o.subtotal - o.discount_total - o.coins_discount, 0) - o.refund_total, 0)";

/// Credit-eligibility for seller money (wash guard, mirrors
/// seller.rs compute_finances): completed + recorded delivery +
/// buyer is not the store owner. Requires `stores s` joined as
/// `s.id = o.store_id` in the outer query.
const CREDIT_SQL: &str = "o.status = 'completed' AND o.user_id IS NOT s.owner_user_id \
    AND EXISTS(SELECT 1 FROM order_status_history h \
               WHERE h.order_id = o.id AND h.status = 'delivered')";

/// Computed (current-rate) per-order seller commission with
/// rule precedence seller rule > category rule > global `bp`
/// (migration 045). Category is evaluated per order item and
/// scaled by the remaining-goods share of the subtotal, so
/// discounts/coins/refunds stay excluded and the fee reverses
/// on refunds. Orders without items fall back to seller/global.
/// Byte-for-byte seller.rs `commission_canonical_sql`.
fn commission_canonical_expr(bp: i64) -> String {
    let bp = bp.clamp(0, 5000);
    format!(
        "COALESCE((SELECT MAX(CAST(ROUND(CAST({REMAINING_SQL} AS REAL) \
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
         MAX(CAST(ROUND(CAST({REMAINING_SQL} AS REAL) * MIN(MAX(COALESCE(\
            (SELECT r.rate_bp FROM seller_commission_rules r \
              WHERE r.scope = 'seller' AND r.scope_id = o.store_id \
                AND r.status = 'active'), {bp}), 0), 5000) / 10000.0) AS INTEGER), 0))"
    )
}

/// Per-order seller commission used by every admin finance read
/// (final-gap P1 #4, migration 051). Byte-for-byte seller.rs
/// `commission_fee_sql`: ONE formula, so admin settlements /
/// commission revenue and seller finances stay equal.
///
/// An order completed after 051 carries a frozen snapshot
/// (`seller_commission_bp` / `seller_commission_fee_taka`,
/// stamped once at the completed transition): the fee is the
/// snapshot fee, capped at `remaining * snapshot_bp / 10000`
/// so a refund after completion still reverses the fee
/// proportionally at the FROZEN rate (no later refund: the cap
/// never binds, fee is exactly the snapshot fee). A later
/// rule/global rate edit cannot reprice a completed order.
/// Orders without a snapshot (not yet completed, or legacy
/// completed before 051 — deliberately not backfilled) use the
/// computed canonical fee at current rates.
fn commission_expr(bp: i64) -> String {
    format!(
        "CASE WHEN o.seller_commission_fee_taka IS NOT NULL \
                   AND o.seller_commission_bp IS NOT NULL \
              THEN MIN(MAX(o.seller_commission_fee_taka, 0), \
                       CAST(ROUND(CAST({REMAINING_SQL} AS REAL) \
                       * MIN(MAX(o.seller_commission_bp, 0), 5000) / 10000.0) AS INTEGER)) \
              WHEN o.seller_commission_fee_taka IS NOT NULL \
              THEN MAX(o.seller_commission_fee_taka, 0) \
              ELSE {} END",
        commission_canonical_expr(bp)
    )
}

/// Formerly a global-only fee (one of the three divergent nets);
/// now an alias of `commission_expr` so every admin figure
/// honors per-seller/category rules and refund reversal.
fn fee_sql(bp: i64) -> String {
    commission_expr(bp)
}

/// Canonical per-order seller net: remaining goods minus fee,
/// floored at 0 per order (seller.rs combine_finances agrees).
fn net_expr(bp: i64) -> String {
    format!("MAX({REMAINING_SQL} - ({}), 0)", commission_expr(bp))
}

/// Open-dispute hold per order (P1-8): net held while a dispute
/// on the order is open/waiting_seller/escalated.
fn dispute_hold_expr(bp: i64) -> String {
    format!(
        "CASE WHEN EXISTS(SELECT 1 FROM disputes d WHERE d.order_id = o.id \
                          AND d.status IN ('open', 'waiting_seller', 'escalated')) \
              THEN {} ELSE 0 END",
        net_expr(bp)
    )
}

/// Reserved affiliate-coupon prefix (P1): AFF- codes are
/// system-issued only; admin create/patch must not mint or
/// reprice them (deactivation of a fake row stays allowed).
fn is_aff_code(code: &str) -> bool {
    code.trim().to_ascii_uppercase().starts_with("AFF-")
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/admin/overview", get(overview))
        .route("/api/v1/admin/users", get(list_users))
        .route("/api/v1/admin/users/:id", get(get_user))
        .route("/api/v1/admin/users/:id/role", patch(patch_user_role))
        .route(
            "/api/v1/admin/users/:id/suspension",
            patch(patch_user_suspension),
        )
        .route("/api/v1/admin/users/:id/strikes", get(list_user_strikes))
        .route("/api/v1/admin/users/:id/power", patch(patch_user_power))
        .route("/api/v1/admin/users/:id/message", post(post_user_message))
        .route("/api/v1/admin/stores/:id/message", post(post_store_message))
        .route("/api/v1/admin/stores", get(list_stores))
        .route("/api/v1/admin/stores/:id", get(get_store))
        .route(
            "/api/v1/admin/stores/:id/suspension",
            patch(patch_store_suspension),
        )
        .route("/api/v1/admin/stores/:id/strikes", get(list_store_strikes))
        // Seller Management group (CEO 2026-12-14, additive).
        .route("/api/v1/admin/seller-overview", get(seller_overview))
        .route("/api/v1/admin/seller-health", get(seller_health))
        .route("/api/v1/admin/seller-ranking", get(seller_ranking))
        .route("/api/v1/admin/stores/:id/profile", get(seller_profile))
        .route(
            "/api/v1/admin/stores/bulk-warning",
            post(bulk_store_warning),
        )
        .route(
            "/api/v1/admin/seller-commission-rules",
            get(list_seller_commission_rules).post(create_seller_commission_rule),
        )
        .route(
            "/api/v1/admin/seller-commission-rules/:id",
            put(update_seller_commission_rule).delete(delete_seller_commission_rule),
        )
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
        .route(
            "/api/v1/admin/brands",
            get(list_brands).post(create_brand).delete(delete_brand),
        )
        .route("/api/v1/admin/brands/rename", post(rename_brand))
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
        .route(
            "/api/v1/admin/disputes/:id/messages",
            post(post_dispute_message),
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
        .route(
            "/api/v1/admin/finance/payout-ledger",
            get(list_payout_ledger).post(create_payout_ledger),
        )
        .route("/api/v1/admin/withdrawals", get(list_withdrawals))
        .route("/api/v1/admin/withdrawals/:id", patch(patch_withdrawal))
        .route(
            "/api/v1/admin/coupons",
            get(list_coupons).post(create_coupon),
        )
        .route(
            "/api/v1/admin/coupons/:id",
            patch(patch_coupon).delete(delete_coupon),
        )
        .route("/api/v1/admin/reviews", get(list_reviews))
        .route(
            "/api/v1/admin/reviews/:id",
            patch(patch_review).delete(delete_review),
        )
        .route(
            "/api/v1/admin/contact-messages/:id",
            patch(patch_contact_message),
        )
        .route("/api/v1/admin/audit-log", get(list_audit_log))
        .route("/api/v1/admin/admins", get(list_admins))
        .route(
            "/api/v1/admin/settings",
            get(get_settings).put(put_settings),
        )
        .route("/api/v1/platform-settings", get(public_platform_settings))
        .route(
            "/api/v1/admin/notifications/recent",
            get(notifications_recent),
        )
        .route(
            "/api/v1/admin/notifications/broadcast",
            post(broadcast_notification),
        )
        .route("/api/v1/admin/backup/status", get(backup_status))
        .route("/api/v1/admin/backup", post(create_backup))
        .route("/api/v1/admin/backup/download/:name", get(download_backup))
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
    reason: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, \
          before_status, after_status, ip_address, reason) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(action)
    .bind(target_type)
    .bind(target_id)
    .bind(before)
    .bind(after)
    .bind(ip)
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Audit row on a short standalone transaction, for sensitive
/// READS (backup download) and other actions with no caller
/// transaction. Fails closed: callers must not serve the
/// sensitive payload when this errors (2026-12-18 scan: backup
/// download was unaudited).
#[allow(clippy::too_many_arguments)]
async fn audit_pool(
    pool: &SqlitePool,
    actor: &str,
    action: &str,
    target_type: &str,
    target_id: &str,
    before: Option<&str>,
    after: Option<&str>,
    ip: Option<&str>,
    reason: Option<&str>,
) -> Result<()> {
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    audit(
        &mut tx,
        actor,
        action,
        target_type,
        target_id,
        before,
        after,
        ip,
        reason,
    )
    .await?;
    tx.commit().await?;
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
    #[serde(default)]
    kyc: Option<String>,
    #[serde(default)]
    tier: Option<String>,
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default)]
    sort: Option<String>,
    #[serde(default)]
    dir: Option<String>,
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
    let fee = fee_sql(crate::settings::commission_bp(pool).await);
    let kpi = sqlx::query(&format!(
        "SELECT COALESCE(SUM(o.total), 0) AS total_sales, COUNT(*) AS orders, \
                COALESCE(SUM({fee}), 0) AS commission_revenue \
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
        // Draft products awaiting a moderation decision.
        "products": scalar_i64(pool,
            "SELECT COUNT(*) FROM products WHERE status = 'draft' AND deleted = 0").await?,
        "products_pending": scalar_i64(pool,
            "SELECT COUNT(*) FROM products WHERE status = 'draft' AND deleted = 0").await?,
        "support_tickets": scalar_i64(pool,
            "SELECT COUNT(*) FROM contact_messages WHERE status = 'new'").await?,
        // No refund-pending state exists; open disputes are the
        // honest proxy (a refund decision is pending on them).
        "refunds_pending": scalar_i64(pool,
            "SELECT COUNT(*) FROM disputes WHERE status NOT IN ('resolved', 'closed')").await?,
        "affiliate_commissions_pending": scalar_i64(pool,
            "SELECT COUNT(*) FROM affiliate_commissions WHERE status = 'pending'").await?,
        // Affiliate-side queues were missing from the pending
        // summary (seller KYC/withdrawals above were present), so
        // affiliate KYC reviews and payout requests never showed
        // up as work waiting in the overview.
        "affiliate_kyc_pending": scalar_i64(pool,
            "SELECT COUNT(*) FROM affiliate_kyc WHERE status = 'pending'").await?,
        "affiliate_withdrawals_pending": scalar_i64(pool,
            "SELECT COUNT(*) FROM affiliate_withdrawals WHERE status = 'pending'").await?,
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
    u.avatar_url, u.suspended_at, u.suspension_reason, \
    u.cod_advance_required, u.admin_note, \
    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id) AS order_count, \
    (SELECT COALESCE(SUM(o.total), 0) FROM orders o \
      WHERE o.user_id = u.id AND o.status <> 'cancelled') AS order_total, \
    (SELECT COALESCE(SUM(o.total), 0) FROM orders o \
      WHERE o.user_id = u.id \
      AND o.status IN ('delivered', 'completed')) AS total_spent, \
    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id \
      AND o.status IN ('delivered', 'completed')) AS delivered_count, \
    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id \
      AND o.status = 'cancelled') AS cancelled_count, \
    (SELECT COUNT(*) FROM orders o WHERE o.user_id = u.id \
      AND o.status = 'cancelled' \
      AND LOWER(COALESCE(o.payment_method, '')) = 'cod') AS cod_cancelled_orders, \
    (SELECT MAX(o.placed_at) FROM orders o WHERE o.user_id = u.id) \
      AS last_order_at, \
    (SELECT COUNT(*) FROM disputes d WHERE d.user_id = u.id) \
      AS dispute_count, \
    (SELECT COUNT(*) FROM account_strikes st WHERE st.user_id = u.id) \
      AS strike_count, \
    (SELECT COUNT(*) FROM chat_strikes cs WHERE cs.user_id = u.id \
      AND cs.status = 'active') AS chat_strike_count";

fn user_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    let delivered = i(r, "delivered_count")?;
    let spent = i(r, "total_spent")?;
    Ok(json!({
        "id": s(r, "id")?, "email": s(r, "email")?, "name": os(r, "name")?,
        "phone": os(r, "phone")?, "role": s(r, "role")?,
        "avatar_url": os(r, "avatar_url")?,
        "created_at": s(r, "created_at")?,
        "order_count": i(r, "order_count")?, "order_total": i(r, "order_total")?,
        "total_spent": spent,
        "avg_order_value": if delivered > 0 { spent / delivered } else { 0 },
        "delivered_count": delivered,
        "cancelled_count": i(r, "cancelled_count")?,
        "status": if os(r, "suspended_at")?.is_some() { "suspended" } else { "active" },
        "suspended_at": os(r, "suspended_at")?,
        "suspension_reason": os(r, "suspension_reason")?,
        "cod_cancelled_orders": i(r, "cod_cancelled_orders")?,
        "cod_refusals": i(r, "cod_cancelled_orders")?,
        "cod_advance_required": i(r, "cod_advance_required")? != 0,
        "admin_note": os(r, "admin_note")?,
        "last_order_at": os(r, "last_order_at")?,
        "last_active_at": os(r, "last_order_at")?,
        "dispute_count": i(r, "dispute_count")?,
        "strike_count": i(r, "strike_count")?,
        "chat_strike_count": i(r, "chat_strike_count")?,
    }))
}

async fn list_users(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let role = check_filter(&q.role, &["buyer", "seller", "admin"], "role")?;
    let status = check_filter(&q.status, &["active", "suspended"], "status")?;
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let where_sql = "WHERE (? IS NULL OR u.role = ?) \
        AND (? IS NULL OR (? = 'suspended' AND u.suspended_at IS NOT NULL) \
             OR (? = 'active' AND u.suspended_at IS NULL)) \
        AND (? IS NULL OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\' \
             OR u.phone LIKE ? ESCAPE '\\' OR u.id = ?)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM users u {where_sql}"))
        .bind(&role)
        .bind(&role)
        .bind(&status)
        .bind(&status)
        .bind(&status)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(clean(&q.q))
        .fetch_one(&state.pool)
        .await?;
    let sort_col = match q.sort.as_deref() {
        Some("name") => "u.name",
        Some("orders") => "order_count",
        Some("spent") => "total_spent",
        Some("delivered") => "delivered_count",
        Some("cod_cancelled") => "cod_cancelled_orders",
        Some("joined") => "u.created_at",
        Some("last_order") => "last_order_at",
        _ => "u.created_at",
    };
    let sort_dir = if q.dir.as_deref() == Some("asc") {
        "ASC"
    } else {
        "DESC"
    };
    let rows = sqlx::query(&format!(
        "SELECT {USER_COLS} FROM users u {where_sql} \
         ORDER BY {sort_col} {sort_dir}, u.rowid DESC LIMIT ? OFFSET ?"
    ))
    .bind(&role)
    .bind(&role)
    .bind(&status)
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
        "SELECT st.id, st.name, st.slug, st.status, st.suspension_reason, \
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
            "suspension_reason": os(&r, "suspension_reason")?,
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
    user["orders"] = user["recent_orders"].clone();

    // Full customer history capture (2026-12-25): every table that
    // holds this buyer's real history, merged for the admin drawer.
    let addr_rows = sqlx::query(
        "SELECT id, label, recipient, phone, address_line, city, is_default \
         FROM addresses WHERE user_id = ? ORDER BY is_default DESC, rowid",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut addresses = Vec::new();
    for r in &addr_rows {
        addresses.push(json!({
            "id": s(r, "id")?, "label": os(r, "label")?,
            "recipient": s(r, "recipient")?, "phone": os(r, "phone")?,
            "address_line": s(r, "address_line")?, "city": s(r, "city")?,
            "is_default": i(r, "is_default")? != 0,
        }));
    }
    user["addresses"] = json!(addresses);

    let dispute_rows = sqlx::query(
        "SELECT d.id, d.order_id, d.type, d.status, d.reason, \
                d.created_at, d.updated_at, \
                (SELECT o.order_number FROM orders o WHERE o.id = d.order_id) \
                  AS order_number \
         FROM disputes d WHERE d.user_id = ? \
         ORDER BY d.created_at DESC LIMIT 20",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut disputes = Vec::new();
    for r in &dispute_rows {
        disputes.push(json!({
            "id": s(r, "id")?, "order_id": s(r, "order_id")?,
            "order_number": os(r, "order_number")?,
            "type": s(r, "type")?, "status": s(r, "status")?,
            "reason": s(r, "reason")?,
            "created_at": s(r, "created_at")?,
            "updated_at": s(r, "updated_at")?,
        }));
    }
    user["disputes"] = json!(disputes);

    let strike_rows = sqlx::query(
        "SELECT id, action, reason, actor_user_id, created_at \
         FROM account_strikes WHERE user_id = ? \
         ORDER BY created_at DESC LIMIT 20",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut strikes = Vec::new();
    for r in &strike_rows {
        strikes.push(json!({
            "id": s(r, "id")?, "action": s(r, "action")?,
            "reason": s(r, "reason")?,
            "actor_user_id": s(r, "actor_user_id")?,
            "created_at": s(r, "created_at")?,
        }));
    }
    user["strikes"] = json!(strikes);

    let chat_rows = sqlx::query(
        "SELECT id, category, issued_at, expires_at, status \
         FROM chat_strikes WHERE user_id = ? \
         ORDER BY issued_at DESC LIMIT 20",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut chat_strikes = Vec::new();
    for r in &chat_rows {
        chat_strikes.push(json!({
            "id": s(r, "id")?, "category": s(r, "category")?,
            "issued_at": s(r, "issued_at")?,
            "expires_at": s(r, "expires_at")?, "status": s(r, "status")?,
        }));
    }
    user["chat_strikes"] = json!(chat_strikes);

    let thread_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM chat_threads WHERE buyer_user_id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    let wishlist_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM wishlists WHERE user_id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    let cart_count: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(qty), 0) FROM carts WHERE user_id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    let review_count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reviews WHERE user_id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    user["activity"] = json!({
        "chat_threads": thread_count,
        "wishlist_items": wishlist_count,
        "cart_items": cart_count,
        "reviews": review_count,
    });

    let audit_rows = sqlx::query(
        "SELECT a.id, a.action, a.before_status, a.after_status, \
                a.reason, a.created_at, \
                (SELECT u.email FROM users u WHERE u.id = a.actor_user_id) \
                  AS actor_email \
         FROM admin_audit_log a \
         WHERE a.target_type = 'user' AND a.target_id = ? \
         ORDER BY a.created_at DESC LIMIT 20",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut audit_trail = Vec::new();
    for r in &audit_rows {
        audit_trail.push(json!({
            "id": s(r, "id")?, "action": s(r, "action")?,
            "before_status": os(r, "before_status")?,
            "after_status": os(r, "after_status")?,
            "reason": os(r, "reason")?,
            "actor_email": os(r, "actor_email")?,
            "created_at": s(r, "created_at")?,
        }));
    }
    user["audit_trail"] = json!(audit_trail);

    // Order-status breakdown for the history summary.
    let status_rows = sqlx::query(
        "SELECT status, COUNT(*) AS n, COALESCE(SUM(total), 0) AS amount \
         FROM orders WHERE user_id = ? GROUP BY status",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut by_status = serde_json::Map::new();
    for r in &status_rows {
        by_status.insert(
            s(r, "status")?,
            json!({ "count": i(r, "n")?, "amount": i(r, "amount")? }),
        );
    }
    user["orders_by_status"] = Value::Object(by_status);

    Ok(Json(ApiResponse::new(user)))
}

#[derive(Debug, Deserialize)]
struct UserPowerBody {
    action: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    value: Option<bool>,
}

/// Admin buyer powers (2026-12-25): force logout (token_version bump,
/// same mechanism suspension uses), COD advance-required flag, and
/// private admin note. Every action is audit-logged in-transaction.
/// Password reset stays on the existing buyer-initiated flow; admin
/// cannot mint or see a reset token here.
async fn patch_user_power(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<UserPowerBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let action = body.action.trim().to_ascii_lowercase();
    if !matches!(
        action.as_str(),
        "force_logout" | "cod_advance" | "admin_note"
    ) {
        return Err(ApiError::BadRequest(
            "action must be force_logout, cod_advance or admin_note".into(),
        ));
    }
    if id == auth.user_id && action == "force_logout" {
        return Err(ApiError::Forbidden(
            "you cannot force-logout yourself".into(),
        ));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT role, cod_advance_required FROM users WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let role: String = row.try_get("role")?;
    if role == "admin" && action == "force_logout" {
        return Err(ApiError::Forbidden(
            "an admin account cannot be force-logged-out here".into(),
        ));
    }
    let (before, after): (String, String) = match action.as_str() {
        "force_logout" => {
            sqlx::query(
                "UPDATE users SET token_version = token_version + 1 \
                 WHERE id = ?",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            ("sessions_active".into(), "sessions_revoked".into())
        }
        "cod_advance" => {
            let current: i64 = row.try_get("cod_advance_required")?;
            let next = body.value.unwrap_or(current == 0);
            sqlx::query("UPDATE users SET cod_advance_required = ? WHERE id = ?")
                .bind(if next { 1 } else { 0 })
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            (
                if current != 0 {
                    "advance_required"
                } else {
                    "advance_not_required"
                }
                .into(),
                if next {
                    "advance_required"
                } else {
                    "advance_not_required"
                }
                .into(),
            )
        }
        _ => {
            let note = body
                .note
                .as_deref()
                .map(str::trim)
                .filter(|n| !n.is_empty())
                .map(|n| n.chars().take(1000).collect::<String>());
            sqlx::query("UPDATE users SET admin_note = ? WHERE id = ?")
                .bind(&note)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
            (
                "note".into(),
                if note.is_some() {
                    "note_set"
                } else {
                    "note_cleared"
                }
                .into(),
            )
        }
    };
    audit(
        &mut tx,
        &auth.user_id,
        &format!("user.{action}"),
        "user",
        &id,
        Some(&before),
        Some(&after),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let user = fetch_user(&state.pool, &id).await?;
    Ok(Json(ApiResponse::new(user)))
}

// ---------------------------------------------------------------------------
// Admin warning / message mail (Mahin 2026-12-25: "admin hisebe ami
// mail krbo"). Before this, "Send warning" only recorded a strike —
// the buyer/seller received nothing. Now admin composes subject+body,
// chooses Email and/or in-app notification, and (warning mode,
// default on) records a strike. Delivery is reported honestly:
// email failure never reads as success, and a strike is recorded
// only when at least one channel actually delivered.
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct AdminMessageBody {
    /// "warning" | "message"
    mode: String,
    subject: String,
    body: String,
    #[serde(default)]
    channels: Vec<String>,
    /// None = default (warning: true, message: false).
    #[serde(default)]
    record_strike: Option<bool>,
}

fn esc_html(v: &str) -> String {
    v.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn admin_mail_html(mode: &str, name: &str, subject: &str, body: &str) -> String {
    let badge = if mode == "warning" {
        "<span style=\"display:inline-block;background:#FDECEC;color:#B42318;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600\">Warning</span>"
    } else {
        "<span style=\"display:inline-block;background:#FFF1E8;color:#C2410C;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:600\">Message from Nook</span>"
    };
    let paras: String = body
        .split("\n\n")
        .map(|p| {
            format!(
                "<p style=\"margin:0 0 14px;line-height:1.6;color:#19191F\">{}</p>",
                esc_html(p.trim()).replace('\n', "<br>")
            )
        })
        .collect();
    format!(
        "<!doctype html><html><body style=\"margin:0;background:#FBF6F1;font-family:Arial,Helvetica,sans-serif\">\
         <div style=\"max-width:560px;margin:0 auto;padding:28px 18px\">\
         <div style=\"font-size:24px;font-weight:800;color:#19191F\">nook<span style=\"color:#F45116\">.</span></div>\
         <div style=\"background:#fff;border:1px solid #EDE3DA;border-radius:12px;padding:24px;margin-top:16px\">\
         {badge}\
         <h1 style=\"font-size:19px;margin:14px 0 6px;color:#19191F\">{}</h1>\
         <p style=\"margin:0 0 16px;color:#5B5B66;font-size:14px\">Hello {},</p>\
         {paras}\
         <hr style=\"border:none;border-top:1px solid #EDE3DA;margin:20px 0\">\
         <p style=\"margin:0;font-size:12.5px;line-height:1.6;color:#5B5B66\">You received this because you have a Nook account. \
         If you think this is a mistake, reply through Nook Support from your account.</p>\
         </div></div></body></html>",
        esc_html(subject),
        esc_html(name)
    )
}

async fn send_admin_message(
    state: &AppState,
    auth: &AuthUser,
    ip: &Option<ConnectInfo<SocketAddr>>,
    target_type: &str, // "user" | "store"
    target_id: &str,
    recipient_user_id: &str,
    body: &AdminMessageBody,
) -> Result<Value> {
    let mode = body.mode.trim().to_ascii_lowercase();
    if !matches!(mode.as_str(), "warning" | "message") {
        return Err(ApiError::BadRequest(
            "mode must be warning or message".into(),
        ));
    }
    let subject = body.subject.trim().to_string();
    if subject.chars().count() < 3 || subject.chars().count() > 160 {
        return Err(ApiError::BadRequest(
            "subject must be 3-160 characters".into(),
        ));
    }
    let text = body.body.trim().to_string();
    if text.chars().count() < 3 || text.chars().count() > 4000 {
        return Err(ApiError::BadRequest(
            "body must be 3-4000 characters".into(),
        ));
    }
    let want_email = body.channels.iter().any(|c| c == "email");
    let want_in_app = body.channels.iter().any(|c| c == "in_app");
    if !want_email && !want_in_app {
        return Err(ApiError::BadRequest(
            "choose at least one channel: email and/or in_app".into(),
        ));
    }
    let want_strike = body.record_strike.unwrap_or(mode == "warning");

    // Rate limit: 20 admin mails/messages per admin per hour,
    // counted from the audit log (attempts included).
    let sent_last_hour: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM admin_audit_log \
         WHERE actor_user_id = ? \
           AND action IN ('user.warning_mail','user.message_mail',\
                          'store.warning_mail','store.message_mail') \
           AND created_at >= datetime('now','-1 hour')",
    )
    .bind(&auth.user_id)
    .fetch_one(&state.pool)
    .await?;
    if sent_last_hour >= 20 {
        return Err(ApiError::TooManyRequests(
            "admin mail limit reached (20/hour); try again later".into(),
            3600,
        ));
    }

    let row = sqlx::query("SELECT name, email, role FROM users WHERE id = ?")
        .bind(recipient_user_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("recipient not found".into()))?;
    let name: String = row.try_get("name")?;
    let email: String = row.try_get("email")?;
    let role: String = row.try_get("role")?;
    if role == "admin" {
        return Err(ApiError::Forbidden(
            "admin accounts cannot be warned/messaged here".into(),
        ));
    }

    let mail_subject = if mode == "warning" {
        format!("[Nook Warning] {subject}")
    } else {
        format!("[Nook] {subject}")
    };

    // Email first (outside any transaction — network call).
    let (email_sent, email_error): (bool, Option<&'static str>) = if want_email {
        let plain = format!(
            "Hello {name},\n\n{text}\n\n— Nook Admin\n\n\
             You received this because you have a Nook account. \
             If you think this is a mistake, contact Nook Support from your account.\n"
        );
        let html = admin_mail_html(&mode, &name, &subject, &text);
        match crate::admin_otp::send_email_html(&email, &mail_subject, &plain, &html).await {
            Ok(()) => (true, None),
            Err(e) => (false, Some(e)),
        }
    } else {
        (false, None)
    };

    // In-app notification + strike + audit in one transaction.
    let mut notification_created = false;
    let mut strike_recorded = false;
    {
        let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
        if want_in_app {
            sqlx::query(
                "INSERT INTO notifications \
                 (id, user_id, kind, title, body, order_id, target_url, template_key, params) \
                 VALUES (?, ?, 'system', ?, ?, NULL, NULL, NULL, '{}')",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(recipient_user_id)
            .bind(&mail_subject)
            .bind(&text)
            .execute(&mut *tx)
            .await?;
            notification_created = true;
        }
        if want_strike && (email_sent || notification_created) {
            record_strike(
                &mut tx,
                if target_type == "user" {
                    Some(recipient_user_id)
                } else {
                    None
                },
                if target_type == "store" {
                    Some(target_id)
                } else {
                    None
                },
                "warning",
                &format!("{subject} — {text}"),
                &auth.user_id,
            )
            .await?;
            strike_recorded = true;
        }
        let channels = format!(
            "email:{} in_app:{} strike:{}",
            if want_email {
                if email_sent {
                    "sent"
                } else {
                    "failed"
                }
            } else {
                "off"
            },
            if notification_created {
                "created"
            } else {
                "off"
            },
            if strike_recorded { "recorded" } else { "none" },
        );
        audit(
            &mut tx,
            &auth.user_id,
            &format!("{target_type}.{}_mail", mode),
            target_type,
            target_id,
            None,
            Some(&channels),
            ip_of(ip).as_deref(),
            Some(&format!(
                "{subject} — {}{}",
                text,
                email_error
                    .map(|e| format!(" [email_error: {e}]"))
                    .unwrap_or_default()
            )),
        )
        .await?;
        tx.commit().await?;
    }

    Ok(json!({
        "mode": mode,
        "recipient_user_id": recipient_user_id,
        "email_requested": want_email,
        "email_sent": email_sent,
        "email_error": email_error,
        "notification_created": notification_created,
        "strike_recorded": strike_recorded,
        "delivered": email_sent || notification_created,
    }))
}

async fn post_user_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<AdminMessageBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let out = send_admin_message(&state, &auth, &ip, "user", &id, &id, &body).await?;
    Ok(Json(ApiResponse::new(out)))
}

async fn post_store_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<AdminMessageBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let owner: Option<String> = sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("store not found".into()))?;
    let owner = owner.ok_or_else(|| ApiError::NotFound("store has no owner".into()))?;
    let out = send_admin_message(&state, &auth, &ip, "store", &id, &owner, &body).await?;
    Ok(Json(ApiResponse::new(out)))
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
    let current_row: Option<(String, String)> =
        sqlx::query_as("SELECT role, email FROM users WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    let (current, email) =
        current_row.ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    // P1-11 single source of truth: this patch also writes the
    // admin-access override that social login consults. Promotion
    // writes `granted` (a non-allowlisted admin can then sign in
    // via Google + OTP); demotion writes `revoked` (the env
    // allowlist can never resurrect the admin at next login).
    let override_state = admin_override_state_conn(&mut tx, &email).await?;
    let allowlisted = crate::routes::auth::admin_google_emails()
        .iter()
        .any(|allowed| allowed == &email.trim().to_lowercase());
    if current == new_role {
        // Same-role patch is only meaningful as an override repair:
        // re-promoting a legacy promoted admin (role already admin,
        // no granted override — previously a dead account), or
        // pre-revoking an allowlisted/granted user who is not
        // currently admin. Anything else stays a conflict.
        let repair_state = if new_role == "admin" && override_state.as_deref() != Some("granted") {
            Some("granted")
        } else if new_role != "admin"
            && (allowlisted || override_state.as_deref() == Some("granted"))
        {
            Some("revoked")
        } else {
            None
        };
        let Some(repair_state) = repair_state else {
            return Err(ApiError::Conflict(format!(
                "user already has role '{new_role}'"
            )));
        };
        // Scan (Admin): unverified-email admin promotion. The
        // repair path writes a `granted` override, which is a
        // promotion in effect — same verified-email gate as a
        // normal promote below. (Revoking needs no gate.)
        if repair_state == "granted" && !email_is_verified_conn(&mut tx, &id).await? {
            return Err(ApiError::Forbidden(
                "email verification required before admin promotion".into(),
            ));
        }
        set_admin_override_conn(
            &mut tx,
            &email,
            repair_state,
            Some(&auth.user_id),
            Some(&why),
        )
        .await?;
        if new_role == "admin" {
            for role in ["admin", "buyer"] {
                sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)")
                    .bind(&id)
                    .bind(role)
                    .execute(&mut *tx)
                    .await?;
            }
        } else {
            sqlx::query("DELETE FROM user_roles WHERE user_id = ? AND role = 'admin'")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
        }
        audit(
            &mut tx,
            &auth.user_id,
            "user.role_change",
            "user",
            &id,
            Some(&current),
            Some(&new_role),
            ip_of(&ip).as_deref(),
            Some(&why),
        )
        .await?;
        tx.commit().await?;
        let mut user = fetch_user(&state.pool, &id).await?;
        user["reason"] = json!(why);
        user["admin_override"] = json!(repair_state);
        return Ok(Json(ApiResponse::new(user)));
    }
    // P1-15: seller is a money-earning role — an unverified-email
    // account cannot be activated into it (existing/grandfathered
    // users are verified and unaffected). Scan (Admin) extends
    // the same gate to ADMIN promotion: an unverified account
    // must never gain admin (its inbox ownership is unproven, so
    // the OTP-to-own-email factor would go to an unproven inbox).
    if matches!(new_role.as_str(), "seller" | "admin")
        && !email_is_verified_conn(&mut tx, &id).await?
    {
        return Err(ApiError::Forbidden(format!(
            "email verification required before {new_role} activation"
        )));
    }
    if current == "admin" && new_role != "admin" {
        // Last-admin guard counts ELIGIBLE admins only (scan:
        // it counted dead rows). A suspended admin, a revoked-
        // override admin, or an unverified-email admin cannot
        // actually sign in as admin, so none of them may satisfy
        // "another admin remains". Verified = explicit verified
        // row, or grandfathered pre-cutoff account with no row
        // (mirrors auth::email_is_verified_conn).
        let admins: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM users u \
             LEFT JOIN user_email_verification v ON v.user_id = u.id \
             LEFT JOIN admin_access_overrides o \
               ON o.email = lower(trim(u.email)) \
             WHERE u.role = 'admin' AND u.suspended_at IS NULL \
               AND COALESCE(o.state, '') <> 'revoked' \
               AND (v.verified_at IS NOT NULL \
                    OR (v.user_id IS NULL \
                        AND u.created_at < ?))",
        )
        .bind(crate::auth::EMAIL_VERIFICATION_GRANDFATHER_CUTOFF)
        .fetch_one(&mut *tx)
        .await?;
        if admins <= 1 {
            return Err(ApiError::Conflict(
                "cannot remove the last eligible admin".into(),
            ));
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
    // Override + user_roles sync in the same transaction: demote
    // deletes the admin portal row (it used to linger insert-only)
    // and writes `revoked`; promote writes `granted`.
    let written_override = if new_role == "admin" {
        Some("granted")
    } else if current == "admin" || override_state.as_deref() == Some("granted") {
        Some("revoked")
    } else {
        None
    };
    if let Some(state_name) = written_override {
        set_admin_override_conn(&mut tx, &email, state_name, Some(&auth.user_id), Some(&why))
            .await?;
    }
    if new_role == "admin" {
        for role in ["admin", "buyer"] {
            sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)")
                .bind(&id)
                .bind(role)
                .execute(&mut *tx)
                .await?;
        }
    } else {
        sqlx::query("DELETE FROM user_roles WHERE user_id = ? AND role = 'admin'")
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    }
    audit(
        &mut tx,
        &auth.user_id,
        "user.role_change",
        "user",
        &id,
        Some(&current),
        Some(&new_role),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let mut user = fetch_user(&state.pool, &id).await?;
    user["reason"] = json!(why);
    if let Some(state_name) = written_override {
        user["admin_override"] = json!(state_name);
    }
    Ok(Json(ApiResponse::new(user)))
}

// ---------------------------------------------------------------------------
// 3. Stores
// ---------------------------------------------------------------------------

fn store_cols(bp: i64) -> String {
    format!(
        "st.id, st.owner_user_id, st.name, st.slug, st.type, \
         st.description, st.phone, st.address, st.payout_method, st.payout_account, \
         st.status, st.suspension_reason, st.rating, st.followers, st.created_at, \
         st.tier, st.country, st.seller_type, \
         (SELECT u.email FROM users u WHERE u.id = st.owner_user_id) AS owner_email, \
         (SELECT u.name FROM users u WHERE u.id = st.owner_user_id) AS owner_name, \
         (SELECT k.status FROM seller_kyc k WHERE k.store_id = st.id) AS kyc_status, \
         (SELECT COUNT(*) FROM products p WHERE p.store_id = st.id AND p.deleted = 0) \
             AS product_count, \
         (SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id) AS order_count, \
         (SELECT COALESCE(SUM(o.total), 0) FROM orders o \
           WHERE o.store_id = st.id AND o.status <> 'cancelled') AS sales, \
         (SELECT COALESCE(SUM({}), 0) \
            FROM orders o WHERE o.store_id = st.id AND o.status <> 'cancelled') \
             AS commission, \
         COALESCE((SELECT r.rate_bp FROM seller_commission_rules r \
                    WHERE r.scope = 'seller' AND r.scope_id = st.id \
                      AND r.status = 'active'), {}) AS commission_bp",
        commission_expr(bp),
        bp.clamp(0, 5000)
    )
}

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
        "suspension_reason": os(r, "suspension_reason")?,
        "rating": of(r, "rating")?, "followers": i(r, "followers")?,
        "created_at": s(r, "created_at")?, "tier": os(r, "tier")?,
        "country": os(r, "country")?, "seller_type": os(r, "seller_type")?,
        "product_count": i(r, "product_count")?,
        "order_count": i(r, "order_count")?,
        "sales": i(r, "sales")?, "commission": i(r, "commission")?,
        "commission_rate_percent": oi(r, "commission_bp").unwrap_or(None)
            .map(|bp| bp as f64 / 100.0),
    }))
}

async fn list_stores(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(&q.status, &["pending", "active", "suspended"], "status")?;
    let kyc = check_filter(
        &q.kyc,
        &["pending", "under_review", "approved", "rejected", "none"],
        "kyc",
    )?;
    let tier = clean(&q.tier);
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    // Search covers store, slug, owner name/email/phone and store
    // phone (the placeholder always promised owner/email search).
    let where_sql = "WHERE (? IS NULL OR st.status = ?) \
           AND (? IS NULL OR st.tier = ?) \
           AND (? IS NULL OR (? = 'none' AND NOT EXISTS \
                (SELECT 1 FROM seller_kyc k WHERE k.store_id = st.id)) \
                OR EXISTS (SELECT 1 FROM seller_kyc k \
                           WHERE k.store_id = st.id AND k.status = ?)) \
           AND (? IS NULL OR st.name LIKE ? ESCAPE '\\' \
                OR st.slug LIKE ? ESCAPE '\\' OR st.id = ? \
                OR st.phone LIKE ? ESCAPE '\\' \
                OR EXISTS (SELECT 1 FROM users u \
                           WHERE u.id = st.owner_user_id \
                             AND (u.name LIKE ? ESCAPE '\\' \
                                  OR u.email LIKE ? ESCAPE '\\' \
                                  OR u.phone LIKE ? ESCAPE '\\')))";
    macro_rules! bind_filters {
        ($query:expr) => {
            $query
                .bind(&status)
                .bind(&status)
                .bind(&tier)
                .bind(&tier)
                .bind(&kyc)
                .bind(&kyc)
                .bind(&kyc)
                .bind(&pat)
                .bind(&pat)
                .bind(&pat)
                .bind(clean(&q.q))
                .bind(&pat)
                .bind(&pat)
                .bind(&pat)
                .bind(&pat)
        };
    }
    let total: i64 = bind_filters!(sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM stores st {where_sql}"
    )))
    .fetch_one(&state.pool)
    .await?;
    let cols = store_cols(crate::settings::commission_bp(&state.pool).await);
    let rows = bind_filters!(sqlx::query(&format!(
        "SELECT {cols} FROM stores st {where_sql} \
         ORDER BY st.created_at DESC, st.rowid DESC LIMIT ? OFFSET ?"
    )))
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
    let cols = store_cols(crate::settings::commission_bp(&state.pool).await);
    let row = sqlx::query(&format!("SELECT {cols} FROM stores st WHERE st.id = ?"))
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
    p.created_at, p.deleted, p.status, p.moderation_reason, p.moderated_at, \
    p.moderated_by, p.hidden_by_suspension, p.reject_reason, p.seller_sku, \
    p.slug, p.warranty_type, p.warranty_months, p.condition, p.model_number, \
    p.origin_country, p.video_url, p.package_weight_g, p.processing_days, \
    p.shipping_template_id, \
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
        "moderation_reason": os(r, "moderation_reason")?,
        "moderated_at": os(r, "moderated_at")?,
        "moderated_by": os(r, "moderated_by")?,
        "hidden_by_suspension": i(r, "hidden_by_suspension")? != 0,
        "reject_reason": os(r, "reject_reason")?,
        "seller_sku": os(r, "seller_sku")?,
        "slug": os(r, "slug")?,
        "warranty_type": os(r, "warranty_type")?,
        "warranty_months": r.try_get::<Option<i64>, _>("warranty_months").unwrap_or(None),
        "condition": os(r, "condition")?,
        "model_number": os(r, "model_number")?,
        "origin_country": os(r, "origin_country")?,
        "video_url": os(r, "video_url")?,
        "package_weight_g": r.try_get::<Option<i64>, _>("package_weight_g").unwrap_or(None),
        "processing_days": r.try_get::<Option<i64>, _>("processing_days").unwrap_or(None),
        "shipping_template_id": os(r, "shipping_template_id")?,
    }))
}

async fn list_products(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let status = check_filter(
        &q.status,
        &["active", "draft", "pending_review", "rejected"],
        "status",
    )?;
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
         ORDER BY p.created_at DESC, p.rowid DESC LIMIT ? OFFSET ?"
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
         WHERE product_id = ? ORDER BY position LIMIT 100",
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
        "SELECT id, name, price_delta, stock, sku, image_path, options_json, weight_g \
         FROM product_variants WHERE product_id = ? LIMIT 500",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let mut variants = Vec::new();
    for r in &rows {
        variants.push(json!({
            "id": s(r, "id")?, "name": s(r, "name")?,
            "price_delta": i(r, "price_delta")?, "stock": i(r, "stock")?,
            "sku": os(r, "sku")?, "image_path": os(r, "image_path")?,
            "options": os(r, "options_json")?
                .and_then(|t| serde_json::from_str::<Value>(&t).ok()),
            "weight_g": r.try_get::<Option<i64>, _>("weight_g").unwrap_or(None),
        }));
    }
    product["variants"] = json!(variants);
    product["attribute_values"] =
        json!(crate::product_ext::attribute_values_for_product(&state.pool, &id).await?);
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
    if !matches!(
        next.as_str(),
        "active" | "draft" | "pending_review" | "rejected"
    ) {
        return Err(ApiError::BadRequest(
            "status must be active (approve/publish), draft (unpublish), \
             pending_review or rejected"
                .into(),
        ));
    }
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(
        "SELECT p.status, \
                (SELECT st.status FROM stores st WHERE st.id = p.store_id) \
                    AS store_status, \
                (SELECT k.status FROM seller_kyc k \
                  WHERE k.store_id = p.store_id) AS kyc_status \
         FROM products p WHERE p.id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("product not found".into()))?;
    let current: String = row.try_get("status")?;
    let store_status: Option<String> = row.try_get("store_status")?;
    let kyc_status: Option<String> = row.try_get("kyc_status")?;
    // draft -> draft is the REJECT decision: status stays draft,
    // the moderation record below is the decision. active -> active
    // remains a conflict (nothing to decide).
    let is_reject = current == "draft" && next == "draft";
    if current == next && !is_reject {
        return Err(ApiError::Conflict(format!("product is already '{next}'")));
    }
    if next == "active" && store_status.as_deref() == Some("suspended") {
        return Err(ApiError::Forbidden(
            "cannot approve a product of a suspended store".into(),
        ));
    }
    // Scan (Admin): product approve ignored seller KYC — a
    // pending/rejected/no-KYC store's product could go live by
    // admin approval. Require seller_kyc.status = 'approved'.
    // This does NOT break the seller-approval KYC override
    // (2026-12-14): an admin who approves a seller with missing
    // documents still lands that seller at KYC 'approved', so
    // their products pass here exactly as before.
    if next == "active" && kyc_status.as_deref() != Some("approved") {
        return Err(ApiError::Forbidden(format!(
            "cannot approve a product before seller KYC approval (kyc: {})",
            kyc_status.as_deref().unwrap_or("none")
        )));
    }
    sqlx::query(
        "UPDATE products SET status = ?, moderation_reason = ?, \
         reject_reason = CASE WHEN ? = 'rejected' THEN ? \
                              WHEN ? = 'active' THEN NULL \
                              ELSE reject_reason END, \
         moderated_at = datetime('now'), moderated_by = ?, \
         hidden_by_suspension = 0 \
         WHERE id = ? AND status = ?",
    )
    .bind(&next)
    .bind(&why)
    .bind(&next)
    .bind(&why)
    .bind(&next)
    .bind(&auth.user_id)
    .bind(&id)
    .bind(&current)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        if is_reject {
            "product_reject"
        } else {
            "product.status_change"
        },
        "product",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
        Some(&why),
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
         ORDER BY c.parent_id IS NOT NULL, c.name, c.rowid LIMIT ? OFFSET ?"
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
        None,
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
        None,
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
        Some(&why),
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
    // Union of the brands registry (migration 039) and brands
    // derived from products.brand; a name in both is one row.
    let union_sql = "SELECT name FROM ( \
            SELECT name FROM brands \
            UNION \
            SELECT DISTINCT brand AS name FROM products \
             WHERE brand IS NOT NULL AND TRIM(brand) <> '' AND deleted = 0 \
        ) WHERE (? IS NULL OR name LIKE ? ESCAPE '\\')";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM ({union_sql})"))
        .bind(&pat)
        .bind(&pat)
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT u.name AS name, \
                (SELECT b.id FROM brands b WHERE b.name = u.name) AS id, \
                (SELECT COUNT(*) FROM products p \
                  WHERE p.brand = u.name AND p.deleted = 0) AS product_count, \
                (SELECT COUNT(*) FROM products p \
                  WHERE p.brand = u.name AND p.deleted = 0 \
                    AND p.status = 'active') AS active_count, \
                (SELECT COUNT(DISTINCT p.store_id) FROM products p \
                  WHERE p.brand = u.name AND p.deleted = 0) AS store_count, \
                (SELECT b.verified FROM brands b WHERE b.name = u.name) AS verified, \
                (SELECT b.owner_store_id FROM brands b WHERE b.name = u.name) AS owner_store_id \
         FROM ({union_sql}) u \
         ORDER BY product_count DESC, u.name LIMIT ? OFFSET ?"
    ))
    .bind(&pat)
    .bind(&pat)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        let id = os(r, "id")?;
        items.push(json!({
            "id": id,
            "name": s(r, "name")?, "product_count": i(r, "product_count")?,
            "active_count": i(r, "active_count")?,
            "store_count": i(r, "store_count")?,
            "registered": id.is_some(),
            "verified": i(r, "verified").unwrap_or(0) != 0,
            "owner_store_id": os(r, "owner_store_id").unwrap_or(None),
            "source": if id.is_some() {
                "brands_registry"
            } else {
                "derived_from_products.brand"
            },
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
        let key = s(r, "key")?;
        let values: Vec<String> = sqlx::query_scalar(
            "SELECT DISTINCT value FROM product_attributes \
             WHERE key = ? ORDER BY value LIMIT 20",
        )
        .bind(&key)
        .fetch_all(&state.pool)
        .await?;
        items.push(json!({
            "key": key,
            "distinct_values": i(r, "distinct_values")?,
            "values": values,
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

/// Stored evidence is a JSON array string; serve a real array.
fn evidence_array(raw: Option<String>) -> Value {
    match raw {
        Some(text) => serde_json::from_str::<Value>(&text)
            .ok()
            .filter(|v| v.is_array())
            .unwrap_or_else(|| json!([])),
        None => json!([]),
    }
}

fn ipr_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "ref": s(r, "ref")?,
        "user_id": os(r, "user_id")?, "right_type": s(r, "right_type")?,
        "holder_name": s(r, "holder_name")?,
        "contact_email": s(r, "contact_email")?,
        "listing": s(r, "listing")?, "description": s(r, "description")?,
        "evidence_urls": evidence_array(os(r, "evidence_urls")?),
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
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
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
    let row =
        sqlx::query("SELECT id, status, listing FROM ipr_reports WHERE id = ? OR ref = ? LIMIT 1")
            .bind(&id)
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| ApiError::NotFound("IPR report not found".into()))?;
    let row_id: String = row.try_get("id")?;
    let current: String = row.try_get("status")?;
    let listing: String = row.try_get("listing")?;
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
    // Upheld + listing names a real product: unpublish it.
    let listing_hidden = if next == "action_taken" {
        super::slice_b4::hide_ipr_listing(&mut tx, &listing, &auth.user_id).await?
    } else {
        false
    };
    audit(
        &mut tx,
        &auth.user_id,
        "ipr.status_change",
        "ipr_report",
        &row_id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM ipr_reports WHERE id = ?")
        .bind(&row_id)
        .fetch_one(&state.pool)
        .await?;
    let mut out = ipr_json(&row)?;
    out["reason"] = json!(why);
    out["listing_hidden"] = json!(listing_hidden);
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
    // SLA: an order still in flight (not delivered/completed/
    // cancelled) more than 48h after placement is "late".
    let placed_at = s(r, "placed_at")?;
    let status = s(r, "status")?;
    let age_hours = chrono::NaiveDateTime::parse_from_str(&placed_at, "%Y-%m-%d %H:%M:%S")
        .map(|placed| (chrono::Utc::now().naive_utc() - placed).num_minutes() as f64 / 60.0)
        .unwrap_or(0.0);
    let sla_status = if age_hours > 48.0
        && !matches!(status.as_str(), "delivered" | "completed" | "cancelled")
    {
        "late"
    } else {
        "on_track"
    };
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
        "placed_at": placed_at,
        "updated_at": os(r, "updated_at").unwrap_or(None),
        "age_hours": (age_hours * 10.0).round() / 10.0,
        "sla_status": sla_status,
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
         ORDER BY o.placed_at DESC, o.rowid DESC LIMIT ? OFFSET ?"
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
         FROM order_items WHERE order_id = ? LIMIT 500",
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
         WHERE order_id = ? ORDER BY at, rowid LIMIT 500",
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
    // Final-gap P1 #4 (migration 051): freeze the per-order
    // commission snapshot at completion, in the same tx as the
    // flip (shared seller.rs stamp; NULL-guarded, never
    // overwritten), so a later rate edit cannot reprice it.
    if next == "completed" {
        super::seller::stamp_commission_snapshot(&mut tx, &id).await?;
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
        Some(&why),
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
        Some(&why),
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
    let fee = fee_sql(crate::settings::commission_bp(&state.pool).await);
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
                COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN {fee} ELSE 0 END), 0) \
                    AS commission, \
                COALESCE(SUM(CASE WHEN o.status = 'cancelled' THEN 1 ELSE 0 END), 0) \
                    AS cancelled_orders, \
                MAX(o.placed_at) AS last_order_at, \
                COALESCE(SUM(CASE WHEN o.status NOT IN \
                    ('delivered', 'completed', 'cancelled') \
                    AND o.placed_at < datetime('now', '-48 hours') \
                    THEN 1 ELSE 0 END), 0) AS late_orders \
         FROM stores st LEFT JOIN orders o ON o.store_id = st.id \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.id = ?) \
         GROUP BY st.id ORDER BY sales DESC, st.id LIMIT ? OFFSET ?"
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
        let orders = i(r, "orders")?;
        let cancelled = i(r, "cancelled_orders")?;
        items.push(json!({
            "store_id": s(r, "store_id")?, "store_name": s(r, "store_name")?,
            "store_status": s(r, "store_status")?,
            "orders": orders, "sales": i(r, "sales")?,
            "commission": i(r, "commission")?,
            "cancelled_orders": cancelled,
            "last_order_at": os(r, "last_order_at")?,
            "late_orders": i(r, "late_orders")?,
            "cancel_rate": if orders > 0 {
                (cancelled as f64 / orders as f64 * 1000.0).round() / 1000.0
            } else {
                0.0
            },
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
// amount is capped at the unrefunded goods total and applied via
// the shared `orders::apply_order_refund_in_tx` (refund_total +
// proportional stock/`sold` restore + pro-rata coins, exactly like
// seller resolve / buyer counter-offer accept). No cash moves —
// there is no payment rail — `money_moved: false`.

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
    d.return_state, d.goods_received_at, d.replacement_order_id, \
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
        "reason": os(r, "reason")?,
        "evidence_urls": evidence_array(os(r, "evidence_urls")?),
        "seller_reply": os(r, "seller_reply")?,
        "resolution": os(r, "resolution")?,
        "resolution_note": os(r, "resolution_note")?,
        "refund_amount": oi(r, "refund_amount")?,
        "resolved_at": os(r, "resolved_at")?,
        "response_due_at": os(r, "response_due_at")?,
        "counter_offer_amount": oi(r, "counter_offer_amount")?,
        "counter_offer_status": os(r, "counter_offer_status")?,
        "escalated_at": os(r, "escalated_at")?,
        "return_state": os(r, "return_state")?,
        "goods_received_at": os(r, "goods_received_at")?,
        "replacement_order_id": os(r, "replacement_order_id")?,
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
         ORDER BY d.created_at DESC, d.rowid DESC LIMIT ? OFFSET ?"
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
         WHERE dispute_id = ? ORDER BY created_at, rowid LIMIT 500",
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
        // FIX-WAVE-2 P1: replacement goods recovered count too.
        let replacement = super::orders::replacement_value_goods(&mut *tx, &order_id).await?;
        let cap = (goods - already - replacement).max(0);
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
        // Shared refund path, after the guarded flip above (the
        // flip is the once-only guard): refund_total, proportional
        // stock/`sold` restore and pro-rata coins move together,
        // same as seller resolve / buyer counter-offer accept.
        // The helper re-checks the cap/cancelled rules in-tx; an
        // error drops `tx`, rolling the flip back with it.
        super::orders::apply_order_refund_in_tx(&mut tx, &order_id, amount).await?;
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
        note.as_deref(),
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
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"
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
    let clicks: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_clicks WHERE affiliate_id = ? AND is_valid = 1",
    )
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
        Some(&why),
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
             AS affiliate_name, \
             COALESCE((SELECT cv.is_self_purchase FROM affiliate_conversions cv \
                        WHERE cv.order_id = c.order_id), 0) AS is_self_purchase \
         FROM affiliate_commissions c {where_sql} \
         ORDER BY c.created_at DESC, c.rowid DESC LIMIT ? OFFSET ?"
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
    // Re-sync lifecycle first (same as the affiliate.rs admin
    // approve/reject routes): a commission on a cancelled/refunded
    // order reverses instead of being approved here.
    if let Ok(Some(affiliate_id)) = sqlx::query_scalar::<_, String>(
        "SELECT affiliate_id FROM affiliate_commissions WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await
    {
        crate::routes::affiliate::sync_lifecycle(&state.pool, Some(&affiliate_id), None).await?;
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(
        "SELECT affiliate_id, amount_taka, status FROM affiliate_commissions \
         WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    let row = row.ok_or_else(|| ApiError::NotFound("commission not found".into()))?;
    let affiliate_id: String = row.try_get("affiliate_id")?;
    let amount: i64 = row.try_get("amount_taka")?;
    let current: String = row.try_get("status")?;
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
    // Go through the commission ledger like every other decision
    // path (affiliate.rs admin_transition_commission); this route
    // must never move commission status off-ledger.
    let (kind, signed) = if next == "approved" {
        ("approve", amount)
    } else {
        ("reject", -amount)
    };
    sqlx::query(
        "INSERT OR IGNORE INTO affiliate_commission_ledger \
            (id, commission_id, affiliate_id, kind, amount_taka) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&affiliate_id)
    .bind(kind)
    .bind(signed)
    .execute(&mut *tx)
    .await?;
    if next == "rejected" {
        // Counted in affiliates.commissions at attribution; a
        // rejection must take it back out (counter drift).
        sqlx::query(
            "UPDATE affiliates SET commissions = MAX(commissions - ?, 0) \
             WHERE id = ?",
        )
        .bind(amount)
        .bind(&affiliate_id)
        .execute(&mut *tx)
        .await?;
    }
    audit(
        &mut tx,
        &auth.user_id,
        "affiliate_commission.decision",
        "affiliate_commission",
        &id,
        Some(&current),
        Some(&next),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(
        "SELECT c.*, (SELECT a.name FROM affiliates a WHERE a.id = c.affiliate_id) \
             AS affiliate_name, \
             COALESCE((SELECT cv.is_self_purchase FROM affiliate_conversions cv \
                        WHERE cv.order_id = c.order_id), 0) AS is_self_purchase \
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
        "destination": format!("/api/v1/affiliate/track/{}", s(r, "code")?),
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
             OR l.id = ? OR l.affiliate_id = ? \
             OR EXISTS (SELECT 1 FROM affiliates a WHERE a.id = l.affiliate_id \
                        AND a.name LIKE ? ESCAPE '\\') \
             OR EXISTS (SELECT 1 FROM products p WHERE p.id = l.product_id \
                        AND p.name LIKE ? ESCAPE '\\'))";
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
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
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
         ORDER BY l.created_at DESC, l.rowid DESC LIMIT ? OFFSET ?"
    ))
    .bind(&status)
    .bind(&status)
    .bind(&pat)
    .bind(&pat)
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
    let commission_percent = crate::settings::commission_percent(&state.pool).await;
    let fee = fee_sql(crate::settings::commission_bp(&state.pool).await);
    let row = sqlx::query(&format!(
        "SELECT COALESCE(SUM(o.total), 0) AS gross_sales, \
                COALESCE(SUM({GOODS_SQL}), 0) AS goods_sales, \
                COALESCE(SUM({fee}), 0) AS commission_revenue, \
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
        "commission_rate": commission_percent / 100.0,
        "seller_commission_percent": commission_percent,
        "commission_revenue": i(&row, "commission_revenue")?,
        "refunds": i(&row, "refunds")?,
        "orders": i(&row, "orders")?,
        "withdrawals_pending": withdrawals_pending,
        "by_payment_method": by_payment_method,
        "note": "no payment gateway: figures are derived from orders/withdrawal \
                 records; gross_sales is GMV, commission_revenue is the \
                 admin-set marketplace fee on goods (shipping excluded) for \
                 non-cancelled orders; no money moves through Nook",
        "money_moved": false,
    }))))
}

/// Derived seller settlement figures inside a write transaction:
/// (net, completed withdrawals, pending withdrawals, ledger paid,
/// dispute hold). Canonical net (P1 three-nets + double-pay):
/// SUM(per-order MAX(remaining - fee, 0)) over credit-eligible
/// orders only (completed + delivered history + non-self), fee
/// honoring commission rules — identical to seller.rs
/// compute_finances, so admin available == seller available.
async fn seller_settlement_tx(
    tx: &mut Tx<'_>,
    store_id: &str,
    bp: i64,
) -> Result<(i64, i64, i64, i64, i64)> {
    let row = sqlx::query(&format!(
        "SELECT COALESCE((SELECT SUM({net}) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = ? AND {CREDIT_SQL}), 0) AS net, \
                COALESCE((SELECT SUM({hold}) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = ? AND {CREDIT_SQL}), 0) AS dispute_hold, \
                COALESCE((SELECT SUM(w.amount) FROM seller_withdrawals w \
                           WHERE w.store_id = ? \
                             AND w.status = 'completed'), 0) AS withdrawn, \
                COALESCE((SELECT SUM(w.amount) FROM seller_withdrawals w \
                           WHERE w.store_id = ? \
                             AND w.status = 'pending'), 0) AS pending, \
                COALESCE((SELECT SUM(l.amount) FROM seller_payout_ledger l \
                           WHERE l.store_id = ?), 0) AS ledger_paid",
        net = net_expr(bp),
        hold = dispute_hold_expr(bp),
    ))
    .bind(store_id)
    .bind(store_id)
    .bind(store_id)
    .bind(store_id)
    .bind(store_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok((
        i(&row, "net")?,
        i(&row, "withdrawn")?,
        i(&row, "pending")?,
        i(&row, "ledger_paid")?,
        i(&row, "dispute_hold")?,
    ))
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
    // Canonical settlement view (same basis as seller finances):
    // gross = goods total of credit-eligible orders (shipping
    // excluded), commission = rule-honoring fee on remaining,
    // net = SUM(per-order MAX(remaining - fee, 0)). Available
    // subtracts completed+pending withdrawals, ledger settlements
    // and the open-dispute hold, so it equals the seller's
    // available_balance for the same store.
    let bp = crate::settings::commission_bp(&state.pool).await;
    let rows = sqlx::query(&format!(
        "SELECT st.id AS store_id, st.name AS store_name, \
                st.payout_method, st.payout_account, \
                COALESCE((SELECT SUM({GOODS_SQL}) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = st.id AND {CREDIT_SQL}), 0) AS gross, \
                COALESCE((SELECT SUM({fee}) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = st.id AND {CREDIT_SQL}), 0) AS commission, \
                COALESCE((SELECT SUM(o.refund_total) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = st.id AND {CREDIT_SQL}), 0) AS refunds, \
                COALESCE((SELECT SUM({net}) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = st.id AND {CREDIT_SQL}), 0) AS net, \
                COALESCE((SELECT SUM({hold}) FROM orders o \
                           JOIN stores s ON s.id = o.store_id \
                           WHERE o.store_id = st.id AND {CREDIT_SQL}), 0) AS dispute_hold, \
                COALESCE((SELECT SUM(w.amount) FROM seller_withdrawals w \
                           WHERE w.store_id = st.id \
                             AND w.status = 'completed'), 0) AS withdrawn, \
                COALESCE((SELECT SUM(w.amount) FROM seller_withdrawals w \
                           WHERE w.store_id = st.id \
                             AND w.status = 'pending'), 0) AS pending, \
                COALESCE((SELECT SUM(l.amount) FROM seller_payout_ledger l \
                           WHERE l.store_id = st.id), 0) AS ledger_paid \
         FROM stores st \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' OR st.id = ?) \
         ORDER BY gross DESC, st.id LIMIT ? OFFSET ?",
        fee = commission_expr(bp),
        net = net_expr(bp),
        hold = dispute_hold_expr(bp),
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
        let net = i(r, "net")?;
        let dispute_hold = i(r, "dispute_hold")?;
        let withdrawn = i(r, "withdrawn")?;
        let pending = i(r, "pending")?;
        let ledger_paid = i(r, "ledger_paid")?;
        items.push(json!({
            "store_id": s(r, "store_id")?, "store_name": s(r, "store_name")?,
            "payout_method": os(r, "payout_method")?,
            "payout_account_masked": mask_account(os(r, "payout_account")?),
            // Store's CURRENT destination: correct for a NEW ledger
            // settlement recorded now. Withdrawal payouts use the
            // per-withdrawal snapshot instead (list_withdrawals).
            "payout_account": os(r, "payout_account")?,
            "payout_account_source": "store_current",
            "gross": gross, "commission": commission, "refunds": refunds,
            "net": net, "withdrawn": withdrawn, "pending": pending,
            "ledger_paid": ledger_paid, "dispute_hold": dispute_hold,
            "payable": (net - withdrawn - ledger_paid - dispute_hold).max(0),
            "available": (net - withdrawn - pending - ledger_paid - dispute_hold).max(0),
            "money_moved": false,
            "source": "derived_from_orders_and_withdrawal_records",
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

const WITHDRAWAL_STATUSES: [&str; 4] = ["pending", "completed", "failed", "cancelled"];

fn withdrawal_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    // P1-6: pay/show the destination SNAPSHOT taken at request
    // time, never the store's current payout_account (a later
    // destination change must not redirect an earlier request).
    // Source precedence is applied by
    // `apply_withdrawal_snapshot_column`: migration-050
    // seller_withdrawals.payout_account first, then the wave-1
    // admin_audit_log snapshot selected here. Legacy rows with
    // neither show null + source "none" — admin must verify the
    // destination out-of-band rather than pay the current one.
    let account = os(r, "payout_account").unwrap_or(None);
    Ok(json!({
        "id": s(r, "id")?, "store_id": s(r, "store_id")?,
        "store_name": os(r, "store_name").unwrap_or(None),
        "user_id": s(r, "user_id")?, "amount": i(r, "amount")?,
        "method": s(r, "method")?,
        "payout_account_masked": mask_account(account.clone()),
        // Admin-only endpoint: full snapshot destination to pay.
        "payout_account": account,
        "payout_account_source": if account.is_some() {
            "snapshot"
        } else {
            "none"
        },
        "status": s(r, "status")?, "reference": os(r, "reference")?,
        "created_at": s(r, "created_at")?,
        "money_moved": false,
    }))
}

const WITHDRAWAL_COLS: &str = "w.id, w.store_id, w.user_id, w.amount, w.method, \
    w.status, w.reference, w.created_at, \
    (SELECT st.name FROM stores st WHERE st.id = w.store_id) AS store_name, \
    (SELECT json_extract(a.after_status, '$.account') \
       FROM admin_audit_log a \
      WHERE a.action = 'seller_withdrawal_request' \
        AND a.target_type = 'seller_withdrawal' AND a.target_id = w.id \
      ORDER BY a.created_at DESC, a.rowid DESC LIMIT 1) \
        AS payout_account";

/// Prefer the migration-050 snapshot column over the audit-log
/// snapshot when the column exists and is stamped. Pragma-checked
/// so this compiles AND runs on a pre-050 DB (audit fallback).
async fn apply_withdrawal_snapshot_column(pool: &SqlitePool, items: &mut [Value]) -> Result<()> {
    let has_col: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM pragma_table_info('seller_withdrawals') \
         WHERE name = 'payout_account'",
    )
    .fetch_one(pool)
    .await
    .unwrap_or(0);
    if has_col == 0 || items.is_empty() {
        return Ok(());
    }
    let ids: Vec<String> = items
        .iter()
        .filter_map(|i| i["id"].as_str().map(str::to_string))
        .collect();
    if ids.is_empty() {
        return Ok(());
    }
    let placeholders = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let sql = format!(
        "SELECT id, payout_account FROM seller_withdrawals \
         WHERE payout_account IS NOT NULL AND id IN ({placeholders})"
    );
    let mut q = sqlx::query(&sql);
    for id in &ids {
        q = q.bind(id);
    }
    let rows = q.fetch_all(pool).await?;
    let mut by_id = std::collections::HashMap::new();
    for r in &rows {
        by_id.insert(s(r, "id")?, os(r, "payout_account")?);
    }
    for item in items.iter_mut() {
        if let Some(id) = item["id"].as_str() {
            if let Some(Some(account)) = by_id.get(id) {
                item["payout_account"] = json!(account);
                item["payout_account_masked"] = json!(mask_account(Some(account.clone())));
                item["payout_account_source"] = json!("snapshot");
            }
        }
    }
    Ok(())
}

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
         ORDER BY w.created_at DESC, w.rowid DESC LIMIT ? OFFSET ?"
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
    apply_withdrawal_snapshot_column(&state.pool, &mut items).await?;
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
    let bp = crate::settings::commission_bp(&state.pool).await;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT status, store_id, amount FROM seller_withdrawals WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let row = row.ok_or_else(|| ApiError::NotFound("withdrawal not found".into()))?;
    let current: String = row.try_get("status")?;
    if current != "pending" {
        return Err(ApiError::Conflict(format!(
            "only a pending withdrawal can change status (status is '{current}')"
        )));
    }
    if next == "completed" {
        // Double-pay guard: ledger settlements already recorded for
        // this store reduce what a withdrawal may complete for.
        let store_id: String = row.try_get("store_id")?;
        let amount: i64 = row.try_get("amount")?;
        let (net, withdrawn, _pending, ledger_paid, dispute_hold) =
            seller_settlement_tx(&mut tx, &store_id, bp).await?;
        let available = (net - withdrawn - ledger_paid - dispute_hold).max(0);
        if amount > available {
            return Err(ApiError::Conflict(format!(
                "withdrawal of ৳{amount} exceeds the store's available                  balance of ৳{available} after recorded ledger settlements"
            )));
        }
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
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    // Notify the store owner (best-effort, after commit). Seller
    // withdrawals have no 'approved' status: completed is the paid
    // record, failed/cancelled are the not-approved outcomes.
    if let Ok(Some((store_id, amount))) = sqlx::query_as::<_, (String, i64)>(
        "SELECT store_id, amount FROM seller_withdrawals WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await
    {
        if let Ok(Some(owner)) = super::notifications::store_owner_id(&state.pool, &store_id).await
        {
            let (key, title, body_text) = if next == "completed" {
                (
                    "payout_paid",
                    format!("Payout paid: ৳{amount}"),
                    "Recorded as paid by Nook.".to_string(),
                )
            } else {
                (
                    "payout_rejected",
                    format!("Payout request was not approved: ৳{amount}"),
                    why.clone(),
                )
            };
            let _ = super::notifications::notify(
                &state.pool,
                &owner,
                "payout",
                &title,
                &body_text,
                None,
                Some("/commerce.html?view=seller&tab=finances"),
                Some(key),
                &json!({ "amount": amount }),
            )
            .await;
        }
    }
    let row = sqlx::query(&format!(
        "SELECT {WITHDRAWAL_COLS} FROM seller_withdrawals w WHERE w.id = ?"
    ))
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    let mut out = withdrawal_json(&row)?;
    apply_withdrawal_snapshot_column(&state.pool, std::slice::from_mut(&mut out)).await?;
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
    let rows = sqlx::query(&format!(
        "{union_sql} ORDER BY at DESC, source, id, reference LIMIT ? OFFSET ?"
    ))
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
         ORDER BY pc.scope = 'sitewide' DESC, pc.code, pc.rowid LIMIT ? OFFSET ?"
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
    #[serde(default)]
    active: Option<bool>,
    #[serde(default)]
    code: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    percent: Option<i64>,
    #[serde(default)]
    off: Option<i64>,
    #[serde(default)]
    min_spend: Option<i64>,
    #[serde(default)]
    max_discount: Option<i64>,
    #[serde(default)]
    expires_at: Option<String>,
    #[serde(default)]
    scope: Option<String>,
    #[serde(default)]
    product_id: Option<String>,
    #[serde(default)]
    store_id: Option<String>,
    #[serde(default)]
    is_select: Option<bool>,
    #[serde(default)]
    reason: Option<String>,
}

/// Validate the editable coupon fields shared by create/patch.
/// Returns normalised (code, kind, scope) when supplied.
fn validate_coupon_fields(body: &CouponBody) -> Result<()> {
    if let Some(code) = &body.code {
        let code = code.trim();
        if code.is_empty() || code.chars().count() > 40 {
            return Err(ApiError::BadRequest("code must be 1-40 chars".into()));
        }
    }
    if let Some(kind) = &body.kind {
        if !matches!(kind.as_str(), "percent" | "flat") {
            return Err(ApiError::BadRequest("kind must be percent or flat".into()));
        }
    }
    if let Some(scope) = &body.scope {
        if !matches!(scope.as_str(), "product" | "store" | "sitewide") {
            return Err(ApiError::BadRequest(
                "scope must be product, store or sitewide".into(),
            ));
        }
    }
    if let Some(p) = body.percent {
        if !(0..=100).contains(&p) {
            return Err(ApiError::BadRequest("percent must be 0-100".into()));
        }
    }
    for (label, v) in [
        ("off", body.off),
        ("min_spend", body.min_spend),
        ("max_discount", body.max_discount),
    ] {
        if let Some(v) = v {
            if v < 0 {
                return Err(ApiError::BadRequest(format!("{label} must be >= 0")));
            }
        }
    }
    if let Some(exp) = clean(&body.expires_at) {
        if crate::pricing::parse_expires_at(&exp).is_none() {
            return Err(ApiError::BadRequest(
                "expires_at must be YYYY-MM-DD or YYYY-MM-DD HH:MM:SS (UTC)".into(),
            ));
        }
    }
    Ok(())
}

async fn fetch_coupon(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(&format!(
        "SELECT {COUPON_COLS} FROM product_coupons pc WHERE pc.id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("coupon not found".into()))?;
    coupon_json(&row)
}

async fn patch_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<CouponBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    validate_coupon_fields(&body)?;
    let why = clean(&body.reason).unwrap_or_default();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current = sqlx::query(
        "SELECT active, code, kind, percent, off, min_spend, max_discount, \
                expires_at, is_select, scope, product_id, store_id \
         FROM product_coupons WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("coupon not found".into()))?;
    let current_active: i64 = current.try_get("active")?;
    let current_code: String = current.try_get("code")?;
    // Coupons OFF kill switch (owner decision 2026-12-03, batch
    // C): while OFF an admin cannot activate/reactivate a non-AFF
    // coupon, nor edit the terms of one that is already active.
    // Deactivating (active=false) and editing an inactive draft
    // stay allowed, so a coupon can always be switched off.
    // (A rename INTO AFF- is rejected by the reservation check
    // below with its own error, so it skips this gate.)
    if !is_aff_code(&current_code)
        && !body.code.as_deref().is_some_and(is_aff_code)
        && body.active != Some(false)
    {
        let terms_present = body.code.is_some()
            || body.kind.is_some()
            || body.percent.is_some()
            || body.off.is_some()
            || body.min_spend.is_some()
            || body.max_discount.is_some()
            || body.expires_at.is_some()
            || body.scope.is_some()
            || body.product_id.is_some()
            || body.store_id.is_some()
            || body.is_select.is_some();
        let activating = body.active == Some(true) && current_active == 0;
        let editing_active = current_active != 0 && (body.active == Some(true) || terms_present);
        if (activating || editing_active) && !super::orders::coupons_enabled(&state.pool).await {
            return Err(ApiError::Forbidden(
                "coupons are currently disabled on Nook; a coupon cannot be activated while coupons are off".into(),
            ));
        }
    }
    // P1 AFF- reservation: renaming INTO the reserved prefix is
    // refused; a synced AFF row's discount terms (code/percent/
    // cap/kind/off/min_spend/is_select/scope/store) are immutable
    // via admin patch too — only active-toggle (deactivating a
    // fake/stale row) is allowed. Terms change via the seller's
    // affiliate-coupon setting + re-sync.
    if let Some(code) = body.code.as_deref().map(str::trim) {
        if is_aff_code(code) && !code.eq_ignore_ascii_case(&current_code) {
            return Err(ApiError::BadRequest(
                "coupon codes starting with AFF- are reserved for affiliate coupons".into(),
            ));
        }
    }
    if is_aff_code(&current_code) {
        let cur_percent: i64 = current.try_get::<Option<i64>, _>("percent")?.unwrap_or(0);
        let cur_off: i64 = current.try_get::<Option<i64>, _>("off")?.unwrap_or(0);
        let cur_min: i64 = current.try_get::<Option<i64>, _>("min_spend")?.unwrap_or(0);
        let cur_cap: Option<i64> = current.try_get("max_discount")?;
        let cur_kind: String = current.try_get("kind")?;
        let cur_scope: String = current.try_get("scope")?;
        let cur_select: i64 = current.try_get::<Option<i64>, _>("is_select")?.unwrap_or(0);
        let terms_changed = body.percent.is_some_and(|v| v != cur_percent)
            || body.off.is_some_and(|v| v != cur_off)
            || body.min_spend.is_some_and(|v| v != cur_min)
            || body.max_discount.is_some_and(|v| Some(v) != cur_cap)
            || body.kind.as_deref().is_some_and(|k| k != cur_kind)
            || body.scope.as_deref().is_some_and(|k| k != cur_scope)
            || body.is_select.is_some_and(|v| (v as i64) != cur_select)
            || clean(&body.product_id).is_some()
            || clean(&body.store_id).is_some()
            || clean(&body.expires_at).is_some();
        if terms_changed {
            return Err(ApiError::Forbidden(
                "affiliate (AFF-) coupons are system-managed; only deactivation \
                 is allowed here"
                    .into(),
            ));
        }
    }
    if let Some(code) = body.code.as_deref().map(str::trim) {
        if !code.eq_ignore_ascii_case(&current_code) {
            let dup: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM product_coupons \
                 WHERE UPPER(code) = UPPER(?) AND id <> ?",
            )
            .bind(code)
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
            if dup > 0 {
                return Err(ApiError::Conflict(format!(
                    "coupon code '{code}' already exists"
                )));
            }
        }
    }
    // Effective (stored + patch) values must satisfy the same rules
    // create_coupon enforces.
    let eff_kind: String = body.kind.clone().unwrap_or(current.try_get("kind")?);
    let eff_percent: i64 = body
        .percent
        .unwrap_or(current.try_get::<Option<i64>, _>("percent")?.unwrap_or(0));
    let eff_off: i64 = body
        .off
        .unwrap_or(current.try_get::<Option<i64>, _>("off")?.unwrap_or(0));
    if eff_kind == "percent" && eff_percent <= 0 {
        return Err(ApiError::BadRequest(
            "percent coupons need percent > 0".into(),
        ));
    }
    if eff_kind == "flat" && eff_off <= 0 {
        return Err(ApiError::BadRequest("flat coupons need off > 0".into()));
    }
    let eff_scope: String = body.scope.clone().unwrap_or(current.try_get("scope")?);
    let eff_product =
        clean(&body.product_id).or(current.try_get::<Option<String>, _>("product_id")?);
    let eff_store = clean(&body.store_id).or(current.try_get::<Option<String>, _>("store_id")?);
    if eff_scope == "product" && eff_product.is_none() {
        return Err(ApiError::BadRequest(
            "product-scope coupons need product_id".into(),
        ));
    }
    if eff_scope == "store" && eff_store.is_none() {
        return Err(ApiError::BadRequest(
            "store-scope coupons need store_id".into(),
        ));
    }
    if let Some(pid) = clean(&body.product_id) {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE id = ?")
            .bind(&pid)
            .fetch_one(&mut *tx)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "product '{pid}' does not exist"
            )));
        }
    }
    if let Some(sid) = clean(&body.store_id) {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = ?")
            .bind(&sid)
            .fetch_one(&mut *tx)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "store '{sid}' does not exist"
            )));
        }
    }
    sqlx::query(
        "UPDATE product_coupons SET \
         active = COALESCE(?, active), \
         code = COALESCE(?, code), \
         kind = COALESCE(?, kind), \
         percent = COALESCE(?, percent), \
         off = COALESCE(?, off), \
         min_spend = COALESCE(?, min_spend), \
         max_discount = COALESCE(?, max_discount), \
         expires_at = COALESCE(?, expires_at), \
         scope = COALESCE(?, scope), \
         product_id = COALESCE(?, product_id), \
         store_id = COALESCE(?, store_id), \
         is_select = COALESCE(?, is_select) \
         WHERE id = ?",
    )
    .bind(body.active.map(|a| if a { 1i64 } else { 0 }))
    .bind(body.code.as_deref().map(str::trim))
    .bind(body.kind.as_deref())
    .bind(body.percent)
    .bind(body.off)
    .bind(body.min_spend)
    .bind(body.max_discount)
    .bind(clean(&body.expires_at))
    .bind(body.scope.as_deref())
    .bind(clean(&body.product_id))
    .bind(clean(&body.store_id))
    .bind(body.is_select.map(|a| if a { 1i64 } else { 0 }))
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "coupon.update",
        "product_coupon",
        &id,
        Some(if current_active != 0 {
            "active"
        } else {
            "inactive"
        }),
        Some(match body.active {
            Some(true) => "active",
            Some(false) => "inactive",
            None => "edited",
        }),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let mut out = fetch_coupon(&state.pool, &id).await?;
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
                r.title, r.body, r.helpful, r.created_at, r.hidden, \
                (SELECT p.name FROM products p WHERE p.id = r.product_id) \
                    AS product_name \
         FROM reviews r {where_sql} \
         ORDER BY r.created_at DESC, r.rowid DESC LIMIT ? OFFSET ?"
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
            "hidden": i(r, "hidden")? != 0,
        }));
    }
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

/// Best-effort stored store-rating recompute after a review
/// hide/delete commits (slice_b4 owns the rating rule; the product
/// rating above is already recomputed in-transaction).
async fn recompute_store_rating_for_product(pool: &SqlitePool, product_id: &str) {
    if let Ok(Some(store_id)) =
        sqlx::query_scalar::<_, String>("SELECT store_id FROM products WHERE id = ?")
            .bind(product_id)
            .fetch_optional(pool)
            .await
    {
        let _ = super::slice_b4::recompute_store_rating(pool, &store_id).await;
    }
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
                             WHERE product_id = ? AND hidden = 0), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews \
                           WHERE product_id = ? AND hidden = 0) \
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
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    recompute_store_rating_for_product(&state.pool, &product_id).await;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "deleted": true, "product_id": product_id, "reason": why,
    }))))
}

// ---------------------------------------------------------------------------
// 13. Contact messages (list exists in contact.rs; triage PATCH here)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ContactPatchBody {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    priority: Option<String>,
    #[serde(default)]
    assigned_to: Option<String>,
    #[serde(default)]
    admin_reply: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_contact_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<ContactPatchBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let next = body
        .status
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase());
    if let Some(next) = &next {
        if !matches!(next.as_str(), "read" | "resolved") {
            return Err(ApiError::BadRequest(
                "status must be read or resolved".into(),
            ));
        }
    }
    let priority = body
        .priority
        .as_deref()
        .map(|s| s.trim().to_ascii_lowercase());
    if let Some(priority) = &priority {
        if !matches!(priority.as_str(), "low" | "normal" | "high" | "urgent") {
            return Err(ApiError::BadRequest(
                "priority must be low, normal, high or urgent".into(),
            ));
        }
    }
    let assigned_to = clean(&body.assigned_to);
    let admin_reply = clean(&body.admin_reply);
    if let Some(reply) = &admin_reply {
        if reply.chars().count() > 5000 {
            return Err(ApiError::BadRequest(
                "admin_reply is too long (max 5000 chars)".into(),
            ));
        }
    }
    if next.is_none() && priority.is_none() && assigned_to.is_none() && admin_reply.is_none() {
        return Err(ApiError::BadRequest(
            "nothing to update: provide status, priority, assigned_to or admin_reply".into(),
        ));
    }
    let why = clean(&body.reason).unwrap_or_default();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT status, email, topic FROM contact_messages WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("contact message not found".into()))?;
    let current: String = row.try_get("status")?;
    let contact_email: String = row.try_get("email")?;
    let topic: String = row.try_get("topic")?;
    if let Some(next) = &next {
        let allowed = matches!(
            (current.as_str(), next.as_str()),
            ("new", "read") | ("new", "resolved") | ("read", "resolved")
        );
        if !allowed {
            return Err(ApiError::Conflict(format!(
                "cannot move a contact message from '{current}' to '{next}'"
            )));
        }
    }
    sqlx::query(
        "UPDATE contact_messages SET \
         status = COALESCE(?, status), \
         priority = COALESCE(?, priority), \
         assigned_to = COALESCE(?, assigned_to), \
         admin_reply = COALESCE(?, admin_reply), \
         replied_at = CASE WHEN ? IS NOT NULL THEN datetime('now') \
                           ELSE replied_at END \
         WHERE id = ?",
    )
    .bind(&next)
    .bind(&priority)
    .bind(&assigned_to)
    .bind(&admin_reply)
    .bind(&admin_reply)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "contact_message.update",
        "contact_message",
        &id,
        Some(&current),
        Some(next.as_deref().unwrap_or(&current)),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    // Best-effort email of the reply through the configured sender
    // (Resend/SMTP, same config as admin OTP). Honest result: the
    // stored reply is the record either way.
    let (email_sent, email_note) = match &admin_reply {
        Some(reply) => {
            let subject = format!("Re: your Nook message ({topic})");
            let content = crate::admin_otp::MailContent {
                heading: "Reply from Nook Support",
                paragraphs: &[reply.as_str()],
                code: None,
                expiry: None,
                ignore_line: Some("You received this because you contacted Nook Support."),
            };
            match crate::admin_otp::send_templated_email(&contact_email, &subject, &content).await {
                Ok(()) => (true, Value::Null),
                Err(category) => (
                    false,
                    json!(format!("reply stored; email not sent ({category})")),
                ),
            }
        }
        None => (false, Value::Null),
    };
    let row = sqlx::query(
        "SELECT id, name, email, topic, order_number, message, status, created_at, \
                admin_reply, replied_at, priority, assigned_to \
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
        "admin_reply": os(&row, "admin_reply")?,
        "replied_at": os(&row, "replied_at")?,
        "priority": s(&row, "priority")?,
        "assigned_to": os(&row, "assigned_to")?,
        "email_sent": email_sent,
        "email_note": email_note,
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
             OR a.action LIKE ? ESCAPE '\\' OR a.target_type LIKE ? ESCAPE '\\' \
             OR a.reason LIKE ? ESCAPE '\\')";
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
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT a.id, a.actor_user_id, \
                (SELECT u.email FROM users u WHERE u.id = a.actor_user_id) \
                    AS actor_email, \
                a.action, a.target_type, a.target_id, a.before_status, \
                a.after_status, a.ip_address, a.created_at, a.reason \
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
            "reason": os(r, "reason")?,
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
         ORDER BY u.created_at, u.rowid LIMIT ? OFFSET ?"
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

async fn settings_json(pool: &SqlitePool) -> Value {
    let percent = crate::settings::commission_percent(pool).await;
    let affiliate_tables = table_exists(pool, "affiliate_links").await.unwrap_or(false);
    json!({
        "seller_commission_percent": percent,
        "commission_rate": percent / 100.0,
        "commission_basis": "admin-set percent of goods total (subtotal - discount - coins), \
                             shipping excluded; stored in platform_settings",
        "free_shipping_threshold": crate::settings::free_shipping_threshold(pool).await,
        "buyer_protection_days": crate::settings::buyer_protection_days(pool).await,
        "non_receipt_days": crate::settings::non_receipt_days(pool).await,
        "qc_required": crate::product_ext::qc_required(pool).await,
        "qc_auto_approve": !crate::product_ext::qc_required(pool).await,
        "affiliate_commission_rate": Value::Null,
        "currency": "BDT",
        "payment_gateway": Value::Null,
        "payout_rail": Value::Null,
        "backup": "GET /admin/backup/status",
        "affiliate_center_tables_present": affiliate_tables,
        "gaps": [
            "no payment gateway / settlement rail: finance is derived, money_moved is always false; seller payout ledger is record-keeping only",
            "affiliate commission rate not decided (affiliates.commission_rate is NULL unless a campaign sets it)",
            "seller_withdrawals has no approved/rejected status (pending|completed|failed|cancelled only)",
            "admin dispute refund applies the shared refund path (refund_total + proportional stock/coins); no cash moves, there is no payment rail",
            "admin finance basis is non-cancelled orders; seller finance basis is completed orders only",
        ],
    })
}

async fn get_settings(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    Ok(Json(ApiResponse::new(settings_json(&state.pool).await)))
}

#[derive(Debug, Deserialize)]
struct SettingsBody {
    #[serde(default)]
    seller_commission_percent: Option<f64>,
    #[serde(default)]
    free_shipping_threshold: Option<i64>,
    #[serde(default)]
    buyer_protection_days: Option<i64>,
    #[serde(default)]
    non_receipt_days: Option<i64>,
    /// 058 QC switch: publish -> pending_review until admin approves.
    #[serde(default)]
    qc_required: Option<Value>,
    /// Inverse spelling of the same switch (auto-approve = no QC).
    #[serde(default)]
    qc_auto_approve: Option<Value>,
    #[serde(default)]
    reason: Option<String>,
}

fn setting_bool(v: &Value) -> Option<bool> {
    match v {
        Value::Bool(b) => Some(*b),
        Value::Number(n) => n.as_i64().map(|n| n != 0),
        Value::String(s) => match s.trim().to_ascii_lowercase().as_str() {
            "1" | "true" | "yes" => Some(true),
            "0" | "false" | "no" => Some(false),
            _ => None,
        },
        _ => None,
    }
}

async fn put_settings(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<SettingsBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut updates: Vec<(&str, String)> = Vec::new();
    if let Some(v) = body.seller_commission_percent {
        if !v.is_finite() || !(0.0..=50.0).contains(&v) {
            return Err(ApiError::BadRequest(
                "seller_commission_percent must be between 0 and 50".into(),
            ));
        }
        updates.push(("seller_commission_percent", v.to_string()));
    }
    if let Some(v) = body.free_shipping_threshold {
        if !(0..=1_000_000).contains(&v) {
            return Err(ApiError::BadRequest(
                "free_shipping_threshold must be between 0 and 1000000".into(),
            ));
        }
        updates.push(("free_shipping_threshold", v.to_string()));
    }
    if let Some(v) = body.buyer_protection_days {
        if !(1..=365).contains(&v) {
            return Err(ApiError::BadRequest(
                "buyer_protection_days must be between 1 and 365".into(),
            ));
        }
        updates.push(("buyer_protection_days", v.to_string()));
    }
    if let Some(v) = body.non_receipt_days {
        if !(1..=730).contains(&v) {
            return Err(ApiError::BadRequest(
                "non_receipt_days must be between 1 and 730".into(),
            ));
        }
        updates.push(("non_receipt_days", v.to_string()));
    }
    if let Some(v) = &body.qc_required {
        let on = setting_bool(v)
            .ok_or_else(|| ApiError::BadRequest("qc_required must be true or false".into()))?;
        updates.push(("qc_required", if on { "1".into() } else { "0".into() }));
        updates.push(("qc_auto_approve", if on { "0".into() } else { "1".into() }));
    }
    if let Some(v) = &body.qc_auto_approve {
        let on = setting_bool(v)
            .ok_or_else(|| ApiError::BadRequest("qc_auto_approve must be true or false".into()))?;
        updates.push(("qc_auto_approve", if on { "1".into() } else { "0".into() }));
        updates.push(("qc_required", if on { "0".into() } else { "1".into() }));
    }
    if updates.is_empty() {
        return Err(ApiError::BadRequest(
            "nothing to update: provide at least one setting".into(),
        ));
    }
    let why = clean(&body.reason);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut changed = Vec::new();
    for (key, value) in &updates {
        let before: Option<String> =
            sqlx::query_scalar("SELECT value FROM platform_settings WHERE key = ?")
                .bind(key)
                .fetch_optional(&mut *tx)
                .await?;
        sqlx::query(
            "INSERT INTO platform_settings (key, value, updated_by, updated_at) \
             VALUES (?, ?, ?, datetime('now')) \
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, \
                updated_by = excluded.updated_by, \
                updated_at = datetime('now')",
        )
        .bind(key)
        .bind(value)
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
        changed.push(format!(
            "{key}: {} -> {value}",
            before.as_deref().unwrap_or("-")
        ));
    }
    audit(
        &mut tx,
        &auth.user_id,
        "settings.update",
        "platform_settings",
        "platform",
        None,
        Some(&changed.join("; ")),
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(settings_json(&state.pool).await)))
}

/// Public, unauthenticated: the storefront reads the free-shipping
/// threshold (and protection windows) from here instead of a
/// hardcoded constant.
async fn public_platform_settings(
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<Value>>> {
    Ok(Json(ApiResponse::new(json!({
        "free_shipping_threshold":
            crate::settings::free_shipping_threshold(&state.pool).await,
        "seller_commission_percent":
            crate::settings::commission_percent(&state.pool).await,
        "buyer_protection_days":
            crate::settings::buyer_protection_days(&state.pool).await,
        "non_receipt_days":
            crate::settings::non_receipt_days(&state.pool).await,
        "qc_required": crate::product_ext::qc_required(&state.pool).await,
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
         FROM notifications n ORDER BY n.created_at DESC, n.rowid DESC LIMIT ? OFFSET ?",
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
        "note": "recent notifications; broadcast via POST /admin/notifications/broadcast",
    }))))
}

// ---------------------------------------------------------------------------
// 15. Suspension + strikes (migration 039)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct SuspensionBody {
    action: String,
    #[serde(default)]
    reason: Option<String>,
}

fn suspension_action(body: &SuspensionBody) -> Result<(String, String)> {
    let action = body.action.trim().to_ascii_lowercase();
    if !matches!(action.as_str(), "suspend" | "reactivate" | "warning") {
        return Err(ApiError::BadRequest(
            "action must be suspend, reactivate or warning".into(),
        ));
    }
    let why = reason(&body.reason)?;
    Ok((action, why))
}

async fn record_strike(
    tx: &mut Tx<'_>,
    user_id: Option<&str>,
    store_id: Option<&str>,
    action: &str,
    why: &str,
    actor: &str,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO account_strikes \
         (id, user_id, store_id, action, reason, actor_user_id) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(store_id)
    .bind(action)
    .bind(why)
    .bind(actor)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Hide a store's live products because of a suspension. Only
/// currently-active products are flagged, so reactivation restores
/// exactly those (a product the seller/admin had drafted stays draft).
async fn hide_store_products(tx: &mut Tx<'_>, store_id: &str) -> Result<()> {
    sqlx::query(
        "UPDATE products SET status = 'draft', hidden_by_suspension = 1 \
         WHERE store_id = ? AND status = 'active' AND deleted = 0",
    )
    .bind(store_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// Status a suspended store returns to on reactivate. A store
/// whose seller KYC is on file but not approved (pending /
/// under_review / rejected) goes back to `pending`, never
/// `active` — reactivation must not promote a KYC-pending store
/// past verification. Stores with no KYC row are legacy stores
/// that were active before KYC existed; restoring them to
/// `active` is a restore, not a promotion.
async fn reactivate_store_status(tx: &mut Tx<'_>, store_id: &str) -> Result<&'static str> {
    let kyc: Option<String> =
        sqlx::query_scalar("SELECT status FROM seller_kyc WHERE store_id = ?")
            .bind(store_id)
            .fetch_optional(&mut **tx)
            .await?;
    Ok(match kyc.as_deref() {
        Some("approved") | None => "active",
        Some(_) => "pending",
    })
}

async fn restore_store_products(tx: &mut Tx<'_>, store_id: &str) -> Result<()> {
    sqlx::query(
        "UPDATE products SET status = 'active', hidden_by_suspension = 0 \
         WHERE store_id = ? AND hidden_by_suspension = 1 AND deleted = 0",
    )
    .bind(store_id)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn patch_user_suspension(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<SuspensionBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let (action, why) = suspension_action(&body)?;
    if id == auth.user_id {
        return Err(ApiError::Forbidden("you cannot suspend yourself".into()));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT role, suspended_at FROM users WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let role: String = row.try_get("role")?;
    let suspended_at: Option<String> = row.try_get("suspended_at")?;
    if role == "admin" && action == "suspend" {
        return Err(ApiError::Forbidden(
            "an admin account cannot be suspended".into(),
        ));
    }
    let before = if suspended_at.is_some() {
        "suspended"
    } else {
        "active"
    };
    match action.as_str() {
        "warning" => {}
        "suspend" => {
            if suspended_at.is_some() {
                return Err(ApiError::Conflict("user is already suspended".into()));
            }
            // Bump token_version: live sessions die at once (the
            // AuthUser extractor also checks suspended_at).
            sqlx::query(
                "UPDATE users SET suspended_at = datetime('now'), \
                 suspension_reason = ?, token_version = token_version + 1 \
                 WHERE id = ?",
            )
            .bind(&why)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            // Cascade owned stores (remembering which ones this
            // suspension took down, so reactivation restores only
            // those and never a store suspended on its own).
            let stores: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM stores WHERE owner_user_id = ? AND status <> 'suspended'",
            )
            .bind(&id)
            .fetch_all(&mut *tx)
            .await?;
            for store_id in &stores {
                sqlx::query(
                    "UPDATE stores SET status = 'suspended', \
                     suspension_reason = ?, suspended_via_user = 1 \
                     WHERE id = ?",
                )
                .bind(&why)
                .bind(store_id)
                .execute(&mut *tx)
                .await?;
                hide_store_products(&mut tx, store_id).await?;
            }
        }
        "reactivate" => {
            if suspended_at.is_none() {
                return Err(ApiError::Conflict("user is not suspended".into()));
            }
            sqlx::query(
                "UPDATE users SET suspended_at = NULL, suspension_reason = NULL \
                 WHERE id = ?",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            let stores: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM stores WHERE owner_user_id = ? \
                 AND status = 'suspended' AND suspended_via_user = 1",
            )
            .bind(&id)
            .fetch_all(&mut *tx)
            .await?;
            for store_id in &stores {
                let restored = reactivate_store_status(&mut tx, store_id).await?;
                sqlx::query(
                    "UPDATE stores SET status = ?, \
                     suspension_reason = NULL, suspended_via_user = 0 \
                     WHERE id = ?",
                )
                .bind(restored)
                .bind(store_id)
                .execute(&mut *tx)
                .await?;
                if restored == "active" {
                    restore_store_products(&mut tx, store_id).await?;
                }
            }
        }
        _ => unreachable!(),
    }
    record_strike(&mut tx, Some(&id), None, &action, &why, &auth.user_id).await?;
    let after = match action.as_str() {
        "suspend" => "suspended",
        "reactivate" => "active",
        _ => before,
    };
    audit(
        &mut tx,
        &auth.user_id,
        &format!("user.{action}"),
        "user",
        &id,
        Some(before),
        Some(after),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let mut user = fetch_user(&state.pool, &id).await?;
    user["action"] = json!(action);
    user["reason"] = json!(why);
    Ok(Json(ApiResponse::new(user)))
}

async fn fetch_store_value(pool: &SqlitePool, id: &str) -> Result<Value> {
    let cols = store_cols(crate::settings::commission_bp(pool).await);
    let row = sqlx::query(&format!("SELECT {cols} FROM stores st WHERE st.id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("store not found".into()))?;
    store_json(&row)
}

async fn patch_store_suspension(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<SuspensionBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let (action, why) = suspension_action(&body)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT status, owner_user_id FROM stores WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("store not found".into()))?;
    let current: String = row.try_get("status")?;
    let owner: Option<String> = row.try_get("owner_user_id")?;
    if owner.as_deref() == Some(auth.user_id.as_str()) && action == "suspend" {
        return Err(ApiError::Forbidden(
            "you cannot suspend your own store".into(),
        ));
    }
    let mut reactivated_to: Option<&str> = None;
    match action.as_str() {
        "warning" => {}
        "suspend" => {
            if current == "suspended" {
                return Err(ApiError::Conflict("store is already suspended".into()));
            }
            sqlx::query(
                "UPDATE stores SET status = 'suspended', \
                 suspension_reason = ?, suspended_via_user = 0 \
                 WHERE id = ?",
            )
            .bind(&why)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            hide_store_products(&mut tx, &id).await?;
        }
        "reactivate" => {
            if current != "suspended" {
                return Err(ApiError::Conflict("store is not suspended".into()));
            }
            let restored = reactivate_store_status(&mut tx, &id).await?;
            sqlx::query(
                "UPDATE stores SET status = ?, \
                 suspension_reason = NULL, suspended_via_user = 0 \
                 WHERE id = ?",
            )
            .bind(restored)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            if restored == "active" {
                restore_store_products(&mut tx, &id).await?;
            }
            reactivated_to = Some(restored);
        }
        _ => unreachable!(),
    }
    record_strike(
        &mut tx,
        owner.as_deref(),
        Some(&id),
        &action,
        &why,
        &auth.user_id,
    )
    .await?;
    let after = match action.as_str() {
        "suspend" => "suspended",
        "reactivate" => reactivated_to.unwrap_or("active"),
        _ => current.as_str(),
    };
    audit(
        &mut tx,
        &auth.user_id,
        &format!("store.{action}"),
        "store",
        &id,
        Some(&current),
        Some(after),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    let mut store = fetch_store_value(&state.pool, &id).await?;
    store["action"] = json!(action);
    store["reason"] = json!(why);
    Ok(Json(ApiResponse::new(store)))
}

async fn strikes_json(pool: &SqlitePool, column: &str, id: &str) -> Result<Value> {
    // `column` is a fixed internal literal (user_id / store_id).
    let rows = sqlx::query(&format!(
        "SELECT id, user_id, store_id, action, reason, actor_user_id, created_at \
         FROM account_strikes WHERE {column} = ? \
         ORDER BY created_at DESC, rowid DESC LIMIT 200"
    ))
    .bind(id)
    .fetch_all(pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(json!({
            "id": s(r, "id")?, "user_id": os(r, "user_id")?,
            "store_id": os(r, "store_id")?, "action": s(r, "action")?,
            "reason": s(r, "reason")?,
            "actor_user_id": s(r, "actor_user_id")?,
            "created_at": s(r, "created_at")?,
        }));
    }
    Ok(json!({ "items": items }))
}

async fn list_user_strikes(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    if exists == 0 {
        return Err(ApiError::NotFound("user not found".into()));
    }
    Ok(Json(ApiResponse::new(
        strikes_json(&state.pool, "user_id", &id).await?,
    )))
}

async fn list_store_strikes(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    if exists == 0 {
        return Err(ApiError::NotFound("store not found".into()));
    }
    Ok(Json(ApiResponse::new(
        strikes_json(&state.pool, "store_id", &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// 16. Brands registry CRUD
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct BrandBody {
    name: String,
    #[serde(default)]
    reason: Option<String>,
    /// Brand-guard registry fields (migration 057): an admin may
    /// mark a brand verified and/or assign its owner store, on
    /// create or on an already-registered brand (then this endpoint
    /// updates those fields instead of conflicting).
    #[serde(default)]
    verified: Option<bool>,
    #[serde(default)]
    owner_store_id: Option<String>,
}

fn brand_name(raw: &str) -> Result<String> {
    let name = raw.trim().to_string();
    if name.is_empty() || name.chars().count() > 120 {
        return Err(ApiError::BadRequest(
            "brand name must be 1-120 chars".into(),
        ));
    }
    Ok(name)
}

async fn create_brand(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<BrandBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    admin(&auth)?;
    let name = brand_name(&body.name)?;
    let why = clean(&body.reason);
    let owner_store_id = body
        .owner_store_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(store_id) = &owner_store_id {
        let store_exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = ?")
            .bind(store_id)
            .fetch_one(&mut *tx)
            .await?;
        if store_exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "owner_store_id '{store_id}' is not a store"
            )));
        }
    }
    let existing_id: Option<String> = sqlx::query_scalar("SELECT id FROM brands WHERE name = ?")
        .bind(&name)
        .fetch_optional(&mut *tx)
        .await?;
    let (id, created) = match existing_id {
        Some(id) => {
            // Already registered: only a verified/owner update is
            // allowed here; a plain duplicate create still conflicts.
            if body.verified.is_none() && owner_store_id.is_none() {
                return Err(ApiError::Conflict(format!(
                    "brand '{name}' is already registered"
                )));
            }
            sqlx::query(
                "UPDATE brands SET verified = COALESCE(?, verified), \
                 owner_store_id = COALESCE(?, owner_store_id) WHERE id = ?",
            )
            .bind(body.verified.map(|v| v as i64))
            .bind(&owner_store_id)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            (id, false)
        }
        None => {
            let id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO brands (id, name, verified, owner_store_id) VALUES (?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(&name)
            .bind(body.verified.unwrap_or(false) as i64)
            .bind(&owner_store_id)
            .execute(&mut *tx)
            .await?;
            (id, true)
        }
    };
    audit(
        &mut tx,
        &auth.user_id,
        if created {
            "brand.create"
        } else {
            "brand.update"
        },
        "brand",
        &id,
        None,
        Some(&name),
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await?;
    tx.commit().await?;
    let brand_row = sqlx::query("SELECT verified, owner_store_id FROM brands WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    let product_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE brand = ? AND deleted = 0")
            .bind(&name)
            .fetch_one(&state.pool)
            .await?;
    Ok((
        if created {
            StatusCode::CREATED
        } else {
            StatusCode::OK
        },
        Json(ApiResponse::new(json!({
            "id": id, "name": name, "registered": true,
            "product_count": product_count,
            "verified": i(&brand_row, "verified").unwrap_or(0) != 0,
            "owner_store_id": os(&brand_row, "owner_store_id").unwrap_or(None),
        }))),
    ))
}

#[derive(Debug, Deserialize)]
struct BrandRenameBody {
    old_name: String,
    new_name: String,
    #[serde(default)]
    reason: Option<String>,
}

async fn rename_brand(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<BrandRenameBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let old_name = brand_name(&body.old_name)?;
    let new_name = brand_name(&body.new_name)?;
    if old_name == new_name {
        return Err(ApiError::BadRequest(
            "old_name and new_name are the same".into(),
        ));
    }
    let why = clean(&body.reason);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let updated = sqlx::query("UPDATE products SET brand = ? WHERE brand = ?")
        .bind(&new_name)
        .bind(&old_name)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    // Registry: rename in place, or drop the old row when the new
    // name is already registered (a merge).
    let new_registered: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM brands WHERE name = ?")
        .bind(&new_name)
        .fetch_one(&mut *tx)
        .await?;
    if new_registered > 0 {
        sqlx::query("DELETE FROM brands WHERE name = ?")
            .bind(&old_name)
            .execute(&mut *tx)
            .await?;
    } else {
        sqlx::query("UPDATE brands SET name = ? WHERE name = ?")
            .bind(&new_name)
            .bind(&old_name)
            .execute(&mut *tx)
            .await?;
    }
    audit(
        &mut tx,
        &auth.user_id,
        "brand.rename",
        "brand",
        &old_name,
        Some(&old_name),
        Some(&new_name),
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "old_name": old_name, "new_name": new_name,
        "products_updated": updated,
    }))))
}

#[derive(Debug, Deserialize)]
struct BrandDeleteQuery {
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn delete_brand(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Query(q): Query<BrandDeleteQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let name = brand_name(q.name.as_deref().unwrap_or(""))?;
    let why = clean(&q.reason);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let in_use: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE brand = ? AND deleted = 0")
            .bind(&name)
            .fetch_one(&mut *tx)
            .await?;
    if in_use > 0 {
        return Err(ApiError::Conflict(format!(
            "brand '{name}' is still used by {in_use} products; rename or move them first"
        )));
    }
    let deleted = sqlx::query("DELETE FROM brands WHERE name = ?")
        .bind(&name)
        .execute(&mut *tx)
        .await?
        .rows_affected();
    if deleted == 0 {
        return Err(ApiError::NotFound(format!(
            "brand '{name}' is not in the registry"
        )));
    }
    audit(
        &mut tx,
        &auth.user_id,
        "brand.delete",
        "brand",
        &name,
        Some(&name),
        None,
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "name": name, "deleted": true,
    }))))
}

// ---------------------------------------------------------------------------
// 17. Dispute admin reply
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct DisputeMessageBody {
    body: String,
}

async fn post_dispute_message(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<DisputeMessageBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    admin(&auth)?;
    let text = body.body.trim().to_string();
    if text.is_empty() || text.chars().count() > 2000 {
        return Err(ApiError::BadRequest("body must be 1-2000 chars".into()));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT user_id, store_id, order_id, status FROM disputes WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("dispute not found".into()))?;
    let buyer_id: String = row.try_get("user_id")?;
    let store_id: Option<String> = row.try_get("store_id")?;
    let order_id: String = row.try_get("order_id")?;
    let status: String = row.try_get("status")?;
    let message_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO dispute_messages (id, dispute_id, author_role, body) \
         VALUES (?, ?, 'admin', ?)",
    )
    .bind(&message_id)
    .bind(&id)
    .bind(&text)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "dispute.admin_reply",
        "dispute",
        &id,
        Some(&status),
        Some(&status),
        ip_of(&ip).as_deref(),
        None,
    )
    .await?;
    tx.commit().await?;
    // Notify buyer + seller (best-effort, after commit).
    let mut recipients = vec![buyer_id.clone()];
    if let Some(sid) = &store_id {
        if let Ok(Some(owner)) = super::notifications::store_owner_id(&state.pool, sid).await {
            if owner != buyer_id {
                recipients.push(owner);
            }
        }
    }
    for recipient in &recipients {
        let _ = super::notifications::notify(
            &state.pool,
            recipient,
            "dispute",
            "Nook support replied to your dispute",
            &text,
            Some(&order_id),
            Some("/commerce.html?view=orders&tab=disputes"),
            Some("dispute_support_replied"),
            &json!({}),
        )
        .await;
    }
    let row =
        sqlx::query("SELECT id, author_role, body, created_at FROM dispute_messages WHERE id = ?")
            .bind(&message_id)
            .fetch_one(&state.pool)
            .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(json!({
            "id": s(&row, "id")?, "dispute_id": id,
            "author_role": s(&row, "author_role")?,
            "body": s(&row, "body")?, "created_at": s(&row, "created_at")?,
        }))),
    ))
}

// ---------------------------------------------------------------------------
// 18. Seller payout ledger (record-keeping only — no money moves)
// ---------------------------------------------------------------------------

fn payout_ledger_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "store_id": s(r, "store_id")?,
        "store_name": os(r, "store_name").unwrap_or(None),
        "amount": i(r, "amount")?, "gross": i(r, "gross")?,
        "commission": i(r, "commission")?, "refunds": i(r, "refunds")?,
        "note": os(r, "note")?, "recorded_by": s(r, "recorded_by")?,
        "created_at": s(r, "created_at")?,
        "money_moved": false,
    }))
}

const PAYOUT_LEDGER_COLS: &str = "l.id, l.store_id, l.amount, l.gross, \
    l.commission, l.refunds, l.note, l.recorded_by, l.created_at, \
    (SELECT st.name FROM stores st WHERE st.id = l.store_id) AS store_name";

async fn list_payout_ledger(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let store_id = clean(&q.store_id);
    let (limit, offset) = page_params(&q.pagination());
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM seller_payout_ledger \
         WHERE (? IS NULL OR store_id = ?)",
    )
    .bind(&store_id)
    .bind(&store_id)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query(&format!(
        "SELECT {PAYOUT_LEDGER_COLS} FROM seller_payout_ledger l \
         WHERE (? IS NULL OR l.store_id = ?) \
         ORDER BY l.created_at DESC, l.rowid DESC LIMIT ? OFFSET ?"
    ))
    .bind(&store_id)
    .bind(&store_id)
    .bind(limit)
    .bind(offset)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(payout_ledger_json(r)?);
    }
    Ok(Json(ApiResponse::new(json!({
        "items": items, "total": total,
        "page": q.pagination().normalized().0,
        "per_page": q.pagination().normalized().1,
        "money_moved": false,
        "note": "recorded only: entries note a settlement made outside Nook; \
                 Nook itself never moves money",
    }))))
}

#[derive(Debug, Deserialize)]
struct PayoutLedgerBody {
    store_id: String,
    amount: i64,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn create_payout_ledger(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<PayoutLedgerBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    admin(&auth)?;
    if body.amount <= 0 {
        return Err(ApiError::BadRequest("amount must be > 0".into()));
    }
    let store_id = body.store_id.trim().to_string();
    let bp = crate::settings::commission_bp(&state.pool).await;
    let fee = fee_sql(bp);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = ?")
        .bind(&store_id)
        .fetch_one(&mut *tx)
        .await?;
    if exists == 0 {
        return Err(ApiError::NotFound("store not found".into()));
    }
    // Double-pay guard: a ledger settlement may not exceed what is
    // still available after completed + pending withdrawals and
    // earlier ledger settlements.
    let (net, withdrawn, pending, ledger_paid, dispute_hold) =
        seller_settlement_tx(&mut tx, &store_id, bp).await?;
    let available = (net - withdrawn - pending - ledger_paid - dispute_hold).max(0);
    if body.amount > available {
        return Err(ApiError::Conflict(format!(
            "settlement of ৳{} exceeds the store's available balance              of ৳{available} after withdrawals and recorded ledger settlements",
            body.amount
        )));
    }
    // Snapshot the derived settlement figures at record time, on
    // the canonical credit basis (goods, rule fee, refunds).
    let snap = sqlx::query(&format!(
        "SELECT COALESCE(SUM({GOODS_SQL}), 0) AS gross, \
                COALESCE(SUM({fee}), 0) AS commission, \
                COALESCE(SUM(o.refund_total), 0) AS refunds \
         FROM orders o JOIN stores s ON s.id = o.store_id \
         WHERE o.store_id = ? AND {CREDIT_SQL}"
    ))
    .bind(&store_id)
    .fetch_one(&mut *tx)
    .await?;
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO seller_payout_ledger \
         (id, store_id, amount, gross, commission, refunds, note, recorded_by) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&store_id)
    .bind(body.amount)
    .bind(i(&snap, "gross")?)
    .bind(i(&snap, "commission")?)
    .bind(i(&snap, "refunds")?)
    .bind(clean(&body.note))
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    let why = clean(&body.reason).or_else(|| clean(&body.note));
    audit(
        &mut tx,
        &auth.user_id,
        "finance.payout_ledger_record",
        "store",
        &store_id,
        None,
        Some(&body.amount.to_string()),
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!(
        "SELECT {PAYOUT_LEDGER_COLS} FROM seller_payout_ledger l WHERE l.id = ?"
    ))
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    let mut out = payout_ledger_json(&row)?;
    out["note_recorded_only"] = json!(
        "recorded only: this notes a settlement made outside Nook; no money was moved by Nook"
    );
    Ok((StatusCode::CREATED, Json(ApiResponse::new(out))))
}

// ---------------------------------------------------------------------------
// 19. Coupons create/delete + review hide
// ---------------------------------------------------------------------------

async fn create_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<CouponBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    admin(&auth)?;
    validate_coupon_fields(&body)?;
    let code = body
        .code
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .ok_or_else(|| ApiError::BadRequest("code is required".into()))?
        .to_string();
    // P1 AFF- reservation: admin may not mint affiliate codes.
    if is_aff_code(&code) {
        return Err(ApiError::BadRequest(
            "coupon codes starting with AFF- are reserved for affiliate coupons".into(),
        ));
    }
    let kind = body
        .kind
        .clone()
        .ok_or_else(|| ApiError::BadRequest("kind is required (percent or flat)".into()))?;
    let scope = body.scope.clone().unwrap_or_else(|| "sitewide".to_string());
    if kind == "percent" && body.percent.unwrap_or(0) <= 0 {
        return Err(ApiError::BadRequest(
            "percent coupons need percent > 0".into(),
        ));
    }
    if kind == "flat" && body.off.unwrap_or(0) <= 0 {
        return Err(ApiError::BadRequest("flat coupons need off > 0".into()));
    }
    let product_id = clean(&body.product_id);
    let store_id = clean(&body.store_id);
    if scope == "product" && product_id.is_none() {
        return Err(ApiError::BadRequest(
            "product-scope coupons need product_id".into(),
        ));
    }
    if scope == "store" && store_id.is_none() {
        return Err(ApiError::BadRequest(
            "store-scope coupons need store_id".into(),
        ));
    }
    let why = clean(&body.reason).unwrap_or_default();
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    // Checkout resolves codes case-insensitively (UPPER(code)), so
    // the duplicate check must too, or 'nook10' + 'NOOK10' both
    // exist and checkout picks one arbitrarily.
    let dup: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM product_coupons WHERE UPPER(code) = UPPER(?)")
            .bind(&code)
            .fetch_one(&mut *tx)
            .await?;
    if dup > 0 {
        return Err(ApiError::Conflict(format!(
            "coupon code '{code}' already exists"
        )));
    }
    if let Some(pid) = &product_id {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE id = ?")
            .bind(pid)
            .fetch_one(&mut *tx)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "product '{pid}' does not exist"
            )));
        }
    }
    if let Some(sid) = &store_id {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = ?")
            .bind(sid)
            .fetch_one(&mut *tx)
            .await?;
        if exists == 0 {
            return Err(ApiError::BadRequest(format!(
                "store '{sid}' does not exist"
            )));
        }
    }
    // Coupons OFF kill switch (batch C): while OFF an admin
    // cannot mint an ACTIVE coupon of any scope (the HACK100
    // store-coupon hole). Creating an inactive draft stays
    // allowed; activation and redemption stay blocked until
    // the owner turns coupons back on.
    if body.active.unwrap_or(false) && !super::orders::coupons_enabled(&state.pool).await {
        return Err(ApiError::Forbidden(
            "coupons are currently disabled on Nook; a coupon cannot be created active while coupons are off".into(),
        ));
    }
    // Coupons are decided OFF as a programme: a new coupon is
    // created inactive unless the admin explicitly sends
    // active: true. Nothing here seeds coupon data.
    let active = if body.active.unwrap_or(false) {
        1i64
    } else {
        0
    };
    sqlx::query(
        "INSERT INTO product_coupons \
         (id, product_id, store_id, code, kind, percent, off, min_spend, \
          scope, max_discount, expires_at, active, is_select) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&product_id)
    .bind(&store_id)
    .bind(&code)
    .bind(&kind)
    .bind(body.percent.unwrap_or(0))
    .bind(body.off.unwrap_or(0))
    .bind(body.min_spend.unwrap_or(0))
    .bind(&scope)
    .bind(body.max_discount)
    .bind(clean(&body.expires_at))
    .bind(active)
    .bind(if body.is_select.unwrap_or(false) {
        1i64
    } else {
        0
    })
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "coupon.create",
        "product_coupon",
        &id,
        None,
        Some(&code),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(fetch_coupon(&state.pool, &id).await?)),
    ))
}

async fn delete_coupon(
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
    let code: Option<String> = sqlx::query_scalar("SELECT code FROM product_coupons WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?;
    let code = code.ok_or_else(|| ApiError::NotFound("coupon not found".into()))?;
    let redemptions: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = ?")
            .bind(&id)
            .fetch_one(&mut *tx)
            .await?;
    if redemptions > 0 {
        return Err(ApiError::Conflict(format!(
            "coupon has {redemptions} redemptions and cannot be deleted; deactivate it instead"
        )));
    }
    sqlx::query("DELETE FROM product_coupons WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "coupon.delete",
        "product_coupon",
        &id,
        Some(&code),
        None,
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "code": code, "deleted": true,
    }))))
}

#[derive(Debug, Deserialize)]
struct ReviewPatchBody {
    hidden: bool,
    #[serde(default)]
    reason: Option<String>,
}

async fn patch_review(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<ReviewPatchBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let why = reason(&body.reason)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT product_id, hidden FROM reviews WHERE id = ?")
        .bind(&id)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("review not found".into()))?;
    let product_id: String = row.try_get("product_id")?;
    let current_hidden: i64 = row.try_get("hidden")?;
    sqlx::query("UPDATE reviews SET hidden = ? WHERE id = ?")
        .bind(if body.hidden { 1i64 } else { 0 })
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    // Rating/count exclude hidden reviews everywhere public.
    sqlx::query(
        "UPDATE products SET \
         rating = COALESCE((SELECT AVG(rating) FROM reviews \
                             WHERE product_id = ? AND hidden = 0), 0), \
         reviews_count = (SELECT COUNT(*) FROM reviews \
                           WHERE product_id = ? AND hidden = 0) \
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
        if body.hidden {
            "review.hide"
        } else {
            "review.unhide"
        },
        "review",
        &id,
        Some(if current_hidden != 0 {
            "hidden"
        } else {
            "visible"
        }),
        Some(if body.hidden { "hidden" } else { "visible" }),
        ip_of(&ip).as_deref(),
        Some(&why),
    )
    .await?;
    tx.commit().await?;
    recompute_store_rating_for_product(&state.pool, &product_id).await;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "product_id": product_id, "hidden": body.hidden,
        "reason": why,
    }))))
}

// ---------------------------------------------------------------------------
// 20. Notification broadcast
// ---------------------------------------------------------------------------
//
// 2026-12-18 scan (Admin broadcast 100k inserts one tx): the old
// handler loaded up to 100k recipient ids and inserted every
// notification in ONE transaction — blocking SQLite's single
// writer for the whole send, with no rate limit and no
// idempotency (a double-submit duplicated every notification).
// Now (migration 056 `admin_broadcasts` ledger):
// * Recipients are cursor-paginated (id > cursor, 500/chunk)
//   and each chunk commits in its own short transaction, with
//   a yield between chunks so other writers interleave.
// * Notification ids are deterministic "<broadcast_id>:<user_id>"
//   + INSERT OR IGNORE, so resuming a crashed send never
//   duplicates a recipient.
// * Idempotency: an `Idempotency-Key` header (or body field)
//   replays/resumes the same broadcast; the same key with
//   different content is a 409. Without a key, an identical
//   actor+audience+title+body inside 10 minutes replays the
//   original instead of re-sending (double-submit guard).
// * Rate limit: 5 new broadcasts/hour/admin (replays are free).
// * Audit: completion writes an audit row carrying the title,
//   recipient count and content hash; full title/body live in
//   the ledger row (audit-gap fix: broadcast content).

#[derive(Debug, Deserialize)]
struct BroadcastBody {
    audience: String,
    #[serde(default)]
    user_id: Option<String>,
    title: String,
    body: String,
    #[serde(default)]
    reason: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
}

const BROADCAST_CHUNK: i64 = 500;
const BROADCAST_MAX_RECIPIENTS: i64 = 100_000;

/// One cursor page of recipient user ids for `audience`
/// (suspended accounts skipped — they cannot sign in to read
/// it). Ordered by id so the cursor is stable across chunks.
async fn broadcast_recipient_page(
    pool: &SqlitePool,
    audience: &str,
    user_id: &Option<String>,
    cursor: &str,
) -> Result<Vec<String>> {
    let rows: Vec<String> = match audience {
        "all" => {
            sqlx::query_scalar(
                "SELECT id FROM users WHERE suspended_at IS NULL \
                 AND id > ? ORDER BY id LIMIT ?",
            )
            .bind(cursor)
            .bind(BROADCAST_CHUNK)
            .fetch_all(pool)
            .await?
        }
        "buyers" => {
            sqlx::query_scalar(
                "SELECT id FROM users WHERE role = 'buyer' \
                 AND suspended_at IS NULL AND id > ? \
                 ORDER BY id LIMIT ?",
            )
            .bind(cursor)
            .bind(BROADCAST_CHUNK)
            .fetch_all(pool)
            .await?
        }
        "sellers" => {
            sqlx::query_scalar(
                "SELECT DISTINCT owner_user_id FROM stores \
                 WHERE owner_user_id IS NOT NULL AND owner_user_id > ? \
                   AND owner_user_id IN \
                       (SELECT id FROM users WHERE suspended_at IS NULL) \
                 ORDER BY owner_user_id LIMIT ?",
            )
            .bind(cursor)
            .bind(BROADCAST_CHUNK)
            .fetch_all(pool)
            .await?
        }
        "affiliates" => {
            sqlx::query_scalar(
                "SELECT DISTINCT user_id FROM affiliates \
                 WHERE user_id IS NOT NULL AND user_id > ? \
                   AND user_id IN \
                       (SELECT id FROM users WHERE suspended_at IS NULL) \
                 ORDER BY user_id LIMIT ?",
            )
            .bind(cursor)
            .bind(BROADCAST_CHUNK)
            .fetch_all(pool)
            .await?
        }
        // Single-user audience: one page, then the cursor passes it.
        "user" => match user_id {
            Some(id) if cursor.is_empty() => vec![id.clone()],
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    Ok(rows)
}

async fn broadcast_notification(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    headers: HeaderMap,
    Json(body): Json<BroadcastBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let audience = body.audience.trim().to_ascii_lowercase();
    if !matches!(
        audience.as_str(),
        "all" | "buyers" | "sellers" | "affiliates" | "user"
    ) {
        return Err(ApiError::BadRequest(
            "audience must be all, buyers, sellers, affiliates or user".into(),
        ));
    }
    let title = body.title.trim().to_string();
    let text = body.body.trim().to_string();
    if title.is_empty() || title.chars().count() > 200 {
        return Err(ApiError::BadRequest("title must be 1-200 chars".into()));
    }
    if text.is_empty() || text.chars().count() > 2000 {
        return Err(ApiError::BadRequest("body must be 1-2000 chars".into()));
    }
    let target_user = if audience == "user" {
        let user_id = clean(&body.user_id).ok_or_else(|| {
            ApiError::BadRequest("user_id is required for audience 'user'".into())
        })?;
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ?")
            .bind(&user_id)
            .fetch_one(&state.pool)
            .await?;
        if exists == 0 {
            return Err(ApiError::NotFound("user not found".into()));
        }
        Some(user_id)
    } else {
        None
    };
    // Idempotency-Key header wins; body field is the fallback
    // for clients that cannot set headers. Same shape rules as
    // checkout keys (orders::idempotency_key): 1-128 safe chars,
    // malformed is a 400, never silently ignored.
    let idem_key = match headers.get("Idempotency-Key") {
        Some(v) => Some(
            v.to_str()
                .ok()
                .map(str::trim)
                .filter(|k| {
                    !k.is_empty()
                        && k.len() <= 128
                        && k.bytes().all(|b| {
                            b.is_ascii_alphanumeric()
                                || matches!(b, b'.' | b'_' | b'~' | b':' | b'-')
                        })
                })
                .map(str::to_string)
                .ok_or_else(|| {
                    ApiError::BadRequest(
                        "Idempotency-Key must be 1-128 characters of letters, digits, '.', '_', '~', ':' or '-'"
                            .into(),
                    )
                })?,
        ),
        None => clean(&body.idempotency_key),
    };
    if let Some(k) = &idem_key {
        if k.len() > 128 {
            return Err(ApiError::BadRequest(
                "idempotency_key must be at most 128 characters".into(),
            ));
        }
    }
    let content_hash = {
        use sha2::{Digest, Sha256};
        let mut h = Sha256::new();
        h.update(audience.as_bytes());
        h.update(b"\0");
        h.update(target_user.as_deref().unwrap_or("").as_bytes());
        h.update(b"\0");
        h.update(title.as_bytes());
        h.update(b"\0");
        h.update(text.as_bytes());
        h.finalize()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    };
    // Existing ledger row? Explicit key first, then the keyless
    // content-dedupe window. `sent` replays; `sending`/`failed`
    // with an explicit key (or a stale keyless row) resumes.
    let existing: Option<(String, String, String, i64)> = if let Some(k) = &idem_key {
        sqlx::query_as(
            "SELECT id, content_hash, status, sent_count \
             FROM admin_broadcasts \
             WHERE actor_user_id = ? AND idempotency_key = ?",
        )
        .bind(&auth.user_id)
        .bind(k)
        .fetch_optional(&state.pool)
        .await?
    } else {
        sqlx::query_as(
            "SELECT id, content_hash, status, sent_count \
             FROM admin_broadcasts \
             WHERE actor_user_id = ? AND content_hash = ? \
               AND created_at >= datetime('now', '-10 minutes') \
             ORDER BY created_at DESC LIMIT 1",
        )
        .bind(&auth.user_id)
        .bind(&content_hash)
        .fetch_optional(&state.pool)
        .await?
    };
    let (broadcast_id, resumed) = match existing {
        Some((id, hash, status, sent_count)) => {
            if hash != content_hash {
                return Err(ApiError::Conflict(
                    "Idempotency-Key was already used for a different broadcast".into(),
                ));
            }
            if status == "sent" {
                return Ok(Json(ApiResponse::new(json!({
                    "audience": audience,
                    "sent_count": sent_count,
                    "broadcast_id": id,
                    "duplicate": true,
                }))));
            }
            if idem_key.is_none() && status == "sending" {
                // Keyless double-submit while the first send is
                // still running: report it, do not double-send.
                return Ok(Json(ApiResponse::new(json!({
                    "audience": audience,
                    "sent_count": sent_count,
                    "broadcast_id": id,
                    "duplicate": true,
                    "in_progress": true,
                }))));
            }
            (id, true)
        }
        None => {
            // Only NEW broadcasts burn the hourly budget.
            check_rate_window(
                "admin-broadcast",
                &auth.user_id,
                5,
                std::time::Duration::from_secs(3600),
            )?;
            let id = Uuid::new_v4().to_string();
            let inserted = sqlx::query(
                "INSERT OR IGNORE INTO admin_broadcasts \
                 (id, actor_user_id, idempotency_key, content_hash, \
                  audience, title, body) \
                 VALUES (?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&id)
            .bind(&auth.user_id)
            .bind(&idem_key)
            .bind(&content_hash)
            .bind(&audience)
            .bind(&title)
            .bind(&text)
            .execute(&state.pool)
            .await?;
            if inserted.rows_affected() == 0 {
                // Lost a concurrent insert race on the unique
                // (actor, key) index: the winner owns the send.
                return Err(ApiError::Conflict(
                    "an identical broadcast is already in progress".into(),
                ));
            }
            (id, false)
        }
    };
    // Chunked send: short transaction per chunk, yield between
    // chunks. Deterministic notification ids make resume safe.
    let mut cursor = String::new();
    let mut scanned: i64 = 0;
    loop {
        let page = broadcast_recipient_page(&state.pool, &audience, &target_user, &cursor).await?;
        if page.is_empty() {
            break;
        }
        cursor = page.last().cloned().unwrap_or_default();
        scanned += page.len() as i64;
        let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
        for recipient in &page {
            sqlx::query(
                "INSERT OR IGNORE INTO notifications \
                 (id, user_id, kind, title, body, template_key, params) \
                 VALUES (?, ?, 'announcement', ?, ?, NULL, '{}')",
            )
            .bind(format!("{broadcast_id}:{recipient}"))
            .bind(recipient)
            .bind(&title)
            .bind(&text)
            .execute(&mut *tx)
            .await?;
        }
        tx.commit().await?;
        if scanned >= BROADCAST_MAX_RECIPIENTS {
            break;
        }
        tokio::task::yield_now().await;
    }
    // Finalise + audit in one transaction. sent_count is the
    // real stored row count for this broadcast (resume-safe).
    let why = clean(&body.reason);
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let sent_count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM notifications WHERE id LIKE ? || ':%'")
            .bind(&broadcast_id)
            .fetch_one(&mut *tx)
            .await?;
    sqlx::query(
        "UPDATE admin_broadcasts \
         SET status = 'sent', sent_count = ?, \
             updated_at = datetime('now') WHERE id = ?",
    )
    .bind(sent_count)
    .bind(&broadcast_id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "notification.broadcast",
        "notification",
        &broadcast_id,
        None,
        Some(&format!(
            "{sent_count} recipients; audience={audience}; \
             title={title}; sha256={content_hash}"
        )),
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "audience": audience,
        "sent_count": sent_count,
        "broadcast_id": broadcast_id,
        "duplicate": false,
        "resumed": resumed,
        "truncated": scanned >= BROADCAST_MAX_RECIPIENTS,
    }))))
}

// ---------------------------------------------------------------------------
// 21. Database backup (SQLite VACUUM INTO; admin-only download)
// ---------------------------------------------------------------------------

/// The live DB file path, from SQLite itself (`PRAGMA
/// database_list`) — never from request input. Backups live in a
/// `backups/` directory next to the DB file.
async fn db_file_path(pool: &SqlitePool) -> Result<std::path::PathBuf> {
    let rows = sqlx::query("PRAGMA database_list").fetch_all(pool).await?;
    for r in &rows {
        let name: String = r.try_get("name").unwrap_or_default();
        if name == "main" {
            let file: String = r.try_get("file").unwrap_or_default();
            if !file.is_empty() {
                return Ok(std::path::PathBuf::from(file));
            }
        }
    }
    Err(ApiError::Internal(
        "could not determine the database file path".into(),
    ))
}

fn backups_dir(db_path: &std::path::Path) -> std::path::PathBuf {
    db_path
        .parent()
        .map(|p| p.join("backups"))
        .unwrap_or_else(|| std::path::PathBuf::from("backups"))
}

fn backup_entries(dir: &std::path::Path) -> Vec<Value> {
    let mut entries: Vec<(String, u64, String)> = Vec::new();
    if let Ok(read) = std::fs::read_dir(dir) {
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.starts_with("nook-backup-") || !name.ends_with(".db") {
                continue;
            }
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    let created = meta
                        .modified()
                        .ok()
                        .map(|t| {
                            let dt: chrono::DateTime<chrono::Utc> = t.into();
                            dt.format("%Y-%m-%d %H:%M:%S").to_string()
                        })
                        .unwrap_or_default();
                    entries.push((name, meta.len(), created));
                }
            }
        }
    }
    entries.sort_by(|a, b| b.0.cmp(&a.0));
    entries.truncate(50);
    entries
        .into_iter()
        .map(|(name, size, created)| {
            json!({
                "name": name, "size_bytes": size, "created_at": created,
            })
        })
        .collect()
}

async fn backup_status(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let db_path = db_file_path(&state.pool).await?;
    let dir = backups_dir(&db_path);
    let db_size = std::fs::metadata(&db_path).map(|m| m.len()).unwrap_or(0);
    // WAL sidecar counts toward the real on-disk footprint.
    let wal_size = std::fs::metadata(db_path.with_extension("db-wal"))
        .map(|m| m.len())
        .unwrap_or(0);
    Ok(Json(ApiResponse::new(json!({
        "db_size_bytes": db_size,
        "wal_size_bytes": wal_size,
        "backups": backup_entries(&dir),
        "note": "backups are SQLite VACUUM INTO snapshots stored next to the database file",
    }))))
}

async fn create_backup(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    body: Option<Json<DeleteBody>>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    admin(&auth)?;
    // Scan (Admin backup): no rate limit — VACUUM INTO is a
    // full-DB copy; cap creation per admin. (No step-up pattern
    // exists to reuse: admin OTP is a login-scope factor with
    // no per-action re-auth in AuthUser — see report HANDOFF.)
    check_rate_window(
        "admin-backup-create",
        &auth.user_id,
        5,
        std::time::Duration::from_secs(3600),
    )?;
    let why = body.as_ref().and_then(|Json(b)| clean(&b.reason));
    let db_path = db_file_path(&state.pool).await?;
    let dir = backups_dir(&db_path);
    std::fs::create_dir_all(&dir)
        .map_err(|e| ApiError::Internal(format!("could not create backups dir: {e}")))?;
    let stamp = chrono::Utc::now().format("%Y%m%d-%H%M%S");
    let name = format!(
        "nook-backup-{stamp}-{}.db",
        &Uuid::new_v4().simple().to_string()[..8]
    );
    let dest = dir.join(&name);
    // VACUUM INTO takes a string literal; the path is derived from
    // the DB location + a generated name (no request input), and
    // single quotes are escaped regardless.
    let dest_sql = dest.to_string_lossy().replace('\'', "''");
    sqlx::query(&format!("VACUUM INTO '{dest_sql}'"))
        .execute(&state.pool)
        .await?;
    // A backup is a full copy of every table incl. KYC-adjacent
    // data: owner-only permissions, never world-readable.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dest, std::fs::Permissions::from_mode(0o600));
    }
    let size = std::fs::metadata(&dest).map(|m| m.len()).unwrap_or(0);
    // Audit-or-delete: a backup file must never exist without
    // its audit row (the VACUUM cannot join the audit tx).
    if let Err(e) = audit_pool(
        &state.pool,
        &auth.user_id,
        "backup.create",
        "backup",
        &name,
        None,
        Some(&format!("{size} bytes")),
        ip_of(&ip).as_deref(),
        why.as_deref(),
    )
    .await
    {
        let _ = std::fs::remove_file(&dest);
        return Err(e);
    }
    // Retention (scan: none existed): keep the newest 10
    // backups, prune older ones. Names embed a UTC timestamp,
    // so lexicographic order is chronological; the just-created
    // backup is newest and can never be pruned here.
    if let Ok(read) = std::fs::read_dir(&dir) {
        let mut names: Vec<String> = read
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.starts_with("nook-backup-") && n.ends_with(".db"))
            .collect();
        names.sort();
        let excess = names.len().saturating_sub(10);
        for old in names.into_iter().take(excess) {
            if old != name {
                let _ = std::fs::remove_file(dir.join(&old));
            }
        }
    }
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(json!({
            "name": name, "size_bytes": size,
            "created_at": chrono::Utc::now().format("%Y-%m-%d %H:%M:%S").to_string(),
        }))),
    ))
}

async fn download_backup(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(name): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
) -> Result<Response> {
    admin(&auth)?;
    check_rate_window(
        "admin-backup-download",
        &auth.user_id,
        20,
        std::time::Duration::from_secs(3600),
    )?;
    // Generated names only: no separators, no traversal, fixed
    // prefix/suffix.
    let safe = name.starts_with("nook-backup-")
        && name.ends_with(".db")
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_'));
    if !safe {
        return Err(ApiError::BadRequest("invalid backup name".into()));
    }
    let db_path = db_file_path(&state.pool).await?;
    let path = backups_dir(&db_path).join(&name);
    let size = std::fs::metadata(&path)
        .map(|m| m.len())
        .map_err(|_| ApiError::NotFound("backup not found".into()))?;
    // Audit BEFORE serving, fail closed (scan: download was
    // unaudited — a full-DB exfiltration left no trail).
    audit_pool(
        &state.pool,
        &auth.user_id,
        "backup.download",
        "backup",
        &name,
        None,
        Some(&format!("{size} bytes")),
        ip_of(&ip).as_deref(),
        None,
    )
    .await?;
    // NOTE (streaming): the file is still read into memory.
    // axum::body::Body::from_stream needs a futures-core Stream
    // and a custom HttpBody impl needs http_body::Frame —
    // neither trait/type is nameable from this crate's direct
    // dependencies (no futures-core/tokio-util in Cargo.toml,
    // outside this fix's file ownership). HANDOFF: add
    // tokio-util (ReaderStream) or futures-core, then stream.
    let bytes = std::fs::read(&path).map_err(|_| ApiError::NotFound("backup not found".into()))?;
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "application/octet-stream".to_string()),
            (
                header::CONTENT_DISPOSITION,
                format!("attachment; filename=\"{name}\""),
            ),
            (header::CONTENT_LENGTH, size.to_string()),
        ],
        bytes,
    )
        .into_response())
}

// ---------------------------------------------------------------------------
// Tests (temp sqlite + real migrations, like contact.rs/affiliate.rs)
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Seller Management group (CEO 2026-12-14): overview, account health,
// ranking/report, profile tabs data, bulk warning, commission rules.
// Additive only; existing seller pages/APIs are untouched. All figures
// are derived from real tables; no money moves here.
// ---------------------------------------------------------------------------

fn pct_of(part: i64, whole: i64) -> f64 {
    if whole <= 0 {
        0.0
    } else {
        (part as f64 * 1000.0 / whole as f64).round() / 10.0
    }
}

async fn seller_overview(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let pool = &state.pool;
    let one = |sql: &'static str| async move { scalar_i64(pool, sql).await };
    let total = one("SELECT COUNT(*) FROM stores").await?;
    let active = one("SELECT COUNT(*) FROM stores WHERE status = 'active'").await?;
    let pending = one("SELECT COUNT(*) FROM stores WHERE status = 'pending'").await?;
    let suspended = one("SELECT COUNT(*) FROM stores WHERE status = 'suspended'").await?;
    let verified = one("SELECT COUNT(*) FROM stores st WHERE EXISTS \
         (SELECT 1 FROM seller_kyc k WHERE k.store_id = st.id AND k.status = 'approved')")
    .await?;
    let kyc_pending =
        one("SELECT COUNT(*) FROM seller_kyc WHERE status IN ('pending', 'under_review')").await?;
    let new_30d =
        one("SELECT COUNT(*) FROM stores WHERE created_at >= datetime('now', '-30 days')").await?;
    let orders = one("SELECT COUNT(*) FROM orders WHERE status <> 'cancelled'").await?;
    let revenue =
        one("SELECT COALESCE(SUM(total), 0) FROM orders WHERE status <> 'cancelled'").await?;
    let pending_payout_count =
        one("SELECT COUNT(*) FROM seller_withdrawals WHERE status = 'pending'").await?;
    let pending_payout_amount =
        one("SELECT COALESCE(SUM(amount), 0) FROM seller_withdrawals WHERE status = 'pending'")
            .await?;
    let top_rows = sqlx::query(
        "SELECT st.id, st.name, st.rating, st.tier, \
                COUNT(o.id) AS orders, COALESCE(SUM(o.total), 0) AS sales \
         FROM stores st LEFT JOIN orders o \
           ON o.store_id = st.id AND o.status <> 'cancelled' \
         GROUP BY st.id ORDER BY sales DESC LIMIT 5",
    )
    .fetch_all(pool)
    .await?;
    let mut top = Vec::new();
    for r in &top_rows {
        top.push(json!({"id": s(r, "id")?, "name": s(r, "name")?,
            "rating": of(r, "rating")?, "tier": os(r, "tier")?,
            "orders": i(r, "orders")?, "sales": i(r, "sales")?}));
    }
    // At-risk: suspended, KYC pending 7+ days, or cancel rate >= 20%
    // over at least 5 orders. Reasons are returned, never hidden.
    let risk_rows = sqlx::query(
        "SELECT st.id, st.name, st.status, \
                (SELECT k.status FROM seller_kyc k WHERE k.store_id = st.id) AS kyc_status, \
                (SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id) AS orders, \
                (SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id \
                   AND o.status = 'cancelled') AS cancelled \
         FROM stores st \
         WHERE st.status = 'suspended' \
            OR EXISTS (SELECT 1 FROM seller_kyc k WHERE k.store_id = st.id \
                         AND k.status IN ('pending', 'under_review') \
                         AND k.updated_at <= datetime('now', '-7 days')) \
            OR ((SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id) >= 5 \
                AND (SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id \
                       AND o.status = 'cancelled') * 5 \
                    >= (SELECT COUNT(*) FROM orders o WHERE o.store_id = st.id)) \
         ORDER BY st.created_at DESC, st.rowid DESC LIMIT 20",
    )
    .fetch_all(pool)
    .await?;
    let mut at_risk = Vec::new();
    for r in &risk_rows {
        let orders_n = i(r, "orders")?;
        let cancelled = i(r, "cancelled")?;
        let mut reasons = Vec::new();
        if s(r, "status")? == "suspended" {
            reasons.push("suspended");
        }
        if matches!(
            os(r, "kyc_status")?.as_deref(),
            Some("pending" | "under_review")
        ) {
            reasons.push("kyc_pending");
        }
        if orders_n >= 5 && pct_of(cancelled, orders_n) >= 20.0 {
            reasons.push("high_cancellation");
        }
        at_risk.push(json!({"id": s(r, "id")?, "name": s(r, "name")?,
            "status": s(r, "status")?, "kyc_status": os(r, "kyc_status")?,
            "orders": orders_n, "cancel_rate_percent": pct_of(cancelled, orders_n),
            "reasons": reasons}));
    }
    Ok(Json(ApiResponse::new(json!({
        "total_sellers": total, "active_sellers": active,
        "pending_sellers": pending, "suspended_sellers": suspended,
        "verified_sellers": verified,
        "unverified_sellers": (total - verified).max(0),
        "kyc_pending": kyc_pending, "new_sellers_30d": new_30d,
        "total_orders": orders, "total_revenue": revenue,
        "pending_payout_count": pending_payout_count,
        "pending_payout_amount": pending_payout_amount,
        "status_distribution": {"active": active, "pending": pending,
                                "suspended": suspended},
        "top_sellers": top, "at_risk_sellers": at_risk,
        "money_moved": false,
    }))))
}

/// Shared per-store health/ranking row query. `from`/`to` bound the
/// order window (placed_at); store identity columns are all-time.
fn seller_stats_sql(bp: i64) -> String {
    format!(
        "SELECT st.id, st.name, st.slug, st.status, st.tier, st.rating, \
                st.created_at, \
                (SELECT u.name FROM users u WHERE u.id = st.owner_user_id) AS owner_name, \
                (SELECT u.email FROM users u WHERE u.id = st.owner_user_id) AS owner_email, \
                (SELECT k.status FROM seller_kyc k WHERE k.store_id = st.id) AS kyc_status, \
                (SELECT COUNT(*) FROM products p WHERE p.store_id = st.id \
                   AND p.deleted = 0) AS product_count, \
                COUNT(o.id) AS orders, \
                COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN o.total ELSE 0 END), 0) AS sales, \
                COALESCE(SUM(CASE WHEN o.status <> 'cancelled' THEN {} ELSE 0 END), 0) AS commission, \
                COALESCE(SUM(CASE WHEN o.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cancelled, \
                COALESCE(SUM(CASE WHEN o.status IN ('delivered', 'completed') THEN 1 ELSE 0 END), 0) AS delivered, \
                COALESCE(SUM(CASE WHEN o.payment_method = 'cod' \
                                   AND o.status = 'cancelled' THEN 1 ELSE 0 END), 0) AS cod_failed, \
                (SELECT COUNT(*) FROM disputes d WHERE d.store_id = st.id \
                   AND (? IS NULL OR d.created_at >= ?) \
                   AND (? IS NULL OR d.created_at < date(?, '+1 day'))) AS disputes, \
                (SELECT COUNT(*) FROM disputes d WHERE d.store_id = st.id \
                   AND d.type = 'return' \
                   AND (? IS NULL OR d.created_at >= ?) \
                   AND (? IS NULL OR d.created_at < date(?, '+1 day'))) AS returns, \
                (SELECT COUNT(*) FROM order_status_history h \
                   JOIN orders o2 ON o2.id = h.order_id \
                  WHERE o2.store_id = st.id AND h.status = 'shipped' \
                    AND o2.ship_by IS NOT NULL AND h.at > o2.ship_by \
                    AND (? IS NULL OR o2.placed_at >= ?) \
                    AND (? IS NULL OR o2.placed_at < date(?, '+1 day'))) AS late_shipped, \
                (SELECT COUNT(*) FROM order_status_history h \
                   JOIN orders o2 ON o2.id = h.order_id \
                  WHERE o2.store_id = st.id AND h.status = 'shipped' \
                    AND (? IS NULL OR o2.placed_at >= ?) \
                    AND (? IS NULL OR o2.placed_at < date(?, '+1 day'))) AS shipped, \
                (SELECT AVG(rv.rating) FROM reviews rv \
                   JOIN products p ON p.id = rv.product_id \
                  WHERE p.store_id = st.id) AS review_rating, \
                (SELECT COUNT(*) FROM reviews rv \
                   JOIN products p ON p.id = rv.product_id \
                  WHERE p.store_id = st.id) AS review_count \
         FROM stores st LEFT JOIN orders o ON o.store_id = st.id \
           AND (? IS NULL OR o.placed_at >= ?) \
           AND (? IS NULL OR o.placed_at < date(?, '+1 day')) \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' \
                OR st.slug LIKE ? ESCAPE '\\' OR st.id = ? \
                OR EXISTS (SELECT 1 FROM users u WHERE u.id = st.owner_user_id \
                             AND (u.name LIKE ? ESCAPE '\\' \
                                  OR u.email LIKE ? ESCAPE '\\'))) \
         GROUP BY st.id",
        commission_expr(bp)
    )
}

fn seller_stats_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    let orders = i(r, "orders")?;
    let cancelled = i(r, "cancelled")?;
    let delivered = i(r, "delivered")?;
    let disputes = i(r, "disputes")?;
    let returns = i(r, "returns")?;
    let shipped = i(r, "shipped")?;
    let late = i(r, "late_shipped")?;
    let cancel_rate = pct_of(cancelled, orders);
    let dispute_rate = pct_of(disputes, orders);
    let late_rate = pct_of(late, shipped);
    let rating = of(r, "review_rating")?.or(of(r, "rating")?);
    let health = if orders == 0 {
        "no_orders"
    } else if cancel_rate >= 20.0
        || dispute_rate >= 10.0
        || late_rate >= 20.0
        || rating.map(|v| v < 3.0).unwrap_or(false)
    {
        "at_risk"
    } else if cancel_rate >= 10.0
        || dispute_rate >= 5.0
        || late_rate >= 10.0
        || rating.map(|v| v < 4.0).unwrap_or(false)
    {
        "watch"
    } else {
        "good"
    };
    Ok(json!({
        "id": s(r, "id")?, "name": s(r, "name")?, "slug": s(r, "slug")?,
        "status": s(r, "status")?, "tier": os(r, "tier")?,
        "owner_name": os(r, "owner_name")?, "owner_email": os(r, "owner_email")?,
        "kyc_status": os(r, "kyc_status")?,
        "product_count": i(r, "product_count")?,
        "orders": orders, "sales": i(r, "sales")?,
        "commission": i(r, "commission")?,
        "cancelled": cancelled, "cancel_rate_percent": cancel_rate,
        "delivered": delivered,
        "cod_failed": i(r, "cod_failed")?,
        "disputes": disputes, "dispute_rate_percent": dispute_rate,
        "returns": returns, "return_rate_percent": pct_of(returns, delivered.max(orders)),
        "shipped": shipped, "late_shipped": late,
        "late_ship_rate_percent": late_rate,
        "rating": rating, "review_count": i(r, "review_count")?,
        "health": health, "created_at": s(r, "created_at")?,
    }))
}

fn valid_date(v: &Option<String>, field: &str) -> Result<Option<String>> {
    match clean(v) {
        None => Ok(None),
        Some(d)
            if d.len() == 10
                && d.bytes().enumerate().all(|(idx, b)| {
                    if idx == 4 || idx == 7 {
                        b == b'-'
                    } else {
                        b.is_ascii_digit()
                    }
                }) =>
        {
            Ok(Some(d))
        }
        Some(_) => Err(ApiError::BadRequest(format!("{field} must be YYYY-MM-DD"))),
    }
}

async fn seller_stats(
    state: &AppState,
    q: &ListQuery,
    order_by: &str,
) -> Result<Json<Paginated<Value>>> {
    let from = valid_date(&q.from, "from")?;
    let to = valid_date(&q.to, "to")?;
    if let (Some(f), Some(t)) = (&from, &to) {
        if f > t {
            return Err(ApiError::BadRequest("from must not be after to".into()));
        }
    }
    let pat = like(&q.q);
    let (limit, offset) = page_params(&q.pagination());
    let bp = crate::settings::commission_bp(&state.pool).await;
    // Bind order matches seller_stats_sql placeholders top to bottom:
    // five date windows (disputes, returns, late, shipped, order
    // join), each (from, from, to, to), then search, then paging.
    let stats_sql = format!(
        "{} ORDER BY {order_by} LIMIT ? OFFSET ?",
        seller_stats_sql(bp)
    );
    let mut query = sqlx::query(&stats_sql);
    for _ in 0..5 {
        query = query.bind(&from).bind(&from).bind(&to).bind(&to);
    }
    let rows = query
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(clean(&q.q))
        .bind(&pat)
        .bind(&pat)
        .bind(limit)
        .bind(offset)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(seller_stats_json(r)?);
    }
    // Total is the filtered store count (same search, no window).
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM stores st \
         WHERE (? IS NULL OR st.name LIKE ? ESCAPE '\\' \
                OR st.slug LIKE ? ESCAPE '\\' OR st.id = ? \
                OR EXISTS (SELECT 1 FROM users u WHERE u.id = st.owner_user_id \
                             AND (u.name LIKE ? ESCAPE '\\' \
                                  OR u.email LIKE ? ESCAPE '\\')))",
    )
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(clean(&q.q))
    .bind(&pat)
    .bind(&pat)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(Paginated::new(items, total as u64, &q.pagination())))
}

async fn seller_health(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    seller_stats(
        &state,
        &q,
        "(cancelled * 1.0 / MAX(orders, 1)) DESC, orders DESC",
    )
    .await
}

async fn seller_ranking(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<ListQuery>,
) -> Result<Json<Paginated<Value>>> {
    admin(&auth)?;
    let mut page = seller_stats(&state, &q, "sales DESC, orders DESC").await?;
    let start = ((q.pagination().normalized().0 - 1) * q.pagination().normalized().1) as usize;
    for (idx, item) in page.items.iter_mut().enumerate() {
        item["rank"] = json!(start + idx + 1);
    }
    Ok(page)
}

async fn seller_profile(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let cols = store_cols(crate::settings::commission_bp(&state.pool).await);
    let row = sqlx::query(&format!("SELECT {cols} FROM stores st WHERE st.id = ?"))
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("store not found".into()))?;
    let store = store_json(&row)?;
    let pool = &state.pool;
    let products = sqlx::query(
        "SELECT id, name, category, price, stock, status, rating, sold, created_at \
         FROM products WHERE store_id = ? AND deleted = 0 \
         ORDER BY created_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(pool)
    .await?;
    let orders = sqlx::query(
        "SELECT id, order_number, status, total, payment_method, placed_at \
         FROM orders WHERE store_id = ? ORDER BY placed_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(pool)
    .await?;
    let withdrawals = sqlx::query(
        "SELECT id, amount, method, status, reference, created_at \
         FROM seller_withdrawals WHERE store_id = ? \
         ORDER BY created_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(pool)
    .await?;
    let reviews = sqlx::query(
        "SELECT rv.id, rv.rating, rv.title, rv.body, rv.reviewer_name, \
                rv.created_at, p.name AS product_name \
         FROM reviews rv JOIN products p ON p.id = rv.product_id \
         WHERE p.store_id = ? ORDER BY rv.created_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(pool)
    .await?;
    let disputes = sqlx::query(
        "SELECT id, order_id, type, status, reason, created_at \
         FROM disputes WHERE store_id = ? ORDER BY created_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(pool)
    .await?;
    let activity = sqlx::query(
        "SELECT action, actor_user_id, before_status, after_status, reason, created_at \
         FROM admin_audit_log WHERE target_type = 'store' AND target_id = ? \
         ORDER BY created_at DESC LIMIT 50",
    )
    .bind(&id)
    .fetch_all(pool)
    .await?;
    let kyc = sqlx::query(
        "SELECT status, submitted_at, reviewed_at, rejection_reason \
         FROM seller_kyc WHERE store_id = ?",
    )
    .bind(&id)
    .fetch_optional(pool)
    .await?;
    let map = |rows: &[sqlx::sqlite::SqliteRow], cols: &[&str]| -> Result<Vec<Value>> {
        let mut out = Vec::new();
        for r in rows {
            let mut obj = serde_json::Map::new();
            for c in cols {
                let v = os(r, c)
                    .unwrap_or(None)
                    .map(Value::String)
                    .or_else(|| oi(r, c).unwrap_or(None).map(|n| json!(n)))
                    .or_else(|| of(r, c).unwrap_or(None).map(|n| json!(n)))
                    .unwrap_or(Value::Null);
                obj.insert((*c).to_string(), v);
            }
            out.push(Value::Object(obj));
        }
        Ok(out)
    };
    Ok(Json(ApiResponse::new(json!({
        "store": store,
        "kyc": match &kyc {
            Some(r) => json!({"status": s(r, "status")?,
                "submitted_at": os(r, "submitted_at")?,
                "reviewed_at": os(r, "reviewed_at")?,
                "rejection_reason": os(r, "rejection_reason")?}),
            None => json!({"status": "none"}),
        },
        "products": map(&products, &["id", "name", "category", "price",
            "stock", "status", "rating", "sold", "created_at"])?,
        "orders": map(&orders, &["id", "order_number", "status", "total",
            "payment_method", "placed_at"])?,
        "withdrawals": map(&withdrawals, &["id", "amount", "method",
            "status", "reference", "created_at"])?,
        "reviews": map(&reviews, &["id", "rating", "title", "body",
            "reviewer_name", "product_name", "created_at"])?,
        "disputes": map(&disputes, &["id", "order_id", "type", "status",
            "reason", "created_at"])?,
        "activity": map(&activity, &["action", "actor_user_id",
            "before_status", "after_status", "reason", "created_at"])?,
        "money_moved": false,
    }))))
}

#[derive(Debug, Deserialize)]
struct BulkWarningBody {
    ids: Vec<String>,
    #[serde(default)]
    reason: Option<String>,
}

async fn bulk_store_warning(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<BulkWarningBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let why = reason(&body.reason)?;
    let mut ids: Vec<String> = body
        .ids
        .into_iter()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
        .collect();
    ids.sort();
    ids.dedup();
    if ids.is_empty() || ids.len() > 100 {
        return Err(ApiError::BadRequest(
            "ids must contain 1-100 store ids".into(),
        ));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let mut warned = Vec::new();
    let mut missing = Vec::new();
    for id in &ids {
        let owner: Option<Option<String>> =
            sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
        match owner {
            None => missing.push(id.clone()),
            Some(owner) => {
                record_strike(
                    &mut tx,
                    owner.as_deref(),
                    Some(id),
                    "warning",
                    &why,
                    &auth.user_id,
                )
                .await?;
                audit(
                    &mut tx,
                    &auth.user_id,
                    "store.warning",
                    "store",
                    id,
                    None,
                    Some("warning"),
                    ip_of(&ip).as_deref(),
                    Some(&why),
                )
                .await?;
                warned.push(id.clone());
            }
        }
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "warned": warned, "missing": missing,
        "warned_count": warned.len(),
    }))))
}

#[derive(Debug, Deserialize)]
struct SellerCommissionRuleBody {
    scope: String,
    scope_id: String,
    rate_percent: f64,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    note: Option<String>,
    #[serde(default)]
    reason: Option<String>,
}

fn rule_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": s(r, "id")?, "scope": s(r, "scope")?,
        "scope_id": s(r, "scope_id")?,
        "scope_label": os(r, "scope_label").unwrap_or(None),
        "rate_percent": i(r, "rate_bp")? as f64 / 100.0,
        // Migration 051: the rate is frozen per order at
        // completion (snapshot bp/fee), so an edit is prospective
        // for every order completing after it. Only legacy orders
        // completed before 051 (NULL snapshot, not backfilled)
        // still compute at current rates. Disclosed, never hidden.
        "rate_application": "prospective_snapshot_at_completion_legacy_computed",
        "status": s(r, "status")?, "note": os(r, "note")?,
        "created_at": s(r, "created_at")?,
        "updated_at": s(r, "updated_at")?,
    }))
}

const RULE_COLS: &str = "r.id, r.scope, r.scope_id, r.rate_bp, r.status, \
    r.note, r.created_at, r.updated_at, \
    CASE WHEN r.scope = 'seller' \
         THEN (SELECT st.name FROM stores st WHERE st.id = r.scope_id) \
         ELSE r.scope_id END AS scope_label";

async fn validate_rule(
    pool: &SqlitePool,
    body: &SellerCommissionRuleBody,
) -> Result<(String, String, i64, String)> {
    let scope = check_filter(&Some(body.scope.clone()), &["seller", "category"], "scope")?.unwrap();
    let scope_id = body.scope_id.trim().to_string();
    if scope_id.is_empty() || scope_id.chars().count() > 120 {
        return Err(ApiError::BadRequest(
            "scope_id is required (max 120 chars)".into(),
        ));
    }
    if !body.rate_percent.is_finite() || !(0.0..=50.0).contains(&body.rate_percent) {
        return Err(ApiError::BadRequest(
            "rate_percent must be between 0 and 50".into(),
        ));
    }
    let status = check_filter(
        &body.status.clone().or_else(|| Some("active".into())),
        &["active", "inactive"],
        "status",
    )?
    .unwrap();
    if scope == "seller" {
        let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = ?")
            .bind(&scope_id)
            .fetch_one(pool)
            .await?;
        if exists == 0 {
            return Err(ApiError::NotFound("store not found".into()));
        }
    }
    Ok((
        scope,
        scope_id,
        (body.rate_percent * 100.0).round() as i64,
        status,
    ))
}

/// Legacy credit-eligible orders a rule scope already covers:
/// completed before migration 051, so no commission snapshot
/// (NULL) and their fee still computes at current rates. A rate
/// create/edit reprices ONLY these (snapshotted orders are
/// frozen), so it stays guarded while any exist: a reason is
/// required and before/after is audited.
async fn rule_affected_credit_orders(
    pool: &SqlitePool,
    scope: &str,
    scope_id: &str,
) -> Result<i64> {
    let n: i64 = if scope == "seller" {
        sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM orders o JOIN stores s ON s.id = o.store_id \
             WHERE o.store_id = ? AND o.seller_commission_fee_taka IS NULL \
               AND {CREDIT_SQL}"
        ))
        .bind(scope_id)
        .fetch_one(pool)
        .await?
    } else {
        sqlx::query_scalar(&format!(
            "SELECT COUNT(DISTINCT o.id) FROM orders o \
             JOIN stores s ON s.id = o.store_id \
             JOIN order_items oi ON oi.order_id = o.id \
             JOIN products p ON p.id = oi.product_id \
             WHERE p.category = ? AND o.seller_commission_fee_taka IS NULL \
               AND {CREDIT_SQL}"
        ))
        .bind(scope_id)
        .fetch_one(pool)
        .await?
    };
    Ok(n)
}

fn require_rule_reason(body: &SellerCommissionRuleBody, affected: i64) -> Result<()> {
    if affected > 0 && clean(&body.reason).is_none() && clean(&body.note).is_none() {
        return Err(ApiError::BadRequest(format!(
            "this rate change reprices {affected} legacy already-completed \
             order(s) with no commission snapshot (completed before \
             migration 051); a reason is required"
        )));
    }
    Ok(())
}

async fn list_seller_commission_rules(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let rows = sqlx::query(&format!(
        "SELECT {RULE_COLS} FROM seller_commission_rules r \
         ORDER BY r.scope, r.scope_id LIMIT 1000"
    ))
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(rule_json(r)?);
    }
    Ok(Json(ApiResponse::new(json!({
        "items": items,
        "global_rate_percent":
            crate::settings::commission_percent(&state.pool).await,
        "precedence": "seller rule > category rule > global rate",
    }))))
}

async fn create_seller_commission_rule(
    State(state): State<AppState>,
    auth: AuthUser,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<SellerCommissionRuleBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    admin(&auth)?;
    let (scope, scope_id, rate_bp, status) = validate_rule(&state.pool, &body).await?;
    require_rule_reason(
        &body,
        rule_affected_credit_orders(&state.pool, &scope, &scope_id).await?,
    )?;
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let exists: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM seller_commission_rules \
         WHERE scope = ? AND scope_id = ?",
    )
    .bind(&scope)
    .bind(&scope_id)
    .fetch_one(&mut *tx)
    .await?;
    if exists > 0 {
        return Err(ApiError::Conflict(
            "a rule already exists for this scope; edit it instead".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO seller_commission_rules \
         (id, scope, scope_id, rate_bp, status, note, created_by) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&scope)
    .bind(&scope_id)
    .bind(rate_bp)
    .bind(&status)
    .bind(clean(&body.note))
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "seller_commission_rule.create",
        "seller_commission_rule",
        &id,
        None,
        Some(&format!("{scope}:{scope_id}={}bp", rate_bp)),
        ip_of(&ip).as_deref(),
        clean(&body.reason).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!(
        "SELECT {RULE_COLS} FROM seller_commission_rules r WHERE r.id = ?"
    ))
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(rule_json(&row)?)),
    ))
}

async fn update_seller_commission_rule(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<SellerCommissionRuleBody>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let (scope, scope_id, rate_bp, status) = validate_rule(&state.pool, &body).await?;
    let old: Option<(String, String, i64, String)> = sqlx::query_as(
        "SELECT scope, scope_id, rate_bp, status FROM seller_commission_rules WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?;
    let mut affected = rule_affected_credit_orders(&state.pool, &scope, &scope_id).await?;
    if let Some((old_scope, old_scope_id, _, _)) = &old {
        if old_scope != &scope || old_scope_id != &scope_id {
            affected += rule_affected_credit_orders(&state.pool, old_scope, old_scope_id).await?;
        }
    }
    require_rule_reason(&body, affected)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let clash: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM seller_commission_rules \
         WHERE scope = ? AND scope_id = ? AND id <> ?",
    )
    .bind(&scope)
    .bind(&scope_id)
    .bind(&id)
    .fetch_one(&mut *tx)
    .await?;
    if clash > 0 {
        return Err(ApiError::Conflict(
            "another rule already exists for this scope".into(),
        ));
    }
    let done = sqlx::query(
        "UPDATE seller_commission_rules SET scope = ?, scope_id = ?, \
         rate_bp = ?, status = ?, note = ?, updated_at = datetime('now') \
         WHERE id = ?",
    )
    .bind(&scope)
    .bind(&scope_id)
    .bind(rate_bp)
    .bind(&status)
    .bind(clean(&body.note))
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound("commission rule not found".into()));
    }
    let before = old
        .as_ref()
        .map(|(os_, oid, obp, ost)| format!("{os_}:{oid}={obp}bp/{ost}"));
    audit(
        &mut tx,
        &auth.user_id,
        "seller_commission_rule.update",
        "seller_commission_rule",
        &id,
        before.as_deref(),
        Some(&format!("{scope}:{scope_id}={}bp", rate_bp)),
        ip_of(&ip).as_deref(),
        clean(&body.reason).as_deref(),
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!(
        "SELECT {RULE_COLS} FROM seller_commission_rules r WHERE r.id = ?"
    ))
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(rule_json(&row)?)))
}

async fn delete_seller_commission_rule(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    // Deleting a rule reprices only legacy NULL-snapshot orders
    // (migration 051 froze the rest at completion); the
    // before-value audit below is the record.
    let old: Option<(String, String, i64, String)> = sqlx::query_as(
        "SELECT scope, scope_id, rate_bp, status FROM seller_commission_rules WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let done = sqlx::query("DELETE FROM seller_commission_rules WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound("commission rule not found".into()));
    }
    let before = old
        .as_ref()
        .map(|(os_, oid, obp, ost)| format!("{os_}:{oid}={obp}bp/{ost}"));
    audit(
        &mut tx,
        &auth.user_id,
        "seller_commission_rule.delete",
        "seller_commission_rule",
        &id,
        before.as_deref(),
        None,
        ip_of(&ip).as_deref(),
        None,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({"deleted": true, "id": id}))))
}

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
        // Established-account fixture: verified email. Tests for
        // the unverified gates flip this explicitly.
        sqlx::query(
            "INSERT INTO user_email_verification \
             (user_id, email, verified_at, method) \
             VALUES (?, ?, datetime('now'), 'test')",
        )
        .bind(id)
        .bind(format!("{id}@example.com"))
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
            "INSERT INTO seller_kyc (store_id, status) \
             VALUES ('store1', 'approved')",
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

    /// Make the seeded order credit-eligible for seller money:
    /// completed + delivered history + non-self buyer (canonical
    /// net basis). Goods 1000, fee 50, net 950.
    async fn credit_ready_order(pool: &SqlitePool) {
        sqlx::query("UPDATE orders SET status = 'completed' WHERE id = 'order1'")
            .execute(pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status) \
             VALUES ('hist-delivered', 'order1', 'delivered')",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn buyer_power_and_history_capture() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = 'order1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, address_line, city, is_default) \
             VALUES ('addr1', 'buyer1', 'Buyer One', 'Road 1', 'Dhaka', 1)",
        )
        .execute(&state.pool)
        .await
        .unwrap();

        // History capture: aggregates + merged tables.
        let Json(resp) = get_user(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("buyer1".into()),
        )
        .await
        .unwrap();
        let u = &resp.data;
        assert_eq!(u["delivered_count"], 1);
        assert_eq!(u["total_spent"], 1060);
        assert_eq!(u["addresses"].as_array().unwrap().len(), 1);
        assert_eq!(u["orders_by_status"]["delivered"]["count"], 1);
        assert!(u["activity"]["wishlist_items"].is_number());

        // COD advance flag + admin note + force logout, all audited.
        for (action, value, note) in [
            ("cod_advance", Some(true), None),
            ("admin_note", None, Some("watch COD".to_string())),
            ("force_logout", None, None),
        ] {
            patch_user_power(
                State(state.clone()),
                auth("admin1", "admin"),
                Path("buyer1".into()),
                None,
                Json(UserPowerBody {
                    action: action.into(),
                    reason: Some("test".into()),
                    note,
                    value,
                }),
            )
            .await
            .unwrap();
        }
        let (advance, note, token_version): (i64, Option<String>, i64) = sqlx::query_as(
            "SELECT cod_advance_required, admin_note, token_version \
                 FROM users WHERE id = 'buyer1'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(advance, 1);
        assert_eq!(note.as_deref(), Some("watch COD"));
        assert_eq!(token_version, 1);
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log \
             WHERE target_type = 'user' AND target_id = 'buyer1'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(audits, 3);

        // Non-admin refused; self force-logout refused.
        assert!(patch_user_power(
            State(state.clone()),
            auth("buyer1", "buyer"),
            Path("buyer1".into()),
            None,
            Json(UserPowerBody {
                action: "force_logout".into(),
                reason: Some("x".into()),
                note: None,
                value: None,
            }),
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn admin_warning_mail_notification_strike_audit() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;

        // Non-admin refused.
        assert!(post_user_message(
            State(state.clone()),
            auth("buyer1", "buyer"),
            Path("buyer1".into()),
            None,
            Json(AdminMessageBody {
                mode: "warning".into(),
                subject: "COD refusal".into(),
                body: "Please receive your parcel.".into(),
                channels: vec!["in_app".into()],
                record_strike: None,
            }),
        )
        .await
        .is_err());

        // Warning + in-app: notification + strike (default on) + audit.
        let Json(resp) = post_user_message(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("buyer1".into()),
            None,
            Json(AdminMessageBody {
                mode: "warning".into(),
                subject: "COD refusal".into(),
                body: "Please receive your parcel.".into(),
                channels: vec!["in_app".into()],
                record_strike: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data["notification_created"], true);
        assert_eq!(resp.data["strike_recorded"], true);
        assert_eq!(resp.data["delivered"], true);
        let (notifs, strikes, audits): (i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM notifications WHERE user_id='buyer1'), \
                    (SELECT COUNT(*) FROM account_strikes WHERE user_id='buyer1'), \
                    (SELECT COUNT(*) FROM admin_audit_log \
                      WHERE action='user.warning_mail' AND target_id='buyer1')",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!((notifs, strikes, audits), (1, 1, 1));

        // Plain message to store owner: no strike by default.
        let Json(resp) = post_store_message(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("store1".into()),
            None,
            Json(AdminMessageBody {
                mode: "message".into(),
                subject: "Hello seller".into(),
                body: "Your store is doing well.".into(),
                channels: vec!["in_app".into()],
                record_strike: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data["strike_recorded"], false);
        assert_eq!(resp.data["notification_created"], true);

        // Email-only with no mailer configured: honest failure,
        // no delivery, no strike. (Skipped if a mailer is
        // configured in the test environment — never send real
        // mail from a test.)
        if crate::admin_otp::admin_otp_config().is_none() {
            let Json(resp) = post_user_message(
                State(state.clone()),
                auth("admin1", "admin"),
                Path("buyer1".into()),
                None,
                Json(AdminMessageBody {
                    mode: "warning".into(),
                    subject: "Second warning".into(),
                    body: "This email cannot be sent.".into(),
                    channels: vec!["email".into()],
                    record_strike: None,
                }),
            )
            .await
            .unwrap();
            assert_eq!(resp.data["email_sent"], false);
            assert_eq!(resp.data["email_error"], "mail_not_configured");
            assert_eq!(resp.data["delivered"], false);
            assert_eq!(resp.data["strike_recorded"], false);
        }

        // HTML escaping: admin body cannot inject markup.
        let html = admin_mail_html("warning", "<b>x</b>", "Hi <script>", "a & b");
        assert!(!html.contains("<script>"));
        assert!(html.contains("a &amp; b"));
    }

    #[tokio::test]
    async fn patch_dispute_refund_restores_stock_and_coins_once() {
        // Shared-helper wiring: an admin refund of half the goods
        // total restores 1 of 2 units, decrements `sold`, returns
        // half the spent coins and lands in refund_total — the old
        // bare refund_total UPDATE moved none of stock/coins. A
        // second resolve is a 409 and moves nothing again.
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        // Order took 2 units (stock 10 -> 8, sold 2) and spent 100
        // coins; goods are 1000 (subtotal, no discounts).
        sqlx::query("UPDATE products SET stock = 8, sold = 2 WHERE id = 'prod1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE orders SET coins_used = 100 WHERE id = 'order1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('item1', 'order1', 'prod1', 'Widget', 500, 2, 1000)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // Wave-1 dispute guard: a partial refund needs a delivered
        // order (before shipment: cancel or refund in full).
        // sold_counted = 1: the 2 units in `sold` were counted
        // (completed/legacy), so the refund must decrement it.
        sqlx::query("UPDATE orders SET status = 'delivered', sold_counted = 1 WHERE id = 'order1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, response_due_at) \
             VALUES ('disp1', 'order1', 'buyer1', 'store1', 'damaged', 'escalated', 'broken', datetime('now', '+5 days'))",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let body = || DisputeBody {
            status: "resolved".into(),
            resolution_note: Some("half refund".into()),
            refund_amount: Some(500),
            reason: None,
        };
        let out = patch_dispute(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("disp1".into()),
            None,
            Json(body()),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "resolved");
        assert_eq!(out.0.data["refund_amount"], 500);
        let (stock, sold): (i64, i64) =
            sqlx::query_as("SELECT stock, sold FROM products WHERE id = 'prod1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        // Pending-restock semantics (migration 055): a delivered
        // refund does NOT put goods back on the shelf — stock
        // stays 8, 1 unit parks in pending_restock_qty, and
        // `sold` drops by the refunded unit.
        assert_eq!(
            (stock, sold),
            (8, 1),
            "half refund parks 1 of 2 units pending"
        );
        let pending: i64 =
            sqlx::query_scalar("SELECT pending_restock_qty FROM order_items WHERE id = 'item1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(pending, 1);
        let refund_total: i64 =
            sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = 'order1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(refund_total, 500);
        let refunded_coins: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger \
             WHERE order_id = 'order1' AND reason = 'refund'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(refunded_coins, 50, "half the spent coins returned");

        assert!(matches!(
            patch_dispute(
                State(state.clone()),
                auth("admin1", "admin"),
                Path("disp1".into()),
                None,
                Json(body()),
            )
            .await
            .unwrap_err(),
            ApiError::Conflict(_)
        ));
        let refund_total: i64 =
            sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = 'order1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(refund_total, 500, "second resolve refunds nothing again");
        // Goods physically received: the pending unit enters
        // stock exactly once; a second receipt restocks nothing.
        let mut tx = state.pool.begin().await.unwrap();
        let restocked = crate::routes::orders::receive_returned_goods(&mut tx, "order1")
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 1);
        let (stock, sold): (i64, i64) =
            sqlx::query_as("SELECT stock, sold FROM products WHERE id = 'prod1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!((stock, sold), (9, 1), "received unit restocked once");
        let mut tx = state.pool.begin().await.unwrap();
        let restocked = crate::routes::orders::receive_returned_goods(&mut tx, "order1")
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 0, "second receipt restocks nothing");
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
        credit_ready_order(&state.pool).await;
        sqlx::query(
            "INSERT INTO seller_withdrawals \
             (id, store_id, user_id, amount, method, status, reference, payout_account) \
             VALUES ('wd1', 'store1', 'seller1', 500, 'bKash', 'pending', 'WD-1', '01712345678')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // Store destination changes AFTER the request: admin must
        // still see/pay the snapshot, not the current account.
        sqlx::query("UPDATE stores SET payout_account = '01999999999' WHERE id = 'store1'")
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
        assert_eq!(
            out.0.data["payout_account"], "01712345678",
            "snapshot, not current store account"
        );
        assert_eq!(out.0.data["payout_account_source"], "snapshot");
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
    async fn commission_expr_cumulative_rounding_and_overflow_fix_wave_2() {
        // FIX-WAVE-2 P1 (5) admin duplicate: same cumulative
        // rounding / overflow behaviour as seller.rs.
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        // order1: subtotal 1000. 100 small items x ৳10 at the
        // global 5% must fee 50, not 0 (per-item truncation).
        for i in 0..100 {
            sqlx::query(
                "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
                 VALUES (?, 'order1', NULL, 'Small', 10, 1, 10)",
            )
            .bind(format!("adm-item-{i}"))
            .execute(&state.pool)
            .await
            .unwrap();
        }
        let fee: i64 = sqlx::query_scalar(&format!(
            "SELECT {} FROM orders o WHERE o.id = 'order1'",
            commission_expr(500)
        ))
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(fee, 50);
        // Huge totals: no integer overflow, exact half at 50%.
        let big: i64 = 1 << 42;
        sqlx::query("UPDATE orders SET subtotal = ?, total = ? WHERE id = 'order1'")
            .bind(big)
            .bind(big)
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query("DELETE FROM order_items WHERE order_id = 'order1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('adm-big-item', 'order1', NULL, 'Big', ?, 1, ?)",
        )
        .bind(big)
        .bind(big)
        .execute(&state.pool)
        .await
        .unwrap();
        let fee: i64 = sqlx::query_scalar(&format!(
            "SELECT {} FROM orders o WHERE o.id = 'order1'",
            commission_expr(5000)
        ))
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(fee, big / 2);
        // Dispute payload carries return state for the UI.
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, \
                    evidence_urls, resolution, return_state, replacement_order_id) \
             VALUES ('adm-d1', 'order1', 'buyer1', 'store1', 'return', 'resolved', 'x', '[]', \
                     'replace', 'replacement_created', 'repl-1')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let view = fetch_dispute(&state.pool, "adm-d1").await.unwrap();
        assert_eq!(view["return_state"], "replacement_created");
        assert_eq!(view["replacement_order_id"], "repl-1");
    }

    #[tokio::test]
    async fn commission_snapshot_admin_completion_and_rate_edit() {
        // Final-gap P1 #4 (migration 051): admin completion stamps
        // the snapshot (category rule honored); a later category
        // rule + global edit must not move admin settlements net /
        // commission revenue; stamp-once.
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('item1', 'order1', 'prod1', 'Widget', 1000, 1, 1000)",
        ).execute(&state.pool).await.unwrap();
        // Category rule 3% on 'tech' (prod1's category).
        sqlx::query(
            "INSERT INTO seller_commission_rules (id, scope, scope_id, rate_bp, status) \
             VALUES ('cat-rule', 'category', 'tech', 300, 'active')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = 'order1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status) \
             VALUES ('hist-delivered', 'order1', 'delivered')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        patch_order_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("order1".into()),
            None,
            Json(StatusBody {
                status: "completed".into(),
                reason: Some("delivered ok".into()),
            }),
        )
        .await
        .unwrap();
        let snap: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT seller_commission_bp, seller_commission_fee_taka \
             FROM orders WHERE id = 'order1'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(
            snap,
            (Some(300), Some(30)),
            "category rule frozen at completion"
        );

        let settlements = |state: AppState| async move {
            finance_seller_settlements(
                State(state),
                auth("admin1", "admin"),
                Query(ListQuery {
                    q: None,
                    status: None,
                    role: None,
                    category: None,
                    store_id: None,
                    action: None,
                    kyc: None,
                    tier: None,
                    from: None,
                    to: None,
                    sort: None,
                    dir: None,
                    page: 1,
                    per_page: 20,
                }),
            )
            .await
            .unwrap()
        };
        let out = settlements(state.clone()).await;
        assert_eq!(out.0.items[0]["commission"], 30);
        assert_eq!(out.0.items[0]["net"], 970);
        assert_eq!(out.0.items[0]["available"], 970);

        // Rate edits after completion: category 3% -> 20%,
        // global 5% -> 10%. Admin figures must not move.
        sqlx::query("UPDATE seller_commission_rules SET rate_bp = 2000 WHERE id = 'cat-rule'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO platform_settings (key, value) \
             VALUES ('seller_commission_percent', '10') \
             ON CONFLICT(key) DO UPDATE SET value = '10'",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let out = settlements(state.clone()).await;
        assert_eq!(
            out.0.items[0]["commission"], 30,
            "edit must not reprice snapshot"
        );
        assert_eq!(out.0.items[0]["net"], 970);
        assert_eq!(out.0.items[0]["available"], 970);
        let fin = finance_summary(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(DaysQuery { days: Some(30) }),
        )
        .await
        .unwrap();
        assert_eq!(fin.0.data["commission_revenue"], 30);
        // Stamp-once: re-stamping after the edit is a no-op.
        let mut tx = state.pool.begin().await.unwrap();
        super::super::seller::stamp_commission_snapshot(&mut tx, "order1")
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let snap: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT seller_commission_bp, seller_commission_fee_taka \
             FROM orders WHERE id = 'order1'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(snap, (Some(300), Some(30)), "snapshot never overwritten");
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

    #[tokio::test]
    async fn user_suspension_cascades_and_reactivation_restores() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        // Product live before suspension.
        sqlx::query("UPDATE products SET status = 'active' WHERE id = 'prod1'")
            .execute(&state.pool)
            .await
            .unwrap();
        // Cannot suspend self or another admin; reason required.
        let err = patch_user_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("admin1".into()),
            None,
            Json(SuspensionBody {
                action: "suspend".into(),
                reason: Some("x".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let err = patch_user_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("seller1".into()),
            None,
            Json(SuspensionBody {
                action: "suspend".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Warning only records a strike.
        let out = patch_user_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("seller1".into()),
            None,
            Json(SuspensionBody {
                action: "warning".into(),
                reason: Some("late shipping".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "active");
        // Suspend: user + store + product cascade, tokens revoked.
        let out = patch_user_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("seller1".into()),
            None,
            Json(SuspensionBody {
                action: "suspend".into(),
                reason: Some("fraud reports".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "suspended");
        assert_eq!(out.0.data["suspension_reason"], "fraud reports");
        let (store_status, via, prod_status, hidden, token_version): (
            String,
            i64,
            String,
            i64,
            i64,
        ) = sqlx::query_as(
            "SELECT (SELECT status FROM stores WHERE id = 'store1'), \
                    (SELECT suspended_via_user FROM stores WHERE id = 'store1'), \
                    (SELECT status FROM products WHERE id = 'prod1'), \
                    (SELECT hidden_by_suspension FROM products WHERE id = 'prod1'), \
                    (SELECT token_version FROM users WHERE id = 'seller1')",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(store_status, "suspended");
        assert_eq!(via, 1);
        assert_eq!(prod_status, "draft");
        assert_eq!(hidden, 1);
        assert_eq!(token_version, 1);
        // Approving the hidden product is blocked while suspended.
        let err = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "active".into(),
                reason: Some("looks fine".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Strikes + audit carry the reasons.
        let strikes = list_user_strikes(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("seller1".into()),
        )
        .await
        .unwrap();
        let items = strikes.0.data["items"].as_array().unwrap();
        assert_eq!(items.len(), 2);
        assert_eq!(items[0]["action"], "suspend");
        assert_eq!(items[0]["reason"], "fraud reports");
        let audit_reason: Option<String> =
            sqlx::query_scalar("SELECT reason FROM admin_audit_log WHERE action = 'user.suspend'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(audit_reason.as_deref(), Some("fraud reports"));
        // Reactivate restores user, via-user store and hidden product.
        let out = patch_user_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("seller1".into()),
            None,
            Json(SuspensionBody {
                action: "reactivate".into(),
                reason: Some("appeal accepted".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "active");
        let (store_status, prod_status): (String, String) = sqlx::query_as(
            "SELECT (SELECT status FROM stores WHERE id = 'store1'), \
                    (SELECT status FROM products WHERE id = 'prod1')",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(store_status, "active");
        assert_eq!(prod_status, "active");
    }

    #[tokio::test]
    async fn product_reject_draft_to_draft_persists_moderation() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let out = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "draft".into(),
                reason: Some("blurry photos".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "draft");
        assert_eq!(out.0.data["moderation_reason"], "blurry photos");
        assert_eq!(out.0.data["moderated_by"], "admin1");
        assert!(out.0.data["moderated_at"].is_string());
        let action: String =
            sqlx::query_scalar("SELECT action FROM admin_audit_log WHERE target_id = 'prod1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(action, "product_reject");
    }

    #[tokio::test]
    async fn settings_update_drives_commission_math() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let out = get_settings(State(state.clone()), auth("admin1", "admin"))
            .await
            .unwrap();
        assert_eq!(out.0.data["seller_commission_percent"], 5.0);
        assert_eq!(out.0.data["free_shipping_threshold"], 1500);
        // Out-of-range rejected.
        let err = put_settings(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(SettingsBody {
                seller_commission_percent: Some(99.0),
                free_shipping_threshold: None,
                buyer_protection_days: None,
                non_receipt_days: None,
                qc_required: None,
                qc_auto_approve: None,
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let out = put_settings(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(SettingsBody {
                seller_commission_percent: Some(10.0),
                free_shipping_threshold: Some(2000),
                buyer_protection_days: Some(20),
                non_receipt_days: None,
                qc_required: None,
                qc_auto_approve: None,
                reason: Some("policy change".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["commission_rate"], 0.1);
        // Finance now uses 10% of goods 1000 = 100.
        let fin = finance_summary(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(DaysQuery { days: Some(30) }),
        )
        .await
        .unwrap();
        assert_eq!(fin.0.data["commission_revenue"], 100);
        let public = public_platform_settings(State(state.clone()))
            .await
            .unwrap();
        assert_eq!(public.0.data["free_shipping_threshold"], 2000);
        assert_eq!(public.0.data["buyer_protection_days"], 20);
        assert_eq!(public.0.data["non_receipt_days"], 90);
    }

    #[tokio::test]
    async fn payout_ledger_records_and_settlements_payable() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        credit_ready_order(&state.pool).await;
        let (status, out) = create_payout_ledger(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(PayoutLedgerBody {
                store_id: "store1".into(),
                amount: 400,
                note: Some("cash settled".into()),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(out.0.data["money_moved"], false);
        // Canonical basis: goods only (shipping excluded).
        assert_eq!(out.0.data["gross"], 1000);
        assert_eq!(out.0.data["commission"], 50);
        let list = list_payout_ledger(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(ListQuery {
                q: None,
                status: None,
                role: None,
                category: None,
                store_id: Some("store1".into()),
                action: None,
                kyc: None,
                tier: None,
                from: None,
                to: None,
                sort: None,
                dir: None,
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(list.0.data["items"].as_array().unwrap().len(), 1);
        assert_eq!(list.0.data["money_moved"], false);
        // net = 1000 - 50 = 950; payable = 950 - 0 - 400 = 550.
        let settlements = finance_seller_settlements(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(ListQuery {
                q: None,
                status: None,
                role: None,
                category: None,
                store_id: None,
                action: None,
                kyc: None,
                tier: None,
                from: None,
                to: None,
                sort: None,
                dir: None,
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(settlements.0.items[0]["ledger_paid"], 400);
        assert_eq!(settlements.0.items[0]["payable"], 550);
        assert_eq!(settlements.0.items[0]["available"], 550);
        assert_eq!(settlements.0.items[0]["net"], 950);
    }

    #[tokio::test]
    async fn brands_registry_crud_and_attributes_values() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query("UPDATE products SET brand = 'Acme' WHERE id = 'prod1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, \
                                   original, stock, status) \
             VALUES ('prod2', 'store1', 'tech', 'Gadget', 500, 500, 5, 'draft')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_attributes (product_id, key, value) \
             VALUES ('prod1', 'color', 'red'), ('prod2', 'color', 'blue')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let (_, out) = create_brand(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(BrandBody {
                name: "Globex".into(),
                reason: None,
                verified: None,
                owner_store_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["registered"], true);
        // Duplicate registry entry conflicts.
        let err = create_brand(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(BrandBody {
                name: "Globex".into(),
                reason: None,
                verified: None,
                owner_store_id: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // Rename moves products; delete blocked while in use.
        let out = rename_brand(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(BrandRenameBody {
                old_name: "Acme".into(),
                new_name: "Acme BD".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["products_updated"], 1);
        let err = delete_brand(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Query(BrandDeleteQuery {
                name: Some("Acme BD".into()),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        // Not registered AND in use: the in-use guard fires first.
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let out = delete_brand(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Query(BrandDeleteQuery {
                name: Some("Globex".into()),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["deleted"], true);
        // Attributes carry a values sample.
        let attrs = list_attributes(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(ListQuery {
                q: None,
                status: None,
                role: None,
                category: None,
                store_id: None,
                action: None,
                kyc: None,
                tier: None,
                from: None,
                to: None,
                sort: None,
                dir: None,
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(attrs.0.items[0]["distinct_values"], 2);
        assert_eq!(attrs.0.items[0]["values"].as_array().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn coupon_active_blocked_while_coupons_off_batch_c() {
        // Default coupons_enabled = '0' (migration 055).
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let mut body = coupon_body();
        body.active = Some(true);
        body.code = Some("HACK100".into());
        body.kind = Some("percent".into());
        body.percent = Some(100);
        body.scope = Some("store".into());
        body.store_id = Some("store1".into());
        let err = create_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Inactive draft creation stays allowed...
        let mut body = coupon_body();
        body.code = Some("HACK100".into());
        body.kind = Some("percent".into());
        body.percent = Some(100);
        body.scope = Some("store".into());
        body.store_id = Some("store1".into());
        let (_, out) = create_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["active"], false);
        let id = out.0.data["id"].as_str().unwrap().to_string();
        // ...but activating it while OFF is refused.
        let mut body = coupon_body();
        body.active = Some(true);
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id.clone()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Turning coupons ON (owner switch) allows activation.
        sqlx::query(
            "INSERT INTO platform_settings (key, value) VALUES ('coupons_enabled', '1') \
             ON CONFLICT(key) DO UPDATE SET value = '1'",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let mut body = coupon_body();
        body.active = Some(true);
        let out = patch_coupon(
            State(state),
            auth("admin1", "admin"),
            Path(id),
            None,
            Json(body),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["active"], true);
    }

    #[tokio::test]
    async fn coupon_create_inactive_by_default_and_review_hide() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let (_, out) = create_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(CouponBody {
                active: None,
                code: Some("TEST10".into()),
                kind: Some("percent".into()),
                percent: Some(10),
                off: None,
                min_spend: Some(500),
                max_discount: None,
                expires_at: None,
                scope: Some("sitewide".into()),
                product_id: None,
                store_id: None,
                is_select: None,
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["active"], false);
        let coupon_id = out.0.data["id"].as_str().unwrap().to_string();
        let out = delete_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(coupon_id),
            None,
            None,
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["deleted"], true);
        // Review hide recomputes rating/count excluding hidden.
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, rating, body) \
             VALUES ('rev1', 'prod1', 'buyer1', 5, 'great'), \
                    ('rev2', 'prod1', NULL, 1, 'spam')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let out = patch_review(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("rev2".into()),
            None,
            Json(ReviewPatchBody {
                hidden: true,
                reason: Some("spam".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["hidden"], true);
        let (rating, count): (f64, i64) =
            sqlx::query_as("SELECT rating, reviews_count FROM products WHERE id = 'prod1'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(rating, 5.0);
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn dispute_admin_reply_contact_triage_broadcast_backup() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, evidence_urls) \
             VALUES ('disp1', 'order1', 'buyer1', 'store1', 'refund', 'open', 'broken', '[\"https://e.test/a.png\"]')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let (status, out) = post_dispute_message(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("disp1".into()),
            None,
            Json(DisputeMessageBody {
                body: "We are checking with the seller.".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(out.0.data["author_role"], "admin");
        let dispute = get_dispute(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("disp1".into()),
        )
        .await
        .unwrap();
        assert_eq!(dispute.0.data["evidence_urls"][0], "https://e.test/a.png");
        assert_eq!(dispute.0.data["messages"].as_array().unwrap().len(), 1);
        // Buyer + seller notified.
        let notifs: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM notifications")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(notifs, 2);
        // Contact triage: priority + reply stored; email honest.
        sqlx::query(
            "INSERT INTO contact_messages (id, name, email, topic, message) \
             VALUES ('cm1', 'Buyer', 'buyer1@example.com', 'order', 'where is my order please')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let out = patch_contact_message(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("cm1".into()),
            None,
            Json(ContactPatchBody {
                status: Some("read".into()),
                priority: Some("urgent".into()),
                assigned_to: Some("admin1".into()),
                admin_reply: Some("It ships tomorrow.".into()),
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["priority"], "urgent");
        assert_eq!(out.0.data["admin_reply"], "It ships tomorrow.");
        assert!(out.0.data["replied_at"].is_string());
        if crate::admin_otp::admin_otp_config().is_none() {
            assert_eq!(out.0.data["email_sent"], false);
        }
        // Broadcast to one user.
        let broadcast_body = || BroadcastBody {
            audience: "user".into(),
            user_id: Some("buyer1".into()),
            title: "Hello".into(),
            body: "Announcement".into(),
            reason: None,
            idempotency_key: None,
        };
        let out = broadcast_notification(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            HeaderMap::new(),
            Json(broadcast_body()),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["sent_count"], 1);
        // Double-submit (identical, keyless, inside the dedupe
        // window) replays instead of duplicating the notification.
        let out = broadcast_notification(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            HeaderMap::new(),
            Json(broadcast_body()),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["duplicate"], true);
        let notif_count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications \
             WHERE user_id = 'buyer1' AND kind = 'announcement'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(notif_count, 1);
        // Backup create + status + traversal guard.
        let (status, out) =
            create_backup(State(state.clone()), auth("admin1", "admin"), None, None)
                .await
                .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert!(out.0.data["size_bytes"].as_u64().unwrap() > 0);
        let name = out.0.data["name"].as_str().unwrap().to_string();
        let status_out = backup_status(State(state.clone()), auth("admin1", "admin"))
            .await
            .unwrap();
        assert_eq!(status_out.0.data["backups"].as_array().unwrap().len(), 1);
        let err = download_backup(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("../test.db".into()),
            None,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let resp = download_backup(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(name),
            None,
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
    }
    #[tokio::test]
    async fn affiliate_detail_clicks_and_commission_decision_writes_ledger() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_user(&state.pool, "affuser1", "buyer").await;
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
             VALUES ('aff1', 'affuser1', 'Aff', 'aff@example.com', 'Influencer', \
                     'NK-AF-ADMIN1', 'approved')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_links (id, affiliate_id, code, status) \
             VALUES ('link1', 'aff1', 'NK-AF-LINK01', 'active')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_clicks (id, link_id, affiliate_id) \
             VALUES ('click1', 'link1', 'aff1')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // Detail read used to 500 on the renamed click table.
        let out = get_affiliate(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("aff1".into()),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["clicks_total"], 1);
        // Orphan commission route goes through the ledger.
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, amount_taka, status) \
             VALUES ('com1', 'aff1', 250, 'pending'), ('com2', 'aff1', 100, 'pending')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let out = patch_affiliate_commission(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("com1".into()),
            None,
            Json(StatusBody {
                status: "approved".into(),
                reason: Some("verified".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "approved");
        let _ = patch_affiliate_commission(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("com2".into()),
            None,
            Json(StatusBody {
                status: "rejected".into(),
                reason: Some("fraud".into()),
            }),
        )
        .await
        .unwrap();
        let ledger: Vec<(String, i64)> = sqlx::query_as(
            "SELECT kind, amount_taka FROM affiliate_commission_ledger ORDER BY rowid",
        )
        .fetch_all(&state.pool)
        .await
        .unwrap();
        assert_eq!(
            ledger,
            vec![("approve".to_string(), 250), ("reject".to_string(), -100)]
        );
    }

    #[tokio::test]
    async fn reactivate_does_not_promote_kyc_pending_store() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query("UPDATE seller_kyc SET status = 'pending' WHERE store_id = 'store1'")
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE products SET status = 'active' WHERE id = 'prod1'")
            .execute(&state.pool)
            .await
            .unwrap();
        let _ = patch_store_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("store1".into()),
            None,
            Json(SuspensionBody {
                action: "suspend".into(),
                reason: Some("reports".into()),
            }),
        )
        .await
        .unwrap();
        let out = patch_store_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("store1".into()),
            None,
            Json(SuspensionBody {
                action: "reactivate".into(),
                reason: Some("appeal".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "pending");
        let prod: String = sqlx::query_scalar("SELECT status FROM products WHERE id = 'prod1'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(
            prod, "draft",
            "hidden products stay hidden until KYC approves"
        );
        // Once KYC is approved, suspend + reactivate returns active.
        sqlx::query("UPDATE seller_kyc SET status = 'approved' WHERE store_id = 'store1'")
            .execute(&state.pool)
            .await
            .unwrap();
        let _ = patch_store_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("store1".into()),
            None,
            Json(SuspensionBody {
                action: "suspend".into(),
                reason: Some("reports again".into()),
            }),
        )
        .await
        .unwrap();
        let out = patch_store_suspension(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("store1".into()),
            None,
            Json(SuspensionBody {
                action: "reactivate".into(),
                reason: Some("appeal accepted".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "active");
    }

    #[tokio::test]
    async fn ledger_settlement_reduces_available_and_caps_double_pay() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        credit_ready_order(&state.pool).await;
        // net = 1000 goods - 50 commission = 950 (canonical).
        let _ = create_payout_ledger(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(PayoutLedgerBody {
                store_id: "store1".into(),
                amount: 400,
                note: Some("cash settled".into()),
                reason: None,
            }),
        )
        .await
        .unwrap();
        let settlements = finance_seller_settlements(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(ListQuery {
                q: None,
                status: None,
                role: None,
                category: None,
                store_id: None,
                action: None,
                kyc: None,
                tier: None,
                from: None,
                to: None,
                sort: None,
                dir: None,
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(settlements.0.items[0]["available"], 550);
        assert_eq!(settlements.0.items[0]["payout_account"], "01712345678");
        // A second settlement beyond available is refused.
        let err = create_payout_ledger(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(PayoutLedgerBody {
                store_id: "store1".into(),
                amount: 551,
                note: Some("double pay".into()),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // A seller withdrawal completing beyond net - ledger is refused.
        sqlx::query(
            "INSERT INTO seller_withdrawals \
             (id, store_id, user_id, amount, method, status, reference) \
             VALUES ('wd-big', 'store1', 'seller1', 600, 'bKash', 'pending', 'WD-BIG')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let err = patch_withdrawal(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("wd-big".into()),
            None,
            Json(StatusBody {
                status: "completed".into(),
                reason: Some("paid".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
    }

    fn coupon_body() -> CouponBody {
        CouponBody {
            active: None,
            code: None,
            kind: None,
            percent: None,
            off: None,
            min_spend: None,
            max_discount: None,
            expires_at: None,
            scope: None,
            product_id: None,
            store_id: None,
            is_select: None,
            reason: None,
        }
    }

    #[tokio::test]
    async fn coupon_patch_enforces_create_rules() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let mut body = coupon_body();
        body.code = Some("SAVE10".into());
        body.kind = Some("percent".into());
        body.percent = Some(10);
        let (_, out) = create_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body),
        )
        .await
        .unwrap();
        let id = out.0.data["id"].as_str().unwrap().to_string();

        // Case-variant duplicate code: checkout matches UPPER(code),
        // so create must refuse it too.
        let mut body = coupon_body();
        body.code = Some("save10".into());
        body.kind = Some("percent".into());
        body.percent = Some(5);
        let err = create_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");

        // Patch percent to 0 on a percent coupon: refused (create rule).
        let mut body = coupon_body();
        body.percent = Some(0);
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id.clone()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");

        // Switch kind to flat without an off amount: refused.
        let mut body = coupon_body();
        body.kind = Some("flat".into());
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id.clone()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");

        // Move scope to product with no product_id: refused.
        let mut body = coupon_body();
        body.scope = Some("product".into());
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id.clone()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");

        // Nonexistent product target: refused.
        let mut body = coupon_body();
        body.scope = Some("product".into());
        body.product_id = Some("nope".into());
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id.clone()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");

        // Unparsable expiry: refused instead of silently dead.
        let mut body = coupon_body();
        body.expires_at = Some("next friday".into());
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id.clone()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");

        // A valid patch still works.
        let mut body = coupon_body();
        body.percent = Some(15);
        let out = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path(id),
            None,
            Json(body),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["percent"], 15);
    }

    #[tokio::test]
    async fn overview_pending_includes_affiliate_kyc_and_withdrawals() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_user(&state.pool, "affuser1", "buyer").await;
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
             VALUES ('aff1', 'affuser1', 'Aff', 'aff@example.com', 'Influencer', 'NK-AF-ONE', 'approved')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_kyc \
                (affiliate_id, full_name, nid_number, phone, payment_kind, payment_account, status) \
             VALUES ('aff1', 'Aff One', '1234567890123', '01712345678', 'bkash', '01712345678', 'pending')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_withdrawals (id, affiliate_id, amount_taka, status) \
             VALUES ('awd1', 'aff1', 600, 'pending')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let out = overview(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(DaysQuery { days: Some(7) }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["pending"]["affiliate_kyc_pending"], 1);
        assert_eq!(out.0.data["pending"]["affiliate_withdrawals_pending"], 1);
    }

    #[tokio::test]
    async fn seller_management_group_overview_health_ranking_profile_rules() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let q = |search: Option<&str>| ListQuery {
            q: search.map(str::to_string),
            status: None,
            role: None,
            category: None,
            store_id: None,
            action: None,
            kyc: None,
            tier: None,
            from: None,
            to: None,
            sort: None,
            dir: None,
            page: 1,
            per_page: 20,
        };
        // Search by owner email (previously returned nothing).
        let list = list_stores(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(q(Some("seller1@example.com"))),
        )
        .await
        .unwrap();
        assert_eq!(list.0.items.len(), 1);
        assert_eq!(list.0.items[0]["name"], "Store One");
        let overview = seller_overview(State(state.clone()), auth("admin1", "admin"))
            .await
            .unwrap();
        assert_eq!(overview.0.data["total_sellers"], 1);
        assert_eq!(overview.0.data["top_sellers"][0]["sales"], 1060);
        let health = seller_health(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(q(None)),
        )
        .await
        .unwrap();
        assert_eq!(health.0.items[0]["orders"], 1);
        assert_eq!(health.0.items[0]["health"], "good");
        let ranking = seller_ranking(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(q(None)),
        )
        .await
        .unwrap();
        assert_eq!(ranking.0.items[0]["rank"], 1);
        let profile = seller_profile(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("store1".into()),
        )
        .await
        .unwrap();
        assert_eq!(profile.0.data["products"].as_array().unwrap().len(), 1);
        assert_eq!(profile.0.data["orders"].as_array().unwrap().len(), 1);
        // seed_store_product_order seeds an approved KYC row
        // (product-approve KYC gate), so the profile shows it.
        assert_eq!(profile.0.data["kyc"]["status"], "approved");
        // Bulk warning records a strike + audit row.
        let warned = bulk_store_warning(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(BulkWarningBody {
                ids: vec!["store1".into(), "nope".into()],
                reason: Some("late shipping".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(warned.0.data["warned_count"], 1);
        assert_eq!(warned.0.data["missing"][0], "nope");
        // Commission rule: create, duplicate conflicts, list shows it.
        let body = || SellerCommissionRuleBody {
            scope: "seller".into(),
            scope_id: "store1".into(),
            rate_percent: 2.0,
            status: None,
            note: None,
            reason: None,
        };
        let (status, rule) = create_seller_commission_rule(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body()),
        )
        .await
        .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(rule.0.data["rate_percent"], 2.0);
        let err = create_seller_commission_rule(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body()),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let rules = list_seller_commission_rules(State(state.clone()), auth("admin1", "admin"))
            .await
            .unwrap();
        assert_eq!(rules.0.data["items"].as_array().unwrap().len(), 1);
        // Seller rule now drives the store commission figure: 2% of 1000.
        let list = list_stores(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(q(None)),
        )
        .await
        .unwrap();
        assert_eq!(list.0.items[0]["commission"], 20);
        assert_eq!(list.0.items[0]["commission_rate_percent"], 2.0);
    }

    #[tokio::test]
    async fn role_patch_writes_admin_override_and_seller_gate() {
        // P1-11: promotion writes `granted`, demotion writes
        // `revoked` + deletes the user_roles admin row, so social
        // login can neither resurrect a demoted admin nor dead-end
        // a promoted one. P1-15: unverified email cannot be
        // patched into the money-earning seller role.
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_user(&state.pool, "admin2", "admin").await;
        seed_user(&state.pool, "buyer1", "buyer").await;
        let role_body = |role: &str| RoleBody {
            role: role.into(),
            reason: Some("test".into()),
        };
        // Promote buyer -> admin: granted override + portal rows.
        let out = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("buyer1".into()),
            None,
            Json(role_body("admin")),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["admin_override"], "granted");
        let mut conn = state.pool.acquire().await.unwrap();
        assert_eq!(
            admin_override_state_conn(&mut conn, "buyer1@example.com")
                .await
                .unwrap()
                .as_deref(),
            Some("granted")
        );
        drop(conn);
        // Demote admin2 -> buyer: revoked override, admin portal
        // row deleted.
        let out = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("admin2".into()),
            None,
            Json(role_body("buyer")),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["admin_override"], "revoked");
        let mut conn = state.pool.acquire().await.unwrap();
        assert_eq!(
            admin_override_state_conn(&mut conn, "admin2@example.com")
                .await
                .unwrap()
                .as_deref(),
            Some("revoked")
        );
        drop(conn);
        let admin_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_roles WHERE user_id = 'admin2' AND role = 'admin'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(admin_rows, 0);
        // Legacy promoted admin repair: admin1 has no override;
        // admin -> admin patch writes `granted` instead of 409.
        let out = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("admin1".into()),
            None,
            Json(role_body("admin")),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["admin_override"], "granted");
        // Seller gate: explicitly unverified buyer cannot activate.
        // seed_user seeds a VERIFIED row and
        // set_email_verification_conn(false) never downgrades a
        // verified row (by design), so flip the row directly to
        // the explicit-unverified state (verified_at NULL).
        seed_user(&state.pool, "buyer2", "buyer").await;
        sqlx::query(
            "UPDATE user_email_verification SET verified_at = NULL, \
             method = 'password_unverified' WHERE user_id = 'buyer2'",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let err = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("buyer2".into()),
            None,
            Json(role_body("seller")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = 'buyer2'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(role, "buyer");
    }

    #[tokio::test]
    async fn aff_prefix_reserved_admin_coupon_create_and_patch() {
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        let mut body = coupon_body();
        body.code = Some("aff-sale".into());
        body.kind = Some("percent".into());
        body.percent = Some(100);
        body.scope = Some("store".into());
        body.store_id = Some("store1".into());
        body.active = Some(true);
        let err = create_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Synced AFF row: percent/cap patch refused, deactivate ok,
        // rename into AFF- refused.
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, off, \
             min_spend, scope, max_discount, active, is_select) \
             VALUES ('c-aff', 'store1', 'AFF-ABC-STOREONE-1234', 'percent', 5, 0, 0, \
                     'store', 200, 1, 0), \
                    ('c-plain', 'store1', 'PLAIN5', 'percent', 5, 0, 0, 'store', 200, 1, 0)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let mut body = coupon_body();
        body.percent = Some(100);
        body.max_discount = Some(100000);
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("c-aff".into()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let mut body = coupon_body();
        body.active = Some(false);
        let out = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("c-aff".into()),
            None,
            Json(body),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["active"], false);
        let mut body = coupon_body();
        body.code = Some("AFF-NEW".into());
        let err = patch_coupon(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("c-plain".into()),
            None,
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
    }

    #[tokio::test]
    async fn withdrawal_shows_audit_snapshot_not_current_store_account() {
        // P1-6 legacy path: no 050 column value, wave-1 audit
        // snapshot present, store account since changed.
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_store_product_order(&state.pool).await;
        sqlx::query(
            "INSERT INTO seller_withdrawals \
             (id, store_id, user_id, amount, method, status, reference) \
             VALUES ('wd-snap', 'store1', 'seller1', 100, 'bKash', 'pending', 'WD-S')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO admin_audit_log \
             (id, actor_user_id, action, target_type, target_id, after_status) \
             VALUES ('a1', 'seller1', 'seller_withdrawal_request', \
                     'seller_withdrawal', 'wd-snap', \
                     '{\"method\":\"bKash\",\"account\":\"01712345678\",\"amount\":100}')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET payout_account = '01999999999' WHERE id = 'store1'")
            .execute(&state.pool)
            .await
            .unwrap();
        let list = list_withdrawals(
            State(state.clone()),
            auth("admin1", "admin"),
            Query(ListQuery {
                q: None,
                status: None,
                role: None,
                category: None,
                store_id: None,
                action: None,
                kyc: None,
                tier: None,
                from: None,
                to: None,
                sort: None,
                dir: None,
                page: 1,
                per_page: 20,
            }),
        )
        .await
        .unwrap();
        assert_eq!(list.0.items[0]["payout_account"], "01712345678");
        assert_eq!(list.0.items[0]["payout_account_source"], "snapshot");
    }

    #[tokio::test]
    async fn unverified_admin_promotion_and_product_kyc_gates() {
        // Scan (Admin): unverified-email admin promotion blocked;
        // product approve requires seller KYC 'approved' (the
        // seller-approval override still lands at 'approved', so
        // override-approved sellers pass).
        let (state, _dir) = test_state().await;
        seed_user(&state.pool, "admin1", "admin").await;
        seed_user(&state.pool, "buyer9", "buyer").await;
        sqlx::query(
            "UPDATE user_email_verification SET verified_at = NULL \
             WHERE user_id = 'buyer9'",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let err = patch_user_role(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("buyer9".into()),
            None,
            Json(RoleBody {
                role: "admin".into(),
                reason: Some("promote".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = 'buyer9'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(role, "buyer");

        seed_store_product_order(&state.pool).await;
        sqlx::query("UPDATE seller_kyc SET status = 'pending' WHERE store_id = 'store1'")
            .execute(&state.pool)
            .await
            .unwrap();
        let err = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "active".into(),
                reason: Some("looks fine".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        sqlx::query("UPDATE seller_kyc SET status = 'approved' WHERE store_id = 'store1'")
            .execute(&state.pool)
            .await
            .unwrap();
        let out = patch_product_status(
            State(state.clone()),
            auth("admin1", "admin"),
            Path("prod1".into()),
            None,
            Json(StatusBody {
                status: "active".into(),
                reason: Some("kyc approved".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["status"], "active");
    }
}
