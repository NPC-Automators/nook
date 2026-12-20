//! Affiliate studio (2026-12-15): storefront/showcase, one-click
//! product link, sub-ID, bulk links, link health, saved/compare,
//! opportunity score, creative builder data, disputes, prefs,
//! goals, statements, academy, safety, partner API + webhooks,
//! and admin controls. Additive; nothing removed. Creative builder
//! is affiliate-driven: affiliate selects product, design is auto.
use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::ratelimit::check_rate;
use crate::state::AppState;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use sqlx::{Row, SqlitePool};
use std::collections::HashMap;
use uuid::Uuid;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/api/v1/affiliate/studio", get(studio))
        .route("/api/v1/affiliate/storefront", put(put_storefront))
        .route("/api/v1/public/affiliate-shop/:slug", get(public_shop))
        .route("/api/v1/public/affiliate-shops", get(public_shops))
        .route("/api/v1/affiliate/collections", post(create_collection))
        .route(
            "/api/v1/affiliate/collections/:id/items",
            put(put_collection_items),
        )
        .route("/api/v1/affiliate/saved-products", post(toggle_saved))
        .route("/api/v1/affiliate/recent-products", post(mark_recent))
        .route("/api/v1/affiliate/studio-products", get(studio_products))
        .route("/api/v1/affiliate/bulk-links", post(bulk_links))
        .route("/api/v1/affiliate/links/:id/meta", patch(link_meta))
        .route("/api/v1/affiliate/links/:id/clone", post(clone_link))
        .route(
            "/api/v1/affiliate/disputes",
            get(list_disputes).post(create_dispute),
        )
        .route("/api/v1/affiliate/preferences", put(put_prefs))
        .route("/api/v1/affiliate/simulator", post(simulator))
        .route("/api/v1/affiliate/statement", get(statement))
        .route("/api/v1/affiliate/statement.csv", get(statement_csv))
        .route(
            "/api/v1/affiliate/webhooks",
            get(list_webhooks).post(create_webhook),
        )
        .route("/api/v1/affiliate/webhooks/:id", delete(delete_webhook))
        .route(
            "/api/v1/affiliate/webhooks/:id/deliveries",
            get(list_webhook_deliveries),
        )
        .route(
            "/api/v1/affiliate/webhooks/:id/deliveries/:delivery_id/retry",
            post(retry_webhook_delivery),
        )
        .route("/api/v1/affiliate/account-requests", post(account_request))
        .route("/api/v1/affiliate/export", get(export_data))
        .route(
            "/api/v1/affiliate/login-history/:id/revoke",
            post(revoke_login),
        )
        .route("/api/v1/affiliate/partner/products", get(partner_products))
        .route("/api/v1/affiliate/partner/links", post(partner_create_link))
        .route("/api/v1/affiliate/partner/orders", get(partner_orders))
        .route("/api/v1/admin/affiliate-studio", get(admin_studio))
        .route(
            "/api/v1/admin/affiliate-eligibility",
            put(admin_eligibility),
        )
        .route("/api/v1/admin/affiliate-notes", post(admin_note))
        .route(
            "/api/v1/admin/affiliate-commission-adjustments",
            post(admin_adjustment),
        )
        .route(
            "/api/v1/admin/affiliate-kyc-requests",
            post(admin_kyc_request),
        )
        .route(
            "/api/v1/admin/affiliate-marketing-materials",
            post(admin_material),
        )
        .route(
            "/api/v1/admin/affiliate-program-controls",
            put(admin_controls),
        )
        .route(
            "/api/v1/admin/affiliate-campaign-controls/:id",
            patch(admin_campaign_controls),
        )
        .route(
            "/api/v1/admin/affiliate-fraud-cases",
            post(admin_fraud_case),
        )
        .route(
            "/api/v1/admin/affiliate-fraud-cases/:id",
            patch(admin_fraud_case_patch),
        )
        .route("/api/v1/admin/affiliate-disputes/:id", patch(admin_dispute))
}
type J = Json<ApiResponse<serde_json::Value>>;
fn ok(v: serde_json::Value) -> J {
    Json(ApiResponse::new(v))
}
async fn aff(pool: &SqlitePool, user: &str) -> Result<(String, String, String)> {
    let r = sqlx::query("SELECT id,code,name FROM affiliates WHERE user_id=?")
        .bind(user)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("no affiliate record for this user".into()))?;
    Ok((r.try_get("id")?, r.try_get("code")?, r.try_get("name")?))
}
/// Status-aware studio write gate (P1 F-02): pending = read +
/// links only, rejected/suspended = read-only own data, approved =
/// full. `link_write` marks the link-management writes pending may
/// still do. Removal-type actions (delete webhook, revoke login)
/// deliberately keep plain `aff()`.
async fn aff_write(
    pool: &SqlitePool,
    user: &str,
    link_write: bool,
    action: &str,
) -> Result<(String, String, String)> {
    crate::routes::affiliate::require_affiliate_write(pool, user, link_write, action).await?;
    aff(pool, user).await
}
fn s(v: &serde_json::Value, k: &str) -> Option<String> {
    v.get(k)
        .and_then(|x| x.as_str())
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
}
fn slugify(v: &str) -> String {
    v.to_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect::<String>()
        .split('-')
        .filter(|x| !x.is_empty())
        .collect::<Vec<_>>()
        .join("-")
}
fn rows_json(rows: &[sqlx::sqlite::SqliteRow], cols: &[&str]) -> Vec<serde_json::Value> {
    rows.iter()
        .map(|r| {
            let mut o = serde_json::Map::new();
            for c in cols {
                if let Ok(x) = r.try_get::<Option<String>, _>(*c) {
                    o.insert(c.to_string(), x.into());
                } else if let Ok(x) = r.try_get::<Option<i64>, _>(*c) {
                    o.insert(c.to_string(), x.into());
                } else if let Ok(x) = r.try_get::<Option<f64>, _>(*c) {
                    o.insert(c.to_string(), serde_json::json!(x));
                }
            }
            serde_json::Value::Object(o)
        })
        .collect()
}
/// CSV cell with formula-injection guard (same rule as
/// affiliate.rs export_earnings_csv): a cell whose first non-space/
/// tab character is one of = + - @ (or a leading tab/CR/LF) is
/// apostrophe-prefixed so a spreadsheet opens it as text, never a
/// formula. CR/LF inside a cell become spaces. `quote_always`
/// preserves the statement export's quoted-everything shape; bulk
/// links keep plain cells unless quoting is actually needed.
fn csv_cell(v: &str, quote_always: bool) -> String {
    let v = v.replace(['\r', '\n'], " ");
    let trimmed = v.trim_start_matches([' ', '\t']);
    let v = if trimmed.starts_with(['=', '+', '-', '@', '\t', '\r', '\n']) {
        format!("'{v}")
    } else {
        v
    };
    if quote_always || v.contains([',', '"']) {
        format!("\"{}\"", v.replace('"', "\"\""))
    } else {
        v
    }
}

/// Catalogue/shop products. With `ids` (a shop's collections)
/// the query is scoped to exactly those ids — the old version
/// fetched the global top-200 by sold and filtered in memory,
/// silently dropping shop products beyond rank 200. Without
/// ids it pages the eligible catalogue (`limit`/`offset`) and
/// returns the full total so callers can paginate honestly.
async fn product_json(
    pool: &SqlitePool,
    ids: Option<&[String]>,
    limit: i64,
    offset: i64,
) -> Result<(Vec<serde_json::Value>, i64)> {
    let limit = limit.clamp(1, 1000);
    let offset = offset.max(0);
    let cols = "p.id,p.name,p.price,p.original,p.discount,p.rating,p.sold,p.stock,p.category,p.image_path,st.name store_name,(SELECT rate_percent FROM affiliate_commission_rules WHERE status='active' AND ((scope='product' AND scope_id=p.id) OR (scope='category' AND scope_id=p.category) OR (scope='seller' AND scope_id=p.store_id) OR scope='global') ORDER BY CASE scope WHEN 'product' THEN 0 WHEN 'category' THEN 1 WHEN 'seller' THEN 2 ELSE 3 END LIMIT 1) rate_percent";
    let base_where = "p.deleted=0 AND p.status='active' AND NOT EXISTS(SELECT 1 FROM affiliate_eligibility e WHERE e.eligible=0 AND ((e.scope='product' AND e.scope_id=p.id) OR (e.scope='category' AND e.scope_id=p.category)))";
    let (rows, total) = match ids {
        Some(ids) => {
            // Dedupe, cap at a sane shop size, bind every id.
            let mut uniq: Vec<&String> = Vec::new();
            for id in ids {
                if !uniq.contains(&id) {
                    uniq.push(id);
                }
                if uniq.len() >= 1000 {
                    break;
                }
            }
            if uniq.is_empty() {
                return Ok((vec![], 0));
            }
            let marks = uniq.iter().map(|_| "?").collect::<Vec<_>>().join(",");
            let count_sql = format!(
                "SELECT COUNT(*) FROM products p JOIN stores st ON st.id=p.store_id WHERE {base_where} AND p.id IN ({marks})"
            );
            let mut q = sqlx::query_scalar::<_, i64>(&count_sql);
            for id in &uniq {
                q = q.bind(*id);
            }
            let total: i64 = q.fetch_one(pool).await?;
            let sql = format!(
                "SELECT {cols} FROM products p JOIN stores st ON st.id=p.store_id WHERE {base_where} AND p.id IN ({marks}) ORDER BY p.sold DESC,p.rating DESC LIMIT ? OFFSET ?"
            );
            let mut q = sqlx::query(&sql);
            for id in &uniq {
                q = q.bind(*id);
            }
            let rows = q.bind(limit).bind(offset).fetch_all(pool).await?;
            (rows, total)
        }
        None => {
            let total: i64 = sqlx::query_scalar(&format!(
                "SELECT COUNT(*) FROM products p JOIN stores st ON st.id=p.store_id WHERE {base_where}"
            ))
            .fetch_one(pool)
            .await?;
            let rows = sqlx::query(&format!(
                "SELECT {cols} FROM products p JOIN stores st ON st.id=p.store_id WHERE {base_where} ORDER BY p.sold DESC,p.rating DESC LIMIT ? OFFSET ?"
            ))
            .bind(limit)
            .bind(offset)
            .fetch_all(pool)
            .await?;
            (rows, total)
        }
    };
    let mut out = vec![];
    for r in rows {
        let id: String = r.try_get("id")?;
        let price: i64 = r.try_get("price")?;
        let rate: Option<f64> = r.try_get("rate_percent").unwrap_or(None);
        let stock: i64 = r.try_get("stock")?;
        let rating: f64 = r.try_get("rating").unwrap_or(0.0);
        let sold: i64 = r.try_get("sold")?;
        let commission = rate.map(|rate| (price as f64 * rate / 100.0).round() as i64);
        let score = (commission.unwrap_or(0) as f64).min(500.0) / 5.0
            + rating * 10.0
            + (sold.min(500) as f64) / 10.0
            + if stock > 0 { 20.0 } else { -50.0 };
        out.push(serde_json::json!({"id":id,"name":r.try_get::<String,_>("name")?,"price":price,
   "original":r.try_get::<i64,_>("original")?,"discount":r.try_get::<i64,_>("discount")?,
   "rating":rating,"sold":sold,"stock":stock,"category":r.try_get::<String,_>("category")?,
   "image_path":r.try_get::<Option<String>,_>("image_path")?,"store_name":r.try_get::<String,_>("store_name")?,
   "rate_percent":rate,"commission_taka":commission,"rate_is_demo":rate.is_none(),"opportunity_score":(score*10.0).round()/10.0}));
    }
    out.sort_by(|a, b| {
        b["opportunity_score"]
            .as_f64()
            .partial_cmp(&a["opportunity_score"].as_f64())
            .unwrap()
    });
    Ok((out, total))
}
fn page_params(q: &HashMap<String, String>) -> (i64, i64) {
    let page = q
        .get("page")
        .and_then(|x| x.parse::<i64>().ok())
        .unwrap_or(1)
        .clamp(1, 100_000);
    let per_page = q
        .get("per_page")
        .and_then(|x| x.parse::<i64>().ok())
        .unwrap_or(200)
        .clamp(1, 500);
    (per_page, (page - 1) * per_page)
}
async fn ensure_storefront(
    pool: &SqlitePool,
    id: &str,
    code: &str,
    name: &str,
) -> Result<serde_json::Value> {
    if let Some(r) = sqlx::query(
        "SELECT slug,title,bio,cover_url,published FROM affiliate_storefronts WHERE affiliate_id=?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    {
        return Ok(
            serde_json::json!({"slug":r.try_get::<String,_>("slug")?,"title":r.try_get::<String,_>("title")?,
   "bio":r.try_get::<String,_>("bio")?,"cover_url":r.try_get::<Option<String>,_>("cover_url")?,
   "published":r.try_get::<i64,_>("published")?==1,"path":format!("/shop/{}",r.try_get::<String,_>("slug")?)}),
        );
    }
    let base = slugify(name)
        .split('-')
        .filter(|t| !RESERVED_SLUG_TOKENS.contains(t))
        .collect::<Vec<_>>()
        .join("-");
    let slug = if base.is_empty() {
        slugify(code)
    } else {
        format!(
            "{}-{}",
            base,
            code.trim_start_matches("NK-AF-").to_lowercase()
        )
    };
    // Shop route/sitemap only accept 3..=80 chars (QA 2026-12-15).
    let slug: String = slug.chars().take(80).collect();
    let slug = slug.trim_end_matches('-').to_string();
    sqlx::query(
        "INSERT OR IGNORE INTO affiliate_storefronts(affiliate_id,slug,title) VALUES(?,?,?)",
    )
    .bind(id)
    .bind(&slug)
    .bind(name)
    .execute(pool)
    .await?;
    Ok(
        serde_json::json!({"slug":slug,"title":name,"bio":"","cover_url":null,"published":true,"path":format!("/shop/{slug}")}),
    )
}
async fn studio(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    let pool = &st.pool;
    let (id, code, name) = aff(pool, &auth.user_id).await?;
    // Read-only statuses get no write side effects from this GET:
    // no login-history row, no auto-created storefront.
    let status: String = sqlx::query_scalar("SELECT status FROM affiliates WHERE id=?")
        .bind(&id)
        .fetch_one(pool)
        .await?;
    let read_only = !matches!(status.as_str(), "approved" | "pending");
    if !read_only {
        let _=sqlx::query("INSERT INTO affiliate_login_history(id,affiliate_id) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM affiliate_login_history WHERE affiliate_id=? AND seen_at>=datetime('now','-1 day') AND revoked_at IS NULL)").bind(Uuid::new_v4().to_string()).bind(&id).bind(&id).execute(pool).await;
    }
    let shop = if read_only {
        match sqlx::query(
            "SELECT slug,title,bio,cover_url,published FROM affiliate_storefronts WHERE affiliate_id=?",
        )
        .bind(&id)
        .fetch_optional(pool)
        .await?
        {
            Some(r) => serde_json::json!({"slug":r.try_get::<String,_>("slug")?,"title":r.try_get::<String,_>("title")?,"bio":r.try_get::<String,_>("bio")?,"cover_url":r.try_get::<Option<String>,_>("cover_url")?,"published":false,"path":format!("/shop/{}",r.try_get::<String,_>("slug")?)}),
            None => serde_json::json!({"slug":"","title":name,"bio":"","cover_url":null,"published":false,"path":""}),
        }
    } else {
        ensure_storefront(pool, &id, &code, &name).await?
    };
    let cols=sqlx::query("SELECT c.id,c.name,c.sort_order,(SELECT GROUP_CONCAT(product_id) FROM (SELECT product_id FROM affiliate_collection_items WHERE collection_id=c.id ORDER BY pinned DESC,sort_order)) product_ids FROM affiliate_collections c WHERE affiliate_id=? ORDER BY sort_order,created_at").bind(&id).fetch_all(pool).await?;
    let saved: Vec<String> =
        sqlx::query_scalar("SELECT product_id FROM affiliate_saved_products WHERE affiliate_id=?")
            .bind(&id)
            .fetch_all(pool)
            .await?;
    let recent:Vec<String>=sqlx::query_scalar("SELECT product_id FROM affiliate_recent_products WHERE affiliate_id=? ORDER BY viewed_at DESC LIMIT 20").bind(&id).fetch_all(pool).await?;
    let (products, products_total) = product_json(pool, None, 200, 0).await?;
    let health=sqlx::query("SELECT l.id,l.code,l.sub_id,l.folder,l.tag,l.archived,l.price_snapshot,l.stock_snapshot,p.id product_id,p.name product_name,p.price,p.stock,p.status,p.deleted FROM affiliate_links l LEFT JOIN products p ON p.id=l.product_id WHERE l.affiliate_id=? AND l.product_id IS NOT NULL ORDER BY l.created_at DESC LIMIT 200").bind(&id).fetch_all(pool).await?;
    let mut alerts = vec![];
    for r in &health {
        let stock: Option<i64> = r.try_get("stock")?;
        let price: Option<i64> = r.try_get("price")?;
        let snap_p: Option<i64> = r.try_get("price_snapshot")?;
        let deleted: Option<i64> = r.try_get("deleted")?;
        let mut issues = vec![];
        if deleted.unwrap_or(1) == 1 || price.is_none() {
            issues.push("product_missing")
        }
        if stock.unwrap_or(0) <= 0 {
            issues.push("out_of_stock")
        }
        if snap_p.is_some() && snap_p != price {
            issues.push("price_changed")
        }
        if !issues.is_empty() {
            alerts.push(serde_json::json!({"link_id":r.try_get::<String,_>("id")?,
   "code":r.try_get::<String,_>("code")?,"product_name":r.try_get::<Option<String>,_>("product_name")?,
   "issues":issues,"price":price,"old_price":snap_p,"stock":stock,
   "suggestions":products.iter().filter(|p|p["stock"].as_i64().unwrap_or(0)>0).take(3).cloned().collect::<Vec<_>>() }));
        }
    }
    let sub=sqlx::query("WITH subs AS (SELECT DISTINCT COALESCE(NULLIF(sub_id,''),'no-sub-id') AS sub_id FROM affiliate_links WHERE affiliate_id=?) SELECT s.sub_id, (SELECT COUNT(*) FROM affiliate_clicks c JOIN affiliate_links l ON l.id=c.link_id WHERE l.affiliate_id=? AND COALESCE(NULLIF(l.sub_id,''),'no-sub-id')=s.sub_id AND c.is_valid=1) clicks, (SELECT COUNT(*) FROM affiliate_conversions cv JOIN affiliate_links l ON l.id=cv.link_id WHERE l.affiliate_id=? AND cv.status<>'reversed' AND COALESCE(NULLIF(l.sub_id,''),'no-sub-id')=s.sub_id) orders, (SELECT COALESCE(SUM(cv.order_total_taka),0) FROM affiliate_conversions cv JOIN affiliate_links l ON l.id=cv.link_id WHERE l.affiliate_id=? AND cv.status<>'reversed' AND COALESCE(NULLIF(l.sub_id,''),'no-sub-id')=s.sub_id) sales FROM subs s ORDER BY clicks DESC").bind(&id).bind(&id).bind(&id).bind(&id).fetch_all(pool).await?;
    let links=sqlx::query("SELECT id,code,product_id,label,sub_id,folder,tag,archived,status,clicks FROM affiliate_links WHERE affiliate_id=? ORDER BY archived,created_at DESC LIMIT 500").bind(&id).fetch_all(pool).await?;
    let prefs = sqlx::query("SELECT * FROM affiliate_preferences WHERE affiliate_id=?")
        .bind(&id)
        .fetch_optional(pool)
        .await?;
    let goal = prefs.as_ref().and_then(|r| {
        r.try_get::<Option<i64>, _>("monthly_goal_taka")
            .ok()
            .flatten()
    });
    let month:i64=sqlx::query_scalar(&format!("SELECT COALESCE(SUM({}),0) FROM affiliate_commissions c WHERE c.affiliate_id=? AND c.status IN('pending','approved','paid') AND c.created_at>=datetime('now','start of month')", crate::routes::affiliate::commission_effective_expr("c"))).bind(&id).fetch_one(pool).await?;
    let clicks:i64=sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_clicks WHERE affiliate_id=? AND is_valid=1 AND created_at>=datetime('now','-30 days')").bind(&id).fetch_one(pool).await?;
    let orders:i64=sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_conversions WHERE affiliate_id=? AND created_at>=datetime('now','-30 days')").bind(&id).fetch_one(pool).await?;
    let has_link: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_links WHERE affiliate_id=?")
            .bind(&id)
            .fetch_one(pool)
            .await?;
    let kyc: String = sqlx::query_scalar(
        "SELECT COALESCE((SELECT status FROM affiliate_kyc WHERE affiliate_id=?),'not_submitted')",
    )
    .bind(&id)
    .fetch_one(pool)
    .await?;
    let materials=sqlx::query("SELECT id,title,kind,url FROM affiliate_marketing_materials WHERE active=1 ORDER BY created_at DESC").fetch_all(pool).await?;
    let history=sqlx::query("SELECT id,device_label,seen_at,revoked_at FROM affiliate_login_history WHERE affiliate_id=? ORDER BY seen_at DESC LIMIT 20").bind(&id).fetch_all(pool).await?;
    let profile: Vec<i64> = vec![
        1,
        if shop["bio"].as_str().unwrap_or("").is_empty() {
            0
        } else {
            1
        },
        if has_link > 0 { 1 } else { 0 },
        if kyc == "approved" { 1 } else { 0 },
    ];
    Ok(ok(serde_json::json!({"storefront":shop,
  "collections":rows_json(&cols,&["id","name","sort_order","product_ids"]),
  "saved_product_ids":saved,"recent_product_ids":recent,"products":products,
  "products_total":products_total,"products_page":1,"products_per_page":200,
  "opportunity_top10":products.iter().take(10).cloned().collect::<Vec<_>>(),
  "link_health_alerts":alerts,"sub_id_report":rows_json(&sub,&["sub_id","clicks","orders","sales"]),
  "links":rows_json(&links,&["id","code","product_id","label","sub_id","folder","tag","archived","status","clicks"]),
  "preferences":prefs.as_ref().map(|r|serde_json::json!({"notify_order":r.try_get::<i64,_>("notify_order").unwrap_or(1)==1,
   "notify_approved":r.try_get::<i64,_>("notify_approved").unwrap_or(1)==1,"notify_campaign":r.try_get::<i64,_>("notify_campaign").unwrap_or(1)==1,
   "notify_price":r.try_get::<i64,_>("notify_price").unwrap_or(1)==1,"notify_stock":r.try_get::<i64,_>("notify_stock").unwrap_or(1)==1,
   "dark_mode":r.try_get::<i64,_>("dark_mode").unwrap_or(0)==1,"monthly_goal_taka":goal,
   "checklist":serde_json::from_str::<serde_json::Value>(&r.try_get::<String,_>("checklist").unwrap_or("{}".into())).unwrap_or(serde_json::json!({}))})),
  "goal":{"monthly_goal_taka":goal,"earned_this_month":month,
   "progress_percent":goal.filter(|g|*g>0).map(|g|(month as f64*100.0/g as f64).min(100.0)).unwrap_or(0.0)},
  "forecast":{"clicks_30d":clicks,"orders_30d":orders,
   "conversion_percent":if clicks>0{orders as f64*100.0/clicks as f64}else{0.0}},
  "checklist_auto":{"first_link":has_link>0,"kyc_approved":kyc=="approved","storefront_bio":!shop["bio"].as_str().unwrap_or("").is_empty()},
  "academy":[{"title":"Prothom link banan","body":"Product bechhe nin, link copy korun, Facebook ba WhatsApp e share korun."},
   {"title":"Sub-ID use korun","body":"Proti post er jonno alada tag din, konta theke sale ashe bujhben."},
   {"title":"KYC sesh korun","body":"Commission tulte KYC approved lagbe."}],
  "faq":[{"q":"Commission kokhon approved hobe?","a":"Delivery + return period sesh hole."},
   {"q":"Creative builder ke select kore?","a":"Affiliate nije product select kore, design auto bane. Seller select kore na."}],
  "tips":if clicks>0&&orders==0{vec!["Click ache kintu order nai, opportunity score beshi product try korun."]}else{vec!["Storefront link bio te din."]},
  "materials":rows_json(&materials,&["id","title","kind","url"]),
  "login_history":rows_json(&history,&["id","device_label","seen_at","revoked_at"]),
  "profile_complete_percent":profile.iter().sum::<i64>()*100/4,
  "api_guide":"Partner API: Bearer token diye /partner/products, /partner/links, /partner/orders. Webhook order/commission event HMAC signature shoho pathay, fail hole retry kore."})))
}
/// Reserved / brand slug tokens: a shop slug may not claim to
/// BE Nook, a payment brand, a competitor, or a platform route.
const RESERVED_SLUG_TOKENS: &[&str] = &[
    "nook",
    "nookmarket",
    "official",
    "admin",
    "support",
    "help",
    "daraz",
    "bkash",
    "nagad",
    "rocket",
    "npcautomators",
    "npc",
    "affiliate",
    "seller",
    "checkout",
    "login",
    "register",
    "account",
    "orders",
    "cart",
    "shop",
    "store",
    "verified",
    "ceo",
    "mahin",
    "gatiflow",
    "alibaba",
    "aliexpress",
    "amazon",
    "facebook",
    "google",
    "payment",
    "refund",
    "delivery",
];
fn slug_normalised(slug: &str) -> String {
    slug.chars().filter(|c| *c != '-').collect()
}
/// Reject reserved/brand slugs and lookalikes of existing shop
/// or store slugs (normalised edit distance <= 1, or a
/// prefix-extension within 2 chars — `rahim-shop` vs
/// `rahim-shops` / `rahimshop`). Own current slug is exempt.
async fn slug_guard(pool: &SqlitePool, slug: &str, own_affiliate_id: &str) -> Result<()> {
    let tokens: Vec<&str> = slug.split('-').filter(|t| !t.is_empty()).collect();
    let norm = slug_normalised(slug);
    if RESERVED_SLUG_TOKENS.contains(&norm.as_str())
        || tokens.iter().any(|t| RESERVED_SLUG_TOKENS.contains(t))
    {
        return Err(ApiError::BadRequest(
            "this slug is reserved; choose a name that is clearly your own shop".into(),
        ));
    }
    let lo = (slug.len() as i64 - 3).max(1);
    let hi = slug.len() as i64 + 3;
    let existing = sqlx::query(
        "SELECT slug FROM affiliate_storefronts \
          WHERE affiliate_id <> ? AND length(slug) BETWEEN ? AND ? \
         UNION \
         SELECT slug FROM stores WHERE length(slug) BETWEEN ? AND ?",
    )
    .bind(own_affiliate_id)
    .bind(lo)
    .bind(hi)
    .bind(lo)
    .bind(hi)
    .fetch_all(pool)
    .await?;
    for row in &existing {
        let other: String = row.try_get("slug")?;
        let other_norm = slug_normalised(&other.to_lowercase());
        if other_norm == norm
            || levenshtein(&norm, &other_norm) <= 1
            || (norm.starts_with(&other_norm) && norm.len() - other_norm.len() <= 2)
            || (other_norm.starts_with(&norm) && other_norm.len() - norm.len() <= 2)
        {
            return Err(ApiError::Conflict(
                "this slug is too similar to an existing shop; choose a distinct name".into(),
            ));
        }
    }
    Ok(())
}
async fn put_storefront(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, code, name) =
        aff_write(&st.pool, &auth.user_id, false, "editing your storefront").await?;
    let cur = ensure_storefront(&st.pool, &id, &code, &name).await?;
    let slug = slugify(&s(&b, "slug").unwrap_or(cur["slug"].as_str().unwrap().into()));
    if slug.len() < 3 {
        return Err(ApiError::BadRequest("slug too short".into()));
    }
    if slug.len() > 80 {
        return Err(ApiError::BadRequest("slug too long (max 80)".into()));
    }
    // Existing slug stays editable (bio/title) even if it would
    // fail today's guard; only a NEW slug is guarded.
    if slug != cur["slug"].as_str().unwrap_or("") {
        slug_guard(&st.pool, &slug, &id).await?;
    }
    let title: String = s(&b, "title")
        .unwrap_or(name.clone())
        .chars()
        .take(120)
        .collect();
    let bio: String = s(&b, "bio")
        .unwrap_or_default()
        .chars()
        .take(1000)
        .collect();
    // Missing `published` preserves the shop's current state:
    // a title/bio edit must not silently re-publish an
    // unpublished shop (it used to default to true). A present
    // non-boolean is a 400, not a silent publish either.
    let published =
        opt_bool(&b, "published")?.unwrap_or_else(|| cur["published"].as_bool().unwrap_or(false));
    let cover_url = s(&b, "cover_url").filter(|u| {
        u.len() <= 500
            && !u.starts_with("//")
            && (u.starts_with("https://") || u.starts_with("http://") || u.starts_with('/'))
    });
    sqlx::query("INSERT INTO affiliate_storefronts(affiliate_id,slug,title,bio,cover_url,published,updated_at) VALUES(?,?,?,?,?,?,datetime('now')) ON CONFLICT(affiliate_id) DO UPDATE SET slug=excluded.slug,title=excluded.title,bio=excluded.bio,cover_url=excluded.cover_url,published=excluded.published,updated_at=datetime('now')")
 .bind(&id).bind(&slug).bind(&title).bind(&bio)
 .bind(&cover_url).bind(if published{1}else{0}).execute(&st.pool).await
 .map_err(|e|if e.to_string().contains("UNIQUE"){ApiError::Conflict("slug already used".into())}else{e.into()})?;
    Ok(ok(
        serde_json::json!({"slug":slug,"path":format!("/shop/{slug}"),"published":published}),
    ))
}
async fn public_shop(State(st): State<AppState>, Path(slug): Path<String>) -> Result<J> {
    let r=sqlx::query("SELECT s.affiliate_id,s.slug,s.title,s.bio,s.cover_url,s.updated_at,a.code,a.name FROM affiliate_storefronts s JOIN affiliates a ON a.id=s.affiliate_id WHERE s.slug=? AND s.published=1 AND a.status='approved'").bind(&slug).fetch_optional(&st.pool).await?
  .ok_or_else(||ApiError::NotFound("shop not found".into()))?;
    let aid: String = r.try_get("affiliate_id")?;
    let cols=sqlx::query("SELECT c.id,c.name,(SELECT GROUP_CONCAT(product_id) FROM (SELECT product_id FROM affiliate_collection_items WHERE collection_id=c.id ORDER BY pinned DESC,sort_order)) product_ids FROM affiliate_collections c WHERE affiliate_id=? ORDER BY sort_order").bind(&aid).fetch_all(&st.pool).await?;
    let mut ids: Vec<String> = vec![];
    for c in &cols {
        if let Some(x) = c.try_get::<Option<String>, _>("product_ids")? {
            ids.extend(x.split(',').map(|x| x.to_string()))
        }
    }
    if ids.is_empty() {
        ids = sqlx::query_scalar(
            "SELECT product_id FROM affiliate_saved_products WHERE affiliate_id=?",
        )
        .bind(&aid)
        .fetch_all(&st.pool)
        .await?;
    }
    let (mut products, _products_total) = product_json(&st.pool, Some(&ids), 1000, 0).await?;
    // Tracked-link codes (cookie-stuffing fix): only a click through
    // /api/v1/affiliate/track/<code> earns, so expose this affiliate's
    // own active, unarchived link code per product (earliest wins).
    // No link for a product = null; the shop then links plainly and
    // earns nothing rather than carrying a bare ?ref= code.
    let link_rows = sqlx::query(
        "SELECT product_id, code FROM affiliate_links \
         WHERE affiliate_id=? AND product_id IS NOT NULL \
           AND status='active' AND COALESCE(archived,0)=0 \
         ORDER BY created_at, rowid",
    )
    .bind(&aid)
    .fetch_all(&st.pool)
    .await?;
    let mut link_codes: HashMap<String, String> = HashMap::new();
    for r in &link_rows {
        if let (Ok(pid), Ok(code)) = (
            r.try_get::<String, _>("product_id"),
            r.try_get::<String, _>("code"),
        ) {
            link_codes.entry(pid).or_insert(code);
        }
    }
    for prod in &mut products {
        if let Some(obj) = prod.as_object_mut() {
            obj.remove("rate_percent");
            obj.remove("commission_taka");
            obj.remove("rate_is_demo");
            obj.remove("opportunity_score");
            let code = obj
                .get("id")
                .and_then(|v| v.as_str())
                .and_then(|pid| link_codes.get(pid));
            obj.insert(
                "link_code".to_string(),
                code.map(|c| serde_json::Value::String(c.clone()))
                    .unwrap_or(serde_json::Value::Null),
            );
        }
    }
    Ok(ok(
        serde_json::json!({"slug":slug,"title":r.try_get::<String,_>("title")?,"bio":r.try_get::<String,_>("bio")?,
  "cover_url":r.try_get::<Option<String>,_>("cover_url")?,"updated_at":r.try_get::<Option<String>,_>("updated_at").unwrap_or(None),"affiliate_code":r.try_get::<String,_>("code")?,
  "collections":rows_json(&cols,&["id","name","product_ids"]),"products":products}),
    ))
}
async fn public_shops(State(st): State<AppState>) -> Result<J> {
    // Affiliate SEO (2026-12-15): published storefronts for the
    // sitemap. Slug/title/updated_at only; no affiliate identity
    // or earnings data is exposed.
    let rows = sqlx::query(
        "SELECT s.slug,s.title,s.updated_at FROM affiliate_storefronts s \
         JOIN affiliates a ON a.id=s.affiliate_id AND a.status='approved' \
         WHERE s.published=1 \
         AND (EXISTS (SELECT 1 FROM affiliate_collections c JOIN affiliate_collection_items i ON i.collection_id=c.id WHERE c.affiliate_id=s.affiliate_id) \
              OR EXISTS (SELECT 1 FROM affiliate_saved_products sp WHERE sp.affiliate_id=s.affiliate_id)) \
         ORDER BY s.updated_at DESC LIMIT 1000",
    )
    .fetch_all(&st.pool)
    .await?;
    let shops: Vec<serde_json::Value> = rows
        .iter()
        .filter_map(|r| {
            let slug: String = r.try_get("slug").ok()?;
            if slug.is_empty() || !slug.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
                return None;
            }
            Some(serde_json::json!({
                "slug": slug,
                "title": r.try_get::<String, _>("title").unwrap_or_default(),
                "updated_at": r.try_get::<Option<String>, _>("updated_at").unwrap_or(None),
            }))
        })
        .collect();
    Ok(ok(serde_json::json!({ "shops": shops })))
}
async fn create_collection(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "creating a collection").await?;
    let cid = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO affiliate_collections(id,affiliate_id,name) VALUES(?,?,?)")
        .bind(&cid)
        .bind(&id)
        .bind(s(&b, "name").ok_or_else(|| ApiError::BadRequest("name required".into()))?)
        .execute(&st.pool)
        .await?;
    Ok(ok(serde_json::json!({"id":cid})))
}
#[derive(Deserialize)]
struct ItemsBody {
    product_ids: Vec<String>,
    pinned_product_id: Option<String>,
}
async fn put_collection_items(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(cid): Path<String>,
    Json(b): Json<ItemsBody>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "editing a collection").await?;
    let own: Option<String> =
        sqlx::query_scalar("SELECT id FROM affiliate_collections WHERE id=? AND affiliate_id=?")
            .bind(&cid)
            .bind(&id)
            .fetch_optional(&st.pool)
            .await?;
    if own.is_none() {
        return Err(ApiError::NotFound("collection not found".into()));
    }
    sqlx::query("DELETE FROM affiliate_collection_items WHERE collection_id=?")
        .bind(&cid)
        .execute(&st.pool)
        .await?;
    for (i, pid) in b.product_ids.iter().take(100).enumerate() {
        sqlx::query("INSERT OR IGNORE INTO affiliate_collection_items(collection_id,product_id,sort_order,pinned) VALUES(?,?,?,?)")
  .bind(&cid).bind(pid).bind(i as i64).bind(if b.pinned_product_id.as_deref()==Some(pid){1}else{0}).execute(&st.pool).await?;
    }
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn toggle_saved(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "saving products").await?;
    let pid =
        s(&b, "product_id").ok_or_else(|| ApiError::BadRequest("product_id required".into()))?;
    let del =
        sqlx::query("DELETE FROM affiliate_saved_products WHERE affiliate_id=? AND product_id=?")
            .bind(&id)
            .bind(&pid)
            .execute(&st.pool)
            .await?;
    if del.rows_affected() == 0 {
        sqlx::query("INSERT INTO affiliate_saved_products(affiliate_id,product_id) VALUES(?,?)")
            .bind(&id)
            .bind(&pid)
            .execute(&st.pool)
            .await?;
    }
    Ok(ok(serde_json::json!({"saved":del.rows_affected()==0})))
}
async fn mark_recent(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "saving recent products").await?;
    let pid =
        s(&b, "product_id").ok_or_else(|| ApiError::BadRequest("product_id required".into()))?;
    sqlx::query("INSERT INTO affiliate_recent_products(affiliate_id,product_id,viewed_at) VALUES(?,?,datetime('now')) ON CONFLICT(affiliate_id,product_id) DO UPDATE SET viewed_at=datetime('now')").bind(&id).bind(&pid).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn studio_products(
    State(st): State<AppState>,
    auth: AuthUser,
    Query(q): Query<HashMap<String, String>>,
) -> Result<J> {
    let _ = aff(&st.pool, &auth.user_id).await?;
    let (per_page, offset) = page_params(&q);
    let (mut ps, products_total) = product_json(&st.pool, None, per_page, offset).await?;
    let query = q.get("q").cloned().unwrap_or_default().to_lowercase();
    let suggestions: Vec<String> = ps
        .iter()
        .filter(|p| {
            query.is_empty()
                || p["name"]
                    .as_str()
                    .unwrap_or("")
                    .to_lowercase()
                    .contains(&query)
        })
        .take(8)
        .map(|p| p["name"].as_str().unwrap_or("").into())
        .collect();
    if !query.is_empty() {
        ps.retain(|p| {
            let n = p["name"].as_str().unwrap_or("").to_lowercase();
            n.contains(&query)
                || query.split_whitespace().all(|w| n.contains(w))
                || levenshtein(&n, &query) < query.len() / 2 + 3
        });
    }
    if let Some(c) = q.get("category") {
        ps.retain(|p| p["category"] == c.as_str())
    }
    if q.get("in_stock").map(|x| x == "1").unwrap_or(false) {
        ps.retain(|p| p["stock"].as_i64().unwrap_or(0) > 0)
    }
    if let Some(min) = q.get("min_price").and_then(|x| x.parse::<i64>().ok()) {
        ps.retain(|p| p["price"].as_i64().unwrap_or(0) >= min)
    }
    if let Some(max) = q.get("max_price").and_then(|x| x.parse::<i64>().ok()) {
        ps.retain(|p| p["price"].as_i64().unwrap_or(0) <= max)
    }
    match q.get("sort").map(|x| x.as_str()) {
        Some("commission") => ps.sort_by_key(|p| -p["commission_taka"].as_i64().unwrap_or(0)),
        Some("price_low") => ps.sort_by_key(|p| p["price"].as_i64().unwrap_or(0)),
        Some("price_high") => ps.sort_by_key(|p| -p["price"].as_i64().unwrap_or(0)),
        _ => {}
    }
    let compare: Vec<_> = q
        .get("compare")
        .map(|x| x.split(',').collect::<Vec<_>>())
        .unwrap_or_default();
    let compared: Vec<_> = ps
        .iter()
        .filter(|p| compare.contains(&p["id"].as_str().unwrap_or("")))
        .cloned()
        .collect();
    Ok(ok(
        serde_json::json!({"products":ps,"suggestions":suggestions,"compare":compared,
            "total":products_total,"per_page":per_page,
            "page":offset / per_page + 1}),
    ))
}
fn levenshtein(a: &str, b: &str) -> usize {
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    let mut d: Vec<usize> = (0..=b.len()).collect();
    for i in 1..=a.len() {
        let mut prev = d[0];
        d[0] = i;
        for j in 1..=b.len() {
            let t = d[j];
            d[j] = std::cmp::min(
                std::cmp::min(d[j] + 1, d[j - 1] + 1),
                prev + if a[i - 1] == b[j - 1] { 0 } else { 1 },
            );
            prev = t;
        }
    }
    d[b.len()]
}
fn new_code() -> String {
    const A: &[u8] = b"ABCDEFGHJKMNPQRSTUVWXYZ23456789";
    let b = Uuid::new_v4().into_bytes();
    format!(
        "NK-AF-{}",
        b[..6]
            .iter()
            .map(|x| A[*x as usize % A.len()] as char)
            .collect::<String>()
    )
}
async fn make_link(
    pool: &SqlitePool,
    aid: &str,
    pid: &str,
    sub: Option<&str>,
    folder: Option<&str>,
    tag: Option<&str>,
) -> Result<serde_json::Value> {
    // Program on/off (2026-12-16): bulk/clone/partner link creation
    // is blocked while the program is paused, same as the main
    // create-link endpoint. Existing links keep working.
    crate::routes::affiliate::require_program_enabled(pool, "creating a new link").await?;
    let p = sqlx::query(
        "SELECT price,stock,category FROM products WHERE id=? AND deleted=0 AND status='active'",
    )
    .bind(pid)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("product {pid} not found")))?;
    // P1 #11: ineligible product/category cannot be promoted.
    let category: Option<String> = p.try_get("category").ok().flatten();
    if !crate::routes::affiliate::product_eligible(pool, Some(pid), category.as_deref()).await? {
        return Err(ApiError::Forbidden(
            "this product is not eligible for affiliate promotion".into(),
        ));
    }
    for _ in 0..5 {
        let id = Uuid::new_v4().to_string();
        let code = new_code();
        match sqlx::query("INSERT INTO affiliate_links(id,affiliate_id,product_id,code,label,sub_id,folder,tag,price_snapshot,stock_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?)")
   .bind(&id).bind(aid).bind(pid).bind(&code).bind(sub).bind(sub).bind(folder).bind(tag)
   .bind(p.try_get::<i64,_>("price")?).bind(p.try_get::<i64,_>("stock")?).execute(pool).await{
   Ok(_)=>return Ok(serde_json::json!({"id":id,"code":code,"product_id":pid,"path":format!("/s/{code}"),"sub_id":sub})),
   Err(sqlx::Error::Database(e))if e.is_unique_violation()=>continue,Err(e)=>return Err(e.into())}
    }
    Err(ApiError::Conflict("could not allocate link code".into()))
}
#[derive(Deserialize)]
struct BulkBody {
    product_ids: Vec<String>,
    sub_id: Option<String>,
    folder: Option<String>,
    tag: Option<String>,
}
async fn bulk_links(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<BulkBody>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, true, "creating links").await?;
    let mut out = vec![];
    for pid in b.product_ids.iter().take(100) {
        out.push(
            make_link(
                &st.pool,
                &id,
                pid,
                b.sub_id.as_deref(),
                b.folder.as_deref(),
                b.tag.as_deref(),
            )
            .await?,
        );
    }
    let csv = out
        .iter()
        .map(|l| {
            format!(
                "{},{}\n",
                csv_cell(l["product_id"].as_str().unwrap_or(""), false),
                csv_cell(l["path"].as_str().unwrap_or(""), false)
            )
        })
        .collect::<String>();
    Ok(ok(
        serde_json::json!({"links":out,"csv":format!("product_id,path\n{csv}")}),
    ))
}
async fn link_meta(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (aid, _, _) = aff_write(&st.pool, &auth.user_id, true, "editing a link").await?;
    let done=sqlx::query("UPDATE affiliate_links SET sub_id=COALESCE(?,sub_id),folder=COALESCE(?,folder),tag=COALESCE(?,tag),archived=COALESCE(?,archived),updated_at=datetime('now') WHERE id=? AND affiliate_id=?")
 .bind(s(&b,"sub_id")).bind(s(&b,"folder")).bind(s(&b,"tag"))
 .bind(b.get("archived").and_then(|x|x.as_bool()).map(|x|if x{1}else{0})).bind(&id).bind(&aid).execute(&st.pool).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound("link not found".into()));
    }
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn clone_link(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (aid, _, _) = aff_write(&st.pool, &auth.user_id, true, "cloning a link").await?;
    let pid: Option<String> =
        sqlx::query_scalar("SELECT product_id FROM affiliate_links WHERE id=? AND affiliate_id=?")
            .bind(&id)
            .bind(&aid)
            .fetch_optional(&st.pool)
            .await?
            .flatten();
    let pid = pid.ok_or_else(|| ApiError::NotFound("product link not found".into()))?;
    Ok(ok(make_link(
        &st.pool,
        &aid,
        &pid,
        s(&b, "sub_id").as_deref(),
        s(&b, "folder").as_deref(),
        s(&b, "tag").as_deref(),
    )
    .await?))
}
async fn list_disputes(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
    let rows=sqlx::query("SELECT id,order_id,commission_id,reason,status,admin_reply,created_at FROM affiliate_disputes WHERE affiliate_id=? ORDER BY created_at DESC").bind(&id).fetch_all(&st.pool).await?;
    Ok(ok(
        serde_json::json!({"disputes":rows_json(&rows,&["id","order_id","commission_id","reason","status","admin_reply","created_at"])}),
    ))
}
async fn create_dispute(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "opening a dispute").await?;
    if let Some(oid) = s(&b, "order_id") {
        let own: Option<String> = sqlx::query_scalar(
            "SELECT order_id FROM affiliate_conversions WHERE affiliate_id=? AND order_id=?",
        )
        .bind(&id)
        .bind(&oid)
        .fetch_optional(&st.pool)
        .await?;
        if own.is_none() {
            return Err(ApiError::BadRequest("order is not yours".into()));
        }
    }
    if let Some(cid) = s(&b, "commission_id") {
        let own: Option<String> = sqlx::query_scalar(
            "SELECT id FROM affiliate_commissions WHERE affiliate_id=? AND id=?",
        )
        .bind(&id)
        .bind(&cid)
        .fetch_optional(&st.pool)
        .await?;
        if own.is_none() {
            return Err(ApiError::BadRequest("commission is not yours".into()));
        }
    }
    let did = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO affiliate_disputes(id,affiliate_id,order_id,commission_id,reason) VALUES(?,?,?,?,?)")
 .bind(&did).bind(&id).bind(s(&b,"order_id")).bind(s(&b,"commission_id"))
 .bind(s(&b,"reason").ok_or_else(||ApiError::BadRequest("reason required".into()))?).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"id":did,"status":"open"})))
}
async fn put_prefs(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "changing preferences").await?;
    let f = |k: &str, d: i64| {
        b.get(k)
            .and_then(|x| x.as_bool())
            .map(|x| if x { 1 } else { 0 })
            .unwrap_or(d)
    };
    sqlx::query("INSERT INTO affiliate_preferences(affiliate_id,notify_order,notify_approved,notify_campaign,notify_price,notify_stock,dark_mode,monthly_goal_taka,checklist,updated_at) VALUES(?,?,?,?,?,?,?,?,?,datetime('now')) ON CONFLICT(affiliate_id) DO UPDATE SET notify_order=excluded.notify_order,notify_approved=excluded.notify_approved,notify_campaign=excluded.notify_campaign,notify_price=excluded.notify_price,notify_stock=excluded.notify_stock,dark_mode=excluded.dark_mode,monthly_goal_taka=excluded.monthly_goal_taka,checklist=excluded.checklist,updated_at=datetime('now')")
 .bind(&id).bind(f("notify_order",1)).bind(f("notify_approved",1)).bind(f("notify_campaign",1))
 .bind(f("notify_price",1)).bind(f("notify_stock",1)).bind(f("dark_mode",0))
 .bind(b.get("monthly_goal_taka").and_then(|x|x.as_i64()).map(|g|g.clamp(0,100_000_000)))
 .bind(b.get("checklist").map(|x|x.to_string()).unwrap_or("{}".into())).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn simulator(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let _ = aff(&st.pool, &auth.user_id).await?;
    let clicks = b
        .get("daily_clicks")
        .and_then(|x| x.as_f64())
        .unwrap_or(100.0)
        .clamp(0.0, 1_000_000.0);
    let conv = b
        .get("conversion_percent")
        .and_then(|x| x.as_f64())
        .unwrap_or(2.0)
        .clamp(0.0, 100.0);
    let avg = b
        .get("avg_commission_taka")
        .and_then(|x| x.as_f64())
        .unwrap_or(50.0)
        .clamp(0.0, 1_000_000.0);
    Ok(ok(
        serde_json::json!({"monthly_orders":clicks*30.0*conv/100.0,
  "monthly_estimate_taka":(clicks*30.0*conv/100.0*avg).round(),"note":"Estimate only, not a promise."}),
    ))
}
async fn statement_data(pool: &SqlitePool, id: &str) -> Result<serde_json::Value> {
    // Freeze/adjust-effective amounts, same formula as the
    // balance (affiliate.rs commission_effective_expr):
    // amount + signed adjustments - frozen withholding), so the
    // statement rows, its total, the dashboard and the partner
    // stats all agree. Rejected/reversed rows stay raw.
    let eff = format!(
        "CASE WHEN c.status IN ('pending','approved','paid') THEN {} ELSE c.amount_taka END",
        crate::routes::affiliate::commission_effective_expr("c")
    );
    let rows=sqlx::query(&format!("SELECT c.id,c.order_ref,c.product_name,{eff} AS amount_taka,c.status,c.created_at FROM affiliate_commissions c WHERE c.affiliate_id=? ORDER BY c.created_at DESC LIMIT 500")).bind(id).fetch_all(pool).await?;
    let total:i64=sqlx::query_scalar(&format!("SELECT COALESCE(SUM({eff}),0) FROM affiliate_commissions c WHERE c.affiliate_id=? AND c.status IN('pending','approved','paid')")).bind(id).fetch_one(pool).await?;
    Ok(
        serde_json::json!({"total_taka":total,"rows":rows_json(&rows,&["id","order_ref","product_name","amount_taka","status","created_at"]),
  "print_note":"Browser print theke PDF save korun."}),
    )
}
async fn statement(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
    Ok(ok(statement_data(&st.pool, &id).await?))
}
async fn statement_csv(State(st): State<AppState>, auth: AuthUser) -> Result<Response> {
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
    let d = statement_data(&st.pool, &id).await?;
    let mut csv = "id,order_ref,product,amount_taka,status,created_at\n".to_string();
    for r in d["rows"].as_array().unwrap() {
        csv += &format!(
            "{},{},{},{},{},{}\n",
            csv_cell(r["id"].as_str().unwrap_or(""), true),
            csv_cell(r["order_ref"].as_str().unwrap_or(""), true),
            csv_cell(r["product_name"].as_str().unwrap_or(""), true),
            r["amount_taka"],
            csv_cell(r["status"].as_str().unwrap_or(""), true),
            csv_cell(r["created_at"].as_str().unwrap_or(""), true)
        );
    }
    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, "text/csv"),
            (
                header::CONTENT_DISPOSITION,
                "attachment; filename=affiliate-statement.csv",
            ),
        ],
        csv,
    )
        .into_response())
}
// ---------------------------------------------------------------------------
// Webhooks: real delivery (2026-12-16, migration 049).
//
// Events ('order', 'commission', plus a 'test' on creation) are
// queued in affiliate_webhook_deliveries and POSTed as JSON with:
//   X-Nook-Event:     order | commission | test
//   X-Nook-Delivery:  delivery id (receiver-side dedupe key)
//   X-Nook-Timestamp: unix seconds at send time (replay window)
//   X-Nook-Signature-V2: sha256=<hex HMAC-SHA256(secret,
//                        "{timestamp}.{raw body}")> — verify this
//                        and reject stale timestamps
//   X-Nook-Signature: sha256=<hex HMAC-SHA256(secret, raw body)>
//                        (legacy, kept one release for migration)
// The secret is returned exactly once, at creation, and never by
// any list/read endpoint. Delivery: 5s timeout, no redirects,
// up to 5 attempts with exponential backoff (1m, 2m, 4m, 8m);
// a failed attempt stays 'queued' with next_retry_at set (the
// queued fallback), then 'failed' when attempts run out. A
// background worker (spawned in main.rs) drains due deliveries;
// creation/retry also kick an immediate attempt. SSRF guard:
// https only, no credentials in the URL, host must not be
// localhost/*.local/*.internal or a private/loopback/link-local/
// reserved IP, and at delivery time the hostname is resolved,
// every answer must be a public IP, and the connection is pinned
// to those addresses (no DNS-rebinding window) while TLS still
// verifies against the hostname.
// ---------------------------------------------------------------------------

const WEBHOOK_MAX_ATTEMPTS: i64 = 5;
const WEBHOOK_TIMEOUT_SECS: u64 = 5;
/// Egress-abuse bounds (P1 webhook, 2026-12-16): at most 5 hooks
/// per affiliate, payloads capped, global delivery concurrency
/// capped, per-affiliate in-flight capped, queued backlog capped,
/// and a hard ceiling on total attempts per delivery (manual
/// retries included — a retry no longer resets the counter).
const WEBHOOK_MAX_PER_AFFILIATE: i64 = 5;
const WEBHOOK_MAX_PAYLOAD_BYTES: usize = 16 * 1024;
const WEBHOOK_MAX_QUEUED_PER_AFFILIATE: i64 = 100;
const WEBHOOK_MAX_IN_FLIGHT_PER_AFFILIATE: i64 = 2;
const WEBHOOK_MAX_TOTAL_ATTEMPTS: i64 = 10;

fn webhook_semaphore() -> &'static tokio::sync::Semaphore {
    static SEM: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
    SEM.get_or_init(|| tokio::sync::Semaphore::new(8))
}

fn ip_is_public(ip: std::net::IpAddr) -> bool {
    use std::net::IpAddr;
    match ip {
        IpAddr::V4(v4) => {
            !(v4.is_private()
                || v4.is_loopback()
                || v4.is_link_local()
                || v4.is_multicast()
                || v4.is_broadcast()
                || v4.is_unspecified()
                || v4.is_documentation()
                // 100.64.0.0/10 CGNAT, 192.0.0.0/24, 198.18.0.0/15
                // benchmarking, 240.0.0.0/4 reserved.
                || v4.octets()[0] == 0
                || (v4.octets()[0] == 100 && (64..128).contains(&v4.octets()[1]))
                || (v4.octets()[0] == 192 && v4.octets()[1] == 0 && v4.octets()[2] == 0)
                || (v4.octets()[0] == 198 && (18..20).contains(&v4.octets()[1]))
                || v4.octets()[0] >= 240)
        }
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return ip_is_public(IpAddr::V4(v4));
            }
            !(v6.is_loopback()
                || v6.is_multicast()
                || v6.is_unspecified()
                // fe80::/10 link-local, fc00::/7 unique-local,
                // 2001:db8::/32 documentation.
                || (v6.segments()[0] & 0xffc0) == 0xfe80
                || (v6.segments()[0] & 0xfe00) == 0xfc00
                || (v6.segments()[0] == 0x2001 && v6.segments()[1] == 0x0db8))
        }
    }
}

/// Synchronous URL checks (no DNS): https, real host, no embedded
/// credentials, host not local/private. Returns the host.
fn validate_webhook_url(url: &str) -> Result<String> {
    if url.len() > 2048 {
        return Err(ApiError::BadRequest("webhook url is too long".into()));
    }
    let parsed = reqwest::Url::parse(url)
        .map_err(|_| ApiError::BadRequest("webhook url is not a valid URL".into()))?;
    if parsed.scheme() != "https" {
        return Err(ApiError::BadRequest("webhook url must be https".into()));
    }
    // Port 443 only: a webhook receiver on a non-standard port is
    // exactly the egress-abuse shape (port-scanning / hitting
    // unrelated services on a public host).
    if let Some(port) = parsed.port() {
        if port != 443 {
            return Err(ApiError::BadRequest("webhook url must use port 443".into()));
        }
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(ApiError::BadRequest(
            "webhook url must not contain credentials".into(),
        ));
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| ApiError::BadRequest("webhook url must have a host".into()))?
        .trim_matches(|c| c == '[' || c == ']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if host == "localhost"
        || host.ends_with(".localhost")
        || host.ends_with(".local")
        || host.ends_with(".internal")
        || !host.contains('.') && host.parse::<std::net::IpAddr>().is_err()
    {
        return Err(ApiError::BadRequest(
            "webhook host must be a public hostname".into(),
        ));
    }
    if let Ok(ip) = host.parse::<std::net::IpAddr>() {
        if !ip_is_public(ip) {
            return Err(ApiError::BadRequest(
                "webhook host must not be a private or loopback address".into(),
            ));
        }
    }
    Ok(host)
}

fn webhook_signature(secret: &str, payload: &str) -> String {
    use hmac::{Hmac, Mac};
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Backoff after attempt N (1-based): 60s, 120s, 240s, 480s.
fn webhook_backoff_secs(attempt: i64) -> i64 {
    60i64 << (attempt - 1).clamp(0, 5)
}

/// Queue one event for every active webhook of the affiliate that
/// subscribed to it, and kick an immediate delivery attempt for
/// each. Best-effort: failures are logged, never propagated into
/// the order/commission path that produced the event.
pub async fn enqueue_webhook_event(
    pool: &SqlitePool,
    affiliate_id: &str,
    event: &str,
    payload: serde_json::Value,
) {
    let payload_text = payload.to_string();
    if payload_text.len() > WEBHOOK_MAX_PAYLOAD_BYTES {
        tracing::error!(
            affiliate_id,
            event,
            "webhook payload over size cap; dropped"
        );
        return;
    }
    // Only a currently-approved affiliate with a non-suspended user
    // receives deliveries; suspension deactivates hooks too, this
    // is the belt to that braces.
    let hooks = sqlx::query(
        "SELECT w.id, w.events FROM affiliate_webhooks w \
         JOIN affiliates a ON a.id = w.affiliate_id \
         JOIN users u ON u.id = a.user_id \
         WHERE w.affiliate_id=? AND w.active=1 \
           AND a.status='approved' AND u.suspended_at IS NULL",
    )
    .bind(affiliate_id)
    .fetch_all(pool)
    .await;
    let hooks = match hooks {
        Ok(h) => h,
        Err(e) => {
            tracing::error!(error = %e, "webhook enqueue lookup failed");
            return;
        }
    };
    let queued: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM affiliate_webhook_deliveries d \
         JOIN affiliate_webhooks w ON w.id = d.webhook_id \
         WHERE w.affiliate_id = ? AND d.status IN ('queued', 'sending')",
    )
    .bind(affiliate_id)
    .fetch_one(pool)
    .await
    .unwrap_or(i64::MAX);
    if queued >= WEBHOOK_MAX_QUEUED_PER_AFFILIATE {
        tracing::warn!(affiliate_id, event, "webhook backlog cap reached; dropped");
        return;
    }
    for hook in &hooks {
        let events: String = hook.try_get("events").unwrap_or_default();
        if !events.split(',').any(|e| e.trim() == event) {
            continue;
        }
        let delivery_id = Uuid::new_v4().to_string();
        let inserted = sqlx::query(
            "INSERT INTO affiliate_webhook_deliveries(id,webhook_id,event,payload) \
             VALUES(?,?,?,?)",
        )
        .bind(&delivery_id)
        .bind(hook.try_get::<String, _>("id").unwrap_or_default())
        .bind(event)
        .bind(&payload_text)
        .execute(pool)
        .await;
        if inserted.is_ok() {
            let pool = pool.clone();
            tokio::spawn(async move {
                deliver_webhook(&pool, &delivery_id).await;
            });
        }
    }
}

/// One delivery attempt. Claims the row (queued -> sending) so the
/// worker and an immediate kick can never double-send, then marks
/// delivered / re-queues with backoff / failed.
async fn deliver_webhook(pool: &SqlitePool, delivery_id: &str) {
    // Per-affiliate in-flight cap: leave the row queued (the worker
    // retries it) instead of piling concurrent sends on one actor.
    let owner: Option<String> = sqlx::query_scalar(
        "SELECT w.affiliate_id FROM affiliate_webhook_deliveries d \
         JOIN affiliate_webhooks w ON w.id = d.webhook_id WHERE d.id = ?",
    )
    .bind(delivery_id)
    .fetch_optional(pool)
    .await
    .ok()
    .flatten();
    if let Some(owner) = &owner {
        let in_flight: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_webhook_deliveries d \
             JOIN affiliate_webhooks w ON w.id = d.webhook_id \
             WHERE w.affiliate_id = ? AND d.status = 'sending'",
        )
        .bind(owner)
        .fetch_one(pool)
        .await
        .unwrap_or(0);
        if in_flight >= WEBHOOK_MAX_IN_FLIGHT_PER_AFFILIATE {
            return;
        }
    }
    // Global concurrency bound across all affiliates.
    let _permit = match webhook_semaphore().acquire().await {
        Ok(p) => p,
        Err(_) => return,
    };
    // Re-check the per-affiliate cap after the wait: tasks that
    // queued on the semaphore must not all fire at once for one
    // affiliate. Still best-effort (claim below is the arbiter),
    // but the window is now one query wide.
    if let Some(owner) = &owner {
        let in_flight: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_webhook_deliveries d \
             JOIN affiliate_webhooks w ON w.id = d.webhook_id \
             WHERE w.affiliate_id = ? AND d.status = 'sending'",
        )
        .bind(owner)
        .fetch_one(pool)
        .await
        .unwrap_or(0);
        if in_flight >= WEBHOOK_MAX_IN_FLIGHT_PER_AFFILIATE {
            return;
        }
    }
    let claimed = sqlx::query(
        // next_retry_at doubles as the claim timestamp while
        // 'sending' so the worker can reclaim crash-stuck rows.
        "UPDATE affiliate_webhook_deliveries SET status='sending', \
         attempts=attempts+1, next_retry_at=datetime('now') \
         WHERE id=? AND status='queued'",
    )
    .bind(delivery_id)
    .execute(pool)
    .await;
    match claimed {
        Ok(done) if done.rows_affected() == 1 => {}
        _ => return,
    }
    let row = sqlx::query(
        "SELECT d.event, d.payload, d.attempts, w.url, w.secret, w.active \
         FROM affiliate_webhook_deliveries d \
         JOIN affiliate_webhooks w ON w.id=d.webhook_id WHERE d.id=?",
    )
    .bind(delivery_id)
    .fetch_optional(pool)
    .await;
    let row = match row {
        Ok(Some(r)) => r,
        _ => return,
    };
    let attempts: i64 = row.try_get("attempts").unwrap_or(1);
    let outcome: std::result::Result<u16, String> = async {
        if row.try_get::<i64, _>("active").unwrap_or(0) != 1 {
            return Err("webhook is inactive".to_string());
        }
        if attempts > WEBHOOK_MAX_TOTAL_ATTEMPTS {
            return Err("webhook delivery attempt ceiling reached".to_string());
        }
        // Re-check approval at send time: a hook queued while
        // approved must not fire after suspension/rejection.
        let still_approved: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_webhook_deliveries d \
             JOIN affiliate_webhooks w ON w.id = d.webhook_id \
             JOIN affiliates a ON a.id = w.affiliate_id \
             JOIN users u ON u.id = a.user_id \
             WHERE d.id = ? AND a.status = 'approved' \
               AND u.suspended_at IS NULL",
        )
        .bind(delivery_id)
        .fetch_one(pool)
        .await
        .unwrap_or(0);
        if still_approved == 0 {
            return Err("affiliate is not approved".to_string());
        }
        let url: String = row.try_get("url").map_err(|e| e.to_string())?;
        let host = validate_webhook_url(&url).map_err(|e| e.message().to_string())?;
        let parsed = reqwest::Url::parse(&url).map_err(|e| e.to_string())?;
        let port = parsed.port_or_known_default().unwrap_or(443);
        // Resolve now, require every answer public, pin the client
        // to those addresses so a second resolution cannot rebind.
        let addrs: Vec<std::net::SocketAddr> = tokio::net::lookup_host((host.as_str(), port))
            .await
            .map_err(|e| format!("dns lookup failed: {e}"))?
            .collect();
        if addrs.is_empty() || !addrs.iter().all(|a| ip_is_public(a.ip())) {
            return Err("webhook host resolves to a non-public address".to_string());
        }
        let mut builder = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(WEBHOOK_TIMEOUT_SECS))
            .redirect(reqwest::redirect::Policy::none());
        if host.parse::<std::net::IpAddr>().is_err() {
            builder = builder.resolve_to_addrs(&host, &addrs);
        }
        let client = builder.build().map_err(|e| e.to_string())?;
        let payload: String = row.try_get("payload").map_err(|e| e.to_string())?;
        if payload.len() > WEBHOOK_MAX_PAYLOAD_BYTES {
            return Err("webhook payload over size cap".to_string());
        }
        let secret: String = row.try_get("secret").map_err(|e| e.to_string())?;
        let event: String = row.try_get("event").map_err(|e| e.to_string())?;
        let timestamp = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        let resp = client
            .post(&url)
            .header(header::CONTENT_TYPE, "application/json")
            .header("x-nook-event", &event)
            .header("x-nook-delivery", delivery_id)
            .header("x-nook-timestamp", timestamp.to_string())
            .header(
                "x-nook-signature-v2",
                format!(
                    "sha256={}",
                    webhook_signature(&secret, &format!("{timestamp}.{payload}"))
                ),
            )
            // Legacy raw-body signature, kept one release so existing
            // receivers keep verifying while they migrate to V2.
            .header(
                "x-nook-signature",
                format!("sha256={}", webhook_signature(&secret, &payload)),
            )
            .body(payload)
            .send()
            .await
            .map_err(|e| {
                if e.is_timeout() {
                    format!("timed out after {WEBHOOK_TIMEOUT_SECS}s")
                } else {
                    format!("request failed: {e}")
                }
            })?;
        Ok(resp.status().as_u16())
    }
    .await;
    match outcome {
        Ok(status) if (200..300).contains(&status) => {
            let _ = sqlx::query(
                "UPDATE affiliate_webhook_deliveries SET status='delivered', \
                 delivered_at=datetime('now'), response_status=?, \
                 last_error=NULL, next_retry_at=NULL WHERE id=?",
            )
            .bind(status as i64)
            .bind(delivery_id)
            .execute(pool)
            .await;
        }
        other => {
            let (response_status, error) = match other {
                Ok(status) => (
                    Some(status as i64),
                    format!("receiver answered HTTP {status}"),
                ),
                Err(e) => (None, e),
            };
            if attempts >= WEBHOOK_MAX_ATTEMPTS || attempts >= WEBHOOK_MAX_TOTAL_ATTEMPTS {
                let _ = sqlx::query(
                    "UPDATE affiliate_webhook_deliveries SET status='failed', \
                     response_status=?, last_error=?, next_retry_at=NULL WHERE id=?",
                )
                .bind(response_status)
                .bind(&error)
                .bind(delivery_id)
                .execute(pool)
                .await;
            } else {
                // Queued fallback: stays queued for the worker.
                let _ = sqlx::query(
                    "UPDATE affiliate_webhook_deliveries SET status='queued', \
                     response_status=?, last_error=?, \
                     next_retry_at=datetime('now', ?) WHERE id=?",
                )
                .bind(response_status)
                .bind(&error)
                .bind(format!("+{} seconds", webhook_backoff_secs(attempts)))
                .bind(delivery_id)
                .execute(pool)
                .await;
            }
        }
    }
}

/// Background drain: every 30s, attempt due queued deliveries.
/// Spawned once from main.rs after migrations.
pub fn spawn_webhook_worker(pool: SqlitePool) {
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(std::time::Duration::from_secs(30)).await;
            // Reclaim rows stuck in 'sending' by a crash mid-attempt
            // (a real attempt times out in 5s, so 10 minutes is dead).
            let _ = sqlx::query(
                "UPDATE affiliate_webhook_deliveries SET status='queued', \
                 next_retry_at=NULL WHERE status='sending' \
                 AND next_retry_at <= datetime('now', '-10 minutes')",
            )
            .execute(&pool)
            .await;
            let due: Vec<String> = sqlx::query_scalar(
                "SELECT id FROM affiliate_webhook_deliveries \
                 WHERE status='queued' \
                   AND (next_retry_at IS NULL OR next_retry_at <= datetime('now')) \
                 ORDER BY created_at LIMIT 20",
            )
            .fetch_all(&pool)
            .await
            .unwrap_or_default();
            for id in due {
                deliver_webhook(&pool, &id).await;
            }
        }
    });
}

async fn list_webhooks(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
    // Secret is never selected here: creation is the only reveal.
    let rows = sqlx::query(
        "SELECT id,url,events,active,created_at FROM affiliate_webhooks WHERE affiliate_id=?",
    )
    .bind(&id)
    .fetch_all(&st.pool)
    .await?;
    Ok(ok(
        serde_json::json!({"webhooks":rows_json(&rows,&["id","url","events","active","created_at"])}),
    ))
}
async fn create_webhook(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    // Approved only (+ program on + proven inbox): a pending or
    // banned affiliate gets no outbound-request primitive, and the
    // creation test-delivery is part of that primitive.
    check_rate("affiliate-webhook-create", &auth.user_id, 10)?;
    let (id, _, _) = aff_write(&st.pool, &auth.user_id, false, "creating a webhook").await?;
    crate::routes::affiliate::require_program_enabled(&st.pool, "creating a webhook").await?;
    crate::auth::require_email_verified(&st.pool, &auth.user_id).await?;
    let existing: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_webhooks WHERE affiliate_id=?")
            .bind(&id)
            .fetch_one(&st.pool)
            .await?;
    if existing >= WEBHOOK_MAX_PER_AFFILIATE {
        return Err(ApiError::Conflict(format!(
            "at most {WEBHOOK_MAX_PER_AFFILIATE} webhooks per affiliate; delete one first"
        )));
    }
    let url = s(&b, "url").ok_or_else(|| ApiError::BadRequest("url required".into()))?;
    validate_webhook_url(&url)?;
    // Only known events are stored; anything else is dropped, and
    // an empty result falls back to the default pair.
    let events_raw = s(&b, "events").unwrap_or_else(|| "order,commission".into());
    let mut events: Vec<&str> = events_raw
        .split(',')
        .map(|e| e.trim())
        .filter(|e| matches!(*e, "order" | "commission"))
        .collect();
    events.dedup();
    if events.is_empty() {
        events = vec!["order", "commission"];
    }
    let wid = Uuid::new_v4().to_string();
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    sqlx::query(
        "INSERT INTO affiliate_webhooks(id,affiliate_id,url,events,secret) VALUES(?,?,?,?,?)",
    )
    .bind(&wid)
    .bind(&id)
    .bind(&url)
    .bind(events.join(","))
    .bind(&secret)
    .execute(&st.pool)
    .await?;
    let delivery_id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO affiliate_webhook_deliveries(id,webhook_id,event,payload) VALUES(?,?,?,?)",
    )
    .bind(&delivery_id)
    .bind(&wid)
    .bind("test")
    .bind("{\"event\":\"test\"}")
    .execute(&st.pool)
    .await?;
    // Immediate test delivery; failure stays queued for retry.
    let pool = st.pool.clone();
    tokio::spawn(async move {
        deliver_webhook(&pool, &delivery_id).await;
    });
    Ok(ok(
        serde_json::json!({"id":wid,"url":url,"events":events.join(","),"secret":secret,
         "signature_header":"X-Nook-Signature-V2: sha256=<hex HMAC-SHA256(secret, \"{X-Nook-Timestamp}.{raw body}\")> (legacy X-Nook-Signature over raw body kept one release)",
         "note":"Secret save korun, abar dekhano hobe na. Test delivery pathano hocche; fail hole queue theke retry hobe."}),
    ))
}
async fn delete_webhook(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<J> {
    let (aid, _, _) = aff(&st.pool, &auth.user_id).await?;
    sqlx::query("DELETE FROM affiliate_webhooks WHERE id=? AND affiliate_id=?")
        .bind(&id)
        .bind(&aid)
        .execute(&st.pool)
        .await?;
    Ok(ok(serde_json::json!({"deleted":true})))
}
async fn list_webhook_deliveries(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<J> {
    let (aid, _, _) = aff(&st.pool, &auth.user_id).await?;
    let own: Option<String> =
        sqlx::query_scalar("SELECT id FROM affiliate_webhooks WHERE id=? AND affiliate_id=?")
            .bind(&id)
            .bind(&aid)
            .fetch_optional(&st.pool)
            .await?;
    if own.is_none() {
        return Err(ApiError::NotFound("webhook not found".into()));
    }
    let rows = sqlx::query(
        "SELECT id,event,status,attempts,response_status,last_error, \
                next_retry_at,delivered_at,created_at \
         FROM affiliate_webhook_deliveries WHERE webhook_id=? \
         ORDER BY created_at DESC LIMIT 100",
    )
    .bind(&id)
    .fetch_all(&st.pool)
    .await?;
    Ok(ok(serde_json::json!({"deliveries":rows_json(
        &rows,
        &["id","event","status","attempts","response_status","last_error",
          "next_retry_at","delivered_at","created_at"],
    )})))
}
async fn retry_webhook_delivery(
    State(st): State<AppState>,
    auth: AuthUser,
    Path((id, delivery_id)): Path<(String, String)>,
) -> Result<J> {
    check_rate("affiliate-webhook-retry", &auth.user_id, 10)?;
    let (aid, _, _) = aff_write(
        &st.pool,
        &auth.user_id,
        false,
        "retrying a webhook delivery",
    )
    .await?;
    // Own webhook + own delivery only; a delivery that already
    // landed is not re-sent. Attempts are NOT reset (that made
    // manual retry an unlimited egress loop): each manual retry
    // buys exactly one more attempt, up to a hard total ceiling.
    let done = sqlx::query(
        "UPDATE affiliate_webhook_deliveries \
         SET status='queued', next_retry_at=NULL \
         WHERE id=? AND status <> 'delivered' AND status <> 'sending' \
           AND attempts < ? \
           AND webhook_id IN (SELECT id FROM affiliate_webhooks \
                              WHERE id=? AND affiliate_id=? AND active=1)",
    )
    .bind(&delivery_id)
    .bind(WEBHOOK_MAX_TOTAL_ATTEMPTS)
    .bind(&id)
    .bind(&aid)
    .execute(&st.pool)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(
            "delivery not found, already delivered, or attempt ceiling reached".into(),
        ));
    }
    let pool = st.pool.clone();
    let kick = delivery_id.clone();
    tokio::spawn(async move {
        deliver_webhook(&pool, &kick).await;
    });
    Ok(ok(
        serde_json::json!({"delivery_id":delivery_id,"status":"queued",
         "note":"Retry queue te ache; delivery ekhoni try hobe."}),
    ))
}
async fn account_request(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    check_rate("affiliate-account-request", &auth.user_id, 5)?;
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
    let kind = s(&b, "kind").unwrap_or("export".into());
    if !matches!(kind.as_str(), "export" | "delete") {
        return Err(ApiError::BadRequest("kind export or delete".into()));
    }
    sqlx::query("INSERT INTO affiliate_account_requests(id,affiliate_id,kind) VALUES(?,?,?)")
        .bind(Uuid::new_v4().to_string())
        .bind(&id)
        .bind(&kind)
        .execute(&st.pool)
        .await?;
    Ok(ok(serde_json::json!({"kind":kind,"status":"pending"})))
}
async fn export_data(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    let (id, code, name) = aff(&st.pool, &auth.user_id).await?;
    Ok(ok(
        serde_json::json!({"affiliate":{"id":id,"code":code,"name":name},"statement":statement_data(&st.pool,&id).await?}),
    ))
}
async fn revoke_login(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<J> {
    let (aid, _, _) = aff(&st.pool, &auth.user_id).await?;
    sqlx::query("UPDATE affiliate_login_history SET revoked_at=datetime('now') WHERE id=? AND affiliate_id=?").bind(&id).bind(&aid).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"revoked":true})))
}
async fn partner_aff(pool: &SqlitePool, h: &HeaderMap, write: bool) -> Result<String> {
    let token = h
        .get(header::AUTHORIZATION)
        .and_then(|x| x.to_str().ok())
        .and_then(|x| x.strip_prefix("Bearer "))
        .ok_or_else(|| ApiError::Forbidden("partner token required".into()))?;
    check_rate(
        "affiliate-partner-api",
        &crate::routes::affiliate::partner_token_hash(token.trim()),
        120,
    )?;
    check_rate("affiliate-partner-api-global", "all", 1200)?;
    // Shared resolver: SHA-256 hash, 90-day expiry, affiliate
    // approved, user not suspended, last_used_at stamped.
    let (_token_id, affiliate_id, scope) =
        crate::routes::affiliate::resolve_partner_token(pool, token.trim()).await?;
    // P1 #10: read_only tokens cannot write (create links).
    if write && scope != "read_write" {
        return Err(ApiError::Forbidden(
            "this partner token is read_only; mint a read_write token to create links".into(),
        ));
    }
    Ok(affiliate_id)
}
async fn partner_products(
    State(st): State<AppState>,
    h: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<J> {
    let _ = partner_aff(&st.pool, &h, false).await?;
    let (per_page, offset) = page_params(&q);
    let (mut ps, products_total) = product_json(&st.pool, None, per_page, offset).await?;
    if q.get("hot").map(|x| x == "1").unwrap_or(false) {
        ps.truncate(10)
    }
    Ok(ok(serde_json::json!({"products":ps,"total":products_total,
            "per_page":per_page,"page":offset / per_page + 1})))
}
async fn partner_create_link(
    State(st): State<AppState>,
    h: HeaderMap,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let aid = partner_aff(&st.pool, &h, true).await?;
    let pid =
        s(&b, "product_id").ok_or_else(|| ApiError::BadRequest("product_id required".into()))?;
    Ok(ok(make_link(
        &st.pool,
        &aid,
        &pid,
        s(&b, "sub_id").as_deref(),
        None,
        None,
    )
    .await?))
}
async fn partner_orders(State(st): State<AppState>, h: HeaderMap) -> Result<J> {
    let aid = partner_aff(&st.pool, &h, false).await?;
    let rows=sqlx::query("SELECT order_id,order_total_taka,status,created_at FROM affiliate_conversions WHERE affiliate_id=? ORDER BY created_at DESC LIMIT 100").bind(&aid).fetch_all(&st.pool).await?;
    Ok(ok(
        serde_json::json!({"orders":rows_json(&rows,&["order_id","order_total_taka","status","created_at"])}),
    ))
}
fn admin(auth: &AuthUser) -> Result<()> {
    require_role(auth, &["admin"])
}
async fn admin_studio(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    admin(&auth)?;
    let timeline=sqlx::query("SELECT a.id,a.name,a.code,a.status,a.created_at,(SELECT status FROM affiliate_kyc WHERE affiliate_id=a.id) kyc_status,(SELECT COUNT(*) FROM affiliate_links WHERE affiliate_id=a.id) links,(SELECT COUNT(*) FROM affiliate_conversions WHERE affiliate_id=a.id) orders,(SELECT COUNT(*) FROM affiliate_support_tickets WHERE affiliate_id=a.id) tickets FROM affiliates a ORDER BY a.created_at DESC LIMIT 200").fetch_all(&st.pool).await?;
    let notes=sqlx::query("SELECT id,affiliate_id,note,tag,created_at FROM affiliate_admin_notes ORDER BY created_at DESC LIMIT 100").fetch_all(&st.pool).await?;
    let controls=sqlx::query("SELECT enabled,approval_mode,max_withdrawal_taka,terms_text FROM affiliate_program_controls WHERE id=1").fetch_one(&st.pool).await?;
    let campaigns=sqlx::query("SELECT id,name,status,budget_taka,eligibility,paused FROM affiliate_campaigns ORDER BY created_at DESC").fetch_all(&st.pool).await?;
    let cases=sqlx::query("SELECT id,affiliate_id,signal,status,assignee,note FROM affiliate_fraud_cases ORDER BY created_at DESC").fetch_all(&st.pool).await?;
    let disputes=sqlx::query("SELECT id,affiliate_id,order_id,reason,status,admin_reply FROM affiliate_disputes ORDER BY created_at DESC").fetch_all(&st.pool).await?;
    Ok(ok(
        serde_json::json!({"affiliate_timeline":rows_json(&timeline,&["id","name","code","status","created_at","kyc_status","links","orders","tickets"]),
  "notes":rows_json(&notes,&["id","affiliate_id","note","tag","created_at"]),
  "controls":{"enabled":controls.try_get::<i64,_>("enabled")?==1,"approval_mode":controls.try_get::<String,_>("approval_mode")?,
   "max_withdrawal_taka":controls.try_get::<Option<i64>,_>("max_withdrawal_taka")?,"terms_text":controls.try_get::<String,_>("terms_text")?},
  "campaigns":rows_json(&campaigns,&["id","name","status","budget_taka","eligibility","paused"]),
  "fraud_cases":rows_json(&cases,&["id","affiliate_id","signal","status","assignee","note"]),
  "disputes":rows_json(&disputes,&["id","affiliate_id","order_id","reason","status","admin_reply"])}),
    ))
}
/// Audit one admin studio mutation in BOTH trails, inside the
/// mutation's own transaction so the change and its audit rows
/// can never diverge (same convention as affiliate.rs admin
/// mutations): `admin_audit_log` (platform trail, no FKs) and
/// `affiliate_audit_logs` (affiliate trail; `affiliate_id` only
/// when a real affiliate row is the subject, else NULL).
/// `detail` carries before/after values, never secrets and never
/// free-text bodies (notes/replies/terms) — those live on their
/// own rows; the detail records that they changed.
#[allow(clippy::too_many_arguments)]
async fn studio_admin_audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    actor: &str,
    affiliate_id: Option<&str>,
    action: &str,
    target_type: &str,
    target_id: &str,
    before: Option<&str>,
    after: Option<&str>,
    reason: Option<&str>,
    detail: serde_json::Value,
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
    sqlx::query(
        "INSERT INTO affiliate_audit_logs \
            (id, actor_user_id, affiliate_id, action, entity, entity_id, detail) \
         VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(actor)
    .bind(affiliate_id)
    .bind(action)
    .bind(target_type)
    .bind(target_id)
    .bind(detail.to_string())
    .execute(&mut **tx)
    .await?;
    Ok(())
}
/// Optional boolean field: absent/null = not supplied (caller
/// preserves the current value — a missing `eligible`/`published`
/// must never silently default to true), a present non-boolean
/// is a 400 instead of being silently ignored.
fn opt_bool(b: &serde_json::Value, k: &str) -> Result<Option<bool>> {
    match b.get(k) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(v) => v
            .as_bool()
            .map(Some)
            .ok_or_else(|| ApiError::BadRequest(format!("{k} must be a boolean"))),
    }
}
/// Present-vs-absent string field for PATCH semantics:
/// `None` = absent (preserve), `Some(None)` = present
/// null/empty (clear), `Some(Some(s))` = set. A present
/// non-string is a 400.
fn patch_string(b: &serde_json::Value, k: &str) -> Result<Option<Option<String>>> {
    match b.get(k) {
        None => Ok(None),
        Some(serde_json::Value::Null) => Ok(Some(None)),
        Some(v) => match v.as_str() {
            Some(s) => {
                let s = s.trim().to_string();
                Ok(Some(if s.is_empty() { None } else { Some(s) }))
            }
            None => Err(ApiError::BadRequest(format!("{k} must be a string"))),
        },
    }
}
/// Optional enum field: absent/null = not supplied, a present
/// value must be one of `allowed` (a bogus status used to fall
/// through to the DB CHECK constraint and surface as a 500).
fn opt_enum(b: &serde_json::Value, k: &str, allowed: &[&str]) -> Result<Option<String>> {
    match b.get(k) {
        None | Some(serde_json::Value::Null) => Ok(None),
        Some(v) => match v.as_str().map(str::trim) {
            Some(s) if allowed.contains(&s) => Ok(Some(s.to_string())),
            _ => Err(ApiError::BadRequest(format!(
                "{k} must be one of: {}",
                allowed.join(", ")
            ))),
        },
    }
}
/// Marketing-material URL: rendered as an <a href> in the
/// affiliate studio, so only http(s) URLs with a real host or
/// root-relative paths are accepted — `javascript:`/`data:`/
/// protocol-relative `//host` links are refused at write time.
fn validate_material_url(url: &str) -> Result<()> {
    let bad = || ApiError::BadRequest("url must be an http(s) URL or a root-relative path".into());
    if url.len() > 2048
        || url
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
    {
        return Err(bad());
    }
    if let Some(rest) = url.strip_prefix('/') {
        // Single leading slash only; "//host" is protocol-relative.
        return if rest.starts_with('/') {
            Err(bad())
        } else {
            Ok(())
        };
    }
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"))
        .ok_or_else(bad)?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty()
        || authority.contains('@')
        || !authority
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']'))
    {
        return Err(bad());
    }
    Ok(())
}
/// Existence check inside the mutation tx: a note/KYC request/
/// fraud case for a nonexistent affiliate is a 404, not an FK
/// violation surfacing as a 500 (or a false `saved:true`).
async fn require_affiliate_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    affiliate_id: &str,
) -> Result<()> {
    let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliates WHERE id=?")
        .bind(affiliate_id)
        .fetch_one(&mut **tx)
        .await?;
    if n == 0 {
        return Err(ApiError::NotFound(format!(
            "affiliate {affiliate_id} not found"
        )));
    }
    Ok(())
}
async fn admin_eligibility(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let scope = opt_enum(&b, "scope", &["product", "category"])?
        .ok_or_else(|| ApiError::BadRequest("scope is required (product or category)".into()))?;
    let scope_id =
        s(&b, "scope_id").ok_or_else(|| ApiError::BadRequest("scope_id required".into()))?;
    let eligible_in = opt_bool(&b, "eligible")?;
    let note_patch = patch_string(&b, "note")?;
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    // The target must exist: an eligibility row for a typo'd id
    // blocks/allows nothing yet used to answer saved:true.
    let exists: i64 = if scope == "product" {
        sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE id=? AND deleted=0")
            .bind(&scope_id)
            .fetch_one(&mut *tx)
            .await?
    } else {
        sqlx::query_scalar(
            "SELECT (EXISTS(SELECT 1 FROM categories WHERE id=?)) \
                  + (EXISTS(SELECT 1 FROM products WHERE category=?))",
        )
        .bind(&scope_id)
        .bind(&scope_id)
        .fetch_one(&mut *tx)
        .await?
    };
    if exists == 0 {
        return Err(ApiError::NotFound(format!("{scope} {scope_id} not found")));
    }
    let before = sqlx::query(
        "SELECT eligible, note FROM affiliate_eligibility WHERE scope=? AND scope_id=?",
    )
    .bind(&scope)
    .bind(&scope_id)
    .fetch_optional(&mut *tx)
    .await?;
    let before_eligible: Option<bool> = match &before {
        Some(r) => Some(r.try_get::<i64, _>("eligible")? == 1),
        None => None,
    };
    // Missing `eligible` preserves the current value; on a new
    // row it is required — never default to true and silently
    // unblock a product/category.
    let eligible = match eligible_in {
        Some(v) => v,
        None => before_eligible.ok_or_else(|| {
            ApiError::BadRequest("eligible is required when creating an eligibility rule".into())
        })?,
    };
    let note: Option<String> = match note_patch {
        None => match &before {
            Some(r) => r.try_get("note")?,
            None => None,
        },
        Some(v) => v,
    };
    let done = sqlx::query("INSERT INTO affiliate_eligibility(scope,scope_id,eligible,note,updated_at) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(scope,scope_id) DO UPDATE SET eligible=excluded.eligible,note=excluded.note,updated_at=datetime('now')")
        .bind(&scope).bind(&scope_id)
        .bind(if eligible { 1 } else { 0 }).bind(&note)
        .execute(&mut *tx).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::Internal("eligibility update wrote no row".into()));
    }
    let label = |v: bool| if v { "eligible" } else { "ineligible" };
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        None,
        "affiliate_eligibility.updated",
        "affiliate_eligibility",
        &format!("{scope}:{scope_id}"),
        before_eligible.map(label),
        Some(label(eligible)),
        None,
        serde_json::json!({"scope":scope,"scope_id":scope_id,
            "eligible_before":before_eligible,"eligible":eligible,
            "note_present":note.is_some()}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true,"eligible":eligible})))
}
async fn admin_note(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let affiliate_id = s(&b, "affiliate_id")
        .ok_or_else(|| ApiError::BadRequest("affiliate_id required".into()))?;
    let note = s(&b, "note").ok_or_else(|| ApiError::BadRequest("note required".into()))?;
    let tag = s(&b, "tag");
    let id = Uuid::new_v4().to_string();
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    require_affiliate_tx(&mut tx, &affiliate_id).await?;
    sqlx::query("INSERT INTO affiliate_admin_notes(id,affiliate_id,admin_user_id,note,tag) VALUES(?,?,?,?,?)")
        .bind(&id).bind(&affiliate_id).bind(&auth.user_id)
        .bind(&note).bind(&tag).execute(&mut *tx).await?;
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        Some(&affiliate_id),
        "affiliate_note.created",
        "affiliate_admin_note",
        &id,
        None,
        None,
        None,
        serde_json::json!({"affiliate_id":affiliate_id,"tag":tag}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true,"id":id})))
}
async fn admin_adjustment(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let kind = opt_enum(&b, "kind", &["adjust", "freeze", "unfreeze"])?.ok_or_else(|| {
        ApiError::BadRequest("kind is required (adjust, freeze or unfreeze)".into())
    })?;
    let commission_id = s(&b, "commission_id")
        .ok_or_else(|| ApiError::BadRequest("commission_id required".into()))?;
    // A missing/non-integer amount must not coerce to 0: for
    // `freeze`, 0 means "freeze everything".
    let amount = match b.get("amount_taka") {
        None | Some(serde_json::Value::Null) if kind == "unfreeze" => 0,
        None | Some(serde_json::Value::Null) => {
            return Err(ApiError::BadRequest("amount_taka required".into()))
        }
        Some(v) => v
            .as_i64()
            .ok_or_else(|| ApiError::BadRequest("amount_taka must be an integer".into()))?,
    };
    let reason = s(&b, "reason").ok_or_else(|| ApiError::BadRequest("reason required".into()))?;
    // BEGIN IMMEDIATE: the existence/status/bounds recheck and
    // the insert are one serialised unit. Two concurrent
    // adjustments can no longer both pass the bounds check
    // against the same pre-adjustment effective amount, and a
    // commission paid/reversed/rejected in between is seen.
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    // The commission must exist (no orphan adjustments) and the
    // amount must stay inside the money it touches: an `adjust`
    // may not drive the effective commission below zero or above
    // 10x its snapshot (plus a flat ceiling), a `freeze` withholds
    // between 0 (= all) and the effective amount, `unfreeze`
    // carries no amount. Bounds are checked against the same
    // effective formula the balance reads use (snapshot + prior
    // signed adjustments).
    let row = sqlx::query(
        "SELECT c.affiliate_id, c.amount_taka, c.status, \
                COALESCE((SELECT SUM(adj.amount_taka) \
                            FROM affiliate_commission_adjustments adj \
                           WHERE adj.commission_id = c.id \
                             AND adj.kind = 'adjust'), 0) AS prior_adjust \
         FROM affiliate_commissions c WHERE c.id = ?",
    )
    .bind(&commission_id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("commission not found".into()))?;
    let affiliate_id: String = row.try_get("affiliate_id")?;
    let status: String = row.try_get("status")?;
    // Status-blind adjustments used to land on paid/reversed/
    // rejected commissions, where the effective-amount reads
    // ignore them (rejected/reversed) or the money already left
    // (paid) — a silent no-op or an unpayable clawback. Reject
    // with a clear error; only pending/approved can be adjusted.
    if !matches!(status.as_str(), "pending" | "approved") {
        return Err(ApiError::Conflict(format!(
            "commission is {status}; adjustments are only allowed while a \
             commission is pending or approved"
        )));
    }
    let snapshot: i64 = row.try_get("amount_taka")?;
    let prior: i64 = row.try_get("prior_adjust")?;
    let effective = snapshot + prior;
    const ADJUST_ABS_CEILING: i64 = 10_000_000;
    let valid = match kind.as_str() {
        "adjust" => {
            amount != 0
                && amount.abs() <= ADJUST_ABS_CEILING
                && effective + amount >= 0
                && effective + amount <= snapshot.saturating_mul(10).saturating_add(100_000)
        }
        "freeze" => (0..=effective.max(0)).contains(&amount),
        _ => amount == 0,
    };
    if !valid {
        return Err(ApiError::BadRequest(format!(
            "amount_taka {amount} is out of bounds for a {kind} on a commission \
             worth {effective} taka"
        )));
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO affiliate_commission_adjustments(id,commission_id,admin_user_id,kind,amount_taka,reason) VALUES(?,?,?,?,?,?)")
        .bind(&id).bind(&commission_id)
        .bind(&auth.user_id).bind(&kind).bind(amount)
        .bind(&reason).execute(&mut *tx).await?;
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        Some(&affiliate_id),
        "affiliate_commission_adjustment.created",
        "affiliate_commission_adjustment",
        &id,
        Some(&status),
        Some(&status),
        Some(&reason),
        serde_json::json!({"commission_id":commission_id,"kind":kind,
            "amount_taka":amount,"effective_before_taka":effective,
            "commission_status":status}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true,"id":id,"kind":kind,
        "effective_taka":effective + if kind == "adjust" { amount } else { 0 }})))
}
async fn admin_kyc_request(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let affiliate_id = s(&b, "affiliate_id")
        .ok_or_else(|| ApiError::BadRequest("affiliate_id required".into()))?;
    let document_kind = s(&b, "document_kind").unwrap_or("extra_document".into());
    let id = Uuid::new_v4().to_string();
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    require_affiliate_tx(&mut tx, &affiliate_id).await?;
    sqlx::query(
        "INSERT INTO affiliate_kyc_requests(id,affiliate_id,document_kind,note) VALUES(?,?,?,?)",
    )
    .bind(&id)
    .bind(&affiliate_id)
    .bind(&document_kind)
    .bind(s(&b, "note"))
    .execute(&mut *tx)
    .await?;
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        Some(&affiliate_id),
        "affiliate_kyc_request.created",
        "affiliate_kyc_request",
        &id,
        None,
        Some("requested"),
        None,
        serde_json::json!({"affiliate_id":affiliate_id,"document_kind":document_kind}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true,"id":id})))
}
async fn admin_material(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let title = s(&b, "title").ok_or_else(|| ApiError::BadRequest("title required".into()))?;
    let kind = s(&b, "kind").unwrap_or("banner".into());
    if kind.len() > 40
        || !kind
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'))
    {
        return Err(ApiError::BadRequest(
            "kind must be a short slug (letters, digits, - or _)".into(),
        ));
    }
    let url = s(&b, "url").ok_or_else(|| ApiError::BadRequest("url required".into()))?;
    validate_material_url(&url)?;
    let id = Uuid::new_v4().to_string();
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query("INSERT INTO affiliate_marketing_materials(id,title,kind,url) VALUES(?,?,?,?)")
        .bind(&id)
        .bind(&title)
        .bind(&kind)
        .bind(&url)
        .execute(&mut *tx)
        .await?;
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        None,
        "affiliate_marketing_material.created",
        "affiliate_marketing_material",
        &id,
        None,
        None,
        None,
        serde_json::json!({"title":title,"kind":kind,"url":url}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true,"id":id})))
}
async fn admin_controls(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let enabled_in = opt_bool(&b, "enabled")?;
    let approval_in = opt_enum(&b, "approval_mode", &["manual", "auto"])?;
    // Absent = preserve, null = clear the cap, integer >= 0 =
    // set. A non-integer used to coerce to NULL and silently
    // clear the withdrawal cap; a negative was clamped to 0.
    let max_patch: Option<Option<i64>> = match b.get("max_withdrawal_taka") {
        None => None,
        Some(serde_json::Value::Null) => Some(None),
        Some(v) => match v.as_i64() {
            Some(n) if n >= 0 => Some(Some(n)),
            _ => {
                return Err(ApiError::BadRequest(
                    "max_withdrawal_taka must be a non-negative integer or null".into(),
                ))
            }
        },
    };
    let terms_patch = patch_string(&b, "terms_text")?;
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let cur = sqlx::query(
        "SELECT enabled,approval_mode,max_withdrawal_taka,terms_text FROM affiliate_program_controls WHERE id=1",
    )
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("affiliate program controls not found".into()))?;
    let before_enabled = cur.try_get::<i64, _>("enabled")? == 1;
    let before_mode: String = cur.try_get("approval_mode")?;
    let before_max: Option<i64> = cur.try_get("max_withdrawal_taka")?;
    let enabled = enabled_in.unwrap_or(before_enabled);
    let approval_mode = approval_in.unwrap_or_else(|| before_mode.clone());
    let max_withdrawal = match max_patch {
        None => before_max,
        Some(v) => v,
    };
    let terms_text = match terms_patch {
        None => cur.try_get::<String, _>("terms_text")?,
        Some(v) => v.unwrap_or_default(),
    };
    let done = sqlx::query("UPDATE affiliate_program_controls SET enabled=?,approval_mode=?,max_withdrawal_taka=?,terms_text=?,updated_at=datetime('now') WHERE id=1")
        .bind(if enabled { 1 } else { 0 })
        .bind(&approval_mode)
        .bind(max_withdrawal)
        .bind(&terms_text)
        .execute(&mut *tx).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(
            "affiliate program controls not found".into(),
        ));
    }
    let label =
        |on: bool, mode: &str| format!("{}:{mode}", if on { "enabled" } else { "disabled" });
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        None,
        "affiliate_program_controls.updated",
        "affiliate_program_controls",
        "1",
        Some(&label(before_enabled, &before_mode)),
        Some(&label(enabled, &approval_mode)),
        None,
        serde_json::json!({"enabled_before":before_enabled,"enabled":enabled,
            "approval_mode_before":before_mode,"approval_mode":approval_mode,
            "max_withdrawal_taka_before":before_max,
            "max_withdrawal_taka":max_withdrawal,
            "terms_text_len":terms_text.len()}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_campaign_controls(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    // Absent = preserve, null = clear budget, integer >= 0 =
    // set (a negative budget used to be stored as-is).
    let budget_patch: Option<Option<i64>> = match b.get("budget_taka") {
        None => None,
        Some(serde_json::Value::Null) => Some(None),
        Some(v) => match v.as_i64() {
            Some(n) if n >= 0 => Some(Some(n)),
            _ => {
                return Err(ApiError::BadRequest(
                    "budget_taka must be a non-negative integer or null".into(),
                ))
            }
        },
    };
    let eligibility_patch = match patch_string(&b, "eligibility")? {
        None => None,
        Some(Some(v)) => Some(v),
        Some(None) => return Err(ApiError::BadRequest("eligibility must not be empty".into())),
    };
    let paused_in = opt_bool(&b, "paused")?;
    if budget_patch.is_none() && eligibility_patch.is_none() && paused_in.is_none() {
        return Err(ApiError::BadRequest(
            "no changes supplied (budget_taka, eligibility or paused)".into(),
        ));
    }
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let before = sqlx::query(
        "SELECT budget_taka,eligibility,paused,status FROM affiliate_campaigns WHERE id=?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("campaign {id} not found")))?;
    let before_budget: Option<i64> = before.try_get("budget_taka")?;
    let before_eligibility: String = before.try_get("eligibility")?;
    let before_paused = before.try_get::<i64, _>("paused")? == 1;
    let status: String = before.try_get("status")?;
    let budget = match budget_patch {
        None => before_budget,
        Some(v) => v,
    };
    let eligibility = eligibility_patch.unwrap_or_else(|| before_eligibility.clone());
    let paused = paused_in.unwrap_or(before_paused);
    let done = sqlx::query("UPDATE affiliate_campaigns SET budget_taka=?,eligibility=?,paused=?,updated_at=datetime('now') WHERE id=?")
        .bind(budget).bind(&eligibility)
        .bind(if paused { 1 } else { 0 }).bind(&id)
        .execute(&mut *tx).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("campaign {id} not found")));
    }
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        None,
        "affiliate_campaign_controls.updated",
        "affiliate_campaign",
        &id,
        Some(&status),
        Some(&status),
        None,
        serde_json::json!({"budget_taka_before":before_budget,"budget_taka":budget,
            "eligibility_before":before_eligibility,"eligibility":eligibility,
            "paused_before":before_paused,"paused":paused}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_fraud_case(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let affiliate_id = s(&b, "affiliate_id");
    let signal = s(&b, "signal").ok_or_else(|| ApiError::BadRequest("signal required".into()))?;
    let assignee = s(&b, "assignee");
    let id = Uuid::new_v4().to_string();
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(aid) = &affiliate_id {
        require_affiliate_tx(&mut tx, aid).await?;
    }
    sqlx::query(
        "INSERT INTO affiliate_fraud_cases(id,affiliate_id,signal,assignee,note) VALUES(?,?,?,?,?)",
    )
    .bind(&id)
    .bind(&affiliate_id)
    .bind(&signal)
    .bind(&assignee)
    .bind(s(&b, "note"))
    .execute(&mut *tx)
    .await?;
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        affiliate_id.as_deref(),
        "affiliate_fraud_case.created",
        "affiliate_fraud_case",
        &id,
        None,
        Some("open"),
        None,
        serde_json::json!({"affiliate_id":affiliate_id,"signal":signal,
            "assignee":assignee}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true,"id":id})))
}
async fn admin_fraud_case_patch(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let status_in = opt_enum(&b, "status", &["open", "reviewing", "resolved"])?;
    let assignee_patch = patch_string(&b, "assignee")?;
    let note_patch = patch_string(&b, "note")?;
    if status_in.is_none() && assignee_patch.is_none() && note_patch.is_none() {
        return Err(ApiError::BadRequest(
            "no changes supplied (status, assignee or note)".into(),
        ));
    }
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let before = sqlx::query(
        "SELECT affiliate_id,status,assignee,note FROM affiliate_fraud_cases WHERE id=?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("fraud case {id} not found")))?;
    let affiliate_id: Option<String> = before.try_get("affiliate_id")?;
    let before_status: String = before.try_get("status")?;
    let status = status_in.unwrap_or_else(|| before_status.clone());
    let assignee: Option<String> = match assignee_patch {
        None => before.try_get("assignee")?,
        Some(v) => v,
    };
    let note: Option<String> = match note_patch {
        None => before.try_get("note")?,
        Some(v) => v,
    };
    let done = sqlx::query("UPDATE affiliate_fraud_cases SET status=?,assignee=?,note=?,updated_at=datetime('now') WHERE id=?")
        .bind(&status).bind(&assignee).bind(&note).bind(&id)
        .execute(&mut *tx).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("fraud case {id} not found")));
    }
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        affiliate_id.as_deref(),
        "affiliate_fraud_case.updated",
        "affiliate_fraud_case",
        &id,
        Some(&before_status),
        Some(&status),
        None,
        serde_json::json!({"status_before":before_status,"status":status,
            "assignee":assignee,"note_present":note.is_some()}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_dispute(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let status_in = opt_enum(&b, "status", &["open", "answered", "closed"])?;
    let reply_patch = patch_string(&b, "admin_reply")?;
    if status_in.is_none() && reply_patch.is_none() {
        return Err(ApiError::BadRequest(
            "no changes supplied (status or admin_reply)".into(),
        ));
    }
    let mut tx = st.pool.begin_with("BEGIN IMMEDIATE").await?;
    let before =
        sqlx::query("SELECT affiliate_id,status,admin_reply FROM affiliate_disputes WHERE id=?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?
            .ok_or_else(|| ApiError::NotFound(format!("dispute {id} not found")))?;
    let affiliate_id: String = before.try_get("affiliate_id")?;
    let before_status: String = before.try_get("status")?;
    let status = status_in.unwrap_or_else(|| before_status.clone());
    let admin_reply: Option<String> = match reply_patch {
        None => before.try_get("admin_reply")?,
        Some(v) => v,
    };
    let done = sqlx::query("UPDATE affiliate_disputes SET status=?,admin_reply=?,updated_at=datetime('now') WHERE id=?")
        .bind(&status).bind(&admin_reply).bind(&id)
        .execute(&mut *tx).await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound(format!("dispute {id} not found")));
    }
    studio_admin_audit(
        &mut tx,
        &auth.user_id,
        Some(&affiliate_id),
        "affiliate_dispute.updated",
        "affiliate_dispute",
        &id,
        Some(&before_status),
        Some(&status),
        None,
        serde_json::json!({"status_before":before_status,"status":status,
            "admin_reply_present":admin_reply.is_some()}),
    )
    .await?;
    tx.commit().await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::connect_and_migrate;
    fn auth(u: &str, r: &str) -> AuthUser {
        AuthUser {
            user_id: u.into(),
            email: format!("{u}@t.test"),
            role: r.into(),
        }
    }
    #[tokio::test]
    async fn studio_flow() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("aff-studio-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pool = connect_and_migrate(&format!("sqlite://{}/t.db?mode=rwc", dir.display()))
            .await
            .unwrap();
        for (id, role) in [
            ("aff1", "buyer"),
            ("admin1", "admin"),
            ("seller1", "seller"),
        ] {
            sqlx::query(
                "INSERT INTO users(id,email,password_hash,name,role) VALUES(?,?,'x','T',?)",
            )
            .bind(id)
            .bind(format!("{id}@t.test"))
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("INSERT INTO user_email_verification(user_id,email,verified_at,method) VALUES(?,?,datetime('now'),'password')")
                .bind(id).bind(format!("{id}@t.test")).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO stores(id,owner_user_id,name,slug,status) VALUES('st1','seller1','Shop','shop','active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories(id,name) VALUES('beauty','Beauty')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO products(id,store_id,category,name,price,original,rating,sold,stock,status) VALUES('p1','st1','beauty','Cream',1000,1200,4.5,100,10,'active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO affiliates(id,user_id,name,email,channel,code,status) VALUES('a1','aff1','Rahim','aff1@t.test','x','NK-AF-ABC123','approved')").execute(&pool).await.unwrap();
        let st = AppState {
            pool: pool.clone(),
            jwt_secret: "test".into(),
        };
        let bulk = bulk_links(
            State(st.clone()),
            auth("aff1", "buyer"),
            Json(BulkBody {
                product_ids: vec!["p1".into()],
                sub_id: Some("fb-post-1".into()),
                folder: None,
                tag: None,
            }),
        )
        .await
        .unwrap()
        .0;
        assert!(
            serde_json::to_value(bulk).unwrap()["data"]["links"][0]["path"]
                .as_str()
                .unwrap()
                .starts_with("/s/")
        );
        let shop = studio(State(st.clone()), auth("aff1", "buyer"))
            .await
            .unwrap()
            .0;
        let v = serde_json::to_value(shop).unwrap();
        assert_eq!(v["data"]["sub_id_report"][0]["sub_id"], "fb-post-1");
        assert!(v["data"]["storefront"]["path"]
            .as_str()
            .unwrap()
            .starts_with("/shop/"));
        let pubshop = public_shop(
            State(st.clone()),
            Path(v["data"]["storefront"]["slug"].as_str().unwrap().into()),
        )
        .await
        .unwrap()
        .0;
        assert!(serde_json::to_value(pubshop).unwrap()["data"]["products"].is_array());
        // Empty auto-created shop stays out of the sitemap list
        // until it has a product (QA 2026-12-15).
        let shops = public_shops(State(st.clone())).await.unwrap().0;
        assert_eq!(
            serde_json::to_value(shops).unwrap()["data"]["shops"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        sqlx::query(
            "INSERT INTO affiliate_saved_products(affiliate_id,product_id) VALUES('a1','p1')",
        )
        .execute(&st.pool)
        .await
        .unwrap();
        let shops = public_shops(State(st.clone())).await.unwrap().0;
        let shops_v = serde_json::to_value(shops).unwrap();
        assert_eq!(shops_v["data"]["shops"].as_array().unwrap().len(), 1);
        assert!(shops_v["data"]["shops"][0]["slug"]
            .as_str()
            .unwrap()
            .starts_with("rahim"));
        let _ = admin_controls(
            State(st.clone()),
            auth("admin1", "admin"),
            Json(serde_json::json!({"enabled":true,"approval_mode":"manual"})),
        )
        .await
        .unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn webhook_signature_and_ssrf_guard() {
        // Known HMAC-SHA256 vector.
        assert_eq!(
            webhook_signature("key", "The quick brown fox jumps over the lazy dog"),
            "f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8"
        );
        assert_eq!(webhook_backoff_secs(1), 60);
        assert_eq!(webhook_backoff_secs(4), 480);
        for bad in [
            "http://hooks.example.com/x",
            "https://localhost/x",
            "https://sub.localhost/x",
            "https://127.0.0.1/x",
            "https://10.0.0.5/x",
            "https://192.168.1.1/x",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/x",
            "https://[fd00::1]/x",
            "https://user:pass@hooks.example.com/x",
            "https://intranet/x",
            "https://printer.local/x",
            "not a url",
            "https://hooks.example.com:8443/x",
            "https://localhost./x",
        ] {
            assert!(validate_webhook_url(bad).is_err(), "accepted {bad}");
        }
        assert_eq!(
            validate_webhook_url("https://hooks.example.com/nook").unwrap(),
            "hooks.example.com"
        );
        assert!(validate_webhook_url("https://8.8.8.8/x").is_ok());
    }

    #[tokio::test]
    async fn webhook_delivery_retry_lifecycle_and_secret_once() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("aff-wh-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pool = connect_and_migrate(&format!("sqlite://{}/t.db?mode=rwc", dir.display()))
            .await
            .unwrap();
        for (id, role) in [("aff1", "buyer"), ("aff2", "buyer"), ("seller1", "seller")] {
            sqlx::query(
                "INSERT INTO users(id,email,password_hash,name,role) VALUES(?,?,'x','T',?)",
            )
            .bind(id)
            .bind(format!("{id}@t.test"))
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("INSERT INTO user_email_verification(user_id,email,verified_at,method) VALUES(?,?,datetime('now'),'password')")
                .bind(id).bind(format!("{id}@t.test")).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO stores(id,owner_user_id,name,slug,status) VALUES('st1','seller1','Shop','shop','active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories(id,name) VALUES('beauty','Beauty')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO products(id,store_id,category,name,price,original,rating,sold,stock,status) VALUES('p1','st1','beauty','Cream',1000,1200,4.5,100,10,'active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO affiliates(id,user_id,name,email,channel,code,status) VALUES('a1','aff1','Rahim','aff1@t.test','x','NK-AF-ABC123','approved'),('a2','aff2','Karim','aff2@t.test','x','NK-AF-DEF456','approved')").execute(&pool).await.unwrap();
        let st = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };

        // Program off blocks studio link creation too.
        sqlx::query("UPDATE affiliate_program_controls SET enabled=0 WHERE id=1")
            .execute(&pool)
            .await
            .unwrap();
        let err = bulk_links(
            State(st.clone()),
            auth("aff1", "buyer"),
            Json(BulkBody {
                product_ids: vec!["p1".into()],
                sub_id: None,
                folder: None,
                tag: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        sqlx::query("UPDATE affiliate_program_controls SET enabled=1 WHERE id=1")
            .execute(&pool)
            .await
            .unwrap();

        // SSRF URLs refused at creation.
        let err = create_webhook(
            State(st.clone()),
            auth("aff1", "buyer"),
            Json(serde_json::json!({"url":"https://127.0.0.1/hook"})),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));

        // Secret returned once at creation; list never carries it.
        let created = create_webhook(
            State(st.clone()),
            auth("aff1", "buyer"),
            Json(serde_json::json!({"url":"https://hooks.example.invalid/nook","events":"order,bogus"})),
        )
        .await
        .unwrap()
        .0;
        let created = serde_json::to_value(created).unwrap();
        let secret = created["data"]["secret"].as_str().unwrap().to_string();
        assert!(secret.len() >= 32);
        assert_eq!(created["data"]["events"], "order");
        let wid = created["data"]["id"].as_str().unwrap().to_string();
        let listed = list_webhooks(State(st.clone()), auth("aff1", "buyer"))
            .await
            .unwrap()
            .0;
        let listed = serde_json::to_value(listed).unwrap();
        assert!(
            !listed.to_string().contains(&secret),
            "secret leaked in list"
        );
        assert!(listed["data"]["webhooks"][0].get("secret").is_none());

        // Delivery failure: point the row at a private address
        // directly in DB (creation would refuse it) so the attempt
        // fails deterministically without any network.
        sqlx::query("UPDATE affiliate_webhooks SET url='https://127.0.0.1/hook' WHERE id=?")
            .bind(&wid)
            .execute(&pool)
            .await
            .unwrap();
        // Wait out the creation-time test kick (its DNS failure is
        // recorded), then reset the row for a deterministic attempt.
        for _ in 0..100 {
            let (status, attempts): (String, i64) = sqlx::query_as(
                "SELECT status, attempts FROM affiliate_webhook_deliveries WHERE webhook_id=?",
            )
            .bind(&wid)
            .fetch_one(&pool)
            .await
            .unwrap();
            if status != "sending" && attempts > 0 {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        sqlx::query(
            "UPDATE affiliate_webhook_deliveries SET status='queued', attempts=0, \
             next_retry_at=NULL, last_error=NULL WHERE webhook_id=?",
        )
        .bind(&wid)
        .execute(&pool)
        .await
        .unwrap();
        let delivery_id: String =
            sqlx::query_scalar("SELECT id FROM affiliate_webhook_deliveries WHERE webhook_id=?")
                .bind(&wid)
                .fetch_one(&pool)
                .await
                .unwrap();
        deliver_webhook(&pool, &delivery_id).await;
        let (status, attempts, last_error, next_retry): (
            String,
            i64,
            Option<String>,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT status, attempts, last_error, next_retry_at \
             FROM affiliate_webhook_deliveries WHERE id=?",
        )
        .bind(&delivery_id)
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(status, "queued", "queued fallback after failure");
        assert_eq!(attempts, 1);
        assert!(last_error.unwrap().contains("private"));
        assert!(next_retry.is_some(), "backoff scheduled");

        // Exhausted attempts -> failed; manual retry re-queues
        // (attempts NOT reset: one more try, hard ceiling);
        // another affiliate cannot retry it.
        sqlx::query(
            "UPDATE affiliate_webhook_deliveries SET status='queued', attempts=4, \
             next_retry_at=NULL WHERE id=?",
        )
        .bind(&delivery_id)
        .execute(&pool)
        .await
        .unwrap();
        deliver_webhook(&pool, &delivery_id).await;
        let status: String =
            sqlx::query_scalar("SELECT status FROM affiliate_webhook_deliveries WHERE id=?")
                .bind(&delivery_id)
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(status, "failed");
        let err = retry_webhook_delivery(
            State(st.clone()),
            auth("aff2", "buyer"),
            Path((wid.clone(), delivery_id.clone())),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let retried = retry_webhook_delivery(
            State(st.clone()),
            auth("aff1", "buyer"),
            Path((wid.clone(), delivery_id.clone())),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(
            serde_json::to_value(retried).unwrap()["data"]["status"],
            "queued"
        );
        // Deliveries list is own-only and secret-free.
        let deliveries =
            list_webhook_deliveries(State(st.clone()), auth("aff1", "buyer"), Path(wid.clone()))
                .await
                .unwrap()
                .0;
        let deliveries = serde_json::to_value(deliveries).unwrap();
        assert_eq!(
            deliveries["data"]["deliveries"].as_array().unwrap().len(),
            1
        );
        assert!(!deliveries.to_string().contains(&secret));
        let err = list_webhook_deliveries(State(st.clone()), auth("aff2", "buyer"), Path(wid))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[tokio::test]
    async fn status_gates_webhook_caps_and_adjustment_bounds() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("aff-sw-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pool = connect_and_migrate(&format!("sqlite://{}/t.db?mode=rwc", dir.display()))
            .await
            .unwrap();
        for (id, role) in [
            ("sw1", "buyer"),
            ("sw2", "buyer"),
            ("sw3", "buyer"),
            ("swadm", "admin"),
            ("swsell", "seller"),
        ] {
            sqlx::query(
                "INSERT INTO users(id,email,password_hash,name,role) VALUES(?,?,'x','T',?)",
            )
            .bind(id)
            .bind(format!("{id}@t.test"))
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("INSERT INTO user_email_verification(user_id,email,verified_at,method) VALUES(?,?,datetime('now'),'password')")
                .bind(id).bind(format!("{id}@t.test")).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO stores(id,owner_user_id,name,slug,status) VALUES('swst','swsell','Shop','swshop','active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories(id,name) VALUES('beauty','Beauty')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO products(id,store_id,category,name,price,original,rating,sold,stock,status) VALUES('swp1','swst','beauty','Cream',1000,1200,4.5,100,10,'active')").execute(&pool).await.unwrap();
        // sw1 pending, sw2 suspended, sw3 approved.
        sqlx::query("INSERT INTO affiliates(id,user_id,name,email,channel,code,status) VALUES('swa1','sw1','P','sw1@t.test','x','NK-AF-SW1111','pending'),('swa2','sw2','S','sw2@t.test','x','NK-AF-SW2222','suspended'),('swa3','sw3','A','sw3@t.test','x','NK-AF-SW3333','approved')").execute(&pool).await.unwrap();
        let st = AppState {
            pool: pool.clone(),
            jwt_secret: "test-secret".into(),
        };

        // Pending: links yes, everything else write-shaped no.
        bulk_links(
            State(st.clone()),
            auth("sw1", "buyer"),
            Json(BulkBody {
                product_ids: vec!["swp1".into()],
                sub_id: None,
                folder: None,
                tag: None,
            }),
        )
        .await
        .unwrap();
        assert!(put_storefront(
            State(st.clone()),
            auth("sw1", "buyer"),
            Json(serde_json::json!({"title": "x"})),
        )
        .await
        .is_err());
        assert!(create_collection(
            State(st.clone()),
            auth("sw1", "buyer"),
            Json(serde_json::json!({"name": "c"})),
        )
        .await
        .is_err());
        assert!(create_webhook(
            State(st.clone()),
            auth("sw1", "buyer"),
            Json(serde_json::json!({"url": "https://hooks.example.com/x"})),
        )
        .await
        .is_err());

        // Suspended: read own studio, no writes at all.
        studio(State(st.clone()), auth("sw2", "buyer"))
            .await
            .unwrap();
        assert!(bulk_links(
            State(st.clone()),
            auth("sw2", "buyer"),
            Json(BulkBody {
                product_ids: vec!["swp1".into()],
                sub_id: None,
                folder: None,
                tag: None,
            }),
        )
        .await
        .is_err());
        assert!(create_dispute(
            State(st.clone()),
            auth("sw2", "buyer"),
            Json(serde_json::json!({"reason": "x"})),
        )
        .await
        .is_err());
        assert!(put_prefs(
            State(st.clone()),
            auth("sw2", "buyer"),
            Json(serde_json::json!({"dark_mode": true})),
        )
        .await
        .is_err());
        // Enqueue for a suspended affiliate fires nothing even if
        // a hook row is still marked active.
        sqlx::query("INSERT INTO affiliate_webhooks(id,affiliate_id,url,events,secret,active) VALUES('swwh2','swa2','https://hooks.example.com/x','order','s',1)").execute(&pool).await.unwrap();
        enqueue_webhook_event(
            &pool,
            "swa2",
            "order",
            serde_json::json!({"event": "order"}),
        )
        .await;
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_webhook_deliveries")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 0);

        // Approved: non-443 port refused; 5-hook cap enforced.
        assert!(create_webhook(
            State(st.clone()),
            auth("sw3", "buyer"),
            Json(serde_json::json!({"url": "https://hooks.example.com:8443/x"})),
        )
        .await
        .is_err());
        for i in 0..5 {
            sqlx::query("INSERT INTO affiliate_webhooks(id,affiliate_id,url,events,secret,active) VALUES(?,?,?,?,?,1)")
                .bind(format!("swwh3-{i}"))
                .bind("swa3")
                .bind("https://hooks.example.com/x")
                .bind("order")
                .bind("s")
                .execute(&pool)
                .await
                .unwrap();
        }
        let err = create_webhook(
            State(st.clone()),
            auth("sw3", "buyer"),
            Json(serde_json::json!({"url": "https://hooks.example.com/y"})),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // Oversize payload is dropped at enqueue.
        enqueue_webhook_event(
            &pool,
            "swa3",
            "order",
            serde_json::json!({"blob": "x".repeat(WEBHOOK_MAX_PAYLOAD_BYTES + 1)}),
        )
        .await;
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM affiliate_webhook_deliveries")
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(n, 0);

        // Adjustment validation: existence + amount bounds.
        sqlx::query(
            "INSERT INTO affiliate_commissions (id, affiliate_id, order_ref, product_name, amount_taka, status) \
             VALUES ('swcom', 'swa3', 'NK-1', 'Cream', 100, 'approved')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let adj = |body: serde_json::Value| {
            let st = st.clone();
            async move { admin_adjustment(State(st), auth("swadm", "admin"), Json(body)).await }
        };
        assert!(matches!(
            adj(serde_json::json!({"commission_id": "nope", "kind": "adjust", "amount_taka": -10, "reason": "r"}))
                .await
                .unwrap_err(),
            ApiError::NotFound(_)
        ));
        assert!(adj(serde_json::json!({"commission_id": "swcom", "kind": "adjust", "amount_taka": -101, "reason": "r"}))
            .await
            .is_err());
        adj(serde_json::json!({"commission_id": "swcom", "kind": "adjust", "amount_taka": -40, "reason": "r"}))
            .await
            .unwrap();
        // Effective is now 60: freezing 61 is out of bounds.
        assert!(adj(serde_json::json!({"commission_id": "swcom", "kind": "freeze", "amount_taka": 61, "reason": "r"}))
            .await
            .is_err());
        adj(serde_json::json!({"commission_id": "swcom", "kind": "freeze", "amount_taka": 60, "reason": "r"}))
            .await
            .unwrap();
        assert!(adj(serde_json::json!({"commission_id": "swcom", "kind": "unfreeze", "amount_taka": 5, "reason": "r"}))
            .await
            .is_err());
        adj(serde_json::json!({"commission_id": "swcom", "kind": "unfreeze", "amount_taka": 0, "reason": "r"}))
            .await
            .unwrap();
        let _ = std::fs::remove_dir_all(dir);
    }
    /// FIX-WAVE-2: every admin studio mutation is audited in
    /// both trails, missing targets are 404 (not saved:true),
    /// status/scope/kind enums and field types are validated,
    /// missing eligible/published never default to true,
    /// material URLs are scheme-checked, and adjustments are
    /// status-gated + serialised.
    #[tokio::test]
    async fn admin_studio_mutations_audited_validated_no_false_success() {
        let dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("aff-adm-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let pool = connect_and_migrate(&format!("sqlite://{}/t.db?mode=rwc", dir.display()))
            .await
            .unwrap();
        for (id, role) in [
            ("adm-aff", "buyer"),
            ("adm-admin", "admin"),
            ("adm-seller", "seller"),
        ] {
            sqlx::query(
                "INSERT INTO users(id,email,password_hash,name,role) VALUES(?,?,'x','T',?)",
            )
            .bind(id)
            .bind(format!("{id}@t.test"))
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
            sqlx::query("INSERT INTO user_email_verification(user_id,email,verified_at,method) VALUES(?,?,datetime('now'),'password')")
                .bind(id).bind(format!("{id}@t.test")).execute(&pool).await.unwrap();
        }
        sqlx::query("INSERT INTO stores(id,owner_user_id,name,slug,status) VALUES('adm-st','adm-seller','Shop','admshop','active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT OR IGNORE INTO categories(id,name) VALUES('beauty','Beauty')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO products(id,store_id,category,name,price,original,rating,sold,stock,status) VALUES('adm-p1','adm-st','beauty','Cream',1000,1200,4.5,100,10,'active')").execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO affiliates(id,user_id,name,email,channel,code,status) VALUES('adm-a1','adm-aff','Rahim','adm-aff@t.test','x','NK-AF-ADM111','approved')").execute(&pool).await.unwrap();
        sqlx::query(
            "INSERT INTO affiliate_campaigns(id,name,status) VALUES('adm-camp','Eid','active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query("INSERT INTO affiliate_disputes(id,affiliate_id,reason) VALUES('adm-disp','adm-a1','missing commission')")
            .execute(&pool)
            .await
            .unwrap();
        for (cid, status) in [
            ("adm-com-pending", "pending"),
            ("adm-com-paid", "paid"),
            ("adm-com-reversed", "reversed"),
            ("adm-com-rejected", "rejected"),
            ("adm-com-race", "approved"),
        ] {
            sqlx::query(
                "INSERT INTO affiliate_commissions(id,affiliate_id,order_ref,product_name,amount_taka,status) VALUES(?,'adm-a1','NK-1','Cream',100,?)",
            )
            .bind(cid)
            .bind(status)
            .execute(&pool)
            .await
            .unwrap();
        }
        let st = AppState {
            pool: pool.clone(),
            jwt_secret: "test".into(),
        };
        let adm = || auth("adm-admin", "admin");

        // Eligibility: missing eligible on create = 400 (no
        // default-true), bad scope = 400, unknown target = 404.
        assert!(matches!(
            admin_eligibility(
                State(st.clone()),
                adm(),
                Json(serde_json::json!({"scope":"product","scope_id":"adm-p1"}))
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        assert!(matches!(
            admin_eligibility(
                State(st.clone()),
                adm(),
                Json(serde_json::json!({"scope":"seller","scope_id":"adm-p1","eligible":false}))
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        assert!(matches!(
            admin_eligibility(
                State(st.clone()),
                adm(),
                Json(serde_json::json!({"scope":"product","scope_id":"nope","eligible":false}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        admin_eligibility(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"scope":"product","scope_id":"adm-p1","eligible":false})),
        )
        .await
        .unwrap();
        // Note-only update preserves eligible=false.
        admin_eligibility(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"scope":"product","scope_id":"adm-p1","note":"blocked"})),
        )
        .await
        .unwrap();
        let eligible: i64 = sqlx::query_scalar(
            "SELECT eligible FROM affiliate_eligibility WHERE scope='product' AND scope_id='adm-p1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(eligible, 0, "missing eligible must not flip back to true");

        // Storefront: unpublish, then a title-only PUT stays
        // unpublished; a non-boolean published is a 400.
        put_storefront(
            State(st.clone()),
            auth("adm-aff", "buyer"),
            Json(serde_json::json!({"title":"Rahim Shop","published":false})),
        )
        .await
        .unwrap();
        put_storefront(
            State(st.clone()),
            auth("adm-aff", "buyer"),
            Json(serde_json::json!({"title":"Rahim Shop 2"})),
        )
        .await
        .unwrap();
        let published: i64 = sqlx::query_scalar(
            "SELECT published FROM affiliate_storefronts WHERE affiliate_id='adm-a1'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(published, 0, "missing published must not re-publish");
        assert!(put_storefront(
            State(st.clone()),
            auth("adm-aff", "buyer"),
            Json(serde_json::json!({"published":"yes"})),
        )
        .await
        .is_err());

        // Note / KYC request / fraud case: unknown affiliate
        // is 404, not an FK 500 or saved:true.
        assert!(matches!(
            admin_note(
                State(st.clone()),
                adm(),
                Json(serde_json::json!({"affiliate_id":"nope","note":"x"}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        admin_note(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"affiliate_id":"adm-a1","note":"watch","tag":"vip"})),
        )
        .await
        .unwrap();
        assert!(matches!(
            admin_kyc_request(
                State(st.clone()),
                adm(),
                Json(serde_json::json!({"affiliate_id":"nope"}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        admin_kyc_request(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"affiliate_id":"adm-a1","document_kind":"nid"})),
        )
        .await
        .unwrap();
        assert!(matches!(
            admin_fraud_case(
                State(st.clone()),
                adm(),
                Json(serde_json::json!({"affiliate_id":"nope","signal":"wash"}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        let fraud = admin_fraud_case(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"affiliate_id":"adm-a1","signal":"wash"})),
        )
        .await
        .unwrap()
        .0;
        let fraud_id = serde_json::to_value(fraud).unwrap()["data"]["id"]
            .as_str()
            .unwrap()
            .to_string();

        // Material URL scheme validation.
        for bad_url in [
            "javascript:alert(1)",
            "data:text/html;base64,x",
            "//evil.example/x",
            "ftp://example.com/x",
            "https://",
            "https://user:pass@example.com/x",
        ] {
            assert!(
                matches!(
                    admin_material(
                        State(st.clone()),
                        adm(),
                        Json(serde_json::json!({"title":"t","url":bad_url}))
                    )
                    .await
                    .unwrap_err(),
                    ApiError::BadRequest(_)
                ),
                "accepted {bad_url}"
            );
        }
        admin_material(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"title":"Banner","url":"https://example.com/b.png"})),
        )
        .await
        .unwrap();
        admin_material(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"title":"Internal","url":"/assets/b.png"})),
        )
        .await
        .unwrap();

        // Controls: bad types/enums are 400 and change nothing;
        // a non-integer max must not clear the cap.
        admin_controls(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"enabled":true,"approval_mode":"manual","max_withdrawal_taka":5000})),
        )
        .await
        .unwrap();
        for bad in [
            serde_json::json!({"enabled":"yes"}),
            serde_json::json!({"approval_mode":"sometimes"}),
            serde_json::json!({"max_withdrawal_taka":"abc"}),
            serde_json::json!({"max_withdrawal_taka":-1}),
        ] {
            assert!(admin_controls(State(st.clone()), adm(), Json(bad))
                .await
                .is_err());
        }
        let max_w: Option<i64> = sqlx::query_scalar(
            "SELECT max_withdrawal_taka FROM affiliate_program_controls WHERE id=1",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(max_w, Some(5000));

        // Campaign PATCH: unknown id 404, empty patch 400,
        // negative budget 400, valid pause works.
        assert!(matches!(
            admin_campaign_controls(
                State(st.clone()),
                adm(),
                Path("nope".into()),
                Json(serde_json::json!({"paused":true}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        assert!(admin_campaign_controls(
            State(st.clone()),
            adm(),
            Path("adm-camp".into()),
            Json(serde_json::json!({})),
        )
        .await
        .is_err());
        assert!(admin_campaign_controls(
            State(st.clone()),
            adm(),
            Path("adm-camp".into()),
            Json(serde_json::json!({"budget_taka":-5})),
        )
        .await
        .is_err());
        admin_campaign_controls(
            State(st.clone()),
            adm(),
            Path("adm-camp".into()),
            Json(serde_json::json!({"paused":true,"budget_taka":10000})),
        )
        .await
        .unwrap();

        // Fraud/dispute PATCH: unknown id 404, bogus status
        // 400 (not a DB CHECK 500), valid transitions work.
        assert!(matches!(
            admin_fraud_case_patch(
                State(st.clone()),
                adm(),
                Path("nope".into()),
                Json(serde_json::json!({"status":"resolved"}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        assert!(matches!(
            admin_fraud_case_patch(
                State(st.clone()),
                adm(),
                Path(fraud_id.clone()),
                Json(serde_json::json!({"status":"bogus"}))
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        admin_fraud_case_patch(
            State(st.clone()),
            adm(),
            Path(fraud_id),
            Json(serde_json::json!({"status":"resolved"})),
        )
        .await
        .unwrap();
        assert!(matches!(
            admin_dispute(
                State(st.clone()),
                adm(),
                Path("nope".into()),
                Json(serde_json::json!({"status":"closed"}))
            )
            .await
            .unwrap_err(),
            ApiError::NotFound(_)
        ));
        assert!(matches!(
            admin_dispute(
                State(st.clone()),
                adm(),
                Path("adm-disp".into()),
                Json(serde_json::json!({"status":"bogus"}))
            )
            .await
            .unwrap_err(),
            ApiError::BadRequest(_)
        ));
        admin_dispute(
            State(st.clone()),
            adm(),
            Path("adm-disp".into()),
            Json(serde_json::json!({"status":"answered","admin_reply":"checked"})),
        )
        .await
        .unwrap();

        // Adjustment status gate: paid/reversed/rejected are
        // rejected with a clear conflict, for every kind;
        // freeze without an amount is a 400 (0 = freeze all).
        for cid in ["adm-com-paid", "adm-com-reversed", "adm-com-rejected"] {
            for kind in ["adjust", "freeze", "unfreeze"] {
                let err = admin_adjustment(
                    State(st.clone()),
                    adm(),
                    Json(serde_json::json!({"commission_id":cid,"kind":kind,"amount_taka":if kind=="unfreeze"{0}else{-10},"reason":"r"})),
                )
                .await
                .unwrap_err();
                assert!(
                    matches!(err, ApiError::Conflict(_)),
                    "{cid} {kind}: {err:?}"
                );
            }
        }
        assert!(admin_adjustment(
            State(st.clone()),
            adm(),
            Json(
                serde_json::json!({"commission_id":"adm-com-pending","kind":"freeze","reason":"r"})
            ),
        )
        .await
        .is_err());
        admin_adjustment(
            State(st.clone()),
            adm(),
            Json(serde_json::json!({"commission_id":"adm-com-pending","kind":"adjust","amount_taka":-10,"reason":"r"})),
        )
        .await
        .unwrap();
        let orphan: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_commission_adjustments WHERE commission_id IN ('adm-com-paid','adm-com-reversed','adm-com-rejected')",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(orphan, 0);

        // Adjustment race: two concurrent -60 adjustments on a
        // 100-taka commission — exactly one lands.
        let (r1, r2) = tokio::join!(
            admin_adjustment(
                State(st.clone()),
                adm(),
                Json(
                    serde_json::json!({"commission_id":"adm-com-race","kind":"adjust","amount_taka":-60,"reason":"race"})
                ),
            ),
            admin_adjustment(
                State(st.clone()),
                adm(),
                Json(
                    serde_json::json!({"commission_id":"adm-com-race","kind":"adjust","amount_taka":-60,"reason":"race"})
                ),
            )
        );
        assert_eq!(
            [r1.is_ok(), r2.is_ok()].iter().filter(|x| **x).count(),
            1,
            "exactly one racing adjustment may land"
        );
        let race_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM affiliate_commission_adjustments WHERE commission_id='adm-com-race'",
        )
        .fetch_one(&pool)
        .await
        .unwrap();
        assert_eq!(race_rows, 1);

        // Audit: every admin studio mutation above wrote both
        // trails, attributed to the admin actor.
        let actions: Vec<String> = sqlx::query_scalar(
            "SELECT action FROM admin_audit_log WHERE actor_user_id='adm-admin'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        for expected in [
            "affiliate_eligibility.updated",
            "affiliate_note.created",
            "affiliate_kyc_request.created",
            "affiliate_marketing_material.created",
            "affiliate_program_controls.updated",
            "affiliate_campaign_controls.updated",
            "affiliate_fraud_case.created",
            "affiliate_fraud_case.updated",
            "affiliate_dispute.updated",
            "affiliate_commission_adjustment.created",
        ] {
            assert!(
                actions.iter().any(|a| a == expected),
                "missing {expected} in {actions:?}"
            );
        }
        let aff_actions: Vec<String> = sqlx::query_scalar(
            "SELECT action FROM affiliate_audit_logs WHERE actor_user_id='adm-admin'",
        )
        .fetch_all(&pool)
        .await
        .unwrap();
        assert_eq!(
            aff_actions.len(),
            actions.len(),
            "both audit trails must carry every mutation"
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
