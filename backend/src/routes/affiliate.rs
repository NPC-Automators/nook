//! Affiliate Center (2026-12-09): links, click tracking, dashboard,
//! earnings, payments and withdrawal requests. Signup / me / stats
//! stay in `slice_b4`; this module is the logged-in center behind
//! them. Mount: [`router()`] carries full `/api/v1/...` paths and is
//! merged in `main.rs`, like `slice_b4`.
//!
//! Honesty rules (no fake money anywhere):
//! * No commission rate is invented: rules start empty and
//!   `affiliates.commission_rate` stays NULL until an admin sets
//!   one. The attribution pipeline (032) records conversions
//!   regardless, but creates commission rows only when a real rate
//!   resolves (product > seller > global rule > affiliate rate).
//! * There is no payout rail (no gateway). A withdrawal
//!   is a recorded REQUEST that stays `pending`; the payments API
//!   says so plainly (`payouts_live: false`,
//!   `min_withdrawal_taka: null` — no threshold has been decided,
//!   so none is invented).
//! * Clicks are real: the public track endpoint writes an
//!   `affiliate_clicks` row (unique click id, visitor hash,
//!   referer/UTM, bot/duplicate flags), sets the JS-readable
//!   `nook_aff_ref` cookie (click id only), upserts the server
//!   attribution record, and bumps counters — one transaction,
//!   only for an ACTIVE link and a valid non-bot click.
//! * Every authenticated read/write is scoped to the caller's own
//!   affiliate record (resolved from the JWT user id). A
//!   client-supplied affiliate id is never accepted. Not enrolled
//!   -> 404; another affiliate's row -> 404 (never 403, so ids are
//!   not an existence oracle).
//! * Definitions: "total earnings" = pending + approved + paid
//!   (rejected rows earned nothing and are reported separately);
//!   conversion rate = orders / clicks * 100 (0 when clicks is 0);
//!   available balance = approved commission minus withdrawals in
//!   ('pending', 'approved', 'paid').

use std::collections::HashMap;
use std::net::SocketAddr;

use axum::extract::{ConnectInfo, Path, Query, State};
use axum::http::HeaderMap;
use axum::http::{header, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::ratelimit::{check_rate, limits::AFFILIATE_PER_MIN};
use crate::state::AppState;

/// Click-counting cap per client IP + link code per minute. A human
/// clicking a shared link never reaches this; a script inflating
/// clicks does. Over the cap the visitor is still redirected — the
/// click just is not counted — so a viral link never breaks.
const TRACK_CLICKS_PER_MIN: u32 = 60;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/affiliate/links", post(create_link).get(list_links))
        .route("/api/v1/affiliate/links/:id", delete(deactivate_link))
        .route("/api/v1/affiliate/track/:code", get(track_link))
        .route("/api/v1/affiliate/dashboard", get(dashboard))
        .route("/api/v1/affiliate/earnings", get(earnings))
        .route("/api/v1/affiliate/payments", get(payments))
        .route("/api/v1/affiliate/withdrawals", post(create_withdrawal))
        .route(
            "/api/v1/affiliate/links/:id/status",
            patch(patch_link_status),
        )
        .route("/api/v1/affiliate/events", post(create_event))
        .route("/api/v1/affiliate/kyc", get(get_kyc).put(submit_kyc))
        .route(
            "/api/v1/affiliate/earnings/export",
            get(export_earnings_csv),
        )
        .route("/api/v1/admin/affiliate-kyc", get(admin_list_kyc))
        .route("/api/v1/admin/affiliate-kyc/:id", patch(admin_review_kyc))
        .route("/api/v1/admin/affiliates", get(admin_list_affiliates))
        .route(
            "/api/v1/admin/affiliates/bulk-approve",
            post(admin_bulk_approve_affiliates),
        )
        .route("/api/v1/admin/affiliates/:id", patch(admin_patch_affiliate))
        .route(
            "/api/v1/admin/affiliate-settings",
            get(admin_get_settings).put(admin_put_settings),
        )
        .route(
            "/api/v1/admin/affiliate-analytics",
            get(admin_affiliate_analytics),
        )
        .route(
            "/api/v1/admin/affiliate-commissions/:id/approve",
            post(admin_approve_commission),
        )
        .route(
            "/api/v1/admin/affiliate-commissions/:id/reject",
            post(admin_reject_commission),
        )
        .route(
            "/api/v1/admin/affiliate-withdrawals",
            get(admin_list_withdrawals),
        )
        .route(
            "/api/v1/admin/affiliate-withdrawals/:id",
            patch(admin_patch_withdrawal),
        )
        .route(
            "/api/v1/admin/affiliate-audit-logs",
            get(admin_list_audit_logs),
        )
        .route(
            "/api/v1/admin/affiliate-commission-rules",
            get(admin_list_rules).post(admin_create_rule),
        )
        .route(
            "/api/v1/admin/affiliate-commission-rules/:id",
            put(admin_update_rule).delete(admin_delete_rule),
        )
        .route("/api/v1/affiliate/commission-tiers", get(commission_tiers))
        .route("/api/v1/affiliate/creatives", get(creatives))
        .route("/api/v1/affiliate/referral", get(referral_info))
        .route("/api/v1/affiliate/referral/claim", post(claim_referral))
        .route("/api/v1/affiliate/campaigns", get(list_campaigns))
        .route(
            "/api/v1/admin/affiliate-campaigns",
            get(admin_list_campaigns).post(admin_create_campaign),
        )
        .route(
            "/api/v1/admin/affiliate-campaigns/:id",
            patch(admin_patch_campaign),
        )
        .route(
            "/api/v1/affiliate/api-tokens",
            post(create_api_token).get(list_api_tokens),
        )
        .route("/api/v1/affiliate/api-tokens/:id", delete(revoke_api_token))
        .route("/api/v1/affiliate/partner/stats", get(partner_stats))
        .route("/api/v1/affiliate/help", get(affiliate_help))
        .route("/api/v1/affiliate/orders", get(affiliate_orders))
        .route("/api/v1/affiliate/analytics", get(affiliate_analytics))
        .route("/api/v1/affiliate/leaderboard", get(affiliate_leaderboard))
        .route(
            "/api/v1/public/affiliate-leaderboard",
            get(public_affiliate_leaderboard),
        )
        .route("/api/v1/affiliate/ab-test", get(affiliate_ab_test))
        .route(
            "/api/v1/affiliate/payouts/:id/receipt",
            get(affiliate_payout_receipt),
        )
        .route("/api/v1/affiliate/campaigns/:id/join", post(join_campaign))
        .route(
            "/api/v1/admin/affiliate-overview",
            get(admin_affiliate_overview),
        )
        .route(
            "/api/v1/admin/affiliate-wallets",
            get(admin_affiliate_wallets),
        )
        .route(
            "/api/v1/admin/affiliate-fraud-signals",
            get(admin_affiliate_fraud_signals),
        )
        .route(
            "/api/v1/admin/affiliate-ranking",
            get(admin_affiliate_ranking),
        )
        .route(
            "/api/v1/admin/affiliate-demo-connections",
            get(admin_demo_connections),
        )
        .route(
            "/api/v1/admin/affiliate-demo-connections/:provider",
            put(admin_put_demo_connection),
        )
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

/// The caller's affiliate record id, or 404 when they never signed
/// up (same message as `slice_b4::affiliate_stats`).
async fn require_affiliate(pool: &SqlitePool, user_id: &str) -> Result<String> {
    sqlx::query_scalar("SELECT id FROM affiliates WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("no affiliate record for this user".into()))
}

/// Status-aware write gates (P1 F-01/F-02, 2026-12-16). Reads of
/// own data stay open for every status; writes do not:
/// * pending: dashboard reads + link management only (CEO rule),
/// * rejected / suspended: read-only own data — no writes,
///   webhooks, tokens, campaigns or tickets (removal-type actions
///   like revoking a token / deactivating a link stay allowed so a
///   banned actor can still switch their own things OFF),
/// * approved: full surface.
///   A suspended USER is refused here too (the JWT extractor already
///   blocks non-admins; this keeps the gate true for every caller).
pub(crate) async fn affiliate_id_status(
    pool: &SqlitePool,
    user_id: &str,
) -> Result<(String, String)> {
    let row = sqlx::query(
        "SELECT a.id, a.status, u.suspended_at FROM affiliates a \
         JOIN users u ON u.id = a.user_id WHERE a.user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("no affiliate record for this user".into()))?;
    if row.try_get::<Option<String>, _>("suspended_at")?.is_some() {
        return Err(ApiError::Forbidden("account is suspended".into()));
    }
    Ok((row.try_get("id")?, row.try_get("status")?))
}

/// Pure status rule, unit-tested: `link_write` allows pending
/// (links are the one pending write), otherwise approved only.
pub(crate) fn affiliate_write_allowed(status: &str, link_write: bool) -> bool {
    status == "approved" || (link_write && status == "pending")
}

pub(crate) async fn require_affiliate_write(
    pool: &SqlitePool,
    user_id: &str,
    link_write: bool,
    action: &str,
) -> Result<String> {
    let (id, status) = affiliate_id_status(pool, user_id).await?;
    if affiliate_write_allowed(&status, link_write) {
        return Ok(id);
    }
    Err(ApiError::Forbidden(format!(
        "affiliate account is {status}: {action} is not available{}",
        if status == "pending" {
            " until approval (dashboard and links stay open while pending)"
        } else {
            "; your own data stays readable"
        }
    )))
}

/// The caller's affiliate (id, status), or None when they have not
/// registered interest yet. Read-only dashboard sections use this so
/// a new/pending user gets an honest empty state with their status
/// instead of a 404 error screen (admin-affiliate bridge fix,
/// 2026-12-13). Write actions still require a record.
async fn optional_affiliate(pool: &SqlitePool, user_id: &str) -> Result<Option<(String, String)>> {
    let row = sqlx::query("SELECT id, status FROM affiliates WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    match row {
        Some(r) => Ok(Some((r.try_get("id")?, r.try_get("status")?))),
        None => Ok(None),
    }
}

/// KYC status for one affiliate: `not_submitted` until they send
/// the form, then `pending` / `approved` / `rejected` from manual
/// admin review (migration 040).
async fn kyc_status(pool: &SqlitePool, affiliate_id: &str) -> Result<String> {
    let status: Option<String> =
        sqlx::query_scalar("SELECT status FROM affiliate_kyc WHERE affiliate_id = ?")
            .bind(affiliate_id)
            .fetch_optional(pool)
            .await?;
    Ok(status.unwrap_or_else(|| "not_submitted".into()))
}

/// CEO rule (2026-12-14): a new affiliate reaches the dashboard at
/// once, but earning and withdrawal both stay locked until the
/// account is approved AND KYC is approved. Dashboard, links and
/// click tracking stay open while pending.
fn earning_ready(affiliate_status: &str, kyc_status: &str) -> bool {
    affiliate_status == "approved" && kyc_status == "approved"
}

// ---------------------------------------------------------------------------
// Program controls (migration 048 `affiliate_program_controls`,
// enforced 2026-12-16). One singleton row: `enabled` (program
// on/off) + `approval_mode` ('manual' | 'auto').
//
// Enforcement when enabled = 0 (earning blocked, nothing removed):
// * new registration interest blocked (main.rs guard on
//   POST /affiliate/signup; the handler itself lives in slice_b4),
// * new link creation blocked (here + studio bulk/clone/partner),
// * commission creation blocked (attribute_order records the
//   conversion but plans no commission),
// * campaign join blocked.
// Deliberately still allowed while off, so nobody's money or
// history is trapped: dashboard/earnings/payments reads, existing
// links and click tracking, admin approval of already-earned
// pending commission, and withdrawal requests against an
// already-approved balance (still approval + KYC gated as before).
//
// approval_mode = 'auto': a NEW registration is approved at once
// (main.rs guard flips the fresh row). KYC is unchanged: earning
// and withdrawal still require approved KYC (CEO middle model,
// 2026-12-14). 'manual' keeps new registrations pending.
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct ProgramControls {
    pub enabled: bool,
    pub approval_mode: String,
}

/// Current controls; a missing row (pre-048 DB) means the historic
/// defaults: program on, manual approval.
pub async fn program_controls(pool: &SqlitePool) -> Result<ProgramControls> {
    let row =
        sqlx::query("SELECT enabled, approval_mode FROM affiliate_program_controls WHERE id = 1")
            .fetch_optional(pool)
            .await?;
    Ok(match row {
        Some(r) => ProgramControls {
            enabled: r.try_get::<i64, _>("enabled").unwrap_or(1) != 0,
            approval_mode: r
                .try_get::<String, _>("approval_mode")
                .unwrap_or_else(|_| "manual".into()),
        },
        None => ProgramControls {
            enabled: true,
            approval_mode: "manual".into(),
        },
    })
}

/// 403 with a clear reason when the program is switched off.
/// `action` names what was attempted, e.g. "creating a new link".
pub async fn require_program_enabled(pool: &SqlitePool, action: &str) -> Result<()> {
    if program_controls(pool).await?.enabled {
        return Ok(());
    }
    Err(ApiError::Forbidden(format!(
        "the affiliate program is currently paused by admin, so {action} is not \
         available right now. Your dashboard, existing links and already-approved \
         balance are unaffected."
    )))
}

/// Orders/clicks as a percentage, 2dp; 0 when there are no clicks
/// (never NaN, never a divide-by-zero).
fn conversion_rate(orders: i64, clicks: i64) -> f64 {
    if clicks <= 0 {
        return 0.0;
    }
    ((orders as f64 / clicks as f64 * 100.0) * 100.0).round() / 100.0
}

/// `days` window bind for `date(created_at) >= date('now', ?)`: the
/// last `days` calendar days INCLUDING today (UTC, matching the
/// `datetime('now')` timestamps the DB writes).
fn window_bind(days: i64) -> String {
    format!("-{} days", days - 1)
}

/// Dashboard/earnings day range: default 30, the UI offers 7/30/90.
/// Other positive values up to a year are accepted rather than
/// breaking the page; nonsense is a 400.
fn valid_days(days: Option<i64>) -> Result<i64> {
    match days {
        None => Ok(30),
        Some(d) if (1..=365).contains(&d) => Ok(d),
        Some(_) => Err(ApiError::BadRequest(
            "days must be between 1 and 365".into(),
        )),
    }
}

#[derive(Debug, Clone, Copy, Default, Serialize)]
pub struct EarningsSummary {
    /// Pending + approved. Rejected commission is excluded — it was
    /// never earned — and reported in its own field.
    pub total_taka: i64,
    pub pending_taka: i64,
    pub approved_taka: i64,
    pub rejected_taka: i64,
    pub reversed_taka: i64,
    pub paid_taka: i64,
}

/// Commission sums by status for one affiliate, optionally limited
/// to the last `days` days (None = all time).
async fn earnings_summary(
    pool: &SqlitePool,
    affiliate_id: &str,
    days: Option<i64>,
) -> Result<EarningsSummary> {
    // Freeze/adjust-effective for live statuses so summary,
    // dashboard, statement and partner totals can never disagree
    // with the withdrawable balance (cross-cutting totals P2).
    // Rejected/reversed stay raw: adjustments must not resurrect
    // money that was never / no longer earned.
    let effective = format!(
        "CASE WHEN c.status IN ('pending', 'approved', 'paid') \
              THEN {} ELSE c.amount_taka END",
        commission_effective_expr("c")
    );
    let rows = match days {
        Some(d) => {
            sqlx::query(&format!(
                "SELECT c.status, COALESCE(SUM({effective}), 0) AS s \
                 FROM affiliate_commissions c \
                 WHERE c.affiliate_id = ? AND date(c.created_at) >= date('now', ?) \
                 GROUP BY c.status"
            ))
            .bind(affiliate_id)
            .bind(window_bind(d))
            .fetch_all(pool)
            .await?
        }
        None => {
            sqlx::query(&format!(
                "SELECT c.status, COALESCE(SUM({effective}), 0) AS s \
                 FROM affiliate_commissions c WHERE c.affiliate_id = ? GROUP BY c.status"
            ))
            .bind(affiliate_id)
            .fetch_all(pool)
            .await?
        }
    };
    let mut summary = EarningsSummary {
        total_taka: 0,
        pending_taka: 0,
        approved_taka: 0,
        rejected_taka: 0,
        reversed_taka: 0,
        paid_taka: 0,
    };
    for row in &rows {
        let amount: i64 = row.try_get("s")?;
        match row.try_get::<String, _>("status")?.as_str() {
            "pending" => summary.pending_taka = amount,
            "approved" => summary.approved_taka = amount,
            "rejected" => summary.rejected_taka = amount,
            "reversed" => summary.reversed_taka = amount,
            "paid" => summary.paid_taka = amount,
            _ => {}
        }
    }
    summary.total_taka = summary.pending_taka + summary.approved_taka + summary.paid_taka;
    Ok(summary)
}

/// Signed admin adjustment total for one commission row (alias
/// `c`): `adjust` rows in `affiliate_commission_adjustments`
/// (migration 048) are signed deltas — positive adds to the
/// commission, negative claws back. They were write-only theatre
/// until the 2026-12-16 P1 fix wired them into every balance read
/// below; this expression is the single canonical definition.
fn commission_adjust_expr(alias: &str) -> String {
    format!(
        "COALESCE((SELECT SUM(adj.amount_taka) \
                     FROM affiliate_commission_adjustments adj \
                    WHERE adj.commission_id = {alias}.id \
                      AND adj.kind = 'adjust'), 0)"
    )
}

/// Amount currently withheld by an admin freeze on one commission
/// row (alias `c`). The LATEST freeze/unfreeze event decides: a
/// `freeze` with amount 0 (the admin UI default) withholds the
/// whole effective commission; a positive amount withholds that
/// much, capped at the effective commission; `unfreeze` releases.
/// A freeze recorded while the commission is still pending takes
/// effect automatically once it matures to approved, because the
/// balance queries join on current status.
fn commission_frozen_expr(alias: &str) -> String {
    let adjust = commission_adjust_expr(alias);
    let latest = |col: &str| {
        format!(
            "(SELECT f.{col} FROM affiliate_commission_adjustments f \
              WHERE f.commission_id = {alias}.id \
                AND f.kind IN ('freeze', 'unfreeze') \
              ORDER BY f.created_at DESC, f.rowid DESC LIMIT 1)"
        )
    };
    format!(
        "(CASE WHEN {kind} = 'freeze' THEN \
            CASE WHEN COALESCE({amount}, 0) > 0 \
                 THEN MIN({amount}, MAX({alias}.amount_taka + {adjust}, 0)) \
                 ELSE MAX({alias}.amount_taka + {adjust}, 0) END \
          ELSE 0 END)",
        kind = latest("kind"),
        amount = latest("amount_taka"),
    )
}

/// Effective (withdrawable) value of one commission row:
/// snapshot amount + signed adjustments − frozen withholding.
/// Every affiliate balance in this module — affiliate-facing
/// available, withdrawal create, admin approve/paid cover check,
/// admin wallets — MUST derive from this one formula so the nets
/// can never disagree again (P1: three different nets).
pub(crate) fn commission_effective_expr(alias: &str) -> String {
    format!(
        "({alias}.amount_taka + {} - {})",
        commission_adjust_expr(alias),
        commission_frozen_expr(alias)
    )
}

/// Withdrawable balance: effective approved/paid commission
/// (snapshot amount + adjustments − frozen, see
/// [`commission_effective_expr`]) minus every withdrawal that is
/// pending, approved or paid (a rejected request frees its
/// amount). `exclude_withdrawal_id` lets the admin approve/paid
/// cover check ignore the withdrawal being decided. Clamped at 0
/// for display/gating; a negative raw value (e.g. clawback after
/// payout) still offsets future earnings because the underlying
/// rows remain in the sum. Generic over the executor so handlers
/// can re-check inside their transaction.
async fn available_taka_excluding<'e, E>(
    exec: E,
    affiliate_id: &str,
    exclude_withdrawal_id: Option<&str>,
) -> Result<i64>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    let sql = format!(
        "SELECT (SELECT COALESCE(SUM({}), 0) FROM affiliate_commissions c \
                  WHERE c.affiliate_id = ? AND c.status IN ('approved', 'paid')) \
              - (SELECT COALESCE(SUM(amount_taka), 0) FROM affiliate_withdrawals \
                  WHERE affiliate_id = ? \
                    AND status IN ('pending', 'approved', 'paid') \
                    AND (? IS NULL OR id <> ?))",
        commission_effective_expr("c")
    );
    let available: i64 = sqlx::query_scalar(&sql)
        .bind(affiliate_id)
        .bind(affiliate_id)
        .bind(exclude_withdrawal_id)
        .bind(exclude_withdrawal_id)
        .fetch_one(exec)
        .await?;
    Ok(available.max(0))
}

async fn available_taka<'e, E>(exec: E, affiliate_id: &str) -> Result<i64>
where
    E: sqlx::Executor<'e, Database = sqlx::Sqlite>,
{
    available_taka_excluding(exec, affiliate_id, None).await
}

/// Migration-050 column probe (seller.rs pattern): the payout
/// snapshot / token-expiry columns exist only after migration
/// 050, so every read/write of them is pragma-checked and a
/// pre-050 DB keeps working on the audit/age fallbacks.
/// `table`/`column` are internal literals, never user input.
async fn table_has_column(
    conn: &mut sqlx::SqliteConnection,
    table: &'static str,
    column: &'static str,
) -> bool {
    sqlx::query_scalar::<_, i64>(&format!(
        "SELECT COUNT(*) FROM pragma_table_info('{table}') WHERE name = '{column}'"
    ))
    .fetch_one(&mut *conn)
    .await
    .unwrap_or(0)
        > 0
}

/// Pool wrapper for [`table_has_column`].
async fn pool_has_column(pool: &SqlitePool, table: &'static str, column: &'static str) -> bool {
    match pool.acquire().await {
        Ok(mut conn) => table_has_column(&mut conn, table, column).await,
        Err(_) => false,
    }
}

/// Payout destination snapshot for one withdrawal: `(kind,
/// account)` as stamped at request time — account from
/// `affiliate_withdrawals.payout_account` (migration 050) when
/// present, kind (and the account, pre-050) from the
/// `withdrawal_requested` audit detail. Never the affiliate's
/// current KYC destination: a later destination change must not
/// redirect or rewrite an earlier request. Legacy rows with no
/// snapshot return `(None, None)` and callers fall back to the
/// current destination explicitly.
async fn withdrawal_payout_snapshot(
    conn: &mut sqlx::SqliteConnection,
    withdrawal_id: &str,
) -> (Option<String>, Option<String>) {
    let audit: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT json_extract(detail, '$.payment_kind'), \
                json_extract(detail, '$.payout_account') \
         FROM affiliate_audit_logs \
         WHERE entity = 'affiliate_withdrawal' AND entity_id = ? \
           AND action = 'withdrawal_requested' AND detail IS NOT NULL \
         ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(withdrawal_id)
    .fetch_optional(&mut *conn)
    .await
    .ok()
    .flatten();
    let (kind, audit_account) = audit.unwrap_or((None, None));
    let column_account = if table_has_column(conn, "affiliate_withdrawals", "payout_account").await
    {
        sqlx::query_scalar::<_, Option<String>>(
            "SELECT payout_account FROM affiliate_withdrawals WHERE id = ?",
        )
        .bind(withdrawal_id)
        .fetch_optional(&mut *conn)
        .await
        .ok()
        .flatten()
        .flatten()
    } else {
        None
    };
    (kind, column_account.or(audit_account))
}

/// Withdrawal gate: only an approved affiliate with approved KYC
/// and a real payout destination on file may request / be approved
/// / be paid. The full destination lives in `affiliate_kyc`
/// (`payment_account`); `payment_methods` only ever stores last4,
/// so it can never be the thing an admin pays to. A KYC resubmit
/// flips status back to pending, which re-blocks payout until the
/// new destination is re-approved (no silent destination swap).
async fn withdrawal_gate(pool: &SqlitePool, affiliate_id: &str) -> Result<()> {
    let row = sqlx::query(
        "SELECT a.status AS aff_status, k.status AS kyc_status, \
                k.payment_kind, k.payment_account \
         FROM affiliates a \
         LEFT JOIN affiliate_kyc k ON k.affiliate_id = a.id \
         WHERE a.id = ?",
    )
    .bind(affiliate_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("affiliate not found".into()))?;
    let aff_status: String = row.try_get("aff_status")?;
    if aff_status != "approved" {
        return Err(ApiError::Forbidden(format!(
            "affiliate is {aff_status}; only an approved affiliate can withdraw"
        )));
    }
    let kyc_status: Option<String> = row.try_get("kyc_status")?;
    let kind: Option<String> = row.try_get("payment_kind")?;
    let account: Option<String> = row.try_get("payment_account")?;
    let has_destination = kind.as_deref().is_some_and(|v| !v.trim().is_empty())
        && account.as_deref().is_some_and(|v| !v.trim().is_empty());
    if kyc_status.as_deref() != Some("approved") || !has_destination {
        return Err(ApiError::Forbidden(
            "approved KYC with a payout destination is required before withdrawal".into(),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct LinkOut {
    pub id: String,
    pub code: String,
    /// Shareable path on the site origin; the frontend prefixes its
    /// own origin when copying/sharing.
    pub path: String,
    pub product_id: Option<String>,
    pub store_id: Option<String>,
    pub category_id: Option<String>,
    pub product_name: Option<String>,
    pub product_image: Option<String>,
    pub label: Option<String>,
    pub clicks: i64,
    /// Attributed orders (pending + approved commission rows for
    /// this link). 0 until the attribution pipeline exists.
    pub orders: i64,
    /// Pending + approved commission for this link, integer taka.
    pub commission_taka: i64,
    pub status: String,
    pub created_at: String,
}

/// Link row + product display fields + live commission aggregates.
/// Orders/commission are computed, never stored counters, so they
/// cannot drift from `affiliate_commissions`.
fn link_select() -> String {
    format!(
        "SELECT l.id, l.code, l.product_id, l.store_id, l.category_id, l.label, l.status, \
        l.clicks, l.created_at, p.name AS product_name, \
        COALESCE(p.image_path, (SELECT url FROM product_images \
            WHERE product_id = p.id ORDER BY position, id LIMIT 1)) AS product_image, \
        (SELECT COUNT(DISTINCT COALESCE(c.order_id, c.id)) \
            FROM affiliate_commissions c \
            WHERE c.link_id = l.id \
              AND c.status IN ('pending', 'approved', 'paid')) AS orders, \
        (SELECT COALESCE(SUM({}), 0) FROM affiliate_commissions c \
            WHERE c.link_id = l.id \
              AND c.status IN ('pending', 'approved', 'paid')) \
            AS commission_taka \
        FROM affiliate_links l LEFT JOIN products p ON p.id = l.product_id",
        commission_effective_expr("c")
    )
}

fn link_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<LinkOut> {
    let code: String = row.try_get("code")?;
    Ok(LinkOut {
        id: row.try_get("id")?,
        path: format!("/api/v1/affiliate/track/{code}"),
        code,
        product_id: row.try_get("product_id")?,
        store_id: row.try_get("store_id")?,
        category_id: row.try_get("category_id")?,
        product_name: row.try_get("product_name")?,
        product_image: row.try_get("product_image")?,
        label: row.try_get("label")?,
        clicks: row.try_get("clicks")?,
        orders: row.try_get("orders")?,
        commission_taka: row.try_get("commission_taka")?,
        status: row.try_get("status")?,
        created_at: row.try_get("created_at")?,
    })
}

async fn fetch_link(pool: &SqlitePool, id: &str) -> Result<LinkOut> {
    let row = sqlx::query(&format!("{} WHERE l.id = ?", link_select()))
        .bind(id)
        .fetch_one(pool)
        .await?;
    link_from_row(&row)
}

/// Short public code `NK-AF-XXXXXX` from an unambiguous alphabet
/// (no 0/O/1/I/L) so a code read aloud or retyped still resolves.
/// Uniqueness is enforced by the DB; the caller retries on clash.
fn new_link_code() -> String {
    const ALPHABET: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    let bytes = Uuid::new_v4().into_bytes();
    let suffix: String = bytes[..6]
        .iter()
        .map(|b| ALPHABET[*b as usize % ALPHABET.len()] as char)
        .collect();
    format!("NK-AF-{suffix}")
}

#[derive(Debug, Deserialize)]
pub struct CreateLinkBody {
    pub product_id: Option<String>,
    pub store_id: Option<String>,
    pub category_id: Option<String>,
    pub label: Option<String>,
}

async fn create_link(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateLinkBody>,
) -> Result<(StatusCode, Json<ApiResponse<LinkOut>>)> {
    let affiliate_id =
        require_affiliate_write(&state.pool, &auth.user_id, true, "creating a link").await?;
    require_program_enabled(&state.pool, "creating a new link").await?;
    let product_id = body
        .product_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(pid) = &product_id {
        // Only a product a buyer can actually see may be promoted:
        // exists, not soft-deleted, status active (same rule as the
        // public catalogue in routes::products).
        let visible: Option<String> = sqlx::query_scalar(
            "SELECT id FROM products \
             WHERE id = ? AND deleted = 0 AND status = 'active'",
        )
        .bind(pid)
        .fetch_optional(&state.pool)
        .await?;
        if visible.is_none() {
            return Err(ApiError::NotFound(format!("product {pid} not found")));
        }
        let category: Option<String> =
            sqlx::query_scalar("SELECT category FROM products WHERE id = ?")
                .bind(pid)
                .fetch_optional(&state.pool)
                .await?
                .flatten();
        if !product_eligible(&state.pool, Some(pid), category.as_deref()).await? {
            return Err(ApiError::Forbidden(
                "this product is not eligible for affiliate promotion".into(),
            ));
        }
    }
    let store_id = body
        .store_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(sid) = &store_id {
        let ok: Option<String> =
            sqlx::query_scalar("SELECT id FROM stores WHERE id = ? AND status = 'active'")
                .bind(sid)
                .fetch_optional(&state.pool)
                .await?;
        if ok.is_none() {
            return Err(ApiError::NotFound(format!("store {sid} not found")));
        }
    }
    let category_id = body
        .category_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(cid) = &category_id {
        let ok: Option<String> = sqlx::query_scalar("SELECT id FROM categories WHERE id = ?")
            .bind(cid)
            .fetch_optional(&state.pool)
            .await?;
        if ok.is_none() {
            return Err(ApiError::NotFound(format!("category {cid} not found")));
        }
        if !product_eligible(&state.pool, None, Some(cid)).await? {
            return Err(ApiError::Forbidden(
                "this category is not eligible for affiliate promotion".into(),
            ));
        }
    }
    let label = body
        .label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(l) = &label {
        if l.chars().count() > 120 {
            return Err(ApiError::BadRequest(
                "label must be at most 120 chars".into(),
            ));
        }
    }
    check_rate("affiliate-link", &auth.user_id, AFFILIATE_PER_MIN)?;
    let id = Uuid::new_v4().to_string();
    // Code collisions are astronomically unlikely (31^6 codes) but
    // the UNIQUE index is the arbiter — retry a few fresh codes
    // instead of surfacing a spurious 409.
    let mut inserted = false;
    for _ in 0..5 {
        match sqlx::query(
            "INSERT INTO affiliate_links (id, affiliate_id, product_id, store_id, category_id, code, label) \
             VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&affiliate_id)
        .bind(&product_id)
        .bind(&store_id)
        .bind(&category_id)
        .bind(new_link_code())
        .bind(&label)
        .execute(&state.pool)
        .await
        {
            Ok(_) => {
                inserted = true;
                break;
            }
            Err(sqlx::Error::Database(db)) if db.is_unique_violation() => continue,
            Err(e) => return Err(e.into()),
        }
    }
    if !inserted {
        return Err(ApiError::Conflict(
            "could not allocate a unique link code; try again".into(),
        ));
    }
    let link = fetch_link(&state.pool, &id).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(link))))
}

#[derive(Debug, Serialize)]
pub struct LinksResponse {
    pub links: Vec<LinkOut>,
    /// False when interest was never registered: links is empty and
    /// the UI shows the register/pending state, not an error.
    pub enrolled: bool,
    pub affiliate_status: Option<String>,
}

async fn list_links(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<LinksResponse>>> {
    let Some((affiliate_id, status)) = optional_affiliate(&state.pool, &auth.user_id).await? else {
        return Ok(Json(ApiResponse::new(LinksResponse {
            links: Vec::new(),
            enrolled: false,
            affiliate_status: None,
        })));
    };
    let rows = sqlx::query(&format!(
        "{} WHERE l.affiliate_id = ? \
         ORDER BY l.created_at DESC, l.rowid DESC LIMIT 500",
        link_select()
    ))
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    let links = rows.iter().map(link_from_row).collect::<Result<Vec<_>>>()?;
    Ok(Json(ApiResponse::new(LinksResponse {
        links,
        enrolled: true,
        affiliate_status: Some(status),
    })))
}

/// Deactivate (soft-delete): the row and its history stay, the
/// track endpoint stops counting and redirects home. Idempotent for
/// the owner; 404 for anyone else's link.
async fn deactivate_link(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<LinkOut>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let done = sqlx::query(
        "UPDATE affiliate_links \
         SET status = 'inactive', updated_at = datetime('now') \
         WHERE id = ? AND affiliate_id = ?",
    )
    .bind(&id)
    .bind(&affiliate_id)
    .execute(&state.pool)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("link {id} not found")));
    }
    let link = fetch_link(&state.pool, &id).await?;
    Ok(Json(ApiResponse::new(link)))
}

// ---------------------------------------------------------------------------
// Public click tracking
// ---------------------------------------------------------------------------

fn redirect(location: String) -> Response {
    // no-store: a browser/CDN-cached 302 would skip the server and
    // the click would never be counted.
    (
        StatusCode::FOUND,
        [
            (header::LOCATION, location),
            (header::CACHE_CONTROL, "no-store".to_string()),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
        ],
    )
        .into_response()
}

/// Minimal percent-encoding for a product id in a query value.
fn encode_query_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

#[derive(Debug, Deserialize)]
pub struct TrackQuery {
    pub utm_source: Option<String>,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
}

/// `GET /affiliate/track/:code` — public, no auth: this is the URL
/// an affiliate shares. An active link records one click (unique
/// click id, visitor hash, referer/UTM, bot/duplicate flags) and
/// 302s to the product page (or home for a general link), setting
/// first-party JS-readable cookies: `nook_aff_ref` = click id (the
/// buyer-side journey gate reads it; nothing sensitive) and
/// `nook_aff_visitor` = random visitor id for unique counting.
/// The server attribution record (first/last click per settings)
/// is the source of truth at conversion time. Unknown/inactive
/// codes 302 home and count nothing. Bot/duplicate clicks are
/// recorded flagged, never counted, and never set attribution.
/// Tracking failures are logged but never block the redirect.
async fn track_link(
    State(state): State<AppState>,
    Path(code): Path<String>,
    Query(query): Query<TrackQuery>,
    headers: HeaderMap,
    peer: Option<ConnectInfo<SocketAddr>>,
) -> Response {
    let code = code.trim().to_ascii_uppercase();
    if code.is_empty() || code.len() > 64 {
        return redirect("/".into());
    }
    let row = match sqlx::query(
        "SELECT l.id, l.affiliate_id, l.product_id, l.store_id, l.category_id, l.status, l.archived, \
                a.status AS affiliate_status \
         FROM affiliate_links l JOIN affiliates a ON a.id = l.affiliate_id \
         WHERE l.code = ?",
    )
    .bind(&code)
    .fetch_optional(&state.pool)
    .await
    {
        Ok(row) => row,
        Err(e) => {
            tracing::error!(error = %e, "affiliate track lookup failed");
            return redirect("/".into());
        }
    };
    let Some(row) = row else {
        return redirect("/".into());
    };
    let (link_id, affiliate_id, product_id, store_id, category_id, status, affiliate_status) =
        match (
            row.try_get::<String, _>("id"),
            row.try_get::<String, _>("affiliate_id"),
            row.try_get::<Option<String>, _>("product_id"),
            row.try_get::<Option<String>, _>("store_id"),
            row.try_get::<Option<String>, _>("category_id"),
            row.try_get::<String, _>("status"),
            row.try_get::<String, _>("affiliate_status"),
        ) {
            (Ok(a), Ok(b), Ok(c), Ok(d), Ok(e), Ok(f), Ok(g)) => (a, b, c, d, e, f, g),
            _ => return redirect("/".into()),
        };
    if status != "active" || row.try_get::<i64, _>("archived").unwrap_or(0) != 0 {
        return redirect("/".into());
    }
    // Product deleted/unpublished after the link was created:
    // never send a buyer to a dead product page, count nothing
    // (same visibility rule as link creation).
    if let Some(pid) = &product_id {
        let visible: Option<String> = sqlx::query_scalar(
            "SELECT id FROM products \
             WHERE id = ? AND deleted = 0 AND status = 'active'",
        )
        .bind(pid)
        .fetch_optional(&state.pool)
        .await
        .unwrap_or(None);
        if visible.is_none() {
            return redirect("/".into());
        }
    }
    let target = if let Some(pid) = &product_id {
        format!("/commerce.html?view=product&id={}", encode_query_value(pid))
    } else if let Some(sid) = &store_id {
        format!("/commerce.html?view=store&id={}", encode_query_value(sid))
    } else if let Some(cid) = &category_id {
        format!(
            "/commerce.html?view=department&id={}",
            encode_query_value(cid)
        )
    } else {
        "/".to_string()
    };
    // Only an approved affiliate earns new attribution: a pending /
    // rejected / suspended (deactivated) affiliate's link still
    // lands the buyer on the product, but counts no click, sets no
    // cookie and steals no existing attribution.
    if affiliate_status != "approved" {
        return redirect(target);
    }
    // Anti-inflation cap per client + code. Over the cap the visitor
    // still lands on the product; only the counting is skipped.
    let client = peer
        .map(|ConnectInfo(addr)| addr.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    if check_rate(
        "affiliate-track",
        &format!("{client}:{code}"),
        TRACK_CLICKS_PER_MIN,
    )
    .is_err()
    {
        return redirect(target);
    }
    let cookie_header = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let visitor_id = cookie_value(cookie_header.as_deref(), VISITOR_COOKIE)
        .filter(|v| v.len() <= 64)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let user_agent = headers
        .get(header::USER_AGENT)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let referer = headers
        .get(header::REFERER)
        .and_then(|v| v.to_str().ok())
        .map(|v| v.chars().take(500).collect::<String>());
    let clean = |v: &Option<String>| {
        v.as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(|s| s.chars().take(120).collect::<String>())
    };
    let click = ClickInput {
        link_id: &link_id,
        affiliate_id: &affiliate_id,
        product_id: &product_id,
        visitor_hash: visitor_hash(&visitor_id),
        // Server-side fingerprint (real client IP via the trusted-
        // proxy peer rewrite + UA): rotating the visitor cookie
        // alone no longer mints a fresh unique visitor / bypasses
        // the duplicate window (click-fraud P2). Hash only, no raw
        // IP/UA is stored.
        fingerprint_hash: visitor_hash(&format!("{client}|{}", user_agent.to_ascii_lowercase())),
        referer,
        utm_source: clean(&query.utm_source),
        utm_medium: clean(&query.utm_medium),
        utm_campaign: clean(&query.utm_campaign),
        is_bot: is_bot_ua(&user_agent),
    };
    match record_click(&state.pool, &click).await {
        Ok(outcome) => {
            let mut resp = redirect(target);
            if outcome.counted {
                let settings = load_settings(&state.pool).await;
                let max_age = settings.cookie_days.max(1) * 86_400;
                // JS-readable on purpose (no HttpOnly): the buyer
                // journey gate checks for an aff/ref cookie. Value
                // is only the click id.
                let secure = if headers
                    .get("x-forwarded-proto")
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| v.eq_ignore_ascii_case("https"))
                {
                    "; Secure"
                } else {
                    ""
                };
                for value in [
                    format!(
                        "{REF_COOKIE}={}; Path=/; Max-Age={max_age}; SameSite=Lax{secure}",
                        outcome.click_id
                    ),
                    format!(
                        "{VISITOR_COOKIE}={visitor_id}; Path=/; Max-Age={max_age}; \
                         SameSite=Lax{secure}"
                    ),
                ] {
                    if let Ok(hv) = axum::http::HeaderValue::from_str(&value) {
                        resp.headers_mut().append(header::SET_COOKIE, hv);
                    }
                }
            }
            resp
        }
        Err(e) => {
            tracing::error!(error = %e, "affiliate click record failed");
            redirect(target)
        }
    }
}

pub struct ClickInput<'a> {
    pub link_id: &'a str,
    pub affiliate_id: &'a str,
    pub product_id: &'a Option<String>,
    pub visitor_hash: String,
    pub fingerprint_hash: String,
    pub referer: Option<String>,
    pub utm_source: Option<String>,
    pub utm_medium: Option<String>,
    pub utm_campaign: Option<String>,
    pub is_bot: bool,
}

pub struct ClickOutcome {
    pub click_id: String,
    pub counted: bool,
    pub is_unique: bool,
}

/// Duplicate window: same visitor + link inside this many seconds
/// is one human double-tap / refresh, flagged and not counted.
const DUPLICATE_WINDOW_SECS: i64 = 30;

async fn record_click(pool: &SqlitePool, click: &ClickInput<'_>) -> Result<ClickOutcome> {
    let settings = load_settings(pool).await;
    let click_id = Uuid::new_v4().to_string();
    let mut tx = pool.begin().await?;
    // Duplicate = same visitor cookie OR same server fingerprint
    // on this link inside the window: clearing/rotating the
    // visitor cookie does not reset it.
    let duplicate: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_clicks \
         WHERE (visitor_hash = ? OR fingerprint_hash = ?) \
           AND link_id = ? AND is_valid = 1 \
           AND created_at >= datetime('now', ?)",
    )
    .bind(&click.visitor_hash)
    .bind(&click.fingerprint_hash)
    .bind(click.link_id)
    .bind(format!("-{DUPLICATE_WINDOW_SECS} seconds"))
    .fetch_one(&mut *tx)
    .await?;
    // Velocity cap per fingerprint+link: cookie rotation can mint
    // at most this many counted clicks per hour from one IP+UA,
    // however many visitor ids it cycles through.
    let velocity: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_clicks \
         WHERE fingerprint_hash = ? AND link_id = ? AND is_valid = 1 \
           AND created_at >= datetime('now', '-1 hour')",
    )
    .bind(&click.fingerprint_hash)
    .bind(click.link_id)
    .fetch_one(&mut *tx)
    .await?;
    let (is_valid, invalid_reason) = if click.is_bot {
        (0, Some("bot"))
    } else if duplicate > 0 {
        (0, Some("duplicate"))
    } else if velocity >= 60 {
        (0, Some("velocity"))
    } else {
        (1, None)
    };
    // Unique = first counted click for this affiliate by visitor
    // cookie AND by server fingerprint.
    let prior: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_clicks \
         WHERE (visitor_hash = ? OR fingerprint_hash = ?) \
           AND affiliate_id = ? AND is_valid = 1",
    )
    .bind(&click.visitor_hash)
    .bind(&click.fingerprint_hash)
    .bind(click.affiliate_id)
    .fetch_one(&mut *tx)
    .await?;
    let is_unique = is_valid == 1 && prior == 0;
    sqlx::query(
        "INSERT INTO affiliate_clicks \
            (id, link_id, affiliate_id, product_id, visitor_hash, \
             fingerprint_hash, referer, \
             utm_source, utm_medium, utm_campaign, is_bot, is_unique, \
             is_valid, invalid_reason) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&click_id)
    .bind(click.link_id)
    .bind(click.affiliate_id)
    .bind(click.product_id)
    .bind(&click.visitor_hash)
    .bind(&click.fingerprint_hash)
    .bind(&click.referer)
    .bind(&click.utm_source)
    .bind(&click.utm_medium)
    .bind(&click.utm_campaign)
    .bind(i64::from(click.is_bot))
    .bind(i64::from(is_unique))
    .bind(is_valid)
    .bind(invalid_reason)
    .execute(&mut *tx)
    .await?;
    if is_valid == 1 {
        sqlx::query(
            "UPDATE affiliate_links SET clicks = clicks + 1, \
             updated_at = datetime('now') WHERE id = ?",
        )
        .bind(click.link_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("UPDATE affiliates SET clicks = clicks + 1 WHERE id = ?")
            .bind(click.affiliate_id)
            .execute(&mut *tx)
            .await?;
        insert_event_tx(
            &mut tx,
            "link_click",
            Some(click.affiliate_id),
            Some(click.link_id),
            Some(&click_id),
            Some(&click.visitor_hash),
            None,
            click.product_id.as_deref(),
            None,
        )
        .await?;
        if is_unique {
            insert_event_tx(
                &mut tx,
                "unique_visitor",
                Some(click.affiliate_id),
                Some(click.link_id),
                Some(&click_id),
                Some(&click.visitor_hash),
                None,
                click.product_id.as_deref(),
                None,
            )
            .await?;
        }
        upsert_attribution_tx(&mut tx, click, &click_id, &settings).await?;
    } else if click.is_bot {
        audit_tx(
            &mut tx,
            None,
            Some(click.affiliate_id),
            "bot_click_flagged",
            Some("affiliate_link"),
            Some(click.link_id),
            None,
        )
        .await?;
    }
    tx.commit().await?;
    Ok(ClickOutcome {
        click_id,
        counted: is_valid == 1,
        is_unique,
    })
}

/// Last-click attribution (P1 #5, 2026-12-18): the newest tracked
/// click ALWAYS wins and replaces any rival affiliate; expiry runs
/// from that click only. The old first_click mode let a rival click
/// refresh the expiry while keeping the original affiliate forever
/// (perpetual attribution), so it is retired: `attribution_model`
/// settings are normalised to last_click in `load_settings`.
/// `first_click_id` is kept only as reporting history while the
/// record is live.
async fn upsert_attribution_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    click: &ClickInput<'_>,
    click_id: &str,
    settings: &Settings,
) -> Result<()> {
    let existing = sqlx::query(
        "SELECT first_click_id, \
                (expires_at > datetime('now')) AS live \
         FROM affiliate_attributions WHERE visitor_hash = ?",
    )
    .bind(&click.visitor_hash)
    .fetch_optional(&mut **tx)
    .await?;
    let expiry = format!("+{} days", settings.attribution_window_days.max(1));
    match existing {
        Some(row) => {
            let live: i64 = row.try_get("live")?;
            let first: Option<String> = if live == 1 {
                row.try_get("first_click_id")?
            } else {
                Some(click_id.to_string())
            };
            sqlx::query(
                "UPDATE affiliate_attributions \
                 SET affiliate_id = ?, link_id = ?, click_id = ?, \
                     first_click_id = ?, last_click_id = ?, \
                     model = 'last_click', \
                     expires_at = datetime('now', ?), \
                     updated_at = datetime('now') \
                 WHERE visitor_hash = ?",
            )
            .bind(click.affiliate_id)
            .bind(click.link_id)
            .bind(click_id)
            .bind(first)
            .bind(click_id)
            .bind(&expiry)
            .bind(&click.visitor_hash)
            .execute(&mut **tx)
            .await?;
        }
        None => {
            sqlx::query(
                "INSERT INTO affiliate_attributions \
                    (id, visitor_hash, affiliate_id, link_id, click_id, \
                     first_click_id, last_click_id, model, expires_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, 'last_click', datetime('now', ?))",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&click.visitor_hash)
            .bind(click.affiliate_id)
            .bind(click.link_id)
            .bind(click_id)
            .bind(click_id)
            .bind(click_id)
            .bind(&expiry)
            .execute(&mut **tx)
            .await?;
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Dashboard
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct DashboardQuery {
    pub days: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct SeriesPoint {
    pub date: String,
    pub clicks: i64,
    pub orders: i64,
}

#[derive(Debug, Serialize)]
pub struct TopProduct {
    pub product_id: String,
    pub name: Option<String>,
    pub image: Option<String>,
    pub clicks: i64,
    pub orders: i64,
    pub conversion_rate: f64,
    pub commission_taka: i64,
}

#[derive(Debug, Serialize)]
pub struct Activity {
    pub kind: String,
    pub text: String,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
pub struct DashboardOut {
    pub enrolled: bool,
    pub affiliate_status: Option<String>,
    /// `not_submitted` / `pending` / `approved` / `rejected`.
    pub kyc_status: Option<String>,
    /// True only when account approval AND KYC approval are done;
    /// commission and withdrawal stay locked until then.
    pub can_earn: bool,
    pub days: i64,
    /// Clicks in the window, from real click events.
    pub clicks: i64,
    /// Attributed orders in the window (pending + approved
    /// commission rows). 0 until attribution exists.
    pub orders: i64,
    /// Pending + approved commission in the window, integer taka.
    pub earnings_taka: i64,
    pub conversion_rate: f64,
    /// One point per day in the window, oldest first, zero-filled
    /// with real zeros (never interpolated).
    pub series: Vec<SeriesPoint>,
    pub top_products: Vec<TopProduct>,
    /// All-time commission summary (a balance, not window-bound —
    /// pending money does not stop being pending outside the chart
    /// range). The windowed figure is `earnings_taka` above.
    pub earnings: EarningsSummary,
    pub recent_activity: Vec<Activity>,
    pub unique_visitors: i64,
    pub product_views: i64,
    pub delivered_orders: i64,
    pub available_balance_taka: i64,
    pub paid_taka: i64,
}

async fn dashboard(
    State(state): State<AppState>,
    Query(query): Query<DashboardQuery>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<DashboardOut>>> {
    let days = valid_days(query.days)?;
    let Some((affiliate_id, affiliate_status)) =
        optional_affiliate(&state.pool, &auth.user_id).await?
    else {
        return Ok(Json(ApiResponse::new(DashboardOut {
            enrolled: false,
            affiliate_status: None,
            kyc_status: None,
            can_earn: false,
            days,
            clicks: 0,
            orders: 0,
            earnings_taka: 0,
            conversion_rate: 0.0,
            series: Vec::new(),
            top_products: Vec::new(),
            earnings: EarningsSummary::default(),
            recent_activity: Vec::new(),
            unique_visitors: 0,
            product_views: 0,
            delivered_orders: 0,
            available_balance_taka: 0,
            paid_taka: 0,
        })));
    };
    lazy_sync(&state.pool, Some(&affiliate_id)).await;
    let window = window_bind(days);
    let pool = &state.pool;

    // Daily clicks + orders for the series and the KPI totals.
    let click_rows = sqlx::query(
        "SELECT date(created_at) AS d, COUNT(*) AS n \
         FROM affiliate_clicks \
         WHERE affiliate_id = ? AND is_valid = 1 \
           AND date(created_at) >= date('now', ?) \
         GROUP BY d",
    )
    .bind(&affiliate_id)
    .bind(&window)
    .fetch_all(pool)
    .await?;
    let order_rows = sqlx::query(&format!(
        "SELECT date(c.created_at) AS d, \
                COUNT(DISTINCT COALESCE(c.order_id, c.id)) AS n, \
                COALESCE(SUM({}), 0) AS s \
         FROM affiliate_commissions c \
         WHERE c.affiliate_id = ? \
           AND c.status IN ('pending', 'approved', 'paid') \
           AND date(c.created_at) >= date('now', ?) \
         GROUP BY d",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .bind(&window)
    .fetch_all(pool)
    .await?;
    let mut clicks_by_date: HashMap<String, i64> = HashMap::new();
    let mut clicks = 0i64;
    for row in &click_rows {
        let n: i64 = row.try_get("n")?;
        clicks += n;
        clicks_by_date.insert(row.try_get("d")?, n);
    }
    let mut orders_by_date: HashMap<String, i64> = HashMap::new();
    let mut orders = 0i64;
    let mut earnings_taka = 0i64;
    for row in &order_rows {
        let n: i64 = row.try_get("n")?;
        orders += n;
        earnings_taka += row.try_get::<i64, _>("s")?;
        orders_by_date.insert(row.try_get("d")?, n);
    }
    let today = chrono::Utc::now().date_naive();
    let series: Vec<SeriesPoint> = (0..days)
        .rev()
        .map(|back| {
            let date = (today - chrono::Duration::days(back))
                .format("%Y-%m-%d")
                .to_string();
            SeriesPoint {
                clicks: clicks_by_date.get(&date).copied().unwrap_or(0),
                orders: orders_by_date.get(&date).copied().unwrap_or(0),
                date,
            }
        })
        .collect();

    // Top products in the window: anything with clicks or orders.
    // UNION of both sources so an ordered-but-unclicked product (or
    // the reverse) still appears with its real zeros.
    let top_rows = sqlx::query(&format!(
        "WITH ids AS ( \
             SELECT product_id FROM affiliate_clicks \
              WHERE affiliate_id = ? AND product_id IS NOT NULL AND is_valid = 1 \
                AND date(created_at) >= date('now', ?) \
             UNION \
             SELECT product_id FROM affiliate_commissions \
              WHERE affiliate_id = ? AND product_id IS NOT NULL \
                AND status IN ('pending', 'approved', 'paid') \
                AND date(created_at) >= date('now', ?) \
         ) \
         SELECT ids.product_id AS product_id, p.name AS name, \
            COALESCE(p.image_path, (SELECT url FROM product_images \
                WHERE product_id = p.id ORDER BY position, id LIMIT 1)) AS image, \
            (SELECT COUNT(*) FROM affiliate_clicks e \
              WHERE e.affiliate_id = ? AND e.product_id = ids.product_id \
                AND e.is_valid = 1 \
                AND date(e.created_at) >= date('now', ?)) AS clicks, \
            (SELECT COUNT(DISTINCT COALESCE(c.order_id, c.id)) \
               FROM affiliate_commissions c \
              WHERE c.affiliate_id = ? AND c.product_id = ids.product_id \
                AND c.status IN ('pending', 'approved', 'paid') \
                AND date(c.created_at) >= date('now', ?)) AS orders, \
            (SELECT COALESCE(SUM({}), 0) FROM affiliate_commissions c \
              WHERE c.affiliate_id = ? AND c.product_id = ids.product_id \
                AND c.status IN ('pending', 'approved', 'paid') \
                AND date(c.created_at) >= date('now', ?)) AS commission_taka \
         FROM ids LEFT JOIN products p ON p.id = ids.product_id \
         ORDER BY clicks DESC, orders DESC, commission_taka DESC \
         LIMIT 5",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .bind(&window)
    .bind(&affiliate_id)
    .bind(&window)
    .bind(&affiliate_id)
    .bind(&window)
    .bind(&affiliate_id)
    .bind(&window)
    .bind(&affiliate_id)
    .bind(&window)
    .fetch_all(pool)
    .await?;
    let mut top_products = Vec::with_capacity(top_rows.len());
    for row in &top_rows {
        let p_clicks: i64 = row.try_get("clicks")?;
        let p_orders: i64 = row.try_get("orders")?;
        top_products.push(TopProduct {
            product_id: row.try_get("product_id")?,
            name: row.try_get("name")?,
            image: row.try_get("image")?,
            clicks: p_clicks,
            orders: p_orders,
            conversion_rate: conversion_rate(p_orders, p_clicks),
            commission_taka: row.try_get("commission_taka")?,
        });
    }

    let earnings = earnings_summary(pool, &affiliate_id, None).await?;
    let recent_activity = recent_activity(pool, &affiliate_id).await?;
    let unique_visitors: i64 = sqlx::query_scalar(
        "SELECT COUNT(DISTINCT visitor_hash) FROM affiliate_clicks \
         WHERE affiliate_id = ? AND is_valid = 1 AND visitor_hash IS NOT NULL \
           AND date(created_at) >= date('now', ?)",
    )
    .bind(&affiliate_id)
    .bind(&window)
    .fetch_one(pool)
    .await?;
    let product_views: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_events \
         WHERE affiliate_id = ? AND kind = 'product_view' \
           AND date(created_at) >= date('now', ?)",
    )
    .bind(&affiliate_id)
    .bind(&window)
    .fetch_one(pool)
    .await?;
    let delivered_orders: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_conversions cv \
         JOIN orders o ON o.id = cv.order_id \
         WHERE cv.affiliate_id = ? \
           AND o.status IN ('delivered', 'completed') \
           AND date(cv.created_at) >= date('now', ?)",
    )
    .bind(&affiliate_id)
    .bind(&window)
    .fetch_one(pool)
    .await?;
    let available_balance_taka = available_taka(pool, &affiliate_id).await?;
    let paid_taka: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(amount_taka), 0) FROM affiliate_withdrawals \
         WHERE affiliate_id = ? AND status = 'paid'",
    )
    .bind(&affiliate_id)
    .fetch_one(pool)
    .await?;

    let kyc = kyc_status(pool, &affiliate_id).await?;
    Ok(Json(ApiResponse::new(DashboardOut {
        enrolled: true,
        can_earn: earning_ready(&affiliate_status, &kyc),
        kyc_status: Some(kyc),
        affiliate_status: Some(affiliate_status),
        days,
        clicks,
        orders,
        earnings_taka,
        conversion_rate: conversion_rate(orders, clicks),
        series,
        top_products,
        earnings,
        recent_activity,
        unique_visitors,
        product_views,
        delivered_orders,
        available_balance_taka,
        paid_taka,
    })))
}

/// Newest real events across commissions, withdrawals, links and
/// clicks (clicks capped so a busy link cannot push money events
/// out of the list). Text is built from the row itself — no sample
/// activity is ever invented.
async fn recent_activity(pool: &SqlitePool, affiliate_id: &str) -> Result<Vec<Activity>> {
    let mut activity: Vec<Activity> = Vec::new();
    let commissions = sqlx::query(
        "SELECT amount_taka, status, created_at FROM affiliate_commissions \
         WHERE affiliate_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10",
    )
    .bind(affiliate_id)
    .fetch_all(pool)
    .await?;
    for row in &commissions {
        let amount: i64 = row.try_get("amount_taka")?;
        let status: String = row.try_get("status")?;
        activity.push(Activity {
            kind: "commission".into(),
            text: format!("Commission of ৳{amount} {status}"),
            created_at: row.try_get("created_at")?,
        });
    }
    let withdrawals = sqlx::query(
        "SELECT amount_taka, status, created_at FROM affiliate_withdrawals \
         WHERE affiliate_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10",
    )
    .bind(affiliate_id)
    .fetch_all(pool)
    .await?;
    for row in &withdrawals {
        let amount: i64 = row.try_get("amount_taka")?;
        let status: String = row.try_get("status")?;
        activity.push(Activity {
            kind: "withdrawal".into(),
            text: format!("Withdrawal of ৳{amount} {status}"),
            created_at: row.try_get("created_at")?,
        });
    }
    let links = sqlx::query(
        "SELECT code, label, created_at FROM affiliate_links \
         WHERE affiliate_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10",
    )
    .bind(affiliate_id)
    .fetch_all(pool)
    .await?;
    for row in &links {
        let code: String = row.try_get("code")?;
        let label: Option<String> = row.try_get("label")?;
        let text = match label {
            Some(l) => format!("Created link {code} ({l})"),
            None => format!("Created link {code}"),
        };
        activity.push(Activity {
            kind: "link_created".into(),
            text,
            created_at: row.try_get("created_at")?,
        });
    }
    let clicks = sqlx::query(
        "SELECT l.code AS code, e.created_at AS created_at \
         FROM affiliate_clicks e \
         JOIN affiliate_links l ON l.id = e.link_id \
         WHERE e.affiliate_id = ? \
         ORDER BY e.created_at DESC, e.rowid DESC LIMIT 5",
    )
    .bind(affiliate_id)
    .fetch_all(pool)
    .await?;
    for row in &clicks {
        let code: String = row.try_get("code")?;
        activity.push(Activity {
            kind: "click".into(),
            text: format!("New click on link {code}"),
            created_at: row.try_get("created_at")?,
        });
    }
    // Stable sort: on equal timestamps the push order above wins
    // (money events before link/click noise).
    activity.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    activity.truncate(10);
    Ok(activity)
}

// ---------------------------------------------------------------------------
// Earnings
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct EarningsQuery {
    pub status: Option<String>,
    pub days: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct EarningRow {
    pub id: String,
    pub date: String,
    pub order_ref: Option<String>,
    pub product_name: Option<String>,
    pub link_code: Option<String>,
    pub amount_taka: i64,
    pub status: String,
}

#[derive(Debug, Serialize)]
pub struct EarningsOut {
    /// Summary over the requested day range (all time when `days`
    /// is omitted). The status filter narrows `history` only, so
    /// the four summary cards always reconcile with each other.
    pub summary: EarningsSummary,
    pub history: Vec<EarningRow>,
    pub enrolled: bool,
    pub affiliate_status: Option<String>,
}

async fn earnings(
    State(state): State<AppState>,
    Query(query): Query<EarningsQuery>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<EarningsOut>>> {
    let Some((affiliate_id, affiliate_status)) =
        optional_affiliate(&state.pool, &auth.user_id).await?
    else {
        return Ok(Json(ApiResponse::new(EarningsOut {
            summary: EarningsSummary::default(),
            history: Vec::new(),
            enrolled: false,
            affiliate_status: None,
        })));
    };
    lazy_sync(&state.pool, Some(&affiliate_id)).await;
    let status = match query.status.as_deref() {
        None | Some("all") => None,
        Some(s @ ("pending" | "approved" | "rejected" | "reversed" | "paid")) => {
            Some(s.to_string())
        }
        Some(_) => {
            return Err(ApiError::BadRequest(
                "status must be all, pending, approved, rejected, reversed or paid".into(),
            ))
        }
    };
    let days = match query.days {
        None => None,
        some => Some(valid_days(some)?),
    };
    let summary = earnings_summary(&state.pool, &affiliate_id, days).await?;

    // Snapshot fields win over joins so history survives the order /
    // product / link being deleted later.
    // Effective amount (freeze/adjust) so history rows sum to
    // the summary cards above them.
    let mut sql = format!(
        "SELECT c.id, c.created_at AS date, \
            COALESCE(c.order_ref, o.order_number) AS order_ref, \
            COALESCE(c.product_name, p.name) AS product_name, \
            l.code AS link_code, \
            CASE WHEN c.status IN ('pending','approved','paid') \
                 THEN {} ELSE c.amount_taka END AS amount_taka, c.status \
         FROM affiliate_commissions c \
         LEFT JOIN orders o ON o.id = c.order_id \
         LEFT JOIN products p ON p.id = c.product_id \
         LEFT JOIN affiliate_links l ON l.id = c.link_id \
         WHERE c.affiliate_id = ?",
        commission_effective_expr("c")
    );
    if status.is_some() {
        sql.push_str(" AND c.status = ?");
    }
    if days.is_some() {
        sql.push_str(" AND date(c.created_at) >= date('now', ?)");
    }
    sql.push_str(" ORDER BY c.created_at DESC, c.rowid DESC LIMIT 200");
    let mut q = sqlx::query(&sql).bind(&affiliate_id);
    if let Some(s) = &status {
        q = q.bind(s);
    }
    if let Some(d) = days {
        q = q.bind(window_bind(d));
    }
    let rows = q.fetch_all(&state.pool).await?;
    let mut history = Vec::with_capacity(rows.len());
    for row in &rows {
        history.push(EarningRow {
            id: row.try_get("id")?,
            date: row.try_get("date")?,
            order_ref: row.try_get("order_ref")?,
            product_name: row.try_get("product_name")?,
            link_code: row.try_get("link_code")?,
            amount_taka: row.try_get("amount_taka")?,
            status: row.try_get("status")?,
        });
    }
    Ok(Json(ApiResponse::new(EarningsOut {
        summary,
        history,
        enrolled: true,
        affiliate_status: Some(affiliate_status),
    })))
}

// ---------------------------------------------------------------------------
// Payments + withdrawal requests
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct MethodOut {
    pub id: String,
    pub kind: String,
    pub label: String,
    /// Masked tail only — `payment_methods` never stores a full
    /// account number (see migration 002), and neither do we.
    pub last4: Option<String>,
    pub is_default: bool,
}

#[derive(Debug, Serialize)]
pub struct WithdrawalOut {
    pub id: String,
    pub amount_taka: i64,
    pub method_id: Option<String>,
    pub method_label: Option<String>,
    pub status: String,
    pub created_at: String,
    pub processed_at: Option<String>,
}

fn withdrawal_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<WithdrawalOut> {
    Ok(WithdrawalOut {
        id: row.try_get("id")?,
        amount_taka: row.try_get("amount_taka")?,
        method_id: row.try_get("payment_method_id")?,
        method_label: row.try_get("method_label")?,
        status: row.try_get("status")?,
        created_at: row.try_get("created_at")?,
        processed_at: row.try_get("processed_at")?,
    })
}

/// Withdrawal row with its display label: the snapshot taken at
/// request time, falling back to the (masked) payment method.
const WITHDRAWAL_SELECT: &str = "SELECT w.id, w.amount_taka, w.payment_method_id, \
    COALESCE(w.method_label, m.label) AS method_label, \
    w.status, w.created_at, w.processed_at \
    FROM affiliate_withdrawals w \
    LEFT JOIN payment_methods m ON m.id = w.payment_method_id";

#[derive(Debug, Serialize)]
pub struct PaymentsOut {
    /// Approved commission minus open/paid withdrawals.
    pub available_taka: i64,
    /// Pending commission — earned but NOT withdrawable until
    /// approved. Never add this to the available figure.
    pub pending_taka: i64,
    /// No minimum has been decided; null rather than an invented
    /// threshold.
    pub min_withdrawal_taka: Option<i64>,
    /// No payout rail exists yet: requests are recorded as
    /// `pending` and no money moves automatically.
    pub payouts_live: bool,
    /// Demo examples only (CEO 2026-12-13), labeled demo in UI.
    pub demo_min_withdrawal_taka: i64,
    pub demo_payout_method: String,
    pub is_demo: bool,
    pub methods: Vec<MethodOut>,
    pub withdrawals: Vec<WithdrawalOut>,
    pub enrolled: bool,
    pub affiliate_status: Option<String>,
    pub kyc_status: Option<String>,
    /// True only when account approval AND KYC approval are done.
    pub can_withdraw: bool,
}

async fn payments(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<PaymentsOut>>> {
    let pool = &state.pool;
    let affiliate = optional_affiliate(pool, &auth.user_id).await?;
    let (affiliate_id, affiliate_status) = match &affiliate {
        Some((id, status)) => (id.clone(), Some(status.clone())),
        None => (String::new(), None),
    };
    if affiliate.is_some() {
        lazy_sync(pool, Some(&affiliate_id)).await;
    }
    let available = if affiliate.is_some() {
        available_taka(pool, &affiliate_id).await?
    } else {
        0
    };
    let summary = earnings_summary(pool, &affiliate_id, None).await?;
    let method_rows = sqlx::query(
        "SELECT id, kind, label, last4, is_default FROM payment_methods \
         WHERE user_id = ? ORDER BY is_default DESC, rowid",
    )
    .bind(&auth.user_id)
    .fetch_all(pool)
    .await?;
    let mut methods = Vec::with_capacity(method_rows.len());
    for row in &method_rows {
        methods.push(MethodOut {
            id: row.try_get("id")?,
            kind: row.try_get("kind")?,
            label: row.try_get("label")?,
            last4: row.try_get("last4")?,
            is_default: row.try_get::<i64, _>("is_default")? != 0,
        });
    }
    let withdrawal_rows = sqlx::query(&format!(
        "{WITHDRAWAL_SELECT} WHERE w.affiliate_id = ? \
         ORDER BY w.created_at DESC, w.rowid DESC LIMIT 100"
    ))
    .bind(&affiliate_id)
    .fetch_all(pool)
    .await?;
    let withdrawals = withdrawal_rows
        .iter()
        .map(withdrawal_from_row)
        .collect::<Result<Vec<_>>>()?;
    let settings = load_settings(pool).await;
    let kyc = if affiliate.is_some() {
        Some(kyc_status(pool, &affiliate_id).await?)
    } else {
        None
    };
    let can_withdraw = match (&affiliate_status, &kyc) {
        (Some(status), Some(kyc)) => earning_ready(status, kyc),
        _ => false,
    };
    Ok(Json(ApiResponse::new(PaymentsOut {
        available_taka: available,
        pending_taka: summary.pending_taka,
        min_withdrawal_taka: settings.min_withdrawal_taka,
        payouts_live: false,
        demo_min_withdrawal_taka: settings.demo_min_withdrawal_taka,
        demo_payout_method: settings.demo_payout_method.clone(),
        is_demo: true,
        methods,
        withdrawals,
        enrolled: affiliate.is_some(),
        affiliate_status,
        kyc_status: kyc,
        can_withdraw,
    })))
}

#[derive(Debug, Deserialize)]
pub struct CreateWithdrawalBody {
    pub amount_taka: i64,
    pub method_id: Option<String>,
}

/// Record a withdrawal REQUEST. There is no payout gateway or
/// ledger behind this: the row is created `pending` and stays
/// pending until a future manual/admin process with a real rail
/// exists. The response never claims money was sent — the frontend
/// must present it as a pending request (see `payouts_live`).
async fn create_withdrawal(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CreateWithdrawalBody>,
) -> Result<(StatusCode, Json<ApiResponse<WithdrawalOut>>)> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    // Approval + KYC gate (CEO 2026-12-14): pending/rejected/
    // suspended accounts and unapproved KYC cannot withdraw, even
    // with an approved balance from earlier.
    let (_, affiliate_status) = optional_affiliate(&state.pool, &auth.user_id)
        .await?
        .ok_or_else(|| ApiError::NotFound("no affiliate record for this user".into()))?;
    if affiliate_status != "approved" {
        return Err(ApiError::Forbidden(format!(
            "affiliate account is {affiliate_status}: approval is required before withdrawal"
        )));
    }
    let kyc = kyc_status(&state.pool, &affiliate_id).await?;
    if kyc != "approved" {
        return Err(ApiError::Forbidden(format!(
            "KYC verification is {kyc}: approved KYC is required before withdrawal"
        )));
    }
    // Money out requires a proven inbox (grandfathered accounts
    // pass inside the helper).
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    if body.amount_taka <= 0 {
        return Err(ApiError::BadRequest(
            "amount_taka must be a positive integer".into(),
        ));
    }
    let max_withdrawal: Option<i64> = sqlx::query_scalar(
        "SELECT max_withdrawal_taka FROM affiliate_program_controls WHERE id = 1",
    )
    .fetch_optional(&state.pool)
    .await
    .ok()
    .flatten()
    .flatten();
    if let Some(max) = max_withdrawal {
        if max > 0 && body.amount_taka > max {
            return Err(ApiError::BadRequest(format!(
                "amount_taka exceeds the maximum withdrawal of ৳{max}"
            )));
        }
    }
    let method_id = body
        .method_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    // A method id that is not the caller's own is a 404, same as a
    // nonexistent one — no existence oracle across users.
    let method_label = match &method_id {
        Some(mid) => {
            let row = sqlx::query(
                "SELECT label, last4 FROM payment_methods \
                 WHERE id = ? AND user_id = ?",
            )
            .bind(mid)
            .bind(&auth.user_id)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| ApiError::NotFound(format!("payment method {mid} not found")))?;
            let label: String = row.try_get("label")?;
            let last4: Option<String> = row.try_get("last4")?;
            Some(match last4 {
                Some(tail) => format!("{label} ••••{tail}"),
                None => label,
            })
        }
        None => None,
    };
    // Re-sync order lifecycle first: a commission whose order was
    // cancelled / refunded since approval must reverse BEFORE the
    // balance check, or cancelled money stays withdrawable.
    sync_lifecycle(&state.pool, Some(&affiliate_id), None).await?;
    withdrawal_gate(&state.pool, &affiliate_id).await?;
    check_rate("affiliate-withdrawal", &auth.user_id, AFFILIATE_PER_MIN)?;

    // Read settings BEFORE opening the tx: querying the pool
    // while holding a tx connection self-deadlocks when pool=5
    // withdrawals race (each holds one connection, waits for a
    // sixth). Everything inside the tx below uses the tx itself.
    let min_withdrawal = load_settings(&state.pool).await.min_withdrawal_taka;
    // Balance check + insert in one transaction; the partial unique
    // index (one pending per affiliate) is the race-proof backstop
    // behind the explicit duplicate check.
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let pending: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_withdrawals \
         WHERE affiliate_id = ? AND status = 'pending'",
    )
    .bind(&affiliate_id)
    .fetch_one(&mut *tx)
    .await?;
    if pending > 0 {
        return Err(ApiError::Conflict(
            "a withdrawal request is already pending".into(),
        ));
    }
    if let Some(min) = min_withdrawal {
        if body.amount_taka < min {
            return Err(ApiError::BadRequest(format!(
                "amount_taka is below the minimum withdrawal of ৳{min}"
            )));
        }
    }
    let available = available_taka(&mut *tx, &affiliate_id).await?;
    if body.amount_taka > available {
        return Err(ApiError::BadRequest(format!(
            "amount_taka exceeds available balance of ৳{available}"
        )));
    }
    // Payout snapshot (migration 050): read the approved-KYC
    // destination inside this transaction and stamp it on the
    // withdrawal row, so a later destination change can never
    // redirect (or rewrite the record of) this request. The
    // gate above already proved an approved destination exists.
    // Pre-050 DBs (no column) rely on the audit-detail snapshot
    // below, written either way as the fallback record.
    let destination: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT payment_kind, payment_account FROM affiliate_kyc \
         WHERE affiliate_id = ?",
    )
    .bind(&affiliate_id)
    .fetch_optional(&mut *tx)
    .await?;
    let (payout_kind, payout_account) = destination.unwrap_or((None, None));
    if table_has_column(&mut tx, "affiliate_withdrawals", "payout_account").await {
        sqlx::query(
            "INSERT INTO affiliate_withdrawals \
                (id, affiliate_id, payment_method_id, method_label, amount_taka, payout_account) \
             VALUES (?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&affiliate_id)
        .bind(&method_id)
        .bind(&method_label)
        .bind(body.amount_taka)
        .bind(&payout_account)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "INSERT INTO affiliate_withdrawals \
                (id, affiliate_id, payment_method_id, method_label, amount_taka) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&affiliate_id)
        .bind(&method_id)
        .bind(&method_label)
        .bind(body.amount_taka)
        .execute(&mut *tx)
        .await?;
    }
    sqlx::query(
        "INSERT INTO affiliate_payouts \
            (id, withdrawal_id, affiliate_id, amount_taka, method_label) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&affiliate_id)
    .bind(body.amount_taka)
    .bind(&method_label)
    .execute(&mut *tx)
    .await?;
    // Audit fallback snapshot (admin-only log): kind + account +
    // amount at request time, keyed by withdrawal id. Admin
    // list/pay show this snapshot, never the then-current KYC
    // destination (see withdrawal_payout_snapshot).
    let snapshot_detail = serde_json::json!({
        "payment_kind": payout_kind,
        "payout_account": payout_account,
        "amount_taka": body.amount_taka,
    })
    .to_string();
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        Some(&affiliate_id),
        "withdrawal_requested",
        Some("affiliate_withdrawal"),
        Some(&id),
        Some(&snapshot_detail),
    )
    .await?;
    tx.commit().await?;

    let row = sqlx::query(&format!("{WITHDRAWAL_SELECT} WHERE w.id = ?"))
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(withdrawal_from_row(&row)?)),
    ))
}

// ---------------------------------------------------------------------------
// Settings, cookies, events, attribution -> conversion -> commission
// ---------------------------------------------------------------------------

pub const REF_COOKIE: &str = "nook_aff_ref";
pub const VISITOR_COOKIE: &str = "nook_aff_visitor";

#[derive(Debug, Clone, Serialize)]
pub struct Settings {
    pub attribution_window_days: i64,
    pub attribution_model: String,
    pub cookie_days: i64,
    pub return_period_days: i64,
    /// Configurable minimum withdrawal. NULL until CEO/Mahin decide
    /// a number; never invented in code (migration 040).
    pub min_withdrawal_taka: Option<i64>,
    /// DEMO minimum withdrawal (CEO 2026-12-13): display example
    /// only until CEO/Mahin decide the real amount. Never used to
    /// approve or block a real withdrawal.
    pub demo_min_withdrawal_taka: i64,
    /// DEMO payout method example: bkash | nagad | bank.
    pub demo_payout_method: String,
    /// Referral commission percent (migration 041). NULL until
    /// CEO/Mahin decide — DECISION-OWED, never invented; referral
    /// rows are only created once an admin sets a real percent.
    pub referral_commission_percent: Option<f64>,
    pub is_demo: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            attribution_window_days: 30,
            attribution_model: "last_click".into(),
            cookie_days: 30,
            return_period_days: 15,
            min_withdrawal_taka: None,
            demo_min_withdrawal_taka: 500,
            demo_payout_method: "bkash".into(),
            referral_commission_percent: None,
            is_demo: true,
        }
    }
}

async fn load_settings(pool: &SqlitePool) -> Settings {
    let row = sqlx::query(
        "SELECT attribution_window_days, attribution_model, cookie_days, \
                return_period_days, min_withdrawal_taka, \
                demo_min_withdrawal_taka, demo_payout_method, \
                referral_commission_percent \
         FROM affiliate_settings WHERE id = 1",
    )
    .fetch_optional(pool)
    .await;
    match row {
        Ok(Some(row)) => Settings {
            attribution_window_days: row.try_get("attribution_window_days").unwrap_or(30),
            // first_click retired (perpetual-attribution P1 #5):
            // stored legacy values normalise to last_click.
            attribution_model: "last_click".into(),
            cookie_days: row.try_get("cookie_days").unwrap_or(30),
            return_period_days: row.try_get("return_period_days").unwrap_or(15),
            min_withdrawal_taka: row.try_get("min_withdrawal_taka").unwrap_or(None),
            demo_min_withdrawal_taka: row.try_get("demo_min_withdrawal_taka").unwrap_or(500),
            demo_payout_method: row
                .try_get("demo_payout_method")
                .unwrap_or_else(|_| "bkash".into()),
            referral_commission_percent: row.try_get("referral_commission_percent").unwrap_or(None),
            is_demo: true,
        },
        _ => Settings::default(),
    }
}

/// One cookie value out of a `Cookie:` header, if present.
pub fn cookie_value(header: Option<&str>, name: &str) -> Option<String> {
    header?.split(';').find_map(|part| {
        let (k, v) = part.trim().split_once('=')?;
        (k.trim() == name && !v.trim().is_empty()).then(|| v.trim().to_string())
    })
}

/// Stable non-reversible visitor fingerprint (two FNV-1a passes
/// with different seeds). Input is a random visitor id, never PII.
pub fn visitor_hash(visitor_id: &str) -> String {
    fn fnv(seed: u64, bytes: &[u8]) -> u64 {
        let mut h = seed;
        for b in bytes {
            h ^= u64::from(*b);
            h = h.wrapping_mul(0x0000_0100_0000_01b3);
        }
        h
    }
    format!(
        "{:016x}{:016x}",
        fnv(0xcbf2_9ce4_8422_2325, visitor_id.as_bytes()),
        fnv(0x8422_2325_cbf2_9ce4, visitor_id.as_bytes())
    )
}

pub fn is_bot_ua(ua: &str) -> bool {
    let ua = ua.to_ascii_lowercase();
    // Empty UA alone is not proof of a bot (some in-app webviews
    // strip it); only known bot/tool signatures are flagged.
    [
        "bot",
        "crawler",
        "spider",
        "headless",
        "curl/",
        "wget",
        "python-requests",
        "scrapy",
        "phantom",
        "selenium",
        "puppeteer",
        "lighthouse",
        "pingdom",
        "uptimerobot",
    ]
    .iter()
    .any(|needle| ua.contains(needle))
}

/// Best-effort audit row outside a transaction (token/referral
/// actions). Failure to log never blocks the action itself.
async fn audit_best_effort(
    pool: &SqlitePool,
    actor: Option<&str>,
    affiliate_id: Option<&str>,
    action: &str,
    entity: Option<&str>,
    entity_id: Option<&str>,
) {
    let _ = sqlx::query(
        "INSERT INTO affiliate_audit_logs \
            (id, actor_user_id, affiliate_id, action, entity, entity_id, detail) \
         VALUES (?, ?, ?, ?, ?, ?, NULL)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(affiliate_id)
    .bind(action)
    .bind(entity)
    .bind(entity_id)
    .execute(pool)
    .await;
}

async fn audit_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    actor: Option<&str>,
    affiliate_id: Option<&str>,
    action: &str,
    entity: Option<&str>,
    entity_id: Option<&str>,
    detail: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO affiliate_audit_logs \
            (id, actor_user_id, affiliate_id, action, entity, entity_id, detail) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(affiliate_id)
    .bind(action)
    .bind(entity)
    .bind(entity_id)
    .bind(detail)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
async fn insert_event_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    kind: &str,
    affiliate_id: Option<&str>,
    link_id: Option<&str>,
    click_id: Option<&str>,
    visitor: Option<&str>,
    user_id: Option<&str>,
    product_id: Option<&str>,
    order_id: Option<&str>,
) -> Result<u64> {
    let done = sqlx::query(
        "INSERT OR IGNORE INTO affiliate_events \
            (id, kind, affiliate_id, link_id, click_id, visitor_hash, \
             user_id, product_id, order_id) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(kind)
    .bind(affiliate_id)
    .bind(link_id)
    .bind(click_id)
    .bind(visitor)
    .bind(user_id)
    .bind(product_id)
    .bind(order_id)
    .execute(&mut **tx)
    .await?;
    Ok(done.rows_affected())
}

#[derive(Debug, Clone)]
pub struct Attribution {
    pub attribution_id: Option<String>,
    pub affiliate_id: String,
    pub link_id: Option<String>,
    pub click_id: Option<String>,
    pub visitor_hash: Option<String>,
    /// True when this came from a tracked click newer than the
    /// live server row: the row must be rewritten (last-click).
    pub is_newer_click: bool,
}

/// Resolve who gets credit (P1 #4/#6, 2026-12-18).
///
/// ONLY a tracked click creates attribution: the live server
/// attribution row written by `GET /affiliate/track/:code`, or a
/// `ref` that is the id of a valid tracked click belonging to
/// THIS visitor cookie. A bare `?ref=<link code>` or
/// `?ref=<affiliate code>` landing creates nothing — codes are
/// public (shop/leaderboard), so honouring them was cookie
/// stuffing: any site could plant 30-day attribution on a visitor
/// who never clicked the affiliate's link. Shop/product links
/// must therefore point at the track URL, not carry `?ref=code`.
///
/// Last-click agreement: when the presented click id is newer
/// than the click behind the live server row, the newer click
/// wins (and `record_journey_event` persists it), so the REF
/// cookie and server credit can never disagree with the new
/// affiliate silently losing.
async fn resolve_attribution(
    pool: &SqlitePool,
    cookie_header: Option<&str>,
    ref_hint: Option<&str>,
) -> Option<Attribution> {
    let settings = load_settings(pool).await;
    let visitor = cookie_value(cookie_header, VISITOR_COOKIE)
        .filter(|v| v.len() <= 64)
        .map(|v| visitor_hash(&v));
    // No visitor cookie = no tracked-click identity to bind to.
    let vh = visitor.as_ref()?;
    let live = sqlx::query(
        "SELECT t.id, t.affiliate_id, t.link_id, t.click_id, t.updated_at \
         FROM affiliate_attributions t \
         JOIN affiliates a ON a.id = t.affiliate_id AND a.status = 'approved' \
         JOIN users u ON u.id = a.user_id AND u.suspended_at IS NULL \
         WHERE t.visitor_hash = ? AND t.expires_at > datetime('now')",
    )
    .bind(vh)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    let ref_value = ref_hint
        .map(str::trim)
        .filter(|s| !s.is_empty() && s.len() <= 64)
        .map(str::to_string)
        .or_else(|| cookie_value(cookie_header, REF_COOKIE));
    // Tracked-click form only, and the click must belong to this
    // visitor: a click id copied onto someone else's browser
    // (different visitor cookie) resolves to nothing.
    let click = match &ref_value {
        Some(rv) => sqlx::query(
            "SELECT c.id, c.affiliate_id, c.link_id, c.created_at \
             FROM affiliate_clicks c \
             JOIN affiliates a ON a.id = c.affiliate_id AND a.status = 'approved' \
             JOIN users u ON u.id = a.user_id AND u.suspended_at IS NULL \
             WHERE c.id = ? AND c.is_valid = 1 AND c.visitor_hash = ? \
               AND c.created_at >= datetime('now', ?)",
        )
        .bind(rv)
        .bind(vh)
        .bind(format!("-{} days", settings.attribution_window_days.max(1)))
        .fetch_optional(pool)
        .await
        .ok()
        .flatten(),
        None => None,
    };
    if let Some(c) = &click {
        let click_id: Option<String> = c.try_get("id").ok();
        let click_at: String = c.try_get("created_at").unwrap_or_default();
        let live_click: Option<String> = live
            .as_ref()
            .and_then(|r| r.try_get::<Option<String>, _>("click_id").ok().flatten());
        let live_at: String = live
            .as_ref()
            .and_then(|r| r.try_get::<String, _>("updated_at").ok())
            .unwrap_or_default();
        // Newer tracked click steals (last-click); the same click
        // or an older one leaves the live row in charge.
        if live.is_none() || (click_id != live_click && click_at >= live_at) {
            return Some(Attribution {
                attribution_id: live
                    .as_ref()
                    .and_then(|r| r.try_get::<String, _>("id").ok()),
                affiliate_id: c.try_get("affiliate_id").ok()?,
                link_id: c.try_get("link_id").ok().flatten(),
                click_id,
                visitor_hash: visitor,
                is_newer_click: true,
            });
        }
    }
    let row = live?;
    Some(Attribution {
        attribution_id: row.try_get("id").ok(),
        affiliate_id: row.try_get("affiliate_id").ok()?,
        link_id: row.try_get("link_id").ok().flatten(),
        click_id: row.try_get("click_id").ok().flatten(),
        visitor_hash: visitor,
        is_newer_click: false,
    })
}

// --- Frontend journey events ----------------------------------------------

#[derive(Debug, Deserialize)]
pub struct CreateEventBody {
    pub kind: String,
    pub product_id: Option<String>,
    pub order_id: Option<String>,
    /// Extra ref: a tracked click id only (P1 #4). Bare link /
    /// affiliate codes create no attribution.
    #[serde(default)]
    pub r#ref: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EventOut {
    pub recorded: bool,
    pub attributed: bool,
    pub kind: String,
}

/// POST /affiliate/events — buyer journey kinds only. Lifecycle
/// kinds (delivered/cancelled/...) are server-written from real
/// order state and are rejected here so clients cannot fake them.
/// Public like track (guests browse too), rate-limited, attribution
/// comes from the server cookie / ref, never a client affiliate id.
async fn create_event(
    State(state): State<AppState>,
    headers: HeaderMap,
    peer: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<CreateEventBody>,
) -> Result<Response> {
    let kind = body.kind.trim();
    if !matches!(kind, "product_view" | "add_to_cart" | "checkout_started") {
        return Err(ApiError::BadRequest(
            "kind must be product_view, add_to_cart or checkout_started".into(),
        ));
    }
    let product_id = body
        .product_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(pid) = &product_id {
        let exists: Option<String> = sqlx::query_scalar("SELECT id FROM products WHERE id = ?")
            .bind(pid)
            .fetch_optional(&state.pool)
            .await?;
        if exists.is_none() {
            return Err(ApiError::NotFound(format!("product {pid} not found")));
        }
    }
    let client = peer
        .map(|ConnectInfo(addr)| addr.ip().to_string())
        .unwrap_or_else(|| "unknown".to_string());
    check_rate("affiliate-event", &client, 120)?;
    let cookie = headers
        .get(header::COOKIE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let ref_value = body
        .r#ref
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty() && v.len() <= 64)
        .map(str::to_string);
    // No visitor minting and no REF cookie from a bare ?ref=
    // landing (P1 #4 cookie stuffing): only the track redirect
    // sets attribution cookies, after recording a real click.
    let recorded = record_journey_event(
        &state.pool,
        kind,
        product_id.as_deref(),
        cookie.as_deref(),
        ref_value.as_deref(),
        None,
    )
    .await?;
    let resp = (
        StatusCode::CREATED,
        Json(ApiResponse::new(EventOut {
            recorded: recorded.0,
            attributed: recorded.1,
            kind: kind.to_string(),
        })),
    )
        .into_response();
    Ok(resp)
}

/// Persist a tracked-click attribution that resolved outside the
/// track redirect (newer click presented via cookie/ref): last
/// click always overwrites, so server credit matches the cookie.
/// Click-less attributions are never persisted (P1 #4).
async fn persist_ref_attribution(pool: &SqlitePool, attribution: &Attribution) -> Result<()> {
    let (Some(visitor_hash), Some(click_id)) = (&attribution.visitor_hash, &attribution.click_id)
    else {
        return Ok(());
    };
    let settings = load_settings(pool).await;
    sqlx::query(
        "INSERT INTO affiliate_attributions \
            (id, visitor_hash, affiliate_id, link_id, click_id, \
             first_click_id, last_click_id, model, expires_at) \
         VALUES (?, ?, ?, ?, ?, ?, ?, 'last_click', datetime('now', ?)) \
         ON CONFLICT(visitor_hash) DO UPDATE SET \
            affiliate_id = excluded.affiliate_id, \
            link_id = excluded.link_id, \
            click_id = excluded.click_id, \
            last_click_id = excluded.last_click_id, \
            model = 'last_click', \
            expires_at = excluded.expires_at, \
            updated_at = datetime('now')",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(visitor_hash)
    .bind(&attribution.affiliate_id)
    .bind(&attribution.link_id)
    .bind(click_id)
    .bind(click_id)
    .bind(click_id)
    .bind(format!("+{} days", settings.attribution_window_days.max(1)))
    .execute(pool)
    .await?;
    Ok(())
}

/// Shared journey-event writer (events endpoint + cart hook).
/// Returns (recorded, attributed). Same visitor+kind+product inside
/// the duplicate window is dropped, not double-counted.
pub(crate) async fn record_journey_event(
    pool: &SqlitePool,
    kind: &str,
    product_id: Option<&str>,
    cookie_header: Option<&str>,
    ref_hint: Option<&str>,
    user_id: Option<&str>,
) -> Result<(bool, bool)> {
    let attribution = resolve_attribution(pool, cookie_header, ref_hint).await;
    if let Some(att) = &attribution {
        // Persist a newer tracked click so the server row matches
        // the cookie (last-click agreement, P1 #6).
        if att.is_newer_click {
            persist_ref_attribution(pool, att).await?;
        }
    }
    let visitor = attribution
        .as_ref()
        .and_then(|a| a.visitor_hash.clone())
        .or_else(|| {
            cookie_value(cookie_header, VISITOR_COOKIE)
                .filter(|v| v.len() <= 64)
                .map(|v| visitor_hash(&v))
        });
    if let Some(vh) = &visitor {
        let dup: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_events \
             WHERE visitor_hash = ? AND kind = ? \
               AND COALESCE(product_id, '') = COALESCE(?, '') \
               AND created_at >= datetime('now', ?)",
        )
        .bind(vh)
        .bind(kind)
        .bind(product_id)
        .bind(format!("-{DUPLICATE_WINDOW_SECS} seconds"))
        .fetch_one(pool)
        .await?;
        if dup > 0 {
            return Ok((false, attribution.is_some()));
        }
    }
    let mut tx = pool.begin().await?;
    insert_event_tx(
        &mut tx,
        kind,
        attribution.as_ref().map(|a| a.affiliate_id.as_str()),
        attribution.as_ref().and_then(|a| a.link_id.as_deref()),
        attribution.as_ref().and_then(|a| a.click_id.as_deref()),
        visitor.as_deref(),
        user_id,
        product_id,
        None,
    )
    .await?;
    tx.commit().await?;
    Ok((true, attribution.is_some()))
}

// --- Order conversion + commission -----------------------------------------

/// Checkout hook (orders.rs, after the checkout tx commits): for
/// each created order, resolve attribution from the cookie and, in
/// ONE transaction per order, write conversion + per-item
/// commissions + ledger earn entries + order_placed event.
/// Idempotent: affiliate_conversions.order_id is UNIQUE and every
/// insert is OR IGNORE, so a replayed hook changes nothing.
/// Self-purchase earns commission like any other order (CEO
/// decision 2026-12-12: keep it, do not block); it is only flagged
/// is_self_purchase for reporting. No-rate conversions are recorded
/// honestly with no commission. No attribution -> nothing written.
pub(crate) async fn attribute_checkout(
    pool: &SqlitePool,
    buyer_user_id: &str,
    cookie_header: Option<&str>,
    order_ids: &[String],
) -> Result<()> {
    let Some(attribution) = resolve_attribution(pool, cookie_header, None).await else {
        return Ok(());
    };
    for order_id in order_ids {
        attribute_order(pool, buyer_user_id, &attribution, order_id).await?;
    }
    Ok(())
}

/// Is this order's store genuinely running `affiliate_id`'s synced
/// AFF coupon? P1 fix (2026-12-16): checkout resolves the affiliate
/// by parsing only the `AFF-<short>-…` prefix, so a seller-minted
/// lookalike coupon (`AFF-<own-short>-X`, any percent) used to mint
/// commission at a store that never opted in, and a seller could
/// PATCH the synced row past the 5%/৳200 cap. Attribution now
/// requires ALL of: affiliate approved; the order's store has an
/// enabled `affiliate_coupon_settings` row (1–5%); and an ACTIVE
/// store coupon row exists whose code is exactly the system code
/// for this affiliate+store slug, at exactly the setting percent,
/// percent-kind, no flat off, max_discount capped at ৳200, not
/// Select. Anything else is a seller-minted fake — no commission.
async fn genuine_aff_coupon_for_order(
    pool: &SqlitePool,
    affiliate_id: &str,
    order_id: &str,
) -> Result<bool> {
    let row = sqlx::query(
        "SELECT o.store_id AS store_id, a.code AS affiliate_code, \
                a.status AS aff_status, st.slug AS store_slug, \
                s.discount_percent AS discount_percent \
         FROM orders o JOIN affiliates a ON a.id = ? \
         LEFT JOIN stores st ON st.id = o.store_id \
         LEFT JOIN affiliate_coupon_settings s ON s.store_id = o.store_id \
         WHERE o.id = ?",
    )
    .bind(affiliate_id)
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(false);
    };
    let aff_status: String = row.try_get("aff_status")?;
    let store_id: Option<String> = row.try_get("store_id")?;
    let store_slug: Option<String> = row.try_get("store_slug")?;
    let percent: Option<i64> = row.try_get("discount_percent")?;
    let (Some(store_id), Some(store_slug), Some(percent)) = (store_id, store_slug, percent) else {
        return Ok(false);
    };
    if aff_status != "approved" || !(1..=5).contains(&percent) {
        return Ok(false);
    }
    let affiliate_code: String = row.try_get("affiliate_code")?;
    let expected = super::affiliate_plus::coupon_code(&affiliate_code, &store_slug);
    let n: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM product_coupons \
         WHERE UPPER(code) = ? AND store_id = ? AND scope = 'store' \
           AND kind = 'percent' AND percent = ? AND off = 0 \
           AND max_discount IS NOT NULL AND max_discount BETWEEN 1 AND 200 \
           AND is_select = 0 AND active = 1",
    )
    .bind(expected.to_ascii_uppercase())
    .bind(&store_id)
    .bind(percent)
    .fetch_one(pool)
    .await?;
    Ok(n > 0)
}

/// Coupon attribution (2026-12-15): a buyer who used an affiliate
/// coupon code counts for that affiliate even without a tracking
/// cookie. Idempotent per order like cookie attribution; when a
/// cookie conversion already exists it wins (UNIQUE order_id).
/// P1 fix (2026-12-16): each order must pass
/// [`genuine_aff_coupon_for_order`] — a seller-minted AFF- lookalike
/// or a cap-bypassing edit of the synced row earns nothing.
pub(crate) async fn attribute_checkout_affiliate(
    pool: &SqlitePool,
    buyer_user_id: &str,
    affiliate_id: &str,
    order_ids: &[String],
) -> Result<()> {
    let attribution = Attribution {
        attribution_id: None,
        affiliate_id: affiliate_id.to_string(),
        link_id: None,
        click_id: None,
        visitor_hash: None,
        is_newer_click: false,
    };
    for order_id in order_ids {
        if !genuine_aff_coupon_for_order(pool, affiliate_id, order_id).await? {
            tracing::warn!(
                order_id,
                affiliate_id,
                "AFF coupon attribution refused: not the genuine synced affiliate coupon for this store"
            );
            continue;
        }
        attribute_order(pool, buyer_user_id, &attribution, order_id).await?;
    }
    Ok(())
}

/// Product/category eligibility (P1 #11): an admin-marked
/// ineligible product or category earns nothing, however the
/// buyer arrived. Enforced in earning below and at link
/// creation (here + studio `make_link`).
pub(crate) async fn product_eligible(
    pool: &SqlitePool,
    product_id: Option<&str>,
    category_id: Option<&str>,
) -> Result<bool> {
    let blocked: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_eligibility \
         WHERE eligible = 0 \
           AND ((scope = 'product' AND scope_id = ?) \
             OR (scope = 'category' AND scope_id = ?))",
    )
    .bind(product_id.unwrap_or(""))
    .bind(category_id.unwrap_or(""))
    .fetch_one(pool)
    .await?;
    Ok(blocked == 0)
}

/// HANDOFF helper for orders.rs (P1 #7 sitewide credit): the
/// store a tracked link actually promoted — its store target, or
/// its product's store. `None` for general/category links and
/// coupon attribution (no single promoted store). The gate is
/// already enforced inside `attribute_order`, so the existing
/// `attribute_checkout(pool, buyer, cookie, &order_ids)` call in
/// orders.rs needs NO change; if orders.rs ever pre-filters, it
/// should keep only orders whose store_id equals this value
/// (when Some) and call `attribute_checkout` as today.
pub(crate) async fn attribution_promoted_store(
    pool: &SqlitePool,
    link_id: Option<&str>,
) -> Result<Option<String>> {
    let Some(link_id) = link_id else {
        return Ok(None);
    };
    let row = sqlx::query(
        "SELECT l.store_id, p.store_id AS product_store_id \
         FROM affiliate_links l \
         LEFT JOIN products p ON p.id = l.product_id \
         WHERE l.id = ?",
    )
    .bind(link_id)
    .fetch_optional(pool)
    .await?;
    Ok(match row {
        Some(r) => r.try_get::<Option<String>, _>("store_id")?.or_else(|| {
            r.try_get::<Option<String>, _>("product_store_id")
                .ok()
                .flatten()
        }),
        None => None,
    })
}

type PlannedCommission = (
    String,
    Option<String>,
    String,
    i64,
    f64,
    i64,
    Option<String>,
    Option<f64>,
    i64,
);

async fn attribute_order(
    pool: &SqlitePool,
    buyer_user_id: &str,
    attribution: &Attribution,
    order_id: &str,
) -> Result<()> {
    let order = sqlx::query(
        "SELECT o.store_id, o.order_number, o.subtotal, o.discount_total, o.coins_discount, \
                o.total, a.user_id AS affiliate_user_id, a.status AS aff_status, \
                a.commission_rate, st.owner_user_id AS store_owner_user_id, \
                u.suspended_at AS affiliate_user_suspended_at \
         FROM orders o JOIN affiliates a ON a.id = ? \
         JOIN users u ON u.id = a.user_id \
         LEFT JOIN stores st ON st.id = o.store_id WHERE o.id = ?",
    )
    .bind(&attribution.affiliate_id)
    .bind(order_id)
    .fetch_optional(pool)
    .await?;
    let Some(order) = order else {
        return Ok(());
    };
    let store_id: Option<String> = order.try_get("store_id")?;
    let order_number: String = order.try_get("order_number")?;
    let subtotal: i64 = order.try_get("subtotal")?;
    let discount: i64 = order.try_get("discount_total")?;
    let coins_discount: i64 = order.try_get("coins_discount").unwrap_or(0);
    let total: i64 = order.try_get("total")?;
    let affiliate_user: String = order.try_get("affiliate_user_id")?;
    let aff_status: String = order.try_get("aff_status")?;
    let aff_rate: Option<f64> = order.try_get("commission_rate")?;
    // Suspended / rejected / still-pending affiliates earn no new
    // attribution at all (resolve_attribution already gates this;
    // keep the conversion writer safe on its own too).
    if aff_status != "approved"
        || order
            .try_get::<Option<String>, _>("affiliate_user_suspended_at")?
            .is_some()
    {
        return Ok(());
    }
    let self_purchase = affiliate_user == buyer_user_id;
    // Wash trade (P1, 2026-12-16): a buyer purchasing from a store
    // THEY own earns no commission for anyone — the money goes in a
    // circle and only the commission would be real. The conversion
    // is still recorded honestly; no commission is planned. The
    // CEO self-purchase rule is unchanged for THIRD-PARTY stores
    // (affiliate buys from someone else's store: still earns).
    let store_owner: Option<String> = order.try_get("store_owner_user_id")?;
    // Seller attack-test 2026-12-29: affiliate == store owner was
    // never checked — seller as own affiliate + alt buyer extracted
    // seller net AND affiliate commission (platform-negative).
    let own_store_purchase = store_owner.as_deref() == Some(buyer_user_id)
        || store_owner.as_deref() == Some(affiliate_user.as_str());

    let items = sqlx::query(
        "SELECT oi.id, oi.product_id, oi.name, oi.line_total, \
                COALESCE(oi.category_snapshot, p.category) AS category_id \
         FROM order_items oi LEFT JOIN products p ON p.id = oi.product_id \
         WHERE oi.order_id = ? ORDER BY oi.rowid",
    )
    .bind(order_id)
    .fetch_all(pool)
    .await?;

    // Sitewide-credit gate (P1 #7): a product/store link credits
    // ONLY orders from the store it promoted — a multi-store
    // checkout no longer pays commission on unpromoted stores.
    // A category link credits only orders containing that
    // category. General links (no target) and genuine AFF-coupon
    // attribution (link_id None, already store-checked) keep
    // their existing scope. No conversion row is written for an
    // out-of-scope order, so a later in-scope order for the same
    // visitor still attributes normally.
    if let Some(link_id) = &attribution.link_id {
        if let Some(promoted) = attribution_promoted_store(pool, Some(link_id)).await? {
            if store_id.as_deref() != Some(promoted.as_str()) {
                return Ok(());
            }
        } else {
            let link_category: Option<String> =
                sqlx::query_scalar("SELECT category_id FROM affiliate_links WHERE id = ?")
                    .bind(link_id)
                    .fetch_optional(pool)
                    .await?
                    .flatten();
            if let Some(cat) = link_category {
                let in_category = items.iter().any(|item| {
                    item.try_get::<Option<String>, _>("category_id")
                        .ok()
                        .flatten()
                        .as_deref()
                        == Some(cat.as_str())
                });
                if !in_category {
                    return Ok(());
                }
            }
        }
    }

    // Rate resolution per item: product rule > seller (store) rule >
    // global rule > affiliate's own rate. NULL everywhere = no
    // commission (never invented).
    let mut planned: Vec<PlannedCommission> = Vec::new();
    // Approval + KYC gate (CEO 2026-12-14): clicks/conversions are
    // still recorded while pending, but no commission is created
    // until the account and KYC are both approved. Same shape when
    // the program is switched off (2026-12-16): the conversion is
    // recorded honestly, commission creation is blocked, and
    // already-approved balances stay withdrawable.
    let kyc = kyc_status(pool, &attribution.affiliate_id).await?;
    let program_on = program_controls(pool).await?.enabled;
    // Earning requires a proven inbox; grandfathered accounts pass
    // inside the helper. Unverified: conversion recorded, no money.
    let email_ok = crate::auth::email_is_verified(pool, &affiliate_user)
        .await
        .unwrap_or(false);
    if program_on && earning_ready(&aff_status, &kyc) && !own_store_purchase && email_ok {
        // Cumulative rounding (QA 2026-12-15): per-item round()
        // inflated many-small-item orders.
        let mut cum_commission = 0.0f64;
        let mut cum_bonus = 0.0f64;
        let mut paid_commission = 0i64;
        let mut paid_bonus = 0i64;
        for item in &items {
            let product_id: Option<String> = item.try_get("product_id")?;
            let category_id: Option<String> = item.try_get("category_id")?;
            // P1 #11: ineligible product/category earns nothing
            // (conversion still recorded, this item plans no money).
            if !product_eligible(pool, product_id.as_deref(), category_id.as_deref()).await? {
                continue;
            }
            let rate = resolve_rate(
                pool,
                product_id.as_deref(),
                category_id.as_deref(),
                store_id.as_deref(),
                aff_rate,
            )
            .await?;
            let Some(rate) = rate else { continue };
            let line_total: i64 = item.try_get("line_total")?;
            // Commission base excludes shipping and the buyer's
            // discount share: line total scaled by net/subtotal.
            let base = if subtotal > 0 {
                (line_total as f64 * (subtotal - discount - coins_discount).max(0) as f64
                    / subtotal as f64)
                    .round() as i64
            } else {
                line_total
            };
            // Campaign bonus: only a campaign this affiliate JOINED,
            // still active and in date, with a decided (non-NULL)
            // bonus. Undecided bonus = Demo, adds nothing.
            let campaign = active_joined_campaign(pool, &attribution.affiliate_id).await?;
            cum_commission += base as f64 * rate / 100.0;
            let commission_amount = cum_commission.round() as i64 - paid_commission;
            paid_commission += commission_amount;
            let (campaign_id, bonus_percent, bonus_amount) = match &campaign {
                Some((cid, bonus)) => {
                    cum_bonus += base as f64 * bonus / 100.0;
                    let amt = cum_bonus.round() as i64 - paid_bonus;
                    paid_bonus += amt;
                    (Some(cid.clone()), Some(*bonus), amt)
                }
                None => (None, None, 0),
            };
            let amount = commission_amount + bonus_amount;
            if amount <= 0 {
                continue;
            }
            planned.push((
                item.try_get("id")?,
                product_id,
                item.try_get("name")?,
                amount,
                rate,
                base,
                campaign_id,
                bonus_percent,
                bonus_amount,
            ));
        }
    }
    let status = if planned.is_empty() {
        "no_commission_rule"
    } else {
        "attributed"
    };

    // Referral commission (was: never pays). Pays ONLY once an
    // admin has set a real referral_commission_percent (NULL =
    // DECISION-OWED, no money invented): percent of the referred
    // affiliate's planned commission on this order, as its own
    // pending row for the referrer. Referrer must themselves be
    // earning-ready (approved + KYC approved + proven inbox, not
    // suspended) and cannot be the earner. Lifecycle: matures /
    // reverses with the order like any commission (see
    // approve_order_commissions / reverse paths, keyed by order).
    let planned_total: i64 = planned.iter().map(|p| p.3).sum();
    let referral: Option<(String, i64, f64)> = if planned_total > 0 && program_on {
        match load_settings(pool).await.referral_commission_percent {
            Some(pct) if pct > 0.0 => {
                let referrer = sqlx::query(
                    "SELECT r.id AS referrer_id, r.user_id AS referrer_user, \
                            r.status AS referrer_status, \
                            u.suspended_at AS referrer_suspended_at \
                     FROM affiliates a \
                     JOIN affiliates r ON r.id = a.referred_by_affiliate_id \
                     JOIN users u ON u.id = r.user_id \
                     WHERE a.id = ?",
                )
                .bind(&attribution.affiliate_id)
                .fetch_optional(pool)
                .await?;
                match referrer {
                    Some(r) => {
                        let referrer_id: String = r.try_get("referrer_id")?;
                        let referrer_user: String = r.try_get("referrer_user")?;
                        let referrer_status: String = r.try_get("referrer_status")?;
                        let suspended = r
                            .try_get::<Option<String>, _>("referrer_suspended_at")?
                            .is_some();
                        let referrer_kyc = kyc_status(pool, &referrer_id).await?;
                        let referrer_email_ok =
                            crate::auth::email_is_verified(pool, &referrer_user)
                                .await
                                .unwrap_or(false);
                        let amount = (planned_total as f64 * pct / 100.0).round() as i64;
                        if referrer_id != attribution.affiliate_id
                            && !suspended
                            && earning_ready(&referrer_status, &referrer_kyc)
                            && referrer_email_ok
                            && amount > 0
                        {
                            Some((referrer_id, amount, pct))
                        } else {
                            None
                        }
                    }
                    None => None,
                }
            }
            _ => None,
        }
    } else {
        None
    };

    let conversion_id = Uuid::new_v4().to_string();
    let mut tx = pool.begin().await?;
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO affiliate_conversions \
            (id, order_id, affiliate_id, link_id, click_id, attribution_id, \
             buyer_user_id, order_total_taka, status, is_self_purchase) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&conversion_id)
    .bind(order_id)
    .bind(&attribution.affiliate_id)
    .bind(&attribution.link_id)
    .bind(&attribution.click_id)
    .bind(&attribution.attribution_id)
    .bind(buyer_user_id)
    .bind(total)
    .bind(status)
    .bind(i64::from(self_purchase))
    .execute(&mut *tx)
    .await?;
    if inserted.rows_affected() == 0 {
        // Duplicate conversion (retry/replay): already recorded.
        tx.rollback().await?;
        return Ok(());
    }
    insert_event_tx(
        &mut tx,
        "order_placed",
        Some(&attribution.affiliate_id),
        attribution.link_id.as_deref(),
        attribution.click_id.as_deref(),
        attribution.visitor_hash.as_deref(),
        Some(buyer_user_id),
        None,
        Some(order_id),
    )
    .await?;
    let mut earned = 0i64;
    for (item_id, product_id, name, amount, rate, base, campaign_id, bonus_percent, bonus_amount) in
        &planned
    {
        let commission_id = Uuid::new_v4().to_string();
        let done = sqlx::query(
            "INSERT OR IGNORE INTO affiliate_commissions \
                (id, affiliate_id, link_id, order_id, product_id, order_ref, \
                 product_name, amount_taka, status, conversion_id, \
                 order_item_id, rate_percent, base_amount_taka, \
                 campaign_id, bonus_percent, bonus_amount_taka) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&commission_id)
        .bind(&attribution.affiliate_id)
        .bind(&attribution.link_id)
        .bind(order_id)
        .bind(product_id)
        .bind(&order_number)
        .bind(name)
        .bind(amount)
        .bind(&conversion_id)
        .bind(item_id)
        .bind(rate)
        .bind(base)
        .bind(campaign_id)
        .bind(bonus_percent)
        .bind(bonus_amount)
        .execute(&mut *tx)
        .await?;
        if done.rows_affected() == 1 {
            earned += amount;
            sqlx::query(
                "INSERT OR IGNORE INTO affiliate_commission_ledger \
                    (id, commission_id, affiliate_id, kind, amount_taka, ref) \
                 VALUES (?, ?, ?, 'earn', ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&commission_id)
            .bind(&attribution.affiliate_id)
            .bind(amount)
            .bind(&order_number)
            .execute(&mut *tx)
            .await?;
        }
    }
    if let Some((referrer_id, amount, pct)) = &referral {
        let referral_commission_id = Uuid::new_v4().to_string();
        let done = sqlx::query(
            "INSERT OR IGNORE INTO affiliate_commissions \
                (id, affiliate_id, link_id, order_id, product_id, order_ref, \
                 product_name, amount_taka, status, conversion_id, \
                 order_item_id, rate_percent, base_amount_taka, \
                 referral_for_affiliate_id) \
             VALUES (?, ?, NULL, ?, NULL, ?, 'Referral commission', ?, \
                     'pending', NULL, NULL, ?, ?, ?)",
        )
        .bind(&referral_commission_id)
        .bind(referrer_id)
        .bind(order_id)
        .bind(&order_number)
        .bind(amount)
        .bind(pct)
        .bind(planned_total)
        .bind(&attribution.affiliate_id)
        .execute(&mut *tx)
        .await?;
        if done.rows_affected() == 1 {
            sqlx::query(
                "INSERT OR IGNORE INTO affiliate_commission_ledger \
                    (id, commission_id, affiliate_id, kind, amount_taka, ref) \
                 VALUES (?, ?, ?, 'earn', ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&referral_commission_id)
            .bind(referrer_id)
            .bind(amount)
            .bind(&order_number)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE affiliates SET commissions = commissions + ? WHERE id = ?")
                .bind(amount)
                .bind(referrer_id)
                .execute(&mut *tx)
                .await?;
        }
    }
    sqlx::query(
        "UPDATE affiliates SET orders = orders + 1, \
         commissions = commissions + ? WHERE id = ?",
    )
    .bind(earned)
    .bind(&attribution.affiliate_id)
    .execute(&mut *tx)
    .await?;
    if own_store_purchase {
        audit_tx(
            &mut tx,
            Some(buyer_user_id),
            Some(&attribution.affiliate_id),
            "own_store_purchase_no_commission",
            Some("order"),
            Some(order_id),
            None,
        )
        .await?;
    }
    if self_purchase {
        audit_tx(
            &mut tx,
            Some(buyer_user_id),
            Some(&attribution.affiliate_id),
            "self_purchase_allowed",
            Some("order"),
            Some(order_id),
            None,
        )
        .await?;
    }
    tx.commit().await?;
    // Webhook events (2026-12-16): queued + delivered by the studio
    // worker; best-effort so a webhook problem never fails checkout
    // attribution. No buyer identity in the payload.
    crate::routes::affiliate_studio::enqueue_webhook_event(
        pool,
        &attribution.affiliate_id,
        "order",
        serde_json::json!({
            "event": "order",
            "order_ref": order_number,
            "order_total_taka": total,
            "is_self_purchase": self_purchase,
        }),
    )
    .await;
    if earned > 0 {
        crate::routes::affiliate_studio::enqueue_webhook_event(
            pool,
            &attribution.affiliate_id,
            "commission",
            serde_json::json!({
                "event": "commission",
                "order_ref": order_number,
                "commission_taka": earned,
                "status": "pending",
            }),
        )
        .await;
    }
    Ok(())
}

async fn resolve_rate(
    pool: &SqlitePool,
    product_id: Option<&str>,
    category_id: Option<&str>,
    store_id: Option<&str>,
    affiliate_rate: Option<f64>,
) -> Result<Option<f64>> {
    // Priority: product > category > seller > global > affiliate rate.
    for (scope, scope_id) in [
        ("product", product_id),
        ("category", category_id),
        ("seller", store_id),
        ("global", None),
    ] {
        if scope != "global" && scope_id.is_none() {
            continue;
        }
        let rate: Option<Option<f64>> = sqlx::query_scalar(
            "SELECT rate_percent FROM affiliate_commission_rules \
             WHERE scope = ? AND COALESCE(scope_id, '') = COALESCE(?, '') \
               AND status = 'active'",
        )
        .bind(scope)
        .bind(scope_id)
        .fetch_optional(pool)
        .await?;
        if let Some(Some(rate)) = rate {
            return Ok(Some(rate));
        }
    }
    Ok(affiliate_rate)
}

// --- Lifecycle sync: delivered / cancelled / returned / approve ------------

/// Best-effort lifecycle notification to an affiliate's user account
/// (commission/payout templates in notif_templates.rs). Callers invoke
/// AFTER the triggering transaction commits; a failure here never
/// rolls back money state. `amount` is whole taka, as stored.
async fn notify_affiliate(
    pool: &SqlitePool,
    affiliate_id: &str,
    template_key: &str,
    title: String,
    body: &str,
    amount: i64,
) {
    let user_id: Option<String> = sqlx::query_scalar("SELECT user_id FROM affiliates WHERE id = ?")
        .bind(affiliate_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten();
    if let Some(user_id) = user_id {
        let kind = if template_key.starts_with("payout") {
            "payout"
        } else {
            "commission"
        };
        let _ = super::notifications::notify(
            pool,
            &user_id,
            kind,
            &title,
            body,
            None,
            Some("/affiliate.html?section=earnings"),
            Some(template_key),
            &serde_json::json!({ "amount": amount }),
        )
        .await;
    }
}

/// Aggregate (template_key, owner affiliate, amount) notes from one
/// lifecycle transaction and notify each owner once per key, so a
/// multi-item order does not spam one notification per row.
async fn notify_commission_notes(pool: &SqlitePool, notes: &[(&str, String, i64)]) {
    let mut totals: Vec<(&str, &str, i64)> = Vec::new();
    for (key, owner, amount) in notes {
        if *amount <= 0 {
            continue;
        }
        match totals
            .iter()
            .position(|(k, o, _)| *k == *key && *o == owner.as_str())
        {
            Some(idx) => totals[idx].2 += amount,
            None => totals.push((*key, owner.as_str(), *amount)),
        }
    }
    for (key, owner, amount) in totals {
        let title = match key {
            "commission_approved" => format!("Commission approved: ৳{amount}"),
            "commission_reversed" => format!("Commission reversed: ৳{amount}"),
            "commission_paid" => format!("Commission paid: ৳{amount}"),
            _ => continue,
        };
        notify_affiliate(pool, owner, key, title, "", amount).await;
    }
}

/// Best-effort wrapper for read paths: a sync failure is logged,
/// never turns a dashboard read into a 500.
async fn lazy_sync(pool: &SqlitePool, affiliate_id: Option<&str>) {
    if let Err(e) = sync_lifecycle(pool, affiliate_id, None).await {
        tracing::error!(error = %e, "affiliate lifecycle sync failed");
    }
}

/// Order-state -> affiliate lifecycle, from REAL order rows only:
/// cancelled -> cancelled event + commission reverse; refund_total
/// positive (resolved return/refund dispute) -> returned + reverse;
/// delivered/completed -> delivered + payment_confirmed events
/// (no payment gateway exists; delivery/completion is the real
/// money-collected state, COD included), and pending commissions
/// approve once delivered_at + return_period_days has passed.
/// Idempotent via the lifecycle unique index + ledger unique index.
/// Called lazily on affiliate/admin reads and from order hooks, so
/// seller-side transitions (seller.rs, not edited here) are picked
/// up without touching that module.
pub(crate) async fn sync_lifecycle(
    pool: &SqlitePool,
    affiliate_id: Option<&str>,
    order_id: Option<&str>,
) -> Result<()> {
    let settings = load_settings(pool).await;
    let rows = sqlx::query(
        "SELECT cv.id AS conversion_id, cv.order_id, cv.affiliate_id, \
                cv.link_id, cv.click_id, cv.buyer_user_id, \
                a.user_id AS affiliate_user_id, a.status AS aff_status, \
                (SELECT k.status FROM affiliate_kyc k \
                  WHERE k.affiliate_id = a.id) AS kyc_status, \
                (SELECT u.suspended_at FROM users u \
                  WHERE u.id = a.user_id) AS affiliate_suspended_at, \
                st.owner_user_id AS store_owner_user_id, \
                EXISTS(SELECT 1 FROM disputes d WHERE d.order_id = o.id \
                         AND d.status IN ('open', 'waiting_seller', 'escalated')) \
                    AS dispute_open, \
                o.status AS order_status, \
                COALESCE(o.refund_total, 0) AS refund_total, \
                MAX(o.subtotal - o.discount_total - o.coins_discount, 0) \
                    AS goods_total, \
                COALESCE((SELECT MIN(at) FROM order_status_history h \
                           WHERE h.order_id = o.id \
                             AND h.status IN ('delivered', 'completed')), \
                         o.updated_at) AS delivered_at \
         FROM affiliate_conversions cv JOIN orders o ON o.id = cv.order_id \
         JOIN affiliates a ON a.id = cv.affiliate_id \
         LEFT JOIN stores st ON st.id = o.store_id \
         WHERE (? IS NULL OR cv.affiliate_id = ?) \
           AND (? IS NULL OR cv.order_id = ?) \
           AND (o.status IN ('cancelled', 'delivered', 'completed') \
                OR COALESCE(o.refund_total, 0) > 0)",
    )
    .bind(affiliate_id)
    .bind(affiliate_id)
    .bind(order_id)
    .bind(order_id)
    .fetch_all(pool)
    .await?;
    let mut touched: Vec<String> = Vec::new();
    for row in &rows {
        let aff_id: String = row.try_get("affiliate_id")?;
        if !touched.contains(&aff_id) {
            touched.push(aff_id);
        }
    }
    for row in &rows {
        let conversion_id: String = row.try_get("conversion_id")?;
        let oid: String = row.try_get("order_id")?;
        let aff: String = row.try_get("affiliate_id")?;
        let link_id: Option<String> = row.try_get("link_id")?;
        let click_id: Option<String> = row.try_get("click_id")?;
        let order_status: String = row.try_get("order_status")?;
        let refund_total: i64 = row.try_get("refund_total")?;
        let goods_total: i64 = row.try_get("goods_total")?;
        let delivered_at: String = row.try_get("delivered_at")?;
        let buyer_user_id: Option<String> = row.try_get("buyer_user_id")?;
        let affiliate_user_id: String = row.try_get("affiliate_user_id")?;
        let store_owner: Option<String> = row.try_get("store_owner_user_id")?;
        let dispute_open: i64 = row.try_get("dispute_open")?;
        let aff_status: String = row.try_get("aff_status")?;
        let aff_kyc: Option<String> = row.try_get("kyc_status")?;
        let aff_suspended = row
            .try_get::<Option<String>, _>("affiliate_suspended_at")?
            .is_some();
        // Maturation gate (P1 #8): auto-approval at delivered+15d
        // must not fire for a suspended/rejected affiliate or one
        // whose KYC was revoked/rejected after earning. The row
        // stays pending and a later sync matures it if the
        // affiliate is reinstated + KYC re-approved.
        let maturation_ok = !aff_suspended
            && earning_ready(&aff_status, aff_kyc.as_deref().unwrap_or("not_submitted"));
        // Wash trade: buyer bought from their own store. No
        // delivered/payment-confirmed events, no maturation, and
        // any commission planned before this rule reverses.
        let own_store_purchase = (buyer_user_id.is_some()
            && buyer_user_id.as_deref() == store_owner.as_deref())
            || store_owner.as_deref() == Some(affiliate_user_id.as_str());
        // Checked before the tx opens: the helper may touch its
        // schema table, which must not contend with this tx's lock.
        let email_ok = crate::auth::email_is_verified(pool, &affiliate_user_id)
            .await
            .unwrap_or(false);
        let mut notes: Vec<(&str, String, i64)> = Vec::new();
        let mut tx = pool.begin().await?;
        if own_store_purchase && order_status != "cancelled" {
            for (owner, amount) in reverse_order_commissions(&mut tx, &oid, &aff).await? {
                notes.push(("commission_reversed", owner, amount));
            }
            sqlx::query(
                "UPDATE affiliate_conversions SET status = 'reversed', \
                 updated_at = datetime('now') WHERE id = ? AND status <> 'reversed'",
            )
            .bind(&conversion_id)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
            notify_commission_notes(pool, &notes).await;
            continue;
        }
        if order_status == "cancelled" {
            insert_event_tx(
                &mut tx,
                "cancelled",
                Some(&aff),
                link_id.as_deref(),
                click_id.as_deref(),
                None,
                None,
                None,
                Some(&oid),
            )
            .await?;
            for (owner, amount) in reverse_order_commissions(&mut tx, &oid, &aff).await? {
                notes.push(("commission_reversed", owner, amount));
            }
            sqlx::query(
                "UPDATE affiliate_conversions SET status = 'reversed', \
                 updated_at = datetime('now') WHERE id = ?",
            )
            .bind(&conversion_id)
            .execute(&mut *tx)
            .await?;
        } else {
            // Partial refund reverses only the refunded share of
            // commission (refund_total is capped at the goods total
            // by the dispute/seller refund paths); a full refund
            // reverses everything. The un-refunded remainder stays
            // alive and can still mature to approved below.
            let fully_refunded =
                refund_total > 0 && (goods_total <= 0 || refund_total >= goods_total);
            if refund_total > 0 {
                insert_event_tx(
                    &mut tx,
                    "returned",
                    Some(&aff),
                    link_id.as_deref(),
                    click_id.as_deref(),
                    None,
                    None,
                    None,
                    Some(&oid),
                )
                .await?;
                for (owner, amount) in
                    reverse_refunded_share(&mut tx, &oid, &aff, refund_total, goods_total).await?
                {
                    notes.push(("commission_reversed", owner, amount));
                }
                if fully_refunded {
                    sqlx::query(
                        "UPDATE affiliate_conversions SET status = 'reversed', \
                         updated_at = datetime('now') WHERE id = ?",
                    )
                    .bind(&conversion_id)
                    .execute(&mut *tx)
                    .await?;
                }
            }
            if !fully_refunded && matches!(order_status.as_str(), "delivered" | "completed") {
                // Delivery is a fact; payment is only "confirmed"
                // once no dispute is open on the order (a disputed
                // COD/refund is not collected money). Both events
                // are idempotent, so a held payment_confirmed is
                // emitted by the first sync after the dispute closes.
                insert_event_tx(
                    &mut tx,
                    "delivered",
                    Some(&aff),
                    link_id.as_deref(),
                    click_id.as_deref(),
                    None,
                    None,
                    None,
                    Some(&oid),
                )
                .await?;
                if dispute_open == 0 {
                    insert_event_tx(
                        &mut tx,
                        "payment_confirmed",
                        Some(&aff),
                        link_id.as_deref(),
                        click_id.as_deref(),
                        None,
                        None,
                        None,
                        Some(&oid),
                    )
                    .await?;
                    let matured: i64 = sqlx::query_scalar(
                        "SELECT datetime(?, '+' || ? || ' days') <= datetime('now')",
                    )
                    .bind(&delivered_at)
                    .bind(settings.return_period_days.max(0))
                    .fetch_one(&mut *tx)
                    .await?;
                    // Maturation also holds for an unverified inbox
                    // (grandfathered accounts pass the helper) and
                    // for suspended/KYC-revoked affiliates (P1 #8).
                    if matured == 1 && email_ok && maturation_ok {
                        for (owner, amount) in
                            approve_order_commissions(&mut tx, &oid, &aff).await?
                        {
                            notes.push(("commission_approved", owner, amount));
                        }
                    }
                }
            }
        }
        tx.commit().await?;
        notify_commission_notes(pool, &notes).await;
    }
    // Referrers' counters move with the earner's lifecycle too.
    let referrers: Vec<String> = sqlx::query_scalar(
        "SELECT DISTINCT affiliate_id FROM affiliate_commissions \
         WHERE referral_for_affiliate_id IN (SELECT value FROM json_each(?))",
    )
    .bind(serde_json::json!(touched).to_string())
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    for r in referrers {
        if !touched.contains(&r) {
            touched.push(r);
        }
    }
    // Stored counters must agree with the rows they summarise:
    // orders = live (non-reversed) conversions, self-purchase included (CEO rule),
    // commissions = taka still standing (pending/approved/paid).
    // Reversal paths above flip rows but never touched these
    // counters, so they only ever grew.
    for aff_id in &touched {
        sqlx::query(&format!(
            "UPDATE affiliates SET \
             orders = (SELECT COUNT(*) FROM affiliate_conversions cv \
                        WHERE cv.affiliate_id = affiliates.id \
                          AND cv.status <> 'reversed'), \
             commissions = (SELECT COALESCE(SUM({}), 0) \
                             FROM affiliate_commissions cm \
                             WHERE cm.affiliate_id = affiliates.id \
                               AND cm.status IN ('pending', 'approved', 'paid')) \
             WHERE id = ?",
            commission_effective_expr("cm")
        ))
        .bind(aff_id)
        .execute(pool)
        .await?;
    }
    Ok(())
}

/// Reverse the refunded share of every live commission on an
/// order: target = original * refund_total / goods_total (rounded,
/// capped at the original). Idempotent and incremental — the
/// already-reversed share is read back from the ledger (reverse
/// rows whose `ref` is the original commission id), so a second
/// sync is a no-op and a later, larger refund reverses only the
/// extra share. The reversed share becomes its own `reversed`
/// commission row (conversion_id NULL so the conversion+item
/// unique index is untouched) with a ledger `reverse` entry; the
/// original row keeps the remainder in its current status, or
/// flips to `reversed` at 0 when nothing remains.
async fn reverse_refunded_share(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    affiliate_id: &str,
    refund_total: i64,
    goods_total: i64,
) -> Result<Vec<(String, i64)>> {
    if refund_total <= 0 {
        return Ok(Vec::new());
    }
    let mut changed: Vec<(String, i64)> = Vec::new();
    let rows = sqlx::query(
        "SELECT id, affiliate_id, link_id, product_id, order_ref, product_name, \
                amount_taka, status, order_item_id, rate_percent, \
                base_amount_taka, referral_for_affiliate_id \
         FROM affiliate_commissions \
         WHERE order_id = ? AND status IN ('pending', 'approved', 'paid')",
    )
    .bind(order_id)
    .fetch_all(&mut **tx)
    .await?;
    for row in &rows {
        let id: String = row.try_get("id")?;
        // Referral rows belong to the referrer, not the earner.
        let owner: String = row.try_get("affiliate_id")?;
        let _ = affiliate_id;
        let amount: i64 = row.try_get("amount_taka")?;
        let already: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(-amount_taka), 0) \
             FROM affiliate_commission_ledger \
             WHERE kind = 'reverse' AND ref = ?",
        )
        .bind(&id)
        .fetch_one(&mut **tx)
        .await?;
        let original = amount + already;
        if original <= 0 {
            continue;
        }
        let target = if goods_total <= 0 || refund_total >= goods_total {
            original
        } else {
            // Rounded proportional share, integer math only.
            ((original as i128 * refund_total as i128 * 2 + goods_total as i128)
                / (2 * goods_total as i128)) as i64
        }
        .clamp(0, original);
        let delta = target - already;
        if delta <= 0 {
            continue;
        }
        let remaining = amount - delta;
        let base: Option<i64> = row.try_get("base_amount_taka")?;
        // `base` is the base snapshot of the CURRENT (remaining)
        // amount, so the reversed base share scales by delta/amount.
        let base_delta = base.map(|b| {
            if amount > 0 {
                ((b as i128 * delta as i128 * 2 + amount as i128) / (2 * amount as i128)) as i64
            } else {
                0
            }
        });
        if remaining <= 0 {
            sqlx::query(
                "UPDATE affiliate_commissions \
                 SET amount_taka = 0, base_amount_taka = ?, \
                     status = 'reversed', updated_at = datetime('now') \
                 WHERE id = ?",
            )
            .bind(base.map(|b| b - base_delta.unwrap_or(0)))
            .bind(&id)
            .execute(&mut **tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE affiliate_commissions \
                 SET amount_taka = ?, base_amount_taka = ?, \
                     updated_at = datetime('now') WHERE id = ?",
            )
            .bind(remaining)
            .bind(base.map(|b| b - base_delta.unwrap_or(0)))
            .bind(&id)
            .execute(&mut **tx)
            .await?;
        }
        let split_id = Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, link_id, order_id, product_id, order_ref, \
                 product_name, amount_taka, status, conversion_id, \
                 order_item_id, rate_percent, base_amount_taka, \
                 referral_for_affiliate_id) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'reversed', NULL, ?, ?, ?, ?)",
        )
        .bind(&split_id)
        .bind(&owner)
        .bind(row.try_get::<Option<String>, _>("link_id")?)
        .bind(order_id)
        .bind(row.try_get::<Option<String>, _>("product_id")?)
        .bind(row.try_get::<Option<String>, _>("order_ref")?)
        .bind(row.try_get::<Option<String>, _>("product_name")?)
        .bind(delta)
        .bind(row.try_get::<Option<String>, _>("order_item_id")?)
        .bind(row.try_get::<Option<f64>, _>("rate_percent")?)
        .bind(base_delta)
        .bind(row.try_get::<Option<String>, _>("referral_for_affiliate_id")?)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT INTO affiliate_commission_ledger \
                (id, commission_id, affiliate_id, kind, amount_taka, ref) \
             VALUES (?, ?, ?, 'reverse', ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&split_id)
        .bind(&owner)
        .bind(-delta)
        .bind(&id)
        .execute(&mut **tx)
        .await?;
        changed.push((owner, delta));
    }
    Ok(changed)
}

async fn reverse_order_commissions(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    affiliate_id: &str,
) -> Result<Vec<(String, i64)>> {
    let mut changed: Vec<(String, i64)> = Vec::new();
    let rows = sqlx::query(
        "SELECT id, affiliate_id, amount_taka FROM affiliate_commissions \
         WHERE order_id = ? AND status IN ('pending', 'approved', 'paid') \
           AND (affiliate_id = ? OR referral_for_affiliate_id = ?)",
    )
    .bind(order_id)
    .bind(affiliate_id)
    .bind(affiliate_id)
    .fetch_all(&mut **tx)
    .await?;
    for row in &rows {
        let id: String = row.try_get("id")?;
        let owner: String = row.try_get("affiliate_id")?;
        let amount: i64 = row.try_get("amount_taka")?;
        sqlx::query(
            "UPDATE affiliate_commissions SET status = 'reversed', \
             updated_at = datetime('now') WHERE id = ?",
        )
        .bind(&id)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT OR IGNORE INTO affiliate_commission_ledger \
                (id, commission_id, affiliate_id, kind, amount_taka, ref) \
             VALUES (?, ?, ?, 'reverse', ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .bind(&owner)
        .bind(-amount)
        .bind(order_id)
        .execute(&mut **tx)
        .await?;
        changed.push((owner, amount));
    }
    Ok(changed)
}

async fn approve_order_commissions(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    order_id: &str,
    affiliate_id: &str,
) -> Result<Vec<(String, i64)>> {
    let mut changed: Vec<(String, i64)> = Vec::new();
    // Own rows plus referral rows earned from this affiliate's
    // commission. Every row's OWNER must still be earning-ready
    // (approved + KYC approved + user not suspended) at maturity
    // (P1 #8); a held row stays pending for a later sync.
    let rows = sqlx::query(
        "SELECT c.id, c.affiliate_id, c.amount_taka FROM affiliate_commissions c \
         JOIN affiliates a ON a.id = c.affiliate_id \
           AND a.status = 'approved' \
         JOIN users u ON u.id = a.user_id AND u.suspended_at IS NULL \
         JOIN affiliate_kyc k ON k.affiliate_id = a.id \
           AND k.status = 'approved' \
         WHERE c.order_id = ? AND c.status = 'pending' \
           AND (c.affiliate_id = ? OR c.referral_for_affiliate_id = ?)",
    )
    .bind(order_id)
    .bind(affiliate_id)
    .bind(affiliate_id)
    .fetch_all(&mut **tx)
    .await?;
    for row in &rows {
        let id: String = row.try_get("id")?;
        let owner: String = row.try_get("affiliate_id")?;
        let amount: i64 = row.try_get("amount_taka")?;
        sqlx::query(
            "UPDATE affiliate_commissions SET status = 'approved', \
             updated_at = datetime('now') WHERE id = ? AND status = 'pending'",
        )
        .bind(&id)
        .execute(&mut **tx)
        .await?;
        sqlx::query(
            "INSERT OR IGNORE INTO affiliate_commission_ledger \
                (id, commission_id, affiliate_id, kind, amount_taka, ref) \
             VALUES (?, ?, ?, 'approve', ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .bind(&owner)
        .bind(amount)
        .bind(order_id)
        .execute(&mut **tx)
        .await?;
        changed.push((owner, amount));
    }
    Ok(changed)
}

// --- Link enable/disable ----------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct PatchLinkBody {
    pub status: String,
}

async fn patch_link_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<PatchLinkBody>,
) -> Result<Json<ApiResponse<LinkOut>>> {
    if !matches!(body.status.as_str(), "active" | "inactive") {
        return Err(ApiError::BadRequest(
            "status must be active or inactive".into(),
        ));
    }
    // Reactivating a link is a write (pending/approved only);
    // deactivating stays open for every status (switching OFF).
    let affiliate_id = if body.status == "active" {
        require_affiliate_write(&state.pool, &auth.user_id, true, "activating a link").await?
    } else {
        require_affiliate(&state.pool, &auth.user_id).await?
    };
    let done = sqlx::query(
        "UPDATE affiliate_links SET status = ?, updated_at = datetime('now') \
         WHERE id = ? AND affiliate_id = ?",
    )
    .bind(&body.status)
    .bind(&id)
    .bind(&affiliate_id)
    .execute(&state.pool)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("link {id} not found")));
    }
    Ok(Json(ApiResponse::new(fetch_link(&state.pool, &id).await?)))
}

// ---------------------------------------------------------------------------
// Admin API (role = admin, existing require_role pattern)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct AdminAffiliate {
    pub id: String,
    pub user_id: String,
    pub name: String,
    pub email: String,
    pub channel: String,
    pub code: String,
    pub status: String,
    pub commission_rate: Option<f64>,
    pub clicks: i64,
    pub orders: i64,
    pub commissions_taka: i64,
    pub links: i64,
    pub created_at: String,
}

#[derive(Debug, Deserialize)]
struct AdminAffiliateListQuery {
    #[serde(default)]
    q: Option<String>,
    #[serde(default)]
    status: Option<String>,
    /// Inclusive report range (YYYY-MM-DD). When set, clicks /
    /// orders / commissions are counted inside the range instead
    /// of the all-time counters.
    #[serde(default)]
    from: Option<String>,
    #[serde(default)]
    to: Option<String>,
    #[serde(default = "default_affiliate_page")]
    page: u32,
    #[serde(default = "default_affiliate_per_page")]
    per_page: u32,
}

fn default_affiliate_page() -> u32 {
    1
}
fn default_affiliate_per_page() -> u32 {
    20
}

async fn admin_list_affiliates(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(query): Query<AdminAffiliateListQuery>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    lazy_sync(&state.pool, None).await;
    let status = query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if let Some(status) = status {
        if !matches!(status, "pending" | "approved" | "rejected" | "suspended") {
            return Err(ApiError::BadRequest(
                "status must be pending, approved, rejected or suspended".into(),
            ));
        }
    }
    let pat = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|q| {
            let esc = q
                .replace('\\', "\\\\")
                .replace('%', "\\%")
                .replace('_', "\\_");
            format!("%{esc}%")
        });
    let valid_date = |v: &Option<String>| -> Result<Option<String>> {
        match v.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            None => Ok(None),
            Some(d)
                if d.len() == 10
                    && d.as_bytes()[4] == b'-'
                    && d.as_bytes()[7] == b'-'
                    && d.chars()
                        .enumerate()
                        .all(|(i, c)| i == 4 || i == 7 || c.is_ascii_digit()) =>
            {
                Ok(Some(d.to_string()))
            }
            Some(_) => Err(ApiError::BadRequest("from/to must be YYYY-MM-DD".into())),
        }
    };
    let from = valid_date(&query.from)?;
    let to = valid_date(&query.to)?;
    if let (Some(f), Some(t)) = (&from, &to) {
        if f > t {
            return Err(ApiError::BadRequest("from must not be after to".into()));
        }
    }
    let page = query.page.max(1);
    let per_page = query.per_page.clamp(1, 100);
    let where_sql = "WHERE (? IS NULL OR a.status = ?) \
        AND (? IS NULL OR a.name LIKE ? ESCAPE '\\' OR a.email LIKE ? ESCAPE '\\' \
             OR a.code LIKE ? ESCAPE '\\' OR a.id = ?)";
    let total: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM affiliates a {where_sql}"))
        .bind(status)
        .bind(status)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(&pat)
        .bind(query.q.as_deref().map(str::trim))
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT a.id, a.user_id, a.name, a.email, a.channel, a.code, a.status, \
                a.commission_rate, \
                CASE WHEN ? IS NULL AND ? IS NULL THEN a.clicks ELSE \
                  (SELECT COUNT(*) FROM affiliate_clicks c \
                    WHERE c.affiliate_id = a.id AND c.is_valid = 1 \
                      AND (? IS NULL OR date(c.created_at) >= ?) \
                      AND (? IS NULL OR date(c.created_at) <= ?)) END AS clicks, \
                CASE WHEN ? IS NULL AND ? IS NULL THEN a.orders ELSE \
                  (SELECT COUNT(*) FROM affiliate_conversions cv \
                    WHERE cv.affiliate_id = a.id \
                      AND (? IS NULL OR date(cv.created_at) >= ?) \
                      AND (? IS NULL OR date(cv.created_at) <= ?)) END AS orders, \
                CASE WHEN ? IS NULL AND ? IS NULL THEN a.commissions ELSE \
                  (SELECT COALESCE(SUM({}), 0) \
                     FROM affiliate_commissions cm \
                    WHERE cm.affiliate_id = a.id \
                      AND cm.status IN ('pending','approved','paid') \
                      AND (? IS NULL OR date(cm.created_at) >= ?) \
                      AND (? IS NULL OR date(cm.created_at) <= ?)) END AS commissions, \
                a.created_at, \
                (SELECT COUNT(*) FROM affiliate_links l \
                  WHERE l.affiliate_id = a.id) AS links \
         FROM affiliates a {where_sql} \
         ORDER BY a.created_at DESC, a.rowid DESC LIMIT ? OFFSET ?",
        commission_effective_expr("cm")
    ))
    .bind(&from)
    .bind(&to)
    .bind(&from)
    .bind(&from)
    .bind(&to)
    .bind(&to)
    .bind(&from)
    .bind(&to)
    .bind(&from)
    .bind(&from)
    .bind(&to)
    .bind(&to)
    .bind(&from)
    .bind(&to)
    .bind(&from)
    .bind(&from)
    .bind(&to)
    .bind(&to)
    .bind(status)
    .bind(status)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(&pat)
    .bind(query.q.as_deref().map(str::trim))
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    let mut affiliates = Vec::with_capacity(rows.len());
    for row in &rows {
        affiliates.push(AdminAffiliate {
            id: row.try_get("id")?,
            user_id: row.try_get("user_id")?,
            name: row.try_get("name")?,
            email: row.try_get("email")?,
            channel: row.try_get("channel")?,
            code: row.try_get("code")?,
            status: row.try_get("status")?,
            commission_rate: row.try_get("commission_rate")?,
            clicks: row.try_get("clicks")?,
            orders: row.try_get("orders")?,
            commissions_taka: row.try_get("commissions")?,
            links: row.try_get("links")?,
            created_at: row.try_get("created_at")?,
        });
    }
    let total_pages = if total == 0 {
        0
    } else {
        (total + per_page as i64 - 1) / per_page as i64
    };
    // `items` is the paginated contract; `affiliates` is kept for
    // older callers of this endpoint.
    Ok(Json(ApiResponse::new(serde_json::json!({
        "items": affiliates,
        "affiliates": affiliates,
        "total": total,
        "page": page,
        "per_page": per_page,
        "total_pages": total_pages,
        "from": from,
        "to": to,
    }))))
}

/// Mirror an affiliate admin mutation into the platform
/// admin_audit_log (with reason, migration 039) next to the
/// affiliate-specific audit row.
#[allow(clippy::too_many_arguments)]
async fn admin_audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    actor: &str,
    action: &str,
    target_type: &str,
    target_id: &str,
    before: Option<&str>,
    after: Option<&str>,
    reason: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, \
          before_status, after_status, reason) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(action)
    .bind(target_type)
    .bind(target_id)
    .bind(before)
    .bind(after)
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

/// PATCH {status?, commission_rate?} — commission_rate may be null
/// (clear the rate); absent = unchanged. Parsed from raw JSON so
/// null vs absent stays distinguishable.
async fn admin_patch_affiliate(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let obj = body
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("body must be an object".into()))?;
    // Activation requires a proven inbox (grandfathered accounts
    // pass inside the helper). Checked before the tx opens.
    if obj.get("status").and_then(|v| v.as_str()) == Some("approved") {
        let owner: Option<String> =
            sqlx::query_scalar("SELECT user_id FROM affiliates WHERE id = ?")
                .bind(&id)
                .fetch_optional(&state.pool)
                .await?;
        let owner = owner.ok_or_else(|| ApiError::NotFound(format!("affiliate {id} not found")))?;
        crate::auth::require_email_verified(&state.pool, &owner).await?;
    }
    let mut tx = state.pool.begin().await?;
    let before_status: Option<String> =
        sqlx::query_scalar("SELECT status FROM affiliates WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    if before_status.is_none() {
        return Err(ApiError::NotFound(format!("affiliate {id} not found")));
    }
    if let Some(status) = obj.get("status") {
        let status = status.as_str().unwrap_or("");
        if !matches!(status, "pending" | "approved" | "rejected" | "suspended") {
            return Err(ApiError::BadRequest(
                "status must be pending, approved, rejected or suspended".into(),
            ));
        }
        sqlx::query("UPDATE affiliates SET status = ? WHERE id = ?")
            .bind(status)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
        if status != "approved" {
            // Leaving approved (suspended / rejected / back to
            // pending) kills the outbound surface in the same tx:
            // partner tokens revoked, webhooks deactivated, queued
            // deliveries failed so nothing fires after the ban.
            // The resolvers also re-check status on every call, so
            // even a token minted later cannot bypass this.
            sqlx::query(
                "UPDATE affiliate_api_tokens SET revoked_at = datetime('now') \
                 WHERE affiliate_id = ? AND revoked_at IS NULL",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "UPDATE affiliate_webhook_deliveries SET status = 'failed', \
                        last_error = 'affiliate no longer approved', \
                        next_retry_at = NULL \
                 WHERE status IN ('queued', 'sending') \
                   AND webhook_id IN (SELECT id FROM affiliate_webhooks \
                                       WHERE affiliate_id = ?)",
            )
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            sqlx::query("UPDATE affiliate_webhooks SET active = 0 WHERE affiliate_id = ?")
                .bind(&id)
                .execute(&mut *tx)
                .await?;
        }
    }
    if let Some(rate) = obj.get("commission_rate") {
        let rate: Option<f64> = if rate.is_null() {
            None
        } else {
            let r = rate.as_f64().ok_or_else(|| {
                ApiError::BadRequest("commission_rate must be a number or null".into())
            })?;
            if !(0.0..=50.0).contains(&r) {
                return Err(ApiError::BadRequest(
                    "commission_rate must be between 0 and 50".into(),
                ));
            }
            Some(r)
        };
        sqlx::query("UPDATE affiliates SET commission_rate = ? WHERE id = ?")
            .bind(rate)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        Some(&id),
        "affiliate_updated",
        Some("affiliate"),
        Some(&id),
        Some(&body.to_string()),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate.updated",
        "affiliate",
        &id,
        before_status.as_deref(),
        obj.get("status").and_then(|v| v.as_str()),
        Some(&body.to_string()),
    )
    .await?;
    tx.commit().await?;
    // Coupon sync (P1 #9): approval activates this affiliate's
    // AFF codes at every enabled store; suspend/reject/pending
    // deactivates them. Best-effort after commit, self-healed on
    // the affiliate's next plus read.
    if obj.get("status").is_some() {
        if let Err(e) = super::affiliate_plus::sync_affiliate_coupons(&state.pool, &id).await {
            tracing::error!(error = %e, "affiliate coupon sync failed");
        }
    }
    let row = sqlx::query("SELECT id, status, commission_rate FROM affiliates WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "id": row.try_get::<String, _>("id")?,
        "status": row.try_get::<String, _>("status")?,
        "commission_rate": row.try_get::<Option<f64>, _>("commission_rate")?,
    }))))
}

async fn admin_get_settings(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Settings>>> {
    require_role(&auth, &["admin"])?;
    Ok(Json(ApiResponse::new(load_settings(&state.pool).await)))
}

async fn admin_put_settings(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<Settings>>> {
    require_role(&auth, &["admin"])?;
    let obj = body
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("body must be an object".into()))?;
    let mut settings = load_settings(&state.pool).await;
    let days = |key: &str, min: i64| -> Result<Option<i64>> {
        match obj.get(key) {
            None => Ok(None),
            Some(v) => {
                let n = v
                    .as_i64()
                    .ok_or_else(|| ApiError::BadRequest(format!("{key} must be an integer")))?;
                if !(min..=365).contains(&n) {
                    return Err(ApiError::BadRequest(format!(
                        "{key} must be between {min} and 365"
                    )));
                }
                Ok(Some(n))
            }
        }
    };
    if let Some(n) = days("attribution_window_days", 1)? {
        settings.attribution_window_days = n;
    }
    if let Some(n) = days("cookie_days", 1)? {
        settings.cookie_days = n;
    }
    if let Some(n) = days("return_period_days", 0)? {
        settings.return_period_days = n;
    }
    if let Some(v) = obj.get("min_withdrawal_taka") {
        if v.is_null() {
            settings.min_withdrawal_taka = None;
        } else {
            let n = v.as_i64().ok_or_else(|| {
                ApiError::BadRequest(
                    "min_withdrawal_taka must be a positive integer or null".into(),
                )
            })?;
            if n <= 0 {
                return Err(ApiError::BadRequest(
                    "min_withdrawal_taka must be a positive integer or null".into(),
                ));
            }
            settings.min_withdrawal_taka = Some(n);
        }
    }
    if let Some(model) = obj.get("attribution_model") {
        let model = model.as_str().unwrap_or("");
        if !matches!(model, "last_click" | "first_click") {
            return Err(ApiError::BadRequest(
                "attribution_model must be last_click or first_click".into(),
            ));
        }
        // first_click is retired (P1 #5 perpetual attribution):
        // accepted for API compatibility, stored as last_click.
        settings.attribution_model = "last_click".to_string();
    }
    if let Some(v) = obj.get("referral_commission_percent") {
        if v.is_null() {
            settings.referral_commission_percent = None;
        } else {
            let n = v.as_f64().ok_or_else(|| {
                ApiError::BadRequest("referral_commission_percent must be a number or null".into())
            })?;
            if !(0.0..=100.0).contains(&n) {
                return Err(ApiError::BadRequest(
                    "referral_commission_percent must be between 0 and 100".into(),
                ));
            }
            settings.referral_commission_percent = Some(n);
        }
    }
    if let Some(v) = obj.get("demo_min_withdrawal_taka") {
        let n = v.as_i64().ok_or_else(|| {
            ApiError::BadRequest("demo_min_withdrawal_taka must be a positive integer".into())
        })?;
        if n <= 0 {
            return Err(ApiError::BadRequest(
                "demo_min_withdrawal_taka must be a positive integer".into(),
            ));
        }
        settings.demo_min_withdrawal_taka = n;
    }
    if let Some(v) = obj.get("demo_payout_method") {
        let m = v.as_str().unwrap_or("");
        if !matches!(m, "bkash" | "nagad" | "bank") {
            return Err(ApiError::BadRequest(
                "demo_payout_method must be bkash, nagad or bank".into(),
            ));
        }
        settings.demo_payout_method = m.to_string();
    }
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO affiliate_settings \
            (id, attribution_window_days, attribution_model, cookie_days, \
             return_period_days, min_withdrawal_taka, \
             demo_min_withdrawal_taka, demo_payout_method, \
             referral_commission_percent, updated_at) \
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now')) \
         ON CONFLICT(id) DO UPDATE SET \
            attribution_window_days = excluded.attribution_window_days, \
            attribution_model = excluded.attribution_model, \
            cookie_days = excluded.cookie_days, \
            return_period_days = excluded.return_period_days, \
            min_withdrawal_taka = excluded.min_withdrawal_taka, \
            demo_min_withdrawal_taka = excluded.demo_min_withdrawal_taka, \
            demo_payout_method = excluded.demo_payout_method, \
            referral_commission_percent = excluded.referral_commission_percent, \
            updated_at = datetime('now')",
    )
    .bind(settings.attribution_window_days)
    .bind(&settings.attribution_model)
    .bind(settings.cookie_days)
    .bind(settings.return_period_days)
    .bind(settings.min_withdrawal_taka)
    .bind(settings.demo_min_withdrawal_taka)
    .bind(&settings.demo_payout_method)
    .bind(settings.referral_commission_percent)
    .execute(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        None,
        "affiliate_settings_updated",
        Some("affiliate_settings"),
        Some("1"),
        Some(&body.to_string()),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_settings.updated",
        "affiliate_settings",
        "1",
        None,
        None,
        Some(&body.to_string()),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(settings)))
}

async fn admin_affiliate_analytics(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    lazy_sync(&state.pool, None).await;
    let pool = &state.pool;
    // Propagate DB errors: a failed count reported as 0 looks like
    // a real zero-traffic day (fake zeros on DB error).
    let scalar =
        |sql: &'static str| async move { sqlx::query_scalar::<_, i64>(sql).fetch_one(pool).await };
    let clicks = scalar("SELECT COUNT(*) FROM affiliate_clicks WHERE is_valid = 1").await?;
    let bot_clicks = scalar("SELECT COUNT(*) FROM affiliate_clicks WHERE is_bot = 1").await?;
    let unique_visitors = scalar(
        "SELECT COUNT(DISTINCT visitor_hash) FROM affiliate_clicks \
         WHERE is_valid = 1 AND visitor_hash IS NOT NULL",
    )
    .await?;
    let conversions = scalar(
        "SELECT COUNT(*) FROM affiliate_conversions \
         WHERE is_self_purchase = 0",
    )
    .await?;
    let self_purchases = scalar(
        "SELECT COUNT(*) FROM affiliate_conversions \
         WHERE is_self_purchase = 1",
    )
    .await?;
    let event_rows = sqlx::query("SELECT kind, COUNT(*) AS n FROM affiliate_events GROUP BY kind")
        .fetch_all(pool)
        .await?;
    let mut events = serde_json::Map::new();
    for row in &event_rows {
        events.insert(
            row.try_get::<String, _>("kind")?,
            serde_json::json!(row.try_get::<i64, _>("n")?),
        );
    }
    let commission_rows = sqlx::query(&format!(
        "SELECT c.status, COUNT(*) AS n, \
                COALESCE(SUM(CASE WHEN c.status IN ('pending','approved','paid') \
                                  THEN {} ELSE c.amount_taka END), 0) AS s \
         FROM affiliate_commissions c GROUP BY c.status",
        commission_effective_expr("c")
    ))
    .fetch_all(pool)
    .await?;
    let mut commissions = serde_json::Map::new();
    for row in &commission_rows {
        commissions.insert(
            row.try_get::<String, _>("status")?,
            serde_json::json!({
                "count": row.try_get::<i64, _>("n")?,
                "amount_taka": row.try_get::<i64, _>("s")?,
            }),
        );
    }
    let top_rows = sqlx::query(
        "SELECT a.id, a.name, a.code, a.clicks, a.orders, a.commissions \
         FROM affiliates a ORDER BY a.commissions DESC, a.clicks DESC LIMIT 10",
    )
    .fetch_all(pool)
    .await?;
    let mut top_affiliates: Vec<serde_json::Value> = Vec::new();
    for row in &top_rows {
        top_affiliates.push(serde_json::json!({
            "id": row.try_get::<String, _>("id")?,
            "name": row.try_get::<String, _>("name")?,
            "code": row.try_get::<String, _>("code")?,
            "clicks": row.try_get::<i64, _>("clicks")?,
            "orders": row.try_get::<i64, _>("orders")?,
            "commissions_taka": row.try_get::<i64, _>("commissions")?,
        }));
    }
    Ok(Json(ApiResponse::new(serde_json::json!({
        "clicks": clicks,
        "bot_clicks": bot_clicks,
        "unique_visitors": unique_visitors,
        "conversions": conversions,
        "self_purchases": self_purchases,
        "self_purchases_blocked": 0,
        "conversion_rate": conversion_rate(conversions, clicks),
        "events": events,
        "commissions": commissions,
        "top_affiliates": top_affiliates,
    }))))
}

async fn admin_transition_commission(
    state: &AppState,
    auth: &AuthUser,
    id: &str,
    to: &str,
    reason: Option<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(auth, &["admin"])?;
    // Re-sync first: a commission on a cancelled/refunded order
    // reverses here instead of being manually approved.
    if let Ok(Some(affiliate_id)) = sqlx::query_scalar::<_, String>(
        "SELECT affiliate_id FROM affiliate_commissions WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&state.pool)
    .await
    {
        sync_lifecycle(&state.pool, Some(&affiliate_id), None).await?;
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(
        "SELECT affiliate_id, amount_taka, status FROM affiliate_commissions \
         WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("commission {id} not found")))?;
    let affiliate_id: String = row.try_get("affiliate_id")?;
    let amount: i64 = row.try_get("amount_taka")?;
    let status: String = row.try_get("status")?;
    if to == "approved" {
        // P1 #8: manual approval obeys the same gate as
        // maturation — no withdrawable balance for a suspended /
        // rejected / KYC-revoked affiliate. Reject stays allowed.
        let gate: Option<(String, Option<String>, Option<String>)> = sqlx::query_as(
            "SELECT a.status, \
                    (SELECT k.status FROM affiliate_kyc k \
                      WHERE k.affiliate_id = a.id), \
                    (SELECT u.suspended_at FROM users u WHERE u.id = a.user_id) \
             FROM affiliates a WHERE a.id = ?",
        )
        .bind(&affiliate_id)
        .fetch_optional(&mut *tx)
        .await?;
        let ok = matches!(&gate, Some((st, kyc, susp))
            if susp.is_none()
                && earning_ready(st, kyc.as_deref().unwrap_or("not_submitted")));
        if !ok {
            return Err(ApiError::Conflict(
                "affiliate is not approved with approved KYC; commission cannot be approved".into(),
            ));
        }
    }
    if status != "pending" {
        return Err(ApiError::Conflict(format!(
            "only pending commissions can be {to}; this one is {status}"
        )));
    }
    sqlx::query(
        "UPDATE affiliate_commissions SET status = ?, \
         updated_at = datetime('now') WHERE id = ? AND status = 'pending'",
    )
    .bind(to)
    .bind(id)
    .execute(&mut *tx)
    .await?;
    let (kind, signed) = if to == "approved" {
        ("approve", amount)
    } else {
        ("reject", -amount)
    };
    sqlx::query(
        "INSERT OR IGNORE INTO affiliate_commission_ledger \
            (id, commission_id, affiliate_id, kind, amount_taka) \
         VALUES (?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(id)
    .bind(&affiliate_id)
    .bind(kind)
    .bind(signed)
    .execute(&mut *tx)
    .await?;
    if to == "rejected" {
        let effective: i64 = sqlx::query_scalar(&format!(
            "SELECT {} FROM affiliate_commissions c WHERE c.id = ?",
            commission_effective_expr("c")
        ))
        .bind(id)
        .fetch_one(&mut *tx)
        .await?;
        sqlx::query(
            "UPDATE affiliates SET commissions = MAX(commissions - ?, 0) \
             WHERE id = ?",
        )
        .bind(effective)
        .bind(&affiliate_id)
        .execute(&mut *tx)
        .await?;
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        Some(&affiliate_id),
        &format!("commission_{to}"),
        Some("affiliate_commission"),
        Some(id),
        reason.as_deref(),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        &format!("affiliate_commission.{to}"),
        "affiliate_commission",
        id,
        Some(&status),
        Some(to),
        reason.as_deref(),
    )
    .await?;
    tx.commit().await?;
    // Manual approval notifies like maturation does (best-effort).
    // Rejection has no template and stays silent here.
    if to == "approved" {
        notify_affiliate(
            &state.pool,
            &affiliate_id,
            "commission_approved",
            format!("Commission approved: ৳{amount}"),
            "",
            amount,
        )
        .await;
    }
    Ok(Json(ApiResponse::new(serde_json::json!({
        "id": id, "status": to, "amount_taka": amount,
    }))))
}

fn reason_from_body(body: &Option<Json<serde_json::Value>>) -> Option<String> {
    body.as_ref()
        .and_then(|Json(v)| v.get("reason").and_then(|r| r.as_str()))
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(str::to_string)
}

async fn admin_approve_commission(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    body: Option<Json<serde_json::Value>>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    admin_transition_commission(&state, &auth, &id, "approved", reason_from_body(&body)).await
}

async fn admin_reject_commission(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    body: Option<Json<serde_json::Value>>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    admin_transition_commission(&state, &auth, &id, "rejected", reason_from_body(&body)).await
}

async fn admin_list_withdrawals(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    // Admin queue must show post-sync truth, not stale approvals.
    lazy_sync(&state.pool, None).await;
    // Admin-only endpoint: include the FULL payout destination so
    // a manual payout is actually possible — the SNAPSHOT stamped
    // at request time (migration-050 payout_account column, kind
    // from the audit detail), never the affiliate's current KYC
    // destination. Only legacy rows with no snapshot fall back to
    // current KYC, flagged via destination_source. The
    // affiliate-facing payments API stays masked (last4 only).
    let mut conn = state.pool.acquire().await?;
    let snapshot_account_expr =
        if table_has_column(&mut conn, "affiliate_withdrawals", "payout_account").await {
            "w.payout_account"
        } else {
            "NULL"
        };
    drop(conn);
    let rows = sqlx::query(&format!(
        "SELECT w.id, w.affiliate_id, a.name AS affiliate_name, \
                a.status AS affiliate_status, \
                w.amount_taka, w.payment_method_id, w.method_label, \
                w.status, w.created_at, w.processed_at, \
                k.status AS kyc_status, k.full_name AS kyc_full_name, \
                k.phone AS kyc_phone, k.payment_kind, k.payment_account, \
                {snapshot_account_expr} AS snapshot_account, \
                (SELECT json_extract(al.detail, '$.payment_kind') \
                   FROM affiliate_audit_logs al \
                  WHERE al.entity = 'affiliate_withdrawal' \
                    AND al.entity_id = w.id \
                    AND al.action = 'withdrawal_requested' \
                    AND al.detail IS NOT NULL \
                  ORDER BY al.created_at DESC, al.rowid DESC LIMIT 1) \
                    AS snapshot_kind, \
                (SELECT json_extract(al.detail, '$.payout_account') \
                   FROM affiliate_audit_logs al \
                  WHERE al.entity = 'affiliate_withdrawal' \
                    AND al.entity_id = w.id \
                    AND al.action = 'withdrawal_requested' \
                    AND al.detail IS NOT NULL \
                  ORDER BY al.created_at DESC, al.rowid DESC LIMIT 1) \
                    AS audit_account, \
                (SELECT CASE WHEN pm.last4 IS NOT NULL AND pm.last4 <> '' \
                             THEN pm.kind || ' ••••' || pm.last4 \
                             ELSE pm.kind END \
                   FROM payment_methods pm \
                  WHERE pm.id = w.payment_method_id) AS destination_masked \
         FROM affiliate_withdrawals w \
         JOIN affiliates a ON a.id = w.affiliate_id \
         LEFT JOIN affiliate_kyc k ON k.affiliate_id = w.affiliate_id \
         ORDER BY w.created_at DESC, w.rowid DESC LIMIT 500"
    ))
    .fetch_all(&state.pool)
    .await?;
    let withdrawals: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            let current_kind = row
                .try_get::<Option<String>, _>("payment_kind")
                .ok()
                .flatten();
            let current_account = row
                .try_get::<Option<String>, _>("payment_account")
                .ok()
                .flatten();
            let snapshot_account = row
                .try_get::<Option<String>, _>("snapshot_account")
                .ok()
                .flatten()
                .filter(|a| !a.trim().is_empty())
                .or_else(|| {
                    row.try_get::<Option<String>, _>("audit_account")
                        .ok()
                        .flatten()
                        .filter(|a| !a.trim().is_empty())
                });
            let snapshot_kind = row
                .try_get::<Option<String>, _>("snapshot_kind")
                .ok()
                .flatten()
                .filter(|k| !k.trim().is_empty());
            let has_snapshot = snapshot_account.is_some();
            let kind = if has_snapshot {
                snapshot_kind.or_else(|| current_kind.clone())
            } else {
                current_kind.clone()
            };
            let account = snapshot_account.or_else(|| current_account.clone());
            let destination_full = match (&kind, &account) {
                (Some(k), Some(a)) if !a.trim().is_empty() => Some(format!("{k} {a}")),
                _ => None,
            };
            // Masked display follows the snapshot too, not the
            // payment method's current label.
            let destination_masked = if has_snapshot {
                match (&kind, &account) {
                    (Some(k), Some(a)) => Some(format!("{k} {}", mask_tail(a, 4))),
                    _ => None,
                }
            } else {
                row.try_get::<Option<String>, _>("destination_masked")
                    .ok()
                    .flatten()
            };
            let payout_account = account.clone();
            let destination_source = if has_snapshot {
                "snapshot"
            } else {
                "current_kyc_legacy"
            };
            serde_json::json!({
                "id": row.try_get::<String, _>("id").unwrap_or_default(),
                "affiliate_id":
                    row.try_get::<String, _>("affiliate_id").unwrap_or_default(),
                "affiliate_name":
                    row.try_get::<String, _>("affiliate_name").unwrap_or_default(),
                "affiliate_status":
                    row.try_get::<String, _>("affiliate_status").unwrap_or_default(),
                "amount_taka": row.try_get::<i64, _>("amount_taka").unwrap_or(0),
                "method_id": row
                    .try_get::<Option<String>, _>("payment_method_id")
                    .ok().flatten(),
                "method_label": row
                    .try_get::<Option<String>, _>("method_label")
                    .ok().flatten(),
                "destination_masked": destination_masked,
                "destination_full": destination_full,
                "payout_account": payout_account,
                "destination_source": destination_source,
                "payout_destination": {
                    "kind": kind,
                    "account": account,
                    "account_masked": account
                        .as_deref()
                        .map(|a| mask_tail(a, 4)),
                    "kyc_status": row
                        .try_get::<Option<String>, _>("kyc_status")
                        .ok().flatten(),
                    "full_name": row
                        .try_get::<Option<String>, _>("kyc_full_name")
                        .ok().flatten(),
                    "phone": row
                        .try_get::<Option<String>, _>("kyc_phone")
                        .ok().flatten(),
                },
                "status": row.try_get::<String, _>("status").unwrap_or_default(),
                "created_at":
                    row.try_get::<String, _>("created_at").unwrap_or_default(),
                "processed_at": row
                    .try_get::<Option<String>, _>("processed_at")
                    .ok().flatten(),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "withdrawals": withdrawals }),
    )))
}

/// PATCH {status, reason?}: pending -> approved|paid|rejected,
/// approved -> paid|rejected; paid/rejected are terminal.
/// 'paid' records a manual payout done outside the system (no rail)
/// and allocates oldest approved commissions to 'paid' with ledger
/// payout entries. Approve/paid re-sync lifecycle, re-check the
/// affiliate/KYC/destination gate and re-check the balance inside
/// the transaction, so a commission cancelled/refunded after the
/// request can never be approved or paid. Reject is always allowed
/// (it is how a stuck pending request is cleared).
async fn admin_patch_withdrawal(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let to = body
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if !matches!(to.as_str(), "approved" | "paid" | "rejected") {
        return Err(ApiError::BadRequest(
            "status must be approved, paid or rejected".into(),
        ));
    }
    let reason = body
        .get("reason")
        .and_then(|v| v.as_str())
        .map(str::trim)
        .filter(|r| !r.is_empty())
        .map(|r| r.chars().take(500).collect::<String>());
    // Resolve the affiliate, then re-sync BEFORE opening the write
    // transaction (sync opens its own per-conversion transactions).
    let affiliate_id: String =
        sqlx::query_scalar("SELECT affiliate_id FROM affiliate_withdrawals WHERE id = ?")
            .bind(&id)
            .fetch_optional(&state.pool)
            .await?
            .ok_or_else(|| ApiError::NotFound(format!("withdrawal {id} not found")))?;
    sync_lifecycle(&state.pool, Some(&affiliate_id), None).await?;
    if to != "rejected" {
        withdrawal_gate(&state.pool, &affiliate_id).await?;
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(
        "SELECT affiliate_id, amount_taka, status FROM affiliate_withdrawals \
         WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("withdrawal {id} not found")))?;
    let affiliate_id: String = row.try_get("affiliate_id")?;
    let amount: i64 = row.try_get("amount_taka")?;
    let from: String = row.try_get("status")?;
    let allowed = matches!(
        (from.as_str(), to.as_str()),
        ("pending", "approved" | "paid" | "rejected") | ("approved", "paid" | "rejected")
    );
    if !allowed {
        return Err(ApiError::Conflict(format!(
            "withdrawal cannot move from {from} to {to}"
        )));
    }
    if to != "rejected" {
        // Balance re-check excluding this withdrawal itself, using
        // the SAME canonical effective-commission formula as the
        // affiliate-facing balance (adjustments + freeze honored):
        // frozen/clawed-back money cannot cover an approval/payout.
        let cover = available_taka_excluding(&mut *tx, &affiliate_id, Some(&id)).await?;
        if amount > cover {
            return Err(ApiError::Conflict(format!(
                "withdrawal of ৳{amount} exceeds the affiliate's \
                 post-sync balance of ৳{}; reject it or wait for \
                 new approved commission",
                cover.max(0)
            )));
        }
    }
    sqlx::query(
        "UPDATE affiliate_withdrawals SET status = ?, \
         processed_at = datetime('now') WHERE id = ? AND status = ?",
    )
    .bind(&to)
    .bind(&id)
    .bind(&from)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE affiliate_payouts SET status = ?, \
         processed_at = datetime('now') WHERE withdrawal_id = ?",
    )
    .bind(&to)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if to == "paid" {
        let mut remaining = amount;
        // Allocatable per commission = effective value (snapshot +
        // adjustments − frozen withholding) minus what earlier
        // payouts already allocated in the ledger. Frozen or
        // clawed-back taka is never allocated to a payout.
        let approved = sqlx::query(&format!(
            "SELECT c.id, {} - COALESCE((SELECT -SUM(l.amount_taka) FROM affiliate_commission_ledger l WHERE l.commission_id = c.id AND l.kind = 'payout'), 0) AS amount_taka, \
                    {} AS frozen_taka FROM affiliate_commissions c \
             WHERE c.affiliate_id = ? AND c.status = 'approved' \
             ORDER BY c.created_at, c.rowid",
            commission_effective_expr("c"),
            commission_frozen_expr("c")
        ))
        .bind(&affiliate_id)
        .fetch_all(&mut *tx)
        .await?;
        for commission in &approved {
            if remaining <= 0 {
                break;
            }
            let cid: String = commission.try_get("id")?;
            let camount: i64 = commission.try_get("amount_taka")?;
            let frozen_taka: i64 = commission.try_get("frozen_taka").unwrap_or(0);
            if camount <= 0 {
                continue;
            }
            let allocated = camount.min(remaining);
            sqlx::query(
                "INSERT INTO affiliate_commission_ledger \
                    (id, commission_id, affiliate_id, kind, amount_taka, ref) \
                 VALUES (?, ?, ?, 'payout', ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&cid)
            .bind(&affiliate_id)
            .bind(-allocated)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
            // Flip to paid only when nothing is withheld: a frozen
            // remainder must stay 'approved' so it becomes
            // allocatable again after an unfreeze (the allocation
            // scan above only reads approved rows).
            if allocated == camount && frozen_taka <= 0 {
                sqlx::query(
                    "UPDATE affiliate_commissions SET status = 'paid', \
                     updated_at = datetime('now') WHERE id = ?",
                )
                .bind(&cid)
                .execute(&mut *tx)
                .await?;
            }
            remaining -= allocated;
        }
        if remaining > 0 {
            // Balance check passed on approved+paid, but there is
            // not enough still-approved commission to allocate
            // (e.g. it was already paid out under another
            // withdrawal). Never record a paid withdrawal the
            // ledger cannot cover.
            return Err(ApiError::Conflict(format!(
                "only ৳{} of approved commission remains to allocate \
                 for this ৳{amount} payout",
                amount - remaining
            )));
        }
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        Some(&affiliate_id),
        &format!("withdrawal_{to}"),
        Some("affiliate_withdrawal"),
        Some(&id),
        reason.as_deref(),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        &format!("affiliate_withdrawal.{to}"),
        "affiliate_withdrawal",
        &id,
        Some(&from),
        Some(&to),
        reason.as_deref(),
    )
    .await?;
    // Pay/approve response carries the request-time snapshot
    // destination (migration-050 column / audit fallback), never
    // the affiliate's current KYC destination. Legacy rows with
    // no snapshot fall back to current KYC, flagged as such.
    let (snapshot_kind, snapshot_account) = withdrawal_payout_snapshot(&mut tx, &id).await;
    let (payout_kind, payout_account, destination_source) = match snapshot_account {
        Some(account) => (snapshot_kind, Some(account), "snapshot"),
        None => {
            let current: Option<(Option<String>, Option<String>)> = sqlx::query_as(
                "SELECT payment_kind, payment_account FROM affiliate_kyc \
                 WHERE affiliate_id = ?",
            )
            .bind(&affiliate_id)
            .fetch_optional(&mut *tx)
            .await?;
            let (kind, account) = current.unwrap_or((None, None));
            (kind, account, "current_kyc_legacy")
        }
    };
    let destination_full = match (&payout_kind, &payout_account) {
        (Some(k), Some(a)) if !a.trim().is_empty() => Some(format!("{k} {a}")),
        _ => None,
    };
    tx.commit().await?;
    // Lifecycle notification (best-effort, after commit): approved /
    // rejected use the payout templates; paid is the commission
    // allocation completing, so it uses commission_paid (one notice,
    // not two for the same money).
    let (key, title, body_text) = match to.as_str() {
        "approved" => (
            "payout_approved",
            format!("Payout approved: ৳{amount}"),
            String::new(),
        ),
        "paid" => (
            "commission_paid",
            format!("Commission paid: ৳{amount}"),
            String::new(),
        ),
        _ => (
            "payout_rejected",
            format!("Payout request was not approved: ৳{amount}"),
            reason.clone().unwrap_or_default(),
        ),
    };
    notify_affiliate(&state.pool, &affiliate_id, key, title, &body_text, amount).await;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "id": id, "status": to, "amount_taka": amount,
        "payout_account": payout_account.clone(),
        "destination_full": destination_full,
        "destination_source": destination_source,
        "payout_destination": {
            "kind": payout_kind,
            "account": payout_account,
        },
    }))))
}

async fn admin_list_audit_logs(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let rows = sqlx::query(
        "SELECT id, actor_user_id, affiliate_id, action, entity, entity_id, \
                detail, created_at \
         FROM affiliate_audit_logs \
         ORDER BY created_at DESC, rowid DESC LIMIT 500",
    )
    .fetch_all(&state.pool)
    .await?;
    let logs: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            serde_json::json!({
                "id": row.try_get::<String, _>("id").unwrap_or_default(),
                "actor_user_id": row
                    .try_get::<Option<String>, _>("actor_user_id")
                    .ok().flatten(),
                "affiliate_id": row
                    .try_get::<Option<String>, _>("affiliate_id")
                    .ok().flatten(),
                "action": row.try_get::<String, _>("action").unwrap_or_default(),
                "entity": row.try_get::<Option<String>, _>("entity")
                    .ok().flatten(),
                "entity_id": row.try_get::<Option<String>, _>("entity_id")
                    .ok().flatten(),
                "detail": row.try_get::<Option<String>, _>("detail")
                    .ok().flatten(),
                "created_at":
                    row.try_get::<String, _>("created_at").unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "audit_logs": logs }),
    )))
}

// --- Commission rules (admin) ----------------------------------------------

#[derive(Debug, Deserialize)]
pub struct RuleBody {
    pub scope: String,
    pub scope_id: Option<String>,
    pub rate_percent: Option<f64>,
    pub status: Option<String>,
}

fn valid_rule(body: &RuleBody) -> Result<(Option<String>, String)> {
    if !matches!(
        body.scope.as_str(),
        "global" | "seller" | "product" | "category"
    ) {
        return Err(ApiError::BadRequest(
            "scope must be global, seller, product or category".into(),
        ));
    }
    let scope_id = body
        .scope_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if body.scope != "global" && scope_id.is_none() {
        return Err(ApiError::BadRequest(
            "scope_id is required for seller/product/category rules".into(),
        ));
    }
    if let Some(rate) = body.rate_percent {
        if !(0.0..=100.0).contains(&rate) {
            return Err(ApiError::BadRequest(
                "rate_percent must be between 0 and 100".into(),
            ));
        }
    }
    let status = body.status.clone().unwrap_or_else(|| "active".into());
    if !matches!(status.as_str(), "active" | "inactive") {
        return Err(ApiError::BadRequest(
            "status must be active or inactive".into(),
        ));
    }
    Ok((
        if body.scope == "global" {
            None
        } else {
            scope_id
        },
        status,
    ))
}

fn rule_json(row: &sqlx::sqlite::SqliteRow) -> serde_json::Value {
    serde_json::json!({
        "id": row.try_get::<String, _>("id").unwrap_or_default(),
        "scope": row.try_get::<String, _>("scope").unwrap_or_default(),
        "scope_id": row.try_get::<Option<String>, _>("scope_id").ok().flatten(),
        "rate_percent": row.try_get::<Option<f64>, _>("rate_percent").ok().flatten(),
        "status": row.try_get::<String, _>("status").unwrap_or_default(),
        "created_at": row.try_get::<String, _>("created_at").unwrap_or_default(),
        "updated_at": row.try_get::<String, _>("updated_at").unwrap_or_default(),
    })
}

const RULE_SELECT: &str = "SELECT id, scope, scope_id, rate_percent, status, \
    created_at, updated_at FROM affiliate_commission_rules";

async fn admin_list_rules(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let rows = sqlx::query(&format!("{RULE_SELECT} ORDER BY scope, created_at"))
        .fetch_all(&state.pool)
        .await?;
    let rules: Vec<serde_json::Value> = rows.iter().map(rule_json).collect();
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "rules": rules }),
    )))
}

async fn admin_create_rule(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<RuleBody>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>)> {
    require_role(&auth, &["admin"])?;
    let (scope_id, status) = valid_rule(&body)?;
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO affiliate_commission_rules \
            (id, scope, scope_id, rate_percent, status) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&body.scope)
    .bind(&scope_id)
    .bind(body.rate_percent)
    .bind(&status)
    .execute(&mut *tx)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            ApiError::Conflict("a rule already exists for this scope".into())
        }
        other => ApiError::from(other),
    })?;
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        None,
        "commission_rule_created",
        Some("affiliate_commission_rule"),
        Some(&id),
        None,
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_commission_rule.created",
        "affiliate_commission_rule",
        &id,
        None,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!("{RULE_SELECT} WHERE id = ?"))
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(rule_json(&row)))))
}

/// Rule edits are PROSPECTIVE only: already-earned commission rows
/// carry their own snapshot (`amount_taka` + `rate_percent` +
/// `base_amount_taka`, written at attribution time in
/// `attribute_order`) and are never recomputed from current rules.
/// Editing/deleting a rule changes only future attributions.
async fn admin_update_rule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<RuleBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let (scope_id, status) = valid_rule(&body)?;
    let mut tx = state.pool.begin().await?;
    let done = sqlx::query(
        "UPDATE affiliate_commission_rules \
         SET scope = ?, scope_id = ?, rate_percent = ?, status = ?, \
             updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&body.scope)
    .bind(&scope_id)
    .bind(body.rate_percent)
    .bind(&status)
    .bind(&id)
    .execute(&mut *tx)
    .await
    .map_err(|e| match e {
        sqlx::Error::Database(db) if db.is_unique_violation() => {
            ApiError::Conflict("a rule already exists for this scope".into())
        }
        other => ApiError::from(other),
    })?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("rule {id} not found")));
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        None,
        "commission_rule_updated",
        Some("affiliate_commission_rule"),
        Some(&id),
        None,
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_commission_rule.updated",
        "affiliate_commission_rule",
        &id,
        None,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    let row = sqlx::query(&format!("{RULE_SELECT} WHERE id = ?"))
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(rule_json(&row))))
}

async fn admin_delete_rule(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let mut tx = state.pool.begin().await?;
    let done = sqlx::query("DELETE FROM affiliate_commission_rules WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("rule {id} not found")));
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        None,
        "commission_rule_deleted",
        Some("affiliate_commission_rule"),
        Some(&id),
        None,
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_commission_rule.deleted",
        "affiliate_commission_rule",
        &id,
        None,
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "deleted": true, "id": id }),
    )))
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Affiliate KYC (migration 040, additive): stored for manual admin
// review. No external KYC provider is involved; approval is a human
// decision recorded with reviewer and note. NID is returned masked
// to the affiliate and in admin lists.
// ---------------------------------------------------------------------------

fn mask_tail(value: &str, keep: usize) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() <= keep {
        return "*".repeat(chars.len());
    }
    let tail: String = chars[chars.len() - keep..].iter().collect();
    format!("{}{}", "*".repeat(chars.len() - keep), tail)
}

#[derive(Debug, Serialize)]
pub struct KycOut {
    pub status: String,
    pub full_name: Option<String>,
    pub nid_masked: Option<String>,
    pub phone: Option<String>,
    pub payment_kind: Option<String>,
    pub payment_account_masked: Option<String>,
    pub review_note: Option<String>,
    pub submitted_at: Option<String>,
    pub reviewed_at: Option<String>,
}

fn kyc_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<KycOut> {
    Ok(KycOut {
        status: row.try_get("status")?,
        full_name: row.try_get("full_name")?,
        nid_masked: row
            .try_get::<Option<String>, _>("nid_number")?
            .map(|v| mask_tail(&v, 4)),
        phone: row.try_get("phone")?,
        payment_kind: row.try_get("payment_kind")?,
        payment_account_masked: row
            .try_get::<Option<String>, _>("payment_account")?
            .map(|v| mask_tail(&v, 4)),
        review_note: row.try_get("review_note")?,
        submitted_at: row.try_get("submitted_at")?,
        reviewed_at: row.try_get("reviewed_at")?,
    })
}

const KYC_SELECT: &str = "SELECT affiliate_id, full_name, nid_number, phone, \
    payment_kind, payment_account, status, review_note, submitted_at, \
    reviewed_at FROM affiliate_kyc";

async fn get_kyc(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<KycOut>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let row = sqlx::query(&format!("{KYC_SELECT} WHERE affiliate_id = ?"))
        .bind(&affiliate_id)
        .fetch_optional(&state.pool)
        .await?;
    let out = match row {
        Some(row) => kyc_from_row(&row)?,
        None => KycOut {
            status: "not_submitted".into(),
            full_name: None,
            nid_masked: None,
            phone: None,
            payment_kind: None,
            payment_account_masked: None,
            review_note: None,
            submitted_at: None,
            reviewed_at: None,
        },
    };
    Ok(Json(ApiResponse::new(out)))
}

/// Normalise a BD mobile to 11 digits `01[3-9]xxxxxxxx`,
/// accepting a `880`/`+880` country prefix. None = not a valid
/// BD mobile (wrong length/prefix/operator digit).
fn normalize_bd_mobile(raw: &str) -> Option<String> {
    let digits: String = raw.chars().filter(|c| c.is_ascii_digit()).collect();
    let local = if digits.len() == 13 && digits.starts_with("880") {
        digits[3..].to_string()
    } else {
        digits
    };
    let b = local.as_bytes();
    if local.len() == 11 && b[0] == b'0' && b[1] == b'1' && (b'3'..=b'9').contains(&b[2]) {
        Some(local)
    } else {
        None
    }
}

#[derive(Debug, Deserialize)]
pub struct SubmitKycBody {
    pub full_name: String,
    pub nid_number: String,
    pub phone: String,
    pub payment_kind: String,
    pub payment_account: String,
}

async fn submit_kyc(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<SubmitKycBody>,
) -> Result<Json<ApiResponse<KycOut>>> {
    // KYC is the activation path, so pending may submit; rejected /
    // suspended are read-only. Inbox must be proven first.
    let affiliate_id =
        require_affiliate_write(&state.pool, &auth.user_id, true, "submitting KYC").await?;
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    check_rate("affiliate-kyc", &auth.user_id, AFFILIATE_PER_MIN)?;
    if kyc_status(&state.pool, &affiliate_id).await? == "approved" {
        return Err(ApiError::Conflict(
            "KYC is already approved; contact support to change payout details".into(),
        ));
    }
    let full_name = body.full_name.trim().to_string();
    if full_name.chars().count() < 3 || full_name.chars().count() > 100 {
        return Err(ApiError::BadRequest(
            "full_name must be between 3 and 100 characters".into(),
        ));
    }
    let nid: String = body
        .nid_number
        .chars()
        .filter(|c| c.is_ascii_digit())
        .collect();
    if !matches!(nid.len(), 10 | 13 | 17) {
        return Err(ApiError::BadRequest(
            "nid_number must be a 10, 13 or 17 digit NID number".into(),
        ));
    }
    let phone = normalize_bd_mobile(&body.phone).ok_or_else(|| {
        ApiError::BadRequest(
            "phone must be a Bangladeshi mobile number (01[3-9] + 8 digits, +880 accepted)".into(),
        )
    })?;
    let payment_kind = body.payment_kind.trim().to_lowercase();
    if !matches!(payment_kind.as_str(), "bkash" | "nagad" | "bank" | "rocket") {
        return Err(ApiError::BadRequest(
            "payment_kind must be bkash, nagad, rocket or bank".into(),
        ));
    }
    // Payout destination validation by kind: mobile-money
    // accounts ARE BD mobile numbers; bank accounts are 11-20
    // digits and never a repeated/sequential placeholder.
    let payment_account = if payment_kind == "bank" {
        let digits: String = body
            .payment_account
            .chars()
            .filter(|c| c.is_ascii_digit())
            .collect();
        let placeholder = digits
            .chars()
            .all(|c| c == digits.chars().next().unwrap_or('0'))
            || digits == "01234567890"
            || digits == "12345678901";
        if !(11..=20).contains(&digits.len()) || placeholder {
            return Err(ApiError::BadRequest(
                "bank payment_account must be an 11 to 20 digit account number".into(),
            ));
        }
        digits
    } else {
        normalize_bd_mobile(&body.payment_account).ok_or_else(|| {
            ApiError::BadRequest(format!(
                "{payment_kind} payment_account must be a Bangladeshi mobile number (01[3-9] + 8 digits, +880 accepted)"
            ))
        })?
    };
    // Identity uniqueness, checked inside a write tx so two
    // parallel submits cannot both claim one identity: one NID
    // and one payout destination per affiliate among
    // pending/approved KYC (rejected frees both). Generic
    // conflict — never reveals the other account.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let dup: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_kyc \
         WHERE affiliate_id <> ? AND status IN ('pending', 'approved') \
           AND (nid_number = ? \
             OR (payment_kind = ? AND payment_account = ?))",
    )
    .bind(&affiliate_id)
    .bind(&nid)
    .bind(&payment_kind)
    .bind(&payment_account)
    .fetch_one(&mut *tx)
    .await?;
    if dup > 0 {
        return Err(ApiError::Conflict(
            "this NID or payout account is already registered to another affiliate".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO affiliate_kyc \
            (affiliate_id, full_name, nid_number, phone, payment_kind, \
             payment_account, status, review_note, submitted_at, \
             reviewed_at, reviewed_by) \
         VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, datetime('now'), NULL, NULL) \
         ON CONFLICT(affiliate_id) DO UPDATE SET \
            full_name = excluded.full_name, \
            nid_number = excluded.nid_number, \
            phone = excluded.phone, \
            payment_kind = excluded.payment_kind, \
            payment_account = excluded.payment_account, \
            status = 'pending', review_note = NULL, \
            submitted_at = datetime('now'), \
            reviewed_at = NULL, reviewed_by = NULL",
    )
    .bind(&affiliate_id)
    .bind(&full_name)
    .bind(&nid)
    .bind(&phone)
    .bind(&payment_kind)
    .bind(&payment_account)
    .execute(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        Some(&affiliate_id),
        "kyc_submitted",
        Some("affiliate_kyc"),
        Some(&affiliate_id),
        None,
    )
    .await?;
    tx.commit().await?;
    get_kyc(State(state), auth).await
}

async fn admin_list_kyc(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Vec<serde_json::Value>>>> {
    require_role(&auth, &["admin"])?;
    let rows = sqlx::query(&format!(
        "{KYC_SELECT} ORDER BY submitted_at DESC LIMIT 200"
    ))
    .fetch_all(&state.pool)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let kyc = kyc_from_row(row)?;
        out.push(serde_json::json!({
            "affiliate_id": row.try_get::<String, _>("affiliate_id")?,
            "status": kyc.status,
            "full_name": kyc.full_name,
            "nid_masked": kyc.nid_masked,
            "phone": kyc.phone,
            "payment_kind": kyc.payment_kind,
            "payment_account_masked": kyc.payment_account_masked,
            "review_note": kyc.review_note,
            "submitted_at": kyc.submitted_at,
            "reviewed_at": kyc.reviewed_at,
        }));
    }
    Ok(Json(ApiResponse::new(out)))
}

#[derive(Debug, Deserialize)]
pub struct ReviewKycBody {
    pub status: String,
    pub review_note: Option<String>,
}

async fn admin_review_kyc(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<ReviewKycBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    if !matches!(body.status.as_str(), "approved" | "rejected") {
        return Err(ApiError::BadRequest(
            "status must be approved or rejected".into(),
        ));
    }
    let note = body
        .review_note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if body.status == "rejected" && note.is_none() {
        return Err(ApiError::BadRequest(
            "review_note is required when rejecting KYC".into(),
        ));
    }
    if body.status == "approved" {
        // KYC approval + affiliate approval = earning switched on;
        // the inbox must be proven first (grandfathered pass).
        let owner: Option<String> =
            sqlx::query_scalar("SELECT user_id FROM affiliates WHERE id = ?")
                .bind(&id)
                .fetch_optional(&state.pool)
                .await?;
        if let Some(owner) = owner {
            crate::auth::require_email_verified(&state.pool, &owner).await?;
        }
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if body.status == "approved" {
        // Legacy duplicate identities (pre-uniqueness rows): a
        // second approval of the same NID/payout is refused.
        let dup: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_kyc mine \
             JOIN affiliate_kyc other \
               ON other.affiliate_id <> mine.affiliate_id \
              AND other.status = 'approved' \
              AND (other.nid_number = mine.nid_number \
                OR (other.payment_kind = mine.payment_kind \
                    AND other.payment_account = mine.payment_account)) \
             WHERE mine.affiliate_id = ?",
        )
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
        if dup > 0 {
            return Err(ApiError::Conflict(
                "another approved affiliate already uses this NID or payout account".into(),
            ));
        }
    }
    let done = sqlx::query(
        "UPDATE affiliate_kyc SET status = ?, review_note = ?, \
            reviewed_at = datetime('now'), reviewed_by = ? \
         WHERE affiliate_id = ?",
    )
    .bind(&body.status)
    .bind(&note)
    .bind(&auth.user_id)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!(
            "kyc for affiliate {id} not found"
        )));
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        Some(&id),
        "kyc_reviewed",
        Some("affiliate_kyc"),
        Some(&id),
        Some(&body.status),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_kyc.reviewed",
        "affiliate_kyc",
        &id,
        None,
        Some(&body.status),
        note.as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "affiliate_id": id,
        "status": body.status,
        "review_note": note,
    }))))
}

/// Earnings statement as CSV (additive report export). Scoped to the
/// caller's own commissions only, like every affiliate read.
async fn export_earnings_csv(State(state): State<AppState>, auth: AuthUser) -> Result<Response> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    lazy_sync(&state.pool, Some(&affiliate_id)).await;
    let rows = sqlx::query(&format!(
        "SELECT c.order_ref, c.product_name, \
                CASE WHEN c.status IN ('pending','approved','paid') \
                     THEN {} ELSE c.amount_taka END AS amount_taka, \
                c.status, c.created_at \
         FROM affiliate_commissions c WHERE c.affiliate_id = ? \
         ORDER BY c.created_at DESC, c.rowid DESC LIMIT 5000",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    // Formula-injection guard: product/order names are seller/buyer
    // controlled; a cell starting with = + - @ (or tab/CR, optionally
    // after spaces) must open as text in a spreadsheet, not execute
    // as a formula. Prefix with a single quote (OWASP CSV guidance).
    let esc = |v: &str| {
        let trimmed = v.trim_start_matches([' ', '\t']);
        let safe = if trimmed.starts_with(['=', '+', '-', '@', '\t', '\r', '\n']) {
            format!("'{v}")
        } else {
            v.to_string()
        };
        format!("\"{}\"", safe.replace('"', "\"\""))
    };
    let mut csv = String::from("order_ref,product_name,amount_taka,status,created_at\n");
    for row in &rows {
        csv.push_str(&format!(
            "{},{},{},{},{}\n",
            esc(&row
                .try_get::<Option<String>, _>("order_ref")?
                .unwrap_or_default()),
            esc(&row
                .try_get::<Option<String>, _>("product_name")?
                .unwrap_or_default()),
            row.try_get::<i64, _>("amount_taka")?,
            esc(&row.try_get::<String, _>("status")?),
            esc(&row
                .try_get::<Option<String>, _>("created_at")?
                .unwrap_or_default()),
        ));
    }
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/csv; charset=utf-8"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=\"nook-affiliate-earnings.csv\"",
            ),
        ],
        csv,
    )
        .into_response())
}

// ---------------------------------------------------------------------------
// Growth options (2026-12-12, additive): creatives, referral,
// campaigns, partner API tokens, commission tiers with DEMO rates,
// help/terms structure. Nothing existing removed. Demo commission
// rates are display-only, labeled demo in every response, and are
// never used by resolve_rate or commission creation. Referral
// commission percent and campaign bonus amounts stay NULL/unset
// until CEO/Mahin decide; no business number is invented here.
// ---------------------------------------------------------------------------

fn demo_rate_for_category(category: &str) -> f64 {
    let c = category.to_ascii_lowercase();
    if c.contains("electron") || c.contains("phone") || c.contains("gadget") {
        3.0
    } else if c.contains("fashion") || c.contains("cloth") || c.contains("shoe") {
        8.0
    } else if c.contains("beauty") || c.contains("skin") || c.contains("cosmetic") {
        10.0
    } else if c.contains("home") || c.contains("kitchen") || c.contains("decor") {
        6.0
    } else if c.contains("grocery") || c.contains("food") {
        2.0
    } else if c.contains("health") || c.contains("wellness") {
        7.0
    } else {
        5.0
    }
}

async fn commission_tiers(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let _ = &auth;
    let demo_rows = sqlx::query(
        "SELECT category_key, rate_percent FROM affiliate_demo_commission_rates ORDER BY category_key",
    )
    .fetch_all(&state.pool)
    .await?;
    let demo_rates: Vec<serde_json::Value> = demo_rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "category_key": r.try_get::<String, _>("category_key").unwrap_or_default(),
                "rate_percent": r.try_get::<f64, _>("rate_percent").unwrap_or(0.0),
                "is_demo": true,
                "label_en": "Demo commission - not decided yet",
                "label_bn": "ডেমো কমিশন - আসল হার এখনো ঠিক হয়নি",
            })
        })
        .collect();
    let settings = load_settings(&state.pool).await;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "decided": false,
        "notice_en": "Per-product commission is not decided yet. Rates below are demo only, not a promise.",
        "notice_bn": "প্রতিটা প্রোডাক্টের কমিশন এখনো ঠিক হয়নি। নিচের হারগুলো শুধু ডেমো, কোনো প্রতিশ্রুতি নয়।",
        "demo_rates": demo_rates,
        "attribution_window_days": settings.attribution_window_days,
        "attribution_model": settings.attribution_model,
        "return_period_days": settings.return_period_days,
        "min_withdrawal_taka": settings.min_withdrawal_taka,
    }))))
}

#[derive(Debug, Deserialize)]
struct CreativesQuery {
    product_id: Option<String>,
}

async fn creatives(
    State(state): State<AppState>,
    Query(query): Query<CreativesQuery>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let link = sqlx::query(
        "SELECT code, product_id FROM affiliate_links \
         WHERE affiliate_id = ? AND status = 'active' \
           AND (? IS NULL OR product_id = ?) ORDER BY created_at DESC, rowid DESC LIMIT 1",
    )
    .bind(&affiliate_id)
    .bind(&query.product_id)
    .bind(&query.product_id)
    .fetch_optional(&state.pool)
    .await?;
    let (code, product_id) = match link {
        Some(r) => (
            r.try_get::<String, _>("code")?,
            r.try_get::<Option<String>, _>("product_id")?,
        ),
        None => (String::new(), query.product_id.clone()),
    };
    let mut name = "Nook product".to_string();
    let mut price: i64 = 0;
    let mut category = "default".to_string();
    if let Some(pid) = &product_id {
        // Same visibility rule as link creation / track: only an
        // active, non-deleted product may be promoted. A draft or
        // deleted product's name/price must not leak into creatives
        // (any affiliate could probe product ids here).
        let r = sqlx::query(
            "SELECT name, price, category FROM products \
             WHERE id = ? AND deleted = 0 AND status = 'active'",
        )
        .bind(pid)
        .fetch_optional(&state.pool)
        .await?;
        let Some(r) = r else {
            return Err(ApiError::NotFound(format!("product {pid} not found")));
        };
        name = r.try_get("name")?;
        price = r.try_get("price")?;
        category = r.try_get("category")?;
    }
    let demo_rate = demo_rate_for_category(&category);
    let share_url = if code.is_empty() {
        String::new()
    } else {
        format!("/api/v1/affiliate/track/{code}")
    };
    let share_text_en = format!(
        "{name} - {price} taka on Nook. Order here: {share_url} (Demo commission {demo_rate}% - not decided yet)"
    );
    let share_text_bn = format!(
        "{name} - Nook-এ {price} টাকা। অর্ডার করুন: {share_url} (ডেমো কমিশন {demo_rate}% - আসল হার এখনো ঠিক হয়নি)"
    );
    let banners: Vec<serde_json::Value> = [(1200, 628), (1080, 1080), (1080, 1920)]
        .iter()
        .map(|(w, h)| {
            serde_json::json!({
                "width": w, "height": h,
                "headline_en": name, "headline_bn": name,
                "sub_en": format!("{price} taka on Nook"),
                "sub_bn": format!("Nook-এ {price} টাকা"),
                "demo_label_en": "Demo commission - not decided yet",
                "demo_label_bn": "ডেমো কমিশন - আসল হার এখনো ঠিক হয়নি",
                "demo_rate_percent": demo_rate, "is_demo": true,
                "share_url": share_url,
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "product_id": product_id, "product_name": name, "price_taka": price,
        "category": category, "share_url": share_url,
        "share_text_en": share_text_en, "share_text_bn": share_text_bn,
        "banners": banners,
        "demo_commission": {"rate_percent": demo_rate, "is_demo": true,
            "label_en": "Demo commission - not decided yet",
            "label_bn": "ডেমো কমিশন - আসল হার এখনো ঠিক হয়নি"},
    }))))
}

async fn referral_info(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let existing: Option<Option<String>> =
        sqlx::query_scalar("SELECT referral_code FROM affiliates WHERE id = ?")
            .bind(&affiliate_id)
            .fetch_optional(&state.pool)
            .await?;
    let code = match existing.flatten() {
        Some(c) if !c.is_empty() => c,
        _ => {
            let suffix = Uuid::new_v4().simple().to_string()[..8].to_ascii_uppercase();
            let c = format!("NK-REF-{suffix}");
            // Only hand out a code that was actually stored; an
            // unstored code can never resolve at claim time.
            sqlx::query("UPDATE affiliates SET referral_code = ? WHERE id = ?")
                .bind(&c)
                .bind(&affiliate_id)
                .execute(&state.pool)
                .await?;
            c
        }
    };
    let referred: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_referrals WHERE referrer_affiliate_id = ?",
    )
    .bind(&affiliate_id)
    .fetch_one(&state.pool)
    .await?;
    let referral_percent: Option<f64> = sqlx::query_scalar(
        "SELECT referral_commission_percent FROM affiliate_settings WHERE id = 1",
    )
    .fetch_optional(&state.pool)
    .await?
    .flatten();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "referral_code": code,
        "invite_path": format!("/affiliate.html?ref={code}"),
        "referred_count": referred,
        "referral_commission_percent": referral_percent,
        "referral_commission_decided": referral_percent.is_some(),
        "notice_en": "Referral commission percent is not decided yet.",
        "notice_bn": "রেফারেল কমিশনের হার এখনো ঠিক হয়নি।",
    }))))
}

#[derive(Debug, Deserialize)]
struct ClaimReferralBody {
    code: String,
}

async fn claim_referral(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<ClaimReferralBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    check_rate("affiliate-referral-claim", &auth.user_id, AFFILIATE_PER_MIN)?;
    let affiliate_id =
        require_affiliate_write(&state.pool, &auth.user_id, false, "claiming a referral").await?;
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    let referrer: Option<String> =
        sqlx::query_scalar("SELECT id FROM affiliates WHERE UPPER(referral_code) = UPPER(?)")
            .bind(body.code.trim())
            .fetch_optional(&state.pool)
            .await?;
    let referrer = referrer.ok_or_else(|| ApiError::NotFound("referral code not found".into()))?;
    if referrer == affiliate_id {
        return Err(ApiError::BadRequest("you cannot refer yourself".into()));
    }
    // One referrer per affiliate, first claim wins. A second claim
    // naming someone else is a conflict, not a false claimed:true
    // (INSERT OR IGNORE used to swallow it and still report success).
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing: Option<Option<String>> =
        sqlx::query_scalar("SELECT referred_by_affiliate_id FROM affiliates WHERE id = ?")
            .bind(&affiliate_id)
            .fetch_optional(&mut *tx)
            .await?;
    if let Some(Some(owner)) = &existing {
        if *owner != referrer {
            return Err(ApiError::Conflict(
                "a referral code was already claimed for this account".into(),
            ));
        }
        // Idempotent re-claim of the same code.
        return Ok(Json(ApiResponse::new(serde_json::json!({
            "claimed": true, "referrer_affiliate_id": referrer,
        }))));
    }
    sqlx::query(
        "INSERT OR IGNORE INTO affiliate_referrals \
         (id, referrer_affiliate_id, referred_affiliate_id) VALUES (?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&referrer)
    .bind(&affiliate_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE affiliates SET referred_by_affiliate_id = ? WHERE id = ? \
         AND referred_by_affiliate_id IS NULL",
    )
    .bind(&referrer)
    .bind(&affiliate_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    audit_best_effort(
        &state.pool,
        Some(&auth.user_id),
        Some(&affiliate_id),
        "referral_claimed",
        Some("affiliate_referral"),
        Some(&referrer),
    )
    .await;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "claimed": true, "referrer_affiliate_id": referrer,
    }))))
}

async fn list_campaigns(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let me = optional_affiliate(&state.pool, &auth.user_id).await?;
    let my_id = me.map(|(id, _)| id).unwrap_or_default();
    let rows = sqlx::query(
        "SELECT c.id, c.name, c.description, c.bonus_percent, c.starts_at, c.ends_at, c.status, \
           EXISTS(SELECT 1 FROM affiliate_campaign_participants p \
             WHERE p.campaign_id = c.id AND p.affiliate_id = ? AND p.status='joined') AS joined, \
           (SELECT COUNT(*) FROM affiliate_campaign_participants p \
             WHERE p.campaign_id = c.id AND p.status='joined') AS participants, \
           (SELECT COALESCE(SUM(bonus_amount_taka),0) FROM affiliate_commissions cm \
             WHERE cm.campaign_id = c.id AND cm.affiliate_id = ? \
               AND cm.status IN ('pending','approved','paid')) AS my_bonus_taka \
         FROM affiliate_campaigns c WHERE c.status = 'active' ORDER BY c.created_at DESC",
    )
    .bind(&my_id)
    .bind(&my_id)
    .fetch_all(&state.pool)
    .await?;
    let campaigns: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "description": r.try_get::<String, _>("description").unwrap_or_default(),
                "bonus_percent": r.try_get::<Option<f64>, _>("bonus_percent").unwrap_or(None),
                "bonus_decided": r.try_get::<Option<f64>, _>("bonus_percent").unwrap_or(None).is_some(),
                "starts_at": r.try_get::<Option<String>, _>("starts_at").unwrap_or(None),
                "ends_at": r.try_get::<Option<String>, _>("ends_at").unwrap_or(None),
                "status": r.try_get::<String, _>("status").unwrap_or_default(),
                "joined": r.try_get::<i64, _>("joined").unwrap_or(0) != 0,
                "participants": r.try_get::<i64, _>("participants").unwrap_or(0),
                "my_bonus_taka": r.try_get::<i64, _>("my_bonus_taka").unwrap_or(0),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "campaigns": campaigns }),
    )))
}

/// POST {ids:[...]} — approve many pending affiliates at once
/// (launch-time queue). Only pending -> approved moves; others are
/// reported as skipped, never silently changed. Each approval is
/// audit-logged like a single approval.
async fn admin_bulk_approve_affiliates(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let ids: Vec<String> = body
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim))
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        return Err(ApiError::BadRequest("ids must be a non-empty array".into()));
    }
    if ids.len() > 200 {
        return Err(ApiError::BadRequest("at most 200 ids per request".into()));
    }
    let mut approved = Vec::new();
    let mut skipped = Vec::new();
    // Activation requires a proven inbox (grandfathered pass).
    // Resolved before the tx opens; unverified ids are skipped
    // with an explicit reason, never silently approved.
    let mut unverified: std::collections::HashSet<String> = Default::default();
    for id in &ids {
        let owner: Option<String> =
            sqlx::query_scalar("SELECT user_id FROM affiliates WHERE id = ?")
                .bind(id)
                .fetch_optional(&state.pool)
                .await?;
        if let Some(owner) = owner {
            if crate::auth::require_email_verified(&state.pool, &owner)
                .await
                .is_err()
            {
                unverified.insert(id.clone());
            }
        }
    }
    let mut tx = state.pool.begin().await?;
    for id in &ids {
        let status: Option<String> =
            sqlx::query_scalar("SELECT status FROM affiliates WHERE id = ?")
                .bind(id)
                .fetch_optional(&mut *tx)
                .await?;
        match status.as_deref() {
            Some("pending") if unverified.contains(id) => {
                skipped.push(serde_json::json!({
                    "id": id,
                    "status": "pending",
                    "reason": "email_unverified",
                }));
            }
            Some("pending") => {
                sqlx::query(
                    "UPDATE affiliates SET status = 'approved' \
                     WHERE id = ? AND status = 'pending'",
                )
                .bind(id)
                .execute(&mut *tx)
                .await?;
                audit_tx(
                    &mut tx,
                    Some(&auth.user_id),
                    Some(id),
                    "affiliate_bulk_approved",
                    Some("affiliate"),
                    Some(id),
                    None,
                )
                .await?;
                approved.push(id.clone());
            }
            other => skipped.push(serde_json::json!({
                "id": id,
                "status": other,
            })),
        }
    }
    tx.commit().await?;
    // Coupon sync (P1 #9): newly approved affiliates' shown codes
    // must work at checkout immediately.
    for id in &approved {
        if let Err(e) = super::affiliate_plus::sync_affiliate_coupons(&state.pool, id).await {
            tracing::error!(error = %e, "affiliate coupon sync failed");
        }
    }
    Ok(Json(ApiResponse::new(serde_json::json!({
        "approved": approved,
        "approved_count": approved.len(),
        "skipped": skipped,
    }))))
}

fn campaign_json(r: &sqlx::sqlite::SqliteRow) -> serde_json::Value {
    let bonus = r.try_get::<Option<f64>, _>("bonus_percent").unwrap_or(None);
    serde_json::json!({
        "id": r.try_get::<String, _>("id").unwrap_or_default(),
        "name": r.try_get::<String, _>("name").unwrap_or_default(),
        "description": r.try_get::<String, _>("description").unwrap_or_default(),
        "bonus_percent": bonus,
        "bonus_decided": bonus.is_some(),
        "starts_at": r.try_get::<Option<String>, _>("starts_at").unwrap_or(None),
        "ends_at": r.try_get::<Option<String>, _>("ends_at").unwrap_or(None),
        "status": r.try_get::<String, _>("status").unwrap_or_default(),
        "created_at": r.try_get::<String, _>("created_at").unwrap_or_default(),
    })
}

/// Admin campaign list: every status (draft/active/ended), unlike
/// the affiliate-facing list which shows active only.
async fn admin_list_campaigns(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let rows = sqlx::query(
        "SELECT id, name, description, bonus_percent, starts_at, ends_at, \
                status, created_at \
         FROM affiliate_campaigns ORDER BY created_at DESC, rowid DESC",
    )
    .fetch_all(&state.pool)
    .await
    .unwrap_or_default();
    let campaigns: Vec<serde_json::Value> = rows.iter().map(campaign_json).collect();
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "campaigns": campaigns }),
    )))
}

/// PATCH {status?, bonus_percent?} — bonus stays null (undecided,
/// Demo) until the CEO/Mahin decide a real value.
async fn admin_patch_campaign(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let obj = body
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("body must be an object".into()))?;
    let exists: Option<String> =
        sqlx::query_scalar("SELECT id FROM affiliate_campaigns WHERE id = ?")
            .bind(&id)
            .fetch_optional(&state.pool)
            .await
            .unwrap_or(None);
    if exists.is_none() {
        return Err(ApiError::NotFound(format!("campaign {id} not found")));
    }
    if let Some(status) = obj.get("status") {
        let status = status.as_str().unwrap_or("");
        if !matches!(status, "draft" | "active" | "ended") {
            return Err(ApiError::BadRequest(
                "status must be draft, active or ended".into(),
            ));
        }
        sqlx::query("UPDATE affiliate_campaigns SET status = ? WHERE id = ?")
            .bind(status)
            .bind(&id)
            .execute(&state.pool)
            .await?;
    }
    if let Some(bonus) = obj.get("bonus_percent") {
        let bonus: Option<f64> = if bonus.is_null() {
            None
        } else {
            let n = bonus.as_f64().ok_or_else(|| {
                ApiError::BadRequest("bonus_percent must be a number or null".into())
            })?;
            if !(0.0..=100.0).contains(&n) {
                return Err(ApiError::BadRequest(
                    "bonus_percent must be between 0 and 100".into(),
                ));
            }
            Some(n)
        };
        sqlx::query("UPDATE affiliate_campaigns SET bonus_percent = ? WHERE id = ?")
            .bind(bonus)
            .bind(&id)
            .execute(&state.pool)
            .await?;
    }
    audit_best_effort(
        &state.pool,
        Some(&auth.user_id),
        None,
        "campaign_updated",
        Some("affiliate_campaign"),
        Some(&id),
    )
    .await;
    let row = sqlx::query(
        "SELECT id, name, description, bonus_percent, starts_at, ends_at, \
                status, created_at \
         FROM affiliate_campaigns WHERE id = ?",
    )
    .bind(&id)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(campaign_json(&row))))
}

async fn admin_create_campaign(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>)> {
    require_role(&auth, &["admin"])?;
    let obj = body
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("body must be an object".into()))?;
    let name = obj
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("name is required".into()));
    }
    let bonus = match obj.get("bonus_percent") {
        None | Some(serde_json::Value::Null) => None,
        Some(v) => {
            let n = v.as_f64().ok_or_else(|| {
                ApiError::BadRequest("bonus_percent must be a number or null".into())
            })?;
            if !(0.0..=100.0).contains(&n) {
                return Err(ApiError::BadRequest(
                    "bonus_percent must be between 0 and 100".into(),
                ));
            }
            Some(n)
        }
    };
    let status = obj
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("draft");
    if !matches!(status, "draft" | "active" | "ended") {
        return Err(ApiError::BadRequest(
            "status must be draft, active or ended".into(),
        ));
    }
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO affiliate_campaigns \
         (id, name, description, bonus_percent, starts_at, ends_at, status, created_by) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(name)
    .bind(
        obj.get("description")
            .and_then(|v| v.as_str())
            .unwrap_or(""),
    )
    .bind(bonus)
    .bind(obj.get("starts_at").and_then(|v| v.as_str()))
    .bind(obj.get("ends_at").and_then(|v| v.as_str()))
    .bind(status)
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        None,
        "affiliate_campaign_created",
        Some("affiliate_campaign"),
        Some(&id),
        Some(&body.to_string()),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_campaign.created",
        "affiliate_campaign",
        &id,
        None,
        Some(status),
        Some(&body.to_string()),
    )
    .await?;
    tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(serde_json::json!({
            "id": id, "name": name, "bonus_percent": bonus, "status": status,
        }))),
    ))
}

/// Partner-token lifetime. Migration 050 adds
/// `affiliate_api_tokens.expires_at`: minting stamps it
/// (now + TTL) when the column exists, and the resolver prefers
/// it when set, falling back to `created_at` age for pre-050 /
/// unstamped tokens — the gate holds either way.
pub(crate) const PARTNER_TOKEN_TTL_DAYS: i64 = 90;
const PARTNER_TOKEN_MAX_ACTIVE: i64 = 10;

/// SHA-256 of a partner token, prefixed so the storage format is
/// self-describing. P1 F-01 (2026-12-16): this replaces the old
/// unsalted FNV `visitor_hash`. Old-format hashes simply never
/// match a lookup again, so every pre-fix token stops working and
/// must be re-minted by an approved affiliate — deliberate.
pub(crate) fn partner_token_hash(token: &str) -> String {
    use sha2::{Digest, Sha256};
    let digest = Sha256::digest(token.trim().as_bytes());
    format!(
        "sha256:{}",
        digest
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

/// The one partner-token resolver (stats + studio partner routes).
/// A token is valid only while ALL hold: hash matches (SHA-256
/// format), not revoked, younger than the TTL, affiliate status is
/// `approved`, and the owning user is not suspended. Suspension
/// therefore kills partner access immediately even before the
/// revoke-on-suspend cascade runs.
/// Returns (token_id, affiliate_id, scope). Scope is
/// 'read_only' or 'read_write' (migration 053; pre-053 tokens
/// and any unknown value resolve as read_only — the safe side).
pub(crate) async fn resolve_partner_token(
    pool: &SqlitePool,
    token: &str,
) -> Result<(String, String, String)> {
    // Prefer the stamped expires_at (migration 050) when set;
    // unstamped/pre-050 tokens keep the created_at-age rule.
    let expiry_clause = if pool_has_column(pool, "affiliate_api_tokens", "expires_at").await {
        "AND (CASE WHEN t.expires_at IS NOT NULL \
                        THEN t.expires_at > datetime('now') \
                        ELSE t.created_at >= datetime('now', ?) END) "
    } else {
        "AND t.created_at >= datetime('now', ?) "
    };
    let scope_expr = if pool_has_column(pool, "affiliate_api_tokens", "scope").await {
        "t.scope"
    } else {
        "'read_only'"
    };
    let row = sqlx::query(&format!(
        "SELECT t.id, t.affiliate_id, {scope_expr} AS scope FROM affiliate_api_tokens t \
         JOIN affiliates a ON a.id = t.affiliate_id \
         JOIN users u ON u.id = a.user_id \
         WHERE t.token_hash = ? AND t.revoked_at IS NULL \
           {expiry_clause}\
           AND a.status = 'approved' AND u.suspended_at IS NULL"
    ))
    .bind(partner_token_hash(token))
    .bind(format!("-{PARTNER_TOKEN_TTL_DAYS} days"))
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::Forbidden("invalid partner token".into()))?;
    let token_id: String = row.try_get("id")?;
    let affiliate_id: String = row.try_get("affiliate_id")?;
    let scope: String = row.try_get("scope").unwrap_or_else(|_| "read_only".into());
    let scope = if scope == "read_write" {
        "read_write".to_string()
    } else {
        "read_only".to_string()
    };
    let _ =
        sqlx::query("UPDATE affiliate_api_tokens SET last_used_at = datetime('now') WHERE id = ?")
            .bind(&token_id)
            .execute(pool)
            .await;
    Ok((token_id, affiliate_id, scope))
}

async fn create_api_token(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<(StatusCode, Json<ApiResponse<serde_json::Value>>)> {
    check_rate("affiliate-api-token", &auth.user_id, AFFILIATE_PER_MIN)?;
    // Minting is approved-only (pending/rejected/suspended get no
    // partner credential to sit on until approval) and needs a
    // proven inbox.
    let affiliate_id =
        require_affiliate_write(&state.pool, &auth.user_id, false, "creating an API token").await?;
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    // Migration 050: stamp expires_at at mint when the column
    // exists; active-count prefers it when set, else age.
    let has_expires_at = pool_has_column(&state.pool, "affiliate_api_tokens", "expires_at").await;
    let active_clause = if has_expires_at {
        "AND (CASE WHEN expires_at IS NOT NULL \
                    THEN expires_at > datetime('now') \
                    ELSE created_at >= datetime('now', ?) END)"
    } else {
        "AND created_at >= datetime('now', ?)"
    };
    let active: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM affiliate_api_tokens \
         WHERE affiliate_id = ? AND revoked_at IS NULL \
           {active_clause}"
    ))
    .bind(&affiliate_id)
    .bind(format!("-{PARTNER_TOKEN_TTL_DAYS} days"))
    .fetch_one(&state.pool)
    .await?;
    if active >= PARTNER_TOKEN_MAX_ACTIVE {
        return Err(ApiError::Conflict(format!(
            "at most {PARTNER_TOKEN_MAX_ACTIVE} active API tokens; revoke one first"
        )));
    }
    let name: String = body
        .get("name")
        .and_then(|v| v.as_str())
        .unwrap_or("partner-api")
        .trim()
        .chars()
        .take(80)
        .collect();
    // Scope (P1 #10): default read_only; write access must be
    // asked for explicitly at mint time. A read_only token can
    // never create links, whatever it is named.
    let scope = match body.get("scope").and_then(|v| v.as_str()) {
        None | Some("read_only") | Some("read") => "read_only",
        Some("read_write") | Some("write") => "read_write",
        Some(_) => {
            return Err(ApiError::BadRequest(
                "scope must be read_only or read_write".into(),
            ))
        }
    };
    let has_scope = pool_has_column(&state.pool, "affiliate_api_tokens", "scope").await;
    if scope == "read_write" && !has_scope {
        return Err(ApiError::Conflict(
            "read_write tokens need migration 053; mint a read_only token for now".into(),
        ));
    }
    let token = format!("nk_aff_{}", Uuid::new_v4().simple());
    let id = Uuid::new_v4().to_string();
    let expires_at: Option<String> = if has_expires_at && has_scope {
        sqlx::query(
            "INSERT INTO affiliate_api_tokens \
                (id, affiliate_id, name, token_hash, expires_at, scope) \
             VALUES (?, ?, ?, ?, datetime('now', ?), ?)",
        )
        .bind(&id)
        .bind(&affiliate_id)
        .bind(&name)
        .bind(partner_token_hash(&token))
        .bind(format!("+{PARTNER_TOKEN_TTL_DAYS} days"))
        .bind(scope)
        .execute(&state.pool)
        .await?;
        sqlx::query_scalar("SELECT expires_at FROM affiliate_api_tokens WHERE id = ?")
            .bind(&id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten()
            .flatten()
    } else if has_expires_at {
        sqlx::query(
            "INSERT INTO affiliate_api_tokens \
                (id, affiliate_id, name, token_hash, expires_at) \
             VALUES (?, ?, ?, ?, datetime('now', ?))",
        )
        .bind(&id)
        .bind(&affiliate_id)
        .bind(&name)
        .bind(partner_token_hash(&token))
        .bind(format!("+{PARTNER_TOKEN_TTL_DAYS} days"))
        .execute(&state.pool)
        .await?;
        sqlx::query_scalar("SELECT expires_at FROM affiliate_api_tokens WHERE id = ?")
            .bind(&id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten()
            .flatten()
    } else {
        sqlx::query(
            "INSERT INTO affiliate_api_tokens (id, affiliate_id, name, token_hash) VALUES (?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&affiliate_id)
        .bind(&name)
        .bind(partner_token_hash(&token))
        .execute(&state.pool)
        .await?;
        None
    };
    audit_best_effort(
        &state.pool,
        Some(&auth.user_id),
        Some(&affiliate_id),
        "api_token_created",
        Some("affiliate_api_token"),
        Some(&id),
    )
    .await;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(serde_json::json!({
            "id": id, "name": name, "token": token, "scope": scope,
            "expires_in_days": PARTNER_TOKEN_TTL_DAYS,
            "expires_at": expires_at,
            "notice_en": "Save this token now. It will not be shown again.",
            "notice_bn": "টোকেনটা এখনই সেভ করুন। আবার দেখানো হবে না।",
        }))),
    ))
}

async fn list_api_tokens(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    // Prefer the stamped expires_at (migration 050) when set;
    // unstamped tokens show the created_at + TTL computation.
    let (expires_expr, expired_expr) =
        if pool_has_column(&state.pool, "affiliate_api_tokens", "expires_at").await {
            (
                "COALESCE(expires_at, datetime(created_at, ?))",
                "(revoked_at IS NULL AND (CASE WHEN expires_at IS NOT NULL \
                    THEN expires_at <= datetime('now') \
                    ELSE created_at < datetime('now', ?) END))",
            )
        } else {
            (
                "datetime(created_at, ?)",
                "(revoked_at IS NULL AND created_at < datetime('now', ?))",
            )
        };
    let scope_expr = if pool_has_column(&state.pool, "affiliate_api_tokens", "scope").await {
        "scope"
    } else {
        "'read_only'"
    };
    let rows = sqlx::query(&format!(
        "SELECT id, name, last_used_at, revoked_at, created_at, \
                {scope_expr} AS scope, \
                {expires_expr} AS expires_at, \
                {expired_expr} AS expired \
         FROM affiliate_api_tokens \
         WHERE affiliate_id = ? ORDER BY created_at DESC"
    ))
    .bind(format!("+{PARTNER_TOKEN_TTL_DAYS} days"))
    .bind(format!("-{PARTNER_TOKEN_TTL_DAYS} days"))
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    let tokens: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "last_used_at": r.try_get::<Option<String>, _>("last_used_at").unwrap_or(None),
                "revoked_at": r.try_get::<Option<String>, _>("revoked_at").unwrap_or(None),
                "created_at": r.try_get::<String, _>("created_at").unwrap_or_default(),
                "expires_at": r.try_get::<Option<String>, _>("expires_at").unwrap_or(None),
                "expired": r.try_get::<i64, _>("expired").unwrap_or(0) != 0,
                "scope": r.try_get::<String, _>("scope").unwrap_or_else(|_| "read_only".into()),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "tokens": tokens }),
    )))
}

async fn revoke_api_token(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let done = sqlx::query(
        "UPDATE affiliate_api_tokens SET revoked_at = datetime('now') \
         WHERE id = ? AND affiliate_id = ? AND revoked_at IS NULL",
    )
    .bind(&id)
    .bind(&affiliate_id)
    .execute(&state.pool)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("token {id} not found")));
    }
    audit_best_effort(
        &state.pool,
        Some(&auth.user_id),
        Some(&affiliate_id),
        "api_token_revoked",
        Some("affiliate_api_token"),
        Some(&id),
    )
    .await;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "revoked": true }),
    )))
}

async fn partner_stats(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let bearer = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .ok_or_else(|| ApiError::Forbidden("partner token required".into()))?;
    // Per-token cap plus a global cap so token guessing is bounded
    // even when every guess is a different token.
    check_rate(
        "affiliate-partner-stats",
        &partner_token_hash(bearer.trim()),
        60,
    )?;
    check_rate("affiliate-partner-stats-global", "all", 600)?;
    let (_token_id, affiliate_id, scope) =
        resolve_partner_token(&state.pool, bearer.trim()).await?;
    let clicks: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_clicks WHERE affiliate_id = ? AND is_valid = 1",
    )
    .bind(&affiliate_id)
    .fetch_one(&state.pool)
    .await?;
    let links: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_links WHERE affiliate_id = ? AND status = 'active'",
    )
    .bind(&affiliate_id)
    .fetch_one(&state.pool)
    .await?;
    let earnings: i64 = sqlx::query_scalar(&format!(
        "SELECT COALESCE(SUM({}), 0) FROM affiliate_commissions c \
         WHERE c.affiliate_id = ? AND c.status IN ('pending','approved','paid')",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .fetch_one(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "affiliate_id": affiliate_id, "active_links": links,
        "valid_clicks": clicks, "earnings_taka": earnings,
        "scope": scope,
        "read_only": scope == "read_only",
    }))))
}

async fn affiliate_help(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let _ = &auth;
    let settings = load_settings(&state.pool).await;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "sections": [
            {"key": "how_it_works",
             "title_en": "How affiliate earning works",
             "title_bn": "অ্যাফিলিয়েট আয় যেভাবে কাজ করে",
             "body_en": "Share your product link. When a buyer orders through it and the order is delivered, commission is recorded after the return period.",
             "body_bn": "আপনার প্রোডাক্ট লিংক শেয়ার করুন। ক্রেতা অর্ডার করে ডেলিভারি পেলে, রিটার্ন সময় পার হলে কমিশন যোগ হয়।"},
            {"key": "demo_commission",
             "title_en": "Demo commission",
             "title_bn": "ডেমো কমিশন",
             "body_en": "Per-product commission is not decided yet. Any rate marked Demo is an example only, not a promise.",
             "body_bn": "প্রতিটা প্রোডাক্টের কমিশন এখনো ঠিক হয়নি। ডেমো লেখা হার শুধু উদাহরণ, কোনো প্রতিশ্রুতি নয়।"},
            {"key": "attribution",
             "title_en": "Attribution window",
             "title_bn": "অ্যাট্রিবিউশন সময়",
             "body_en": format!("Orders are attributed for {} days, model: {}.", settings.attribution_window_days, settings.attribution_model),
             "body_bn": format!("{} দিনের মধ্যে অর্ডার আপনার লিংকের হিসাবে ধরা হয়, মডেল: {}।", settings.attribution_window_days, settings.attribution_model)},
            {"key": "payout",
             "title_en": "Payout",
             "title_bn": "পেআউট",
             "body_en": "Withdrawal is a request. Payout method and schedule will be announced after decision.",
             "body_bn": "উত্তোলন একটি অনুরোধ। পেআউটের মাধ্যম ও সময় সিদ্ধান্তের পর জানানো হবে।"},
        ],
        "terms_decided": false,
        "notice_en": "Final affiliate terms will be published after CEO/Mahin decisions.",
        "notice_bn": "চূড়ান্ত অ্যাফিলিয়েট শর্ত সিদ্ধান্তের পর প্রকাশ করা হবে।",
    }))))
}

/// Admin affiliate ranking + report (CEO 2026-12-13): every
/// affiliate ranked by sales amount, with clicks, orders,
/// earnings and conversion. Display only; champion bonus payout
/// is a later decision, nothing is paid from this endpoint.
async fn admin_affiliate_ranking(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    lazy_sync(&state.pool, None).await;
    let rows = sqlx::query(&format!(
        "SELECT a.id, a.name, a.email, a.code, a.status, \
            (SELECT COUNT(*) FROM affiliate_clicks c \
              WHERE c.affiliate_id = a.id AND c.is_valid = 1) AS clicks, \
            (SELECT COUNT(*) FROM affiliate_conversions cv \
              WHERE cv.affiliate_id = a.id AND cv.status != 'reversed') AS orders, \
            (SELECT COALESCE(SUM(cv.order_total_taka), 0) \
               FROM affiliate_conversions cv \
              WHERE cv.affiliate_id = a.id AND cv.status != 'reversed') AS sales_taka, \
            (SELECT COALESCE(SUM({}), 0) \
               FROM affiliate_commissions cm \
              WHERE cm.affiliate_id = a.id \
                AND cm.status IN ('pending','approved','paid')) AS earnings_taka \
         FROM affiliates a \
         ORDER BY sales_taka DESC, orders DESC, clicks DESC, a.created_at ASC, a.rowid ASC",
        commission_effective_expr("cm")
    ))
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    let (mut tc, mut to, mut ts, mut te) = (0i64, 0i64, 0i64, 0i64);
    for (i, row) in rows.iter().enumerate() {
        let clicks: i64 = row.try_get("clicks")?;
        let orders: i64 = row.try_get("orders")?;
        let sales: i64 = row.try_get("sales_taka")?;
        let earnings: i64 = row.try_get("earnings_taka")?;
        tc += clicks;
        to += orders;
        ts += sales;
        te += earnings;
        items.push(serde_json::json!({
            "rank": i + 1,
            "id": row.try_get::<String, _>("id")?,
            "name": row.try_get::<String, _>("name")?,
            "email": row.try_get::<String, _>("email")?,
            "code": row.try_get::<String, _>("code")?,
            "status": row.try_get::<String, _>("status")?,
            "clicks": clicks,
            "orders": orders,
            "sales_taka": sales,
            "earnings_taka": earnings,
            "conversion_percent": if clicks > 0 {
                (orders as f64 * 10000.0 / clicks as f64).round() / 100.0
            } else { 0.0 },
        }));
    }
    Ok(Json(ApiResponse::new(serde_json::json!({
        "items": items,
        "totals": {
            "affiliates": items.len(),
            "clicks": tc, "orders": to,
            "sales_taka": ts, "earnings_taka": te,
        },
        "ranked_by": "sales_taka",
        "champion_bonus_decided": false,
        "notice_en": "Ranking is display only. Champion bonus is not decided yet and nothing is paid from this screen.",
        "notice_bn": "র‍্যাংক শুধু দেখানোর জন্য। চ্যাম্পিয়ন বোনাস এখনো ঠিক হয়নি, এই স্ক্রিন থেকে কোনো টাকা দেওয়া হয় না।",
    }))))
}

/// Demo external-company connections (CEO 2026-12-13): option
/// records only. Status is always not_connected_demo; saving
/// non-secret config never connects anything and never reports
/// fake success. Real keys are added later via secure process.
async fn admin_demo_connections(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let rows = sqlx::query(
        "SELECT provider_key, display_name_en, display_name_bn, status, \
                merchant_id, sender_id, note, updated_at \
         FROM affiliate_demo_connections ORDER BY provider_key",
    )
    .fetch_all(&state.pool)
    .await?;
    let items: Vec<serde_json::Value> = rows
        .iter()
        .map(|row| {
            serde_json::json!({
                "provider_key": row.try_get::<String, _>("provider_key").unwrap_or_default(),
                "display_name_en": row.try_get::<String, _>("display_name_en").unwrap_or_default(),
                "display_name_bn": row.try_get::<String, _>("display_name_bn").unwrap_or_default(),
                "status": row.try_get::<String, _>("status").unwrap_or_default(),
                "is_demo": true,
                "connected": false,
                "merchant_id": row.try_get::<Option<String>, _>("merchant_id").unwrap_or(None),
                "sender_id": row.try_get::<Option<String>, _>("sender_id").unwrap_or(None),
                "note": row.try_get::<Option<String>, _>("note").unwrap_or(None),
                "updated_at": row.try_get::<String, _>("updated_at").unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "items": items,
        "is_demo": true,
        "notice_en": "Demo options only. Nothing is connected. Add real company keys later to go live.",
        "notice_bn": "শুধু ডেমো অপশন। কিছুই সংযুক্ত নয়। পরে আসল কোম্পানির key যোগ করলে চালু হবে।",
    }))))
}

async fn admin_put_demo_connection(
    State(state): State<AppState>,
    Path(provider): Path<String>,
    auth: AuthUser,
    Json(body): Json<serde_json::Value>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    if !matches!(
        provider.as_str(),
        "payout_gateway" | "bkash" | "nagad" | "bank" | "sms"
    ) {
        return Err(ApiError::NotFound(format!(
            "demo connection {provider} not found"
        )));
    }
    let obj = body
        .as_object()
        .ok_or_else(|| ApiError::BadRequest("body must be an object".into()))?;
    // Secrets are never accepted or stored here. Reject key-like
    // fields so nobody pastes a real API key into a demo record.
    for key in obj.keys() {
        let k = key.to_lowercase();
        if k.contains("key")
            || k.contains("secret")
            || k.contains("password")
            || k.contains("token")
        {
            return Err(ApiError::BadRequest(
                "do not store secret keys here; real keys are added later through a secure process"
                    .into(),
            ));
        }
    }
    let text = |key: &str| -> Result<Option<String>> {
        match obj.get(key) {
            None => Ok(None),
            Some(v) if v.is_null() => Ok(Some(String::new())),
            Some(v) => v
                .as_str()
                .map(|s| Some(s.trim().chars().take(200).collect()))
                .ok_or_else(|| ApiError::BadRequest(format!("{key} must be text"))),
        }
    };
    let mut tx = state.pool.begin().await?;
    for (key, column) in [
        ("merchant_id", "merchant_id"),
        ("sender_id", "sender_id"),
        ("note", "note"),
    ] {
        if let Some(value) = text(key)? {
            let value = if value.is_empty() { None } else { Some(value) };
            sqlx::query(&format!(
                "UPDATE affiliate_demo_connections SET {column} = ?, \
                 updated_at = datetime('now') WHERE provider_key = ?"
            ))
            .bind(&value)
            .bind(&provider)
            .execute(&mut *tx)
            .await?;
        }
    }
    audit_tx(
        &mut tx,
        Some(&auth.user_id),
        None,
        "affiliate_demo_connection_updated",
        Some("affiliate_demo_connections"),
        Some(&provider),
        Some(&body.to_string()),
    )
    .await?;
    admin_audit(
        &mut tx,
        &auth.user_id,
        "affiliate_demo_connection.updated",
        "affiliate_demo_connections",
        &provider,
        None,
        Some("not_connected_demo"),
        Some(&body.to_string()),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "provider_key": provider,
        "status": "not_connected_demo",
        "is_demo": true,
        "connected": false,
        "notice_en": "Demo config saved. Nothing is connected yet.",
        "notice_bn": "ডেমো তথ্য সংরক্ষিত। এখনো কিছুই সংযুক্ত নয়।",
    }))))
}

// ---------------------------------------------------------------------------
// 2026-12-14 additions: admin overview / wallets / fraud signals,
// affiliate orders / analytics / leaderboard / campaign join.
// Additive only. Self-purchase stays allowed (flag = report only).
// Campaign bonus undecided (NULL) = Demo, adds no money.
// ---------------------------------------------------------------------------

async fn active_joined_campaign(
    pool: &SqlitePool,
    affiliate_id: &str,
) -> Result<Option<(String, f64)>> {
    let row = sqlx::query(
        "SELECT c.id, c.bonus_percent FROM affiliate_campaigns c \
         JOIN affiliate_campaign_participants p ON p.campaign_id = c.id \
         WHERE p.affiliate_id = ? AND p.status = 'joined' \
           AND c.status = 'active' AND c.bonus_percent IS NOT NULL AND COALESCE(c.paused,0) = 0 \
           AND (c.budget_taka IS NULL OR (SELECT COALESCE(SUM(bonus_amount_taka),0) FROM affiliate_commissions WHERE campaign_id = c.id AND status IN ('pending','approved','paid')) < c.budget_taka) \
           AND (c.starts_at IS NULL OR c.starts_at <= datetime('now')) \
           AND (c.ends_at IS NULL OR c.ends_at >= datetime('now')) \
         ORDER BY c.bonus_percent DESC LIMIT 1",
    )
    .bind(affiliate_id)
    .fetch_optional(pool)
    .await
    .unwrap_or(None);
    Ok(row.and_then(|r| {
        let id: String = r.try_get("id").ok()?;
        let bonus: f64 = r.try_get("bonus_percent").ok()?;
        Some((id, bonus))
    }))
}

async fn scalar_i64(pool: &SqlitePool, sql: &str) -> i64 {
    sqlx::query_scalar::<_, i64>(sql)
        .fetch_one(pool)
        .await
        .unwrap_or(0)
}

async fn admin_affiliate_overview(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    lazy_sync(&state.pool, None).await;
    let pool = &state.pool;
    let status_rows = sqlx::query("SELECT status, COUNT(*) AS n FROM affiliates GROUP BY status")
        .fetch_all(pool)
        .await?;
    let mut by_status = serde_json::Map::new();
    for r in &status_rows {
        by_status.insert(
            r.try_get::<String, _>("status")?,
            serde_json::json!(r.try_get::<i64, _>("n")?),
        );
    }
    let recent = sqlx::query(
        "SELECT id, name, email, code, status, created_at FROM affiliates \
         ORDER BY created_at DESC, rowid DESC LIMIT 10",
    )
    .fetch_all(pool)
    .await?;
    let recent_registrations: Vec<serde_json::Value> = recent
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "email": r.try_get::<String, _>("email").unwrap_or_default(),
                "code": r.try_get::<String, _>("code").unwrap_or_default(),
                "status": r.try_get::<String, _>("status").unwrap_or_default(),
                "created_at": r.try_get::<String, _>("created_at").unwrap_or_default(),
            })
        })
        .collect();
    let clicks = scalar_i64(
        pool,
        "SELECT COUNT(*) FROM affiliate_clicks WHERE is_valid = 1",
    )
    .await;
    let conversions = scalar_i64(pool, "SELECT COUNT(*) FROM affiliate_conversions").await;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "total_affiliates": scalar_i64(pool, "SELECT COUNT(*) FROM affiliates").await,
        "by_status": by_status,
        "kyc_pending": scalar_i64(pool, "SELECT COUNT(*) FROM affiliate_kyc WHERE status = 'pending'").await,
        "kyc_approved": scalar_i64(pool, "SELECT COUNT(*) FROM affiliate_kyc WHERE status = 'approved'").await,
        "new_last_7_days": scalar_i64(pool, "SELECT COUNT(*) FROM affiliates WHERE created_at >= datetime('now', '-7 days')").await,
        "total_clicks": clicks,
        "bot_clicks": scalar_i64(pool, "SELECT COUNT(*) FROM affiliate_clicks WHERE is_bot = 1").await,
        "total_orders": conversions,
        "conversion_rate": conversion_rate(conversions, clicks),
        "total_sales_taka": scalar_i64(pool, "SELECT COALESCE(SUM(order_total_taka),0) FROM affiliate_conversions").await,
        "pending_commission_taka": scalar_i64(pool, &format!("SELECT COALESCE(SUM({}),0) FROM affiliate_commissions c WHERE c.status='pending'", commission_effective_expr("c"))).await,
        "approved_commission_taka": scalar_i64(pool, &format!("SELECT COALESCE(SUM({}),0) FROM affiliate_commissions c WHERE c.status='approved'", commission_effective_expr("c"))).await,
        "paid_commission_taka": scalar_i64(pool, &format!("SELECT COALESCE(SUM({}),0) FROM affiliate_commissions c WHERE c.status='paid'", commission_effective_expr("c"))).await,
        "campaign_bonus_paid_taka": scalar_i64(pool, "SELECT COALESCE(SUM(bonus_amount_taka),0) FROM affiliate_commissions WHERE status IN ('pending','approved','paid')").await,
        "pending_withdrawals": scalar_i64(pool, "SELECT COUNT(*) FROM affiliate_withdrawals WHERE status='pending'").await,
        "pending_withdrawal_taka": scalar_i64(pool, "SELECT COALESCE(SUM(amount_taka),0) FROM affiliate_withdrawals WHERE status='pending'").await,
        "active_campaigns": scalar_i64(pool, "SELECT COUNT(*) FROM affiliate_campaigns WHERE status='active'").await,
        "recent_registrations": recent_registrations,
    }))))
}

async fn admin_affiliate_wallets(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    lazy_sync(&state.pool, None).await;
    // available_taka uses the canonical effective-commission
    // formula (adjustments + freeze honored) — identical net to
    // the affiliate-facing balance and the payout cover check.
    let rows = sqlx::query(&format!(
        "SELECT a.id, a.name, a.email, a.code, a.status, \
           COALESCE((SELECT SUM({0}) FROM affiliate_commissions c \
             WHERE c.affiliate_id=a.id AND c.status='pending'),0) AS pending_taka, \
           COALESCE((SELECT SUM({0}) FROM affiliate_commissions c \
             WHERE c.affiliate_id=a.id AND c.status='approved'),0) AS approved_taka, \
           COALESCE((SELECT SUM({0}) FROM affiliate_commissions c \
             WHERE c.affiliate_id=a.id AND c.status='paid'),0) AS paid_taka, \
           COALESCE((SELECT SUM({0}) FROM affiliate_commissions c \
             WHERE c.affiliate_id=a.id AND c.status IN ('approved','paid')),0) AS effective_taka, \
           COALESCE((SELECT SUM(amount_taka) FROM affiliate_withdrawals w \
             WHERE w.affiliate_id=a.id AND w.status IN ('pending','approved','paid')),0) AS withdrawn_taka \
         FROM affiliates a ORDER BY approved_taka DESC, pending_taka DESC LIMIT 500",
        commission_effective_expr("c")
    ))
    .fetch_all(&state.pool)
    .await?;
    let wallets: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            let approved = r.try_get::<i64, _>("approved_taka").unwrap_or(0);
            let paid = r.try_get::<i64, _>("paid_taka").unwrap_or(0);
            let effective = r.try_get::<i64, _>("effective_taka").unwrap_or(0);
            let withdrawn = r.try_get::<i64, _>("withdrawn_taka").unwrap_or(0);
            serde_json::json!({
                "affiliate_id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "email": r.try_get::<String, _>("email").unwrap_or_default(),
                "code": r.try_get::<String, _>("code").unwrap_or_default(),
                "status": r.try_get::<String, _>("status").unwrap_or_default(),
                "pending_taka": r.try_get::<i64, _>("pending_taka").unwrap_or(0),
                "approved_taka": approved,
                "paid_taka": paid,
                "effective_taka": effective,
                "withdrawn_taka": withdrawn,
                "available_taka": (effective - withdrawn).max(0),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "wallets": wallets,
        "payouts_live": false,
        "notice_en": "Balances are real records. Payout sending is not connected yet (Demo connection).",
        "notice_bn": "ব্যালেন্স আসল রেকর্ড। টাকা পাঠানোর সংযোগ এখনো চালু হয়নি (ডেমো সংযোগ)।",
    }))))
}

async fn admin_affiliate_fraud_signals(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let pool = &state.pool;
    // Duplicate identity signals from KYC (masked in output).
    let dup_rows = sqlx::query(
        "SELECT k.affiliate_id, a.name, a.email, k.phone, k.nid_number, k.payment_account, \
           (SELECT COUNT(*) FROM affiliate_kyc k2 WHERE k2.phone IS NOT NULL \
              AND k2.phone = k.phone AND k2.affiliate_id != k.affiliate_id) AS same_phone, \
           (SELECT COUNT(*) FROM affiliate_kyc k3 WHERE k3.nid_number IS NOT NULL \
              AND k3.nid_number = k.nid_number AND k3.affiliate_id != k.affiliate_id) AS same_nid, \
           (SELECT COUNT(*) FROM affiliate_kyc k4 WHERE k4.payment_account IS NOT NULL \
              AND k4.payment_account = k.payment_account AND k4.affiliate_id != k.affiliate_id) AS same_payout \
         FROM affiliate_kyc k JOIN affiliates a ON a.id = k.affiliate_id",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let mut signals: Vec<serde_json::Value> = Vec::new();
    for r in &dup_rows {
        let same_phone = r.try_get::<i64, _>("same_phone").unwrap_or(0);
        let same_nid = r.try_get::<i64, _>("same_nid").unwrap_or(0);
        let same_payout = r.try_get::<i64, _>("same_payout").unwrap_or(0);
        if same_phone + same_nid + same_payout == 0 {
            continue;
        }
        signals.push(serde_json::json!({
            "kind": "duplicate_identity",
            "affiliate_id": r.try_get::<String, _>("affiliate_id").unwrap_or_default(),
            "name": r.try_get::<String, _>("name").unwrap_or_default(),
            "email": r.try_get::<String, _>("email").unwrap_or_default(),
            "phone_masked": r.try_get::<Option<String>, _>("phone").unwrap_or(None).map(|v| mask_tail(&v, 3)),
            "nid_masked": r.try_get::<Option<String>, _>("nid_number").unwrap_or(None).map(|v| mask_tail(&v, 4)),
            "payout_masked": r.try_get::<Option<String>, _>("payment_account").unwrap_or(None).map(|v| mask_tail(&v, 4)),
            "same_phone": same_phone, "same_nid": same_nid, "same_payout": same_payout,
        }));
    }
    // Unusual conversion: many orders from very few valid clicks.
    let conv_rows = sqlx::query(
        "SELECT a.id, a.name, a.email, \
           (SELECT COUNT(*) FROM affiliate_clicks c WHERE c.affiliate_id=a.id AND c.is_valid=1) AS clicks, \
           (SELECT COUNT(*) FROM affiliate_conversions v WHERE v.affiliate_id=a.id) AS orders, \
           (SELECT COUNT(*) FROM affiliate_clicks c WHERE c.affiliate_id=a.id AND c.is_bot=1) AS bot_clicks, \
           (SELECT COUNT(*) FROM affiliate_conversions v WHERE v.affiliate_id=a.id AND v.is_self_purchase=1) AS self_purchases \
         FROM affiliates a",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    for r in &conv_rows {
        let clicks = r.try_get::<i64, _>("clicks").unwrap_or(0);
        let orders = r.try_get::<i64, _>("orders").unwrap_or(0);
        let bot = r.try_get::<i64, _>("bot_clicks").unwrap_or(0);
        let rate = conversion_rate(orders, clicks);
        if (orders >= 3 && rate > 50.0) || bot >= 20 {
            signals.push(serde_json::json!({
                "kind": if bot >= 20 { "bot_clicks" } else { "unusual_conversion" },
                "affiliate_id": r.try_get::<String, _>("id").unwrap_or_default(),
                "name": r.try_get::<String, _>("name").unwrap_or_default(),
                "email": r.try_get::<String, _>("email").unwrap_or_default(),
                "clicks": clicks, "orders": orders,
                "conversion_rate": rate, "bot_clicks": bot,
                "self_purchases": r.try_get::<i64, _>("self_purchases").unwrap_or(0),
            }));
        }
    }
    Ok(Json(ApiResponse::new(serde_json::json!({
        "signals": signals,
        "notice_en": "Signals only, no automatic penalty. Self-purchase is allowed and is never a fraud block.",
        "notice_bn": "শুধু সংকেত, নিজে নিজে শাস্তি নয়। নিজের লিংকে কেনা অনুমোদিত, এটা কখনো fraud হিসাবে আটকানো হয় না।",
    }))))
}

async fn affiliate_orders(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let Some((affiliate_id, status)) = optional_affiliate(&state.pool, &auth.user_id).await? else {
        return Ok(Json(ApiResponse::new(serde_json::json!({
            "enrolled": false, "affiliate_status": null, "orders": [],
        }))));
    };
    lazy_sync(&state.pool, Some(&affiliate_id)).await;
    let rows = sqlx::query(&format!(
        "SELECT v.id AS conversion_id, v.order_id, o.order_number, o.status AS order_status, \
           v.order_total_taka, v.status AS conversion_status, v.is_self_purchase, v.created_at, \
           (SELECT COALESCE(SUM({}),0) FROM affiliate_commissions c \
              WHERE c.conversion_id = v.id AND c.status IN ('pending','approved','paid')) AS commission_taka, \
           (SELECT GROUP_CONCAT(DISTINCT c.status) FROM affiliate_commissions c \
              WHERE c.conversion_id = v.id) AS commission_statuses, \
           (SELECT COALESCE(SUM(c.bonus_amount_taka),0) FROM affiliate_commissions c \
              WHERE c.conversion_id = v.id AND c.status IN ('pending','approved','paid')) AS bonus_taka \
         FROM affiliate_conversions v JOIN orders o ON o.id = v.order_id \
         WHERE v.affiliate_id = ? ORDER BY v.created_at DESC, v.rowid DESC LIMIT 200",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    let orders: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            serde_json::json!({
                "conversion_id": r.try_get::<String, _>("conversion_id").unwrap_or_default(),
                "order_id": r.try_get::<String, _>("order_id").unwrap_or_default(),
                "order_number": r.try_get::<String, _>("order_number").unwrap_or_default(),
                "order_status": r.try_get::<String, _>("order_status").unwrap_or_default(),
                "order_total_taka": r.try_get::<i64, _>("order_total_taka").unwrap_or(0),
                "conversion_status": r.try_get::<String, _>("conversion_status").unwrap_or_default(),
                "is_self_purchase": r.try_get::<i64, _>("is_self_purchase").unwrap_or(0) != 0,
                "commission_taka": r.try_get::<i64, _>("commission_taka").unwrap_or(0),
                "commission_statuses": r.try_get::<Option<String>, _>("commission_statuses").unwrap_or(None),
                "bonus_taka": r.try_get::<i64, _>("bonus_taka").unwrap_or(0),
                "created_at": r.try_get::<String, _>("created_at").unwrap_or_default(),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "enrolled": true, "affiliate_status": status, "orders": orders,
    }))))
}

async fn affiliate_analytics(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let Some((affiliate_id, status)) = optional_affiliate(&state.pool, &auth.user_id).await? else {
        return Ok(Json(ApiResponse::new(serde_json::json!({
            "enrolled": false, "affiliate_status": null,
        }))));
    };
    let days: i64 = q
        .get("days")
        .and_then(|v| v.parse().ok())
        .filter(|d| matches!(d, 7 | 30 | 90))
        .unwrap_or(30);
    let since = format!("-{days} days");
    let pool = &state.pool;
    let one = |sql: &'static str| {
        let pool = pool.clone();
        let affiliate_id = affiliate_id.clone();
        let since = since.clone();
        async move {
            sqlx::query_scalar::<_, i64>(sql)
                .bind(affiliate_id)
                .bind(since)
                .fetch_one(&pool)
                .await
                .unwrap_or(0)
        }
    };
    let clicks = one("SELECT COUNT(*) FROM affiliate_clicks WHERE affiliate_id=? AND is_valid=1 AND created_at >= datetime('now', ?)").await;
    let orders = one("SELECT COUNT(*) FROM affiliate_conversions WHERE affiliate_id=? AND created_at >= datetime('now', ?)").await;
    let sales = one("SELECT COALESCE(SUM(order_total_taka),0) FROM affiliate_conversions WHERE affiliate_id=? AND created_at >= datetime('now', ?)").await;
    let earnings: i64 = sqlx::query_scalar(&format!(
        "SELECT COALESCE(SUM({}),0) FROM affiliate_commissions c WHERE c.affiliate_id=? AND c.status IN ('pending','approved','paid') AND c.created_at >= datetime('now', ?)",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .bind(&since)
    .fetch_one(pool)
    .await
    .unwrap_or(0);
    let by_product = sqlx::query(&format!(
        "SELECT COALESCE(c.product_name,'—') AS name, COUNT(*) AS orders, \
           COALESCE(SUM({}),0) AS commission_taka \
         FROM affiliate_commissions c WHERE c.affiliate_id=? \
           AND c.status IN ('pending','approved','paid') \
           AND c.created_at >= datetime('now', ?) \
         GROUP BY c.product_name ORDER BY commission_taka DESC LIMIT 20",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .bind(&since)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let by_source = sqlx::query(
        "SELECT COALESCE(NULLIF(utm_source,''),'direct') AS source, COUNT(*) AS clicks \
         FROM affiliate_clicks WHERE affiliate_id=? AND is_valid=1 \
           AND created_at >= datetime('now', ?) \
         GROUP BY source ORDER BY clicks DESC LIMIT 20",
    )
    .bind(&affiliate_id)
    .bind(&since)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let by_link = sqlx::query(
        "SELECT l.code, l.label, l.product_id, l.store_id, l.category_id, l.clicks, \
           (SELECT COUNT(DISTINCT v.id) FROM affiliate_conversions v WHERE v.link_id=l.id) AS orders \
         FROM affiliate_links l WHERE l.affiliate_id=? ORDER BY l.clicks DESC LIMIT 50",
    )
    .bind(&affiliate_id)
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let map_rows = |rows: &[sqlx::sqlite::SqliteRow], keys: &[&str]| -> Vec<serde_json::Value> {
        rows.iter()
            .map(|r| {
                let mut obj = serde_json::Map::new();
                for k in keys {
                    if let Ok(v) = r.try_get::<i64, _>(*k) {
                        obj.insert(k.to_string(), serde_json::json!(v));
                    } else if let Ok(v) = r.try_get::<Option<String>, _>(*k) {
                        obj.insert(k.to_string(), serde_json::json!(v));
                    }
                }
                serde_json::Value::Object(obj)
            })
            .collect()
    };
    Ok(Json(ApiResponse::new(serde_json::json!({
        "enrolled": true, "affiliate_status": status, "days": days,
        "clicks": clicks, "orders": orders,
        "conversion_rate": conversion_rate(orders, clicks),
        "sales_taka": sales, "earnings_taka": earnings,
        "by_product": map_rows(&by_product, &["name", "orders", "commission_taka"]),
        "by_source": map_rows(&by_source, &["source", "clicks"]),
        "by_link": map_rows(&by_link, &["code", "label", "product_id", "store_id", "category_id", "clicks", "orders"]),
    }))))
}

async fn affiliate_leaderboard(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let _ = &auth;
    let period = q.get("period").map(|s| s.as_str()).unwrap_or("monthly");
    let since = match period {
        "weekly" => "-7 days",
        "all" => "-36500 days",
        _ => "-30 days",
    };
    let period = if matches!(period, "weekly" | "all") {
        period
    } else {
        "monthly"
    };
    let me = optional_affiliate(&state.pool, &auth.user_id).await?;
    // Delivered/completed, non-reversed conversions only:
    // placed/cancelled/refunded orders must not rank anyone.
    // Sales are net of refunds.
    let rows = sqlx::query(
        "SELECT a.id, a.name, \
           COUNT(DISTINCT CASE WHEN o.id IS NOT NULL THEN v.id END) AS orders, \
           COALESCE(SUM(CASE WHEN o.id IS NOT NULL THEN MAX(v.order_total_taka - COALESCE(o.refund_total,0), 0) ELSE 0 END),0) AS sales_taka, \
           (SELECT COUNT(*) FROM affiliate_clicks c WHERE c.affiliate_id=a.id \
              AND c.is_valid=1 AND c.created_at >= datetime('now', ?)) AS clicks \
         FROM affiliates a LEFT JOIN affiliate_conversions v \
           ON v.affiliate_id=a.id AND v.status <> 'reversed' \
          AND v.created_at >= datetime('now', ?) \
         LEFT JOIN orders o ON o.id = v.order_id \
           AND o.status IN ('delivered', 'completed') \
         WHERE a.status='approved' \
         GROUP BY a.id ORDER BY sales_taka DESC, orders DESC, clicks DESC LIMIT 50",
    )
    .bind(since)
    .bind(since)
    .fetch_all(&state.pool)
    .await?;
    let my_id = me.as_ref().map(|(id, _)| id.clone());
    let leaderboard: Vec<serde_json::Value> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| {
            let id = r.try_get::<String, _>("id").unwrap_or_default();
            serde_json::json!({
                "rank": i + 1,
                // Masked like the public board; full name + code
                // of every rival is never exposed (code is an
                // attribution credential surface).
                "name": masked_display_name(
                    &r.try_get::<String, _>("name").unwrap_or_default()),
                "display_name": masked_display_name(
                    &r.try_get::<String, _>("name").unwrap_or_default()),
                "orders": r.try_get::<i64, _>("orders").unwrap_or(0),
                "sales_taka": r.try_get::<i64, _>("sales_taka").unwrap_or(0),
                "clicks": r.try_get::<i64, _>("clicks").unwrap_or(0),
                "is_me": my_id.as_deref() == Some(id.as_str()),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "period": period, "leaderboard": leaderboard,
        "notice_en": "Ranking only. Champion bonus is not decided yet (Demo).",
        "notice_bn": "শুধু র‍্যাংকিং। চ্যাম্পিয়ন বোনাস এখনো ঠিক হয়নি (ডেমো)।",
    }))))
}

async fn join_campaign(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id =
        require_affiliate_write(&state.pool, &auth.user_id, false, "joining a campaign").await?;
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    require_program_enabled(&state.pool, "joining a campaign").await?;
    let campaign = sqlx::query(
        "SELECT id, name, bonus_percent, status, paused FROM affiliate_campaigns WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("campaign {id} not found")))?;
    let status: String = campaign.try_get("status")?;
    if status != "active" {
        return Err(ApiError::Conflict(
            "only an active campaign can be joined".into(),
        ));
    }
    if campaign.try_get::<i64, _>("paused").unwrap_or(0) != 0 {
        return Err(ApiError::Conflict(
            "this campaign is paused by admin and cannot be joined right now".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO affiliate_campaign_participants (id, campaign_id, affiliate_id, status) \
         VALUES (?, ?, ?, 'joined') \
         ON CONFLICT(campaign_id, affiliate_id) DO UPDATE SET status='joined'",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&affiliate_id)
    .execute(&state.pool)
    .await?;
    let bonus: Option<f64> = campaign.try_get("bonus_percent")?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "campaign_id": id,
        "name": campaign.try_get::<String, _>("name").unwrap_or_default(),
        "joined": true,
        "bonus_percent": bonus,
        "bonus_decided": bonus.is_some(),
        "notice_en": if bonus.is_some() {
            "Joined. The campaign bonus is added to commission on new orders while the campaign is active."
        } else {
            "Joined. Bonus is not decided yet (Demo), so no bonus money is added until it is set."
        },
        "notice_bn": if bonus.is_some() {
            "যোগ দেওয়া হয়েছে। ক্যাম্পেইন চালু থাকলে নতুন অর্ডারে কমিশনের সাথে বোনাস যোগ হবে।"
        } else {
            "যোগ দেওয়া হয়েছে। বোনাস এখনো ঠিক হয়নি (ডেমো), তাই বোনাসের টাকা এখন যোগ হবে না।"
        },
    }))))
}

// ---------------------------------------------------------------------------
// Public leaderboard / link A-B / payout receipt (2026-12-16)
// ---------------------------------------------------------------------------

/// "Rahim Uddin" -> "Rahim ***". First name only, never the rest.
fn masked_display_name(name: &str) -> String {
    let first = name.split_whitespace().next().unwrap_or("").trim();
    if first.is_empty() {
        "Affiliate ***".into()
    } else {
        format!("{first} ***")
    }
}

/// GET /api/v1/public/affiliate-leaderboard?period=week|month|all
/// Public, no auth. Approved affiliates with at least one order in
/// the window, ranked by sales. Masked names, sales/orders only:
/// no earnings, clicks, codes, emails or any personal data.
async fn public_affiliate_leaderboard(
    State(state): State<AppState>,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let period = q.get("period").map(|s| s.as_str()).unwrap_or("month");
    let (period, since) = match period {
        "week" | "weekly" => ("week", "-7 days"),
        "month" | "monthly" => ("month", "-30 days"),
        "all" => ("all", "-36500 days"),
        _ => {
            return Err(ApiError::BadRequest(
                "period must be week, month or all".into(),
            ))
        }
    };
    let rows = sqlx::query(
        // Alias must not be `orders`: affiliates has an `orders`
        // counter column and HAVING would read that (always 0 for
        // a fresh affiliate) instead of the aggregate.
        "SELECT a.name, COUNT(DISTINCT v.id) AS order_count, \
                COALESCE(SUM(MAX(v.order_total_taka - COALESCE(o.refund_total,0), 0)), 0) AS sales_taka \
         FROM affiliates a JOIN affiliate_conversions v \
           ON v.affiliate_id = a.id AND v.status <> 'reversed' \
          AND v.created_at >= datetime('now', ?) \
         JOIN orders o ON o.id = v.order_id \
           AND o.status IN ('delivered', 'completed') \
         WHERE a.status = 'approved' \
         GROUP BY a.id HAVING order_count > 0 \
         ORDER BY sales_taka DESC, order_count DESC LIMIT 50",
    )
    .bind(since)
    .fetch_all(&state.pool)
    .await?;
    let leaderboard: Vec<serde_json::Value> = rows
        .iter()
        .enumerate()
        .map(|(i, r)| {
            serde_json::json!({
                "rank": i + 1,
                "display_name": masked_display_name(
                    &r.try_get::<String, _>("name").unwrap_or_default()),
                "orders": r.try_get::<i64, _>("order_count").unwrap_or(0),
                "sales_taka": r.try_get::<i64, _>("sales_taka").unwrap_or(0),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "period": period,
        "leaderboard": leaderboard,
        "notice_en": "Ranking only, by sales. Champion bonus is not decided yet (Demo).",
        "notice_bn": "শুধু বিক্রির র‍্যাংকিং। চ্যাম্পিয়ন বোনাস এখনো ঠিক হয়নি (ডেমো)।",
    }))))
}

/// GET /api/v1/affiliate/ab-test?link_id=
/// Sub-ID variant comparison. A variant is a link row: the same
/// affiliate promoting the same product/store/category under a
/// different `sub_id` (migration 048; clone a link with a new
/// sub_id to make a variant). `link_id` picks the base link; every
/// sibling variant is compared on valid clicks, orders, sales and
/// conversion. Own links only (404 otherwise, no existence oracle).
async fn affiliate_ab_test(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<HashMap<String, String>>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let link_id = q
        .get("link_id")
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::BadRequest("link_id is required".into()))?;
    let base = sqlx::query(
        "SELECT id, code, product_id, store_id, category_id, \
                COALESCE(NULLIF(sub_id, ''), 'no-sub-id') AS sub_id \
         FROM affiliate_links WHERE id = ? AND affiliate_id = ?",
    )
    .bind(&link_id)
    .bind(&affiliate_id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("link {link_id} not found")))?;
    let product_id: Option<String> = base.try_get("product_id")?;
    let store_id: Option<String> = base.try_get("store_id")?;
    let category_id: Option<String> = base.try_get("category_id")?;
    let base_sub: String = base.try_get("sub_id")?;
    // Sibling variants: same affiliate, same promoted target.
    let rows = sqlx::query(
        "SELECT COALESCE(NULLIF(l.sub_id, ''), 'no-sub-id') AS sub_id, \
                COUNT(DISTINCT l.id) AS links, \
                (SELECT COUNT(*) FROM affiliate_clicks c \
                  JOIN affiliate_links cl ON cl.id = c.link_id \
                  WHERE cl.affiliate_id = l.affiliate_id \
                    AND COALESCE(NULLIF(cl.sub_id, ''), 'no-sub-id') \
                        = COALESCE(NULLIF(l.sub_id, ''), 'no-sub-id') \
                    AND COALESCE(cl.product_id, '') = COALESCE(?, '') \
                    AND COALESCE(cl.store_id, '') = COALESCE(?, '') \
                    AND COALESCE(cl.category_id, '') = COALESCE(?, '') \
                    AND c.is_valid = 1) AS clicks, \
                (SELECT COUNT(*) FROM affiliate_conversions v \
                  JOIN affiliate_links vl ON vl.id = v.link_id \
                  WHERE vl.affiliate_id = l.affiliate_id \
                    AND COALESCE(NULLIF(vl.sub_id, ''), 'no-sub-id') \
                        = COALESCE(NULLIF(l.sub_id, ''), 'no-sub-id') \
                    AND COALESCE(vl.product_id, '') = COALESCE(?, '') \
                    AND COALESCE(vl.store_id, '') = COALESCE(?, '') \
                    AND COALESCE(vl.category_id, '') = COALESCE(?, '') \
                    AND v.status <> 'reversed') AS orders, \
                (SELECT COALESCE(SUM(v.order_total_taka), 0) \
                  FROM affiliate_conversions v \
                  JOIN affiliate_links vl ON vl.id = v.link_id \
                  WHERE vl.affiliate_id = l.affiliate_id \
                    AND COALESCE(NULLIF(vl.sub_id, ''), 'no-sub-id') \
                        = COALESCE(NULLIF(l.sub_id, ''), 'no-sub-id') \
                    AND COALESCE(vl.product_id, '') = COALESCE(?, '') \
                    AND COALESCE(vl.store_id, '') = COALESCE(?, '') \
                    AND COALESCE(vl.category_id, '') = COALESCE(?, '') \
                    AND v.status <> 'reversed') AS sales_taka \
         FROM affiliate_links l \
         WHERE l.affiliate_id = ? \
           AND COALESCE(l.product_id, '') = COALESCE(?, '') \
           AND COALESCE(l.store_id, '') = COALESCE(?, '') \
           AND COALESCE(l.category_id, '') = COALESCE(?, '') \
         GROUP BY sub_id ORDER BY clicks DESC, orders DESC",
    )
    .bind(&product_id)
    .bind(&store_id)
    .bind(&category_id)
    .bind(&product_id)
    .bind(&store_id)
    .bind(&category_id)
    .bind(&product_id)
    .bind(&store_id)
    .bind(&category_id)
    .bind(&affiliate_id)
    .bind(&product_id)
    .bind(&store_id)
    .bind(&category_id)
    .fetch_all(&state.pool)
    .await?;
    let variants: Vec<serde_json::Value> = rows
        .iter()
        .map(|r| {
            let sub: String = r.try_get("sub_id").unwrap_or_default();
            let clicks: i64 = r.try_get("clicks").unwrap_or(0);
            let orders: i64 = r.try_get("orders").unwrap_or(0);
            serde_json::json!({
                "sub_id": sub,
                "is_base_variant": sub == base_sub,
                "links": r.try_get::<i64, _>("links").unwrap_or(0),
                "clicks": clicks,
                "orders": orders,
                "sales_taka": r.try_get::<i64, _>("sales_taka").unwrap_or(0),
                "conversion_rate": conversion_rate(orders, clicks),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "link_id": link_id,
        "code": base.try_get::<String, _>("code").unwrap_or_default(),
        "product_id": product_id,
        "base_sub_id": base_sub,
        "variants": variants,
        "note": "Clone this link with a different sub_id to create another variant; \
                 each post/channel with its own sub_id is compared here.",
    }))))
}

/// GET /api/v1/affiliate/payouts/:id/receipt
/// Receipt data for one of the caller's own payouts (`:id` accepts
/// the payout id or its withdrawal id; anyone else's is a 404).
/// Method is masked; no full account number ever leaves the KYC
/// table. Includes a by-year summary (paid payouts + approved/paid
/// commission) for the affiliate's own records. No payout rail
/// exists yet, so `payouts_live` stays false and a 'paid' status
/// means an admin recorded a manual payout (Demo honesty rule).
async fn affiliate_payout_receipt(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let affiliate_id = require_affiliate(&state.pool, &auth.user_id).await?;
    let row = sqlx::query(
        "SELECT p.id AS payout_id, p.withdrawal_id, p.amount_taka, \
                p.method_label, p.status, p.created_at, p.processed_at, \
                w.status AS withdrawal_status, \
                k.payment_kind, k.payment_account \
         FROM affiliate_payouts p \
         JOIN affiliate_withdrawals w ON w.id = p.withdrawal_id \
         LEFT JOIN affiliate_kyc k ON k.affiliate_id = p.affiliate_id \
         WHERE p.affiliate_id = ? AND (p.id = ? OR p.withdrawal_id = ?)",
    )
    .bind(&affiliate_id)
    .bind(&id)
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("payout {id} not found")))?;
    let payment_kind: Option<String> = row.try_get("payment_kind")?;
    let payment_account: Option<String> = row.try_get("payment_account")?;
    let method_masked = match (payment_kind.as_deref(), payment_account.as_deref()) {
        (Some(kind), Some(account)) if !account.trim().is_empty() => {
            Some(format!("{kind} {}", mask_tail(account.trim(), 4)))
        }
        _ => row.try_get::<Option<String>, _>("method_label")?,
    };
    // By-year totals for the affiliate's own tax/records summary.
    // Paid money is counted in the year it was processed (falling
    // back to request year); commission in the year it was created.
    let payout_years = sqlx::query(
        "SELECT strftime('%Y', COALESCE(processed_at, created_at)) AS year, \
                COUNT(*) AS payouts, COALESCE(SUM(amount_taka), 0) AS paid_taka \
         FROM affiliate_payouts \
         WHERE affiliate_id = ? AND status = 'paid' \
         GROUP BY year ORDER BY year DESC",
    )
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    let commission_years = sqlx::query(&format!(
        "SELECT strftime('%Y', c.created_at) AS year, \
                COALESCE(SUM({}), 0) AS commission_taka \
         FROM affiliate_commissions c \
         WHERE c.affiliate_id = ? AND c.status IN ('approved', 'paid') \
         GROUP BY year ORDER BY year DESC",
        commission_effective_expr("c")
    ))
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    // Union of both year sets: a year with approved commission but
    // no paid payout yet still belongs in the summary.
    let mut years: Vec<String> = Vec::new();
    for r in payout_years.iter().chain(commission_years.iter()) {
        let year: String = r.try_get("year").unwrap_or_default();
        if !year.is_empty() && !years.contains(&year) {
            years.push(year);
        }
    }
    years.sort_by(|a, b| b.cmp(a));
    let tax_summary: Vec<serde_json::Value> = years
        .iter()
        .map(|year| {
            let paid = payout_years
                .iter()
                .find(|r| &r.try_get::<String, _>("year").unwrap_or_default() == year);
            let commission_taka = commission_years
                .iter()
                .find(|c| &c.try_get::<String, _>("year").unwrap_or_default() == year)
                .map(|c| c.try_get::<i64, _>("commission_taka").unwrap_or(0))
                .unwrap_or(0);
            serde_json::json!({
                "year": year,
                "paid_payouts": paid
                    .map(|r| r.try_get::<i64, _>("payouts").unwrap_or(0))
                    .unwrap_or(0),
                "paid_taka": paid
                    .map(|r| r.try_get::<i64, _>("paid_taka").unwrap_or(0))
                    .unwrap_or(0),
                "approved_commission_taka": commission_taka,
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(serde_json::json!({
        "receipt": {
            "payout_id": row.try_get::<String, _>("payout_id")?,
            "withdrawal_id": row.try_get::<String, _>("withdrawal_id")?,
            "amount_taka": row.try_get::<i64, _>("amount_taka")?,
            "status": row.try_get::<String, _>("status")?,
            "withdrawal_status": row.try_get::<String, _>("withdrawal_status")?,
            "method_masked": method_masked,
            "requested_at": row.try_get::<String, _>("created_at")?,
            "processed_at": row.try_get::<Option<String>, _>("processed_at")?,
            "payouts_live": false,
            "note": "No automatic payout rail yet: 'paid' means an admin recorded \
                     a manual payout outside the system.",
        },
        "tax_summary_by_year": tax_summary,
        "tax_note": "Totals from your own payout/commission records only. \
                     No tax is deducted by Nook and this is not tax advice.",
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> (SqlitePool, std::path::PathBuf) {
        // NOTE: temp DBs live under target/, NOT /tmp — /tmp is a
        // small tmpfs on this VM (same convention as slice_b4).
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("affiliate-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (pool, dir)
    }

    /// Two enrolled affiliates (`u1-{tag}`, `u2-{tag}`), one user who
    /// never enrolled (`u3-{tag}`), one active + one draft product,
    /// one payment method each for u1/u2. The tag keeps user ids
    /// unique per test so the process-global rate limiter buckets
    /// never collide across parallel tests.
    async fn fixture(pool: &SqlitePool, tag: &str) {
        for (id, email) in [
            (format!("u1-{tag}"), format!("u1-{tag}@t.test")),
            (format!("u2-{tag}"), format!("u2-{tag}@t.test")),
            (format!("u3-{tag}"), format!("u3-{tag}@t.test")),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'Test', 'buyer')",
            )
            .bind(&id)
            .bind(&email)
            .execute(pool)
            .await
            .unwrap();
            // Fixture affiliates/buyers are email-verified (new
            // eligibility gate); the ev test flips rows to NULL.
            sqlx::query(
                "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
                 VALUES (?, ?, datetime('now'), 'password')",
            )
            .bind(&id)
            .bind(&email)
            .execute(pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT OR IGNORE INTO stores (id, name, slug, status) \
             VALUES ('urban', 'Urban Thread Co.', 'urban', 'active')",
        )
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT OR IGNORE INTO categories (id, name, parent_id) \
             VALUES ('footwear', 'Shoes', NULL)",
        )
        .execute(pool)
        .await
        .unwrap();
        for (id, status) in [
            (format!("p1-{tag}"), "active"),
            (format!("p2-{tag}"), "draft"),
        ] {
            sqlx::query(
                "INSERT INTO products (id, store_id, category, name, price, \
                    original, image_path, status) \
                 VALUES (?, 'urban', 'footwear', 'Puma sneakers', 3594, 3594, \
                    '/img.webp', ?)",
            )
            .bind(&id)
            .bind(status)
            .execute(pool)
            .await
            .unwrap();
        }
        for (aff, user, code) in [
            (
                format!("aff1-{tag}"),
                format!("u1-{tag}"),
                format!("NK-AF-ONE{tag}"),
            ),
            (
                format!("aff2-{tag}"),
                format!("u2-{tag}"),
                format!("NK-AF-TWO{tag}"),
            ),
        ] {
            sqlx::query(
                "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
                 VALUES (?, ?, 'Aff', 'a@t.test', 'Influencer', ?, 'approved')",
            )
            .bind(&aff)
            .bind(&user)
            .bind(&code)
            .execute(pool)
            .await
            .unwrap();
        }
        // Approved KYC by default (earning/withdrawal gate); the KYC
        // lifecycle test uses tag "kyc" and starts unsubmitted.
        for (aff, nid, phone) in if tag == "kyc" {
            Vec::new()
        } else {
            vec![
                (format!("aff1-{tag}"), "1234567890", "01700000000"),
                (format!("aff2-{tag}"), "9876543210", "01800000000"),
            ]
        } {
            sqlx::query(
                "INSERT INTO affiliate_kyc (affiliate_id, full_name, nid_number, \
                    phone, payment_kind, payment_account, status) \
                 VALUES (?, 'Aff Test', ?, ?, 'bkash', ?, 'approved')",
            )
            .bind(&aff)
            .bind(nid)
            .bind(phone)
            .bind(phone)
            .execute(pool)
            .await
            .unwrap();
        }
        for (id, user) in [
            (format!("pm1-{tag}"), format!("u1-{tag}")),
            (format!("pm2-{tag}"), format!("u2-{tag}")),
        ] {
            sqlx::query(
                "INSERT INTO payment_methods (id, user_id, kind, label, last4, is_default) \
                 VALUES (?, ?, 'bkash', 'bKash', '1234', 1)",
            )
            .bind(&id)
            .bind(&user)
            .execute(pool)
            .await
            .unwrap();
        }
    }

    fn state(pool: SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    fn auth(user_id: &str) -> AuthUser {
        AuthUser {
            user_id: user_id.into(),
            email: "t@t.test".into(),
            role: "buyer".into(),
        }
    }

    async fn seed_commission(
        pool: &SqlitePool,
        affiliate_id: &str,
        link_id: Option<&str>,
        product_id: Option<&str>,
        amount: i64,
        status: &str,
    ) {
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, link_id, product_id, order_ref, \
                 product_name, amount_taka, status) \
             VALUES (?, ?, ?, ?, 'NK-ORDER-1', 'Puma sneakers', ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(affiliate_id)
        .bind(link_id)
        .bind(product_id)
        .bind(amount)
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn seed_approved_kyc(pool: &SqlitePool, affiliate_id: &str) {
        sqlx::query(
            "INSERT INTO affiliate_kyc \
                (affiliate_id, full_name, nid_number, phone, payment_kind, \
                 payment_account, status) \
             VALUES (?, 'Test Affiliate', '1234567890123', '01712345678', \
                     'bkash', '01712345678', 'approved') \
             ON CONFLICT(affiliate_id) DO UPDATE SET status = 'approved', \
                payment_kind = 'bkash', payment_account = '01712345678'",
        )
        .bind(affiliate_id)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn seed_admin(pool: &SqlitePool, tag: &str) -> AuthUser {
        let id = format!("admin-{tag}");
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES (?, ?, 'x', 'Admin', 'admin')",
        )
        .bind(&id)
        .bind(format!("{id}@t.test"))
        .execute(pool)
        .await
        .unwrap();
        AuthUser {
            user_id: id,
            email: "a@t.test".into(),
            role: "admin".into(),
        }
    }

    #[tokio::test]
    async fn link_create_list_and_product_validation() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "lc").await;
        let st = state(pool);

        // Product link: 201, contract shape, NK-AF-XXXXXX code.
        let (code, res) = create_link(
            State(st.clone()),
            auth("u1-lc"),
            Json(CreateLinkBody {
                product_id: Some("p1-lc".into()),
                store_id: None,
                category_id: None,
                label: Some(" Eid promo ".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        let link = res.0.data;
        assert!(link.code.starts_with("NK-AF-"), "code={}", link.code);
        assert_eq!(link.code.len(), "NK-AF-".len() + 6);
        assert_eq!(link.path, format!("/api/v1/affiliate/track/{}", link.code));
        assert_eq!(link.product_id.as_deref(), Some("p1-lc"));
        assert_eq!(link.product_name.as_deref(), Some("Puma sneakers"));
        assert_eq!(link.product_image.as_deref(), Some("/img.webp"));
        assert_eq!(link.label.as_deref(), Some("Eid promo"));
        assert_eq!((link.clicks, link.orders, link.commission_taka), (0, 0, 0));
        assert_eq!(link.status, "active");

        // General (home) link with no product/label.
        let (_, res) = create_link(
            State(st.clone()),
            auth("u1-lc"),
            Json(CreateLinkBody {
                product_id: None,
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap();
        assert!(res.0.data.product_id.is_none());
        assert!(res.0.data.product_name.is_none());

        // List: both, newest first.
        let list = list_links(State(st.clone()), auth("u1-lc"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(list.links.len(), 2);
        assert!(list.links[0].product_id.is_none(), "newest first");
        assert_eq!(list.links[1].id, link.id);

        // Draft and unknown products cannot be promoted.
        for pid in ["p2-lc", "nope"] {
            let err = create_link(
                State(st.clone()),
                auth("u1-lc"),
                Json(CreateLinkBody {
                    product_id: Some(pid.into()),
                    store_id: None,
                    category_id: None,
                    label: None,
                }),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::NotFound(_)), "pid={pid}");
        }
        // Not enrolled: create still 404s (write needs a record),
        // list returns an honest empty state instead of an error.
        let err = create_link(
            State(st.clone()),
            auth("u3-lc"),
            Json(CreateLinkBody {
                product_id: None,
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let res = list_links(State(st.clone()), auth("u3-lc")).await.unwrap();
        assert!(!res.0.data.enrolled);
        assert!(res.0.data.links.is_empty());
        assert_eq!(res.0.data.affiliate_status, None);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn track_counts_clicks_and_redirects() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "tr").await;
        let st = state(pool);
        let (_, res) = create_link(
            State(st.clone()),
            auth("u1-tr"),
            Json(CreateLinkBody {
                product_id: Some("p1-tr".into()),
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap();
        let link = res.0.data;

        // Active link: 302 to the product page, click counted once
        // in the event log, the link counter and the affiliate
        // counter.
        let resp = track_link(
            State(st.clone()),
            Path(link.code.clone()),
            Query(TrackQuery {
                utm_source: None,
                utm_medium: None,
                utm_campaign: None,
            }),
            HeaderMap::new(),
            None,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::FOUND);
        assert_eq!(
            resp.headers().get(header::LOCATION).unwrap(),
            "/commerce.html?view=product&id=p1-tr"
        );
        let events: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_clicks")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(events, 1);
        let list = list_links(State(st.clone()), auth("u1-tr"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(list.links[0].clicks, 1);
        let aff_clicks: i64 =
            sqlx::query_scalar("SELECT clicks FROM affiliates WHERE id = 'aff1-tr'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(aff_clicks, 1);

        // Unknown code: 302 home, nothing counted.
        let resp = track_link(
            State(st.clone()),
            Path("NK-AF-ZZZZZZ".into()),
            Query(TrackQuery {
                utm_source: None,
                utm_medium: None,
                utm_campaign: None,
            }),
            HeaderMap::new(),
            None,
        )
        .await;
        assert_eq!(resp.status(), StatusCode::FOUND);
        assert_eq!(resp.headers().get(header::LOCATION).unwrap(), "/");

        // Inactive link: 302 home, nothing counted.
        let _ = deactivate_link(State(st.clone()), Path(link.id.clone()), auth("u1-tr"))
            .await
            .unwrap();
        let resp = track_link(
            State(st.clone()),
            Path(link.code.clone()),
            Query(TrackQuery {
                utm_source: None,
                utm_medium: None,
                utm_campaign: None,
            }),
            HeaderMap::new(),
            None,
        )
        .await;
        assert_eq!(resp.headers().get(header::LOCATION).unwrap(), "/");
        let events: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_clicks")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(events, 1, "inactive/unknown codes never count");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn ownership_isolation_across_affiliates() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "ow").await;
        let st = state(pool);
        let (_, res) = create_link(
            State(st.clone()),
            auth("u1-ow"),
            Json(CreateLinkBody {
                product_id: Some("p1-ow".into()),
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap();
        let link = res.0.data;
        seed_commission(
            &st.pool,
            "aff1-ow",
            Some(&link.id),
            Some("p1-ow"),
            300,
            "approved",
        )
        .await;

        // Other affiliate: empty list, cannot deactivate, zeroed
        // dashboard/earnings/payments — none of aff1's data leaks.
        let theirs = list_links(State(st.clone()), auth("u2-ow"))
            .await
            .unwrap()
            .0
            .data;
        assert!(theirs.links.is_empty());
        let err = deactivate_link(State(st.clone()), Path(link.id.clone()), auth("u2-ow"))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let dash = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: None }),
            auth("u2-ow"),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!((dash.clicks, dash.orders, dash.earnings_taka), (0, 0, 0));
        assert_eq!(dash.earnings.total_taka, 0);
        assert!(dash.top_products.is_empty());
        let pay = payments(State(st.clone()), auth("u2-ow"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(pay.available_taka, 0);
        assert_eq!(pay.methods.len(), 1);
        assert_eq!(pay.methods[0].id, "pm2-ow");

        // Owner deactivates; repeat is idempotent, still inactive.
        let out = deactivate_link(State(st.clone()), Path(link.id.clone()), auth("u1-ow"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(out.status, "inactive");
        assert_eq!(out.orders, 1);
        assert_eq!(out.commission_taka, 300);
        let out = deactivate_link(State(st.clone()), Path(link.id.clone()), auth("u1-ow"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(out.status, "inactive");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn withdrawal_validation_and_balance() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "wd").await;
        let st = state(pool);
        seed_approved_kyc(&st.pool, "aff1-wd").await;
        seed_commission(&st.pool, "aff1-wd", None, None, 1000, "approved").await;
        seed_commission(&st.pool, "aff1-wd", None, None, 500, "pending").await;
        seed_commission(&st.pool, "aff1-wd", None, None, 200, "rejected").await;

        // Payments: only approved is available; pending is separate;
        // no invented minimum; payouts honestly not live.
        let pay = payments(State(st.clone()), auth("u1-wd"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(pay.available_taka, 1000);
        assert_eq!(pay.pending_taka, 500);
        assert_eq!(pay.min_withdrawal_taka, None);
        assert!(!pay.payouts_live);
        assert_eq!(pay.methods.len(), 1);
        assert_eq!(pay.methods[0].last4.as_deref(), Some("1234"));
        assert!(pay.methods[0].is_default);
        assert!(pay.withdrawals.is_empty());

        let withdraw = |amount: i64, method: Option<&str>, user: &str| {
            create_withdrawal(
                State(st.clone()),
                auth(user),
                Json(CreateWithdrawalBody {
                    amount_taka: amount,
                    method_id: method.map(str::to_string),
                }),
            )
        };
        // Non-positive and over-balance amounts are 400s; another
        // user's method and a non-enrolled user are 404s.
        for amount in [0, -5, 1001] {
            let err = withdraw(amount, Some("pm1-wd"), "u1-wd").await.unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "amount={amount}");
        }
        let err = withdraw(100, Some("pm2-wd"), "u1-wd").await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let err = withdraw(100, None, "u3-wd").await.unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));

        // Valid request: 201, status pending (no payout rail),
        // masked method label snapshot.
        let (code, res) = withdraw(400, Some("pm1-wd"), "u1-wd").await.unwrap();
        assert_eq!(code, StatusCode::CREATED);
        let w = res.0.data;
        assert_eq!(w.amount_taka, 400);
        assert_eq!(w.status, "pending");
        assert_eq!(w.method_id.as_deref(), Some("pm1-wd"));
        assert_eq!(w.method_label.as_deref(), Some("bKash ••••1234"));
        assert!(w.processed_at.is_none());

        // Duplicate pending request: 409, even within balance.
        let err = withdraw(100, Some("pm1-wd"), "u1-wd").await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));

        // The pending request reserves its amount.
        let pay = payments(State(st.clone()), auth("u1-wd"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(pay.available_taka, 600);
        assert_eq!(pay.withdrawals.len(), 1);
        assert_eq!(pay.withdrawals[0].id, w.id);
        assert_eq!(pay.withdrawals[0].status, "pending");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn dashboard_and_earnings_shapes() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "db").await;
        let st = state(pool);
        let (_, res) = create_link(
            State(st.clone()),
            auth("u1-db"),
            Json(CreateLinkBody {
                product_id: Some("p1-db".into()),
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap();
        let link = res.0.data;
        // Two clicks today via the real track path (distinct
        // visitors: same-visitor repeats are duplicate-invalid),
        // one backdated click outside a 7-day window.
        for v in ["visitor-db-1", "visitor-db-2"] {
            track_link(
                State(st.clone()),
                Path(link.code.clone()),
                Query(TrackQuery {
                    utm_source: None,
                    utm_medium: None,
                    utm_campaign: None,
                }),
                track_headers(
                    &format!("Mozilla/5.0 ({v})"),
                    Some(&format!("nook_aff_visitor={v}")),
                ),
                None,
            )
            .await;
        }
        sqlx::query(
            "INSERT INTO affiliate_clicks \
                (id, link_id, affiliate_id, product_id, created_at) \
             VALUES (?, ?, 'aff1-db', 'p1-db', datetime('now', '-10 days'))",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&link.id)
        .execute(&st.pool)
        .await
        .unwrap();
        seed_commission(
            &st.pool,
            "aff1-db",
            Some(&link.id),
            Some("p1-db"),
            300,
            "approved",
        )
        .await;
        seed_commission(
            &st.pool,
            "aff1-db",
            Some(&link.id),
            Some("p1-db"),
            100,
            "pending",
        )
        .await;
        seed_commission(
            &st.pool,
            "aff1-db",
            Some(&link.id),
            Some("p1-db"),
            50,
            "rejected",
        )
        .await;

        let dash = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: Some(7) }),
            auth("u1-db"),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(dash.days, 7);
        assert_eq!(dash.clicks, 2, "backdated click outside window");
        assert_eq!(dash.orders, 2, "pending + approved, rejected excluded");
        assert_eq!(dash.earnings_taka, 400);
        assert_eq!(dash.conversion_rate, 100.0);
        assert_eq!(dash.series.len(), 7);
        assert_eq!(dash.series.iter().map(|p| p.clicks).sum::<i64>(), 2);
        assert_eq!(dash.series.iter().map(|p| p.orders).sum::<i64>(), 2);
        assert_eq!(dash.top_products.len(), 1);
        assert_eq!(dash.top_products[0].product_id, "p1-db");
        assert_eq!(dash.top_products[0].name.as_deref(), Some("Puma sneakers"));
        assert_eq!(dash.top_products[0].clicks, 2);
        assert_eq!(dash.top_products[0].commission_taka, 400);
        // All-time summary: total = pending + approved.
        assert_eq!(dash.earnings.total_taka, 400);
        assert_eq!(dash.earnings.pending_taka, 100);
        assert_eq!(dash.earnings.approved_taka, 300);
        assert_eq!(dash.earnings.rejected_taka, 50);
        assert!(!dash.recent_activity.is_empty());

        // Earnings: summary reconciles; status filter narrows
        // history only; row shape carries order/product/link.
        let earn = earnings(
            State(st.clone()),
            Query(EarningsQuery {
                status: Some("approved".into()),
                days: None,
            }),
            auth("u1-db"),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(earn.summary.total_taka, 400);
        assert_eq!(earn.history.len(), 1);
        assert_eq!(earn.history[0].amount_taka, 300);
        assert_eq!(earn.history[0].status, "approved");
        assert_eq!(earn.history[0].order_ref.as_deref(), Some("NK-ORDER-1"));
        assert_eq!(
            earn.history[0].product_name.as_deref(),
            Some("Puma sneakers")
        );
        assert_eq!(
            earn.history[0].link_code.as_deref(),
            Some(link.code.as_str())
        );

        // Invalid params are 400s, not silent defaults.
        let err = earnings(
            State(st.clone()),
            Query(EarningsQuery {
                status: Some("bogus".into()),
                days: None,
            }),
            auth("u1-db"),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let err = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: Some(0) }),
            auth("u1-db"),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn track_headers(ua: &str, cookie: Option<&str>) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert(header::USER_AGENT, ua.parse().unwrap());
        if let Some(c) = cookie {
            h.insert(header::COOKIE, c.parse().unwrap());
        }
        h
    }

    async fn track(st: &AppState, code: &str, ua: &str, cookie: Option<&str>) -> Response {
        track_link(
            State(st.clone()),
            Path(code.to_string()),
            Query(TrackQuery {
                utm_source: Some("fb".into()),
                utm_medium: None,
                utm_campaign: None,
            }),
            track_headers(ua, cookie),
            None,
        )
        .await
    }

    fn set_cookies(resp: &Response) -> String {
        resp.headers()
            .get_all(header::SET_COOKIE)
            .iter()
            .filter_map(|v| v.to_str().ok())
            .collect::<Vec<_>>()
            .join("\n")
    }

    async fn make_link(st: &AppState, user: &str, product: Option<&str>) -> LinkOut {
        create_link(
            State(st.clone()),
            auth(user),
            Json(CreateLinkBody {
                product_id: product.map(str::to_string),
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap()
        .1
         .0
        .data
    }

    async fn seed_order(pool: &SqlitePool, tag: &str, buyer: &str, status: &str) -> String {
        let oid = format!("ord-{tag}");
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, \
                subtotal, discount_total, shipping_fee, total) \
             VALUES (?, ?, 'urban', ?, ?, 1000, 100, 60, 960)",
        )
        .bind(&oid)
        .bind(buyer)
        .bind(format!("NK-{tag}"))
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items \
                (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES (?, ?, ?, 'Puma sneakers', 1000, 1, 1000)",
        )
        .bind(format!("item-{tag}"))
        .bind(&oid)
        .bind(format!("p1-{}", tag.rsplit('-').next().unwrap()))
        .execute(pool)
        .await
        .unwrap();
        oid
    }

    #[tokio::test]
    async fn track_cookie_unique_bot_and_duplicate() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "ck").await;
        let st = state(pool);
        let link = make_link(&st, "u1-ck", Some("p1-ck")).await;

        let resp = track(&st, &link.code, "Mozilla/5.0", None).await;
        let cookies = set_cookies(&resp);
        assert!(cookies.contains("nook_aff_ref="), "{cookies}");
        assert!(cookies.contains("nook_aff_visitor="), "{cookies}");
        assert!(!cookies.contains("HttpOnly"), "JS-readable: {cookies}");
        assert!(cookies.contains("Max-Age=2592000"), "30 days: {cookies}");
        let visitor = cookies
            .lines()
            .find(|l| l.starts_with("nook_aff_visitor="))
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let refc = cookies
            .lines()
            .find(|l| l.starts_with("nook_aff_ref="))
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();

        // Same visitor again inside duplicate window: flagged, not counted.
        let resp = track(
            &st,
            &link.code,
            "Mozilla/5.0",
            Some(&format!("{visitor}; {refc}")),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::FOUND);
        // Bot: recorded flagged, never counted, no attribution cookie.
        let resp = track(&st, &link.code, "Googlebot/2.1", None).await;
        assert!(!set_cookies(&resp).contains("nook_aff_ref="));

        let (total, valid, bots, dups, uniques): (i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT COUNT(*), SUM(is_valid), SUM(is_bot), \
                        SUM(invalid_reason = 'duplicate'), SUM(is_unique) \
                 FROM affiliate_clicks",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!((total, valid, bots, dups, uniques), (3, 1, 1, 1, 1));
        let dash = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: Some(30) }),
            auth("u1-ck"),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(dash.clicks, 1);
        assert_eq!(dash.unique_visitors, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn attribution_last_then_first_click_and_events() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "at").await;
        let st = state(pool);
        let link1 = make_link(&st, "u1-at", Some("p1-at")).await;
        let link2 = make_link(&st, "u2-at", Some("p1-at")).await;

        // Default last_click: second affiliate wins.
        let cookie = "nook_aff_visitor=visitor-last";
        track(&st, &link1.code, "Mozilla/5.0", Some(cookie)).await;
        track(&st, &link2.code, "Mozilla/5.0", Some(cookie)).await;
        let winner: String = sqlx::query_scalar(
            "SELECT affiliate_id FROM affiliate_attributions \
             WHERE visitor_hash = ?",
        )
        .bind(visitor_hash("visitor-last"))
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(winner, "aff2-at");

        // Admin tries first_click: retired (P1 #5) — last tracked
        // click still wins, rival replaces, never perpetual.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('admin-at', 'admin-at@t.test', 'x', 'Admin', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let admin = AuthUser {
            user_id: "admin-at".into(),
            email: "a@t.test".into(),
            role: "admin".into(),
        };
        let _ = admin_put_settings(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({"attribution_model": "first_click"})),
        )
        .await
        .unwrap();
        let cookie = "nook_aff_visitor=visitor-first";
        // Distinct UA: same IP+UA fingerprint on the same link
        // inside 30s is duplicate-invalid by design.
        track(
            &st,
            &link1.code,
            "Mozilla/5.0 (visitor-first)",
            Some(cookie),
        )
        .await;
        track(
            &st,
            &link2.code,
            "Mozilla/5.0 (visitor-first)",
            Some(cookie),
        )
        .await;
        let winner: String = sqlx::query_scalar(
            "SELECT affiliate_id FROM affiliate_attributions \
             WHERE visitor_hash = ?",
        )
        .bind(visitor_hash("visitor-first"))
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(winner, "aff2-at");

        // Journey event via cookie + extra ref field; lifecycle kinds
        // from clients are rejected.
        let res = create_event(
            State(st.clone()),
            track_headers("Mozilla/5.0", Some(cookie)),
            None,
            Json(CreateEventBody {
                kind: "product_view".into(),
                product_id: Some("p1-at".into()),
                order_id: None,
                r#ref: Some(link1.code.clone()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.status(), StatusCode::CREATED);
        let err = create_event(
            State(st.clone()),
            track_headers("Mozilla/5.0", Some(cookie)),
            None,
            Json(CreateEventBody {
                kind: "delivered".into(),
                product_id: None,
                order_id: None,
                r#ref: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Non-admin cannot change settings.
        let err = admin_put_settings(
            State(st.clone()),
            auth("u1-at"),
            Json(serde_json::json!({"cookie_days": 1})),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn conversion_duplicate_self_purchase_and_cancel_reverse() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "cv").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET commission_rate = 10 WHERE id = 'aff1-cv'")
            .execute(&st.pool)
            .await
            .unwrap();
        let link = make_link(&st, "u1-cv", Some("p1-cv")).await;
        let cookie = "nook_aff_visitor=visitor-cv";
        let resp = track(&st, &link.code, "Mozilla/5.0", Some(cookie)).await;
        let refc = set_cookies(&resp)
            .lines()
            .find(|l| l.starts_with("nook_aff_ref="))
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let full_cookie = format!("{cookie}; {refc}");

        // Buyer u3: base = 1000 * 900/1000 = 900, 10% = 90 pending.
        let oid = seed_order(&st.pool, "one-cv", "u3-cv", "placed").await;
        attribute_checkout(
            &st.pool,
            "u3-cv",
            Some(&full_cookie),
            std::slice::from_ref(&oid),
        )
        .await
        .unwrap();
        // Replay: duplicate conversion prevention.
        attribute_checkout(
            &st.pool,
            "u3-cv",
            Some(&full_cookie),
            std::slice::from_ref(&oid),
        )
        .await
        .unwrap();
        let (conversions, commissions, amount, status): (i64, i64, i64, String) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM affiliate_conversions), \
                        (SELECT COUNT(*) FROM affiliate_commissions), \
                        (SELECT amount_taka FROM affiliate_commissions), \
                        (SELECT status FROM affiliate_commissions)",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!((conversions, commissions, amount), (1, 1, 90));
        assert_eq!(status, "pending");

        // Self-purchase by the affiliate: allowed, earns commission
        // like any order (CEO decision), flagged is_self_purchase.
        let oid2 = seed_order(&st.pool, "two-cv", "u1-cv", "placed").await;
        attribute_checkout(
            &st.pool,
            "u1-cv",
            Some(&full_cookie),
            std::slice::from_ref(&oid2),
        )
        .await
        .unwrap();
        let self_status: String =
            sqlx::query_scalar("SELECT status FROM affiliate_conversions WHERE order_id = ?")
                .bind(&oid2)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(self_status, "attributed");
        let commissions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_commissions")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(commissions, 2);

        // Cancel -> commission reversed + ledger reverse + event.
        sqlx::query("UPDATE orders SET status = 'cancelled' WHERE id = ?")
            .bind(&oid)
            .execute(&st.pool)
            .await
            .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        let (status, reverses, events): (String, i64, i64) = sqlx::query_as(
            "SELECT (SELECT status FROM affiliate_commissions WHERE order_id = ?), \
                    (SELECT COUNT(*) FROM affiliate_commission_ledger \
                      WHERE kind = 'reverse'), \
                    (SELECT COUNT(*) FROM affiliate_events \
                      WHERE kind = 'cancelled' AND order_id = ?)",
        )
        .bind(&oid)
        .bind(&oid)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(status, "reversed");
        assert_eq!((reverses, events), (1, 1));
        // Stored counters must not keep the reversed order/90 taka.
        let (orders, commissions): (i64, i64) =
            sqlx::query_as("SELECT orders, commissions FROM affiliates WHERE id = 'aff1-cv'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!((orders, commissions), (1, 90));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn delivered_approves_after_return_period_then_payout_paid() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "dl").await;
        let st = state(pool);
        // Global rule via admin API: 10%.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('admin-dl', 'admin-dl@t.test', 'x', 'Admin', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let admin = AuthUser {
            user_id: "admin-dl".into(),
            email: "a@t.test".into(),
            role: "admin".into(),
        };
        let _ = admin_create_rule(
            State(st.clone()),
            admin.clone(),
            Json(RuleBody {
                scope: "global".into(),
                scope_id: None,
                rate_percent: Some(10.0),
                status: None,
            }),
        )
        .await
        .unwrap();
        let link = make_link(&st, "u1-dl", Some("p1-dl")).await;
        let cookie = "nook_aff_visitor=visitor-dl";
        track(&st, &link.code, "Mozilla/5.0", Some(cookie)).await;
        let oid = seed_order(&st.pool, "one-dl", "u3-dl", "delivered").await;
        attribute_checkout(&st.pool, "u3-dl", Some(cookie), std::slice::from_ref(&oid))
            .await
            .unwrap();
        // Delivered 20 days ago > 15-day return period -> approved.
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, at) \
             VALUES ('h-dl', ?, 'delivered', datetime('now', '-20 days'))",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        let (status, kinds): (String, i64) = sqlx::query_as(
            "SELECT (SELECT status FROM affiliate_commissions), \
                    (SELECT COUNT(*) FROM affiliate_events WHERE order_id = ? \
                      AND kind IN ('delivered', 'payment_confirmed'))",
        )
        .bind(&oid)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(status, "approved");
        assert_eq!(kinds, 2);

        // Withdraw the 90, admin records manual payout as paid.
        seed_approved_kyc(&st.pool, "aff1-dl").await;
        let (_, res) = create_withdrawal(
            State(st.clone()),
            auth("u1-dl"),
            Json(CreateWithdrawalBody {
                amount_taka: 90,
                method_id: Some("pm1-dl".into()),
            }),
        )
        .await
        .unwrap();
        let wid = res.0.data.id;
        let err = admin_patch_withdrawal(
            State(st.clone()),
            Path(wid.clone()),
            auth("u1-dl"),
            Json(serde_json::json!({"status": "paid"})),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        let _ = admin_patch_withdrawal(
            State(st.clone()),
            Path(wid.clone()),
            admin,
            Json(serde_json::json!({"status": "paid"})),
        )
        .await
        .unwrap();
        let (commission, payout, ledger): (String, String, i64) = sqlx::query_as(
            "SELECT (SELECT status FROM affiliate_commissions), \
                        (SELECT status FROM affiliate_payouts), \
                        (SELECT COUNT(*) FROM affiliate_commission_ledger \
                          WHERE kind = 'payout')",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(commission, "paid");
        assert_eq!(payout, "paid");
        assert_eq!(ledger, 1);
        std::fs::remove_dir_all(&dir).ok();
    }
    #[tokio::test]
    async fn kyc_submit_review_and_min_withdrawal_setting() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "kyc").await;
        let st = state(pool);
        // Not submitted yet.
        let res = get_kyc(State(st.clone()), auth("u1-kyc")).await.unwrap();
        assert_eq!(res.0.data.status, "not_submitted");
        // Invalid NID rejected.
        let err = submit_kyc(
            State(st.clone()),
            auth("u1-kyc"),
            Json(SubmitKycBody {
                full_name: "Test Affiliate".into(),
                nid_number: "123".into(),
                phone: "01712345678".into(),
                payment_kind: "bkash".into(),
                payment_account: "01712345678".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Valid submit -> pending, masked NID.
        let res = submit_kyc(
            State(st.clone()),
            auth("u1-kyc"),
            Json(SubmitKycBody {
                full_name: "Test Affiliate".into(),
                nid_number: "1234567890123".into(),
                phone: "01712345678".into(),
                payment_kind: "bkash".into(),
                payment_account: "01712345678".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data.status, "pending");
        assert_eq!(res.0.data.nid_masked.as_deref(), Some("*********0123"));
        // Other affiliate cannot see it as theirs.
        let res = get_kyc(State(st.clone()), auth("u2-kyc")).await.unwrap();
        assert_eq!(res.0.data.status, "not_submitted");
        // Admin review: reject needs note, approve works.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('admin-kyc', 'admin-kyc@t.test', 'x', 'Admin', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let admin = AuthUser {
            user_id: "admin-kyc".into(),
            email: "a@t.test".into(),
            role: "admin".into(),
        };
        let err = admin_review_kyc(
            State(st.clone()),
            Path("aff1-kyc".into()),
            admin.clone(),
            Json(ReviewKycBody {
                status: "rejected".into(),
                review_note: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let res = admin_review_kyc(
            State(st.clone()),
            Path("aff1-kyc".into()),
            admin.clone(),
            Json(ReviewKycBody {
                status: "approved".into(),
                review_note: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["status"], "approved");
        // Minimum withdrawal is configurable, not invented: set 500,
        // a 100 request is refused, payments reports the setting.
        seed_commission(&st.pool, "aff1-kyc", None, None, 1000, "approved").await;
        let res = admin_put_settings(
            State(st.clone()),
            admin,
            Json(serde_json::json!({"min_withdrawal_taka": 500})),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data.min_withdrawal_taka, Some(500));
        let pay = payments(State(st.clone()), auth("u1-kyc")).await.unwrap();
        assert_eq!(pay.0.data.min_withdrawal_taka, Some(500));
        let err = create_withdrawal(
            State(st.clone()),
            auth("u1-kyc"),
            Json(CreateWithdrawalBody {
                amount_taka: 100,
                method_id: Some("pm1-kyc".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Pre-launch link verification (CEO 2026-12-12, payment and
    /// commission decisions excluded): code uniqueness, stored
    /// fields, lowercase code, UTM storage, expiry window, and a
    /// product deleted after link creation.
    #[tokio::test]
    async fn link_generation_and_tracking_prelaunch_e2e() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "e2e").await;
        let st = state(pool);

        // Generate many links: every code unique, stored fields exact.
        let mut codes = std::collections::HashSet::new();
        let mut first = None;
        for i in 0..10 {
            let (_, res) = create_link(
                State(st.clone()),
                auth("u1-e2e"),
                Json(CreateLinkBody {
                    product_id: Some("p1-e2e".into()),
                    store_id: None,
                    category_id: None,
                    label: Some(format!("promo {i}")),
                }),
            )
            .await
            .unwrap();
            assert!(codes.insert(res.0.data.code.clone()), "duplicate code");
            if first.is_none() {
                first = Some(res.0.data);
            }
        }
        let link = first.unwrap();
        let (aff, pid, label, status, clicks): (
            String,
            Option<String>,
            Option<String>,
            String,
            i64,
        ) = sqlx::query_as(
            "SELECT affiliate_id, product_id, label, status, clicks \
                 FROM affiliate_links WHERE id = ?",
        )
        .bind(&link.id)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(aff, "aff1-e2e");
        assert_eq!(pid.as_deref(), Some("p1-e2e"));
        assert_eq!(label.as_deref(), Some("promo 0"));
        assert_eq!((status.as_str(), clicks), ("active", 0));

        // Lowercase code still tracks; UTM stored on the click row.
        let resp = track(
            &st,
            &link.code.to_ascii_lowercase(),
            "Mozilla/5.0",
            Some("nook_aff_visitor=visitor-e2e"),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::FOUND);
        assert_eq!(
            resp.headers().get(header::LOCATION).unwrap(),
            "/commerce.html?view=product&id=p1-e2e"
        );
        let (utm, valid, unique): (Option<String>, i64, i64) = sqlx::query_as(
            "SELECT utm_source, is_valid, is_unique FROM affiliate_clicks \
             WHERE link_id = ?",
        )
        .bind(&link.id)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(utm.as_deref(), Some("fb"));
        assert_eq!((valid, unique), (1, 1));

        // Attribution live inside window, dead after expiry:
        // order from the cookie attributes, expired does not.
        let oid = seed_order(&st.pool, "one-e2e", "u3-e2e", "placed").await;
        attribute_checkout(
            &st.pool,
            "u3-e2e",
            Some("nook_aff_visitor=visitor-e2e"),
            std::slice::from_ref(&oid),
        )
        .await
        .unwrap();
        let conv: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_conversions WHERE order_id = ?")
                .bind(&oid)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(conv, 1, "order attributed from cookie");
        sqlx::query(
            "UPDATE affiliate_attributions \
             SET expires_at = datetime('now', '-1 day')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        // Also age the click past the window so ref fallback is dead.
        sqlx::query(
            "UPDATE affiliate_clicks \
             SET created_at = datetime('now', '-31 days')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let oid2 = seed_order(&st.pool, "two-e2e", "u3-e2e", "placed").await;
        attribute_checkout(
            &st.pool,
            "u3-e2e",
            Some("nook_aff_visitor=visitor-e2e"),
            std::slice::from_ref(&oid2),
        )
        .await
        .unwrap();
        let conv2: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_conversions WHERE order_id = ?")
                .bind(&oid2)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(conv2, 0, "expired attribution must not attribute");

        // Product deleted after link creation: home, no new click.
        sqlx::query("UPDATE products SET deleted = 1 WHERE id = 'p1-e2e'")
            .execute(&st.pool)
            .await
            .unwrap();
        let before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_clicks")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        let resp = track(&st, &link.code, "Mozilla/5.0", None).await;
        assert_eq!(resp.headers().get(header::LOCATION).unwrap(), "/");
        assert!(!set_cookies(&resp).contains("nook_aff_ref="));
        let after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_clicks")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(before, after, "dead product click never counted");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn bridge_not_enrolled_empty_states_and_admin_detail() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "br").await;
        let st = state(pool);
        // Not enrolled: dashboard/earnings/payments are empty states.
        let d = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: None }),
            auth("u3-br"),
        )
        .await
        .unwrap();
        assert!(!d.0.data.enrolled && d.0.data.clicks == 0);
        let e = earnings(
            State(st.clone()),
            Query(EarningsQuery {
                status: None,
                days: None,
            }),
            auth("u3-br"),
        )
        .await
        .unwrap();
        assert!(!e.0.data.enrolled && e.0.data.history.is_empty());
        let pay = payments(State(st.clone()), auth("u3-br")).await.unwrap();
        assert!(!pay.0.data.enrolled && pay.0.data.available_taka == 0);
        assert!(pay.0.data.is_demo);
        // Demo tiers/help load without a record, labeled demo.
        let tiers = commission_tiers(State(st.clone()), auth("u3-br"))
            .await
            .unwrap();
        assert_eq!(tiers.0.data["decided"], false);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn ranking_demo_settings_and_demo_connections() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "rank").await;
        let st = state(pool);
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('admin-rank', 'admin-rank@t.test', 'x', 'Admin', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let admin = AuthUser {
            user_id: "admin-rank".into(),
            email: "a@t.test".into(),
            role: "admin".into(),
        };
        // aff2 outsells aff1: rank 1 must be aff2.
        for (oid, aff, total) in [
            ("o-rank-1", "aff1-rank", 1000i64),
            ("o-rank-2", "aff2-rank", 5000i64),
        ] {
            sqlx::query(
                "INSERT INTO orders (id, user_id, order_number, status, total) \
                 VALUES (?, 'u3-rank', ?, 'delivered', ?)",
            )
            .bind(oid)
            .bind(format!("NK-{oid}"))
            .bind(total)
            .execute(&st.pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO affiliate_conversions \
                    (id, order_id, affiliate_id, order_total_taka, status) \
                 VALUES (?, ?, ?, ?, 'attributed')",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(oid)
            .bind(aff)
            .bind(total)
            .execute(&st.pool)
            .await
            .unwrap();
        }
        seed_commission(&st.pool, "aff2-rank", None, None, 250, "approved").await;
        let res = admin_affiliate_ranking(State(st.clone()), admin.clone())
            .await
            .unwrap();
        let items = res.0.data["items"].as_array().unwrap();
        assert_eq!(items[0]["rank"], 1);
        assert_eq!(items[0]["id"], "aff2-rank");
        assert_eq!(items[0]["sales_taka"], 5000);
        assert_eq!(items[0]["earnings_taka"], 250);
        assert_eq!(res.0.data["totals"]["sales_taka"], 6000);
        assert_eq!(res.0.data["champion_bonus_decided"], false);
        // Non-admin refused.
        assert!(admin_affiliate_ranking(State(st.clone()), auth("u1-rank"))
            .await
            .is_err());
        // Demo settings: defaults labeled demo, editable, real
        // minimum stays undecided (None).
        let res = admin_put_settings(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({
                "demo_min_withdrawal_taka": 700,
                "demo_payout_method": "nagad"
            })),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data.demo_min_withdrawal_taka, 700);
        assert_eq!(res.0.data.demo_payout_method, "nagad");
        assert!(res.0.data.is_demo);
        assert_eq!(res.0.data.min_withdrawal_taka, None);
        // Demo connections: five providers, none connected, secret
        // fields rejected, non-secret config saves honestly.
        let res = admin_demo_connections(State(st.clone()), admin.clone())
            .await
            .unwrap();
        let items = res.0.data["items"].as_array().unwrap();
        assert_eq!(items.len(), 5);
        assert!(items
            .iter()
            .all(|i| i["connected"] == false && i["status"] == "not_connected_demo"));
        let err = admin_put_demo_connection(
            State(st.clone()),
            Path("bkash".into()),
            admin.clone(),
            Json(serde_json::json!({"api_key": "should-not-store"})),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        let res = admin_put_demo_connection(
            State(st.clone()),
            Path("bkash".into()),
            admin,
            Json(serde_json::json!({"merchant_id": "DEMO-MERCHANT"})),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["connected"], false);
        std::fs::remove_dir_all(&dir).ok();
    }
    #[tokio::test]
    async fn withdrawal_gate_and_cancelled_commission_not_withdrawable() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "gt").await;
        // Fixture seeds approved KYC; this test starts without it.
        sqlx::query("DELETE FROM affiliate_kyc WHERE affiliate_id = 'aff1-gt'")
            .execute(&pool)
            .await
            .unwrap();
        let st = state(pool);
        seed_commission(&st.pool, "aff1-gt", None, None, 1000, "approved").await;
        let withdraw = |amount: i64| {
            create_withdrawal(
                State(st.clone()),
                auth("u1-gt"),
                Json(CreateWithdrawalBody {
                    amount_taka: amount,
                    method_id: Some("pm1-gt".into()),
                }),
            )
        };
        // No KYC / no destination: blocked.
        let err = withdraw(100).await.unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Approved KYC but suspended affiliate: blocked.
        seed_approved_kyc(&st.pool, "aff1-gt").await;
        sqlx::query("UPDATE affiliates SET status = 'suspended' WHERE id = 'aff1-gt'")
            .execute(&st.pool)
            .await
            .unwrap();
        let err = withdraw(100).await.unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        sqlx::query("UPDATE affiliates SET status = 'approved' WHERE id = 'aff1-gt'")
            .execute(&st.pool)
            .await
            .unwrap();
        // Approved commission on an order that then cancels: the
        // withdrawal request re-syncs and cannot draw on it.
        let oid = seed_order(&st.pool, "one-gt", "u3-gt", "placed").await;
        sqlx::query(
            "INSERT INTO affiliate_conversions \
                (id, order_id, affiliate_id, order_total_taka, status) \
             VALUES ('conv-gt', ?, 'aff1-gt', 960, 'attributed')",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, order_id, amount_taka, status, conversion_id) \
             VALUES ('com-gt', 'aff1-gt', ?, 500, 'approved', 'conv-gt')",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE orders SET status = 'cancelled' WHERE id = ?")
            .bind(&oid)
            .execute(&st.pool)
            .await
            .unwrap();
        let err = withdraw(1400).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let status: String =
            sqlx::query_scalar("SELECT status FROM affiliate_commissions WHERE id = 'com-gt'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(status, "reversed");
        // The still-valid 1000 withdraws fine.
        let (_, res) = withdraw(1000).await.unwrap();
        assert_eq!(res.0.data.status, "pending");
        // Admin sees the full destination; affiliate payments do not.
        let admin = seed_admin(&st.pool, "gt").await;
        let list = admin_list_withdrawals(State(st.clone()), admin)
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(
            list["withdrawals"][0]["destination_full"],
            "bkash 01712345678"
        );
        assert_eq!(
            list["withdrawals"][0]["payout_destination"]["account"],
            "01712345678"
        );
        let pay = payments(State(st.clone()), auth("u1-gt"))
            .await
            .unwrap()
            .0
            .data;
        let pay_json = serde_json::to_value(&pay).unwrap().to_string();
        assert!(!pay_json.contains("01712345678"), "{pay_json}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn admin_paid_rechecks_balance_after_cancel() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "pr").await;
        let st = state(pool);
        seed_approved_kyc(&st.pool, "aff1-pr").await;
        let admin = seed_admin(&st.pool, "pr").await;
        let oid = seed_order(&st.pool, "one-pr", "u3-pr", "placed").await;
        sqlx::query(
            "INSERT INTO affiliate_conversions \
                (id, order_id, affiliate_id, order_total_taka, status) \
             VALUES ('conv-pr', ?, 'aff1-pr', 960, 'attributed')",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, order_id, amount_taka, status, conversion_id) \
             VALUES ('com-pr', 'aff1-pr', ?, 500, 'approved', 'conv-pr')",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        let (_, res) = create_withdrawal(
            State(st.clone()),
            auth("u1-pr"),
            Json(CreateWithdrawalBody {
                amount_taka: 500,
                method_id: Some("pm1-pr".into()),
            }),
        )
        .await
        .unwrap();
        let wid = res.0.data.id;
        // Order cancels after the request: approve and paid both
        // re-sync + re-check and refuse; reject clears the queue.
        sqlx::query("UPDATE orders SET status = 'cancelled' WHERE id = ?")
            .bind(&oid)
            .execute(&st.pool)
            .await
            .unwrap();
        for to in ["approved", "paid"] {
            let err = admin_patch_withdrawal(
                State(st.clone()),
                Path(wid.clone()),
                admin.clone(),
                Json(serde_json::json!({ "status": to })),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::Conflict(_)), "{to}: {err:?}");
        }
        let status: String =
            sqlx::query_scalar("SELECT status FROM affiliate_withdrawals WHERE id = ?")
                .bind(&wid)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(status, "pending");
        let _ = admin_patch_withdrawal(
            State(st.clone()),
            Path(wid),
            admin.clone(),
            Json(serde_json::json!({ "status": "rejected", "reason": "order cancelled" })),
        )
        .await
        .unwrap();
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log \
             WHERE action = 'affiliate_withdrawal.rejected'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(audits, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn partial_refund_reverses_proportionally_and_remainder_matures() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "rf").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET commission_rate = 10 WHERE id = 'aff1-rf'")
            .execute(&st.pool)
            .await
            .unwrap();
        let link = make_link(&st, "u1-rf", Some("p1-rf")).await;
        let cookie = "nook_aff_visitor=visitor-rf";
        track(&st, &link.code, "Mozilla/5.0", Some(cookie)).await;
        // Goods = 1000 - 100 discount = 900; commission 10% = 90.
        let oid = seed_order(&st.pool, "one-rf", "u3-rf", "delivered").await;
        attribute_checkout(&st.pool, "u3-rf", Some(cookie), std::slice::from_ref(&oid))
            .await
            .unwrap();
        let amount: i64 = sqlx::query_scalar("SELECT amount_taka FROM affiliate_commissions")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(amount, 90);
        // Refund half the goods: only half the commission reverses.
        sqlx::query("UPDATE orders SET refund_total = 450 WHERE id = ?")
            .bind(&oid)
            .execute(&st.pool)
            .await
            .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        let (live, live_status, reversed, rows): (i64, String, i64, i64) = sqlx::query_as(
            "SELECT (SELECT amount_taka FROM affiliate_commissions \
                      WHERE status <> 'reversed'), \
                    (SELECT status FROM affiliate_commissions \
                      WHERE status <> 'reversed'), \
                    (SELECT COALESCE(SUM(amount_taka), 0) \
                       FROM affiliate_commissions WHERE status = 'reversed'), \
                    (SELECT COUNT(*) FROM affiliate_commissions)",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!((live, reversed, rows), (45, 45, 2));
        assert_eq!(live_status, "pending");
        // Larger refund (75% of goods): cumulative reversal 68.
        sqlx::query("UPDATE orders SET refund_total = 675 WHERE id = ?")
            .bind(&oid)
            .execute(&st.pool)
            .await
            .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        let (live, reversed): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT amount_taka FROM affiliate_commissions \
                      WHERE status <> 'reversed'), \
                    (SELECT COALESCE(SUM(amount_taka), 0) \
                       FROM affiliate_commissions WHERE status = 'reversed')",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!((live, reversed), (22, 68));
        // Remainder matures to approved after the return period.
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, at) \
             VALUES ('h-rf', ?, 'delivered', datetime('now', '-20 days'))",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        let status: String = sqlx::query_scalar(
            "SELECT status FROM affiliate_commissions WHERE status <> 'reversed'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(status, "approved");
        let conv: String =
            sqlx::query_scalar("SELECT status FROM affiliate_conversions WHERE order_id = ?")
                .bind(&oid)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_ne!(conv, "reversed", "partial refund keeps conversion alive");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn suspended_affiliate_earns_no_attribution_and_admin_mutations_audited() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "su").await;
        let st = state(pool);
        let link = make_link(&st, "u1-su", Some("p1-su")).await;
        sqlx::query("UPDATE affiliates SET status = 'suspended' WHERE id = 'aff1-su'")
            .execute(&st.pool)
            .await
            .unwrap();
        let resp = track(
            &st,
            &link.code,
            "Mozilla/5.0",
            Some("nook_aff_visitor=visitor-su"),
        )
        .await;
        assert_eq!(resp.status(), StatusCode::FOUND);
        assert!(!set_cookies(&resp).contains("nook_aff_ref="));
        let clicks: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_clicks")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(clicks, 0);
        let oid = seed_order(&st.pool, "one-su", "u3-su", "placed").await;
        attribute_checkout(
            &st.pool,
            "u3-su",
            Some("nook_aff_visitor=visitor-su"),
            std::slice::from_ref(&oid),
        )
        .await
        .unwrap();
        let conversions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_conversions")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(conversions, 0);
        // Every affiliate admin mutation writes admin_audit_log.
        let admin = seed_admin(&st.pool, "su").await;
        seed_approved_kyc(&st.pool, "aff1-su").await;
        let _ = admin_patch_affiliate(
            State(st.clone()),
            Path("aff1-su".into()),
            admin.clone(),
            Json(serde_json::json!({ "status": "approved" })),
        )
        .await
        .unwrap();
        let _ = admin_put_settings(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({ "cookie_days": 30 })),
        )
        .await
        .unwrap();
        let _ = admin_create_rule(
            State(st.clone()),
            admin.clone(),
            Json(RuleBody {
                scope: "global".into(),
                scope_id: None,
                rate_percent: Some(5.0),
                status: None,
            }),
        )
        .await
        .unwrap();
        let _ = admin_review_kyc(
            State(st.clone()),
            Path("aff1-su".into()),
            admin.clone(),
            Json(ReviewKycBody {
                status: "approved".into(),
                review_note: None,
            }),
        )
        .await
        .unwrap();
        let _ = admin_create_campaign(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({ "name": "Eid", "status": "draft" })),
        )
        .await
        .unwrap();
        let _ = admin_put_demo_connection(
            State(st.clone()),
            Path("bkash".into()),
            admin,
            Json(serde_json::json!({ "merchant_id": "DEMO" })),
        )
        .await
        .unwrap();
        let actions: Vec<String> =
            sqlx::query_scalar("SELECT action FROM admin_audit_log ORDER BY rowid")
                .fetch_all(&st.pool)
                .await
                .unwrap();
        for expected in [
            "affiliate.updated",
            "affiliate_settings.updated",
            "affiliate_commission_rule.created",
            "affiliate_kyc.reviewed",
            "affiliate_campaign.created",
            "affiliate_demo_connection.updated",
        ] {
            assert!(
                actions.iter().any(|a| a == expected),
                "{expected} in {actions:?}"
            );
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn ref_landing_persists_attribution_and_checkout_earns() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "rf2").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET commission_rate = 10 WHERE id = 'aff1-rf2'")
            .execute(&st.pool)
            .await
            .unwrap();
        let link = make_link(&st, "u1-rf2", Some("p1-rf2")).await;
        // Bare ?ref=<code> landing (P1 #4 cookie stuffing): no
        // cookies minted, no attribution row, no earning.
        let resp = create_event(
            State(st.clone()),
            track_headers("Mozilla/5.0", None),
            None,
            Json(CreateEventBody {
                kind: "product_view".into(),
                product_id: Some("p1-rf2".into()),
                order_id: None,
                r#ref: Some(link.code.clone()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(resp.status(), StatusCode::CREATED);
        assert_eq!(set_cookies(&resp), "");
        let attributions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_attributions")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(attributions, 0);
        // A real tracked click sets cookies + server attribution.
        let resp = track(&st, &link.code, "Mozilla/5.0", None).await;
        let cookies = set_cookies(&resp);
        assert!(cookies.contains("nook_aff_visitor="), "{cookies}");
        assert!(cookies.contains("nook_aff_ref="), "{cookies}");
        let cookie_header = cookies
            .lines()
            .map(|l| l.split(';').next().unwrap())
            .collect::<Vec<_>>()
            .join("; ");
        let attributed_to: String =
            sqlx::query_scalar("SELECT affiliate_id FROM affiliate_attributions")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(attributed_to, "aff1-rf2");
        // Cookie-only checkout hook now earns (base 900, 10% = 90).
        let oid = seed_order(&st.pool, "one-rf2", "u3-rf2", "placed").await;
        attribute_checkout(&st.pool, "u3-rf2", Some(&cookie_header), &[oid])
            .await
            .unwrap();
        let amount: i64 = sqlx::query_scalar(
            "SELECT amount_taka FROM affiliate_commissions WHERE affiliate_id = 'aff1-rf2'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(amount, 90);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn creatives_hide_draft_and_csv_escapes_formulas() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "cr2").await;
        let st = state(pool);
        // Draft product p2-cr2 must not leak name/price via creatives.
        let err = creatives(
            State(st.clone()),
            Query(CreativesQuery {
                product_id: Some("p2-cr2".into()),
            }),
            auth("u1-cr2"),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)), "{err:?}");
        // Active product still works.
        let ok = creatives(
            State(st.clone()),
            Query(CreativesQuery {
                product_id: Some("p1-cr2".into()),
            }),
            auth("u1-cr2"),
        )
        .await
        .unwrap();
        assert_eq!(ok.0.data["product_name"], "Puma sneakers");
        // CSV: formula-leading product name is quote-prefixed.
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, order_ref, product_name, amount_taka, status) \
             VALUES ('cm-cr2', 'aff1-cr2', '=2+5', '@SUM(A1:A9)', 10, 'pending')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let resp = export_earnings_csv(State(st.clone()), auth("u1-cr2"))
            .await
            .unwrap();
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let csv = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(csv.contains("\"'=2+5\""), "{csv}");
        assert!(csv.contains("\"'@SUM(A1:A9)\""), "{csv}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn referral_claim_case_insensitive_and_no_false_success() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "rc2").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET referral_code = 'NK-REF-ABC123' WHERE id = 'aff1-rc2'")
            .execute(&st.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE affiliates SET referral_code = 'NK-REF-XYZ789' WHERE id = 'aff2-rc2'")
            .execute(&st.pool)
            .await
            .unwrap();
        // Lowercased invite code resolves.
        let out = claim_referral(
            State(st.clone()),
            auth("u2-rc2"),
            Json(ClaimReferralBody {
                code: "nk-ref-abc123".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["claimed"], true);
        // Re-claim same code: idempotent success.
        let out = claim_referral(
            State(st.clone()),
            auth("u2-rc2"),
            Json(ClaimReferralBody {
                code: "NK-REF-ABC123".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(out.0.data["claimed"], true);
        // A different referrer afterwards: conflict, not claimed:true.
        // (aff2's own code would be self-referral, so claim as u1
        // first via a third code path: u1 claims aff2, then tries aff1's
        // code is self — instead verify u2 cannot switch to a new
        // referrer by adding one.)
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('u9-rc2', 'u9-rc2@t.test', 'x', 'Test', 'buyer')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status, referral_code) \
             VALUES ('aff9-rc2', 'u9-rc2', 'Aff', 'a@t.test', 'Influencer', 'NK-AF-NINE', 'approved', 'NK-REF-NINE99')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let err = claim_referral(
            State(st.clone()),
            auth("u2-rc2"),
            Json(ClaimReferralBody {
                code: "NK-REF-NINE99".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn approval_and_kyc_gate_earning_and_withdrawal() {
        // CEO 2026-12-14: dashboard opens at signup, but earning and
        // withdrawal need account approval AND approved KYC.
        assert!(!earning_ready("pending", "approved"));
        assert!(!earning_ready("approved", "not_submitted"));
        assert!(!earning_ready("approved", "pending"));
        assert!(!earning_ready("suspended", "approved"));
        assert!(earning_ready("approved", "approved"));

        let (pool, dir) = test_pool().await;
        fixture(&pool, "gate").await;
        let st = state(pool);
        seed_commission(&st.pool, "aff1-gate", None, None, 1000, "approved").await;

        // Pending account: withdrawal refused even with balance.
        sqlx::query("UPDATE affiliates SET status = 'pending' WHERE id = 'aff1-gate'")
            .execute(&st.pool)
            .await
            .unwrap();
        let err = create_withdrawal(
            State(st.clone()),
            auth("u1-gate"),
            Json(CreateWithdrawalBody {
                amount_taka: 500,
                method_id: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let dash = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: None }),
            auth("u1-gate"),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(!dash.can_earn);
        assert_eq!(dash.affiliate_status.as_deref(), Some("pending"));

        // Approved account, KYC back to pending: still refused.
        sqlx::query("UPDATE affiliates SET status = 'approved' WHERE id = 'aff1-gate'")
            .execute(&st.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE affiliate_kyc SET status = 'pending' WHERE affiliate_id = 'aff1-gate'")
            .execute(&st.pool)
            .await
            .unwrap();
        let err = create_withdrawal(
            State(st.clone()),
            auth("u1-gate"),
            Json(CreateWithdrawalBody {
                amount_taka: 500,
                method_id: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        let pay = payments(State(st.clone()), auth("u1-gate"))
            .await
            .unwrap()
            .0
            .data;
        assert!(!pay.can_withdraw);
        assert_eq!(pay.kyc_status.as_deref(), Some("pending"));

        // Both approved: withdrawal request goes through.
        sqlx::query(
            "UPDATE affiliate_kyc SET status = 'approved' WHERE affiliate_id = 'aff1-gate'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let (code, _) = create_withdrawal(
            State(st.clone()),
            auth("u1-gate"),
            Json(CreateWithdrawalBody {
                amount_taka: 500,
                method_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn admin_bulk_approve_campaigns_and_report_range() {
        // CEO 2026-12-14: bulk approve, campaign admin, report dates.
        let (pool, dir) = test_pool().await;
        fixture(&pool, "bulk").await;
        let st = state(pool);
        let admin = AuthUser {
            user_id: "admin-bulk".into(),
            email: "a@t.test".into(),
            role: "admin".into(),
        };
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('admin-bulk', 'a@t.test', 'x', 'Admin', 'admin')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE affiliates SET status = 'pending' WHERE id = 'aff1-bulk'")
            .execute(&st.pool)
            .await
            .unwrap();
        let res = admin_bulk_approve_affiliates(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({ "ids": ["aff1-bulk", "aff2-bulk", "missing"] })),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(res["approved_count"], 1);
        assert_eq!(res["skipped"].as_array().unwrap().len(), 2);

        let (_, created) = admin_create_campaign(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({ "name": "Eid bonus", "status": "draft" })),
        )
        .await
        .unwrap();
        let cid = created.0.data["id"].as_str().unwrap().to_string();
        let list = admin_list_campaigns(State(st.clone()), admin.clone())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(list["campaigns"].as_array().unwrap().len(), 1);
        assert_eq!(list["campaigns"][0]["bonus_decided"], false);
        let patched = admin_patch_campaign(
            State(st.clone()),
            Path(cid),
            admin.clone(),
            Json(serde_json::json!({ "status": "active" })),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(patched["status"], "active");

        seed_commission(&st.pool, "aff1-bulk", None, None, 700, "approved").await;
        let q = |from: Option<&str>, to: Option<&str>| AdminAffiliateListQuery {
            q: Some("aff1-bulk".into()),
            status: None,
            from: from.map(str::to_string),
            to: to.map(str::to_string),
            page: 1,
            per_page: 20,
        };
        let today = admin_list_affiliates(
            State(st.clone()),
            admin.clone(),
            Query(q(Some("2000-01-01"), Some("2999-01-01"))),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(today["items"][0]["commissions_taka"], 700);
        let past = admin_list_affiliates(
            State(st.clone()),
            admin.clone(),
            Query(q(Some("2000-01-01"), Some("2000-01-02"))),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(past["items"][0]["commissions_taka"], 0);
        assert!(admin_list_affiliates(
            State(st.clone()),
            admin,
            Query(q(Some("14-12-2026"), None)),
        )
        .await
        .is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn category_rule_campaign_bonus_and_new_sections() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "new10").await;
        let st = state(pool);
        // Category rule beats global, product rule beats category.
        for (id, scope, scope_id, rate) in [
            ("r-global", "global", None, 2.0),
            ("r-cat", "category", Some("footwear"), 5.0),
            ("r-prod", "product", Some("p1-new10"), 9.0),
        ] {
            sqlx::query(
                "INSERT INTO affiliate_commission_rules (id, scope, scope_id, rate_percent, status) \
                 VALUES (?, ?, ?, ?, 'active')",
            )
            .bind(id)
            .bind(scope)
            .bind(scope_id)
            .bind(rate)
            .execute(&st.pool)
            .await
            .unwrap();
        }
        assert_eq!(
            resolve_rate(
                &st.pool,
                Some("p1-new10"),
                Some("footwear"),
                Some("urban"),
                None
            )
            .await
            .unwrap(),
            Some(9.0)
        );
        assert_eq!(
            resolve_rate(
                &st.pool,
                Some("other"),
                Some("footwear"),
                Some("urban"),
                None
            )
            .await
            .unwrap(),
            Some(5.0)
        );
        // Store + category links create and carry their target.
        let (_, link) = create_link(
            State(st.clone()),
            auth("u1-new10"),
            Json(CreateLinkBody {
                product_id: None,
                store_id: Some("urban".into()),
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(link.0.data.store_id.as_deref(), Some("urban"));
        let (_, link) = create_link(
            State(st.clone()),
            auth("u1-new10"),
            Json(CreateLinkBody {
                product_id: None,
                store_id: None,
                category_id: Some("footwear".into()),
                label: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(link.0.data.category_id.as_deref(), Some("footwear"));
        // Campaign join + decided bonus is found; undecided adds none.
        sqlx::query(
            "INSERT INTO affiliate_campaigns (id, name, bonus_percent, status) \
             VALUES ('camp1', 'Eid bonus', 3.0, 'active'), \
                    ('camp2', 'Demo bonus', NULL, 'active')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        assert!(active_joined_campaign(&st.pool, "aff1-new10")
            .await
            .unwrap()
            .is_none());
        let joined = join_campaign(State(st.clone()), Path("camp1".into()), auth("u1-new10"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(joined["joined"], true);
        assert_eq!(joined["bonus_decided"], true);
        let active = active_joined_campaign(&st.pool, "aff1-new10")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(active, ("camp1".to_string(), 3.0));
        // New read sections respond with real shapes.
        let orders = affiliate_orders(State(st.clone()), auth("u1-new10"))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(orders["enrolled"], true);
        let analytics =
            affiliate_analytics(State(st.clone()), auth("u1-new10"), Query(HashMap::new()))
                .await
                .unwrap()
                .0
                .data;
        assert_eq!(analytics["days"], 30);
        let board =
            affiliate_leaderboard(State(st.clone()), auth("u1-new10"), Query(HashMap::new()))
                .await
                .unwrap()
                .0
                .data;
        assert_eq!(board["period"], "monthly");
        let admin = AuthUser {
            user_id: "admin-new10".into(),
            email: "a@t.test".into(),
            role: "admin".into(),
        };
        let overview = admin_affiliate_overview(State(st.clone()), admin.clone())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(overview["total_affiliates"], 2);
        let wallets = admin_affiliate_wallets(State(st.clone()), admin.clone())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(wallets["payouts_live"], false);
        let fraud = admin_affiliate_fraud_signals(State(st.clone()), admin)
            .await
            .unwrap()
            .0
            .data;
        assert!(fraud["signals"].is_array());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn program_off_blocks_earning_not_reads_or_approved_balance() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "poff").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET commission_rate = 10, name = 'Rahim Uddin' WHERE id = 'aff1-poff'")
            .execute(&st.pool)
            .await
            .unwrap();
        let link = make_link(&st, "u1-poff", Some("p1-poff")).await;
        sqlx::query(
            "INSERT INTO affiliate_campaigns (id, name, bonus_percent, status) \
             VALUES ('camp-poff', 'Eid', 3.0, 'active')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        seed_commission(&st.pool, "aff1-poff", None, None, 1000, "approved").await;

        // Switch the program off.
        sqlx::query("UPDATE affiliate_program_controls SET enabled = 0 WHERE id = 1")
            .execute(&st.pool)
            .await
            .unwrap();
        assert!(!program_controls(&st.pool).await.unwrap().enabled);

        // New link + campaign join blocked with a clear 403.
        let err = create_link(
            State(st.clone()),
            auth("u1-poff"),
            Json(CreateLinkBody {
                product_id: Some("p1-poff".into()),
                store_id: None,
                category_id: None,
                label: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        assert!(err.message().contains("paused"), "{}", err.message());
        let err = join_campaign(State(st.clone()), Path("camp-poff".into()), auth("u1-poff"))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");

        // Commission creation blocked: conversion recorded, no new
        // commission row even with rate + approved KYC.
        let cookie = "nook_aff_visitor=visitor-poff";
        let resp = track(&st, &link.code, "Mozilla/5.0", Some(cookie)).await;
        let refc = set_cookies(&resp)
            .lines()
            .find(|l| l.starts_with("nook_aff_ref="))
            .unwrap()
            .split(';')
            .next()
            .unwrap()
            .to_string();
        let oid = seed_order(&st.pool, "one-poff", "u3-poff", "placed").await;
        attribute_checkout(
            &st.pool,
            "u3-poff",
            Some(&format!("{cookie}; {refc}")),
            std::slice::from_ref(&oid),
        )
        .await
        .unwrap();
        let (conversions, commissions): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM affiliate_conversions), \
                    (SELECT COUNT(*) FROM affiliate_commissions \
                      WHERE affiliate_id = 'aff1-poff')",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(conversions, 1, "sale still recorded honestly");
        assert_eq!(commissions, 1, "only the pre-existing approved row");

        // Reads still work and the already-approved balance can
        // still be withdrawn (money is not trapped by the pause).
        let dash = dashboard(
            State(st.clone()),
            Query(DashboardQuery { days: None }),
            auth("u1-poff"),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(dash.earnings.approved_taka, 1000);
        let (_, withdrawal) = create_withdrawal(
            State(st.clone()),
            auth("u1-poff"),
            Json(CreateWithdrawalBody {
                amount_taka: 500,
                method_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(withdrawal.0.data.status, "pending");

        // Back on: link creation works again (nothing removed).
        sqlx::query("UPDATE affiliate_program_controls SET enabled = 1 WHERE id = 1")
            .execute(&st.pool)
            .await
            .unwrap();
        let _ = make_link(&st, "u1-poff", Some("p1-poff")).await;
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn public_leaderboard_masks_names_and_hides_earnings() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "pub").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET name = 'Rahim Uddin' WHERE id = 'aff1-pub'")
            .execute(&st.pool)
            .await
            .unwrap();
        // Pending affiliate with bigger sales must not appear.
        sqlx::query(
            "UPDATE affiliates SET name = 'Secret Person', status = 'pending' \
             WHERE id = 'aff2-pub'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        for (id, aff, buyer, total, days) in [
            ("ord-pub1", "aff1-pub", "u3-pub", 2000, 0),
            ("ord-pub2", "aff1-pub", "u3-pub", 500, 40),
            ("ord-pub3", "aff2-pub", "u3-pub", 99999, 0),
        ] {
            sqlx::query(
                "INSERT INTO orders (id, user_id, store_id, order_number, status, \
                    subtotal, discount_total, shipping_fee, total) \
                 VALUES (?, ?, 'urban', ?, 'delivered', ?, 0, 0, ?)",
            )
            .bind(id)
            .bind(buyer)
            .bind(format!("NK-{id}"))
            .bind(total)
            .bind(total)
            .execute(&st.pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO affiliate_conversions \
                    (id, order_id, affiliate_id, order_total_taka, status, created_at) \
                 VALUES (?, ?, ?, ?, 'attributed', datetime('now', ?))",
            )
            .bind(format!("cv-{id}"))
            .bind(id)
            .bind(aff)
            .bind(total)
            .bind(format!("-{days} days"))
            .execute(&st.pool)
            .await
            .unwrap();
        }
        let week = public_affiliate_leaderboard(
            State(st.clone()),
            Query(HashMap::from([("period".into(), "week".into())])),
        )
        .await
        .unwrap()
        .0
        .data;
        let rows = week["leaderboard"].as_array().unwrap();
        assert_eq!(rows.len(), 1, "pending affiliate excluded: {week}");
        assert_eq!(rows[0]["display_name"], "Rahim ***");
        assert_eq!(rows[0]["orders"], 1);
        assert_eq!(rows[0]["sales_taka"], 2000);
        let text = week.to_string();
        for leak in ["Uddin", "Secret", "commission", "email", "code", "clicks"] {
            assert!(!text.contains(leak), "leaked {leak}: {text}");
        }
        let all = public_affiliate_leaderboard(
            State(st.clone()),
            Query(HashMap::from([("period".into(), "all".into())])),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(all["leaderboard"][0]["orders"], 2);
        assert_eq!(all["leaderboard"][0]["sales_taka"], 2500);
        let err = public_affiliate_leaderboard(
            State(st.clone()),
            Query(HashMap::from([("period".into(), "year".into())])),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn ab_test_compares_sub_id_variants_own_link_only() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "ab").await;
        let st = state(pool);
        // Two variants of the same product link, different sub_id.
        for (id, code, sub) in [
            ("link-ab-a", "NK-AF-ABAAAA", "fb-post"),
            ("link-ab-b", "NK-AF-ABBBBB", "yt-video"),
        ] {
            sqlx::query(
                "INSERT INTO affiliate_links \
                    (id, affiliate_id, product_id, code, label, sub_id) \
                 VALUES (?, 'aff1-ab', 'p1-ab', ?, ?, ?)",
            )
            .bind(id)
            .bind(code)
            .bind(sub)
            .bind(sub)
            .execute(&st.pool)
            .await
            .unwrap();
        }
        for (link, clicks) in [("link-ab-a", 4), ("link-ab-b", 2)] {
            for _ in 0..clicks {
                sqlx::query(
                    "INSERT INTO affiliate_clicks (id, link_id, affiliate_id, product_id) \
                     VALUES (?, ?, 'aff1-ab', 'p1-ab')",
                )
                .bind(Uuid::new_v4().to_string())
                .bind(link)
                .execute(&st.pool)
                .await
                .unwrap();
            }
        }
        let oid = seed_order(&st.pool, "one-ab", "u3-ab", "placed").await;
        sqlx::query(
            "INSERT INTO affiliate_conversions \
                (id, order_id, affiliate_id, link_id, order_total_taka, status) \
             VALUES ('cv-ab', ?, 'aff1-ab', 'link-ab-b', 960, 'attributed')",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        let out = affiliate_ab_test(
            State(st.clone()),
            auth("u1-ab"),
            Query(HashMap::from([("link_id".into(), "link-ab-a".into())])),
        )
        .await
        .unwrap()
        .0
        .data;
        let variants = out["variants"].as_array().unwrap();
        assert_eq!(variants.len(), 2, "{out}");
        let fb = variants.iter().find(|v| v["sub_id"] == "fb-post").unwrap();
        let yt = variants.iter().find(|v| v["sub_id"] == "yt-video").unwrap();
        assert_eq!(fb["clicks"], 4);
        assert_eq!(fb["orders"], 0);
        assert_eq!(fb["is_base_variant"], true);
        assert_eq!(yt["clicks"], 2);
        assert_eq!(yt["orders"], 1);
        assert_eq!(yt["sales_taka"], 960);
        assert_eq!(yt["conversion_rate"], 50.0);
        // Another affiliate's link is a 404, missing param a 400.
        let err = affiliate_ab_test(
            State(st.clone()),
            auth("u2-ab"),
            Query(HashMap::from([("link_id".into(), "link-ab-a".into())])),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let err = affiliate_ab_test(State(st.clone()), auth("u1-ab"), Query(HashMap::new()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn payout_receipt_own_only_masked_with_year_summary() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "rcpt").await;
        let st = state(pool);
        seed_commission(&st.pool, "aff1-rcpt", None, None, 1000, "approved").await;
        let (_, withdrawal) = create_withdrawal(
            State(st.clone()),
            auth("u1-rcpt"),
            Json(CreateWithdrawalBody {
                amount_taka: 700,
                method_id: None,
            }),
        )
        .await
        .unwrap();
        let withdrawal_id = withdrawal.0.data.id.clone();
        sqlx::query(
            "UPDATE affiliate_payouts SET status = 'paid', \
             processed_at = datetime('now') WHERE withdrawal_id = ?",
        )
        .bind(&withdrawal_id)
        .execute(&st.pool)
        .await
        .unwrap();
        // Receipt by withdrawal id and by payout id both resolve.
        for key in [withdrawal_id.clone()] {
            let out = affiliate_payout_receipt(State(st.clone()), auth("u1-rcpt"), Path(key))
                .await
                .unwrap()
                .0
                .data;
            assert_eq!(out["receipt"]["amount_taka"], 700);
            assert_eq!(out["receipt"]["status"], "paid");
            assert_eq!(out["receipt"]["payouts_live"], false);
            let method = out["receipt"]["method_masked"].as_str().unwrap();
            assert!(method.contains("bkash"), "{method}");
            assert!(
                !method.contains("01700000000"),
                "full account leaked: {method}"
            );
            assert!(method.ends_with("0000"), "{method}");
            let years = out["tax_summary_by_year"].as_array().unwrap();
            assert_eq!(years.len(), 1, "{out}");
            assert_eq!(years[0]["paid_taka"], 700);
            assert_eq!(years[0]["paid_payouts"], 1);
            assert_eq!(years[0]["approved_commission_taka"], 1000);
        }
        let payout_id: String =
            sqlx::query_scalar("SELECT id FROM affiliate_payouts WHERE withdrawal_id = ?")
                .bind(&withdrawal_id)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        let out = affiliate_payout_receipt(State(st.clone()), auth("u1-rcpt"), Path(payout_id))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(out["receipt"]["withdrawal_id"], withdrawal_id);
        // Someone else's payout: 404, no existence oracle.
        let err = affiliate_payout_receipt(State(st.clone()), auth("u2-rcpt"), Path(withdrawal_id))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    async fn insert_commission(
        pool: &SqlitePool,
        id: &str,
        affiliate_id: &str,
        amount: i64,
        status: &str,
    ) {
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, order_ref, product_name, amount_taka, status) \
             VALUES (?, ?, 'NK-ORDER-1', 'Puma sneakers', ?, ?)",
        )
        .bind(id)
        .bind(affiliate_id)
        .bind(amount)
        .bind(status)
        .execute(pool)
        .await
        .unwrap();
    }

    async fn insert_adjustment(pool: &SqlitePool, commission_id: &str, kind: &str, amount: i64) {
        sqlx::query(
            "INSERT INTO affiliate_commission_adjustments \
                (id, commission_id, kind, amount_taka, reason) \
             VALUES (?, ?, ?, ?, 'test')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(commission_id)
        .bind(kind)
        .bind(amount)
        .execute(pool)
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn freeze_and_adjust_reduce_withdrawable_balance() {
        // P1 (2026-12-16): freeze/adjust used to be write-only
        // theatre — frozen commission stayed withdrawable.
        let (pool, dir) = test_pool().await;
        fixture(&pool, "frz").await;
        let st = state(pool);
        insert_commission(&st.pool, "com-frz-1", "aff1-frz", 1000, "approved").await;
        insert_commission(&st.pool, "com-frz-2", "aff1-frz", 500, "approved").await;
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 1500);

        // Freeze amount 0 = withhold the whole commission.
        insert_adjustment(&st.pool, "com-frz-1", "freeze", 0).await;
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 500);
        // Withdrawal above the unfrozen balance is refused.
        let err = create_withdrawal(
            State(st.clone()),
            auth("u1-frz"),
            Json(CreateWithdrawalBody {
                amount_taka: 600,
                method_id: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let _ = create_withdrawal(
            State(st.clone()),
            auth("u1-frz"),
            Json(CreateWithdrawalBody {
                amount_taka: 500,
                method_id: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 0);

        // Unfreeze releases; signed adjustments move the balance.
        insert_adjustment(&st.pool, "com-frz-1", "unfreeze", 0).await;
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 1000);
        insert_adjustment(&st.pool, "com-frz-2", "adjust", -200).await;
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 800);
        insert_adjustment(&st.pool, "com-frz-1", "adjust", 100).await;
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 900);

        // Partial freeze withholds only the named amount, and the
        // admin wallet net agrees with the affiliate-facing net.
        insert_adjustment(&st.pool, "com-frz-1", "freeze", 300).await;
        assert_eq!(available_taka(&st.pool, "aff1-frz").await.unwrap(), 600);
        let admin = seed_admin(&st.pool, "frz").await;
        let wallets = admin_affiliate_wallets(State(st.clone()), admin)
            .await
            .unwrap()
            .0
            .data;
        let row = wallets["wallets"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["affiliate_id"] == "aff1-frz")
            .unwrap();
        assert_eq!(row["available_taka"], 600, "{row}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn admin_paid_skips_frozen_and_allocates_adjustments() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "frp").await;
        let st = state(pool);
        let admin = seed_admin(&st.pool, "frp").await;
        insert_commission(&st.pool, "com-frp-1", "aff1-frp", 1000, "approved").await;
        insert_adjustment(&st.pool, "com-frp-1", "adjust", 100).await;
        insert_adjustment(&st.pool, "com-frp-1", "freeze", 400).await;
        // Effective withdrawable: 1000 + 100 - 400 = 700.
        assert_eq!(available_taka(&st.pool, "aff1-frp").await.unwrap(), 700);
        let (_, withdrawal) = create_withdrawal(
            State(st.clone()),
            auth("u1-frp"),
            Json(CreateWithdrawalBody {
                amount_taka: 700,
                method_id: None,
            }),
        )
        .await
        .unwrap();
        let wid = withdrawal.0.data.id.clone();
        admin_patch_withdrawal(
            State(st.clone()),
            Path(wid),
            admin.clone(),
            Json(serde_json::json!({"status": "paid"})),
        )
        .await
        .unwrap();
        // Frozen remainder stays approved (allocatable after
        // unfreeze), not flipped to paid.
        let status: String =
            sqlx::query_scalar("SELECT status FROM affiliate_commissions WHERE id = 'com-frp-1'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(status, "approved");
        assert_eq!(available_taka(&st.pool, "aff1-frp").await.unwrap(), 0);

        insert_adjustment(&st.pool, "com-frp-1", "unfreeze", 0).await;
        assert_eq!(available_taka(&st.pool, "aff1-frp").await.unwrap(), 400);
        let (_, withdrawal2) = create_withdrawal(
            State(st.clone()),
            auth("u1-frp"),
            Json(CreateWithdrawalBody {
                amount_taka: 400,
                method_id: None,
            }),
        )
        .await
        .unwrap();
        admin_patch_withdrawal(
            State(st.clone()),
            Path(withdrawal2.0.data.id.clone()),
            admin,
            Json(serde_json::json!({"status": "paid"})),
        )
        .await
        .unwrap();
        let status: String =
            sqlx::query_scalar("SELECT status FROM affiliate_commissions WHERE id = 'com-frp-1'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(status, "paid");
        assert_eq!(available_taka(&st.pool, "aff1-frp").await.unwrap(), 0);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn aff_coupon_attribution_requires_genuine_synced_coupon() {
        // P1 (2026-12-16): a seller-minted AFF- lookalike must not
        // mint commission; only the genuine synced coupon at a
        // store that enabled the setting, within the 5% cap, earns.
        let (pool, dir) = test_pool().await;
        fixture(&pool, "afg").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET commission_rate = 10 WHERE id = 'aff1-afg'")
            .execute(&st.pool)
            .await
            .unwrap();
        let conversions = |pool: SqlitePool| async move {
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM affiliate_conversions")
                .fetch_one(&pool)
                .await
                .unwrap()
        };

        // No setting, no synced coupon: attribution refused.
        let oid = seed_order(&st.pool, "o1-afg", "u3-afg", "placed").await;
        attribute_checkout_affiliate(&st.pool, "u3-afg", "aff1-afg", &[oid])
            .await
            .unwrap();
        assert_eq!(conversions(st.pool.clone()).await, 0);

        // Genuine: setting enabled at 5% + exact synced row.
        sqlx::query(
            "INSERT INTO affiliate_coupon_settings (store_id, discount_percent) \
             VALUES ('urban', 5)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let aff_code: String =
            sqlx::query_scalar("SELECT code FROM affiliates WHERE id = 'aff1-afg'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        let genuine = crate::routes::affiliate_plus::coupon_code(&aff_code, "urban");
        sqlx::query(
            "INSERT INTO product_coupons \
                (id, store_id, code, kind, percent, off, min_spend, scope, \
                 max_discount, active) \
             VALUES ('c-afg', 'urban', ?, 'percent', 5, 0, 0, 'store', 200, 1)",
        )
        .bind(&genuine)
        .execute(&st.pool)
        .await
        .unwrap();
        let oid = seed_order(&st.pool, "o2-afg", "u3-afg", "placed").await;
        assert!(
            genuine_aff_coupon_for_order(&st.pool, "aff1-afg", &oid)
                .await
                .unwrap(),
            "genuine synced coupon must pass the gate (code {genuine})"
        );
        attribute_checkout_affiliate(&st.pool, "u3-afg", "aff1-afg", &[oid])
            .await
            .unwrap();
        assert_eq!(conversions(st.pool.clone()).await, 1);
        let commissions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_commissions")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(commissions, 1);

        // Seller PATCHes the synced row past the cap: refused.
        sqlx::query(
            "UPDATE product_coupons SET percent = 100, max_discount = NULL WHERE id = 'c-afg'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let oid = seed_order(&st.pool, "o3-afg", "u3-afg", "placed").await;
        attribute_checkout_affiliate(&st.pool, "u3-afg", "aff1-afg", &[oid])
            .await
            .unwrap();
        assert_eq!(conversions(st.pool.clone()).await, 1);

        // Seller disables the setting: refused even with a clean row.
        sqlx::query(
            "UPDATE product_coupons SET percent = 5, max_discount = 200 WHERE id = 'c-afg'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE affiliate_coupon_settings SET discount_percent = 0 WHERE store_id = 'urban'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let oid = seed_order(&st.pool, "o4-afg", "u3-afg", "placed").await;
        attribute_checkout_affiliate(&st.pool, "u3-afg", "aff1-afg", &[oid])
            .await
            .unwrap();
        assert_eq!(conversions(st.pool.clone()).await, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn commission_rule_edit_does_not_rewrite_earned_commission() {
        // Earned rows snapshot amount + rate at attribution time;
        // a later rule edit is prospective only.
        let (pool, dir) = test_pool().await;
        fixture(&pool, "snap").await;
        let st = state(pool);
        let admin = seed_admin(&st.pool, "snap").await;
        sqlx::query(
            "INSERT INTO affiliate_commission_rules \
                (id, scope, scope_id, rate_percent, status) \
             VALUES ('rule-snap', 'global', NULL, 10, 'active')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_commissions \
                (id, affiliate_id, order_ref, product_name, amount_taka, \
                 status, rate_percent, base_amount_taka) \
             VALUES ('com-snap', 'aff1-snap', 'NK-1', 'P', 100, 'approved', 10, 1000)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        admin_update_rule(
            State(st.clone()),
            Path("rule-snap".to_string()),
            admin,
            Json(RuleBody {
                scope: "global".into(),
                scope_id: None,
                rate_percent: Some(50.0),
                status: Some("active".into()),
            }),
        )
        .await
        .unwrap();
        let (amount, rate): (i64, f64) = sqlx::query_as(
            "SELECT amount_taka, rate_percent FROM affiliate_commissions \
             WHERE id = 'com-snap'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!((amount, rate), (100, 10.0));
        assert_eq!(available_taka(&st.pool, "aff1-snap").await.unwrap(), 100);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn status_write_matrix_and_token_hash_format() {
        // Pending: links only. Rejected/suspended: no writes.
        assert!(affiliate_write_allowed("approved", false));
        assert!(affiliate_write_allowed("approved", true));
        assert!(affiliate_write_allowed("pending", true));
        assert!(!affiliate_write_allowed("pending", false));
        for s in ["rejected", "suspended", "whatever"] {
            assert!(!affiliate_write_allowed(s, true), "{s}");
            assert!(!affiliate_write_allowed(s, false), "{s}");
        }
        // SHA-256("abc") known vector, prefixed format.
        assert_eq!(
            partner_token_hash("abc"),
            "sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[tokio::test]
    async fn partner_token_mint_resolve_expiry_and_suspension_cascade() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "pt").await;
        let st = state(pool);
        let admin = seed_admin(&st.pool, "pt").await;

        // Approved affiliate mints; stats resolve; hash is SHA-256.
        let (_, res) = create_api_token(
            State(st.clone()),
            auth("u1-pt"),
            Json(serde_json::json!({"name": "partner"})),
        )
        .await
        .unwrap();
        let token = res.0.data["token"].as_str().unwrap().to_string();
        assert_eq!(res.0.data["expires_in_days"], PARTNER_TOKEN_TTL_DAYS);
        let stored: String = sqlx::query_scalar(
            "SELECT token_hash FROM affiliate_api_tokens WHERE affiliate_id='aff1-pt'",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert!(stored.starts_with("sha256:"), "{stored}");
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            format!("Bearer {token}").parse().unwrap(),
        );
        partner_stats(State(st.clone()), headers.clone())
            .await
            .unwrap();

        // Pre-fix FNV-hashed token no longer resolves.
        sqlx::query(
            "INSERT INTO affiliate_api_tokens (id, affiliate_id, name, token_hash) \
             VALUES ('old-pt', 'aff1-pt', 'old', ?)",
        )
        .bind(visitor_hash("nk_aff_old"))
        .execute(&st.pool)
        .await
        .unwrap();
        assert!(resolve_partner_token(&st.pool, "nk_aff_old").await.is_err());

        // Expired (>90 days old) token does not resolve.
        sqlx::query(
            "INSERT INTO affiliate_api_tokens (id, affiliate_id, name, token_hash, created_at) \
             VALUES ('exp-pt', 'aff1-pt', 'exp', ?, datetime('now', '-91 days'))",
        )
        .bind(partner_token_hash("nk_aff_expired"))
        .execute(&st.pool)
        .await
        .unwrap();
        assert!(resolve_partner_token(&st.pool, "nk_aff_expired")
            .await
            .is_err());

        // Pending affiliate cannot mint, and a token row planted
        // for them does not resolve.
        sqlx::query("UPDATE affiliates SET status='pending' WHERE id='aff2-pt'")
            .execute(&st.pool)
            .await
            .unwrap();
        assert!(create_api_token(
            State(st.clone()),
            auth("u2-pt"),
            Json(serde_json::json!({})),
        )
        .await
        .is_err());
        sqlx::query(
            "INSERT INTO affiliate_api_tokens (id, affiliate_id, name, token_hash) \
             VALUES ('pend-pt', 'aff2-pt', 'p', ?)",
        )
        .bind(partner_token_hash("nk_aff_pending"))
        .execute(&st.pool)
        .await
        .unwrap();
        assert!(resolve_partner_token(&st.pool, "nk_aff_pending")
            .await
            .is_err());

        // Suspension cascade: tokens revoked, webhooks off, queued
        // deliveries failed, stats refused.
        sqlx::query(
            "INSERT INTO affiliate_webhooks (id, affiliate_id, url, events, secret, active) \
             VALUES ('wh-pt', 'aff1-pt', 'https://hooks.example.com/x', 'order', 's', 1)",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_webhook_deliveries (id, webhook_id, event, payload, status) \
             VALUES ('del-pt', 'wh-pt', 'order', '{}', 'queued')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        admin_patch_affiliate(
            State(st.clone()),
            Path("aff1-pt".to_string()),
            admin.clone(),
            Json(serde_json::json!({"status": "suspended"})),
        )
        .await
        .unwrap();
        let (revoked, active, delivery): (i64, i64, String) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM affiliate_api_tokens \
                      WHERE affiliate_id='aff1-pt' AND revoked_at IS NOT NULL), \
                    (SELECT active FROM affiliate_webhooks WHERE id='wh-pt'), \
                    (SELECT status FROM affiliate_webhook_deliveries WHERE id='del-pt')",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert!(revoked >= 1);
        assert_eq!(active, 0);
        assert_eq!(delivery, "failed");
        assert!(partner_stats(State(st.clone()), headers).await.is_err());

        // Re-approved, fresh token, then USER suspension alone
        // (admin.rs path, no cascade here) still kills resolution.
        admin_patch_affiliate(
            State(st.clone()),
            Path("aff1-pt".to_string()),
            admin,
            Json(serde_json::json!({"status": "approved"})),
        )
        .await
        .unwrap();
        let (_, res) = create_api_token(
            State(st.clone()),
            auth("u1-pt"),
            Json(serde_json::json!({})),
        )
        .await
        .unwrap();
        let token2 = res.0.data["token"].as_str().unwrap().to_string();
        assert!(resolve_partner_token(&st.pool, &token2).await.is_ok());
        sqlx::query("UPDATE users SET suspended_at=datetime('now') WHERE id='u1-pt'")
            .execute(&st.pool)
            .await
            .unwrap();
        assert!(resolve_partner_token(&st.pool, &token2).await.is_err());
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn withdrawal_payout_snapshot_and_token_expires_at_stamp() {
        // Migration 050 final gap: withdrawal create stamps
        // payout_account; admin list/pay show the snapshot even
        // after the KYC destination changes. Partner-token mint
        // stamps expires_at (+90d) and the resolver prefers it
        // over created_at age in both directions.
        let (pool, dir) = test_pool().await;
        fixture(&pool, "snap").await;
        let st = state(pool);
        let admin = seed_admin(&st.pool, "snap").await;
        seed_approved_kyc(&st.pool, "aff1-snap").await;
        seed_commission(&st.pool, "aff1-snap", None, None, 1000, "approved").await;
        let (code, res) = create_withdrawal(
            State(st.clone()),
            auth("u1-snap"),
            Json(CreateWithdrawalBody {
                amount_taka: 400,
                method_id: Some("pm1-snap".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        let withdrawal_id = res.0.data.id.clone();
        let stamped: Option<String> =
            sqlx::query_scalar("SELECT payout_account FROM affiliate_withdrawals WHERE id = ?")
                .bind(&withdrawal_id)
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(stamped.as_deref(), Some("01712345678"));
        // Destination changes after the request: admin surfaces
        // must still show the request-time snapshot.
        sqlx::query(
            "UPDATE affiliate_kyc SET payment_kind = 'nagad', \
                    payment_account = '01999999999' \
             WHERE affiliate_id = 'aff1-snap'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let list = admin_list_withdrawals(State(st.clone()), admin.clone())
            .await
            .unwrap()
            .0
            .data;
        let row = list["withdrawals"]
            .as_array()
            .unwrap()
            .iter()
            .find(|w| w["id"] == withdrawal_id.as_str())
            .expect("withdrawal listed")
            .clone();
        assert_eq!(row["payout_account"], "01712345678");
        assert_eq!(row["destination_full"], "bkash 01712345678");
        assert_eq!(row["destination_source"], "snapshot");
        assert_eq!(row["payout_destination"]["kind"], "bkash");
        assert_eq!(row["payout_destination"]["account"], "01712345678");
        let paid = admin_patch_withdrawal(
            State(st.clone()),
            Path(withdrawal_id.clone()),
            admin,
            Json(serde_json::json!({"status": "paid"})),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(paid["status"], "paid");
        assert_eq!(paid["payout_account"], "01712345678");
        assert_eq!(paid["destination_full"], "bkash 01712345678");
        assert_eq!(paid["destination_source"], "snapshot");

        // Mint stamps expires_at ≈ now + 90 days.
        let (_, res) = create_api_token(
            State(st.clone()),
            auth("u1-snap"),
            Json(serde_json::json!({"name": "snap"})),
        )
        .await
        .unwrap();
        assert!(res.0.data["expires_at"].is_string(), "{}", res.0.data);
        let days: f64 = sqlx::query_scalar(
            "SELECT julianday(expires_at) - julianday(created_at) \
             FROM affiliate_api_tokens WHERE id = ?",
        )
        .bind(res.0.data["id"].as_str().unwrap())
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert!((89.0..=91.0).contains(&days), "expires_at offset {days}d");
        // Resolver prefers expires_at: fresh created_at + past
        // expires_at is dead; old created_at + future expires_at
        // is alive.
        sqlx::query(
            "INSERT INTO affiliate_api_tokens \
                (id, affiliate_id, name, token_hash, expires_at) \
             VALUES ('past-snap', 'aff1-snap', 'past', ?, datetime('now', '-1 day')), \
                    ('future-snap', 'aff1-snap', 'future', ?, datetime('now', '+1 day'))",
        )
        .bind(partner_token_hash("nk_aff_past_snap"))
        .bind(partner_token_hash("nk_aff_future_snap"))
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE affiliate_api_tokens SET created_at = datetime('now', '-91 days') \
             WHERE id = 'future-snap'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        assert!(resolve_partner_token(&st.pool, "nk_aff_past_snap")
            .await
            .is_err());
        assert!(resolve_partner_token(&st.pool, "nk_aff_future_snap")
            .await
            .is_ok());
        // List shows the stored expiry / expired flag, not the
        // created_at computation.
        let list = list_api_tokens(State(st.clone()), auth("u1-snap"))
            .await
            .unwrap()
            .0
            .data;
        let by_id = |id: &str| {
            list["tokens"]
                .as_array()
                .unwrap()
                .iter()
                .find(|t| t["id"] == id)
                .unwrap_or_else(|| panic!("token {id} listed"))
                .clone()
        };
        assert_eq!(by_id("past-snap")["expired"], true);
        assert_eq!(by_id("future-snap")["expired"], false);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn own_store_wash_trade_earns_nothing_and_dispute_holds_maturation() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "wt").await;
        let st = state(pool);
        sqlx::query("UPDATE affiliates SET commission_rate = 10 WHERE id = 'aff1-wt'")
            .execute(&st.pool)
            .await
            .unwrap();
        let attribution = Attribution {
            attribution_id: None,
            affiliate_id: "aff1-wt".into(),
            link_id: None,
            click_id: None,
            visitor_hash: None,
            is_newer_click: false,
        };
        // Buyer u3 owns the store: wash trade, no commission.
        sqlx::query("UPDATE stores SET owner_user_id='u3-wt' WHERE id='urban'")
            .execute(&st.pool)
            .await
            .unwrap();
        let oid = seed_order(&st.pool, "one-wt", "u3-wt", "delivered").await;
        attribute_order(&st.pool, "u3-wt", &attribution, &oid)
            .await
            .unwrap();
        let (commissions, conv_status): (i64, String) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM affiliate_commissions), \
                    (SELECT status FROM affiliate_conversions WHERE order_id = ?)",
        )
        .bind(&oid)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(commissions, 0);
        assert_eq!(conv_status, "no_commission_rule");
        // Maturation sync emits no payment_confirmed for it either.
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, at) \
             VALUES ('h-wt', ?, 'delivered', datetime('now', '-20 days'))",
        )
        .bind(&oid)
        .execute(&st.pool)
        .await
        .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid)).await.unwrap();
        let confirmed: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_events \
             WHERE order_id = ? AND kind = 'payment_confirmed'",
        )
        .bind(&oid)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(confirmed, 0);

        // Third-party store again: commission plans, but an open
        // dispute holds maturation + payment_confirmed.
        sqlx::query("UPDATE stores SET owner_user_id=NULL WHERE id='urban'")
            .execute(&st.pool)
            .await
            .unwrap();
        let oid2 = seed_order(&st.pool, "two-wt", "u3-wt", "delivered").await;
        attribute_order(&st.pool, "u3-wt", &attribution, &oid2)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, at) \
             VALUES ('h2-wt', ?, 'delivered', datetime('now', '-20 days'))",
        )
        .bind(&oid2)
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason) \
             VALUES ('d-wt', ?, 'u3-wt', 'urban', 'refund', 'open', 'bad')",
        )
        .bind(&oid2)
        .execute(&st.pool)
        .await
        .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid2)).await.unwrap();
        let (status, confirmed): (String, i64) = sqlx::query_as(
            "SELECT (SELECT status FROM affiliate_commissions WHERE order_id = ?), \
                    (SELECT COUNT(*) FROM affiliate_events \
                      WHERE order_id = ? AND kind = 'payment_confirmed')",
        )
        .bind(&oid2)
        .bind(&oid2)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(status, "pending", "dispute must hold maturation");
        assert_eq!(confirmed, 0);
        // Dispute closes: next sync matures and confirms.
        sqlx::query("UPDATE disputes SET status='resolved' WHERE id='d-wt'")
            .execute(&st.pool)
            .await
            .unwrap();
        sync_lifecycle(&st.pool, None, Some(&oid2)).await.unwrap();
        let (status, confirmed): (String, i64) = sqlx::query_as(
            "SELECT (SELECT status FROM affiliate_commissions WHERE order_id = ?), \
                    (SELECT COUNT(*) FROM affiliate_events \
                      WHERE order_id = ? AND kind = 'payment_confirmed')",
        )
        .bind(&oid2)
        .bind(&oid2)
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!(status, "approved");
        assert_eq!(confirmed, 1);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn email_verification_gates_activation_and_earning() {
        let (pool, dir) = test_pool().await;
        fixture(&pool, "ev").await;
        let st = state(pool);
        let admin = seed_admin(&st.pool, "ev").await;
        // Mark u2 explicitly unverified (row exists, verified_at
        // NULL) so grandfathering does not apply.
        let _ = crate::auth::email_is_verified(&st.pool, "u2-ev").await;
        sqlx::query(
            "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
             VALUES ('u2-ev', 'u2-ev@t.test', NULL, 'password') \
             ON CONFLICT(user_id) DO UPDATE SET verified_at = NULL",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE affiliates SET status='pending' WHERE id='aff2-ev'")
            .execute(&st.pool)
            .await
            .unwrap();
        // Single approve refused; bulk approve skips with reason.
        assert!(admin_patch_affiliate(
            State(st.clone()),
            Path("aff2-ev".to_string()),
            admin.clone(),
            Json(serde_json::json!({"status": "approved"})),
        )
        .await
        .is_err());
        let res = admin_bulk_approve_affiliates(
            State(st.clone()),
            admin.clone(),
            Json(serde_json::json!({"ids": ["aff2-ev"]})),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(res.data["approved_count"], 0);
        assert_eq!(res.data["skipped"][0]["reason"], "email_unverified");
        // Verify, then approval works.
        sqlx::query(
            "UPDATE user_email_verification SET verified_at=datetime('now') \
             WHERE user_id='u2-ev'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        admin_patch_affiliate(
            State(st.clone()),
            Path("aff2-ev".to_string()),
            admin,
            Json(serde_json::json!({"status": "approved"})),
        )
        .await
        .unwrap();

        // Earning: unverified approved affiliate plans no commission.
        let _ = crate::auth::email_is_verified(&st.pool, "u1-ev").await;
        sqlx::query(
            "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
             VALUES ('u1-ev', 'u1-ev@t.test', NULL, 'password') \
             ON CONFLICT(user_id) DO UPDATE SET verified_at = NULL",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        sqlx::query("UPDATE affiliates SET commission_rate = 10 WHERE id = 'aff1-ev'")
            .execute(&st.pool)
            .await
            .unwrap();
        let oid = seed_order(&st.pool, "one-ev", "u3-ev", "placed").await;
        attribute_order(
            &st.pool,
            "u3-ev",
            &Attribution {
                attribution_id: None,
                affiliate_id: "aff1-ev".into(),
                link_id: None,
                click_id: None,
                visitor_hash: None,
                is_newer_click: false,
            },
            &oid,
        )
        .await
        .unwrap();
        let commissions: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_commissions")
            .fetch_one(&st.pool)
            .await
            .unwrap();
        assert_eq!(commissions, 0);
        std::fs::remove_dir_all(&dir).ok();
    }
}
