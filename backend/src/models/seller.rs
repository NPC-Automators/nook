//! Seller API types + pure validation / money helpers.
//!
//! Money is INTEGER BDT taka. Marketplace fee is 5% of an order total
//! (integer division, truncated: `total * 5 / 100`).
//!
//! This module holds no handlers and no SQL — see `crate::routes::seller`.

use serde::{Deserialize, Serialize};

use crate::error::ApiError;

/// 5% marketplace fee on an order total (integer taka, truncated).
pub fn fee_for(total: i64) -> i64 {
    total * 5 / 100
}

/// Net amount the seller keeps from a completed order total,
/// after the 5% fee and any refund already recorded on the order.
pub fn net_for(total: i64, refund_total: i64) -> i64 {
    total - fee_for(total) - refund_total
}

/// Low-stock threshold (SELLER-SPEC §7 default).
pub const LOW_STOCK_THRESHOLD: i64 = 5;

/// Order statuses a seller may move an order through.
/// `placed → confirmed → shipped → delivered → completed`;
/// `cancelled` any time before `delivered`.
pub fn allowed_transition(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("placed", "confirmed")
            | ("placed", "cancelled")
            | ("confirmed", "shipped")
            | ("confirmed", "cancelled")
            | ("shipped", "delivered")
            | ("shipped", "cancelled")
            | ("delivered", "completed")
    )
}

pub const ORDER_STATUSES: [&str; 6] = [
    "placed",
    "confirmed",
    "shipped",
    "delivered",
    "completed",
    "cancelled",
];

/// Lowercase, hyphenate, collapse runs of non-alphanumerics, trim hyphens.
pub fn slugify(name: &str) -> String {
    let mut out = String::new();
    let mut last_dash = true; // trims leading hyphens
    for ch in name.to_lowercase().chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch);
            last_dash = false;
        } else if !last_dash {
            out.push('-');
            last_dash = true;
        }
    }
    while out.ends_with('-') {
        out.pop();
    }
    out
}

pub fn valid_slug(slug: &str) -> bool {
    !slug.is_empty()
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.contains("--")
}

/// BD mobile: `01XXXXXXXXX`, 11 digits, third digit 3–9 (SELLER-SPEC §24).
pub fn valid_bd_phone(phone: &str) -> bool {
    let b = phone.as_bytes();
    b.len() == 11
        && b[0] == b'0'
        && b[1] == b'1'
        && (b'3'..=b'9').contains(&b[2])
        && b[3..].iter().all(|c| c.is_ascii_digit())
}

pub fn valid_email(email: &str) -> bool {
    if email.len() < 5 || email.contains(' ') || email.matches('@').count() != 1 {
        return false;
    }
    let mut parts = email.splitn(2, '@');
    let local = parts.next().unwrap_or("");
    let domain = parts.next().unwrap_or("");
    !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

/// Promo code: 3–20 chars, A–Z 0–9 `-` (SELLER-SPEC §24 `normalizePromoCode`).
pub fn valid_coupon_code(code: &str) -> bool {
    (3..=20).contains(&code.len())
        && code
            .chars()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '-')
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct RegisterAccount {
    pub name: String,
    pub email: String,
    pub password: String,
    #[serde(default)]
    pub phone: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RegisterStore {
    pub name: String,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RegisterPayout {
    pub method: String,
    #[serde(default)]
    pub account: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct RegisterRequest {
    pub account: RegisterAccount,
    pub store_type: String,
    pub agreement_accepted: bool,
    pub store: RegisterStore,
    pub payout: RegisterPayout,
}

/// Validate a registration request (all 5 steps, server-side).
/// Returns the resolved slug on success.
pub fn validate_register(req: &RegisterRequest) -> Result<String, ApiError> {
    if req.account.name.trim().is_empty() {
        return Err(ApiError::BadRequest("account name is required".into()));
    }
    if !valid_email(&req.account.email) {
        return Err(ApiError::BadRequest("account email is invalid".into()));
    }
    if req.account.password.len() < 8 {
        return Err(ApiError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }
    if let Some(phone) = &req.account.phone {
        if !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    if req.store_type != "direct" && req.store_type != "marketplace" {
        return Err(ApiError::BadRequest(
            "store_type must be 'direct' or 'marketplace'".into(),
        ));
    }
    if !req.agreement_accepted {
        return Err(ApiError::BadRequest(
            "you must accept the Seller Terms (agreement_accepted must be true)".into(),
        ));
    }
    let name = req.store.name.trim();
    if name.len() < 3 || name.len() > 40 {
        return Err(ApiError::BadRequest(
            "store name must be 3–40 characters".into(),
        ));
    }
    let slug = match &req.store.slug {
        Some(s) if !s.trim().is_empty() => s.trim().to_lowercase(),
        _ => slugify(name),
    };
    if !valid_slug(&slug) {
        return Err(ApiError::BadRequest(
            "store slug must be lowercase letters, digits and hyphens only".into(),
        ));
    }
    if let Some(phone) = &req.store.phone {
        if !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "store phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    if req.payout.method.trim().is_empty() {
        return Err(ApiError::BadRequest("payout method is required".into()));
    }
    if !matches!(
        req.payout.method.as_str(),
        "bKash" | "Nagad" | "Bank transfer" | "bank"
    ) {
        return Err(ApiError::BadRequest(
            "payout method must be bKash, Nagad or Bank transfer".into(),
        ));
    }
    match &req.payout.account {
        Some(a) if !a.trim().is_empty() => {}
        _ => {
            return Err(ApiError::BadRequest(
                "payout account is required (mobile number or bank account)".into(),
            ));
        }
    }
    Ok(slug)
}

#[derive(Debug, Clone, Serialize)]
pub struct UserView {
    pub id: String,
    pub email: String,
    pub name: String,
    pub role: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoreView {
    pub id: String,
    pub owner_user_id: Option<String>,
    pub name: String,
    pub slug: String,
    #[serde(rename = "type")]
    pub store_type: String,
    pub description: Option<String>,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub payout_method: Option<String>,
    pub payout_account: Option<String>,
    pub status: String,
    pub rating: Option<f64>,
    pub followers: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RegisterResponse {
    pub user: UserView,
    pub store: StoreView,
    pub token: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DraftRequest {
    pub step: u8,
    pub email: String,
    #[serde(default)]
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct DraftResponse {
    pub email: String,
    pub step: u8,
    pub data: serde_json::Value,
    pub updated_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateStoreRequest {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub phone: Option<String>,
    #[serde(default)]
    pub address: Option<String>,
    /// Slug is immutable after creation — supplying one is a 400.
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub payout_method: Option<String>,
    #[serde(default)]
    pub payout_account: Option<String>,
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct VariantInput {
    pub name: String,
    #[serde(default)]
    pub price_delta: Option<i64>,
    #[serde(default)]
    pub stock: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CouponInput {
    pub code: String,
    pub kind: String,
    #[serde(default)]
    pub percent: Option<i64>,
    #[serde(default)]
    pub off: Option<i64>,
    #[serde(default)]
    pub min_spend: Option<i64>,
    #[serde(default)]
    pub max_discount: Option<i64>,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateProductRequest {
    pub category: String,
    #[serde(default)]
    pub sub: Option<String>,
    pub name: String,
    #[serde(default)]
    pub description: Option<String>,
    pub price: i64,
    #[serde(default)]
    pub original: Option<i64>,
    #[serde(default)]
    pub discount: Option<i64>,
    #[serde(default)]
    pub stock: Option<i64>,
    #[serde(default)]
    pub brand: Option<String>,
    #[serde(default)]
    pub choice: Option<bool>,
    #[serde(default)]
    pub free_shipping: Option<bool>,
    #[serde(default)]
    pub max_per_shopper: Option<i64>,
    #[serde(default)]
    pub attributes: Option<serde_json::Value>,
    #[serde(default)]
    pub variants: Option<Vec<VariantInput>>,
    #[serde(default)]
    pub images: Option<Vec<String>>,
    #[serde(default)]
    pub coupon: Option<CouponInput>,
    /// "active" (default) or "draft".
    #[serde(default)]
    pub status: Option<String>,
}

pub fn validate_product(req: &CreateProductRequest) -> Result<(), ApiError> {
    if req.name.trim().is_empty() || req.name.len() > 120 {
        return Err(ApiError::BadRequest(
            "product name is required (max 120 characters)".into(),
        ));
    }
    if req.category.trim().is_empty() {
        return Err(ApiError::BadRequest("category is required".into()));
    }
    if !(1..=1_000_000).contains(&req.price) {
        return Err(ApiError::BadRequest(
            "price must be between 1 and 1,000,000 BDT".into(),
        ));
    }
    if let Some(original) = req.original {
        if original < 0 {
            return Err(ApiError::BadRequest("original price must be >= 0".into()));
        }
    }
    if let Some(d) = req.discount {
        if !(0..=100).contains(&d) {
            return Err(ApiError::BadRequest("discount must be 0–100".into()));
        }
    }
    if let Some(stock) = req.stock {
        if !(0..=999_999).contains(&stock) {
            return Err(ApiError::BadRequest("stock must be 0–999,999".into()));
        }
    }
    if let Some(status) = &req.status {
        if status != "active" && status != "draft" {
            return Err(ApiError::BadRequest(
                "status must be 'active' or 'draft'".into(),
            ));
        }
    }
    if let Some(variants) = &req.variants {
        if variants.len() > 20 {
            return Err(ApiError::BadRequest("at most 20 variants".into()));
        }
        for v in variants {
            if v.name.trim().is_empty() {
                return Err(ApiError::BadRequest("variant name is required".into()));
            }
            if let Some(s) = v.stock {
                if s < 0 {
                    return Err(ApiError::BadRequest("variant stock must be >= 0".into()));
                }
            }
        }
    }
    if let Some(c) = &req.coupon {
        validate_coupon_input(c, None)?;
    }
    Ok(())
}

/// Validate a seller coupon payload. `product_id` is the owning product
/// when scope is `product` (checked for ownership by the handler).
/// Percent coupons must carry `off == 0` (scan §1 bug #4); flat coupons
/// must carry `off > 0` and `percent == 0`.
pub fn validate_coupon_input(c: &CouponInput, _product_id: Option<&str>) -> Result<(), ApiError> {
    let code = c.code.trim().to_uppercase();
    if !valid_coupon_code(&code) {
        return Err(ApiError::BadRequest(
            "coupon code must be 3–20 chars, A–Z 0–9 and hyphens only".into(),
        ));
    }
    match c.kind.as_str() {
        "percent" => {
            let p = c.percent.unwrap_or(0);
            if !(1..=100).contains(&p) {
                return Err(ApiError::BadRequest(
                    "percent coupon needs percent 1–100".into(),
                ));
            }
            if c.off.unwrap_or(0) != 0 {
                return Err(ApiError::BadRequest(
                    "percent coupons must have off = 0 (flat amount is ignored)".into(),
                ));
            }
        }
        "flat" => {
            if c.off.unwrap_or(0) <= 0 {
                return Err(ApiError::BadRequest("flat coupon needs off > 0".into()));
            }
            if c.percent.unwrap_or(0) != 0 {
                return Err(ApiError::BadRequest(
                    "flat coupons must have percent = 0".into(),
                ));
            }
        }
        _ => {
            return Err(ApiError::BadRequest(
                "coupon kind must be 'percent' or 'flat'".into(),
            ));
        }
    }
    if c.min_spend.unwrap_or(0) < 0 {
        return Err(ApiError::BadRequest("min_spend must be >= 0".into()));
    }
    Ok(())
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateProductRequest {
    #[serde(default)]
    pub category: Option<String>,
    #[serde(default)]
    pub sub: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub price: Option<i64>,
    #[serde(default)]
    pub original: Option<i64>,
    #[serde(default)]
    pub discount: Option<i64>,
    #[serde(default)]
    pub stock: Option<i64>,
    #[serde(default)]
    pub brand: Option<String>,
    #[serde(default)]
    pub choice: Option<bool>,
    #[serde(default)]
    pub free_shipping: Option<bool>,
    #[serde(default)]
    pub max_per_shopper: Option<i64>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub attributes: Option<serde_json::Value>,
    #[serde(default)]
    pub variants: Option<Vec<VariantInput>>,
    #[serde(default)]
    pub images: Option<Vec<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VariantView {
    pub id: String,
    pub name: String,
    pub price_delta: i64,
    pub stock: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProductRow {
    pub id: String,
    pub store_id: String,
    pub category: String,
    pub sub: Option<String>,
    pub name: String,
    pub price: i64,
    pub original: i64,
    pub discount: i64,
    pub stock: i64,
    pub brand: Option<String>,
    pub choice: bool,
    pub free_shipping: bool,
    pub status: String,
    pub sold: i64,
    pub rating: f64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct ProductDetail {
    #[serde(flatten)]
    pub row: ProductRow,
    pub description: String,
    pub max_per_shopper: Option<i64>,
    pub attributes: serde_json::Value,
    pub variants: Vec<VariantView>,
    pub images: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct BulkProductsRequest {
    pub products: Vec<CreateProductRequest>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BulkFailed {
    pub index: usize,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct BulkProductsResponse {
    pub created: Vec<ProductRow>,
    pub failed: Vec<BulkFailed>,
}

// ---------------------------------------------------------------------------
// Inventory / orders / disputes / finances / analytics / coupons
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateStockRequest {
    #[serde(default)]
    pub stock: Option<i64>,
    /// Convenience: update one variant's stock via the product endpoint.
    #[serde(default)]
    pub variant_id: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct InventoryRow {
    pub product_id: String,
    pub name: String,
    pub stock: i64,
    pub low_stock_threshold: i64,
    pub low_stock: bool,
    pub variants: Vec<VariantView>,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderRow {
    pub id: String,
    pub order_number: String,
    pub status: String,
    pub subtotal: i64,
    pub discount_total: i64,
    pub shipping_fee: i64,
    pub total: i64,
    pub refund_total: i64,
    pub recipient: Option<String>,
    pub city: Option<String>,
    pub payment_method: Option<String>,
    pub item_count: i64,
    pub placed_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderItemView {
    pub id: String,
    pub product_id: Option<String>,
    pub name: String,
    pub variant_name: Option<String>,
    pub unit_price: i64,
    pub qty: i64,
    pub line_total: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatusHistoryView {
    pub status: String,
    pub note: Option<String>,
    pub at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct OrderDetail {
    #[serde(flatten)]
    pub row: OrderRow,
    pub user_id: String,
    pub phone: Option<String>,
    pub address: Option<String>,
    pub shipping_method: String,
    pub items: Vec<OrderItemView>,
    pub history: Vec<StatusHistoryView>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateOrderStatusRequest {
    pub status: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub courier: Option<String>,
    #[serde(default)]
    pub tracking_number: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct DisputeRow {
    pub id: String,
    pub order_id: String,
    pub user_id: String,
    pub store_id: Option<String>,
    #[serde(rename = "type")]
    pub dispute_type: String,
    pub status: String,
    pub reason: String,
    pub seller_reply: Option<String>,
    pub resolution: Option<String>,
    pub resolution_note: Option<String>,
    pub refund_amount: Option<i64>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DisputeReplyRequest {
    pub message: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DisputeResolveRequest {
    pub resolution: String,
    #[serde(default)]
    pub note: Option<String>,
    #[serde(default)]
    pub refund_amount: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct FinanceOrderRow {
    pub order_id: String,
    pub order_number: String,
    pub total: i64,
    pub fee: i64,
    pub refunded: i64,
    pub net: i64,
    pub status: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct FinancesView {
    pub gross_revenue: i64,
    pub fee_5_percent: i64,
    pub net_revenue: i64,
    pub pending_payout: i64,
    pub available_balance: i64,
    pub pending_withdrawals: i64,
    pub per_order: Vec<FinanceOrderRow>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct WithdrawRequest {
    pub amount: i64,
    #[serde(default)]
    pub method: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct WithdrawalView {
    pub id: String,
    pub reference: String,
    pub store_id: String,
    pub amount: i64,
    pub method: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct DashboardView {
    pub total_products: i64,
    pub total_orders: i64,
    pub revenue: i64,
    pub pending_orders: i64,
    pub low_stock_count: i64,
    pub recent_orders: Vec<OrderRow>,
}

#[derive(Debug, Clone, Serialize)]
pub struct SalesDay {
    pub date: String,
    pub sales: i64,
    pub orders: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct TopProduct {
    pub product_id: Option<String>,
    pub name: String,
    pub qty: i64,
    pub revenue: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct StatusCount {
    pub status: String,
    pub count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct AnalyticsView {
    pub sales_by_day: Vec<SalesDay>,
    pub top_products: Vec<TopProduct>,
    pub orders_by_status: Vec<StatusCount>,
}

#[derive(Debug, Clone, Serialize)]
pub struct CouponView {
    pub id: String,
    pub product_id: Option<String>,
    pub store_id: Option<String>,
    pub code: String,
    pub kind: String,
    pub percent: i64,
    pub off: i64,
    pub min_spend: i64,
    pub scope: String,
    pub max_discount: Option<i64>,
    pub expires_at: Option<String>,
    pub active: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CreateCouponRequest {
    pub code: String,
    pub kind: String,
    #[serde(default)]
    pub percent: Option<i64>,
    #[serde(default)]
    pub off: Option<i64>,
    #[serde(default)]
    pub min_spend: Option<i64>,
    pub scope: String,
    #[serde(default)]
    pub product_id: Option<String>,
    #[serde(default)]
    pub max_discount: Option<i64>,
    #[serde(default)]
    pub expires_at: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fee_math() {
        assert_eq!(fee_for(1000), 50);
        assert_eq!(fee_for(0), 0);
        assert_eq!(fee_for(199), 9); // truncated 5%
        assert_eq!(fee_for(14_380), 719);
        assert_eq!(net_for(1000, 0), 950);
        assert_eq!(net_for(1000, 200), 750);
    }

    #[test]
    fn status_transitions() {
        assert!(allowed_transition("placed", "confirmed"));
        assert!(allowed_transition("placed", "cancelled"));
        assert!(allowed_transition("confirmed", "shipped"));
        assert!(allowed_transition("shipped", "delivered"));
        assert!(allowed_transition("shipped", "cancelled"));
        assert!(allowed_transition("delivered", "completed"));
        assert!(!allowed_transition("placed", "delivered"));
        assert!(!allowed_transition("placed", "shipped"));
        assert!(!allowed_transition("delivered", "cancelled"));
        assert!(!allowed_transition("completed", "cancelled"));
        assert!(!allowed_transition("cancelled", "confirmed"));
        assert!(!allowed_transition("completed", "completed"));
    }

    #[test]
    fn slugify_and_phone() {
        assert_eq!(slugify("Urban Thread Co."), "urban-thread-co");
        assert_eq!(slugify("  My  Store!! "), "my-store");
        assert!(valid_slug("urban-thread-co"));
        assert!(!valid_slug("Urban"));
        assert!(!valid_slug("-urban"));
        assert!(!valid_slug("ur--ban"));
        assert!(valid_bd_phone("01712345678"));
        assert!(valid_bd_phone("01398765432"));
        assert!(!valid_bd_phone("01212345678")); // third digit 2
        assert!(!valid_bd_phone("0171234567")); // 10 digits
        assert!(!valid_bd_phone("017123456789"));
        assert!(valid_email("seller@nook.test"));
        assert!(!valid_email("not-an-email"));
        assert!(!valid_email("a@b"));
    }

    #[test]
    fn register_validation_agreement_false_is_400() {
        let req = RegisterRequest {
            account: RegisterAccount {
                name: "Test Seller".into(),
                email: "t@nook.test".into(),
                password: "password123".into(),
                phone: Some("01712345678".into()),
            },
            store_type: "marketplace".into(),
            agreement_accepted: false,
            store: RegisterStore {
                name: "Test Store".into(),
                slug: None,
                description: None,
                phone: None,
                address: None,
            },
            payout: RegisterPayout {
                method: "bKash".into(),
                account: Some("01712345678".into()),
            },
        };
        let err = validate_register(&req).unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("accept"));
    }

    #[test]
    fn register_validation_ok_resolves_slug() {
        let mut req = RegisterRequest {
            account: RegisterAccount {
                name: "Test Seller".into(),
                email: "t@nook.test".into(),
                password: "password123".into(),
                phone: None,
            },
            store_type: "direct".into(),
            agreement_accepted: true,
            store: RegisterStore {
                name: "My Cool Store".into(),
                slug: None,
                description: None,
                phone: None,
                address: None,
            },
            payout: RegisterPayout {
                method: "Nagad".into(),
                account: Some("01812345678".into()),
            },
        };
        assert_eq!(validate_register(&req).unwrap(), "my-cool-store");
        req.store.slug = Some("Custom-Slug".into());
        assert_eq!(validate_register(&req).unwrap(), "custom-slug");
    }

    #[test]
    fn coupon_validation_percent_off_must_be_zero() {
        let bad = CouponInput {
            code: "SAVE10".into(),
            kind: "percent".into(),
            percent: Some(10),
            off: Some(720), // scan §1 bug #4 pattern
            min_spend: None,
            max_discount: None,
            expires_at: None,
        };
        assert!(validate_coupon_input(&bad, None).is_err());
        let good = CouponInput {
            off: Some(0),
            ..bad.clone()
        };
        assert!(validate_coupon_input(&good, None).is_ok());
        assert!(!valid_coupon_code("ab")); // too short
        assert!(!valid_coupon_code("save10")); // lowercase
        assert!(valid_coupon_code("WELCOME10"));
    }
}
