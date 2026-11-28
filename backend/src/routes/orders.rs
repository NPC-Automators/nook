//! Orders + checkout routes (W4 slice).
//!
//! Mount: `Router` returned by [`router()`] carries full paths under
//! `/api/v1/checkout` and `/api/v1/orders` — mount it directly.
//!
//! Checkout splits one cart into ONE ORDER PER STORE (order numbers
//! `NK-YYYYMMDD-XXXX`, UTC date). The whole checkout runs in a single
//! transaction: stock is decremented (409 if it changed), order items are
//! recorded at effective prices, coupon redemptions + coins ledger
//! entries are written, the cart is cleared, and a `placed` history row
//! is written per order.
//!
//! Shipping is charged ONCE per checkout (on the whole-cart subtotal,
//! exactly as the preview shows) and lands on the first store's order;
//! coupon discounts are attributed to stores pro-rata by eligible line
//! totals, and coins the same way by remaining totals — so per-order
//! `subtotal − discount − coins + shipping = total` reconciles and the
//! per-order totals sum to the preview total.

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use std::collections::{BTreeMap, HashSet};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::order::{
    InvoiceBuyer, InvoiceData, InvoiceDiscount, InvoiceStore, Order, OrderDetail, OrderItem,
    OrderStatusEntry, ProtectionInfo,
};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::pricing::{
    apply_coupons, clamp_qty, coins_discount, coupon_discount_for, grand_total, shipping_fee_for,
    subtotal, Coupon, PricedLine,
};
use crate::state::AppState;

use super::cart::{
    coins_balance, fetch_coupons, load_cart_lines, load_cart_lines_with_unavailable,
    normalize_code, CartLineRow,
};
use super::notifications::notify;

/// True when a sqlx error is a UNIQUE-constraint violation (backstop
/// for the 005 unique indexes). Callers map these to 400/409, never 500.
fn is_unique_violation(e: &sqlx::Error) -> bool {
    match e {
        sqlx::Error::Database(db) => {
            db.is_unique_violation() || db.message().contains("UNIQUE constraint failed")
        }
        _ => false,
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/checkout/preview", post(checkout_preview))
        .route("/api/v1/checkout", post(checkout))
        .route("/api/v1/orders", get(list_orders))
        .route("/api/v1/orders/:id", get(get_order))
        .route("/api/v1/orders/:id/cancel", post(cancel_order))
        .route("/api/v1/orders/:id/invoice", get(invoice))
        .route("/api/v1/orders/:id/protection", get(protection))
}

const ALLOWED_STATUSES: [&str; 6] = [
    "placed",
    "confirmed",
    "shipped",
    "delivered",
    "completed",
    "cancelled",
];
const MAX_STACKED_COUPONS: usize = 3;
/// Buyer-protection window after delivery.
const PROTECTION_DAYS: i64 = 7;

// ---------------------------------------------------------------------------
// Checkout inputs / outputs
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct CheckoutPreviewBody {
    address_id: Option<String>,
    city: Option<String>,
    shipping_method: Option<String>,
    coupon_codes: Option<Vec<String>>,
    use_coins: Option<bool>,
}

#[derive(Debug, Serialize)]
struct CheckoutBreakdown {
    subtotal: i64,
    discounts: Vec<crate::pricing::CouponDiscount>,
    discount_total: i64,
    coins_discount: i64,
    coins_spent: i64,
    coins_balance: i64,
    shipping_fee: i64,
    shipping_method: String,
    city: String,
    total: i64,
    item_count: i64,
    /// False when a requested coupon would be rejected at checkout
    /// (unknown/inactive/expired, inapplicable, or already redeemed) —
    /// the preview total is shown, but the order cannot be placed as
    /// requested (B3-10). Checkout itself never returns `placeable: false`
    /// (it 400s instead).
    placeable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    placeable_reason: Option<String>,
}

#[derive(Debug, Deserialize)]
struct CheckoutBody {
    address_id: String,
    phone: Option<String>,
    /// Optional city override, same as the preview body (B3-05): when
    /// given, checkout prices shipping from this city, not the address.
    city: Option<String>,
    shipping_method: Option<String>,
    coupon_codes: Option<Vec<String>>,
    use_coins: Option<bool>,
    payment_method: Option<String>,
}

#[derive(Debug, Serialize)]
struct CheckoutResponse {
    orders: Vec<OrderDetail>,
}

/// Normalise + dedupe requested coupon codes (max 3 stacked, frontend rule).
fn clean_coupon_codes(codes: Option<Vec<String>>) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for raw in codes.unwrap_or_default() {
        let code = normalize_code(&raw);
        if code.is_empty() || out.contains(&code) {
            continue;
        }
        out.push(code);
    }
    if out.len() > MAX_STACKED_COUPONS {
        return Err(ApiError::BadRequest(format!(
            "at most {MAX_STACKED_COUPONS} coupons can be stacked"
        )));
    }
    Ok(out)
}

fn clean_shipping_method(method: Option<String>) -> Result<String> {
    let normalized = method
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_ascii_lowercase);
    match normalized.as_deref() {
        None | Some("standard") => Ok("standard".to_string()),
        Some("express") => Ok("express".to_string()),
        Some("economy") => Ok("economy".to_string()),
        Some(other) => Err(ApiError::BadRequest(format!(
            "unknown shipping_method '{other}' (standard|express|economy)"
        ))),
    }
}

/// Distribute `amount` across buckets weighted by `weights` (integer taka;
/// the remainder from integer division goes to the largest bucket, so the
/// shares always sum exactly to `amount`).
/// `weights`: (bucket index, weight). Returns shares aligned with `weights`.
fn distribute(amount: i64, weights: &[(usize, i64)]) -> Vec<i64> {
    let total_weight: i64 = weights.iter().map(|(_, w)| (*w).max(0)).sum();
    if amount <= 0 || total_weight <= 0 {
        return vec![0; weights.len()];
    }
    let mut shares: Vec<i64> = weights
        .iter()
        .map(|(_, w)| amount * (*w).max(0) / total_weight)
        .collect();
    let remainder = amount - shares.iter().sum::<i64>();
    if remainder != 0 {
        // Largest bucket absorbs the rounding remainder.
        let idx = weights
            .iter()
            .enumerate()
            .max_by_key(|(_, (_, w))| *w)
            .map(|(i, _)| i)
            .unwrap_or(0);
        shares[idx] += remainder;
    }
    shares
}

/// Resolve the checkout city: explicit `city`, else the saved address's
/// city, else Dhaka. An unknown `address_id` is a 404 (B3-21) — the
/// preview must fail like checkout does, not silently price for Dhaka.
async fn resolve_city(
    pool: &SqlitePool,
    user_id: &str,
    body_city: Option<&str>,
    address_id: Option<&str>,
) -> Result<String> {
    if let Some(c) = body_city.map(str::trim).filter(|c| !c.is_empty()) {
        return Ok(c.to_string());
    }
    if let Some(aid) = address_id {
        let city: Option<String> =
            sqlx::query_scalar("SELECT city FROM addresses WHERE id = ? AND user_id = ?")
                .bind(aid)
                .bind(user_id)
                .fetch_optional(pool)
                .await?;
        match city {
            Some(c) => return Ok(c),
            None => {
                return Err(ApiError::NotFound(format!("address {aid} not found")));
            }
        }
    }
    Ok("Dhaka".to_string())
}

/// Bangladeshi mobile shape, same rule as the frontend (B3-15):
/// `01` + digit 3–9 + 8 more digits (11 digits total).
fn valid_bd_phone(phone: &str) -> bool {
    let b = phone.as_bytes();
    b.len() == 11
        && b[0] == b'0'
        && b[1] == b'1'
        && (b'3'..=b'9').contains(&b[2])
        && b.iter().all(|c| c.is_ascii_digit())
}

/// Build a preview breakdown from cart lines (no writes, no stock checks
/// beyond what is already in the cart).
#[allow(clippy::too_many_arguments)]
async fn build_breakdown(
    pool: &SqlitePool,
    user_id: &str,
    lines: &[CartLineRow],
    city: &str,
    shipping_method: &str,
    codes: &[String],
    use_coins: bool,
    strict_coupons: bool,
) -> Result<CheckoutBreakdown> {
    let priced: Vec<PricedLine> = lines.iter().map(|l| l.priced_line()).collect();
    let cart_subtotal = subtotal(&priced);
    let fetched = fetch_coupons(pool, codes).await?;
    // Already-redeemed codes (B3-01): preview marks the order
    // unplaceable for them, checkout 400s.
    let redeemed_ids: HashSet<String> =
        sqlx::query_scalar("SELECT coupon_id FROM coupons_redemptions WHERE user_id = ?")
            .bind(user_id)
            .fetch_all(pool)
            .await?
            .into_iter()
            .collect();
    let mut coupons: Vec<Coupon> = Vec::with_capacity(codes.len());
    let mut discounts = Vec::with_capacity(codes.len());
    // B3-10: track whether checkout would accept every requested code.
    let mut placeable = true;
    let mut placeable_reason: Option<String> = None;
    for code in codes {
        match fetched.iter().find(|c| c.coupon.code == *code) {
            Some(db) => {
                if redeemed_ids.contains(&db.id) {
                    placeable = false;
                    placeable_reason = Some(format!("coupon {code} was already redeemed"));
                }
                coupons.push(db.coupon.clone());
            }
            None => {
                if strict_coupons {
                    return Err(ApiError::BadRequest(format!(
                        "coupon {code} is unknown, inactive or expired"
                    )));
                }
                placeable = false;
                placeable_reason = Some(format!("coupon {code} is unknown, inactive or expired"));
                discounts.push(crate::pricing::CouponDiscount {
                    code: code.clone(),
                    amount: 0,
                    applies: false,
                    reason: Some("unknown, inactive or expired code".to_string()),
                });
            }
        }
    }
    let breakdown = apply_coupons(&coupons, &priced, cart_subtotal);
    if strict_coupons {
        // A known coupon that pays 0 is inapplicable (scope / min_spend) —
        // reject it at checkout instead of silently ignoring it. (A coupon
        // capped to 0 only because earlier coupons consumed the subtotal
        // is not rejected: check the raw discount, not the capped amount.)
        for (coupon, d) in coupons.iter().zip(breakdown.discounts.iter()) {
            if coupon_discount_for(coupon, &priced, cart_subtotal) == 0 {
                return Err(ApiError::BadRequest(format!(
                    "coupon {} does not apply: {}",
                    coupon.code,
                    d.reason.clone().unwrap_or_default()
                )));
            }
        }
    } else if placeable {
        // Preview: a known coupon that pays 0 would be rejected at
        // checkout — mark the order unplaceable instead of showing a
        // total the buyer cannot place (B3-10).
        for (coupon, d) in coupons.iter().zip(breakdown.discounts.iter()) {
            if coupon_discount_for(coupon, &priced, cart_subtotal) == 0 {
                placeable = false;
                placeable_reason = Some(format!(
                    "coupon {} does not apply: {}",
                    coupon.code,
                    d.reason.clone().unwrap_or_default()
                ));
                break;
            }
        }
    }
    discounts.extend(breakdown.discounts);
    let discount_total = discounts.iter().map(|d| d.amount).sum::<i64>();
    let balance = coins_balance(pool, user_id).await?;
    let coins = if use_coins {
        coins_discount(balance, cart_subtotal - discount_total)
    } else {
        crate::pricing::CoinsOutcome {
            discount: 0,
            coins_spent: 0,
        }
    };
    let shipping_fee = shipping_fee_for(cart_subtotal, city, shipping_method);
    let total = grand_total(cart_subtotal, discount_total, coins.discount, shipping_fee);
    Ok(CheckoutBreakdown {
        subtotal: cart_subtotal,
        discounts,
        discount_total,
        coins_discount: coins.discount,
        coins_spent: coins.coins_spent,
        coins_balance: balance,
        shipping_fee,
        shipping_method: shipping_method.to_string(),
        city: city.to_string(),
        total,
        item_count: lines.iter().map(|l| l.qty).sum(),
        placeable,
        placeable_reason,
    })
}

async fn checkout_preview(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CheckoutPreviewBody>,
) -> Result<Json<ApiResponse<CheckoutBreakdown>>> {
    let codes = clean_coupon_codes(body.coupon_codes)?;
    let shipping_method = clean_shipping_method(body.shipping_method)?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    if lines.is_empty() {
        return Err(ApiError::BadRequest("cart is empty".into()));
    }
    let city = resolve_city(
        &state.pool,
        &auth.user_id,
        body.city.as_deref(),
        body.address_id.as_deref(),
    )
    .await?;
    let breakdown = build_breakdown(
        &state.pool,
        &auth.user_id,
        &lines,
        &city,
        &shipping_method,
        &codes,
        body.use_coins.unwrap_or(false),
        false, // preview: unknown/inapplicable codes are shown, not rejected
    )
    .await?;
    Ok(Json(ApiResponse::new(breakdown)))
}

// ---------------------------------------------------------------------------
// Checkout (creates one order per store, in a transaction)
// ---------------------------------------------------------------------------

struct AddressRow {
    recipient: String,
    phone: Option<String>,
    address_line: String,
    city: String,
}

/// Extract a non-empty `Idempotency-Key` header value (B3-06).
fn idempotency_key(headers: &HeaderMap) -> Option<String> {
    headers
        .get("Idempotency-Key")
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// Order ids previously stored for a (user, key) pair, if any.
async fn lookup_idempotency(
    pool: &SqlitePool,
    user_id: &str,
    key: &str,
) -> Result<Option<Vec<String>>> {
    let raw: Option<String> =
        sqlx::query_scalar("SELECT order_ids FROM idempotency_keys WHERE user_id = ? AND key = ?")
            .bind(user_id)
            .bind(key)
            .fetch_optional(pool)
            .await?;
    match raw {
        Some(s) => Ok(Some(
            serde_json::from_str::<Vec<String>>(&s).unwrap_or_default(),
        )),
        None => Ok(None),
    }
}

/// Load full order details for a replayed idempotency key (B3-06).
async fn load_stored_orders(
    pool: &SqlitePool,
    user_id: &str,
    ids: &[String],
) -> Result<Vec<OrderDetail>> {
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        let order = load_own_order(pool, user_id, id).await?;
        out.push(load_order_detail(pool, order).await?);
    }
    Ok(out)
}

/// Allocate the next order number for a day from the dedicated counter
/// row (B3-13, migration 006): `UPDATE ... SET n = n + 1` is atomic
/// under the checkout write lock, so concurrent checkouts never collide.
async fn allocate_order_number(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    day: &str,
) -> Result<String> {
    sqlx::query(
        "INSERT INTO order_number_counters (day, n) VALUES (?, 0) ON CONFLICT(day) DO NOTHING",
    )
    .bind(day)
    .execute(&mut **tx)
    .await?;
    sqlx::query("UPDATE order_number_counters SET n = n + 1 WHERE day = ?")
        .bind(day)
        .execute(&mut **tx)
        .await?;
    let n: i64 = sqlx::query_scalar("SELECT n FROM order_number_counters WHERE day = ?")
        .bind(day)
        .fetch_one(&mut **tx)
        .await?;
    Ok(format!("NK-{day}-{n:04}"))
}

async fn checkout(
    State(state): State<AppState>,
    auth: AuthUser,
    headers: HeaderMap,
    Json(body): Json<CheckoutBody>,
) -> Result<Json<ApiResponse<CheckoutResponse>>> {
    let codes = clean_coupon_codes(body.coupon_codes)?;
    let shipping_method = clean_shipping_method(body.shipping_method)?;
    let use_coins = body.use_coins.unwrap_or(false);

    // B3-06: replay of a previous checkout with the same key returns the
    // original orders instead of creating a second order.
    let idem_key = idempotency_key(&headers);
    if let Some(key) = &idem_key {
        if let Some(ids) = lookup_idempotency(&state.pool, &auth.user_id, key).await? {
            let orders = load_stored_orders(&state.pool, &auth.user_id, &ids).await?;
            return Ok(Json(ApiResponse::new(CheckoutResponse { orders })));
        }
    }

    let mut tx = state.pool.begin().await?;

    // Acquire the write lock FIRST, before any read (B3-06 family): a
    // deferred tx that reads first and writes later fails with
    // SQLITE_BUSY_SNAPSHOT when a concurrent checkout commits in
    // between. This insert is the tx's first write, so the lock is held
    // before the read snapshot is established; the counter row for
    // today is ensured here (allocate_order_number only bumps it).
    let counter_day = Utc::now().format("%Y%m%d").to_string();
    sqlx::query(
        "INSERT INTO order_number_counters (day, n) VALUES (?, 0) ON CONFLICT(day) DO NOTHING",
    )
    .bind(&counter_day)
    .execute(&mut *tx)
    .await?;

    // Reserve the idempotency key inside this transaction (B3-06): a
    // concurrent double-submit blocks on the write lock, then hits this
    // unique violation and replays the winner's orders instead of 500ing.
    if let Some(key) = &idem_key {
        let reserved = sqlx::query(
            "INSERT INTO idempotency_keys (user_id, key, order_ids) VALUES (?, ?, '[]')",
        )
        .bind(&auth.user_id)
        .bind(key)
        .execute(&mut *tx)
        .await;
        if let Err(e) = reserved {
            if is_unique_violation(&e) {
                tx.rollback().await?;
                if let Some(ids) = lookup_idempotency(&state.pool, &auth.user_id, key).await? {
                    let orders = load_stored_orders(&state.pool, &auth.user_id, &ids).await?;
                    return Ok(Json(ApiResponse::new(CheckoutResponse { orders })));
                }
                return Err(ApiError::Conflict(
                    "checkout with this Idempotency-Key is already in progress".into(),
                ));
            }
            return Err(ApiError::from(e));
        }
    }

    // 1. Address must exist and belong to the buyer (404 otherwise).
    let addr_row = sqlx::query(
        "SELECT recipient, phone, address_line, city FROM addresses
         WHERE id = ? AND user_id = ?",
    )
    .bind(&body.address_id)
    .bind(&auth.user_id)
    .fetch_optional(&mut *tx)
    .await?;
    let Some(addr) = addr_row else {
        return Err(ApiError::NotFound("address not found".into()));
    };
    let address = AddressRow {
        recipient: addr.try_get("recipient")?,
        phone: addr.try_get("phone")?,
        address_line: addr.try_get("address_line")?,
        city: addr.try_get("city")?,
    };
    // B3-05: the body's optional city override wins, exactly like the
    // preview — checkout and preview price shipping from the same city.
    let city = body
        .city
        .as_deref()
        .map(str::trim)
        .filter(|c| !c.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| address.city.clone());
    // B3-15: a phone is required (body or address) and must be a valid
    // Bangladeshi mobile number, same rule as the frontend.
    let phone = body
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .or(address.phone.clone())
        .unwrap_or_default();
    if phone.is_empty() {
        return Err(ApiError::BadRequest(
            "a phone number is required for delivery".into(),
        ));
    }
    if !valid_bd_phone(&phone) {
        return Err(ApiError::BadRequest(
            "phone must be a valid Bangladeshi mobile number (01XXXXXXXXX)".into(),
        ));
    }

    // 2. Payment method: a saved method id resolves to its label; else a
    // kind (bkash|nagad|card|cod) or a short free-form label is stored.
    // Demo only — no real payment is taken.
    let payment_method =
        resolve_payment_method(&mut tx, &auth.user_id, body.payment_method).await?;

    // 3. Cart lines + pricing (strict coupons: unknown/inapplicable → 400).
    // B3-07: a line whose product was deleted/drafted since it was added
    // rejects the checkout instead of selling a delisted product.
    let (lines, unavailable) = load_cart_lines_with_unavailable(&mut *tx, &auth.user_id).await?;
    if !unavailable.is_empty() {
        let ids: Vec<String> = unavailable.iter().map(|u| u.product_id.clone()).collect();
        return Err(ApiError::BadRequest(format!(
            "some items in your cart are no longer available: {}",
            ids.join(", ")
        )));
    }
    if lines.is_empty() {
        return Err(ApiError::BadRequest("cart is empty".into()));
    }
    let breakdown = build_breakdown_in_tx(
        &mut tx,
        &auth.user_id,
        &lines,
        &city,
        &shipping_method,
        &codes,
        use_coins,
    )
    .await?;

    // 4. Stock check + decrement (409 if stock changed since the cart was
    // built). Sold counts rise with the decrement. B3-08: re-clamp every
    // line inside the tx — a stored qty above the current cap is a 409,
    // not a sale above the cap.
    for line in &lines {
        let clamped = clamp_qty(line.qty, line.max_per_shopper, line.available_stock());
        if clamped != line.qty {
            return Err(ApiError::Conflict(format!(
                "qty for {} exceeds the allowed maximum (max {} per shopper / stock)",
                line.product_name,
                clamped.max(0)
            )));
        }
        let updated = sqlx::query(
            "UPDATE products SET stock = stock - ?, sold = sold + ?
             WHERE id = ? AND stock >= ?",
        )
        .bind(line.qty)
        .bind(line.qty)
        .bind(&line.product_id)
        .bind(line.qty)
        .execute(&mut *tx)
        .await?;
        if updated.rows_affected() != 1 {
            return Err(ApiError::Conflict(format!(
                "not enough stock for {} (stock changed)",
                line.product_name
            )));
        }
        if let Some(variant_id) = &line.variant_id {
            let v_updated = sqlx::query(
                "UPDATE product_variants SET stock = stock - ? WHERE id = ? AND stock >= ?",
            )
            .bind(line.qty)
            .bind(variant_id)
            .bind(line.qty)
            .execute(&mut *tx)
            .await?;
            if v_updated.rows_affected() != 1 {
                return Err(ApiError::Conflict(format!(
                    "not enough stock for variant of {} (stock changed)",
                    line.product_name
                )));
            }
        }
    }

    // 5. Split into per-store orders. Coupon discounts are attributed
    // pro-rata by eligible line totals; coins pro-rata by remaining
    // (subtotal − discount); the single shipping fee lands on the first
    // store's order.
    let mut store_order: Vec<String> = Vec::new();
    let mut store_lines: BTreeMap<String, Vec<&CartLineRow>> = BTreeMap::new();
    for line in &lines {
        if !store_order.contains(&line.store_id) {
            store_order.push(line.store_id.clone());
        }
        store_lines
            .entry(line.store_id.clone())
            .or_default()
            .push(line);
    }
    let priced: Vec<PricedLine> = lines.iter().map(|l| l.priced_line()).collect();
    let fetched = fetch_coupons(&mut *tx, &codes).await?;
    let coupons: Vec<Coupon> = fetched.iter().map(|c| c.coupon.clone()).collect();
    let coupon_breakdown = apply_coupons(&coupons, &priced, breakdown.subtotal);
    let mut store_discount = vec![0i64; store_order.len()];
    for (coupon, d) in coupons.iter().zip(coupon_breakdown.discounts.iter()) {
        if d.amount == 0 {
            continue;
        }
        let weights: Vec<(usize, i64)> = store_order
            .iter()
            .enumerate()
            .map(|(i, store_id)| {
                let eligible: i64 = store_lines[store_id]
                    .iter()
                    .filter(|l| match coupon.scope {
                        crate::pricing::CouponScope::Product => coupon
                            .product_id
                            .as_deref()
                            .is_some_and(|p| p == l.product_id),
                        crate::pricing::CouponScope::Store => {
                            coupon.store_id.as_deref().is_some_and(|s| s == l.store_id)
                        }
                        crate::pricing::CouponScope::Sitewide => true,
                    })
                    .map(|l| l.line_total())
                    .sum();
                (i, eligible)
            })
            .collect();
        for (i, share) in distribute(d.amount, &weights).iter().enumerate() {
            store_discount[i] += share;
        }
    }
    let store_remaining: Vec<i64> = store_order
        .iter()
        .enumerate()
        .map(|(i, store_id)| {
            let sub: i64 = store_lines[store_id].iter().map(|l| l.line_total()).sum();
            (sub - store_discount[i]).max(0)
        })
        .collect();
    let coin_weights: Vec<(usize, i64)> = store_remaining
        .iter()
        .enumerate()
        .map(|(i, r)| (i, *r))
        .collect();
    let store_coins = distribute(breakdown.coins_discount, &coin_weights);

    // 6. Order numbers: NK-YYYYMMDD-XXXX, allocated from the counter row
    // (B3-13) — never COUNT(*) + 1.
    let day = Utc::now().format("%Y%m%d").to_string();
    let mut created: Vec<OrderDetail> = Vec::with_capacity(store_order.len());
    let mut first_order_id: Option<String> = None;
    // Per-coupon, per-store shares for the redemption rows (B3-09):
    // (coupon_id, store index, taka attributed to that store's order).
    let mut coupon_shares: Vec<(String, usize, i64)> = Vec::new();
    for (coupon, d) in coupons.iter().zip(coupon_breakdown.discounts.iter()) {
        if d.amount == 0 {
            continue;
        }
        let weights: Vec<(usize, i64)> = store_order
            .iter()
            .enumerate()
            .map(|(i, store_id)| {
                let eligible: i64 = store_lines[store_id]
                    .iter()
                    .filter(|l| match coupon.scope {
                        crate::pricing::CouponScope::Product => coupon
                            .product_id
                            .as_deref()
                            .is_some_and(|p| p == l.product_id),
                        crate::pricing::CouponScope::Store => {
                            coupon.store_id.as_deref().is_some_and(|s| s == l.store_id)
                        }
                        crate::pricing::CouponScope::Sitewide => true,
                    })
                    .map(|l| l.line_total())
                    .sum();
                (i, eligible)
            })
            .collect();
        for (i, share) in distribute(d.amount, &weights).iter().enumerate() {
            if *share > 0 {
                coupon_shares.push((coupon.code.clone(), i, *share));
            }
        }
    }
    for (idx, store_id) in store_order.iter().enumerate() {
        let order_id = Uuid::new_v4().to_string();
        if first_order_id.is_none() {
            first_order_id = Some(order_id.clone());
        }
        let order_number = allocate_order_number(&mut tx, &day).await?;
        let order_subtotal: i64 = store_lines[store_id].iter().map(|l| l.line_total()).sum();
        let shipping_here = if idx == 0 { breakdown.shipping_fee } else { 0 };
        let order_total = grand_total(
            order_subtotal,
            store_discount[idx],
            store_coins[idx],
            shipping_here,
        );
        // Coins spent are recorded per order in coin units (100 coins =
        // ৳10), pro-rata to the discount attributed to this order.
        // B3-04: coins = taka discount × 10 exactly — the old
        // `discount / 10 * 100` truncated (a ৳35 discount recorded 300
        // coins while the ledger spent 350), so a cancel refunded fewer
        // coins than checkout spent. Per-order coins_used now sums
        // exactly to the breakdown's coins_spent.
        let coins_used_here = store_coins[idx] * 10;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status,
                 subtotal, discount_total, shipping_fee, coins_used, coins_discount,
                 total, recipient, phone, address, city, shipping_method, payment_method)
             VALUES (?, ?, ?, ?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&order_id)
        .bind(&auth.user_id)
        .bind(store_id)
        .bind(&order_number)
        .bind(order_subtotal)
        .bind(store_discount[idx])
        .bind(shipping_here)
        .bind(coins_used_here)
        .bind(store_coins[idx])
        .bind(order_total)
        .bind(&address.recipient)
        .bind(&phone)
        .bind(&address.address_line)
        .bind(&city)
        .bind(&shipping_method)
        .bind(&payment_method)
        .execute(&mut *tx)
        .await?;
        let mut items: Vec<OrderItem> = Vec::new();
        for line in &store_lines[store_id] {
            let item_id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO order_items (id, order_id, product_id, name, variant_name,
                     variant_id, unit_price, qty, line_total) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&item_id)
            .bind(&order_id)
            .bind(&line.product_id)
            .bind(&line.product_name)
            .bind(&line.variant_name)
            .bind(&line.variant_id)
            .bind(line.unit_price())
            .bind(line.qty)
            .bind(line.line_total())
            .execute(&mut *tx)
            .await?;
            items.push(OrderItem {
                id: item_id,
                order_id: order_id.clone(),
                product_id: Some(line.product_id.clone()),
                name: line.product_name.clone(),
                variant_name: line.variant_name.clone(),
                variant_id: line.variant_id.clone(),
                unit_price: line.unit_price(),
                qty: line.qty,
                line_total: line.line_total(),
            });
        }
        let history_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, note)
             VALUES (?, ?, 'placed', 'Order placed')",
        )
        .bind(&history_id)
        .bind(&order_id)
        .execute(&mut *tx)
        .await?;
        let placed_at: String = sqlx::query_scalar("SELECT placed_at FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&mut *tx)
            .await?;
        let store_name: Option<String> = sqlx::query_scalar("SELECT name FROM stores WHERE id = ?")
            .bind(store_id)
            .fetch_optional(&mut *tx)
            .await?;
        created.push(OrderDetail {
            order: Order {
                id: order_id.clone(),
                user_id: auth.user_id.clone(),
                store_id: Some(store_id.clone()),
                order_number,
                status: "placed".to_string(),
                subtotal: order_subtotal,
                discount_total: store_discount[idx],
                shipping_fee: shipping_here,
                coins_used: coins_used_here,
                coins_discount: store_coins[idx],
                total: order_total,
                recipient: Some(address.recipient.clone()),
                phone: Some(phone.clone()),
                address: Some(address.address_line.clone()),
                city: Some(city.clone()),
                shipping_method: shipping_method.clone(),
                payment_method: Some(payment_method.clone()),
                placed_at: placed_at.clone(),
                updated_at: placed_at.clone(),
            },
            store_name,
            items,
            history: vec![OrderStatusEntry {
                id: history_id,
                order_id: order_id.clone(),
                status: "placed".to_string(),
                note: Some("Order placed".to_string()),
                at: placed_at,
            }],
        });
    }

    // 7. Coupon redemptions: one row per (coupon, order it discounted),
    // with the pro-rata taka amount persisted (B3-09) so the invoice
    // reads real per-coupon amounts. B3-01: single-use is enforced in
    // build_breakdown_in_tx, and the 005 UNIQUE(user_id, coupon_id)
    // index is the backstop — a race that slips past the check maps to
    // 400 here, never 500.
    for (code, store_idx, amount) in &coupon_shares {
        let Some(db) = fetched.iter().find(|c| c.coupon.code == *code) else {
            continue;
        };
        let order_id = created
            .get(*store_idx)
            .map(|o| o.order.id.clone())
            .or_else(|| first_order_id.clone());
        let inserted = sqlx::query(
            "INSERT INTO coupons_redemptions (id, user_id, coupon_id, order_id, amount)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&auth.user_id)
        .bind(&db.id)
        .bind(order_id)
        .bind(amount)
        .execute(&mut *tx)
        .await;
        if let Err(e) = inserted {
            if is_unique_violation(&e) {
                return Err(ApiError::BadRequest(format!(
                    "coupon {code} was already redeemed"
                )));
            }
            return Err(ApiError::from(e));
        }
    }

    // 8. Coins spend ledger entry (only on the first order's id for traceability).
    if breakdown.coins_spent > 0 {
        // B5-20: re-check the balance inside the tx immediately before
        // the spend insert — a concurrent spend that landed after the
        // breakdown read must 409 here, not overdraw the wallet.
        // (Caveat: a deferred tx reads from its snapshot, so this catches
        // spends committed before this tx's first read; the write lock +
        // idempotency key cover the concurrent double-submit case.)
        let fresh_balance = coins_balance(&mut *tx, &auth.user_id).await?;
        if fresh_balance < breakdown.coins_spent {
            return Err(ApiError::Conflict("insufficient coins balance".into()));
        }
        let balance_after = fresh_balance - breakdown.coins_spent;
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after)
             VALUES (?, ?, ?, 'redeem', ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&auth.user_id)
        .bind(-breakdown.coins_spent)
        .bind(first_order_id.clone())
        .bind(balance_after)
        .execute(&mut *tx)
        .await?;
    }

    // 9. Clear the cart.
    sqlx::query("DELETE FROM carts WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;

    // B3-06: record the created orders against the idempotency key so a
    // replay returns them (the row was reserved at the start of the tx).
    if let Some(key) = &idem_key {
        let ids: Vec<String> = created.iter().map(|o| o.order.id.clone()).collect();
        sqlx::query("UPDATE idempotency_keys SET order_ids = ? WHERE user_id = ? AND key = ?")
            .bind(serde_json::to_string(&ids).unwrap_or_else(|_| "[]".to_string()))
            .bind(&auth.user_id)
            .bind(key)
            .execute(&mut *tx)
            .await?;
    }

    tx.commit().await?;
    // B5-09 (FX-B4): notify the buyer that the order(s) were placed.
    // Best-effort — the orders are already committed, so a notification
    // failure must not turn a placed order into a 500.
    for o in &created {
        let _ = notify(
            &state.pool,
            &auth.user_id,
            "order",
            &format!("Order {} placed", o.order.order_number),
            "",
            Some(&o.order.id),
            Some(&format!("/orders/{}", o.order.id)),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(CheckoutResponse { orders: created })))
}

/// Same as [`build_breakdown`] but reading inside the checkout transaction.
async fn build_breakdown_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    lines: &[CartLineRow],
    city: &str,
    shipping_method: &str,
    codes: &[String],
    use_coins: bool,
) -> Result<CheckoutBreakdown> {
    let priced: Vec<PricedLine> = lines.iter().map(|l| l.priced_line()).collect();
    let cart_subtotal = subtotal(&priced);
    let fetched = fetch_coupons(&mut **tx, codes).await?;
    let mut coupons: Vec<Coupon> = Vec::with_capacity(codes.len());
    for code in codes {
        match fetched.iter().find(|c| c.coupon.code == *code) {
            Some(db) => {
                // B3-01 / B5-01: single-use, enforced inside the tx. The
                // 005 unique index is the backstop for the race (see the
                // redemption insert, which maps its conflict to 400).
                let already: i64 = sqlx::query_scalar(
                    "SELECT COUNT(*) FROM coupons_redemptions WHERE user_id = ? AND coupon_id = ?",
                )
                .bind(user_id)
                .bind(&db.id)
                .fetch_one(&mut **tx)
                .await?;
                if already > 0 {
                    return Err(ApiError::BadRequest(format!(
                        "coupon {code} was already redeemed"
                    )));
                }
                coupons.push(db.coupon.clone());
            }
            None => {
                return Err(ApiError::BadRequest(format!(
                    "coupon {code} is unknown, inactive or expired"
                )));
            }
        }
    }
    let breakdown = apply_coupons(&coupons, &priced, cart_subtotal);
    for (coupon, d) in coupons.iter().zip(breakdown.discounts.iter()) {
        if coupon_discount_for(coupon, &priced, cart_subtotal) == 0 {
            return Err(ApiError::BadRequest(format!(
                "coupon {} does not apply: {}",
                coupon.code,
                d.reason.clone().unwrap_or_default()
            )));
        }
    }
    let discount_total = breakdown.total;
    let balance = coins_balance(&mut **tx, user_id).await?;
    let coins = if use_coins {
        coins_discount(balance, cart_subtotal - discount_total)
    } else {
        crate::pricing::CoinsOutcome {
            discount: 0,
            coins_spent: 0,
        }
    };
    let shipping_fee = shipping_fee_for(cart_subtotal, city, shipping_method);
    let total = grand_total(cart_subtotal, discount_total, coins.discount, shipping_fee);
    Ok(CheckoutBreakdown {
        subtotal: cart_subtotal,
        discounts: breakdown.discounts,
        discount_total,
        coins_discount: coins.discount,
        coins_spent: coins.coins_spent,
        coins_balance: balance,
        shipping_fee,
        shipping_method: shipping_method.to_string(),
        city: city.to_string(),
        total,
        item_count: lines.iter().map(|l| l.qty).sum(),
        placeable: true,
        placeable_reason: None,
    })
}

async fn resolve_payment_method(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    payment_method: Option<String>,
) -> Result<String> {
    let raw = payment_method
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("cod");
    if raw.len() > 80 {
        return Err(ApiError::BadRequest("payment_method is too long".into()));
    }
    // A saved payment-method id resolves to its human label.
    let label: Option<String> =
        sqlx::query_scalar("SELECT label FROM payment_methods WHERE id = ? AND user_id = ?")
            .bind(raw)
            .bind(user_id)
            .fetch_optional(&mut **tx)
            .await?;
    if let Some(label) = label {
        return Ok(label);
    }
    // B3-18: otherwise only the known kinds are accepted — free-form
    // strings like "zzz" are a 400, not a stored payment method.
    let kind = raw.to_ascii_lowercase();
    match kind.as_str() {
        "bkash" | "nagad" | "card" | "cod" => Ok(kind),
        _ => Err(ApiError::BadRequest(format!(
            "unknown payment_method '{raw}' (bkash|nagad|card|cod or a saved payment-method id)"
        ))),
    }
}

// ---------------------------------------------------------------------------
// Orders: list / get / cancel
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct OrderListQuery {
    status: Option<String>,
    #[serde(flatten)]
    pagination: Pagination,
}

fn order_from_row(r: &sqlx::sqlite::SqliteRow) -> Result<Order> {
    Ok(Order {
        id: r.try_get("id")?,
        user_id: r.try_get("user_id")?,
        store_id: r.try_get("store_id")?,
        order_number: r.try_get("order_number")?,
        status: r.try_get("status")?,
        subtotal: r.try_get("subtotal")?,
        discount_total: r.try_get("discount_total")?,
        shipping_fee: r.try_get("shipping_fee")?,
        coins_used: r.try_get("coins_used")?,
        coins_discount: r.try_get("coins_discount")?,
        total: r.try_get("total")?,
        recipient: r.try_get("recipient")?,
        phone: r.try_get("phone")?,
        address: r.try_get("address")?,
        city: r.try_get("city")?,
        shipping_method: r.try_get("shipping_method")?,
        payment_method: r.try_get("payment_method")?,
        placed_at: r.try_get("placed_at")?,
        updated_at: r.try_get("updated_at")?,
    })
}

async fn list_orders(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<OrderListQuery>,
) -> Result<Json<Paginated<Order>>> {
    if let Some(status) = &q.status {
        if !ALLOWED_STATUSES.contains(&status.as_str()) {
            return Err(ApiError::BadRequest(format!("unknown status '{status}'")));
        }
    }
    let per_page = q.pagination.normalized().1;
    let offset = q.pagination.offset();
    let total: i64 = if let Some(status) = &q.status {
        sqlx::query_scalar("SELECT COUNT(*) FROM orders WHERE user_id = ? AND status = ?")
            .bind(&auth.user_id)
            .bind(status)
            .fetch_one(&state.pool)
            .await?
    } else {
        sqlx::query_scalar("SELECT COUNT(*) FROM orders WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_one(&state.pool)
            .await?
    };
    let rows = if let Some(status) = &q.status {
        sqlx::query(
            "SELECT * FROM orders WHERE user_id = ? AND status = ?
             ORDER BY placed_at DESC, order_number DESC LIMIT ? OFFSET ?",
        )
        .bind(&auth.user_id)
        .bind(status)
        .bind(per_page as i64)
        .bind(offset as i64)
        .fetch_all(&state.pool)
        .await?
    } else {
        sqlx::query(
            "SELECT * FROM orders WHERE user_id = ?
             ORDER BY placed_at DESC, order_number DESC LIMIT ? OFFSET ?",
        )
        .bind(&auth.user_id)
        .bind(per_page as i64)
        .bind(offset as i64)
        .fetch_all(&state.pool)
        .await?
    };
    let mut items = Vec::with_capacity(rows.len());
    for r in &rows {
        items.push(order_from_row(r)?);
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &q.pagination,
    )))
}

/// Load an order the caller owns (foreign users' orders are 404, not 403).
async fn load_own_order(pool: &SqlitePool, user_id: &str, order_id: &str) -> Result<Order> {
    let row = sqlx::query("SELECT * FROM orders WHERE id = ? AND user_id = ?")
        .bind(order_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    match row {
        Some(r) => order_from_row(&r),
        None => Err(ApiError::NotFound("order not found".into())),
    }
}

async fn load_order_detail(pool: &SqlitePool, order: Order) -> Result<OrderDetail> {
    let item_rows = sqlx::query("SELECT * FROM order_items WHERE order_id = ? ORDER BY rowid")
        .bind(&order.id)
        .fetch_all(pool)
        .await?;
    let mut items = Vec::with_capacity(item_rows.len());
    for r in &item_rows {
        items.push(OrderItem {
            id: r.try_get("id")?,
            order_id: r.try_get("order_id")?,
            product_id: r.try_get("product_id")?,
            name: r.try_get("name")?,
            variant_name: r.try_get("variant_name")?,
            variant_id: r.try_get("variant_id")?,
            unit_price: r.try_get("unit_price")?,
            qty: r.try_get("qty")?,
            line_total: r.try_get("line_total")?,
        });
    }
    let hist_rows =
        sqlx::query("SELECT * FROM order_status_history WHERE order_id = ? ORDER BY at, rowid")
            .bind(&order.id)
            .fetch_all(pool)
            .await?;
    let mut history = Vec::with_capacity(hist_rows.len());
    for r in &hist_rows {
        history.push(OrderStatusEntry {
            id: r.try_get("id")?,
            order_id: r.try_get("order_id")?,
            status: r.try_get("status")?,
            note: r.try_get("note")?,
            at: r.try_get("at")?,
        });
    }
    let store_name: Option<String> = match &order.store_id {
        Some(sid) => {
            sqlx::query_scalar("SELECT name FROM stores WHERE id = ?")
                .bind(sid)
                .fetch_optional(pool)
                .await?
        }
        None => None,
    };
    Ok(OrderDetail {
        order,
        store_name,
        items,
        history,
    })
}

async fn get_order(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order).await?;
    Ok(Json(ApiResponse::new(detail)))
}

/// Restore stock + refund coins for a cancelled order, inside the
/// caller's transaction. Shared by the buyer cancel below and by the
/// seller cancel in `routes::seller` (B3-03 / B4-02): FX-B4 calls this
/// after its own atomic status flip, so both cancel paths restore the
/// same way. Variant stock is restored by `variant_id` when stored
/// (B3-11); the (product_id, name) match is only a fallback for legacy
/// rows written before migration 005 added the column.
pub(crate) async fn restore_cancelled_order(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    user_id: &str,
    coins_used: i64,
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
        sqlx::query("UPDATE products SET stock = stock + ? WHERE id = ?")
            .bind(qty)
            .bind(&pid)
            .execute(&mut **tx)
            .await?;
        // Variant first by id, then by name (legacy fallback).
        let variant_id: Option<String> = r.try_get("variant_id")?;
        let vid = match variant_id {
            Some(id) => Some(id),
            None => {
                let variant_name: Option<String> = r.try_get("variant_name")?;
                match variant_name {
                    Some(vname) => {
                        sqlx::query_scalar(
                            "SELECT id FROM product_variants WHERE product_id = ? AND name = ?",
                        )
                        .bind(&pid)
                        .bind(&vname)
                        .fetch_optional(&mut **tx)
                        .await?
                    }
                    None => None,
                }
            }
        };
        if let Some(vid) = vid {
            sqlx::query("UPDATE product_variants SET stock = stock + ? WHERE id = ?")
                .bind(qty)
                .bind(&vid)
                .execute(&mut **tx)
                .await?;
        }
    }
    // Refund coins spent on this order (recorded in coins_used, coin units).
    if coins_used > 0 {
        let balance = coins_balance(&mut **tx, user_id).await?;
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after)
             VALUES (?, ?, ?, 'refund', ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(user_id)
        .bind(coins_used)
        .bind(order_id)
        .bind(balance + coins_used)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn cancel_order(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    // Ownership first (foreign users' orders are 404, not 403).
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let mut tx = state.pool.begin().await?;
    // B3-02: the status flip is atomic — the UPDATE only succeeds from
    // placed/confirmed, inside the tx. A concurrent double-cancel sees
    // rows_affected == 0 and 409s instead of restoring stock (and
    // refunding coins) twice.
    let flipped = sqlx::query(
        "UPDATE orders SET status = 'cancelled', updated_at = datetime('now')
         WHERE id = ? AND status IN ('placed', 'confirmed')",
    )
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() == 0 {
        return Err(ApiError::Conflict(format!(
            "only placed or confirmed orders can be cancelled (status is {})",
            order.status
        )));
    }
    restore_cancelled_order(&mut tx, &order_id, &auth.user_id, order.coins_used).await?;
    sqlx::query(
        "INSERT INTO order_status_history (id, order_id, status, note)
         VALUES (?, ?, 'cancelled', 'Cancelled by buyer')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // B5-09 (FX-B4): notify the store owner that the buyer cancelled.
    // Best-effort — the cancel is already committed.
    if let Some(store_id) = &order.store_id {
        if let Ok(Some(owner)) = super::notifications::store_owner_id(&state.pool, store_id).await {
            let _ = notify(
                &state.pool,
                &owner,
                "order",
                &format!("Order {} was cancelled by the buyer", order.order_number),
                "",
                Some(&order_id),
                Some(&format!("/seller/orders/{order_id}")),
            )
            .await;
        }
    }
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order).await?;
    Ok(Json(ApiResponse::new(detail)))
}

// ---------------------------------------------------------------------------
// Invoice (data only — no PDF)
// ---------------------------------------------------------------------------

async fn invoice(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<InvoiceData>>> {
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order.clone()).await?;
    let buyer_row = sqlx::query("SELECT name, email FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?;
    let (buyer_name, buyer_email): (String, Option<String>) = match buyer_row {
        Some(r) => (r.try_get("name")?, r.try_get("email")?),
        None => (order.recipient.clone().unwrap_or_default(), None),
    };
    // Coupon codes applied to this order, with the per-coupon taka each
    // contributed, persisted at checkout in coupons_redemptions.amount
    // (B3-09) — no longer inferred from discount_total.
    let code_rows = sqlx::query(
        "SELECT pc.code, cr.amount FROM coupons_redemptions cr
         JOIN product_coupons pc ON pc.id = cr.coupon_id
         WHERE cr.order_id = ? ORDER BY cr.rowid",
    )
    .bind(&order.id)
    .fetch_all(&state.pool)
    .await?;
    let mut discounts: Vec<InvoiceDiscount> = Vec::with_capacity(code_rows.len());
    for r in &code_rows {
        discounts.push(InvoiceDiscount {
            code: r.try_get("code")?,
            amount: r.try_get("amount")?,
        });
    }
    let cancelled = order.status == "cancelled";
    Ok(Json(ApiResponse::new(InvoiceData {
        order_number: order.order_number.clone(),
        order_id: order.id.clone(),
        status: order.status.clone(),
        cancelled,
        note: if cancelled {
            Some("This order was cancelled — do not pay this invoice.".to_string())
        } else {
            None
        },
        // B3-24: tax is 0 — no tax/VAT is computed or collected yet.
        tax: 0,
        placed_at: order.placed_at.clone(),
        buyer: InvoiceBuyer {
            name: buyer_name,
            email: buyer_email,
            recipient: order.recipient.clone(),
            phone: order.phone.clone(),
            address: order.address.clone(),
            city: order.city.clone(),
        },
        store: InvoiceStore {
            id: order.store_id.clone(),
            name: detail.store_name.clone(),
        },
        items: detail.items,
        subtotal: order.subtotal,
        discounts,
        discount_total: order.discount_total,
        shipping_fee: order.shipping_fee,
        shipping_method: order.shipping_method.clone(),
        coins_used: order.coins_used,
        coins_discount: order.coins_discount,
        total: order.total,
        payment_method: order.payment_method.clone(),
    })))
}

// ---------------------------------------------------------------------------
// Buyer protection
// ---------------------------------------------------------------------------

/// Parse a SQLite `datetime('now')` timestamp ("YYYY-MM-DD HH:MM:SS", UTC).
fn parse_db_time(s: &str) -> Option<DateTime<Utc>> {
    NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|ndt| Utc.from_utc_datetime(&ndt))
}

async fn protection(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<ProtectionInfo>>> {
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order.clone()).await?;
    // Delivery time = the `delivered` history row; `completed` counts as
    // delivered (frontend rule). Fall back to updated_at when the history
    // has no delivery row (should not happen for live orders).
    let delivered_at = detail
        .history
        .iter()
        .find(|h| h.status == "delivered")
        .or_else(|| detail.history.iter().find(|h| h.status == "completed"))
        .and_then(|h| parse_db_time(&h.at))
        .or_else(|| parse_db_time(&order.updated_at));
    let now = Utc::now();
    let (covered, status, coverage_ends_at, actions, note) = match order.status.as_str() {
        "cancelled" => (
            false,
            "cancelled",
            None,
            vec![],
            "This order was cancelled, so buyer protection no longer applies.".to_string(),
        ),
        "delivered" | "completed" => match delivered_at {
            Some(delivered) => {
                let ends = delivered + Duration::days(PROTECTION_DAYS);
                if now <= ends {
                    (
                        true,
                        "covered",
                        Some(ends.format("%Y-%m-%dT%H:%M:%SZ").to_string()),
                        vec![
                            "refund".to_string(),
                            "return".to_string(),
                            "dispute".to_string(),
                        ],
                        format!(
                            "Covered: full refund if the order doesn't arrive or isn't as described. Coverage ends {ends}.",
                            ends = ends.format("%Y-%m-%d")
                        ),
                    )
                } else {
                    (
                        false,
                        "expired",
                        Some(ends.format("%Y-%m-%dT%H:%M:%SZ").to_string()),
                        vec!["dispute".to_string()],
                        format!(
                            "The 7-day protection window ended {}. You can still open a dispute.",
                            ends.format("%Y-%m-%d")
                        ),
                    )
                }
            }
            None => (
                false,
                "not_delivered",
                None,
                vec!["dispute".to_string()],
                "Delivered, but no delivery timestamp was recorded — open a dispute and support will check.".to_string(),
            ),
        },
        _ => (
            false,
            "not_delivered",
            None,
            vec!["dispute".to_string()],
            "Protection starts once the order is delivered and lasts 7 days after delivery. If it never arrives, open a dispute.".to_string(),
        ),
    };
    Ok(Json(ApiResponse::new(ProtectionInfo {
        order_id: order.id.clone(),
        order_number: order.order_number.clone(),
        covered,
        status: status.to_string(),
        coverage_ends_at,
        eligible_actions: actions,
        note,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    fn test_user() -> AuthUser {
        AuthUser {
            user_id: "00000000-0000-4000-8000-000000000001".to_string(),
            email: "orders-test-buyer@nook.test".to_string(),
            role: "buyer".to_string(),
        }
    }

    async fn test_pool() -> (SqlitePool, AppState) {
        let dir = std::env::temp_dir().join(format!("nook-w4-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".to_string(),
        };
        (pool, state)
    }

    async fn seed_shop(pool: &SqlitePool) {
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('00000000-0000-4000-8000-000000000001', 'orders-test-buyer@nook.test', 'x', 'Test Buyer', 'buyer')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, name, slug, type, status) VALUES
             ('urban', 'Urban Thread Co.', 'urban', 'marketplace', 'active'),
             ('forma', 'Forma Supply', 'forma', 'marketplace', 'active')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO categories (id, name) VALUES ('home', 'Home')")
            .execute(pool)
            .await
            .unwrap();
        // p1: ৳1000, stock 10, bundle 2 × 900. p2: ৳500, stock 5, other store.
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock,
                 bundle_qty, bundle_unit)
             VALUES ('p1', 'urban', 'home', 'Widget', 1000, 1000, 10, 2, 900),
                    ('p2', 'forma', 'home', 'Gadget', 500, 500, 5, NULL, NULL)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active)
             VALUES ('c-nook10', 'NOOK10', 'percent', 10, 0, 0, 'sitewide', 500, 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, phone, address_line, city, is_default)
             VALUES ('a1', '00000000-0000-4000-8000-000000000001', 'Demo Buyer', '01700000000', '1 Test Road', 'Dhaka', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
        // 1000 coins in the wallet (check-in).
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, balance_after)
             VALUES ('l1', '00000000-0000-4000-8000-000000000001', 1000, 'checkin', 1000)",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    async fn add_cart(pool: &SqlitePool, product_id: &str, qty: i64) {
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty)
             VALUES ('00000000-0000-4000-8000-000000000001', ?, NULL, ?)",
        )
        .bind(product_id)
        .bind(qty)
        .execute(pool)
        .await
        .unwrap();
    }

    fn product_stock<'a>(
        pool: &'a SqlitePool,
        id: &'a str,
    ) -> impl std::future::Future<Output = i64> + 'a {
        let pool = pool.clone();
        let id = id.to_string();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT stock FROM products WHERE id = ?")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    }

    #[tokio::test]
    async fn full_checkout_flow_single_store() {
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        // 2 × p1 at the bundle price 900 → subtotal 1800.
        add_cart(&pool, "p1", 2).await;

        // Preview: NOOK10 = 10% of 1800 = 180; coins 1000 → ৳100 off;
        // subtotal 1800 ≥ 1500 → Standard free. Total 1800−180−100 = 1520.
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["nook10".into()]),
                use_coins: Some(true),
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.subtotal, 1800);
        assert_eq!(preview.data.discount_total, 180);
        assert_eq!(preview.data.coins_discount, 100);
        assert_eq!(preview.data.coins_spent, 1000);
        assert_eq!(preview.data.shipping_fee, 0);
        assert_eq!(preview.data.total, 1520);

        // Checkout.
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["NOOK10".into()]),
                use_coins: Some(true),
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 1);
        let order = &placed.data.orders[0].order;
        assert!(order.order_number.starts_with("NK-"));
        assert_eq!(order.status, "placed");
        assert_eq!(order.subtotal, 1800);
        assert_eq!(order.discount_total, 180);
        assert_eq!(order.coins_used, 1000);
        assert_eq!(order.coins_discount, 100);
        assert_eq!(order.shipping_fee, 0);
        assert_eq!(order.total, 1520);
        assert_eq!(order.recipient.as_deref(), Some("Demo Buyer"));
        assert_eq!(order.city.as_deref(), Some("Dhaka"));
        assert_eq!(placed.data.orders[0].items.len(), 1);
        assert_eq!(placed.data.orders[0].items[0].unit_price, 900); // bundle price
        assert_eq!(placed.data.orders[0].history.len(), 1);
        assert_eq!(placed.data.orders[0].history[0].status, "placed");

        // Stock decremented, cart cleared, redemption + coins spend recorded.
        assert_eq!(product_stock(&pool, "p1").await, 8);
        let cart_left: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM carts WHERE user_id = '00000000-0000-4000-8000-000000000001'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(cart_left, 0);
        let redemptions: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = 'c-nook10'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(redemptions, 1);
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 0);

        // Cancel restores stock and refunds the coins.
        let cancelled = cancel_order(State(state.clone()), test_user(), Path(order.id.clone()))
            .await
            .unwrap();
        assert_eq!(cancelled.data.order.status, "cancelled");
        assert_eq!(product_stock(&pool, "p1").await, 10);
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 1000);
        // Second cancel is a conflict.
        assert!(
            cancel_order(State(state.clone()), test_user(), Path(order.id.clone()))
                .await
                .is_err()
        );
    }

    #[tokio::test]
    async fn checkout_splits_per_store_and_charges_shipping_once() {
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        // p1 ×1 (urban, 1000) + p2 ×1 (forma, 500) → subtotal 1500.
        add_cart(&pool, "p1", 1).await;
        add_cart(&pool, "p2", 1).await;
        // Preview in Chattogram, subtotal exactly 1500 → Standard free.
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: None,
                city: Some("Chattogram".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                use_coins: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.subtotal, 1500);
        assert_eq!(preview.data.shipping_fee, 0);

        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: Some("01800000000".into()),
                shipping_method: Some("express".into()),
                coupon_codes: None,
                use_coins: None,
                payment_method: Some("bkash".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2);
        // Express on a free-Standard cart = 90, charged once, on the first order.
        let total_shipping: i64 = placed
            .data
            .orders
            .iter()
            .map(|o| o.order.shipping_fee)
            .sum();
        assert_eq!(total_shipping, 90);
        let grand: i64 = placed.data.orders.iter().map(|o| o.order.total).sum();
        assert_eq!(grand, 1500 + 90);
        assert_eq!(product_stock(&pool, "p2").await, 4);
    }

    #[tokio::test]
    async fn checkout_fails_409_when_stock_changed() {
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 5).await;
        // Stock drops below the cart qty before checkout.
        sqlx::query("UPDATE products SET stock = 2 WHERE id = 'p1'")
            .execute(&pool)
            .await
            .unwrap();
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: None,
                coupon_codes: None,
                use_coins: None,
                payment_method: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        // Nothing was created and stock is untouched by the failed checkout.
        assert_eq!(product_stock(&pool, "p1").await, 2);
        let orders: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM orders")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(orders, 0);
    }

    #[tokio::test]
    async fn preview_rejects_nothing_but_checkout_rejects_bad_coupon() {
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: None,
                city: None,
                shipping_method: None,
                coupon_codes: Some(vec!["NOPE123".into()]),
                use_coins: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.discounts.len(), 1);
        assert!(!preview.data.discounts[0].applies);
        // B3-10: the preview marks the order unplaceable for the bad code.
        assert!(!preview.data.placeable);
        assert!(preview.data.placeable_reason.is_some());
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: None,
                coupon_codes: Some(vec!["NOPE123".into()]),
                use_coins: None,
                payment_method: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn coupon_single_use_second_checkout_400s() {
        // B3-01 / B5-01: NOOK10 discounts the first checkout and the
        // second checkout with the same code is a 400, with exactly one
        // redemption row.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let body = || CheckoutBody {
            address_id: "a1".into(),
            city: None,
            phone: None,
            shipping_method: Some("standard".into()),
            coupon_codes: Some(vec!["NOOK10".into()]),
            use_coins: None,
            payment_method: Some("cod".into()),
        };
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(body()),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 1);
        assert_eq!(placed.data.orders[0].order.discount_total, 100);
        // Second checkout, fresh cart, same code.
        add_cart(&pool, "p1", 1).await;
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(body()),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::BadRequest(_)),
            "second NOOK10 checkout must be 400, got {err:?}"
        );
        let redemptions: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = 'c-nook10'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(redemptions, 1);
        // Preview also marks the order unplaceable for the redeemed code.
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["NOOK10".into()]),
                use_coins: None,
            }),
        )
        .await
        .unwrap();
        assert!(!preview.data.placeable);
        assert!(preview
            .data
            .placeable_reason
            .as_deref()
            .unwrap_or("")
            .contains("already redeemed"));
    }

    #[tokio::test]
    async fn concurrent_double_cancel_restores_stock_once() {
        // B3-02: two parallel cancels of one order: exactly one wins,
        // the other 409s, and stock is restored exactly once.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        assert_eq!(product_stock(&pool, "p1").await, 9);
        let (a, b) = tokio::join!(
            cancel_order(State(state.clone()), test_user(), Path(order_id.clone())),
            cancel_order(State(state.clone()), test_user(), Path(order_id.clone())),
        );
        assert!(
            (a.is_ok() && matches!(b, Err(ApiError::Conflict(_))))
                || (b.is_ok() && matches!(a, Err(ApiError::Conflict(_)))),
            "exactly one cancel must win: {a:?} / {b:?}"
        );
        assert_eq!(product_stock(&pool, "p1").await, 10);
    }

    #[tokio::test]
    async fn coins_used_is_exact_not_truncated() {
        // B3-04: a ৳35 coins discount spends 350 coins (not 300), and a
        // cancel refunds all 350.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock)
             VALUES ('p35', 'urban', 'home', 'Cheap', 35, 35, 10)",
        )
        .execute(&pool)
        .await
        .unwrap();
        add_cart(&pool, "p35", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                use_coins: Some(true),
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order = &placed.data.orders[0].order;
        assert_eq!(order.coins_discount, 35);
        assert_eq!(order.coins_used, 350);
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 650);
        let _ = cancel_order(State(state.clone()), test_user(), Path(order.id.clone()))
            .await
            .unwrap();
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 1000);
    }

    #[tokio::test]
    async fn idempotency_key_replay_returns_original_orders() {
        // B3-06: same Idempotency-Key + same checkout returns the original
        // orders and creates nothing new — even after the cart is empty.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let mut headers = HeaderMap::new();
        headers.insert("Idempotency-Key", "key-1".parse().unwrap());
        let body = CheckoutBody {
            address_id: "a1".into(),
            city: None,
            phone: None,
            shipping_method: Some("standard".into()),
            coupon_codes: None,
            use_coins: None,
            payment_method: Some("cod".into()),
        };
        let first = checkout(
            State(state.clone()),
            test_user(),
            headers.clone(),
            Json(CheckoutBody {
                address_id: body.address_id.clone(),
                city: None,
                phone: None,
                shipping_method: body.shipping_method.clone(),
                coupon_codes: None,
                use_coins: None,
                payment_method: body.payment_method.clone(),
            }),
        )
        .await
        .unwrap();
        let first_id = first.data.orders[0].order.id.clone();
        // Cart is now empty; a replay must still return the original order.
        let replay = checkout(
            State(state.clone()),
            test_user(),
            headers,
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(replay.data.orders.len(), 1);
        assert_eq!(replay.data.orders[0].order.id, first_id);
        let orders: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM orders")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(orders, 1);
    }

    #[tokio::test]
    async fn order_numbers_unique_under_concurrent_checkouts() {
        // B3-13: two concurrent checkouts for different buyers get
        // distinct order numbers from the counter row (no COUNT(*) race).
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        // Second buyer with their own address + cart.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('00000000-0000-4000-8000-000000000002', 'two@nook.test', 'x', 'Two', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, phone, address_line, city, is_default)
             VALUES ('a2', '00000000-0000-4000-8000-000000000002', 'Two', '01800000000', '2 Test Road', 'Dhaka', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        add_cart(&pool, "p1", 1).await;
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty)
             VALUES ('00000000-0000-4000-8000-000000000002', 'p2', NULL, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let other = AuthUser {
            user_id: "00000000-0000-4000-8000-000000000002".to_string(),
            email: "two@nook.test".to_string(),
            role: "buyer".to_string(),
        };
        let mk_body = |addr: &str| CheckoutBody {
            address_id: addr.into(),
            city: None,
            phone: None,
            shipping_method: Some("standard".into()),
            coupon_codes: None,
            use_coins: None,
            payment_method: Some("cod".into()),
        };
        let (a, b) = tokio::join!(
            checkout(
                State(state.clone()),
                test_user(),
                HeaderMap::new(),
                Json(mk_body("a1"))
            ),
            checkout(
                State(state.clone()),
                other,
                HeaderMap::new(),
                Json(mk_body("a2"))
            ),
        );
        let a = a.unwrap();
        let b = b.unwrap();
        let n_a = &a.data.orders[0].order.order_number;
        let n_b = &b.data.orders[0].order.order_number;
        assert_ne!(
            n_a, n_b,
            "concurrent checkouts must not share an order number"
        );
        assert!(n_a.starts_with("NK-") && n_b.starts_with("NK-"));
    }

    #[tokio::test]
    async fn protection_window_rule() {
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: "a1".into(),
                city: None,
                phone: None,
                shipping_method: None,
                coupon_codes: None,
                use_coins: None,
                payment_method: None,
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        // Not delivered yet: not covered, only dispute.
        let p = protection(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        assert!(!p.data.covered);
        assert_eq!(p.data.status, "not_delivered");
        assert_eq!(p.data.eligible_actions, vec!["dispute"]);
        // Mark delivered just now → covered for 7 days.
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, note, at)
             VALUES (?, ?, 'delivered', 'Delivered', datetime('now'))",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .execute(&pool)
        .await
        .unwrap();
        let p = protection(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        assert!(p.data.covered);
        assert_eq!(p.data.status, "covered");
        assert!(p.data.coverage_ends_at.is_some());
        assert_eq!(p.data.eligible_actions, vec!["refund", "return", "dispute"]);
        // Foreign user gets 404, not the order.
        let stranger = AuthUser {
            user_id: "00000000-0000-4000-8000-000000000099".to_string(),
            email: "x@y.test".to_string(),
            role: "buyer".to_string(),
        };
        let err = get_order(State(state.clone()), stranger, Path(order_id.clone()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
    }
}
