//! Seller API types + pure validation / money helpers.
//!
//! Money is INTEGER BDT taka. Fee policy (decided in round-2 fixes,
//! B4-03/B4-08 — user may overrule): the marketplace fee is 5% of the
//! GOODS total of an order, i.e. `subtotal − discount_total −
//! coins_discount`, EXCLUDING shipping. On a refund the fee reverses on
//! the refunded amount: `net = (goods − refund) − fee(goods − refund)`,
//! floored at 0 — so a fully-refunded order nets exactly 0, never
//! negative.
//!
//! This module holds no handlers and no SQL — see `crate::routes::seller`.

use chrono::{DateTime, NaiveDate, NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};

use crate::auth::validate_password;
use crate::error::ApiError;

/// 5% marketplace fee on a goods total (integer taka, truncated).
pub fn fee_for(total: i64) -> i64 {
    total * 5 / 100
}

/// Goods total of an order: subtotal minus coupon discounts minus the
/// coins discount. Shipping is NOT part of the fee base (B4-08).
pub fn goods_total(subtotal: i64, discount_total: i64, coins_discount: i64) -> i64 {
    (subtotal - discount_total - coins_discount).max(0)
}

/// Net amount the seller keeps from a completed order, after the 5% fee
/// (on the goods total excluding shipping) and any refund already
/// recorded on the order. The fee reverses on refunded amounts and the
/// result is floored at 0 (B4-03): a fully-refunded order nets 0.
/// `goods_total` here is the goods total, NOT the order total.
pub fn net_for(goods_total: i64, refund_total: i64) -> i64 {
    let remaining = (goods_total - refund_total).max(0);
    (remaining - fee_for(remaining)).max(0)
}

/// Low-stock threshold (SELLER-SPEC §7 default).
pub const LOW_STOCK_THRESHOLD: i64 = 5;

/// Order statuses a seller may move an order through.
/// `placed → confirmed → shipped → delivered → completed`;
/// `cancelled` from `placed` or `confirmed` only — never once shipped
/// (AliExpress rule: a shipped order can only be refunded/disputed).
pub fn allowed_transition(from: &str, to: &str) -> bool {
    matches!(
        (from, to),
        ("placed", "confirmed")
            | ("placed", "shipped")
            | ("placed", "cancelled")
            | ("confirmed", "shipped")
            | ("confirmed", "cancelled")
            | ("shipped", "delivered")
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

/// Normalise an e-mail for storage/lookup: trim + lowercase (B4-14).
/// The `LOWER(email)` unique index in migration 005 is the backstop.
pub fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

/// Payout methods accepted at registration and on store update /
/// withdrawal (B4-13). `bank` is the legacy alias for `Bank transfer`.
pub fn valid_payout_method(method: &str) -> bool {
    matches!(method, "bKash" | "Nagad" | "Bank transfer" | "bank")
}

/// Shared payout validation (registration whitelist, reused by
/// `PATCH /store` and withdrawals — B4-13). The account must be
/// non-empty; bKash/Nagad accounts must be a BD mobile number, a bank
/// account 10–17 digits.
pub fn validate_payout(method: &str, account: Option<&str>) -> Result<(), ApiError> {
    if method.trim().is_empty() {
        return Err(ApiError::BadRequest("payout method is required".into()));
    }
    if !valid_payout_method(method) {
        return Err(ApiError::BadRequest(
            "payout method must be bKash, Nagad or Bank transfer".into(),
        ));
    }
    let account = match account {
        Some(a) if !a.trim().is_empty() => a.trim(),
        _ => {
            return Err(ApiError::BadRequest(
                "payout account is required (mobile number or bank account)".into(),
            ));
        }
    };
    match method {
        "bKash" | "Nagad" => {
            if !valid_bd_phone(account) {
                return Err(ApiError::BadRequest(
                    "payout account for bKash/Nagad must be a BD mobile number (01XXXXXXXXX)"
                        .into(),
                ));
            }
        }
        _ => {
            let digits_only = account.chars().all(|c| c.is_ascii_digit());
            if !digits_only || !(10..=17).contains(&account.len()) {
                return Err(ApiError::BadRequest(
                    "bank payout account must be 10–17 digits".into(),
                ));
            }
        }
    }
    Ok(())
}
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

/// Slugs that must never be a store identity (full-scan 2026-12-18,
/// seller reg/KYC): platform routes/portals and impersonation bait.
/// A store slug IS `stores.id` and appears in public store URLs, so
/// `admin`/`api`/`nook`-style slugs are phishing/confusion surface.
pub const RESERVED_SLUGS: [&str; 32] = [
    "admin",
    "administrator",
    "api",
    "affiliate",
    "seller",
    "sellers",
    "buyer",
    "nook",
    "nook-market",
    "support",
    "help",
    "official",
    "system",
    "root",
    "login",
    "register",
    "account",
    "checkout",
    "cart",
    "orders",
    "store",
    "stores",
    "shop",
    "marketplace",
    "superdeals",
    "deals",
    "wholesale",
    "suppliers",
    "categories",
    "search",
    "product",
    "products",
];

pub fn valid_slug(slug: &str) -> bool {
    // 3–40 chars: the store name itself is capped at 40 chars, so a
    // longer explicit slug was unbounded identity/URL bloat; under 3
    // is squatting-grade. Existing stores keep their slug (immutable
    // after creation) — this only gates NEW registrations.
    (3..=40).contains(&slug.len())
        && slug
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
        && !slug.starts_with('-')
        && !slug.ends_with('-')
        && !slug.contains("--")
        && !RESERVED_SLUGS.contains(&slug)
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
    /// Step 1: seller's country (stored on the store; the `country`
    /// column itself came from migration 010).
    #[serde(default)]
    pub country: Option<String>,
    /// Step 1: 'Individual' or 'Business'.
    #[serde(default)]
    pub seller_type: Option<String>,
    /// Step 1, business sellers only.
    #[serde(default)]
    pub company_name: Option<String>,
    #[serde(default)]
    pub company_address: Option<String>,
    #[serde(default)]
    pub tax_number: Option<String>,
    /// Step 1, business sellers only: legal representative.
    #[serde(default)]
    pub rep_name: Option<String>,
    #[serde(default)]
    pub rep_id: Option<String>,
    /// Step 1: sells other brands and holds brand authorisation.
    #[serde(default)]
    pub brand_auth: Option<bool>,
    /// Step 2: 'Own brand' | 'Other brands' | 'Both'.
    #[serde(default)]
    pub brand_type: Option<String>,
    /// Step 2: category enrollment — no limit on department ids
    /// (user decision 2026-12-06).
    #[serde(default)]
    pub categories: Option<Vec<String>>,
}

/// Validate a registration request (all 5 steps, server-side).
/// Returns the resolved slug on success.
pub fn validate_register(req: &RegisterRequest) -> Result<String, ApiError> {
    validate_register_with_password(req, true)
}

/// Same validation, optionally skipping the password policy.
/// `require_password = false` is only for the signed-in upgrade path
/// (account-type model, 2026-12-10): the bearer token already proved
/// ownership of the existing account, no new password is set, and a
/// Google/Facebook-created account has no password to re-enter.
pub fn validate_register_with_password(
    req: &RegisterRequest,
    require_password: bool,
) -> Result<String, ApiError> {
    if req.account.name.trim().is_empty() {
        return Err(ApiError::BadRequest("account name is required".into()));
    }
    if !valid_email(&req.account.email) {
        return Err(ApiError::BadRequest("account email is invalid".into()));
    }
    // Same password policy as the buyer path (B1-09): 8–128 chars and
    // the common-password denylist — a seller "password123" must 400
    // exactly like a buyer one does.
    if require_password {
        validate_password(&req.account.password)?;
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
    // Full-scan 2026-12-06 (W23-M4): the cap is characters, not bytes —
    // a Bangla name is ~3 bytes/char, so the byte count capped Bangla
    // names at ~13 chars while the message promises 40.
    if name.chars().count() < 3 || name.chars().count() > 40 {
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
            "store slug must be 3–40 lowercase letters, digits and hyphens, \
             and not a reserved word (admin, api, nook, …)"
                .into(),
        ));
    }
    if let Some(phone) = &req.store.phone {
        if !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "store phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    validate_payout(&req.payout.method, req.payout.account.as_deref())?;
    validate_store_profile_fields(
        &req.country,
        &req.seller_type,
        &req.company_name,
        &req.company_address,
        &req.tax_number,
        &req.rep_name,
        &req.rep_id,
        &req.brand_type,
        &req.categories,
    )?;
    Ok(slug)
}

/// Validate the steps 1–2 registration profile fields (migration 011):
/// all optional, but a supplied value must be in shape — capped lengths,
/// known enums, no limit on enrolled categories (user decision 2026-12-06:
/// a seller may enroll in as many categories as they like). Shared by
/// [`validate_register`] and the `PATCH /store` handler so a seller can
/// correct these fields after registration under the same rules.
#[allow(clippy::too_many_arguments)]
pub fn validate_store_profile_fields(
    country: &Option<String>,
    seller_type: &Option<String>,
    company_name: &Option<String>,
    company_address: &Option<String>,
    tax_number: &Option<String>,
    rep_name: &Option<String>,
    rep_id: &Option<String>,
    brand_type: &Option<String>,
    categories: &Option<Vec<String>>,
) -> Result<(), ApiError> {
    let capped = |v: &Option<String>, max: usize, name: &str| -> Result<(), ApiError> {
        if let Some(s) = v {
            if s.chars().count() > max {
                return Err(ApiError::BadRequest(format!(
                    "{name} must be at most {max} characters"
                )));
            }
        }
        Ok(())
    };
    capped(country, 80, "country")?;
    if let Some(t) = seller_type {
        if t != "Individual" && t != "Business" {
            return Err(ApiError::BadRequest(
                "seller_type must be 'Individual' or 'Business'".into(),
            ));
        }
    }
    capped(company_name, 120, "company_name")?;
    capped(company_address, 200, "company_address")?;
    capped(tax_number, 40, "tax_number")?;
    capped(rep_name, 80, "rep_name")?;
    capped(rep_id, 40, "rep_id")?;
    if let Some(b) = brand_type {
        if b != "Own brand" && b != "Other brands" && b != "Both" {
            return Err(ApiError::BadRequest(
                "brand_type must be 'Own brand', 'Other brands' or 'Both'".into(),
            ));
        }
    }
    if let Some(cats) = categories {
        // No count limit on enrolment (user decision 2026-12-06): a seller
        // may enroll in as many categories as they like. Each entry must
        // still be a non-empty id.
        for c in cats {
            if c.trim().is_empty() || c.chars().count() > 80 {
                return Err(ApiError::BadRequest(
                    "category must be a non-empty id (max 80 characters)".into(),
                ));
            }
        }
    }
    Ok(())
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
    /// Year the business started: the explicit `stores.since` when the
    /// seller set one in their profile, else the year the store was
    /// created on Nook (`created_at`) — a real value, never invented
    /// (Council Loop 1, S-BE-4: the supplier directory showed "—" for
    /// every store because `since` was NULL for all of them).
    /// Computed in `store_view_from_row` (seller.rs).
    #[serde(default)]
    pub since: Option<i64>,
    /// Registration profile (migration 011, steps 1–2): all optional.
    pub country: Option<String>,
    pub seller_type: Option<String>,
    pub company_name: Option<String>,
    pub company_address: Option<String>,
    pub tax_number: Option<String>,
    pub rep_name: Option<String>,
    pub rep_id: Option<String>,
    pub brand_auth: bool,
    pub brand_type: Option<String>,
    pub categories: Vec<String>,
    /// Seller verification (KYC, migration 013): always present, defaults
    /// to `pending` for a store with no `seller_kyc` row.
    pub kyc: KycSummary,
}

#[derive(Debug, Clone, Serialize)]
pub struct RegisterResponse {
    pub user: UserView,
    pub store: StoreView,
    pub token: String,
    /// Fix-wave-2: whether the account's email is already verified.
    /// A brand-new password seller is NOT — KYC approval stays
    /// blocked until the emailed token is confirmed.
    pub email_verified: bool,
    /// True when a verification-token email was accepted by the
    /// mailer during this registration (false = already verified,
    /// cooldown, or mailer outage — resend from the session).
    pub email_verification_sent: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DraftRequest {
    pub step: u8,
    pub email: String,
    /// Per-draft secret (backend phase, F-01): minted by the backend on
    /// first save, required on every later read/write of this e-mail's
    /// draft. Absent on first save; wrong/missing afterwards → 404.
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub data: serde_json::Value,
}

#[derive(Debug, Clone, Serialize)]
pub struct DraftResponse {
    pub email: String,
    pub step: u8,
    pub data: serde_json::Value,
    pub updated_at: Option<String>,
    /// The draft's secret token, echoed back on a successful
    /// authenticated read/write so the (pre-registration) client can
    /// keep presenting it. Never returned to a caller who did not
    /// already present the right token (or mint the draft).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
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
    /// Registration profile fields (migration 011): a seller may correct
    /// these after registration; validated by the same rules as
    /// `validate_register`.
    #[serde(default)]
    pub country: Option<String>,
    #[serde(default)]
    pub seller_type: Option<String>,
    #[serde(default)]
    pub company_name: Option<String>,
    #[serde(default)]
    pub company_address: Option<String>,
    #[serde(default)]
    pub tax_number: Option<String>,
    #[serde(default)]
    pub rep_name: Option<String>,
    #[serde(default)]
    pub rep_id: Option<String>,
    #[serde(default)]
    pub brand_auth: Option<bool>,
    #[serde(default)]
    pub brand_type: Option<String>,
    #[serde(default)]
    pub categories: Option<Vec<String>>,
    /// Year the business started (seller profile "In business since").
    /// 2000..=current year; validated in `update_store` (seller.rs).
    /// Persisted to `stores.since`; until a seller sets one, the view
    /// derives the join year from `created_at` instead (Council Loop 1,
    /// S-BE-4).
    #[serde(default)]
    pub since: Option<i64>,
    /// Step-up proof for a payout-destination change (logical scan
    /// 2026-12-14, seller P1): required when `payout_method` /
    /// `payout_account` actually change and the account has a
    /// password. Never stored, never echoed.
    #[serde(default)]
    pub current_password: Option<String>,
}

// ---------------------------------------------------------------------------
// KYC — seller verification (migration 013, 2026-11-29)
// ---------------------------------------------------------------------------

/// KYC document kinds, in the exact strings stored in the DB.
pub const KYC_KINDS: [&str; 5] = [
    "nid_front",
    "nid_back",
    "owner_photo",
    "verification_video",
    "trade_license",
];

/// The five kinds that must all have a current document before a store
/// is `under_review`. `trade_license` is required for every seller in
/// v1 (an individual without one uploads their shop/store certificate
/// in the same slot).
pub const REQUIRED_KYC_KINDS: [&str; 5] = KYC_KINDS;

/// True when `kind` is one of the five KYC document kinds.
pub fn valid_kyc_kind(kind: &str) -> bool {
    KYC_KINDS.contains(&kind)
}

/// True when the kind is the verification video (mp4/webm, 50 MB cap);
/// every other kind is an image (jpg/png/webp, 5 MB cap).
pub fn kyc_kind_is_video(kind: &str) -> bool {
    kind == "verification_video"
}

/// KYC verification statuses (exact strings, do not rename).
pub const KYC_STATUS_PENDING: &str = "pending";
pub const KYC_STATUS_UNDER_REVIEW: &str = "under_review";
pub const KYC_STATUS_APPROVED: &str = "approved";
pub const KYC_STATUS_REJECTED: &str = "rejected";

/// Compact KYC status block embedded in `StoreView` (the seller
/// full-profile read): one call gives store + profile + KYC status.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KycSummary {
    pub status: String,
    pub rejection_reason: Option<String>,
    pub submitted_at: Option<String>,
    pub reviewed_at: Option<String>,
    /// Documents uploaded for this store (backend phase, audit P2-2):
    /// the same rows `GET /seller/kyc` returns, so one store read is
    /// enough for the seller dashboard. Empty when none uploaded yet.
    #[serde(default)]
    pub documents: Vec<KycDocumentView>,
}

impl Default for KycSummary {
    fn default() -> Self {
        Self {
            status: KYC_STATUS_PENDING.to_string(),
            rejection_reason: None,
            submitted_at: None,
            reviewed_at: None,
            documents: Vec::new(),
        }
    }
}

/// One KYC document row as returned to the owner/admin. Never includes
/// `file_path` or a URL: the file is retrievable only via the private
/// file endpoint. (Deserialize is derived because `KycSummary` embeds
/// a `Vec` of these and derives Deserialize.)
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct KycDocumentView {
    pub id: String,
    pub kind: String,
    pub file_name: String,
    pub content_type: String,
    pub size_bytes: i64,
    pub is_demo: bool,
    pub created_at: String,
}

/// Full KYC state for a store (`GET /api/v1/seller/kyc`).
#[derive(Debug, Clone, Serialize)]
pub struct KycView {
    pub store_id: String,
    pub status: String,
    pub rejection_reason: Option<String>,
    pub submitted_at: Option<String>,
    pub reviewed_at: Option<String>,
    pub reviewed_by: Option<String>,
    pub updated_at: Option<String>,
    pub documents: Vec<KycDocumentView>,
    pub missing_kinds: Vec<String>,
    /// True only when status is `rejected` and the document set is
    /// complete — the resubmit precondition.
    pub can_resubmit: bool,
}

/// Admin review decision body (`POST /admin/kyc/:store_id/review`).
#[derive(Debug, Clone, Deserialize)]
pub struct KycReviewRequest {
    pub decision: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// One verification record as returned by the admin list/detail
/// endpoints. No file bytes, no file paths.
#[derive(Debug, Clone, Serialize)]
pub struct AdminKycRecord {
    pub store_id: String,
    pub store_name: String,
    pub store_slug: String,
    pub owner_email: Option<String>,
    pub status: String,
    pub rejection_reason: Option<String>,
    pub submitted_at: Option<String>,
    pub reviewed_at: Option<String>,
    pub reviewed_by: Option<String>,
    pub documents: Vec<KycDocumentView>,
}

/// Admin list response (`GET /api/v1/seller/admin/kyc`).
#[derive(Debug, Clone, Serialize)]
pub struct AdminKycList {
    pub items: Vec<AdminKycRecord>,
    pub total: u64,
    pub page: u32,
    pub per_page: u32,
    pub total_pages: u64,
}

// ---------------------------------------------------------------------------
// Products
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default, Deserialize)]
pub struct VariantInput {
    /// Legacy display name. May be omitted when `options` is given
    /// (the name is then derived, e.g. "Color: Red / Size: XL").
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub price_delta: Option<i64>,
    #[serde(default)]
    pub stock: Option<i64>,
    // --- 058 variation-matrix fields ---
    #[serde(default)]
    pub sku: Option<String>,
    #[serde(default, alias = "image")]
    pub image_path: Option<String>,
    /// Option combination, e.g. {"Size":"XL","Color":"Red"}.
    #[serde(default)]
    pub options: Option<serde_json::Value>,
    #[serde(default)]
    pub weight_g: Option<i64>,
    /// Absolute variant price; when given it wins over
    /// `price_delta` (stored delta = price - product price).
    #[serde(default)]
    pub price: Option<i64>,
}

impl VariantInput {
    /// Display name: the supplied name, else derived from options.
    pub fn effective_name(&self) -> String {
        let name = self.name.trim();
        if !name.is_empty() {
            return name.to_string();
        }
        if let Some(serde_json::Value::Object(map)) = &self.options {
            let parts: Vec<String> = map
                .iter()
                .map(|(k, v)| {
                    format!(
                        "{k}: {}",
                        v.as_str()
                            .map(str::to_string)
                            .unwrap_or_else(|| v.to_string())
                    )
                })
                .collect();
            if !parts.is_empty() {
                return parts.join(" / ");
            }
        }
        String::new()
    }

    /// Stored price_delta for a product priced `product_price`.
    pub fn effective_delta(&self, product_price: i64) -> i64 {
        match self.price {
            Some(price) => price - product_price,
            None => self.price_delta.unwrap_or(0),
        }
    }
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
    /// Mark this coupon as Select / category-scoped (migration 007):
    /// it stacks in the Select bucket of the 1+1+1 rule.
    #[serde(default)]
    pub is_select: Option<bool>,
}

#[derive(Debug, Clone, Default, Deserialize)]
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
    /// "active" (publish intent; becomes pending_review while QC
    /// is on), "pending_review" (submit for QC) or "draft".
    #[serde(default)]
    pub status: Option<String>,
    // --- 058 product-upload gap-fix fields (all optional) ---
    /// Dynamic category-attribute values [{attribute_id|code, value}].
    #[serde(default)]
    pub attribute_values: Option<Vec<crate::product_ext::AttributeValueInput>>,
    #[serde(default)]
    pub seller_sku: Option<String>,
    #[serde(default)]
    pub slug: Option<String>,
    #[serde(default)]
    pub search_keywords: Option<String>,
    #[serde(default)]
    pub condition: Option<String>,
    #[serde(default)]
    pub model_number: Option<String>,
    #[serde(default)]
    pub origin_country: Option<String>,
    #[serde(default)]
    pub sale_start: Option<String>,
    #[serde(default)]
    pub sale_end: Option<String>,
    #[serde(default)]
    pub video_url: Option<String>,
    /// none | seller | brand | nook
    #[serde(default)]
    pub warranty_type: Option<String>,
    #[serde(default)]
    pub warranty_months: Option<i64>,
    #[serde(default)]
    pub warranty_policy: Option<String>,
    #[serde(default)]
    pub package_weight_g: Option<i64>,
    #[serde(default)]
    pub package_length_cm: Option<f64>,
    #[serde(default)]
    pub package_width_cm: Option<f64>,
    #[serde(default)]
    pub package_height_cm: Option<f64>,
    #[serde(default)]
    pub processing_days: Option<i64>,
    #[serde(default)]
    pub shipping_template_id: Option<String>,
}

/// A product image URL is safe to store and render: an `http(s)` URL,
/// a site-relative `/uploads/...` (or `/market-assets/...`) path, or a
/// `data:image/...` URL. Anything else — `javascript:`, `data:text/html`,
/// quotes/control characters that could break out of an HTML attribute —
/// is rejected (2026-11-29 audit, stored-XSS hardening).
pub fn valid_product_image_url(url: &str) -> bool {
    if url.is_empty() || url.chars().count() > 2048 {
        return false;
    }
    if url
        .chars()
        .any(|c| c.is_control() || c == '"' || c == '\'' || c == '<' || c == '>' || c == ' ')
    {
        return false;
    }
    let lower = url.to_ascii_lowercase();
    lower.starts_with("https://")
        || lower.starts_with("http://")
        || lower.starts_with("/uploads/")
        || lower.starts_with("/market-assets/")
        // Backend phase, F-02: only raster `data:` images, with the
        // `;`/`,` separator required so `data:image/pngfoo` cannot
        // slip through. `svg+xml` is excluded — a base64 SVG passes
        // the character rules above and is inert inside `<img>`, but
        // becomes a stored-XSS vector the moment any consumer renders
        // it as a document.
        || ["png", "jpeg", "webp", "gif"].iter().any(|kind| {
            lower.starts_with(&format!("data:image/{kind};"))
                || lower.starts_with(&format!("data:image/{kind},"))
        })
}

/// Prohibited listing content gate (full-scan 2026-12-18 P1 #15):
/// adult / counterfeit / illegal-drug terms in the listing text
/// itself, EN + BN. Category removal alone never stopped a
/// KYC-approved seller publishing e.g. a "replica" watch or an
/// adult toy under a general category. This is a publish gate
/// (see `validate_product`): drafts may hold the text while the
/// seller fixes it, `active` may not.
///
/// Matching is deliberately narrow to avoid false positives on
/// legitimate listings: EN terms match whole tokens / phrases
/// after punctuation is folded to spaces ("fake nails", "sexy
/// dress", "toy pistol", "photocopy paper" all pass; "first
/// copy", "sex toy", "replica" do not). BN terms match as
/// substrings (Bangla has no reliable word-boundary folding here).
const PROHIBITED_PHRASES: [&str; 14] = [
    "sex toy",
    "adult toy",
    "first copy",
    "master copy",
    "super copy",
    "1 1 copy",
    "fake brand",
    "counterfeit",
    "replica",
    "porn",
    "pornographic",
    "erotic toy",
    "yaba",
    "heroin",
];
const PROHIBITED_TOKENS: [&str; 12] = [
    "porno",
    "vibrator",
    "dildo",
    "cocaine",
    "methamphetamine",
    "ganja",
    "firearm",
    "ammunition",
    "xxx",
    "sexdoll",
    // Concatenated spellings of the two-word phrases above.
    "sextoy",
    "adulttoy",
];

/// Conservative English plural stem for the prohibited gate
/// (fix-wave-2): "replicas"→"replica", "copies"→"copy",
/// "toys"→"toy", "vibrators"→"vibrator". Only a trailing plural
/// marker is folded — substrings never match, so "sexy" /
/// "photocopy" / "glass" still pass. Words ending in "ss"/"us"
/// are not plurals here ("business", "status" stay whole).
fn prohibited_stem(token: &str) -> String {
    if token.len() > 4 && token.ends_with("ies") {
        return format!("{}y", &token[..token.len() - 3]);
    }
    if token.len() > 3 && token.ends_with('s') && !token.ends_with("ss") && !token.ends_with("us") {
        return token[..token.len() - 1].to_string();
    }
    token.to_string()
}
const PROHIBITED_BN: [&str; 10] = [
    "যৌন খেলনা",
    "পর্ন",
    "নকল ব্র্যান্ড",
    "রেপ্লিকা",
    "ইয়াবা",
    "হেরোইন",
    "গাঁজা",
    "কোকেন",
    "সেক্স টয়",
    "অশ্লীল",
];

/// First prohibited term found in `text`, if any.
pub fn prohibited_listing_term(text: &str) -> Option<&'static str> {
    let lower = text.to_lowercase();
    for term in PROHIBITED_BN {
        if lower.contains(term) {
            return Some(term);
        }
    }
    // Fold every non-alphanumeric char to a space so "first-copy",
    // "first_copy" and "first copy" are one phrase, and token
    // matching cannot be dodged (or triggered) by punctuation.
    let folded: String = lower
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { ' ' })
        .collect();
    // Fix-wave-2: stem plurals before matching, so "replicas",
    // "sex toys", "adult toys", "first copies" cannot dodge the
    // singular phrase/token lists.
    let mut joined = folded
        .split_whitespace()
        .map(prohibited_stem)
        .collect::<Vec<_>>()
        .join(" ");
    // Negations are authenticity claims, not counterfeit offers:
    // "replica-free", "not a replica" must not trip the gate.
    for negation in ["replica free", "not a replica", "not replica", "no replica"] {
        joined = joined.replace(negation, " ");
    }
    let padded = format!(" {joined} ");
    for phrase in PROHIBITED_PHRASES {
        if padded.contains(&format!(" {phrase} ")) {
            return Some(phrase);
        }
    }
    for token in PROHIBITED_TOKENS {
        if padded.contains(&format!(" {token} ")) {
            return Some(token);
        }
    }
    None
}

/// Instant was-price allowance (full-scan 2026-12-18 P1 #14): with
/// no price history a seller may claim at most 50% off
/// (`original <= 2 * price`) — enough for a launch/MRP sale, not
/// enough to fabricate a 90%-off SuperDeals badge. A deeper
/// was-price must be a price the product actually carried before:
/// `sustained_price` is the highest price in
/// `product_price_history` at least 7 days old (routes/seller.rs
/// queries it; migration 054 seeds existing products from
/// `created_at`, so live listings are grandfathered).
pub const MAX_INSTANT_ORIGINAL_RATIO: i64 = 2;

pub fn was_price_allowed(price: i64, original: i64, sustained_price: Option<i64>) -> bool {
    let cap = price
        .saturating_mul(MAX_INSTANT_ORIGINAL_RATIO)
        .max(sustained_price.unwrap_or(0));
    original <= cap
}

pub fn validate_product(req: &CreateProductRequest) -> Result<(), ApiError> {
    // Full-scan 2026-12-06 (W23-M4): the cap is characters, not bytes —
    // sibling caps in this file already count chars.
    if req.name.trim().is_empty() || req.name.chars().count() > 120 {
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
        // Logical scan 2026-12-14 (seller P1): `original` was
        // unbounded, so `(original - price) * 100` overflowed i64
        // (panic in debug, wrapped discount in release) and a
        // 14x "was" price advertised a fake 92% off. The was-price
        // now shares the platform price ceiling and the implied
        // discount is capped at 90% (original <= 10x price); the
        // arithmetic below is i128 regardless, so no input can
        // overflow it.
        if !(req.price..=1_000_000).contains(&original) {
            return Err(ApiError::BadRequest(
                "original price must be between price and 1,000,000 BDT".into(),
            ));
        }
        if original > req.price.saturating_mul(10) {
            return Err(ApiError::BadRequest(
                "original price must not imply a discount over 90%".into(),
            ));
        }
        if let Some(d) = req.discount {
            if !(0..=100).contains(&d) {
                return Err(ApiError::BadRequest("discount must be 0–100".into()));
            }
            // B4-15: a supplied discount must agree with price/original
            // (within 1 point for integer-division rounding).
            let expected = if original > req.price {
                ((original - req.price) as i128 * 100 / original as i128) as i64
            } else {
                0
            };
            if (d - expected).abs() > 1 {
                return Err(ApiError::BadRequest(format!(
                    "discount {d}% disagrees with price/original (implies {expected}%)"
                )));
            }
        }
    } else if let Some(d) = req.discount {
        // A discount with no original price is unverifiable — the
        // insert path stored original = price next to e.g. 90%,
        // a fake 90%-off badge. Only 0 is meaningful without one.
        if d != 0 {
            return Err(ApiError::BadRequest(
                "discount requires an original price".into(),
            ));
        }
    }
    if let Some(stock) = req.stock {
        if !(0..=999_999).contains(&stock) {
            return Err(ApiError::BadRequest("stock must be 0–999,999".into()));
        }
    }
    if let Some(m) = req.max_per_shopper {
        if !(1..=99).contains(&m) {
            return Err(ApiError::BadRequest("max_per_shopper must be 1–99".into()));
        }
    }
    if let Some(status) = &req.status {
        if !matches!(status.as_str(), "active" | "draft" | "pending_review") {
            return Err(ApiError::BadRequest(
                "status must be 'active', 'pending_review' or 'draft'".into(),
            ));
        }
    }
    // P1 #15 prohibited-content gate: publishing (`active`) is
    // blocked when name/description/brand carries adult,
    // counterfeit or illegal-drug terms (EN+BN). Drafts pass so a
    // seller can save and fix the listing; every publish path
    // (create/bulk/update) funnels the EFFECTIVE status through
    // this validation, so omitting `status` cannot dodge it.
    if matches!(
        req.status.as_deref(),
        Some("active") | Some("pending_review")
    ) {
        // Fix-wave-2: attribute keys/values and variant names are
        // listing text too — a clean title with a "replicas"
        // attribute or a "sex toys" variant must not publish.
        fn collect_strings(value: &serde_json::Value, out: &mut Vec<String>) {
            match value {
                serde_json::Value::String(s) => out.push(s.clone()),
                serde_json::Value::Array(rows) => {
                    for row in rows {
                        collect_strings(row, out);
                    }
                }
                serde_json::Value::Object(map) => {
                    for (k, v) in map {
                        out.push(k.clone());
                        collect_strings(v, out);
                    }
                }
                _ => {}
            }
        }
        let mut extra: Vec<String> = Vec::new();
        if let Some(attrs) = &req.attributes {
            collect_strings(attrs, &mut extra);
        }
        if let Some(variants) = &req.variants {
            extra.extend(variants.iter().map(|v| v.effective_name()));
        }
        let haystack = format!(
            "{} {} {} {}",
            req.name,
            req.description.as_deref().unwrap_or(""),
            req.brand.as_deref().unwrap_or(""),
            extra.join(" ")
        );
        if let Some(term) = prohibited_listing_term(&haystack) {
            return Err(ApiError::BadRequest(format!(
                "listing contains prohibited content ('{term}'); \
                 adult, counterfeit and illegal items cannot be published on Nook"
            )));
        }
        // Seller attack-test 2026-12-29: chat blocks phone/WhatsApp/
        // bKash-advance leakage, but listing text never passed the
        // detector — a permanent public leakage billboard.
        if crate::chat_detect::analyze(&haystack, &[]).score >= 60 {
            return Err(ApiError::BadRequest(
                "listing cannot contain phone numbers or contact links; \
                 buyers must order through Nook"
                    .into(),
            ));
        }
    }
    // 2026-11-29 audit: description/brand/images/attributes were
    // unbounded and image URLs were any string — a seller could store
    // megabytes of text, or a `javascript:` / quote-breaking URL that
    // the frontend renders into an <img src="..."> attribute (stored
    // XSS via attribute breakout). Cap sizes and allow only safe URLs.
    if let Some(d) = &req.description {
        if d.chars().count() > 10_000 {
            return Err(ApiError::BadRequest(
                "description must be at most 10000 characters".into(),
            ));
        }
    }
    if let Some(b) = &req.brand {
        if b.chars().count() > 80 {
            return Err(ApiError::BadRequest(
                "brand must be at most 80 characters".into(),
            ));
        }
    }
    if let Some(images) = &req.images {
        if images.len() > 10 {
            return Err(ApiError::BadRequest("at most 10 images".into()));
        }
        for url in images {
            if !valid_product_image_url(url) {
                return Err(ApiError::BadRequest(
                    "image URL must be an http(s) URL or a site-relative /uploads/ path (max 2048 chars)".into(),
                ));
            }
        }
    }
    if let Some(attrs) = &req.attributes {
        // Seller Center highlight (2026-12-18): specs were silently
        // truncated — non-string values and malformed array rows
        // were dropped by `insert_attributes` with a 200, so the
        // seller's saved specs differed from what they submitted.
        // Anything that cannot be stored verbatim is now a 400.
        let check_pair = |k: &str, v: &serde_json::Value| -> Result<(), ApiError> {
            if k.trim().is_empty() || k.chars().count() > 64 {
                return Err(ApiError::BadRequest(
                    "attribute name is required (max 64 characters)".into(),
                ));
            }
            match v.as_str() {
                Some(s) if s.chars().count() <= 500 => Ok(()),
                Some(_) => Err(ApiError::BadRequest(
                    "attribute value must be at most 500 characters".into(),
                )),
                None => Err(ApiError::BadRequest(format!(
                    "attribute '{k}' value must be text"
                ))),
            }
        };
        let mut seen_keys: Vec<String> = Vec::new();
        match attrs {
            serde_json::Value::Object(map) => {
                if map.len() > 50 {
                    return Err(ApiError::BadRequest("at most 50 attributes".into()));
                }
                for (k, v) in map {
                    check_pair(k, v)?;
                    seen_keys.push(k.trim().to_lowercase());
                }
            }
            serde_json::Value::Array(rows) => {
                if rows.len() > 50 {
                    return Err(ApiError::BadRequest("at most 50 attributes".into()));
                }
                for item in rows {
                    let (Some(k), Some(v)) =
                        (item.get("key").and_then(|x| x.as_str()), item.get("value"))
                    else {
                        return Err(ApiError::BadRequest(
                            "each attribute must be {\"key\": \"…\", \"value\": \"…\"}".into(),
                        ));
                    };
                    check_pair(k, v)?;
                    let norm = k.trim().to_lowercase();
                    if seen_keys.contains(&norm) {
                        return Err(ApiError::BadRequest(format!("duplicate attribute '{k}'")));
                    }
                    seen_keys.push(norm);
                }
            }
            _ => {
                return Err(ApiError::BadRequest(
                    "attributes must be an object or a list of {key, value}".into(),
                ));
            }
        }
    }
    if let Some(variants) = &req.variants {
        if variants.len() > 100 {
            return Err(ApiError::BadRequest("at most 100 variants".into()));
        }
        let mut seen_variant_names: Vec<String> = Vec::new();
        let mut seen_variant_skus: Vec<String> = Vec::new();
        for v in variants {
            let eff_name = v.effective_name();
            if eff_name.is_empty() {
                return Err(ApiError::BadRequest(
                    "variant name or options is required".into(),
                ));
            }
            // Duplicate variant names make the update path's
            // name-matching ambiguous (one row silently wins).
            let norm = eff_name.to_lowercase();
            if seen_variant_names.contains(&norm) {
                return Err(ApiError::BadRequest(format!(
                    "duplicate variant name '{eff_name}'"
                )));
            }
            seen_variant_names.push(norm);
            if eff_name.chars().count() > 160 {
                return Err(ApiError::BadRequest(
                    "variant name must be at most 160 characters".into(),
                ));
            }
            if let Some(sku) = v.sku.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                if sku.chars().count() > 64 {
                    return Err(ApiError::BadRequest(
                        "variant sku must be at most 64 characters".into(),
                    ));
                }
                let norm_sku = sku.to_lowercase();
                if seen_variant_skus.contains(&norm_sku) {
                    return Err(ApiError::BadRequest(format!(
                        "duplicate variant sku '{sku}'"
                    )));
                }
                seen_variant_skus.push(norm_sku);
            }
            if let Some(img) = v
                .image_path
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if !valid_product_image_url(img) {
                    return Err(ApiError::BadRequest(
                        "variant image_path must be an http(s) URL or a site-relative /uploads/ path".into(),
                    ));
                }
            }
            if let Some(opts) = &v.options {
                let Some(map) = opts.as_object() else {
                    return Err(ApiError::BadRequest(
                        "variant options must be an object like {\"Size\": \"XL\"}".into(),
                    ));
                };
                if map.len() > 5 {
                    return Err(ApiError::BadRequest(
                        "variant options may have at most 5 option groups".into(),
                    ));
                }
                for (k, val) in map {
                    if k.trim().is_empty() || k.chars().count() > 40 {
                        return Err(ApiError::BadRequest(
                            "variant option name must be 1-40 characters".into(),
                        ));
                    }
                    match val.as_str() {
                        Some(s) if !s.trim().is_empty() && s.chars().count() <= 80 => {}
                        _ => {
                            return Err(ApiError::BadRequest(format!(
                                "variant option '{k}' value must be text (1-80 characters)"
                            )))
                        }
                    }
                }
            }
            if let Some(w) = v.weight_g {
                if !(0..=1_000_000).contains(&w) {
                    return Err(ApiError::BadRequest(
                        "variant weight_g must be 0-1,000,000".into(),
                    ));
                }
            }
            if let Some(price) = v.price {
                if !(1..=1_000_000).contains(&price) {
                    return Err(ApiError::BadRequest(
                        "variant price must be between 1 and 1,000,000".into(),
                    ));
                }
            }
            if let Some(d) = v.price_delta {
                if !(-1_000_000..=1_000_000).contains(&d) {
                    return Err(ApiError::BadRequest(
                        "variant price_delta must be between -1,000,000 and 1,000,000".into(),
                    ));
                }
                // The variant's effective price (price + delta) must stay
                // a valid product price — a −999,999 delta on a ৳1,000
                // product is not a real variant (B4-07).
                let effective = req.price + v.effective_delta(req.price);
                if !(1..=1_000_000).contains(&effective) {
                    return Err(ApiError::BadRequest(
                        "variant price (price + price_delta) must be between 1 and 1,000,000"
                            .into(),
                    ));
                }
            }
            if let Some(s) = v.stock {
                if !(0..=999_999).contains(&s) {
                    return Err(ApiError::BadRequest(
                        "variant stock must be 0–999,999".into(),
                    ));
                }
            }
        }
    }
    validate_product_ext_fields(req)?;
    if let Some(c) = &req.coupon {
        validate_coupon_input(c, None)?;
    }
    Ok(())
}

/// 058 extension-field validation (warranty / package / slug / SEO /
/// sale window / video). Pure checks only; category-attribute
/// schema validation needs the DB (`product_ext`).
fn validate_product_ext_fields(req: &CreateProductRequest) -> Result<(), ApiError> {
    let bad = |msg: &str| ApiError::BadRequest(msg.to_string());
    if let Some(sku) = req
        .seller_sku
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if sku.chars().count() > 64 {
            return Err(bad("seller_sku must be at most 64 characters"));
        }
    }
    if let Some(slug) = req.slug.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if !crate::product_ext::valid_slug(slug) {
            return Err(bad(
                "slug must be lowercase letters, digits and single hyphens (max 100)",
            ));
        }
    }
    for (value, max, label) in [
        (req.search_keywords.as_deref(), 500, "search_keywords"),
        (req.model_number.as_deref(), 80, "model_number"),
        (req.origin_country.as_deref(), 80, "origin_country"),
        (req.warranty_policy.as_deref(), 2000, "warranty_policy"),
    ] {
        if value.is_some_and(|v| v.chars().count() > max) {
            return Err(ApiError::BadRequest(format!(
                "{label} must be at most {max} characters"
            )));
        }
    }
    if let Some(condition) = req
        .condition
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(
            condition.to_ascii_lowercase().as_str(),
            "new" | "brand_new" | "used" | "refurbished" | "open_box"
        ) {
            return Err(bad("condition must be new, used, refurbished or open_box"));
        }
    }
    if let Some(wt) = req
        .warranty_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !matches!(
            wt.to_ascii_lowercase().as_str(),
            "none" | "seller" | "brand" | "nook"
        ) {
            return Err(bad("warranty_type must be none, seller, brand or nook"));
        }
    }
    if let Some(m) = req.warranty_months {
        if !(0..=240).contains(&m) {
            return Err(bad("warranty_months must be 0-240"));
        }
    }
    if let Some(w) = req.package_weight_g {
        if !(0..=1_000_000).contains(&w) {
            return Err(bad("package_weight_g must be 0-1,000,000"));
        }
    }
    for (value, label) in [
        (req.package_length_cm, "package_length_cm"),
        (req.package_width_cm, "package_width_cm"),
        (req.package_height_cm, "package_height_cm"),
    ] {
        if let Some(v) = value {
            if !v.is_finite() || !(0.0..=1000.0).contains(&v) {
                return Err(ApiError::BadRequest(format!("{label} must be 0-1000")));
            }
        }
    }
    if let Some(d) = req.processing_days {
        if !(0..=90).contains(&d) {
            return Err(bad("processing_days must be 0-90"));
        }
    }
    if let Some(url) = req
        .video_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let lower = url.to_ascii_lowercase();
        let ok = url.chars().count() <= 2048
            && !url.chars().any(|c| {
                c.is_control() || c == '"' || c == '\'' || c == '<' || c == '>' || c == ' '
            })
            && (lower.starts_with("https://")
                || lower.starts_with("http://")
                || lower.starts_with("/uploads/"));
        if !ok {
            return Err(bad(
                "video_url must be an http(s) URL or a site-relative /uploads/ path",
            ));
        }
    }
    let parse_when = |label: &str, v: &Option<String>| -> Result<Option<DateTime<Utc>>, ApiError> {
        match v.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => Ok(None),
            Some(s) => parse_coupon_expires(s).map(Some).ok_or_else(|| {
                ApiError::BadRequest(format!(
                    "{label} must be RFC 3339, YYYY-MM-DD HH:MM:SS, YYYY-MM-DDTHH:MM:SS or a bare date (YYYY-MM-DD)"
                ))
            }),
        }
    };
    let sale_start = parse_when("sale_start", &req.sale_start)?;
    let sale_end = parse_when("sale_end", &req.sale_end)?;
    if let (Some(start), Some(end)) = (sale_start, sale_end) {
        if end <= start {
            return Err(bad("sale_end must be after sale_start"));
        }
    }
    if let Some(values) = &req.attribute_values {
        if values.len() > 50 {
            return Err(bad("at most 50 attribute_values"));
        }
    }
    Ok(())
}

/// Normalise a condition value for storage (`brand_new` -> `new`).
pub fn normalize_condition(v: Option<&str>) -> Option<String> {
    match v.map(str::trim).filter(|s| !s.is_empty()) {
        None => None,
        Some(s) => {
            let lower = s.to_ascii_lowercase();
            Some(if lower == "brand_new" {
                "new".to_string()
            } else {
                lower
            })
        }
    }
}

/// Parse a coupon `expires_at` value. Accepts exactly the formats the
/// shared checkout parser handles (B5-18): RFC 3339, `YYYY-MM-DD
/// HH:MM:SS`, `YYYY-MM-DDTHH:MM:SS`, and bare dates (end of that day).
/// Returns `None` when the value is unparsable. (The shared parser
/// itself lives in `pricing.rs` — FX-B3 owns it; this mirrors its
/// accepted formats so creation and checkout agree.)
pub fn parse_coupon_expires(s: &str) -> Option<DateTime<Utc>> {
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
    // B4-12 / B5-18: max_discount and expires_at are validated at
    // creation — a negative cap or an unparsable/past expiry is a 400,
    // never a stored value checkout then treats as "never expires".
    if let Some(m) = c.max_discount {
        if m < 0 {
            return Err(ApiError::BadRequest("max_discount must be >= 0".into()));
        }
    }
    if let Some(exp) = &c.expires_at {
        match parse_coupon_expires(exp.trim()) {
            None => {
                return Err(ApiError::BadRequest(
                    "expires_at must be RFC 3339, YYYY-MM-DD HH:MM:SS, YYYY-MM-DDTHH:MM:SS or a bare date (YYYY-MM-DD)".into(),
                ));
            }
            Some(dt) if dt <= Utc::now() => {
                return Err(ApiError::BadRequest(
                    "expires_at must be in the future".into(),
                ));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Distinguish an absent PATCH field (`None`, keep current) from an
/// explicit JSON `null` (`Some(None)`, clear the field). Plain
/// `Option<T>` collapses the two, so clearing a field resurrected
/// its old value (logical scan 2026-12-14, seller P1).
fn deserialize_double_option<'de, D, T>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    Ok(Some(Option::deserialize(deserializer)?))
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct UpdateProductRequest {
    #[serde(default)]
    pub category: Option<String>,
    /// Clearable: explicit `null` (or `""`) removes the subcategory.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub sub: Option<Option<String>>,
    #[serde(default)]
    pub name: Option<String>,
    /// Clearable: explicit `null` empties the description.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub description: Option<Option<String>>,
    #[serde(default)]
    pub price: Option<i64>,
    /// Clearable: explicit `null` resets original to the price
    /// (discount recomputes to 0).
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub original: Option<Option<i64>>,
    /// Clearable: explicit `null` recomputes from price/original.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub discount: Option<Option<i64>>,
    #[serde(default)]
    pub stock: Option<i64>,
    /// Clearable: explicit `null` (or `""`) removes the brand.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub brand: Option<Option<String>>,
    #[serde(default)]
    pub choice: Option<bool>,
    #[serde(default)]
    pub free_shipping: Option<bool>,
    /// Clearable: explicit `null` removes the per-shopper cap.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub max_per_shopper: Option<Option<i64>>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub attributes: Option<serde_json::Value>,
    #[serde(default)]
    pub variants: Option<Vec<VariantInput>>,
    #[serde(default)]
    pub images: Option<Vec<String>>,
    // --- 058 fields. Clearable text fields are double-options
    // (absent = keep, explicit null/"" = clear); numeric fields
    // keep on null.
    #[serde(default)]
    pub attribute_values: Option<Vec<crate::product_ext::AttributeValueInput>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub seller_sku: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub slug: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub search_keywords: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub condition: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub model_number: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub origin_country: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub sale_start: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub sale_end: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub video_url: Option<Option<String>>,
    #[serde(default)]
    pub warranty_type: Option<String>,
    #[serde(default)]
    pub warranty_months: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub warranty_policy: Option<Option<String>>,
    #[serde(default)]
    pub package_weight_g: Option<i64>,
    #[serde(default)]
    pub package_length_cm: Option<f64>,
    #[serde(default)]
    pub package_width_cm: Option<f64>,
    #[serde(default)]
    pub package_height_cm: Option<f64>,
    #[serde(default)]
    pub processing_days: Option<i64>,
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub shipping_template_id: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize)]
pub struct VariantView {
    pub id: String,
    pub name: String,
    pub price_delta: i64,
    pub stock: i64,
    // --- 058 variation-matrix fields ---
    pub sku: Option<String>,
    pub image_path: Option<String>,
    pub options: Option<serde_json::Value>,
    pub weight_g: Option<i64>,
    /// Absolute variant price when the product price is known.
    pub price: Option<i64>,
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
    // --- 058 fields ---
    pub seller_sku: Option<String>,
    pub slug: Option<String>,
    pub reject_reason: Option<String>,
    pub video_url: Option<String>,
    pub search_keywords: Option<String>,
    pub condition: Option<String>,
    pub model_number: Option<String>,
    pub origin_country: Option<String>,
    pub sale_start: Option<String>,
    pub sale_end: Option<String>,
    pub warranty_type: String,
    pub warranty_months: Option<i64>,
    pub warranty_policy: Option<String>,
    pub package_weight_g: Option<i64>,
    pub package_length_cm: Option<f64>,
    pub package_width_cm: Option<f64>,
    pub package_height_cm: Option<f64>,
    pub processing_days: Option<i64>,
    pub shipping_template_id: Option<String>,
    pub attribute_values: Vec<crate::product_ext::AttributeValueView>,
    /// First image for the product (lowest `position` in
    /// `product_images`: a `/uploads/...` URL or a remote https URL),
    /// or `None` when the product has no images. List endpoints carry
    /// this so thumbnails never have to guess a file path (L4-B P1-2:
    /// the old `/market-assets/products/<uuid>.webp` fallback 404d for
    /// every seller-listed product). Populated by `list_products`
    /// only; `SELECT *` callers (detail, insert) leave it `None`.
    pub image_url: Option<String>,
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
    /// Buyer's gift message / order note (Loop 44, migration
    /// 033) — the seller is who must act on it ("call before
    /// delivery"), so it rides the seller order row/detail too.
    pub buyer_note: Option<String>,
    pub city: Option<String>,
    pub payment_method: Option<String>,
    pub shipping_method: String,
    /// Carrier + tracking set when the order ships (slice B2, 008).
    pub carrier: Option<String>,
    pub tracking_number: Option<String>,
    /// Ship-by deadline (placed_at + 3 days; slice B2, 008).
    pub ship_by: Option<String>,
    /// Buyer soft-delete flag (slice B2): the seller still sees the
    /// order — deletion only hides it from the buyer's own view.
    pub deleted: bool,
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

/// Per-order shipping override (slice B2, PK-E C-11).
#[derive(Debug, Clone, Deserialize)]
pub struct UpdateShippingRequest {
    #[serde(default)]
    pub shipping_method: Option<String>,
    #[serde(default)]
    pub shipping_fee: Option<i64>,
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
    /// 5-day seller-response deadline (slice B2, 008).
    pub response_due_at: Option<String>,
    /// Seller-proposed refund amount (slice B2, 008).
    pub counter_offer_amount: Option<i64>,
    pub counter_offer_by: Option<String>,
    /// pending | accepted | rejected (slice B2, 008).
    pub counter_offer_status: Option<String>,
    /// When the dispute entered mediation (slice B2, 008).
    pub escalated_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    /// Buyer display name (LEFT JOIN users; ESC slice — the seller list
    /// showed a literal "Buyer" for every row without it).
    #[serde(default)]
    pub buyer_name: Option<String>,
    /// Order number (LEFT JOIN orders; ESC slice — the seller list fell
    /// back to a truncated order id when the order wasn't cached).
    #[serde(default)]
    pub order_number: Option<String>,
    /// Return state (migration 055, FIX-WAVE-2): awaiting_goods |
    /// goods_received | replacement_created — drives the seller
    /// goods-received action.
    #[serde(default)]
    pub return_state: Option<String>,
    #[serde(default)]
    pub goods_received_at: Option<String>,
    #[serde(default)]
    pub replacement_order_id: Option<String>,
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
    /// Total refunded across completed orders (L3-B-3): explains why
    /// gross − fee ≠ net when a refund exists.
    pub refunded_total: i64,
    /// Total withdrawn (pending + completed withdrawals, L3-B-3):
    /// available_balance = net_revenue − withdrawn_total (floored 0).
    pub withdrawn_total: i64,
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
    /// What `sales_by_day[].sales` counts (B4-11): gross placed orders
    /// — all non-cancelled orders, goods + shipping, before fees and
    /// refunds. This is NOT the same figure as finances net revenue
    /// (completed orders only, net of the 5% fee and refunds).
    pub sales_definition: String,
    /// What `top_products[].revenue` counts (L3-B-9): post-discount
    /// goods revenue — each order's discount + coins are allocated
    /// pro-rata across its items, shipping excluded. Same goods basis
    /// as `sales_by_day` (which additionally includes shipping), and
    /// windowed to the same `?days` range.
    pub top_products_definition: String,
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
    /// Select / category-scoped flag (migration 007): a flagged coupon
    /// stacks in the Select bucket of the 1+1+1 rule.
    pub is_select: bool,
    /// Times this coupon was redeemed (COUNT(*) over
    /// `coupons_redemptions`, L3-B-6) — drives the seller UI Used column.
    pub used: i64,
    /// True only in a DELETE response when the row was hard-deleted
    /// (never redeemed, L3-B-5); false everywhere else. A deactivated
    /// (previously redeemed) coupon returns `deleted: false` and its
    /// code stays reserved.
    pub deleted: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UpdateCouponRequest {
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
    #[serde(default)]
    pub active: Option<bool>,
    /// `kind` is immutable (percent ↔ flat would change the meaning of
    /// the stored percent/off pair); supplying a different kind is a 400.
    #[serde(default)]
    pub kind: Option<String>,
    /// Mark/unmark this coupon as Select / category-scoped
    /// (migration 007 stacking bucket).
    #[serde(default)]
    pub is_select: Option<bool>,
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
    /// Mark this coupon as Select / category-scoped (migration 007):
    /// it stacks in the Select bucket of the 1+1+1 rule.
    #[serde(default)]
    pub is_select: Option<bool>,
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
        // Fee is on the goods total, reverses on refunds, floored at 0.
        assert_eq!(goods_total(1000, 0, 0), 1000);
        assert_eq!(goods_total(1000, 100, 50), 850); // shipping excluded
        assert_eq!(net_for(1000, 0), 950);
        assert_eq!(net_for(1000, 200), 760); // (800) − 5% of 800
        assert_eq!(net_for(1000, 1000), 0); // fully refunded → 0, never negative
        assert_eq!(net_for(1000, 1500), 0); // over-refund is floored, not negative
    }

    #[test]
    fn coupon_expiry_and_max_discount_validation() {
        let base = CouponInput {
            code: "SAVE10".into(),
            kind: "percent".into(),
            percent: Some(10),
            off: Some(0),
            min_spend: None,
            max_discount: None,
            expires_at: None,
            is_select: None,
        };
        assert!(validate_coupon_input(&base, None).is_ok());
        // Negative cap → 400.
        let bad = CouponInput {
            max_discount: Some(-5),
            ..base.clone()
        };
        assert!(validate_coupon_input(&bad, None).is_err());
        // Garbage expiry → 400; past expiry → 400.
        let bad = CouponInput {
            expires_at: Some("tomorrow-ish".into()),
            ..base.clone()
        };
        assert!(validate_coupon_input(&bad, None).is_err());
        let bad = CouponInput {
            expires_at: Some("2020-01-01".into()),
            ..base.clone()
        };
        assert!(validate_coupon_input(&bad, None).is_err());
        // Accepted formats, all in the future.
        for exp in [
            "2999-01-01T00:00:00Z",
            "2999-01-01 00:00:00",
            "2999-01-01T00:00:00",
            "2999-01-01",
        ] {
            let ok = CouponInput {
                expires_at: Some(exp.into()),
                ..base.clone()
            };
            assert!(validate_coupon_input(&ok, None).is_ok(), "{exp}");
        }
    }

    #[test]
    fn product_pricing_validation() {
        let base = CreateProductRequest {
            category: "women".into(),
            sub: None,
            name: "Kurta".into(),
            description: None,
            price: 1000,
            original: Some(2000),
            discount: Some(50),
            stock: Some(10),
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: Some(5),
            attributes: None,
            variants: None,
            images: None,
            coupon: None,
            status: None,
            ..Default::default()
        };
        assert!(validate_product(&base).is_ok());
        // original < price → 400.
        let bad = CreateProductRequest {
            original: Some(500),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        // discount disagreeing with price/original → 400.
        let bad = CreateProductRequest {
            discount: Some(90),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        // max_per_shopper out of range → 400.
        let bad = CreateProductRequest {
            max_per_shopper: Some(0),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        // Absurd variant price_delta → 400.
        let bad = CreateProductRequest {
            variants: Some(vec![VariantInput {
                name: "XL".into(),
                price_delta: Some(-999_999),
                stock: Some(5),
                ..Default::default()
            }]),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        // 2026-11-29 audit: unbounded description / brand / images.
        let bad = CreateProductRequest {
            description: Some("x".repeat(10_001)),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        let bad = CreateProductRequest {
            brand: Some("b".repeat(81)),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        let bad = CreateProductRequest {
            images: Some(vec!["javascript:alert(1)".into()]),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        let bad = CreateProductRequest {
            images: Some(vec!["https://example.com/a\".jpg".into()]),
            ..base.clone()
        };
        assert!(validate_product(&bad).is_err());
        let ok = CreateProductRequest {
            images: Some(vec![
                "https://example.com/a.jpg".into(),
                "/uploads/abc.png".into(),
            ]),
            ..base.clone()
        };
        assert!(validate_product(&ok).is_ok());
        // Logical scan 2026-12-14: unbounded original overflowed the
        // discount math; a discount without an original was a fake
        // badge; >90% implied discounts are rejected.
        for bad in [
            CreateProductRequest {
                original: Some(i64::MAX),
                discount: None,
                ..base.clone()
            },
            CreateProductRequest {
                original: Some(1_000_001),
                discount: None,
                ..base.clone()
            },
            CreateProductRequest {
                original: Some(14_000),
                discount: Some(92),
                ..base.clone()
            },
            CreateProductRequest {
                original: None,
                discount: Some(90),
                ..base.clone()
            },
        ] {
            assert!(validate_product(&bad).is_err(), "{bad:?}");
        }
        // Exactly 90% off is the bound and stays legal.
        let ok = CreateProductRequest {
            original: Some(10_000),
            discount: Some(90),
            ..base.clone()
        };
        assert!(validate_product(&ok).is_ok());
    }

    #[test]
    fn product_image_url_rules() {
        assert!(valid_product_image_url("https://cdn.example.com/x.jpg"));
        assert!(valid_product_image_url("http://cdn.example.com/x.jpg"));
        assert!(valid_product_image_url(
            "/uploads/550e8400-e29b-41d4-a716-446655440000.png"
        ));
        assert!(valid_product_image_url("/market-assets/products/x.jpg"));
        assert!(valid_product_image_url(
            "data:image/png;base64,iVBORw0KGgo="
        ));
        assert!(!valid_product_image_url("javascript:alert(1)"));
        assert!(!valid_product_image_url("data:text/html,<script>"));
        assert!(!valid_product_image_url("x\" onerror=\"alert(1)"));
        assert!(!valid_product_image_url("/etc/passwd"));
        assert!(!valid_product_image_url(""));
        assert!(!valid_product_image_url("https://example.com/a b.jpg"));
    }

    #[test]
    fn prohibited_content_and_was_price() {
        // P1 #15: blocked terms, EN + BN, punctuation-proof.
        for bad in [
            "Replica Rolex watch",
            "Master-Copy sneakers",
            "sex toy for adults",
            // Fix-wave-2 plurals / concatenated spellings.
            "Replicas for sale",
            "sex toys",
            "Adult-Toys bundle",
            "first copies",
            "fake brands",
            "vibrators",
            "sextoy",
            "ইয়াবা ট্যাবলেট",
            "নকল ব্র্যান্ডের ব্যাগ",
            "রেপ্লিকা ঘড়ি",
        ] {
            assert!(prohibited_listing_term(bad).is_some(), "{bad}");
        }
        // Legitimate listings that share substrings pass.
        for ok in [
            "Fake nails set",
            "Sexy summer dress",
            "Toy pistol water gun",
            "Photocopy paper A4",
            "সুতি পাঞ্জাবি",
            "Replica-free original kurta",
            "100% original, not a replica",
            "not replicas, 100% original",
            "Glass toys for kids",
            "Business status planner",
        ] {
            assert!(prohibited_listing_term(ok).is_none(), "{ok}");
        }
        // Fix-wave-2: attributes + variant names are gated too.
        let active = CreateProductRequest {
            category: "women".into(),
            sub: None,
            name: "Kurta".into(),
            description: None,
            price: 1000,
            original: None,
            discount: None,
            stock: Some(5),
            brand: None,
            choice: None,
            free_shipping: None,
            max_per_shopper: None,
            attributes: None,
            variants: None,
            images: None,
            coupon: None,
            status: Some("active".into()),
            ..Default::default()
        };
        assert!(validate_product(&active).is_ok());
        for bad in [
            CreateProductRequest {
                attributes: Some(serde_json::json!({"type": "replicas"})),
                ..active.clone()
            },
            CreateProductRequest {
                attributes: Some(serde_json::json!([
                    {"key": "kind", "value": "sex toys"}
                ])),
                ..active.clone()
            },
            CreateProductRequest {
                variants: Some(vec![VariantInput {
                    name: "Adult toys pack".into(),
                    price_delta: None,
                    stock: Some(1),
                    ..Default::default()
                }]),
                ..active.clone()
            },
        ] {
            assert!(validate_product(&bad).is_err(), "{bad:?}");
            // Drafts may still hold the text while it is fixed.
            let draft = CreateProductRequest {
                status: Some("draft".into()),
                ..bad
            };
            assert!(validate_product(&draft).is_ok(), "{draft:?}");
        }
        // P1 #14: instant claim capped at 2x; deeper needs history.
        assert!(was_price_allowed(1000, 2000, None));
        assert!(!was_price_allowed(1000, 2001, None));
        assert!(!was_price_allowed(1000, 10_000, None));
        assert!(was_price_allowed(1000, 10_000, Some(10_000)));
        assert!(!was_price_allowed(1000, 10_000, Some(5_000)));
    }

    #[test]
    fn status_transitions() {
        assert!(allowed_transition("placed", "confirmed"));
        assert!(allowed_transition("placed", "shipped"));
        assert!(allowed_transition("placed", "cancelled"));
        assert!(allowed_transition("confirmed", "shipped"));
        assert!(allowed_transition("shipped", "delivered"));
        assert!(!allowed_transition("shipped", "cancelled"));
        assert!(allowed_transition("delivered", "completed"));
        assert!(!allowed_transition("placed", "delivered"));
        assert!(!allowed_transition("confirmed", "placed"));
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
        // 2026-12-18: length bounds + reserved slugs.
        assert!(!valid_slug("ab"));
        assert!(!valid_slug(&"a".repeat(41)));
        assert!(valid_slug(&"a".repeat(40)));
        assert!(!valid_slug("admin"));
        assert!(!valid_slug("nook"));
        assert!(!valid_slug("api"));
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
                password: "Str0ng-Passw0rd!".into(),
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
            country: None,
            seller_type: None,
            company_name: None,
            company_address: None,
            tax_number: None,
            rep_name: None,
            rep_id: None,
            brand_auth: None,
            brand_type: None,
            categories: None,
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
                password: "Str0ng-Passw0rd!".into(),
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
            country: None,
            seller_type: None,
            company_name: None,
            company_address: None,
            tax_number: None,
            rep_name: None,
            rep_id: None,
            brand_auth: None,
            brand_type: None,
            categories: None,
        };
        assert_eq!(validate_register(&req).unwrap(), "my-cool-store");
        req.store.slug = Some("Custom-Slug".into());
        assert_eq!(validate_register(&req).unwrap(), "custom-slug");
    }

    #[test]
    fn register_store_name_cap_counts_chars_not_bytes() {
        // Full-scan 2026-12-06 (W23-M4): the 3–40 cap is characters,
        // not UTF-8 bytes — a Bangla char is ~3 bytes, so the old byte
        // count capped Bangla names at ~13 chars and let a 2-char
        // Bangla name pass the 3-char floor.
        let mut req = RegisterRequest {
            account: RegisterAccount {
                name: "Test Seller".into(),
                email: "t@nook.test".into(),
                password: "Str0ng!Pass".into(),
                phone: None,
            },
            store_type: "direct".into(),
            agreement_accepted: true,
            store: RegisterStore {
                name: format!("{} Mart", "অ".repeat(20)),
                slug: None,
                description: None,
                phone: None,
                address: None,
            },
            payout: RegisterPayout {
                method: "Nagad".into(),
                account: Some("01812345678".into()),
            },
            country: None,
            seller_type: None,
            company_name: None,
            company_address: None,
            tax_number: None,
            rep_name: None,
            rep_id: None,
            brand_auth: None,
            brand_type: None,
            categories: None,
        };
        // 25 chars but 65 bytes: passes the char cap, slugifies to
        // "mart" ("shop" is a reserved slug since 2026-12-18).
        assert_eq!(validate_register(&req).unwrap(), "mart");
        // 41 chars: over the cap.
        req.store.name = format!("{} Mart", "অ".repeat(36));
        let err = validate_register(&req).unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("3–40 characters"));
        // 2 chars: under the 3-char floor (the old byte count saw 6
        // bytes and let it through).
        req.store.name = "অআ".into();
        let err = validate_register(&req).unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("3–40 characters"));
    }

    #[test]
    fn register_validation_rejects_common_password() {
        // Same denylist as the buyer path: "password123" must 400.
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
            country: None,
            seller_type: None,
            company_name: None,
            company_address: None,
            tax_number: None,
            rep_name: None,
            rep_id: None,
            brand_auth: None,
            brand_type: None,
            categories: None,
        };
        assert!(matches!(
            validate_register(&req),
            Err(ApiError::BadRequest(_))
        ));
        // A strong password + the full steps 1–2 profile validates.
        req.account.password = "Str0ng-Passw0rd!".into();
        req.country = Some("Bangladesh".into());
        req.seller_type = Some("Business".into());
        req.company_name = Some("Acme Ltd".into());
        req.company_address = Some("1 Test Road, Dhaka".into());
        req.tax_number = Some("TAX-123".into());
        req.rep_name = Some("Rep Name".into());
        req.rep_id = Some("ID-1".into());
        req.brand_auth = Some(true);
        req.brand_type = Some("Both".into());
        req.categories = Some(vec!["women".into(), "home".into()]);
        assert!(validate_register(&req).is_ok());
        // Bad enum → 400; 4+ categories is fine (no enrolment cap,
        // user decision 2026-12-06).
        req.brand_type = Some("Whatever".into());
        assert!(validate_register(&req).is_err());
        req.brand_type = Some("Both".into());
        req.categories = Some(vec!["a".into(), "b".into(), "c".into(), "d".into()]);
        assert!(validate_register(&req).is_ok());
        req.categories = Some(vec![
            "a".into(),
            "b".into(),
            "c".into(),
            "d".into(),
            "e".into(),
            "f".into(),
        ]);
        assert!(validate_register(&req).is_ok());
    }

    #[test]
    fn kyc_kind_rules() {
        assert_eq!(REQUIRED_KYC_KINDS.len(), 5);
        for kind in KYC_KINDS {
            assert!(valid_kyc_kind(kind));
        }
        assert!(!valid_kyc_kind("nid"));
        assert!(!valid_kyc_kind("passport"));
        assert!(!valid_kyc_kind(""));
        assert!(kyc_kind_is_video("verification_video"));
        assert!(!kyc_kind_is_video("nid_front"));
        assert!(!kyc_kind_is_video("trade_license"));
        // A missing KYC row reads as pending, never as an error.
        assert_eq!(KycSummary::default().status, "pending");
        assert_eq!(KycSummary::default().rejection_reason, None);
    }

    #[test]
    fn store_profile_fields_validation() {
        let ok = || {
            validate_store_profile_fields(
                &Some("Bangladesh".into()),
                &Some("Business".into()),
                &Some("Acme Ltd".into()),
                &None,
                &None,
                &None,
                &None,
                &Some("Both".into()),
                &Some(vec!["women".into()]),
            )
        };
        assert!(ok().is_ok());
        // Bad enums are 400s; category count is unlimited (user decision
        // 2026-12-06), so 4+ categories must pass.
        assert!(validate_store_profile_fields(
            &None,
            &Some("Sole".into()),
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
        )
        .is_err());
        assert!(validate_store_profile_fields(
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
            &Some("Whatever".into()),
            &None,
        )
        .is_err());
        assert!(validate_store_profile_fields(
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
            &Some(vec!["a".into(), "b".into(), "c".into(), "d".into()]),
        )
        .is_ok());
        // Over-long company name is a 400.
        assert!(validate_store_profile_fields(
            &None,
            &None,
            &Some("x".repeat(121)),
            &None,
            &None,
            &None,
            &None,
            &None,
            &None,
        )
        .is_err());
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
            is_select: None,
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
