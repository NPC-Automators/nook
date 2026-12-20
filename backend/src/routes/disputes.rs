//! Buyer disputes (W6, buyer side only).
//!
//! A buyer may open a dispute only on their OWN order, and only while the
//! order is `placed | confirmed | shipped`, or `delivered | completed`
//! while inside the buyer-protection window after delivery (15 days for
//! general issues, 90 days for non-receipt — slice B2, X-09; not
//! `cancelled`, and not past the window for that dispute type — a
//! delivered order is not disputable forever). The window clock starts
//! at the EARLIEST delivered/completed history row, so later status
//! writes cannot reset it.
//! Foreign orders answer 404 (existence is not leaked). New disputes
//! start `open` with a 5-day seller-response clock (`response_due_at`);
//! past the clock with no seller response the dispute auto-escalates
//! to mediation (status `escalated`, no money moves). At most one
//! open dispute per order. The buyer replies via
//! `POST /disputes/:id/reply` (`waiting_seller` → `open`); messages are
//! stored in `dispute_messages` and readable via
//! `GET /disputes/:id/messages`. The seller may propose a counter-offer
//! refund amount; the buyer accepts (resolves as that refund) or
//! rejects it. The buyer may escalate to mediation at any time while
//! the dispute is open. Seller replies / status changes belong
//! to the seller/admin side — this module only reads `seller_reply` back.
//!
//! There is no dispute-specific history table in the schema; the detail
//! endpoint therefore also returns the order's own status history
//! (`order_status_history`) as `order_status_history` (empty when none).

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use chrono::{NaiveDateTime, Utc};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::ratelimit::check_rate;
use crate::state::AppState;

use super::notifications::{notify, store_owner_id};

/// Order statuses a dispute may be opened on. `completed` is allowed
/// only while inside the buyer-protection window (B5-06 — aligns
/// with `protection()` in orders.rs, which advertises `dispute` for
/// delivered/completed while covered).
const DISPUTABLE_STATUSES: [&str; 5] = ["placed", "confirmed", "shipped", "delivered", "completed"];

/// Buyer-protection windows after delivery (slice B2, X-09 — must match
/// orders.rs): 15 days for general issues, 90 days for non-receipt.
pub const PROTECTION_DAYS_GENERAL: i64 = 15;
pub const PROTECTION_DAYS_NON_RECEIPT: i64 = 90;

/// Seller-response clock (slice B2, PK-E C-22): the seller has 5 days
/// from dispute creation to respond; past that with no seller response
/// the dispute auto-escalates to mediation.
pub const SELLER_RESPONSE_DAYS: i64 = 5;

/// Buyer dispute replies per user per minute (Council Loop 17, item
/// 11 / E8 §12). Each reply inserts a `dispute_messages` row AND a
/// seller notification, so unbounded replies were a notification-spam
/// vector. 20/min matches `ratelimit::limits::REVIEW_PER_MIN` — the
/// closest analogue (user-authored text posts) — and sits above
/// `QA_PER_MIN` (10) and below `CHECKOUT_PER_MIN` (30): far above any
/// human reply pace in a dispute thread, low enough to bound spam.
/// Local const because `ratelimit.rs` is BE-C-owned this wave; move it
/// into `ratelimit::limits` when that file is next touched.
const DISPUTE_REPLY_PER_MIN: u32 = 20;

/// Dispute-creation throttle + reopen limit (logical scan
/// 2026-12-14, orders P2): creation was unthrottled and a resolved
/// dispute could be reopened forever by filing a fresh one on the
/// same order — each filing notifies the seller and restarts the
/// 5-day clock. Now: at most 10 creations per user per rolling
/// hour (far above any real dispute pace; counted in the DB from
/// `disputes.created_at`, so it survives restarts and only counts
/// filings that actually landed), and at most 3 disputes per order
/// over its lifetime (initial filing + two reopens after a
/// resolution the buyer disputes again).
const DISPUTE_CREATES_PER_HOUR: i64 = 10;
const DISPUTES_PER_ORDER_MAX: i64 = 3;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/disputes", get(list_disputes).post(create_dispute))
        .route("/api/v1/disputes/:id", get(get_dispute))
        .route("/api/v1/disputes/:id/reply", post(reply_dispute))
        .route("/api/v1/disputes/:id/messages", get(list_messages))
        .route("/api/v1/disputes/:id/escalate", post(escalate_dispute))
        .route(
            "/api/v1/disputes/:id/counter-offer/accept",
            post(accept_counter_offer),
        )
        .route(
            "/api/v1/disputes/:id/counter-offer/reject",
            post(reject_counter_offer),
        )
        // Seller/admin confirms returned goods are physically
        // back; only then does pending restock enter inventory.
        .route("/api/v1/disputes/:id/goods-received", post(goods_received))
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct CreateDisputeRequest {
    pub order_id: String,
    /// `return | refund | not_received | damaged`
    #[serde(rename = "type")]
    pub dispute_type: String,
    pub reason: String,
    #[serde(default)]
    pub evidence_urls: Vec<String>,
}

#[derive(Debug, Deserialize)]
pub struct ReplyDisputeRequest {
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct DisputeView {
    pub id: String,
    pub order_id: String,
    pub store_id: Option<String>,
    #[serde(rename = "type")]
    pub dispute_type: String,
    pub status: String,
    pub reason: String,
    pub evidence_urls: Vec<String>,
    pub seller_reply: Option<String>,
    pub resolution: Option<String>,
    pub resolution_note: Option<String>,
    pub refund_amount: Option<i64>,
    pub resolved_at: Option<String>,
    /// 5-day seller-response deadline (slice B2, PK-E C-22).
    pub response_due_at: Option<String>,
    /// Seller-proposed refund amount (slice B2, PK-E C-22).
    pub counter_offer_amount: Option<i64>,
    pub counter_offer_by: Option<String>,
    /// pending | accepted | rejected.
    pub counter_offer_status: Option<String>,
    /// When the dispute entered mediation (buyer escalate or the
    /// auto-escalation rule).
    pub escalated_at: Option<String>,
    /// Return state (migration 055): awaiting_goods |
    /// goods_received | replacement_created.
    pub return_state: Option<String>,
    pub goods_received_at: Option<String>,
    pub replacement_order_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Serialize)]
pub struct DisputeMessageView {
    pub id: String,
    pub dispute_id: String,
    pub author_role: String,
    pub body: String,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
pub struct DisputeDetail {
    #[serde(flatten)]
    pub dispute: DisputeView,
    /// The ORDER's status history (no dispute-specific history table
    /// exists in the schema); empty when the order has none.
    pub order_status_history: Vec<OrderStatusEntry>,
}

#[derive(Debug, Serialize)]
pub struct OrderStatusEntry {
    pub status: String,
    pub note: Option<String>,
    pub at: String,
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Validate + dedupe evidence URLs (Loop 42, E3 P3): the old
/// scheme-prefix check stored a bare `https://` (no host) and
/// duplicates verbatim, rendering as broken Evidence links.
/// Now: http(s) scheme, a real host (labels of alphanumerics/
/// hyphens, optional numeric port, no userinfo), no whitespace/
/// control characters, trimmed, deduped preserving order
/// (scheme/host case-insensitively). Shared with the IPR
/// evidence list in `slice_b4`.
pub(crate) fn clean_evidence_urls(urls: &[String], max: usize) -> Result<Vec<String>> {
    if urls.len() > max {
        return Err(ApiError::BadRequest(format!("at most {max} evidence URLs")));
    }
    let mut out: Vec<String> = Vec::with_capacity(urls.len());
    let mut seen: Vec<String> = Vec::new();
    for raw in urls {
        let url = raw.trim();
        let bad = |url: &str| {
            ApiError::BadRequest(format!(
                "evidence URL must be an http(s) URL with a host: {url}"
            ))
        };
        if url.is_empty()
            || url.len() > 2048
            || url.chars().any(|c| c.is_whitespace() || c.is_control())
        {
            return Err(bad(url));
        }
        let (scheme, rest) = url.split_once("://").ok_or_else(|| bad(url))?;
        if !scheme.eq_ignore_ascii_case("http") && !scheme.eq_ignore_ascii_case("https") {
            return Err(bad(url));
        }
        // Authority ends at the first path/query/fragment mark.
        let authority_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..authority_end];
        if authority.is_empty() || authority.contains('@') {
            return Err(bad(url));
        }
        let (host, port) = match authority.rsplit_once(':') {
            Some((h, p)) => (h, Some(p)),
            None => (authority, None),
        };
        if let Some(port) = port {
            if port.is_empty()
                || !port.chars().all(|c| c.is_ascii_digit())
                || port.parse::<u32>().map_or(true, |n| n == 0 || n > 65535)
            {
                return Err(bad(url));
            }
        }
        let host_ok = !host.is_empty()
            && host.len() <= 253
            && host.split('.').all(|label| {
                !label.is_empty()
                    && label.len() <= 63
                    && !label.starts_with('-')
                    && !label.ends_with('-')
                    && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            });
        if !host_ok {
            return Err(bad(url));
        }
        let key = format!(
            "{}://{}{}",
            scheme.to_ascii_lowercase(),
            authority.to_ascii_lowercase(),
            &rest[authority_end..]
        );
        if !seen.contains(&key) {
            seen.push(key);
            out.push(url.to_string());
        }
    }
    Ok(out)
}

fn parse_evidence(raw: &str) -> Vec<String> {
    serde_json::from_str(raw).unwrap_or_default()
}

fn row_to_view(row: &sqlx::sqlite::SqliteRow) -> Result<DisputeView> {
    Ok(DisputeView {
        id: row.try_get("id")?,
        order_id: row.try_get("order_id")?,
        store_id: row.try_get("store_id")?,
        dispute_type: row.try_get("type")?,
        status: row.try_get("status")?,
        reason: row.try_get("reason")?,
        evidence_urls: parse_evidence(&row.try_get::<String, _>("evidence_urls")?),
        seller_reply: row.try_get("seller_reply")?,
        resolution: row.try_get("resolution").unwrap_or(None),
        resolution_note: row.try_get("resolution_note").unwrap_or(None),
        refund_amount: row.try_get("refund_amount").unwrap_or(None),
        resolved_at: row.try_get("resolved_at").unwrap_or(None),
        response_due_at: row.try_get("response_due_at").unwrap_or(None),
        counter_offer_amount: row.try_get("counter_offer_amount").unwrap_or(None),
        counter_offer_by: row.try_get("counter_offer_by").unwrap_or(None),
        counter_offer_status: row.try_get("counter_offer_status").unwrap_or(None),
        escalated_at: row.try_get("escalated_at").unwrap_or(None),
        return_state: row.try_get("return_state").unwrap_or(None),
        goods_received_at: row.try_get("goods_received_at").unwrap_or(None),
        replacement_order_id: row.try_get("replacement_order_id").unwrap_or(None),
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

const DISPUTE_COLS: &str = "id, order_id, store_id, type, status, reason, \
    evidence_urls, seller_reply, resolution, resolution_note, refund_amount, \
    resolved_at, response_due_at, counter_offer_amount, counter_offer_by, \
    counter_offer_status, escalated_at, return_state, goods_received_at, \
    replacement_order_id, created_at, updated_at";

/// Parse a `datetime('now')` timestamp (`YYYY-MM-DD HH:MM:SS`, UTC).
fn parse_db_time(s: &str) -> Option<chrono::DateTime<Utc>> {
    NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|ndt| chrono::DateTime::from_naive_utc_and_offset(ndt, Utc))
}

/// Human order display number (NK-…) for a dispute's order, for
/// notification titles/params — a raw order UUID is unreadable in a
/// title (Loop 3, E4 P2). Falls back to the raw id only when the order
/// row is gone (orders are soft-deleted, so this should not happen).
async fn order_number_for(pool: &SqlitePool, order_id: &str) -> String {
    sqlx::query_scalar::<_, String>("SELECT order_number FROM orders WHERE id = ?")
        .bind(order_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| order_id.to_string())
}

/// Create a dispute. 404 for a missing or foreign order, 409 for an
/// order whose status does not allow disputes, 400 for bad input.
async fn create_dispute_row(
    pool: &SqlitePool,
    user_id: &str,
    req: &CreateDisputeRequest,
) -> Result<DisputeView> {
    if !["return", "refund", "not_received", "damaged"].contains(&req.dispute_type.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "invalid dispute type: {} (expected return|refund|not_received|damaged)",
            req.dispute_type
        )));
    }
    let reason = req.reason.trim();
    if reason.is_empty() {
        return Err(ApiError::BadRequest("reason is required".into()));
    }
    if reason.chars().count() > 2000 {
        return Err(ApiError::BadRequest(
            "reason is too long (max 2000 chars)".into(),
        ));
    }
    let evidence_urls = clean_evidence_urls(&req.evidence_urls, 10)?;
    // Own order only — a foreign order is indistinguishable from missing.
    // A soft-deleted order cannot take a new dispute either.
    let order = sqlx::query(
        "SELECT id, store_id, status, placed_at, order_number FROM orders WHERE id = ? AND user_id = ? AND deleted = 0",
    )
    .bind(&req.order_id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?;
    let order = match order {
        Some(o) => o,
        None => return Err(ApiError::NotFound("order not found".into())),
    };
    let status: String = order.try_get("status")?;
    // Loop 3, E4 P2: titles/params show the human order number, never
    // the raw order UUID.
    let order_number: String = order.try_get("order_number")?;
    if !DISPUTABLE_STATUSES.contains(&status.as_str()) {
        return Err(ApiError::Conflict(format!(
            "cannot open a dispute for an order in status '{status}'"
        )));
    }
    // B5-06 (slice B2, X-09): a `delivered`/`completed` order is
    // disputable only inside the buyer-protection window after
    // delivery — 15 days for general issues, 90 days for
    // non-receipt. (Delivered used to skip this check entirely and
    // stay disputable forever.) The clock starts at the EARLIEST
    // delivered/completed history row — a later completed row
    // (confirm-receipt) or a seller re-marking delivered must not
    // reset it — falling back to the immutable placed_at, never
    // the bumpable updated_at.
    if status == "delivered" || status == "completed" {
        // Admin-editable windows (migration 039 platform_settings);
        // defaults are the PROTECTION_DAYS_* constants (15/90).
        let window_days = if req.dispute_type == "not_received" {
            crate::settings::non_receipt_days(pool).await
        } else {
            crate::settings::buyer_protection_days(pool).await
        };
        let delivered_at: Option<String> = sqlx::query_scalar(
            "SELECT at FROM order_status_history
             WHERE order_id = ? AND status IN ('delivered', 'completed')
             ORDER BY at ASC, rowid ASC LIMIT 1",
        )
        .bind(&req.order_id)
        .fetch_optional(pool)
        .await?;
        let delivered_at = delivered_at.as_deref().and_then(parse_db_time).or_else(|| {
            let placed: String = order.try_get("placed_at").unwrap_or_default();
            parse_db_time(&placed)
        });
        let covered = delivered_at
            .map(|d| Utc::now() <= d + chrono::Duration::days(window_days))
            .unwrap_or(false);
        if !covered {
            return Err(ApiError::Conflict(format!(
                "the {window_days}-day buyer-protection window for this order has ended"
            )));
        }
    }
    // B5-07: at most one open dispute per order (the 005 partial unique
    // index is the backstop; this pre-check gives the clear 409).
    let open: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM disputes WHERE order_id = ?
         AND status IN ('open', 'waiting_seller', 'escalated')",
    )
    .bind(&req.order_id)
    .fetch_one(pool)
    .await?;
    if open > 0 {
        return Err(ApiError::Conflict(
            "an open dispute already exists for this order".into(),
        ));
    }
    // Orders P2: reopen limit + creation throttle (see the
    // DISPUTE_CREATES_PER_HOUR const). Both counts are DB-backed;
    // a concurrent filing on a DIFFERENT order can slip one past
    // the hourly count (no write tx here), which only softens the
    // throttle by the concurrency degree — the per-order cap is
    // backstopped by the one-open-dispute rule above.
    let on_order: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM disputes WHERE order_id = ?")
        .bind(&req.order_id)
        .fetch_one(pool)
        .await?;
    if on_order >= DISPUTES_PER_ORDER_MAX {
        return Err(ApiError::Conflict(format!(
            "this order has already had {DISPUTES_PER_ORDER_MAX} disputes; contact support instead of opening another"
        )));
    }
    let recent: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM disputes \
         WHERE user_id = ? AND created_at > datetime('now', '-1 hour')",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?;
    if recent >= DISPUTE_CREATES_PER_HOUR {
        return Err(ApiError::too_many_requests(
            "too many disputes opened in the last hour; try again later",
            3600,
        ));
    }
    let store_id: Option<String> = order.try_get("store_id")?;
    let id = uuid::Uuid::new_v4().to_string();
    // Slice B2 (PK-E C-22): the 5-day seller-response clock starts at
    // creation (response_due_at = now + 5 days). Serializing a
    // Vec<String> cannot fail in practice, but a panic here would abort
    // the connection with no error envelope (full-scan 2026-12-06,
    // W23-L1) — map it to a generic 500 like every other failure.
    let evidence_json = serde_json::to_string(&evidence_urls)
        .map_err(|e| ApiError::Internal(format!("failed to serialize dispute evidence: {e}")))?;
    sqlx::query(
        "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, evidence_urls, response_due_at) \
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?, datetime('now', '+5 days'))",
    )
    .bind(&id)
    .bind(&req.order_id)
    .bind(user_id)
    .bind(&store_id)
    .bind(&req.dispute_type)
    .bind(reason)
    .bind(evidence_json)
    .execute(pool)
    .await?;
    // B5-09: notify the store owner that a dispute was opened.
    if let Some(sid) = &store_id {
        if let Ok(Some(owner)) = store_owner_id(pool, sid).await {
            let _ = notify(
                pool,
                &owner,
                "dispute",
                &format!("New dispute on order {}", order_number),
                reason,
                Some(&req.order_id),
                Some("/commerce.html?view=seller&tab=returns&sub=disputes"),
                Some("dispute_new"),
                &serde_json::json!({"order_number": order_number}),
            )
            .await;
        }
    }
    let row = sqlx::query(&format!("SELECT {DISPUTE_COLS} FROM disputes WHERE id = ?"))
        .bind(&id)
        .fetch_one(pool)
        .await?;
    row_to_view(&row)
}

async fn fetch_dispute(pool: &SqlitePool, user_id: &str, id: &str) -> Result<DisputeView> {
    let row = sqlx::query(&format!(
        "SELECT {DISPUTE_COLS} FROM disputes WHERE id = ? AND user_id = ?"
    ))
    .bind(id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("dispute not found".into()))?;
    row_to_view(&row)
}

/// Auto-escalation rule: a dispute still `open`/`waiting_seller`
/// escalates to mediation when ANY of these holds:
///   * past its 5-day `response_due_at` with NO seller response, or
///   * the buyer's last message is 5+ days old with no seller
///     message after it (a seller reply used to stop the clock
///     FOREVER — one "we are checking" reply parked the dispute
///     indefinitely), or
///   * it has been unresolved for 10+ days regardless of replies.
///     Escalation moves NO money; it only routes to mediation.
///     Called on dispute reads and by the maintenance sweep.
///     Returns the number escalated. Also closes open disputes whose
///     order was cancelled (stuck-after-cancel sweep for rows that
///     predate the cancel-path close in orders.rs).
pub(crate) async fn escalate_overdue_disputes(pool: &SqlitePool) -> Result<u64> {
    // Close stuck disputes on cancelled orders first (cheap
    // indexed pre-check so reads do not take the writer lock).
    let stuck: Option<i64> = sqlx::query_scalar(
        "SELECT 1 FROM disputes d JOIN orders o ON o.id = d.order_id \
         WHERE d.status IN ('open', 'waiting_seller', 'escalated') \
           AND o.status = 'cancelled' LIMIT 1",
    )
    .fetch_optional(pool)
    .await?;
    if stuck.is_some() {
        sqlx::query(
            "UPDATE disputes SET status = 'closed', \
                    resolution = COALESCE(resolution, 'cancelled'), \
                    resolution_note = COALESCE(resolution_note, \
                        'Order cancelled; dispute closed'), \
                    resolved_at = COALESCE(resolved_at, datetime('now')), \
                    updated_at = datetime('now') \
             WHERE status IN ('open', 'waiting_seller', 'escalated') \
               AND order_id IN (SELECT id FROM orders WHERE status = 'cancelled')",
        )
        .execute(pool)
        .await?;
    }
    const PREDICATE: &str = "status IN ('open', 'waiting_seller') AND (\
        (response_due_at IS NOT NULL AND response_due_at <= datetime('now') \
         AND (seller_reply IS NULL OR seller_reply = '') \
         AND NOT EXISTS (SELECT 1 FROM dispute_messages dm \
                         WHERE dm.dispute_id = disputes.id \
                           AND dm.author_role = 'seller')) \
        OR created_at <= datetime('now', '-10 days') \
        OR EXISTS (SELECT 1 FROM dispute_messages dm \
                   WHERE dm.dispute_id = disputes.id \
                     AND dm.author_role = 'buyer' \
                     AND dm.created_at <= datetime('now', '-5 days') \
                     AND NOT EXISTS (SELECT 1 FROM dispute_messages sm \
                                     WHERE sm.dispute_id = disputes.id \
                                       AND sm.author_role = 'seller' \
                                       AND sm.created_at > dm.created_at)))";
    let any: Option<i64> =
        sqlx::query_scalar(&format!("SELECT 1 FROM disputes WHERE {PREDICATE} LIMIT 1"))
            .fetch_optional(pool)
            .await?;
    if any.is_none() {
        return Ok(0);
    }
    let n = sqlx::query(&format!(
        "UPDATE disputes SET status = 'escalated', escalated_at = datetime('now'), \
         updated_at = datetime('now') WHERE {PREDICATE}"
    ))
    .execute(pool)
    .await?
    .rows_affected();
    Ok(n)
}

// ---------------------------------------------------------------------------
// Handlers (all auth required via `AuthUser`)
// ---------------------------------------------------------------------------

/// POST /api/v1/disputes — 201 `{status: "open", ...}`.
async fn create_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<CreateDisputeRequest>,
) -> Result<(StatusCode, Json<ApiResponse<DisputeView>>)> {
    let view = create_dispute_row(&state.pool, &auth.user_id, &req).await?;
    Ok((StatusCode::CREATED, Json(ApiResponse::new(view))))
}

/// POST /api/v1/disputes/:id/reply — buyer replies to a dispute that is
/// waiting on them (`waiting_seller` → `open`; also allowed while `open`).
/// The message is stored in `dispute_messages` (005) and the seller is
/// notified. Resolved/closed/escalated disputes are 409 (B5-08).
async fn reply_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<ReplyDisputeRequest>,
) -> Result<Json<ApiResponse<DisputeView>>> {
    let message = req.message.trim();
    if message.is_empty() {
        return Err(ApiError::BadRequest("message is required".into()));
    }
    if message.chars().count() > 2000 {
        return Err(ApiError::BadRequest(
            "message is too long (max 2000 chars)".into(),
        ));
    }
    let dispute = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    if dispute.status != "waiting_seller" && dispute.status != "open" {
        return Err(ApiError::Conflict(format!(
            "cannot reply to a dispute in status '{}'",
            dispute.status
        )));
    }
    // Loop 17 (item 11): per-USER reply rate limit, checked after
    // validation/ownership/status (so 400/404/409 attempts don't burn
    // quota) but BEFORE the message insert and seller notification —
    // a rejected reply creates no row and no notification. Keyed by
    // user id, not dispute id, so rotating across disputes cannot
    // bypass it. `check_rate` returns the standard 429 envelope.
    check_rate("buyer-dispute-reply", &auth.user_id, DISPUTE_REPLY_PER_MIN)?;
    // Guarded transition inside BEGIN IMMEDIATE: the status flip
    // only lands from open/waiting_seller, so a reply racing a
    // resolve/close/escalate can never resurrect the dispute back
    // to 'open' (which would allow a second refund). The message
    // row is inserted only after the flip succeeds, same tx.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let flipped = sqlx::query(
        "UPDATE disputes SET status = 'open', updated_at = datetime('now') \
         WHERE id = ? AND user_id = ? AND status IN ('open', 'waiting_seller')",
    )
    .bind(&id)
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict(
            "cannot reply to a dispute that is no longer open".into(),
        ));
    }
    sqlx::query(
        "INSERT INTO dispute_messages (id, dispute_id, author_role, body) VALUES (?, ?, 'buyer', ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&id)
    .bind(message)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    if let Some(sid) = &dispute.store_id {
        if let Ok(Some(owner)) = store_owner_id(&state.pool, sid).await {
            let order_number = order_number_for(&state.pool, &dispute.order_id).await;
            let _ = notify(
                &state.pool,
                &owner,
                "dispute",
                &format!("Buyer replied on dispute for order {}", order_number),
                message,
                Some(&dispute.order_id),
                Some("/commerce.html?view=seller&tab=returns&sub=disputes"),
                Some("dispute_buyer_replied"),
                &serde_json::json!({"order_number": order_number}),
            )
            .await;
        }
    }
    let view = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    Ok(Json(ApiResponse::new(view)))
}

/// GET /api/v1/disputes — own disputes, newest first, paginated.
async fn list_disputes(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<DisputeView>>> {
    // Loop 42 strict params: bogus/sort/limit → 400 (FE sends
    // no params here; page/per_page are the accepted set).
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    // Check-on-read auto-escalation (PK-E C-22) before listing.
    let _ = escalate_overdue_disputes(&state.pool).await;
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM disputes WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    let rows = sqlx::query(&format!(
        "SELECT {DISPUTE_COLS} FROM disputes WHERE user_id = ? \
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"
    ))
    .bind(&auth.user_id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(row_to_view(row)?);
    }
    Ok(Json(Paginated::new(items, total as u64, &pagination)))
}

/// GET /api/v1/disputes/:id — own dispute incl. `seller_reply` and the
/// order's status history.
async fn get_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<DisputeDetail>>> {
    // Check-on-read auto-escalation (PK-E C-22) before loading.
    let _ = escalate_overdue_disputes(&state.pool).await;
    let dispute = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    let history_rows = sqlx::query(
        "SELECT status, note, at FROM order_status_history \
         WHERE order_id = ? ORDER BY at ASC, id ASC",
    )
    .bind(&dispute.order_id)
    .fetch_all(&state.pool)
    .await?;
    let mut history = Vec::with_capacity(history_rows.len());
    for row in &history_rows {
        history.push(OrderStatusEntry {
            status: row.try_get("status")?,
            note: row.try_get("note")?,
            at: row.try_get("at")?,
        });
    }
    Ok(Json(ApiResponse::new(DisputeDetail {
        dispute,
        order_status_history: history,
    })))
}

/// GET /api/v1/disputes/:id/messages — the message thread for a
/// dispute (slice B2; the round-2 scan noted replies were stored but
/// never readable). Only the parties: the buyer who opened it
/// (404 otherwise). The seller reads the same thread at
/// `GET /seller/disputes/:id/messages`.
async fn list_messages(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<DisputeMessageView>>> {
    let _ = escalate_overdue_disputes(&state.pool).await;
    let _dispute = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM dispute_messages WHERE dispute_id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    let rows = sqlx::query(
        "SELECT id, dispute_id, author_role, body, created_at \
         FROM dispute_messages WHERE dispute_id = ? \
         ORDER BY created_at ASC, rowid ASC LIMIT ? OFFSET ?",
    )
    .bind(&id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for r in &rows {
        items.push(DisputeMessageView {
            id: r.try_get("id")?,
            dispute_id: r.try_get("dispute_id")?,
            author_role: r.try_get("author_role")?,
            body: r.try_get("body")?,
            created_at: r.try_get("created_at")?,
        });
    }
    Ok(Json(Paginated::new(items, total as u64, &pagination)))
}

/// POST /api/v1/disputes/:id/escalate — the buyer sends an open
/// dispute to mediation (slice B2, PK-E C-22). Only from
/// `open`/`waiting_seller`; already escalated/resolved/closed → 409.
/// Escalation moves NO money; it routes the dispute to mediation.
async fn escalate_dispute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<DisputeView>>> {
    let dispute = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    if dispute.status != "open" && dispute.status != "waiting_seller" {
        return Err(ApiError::Conflict(format!(
            "cannot escalate a dispute in status '{}'",
            dispute.status
        )));
    }
    // Guarded single-statement transition: an escalate racing a
    // resolve/close must not resurrect the dispute into mediation.
    let flipped = sqlx::query(
        "UPDATE disputes SET status = 'escalated', escalated_at = datetime('now'), \
         updated_at = datetime('now') \
         WHERE id = ? AND user_id = ? AND status IN ('open', 'waiting_seller')",
    )
    .bind(&id)
    .bind(&auth.user_id)
    .execute(&state.pool)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict(
            "cannot escalate a dispute that is no longer open".into(),
        ));
    }
    if let Some(sid) = &dispute.store_id {
        if let Ok(Some(owner)) = store_owner_id(&state.pool, sid).await {
            let order_number = order_number_for(&state.pool, &dispute.order_id).await;
            let _ = notify(
                &state.pool,
                &owner,
                "dispute",
                &format!(
                    "Buyer escalated the dispute on order {} to mediation",
                    order_number
                ),
                "",
                Some(&dispute.order_id),
                Some("/commerce.html?view=seller&tab=returns&sub=disputes"),
                Some("dispute_buyer_escalated"),
                &serde_json::json!({"order_number": order_number}),
            )
            .await;
        }
    }
    let view = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    Ok(Json(ApiResponse::new(view)))
}

/// POST /api/v1/disputes/:id/counter-offer/accept — the buyer accepts
/// the seller's counter-offer refund (slice B2, PK-E C-22). Resolves
/// the dispute as a refund of the offered amount, with the same
/// stock/coins handling as a seller refund resolution (stock
/// restored, spent coins refunded pro-rata; no real payment moves —
/// demo only, as everywhere else). Requires a pending counter-offer
/// and an order that is not cancelled.
async fn accept_counter_offer(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<DisputeView>>> {
    let dispute = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    if dispute.status == "resolved" || dispute.status == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    if dispute.counter_offer_status.as_deref() != Some("pending")
        || dispute.counter_offer_amount.is_none()
    {
        return Err(ApiError::Conflict(
            "there is no pending counter-offer to accept".into(),
        ));
    }
    // Loop 13 (BE-4): everything that decides money/stock/coins now
    // runs INSIDE a BEGIN IMMEDIATE transaction (the seller.rs BE-3 /
    // cart.rs Loop 11 pattern). Before, the resolved/pending checks
    // and the refund maths ran on the pool and the UPDATE inside a
    // deferred transaction was unguarded (`WHERE id = ?`), so
    // parallel accepts of the same counter-offer — or an accept
    // racing the seller's resolve — all passed the pre-check and
    // each refunded, restored stock and returned coins (test: 8 of
    // 8 won). BEGIN IMMEDIATE takes the write lock up front —
    // contenders queue on busy_timeout instead of racing, then the
    // in-tx re-check sees the winner's committed 'resolved' /
    // 'accepted' and 409s. The guarded UPDATE below is the belt to
    // that braces: even if a writer outside this path flips the
    // dispute first, a 0-row flip aborts before any money moves.
    // Returning early drops `tx`, rolling back (same pattern as the
    // seller resolve guard).
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let (status_now, offer_status_now, offer_amount_now): (String, Option<String>, Option<i64>) =
        sqlx::query_as(
            "SELECT status, counter_offer_status, counter_offer_amount \
         FROM disputes WHERE id = ?",
        )
        .bind(&id)
        .fetch_one(&mut *tx)
        .await?;
    if status_now == "resolved" || status_now == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    // Amount re-read in-tx: the seller may have revised the offer
    // (or the buyer rejected it) between the pre-check and the lock.
    let amount = match (offer_status_now.as_deref(), offer_amount_now) {
        (Some("pending"), Some(a)) => a,
        _ => {
            return Err(ApiError::Conflict(
                "there is no pending counter-offer to accept".into(),
            ));
        }
    };
    // Guarded flip first, then the shared refund path
    // (orders::apply_order_refund_in_tx — the same logic seller
    // resolve and admin resolve must use): it caps the amount at
    // the unrefunded goods total, rejects a cancelled order,
    // restores stock/decrements `sold` for the refunded fraction
    // only, and returns the pro-rata coins. Any error drops `tx`,
    // rolling the flip back with it.
    let flipped = sqlx::query(
        "UPDATE disputes SET status = 'resolved', resolution = 'refund', \
         resolution_note = 'Counter-offer accepted by buyer', refund_amount = ?, \
         counter_offer_status = 'accepted', resolved_at = datetime('now'), \
         updated_at = datetime('now') \
         WHERE id = ? AND status NOT IN ('resolved', 'closed') \
         AND counter_offer_status = 'pending'",
    )
    .bind(amount)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    super::orders::apply_order_refund_in_tx(&mut tx, &dispute.order_id, amount).await?;
    tx.commit().await?;
    if let Some(sid) = &dispute.store_id {
        if let Ok(Some(owner)) = store_owner_id(&state.pool, sid).await {
            let order_number = order_number_for(&state.pool, &dispute.order_id).await;
            let _ = notify(
                &state.pool,
                &owner,
                "dispute",
                &format!(
                    "Buyer accepted your counter-offer (৳{amount}) on order {}",
                    order_number
                ),
                "",
                Some(&dispute.order_id),
                Some("/commerce.html?view=seller&tab=returns&sub=disputes"),
                Some("dispute_counter_offer_accepted"),
                &serde_json::json!({"order_number": order_number, "amount": amount}),
            )
            .await;
        }
    }
    let view = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    Ok(Json(ApiResponse::new(view)))
}

/// POST /api/v1/disputes/:id/counter-offer/reject — the buyer rejects
/// the seller's counter-offer (slice B2, PK-E C-22). The dispute stays
/// open (same status) so the parties can keep negotiating or escalate.
async fn reject_counter_offer(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<DisputeView>>> {
    let dispute = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    if dispute.status == "resolved" || dispute.status == "closed" {
        return Err(ApiError::Conflict("dispute is already resolved".into()));
    }
    if dispute.counter_offer_status.as_deref() != Some("pending") {
        return Err(ApiError::Conflict(
            "there is no pending counter-offer to reject".into(),
        ));
    }
    // Loop 13 (BE-4): guarded flip, same race as accept — a reject
    // that passed the pre-check must not land after a parallel
    // accept/resolve commits and flip 'accepted' to 'rejected' on a
    // resolved dispute. Single statement, so the guard is atomic.
    let flipped = sqlx::query(
        "UPDATE disputes SET counter_offer_status = 'rejected', \
         updated_at = datetime('now') \
         WHERE id = ? AND status NOT IN ('resolved', 'closed') \
         AND counter_offer_status = 'pending'",
    )
    .bind(&id)
    .execute(&state.pool)
    .await?;
    if flipped.rows_affected() != 1 {
        return Err(ApiError::Conflict(
            "there is no pending counter-offer to reject".into(),
        ));
    }
    let view = fetch_dispute(&state.pool, &auth.user_id, &id).await?;
    Ok(Json(ApiResponse::new(view)))
}

/// POST /api/v1/disputes/:id/goods-received — the SELLER (store
/// owner) or an admin confirms returned goods are physically
/// back. Only then do pending-restock units enter inventory
/// (orders::receive_returned_goods); a delivered-order refund
/// alone never restocks. Buyer calling this is 403 — the buyer
/// cannot attest the seller received anything.
async fn goods_received(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    if auth.role != "seller" && auth.role != "admin" {
        return Err(ApiError::Forbidden(
            "only the seller can confirm goods received".into(),
        ));
    }
    let row = sqlx::query(
        "SELECT d.order_id, d.store_id, d.user_id AS buyer_id, d.return_state, \
                s.owner_user_id \
         FROM disputes d LEFT JOIN stores s ON s.id = d.store_id \
         WHERE d.id = ?",
    )
    .bind(&id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("dispute not found".into()))?;
    let owner: Option<String> = row.try_get("owner_user_id")?;
    if auth.role != "admin" && owner.as_deref() != Some(auth.user_id.as_str()) {
        return Err(ApiError::NotFound("dispute not found".into()));
    }
    let order_id: String = row.try_get("order_id")?;
    let buyer_id: String = row.try_get("buyer_id")?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    // FIX-WAVE-2 P1 state check, re-read in-tx: only a dispute
    // actually awaiting returned goods (refund) or with a
    // replacement created may confirm receipt. Before, ANY
    // dispute (open, rejected, already received) could restock
    // the order's pending units and flip its own state.
    let return_state: Option<String> =
        sqlx::query_scalar("SELECT return_state FROM disputes WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?
            .flatten();
    if !matches!(
        return_state.as_deref(),
        Some("awaiting_goods") | Some("replacement_created")
    ) {
        return Err(ApiError::Conflict(
            "no returned goods are awaiting receipt for this dispute".into(),
        ));
    }
    let restocked = super::orders::receive_returned_goods(&mut tx, &order_id).await?;
    if restocked == 0 {
        return Err(ApiError::Conflict(
            "no returned goods are awaiting receipt for this dispute".into(),
        ));
    }
    // Receipt is order-level (all pending units restock), so
    // every dispute on this order awaiting goods / with a
    // replacement clears together — none is left stuck in
    // awaiting_goods with a button that can only 409.
    // replacement_order_id is kept for the record.
    sqlx::query(
        "UPDATE disputes SET return_state = 'goods_received', \
                goods_received_at = datetime('now'), \
                updated_at = datetime('now') \
         WHERE order_id = ? \
           AND return_state IN ('awaiting_goods', 'replacement_created')",
    )
    .bind(&order_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let order_number = order_number_for(&state.pool, &order_id).await;
    let _ = notify(
        &state.pool,
        &buyer_id,
        "dispute",
        &format!("Seller received your returned goods for order {order_number}"),
        "",
        Some(&order_id),
        Some("/commerce.html?view=orders&tab=disputes"),
        Some("dispute_goods_received"),
        &serde_json::json!({"order_number": order_number}),
    )
    .await;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "dispute_id": id,
        "order_id": order_id,
        "return_state": "goods_received",
        "restocked_units": restocked,
    }))))
}

// ---------------------------------------------------------------------------
// Tests (temp SQLite via migrations — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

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
        let dir = std::env::temp_dir().join(format!("nook-w6-disputes-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        for (id, email) in [("u1", "a@t"), ("u2", "b@t")] {
            sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES (?,?,'x','A','buyer')")
                .bind(id).bind(email).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES ('s1','u1','S','s','marketplace','active')")
            .execute(&pool).await.unwrap();
        // u1: one disputable order (placed) + one cancelled order.
        // u2: one order (foreign to u1).
        sqlx::query("INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) VALUES ('o1','u1','s1','N-1','placed',100,100), ('o2','u1','s1','N-2','cancelled',100,100), ('o3','u2','s1','N-3','placed',100,100), ('o4','u1','s1','N-4','completed',100,100), ('o5','u1','s1','N-5','completed',100,100), ('o6','u1','s1','N-6','completed',100,100)")
            .execute(&pool).await.unwrap();
        // o4 delivered just now (inside the 15-day window); o5 delivered
        // 20 days ago (general window expired, 90-day non-receipt open);
        // o6 delivered 100 days ago (both windows over).
        sqlx::query("INSERT INTO order_status_history (id, order_id, status, at) VALUES ('h4','o4','delivered',datetime('now')), ('h5','o5','delivered',datetime('now','-20 days')), ('h6','o6','delivered',datetime('now','-100 days'))")
            .execute(&pool).await.unwrap();
        (pool, TestDir(dir))
    }

    fn req(order_id: &str) -> CreateDisputeRequest {
        CreateDisputeRequest {
            order_id: order_id.to_string(),
            dispute_type: "damaged".to_string(),
            reason: "arrived broken".to_string(),
            evidence_urls: vec![],
        }
    }

    #[test]
    fn evidence_urls_require_host_and_dedupe_l42() {
        // Loop 42 (E3 P3): bare `https://` stored + dupes twice.
        for bad in [
            "https://",
            "http://",
            "https:///proof.jpg",
            "https://?x=1",
            "https://exa mple.com/x.jpg",
            "javascript:alert(1)",
            "ftp://example.com/x.jpg",
            "example.com/proof.jpg",
            "//example.com/proof.jpg",
            "https://example.com:99999/x.jpg",
            "https://user@example.com/x.jpg",
            "",
        ] {
            assert!(
                clean_evidence_urls(&[bad.to_string()], 10).is_err(),
                "bad={bad}"
            );
        }
        let out = clean_evidence_urls(
            &[
                " https://Example.com/proof1.jpg ".to_string(),
                "https://example.com/proof1.jpg".to_string(),
                "https://example.com/proof2.jpg".to_string(),
                "https://example.com/proof2.jpg".to_string(),
            ],
            10,
        )
        .unwrap();
        assert_eq!(
            out,
            vec![
                "https://Example.com/proof1.jpg".to_string(),
                "https://example.com/proof2.jpg".to_string()
            ]
        );
        assert!(clean_evidence_urls(&vec!["https://e.com/x".to_string(); 11], 10).is_err());
    }

    #[tokio::test]
    async fn disputes_strict_params_l42() {
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        for (k, v) in [("bogus", "1"), ("sort", "banana"), ("limit", "5")] {
            let err = list_disputes(
                State(state.clone()),
                buyer_auth(),
                Query(Pagination::default()),
                Query(vec![(k.into(), v.into())]),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{k}: {err}");
        }
    }

    #[tokio::test]
    async fn create_on_own_placed_order_is_open() {
        let (pool, _dir) = test_pool().await;
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        assert_eq!(view.status, "open");
        assert_eq!(view.order_id, "o1");
        assert_eq!(view.dispute_type, "damaged");
    }

    #[tokio::test]
    async fn new_dispute_notifies_seller_returns_disputes_tab_l11() {
        // L11 P2: opening a dispute notifies the store owner with a
        // target on the seller Returns & disputes tab — never the dead
        // /seller/disputes/<uuid> URL.
        let (pool, _dir) = test_pool().await;
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        let target: Option<String> = sqlx::query_scalar(
            "SELECT target_url FROM notifications WHERE user_id = 'u1' AND kind = 'dispute' \
             AND title LIKE 'New dispute%'",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        assert_eq!(
            target.as_deref(),
            Some("/commerce.html?view=seller&tab=returns&sub=disputes"),
            "new-dispute notification must land on the seller Returns & disputes tab"
        );
        let _ = view;
    }

    #[tokio::test]
    async fn dispute_on_foreign_order_is_404() {
        let (pool, _dir) = test_pool().await;
        let err = create_dispute_row(&pool, "u1", &req("o3"))
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::NotFound(_)),
            "foreign order must be 404, got {err}"
        );
    }

    #[tokio::test]
    async fn dispute_on_cancelled_order_is_conflict() {
        let (pool, _dir) = test_pool().await;
        let err = create_dispute_row(&pool, "u1", &req("o2"))
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(_)),
            "cancelled order must be 409, got {err}"
        );
    }

    #[tokio::test]
    async fn invalid_type_and_empty_reason_are_400() {
        let (pool, _dir) = test_pool().await;
        let mut bad = req("o1");
        bad.dispute_type = "lost".to_string();
        assert!(matches!(
            create_dispute_row(&pool, "u1", &bad).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad2 = req("o1");
        bad2.reason = "   ".to_string();
        assert!(matches!(
            create_dispute_row(&pool, "u1", &bad2).await.unwrap_err(),
            ApiError::BadRequest(_)
        ));
    }

    #[tokio::test]
    async fn bangla_reason_and_message_caps_count_chars_not_bytes() {
        // Full-scan 2026-12-06 (W23-M4): a Bangla char is ~3 bytes, so
        // the old byte caps cut Bangla text at ~666 chars instead of
        // the intended 2000.
        let (pool, _dir) = test_pool().await;
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        // 1000 Bangla chars (~3000 bytes) is inside the 2000-char cap.
        let mut ok = req("o1");
        ok.reason = "অ".repeat(1000);
        let view = create_dispute_row(&pool, "u1", &ok).await.unwrap();
        assert_eq!(view.status, "open");
        // 2001 Bangla chars is over the cap.
        let mut over = req("o1");
        over.reason = "অ".repeat(2001);
        let err = create_dispute_row(&pool, "u1", &over).await.unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("too long"));
        // Same for the reply message cap (the dispute is open).
        let replied = reply_dispute(
            State(state.clone()),
            auth.clone(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "অ".repeat(1000),
            }),
        )
        .await
        .unwrap();
        assert_eq!(replied.0.data.status, "open");
        let err = reply_dispute(
            State(state.clone()),
            auth.clone(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "অ".repeat(2001),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        assert!(err.to_string().contains("too long"));
    }

    #[tokio::test]
    async fn completed_inside_window_is_disputable_expired_is_not() {
        let (pool, _dir) = test_pool().await;
        let view = create_dispute_row(&pool, "u1", &req("o4")).await.unwrap();
        assert_eq!(view.status, "open");
        assert_eq!(view.resolution, None);
        // Slice B2 (X-09): the 5-day seller-response clock starts at
        // creation, and the dispute carries it.
        let due = view.response_due_at.clone().expect("response_due_at set");
        let due = NaiveDateTime::parse_from_str(&due, "%Y-%m-%d %H:%M:%S").unwrap();
        let diff = due - Utc::now().naive_utc();
        assert!(
            diff.num_hours() >= 119 && diff.num_hours() <= 121,
            "response_due_at must be ~5 days out, got {diff:?}"
        );
        // o5 is 20 days out: a general-issue dispute is past the
        // 15-day window → 409, but a non-receipt dispute is inside
        // the 90-day window → open.
        let err = create_dispute_row(&pool, "u1", &req("o5"))
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(_)),
            "completed past the 15-day window must be 409, got {err}"
        );
        let mut not_received = req("o5");
        not_received.dispute_type = "not_received".to_string();
        let view = create_dispute_row(&pool, "u1", &not_received)
            .await
            .unwrap();
        assert_eq!(view.status, "open");
        // o6 is 100 days out: even non-receipt is past 90 days → 409.
        let mut too_late = req("o6");
        too_late.dispute_type = "not_received".to_string();
        let err = create_dispute_row(&pool, "u1", &too_late)
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(_)),
            "non-receipt past 90 days must be 409, got {err}"
        );
    }

    #[tokio::test]
    async fn second_open_dispute_on_same_order_is_409() {
        let (pool, _dir) = test_pool().await;
        create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        let err = create_dispute_row(&pool, "u1", &req("o1"))
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(_)),
            "duplicate open dispute must be 409, got {err}"
        );
    }

    #[tokio::test]
    async fn buyer_reply_moves_waiting_seller_to_open() {
        let (pool, _dir) = test_pool().await;
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        // Seller replied (simulated): waiting_seller.
        sqlx::query("UPDATE disputes SET status = 'waiting_seller' WHERE id = ?")
            .bind(&view.id)
            .execute(&pool)
            .await
            .unwrap();
        let replied = reply_dispute(
            State(state.clone()),
            auth.clone(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "It arrived dented, see photos".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(replied.0.data.status, "open");
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM dispute_messages WHERE dispute_id = ? AND author_role = 'buyer'",
        )
        .bind(&view.id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(n, 1);
    }

    #[tokio::test]
    async fn buyer_reply_notifies_seller_returns_disputes_tab_l11() {
        // L11 P2: a buyer reply notifies the store owner with the
        // seller Returns & disputes tab target.
        let (pool, _dir) = test_pool().await;
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        sqlx::query("UPDATE disputes SET status = 'waiting_seller' WHERE id = ?")
            .bind(&view.id)
            .execute(&pool)
            .await
            .unwrap();
        let _ = reply_dispute(
            State(state.clone()),
            auth.clone(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "It arrived dented, see photos".into(),
            }),
        )
        .await
        .unwrap();
        let target: Option<String> = sqlx::query_scalar(
            "SELECT target_url FROM notifications WHERE user_id = 'u1' AND kind = 'dispute' \
             AND title LIKE 'Buyer replied%' ORDER BY rowid DESC LIMIT 1",
        )
        .fetch_optional(&pool)
        .await
        .unwrap();
        assert_eq!(
            target.as_deref(),
            Some("/commerce.html?view=seller&tab=returns&sub=disputes")
        );
    }

    #[tokio::test]
    async fn dispute_notifications_show_order_number_not_uuid_l3() {
        // Loop 3, E4 P2: create + buyer reply + buyer escalate each
        // notify with the human order number (N-1), never the raw
        // order id (o1) — in the stored title, the stored params, and
        // the EN/BN template rendering of those params.
        let (pool, _dir) = test_pool().await;
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        let _ = reply_dispute(
            State(state.clone()),
            auth.clone(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "It arrived dented, see photos".into(),
            }),
        )
        .await
        .unwrap();
        let _ = escalate_dispute(State(state.clone()), auth.clone(), Path(view.id.clone()))
            .await
            .unwrap();
        let rows: Vec<(String, String, String)> = sqlx::query_as(
            "SELECT title, params, template_key FROM notifications \
             WHERE user_id = 'u1' AND kind = 'dispute' ORDER BY rowid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(rows.len(), 3, "create + reply + escalate notify once each");
        for (title, params, key) in &rows {
            assert!(
                title.contains("N-1"),
                "{key} stored title must show the order number, got: {title}"
            );
            assert!(
                !title.contains("o1"),
                "{key} stored title must not leak the raw order id, got: {title}"
            );
            assert!(
                params.contains("\"order_number\":\"N-1\""),
                "{key} stored params must carry the order number, got: {params}"
            );
            assert!(
                !params.contains("o1"),
                "{key} stored params must not leak the raw order id, got: {params}"
            );
            let parsed: serde_json::Value = serde_json::from_str(params).unwrap();
            for lang in ["en", "bn"] {
                let (rendered, _) =
                    crate::notif_templates::render_template(key, &parsed, lang).unwrap();
                assert!(
                    rendered.contains("N-1"),
                    "{key} [{lang}] rendering must show the order number, got: {rendered}"
                );
                assert!(
                    !rendered.contains("o1"),
                    "{key} [{lang}] rendering must not leak the raw order id, got: {rendered}"
                );
            }
        }
    }

    fn buyer_auth() -> AuthUser {
        AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        }
    }

    fn test_state(pool: SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    #[tokio::test]
    async fn messages_endpoint_returns_thread() {
        // Slice B2: GET /disputes/:id/messages (was stored, never readable).
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        let _ = reply_dispute(
            State(state.clone()),
            buyer_auth(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "It arrived dented".into(),
            }),
        )
        .await
        .unwrap();
        let page = list_messages(
            State(state.clone()),
            buyer_auth(),
            Path(view.id.clone()),
            Query(Pagination::default()),
        )
        .await
        .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].author_role, "buyer");
        assert_eq!(page.items[0].body, "It arrived dented");
        // A stranger gets 404, not the thread.
        let stranger = AuthUser {
            user_id: "u2".into(),
            email: "b@t".into(),
            role: "buyer".into(),
        };
        assert!(matches!(
            list_messages(
                State(state.clone()),
                stranger,
                Path(view.id.clone()),
                Query(Pagination::default()),
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
    }

    #[tokio::test]
    async fn escalate_and_auto_escalate() {
        // Slice B2 (PK-E C-22): buyer escalate + 5-day auto-escalation.
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        let escalated = escalate_dispute(State(state.clone()), buyer_auth(), Path(view.id.clone()))
            .await
            .unwrap();
        assert_eq!(escalated.data.status, "escalated");
        assert!(escalated.data.escalated_at.is_some());
        // Second escalate → 409.
        assert!(matches!(
            escalate_dispute(State(state.clone()), buyer_auth(), Path(view.id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Auto-escalation: a dispute past its response clock with no
        // seller response escalates on read.
        let view2 = create_dispute_row(&pool, "u1", &req("o4")).await.unwrap();
        sqlx::query("UPDATE disputes SET response_due_at = datetime('now', '-1 day') WHERE id = ?")
            .bind(&view2.id)
            .execute(&pool)
            .await
            .unwrap();
        let got = get_dispute(State(state.clone()), buyer_auth(), Path(view2.id.clone()))
            .await
            .unwrap();
        assert_eq!(got.data.dispute.status, "escalated");
        // A seller reply stops the clock: a fresh dispute with a
        // seller message stays open even past its response clock.
        let mut not_received = req("o5");
        not_received.dispute_type = "not_received".to_string();
        let view3 = create_dispute_row(&pool, "u1", &not_received)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO dispute_messages (id, dispute_id, author_role, body) \
             VALUES (?, ?, 'seller', 'We are checking')",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&view3.id)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("UPDATE disputes SET response_due_at = datetime('now', '-1 day') WHERE id = ?")
            .bind(&view3.id)
            .execute(&pool)
            .await
            .unwrap();
        let got = get_dispute(State(state.clone()), buyer_auth(), Path(view3.id.clone()))
            .await
            .unwrap();
        assert_eq!(got.data.dispute.status, "open");
    }

    #[tokio::test]
    async fn list_disputes_escalates_overdue_and_skips_write_when_none() {
        // Loop 4 (S4-BE-2, E4): the list path auto-escalates an overdue
        // dispute — and when nothing is overdue the pre-check must not
        // change anything (the old code opened a write transaction on
        // every read, which serialized the disputes list under load).
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        sqlx::query("UPDATE disputes SET response_due_at = datetime('now', '-1 day') WHERE id = ?")
            .bind(&view.id)
            .execute(&pool)
            .await
            .unwrap();
        let page = list_disputes(
            State(state.clone()),
            buyer_auth(),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap();
        assert_eq!(page.items.len(), 1);
        assert_eq!(page.items[0].status, "escalated");
        // Second list: nothing overdue now — statuses untouched, and
        // the pre-check path returns 0 escalations.
        assert_eq!(escalate_overdue_disputes(&pool).await.unwrap(), 0);
        let page = list_disputes(
            State(state.clone()),
            buyer_auth(),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap();
        assert_eq!(page.items[0].status, "escalated");
    }

    #[tokio::test]
    async fn counter_offer_accept_and_reject() {
        // Slice B2 (PK-E C-22): seller proposes, buyer accepts (refund
        // recorded) or rejects (dispute stays open).
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        // Accept path.
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        // P1-8: refunds need a delivered order (unshipped = full
        // refund + cancel only), so deliver o1 before accepting.
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = 'o1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE disputes SET counter_offer_amount = 40, counter_offer_by = 'seller', \
             counter_offer_status = 'pending' WHERE id = ?",
        )
        .bind(&view.id)
        .execute(&pool)
        .await
        .unwrap();
        let accepted =
            accept_counter_offer(State(state.clone()), buyer_auth(), Path(view.id.clone()))
                .await
                .unwrap();
        assert_eq!(accepted.data.status, "resolved");
        assert_eq!(accepted.data.resolution.as_deref(), Some("refund"));
        assert_eq!(accepted.data.refund_amount, Some(40));
        assert_eq!(
            accepted.data.counter_offer_status.as_deref(),
            Some("accepted")
        );
        let refund_total: i64 =
            sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = 'o1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(refund_total, 40);
        // Accept with no pending offer → 409.
        assert!(matches!(
            accept_counter_offer(State(state.clone()), buyer_auth(), Path(view.id.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Reject path (fresh dispute on o4).
        let view2 = create_dispute_row(&pool, "u1", &req("o4")).await.unwrap();
        sqlx::query(
            "UPDATE disputes SET counter_offer_amount = 30, counter_offer_by = 'seller', \
             counter_offer_status = 'pending' WHERE id = ?",
        )
        .bind(&view2.id)
        .execute(&pool)
        .await
        .unwrap();
        let rejected =
            reject_counter_offer(State(state.clone()), buyer_auth(), Path(view2.id.clone()))
                .await
                .unwrap();
        assert_eq!(rejected.data.status, "open");
        assert_eq!(
            rejected.data.counter_offer_status.as_deref(),
            Some("rejected")
        );
    }

    #[tokio::test]
    async fn parallel_accept_counter_offer_refunds_once() {
        // Loop 13 (BE-4): mirror of BE-3's seller resolve race on the
        // buyer side. The resolved/pending checks and refund maths
        // used to run only BEFORE the transaction and the UPDATE
        // inside it was unguarded, so parallel accepts of the same
        // counter-offer all passed the pre-check and each refunded,
        // restored stock and returned coins. Now exactly one wins;
        // the rest get 409 and money/stock/coins move exactly once.
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        // o1: goods ৳100, spent 50 coins (coins_discount 0).
        sqlx::query("UPDATE orders SET coins_used = 50 WHERE id = 'o1'")
            .execute(&pool)
            .await
            .unwrap();
        // Product: 8 left of 10 after this order took 2.
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, sold) \
             VALUES ('p1', 's1', 'women', 'Race Scarf', 50, 50, 8, 2)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi1', 'o1', 'p1', 'Race Scarf', 50, 2, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        // P1-8: refunds need a delivered order (unshipped = full
        // refund + cancel only), so deliver o1 before accepting.
        sqlx::query("UPDATE orders SET status = 'delivered' WHERE id = 'o1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "UPDATE disputes SET counter_offer_amount = 40, counter_offer_by = 'seller', \
             counter_offer_status = 'pending' WHERE id = ?",
        )
        .bind(&view.id)
        .execute(&pool)
        .await
        .unwrap();

        let mut handles = Vec::new();
        for _ in 0..8 {
            let state = state.clone();
            let dispute_id = view.id.clone();
            handles.push(tokio::spawn(async move {
                accept_counter_offer(State(state), buyer_auth(), Path(dispute_id)).await
            }));
        }
        let mut wins = 0;
        let mut conflicts = 0;
        let mut other_errors = Vec::new();
        for h in handles {
            match h.await.expect("accept task panicked") {
                Ok(accepted) => {
                    wins += 1;
                    assert_eq!(accepted.data.refund_amount, Some(40));
                }
                Err(ApiError::Conflict(_)) => conflicts += 1,
                Err(e) => other_errors.push(format!("{e:?}")),
            }
        }
        assert_eq!(wins, 1, "exactly one parallel accept may win");
        assert_eq!(conflicts, 7, "losers must be 409, other: {other_errors:?}");
        assert!(other_errors.is_empty());
        let refund_total: i64 =
            sqlx::query_scalar("SELECT refund_total FROM orders WHERE id = 'o1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(refund_total, 40, "refund must land exactly once");
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        // Proportional: a ৳40 refund on a ৳100, 2-unit line
        // restores floor(2 * 40/100) = 0 units (the old code
        // restored the full line on any refund). Stock stays 8.
        assert_eq!(stock, 8, "partial refund must not restore the full line");
        let refunded_coins: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta), 0) FROM coins_ledger \
             WHERE order_id = 'o1' AND reason = 'refund'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        // Pro-rata: 50 coins * ৳40 / ৳100 unrefunded goods = 20, once.
        assert_eq!(refunded_coins, 20, "coins must be returned exactly once");
    }

    #[tokio::test]
    async fn buyer_reply_rate_limited_per_user_l17() {
        // Loop 17 (item 11 / E8 §12): buyer replies were unlimited —
        // each inserts a row + a seller notification (spam vector).
        // Cap is DISPUTE_REPLY_PER_MIN per user per minute, keyed by
        // user id (rotating disputes must not bypass), and a rejected
        // reply creates no message row and no notification. The
        // limiter is process-global, so this test uses unique user
        // ids — the shared u1 bucket other tests draw on is untouched.
        assert_eq!(DISPUTE_REPLY_PER_MIN, 20);
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        let suffix = uuid::Uuid::new_v4().simple().to_string();
        let spammer = format!("spam-{suffix}");
        let other = format!("other-{suffix}");
        for (id, email) in [
            (spammer.as_str(), format!("spam-{suffix}@t")),
            (other.as_str(), format!("other-{suffix}@t")),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?,?,'x','A','buyer')",
            )
            .bind(id)
            .bind(&email)
            .execute(&pool)
            .await
            .unwrap();
        }
        // Spammer: two orders/disputes (rotation check). Other: one.
        let (o_a, o_b, o_c) = (
            format!("ord-a-{suffix}"),
            format!("ord-b-{suffix}"),
            format!("ord-c-{suffix}"),
        );
        for (oid, uid, num) in [
            (o_a.as_str(), spammer.as_str(), format!("N-a-{suffix}")),
            (o_b.as_str(), spammer.as_str(), format!("N-b-{suffix}")),
            (o_c.as_str(), other.as_str(), format!("N-c-{suffix}")),
        ] {
            sqlx::query(
                "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
                 VALUES (?,?,'s1',?,'placed',100,100)",
            )
            .bind(oid)
            .bind(uid)
            .bind(&num)
            .execute(&pool)
            .await
            .unwrap();
        }
        let dispute_a = create_dispute_row(&pool, &spammer, &req(&o_a))
            .await
            .unwrap();
        let dispute_b = create_dispute_row(&pool, &spammer, &req(&o_b))
            .await
            .unwrap();
        let dispute_c = create_dispute_row(&pool, &other, &req(&o_c)).await.unwrap();
        let auth_for = |uid: &str| AuthUser {
            user_id: uid.to_string(),
            email: "x@t".into(),
            role: "buyer".into(),
        };
        let reply = |uid: String, dispute_id: String| {
            let state = state.clone();
            async move {
                reply_dispute(
                    State(state),
                    auth_for(&uid),
                    Path(dispute_id),
                    Json(ReplyDisputeRequest {
                        message: "any update?".into(),
                    }),
                )
                .await
            }
        };
        // Under the limit: the full allowance succeeds, normal flow.
        for i in 0..DISPUTE_REPLY_PER_MIN {
            let replied = reply(spammer.clone(), dispute_a.id.clone())
                .await
                .unwrap_or_else(|e| panic!("reply {} of allowance must pass: {e:?}", i + 1));
            assert_eq!(replied.data.status, "open");
        }
        let counts = |pool: SqlitePool| async move {
            let messages: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM dispute_messages WHERE author_role = 'buyer'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            let notifications: i64 = sqlx::query_scalar(
                "SELECT COUNT(*) FROM notifications WHERE kind = 'dispute' \
                 AND title LIKE 'Buyer replied%'",
            )
            .fetch_one(&pool)
            .await
            .unwrap();
            (messages, notifications)
        };
        assert_eq!(
            counts(pool.clone()).await,
            (
                i64::from(DISPUTE_REPLY_PER_MIN),
                i64::from(DISPUTE_REPLY_PER_MIN)
            ),
            "each allowed reply inserts one row + one seller notification"
        );
        // Over the limit: 429, and no extra row or notification —
        // on the same dispute AND on a second dispute (user-keyed).
        for dispute_id in [dispute_a.id.clone(), dispute_b.id.clone()] {
            let err = reply(spammer.clone(), dispute_id).await.unwrap_err();
            assert!(
                matches!(err, ApiError::TooManyRequests(..)),
                "reply over the limit must be 429, got {err:?}"
            );
        }
        assert_eq!(
            counts(pool.clone()).await,
            (
                i64::from(DISPUTE_REPLY_PER_MIN),
                i64::from(DISPUTE_REPLY_PER_MIN)
            ),
            "rejected replies must create no row and no notification"
        );
        // A different user is unaffected by the spammer's bucket.
        let replied = reply(other.clone(), dispute_c.id.clone()).await.unwrap();
        assert_eq!(replied.data.status, "open");
        assert_eq!(
            counts(pool.clone()).await,
            (
                i64::from(DISPUTE_REPLY_PER_MIN) + 1,
                i64::from(DISPUTE_REPLY_PER_MIN) + 1
            )
        );
    }

    #[tokio::test]
    async fn delivered_order_dispute_window_and_clock_not_resettable() {
        let (pool, _dir) = test_pool().await;
        // o7: delivered 20 days ago, then a completed row today
        // (confirm-receipt) — the later row must not reset the
        // 15-day general clock. o8: delivered 100 days ago.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o7','u1','s1','N-7','delivered',100,100), \
                    ('o8','u1','s1','N-8','delivered',100,100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_status_history (id, order_id, status, at) VALUES \
             ('h7a','o7','delivered',datetime('now','-20 days')), \
             ('h7b','o7','completed',datetime('now')), \
             ('h8','o8','delivered',datetime('now','-100 days'))",
        )
        .execute(&pool)
        .await
        .unwrap();
        // General issue on o7: past 15 days from first delivery.
        let err = create_dispute_row(&pool, "u1", &req("o7"))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // Non-receipt on o7: still inside 90 days.
        let mut nr = req("o7");
        nr.dispute_type = "not_received".to_string();
        assert_eq!(
            create_dispute_row(&pool, "u1", &nr).await.unwrap().status,
            "open"
        );
        // o8 delivered is not disputable forever, even non-receipt.
        let mut late = req("o8");
        late.dispute_type = "not_received".to_string();
        let err = create_dispute_row(&pool, "u1", &late).await.unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
    }

    #[tokio::test]
    async fn reply_and_escalate_cannot_resurrect_resolved_dispute() {
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        sqlx::query("UPDATE disputes SET status = 'resolved' WHERE id = ?")
            .bind(&view.id)
            .execute(&pool)
            .await
            .unwrap();
        let err = reply_dispute(
            State(state.clone()),
            buyer_auth(),
            Path(view.id.clone()),
            Json(ReplyDisputeRequest {
                message: "hello?".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let err = escalate_dispute(State(state), buyer_auth(), Path(view.id.clone()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let (status, messages): (String, i64) = sqlx::query_as(
            "SELECT status, (SELECT COUNT(*) FROM dispute_messages WHERE dispute_id = ?) \
             FROM disputes WHERE id = ?",
        )
        .bind(&view.id)
        .bind(&view.id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(status, "resolved");
        assert_eq!(messages, 0, "rejected reply must not store a message");
    }

    #[tokio::test]
    async fn goods_received_state_check_and_second_partial_reset_fix_wave_2() {
        // FIX-WAVE-2 P1 (3): goods-received only from
        // awaiting_goods/replacement_created; a second partial
        // return after receipt re-arms awaiting_goods.
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        sqlx::query("UPDATE orders SET status = 'delivered', sold_counted = 1 WHERE id = 'o1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, sold) \
             VALUES ('p1', 's1', 'women', 'Scarf', 50, 50, 8, 2)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi1', 'o1', 'p1', 'Scarf', 50, 2, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let seller = AuthUser {
            user_id: "u1".into(),
            email: "s@t".into(),
            role: "seller".into(),
        };
        let refund_via_offer = |amount: i64| {
            let pool = pool.clone();
            let state = state.clone();
            async move {
                let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
                sqlx::query(
                    "UPDATE disputes SET counter_offer_amount = ?, counter_offer_by = 'seller', \
                     counter_offer_status = 'pending' WHERE id = ?",
                )
                .bind(amount)
                .bind(&view.id)
                .execute(&pool)
                .await
                .unwrap();
                accept_counter_offer(State(state), buyer_auth(), Path(view.id.clone()))
                    .await
                    .unwrap();
                view.id
            }
        };
        // Partial 50: 1 unit pending, dispute awaiting_goods.
        let d1 = refund_via_offer(50).await;
        let rs: Option<String> =
            sqlx::query_scalar("SELECT return_state FROM disputes WHERE id = ?")
                .bind(&d1)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(rs.as_deref(), Some("awaiting_goods"));
        // An OPEN dispute on the same order cannot confirm
        // receipt / restock the pending unit.
        let open = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        let err = goods_received(State(state.clone()), seller.clone(), Path(open.id.clone()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 8, "open dispute must not restock");
        sqlx::query("UPDATE disputes SET status = 'closed' WHERE id = ?")
            .bind(&open.id)
            .execute(&pool)
            .await
            .unwrap();
        // The awaiting dispute confirms: restock 1, state flips.
        let received = goods_received(State(state.clone()), seller.clone(), Path(d1.clone()))
            .await
            .unwrap();
        assert_eq!(received.data["restocked_units"], 1);
        // Repeat confirmation: state check 409s.
        assert!(matches!(
            goods_received(State(state.clone()), seller.clone(), Path(d1.clone()))
                .await
                .unwrap_err(),
            ApiError::Conflict(_)
        ));
        // Second partial return (remaining 50): new dispute
        // re-arms awaiting_goods with goods_received_at cleared,
        // and its goods-received restocks the last unit.
        let d2 = refund_via_offer(50).await;
        let (rs, received_at): (Option<String>, Option<String>) =
            sqlx::query_as("SELECT return_state, goods_received_at FROM disputes WHERE id = ?")
                .bind(&d2)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(rs.as_deref(), Some("awaiting_goods"));
        assert!(received_at.is_none());
        let received = goods_received(State(state.clone()), seller.clone(), Path(d2))
            .await
            .unwrap();
        assert_eq!(received.data["restocked_units"], 1);
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 10);
    }

    #[tokio::test]
    async fn sequential_partial_refunds_restore_stock_and_coins_once_total() {
        // 2 units, goods ৳100, 50 coins used; stock 8/10, sold 2
        // (legacy counted sale). Refund 40 then 60: units park in
        // pending restock (stock stays 8) until goods received,
        // sold ends 0, coins 20 + 30 = 50 total.
        let (pool, _dir) = test_pool().await;
        let state = test_state(pool.clone());
        // P1-8: partial refunds need a delivered order.
        sqlx::query("UPDATE orders SET coins_used = 50, status = 'delivered', sold_counted = 1 WHERE id = 'o1'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, sold) \
             VALUES ('p1', 's1', 'women', 'Scarf', 50, 50, 8, 2)",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('oi1', 'o1', 'p1', 'Scarf', 50, 2, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        for offer in [40, 60] {
            let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
            sqlx::query(
                "UPDATE disputes SET counter_offer_amount = ?, counter_offer_by = 'seller', \
                 counter_offer_status = 'pending' WHERE id = ?",
            )
            .bind(offer)
            .bind(&view.id)
            .execute(&pool)
            .await
            .unwrap();
            accept_counter_offer(State(state.clone()), buyer_auth(), Path(view.id))
                .await
                .unwrap();
            let (stock, sold): (i64, i64) =
                sqlx::query_as("SELECT stock, sold FROM products WHERE id = 'p1'")
                    .fetch_one(&pool)
                    .await
                    .unwrap();
            if offer == 40 {
                assert_eq!((stock, sold), (8, 2), "40% refund parks 0 of 2 units");
            } else {
                assert_eq!(
                    (stock, sold),
                    (8, 0),
                    "full refund parks both units pending goods"
                );
            }
        }
        let refunded_coins: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(delta),0) FROM coins_ledger \
             WHERE order_id = 'o1' AND reason = 'refund'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(refunded_coins, 50);
        // Seller confirms goods back: stock rises exactly once.
        let seller = AuthUser {
            user_id: "u1".into(),
            email: "s@t".into(),
            role: "seller".into(),
        };
        let dispute_id: String = sqlx::query_scalar(
            "SELECT id FROM disputes WHERE order_id = 'o1' ORDER BY created_at DESC, rowid DESC LIMIT 1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        let received = goods_received(
            State(state.clone()),
            seller.clone(),
            Path(dispute_id.clone()),
        )
        .await
        .unwrap();
        assert_eq!(received.data["restocked_units"], 2);
        let stock: i64 = sqlx::query_scalar("SELECT stock FROM products WHERE id = 'p1'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(stock, 10);
        // Second confirmation: nothing pending, 409, no double restock.
        assert!(goods_received(State(state), seller, Path(dispute_id))
            .await
            .is_err());
    }

    #[tokio::test]
    async fn dispute_creation_throttle_and_reopen_limit() {
        // Orders P2: at most DISPUTES_PER_ORDER_MAX filings per
        // order over its lifetime, and at most
        // DISPUTE_CREATES_PER_HOUR per user per rolling hour.
        let (pool, _dir) = test_pool().await;
        // Reopen limit: resolve each filing, the 4th is a 409.
        for _ in 0..DISPUTES_PER_ORDER_MAX {
            let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
            sqlx::query("UPDATE disputes SET status = 'resolved' WHERE id = ?")
                .bind(&view.id)
                .execute(&pool)
                .await
                .unwrap();
        }
        let err = create_dispute_row(&pool, "u1", &req("o1"))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        assert!(err.to_string().contains("already had"), "{err}");
        // Hourly throttle: seed the allowance as already filed on
        // other orders, then a fresh order's filing is a 429 and
        // inserts nothing.
        for i in 0..DISPUTE_CREATES_PER_HOUR {
            sqlx::query(
                "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
                 VALUES (?, 'u1', 's1', ?, 'placed', 100, 100)",
            )
            .bind(format!("o-throttle-{i}"))
            .bind(format!("N-throttle-{i}"))
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query(
                "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, evidence_urls) \
                 VALUES (?, ?, 'u1', 's1', 'damaged', 'resolved', 'x', '[]')",
            )
            .bind(format!("d-throttle-{i}"))
            .bind(format!("o-throttle-{i}"))
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('o-fresh', 'u1', 's1', 'N-fresh', 'placed', 100, 100)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let err = create_dispute_row(&pool, "u1", &req("o-fresh"))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)), "{err:?}");
        let filed: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM disputes WHERE order_id = 'o-fresh'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(filed, 0);
    }
}
