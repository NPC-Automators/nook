//! Cart routes (W4 slice) — per-user cart, plus shared cart/coupon/coins
//! helpers used by the checkout handlers in `orders.rs`.
//!
//! Mount: `Router` returned by [`router()`] carries full paths under
//! `/api/v1/cart` — mount it directly (no extra prefix).
//!
//! Money is integer taka. Qty is clamped to `min(99, max_per_shopper,
//! stock)` on every write (scan bug #7); a line whose product is out of
//! stock cannot be added (400).

use axum::extract::{Path, State};
use axum::routing::{get, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::pricing::{
    clamp_qty, coupon_expired, effective_unit_price, subtotal, Coupon, CouponKind, CouponScope,
    PricedLine, MAX_QTY,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/cart",
            get(get_cart).post(add_to_cart).delete(clear_cart),
        )
        .route(
            "/api/v1/cart/:product_id",
            put(update_cart_item).delete(delete_cart_item),
        )
}

// ---------------------------------------------------------------------------
// Shared DB shapes / helpers (pub(crate) — used by orders.rs checkout)
// ---------------------------------------------------------------------------

/// One cart line joined to its product, variant and store.
#[derive(Debug, Clone)]
pub struct CartLineRow {
    pub product_id: String,
    pub store_id: String,
    pub store_name: String,
    pub product_name: String,
    pub image_path: Option<String>,
    pub variant_id: Option<String>,
    pub variant_name: Option<String>,
    pub price_delta: i64,
    pub qty: i64,
    pub price: i64,
    pub bundle_qty: Option<i64>,
    pub bundle_unit: Option<i64>,
    pub stock: i64,
    pub variant_stock: Option<i64>,
    pub max_per_shopper: Option<i64>,
    pub free_shipping: bool,
    pub choice: bool,
}

impl CartLineRow {
    /// Stock that limits this line: when a variant is chosen, the
    /// SMALLER of the variant's stock and the shared product stock
    /// (backend phase, audit P2-1) — variants draw from the same pool
    /// as the product, so the cart must never promise more than the
    /// product itself has; else the product's stock.
    pub fn available_stock(&self) -> i64 {
        self.variant_stock
            .map(|v| v.min(self.stock))
            .unwrap_or(self.stock)
    }

    /// Unit price actually charged: bundle-aware base price, plus the
    /// variant's price delta on top (a bundle unit is the base product's
    /// price; the variant delta still applies).
    pub fn unit_price(&self) -> i64 {
        effective_unit_price(self.price, self.bundle_qty, self.bundle_unit, self.qty)
            + self.price_delta
    }

    pub fn line_total(&self) -> i64 {
        self.unit_price() * self.qty
    }

    pub fn priced_line(&self) -> PricedLine {
        PricedLine {
            product_id: self.product_id.clone(),
            store_id: self.store_id.clone(),
            line_total: self.line_total(),
        }
    }
}

/// A cart line whose product can no longer be bought (B3-19): the
/// product was deleted / drafted, or its store vanished. Surfaced
/// explicitly in `GET /cart` instead of silently dropping the line.
#[derive(Debug, Clone, Serialize)]
pub struct UnavailableLine {
    pub product_id: String,
    pub variant_id: Option<String>,
    pub qty: i64,
    pub reason: String,
}

/// Load the user's cart lines with product/variant/store data.
/// Generic over the executor so checkout can run it inside its transaction.
///
/// Only sellable lines are returned: products with `deleted = 1` or
/// `status != 'active'` are filtered out here (B3-07) and reported via
/// [`load_cart_lines_with_unavailable`] instead of being silently dropped
/// (B3-19). Checkout rejects when any line is unavailable; preview and
/// cart GET just filter them.
pub(crate) async fn load_cart_lines<'e, E>(executor: E, user_id: &str) -> Result<Vec<CartLineRow>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let (lines, _) = load_cart_lines_with_unavailable(executor, user_id).await?;
    Ok(lines)
}

pub(crate) async fn load_cart_lines_with_unavailable<'e, E>(
    executor: E,
    user_id: &str,
) -> Result<(Vec<CartLineRow>, Vec<UnavailableLine>)>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let rows = sqlx::query(
        "SELECT c.product_id, c.variant_id, c.qty,
                p.store_id, s.name AS store_name, p.name AS product_name,
                p.image_path, p.price, p.bundle_qty, p.bundle_unit,
                p.stock, p.max_per_shopper, p.free_shipping, p.choice,
                p.deleted, p.status,
                v.name AS variant_name, v.price_delta, v.stock AS variant_stock
         FROM carts c
         LEFT JOIN products p ON p.id = c.product_id
         LEFT JOIN stores s ON s.id = p.store_id
         LEFT JOIN product_variants v ON v.id = c.variant_id
         WHERE c.user_id = ?
         ORDER BY s.name, p.name",
    )
    .bind(user_id)
    .fetch_all(executor)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    let mut unavailable = Vec::new();
    for r in rows {
        let product_id: String = r.try_get("product_id")?;
        let variant_id: Option<String> = r.try_get("variant_id")?;
        let qty: i64 = r.try_get("qty")?;
        let store_id: Option<String> = r.try_get("store_id")?;
        let deleted: Option<i64> = r.try_get("deleted")?;
        let status: Option<String> = r.try_get("status")?;
        let reason = if store_id.is_none() {
            Some("product no longer exists".to_string())
        } else if deleted.unwrap_or(0) != 0 {
            Some("product was removed by the seller".to_string())
        } else if status.as_deref() != Some("active") {
            Some("product is no longer available".to_string())
        } else {
            None
        };
        if let Some(reason) = reason {
            unavailable.push(UnavailableLine {
                product_id,
                variant_id,
                qty,
                reason,
            });
            continue;
        }
        out.push(CartLineRow {
            product_id,
            store_id: store_id.unwrap_or_default(),
            store_name: r
                .try_get::<Option<String>, _>("store_name")?
                .unwrap_or_default(),
            product_name: r
                .try_get::<Option<String>, _>("product_name")?
                .unwrap_or_default(),
            image_path: r.try_get("image_path")?,
            variant_id,
            variant_name: r.try_get("variant_name")?,
            price_delta: r.try_get::<Option<i64>, _>("price_delta")?.unwrap_or(0),
            qty,
            price: r.try_get("price")?,
            bundle_qty: r.try_get("bundle_qty")?,
            bundle_unit: r.try_get("bundle_unit")?,
            stock: r.try_get("stock")?,
            variant_stock: r.try_get("variant_stock")?,
            max_per_shopper: r.try_get("max_per_shopper")?,
            free_shipping: r.try_get::<Option<i64>, _>("free_shipping")?.unwrap_or(0) != 0,
            choice: r.try_get::<Option<i64>, _>("choice")?.unwrap_or(0) != 0,
        });
    }
    Ok((out, unavailable))
}

/// Current SPENDABLE coins balance = sum of the user's `coins_ledger`
/// deltas, excluding expired earnings (migration 007).
///
/// A row counts when it is a spend/refund (delta <= 0 rows are spends;
/// positive refund rows are non-expiring restorations) or when it is
/// an earning that has not expired: `expires_at IS NULL` (grandfathered
/// pre-007 earnings, which carry no expiry) or still in the future.
/// Expired positive earnings are simply not spendable — they are never
/// deleted, so the ledger stays a complete audit trail.
/// Shared by checkout, cancel-refunds and the coins wallet.
///
/// Returns `sqlx::Error` (not `ApiError`) on purpose: callers in
/// `sqlx::Error`-typed transaction helpers (`do_check_in_once`,
/// `do_exchange_once`) use it with `?` directly, and callers in
/// `ApiError`-typed handlers convert via the blanket `From` impl.
pub(crate) async fn coins_balance<'e, E>(
    executor: E,
    user_id: &str,
) -> std::result::Result<i64, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let bal: Option<i64> = sqlx::query_scalar(
        "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger WHERE user_id = ? \
         AND (delta <= 0 OR expires_at IS NULL OR expires_at > datetime('now'))",
    )
    .bind(user_id)
    .fetch_one(executor)
    .await?;
    Ok(bal.unwrap_or(0))
}

/// Coins earned but now expired (positive deltas whose `expires_at` is
/// past). Reported by `GET /coins` for transparency; these coins are
/// already excluded from [`coins_balance`]. `sqlx::Error` return type
/// for the same reason as [`coins_balance`].
pub(crate) async fn expired_coins<'e, E>(
    executor: E,
    user_id: &str,
) -> std::result::Result<i64, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let expired: Option<i64> = sqlx::query_scalar(
        "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger WHERE user_id = ? \
         AND delta > 0 AND expires_at IS NOT NULL AND expires_at <= datetime('now')",
    )
    .bind(user_id)
    .fetch_one(executor)
    .await?;
    Ok(expired.unwrap_or(0))
}

/// Owners of user-bound coupons (migration 007 `user_coupons`): maps
/// coupon_id -> owning user_id for the given coupon ids. A coupon with
/// no row here is a public coupon any user may redeem (once); a coupon
/// WITH a row may only be used by its owner — checkout and validate
/// treat it as unknown for everyone else.
pub(crate) async fn coupon_owners<'e, E>(
    executor: E,
    coupon_ids: &[String],
) -> Result<std::collections::HashMap<String, String>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    use std::collections::HashMap;
    if coupon_ids.is_empty() {
        return Ok(HashMap::new());
    }
    let mut qb =
        sqlx::QueryBuilder::new("SELECT coupon_id, user_id FROM user_coupons WHERE coupon_id IN (");
    {
        let mut separated = qb.separated(", ");
        for id in coupon_ids {
            separated.push_bind(id);
        }
    }
    qb.push(")");
    let rows = qb.build().fetch_all(executor).await?;
    let mut out = HashMap::new();
    for r in &rows {
        let coupon_id: String = r.try_get("coupon_id")?;
        let user_id: String = r.try_get("user_id")?;
        out.insert(coupon_id, user_id);
    }
    Ok(out)
}

/// A coupon row from `product_coupons` (only active, unexpired ones are
/// returned by [`fetch_coupons`]).
#[derive(Debug, Clone)]
pub(crate) struct DbCoupon {
    pub id: String,
    pub coupon: Coupon,
}

/// Normalise a promo code the way the frontend does: trim + uppercase.
pub(crate) fn normalize_code(code: &str) -> String {
    code.trim().to_ascii_uppercase()
}

/// Fetch coupons by code (normalised). Returns them in request order;
/// unknown, inactive or expired codes are silently absent — callers must
/// check the count and reject unknown codes with a 400.
/// Single query (via QueryBuilder) so the executor is used once — this
/// lets checkout pass `&mut *tx`.
pub(crate) async fn fetch_coupons<'e, E>(executor: E, codes: &[String]) -> Result<Vec<DbCoupon>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    if codes.is_empty() {
        return Ok(vec![]);
    }
    let mut qb = sqlx::QueryBuilder::new(
        "SELECT id, code, kind, percent, off, min_spend, scope, max_discount,
                product_id, store_id, expires_at, active, is_select
         FROM product_coupons WHERE code IN (",
    );
    {
        let mut separated = qb.separated(", ");
        for code in codes {
            separated.push_bind(code);
        }
    }
    qb.push(")");
    let rows = qb.build().fetch_all(executor).await?;
    // Restore request order; drop inactive / expired rows.
    let mut out = Vec::with_capacity(codes.len());
    for code in codes {
        let Some(r) = rows.iter().find(|r| {
            r.try_get::<String, _>("code")
                .map(|c| c == *code)
                .unwrap_or(false)
        }) else {
            continue;
        };
        if r.try_get::<i64, _>("active")? == 0 {
            continue;
        }
        if let Some(exp) = r.try_get::<Option<String>, _>("expires_at")? {
            // Shared parser (pricing::coupon_expired, B5-02): unparsable
            // expiry fails CLOSED, so checkout and validate agree.
            if coupon_expired(Some(exp.as_str())) {
                continue;
            }
        }
        out.push(DbCoupon {
            id: r.try_get("id")?,
            coupon: Coupon {
                code: r.try_get("code")?,
                kind: CouponKind::parse(&r.try_get::<String, _>("kind")?),
                percent: r.try_get("percent")?,
                off: r.try_get("off")?,
                min_spend: r.try_get("min_spend")?,
                scope: CouponScope::parse(&r.try_get::<String, _>("scope")?),
                max_discount: r.try_get("max_discount")?,
                product_id: r.try_get("product_id")?,
                store_id: r.try_get("store_id")?,
                is_select: r.try_get::<i64, _>("is_select")? != 0,
            },
        });
    }
    Ok(out)
}

/// (Removed: coupon expiry now uses the shared `pricing::coupon_expired`
/// parser — B5-02. The old local parser treated unparsable expiries as
/// never-expiring, which validate rejected but checkout honoured.)

// ---------------------------------------------------------------------------
// Response shapes
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct CartLineResponse {
    pub product_id: String,
    pub product_name: String,
    pub image_path: Option<String>,
    pub variant_id: Option<String>,
    pub variant_name: Option<String>,
    pub qty: i64,
    pub unit_price: i64,
    pub line_total: i64,
    pub stock: i64,
    pub max_per_shopper: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct CartStoreGroup {
    pub store_id: String,
    pub store_name: String,
    pub lines: Vec<CartLineResponse>,
    pub store_subtotal: i64,
}

#[derive(Debug, Serialize)]
pub struct CartResponse {
    pub stores: Vec<CartStoreGroup>,
    pub subtotal: i64,
    pub item_count: i64,
    /// Lines that could not be priced because their product was removed
    /// or drafted (B3-19). They are NOT in `stores`; the buyer sees why
    /// an item vanished instead of it silently disappearing.
    #[serde(default)]
    pub unavailable: Vec<UnavailableLine>,
    /// FIX2-B1 (L2-D N2): the quantity the shopper asked for, present
    /// ONLY when this write clamped it down (stock cap, per-shopper
    /// cap, or the 99 hard cap) — so the UI can say the quantity was
    /// reduced instead of silently serving fewer items. Omitted when
    /// nothing was clamped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub clamped_from: Option<i64>,
    /// Human-readable form of the clamp above; same presence rule.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notice: Option<String>,
}

/// A clamp applied by one cart write: the requested line quantity and
/// the notice explaining the reduction.
#[derive(Debug, Clone)]
struct ClampNotice {
    clamped_from: i64,
    notice: String,
}

/// Describe a clamp, or `None` when the requested quantity survived
/// intact. `requested` is the line quantity before clamping (existing
/// line + newly requested, for an add; the new quantity, for an
/// update); `clamped` is the quantity actually stored.
fn clamp_notice(
    requested: i64,
    clamped: i64,
    max_per_shopper: Option<i64>,
    stock: i64,
) -> Option<ClampNotice> {
    if clamped >= requested {
        return None;
    }
    let per_shopper_cap = max_per_shopper.map(|m| m.min(MAX_QTY)).unwrap_or(MAX_QTY);
    let notice = if stock <= per_shopper_cap {
        format!("Only {clamped} in stock — quantity reduced from {requested} to {clamped}.")
    } else if per_shopper_cap < MAX_QTY {
        format!(
            "Limited to {per_shopper_cap} per shopper — quantity reduced from {requested} to {clamped}."
        )
    } else {
        format!("Limited to {MAX_QTY} per order — quantity reduced from {requested} to {clamped}.")
    };
    Some(ClampNotice {
        clamped_from: requested,
        notice,
    })
}

fn cart_response(lines: &[CartLineRow]) -> CartResponse {
    cart_response_with_unavailable(lines, vec![], None)
}

fn cart_response_with_unavailable(
    lines: &[CartLineRow],
    unavailable: Vec<UnavailableLine>,
    clamp: Option<ClampNotice>,
) -> CartResponse {
    let mut groups: Vec<CartStoreGroup> = Vec::new();
    for line in lines {
        let resp = CartLineResponse {
            product_id: line.product_id.clone(),
            product_name: line.product_name.clone(),
            image_path: line.image_path.clone(),
            variant_id: line.variant_id.clone(),
            variant_name: line.variant_name.clone(),
            qty: line.qty,
            unit_price: line.unit_price(),
            line_total: line.line_total(),
            stock: line.available_stock(),
            max_per_shopper: line.max_per_shopper,
        };
        match groups.iter_mut().find(|g| g.store_id == line.store_id) {
            Some(g) => {
                g.store_subtotal += resp.line_total;
                g.lines.push(resp);
            }
            None => {
                let lt = resp.line_total;
                groups.push(CartStoreGroup {
                    store_id: line.store_id.clone(),
                    store_name: line.store_name.clone(),
                    lines: vec![resp],
                    store_subtotal: lt,
                })
            }
        }
    }
    let priced: Vec<PricedLine> = lines.iter().map(|l| l.priced_line()).collect();
    let (clamped_from, notice) = match clamp {
        Some(c) => (Some(c.clamped_from), Some(c.notice)),
        None => (None, None),
    };
    CartResponse {
        stores: groups,
        subtotal: subtotal(&priced),
        item_count: lines.iter().map(|l| l.qty).sum(),
        unavailable,
        clamped_from,
        notice,
    }
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

async fn get_cart(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<CartResponse>>> {
    let (lines, unavailable) = load_cart_lines_with_unavailable(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response_with_unavailable(
        &lines,
        unavailable,
        None,
    ))))
}

#[derive(Debug, Deserialize)]
struct AddToCartBody {
    product_id: String,
    variant_id: Option<String>,
    qty: Option<i64>,
}

async fn add_to_cart(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<AddToCartBody>,
) -> Result<Json<ApiResponse<CartResponse>>> {
    let requested = body.qty.unwrap_or(1);
    if requested <= 0 {
        return Err(ApiError::BadRequest("qty must be at least 1".into()));
    }
    // B3-23: the whole read-modify-write runs in one transaction so
    // concurrent adds of the same product cannot lost-update or hit a
    // PK violation. B3-07: deleted / draft products are rejected here.
    let mut tx = state.pool.begin().await?;
    // Product must exist and be sellable; variant (if given) must belong to it.
    let product = sqlx::query(
        "SELECT price, stock, max_per_shopper FROM products
         WHERE id = ? AND deleted = 0 AND status = 'active'",
    )
    .bind(&body.product_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| {
        ApiError::NotFound(format!(
            "product {} not found or no longer available",
            body.product_id
        ))
    })?;
    let (stock, max_per_shopper): (i64, Option<i64>) = (
        product.try_get("stock")?,
        product.try_get("max_per_shopper")?,
    );
    let mut avail_stock = stock;
    if let Some(variant_id) = &body.variant_id {
        let variant =
            sqlx::query("SELECT stock FROM product_variants WHERE id = ? AND product_id = ?")
                .bind(variant_id)
                .bind(&body.product_id)
                .fetch_optional(&mut *tx)
                .await?
                .ok_or_else(|| {
                    ApiError::BadRequest(format!(
                        "variant {variant_id} does not belong to this product"
                    ))
                })?;
        // Backend phase, audit P2-1: a variant line is limited by the
        // SMALLER of the variant stock and the shared product stock —
        // the variant used to override the product stock entirely, so
        // the cart promised units checkout could never fulfil.
        let variant_stock: i64 = variant.try_get("stock")?;
        avail_stock = variant_stock.min(stock);
    }
    // Merge with the existing line, then clamp (scan bug #7).
    // NOTE: `variant_id` is nullable, and SQLite treats NULLs as distinct
    // in a PK, so upsert-by-conflict is unreliable here — select first.
    let existing: Option<i64> = if let Some(variant_id) = &body.variant_id {
        sqlx::query_scalar(
            "SELECT qty FROM carts WHERE user_id = ? AND product_id = ? AND variant_id = ?",
        )
        .bind(&auth.user_id)
        .bind(&body.product_id)
        .bind(variant_id)
        .fetch_optional(&mut *tx)
        .await?
    } else {
        sqlx::query_scalar(
            "SELECT qty FROM carts WHERE user_id = ? AND product_id = ? AND variant_id IS NULL",
        )
        .bind(&auth.user_id)
        .bind(&body.product_id)
        .fetch_optional(&mut *tx)
        .await?
    };
    let merged = clamp_qty(
        existing.unwrap_or(0) + requested,
        max_per_shopper,
        avail_stock,
    );
    if merged <= 0 {
        return Err(ApiError::BadRequest("this item is out of stock".into()));
    }
    // FIX2-B1 (L2-D N2): when the merge was clamped down, say so —
    // the response carries the requested line quantity + a notice.
    let clamp = clamp_notice(
        existing.unwrap_or(0) + requested,
        merged,
        max_per_shopper,
        avail_stock,
    );
    if existing.is_some() {
        if let Some(variant_id) = &body.variant_id {
            sqlx::query(
                "UPDATE carts SET qty = ? WHERE user_id = ? AND product_id = ? AND variant_id = ?",
            )
            .bind(merged)
            .bind(&auth.user_id)
            .bind(&body.product_id)
            .bind(variant_id)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE carts SET qty = ? WHERE user_id = ? AND product_id = ? AND variant_id IS NULL",
            )
            .bind(merged)
            .bind(&auth.user_id)
            .bind(&body.product_id)
            .execute(&mut *tx)
            .await?;
        }
    } else {
        sqlx::query("INSERT INTO carts (user_id, product_id, variant_id, qty) VALUES (?, ?, ?, ?)")
            .bind(&auth.user_id)
            .bind(&body.product_id)
            .bind(&body.variant_id)
            .bind(merged)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response_with_unavailable(
        &lines,
        vec![],
        clamp,
    ))))
}

#[derive(Debug, Deserialize)]
struct UpdateCartBody {
    qty: i64,
    variant_id: Option<String>,
}

/// Find a cart line's current qty + product caps, or 404.
/// Takes the caller's transaction so the update can run atomically (B3-23).
async fn find_cart_line(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<(i64, i64, Option<i64>)> {
    let row = if let Some(v) = variant_id {
        sqlx::query(
            "SELECT c.qty, p.stock, p.max_per_shopper
             FROM carts c JOIN products p ON p.id = c.product_id
             WHERE c.user_id = ? AND c.product_id = ? AND c.variant_id = ?",
        )
        .bind(user_id)
        .bind(product_id)
        .bind(v)
        .fetch_optional(&mut **tx)
        .await?
    } else {
        sqlx::query(
            "SELECT c.qty, p.stock, p.max_per_shopper
             FROM carts c JOIN products p ON p.id = c.product_id
             WHERE c.user_id = ? AND c.product_id = ? AND c.variant_id IS NULL",
        )
        .bind(user_id)
        .bind(product_id)
        .fetch_optional(&mut **tx)
        .await?
    };
    let Some(r) = row else {
        return Err(ApiError::NotFound("cart line not found".into()));
    };
    // Variant stock caps — but never above the shared product stock
    // (backend phase, audit P2-1): the clamp is min(variant, product).
    let product_stock: i64 = r.try_get("stock")?;
    let stock: i64 = if let Some(v) = variant_id {
        let vrow = sqlx::query("SELECT stock FROM product_variants WHERE id = ?")
            .bind(v)
            .fetch_optional(&mut **tx)
            .await?;
        match vrow {
            Some(vr) => {
                let variant_stock: i64 = vr.try_get("stock")?;
                variant_stock.min(product_stock)
            }
            None => product_stock,
        }
    } else {
        product_stock
    };
    Ok((r.try_get("qty")?, stock, r.try_get("max_per_shopper")?))
}

async fn delete_line(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<()> {
    if let Some(v) = variant_id {
        sqlx::query("DELETE FROM carts WHERE user_id = ? AND product_id = ? AND variant_id = ?")
            .bind(user_id)
            .bind(product_id)
            .bind(v)
            .execute(&mut **tx)
            .await?;
    } else {
        sqlx::query(
            "DELETE FROM carts WHERE user_id = ? AND product_id = ? AND variant_id IS NULL",
        )
        .bind(user_id)
        .bind(product_id)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn update_cart_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(product_id): Path<String>,
    Json(body): Json<UpdateCartBody>,
) -> Result<Json<ApiResponse<CartResponse>>> {
    // B3-23: read + write inside one transaction.
    let mut tx = state.pool.begin().await?;
    let (_current, stock, max_per_shopper) = find_cart_line(
        &mut tx,
        &auth.user_id,
        &product_id,
        body.variant_id.as_deref(),
    )
    .await?;
    // FIX2-B1 (L2-D N2): same clamp notice as the add path; a qty-0
    // delete carries no clamp.
    let mut clamp = None;
    if body.qty <= 0 {
        // qty 0 removes the line.
        delete_line(
            &mut tx,
            &auth.user_id,
            &product_id,
            body.variant_id.as_deref(),
        )
        .await?;
    } else {
        let clamped = clamp_qty(body.qty, max_per_shopper, stock);
        if clamped <= 0 {
            return Err(ApiError::BadRequest("this item is out of stock".into()));
        }
        clamp = clamp_notice(body.qty, clamped, max_per_shopper, stock);
        if let Some(v) = &body.variant_id {
            sqlx::query(
                "UPDATE carts SET qty = ? WHERE user_id = ? AND product_id = ? AND variant_id = ?",
            )
            .bind(clamped)
            .bind(&auth.user_id)
            .bind(&product_id)
            .bind(v)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE carts SET qty = ? WHERE user_id = ? AND product_id = ? AND variant_id IS NULL",
            )
            .bind(clamped)
            .bind(&auth.user_id)
            .bind(&product_id)
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response_with_unavailable(
        &lines,
        vec![],
        clamp,
    ))))
}

#[derive(Debug, Clone, Deserialize)]
struct DeleteCartQuery {
    variant_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct DeleteCartBody {
    variant_id: Option<String>,
}

async fn delete_cart_item(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(product_id): Path<String>,
    axum::extract::Query(q): axum::extract::Query<DeleteCartQuery>,
    body: Option<Json<DeleteCartBody>>,
) -> Result<Json<ApiResponse<CartResponse>>> {
    // Loop 12 P3: the variant may arrive as `?variant_id=` (the UI
    // path, `removeFromCart`) or as a JSON body — a raw DELETE without
    // either used to 404 on variant lines because only the no-variant
    // line was looked up. With a variant named, that line goes; with
    // neither, every line of the product goes (bare DELETE means
    // "remove this product"), and only a product with no cart lines
    // at all 404s.
    let variant_id = body.and_then(|Json(b)| b.variant_id).or(q.variant_id);
    let mut tx = state.pool.begin().await?;
    match variant_id.as_deref() {
        Some(v) => {
            let _ = find_cart_line(&mut tx, &auth.user_id, &product_id, Some(v)).await?;
            delete_line(&mut tx, &auth.user_id, &product_id, Some(v)).await?;
        }
        None => {
            let n: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM carts WHERE user_id = ? AND product_id = ?",
            )
            .bind(&auth.user_id)
            .bind(&product_id)
            .fetch_one(&mut *tx)
            .await?;
            if n == 0 {
                return Err(ApiError::NotFound("cart line not found".into()));
            }
            sqlx::query("DELETE FROM carts WHERE user_id = ? AND product_id = ?")
                .bind(&auth.user_id)
                .bind(&product_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response(&lines))))
}

async fn clear_cart(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<CartResponse>>> {
    sqlx::query("DELETE FROM carts WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(CartResponse {
        stores: vec![],
        subtotal: 0,
        item_count: 0,
        unavailable: vec![],
        clamped_from: None,
        notice: None,
    })))
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite only — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;
    use sqlx::SqlitePool;
    use uuid::Uuid;

    async fn test_pool() -> SqlitePool {
        let dir = std::env::temp_dir().join(format!("nook-cart-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        connect_and_migrate(&url).await.expect("migrations")
    }

    fn test_state(pool: SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    fn buyer() -> AuthUser {
        AuthUser {
            user_id: "00000000-0000-4000-8000-000000000001".to_string(),
            email: "cart-test-buyer@nook.test".to_string(),
            role: "buyer".to_string(),
        }
    }

    async fn seed_shop(pool: &SqlitePool) {
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('00000000-0000-4000-8000-000000000001', 'cart-test-buyer@nook.test', 'x', 'Test Buyer', 'buyer')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, name, slug, type, status) VALUES
             ('urban', 'Urban Thread Co.', 'urban', 'marketplace', 'active')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories (id, name) VALUES ('home', 'Home')")
            .execute(pool)
            .await
            .unwrap();
        // p-stock: stock 89, no per-shopper cap. p-capped: stock 100,
        // max 2 per shopper.
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, max_per_shopper)
             VALUES ('p-stock', 'urban', 'home', 'Stock Widget', 100, 100, 89, NULL),
                    ('p-capped', 'urban', 'home', 'Capped Widget', 100, 100, 100, 2)",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn add_clamped_to_stock_returns_clamped_from_and_notice() {
        // FIX2-B1 (L2-D N2): asking for 95 of a stock-89 item used to
        // silently store 89. The response now says so.
        let pool = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(95),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data.clamped_from, Some(95));
        let notice = resp.data.notice.clone().expect("notice present");
        assert!(
            notice.contains("89"),
            "notice names the stored qty: {notice}"
        );
        assert_eq!(resp.data.stores[0].lines[0].qty, 89);
        // Serialized form carries both fields.
        let v = serde_json::to_value(&resp.data).unwrap();
        assert_eq!(v["clamped_from"], 95);
        assert!(v["notice"].as_str().unwrap().contains("89"));
    }

    #[tokio::test]
    async fn add_variant_line_clamped_to_shared_product_stock() {
        // Backend phase, audit P2-1: a variant with stock 10 on a
        // product with stock 5 used to store qty 8 (variant stock
        // only) and then 409 at checkout. The cart clamps to
        // min(variant, product) = 5.
        let pool = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, max_per_shopper)
             VALUES ('p-shared', 'urban', 'home', 'Shared Stock Widget', 100, 100, 5, NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_variants (id, product_id, name, price_delta, stock)
             VALUES ('v-big', 'p-shared', 'XL', 0, 10)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            Json(AddToCartBody {
                product_id: "p-shared".into(),
                variant_id: Some("v-big".into()),
                qty: Some(8),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data.clamped_from, Some(8));
        assert_eq!(resp.data.stores[0].lines[0].qty, 5);
    }

    #[tokio::test]
    async fn add_unclamped_has_no_clamp_fields() {
        let pool = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(2),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data.clamped_from, None);
        assert_eq!(resp.data.notice, None);
        assert_eq!(resp.data.stores[0].lines[0].qty, 2);
        // Omitted from the JSON entirely when nothing was clamped.
        let v = serde_json::to_value(&resp.data).unwrap();
        assert!(v.get("clamped_from").is_none(), "clamped_from omitted");
        assert!(v.get("notice").is_none(), "notice omitted");
    }

    #[tokio::test]
    async fn add_clamped_by_max_per_shopper_names_the_cap() {
        let pool = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            Json(AddToCartBody {
                product_id: "p-capped".into(),
                variant_id: None,
                qty: Some(5),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data.clamped_from, Some(5));
        let notice = resp.data.notice.clone().expect("notice present");
        assert!(notice.contains("per shopper"), "notice: {notice}");
        assert_eq!(resp.data.stores[0].lines[0].qty, 2);
    }

    #[tokio::test]
    async fn update_clamped_returns_clamped_from() {
        let pool = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool.clone());
        let added = add_to_cart(
            State(state.clone()),
            buyer(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(2),
            }),
        )
        .await
        .unwrap();
        assert_eq!(added.data.clamped_from, None);
        let updated = update_cart_item(
            State(state),
            buyer(),
            Path("p-stock".to_string()),
            Json(UpdateCartBody {
                qty: 200,
                variant_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.clamped_from, Some(200));
        assert!(updated.data.notice.is_some());
        assert_eq!(updated.data.stores[0].lines[0].qty, 89);
    }

    async fn seed_variant_product(pool: &SqlitePool) {
        sqlx::query(
            "INSERT INTO product_variants (id, product_id, name, price_delta, stock) \
             VALUES ('v-m', 'p-stock', 'M', 100, 10), ('v-l', 'p-stock', 'L', 200, 10)",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn delete_variant_line_by_query_body_or_bare_l12_p3() {
        // Loop 12 P3: a raw DELETE /cart/:product_id with no
        // variant_id 404d on variant lines (only the no-variant line
        // was looked up). All three shapes must remove the line; the
        // UI path (query param) keeps working.
        let pool = test_pool().await;
        seed_shop(&pool).await;
        seed_variant_product(&pool).await;
        let state = test_state(pool);
        let no_query = axum::extract::Query(DeleteCartQuery { variant_id: None });
        // 1. Bare DELETE removes the single variant line.
        let _ = add_to_cart(
            State(state.clone()),
            buyer(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: Some("v-m".into()),
                qty: Some(1),
            }),
        )
        .await
        .unwrap();
        let resp = delete_cart_item(
            State(state.clone()),
            buyer(),
            Path("p-stock".to_string()),
            no_query.clone(),
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            resp.data.item_count, 0,
            "bare DELETE removes the variant line"
        );
        // 2. JSON-body variant_id removes only that variant line.
        for vid in ["v-m", "v-l"] {
            let _ = add_to_cart(
                State(state.clone()),
                buyer(),
                Json(AddToCartBody {
                    product_id: "p-stock".into(),
                    variant_id: Some(vid.into()),
                    qty: Some(1),
                }),
            )
            .await
            .unwrap();
        }
        let resp = delete_cart_item(
            State(state.clone()),
            buyer(),
            Path("p-stock".to_string()),
            no_query.clone(),
            Some(Json(DeleteCartBody {
                variant_id: Some("v-m".into()),
            })),
        )
        .await
        .unwrap();
        assert_eq!(
            resp.data.item_count, 1,
            "body variant_id removes only that line"
        );
        assert_eq!(
            resp.data.stores[0].lines[0].variant_id.as_deref(),
            Some("v-l"),
            "the other variant line survives"
        );
        // 3. Query-param variant_id (the UI path) removes the last line.
        let resp = delete_cart_item(
            State(state.clone()),
            buyer(),
            Path("p-stock".to_string()),
            axum::extract::Query(DeleteCartQuery {
                variant_id: Some("v-l".into()),
            }),
            None,
        )
        .await
        .unwrap();
        assert_eq!(resp.data.item_count, 0);
        // 4. Nothing left → 404, not a silent success.
        let err = delete_cart_item(
            State(state.clone()),
            buyer(),
            Path("p-stock".to_string()),
            no_query,
            None,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
    }
}
