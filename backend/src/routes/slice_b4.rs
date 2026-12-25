//! Slice B4 (2026-11-29): seller/store extras, IPR, affiliate pilot,
//! reporting aggregates, service records.
//!
//! Mount: [`router()`] carries full `/api/v1/...` paths — merge it in
//! `main.rs` (do NOT edit `main.rs` from this slice; see BACKEND.md for
//! the exact lines).
//!
//! Honesty rules (user's top priority — no fake counts anywhere):
//! * Follows are per-user and private; a follow count is the real
//!   `COUNT(*)` over `store_follows`, never the catalogue `followers`.
//! * Coupon collect records a real wallet row; a redeemed (used) coupon
//!   cannot be collected again (single-use), an unknown code 404s.
//! * IPR reports are stored with status `received` and a `NK-IPR-…`
//!   reference; evidence is URLs only, no file upload here. Loop 3
//!   (W4) added the admin-only resolution path: PATCH /ipr/:ref moves
//!   a report received → under_review → action_taken|rejected|closed
//!   (terminal states are final), and GET /admin/ipr lists the review
//!   queue — before that, nothing could ever move a report out of
//!   `received`.
//! * Affiliate signup is an invite-only pilot: status `pending`,
//!   approval is MANUAL (no auto-approve), and `commission_rate` is
//!   NULL until a campaign sets it — no % is invented. Stats counters
//!   are real and start at 0; there is no click-tracking endpoint yet,
//!   so nothing can inflate them.
//! * `/public/stats` counts are computed live from the DB; an empty DB
//!   honestly reports zeros.
//! * Service records: no help/contact table exists in the backend, so
//!   the endpoint returns an empty list with a note, never invented
//!   records.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::product::StoreSummary;
use crate::models::{ApiResponse, Paginated, Pagination};
use crate::pricing::coupon_expired;
use crate::ratelimit::{
    check_rate, check_write_churn,
    limits::{AFFILIATE_PER_MIN, COUPON_COLLECT_PER_MIN, IPR_PER_MIN},
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/stores/:id/follow",
            post(follow_store).delete(unfollow_store),
        )
        .route("/api/v1/stores/:id/unfollow", post(unfollow_store))
        .route("/api/v1/stores/:id/follow-status", get(follow_status))
        .route(
            "/api/v1/users/me/followed-stores",
            get(list_followed_stores),
        )
        .route("/api/v1/coupons/:code/collect", post(collect_coupon))
        .route("/api/v1/ipr", post(create_ipr).get(list_ipr))
        .route("/api/v1/ipr/:ref", get(get_ipr).patch(review_ipr))
        .route("/api/v1/admin/ipr", get(list_ipr_admin))
        .route("/api/v1/affiliate/signup", post(affiliate_signup))
        .route("/api/v1/affiliate/me", get(affiliate_me))
        .route("/api/v1/affiliate/me/stats", get(affiliate_stats))
        .route("/api/v1/public/stats", get(public_stats))
        .route("/api/v1/users/me/service-records", get(service_records))
        .route(
            "/api/v1/admin/products/:id/choice",
            patch(set_product_choice_admin),
        )
}

// ---------------------------------------------------------------------------
// Shared validation helpers
// ---------------------------------------------------------------------------

fn valid_email(email: &str) -> bool {
    let email = email.trim();
    if email.is_empty() || email.len() > 200 || email.contains(' ') {
        return false;
    }
    let mut parts = email.splitn(2, '@');
    let (Some(local), Some(domain)) = (parts.next(), parts.next()) else {
        return false;
    };
    !local.is_empty() && domain.contains('.') && !domain.starts_with('.') && !domain.ends_with('.')
}

/// Active store id for an id-or-slug path segment; 404 otherwise.
/// Follows only apply to stores a buyer can actually see.
async fn active_store_id(pool: &SqlitePool, id: &str) -> Result<String> {
    sqlx::query_scalar("SELECT id FROM stores WHERE status = 'active' AND (id = ? OR slug = ?)")
        .bind(id)
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound(format!("store {id} not found")))
}

async fn follow_count(pool: &SqlitePool, store_id: &str) -> Result<i64> {
    Ok(
        sqlx::query_scalar("SELECT COUNT(*) FROM store_follows WHERE store_id = ?")
            .bind(store_id)
            .fetch_one(pool)
            .await?,
    )
}

// ---------------------------------------------------------------------------
// Store follows (per-user, private)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct FollowResponse {
    pub store_id: String,
    pub followed: bool,
    /// Real count of followers (rows in `store_follows`).
    pub follow_count: i64,
}

async fn follow_store(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<(StatusCode, Json<ApiResponse<FollowResponse>>)> {
    let store_id = active_store_id(&state.pool, &id).await?;
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
    // Idempotent: following twice stays followed (INSERT OR IGNORE).
    let inserted =
        sqlx::query("INSERT OR IGNORE INTO store_follows (user_id, store_id) VALUES (?, ?)")
            .bind(&auth.user_id)
            .bind(&store_id)
            .execute(&state.pool)
            .await?;
    let already = inserted.rows_affected() == 0;
    Ok((
        if already {
            StatusCode::OK
        } else {
            StatusCode::CREATED
        },
        Json(ApiResponse::new(FollowResponse {
            store_id: store_id.clone(),
            followed: true,
            follow_count: follow_count(&state.pool, &store_id).await?,
        })),
    ))
}

async fn unfollow_store(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<FollowResponse>>> {
    let store_id = active_store_id(&state.pool, &id).await?;
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
    // Idempotent the other way: unfollowing a store you do not follow
    // is still a success with followed=false.
    sqlx::query("DELETE FROM store_follows WHERE user_id = ? AND store_id = ?")
        .bind(&auth.user_id)
        .bind(&store_id)
        .execute(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(FollowResponse {
        store_id: store_id.clone(),
        followed: false,
        follow_count: follow_count(&state.pool, &store_id).await?,
    })))
}

async fn follow_status(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<FollowResponse>>> {
    let store_id = active_store_id(&state.pool, &id).await?;
    let n: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM store_follows WHERE user_id = ? AND store_id = ?")
            .bind(&auth.user_id)
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    Ok(Json(ApiResponse::new(FollowResponse {
        store_id: store_id.clone(),
        followed: n > 0,
        follow_count: follow_count(&state.pool, &store_id).await?,
    })))
}

async fn list_followed_stores(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<Paginated<StoreSummary>>> {
    // Loop 42 strict params: bogus/sort/limit → 400 (FE sends
    // page/per_page only, suite.js syncFollowedStores).
    crate::models::validate_query_params(&raw_query, &["page", "per_page"])?;
    let total: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM store_follows f JOIN stores s ON s.id = f.store_id \
         WHERE f.user_id = ? AND s.status = 'active'",
    )
    .bind(&auth.user_id)
    .fetch_one(&state.pool)
    .await?;
    let (page, per_page) = pagination.normalized();
    let mut items: Vec<StoreSummary> = sqlx::query_as(
        "SELECT s.id, s.name, s.slug, \
         COALESCE((SELECT AVG(r.rating) FROM reviews r \
                   JOIN products rp ON rp.id = r.product_id \
                   WHERE rp.store_id = s.id AND r.hidden = 0), s.rating) AS rating, \
         s.followers, \
         (SELECT COUNT(*) FROM store_follows f2 WHERE f2.store_id = s.id) AS follow_count, \
         COUNT(p.id) AS product_count, \
         s.tier, COALESCE(s.since, CAST(strftime('%Y', s.created_at) AS INTEGER)) AS since, \
         s.country, s.address AS city, \
         (SELECT GROUP_CONCAT(c.name, ', ') FROM json_each(s.categories) je \
          JOIN categories c ON c.id = je.value) AS specialties, \
         EXISTS(SELECT 1 FROM seller_kyc k WHERE k.store_id = s.id AND k.status = 'approved') AS verified \
         FROM store_follows f JOIN stores s ON s.id = f.store_id \
         LEFT JOIN products p ON p.store_id = s.id AND p.deleted = 0 AND p.status = 'active' \
         WHERE f.user_id = ? AND s.status = 'active' \
         GROUP BY s.id ORDER BY f.created_at DESC, s.id DESC LIMIT ? OFFSET ?",
    )
    .bind(&auth.user_id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    // Loop 52 (E7 P3-4): city-only + followers == follow_count.
    for item in &mut items {
        item.sanitize_public();
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

// ---------------------------------------------------------------------------
// IPR admin review (Loop 3, W4) — the resolution path.
// ---------------------------------------------------------------------------
/// The IPR schema (migration 010) already allowed the statuses
/// `received | under_review | action_taken | rejected | closed`, but
/// NOTHING ever moved a report out of `received`: there was no review
/// endpoint, so a filed report could never be resolved and the page's
/// "reviewable by Nook / listing can be taken down" line was a promise
/// with no mechanism behind it. These two admin-only endpoints are
/// that mechanism (same pattern as the KYC admin review in
/// seller.rs — endpoints only, no admin UI yet; the queue UI is a
/// needs-decision item, see the IPR page copy).
///
/// Resolution states, in plain language:
/// * `received` — filed, waiting for a Nook admin to pick it up.
/// * `under_review` — an admin is checking the claim and the listing.
/// * `action_taken` — upheld: the listing was removed / action taken.
/// * `rejected` — the claim did not hold; the listing stays.
/// * `closed` — closed without action (e.g. withdrawn / duplicate).
///
/// Terminal states (`action_taken`, `rejected`, `closed`) cannot be
/// changed again — a resolution is final.
///
/// Valid review transitions out of each status.
fn ipr_next_statuses(status: &str) -> &'static [&'static str] {
    match status {
        "received" => &["under_review", "rejected", "closed"],
        "under_review" => &["action_taken", "rejected", "closed"],
        _ => &[],
    }
}

#[derive(Debug, Deserialize)]
pub struct IprReviewBody {
    pub status: String,
    #[serde(default)]
    pub reason: Option<String>,
}

/// Product UUIDs mentioned in free text (an IPR `listing` field is
/// usually a product URL or id). Scans for the canonical
/// 8-4-4-4-12 hex shape; anything else is ignored.
pub(crate) fn product_uuids_in(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut out: Vec<String> = Vec::new();
    if bytes.len() < 36 {
        return out;
    }
    for start in 0..=bytes.len() - 36 {
        let cand = &text[start..start + 36];
        let ok = cand.char_indices().all(|(idx, ch)| match idx {
            8 | 13 | 18 | 23 => ch == '-',
            _ => ch.is_ascii_hexdigit(),
        });
        if ok && !out.iter().any(|u| u.eq_ignore_ascii_case(cand)) {
            out.push(cand.to_string());
        }
    }
    out
}

/// IPR auto-hide (admin-powers batch): when a report is upheld
/// (`action_taken`) and its listing text names an existing product,
/// that product is unpublished (draft) with the moderation reason
/// recorded. Returns true when a product was hidden.
pub(crate) async fn hide_ipr_listing(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    listing: &str,
    actor_user_id: &str,
) -> Result<bool> {
    let mut hidden = false;
    for id in product_uuids_in(listing) {
        let done = sqlx::query(
            "UPDATE products SET status = 'draft', \
             moderation_reason = 'IPR action taken', \
             moderated_at = datetime('now'), moderated_by = ? \
             WHERE id = ? COLLATE NOCASE AND deleted = 0",
        )
        .bind(actor_user_id)
        .bind(&id)
        .execute(&mut **tx)
        .await?;
        if done.rows_affected() > 0 {
            hidden = true;
        }
    }
    Ok(hidden)
}

async fn review_ipr(
    State(state): State<AppState>,
    Path(reference): Path<String>,
    auth: AuthUser,
    Json(body): Json<IprReviewBody>,
) -> Result<Json<ApiResponse<IprReport>>> {
    if auth.role != "admin" {
        return Err(ApiError::Forbidden("IPR review is admin-only".into()));
    }
    let next = body.status.trim().to_ascii_lowercase();
    if !matches!(
        next.as_str(),
        "under_review" | "action_taken" | "rejected" | "closed"
    ) {
        return Err(ApiError::BadRequest(
            "status must be under_review|action_taken|rejected|closed".into(),
        ));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query("SELECT * FROM ipr_reports WHERE ref = ?")
        .bind(reference.trim())
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| ApiError::NotFound("IPR report not found".into()))?;
    let current: String = row.try_get("status")?;
    let report_id: String = row.try_get("id")?;
    let listing: String = row.try_get("listing")?;
    if !ipr_next_statuses(&current).contains(&next.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "cannot move an IPR report from '{current}' to '{next}'"
        )));
    }
    sqlx::query("UPDATE ipr_reports SET status = ?, updated_at = datetime('now') WHERE ref = ?")
        .bind(&next)
        .bind(reference.trim())
        .execute(&mut *tx)
        .await?;
    // Upheld report naming a real product: unpublish it in the
    // same transaction (admin-powers batch).
    let listing_hidden = if next == "action_taken" {
        hide_ipr_listing(&mut tx, &listing, &auth.user_id).await?
    } else {
        false
    };
    let why = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|r| !r.is_empty());
    sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, \
          before_status, after_status, reason) \
         VALUES (?, ?, 'ipr.status_change', 'ipr_report', ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&auth.user_id)
    .bind(&report_id)
    .bind(&current)
    .bind(&next)
    .bind(why)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM ipr_reports WHERE ref = ?")
        .bind(reference.trim())
        .fetch_one(&state.pool)
        .await?;
    let mut report = ipr_from_row(&row)?;
    report.listing_hidden = listing_hidden;
    Ok(Json(ApiResponse::new(report)))
}

#[derive(Debug, Deserialize)]
struct AdminIprQuery {
    #[serde(default)]
    status: Option<String>,
    #[serde(flatten)]
    pagination: Pagination,
}

/// `GET /api/v1/admin/ipr?status=&page=&per_page=` — the admin review
/// queue: every report, newest first, optionally filtered by status.
async fn list_ipr_admin(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<AdminIprQuery>,
) -> Result<Json<Paginated<IprReport>>> {
    if auth.role != "admin" {
        return Err(ApiError::Forbidden("IPR review queue is admin-only".into()));
    }
    if let Some(s) = &q.status {
        if !matches!(
            s.as_str(),
            "received" | "under_review" | "action_taken" | "rejected" | "closed"
        ) {
            return Err(ApiError::BadRequest(format!("unknown ipr status '{s}'")));
        }
    }
    let (page, per_page) = q.pagination.normalized();
    let total: i64 = if let Some(s) = &q.status {
        sqlx::query_scalar("SELECT COUNT(*) FROM ipr_reports WHERE status = ?")
            .bind(s)
            .fetch_one(&state.pool)
            .await?
    } else {
        sqlx::query_scalar("SELECT COUNT(*) FROM ipr_reports")
            .fetch_one(&state.pool)
            .await?
    };
    let rows = if let Some(s) = &q.status {
        sqlx::query(
            "SELECT * FROM ipr_reports WHERE status = ? \
             ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
        )
        .bind(s)
        .bind(per_page as i64)
        .bind(((page - 1) * per_page) as i64)
        .fetch_all(&state.pool)
        .await?
    } else {
        sqlx::query(
            "SELECT * FROM ipr_reports \
             ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
        )
        .bind(per_page as i64)
        .bind(((page - 1) * per_page) as i64)
        .fetch_all(&state.pool)
        .await?
    };
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(ipr_from_row(row)?);
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &q.pagination,
    )))
}

// ---------------------------------------------------------------------------
// Coupon collect-to-wallet
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct CollectResponse {
    pub code: String,
    pub collected: bool,
    pub already_collected: bool,
    pub collected_at: Option<String>,
}

async fn collect_coupon(
    State(state): State<AppState>,
    Path(code): Path<String>,
    auth: AuthUser,
) -> Result<(StatusCode, Json<ApiResponse<CollectResponse>>)> {
    // Loop 16 (E8 P2 / BE-7): collect is a code-guessing oracle if
    // unthrottled — cap attempts per user, same bound as validate
    // (enforced for validate/validate-many in ratelimit middleware).
    check_rate("coupon-collect", &auth.user_id, COUPON_COLLECT_PER_MIN)?;
    let code = code.trim().to_string();
    if code.is_empty() {
        return Err(ApiError::BadRequest("code is required".into()));
    }
    let row = sqlx::query(
        "SELECT id, code, active, expires_at FROM product_coupons \
         WHERE UPPER(code) = UPPER(?)",
    )
    .bind(&code)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("coupon not found: {code}")))?;
    let coupon_id: String = row.try_get("id")?;
    let coupon_code: String = row.try_get("code")?;
    // Loop 16 (E8 P2 / BE-7): a coupon bound to another user
    // (migration 007 `user_coupons`, e.g. a coin-exchange code) is
    // indistinguishable from unknown — the same mask validate
    // (coupons.rs `evaluate_coupon`, bound check first) and
    // GET /coupons/:code apply. Without it, a guessed bound code
    // answered 201/409 vs 404 for unknown (an existence oracle) and
    // landed in the guesser's wallet. Checked before the
    // inactive/expired conflicts so those cannot leak existence
    // either; the bound owner collecting their own coupon is fine.
    let bound_owner: Option<String> =
        sqlx::query_scalar("SELECT user_id FROM user_coupons WHERE coupon_id = ?")
            .bind(&coupon_id)
            .fetch_optional(&state.pool)
            .await?;
    if bound_owner.as_deref().is_some_and(|o| o != auth.user_id) {
        return Err(ApiError::NotFound(format!("coupon not found: {code}")));
    }
    // Batch C mirror of validate/checkout: a non-genuine AFF-
    // lookalike is unknown here too, and while coupons are OFF
    // (owner decision) no non-AFF coupon can be collected into
    // the wallet. Genuine AFF coupons keep collecting.
    let is_aff = coupon_code.trim().to_ascii_uppercase().starts_with("AFF-");
    if is_aff {
        if !super::coupons::aff_code_genuine_by_code(&state.pool, &coupon_code).await? {
            return Err(ApiError::NotFound(format!("coupon not found: {code}")));
        }
    } else if !super::orders::coupons_enabled(&state.pool).await {
        return Err(ApiError::NotFound(format!("coupon not found: {code}")));
    }
    if row.try_get::<i64, _>("active")? == 0 {
        return Err(ApiError::Conflict(
            "coupon is inactive and cannot be collected".into(),
        ));
    }
    if coupon_expired(row.try_get::<Option<String>, _>("expires_at")?.as_deref()) {
        return Err(ApiError::Conflict(
            "coupon has expired and cannot be collected".into(),
        ));
    }
    // Single-use, enforced by checkout's (user_id, coupon_id) unique
    // index on `coupons_redemptions`: a coupon this user already USED
    // cannot be collected again.
    let redeemed: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM coupons_redemptions WHERE user_id = ? AND coupon_id = ?",
    )
    .bind(&auth.user_id)
    .bind(&coupon_id)
    .fetch_one(&state.pool)
    .await?;
    if redeemed > 0 {
        return Err(ApiError::Conflict(
            "coupon already redeemed and cannot be collected again".into(),
        ));
    }
    let existing: Option<String> = sqlx::query_scalar(
        "SELECT collected_at FROM coupon_wallet WHERE user_id = ? AND coupon_id = ?",
    )
    .bind(&auth.user_id)
    .bind(&coupon_id)
    .fetch_optional(&state.pool)
    .await?;
    if let Some(collected_at) = existing {
        // Idempotent re-collect: already in the wallet, nothing changes.
        return Ok((
            StatusCode::OK,
            Json(ApiResponse::new(CollectResponse {
                code: coupon_code,
                collected: true,
                already_collected: true,
                collected_at: Some(collected_at),
            })),
        ));
    }
    // P1-15 final gap: claiming a money benefit into the wallet
    // requires a proven inbox for new accounts (grandfathered
    // existing users pass inside the helper). Checked only here —
    // after the bound-owner mask / inactive / expired / redeemed /
    // already-collected outcomes — so browsing, validating and
    // idempotent re-collect stay open and no coupon-existence
    // oracle is introduced. (The collect endpoint lives in this
    // file; coupons.rs is read-only list/validate.)
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    sqlx::query("INSERT INTO coupon_wallet (user_id, coupon_id) VALUES (?, ?)")
        .bind(&auth.user_id)
        .bind(&coupon_id)
        .execute(&state.pool)
        .await?;
    let collected_at: String = sqlx::query_scalar(
        "SELECT collected_at FROM coupon_wallet WHERE user_id = ? AND coupon_id = ?",
    )
    .bind(&auth.user_id)
    .bind(&coupon_id)
    .fetch_one(&state.pool)
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(CollectResponse {
            code: coupon_code,
            collected: true,
            already_collected: false,
            collected_at: Some(collected_at),
        })),
    ))
}

// ---------------------------------------------------------------------------
// IPR reports
// ---------------------------------------------------------------------------

/// IPR right types, matching the frontend form (`ipr_type` select).
const RIGHT_TYPES: [&str; 3] = ["trademark", "copyright", "patent"];

#[derive(Debug, Deserialize)]
pub struct IprBody {
    pub right_type: String,
    /// Frontend field name is `holder`; accept both.
    #[serde(alias = "holder")]
    pub holder_name: String,
    /// Frontend field name is `email`; accept both.
    #[serde(alias = "email")]
    pub contact_email: String,
    pub listing: String,
    pub description: String,
    /// Evidence is URLs only — no file upload in this endpoint.
    #[serde(default)]
    pub evidence_urls: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IprReport {
    pub id: String,
    #[serde(rename = "ref")]
    pub reference: String,
    pub right_type: String,
    pub holder_name: String,
    pub contact_email: String,
    pub listing: String,
    pub description: String,
    pub evidence_urls: Vec<String>,
    pub status: String,
    pub created_at: String,
    /// True only on the review response that unpublished the
    /// named product (action_taken + product UUID in listing).
    #[serde(default)]
    pub listing_hidden: bool,
}

fn ipr_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<IprReport> {
    let urls_json: String = row.try_get("evidence_urls")?;
    let evidence_urls: Vec<String> = serde_json::from_str(&urls_json).unwrap_or_default();
    Ok(IprReport {
        id: row.try_get("id")?,
        reference: row.try_get("ref")?,
        right_type: row.try_get("right_type")?,
        holder_name: row.try_get("holder_name")?,
        contact_email: row.try_get("contact_email")?,
        listing: row.try_get("listing")?,
        description: row.try_get("description")?,
        evidence_urls,
        status: row.try_get("status")?,
        created_at: row.try_get("created_at")?,
        listing_hidden: false,
    })
}

fn new_ipr_ref() -> String {
    format!(
        "NK-IPR-{}",
        Uuid::new_v4().simple().to_string()[..8].to_ascii_uppercase()
    )
}

async fn create_ipr(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<IprBody>,
) -> Result<(StatusCode, Json<ApiResponse<IprReport>>)> {
    // Abuse cap (2026-11-29 audit): IPR reports had no rate limit.
    check_rate("ipr", &auth.user_id, IPR_PER_MIN)?;
    let right_type = body.right_type.trim().to_ascii_lowercase();
    if !RIGHT_TYPES.contains(&right_type.as_str()) {
        return Err(ApiError::BadRequest(
            "right_type must be trademark|copyright|patent".into(),
        ));
    }
    let holder_name = body.holder_name.trim().to_string();
    if holder_name.is_empty() || holder_name.chars().count() > 200 {
        return Err(ApiError::BadRequest(
            "holder_name is required (max 200 chars)".into(),
        ));
    }
    let contact_email = body.contact_email.trim().to_string();
    if !valid_email(&contact_email) {
        return Err(ApiError::BadRequest(
            "contact_email must be a valid email address".into(),
        ));
    }
    let listing = body.listing.trim().to_string();
    if listing.is_empty() || listing.len() > 500 {
        return Err(ApiError::BadRequest(
            "listing is required (max 500 chars)".into(),
        ));
    }
    let description = body.description.trim().to_string();
    if description.chars().count() < 20 || description.chars().count() > 2000 {
        return Err(ApiError::BadRequest(
            "description must be 20–2000 characters".into(),
        ));
    }
    // Loop 42: same host-required + dedupe validation as
    // dispute evidence (bare `https://` used to store).
    let evidence_urls = super::disputes::clean_evidence_urls(&body.evidence_urls, 5)?;
    let id = Uuid::new_v4().to_string();
    let reference = new_ipr_ref();
    sqlx::query(
        "INSERT INTO ipr_reports (id, ref, user_id, right_type, holder_name, \
         contact_email, listing, description, evidence_urls) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&reference)
    .bind(&auth.user_id)
    .bind(&right_type)
    .bind(&holder_name)
    .bind(&contact_email)
    .bind(&listing)
    .bind(&description)
    .bind(serde_json::to_string(&evidence_urls).unwrap_or_else(|_| "[]".to_string()))
    .execute(&state.pool)
    .await?;
    let row = sqlx::query("SELECT * FROM ipr_reports WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(ipr_from_row(&row)?)),
    ))
}

async fn get_ipr(
    State(state): State<AppState>,
    Path(reference): Path<String>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<IprReport>>> {
    // Owner-only (admins may also read). A non-owner gets 404, never
    // 403, so a reference number cannot confirm a report exists.
    let row = sqlx::query("SELECT * FROM ipr_reports WHERE ref = ?")
        .bind(reference.trim())
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("IPR report not found".into()))?;
    let owner: String = row.try_get("user_id")?;
    if owner != auth.user_id && auth.role != "admin" {
        return Err(ApiError::NotFound("IPR report not found".into()));
    }
    Ok(Json(ApiResponse::new(ipr_from_row(&row)?)))
}

async fn list_ipr(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(pagination): Query<Pagination>,
) -> Result<Json<Paginated<IprReport>>> {
    let total: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM ipr_reports WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    let (page, per_page) = pagination.normalized();
    let rows = sqlx::query(
        "SELECT * FROM ipr_reports WHERE user_id = ? \
         ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?",
    )
    .bind(&auth.user_id)
    .bind(per_page as i64)
    .bind(((page - 1) * per_page) as i64)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::with_capacity(rows.len());
    for row in &rows {
        items.push(ipr_from_row(row)?);
    }
    Ok(Json(Paginated::new(
        items,
        total.max(0) as u64,
        &pagination,
    )))
}

// ---------------------------------------------------------------------------
// Affiliate pilot (invite-only)
// ---------------------------------------------------------------------------

/// Primary channels, matching the frontend affiliate form exactly.
const AFFILIATE_CHANNELS: [&str; 8] = [
    "Influencer",
    "Chat groups",
    "Content / blog sites",
    "Coupon sites",
    "Price comparison sites",
    "Cashback sites",
    "Networks and agencies",
    "Deal sites",
];

#[derive(Debug, Deserialize)]
pub struct AffiliateSignupBody {
    pub name: String,
    pub email: String,
    pub channel: String,
    pub note: Option<String>,
    /// Social connect fields (2026-12-15): optional profile/page
    /// links so admin can judge reach at approval time. Plain
    /// links, no OAuth; verified manually if needed.
    pub facebook_page: Option<String>,
    pub instagram: Option<String>,
    pub youtube: Option<String>,
    pub website: Option<String>,
    pub followers: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AffiliateRecord {
    pub id: String,
    pub name: String,
    pub email: String,
    pub channel: String,
    pub note: Option<String>,
    /// Tracking-link code (e.g. `NK-AF-AB12CD34`). The shareable link
    /// format is decided at pilot launch; no URL is invented here.
    pub code: String,
    pub status: String,
    /// NULL until a campaign sets a rate — no % is invented.
    pub commission_rate: Option<f64>,
    pub facebook_page: Option<String>,
    pub instagram: Option<String>,
    pub youtube: Option<String>,
    pub website: Option<String>,
    pub followers: Option<i64>,
    pub created_at: String,
}

fn affiliate_from_row(row: &sqlx::sqlite::SqliteRow) -> Result<AffiliateRecord> {
    Ok(AffiliateRecord {
        id: row.try_get("id")?,
        name: row.try_get("name")?,
        email: row.try_get("email")?,
        channel: row.try_get("channel")?,
        note: row.try_get("note")?,
        code: row.try_get("code")?,
        status: row.try_get("status")?,
        commission_rate: row.try_get("commission_rate")?,
        facebook_page: row.try_get("facebook_page").ok().flatten(),
        instagram: row.try_get("instagram").ok().flatten(),
        youtube: row.try_get("youtube").ok().flatten(),
        website: row.try_get("website").ok().flatten(),
        followers: row.try_get("followers").ok().flatten(),
        created_at: row.try_get("created_at")?,
    })
}

#[derive(Debug, Serialize)]
pub struct AffiliateSignupResponse {
    /// Flattened record fields when the user has signed up; absent
    /// (serialised as no fields) when they have not — a routine
    /// "not enrolled" check is a 200 with `already_signed_up: false`,
    /// not a 404 (Loop 14 P3: the affiliate page logged a console 404
    /// on every visit for non-affiliates).
    #[serde(flatten)]
    pub record: Option<AffiliateRecord>,
    pub already_signed_up: bool,
    /// Approval is manual: a human reviews pilot signups; there is no
    /// auto-approve and no invite-code check yet.
    pub approval_note: &'static str,
}

const APPROVAL_NOTE: &str =
    "Invite-only pilot: your signup is pending manual approval. No commission rate is set until a campaign sets one.";

async fn affiliate_signup(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<AffiliateSignupBody>,
) -> Result<(StatusCode, Json<ApiResponse<AffiliateSignupResponse>>)> {
    // Abuse cap (2026-11-29 audit): affiliate signup had no rate limit.
    check_rate("affiliate", &auth.user_id, AFFILIATE_PER_MIN)?;
    let name = body.name.trim().to_string();
    if name.is_empty() || name.chars().count() > 200 {
        return Err(ApiError::BadRequest(
            "name is required (max 200 chars)".into(),
        ));
    }
    // Contact email stored normalised (trim + lowercase), same rule
    // as every account email in the system.
    let email = body.email.trim().to_lowercase();
    if !valid_email(&email) {
        return Err(ApiError::BadRequest(
            "email must be a valid email address".into(),
        ));
    }
    let channel = body.channel.trim().to_string();
    if !AFFILIATE_CHANNELS.contains(&channel.as_str()) {
        return Err(ApiError::BadRequest(
            "channel must be one of the listed affiliate channels".into(),
        ));
    }
    let note = body
        .note
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string);
    if let Some(n) = &note {
        if n.chars().count() > 500 {
            return Err(ApiError::BadRequest(
                "note must be at most 500 chars".into(),
            ));
        }
    }
    // One record per user; a repeat signup returns the existing record
    // (idempotent) instead of a 409.
    if let Some(row) = sqlx::query("SELECT * FROM affiliates WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?
    {
        return Ok((
            StatusCode::OK,
            Json(ApiResponse::new(AffiliateSignupResponse {
                record: Some(affiliate_from_row(&row)?),
                already_signed_up: true,
                approval_note: APPROVAL_NOTE,
            })),
        ));
    }
    // P1-15 final gap: affiliate signup is a money-earning role,
    // so creating the record requires a proven inbox for new
    // accounts (grandfathered existing users pass inside the
    // helper). Activation/earning were already gated in
    // affiliate.rs; this closes the signup hole itself. The
    // idempotent repeat-signup return above stays open (it
    // creates nothing), and no user account is created here —
    // AuthUser is required — so there is no brand-new account
    // whose unverified state needs recording in this handler.
    crate::auth::require_email_verified(&state.pool, &auth.user_id).await?;
    let id = Uuid::new_v4().to_string();
    let code = format!(
        "NK-AF-{}",
        Uuid::new_v4().simple().to_string()[..8].to_ascii_uppercase()
    );
    // Social links are rendered as hrefs in admin tooling; a
    // `javascript:`/`data:` value must never be stored (2026-12-18
    // web-security tail). Bare handles ("@name") stay allowed.
    let facebook_page = clean_social_link("facebook_page", &body.facebook_page)?;
    let instagram = clean_social_link("instagram", &body.instagram)?;
    let youtube = clean_social_link("youtube", &body.youtube)?;
    let website = clean_social_link("website", &body.website)?;
    let followers = body.followers.filter(|f| (0..=1_000_000_000).contains(f));
    sqlx::query(
        "INSERT INTO affiliates (id, user_id, name, email, channel, note, code, \
         facebook_page, instagram, youtube, website, followers) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&auth.user_id)
    .bind(&name)
    .bind(&email)
    .bind(&channel)
    .bind(&note)
    .bind(&code)
    .bind(&facebook_page)
    .bind(&instagram)
    .bind(&youtube)
    .bind(&website)
    .bind(followers)
    .execute(&state.pool)
    .await?;
    let row = sqlx::query("SELECT * FROM affiliates WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(AffiliateSignupResponse {
            record: Some(affiliate_from_row(&row)?),
            already_signed_up: false,
            approval_note: APPROVAL_NOTE,
        })),
    ))
}

/// `GET /affiliate/me` — the signed-in user's record, or a 200 with
/// `already_signed_up: false` and no record fields when they have not
/// signed up. (Loop 14 P3: this used to 404 for non-affiliates, which
/// logged a console 404 on every affiliate-page visit; a routine
/// enrolment check is not a missing resource.)
async fn affiliate_me(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<AffiliateSignupResponse>>> {
    let row = sqlx::query("SELECT * FROM affiliates WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?;
    match row {
        Some(row) => Ok(Json(ApiResponse::new(AffiliateSignupResponse {
            record: Some(affiliate_from_row(&row)?),
            already_signed_up: true,
            approval_note: APPROVAL_NOTE,
        }))),
        None => Ok(Json(ApiResponse::new(AffiliateSignupResponse {
            record: None,
            already_signed_up: false,
            approval_note: APPROVAL_NOTE,
        }))),
    }
}

#[derive(Debug, Serialize)]
pub struct AffiliateStats {
    pub code: String,
    pub status: String,
    /// NULL until a campaign sets a rate — no % is invented.
    pub commission_rate: Option<f64>,
    /// Real counters; 0 until real tracked traffic exists. There is no
    /// click-tracking endpoint yet, so these cannot be inflated.
    pub clicks: i64,
    pub orders: i64,
    /// Commissions in integer BDT taka.
    pub commissions: i64,
    pub note: &'static str,
}

async fn affiliate_stats(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<AffiliateStats>>> {
    let row = sqlx::query(
        "SELECT code, status, commission_rate, clicks, orders, commissions \
         FROM affiliates WHERE user_id = ?",
    )
    .bind(&auth.user_id)
    .fetch_optional(&state.pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("no affiliate record for this user".into()))?;
    Ok(Json(ApiResponse::new(AffiliateStats {
        code: row.try_get("code")?,
        status: row.try_get("status")?,
        commission_rate: row.try_get("commission_rate")?,
        clicks: row.try_get("clicks")?,
        orders: row.try_get("orders")?,
        commissions: row.try_get("commissions")?,
        note: "Counts are real and start at 0 — no click-tracking endpoint exists yet, so no traffic has been recorded.",
    })))
}

// ---------------------------------------------------------------------------
// Reporting aggregates (public)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct PublicStats {
    /// Active, non-deleted products.
    pub products: i64,
    /// Active stores.
    pub stores: i64,
    /// All orders (any status).
    pub orders: i64,
    /// All reviews.
    pub reviews: i64,
}

async fn public_stats(
    State(state): State<AppState>,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<PublicStats>>> {
    // Loop 41 strict params: FE sends none (suite-data.js).
    crate::models::validate_query_params(&raw_query, &[])?;
    let products: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE deleted = 0 AND status = 'active'")
            .fetch_one(&state.pool)
            .await?;
    let stores: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE status = 'active'")
        .fetch_one(&state.pool)
        .await?;
    let orders: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM orders")
        .fetch_one(&state.pool)
        .await?;
    let reviews: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM reviews")
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(PublicStats {
        products,
        stores,
        orders,
        reviews,
    })))
}

// ---------------------------------------------------------------------------
// Service records (Eva / help)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct ServiceRecord {
    pub id: String,
    pub kind: String,
    pub title: String,
    pub status: String,
    pub created_at: String,
}

#[derive(Debug, Serialize)]
pub struct ServiceRecordsResponse {
    pub records: Vec<ServiceRecord>,
    /// No help/contact table exists in the backend yet, so there is
    /// nothing to wire this to — an empty list is the honest answer,
    /// not invented records. (Eva chat history lives only in the
    /// browser's localStorage on the frontend.)
    pub note: &'static str,
}

async fn service_records(
    State(_state): State<AppState>,
    _auth: AuthUser,
) -> Result<Json<ApiResponse<ServiceRecordsResponse>>> {
    Ok(Json(ApiResponse::new(ServiceRecordsResponse {
        records: Vec::new(),
        note: "No help/Eva service records exist yet — the backend has no help/contact table, so this returns an empty list rather than invented records.",
    })))
}

// ---------------------------------------------------------------------------
// Business guards (2026-12-18 scan): store rating, brand impersonation,
// Nook Choice award, social-link scheme sanitisation.
// ---------------------------------------------------------------------------

/// A stored social/profile link: `None` when absent/blank, the
/// trimmed value when it is an http(s) URL or a bare handle, and a
/// 400 for any other scheme (`javascript:`, `data:`, `vbscript:`…)
/// or whitespace/control/quote characters that could break out of
/// an href attribute.
pub(crate) fn clean_social_link(field: &str, value: &Option<String>) -> Result<Option<String>> {
    let Some(raw) = value.as_deref().map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    let bad = || ApiError::BadRequest(format!("{field} must be an http(s) link or a plain handle"));
    if raw.chars().count() > 300
        || raw
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || matches!(c, '"' | '<' | '>' | '\\'))
    {
        return Err(bad());
    }
    // A colon before any '/', '?' or '#' is a scheme. Only http(s)
    // schemes may be stored; "example.com:8080/x" is a host:port and
    // its pre-colon part contains a dot, which a scheme never does
    // in these fields — treat dotted prefixes as handles/hosts.
    if let Some((scheme, _)) = raw.split_once(':') {
        let scheme_like = !scheme.contains(['.', '/', '?', '#', '@'])
            && scheme
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '-' | '.'));
        if scheme_like && !matches!(scheme.to_ascii_lowercase().as_str(), "http" | "https") {
            return Err(bad());
        }
    }
    Ok(Some(raw.to_string()))
}

/// Recompute one store's denormalised `rating` from live reviews of
/// its products (hidden reviews excluded, same rule as product
/// ratings). A store with no reviews keeps its stored rating —
/// seeded catalogue figures are not erased. Returns rows changed.
/// HANDOFF: review create/edit (products.rs) and review
/// hide/delete (admin.rs) should call this for the product's store;
/// until then `list_followed_stores` computes the rating live and
/// migration 057 backfills the stored column once.
pub(crate) async fn recompute_store_rating(pool: &SqlitePool, store_id: &str) -> Result<u64> {
    let res = sqlx::query(
        "UPDATE stores SET rating = (SELECT AVG(r.rating) FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = stores.id AND r.hidden = 0) \
         WHERE id = ? AND EXISTS (SELECT 1 FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = stores.id AND r.hidden = 0)",
    )
    .bind(store_id)
    .execute(pool)
    .await?;
    Ok(res.rows_affected())
}

/// [`recompute_store_rating`] for every store with live reviews;
/// for the maintenance sweep (orders.rs, another owner's file).
pub(crate) async fn recompute_all_store_ratings(pool: &SqlitePool) -> Result<u64> {
    let res = sqlx::query(
        "UPDATE stores SET rating = (SELECT AVG(r.rating) FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = stores.id AND r.hidden = 0) \
         WHERE EXISTS (SELECT 1 FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = stores.id AND r.hidden = 0) \
         AND (rating IS NULL OR rating <> (SELECT AVG(r.rating) FROM reviews r \
         JOIN products p ON p.id = r.product_id \
         WHERE p.store_id = stores.id AND r.hidden = 0))",
    )
    .execute(pool)
    .await?;
    Ok(res.rows_affected())
}

/// Platform-reserved brand names a seller may never claim as their
/// own free-text brand (normalised: lowercase, single spaces).
const RESERVED_BRANDS: [&str; 4] = ["nook", "nook choice", "nook market", "npc automators"];

fn normalise_brand(brand: &str) -> String {
    brand
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_lowercase()
}

/// Brand-impersonation guard for seller product create/update
/// (HANDOFF: seller.rs owns those handlers and must call this with
/// the merged brand before writing). Rules, safe-default:
/// * reserved platform names are always refused;
/// * a brand in the admin registry (`brands`, migration 039;
///   `verified`/`owner_store_id` added by migration 057) may be
///   claimed only by its owner store, or — while no owner is set —
///   by a store that declared brand authorisation (`brand_auth`);
/// * unregistered free-text brands pass (own-brand sellers), which
///   is the existing behaviour and keeps registration open.
pub(crate) async fn guard_brand_claim(
    pool: &SqlitePool,
    store_id: &str,
    brand: Option<&str>,
) -> Result<()> {
    let Some(brand) = brand.map(str::trim).filter(|b| !b.is_empty()) else {
        return Ok(());
    };
    let norm = normalise_brand(brand);
    if RESERVED_BRANDS.contains(&norm.as_str()) {
        return Err(ApiError::BadRequest(format!(
            "'{brand}' is a reserved Nook name and cannot be used as a seller brand"
        )));
    }
    let row = sqlx::query("SELECT owner_store_id FROM brands WHERE LOWER(name) = ?")
        .bind(&norm)
        .fetch_optional(pool)
        .await?;
    let Some(row) = row else {
        return Ok(()); // unregistered: own-brand free text
    };
    let owner: Option<String> = row.try_get("owner_store_id").ok().flatten();
    if let Some(owner) = owner {
        if owner != store_id {
            return Err(ApiError::Forbidden(format!(
                "brand '{brand}' belongs to another verified store"
            )));
        }
        return Ok(());
    }
    let brand_auth: i64 =
        sqlx::query_scalar("SELECT COALESCE(brand_auth, 0) FROM stores WHERE id = ?")
            .bind(store_id)
            .fetch_optional(pool)
            .await?
            .unwrap_or(0);
    if brand_auth == 0 {
        return Err(ApiError::Forbidden(format!(
            "brand '{brand}' is registered; declare brand authorisation for your store before listing under it"
        )));
    }
    Ok(())
}

#[derive(Debug, Deserialize)]
pub struct ChoiceBody {
    pub choice: bool,
    #[serde(default)]
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ChoiceResponse {
    pub product_id: String,
    pub choice: bool,
}

/// `PATCH /api/v1/admin/products/:id/choice` — the Nook Choice award
/// mechanism (2026-12-18 scan: badge existed, sellers could not
/// self-award, but nobody could award it either). Safe default:
/// manual admin award/revoke only, audited, seller notified.
/// Eligibility floor: product active + not deleted, store active,
/// seller KYC approved. Automatic award criteria (rating/sales/
/// returns thresholds) are a product DECISION, not invented here.
async fn set_product_choice_admin(
    State(state): State<AppState>,
    Path(id): Path<String>,
    auth: AuthUser,
    Json(body): Json<ChoiceBody>,
) -> Result<Json<ApiResponse<ChoiceResponse>>> {
    if auth.role != "admin" {
        return Err(ApiError::Forbidden(
            "Nook Choice award is admin-only".into(),
        ));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row = sqlx::query(
        "SELECT p.name, p.choice, p.status, p.deleted, p.store_id, \
                s.status AS store_status, s.owner_user_id, \
                (SELECT k.status FROM seller_kyc k WHERE k.store_id = p.store_id) AS kyc_status \
         FROM products p JOIN stores s ON s.id = p.store_id WHERE p.id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("product not found".into()))?;
    let name: String = row.try_get("name")?;
    let current: i64 = row.try_get("choice")?;
    let owner: Option<String> = row.try_get("owner_user_id")?;
    if body.choice {
        let status: String = row.try_get("status")?;
        let deleted: i64 = row.try_get("deleted")?;
        let store_status: String = row.try_get("store_status")?;
        let kyc_status: Option<String> = row.try_get("kyc_status")?;
        if deleted != 0 || status != "active" {
            return Err(ApiError::Conflict(
                "only an active, non-deleted product can receive Nook Choice".into(),
            ));
        }
        if store_status != "active" || kyc_status.as_deref() != Some("approved") {
            return Err(ApiError::Conflict(
                "Nook Choice requires an active store with approved KYC".into(),
            ));
        }
    }
    sqlx::query("UPDATE products SET choice = ? WHERE id = ?")
        .bind(body.choice as i64)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    let why = body
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|r| !r.is_empty());
    sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, \
          before_status, after_status, reason) \
         VALUES (?, ?, ?, 'product', ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&auth.user_id)
    .bind(if body.choice {
        "product.choice_award"
    } else {
        "product.choice_revoke"
    })
    .bind(&id)
    .bind(if current != 0 { "choice" } else { "none" })
    .bind(if body.choice { "choice" } else { "none" })
    .bind(why)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // Notify the seller (best-effort, after commit; kind "choice"
    // has no mute toggle). Only on an actual change.
    if let Some(owner) = owner.filter(|_| (current != 0) != body.choice) {
        let (key, title) = if body.choice {
            (
                "choice_awarded",
                format!("{name} received the Nook Choice badge"),
            )
        } else {
            (
                "choice_revoked",
                format!("Nook Choice badge removed from {name}"),
            )
        };
        let _ = super::notifications::notify(
            &state.pool,
            &owner,
            "choice",
            &title,
            why.unwrap_or(""),
            None,
            Some("/commerce.html?view=seller&tab=products"),
            Some(key),
            &serde_json::json!({"product": name}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(ChoiceResponse {
        product_id: id,
        choice: body.choice,
    })))
}

// ---------------------------------------------------------------------------
// Tests — temp SQLite file + migrations, never the real nook.db.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> (SqlitePool, std::path::PathBuf) {
        // NOTE: temp DBs live under target/, NOT /tmp — /tmp is a 512M
        // tmpfs on this VM and another worker's scratch fills it.
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("w4-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (pool, dir)
    }

    async fn fixture(pool: &SqlitePool) {
        sqlx::query("INSERT INTO users (id, email, password_hash, name, role) VALUES ('u-buyer', 'b@t.test', 'x', 'Buyer One', 'buyer'), ('u-other', 'o@t.test', 'x', 'Other One', 'buyer')")
            .execute(pool).await.unwrap();
        // Established-account fixture: verified email (money-benefit gate);
        // unverified-gate tests flip rows explicitly.
        sqlx::query("INSERT INTO user_email_verification (user_id, email, verified_at, method) VALUES ('u-buyer', 'b@t.test', datetime('now'), 'test'), ('u-other', 'o@t.test', datetime('now'), 'test')")
            .execute(pool).await.unwrap();
        // Coupon-collect tests exercise the coupons-ON path (055 defaults OFF).
        sqlx::query("INSERT INTO platform_settings (key, value) VALUES ('coupons_enabled', '1') ON CONFLICT(key) DO UPDATE SET value = '1'")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO stores (id, name, slug, status, rating, followers) VALUES ('urban', 'Urban Thread Co.', 'urban', 'active', 4.5, 10)")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories (id, name, parent_id) VALUES ('footwear', 'Shoes & Footwear', NULL)")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO products (id, store_id, category, sub, name, description, price, original, discount, rating, reviews_count, sold, stock, brand, choice, free_shipping, image_path, created_at) VALUES ('f9204', 'urban', 'footwear', 'Sneakers', 'Puma sneakers', 'd', 3594, 3594, 0, 4.0, 0, 10, 10, 'Puma', 0, 0, '/img.webp', '2026-01-01')")
            .execute(pool).await.unwrap();
        sqlx::query("INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active) VALUES ('c-nook', 'NOOK10', 'percent', 10, 0, 0, 'sitewide', 500, 1), ('c-off', 'DEAD10', 'percent', 10, 0, 0, 'sitewide', NULL, 0), ('c-exp', 'OLD10', 'percent', 10, 0, 0, 'sitewide', NULL, 1)")
            .execute(pool).await.unwrap();
        sqlx::query(
            "UPDATE product_coupons SET expires_at = '2000-01-01 00:00:00' WHERE code = 'OLD10'",
        )
        .execute(pool)
        .await
        .unwrap();
    }

    fn state(pool: SqlitePool) -> AppState {
        AppState {
            pool,
            jwt_secret: "test-secret".into(),
        }
    }

    fn buyer() -> AuthUser {
        AuthUser {
            user_id: "u-buyer".into(),
            email: "b@t.test".into(),
            role: "buyer".into(),
        }
    }

    fn other() -> AuthUser {
        AuthUser {
            user_id: "u-other".into(),
            email: "o@t.test".into(),
            role: "buyer".into(),
        }
    }

    fn ipr_body() -> IprBody {
        IprBody {
            right_type: "trademark".into(),
            holder_name: "Acme Corp".into(),
            contact_email: "legal@acme.test".into(),
            listing: "f9204".into(),
            description: "This listing copies our registered trademark logo.".into(),
            evidence_urls: vec!["https://example.test/proof.png".into()],
        }
    }

    #[tokio::test]
    async fn followed_stores_strict_params_l42() {
        let (pool, dir) = test_pool().await;
        let st = state(pool);
        for (k, v) in [("bogus", "1"), ("sort", "banana"), ("limit", "5")] {
            let err = list_followed_stores(
                State(st.clone()),
                buyer(),
                Query(Pagination::default()),
                Query(vec![(k.into(), v.into())]),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)), "{k}: {err}");
        }
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn follow_is_idempotent_and_private() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // First follow is 201; second is 200; count stays 1.
        let (code, res) = follow_store(State(st.clone()), Path("urban".into()), buyer())
            .await
            .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        assert!(res.0.data.followed);
        assert_eq!(res.0.data.follow_count, 1);
        let (code, res) = follow_store(State(st.clone()), Path("urban".into()), buyer())
            .await
            .unwrap();
        assert_eq!(code, StatusCode::OK);
        assert_eq!(res.0.data.follow_count, 1);
        // Another user is not following, and the count is still 1.
        let status = follow_status(State(st.clone()), Path("urban".into()), other())
            .await
            .unwrap()
            .0
            .data;
        assert!(!status.followed);
        assert_eq!(status.follow_count, 1);
        // Followed-stores list is per-user.
        let mine = list_followed_stores(
            State(st.clone()),
            buyer(),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(mine.total, 1);
        assert_eq!(mine.items[0].id, "urban");
        assert_eq!(mine.items[0].tier, None);
        // Loop 6 (H3): the list carries the real follow count, not the
        // stale catalogue `followers` figure (0 for this fixture store).
        assert_eq!(mine.items[0].follow_count, 1);
        let theirs = list_followed_stores(
            State(st.clone()),
            other(),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(theirs.total, 0);
        // Unfollow: followed=false, count 0; unfollow again still ok.
        let res = unfollow_store(State(st.clone()), Path("urban".into()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert!(!res.followed);
        assert_eq!(res.follow_count, 0);
        let res = unfollow_store(State(st.clone()), Path("urban".into()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert!(!res.followed);
        // Unknown store 404s.
        let err = follow_store(State(st.clone()), Path("nope".into()), buyer())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn coupon_collect_rules() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // Unknown code 404s.
        let err = collect_coupon(State(st.clone()), Path("NOPE".into()), buyer())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Inactive and expired coupons cannot be collected.
        for code in ["DEAD10", "OLD10"] {
            let err = collect_coupon(State(st.clone()), Path(code.into()), buyer())
                .await
                .unwrap_err();
            assert!(matches!(err, ApiError::Conflict(_)), "code={code}");
        }
        // Collect works (201), re-collect is 200 + already_collected.
        let (code, res) = collect_coupon(State(st.clone()), Path("nook10".into()), buyer())
            .await
            .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        assert_eq!(res.0.data.code, "NOOK10");
        assert!(!res.0.data.already_collected);
        let (code, res) = collect_coupon(State(st.clone()), Path("NOOK10".into()), buyer())
            .await
            .unwrap();
        assert_eq!(code, StatusCode::OK);
        assert!(res.0.data.already_collected);
        // A redeemed (used) coupon cannot be collected again.
        sqlx::query(
            "INSERT INTO coupons_redemptions (id, user_id, coupon_id) VALUES ('r1', 'u-other', 'c-nook')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let err = collect_coupon(State(st.clone()), Path("NOOK10".into()), other())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn ipr_create_and_owner_only_lookup() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let (code, res) = create_ipr(State(st.clone()), buyer(), Json(ipr_body()))
            .await
            .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        let report = res.0.data;
        assert!(report.reference.starts_with("NK-IPR-"));
        assert_eq!(report.status, "received");
        assert_eq!(report.evidence_urls.len(), 1);
        // Reporter can check status by ref; another user gets 404.
        let got = get_ipr(State(st.clone()), Path(report.reference.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(got.id, report.id);
        let err = get_ipr(State(st.clone()), Path(report.reference.clone()), other())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Own list shows the one report; other user's list is empty.
        let mine = list_ipr(State(st.clone()), buyer(), Query(Pagination::default()))
            .await
            .unwrap()
            .0;
        assert_eq!(mine.total, 1);
        let theirs = list_ipr(State(st.clone()), other(), Query(Pagination::default()))
            .await
            .unwrap()
            .0;
        assert_eq!(theirs.total, 0);
        // Validation: bad type, short description, bad evidence URL.
        let mut bad = ipr_body();
        bad.right_type = "design".into();
        assert!(matches!(
            create_ipr(State(st.clone()), buyer(), Json(bad))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = ipr_body();
        bad.description = "too short".into();
        assert!(matches!(
            create_ipr(State(st.clone()), buyer(), Json(bad))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        let mut bad = ipr_body();
        bad.evidence_urls = vec!["ftp://example.test/x.png".into()];
        assert!(matches!(
            create_ipr(State(st.clone()), buyer(), Json(bad))
                .await
                .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        std::fs::remove_dir_all(&dir).ok();
    }

    fn admin() -> AuthUser {
        AuthUser {
            user_id: "u-admin".into(),
            email: "admin@nook.test".into(),
            role: "admin".into(),
        }
    }

    /// Loop 3 (W4): the admin review path resolves a report —
    /// received → under_review → action_taken — and terminal states
    /// are final; non-admins are refused and the queue lists by status.
    #[tokio::test]
    async fn ipr_admin_review_resolves_and_queue_lists() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let (_, res) = create_ipr(State(st.clone()), buyer(), Json(ipr_body()))
            .await
            .unwrap();
        let reference = res.0.data.reference.clone();
        // Non-admin cannot review; skipping straight to action_taken
        // from `received` is an invalid transition.
        let err = review_ipr(
            State(st.clone()),
            Path(reference.clone()),
            buyer(),
            Json(IprReviewBody {
                status: "under_review".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        let err = review_ipr(
            State(st.clone()),
            Path(reference.clone()),
            admin(),
            Json(IprReviewBody {
                status: "action_taken".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // received → under_review → action_taken; then terminal.
        let got = review_ipr(
            State(st.clone()),
            Path(reference.clone()),
            admin(),
            Json(IprReviewBody {
                status: "under_review".into(),
                reason: None,
            }),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(got.status, "under_review");
        let got = review_ipr(
            State(st.clone()),
            Path(reference.clone()),
            admin(),
            Json(IprReviewBody {
                status: "action_taken".into(),
                reason: None,
            }),
        )
        .await
        .unwrap()
        .0
        .data;
        assert_eq!(got.status, "action_taken");
        let err = review_ipr(
            State(st.clone()),
            Path(reference.clone()),
            admin(),
            Json(IprReviewBody {
                status: "closed".into(),
                reason: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // The reporter sees the resolved status; the admin queue lists
        // it under action_taken and not under received.
        let got = get_ipr(State(st.clone()), Path(reference.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(got.status, "action_taken");
        let q = list_ipr_admin(
            State(st.clone()),
            admin(),
            Query(AdminIprQuery {
                status: Some("action_taken".into()),
                pagination: Pagination::default(),
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(q.total, 1);
        let q = list_ipr_admin(
            State(st.clone()),
            admin(),
            Query(AdminIprQuery {
                status: Some("received".into()),
                pagination: Pagination::default(),
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(q.total, 0);
        let err = list_ipr_admin(
            State(st.clone()),
            buyer(),
            Query(AdminIprQuery {
                status: None,
                pagination: Pagination::default(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn affiliate_signup_pending_with_null_rate_and_zero_stats() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        // /me is a 200 with no record before signup (Loop 14 P3: it
        // used to 404, logging a console 404 on every affiliate-page
        // visit for non-affiliates); /stats still 404s — the page
        // only calls it for enrolled users.
        let me = affiliate_me(State(st.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert!(!me.already_signed_up);
        assert!(me.record.is_none());
        assert!(matches!(
            affiliate_stats(State(st.clone()), buyer())
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        // Signup: 201, pending, null rate, tracking code present.
        let (code, res) = affiliate_signup(
            State(st.clone()),
            buyer(),
            Json(AffiliateSignupBody {
                name: "Buyer One".into(),
                email: "b@t.test".into(),
                channel: "Influencer".into(),
                note: None,
                facebook_page: None,
                instagram: None,
                youtube: None,
                website: None,
                followers: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        assert_eq!(res.0.data.record.as_ref().unwrap().status, "pending");
        assert_eq!(res.0.data.record.as_ref().unwrap().commission_rate, None);
        assert!(res
            .0
            .data
            .record
            .as_ref()
            .unwrap()
            .code
            .starts_with("NK-AF-"));
        assert!(!res.0.data.already_signed_up);
        // Repeat signup returns the same record (200, idempotent).
        let (code, res) = affiliate_signup(
            State(st.clone()),
            buyer(),
            Json(AffiliateSignupBody {
                name: "Buyer One".into(),
                email: "b@t.test".into(),
                channel: "Coupon sites".into(),
                note: None,
                facebook_page: None,
                instagram: None,
                youtube: None,
                website: None,
                followers: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(code, StatusCode::OK);
        assert!(res.0.data.already_signed_up);
        assert_eq!(res.0.data.record.as_ref().unwrap().channel, "Influencer");
        // /me returns the record; /stats are real zeros, rate null.
        let me = affiliate_me(State(st.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(me.record.as_ref().unwrap().status, "pending");
        let stats = affiliate_stats(State(st.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(stats.clicks, 0);
        assert_eq!(stats.orders, 0);
        assert_eq!(stats.commissions, 0);
        assert_eq!(stats.commission_rate, None);
        // Other user has no record (ownership isolation): /me is a
        // 200 with already_signed_up false, not a 404.
        let other_me = affiliate_me(State(st.clone()), other())
            .await
            .unwrap()
            .0
            .data;
        assert!(!other_me.already_signed_up);
        assert!(other_me.record.is_none());
        // Bad channel is a 400.
        let err = affiliate_signup(
            State(st.clone()),
            other(),
            Json(AffiliateSignupBody {
                name: "Other".into(),
                email: "o@t.test".into(),
                channel: "Carrier pigeon".into(),
                note: None,
                facebook_page: None,
                instagram: None,
                youtube: None,
                website: None,
                followers: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn public_stats_counts_live_data_and_empty_db() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let stats = public_stats(State(st.clone()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(stats.products, 1);
        assert_eq!(stats.stores, 1);
        assert_eq!(stats.orders, 0);
        assert_eq!(stats.reviews, 0);
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, rating, body) VALUES ('r1', 'f9204', 'u-buyer', 5, 'great')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let stats = public_stats(State(st.clone()), Query(vec![]))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(stats.reviews, 1);
        // Service records: empty list, honest note, never invented rows.
        let recs = service_records(State(st.clone()), buyer())
            .await
            .unwrap()
            .0
            .data;
        assert!(recs.records.is_empty());
        assert!(recs.note.contains("No help/Eva service records exist yet"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn coupon_collect_masks_bound_coupon_like_validate_and_get() {
        // Loop 16 (E8 P2 / BE-7): a coupon bound to another user
        // must collect as not-found — same error as an unknown
        // code — never 201/409, and never land in the guesser's
        // wallet. The bound owner can still collect their own.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query("INSERT INTO product_coupons (id, code, kind, percent, off, min_spend, scope, max_discount, active) VALUES ('c-bound', 'BOUND10', 'percent', 10, 0, 0, 'sitewide', NULL, 1), ('c-bound-off', 'BOUNDOFF', 'percent', 10, 0, 0, 'sitewide', NULL, 0)")
            .execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO user_coupons (user_id, coupon_id) VALUES ('u-other', 'c-bound'), ('u-other', 'c-bound-off')")
            .execute(&pool).await.unwrap();
        let st = state(pool);
        // Guesser: bound code is indistinguishable from unknown,
        // including when the bound coupon is inactive (mask runs
        // before the inactive conflict).
        for code in ["BOUND10", "bound10", "BOUNDOFF"] {
            let err = collect_coupon(State(st.clone()), Path(code.into()), buyer())
                .await
                .unwrap_err();
            assert!(matches!(err, ApiError::NotFound(_)), "code={code}");
            assert_eq!(
                err.to_string(),
                format!("not found: coupon not found: {code}")
            );
        }
        // Nothing landed in the guesser's wallet.
        let wallet: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM coupon_wallet WHERE user_id = 'u-buyer'")
                .fetch_one(&st.pool)
                .await
                .unwrap();
        assert_eq!(wallet, 0);
        // Owner collects their own bound coupon fine; their own
        // inactive bound coupon still conflicts (real state, no
        // mask needed for the owner).
        let (code, res) = collect_coupon(State(st.clone()), Path("BOUND10".into()), other())
            .await
            .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        assert_eq!(res.0.data.code, "BOUND10");
        let err = collect_coupon(State(st.clone()), Path("BOUNDOFF".into()), other())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn coupon_collect_is_rate_limited_per_user() {
        // Loop 16 (BE-7): guessing via collect stops at the same
        // per-minute bound as validate. A unique user id keeps
        // this off every other test's bucket; the rate check runs
        // before any DB lookup, so unknown codes still count.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool);
        let guesser = AuthUser {
            user_id: format!("u-collect-rl-{}", Uuid::new_v4()),
            email: "rl@t.test".into(),
            role: "buyer".into(),
        };
        for _ in 0..COUPON_COLLECT_PER_MIN {
            let err = collect_coupon(
                State(st.clone()),
                Path("GUESS".into()),
                AuthUser {
                    user_id: guesser.user_id.clone(),
                    email: guesser.email.clone(),
                    role: guesser.role.clone(),
                },
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::NotFound(_)));
        }
        let err = collect_coupon(State(st.clone()), Path("GUESS".into()), guesser)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn unverified_new_account_blocked_from_affiliate_signup_and_coupon_collect() {
        // P1-15 final gap: explicit unverified row (what password
        // registration records for a brand-new account) blocks
        // both money-benefit claims; verifying unblocks; a
        // pre-cutoff account with no row is grandfathered.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        // Fixture seeds a verified row; flip it to the explicit
        // unverified shape password registration records.
        sqlx::query(
            "UPDATE user_email_verification \
             SET verified_at = NULL, method = 'password' \
             WHERE user_id = 'u-buyer'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool);
        let signup = |user: AuthUser| {
            affiliate_signup(
                State(st.clone()),
                user,
                Json(AffiliateSignupBody {
                    name: "Buyer One".into(),
                    email: "b@t.test".into(),
                    channel: "Influencer".into(),
                    note: None,
                    facebook_page: None,
                    instagram: None,
                    youtube: None,
                    website: None,
                    followers: None,
                }),
            )
        };
        let err = signup(buyer()).await.unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err}");
        let err = collect_coupon(State(st.clone()), Path("NOOK10".into()), buyer())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err}");
        // Nothing was created by the blocked claims.
        let (affiliates, wallet): (i64, i64) = sqlx::query_as(
            "SELECT (SELECT COUNT(*) FROM affiliates WHERE user_id = 'u-buyer'), \
                    (SELECT COUNT(*) FROM coupon_wallet WHERE user_id = 'u-buyer')",
        )
        .fetch_one(&st.pool)
        .await
        .unwrap();
        assert_eq!((affiliates, wallet), (0, 0));
        // Grandfathered: pre-cutoff account, no verification row.
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role, created_at) \
             VALUES ('u-old', 'old@t.test', 'x', 'Old', 'buyer', '2026-01-01 00:00:00')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let old = AuthUser {
            user_id: "u-old".into(),
            email: "old@t.test".into(),
            role: "buyer".into(),
        };
        let (code, _) = collect_coupon(State(st.clone()), Path("NOOK10".into()), old)
            .await
            .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        // Once verified, the same claims succeed.
        sqlx::query(
            "UPDATE user_email_verification SET verified_at = datetime('now') \
             WHERE user_id = 'u-buyer'",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let (code, _) = signup(buyer()).await.unwrap();
        assert_eq!(code, StatusCode::CREATED);
        let (code, _) = collect_coupon(State(st.clone()), Path("NOOK10".into()), buyer())
            .await
            .unwrap();
        assert_eq!(code, StatusCode::CREATED);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn follow_cycle_write_churn_cap_l20() {
        // Loop 20 (E8 §4): follow/unfollow cycles share the
        // 120/min write-churn bucket. Unique user id.
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) \
             VALUES ('l20-follow', 'l20f@t', 'x', 'L20', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = state(pool.clone());
        let auth = AuthUser {
            user_id: "l20-follow".into(),
            email: "l20f@t".into(),
            role: "buyer".into(),
        };
        for _ in 0..60 {
            let _ = follow_store(State(st.clone()), Path("urban".into()), auth.clone())
                .await
                .unwrap();
            let _ = unfollow_store(State(st.clone()), Path("urban".into()), auth.clone())
                .await
                .unwrap();
        }
        let err = follow_store(State(st.clone()), Path("urban".into()), auth.clone())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let n: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM store_follows WHERE user_id = 'l20-follow'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(n, 0);
        // Unknown store still 404s first; another user is fine.
        assert!(matches!(
            follow_store(State(st.clone()), Path("nope".into()), auth)
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        let _ = follow_store(State(st), Path("urban".into()), other())
            .await
            .unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn social_link_rejects_dangerous_schemes() {
        for bad in [
            "javascript:alert(1)",
            "JaVaScRiPt:alert(1)",
            "data:text/html,x",
            "vbscript:x",
            "https://ok.example/\" onclick=\"x",
        ] {
            assert!(
                clean_social_link("website", &Some(bad.to_string())).is_err(),
                "{bad}"
            );
        }
        for good in [
            "https://facebook.com/page",
            "http://example.com",
            "@handle",
            "example.com/shop",
            "example.com:8080/shop",
        ] {
            assert_eq!(
                clean_social_link("website", &Some(good.to_string()))
                    .unwrap()
                    .as_deref(),
                Some(good),
                "{good}"
            );
        }
        assert_eq!(clean_social_link("website", &None).unwrap(), None);
        assert_eq!(
            clean_social_link("website", &Some("  ".into())).unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn brand_guard_reserved_registered_and_own_brand() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        // Reserved platform names always refused.
        assert!(guard_brand_claim(&pool, "urban", Some("Nook Choice"))
            .await
            .is_err());
        assert!(guard_brand_claim(&pool, "urban", Some(" nook "))
            .await
            .is_err());
        // Unregistered own brand passes; blank passes.
        guard_brand_claim(&pool, "urban", Some("Urban Thread"))
            .await
            .unwrap();
        guard_brand_claim(&pool, "urban", None).await.unwrap();
        // Registered brand, no owner: needs brand_auth on the store.
        sqlx::query("INSERT INTO brands (id, name) VALUES ('b1', 'Puma')")
            .execute(&pool)
            .await
            .unwrap();
        assert!(guard_brand_claim(&pool, "urban", Some("puma"))
            .await
            .is_err());
        sqlx::query("UPDATE stores SET brand_auth = 1 WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        guard_brand_claim(&pool, "urban", Some("Puma"))
            .await
            .unwrap();
        // Owned by another store: refused even with brand_auth.
        sqlx::query(
            "INSERT INTO stores (id, name, slug, status) VALUES ('other-store', 'Other', 'other-store', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE brands SET verified = 1, owner_store_id = 'other-store' WHERE id = 'b1'",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert!(guard_brand_claim(&pool, "urban", Some("Puma"))
            .await
            .is_err());
        guard_brand_claim(&pool, "other-store", Some("Puma"))
            .await
            .unwrap();
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn store_rating_recompute_and_followed_live_rating() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        // Two live reviews (5 + 3) and one hidden (1): avg 4.0,
        // not the stored 4.5.
        sqlx::query(
            "INSERT INTO reviews (id, product_id, user_id, rating, body, hidden) VALUES \
             ('r1','f9204','u-buyer',5,'',0), ('r2','f9204','u-other',3,'',0), \
             ('r3','f9204',NULL,1,'',1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(recompute_store_rating(&pool, "urban").await.unwrap(), 1);
        let rating: f64 = sqlx::query_scalar("SELECT rating FROM stores WHERE id='urban'")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert!((rating - 4.0).abs() < 1e-9);
        // Drift the stored column again: followed-stores reads live.
        sqlx::query("UPDATE stores SET rating = 1.0 WHERE id='urban'")
            .execute(&pool)
            .await
            .unwrap();
        let st = state(pool.clone());
        follow_store(State(st.clone()), Path("urban".into()), buyer())
            .await
            .unwrap();
        let mine = list_followed_stores(
            State(st),
            buyer(),
            Query(Pagination::default()),
            Query(vec![]),
        )
        .await
        .unwrap()
        .0;
        assert!((mine.items[0].rating.unwrap() - 4.0).abs() < 1e-9);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn choice_award_admin_only_kyc_gated_audited_notified() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        sqlx::query("UPDATE stores SET owner_user_id = 'u-other' WHERE id = 'urban'")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("UPDATE products SET status = 'active' WHERE id = 'f9204'")
            .execute(&pool)
            .await
            .unwrap();
        let st = state(pool.clone());
        let admin = AuthUser {
            user_id: "u-buyer".into(),
            email: "b@t.test".into(),
            role: "admin".into(),
        };
        let body = |choice: bool| ChoiceBody {
            choice,
            reason: Some("quality".into()),
        };
        // Non-admin refused.
        assert!(set_product_choice_admin(
            State(st.clone()),
            Path("f9204".into()),
            other(),
            Json(body(true)),
        )
        .await
        .is_err());
        // KYC not approved yet: award refused.
        assert!(set_product_choice_admin(
            State(st.clone()),
            Path("f9204".into()),
            admin.clone(),
            Json(body(true)),
        )
        .await
        .is_err());
        sqlx::query(
            "INSERT INTO seller_kyc (store_id, status) VALUES ('urban', 'approved') \
             ON CONFLICT(store_id) DO UPDATE SET status = 'approved'",
        )
        .execute(&pool)
        .await
        .unwrap();
        let res = set_product_choice_admin(
            State(st.clone()),
            Path("f9204".into()),
            admin.clone(),
            Json(body(true)),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(res.choice);
        let audits: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_audit_log WHERE action='product.choice_award'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(audits, 1);
        let notes: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM notifications WHERE user_id='u-other' AND kind='choice'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(notes, 1);
        // Revoke works even though it is a removal.
        let res =
            set_product_choice_admin(State(st), Path("f9204".into()), admin, Json(body(false)))
                .await
                .unwrap()
                .0
                .data;
        assert!(!res.choice);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[tokio::test]
    async fn collect_mirrors_coupons_off_and_aff_gate_batch_c() {
        let (pool, dir) = test_pool().await;
        fixture(&pool).await;
        let st = state(pool.clone());
        // Fake AFF lookalike: unknown even while coupons ON.
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, off, min_spend, scope, max_discount, active, is_select) \
             VALUES ('c-fake-aff', 'urban', 'AFF-FAKE100', 'percent', 100, 0, 0, 'store', NULL, 1, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let err = collect_coupon(State(st.clone()), Path("AFF-FAKE100".into()), buyer())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)), "{err:?}");
        // Coupons OFF: ordinary coupon collect is unknown too.
        sqlx::query("UPDATE platform_settings SET value = '0' WHERE key = 'coupons_enabled'")
            .execute(&pool)
            .await
            .unwrap();
        let err = collect_coupon(State(st), Path("NOOK10".into()), buyer())
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)), "{err:?}");
        std::fs::remove_dir_all(&dir).ok();
    }
}
