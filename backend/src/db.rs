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
    sqlx::migrate!("./migrations").run(&pool).await?;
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
}
