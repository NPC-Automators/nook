//! Database connection + embedded migrations.
//!
//! DB file: `sqlite://nook.db` next to the binary's working directory
//! (the backend dir when run with `cargo run`). Created if missing;
//! migrations in `migrations/` run on every start.

use sqlx::sqlite::{SqliteConnectOptions, SqlitePoolOptions};
use sqlx::SqlitePool;
use std::str::FromStr;

/// Connect (creating the file if needed) and run all embedded migrations.
pub async fn connect_and_migrate(database_url: &str) -> Result<SqlitePool, sqlx::Error> {
    let options = SqliteConnectOptions::from_str(database_url)?
        .create_if_missing(true)
        // 2026-11-29 audit: the default busy timeout is 0, so any
        // concurrent writer (two checkouts, check-in + checkout) failed
        // instantly with SQLITE_BUSY → 500. Wait up to 5 s instead.
        // WAL lets readers proceed while one writer holds the lock.
        .busy_timeout(std::time::Duration::from_secs(5))
        .journal_mode(sqlx::sqlite::SqliteJournalMode::Wal);
    let pool = SqlitePoolOptions::new()
        .max_connections(5)
        .connect_with(options)
        .await?;
    // Migration 058 rebuilds `products` (status CHECK gains
    // pending_review/rejected). SQLite's table-rebuild procedure
    // requires foreign_keys OFF during the DROP, otherwise inbound
    // ON DELETE CASCADE children (product_variants, product_images,
    // carts, ...) are wiped. sqlx-sqlite always wraps a migration
    // in a transaction (ignoring `-- no-transaction`) and the
    // pragma is a no-op inside one, so run the migrator on a
    // dedicated connection with FK enforcement off, then verify
    // integrity and restore enforcement before the connection
    // returns to the pool.
    {
        let mut conn = pool.acquire().await?;
        sqlx::query("PRAGMA foreign_keys = OFF")
            .execute(&mut *conn)
            .await?;
        let migrated = sqlx::migrate!("./migrations").run(&mut *conn).await;
        let checked = match &migrated {
            Ok(()) => {
                sqlx::query("PRAGMA foreign_key_check")
                    .fetch_all(&mut *conn)
                    .await
                    .map(|rows| rows.len())
            }
            Err(_) => Ok(0),
        };
        // Always restore enforcement, even on failure.
        sqlx::query("PRAGMA foreign_keys = ON")
            .execute(&mut *conn)
            .await?;
        migrated?;
        let violations = checked?;
        if violations > 0 {
            return Err(sqlx::Error::Protocol(format!(
                "foreign_key_check found {violations} violation(s) after migrations"
            )));
        }
    }
    Ok(pool)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Smoke test: migrations run cleanly against a throwaway temp DB.
    #[tokio::test]
    async fn migrations_run_on_temp_db() {
        let dir = std::env::temp_dir().join(format!("nook-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        // All expected tables exist.
        let tables: Vec<String> =
            sqlx::query_scalar("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
                .fetch_all(&pool)
                .await
                .unwrap();
        for expected in [
            "users",
            "stores",
            "categories",
            "products",
            "product_variants",
            "product_attributes",
            "product_images",
            "product_coupons",
            "carts",
            "addresses",
            "payment_methods",
            "orders",
            "order_items",
            "order_status_history",
            "coupons_redemptions",
            "coins_ledger",
            "reviews",
            // 004 (seller) + 005 (round-2 fixes) tables (B5-25): the
            // test used to omit them, so a migration that silently
            // failed to create one would pass unnoticed.
            "seller_drafts",
            "seller_withdrawals",
            "review_helpful",
            "dispute_messages",
            // Slice B4 (migration 010) tables.
            "store_follows",
            "coupon_wallet",
            "ipr_reports",
            "affiliates",
            "disputes",
            "wishlists",
            "notifications",
            // Slice B1 (migration 009): password-reset tokens + notification prefs.
            "password_reset_tokens",
            "notification_preferences",
            // KYC (migration 013): verification record + documents.
            "seller_kyc",
            "seller_kyc_documents",
            // Product Q&A (migration 014, FIX-B1).
            "product_qa",
            // 007 (B3 coupons/coins): exchange + user-bound coupons.
            "coin_exchanges",
            "user_coupons",
        ] {
            assert!(
                tables.iter().any(|t| t == expected),
                "missing table {expected}"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Slice B2 (migration 008): the new order/dispute columns exist.
    #[tokio::test]
    async fn migration_008_b2_columns_exist() {
        let dir = std::env::temp_dir().join(format!("nook-test-b2-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        let order_cols: Vec<String> =
            sqlx::query_scalar("SELECT name FROM pragma_table_info('orders')")
                .fetch_all(&pool)
                .await
                .unwrap();
        for col in [
            "tracking_number",
            "carrier",
            "ship_by",
            "deleted",
            "deleted_at",
        ] {
            assert!(order_cols.iter().any(|c| c == col), "orders missing {col}");
        }
        let dispute_cols: Vec<String> =
            sqlx::query_scalar("SELECT name FROM pragma_table_info('disputes')")
                .fetch_all(&pool)
                .await
                .unwrap();
        for col in [
            "response_due_at",
            "counter_offer_amount",
            "counter_offer_by",
            "counter_offer_status",
            "escalated_at",
        ] {
            assert!(
                dispute_cols.iter().any(|c| c == col),
                "disputes missing {col}"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Run the statements of one migration file (split on `;`) against
    /// a pool — the file itself is the subject under test, so a later
    /// edit to the SQL is covered by the same test.
    async fn run_migration_file(pool: &SqlitePool, sql: &str) {
        // Strip full-line comments FIRST: the header comments contain
        // ';' characters, so splitting before stripping would cut a
        // comment in half and try to execute its tail as SQL.
        let stripped: String = sql
            .lines()
            .filter(|l| !l.trim_start().starts_with("--"))
            .collect::<Vec<_>>()
            .join("\n");
        for stmt in stripped.split(';') {
            let stmt = stmt.trim();
            if stmt.is_empty() {
                continue;
            }
            sqlx::query(stmt).execute(pool).await.unwrap();
        }
    }

    /// L11 P0: migration 021 normalizes every stored max_discount = 0
    /// row to NULL (a 0 cap is never correct).
    #[tokio::test]
    async fn migration_021_normalizes_zero_cap_rows() {
        let dir = std::env::temp_dir().join(format!("nook-test-m21-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        // A 0-cap row inserted AFTER the migration ran (as a pre-021
        // row would have looked) must be normalized by the 021 SQL.
        sqlx::query(
            "INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active) \
             VALUES ('c-zero','ZERO10','percent',10,0,0,'sitewide',0,1), \
                    ('c-cap','CAP10','percent',10,0,0,'sitewide',500,1), \
                    ('c-nocap','NOCAP','percent',10,0,0,'sitewide',NULL,1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        run_migration_file(
            &pool,
            include_str!("../migrations/021_coupon_zero_cap_null.sql"),
        )
        .await;
        let caps: Vec<(String, Option<i64>)> =
            sqlx::query_as("SELECT code, max_discount FROM product_coupons WHERE code IN ('ZERO10','CAP10','NOCAP') ORDER BY code")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            caps,
            vec![
                ("CAP10".to_string(), Some(500)),
                ("NOCAP".to_string(), None),
                ("ZERO10".to_string(), None),
            ],
            "only the 0-cap row may change, and it must become NULL"
        );
        let remaining: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_coupons WHERE max_discount = 0")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(remaining, 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    /// L12 P2: migration 023 recomputes catalogue rating/count from
    /// the reviews table for reviewed products only, and leaves
    /// unreviewed products at 0/0.
    #[tokio::test]
    async fn migration_023_backfills_reviewed_products_only() {
        let dir = std::env::temp_dir().join(format!("nook-test-m23-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES \
             ('u1','a@t','x','A','buyer'), ('u2','b@t','x','B','buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) VALUES ('s1', 'u1', 'S', 's1', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO categories (id, name, parent_id) VALUES ('c', 'C', NULL)")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, rating, reviews_count) \
             VALUES ('p-reviewed', 's1', 'c', 'Reviewed', 100, 100, 5, 0, 0), \
                    ('p-plain', 's1', 'c', 'Plain', 100, 100, 5, 0, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, rating, body) VALUES \
             ('r1','p-reviewed','u1',5,'great'), ('r2','p-reviewed','u2',4,'good')",
        )
        .execute(&pool)
        .await
        .unwrap();
        // Re-run the 023 file itself (it already ran at migrate time,
        // when there were no reviews — this applies it to the rows).
        run_migration_file(
            &pool,
            include_str!("../migrations/023_product_rating_backfill.sql"),
        )
        .await;
        let row: (f64, i64) =
            sqlx::query_as("SELECT rating, reviews_count FROM products WHERE id = 'p-reviewed'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(row, (4.5, 2), "reviewed product takes the live mean/count");
        let plain: (f64, i64) =
            sqlx::query_as("SELECT rating, reviews_count FROM products WHERE id = 'p-plain'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(plain, (0.0, 0), "unreviewed product stays 0/0");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// L11 P2: migration 022 rewrites every dead notification target
    /// to its real commerce.html destination, preserving the order id
    /// on buyer order targets, and leaves NULL (payout) and already
    /// correct targets untouched.
    #[tokio::test]
    async fn migration_022_rewrites_dead_notification_targets() {
        let dir = std::env::temp_dir().join(format!("nook-test-m22-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u1','a@t','x','A','buyer')")
            .execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO notifications (id, user_id, kind, title, target_url) VALUES \
             ('n1','u1','order','cancelled','/seller/orders/ord-1'), \
             ('n2','u1','order','placed','/orders/ord-2'), \
             ('n3','u1','dispute','reply','/disputes/dis-1'), \
             ('n4','u1','dispute','new','/seller/disputes/dis-2'), \
             ('n5','u1','payout','paid',NULL), \
             ('n6','u1','order','new','/commerce.html?view=seller&tab=orders')",
        )
        .execute(&pool)
        .await
        .unwrap();
        run_migration_file(
            &pool,
            include_str!("../migrations/022_notification_targets.sql"),
        )
        .await;
        let targets: Vec<(String, Option<String>)> =
            sqlx::query_as("SELECT id, target_url FROM notifications ORDER BY id")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(
            targets,
            vec![
                (
                    "n1".to_string(),
                    Some("/commerce.html?view=seller&tab=orders".to_string())
                ),
                (
                    "n2".to_string(),
                    Some("/commerce.html?view=order&id=ord-2".to_string())
                ),
                (
                    "n3".to_string(),
                    Some("/commerce.html?view=orders&tab=disputes".to_string())
                ),
                (
                    "n4".to_string(),
                    Some("/commerce.html?view=seller&tab=returns&sub=disputes".to_string())
                ),
                ("n5".to_string(), None),
                (
                    "n6".to_string(),
                    Some("/commerce.html?view=seller&tab=orders".to_string())
                ),
            ]
        );
        let dead: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE target_url LIKE '/seller/orders/%' \
             OR target_url LIKE '/orders/%' OR target_url LIKE '/disputes/%' \
             OR target_url LIKE '/seller/disputes/%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(dead, 0, "no dead target may survive migration 022");
        std::fs::remove_dir_all(&dir).ok();
    }
}
