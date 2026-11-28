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
    pub image_path: Option<String>,
    pub created_at: String,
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
            image_path,
            created_at,
        }
    }
}

/// SQL fragment selecting every `ProductSummary` column, joined to the
/// store for `store_name`. The column order must match `PRODUCT_COLUMNS`.
pub const PRODUCT_COLUMNS: &str = "p.id, p.store_id, s.name AS store_name, p.category, p.sub, \
    p.name, p.description, p.price, p.original, p.discount, p.rating, p.reviews_count, \
    p.sold, p.stock, p.max_per_shopper, p.brand, p.choice, p.free_shipping, \
    p.bundle_qty, p.bundle_unit, p.bundle_percent, p.image_path, p.created_at";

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
        )
    }
}

#[derive(Debug, Clone, Serialize, FromRow)]
pub struct ProductVariant {
    pub id: String,
    pub name: String,
    pub price_delta: i64,
    pub stock: i64,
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
    pub followers: i64,
    pub product_count: i64,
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
    pub followers: i64,
    pub products: crate::models::Paginated<ProductSummary>,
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
}
