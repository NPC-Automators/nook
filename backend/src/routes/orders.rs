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

use crate::auth::{require_role, AuthUser, ROLE_ADMIN};
use crate::error::{ApiError, Result};
use crate::models::order::{
    InvoiceBuyer, InvoiceData, InvoiceDiscount, InvoiceStore, Order, OrderDetail, OrderItem,
    OrderStatusEntry, ProtectionInfo,
};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::pricing::{
    apply_coupons, clamp_qty, coins_discount, coupon_discount_for, grand_total, shipping_fee_for,
    subtotal, validate_stacking, Coupon, PricedLine,
};
use crate::ratelimit::{check_rate, limits::CHECKOUT_PER_MIN};
use crate::state::AppState;

use super::cart::{
    coins_balance, coupon_owners, fetch_coupons, load_cart_lines, load_cart_lines_with_unavailable,
    normalize_code, CartLineRow, UnavailableLine,
};
use super::coins::grant_delivery_coins;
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
        .route("/api/v1/orders/:id", get(get_order).delete(delete_order))
        .route("/api/v1/orders/:id/cancel", post(cancel_order))
        .route("/api/v1/orders/:id/confirm-receipt", post(confirm_receipt))
        .route("/api/v1/orders/:id/invoice", get(invoice))
        .route("/api/v1/orders/:id/protection", get(protection))
        .route("/api/v1/orders/maintenance/sweep", post(maintenance_sweep))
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
/// Buyer-protection windows after delivery (slice B2, X-09 — AliExpress
/// parity): 15 days for general issues, 90 days for non-receipt
/// (Bangladesh = "Other countries"). Must match `routes::disputes`.
pub const PROTECTION_DAYS_GENERAL: i64 = 15;
pub const PROTECTION_DAYS_NON_RECEIPT: i64 = 90;
/// Ship-by deadline: the seller has this many days from placement to
/// ship (slice B2, PK-E C-27). Set at checkout; see
/// [`sweep_overdue_orders`].
pub const SHIP_BY_DAYS: i64 = 3;

// ---------------------------------------------------------------------------
// Checkout inputs / outputs
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct CheckoutPreviewBody {
    address_id: Option<String>,
    city: Option<String>,
    shipping_method: Option<String>,
    coupon_codes: Option<Vec<String>>,
    /// Singular alias for `coupon_codes` (backend phase, audit P1-2):
    /// clients sending `{"coupon_code": "X"}` used to lose the discount
    /// silently (serde dropped the unknown field). Merged into the
    /// list before cleaning; see `merge_coupon_code`.
    #[serde(default)]
    coupon_code: Option<String>,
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
    /// Optional-in-struct on purpose (FIX2-B1, L2-D N10): a missing
    /// field must be a friendly 400 ("delivery address is required"),
    /// not Axum's raw 422 "missing field `address_id`". The handler
    /// rejects `None`/blank below, same style as the phone error.
    #[serde(default)]
    address_id: Option<String>,
    phone: Option<String>,
    /// Optional city override, same as the preview body (B3-05): when
    /// given, checkout prices shipping from this city, not the address.
    city: Option<String>,
    shipping_method: Option<String>,
    coupon_codes: Option<Vec<String>>,
    /// Singular alias for `coupon_codes` (backend phase, audit P1-2):
    /// see `CheckoutPreviewBody::coupon_code`.
    #[serde(default)]
    coupon_code: Option<String>,
    use_coins: Option<bool>,
    payment_method: Option<String>,
}

#[derive(Debug, Serialize)]
struct CheckoutResponse {
    orders: Vec<OrderDetail>,
    /// Cart lines that were excluded from the order because their
    /// product is no longer available (deleted/drafted), so the UI can
    /// show a notice naming them instead of failing the whole cart.
    /// Omitted when empty.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    unavailable_lines: Vec<UnavailableLine>,
}

/// Merge the singular `coupon_code` alias into the `coupon_codes`
/// list (backend phase, audit P1-2). Backward-compatible: a client
/// sending only the singular form gets the discount instead of
/// silently losing it. The singular code goes first and
/// `clean_coupon_codes` dedupes, so sending both forms with the same
/// code still redeems it once. No `deny_unknown_fields` — that would
/// 400 every other unknown field on checkout.
fn merge_coupon_code(codes: Option<Vec<String>>, singular: Option<String>) -> Option<Vec<String>> {
    let mut out = codes.unwrap_or_default();
    if let Some(code) = singular {
        if !code.trim().is_empty() {
            out.insert(0, code);
        }
    }
    Some(out)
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
    // Coupons bound to another user (coins-exchange issues, migration
    // 007 `user_coupons`) are unknown to this user.
    let owners = coupon_owners(
        pool,
        &fetched.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
    )
    .await?;
    for code in codes {
        match fetched.iter().find(|c| c.coupon.code == *code) {
            Some(db) => {
                if owners.get(&db.id).is_some_and(|o| o != user_id) {
                    if strict_coupons {
                        return Err(ApiError::BadRequest(format!(
                            "coupon {code} is unknown, inactive or expired"
                        )));
                    }
                    placeable = false;
                    // L8-J1: preview wording is plain buyer language —
                    // no coupon code (the strict-checkout 400 above
                    // still names the code for the API caller).
                    placeable_reason =
                        Some("That promo code isn't valid for this order.".to_string());
                    discounts.push(crate::pricing::CouponDiscount {
                        code: code.clone(),
                        amount: 0,
                        applies: false,
                        reason: Some("unknown, inactive or expired code".to_string()),
                    });
                    continue;
                }
                if redeemed_ids.contains(&db.id) {
                    placeable = false;
                    // L8-J1: plain buyer language, no coupon code.
                    // (Keeps the "already redeemed" phrase the
                    // preview test pins.)
                    placeable_reason = Some("This coupon was already redeemed.".to_string());
                    if strict_coupons {
                        return Err(ApiError::BadRequest(format!(
                            "coupon {code} was already redeemed"
                        )));
                    }
                    // FIX-B1: preview must not promise a discount
                    // checkout refuses. Report the code as
                    // non-applying with amount 0 and do NOT add it to
                    // `coupons`, so `apply_coupons` cannot price it
                    // with applies:true.
                    discounts.push(crate::pricing::CouponDiscount {
                        code: code.clone(),
                        amount: 0,
                        applies: false,
                        reason: Some("coupon already redeemed".to_string()),
                    });
                    continue;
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
                // L8-J1: plain buyer language, no coupon code.
                placeable_reason = Some("That promo code isn't valid for this order.".to_string());
                discounts.push(crate::pricing::CouponDiscount {
                    code: code.clone(),
                    amount: 0,
                    applies: false,
                    reason: Some("unknown, inactive or expired code".to_string()),
                });
            }
        }
    }
    // 1+1+1 stacking (PK-E C-17, migration 007): at most one platform
    // + one store + one Select coupon. Preview marks the order
    // unplaceable; checkout (strict) 400s — enforced in both paths
    // below via `strict_coupons`.
    if let Err(msg) = validate_stacking(&coupons) {
        if strict_coupons {
            return Err(ApiError::BadRequest(msg));
        }
        if placeable {
            placeable = false;
            placeable_reason = Some(msg);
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
        for coupon in coupons.iter() {
            if coupon_discount_for(coupon, &priced, cart_subtotal) == 0 {
                placeable = false;
                // L8-J1: plain buyer language, no coupon code. The
                // per-code reason still shows in the applied-coupons
                // list; the banner stays code-free.
                placeable_reason =
                    Some("One of your coupons doesn't apply to this cart.".to_string());
                break;
            }
        }
    }
    discounts.extend(breakdown.discounts);
    let discount_total = discounts.iter().map(|d| d.amount).sum::<i64>();
    let balance = coins_balance(pool, user_id).await?;
    let coins = if use_coins {
        coins_discount(balance, cart_subtotal - discount_total, cart_subtotal)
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
    let codes = clean_coupon_codes(merge_coupon_code(body.coupon_codes, body.coupon_code))?;
    let shipping_method = clean_shipping_method(body.shipping_method)?;
    let lines = load_cart_lines(&state.pool, &auth.user_id).await?;
    if lines.is_empty() {
        return Err(ApiError::BadRequest("cart is empty".into()));
    }
    // Loop 3 W3: a blank address_id is a friendly 400, exactly like
    // checkout ("delivery address is required") — not the 404 that
    // `resolve_city` would produce for the empty id.
    if let Some(aid) = body.address_id.as_deref() {
        if aid.trim().is_empty() {
            return Err(ApiError::BadRequest("delivery address is required".into()));
        }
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
    // Abuse cap (2026-11-29 audit): checkout had no rate limit.
    check_rate("checkout", &auth.user_id, CHECKOUT_PER_MIN)?;
    let codes = clean_coupon_codes(merge_coupon_code(body.coupon_codes, body.coupon_code))?;
    let shipping_method = clean_shipping_method(body.shipping_method)?;
    let use_coins = body.use_coins.unwrap_or(false);

    // B3-06: replay of a previous checkout with the same key returns the
    // original orders instead of creating a second order.
    let idem_key = idempotency_key(&headers);
    if let Some(key) = &idem_key {
        if let Some(ids) = lookup_idempotency(&state.pool, &auth.user_id, key).await? {
            let orders = load_stored_orders(&state.pool, &auth.user_id, &ids).await?;
            return Ok(Json(ApiResponse::new(CheckoutResponse {
                orders,
                unavailable_lines: vec![],
            })));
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
                    return Ok(Json(ApiResponse::new(CheckoutResponse {
                        orders,
                        unavailable_lines: vec![],
                    })));
                }
                return Err(ApiError::Conflict(
                    "checkout with this Idempotency-Key is already in progress".into(),
                ));
            }
            return Err(ApiError::from(e));
        }
    }

    // FIX2-B1 (L2-D N10): no delivery address is a friendly 400, not
    // a raw 422 — same style as "a phone number is required for
    // delivery" below.
    let Some(address_id) = body
        .address_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Err(ApiError::BadRequest("delivery address is required".into()));
    };

    // 1. Address must exist and belong to the buyer (404 otherwise).
    let addr_row = sqlx::query(
        "SELECT recipient, phone, address_line, city FROM addresses
         WHERE id = ? AND user_id = ?",
    )
    .bind(address_id)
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
    // B3-15 (amended FIX-B1): a phone is required and must be a valid
    // Bangladeshi mobile number, same rule as the frontend. The body
    // phone wins; when it is absent, the saved address's phone is the
    // fallback — a checkout with no phone anywhere is still a 400.
    let phone = body
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .map(str::to_string)
        .or_else(|| {
            address
                .phone
                .as_deref()
                .map(str::trim)
                .filter(|p| !p.is_empty())
                .map(str::to_string)
        })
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
    // is EXCLUDED from the order (and named in the response) instead of
    // failing the whole checkout — one dead line must not block the
    // rest of the cart.
    let (lines, unavailable) = load_cart_lines_with_unavailable(&mut *tx, &auth.user_id).await?;
    if lines.is_empty() {
        if !unavailable.is_empty() {
            let ids: Vec<String> = unavailable.iter().map(|u| u.product_id.clone()).collect();
            return Err(ApiError::BadRequest(format!(
                "all items in your cart are no longer available: {}",
                ids.join(", ")
            )));
        }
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
        // Slice B2 (PK-E C-27): the seller has SHIP_BY_DAYS days from
        // placement to ship; past that, an unshipped order is
        // auto-cancelled by the sweep (never a shipped one).
        let ship_by = (Utc::now() + Duration::days(SHIP_BY_DAYS))
            .format("%Y-%m-%d %H:%M:%S")
            .to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status,
                 subtotal, discount_total, shipping_fee, coins_used, coins_discount,
                 total, recipient, phone, address, city, shipping_method, payment_method,
                 ship_by)
             VALUES (?, ?, ?, ?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        .bind(&ship_by)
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
                refund_total: 0,
                recipient: Some(address.recipient.clone()),
                phone: Some(phone.clone()),
                address: Some(address.address_line.clone()),
                city: Some(city.clone()),
                shipping_method: shipping_method.clone(),
                payment_method: Some(payment_method.clone()),
                // Per-order shipping (slice B2, PK-E C-11): the method
                // and fee actually charged for THIS order are stored on
                // the order row at checkout (fee lands on the first
                // store's order; the other orders carry 0). The
                // Economy=Standard fee rule (60 Dhaka / 120 elsewhere,
                // free at >= 1500) is the pricing default in
                // `pricing::shipping_fee_for`; an order's stored fee is
                // authoritative once written, and the seller may adjust
                // it pre-shipment via PATCH /seller/orders/:id/shipping.
                carrier: None,
                tracking_number: None,
                ship_by: Some(ship_by),
                deleted: false,
                deleted_at: None,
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

    // 7. Coupon redemptions: exactly ONE row per (user, coupon) per
    // checkout (Loop 4 P0). `coupon_shares` has one entry per (coupon,
    // store) with a share > 0, so a sitewide coupon on a multi-store
    // cart used to insert one row per store — the 2nd insert violated
    // the 005 UNIQUE(user_id, coupon_id) index and rolled the whole
    // checkout back with 400 "already redeemed", even though the
    // preview had promised the discount. The per-store discount split
    // is still kept for accounting in each order's discount_total;
    // the redemption row records the first store-order the coupon
    // discounted and that order's share, so the invoice line for that
    // order matches its discount_total exactly. Loop 5 (migration
    // 019): the per-order invoice lines live in `order_coupons`
    // (one row per share, inserted in the loop below), so EVERY
    // order's invoice shows its coupon line. B3-01: single-use is
    // enforced in build_breakdown_in_tx, and the 005
    // UNIQUE(user_id, coupon_id) index is the backstop — a race that
    // slips past the check maps to 400 here, never 500.
    // `coupon_shares` is coupon-major, store-minor, so the first entry
    // per code is the first store with a share.
    let mut redeemed_codes: HashSet<&str> = HashSet::new();
    for (code, store_idx, amount) in &coupon_shares {
        let Some(db) = fetched.iter().find(|c| c.coupon.code == *code) else {
            continue;
        };
        let order_id = created
            .get(*store_idx)
            .map(|o| o.order.id.clone())
            .or_else(|| first_order_id.clone());
        // Loop 5 (migration 019): per-order coupon application — EVERY
        // store-order that got a discount share records its own row,
        // so the invoice builder can show the coupon line on every
        // order, not just the one carrying the single redemption row
        // below. This insert is per (order, coupon) share, so it never
        // touches the UNIQUE(user_id, coupon_id) redemption rule.
        sqlx::query(
            "INSERT INTO order_coupons (id, order_id, coupon_id, code, amount)
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .bind(&db.id)
        .bind(code)
        .bind(amount)
        .execute(&mut *tx)
        .await?;
        if !redeemed_codes.insert(code.as_str()) {
            continue;
        }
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

    // 9. Clear only the ORDERED lines from the cart. Unavailable
    // lines stay put (and are named in the response) so the buyer still
    // sees them instead of them silently vanishing. Unavailability is a
    // product-level property, so deleting by product id cannot touch an
    // unavailable line.
    if !lines.is_empty() {
        let placeholders = lines.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        let sql = format!("DELETE FROM carts WHERE user_id = ? AND product_id IN ({placeholders})");
        let mut q = sqlx::query(&sql).bind(&auth.user_id);
        for line in &lines {
            q = q.bind(&line.product_id);
        }
        q.execute(&mut *tx).await?;
    }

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
            Some(&format!("/commerce.html?view=order&id={}", o.order.id)),
        )
        .await;
    }
    // Loop 3 W3: notify each store owner that a new order was placed
    // on their store — the seller Notifications tab reads this feed
    // (GET /api/v1/notifications, seller-scoped by user). Best-effort,
    // same as the buyer notification above.
    for o in &created {
        if let Some(store_id) = &o.order.store_id {
            if let Ok(Some(owner)) =
                super::notifications::store_owner_id(&state.pool, store_id).await
            {
                let _ = notify(
                    &state.pool,
                    &owner,
                    "order",
                    &format!(
                        "New order {} on {}",
                        o.order.order_number,
                        o.store_name.clone().unwrap_or_default()
                    ),
                    &format!("৳{} · {} item(s)", o.order.total, o.items.len()),
                    Some(&o.order.id),
                    Some("/commerce.html?view=seller&tab=orders"),
                )
                .await;
            }
        }
    }
    Ok(Json(ApiResponse::new(CheckoutResponse {
        orders: created,
        unavailable_lines: unavailable,
    })))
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
    let owners = coupon_owners(
        &mut **tx,
        &fetched.iter().map(|c| c.id.clone()).collect::<Vec<_>>(),
    )
    .await?;
    let mut coupons: Vec<Coupon> = Vec::with_capacity(codes.len());
    for code in codes {
        match fetched.iter().find(|c| c.coupon.code == *code) {
            Some(db) => {
                // Migration 007: a coupon bound to another user
                // (coins-exchange issue) is unknown to this user.
                if owners.get(&db.id).is_some_and(|o| o != user_id) {
                    return Err(ApiError::BadRequest(format!(
                        "coupon {code} is unknown, inactive or expired"
                    )));
                }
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
    // 1+1+1 stacking (PK-E C-17, migration 007): at most one platform
    // + one store + one Select coupon per order — enforced here, not
    // in the frontend. A violation is a 400 carrying the same
    // plain-language reason the preview shows (L8-J1: no bucket name,
    // no coupon codes).
    if let Err(msg) = validate_stacking(&coupons) {
        return Err(ApiError::BadRequest(msg));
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
        coins_discount(balance, cart_subtotal - discount_total, cart_subtotal)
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
    // A missing payment_method is a 400 — it must never silently
    // default to COD.
    let raw = payment_method
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::BadRequest("payment_method is required".into()))?;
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
    /// Free-text search (PK-E C-32): matches order number, order id,
    /// product name on the order, or store name. Case-insensitive,
    /// scoped to the authenticated buyer.
    search: Option<String>,
    /// Date range on the placed date, `YYYY-MM-DD` (PK-E C-32).
    from: Option<String>,
    to: Option<String>,
    /// `?deleted=true` lists only soft-deleted orders (slice B2);
    /// default (absent/false) hides them.
    deleted: Option<bool>,
    /// Pagination (kept flat here, NOT `#[serde(flatten)]` — flattened
    /// structs fail to parse `?page=2&per_page=20` under serde_urlencoded).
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

impl OrderListQuery {
    fn pagination(&self) -> Pagination {
        Pagination {
            page: self.page,
            per_page: self.per_page,
        }
    }
}

/// Escape a user search term for a LIKE pattern (`%`, `_` and `\` are
/// literal, not wildcards).
fn escape_like(term: &str) -> String {
    let mut out = String::with_capacity(term.len());
    for c in term.chars() {
        if c == '%' || c == '_' || c == '\\' {
            out.push('\\');
        }
        out.push(c);
    }
    out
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
        refund_total: r.try_get("refund_total").unwrap_or(0),
        recipient: r.try_get("recipient")?,
        phone: r.try_get("phone")?,
        address: r.try_get("address")?,
        city: r.try_get("city")?,
        shipping_method: r.try_get("shipping_method")?,
        payment_method: r.try_get("payment_method")?,
        carrier: r.try_get("carrier").unwrap_or(None),
        tracking_number: r.try_get("tracking_number").unwrap_or(None),
        ship_by: r.try_get("ship_by").unwrap_or(None),
        deleted: r.try_get::<i64, _>("deleted").unwrap_or(0) != 0,
        deleted_at: r.try_get("deleted_at").unwrap_or(None),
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
    let search = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(s) = search {
        if s.len() > 100 {
            return Err(ApiError::BadRequest(
                "search is too long (max 100 chars)".into(),
            ));
        }
    }
    // PK-E C-32: ?from= / ?to= are YYYY-MM-DD dates on the placed date.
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
    let from = parse_date(&q.from, "from")?;
    let to = parse_date(&q.to, "to")?;
    if let (Some(f), Some(t)) = (&from, &to) {
        if f > t {
            return Err(ApiError::BadRequest("from must not be after to".into()));
        }
    }
    // Check-on-read auto-cancel (PK-E C-27): an overdue unshipped order
    // is cancelled before the list is built, so the list never shows a
    // stale placed order past its ship-by date.
    let _ = sweep_overdue_orders(&state.pool).await;
    let show_deleted = q.deleted.unwrap_or(false);
    let pagination = q.pagination();
    let per_page = pagination.normalized().1;
    let offset = pagination.offset();
    // Dynamic WHERE, binds in fixed order: search (×4) → from → to →
    // status → limit → offset. The search matches order number / order
    // id / product name on the order / store name.
    let search_sql = search.map(|_| {
        " AND (o.order_number LIKE ? ESCAPE '\\' OR o.id LIKE ? ESCAPE '\\' \
         OR EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.name LIKE ? ESCAPE '\\') \
         OR EXISTS (SELECT 1 FROM stores s WHERE s.id = o.store_id AND s.name LIKE ? ESCAPE '\\'))"
    });
    let from_sql = from.as_deref().map(|_| " AND date(o.placed_at) >= ?");
    let to_sql = to.as_deref().map(|_| " AND date(o.placed_at) <= ?");
    let status_sql = q.status.as_deref().map(|_| " AND o.status = ?");
    let deleted_sql = if show_deleted {
        " AND o.deleted = 1"
    } else {
        " AND o.deleted = 0"
    };
    let where_sql = format!(
        "WHERE o.user_id = ?{}{}{}{}{}",
        search_sql.unwrap_or(""),
        from_sql.unwrap_or(""),
        to_sql.unwrap_or(""),
        status_sql.unwrap_or(""),
        deleted_sql
    );
    let count_sql = format!("SELECT COUNT(*) FROM orders o {where_sql}");
    let mut count_q = sqlx::query_scalar::<_, i64>(&count_sql).bind(&auth.user_id);
    if let Some(s) = search {
        let pat = format!("%{}%", escape_like(s));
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
    if let Some(status) = &q.status {
        count_q = count_q.bind(status);
    }
    let total: i64 = count_q.fetch_one(&state.pool).await?;
    let list_sql = format!(
        "SELECT o.* FROM orders o {where_sql} \
         ORDER BY o.placed_at DESC, o.order_number DESC LIMIT ? OFFSET ?"
    );
    let mut list_q = sqlx::query(&list_sql).bind(&auth.user_id);
    if let Some(s) = search {
        let pat = format!("%{}%", escape_like(s));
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
    if let Some(status) = &q.status {
        list_q = list_q.bind(status);
    }
    let rows = list_q
        .bind(per_page as i64)
        .bind(offset as i64)
        .fetch_all(&state.pool)
        .await?;
    let mut items = Vec::with_capacity(rows.len());
    for r in &rows {
        items.push(order_from_row(r)?);
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

/// Load an order the caller owns (foreign users' orders are 404, not
/// 403). Soft-deleted orders are 404 here too — they are only visible
/// under `GET /orders?deleted=true`.
async fn load_own_order(pool: &SqlitePool, user_id: &str, order_id: &str) -> Result<Order> {
    let row = sqlx::query("SELECT * FROM orders WHERE id = ? AND user_id = ? AND deleted = 0")
        .bind(order_id)
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    match row {
        Some(r) => order_from_row(&r),
        None => Err(ApiError::NotFound("order not found".into())),
    }
}

/// Load an own order INCLUDING soft-deleted ones (for the delete
/// handler, which must tell "already deleted" (409) apart from
/// "no such order" (404)).
async fn load_own_order_any(pool: &SqlitePool, user_id: &str, order_id: &str) -> Result<Order> {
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

// ---------------------------------------------------------------------------
// Ship-by auto-cancel (PK-E C-27) + maintenance sweep
// ---------------------------------------------------------------------------

/// Cancel every order that is still `placed`/`confirmed` past its
/// `ship_by` deadline. Each cancellation is its own transaction and
/// reuses the buyer-cancel restore path ([`restore_cancelled_order`]:
/// stock restored, spent coins refunded, history row written), so an
/// auto-cancel can never double-restore — the atomic status guard
/// (`WHERE status IN ('placed','confirmed')`) means a concurrent
/// buyer/seller cancel wins exactly once. Orders already shipped (or
/// further along) are NEVER touched, and rows with no `ship_by`
/// (legacy) have no deadline. Returns the number auto-cancelled.
///
/// Mechanism (documented, honest): there is no background worker in
/// this service, so the sweep runs (a) check-on-read — at the start of
/// the buyer `GET /orders` / `GET /orders/:id` and the seller order
/// reads — and (b) on demand via `POST /api/v1/orders/maintenance/sweep`
/// (any authenticated user may trigger it; it is idempotent).
pub(crate) async fn sweep_overdue_orders(pool: &SqlitePool) -> Result<u64> {
    let overdue: Vec<(String, String, i64)> = sqlx::query_as(
        "SELECT id, user_id, coins_used FROM orders \
         WHERE deleted = 0 AND status IN ('placed', 'confirmed') \
         AND ship_by IS NOT NULL AND ship_by <= datetime('now')",
    )
    .fetch_all(pool)
    .await?;
    let mut cancelled = 0u64;
    for (order_id, user_id, coins_used) in overdue {
        let mut tx = pool.begin().await?;
        let flipped = sqlx::query(
            "UPDATE orders SET status = 'cancelled', updated_at = datetime('now') \
             WHERE id = ? AND status IN ('placed', 'confirmed')",
        )
        .bind(&order_id)
        .execute(&mut *tx)
        .await?;
        if flipped.rows_affected() == 0 {
            tx.rollback().await?;
            continue; // A concurrent cancel won; nothing to restore.
        }
        restore_cancelled_order(&mut tx, &order_id, &user_id, coins_used).await?;
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, note) \
             VALUES (?, ?, 'cancelled', 'Auto-cancelled: not shipped by the ship-by date')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&order_id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        cancelled += 1;
    }
    Ok(cancelled)
}

#[derive(Debug, Serialize)]
struct SweepResult {
    auto_cancelled_orders: u64,
    escalated_disputes: u64,
    /// Products whose stored `rating`/`reviews_count` drifted from the
    /// live review rows and were healed by the sweep (full-scan
    /// 2026-12-06, FX3 — the self-heal for W05-H1 drift).
    products_ratings_recomputed: u64,
}

/// POST /api/v1/orders/maintenance/sweep — run the ship-by
/// auto-cancel sweep (and the dispute auto-escalation sweep) on demand.
/// Admin-only (backend phase, F-06): any authenticated user used to be
/// able to trigger it. Both sweeps are idempotent and only ever touch
/// orders/disputes that meet the documented rules. There is no
/// background worker; check-on-read covers the same sweeps on the
/// order/dispute reads. The sweep also heals drifted product
/// rating/review counts (see `recompute_all_product_ratings`) — the
/// one maintenance hook that can repair counts after a direct-DB
/// review cleanup.
async fn maintenance_sweep(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<SweepResult>>> {
    require_role(&auth, &[ROLE_ADMIN])?;
    let auto_cancelled = sweep_overdue_orders(&state.pool).await?;
    let escalated = crate::routes::disputes::escalate_overdue_disputes(&state.pool).await?;
    let ratings_recomputed =
        crate::routes::products::recompute_all_product_ratings(&state.pool).await?;
    Ok(Json(ApiResponse::new(SweepResult {
        auto_cancelled_orders: auto_cancelled,
        escalated_disputes: escalated,
        products_ratings_recomputed: ratings_recomputed,
    })))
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
    // Check-on-read auto-cancel (PK-E C-27) before loading, so a stale
    // placed order past ship-by is cancelled instead of shown.
    let _ = sweep_overdue_orders(&state.pool).await;
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order).await?;
    Ok(Json(ApiResponse::new(detail)))
}

/// POST /api/v1/orders/:id/confirm-receipt — the buyer confirms they
/// received the order. Only the buyer, only their own order, only from
/// `shipped` or `delivered` (→ `completed`). Grants the +5 delivery
/// coins per existing policy (once per order — the grant is guarded
/// inside `grant_delivery_coins`, so a seller-delivered order that
/// already granted them does not pay twice). Anything else is a 409.
async fn confirm_receipt(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    if order.status != "shipped" && order.status != "delivered" {
        return Err(ApiError::Conflict(format!(
            "only a shipped or delivered order can be confirmed received (status is {})",
            order.status
        )));
    }
    let mut tx = state.pool.begin().await?;
    let flipped = sqlx::query(
        "UPDATE orders SET status = 'completed', updated_at = datetime('now') \
         WHERE id = ? AND status IN ('shipped', 'delivered')",
    )
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() == 0 {
        return Err(ApiError::Conflict(
            "order status changed before confirmation; please reload and retry".into(),
        ));
    }
    grant_delivery_coins(&mut tx, &auth.user_id, &order_id).await?;
    sqlx::query(
        "INSERT INTO order_status_history (id, order_id, status, note) \
         VALUES (?, ?, 'completed', 'Receipt confirmed by buyer')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order).await?;
    Ok(Json(ApiResponse::new(detail)))
}

/// DELETE /api/v1/orders/:id — buyer soft-delete (slice B2). Only the
/// buyer's own order; a soft-deleted order is hidden from the buyer's
/// list/detail and shown only under `GET /orders?deleted=true`.
/// Deleting does NOT cancel the order and does NOT restore stock or
/// refund coins — those are the cancel path's job, and this endpoint
/// must never double-restore them. (Use POST .../cancel to cancel.)
/// Already-deleted → 409; foreign/missing → 404.
async fn delete_order(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let order = load_own_order_any(&state.pool, &auth.user_id, &order_id).await?;
    if order.deleted {
        return Err(ApiError::Conflict("order is already deleted".into()));
    }
    sqlx::query(
        "UPDATE orders SET deleted = 1, deleted_at = datetime('now'), \
         updated_at = datetime('now') WHERE id = ? AND deleted = 0",
    )
    .bind(&order_id)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "deleted": true,
        "id": order_id,
    }))))
}

/// Restore product + variant stock and decrement `sold` for one order's
/// items, inside the caller's transaction. Stock-only: no coin movement.
/// Shared by [`restore_cancelled_order`] and by
/// [`restore_orders_for_deleted_user`].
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
        // Variant first by id; a 0-row id match falls back to the name
        // (renamed variant / legacy row without a recorded id).
        let variant_id: Option<String> = r.try_get("variant_id")?;
        let variant_name: Option<String> = r.try_get("variant_name")?;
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

/// Restore stock for a user whose account is being hard-deleted.
/// `delete_account` (routes::auth) hard-deletes the buyer's orders and
/// their `order_items` rows; without this, every still-open order
/// (`placed`/`confirmed`) permanently drains the seller's stock and
/// inflates `sold`. Call it inside the account-delete transaction
/// BEFORE the `order_items` rows are deleted — afterwards there is
/// nothing left to restore from. Only open orders restore:
/// shipped/delivered/completed orders already consumed their stock
/// legitimately, cancelled orders already restored theirs. No coin
/// refund: the user's `coins_ledger` rows are deleted with the
/// account, so a refund would credit a deleted user.
pub(crate) async fn restore_orders_for_deleted_user(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
) -> Result<()> {
    let order_ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM orders WHERE user_id = ? AND status IN ('placed', 'confirmed')",
    )
    .bind(user_id)
    .fetch_all(&mut **tx)
    .await?;
    for oid in &order_ids {
        restore_order_stock(tx, oid).await?;
    }
    Ok(())
}

/// Restore stock + refund coins for a cancelled order, inside the
/// caller's transaction. Shared by the buyer cancel below and by the
/// seller cancel in `routes::seller` (B3-03 / B4-02): FX-B4 calls this
/// after its own atomic status flip, so both cancel paths restore the
/// same way. Variant stock is restored by `variant_id` when stored
/// (B3-11); when that id matches 0 rows the (product_id, name) match
/// is the fallback — for legacy rows written before migration 005
/// added the column, and for variants renamed after the order was
/// placed. `sold` is decremented by the restored quantity.
pub(crate) async fn restore_cancelled_order(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    user_id: &str,
    coins_used: i64,
) -> Result<()> {
    restore_order_stock(tx, order_id).await?;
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
                Some("/commerce.html?view=seller&tab=orders"),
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
    // contributed. Loop 5 (migration 019): persisted at checkout in
    // `order_coupons` — one row per (order, coupon) share, so EVERY
    // store-order's invoice shows its own coupon line. Orders placed
    // before 019 have no order_coupons rows; for those, fall back to
    // the single coupons_redemptions row (B3-09), which sits on the
    // first discounted order only.
    let mut code_rows =
        sqlx::query("SELECT code, amount FROM order_coupons WHERE order_id = ? ORDER BY rowid")
            .bind(&order.id)
            .fetch_all(&state.pool)
            .await?;
    if code_rows.is_empty() {
        code_rows = sqlx::query(
            "SELECT pc.code, cr.amount FROM coupons_redemptions cr
             JOIN product_coupons pc ON pc.id = cr.coupon_id
             WHERE cr.order_id = ? ORDER BY cr.rowid",
        )
        .bind(&order.id)
        .fetch_all(&state.pool)
        .await?;
    }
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
        refund_total: order.refund_total,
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
    // Slice B2 (X-09): 15-day general window, 90-day non-receipt window.
    let general_ends = delivered_at.map(|d| d + Duration::days(PROTECTION_DAYS_GENERAL));
    let non_receipt_ends = delivered_at.map(|d| d + Duration::days(PROTECTION_DAYS_NON_RECEIPT));
    let fmt_date = |dt: DateTime<Utc>| dt.format("%Y-%m-%d").to_string();
    let fmt_ts = |dt: DateTime<Utc>| dt.format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let (covered, status, coverage_ends_at, actions, note) = match order.status.as_str() {
        "cancelled" => (
            false,
            "cancelled",
            None,
            vec![],
            "This order was cancelled, so buyer protection no longer applies.".to_string(),
        ),
        "delivered" | "completed" => match (delivered_at, general_ends, non_receipt_ends) {
            (Some(_), Some(general), Some(non_receipt)) => {
                if now <= general {
                    (
                        true,
                        "covered",
                        Some(fmt_ts(general)),
                        vec![
                            "refund".to_string(),
                            "return".to_string(),
                            "dispute".to_string(),
                        ],
                        format!(
                            "Covered: full refund if the order doesn't arrive or isn't as described. General protection ends {}; non-receipt claims stay open until {}.",
                            fmt_date(general),
                            fmt_date(non_receipt)
                        ),
                    )
                } else if now <= non_receipt {
                    (
                        false,
                        "expired",
                        Some(fmt_ts(general)),
                        vec!["dispute".to_string()],
                        format!(
                            "The 15-day general protection window ended {}. A non-receipt claim is still open until {} — open a dispute.",
                            fmt_date(general),
                            fmt_date(non_receipt)
                        ),
                    )
                } else {
                    (
                        false,
                        "expired",
                        Some(fmt_ts(general)),
                        vec!["dispute".to_string()],
                        format!(
                            "Buyer protection ended {} (non-receipt window ended {}). You can still open a dispute and support will check.",
                            fmt_date(general),
                            fmt_date(non_receipt)
                        ),
                    )
                }
            }
            _ => (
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
            "Protection starts once the order is delivered: 15 days for general issues and 90 days for non-receipt. If it never arrives, open a dispute.".to_string(),
        ),
    };
    Ok(Json(ApiResponse::new(ProtectionInfo {
        order_id: order.id.clone(),
        order_number: order.order_number.clone(),
        covered,
        status: status.to_string(),
        coverage_ends_at,
        non_receipt_coverage_ends_at: non_receipt_ends.map(fmt_ts),
        protection_days_general: PROTECTION_DAYS_GENERAL,
        protection_days_non_receipt: PROTECTION_DAYS_NON_RECEIPT,
        eligible_actions: actions,
        note,
    })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;
    use axum::body::Body;
    use axum::http::{header, Request, StatusCode};
    use tower::ServiceExt;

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
        sqlx::query("INSERT OR IGNORE INTO categories (id, name) VALUES ('home', 'Home')")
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
                coupon_code: None,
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["NOOK10".into()]),
                coupon_code: None,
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
    async fn order_detail_and_invoice_expose_refund_total_l15() {
        // Loop 15 P2: the audit case — order NK-20261130-0065 was
        // resolved with a ৳780 dispute refund, but the buyer order
        // page and invoice showed no refund (the serializers never
        // exposed orders.refund_total; only the seller view mapped
        // it). Seed the same shape directly and assert both buyer
        // surfaces carry it.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, refund_total) \
             VALUES ('o-ref', '00000000-0000-4000-8000-000000000001', 'urban', 'NK-REFUND', 'completed', 840, 840, 780)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi-ref', 'o-ref', 'p1', 'Widget', 840, 1, 840)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let detail = get_order(State(state.clone()), test_user(), Path("o-ref".into()))
            .await
            .unwrap();
        assert_eq!(detail.data.order.refund_total, 780);
        assert_eq!(detail.data.order.total, 840);
        let inv = invoice(State(state.clone()), test_user(), Path("o-ref".into()))
            .await
            .unwrap();
        assert_eq!(inv.data.refund_total, 780);
        assert_eq!(inv.data.total, 840);
        // An order with no refund reports 0 (column DEFAULT 0, read
        // through order_from_row), never a missing field.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-fresh', '00000000-0000-4000-8000-000000000001', 'urban', 'NK-FRESH', 'placed', 100, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let fresh = get_order(State(state.clone()), test_user(), Path("o-fresh".into()))
            .await
            .unwrap();
        assert_eq!(fresh.data.order.refund_total, 0);
        let fresh_inv = invoice(State(state.clone()), test_user(), Path("o-fresh".into()))
            .await
            .unwrap();
        assert_eq!(fresh_inv.data.refund_total, 0);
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
                coupon_code: None,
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01800000000".into()),
                shipping_method: Some("express".into()),
                coupon_codes: None,
                coupon_code: None,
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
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
                coupon_code: None,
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: Some(vec!["NOPE123".into()]),
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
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
            address_id: Some("a1".into()),
            city: None,
            phone: Some("01700000000".into()),
            shipping_method: Some("standard".into()),
            coupon_codes: Some(vec!["NOOK10".into()]),
            coupon_code: None,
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
                coupon_code: None,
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
        // FIX-B1: the redeemed code's discount must not claim applies.
        assert_eq!(preview.data.discounts.len(), 1);
        assert!(!preview.data.discounts[0].applies);
        assert_eq!(preview.data.discounts[0].amount, 0);
        assert_eq!(preview.data.discount_total, 0);
    }

    #[tokio::test]
    async fn checkout_multi_store_sitewide_flat_coupon_redeems_once() {
        // Loop 4 P0: a sitewide coupon on a 2-store cart used to 400
        // the whole checkout ("already redeemed") — step 7 inserted one
        // redemption row per (coupon, store) and the 2nd violated the
        // UNIQUE(user_id, coupon_id) index. Exactly one redemption row
        // must be recorded and the per-store discount split must still
        // sum to the full coupon amount.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        // TESTFLAT500 is a test-only flat sitewide coupon seeded
        // below (flat 500, min spend 3100, id
        // 'coupon-test-flat500'). NOOKBF500 (migration 012) expired
        // 2026-12-04 13:59 Dhaka per the coupons-OFF decision —
        // never revive it; its expiry is asserted first below.
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, expires_at, active) \
             VALUES ('coupon-test-flat500', 'TESTFLAT500', 'flat', 0, 500, 3100, 'sitewide', NULL, '2099-01-01 00:00:00', 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        // p1 ×4 at the bundle price 900 (urban, 3600) + p2 ×1 (forma,
        // 500) → subtotal 4100 ≥ 3100, two store-orders.
        add_cart(&pool, "p1", 4).await;
        add_cart(&pool, "p2", 1).await;
        // Expired NOOKBF500 must not place: preview marks the order
        // unplaceable with a 0 discount for the code.
        let expired = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["NOOKBF500".into()]),
                coupon_code: None,
                use_coins: None,
            }),
        )
        .await
        .unwrap();
        assert!(
            !expired.data.placeable,
            "expired NOOKBF500 must block preview"
        );
        assert_eq!(expired.data.discount_total, 0);
        assert_eq!(expired.data.discounts.len(), 1);
        assert!(!expired.data.discounts[0].applies);
        assert!(expired.data.discounts[0]
            .reason
            .as_deref()
            .unwrap_or("")
            .contains("expired"));
        let body = || CheckoutBody {
            address_id: Some("a1".into()),
            city: None,
            phone: Some("01700000000".into()),
            shipping_method: Some("standard".into()),
            coupon_codes: Some(vec!["TESTFLAT500".into()]),
            coupon_code: None,
            use_coins: None,
            payment_method: Some("cod".into()),
        };
        // Preview promises the discount and placeable:true.
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["TESTFLAT500".into()]),
                coupon_code: None,
                use_coins: None,
            }),
        )
        .await
        .unwrap();
        assert!(preview.data.placeable);
        assert_eq!(preview.data.discount_total, 500);
        assert_eq!(preview.data.total, 3600);

        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(body()),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2);
        let discount_sum: i64 = placed
            .data
            .orders
            .iter()
            .map(|o| o.order.discount_total)
            .sum();
        assert_eq!(discount_sum, 500);
        let grand: i64 = placed.data.orders.iter().map(|o| o.order.total).sum();
        assert_eq!(grand, 3600);
        // Exactly ONE redemption row for the coupon.
        let redemptions: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = 'coupon-test-flat500'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(redemptions, 1);
        // The row sits on the first discounted order, with that
        // order's share — so its invoice line matches discount_total.
        let (r_order, r_amount): (String, i64) = sqlx::query_as(
            "SELECT order_id, amount FROM coupons_redemptions WHERE coupon_id = 'coupon-test-flat500'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(r_order, placed.data.orders[0].order.id);
        assert_eq!(r_amount, placed.data.orders[0].order.discount_total);
        // Loop 5 (migration 019): the invoice for EVERY order shows
        // its own coupon line — the 2nd order used to return
        // discounts: [] while its discount_total was its share.
        let mut invoice_sum = 0i64;
        for o in &placed.data.orders {
            let inv = invoice(State(state.clone()), test_user(), Path(o.order.id.clone()))
                .await
                .unwrap();
            assert_eq!(
                inv.data.discounts.len(),
                1,
                "order {} must show its coupon line",
                o.order.order_number
            );
            assert_eq!(inv.data.discounts[0].code, "TESTFLAT500");
            assert_eq!(inv.data.discounts[0].amount, Some(o.order.discount_total));
            assert_eq!(inv.data.discount_total, o.order.discount_total);
            invoice_sum += inv.data.discounts[0].amount.unwrap_or(0);
        }
        assert_eq!(invoice_sum, 500);
        let oc_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM order_coupons WHERE coupon_id = 'coupon-test-flat500'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(oc_rows, 2);
        // Single-use still enforced: a second checkout with the code 400s.
        add_cart(&pool, "p1", 4).await;
        add_cart(&pool, "p2", 1).await;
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
            "second TESTFLAT500 checkout must be 400, got {err:?}"
        );
        let redemptions: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = 'coupon-test-flat500'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(redemptions, 1);
    }

    #[tokio::test]
    async fn checkout_singular_coupon_code_alias_matches_array_form() {
        // Backend phase, audit P1-2: `{"coupon_code": "NOOK10"}` must
        // give the same discount as `{"coupon_codes": ["NOOK10"]}` —
        // the singular used to be dropped silently (discount 0).
        // NOOK10 is seeded by `seed_shop`: 10% off, min spend 0.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let preview_body = |codes: Option<Vec<String>>, code: Option<String>| CheckoutPreviewBody {
            address_id: Some("a1".into()),
            city: None,
            shipping_method: Some("standard".into()),
            coupon_codes: codes,
            coupon_code: code,
            use_coins: None,
        };
        let singular = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(preview_body(None, Some("NOOK10".into()))),
        )
        .await
        .unwrap();
        assert!(singular.data.placeable);
        assert_eq!(singular.data.discount_total, 100);
        let array = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(preview_body(Some(vec!["NOOK10".into()]), None)),
        )
        .await
        .unwrap();
        assert_eq!(array.data.discount_total, 100);
        // Both forms at once dedupe to a single redemption, not two.
        let both = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(preview_body(
                Some(vec!["NOOK10".into()]),
                Some("NOOK10".into()),
            )),
        )
        .await
        .unwrap();
        assert_eq!(both.data.discount_total, 100);
        assert_eq!(both.data.discounts.len(), 1);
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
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
        // B3-04 (as amended by the 50% coins cap): a ৳35 order pays at
        // most half its subtotal in coins — ৳17, spending 170 coins —
        // and a cancel refunds all 170.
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: Some(true),
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order = &placed.data.orders[0].order;
        assert_eq!(order.coins_discount, 17);
        assert_eq!(order.coins_used, 170);
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 830);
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
            address_id: Some("a1".into()),
            city: None,
            phone: Some("01700000000".into()),
            shipping_method: Some("standard".into()),
            coupon_codes: None,
            coupon_code: None,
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
                phone: Some("01700000000".into()),
                shipping_method: body.shipping_method.clone(),
                coupon_codes: None,
                coupon_code: None,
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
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
            address_id: Some(addr.into()),
            city: None,
            phone: Some("01700000000".into()),
            shipping_method: Some("standard".into()),
            coupon_codes: None,
            coupon_code: None,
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
    async fn checkout_sets_ship_by_and_per_order_shipping() {
        // Slice B2 (PK-E C-27, C-11): checkout stores the ship-by
        // deadline (placed + 3 days) and the per-order shipping
        // method/fee on the order row.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("economy".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order = &placed.data.orders[0].order;
        assert_eq!(order.shipping_method, "economy");
        // Subtotal 1000 < 1500, Dhaka → Economy = Standard = 60.
        assert_eq!(order.shipping_fee, 60);
        let ship_by = order.ship_by.clone().expect("ship_by must be set");
        let ship_by = NaiveDateTime::parse_from_str(&ship_by, "%Y-%m-%d %H:%M:%S").unwrap();
        let diff = ship_by - Utc::now().naive_utc();
        assert!(
            diff.num_hours() >= 71 && diff.num_hours() <= 73,
            "ship_by must be ~3 days out, got {diff:?}"
        );
        assert!(!order.deleted);
    }

    async fn insert_direct_order(
        pool: &SqlitePool,
        id: &str,
        number: &str,
        store: &str,
        status: &str,
        ship_by: Option<&str>,
        coins_used: i64,
    ) {
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, coins_used, ship_by)
             VALUES (?, '00000000-0000-4000-8000-000000000001', ?, ?, ?, 1000, 1000, ?, ?)",
        )
        .bind(id)
        .bind(store)
        .bind(number)
        .bind(status)
        .bind(coins_used)
        .bind(ship_by)
        .execute(pool)
        .await
        .unwrap();
    }

    fn list_query() -> OrderListQuery {
        OrderListQuery {
            status: None,
            search: None,
            from: None,
            to: None,
            deleted: None,
            page: 1,
            per_page: 20,
        }
    }

    #[tokio::test]
    async fn list_orders_search_and_date_filter() {
        // Slice B2 (PK-E C-32).
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        insert_direct_order(&pool, "o-s1", "NK-SEARCH-1", "urban", "placed", None, 0).await;
        insert_direct_order(&pool, "o-s2", "NK-SEARCH-2", "forma", "placed", None, 0).await;
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total)
             VALUES ('i1', 'o-s1', 'p1', 'Widget', 1000, 1, 1000),
                    ('i2', 'o-s2', 'p2', 'Gadget', 500, 1, 500)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE orders SET placed_at = '2026-11-20 10:00:00' WHERE id = 'o-s1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE orders SET placed_at = '2026-11-28 10:00:00' WHERE id = 'o-s2'")
            .execute(&pool)
            .await
            .unwrap();

        // Search by product name.
        let mut q = list_query();
        q.search = Some("Widget".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-s1");
        // Search by store name.
        let mut q = list_query();
        q.search = Some("Forma".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-s2");
        // Search by order-number fragment.
        let mut q = list_query();
        q.search = Some("SEARCH-2".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        // Date range: only the 28th order.
        let mut q = list_query();
        q.from = Some("2026-11-25".into());
        q.to = Some("2026-11-30".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-s2");
        // Bad date and reversed range are 400s.
        let mut q = list_query();
        q.from = Some("not-a-date".into());
        assert!(matches!(
            list_orders(State(state.clone()), test_user(), Query(q))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut q = list_query();
        q.from = Some("2026-11-28".into());
        q.to = Some("2026-11-20".into());
        assert!(matches!(
            list_orders(State(state.clone()), test_user(), Query(q))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
    }

    #[tokio::test]
    async fn soft_delete_hides_order_and_deleted_filter_shows_it() {
        // Slice B2: DELETE hides (no cancel, no stock/coins movement).
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        insert_direct_order(&pool, "o-d1", "NK-DEL-1", "urban", "placed", None, 0).await;
        let before_stock = product_stock(&pool, "p1").await;
        let deleted = delete_order(State(state.clone()), test_user(), Path("o-d1".into()))
            .await
            .unwrap();
        assert!(deleted.data["deleted"].as_bool().unwrap());
        // Hidden from detail + list; stock untouched (no cancel happened).
        assert!(matches!(
            get_order(State(state.clone()), test_user(), Path("o-d1".into()))
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        let page = list_orders(State(state.clone()), test_user(), Query(list_query()))
            .await
            .unwrap();
        assert_eq!(page.total, 0);
        assert_eq!(product_stock(&pool, "p1").await, before_stock);
        // Visible under ?deleted=true; second delete is a 409.
        let mut q = list_query();
        q.deleted = Some(true);
        let page = list_orders(State(state.clone()), test_user(), Query(q))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-d1");
        assert!(matches!(
            delete_order(State(state.clone()), test_user(), Path("o-d1".into()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // A stranger gets 404, not the order.
        let stranger = AuthUser {
            user_id: "00000000-0000-4000-8000-000000000099".to_string(),
            email: "x@y.test".to_string(),
            role: "buyer".to_string(),
        };
        assert!(matches!(
            delete_order(State(state.clone()), stranger, Path("o-d1".into()))
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
    }

    #[tokio::test]
    async fn confirm_receipt_flow() {
        // Slice B2: shipped/delivered → completed + one +5 coins grant.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        // Placed → 409.
        assert!(matches!(
            confirm_receipt(State(state.clone()), test_user(), Path(order_id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Shipped → completed, +5 coins (seeded 1000 → 1005).
        sqlx::query("UPDATE orders SET status = 'shipped' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let done = confirm_receipt(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        assert_eq!(done.data.order.status, "completed");
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 1005);
        // Second confirm → 409, no second grant.
        assert!(matches!(
            confirm_receipt(State(state.clone()), test_user(), Path(order_id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        let balance = coins_balance(&pool, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        assert_eq!(balance, 1005);
    }

    #[tokio::test]
    async fn overdue_unshipped_order_auto_cancels_on_read() {
        // Slice B2 (PK-E C-27): past ship-by + unshipped → auto-cancel
        // with stock restore; a shipped order past ship-by is untouched.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        // p1 stock 10; order takes 2 units via a real checkout, then we
        // push its ship_by into the past.
        add_cart(&pool, "p1", 2).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let overdue_id = placed.data.orders[0].order.id.clone();
        assert_eq!(product_stock(&pool, "p1").await, 8);
        sqlx::query("UPDATE orders SET ship_by = datetime('now', '-1 day') WHERE id = ?")
            .bind(&overdue_id)
            .execute(&pool)
            .await
            .unwrap();
        insert_direct_order(
            &pool,
            "o-sh1",
            "NK-SHIP-1",
            "urban",
            "shipped",
            Some("2000-01-01 00:00:00"),
            0,
        )
        .await;
        // The read triggers the sweep. Both orders still list (a
        // cancelled order is not hidden — only a soft-deleted one is),
        // but the overdue one is now cancelled.
        let page = list_orders(State(state.clone()), test_user(), Query(list_query()))
            .await
            .unwrap();
        assert_eq!(page.total, 2);
        let overdue = page
            .items
            .iter()
            .find(|o| o.id == overdue_id)
            .expect("overdue order still lists");
        assert_eq!(overdue.status, "cancelled");
        let status: String = sqlx::query_scalar("SELECT status FROM orders WHERE id = ?")
            .bind(&overdue_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(status, "cancelled");
        assert_eq!(product_stock(&pool, "p1").await, 10); // restored once
        let shipped: String = sqlx::query_scalar("SELECT status FROM orders WHERE id = 'o-sh1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(shipped, "shipped");
        // The sweep is idempotent: a second run cancels nothing new.
        let swept = sweep_overdue_orders(&pool).await.unwrap();
        assert_eq!(swept, 0);
    }

    #[tokio::test]
    async fn protection_windows_are_15_and_90_days() {
        // Slice B2 (X-09): 15 days general, 90 days non-receipt.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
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
        assert_eq!(p.data.protection_days_general, 15);
        assert_eq!(p.data.protection_days_non_receipt, 90);
        assert!(p.data.non_receipt_coverage_ends_at.is_some());
        // 20 days after delivery: general window expired, non-receipt
        // still open.
        sqlx::query(
            "UPDATE order_status_history SET at = datetime('now', '-20 days')
             WHERE order_id = ? AND status = 'delivered'",
        )
        .bind(&order_id)
        .execute(&pool)
        .await
        .unwrap();
        let p = protection(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        assert!(!p.data.covered);
        assert_eq!(p.data.status, "expired");
        assert!(p.data.note.contains("non-receipt"));
        // 100 days after delivery: both windows over.
        sqlx::query(
            "UPDATE order_status_history SET at = datetime('now', '-100 days')
             WHERE order_id = ? AND status = 'delivered'",
        )
        .bind(&order_id)
        .execute(&pool)
        .await
        .unwrap();
        let p = protection(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        assert!(!p.data.covered);
        assert!(p.data.note.contains("non-receipt window ended"));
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
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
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
        // Mark delivered just now → covered for 15 days.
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

    fn buyer_token() -> String {
        crate::auth::encode_token(
            "00000000-0000-4000-8000-000000000001",
            "orders-test-buyer@nook.test",
            "buyer",
            "test-secret",
            None,
        )
        .unwrap()
    }

    #[tokio::test]
    async fn list_orders_parses_pagination_query() {
        // S8-01: `GET /orders?page=1&per_page=20` used to 400 — the
        // flattened `Pagination` could not parse the query. Flat fields
        // parse, including search/from/to alongside pagination.
        let (_pool, state) = test_pool().await;
        seed_shop(&state.pool).await;
        let app = Router::new().merge(router()).with_state(state);
        let token = buyer_token();
        for uri in [
            "/api/v1/orders?page=1&per_page=20",
            "/api/v1/orders?page=2&per_page=5&search=Widget&from=2026-01-01&to=2026-12-31",
            "/api/v1/orders",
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
    async fn checkout_requires_phone_and_payment_method() {
        // S10 (checkout, amended FIX-B1): a missing payment_method is
        // a 400 — no silent COD. A missing body phone falls back to
        // the saved address's phone; only no phone anywhere is a 400.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        // No phone anywhere: address without a phone + no body phone.
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, phone, address_line, city, is_default)
             VALUES ('a-nophone', '00000000-0000-4000-8000-000000000001', 'Demo Buyer', NULL, '9 Test Road', 'Dhaka', 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a-nophone".into()),
                city: None,
                phone: None,
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // No body phone, but the address (a1) HAS one → places, using it.
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: None,
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 1);
        assert_eq!(
            placed.data.orders[0].order.phone.as_deref(),
            Some("01700000000")
        );
        add_cart(&pool, "p1", 1).await;
        // Phone present, payment missing → 400.
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Both present → places.
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 1);
    }

    #[tokio::test]
    async fn checkout_missing_address_id_is_friendly_400() {
        // FIX2-B1 (L2-D N10): a checkout with no `address_id` is a
        // friendly 400, not Axum's raw 422 "missing field `address_id`"
        // — same style as the phone error above. Deserializing a body
        // without the field must succeed (None), and the handler must
        // reject it with the friendly message.
        let body: CheckoutBody =
            serde_json::from_str(r#"{"phone": "01700000000", "payment_method": "cod"}"#)
                .expect("missing address_id deserializes to None");
        assert_eq!(body.address_id, None);
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::BadRequest(ref m) if m == "delivery address is required"),
            "expected friendly 400, got {err}"
        );
    }

    #[tokio::test]
    async fn preview_blank_address_id_is_friendly_400() {
        // Loop 3 W3: a preview with a blank address_id is the same
        // friendly 400 as checkout — not the 404 `resolve_city` used
        // to produce for the empty id.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let err = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("   ".into()),
                city: None,
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::BadRequest(ref m) if m == "delivery address is required"),
            "expected friendly 400, got {err}"
        );
    }

    #[tokio::test]
    async fn checkout_notifies_store_owner() {
        // Loop 3 W3: placing an order notifies the store owner (the
        // seller Notifications tab reads this feed), as well as the
        // buyer. The buyer notification existed already; the seller
        // one is what this test pins.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('seller-1', 'seller@nook.test', 'x', 'Test Seller', 'seller')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET owner_user_id = 'seller-1' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01800000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("bkash".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 1);
        let order_number = placed.data.orders[0].order.order_number.clone();
        let note: Option<(String, String, String)> = sqlx::query_as(
            "SELECT title, kind, target_url FROM notifications WHERE user_id = 'seller-1'",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        let Some((title, kind, target)) = note else {
            panic!("no notification was created for the store owner");
        };
        assert_eq!(kind, "order");
        assert!(
            title.contains(&order_number),
            "title {title} names the order"
        );
        assert_eq!(target, "/commerce.html?view=seller&tab=orders");
    }

    #[tokio::test]
    async fn checkout_excludes_unavailable_lines() {
        // S2: one dead cart line must not block the whole checkout —
        // it is excluded and named in the response, and it stays in the
        // cart.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        add_cart(&pool, "p2", 1).await;
        // p2 is drafted after being added to the cart.
        sqlx::query("UPDATE products SET status = 'draft' WHERE id = 'p2'")
            .execute(&pool)
            .await
            .unwrap();
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        // Only p1's store ordered.
        assert_eq!(placed.data.orders.len(), 1);
        assert_eq!(placed.data.orders[0].items.len(), 1);
        assert_eq!(
            placed.data.orders[0].items[0].product_id.as_deref(),
            Some("p1")
        );
        // The dead line is named in the response.
        assert_eq!(placed.data.unavailable_lines.len(), 1);
        assert_eq!(placed.data.unavailable_lines[0].product_id, "p2");
        // p2 stays in the cart; p1 is gone.
        let left: Vec<String> = sqlx::query_scalar(
            "SELECT product_id FROM carts WHERE user_id = '00000000-0000-4000-8000-000000000001'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(left, vec!["p2".to_string()]);
    }

    #[tokio::test]
    async fn buyer_cancel_notifies_seller_orders_tab_l11() {
        // L11 P2: a buyer cancel notifies the store owner with a
        // target on the Seller Center Orders tab — never the dead
        // /seller/orders/<uuid> URL (no such page exists).
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('seller-1', 'seller@nook.test', 'x', 'Test Seller', 'seller')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET owner_user_id = 'seller-1' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        let _ = cancel_order(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        let target: Option<String> = sqlx::query_scalar(
            "SELECT target_url FROM notifications WHERE user_id = 'seller-1' \
             AND title LIKE '%cancelled by the buyer%'",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        assert_eq!(
            target.as_deref(),
            Some("/commerce.html?view=seller&tab=orders"),
            "buyer-cancel notification must land on the Seller Center Orders tab"
        );
    }

    #[tokio::test]
    async fn order_placed_buyer_notification_links_order_page_l11() {
        // L11 P2: the buyer's "Order placed" notification links the
        // order detail page (/commerce.html?view=order&id=…), never
        // the dead /orders/<uuid> URL.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        let target: Option<String> = sqlx::query_scalar(
            "SELECT target_url FROM notifications \
             WHERE user_id = '00000000-0000-4000-8000-000000000001' AND kind = 'order' \
             AND title LIKE '%placed%'",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        assert_eq!(
            target.as_deref(),
            Some(format!("/commerce.html?view=order&id={order_id}").as_str()),
            "order-placed notification must link the order page"
        );
    }

    #[tokio::test]
    async fn cancel_decrements_sold() {
        // S2: checkout raises `sold`; cancel restores stock AND drops
        // `sold` back.
        let (pool, state) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 2).await;
        let placed = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        let sold: i64 = sqlx::query_scalar("SELECT sold FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(sold, 2);
        let _ = cancel_order(State(state.clone()), test_user(), Path(order_id))
            .await
            .unwrap();
        let sold: i64 = sqlx::query_scalar("SELECT sold FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(sold, 0);
        assert_eq!(product_stock(&pool, "p1").await, 10);
    }
}
