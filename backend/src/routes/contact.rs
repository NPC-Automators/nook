//! Contact messages (2026-12-08) — the real inbox behind the Contact
//! page (`public/market-assets/contact.js`, `view=contact`).
//!
//! * `POST /api/v1/contact` — PUBLIC (guests included; a buyer who
//!   cannot sign in is exactly who needs this). Validates, rate-limits
//!   per client IP, stores one row in `contact_messages`
//!   (migration 030), answers 200 `{data: {id, status, created_at}}`.
//!   The frontend shows its "sent" confirmation only on that 200.
//! * `GET /api/v1/admin/contact-messages` — admin only (same
//!   `AuthUser` + `require_role(&["admin"])` pattern as the seller
//!   `/admin/kyc` endpoints), paginated, newest first, optional
//!   `?status=new|read|resolved` filter. No admin UI exists yet;
//!   this is the read path for triage tooling.
//!
//! Validation mirrors the form exactly so client and server agree:
//! name 1–80 chars, email ≤200 and well-formed, topic one of the
//! form's six values, order number optional ≤40, message 20–2000
//! chars. Lengths count Unicode chars, not bytes (Bangla text).
//! Nothing here sends email — the stored row IS the delivery, and
//! the page copy says Nook reads messages from this inbox, never
//! that a reply is on its way.

use std::net::SocketAddr;
use std::time::Duration;

use axum::extract::{ConnectInfo, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::ratelimit::{check_rate_window, limits::CONTACT_PER_HOUR};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/contact", post(submit_contact))
        .route("/api/v1/admin/contact-messages", get(list_contact_admin))
}

/// The form's topic values (contact.js `TOPICS`, minus the empty
/// placeholder). Also the DB CHECK in migration 030 — keep in sync.
const TOPICS: [&str; 6] = ["order", "return", "payment", "account", "selling", "other"];
const STATUSES: [&str; 3] = ["new", "read", "resolved"];

const NAME_MAX: usize = 80;
const EMAIL_MAX: usize = 200;
const ORDER_MAX: usize = 40;
const MESSAGE_MIN: usize = 20;
const MESSAGE_MAX: usize = 2000;

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ContactRequest {
    pub name: String,
    pub email: String,
    /// `subject` accepted as an alias — the field is the form's topic.
    #[serde(alias = "subject")]
    pub topic: String,
    /// Optional; `order` accepted as an alias (the form field name).
    #[serde(default, alias = "order")]
    pub order_number: Option<String>,
    pub message: String,
}

/// Trimmed, validated values ready to store.
#[derive(Debug)]
struct ValidContact {
    name: String,
    email: String,
    topic: String,
    order_number: Option<String>,
    message: String,
}

#[derive(Debug, Serialize)]
pub struct ContactReceipt {
    pub id: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
pub struct ContactMessage {
    pub id: String,
    pub name: String,
    pub email: String,
    pub topic: String,
    pub order_number: Option<String>,
    pub message: String,
    pub status: String,
    pub created_at: String,
    // Admin triage (migration 039).
    pub admin_reply: Option<String>,
    pub replied_at: Option<String>,
    pub priority: String,
    pub assigned_to: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct AdminListQuery {
    #[serde(default)]
    pub status: Option<String>,
    #[serde(flatten)]
    pub pagination: Pagination,
}

// ---------------------------------------------------------------------------
// Validation (callable from tests without HTTP)
// ---------------------------------------------------------------------------

/// Same shape check as `slice_b4::valid_email` / the form's regex:
/// one `@`, non-empty local part, dotted domain, no spaces.
fn valid_email(email: &str) -> bool {
    if email.is_empty() || email.chars().count() > EMAIL_MAX || email.contains(char::is_whitespace)
    {
        return false;
    }
    let mut parts = email.splitn(2, '@');
    let (Some(local), Some(domain)) = (parts.next(), parts.next()) else {
        return false;
    };
    !local.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && domain.rsplit('.').next().is_some_and(|tld| tld.len() >= 2)
}

fn validate(req: &ContactRequest) -> Result<ValidContact> {
    let name = req.name.trim().to_string();
    if name.is_empty() || name.chars().count() > NAME_MAX || name.contains(['\n', '\r']) {
        return Err(ApiError::BadRequest(format!(
            "name is required and must be at most {NAME_MAX} characters"
        )));
    }
    let email = req.email.trim().to_lowercase();
    if !valid_email(&email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    let topic = req.topic.trim().to_string();
    if !TOPICS.contains(&topic.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "topic must be one of: {}",
            TOPICS.join(", ")
        )));
    }
    let order_number = req
        .order_number
        .as_deref()
        .map(str::trim)
        .filter(|o| !o.is_empty())
        .map(str::to_string);
    if let Some(order) = &order_number {
        if order.chars().count() > ORDER_MAX || order.contains(char::is_whitespace) {
            return Err(ApiError::BadRequest(format!(
                "order number must be at most {ORDER_MAX} characters"
            )));
        }
    }
    let message = req.message.trim().to_string();
    let message_len = message.chars().count();
    if !(MESSAGE_MIN..=MESSAGE_MAX).contains(&message_len) {
        return Err(ApiError::BadRequest(format!(
            "message must be between {MESSAGE_MIN} and {MESSAGE_MAX} characters"
        )));
    }
    Ok(ValidContact {
        name,
        email,
        topic,
        order_number,
        message,
    })
}

async fn insert_message(pool: &SqlitePool, v: &ValidContact) -> Result<ContactReceipt> {
    let id = Uuid::new_v4().to_string();
    let row = sqlx::query(
        "INSERT INTO contact_messages (id, name, email, topic, order_number, message) \
         VALUES (?, ?, ?, ?, ?, ?) RETURNING status, created_at",
    )
    .bind(&id)
    .bind(&v.name)
    .bind(&v.email)
    .bind(&v.topic)
    .bind(&v.order_number)
    .bind(&v.message)
    .fetch_one(pool)
    .await?;
    Ok(ContactReceipt {
        id,
        status: row.try_get("status")?,
        created_at: row.try_get("created_at")?,
    })
}

async fn fetch_messages(
    pool: &SqlitePool,
    status: Option<&str>,
    pagination: &Pagination,
) -> Result<Paginated<ContactMessage>> {
    if let Some(s) = status {
        if !STATUSES.contains(&s) {
            return Err(ApiError::BadRequest(format!(
                "status must be one of: {}",
                STATUSES.join(", ")
            )));
        }
    }
    let total: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM contact_messages WHERE (? IS NULL OR status = ?)")
            .bind(status)
            .bind(status)
            .fetch_one(pool)
            .await?;
    let rows = sqlx::query(
        "SELECT id, name, email, topic, order_number, message, status, created_at, \
                admin_reply, replied_at, priority, assigned_to \
         FROM contact_messages WHERE (? IS NULL OR status = ?) \
         ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?",
    )
    .bind(status)
    .bind(status)
    .bind(pagination.limit() as i64)
    .bind(pagination.offset() as i64)
    .fetch_all(pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in rows {
        items.push(ContactMessage {
            id: row.try_get("id")?,
            name: row.try_get("name")?,
            email: row.try_get("email")?,
            topic: row.try_get("topic")?,
            order_number: row.try_get("order_number")?,
            message: row.try_get("message")?,
            status: row.try_get("status")?,
            created_at: row.try_get("created_at")?,
            admin_reply: row.try_get("admin_reply")?,
            replied_at: row.try_get("replied_at")?,
            priority: row.try_get("priority")?,
            assigned_to: row.try_get("assigned_to")?,
        });
    }
    Ok(Paginated::new(items, total as u64, pagination))
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// `POST /api/v1/contact` — public. Validation runs BEFORE the rate
/// limit so a typo'd form never burns the sender's hourly budget;
/// only storable messages count against it. The limiter keys on the
/// bare client IP (no ephemeral port — see `routes::auth::register`);
/// `main.rs`'s trusted-proxy middleware has already rewritten
/// `ConnectInfo` to the real client behind the frontend proxy.
/// Without `ConnectInfo` (direct handler calls in tests) the cap is
/// skipped, same as register.
async fn submit_contact(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<ContactRequest>,
) -> Result<(StatusCode, Json<ApiResponse<ContactReceipt>>)> {
    let valid = validate(&req)?;
    if let Some(addr) = ip.as_ref() {
        check_rate_window(
            "contact",
            &addr.0.ip().to_string(),
            CONTACT_PER_HOUR,
            Duration::from_secs(3600),
        )?;
    }
    let receipt = insert_message(&state.pool, &valid).await?;
    Ok((StatusCode::OK, Json(ApiResponse::new(receipt))))
}

/// `GET /api/v1/admin/contact-messages?status=&page=&per_page=` —
/// admin only, newest first (the `/admin/kyc` pattern).
async fn list_contact_admin(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<AdminListQuery>,
) -> Result<Json<Paginated<ContactMessage>>> {
    require_role(&auth, &["admin"])?;
    let page = fetch_messages(&state.pool, q.status.as_deref(), &q.pagination).await?;
    // Audit gap (2026-12-18 scan): reading the contact inbox is
    // reading customer PII (name/email/message) and left no trace.
    // Best-effort: an audit failure must not break triage, but it is
    // logged, never silently swallowed.
    if let Err(e) = sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, reason) \
         VALUES (?, ?, 'contact.list', 'contact_messages', 'inbox', ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&auth.user_id)
    .bind(format!(
        "status={} returned={}",
        q.status.as_deref().unwrap_or("all"),
        page.items.len()
    ))
    .execute(&state.pool)
    .await
    {
        tracing::warn!(error = %e, "contact inbox audit insert failed");
    }
    Ok(Json(page))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    struct TestDir(std::path::PathBuf);
    impl Drop for TestDir {
        fn drop(&mut self) {
            std::fs::remove_dir_all(&self.0).ok();
        }
    }

    async fn test_pool() -> (SqlitePool, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-contact-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        (pool, TestDir(dir))
    }

    fn good() -> ContactRequest {
        ContactRequest {
            name: "  Test Buyer  ".into(),
            email: "Buyer@Example.com".into(),
            topic: "order".into(),
            order_number: Some(" NK-123 ".into()),
            message: "My parcel has not arrived yet, please check.".into(),
        }
    }

    #[test]
    fn validate_trims_and_normalises() {
        let v = validate(&good()).unwrap();
        assert_eq!(v.name, "Test Buyer");
        assert_eq!(v.email, "buyer@example.com");
        assert_eq!(v.order_number.as_deref(), Some("NK-123"));
    }

    #[test]
    fn validate_rejects_bad_input() {
        let mut req = good();
        req.email = "not-an-email".into();
        assert!(matches!(validate(&req), Err(ApiError::BadRequest(_))));

        let mut req = good();
        req.topic = "spam".into();
        assert!(matches!(validate(&req), Err(ApiError::BadRequest(_))));

        let mut req = good();
        req.message = "too short".into();
        assert!(matches!(validate(&req), Err(ApiError::BadRequest(_))));

        let mut req = good();
        req.message = "x".repeat(MESSAGE_MAX + 1);
        assert!(matches!(validate(&req), Err(ApiError::BadRequest(_))));

        let mut req = good();
        req.name = "n".repeat(NAME_MAX + 1);
        assert!(matches!(validate(&req), Err(ApiError::BadRequest(_))));

        let mut req = good();
        req.order_number = Some("o".repeat(ORDER_MAX + 1));
        assert!(matches!(validate(&req), Err(ApiError::BadRequest(_))));

        // Empty order number is simply absent, not an error.
        let mut req = good();
        req.order_number = Some("   ".into());
        assert_eq!(validate(&req).unwrap().order_number, None);
    }

    #[tokio::test]
    async fn insert_then_admin_list_round_trip() {
        let (pool, _dir) = test_pool().await;
        let receipt = insert_message(&pool, &validate(&good()).unwrap())
            .await
            .unwrap();
        assert_eq!(receipt.status, "new");
        assert!(!receipt.created_at.is_empty());

        let page = fetch_messages(&pool, None, &Pagination::default())
            .await
            .unwrap();
        assert_eq!(page.total, 1);
        assert_eq!(page.items[0].id, receipt.id);
        assert_eq!(page.items[0].topic, "order");

        let filtered = fetch_messages(&pool, Some("resolved"), &Pagination::default())
            .await
            .unwrap();
        assert_eq!(filtered.total, 0);

        assert!(matches!(
            fetch_messages(&pool, Some("bogus"), &Pagination::default()).await,
            Err(ApiError::BadRequest(_))
        ));
    }
}
