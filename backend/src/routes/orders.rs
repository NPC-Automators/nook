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
//! Shipping is charged PER STORE (each store ships its own parcel):
//! the preview total is the sum of the per-store fees, each store's
//! order carries its own fee, and cancelling one store's order can
//! never make the remaining stores' shipping free. The free-shipping
//! threshold applies per store subtotal, as previewed.
//! coupon discounts are attributed to stores pro-rata by eligible line
//! totals, and coins the same way by remaining totals — so per-order
//! `subtotal − discount − coins + shipping = total` reconciles and the
//! per-order totals sum to the preview total.
//!
//! # Response envelope contract (Council Loop 9, E3-P3-1)
//!
//! Two success shapes exist API-wide (see `crate::models`); this module
//! uses both, and the split is by return TYPE, not by route family:
//!
//! * Paginated list — `Json<Paginated<T>>`, returned UNWRAPPED:
//!   `{"items": [...], "total": N, "page": P, "per_page": PP,
//!   "total_pages": TP}` (plus optional `"counts"`). There is NO
//!   `"data"` key. Here: only `GET /api/v1/orders` (`list_orders`).
//!   The same unwrapped shape is used by every other paginated list
//!   (products, wishlist, notifications, disputes, coins, seller
//!   lists, slice_b4 lists) — do not "fix" one list in isolation.
//! * Everything else — `Json<ApiResponse<T>>`, wrapped:
//!   `{"data": ...}`. Here: checkout preview, checkout,
//!   `GET /api/v1/orders/details` (a batch list, but NOT paginated, so
//!   `data` is the array itself), order detail, cancel,
//!   confirm-receipt, delete, invoice, protection, maintenance sweep.
//! * Errors (all routes): `{"error": {"code": ..., "message": ...}}`.
//!
//! The frontend `api()` helper (`public/market-assets/api.js`) unwraps
//! `data` when present and passes the paginated object through
//! otherwise, so UI callers see `items`/`total` either way. Direct
//! (non-`api()`) consumers and probes must NOT read `body.data.items`
//! on a paginated list — that manufactured the Loop 8 orders-`[]`
//! false alarm. Unifying to one shape is a coordinated, API-wide
//! change (every `Paginated` return site at once); wrapping a single
//! list would make that list the odd one out for raw consumers while
//! changing nothing for `api()` callers.

use axum::extract::{Path, Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{DateTime, Duration, NaiveDateTime, TimeZone, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use std::collections::{BTreeMap, HashMap, HashSet};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser, ROLE_ADMIN};
use crate::error::{ApiError, Result};
use crate::models::order::{
    InvoiceBuyer, InvoiceData, InvoiceDiscount, InvoiceStore, Order, OrderDetail, OrderItem,
    OrderStatusEntry, ProtectionInfo,
};
use crate::models::{de_page, de_per_page, ApiResponse, Paginated, Pagination};
use crate::pricing::{
    apply_coupons, clamp_qty, coins_discount, coupon_discount_for, grand_total,
    shipping_fee_for_with_threshold, subtotal, validate_stacking, Coupon, CouponKind, CouponScope,
    PricedLine,
};

/// Reserved affiliate-coupon prefix (P1, 2026-12-16).
fn is_aff_code(code: &str) -> bool {
    code.trim().to_ascii_uppercase().starts_with("AFF-")
}

/// Genuine synced AFF coupon check, mirroring coupons.rs: store
/// scope, percent kind 1-5, off 0, cap 1-200, not Select, the
/// store's affiliate-coupon setting enabled at exactly this
/// percent, and the code exactly the system derivation for some
/// APPROVED affiliate at that store. Anything else starting with
/// `AFF-` (seller-minted lookalike, cap-bypassing edit, disabled
/// setting, suspended affiliate) is NOT a coupon at checkout: no
/// discount, no single-use exemption, no attribution. Non-AFF
/// coupons are unaffected (returns true). Fails closed on any
/// lookup error.
async fn aff_coupon_genuine_conn(conn: &mut sqlx::SqliteConnection, coupon: &Coupon) -> bool {
    if !is_aff_code(&coupon.code) {
        return true;
    }
    let shape_ok = matches!(coupon.scope, CouponScope::Store)
        && matches!(coupon.kind, CouponKind::Percent)
        && (1..=5).contains(&coupon.percent)
        && coupon.off == 0
        && coupon
            .max_discount
            .is_some_and(|cap| (1..=200).contains(&cap))
        && !coupon.is_select
        && coupon.store_id.is_some();
    if !shape_ok {
        return false;
    }
    let store_id = coupon.store_id.as_deref().unwrap_or_default();
    let setting: Option<(i64, String)> = sqlx::query_as(
        "SELECT s.discount_percent, st.slug FROM affiliate_coupon_settings s          JOIN stores st ON st.id = s.store_id WHERE s.store_id = ?",
    )
    .bind(store_id)
    .fetch_optional(&mut *conn)
    .await
    .ok()
    .flatten();
    let Some((setting_percent, slug)) = setting else {
        return false;
    };
    if setting_percent != coupon.percent || !(1..=5).contains(&setting_percent) {
        return false;
    }
    let codes: Vec<String> =
        sqlx::query_scalar("SELECT code FROM affiliates WHERE status = 'approved'")
            .fetch_all(&mut *conn)
            .await
            .unwrap_or_default();
    codes.iter().any(|code| {
        super::affiliate_plus::coupon_code(code, &slug).eq_ignore_ascii_case(coupon.code.trim())
    })
}

async fn aff_coupon_genuine(pool: &SqlitePool, coupon: &Coupon) -> bool {
    if !is_aff_code(&coupon.code) {
        return true;
    }
    match pool.acquire().await {
        Ok(mut conn) => aff_coupon_genuine_conn(&mut conn, coupon).await,
        Err(_) => false,
    }
}
use crate::ratelimit::{
    check_rate, check_rate_window_n_info, insert_rate_headers,
    limits::{CHECKOUT_PER_MIN, COUPON_VALIDATE_PER_MIN},
    RateCheck,
};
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

/// Route table with envelope per route (see module docs, E3-P3-1):
/// `POST /checkout/preview`, `POST /checkout` — `{"data": ...}`;
/// `GET /orders` — unwrapped paginated `{"items", "total", ...}`;
/// `GET /orders/details`, `GET|DELETE /orders/:id`,
/// `POST /orders/:id/cancel`, `POST /orders/:id/confirm-receipt`,
/// `GET /orders/:id/invoice`, `GET /orders/:id/protection`,
/// `POST /orders/maintenance/sweep` — `{"data": ...}`.
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/checkout/preview", post(checkout_preview_http))
        .route("/api/v1/checkout", post(checkout))
        .route("/api/v1/orders", get(list_orders))
        .route("/api/v1/orders/details", get(list_order_details))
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
    /// Gift message / order note (Loop 44): accepted and
    /// validated here too, so an over-long note fails at preview
    /// instead of only at place-order. It does not affect price.
    #[serde(default, alias = "note", alias = "order_note", alias = "gift_note")]
    buyer_note: Option<String>,
}

/// Shipping fee for every method at the preview's subtotal + city —
/// pure math on the same subtotal, no extra queries. The frontend
/// used to fire THREE preview calls (standard/express/economy) to
/// show the three fees; one preview now carries all three, so the
/// checkout page needs one call instead of three (Loop 4, S4-BE-2).
/// `shipping_fee` stays the fee for the requested `shipping_method`.
#[derive(Debug, Serialize)]
struct ShippingOptions {
    standard: i64,
    express: i64,
    economy: i64,
}

#[derive(Debug, Serialize)]
struct StoreShipping {
    store_id: String,
    shipping_fee: i64,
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
    /// Per-store shipping split (sums to `shipping_fee`), so the
    /// frontend can show each store's parcel fee and send
    /// `expected_total` against the same numbers checkout charges.
    shipping_by_store: Vec<StoreShipping>,
    shipping_method: String,
    shipping_options: ShippingOptions,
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
    /// Gift message / order note (Loop 44, migration 033):
    /// persisted on every per-store order of this checkout and
    /// served on buyer + seller order detail. The aliases are
    /// the names clients actually tried (`note`/`order_note`/
    /// `gift_note` were silently dropped before this field
    /// existed); sending two spellings at once is a duplicate-
    /// field 422, never a silent pick.
    #[serde(default, alias = "note", alias = "order_note", alias = "gift_note")]
    buyer_note: Option<String>,
    /// Expected-total consent (logical scan 2026-12-14, orders P2):
    /// the grand total the buyer saw at preview. When supplied,
    /// checkout rejects (409) if the server-computed total differs
    /// — a price/shipping/coupon change between preview and place-
    /// order must never silently charge a different total. Absent
    /// keeps the old behaviour (older clients send nothing).
    #[serde(default)]
    expected_total: Option<i64>,
}

/// Max buyer-note length: the checkout textarea's maxlength.
const BUYER_NOTE_MAX_CHARS: usize = 300;

/// Normalise the checkout buyer note: trim, blank = no note,
/// over-long = friendly 400 (never silent truncation — the
/// buyer wrote those words for the seller).
fn clean_buyer_note(note: Option<String>) -> Result<Option<String>> {
    let Some(note) = note else { return Ok(None) };
    let note = note.trim().to_string();
    if note.is_empty() {
        return Ok(None);
    }
    if note.chars().count() > BUYER_NOTE_MAX_CHARS {
        return Err(ApiError::BadRequest(format!(
            "buyer_note is too long (max {BUYER_NOTE_MAX_CHARS} characters)"
        )));
    }
    Ok(Some(note))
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
    // i128 intermediate: amount * weight overflowed i64 for large
    // carts (money scan: commission/discount truncation+overflow).
    let mut shares: Vec<i64> = weights
        .iter()
        .map(|(_, w)| ((amount as i128 * (*w).max(0) as i128) / total_weight as i128) as i64)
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

/// Resolve the checkout city. A saved address's city is
/// authoritative: a body `city` override used to price Dhaka
/// shipping (৳60) for a Chattogram address (৳120) while the parcel
/// still shipped to the saved address. The body city is only an
/// estimate for a preview with no address chosen yet. An unknown
/// `address_id` is a 404 (B3-21).
async fn resolve_city(
    pool: &SqlitePool,
    user_id: &str,
    body_city: Option<&str>,
    address_id: Option<&str>,
) -> Result<String> {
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
    if let Some(c) = body_city.map(str::trim).filter(|c| !c.is_empty()) {
        return Ok(c.to_string());
    }
    Ok("Dhaka".to_string())
}

/// Platform coupons ON/OFF (owner decision 2026-12-03: OFF,
/// migration 055 `platform_settings.coupons_enabled`). While OFF
/// it is a full kill switch (hacker batch C): NO non-AFF coupon
/// redeems/lists/validates/collects — sitewide, seller
/// store/product and user-bound coin coupons alike — and no new
/// active coupon may be created/reactivated by admin or seller.
/// Genuine AFF affiliate coupons are the one separate system
/// that keeps working. Missing row = OFF (fail closed).
pub(crate) async fn coupons_enabled(pool: &SqlitePool) -> bool {
    match pool.acquire().await {
        Ok(mut conn) => coupons_enabled_conn(&mut conn).await,
        Err(_) => false,
    }
}

async fn coupons_enabled_conn(conn: &mut sqlx::SqliteConnection) -> bool {
    let v: Option<String> =
        sqlx::query_scalar("SELECT value FROM platform_settings WHERE key = 'coupons_enabled'")
            .fetch_optional(&mut *conn)
            .await
            .ok()
            .flatten();
    matches!(v.as_deref(), Some("1") | Some("true"))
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

/// Per-store subtotals in first-seen store order.
fn store_subtotals(lines: &[CartLineRow]) -> Vec<(String, i64)> {
    let mut out: Vec<(String, i64)> = Vec::new();
    for line in lines {
        match out.iter_mut().find(|(id, _)| *id == line.store_id) {
            Some((_, sub)) => *sub = sub.saturating_add(line.line_total()),
            None => out.push((line.store_id.clone(), line.line_total())),
        }
    }
    out
}

/// Shipping for a whole cart: SUM of the per-store fees. Each
/// store ships its own parcel, so a 2-store cart pays 2 fees
/// (free-shipping threshold per store subtotal) — the old
/// once-per-checkout fee left every store after the first
/// shipping at ৳0, and cancelling the first store made the rest
/// free. Preview and checkout both price through here, so the
/// previewed total is the charged total.
/// Per-store STANDARD shipping fees (058 template-aware).
///
/// A store whose lines carry no shipping template keeps the exact
/// legacy fee (city + free-shipping threshold), so demo/legacy
/// checkout totals are unchanged. Template lines group by template
/// (one parcel per template): base fee covers the first kg,
/// per-kg fee each additional started kg, weight = qty x (variant
/// weight, else package weight, else 0); free at the template's
/// `free_over` or, when unset, the platform threshold. Lines
/// without a template in a mixed store pay the legacy fee on their
/// own subtotal. A template group whose lines are all
/// `free_shipping` ships free.
async fn standard_shipping_by_store<'e, E>(
    executor: E,
    lines: &[CartLineRow],
    city: &str,
    threshold: i64,
) -> Result<Vec<(String, i64)>>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    // Load every referenced template once.
    let template_ids: Vec<String> = {
        let mut ids: Vec<String> = lines
            .iter()
            .filter_map(|l| l.shipping_template_id.clone())
            .collect();
        ids.sort();
        ids.dedup();
        ids
    };
    let mut templates: std::collections::HashMap<String, (i64, i64, Option<i64>)> =
        std::collections::HashMap::new();
    if !template_ids.is_empty() {
        let placeholders = template_ids
            .iter()
            .map(|_| "?")
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "SELECT id, base_fee, per_kg_fee, free_over FROM shipping_templates \
             WHERE id IN ({placeholders})"
        );
        let mut q = sqlx::query(&sql);
        for id in &template_ids {
            q = q.bind(id);
        }
        for r in &q.fetch_all(executor).await? {
            templates.insert(
                r.try_get("id")?,
                (
                    r.try_get("base_fee")?,
                    r.try_get("per_kg_fee")?,
                    r.try_get("free_over")?,
                ),
            );
        }
    }
    let mut out: Vec<(String, i64)> = Vec::new();
    for (store_id, store_subtotal) in store_subtotals(lines) {
        let store_lines: Vec<&CartLineRow> =
            lines.iter().filter(|l| l.store_id == store_id).collect();
        let has_template = store_lines.iter().any(|l| {
            l.shipping_template_id
                .as_ref()
                .is_some_and(|id| templates.contains_key(id))
        });
        if !has_template {
            out.push((
                store_id,
                shipping_fee_for_with_threshold(store_subtotal, city, "standard", threshold),
            ));
            continue;
        }
        let mut fee = 0i64;
        // Template groups.
        let mut group_ids: Vec<String> = store_lines
            .iter()
            .filter_map(|l| l.shipping_template_id.clone())
            .filter(|id| templates.contains_key(id))
            .collect();
        group_ids.sort();
        group_ids.dedup();
        for template_id in &group_ids {
            let group: Vec<&&CartLineRow> = store_lines
                .iter()
                .filter(|l| l.shipping_template_id.as_deref() == Some(template_id.as_str()))
                .collect();
            if group.iter().all(|l| l.free_shipping) {
                continue;
            }
            let weight_g: i64 = group
                .iter()
                .map(|l| {
                    l.qty.max(0)
                        * l.variant_weight_g
                            .or(l.package_weight_g)
                            .unwrap_or(0)
                            .max(0)
                })
                .sum();
            let (base_fee, per_kg_fee, free_over) = templates[template_id];
            fee += crate::product_ext::template_shipping_fee(
                base_fee,
                per_kg_fee,
                free_over,
                weight_g,
                store_subtotal,
                "standard",
                threshold,
            );
        }
        // Non-template lines in a mixed store: legacy fee on their
        // own subtotal.
        let plain_subtotal: i64 = store_lines
            .iter()
            .filter(|l| {
                l.shipping_template_id
                    .as_ref()
                    .is_none_or(|id| !templates.contains_key(id))
            })
            .map(|l| l.line_total())
            .sum();
        if plain_subtotal > 0
            || store_lines.iter().any(|l| {
                l.shipping_template_id
                    .as_ref()
                    .is_none_or(|id| !templates.contains_key(id))
            })
        {
            fee += shipping_fee_for_with_threshold(plain_subtotal, city, "standard", threshold);
        }
        out.push((store_id, fee));
    }
    Ok(out)
}

/// Method adjustment on a per-store standard fee, mirroring the
/// legacy rules: express = standard + 90 per store (never free),
/// economy = standard.
fn method_fee(standard_by_store: &[(String, i64)], method: &str) -> i64 {
    match method.trim().to_ascii_lowercase().as_str() {
        "express" => standard_by_store.iter().map(|(_, fee)| fee + 90).sum(),
        _ => standard_by_store.iter().map(|(_, fee)| *fee).sum(),
    }
}

fn shipping_options_from(standard_by_store: &[(String, i64)]) -> ShippingOptions {
    ShippingOptions {
        standard: method_fee(standard_by_store, "standard"),
        express: method_fee(standard_by_store, "express"),
        economy: method_fee(standard_by_store, "economy"),
    }
}

/// Coupon ids this user already redeemed (B3-01). One query for the
/// whole set — the preview only needs membership, not rows.
async fn redeemed_coupon_ids(pool: &SqlitePool, user_id: &str) -> Result<HashSet<String>> {
    let ids: Vec<String> =
        sqlx::query_scalar("SELECT coupon_id FROM coupons_redemptions WHERE user_id = ?")
            .bind(user_id)
            .fetch_all(pool)
            .await?;
    Ok(ids.into_iter().collect())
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
    // Loop 4 (S4-BE-2): the coupon load, the redemption check and the
    // coins balance are independent — run them concurrently instead of
    // three sequential pool round-trips. Under contention each pool
    // acquisition queues, so sequential waits added up; concurrent
    // waits overlap. `coupon_owners` still waits on `fetched`.
    let (fetched, redeemed_ids, balance) = tokio::join!(
        fetch_coupons(pool, codes),
        redeemed_coupon_ids(pool, user_id),
        coins_balance(pool, user_id),
    );
    let fetched = fetched?;
    let redeemed_ids: HashSet<String> = redeemed_ids?;
    let balance = balance?;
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
    let platform_coupons_on = coupons_enabled(pool).await;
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
                        reason_code: Some(crate::pricing::CouponRejectReason::NotFound),
                    });
                    continue;
                }
                // P1 AFF- reservation: a non-genuine AFF row is
                // unknown at preview/checkout (no discount, and
                // the single-use exemption below only ever applies
                // to a genuine synced affiliate coupon).
                if is_aff_code(code) && !aff_coupon_genuine(pool, &db.coupon).await {
                    if strict_coupons {
                        return Err(ApiError::BadRequest(format!(
                            "coupon {code} is unknown, inactive or expired"
                        )));
                    }
                    placeable = false;
                    placeable_reason =
                        Some("That promo code isn't valid for this order.".to_string());
                    discounts.push(crate::pricing::CouponDiscount {
                        code: code.clone(),
                        amount: 0,
                        applies: false,
                        reason: Some("unknown, inactive or expired code".to_string()),
                        reason_code: Some(crate::pricing::CouponRejectReason::NotFound),
                    });
                    continue;
                }
                // Platform coupons OFF (owner decision, batch C
                // kill switch): every non-AFF coupon is unknown
                // at preview/checkout while OFF, whatever its
                // scope or binding. Genuine AFF codes (checked
                // above) are the only exception.
                if !platform_coupons_on && !is_aff_code(code) {
                    if strict_coupons {
                        return Err(ApiError::BadRequest(format!(
                            "coupon {code} is unknown, inactive or expired"
                        )));
                    }
                    placeable = false;
                    placeable_reason =
                        Some("That promo code isn't valid for this order.".to_string());
                    discounts.push(crate::pricing::CouponDiscount {
                        code: code.clone(),
                        amount: 0,
                        applies: false,
                        reason: Some("unknown, inactive or expired code".to_string()),
                        reason_code: Some(crate::pricing::CouponRejectReason::NotFound),
                    });
                    continue;
                }
                if redeemed_ids.contains(&db.id) && !is_aff_code(code) {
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
                        reason_code: Some(crate::pricing::CouponRejectReason::AlreadyRedeemed),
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
                    reason_code: Some(crate::pricing::CouponRejectReason::NotFound),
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
    // `balance` was loaded concurrently with the coupons above (Loop 4).
    let coins = if use_coins {
        coins_discount(balance, cart_subtotal - discount_total, cart_subtotal)
    } else {
        crate::pricing::CoinsOutcome {
            discount: 0,
            coins_spent: 0,
        }
    };
    let threshold = crate::settings::free_shipping_threshold(pool).await;
    let standard_by_store = standard_shipping_by_store(pool, lines, city, threshold).await?;
    let shipping_fee = method_fee(&standard_by_store, shipping_method);
    let shipping_by_store = standard_by_store
        .iter()
        .map(|(store_id, standard)| StoreShipping {
            store_id: store_id.clone(),
            shipping_fee: if shipping_method.eq_ignore_ascii_case("express") {
                standard + 90
            } else {
                *standard
            },
        })
        .collect();
    // Self-buy: preview must say unplaceable (checkout 403s) when
    // the cart contains the buyer's own store's products.
    if placeable
        && lines
            .iter()
            .any(|l| l.store_owner_user_id.as_deref() == Some(user_id))
    {
        placeable = false;
        placeable_reason = Some("You cannot buy from your own store.".to_string());
    }
    let total = grand_total(cart_subtotal, discount_total, coins.discount, shipping_fee);
    Ok(CheckoutBreakdown {
        subtotal: cart_subtotal,
        discounts,
        discount_total,
        coins_discount: coins.discount,
        coins_spent: coins.coins_spent,
        coins_balance: balance,
        shipping_fee,
        shipping_by_store,
        shipping_method: shipping_method.to_string(),
        shipping_options: shipping_options_from(&standard_by_store),
        city: city.to_string(),
        total,
        item_count: lines.iter().map(|l| l.qty).sum(),
        placeable,
        placeable_reason,
    })
}

/// HTTP wrapper for checkout preview (Loop 45, E7 P3): when
/// the preview carried coupon codes it was charged against
/// the coupon-validate budget in-handler, but the response —
/// success, a later 400 (cart empty, bad address), or the
/// 429 itself — carried no `RateLimit-*` headers, unlike
/// `POST /coupons/validate`. The charge's [`RateCheck`] now
/// rides out of [`checkout_preview_charged`] and is stamped
/// here on every outcome. A no-code preview is unlimited by
/// design and honestly carries no rate headers.
async fn checkout_preview_http(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CheckoutPreviewBody>,
) -> Response {
    let (result, charge) = checkout_preview_charged(State(state), auth, Json(body)).await;
    let mut res = match result {
        Ok(json) => json.into_response(),
        Err(err) => err.into_response(),
    };
    if let Some(check) = charge {
        insert_rate_headers(&mut res, COUPON_VALIDATE_PER_MIN, &check);
    }
    res
}

/// Direct-call form (tests): same logic, headers dropped.
#[cfg(test)]
async fn checkout_preview(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CheckoutPreviewBody>,
) -> Result<Json<ApiResponse<CheckoutBreakdown>>> {
    checkout_preview_charged(State(state), auth, Json(body))
        .await
        .0
}

async fn checkout_preview_charged(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CheckoutPreviewBody>,
) -> (
    Result<Json<ApiResponse<CheckoutBreakdown>>>,
    Option<RateCheck>,
) {
    // The coupon-oracle charge, when one was made, for the
    // HTTP wrapper's RateLimit-* headers (Loop 45).
    let mut charge: Option<RateCheck> = None;
    let result = checkout_preview_inner(state, auth, body, &mut charge).await;
    (result, charge)
}

async fn checkout_preview_inner(
    state: AppState,
    auth: AuthUser,
    body: CheckoutPreviewBody,
    charge: &mut Option<RateCheck>,
) -> Result<Json<ApiResponse<CheckoutBreakdown>>> {
    // Loop 44: validate the buyer note at preview too (price is
    // unaffected; the value itself is only persisted at checkout).
    clean_buyer_note(body.buyer_note)?;
    let codes = clean_coupon_codes(merge_coupon_code(body.coupon_codes, body.coupon_code))?;
    // Council Loop 19 (E8 P2): preview returns a per-code verdict
    // (unknown/inactive/expired vs redeemed vs inapplicable vs
    // applied+discount) for up to MAX_STACKED_COUPONS codes, so with
    // codes present it is a coupon-guessing oracle and must not
    // bypass the Loop 16 validate cap. Charge each deduped code
    // against the same scope, limit and 60 s window as
    // `POST /coupons/validate` (30/min; validate-many likewise costs
    // one per code), before any cart/pricing work. A preview with
    // no codes is the ordinary checkout-entry path and stays
    // unlimited. Note the validate middleware keys its bucket by
    // bearer-token hash (+ IP backstop) because it cannot resolve
    // the user id; here the authenticated user id is known, so this
    // is the per-user bucket under the same `coupon-validate`
    // scope — same budget size, not literally the middleware's
    // token bucket.
    if !codes.is_empty() {
        // Loop 45: keep the RateCheck for the wrapper's
        // RateLimit-* headers — on refusal too, so the 429
        // itself carries limit/remaining/reset.
        match check_rate_window_n_info(
            "coupon-validate",
            &auth.user_id,
            COUPON_VALIDATE_PER_MIN,
            std::time::Duration::from_secs(60),
            codes.len() as u32,
        ) {
            Ok(check) => *charge = Some(check),
            Err((err, check)) => {
                *charge = Some(check);
                return Err(err);
            }
        }
    }
    let shipping_method = clean_shipping_method(body.shipping_method)?;
    // Loop 3 W3: a blank address_id is a friendly 400, exactly like
    // checkout ("delivery address is required") — not the 404 that
    // `resolve_city` would produce for the empty id.
    if let Some(aid) = body.address_id.as_deref() {
        if aid.trim().is_empty() {
            return Err(ApiError::BadRequest("delivery address is required".into()));
        }
    }
    // Loop 4 (S4-BE-2): cart lines and city resolution are independent
    // — run them concurrently instead of two sequential pool
    // round-trips. Error precedence is unchanged: an empty cart still
    // 400s before a bad address 404s.
    let (lines, city) = tokio::join!(
        load_cart_lines(&state.pool, &auth.user_id),
        resolve_city(
            &state.pool,
            &auth.user_id,
            body.city.as_deref(),
            body.address_id.as_deref(),
        ),
    );
    let lines = lines?;
    if lines.is_empty() {
        return Err(ApiError::BadRequest("cart is empty".into()));
    }
    let city = city?;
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
    address_line_2: Option<String>,
    city: String,
    state: Option<String>,
    postal_code: Option<String>,
    country: Option<String>,
}

impl AddressRow {
    /// Full one-line delivery address for the order snapshot:
    /// line1 + line2 + state + postal + country (the snapshot
    /// used to drop everything after line1/city).
    fn full_address(&self) -> String {
        let mut parts = vec![self.address_line.clone()];
        for part in [
            self.address_line_2.as_deref(),
            self.state.as_deref(),
            self.postal_code.as_deref(),
            self.country.as_deref(),
        ] {
            if let Some(v) = part.map(str::trim).filter(|v| !v.is_empty()) {
                parts.push(v.to_string());
            }
        }
        parts.join(", ")
    }
}

/// Validate + extract the optional `Idempotency-Key` header
/// (B3-06; Loop 43 E7 P3). Absent is fine (keyless checkout
/// keeps working); PRESENT but malformed is a 400, never
/// silently ignored — the old extractor dropped empty /
/// whitespace / non-ASCII values and accepted a 5000-char key
/// verbatim into `idempotency_keys`, so a client that believed
/// it was protected against double-submit was not, and the
/// table could be filled with unbounded key strings.
/// Accepted shape: 1–128 chars of `[A-Za-z0-9._~:-]` (the
/// frontend sends a UUID, or its `nook-<base36>-…` fallback;
/// both fit). The rejected value is never echoed back.
pub(crate) fn idempotency_key(headers: &HeaderMap) -> Result<Option<String>> {
    let mut values = headers.get_all("Idempotency-Key").iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    let invalid = || {
        ApiError::BadRequest(
            "Idempotency-Key must be 1-128 characters of letters, digits, '.', '_', '~', ':' or '-'"
                .into(),
        )
    };
    if values.next().is_some() {
        return Err(invalid());
    }
    let value = value.to_str().map_err(|_| invalid())?;
    if value.is_empty()
        || value.len() > 128
        || !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b':' | b'-'))
    {
        return Err(invalid());
    }
    Ok(Some(value.to_string()))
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
    // Loop 43: a malformed Idempotency-Key is a 400 before any
    // rate-limit/coupon work (the middleware also validates it
    // pre-extractor; this keeps direct handler calls honest).
    let idem_key = idempotency_key(&headers)?;
    // Abuse cap (2026-11-29 audit): checkout had no rate limit.
    check_rate("checkout", &auth.user_id, CHECKOUT_PER_MIN)?;
    // Admin suspension (039): suspended accounts cannot place orders
    // (sessions are also revoked at suspend time; this is the belt
    // to that braces for any token issued before the column existed).
    // Boolean query: the Option<String> scalar pattern decoded
    // NULL as Some("") (verified live 2026-12-13 in OAuth), which
    // would block every checkout as "suspended".
    let suspended: i64 =
        sqlx::query_scalar("SELECT suspended_at IS NOT NULL FROM users WHERE id = ?")
            .bind(&auth.user_id)
            .fetch_optional(&state.pool)
            .await?
            .flatten()
            .unwrap_or(0);
    if suspended == 1 {
        return Err(ApiError::Forbidden(
            "your account is suspended; contact support".into(),
        ));
    }
    let codes = clean_coupon_codes(merge_coupon_code(body.coupon_codes, body.coupon_code))?;
    let shipping_method = clean_shipping_method(body.shipping_method)?;
    let buyer_note = clean_buyer_note(body.buyer_note)?;
    let use_coins = body.use_coins.unwrap_or(false);

    // B3-06: replay of a previous checkout with the same key returns the
    // original orders instead of creating a second order.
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
        "SELECT recipient, phone, address_line, address_line_2, city, \
                state, postal_code, country FROM addresses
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
        address_line_2: addr.try_get("address_line_2")?,
        city: addr.try_get("city")?,
        state: addr.try_get("state")?,
        postal_code: addr.try_get("postal_code")?,
        country: addr.try_get("country")?,
    };
    // Saved address city is authoritative for shipping pricing;
    // a body `city` override no longer underpays shipping for a
    // parcel that still ships to the saved address.
    let _ = &body.city;
    let city = address.city.clone();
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
    // Wash-order block: a seller cannot buy from their own store
    // (ranking/coin/commission farm). Preview marks this
    // unplaceable; checkout is the authority.
    if lines
        .iter()
        .any(|l| l.store_owner_user_id.as_deref() == Some(auth.user_id.as_str()))
    {
        return Err(ApiError::Forbidden(
            "you cannot buy from your own store".into(),
        ));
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

    // 3b. Expected-total consent (orders P2): when the client sent
    // the total it previewed, any drift (price, shipping, coupon,
    // coins) is a 409 naming both totals — no order, no stock move,
    // cart untouched — instead of a silent bait-switch charge.
    if let Some(expected) = body.expected_total {
        if expected != breakdown.total {
            return Err(ApiError::Conflict(format!(
                "total changed since preview: expected {expected}, now {} — review the updated total and try again",
                breakdown.total
            )));
        }
    }
    // 3c. max_per_shopper is per SHOPPER, not per checkout (orders
    // P2): prior non-cancelled purchases of the same product plus
    // this cart's aggregated qty (all variant lines together) must
    // stay within the cap. The per-line clamp in section 4 alone
    // let a shopper re-buy the cap on every checkout, and split it
    // across variant lines in one checkout. Cancelled orders do
    // not count (the goods came back); refunded-but-completed
    // orders still count (no per-item refund qty is stored).
    {
        let mut wanted: BTreeMap<&str, (i64, i64, &str)> = BTreeMap::new();
        for line in &lines {
            if let Some(cap) = line.max_per_shopper.filter(|m| *m > 0) {
                let e = wanted.entry(line.product_id.as_str()).or_insert((
                    cap,
                    0,
                    line.product_name.as_str(),
                ));
                e.1 += line.qty;
            }
        }
        for (product_id, (cap, qty, name)) in wanted {
            let prior: i64 = sqlx::query_scalar(
                "SELECT COALESCE(SUM(oi.qty), 0) FROM order_items oi \
                 JOIN orders o ON o.id = oi.order_id \
                 WHERE o.user_id = ? AND oi.product_id = ? \
                   AND o.status <> 'cancelled'",
            )
            .bind(&auth.user_id)
            .bind(product_id)
            .fetch_one(&mut *tx)
            .await?;
            if prior + qty > cap {
                return Err(ApiError::Conflict(format!(
                    "limited to {cap} per shopper for {name}: you already bought {prior}"
                )));
            }
        }
    }

    // 4. Stock check + decrement (409 if stock changed since the cart was
    // built). `sold` does NOT rise here: unpaid placed orders farmed
    // ranking (wash-order P1). Sold is counted once at completion
    // (mark_sold_counted, confirm-receipt / sweep). B3-08: re-clamp every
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
            "UPDATE products SET stock = stock - ?
             WHERE id = ? AND stock >= ?",
        )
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
    // (subtotal − discount); each store's order carries its OWN
    // shipping fee (breakdown.shipping_by_store).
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
        let shipping_here = breakdown
            .shipping_by_store
            .iter()
            .find(|s| &s.store_id == store_id)
            .map(|s| s.shipping_fee)
            .unwrap_or(0);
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
                 ship_by, buyer_note, address_line_2, state, postal_code, country)
             VALUES (?, ?, ?, ?, 'placed', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
        .bind(address.full_address())
        .bind(&city)
        .bind(&shipping_method)
        .bind(&payment_method)
        .bind(&ship_by)
        .bind(&buyer_note)
        .bind(&address.address_line_2)
        .bind(&address.state)
        .bind(&address.postal_code)
        .bind(&address.country)
        .execute(&mut *tx)
        .await?;
        let mut items: Vec<OrderItem> = Vec::new();
        for line in &store_lines[store_id] {
            let item_id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT INTO order_items (id, order_id, product_id, name, variant_name,
                     variant_id, unit_price, qty, line_total, category_snapshot)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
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
            .bind(&line.category)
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
                address: Some(address.full_address()),
                city: Some(city.clone()),
                shipping_method: shipping_method.clone(),
                payment_method: Some(payment_method.clone()),
                buyer_note: buyer_note.clone(),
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
        if is_aff_code(code) {
            // Genuine affiliate coupons are reusable per buyer
            // (QA 2026-12-15); order_coupons above records each
            // use. Non-genuine AFF rows were rejected in
            // build_breakdown_in_tx, so no fake code reaches here
            // to claim this exemption.
            continue;
        }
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

    // 8. Coins spend ledger entries, ONE PER ORDER (FIX-WAVE-2
    // P1 multi-store coin laundering): the old single 'redeem'
    // row sat on the first order only, so a refund/cancel of
    // the 2nd+ store's order found no redeem lot for that
    // order_id and refunded coins as a fresh NON-EXPIRING lot.
    // Per-order rows (each order's coins_used, summing to
    // coins_spent) let redeem_lot_earliest_expiry inherit the
    // funding lots' expiry for every store's order.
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
        let mut balance_after = fresh_balance;
        let mut recorded = 0i64;
        for detail in &created {
            let coins_here = detail.order.coins_used;
            if coins_here <= 0 {
                continue;
            }
            balance_after -= coins_here;
            recorded += coins_here;
            sqlx::query(
                "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after)
                 VALUES (?, ?, ?, 'redeem', ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&auth.user_id)
            .bind(-coins_here)
            .bind(&detail.order.id)
            .bind(balance_after)
            .execute(&mut *tx)
            .await?;
        }
        // Defensive remainder (per-order coins_used sums to
        // coins_spent by construction): never lose spend from
        // the ledger if the split ever drifts.
        let remainder = breakdown.coins_spent - recorded;
        if remainder != 0 {
            balance_after -= remainder;
            sqlx::query(
                "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after)
                 VALUES (?, ?, ?, 'redeem', ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&auth.user_id)
            .bind(-remainder)
            .bind(first_order_id.clone())
            .bind(balance_after)
            .execute(&mut *tx)
            .await?;
        }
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
    // Affiliate attribution (032): cookie -> conversion + commission
    // per created order, idempotent on order_id. Best-effort after
    // commit like the notifications below — an attribution failure
    // must never turn a placed order into a 500.
    {
        let cookie = headers
            .get(axum::http::header::COOKIE)
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        // FIX-WAVE-2 P1: pass ALL created orders; the ONE scope
        // gate is affiliate::attribute_order (store/product link
        // -> promoted store only, category link -> orders with
        // that category, general link -> sitewide). The old
        // promoted_order_ids pre-filter diverged from
        // resolve_attribution: general links earned nothing and
        // a newer REF-cookie click (last-click steal) was scoped
        // by the stale visitor row.
        let ids: Vec<String> = created.iter().map(|o| o.order.id.clone()).collect();
        if let Err(e) = super::affiliate::attribute_checkout(
            &state.pool,
            &auth.user_id,
            cookie.as_deref(),
            &ids,
        )
        .await
        {
            tracing::error!(error = %e, "affiliate checkout attribution failed");
        }
        // Affiliate coupon attribution: AFF- codes count for their
        // affiliate even without a tracking cookie.
        let mut seen_coupon_codes: std::collections::HashSet<&str> =
            std::collections::HashSet::new();
        for (code, store_idx, _) in &coupon_shares {
            if !seen_coupon_codes.insert(code.as_str()) {
                continue;
            }
            // P1: attribution only for a genuine synced AFF coupon
            // (defense in depth — checkout already rejected fakes).
            let genuine = match fetched.iter().find(|c| c.coupon.code == *code) {
                Some(db) => aff_coupon_genuine(&state.pool, &db.coupon).await,
                None => false,
            };
            if !genuine {
                continue;
            }
            if let Some(affiliate_id) =
                super::affiliate_plus::affiliate_id_for_coupon(&state.pool, code).await
            {
                // Only the coupon store's order earns (QA
                // 2026-12-15), not every store in the checkout.
                let scoped: Vec<String> = created
                    .get(*store_idx)
                    .map(|o| vec![o.order.id.clone()])
                    .unwrap_or_default();
                if let Err(e) = super::affiliate::attribute_checkout_affiliate(
                    &state.pool,
                    &auth.user_id,
                    &affiliate_id,
                    &scoped,
                )
                .await
                {
                    tracing::error!(error = %e, "affiliate coupon attribution failed");
                }
            }
        }
    }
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
            Some("order_placed"),
            &serde_json::json!({"order_number": o.order.order_number}),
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
                    Some("order_new_seller"),
                    &serde_json::json!({
                        "order_number": o.order.order_number,
                        "store": o.store_name.clone().unwrap_or_default(),
                        "total": o.order.total,
                        "items": o.items.len(),
                    }),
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
    let platform_coupons_on = coupons_enabled_conn(tx).await;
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
                // P1 AFF- reservation, authoritative in-tx check:
                // fake AFF rows never discount and get no
                // single-use exemption.
                if is_aff_code(code) && !aff_coupon_genuine_conn(tx, &db.coupon).await {
                    return Err(ApiError::BadRequest(format!(
                        "coupon {code} is unknown, inactive or expired"
                    )));
                }
                // Platform coupons OFF kill switch: no non-AFF
                // coupon redeems in-tx either (see build_breakdown).
                if !platform_coupons_on && !is_aff_code(code) {
                    return Err(ApiError::BadRequest(format!(
                        "coupon {code} is unknown, inactive or expired"
                    )));
                }
                if already > 0 && !is_aff_code(code) {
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
    let threshold: i64 = sqlx::query_scalar(
        "SELECT CAST(value AS INTEGER) FROM platform_settings \
         WHERE key = 'free_shipping_threshold'",
    )
    .fetch_optional(&mut **tx)
    .await?
    .flatten()
    .unwrap_or(crate::settings::DEFAULT_FREE_SHIPPING_THRESHOLD);
    let standard_by_store = standard_shipping_by_store(&mut **tx, lines, city, threshold).await?;
    let shipping_fee = method_fee(&standard_by_store, shipping_method);
    let shipping_by_store = standard_by_store
        .iter()
        .map(|(store_id, standard)| StoreShipping {
            store_id: store_id.clone(),
            shipping_fee: if shipping_method.eq_ignore_ascii_case("express") {
                standard + 90
            } else {
                *standard
            },
        })
        .collect();
    let total = grand_total(cart_subtotal, discount_total, coins.discount, shipping_fee);
    Ok(CheckoutBreakdown {
        subtotal: cart_subtotal,
        discounts: breakdown.discounts,
        discount_total,
        coins_discount: coins.discount,
        coins_spent: coins.coins_spent,
        coins_balance: balance,
        shipping_fee,
        shipping_by_store,
        shipping_method: shipping_method.to_string(),
        shipping_options: shipping_options_from(&standard_by_store),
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
        buyer_note: r.try_get("buyer_note").unwrap_or(None),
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
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<Order>>> {
    // Loop 41 strict params: `limit`/`offset`/`sort=banana`/
    // bogus were silently ignored. FE sends exactly these
    // (suite.js orderFilters + status/deleted/page/per_page,
    // help.js search/page/per_page).
    crate::models::validate_query_params(
        &raw_query,
        &[
            "status", "search", "from", "to", "deleted", "page", "per_page",
        ],
    )?;
    if let Some(status) = &q.status {
        if !ALLOWED_STATUSES.contains(&status.as_str()) {
            return Err(ApiError::BadRequest(format!("unknown status '{status}'")));
        }
    }
    let search = q.search.as_deref().map(str::trim).filter(|s| !s.is_empty());
    if let Some(s) = search {
        // Full-scan 2026-12-06 (W23-M4): the cap is characters, not
        // bytes — a Bangla search is ~3 bytes/char.
        if s.chars().count() > 100 {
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

/// Query for GET /api/v1/orders/details: comma-separated order ids.
#[derive(Debug, Deserialize)]
struct OrderDetailsQuery {
    ids: String,
}

/// Max ids per bulk-details call. The orders page hydrates at most one
/// page (20 rows); 50 leaves head-room without letting one call fan
/// out unboundedly.
const MAX_BULK_ORDER_IDS: usize = 50;

/// GET /api/v1/orders/details?ids=a,b,c — full details (items,
/// history, store name) for several own orders in ONE call (Loop 4,
/// S4-BE-2, E4). The orders page used to fire one GET /orders/:id per
/// row (up to 20 parallel calls, each re-running the ship-by sweep
/// and 4 queries); one call now runs a single sweep and four batched
/// queries. Results follow request order; foreign, deleted or unknown
/// ids are skipped (the single-order read's 404 rule, non-fatal
/// inside a batch).
async fn list_order_details(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<OrderDetailsQuery>,
) -> Result<Json<ApiResponse<Vec<OrderDetail>>>> {
    let mut ids: Vec<String> = Vec::new();
    for raw in q.ids.split(',') {
        let id = raw.trim().to_string();
        if id.is_empty() || ids.contains(&id) {
            continue;
        }
        ids.push(id);
    }
    if ids.is_empty() {
        return Err(ApiError::BadRequest(
            "ids required: comma-separated order ids".into(),
        ));
    }
    if ids.len() > MAX_BULK_ORDER_IDS {
        return Err(ApiError::BadRequest(format!(
            "at most {MAX_BULK_ORDER_IDS} order ids per request"
        )));
    }
    // Check-on-read auto-cancel (PK-E C-27), once for the whole batch
    // instead of once per order.
    let _ = sweep_overdue_orders(&state.pool).await;
    // One query per table, grouped in memory — no per-order N+1.
    // NOTE: `push_bind` appends its own `?` placeholder — the initial
    // SQL must NOT already contain one for the bound value.
    let mut ob = sqlx::QueryBuilder::new("SELECT * FROM orders WHERE user_id = ");
    ob.push_bind(&auth.user_id);
    ob.push(" AND deleted = 0 AND id IN (");
    {
        let mut separated = ob.separated(", ");
        for id in &ids {
            separated.push_bind(id);
        }
    }
    ob.push(")");
    let order_rows = ob.build().fetch_all(&state.pool).await?;
    let mut orders: Vec<Order> = Vec::with_capacity(order_rows.len());
    for r in &order_rows {
        orders.push(order_from_row(r)?);
    }
    if orders.is_empty() {
        return Ok(Json(ApiResponse::new(vec![])));
    }
    // Restore request order (the IN query returns DB order).
    let pos: HashMap<&str, usize> = ids
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect();
    orders.sort_by_key(|o| pos.get(o.id.as_str()).copied().unwrap_or(usize::MAX));
    let order_ids: Vec<&str> = orders.iter().map(|o| o.id.as_str()).collect();
    let mut ib = sqlx::QueryBuilder::new("SELECT * FROM order_items WHERE order_id IN (");
    {
        let mut separated = ib.separated(", ");
        for id in &order_ids {
            separated.push_bind(id);
        }
    }
    ib.push(") ORDER BY rowid");
    let item_rows = ib.build().fetch_all(&state.pool).await?;
    let mut items_by_order: HashMap<String, Vec<OrderItem>> = HashMap::new();
    for r in &item_rows {
        let item = OrderItem {
            id: r.try_get("id")?,
            order_id: r.try_get("order_id")?,
            product_id: r.try_get("product_id")?,
            name: r.try_get("name")?,
            variant_name: r.try_get("variant_name")?,
            variant_id: r.try_get("variant_id")?,
            unit_price: r.try_get("unit_price")?,
            qty: r.try_get("qty")?,
            line_total: r.try_get("line_total")?,
        };
        items_by_order
            .entry(item.order_id.clone())
            .or_default()
            .push(item);
    }
    let mut hb = sqlx::QueryBuilder::new("SELECT * FROM order_status_history WHERE order_id IN (");
    {
        let mut separated = hb.separated(", ");
        for id in &order_ids {
            separated.push_bind(id);
        }
    }
    hb.push(") ORDER BY at, rowid");
    let hist_rows = hb.build().fetch_all(&state.pool).await?;
    let mut hist_by_order: HashMap<String, Vec<OrderStatusEntry>> = HashMap::new();
    for r in &hist_rows {
        let entry = OrderStatusEntry {
            id: r.try_get("id")?,
            order_id: r.try_get("order_id")?,
            status: r.try_get("status")?,
            note: r.try_get("note")?,
            at: r.try_get("at")?,
        };
        hist_by_order
            .entry(entry.order_id.clone())
            .or_default()
            .push(entry);
    }
    let store_ids: Vec<&str> = orders
        .iter()
        .filter_map(|o| o.store_id.as_deref())
        .collect();
    let mut store_names: HashMap<String, String> = HashMap::new();
    if !store_ids.is_empty() {
        let mut sb = sqlx::QueryBuilder::new("SELECT id, name FROM stores WHERE id IN (");
        {
            let mut separated = sb.separated(", ");
            for id in &store_ids {
                separated.push_bind(id);
            }
        }
        sb.push(")");
        for r in sb.build().fetch_all(&state.pool).await? {
            let id: String = r.try_get("id")?;
            let name: String = r.try_get("name")?;
            store_names.insert(id, name);
        }
    }
    let mut out = Vec::with_capacity(orders.len());
    for order in orders {
        let oid = order.id.clone();
        let store_name = order
            .store_id
            .as_ref()
            .and_then(|s| store_names.get(s).cloned());
        out.push(OrderDetail {
            order,
            store_name,
            items: items_by_order.remove(&oid).unwrap_or_default(),
            history: hist_by_order.remove(&oid).unwrap_or_default(),
        });
    }
    Ok(Json(ApiResponse::new(out)))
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
    // Sold catch-up: orders completed via seller/admin paths
    // (which do not call mark_sold_counted in their tx) get
    // counted here, once, via the sold_counted guard.
    if let Ok(uncounted) = sqlx::query_scalar::<_, String>(
        "SELECT id FROM orders WHERE status = 'completed' AND sold_counted = 0 LIMIT 200",
    )
    .fetch_all(pool)
    .await
    {
        for oid in uncounted {
            if let Ok(mut tx) = pool.begin().await {
                if mark_sold_counted(&mut tx, &oid).await.is_ok() {
                    let _ = tx.commit().await;
                }
            }
        }
    }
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
    /// Stores whose stored `rating` drifted from live reviews and
    /// were healed by the same sweep (slice_b4 store rating).
    stores_ratings_recomputed: u64,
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
    let store_ratings_recomputed =
        crate::routes::slice_b4::recompute_all_store_ratings(&state.pool).await?;
    Ok(Json(ApiResponse::new(SweepResult {
        auto_cancelled_orders: auto_cancelled,
        escalated_disputes: escalated,
        products_ratings_recomputed: ratings_recomputed,
        stores_ratings_recomputed: store_ratings_recomputed,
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
/// `delivered` (→ `completed`). Security scan 2026-12-16 P1-2 (wash
/// trade): confirming from `shipped` completed an order with no
/// delivery and no COD collection, crediting seller balance/coins/
/// affiliate commission on money that never moved. There is no
/// `payment_status` column, so delivered + buyer receipt confirmation
/// is the COD-collected / payment-confirmed trigger. Grants the +5 delivery
/// coins per existing policy (once per order — the grant is guarded
/// inside `grant_delivery_coins`, so a seller-delivered order that
/// already granted them does not pay twice). Anything else is a 409.
async fn confirm_receipt(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<OrderDetail>>> {
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    if order.status != "delivered" {
        return Err(ApiError::Conflict(format!(
            "only a delivered order can be confirmed received (status is {})",
            order.status
        )));
    }
    let mut tx = state.pool.begin().await?;
    let flipped = sqlx::query(
        "UPDATE orders SET status = 'completed', updated_at = datetime('now') \
         WHERE id = ? AND status = 'delivered'",
    )
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() == 0 {
        return Err(ApiError::Conflict(
            "order status changed before confirmation; please reload and retry".into(),
        ));
    }
    // Final-gap P1 #4 (migration 051): freeze the per-order
    // commission snapshot at completion, in the same tx as the
    // flip (shared seller.rs stamp; NULL-guarded, never
    // overwritten), so a later rate edit cannot reprice it.
    super::seller::stamp_commission_snapshot(&mut tx, &order_id).await?;
    // Sold counts only now (delivered + buyer-confirmed = paid),
    // never at unpaid placement (wash-order P1).
    mark_sold_counted(&mut tx, &order_id).await?;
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
    // Affiliate lifecycle (delivered/payment_confirmed/approve), best-effort.
    let _ = super::affiliate::sync_lifecycle(&state.pool, None, Some(&order_id)).await;
    let order = load_own_order(&state.pool, &auth.user_id, &order_id).await?;
    let detail = load_order_detail(&state.pool, order).await?;
    Ok(Json(ApiResponse::new(detail)))
}

/// Count `products.sold` for an order exactly once, only when it
/// has reached delivered/completed (migration 055 `sold_counted`
/// is the once-only guard; legacy orders are backfilled counted
/// because placement used to count them). Callers: buyer
/// confirm-receipt (completed), the maintenance sweep (orders
/// completed by seller/admin paths), and — HANDOFF — seller.rs
/// order-status completion should call this in its tx too.
/// Units already refunded/restocked are not counted.
pub(crate) async fn mark_sold_counted(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
) -> Result<()> {
    let flipped = sqlx::query(
        "UPDATE orders SET sold_counted = 1 \
         WHERE id = ? AND sold_counted = 0 \
           AND status IN ('delivered', 'completed')",
    )
    .bind(order_id)
    .execute(&mut **tx)
    .await?;
    if flipped.rows_affected() == 0 {
        return Ok(());
    }
    let items = sqlx::query(
        "SELECT product_id, qty, restocked_qty, pending_restock_qty \
         FROM order_items WHERE order_id = ?",
    )
    .bind(order_id)
    .fetch_all(&mut **tx)
    .await?;
    for r in &items {
        let Some(pid) = r.try_get::<Option<String>, _>("product_id")? else {
            continue;
        };
        let qty: i64 = r.try_get("qty")?;
        let returned: i64 = r.try_get::<i64, _>("restocked_qty").unwrap_or(0)
            + r.try_get::<i64, _>("pending_restock_qty").unwrap_or(0);
        let count = (qty - returned).max(0);
        if count > 0 {
            sqlx::query("UPDATE products SET sold = sold + ? WHERE id = ?")
                .bind(count)
                .bind(&pid)
                .execute(&mut **tx)
                .await?;
        }
    }
    Ok(())
}

/// DELETE /api/v1/orders/:id — buyer soft-delete (slice B2). Only the
/// buyer's own order; a soft-deleted order is hidden from the buyer's
/// list/detail and shown only under `GET /orders?deleted=true`.
/// Deleting a still-open order (`placed`/`confirmed`) also cancels it:
/// stock (and variant stock) is restored and spent coins refunded via
/// the shared [`restore_cancelled_order`] path, and the status flips to
/// `cancelled` in the same transaction — that flip is the double-restore
/// guard, because the seller cancel and the ship-by sweep only restore
/// from `placed`/`confirmed`, so a deleted-then-cancelled order can never
/// restore twice (full-scan 2026-12-06, W04-M1). Deleting an order that
/// is already shipped/delivered/completed/cancelled only flips `deleted`
/// — its stock was already consumed or restored. Already-deleted → 409;
/// foreign/missing → 404.
async fn delete_order(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let order = load_own_order_any(&state.pool, &auth.user_id, &order_id).await?;
    if order.deleted {
        return Err(ApiError::Conflict("order is already deleted".into()));
    }
    // Loop 14 BE-5 P3: BEGIN IMMEDIATE serialises parallel deletes of
    // the same order (the loser waits on busy_timeout, then sees the
    // winner's committed deleted=1 below) instead of a deferred tx
    // either 500ing with BUSY_SNAPSHOT or — when its snapshot postdated
    // the winner — committing a no-op and still returning 200 +
    // notifying the seller a second time.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if order.status == "placed" || order.status == "confirmed" {
        // Atomic flip first: a concurrent cancel/sweep/delete sees the
        // status change and cannot restore the same stock twice.
        let flipped = sqlx::query(
            "UPDATE orders SET status = 'cancelled', updated_at = datetime('now') \
             WHERE id = ? AND status IN ('placed', 'confirmed')",
        )
        .bind(&order_id)
        .execute(&mut *tx)
        .await?;
        if flipped.rows_affected() == 1 {
            restore_cancelled_order(&mut tx, &order_id, &auth.user_id, order.coins_used).await?;
            sqlx::query(
                "INSERT INTO order_status_history (id, order_id, status, note) \
                 VALUES (?, ?, 'cancelled', 'Deleted by buyer (order cancelled, stock restored)')",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&order_id)
            .execute(&mut *tx)
            .await?;
        }
    }
    let marked = sqlx::query(
        "UPDATE orders SET deleted = 1, deleted_at = datetime('now'), \
         updated_at = datetime('now') WHERE id = ? AND deleted = 0",
    )
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    if marked.rows_affected() != 1 {
        // A parallel delete won: roll back (drop) and 409 — no second
        // 200, no second seller notification below.
        return Err(ApiError::Conflict("order is already deleted".into()));
    }
    tx.commit().await?;
    // B5-09 (FX-B4): notify the store owner, as the buyer cancel does —
    // a deleted open order is a cancelled order, and the seller may
    // already be preparing it. Best-effort; the delete already committed.
    if order.status == "placed" || order.status == "confirmed" {
        if let Some(store_id) = &order.store_id {
            if let Ok(Some(owner)) =
                super::notifications::store_owner_id(&state.pool, store_id).await
            {
                let _ = notify(
                    &state.pool,
                    &owner,
                    "order",
                    &format!("Order {} was deleted by the buyer", order.order_number),
                    "",
                    Some(&order_id),
                    Some("/commerce.html?view=seller&tab=orders"),
                    Some("order_deleted_by_buyer"),
                    &serde_json::json!({"order_number": order.order_number}),
                )
                .await;
            }
        }
    }
    Ok(Json(ApiResponse::new(serde_json::json!({
        "deleted": true,
        "id": order_id,
    }))))
}

/// Units of an item line that a cumulative refund of `refunded`
/// (out of `goods` refundable taka) has restored: the same fraction
/// of the line's quantity, floored. Cumulative — not per-refund —
/// so sequential partial refunds restore 1, then 2, then 3 units
/// of a 3-unit line and can never pass the quantity bought; a full
/// refund restores the whole line. A 1-unit line restores only on
/// a full refund (the item either comes back or it does not).
fn restored_qty(qty: i64, refunded: i64, goods: i64) -> i64 {
    if qty <= 0 || refunded <= 0 {
        return 0;
    }
    if goods <= 0 || refunded >= goods {
        return qty;
    }
    ((qty as i128 * refunded as i128) / goods as i128) as i64
}

/// How a restored slice returns to inventory.
#[derive(Clone, Copy, PartialEq)]
enum RestockMode {
    /// Goods never left / are back in hand: stock rises now.
    Immediate,
    /// Delivered-order refund/replace: goods are with the buyer.
    /// Only `pending_restock_qty` rises; stock rises when the
    /// seller confirms goods received
    /// ([`receive_returned_goods`]). A refund without returned
    /// goods must not inflate inventory.
    PendingGoods,
}

/// Restore the stock for the slice of an order refunded between
/// `refund_before` and `refund_after` (cumulative refunded taka out
/// of `goods`), inside the caller's transaction. `sold` falls by
/// the restored quantity only if it was ever counted
/// (`sold_counted`), floored at 0; variant stock follows the same
/// quantity (by `variant_id`, falling back to the variant name
/// for legacy/renamed rows — B3-11). Restocked + pending is
/// capped at the line qty, so refund-then-cancel,
/// replace-then-cancel and double-cancel can never restore a
/// unit twice (migration 055 accounting).
async fn restore_order_stock_fraction(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    refund_before: i64,
    refund_after: i64,
    goods: i64,
    mode: RestockMode,
) -> Result<()> {
    if refund_after <= refund_before {
        return Ok(());
    }
    let sold_counted: i64 = sqlx::query_scalar("SELECT sold_counted FROM orders WHERE id = ?")
        .bind(order_id)
        .fetch_optional(&mut **tx)
        .await?
        .unwrap_or(0);
    let items = sqlx::query(
        "SELECT id, product_id, variant_id, variant_name, qty, \
                restocked_qty, pending_restock_qty \
         FROM order_items WHERE order_id = ?",
    )
    .bind(order_id)
    .fetch_all(&mut **tx)
    .await?;
    for r in &items {
        let item_id: String = r.try_get("id")?;
        let product_id: Option<String> = r.try_get("product_id")?;
        let qty: i64 = r.try_get("qty")?;
        let Some(pid) = product_id else { continue };
        let already: i64 = r.try_get::<i64, _>("restocked_qty").unwrap_or(0)
            + r.try_get::<i64, _>("pending_restock_qty").unwrap_or(0);
        let want = restored_qty(qty, refund_after, goods) - restored_qty(qty, refund_before, goods);
        let delta = want.min((qty - already).max(0));
        if delta <= 0 {
            continue;
        }
        if mode == RestockMode::PendingGoods {
            sqlx::query(
                "UPDATE order_items SET pending_restock_qty = pending_restock_qty + ? \
                 WHERE id = ?",
            )
            .bind(delta)
            .bind(&item_id)
            .execute(&mut **tx)
            .await?;
            if sold_counted != 0 {
                sqlx::query("UPDATE products SET sold = MAX(sold - ?, 0) WHERE id = ?")
                    .bind(delta)
                    .bind(&pid)
                    .execute(&mut **tx)
                    .await?;
            }
            continue;
        }
        sqlx::query("UPDATE order_items SET restocked_qty = restocked_qty + ? WHERE id = ?")
            .bind(delta)
            .bind(&item_id)
            .execute(&mut **tx)
            .await?;
        if sold_counted != 0 {
            sqlx::query(
                "UPDATE products SET stock = stock + ?, sold = MAX(sold - ?, 0) WHERE id = ?",
            )
            .bind(delta)
            .bind(delta)
            .bind(&pid)
            .execute(&mut **tx)
            .await?;
        } else {
            sqlx::query("UPDATE products SET stock = stock + ? WHERE id = ?")
                .bind(delta)
                .bind(&pid)
                .execute(&mut **tx)
                .await?;
        }
        // Variant first by id; a 0-row id match falls back to the name
        // (renamed variant / legacy row without a recorded id).
        let variant_id: Option<String> = r.try_get("variant_id")?;
        let variant_name: Option<String> = r.try_get("variant_name")?;
        let mut vid = variant_id.clone();
        if let Some(id) = &vid {
            let hit = sqlx::query("UPDATE product_variants SET stock = stock + ? WHERE id = ?")
                .bind(delta)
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
                        .bind(delta)
                        .bind(id)
                        .execute(&mut **tx)
                        .await?;
                }
            }
        }
    }
    Ok(())
}

/// Seller confirms returned goods are physically back: pending
/// restock units move into stock (product + variant), exactly
/// once per unit. Returns units restocked. Called from the
/// disputes goods-received endpoint (seller/admin only there).
pub(crate) async fn receive_returned_goods(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
) -> Result<i64> {
    let items = sqlx::query(
        "SELECT id, product_id, variant_id, variant_name, pending_restock_qty \
         FROM order_items WHERE order_id = ? AND pending_restock_qty > 0",
    )
    .bind(order_id)
    .fetch_all(&mut **tx)
    .await?;
    let mut total = 0i64;
    for r in &items {
        let item_id: String = r.try_get("id")?;
        let pending: i64 = r.try_get("pending_restock_qty")?;
        if pending <= 0 {
            continue;
        }
        // Claim the pending units first (guarded), then restock.
        let claimed = sqlx::query(
            "UPDATE order_items \
             SET restocked_qty = restocked_qty + pending_restock_qty, \
                 pending_restock_qty = 0 \
             WHERE id = ? AND pending_restock_qty = ?",
        )
        .bind(&item_id)
        .bind(pending)
        .execute(&mut **tx)
        .await?;
        if claimed.rows_affected() == 0 {
            continue;
        }
        total += pending;
        let Some(pid) = r.try_get::<Option<String>, _>("product_id")? else {
            continue;
        };
        sqlx::query("UPDATE products SET stock = stock + ? WHERE id = ?")
            .bind(pending)
            .bind(&pid)
            .execute(&mut **tx)
            .await?;
        let variant_id: Option<String> = r.try_get("variant_id")?;
        let variant_name: Option<String> = r.try_get("variant_name")?;
        let mut done = false;
        if let Some(vid) = &variant_id {
            let hit = sqlx::query("UPDATE product_variants SET stock = stock + ? WHERE id = ?")
                .bind(pending)
                .bind(vid)
                .execute(&mut **tx)
                .await?;
            done = hit.rows_affected() == 1;
        }
        if !done {
            if let Some(vname) = variant_name {
                if let Some(vid) = sqlx::query_scalar::<_, String>(
                    "SELECT id FROM product_variants WHERE product_id = ? AND name = ?",
                )
                .bind(&pid)
                .bind(&vname)
                .fetch_optional(&mut **tx)
                .await?
                {
                    sqlx::query("UPDATE product_variants SET stock = stock + ? WHERE id = ?")
                        .bind(pending)
                        .bind(&vid)
                        .execute(&mut **tx)
                        .await?;
                }
            }
        }
    }
    Ok(total)
}

/// Goods-taka value of a replacement whose list subtotal is
/// `replacement_subtotal`, scaled by the original order's
/// goods/subtotal ratio (discounts/coins excluded the same way
/// the refund cap excludes them), rounded, capped at goods.
fn replacement_value_scaled(replacement_subtotal: i64, goods: i64, subtotal: i64) -> i64 {
    if replacement_subtotal <= 0 || goods <= 0 {
        return 0;
    }
    if subtotal <= 0 {
        return replacement_subtotal.min(goods);
    }
    let v =
        (replacement_subtotal as i128 * goods as i128 + (subtotal as i128) / 2) / subtotal as i128;
    (v as i64).min(goods).max(0)
}

/// FIX-WAVE-2 P1 (replace-then-refund double recovery): the
/// goods value already recovered via live replacement order(s)
/// for `order_id`. A replacement records no cash refund, so
/// `refund_total` alone left the full goods total refundable
/// on a second dispute — buyer kept replacement goods AND
/// cash. The replacement order itself is the record (its
/// subtotal, goods-scaled); every refund cap subtracts this.
/// Cancelled replacements recovered nothing and do not count.
pub(crate) async fn replacement_value_goods<'e, E>(executor: E, order_id: &str) -> Result<i64>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let row = sqlx::query(
        "SELECT o.subtotal AS subtotal, \
                MAX(o.subtotal - o.discount_total - o.coins_discount, 0) AS goods, \
                COALESCE((SELECT SUM(r.subtotal) FROM orders r \
                          WHERE r.replacement_of_order_id = o.id \
                            AND r.status <> 'cancelled'), 0) AS repl_subtotal \
         FROM orders o WHERE o.id = ?",
    )
    .bind(order_id)
    .fetch_optional(executor)
    .await?;
    Ok(match row {
        Some(r) => replacement_value_scaled(
            r.try_get::<i64, _>("repl_subtotal").unwrap_or(0),
            r.try_get::<i64, _>("goods").unwrap_or(0),
            r.try_get::<i64, _>("subtotal").unwrap_or(0),
        ),
        None => 0,
    })
}

/// Create the replacement order for a delivered/completed order
/// whose dispute resolved as `replace`: a real `placed` order
/// (total 0, linked via `replacement_of_order_id`, stock
/// decremented for the replacement units, `sold_counted = 1` so
/// it never counts as a new sale), while the returned units sit
/// in pending restock until goods are received. Idempotent: an
/// existing live replacement for this order is returned as-is.
/// Insufficient stock is a 409 — the dispute resolution rolls
/// back and stays open with a clear reason instead of promising
/// a replacement that cannot ship.
#[allow(clippy::type_complexity)]
async fn create_replacement_order(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    refund_total: i64,
    goods: i64,
) -> Result<String> {
    if let Some(existing) = sqlx::query_scalar::<_, String>(
        "SELECT id FROM orders WHERE replacement_of_order_id = ? \
           AND status <> 'cancelled' ORDER BY placed_at LIMIT 1",
    )
    .bind(order_id)
    .fetch_optional(&mut **tx)
    .await?
    {
        return Ok(existing);
    }
    let orig = sqlx::query(
        "SELECT user_id, store_id, subtotal, recipient, phone, address, city, \
                shipping_method, payment_method, address_line_2, state, \
                postal_code, country \
         FROM orders WHERE id = ?",
    )
    .bind(order_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("order not found".into()))?;
    let items = sqlx::query(
        "SELECT product_id, name, variant_name, variant_id, unit_price, qty, \
                restocked_qty, pending_restock_qty \
         FROM order_items WHERE order_id = ? ORDER BY rowid",
    )
    .bind(order_id)
    .fetch_all(&mut **tx)
    .await?;
    // Replacement units = unrefunded remainder not already back.
    let mut plan: Vec<(
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        i64,
        i64,
    )> = Vec::new();
    for r in &items {
        let qty: i64 = r.try_get("qty")?;
        let already: i64 = r.try_get::<i64, _>("restocked_qty").unwrap_or(0)
            + r.try_get::<i64, _>("pending_restock_qty").unwrap_or(0);
        let refunded_units = restored_qty(qty, refund_total, goods);
        let units = (qty - refunded_units.max(already)).max(0);
        if units > 0 {
            plan.push((
                r.try_get("product_id")?,
                r.try_get("name")?,
                r.try_get("variant_name")?,
                r.try_get("variant_id")?,
                r.try_get("unit_price")?,
                units,
            ));
        }
    }
    if plan.is_empty() {
        return Err(ApiError::Conflict(
            "nothing left to replace on this order (already refunded or returned)".into(),
        ));
    }
    // FIX-WAVE-2 P1 (99% partial then replace): unit flooring
    // left a whole unit replaceable after a 99% cash refund on
    // a 1-unit line (restored_qty floors to 0) — cash + full
    // replacement = double recovery. The replacement's goods
    // value must fit the UNREFUNDED remainder (1 taka rounding
    // tolerance); otherwise the seller refunds the remainder
    // in cash instead of replacing.
    {
        let plan_subtotal: i64 = plan
            .iter()
            .map(|(_, _, _, _, price, units)| price * units)
            .sum();
        let orig_subtotal: i64 = orig.try_get("subtotal").unwrap_or(0);
        let value = replacement_value_scaled(plan_subtotal, goods, orig_subtotal);
        let remainder = (goods - refund_total).max(0);
        if value > remainder + 1 {
            return Err(ApiError::Conflict(format!(
                "cannot replace: ৳{refund_total} of the ৳{goods} goods total was already refunded, \
                 so a ৳{value} replacement would exceed the ৳{remainder} remaining — refund the remainder instead"
            )));
        }
    }
    for (pid, name, _, variant_id, _, units) in &plan {
        if let Some(pid) = pid {
            let updated =
                sqlx::query("UPDATE products SET stock = stock - ? WHERE id = ? AND stock >= ?")
                    .bind(units)
                    .bind(pid)
                    .bind(units)
                    .execute(&mut **tx)
                    .await?;
            if updated.rows_affected() != 1 {
                return Err(ApiError::Conflict(format!(
                    "not enough stock to send a replacement for {name}"
                )));
            }
            if let Some(vid) = variant_id {
                let v_updated = sqlx::query(
                    "UPDATE product_variants SET stock = stock - ? \
                     WHERE id = ? AND stock >= ?",
                )
                .bind(units)
                .bind(vid)
                .bind(units)
                .execute(&mut **tx)
                .await?;
                if v_updated.rows_affected() != 1 {
                    return Err(ApiError::Conflict(format!(
                        "not enough variant stock to send a replacement for {name}"
                    )));
                }
            }
        }
    }
    let replacement_id = Uuid::new_v4().to_string();
    let day = Utc::now().format("%Y%m%d").to_string();
    let order_number = allocate_order_number(tx, &day).await?;
    let subtotal: i64 = plan
        .iter()
        .map(|(_, _, _, _, price, units)| price * units)
        .sum();
    let ship_by = (Utc::now() + Duration::days(SHIP_BY_DAYS))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    sqlx::query(
        "INSERT INTO orders (id, user_id, store_id, order_number, status, \
             subtotal, discount_total, shipping_fee, coins_used, coins_discount, \
             total, recipient, phone, address, city, shipping_method, \
             payment_method, ship_by, buyer_note, address_line_2, state, \
             postal_code, country, replacement_of_order_id, sold_counted) \
         VALUES (?, ?, ?, ?, 'placed', ?, ?, 0, 0, 0, 0, ?, ?, ?, ?, ?, ?, ?, \
                 'Replacement order', ?, ?, ?, ?, ?, 1)",
    )
    .bind(&replacement_id)
    .bind(orig.try_get::<String, _>("user_id")?)
    .bind(orig.try_get::<Option<String>, _>("store_id")?)
    .bind(&order_number)
    .bind(subtotal)
    .bind(subtotal)
    .bind(orig.try_get::<Option<String>, _>("recipient")?)
    .bind(orig.try_get::<Option<String>, _>("phone")?)
    .bind(orig.try_get::<Option<String>, _>("address")?)
    .bind(orig.try_get::<Option<String>, _>("city")?)
    .bind(orig.try_get::<String, _>("shipping_method")?)
    .bind(orig.try_get::<Option<String>, _>("payment_method")?)
    .bind(&ship_by)
    .bind(orig.try_get::<Option<String>, _>("address_line_2")?)
    .bind(orig.try_get::<Option<String>, _>("state")?)
    .bind(orig.try_get::<Option<String>, _>("postal_code")?)
    .bind(orig.try_get::<Option<String>, _>("country")?)
    .bind(order_id)
    .execute(&mut **tx)
    .await?;
    for (pid, name, variant_name, variant_id, price, units) in &plan {
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, variant_name, \
                 variant_id, unit_price, qty, line_total) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&replacement_id)
        .bind(pid)
        .bind(name)
        .bind(variant_name)
        .bind(variant_id)
        .bind(price)
        .bind(units)
        .bind(price * units)
        .execute(&mut **tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO order_status_history (id, order_id, status, note) \
         VALUES (?, ?, 'placed', 'Replacement order created from dispute')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&replacement_id)
    .execute(&mut **tx)
    .await?;
    // Returned units await physical receipt; dispute carries the
    // clear state + link to the replacement.
    restore_order_stock_fraction(
        tx,
        order_id,
        refund_total,
        goods.max(refund_total + 1),
        goods,
        RestockMode::PendingGoods,
    )
    .await?;
    sqlx::query(
        "UPDATE disputes SET return_state = 'replacement_created', \
                replacement_order_id = ?, updated_at = datetime('now') \
         WHERE order_id = ? AND status = 'resolved' AND resolution = 'replace'",
    )
    .bind(&replacement_id)
    .bind(order_id)
    .execute(&mut **tx)
    .await?;
    Ok(replacement_id)
}

/// Restore whatever stock a cancelled order has NOT already had
/// restored by dispute refunds, inside the caller's transaction.
/// The already-refunded fraction (`orders.refund_total` of the
/// goods total) is treated as already accounted, so a
/// refund-then-cancel restores each unit exactly once in total.
/// Stock-only: no coin movement. Shared by
/// [`restore_cancelled_order`],
/// [`restore_orders_for_deleted_user`] and the seller dispute
/// `replace` resolution.
///
/// Mode by order status at call time: placed/confirmed/cancelled
/// (cancel paths flip to cancelled first; goods never shipped)
/// restocks immediately. Delivered/completed means the seller
/// `replace` resolution — creates a real replacement order and
/// parks returned units in pending restock. Shipped (lost-parcel
/// cancel) parks units in pending restock until goods come back.
pub(crate) async fn restore_order_stock(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
) -> Result<()> {
    let row = sqlx::query(
        "SELECT status, refund_total, \
                subtotal - discount_total - coins_discount AS goods \
         FROM orders WHERE id = ?",
    )
    .bind(order_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(row) = row else { return Ok(()) };
    let status: String = row.try_get("status")?;
    let refund_total: i64 = row.try_get("refund_total").unwrap_or(0);
    let goods: i64 = row.try_get("goods").unwrap_or(0);
    match status.as_str() {
        "delivered" | "completed" => {
            create_replacement_order(tx, order_id, refund_total, goods).await?;
            Ok(())
        }
        "shipped" => {
            restore_order_stock_fraction(
                tx,
                order_id,
                refund_total,
                goods.max(refund_total + 1),
                goods,
                RestockMode::PendingGoods,
            )
            .await
        }
        _ => {
            restore_order_stock_fraction(
                tx,
                order_id,
                refund_total,
                goods.max(refund_total + 1),
                goods,
                RestockMode::Immediate,
            )
            .await
        }
    }
}

/// Apply a dispute refund of `amount` taka to an order, inside the
/// caller's transaction — THE shared refund path for buyer
/// counter-offer accept, seller resolve and admin resolve, so all
/// three move stock/coins identically. The caller must already
/// have flipped the dispute to `resolved` with a guarded UPDATE in
/// the same transaction (that flip is what makes the refund
/// once-only per dispute); this helper then, atomically:
///   * rejects a cancelled order / amount past the unrefunded
///     goods total (shipping excluded, as before),
///   * adds `amount` to `orders.refund_total`,
///   * restores stock + decrements `sold` for the refunded
///     fraction only (cumulative, see [`restored_qty`]) — a ৳40
///     refund on a ৳100 order no longer restores the whole line,
///     and repeat partial refunds can never restore past the
///     quantity bought,
///   * returns the cumulative pro-rata share of `coins_used`
///     (full refund = all coins not yet returned).
///     Returns the coins returned. A later cancel restores only the
///     remainder (see [`restore_cancelled_order`]), so refund-then-
///     cancel cannot double-restore stock or coins.
pub(crate) async fn apply_order_refund_in_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    amount: i64,
) -> Result<i64> {
    let order = sqlx::query(
        "SELECT user_id, status, coins_used, refund_total, \
                subtotal - discount_total - coins_discount AS goods \
         FROM orders WHERE id = ?",
    )
    .bind(order_id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("order not found".into()))?;
    let order_status: String = order.try_get("status")?;
    if order_status == "cancelled" {
        return Err(ApiError::Conflict("cannot refund a cancelled order".into()));
    }
    let buyer_id: String = order.try_get("user_id")?;
    let coins_used: i64 = order.try_get("coins_used")?;
    let refund_before: i64 = order.try_get("refund_total").unwrap_or(0);
    let goods: i64 = order.try_get("goods")?;
    // FIX-WAVE-2 P1: replacement goods already recovered count
    // against the cap (replace-then-refund double recovery).
    let replacement_value = replacement_value_goods(&mut **tx, order_id).await?;
    let unrefunded_goods = (goods - refund_before - replacement_value).max(0);
    if amount <= 0 || amount > unrefunded_goods {
        return Err(ApiError::BadRequest(format!(
            "refund_amount must be > 0 and no more than the unrefunded goods total ({unrefunded_goods}, excluding shipping)"
        )));
    }
    // Security scan 2026-12-16 P1-8: a refund + restock on an
    // unshipped order left it shippable (refund, then ship, deliver
    // and complete = buyer keeps goods AND money; seller nets 0 on
    // a completed order). No payment rail / COD is collected before
    // delivery, so the only honest pre-delivery refund is a full
    // refund that cancels the shipment in the same transaction.
    // Partial pre-delivery refunds and any refund while `shipped`
    // (goods in transit, COD not yet collected) are refused; the
    // dispute stays open and seller finances hold the disputed
    // amount (seller.rs `compute_finances`). Revisit when a prepaid
    // rail lands: prepaid refunds must cancel/return the shipment.
    let unshipped = matches!(order_status.as_str(), "placed" | "confirmed");
    // Shipped dead-end (orders scan): a lost parcel could never be
    // refunded — dispute open forever, seller resolve always 409.
    // A FULL refund is allowed once the parcel has been in transit
    // 15+ days (shipped history row); it cancels the order in the
    // same tx and parks units in pending restock (goods may still
    // come back via courier; stock rises only on goods-received).
    // Partial in-transit refunds stay refused.
    let mut lost_parcel = false;
    if order_status == "shipped" {
        let shipped_long_ago: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM order_status_history \
             WHERE order_id = ? AND status = 'shipped' \
               AND at <= datetime('now', '-15 days')",
        )
        .bind(order_id)
        .fetch_one(&mut **tx)
        .await?;
        if amount >= unrefunded_goods && shipped_long_ago > 0 {
            lost_parcel = true;
        } else {
            return Err(ApiError::Conflict(
                "cannot refund an order in transit; refund after delivery, or in full once it has been shipped for 15 days (lost parcel)".into(),
            ));
        }
    }
    if unshipped && amount < unrefunded_goods {
        return Err(ApiError::Conflict(
            "a partial refund needs a delivered order; before shipment, cancel the order or refund in full".into(),
        ));
    }
    let refund_after = refund_before + amount;
    sqlx::query("UPDATE orders SET refund_total = refund_total + ? WHERE id = ?")
        .bind(amount)
        .bind(order_id)
        .execute(&mut **tx)
        .await?;
    // Delivered/completed (and lost-parcel) refunds park units in
    // pending restock — stock rises only when goods are received.
    // Unshipped refunds restock immediately (goods never left).
    let mode = if unshipped {
        RestockMode::Immediate
    } else {
        RestockMode::PendingGoods
    };
    restore_order_stock_fraction(tx, order_id, refund_before, refund_after, goods, mode).await?;
    if mode == RestockMode::PendingGoods {
        // FIX-WAVE-2 P1: (re)arm awaiting_goods on the dispute
        // this refund just resolved — including a SECOND partial
        // return after an earlier goods-received, whose state
        // must reset (goods_received_at cleared) so the
        // goods-received action shows again for the new units.
        sqlx::query(
            "UPDATE disputes SET return_state = 'awaiting_goods', \
                    goods_received_at = NULL, \
                    updated_at = datetime('now') \
             WHERE id = (SELECT id FROM disputes \
                         WHERE order_id = ? AND status = 'resolved' \
                           AND resolution = 'refund' \
                         ORDER BY resolved_at DESC, rowid DESC LIMIT 1)",
        )
        .bind(order_id)
        .execute(&mut **tx)
        .await?;
    }
    // Cumulative pro-rata coins: target share of coins_used for the
    // refunded fraction, minus what earlier refunds already returned.
    let already_refunded_coins: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger \
         WHERE order_id = ? AND reason = 'refund'",
    )
    .bind(order_id)
    .fetch_one(&mut **tx)
    .await?;
    let target_coins = if goods > 0 {
        ((coins_used as i128 * refund_after.min(goods) as i128) / goods as i128) as i64
    } else {
        coins_used
    };
    let refund_coins = (target_coins - already_refunded_coins).max(0);
    if refund_coins > 0 {
        let balance = coins_balance(&mut **tx, &buyer_id).await?;
        // Anti-laundering: refunded coins inherit the expiry of
        // the lots that funded the checkout spend, never a fresh
        // non-expiring lot.
        let expires_at =
            super::cart::redeem_lot_earliest_expiry(&mut **tx, &buyer_id, order_id).await?;
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
             VALUES (?, ?, ?, 'refund', ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&buyer_id)
        .bind(refund_coins)
        .bind(order_id)
        .bind(balance + refund_coins)
        .bind(expires_at)
        .execute(&mut **tx)
        .await?;
    }
    if unshipped || lost_parcel {
        // Full pre-shipment refund = cancel the shipment atomically:
        // the order can never be shipped/delivered/completed after
        // this, and the shared cancel path releases coupons and any
        // coin remainder (stock/coins already restored above restore
        // only their remainder there, so nothing double-counts).
        let flipped = sqlx::query(
            "UPDATE orders SET status = 'cancelled', updated_at = datetime('now') \
             WHERE id = ? AND status IN ('placed', 'confirmed', 'shipped')",
        )
        .bind(order_id)
        .execute(&mut **tx)
        .await?;
        if flipped.rows_affected() != 1 {
            return Err(ApiError::Conflict(
                "order status changed before the refund; please reload and retry".into(),
            ));
        }
        // Lost parcel: units are already pending-restock from the
        // refund fraction above; restore_cancelled_order's stock
        // step is capped by restocked+pending, so it cannot
        // restock them immediately. It still releases coupons and
        // any coin remainder.
        restore_cancelled_order(tx, order_id, &buyer_id, coins_used).await?;
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, note) \
             VALUES (?, ?, 'cancelled', 'Full refund (order cancelled)')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(order_id)
        .execute(&mut **tx)
        .await?;
    }
    Ok(refund_coins)
}

/// Restore stock for a user whose account is being hard-deleted.
/// `delete_account` (routes::auth) hard-deletes the buyer's orders and
/// their `order_items` rows; without this, every still-open order
/// (`placed`/`confirmed`) permanently drains the seller's stock and
/// inflates `sold` (full-scan 2026-12-06, W20-F1: two deleted accounts
/// left the Spykar sweater 41→39, variant M 31→29, `sold` 133→135).
/// Call it inside the account-delete transaction BEFORE the
/// `order_items` rows are deleted — afterwards there is nothing left to
/// restore from. Only open orders restore: shipped/delivered/completed
/// orders already consumed their stock legitimately, cancelled orders
/// already restored theirs. No coin refund: the user's `coins_ledger`
/// rows are deleted with the account, so a refund would credit a deleted
/// user. This helper lives here (not in auth.rs) so the restore logic
/// stays next to the cancel path it mirrors; the one-line call in
/// `delete_account` is owned by the auth.rs worker (FX4).
// NOTE (FX3): intentionally unused until FX4 wires the call into
// `delete_account` (routes/auth.rs, before the `order_items` DELETE
// loop). Remove this allow once wired — until then, deleting an
// account still leaks stock for its open orders.
#[allow(dead_code)]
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

/// Restore stock + refund coins + release coupons for a cancelled
/// order, inside the caller's transaction. Shared by the buyer
/// cancel below, the ship-by sweep, buyer delete and the admin
/// cancel (all flip the status atomically first — that flip is the
/// once-only guard). Everything restores only the REMAINDER not
/// already returned by a dispute refund, so refund-then-cancel
/// cannot double-restore:
///   * stock/`sold`: the unrefunded fraction (see
///     [`restore_order_stock`]);
///   * coins: `coins_used` minus refund-ledger rows already paid
///     for this order;
///   * coupons: the redemption is released (deleted) so the buyer
///     can use the coupon again — including a coins-exchanged
///     coupon, which stays bound to them in `user_coupons` (the
///     exchange coins are NOT also refunded; the coupon itself is
///     the restoration). On a multi-store checkout the coupon is
///     released only once every order sharing it is cancelled, so
///     cancelling one store's order cannot free a coupon another
///     live order already discounted. `order_coupons` rows stay
///     for the cancelled order's invoice history.
pub(crate) async fn restore_cancelled_order(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    user_id: &str,
    coins_used: i64,
) -> Result<()> {
    restore_order_stock(tx, order_id).await?;
    // Dispute stuck after cancel: an open dispute on a cancelled
    // order could never resolve (seller resolve 409s on cancelled
    // orders) and stayed open forever. Close it here — every
    // cancel path (buyer/seller/admin/sweep/delete/full-refund)
    // funnels through this helper. The dispute that triggered a
    // full-refund cancel is already 'resolved', so it is untouched.
    sqlx::query(
        "UPDATE disputes SET status = 'closed', \
                resolution = COALESCE(resolution, 'cancelled'), \
                resolution_note = COALESCE(resolution_note, \
                    'Order cancelled; dispute closed'), \
                resolved_at = COALESCE(resolved_at, datetime('now')), \
                updated_at = datetime('now') \
         WHERE order_id = ? AND status IN ('open', 'waiting_seller', 'escalated')",
    )
    .bind(order_id)
    .execute(&mut **tx)
    .await?;
    // Refund the coins spent on this order that a dispute refund
    // has not already returned.
    let already_refunded_coins: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger \
         WHERE order_id = ? AND reason = 'refund'",
    )
    .bind(order_id)
    .fetch_one(&mut **tx)
    .await?;
    let refund_coins = (coins_used - already_refunded_coins).max(0);
    if refund_coins > 0 {
        let balance = coins_balance(&mut **tx, user_id).await?;
        // Anti-laundering: refunded coins inherit the funding
        // lots' expiry (see apply_order_refund_in_tx).
        let expires_at =
            super::cart::redeem_lot_earliest_expiry(&mut **tx, user_id, order_id).await?;
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at)
             VALUES (?, ?, ?, 'refund', ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(user_id)
        .bind(refund_coins)
        .bind(order_id)
        .bind(balance + refund_coins)
        .bind(expires_at)
        .execute(&mut **tx)
        .await?;
    }
    // Release coupons applied to this order (per-order shares in
    // order_coupons; legacy orders fall back to the redemption row
    // sitting on this order).
    let mut coupon_ids: Vec<String> =
        sqlx::query_scalar("SELECT coupon_id FROM order_coupons WHERE order_id = ?")
            .bind(order_id)
            .fetch_all(&mut **tx)
            .await?;
    if coupon_ids.is_empty() {
        coupon_ids = sqlx::query_scalar(
            "SELECT coupon_id FROM coupons_redemptions \
             WHERE user_id = ? AND order_id = ?",
        )
        .bind(user_id)
        .bind(order_id)
        .fetch_all(&mut **tx)
        .await?;
    }
    for coupon_id in &coupon_ids {
        // Another still-live order of this buyer discounted by the
        // same coupon (multi-store split) keeps it burned.
        let live_shares: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM order_coupons oc \
             JOIN orders o ON o.id = oc.order_id \
             WHERE oc.coupon_id = ? AND o.user_id = ? \
               AND o.id <> ? AND o.status <> 'cancelled'",
        )
        .bind(coupon_id)
        .bind(user_id)
        .bind(order_id)
        .fetch_one(&mut **tx)
        .await?;
        if live_shares == 0 {
            sqlx::query("DELETE FROM coupons_redemptions WHERE user_id = ? AND coupon_id = ?")
                .bind(user_id)
                .bind(coupon_id)
                .execute(&mut **tx)
                .await?;
        }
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
    // Affiliate lifecycle (cancelled -> commission reverse), best-effort.
    let _ = super::affiliate::sync_lifecycle(&state.pool, None, Some(&order_id)).await;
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
                Some("order_cancelled_by_buyer"),
                &serde_json::json!({"order_number": order.order_number}),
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
    // Delivery time = the EARLIEST `delivered`/`completed` history
    // row, so a later status write (confirm-receipt, a seller
    // re-marking delivered) can never reset the protection clock.
    // Fall back to the immutable placed_at — never updated_at,
    // which any order write bumps — when history has no delivery
    // row (legacy orders). Matches create_dispute_row in disputes.rs.
    let delivered_at = detail
        .history
        .iter()
        .filter(|h| h.status == "delivered" || h.status == "completed")
        .filter_map(|h| parse_db_time(&h.at))
        .min()
        .or_else(|| parse_db_time(&order.placed_at));
    let now = Utc::now();
    // Slice B2 (X-09) windows, admin-editable via platform_settings
    // (migration 039); defaults 15-day general / 90-day non-receipt.
    let general_days = crate::settings::buyer_protection_days(&state.pool).await;
    let non_receipt_days = crate::settings::non_receipt_days(&state.pool).await;
    let general_ends = delivered_at.map(|d| d + Duration::days(general_days));
    let non_receipt_ends = delivered_at.map(|d| d + Duration::days(non_receipt_days));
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
                            "The {general_days}-day general protection window ended {}. A non-receipt claim is still open until {} — open a dispute.",
                            fmt_date(general),
                            fmt_date(non_receipt)
                        ),
                    )
                } else {
                    (
                        false,
                        "expired",
                        Some(fmt_ts(general)),
                        vec![],
                        format!(
                            "Buyer protection ended {} (non-receipt window ended {}). Disputes can no longer be opened for this order.",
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
        protection_days_general: general_days,
        protection_days_non_receipt: non_receipt_days,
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

    /// Second buyer for the protection tests (Loop 4, S4-BE-2): the
    /// checkout rate limiter is process-global and keyed by user id
    /// (30/min), and every orders test shares `test_user()` — in a
    /// full parallel run the shared bucket exhausts and the protection
    /// tests 429 on their checkout. A dedicated buyer gets a fresh
    /// bucket, so they pass regardless of the suite burst.
    fn test_user2() -> AuthUser {
        AuthUser {
            user_id: "00000000-0000-4000-8000-000000000002".to_string(),
            email: "orders-test-buyer2@nook.test".to_string(),
            role: "buyer".to_string(),
        }
    }

    async fn seed_buyer2(pool: &SqlitePool) {
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('00000000-0000-4000-8000-000000000002', 'orders-test-buyer2@nook.test', 'x', 'Test Buyer 2', 'buyer')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, phone, address_line, city, is_default)
             VALUES ('a2', '00000000-0000-4000-8000-000000000002', 'Demo Buyer 2', '01700000000', '2 Test Road', 'Dhaka', 1)",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    /// A fresh buyer (verified, Dhaka address) with a unique id, so
    /// its process-global checkout / coupon-preview rate buckets
    /// (30/min, keyed by user id) are not shared with every other
    /// orders test using `test_user()` — in a full parallel run the
    /// shared bucket exhausts and unrelated tests 429. Returns the
    /// auth user and its address id. Call after `seed_shop`.
    async fn unique_buyer(pool: &SqlitePool) -> (AuthUser, String) {
        let id = Uuid::new_v4().to_string();
        let email = format!("orders-{id}@nook.test");
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, 'x', 'Unique Buyer', 'buyer')",
        )
        .bind(&id)
        .bind(&email)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
             VALUES (?, ?, datetime('now'), 'email_token')",
        )
        .bind(&id)
        .bind(&email)
        .execute(pool)
        .await
        .unwrap();
        let address_id = format!("a-{id}");
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, phone, address_line, city, is_default) \
             VALUES (?, ?, 'Unique Buyer', '01700000000', '1 Test Road', 'Dhaka', 1)",
        )
        .bind(&address_id)
        .bind(&id)
        .execute(pool)
        .await
        .unwrap();
        (
            AuthUser {
                user_id: id,
                email,
                role: "buyer".to_string(),
            },
            address_id,
        )
    }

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

    async fn test_pool() -> (SqlitePool, AppState, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-w4-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        // Coupon-math tests exercise redemption; production
        // default is OFF (migration 055). OFF behaviour has its
        // own test toggling this back.
        sqlx::query(
            "INSERT INTO platform_settings (key, value) VALUES ('coupons_enabled', '1') \
             ON CONFLICT(key) DO UPDATE SET value = '1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".to_string(),
        };
        (pool, state, TestDir(dir))
    }

    async fn seed_shop(pool: &SqlitePool) {
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role)
             VALUES ('00000000-0000-4000-8000-000000000001', 'orders-test-buyer@nook.test', 'x', 'Test Buyer', 'buyer')",
        )
        .execute(pool)
        .await
        .unwrap();
        // Coin earn/claim gates require a proven inbox for
        // post-cutoff accounts (P1-15); the fixture buyer is
        // verified so delivery/review grants land.
        sqlx::query(
            "INSERT INTO user_email_verification (user_id, email, verified_at, method)
             VALUES ('00000000-0000-4000-8000-000000000001', 'orders-test-buyer@nook.test', datetime('now'), 'email_token')",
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
        add_cart_as(
            pool,
            "00000000-0000-4000-8000-000000000001",
            product_id,
            qty,
        )
        .await;
    }

    async fn add_cart_as(pool: &SqlitePool, user_id: &str, product_id: &str, qty: i64) {
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty) VALUES (?, ?, NULL, ?)",
        )
        .bind(user_id)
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

    fn product_sold<'a>(
        pool: &'a SqlitePool,
        id: &'a str,
    ) -> impl std::future::Future<Output = i64> + 'a {
        let pool = pool.clone();
        let id = id.to_string();
        async move {
            sqlx::query_scalar::<_, i64>("SELECT sold FROM products WHERE id = ?")
                .bind(id)
                .fetch_one(&pool)
                .await
                .unwrap()
        }
    }

    /// Place a real COD order for `qty` × `product_id` via checkout and
    /// return its id. Stock/sold move exactly as a live checkout moves
    /// them, so delete/cancel tests assert on real decrements.
    async fn place_order(
        pool: &SqlitePool,
        state: &AppState,
        product_id: &str,
        qty: i64,
    ) -> String {
        add_cart(pool, product_id, qty).await;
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
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        placed.data.orders[0].order.id.clone()
    }

    /// Seed two approved, KYC-approved, email-verified affiliates
    /// at 10% for the FIX-WAVE-2 attribution tests.
    async fn seed_affiliates(pool: &SqlitePool) {
        for (user, aff, code, nid) in [
            ("aff-u1", "aff1", "NK-AF-ONE", "1111111111"),
            ("aff-u2", "aff2", "NK-AF-TWO", "2222222222"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'Aff', 'buyer')",
            )
            .bind(user)
            .bind(format!("{user}@t.test"))
            .execute(pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
                 VALUES (?, ?, datetime('now'), 'password')",
            )
            .bind(user)
            .bind(format!("{user}@t.test"))
            .execute(pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO affiliates (id, user_id, name, email, channel, code, status, commission_rate) \
                 VALUES (?, ?, 'Aff', ?, 'Influencer', ?, 'approved', 10)",
            )
            .bind(aff)
            .bind(user)
            .bind(format!("{user}@t.test"))
            .bind(code)
            .execute(pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO affiliate_kyc (affiliate_id, full_name, nid_number, phone, \
                    payment_kind, payment_account, status) \
                 VALUES (?, 'Aff Test', ?, '01700000000', 'bkash', '01700000000', 'approved')",
            )
            .bind(aff)
            .bind(nid)
            .execute(pool)
            .await
            .unwrap();
        }
    }

    /// Dedicated buyer per FIX-WAVE-2 checkout test: the
    /// checkout rate limiter is process-global keyed by user
    /// id, and the shared test_user bucket 429s in parallel
    /// full-suite runs.
    async fn seed_checkout_buyer(pool: &SqlitePool, tag: &str) -> (AuthUser, String) {
        let user_id = format!("fw2-buyer-{tag}");
        let address_id = format!("fw2-addr-{tag}");
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES (?, ?, 'x', 'FW2 Buyer', 'buyer')",
        )
        .bind(&user_id)
        .bind(format!("{user_id}@t.test"))
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, phone, address_line, city, is_default) \
             VALUES (?, ?, 'FW2 Buyer', '01700000000', '1 Test Road', 'Dhaka', 1)",
        )
        .bind(&address_id)
        .bind(&user_id)
        .execute(pool)
        .await
        .unwrap();
        (
            AuthUser {
                user_id: user_id.clone(),
                email: format!("{user_id}@t.test"),
                role: "buyer".to_string(),
            },
            address_id,
        )
    }

    fn checkout_body(address_id: &str) -> CheckoutBody {
        CheckoutBody {
            address_id: Some(address_id.into()),
            city: None,
            phone: Some("01700000000".into()),
            shipping_method: Some("standard".into()),
            coupon_codes: None,
            coupon_code: None,
            use_coins: None,
            payment_method: Some("cod".into()),
            buyer_note: None,
            expected_total: None,
        }
    }

    #[tokio::test]
    async fn general_affiliate_link_earns_across_stores_fix_wave_2() {
        // FIX-WAVE-2 P1 (1): the promoted_order_ids pre-filter
        // scoped a GENERAL link (no store/product/category) to
        // zero orders, so it earned nothing. All orders now go
        // to attribute_checkout and the attribute_order gate
        // (general = sitewide) decides: both stores earn.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_affiliates(&pool).await;
        sqlx::query(
            "INSERT INTO affiliate_links (id, affiliate_id, product_id, code, status) \
             VALUES ('link-gen', 'aff1', NULL, 'GENLINK1', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let vh = crate::routes::affiliate::visitor_hash("visitor-gen");
        sqlx::query(
            "INSERT INTO affiliate_clicks (id, link_id, affiliate_id, visitor_hash, is_valid) \
             VALUES ('click-gen', 'link-gen', 'aff1', ?, 1)",
        )
        .bind(&vh)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_attributions \
                (id, visitor_hash, affiliate_id, link_id, click_id, expires_at) \
             VALUES ('attr-gen', ?, 'aff1', 'link-gen', 'click-gen', datetime('now', '+30 days'))",
        )
        .bind(&vh)
        .execute(&pool)
        .await
        .unwrap();
        let (buyer, address_id) = seed_checkout_buyer(&pool, "gen").await;
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        add_cart_as(&pool, &buyer.user_id, "p2", 1).await;
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            "nook_aff_visitor=visitor-gen; nook_aff_ref=click-gen"
                .parse()
                .unwrap(),
        );
        let placed = checkout(
            State(state.clone()),
            buyer,
            headers,
            Json(checkout_body(&address_id)),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2);
        let commissions: Vec<(String, i64)> = sqlx::query_as(
            "SELECT affiliate_id, amount_taka FROM affiliate_commissions ORDER BY amount_taka DESC",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        // 10% of 1000 (urban) + 10% of 500 (forma).
        assert_eq!(
            commissions,
            vec![("aff1".to_string(), 100), ("aff1".to_string(), 50)],
            "general link must earn on every store in the checkout"
        );
    }

    #[tokio::test]
    async fn last_click_steal_scopes_by_newer_click_fix_wave_2() {
        // FIX-WAVE-2 P1 (1): visitor row = aff1's product link
        // (urban only); REF cookie carries aff2's NEWER general
        // click. Last-click wins in resolve_attribution, and
        // scope must follow the NEWER click (general = both
        // stores for aff2), not the stale visitor row (which
        // scoped to urban and paid aff2 nothing / aff1's scope).
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_affiliates(&pool).await;
        sqlx::query(
            "INSERT INTO affiliate_links (id, affiliate_id, product_id, code, status) \
             VALUES ('link-prod', 'aff1', 'p1', 'PRODLINK1', 'active'), \
                    ('link-gen2', 'aff2', NULL, 'GENLINK2', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let vh = crate::routes::affiliate::visitor_hash("visitor-steal");
        sqlx::query(
            "INSERT INTO affiliate_clicks (id, link_id, affiliate_id, product_id, visitor_hash, is_valid, created_at) \
             VALUES ('click-old', 'link-prod', 'aff1', 'p1', ?, 1, datetime('now', '-1 hour')), \
                    ('click-new', 'link-gen2', 'aff2', NULL, ?, 1, datetime('now'))",
        )
        .bind(&vh)
        .bind(&vh)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_attributions \
                (id, visitor_hash, affiliate_id, link_id, click_id, expires_at, updated_at) \
             VALUES ('attr-steal', ?, 'aff1', 'link-prod', 'click-old', \
                     datetime('now', '+30 days'), datetime('now', '-1 hour'))",
        )
        .bind(&vh)
        .execute(&pool)
        .await
        .unwrap();
        let (buyer, address_id) = seed_checkout_buyer(&pool, "steal").await;
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        add_cart_as(&pool, &buyer.user_id, "p2", 1).await;
        let mut headers = HeaderMap::new();
        headers.insert(
            axum::http::header::COOKIE,
            "nook_aff_visitor=visitor-steal; nook_aff_ref=click-new"
                .parse()
                .unwrap(),
        );
        let placed = checkout(
            State(state.clone()),
            buyer,
            headers,
            Json(checkout_body(&address_id)),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2);
        let commissions: Vec<(String, i64)> = sqlx::query_as(
            "SELECT affiliate_id, amount_taka FROM affiliate_commissions ORDER BY amount_taka DESC",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            commissions,
            vec![("aff2".to_string(), 100), ("aff2".to_string(), 50)],
            "newer general click steals both stores; stale product-link affiliate earns nothing"
        );
    }

    #[tokio::test]
    async fn multi_store_coin_redeem_recorded_per_order_fix_wave_2() {
        // FIX-WAVE-2 P1 (4): redeem lot per order. Cancelling
        // the 2nd store's order must refund coins inheriting
        // the funding lot's expiry, not a fresh non-expiring lot.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let (buyer, address_id) = seed_checkout_buyer(&pool, "coins").await;
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, balance_after, expires_at) \
             VALUES ('fw2-lot', ?, 1000, 'checkin', 1000, datetime('now', '+10 days'))",
        )
        .bind(&buyer.user_id)
        .execute(&pool)
        .await
        .unwrap();
        let lot_expiry: String =
            sqlx::query_scalar("SELECT expires_at FROM coins_ledger WHERE id = 'fw2-lot'")
                .fetch_one(&pool)
                .await
                .unwrap();
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        add_cart_as(&pool, &buyer.user_id, "p2", 1).await;
        let mut body = checkout_body(&address_id);
        body.use_coins = Some(true);
        let placed = checkout(
            State(state.clone()),
            buyer.clone(),
            HeaderMap::new(),
            Json(body),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2);
        // One redeem row per order, summing to the spend.
        let redeems: Vec<(String, i64)> = sqlx::query_as(
            "SELECT order_id, -delta FROM coins_ledger WHERE reason = 'redeem' ORDER BY delta",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            redeems.len(),
            2,
            "one redeem row per store order: {redeems:?}"
        );
        let order_ids: Vec<&str> = placed
            .data
            .orders
            .iter()
            .map(|o| o.order.id.as_str())
            .collect();
        for (oid, _) in &redeems {
            assert!(order_ids.contains(&oid.as_str()), "redeem row for {oid}");
        }
        assert_eq!(redeems.iter().map(|r| r.1).sum::<i64>(), 1000);
        // Cancel the forma (2nd store) order: refunded coins
        // inherit the lot expiry.
        let forma = placed
            .data
            .orders
            .iter()
            .find(|o| o.order.store_id.as_deref() == Some("forma"))
            .unwrap();
        let forma_coins = forma.order.coins_used;
        assert!(forma_coins > 0);
        cancel_order(State(state.clone()), buyer, Path(forma.order.id.clone()))
            .await
            .unwrap();
        let refund: (i64, Option<String>) = sqlx::query_as(
            "SELECT delta, expires_at FROM coins_ledger \
             WHERE order_id = ? AND reason = 'refund'",
        )
        .bind(&forma.order.id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(refund.0, forma_coins);
        assert_eq!(
            refund.1.as_deref(),
            Some(lot_expiry.as_str()),
            "2nd-store coin refund must inherit lot expiry (no laundering)"
        );
    }

    #[tokio::test]
    async fn full_checkout_flow_single_store() {
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        // 2 × p1 at the bundle price 900 → subtotal 1800.
        add_cart(&pool, "p1", 2).await;

        // Preview: NOOK10 = 10% of 1800 = 180; coins 1000 → ৳100 off;
        // Free shipping OFF: Standard 60. Total 1800−180−100+60 = 1580.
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
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.subtotal, 1800);
        assert_eq!(preview.data.discount_total, 180);
        assert_eq!(preview.data.coins_discount, 100);
        assert_eq!(preview.data.coins_spent, 1000);
        assert_eq!(preview.data.shipping_fee, 60);
        assert_eq!(preview.data.total, 1580);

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
                buyer_note: None,
                expected_total: None,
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
        assert_eq!(order.shipping_fee, 60);
        assert_eq!(order.total, 1580);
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
    async fn checkout_buyer_note_round_trip_l44() {
        // Loop 44 (E7 P3): gift/order note was device-only and
        // silently dropped by the API. Now: checkout persists it
        // (trimmed) on every per-store order, buyer detail/list
        // serve it, aliases parse, over-long is a 400 at preview
        // and checkout, blank = no note.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        add_cart(&pool, "p2", 1).await;
        // Over-long note fails at preview before any pricing.
        let err = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                buyer_note: Some("x".repeat(301)),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err}");
        // Alias spelling parses into the same field.
        let parsed: CheckoutBody =
            serde_json::from_str(r#"{"address_id":"a1","gift_note":"hi"}"#).unwrap();
        assert_eq!(parsed.buyer_note.as_deref(), Some("hi"));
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
                buyer_note: Some("  Please call before delivery  ".into()),
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2, "per-store split");
        for o in &placed.data.orders {
            assert_eq!(
                o.order.buyer_note.as_deref(),
                Some("Please call before delivery")
            );
            // Persisted + served on buyer detail (not just echoed).
            let detail = get_order(State(state.clone()), test_user(), Path(o.order.id.clone()))
                .await
                .unwrap();
            assert_eq!(
                detail.data.order.buyer_note.as_deref(),
                Some("Please call before delivery")
            );
        }
        let stored: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM orders WHERE buyer_note = 'Please call before delivery'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(stored, 2);
        // Blank note = no note, never an empty string row.
        assert_eq!(clean_buyer_note(Some("   ".into())).unwrap(), None);
        assert_eq!(clean_buyer_note(None).unwrap(), None);
    }

    #[tokio::test]
    async fn order_detail_and_invoice_expose_refund_total_l15() {
        // Loop 15 P2: the audit case — order NK-20261130-0065 was
        // resolved with a ৳780 dispute refund, but the buyer order
        // page and invoice showed no refund (the serializers never
        // exposed orders.refund_total; only the seller view mapped
        // it). Seed the same shape directly and assert both buyer
        // surfaces carry it.
        let (pool, state, _dir) = test_pool().await;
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
    async fn checkout_splits_per_store_and_charges_shipping_per_store() {
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        // p1 ×1 (urban, 1000) + p2 ×1 (forma, 500) → subtotal 1500.
        add_cart(&pool, "p1", 1).await;
        add_cart(&pool, "p2", 1).await;
        // Preview in Chattogram: per-store shipping — urban 1000
        // and forma 500 are each below the 1500 free threshold,
        // so each parcel pays 120 (total 240), not free.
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
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.subtotal, 1500);
        assert_eq!(preview.data.shipping_fee, 240);
        assert_eq!(preview.data.shipping_by_store.len(), 2);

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
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders.len(), 2);
        // Express per store (Dhaka address): (60 + 90) x 2 stores.
        let total_shipping: i64 = placed
            .data
            .orders
            .iter()
            .map(|o| o.order.shipping_fee)
            .sum();
        assert_eq!(total_shipping, 300);
        let grand: i64 = placed.data.orders.iter().map(|o| o.order.total).sum();
        assert_eq!(grand, 1500 + 300);
        assert_eq!(product_stock(&pool, "p2").await, 4);
    }

    #[tokio::test]
    async fn checkout_fails_409_when_stock_changed() {
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let (buyer, address_id) = unique_buyer(&pool).await;
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        let preview = checkout_preview(
            State(state.clone()),
            buyer.clone(),
            Json(CheckoutPreviewBody {
                address_id: None,
                city: None,
                shipping_method: None,
                coupon_codes: Some(vec!["NOPE123".into()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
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
            buyer.clone(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some(address_id.clone()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: Some(vec!["NOPE123".into()]),
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
            buyer_note: None,
            expected_total: None,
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
                buyer_note: None,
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
        // Council Loop 1 (S-BE-3): preview carries the stable code
        // alongside the unchanged English reason.
        assert_eq!(
            preview.data.discounts[0].reason.as_deref(),
            Some("coupon already redeemed")
        );
        assert_eq!(
            preview.data.discounts[0].reason_code,
            Some(crate::pricing::CouponRejectReason::AlreadyRedeemed)
        );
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
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let (buyer, address_id) = unique_buyer(&pool).await;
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
        add_cart_as(&pool, &buyer.user_id, "p1", 4).await;
        add_cart_as(&pool, &buyer.user_id, "p2", 1).await;
        // Expired NOOKBF500 must not place: preview marks the order
        // unplaceable with a 0 discount for the code.
        let expired = checkout_preview(
            State(state.clone()),
            buyer.clone(),
            Json(CheckoutPreviewBody {
                address_id: Some(address_id.clone()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["NOOKBF500".into()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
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
        // Council Loop 1 (S-BE-3): an unknown/inactive/expired code
        // previews as `not_found` with the unchanged English reason.
        assert_eq!(
            expired.data.discounts[0].reason.as_deref(),
            Some("unknown, inactive or expired code")
        );
        assert_eq!(
            expired.data.discounts[0].reason_code,
            Some(crate::pricing::CouponRejectReason::NotFound)
        );
        let body = || CheckoutBody {
            address_id: Some(address_id.clone()),
            city: None,
            phone: Some("01700000000".into()),
            shipping_method: Some("standard".into()),
            coupon_codes: Some(vec!["TESTFLAT500".into()]),
            coupon_code: None,
            use_coins: None,
            payment_method: Some("cod".into()),
            buyer_note: None,
            expected_total: None,
        };
        // Preview promises the discount and placeable:true.
        let preview = checkout_preview(
            State(state.clone()),
            buyer.clone(),
            Json(CheckoutPreviewBody {
                address_id: Some(address_id.clone()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["TESTFLAT500".into()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert!(preview.data.placeable);
        assert_eq!(preview.data.discount_total, 500);
        // Per-store shipping, free shipping OFF: urban 3600 and forma
        // 500 each pay the ৳60 Dhaka standard fee. 4100 − 500 + 120.
        assert_eq!(preview.data.shipping_fee, 120);
        assert_eq!(preview.data.total, 3720);

        let placed = checkout(
            State(state.clone()),
            buyer.clone(),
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
        assert_eq!(grand, 3720);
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
            let inv = invoice(
                State(state.clone()),
                buyer.clone(),
                Path(o.order.id.clone()),
            )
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
        add_cart_as(&pool, &buyer.user_id, "p1", 4).await;
        add_cart_as(&pool, &buyer.user_id, "p2", 1).await;
        let err = checkout(
            State(state.clone()),
            buyer.clone(),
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
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 1).await;
        let preview_body = |codes: Option<Vec<String>>, code: Option<String>| CheckoutPreviewBody {
            address_id: Some("a1".into()),
            city: None,
            shipping_method: Some("standard".into()),
            coupon_codes: codes,
            coupon_code: code,
            use_coins: None,
            buyer_note: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
            buyer_note: None,
            expected_total: None,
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
                buyer_note: None,
                expected_total: None,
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
            buyer_note: None,
            expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, coins_used, ship_by, sold_counted)
             VALUES (?, '00000000-0000-4000-8000-000000000001', ?, ?, ?, 1000, 1000, ?, ?, 1)",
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
        let (pool, state, _dir) = test_pool().await;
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
        let page = list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-s1");
        // Search by store name.
        let mut q = list_query();
        q.search = Some("Forma".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-s2");
        // Search by order-number fragment.
        let mut q = list_query();
        q.search = Some("SEARCH-2".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        // Date range: only the 28th order.
        let mut q = list_query();
        q.from = Some("2026-11-25".into());
        q.to = Some("2026-11-30".into());
        let page = list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, "o-s2");
        // Bad date and reversed range are 400s.
        let mut q = list_query();
        q.from = Some("not-a-date".into());
        assert!(matches!(
            list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut q = list_query();
        q.from = Some("2026-11-28".into());
        q.to = Some("2026-11-20".into());
        assert!(matches!(
            list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
    }

    #[tokio::test]
    async fn soft_delete_hides_order_and_deleted_filter_shows_it() {
        // Slice B2: DELETE hides the order from the buyer.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        insert_direct_order(&pool, "o-d1", "NK-DEL-1", "urban", "placed", None, 0).await;
        let deleted = delete_order(State(state.clone()), test_user(), Path("o-d1".into()))
            .await
            .unwrap();
        assert!(deleted.data["deleted"].as_bool().unwrap());
        // Hidden from detail + list.
        assert!(matches!(
            get_order(State(state.clone()), test_user(), Path("o-d1".into()))
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        let page = list_orders(
            State(state.clone()),
            test_user(),
            Query(list_query()),
            Query(vec![]),
        )
        .await
        .unwrap();
        assert_eq!(page.total, 0);
        // Visible under ?deleted=true; second delete is a 409.
        let mut q = list_query();
        q.deleted = Some(true);
        let page = list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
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
    async fn delete_placed_order_restores_stock_and_cancels() {
        // Full-scan 2026-12-06, W04-M1: deleting a placed order used to
        // leak stock (only flipped deleted=1). Now it cancels + restores
        // in the same transaction, and the status flip is the guard
        // against a second restore.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let order_id = place_order(&pool, &state, "p1", 2).await;
        assert_eq!(product_stock(&pool, "p1").await, 8);
        // Sold counts only at completion, not placement.
        assert_eq!(product_sold(&pool, "p1").await, 0);
        let deleted = delete_order(State(state.clone()), test_user(), Path(order_id.clone()))
            .await
            .unwrap();
        assert!(deleted.data["deleted"].as_bool().unwrap());
        // Stock + sold restored; the order reads as cancelled under
        // ?deleted=true, so no later cancel/sweep can restore it again.
        assert_eq!(product_stock(&pool, "p1").await, 10);
        assert_eq!(product_sold(&pool, "p1").await, 0);
        let mut q = list_query();
        q.deleted = Some(true);
        let page = list_orders(State(state.clone()), test_user(), Query(q), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].status, "cancelled");
        // Second delete is a 409 (no double restore); cancel after
        // delete is a 404 (deleted orders are out of the cancel path).
        assert!(matches!(
            delete_order(State(state.clone()), test_user(), Path(order_id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        assert_eq!(product_stock(&pool, "p1").await, 10);
        assert!(matches!(
            cancel_order(State(state.clone()), test_user(), Path(order_id))
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        assert_eq!(product_stock(&pool, "p1").await, 10);
    }

    #[tokio::test]
    async fn parallel_double_delete_single_winner_single_notify_l14_be5() {
        // Loop 14 BE-5 P3: parallel double-delete both returned 200 and
        // notified the seller twice (the deleted=1 UPDATE had no rows
        // check and the already-deleted check was pre-tx). Exactly one
        // delete may win; the loser 409s, stock restores once, and the
        // seller gets exactly one notification.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        // Give 'urban' an owner so the seller notification fires.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('owner-1', 'owner@nook.test', 'x', 'Owner', 'seller')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE stores SET owner_user_id = 'owner-1' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        insert_direct_order(&pool, "o-dd", "NK-DD-1", "urban", "placed", None, 0).await;
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('i-dd', 'o-dd', 'p1', 'Widget', 1000, 2, 2000)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE products SET stock = stock - 2, sold = sold + 2 WHERE id = 'p1'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(product_stock(&pool, "p1").await, 8);
        let (a, b) = tokio::join!(
            delete_order(State(state.clone()), test_user(), Path("o-dd".to_string())),
            delete_order(State(state.clone()), test_user(), Path("o-dd".to_string()))
        );
        let wins = [&a, &b].iter().filter(|r| r.is_ok()).count();
        assert_eq!(wins, 1, "exactly one parallel delete may succeed");
        for r in [&a, &b] {
            if let Err(e) = r {
                assert!(matches!(e, ApiError::Conflict(_)));
            }
        }
        assert_eq!(product_stock(&pool, "p1").await, 10);
        assert_eq!(product_sold(&pool, "p1").await, 0);
        let notes: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications \
             WHERE user_id = 'owner-1' AND template_key = 'order_deleted_by_buyer'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(notes, 1, "seller notified exactly once");
    }

    #[tokio::test]
    async fn delete_shipped_order_keeps_stock() {
        // Only still-open orders restore: a shipped order's stock was
        // legitimately consumed, so deleting it only hides it.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let order_id = place_order(&pool, &state, "p1", 2).await;
        assert_eq!(product_stock(&pool, "p1").await, 8);
        sqlx::query("UPDATE orders SET status = 'shipped' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let deleted = delete_order(State(state.clone()), test_user(), Path(order_id))
            .await
            .unwrap();
        assert!(deleted.data["deleted"].as_bool().unwrap());
        assert_eq!(product_stock(&pool, "p1").await, 8);
        assert_eq!(product_sold(&pool, "p1").await, 0);
    }

    #[tokio::test]
    async fn restore_orders_for_deleted_user_restores_open_orders_only() {
        // Full-scan 2026-12-06, W20-F1: account deletion hard-deletes
        // the buyer's orders without restoring stock. The helper
        // restores each still-open order exactly once; an already
        // cancelled order is not restored a second time.
        // NOTE: direct inserts (not checkout) on purpose — the suite's
        // checkout rate limit is a process-global 30/min bucket shared
        // by every test using the seed buyer, so a second real checkout
        // here trips it under parallel runs. The stock decrement a
        // checkout performs is applied by hand instead.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        insert_direct_order(&pool, "o-h1", "NK-H-1", "urban", "placed", None, 0).await;
        insert_direct_order(&pool, "o-h2", "NK-H-2", "forma", "placed", None, 0).await;
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('i-h1', 'o-h1', 'p1', 'Widget', 1000, 2, 2000), \
                    ('i-h2', 'o-h2', 'p2', 'Gadget', 500, 1, 500)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE products SET stock = stock - 2, sold = sold + 2 WHERE id = 'p1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE products SET stock = stock - 1, sold = sold + 1 WHERE id = 'p2'")
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(product_stock(&pool, "p1").await, 8);
        assert_eq!(product_stock(&pool, "p2").await, 4);
        // Cancel the p2 order the normal way (restores p2 stock 4 -> 5).
        let cancelled = cancel_order(State(state.clone()), test_user(), Path("o-h2".into()))
            .await
            .unwrap();
        assert_eq!(cancelled.data.order.status, "cancelled");
        assert_eq!(product_stock(&pool, "p2").await, 5);
        // Simulate what delete_account must do: restore, then drop the
        // order_items rows (the helper reads them, so it runs first).
        let mut tx = pool.begin().await.unwrap();
        restore_orders_for_deleted_user(&mut tx, "00000000-0000-4000-8000-000000000001")
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(product_stock(&pool, "p1").await, 10);
        assert_eq!(product_sold(&pool, "p1").await, 0);
        // The cancelled order was NOT double-restored.
        assert_eq!(product_stock(&pool, "p2").await, 5);
        // NOTE: the helper is deliberately NOT idempotent on its own —
        // it restores every open order it finds. The caller
        // (`delete_account`) must call it exactly once, before deleting
        // the order_items rows, which is what makes the restore
        // exactly-once in practice.
    }

    #[tokio::test]
    async fn confirm_receipt_flow() {
        // Slice B2 + P1-2: delivered → completed + one +5 coins grant.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let (buyer, address_id) = unique_buyer(&pool).await;
        // Seeded 1000 coins for this buyer (delivery grant: +5).
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, balance_after) \
             VALUES ('l-confirm', ?, 1000, 'checkin', 1000)",
        )
        .bind(&buyer.user_id)
        .execute(&pool)
        .await
        .unwrap();
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            buyer.clone(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some(address_id.clone()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        // Placed → 409.
        assert!(matches!(
            confirm_receipt(State(state.clone()), buyer.clone(), Path(order_id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Shipped → 409 (P1-2 wash trade: no completion, hence no
        // seller credit/coins, before delivery + COD collection).
        sqlx::query("UPDATE orders SET status = 'shipped' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        assert!(matches!(
            confirm_receipt(State(state.clone()), buyer.clone(), Path(order_id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Delivered → completed, +5 coins (seeded 1000 → 1005).
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let done = confirm_receipt(State(state.clone()), buyer.clone(), Path(order_id.clone()))
            .await
            .unwrap();
        assert_eq!(done.data.order.status, "completed");
        let balance = coins_balance(&pool, &buyer.user_id).await.unwrap();
        assert_eq!(balance, 1005);
        // Second confirm → 409, no second grant.
        assert!(matches!(
            confirm_receipt(State(state.clone()), buyer.clone(), Path(order_id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        let balance = coins_balance(&pool, &buyer.user_id).await.unwrap();
        assert_eq!(balance, 1005);
    }

    #[tokio::test]
    async fn confirm_receipt_stamps_commission_snapshot_once() {
        // Final-gap P1 #4 (migration 051): buyer confirm-receipt
        // freezes bp/fee in the completion tx (seller rule 2% on
        // goods 1000 -> bp 200, fee 20); a later rule edit plus a
        // re-stamp attempt must not overwrite it.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO seller_commission_rules (id, scope, scope_id, rate_bp, status) \
             VALUES ('ord-rule', 'seller', 'urban', 200, 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('ord-snap', '00000000-0000-4000-8000-000000000001', 'urban', \
                     'NK-SNAP', 'delivered', 1000, 1000)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let done = confirm_receipt(State(state.clone()), test_user(), Path("ord-snap".into()))
            .await
            .unwrap();
        assert_eq!(done.data.order.status, "completed");
        let snap: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT seller_commission_bp, seller_commission_fee_taka \
             FROM orders WHERE id = 'ord-snap'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(snap, (Some(200), Some(20)));
        sqlx::query("UPDATE seller_commission_rules SET rate_bp = 2000 WHERE id = 'ord-rule'")
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin().await.unwrap();
        super::super::seller::stamp_commission_snapshot(&mut tx, "ord-snap")
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let snap: (Option<i64>, Option<i64>) = sqlx::query_as(
            "SELECT seller_commission_bp, seller_commission_fee_taka \
             FROM orders WHERE id = 'ord-snap'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(snap, (Some(200), Some(20)), "snapshot never overwritten");
    }

    #[tokio::test]
    async fn unshipped_refund_partial_refused_full_cancels() {
        // P1-8: partial refund on a placed order is refused (order
        // stays shippable only if no refund+restock happened); a
        // full refund cancels the shipment atomically.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let (buyer, address_id) = unique_buyer(&pool).await;
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            buyer.clone(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some(address_id.clone()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        let goods = placed.data.orders[0].order.subtotal
            - placed.data.orders[0].order.discount_total
            - placed.data.orders[0].order.coins_discount;
        assert!(goods > 1);
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        let err = apply_order_refund_in_tx(&mut tx, &order_id, goods - 1)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err}");
        drop(tx);
        // Shipped: any refund refused while in transit.
        sqlx::query("UPDATE orders SET status = 'shipped' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        assert!(matches!(
            apply_order_refund_in_tx(&mut tx, &order_id, goods)
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        drop(tx);
        // Back to placed: full refund lands and cancels the order.
        sqlx::query("UPDATE orders SET status = 'placed' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        apply_order_refund_in_tx(&mut tx, &order_id, goods)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        let status: String = sqlx::query_scalar("SELECT status FROM orders WHERE id = ?")
            .bind(&order_id)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(
            status, "cancelled",
            "refunded unshipped order must not ship"
        );
    }

    #[tokio::test]
    async fn overdue_unshipped_order_auto_cancels_on_read() {
        // Slice B2 (PK-E C-27): past ship-by + unshipped → auto-cancel
        // with stock restore; a shipped order past ship-by is untouched.
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let page = list_orders(
            State(state.clone()),
            test_user(),
            Query(list_query()),
            Query(vec![]),
        )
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
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_buyer2(&pool).await;
        add_cart_as(&pool, "00000000-0000-4000-8000-000000000002", "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a2".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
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
        let p = protection(State(state.clone()), test_user2(), Path(order_id.clone()))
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
        let p = protection(State(state.clone()), test_user2(), Path(order_id.clone()))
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
        let p = protection(State(state.clone()), test_user2(), Path(order_id.clone()))
            .await
            .unwrap();
        assert!(!p.data.covered);
        assert!(p.data.note.contains("non-receipt window ended"));
    }

    #[tokio::test]
    async fn protection_window_rule() {
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_buyer2(&pool).await;
        add_cart_as(&pool, "00000000-0000-4000-8000-000000000002", "p1", 1).await;
        let placed = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a2".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        // Not delivered yet: not covered, only dispute.
        let p = protection(State(state.clone()), test_user2(), Path(order_id.clone()))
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
        let p = protection(State(state.clone()), test_user2(), Path(order_id.clone()))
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
        let (_pool, state, _dir) = test_pool().await;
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
                buyer_note: None,
                expected_total: None,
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
                buyer_note: None,
                expected_total: None,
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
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

    // --- Loop 4 (S4-BE-2): preview shipping options, bulk details,
    // list indexes, preview time bound ---

    fn preview_body(method: &str) -> Json<CheckoutPreviewBody> {
        Json(CheckoutPreviewBody {
            address_id: Some("a1".into()),
            city: None,
            shipping_method: Some(method.into()),
            coupon_codes: None,
            coupon_code: None,
            use_coins: None,
            buyer_note: None,
        })
    }

    #[tokio::test]
    async fn preview_shipping_options_cover_all_methods() {
        // Loop 4: ONE preview call carries every method's fee, so the
        // frontend no longer needs three parallel previews. Fees are
        // the same pure math as `shipping_fee` — no totals change.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        // 2 × p1 at bundle 900 → 1800. Free shipping OFF (2026-12-24):
        // Standard fee charged at any subtotal.
        add_cart(&pool, "p1", 2).await;
        let preview = checkout_preview(State(state.clone()), test_user(), preview_body("standard"))
            .await
            .unwrap();
        assert_eq!(preview.data.shipping_fee, 60);
        assert_eq!(preview.data.shipping_options.standard, 60);
        assert_eq!(preview.data.shipping_options.express, 150);
        assert_eq!(preview.data.shipping_options.economy, 60);
        assert_eq!(preview.data.total, 1860);
        // Small cart (1 × p2 = 500, Dhaka): 60 / 150 / 60.
        sqlx::query("DELETE FROM carts WHERE user_id = '00000000-0000-4000-8000-000000000001'")
            .execute(&pool)
            .await
            .unwrap();
        add_cart(&pool, "p2", 1).await;
        for (method, fee) in [("standard", 60), ("express", 150), ("economy", 60)] {
            let preview = checkout_preview(State(state.clone()), test_user(), preview_body(method))
                .await
                .unwrap();
            assert_eq!(preview.data.shipping_fee, fee, "{method} fee");
            assert_eq!(preview.data.shipping_options.standard, 60);
            assert_eq!(preview.data.shipping_options.express, 150);
            assert_eq!(preview.data.shipping_options.economy, 60);
            assert_eq!(preview.data.total, 500 + fee, "{method} total");
        }
    }

    #[tokio::test]
    async fn preview_returns_under_time_bound() {
        // Loop 4: the preview must answer in ONE call well under the
        // seconds the checkout page used to wait for its totals. The
        // bound is deliberately generous (5 s) so this trips only on
        // a real regression, not on a loaded CI box.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        add_cart(&pool, "p1", 2).await;
        add_cart(&pool, "p2", 1).await;
        let start = std::time::Instant::now();
        let preview = checkout_preview(State(state.clone()), test_user(), preview_body("standard"))
            .await
            .unwrap();
        assert!(
            start.elapsed() < std::time::Duration::from_secs(5),
            "preview took {:?}",
            start.elapsed()
        );
        assert_eq!(preview.data.subtotal, 2300);
        assert!(preview.data.shipping_options.standard >= 0);
    }

    #[tokio::test]
    async fn list_order_details_returns_requested_in_order() {
        // Loop 4: one bulk call hydrates several orders (items +
        // history + store name) in request order; foreign/unknown ids
        // are skipped, not fatal.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let first = place_order(&pool, &state, "p1", 1).await;
        // Second order inserted directly (not via checkout): the suite
        // shares one process-global checkout rate limiter (30/min for
        // the shared test user), so tests avoid spending checkout calls
        // they do not need.
        let second = "o-second".to_string();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-second', '00000000-0000-4000-8000-000000000001', 'forma', 'NK-TEST-2', 'placed', 500, 560)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi-second', 'o-second', 'p2', 'Gadget', 500, 1, 500)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, note) \
             VALUES ('h-second', 'o-second', 'placed', 'Order placed')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let details = list_order_details(
            State(state.clone()),
            test_user(),
            Query(OrderDetailsQuery {
                ids: format!("{second},missing-id,{first}"),
            }),
        )
        .await
        .unwrap();
        assert_eq!(details.data.len(), 2, "unknown id skipped");
        assert_eq!(details.data[0].order.id, second, "request order kept");
        assert_eq!(details.data[1].order.id, first);
        assert_eq!(details.data[0].items.len(), 1);
        assert_eq!(details.data[0].items[0].product_id.as_deref(), Some("p2"));
        assert_eq!(details.data[0].store_name.as_deref(), Some("Forma Supply"));
        assert_eq!(details.data[0].history.len(), 1);
        assert_eq!(details.data[0].history[0].status, "placed");
        // Empty ids → 400; over the cap → 400.
        let err = list_order_details(
            State(state.clone()),
            test_user(),
            Query(OrderDetailsQuery { ids: " , ".into() }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let too_many: Vec<String> = (0..MAX_BULK_ORDER_IDS + 1)
            .map(|i| format!("o{i}"))
            .collect();
        let err = list_order_details(
            State(state),
            test_user(),
            Query(OrderDetailsQuery {
                ids: too_many.join(","),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn list_queries_use_loop4_indexes() {
        // Loop 4 (migration 029): the buyer orders list must use the
        // (user_id, deleted, placed_at, order_number) index with no
        // temp-B-tree sort, and the disputes list must use the
        // (user_id, created_at DESC) index with no full scan (the
        // rowid tiebreak sort is fine — it only orders rows sharing
        // one created_at value; `rowid` cannot be an index column).
        let (pool, _state, _dir) = test_pool().await;
        // EXPLAIN QUERY PLAN returns (id, parent, notused, detail) —
        // the plan text is column 3.
        let plan_detail = async |sql: &str| -> String {
            let rows = sqlx::query(sql)
                .bind("00000000-0000-4000-8000-000000000001")
                .bind(20i64)
                .bind(0i64)
                .fetch_all(&pool)
                .await
                .unwrap();
            rows.iter()
                .map(|r| r.try_get::<String, _>("detail").unwrap())
                .collect::<Vec<_>>()
                .join("\n")
        };
        let orders_plan = plan_detail(
            "EXPLAIN QUERY PLAN SELECT o.* FROM orders o \
             WHERE o.user_id = ? AND o.deleted = 0 \
             ORDER BY o.placed_at DESC, o.order_number DESC LIMIT ? OFFSET ?",
        )
        .await;
        assert!(
            orders_plan.contains("idx_orders_user_deleted_placed"),
            "orders list must use the Loop 4 index: {orders_plan}"
        );
        assert!(
            !orders_plan.contains("TEMP B-TREE"),
            "orders list must not sort: {orders_plan}"
        );
        let disputes_plan = plan_detail(
            "EXPLAIN QUERY PLAN SELECT * FROM disputes WHERE user_id = ? \
             ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
        )
        .await;
        assert!(
            disputes_plan.contains("idx_disputes_user_created"),
            "disputes list must use the Loop 4 index: {disputes_plan}"
        );
        assert!(
            !disputes_plan.contains("SCAN disputes"),
            "disputes list must not full-scan: {disputes_plan}"
        );
    }

    #[tokio::test]
    async fn cancel_does_not_decrement_uncounted_sold() {
        // Wash-order fix: checkout does NOT raise `sold` (unpaid
        // placed order), so cancel restores stock and leaves
        // `sold` untouched.
        let (pool, state, _dir) = test_pool().await;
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
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        let sold: i64 = sqlx::query_scalar("SELECT sold FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(sold, 0);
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

    /// Council Loop 19 (E8 P2): a preview carrying coupon codes is
    /// charged per deduped code against the coupon-validate budget
    /// (30/min/user), so 10 previews × 3 codes exhaust it and the
    /// next coded preview 429s with the standard envelope — while
    /// a no-code preview (checkout entry) stays unlimited even
    /// with the budget exhausted. Unique user ids keep this off
    /// every other test's process-global bucket.
    #[tokio::test]
    async fn preview_coupon_codes_consume_validate_budget() {
        use axum::response::IntoResponse;

        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;

        async fn seed_preview_buyer(pool: &SqlitePool) -> AuthUser {
            let user_id = format!("u-preview-rl-{}", Uuid::new_v4());
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role)
                 VALUES (?, ?, 'x', 'Preview RL', 'buyer')",
            )
            .bind(&user_id)
            .bind(format!("{user_id}@nook.test"))
            .execute(pool)
            .await
            .unwrap();
            add_cart_as(pool, &user_id, "p1", 1).await;
            AuthUser {
                user_id,
                email: "preview-rl@nook.test".into(),
                role: "buyer".into(),
            }
        }

        fn preview_body(codes: Option<Vec<String>>) -> Json<CheckoutPreviewBody> {
            Json(CheckoutPreviewBody {
                address_id: None,
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: codes,
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            })
        }

        let guesser = seed_preview_buyer(&pool).await;
        // 10 × 3 codes = the full 30/min budget. Charged per code,
        // not per request: if it were per request, 20 more coded
        // previews would still fit below.
        for i in 0..10 {
            let preview = checkout_preview(
                State(state.clone()),
                guesser.clone(),
                preview_body(Some(vec![
                    format!("GUESS{i}A"),
                    format!("GUESS{i}B"),
                    format!("GUESS{i}C"),
                ])),
            )
            .await
            .unwrap();
            // The oracle verdicts are still served within budget.
            assert_eq!(preview.data.discounts.len(), 3);
            assert!(!preview.data.placeable);
        }
        // Budget exhausted: one more code 429s, standard envelope.
        let err = checkout_preview(
            State(state.clone()),
            guesser.clone(),
            preview_body(Some(vec!["GUESSX".into()])),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        assert_eq!(err.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(err.code(), "too_many_requests");
        let resp = err.into_response();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        // Loop 28 (E7 P2-1): Retry-After is the window's real
        // remaining seconds — fresh window, so 1..=60, never a
        // pinned 60 that outlives the window it describes.
        let retry_after: u64 = resp
            .headers()
            .get(header::RETRY_AFTER)
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!(
            (1..=60).contains(&retry_after),
            "write-window 429 Retry-After must be real remaining, got {retry_after}"
        );
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(body["error"]["code"], "too_many_requests");
        assert_eq!(
            body["error"]["message"],
            "too many requests; try again later"
        );

        // No-code preview is unaffected by the exhausted budget.
        for _ in 0..5 {
            let preview =
                checkout_preview(State(state.clone()), guesser.clone(), preview_body(None))
                    .await
                    .unwrap();
            assert!(preview.data.discounts.is_empty());
        }
        // An empty/blank-only code list cleans to no codes: also
        // unlimited, never charged.
        let preview = checkout_preview(
            State(state.clone()),
            guesser.clone(),
            preview_body(Some(vec!["  ".into()])),
        )
        .await
        .unwrap();
        assert!(preview.data.discounts.is_empty());

        // A multi-code request that would overrun the remaining
        // budget is rejected whole and consumes nothing: at 28/30
        // a 3-code preview 429s, then a 2-code preview still fits
        // exactly, and only then is the budget gone.
        let partial = seed_preview_buyer(&pool).await;
        for i in 0..9 {
            let _ = checkout_preview(
                State(state.clone()),
                partial.clone(),
                preview_body(Some(vec![
                    format!("PART{i}A"),
                    format!("PART{i}B"),
                    format!("PART{i}C"),
                ])),
            )
            .await
            .unwrap();
        }
        let _ = checkout_preview(
            State(state.clone()),
            partial.clone(),
            preview_body(Some(vec!["PARTX".into()])),
        )
        .await
        .unwrap(); // 28/30
        let err = checkout_preview(
            State(state.clone()),
            partial.clone(),
            preview_body(Some(vec!["P1".into(), "P2".into(), "P3".into()])),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let _ = checkout_preview(
            State(state.clone()),
            partial.clone(),
            preview_body(Some(vec!["P1".into(), "P2".into()])),
        )
        .await
        .unwrap(); // exactly 30/30 — the 429 above consumed nothing
        let err = checkout_preview(
            State(state.clone()),
            partial.clone(),
            preview_body(Some(vec!["P4".into()])),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));

        // Loop 45 (E7 P3): a charged preview carries
        // RateLimit-* headers on the HTTP response — success,
        // the 429 itself — while a no-code preview (unlimited)
        // honestly carries none.
        let fresh = seed_preview_buyer(&pool).await;
        let res = checkout_preview_http(
            State(state.clone()),
            fresh.clone(),
            preview_body(Some(vec!["BOGUS1".into()])),
        )
        .await;
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(res.headers().get("ratelimit-limit").unwrap(), "30");
        assert_eq!(res.headers().get("ratelimit-remaining").unwrap(), "29");
        let reset: u64 = res
            .headers()
            .get("ratelimit-reset")
            .unwrap()
            .to_str()
            .unwrap()
            .parse()
            .unwrap();
        assert!((1..=60).contains(&reset), "reset {reset}");
        let res = checkout_preview_http(State(state.clone()), fresh, preview_body(None)).await;
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key("ratelimit-limit"));
        // Exhausted guesser: the 429 carries the headers too.
        let res = checkout_preview_http(
            State(state),
            guesser,
            preview_body(Some(vec!["GUESSY".into()])),
        )
        .await;
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(res.headers().get("ratelimit-limit").unwrap(), "30");
        assert_eq!(res.headers().get("ratelimit-remaining").unwrap(), "0");
        assert!(res.headers().contains_key("ratelimit-reset"));
        assert!(res.headers().contains_key(header::RETRY_AFTER));
    }

    #[tokio::test]
    async fn partial_refunds_restore_once_total() {
        // Goods 1520 (1800 - 180 coupon - 100 coins), 2 units,
        // 1000 coins used. Partial refunds 760 + 380, then cancel:
        // stock/sold/coins each restore exactly once in total and
        // the coupon is released for reuse.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_buyer2(&pool).await;
        let uid = "00000000-0000-4000-8000-000000000002";
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, balance_after) \
             VALUES ('l2', ?, 1000, 'checkin', 1000)",
        )
        .bind(uid)
        .execute(&pool)
        .await
        .unwrap();
        add_cart_as(&pool, uid, "p1", 2).await;
        let body = |codes: Option<Vec<String>>, coins: Option<bool>| {
            Json(CheckoutBody {
                address_id: Some("a2".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: codes,
                coupon_code: None,
                use_coins: coins,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            })
        };
        let placed = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            body(Some(vec!["NOOK10".into()]), Some(true)),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        assert_eq!(product_stock(&pool, "p1").await, 8);
        assert_eq!(product_sold(&pool, "p1").await, 0);

        // P1-8: partial refunds need a delivered order.
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        for amount in [760, 380] {
            let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
            apply_order_refund_in_tx(&mut tx, &order_id, amount)
                .await
                .unwrap();
            tx.commit().await.unwrap();
            // Delivered refund parks units in pending restock:
            // stock does NOT rise until goods are received.
            assert_eq!(product_stock(&pool, "p1").await, 8);
            assert_eq!(product_sold(&pool, "p1").await, 0);
        }
        assert_eq!(coins_balance(&pool, uid).await.unwrap(), 750);

        // Final slice to a full refund restores the remainder once.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        apply_order_refund_in_tx(&mut tx, &order_id, 380)
            .await
            .unwrap();
        tx.commit().await.unwrap();
        assert_eq!(
            product_stock(&pool, "p1").await,
            8,
            "full refund still waits for goods"
        );
        // Goods received: pending units enter stock exactly once.
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        let restocked = receive_returned_goods(&mut tx, &order_id).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(restocked, 2);
        assert_eq!(product_stock(&pool, "p1").await, 10);
        assert_eq!(product_sold(&pool, "p1").await, 0);
        assert_eq!(
            coins_balance(&pool, uid).await.unwrap(),
            1000,
            "coins returned once total"
        );
        // A delivered-order refund does not release the coupon
        // (release is the cancel path; see the unshipped-refund
        // test below for refund + cancel + release).
        let redemptions: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = 'c-nook10' AND user_id = ?",
        )
        .bind(uid)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(redemptions, 1);
    }

    #[tokio::test]
    async fn suspended_store_checkout_and_lowercase_coupon() {
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_buyer2(&pool).await;
        let uid = "00000000-0000-4000-8000-000000000002";
        add_cart_as(&pool, uid, "p1", 1).await;
        sqlx::query("UPDATE stores SET status = 'suspended' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        let mk = |codes: Option<Vec<String>>| {
            Json(CheckoutBody {
                address_id: Some("a2".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: codes,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            })
        };
        let err = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            mk(None),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        assert_eq!(product_stock(&pool, "p1").await, 10, "no stock moved");
        // Reactivate + a lowercase-stored admin coupon: checkout
        // must honour it under any casing, like validate does.
        sqlx::query("UPDATE stores SET status = 'active' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active) \
             VALUES ('c-lower', 'lower10', 'percent', 10, 0, 0, 'sitewide', 500, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let placed = checkout(
            State(state),
            test_user2(),
            HeaderMap::new(),
            mk(Some(vec!["Lower10".into()])),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders[0].order.discount_total, 100);
    }

    #[tokio::test]
    async fn expected_total_consent_and_max_per_shopper_cumulative() {
        // Orders P2: (1) a supplied expected_total that no longer
        // matches the server total is a 409 with nothing placed;
        // the matching total places. (2) max_per_shopper counts
        // prior non-cancelled purchases, not just this checkout.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        seed_buyer2(&pool).await;
        let uid = "00000000-0000-4000-8000-000000000002";
        sqlx::query("UPDATE products SET max_per_shopper = 2 WHERE id = 'p2'")
            .execute(&pool)
            .await
            .unwrap();
        let body = |expected_total: Option<i64>| {
            Json(CheckoutBody {
                address_id: Some("a2".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total,
            })
        };
        // p2 = 500 + 60 Dhaka standard shipping = 560.
        add_cart_as(&pool, uid, "p2", 1).await;
        let err = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            body(Some(999)),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        assert!(err.to_string().contains("560"), "{err}");
        assert_eq!(product_stock(&pool, "p2").await, 5, "no stock moved");
        let placed = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            body(Some(560)),
        )
        .await
        .unwrap();
        assert_eq!(placed.data.orders[0].order.total, 560);
        // Prior 1 + this checkout 2 = 3 > cap 2, even though the
        // single checkout itself is within the cap.
        add_cart_as(&pool, uid, "p2", 2).await;
        let err = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            body(None),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        assert!(err.to_string().contains("per shopper"), "{err}");
        // One more reaches exactly the cap and places; the next
        // single unit is refused.
        sqlx::query("UPDATE carts SET qty = 1 WHERE user_id = ? AND product_id = 'p2'")
            .bind(uid)
            .execute(&pool)
            .await
            .unwrap();
        let _ = checkout(
            State(state.clone()),
            test_user2(),
            HeaderMap::new(),
            body(None),
        )
        .await
        .unwrap();
        add_cart_as(&pool, uid, "p2", 1).await;
        let err = checkout(State(state), test_user2(), HeaderMap::new(), body(None))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
    }

    #[tokio::test]
    async fn fake_aff_coupon_no_discount_genuine_aff_reusable() {
        // P1-1: seller-minted AFF-SALE 100% never discounts at
        // preview or checkout; the genuine synced AFF coupon
        // (approved affiliate + enabled setting + exact system
        // code + 5%/cap200) discounts and stays reusable.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, off, \
             min_spend, scope, max_discount, active, is_select) \
             VALUES ('c-fake-aff', 'urban', 'AFF-SALE', 'percent', 100, 0, 0, \
                     'store', NULL, 1, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        add_cart(&pool, "p1", 1).await;
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["AFF-SALE".into()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.discount_total, 0, "fake AFF gives no discount");
        assert!(!preview.data.placeable);
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some("a1".into()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["aff-sale".into()]),
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Genuine synced row.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('aff-user', 'aff@nook.test', 'x', 'Aff', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
             VALUES ('aff1', 'aff-user', 'Aff', 'aff@nook.test', 'Influencer', \
                     'NK-AF-ABC123', 'approved')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_coupon_settings (store_id, discount_percent) \
             VALUES ('urban', 5)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let genuine = crate::routes::affiliate_plus::coupon_code("NK-AF-ABC123", "urban");
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, off, \
             min_spend, scope, max_discount, active, is_select) \
             VALUES ('c-genuine-aff', 'urban', ?, 'percent', 5, 0, 0, \
                     'store', 200, 1, 0)",
        )
        .bind(&genuine)
        .execute(&pool)
        .await
        .unwrap();
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec![genuine.clone()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.discount_total, 50, "5% of 1000, genuine AFF");
        assert!(preview.data.placeable);
        // Genuine AFF is reusable: two checkouts, discount each
        // time, no single-use redemption row.
        for _ in 0..2 {
            let placed = checkout(
                State(state.clone()),
                test_user(),
                HeaderMap::new(),
                Json(CheckoutBody {
                    address_id: Some("a1".into()),
                    city: None,
                    phone: Some("01700000000".into()),
                    shipping_method: Some("standard".into()),
                    coupon_codes: Some(vec![genuine.clone()]),
                    coupon_code: None,
                    use_coins: None,
                    payment_method: Some("cod".into()),
                    buyer_note: None,
                    expected_total: None,
                }),
            )
            .await
            .unwrap();
            assert_eq!(placed.data.orders[0].order.discount_total, 50);
            add_cart(&pool, "p1", 1).await;
        }
        let redemptions: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coupons_redemptions WHERE coupon_id = 'c-genuine-aff'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(
            redemptions, 0,
            "genuine AFF reusable, order_coupons records use"
        );
        // Tamper percent past the setting: no longer genuine.
        sqlx::query("UPDATE product_coupons SET percent = 100 WHERE id = 'c-genuine-aff'")
            .execute(&pool)
            .await
            .unwrap();
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec![genuine]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            preview.data.discount_total, 0,
            "tampered AFF gives no discount"
        );
    }

    #[tokio::test]
    async fn wash_order_city_override_and_coupons_off_guards() {
        // Self-buy blocked, saved-address city authoritative,
        // platform coupon dead while OFF, sold only on confirm.
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        let (buyer, address_id) = unique_buyer(&pool).await;
        // Buyer owns 'urban' (p1's store).
        sqlx::query("UPDATE stores SET owner_user_id = ? WHERE id = 'urban'")
            .bind(&buyer.user_id)
            .execute(&pool)
            .await
            .unwrap();
        add_cart_as(&pool, &buyer.user_id, "p1", 1).await;
        let preview = checkout_preview(
            State(state.clone()),
            buyer.clone(),
            Json(CheckoutPreviewBody {
                address_id: Some(address_id.clone()),
                city: Some("Chattogram".into()),
                shipping_method: Some("standard".into()),
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        // The saved address is Dhaka: override ignored (60, not 120).
        assert_eq!(preview.data.city, "Dhaka");
        assert_eq!(preview.data.shipping_fee, 60);
        assert!(!preview.data.placeable, "self-buy unplaceable");
        let err = checkout(
            State(state.clone()),
            buyer.clone(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some(address_id.clone()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Coupons OFF: NOOK10 (sitewide) no longer discounts.
        sqlx::query("UPDATE platform_settings SET value = '0' WHERE key = 'coupons_enabled'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE stores SET owner_user_id = NULL WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        let preview = checkout_preview(
            State(state.clone()),
            buyer.clone(),
            Json(CheckoutPreviewBody {
                address_id: Some(address_id.clone()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["NOOK10".into()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(preview.data.discount_total, 0);
        assert!(!preview.data.placeable);
        // Sold: 0 at placement, counted once at confirm-receipt.
        let placed = checkout(
            State(state.clone()),
            buyer.clone(),
            HeaderMap::new(),
            Json(CheckoutBody {
                address_id: Some(address_id.clone()),
                city: None,
                phone: Some("01700000000".into()),
                shipping_method: None,
                coupon_codes: None,
                coupon_code: None,
                use_coins: None,
                payment_method: Some("cod".into()),
                buyer_note: None,
                expected_total: None,
            }),
        )
        .await
        .unwrap();
        let order_id = placed.data.orders[0].order.id.clone();
        assert_eq!(product_sold(&pool, "p1").await, 0);
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = ?")
            .bind(&order_id)
            .execute(&pool)
            .await
            .unwrap();
        confirm_receipt(State(state), buyer.clone(), Path(order_id))
            .await
            .unwrap();
        assert_eq!(product_sold(&pool, "p1").await, 1);
    }

    #[tokio::test]
    async fn coupons_off_kills_store_coupon_and_demo_checkout_batch_c() {
        let (pool, state, _dir) = test_pool().await;
        seed_shop(&pool).await;
        // The agent-07 repro: active 100% STORE coupon while OFF.
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, off, min_spend, scope, max_discount, active) \
             VALUES ('c-hack100', 'urban', 'HACK100', 'percent', 100, 0, 0, 'store', NULL, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE platform_settings SET value = '0' WHERE key = 'coupons_enabled'")
            .execute(&pool)
            .await
            .unwrap();
        add_cart(&pool, "p1", 1).await;
        let preview = checkout_preview(
            State(state.clone()),
            test_user(),
            Json(CheckoutPreviewBody {
                address_id: Some("a1".into()),
                city: None,
                shipping_method: Some("standard".into()),
                coupon_codes: Some(vec!["HACK100".into()]),
                coupon_code: None,
                use_coins: None,
                buyer_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(
            preview.data.discount_total, 0,
            "store coupon dead while OFF"
        );
        assert!(!preview.data.placeable);
        let mut body = checkout_body("a1");
        body.coupon_codes = Some(vec!["HACK100".into()]);
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(body),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Demo-only cart cannot check out at all.
        sqlx::query("DELETE FROM carts")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, is_demo) \
             VALUES ('demo-row-01-a', 'urban', 'home', '[DEMO] Headphones — Not for Sale', 2490, 2490, 20, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        add_cart(&pool, "demo-row-01-a", 1).await;
        let err = checkout(
            State(state.clone()),
            test_user(),
            HeaderMap::new(),
            Json(checkout_body("a1")),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let orders: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM orders")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(orders, 0, "no demo order created");
    }
}
