//! Hero carousel ads (2026-12-20) — Daraz/Amazon/AliExpress-style
//! admin-managed advertiser campaigns for the homepage hero carousel.
//! One `hero_ads` row = one slide (advertiser e.g. bKash, campaign,
//! image, title/subtitle/CTA EN+BN, link, schedule, position, status).
//! Public: GET /api/v1/ads/hero (active + in-schedule, ordered) and
//! impression/click beacons deduped per visitor session so CTR is real.
//! Admin: CRUD + image upload under /api/v1/admin/ads (admin_authz_guard
//! + require_role, audit-logged). No billing — counts only, never invented.

use axum::extract::{ConnectInfo, DefaultBodyLimit, Multipart, Path, State};
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::{FromRow, SqlitePool};
use std::net::{IpAddr, SocketAddr};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::state::AppState;
use crate::uploads::{
    image_dimensions_ok, image_extension, image_extension_from_bytes, strip_image_metadata,
    upload_path, upload_url, MAX_IMAGE_BYTES, UPLOAD_DIR,
};

pub fn router() -> Router<AppState> {
    let upload = Router::new()
        .route("/api/v1/admin/ads/image", post(upload_ad_image))
        .layer(DefaultBodyLimit::max(MAX_IMAGE_BYTES + 1024 * 1024));
    let json = Router::new()
        .route("/api/v1/ads/hero", get(public_hero_ads))
        .route("/api/v1/ads/:id/impression", post(record_impression))
        .route("/api/v1/ads/:id/click", post(record_click))
        .route("/api/v1/admin/ads", get(admin_list).post(admin_create))
        .route(
            "/api/v1/admin/ads/:id",
            axum::routing::patch(admin_update).delete(admin_delete),
        )
        .layer(DefaultBodyLimit::max(256 * 1024));
    upload.merge(json)
}

fn now() -> i64 {
    chrono::Utc::now().timestamp()
}

#[derive(Debug, Clone, FromRow, Serialize)]
pub struct HeroAd {
    pub id: String,
    pub advertiser: String,
    pub campaign_name: String,
    pub placement: String,
    pub chip: String,
    pub chip_bn: String,
    pub title: String,
    pub title_bn: String,
    pub subtitle: String,
    pub subtitle_bn: String,
    pub cta_label: String,
    pub cta_label_bn: String,
    pub link_url: String,
    pub image_url: String,
    pub position: i64,
    pub status: String,
    pub starts_at: Option<i64>,
    pub ends_at: Option<i64>,
    pub impressions: i64,
    pub clicks: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

const COLS: &str = "id, advertiser, campaign_name, placement, chip, chip_bn, title, title_bn, \
    subtitle, subtitle_bn, cta_label, cta_label_bn, link_url, image_url, position, status, \
    starts_at, ends_at, impressions, clicks, created_at, updated_at";

#[derive(Debug, Serialize)]
pub struct AdView {
    #[serde(flatten)]
    pub ad: HeroAd,
    pub ctr_percent: f64,
    pub live: bool,
}

fn view(ad: HeroAd) -> AdView {
    let ctr = if ad.impressions > 0 {
        (ad.clicks as f64 * 100.0 / ad.impressions as f64 * 100.0).round() / 100.0
    } else {
        0.0
    };
    let t = now();
    let live = ad.status == "active"
        && ad.starts_at.map(|s| s <= t).unwrap_or(true)
        && ad.ends_at.map(|e| e >= t).unwrap_or(true);
    AdView {
        ad,
        ctr_percent: ctr,
        live,
    }
}

async fn fetch_one(pool: &SqlitePool, id: &str) -> Result<HeroAd> {
    sqlx::query_as::<_, HeroAd>(&format!("SELECT {COLS} FROM hero_ads WHERE id = ?"))
        .bind(id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("ad not found".into()))
}

/* ---------------- public ---------------- */

async fn public_hero_ads(State(state): State<AppState>) -> Result<Json<ApiResponse<Vec<AdView>>>> {
    let t = now();
    let rows = sqlx::query_as::<_, HeroAd>(&format!(
        "SELECT {COLS} FROM hero_ads WHERE placement = 'hero' AND status = 'active' \
         AND (starts_at IS NULL OR starts_at <= ?) AND (ends_at IS NULL OR ends_at >= ?) \
         ORDER BY position ASC, created_at ASC LIMIT 12"
    ))
    .bind(t)
    .bind(t)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(rows.into_iter().map(view).collect())))
}

#[derive(Debug, Deserialize)]
struct Beacon {
    session_id: Option<String>,
}

fn session_hash(raw: &str) -> String {
    // FNV-1a over the random client session id: dedupe key only,
    // not an identity and never reversible to a person.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in raw.bytes() {
        h ^= b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

/// Per-IP beacon caps (batch C): session-id rotation from one IP
/// must not mint unbounded counted impressions/clicks. Generous
/// enough for shared/NAT IPs (a household or office behind one
/// address), far below scripted inflation. Only a hash of the IP
/// is stored, never the raw address.
const BEACON_PER_IP_AD_KIND_PER_HOUR: i64 = 60;
const BEACON_PER_IP_PER_HOUR: i64 = 300;
/// Dedupe rows older than this are pruned (a session returning
/// after 90 days may count once more; the table stays bounded).
const BEACON_EVENT_RETENTION_SECS: i64 = 90 * 24 * 3600;

async fn prune_hero_events(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    now_ts: i64,
) -> Result<u64> {
    let res = sqlx::query("DELETE FROM hero_ad_events WHERE created_at < ?")
        .bind(now_ts - BEACON_EVENT_RETENTION_SECS)
        .execute(&mut **tx)
        .await?;
    Ok(res.rows_affected())
}

async fn record_event(
    state: &AppState,
    id: &str,
    kind: &str,
    body: Beacon,
    ip: Option<IpAddr>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let ad = fetch_one(&state.pool, id).await?;
    if !view(ad).live {
        return Err(ApiError::BadRequest("ad is not live".into()));
    }
    let session = body
        .session_id
        .map(|s| s.trim().chars().take(128).collect::<String>())
        .filter(|s| s.len() >= 8)
        .ok_or_else(|| ApiError::BadRequest("session_id required".into()))?;
    let hash = session_hash(&session);
    let ip_hash = ip.map(|addr| session_hash(&format!("ip:{addr}")));
    let now_ts = now();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    // Opportunistic pruning, at most once an hour of wall time
    // (first beacon in the hour) so the delete never rides every
    // request; the created_at index keeps it a range delete.
    if now_ts % 3600 < 60 {
        let _ = prune_hero_events(&mut tx, now_ts).await;
    }
    if let Some(ip_hash) = &ip_hash {
        let since = now_ts - 3600;
        let (per_ad_kind, per_ip): (i64, i64) = sqlx::query_as(
            "SELECT \
               (SELECT COUNT(*) FROM hero_ad_events \
                 WHERE ip_hash = ? AND ad_id = ? AND event_type = ? AND created_at >= ?), \
               (SELECT COUNT(*) FROM hero_ad_events \
                 WHERE ip_hash = ? AND created_at >= ?)",
        )
        .bind(ip_hash)
        .bind(id)
        .bind(kind)
        .bind(since)
        .bind(ip_hash)
        .bind(since)
        .fetch_one(&mut *tx)
        .await?;
        if per_ad_kind >= BEACON_PER_IP_AD_KIND_PER_HOUR || per_ip >= BEACON_PER_IP_PER_HOUR {
            // Over cap: silently not counted (same shape as a
            // deduped beacon — no oracle, no error for real users
            // behind a shared IP).
            tx.commit().await?;
            return Ok(Json(ApiResponse::new(
                serde_json::json!({ "counted": false }),
            )));
        }
    }
    let inserted = sqlx::query(
        "INSERT OR IGNORE INTO hero_ad_events (id, ad_id, event_type, session_hash, created_at, ip_hash) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(id)
    .bind(kind)
    .bind(&hash)
    .bind(now_ts)
    .bind(&ip_hash)
    .execute(&mut *tx)
    .await?;
    let counted = inserted.rows_affected() > 0;
    if counted {
        let col = if kind == "click" {
            "clicks"
        } else {
            "impressions"
        };
        sqlx::query(&format!(
            "UPDATE hero_ads SET {col} = {col} + 1 WHERE id = ?"
        ))
        .bind(id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "counted": counted }),
    )))
}

async fn record_impression(
    State(state): State<AppState>,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Beacon>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    // ConnectInfo is rewritten to the real client IP by the
    // trusted-proxy middleware in main.rs.
    record_event(&state, &id, "impression", body, ip.map(|c| c.0.ip())).await
}

async fn record_click(
    State(state): State<AppState>,
    Path(id): Path<String>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(body): Json<Beacon>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    record_event(&state, &id, "click", body, ip.map(|c| c.0.ip())).await
}

/* ---------------- admin ---------------- */

#[derive(Debug, Deserialize, Default)]
pub struct AdInput {
    pub advertiser: Option<String>,
    pub campaign_name: Option<String>,
    pub chip: Option<String>,
    pub chip_bn: Option<String>,
    pub title: Option<String>,
    pub title_bn: Option<String>,
    pub subtitle: Option<String>,
    pub subtitle_bn: Option<String>,
    pub cta_label: Option<String>,
    pub cta_label_bn: Option<String>,
    pub link_url: Option<String>,
    pub image_url: Option<String>,
    pub position: Option<i64>,
    pub status: Option<String>,
    pub starts_at: Option<Option<i64>>,
    pub ends_at: Option<Option<i64>>,
}

fn clean(v: &Option<String>, max: usize) -> Option<String> {
    v.as_ref()
        .map(|s| s.trim().chars().take(max).collect::<String>())
}

fn valid_link(url: &str) -> bool {
    url.is_empty()
        || url.starts_with("https://")
        || url.starts_with("http://")
        || (url.starts_with('/') && !url.starts_with("//"))
}

fn valid_image(url: &str) -> bool {
    url.is_empty()
        || url.starts_with("/uploads/")
        || url.starts_with("/market-assets/")
        || url.starts_with("https://")
}

fn validate(
    advertiser: &str,
    title: &str,
    link: &str,
    image: &str,
    status: &str,
    starts: Option<i64>,
    ends: Option<i64>,
) -> Result<()> {
    if advertiser.is_empty() {
        return Err(ApiError::BadRequest("advertiser is required".into()));
    }
    if title.is_empty() {
        return Err(ApiError::BadRequest("title is required".into()));
    }
    if !valid_link(link) {
        return Err(ApiError::BadRequest(
            "link must be https:// or an internal /path".into(),
        ));
    }
    if !valid_image(image) {
        return Err(ApiError::BadRequest(
            "image must be an uploaded image or https:// URL".into(),
        ));
    }
    if !matches!(status, "draft" | "active" | "paused") {
        return Err(ApiError::BadRequest(
            "status must be draft, active or paused".into(),
        ));
    }
    if let (Some(s), Some(e)) = (starts, ends) {
        if e < s {
            return Err(ApiError::BadRequest("end time is before start time".into()));
        }
    }
    Ok(())
}

async fn audit(pool: &SqlitePool, actor: &str, action: &str, id: &str, after: &str) {
    let _ = sqlx::query(
        "INSERT INTO admin_audit_log (id, actor_user_id, action, target_type, target_id, after_status) \
         VALUES (?, ?, ?, 'hero_ad', ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(action)
    .bind(id)
    .bind(after)
    .execute(pool)
    .await;
}

async fn admin_list(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Vec<AdView>>>> {
    require_role(&auth, &["admin"])?;
    let rows = sqlx::query_as::<_, HeroAd>(&format!(
        "SELECT {COLS} FROM hero_ads ORDER BY position ASC, created_at ASC LIMIT 200"
    ))
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(rows.into_iter().map(view).collect())))
}

async fn admin_create(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(input): Json<AdInput>,
) -> Result<(StatusCode, Json<ApiResponse<AdView>>)> {
    require_role(&auth, &["admin"])?;
    let advertiser = clean(&input.advertiser, 120).unwrap_or_default();
    let title = clean(&input.title, 200).unwrap_or_default();
    let link = clean(&input.link_url, 2048).unwrap_or_default();
    let image = clean(&input.image_url, 2048).unwrap_or_default();
    let status = clean(&input.status, 20).unwrap_or_else(|| "draft".into());
    let starts = input.starts_at.flatten();
    let ends = input.ends_at.flatten();
    validate(&advertiser, &title, &link, &image, &status, starts, ends)?;
    let position = match input.position {
        Some(p) => p.clamp(0, 999),
        None => {
            sqlx::query_scalar::<_, i64>("SELECT COALESCE(MAX(position), -1) + 1 FROM hero_ads")
                .fetch_one(&state.pool)
                .await?
        }
    };
    let id = Uuid::new_v4().to_string();
    let t = now();
    sqlx::query(
        "INSERT INTO hero_ads (id, advertiser, campaign_name, placement, chip, chip_bn, title, \
         title_bn, subtitle, subtitle_bn, cta_label, cta_label_bn, link_url, image_url, position, \
         status, starts_at, ends_at, created_by, created_at, updated_at) \
         VALUES (?, ?, ?, 'hero', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&advertiser)
    .bind(clean(&input.campaign_name, 200).unwrap_or_default())
    .bind(clean(&input.chip, 80).unwrap_or_default())
    .bind(clean(&input.chip_bn, 80).unwrap_or_default())
    .bind(&title)
    .bind(clean(&input.title_bn, 200).unwrap_or_default())
    .bind(clean(&input.subtitle, 400).unwrap_or_default())
    .bind(clean(&input.subtitle_bn, 400).unwrap_or_default())
    .bind(clean(&input.cta_label, 80).unwrap_or_default())
    .bind(clean(&input.cta_label_bn, 80).unwrap_or_default())
    .bind(&link)
    .bind(&image)
    .bind(position)
    .bind(&status)
    .bind(starts)
    .bind(ends)
    .bind(&auth.user_id)
    .bind(t)
    .bind(t)
    .execute(&state.pool)
    .await?;
    audit(&state.pool, &auth.user_id, "hero_ad_create", &id, &status).await;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(view(fetch_one(&state.pool, &id).await?))),
    ))
}

async fn admin_update(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(input): Json<AdInput>,
) -> Result<Json<ApiResponse<AdView>>> {
    require_role(&auth, &["admin"])?;
    let cur = fetch_one(&state.pool, &id).await?;
    let pick = |v: &Option<String>, old: &str, max: usize| {
        clean(v, max).unwrap_or_else(|| old.to_string())
    };
    let advertiser = pick(&input.advertiser, &cur.advertiser, 120);
    let title = pick(&input.title, &cur.title, 200);
    let link = pick(&input.link_url, &cur.link_url, 2048);
    let image = pick(&input.image_url, &cur.image_url, 2048);
    let status = pick(&input.status, &cur.status, 20);
    let starts = input.starts_at.unwrap_or(cur.starts_at);
    let ends = input.ends_at.unwrap_or(cur.ends_at);
    validate(&advertiser, &title, &link, &image, &status, starts, ends)?;
    sqlx::query(
        "UPDATE hero_ads SET advertiser=?, campaign_name=?, chip=?, chip_bn=?, title=?, \
         title_bn=?, subtitle=?, subtitle_bn=?, cta_label=?, cta_label_bn=?, link_url=?, \
         image_url=?, position=?, status=?, starts_at=?, ends_at=?, updated_at=? WHERE id=?",
    )
    .bind(&advertiser)
    .bind(pick(&input.campaign_name, &cur.campaign_name, 200))
    .bind(pick(&input.chip, &cur.chip, 80))
    .bind(pick(&input.chip_bn, &cur.chip_bn, 80))
    .bind(&title)
    .bind(pick(&input.title_bn, &cur.title_bn, 200))
    .bind(pick(&input.subtitle, &cur.subtitle, 400))
    .bind(pick(&input.subtitle_bn, &cur.subtitle_bn, 400))
    .bind(pick(&input.cta_label, &cur.cta_label, 80))
    .bind(pick(&input.cta_label_bn, &cur.cta_label_bn, 80))
    .bind(&link)
    .bind(&image)
    .bind(
        input
            .position
            .map(|p| p.clamp(0, 999))
            .unwrap_or(cur.position),
    )
    .bind(&status)
    .bind(starts)
    .bind(ends)
    .bind(now())
    .bind(&id)
    .execute(&state.pool)
    .await?;
    audit(&state.pool, &auth.user_id, "hero_ad_update", &id, &status).await;
    Ok(Json(ApiResponse::new(view(
        fetch_one(&state.pool, &id).await?,
    ))))
}

async fn admin_delete(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    require_role(&auth, &["admin"])?;
    let cur = fetch_one(&state.pool, &id).await?;
    sqlx::query("DELETE FROM hero_ads WHERE id = ?")
        .bind(&id)
        .execute(&state.pool)
        .await?;
    audit(
        &state.pool,
        &auth.user_id,
        "hero_ad_delete",
        &id,
        &cur.status,
    )
    .await;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "deleted": true }),
    )))
}

#[derive(Debug, Serialize)]
struct UploadedAdImage {
    url: String,
    size_bytes: usize,
}

async fn upload_ad_image(
    State(_state): State<AppState>,
    auth: AuthUser,
    mut multipart: Multipart,
) -> Result<(StatusCode, Json<ApiResponse<UploadedAdImage>>)> {
    require_role(&auth, &["admin"])?;
    let mut found: Option<(String, Vec<u8>)> = None;
    while let Some(mut field) = multipart
        .next_field()
        .await
        .map_err(|_| ApiError::BadRequest("invalid multipart body".into()))?
    {
        if field.name() != Some("image") {
            continue;
        }
        let content_type = field.content_type().unwrap_or("").to_string();
        let Some(ext) = image_extension(&content_type) else {
            return Err(ApiError::BadRequest(
                "unsupported image type (jpg, png or webp only)".into(),
            ));
        };
        let mut bytes = Vec::new();
        while let Some(chunk) = field
            .chunk()
            .await
            .map_err(|_| ApiError::BadRequest("could not read the uploaded image".into()))?
        {
            bytes.extend_from_slice(&chunk);
            if bytes.len() > MAX_IMAGE_BYTES {
                return Err(ApiError::BadRequest("image too large (max 5 MB)".into()));
            }
        }
        if bytes.is_empty() || image_extension_from_bytes(&bytes) != Some(ext) {
            return Err(ApiError::BadRequest(
                "uploaded file is not a valid image of the declared type".into(),
            ));
        }
        if !image_dimensions_ok(&bytes) {
            return Err(ApiError::BadRequest(
                "image dimensions are too large".into(),
            ));
        }
        found = Some((ext.to_string(), bytes));
        break;
    }
    let Some((ext, bytes)) = found else {
        return Err(ApiError::BadRequest(
            "missing multipart field \"image\"".into(),
        ));
    };
    // Batch C: hero images get the same metadata strip.
    let bytes = strip_image_metadata(&bytes);
    let filename = format!("ad-{}.{ext}", Uuid::new_v4());
    tokio::fs::create_dir_all(UPLOAD_DIR)
        .await
        .map_err(|e| ApiError::Internal(format!("cannot create upload dir: {e}")))?;
    tokio::fs::write(upload_path(&filename), &bytes)
        .await
        .map_err(|e| ApiError::Internal(format!("cannot store uploaded image: {e}")))?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(UploadedAdImage {
            url: upload_url(&filename),
            size_bytes: bytes.len(),
        })),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_and_image_validation() {
        assert!(valid_link("https://www.bkash.com"));
        assert!(valid_link("/?department=deals"));
        assert!(!valid_link("javascript:alert(1)"));
        assert!(!valid_link("//evil.example"));
        assert!(valid_image("/uploads/ad-x.webp"));
        assert!(!valid_image("data:image/png;base64,xx"));
    }

    #[test]
    fn ctr_and_live_window() {
        let mut ad = HeroAd {
            id: "1".into(),
            advertiser: "bKash".into(),
            campaign_name: String::new(),
            placement: "hero".into(),
            chip: String::new(),
            chip_bn: String::new(),
            title: "T".into(),
            title_bn: String::new(),
            subtitle: String::new(),
            subtitle_bn: String::new(),
            cta_label: String::new(),
            cta_label_bn: String::new(),
            link_url: String::new(),
            image_url: String::new(),
            position: 0,
            status: "active".into(),
            starts_at: None,
            ends_at: None,
            impressions: 200,
            clicks: 5,
            created_at: 0,
            updated_at: 0,
        };
        let v = view(ad.clone());
        assert_eq!(v.ctr_percent, 2.5);
        assert!(v.live);
        ad.status = "paused".into();
        assert!(!view(ad).live);
    }

    #[tokio::test]
    async fn beacon_per_ip_cap_and_pruning_batch_c() {
        let dir = std::env::temp_dir().join(format!("nook-ads-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = crate::db::connect_and_migrate(&url).await.unwrap();
        let state = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };
        sqlx::query(
            "INSERT INTO hero_ads (id, advertiser, title, status, created_at, updated_at) \
             VALUES ('ad1', 'Adv', 'T', 'active', 0, 0)",
        )
        .execute(&pool)
        .await
        .unwrap();
        let ip: IpAddr = "203.0.113.9".parse().unwrap();
        // Rotate session ids from one IP: only the cap counts.
        let mut counted = 0;
        for i in 0..(BEACON_PER_IP_AD_KIND_PER_HOUR + 5) {
            let out = record_event(
                &state,
                "ad1",
                "impression",
                Beacon {
                    session_id: Some(format!("session-{i:04}")),
                },
                Some(ip),
            )
            .await
            .unwrap();
            if out.data["counted"] == true {
                counted += 1;
            }
        }
        assert_eq!(counted, BEACON_PER_IP_AD_KIND_PER_HOUR);
        let impressions: i64 =
            sqlx::query_scalar("SELECT impressions FROM hero_ads WHERE id = 'ad1'")
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(impressions, BEACON_PER_IP_AD_KIND_PER_HOUR);
        // A different IP still counts; raw IP is never stored.
        let out = record_event(
            &state,
            "ad1",
            "impression",
            Beacon {
                session_id: Some("session-other".into()),
            },
            Some("198.51.100.4".parse().unwrap()),
        )
        .await
        .unwrap();
        assert_eq!(out.data["counted"], true);
        let raw: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM hero_ad_events WHERE ip_hash LIKE '%203.0.113%'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(raw, 0);
        // Pruning removes only rows past retention.
        sqlx::query(
            "INSERT INTO hero_ad_events (id, ad_id, event_type, session_hash, created_at) \
             VALUES ('old1', 'ad1', 'click', 'oldhash', ?)",
        )
        .bind(now() - BEACON_EVENT_RETENTION_SECS - 10)
        .execute(&pool)
        .await
        .unwrap();
        let mut tx = pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        let pruned = prune_hero_events(&mut tx, now()).await.unwrap();
        tx.commit().await.unwrap();
        assert_eq!(pruned, 1);
        std::fs::remove_dir_all(&dir).ok();
    }
}
