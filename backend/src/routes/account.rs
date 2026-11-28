//! Account routes (W4 slice): saved addresses + demo payment methods.
//!
//! Mount: `Router` returned by [`router()`] carries full paths under
//! `/api/v1/addresses` and `/api/v1/payment-methods` — mount it directly.
//!
//! All rows are per-user; a foreign user's address/payment-method id is
//! 404, never 403 (no id-oracle).
//!
//! Payment methods are DEMO ONLY: only `kind` + `label` + `last4` are
//! stored — never a real card or wallet number. `last4`, when given,
//! must be exactly 4 digits; anything longer is rejected.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::routing::{delete, get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::AuthUser;
use crate::error::{ApiError, Result};
use crate::models::seller::valid_bd_phone;
use crate::models::ApiResponse;
use crate::state::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/api/v1/addresses",
            get(list_addresses).post(create_address),
        )
        .route(
            "/api/v1/addresses/:id",
            axum::routing::patch(update_address).delete(delete_address),
        )
        .route(
            "/api/v1/addresses/:id/set-default",
            post(set_default_address),
        )
        .route(
            "/api/v1/payment-methods",
            get(list_payment_methods).post(create_payment_method),
        )
        .route("/api/v1/payment-methods/:id", delete(delete_payment_method))
        .route(
            "/api/v1/payment-methods/:id/set-default",
            post(set_default_payment_method),
        )
}

// ---------------------------------------------------------------------------
// Addresses
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct AddressResponse {
    pub id: String,
    pub label: Option<String>,
    pub recipient: String,
    pub phone: Option<String>,
    pub address_line: String,
    pub city: String,
    pub is_default: bool,
}

fn address_from_row(r: &sqlx::sqlite::SqliteRow) -> Result<AddressResponse> {
    Ok(AddressResponse {
        id: r.try_get("id")?,
        label: r.try_get("label")?,
        recipient: r.try_get("recipient")?,
        phone: r.try_get("phone")?,
        address_line: r.try_get("address_line")?,
        city: r.try_get("city")?,
        is_default: r.try_get::<i64, _>("is_default")? != 0,
    })
}

async fn list_addresses(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Vec<AddressResponse>>>> {
    let rows =
        sqlx::query("SELECT * FROM addresses WHERE user_id = ? ORDER BY is_default DESC, rowid")
            .bind(&auth.user_id)
            .fetch_all(&state.pool)
            .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        out.push(address_from_row(r)?);
    }
    Ok(Json(ApiResponse::new(out)))
}

#[derive(Debug, Deserialize)]
struct AddressBody {
    label: Option<String>,
    recipient: String,
    phone: Option<String>,
    address_line: String,
    city: String,
    is_default: Option<bool>,
}

fn validate_address(body: &AddressBody) -> Result<()> {
    if body.recipient.trim().is_empty() {
        return Err(ApiError::BadRequest("recipient is required".into()));
    }
    if body.address_line.trim().is_empty() {
        return Err(ApiError::BadRequest("address_line is required".into()));
    }
    if body.city.trim().is_empty() {
        return Err(ApiError::BadRequest("city is required".into()));
    }
    if body.recipient.len() > 80 || body.address_line.len() > 160 || body.city.len() > 80 {
        return Err(ApiError::BadRequest("an address field is too long".into()));
    }
    // B5-24: label max 80 (matching payment-method labels); phone, when
    // given, must be a BD mobile number.
    if let Some(label) = &body.label {
        if label.len() > 80 {
            return Err(ApiError::BadRequest(
                "label must be at most 80 characters".into(),
            ));
        }
    }
    if let Some(phone) = body
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    Ok(())
}

async fn create_address(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<AddressBody>,
) -> Result<(StatusCode, Json<ApiResponse<AddressResponse>>)> {
    validate_address(&body)?;
    let mut tx = state.pool.begin().await?;
    let existing: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM addresses WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_one(&mut *tx)
        .await?;
    // First address, or an explicit default, becomes the default.
    let make_default = existing == 0 || body.is_default.unwrap_or(false);
    if make_default {
        sqlx::query("UPDATE addresses SET is_default = 0 WHERE user_id = ?")
            .bind(&auth.user_id)
            .execute(&mut *tx)
            .await?;
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO addresses (id, user_id, label, recipient, phone, address_line, city, is_default)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&auth.user_id)
    .bind(body.label.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(body.recipient.trim())
    .bind(body.phone.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(body.address_line.trim())
    .bind(body.city.trim())
    .bind(make_default as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM addresses WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(address_from_row(&row)?)),
    ))
}

#[derive(Debug, Deserialize)]
struct AddressPatch {
    label: Option<String>,
    recipient: Option<String>,
    phone: Option<String>,
    address_line: Option<String>,
    city: Option<String>,
    is_default: Option<bool>,
}

async fn update_address(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<AddressPatch>,
) -> Result<Json<ApiResponse<AddressResponse>>> {
    let mut tx = state.pool.begin().await?;
    let current = sqlx::query("SELECT * FROM addresses WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(current) = current else {
        return Err(ApiError::NotFound("address not found".into()));
    };
    let was_default: bool = current.try_get::<i64, _>("is_default")? != 0;
    // B5-15: reuse the create-time validation on the merged address
    // (length caps, label cap, BD phone) instead of only non-empty checks.
    let merged = AddressBody {
        label: body
            .label
            .clone()
            .or_else(|| current.try_get("label").ok().flatten()),
        recipient: body
            .recipient
            .clone()
            .unwrap_or_else(|| current.try_get("recipient").unwrap_or_default()),
        phone: body
            .phone
            .clone()
            .or_else(|| current.try_get("phone").ok().flatten()),
        address_line: body
            .address_line
            .clone()
            .unwrap_or_else(|| current.try_get("address_line").unwrap_or_default()),
        city: body
            .city
            .clone()
            .unwrap_or_else(|| current.try_get("city").unwrap_or_default()),
        is_default: body.is_default,
    };
    validate_address(&merged)?;
    if body.is_default == Some(true) {
        sqlx::query("UPDATE addresses SET is_default = 0 WHERE user_id = ?")
            .bind(&auth.user_id)
            .execute(&mut *tx)
            .await?;
    }
    // Dynamic SET clause over only the fields the caller sent.
    let mut sets: Vec<String> = Vec::new();
    if body.label.is_some() {
        sets.push("label = ?".to_string());
    }
    if body.recipient.is_some() {
        sets.push("recipient = ?".to_string());
    }
    if body.phone.is_some() {
        sets.push("phone = ?".to_string());
    }
    if body.address_line.is_some() {
        sets.push("address_line = ?".to_string());
    }
    if body.city.is_some() {
        sets.push("city = ?".to_string());
    }
    if body.is_default.is_some() {
        sets.push("is_default = ?".to_string());
    }
    if !sets.is_empty() {
        let sql = format!(
            "UPDATE addresses SET {} WHERE id = ? AND user_id = ?",
            sets.join(", ")
        );
        let mut q = sqlx::query(&sql);
        if let Some(v) = &body.label {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.recipient {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.phone {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.address_line {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.city {
            q = q.bind(v.trim());
        }
        if let Some(v) = body.is_default {
            q = q.bind(v as i64);
        }
        q.bind(&id).bind(&auth.user_id).execute(&mut *tx).await?;
    }
    // B5-15: unsetting the default promotes the oldest remaining
    // address, so the user never ends up with zero defaults.
    if body.is_default == Some(false) && was_default {
        sqlx::query(
            "UPDATE addresses SET is_default = 1 WHERE id = (
                 SELECT id FROM addresses WHERE user_id = ? AND id <> ? ORDER BY rowid LIMIT 1
             )",
        )
        .bind(&auth.user_id)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM addresses WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(address_from_row(&row)?)))
}

async fn delete_address(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let mut tx = state.pool.begin().await?;
    let row = sqlx::query("SELECT is_default FROM addresses WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(ApiError::NotFound("address not found".into()));
    };
    let was_default: i64 = r.try_get("is_default")?;
    sqlx::query("DELETE FROM addresses WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    if was_default != 0 {
        // Promote the oldest remaining address to default, if any.
        sqlx::query(
            "UPDATE addresses SET is_default = 1 WHERE id = (
                 SELECT id FROM addresses WHERE user_id = ? ORDER BY rowid LIMIT 1
             )",
        )
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "deleted": true }),
    )))
}

async fn set_default_address(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<AddressResponse>>> {
    let mut tx = state.pool.begin().await?;
    let exists: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM addresses WHERE id = ? AND user_id = ?")
            .bind(&id)
            .bind(&auth.user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound("address not found".into()));
    }
    sqlx::query("UPDATE addresses SET is_default = 0 WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE addresses SET is_default = 1 WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM addresses WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(address_from_row(&row)?)))
}

// ---------------------------------------------------------------------------
// Payment methods (DEMO ONLY — masked labels / last4, no real numbers)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct PaymentMethodResponse {
    pub id: String,
    pub kind: String,
    pub label: String,
    pub last4: Option<String>,
    pub is_default: bool,
}

fn payment_method_from_row(r: &sqlx::sqlite::SqliteRow) -> Result<PaymentMethodResponse> {
    Ok(PaymentMethodResponse {
        id: r.try_get("id")?,
        kind: r.try_get("kind")?,
        label: r.try_get("label")?,
        last4: r.try_get("last4")?,
        is_default: r.try_get::<i64, _>("is_default")? != 0,
    })
}

async fn list_payment_methods(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Vec<PaymentMethodResponse>>>> {
    let rows = sqlx::query(
        "SELECT * FROM payment_methods WHERE user_id = ? ORDER BY is_default DESC, rowid",
    )
    .bind(&auth.user_id)
    .fetch_all(&state.pool)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for r in &rows {
        out.push(payment_method_from_row(r)?);
    }
    Ok(Json(ApiResponse::new(out)))
}

#[derive(Debug, Deserialize)]
struct PaymentMethodBody {
    kind: String,
    label: String,
    last4: Option<String>,
    is_default: Option<bool>,
}

async fn create_payment_method(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<PaymentMethodBody>,
) -> Result<(StatusCode, Json<ApiResponse<PaymentMethodResponse>>)> {
    let kind = body.kind.trim().to_ascii_lowercase();
    if !["bkash", "nagad", "card", "cod"].contains(&kind.as_str()) {
        return Err(ApiError::BadRequest(
            "kind must be bkash|nagad|card|cod".into(),
        ));
    }
    if body.label.trim().is_empty() || body.label.len() > 80 {
        return Err(ApiError::BadRequest(
            "label is required (max 80 chars)".into(),
        ));
    }
    // Demo-only guard: last4 must be exactly 4 digits when given, and
    // COD has no digits at all. Anything longer is rejected — it may be
    // a full number, which must never be stored.
    let last4 = match body.last4.as_deref().map(str::trim) {
        None | Some("") => None,
        Some(v) => {
            if kind == "cod" {
                return Err(ApiError::BadRequest(
                    "cash on delivery has no last4 digits".into(),
                ));
            }
            if v.len() != 4 || !v.chars().all(|c| c.is_ascii_digit()) {
                return Err(ApiError::BadRequest(
                    "last4 must be exactly 4 digits (demo only — never send a full number)".into(),
                ));
            }
            Some(v.to_string())
        }
    };
    let mut tx = state.pool.begin().await?;
    let existing: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM payment_methods WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_one(&mut *tx)
            .await?;
    let make_default = existing == 0 || body.is_default.unwrap_or(false);
    if make_default {
        sqlx::query("UPDATE payment_methods SET is_default = 0 WHERE user_id = ?")
            .bind(&auth.user_id)
            .execute(&mut *tx)
            .await?;
    }
    let id = Uuid::new_v4().to_string();
    sqlx::query(
        "INSERT INTO payment_methods (id, user_id, kind, label, last4, is_default)
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&auth.user_id)
    .bind(&kind)
    .bind(body.label.trim())
    .bind(&last4)
    .bind(make_default as i64)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM payment_methods WHERE id = ?")
        .bind(&id)
        .fetch_one(&state.pool)
        .await?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(payment_method_from_row(&row)?)),
    ))
}

async fn delete_payment_method(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    // B5-16: deleting the default promotes the oldest remaining method,
    // mirroring delete_address.
    let mut tx = state.pool.begin().await?;
    let row = sqlx::query("SELECT is_default FROM payment_methods WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(ApiError::NotFound("payment method not found".into()));
    };
    let was_default: i64 = r.try_get("is_default")?;
    sqlx::query("DELETE FROM payment_methods WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    if was_default != 0 {
        sqlx::query(
            "UPDATE payment_methods SET is_default = 1 WHERE id = (
                 SELECT id FROM payment_methods WHERE user_id = ? ORDER BY rowid LIMIT 1
             )",
        )
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        serde_json::json!({ "deleted": true }),
    )))
}

/// POST /api/v1/payment-methods/:id/set-default (B5-23) — mirrors
/// `set_default_address`.
async fn set_default_payment_method(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<PaymentMethodResponse>>> {
    let mut tx = state.pool.begin().await?;
    let exists: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM payment_methods WHERE id = ? AND user_id = ?")
            .bind(&id)
            .bind(&auth.user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound("payment method not found".into()));
    }
    sqlx::query("UPDATE payment_methods SET is_default = 0 WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE payment_methods SET is_default = 1 WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let row = sqlx::query("SELECT * FROM payment_methods WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_one(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(payment_method_from_row(&row)?)))
}
