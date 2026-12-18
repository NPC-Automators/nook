//! Coins wallet (W6).
//!
//! Frontend rules (`suite.js`): 100 coins = ৳10 off at checkout, at most
//! half the subtotal; daily check-in grants +20; confirm-delivery grants
//! +5; a submitted product review grants +5 (once per review — see
//! [`grant_review_coins`]). Only the check-in grant is implemented here — coins are SPENT only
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
//! Dhaka day returns 409 with the standard `{"error": {...}}` envelope.
//!
//! # Delivery grant
//! Confirm-delivery grants +5 (`DELIVERY_AMOUNT`). The trigger is
//! the buyer confirming receipt (order `completed`) — a seller
//! marking `delivered` alone is seller-attested and grants
//! nothing. Once per order, guarded by an existing-grant check.
//!
//! # Review grant
//! A submitted product review grants +5 (`REVIEW_AMOUNT`), once per
//! review — see [`grant_review_coins`], called from the review create
//! endpoint (Loop 4, F4). The grant is keyed to the review id
//! (`coins_ledger.review_id`, migration 018) and guarded by an
//! existing-grant check plus the partial unique index
//! `idx_coins_review_once`, so editing the same review (PATCH
//! /reviews/:id) never pays twice and a second review on another
//! product pays again.

use axum::extract::{Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{Duration, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::{de_limit, de_page, de_per_page_opt, ApiResponse, Paginated, Pagination};
use crate::ratelimit::{check_rate, limits::COIN_EXCHANGE_PER_MIN};
use crate::state::AppState;

use super::cart::{
    coins_balance as spendable_balance, expired_coins as expired_coins_sum,
    spend_lot_earliest_expiry,
};

/// Daily check-in grant (frontend rule): +20 coins.
pub const CHECKIN_AMOUNT: i64 = 20;
/// Delivery-confirmation grant (frontend rule): +5 coins, once per order.
pub const DELIVERY_AMOUNT: i64 = 5;
/// Submitted-review grant (frontend rule): +5 coins, once per review.
pub const REVIEW_AMOUNT: i64 = 5;
/// Coins earned expire this long after they are granted (migration 007;
/// see the "Coin expiry policy" section in BACKEND.md).
pub const COIN_EXPIRY_MONTHS: i64 = 12;
/// Coins -> coupon exchange rate (frontend rule, confirmed in
/// `suite.js` and `pricing::COINS_PER_STEP`): 100 coins = ৳10 coupon.
pub const EXCHANGE_COINS_PER_STEP: i64 = 100;
pub const EXCHANGE_VALUE_PER_STEP: i64 = 10;
/// An exchanged coupon is valid this long after issue.
pub const EXCHANGE_COUPON_VALID_DAYS: i64 = 30;
/// Recent ledger entries returned by `GET /api/v1/coins`.
const RECENT_LIMIT: i64 = 20;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/coins", get(get_coins))
        .route("/api/v1/coins/check-in", post(check_in))
        .route("/api/v1/coins/exchange", post(exchange_coins))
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
    /// When these coins expire (NULL = never; grandfathered pre-007
    /// earnings and spend/refund rows carry NULL).
    pub expires_at: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct CoinsSummary {
    /// Spendable balance: expired earnings excluded (see
    /// `super::cart::coins_balance`).
    pub balance: i64,
    /// Coins earned but expired — already excluded from `balance`.
    pub expired_coins: i64,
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

/// Balance = SPENDABLE sum of the user's `coins_ledger` deltas
/// (migration 007): expired earnings are excluded, pre-007 earnings
/// without an `expires_at` are grandfathered in. Never trust a cached
/// column (there is none — `balance_after` is only a per-row audit
/// snapshot). The SQL lives in `super::cart::coins_balance`, shared
/// with checkout and cancel-refunds so every spender agrees.
async fn balance(pool: &SqlitePool, user_id: &str) -> Result<i64> {
    Ok(spendable_balance(pool, user_id).await?)
}

async fn recent_ledger(pool: &SqlitePool, user_id: &str, limit: i64) -> Result<Vec<LedgerEntry>> {
    let rows = sqlx::query_as::<_, LedgerEntry>(
        "SELECT id, delta, reason, order_id, balance_after, at, expires_at \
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
///
/// Loop 15 (E8 P3, carried from Loop 12): the transaction is
/// `BEGIN IMMEDIATE` (cart.rs Loop 11 pattern), so contenders queue on
/// the 5 s busy_timeout and then read the winner's committed state
/// instead of snapshot-failing. A busy error that still slips through
/// (a lock holder outliving busy_timeout) is retried with backoff.
/// Exhausting the retries is a retryable "contended" conflict, NEVER
/// AlreadyCheckedIn: the contending writer may not be a check-in at
/// all, and a false already-checked-in silently costs the user that
/// day's grant — a contended conflict lets them retry and still earn it.
async fn do_check_in(pool: &SqlitePool, user_id: &str) -> Result<CheckinOutcome> {
    let mut delay = std::time::Duration::from_millis(50);
    for attempt in 0..4 {
        match do_check_in_once(pool, user_id).await {
            Ok(outcome) => return Ok(outcome),
            Err(e) if is_busy_error(&e) => {
                if attempt < 3 {
                    tokio::time::sleep(delay).await;
                    delay *= 2;
                }
            }
            Err(e) => return Err(ApiError::from(e)),
        }
    }
    Err(ApiError::Conflict(
        "check-in is contended, please try again".into(),
    ))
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
    // BEGIN IMMEDIATE: take the write lock up front so the today/balance
    // reads below see the latest committed state and no other writer can
    // invalidate them before the insert (a deferred read-first tx dies
    // with BUSY_SNAPSHOT, which busy_timeout never covers).
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let today: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coins_ledger \
         WHERE user_id = ? AND reason = 'checkin' AND date(at, '+6 hours') = date('now', '+6 hours')",
    )
    .bind(user_id)
    .fetch_one(&mut *tx)
    .await?;
    let current = spendable_balance(&mut *tx, user_id).await?;
    if today > 0 {
        tx.rollback().await?;
        return Ok(CheckinOutcome::AlreadyCheckedIn { balance: current });
    }
    let new_balance = current + CHECKIN_AMOUNT;
    let inserted = sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
         VALUES (?, ?, ?, 'checkin', NULL, ?, datetime('now', '+12 months'))",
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
            // Re-read the balance AFTER rolling back (Loop 15 E8 P3):
            // `current` predates the winner's commit, so returning it
            // understated the balance by the winner's grant.
            tx.rollback().await?;
            let fresh = spendable_balance(pool, user_id).await?;
            return Ok(CheckinOutcome::AlreadyCheckedIn { balance: fresh });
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
    // P1-15 final gap: earn-credit requires a proven inbox for
    // new accounts (grandfathered pass). The order still
    // delivers; an unverified buyer simply earns no coins.
    if !crate::auth::email_is_verified_conn(&mut **tx, user_id).await? {
        return Ok(false);
    }
    // No delivery coins on seller-attested delivery: only a
    // completed order (buyer confirm-receipt = COD collected)
    // grants, and never for a self-purchase. The seller-delivered
    // caller therefore no-ops; confirm-receipt grants.
    let eligible: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM orders o LEFT JOIN stores s ON s.id = o.store_id \
         WHERE o.id = ? AND o.user_id = ? \
           AND o.status = 'completed' \
           AND (s.owner_user_id IS NULL OR s.owner_user_id <> o.user_id)",
    )
    .bind(order_id)
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?;
    if eligible == 0 {
        return Ok(false);
    }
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
    let balance: i64 = spendable_balance(&mut **tx, user_id).await?;
    sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
         VALUES (?, ?, ?, 'delivery', ?, ?, datetime('now', '+12 months'))",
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

/// +5 review grant, once per review (Loop 4, F4). Called by the review
/// create endpoint when a review is first submitted, inside the same
/// transaction as the review insert, with the REVIEW'S AUTHOR as
/// `user_id`. Returns `true` when a grant was inserted. The grant is
/// keyed to the review id (`coins_ledger.review_id`, migration 018);
/// the existing-grant check plus the partial unique index
/// `idx_coins_review_once` make it once-per-review — editing the same
/// review never re-grants, and a review on another product grants
/// again. A duplicate call is a no-op (returns `false`).
pub(crate) async fn grant_review_coins(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
    review_id: &str,
) -> Result<bool> {
    // P1-15 final gap: earn-credit requires a proven inbox for
    // new accounts (grandfathered pass). The review still posts;
    // an unverified author simply earns no coins.
    if !crate::auth::email_is_verified_conn(&mut **tx, user_id).await? {
        return Ok(false);
    }
    // Security scan 2026-12-16 P1-2 (wash trade): review coins only
    // for a verified purchase — a completed order by the
    // author containing the reviewed product, from a store the
    // author does not own. A review with no such order (or of the
    // author's own product) still posts; it just earns no coins.
    let eligible: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         LEFT JOIN stores s ON s.id = p.store_id \
         JOIN order_items oi ON oi.product_id = r.product_id \
         JOIN orders o ON o.id = oi.order_id \
         WHERE r.id = ? AND r.user_id = ? AND o.user_id = ? \
           AND o.status = 'completed' \
           AND (s.owner_user_id IS NULL OR s.owner_user_id <> ?)",
    )
    .bind(review_id)
    .bind(user_id)
    .bind(user_id)
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?;
    if eligible == 0 {
        return Ok(false);
    }
    let existing: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coins_ledger \
         WHERE user_id = ? AND review_id = ? AND reason = 'review'",
    )
    .bind(user_id)
    .bind(review_id)
    .fetch_one(&mut **tx)
    .await?;
    if existing > 0 {
        return Ok(false);
    }
    let balance: i64 = spendable_balance(&mut **tx, user_id).await?;
    let inserted = sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, review_id, balance_after, expires_at) \
         VALUES (?, ?, ?, 'review', NULL, ?, ?, datetime('now', '+12 months'))",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(REVIEW_AMOUNT)
    .bind(review_id)
    .bind(balance + REVIEW_AMOUNT)
    .execute(&mut **tx)
    .await;
    match inserted {
        Ok(_) => Ok(true),
        Err(e) if is_unique_violation(&e) => Ok(false),
        Err(e) => Err(ApiError::from(e)),
    }
}

// ---------------------------------------------------------------------------
// Handlers (all auth required via `AuthUser`)
// ---------------------------------------------------------------------------

/// GET /api/v1/coins — `{balance, expired_coins, ledger: recent entries}`.
/// `balance` is spendable only; `expired_coins` is what expiry removed.
async fn get_coins(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<CoinsSummary>>> {
    let bal = balance(&state.pool, &auth.user_id).await?;
    let expired = expired_coins_sum(&state.pool, &auth.user_id).await?;
    let ledger = recent_ledger(&state.pool, &auth.user_id, RECENT_LIMIT).await?;
    Ok(Json(ApiResponse::new(CoinsSummary {
        balance: bal,
        expired_coins: expired,
        ledger,
    })))
}

/// Ledger pagination: `page`/`per_page`, plus `limit` as an
/// alias for `per_page` only when `per_page` is absent
/// (Loop 50 precedence, same as /products: explicit
/// `per_page` wins).
/// The frontend sends `?limit=100&page=1` (suite.js) — before
/// Loop 42 `limit` was silently ignored and the ledger always
/// paged at the default 20, truncating the streak/activity
/// view the FE asked 100 rows for.
#[derive(Debug, Clone, Copy, Deserialize)]
pub struct LedgerQuery {
    #[serde(default = "ledger_default_page", deserialize_with = "de_page")]
    pub page: u32,
    #[serde(default, deserialize_with = "de_per_page_opt")]
    pub per_page: Option<u32>,
    #[serde(default, deserialize_with = "de_limit")]
    pub limit: Option<u32>,
}

fn ledger_default_page() -> u32 {
    1
}

impl LedgerQuery {
    fn pagination(&self) -> Pagination {
        Pagination {
            page: self.page,
            per_page: self.per_page.or(self.limit).unwrap_or(20),
        }
    }
}

/// GET /api/v1/coins/ledger?page= — full ledger, newest first.
async fn get_ledger(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<LedgerQuery>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<LedgerEntry>>> {
    // Loop 42 strict params: bogus/sort → 400; page/per_page/
    // limit are the accepted set (FE sends limit+page).
    crate::models::validate_query_params(&raw_query, &["page", "per_page", "limit"])?;
    let pagination = query.pagination();
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM coins_ledger WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query_as::<_, LedgerEntry>(
        "SELECT id, delta, reason, order_id, balance_after, at, expires_at \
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
/// Second check-in the same day: 409 with the standard error envelope
/// (`{"error": {"code": "conflict", "message": "already checked in today"}}`).
/// A successful check-in is a creation: 201 (B5-17).
async fn check_in(State(state): State<AppState>, auth: AuthUser) -> Result<Response> {
    // P1-15 final gap: check-in is an earn-credit claim — new
    // accounts need a proven inbox first (grandfathered pass).
    // Browsing balance/ledger stays open.
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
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
        // Standard envelope only: no extra top-level data fields mixed
        // with the nested `error` (the old shape returned
        // `already_checked_in` / `balance` / `date` alongside it).
        CheckinOutcome::AlreadyCheckedIn { .. } => {
            Err(ApiError::Conflict("already checked in today".into()))
        }
    }
}

/// POST /api/v1/coins/exchange — exchange coins for a coupon.
/// Rate (frontend rule, confirmed): 100 coins = ৳10 coupon value.
/// `coins` must be a multiple of 100, at least 100. The issued coupon
/// is a flat sitewide coupon (`EXCH-<8 hex>`, valid 30 days), bound to
/// exactly this user via `user_coupons` — nobody else can redeem it —
/// and the exchange is recorded in `coin_exchanges`.
///
/// Atomicity: the whole exchange runs in ONE transaction, and the
/// coupon row is inserted FIRST so the transaction holds the SQLite
/// write lock before the balance is read (same write-first pattern as
/// checkout's idempotency reservation, B3-06). A concurrent exchange
/// therefore blocks, then re-reads the post-commit balance and 409s
/// instead of double-spending; a busy/snapshot error is retried.
#[derive(Debug, Deserialize)]
pub struct ExchangeRequest {
    pub coins: i64,
}

#[derive(Debug, Serialize)]
pub struct ExchangeResult {
    pub exchange_id: String,
    pub coins_spent: i64,
    pub coupon_code: String,
    pub coupon_value: i64,
    pub coupon_expires_at: String,
    pub balance: i64,
}

enum ExchangeAttempt {
    Done(ExchangeResult),
    Rejected(ApiError),
}

async fn do_exchange(pool: &SqlitePool, user_id: &str, coins: i64) -> Result<ExchangeResult> {
    for _ in 0..3 {
        match do_exchange_once(pool, user_id, coins).await {
            Ok(ExchangeAttempt::Done(result)) => return Ok(result),
            Ok(ExchangeAttempt::Rejected(err)) => return Err(err),
            Err(e) if is_busy_error(&e) => continue,
            Err(e) => return Err(ApiError::from(e)),
        }
    }
    Err(ApiError::Conflict(
        "coins exchange is contended, please try again".into(),
    ))
}

async fn do_exchange_once(
    pool: &SqlitePool,
    user_id: &str,
    coins: i64,
) -> std::result::Result<ExchangeAttempt, sqlx::Error> {
    let value = coins / EXCHANGE_COINS_PER_STEP * EXCHANGE_VALUE_PER_STEP;
    let coupon_expires_at = (Utc::now() + Duration::days(EXCHANGE_COUPON_VALID_DAYS))
        .format("%Y-%m-%d %H:%M:%S")
        .to_string();
    let mut tx = pool.begin().await?;
    // Write FIRST (coupon row) so this tx holds the write lock before
    // the balance read — a concurrent exchange cannot slip a second
    // spend past the check. Retries on the (negligible) code collision.
    let coupon_id = uuid::Uuid::new_v4().to_string();
    let mut code = String::new();
    let mut inserted = false;
    for _ in 0..3 {
        code = format!(
            "EXCH-{}",
            uuid::Uuid::new_v4().simple().to_string()[..8].to_ascii_uppercase()
        );
        let attempt = sqlx::query(
            "INSERT INTO product_coupons
             (id, product_id, store_id, code, kind, percent, off, min_spend, scope,
              max_discount, expires_at, active, is_select)
             VALUES (?, NULL, NULL, ?, 'flat', 0, ?, 0, 'sitewide', NULL, ?, 1, 0)",
        )
        .bind(&coupon_id)
        .bind(&code)
        .bind(value)
        .bind(&coupon_expires_at)
        .execute(&mut *tx)
        .await;
        match attempt {
            Ok(_) => {
                inserted = true;
                break;
            }
            Err(e) if is_unique_violation(&e) => continue,
            Err(e) => return Err(e),
        }
    }
    if !inserted {
        tx.rollback().await?;
        return Ok(ExchangeAttempt::Rejected(ApiError::Internal(
            "could not issue an exchange coupon".into(),
        )));
    }
    // Coupons OFF (owner decision, migration 055): coin-exchange
    // must not mint an active coupon while OFF. Checked inside
    // the tx after the write-first insert; rollback un-mints it
    // and no coins move.
    let coupons_on: Option<String> = sqlx::query_scalar(
        "SELECT value FROM platform_settings WHERE key = 'coupons_enabled'",
    )
    .fetch_optional(&mut *tx)
    .await?;
    if !matches!(coupons_on.as_deref(), Some("1") | Some("true")) {
        tx.rollback().await?;
        return Ok(ExchangeAttempt::Rejected(ApiError::Conflict(
            "coupons are currently off; coin exchange is unavailable".into(),
        )));
    }
    let current = spendable_balance(&mut *tx, user_id).await?;
    if current < coins {
        tx.rollback().await?;
        return Ok(ExchangeAttempt::Rejected(ApiError::Conflict(format!(
            "insufficient coins balance (have {current}, need {coins})"
        ))));
    }
    // Anti-laundering: the coupon inherits the earliest expiry
    // of the coin lots funding it, capped at the normal 30 days
    // — exchanging coins that expire tomorrow must not mint a
    // fresh 30-day coupon.
    let lot_expiry = spend_lot_earliest_expiry(&mut *tx, user_id, coins).await?;
    let coupon_expires_at = match lot_expiry {
        Some(exp) if exp < coupon_expires_at => exp,
        _ => coupon_expires_at,
    };
    if coupon_expires_at <= Utc::now().format("%Y-%m-%d %H:%M:%S").to_string() {
        tx.rollback().await?;
        return Ok(ExchangeAttempt::Rejected(ApiError::Conflict(
            "these coins have expired".into(),
        )));
    }
    sqlx::query("UPDATE product_coupons SET expires_at = ? WHERE id = ?")
        .bind(&coupon_expires_at)
        .bind(&coupon_id)
        .execute(&mut *tx)
        .await?;
    let new_balance = current - coins;
    // Spend leg: reason 'redeem' (the ledger's CHECK allows
    // checkin/order/delivery/redeem/refund/bonus); the exchange itself
    // is recorded in `coin_exchanges`, not by inventing a new reason.
    sqlx::query(
        "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
         VALUES (?, ?, ?, 'redeem', NULL, ?, NULL)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(-coins)
    .bind(new_balance)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO user_coupons (user_id, coupon_id) VALUES (?, ?)")
        .bind(user_id)
        .bind(&coupon_id)
        .execute(&mut *tx)
        .await?;
    let exchange_id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO coin_exchanges (id, user_id, coupon_id, coins_spent, coupon_value) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&exchange_id)
    .bind(user_id)
    .bind(&coupon_id)
    .bind(coins)
    .bind(value)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(ExchangeAttempt::Done(ExchangeResult {
        exchange_id,
        coins_spent: coins,
        coupon_code: code,
        coupon_value: value,
        coupon_expires_at,
        balance: new_balance,
    }))
}

async fn exchange_coins(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<ExchangeRequest>,
) -> Result<Response> {
    // Abuse cap (2026-11-29 audit): exchanges had no rate limit.
    check_rate("coin-exchange", &auth.user_id, COIN_EXCHANGE_PER_MIN)?;
    if req.coins < EXCHANGE_COINS_PER_STEP || req.coins % EXCHANGE_COINS_PER_STEP != 0 {
        return Err(ApiError::BadRequest(format!(
            "coins must be a multiple of {EXCHANGE_COINS_PER_STEP}, at least {EXCHANGE_COINS_PER_STEP} (100 coins = ৳10 coupon)"
        )));
    }
    // P1-15 final gap: exchanging coins claims a money benefit
    // (a bound coupon) — new accounts need a proven inbox first
    // (grandfathered pass).
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    let result = do_exchange(&state.pool, &auth.user_id, req.coins).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(result))).into_response())
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite via migrations — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;
    use sqlx::Row;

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
        let dir = std::env::temp_dir().join(format!("nook-w6-coins-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        // Coupon tests run with coupons ON; production default
        // is OFF (migration 055), covered by its own test.
        sqlx::query(
            "INSERT INTO platform_settings (key, value) VALUES ('coupons_enabled', '1') \
             ON CONFLICT(key) DO UPDATE SET value = '1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u1','a@t','x','A','buyer')")
            .execute(&pool).await.unwrap();
        // Earn/claim gates require a proven inbox for post-cutoff
        // accounts (P1-15); the fixture buyer is verified. The
        // unverified path has its own test flipping this row.
        sqlx::query(
            "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
             VALUES ('u1', 'a@t', datetime('now'), 'email_token')",
        )
        .execute(&pool)
        .await
        .unwrap();
        (pool, TestDir(dir))
    }

    #[test]
    fn ledger_limit_alias_honoured_l42() {
        // FE sends ?limit=100&page=1 (no per_page): alias applies.
        // Loop 50: explicit per_page wins over limit.
        let q: LedgerQuery = serde_json::from_str(r#"{"limit":100,"page":1}"#).unwrap();
        assert_eq!((q.pagination().page, q.pagination().per_page), (1, 100));
        let q: LedgerQuery = serde_json::from_str(r#"{"per_page":5}"#).unwrap();
        assert_eq!(q.pagination().per_page, 5);
        let q: LedgerQuery = serde_json::from_str(r#"{"per_page":2,"limit":5}"#).unwrap();
        assert_eq!(q.pagination().per_page, 2);
        let q: LedgerQuery = serde_json::from_str(r#"{"per_page":"","limit":5}"#).unwrap();
        assert_eq!(q.pagination().per_page, 5);
        assert!(serde_json::from_str::<LedgerQuery>(r#"{"limit":0}"#).is_err());
    }

    #[tokio::test]
    async fn ledger_strict_params_l42() {
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool.clone());
        for (k, v) in [("bogus", "1"), ("sort", "banana")] {
            let err = get_ledger(
                State(state.clone()),
                auth.clone(),
                Query(LedgerQuery {
                    page: 1,
                    per_page: None,
                    limit: None,
                }),
                Query(vec![(k.into(), v.into())]),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{k}: {err}");
        }
        // FE shape limit=100&page=1 is accepted and honoured.
        let page = get_ledger(
            State(state),
            auth,
            Query(LedgerQuery {
                page: 1,
                per_page: None,
                limit: Some(100),
            }),
            Query(vec![
                ("limit".into(), "100".into()),
                ("page".into(), "1".into()),
            ]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(page.per_page, 100);
    }

    #[tokio::test]
    async fn check_in_once_per_day() {
        let (pool, _dir) = test_pool().await;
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
    async fn parallel_check_ins_grant_exactly_once_with_fresh_balances() {
        // Loop 15 (E8 P3): 8 concurrent check-ins for the same user/day
        // must grant exactly once; every loser reports AlreadyCheckedIn
        // with the FRESH balance (seed 100 + winner's 20 = 120), never
        // the pre-winner 100 and never a false/contended error.
        let (pool, _dir) = test_pool().await;
        seed_coins(&pool, 100).await;
        let mut handles = Vec::new();
        for _ in 0..8 {
            let pool = pool.clone();
            handles.push(tokio::spawn(async move { do_check_in(&pool, "u1").await }));
        }
        let mut granted = 0;
        let mut already = 0;
        for h in handles {
            match h.await.unwrap().expect("check-in must not error") {
                CheckinOutcome::CheckedIn { balance: b } => {
                    granted += 1;
                    assert_eq!(b, 120, "winner balance = seed + grant");
                }
                CheckinOutcome::AlreadyCheckedIn { balance: b } => {
                    already += 1;
                    assert_eq!(b, 120, "loser balance must include winner's grant");
                }
            }
        }
        assert_eq!((granted, already), (1, 7), "exactly one grant");
        let rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM coins_ledger WHERE user_id = 'u1' AND reason = 'checkin'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(rows, 1, "exactly one check-in ledger row");
        assert_eq!(balance(&pool, "u1").await.unwrap(), 120);
    }

    #[tokio::test]
    async fn check_in_waits_out_unrelated_writer_instead_of_false_already() {
        // Loop 15 (E8 P3): contention from a writer that is NOT a
        // check-in must not report AlreadyCheckedIn (that silently
        // costs the day's grant). BEGIN IMMEDIATE queues on
        // busy_timeout, so once the unrelated writer commits the
        // check-in proceeds and grants.
        let (pool, _dir) = test_pool().await;
        let mut holder = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
             VALUES (?, 'u1', 5, 'bonus', NULL, 5, NULL)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .execute(&mut *holder)
        .await
        .unwrap();
        let check_pool = pool.clone();
        let check = tokio::spawn(async move { do_check_in(&check_pool, "u1").await });
        tokio::time::sleep(std::time::Duration::from_millis(500)).await;
        holder.commit().await.unwrap();
        match check.await.unwrap().expect("check-in must not error") {
            CheckinOutcome::CheckedIn { balance: b } => {
                assert_eq!(b, 25, "bonus 5 + check-in grant 20")
            }
            CheckinOutcome::AlreadyCheckedIn { .. } => {
                panic!("unrelated-writer contention must not false-report already checked in")
            }
        }
        assert_eq!(balance(&pool, "u1").await.unwrap(), 25);
    }

    #[tokio::test]
    async fn review_grant_once_per_review() {
        // Loop 4, F4: +5 per submitted review, keyed to the review id —
        // a second grant for the same review is a no-op, a review on
        // another product pays again, and the grant expires in 12 months.
        let (pool, _dir) = test_pool().await;
        // P1-2: grants need a verified purchase — seed another
        // seller's store, two products, a completed order by u1
        // containing both, and u1's reviews of them.
        for q in [
            "INSERT INTO users (id,email,password_hash,name,role) VALUES ('seller1','s@t','x','S','seller')",
            "INSERT INTO stores (id,owner_user_id,name,slug,type,status) VALUES ('st1','seller1','S','st1','marketplace','active')",
            "INSERT INTO products (id,store_id,category,name,price,original,stock,sold) VALUES ('p1','st1','women','A',50,50,8,2),('p2','st1','women','B',50,50,8,2)",
            "INSERT INTO orders (id,user_id,store_id,order_number,status,subtotal,total) VALUES ('o1','u1','st1','N-1','completed',100,100)",
            "INSERT INTO order_items (id,order_id,product_id,name,unit_price,qty,line_total) VALUES ('oi1','o1','p1','A',50,1,50),('oi2','o1','p2','B',50,1,50)",
            "INSERT INTO reviews (id,product_id,user_id,rating,body) VALUES ('r1','p1','u1',5,'ok'),('r2','p2','u1',5,'ok')",
        ] {
            sqlx::query(q).execute(&pool).await.unwrap();
        }
        let mut tx = pool.begin().await.unwrap();
        assert!(grant_review_coins(&mut tx, "u1", "r1").await.unwrap());
        assert!(!grant_review_coins(&mut tx, "u1", "r1").await.unwrap());
        assert!(grant_review_coins(&mut tx, "u1", "r2").await.unwrap());
        tx.commit().await.unwrap();
        assert_eq!(balance(&pool, "u1").await.unwrap(), 10);
        let rows: Vec<(String, i64, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT reason, delta, review_id, expires_at FROM coins_ledger \
             WHERE user_id = 'u1' AND reason = 'review' ORDER BY review_id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].1, REVIEW_AMOUNT);
        assert_eq!(rows[0].2.as_deref(), Some("r1"));
        assert!(rows[0].3.as_deref().is_some_and(|e| e.len() >= 10));
        assert_eq!(rows[1].2.as_deref(), Some("r2"));
    }

    #[tokio::test]
    async fn wash_trade_grants_no_delivery_or_review_coins() {
        // P1-2: self-purchase (buyer owns the store) and
        // not-yet-delivered orders earn no delivery coins; a review
        // with no verified purchase earns no review coins.
        let (pool, _dir) = test_pool().await;
        for q in [
            "INSERT INTO stores (id,owner_user_id,name,slug,type,status) VALUES ('own','u1','Own','own','marketplace','active')",
            "INSERT INTO products (id,store_id,category,name,price,original,stock,sold) VALUES ('p1','own','women','A',50,50,8,2)",
            "INSERT INTO orders (id,user_id,store_id,order_number,status,subtotal,total) VALUES ('self1','u1','own','N-1','completed',100,100),('ship1','u1','own','N-2','shipped',100,100)",
            "INSERT INTO order_items (id,order_id,product_id,name,unit_price,qty,line_total) VALUES ('oi1','self1','p1','A',50,1,50)",
            "INSERT INTO reviews (id,product_id,user_id,rating,body) VALUES ('r1','p1','u1',5,'self')",
        ] {
            sqlx::query(q).execute(&pool).await.unwrap();
        }
        let mut tx = pool.begin().await.unwrap();
        assert!(!grant_delivery_coins(&mut tx, "u1", "self1").await.unwrap());
        assert!(!grant_delivery_coins(&mut tx, "u1", "ship1").await.unwrap());
        assert!(!grant_review_coins(&mut tx, "u1", "r1").await.unwrap());
        tx.commit().await.unwrap();
        assert_eq!(balance(&pool, "u1").await.unwrap(), 0);
    }

    #[tokio::test]
    async fn check_in_second_time_is_standard_409_envelope() {
        let (pool, _dir) = test_pool().await;
        let (state, auth) = test_state(pool.clone());
        let first = check_in(State(state.clone()), auth.clone()).await.unwrap();
        assert_eq!(first.status(), StatusCode::CREATED);
        let err = check_in(State(state), auth).await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        // The rendered envelope is exactly {"error": {...}} — no extra
        // top-level data fields mixed in (the old malformed shape).
        let resp = err.into_response();
        assert_eq!(resp.status(), StatusCode::CONFLICT);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "conflict");
        // Loop 45: wire message is the bare inner text, no
        // Display prefix (see error.rs `ApiError::message`).
        assert_eq!(v["error"]["message"], "already checked in today");
        assert!(v.get("already_checked_in").is_none());
        assert!(v.get("balance").is_none());
        assert!(v.get("date").is_none());
    }

    #[tokio::test]
    async fn balance_is_recomputed_from_ledger() {
        let (pool, _dir) = test_pool().await;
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

    /// Seed `amount` spendable coins for u1 (a grandfathered grant:
    /// no expires_at, so it never expires). Reason 'bonus' — not
    /// 'checkin', so it never collides with the one-check-in-per-day
    /// unique index when a test also inserts a check-in row.
    async fn seed_coins(pool: &SqlitePool, amount: i64) {
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
             VALUES (?, 'u1', ?, 'bonus', NULL, ?, NULL)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(amount)
        .bind(amount)
        .execute(pool)
        .await
        .unwrap();
    }

    fn test_state(pool: SqlitePool) -> (AppState, AuthUser) {
        (
            AppState {
                pool,
                jwt_secret: "test-secret".into(),
            },
            AuthUser {
                user_id: "u1".into(),
                email: "a@t".into(),
                role: "buyer".into(),
            },
        )
    }

    #[tokio::test]
    async fn exchange_100_coins_issues_10_taka_user_bound_coupon() {
        let (pool, _dir) = test_pool().await;
        seed_coins(&pool, 250).await;
        let (state, auth) = test_state(pool.clone());
        let res = exchange_coins(
            State(state.clone()),
            auth.clone(),
            Json(ExchangeRequest { coins: 200 }),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        assert_eq!(balance(&pool, "u1").await.unwrap(), 50);
        // The coupon row: flat ৳20, sitewide, valid 30 days.
        let row = sqlx::query(
            "SELECT kind, off, scope, active FROM product_coupons WHERE code LIKE 'EXCH-%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let kind: String = row.try_get("kind").unwrap();
        let off: i64 = row.try_get("off").unwrap();
        let scope: String = row.try_get("scope").unwrap();
        assert_eq!(kind, "flat");
        assert_eq!(off, 20);
        assert_eq!(scope, "sitewide");
        // Bound to u1 only, and the exchange is recorded.
        let coupon_id: String =
            sqlx::query_scalar("SELECT id FROM product_coupons WHERE code LIKE 'EXCH-%'")
                .fetch_one(&pool)
                .await
                .unwrap();
        let owner: String =
            sqlx::query_scalar("SELECT user_id FROM user_coupons WHERE coupon_id = ?")
                .bind(&coupon_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(owner, "u1");
        let (spent, value): (i64, i64) = sqlx::query_as(
            "SELECT coins_spent, coupon_value FROM coin_exchanges WHERE user_id = 'u1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!((spent, value), (200, 20));
        // The spend leg is in the ledger.
        let spend: i64 = sqlx::query_scalar(
            "SELECT delta FROM coins_ledger WHERE user_id = 'u1' AND reason = 'redeem'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(spend, -200);
    }

    #[tokio::test]
    async fn exchange_rejects_insufficient_balance_and_bad_amounts() {
        let (pool, _dir) = test_pool().await;
        seed_coins(&pool, 50).await;
        let (state, auth) = test_state(pool.clone());
        let err = exchange_coins(
            State(state.clone()),
            auth.clone(),
            Json(ExchangeRequest { coins: 100 }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        assert!(err.to_string().contains("insufficient coins"));
        assert_eq!(balance(&pool, "u1").await.unwrap(), 50);
        // Not a multiple of 100.
        let err = exchange_coins(
            State(state.clone()),
            auth.clone(),
            Json(ExchangeRequest { coins: 150 }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Below the 100-coin minimum.
        let err = exchange_coins(State(state), auth, Json(ExchangeRequest { coins: 0 }))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
    }

    #[tokio::test]
    async fn exchange_cannot_double_spend_the_same_coins() {
        let (pool, _dir) = test_pool().await;
        seed_coins(&pool, 100).await;
        let (state, auth) = test_state(pool.clone());
        exchange_coins(
            State(state.clone()),
            auth.clone(),
            Json(ExchangeRequest { coins: 100 }),
        )
        .await
        .unwrap();
        assert_eq!(balance(&pool, "u1").await.unwrap(), 0);
        let err = exchange_coins(State(state), auth, Json(ExchangeRequest { coins: 100 }))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn expired_coins_are_excluded_from_spendable_balance() {
        let (pool, _dir) = test_pool().await;
        // 500 coins whose expiry is past + 100 grandfathered (NULL expiry).
        sqlx::query(
            "INSERT INTO coins_ledger (id, user_id, delta, reason, order_id, balance_after, expires_at) \
             VALUES (?, 'u1', 500, 'checkin', NULL, 500, '2000-01-01 00:00:00')",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .execute(&pool)
        .await
        .unwrap();
        seed_coins(&pool, 100).await;
        assert_eq!(balance(&pool, "u1").await.unwrap(), 100);
        assert_eq!(expired_coins_sum(&pool, "u1").await.unwrap(), 500);
        // And the expired 500 cannot be exchanged away.
        let (state, auth) = test_state(pool.clone());
        let err = exchange_coins(State(state), auth, Json(ExchangeRequest { coins: 200 }))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn unverified_new_account_cannot_claim_or_earn_coins() {
        // P1-15 final gap: explicit unverified row blocks the
        // check-in earn-credit and the exchange claim, and the
        // delivery grant is skipped (order itself unaffected).
        // Verifying unblocks check-in.
        let (pool, _dir) = test_pool().await;
        seed_coins(&pool, 100).await;
        sqlx::query(
            "UPDATE user_email_verification SET verified_at = NULL, method = 'password' \
             WHERE user_id = 'u1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        for q in [
            "INSERT INTO users (id,email,password_hash,name,role) VALUES ('seller1','s@t','x','S','seller')",
            "INSERT INTO stores (id,owner_user_id,name,slug,type,status) VALUES ('st1','seller1','S','st1','marketplace','active')",
            "INSERT INTO orders (id,user_id,store_id,order_number,status,subtotal,total) VALUES ('o1','u1','st1','N-1','delivered',100,100)",
        ] {
            sqlx::query(q).execute(&pool).await.unwrap();
        }
        let (state, auth) = test_state(pool.clone());
        let err = check_in(State(state.clone()), auth.clone())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err}");
        let err = exchange_coins(
            State(state.clone()),
            auth.clone(),
            Json(ExchangeRequest { coins: 100 }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err}");
        let mut tx = pool.begin().await.unwrap();
        assert!(!grant_delivery_coins(&mut tx, "u1", "o1").await.unwrap());
        tx.commit().await.unwrap();
        assert_eq!(balance(&pool, "u1").await.unwrap(), 100);
        let coupons: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_coupons WHERE code LIKE 'EXCH-%'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(coupons, 0);
        sqlx::query(
            "UPDATE user_email_verification SET verified_at = datetime('now') \
             WHERE user_id = 'u1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let res = check_in(State(state), auth).await.unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        assert_eq!(balance(&pool, "u1").await.unwrap(), 120);
    }

    #[tokio::test]
    async fn checkin_grant_expires_12_months_after_grant() {
        let (pool, _dir) = test_pool().await;
        match do_check_in(&pool, "u1").await.unwrap() {
            CheckinOutcome::CheckedIn { balance: b } => assert_eq!(b, 20),
            _ => panic!("first check-in must succeed"),
        }
        let expires: String = sqlx::query_scalar(
            "SELECT expires_at FROM coins_ledger WHERE user_id = 'u1' AND reason = 'checkin'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let parsed = chrono::NaiveDateTime::parse_from_str(&expires, "%Y-%m-%d %H:%M:%S")
            .expect("expires_at must be a stored datetime");
        let now = Utc::now().naive_utc();
        let months = COIN_EXPIRY_MONTHS;
        assert!(
            parsed > now + Duration::days(30 * months - 2),
            "grant must expire ~{months} months out, got {expires}"
        );
        assert!(parsed < now + Duration::days(30 * months + 40));
    }
    #[tokio::test]
    async fn exchange_blocked_while_coupons_off() {
        let (pool, _dir) = test_pool().await;
        seed_coins(&pool, 500).await;
        sqlx::query(
            "UPDATE platform_settings SET value = '0' WHERE key = 'coupons_enabled'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let err = do_exchange(&pool, "u1", 100).await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // No coupon minted, no coins spent. (Migration 012 seeds
        // the two expired hero coupons, so count only EXCH- rows.)
        let coupons: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM product_coupons WHERE code LIKE 'EXCH-%'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(coupons, 0);
        assert_eq!(balance(&pool, "u1").await.unwrap(), 500);
    }

}
