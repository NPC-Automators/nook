//! Notifications (W6).
//!
//! Read-only feed plus read-state changes, all scoped to the calling
//! user. Notifications are created by other parts of the system (orders,
//! disputes, seller replies, ...); this module never creates one.
//! Foreign ids answer 404 (existence is not leaked).

use axum::extract::{Path, Query, State};
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/notifications", get(list_notifications))
        .route("/api/v1/notifications/unread-count", get(unread_count))
        .route("/api/v1/notifications/:id/read", post(mark_read))
        .route("/api/v1/notifications/read-all", post(mark_all_read))
}

/// Create a notification for a user. Other modules call this on the
/// events they own (order placed/cancelled, dispute opened, seller
/// reply, ...). `order_id` / `target_url` link the notification to the
/// thing it is about (B5-19); pass `None` when there is nothing to link.
/// Callers invoke this AFTER the triggering transaction commits, so a
/// notification failure must never roll back the underlying action —
/// callers treat a failure as best-effort (see call sites).
pub(crate) async fn notify(
    pool: &SqlitePool,
    user_id: &str,
    kind: &str,
    title: &str,
    body: &str,
    order_id: Option<&str>,
    target_url: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO notifications (id, user_id, kind, title, body, order_id, target_url)
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(kind)
    .bind(title)
    .bind(body)
    .bind(order_id)
    .bind(target_url)
    .execute(pool)
    .await?;
    Ok(())
}

/// Look up the owner of a store (for seller-facing notifications).
/// Returns `None` when the store has no owner (should not happen).
pub(crate) async fn store_owner_id(pool: &SqlitePool, store_id: &str) -> Result<Option<String>> {
    let owner: Option<String> = sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
        .bind(store_id)
        .fetch_optional(pool)
        .await?;
    Ok(owner)
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, FromRow)]
struct NotificationRow {
    id: String,
    kind: String,
    title: String,
    body: String,
    read: i64,
    order_id: Option<String>,
    target_url: Option<String>,
    created_at: String,
}

#[derive(Debug, Serialize)]
pub struct NotificationView {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub body: String,
    pub read: bool,
    pub order_id: Option<String>,
    pub target_url: Option<String>,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
pub struct UnreadCount {
    pub unread_count: i64,
}

#[derive(Debug, Deserialize)]
struct NotificationFilter {
    #[serde(default)]
    read: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct ReadAllResult {
    /// Number of previously-unread notifications marked read.
    pub updated: i64,
}

fn to_view(row: NotificationRow) -> NotificationView {
    NotificationView {
        id: row.id,
        kind: row.kind,
        title: row.title,
        body: row.body,
        read: row.read != 0,
        order_id: row.order_id,
        target_url: row.target_url,
        created_at: row.created_at,
    }
}

const NOTIF_COLS: &str = "id, kind, title, body, read, order_id, target_url, created_at";

async fn fetch_notification(pool: &SqlitePool, user_id: &str, id: &str) -> Result<NotificationRow> {
    sqlx::query_as::<_, NotificationRow>(&format!(
        "SELECT {NOTIF_COLS} FROM notifications WHERE id = ? AND user_id = ?"
    ))
    .bind(id)
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("notification not found".into()))
}

// ---------------------------------------------------------------------------
// Handlers (all auth required via `AuthUser`)
// ---------------------------------------------------------------------------

/// GET /api/v1/notifications?page= — own, newest first, paginated.
/// `?read=false` lists unread only, `?read=true` read only (B5-19).
async fn list_notifications(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(filter): Query<NotificationFilter>,
) -> Result<Json<Paginated<NotificationView>>> {
    let read_sql: &str = match filter.read {
        Some(true) => "AND read = 1",
        Some(false) => "AND read = 0",
        None => "",
    };
    let total: i64 = sqlx::query_scalar(&format!(
        "SELECT COUNT(*) FROM notifications WHERE user_id = ? {read_sql}"
    ))
    .bind(&auth.user_id)
    .fetch_one(&state.pool)
    .await?;
    let rows = sqlx::query_as::<_, NotificationRow>(&format!(
        "SELECT {NOTIF_COLS} FROM notifications WHERE user_id = ? {read_sql} \
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?"
    ))
    .bind(&auth.user_id)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(&state.pool)
    .await?;
    let items = rows.into_iter().map(to_view).collect();
    Ok(Json(Paginated::new(items, total as u64, &pagination)))
}

/// GET /api/v1/notifications/unread-count — unread badge count (B5-19).
async fn unread_count(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<UnreadCount>>> {
    let n: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM notifications WHERE user_id = ? AND read = 0")
            .bind(&auth.user_id)
            .fetch_one(&state.pool)
            .await?;
    Ok(Json(ApiResponse::new(UnreadCount { unread_count: n })))
}

/// POST /api/v1/notifications/:id/read — marks this user's notification
/// read (idempotent); returns the updated notification.
async fn mark_read(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<NotificationView>>> {
    // 404 when missing or foreign, before touching anything.
    fetch_notification(&state.pool, &auth.user_id, &id).await?;
    sqlx::query("UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    let row = fetch_notification(&state.pool, &auth.user_id, &id).await?;
    Ok(Json(ApiResponse::new(to_view(row))))
}

/// POST /api/v1/notifications/read-all — marks all own unread read.
async fn mark_all_read(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<ReadAllResult>>> {
    let res = sqlx::query("UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0")
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(ReadAllResult {
        updated: res.rows_affected() as i64,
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
        let dir = std::env::temp_dir().join(format!("nook-w6-notifs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        for (id, email) in [("u1", "a@t"), ("u2", "b@t")] {
            sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES (?,?,'x','A','buyer')")
                .bind(id).bind(email).execute(&pool).await.unwrap();
        }
        sqlx::query(
            "INSERT INTO notifications (id, user_id, kind, title, body, read) VALUES \
             ('n1','u1','order','Shipped','',0), ('n2','u1','order','Delivered','',0), \
             ('n3','u2','order','Shipped','',0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        pool
    }

    #[tokio::test]
    async fn mark_read_and_read_all() {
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

        let res = mark_read(State(state.clone()), auth.clone(), Path("n1".into()))
            .await
            .unwrap();
        assert!(res.0.data.read);

        // Foreign notification -> 404.
        let err = mark_read(State(state.clone()), auth.clone(), Path("n3".into()))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));

        // read-all marks only the one remaining unread own notification.
        let res = mark_all_read(State(state), auth).await.unwrap();
        assert_eq!(res.0.data.updated, 1);
        let left: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM notifications WHERE user_id='u1' AND read=0")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
    }
}
