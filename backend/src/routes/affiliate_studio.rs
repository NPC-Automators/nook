//! Affiliate studio (2026-12-15): storefront/showcase, one-click
//! product link, sub-ID, bulk links, link health, saved/compare,
//! opportunity score, creative builder data, disputes, prefs,
//! goals, statements, academy, safety, partner API + webhooks,
//! and admin controls. Additive; nothing removed. Creative builder
//! is affiliate-driven: affiliate selects product, design is auto.
use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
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
async fn product_json(pool: &SqlitePool, ids: Option<&[String]>) -> Result<Vec<serde_json::Value>> {
    let rows=sqlx::query("SELECT p.id,p.name,p.price,p.original,p.discount,p.rating,p.sold,p.stock,p.category,p.image_path,st.name store_name,(SELECT rate_percent FROM affiliate_commission_rules WHERE status='active' AND ((scope='product' AND scope_id=p.id) OR (scope='category' AND scope_id=p.category) OR (scope='seller' AND scope_id=p.store_id) OR scope='global') ORDER BY CASE scope WHEN 'product' THEN 0 WHEN 'category' THEN 1 WHEN 'seller' THEN 2 ELSE 3 END LIMIT 1) rate_percent FROM products p JOIN stores st ON st.id=p.store_id WHERE p.deleted=0 AND p.status='active' AND NOT EXISTS(SELECT 1 FROM affiliate_eligibility e WHERE e.eligible=0 AND ((e.scope='product' AND e.scope_id=p.id) OR (e.scope='category' AND e.scope_id=p.category))) ORDER BY p.sold DESC,p.rating DESC LIMIT 200").fetch_all(pool).await?;
    let mut out = vec![];
    for r in rows {
        let id: String = r.try_get("id")?;
        if let Some(ids) = ids {
            if !ids.contains(&id) {
                continue;
            }
        }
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
    Ok(out)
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
    let base = slugify(name);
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
    let _=sqlx::query("INSERT INTO affiliate_login_history(id,affiliate_id) SELECT ?,? WHERE NOT EXISTS(SELECT 1 FROM affiliate_login_history WHERE affiliate_id=? AND seen_at>=datetime('now','-1 day') AND revoked_at IS NULL)").bind(Uuid::new_v4().to_string()).bind(&id).bind(&id).execute(pool).await;
    let shop = ensure_storefront(pool, &id, &code, &name).await?;
    let cols=sqlx::query("SELECT c.id,c.name,c.sort_order,(SELECT GROUP_CONCAT(product_id) FROM (SELECT product_id FROM affiliate_collection_items WHERE collection_id=c.id ORDER BY pinned DESC,sort_order)) product_ids FROM affiliate_collections c WHERE affiliate_id=? ORDER BY sort_order,created_at").bind(&id).fetch_all(pool).await?;
    let saved: Vec<String> =
        sqlx::query_scalar("SELECT product_id FROM affiliate_saved_products WHERE affiliate_id=?")
            .bind(&id)
            .fetch_all(pool)
            .await?;
    let recent:Vec<String>=sqlx::query_scalar("SELECT product_id FROM affiliate_recent_products WHERE affiliate_id=? ORDER BY viewed_at DESC LIMIT 20").bind(&id).fetch_all(pool).await?;
    let products = product_json(pool, None).await?;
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
    let sub=sqlx::query("WITH subs AS (SELECT DISTINCT COALESCE(NULLIF(sub_id,''),'no-sub-id') AS sub_id FROM affiliate_links WHERE affiliate_id=?) SELECT s.sub_id, (SELECT COUNT(*) FROM affiliate_clicks c JOIN affiliate_links l ON l.id=c.link_id WHERE l.affiliate_id=? AND COALESCE(NULLIF(l.sub_id,''),'no-sub-id')=s.sub_id AND c.is_valid=1) clicks, (SELECT COUNT(*) FROM affiliate_conversions cv JOIN affiliate_links l ON l.id=cv.link_id WHERE l.affiliate_id=? AND COALESCE(NULLIF(l.sub_id,''),'no-sub-id')=s.sub_id) orders, (SELECT COALESCE(SUM(cv.order_total_taka),0) FROM affiliate_conversions cv JOIN affiliate_links l ON l.id=cv.link_id WHERE l.affiliate_id=? AND COALESCE(NULLIF(l.sub_id,''),'no-sub-id')=s.sub_id) sales FROM subs s ORDER BY clicks DESC").bind(&id).bind(&id).bind(&id).bind(&id).fetch_all(pool).await?;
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
    let month:i64=sqlx::query_scalar("SELECT COALESCE(SUM(amount_taka),0) FROM affiliate_commissions WHERE affiliate_id=? AND status IN('pending','approved','paid') AND created_at>=datetime('now','start of month')").bind(&id).fetch_one(pool).await?;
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
  "api_guide":"Partner API: Bearer token diye /partner/products, /partner/links, /partner/orders. Webhook order/commission event queue kore."})))
}
async fn put_storefront(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let (id, code, name) = aff(&st.pool, &auth.user_id).await?;
    let cur = ensure_storefront(&st.pool, &id, &code, &name).await?;
    let slug = slugify(&s(&b, "slug").unwrap_or(cur["slug"].as_str().unwrap().into()));
    if slug.len() < 3 {
        return Err(ApiError::BadRequest("slug too short".into()));
    }
    if slug.len() > 80 {
        return Err(ApiError::BadRequest("slug too long (max 80)".into()));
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
    let cover_url = s(&b, "cover_url").filter(|u| {
        u.len() <= 500
            && !u.starts_with("//")
            && (u.starts_with("https://") || u.starts_with("http://") || u.starts_with('/'))
    });
    sqlx::query("INSERT INTO affiliate_storefronts(affiliate_id,slug,title,bio,cover_url,published,updated_at) VALUES(?,?,?,?,?,?,datetime('now')) ON CONFLICT(affiliate_id) DO UPDATE SET slug=excluded.slug,title=excluded.title,bio=excluded.bio,cover_url=excluded.cover_url,published=excluded.published,updated_at=datetime('now')")
 .bind(&id).bind(&slug).bind(&title).bind(&bio)
 .bind(&cover_url).bind(if b.get("published").and_then(|x|x.as_bool()).unwrap_or(true){1}else{0}).execute(&st.pool).await
 .map_err(|e|if e.to_string().contains("UNIQUE"){ApiError::Conflict("slug already used".into())}else{e.into()})?;
    Ok(ok(
        serde_json::json!({"slug":slug,"path":format!("/shop/{slug}")}),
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
    let mut products = product_json(&st.pool, Some(&ids)).await?;
    for prod in &mut products {
        if let Some(obj) = prod.as_object_mut() {
            obj.remove("rate_percent");
            obj.remove("commission_taka");
            obj.remove("rate_is_demo");
            obj.remove("opportunity_score");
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
        "SELECT slug,title,updated_at FROM affiliate_storefronts s WHERE published=1 \
         AND (EXISTS (SELECT 1 FROM affiliate_collections c JOIN affiliate_collection_items i ON i.collection_id=c.id WHERE c.affiliate_id=s.affiliate_id) \
              OR EXISTS (SELECT 1 FROM affiliate_saved_products sp WHERE sp.affiliate_id=s.affiliate_id)) \
         ORDER BY updated_at DESC LIMIT 1000",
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let mut ps = product_json(&st.pool, None).await?;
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
        serde_json::json!({"products":ps,"suggestions":suggestions,"compare":compared}),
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
    let p = sqlx::query(
        "SELECT price,stock FROM products WHERE id=? AND deleted=0 AND status='active'",
    )
    .bind(pid)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound(format!("product {pid} not found")))?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
                l["product_id"].as_str().unwrap_or(""),
                l["path"].as_str().unwrap_or("")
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
    let (aid, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (aid, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let rows=sqlx::query("SELECT id,order_ref,product_name,amount_taka,status,created_at FROM affiliate_commissions WHERE affiliate_id=? ORDER BY created_at DESC LIMIT 500").bind(id).fetch_all(pool).await?;
    let total:i64=sqlx::query_scalar("SELECT COALESCE(SUM(amount_taka),0) FROM affiliate_commissions WHERE affiliate_id=? AND status IN('pending','approved','paid')").bind(id).fetch_one(pool).await?;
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
    fn csv_cell(v: &str) -> String {
        let v = v.replace(['\r', '\n'], " ");
        let v = if v.starts_with(['=', '+', '-', '@', '\t']) {
            format!("'{v}")
        } else {
            v
        };
        format!("\"{}\"", v.replace('"', "\"\""))
    }
    let mut csv = "id,order_ref,product,amount_taka,status,created_at\n".to_string();
    for r in d["rows"].as_array().unwrap() {
        csv += &format!(
            "{},{},{},{},{},{}\n",
            csv_cell(r["id"].as_str().unwrap_or("")),
            csv_cell(r["order_ref"].as_str().unwrap_or("")),
            csv_cell(r["product_name"].as_str().unwrap_or("")),
            r["amount_taka"],
            csv_cell(r["status"].as_str().unwrap_or("")),
            csv_cell(r["created_at"].as_str().unwrap_or(""))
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
async fn list_webhooks(State(st): State<AppState>, auth: AuthUser) -> Result<J> {
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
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
    let (id, _, _) = aff(&st.pool, &auth.user_id).await?;
    let url = s(&b, "url").ok_or_else(|| ApiError::BadRequest("url required".into()))?;
    if !url.starts_with("https://") {
        return Err(ApiError::BadRequest("webhook url must be https".into()));
    }
    let wid = Uuid::new_v4().to_string();
    let secret = Uuid::new_v4().simple().to_string();
    sqlx::query(
        "INSERT INTO affiliate_webhooks(id,affiliate_id,url,events,secret) VALUES(?,?,?,?,?)",
    )
    .bind(&wid)
    .bind(&id)
    .bind(&url)
    .bind(s(&b, "events").unwrap_or("order,commission".into()))
    .bind(&secret)
    .execute(&st.pool)
    .await?;
    sqlx::query(
        "INSERT INTO affiliate_webhook_deliveries(id,webhook_id,event,payload) VALUES(?,?,?,?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(&wid)
    .bind("test")
    .bind("{\"event\":\"test\"}")
    .execute(&st.pool)
    .await?;
    Ok(ok(
        serde_json::json!({"id":wid,"secret":secret,"note":"Secret save korun, abar dekhano hobe na. Delivery queue te ache."}),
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
async fn account_request(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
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
async fn partner_aff(pool: &SqlitePool, h: &HeaderMap) -> Result<String> {
    let token = h
        .get(header::AUTHORIZATION)
        .and_then(|x| x.to_str().ok())
        .and_then(|x| x.strip_prefix("Bearer "))
        .ok_or_else(|| ApiError::Forbidden("partner token required".into()))?;
    let hash = crate::routes::affiliate::visitor_hash(token.trim());
    sqlx::query_scalar(
        "SELECT affiliate_id FROM affiliate_api_tokens WHERE token_hash=? AND revoked_at IS NULL",
    )
    .bind(hash)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::Forbidden("invalid partner token".into()))
}
async fn partner_products(
    State(st): State<AppState>,
    h: HeaderMap,
    Query(q): Query<HashMap<String, String>>,
) -> Result<J> {
    let _ = partner_aff(&st.pool, &h).await?;
    let mut ps = product_json(&st.pool, None).await?;
    if q.get("hot").map(|x| x == "1").unwrap_or(false) {
        ps.truncate(10)
    }
    Ok(ok(serde_json::json!({"products":ps})))
}
async fn partner_create_link(
    State(st): State<AppState>,
    h: HeaderMap,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    let aid = partner_aff(&st.pool, &h).await?;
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
    let aid = partner_aff(&st.pool, &h).await?;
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
async fn admin_eligibility(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query("INSERT INTO affiliate_eligibility(scope,scope_id,eligible,note,updated_at) VALUES(?,?,?,?,datetime('now')) ON CONFLICT(scope,scope_id) DO UPDATE SET eligible=excluded.eligible,note=excluded.note,updated_at=datetime('now')")
 .bind(s(&b,"scope").unwrap_or("product".into())).bind(s(&b,"scope_id").ok_or_else(||ApiError::BadRequest("scope_id required".into()))?)
 .bind(if b.get("eligible").and_then(|x|x.as_bool()).unwrap_or(true){1}else{0}).bind(s(&b,"note")).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_note(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query("INSERT INTO affiliate_admin_notes(id,affiliate_id,admin_user_id,note,tag) VALUES(?,?,?,?,?)")
 .bind(Uuid::new_v4().to_string()).bind(s(&b,"affiliate_id").ok_or_else(||ApiError::BadRequest("affiliate_id required".into()))?)
 .bind(&auth.user_id).bind(s(&b,"note").ok_or_else(||ApiError::BadRequest("note required".into()))?).bind(s(&b,"tag")).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_adjustment(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let kind = s(&b, "kind").unwrap_or("adjust".into());
    if !matches!(kind.as_str(), "adjust" | "freeze" | "unfreeze") {
        return Err(ApiError::BadRequest("bad kind".into()));
    }
    sqlx::query("INSERT INTO affiliate_commission_adjustments(id,commission_id,admin_user_id,kind,amount_taka,reason) VALUES(?,?,?,?,?,?)")
 .bind(Uuid::new_v4().to_string()).bind(s(&b,"commission_id").ok_or_else(||ApiError::BadRequest("commission_id required".into()))?)
 .bind(&auth.user_id).bind(&kind).bind(b.get("amount_taka").and_then(|x|x.as_i64()).unwrap_or(0))
 .bind(s(&b,"reason").ok_or_else(||ApiError::BadRequest("reason required".into()))?).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true,"kind":kind})))
}
async fn admin_kyc_request(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query(
        "INSERT INTO affiliate_kyc_requests(id,affiliate_id,document_kind,note) VALUES(?,?,?,?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(
        s(&b, "affiliate_id")
            .ok_or_else(|| ApiError::BadRequest("affiliate_id required".into()))?,
    )
    .bind(s(&b, "document_kind").unwrap_or("extra_document".into()))
    .bind(s(&b, "note"))
    .execute(&st.pool)
    .await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_material(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query("INSERT INTO affiliate_marketing_materials(id,title,kind,url) VALUES(?,?,?,?)")
        .bind(Uuid::new_v4().to_string())
        .bind(s(&b, "title").ok_or_else(|| ApiError::BadRequest("title required".into()))?)
        .bind(s(&b, "kind").unwrap_or("banner".into()))
        .bind(s(&b, "url").ok_or_else(|| ApiError::BadRequest("url required".into()))?)
        .execute(&st.pool)
        .await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_controls(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let cur = sqlx::query(
        "SELECT enabled,approval_mode,max_withdrawal_taka,terms_text FROM affiliate_program_controls WHERE id=1",
    )
    .fetch_one(&st.pool)
    .await?;
    let approval_mode = s(&b, "approval_mode").unwrap_or_else(|| {
        cur.try_get::<String, _>("approval_mode")
            .unwrap_or("manual".into())
    });
    if !matches!(approval_mode.as_str(), "manual" | "auto") {
        return Err(ApiError::BadRequest(
            "approval_mode must be manual or auto".into(),
        ));
    }
    sqlx::query("UPDATE affiliate_program_controls SET enabled=?,approval_mode=?,max_withdrawal_taka=?,terms_text=?,updated_at=datetime('now') WHERE id=1")
 .bind(match b.get("enabled").and_then(|x|x.as_bool()){Some(v)=>if v{1}else{0},None=>cur.try_get::<i64,_>("enabled").unwrap_or(1)})
 .bind(&approval_mode)
 .bind(match b.get("max_withdrawal_taka"){Some(v)=>v.as_i64().map(|n|n.max(0)),None=>cur.try_get::<Option<i64>,_>("max_withdrawal_taka").unwrap_or(None)})
 .bind(s(&b,"terms_text").unwrap_or_else(||cur.try_get::<String,_>("terms_text").unwrap_or_default())).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_campaign_controls(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query("UPDATE affiliate_campaigns SET budget_taka=COALESCE(?,budget_taka),eligibility=COALESCE(?,eligibility),paused=COALESCE(?,paused),updated_at=datetime('now') WHERE id=?")
 .bind(b.get("budget_taka").and_then(|x|x.as_i64())).bind(s(&b,"eligibility"))
 .bind(b.get("paused").and_then(|x|x.as_bool()).map(|x|if x{1}else{0})).bind(&id).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_fraud_case(
    State(st): State<AppState>,
    auth: AuthUser,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO affiliate_fraud_cases(id,affiliate_id,signal,assignee,note) VALUES(?,?,?,?,?)",
    )
    .bind(&id)
    .bind(s(&b, "affiliate_id"))
    .bind(s(&b, "signal").ok_or_else(|| ApiError::BadRequest("signal required".into()))?)
    .bind(s(&b, "assignee"))
    .bind(s(&b, "note"))
    .execute(&st.pool)
    .await?;
    Ok(ok(serde_json::json!({"id":id})))
}
async fn admin_fraud_case_patch(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query("UPDATE affiliate_fraud_cases SET status=COALESCE(?,status),assignee=COALESCE(?,assignee),note=COALESCE(?,note),updated_at=datetime('now') WHERE id=?")
 .bind(s(&b,"status")).bind(s(&b,"assignee")).bind(s(&b,"note")).bind(&id).execute(&st.pool).await?;
    Ok(ok(serde_json::json!({"saved":true})))
}
async fn admin_dispute(
    State(st): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<serde_json::Value>,
) -> Result<J> {
    admin(&auth)?;
    sqlx::query("UPDATE affiliate_disputes SET status=COALESCE(?,status),admin_reply=COALESCE(?,admin_reply),updated_at=datetime('now') WHERE id=?")
 .bind(s(&b,"status")).bind(s(&b,"admin_reply")).bind(&id).execute(&st.pool).await?;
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
}
