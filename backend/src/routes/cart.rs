//! Cart routes (W4 slice) — per-user cart, plus shared cart/coupon/coins
//! helpers used by the checkout handlers in `orders.rs`.
//!
//! Mount: `Router` returned by [`router()`] carries full paths under
//! `/api/v1/cart` — mount it directly (no extra prefix).
//!
//! Money is integer taka. Qty is clamped to `min(99, max_per_shopper,
//! stock)` on every write (scan bug #7); a line whose product is out of
//! stock cannot be added (400).

use axum::extract::{Path, Query, State};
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
use crate::ratelimit::check_cart_write;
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

/// Demo / not-for-sale predicate (hacker batch C): the
/// `products.is_demo` flag (migration 063, backfilled from the
/// demo store/name markers) is authoritative. The name/store
/// markers stay as a fallback so a demo row inserted later by a
/// script that does not set the flag still cannot be bought —
/// the frontend has always treated those markers as display-only.
pub(crate) fn is_not_for_sale(is_demo: bool, product_name: &str, store_slug: &str) -> bool {
    if is_demo {
        return true;
    }
    let name = product_name.to_ascii_lowercase();
    name.contains("[demo")
        || name.contains("not for sale")
        || store_slug == "demo-store"
        || store_slug.starts_with("demo-")
}

/// One cart line joined to its product, variant and store.
#[derive(Debug, Clone)]
pub struct CartLineRow {
    pub product_id: String,
    pub store_id: String,
    /// Store owner, for the checkout self-buy block (wash-order
    /// farm: a seller buying their own store's products).
    pub store_owner_user_id: Option<String>,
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
    // 058 shipping-template inputs (checkout fee calc).
    pub category: Option<String>,
    pub shipping_template_id: Option<String>,
    pub package_weight_g: Option<i64>,
    pub variant_weight_g: Option<i64>,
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
        // Bundle + negative variant delta must never price below
        // zero (buyer scan: bundle unit 100 + delta -150 charged
        // -50/unit, i.e. the store paid the buyer). Saturating add
        // also keeps a corrupt huge delta from overflowing.
        effective_unit_price(self.price, self.bundle_qty, self.bundle_unit, self.qty)
            .saturating_add(self.price_delta)
            .max(0)
    }

    pub fn line_total(&self) -> i64 {
        self.unit_price().saturating_mul(self.qty.max(0))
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
                p.category, p.shipping_template_id, p.package_weight_g,
                p.deleted, p.status, p.is_demo, s.slug AS store_slug, s.status AS store_status,
                s.owner_user_id AS store_owner_user_id,
                v.id AS variant_row_id,
                v.name AS variant_name, v.price_delta, v.stock AS variant_stock,
                v.weight_g AS variant_weight_g
         FROM carts c
         LEFT JOIN products p ON p.id = c.product_id
         LEFT JOIN stores s ON s.id = p.store_id
         LEFT JOIN product_variants v
           ON v.id = c.variant_id AND v.product_id = c.product_id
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
        let store_status: Option<String> = r.try_get("store_status")?;
        let reason = if store_id.is_none() {
            Some("product no longer exists".to_string())
        } else if deleted.unwrap_or(0) != 0 {
            Some("product was removed by the seller".to_string())
        } else if status.as_deref() != Some("active") {
            Some("product is no longer available".to_string())
        } else if variant_id.is_some()
            && r.try_get::<Option<String>, _>("variant_row_id")?.is_none()
        {
            // Deleted (or re-parented) variant: the line used to
            // silently become a no-variant line at base price with
            // no variant stock guard, so checkout sold a variant
            // the seller had removed. Surface it as unavailable.
            Some("the selected variant is no longer available".to_string())
        } else if is_not_for_sale(
            r.try_get::<Option<i64>, _>("is_demo")?.unwrap_or(0) != 0,
            r.try_get::<Option<String>, _>("product_name")?
                .as_deref()
                .unwrap_or(""),
            r.try_get::<Option<String>, _>("store_slug")?
                .as_deref()
                .unwrap_or(""),
        ) {
            // Demo listings are display-only (migration 063):
            // a demo line already in a cart (added before the
            // flag, or by direct DB/API) is unavailable at load,
            // so preview excludes it and checkout cannot sell it.
            Some("demo product is not for sale".to_string())
        } else if store_status.as_deref() == Some("suspended") {
            // A suspended store must not sell even when the buyer
            // reaches checkout with the product already in the cart
            // (direct product id / added before suspension). Mirrors
            // the public catalogue rule (`s.status <> 'suspended'`).
            Some("this seller is not accepting orders right now".to_string())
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
            store_owner_user_id: r.try_get("store_owner_user_id")?,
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
            category: r.try_get("category")?,
            choice: r.try_get::<Option<i64>, _>("choice")?.unwrap_or(0) != 0,
            shipping_template_id: r.try_get("shipping_template_id").unwrap_or(None),
            package_weight_g: r.try_get("package_weight_g").unwrap_or(None),
            variant_weight_g: r.try_get("variant_weight_g").unwrap_or(None),
        });
    }
    Ok((out, unavailable))
}

/// Replay the user's `coins_ledger` as FIFO lots and return
/// `(spendable_balance, expired_unspent)`.
///
/// Each positive delta is a lot carrying its own `expires_at`
/// (NULL = non-expiring: grandfathered pre-007 earnings and refund
/// restorations). Each spend (negative delta) consumes lots that
/// were still valid AT THE SPEND'S timestamp, earliest-expiring
/// first (non-expiring lots last, oldest first within an expiry) —
/// so coins spent before they expired are gone from that lot, and
/// the lot's later expiry can only remove what was actually left
/// unspent. The old `SUM(delta)`-minus-expired-earnings formula
/// double-counted exactly that case (earn 100 expiring soon, spend
/// 100, earn 100 fresh: after the first lot's expiry it reported
/// 0 — or negative with no fresh earning — instead of 100).
/// Expiry alone can therefore never drive the balance negative;
/// only a ledger whose spends truly exceed its earnings can.
/// `expired_unspent` is the unspent remainder sitting in expired
/// lots, for the wallet's transparency line.
async fn coins_lots<'e, E>(
    executor: E,
    user_id: &str,
) -> std::result::Result<(i64, i64), sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    // `datetime(...)` normalises stored timestamps for string
    // comparison; an unparsable expiry normalises to NULL and is
    // treated as already expired (fail closed, as the old SQL did).
    let rows = sqlx::query(
        "SELECT delta, datetime(at) AS at_norm, expires_at,                 datetime(expires_at) AS expires_norm,                 datetime('now') AS now_norm          FROM coins_ledger WHERE user_id = ? ORDER BY at ASC, rowid ASC",
    )
    .bind(user_id)
    .fetch_all(executor)
    .await?;
    // (remaining, expires_norm, has_expiry) in earn order.
    let mut lots: Vec<(i64, Option<String>, bool)> = Vec::new();
    let mut deficit: i64 = 0;
    let mut now_norm = String::new();
    for r in &rows {
        let delta: i64 = r.try_get("delta")?;
        if let Some(n) = r.try_get::<Option<String>, _>("now_norm")? {
            now_norm = n;
        }
        if delta > 0 {
            // A fresh earning first repays any true overdraw.
            let repay = deficit.min(delta);
            deficit -= repay;
            let rest = delta - repay;
            if rest > 0 {
                let has_expiry = r.try_get::<Option<String>, _>("expires_at")?.is_some();
                lots.push((rest, r.try_get("expires_norm")?, has_expiry));
            }
        } else if delta < 0 {
            let mut spend = -delta;
            let at: Option<String> = r.try_get("at_norm")?;
            // Earliest-expiring valid lot first; non-expiring last.
            let mut order: Vec<usize> = (0..lots.len())
                .filter(|&i| lots[i].0 > 0)
                .filter(|&i| match (&lots[i].1, lots[i].2, &at) {
                    // Expiring lot: spendable only before its expiry.
                    (Some(exp), _, Some(at)) => exp > at,
                    (Some(_), _, None) => true,
                    // Unparsable expiry: already expired, never spendable.
                    (None, true, _) => false,
                    // Non-expiring lot.
                    (None, false, _) => true,
                })
                .collect();
            order.sort_by(|&a, &b| {
                let key = |i: usize| (lots[i].1.is_none(), lots[i].1.clone(), i);
                key(a).cmp(&key(b))
            });
            for i in order {
                if spend == 0 {
                    break;
                }
                let take = lots[i].0.min(spend);
                lots[i].0 -= take;
                spend -= take;
            }
            deficit += spend;
        }
    }
    let mut spendable: i64 = 0;
    let mut expired: i64 = 0;
    for (remaining, expires_norm, has_expiry) in &lots {
        let is_expired = match (expires_norm, has_expiry) {
            (Some(exp), _) => exp.as_str() <= now_norm.as_str(),
            (None, true) => true,
            (None, false) => false,
        };
        if is_expired {
            expired += remaining;
        } else {
            spendable += remaining;
        }
    }
    Ok((spendable - deficit, expired))
}

/// Current SPENDABLE coins balance: unspent, unexpired coin lots
/// (see [`coins_lots`]). Shared by checkout, cancel-refunds and the
/// coins wallet, so every spender agrees.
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
    Ok(coins_lots(executor, user_id).await?.0)
}

/// Coins earned, never spent, and now expired (the unspent
/// remainder of expired lots — coins spent before expiry are not
/// counted here). Reported by `GET /coins` for transparency; these
/// coins are already excluded from [`coins_balance`].
/// `sqlx::Error` return type for the same reason as [`coins_balance`].
pub(crate) async fn expired_coins<'e, E>(
    executor: E,
    user_id: &str,
) -> std::result::Result<i64, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    Ok(coins_lots(executor, user_id).await?.1)
}

/// Replay lots like [`coins_lots`], tracking which lots a spend
/// consumed. Returns the earliest expiry among the lots consumed
/// by (a) the `redeem` row for `order_id` when `order_id` is
/// given, or (b) a hypothetical spend of `amount` right now.
/// `None` means every consumed lot was non-expiring (or nothing
/// was consumed). This is the anti-laundering cap: coins refunded
/// from a cancelled order, and coupons exchanged from coins,
/// inherit the expiry of the coins that funded them instead of
/// becoming non-expiring / fresh-30-day value (spend coins the
/// day before they expire, cancel, keep them forever).
async fn consumed_lot_earliest_expiry<'e, E>(
    executor: E,
    user_id: &str,
    order_id: Option<&str>,
    amount: i64,
) -> std::result::Result<Option<String>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let rows = sqlx::query(
        "SELECT delta, reason, order_id, datetime(at) AS at_norm, expires_at, \
                datetime(expires_at) AS expires_norm, \
                datetime('now') AS now_norm \
         FROM coins_ledger WHERE user_id = ? ORDER BY at ASC, rowid ASC",
    )
    .bind(user_id)
    .fetch_all(executor)
    .await?;
    // (remaining, expires_norm, has_expiry)
    let mut lots: Vec<(i64, Option<String>, bool)> = Vec::new();
    let mut deficit: i64 = 0;
    let mut found: Option<Option<String>> = None;
    let mut now_norm = String::new();
    for r in &rows {
        if let Some(n) = r.try_get::<Option<String>, _>("now_norm")? {
            now_norm = n;
        }
        let delta: i64 = r.try_get("delta")?;
        if delta > 0 {
            let repay = deficit.min(delta);
            deficit -= repay;
            let rest = delta - repay;
            if rest > 0 {
                let has_expiry = r.try_get::<Option<String>, _>("expires_at")?.is_some();
                lots.push((rest, r.try_get("expires_norm")?, has_expiry));
            }
        } else if delta < 0 {
            let mut spend = -delta;
            let at: Option<String> = r.try_get("at_norm")?;
            let mut order: Vec<usize> = (0..lots.len())
                .filter(|&i| lots[i].0 > 0)
                .filter(|&i| match (&lots[i].1, lots[i].2, &at) {
                    (Some(exp), _, Some(at)) => exp > at,
                    (Some(_), _, None) => true,
                    (None, true, _) => false,
                    (None, false, _) => true,
                })
                .collect();
            order.sort_by(|&a, &b| {
                let key = |i: usize| (lots[i].1.is_none(), lots[i].1.clone(), i);
                key(a).cmp(&key(b))
            });
            let is_target = order_id.is_some_and(|oid| {
                r.try_get::<String, _>("reason").ok().as_deref() == Some("redeem")
                    && r.try_get::<Option<String>, _>("order_id")
                        .ok()
                        .flatten()
                        .as_deref()
                        == Some(oid)
            });
            let mut earliest: Option<String> = None;
            for i in order {
                if spend == 0 {
                    break;
                }
                let take = lots[i].0.min(spend);
                if take > 0 {
                    if let Some(exp) = &lots[i].1 {
                        if earliest.as_deref().is_none_or(|e| exp.as_str() < e) {
                            earliest = Some(exp.clone());
                        }
                    }
                }
                lots[i].0 -= take;
                spend -= take;
            }
            deficit += spend;
            if is_target && found.is_none() {
                found = Some(earliest);
            }
        }
    }
    if let Some(f) = found {
        return Ok(f);
    }
    if order_id.is_some() || amount <= 0 {
        return Ok(None);
    }
    // Hypothetical spend now: earliest-expiring SPENDABLE lots
    // first (expired unspent lots cannot fund a spend today),
    // same order a real spend would consume them.
    let mut order: Vec<usize> = (0..lots.len())
        .filter(|&i| lots[i].0 > 0)
        .filter(|&i| match (&lots[i].1, lots[i].2) {
            (Some(exp), _) => exp.as_str() > now_norm.as_str(),
            (None, true) => false,
            (None, false) => true,
        })
        .collect();
    order.sort_by(|&a, &b| {
        let key = |i: usize| (lots[i].1.is_none(), lots[i].1.clone(), i);
        key(a).cmp(&key(b))
    });
    let mut spend = amount;
    let mut earliest: Option<String> = None;
    for i in order {
        if spend == 0 {
            break;
        }
        let take = lots[i].0.min(spend);
        if take > 0 {
            if let Some(exp) = &lots[i].1 {
                if earliest.as_deref().is_none_or(|e| exp.as_str() < e) {
                    earliest = Some(exp.clone());
                }
            }
        }
        spend -= take;
    }
    Ok(earliest)
}

/// Earliest expiry of the coin lots that funded the checkout
/// `redeem` for this order — the expiry refunded coins inherit.
pub(crate) async fn redeem_lot_earliest_expiry<'e, E>(
    executor: E,
    user_id: &str,
    order_id: &str,
) -> std::result::Result<Option<String>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    consumed_lot_earliest_expiry(executor, user_id, Some(order_id), 0).await
}

/// Earliest expiry of the lots a spend of `amount` coins right
/// now would consume — the expiry an exchanged coupon inherits
/// (capped by the coupon's own validity in the caller).
pub(crate) async fn spend_lot_earliest_expiry<'e, E>(
    executor: E,
    user_id: &str,
    amount: i64,
) -> std::result::Result<Option<String>, sqlx::Error>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    consumed_lot_earliest_expiry(executor, user_id, None, amount).await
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

/// Fetch coupons by code (normalised). Matching is case-insensitive
/// on BOTH sides and the returned `coupon.code` is normalised, so a
/// coupon stored lowercase (e.g. created in admin without
/// normalisation) validates AND checks out under any casing —
/// `POST /coupons/validate` already matched `UPPER(code)`, checkout
/// used to exact-match and reject the same code. Returns them in
/// request order;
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
    let codes: Vec<String> = codes.iter().map(|c| normalize_code(c)).collect();
    let mut qb = sqlx::QueryBuilder::new(
        "SELECT id, code, kind, percent, off, min_spend, scope, max_discount,
                product_id, store_id, expires_at, active, is_select
         FROM product_coupons WHERE UPPER(code) IN (",
    );
    {
        let mut separated = qb.separated(", ");
        for code in &codes {
            separated.push_bind(code);
        }
    }
    qb.push(")");
    let rows = qb.build().fetch_all(executor).await?;
    // Restore request order; drop inactive / expired rows.
    let mut out = Vec::with_capacity(codes.len());
    for code in &codes {
        let Some(r) = rows.iter().find(|r| {
            r.try_get::<String, _>("code")
                .map(|c| normalize_code(&c) == *code)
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
                code: normalize_code(&r.try_get::<String, _>("code")?),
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
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<CartResponse>>> {
    // Loop 41 strict params: FE sends none (suite-data.js).
    crate::models::validate_query_params(&raw_query, &[])?;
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
    headers: axum::http::HeaderMap,
    Json(body): Json<AddToCartBody>,
) -> Result<Json<ApiResponse<CartResponse>>> {
    let requested = body.qty.unwrap_or(1);
    if requested <= 0 {
        return Err(ApiError::BadRequest("qty must be at least 1".into()));
    }
    // Loop 20 (E8 §4): cart-write cap (separate 300/min bucket —
    // qty-stepper bursts stay far under it), after auth.
    check_cart_write(&auth.user_id)?;

    // Loop 6 (S6-BE-2, E3-P3): retry the transaction on SQLITE_BUSY —
    // a double-tap on Add to cart used to 500 one of the two taps
    // (BUSY_SNAPSHOT, which the 5 s busy_timeout never covers). The
    // post-commit reload stays outside the retry, so a failure after
    // commit can never double-add.
    let clamp = retry_on_busy(|| add_to_cart_tx(&state, &auth, &body, requested)).await?;
    // Affiliate journey event (032), best-effort: attribution comes
    // from the nook_aff_ref cookie; failure never breaks the cart.
    {
        let cookie = headers
            .get(axum::http::header::COOKIE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let _ = super::affiliate::record_journey_event(
            &state.pool,
            "add_to_cart",
            Some(&body.product_id),
            cookie.as_deref(),
            None,
            Some(&auth.user_id),
        )
        .await;
    }
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response_with_unavailable(
        &lines,
        vec![],
        clamp,
    ))))
}

/// Effective per-shopper allowance for THIS cart line (orders P2):
/// `max_per_shopper` is per shopper, not per checkout/line — prior
/// non-cancelled purchases and the shopper's OTHER cart lines for
/// the same product (variant split) already consume the cap.
/// Returns the cap to clamp this line to, or the original
/// `max_per_shopper` when uncapped. May be <= 0 (allowance spent);
/// callers must not pass that to `clamp_qty` (it treats 0 as
/// uncapped) — they reject instead. Checkout re-checks the same
/// rule authoritatively inside its transaction.
async fn effective_line_cap(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    product_id: &str,
    variant_id: Option<&str>,
    max_per_shopper: Option<i64>,
) -> Result<Option<i64>> {
    let Some(cap) = max_per_shopper.filter(|m| *m > 0) else {
        return Ok(max_per_shopper);
    };
    let prior: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(oi.qty), 0) FROM order_items oi \
         JOIN orders o ON o.id = oi.order_id \
         WHERE o.user_id = ? AND oi.product_id = ? \
           AND o.status <> 'cancelled'",
    )
    .bind(user_id)
    .bind(product_id)
    .fetch_one(&mut **tx)
    .await?;
    let other_lines: i64 = sqlx::query_scalar(
        // `IS ?` is null-safe equality in SQLite: it matches
        // IS NULL for a null bind and = for a value bind, unlike
        // `variant_id = ?` which is NULL (never true) for null.
        "SELECT COALESCE(SUM(qty), 0) FROM carts \
         WHERE user_id = ? AND product_id = ? \
           AND NOT (variant_id IS ?)",
    )
    .bind(user_id)
    .bind(product_id)
    .bind(variant_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok(Some(cap - prior - other_lines))
}

/// Shared product-stock allowance for THIS line: variant lines of
/// the same product draw from one product stock pool, so the other
/// lines' quantities already in the cart consume it. Without this,
/// two variant lines could each promise the full product stock and
/// checkout then failed the whole cart (variant stock trap).
async fn shared_stock_allowance(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    product_id: &str,
    variant_id: Option<&str>,
    product_stock: i64,
) -> Result<i64> {
    let other_lines: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(qty), 0) FROM carts \
         WHERE user_id = ? AND product_id = ? \
           AND NOT (variant_id IS ?)",
    )
    .bind(user_id)
    .bind(product_id)
    .bind(variant_id)
    .fetch_one(&mut **tx)
    .await?;
    Ok((product_stock - other_lines).max(0))
}

/// The add-to-cart transaction: merge with the existing line for the
/// same (product, variant), then clamp (scan bug #7). Returns the clamp
/// notice, if the merge was clamped down. Runs inside
/// [`retry_on_busy`] — it must do no work outside its transaction, so
/// a retried attempt never applies a write twice.
async fn add_to_cart_tx(
    state: &AppState,
    auth: &AuthUser,
    body: &AddToCartBody,
    requested: i64,
) -> Result<Option<ClampNotice>> {
    // B3-23: the whole read-modify-write runs in one transaction so
    // concurrent adds of the same product cannot lost-update or hit a
    // PK violation. B3-07: deleted / draft products are rejected here.
    let mut tx = begin_write_tx(&state.pool).await?;
    // Product must exist and be sellable; variant (if given) must belong to it.
    let product = sqlx::query(
        "SELECT p.price, p.stock, p.max_per_shopper, p.is_demo, p.name, s.slug AS store_slug \
         FROM products p
         JOIN stores s ON s.id = p.store_id
         WHERE p.id = ? AND p.deleted = 0 AND p.status = 'active'
           AND s.status <> 'suspended'",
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
    if is_not_for_sale(
        product.try_get::<i64, _>("is_demo")? != 0,
        &product.try_get::<String, _>("name")?,
        &product.try_get::<String, _>("store_slug")?,
    ) {
        return Err(ApiError::BadRequest("demo product is not for sale".into()));
    }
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
    // Other variant lines of this product already hold part of
    // the shared product stock (see shared_stock_allowance).
    avail_stock = avail_stock.min(
        shared_stock_allowance(
            &mut tx,
            &auth.user_id,
            &body.product_id,
            body.variant_id.as_deref(),
            stock,
        )
        .await?,
    );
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
    let line_cap = effective_line_cap(
        &mut tx,
        &auth.user_id,
        &body.product_id,
        body.variant_id.as_deref(),
        max_per_shopper,
    )
    .await?;
    if line_cap.is_some_and(|c| c <= 0) {
        return Err(ApiError::BadRequest(format!(
            "limited to {} per shopper — you have already reached that limit for this item",
            max_per_shopper.unwrap_or(0)
        )));
    }
    let merged = clamp_qty(existing.unwrap_or(0) + requested, line_cap, avail_stock);
    if merged <= 0 {
        return Err(ApiError::BadRequest("this item is out of stock".into()));
    }
    // FIX2-B1 (L2-D N2): when the merge was clamped down, say so —
    // the response carries the requested line quantity + a notice.
    // The notice names the effective remaining allowance, which is
    // what actually clamped the line.
    let clamp = clamp_notice(
        existing.unwrap_or(0) + requested,
        merged,
        line_cap,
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
    Ok(clamp)
}

/// Begin a cart write transaction with `BEGIN IMMEDIATE` (Loop 11 R4,
/// BE-2 round 2). A deferred transaction reads first and only tries to
/// take the write lock at its first write; if ANY other writer commits
/// in between, SQLite fails that write instantly with
/// SQLITE_BUSY_SNAPSHOT and the 5 s busy_timeout never fires. The
/// Loop 6 retry masked this at normal load, but under council load
/// (loadavg 38-46) the read->write window stretched to hundreds of ms
/// and all 5 attempts were invalidated the same way: 2/12 live
/// parallel double-add rounds 500d with qty stuck at 1. BEGIN
/// IMMEDIATE takes the reserved lock up front — contenders queue on
/// busy_timeout instead of snapshot-failing, and the reads inside see
/// a snapshot no other writer can invalidate. [`retry_on_busy`] stays
/// as the backstop for a lock holder outliving busy_timeout.
async fn begin_write_tx(pool: &sqlx::SqlitePool) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>> {
    Ok(pool.begin_with("BEGIN IMMEDIATE").await?)
}

/// Retry a cart write when SQLite reports the DB locked (SQLITE_BUSY,
/// including the BUSY_SNAPSHOT form): a deferred transaction that
/// reads first and then tries to write after another connection
/// committed fails instantly — the 5 s busy_timeout never fires for
/// BUSY_SNAPSHOT, so a double-tap on Add to cart 500d one of the two
/// taps instead of merging (Loop 6, S6-BE-2: 9/9 concurrent
/// double-add rounds failed this way). Retrying re-reads and merges;
/// the failed attempt's transaction is rolled back on drop and the
/// retry only ever re-runs uncommitted work, so no write is applied
/// twice. Only `ApiError::Internal("database error")` is retried —
/// inside the cart transactions that is exactly the `From<sqlx::Error>`
/// mapping, and business errors (400/404/409) never retry.
async fn retry_on_busy<F, Fut, T>(mut run: F) -> Result<T>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T>>,
{
    let mut delay = std::time::Duration::from_millis(10);
    let mut attempt = 0;
    loop {
        match run().await {
            Ok(value) => return Ok(value),
            Err(err) if is_retryable_db_error(&err) && attempt < 4 => {
                attempt += 1;
                tokio::time::sleep(delay).await;
                delay *= 2;
            }
            Err(err) => return Err(err),
        }
    }
}

fn is_retryable_db_error(err: &ApiError) -> bool {
    matches!(err, ApiError::Internal(msg) if msg == "database error")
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
        let vrow =
            sqlx::query("SELECT stock FROM product_variants WHERE id = ? AND product_id = ?")
                .bind(v)
                .bind(product_id)
                .fetch_optional(&mut **tx)
                .await?;
        match vrow {
            Some(vr) => {
                let variant_stock: i64 = vr.try_get("stock")?;
                variant_stock.min(product_stock)
            }
            // Deleted variant: no stock promise at all (the line
            // reads unavailable in load_cart_lines; an update must
            // not resurrect it at product stock). Qty-0 delete
            // still works — it never reaches the clamp.
            None => 0,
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
    // Loop 20 (E8 §4): cart-write cap (separate 300/min bucket —
    // qty-stepper bursts stay far under it), after auth.
    check_cart_write(&auth.user_id)?;
    // Same BUSY_SNAPSHOT retry as the add path (Loop 6, S6-BE-2):
    // a double-tap on +/- is the same read-then-write race.
    let clamp = retry_on_busy(|| update_cart_item_tx(&state, &auth, &product_id, &body)).await?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response_with_unavailable(
        &lines,
        vec![],
        clamp,
    ))))
}

/// The update transaction (see [`add_to_cart_tx`]): read + write
/// inside one transaction (B3-23), retried on SQLITE_BUSY.
async fn update_cart_item_tx(
    state: &AppState,
    auth: &AuthUser,
    product_id: &str,
    body: &UpdateCartBody,
) -> Result<Option<ClampNotice>> {
    let mut tx = begin_write_tx(&state.pool).await?;
    let (_current, stock, max_per_shopper) = find_cart_line(
        &mut tx,
        &auth.user_id,
        product_id,
        body.variant_id.as_deref(),
    )
    .await?;
    // Shared product pool: other variant lines hold part of it.
    let product_stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = ?")
        .bind(product_id)
        .fetch_optional(&mut *tx)
        .await?
        .unwrap_or(stock);
    let stock = stock.min(
        shared_stock_allowance(
            &mut tx,
            &auth.user_id,
            product_id,
            body.variant_id.as_deref(),
            product_stock,
        )
        .await?,
    );
    // FIX2-B1 (L2-D N2): same clamp notice as the add path; a qty-0
    // delete carries no clamp.
    if body.qty > 0 {
        let demo: Option<(i64, String, String)> = sqlx::query_as(
            "SELECT p.is_demo, p.name, s.slug FROM products p \
             JOIN stores s ON s.id = p.store_id WHERE p.id = ?",
        )
        .bind(product_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some((is_demo, name, slug)) = demo {
            if is_not_for_sale(is_demo != 0, &name, &slug) {
                return Err(ApiError::BadRequest("demo product is not for sale".into()));
            }
        }
    }
    let mut clamp = None;
    if body.qty <= 0 {
        // qty 0 removes the line.
        delete_line(
            &mut tx,
            &auth.user_id,
            product_id,
            body.variant_id.as_deref(),
        )
        .await?;
    } else {
        let line_cap = effective_line_cap(
            &mut tx,
            &auth.user_id,
            product_id,
            body.variant_id.as_deref(),
            max_per_shopper,
        )
        .await?;
        if line_cap.is_some_and(|c| c <= 0) {
            return Err(ApiError::BadRequest(format!(
                "limited to {} per shopper — you have already reached that limit for this item",
                max_per_shopper.unwrap_or(0)
            )));
        }
        let clamped = clamp_qty(body.qty, line_cap, stock);
        if clamped <= 0 {
            return Err(ApiError::BadRequest("this item is out of stock".into()));
        }
        clamp = clamp_notice(body.qty, clamped, line_cap, stock);
        if let Some(v) = &body.variant_id {
            sqlx::query(
                "UPDATE carts SET qty = ? WHERE user_id = ? AND product_id = ? AND variant_id = ?",
            )
            .bind(clamped)
            .bind(&auth.user_id)
            .bind(product_id)
            .bind(v)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE carts SET qty = ? WHERE user_id = ? AND product_id = ? AND variant_id IS NULL",
            )
            .bind(clamped)
            .bind(&auth.user_id)
            .bind(product_id)
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(clamp)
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
    // Loop 20 (E8 §4): cart-write cap (separate 300/min bucket —
    // qty-stepper bursts stay far under it), after auth.
    check_cart_write(&auth.user_id)?;

    // Same BUSY_SNAPSHOT retry as the add path (Loop 6, S6-BE-2):
    // a double-tap on remove is the same read-then-write race.
    retry_on_busy(|| delete_cart_item_tx(&state, &auth, &product_id, variant_id.as_deref()))
        .await?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(cart_response(&lines))))
}

/// The delete transaction (see [`add_to_cart_tx`]): find + delete
/// inside one transaction, retried on SQLITE_BUSY.
async fn delete_cart_item_tx(
    state: &AppState,
    auth: &AuthUser,
    product_id: &str,
    variant_id: Option<&str>,
) -> Result<()> {
    let mut tx = begin_write_tx(&state.pool).await?;
    match variant_id {
        Some(v) => {
            let _ = find_cart_line(&mut tx, &auth.user_id, product_id, Some(v)).await?;
            delete_line(&mut tx, &auth.user_id, product_id, Some(v)).await?;
        }
        None => {
            let n: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM carts WHERE user_id = ? AND product_id = ?",
            )
            .bind(&auth.user_id)
            .bind(product_id)
            .fetch_one(&mut *tx)
            .await?;
            if n == 0 {
                return Err(ApiError::NotFound("cart line not found".into()));
            }
            sqlx::query("DELETE FROM carts WHERE user_id = ? AND product_id = ?")
                .bind(&auth.user_id)
                .bind(product_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

async fn clear_cart(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<CartResponse>>> {
    // Loop 20 (E8 §4): cart-write cap (separate 300/min bucket —
    // qty-stepper bursts stay far under it), after auth.
    check_cart_write(&auth.user_id)?;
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

    /// RAII guard for a test's temp DB dir: removed when the test ends.
    /// Council Loop 3 (BE-1): same pattern as seller.rs — every test
    /// leaked its temp DB dir (~140 MB per full run across these
    /// modules), and a full TMPDIR made tests fail with SQLITE_FULL.
    /// Unlinking open SQLite files is safe on Linux, so drop order vs.
    /// the pool is harmless.
    struct TestDir(std::path::PathBuf);

    impl Drop for TestDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    async fn test_pool() -> (SqlitePool, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-cart-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (pool, TestDir(dir))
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
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            axum::http::HeaderMap::new(),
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
        let (pool, _dir) = test_pool().await;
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
            axum::http::HeaderMap::new(),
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
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            axum::http::HeaderMap::new(),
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
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        let resp = add_to_cart(
            State(state),
            buyer(),
            axum::http::HeaderMap::new(),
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
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool.clone());
        let added = add_to_cart(
            State(state.clone()),
            buyer(),
            axum::http::HeaderMap::new(),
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
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_variant_product(&pool).await;
        let state = test_state(pool);
        let no_query = axum::extract::Query(DeleteCartQuery { variant_id: None });
        // 1. Bare DELETE removes the single variant line.
        let _ = add_to_cart(
            State(state.clone()),
            buyer(),
            axum::http::HeaderMap::new(),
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
                axum::http::HeaderMap::new(),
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

    #[tokio::test]
    async fn add_same_product_twice_merges_sequential() {
        // Loop 6 (S6-BE-2, E3-P3): sequential adds of the same
        // product+variant merge into one line — the dedupe the
        // endpoint is supposed to do.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool);
        for _ in 0..2 {
            let resp = add_to_cart(
                State(state.clone()),
                buyer(),
                axum::http::HeaderMap::new(),
                Json(AddToCartBody {
                    product_id: "p-stock".into(),
                    variant_id: None,
                    qty: Some(1),
                }),
            )
            .await
            .unwrap();
            assert_eq!(resp.data.stores.len(), 1);
            assert_eq!(resp.data.stores[0].lines.len(), 1);
        }
        let cart = get_cart(State(state), buyer(), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(cart.data.stores[0].lines.len(), 1);
        assert_eq!(cart.data.stores[0].lines[0].qty, 2);
        assert_eq!(cart.data.item_count, 2);
    }

    #[tokio::test]
    async fn add_no_variant_then_variant_makes_two_lines() {
        // Loop 6 (S6-BE-2, E3-P3): a no-variant add and a variant add
        // of the same product are DIFFERENT dedupe keys, so they stay
        // two lines — by design, not a merge failure. The frontend
        // must send one variant key consistently; the backend pins
        // this behaviour here so any future merge is deliberate.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_variant_product(&pool).await;
        let state = test_state(pool);
        let _ = add_to_cart(
            State(state.clone()),
            buyer(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(1),
            }),
        )
        .await
        .unwrap();
        let resp = add_to_cart(
            State(state.clone()),
            buyer(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: Some("v-m".into()),
                qty: Some(1),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data.stores[0].lines.len(), 2);
        assert_eq!(resp.data.item_count, 2);
    }

    #[tokio::test]
    async fn concurrent_adds_merge_instead_of_500() {
        // Loop 6 (S6-BE-2, E3-P3): two simultaneous adds of the same
        // product (a double-tap on Add to cart) used to fail one tap
        // with HTTP 500 "database is locked" (SQLITE_BUSY_SNAPSHOT:
        // the deferred transaction read first, then the other
        // connection committed, and the 5 s busy_timeout never fires
        // for the snapshot form). Live: 9/9 parallel double-add
        // rounds failed this way. With the retry both succeed and
        // the cart holds one line of qty 2.
        for variant_id in [None, Some("v-m".to_string())] {
            let (pool, _dir) = test_pool().await;
            seed_shop(&pool).await;
            seed_variant_product(&pool).await;
            let state = test_state(pool);
            let body = || AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: variant_id.clone(),
                qty: Some(1),
            };
            let (first, second) = tokio::join!(
                add_to_cart(
                    State(state.clone()),
                    buyer(),
                    axum::http::HeaderMap::new(),
                    Json(body())
                ),
                add_to_cart(
                    State(state.clone()),
                    buyer(),
                    axum::http::HeaderMap::new(),
                    Json(body())
                ),
            );
            let first = first.expect("first concurrent add must succeed");
            let second = second.expect("second concurrent add must succeed");
            assert_eq!(first.data.stores[0].lines.len(), 1);
            assert_eq!(second.data.stores[0].lines.len(), 1);
            let cart = get_cart(State(state), buyer(), Query(vec![]))
                .await
                .unwrap();
            assert_eq!(
                cart.data.stores[0].lines.len(),
                1,
                "concurrent adds must merge, variant {variant_id:?}"
            );
            assert_eq!(cart.data.stores[0].lines[0].qty, 2);
            assert_eq!(cart.data.item_count, 2);
        }
    }

    #[tokio::test]
    async fn concurrent_adds_under_competing_writer_all_merge() {
        // Loop 11 R4 (BE-2 round 2): the Loop 6 retry alone still
        // 500d 2/12 live double-add rounds under council load. The
        // deferred transaction's read snapshot is invalidated by ANY
        // other writer committing before its write (BUSY_SNAPSHOT,
        // busy_timeout never fires), and under CPU starvation the
        // read->write window stretches to hundreds of ms, so all
        // retry attempts can be invalidated the same way. This test
        // recreates that pressure without the load: a background
        // writer commits constantly while 24 adds of the same
        // product race. Every add must succeed and merge into one
        // line of qty 24 — with BEGIN IMMEDIATE the adds serialise
        // on the write lock instead of snapshot-failing.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let stop = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
        let writer = {
            let pool = pool.clone();
            let stop = stop.clone();
            tokio::spawn(async move {
                while !stop.load(std::sync::atomic::Ordering::Relaxed) {
                    // A real change each commit (toggle the name), so
                    // every iteration is a committed write that would
                    // invalidate a deferred reader's snapshot.
                    let _ = sqlx::query(
                        "UPDATE users SET name = CASE WHEN name = 'Test Buyer' \
                         THEN 'Test Buyer ' ELSE 'Test Buyer' END \
                         WHERE id = '00000000-0000-4000-8000-000000000001'",
                    )
                    .execute(&pool)
                    .await;
                    tokio::task::yield_now().await;
                }
            })
        };
        let state = test_state(pool);
        let mut handles = Vec::new();
        for _ in 0..24 {
            let state = state.clone();
            handles.push(tokio::spawn(async move {
                add_to_cart(
                    State(state),
                    buyer(),
                    axum::http::HeaderMap::new(),
                    Json(AddToCartBody {
                        product_id: "p-stock".into(),
                        variant_id: None,
                        qty: Some(1),
                    }),
                )
                .await
            }));
        }
        let mut failures = Vec::new();
        for h in handles {
            match h.await.expect("add task panicked") {
                Ok(_) => {}
                Err(e) => failures.push(format!("{e:?}")),
            }
        }
        stop.store(true, std::sync::atomic::Ordering::Relaxed);
        let _ = writer.await;
        assert!(
            failures.is_empty(),
            "concurrent adds under a competing writer must not fail: {failures:?}"
        );
        let cart = get_cart(State(state), buyer(), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(cart.data.stores[0].lines.len(), 1);
        assert_eq!(cart.data.stores[0].lines[0].qty, 24);
        assert_eq!(cart.data.item_count, 24);
    }

    #[tokio::test]
    async fn cart_write_cap_300_l20() {
        // Loop 20 (E8 §4): cart writes get their own 300/min
        // bucket (qty-stepper bursts are legitimate), shared by
        // add/update/delete/clear. Unique user id.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('l20-cart', 'l20c@t', 'x', 'L20', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = test_state(pool.clone());
        let auth = AuthUser {
            user_id: "l20-cart".into(),
            email: "l20c@t".into(),
            role: "buyer".into(),
        };
        // 1 add + 299 qty PUTs = exactly 300 writes.
        let _ = add_to_cart(
            State(state.clone()),
            auth.clone(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(1),
            }),
        )
        .await
        .unwrap();
        for i in 0..299 {
            let _ = update_cart_item(
                State(state.clone()),
                auth.clone(),
                Path("p-stock".into()),
                Json(UpdateCartBody {
                    qty: if i % 2 == 0 { 2 } else { 3 },
                    variant_id: None,
                }),
            )
            .await
            .unwrap();
        }
        // Last accepted PUT (i=298, even) set qty 2.
        let err = update_cart_item(
            State(state.clone()),
            auth.clone(),
            Path("p-stock".into()),
            Json(UpdateCartBody {
                qty: 9,
                variant_id: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        // Add/delete/clear share the exhausted bucket and write
        // nothing; the line survives at qty 2.
        assert!(matches!(
            add_to_cart(
                State(state.clone()),
                auth.clone(),
                axum::http::HeaderMap::new(),
                Json(AddToCartBody {
                    product_id: "p-capped".into(),
                    variant_id: None,
                    qty: Some(1),
                }),
            )
            .await
            .unwrap_err(),
            ApiError::TooManyRequests(..)
        ));
        assert!(matches!(
            delete_cart_item(
                State(state.clone()),
                auth.clone(),
                Path("p-stock".into()),
                axum::extract::Query(DeleteCartQuery { variant_id: None }),
                None,
            )
            .await
            .unwrap_err(),
            ApiError::TooManyRequests(..)
        ));
        assert!(matches!(
            clear_cart(State(state.clone()), auth.clone())
                .await
                .unwrap_err(),
            ApiError::TooManyRequests(..)
        ));
        let qty: i64 = sqlx::query_scalar(
            "SELECT qty FROM carts WHERE user_id = 'l20-cart' AND product_id = 'p-stock'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(qty, 2);
        // Another user carts normally.
        let _ = add_to_cart(
            State(state),
            buyer(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(1),
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn coins_spent_before_expiry_do_not_go_negative_after_it() {
        // FIFO lots: earn 100 that expires yesterday, spend it the
        // day before expiry, then earn 100 fresh. The old
        // SUM-minus-expired formula reported 0 (and -100 without
        // the fresh earning); the spendable balance is 100 and
        // nothing expired unspent.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let uid = "00000000-0000-4000-8000-000000000001";
        for (id, delta, reason, at, expires) in [
            (
                "lot1",
                100,
                "checkin",
                "datetime('now','-3 days')",
                "datetime('now','-1 day')",
            ),
            (
                "spend1",
                -100,
                "redeem",
                "datetime('now','-2 days')",
                "NULL",
            ),
            (
                "lot2",
                100,
                "checkin",
                "datetime('now')",
                "datetime('now','+12 months')",
            ),
            // 50 earned and never spent, now expired.
            (
                "lot3",
                50,
                "bonus",
                "datetime('now','-3 days')",
                "datetime('now','-1 day')",
            ),
        ] {
            sqlx::query(&format!(
                "INSERT INTO coins_ledger (id, user_id, delta, reason, balance_after, at, expires_at) \
                 VALUES (?, ?, ?, ?, 0, {at}, {expires})"
            ))
            .bind(id)
            .bind(uid)
            .bind(delta)
            .bind(reason)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert_eq!(coins_balance(&pool, uid).await.unwrap(), 100);
        assert_eq!(expired_coins(&pool, uid).await.unwrap(), 50);
    }

    #[tokio::test]
    async fn lowercase_stored_coupon_fetches_under_any_casing() {
        // Admin-created lowercase coupon: validate matched
        // UPPER(code) but checkout exact-matched and rejected it.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active) \
             VALUES ('c-lower', 'lower10', 'percent', 10, 0, 0, 'sitewide', 500, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for sent in ["LOWER10", "lower10", "Lower10"] {
            let fetched = fetch_coupons(&pool, &[sent.to_string()]).await.unwrap();
            assert_eq!(fetched.len(), 1, "sent {sent}");
            assert_eq!(fetched[0].coupon.code, "LOWER10");
        }
    }

    #[tokio::test]
    async fn suspended_store_product_cannot_be_carted_or_checked_out() {
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let state = test_state(pool.clone());
        // In the cart before suspension (direct insert, as a
        // pre-suspension add would leave it).
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty) \
             VALUES ('00000000-0000-4000-8000-000000000001', 'p-stock', NULL, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET status = 'suspended' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        let (lines, unavailable) =
            load_cart_lines_with_unavailable(&pool, "00000000-0000-4000-8000-000000000001")
                .await
                .unwrap();
        assert!(
            lines.is_empty(),
            "suspended store line must not be sellable"
        );
        assert_eq!(unavailable.len(), 1);
        assert!(unavailable[0].reason.contains("not accepting orders"));
        // And a fresh add by direct product id is rejected too.
        let err = add_to_cart(
            State(state),
            buyer(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-stock".into(),
                variant_id: None,
                qty: Some(1),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)), "{err:?}");
    }

    #[tokio::test]
    async fn max_per_shopper_counts_prior_purchases_and_variant_lines() {
        // Orders P2: the cap is per shopper — a prior non-cancelled
        // purchase (cancelled does not count) and other variant
        // cart lines consume it, so the cart cannot promise what
        // checkout will refuse.
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let uid = "00000000-0000-4000-8000-000000000001";
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-prior', ?, 'urban', 'N-prior', 'delivered', 100, 100), \
                    ('o-cancelled', ?, 'urban', 'N-cancelled', 'cancelled', 500, 500)",
        )
        .bind(uid)
        .bind(uid)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi-prior', 'o-prior', 'p-capped', 'Capped Widget', 100, 1, 100), \
                    ('oi-cancelled', 'o-cancelled', 'p-capped', 'Capped Widget', 100, 5, 500)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = test_state(pool.clone());
        // Cap 2 - prior 1 = 1 left: asking for 5 stores 1.
        let resp = add_to_cart(
            State(state.clone()),
            buyer(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-capped".into(),
                variant_id: None,
                qty: Some(5),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.data.stores[0].lines[0].qty, 1);
        assert_eq!(resp.data.clamped_from, Some(5));
        // The qty stepper is bound by the same remaining allowance.
        let updated = update_cart_item(
            State(state.clone()),
            buyer(),
            Path("p-capped".to_string()),
            Json(UpdateCartBody {
                qty: 5,
                variant_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.stores[0].lines[0].qty, 1);
        // Variant split: prior 1 + a variant line of 1 spends the
        // cap, so a second line cannot be added at all.
        sqlx::query("DELETE FROM carts WHERE user_id = ?")
            .bind(uid)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO product_variants (id, product_id, name, price_delta, stock) \
             VALUES ('v-cap', 'p-capped', 'M', 0, 10)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty) VALUES (?, 'p-capped', 'v-cap', 1)",
        )
        .bind(uid)
        .execute(&pool)
        .await
        .unwrap();
        let err = add_to_cart(
            State(state),
            buyer(),
            axum::http::HeaderMap::new(),
            Json(AddToCartBody {
                product_id: "p-capped".into(),
                variant_id: None,
                qty: Some(1),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        assert!(err.to_string().contains("per shopper"), "{err}");
    }

    #[tokio::test]
    async fn demo_product_cannot_be_carted_or_loaded_batch_c() {
        let (pool, _dir) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, is_demo) \
             VALUES ('demo-row-01-a', 'urban', 'home', '[DEMO] Headphones — Not for Sale', 2490, 2490, 20, 1), \
                    ('p-renamed-demo', 'urban', 'home', 'Ordinary Name', 100, 100, 5, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = test_state(pool.clone());
        for pid in ["demo-row-01-a", "p-renamed-demo"] {
            let err = add_to_cart(
                State(state.clone()),
                buyer(),
                axum::http::HeaderMap::new(),
                Json(AddToCartBody {
                    product_id: pid.into(),
                    variant_id: None,
                    qty: Some(1),
                }),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{pid}: {err:?}");
            assert!(err.to_string().contains("not for sale"), "{err}");
        }
        // A demo line planted directly in the cart loads as
        // unavailable, never as a sellable line (checkout path).
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty) \
             VALUES ('00000000-0000-4000-8000-000000000001', 'demo-row-01-a', NULL, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (lines, unavailable) =
            load_cart_lines_with_unavailable(&pool, "00000000-0000-4000-8000-000000000001")
                .await
                .unwrap();
        assert!(lines.is_empty());
        assert_eq!(unavailable.len(), 1);
        assert!(unavailable[0].reason.contains("not for sale"));
        // Qty stepper cannot revive it; qty 0 removal still works.
        let err = update_cart_item(
            State(state.clone()),
            buyer(),
            Path("demo-row-01-a".to_string()),
            Json(UpdateCartBody {
                qty: 2,
                variant_id: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("not for sale"), "{err}");
        update_cart_item(
            State(state),
            buyer(),
            Path("demo-row-01-a".to_string()),
            Json(UpdateCartBody {
                qty: 0,
                variant_id: None,
            }),
        )
        .await
        .unwrap();
    }
}
