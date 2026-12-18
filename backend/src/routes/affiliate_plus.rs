//! Affiliate plus (2026-12-15, CEO request): confirmation rate,
//! social connect fields, income estimate support data, trending
//! products, payout calendar, fraud alerts, support tickets and
//! seller-controlled small affiliate coupons.
//!
//! Honesty rules carried over from `affiliate.rs`: no invented
//! money. Payout calendar dates are the planned schedule and are
//! labelled demo until the payout rail is live. Coupon discount is
//! seller-controlled per store, hard-capped at 5%, default off.

use axum::extract::{Path, State};
use axum::routing::{get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/affiliate/plus", get(affiliate_plus))
        .route("/api/v1/affiliate/social", put(update_social))
        .route(
            "/api/v1/affiliate/support-tickets",
            get(list_tickets).post(create_ticket),
        )
        .route(
            "/api/v1/affiliate/support-tickets/:id/reply",
            post(reply_ticket),
        )
        .route(
            "/api/v1/admin/affiliate-support-tickets",
            get(admin_list_tickets),
        )
        .route(
            "/api/v1/admin/affiliate-support-tickets/:id/reply",
            post(admin_reply_ticket),
        )
        .route(
            "/api/v1/admin/affiliate-support-tickets/:id/status",
            patch(admin_ticket_status),
        )
        .route(
            "/api/v1/admin/affiliate-fraud-alerts",
            get(admin_fraud_alerts),
        )
        .route(
            "/api/v1/seller/affiliate-coupon",
            get(seller_coupon_setting).put(seller_put_coupon_setting),
        )
}

async fn require_affiliate(pool: &SqlitePool, user_id: &str) -> Result<(String, String, String)> {
    let row = sqlx::query("SELECT id, code, status FROM affiliates WHERE user_id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("no affiliate record for this user".into()))?;
    Ok((
        row.try_get("id")?,
        row.try_get("code")?,
        row.try_get("status")?,
    ))
}

/// Planned payout days of month. Demo schedule until payout rail
/// is live; labelled as such in every response.
const PAYOUT_DAYS: [i64; 2] = [1, 15];

fn next_payout_dates(today_day: i64) -> Vec<String> {
    // Returns labels like "15th of this month" / "1st of next month"
    // so no fake exact date is promised across month lengths.
    let mut out = Vec::new();
    for d in PAYOUT_DAYS {
        if d > today_day {
            out.push(format!("{d} tarikh (ei mash)"));
        }
    }
    for d in PAYOUT_DAYS {
        if out.len() >= 2 {
            break;
        }
        out.push(format!("{d} tarikh (porer mash)"));
    }
    out.truncate(2);
    out
}

/// Coupon code for one affiliate at one store. Store-scoped so the
/// seller who enabled the discount is the one who funds it.
pub fn coupon_code(affiliate_code: &str, store_slug: &str) -> String {
    let short: String = affiliate_code
        .trim_start_matches("NK-AF-")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .collect();
    let store: String = store_slug
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect::<String>()
        .to_ascii_uppercase();
    // Slug-prefix collisions (abcdefgh-one vs -two) used to mint
    // the same code for two stores (QA 2026-12-15); a short hash
    // of the full slug separates them.
    let mut hash: u32 = 2166136261;
    for b in store_slug.bytes() {
        hash ^= b as u32;
        hash = hash.wrapping_mul(16777619);
    }
    format!("AFF-{short}-{store}-{:04X}", hash & 0xffff)
}

/// Create/refresh product_coupons rows for every approved affiliate
/// at a store whose seller enabled a discount. Percent is the
/// seller's setting, already capped at 5 by the table CHECK.
async fn sync_store_coupons(pool: &SqlitePool, store_id: &str) -> Result<()> {
    // One transaction: deactivate-stale + re-create must not leave
    // a half-synced store visible at checkout (DB P2).
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    let result = sync_store_coupons_tx(&mut tx, store_id).await;
    match result {
        Ok(()) => {
            tx.commit().await?;
            Ok(())
        }
        Err(e) => {
            let _ = tx.rollback().await;
            Err(e)
        }
    }
}

async fn sync_store_coupons_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    store_id: &str,
) -> Result<()> {
    let setting = sqlx::query(
        "SELECT s.discount_percent, st.slug FROM affiliate_coupon_settings s \
         JOIN stores st ON st.id = s.store_id WHERE s.store_id = ?",
    )
    .bind(store_id)
    .fetch_optional(&mut **tx)
    .await?;
    let Some(setting) = setting else {
        return Ok(());
    };
    let percent: i64 = setting.try_get("discount_percent")?;
    let slug: String = setting.try_get("slug")?;
    if percent <= 0 {
        sqlx::query(
            "UPDATE product_coupons SET active = 0 WHERE store_id = ? AND code LIKE 'AFF-%'",
        )
        .bind(store_id)
        .execute(&mut **tx)
        .await?;
        return Ok(());
    }
    // Clear stale AFF rows (suspended affiliates, old code
    // format) before re-creating current ones.
    sqlx::query("UPDATE product_coupons SET active = 0 WHERE store_id = ? AND code LIKE 'AFF-%'")
        .bind(store_id)
        .execute(&mut **tx)
        .await?;
    let affiliates = sqlx::query(
        "SELECT a.code FROM affiliates a JOIN users u ON u.id = a.user_id \
         WHERE a.status = 'approved' AND u.suspended_at IS NULL",
    )
    .fetch_all(&mut **tx)
    .await?;
    for a in affiliates {
        let code: String = a.try_get("code")?;
        let ccode = coupon_code(&code, &slug);
        sqlx::query(
            "INSERT INTO product_coupons \
             (id, store_id, code, kind, percent, off, min_spend, scope, max_discount, active) \
             VALUES (?, ?, ?, 'percent', ?, 0, 0, 'store', 200, 1) \
             ON CONFLICT(code) DO UPDATE SET percent = excluded.percent, kind = 'percent', off = 0, min_spend = 0, scope = 'store', max_discount = 200, active = 1 WHERE product_coupons.store_id = excluded.store_id",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(store_id)
        .bind(&ccode)
        .bind(percent)
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

/// Sync ONE affiliate's AFF coupons across every enabled store
/// (P1 #9): approval creates/activates their codes at once (the
/// codes the dashboard shows must work at checkout), and leaving
/// approved (suspend/reject/pending, or user suspended)
/// deactivates them in the same call. Called from admin
/// status changes + bulk approve (affiliate.rs) and self-healed
/// on the affiliate's own plus read, so a status change made
/// through any other path still converges.
pub(crate) async fn sync_affiliate_coupons(
    pool: &SqlitePool,
    affiliate_id: &str,
) -> Result<()> {
    let row = sqlx::query(
        "SELECT a.code, a.status, u.suspended_at \
         FROM affiliates a JOIN users u ON u.id = a.user_id \
         WHERE a.id = ?",
    )
    .bind(affiliate_id)
    .fetch_optional(pool)
    .await?;
    let Some(row) = row else {
        return Ok(());
    };
    let code: String = row.try_get("code")?;
    let status: String = row.try_get("status")?;
    let suspended = row
        .try_get::<Option<String>, _>("suspended_at")?
        .is_some();
    let stores = sqlx::query(
        "SELECT s.store_id, s.discount_percent, st.slug \
         FROM affiliate_coupon_settings s \
         JOIN stores st ON st.id = s.store_id \
         WHERE s.discount_percent BETWEEN 1 AND 5",
    )
    .fetch_all(pool)
    .await?;
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    for st in &stores {
        let store_id: String = st.try_get("store_id")?;
        let percent: i64 = st.try_get("discount_percent")?;
        let slug: String = st.try_get("slug")?;
        let ccode = coupon_code(&code, &slug);
        if status == "approved" && !suspended {
            sqlx::query(
                "INSERT INTO product_coupons \
                 (id, store_id, code, kind, percent, off, min_spend, scope, max_discount, active) \
                 VALUES (?, ?, ?, 'percent', ?, 0, 0, 'store', 200, 1) \
                 ON CONFLICT(code) DO UPDATE SET percent = excluded.percent, kind = 'percent', off = 0, min_spend = 0, scope = 'store', max_discount = 200, active = 1 WHERE product_coupons.store_id = excluded.store_id",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(&store_id)
            .bind(&ccode)
            .bind(percent)
            .execute(&mut *tx)
            .await?;
        } else {
            sqlx::query(
                "UPDATE product_coupons SET active = 0 \
                 WHERE store_id = ? AND UPPER(code) = ?",
            )
            .bind(&store_id)
            .bind(ccode.to_ascii_uppercase())
            .execute(&mut *tx)
            .await?;
        }
    }
    tx.commit().await?;
    Ok(())
}

/// Which affiliate owns an AFF- coupon code, if any. Used by
/// checkout so a coupon sale counts for that affiliate even
/// without a tracking-link cookie.
///
/// Full-code verification (P1, 2026-12-16), consistent with
/// `genuine_aff_coupon_for_order` in affiliate.rs: parsing only
/// the `AFF-<short>-…` prefix let a seller-minted lookalike
/// resolve to an affiliate at a store that never opted in. The
/// WHOLE code must now be exactly the system code for that
/// affiliate at a store with an enabled 1–5% setting and an
/// active synced coupon row at exactly that percent (percent
/// kind, no flat off, max_discount 1–200, not Select).
pub async fn affiliate_id_for_coupon(pool: &SqlitePool, code: &str) -> Option<String> {
    let code = code.trim().to_ascii_uppercase();
    let rest = code.strip_prefix("AFF-")?;
    let short = rest.split('-').next()?;
    if short.len() < 4 {
        return None;
    }
    let rows = sqlx::query(
        "SELECT a.id AS affiliate_id, a.code AS affiliate_code, st.slug AS store_slug \
         FROM affiliates a \
         JOIN users u ON u.id = a.user_id AND u.suspended_at IS NULL \
         JOIN product_coupons pc ON UPPER(pc.code) = ? \
         JOIN stores st ON st.id = pc.store_id \
         JOIN affiliate_coupon_settings s ON s.store_id = pc.store_id \
         WHERE a.status = 'approved' AND substr(a.code, 7) = ? \
           AND s.discount_percent BETWEEN 1 AND 5 \
           AND pc.scope = 'store' AND pc.kind = 'percent' \
           AND pc.percent = s.discount_percent AND pc.off = 0 \
           AND pc.max_discount IS NOT NULL \
           AND pc.max_discount BETWEEN 1 AND 200 \
           AND pc.is_select = 0 AND pc.active = 1",
    )
    .bind(&code)
    .bind(short)
    .fetch_all(pool)
    .await
    .ok()?;
    for row in &rows {
        let affiliate_code: String = row.try_get("affiliate_code").ok()?;
        let store_slug: String = row.try_get("store_slug").ok()?;
        if coupon_code(&affiliate_code, &store_slug).to_ascii_uppercase() == code {
            return row.try_get("affiliate_id").ok();
        }
    }
    None
}

async fn affiliate_plus(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let pool = &state.pool;
    let (affiliate_id, code, status) = require_affiliate(pool, &auth.user_id).await?;
    // Self-heal coupon sync (P1 #9): codes shown below must exist
    // and be active at checkout; a suspended affiliate's codes
    // deactivate even if the status change bypassed affiliate.rs.
    let _ = sync_affiliate_coupons(pool, &affiliate_id).await;

    // Confirmation rate: of the orders attributed to this
    // affiliate, how many got confirmed (confirmed/shipped/
    // delivered/completed) vs cancelled. Placed = not decided yet.
    let conf = sqlx::query(
        "SELECT COUNT(*) AS total, \
         SUM(CASE WHEN o.status IN ('confirmed','shipped','delivered','completed') THEN 1 ELSE 0 END) AS confirmed, \
         SUM(CASE WHEN o.status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled, \
         SUM(CASE WHEN o.status = 'placed' THEN 1 ELSE 0 END) AS pending \
         FROM affiliate_conversions c JOIN orders o ON o.id = c.order_id \
         WHERE c.affiliate_id = ?",
    )
    .bind(&affiliate_id)
    .fetch_one(pool)
    .await?;
    let total: i64 = conf.try_get("total").unwrap_or(0);
    let confirmed: i64 = conf.try_get::<Option<i64>, _>("confirmed")?.unwrap_or(0);
    let cancelled: i64 = conf.try_get::<Option<i64>, _>("cancelled")?.unwrap_or(0);
    let pending: i64 = conf.try_get::<Option<i64>, _>("pending")?.unwrap_or(0);
    let decided = confirmed + cancelled;
    let confirmation_rate = if decided > 0 {
        (confirmed as f64) * 100.0 / (decided as f64)
    } else {
        0.0
    };

    // Trending products: most affiliate clicks + orders in 7 days.
    let trending = sqlx::query(
        "SELECT p.id, p.name, p.price, p.stock, \
         (SELECT COUNT(*) FROM affiliate_clicks ac \
            JOIN affiliate_links al ON al.id = ac.link_id \
            WHERE al.product_id = p.id AND ac.is_valid = 1 \
              AND ac.created_at >= datetime('now','-7 days')) AS clicks7, \
         (SELECT COUNT(*) FROM affiliate_conversions cv \
            JOIN affiliate_links al2 ON al2.id = cv.link_id \
            WHERE al2.product_id = p.id \
              AND cv.created_at >= datetime('now','-7 days')) AS orders7 \
         FROM products p WHERE p.stock > 0 AND p.deleted = 0 AND p.status = 'active' \
         ORDER BY (clicks7 + orders7 * 5) DESC, p.sold DESC LIMIT 10",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let trending: Vec<serde_json::Value> = trending
        .iter()
        .map(|r| {
            serde_json::json!({
                "id": r.try_get::<String,_>("id").unwrap_or_default(),
                "name": r.try_get::<String,_>("name").unwrap_or_default(),
                "price": r.try_get::<i64,_>("price").unwrap_or(0),
                "stock": r.try_get::<i64,_>("stock").unwrap_or(0),
                "clicks_7d": r.try_get::<i64,_>("clicks7").unwrap_or(0),
                "orders_7d": r.try_get::<i64,_>("orders7").unwrap_or(0),
            })
        })
        .collect();

    // My coupons: stores whose seller enabled a discount.
    let coupon_rows = sqlx::query(
        "SELECT st.name AS store_name, st.slug, s.discount_percent \
         FROM affiliate_coupon_settings s JOIN stores st ON st.id = s.store_id \
         WHERE s.discount_percent > 0 ORDER BY st.name",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    let coupons: Vec<serde_json::Value> = if status != "approved" {
        Vec::new()
    } else {
        coupon_rows
            .iter()
            .map(|r| {
                let slug: String = r.try_get("slug").unwrap_or_default();
                serde_json::json!({
                    "store_name": r.try_get::<String,_>("store_name").unwrap_or_default(),
                    "code": coupon_code(&code, &slug),
                    "discount_percent": r.try_get::<i64,_>("discount_percent").unwrap_or(0),
                    "max_discount_taka": 200,
                })
            })
            .collect()
    };

    // Fraud alert for self: bot/duplicate click share in 7 days.
    let click_stats = sqlx::query(
        "SELECT COUNT(*) AS total, \
         SUM(CASE WHEN ac.is_bot = 1 OR ac.is_valid = 0 THEN 1 ELSE 0 END) AS flagged \
         FROM affiliate_clicks ac JOIN affiliate_links al ON al.id = ac.link_id \
         WHERE al.affiliate_id = ? AND ac.created_at >= datetime('now','-7 days')",
    )
    .bind(&affiliate_id)
    .fetch_one(pool)
    .await
    .ok();
    let (ctotal, cflagged) = match &click_stats {
        Some(r) => (
            r.try_get::<i64, _>("total").unwrap_or(0),
            r.try_get::<Option<i64>, _>("flagged")
                .ok()
                .flatten()
                .unwrap_or(0),
        ),
        None => (0, 0),
    };
    let mut alerts: Vec<serde_json::Value> = Vec::new();
    if ctotal >= 20 && cflagged * 100 / ctotal.max(1) >= 30 {
        alerts.push(serde_json::json!({
            "kind": "bot_click_share",
            "message": "Apnar link e onek bot/duplicate click ashtese. Egula commission e count hoy na. Share er jayga check korun.",
            "flagged": cflagged, "total": ctotal,
        }));
    }
    if decided >= 5 && confirmation_rate < 50.0 {
        alerts.push(serde_json::json!({
            "kind": "low_confirmation",
            "message": "Apnar order confirm rate kom. Buyer ke real product bujhiye share korun, cancel hole commission kata jay.",
            "confirmation_rate": confirmation_rate,
        }));
    }

    let social = sqlx::query(
        "SELECT facebook_page, instagram, youtube, website, followers \
         FROM affiliates WHERE id = ?",
    )
    .bind(&affiliate_id)
    .fetch_one(pool)
    .await?;

    let today_day: i64 = sqlx::query_scalar("SELECT CAST(strftime('%d','now') AS INTEGER)")
        .fetch_one(pool)
        .await
        .unwrap_or(1);

    Ok(Json(ApiResponse::new(serde_json::json!({
        "confirmation": {
            "total_orders": total,
            "confirmed": confirmed,
            "cancelled": cancelled,
            "pending": pending,
            "confirmation_rate": (confirmation_rate * 10.0).round() / 10.0,
        },
        "trending_products": trending,
        "coupons": coupons,
        "payout_calendar": {
            "demo": true,
            "note": "Demo schedule - payout rail live hole ei date e taka pathano hobe",
            "next": next_payout_dates(today_day),
        },
        "fraud_alerts": alerts,
        "social": {
            "facebook_page": social.try_get::<Option<String>,_>("facebook_page")?,
            "instagram": social.try_get::<Option<String>,_>("instagram")?,
            "youtube": social.try_get::<Option<String>,_>("youtube")?,
            "website": social.try_get::<Option<String>,_>("website")?,
            "followers": social.try_get::<Option<i64>,_>("followers")?,
        },
    }))))
}

#[derive(Debug, Deserialize)]
pub struct SocialBody {
    pub facebook_page: Option<String>,
    pub instagram: Option<String>,
    pub youtube: Option<String>,
    pub website: Option<String>,
    pub followers: Option<i64>,
}

fn clean_social(v: &Option<String>) -> Result<Option<String>> {
    let s = v.as_deref().map(str::trim).filter(|s| !s.is_empty());
    match s {
        None => Ok(None),
        Some(s) if s.chars().count() > 300 => Err(ApiError::BadRequest(
            "social link must be at most 300 chars".into(),
        )),
        Some(s) => Ok(Some(s.to_string())),
    }
}

async fn update_social(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<SocialBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    crate::routes::affiliate::require_affiliate_write(
        &state.pool,
        &auth.user_id,
        false,
        "editing social links",
    )
    .await?;
    let (affiliate_id, _, _) = require_affiliate(&state.pool, &auth.user_id).await?;
    if let Some(f) = body.followers {
        if !(0..=1_000_000_000).contains(&f) {
            return Err(ApiError::BadRequest("followers out of range".into()));
        }
    }
    sqlx::query(
        "UPDATE affiliates SET facebook_page = ?, instagram = ?, youtube = ?, \
         website = ?, followers = ? WHERE id = ?",
    )
    .bind(clean_social(&body.facebook_page)?)
    .bind(clean_social(&body.instagram)?)
    .bind(clean_social(&body.youtube)?)
    .bind(clean_social(&body.website)?)
    .bind(body.followers)
    .bind(&affiliate_id)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "updated": true }),
    )))
}

// ---------------------------------------------------------------------------
// Support tickets
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct TicketBody {
    pub subject: String,
    pub body: String,
}

#[derive(Debug, Deserialize)]
pub struct ReplyBody {
    pub body: String,
}

async fn ticket_json(pool: &SqlitePool, ticket_id: &str) -> Result<serde_json::Value> {
    let t = sqlx::query(
        "SELECT id, affiliate_id, subject, status, created_at, updated_at \
         FROM affiliate_support_tickets WHERE id = ?",
    )
    .bind(ticket_id)
    .fetch_one(pool)
    .await?;
    let msgs = sqlx::query(
        "SELECT sender, body, created_at FROM affiliate_support_messages \
         WHERE ticket_id = ? ORDER BY created_at, rowid",
    )
    .bind(ticket_id)
    .fetch_all(pool)
    .await?;
    Ok(serde_json::json!({
        "id": t.try_get::<String,_>("id")?,
        "affiliate_id": t.try_get::<String,_>("affiliate_id")?,
        "subject": t.try_get::<String,_>("subject")?,
        "status": t.try_get::<String,_>("status")?,
        "created_at": t.try_get::<String,_>("created_at")?,
        "updated_at": t.try_get::<String,_>("updated_at")?,
        "messages": msgs.iter().map(|m| serde_json::json!({
            "sender": m.try_get::<String,_>("sender").unwrap_or_default(),
            "body": m.try_get::<String,_>("body").unwrap_or_default(),
            "created_at": m.try_get::<String,_>("created_at").unwrap_or_default(),
        })).collect::<Vec<_>>(),
    }))
}

fn clean_text(s: &str, max: usize, field: &str) -> Result<String> {
    let s = s.trim();
    if s.is_empty() || s.chars().count() > max {
        return Err(ApiError::BadRequest(format!(
            "{field} is required (max {max} chars)"
        )));
    }
    Ok(s.to_string())
}

async fn create_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<TicketBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    crate::routes::affiliate::require_affiliate_write(
        &state.pool,
        &auth.user_id,
        false,
        "opening a support ticket",
    )
    .await?;
    let (affiliate_id, _, _) = require_affiliate(&state.pool, &auth.user_id).await?;
    let subject = clean_text(&body.subject, 200, "subject")?;
    let text = clean_text(&body.body, 4000, "body")?;
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO affiliate_support_tickets (id, affiliate_id, subject) VALUES (?, ?, ?)",
    )
    .bind(&id)
    .bind(&affiliate_id)
    .bind(&subject)
    .execute(&state.pool)
    .await?;
    sqlx::query(
        "INSERT INTO affiliate_support_messages (id, ticket_id, sender, body) \
         VALUES (?, ?, 'affiliate', ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&text)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(ticket_json(&state.pool, &id).await?)))
}

async fn list_tickets(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let (affiliate_id, _, _) = require_affiliate(&state.pool, &auth.user_id).await?;
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM affiliate_support_tickets WHERE affiliate_id = ? \
         ORDER BY updated_at DESC LIMIT 50",
    )
    .bind(&affiliate_id)
    .fetch_all(&state.pool)
    .await?;
    let mut out = Vec::new();
    for id in ids {
        out.push(ticket_json(&state.pool, &id).await?);
    }
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "tickets": out }),
    )))
}

async fn reply_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<ReplyBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    crate::routes::affiliate::require_affiliate_write(
        &state.pool,
        &auth.user_id,
        false,
        "replying to a support ticket",
    )
    .await?;
    let (affiliate_id, _, _) = require_affiliate(&state.pool, &auth.user_id).await?;
    let owner: Option<String> =
        sqlx::query_scalar("SELECT affiliate_id FROM affiliate_support_tickets WHERE id = ?")
            .bind(&id)
            .fetch_optional(&state.pool)
            .await?;
    if owner.as_deref() != Some(affiliate_id.as_str()) {
        return Err(ApiError::NotFound("ticket not found".into()));
    }
    let text = clean_text(&body.body, 4000, "body")?;
    sqlx::query(
        "INSERT INTO affiliate_support_messages (id, ticket_id, sender, body) \
         VALUES (?, ?, 'affiliate', ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&text)
    .execute(&state.pool)
    .await?;
    sqlx::query(
        "UPDATE affiliate_support_tickets SET status = 'open', \
         updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&id)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(ticket_json(&state.pool, &id).await?)))
}

async fn admin_list_tickets(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM affiliate_support_tickets ORDER BY updated_at DESC LIMIT 100",
    )
    .fetch_all(&state.pool)
    .await?;
    let mut out = Vec::new();
    for id in ids {
        out.push(ticket_json(&state.pool, &id).await?);
    }
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "tickets": out }),
    )))
}

async fn admin_reply_ticket(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<ReplyBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let exists: Option<String> =
        sqlx::query_scalar("SELECT id FROM affiliate_support_tickets WHERE id = ?")
            .bind(&id)
            .fetch_optional(&state.pool)
            .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound("ticket not found".into()));
    }
    let text = clean_text(&body.body, 4000, "body")?;
    sqlx::query(
        "INSERT INTO affiliate_support_messages (id, ticket_id, sender, body) \
         VALUES (?, ?, 'admin', ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&id)
    .bind(&text)
    .execute(&state.pool)
    .await?;
    sqlx::query(
        "UPDATE affiliate_support_tickets SET status = 'answered', \
         updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&id)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(ticket_json(&state.pool, &id).await?)))
}

#[derive(Debug, Deserialize)]
pub struct TicketStatusBody {
    pub status: String,
}

async fn admin_ticket_status(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<TicketStatusBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    if !matches!(body.status.as_str(), "open" | "answered" | "closed") {
        return Err(ApiError::BadRequest("invalid status".into()));
    }
    let res = sqlx::query(
        "UPDATE affiliate_support_tickets SET status = ?, \
         updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&body.status)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    if res.rows_affected() == 0 {
        return Err(ApiError::NotFound("ticket not found".into()));
    }
    Ok(Json(ApiResponse::new(ticket_json(&state.pool, &id).await?)))
}

// ---------------------------------------------------------------------------
// Admin fraud alerts: computed signals that need attention now.
// Alert only, never automatic punishment (self-purchase stays
// allowed by CEO rule; it is not an alert kind here).
// ---------------------------------------------------------------------------

async fn admin_fraud_alerts(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let pool = &state.pool;
    let mut alerts: Vec<serde_json::Value> = Vec::new();

    // Bot/duplicate click share per affiliate, 7 days.
    let rows = sqlx::query(
        "SELECT a.id, a.name, COUNT(*) AS total, \
         SUM(CASE WHEN ac.is_bot = 1 OR ac.is_valid = 0 THEN 1 ELSE 0 END) AS flagged \
         FROM affiliate_clicks ac \
         JOIN affiliate_links al ON al.id = ac.link_id \
         JOIN affiliates a ON a.id = al.affiliate_id \
         WHERE ac.created_at >= datetime('now','-7 days') \
         GROUP BY a.id HAVING total >= 20",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    for r in &rows {
        let total: i64 = r.try_get("total").unwrap_or(0);
        let flagged: i64 = r
            .try_get::<Option<i64>, _>("flagged")
            .ok()
            .flatten()
            .unwrap_or(0);
        if total > 0 && flagged * 100 / total >= 30 {
            alerts.push(serde_json::json!({
                "kind": "bot_click_share",
                "affiliate_id": r.try_get::<String,_>("id").unwrap_or_default(),
                "name": r.try_get::<String,_>("name").unwrap_or_default(),
                "flagged": flagged, "total": total,
                "message": "Bot/duplicate click share beshi (7 din)",
            }));
        }
    }

    // Unusual conversion: orders close to or above clicks, 7 days.
    let rows = sqlx::query(
        "SELECT a.id, a.name, \
         (SELECT COUNT(*) FROM affiliate_clicks ac \
            JOIN affiliate_links al ON al.id = ac.link_id \
            WHERE al.affiliate_id = a.id AND ac.is_bot = 0 AND ac.is_valid = 1 \
              AND ac.created_at >= datetime('now','-7 days')) AS clicks, \
         (SELECT COUNT(*) FROM affiliate_conversions cv \
            WHERE cv.affiliate_id = a.id \
              AND cv.created_at >= datetime('now','-7 days')) AS orders \
         FROM affiliates a",
    )
    .fetch_all(pool)
    .await
    .unwrap_or_default();
    for r in &rows {
        let clicks: i64 = r.try_get("clicks").unwrap_or(0);
        let orders: i64 = r.try_get("orders").unwrap_or(0);
        if orders >= 5 && clicks > 0 && orders * 100 / clicks >= 80 {
            alerts.push(serde_json::json!({
                "kind": "unusual_conversion",
                "affiliate_id": r.try_get::<String,_>("id").unwrap_or_default(),
                "name": r.try_get::<String,_>("name").unwrap_or_default(),
                "clicks": clicks, "orders": orders,
                "message": "Click er tulonay order oshavabik beshi (7 din)",
            }));
        }
    }

    Ok(Json(ApiResponse::new(
        serde_json::json!({ "alerts": alerts }),
    )))
}

// ---------------------------------------------------------------------------
// Seller-controlled affiliate coupon setting
// ---------------------------------------------------------------------------

async fn seller_store(pool: &SqlitePool, user_id: &str) -> Result<(String, String)> {
    let row = sqlx::query(
        "SELECT id, slug, status FROM stores WHERE owner_user_id = ? ORDER BY created_at LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("no store for this seller".into()))?;
    Ok((row.try_get("id")?, row.try_get("slug")?))
}

/// Write-side seller gate: seller/admin role and an ACTIVE store.
/// A suspended store (or a demoted owner) must not mint or change
/// AFF coupons; reads of the current setting stay open to the owner.
async fn require_active_seller_store(
    pool: &SqlitePool,
    auth: &AuthUser,
) -> Result<(String, String)> {
    require_role(auth, &["seller", "admin"])?;
    let row = sqlx::query(
        "SELECT id, slug, status FROM stores WHERE owner_user_id = ? ORDER BY created_at LIMIT 1",
    )
    .bind(&auth.user_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("no store for this seller".into()))?;
    let status: String = row.try_get("status")?;
    if status != "active" {
        return Err(ApiError::Forbidden(format!(
            "store is {status}: affiliate coupon settings need an active store"
        )));
    }
    Ok((row.try_get("id")?, row.try_get("slug")?))
}

async fn seller_coupon_setting(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let (store_id, slug) = seller_store(&state.pool, &auth.user_id).await?;
    let percent: Option<i64> = sqlx::query_scalar(
        "SELECT discount_percent FROM affiliate_coupon_settings WHERE store_id = ?",
    )
    .bind(&store_id)
    .fetch_optional(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "store_id": store_id,
        "store_slug": slug,
        "discount_percent": percent.unwrap_or(0),
        "max_percent": 5,
        "note": "Seller chaile affiliate coupon discount dite pare, sorbochcho 5%. 0 mane off.",
    }))))
}

#[derive(Debug, Deserialize)]
pub struct CouponSettingBody {
    pub discount_percent: i64,
}

async fn seller_put_coupon_setting(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CouponSettingBody>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    if !(0..=5).contains(&body.discount_percent) {
        return Err(ApiError::BadRequest(
            "discount_percent must be between 0 and 5 (small discount only)".into(),
        ));
    }
    let (store_id, slug) = require_active_seller_store(&state.pool, &auth).await?;
    sqlx::query(
        "INSERT INTO affiliate_coupon_settings (store_id, discount_percent) VALUES (?, ?) \
         ON CONFLICT(store_id) DO UPDATE SET discount_percent = excluded.discount_percent, \
         updated_at = datetime('now')",
    )
    .bind(&store_id)
    .bind(body.discount_percent)
    .execute(&state.pool)
    .await?;
    sync_store_coupons(&state.pool, &store_id).await?;
    Ok(Json(ApiResponse::new(serde_json::json!({
        "store_id": store_id,
        "store_slug": slug,
        "discount_percent": body.discount_percent,
        "max_percent": 5,
    }))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;

    async fn test_pool() -> (SqlitePool, std::path::PathBuf) {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("affiliate-plus-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (pool, dir)
    }

    fn auth(user: &str, role: &str) -> AuthUser {
        AuthUser {
            user_id: user.into(),
            email: format!("{user}@t.test"),
            role: role.into(),
        }
    }

    #[tokio::test]
    async fn plus_social_ticket_and_coupon_flow() {
        let (pool, dir) = test_pool().await;
        for (id, role) in [
            ("seller1", "seller"),
            ("aff1", "buyer"),
            ("admin1", "admin"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'Test', ?)",
            )
            .bind(id)
            .bind(format!("{id}@t.test"))
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('st1', 'seller1', 'Shop One', 'shop-one', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
             VALUES ('a1', 'aff1', 'Rahim', 'aff1@t.test', 'Influencer', 'NK-AF-ABC12345', 'approved')",
        )
        .execute(&pool)
        .await
        .unwrap();

        // Social update + plus read.
        let st = AppState {
            pool: pool.clone(),
            jwt_secret: "test".into(),
        };
        update_social(
            State(st.clone()),
            auth("aff1", "buyer"),
            Json(SocialBody {
                facebook_page: Some("facebook.com/rahim".into()),
                instagram: None,
                youtube: None,
                website: None,
                followers: Some(12000),
            }),
        )
        .await
        .unwrap();
        let plus = affiliate_plus(State(st.clone()), auth("aff1", "buyer"))
            .await
            .unwrap()
            .0;
        let v = serde_json::to_value(&plus).unwrap();
        assert_eq!(v["data"]["social"]["followers"], 12000);
        assert_eq!(v["data"]["payout_calendar"]["demo"], true);

        // Seller coupon: cap enforced, sync creates store coupon.
        let err = seller_put_coupon_setting(
            State(st.clone()),
            auth("seller1", "seller"),
            Json(CouponSettingBody {
                discount_percent: 10,
            }),
        )
        .await;
        assert!(err.is_err(), "discount above 5% must be rejected");
        seller_put_coupon_setting(
            State(st.clone()),
            auth("seller1", "seller"),
            Json(CouponSettingBody {
                discount_percent: 3,
            }),
        )
        .await
        .unwrap();
        let code = coupon_code("NK-AF-ABC12345", "shop-one");
        let percent: i64 = sqlx::query_scalar("SELECT percent FROM product_coupons WHERE code = ?")
            .bind(&code)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(percent, 3);
        assert_eq!(
            affiliate_id_for_coupon(&pool, &code).await.as_deref(),
            Some("a1")
        );

        // Support ticket round trip.
        let ticket = create_ticket(
            State(st.clone()),
            auth("aff1", "buyer"),
            Json(TicketBody {
                subject: "Commission bujhi nai".into(),
                body: "Pending keno?".into(),
            }),
        )
        .await
        .unwrap()
        .0;
        let tv = serde_json::to_value(&ticket).unwrap();
        let tid = tv["data"]["id"].as_str().unwrap().to_string();
        admin_reply_ticket(
            State(st.clone()),
            auth("admin1", "admin"),
            Path(tid.clone()),
            Json(ReplyBody {
                body: "Delivery + return period pore approved hobe.".into(),
            }),
        )
        .await
        .unwrap();
        let list = list_tickets(State(st.clone()), auth("aff1", "buyer"))
            .await
            .unwrap()
            .0;
        let lv = serde_json::to_value(&list).unwrap();
        assert_eq!(lv["data"]["tickets"][0]["status"], "answered");
        assert_eq!(
            lv["data"]["tickets"][0]["messages"]
                .as_array()
                .unwrap()
                .len(),
            2
        );

        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn payout_calendar_labels() {
        assert_eq!(next_payout_dates(3)[0], "15 tarikh (ei mash)");
        assert_eq!(next_payout_dates(20)[0], "1 tarikh (porer mash)");
    }

    #[tokio::test]
    async fn status_gates_and_aff_coupon_full_code_verification() {
        let (pool, dir) = test_pool().await;
        for (id, role) in [
            ("psell", "seller"),
            ("paff", "buyer"),
            ("ppend", "buyer"),
            ("psusp", "buyer"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'Test', ?)",
            )
            .bind(id)
            .bind(format!("{id}@t.test"))
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('pst', 'psell', 'Shop', 'pshop', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) VALUES \
             ('pa1', 'paff', 'A', 'paff@t.test', 'x', 'NK-AF-PLUS1234', 'approved'), \
             ('pa2', 'ppend', 'P', 'ppend@t.test', 'x', 'NK-AF-PEND1234', 'pending'), \
             ('pa3', 'psusp', 'S', 'psusp@t.test', 'x', 'NK-AF-SUSP1234', 'suspended')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let st = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        // Pending + suspended: reads ok, social/ticket writes no.
        for user in ["ppend", "psusp"] {
            affiliate_plus(State(st.clone()), auth(user, "buyer"))
                .await
                .unwrap();
            list_tickets(State(st.clone()), auth(user, "buyer"))
                .await
                .unwrap();
            assert!(update_social(
                State(st.clone()),
                auth(user, "buyer"),
                Json(SocialBody {
                    facebook_page: Some("facebook.com/x".into()),
                    instagram: None,
                    youtube: None,
                    website: None,
                    followers: None,
                }),
            )
            .await
            .is_err());
            assert!(create_ticket(
                State(st.clone()),
                auth(user, "buyer"),
                Json(TicketBody {
                    subject: "hi".into(),
                    body: "help".into(),
                }),
            )
            .await
            .is_err());
        }

        // AFF resolver: only the genuine synced full code resolves.
        seller_put_coupon_setting(
            State(st.clone()),
            auth("psell", "seller"),
            Json(CouponSettingBody {
                discount_percent: 3,
            }),
        )
        .await
        .unwrap();
        let genuine = coupon_code("NK-AF-PLUS1234", "pshop");
        assert_eq!(
            affiliate_id_for_coupon(&pool, &genuine).await.as_deref(),
            Some("pa1")
        );
        // Lookalikes: right prefix, wrong store part / hash.
        assert_eq!(
            affiliate_id_for_coupon(&pool, "AFF-PLUS1234-OTHER-0000").await,
            None
        );
        let tampered = format!("{}0", &genuine[..genuine.len() - 1]);
        if tampered != genuine {
            assert_eq!(affiliate_id_for_coupon(&pool, &tampered).await, None);
        }
        // Seller-minted coupon row with a lookalike code at a store
        // that never enabled the setting: still nothing.
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('pst2', 'psell', 'Shop2', 'pshop2', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_coupons \
             (id, store_id, code, kind, percent, off, min_spend, scope, max_discount, active) \
             VALUES ('pfake', 'pst2', 'AFF-PLUS1234-PSHOP2-ABCD', 'percent', 50, 0, 0, 'store', 200, 1)",
        )
        .execute(&pool)
        .await
        .unwrap();
        assert_eq!(
            affiliate_id_for_coupon(&pool, "AFF-PLUS1234-PSHOP2-ABCD").await,
            None
        );
        // Setting switched off: genuine code stops resolving.
        seller_put_coupon_setting(
            State(st.clone()),
            auth("psell", "seller"),
            Json(CouponSettingBody {
                discount_percent: 0,
            }),
        )
        .await
        .unwrap();
        assert_eq!(affiliate_id_for_coupon(&pool, &genuine).await, None);
        // Suspended store cannot change the setting.
        sqlx::query("UPDATE stores SET status='suspended' WHERE id='pst'")
            .execute(&pool)
            .await
            .unwrap();
        assert!(seller_put_coupon_setting(
            State(st.clone()),
            auth("psell", "seller"),
            Json(CouponSettingBody {
                discount_percent: 3,
            }),
        )
        .await
        .is_err());
        let _ = std::fs::remove_dir_all(dir);
    }
}
