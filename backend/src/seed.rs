//! Taxonomy seeding from `seed-taxonomy.json` — departments +
//! subcategories ONLY — plus the Wave 3 product catalog from
//! `seed-catalog.json` (see [`seed_products`], test-fixture-only:
//! never run `--catalog` to populate a database the user will see).
//! There is deliberately no other seed data in this repo: no demo
//! coupons, reviews or other users can be seeded from here (W8,
//! 2026-11-28 — demo-data wipe). The empty-DB site needs the taxonomy
//! so a seller can post a product (product create validates the
//! category), while listings stay empty unless the catalog is seeded.
//!
//! Run: `cargo run --bin seed` (from `backend/`; reads
//! `seed-taxonomy.json`) or `cargo run --bin seed -- path/to/file.json`.
//! Safe to re-run: every insert is `INSERT OR IGNORE`, so a second run
//! changes nothing. The server never runs this binary on start.
//!
//! Demo sellers are NOT seeded (retired 2026-11-29, seller-KYC rebuild):
//! the old `seed_demo_seller` / `SEED_DEMO_USERS=1` path was removed —
//! demo accounts come only from the real-workflow runbook
//! `scripts/create-demo-sellers.sh` (register -> login -> KYC upload ->
//! admin review through the real API). The one exception is the demo
//! admin (`create_demo_admin`, `--create-demo-admin`): no UI can create
//! the first admin, so the operator creates it once with that flag.
//!
//! NOTE: all SQL here uses runtime `sqlx::query` + `.bind()`, never the
//! `query!` macros — builds must not need a live database at compile time.

use serde::Deserialize;
use sqlx::SqlitePool;
use uuid::Uuid;

use crate::auth::hash_password;
use crate::error::Result;

/// The taxonomy file's whole shape: just the category list.
#[derive(Debug, Deserialize)]
struct TaxonomyData {
    categories: Vec<SeedCategory>,
}

#[derive(Debug, Deserialize, Clone)]
struct SeedCategory {
    id: String,
    name: String,
    parent_id: Option<String>,
}

/// Seed counts, for logging / verification.
#[derive(Debug, Default)]
pub struct SeedCounts {
    pub categories: u64,
    /// Catalog products newly inserted (0 on re-runs).
    pub products: u64,
    /// Catalog variant rows newly inserted.
    pub variants: u64,
    /// Catalog attribute rows newly inserted.
    pub attributes: u64,
    /// Catalog image rows newly inserted.
    pub images: u64,
    /// Demo-store rows newly created (0 or 1; 0 when it already existed).
    pub stores: u64,
}

/// Demo admin credentials (KYC review, 2026-11-29). DEMO ONLY — the
/// admin review endpoints (`POST /admin/kyc/:store_id/review`) need an
/// `admin` account, and no UI can create the first one, so the operator
/// creates it once with `cargo run --bin seed -- --create-demo-admin`.
/// Never on server start, never in the taxonomy/catalog seed path, and
/// never use these in production.
///
/// Backend phase, audit P2-3: the password used to be a literal in
/// this file (and therefore in the repo). It now comes ONLY from the
/// `NOOK_DEMO_ADMIN_PASSWORD` environment variable at creation time;
/// if it is unset (or too short / on the common-password denylist),
/// creation fails loudly instead of falling back to any default.
/// The existing live `admin@nook.demo` account is NOT rotated by this
/// change — its password was set from the old literal, so rotate it
/// out-of-band (delete the user row, then re-run the seed with the env
/// var set) before relying on this.
pub const DEMO_ADMIN_EMAIL: &str = "admin@nook.demo";
pub const DEMO_ADMIN_NAME: &str = "Demo Admin";

/// Read the demo-admin password from the environment, validating it
/// like any user password. Fails loudly when unset.
pub fn demo_admin_password() -> Result<String> {
    let password = std::env::var("NOOK_DEMO_ADMIN_PASSWORD").map_err(|_| {
        crate::error::ApiError::Internal(
            "NOOK_DEMO_ADMIN_PASSWORD is not set — refusing to create the demo admin \
             without an explicit password (no default exists any more); set it in the \
             environment and re-run"
                .into(),
        )
    })?;
    crate::auth::validate_password(&password)?;
    Ok(password)
}

/// Create the demo admin account, idempotently: if the email already
/// exists, nothing is changed (in particular the password is NOT reset
/// on re-runs). Returns 1 when a new account was created, 0 when it
/// already existed. The admin has no store; it exists only to call the
/// KYC review endpoints.
pub async fn create_demo_admin(pool: &SqlitePool) -> Result<u64> {
    let existing: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = ?")
        .bind(DEMO_ADMIN_EMAIL)
        .fetch_optional(pool)
        .await?;
    if existing.is_some() {
        return Ok(0);
    }
    let hash = hash_password(&demo_admin_password()?)?;
    sqlx::query(
        "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'admin')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(DEMO_ADMIN_EMAIL)
    .bind(&hash)
    .bind(DEMO_ADMIN_NAME)
    .execute(pool)
    .await?;
    Ok(1)
}

/// Whole shape of `backend/seed-catalog.json`: the owning store slug plus
/// the product list. Produced by the Wave 3 catalog merge
/// (`scan/catalog-build/wave3-merge-log.txt`); every product was validated
/// at merge time (department id, subcategory NAME, money, discount, caps)
/// and every image re-verified (local files on disk, remote URLs 200 +
/// `image/*`).
#[derive(Debug, Deserialize)]
struct CatalogData {
    store: String,
    products: Vec<CatalogProduct>,
}

#[derive(Debug, Deserialize)]
struct CatalogProduct {
    id: String,
    category: String,
    sub: Option<String>,
    name: String,
    #[serde(default)]
    description: String,
    price: i64,
    original: i64,
    discount: i64,
    #[serde(default)]
    rating: f64,
    #[serde(default)]
    reviews_count: i64,
    #[serde(default)]
    sold: i64,
    #[serde(default)]
    stock: i64,
    brand: Option<String>,
    #[serde(default)]
    choice: bool,
    #[serde(default)]
    free_shipping: bool,
    max_per_shopper: Option<i64>,
    #[serde(default)]
    images: Vec<String>,
    #[serde(default)]
    variants: Vec<CatalogVariant>,
    #[serde(default)]
    attributes: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Deserialize)]
struct CatalogVariant {
    name: String,
    #[serde(default)]
    price_delta: i64,
    #[serde(default)]
    stock: i64,
}

/// Make sure the catalog's store row exists and is `active`, so public
/// endpoints serve its products. The store is created OWNERLESS
/// (`owner_user_id` NULL — the column is nullable): the catalog seed is
/// a test-fixture helper only, and since the 2026-11-29 retirement of
/// `seed_demo_seller` no seed path creates a seller account. On a
/// database the user will see, the catalog is re-created through the
/// real workflow (runbook-created approved demo seller), never via this
/// seed — see `scripts/create-demo-sellers.sh` and the contract §6.6.
async fn ensure_catalog_store(pool: &SqlitePool, slug: &str) -> Result<u64> {
    let existing: Option<String> =
        sqlx::query_scalar("SELECT id FROM stores WHERE id = ? OR slug = ?")
            .bind(slug)
            .bind(slug)
            .fetch_optional(pool)
            .await?;
    if existing.is_some() {
        return Ok(0);
    }
    let r = sqlx::query(
        "INSERT OR IGNORE INTO stores (id, owner_user_id, name, slug, type, status) \
         VALUES (?, NULL, ?, ?, 'marketplace', 'active')",
    )
    .bind(slug)
    .bind("Demo Store")
    .bind(slug)
    .execute(pool)
    .await?;
    Ok(r.rows_affected())
}

/// Seed catalog products from a `seed-catalog.json` file's contents.
/// Per product, in its own transaction: insert into `products`
/// (`status='active'`, `deleted=0`, `image_path` = first image URL),
/// `product_variants`, `product_attributes` and `product_images`
/// (`position` = image index). Idempotent: the product insert is
/// `INSERT OR IGNORE` and child rows use deterministic ids
/// (`<product-id>:v<n>` / `<product-id>:img<n>`) with `INSERT OR IGNORE`,
/// so a re-run inserts 0 new rows. Products whose department id is not
/// in `categories` are skipped (counted in the log, never inserted) so a
/// stale catalog file cannot break the FK.
pub async fn seed_products(pool: &SqlitePool, json: &str) -> Result<SeedCounts> {
    let data: CatalogData = serde_json::from_str(json)
        .map_err(|e| crate::error::ApiError::Internal(format!("invalid seed-catalog.json: {e}")))?;
    let mut counts = SeedCounts::default();
    counts.stores += ensure_catalog_store(pool, &data.store).await?;
    for p in &data.products {
        let dept: Option<String> = sqlx::query_scalar("SELECT id FROM categories WHERE id = ?")
            .bind(&p.category)
            .fetch_optional(pool)
            .await?;
        if dept.is_none() {
            tracing::warn!(product = %p.id, category = %p.category, "skipping catalog product: unknown department");
            continue;
        }
        let mut tx = pool.begin().await?;
        let r = sqlx::query(
            "INSERT OR IGNORE INTO products (id, store_id, category, sub, name, description, \
             price, original, discount, rating, reviews_count, sold, stock, brand, choice, \
             free_shipping, max_per_shopper, image_path, status, deleted) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 0)",
        )
        .bind(&p.id)
        .bind(&data.store)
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
        .bind(p.images.first())
        .execute(&mut *tx)
        .await?;
        let inserted = r.rows_affected();
        counts.products += inserted;
        if inserted > 0 {
            for (i, v) in p.variants.iter().enumerate() {
                let r = sqlx::query(
                    "INSERT OR IGNORE INTO product_variants (id, product_id, name, price_delta, stock) \
                     VALUES (?, ?, ?, ?, ?)",
                )
                .bind(format!("{}:v{i}", p.id))
                .bind(&p.id)
                .bind(&v.name)
                .bind(v.price_delta)
                .bind(v.stock)
                .execute(&mut *tx)
                .await?;
                counts.variants += r.rows_affected();
            }
            for (k, v) in &p.attributes {
                let r = sqlx::query(
                    "INSERT OR IGNORE INTO product_attributes (product_id, key, value) VALUES (?, ?, ?)",
                )
                .bind(&p.id)
                .bind(k)
                .bind(v)
                .execute(&mut *tx)
                .await?;
                counts.attributes += r.rows_affected();
            }
            for (i, url) in p.images.iter().enumerate() {
                let r = sqlx::query(
                    "INSERT OR IGNORE INTO product_images (id, product_id, url, position) VALUES (?, ?, ?, ?)",
                )
                .bind(format!("{}:img{i}", p.id))
                .bind(&p.id)
                .bind(url)
                .bind(i as i64)
                .execute(&mut *tx)
                .await?;
                counts.images += r.rows_affected();
            }
        }
        tx.commit().await?;
    }
    Ok(counts)
}

/// Insert the taxonomy (departments + subcategories) from the taxonomy
/// JSON — and nothing else. Idempotent (`INSERT OR IGNORE`); a second
/// run inserts 0 rows.
pub async fn seed_taxonomy(pool: &SqlitePool, json: &str) -> Result<SeedCounts> {
    let data: TaxonomyData = serde_json::from_str(json).map_err(|e| {
        crate::error::ApiError::Internal(format!("invalid seed-taxonomy.json: {e}"))
    })?;
    let mut tx = pool.begin().await?;
    let mut counts = SeedCounts::default();
    counts.categories += insert_categories(&mut tx, &data.categories).await?;
    tx.commit().await?;
    Ok(counts)
}

/// Shared category insert: departments (parentless) first so children
/// never reference a not-yet-inserted parent. Returns newly inserted rows.
async fn insert_categories(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    categories: &[SeedCategory],
) -> Result<u64> {
    let mut cats = categories.to_vec();
    cats.sort_by_key(|c| c.parent_id.is_some());
    let mut inserted = 0;
    for c in &cats {
        let r =
            sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES (?, ?, ?)")
                .bind(&c.id)
                .bind(&c.name)
                .bind(&c.parent_id)
                .execute(&mut **tx)
                .await?;
        inserted += r.rows_affected();
    }
    Ok(inserted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;
    use uuid::Uuid;

    const MINI_JSON: &str = r#"{
        "categories": [
            {"id": "dept-a", "name": "Dept A", "parent_id": null},
            {"id": "sub-a1", "name": "Sub A1", "parent_id": "dept-a"}
        ]
    }"#;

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
        let dir = std::env::temp_dir().join(format!("nook-seed-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        (pool, TestDir(dir))
    }

    async fn count(pool: &SqlitePool, table: &str) -> i64 {
        sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(pool)
            .await
            .unwrap()
    }

    /// Backend phase, audit P2-3: the demo-admin password comes only
    /// from `NOOK_DEMO_ADMIN_PASSWORD`; unset (or too short) fails
    /// loudly, and a set value creates the account.
    #[tokio::test]
    async fn demo_admin_password_comes_from_env_only() {
        let (pool, _dir) = test_pool().await;
        let prev = std::env::var("NOOK_DEMO_ADMIN_PASSWORD").ok();
        // Unset → creation refuses, no account appears.
        std::env::remove_var("NOOK_DEMO_ADMIN_PASSWORD");
        assert!(demo_admin_password().is_err());
        assert!(create_demo_admin(&pool).await.is_err());
        assert_eq!(count(&pool, "users").await, 0);
        // Too short → still refuses.
        std::env::set_var("NOOK_DEMO_ADMIN_PASSWORD", "short");
        assert!(demo_admin_password().is_err());
        assert_eq!(count(&pool, "users").await, 0);
        // Valid value → account created once, idempotent after.
        std::env::set_var("NOOK_DEMO_ADMIN_PASSWORD", "Str0ng-Demo-Admin!");
        assert_eq!(create_demo_admin(&pool).await.unwrap(), 1);
        assert_eq!(create_demo_admin(&pool).await.unwrap(), 0);
        assert_eq!(count(&pool, "users").await, 1);
        match prev {
            Some(v) => std::env::set_var("NOOK_DEMO_ADMIN_PASSWORD", v),
            None => std::env::remove_var("NOOK_DEMO_ADMIN_PASSWORD"),
        }
    }

    #[tokio::test]
    async fn taxonomy_only_seeds_categories_and_nothing_else() {
        let (pool, _dir) = test_pool().await;
        // Migration 012 seeds the two hero coupons, so the baseline
        // is 2 — `seed_taxonomy` must not add any of its own.
        let coupons_before = count(&pool, "product_coupons").await;
        // Migration 017 seeds the full frontend taxonomy, so the
        // categories baseline is measured, not assumed to be zero.
        let cats_before = count(&pool, "categories").await;
        let counts = seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        assert_eq!(counts.categories, 2);
        assert_eq!(count(&pool, "categories").await, cats_before + 2);
        assert_eq!(count(&pool, "products").await, 0);
        assert_eq!(count(&pool, "stores").await, 0);
        assert_eq!(count(&pool, "users").await, 0);
        assert_eq!(count(&pool, "product_coupons").await, coupons_before);
        // Re-run is idempotent: 0 newly inserted rows.
        let again = seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        assert_eq!(again.categories, 0);
        assert_eq!(count(&pool, "categories").await, cats_before + 2);
    }

    const MINI_CATALOG_JSON: &str = r#"{
        "store": "demo-store",
        "products": [
            {
                "id": "cat-local-1", "category": "dept-a", "sub": "Sub A1",
                "name": "Local Photo Product", "description": "d",
                "price": 500, "original": 1000, "discount": 50,
                "rating": 4.5, "reviews_count": 3, "sold": 9, "stock": 12,
                "brand": "TestBrand", "choice": true, "free_shipping": true,
                "images": ["/market-assets/products/cat-local-1.webp"],
                "variants": [{"name": "S", "price_delta": 0, "stock": 5}],
                "attributes": {"Color": "Red"}
            },
            {
                "id": "cat-remote-1", "category": "dept-a", "sub": "Sub A1",
                "name": "Remote Photo Product", "description": "d",
                "price": 700, "original": 1000, "discount": 30,
                "rating": 4.0, "reviews_count": 1, "sold": 2, "stock": 4,
                "images": ["https://example.com/a.jpg", "https://example.com/b.jpg"],
                "variants": [],
                "attributes": {}
            },
            {
                "id": "cat-bad-dept", "category": "no-such-dept", "sub": "X",
                "name": "Bad Dept Product", "description": "d",
                "price": 100, "original": 100, "discount": 0,
                "images": ["/market-assets/products/x.webp"],
                "variants": [], "attributes": {}
            }
        ]
    }"#;

    #[tokio::test]
    async fn catalog_seed_inserts_products_variants_attributes_images() {
        let (pool, _dir) = test_pool().await;
        seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        let counts = seed_products(&pool, MINI_CATALOG_JSON).await.unwrap();
        // Store auto-created (ownerless — no seed path creates a seller
        // account any more, 2026-11-29 retirement); 2 valid products
        // inserted, the unknown-department one skipped.
        assert_eq!(counts.stores, 1);
        assert_eq!(counts.products, 2);
        assert_eq!(counts.variants, 1);
        assert_eq!(counts.attributes, 1);
        assert_eq!(counts.images, 3);
        assert_eq!(count(&pool, "products").await, 2);
        assert_eq!(count(&pool, "product_variants").await, 1);
        assert_eq!(count(&pool, "product_attributes").await, 1);
        assert_eq!(count(&pool, "product_images").await, 3);
        assert_eq!(count(&pool, "stores").await, 1);
        assert_eq!(count(&pool, "users").await, 0);
        // Store is active; products are active + not deleted; the first
        // image URL is the product's image_path (local + remote alike).
        let row = sqlx::query(
            "SELECT p.status, p.deleted, p.image_path, p.rating, p.sold, s.status \
             FROM products p JOIN stores s ON s.id = p.store_id WHERE p.id = 'cat-remote-1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        use sqlx::Row;
        assert_eq!(row.try_get::<String, _>("status").unwrap(), "active");
        assert_eq!(row.try_get::<i64, _>("deleted").unwrap(), 0);
        assert_eq!(
            row.try_get::<String, _>("image_path").unwrap(),
            "https://example.com/a.jpg"
        );
        assert_eq!(row.try_get::<f64, _>("rating").unwrap(), 4.0);
        assert_eq!(row.try_get::<i64, _>("sold").unwrap(), 2);
        assert_eq!(row.try_get::<String, _>(5).unwrap(), "active");
        // Image positions follow the JSON order.
        let pos: i64 = sqlx::query_scalar(
            "SELECT position FROM product_images WHERE product_id = 'cat-remote-1' AND url = 'https://example.com/b.jpg'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(pos, 1);
        // Re-run is idempotent: 0 newly inserted rows anywhere.
        let again = seed_products(&pool, MINI_CATALOG_JSON).await.unwrap();
        assert_eq!(again.stores, 0);
        assert_eq!(again.products, 0);
        assert_eq!(again.variants, 0);
        assert_eq!(again.attributes, 0);
        assert_eq!(again.images, 0);
        assert_eq!(count(&pool, "products").await, 2);
        assert_eq!(count(&pool, "product_images").await, 3);
    }
}
