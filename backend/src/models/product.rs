//! Product / store / department / review response shapes (W3).
//!
//! Money is INTEGER BDT taka. `price` is the qty-1 retail price a buyer
//! pays for one unit. When the product has a bundle (`bundle_qty` set),
//! `bundle_unit_price` is the per-unit price that applies only once
//! `qty >= bundle_qty` (see `crate::pricing::effective_unit_price`);
//! it is NOT the price of a single unit. The bundle itself is always
//! exposed so clients can show "buy N at ৳X each".
//!
//! Ratings: `ProductSummary::rating` / `reviews_count` are the
//! **catalogue display figures** (seeded from the catalogue, up to 237
//! reviews per product). They are never recomputed from the `reviews`
//! table, which holds only 1–3 seeded sample reviews per product plus
//! real user reviews. The sample mean/count over that table is exposed
//! separately as `ProductDetail::sample_review_summary` and must not be
//! confused with the catalogue figures.

use serde::{Deserialize, Serialize};
use sqlx::FromRow;

/// Bundle pricing from the product row (`bundle_qty`, `bundle_unit`,
/// `bundle_percent` in `products`; NULL = no bundle).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BundleInfo {
    pub qty: i64,
    pub unit: i64,
    pub percent: Option<i64>,
}

/// One row of a product list. `discount` is the stored percent (0-100);
/// the taka saving is `original - price` when `original > price`.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ProductSummary {
    pub id: String,
    pub store_id: String,
    pub store_name: String,
    pub category: String,
    pub sub: Option<String>,
    pub name: String,
    pub description: String,
    pub price: i64,
    pub original: i64,
    pub discount: i64,
    /// Bundle unit price: `bundle_unit` when a bundle exists, else
    /// `None`. Applies only at `qty >= bundle.qty`; the qty-1 price is
    /// always `price` (see module docs). Renamed from `effective_price`
    /// (round-2 fix B2-03): the old name presented the bundle price as
    /// "the price" even for a single unit.
    pub bundle_unit_price: Option<i64>,
    pub bundle: Option<BundleInfo>,
    /// Catalogue display rating (NOT recomputed from `reviews`).
    pub rating: f64,
    /// Catalogue display review count (NOT recomputed from `reviews`).
    pub reviews_count: i64,
    pub sold: i64,
    pub stock: i64,
    /// Per-shopper quantity cap (`min(99, max_per_shopper, stock)` is
    /// the cart/checkout clamp); `None` = no per-shopper cap.
    pub max_per_shopper: Option<i64>,
    pub brand: Option<String>,
    pub choice: bool,
    pub free_shipping: bool,
    /// Demo / not-for-sale listing (migration 063): display-only,
    /// never purchasable. The frontend disables Add to Cart on it;
    /// the backend rejects cart/checkout regardless.
    pub is_demo: bool,
    pub image_path: Option<String>,
    pub created_at: String,
    // --- 058 product-upload gap-fix fields (additive) ---
    pub slug: Option<String>,
    pub seller_sku: Option<String>,
    pub status: String,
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
    /// Dynamic category-attribute values with labels (058); empty
    /// for legacy/demo products. Filled by list/detail handlers.
    pub attribute_values: Vec<crate::product_ext::AttributeValueView>,
}

impl ProductSummary {
    /// Build from a raw product row (store name already joined in).
    #[allow(clippy::too_many_arguments)]
    pub fn from_row(
        id: String,
        store_id: String,
        store_name: String,
        category: String,
        sub: Option<String>,
        name: String,
        description: String,
        price: i64,
        original: i64,
        discount: i64,
        rating: f64,
        reviews_count: i64,
        sold: i64,
        stock: i64,
        max_per_shopper: Option<i64>,
        brand: Option<String>,
        choice: bool,
        free_shipping: bool,
        bundle_qty: Option<i64>,
        bundle_unit: Option<i64>,
        bundle_percent: Option<i64>,
        image_path: Option<String>,
        created_at: String,
        ext: ProductExtRow,
    ) -> Self {
        let bundle = match (bundle_qty, bundle_unit) {
            (Some(qty), Some(unit)) => Some(BundleInfo {
                qty,
                unit,
                percent: bundle_percent,
            }),
            _ => None,
        };
        let bundle_unit_price = bundle.as_ref().map(|b| b.unit);
        Self {
            id,
            store_id,
            store_name,
            category,
            sub,
            name,
            description,
            price,
            original,
            discount,
            bundle_unit_price,
            bundle,
            rating,
            reviews_count,
            sold,
            stock,
            max_per_shopper,
            brand,
            choice,
            free_shipping,
            is_demo: ext.is_demo,
            image_path,
            created_at,
            slug: ext.slug,
            seller_sku: ext.seller_sku,
            status: ext.status,
            video_url: ext.video_url,
            search_keywords: ext.search_keywords,
            condition: ext.condition,
            model_number: ext.model_number,
            origin_country: ext.origin_country,
            sale_start: ext.sale_start,
            sale_end: ext.sale_end,
            warranty_type: ext.warranty_type,
            warranty_months: ext.warranty_months,
            warranty_policy: ext.warranty_policy,
            package_weight_g: ext.package_weight_g,
            package_length_cm: ext.package_length_cm,
            package_width_cm: ext.package_width_cm,
            package_height_cm: ext.package_height_cm,
            processing_days: ext.processing_days,
            shipping_template_id: ext.shipping_template_id,
            attribute_values: Vec::new(),
        }
    }
}

/// The 058 extension columns of a product row, grouped so
/// `ProductSummary::from_row` does not grow another 18 parameters.
#[derive(Debug, Clone, Default)]
pub struct ProductExtRow {
    pub slug: Option<String>,
    pub seller_sku: Option<String>,
    pub status: String,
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
    pub is_demo: bool,
}

/// SQL fragment selecting every `ProductSummary` column, joined to the
/// store for `store_name`. The column order must match `PRODUCT_COLUMNS`.
pub const PRODUCT_COLUMNS: &str = "p.id, p.store_id, s.name AS store_name, p.category, p.sub, \
    p.name, p.description, p.price, p.original, p.discount, p.rating, p.reviews_count, \
    p.sold, p.stock, p.max_per_shopper, p.brand, p.choice, p.free_shipping, \
    p.bundle_qty, p.bundle_unit, p.bundle_percent, p.image_path, p.created_at, \
    p.slug, p.seller_sku, p.status, p.video_url, p.search_keywords, p.condition, \
    p.model_number, p.origin_country, p.sale_start, p.sale_end, p.warranty_type, \
    p.warranty_months, p.warranty_policy, p.package_weight_g, p.package_length_cm, \
    p.package_width_cm, p.package_height_cm, p.processing_days, p.shipping_template_id, p.is_demo";

/// Row shape for `PRODUCT_COLUMNS` (bundle fields kept raw so
/// `ProductSummary::from_row` can compute `bundle_unit_price` / `bundle`).
#[derive(Debug, FromRow)]
pub struct ProductRow {
    pub id: String,
    pub store_id: String,
    pub store_name: String,
    pub category: String,
    pub sub: Option<String>,
    pub name: String,
    pub description: String,
    pub price: i64,
    pub original: i64,
    pub discount: i64,
    pub rating: f64,
    pub reviews_count: i64,
    pub sold: i64,
    pub stock: i64,
    pub max_per_shopper: Option<i64>,
    pub brand: Option<String>,
    pub choice: bool,
    pub free_shipping: bool,
    pub bundle_qty: Option<i64>,
    pub bundle_unit: Option<i64>,
    pub bundle_percent: Option<i64>,
    pub image_path: Option<String>,
    pub created_at: String,
    pub slug: Option<String>,
    pub seller_sku: Option<String>,
    pub status: String,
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
    pub is_demo: bool,
}

impl From<ProductRow> for ProductSummary {
    fn from(r: ProductRow) -> Self {
        ProductSummary::from_row(
            r.id,
            r.store_id,
            r.store_name,
            r.category,
            r.sub,
            r.name,
            r.description,
            r.price,
            r.original,
            r.discount,
            r.rating,
            r.reviews_count,
            r.sold,
            r.stock,
            r.max_per_shopper,
            r.brand,
            r.choice,
            r.free_shipping,
            r.bundle_qty,
            r.bundle_unit,
            r.bundle_percent,
            r.image_path,
            r.created_at,
            ProductExtRow {
                slug: r.slug,
                seller_sku: r.seller_sku,
                status: r.status,
                video_url: r.video_url,
                search_keywords: r.search_keywords,
                condition: r.condition,
                model_number: r.model_number,
                origin_country: r.origin_country,
                sale_start: r.sale_start,
                sale_end: r.sale_end,
                warranty_type: r.warranty_type,
                warranty_months: r.warranty_months,
                warranty_policy: r.warranty_policy,
                package_weight_g: r.package_weight_g,
                package_length_cm: r.package_length_cm,
                package_width_cm: r.package_width_cm,
                package_height_cm: r.package_height_cm,
                processing_days: r.processing_days,
                shipping_template_id: r.shipping_template_id,
                is_demo: r.is_demo,
            },
        )
    }
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ProductVariant {
    pub id: String,
    pub name: String,
    pub price_delta: i64,
    pub stock: i64,
    // --- 058 variation-matrix fields (additive) ---
    pub sku: Option<String>,
    pub image_path: Option<String>,
    /// Parsed `options_json` (e.g. {"Size":"XL","Color":"Red"});
    /// null for legacy name-only variants. Filled by the detail
    /// handler from `options_json_raw`.
    #[sqlx(skip)]
    pub options: Option<serde_json::Value>,
    #[serde(skip)]
    pub options_json_raw: Option<String>,
    pub weight_g: Option<i64>,
    /// Absolute variant price (product price + price_delta);
    /// filled by the detail handler, null elsewhere.
    #[sqlx(skip)]
    pub price: Option<i64>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ProductAttribute {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ProductImage {
    pub id: String,
    pub url: String,
    pub position: i64,
}

/// A coupon applicable to a product (product-scope, its store's
/// store-scope, or sitewide; active and unexpired only).
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ProductCoupon {
    pub id: String,
    pub code: String,
    pub kind: String,
    pub percent: i64,
    pub off: i64,
    pub min_spend: i64,
    pub scope: String,
    pub max_discount: Option<i64>,
    pub expires_at: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct StoreRef {
    pub id: String,
    pub name: String,
    pub slug: String,
    /// NULL in the seed (stores carry no rating yet) — serialised as null.
    pub rating: Option<f64>,
    pub followers: i64,
}

/// Histogram of review ratings, keys "1".."5".
#[derive(Debug, Clone, Default, Serialize)]
pub struct ReviewHistogram {
    #[serde(rename = "1")]
    pub one: i64,
    #[serde(rename = "2")]
    pub two: i64,
    #[serde(rename = "3")]
    pub three: i64,
    #[serde(rename = "4")]
    pub four: i64,
    #[serde(rename = "5")]
    pub five: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct ReviewSummary {
    /// Mean of the `reviews` table for this product (seeded samples +
    /// real user reviews, recomputed live). This is the SAMPLE mean, not
    /// the catalogue rating — see `ProductDetail::sample_review_summary`.
    pub avg_rating: f64,
    /// Number of rows in the `reviews` table for this product (sample
    /// count, not the catalogue `reviews_count`).
    pub total: i64,
    pub histogram: ReviewHistogram,
}

/// Full product detail: summary fields flattened, plus relations.
#[derive(Debug, Clone, Serialize)]
pub struct ProductDetail {
    #[serde(flatten)]
    pub product: ProductSummary,
    pub variants: Vec<ProductVariant>,
    pub attributes: Vec<ProductAttribute>,
    pub images: Vec<ProductImage>,
    pub coupons: Vec<ProductCoupon>,
    pub store: StoreRef,
    /// Sample-review summary (mean/count over the `reviews` table).
    /// Deliberately named distinctly from the catalogue `rating` /
    /// `reviews_count` on `product` (round-2 fixes B2-02/B2-04): the two
    /// pairs describe different populations and usually disagree.
    pub sample_review_summary: ReviewSummary,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Subcategory {
    pub id: String,
    pub name: String,
    /// Products with `category = <department>` and `sub = <name>`.
    /// Zero-count subs are INCLUDED (clients decide whether to hide them).
    pub product_count: i64,
}

#[derive(Debug, Clone, Serialize)]
pub struct Department {
    pub id: String,
    pub name: String,
    pub subcategories: Vec<Subcategory>,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct StoreSummary {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub rating: Option<f64>,
    /// Loop 52 (E7 P3-4): always the live `store_follows` count,
    /// identical to `follow_count` below — the legacy catalogue
    /// column (0 on stores with real follows) contradicted it in
    /// the same payload. Set by [`StoreSummary::sanitize_public`].
    pub followers: i64,
    /// Real follow count from `store_follows` (slice B4).
    pub follow_count: i64,
    pub product_count: i64,
    /// Gold-style tier badge; NULL = no tier (never invented for
    /// existing stores — slice B4, migration 010).
    pub tier: Option<String>,
    /// Year the store joined; NULL when unknown.
    pub since: Option<i64>,
    /// Store country; NULL when unknown.
    pub country: Option<String>,
    /// Store city only, sanitized on output from `stores.address`
    /// (Loop 52, E7 P3-4: the raw column can hold a full street
    /// address — see [`sanitize_city`]); NULL when unknown.
    pub city: Option<String>,
    /// Department names the seller enrolled in (from
    /// `stores.categories`), comma-separated; NULL when unenrolled.
    /// Council Loop 1, S-BE-4. Never invented.
    pub specialties: Option<String>,
    /// True only when seller KYC is approved (2026-12-25 avatar
    /// verification badge). Never invented: demo/pending = false.
    pub verified: bool,
}

/// Store detail: store fields + its products (paginated, same shape as
/// the product list).
#[derive(Debug, Serialize)]
pub struct StoreDetail {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub description: Option<String>,
    pub rating: Option<f64>,
    /// Loop 52 (E7 P3-4): always the live count, = `follow_count`.
    pub followers: i64,
    /// Real follow count from `store_follows` (slice B4).
    pub follow_count: i64,
    pub tier: Option<String>,
    pub since: Option<i64>,
    pub country: Option<String>,
    /// Store city only, sanitized on output from `stores.address`
    /// (Loop 52, E7 P3-4 — see [`sanitize_city`]); NULL when unknown.
    pub city: Option<String>,
    /// Enrolled department names, comma-separated; NULL when
    /// unenrolled. Council Loop 1, S-BE-4. Never invented.
    pub specialties: Option<String>,
    /// True only when seller KYC is approved (avatar badge).
    pub verified: bool,
    /// Store-level review aggregation over real per-product reviews
    /// (slice B4, PK-G2). See [`StoreFeedbackSummary`].
    pub feedback: StoreFeedbackSummary,
    pub products: crate::models::Paginated<ProductSummary>,
}

/// Loop 52 (E7 P3-4): reduce a stored `stores.address` value to
/// the CITY only for public payloads, on output — the column is
/// never rewritten (seller-private data stays intact; no DB
/// write). Step-1 registration stores a plain city there
/// (`Dhaka`, `Chattogram`), but demo/seeded rows hold full
/// street addresses (`House 3, Road 3, Gulshan, Dhaka,
/// Bangladesh`, `House 9, Dhaka`) which the public stores API
/// was publishing verbatim in a field clients render as city.
///
/// Rules: split on commas/semicolons/newlines; drop a trailing
/// country part; take the LAST remaining part that is not
/// street-like (house/road/flat/holding/block/sector/… or
/// carrying a house number) — in `…, Gulshan, Dhaka` that is
/// the city, in `House 9, Dhaka` likewise, and a plain
/// `Chattogram` passes through unchanged. A trailing postal
/// code (`Dhaka 1212`) is stripped. When every part is
/// street-like, return `None` rather than leak any of it.
pub fn sanitize_city(raw: Option<String>) -> Option<String> {
    fn street_like(part: &str) -> bool {
        let lower = part.to_ascii_lowercase();
        let first = lower.split_whitespace().next().unwrap_or("");
        part.chars().all(|c| c.is_ascii_digit() || c == '-')
            || matches!(
                first,
                "house"
                    | "road"
                    | "rd"
                    | "flat"
                    | "apartment"
                    | "apt"
                    | "holding"
                    | "block"
                    | "sector"
                    | "plot"
                    | "lane"
                    | "avenue"
                    | "ave"
                    | "street"
                    | "st"
                    | "floor"
                    | "building"
                    | "shop"
                    | "unit"
                    | "suite"
                    | "room"
                    | "village"
                    | "vill"
                    | "para"
                    | "moholla"
            )
            || part.chars().any(|c| c.is_ascii_digit())
                && lower.split_whitespace().count() > 1
                && !part
                    .split_whitespace()
                    .last()
                    .is_some_and(|w| w.chars().all(|c| c.is_ascii_digit()))
    }
    let raw = raw?;
    let mut parts: Vec<&str> = raw
        .split([',', ';', '\n', '\r'])
        .map(str::trim)
        .filter(|p| !p.is_empty())
        .collect();
    // Drop trailing country part(s).
    while parts.last().is_some_and(|p| {
        matches!(
            p.to_ascii_lowercase().as_str(),
            "bangladesh"
                | "bd"
                | "india"
                | "pakistan"
                | "nepal"
                | "bhutan"
                | "sri lanka"
                | "myanmar"
                | "china"
                | "usa"
                | "uk"
        )
    }) {
        parts.pop();
    }
    let city = parts.iter().rev().find(|p| !street_like(p))?;
    // Strip a trailing postal-code token (`Dhaka 1212` → `Dhaka`).
    let mut words: Vec<&str> = city.split_whitespace().collect();
    while words.len() > 1
        && words
            .last()
            .is_some_and(|w| w.chars().all(|c| c.is_ascii_digit() || c == '-'))
    {
        words.pop();
    }
    let city = words.join(" ");
    if city.is_empty() || street_like(&city) {
        None
    } else {
        Some(city)
    }
}

impl StoreSummary {
    /// Loop 52 (E7 P3-4): make a public store payload safe and
    /// self-consistent on output — city only (no street
    /// address), and `followers` = the live `follow_count`
    /// (the legacy column contradicted it: 0 vs 1 on 3 stores).
    pub fn sanitize_public(&mut self) {
        self.city = sanitize_city(self.city.take());
        self.followers = self.follow_count;
    }
}

impl StoreDetail {
    /// Same output contract as [`StoreSummary::sanitize_public`].
    pub fn sanitize_public(&mut self) {
        self.city = sanitize_city(self.city.take());
        self.followers = self.follow_count;
    }
}

/// One DSR (Detailed Seller Rating) dimension. The `reviews` table
/// carries no per-dimension scores, so every dimension is honestly
/// `score: null, status: "not rated"` — never an invented number.
#[derive(Debug, Clone, Serialize)]
pub struct DsrDimension {
    pub score: Option<f64>,
    pub status: &'static str,
}

impl DsrDimension {
    pub fn not_rated() -> Self {
        Self {
            score: None,
            status: "not rated",
        }
    }
}

/// DSR dimensions for a store. All three are "not rated" until review
/// rows carry per-dimension scores (no such columns exist yet).
#[derive(Debug, Clone, Serialize)]
pub struct StoreDsr {
    pub items_as_described: DsrDimension,
    pub communication: DsrDimension,
    pub shipping_speed: DsrDimension,
}

/// Store-level feedback aggregation, computed live from the real
/// `reviews` rows of the store's public (active, non-deleted) products.
/// Positive = rating 4–5, neutral = 3, negative = 1–2.
#[derive(Debug, Clone, Serialize)]
pub struct StoreFeedbackSummary {
    /// Mean rating over the store's real reviews; null when there are none.
    pub avg_rating: Option<f64>,
    /// Total number of real reviews behind this summary.
    pub total_feedback: i64,
    pub positive: i64,
    pub neutral: i64,
    pub negative: i64,
    /// 100 * positive / total, one decimal; null when there are no reviews.
    pub positive_pct: Option<f64>,
    pub dsr: StoreDsr,
}

impl Default for StoreFeedbackSummary {
    fn default() -> Self {
        Self {
            avg_rating: None,
            total_feedback: 0,
            positive: 0,
            neutral: 0,
            negative: 0,
            positive_pct: None,
            dsr: StoreDsr {
                items_as_described: DsrDimension::not_rated(),
                communication: DsrDimension::not_rated(),
                shipping_speed: DsrDimension::not_rated(),
            },
        }
    }
}

/// One row of a store's feedback history: a real review on one of the
/// store's products, with the product it belongs to.
#[derive(Debug, Clone, Serialize, FromRow)]
pub struct StoreFeedbackItem {
    pub id: String,
    pub product_id: String,
    pub product_name: String,
    pub reviewer_name: String,
    pub rating: i64,
    pub title: Option<String>,
    pub body: String,
    pub helpful: i64,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct Suggestion {
    #[serde(rename = "type")]
    pub kind: String, // "product" | "brand" | "subcategory"
    pub text: String,
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct Review {
    pub id: String,
    pub product_id: String,
    pub user_id: Option<String>,
    /// Seeded reviews carry `reviewer_name` with NULL `user_id`; real
    /// reviews resolve the name from `users`.
    pub reviewer_name: String,
    pub rating: i64,
    pub title: Option<String>,
    pub body: String,
    pub helpful: i64,
    pub created_at: String,
    /// True when the reviewer bought this product in a `delivered` or
    /// `completed` order — the "Verified purchase" marker. Seeded
    /// (anonymous) reviews are never verified.
    pub verified_purchase: bool,
}

#[cfg(test)]
mod tests {
    use super::sanitize_city;

    #[test]
    fn sanitize_city_strips_street_address_l52() {
        // Loop 52 (E7 P3-4) live shapes → city only.
        let cases = [
            (
                Some("House 3, Road 3, Gulshan, Dhaka, Bangladesh"),
                Some("Dhaka"),
            ),
            (
                Some("House 2, Road 2, Banani, Dhaka, Bangladesh"),
                Some("Dhaka"),
            ),
            (Some("House 9, Dhaka"), Some("Dhaka")),
            (Some("Dhaka"), Some("Dhaka")),
            (Some("Chattogram"), Some("Chattogram")),
            (Some("Gulshan, Dhaka"), Some("Dhaka")),
            (Some("Dhaka, Bangladesh"), Some("Dhaka")),
            (Some("Dhaka 1212"), Some("Dhaka")),
            (Some("House 9"), None),
            (Some("Road 3, House 9"), None),
            (Some(""), None),
            (None, None),
        ];
        for (raw, want) in cases {
            assert_eq!(
                sanitize_city(raw.map(str::to_string)).as_deref(),
                want,
                "raw={raw:?}"
            );
        }
    }
}
