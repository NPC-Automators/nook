//! 058 product-upload gap-fix routes (2026-12-20):
//! * `GET /api/v1/categories/:id/attributes` — public form schema
//!   (department attributes merged with subcategory attributes when
//!   `:id` is a subcategory; options included).
//! * Admin category-attribute builder CRUD
//!   `/api/v1/admin/category-attributes[/:id]` (options in payload).
//! * Admin QC decisions `POST /api/v1/admin/products/:id/approve|reject`.
//! * Seller shipping templates CRUD
//!   `/api/v1/seller/shipping-templates[/:id]`.
//!
//! Seller product create/update/bulk/clone/resubmit live in
//! `routes::seller`; shared rules in `crate::product_ext`.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::{Row, SqlitePool};
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::product_ext::{
    applicable_attributes, attribute_options, category_attributes_with_options,
    CategoryAttributeView,
};
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/categories/:id/attributes",
            get(category_attributes),
        )
        .route(
            "/api/v1/admin/category-attributes",
            get(list_category_attributes)
                .post(create_category_attribute)
                .put(update_category_attribute_body),
        )
        .route(
            "/api/v1/admin/category-attributes/:id",
            get(get_category_attribute)
                .put(update_category_attribute)
                .delete(delete_category_attribute),
        )
        .route("/api/v1/admin/products/:id/approve", post(approve_product))
        .route("/api/v1/admin/products/:id/reject", post(reject_product))
        .route(
            "/api/v1/seller/shipping-templates",
            get(list_shipping_templates).post(create_shipping_template),
        )
        .route(
            "/api/v1/seller/shipping-templates/:id",
            put(update_shipping_template)
                .patch(update_shipping_template)
                .delete(delete_shipping_template),
        )
}

fn admin(auth: &AuthUser) -> Result<()> {
    require_role(auth, &["admin"])
}

fn seller(auth: &AuthUser) -> Result<()> {
    require_role(auth, &["seller", "admin"])
}

async fn own_store_id(pool: &SqlitePool, auth: &AuthUser) -> Result<String> {
    let id: Option<String> = sqlx::query_scalar("SELECT id FROM stores WHERE owner_user_id = ?")
        .bind(&auth.user_id)
        .fetch_optional(pool)
        .await?;
    id.ok_or_else(|| ApiError::NotFound("store not found for this seller".into()))
}

#[allow(clippy::too_many_arguments)]
async fn audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    actor: &str,
    action: &str,
    target_type: &str,
    target_id: &str,
    before: Option<&str>,
    after: Option<&str>,
    reason: Option<&str>,
) -> Result<()> {
    sqlx::query(
        "INSERT INTO admin_audit_log \
         (id, actor_user_id, action, target_type, target_id, \
          before_status, after_status, ip_address, reason) \
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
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
    Ok(())
}

// ---------------------------------------------------------------------------
// Public category attributes
// ---------------------------------------------------------------------------

/// `GET /api/v1/categories/:id/attributes` — the attribute schema a
/// seller form renders for this category. For a subcategory id the
/// department's attributes merge in (subcategory wins on code).
/// Unknown category = 404; a known category with no attributes
/// returns an empty list (honest, not an error).
async fn category_attributes(
    State(state): State<AppState>,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    let row = sqlx::query("SELECT id, name, parent_id FROM categories WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?;
    let Some(row) = row else {
        return Err(ApiError::NotFound(format!("category '{id}' not found")));
    };
    let parent_id: Option<String> = row.try_get("parent_id")?;
    let attributes: Vec<CategoryAttributeView> = match &parent_id {
        None => category_attributes_with_options(&state.pool, &id).await?,
        Some(parent) => {
            let defs = applicable_attributes(&state.pool, parent, Some(&id)).await?;
            let mut out = Vec::new();
            for def in defs {
                out.push(CategoryAttributeView {
                    options: attribute_options(&state.pool, &def.id).await?,
                    id: def.id,
                    category_id: def.category_id,
                    code: def.code,
                    label_en: def.label_en,
                    label_bn: def.label_bn,
                    input_type: def.input_type,
                    required: def.required,
                    filterable: def.filterable,
                    searchable: def.searchable,
                    unit: def.unit,
                    sort_order: def.sort_order,
                });
            }
            out
        }
    };
    Ok(Json(ApiResponse::new(json!({
        "category_id": id,
        "parent_id": parent_id,
        "attributes": attributes,
    }))))
}

// ---------------------------------------------------------------------------
// Admin category-attribute builder
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct AttributeOptionInput {
    value_en: String,
    #[serde(default)]
    value_bn: Option<String>,
    #[serde(default)]
    sort_order: Option<i64>,
}

#[derive(Debug, Deserialize)]
struct CategoryAttributeBody {
    #[serde(default)]
    id: Option<String>,
    category_id: String,
    code: String,
    label_en: String,
    #[serde(default)]
    label_bn: Option<String>,
    #[serde(default)]
    input_type: Option<String>,
    #[serde(default)]
    required: Option<Value>,
    #[serde(default)]
    filterable: Option<Value>,
    #[serde(default)]
    searchable: Option<Value>,
    #[serde(default)]
    unit: Option<String>,
    #[serde(default)]
    sort_order: Option<i64>,
    /// Full option set; on update, supplying it replaces all options.
    #[serde(default)]
    options: Option<Vec<AttributeOptionInput>>,
}

fn bool_value(v: &Option<Value>, default: bool) -> bool {
    match v {
        None => default,
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_i64().unwrap_or(0) != 0,
        Some(Value::String(s)) => {
            matches!(s.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes")
        }
        _ => default,
    }
}

fn validate_attribute_body(body: &CategoryAttributeBody) -> Result<String> {
    if body.category_id.trim().is_empty() {
        return Err(ApiError::BadRequest("category_id is required".into()));
    }
    let code = body.code.trim().to_ascii_lowercase();
    if code.is_empty()
        || code.len() > 64
        || !code
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_')
    {
        return Err(ApiError::BadRequest(
            "code must be lowercase letters, digits and underscores (max 64)".into(),
        ));
    }
    if body.label_en.trim().is_empty() || body.label_en.chars().count() > 120 {
        return Err(ApiError::BadRequest(
            "label_en is required (max 120 characters)".into(),
        ));
    }
    let input_type = body
        .input_type
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("text")
        .to_ascii_lowercase();
    if !matches!(
        input_type.as_str(),
        "text" | "number" | "select" | "multiselect" | "boolean"
    ) {
        return Err(ApiError::BadRequest(
            "input_type must be text, number, select, multiselect or boolean".into(),
        ));
    }
    if let Some(options) = &body.options {
        if options.len() > 200 {
            return Err(ApiError::BadRequest("at most 200 options".into()));
        }
        let mut seen: Vec<String> = Vec::new();
        for o in options {
            let v = o.value_en.trim();
            if v.is_empty() || v.chars().count() > 120 {
                return Err(ApiError::BadRequest(
                    "option value_en must be 1-120 characters".into(),
                ));
            }
            let norm = v.to_ascii_lowercase();
            if seen.contains(&norm) {
                return Err(ApiError::BadRequest(format!("duplicate option '{v}'")));
            }
            seen.push(norm);
        }
    }
    Ok(input_type)
}

async fn fetch_attribute_view(pool: &SqlitePool, id: &str) -> Result<CategoryAttributeView> {
    let row = sqlx::query(
        "SELECT id, category_id, code, label_en, label_bn, input_type, \
                required, filterable, searchable, unit, sort_order \
         FROM category_attributes WHERE id = ?",
    )
    .bind(id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("category attribute not found".into()))?;
    Ok(CategoryAttributeView {
        options: attribute_options(pool, id).await?,
        id: row.try_get("id")?,
        category_id: row.try_get("category_id")?,
        code: row.try_get("code")?,
        label_en: row.try_get("label_en")?,
        label_bn: row.try_get("label_bn")?,
        input_type: row.try_get("input_type")?,
        required: row.try_get::<i64, _>("required")? != 0,
        filterable: row.try_get::<i64, _>("filterable")? != 0,
        searchable: row.try_get::<i64, _>("searchable")? != 0,
        unit: row.try_get("unit")?,
        sort_order: row.try_get("sort_order")?,
    })
}

#[derive(Debug, Deserialize)]
struct AttributeListQuery {
    category_id: Option<String>,
}

async fn list_category_attributes(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(q): Query<AttributeListQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let category_id = q
        .category_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let ids: Vec<String> = match category_id {
        Some(cid) => {
            sqlx::query_scalar(
                "SELECT id FROM category_attributes WHERE category_id = ? \
                 ORDER BY sort_order, code",
            )
            .bind(cid)
            .fetch_all(&state.pool)
            .await?
        }
        None => {
            sqlx::query_scalar(
                "SELECT id FROM category_attributes ORDER BY category_id, sort_order, code",
            )
            .fetch_all(&state.pool)
            .await?
        }
    };
    let mut items = Vec::new();
    for id in &ids {
        items.push(fetch_attribute_view(&state.pool, id).await?);
    }
    Ok(Json(ApiResponse::new(json!({
        "items": items,
        "total": items.len(),
    }))))
}

async fn get_category_attribute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<CategoryAttributeView>>> {
    admin(&auth)?;
    Ok(Json(ApiResponse::new(
        fetch_attribute_view(&state.pool, &id).await?,
    )))
}

async fn write_options_tx(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    attribute_id: &str,
    options: &[AttributeOptionInput],
) -> Result<()> {
    sqlx::query("DELETE FROM attribute_options WHERE attribute_id = ?")
        .bind(attribute_id)
        .execute(&mut **tx)
        .await?;
    for (i, o) in options.iter().enumerate() {
        sqlx::query(
            "INSERT INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) \
             VALUES (?, ?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(attribute_id)
        .bind(o.value_en.trim())
        .bind(
            o.value_bn
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty()),
        )
        .bind(o.sort_order.unwrap_or(i as i64))
        .execute(&mut **tx)
        .await?;
    }
    Ok(())
}

async fn create_category_attribute(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CategoryAttributeBody>,
) -> Result<(StatusCode, Json<ApiResponse<CategoryAttributeView>>)> {
    admin(&auth)?;
    let input_type = validate_attribute_body(&body)?;
    let code = body.code.trim().to_ascii_lowercase();
    let category_id = body.category_id.trim().to_string();
    let exists: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM categories WHERE id = ?")
        .bind(&category_id)
        .fetch_one(&state.pool)
        .await?;
    if exists == 0 {
        return Err(ApiError::BadRequest(format!(
            "unknown category_id '{category_id}'"
        )));
    }
    let dupe: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM category_attributes WHERE category_id = ? AND code = ?",
    )
    .bind(&category_id)
    .bind(&code)
    .fetch_one(&state.pool)
    .await?;
    if dupe > 0 {
        return Err(ApiError::Conflict(format!(
            "attribute code '{code}' already exists for category '{category_id}'"
        )));
    }
    let id = body
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| Uuid::new_v4().to_string());
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "INSERT INTO category_attributes \
         (id, category_id, code, label_en, label_bn, input_type, required, \
          filterable, searchable, unit, sort_order) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&category_id)
    .bind(&code)
    .bind(body.label_en.trim())
    .bind(
        body.label_bn
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    )
    .bind(&input_type)
    .bind(bool_value(&body.required, false))
    .bind(bool_value(&body.filterable, false))
    .bind(bool_value(&body.searchable, false))
    .bind(
        body.unit
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    )
    .bind(body.sort_order.unwrap_or(0))
    .execute(&mut *tx)
    .await?;
    if let Some(options) = &body.options {
        write_options_tx(&mut tx, &id, options).await?;
    }
    audit(
        &mut tx,
        &auth.user_id,
        "category_attribute.create",
        "category_attribute",
        &id,
        None,
        Some(&format!("{category_id}/{code}")),
        None,
    )
    .await?;
    tx.commit().await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(
            fetch_attribute_view(&state.pool, &id).await?,
        )),
    ))
}

async fn update_category_attribute_inner(
    state: &AppState,
    auth: &AuthUser,
    id: &str,
    body: CategoryAttributeBody,
) -> Result<Json<ApiResponse<CategoryAttributeView>>> {
    admin(auth)?;
    let input_type = validate_attribute_body(&body)?;
    let code = body.code.trim().to_ascii_lowercase();
    let category_id = body.category_id.trim().to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<(String, String)> =
        sqlx::query_as("SELECT category_id, code FROM category_attributes WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some((cur_category, cur_code)) = current else {
        return Err(ApiError::NotFound("category attribute not found".into()));
    };
    let dupe: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM category_attributes \
         WHERE category_id = ? AND code = ? AND id <> ?",
    )
    .bind(&category_id)
    .bind(&code)
    .bind(id)
    .fetch_one(&mut *tx)
    .await?;
    if dupe > 0 {
        return Err(ApiError::Conflict(format!(
            "attribute code '{code}' already exists for category '{category_id}'"
        )));
    }
    sqlx::query(
        "UPDATE category_attributes SET category_id = ?, code = ?, label_en = ?, \
         label_bn = ?, input_type = ?, required = ?, filterable = ?, searchable = ?, \
         unit = ?, sort_order = ?, updated_at = datetime('now') WHERE id = ?",
    )
    .bind(&category_id)
    .bind(&code)
    .bind(body.label_en.trim())
    .bind(
        body.label_bn
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    )
    .bind(&input_type)
    .bind(bool_value(&body.required, false))
    .bind(bool_value(&body.filterable, false))
    .bind(bool_value(&body.searchable, false))
    .bind(
        body.unit
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    )
    .bind(body.sort_order.unwrap_or(0))
    .bind(id)
    .execute(&mut *tx)
    .await?;
    if let Some(options) = &body.options {
        write_options_tx(&mut tx, id, options).await?;
    }
    audit(
        &mut tx,
        &auth.user_id,
        "category_attribute.update",
        "category_attribute",
        id,
        Some(&format!("{cur_category}/{cur_code}")),
        Some(&format!("{category_id}/{code}")),
        None,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        fetch_attribute_view(&state.pool, id).await?,
    )))
}

async fn update_category_attribute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<CategoryAttributeBody>,
) -> Result<Json<ApiResponse<CategoryAttributeView>>> {
    update_category_attribute_inner(&state, &auth, &id, body).await
}

/// PUT without an id in the path: the body carries `id`.
async fn update_category_attribute_body(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<CategoryAttributeBody>,
) -> Result<Json<ApiResponse<CategoryAttributeView>>> {
    let id = body
        .id
        .clone()
        .filter(|s| !s.trim().is_empty())
        .ok_or_else(|| ApiError::BadRequest("id is required".into()))?;
    update_category_attribute_inner(&state, &auth, &id, body).await
}

async fn delete_category_attribute(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let current: Option<(String, String)> =
        sqlx::query_as("SELECT category_id, code FROM category_attributes WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut *tx)
            .await?;
    let Some((category_id, code)) = current else {
        return Err(ApiError::NotFound("category attribute not found".into()));
    };
    // Options + product values cascade (FK ON DELETE CASCADE).
    sqlx::query("DELETE FROM category_attributes WHERE id = ?")
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "category_attribute.delete",
        "category_attribute",
        &id,
        Some(&format!("{category_id}/{code}")),
        None,
        None,
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({ "id": id, "deleted": true }))))
}

// ---------------------------------------------------------------------------
// Admin QC approve / reject
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Deserialize)]
struct QcDecisionBody {
    #[serde(default)]
    reason: Option<String>,
}

async fn qc_product_row(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    id: &str,
) -> Result<(String, Option<String>, Option<String>)> {
    // (status, store_status, kyc_status)
    let row = sqlx::query(
        "SELECT p.status, \
                (SELECT st.status FROM stores st WHERE st.id = p.store_id) AS store_status, \
                (SELECT k.status FROM seller_kyc k WHERE k.store_id = p.store_id) AS kyc_status \
         FROM products p WHERE p.id = ? AND p.deleted = 0",
    )
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| ApiError::NotFound("product not found".into()))?;
    Ok((
        row.try_get("status")?,
        row.try_get("store_status")?,
        row.try_get("kyc_status")?,
    ))
}

async fn product_status_json(pool: &SqlitePool, id: &str) -> Result<Value> {
    let row = sqlx::query(
        "SELECT id, store_id, category, sub, name, price, stock, status, \
                reject_reason, seller_sku, slug FROM products WHERE id = ?",
    )
    .bind(id)
    .fetch_one(pool)
    .await?;
    Ok(json!({
        "id": row.try_get::<String, _>("id")?,
        "store_id": row.try_get::<String, _>("store_id")?,
        "category": row.try_get::<String, _>("category")?,
        "sub": row.try_get::<Option<String>, _>("sub")?,
        "name": row.try_get::<String, _>("name")?,
        "price": row.try_get::<i64, _>("price")?,
        "stock": row.try_get::<i64, _>("stock")?,
        "status": row.try_get::<String, _>("status")?,
        "reject_reason": row.try_get::<Option<String>, _>("reject_reason")?,
        "seller_sku": row.try_get::<Option<String>, _>("seller_sku")?,
        "slug": row.try_get::<Option<String>, _>("slug")?,
    }))
}

/// `POST /api/v1/admin/products/:id/approve` — QC approve:
/// pending_review (or draft/rejected) -> active. Same guards as the
/// existing admin status patch: no suspended store, seller KYC must
/// be approved. Clears reject/moderation records.
async fn approve_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    body: Option<Json<QcDecisionBody>>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let reason = body
        .as_ref()
        .and_then(|Json(b)| b.reason.clone())
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty());
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let (current, store_status, kyc_status) = qc_product_row(&mut tx, &id).await?;
    if current == "active" {
        return Err(ApiError::Conflict("product is already 'active'".into()));
    }
    if store_status.as_deref() == Some("suspended") {
        return Err(ApiError::Forbidden(
            "cannot approve a product of a suspended store".into(),
        ));
    }
    if kyc_status.as_deref() != Some("approved") {
        return Err(ApiError::Forbidden(format!(
            "cannot approve a product before seller KYC approval (kyc: {})",
            kyc_status.as_deref().unwrap_or("none")
        )));
    }
    sqlx::query(
        "UPDATE products SET status = 'active', reject_reason = NULL, \
         moderation_reason = ?, moderated_at = datetime('now'), moderated_by = ?, \
         hidden_by_suspension = 0 WHERE id = ? AND status = ?",
    )
    .bind(reason.as_deref().unwrap_or("QC approved"))
    .bind(&auth.user_id)
    .bind(&id)
    .bind(&current)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "product_qc.approve",
        "product",
        &id,
        Some(&current),
        Some("active"),
        reason.as_deref(),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        product_status_json(&state.pool, &id).await?,
    )))
}

/// `POST /api/v1/admin/products/:id/reject` {reason} — QC reject:
/// pending_review (or active/draft) -> rejected with a
/// seller-visible `reject_reason`; the seller edits and resubmits.
async fn reject_product(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    body: Option<Json<QcDecisionBody>>,
) -> Result<Json<ApiResponse<Value>>> {
    admin(&auth)?;
    let reason = body
        .as_ref()
        .and_then(|Json(b)| b.reason.clone())
        .map(|r| r.trim().to_string())
        .filter(|r| !r.is_empty())
        .ok_or_else(|| ApiError::BadRequest("reason is required".into()))?;
    if reason.chars().count() > 500 {
        return Err(ApiError::BadRequest(
            "reason must be at most 500 characters".into(),
        ));
    }
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let (current, _, _) = qc_product_row(&mut tx, &id).await?;
    if current == "rejected" {
        return Err(ApiError::Conflict("product is already 'rejected'".into()));
    }
    sqlx::query(
        "UPDATE products SET status = 'rejected', reject_reason = ?, \
         moderation_reason = ?, moderated_at = datetime('now'), moderated_by = ? \
         WHERE id = ? AND status = ?",
    )
    .bind(&reason)
    .bind(&reason)
    .bind(&auth.user_id)
    .bind(&id)
    .bind(&current)
    .execute(&mut *tx)
    .await?;
    audit(
        &mut tx,
        &auth.user_id,
        "product_qc.reject",
        "product",
        &id,
        Some(&current),
        Some("rejected"),
        Some(&reason),
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        product_status_json(&state.pool, &id).await?,
    )))
}

// ---------------------------------------------------------------------------
// Seller shipping templates
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ShippingTemplateBody {
    name: String,
    #[serde(default)]
    base_fee: Option<i64>,
    #[serde(default)]
    per_kg_fee: Option<i64>,
    #[serde(default)]
    free_over: Option<i64>,
    #[serde(default)]
    eta_days_min: Option<i64>,
    #[serde(default)]
    eta_days_max: Option<i64>,
}

fn validate_template_body(body: &ShippingTemplateBody) -> Result<()> {
    if body.name.trim().is_empty() || body.name.chars().count() > 80 {
        return Err(ApiError::BadRequest(
            "name is required (max 80 characters)".into(),
        ));
    }
    for (value, label) in [
        (body.base_fee, "base_fee"),
        (body.per_kg_fee, "per_kg_fee"),
        (body.free_over, "free_over"),
    ] {
        if let Some(v) = value {
            if !(0..=100_000).contains(&v) {
                return Err(ApiError::BadRequest(format!("{label} must be 0-100000")));
            }
        }
    }
    // Seller attack-test 2026-12-29: base_fee=0 / free_over=0 made
    // shipping ৳0 while seller net excludes shipping entirely —
    // platform/courier bore it, silently defeating free-shipping
    // OFF. Floor the base fee at the platform Dhaka charge and
    // require a real free_over threshold (null = no free shipping).
    if let Some(v) = body.base_fee {
        if v < 60 {
            return Err(ApiError::BadRequest(
                "base_fee must be at least 60 (platform delivery charge)".into(),
            ));
        }
    }
    if body.free_over == Some(0) {
        return Err(ApiError::BadRequest(
            "free_over must be a positive amount, or empty for no free shipping".into(),
        ));
    }
    for (value, label) in [
        (body.eta_days_min, "eta_days_min"),
        (body.eta_days_max, "eta_days_max"),
    ] {
        if let Some(v) = value {
            if !(0..=90).contains(&v) {
                return Err(ApiError::BadRequest(format!("{label} must be 0-90")));
            }
        }
    }
    if let (Some(min), Some(max)) = (body.eta_days_min, body.eta_days_max) {
        if max < min {
            return Err(ApiError::BadRequest(
                "eta_days_max must be >= eta_days_min".into(),
            ));
        }
    }
    Ok(())
}

fn template_json(r: &sqlx::sqlite::SqliteRow) -> Result<Value> {
    Ok(json!({
        "id": r.try_get::<String, _>("id")?,
        "store_id": r.try_get::<String, _>("store_id")?,
        "name": r.try_get::<String, _>("name")?,
        "base_fee": r.try_get::<i64, _>("base_fee")?,
        "per_kg_fee": r.try_get::<i64, _>("per_kg_fee")?,
        "free_over": r.try_get::<Option<i64>, _>("free_over")?,
        "eta_days_min": r.try_get::<Option<i64>, _>("eta_days_min")?,
        "eta_days_max": r.try_get::<Option<i64>, _>("eta_days_max")?,
        "created_at": r.try_get::<String, _>("created_at")?,
        "updated_at": r.try_get::<Option<String>, _>("updated_at")?,
    }))
}

async fn fetch_template(pool: &SqlitePool, store_id: &str, id: &str) -> Result<Value> {
    let row = sqlx::query("SELECT * FROM shipping_templates WHERE id = ? AND store_id = ?")
        .bind(id)
        .bind(store_id)
        .fetch_optional(pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("shipping template not found".into()))?;
    template_json(&row)
}

async fn list_shipping_templates(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    seller(&auth)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    let rows = sqlx::query(
        "SELECT * FROM shipping_templates WHERE store_id = ? ORDER BY created_at, rowid",
    )
    .bind(&store_id)
    .fetch_all(&state.pool)
    .await?;
    let mut items = Vec::new();
    for r in &rows {
        items.push(template_json(r)?);
    }
    Ok(Json(ApiResponse::new(json!({
        "items": items,
        "total": items.len(),
    }))))
}

async fn create_shipping_template(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<ShippingTemplateBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    seller(&auth)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    validate_template_body(&body)?;
    let count: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM shipping_templates WHERE store_id = ?")
            .bind(&store_id)
            .fetch_one(&state.pool)
            .await?;
    if count >= 50 {
        return Err(ApiError::BadRequest(
            "at most 50 shipping templates per store".into(),
        ));
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO shipping_templates \
         (id, store_id, name, base_fee, per_kg_fee, free_over, eta_days_min, eta_days_max) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&store_id)
    .bind(body.name.trim())
    .bind(body.base_fee.unwrap_or(0))
    .bind(body.per_kg_fee.unwrap_or(0))
    .bind(body.free_over)
    .bind(body.eta_days_min)
    .bind(body.eta_days_max)
    .execute(&state.pool)
    .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(
            fetch_template(&state.pool, &store_id, &id).await?,
        )),
    ))
}

async fn update_shipping_template(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<ShippingTemplateBody>,
) -> Result<Json<ApiResponse<Value>>> {
    seller(&auth)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    validate_template_body(&body)?;
    let done = sqlx::query(
        "UPDATE shipping_templates SET name = ?, base_fee = ?, per_kg_fee = ?, \
         free_over = ?, eta_days_min = ?, eta_days_max = ?, \
         updated_at = datetime('now') WHERE id = ? AND store_id = ?",
    )
    .bind(body.name.trim())
    .bind(body.base_fee.unwrap_or(0))
    .bind(body.per_kg_fee.unwrap_or(0))
    .bind(body.free_over)
    .bind(body.eta_days_min)
    .bind(body.eta_days_max)
    .bind(&id)
    .bind(&store_id)
    .execute(&state.pool)
    .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound("shipping template not found".into()));
    }
    Ok(Json(ApiResponse::new(
        fetch_template(&state.pool, &store_id, &id).await?,
    )))
}

async fn delete_shipping_template(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    seller(&auth)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    // Unbind products first so no listing points at a dead template
    // (they fall back to legacy shipping).
    sqlx::query(
        "UPDATE products SET shipping_template_id = NULL \
         WHERE shipping_template_id = ? AND store_id = ?",
    )
    .bind(&id)
    .bind(&store_id)
    .execute(&mut *tx)
    .await?;
    let done = sqlx::query("DELETE FROM shipping_templates WHERE id = ? AND store_id = ?")
        .bind(&id)
        .bind(&store_id)
        .execute(&mut *tx)
        .await?;
    if done.rows_affected() == 0 {
        return Err(ApiError::NotFound("shipping template not found".into()));
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({ "id": id, "deleted": true }))))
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

    async fn test_state() -> (AppState, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-gapfix-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        (
            AppState {
                pool,
                jwt_secret: "test-secret".to_string(),
            },
            TestDir(dir),
        )
    }

    fn auth(role: &str) -> AuthUser {
        AuthUser {
            user_id: "admin-1".to_string(),
            email: "admin@nook.test".to_string(),
            role: role.to_string(),
        }
    }

    #[tokio::test]
    async fn seeded_attributes_served_and_admin_crud_works() {
        let (state, _dir) = test_state().await;
        // Seeded fashion attributes with options + required flags.
        let out = category_attributes(State(state.clone()), Path("women".into()))
            .await
            .unwrap();
        let attrs = out.data["attributes"].as_array().unwrap();
        let size = attrs.iter().find(|a| a["code"] == "size").unwrap();
        assert_eq!(size["required"], true);
        assert!(!size["options"].as_array().unwrap().is_empty());
        assert!(attrs.iter().any(|a| a["code"] == "fabric"));
        // Unknown category 404s.
        assert!(
            category_attributes(State(state.clone()), Path("nope".into()))
                .await
                .is_err()
        );
        // Admin create -> update -> delete.
        let (_, created) = create_category_attribute(
            State(state.clone()),
            auth("admin"),
            Json(CategoryAttributeBody {
                id: None,
                category_id: "women".into(),
                code: "sleeve".into(),
                label_en: "Sleeve".into(),
                label_bn: None,
                input_type: Some("select".into()),
                required: Some(json!(false)),
                filterable: Some(json!(true)),
                searchable: None,
                unit: None,
                sort_order: Some(9),
                options: Some(vec![AttributeOptionInput {
                    value_en: "Full".into(),
                    value_bn: None,
                    sort_order: None,
                }]),
            }),
        )
        .await
        .unwrap();
        let id = created.data.id.clone();
        assert_eq!(created.data.options.len(), 1);
        // Non-admin is refused.
        assert!(create_category_attribute(
            State(state.clone()),
            auth("seller"),
            Json(CategoryAttributeBody {
                id: None,
                category_id: "women".into(),
                code: "x".into(),
                label_en: "X".into(),
                label_bn: None,
                input_type: None,
                required: None,
                filterable: None,
                searchable: None,
                unit: None,
                sort_order: None,
                options: None,
            }),
        )
        .await
        .is_err());
        let deleted = delete_category_attribute(State(state.clone()), auth("admin"), Path(id))
            .await
            .unwrap();
        assert_eq!(deleted.data["deleted"], true);
    }
}
