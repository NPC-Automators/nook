//! Seeding from `seed-data.json` (produced by `scripts/extract-seed.mjs`
//! from the live frontend modules — no invented data).
//!
//! Run: `cargo run --bin seed` (from `backend/`; reads `seed-data.json`)
//!   or `cargo run --bin seed -- path/to/seed-data.json`
//! Safe to re-run: every insert is `INSERT OR IGNORE`, so a second run
//! changes nothing.
//!
//! Demo users (password `Demo1234`, Argon2-hashed at seed time):
//! - buyer:  demo@nook.test (role `buyer`)
//! - seller: demo-seller@nook.test (role `seller`, owns the `urban` store)
//!
//! NOTE: all SQL here uses runtime `sqlx::query` + `.bind()`, never the
//! `query!` macros — builds must not need a live database at compile time.

use serde::Deserialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::auth::hash_password;
use crate::config::seed_demo_users_enabled;
use crate::error::Result;

#[derive(Debug, Deserialize)]
struct SeedData {
    stores: Vec<SeedStore>,
    categories: Vec<SeedCategory>,
    products: Vec<SeedProduct>,
    coupons: Vec<SeedCoupon>,
    reviews: Vec<SeedReview>,
}

#[derive(Debug, Deserialize)]
struct SeedStore {
    id: String,
    slug: String,
    name: String,
    #[serde(rename = "type")]
    store_type: String,
    description: Option<String>,
    address: Option<String>,
    status: String,
    owner_email: Option<String>,
}

#[derive(Debug, Deserialize, Clone)]
struct SeedCategory {
    id: String,
    name: String,
    parent_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[allow(dead_code)]
struct SeedProduct {
    id: String,
    store_id: String,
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
    brand: Option<String>,
    choice: bool,
    free_shipping: bool,
    max_per_shopper: Option<i64>,
    bundle_qty: Option<i64>,
    bundle_unit: Option<i64>,
    bundle_percent: Option<i64>,
    image_path: Option<String>,
    video_url: Option<String>,
    created_at: Option<String>,
    attributes: serde_json::Map<String, serde_json::Value>,
    coupon: Option<serde_json::Value>,
}

#[derive(Debug, Deserialize)]
struct SeedCoupon {
    code: String,
    kind: String,
    percent: i64,
    off: i64,
    min_spend: i64,
    scope: String,
    max_discount: Option<i64>,
    product_id: Option<String>,
    store_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct SeedReview {
    product_id: String,
    rating: i64,
    title: Option<String>,
    body: String,
    reviewer_name: Option<String>,
    created_at: Option<String>,
}

/// Seed counts, for logging / verification.
#[derive(Debug, Default)]
pub struct SeedCounts {
    pub users: u64,
    pub stores: u64,
    pub categories: u64,
    pub products: u64,
    pub coupons: u64,
    pub reviews: u64,
}

pub async fn seed_from_json(pool: &SqlitePool, json: &str) -> Result<SeedCounts> {
    let data: SeedData = serde_json::from_str(json)
        .map_err(|e| crate::error::ApiError::Internal(format!("invalid seed-data.json: {e}")))?;
    // One transaction: fast (no fsync per row) and atomic.
    let mut tx = pool.begin().await?;
    let mut counts = SeedCounts::default();

    // --- demo users (idempotent: same fixed ids, INSERT OR IGNORE).
    // B1-11: seeded ONLY when SEED_DEMO_USERS=1 (else skipped entirely).
    let buyer_id = "00000000-0000-4000-8000-000000000001";
    let seller_id = "00000000-0000-4000-8000-000000000002";
    if seed_demo_users_enabled() {
        let buyer_hash = hash_password("Demo1234")?;
        let seller_hash = hash_password("Demo1234")?;
        for (id, email, name, role, hash) in [
            (
                buyer_id,
                "demo@nook.test",
                "Demo Buyer",
                "buyer",
                &buyer_hash,
            ),
            (
                seller_id,
                "demo-seller@nook.test",
                "Demo Seller",
                "seller",
                &seller_hash,
            ),
        ] {
            let r = sqlx::query(
                "INSERT OR IGNORE INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(id)
            .bind(email)
            .bind(hash.as_str())
            .bind(name)
            .bind(role)
            .execute(&mut *tx)
            .await?;
            counts.users += r.rows_affected();
        }
    }

    // --- stores (owner resolved by e-mail: urban -> demo seller).
    // When demo users are skipped (B1-11), the urban store has no owner
    // row to point at, so it stays ownerless instead of violating the FK.
    for s in &data.stores {
        let owner: Option<&str> = match s.owner_email.as_deref() {
            Some("demo-seller@nook.test") if seed_demo_users_enabled() => Some(seller_id),
            _ => None,
        };
        let r = sqlx::query(
            "INSERT OR IGNORE INTO stores (id, owner_user_id, name, slug, type, description, address, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&s.id)
        .bind(owner)
        .bind(&s.name)
        .bind(&s.slug)
        .bind(&s.store_type)
        .bind(&s.description)
        .bind(&s.address)
        .bind(&s.status)
        .execute(&mut *tx)
        .await?;
        counts.stores += r.rows_affected();
    }

    // --- categories (departments first: parents before children).
    let mut cats = data.categories.clone();
    cats.sort_by_key(|c| c.parent_id.is_some());
    for c in &cats {
        let r =
            sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES (?, ?, ?)")
                .bind(&c.id)
                .bind(&c.name)
                .bind(&c.parent_id)
                .execute(&mut *tx)
                .await?;
        counts.categories += r.rows_affected();
    }

    // --- products + attributes + images.
    for p in &data.products {
        let r = sqlx::query(
            "INSERT OR IGNORE INTO products
             (id, store_id, category, sub, name, description, price, original, discount,
              rating, reviews_count, sold, stock, brand, choice, free_shipping,
              max_per_shopper, bundle_qty, bundle_unit, bundle_percent,
              image_path, video_url, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&p.id)
        .bind(&p.store_id)
        .bind(&p.category)
        .bind(&p.sub)
        .bind(&p.name)
        .bind(&p.description)
        .bind(p.price)
        .bind(p.original)
        .bind(p.discount)
        .bind(p.rating)
        .bind(p.reviews_count)
        .bind(p.sold)
        .bind(p.stock)
        .bind(&p.brand)
        .bind(p.choice)
        .bind(p.free_shipping)
        .bind(p.max_per_shopper)
        .bind(p.bundle_qty)
        .bind(p.bundle_unit)
        .bind(p.bundle_percent)
        .bind(&p.image_path)
        .bind(&p.video_url)
        .bind(&p.created_at)
        .execute(&mut *tx)
        .await?;
        if r.rows_affected() == 0 {
            continue; // already seeded — skip its attributes/images too
        }
        counts.products += 1;
        for (key, value) in &p.attributes {
            if let Some(v) = value.as_str() {
                sqlx::query(
                    "INSERT OR IGNORE INTO product_attributes (product_id, key, value) VALUES (?, ?, ?)",
                )
                .bind(&p.id)
                .bind(key)
                .bind(v)
                .execute(&mut *tx)
                .await?;
            }
        }
        if let Some(path) = &p.image_path {
            let img_id = Uuid::new_v4().to_string();
            sqlx::query(
                "INSERT OR IGNORE INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, 0)",
            )
            .bind(img_id)
            .bind(&p.id)
            .bind(path)
            .execute(&mut *tx)
            .await?;
        }
    }

    // --- coupons.
    for c in &data.coupons {
        let id = Uuid::new_v4().to_string();
        let r = sqlx::query(
            "INSERT OR IGNORE INTO product_coupons
             (id, product_id, store_id, code, kind, percent, off, min_spend, scope, max_discount, active)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)",
        )
        .bind(id)
        .bind(&c.product_id)
        .bind(&c.store_id)
        .bind(&c.code)
        .bind(&c.kind)
        .bind(c.percent)
        .bind(c.off)
        .bind(c.min_spend)
        .bind(&c.scope)
        .bind(c.max_discount)
        .execute(&mut *tx)
        .await?;
        counts.coupons += r.rows_affected();
    }

    // --- reviews (sample reviews: user_id NULL, reviewer_name set).
    // Deterministic ids (`seed:<product>:<n>`) make re-runs idempotent:
    // SQLite UNIQUE(product_id, user_id) cannot dedupe NULL user_ids.
    let mut per_product: std::collections::HashMap<&str, u32> = std::collections::HashMap::new();
    for r in &data.reviews {
        let n = per_product.entry(r.product_id.as_str()).or_insert(0);
        let id = format!("seed:{}:{}", r.product_id, n);
        *n += 1;
        let n = sqlx::query(
            "INSERT OR IGNORE INTO reviews (id, product_id, user_id, reviewer_name, rating, title, body, created_at)
             VALUES (?, ?, NULL, ?, ?, ?, ?, COALESCE(?, datetime('now')))",
        )
        .bind(id)
        .bind(&r.product_id)
        .bind(&r.reviewer_name)
        .bind(r.rating)
        .bind(&r.title)
        .bind(&r.body)
        .bind(&r.created_at)
        .execute(&mut *tx)
        .await?;
        counts.reviews += n.rows_affected();
    }

    tx.commit().await?;
    Ok(counts)
}
