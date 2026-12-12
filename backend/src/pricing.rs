//! Canonical pricing math for Nook Market — the single source of truth
//! for cart, checkout and order totals. Pure functions only (no DB, no
//! I/O) so the coupon-validate endpoint can mirror them read-only.
//!
//! Money is INTEGER BDT taka (৳), never cents. All totals are floored at 0.
//!
//! Rules (from the frontend scan, §1 — the bugs this must NOT repeat):
//! * Bundle price is the price charged once the bundle qty is reached;
//!   below it, retail. (scan bug #5: bundles were display-only.)
//! * Percent coupons pay their percent of the ELIGIBLE subtotal; any baked
//!   flat `off` on a percent coupon is forced to 0. (scan bug #4.)
//! * Coupons are scoped: product coupons need that product in the cart,
//!   store coupons need an item from that store. (scan bug #3.)
//! * Stacked discounts can never exceed the subtotal; totals never go
//!   negative. (scan bug #2.)
//! * Free shipping at subtotal ≥ ৳1,500 (Standard); Express is Standard +
//!   ৳90 and is never free; Economy is ৳0 when Standard is free, else the
//!   same as Standard. (scan bug #6.)
//! * Qty is clamped to `min(99, max_per_shopper, stock)` everywhere.
//!   (scan bug #7.)
//! * Coins: 100 coins = ৳10 off, capped at the remaining total after
//!   coupons AND at 50% of the goods subtotal (frontend rule, now
//!   enforced server-side — see [`coins_discount`]).
//!
//! Divergences from the live frontend, decided by the W4 task spec
//! (kept here so a later reconciliation pass can find them):
//! * Frontend Economy (when Standard is NOT free) charges ৳40 Dhaka / ৳80
//!   elsewhere; this module charges the Standard fee (৳60/৳120), per spec.
//! * The frontend's silent 1% Choice-items bonus (`choiceBonus`) is NOT
//!   part of this module or of checkout — the spec's preview/checkout
//!   breakdown has no bonus field. If the bonus is wanted server-side,
//!   it must be specced (which orders it lands on, how it is recorded).

/// Free-shipping threshold for Standard delivery (taka).
pub const FREE_SHIPPING_THRESHOLD: i64 = 1_500;
/// Standard fee inside Dhaka (taka).
pub const STANDARD_FEE_DHAKA: i64 = 60;
/// Standard fee outside Dhaka (taka).
pub const STANDARD_FEE_OTHER: i64 = 120;
/// Express upcharge over Standard (taka). Express is never free.
pub const EXPRESS_UPCHARGE: i64 = 90;
/// Hard per-line quantity ceiling.
pub const MAX_QTY: i64 = 99;
/// Coins needed for one discount step.
pub const COINS_PER_STEP: i64 = 100;
/// Taka off per [`COINS_PER_STEP`] coins.
pub const COINS_DISCOUNT_PER_STEP: i64 = 10;

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde::Serialize;

/// A coupon, in the shape stored in `product_coupons`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Coupon {
    pub code: String,
    pub kind: CouponKind,
    pub percent: i64,
    pub off: i64,
    pub min_spend: i64,
    pub scope: CouponScope,
    pub max_discount: Option<i64>,
    pub product_id: Option<String>,
    pub store_id: Option<String>,
    /// Select / category-scoped coupon (migration 007 `is_select`).
    /// A flagged coupon stacks in the Select bucket whatever its scope.
    pub is_select: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CouponKind {
    Percent,
    Flat,
}

impl CouponKind {
    pub fn parse(s: &str) -> Self {
        match s {
            "flat" => CouponKind::Flat,
            _ => CouponKind::Percent,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CouponScope {
    Product,
    Store,
    Sitewide,
}

impl CouponScope {
    pub fn parse(s: &str) -> Self {
        match s {
            "product" => CouponScope::Product,
            "store" => CouponScope::Store,
            _ => CouponScope::Sitewide,
        }
    }
}

/// One cart line already priced at its effective unit price.
/// `line_total` is the effective unit price × qty for that line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PricedLine {
    pub product_id: String,
    pub store_id: String,
    pub line_total: i64,
}

/// Stacking bucket for the server-side 1+1+1 rule (PK-E C-17, migration
/// 007): at checkout at most ONE platform coupon + ONE store coupon +
/// ONE Select coupon may apply. The bucket is derived from the coupon's
/// scope plus its Select flag — never from the client:
///
/// * Select flag set, or product scope (a per-product coupon is a
///   targeted coupon, same slot as a Select/category coupon) → Select.
/// * Sitewide scope, no Select flag → Platform.
/// * Store scope, no Select flag → Store.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StackingBucket {
    Platform,
    Store,
    Select,
}

impl StackingBucket {
    #[allow(dead_code)]
    pub fn name(self) -> &'static str {
        match self {
            StackingBucket::Platform => "platform",
            StackingBucket::Store => "store",
            StackingBucket::Select => "select",
        }
    }
}

pub fn stacking_bucket(coupon: &Coupon) -> StackingBucket {
    if coupon.is_select || coupon.scope == CouponScope::Product {
        StackingBucket::Select
    } else {
        match coupon.scope {
            CouponScope::Sitewide => StackingBucket::Platform,
            CouponScope::Store => StackingBucket::Store,
            CouponScope::Product => StackingBucket::Select,
        }
    }
}

/// Enforce the 1+1+1 stacking rule on a set of coupons. `Ok(())` when
/// at most one coupon per bucket is present; `Err` is plain buyer
/// language — it names neither the bucket nor the coupon codes, so the
/// checkout preview can show it verbatim as `placeable_reason`
/// (L8-J1: the old wording named both, e.g. "only one store coupon can
/// be used per order (L8ASTK01 and L8ASTK02 are both store)"). Callers
/// surface this as a 400 at checkout and as `placeable: false` in the
/// preview.
pub fn validate_stacking(coupons: &[Coupon]) -> std::result::Result<(), String> {
    let mut seen: Vec<StackingBucket> = Vec::with_capacity(coupons.len());
    for coupon in coupons {
        let bucket = stacking_bucket(coupon);
        if seen.contains(&bucket) {
            return Err("Only one coupon of the same kind can be used per order. \
                 Remove one coupon to continue."
                .to_string());
        }
        seen.push(bucket);
    }
    Ok(())
}

/// Per-coupon result inside a checkout breakdown.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct CouponDiscount {
    pub code: String,
    /// Taka actually discounted (0 when the coupon does not apply).
    pub amount: i64,
    pub applies: bool,
    /// Human-readable reason when `applies` is false.
    pub reason: Option<String>,
    /// Machine-readable reject code when `applies` is false
    /// (Loop 1 Council, S-BE-3). Absent when the coupon applies.
    /// Serialized as the snake_case code string; see
    /// [`CouponRejectReason`]. Never rename a code, only add new ones.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason_code: Option<CouponRejectReason>,
}

/// Stable machine-readable coupon-reject codes (Loop 1 Council,
/// S-BE-3). The English `reason` strings are kept verbatim for
/// backward compatibility; the frontend maps these codes to EN/BN
/// strings (agreed code table: `scan/council/loop-1/HANDOFFS.md`).
/// Codes are stable API: never rename one, only add new ones.
/// Serialized as their snake_case code string.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum CouponRejectReason {
    NotFound,
    Inactive,
    Expired,
    AlreadyRedeemed,
    ProductNotInCart,
    StoreNotInCart,
    NoEligibleItems,
    MinNotMet,
    ZeroDiscount,
}

impl CouponRejectReason {
    /// The wire value, e.g. `"min_not_met"`.
    pub fn code(self) -> &'static str {
        match self {
            CouponRejectReason::NotFound => "not_found",
            CouponRejectReason::Inactive => "inactive",
            CouponRejectReason::Expired => "expired",
            CouponRejectReason::AlreadyRedeemed => "already_redeemed",
            CouponRejectReason::ProductNotInCart => "product_not_in_cart",
            CouponRejectReason::StoreNotInCart => "store_not_in_cart",
            CouponRejectReason::NoEligibleItems => "no_eligible_items",
            CouponRejectReason::MinNotMet => "min_not_met",
            CouponRejectReason::ZeroDiscount => "zero_discount",
        }
    }
}

/// Result of applying a set of coupons.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CouponBreakdown {
    pub discounts: Vec<CouponDiscount>,
    /// Sum of `discounts[*].amount`, capped at the subtotal.
    pub total: i64,
}

/// Coins outcome: taka off and how many coins that spends.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CoinsOutcome {
    pub discount: i64,
    pub coins_spent: i64,
}

/// Shared coupon-expiry parser (B5-02): ONE parser used by checkout
/// (`cart::fetch_coupons`) and `POST /coupons/validate`, so the two can
/// never disagree again. Accepts RFC 3339, `YYYY-MM-DD HH:MM:SS`,
/// `YYYY-MM-DDTHH:MM:SS` and bare dates (end of that day, 23:59:59 UTC).
/// Returns `None` when the stored value is unparsable.
pub fn parse_expires_at(s: &str) -> Option<DateTime<Utc>> {
    if let Ok(dt) = DateTime::parse_from_rfc3339(s) {
        return Some(dt.with_timezone(&Utc));
    }
    for fmt in ["%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"] {
        if let Ok(ndt) = NaiveDateTime::parse_from_str(s, fmt) {
            return Some(DateTime::from_naive_utc_and_offset(ndt, Utc));
        }
    }
    if let Ok(d) = NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        let ndt = d.and_hms_opt(23, 59, 59)?;
        return Some(DateTime::from_naive_utc_and_offset(ndt, Utc));
    }
    None
}

/// Is this stored `expires_at` value already past? FAILS CLOSED (B5-02 /
/// B5-18): an unparsable stored expiry is treated as expired, never as
/// "never expires". `None` (no expiry set) never expires.
pub fn coupon_expired(expires_at: Option<&str>) -> bool {
    match expires_at {
        None => false,
        Some(s) => match parse_expires_at(s) {
            Some(exp) => exp <= Utc::now(),
            None => true,
        },
    }
}

/// Unit price actually charged for one unit of a product at `qty`.
///
/// Bundle rule: once `qty >= bundle_qty`, the bundle unit price applies;
/// otherwise retail. A missing/invalid bundle falls back to retail.
pub fn effective_unit_price(
    price: i64,
    bundle_qty: Option<i64>,
    bundle_unit: Option<i64>,
    qty: i64,
) -> i64 {
    let retail = price.max(0);
    match (bundle_qty, bundle_unit) {
        (Some(bq), Some(bu)) if bq > 0 && bu >= 0 && qty >= bq => bu,
        _ => retail,
    }
}

/// Clamp a requested quantity to `min(99, max_per_shopper, stock)`.
/// Returns 0 when there is no stock (caller turns that into a 400).
pub fn clamp_qty(requested: i64, max_per_shopper: Option<i64>, stock: i64) -> i64 {
    if stock <= 0 || requested <= 0 {
        return 0;
    }
    let cap = match max_per_shopper {
        Some(m) if m > 0 => m.min(MAX_QTY),
        _ => MAX_QTY,
    };
    requested.min(cap).min(stock)
}

/// Cart subtotal: sum of effective line totals.
pub fn subtotal(lines: &[PricedLine]) -> i64 {
    lines.iter().map(|l| l.line_total.max(0)).sum()
}

/// Subtotal the coupon may discount, by scope. Product coupons only see
/// lines for that product; store coupons only lines from that store;
/// sitewide coupons see the whole cart.
pub fn eligible_subtotal(coupon: &Coupon, lines: &[PricedLine]) -> i64 {
    lines
        .iter()
        .filter(|l| match coupon.scope {
            CouponScope::Product => coupon
                .product_id
                .as_deref()
                .is_some_and(|p| p == l.product_id),
            CouponScope::Store => coupon.store_id.as_deref().is_some_and(|s| s == l.store_id),
            CouponScope::Sitewide => true,
        })
        .map(|l| l.line_total.max(0))
        .sum()
}

/// Discount one coupon pays on this cart, or 0 when it does not apply.
///
/// Reason returned when a coupon applies to the cart (scope and
/// min_spend both pass) yet pays ৳0 — e.g. a 0% percent coupon, a
/// 0-off flat coupon, or a percent so small it rounds to 0. L11: a
/// stored `max_discount = 0` used to be reported with the scope text
/// ("no item from that store") even when the items WERE from that
/// store; the scope text must only ever name a real scope failure.
pub const ZERO_DISCOUNT_REASON: &str = "This coupon gives no discount on this cart.";
///
/// * `min_spend` is checked against the ELIGIBLE subtotal — the same base
///   as the percent/flat amount — exactly like `POST /api/v1/coupons/validate`
///   (`routes::coupons::compute_discount`). This deliberately differs from
///   the frontend `suite.js`, which checks `min_spend` against the full
///   cart subtotal; for a sitewide code the two agree, for a scoped code
///   on a mixed cart the eligible base is the stricter, correct one.
///   (`cart_subtotal` is kept in the signature for the stacked-cap caller;
///   it is not used for the `min_spend` gate.)
/// * Percent coupons pay `percent`% of the eligible subtotal (their baked
///   flat `off` is ignored — forced 0), capped by `max_discount`
///   (NOOK10: 10% capped at ৳500). A cap of 0 means NO cap (the seller
///   form promises "Maximum discount (BDT, 0 = no cap)"): `Some(0)` is
///   treated exactly like `None` — L11, defense-in-depth for rows
///   stored before migration 021 normalized them to NULL.
/// * Flat coupons pay `min(off, eligible subtotal)`.
pub fn coupon_discount_for(coupon: &Coupon, lines: &[PricedLine], cart_subtotal: i64) -> i64 {
    let _ = cart_subtotal; // min_spend is gated on the eligible subtotal, not this.
    let eligible = eligible_subtotal(coupon, lines);
    if eligible <= 0 || eligible < coupon.min_spend.max(0) {
        return 0;
    }
    match coupon.kind {
        CouponKind::Percent => {
            let pct = coupon.percent.clamp(0, 100);
            let raw = eligible * pct / 100;
            match coupon.max_discount {
                Some(cap) if cap > 0 => raw.min(cap),
                _ => raw,
            }
        }
        CouponKind::Flat => coupon.off.max(0).min(eligible),
    }
}

/// Why a coupon that pays 0 does not apply (for preview transparency).
/// Returns the stable [`CouponRejectReason`] code plus the unchanged
/// English text (kept verbatim for backward compatibility).
/// The cause is named in order of what actually failed, so a scope
/// reason is never shown when the items ARE in scope (L11: a 0-cap
/// store coupon on its own store's items was misreported as "no item
/// from that store"):
/// 1. no eligible lines at all → scope failure;
/// 2. eligible lines below `min_spend` → min-spend failure;
/// 3. otherwise the coupon pays 0 on an in-scope, above-minimum cart
///    (0% percent, 0-off flat, rounding to 0) → zero-discount reason.
fn coupon_reject_reason(
    coupon: &Coupon,
    lines: &[PricedLine],
    _cart_subtotal: i64,
) -> (CouponRejectReason, String) {
    let eligible = eligible_subtotal(coupon, lines);
    if eligible <= 0 {
        return match coupon.scope {
            CouponScope::Product => (
                CouponRejectReason::ProductNotInCart,
                "doesn't apply to this cart (product not in cart)".to_string(),
            ),
            CouponScope::Store => (
                CouponRejectReason::StoreNotInCart,
                "doesn't apply to this cart (no item from that store)".to_string(),
            ),
            CouponScope::Sitewide => (
                CouponRejectReason::NoEligibleItems,
                "doesn't apply to this cart".to_string(),
            ),
        };
    }
    if eligible < coupon.min_spend.max(0) {
        return (
            CouponRejectReason::MinNotMet,
            format!(
                "requires an eligible subtotal of ৳{}",
                coupon.min_spend.max(0)
            ),
        );
    }
    (
        CouponRejectReason::ZeroDiscount,
        ZERO_DISCOUNT_REASON.to_string(),
    )
}

/// Apply a list of coupons (in order) and cap the combined discount at
/// the subtotal. Each coupon's amount is capped at what remains of the
/// subtotal after earlier coupons, so the per-coupon lines always sum to
/// `total` — stacked coupons can never drive a total negative.
pub fn apply_coupons(
    coupons: &[Coupon],
    lines: &[PricedLine],
    cart_subtotal: i64,
) -> CouponBreakdown {
    let mut discounts = Vec::with_capacity(coupons.len());
    let mut remaining = cart_subtotal.max(0);
    for coupon in coupons {
        let raw = coupon_discount_for(coupon, lines, cart_subtotal);
        let amount = raw.min(remaining).max(0);
        remaining -= amount;
        // Loop 1 Council (S-BE-3): when the coupon pays 0, the
        // machine-readable reject code travels with the unchanged
        // English reason on the checkout preview — same codes as
        // POST /coupons/validate.
        let (reason_code, reason) = if amount > 0 {
            (None, None)
        } else {
            let (code, reason) = coupon_reject_reason(coupon, lines, cart_subtotal);
            (Some(code), Some(reason))
        };
        discounts.push(CouponDiscount {
            code: coupon.code.clone(),
            amount,
            applies: amount > 0,
            reason,
            reason_code,
        });
    }
    let total = discounts.iter().map(|d| d.amount).sum();
    CouponBreakdown { discounts, total }
}

/// Is this city Dhaka? (case-insensitive, trimmed; anything else is
/// "elsewhere".)
pub fn is_dhaka(city: &str) -> bool {
    city.trim().eq_ignore_ascii_case("dhaka")
}

/// Standard shipping fee: FREE at subtotal ≥ ৳1,500, else ৳60 Dhaka /
/// ৳120 elsewhere.
pub fn standard_shipping_fee(cart_subtotal: i64, city: &str) -> i64 {
    standard_shipping_fee_with_threshold(cart_subtotal, city, FREE_SHIPPING_THRESHOLD)
}

/// Same, with an admin-configured free-shipping threshold (039).
pub fn standard_shipping_fee_with_threshold(
    cart_subtotal: i64,
    city: &str,
    threshold: i64,
) -> i64 {
    if cart_subtotal >= threshold {
        0
    } else if is_dhaka(city) {
        STANDARD_FEE_DHAKA
    } else {
        STANDARD_FEE_OTHER
    }
}

/// Shipping fee for a method: `standard` | `express` | `economy`
/// (anything else behaves as Standard).
/// * Standard: free at ≥ ৳1,500, else ৳60/৳120.
/// * Express: Standard + ৳90 — never free (free Standard still costs ৳90).
/// * Economy: ৳0 when Standard is free, else the same as Standard.
pub fn shipping_fee_for(cart_subtotal: i64, city: &str, method: &str) -> i64 {
    shipping_fee_for_with_threshold(cart_subtotal, city, method, FREE_SHIPPING_THRESHOLD)
}

/// Same, with an admin-configured free-shipping threshold (039).
pub fn shipping_fee_for_with_threshold(
    cart_subtotal: i64,
    city: &str,
    method: &str,
    threshold: i64,
) -> i64 {
    let std = standard_shipping_fee_with_threshold(cart_subtotal, city, threshold);
    match method.trim().to_ascii_lowercase().as_str() {
        "express" => std + EXPRESS_UPCHARGE,
        "economy" => {
            if std == 0 {
                0
            } else {
                std
            }
        }
        _ => std,
    }
}

/// Coins discount: 100 coins = ৳10 off, capped at `remaining`
/// (the total after coupons) AND at 50% of the goods subtotal
/// (`goods_subtotal`, before coupons) — the "up to half of the order
/// subtotal" promise in `help.js` / Eva / `routes::coins`. The 50%
/// cap is floored to whole taka (`goods_subtotal / 2`); a small
/// subtotal therefore caps below one full 10-taka step, and the
/// partial step is paid exactly (same as the `remaining` cap).
/// Returns the taka off and the coins spent.
/// Spend conversion follows the frontend checkout rule: the taka discount
/// × 10 coins (so a ৳35 discount spends 350 coins — the cap at the
/// remaining total is what breaks the 100-coin step, not the conversion).
/// `remaining` excludes shipping — coins never pay for delivery.
pub fn coins_discount(balance: i64, remaining: i64, goods_subtotal: i64) -> CoinsOutcome {
    if balance < COINS_PER_STEP || remaining <= 0 || goods_subtotal <= 0 {
        return CoinsOutcome {
            discount: 0,
            coins_spent: 0,
        };
    }
    let steps = balance / COINS_PER_STEP;
    let cap = remaining.min(goods_subtotal / 2);
    let discount = (steps * COINS_DISCOUNT_PER_STEP).min(cap);
    let coins_spent = discount * COINS_PER_STEP / COINS_DISCOUNT_PER_STEP;
    CoinsOutcome {
        discount,
        coins_spent,
    }
}

/// Grand total, floored at 0: subtotal − coupon discounts − coins + shipping.
pub fn grand_total(cart_subtotal: i64, discount_total: i64, coins: i64, shipping_fee: i64) -> i64 {
    (cart_subtotal - discount_total - coins + shipping_fee).max(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(product: &str, store: &str, total: i64) -> PricedLine {
        PricedLine {
            product_id: product.to_string(),
            store_id: store.to_string(),
            line_total: total,
        }
    }

    fn percent_coupon(code: &str, percent: i64) -> Coupon {
        Coupon {
            code: code.to_string(),
            kind: CouponKind::Percent,
            percent,
            off: 0,
            min_spend: 0,
            scope: CouponScope::Sitewide,
            max_discount: None,
            product_id: None,
            store_id: None,
            is_select: false,
        }
    }

    // --- effective_unit_price ---

    #[test]
    fn bundle_price_applies_at_threshold_only() {
        // s46: retail 553, bundle 2 × 499.
        assert_eq!(effective_unit_price(553, Some(2), Some(499), 1), 553);
        assert_eq!(effective_unit_price(553, Some(2), Some(499), 2), 499);
        assert_eq!(effective_unit_price(553, Some(2), Some(499), 5), 499);
    }

    #[test]
    fn no_bundle_means_retail() {
        assert_eq!(effective_unit_price(1000, None, None, 10), 1000);
        assert_eq!(effective_unit_price(1000, Some(3), None, 3), 1000);
        assert_eq!(effective_unit_price(1000, None, Some(800), 3), 1000);
    }

    // --- clamp_qty ---

    #[test]
    fn qty_clamp_respects_all_caps() {
        assert_eq!(clamp_qty(5, None, 100), 5);
        assert_eq!(clamp_qty(150, None, 1000), 99); // hard cap
        assert_eq!(clamp_qty(50, Some(1), 100), 1); // max-per-shopper (scan #7)
        assert_eq!(clamp_qty(50, Some(3), 2), 2); // stock
        assert_eq!(clamp_qty(5, None, 0), 0); // out of stock
        assert_eq!(clamp_qty(0, None, 10), 0);
        assert_eq!(clamp_qty(-3, None, 10), 0);
    }

    // --- coupons ---

    #[test]
    fn percent_coupon_scales_with_subtotal() {
        // Scan #4: 10% of 14,400 pays 1,440 — never a baked flat value.
        let c = percent_coupon("NOOK10", 10);
        let lines = vec![line("p1", "urban", 14_400)];
        assert_eq!(coupon_discount_for(&c, &lines, 14_400), 1_440);
        // And it scales with the eligible subtotal, not stays flat.
        let half = vec![line("p1", "urban", 7_200)];
        assert_eq!(coupon_discount_for(&c, &half, 7_200), 720);
    }

    #[test]
    fn percent_coupon_ignores_baked_flat_off() {
        let mut c = percent_coupon("XTRA10", 10);
        c.off = 720; // baked flat from the product's own price — must be ignored
        let lines = vec![line("p1", "urban", 14_400)];
        assert_eq!(coupon_discount_for(&c, &lines, 14_400), 1_440);
    }

    #[test]
    fn nook10_cap_500() {
        let mut c = percent_coupon("NOOK10", 10);
        c.max_discount = Some(500);
        let lines = vec![line("p1", "urban", 71_030)];
        assert_eq!(coupon_discount_for(&c, &lines, 71_030), 500);
        let small = vec![line("p1", "urban", 4_000)];
        assert_eq!(coupon_discount_for(&c, &small, 4_000), 400);
    }

    #[test]
    fn zero_max_discount_means_no_cap_l11() {
        // L11 P0: the seller form promises "Maximum discount (BDT,
        // 0 = no cap)" and sends max_discount: 0. A stored Some(0)
        // must pay the full percent — 10% of ৳1,050 is ৳105, not ৳0.
        let mut c = percent_coupon("STORE10", 10);
        c.scope = CouponScope::Store;
        c.store_id = Some("urban".into());
        c.max_discount = Some(0);
        let lines = vec![line("p1", "urban", 1_050)];
        assert_eq!(coupon_discount_for(&c, &lines, 1_050), 105);
        // Sitewide too: 10% of ৳14,400 pays ৳1,440 uncapped.
        let mut s = percent_coupon("WELCOME10", 10);
        s.max_discount = Some(0);
        let big = vec![line("p1", "urban", 14_400)];
        assert_eq!(coupon_discount_for(&s, &big, 14_400), 1_440);
        // A real positive cap still binds.
        s.max_discount = Some(500);
        assert_eq!(coupon_discount_for(&s, &big, 14_400), 500);
    }

    #[test]
    fn reject_reason_zero_discount_is_not_scope_l11() {
        // L11 P0 (f): a coupon that pays ৳0 on an IN-SCOPE cart must
        // never be blamed on scope. A 0% store coupon on its own
        // store's items gets the zero-discount reason, not the
        // "no item from that store" text.
        let mut zero = percent_coupon("ZERO10", 0);
        zero.scope = CouponScope::Store;
        zero.store_id = Some("urban".into());
        let in_scope = vec![line("p1", "urban", 1_050)];
        let b = apply_coupons(&[zero], &in_scope, 1_050);
        assert_eq!(b.discounts[0].amount, 0);
        assert!(!b.discounts[0].applies);
        let reason = b.discounts[0].reason.clone().unwrap();
        assert_eq!(reason, ZERO_DISCOUNT_REASON);
        assert!(
            !reason.contains("no item from that store"),
            "zero-discount reason must not name scope: {reason}"
        );
        // And a genuine scope failure still names scope.
        let mut scoped = percent_coupon("URBAN5", 5);
        scoped.scope = CouponScope::Store;
        scoped.store_id = Some("urban".into());
        let wrong_store = vec![line("p1", "forma", 5_000)];
        let b2 = apply_coupons(&[scoped], &wrong_store, 5_000);
        assert_eq!(b2.discounts[0].amount, 0);
        assert!(b2.discounts[0]
            .reason
            .clone()
            .unwrap()
            .contains("no item from that store"));
    }

    #[test]
    fn reject_reason_codes_are_stable_sbe3() {
        // Loop 1 Council (S-BE-3): every reject branch carries a
        // stable machine-readable code; the English text is unchanged.
        let mut store_c = percent_coupon("URBAN5", 5);
        store_c.scope = CouponScope::Store;
        store_c.store_id = Some("urban".into());
        let wrong_store = vec![line("p1", "forma", 5_000)];
        let (code, text) = coupon_reject_reason(&store_c, &wrong_store, 5_000);
        assert_eq!(code, CouponRejectReason::StoreNotInCart);
        assert_eq!(code.code(), "store_not_in_cart");
        assert_eq!(text, "doesn't apply to this cart (no item from that store)");

        let mut prod_c = percent_coupon("NOTE500", 5);
        prod_c.scope = CouponScope::Product;
        prod_c.product_id = Some("n05".into());
        let (code, text) = coupon_reject_reason(&prod_c, &wrong_store, 5_000);
        assert_eq!(code, CouponRejectReason::ProductNotInCart);
        assert_eq!(code.code(), "product_not_in_cart");
        assert_eq!(text, "doesn't apply to this cart (product not in cart)");

        let mut min_c = percent_coupon("BIG", 10);
        min_c.min_spend = 1_000;
        let small = vec![line("p1", "urban", 500)];
        let (code, text) = coupon_reject_reason(&min_c, &small, 500);
        assert_eq!(code, CouponRejectReason::MinNotMet);
        assert_eq!(code.code(), "min_not_met");
        assert_eq!(text, "requires an eligible subtotal of ৳1000");

        let zero = percent_coupon("ZERO", 0);
        let lines = vec![line("p1", "urban", 1_000)];
        let (code, text) = coupon_reject_reason(&zero, &lines, 1_000);
        assert_eq!(code, CouponRejectReason::ZeroDiscount);
        assert_eq!(code.code(), "zero_discount");
        assert_eq!(text, ZERO_DISCOUNT_REASON);

        // Sitewide on an empty cart.
        let site = percent_coupon("NOOK10", 10);
        let (code, text) = coupon_reject_reason(&site, &[], 0);
        assert_eq!(code, CouponRejectReason::NoEligibleItems);
        assert_eq!(code.code(), "no_eligible_items");
        assert_eq!(text, "doesn't apply to this cart");

        // Codes serialize to their snake_case wire values.
        assert_eq!(
            serde_json::to_string(&CouponRejectReason::Expired).unwrap(),
            "\"expired\""
        );
        assert_eq!(
            serde_json::to_string(&CouponRejectReason::AlreadyRedeemed).unwrap(),
            "\"already_redeemed\""
        );
    }

    #[test]
    fn flat_coupon_capped_at_eligible_subtotal() {
        let c = Coupon {
            code: "BIG500".into(),
            kind: CouponKind::Flat,
            percent: 0,
            off: 500,
            min_spend: 0,
            scope: CouponScope::Sitewide,
            max_discount: None,
            product_id: None,
            store_id: None,
            is_select: false,
        };
        let lines = vec![line("p1", "urban", 300)];
        assert_eq!(coupon_discount_for(&c, &lines, 300), 300);
        let big = vec![line("p1", "urban", 2_000)];
        assert_eq!(coupon_discount_for(&c, &big, 2_000), 500);
    }

    #[test]
    fn scope_rejection_product_and_store() {
        let mut product_c = Coupon {
            code: "SLEEP100".into(),
            kind: CouponKind::Flat,
            percent: 0,
            off: 100,
            min_spend: 0,
            scope: CouponScope::Product,
            max_discount: None,
            product_id: Some("s75".into()),
            store_id: None,
            is_select: false,
        };
        let wrong_product = vec![line("other", "urban", 5_000)];
        assert_eq!(coupon_discount_for(&product_c, &wrong_product, 5_000), 0);
        let right = vec![line("s75", "urban", 5_000)];
        assert_eq!(coupon_discount_for(&product_c, &right, 5_000), 100);

        let mut store_c = percent_coupon("URBAN5", 5);
        store_c.scope = CouponScope::Store;
        store_c.store_id = Some("urban".into());
        store_c.min_spend = 1_000;
        // Same product, different store: the store coupon must not apply.
        let wrong_store = vec![line("other", "forma", 5_000)];
        assert_eq!(coupon_discount_for(&store_c, &wrong_store, 5_000), 0);
        assert_eq!(coupon_discount_for(&store_c, &right, 5_000), 250);
        // min_spend is checked against the ELIGIBLE subtotal (same as the
        // validate endpoint), not the full cart: 900 of eligible urban
        // lines is below the 1,000 minimum even on a 5,000 cart.
        let small = vec![line("s75", "urban", 900)];
        assert_eq!(coupon_discount_for(&store_c, &small, 5_000), 0);
        product_c.min_spend = 0;
        assert_eq!(coupon_discount_for(&product_c, &right, 5_000), 100);
    }

    #[test]
    fn min_spend_uses_eligible_subtotal_not_full_cart() {
        // URBAN5 needs 1,000 of ELIGIBLE (urban) spend. Mixed cart totals
        // 5,500 — above the minimum — but only 500 of it is urban, so the
        // coupon pays 0. This is where the frontend (full-subtotal check)
        // and the backend validate endpoint disagree; checkout follows
        // validate.
        let mut c = percent_coupon("URBAN5", 5);
        c.scope = CouponScope::Store;
        c.store_id = Some("urban".into());
        c.min_spend = 1_000;
        let mixed = vec![line("p1", "urban", 500), line("p2", "forma", 5_000)];
        assert_eq!(coupon_discount_for(&c, &mixed, 5_500), 0);
        let enough = vec![line("p1", "urban", 1_000), line("p2", "forma", 5_000)];
        assert_eq!(coupon_discount_for(&c, &enough, 6_000), 50);
    }

    #[test]
    fn stacked_coupons_capped_at_subtotal_never_negative() {
        // Scan #2: 700 subtotal + NOTE500+DRILL500+BLOCKS300 used to total -540.
        let mk = |code: &str, off: i64| Coupon {
            code: code.into(),
            kind: CouponKind::Flat,
            percent: 0,
            off,
            min_spend: 0,
            scope: CouponScope::Sitewide,
            max_discount: None,
            product_id: None,
            store_id: None,
            is_select: false,
        };
        let coupons = vec![
            mk("NOTE500", 500),
            mk("DRILL500", 500),
            mk("BLOCKS300", 300),
        ];
        let lines = vec![line("p1", "urban", 700)];
        let b = apply_coupons(&coupons, &lines, 700);
        assert_eq!(b.total, 700);
        assert_eq!(b.discounts.iter().map(|d| d.amount).sum::<i64>(), 700);
        assert_eq!(grand_total(700, b.total, 0, 0), 0);
        assert_eq!(grand_total(700, b.total, 0, 60), 60);
    }

    #[test]
    fn percent_coupon_only_discounts_eligible_lines() {
        let mut c = percent_coupon("URBAN5", 5);
        c.scope = CouponScope::Store;
        c.store_id = Some("urban".into());
        let lines = vec![line("p1", "urban", 1_000), line("p2", "forma", 9_000)];
        // 5% of the 1,000 eligible, not of the 10,000 cart.
        assert_eq!(coupon_discount_for(&c, &lines, 10_000), 50);
    }

    // --- shipping ---

    #[test]
    fn free_shipping_threshold_boundary() {
        assert_eq!(standard_shipping_fee(1_499, "Dhaka"), 60);
        assert_eq!(standard_shipping_fee(1_500, "Dhaka"), 0);
        assert_eq!(standard_shipping_fee(1_499, "Chattogram"), 120);
        assert_eq!(standard_shipping_fee(1_500, "Chattogram"), 0);
        assert_eq!(standard_shipping_fee(10_000, "Khulna"), 0);
    }

    #[test]
    fn express_is_standard_plus_90_never_free() {
        assert_eq!(shipping_fee_for(1_499, "Dhaka", "express"), 150);
        assert_eq!(shipping_fee_for(1_500, "Dhaka", "express"), 90); // free Standard still +90
        assert_eq!(shipping_fee_for(1_499, "Sylhet", "express"), 210);
        assert_eq!(shipping_fee_for(5_000, "Sylhet", "express"), 90);
    }

    #[test]
    fn economy_free_when_standard_free_else_same_as_standard() {
        assert_eq!(shipping_fee_for(1_500, "Dhaka", "economy"), 0);
        assert_eq!(shipping_fee_for(1_499, "Dhaka", "economy"), 60);
        assert_eq!(shipping_fee_for(1_499, "Barishal", "economy"), 120);
    }

    #[test]
    fn shipping_method_case_and_city_case_insensitive() {
        assert_eq!(shipping_fee_for(100, "DHAKA", "Standard"), 60);
        assert_eq!(shipping_fee_for(100, " dhaka ", "EXPRESS"), 150);
        assert_eq!(shipping_fee_for(100, "Dhaka", "unknown"), 60);
    }

    // --- coins ---

    #[test]
    fn coins_100_equals_10_taka() {
        assert_eq!(
            coins_discount(100, 1_000, 1_000),
            CoinsOutcome {
                discount: 10,
                coins_spent: 100
            }
        );
        assert_eq!(
            coins_discount(250, 1_000, 1_000),
            CoinsOutcome {
                discount: 20,
                coins_spent: 200
            }
        );
        assert_eq!(
            coins_discount(99, 1_000, 1_000),
            CoinsOutcome {
                discount: 0,
                coins_spent: 0
            }
        );
        assert_eq!(
            coins_discount(0, 1_000, 1_000),
            CoinsOutcome {
                discount: 0,
                coins_spent: 0
            }
        );
    }

    #[test]
    fn coins_capped_at_remaining_total() {
        // 1,000 coins could pay 100, but only 35 remains after coupons:
        // discount is capped at 35 and spends 35 × 10 = 350 coins.
        assert_eq!(
            coins_discount(1_000, 35, 1_000),
            CoinsOutcome {
                discount: 35,
                coins_spent: 350
            }
        );
        assert_eq!(
            coins_discount(1_000, 0, 1_000),
            CoinsOutcome {
                discount: 0,
                coins_spent: 0
            }
        );
        // 50% of goods subtotal cap: a huge balance on a ৳1,000 order
        // pays at most ৳500, even though ৳1,000 remains after coupons.
        assert_eq!(
            coins_discount(100_000, 1_000, 1_000),
            CoinsOutcome {
                discount: 500,
                coins_spent: 5_000
            }
        );
        // The 50% cap binds before the remaining cap: ৳35 remains on a
        // ৳40 order, but half of 40 is 20.
        assert_eq!(
            coins_discount(1_000, 35, 40),
            CoinsOutcome {
                discount: 20,
                coins_spent: 200
            }
        );
        // Odd subtotal floors the cap: half of ৳35 is ৳17.
        assert_eq!(
            coins_discount(1_000, 35, 35),
            CoinsOutcome {
                discount: 17,
                coins_spent: 170
            }
        );
    }

    #[test]
    fn totals_never_negative() {
        assert_eq!(grand_total(100, 500, 500, 0), 0);
        assert_eq!(grand_total(0, 0, 0, 0), 0);
        assert_eq!(grand_total(1_000, 200, 50, 60), 810);
    }

    #[test]
    fn subtotal_sums_effective_lines() {
        let lines = vec![line("a", "urban", 998), line("b", "forma", 2_500)];
        assert_eq!(subtotal(&lines), 3_498);
        assert!(subtotal(&[]).eq(&0));
    }

    // --- 1+1+1 stacking (PK-E C-17, migration 007) ---

    fn stacking_coupon(code: &str, scope: CouponScope, is_select: bool) -> Coupon {
        Coupon {
            code: code.to_string(),
            kind: CouponKind::Flat,
            percent: 0,
            off: 100,
            min_spend: 0,
            scope,
            max_discount: None,
            product_id: None,
            store_id: None,
            is_select,
        }
    }

    #[test]
    fn stacking_one_platform_one_store_one_select_is_allowed() {
        let coupons = vec![
            stacking_coupon("NOOK10", CouponScope::Sitewide, false),
            stacking_coupon("URBAN5", CouponScope::Store, false),
            stacking_coupon("SELECT20", CouponScope::Sitewide, true),
        ];
        assert!(validate_stacking(&coupons).is_ok());
        assert_eq!(
            stacking_bucket(&coupons[2]),
            StackingBucket::Select,
            "a Select-flagged sitewide coupon stacks in the Select bucket"
        );
    }

    #[test]
    fn stacking_two_platform_coupons_rejected() {
        let coupons = vec![
            stacking_coupon("NOOK10", CouponScope::Sitewide, false),
            stacking_coupon("NOOK20", CouponScope::Sitewide, false),
        ];
        let err = validate_stacking(&coupons).unwrap_err();
        // L8-J1: the refusal is plain buyer language — no bucket name,
        // no coupon codes (the preview shows it verbatim).
        assert!(err.contains("same kind"), "{err}");
        assert!(!err.to_lowercase().contains("platform"), "{err}");
        assert!(!err.contains("NOOK10") && !err.contains("NOOK20"), "{err}");
    }

    #[test]
    fn stacking_two_store_coupons_rejected() {
        let coupons = vec![
            stacking_coupon("URBAN5", CouponScope::Store, false),
            stacking_coupon("FORMA8", CouponScope::Store, false),
        ];
        let err = validate_stacking(&coupons).unwrap_err();
        assert!(err.contains("same kind"), "{err}");
        assert!(!err.to_lowercase().contains("store"), "{err}");
        assert!(!err.contains("URBAN5") && !err.contains("FORMA8"), "{err}");
    }

    #[test]
    fn stacking_rejection_names_no_bucket_and_no_codes() {
        // L8-J1 regression: two same-bucket store coupons (the L8ASTK01
        // + L8ASTK02 case) must not leak the bucket name or either code
        // into the reason the buyer sees.
        let coupons = vec![
            stacking_coupon("L8J1ST01", CouponScope::Store, false),
            stacking_coupon("L8J1ST02", CouponScope::Store, false),
        ];
        let err = validate_stacking(&coupons).unwrap_err();
        let lower = err.to_lowercase();
        for forbidden in ["platform", "store", "select", "l8j1st01", "l8j1st02"] {
            assert!(
                !lower.contains(forbidden),
                "reason leaks {forbidden}: {err}"
            );
        }
        assert!(err.contains("same kind"), "{err}");
    }

    #[test]
    fn stacking_product_coupon_occupies_select_bucket() {
        // A product-scope coupon is a targeted coupon: it shares the
        // Select slot with a Select-flagged coupon.
        let mut product = stacking_coupon("NOTE500", CouponScope::Product, false);
        product.product_id = Some("n05".into());
        assert_eq!(stacking_bucket(&product), StackingBucket::Select);
        let coupons = vec![
            product,
            stacking_coupon("SELECT20", CouponScope::Sitewide, true),
        ];
        // Same Select slot: rejected, in plain buyer language (L8-J1 —
        // no bucket name, no codes).
        let err = validate_stacking(&coupons).unwrap_err();
        assert!(err.contains("same kind"), "{err}");
        assert!(!err.to_lowercase().contains("select"), "{err}");
        // But one product coupon + platform + store is fine.
        let mut product2 = stacking_coupon("NOTE500", CouponScope::Product, false);
        product2.product_id = Some("n05".into());
        let ok = vec![
            stacking_coupon("NOOK10", CouponScope::Sitewide, false),
            stacking_coupon("URBAN5", CouponScope::Store, false),
            product2,
        ];
        assert!(validate_stacking(&ok).is_ok());
    }
}
