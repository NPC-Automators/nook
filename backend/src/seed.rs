//! Taxonomy seeding from `seed-taxonomy.json` — departments +
//! subcategories ONLY. There is deliberately no other seed data in this
//! repo: no demo products, stores, coupons, reviews or users can be
//! seeded from here (W8, 2026-11-28 — demo-data wipe). The empty-DB site
//! needs the taxonomy so a seller can post a product (product create
//! validates the category), while listings stay empty.
//!
//! Run: `cargo run --bin seed` (from `backend/`; reads
//! `seed-taxonomy.json`) or `cargo run --bin seed -- path/to/file.json`.
//! Safe to re-run: every insert is `INSERT OR IGNORE`, so a second run
//! changes nothing. The server never runs this binary on start.
//!
//! NOTE: all SQL here uses runtime `sqlx::query` + `.bind()`, never the
//! `query!` macros — builds must not need a live database at compile time.

use serde::Deserialize;
use sqlx::SqlitePool;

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
        let counts = seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        assert_eq!(counts.categories, 2);
        assert_eq!(count(&pool, "categories").await, 2);
        assert_eq!(count(&pool, "products").await, 0);
        assert_eq!(count(&pool, "stores").await, 0);
        assert_eq!(count(&pool, "users").await, 0);
        assert_eq!(count(&pool, "product_coupons").await, 0);
        // Re-run is idempotent: 0 newly inserted rows.
        let again = seed_taxonomy(&pool, MINI_JSON).await.unwrap();
        assert_eq!(again.categories, 0);
        assert_eq!(count(&pool, "categories").await, 2);
    }
}
