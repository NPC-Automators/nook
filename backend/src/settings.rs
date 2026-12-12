//! Platform settings (migration 039) — admin-editable values that
//! real calculations read. Defaults match the old code constants, so
//! behaviour is unchanged until an admin edits a value.

use sqlx::SqlitePool;

pub const DEFAULT_COMMISSION_PERCENT: f64 = 5.0;
pub const DEFAULT_FREE_SHIPPING_THRESHOLD: i64 = 1_500;
pub const DEFAULT_BUYER_PROTECTION_DAYS: i64 = 15;
pub const DEFAULT_NON_RECEIPT_DAYS: i64 = 90;

async fn get(pool: &SqlitePool, key: &str) -> Option<String> {
    sqlx::query_scalar("SELECT value FROM platform_settings WHERE key = ?")
        .bind(key)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
}

/// Seller commission percent (e.g. 5 = 5%), clamped to 0..=50.
pub async fn commission_percent(pool: &SqlitePool) -> f64 {
    get(pool, "seller_commission_percent")
        .await
        .and_then(|v| v.parse::<f64>().ok())
        .filter(|v| v.is_finite())
        .map(|v| v.clamp(0.0, 50.0))
        .unwrap_or(DEFAULT_COMMISSION_PERCENT)
}

/// Commission in basis points (500 = 5%) for integer SQL/math.
pub async fn commission_bp(pool: &SqlitePool) -> i64 {
    (commission_percent(pool).await * 100.0).round() as i64
}

/// Marketplace fee on a goods total at `bp` basis points, truncated.
pub fn fee_for_bp(total: i64, bp: i64) -> i64 {
    total.max(0) * bp.max(0) / 10_000
}

pub async fn free_shipping_threshold(pool: &SqlitePool) -> i64 {
    get(pool, "free_shipping_threshold")
        .await
        .and_then(|v| v.parse::<i64>().ok())
        .map(|v| v.clamp(0, 1_000_000))
        .unwrap_or(DEFAULT_FREE_SHIPPING_THRESHOLD)
}

pub async fn buyer_protection_days(pool: &SqlitePool) -> i64 {
    get(pool, "buyer_protection_days")
        .await
        .and_then(|v| v.parse::<i64>().ok())
        .map(|v| v.clamp(1, 365))
        .unwrap_or(DEFAULT_BUYER_PROTECTION_DAYS)
}

pub async fn non_receipt_days(pool: &SqlitePool) -> i64 {
    get(pool, "non_receipt_days")
        .await
        .and_then(|v| v.parse::<i64>().ok())
        .map(|v| v.clamp(1, 730))
        .unwrap_or(DEFAULT_NON_RECEIPT_DAYS)
}
