//! Coins wallet (W6).
//!
//! Frontend rules (`suite.js`): 100 coins = ৳10 off at checkout, at most
//! half the subtotal; daily check-in grants +20; confirm-delivery grants
//! +5. Only the check-in grant is implemented here — coins are SPENT only
//! via checkout (another worker owns checkout / redemption), so this
//! module has no spend endpoint by design.
//!
//! # Balance
//! Balance is ALWAYS recomputed as `SUM(delta)` over `coins_ledger`
//! (`balance_after` is a per-row audit snapshot, never a trusted cached
//! column). There is no balance column anywhere.
//!
//! # Check-in day
//! Once per CALENDAR DAY IN ASIA/DHAKA (`date(at, '+6 hours')` — SQLite
//! shifts the stored UTC timestamp to Dhaka, UTC+6), matching the
//! frontend (B3-14 / B5-03 / B5-04). The rule is backed by the unique
//! index `idx_coins_checkin_dhaka_day` (migration 005), so a concurrent
//! double check-in is a 409, never a 500. A second check-in on the same
//! Dhaka day returns 409 `{"already_checked_in": true, ...}`.
//!
//! # Delivery grant
//! Confirm-delivery grants +5 (`DELIVERY_AMOUNT`). The trigger is the
//! seller marking an order `delivered` — see
//! [`grant_delivery_coins`], called from the seller status endpoint
//! (FX-B4). It is once per order, guarded by an existing-grant check.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, Utc};
use serde::Serialize;
use sqlx::{FromRow, SqlitePool};

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::state::AppState;

/// Daily check-in grant (frontend rule): +20 coins.
pub const CHECKIN_AMOUNT: i64 = 20;
/// Delivery-confirmation grant (frontend rule): +5 coins, once per order.
pub const DELIVERY_AMOUNT: i64 = 5;
/// Recent ledger entries returned by `GET /api/v1/coins`.
const RECENT_LIMIT: i64 = 20;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/coins", get(get_coins))
        .route("/api/v1/coins/check-in", post(check_in))
        .route("/api/v1/coins/ledger", get(get_ledger))
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct LedgerEntry {
    pub id: String,
    pub delta: i64,
    pub reason: String,
    pub order_id: Option<String>,
    pub balance_after: i64,
    pub at: String,
}

#[derive(Debug, Serialize)]
pub struct CoinsSummary {
    pub balance: i64,
    pub ledger: Vec<LedgerEntry>,
}

#[derive(Debug, Serialize)]
pub struct CheckinResult {
    pub checked_in: bool,
    pub amount: i64,
    /// Dhaka calendar date of the check-in (`YYYY-MM-DD`).
    pub date: String,
    pub balance: i64,
}

pub enum CheckinOutcome {
    CheckedIn { balance: i64 },
    AlreadyCheckedIn { balance: i64 },
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Balance = SUM(delta) over the ledger. Never trust a cached column
/// (there is none — `balance_after` is only a per-row audit snapshot).
async fn balance(pool: &SqlitePool, user_id: &str) -> Result<i64> {
    let b: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(delta), 0) FROM coins_ledger WHERE user_id = ?")
            .bind(user_id)
            .fetch_one(pool)
            .await?;
    Ok(b)
}

async fn recent_ledger(pool: &SqlitePool, user_id: &str, limit: i64) -> Result<Vec<LedgerEntry>> {
    let rows = sqlx::query_as::<_, LedgerEntry>(
        "SELECT id, delta, reason, order_id, balance_after, at \
         FROM coins_ledger WHERE user_id = ? ORDER BY at DESC, rowid DESC LIMIT ?",
    )
    .bind(user_id)
    .bind(limit)
    .fetch_all(pool)
    .await?;
    Ok(rows)
}

/// One check-in grant, inside a transaction so two concurrent calls cannot
/// both pay out. Day boundary is Asia/Dhaka (B3-14 / B5-03): the stored
/// UTC `at` is shifted +6h before taking the date, and the 005 unique
/// index on `(user_id, date(at, '+6 hours')) WHERE reason='checkin'`
/// turns any race into a 409 instead of a 500.
/// A busy/snapshot error (a concurrent check-in committing first) is
/// retried, not surfaced as a 500: after the retry the re-read sees the
/// winner's row and returns AlreadyCheckedIn.
async fn do_check_in(pool: &SqlitePool, user_id: &str) -> Result<CheckinOutcome> {
    for _ in 0..3 {
        match do_check_in_once(pool, user_id).await {
            Ok(outcome) => return Ok(outcome),
            Err(e) if is_busy_error(&e) => continue,
            Err(e) => return Err(ApiError::from(e)),
        }
    }
    // Still contended after retries: report as already-checked-in rather
    // than a 500 — the contending writer is a check-in for the same day.
    let balance = balance(pool, user_id).await?;
    Ok(CheckinOutcome::AlreadyCheckedIn { balance })
}

fn is_busy_error(e: &sqlx::Error) -> bool {
    match e {
        sqlx::Error::Database(db) => {
            let m = db.message().to_ascii_lowercase();
            m.contains("locked") || m.contains("busy") || m.contains("snapshot")
        }
        _ => false,
    }
}

async fn do_check_in_once(
    pool: &SqlitePool,
    user_id: &str,
) -> std::result::Result<CheckinOutcome, sqlx::Error> {
    let mut tx = pool.begin().await?;
    let today: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coins_ledger \
         WHERE user_id = ? AND reason = 'checkin' AND date(at, '+6 hours') = date('now', '+6 hours')",
    )
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    let current = {
        let b: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger WHERE user_id = ?",
        )
        .bind(user_id)
        .fetch_one(&mut *tx)
        .await?;
        b
    };
    if today > 0 {
        tx.rollback().await?;
        return Ok(CheckinOutcome::AlreadyCheckedIn { balance: current });
    }
    let new_balance = current + CHECKIN_AMOUNT;
    let inserted = sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after) \
         VALUES (?, ?, ?, 'checkin', NULL, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(CHECKIN_AMOUNT)
    .bind(new_balance)
    .execute(&mut *tx)
    .await;
    match inserted {
        Ok(_) => {}
        Err(e) if is_unique_violation(&e) => {
            // Lost the race to a concurrent check-in for the same Dhaka
            // day (005 unique index): already checked in, not a 500.
            tx.rollback().await?;
            return Ok(CheckinOutcome::AlreadyCheckedIn { balance: current });
        }
        Err(e) => return Err(e),
    }
    tx.commit().await?;
    Ok(CheckinOutcome::CheckedIn {
        balance: new_balance,
    })
}

fn is_unique_violation(e: &sqlx::Error) -> bool {
    match e {
        sqlx::Error::Database(db) => {
            db.is_unique_violation() || db.message().contains("UNIQUE constraint failed")
        }
        _ => false,
    }
}

/// +5 delivery grant, once per order (B5-14). Called by the seller
/// `update_order_status` endpoint when an order transitions to
/// `delivered`, inside the seller's transaction, with the ORDER'S BUYER
/// as `user_id`. Returns `true` when a grant was inserted.
/// The existing-grant check + the caller's status transition make the
/// grant once-per-order; a duplicate call is a no-op.
pub(crate) async fn grant_delivery_coins(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    order_id: &str,
) -> Result<bool> {
    let existing: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coins_ledger \
         WHERE user_id = ? AND order_id = ? AND reason = 'delivery'",
    )
    .bind(user_id)
    .bind(order_id)
    .fetch_one(&mut **tx)
    .await?;
    if existing > 0 {
        return Ok(false);
    }
    let balance: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(delta), 0) FROM coins_ledger WHERE user_id = ?")
            .bind(user_id)
            .fetch_one(&mut **tx)
            .await?;
    sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after) \
         VALUES (?, ?, ?, 'delivery', ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(DELIVERY_AMOUNT)
    .bind(order_id)
    .bind(balance + DELIVERY_AMOUNT)
    .execute(&mut **tx)
    .await?;
    Ok(true)
}

// ---------------------------------------------------------------------------
// Handlers (all auth required via `AuthUser`)
// ---------------------------------------------------------------------------

/// GET /api/v1/coins — `{balance, ledger: recent entries}`.
async fn get_coins(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<CoinsSummary>>> {
    let bal = balance(&state.pool, &auth.user_id).await?;
    let ledger = recent_ledger(&state.pool, &auth.user_id, RECENT_LIMIT).await?;
    Ok(Json(ApiResponse::new(CoinsSummary {
        balance: bal,
        ledger,
    })))
}

/// GET /api/v1/coins/ledger?page= — full ledger, newest first.
async fn get_ledger(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<LedgerEntry>>> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM coins_ledger WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query_as::<_, LedgerEntry>(
        "SELECT id, delta, reason, order_id, balance_after, at \
         FROM coins_ledger WHERE user_id = ? ORDER BY at DESC, rowid DESC LIMIT ? OFFSET ?",
    )
    .bind(&auth.user_id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(Paginated::new(rows, total as u64, &pagination)))
}

/// POST /api/v1/coins/check-in — +20 once per Dhaka calendar day.
/// Second check-in the same day: 409 with `already_checked_in: true`.
/// A successful check-in is a creation: 201 (B5-17).
async fn check_in(State(state): State<AppState>, auth: AuthUser) -> Result<Response> {
    // Dhaka calendar date (UTC+6) — the same day boundary as do_check_in.
    let today = (Utc::now() + Duration::hours(6))
        .format("%Y-%m-%d")
        .to_string();
    match do_check_in(&state.pool, &auth.user_id).await? {
        CheckinOutcome::CheckedIn { balance } => Ok((
            StatusCode::CREATED,
            Json(ApiResponse::new(CheckinResult {
                checked_in: true,
                amount: CHECKIN_AMOUNT,
                date: today,
                balance,
            })),
        )
            .into_response()),
        CheckinOutcome::AlreadyCheckedIn { balance } => Ok((
            StatusCode::CONFLICT,
            Json(serde_json::json!({
                "error": { "code": "conflict", "message": "already checked in today" },
                "already_checked_in": true,
                "balance": balance,
                "date": today,
            })),
        )
            .into_response()),
    }
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite via migrations — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> SqlitePool {
        let dir = std::env::temp_dir().join(format!("nook-w6-coins-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u1','a@t','x','A','buyer')")
            .execute(&pool).await.unwrap();
        pool
    }

    #[tokio::test]
    async fn check_in_once_per_day() {
        let pool = test_pool().await;
        assert_eq!(balance(&pool, "u1").await.unwrap(), 0);
        match do_check_in(&pool, "u1").await.unwrap() {
            CheckinOutcome::CheckedIn { balance: b } => assert_eq!(b, 20),
            other => panic!(
                "first check-in must succeed, got already={}",
                matches!(other, CheckinOutcome::AlreadyCheckedIn { .. })
            ),
        }
        // Second check-in the same UTC day is refused, balance unchanged.
        match do_check_in(&pool, "u1").await.unwrap() {
            CheckinOutcome::AlreadyCheckedIn { balance: b } => assert_eq!(b, 20),
            _ => panic!("second check-in same day must be refused"),
        }
        assert_eq!(balance(&pool, "u1").await.unwrap(), 20);
    }

    #[tokio::test]
    async fn balance_is_recomputed_from_ledger() {
        let pool = test_pool().await;
        // Manual rows (e.g. a delivery grant +5, a spend -100): the balance
        // must be their sum, with no cached column involved.
        for (delta, reason, after) in [
            (20, "checkin", 20),
            (5, "delivery", 25),
            (-100, "redeem", -75),
        ] {
            sqlx::query(
                "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after) \
                 VALUES (?, 'u1', ?, ?, NULL, ?)",
            )
            .bind(uuid::Uuid::new_v4().to_string())
            .bind(delta)
            .bind(reason)
            .bind(after)
            .execute(&pool)
            .await
            .unwrap();
        }
        assert_eq!(balance(&pool, "u1").await.unwrap(), -75);
        let recent = recent_ledger(&pool, "u1", 20).await.unwrap();
        assert_eq!(recent.len(), 3);
    }
}
