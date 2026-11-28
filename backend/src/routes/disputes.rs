//! Buyer disputes (W6, buyer side only).
//!
//! A buyer may open a dispute only on their OWN order, and only while the
//! order is `placed | confirmed | shipped | delivered`, or `completed`
//! while inside the 7-day buyer-protection window after delivery (not
//! `cancelled`, not `completed` past the window). Foreign orders answer
//! 404 (existence is not leaked). New disputes start `open`. At most one
//! open dispute per order. The buyer replies via
//! `POST /disputes/:id/reply` (`waiting_seller` → `open`); messages are
//! stored in `dispute_messages`. Seller replies / status changes belong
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
use crate::state::AppState;

use super::notifications::{notify, store_owner_id};

/// Order statuses a dispute may be opened on. `completed` is allowed
/// only while inside the 7-day buyer-protection window (B5-06 — aligns
/// with `protection()` in orders.rs, which advertises `dispute` for
/// delivered/completed while covered).
const DISPUTABLE_STATUSES: [&str; 5] = ["placed", "confirmed", "shipped", "delivered", "completed"];

/// Buyer-protection window after delivery (must match orders.rs).
const PROTECTION_DAYS: i64 = 7;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/disputes", get(list_disputes).post(create_dispute))
        .route("/api/v1/disputes/:id", get(get_dispute))
        .route("/api/v1/disputes/:id/reply", post(reply_dispute))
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
    pub created_at: String,
    pub updated_at: String,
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
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
    })
}

const DISPUTE_COLS: &str = "id, order_id, store_id, type, status, reason, \
    evidence_urls, seller_reply, resolution, resolution_note, refund_amount, \
    resolved_at, created_at, updated_at";

/// Parse a `datetime('now')` timestamp (`YYYY-MM-DD HH:MM:SS`, UTC).
fn parse_db_time(s: &str) -> Option<chrono::DateTime<Utc>> {
    NaiveDateTime::parse_from_str(s, "%Y-%m-%d %H:%M:%S")
        .ok()
        .map(|ndt| chrono::DateTime::from_naive_utc_and_offset(ndt, Utc))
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
    if reason.len() > 2000 {
        return Err(ApiError::BadRequest(
            "reason is too long (max 2000 chars)".into(),
        ));
    }
    if req.evidence_urls.len() > 10 {
        return Err(ApiError::BadRequest("at most 10 evidence URLs".into()));
    }
    for url in &req.evidence_urls {
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            return Err(ApiError::BadRequest(format!(
                "evidence URL must be http(s): {url}"
            )));
        }
    }
    // Own order only — a foreign order is indistinguishable from missing.
    let order = sqlx::query(
        "SELECT id, store_id, status, updated_at FROM orders WHERE id = ? AND user_id = ?",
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
    if !DISPUTABLE_STATUSES.contains(&status.as_str()) {
        return Err(ApiError::Conflict(format!(
            "cannot open a dispute for an order in status '{status}'"
        )));
    }
    // B5-06: a `completed` order is disputable only inside the 7-day
    // protection window after delivery (delivered/completed history row,
    // else the order's updated_at).
    if status == "completed" {
        let delivered_at: Option<String> = sqlx::query_scalar(
            "SELECT at FROM order_status_history
             WHERE order_id = ? AND status IN ('delivered', 'completed')
             ORDER BY at DESC, rowid DESC LIMIT 1",
        )
        .bind(&req.order_id)
        .fetch_optional(pool)
        .await?;
        let delivered_at = delivered_at.as_deref().and_then(parse_db_time).or_else(|| {
            let updated: String = order.try_get("updated_at").unwrap_or_default();
            parse_db_time(&updated)
        });
        let covered = delivered_at
            .map(|d| Utc::now() <= d + chrono::Duration::days(PROTECTION_DAYS))
            .unwrap_or(false);
        if !covered {
            return Err(ApiError::Conflict(
                "the 7-day buyer-protection window for this order has ended".into(),
            ));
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
    let store_id: Option<String> = order.try_get("store_id")?;
    let id = uuid::Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO disputes (id, order_id, user_id, store_id, type, status, reason, evidence_urls) \
         VALUES (?, ?, ?, ?, ?, 'open', ?, ?)",
    )
    .bind(&id)
    .bind(&req.order_id)
    .bind(user_id)
    .bind(&store_id)
    .bind(&req.dispute_type)
    .bind(reason)
    .bind(serde_json::to_string(&req.evidence_urls).unwrap())
    .execute(pool)
    .await?;
    // B5-09: notify the store owner that a dispute was opened.
    if let Some(sid) = &store_id {
        if let Ok(Some(owner)) = store_owner_id(pool, sid).await {
            let _ = notify(
                pool,
                &owner,
                "dispute",
                &format!("New dispute on order {}", req.order_id),
                reason,
                Some(&req.order_id),
                Some(&format!("/seller/disputes/{id}")),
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
    if message.len() > 2000 {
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
    let mut tx = state.pool.begin().await?;
    sqlx::query(
        "INSERT INTO dispute_messages (id, dispute_id, author_role, body) VALUES (?, ?, 'buyer', ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(&id)
    .bind(message)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE disputes SET status = 'open', updated_at = datetime('now') WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    if let Some(sid) = &dispute.store_id {
        if let Ok(Some(owner)) = store_owner_id(&state.pool, sid).await {
            let _ = notify(
                &state.pool,
                &owner,
                "dispute",
                &format!("Buyer replied on dispute for order {}", dispute.order_id),
                message,
                Some(&dispute.order_id),
                Some(&format!("/seller/disputes/{id}")),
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
) -> Result<Json<Paginated<DisputeView>>> {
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

// ---------------------------------------------------------------------------
// Tests (temp SQLite via migrations — never the real nook.db)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> SqlitePool {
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
        sqlx::query("INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) VALUES ('o1','u1','s1','N-1','placed',100,100), ('o2','u1','s1','N-2','cancelled',100,100), ('o3','u2','s1','N-3','placed',100,100), ('o4','u1','s1','N-4','completed',100,100), ('o5','u1','s1','N-5','completed',100,100)")
            .execute(&pool).await.unwrap();
        // o4 delivered just now (inside the 7-day window); o5 delivered
        // 10 days ago (window expired).
        sqlx::query("INSERT INTO order_status_history (id, order_id, status, at) VALUES ('h4','o4','delivered',datetime('now')), ('h5','o5','delivered',datetime('now','-10 days'))")
            .execute(&pool).await.unwrap();
        pool
    }

    fn req(order_id: &str) -> CreateDisputeRequest {
        CreateDisputeRequest {
            order_id: order_id.to_string(),
            dispute_type: "damaged".to_string(),
            reason: "arrived broken".to_string(),
            evidence_urls: vec![],
        }
    }

    #[tokio::test]
    async fn create_on_own_placed_order_is_open() {
        let pool = test_pool().await;
        let view = create_dispute_row(&pool, "u1", &req("o1")).await.unwrap();
        assert_eq!(view.status, "open");
        assert_eq!(view.order_id, "o1");
        assert_eq!(view.dispute_type, "damaged");
    }

    #[tokio::test]
    async fn dispute_on_foreign_order_is_404() {
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
    async fn completed_inside_window_is_disputable_expired_is_not() {
        let pool = test_pool().await;
        let view = create_dispute_row(&pool, "u1", &req("o4")).await.unwrap();
        assert_eq!(view.status, "open");
        assert_eq!(view.resolution, None);
        let err = create_dispute_row(&pool, "u1", &req("o5"))
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(_)),
            "completed past the window must be 409, got {err}"
        );
    }

    #[tokio::test]
    async fn second_open_dispute_on_same_order_is_409() {
        let pool = test_pool().await;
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
        let pool = test_pool().await;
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
}
