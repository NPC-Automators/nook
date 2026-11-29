//! Taxonomy seeding from `seed-taxonomy.json` — departments +
//! subcategories ONLY, plus an opt-in demo seller (see below). There is
//! deliberately no other seed data in this repo: no demo products,
//! coupons, reviews or other users can be seeded from here (W8,
//! 2026-11-28 — demo-data wipe). The empty-DB site needs the taxonomy
//! so a seller can post a product (product create validates the
//! category), while listings stay empty.
//!
//! Run: `cargo run --bin seed` (from `backend/`; reads
//! `seed-taxonomy.json`) or `cargo run --bin seed -- path/to/file.json`.
//! Safe to re-run: every insert is `INSERT OR IGNORE`, so a second run
//! changes nothing. The server never runs this binary on start.
//!
//! Demo seller (slice B1): with `SEED_DEMO_USERS=1` the seed binary
//! ALSO creates one demo seller account + its store, so the one-click
//! demo seller login has something to log into. The gate is OFF by
//! default — without the env var, no user is created at all. The
//! credentials are clearly demo-only (`demo-seller@nook.demo`,
//! documented in BACKEND.md) and must never be used in production.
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
    /// Demo seller accounts newly created (0 or 1; 0 on re-runs).
    pub demo_users: u64,
}

/// Demo seller credentials (slice B1). DEMO ONLY — clearly fake domain,
/// documented in BACKEND.md, created only when `SEED_DEMO_USERS=1`.
/// Never use these in production; never seed a real user's credentials.
pub const DEMO_SELLER_EMAIL: &str = "demo-seller@nook.demo";
pub const DEMO_SELLER_PASSWORD: &str = "Demo-Seller-2026!";
pub const DEMO_SELLER_NAME: &str = "Demo Seller";
pub const DEMO_SELLER_STORE_NAME: &str = "Demo Store";
pub const DEMO_SELLER_STORE_SLUG: &str = "demo-store";

/// Create the demo seller account + its store, idempotently: if the
/// email already exists, nothing is changed (in particular the password
/// is NOT reset on re-runs). Returns 1 when a new account was created,
/// 0 when it already existed. Only call when the `SEED_DEMO_USERS=1`
/// gate is on — the caller (`bin/seed.rs`) enforces that.
pub async fn seed_demo_seller(pool: &SqlitePool) -> Result<u64> {
    let existing: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = ?")
        .bind(DEMO_SELLER_EMAIL)
        .fetch_optional(pool)
        .await?;
    if existing.is_some() {
        return Ok(0);
    }
    let hash = hash_password(DEMO_SELLER_PASSWORD)?;
    let user_id = Uuid::new_v4().to_string();
    let mut tx = pool.begin().await?;
    sqlx::query(
        "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
    )
    .bind(&user_id)
    .bind(DEMO_SELLER_EMAIL)
    .bind(&hash)
    .bind(DEMO_SELLER_NAME)
    .execute(&mut *tx)
    .await?;
    // Store id = slug, matching the seller-registration convention.
    // Created `active` (B4-06: no approval flow exists).
    sqlx::query(
        "INSERT INTO stores (id, owner_user_id, name, slug, type, status) \
         VALUES (?, ?, ?, ?, 'marketplace', 'active')",
    )
    .bind(DEMO_SELLER_STORE_SLUG)
    .bind(&user_id)
    .bind(DEMO_SELLER_STORE_NAME)
    .bind(DEMO_SELLER_STORE_SLUG)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(1)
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

    async fn test_pool() -> SqlitePool {
        let dir = std::env::temp_dir().join(format!("nook-seed-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        connect_and_migrate(&url)
            .await
            .expect("migrations must run")
    }

    async fn count(pool: &SqlitePool, table: &str) -> i64 {
        sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table}"))
            .fetch_one(pool)
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn taxonomy_only_seeds_categories_and_nothing_else() {
        let pool = test_pool().await;
        // Migration 012 seeds the two hero coupons, so the baseline
        // is 2 — `seed_taxonomy` must not add any of its own.
        let coupons_before = count(&pool, "product_coupons").await;
        let counts = seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        assert_eq!(counts.categories, 2);
        assert_eq!(count(&pool, "categories").await, 2);
        assert_eq!(count(&pool, "products").await, 0);
        assert_eq!(count(&pool, "stores").await, 0);
        assert_eq!(count(&pool, "users").await, 0);
        assert_eq!(count(&pool, "product_coupons").await, coupons_before);
        // Re-run is idempotent: 0 newly inserted rows.
        let again = seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        assert_eq!(again.categories, 0);
        assert_eq!(count(&pool, "categories").await, 2);
    }

    #[tokio::test]
    async fn demo_seller_seed_is_idempotent_and_can_log_in() {
        use crate::auth::verify_password;
        let pool = test_pool().await;
        assert_eq!(seed_demo_seller(&pool).await.unwrap(), 1);
        assert_eq!(count(&pool, "users").await, 1);
        assert_eq!(count(&pool, "stores").await, 1);
        let row = sqlx::query(
            "SELECT u.role, u.password_hash, s.slug, s.status FROM users u \
             JOIN stores s ON s.owner_user_id = u.id WHERE u.email = ?",
        )
        .bind(DEMO_SELLER_EMAIL)
        .fetch_one(&pool)
        .await
        .unwrap();
        use sqlx::Row;
        assert_eq!(row.try_get::<String, _>("role").unwrap(), "seller");
        assert_eq!(row.try_get::<String, _>("slug").unwrap(), "demo-store");
        assert_eq!(row.try_get::<String, _>("status").unwrap(), "active");
        let hash: String = row.try_get("password_hash").unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password(DEMO_SELLER_PASSWORD, &hash).unwrap());
        // Re-run: no duplicate, password untouched.
        assert_eq!(seed_demo_seller(&pool).await.unwrap(), 0);
        assert_eq!(count(&pool, "users").await, 1);
        assert_eq!(count(&pool, "stores").await, 1);
    }
}
