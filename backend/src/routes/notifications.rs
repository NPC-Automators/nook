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

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::ratelimit::check_write_churn;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/notifications", get(list_notifications))
        .route("/api/v1/notifications/unread-count", get(unread_count))
        .route("/api/v1/notifications/:id/read", post(mark_read))
        .route("/api/v1/notifications/read-all", post(mark_all_read))
        .route(
            "/api/v1/admin/notifications/purge",
            post(purge_notifications_admin),
        )
}

/// Create a notification for a user. Other modules call this on the
/// events they own (order placed/cancelled, dispute opened, seller
/// reply, ...). `order_id` / `target_url` link the notification to the
/// thing it is about (B5-19); pass `None` when there is nothing to link.
/// Callers invoke this AFTER the triggering transaction commits, so a
/// notification failure must never roll back the underlying action —
/// callers treat a failure as best-effort (see call sites).
///
/// `template_key` / `params` (Loop 2, S-BE-2) make the notification
/// localisable: the row stores the key + JSON params next to the
/// English `title`/`body` fallback, and the list endpoint renders the
/// key in the requested language at read time. Pass `None` / `json!({})`
/// only for rows that have no template (there should be none left —
/// every call site passes a key; a `None` key means the stored English
/// text is rendered verbatim in every language).
// 9 args: the positional form matches every existing call site; a
// struct would churn all 16 of them for no gain.
/// Which `notification_preferences` column gates this notification,
/// or `None` when it must always be delivered. Security/account
/// events (payout-destination change, KYC decisions, unknown kinds)
/// have no toggle and are never suppressed — a user who turned off
/// "payout updates" must still see a hijack alert. Mapping mirrors
/// the toggles the settings UI actually shows (buyer: orders /
/// promotions / messages; seller adds returns / payout / weekly).
fn pref_column(kind: &str, template_key: Option<&str>) -> Option<&'static str> {
    // Security alert first: kind is "payout" but it is not a payout
    // update the user may mute.
    if template_key == Some("payout_destination_changed") {
        return None;
    }
    match kind {
        "order" => Some("order_updates"),
        "promotion" | "promotions" | "deal" => Some("promotions"),
        "message" | "question" => Some("messages"),
        "dispute" | "return" | "returns" => Some("return_requests"),
        "payout" | "commission" => Some("payout_updates"),
        "weekly_summary" | "weekly" => Some("weekly_summary"),
        // kyc, announcement, system, security, choice, anything new:
        // no toggle exists, deliver.
        _ => None,
    }
}

/// Only same-site absolute paths may be notification links. Anything
/// else (`javascript:…`, `data:…`, protocol-relative `//host`,
/// backslash tricks, whitespace/control chars) becomes no link.
/// Applied at write time in `notify` and again at read time in
/// `to_view`, so legacy/broadcast rows inserted directly are also
/// safe in every frontend (seller.js renders target_url as href
/// with escaping only, which does not stop `javascript:`).
pub(crate) fn safe_target_url(url: Option<&str>) -> Option<String> {
    let url = url?.trim();
    if !url.starts_with('/')
        || url.starts_with("//")
        || url.starts_with("/\\")
        || url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '\\' | '"' | '<' | '>'))
    {
        return None;
    }
    Some(url.to_string())
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn notify(
    pool: &SqlitePool,
    user_id: &str,
    kind: &str,
    title: &str,
    body: &str,
    order_id: Option<&str>,
    target_url: Option<&str>,
    template_key: Option<&str>,
    params: &serde_json::Value,
) -> Result<()> {
    // Honour notification preferences (2026-12-18 scan: the toggles
    // were dead controls — stored by account.rs, read by nobody).
    // No prefs row = account.rs defaults (all on, weekly off).
    // A prefs lookup failure fails OPEN: losing a dispute/payout
    // notice is worse than ignoring a mute once.
    if let Some(column) = pref_column(kind, template_key) {
        // `column` is a &'static str from the match above, never input.
        match sqlx::query_scalar::<_, i64>(&format!(
            "SELECT {column} FROM notification_preferences WHERE user_id = ?"
        ))
        .bind(user_id)
        .fetch_optional(pool)
        .await
        {
            Ok(Some(0)) => return Ok(()),
            Ok(None) if column == "weekly_summary" => return Ok(()),
            Ok(_) => {}
            Err(e) => {
                tracing::warn!(error = %e, "notification prefs lookup failed; delivering");
            }
        }
    }
    let target_url = safe_target_url(target_url);
    sqlx::query(
        "INSERT INTO notifications (id, user_id, kind, title, body, order_id, target_url, template_key, params)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(uuid::Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(kind)
    .bind(title)
    .bind(body)
    .bind(order_id)
    .bind(target_url.as_deref())
    .bind(template_key)
    .bind(serde_json::to_string(params).unwrap_or_else(|_| "{}".to_string()))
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
    template_key: Option<String>,
    params: String,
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
    /// `bn` renders templated notifications in Bangla; anything else
    /// (or absent) renders English. Frontend should pass the UI
    /// language here (see HANDOFFS.md — S-BE-2 → S-FE-*).
    #[serde(default)]
    lang: Option<String>,
}

#[derive(Debug, Deserialize)]
struct LangQuery {
    #[serde(default)]
    lang: Option<String>,
}

fn normalise_lang(lang: Option<&str>) -> &str {
    match lang {
        Some("bn") => "bn",
        _ => "en",
    }
}

#[derive(Debug, Serialize)]
pub struct ReadAllResult {
    /// Number of previously-unread notifications marked read.
    pub updated: i64,
}

/// Render a stored row for the requested language. When the row has
/// a known `template_key`, title/body come from the template; a
/// template body of `None` (user-authored text) keeps the stored body.
/// Loop 23 (E6 P2): pre-028 rows (`template_key` NULL — most of the
/// seller feed) and unknown keys / unparsable params are reverse-
/// matched against the known English patterns the insert sites
/// generate and rendered in Bangla at read time (no DB backfill).
/// Rows matching no known pattern keep the stored text verbatim.
fn to_view(row: NotificationRow, lang: &str) -> NotificationView {
    let templated = match row.template_key.as_deref() {
        Some(key) => {
            let params: serde_json::Value =
                serde_json::from_str(&row.params).unwrap_or(serde_json::Value::Null);
            if params.is_object() {
                crate::notif_templates::render_template(key, &params, lang)
                    .map(|(t, b)| (t, b.unwrap_or_else(|| row.body.clone())))
            } else {
                None
            }
        }
        None => None,
    };
    let (title, body) = match templated {
        Some(pair) => pair,
        None if lang == "bn" => crate::notif_templates::render_legacy_bn(&row.title, &row.body)
            .unwrap_or_else(|| (row.title.clone(), row.body.clone())),
        None => (row.title.clone(), row.body.clone()),
    };
    NotificationView {
        id: row.id,
        kind: row.kind,
        title,
        body,
        read: row.read != 0,
        order_id: row.order_id,
        target_url: safe_target_url(row.target_url.as_deref()),
        created_at: row.created_at,
    }
}

const NOTIF_COLS: &str =
    "id, kind, title, body, read, order_id, target_url, template_key, params, created_at";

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
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<NotificationView>>> {
    // Loop 41 strict params: FE sends page/per_page/lang only
    // (suite.js, seller.js); `read` is the documented filter.
    crate::models::validate_query_params(&raw_query, &["page", "per_page", "read", "lang"])?;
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
    let lang = normalise_lang(filter.lang.as_deref());
    let items = rows.into_iter().map(|r| to_view(r, lang)).collect();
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
    Query(query): Query<LangQuery>,
) -> Result<Json<ApiResponse<NotificationView>>> {
    // 404 when missing or foreign, before touching anything.
    fetch_notification(&state.pool, &auth.user_id, &id).await?;
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
    sqlx::query("UPDATE notifications SET read = 1 WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    let row = fetch_notification(&state.pool, &auth.user_id, &id).await?;
    Ok(Json(ApiResponse::new(to_view(
        row,
        normalise_lang(query.lang.as_deref()),
    ))))
}

/// POST /api/v1/notifications/read-all — marks all own unread read.
async fn mark_all_read(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<ReadAllResult>>> {
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
    let res = sqlx::query("UPDATE notifications SET read = 1 WHERE user_id = ? AND read = 0")
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(ReadAllResult {
        updated: res.rows_affected() as i64,
    })))
}

// ---------------------------------------------------------------------------
// Retention purge (2026-12-18 scan: no retention at all)
// ---------------------------------------------------------------------------

/// Read notifications are kept 180 days, unread 365 days. There is
/// no background worker for this (main.rs is another owner's file);
/// an admin runs the purge endpoint, ideally from cron — see the
/// handoff note. `?dry_run=true` only counts.
pub(crate) const READ_RETENTION_DAYS: i64 = 180;
pub(crate) const UNREAD_RETENTION_DAYS: i64 = 365;

#[derive(Debug, Deserialize)]
struct PurgeQuery {
    #[serde(default)]
    dry_run: Option<bool>,
}

#[derive(Debug, Serialize)]
pub struct PurgeResult {
    pub dry_run: bool,
    pub read_deleted: i64,
    pub unread_deleted: i64,
    pub read_retention_days: i64,
    pub unread_retention_days: i64,
}

async fn purge_notifications_admin(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<PurgeQuery>,
) -> Result<Json<ApiResponse<PurgeResult>>> {
    require_role(&auth, &["admin"])?;
    let dry_run = q.dry_run.unwrap_or(false);
    let count = |read: i64, days: i64| {
        let pool = state.pool.clone();
        async move {
            sqlx::query_scalar::<_, i64>(
                "SELECT COUNT(*) FROM notifications \
                 WHERE read = ? AND created_at < datetime('now', ?)",
            )
            .bind(read)
            .bind(format!("-{days} days"))
            .fetch_one(&pool)
            .await
        }
    };
    let (read_n, unread_n) = if dry_run {
        (
            count(1, READ_RETENTION_DAYS).await?,
            count(0, UNREAD_RETENTION_DAYS).await?,
        )
    } else {
        let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
        let read_deleted = sqlx::query(
            "DELETE FROM notifications \
             WHERE read = 1 AND created_at < datetime('now', ?)",
        )
        .bind(format!("-{READ_RETENTION_DAYS} days"))
        .execute(&mut *tx)
        .await?
        .rows_affected() as i64;
        let unread_deleted = sqlx::query(
            "DELETE FROM notifications \
             WHERE read = 0 AND created_at < datetime('now', ?)",
        )
        .bind(format!("-{UNREAD_RETENTION_DAYS} days"))
        .execute(&mut *tx)
        .await?
        .rows_affected() as i64;
        // Audit in the same transaction: a purge that cannot be
        // audited does not happen.
        sqlx::query(
            "INSERT INTO admin_audit_log \
             (id, actor_user_id, action, target_type, target_id, reason) \
             VALUES (?, ?, 'notification.purge', 'notification', 'retention', ?)",
        )
        .bind(uuid::Uuid::new_v4().to_string())
        .bind(&auth.user_id)
        .bind(format!(
            "read>{READ_RETENTION_DAYS}d deleted {read_deleted}; \
             unread>{UNREAD_RETENTION_DAYS}d deleted {unread_deleted}"
        ))
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        (read_deleted, unread_deleted)
    };
    Ok(Json(ApiResponse::new(PurgeResult {
        dry_run,
        read_deleted: read_n,
        unread_deleted: unread_n,
        read_retention_days: READ_RETENTION_DAYS,
        unread_retention_days: UNREAD_RETENTION_DAYS,
    })))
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
        (pool, TestDir(dir))
    }

    #[tokio::test]
    async fn mark_read_and_read_all() {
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

        let res = mark_read(
            State(state.clone()),
            auth.clone(),
            Path("n1".into()),
            Query(LangQuery { lang: None }),
        )
        .await
        .unwrap();
        assert!(res.0.data.read);

        // Foreign notification -> 404.
        let err = mark_read(
            State(state.clone()),
            auth.clone(),
            Path("n3".into()),
            Query(LangQuery { lang: None }),
        )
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

    /// Council Loop 6, S-BE-1 (E3-P2-2): the list endpoint already
    /// pages (`?page=N&per_page=M`, per_page clamped to 100) — pin it
    /// so a seller with 665 notifications can reach every page. The
    /// buyer UI fetched per_page=100 once with no pager; the backend
    /// contract below is what FE-2 builds the pager against.
    #[tokio::test]
    async fn list_paginates_all_rows_without_overlap() {
        use crate::models::Pagination;
        use std::collections::HashSet;

        let (pool, _dir) = test_pool().await;
        // 25 more rows for u1 (3 exist already: n1, n2 own, n3 foreign).
        for i in 0..25 {
            sqlx::query(
                "INSERT INTO notifications (id, user_id, kind, title, body, read) \
                 VALUES (?, 'u1', 'order', ?, '', 0)",
            )
            .bind(format!("n-p{i}"))
            .bind(format!("Bulk {i}"))
            .execute(&pool)
            .await
            .unwrap();
        }
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        let page = |page: u32, per_page: u32| {
            let state = state.clone();
            let auth = auth.clone();
            async move {
                list_notifications(
                    State(state),
                    auth,
                    Query(Pagination { page, per_page }),
                    Query(NotificationFilter {
                        read: None,
                        lang: None,
                    }),
                    Query(vec![]),
                )
                .await
                .unwrap()
                .0
            }
        };

        let p1 = page(1, 10).await;
        assert_eq!(
            (p1.total, p1.total_pages, p1.page, p1.per_page),
            (27, 3, 1, 10)
        );
        assert_eq!(p1.items.len(), 10);
        let p2 = page(2, 10).await;
        assert_eq!(p2.items.len(), 10);
        let p3 = page(3, 10).await;
        assert_eq!(p3.items.len(), 7);
        let ids: HashSet<&str> = p1
            .items
            .iter()
            .chain(p2.items.iter())
            .chain(p3.items.iter())
            .map(|n| n.id.as_str())
            .collect();
        assert_eq!(ids.len(), 27, "pages must cover all rows with no overlap");

        // per_page clamps to 100 (a ?per_page=200 ask returns one page).
        let big = page(1, 200).await;
        assert_eq!(big.per_page, 100);
        assert_eq!(big.items.len(), 27);
        assert_eq!(big.total_pages, 1);
    }

    /// Loop 2, S-BE-2: templated rows render in Bangla at read time.
    /// Loop 23 (E6 P2): pre-028 rows (no template_key) now reverse-
    /// match their stored English text and render Bangla too.
    #[tokio::test]
    async fn list_renders_templates_in_bn_and_falls_back() {
        use crate::models::Pagination;

        let (pool, _dir) = test_pool().await;
        // Templated row via the real notify() path. order_id is None:
        // it FK-references orders(id), and no order exists in this
        // throwaway DB — a dangling id fails the INSERT.
        notify(
            &pool,
            "u1",
            "order",
            "Order NK-1001 placed",
            "",
            None,
            None,
            Some("order_placed"),
            &serde_json::json!({"order_number": "NK-1001"}),
        )
        .await
        .unwrap();
        // Pre-028 style row: stored English, no template key.
        sqlx::query(
            "INSERT INTO notifications (id, user_id, kind, title, body, read) \
             VALUES ('n-old','u1','order','Order NK-999 placed','',0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };

        let list = |lang: Option<String>| {
            let state = state.clone();
            let auth = auth.clone();
            async move {
                list_notifications(
                    State(state),
                    auth,
                    Query(Pagination::default()),
                    Query(NotificationFilter { read: None, lang }),
                    Query(vec![]),
                )
                .await
                .unwrap()
                .0
            }
        };

        // Bangla: templated row translated, and the legacy row too
        // (Loop 23 E6 — reverse-matched at read time, no backfill).
        let page = list(Some("bn".to_string())).await;
        let titles: Vec<&str> = page.items.iter().map(|n| n.title.as_str()).collect();
        assert!(titles.contains(&"অর্ডার NK-1001 দেওয়া হয়েছে"), "{titles:?}");
        assert!(titles.contains(&"অর্ডার NK-999 দেওয়া হয়েছে"), "{titles:?}");
        // Unknown stored text stays verbatim in Bangla mode.
        assert!(titles.contains(&"Shipped"), "{titles:?}");

        // Default (no lang): templated row renders the stored English.
        let page = list(None).await;
        let titles: Vec<&str> = page.items.iter().map(|n| n.title.as_str()).collect();
        assert!(titles.contains(&"Order NK-1001 placed"), "{titles:?}");

        // mark_read honours ?lang=bn too.
        let id = page
            .items
            .iter()
            .find(|n| n.title == "Order NK-1001 placed")
            .unwrap()
            .id
            .clone();
        let res = mark_read(
            State(state),
            auth,
            Path(id),
            Query(LangQuery {
                lang: Some("bn".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data.title, "অর্ডার NK-1001 দেওয়া হয়েছে");
        assert!(res.0.data.read);
    }

    #[tokio::test]
    async fn notification_read_write_churn_cap_l20() {
        // Loop 20 (E8 §4): read + read-all share the 120/min
        // write-churn bucket. Unique user id.
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('l20-notif', 'l20n@t', 'x', 'L20', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO notifications (id, user_id, kind, title, body, read) \
             VALUES ('n-l20', 'l20-notif', 'order', 'Shipped', '', 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let auth = AuthUser {
            user_id: "l20-notif".into(),
            email: "l20n@t".into(),
            role: "buyer".into(),
        };
        for _ in 0..120 {
            let _ = mark_read(
                State(state.clone()),
                auth.clone(),
                Path("n-l20".into()),
                Query(LangQuery { lang: None }),
            )
            .await
            .unwrap();
        }
        // Shared bucket: read-all is refused too.
        let err = mark_all_read(State(state.clone()), auth.clone())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        // Foreign id still 404s first; another user is fine.
        assert!(matches!(
            mark_read(
                State(state.clone()),
                auth,
                Path("n3".into()),
                Query(LangQuery { lang: None }),
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        let _ = mark_all_read(
            State(state),
            AuthUser {
                user_id: "u2".into(),
                email: "b@t".into(),
                role: "buyer".into(),
            },
        )
        .await
        .unwrap();
    }

    #[test]
    fn safe_target_url_rejects_dangerous_schemes() {
        assert_eq!(
            safe_target_url(Some("/commerce.html?view=orders&tab=disputes")).as_deref(),
            Some("/commerce.html?view=orders&tab=disputes")
        );
        for bad in [
            "javascript:alert(1)",
            "JaVaScRiPt:alert(1)",
            "data:text/html,x",
            "//evil.example/x",
            "/\\evil.example",
            "https://evil.example",
            "/ok path",
            "",
        ] {
            assert_eq!(safe_target_url(Some(bad)), None, "{bad}");
        }
        assert_eq!(safe_target_url(None), None);
    }

    #[tokio::test]
    async fn notify_honours_preferences_but_never_mutes_security() {
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO notification_preferences \
             (user_id, order_updates, promotions, messages, return_requests, payout_updates, weekly_summary) \
             VALUES ('u1', 0, 0, 1, 0, 0, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let send = |kind: &'static str, key: Option<&'static str>| {
            let pool = pool.clone();
            async move {
                notify(
                    &pool,
                    "u1",
                    kind,
                    "T",
                    "",
                    None,
                    Some("javascript:alert(1)"),
                    key,
                    &serde_json::json!({}),
                )
                .await
                .unwrap();
            }
        };
        send("order", Some("order_placed")).await; // muted
        send("promotion", None).await; // muted
        send("dispute", Some("dispute_new")).await; // muted (returns)
        send("payout", Some("payout_requested")).await; // muted
        send("weekly_summary", None).await; // muted
        send("question", Some("question_new")).await; // messages on
        send("payout", Some("payout_destination_changed")).await; // security: always
        send("kyc", Some("kyc_approved")).await; // no toggle: always
        let kinds: Vec<String> = sqlx::query_scalar(
            "SELECT kind FROM notifications WHERE user_id='u1' AND title='T' ORDER BY rowid",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(kinds, vec!["question", "payout", "kyc"]);
        // javascript: target was stripped at write time.
        let targets: Vec<Option<String>> = sqlx::query_scalar(
            "SELECT target_url FROM notifications WHERE user_id='u1' AND title='T'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert!(targets.iter().all(|t| t.is_none()));
        // No prefs row (u2): defaults deliver, weekly stays off.
        notify(
            &pool,
            "u2",
            "order",
            "T2",
            "",
            None,
            None,
            None,
            &serde_json::json!({}),
        )
        .await
        .unwrap();
        notify(
            &pool,
            "u2",
            "weekly_summary",
            "T3",
            "",
            None,
            None,
            None,
            &serde_json::json!({}),
        )
        .await
        .unwrap();
        let n: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id='u2' AND title IN ('T2','T3')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(n, 1);
    }

    #[tokio::test]
    async fn purge_deletes_only_expired_and_audits() {
        let (pool, _dir) = test_pool().await;
        sqlx::query(
            "INSERT INTO notifications (id, user_id, kind, title, body, read, created_at) VALUES \
             ('old-read','u1','order','x','',1,datetime('now','-181 days')), \
             ('new-read','u1','order','x','',1,datetime('now','-179 days')), \
             ('old-unread','u1','order','x','',0,datetime('now','-366 days')), \
             ('new-unread','u1','order','x','',0,datetime('now','-364 days'))",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        let admin = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "admin".into(),
        };
        // Dry run counts, deletes nothing.
        let res = purge_notifications_admin(
            State(state.clone()),
            admin.clone(),
            Query(PurgeQuery {
                dry_run: Some(true),
            }),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!((res.read_deleted, res.unread_deleted), (1, 1));
        // Non-admin is refused.
        let buyer = AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        };
        assert!(purge_notifications_admin(
            State(state.clone()),
            buyer,
            Query(PurgeQuery { dry_run: None })
        )
        .await
        .is_err());
        let res =
            purge_notifications_admin(State(state), admin, Query(PurgeQuery { dry_run: None }))
                .await
                .unwrap()
                .0
                .data;
        assert_eq!((res.read_deleted, res.unread_deleted), (1, 1));
        let left: Vec<String> = sqlx::query_scalar(
            "SELECT id FROM notifications WHERE id LIKE '%-read' OR id LIKE '%-unread' ORDER BY id",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(left, vec!["new-read", "new-unread"]);
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log WHERE action='notification.purge'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(audits, 1);
    }
}
