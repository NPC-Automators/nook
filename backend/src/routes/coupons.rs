//! Coupons (W6).
//!
//! Money is INTEGER BDT taka. Read-only pricing mirror — see below.
//!
//! # Pricing authority
//! Checkout (cart/checkout/orders, another worker) owns the canonical
//! pricing math and is the authority at order time. `POST /validate` here
//! is a READ-ONLY mirror of the same rules (scope + percent + caps) so the
//! frontend can preview a discount; it never writes a redemption and never
//! changes an order total. If this mirror and checkout ever disagree,
//! checkout wins.
//!
//! # Rules (from `suite.js` `couponDiscountFor` + scan §1 items 2–4)
//! * Stacked discounts are capped at the subtotal (scan §1.2); a single
//!   coupon's discount is capped at its *eligible* subtotal here.
//! * Scope (scan §1.3): a product coupon requires that product in the
//!   items; a store coupon requires an item from that store.
//! * Percent codes pay their percent — the baked flat `off` on a percent
//!   coupon is forced to 0 / ignored (scan §1.4: 10% of ৳14,400 = ৳1,440,
//!   not the baked ৳720). `max_discount` caps a percent coupon
//!   (NOOK10: 10% capped at ৳500).
//! * Flat codes pay `min(off, eligible subtotal)`.
//!
//! # Divergence from the frontend (documented, checkout is authority)
//! `suite.js` computes a percent coupon on the FULL cart subtotal and
//! checks `min_spend` against the full subtotal. This endpoint instead
//! uses the ELIGIBLE subtotal (only the lines the coupon's scope covers)
//! for both the percent base and the `min_spend` check, per the backend
//! spec for this worker. For a sitewide code (e.g. NOOK10) the two agree
//! exactly; they differ only for scoped codes on mixed carts.
//!
//! # Wallet
//! Claim-to-wallet (`POST /api/v1/coupons/:code/collect`) lives in
//! slice_b4.rs, not here — this module is read-only list/validate,
//! which stay open to unverified accounts. The collect claim is
//! email-verification gated there for new accounts (P1-15).
//! `GET /api/v1/coupons` lists every active, unexpired coupon (sitewide +
//! store + product) with `already_redeemed` and `already_collected` for
//! this user. Redemptions are
//! recorded by checkout in `coupons_redemptions`; validation DOES block
//! an already-redeemed code for the requesting user (valid:false with a
//! redeemed reason) — checkout still owns single-use enforcement at
//! order time, but the preview must not promise a discount the buyer
//! cannot use.

use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, Row, SqlitePool};
use std::collections::{HashMap, HashSet};

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::pricing::{
    clamp_qty, coupon_discount_for, coupon_expired, effective_unit_price, stacking_bucket,
    Coupon as PricingCoupon, CouponKind as PricingKind, CouponRejectReason,
    CouponScope as PricingScope, PricedLine, ZERO_DISCOUNT_REASON,
};
use crate::state::AppState;

use super::cart::coupon_owners;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/coupons", get(list_coupons))
        .route("/api/v1/coupons/public", get(list_public_coupons))
        .route("/api/v1/coupons/validate", post(validate_coupon))
        .route("/api/v1/coupons/validate-many", post(validate_many))
        .route("/api/v1/coupons/:code", get(get_coupon))
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow)]
struct CouponRow {
    id: String,
    product_id: Option<String>,
    store_id: Option<String>,
    code: String,
    kind: String,
    percent: i64,
    off: i64,
    min_spend: i64,
    scope: String,
    max_discount: Option<i64>,
    expires_at: Option<String>,
    active: i64,
    /// Select / category-scoped flag (migration 007). No existing
    /// coupon carries it yet — the type exists, the flag is unset.
    is_select: i64,
}

/// One priced cart line, resolved against `products`.
#[derive(Debug, Clone)]
struct PricedItem {
    product_id: String,
    store_id: String,
    unit_price: i64,
    qty: i64,
}

impl PricedItem {
    fn line_total(&self) -> i64 {
        self.unit_price.saturating_mul(self.qty)
    }
}

#[derive(Debug, Serialize)]
pub struct CouponView {
    pub code: String,
    pub kind: String,
    pub percent: i64,
    pub off: i64,
    pub min_spend: i64,
    pub scope: String,
    pub store_id: Option<String>,
    pub product_id: Option<String>,
    pub max_discount: Option<i64>,
    pub expires_at: Option<String>,
    pub active: bool,
    pub already_redeemed: bool,
    /// True when this user has collected the coupon into their wallet
    /// (`coupon_wallet`, migration 010) — so the storefront tile can
    /// render "Collected ✓" on a fresh load instead of only from
    /// in-memory state (Loop 6: the field was missing, so a reload
    /// reverted every collected coupon back to "Collect").
    pub already_collected: bool,
    /// Select / category-scoped flag (migration 007).
    pub is_select: bool,
    /// Stacking bucket for the 1+1+1 rule: "platform" | "store" |
    /// "select", derived from scope + `is_select` (see
    /// `pricing::stacking_bucket`).
    pub stacking_type: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ValidateItem {
    pub product_id: String,
    pub qty: i64,
    /// Loop 12 P3: the cart line's variant. Without it validate priced
    /// a variant-M item at the base price (subtotal ৳234) while
    /// checkout charged the variant price (৳334) — validate's discount
    /// ৳46 vs checkout's ৳66. Callers that send no variant_id keep
    /// the old base-price behaviour.
    #[serde(default)]
    pub variant_id: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct ValidateRequest {
    pub code: String,
    #[serde(default)]
    pub items: Vec<ValidateItem>,
}

/// Bulk validate (Loop 4 council, S4-BE-2): evaluate several candidate
/// codes in ONE call. The checkout auto-apply loop used to call
/// `POST /validate` once per candidate code, SEQUENTIALLY (up to 6
/// round-trips, each re-pricing the cart) — under load that chain alone
/// ran past a second before the first preview even fired. One
/// validate-many call prices the cart once and loads every code, owner
/// and redemption in batched queries; results come back in request
/// order with the exact per-code shape of `POST /validate`.
#[derive(Debug, Deserialize)]
pub struct ValidateManyRequest {
    pub codes: Vec<String>,
    #[serde(default)]
    pub items: Vec<ValidateItem>,
}

#[derive(Debug, Serialize)]
pub struct ValidateManyResult {
    pub results: Vec<ValidateResult>,
}

/// Max candidate codes per validate-many call. The checkout auto-apply
/// loop slices to 6; 10 leaves head-room without letting one call fan
/// out unboundedly.
const MAX_VALIDATE_MANY_CODES: usize = 10;

#[derive(Debug, Serialize)]
pub struct ValidateResult {
    pub valid: bool,
    pub code: String,
    pub discount: i64,
    pub eligible_subtotal: i64,
    pub subtotal: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// Stable machine-readable reject code (Loop 1 Council, S-BE-3):
    /// `not_found` | `inactive` | `expired` | `already_redeemed` |
    /// `product_not_in_cart` | `store_not_in_cart` | `min_not_met` |
    /// `zero_discount`. `None` when the coupon validates. The English
    /// `reason` string is unchanged for backward compatibility; the
    /// frontend maps the code to EN/BN strings (agreed code table:
    /// `scan/council/loop-1/HANDOFFS.md`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<CouponRejectReason>,
    /// The coupon's minimum spend (taka) when the coupon exists, so
    /// the frontend can render the `min_not_met` message with the
    /// amount in the buyer's language. `None` when the code is unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub min_spend: Option<i64>,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Shared expiry parser lives in `pricing` (B5-02): one parser for
/// validate and checkout. Unparsable stored expiry fails CLOSED
/// (treated as expired) — see `pricing::coupon_expired`.
fn is_expired(coupon: &CouponRow) -> bool {
    match &coupon.expires_at {
        None => false,
        Some(s) => coupon_expired(Some(s.as_str())),
    }
}

async fn load_coupon(pool: &SqlitePool, code: &str) -> Result<Option<CouponRow>> {
    let row = sqlx::query_as::<_, CouponRow>(
        "SELECT id, product_id, store_id, code, kind, percent, off, min_spend, \
         scope, max_discount, expires_at, active, is_select \
         FROM product_coupons WHERE UPPER(code) = UPPER(?)",
    )
    .bind(code)
    .fetch_optional(pool)
    .await?;
    Ok(row)
}

/// Fetch coupons for several codes in ONE query (validate-many).
/// Case-insensitive match, like [`load_coupon`]; rows come back in DB
/// order — callers re-order by request code.
async fn load_coupons(pool: &SqlitePool, codes: &[String]) -> Result<Vec<CouponRow>> {
    if codes.is_empty() {
        return Ok(vec![]);
    }
    let mut qb = sqlx::QueryBuilder::new(
        "SELECT id, product_id, store_id, code, kind, percent, off, min_spend, \
         scope, max_discount, expires_at, active, is_select \
         FROM product_coupons WHERE UPPER(code) IN (",
    );
    {
        let mut separated = qb.separated(", ");
        for code in codes {
            separated.push_bind(code.to_uppercase());
        }
    }
    qb.push(")");
    let rows = qb.build_query_as::<CouponRow>().fetch_all(pool).await?;
    Ok(rows)
}

/// Reserved affiliate-coupon prefix (P1 fix, 2026-12-16). `AFF-`
/// codes are system-issued only: `affiliate_plus::sync_store_coupons`
/// mints one per approved affiliate at a store whose seller enabled
/// a 1–5% discount capped at ৳200. A seller-minted lookalike
/// (`AFF-SALE` at 100%, or a synced row PATCHed past the cap) must
/// never validate, list, or preview a discount here. Checkout
/// (orders.rs) and seller/admin coupon create/patch (seller.rs /
/// admin.rs) need the same reservation — outside this file's
/// ownership, flagged to the coordinator.
fn is_aff_code(code: &str) -> bool {
    code.trim().to_ascii_uppercase().starts_with("AFF-")
}

/// Discount-relevant shape of a genuine synced AFF row.
fn aff_coupon_shape_ok(row: &CouponRow) -> bool {
    row.scope == "store"
        && row.kind == "percent"
        && (1..=5).contains(&row.percent)
        && row.off == 0
        && row.max_discount.is_some_and(|cap| (1..=200).contains(&cap))
        && row.is_select == 0
        && row.store_id.is_some()
}

/// Every genuine AFF coupon identity currently issuable:
/// (CODE, store_id, percent) for each approved affiliate × each
/// store with an enabled affiliate-coupon setting, using the exact
/// system code derivation. A row is genuine only if it matches one
/// of these AND has the synced shape — so a fake code, a store that
/// never opted in, a suspended affiliate, or a cap-bypassing edit
/// (percent/max_discount/is_select changed) all fail closed.
async fn genuine_aff_coupon_keys(pool: &SqlitePool) -> Result<HashSet<(String, String, i64)>> {
    let settings = sqlx::query(
        "SELECT s.store_id, s.discount_percent, st.slug \
         FROM affiliate_coupon_settings s \
         JOIN stores st ON st.id = s.store_id \
         WHERE s.discount_percent BETWEEN 1 AND 5",
    )
    .fetch_all(pool)
    .await?;
    if settings.is_empty() {
        return Ok(HashSet::new());
    }
    let codes: Vec<String> =
        sqlx::query_scalar("SELECT code FROM affiliates WHERE status = 'approved'")
            .fetch_all(pool)
            .await?;
    let mut keys = HashSet::new();
    for setting in &settings {
        let store_id: String = setting.try_get("store_id")?;
        let percent: i64 = setting.try_get("discount_percent")?;
        let slug: String = setting.try_get("slug")?;
        for code in &codes {
            keys.insert((
                super::affiliate_plus::coupon_code(code, &slug).to_ascii_uppercase(),
                store_id.clone(),
                percent,
            ));
        }
    }
    Ok(keys)
}

fn aff_coupon_genuine(row: &CouponRow, keys: &HashSet<(String, String, i64)>) -> bool {
    if !is_aff_code(&row.code) {
        return true;
    }
    aff_coupon_shape_ok(row)
        && row.store_id.as_ref().is_some_and(|store_id| {
            keys.contains(&(
                row.code.trim().to_ascii_uppercase(),
                store_id.clone(),
                row.percent,
            ))
        })
}

/// Genuine-AFF check by code for the collect endpoint
/// (slice_b4): non-AFF codes pass here (the coupons-OFF gate is
/// the caller's); an AFF- code passes only if it is the genuine
/// synced row, exactly as validate/checkout require.
pub(crate) async fn aff_code_genuine_by_code(pool: &SqlitePool, code: &str) -> Result<bool> {
    if !is_aff_code(code) {
        return Ok(true);
    }
    let Some(row) = load_coupon(pool, code).await? else {
        return Ok(false);
    };
    Ok(aff_coupon_genuine(
        &row,
        &genuine_aff_coupon_keys(pool).await?,
    ))
}

/// Drop non-genuine AFF rows from a listing (no-op, and no extra
/// queries, when the listing contains no AFF codes).
async fn retain_genuine_aff(pool: &SqlitePool, rows: Vec<CouponRow>) -> Result<Vec<CouponRow>> {
    if !rows.iter().any(|r| is_aff_code(&r.code)) {
        return Ok(rows);
    }
    let keys = genuine_aff_coupon_keys(pool).await?;
    Ok(rows
        .into_iter()
        .filter(|r| aff_coupon_genuine(r, &keys))
        .collect())
}

/// Coupon ids this user already redeemed, for several coupons in ONE
/// query (validate-many). Single-code callers keep [`already_redeemed`].
async fn redeemed_coupon_ids(
    pool: &SqlitePool,
    user_id: &str,
    coupon_ids: &[String],
) -> Result<HashSet<String>> {
    if coupon_ids.is_empty() {
        return Ok(HashSet::new());
    }
    // NOTE: `push_bind` appends its own `?` placeholder — the initial
    // SQL must NOT already contain one for the bound value.
    let mut qb =
        sqlx::QueryBuilder::new("SELECT coupon_id FROM coupons_redemptions WHERE user_id = ");
    qb.push_bind(user_id);
    qb.push(" AND coupon_id IN (");
    {
        let mut separated = qb.separated(", ");
        for id in coupon_ids {
            separated.push_bind(id);
        }
    }
    qb.push(")");
    let rows: Vec<(String,)> = qb.build_query_as().fetch_all(pool).await?;
    Ok(rows.into_iter().map(|(id,)| id).collect())
}

/// Evaluate one (possibly missing) coupon against priced items — the
/// decision logic shared by [`validate_coupon`] (one code) and
/// [`validate_many`] (all codes in one call), so the two can never
/// disagree. `bound_to_other` / `redeemed` are pre-resolved by the
/// caller (batched in validate-many, single queries in validate).
/// Checks run in the same order as validate always did: bound →
/// inactive → expired → redeemed → discount math. The result `code`
/// is the stored code when the coupon exists, else the code as sent.
fn evaluate_coupon(
    code: &str,
    coupon: Option<&CouponRow>,
    bound_to_other: bool,
    redeemed: bool,
    priced: &[PricedItem],
    subtotal: i64,
) -> ValidateResult {
    let invalid =
        |reason: &str, rcode: CouponRejectReason, min_spend: Option<i64>| ValidateResult {
            valid: false,
            code: code.to_string(),
            discount: 0,
            eligible_subtotal: 0,
            subtotal,
            reason: Some(reason.to_string()),
            reason_code: Some(rcode),
            min_spend,
        };
    let Some(coupon) = coupon else {
        return invalid("coupon not found", CouponRejectReason::NotFound, None);
    };
    // A coupon bound to another user (coins-exchange issue) is
    // indistinguishable from unknown for this user.
    if bound_to_other {
        return invalid("coupon not found", CouponRejectReason::NotFound, None);
    }
    if coupon.active == 0 {
        return invalid(
            "coupon is inactive",
            CouponRejectReason::Inactive,
            Some(coupon.min_spend),
        );
    }
    if is_expired(coupon) {
        return invalid(
            "coupon has expired",
            CouponRejectReason::Expired,
            Some(coupon.min_spend),
        );
    }
    // A code this user already redeemed must not validate again:
    // the preview would promise a discount checkout refuses.
    if redeemed {
        return invalid(
            "coupon already redeemed",
            CouponRejectReason::AlreadyRedeemed,
            Some(coupon.min_spend),
        );
    }
    let (valid, discount, reason, reason_code) = compute_discount(coupon, priced, subtotal);
    let eligible: i64 = match coupon.scope.as_str() {
        "product" => priced
            .iter()
            .filter(|it| Some(it.product_id.as_str()) == coupon.product_id.as_deref())
            .map(|it| it.line_total())
            .sum(),
        "store" => priced
            .iter()
            .filter(|it| Some(it.store_id.as_str()) == coupon.store_id.as_deref())
            .map(|it| it.line_total())
            .sum(),
        _ => subtotal,
    };
    ValidateResult {
        valid,
        code: coupon.code.clone(),
        discount,
        eligible_subtotal: eligible,
        subtotal,
        reason,
        reason_code,
        min_spend: Some(coupon.min_spend),
    }
}

/// Is this coupon bound to a different user (migration 007
/// `user_coupons`)? Bound coupons are invisible to everyone else:
/// callers treat them as not-found, never leaking that the code exists.
async fn bound_to_other_user(pool: &SqlitePool, coupon_id: &str, user_id: &str) -> Result<bool> {
    let owners = coupon_owners(pool, std::slice::from_ref(&coupon_id.to_string())).await?;
    Ok(owners.get(coupon_id).is_some_and(|owner| owner != user_id))
}

async fn already_redeemed(pool: &SqlitePool, user_id: &str, coupon_id: &str) -> Result<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coupons_redemptions WHERE user_id = ? AND coupon_id = ?",
    )
    .bind(user_id)
    .bind(coupon_id)
    .fetch_one(pool)
    .await?;
    Ok(n > 0)
}

/// Same pattern as `already_redeemed`, against the collect record
/// (`coupon_wallet`) instead of the redemption record: a collected
/// coupon is in the wallet but not yet used.
async fn already_collected(pool: &SqlitePool, user_id: &str, coupon_id: &str) -> Result<bool> {
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coupon_wallet WHERE user_id = ? AND coupon_id = ?",
    )
    .bind(user_id)
    .bind(coupon_id)
    .fetch_one(pool)
    .await?;
    Ok(n > 0)
}

fn to_view(row: &CouponRow, redeemed: bool, collected: bool) -> CouponView {
    let is_select = row.is_select != 0;
    let stacking_type = stacking_bucket(&PricingCoupon {
        code: row.code.clone(),
        kind: PricingKind::parse(&row.kind),
        percent: row.percent,
        off: row.off,
        min_spend: row.min_spend,
        scope: PricingScope::parse(&row.scope),
        max_discount: row.max_discount,
        product_id: row.product_id.clone(),
        store_id: row.store_id.clone(),
        is_select,
    })
    .name()
    .to_string();
    CouponView {
        code: row.code.clone(),
        kind: row.kind.clone(),
        // Percent coupons never pay their baked flat `off` (scan §1.4).
        percent: row.percent,
        off: if row.kind == "percent" { 0 } else { row.off },
        min_spend: row.min_spend,
        scope: row.scope.clone(),
        store_id: row.store_id.clone(),
        product_id: row.product_id.clone(),
        max_discount: row.max_discount,
        expires_at: row.expires_at.clone(),
        active: row.active != 0,
        already_redeemed: redeemed,
        already_collected: collected,
        is_select,
        stacking_type,
    }
}

/// Resolve cart items to priced lines. Duplicate lines for the same
/// (product, variant) are summed first, qty is clamped with
/// `clamp_qty()` against stock / `max_per_shopper`, and deleted / draft
/// products are filtered out (B5-10) — so validate prices only carts
/// checkout would accept. Unit price uses the shared
/// `effective_unit_price` helper (B3-16), never a re-implemented bundle
/// rule, plus the variant's `price_delta` when a variant is given (Loop
/// 12 P3 — same rule as `CartLineRow::unit_price`, which is what
/// checkout charges). Unknown product, unknown variant, or qty < 1 is
/// a 400.
async fn price_items(pool: &SqlitePool, items: &[ValidateItem]) -> Result<Vec<PricedItem>> {
    // Dedupe by (product, variant) (sum qty), preserving first-seen order.
    let mut order: Vec<(String, Option<String>)> = Vec::new();
    let mut qty_by_line: HashMap<(String, Option<String>), i64> = HashMap::new();
    for item in items {
        if item.qty < 1 {
            return Err(ApiError::BadRequest(format!(
                "qty must be >= 1 for product {}",
                item.product_id
            )));
        }
        let key = (item.product_id.clone(), item.variant_id.clone());
        if !qty_by_line.contains_key(&key) {
            order.push(key.clone());
        }
        *qty_by_line.entry(key).or_insert(0) += item.qty;
    }
    if order.is_empty() {
        return Ok(vec![]);
    }
    // Loop 4 (S4-BE-2): ONE product query + ONE variant query for the
    // whole cart instead of one product query per line + one variant
    // query per variant line (N+1). `validate` is called once per
    // candidate code by the checkout auto-apply loop, so the N+1
    // multiplied across every sequential call; `validate-many` prices
    // the cart once for all codes.
    let mut qb = sqlx::QueryBuilder::new(
        "SELECT p.id, p.store_id, p.price, p.bundle_qty, p.bundle_unit, p.stock, \
         p.max_per_shopper, p.deleted, p.status, p.is_demo, p.name, s.slug AS store_slug \
         FROM products p JOIN stores s ON s.id = p.store_id WHERE p.id IN (",
    );
    {
        let mut separated = qb.separated(", ");
        for (product_id, _) in &order {
            separated.push_bind(product_id);
        }
    }
    qb.push(")");
    let product_rows = qb.build().fetch_all(pool).await?;
    // Existence set (every row, whatever its status) vs sellable rows:
    // unknown product → 400; deleted/draft → skipped (B5-10).
    let mut existing: HashSet<String> = HashSet::new();
    let mut sellable: HashMap<String, PricedProduct> = HashMap::new();
    for r in &product_rows {
        let id: String = r.try_get("id")?;
        existing.insert(id.clone());
        let deleted: i64 = r.try_get("deleted")?;
        let status: String = r.try_get("status")?;
        // Demo / not-for-sale lines never price into a coupon
        // (batch C): same predicate as cart load/checkout.
        let demo = super::cart::is_not_for_sale(
            r.try_get::<i64, _>("is_demo").unwrap_or(0) != 0,
            &r.try_get::<String, _>("name").unwrap_or_default(),
            &r.try_get::<String, _>("store_slug").unwrap_or_default(),
        );
        if deleted != 0 || status != "active" || demo {
            continue;
        }
        sellable.insert(
            id,
            PricedProduct {
                store_id: r.try_get("store_id")?,
                price: r.try_get("price")?,
                bundle_qty: r.try_get("bundle_qty")?,
                bundle_unit: r.try_get("bundle_unit")?,
                stock: r.try_get("stock")?,
                max_per_shopper: r.try_get("max_per_shopper")?,
            },
        );
    }
    // Variant price uplifts (Loop 12 P3) in one query: variant → its
    // product + delta. A variant that belongs to another product is
    // unknown for this line, exactly as the old per-line query ruled.
    let variant_ids: Vec<&str> = order.iter().filter_map(|(_, v)| v.as_deref()).collect();
    let mut variants: HashMap<String, (String, i64)> = HashMap::new();
    if !variant_ids.is_empty() {
        let mut vqb = sqlx::QueryBuilder::new(
            "SELECT id, product_id, price_delta FROM product_variants WHERE id IN (",
        );
        {
            let mut separated = vqb.separated(", ");
            for vid in &variant_ids {
                separated.push_bind(vid);
            }
        }
        vqb.push(")");
        for r in vqb.build().fetch_all(pool).await? {
            let id: String = r.try_get("id")?;
            let product_id: String = r.try_get("product_id")?;
            let delta: i64 = r.try_get("price_delta")?;
            variants.insert(id, (product_id, delta));
        }
    }
    let mut out = Vec::with_capacity(order.len());
    for (product_id, variant_id) in order {
        let qty = qty_by_line[&(product_id.clone(), variant_id.clone())];
        if !existing.contains(&product_id) {
            return Err(ApiError::BadRequest(format!(
                "unknown product: {product_id}"
            )));
        }
        let Some(prod) = sellable.get(&product_id) else {
            continue; // deleted / draft: contributes nothing (B5-10)
        };
        // Variant price uplift (Loop 12 P3): the delta of the named
        // variant, which must belong to this product.
        let price_delta: i64 = match &variant_id {
            Some(vid) => match variants.get(vid) {
                Some((owner, delta)) if owner == &product_id => *delta,
                _ => {
                    return Err(ApiError::BadRequest(format!(
                        "unknown variant {vid} for product {product_id}"
                    )));
                }
            },
            None => 0,
        };
        let clamped = clamp_qty(qty, prod.max_per_shopper, prod.stock);
        if clamped <= 0 {
            continue; // out of stock: contributes nothing
        }
        out.push(PricedItem {
            product_id: product_id.clone(),
            store_id: prod.store_id.clone(),
            // Bundle + negative delta never prices below zero
            // (mirrors CartLineRow::unit_price, checkout's rule).
            unit_price: effective_unit_price(
                prod.price,
                prod.bundle_qty,
                prod.bundle_unit,
                clamped,
            )
            .saturating_add(price_delta)
            .max(0),
            qty: clamped,
        });
    }
    Ok(out)
}

/// One sellable product row, as `price_items` reads it in its batched
/// product query.
struct PricedProduct {
    store_id: String,
    price: i64,
    bundle_qty: Option<i64>,
    bundle_unit: Option<i64>,
    stock: i64,
    max_per_shopper: Option<i64>,
}

/// Pure discount math, unit-testable without a DB.
///
/// Returns `(valid, discount, reason, reason_code)`. Order mirrors the
/// frontend: scope gate, then `min_spend`, then the amount — except the
/// amount and the `min_spend` base are the ELIGIBLE subtotal (see
/// module docs). `subtotal` is the full cart subtotal, returned for
/// transparency only. The `reason_code` is the stable
/// machine-readable form of `reason` (Loop 1 Council, S-BE-3).
fn compute_discount(
    coupon: &CouponRow,
    items: &[PricedItem],
    subtotal: i64,
) -> (bool, i64, Option<String>, Option<CouponRejectReason>) {
    // Scope gate: product coupon needs that product; store coupon needs an
    // item from that store (scan §1.3).
    let eligible: i64 = match coupon.scope.as_str() {
        "product" => items
            .iter()
            .filter(|it| Some(it.product_id.as_str()) == coupon.product_id.as_deref())
            .map(|it| it.line_total())
            .sum(),
        "store" => items
            .iter()
            .filter(|it| Some(it.store_id.as_str()) == coupon.store_id.as_deref())
            .map(|it| it.line_total())
            .sum(),
        _ => subtotal, // sitewide (and any unknown scope treated as sitewide)
    };
    let scope_ok = match coupon.scope.as_str() {
        "product" => items
            .iter()
            .any(|it| Some(it.product_id.as_str()) == coupon.product_id.as_deref()),
        "store" => items
            .iter()
            .any(|it| Some(it.store_id.as_str()) == coupon.store_id.as_deref()),
        _ => true,
    };
    if !scope_ok {
        let (reason, code) = match coupon.scope.as_str() {
            "product" => (
                "coupon applies only when its product is in the cart".to_string(),
                CouponRejectReason::ProductNotInCart,
            ),
            "store" => (
                "coupon applies only when an item from its store is in the cart".to_string(),
                CouponRejectReason::StoreNotInCart,
            ),
            // Unreachable in practice (the DB CHECK constrains scope
            // to product/store/sitewide, and sitewide always passes
            // the gate) — kept for exhaustiveness.
            _ => (
                "coupon does not apply to this cart".to_string(),
                CouponRejectReason::NoEligibleItems,
            ),
        };
        return (false, 0, Some(reason), Some(code));
    }
    if eligible < coupon.min_spend {
        return (
            false,
            0,
            Some(format!(
                "minimum spend of ৳{} required for this coupon",
                coupon.min_spend
            )),
            Some(CouponRejectReason::MinNotMet),
        );
    }
    // Amount via the shared pricing function (B3-16): percent is clamped
    // 0–100 and the bundle/scope math is checkout's, not a re-implementation.
    let pricing_coupon = PricingCoupon {
        code: coupon.code.clone(),
        kind: PricingKind::parse(&coupon.kind),
        percent: coupon.percent,
        off: coupon.off,
        min_spend: coupon.min_spend,
        scope: PricingScope::parse(&coupon.scope),
        max_discount: coupon.max_discount,
        product_id: coupon.product_id.clone(),
        store_id: coupon.store_id.clone(),
        is_select: coupon.is_select != 0,
    };
    let priced_lines: Vec<PricedLine> = items
        .iter()
        .map(|it| PricedLine {
            product_id: it.product_id.clone(),
            store_id: it.store_id.clone(),
            line_total: it.line_total(),
        })
        .collect();
    let discount = coupon_discount_for(&pricing_coupon, &priced_lines, subtotal);
    // L11 P0: a coupon that pays ৳0 must never validate — the frontend
    // auto-applies anything reported valid, and checkout then refuses
    // to place the order. Scope / min-spend already returned false
    // above, so reaching here with 0 means a genuine zero discount
    // (0% percent, 0-off flat, or a percent rounding to 0).
    if discount == 0 {
        return (
            false,
            0,
            Some(ZERO_DISCOUNT_REASON.to_string()),
            Some(CouponRejectReason::ZeroDiscount),
        );
    }
    (true, discount.max(0), None, None)
}

// ---------------------------------------------------------------------------
// Handlers (all auth required via `AuthUser`)
// ---------------------------------------------------------------------------

/// GET /api/v1/coupons — wallet: all active, unexpired coupons visible to
/// this user (sitewide + store + product), with `already_redeemed`.
async fn list_coupons(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Vec<CouponView>>>> {
    // Loop 41 strict params: FE sends none (suite-data.js).
    crate::models::validate_query_params(&raw_query, &[])?;
    let rows = sqlx::query_as::<_, CouponRow>(
        "SELECT id, product_id, store_id, code, kind, percent, off, min_spend, \
         scope, max_discount, expires_at, active, is_select \
         FROM product_coupons WHERE active = 1 ORDER BY code",
    )
    .fetch_all(&state.pool)
    .await?;
    // Reserved AFF- prefix: seller-minted lookalikes never list.
    let rows = retain_genuine_aff(&state.pool, rows).await?;
    // B5-21: ONE query for the redeemed set, in-memory lookup — no N+1.
    let redeemed_ids: HashSet<String> =
        sqlx::query_scalar("SELECT coupon_id FROM coupons_redemptions WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_all(&state.pool)
            .await?
            .into_iter()
            .collect();
    // Same for the collected set (`coupon_wallet`) — one query, so
    // `already_collected` costs no N+1 either.
    let collected_ids: HashSet<String> =
        sqlx::query_scalar("SELECT coupon_id FROM coupon_wallet WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_all(&state.pool)
            .await?
            .into_iter()
            .collect();
    // Coupons bound to another user (coins-exchange issues, migration
    // 007) are not in this user's wallet — skip them, never leak them.
    let owners = coupon_owners(
        &state.pool,
        &rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>(),
    )
    .await?;
    let platform_coupons_on = super::orders::coupons_enabled(&state.pool).await;
    let mut out = Vec::new();
    for row in &rows {
        if is_expired(row) {
            continue;
        }
        if owners
            .get(&row.id)
            .is_some_and(|owner| owner != &auth.user_id)
        {
            continue;
        }
        // AFF wallet leak (money scan): every genuine AFF code
        // listed to any buyer. An AFF coupon is in this wallet
        // only if this user collected it or it is bound to them.
        if is_aff_code(&row.code)
            && !collected_ids.contains(&row.id)
            && (owners.get(&row.id) != Some(&auth.user_id))
        {
            continue;
        }
        // Platform coupons OFF kill switch (batch C): no non-AFF
        // coupon lists while OFF, whatever its scope/binding.
        if !platform_coupons_on && !is_aff_code(&row.code) {
            continue;
        }
        out.push(to_view(
            row,
            redeemed_ids.contains(&row.id),
            collected_ids.contains(&row.id),
        ));
    }
    Ok(Json(ApiResponse::new(out)))
}

/// GET /api/v1/coupons/public — NO AUTH. The Coupon Center must show
/// active platform coupons to logged-out visitors (Loop 15 P1): the
/// authed wallet list is unreachable without a token, so visitors saw
/// "No coupons right now" while NOOKBF370/500 were live. Only
/// sitewide, non-Select coupons (the "platform" stacking bucket) are
/// returned, and only when active and unexpired. Coupons bound to a
/// user (`user_coupons`) are never listed here — without an
/// authenticated user there is no way to know whose they are, so they
/// are hidden rather than leaked. `already_redeemed` /
/// `already_collected` are always false for a visitor (unknown without
/// a user); the authed wallet endpoint remains the source of truth
/// once signed in.
async fn list_public_coupons(
    State(state): State<AppState>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Vec<CouponView>>>> {
    crate::models::validate_query_params(&raw_query, &[])?;
    // Platform coupons OFF (owner decision): the public Coupon
    // Center lists nothing until the owner turns them back on.
    if !super::orders::coupons_enabled(&state.pool).await {
        return Ok(Json(ApiResponse::new(Vec::new())));
    }
    let rows = sqlx::query_as::<_, CouponRow>(
        "SELECT id, product_id, store_id, code, kind, percent, off, min_spend, \
         scope, max_discount, expires_at, active, is_select \
         FROM product_coupons WHERE active = 1 AND scope = 'sitewide' AND is_select = 0 \
         ORDER BY code",
    )
    .fetch_all(&state.pool)
    .await?;
    let rows = retain_genuine_aff(&state.pool, rows).await?;
    let owners = coupon_owners(
        &state.pool,
        &rows.iter().map(|r| r.id.clone()).collect::<Vec<_>>(),
    )
    .await?;
    let mut out = Vec::new();
    for row in &rows {
        if is_expired(row) {
            continue;
        }
        if owners.contains_key(&row.id) {
            continue;
        }
        out.push(to_view(row, false, false));
    }
    Ok(Json(ApiResponse::new(out)))
}

/// GET /api/v1/coupons/:code — single coupon detail (404 when unknown).
/// Inactive/expired coupons are still returned, with their state visible.
async fn get_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(code): Path<String>,
) -> Result<Json<ApiResponse<CouponView>>> {
    let row = load_coupon(&state.pool, &code)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("coupon not found: {code}")))?;
    if bound_to_other_user(&state.pool, &row.id, &auth.user_id).await? {
        return Err(ApiError::NotFound(format!("coupon not found: {code}")));
    }
    // Reserved AFF- prefix: a non-genuine AFF row is not-found.
    if is_aff_code(&row.code)
        && !aff_coupon_genuine(&row, &genuine_aff_coupon_keys(&state.pool).await?)
    {
        return Err(ApiError::NotFound(format!("coupon not found: {code}")));
    }
    // OFF kill switch: a non-AFF coupon is not-found while OFF.
    if !is_aff_code(&row.code) && !super::orders::coupons_enabled(&state.pool).await {
        return Err(ApiError::NotFound(format!("coupon not found: {code}")));
    }
    let redeemed = already_redeemed(&state.pool, &auth.user_id, &row.id).await?;
    let collected = already_collected(&state.pool, &auth.user_id, &row.id).await?;
    Ok(Json(ApiResponse::new(to_view(&row, redeemed, collected))))
}

/// POST /api/v1/coupons/validate — read-only preview. Business failures
/// (unknown/expired/inactive code, scope, min spend) return HTTP 200 with
/// `valid: false` + `reason`; only malformed input / DB errors are HTTP
/// errors. Checkout remains the pricing authority.
async fn validate_coupon(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<ValidateRequest>,
) -> Result<Json<ApiResponse<ValidateResult>>> {
    let code = req.code.trim().to_string();
    if code.is_empty() {
        return Err(ApiError::BadRequest("code is required".into()));
    }
    // FIX-B1: with no `items`, validate against the authenticated
    // user's server cart instead of scoring an empty cart (which
    // misleadingly reported scope/min-spend failures for a code that
    // would apply to their real cart). No cart either → 400.
    // Loop 12 P3: the cart rows carry variant_id, so this path prices
    // variant lines at their variant price, like checkout does.
    let items: Vec<ValidateItem> = if req.items.is_empty() {
        let cart_rows: Vec<(String, Option<String>, i64)> = sqlx::query_as(
            "SELECT product_id, variant_id, qty FROM carts WHERE user_id = ? ORDER BY product_id",
        )
        .bind(&auth.user_id)
        .fetch_all(&state.pool)
        .await?;
        if cart_rows.is_empty() {
            return Err(ApiError::BadRequest(
                "items required: provide items or add products to your cart".into(),
            ));
        }
        cart_rows
            .into_iter()
            .map(|(product_id, variant_id, qty)| ValidateItem {
                product_id,
                variant_id,
                qty,
            })
            .collect()
    } else {
        req.items
    };
    let priced = price_items(&state.pool, &items).await?;
    let subtotal: i64 = priced.iter().map(|it| it.line_total()).sum();
    let coupon = load_coupon(&state.pool, &code).await?;
    // Reserved AFF- prefix: only the genuine synced affiliate
    // coupon (enabled setting, exact system code, ≤5%/৳200 cap)
    // validates; a seller-minted lookalike is indistinguishable
    // from an unknown code.
    let coupon = match coupon {
        Some(c) if is_aff_code(&c.code) => {
            if aff_coupon_genuine(&c, &genuine_aff_coupon_keys(&state.pool).await?) {
                Some(c)
            } else {
                None
            }
        }
        other => other,
    };
    let (bound, redeemed) = match &coupon {
        Some(c) => (
            bound_to_other_user(&state.pool, &c.id, &auth.user_id).await?,
            already_redeemed(&state.pool, &auth.user_id, &c.id).await?,
        ),
        None => (false, false),
    };
    // Platform coupons OFF kill switch (batch C): every non-AFF
    // code validates as unknown while OFF.
    let coupon = match coupon {
        Some(c) if !is_aff_code(&c.code) => {
            if super::orders::coupons_enabled(&state.pool).await {
                Some(c)
            } else {
                None
            }
        }
        other => other,
    };
    Ok(Json(ApiResponse::new(evaluate_coupon(
        &code,
        coupon.as_ref(),
        bound,
        redeemed,
        &priced,
        subtotal,
    ))))
}

/// POST /api/v1/coupons/validate-many — evaluate several codes in ONE
/// call (Loop 4, S4-BE-2). Same per-code verdicts as `POST /validate`
/// (see [`evaluate_coupon`]); the cart is priced once and every code,
/// owner and redemption is loaded in batched queries, so the checkout
/// auto-apply loop needs one round-trip instead of up to six
/// sequential ones. Duplicate codes (case-insensitive) collapse to
/// one result, in first-seen order. No writes, no redemption.
async fn validate_many(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<ValidateManyRequest>,
) -> Result<Json<ApiResponse<ValidateManyResult>>> {
    let mut codes: Vec<String> = Vec::new();
    for raw in &req.codes {
        let code = raw.trim().to_string();
        if code.is_empty() || codes.iter().any(|c| c.eq_ignore_ascii_case(&code)) {
            continue;
        }
        codes.push(code);
    }
    if codes.is_empty() {
        return Err(ApiError::BadRequest(
            "codes required: provide at least one code".into(),
        ));
    }
    if codes.len() > MAX_VALIDATE_MANY_CODES {
        return Err(ApiError::BadRequest(format!(
            "at most {MAX_VALIDATE_MANY_CODES} codes per request"
        )));
    }
    // Items: explicit list, else the server cart — the same FIX-B1
    // rule as validate (an empty cart is a 400, not an empty-cart
    // score). Loop 12 P3: cart rows carry variant_id, so this path
    // prices variant lines at their variant price, like checkout does.
    let items: Vec<ValidateItem> = if req.items.is_empty() {
        let cart_rows: Vec<(String, Option<String>, i64)> = sqlx::query_as(
            "SELECT product_id, variant_id, qty FROM carts WHERE user_id = ? ORDER BY product_id",
        )
        .bind(&auth.user_id)
        .fetch_all(&state.pool)
        .await?;
        if cart_rows.is_empty() {
            return Err(ApiError::BadRequest(
                "items required: provide items or add products to your cart".into(),
            ));
        }
        cart_rows
            .into_iter()
            .map(|(product_id, variant_id, qty)| ValidateItem {
                product_id,
                variant_id,
                qty,
            })
            .collect()
    } else {
        req.items
    };
    let priced = price_items(&state.pool, &items).await?;
    let subtotal: i64 = priced.iter().map(|it| it.line_total()).sum();
    // ONE round of batched loads for every code: coupons (IN),
    // owners (IN), redemptions (IN) — instead of 3 sequential
    // queries per code.
    let coupons = load_coupons(&state.pool, &codes).await?;
    let coupons = retain_genuine_aff(&state.pool, coupons).await?;
    let coupon_ids: Vec<String> = coupons.iter().map(|c| c.id.clone()).collect();
    let owners = coupon_owners(&state.pool, &coupon_ids).await?;
    // Platform coupons OFF kill switch (batch C): only genuine
    // AFF codes evaluate while OFF; the rest are not-found.
    let coupons: Vec<CouponRow> = if super::orders::coupons_enabled(&state.pool).await {
        coupons
    } else {
        coupons
            .into_iter()
            .filter(|c| is_aff_code(&c.code))
            .collect()
    };
    let redeemed = redeemed_coupon_ids(&state.pool, &auth.user_id, &coupon_ids).await?;
    let mut results = Vec::with_capacity(codes.len());
    for code in &codes {
        let coupon = coupons.iter().find(|c| c.code.eq_ignore_ascii_case(code));
        let (bound, red) = match coupon {
            Some(c) => (
                owners.get(&c.id).is_some_and(|o| o != &auth.user_id),
                redeemed.contains(&c.id),
            ),
            None => (false, false),
        };
        results.push(evaluate_coupon(code, coupon, bound, red, &priced, subtotal));
    }
    Ok(Json(ApiResponse::new(ValidateManyResult { results })))
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite via migrations — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    #[allow(clippy::too_many_arguments)]
    fn test_coupon(
        code: &str,
        kind: &str,
        percent: i64,
        off: i64,
        min_spend: i64,
        scope: &str,
        max_discount: Option<i64>,
        product_id: Option<&str>,
        store_id: Option<&str>,
    ) -> CouponRow {
        CouponRow {
            id: format!("c-{code}"),
            product_id: product_id.map(str::to_string),
            store_id: store_id.map(str::to_string),
            code: code.to_string(),
            kind: kind.to_string(),
            percent,
            off,
            min_spend,
            scope: scope.to_string(),
            max_discount,
            expires_at: None,
            active: 1,
            is_select: 0,
        }
    }

    fn item(product: &str, store: &str, unit_price: i64, qty: i64) -> PricedItem {
        PricedItem {
            product_id: product.to_string(),
            store_id: store.to_string(),
            unit_price,
            qty,
        }
    }

    #[test]
    fn percent_math_ten_percent_of_14400_is_1440() {
        // Scan §1.4 harness case: 10% of a ৳14,400 subtotal pays ৳1,440.
        let coupon = test_coupon(
            "XTRA10", "percent", 10, 720, 0, "sitewide", None, None, None,
        );
        let items = vec![item("p1", "s1", 10_000, 1), item("p2", "s1", 4_400, 1)];
        let (valid, discount, reason, reason_code) = compute_discount(&coupon, &items, 14_400);
        assert!(valid);
        assert!(reason.is_none());
        assert!(reason_code.is_none());
        assert_eq!(
            discount, 1440,
            "baked flat off=720 must be ignored for percent codes"
        );
    }

    #[test]
    fn nook10_cap_500() {
        let coupon = test_coupon(
            "NOOK10",
            "percent",
            10,
            0,
            0,
            "sitewide",
            Some(500),
            None,
            None,
        );
        let items = vec![item("p1", "s1", 14_400, 1)];
        let (valid, discount, _, reason_code) = compute_discount(&coupon, &items, 14_400);
        assert!(valid);
        assert!(reason_code.is_none());
        assert_eq!(discount, 500);
    }

    #[test]
    fn zero_cap_percent_coupon_pays_full_percent_l11() {
        // L11 P0: a stored max_discount of 0 (pre-migration-021 row,
        // or any row that still carries one) is "no cap", not a ৳0
        // cap — 10% of ৳1,050 pays ৳105 and validates.
        let coupon = test_coupon(
            "STORE10",
            "percent",
            10,
            0,
            0,
            "store",
            Some(0),
            None,
            Some("s1"),
        );
        let items = vec![item("p1", "s1", 1_050, 1)];
        let (valid, discount, reason, reason_code) = compute_discount(&coupon, &items, 1_050);
        assert!(valid, "0-cap coupon must validate, got reason {reason:?}");
        assert!(reason_code.is_none());
        assert_eq!(discount, 105);
    }

    #[test]
    fn zero_discount_coupon_does_not_validate_l11() {
        // L11 P0: a coupon that genuinely pays ৳0 (here a 0% percent
        // coupon) must report valid:false with the honest reason —
        // never valid:true with discount 0.
        let coupon = test_coupon("ZERO10", "percent", 0, 0, 0, "sitewide", None, None, None);
        let items = vec![item("p1", "s1", 10_000, 1)];
        let (valid, discount, reason, reason_code) = compute_discount(&coupon, &items, 10_000);
        assert!(!valid);
        assert_eq!(discount, 0);
        assert_eq!(reason.unwrap(), ZERO_DISCOUNT_REASON);
        assert_eq!(reason_code, Some(CouponRejectReason::ZeroDiscount));
    }

    #[test]
    fn percent_without_cap_and_flat_min() {
        let pct = test_coupon("P5", "percent", 5, 0, 0, "sitewide", None, None, None);
        let items = vec![item("p1", "s1", 1_001, 1)];
        assert_eq!(compute_discount(&pct, &items, 1_001).1, 50); // floor(1001*5/100)
        let flat = test_coupon("F300", "flat", 0, 300, 0, "sitewide", None, None, None);
        assert_eq!(compute_discount(&flat, &items, 1_001).1, 300);
        // Flat never exceeds the eligible subtotal.
        let small = vec![item("p1", "s1", 100, 1)];
        assert_eq!(compute_discount(&flat, &small, 100).1, 100);
    }

    #[test]
    fn scope_rejection_product_and_store() {
        let prod = test_coupon(
            "NOTE500",
            "flat",
            0,
            500,
            0,
            "product",
            None,
            Some("n05"),
            None,
        );
        let no_match = vec![item("n17", "s1", 7_192, 1)];
        let (valid, discount, reason, reason_code) = compute_discount(&prod, &no_match, 7_192);
        assert!(!valid);
        assert_eq!(discount, 0);
        assert!(reason.unwrap().contains("product"));
        assert_eq!(reason_code, Some(CouponRejectReason::ProductNotInCart));
        let with_match = vec![item("n05", "s1", 19_992, 1)];
        assert_eq!(compute_discount(&prod, &with_match, 19_992).1, 500);

        let store = test_coupon(
            "URBAN5",
            "percent",
            5,
            0,
            0,
            "store",
            None,
            None,
            Some("urban"),
        );
        let wrong_store = vec![item("p9", "forma", 2_000, 1)];
        assert!(!compute_discount(&store, &wrong_store, 2_000).0);
        let right_store = vec![item("p9", "urban", 2_000, 1)];
        assert_eq!(compute_discount(&store, &right_store, 2_000).1, 100);
    }

    #[test]
    fn min_spend_enforced_on_eligible_subtotal() {
        let coupon = test_coupon("BIG", "percent", 10, 0, 1_000, "sitewide", None, None, None);
        let small = vec![item("p1", "s1", 999, 1)];
        let (valid, _, reason, reason_code) = compute_discount(&coupon, &small, 999);
        assert!(!valid);
        assert!(reason.unwrap().contains("1000"));
        assert_eq!(reason_code, Some(CouponRejectReason::MinNotMet));
        let ok = vec![item("p1", "s1", 1_000, 1)];
        assert!(compute_discount(&coupon, &ok, 1_000).0);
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

    async fn test_pool() -> (SqlitePool, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-w6-coupons-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        // Coupon tests run with coupons ON; production default
        // is OFF (migration 055), covered by its own test.
        sqlx::query(
            "INSERT INTO platform_settings (key, value) VALUES ('coupons_enabled', '1') \
             ON CONFLICT(key) DO UPDATE SET value = '1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u1','a@t','x','A','buyer')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES ('s1','u1','S','s','marketplace','active')")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO categories (id, name, parent_id) VALUES ('c1','C',NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO products (id, store_id, category, name, price, original, stock) VALUES ('p1','s1','c1','P1',10000,10000,100), ('p2','s1','c1','P2',4400,4400,100)")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active) VALUES ('c-nook','NOOK10','percent',10,0,0,'sitewide',500,1), ('c-prod','NOTE500','flat',0,500,0,'product',NULL,1)")
            .execute(&pool).await.unwrap();
        sqlx::query("UPDATE product_coupons SET product_id='p1' WHERE code='NOTE500'")
            .execute(&pool)
            .await
            .unwrap();
        (pool, TestDir(dir))
    }

    fn test_state(pool: SqlitePool) -> (AppState, AuthUser) {
        (
            AppState {
                pool,
                jwt_secret: "test-secret".into(),
            },
            AuthUser {
                user_id: "u1".into(),
                email: "a@t".into(),
                role: "buyer".into(),
            },
        )
    }

    #[tokio::test]
    async fn validate_endpoint_nook10_caps_at_500() {
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool);
        let req = ValidateRequest {
            code: "nook10".into(), // case-insensitive lookup
            items: vec![
                ValidateItem {
                    product_id: "p1".into(),
                    qty: 1,
                    variant_id: None,
                },
                ValidateItem {
                    product_id: "p2".into(),
                    qty: 1,
                    variant_id: None,
                },
            ],
        };
        let res = validate_coupon(State(state.clone()), auth.clone(), Json(req))
            .await
            .unwrap();
        assert!(res.0.data.valid);
        assert_eq!(res.0.data.subtotal, 14_400);
        assert_eq!(res.0.data.discount, 500); // 10% = 1440, capped at 500
    }

    #[tokio::test]
    async fn validate_endpoint_zero_cap_row_pays_full_percent() {
        // L11 P0, endpoint level: a stored 0-cap row (as written
        // before migration 021) still pays the full percent through
        // POST /api/v1/coupons/validate — 10% of ৳1,050 = ৳105.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, \
             store_id, max_discount, active) VALUES \
             ('c-zero','STORE10','percent',10,0,0,'store','s1',0,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        // p1 is ৳10,000 in test_pool; use qty math via a ৳1,050 line:
        // p2 is ৳4,400 — instead validate on p1 and check the cap is
        // not applied (10% of 10,000 = 1,000, not 0).
        let (state, auth) = test_state(pool);
        let res = validate_coupon(
            State(state),
            auth,
            Json(ValidateRequest {
                code: "STORE10".into(),
                items: vec![ValidateItem {
                    product_id: "p1".into(),
                    qty: 1,
                    variant_id: None,
                }],
            }),
        )
        .await
        .unwrap();
        assert!(res.0.data.valid, "reason: {:?}", res.0.data.reason);
        assert_eq!(res.0.data.discount, 1_000);
    }

    #[tokio::test]
    async fn validate_endpoint_scope_rejection() {
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool);
        // NOTE500 is a product coupon for p1; cart holds only p2.
        let req = ValidateRequest {
            code: "NOTE500".into(),
            items: vec![ValidateItem {
                product_id: "p2".into(),
                qty: 1,
                variant_id: None,
            }],
        };
        let res = validate_coupon(State(state.clone()), auth.clone(), Json(req))
            .await
            .unwrap();
        assert!(!res.0.data.valid);
        assert_eq!(res.0.data.discount, 0);
        assert!(res.0.data.reason.unwrap().contains("product"));
        // Unknown code -> valid:false, not an HTTP error.
        // (Items must be given: empty items with an empty server cart
        // is a 400, FIX-B1 — the code lookup is never reached.)
        let req2 = ValidateRequest {
            code: "NOPE".into(),
            items: vec![ValidateItem {
                product_id: "p1".into(),
                qty: 1,
                variant_id: None,
            }],
        };
        let res2 = validate_coupon(State(state), auth, Json(req2))
            .await
            .unwrap();
        assert!(!res2.0.data.valid);
        assert_eq!(res2.0.data.reason.unwrap(), "coupon not found");
    }

    #[tokio::test]
    async fn validate_rejects_already_redeemed() {
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO coupons_redemptions (id, user_id, coupon_id, order_id) \
             VALUES ('r1', 'u1', 'c-nook', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (state, auth) = test_state(pool);
        let req = ValidateRequest {
            code: "NOOK10".into(),
            items: vec![ValidateItem {
                product_id: "p1".into(),
                qty: 1,
                variant_id: None,
            }],
        };
        let res = validate_coupon(State(state.clone()), auth.clone(), Json(req))
            .await
            .unwrap();
        assert!(!res.0.data.valid);
        assert_eq!(res.0.data.discount, 0);
        assert!(res.0.data.reason.unwrap().contains("already redeemed"));
    }

    #[tokio::test]
    async fn validate_prices_variant_uplift_l12_p3() {
        // Loop 12 P3: the audit's live case — a variant-M item whose
        // base price is ৳234 and variant price ৳334. Validate used to
        // price the base (discount ৳46 at 20%) while checkout charged
        // the variant price (৳66). With variant_id both agree on ৳334.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock) \
             VALUES ('p3','s1','c1','P3',234,234,100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_variants (id, product_id, name, price_delta, stock) \
             VALUES ('v-m','p3','M',100,10)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, store_id, max_discount, active) \
             VALUES ('c-store20','STORE20','percent',20,0,0,'store','s1',NULL,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (state, auth) = test_state(pool);
        // Without the variant: base price, 20% of 234 = 46.
        let base = validate_coupon(
            State(state.clone()),
            auth.clone(),
            Json(ValidateRequest {
                code: "STORE20".into(),
                items: vec![ValidateItem {
                    product_id: "p3".into(),
                    qty: 1,
                    variant_id: None,
                }],
            }),
        )
        .await
        .unwrap();
        assert!(base.0.data.valid);
        assert_eq!(base.0.data.subtotal, 234);
        assert_eq!(base.0.data.discount, 46);
        // With the variant: 20% of 334 = 66 — what checkout charges.
        let with_variant = validate_coupon(
            State(state.clone()),
            auth.clone(),
            Json(ValidateRequest {
                code: "STORE20".into(),
                items: vec![ValidateItem {
                    product_id: "p3".into(),
                    qty: 1,
                    variant_id: Some("v-m".into()),
                }],
            }),
        )
        .await
        .unwrap();
        assert!(with_variant.0.data.valid);
        assert_eq!(with_variant.0.data.subtotal, 334);
        assert_eq!(with_variant.0.data.discount, 66);
        // The no-items path reads the server cart, which carries the
        // variant — same ৳334 / ৳66.
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty) \
             VALUES ('u1', 'p3', 'v-m', 1)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let from_cart = validate_coupon(
            State(state.clone()),
            auth.clone(),
            Json(ValidateRequest {
                code: "STORE20".into(),
                items: vec![],
            }),
        )
        .await
        .unwrap();
        assert_eq!(from_cart.0.data.subtotal, 334);
        assert_eq!(from_cart.0.data.discount, 66);
        // A variant that belongs to another product is a 400.
        let err = validate_coupon(
            State(state),
            auth,
            Json(ValidateRequest {
                code: "STORE20".into(),
                items: vec![ValidateItem {
                    product_id: "p1".into(),
                    qty: 1,
                    variant_id: Some("v-m".into()),
                }],
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn validate_uncollected_store_coupon_valid_for_explicit_entry_l12_p2() {
        // Loop 12 P2 boundary: validate must NOT collect-gate an
        // explicitly entered code — the PDP strip lets a buyer copy a
        // store coupon code and enter it at checkout without ever
        // collecting it. The auto-apply leak is fixed where it lives:
        // the frontend auto-apply loop must only consider
        // `already_collected` coupons (suite.js); validate stays the
        // neutral read-only mirror, so this test pins that an
        // uncollected store coupon still validates true here.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, store_id, max_discount, active) \
             VALUES ('c-store20','STORE20','percent',20,0,0,'store','s1',NULL,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (state, auth) = test_state(pool);
        // No coupon_wallet row for u1 / c-store20 — never collected.
        let res = validate_coupon(
            State(state),
            auth,
            Json(ValidateRequest {
                code: "STORE20".into(),
                items: vec![ValidateItem {
                    product_id: "p1".into(),
                    qty: 1,
                    variant_id: None,
                }],
            }),
        )
        .await
        .unwrap();
        assert!(res.0.data.valid, "reason: {:?}", res.0.data.reason);
        assert_eq!(res.0.data.discount, 2_000);
    }

    #[tokio::test]
    async fn validate_without_items_uses_server_cart() {
        // FIX-B1: no `items` → the user's server cart is scored; an
        // empty cart with no items → 400 "items required".
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool);
        let err = validate_coupon(
            State(state.clone()),
            auth.clone(),
            Json(ValidateRequest {
                code: "NOOK10".into(),
                items: vec![],
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(ref m) if m.contains("items required")));
        sqlx::query(
            "INSERT INTO carts (user_id, product_id, variant_id, qty) \
             VALUES ('u1', 'p1', NULL, 1), ('u1', 'p2', NULL, 1)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let res = validate_coupon(
            State(state.clone()),
            auth.clone(),
            Json(ValidateRequest {
                code: "NOOK10".into(),
                items: vec![],
            }),
        )
        .await
        .unwrap();
        assert!(res.0.data.valid);
        assert_eq!(res.0.data.subtotal, 14_400);
        assert_eq!(res.0.data.discount, 500);
    }

    #[tokio::test]
    async fn list_coupons_reports_already_collected() {
        // Loop 6: GET /api/v1/coupons must carry `already_collected`
        // from the `coupon_wallet` collect record — the storefront tile
        // reads exactly this field on a fresh load, and without it a
        // collected coupon reverted to "Collect" after every reload.
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool.clone());
        // Before any collect: both coupons report false.
        let before = list_coupons(State(state.clone()), auth.clone(), Query(vec![]))
            .await
            .unwrap();
        let nook = before
            .0
            .data
            .iter()
            .find(|c| c.code == "NOOK10")
            .expect("NOOK10 listed");
        assert!(!nook.already_collected);
        assert!(!nook.already_redeemed);
        // Collect NOOK10 (the wallet row the collect endpoint writes).
        sqlx::query("INSERT INTO coupon_wallet (user_id, coupon_id) VALUES ('u1', 'c-nook')")
            .execute(&pool)
            .await
            .unwrap();
        let after = list_coupons(State(state.clone()), auth.clone(), Query(vec![]))
            .await
            .unwrap();
        let nook = after
            .0
            .data
            .iter()
            .find(|c| c.code == "NOOK10")
            .expect("NOOK10 listed");
        assert!(nook.already_collected, "collected coupon must report true");
        let note = after
            .0
            .data
            .iter()
            .find(|c| c.code == "NOTE500")
            .expect("NOTE500 listed");
        assert!(!note.already_collected, "uncollected coupon stays false");
        // Single-coupon detail agrees.
        let one = get_coupon(State(state), auth, Path("NOOK10".into()))
            .await
            .unwrap();
        assert!(one.0.data.already_collected);
    }

    #[tokio::test]
    async fn public_coupons_lists_active_sitewide_only_no_auth() {
        // Loop 15 P1: GET /api/v1/coupons/public needs NO auth and
        // returns exactly the active, unexpired, unbound sitewide
        // (platform-bucket) coupons — the ones the logged-out Coupon
        // Center must show. Expired, inactive, store-scoped and
        // user-bound coupons are all hidden.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, \
             max_discount, expires_at, active) VALUES \
             ('c-bf','MYBF500','flat',0,500,3100,'sitewide',NULL,'2999-01-01 00:00:00',1), \
             ('c-exp','EXPIRED','flat',0,100,0,'sitewide',NULL,'2020-01-01 00:00:00',1), \
             ('c-off','TURNOFF','flat',0,100,0,'sitewide',NULL,NULL,0), \
             ('c-store','STORE20','percent',20,0,0,'store',NULL,NULL,1), \
             ('c-bound','BOUND','flat',0,100,0,'sitewide',NULL,NULL,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO user_coupons (user_id, coupon_id) VALUES ('u1', 'c-bound')")
            .execute(&pool)
            .await
            .unwrap();
        let (state, _) = test_state(pool);
        // No AuthUser is passed at all — the handler takes none.
        let res = list_public_coupons(State(state), Query(vec![]))
            .await
            .unwrap();
        let codes: Vec<&str> = res.0.data.iter().map(|c| c.code.as_str()).collect();
        // test_pool seeds NOOK10 (sitewide, active, no expiry) and
        // NOTE500 (product scope); only NOOK10 + MYBF500 may appear.
        assert!(
            codes.contains(&"NOOK10"),
            "active sitewide listed: {codes:?}"
        );
        assert!(
            codes.contains(&"MYBF500"),
            "live flat sitewide listed: {codes:?}"
        );
        for hidden in ["EXPIRED", "TURNOFF", "STORE20", "BOUND", "NOTE500"] {
            assert!(
                !codes.contains(&hidden),
                "{hidden} must not appear in the public list: {codes:?}"
            );
        }
        for c in &res.0.data {
            assert!(c.active);
            assert!(!c.already_redeemed, "visitor redemption is unknown: false");
            assert!(!c.already_collected, "visitor collection is unknown: false");
            assert_eq!(c.stacking_type, "platform");
        }
    }

    #[tokio::test]
    async fn validate_reason_codes_cover_every_rejection_sbe3() {
        // Loop 1 Council (S-BE-3): every validate rejection carries a
        // stable machine-readable `reason_code` AND the unchanged
        // English `reason` (backward compatible). The wire value is
        // the snake_case code string.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, type, status) \
             VALUES ('other-store','u1','Other','other-store','marketplace','active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, \
             store_id, max_discount, expires_at, active) VALUES \
             ('c-exp1','EXPIRED1','percent',10,0,0,'sitewide',NULL,NULL,'2020-01-01 00:00:00',1), \
             ('c-off1','OFF1','percent',10,0,0,'sitewide',NULL,NULL,NULL,0), \
             ('c-miss','STOREMISS','percent',10,0,0,'store','other-store',NULL,NULL,1), \
             ('c-min','STOREMIN','percent',20,0,20000,'store','s1',NULL,NULL,1), \
             ('c-zero','ZERO1','percent',0,0,0,'sitewide',NULL,NULL,NULL,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (state, auth) = test_state(pool.clone());
        // p1 is ৳10,000 from store s1.
        let items = vec![ValidateItem {
            product_id: "p1".into(),
            qty: 1,
            variant_id: None,
        }];
        async fn validate_as(
            state: AppState,
            auth: AuthUser,
            code: &str,
            items: Vec<ValidateItem>,
        ) -> ValidateResult {
            validate_coupon(
                State(state),
                auth,
                Json(ValidateRequest {
                    code: code.into(),
                    items,
                }),
            )
            .await
            .unwrap()
            .0
            .data
        }
        // Unknown code.
        let r = validate_as(state.clone(), auth.clone(), "NOPE", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason.as_deref(), Some("coupon not found"));
        assert_eq!(r.reason_code, Some(CouponRejectReason::NotFound));
        assert_eq!(r.min_spend, None);
        // Expired (English reason text unchanged).
        let r = validate_as(state.clone(), auth.clone(), "EXPIRED1", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason.as_deref(), Some("coupon has expired"));
        assert_eq!(r.reason_code, Some(CouponRejectReason::Expired));
        assert_eq!(r.min_spend, Some(0));
        // Inactive.
        let r = validate_as(state.clone(), auth.clone(), "OFF1", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason.as_deref(), Some("coupon is inactive"));
        assert_eq!(r.reason_code, Some(CouponRejectReason::Inactive));
        // Store scope miss.
        let r = validate_as(state.clone(), auth.clone(), "STOREMISS", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason_code, Some(CouponRejectReason::StoreNotInCart));
        // Min spend not met — and the threshold travels with it so the
        // frontend can render the amount in the buyer's language.
        let r = validate_as(state.clone(), auth.clone(), "STOREMIN", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason_code, Some(CouponRejectReason::MinNotMet));
        assert_eq!(r.min_spend, Some(20_000));
        assert!(r.reason.unwrap().contains("20000"));
        // Genuine zero discount.
        let r = validate_as(state.clone(), auth.clone(), "ZERO1", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason.as_deref(), Some(ZERO_DISCOUNT_REASON));
        assert_eq!(r.reason_code, Some(CouponRejectReason::ZeroDiscount));
        // Valid coupon: no reason, no code.
        let r = validate_as(state.clone(), auth.clone(), "NOOK10", items.clone()).await;
        assert!(r.valid);
        assert!(r.reason.is_none());
        assert!(r.reason_code.is_none());
        assert_eq!(r.min_spend, Some(0));
        // Already redeemed.
        sqlx::query(
            "INSERT INTO coupons_redemptions (id, user_id, coupon_id, order_id) \
             VALUES ('r-sbe3', 'u1', 'c-nook', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let r = validate_as(state.clone(), auth.clone(), "NOOK10", items.clone()).await;
        assert!(!r.valid);
        assert_eq!(r.reason.as_deref(), Some("coupon already redeemed"));
        assert_eq!(r.reason_code, Some(CouponRejectReason::AlreadyRedeemed));
        // Wire shape: reason_code serializes as the snake_case string.
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["reason_code"], "already_redeemed");
        assert_eq!(v["reason"], "coupon already redeemed");
    }

    // --- Loop 4 (S4-BE-2): validate-many + batched price_items ---

    fn many_items() -> Vec<ValidateItem> {
        vec![
            ValidateItem {
                product_id: "p1".into(),
                qty: 1,
                variant_id: None,
            },
            ValidateItem {
                product_id: "p2".into(),
                qty: 1,
                variant_id: None,
            },
        ]
    }

    async fn validate_many_as(
        state: AppState,
        auth: AuthUser,
        codes: &[&str],
    ) -> Vec<ValidateResult> {
        validate_many(
            State(state),
            auth,
            Json(ValidateManyRequest {
                codes: codes.iter().map(|c| c.to_string()).collect(),
                items: many_items(),
            }),
        )
        .await
        .unwrap()
        .0
        .data
        .results
    }

    #[tokio::test]
    async fn validate_many_matches_sequential_validate() {
        // Loop 4: one validate-many call must return the exact same
        // per-code verdicts as one validate call per code — valid,
        // unknown, scope-rejected and redeemed alike.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO coupons_redemptions (id, user_id, coupon_id, order_id) \
             VALUES ('r1', 'u1', 'c-prod', NULL)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let (state, auth) = test_state(pool);
        let codes = ["NOOK10", "NOTE500", "NOPE"];
        let many = validate_many_as(state.clone(), auth.clone(), &codes).await;
        assert_eq!(many.len(), 3, "one result per requested code, in order");
        for (i, code) in codes.iter().enumerate() {
            let one = validate_coupon(
                State(state.clone()),
                auth.clone(),
                Json(ValidateRequest {
                    code: code.to_string(),
                    items: many_items(),
                }),
            )
            .await
            .unwrap()
            .0
            .data;
            assert_eq!(many[i].valid, one.valid, "{code}: valid must match");
            assert_eq!(
                many[i].discount, one.discount,
                "{code}: discount must match"
            );
            assert_eq!(many[i].reason, one.reason, "{code}: reason must match");
            assert_eq!(
                many[i].reason_code, one.reason_code,
                "{code}: reason_code must match"
            );
            assert_eq!(
                many[i].eligible_subtotal, one.eligible_subtotal,
                "{code}: eligible_subtotal must match"
            );
        }
        // Spot-check the verdicts themselves: NOOK10 valid (500 cap),
        // NOTE500 redeemed, NOPE unknown.
        assert!(many[0].valid);
        assert_eq!(many[0].discount, 500);
        assert!(!many[1].valid);
        assert_eq!(
            many[1].reason_code,
            Some(CouponRejectReason::AlreadyRedeemed)
        );
        assert!(!many[2].valid);
        assert_eq!(many[2].reason_code, Some(CouponRejectReason::NotFound));
    }

    #[tokio::test]
    async fn validate_many_dedupes_and_caps_codes() {
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool);
        let res = validate_many(
            State(state.clone()),
            auth.clone(),
            Json(ValidateManyRequest {
                codes: vec!["nook10".into(), "NOOK10".into(), "  ".into()],
                items: many_items(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data.results.len(), 1, "dup + blank collapse to one");
        assert!(res.0.data.results[0].valid);
        // Empty list → 400; over the cap → 400.
        let err = validate_many(
            State(state.clone()),
            auth.clone(),
            Json(ValidateManyRequest {
                codes: vec![],
                items: many_items(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let too_many: Vec<String> = (0..MAX_VALIDATE_MANY_CODES + 1)
            .map(|i| format!("C{i}"))
            .collect();
        let err = validate_many(
            State(state),
            auth,
            Json(ValidateManyRequest {
                codes: too_many,
                items: many_items(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn price_items_batched_matches_per_line_pricing() {
        // Loop 4: the batched price_items (one product query + one
        // variant query) must price exactly like the old per-line
        // queries did — variant uplift, bundle price, unknown product
        // 400, deleted/draft skipped.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO product_variants (id, product_id, name, price_delta, stock) \
             VALUES ('v-m', 'p1', 'M', 100, 10)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, status) \
             VALUES ('p-dead', 's1', 'c1', 'Dead', 999, 999, 5, 'draft')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // p1 variant M: unit 10,000 + 100 = 10,100 × 2 = 20,200.
        // p2: 4,400 × 1. p-dead (draft): skipped. Subtotal 24,600.
        let items = vec![
            ValidateItem {
                product_id: "p1".into(),
                qty: 2,
                variant_id: Some("v-m".into()),
            },
            ValidateItem {
                product_id: "p2".into(),
                qty: 1,
                variant_id: None,
            },
            ValidateItem {
                product_id: "p-dead".into(),
                qty: 1,
                variant_id: None,
            },
        ];
        let priced = price_items(&pool, &items).await.unwrap();
        assert_eq!(priced.len(), 2, "draft line contributes nothing");
        assert_eq!(priced[0].line_total(), 20_200);
        assert_eq!(priced[1].line_total(), 4_400);
        assert_eq!(priced.iter().map(|p| p.line_total()).sum::<i64>(), 24_600);
        // Unknown product → 400; variant of another product → 400.
        let err = price_items(
            &pool,
            &[ValidateItem {
                product_id: "ghost".into(),
                qty: 1,
                variant_id: None,
            }],
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let err = price_items(
            &pool,
            &[ValidateItem {
                product_id: "p2".into(),
                qty: 1,
                variant_id: Some("v-m".into()),
            }],
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn hero_black_friday_codes_expired() {
        // Coupons-OFF decision (2026-12-03): the hero-advertised
        // NOOKBF500 / NOOKBF370 expired 2026-12-04 13:59 Dhaka
        // (migration 012 stores 07:59 UTC). They must now validate
        // as expired — never revive them, and never let a stale test
        // re-assert validity.
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool);
        let big = vec![ValidateItem {
            product_id: "p1".into(), // ৳10,000 ≥ both minimums
            qty: 1,
            variant_id: None,
        }];
        for code in ["NOOKBF500", "NOOKBF370"] {
            let res = validate_coupon(
                State(state.clone()),
                auth.clone(),
                Json(ValidateRequest {
                    code: code.into(),
                    items: big.clone(),
                }),
            )
            .await
            .unwrap();
            assert!(!res.0.data.valid, "{code} must not validate after expiry");
            assert_eq!(res.0.data.discount, 0);
            assert!(
                res.0
                    .data
                    .reason
                    .as_deref()
                    .unwrap_or("")
                    .contains("expired"),
                "{code} reason must say expired: {:?}",
                res.0.data.reason
            );
        }
    }

    #[tokio::test]
    async fn aff_prefix_reserved_only_genuine_synced_coupon_validates() {
        // P1 (2026-12-16): seller-minted AFF- lookalikes (any
        // percent, uncapped) must not validate or list; only the
        // genuine synced affiliate coupon within 5%/৳200 does.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('u-aff', 'aff@t', 'x', 'Aff', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
             VALUES ('aff1', 'u-aff', 'Aff', 'aff@t', 'Influencer', \
                     'NK-AF-ABC123', 'approved')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_coupon_settings (store_id, discount_percent) \
             VALUES ('s1', 5)",
        )
        .execute(&pool)
        .await
        .unwrap();
        // test_pool store s1 has slug 's'; p1 is ৳10,000 at s1.
        let genuine = crate::routes::affiliate_plus::coupon_code("NK-AF-ABC123", "s");
        sqlx::query(
            "INSERT INTO product_coupons \
                (id, store_id, code, kind, percent, off, min_spend, scope, \
                 max_discount, active) VALUES \
             ('c-aff-genuine', 's1', ?, 'percent', 5, 0, 0, 'store', 200, 1), \
             ('c-aff-fake', 's1', 'AFF-SALE', 'percent', 100, 0, 0, 'store', NULL, 1), \
             ('c-aff-fake2', 's1', 'aff-abc123-x', 'percent', 5, 0, 0, 'store', 200, 1)",
        )
        .bind(&genuine)
        .execute(&pool)
        .await
        .unwrap();
        let (state, auth) = test_state(pool.clone());
        let items = vec![ValidateItem {
            product_id: "p1".into(),
            qty: 1,
            variant_id: None,
        }];
        let validate = |code: String| {
            let state = state.clone();
            let auth = auth.clone();
            let items = items.clone();
            async move {
                validate_coupon(State(state), auth, Json(ValidateRequest { code, items }))
                    .await
                    .unwrap()
                    .0
                    .data
            }
        };

        // Genuine synced coupon: 5% of 10,000 capped at ৳200.
        let res = validate(genuine.clone()).await;
        assert!(res.valid, "genuine AFF must validate: {:?}", res.reason);
        assert_eq!(res.discount, 200);
        // Seller-minted lookalikes: indistinguishable from unknown,
        // case-insensitively.
        for fake in ["AFF-SALE", "aff-sale", "aff-abc123-x"] {
            let res = validate(fake.to_string()).await;
            assert!(!res.valid, "{fake} must not validate");
            assert_eq!(res.discount, 0);
            assert_eq!(res.reason.as_deref(), Some("coupon not found"));
        }
        // Wallet listing hides fakes. The genuine AFF code is not
        // leaked to every buyer either: it lists only once this
        // user has collected it (AFF wallet-leak fix).
        let uncollected = list_coupons(State(state.clone()), auth.clone(), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert!(
            !uncollected.iter().any(|c| c.code == genuine),
            "uncollected genuine AFF must not list: {:?}",
            uncollected.iter().map(|c| &c.code).collect::<Vec<_>>()
        );
        sqlx::query(
            "INSERT INTO coupon_wallet (user_id, coupon_id) VALUES ('u1', 'c-aff-genuine')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let listed = list_coupons(State(state.clone()), auth.clone(), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        let codes: Vec<&str> = listed.iter().map(|c| c.code.as_str()).collect();
        assert!(codes.contains(&genuine.as_str()), "{codes:?}");
        assert!(
            !codes.iter().any(|c| c.eq_ignore_ascii_case("AFF-SALE")),
            "{codes:?}"
        );
        assert!(
            !codes.iter().any(|c| c.eq_ignore_ascii_case("aff-abc123-x")),
            "{codes:?}"
        );

        // Cap bypass by editing the synced row: percent past 5 or
        // the ৳200 cap removed both fail closed.
        sqlx::query("UPDATE product_coupons SET percent = 100 WHERE id = 'c-aff-genuine'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(!validate(genuine.clone()).await.valid);
        sqlx::query(
            "UPDATE product_coupons SET percent = 5, max_discount = NULL \
             WHERE id = 'c-aff-genuine'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(!validate(genuine.clone()).await.valid);

        // Seller disables the setting: genuine row no longer valid.
        sqlx::query("UPDATE product_coupons SET max_discount = 200 WHERE id = 'c-aff-genuine'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE affiliate_coupon_settings SET discount_percent = 0 WHERE store_id = 's1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(!validate(genuine).await.valid);
    }
    #[tokio::test]
    async fn wallet_hides_platform_coupons_while_off() {
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool.clone());
        sqlx::query("UPDATE platform_settings SET value = '0' WHERE key = 'coupons_enabled'")
            .execute(&pool)
            .await
            .unwrap();
        let wallet = list_coupons(State(state.clone()), auth.clone(), Query(vec![]))
            .await
            .unwrap();
        assert!(
            wallet.data.iter().all(|c| c.code != "NOOK10"),
            "sitewide platform coupon must not list while OFF"
        );
        let public = list_public_coupons(State(state), Query(vec![]))
            .await
            .unwrap();
        assert!(public.data.is_empty());
    }
}
