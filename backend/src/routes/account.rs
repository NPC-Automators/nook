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

use axum::extract::{Path, Query, State};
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
use crate::ratelimit::check_write_churn;
use crate::state::AppState;

/// Begin a write transaction with `BEGIN IMMEDIATE` (Loop 14 BE-5 P3,
/// cart.rs `begin_write_tx` pattern). Every tx in this file reads a
/// decision row first (count / is_default / existence) and then writes;
/// under a deferred tx a concurrent writer committing between the read
/// and the first write makes the upgrade fail with SQLITE_BUSY_SNAPSHOT
/// (busy_timeout does not cover snapshot upgrade) -> spurious 500.
/// BEGIN IMMEDIATE takes the write lock up front, so contenders wait
/// on busy_timeout and then read the winner's committed state.
async fn begin_write_tx(pool: &sqlx::SqlitePool) -> Result<sqlx::Transaction<'_, sqlx::Sqlite>> {
    Ok(pool.begin_with("BEGIN IMMEDIATE").await?)
}

/// Council Loop 17 (E8 §12, creation-spam caps): generous per-user
/// creation caps. Checked against the count read inside the
/// `BEGIN IMMEDIATE` write tx, before any write, so concurrent creates
/// serialise on the write lock and cannot race past the cap. Only
/// creation is blocked — update / delete / set-default keep working at
/// cap, and deleting a row frees a slot.
const MAX_ADDRESSES_PER_USER: i64 = 20;
const MAX_PAYMENT_METHODS_PER_USER: i64 = 10;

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
        .route(
            "/api/v1/users/me/notifications",
            get(get_notification_preferences).patch(update_notification_preferences),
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
    /// Apt / suite / unit (optional).
    pub address_line_2: Option<String>,
    pub city: String,
    /// Country/region (required on create; None only on pre-v7 rows).
    pub country: Option<String>,
    /// State / province (required on create; None only on pre-v7 rows).
    pub state: Option<String>,
    /// ZIP / postal code (required on create; None only on pre-v7 rows).
    pub postal_code: Option<String>,
    pub is_default: bool,
}

fn address_from_row(r: &sqlx::sqlite::SqliteRow) -> Result<AddressResponse> {
    Ok(AddressResponse {
        id: r.try_get("id")?,
        label: r.try_get("label")?,
        recipient: r.try_get("recipient")?,
        phone: r.try_get("phone")?,
        address_line: r.try_get("address_line")?,
        address_line_2: r.try_get("address_line_2")?,
        city: r.try_get("city")?,
        country: r.try_get("country")?,
        state: r.try_get("state")?,
        postal_code: r.try_get("postal_code")?,
        is_default: r.try_get::<i64, _>("is_default")? != 0,
    })
}

async fn list_addresses(
    State(state): State<AppState>,
    auth: AuthUser,
    Query(raw_query): Query<Vec<(String, String)>>,
) -> Result<Json<ApiResponse<Vec<AddressResponse>>>> {
    // Loop 41 strict params: FE sends none (suite-data.js).
    crate::models::validate_query_params(&raw_query, &[])?;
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

/// Address create body (slice B1 / PK-E C-09): mirrors the AliExpress
/// live address form — Country/region, Contact name (recipient),
/// +880 Mobile (phone), Street (address_line), Apt/suite/unit
/// (address_line_2, optional), State/Province, City, ZIP (postal_code).
/// `country`, `state` and `postal_code` are required; `address_line_2`
/// is optional.
#[derive(Debug, Deserialize)]
struct AddressBody {
    label: Option<String>,
    recipient: String,
    phone: Option<String>,
    address_line: String,
    address_line_2: Option<String>,
    city: String,
    country: String,
    state: String,
    postal_code: String,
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
    if body.country.trim().is_empty() {
        return Err(ApiError::BadRequest("country is required".into()));
    }
    if body.state.trim().is_empty() {
        return Err(ApiError::BadRequest("state is required".into()));
    }
    if body.postal_code.trim().is_empty() {
        return Err(ApiError::BadRequest("postal_code is required".into()));
    }
    if body.recipient.len() > 80
        || body.address_line.len() > 160
        || body.city.len() > 80
        || body.country.len() > 80
        || body.state.len() > 80
    {
        return Err(ApiError::BadRequest("an address field is too long".into()));
    }
    if let Some(line2) = &body.address_line_2 {
        if line2.len() > 160 {
            return Err(ApiError::BadRequest(
                "address_line_2 must be at most 160 characters".into(),
            ));
        }
    }
    // ZIP/postal code: 3–20 chars, letters/digits/spaces/hyphens only
    // (covers BD 4-digit codes and international formats).
    let postal = body.postal_code.trim();
    if postal.chars().count() < 3
        || postal.chars().count() > 20
        || !postal
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == ' ' || c == '-')
    {
        return Err(ApiError::BadRequest(
            "postal_code must be 3-20 letters, digits, spaces or hyphens".into(),
        ));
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
    let mut tx = begin_write_tx(&state.pool).await?;
    let existing: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM addresses WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_one(&mut *tx)
        .await?;
    // Loop 17 cap: reject before clearing the current default, so a
    // refused create changes nothing.
    if existing >= MAX_ADDRESSES_PER_USER {
        return Err(ApiError::BadRequest(format!(
            "address limit reached for this account (max {MAX_ADDRESSES_PER_USER}); \
             delete an address first"
        )));
    }
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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
        "INSERT INTO addresses (id, user_id, label, recipient, phone, address_line, address_line_2, city, country, state, postal_code, is_default)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&auth.user_id)
    .bind(body.label.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(body.recipient.trim())
    .bind(body.phone.as_deref().map(str::trim).filter(|s| !s.is_empty()))
    .bind(body.address_line.trim())
    .bind(
        body.address_line_2
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    )
    .bind(body.city.trim())
    .bind(body.country.trim())
    .bind(body.state.trim())
    .bind(body.postal_code.trim())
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
    address_line_2: Option<String>,
    city: Option<String>,
    country: Option<String>,
    state: Option<String>,
    postal_code: Option<String>,
    is_default: Option<bool>,
}

async fn update_address(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(body): Json<AddressPatch>,
) -> Result<Json<ApiResponse<AddressResponse>>> {
    let mut tx = begin_write_tx(&state.pool).await?;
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
    // A pre-v7 row with NULL country/state/postal_code must have those
    // fields supplied in the PATCH — the merged address is validated as
    // a new address.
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
        address_line_2: body
            .address_line_2
            .clone()
            .or_else(|| current.try_get("address_line_2").ok().flatten()),
        city: body
            .city
            .clone()
            .unwrap_or_else(|| current.try_get("city").unwrap_or_default()),
        country: body
            .country
            .clone()
            .unwrap_or_else(|| current.try_get("country").unwrap_or_default()),
        state: body
            .state
            .clone()
            .unwrap_or_else(|| current.try_get("state").unwrap_or_default()),
        postal_code: body
            .postal_code
            .clone()
            .unwrap_or_else(|| current.try_get("postal_code").unwrap_or_default()),
        is_default: body.is_default,
    };
    validate_address(&merged)?;
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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
    if body.address_line_2.is_some() {
        sets.push("address_line_2 = ?".to_string());
    }
    if body.city.is_some() {
        sets.push("city = ?".to_string());
    }
    if body.country.is_some() {
        sets.push("country = ?".to_string());
    }
    if body.state.is_some() {
        sets.push("state = ?".to_string());
    }
    if body.postal_code.is_some() {
        sets.push("postal_code = ?".to_string());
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
        if let Some(v) = &body.address_line_2 {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.city {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.country {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.state {
            q = q.bind(v.trim());
        }
        if let Some(v) = &body.postal_code {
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
    let mut tx = begin_write_tx(&state.pool).await?;
    let row = sqlx::query("SELECT is_default FROM addresses WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(ApiError::NotFound("address not found".into()));
    };
    let was_default: i64 = r.try_get("is_default")?;
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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
    let mut tx = begin_write_tx(&state.pool).await?;
    let exists: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM addresses WHERE id = ? AND user_id = ?")
            .bind(&id)
            .bind(&auth.user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound("address not found".into()));
    }
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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
    let mut tx = begin_write_tx(&state.pool).await?;
    let existing: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM payment_methods WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_one(&mut *tx)
            .await?;
    // Loop 17 cap: reject before clearing the current default, so a
    // refused create changes nothing.
    if existing >= MAX_PAYMENT_METHODS_PER_USER {
        return Err(ApiError::BadRequest(format!(
            "payment method limit reached for this account \
             (max {MAX_PAYMENT_METHODS_PER_USER}); delete a payment method first"
        )));
    }
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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
    let mut tx = begin_write_tx(&state.pool).await?;
    let row = sqlx::query("SELECT is_default FROM payment_methods WHERE id = ? AND user_id = ?")
        .bind(&id)
        .bind(&auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
    let Some(r) = row else {
        return Err(ApiError::NotFound("payment method not found".into()));
    };
    let was_default: i64 = r.try_get("is_default")?;
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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
    let mut tx = begin_write_tx(&state.pool).await?;
    let exists: Option<i64> =
        sqlx::query_scalar("SELECT 1 FROM payment_methods WHERE id = ? AND user_id = ?")
            .bind(&id)
            .bind(&auth.user_id)
            .fetch_optional(&mut *tx)
            .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound("payment method not found".into()));
    }
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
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

// ---------------------------------------------------------------------------
// Notification preferences (slice B1, migration 009)
// ---------------------------------------------------------------------------

/// Server-side notification toggles. The frontend keeps device-local
/// toggles too; these are the persisted server-side source of truth.
/// All three default to ON when no row exists yet.
/// Loop 3 (W4): Seller Center's Settings tab has five toggles, so the
/// same user-scoped row also carries the seller-only ones —
/// return_requests and payout_updates (default ON) and weekly_summary
/// (default OFF, matching the seller UI's previous local default).
/// The buyer Settings page ignores the extra fields.
#[derive(Debug, Serialize)]
pub struct NotificationPreferences {
    pub order_updates: bool,
    pub promotions: bool,
    pub messages: bool,
    pub return_requests: bool,
    pub payout_updates: bool,
    pub weekly_summary: bool,
}

#[derive(Debug, Deserialize)]
struct NotificationPreferencesPatch {
    order_updates: Option<bool>,
    promotions: Option<bool>,
    messages: Option<bool>,
    return_requests: Option<bool>,
    payout_updates: Option<bool>,
    weekly_summary: Option<bool>,
}

async fn fetch_preferences(state: &AppState, user_id: &str) -> Result<NotificationPreferences> {
    let row = sqlx::query(
        "SELECT order_updates, promotions, messages, return_requests, \
         payout_updates, weekly_summary FROM notification_preferences \
         WHERE user_id = ?",
    )
    .bind(user_id)
    .fetch_optional(&state.pool)
    .await?;
    Ok(match row {
        Some(r) => NotificationPreferences {
            order_updates: r.try_get::<i64, _>("order_updates")? != 0,
            promotions: r.try_get::<i64, _>("promotions")? != 0,
            messages: r.try_get::<i64, _>("messages")? != 0,
            return_requests: r.try_get::<i64, _>("return_requests")? != 0,
            payout_updates: r.try_get::<i64, _>("payout_updates")? != 0,
            weekly_summary: r.try_get::<i64, _>("weekly_summary")? != 0,
        },
        None => NotificationPreferences {
            order_updates: true,
            promotions: true,
            messages: true,
            return_requests: true,
            payout_updates: true,
            weekly_summary: false,
        },
    })
}

/// GET /api/v1/users/me/notifications — own toggles (defaults all on).
async fn get_notification_preferences(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<NotificationPreferences>>> {
    Ok(Json(ApiResponse::new(
        fetch_preferences(&state, &auth.user_id).await?,
    )))
}

/// PATCH /api/v1/users/me/notifications — partial update; at least one
/// toggle must be supplied. Upserts the row for the caller only.
async fn update_notification_preferences(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<NotificationPreferencesPatch>,
) -> Result<Json<ApiResponse<NotificationPreferences>>> {
    if body.order_updates.is_none()
        && body.promotions.is_none()
        && body.messages.is_none()
        && body.return_requests.is_none()
        && body.payout_updates.is_none()
        && body.weekly_summary.is_none()
    {
        return Err(ApiError::BadRequest(
            "nothing to update: provide order_updates, promotions, messages, \
             return_requests, payout_updates and/or weekly_summary"
                .into(),
        ));
    }
    let current = fetch_preferences(&state, &auth.user_id).await?;
    let next = NotificationPreferences {
        order_updates: body.order_updates.unwrap_or(current.order_updates),
        promotions: body.promotions.unwrap_or(current.promotions),
        messages: body.messages.unwrap_or(current.messages),
        return_requests: body.return_requests.unwrap_or(current.return_requests),
        payout_updates: body.payout_updates.unwrap_or(current.payout_updates),
        weekly_summary: body.weekly_summary.unwrap_or(current.weekly_summary),
    };
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
    sqlx::query(
        "INSERT INTO notification_preferences (user_id, order_updates, promotions, messages, \
         return_requests, payout_updates, weekly_summary) \
         VALUES (?, ?, ?, ?, ?, ?, ?) \
         ON CONFLICT(user_id) DO UPDATE SET order_updates = excluded.order_updates, \
         promotions = excluded.promotions, messages = excluded.messages, \
         return_requests = excluded.return_requests, \
         payout_updates = excluded.payout_updates, \
         weekly_summary = excluded.weekly_summary, \
         updated_at = datetime('now')",
    )
    .bind(&auth.user_id)
    .bind(next.order_updates as i64)
    .bind(next.promotions as i64)
    .bind(next.messages as i64)
    .bind(next.return_requests as i64)
    .bind(next.payout_updates as i64)
    .bind(next.weekly_summary as i64)
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(
        fetch_preferences(&state, &auth.user_id).await?,
    )))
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

    async fn test_state() -> (AppState, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-account-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run");
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES ('u1', 'a@t', 'x', 'A', 'buyer'), ('u2', 'b@t', 'x', 'B', 'buyer')",
        )
        .execute(&pool)
        .await
        .unwrap();
        let state = AppState {
            pool,
            jwt_secret: "test-secret".into(),
        };
        (state, TestDir(dir))
    }

    fn auth_u1() -> AuthUser {
        AuthUser {
            user_id: "u1".into(),
            email: "a@t".into(),
            role: "buyer".into(),
        }
    }

    fn full_address() -> AddressBody {
        AddressBody {
            label: Some("Home".into()),
            recipient: "Asha".into(),
            phone: Some("01700000000".into()),
            address_line: "1 Test Road".into(),
            address_line_2: Some("Apt 4B".into()),
            city: "Dhaka".into(),
            country: "Bangladesh".into(),
            state: "Dhaka".into(),
            postal_code: "1000".into(),
            is_default: None,
        }
    }

    #[tokio::test]
    async fn address_create_requires_new_fields_and_roundtrips() {
        let (state, _dir) = test_state().await;
        // Missing country → 400.
        let mut bad = full_address();
        bad.country = "  ".into();
        let err = create_address(State(state.clone()), auth_u1(), Json(bad))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Missing postal_code → 400; bad postal format → 400.
        let mut bad = full_address();
        bad.postal_code = "".into();
        assert!(create_address(State(state.clone()), auth_u1(), Json(bad))
            .await
            .is_err());
        let mut bad = full_address();
        bad.postal_code = "!!".into();
        assert!(create_address(State(state.clone()), auth_u1(), Json(bad))
            .await
            .is_err());

        let (status, Json(created)) =
            create_address(State(state.clone()), auth_u1(), Json(full_address()))
                .await
                .unwrap();
        assert_eq!(status, StatusCode::CREATED);
        assert_eq!(created.data.country.as_deref(), Some("Bangladesh"));
        assert_eq!(created.data.state.as_deref(), Some("Dhaka"));
        assert_eq!(created.data.postal_code.as_deref(), Some("1000"));
        assert_eq!(created.data.address_line_2.as_deref(), Some("Apt 4B"));
        assert!(created.data.is_default); // first address auto-default

        // PATCH updates the new fields; list shows them.
        let Json(updated) = update_address(
            State(state.clone()),
            auth_u1(),
            Path(created.data.id.clone()),
            Json(AddressPatch {
                label: None,
                recipient: None,
                phone: None,
                address_line: None,
                address_line_2: Some("Suite 9".into()),
                city: None,
                country: None,
                state: Some("Chattogram".into()),
                postal_code: Some("4000".into()),
                is_default: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.state.as_deref(), Some("Chattogram"));
        assert_eq!(updated.data.postal_code.as_deref(), Some("4000"));
        assert_eq!(updated.data.address_line_2.as_deref(), Some("Suite 9"));

        // Another user's address is invisible (404, no oracle).
        let auth_u2 = AuthUser {
            user_id: "u2".into(),
            email: "b@t".into(),
            role: "buyer".into(),
        };
        let err = update_address(
            State(state.clone()),
            auth_u2,
            Path(created.data.id),
            Json(AddressPatch {
                label: None,
                recipient: None,
                phone: None,
                address_line: None,
                address_line_2: None,
                city: None,
                country: None,
                state: None,
                postal_code: None,
                is_default: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
    }

    #[tokio::test]
    async fn notification_preferences_defaults_and_patch() {
        let (state, _dir) = test_state().await;
        // No row yet → all defaults on.
        let Json(prefs) = get_notification_preferences(State(state.clone()), auth_u1())
            .await
            .unwrap();
        assert!(prefs.data.order_updates && prefs.data.promotions && prefs.data.messages);
        // Loop 3 (W4): seller-only toggles default ON/ON/OFF.
        assert!(prefs.data.return_requests && prefs.data.payout_updates);
        assert!(!prefs.data.weekly_summary);
        // Empty PATCH → 400.
        let err = update_notification_preferences(
            State(state.clone()),
            auth_u1(),
            Json(NotificationPreferencesPatch {
                order_updates: None,
                promotions: None,
                messages: None,
                return_requests: None,
                payout_updates: None,
                weekly_summary: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Partial PATCH persists; untouched toggles keep their values.
        let Json(prefs) = update_notification_preferences(
            State(state.clone()),
            auth_u1(),
            Json(NotificationPreferencesPatch {
                order_updates: Some(false),
                promotions: None,
                messages: Some(false),
                return_requests: None,
                payout_updates: None,
                weekly_summary: None,
            }),
        )
        .await
        .unwrap();
        assert!(!prefs.data.order_updates);
        assert!(prefs.data.promotions);
        assert!(!prefs.data.messages);
        // Seller-only PATCH persists too, without touching buyer toggles.
        let Json(prefs) = update_notification_preferences(
            State(state.clone()),
            auth_u1(),
            Json(NotificationPreferencesPatch {
                order_updates: None,
                promotions: None,
                messages: None,
                return_requests: Some(false),
                payout_updates: None,
                weekly_summary: Some(true),
            }),
        )
        .await
        .unwrap();
        assert!(!prefs.data.return_requests);
        assert!(prefs.data.payout_updates);
        assert!(prefs.data.weekly_summary);
        assert!(!prefs.data.order_updates); // still false from above
        assert!(prefs.data.promotions);
        let Json(prefs) = get_notification_preferences(State(state.clone()), auth_u1())
            .await
            .unwrap();
        assert!(!prefs.data.order_updates);
        assert!(prefs.data.promotions);
        // Another user's PATCH touches only their own row.
        let auth_u2 = AuthUser {
            user_id: "u2".into(),
            email: "b@t".into(),
            role: "buyer".into(),
        };
        let _ = update_notification_preferences(
            State(state.clone()),
            auth_u2,
            Json(NotificationPreferencesPatch {
                order_updates: Some(false),
                promotions: Some(false),
                messages: Some(false),
                return_requests: None,
                payout_updates: None,
                weekly_summary: None,
            }),
        )
        .await
        .unwrap();
        let Json(prefs) = get_notification_preferences(State(state.clone()), auth_u1())
            .await
            .unwrap();
        assert!(!prefs.data.order_updates);
        assert!(prefs.data.promotions); // u1's promotions untouched by u2
    }

    fn payment_body() -> PaymentMethodBody {
        PaymentMethodBody {
            kind: "bkash".into(),
            label: "bKash".into(),
            last4: Some("1234".into()),
            is_default: None,
        }
    }

    async fn count_rows(state: &AppState, table: &str) -> i64 {
        // Test-only helper; `table` is a literal at every call site.
        sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM {table} WHERE user_id = 'u1'"
        ))
        .fetch_one(&state.pool)
        .await
        .unwrap()
    }

    /// Loop 17 (E8 §12): address creation caps at 20. Cap+1 is a clean
    /// 400 that changes nothing (default intact); update, set-default
    /// and delete keep working at cap; delete frees a slot.
    #[tokio::test]
    async fn address_create_capped_at_20() {
        let (state, _dir) = test_state().await;
        let mut ids = Vec::new();
        for _ in 0..MAX_ADDRESSES_PER_USER {
            let (status, Json(created)) =
                create_address(State(state.clone()), auth_u1(), Json(full_address()))
                    .await
                    .unwrap();
            assert_eq!(status, StatusCode::CREATED);
            ids.push(created.data.id);
        }
        assert_eq!(count_rows(&state, "addresses").await, 20);

        // 21st create (even asking to become default) → 400, no change.
        let mut over = full_address();
        over.is_default = Some(true);
        let err = create_address(State(state.clone()), auth_u1(), Json(over))
            .await
            .unwrap_err();
        assert!(
            matches!(&err, ApiError::BadRequest(m) if m.contains("address limit reached")),
            "unexpected error: {err:?}"
        );
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);
        assert_eq!(count_rows(&state, "addresses").await, 20);
        let Json(list) = list_addresses(State(state.clone()), auth_u1(), Query(vec![]))
            .await
            .unwrap();
        assert_eq!(list.data.iter().filter(|a| a.is_default).count(), 1);
        assert_eq!(list.data[0].id, ids[0]); // original default untouched

        // Update + set-default still work at cap.
        let Json(updated) = update_address(
            State(state.clone()),
            auth_u1(),
            Path(ids[1].clone()),
            Json(AddressPatch {
                label: Some("Office".into()),
                recipient: None,
                phone: None,
                address_line: None,
                address_line_2: None,
                city: None,
                country: None,
                state: None,
                postal_code: None,
                is_default: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.label.as_deref(), Some("Office"));
        let Json(def) = set_default_address(State(state.clone()), auth_u1(), Path(ids[1].clone()))
            .await
            .unwrap();
        assert!(def.data.is_default);

        // Delete frees a slot: create succeeds again, then caps again.
        let _ = delete_address(State(state.clone()), auth_u1(), Path(ids[0].clone()))
            .await
            .unwrap();
        let _ = create_address(State(state.clone()), auth_u1(), Json(full_address()))
            .await
            .unwrap();
        assert_eq!(count_rows(&state, "addresses").await, 20);
        assert!(
            create_address(State(state.clone()), auth_u1(), Json(full_address()))
                .await
                .is_err()
        );
    }

    /// Loop 17 (E8 §12): payment-method creation caps at 10, same
    /// semantics as addresses.
    #[tokio::test]
    async fn payment_method_create_capped_at_10() {
        let (state, _dir) = test_state().await;
        let mut ids = Vec::new();
        for _ in 0..MAX_PAYMENT_METHODS_PER_USER {
            let (status, Json(created)) =
                create_payment_method(State(state.clone()), auth_u1(), Json(payment_body()))
                    .await
                    .unwrap();
            assert_eq!(status, StatusCode::CREATED);
            ids.push(created.data.id);
        }
        assert_eq!(count_rows(&state, "payment_methods").await, 10);

        let mut over = payment_body();
        over.is_default = Some(true);
        let err = create_payment_method(State(state.clone()), auth_u1(), Json(over))
            .await
            .unwrap_err();
        assert!(
            matches!(&err, ApiError::BadRequest(m) if m.contains("payment method limit reached")),
            "unexpected error: {err:?}"
        );
        assert_eq!(err.status(), StatusCode::BAD_REQUEST);
        assert_eq!(count_rows(&state, "payment_methods").await, 10);
        let Json(list) = list_payment_methods(State(state.clone()), auth_u1())
            .await
            .unwrap();
        assert_eq!(list.data.iter().filter(|p| p.is_default).count(), 1);
        assert_eq!(list.data[0].id, ids[0]); // original default untouched

        // Set-default still works at cap; delete frees a slot.
        let Json(def) =
            set_default_payment_method(State(state.clone()), auth_u1(), Path(ids[1].clone()))
                .await
                .unwrap();
        assert!(def.data.is_default);
        let _ = delete_payment_method(State(state.clone()), auth_u1(), Path(ids[0].clone()))
            .await
            .unwrap();
        let _ = create_payment_method(State(state.clone()), auth_u1(), Json(payment_body()))
            .await
            .unwrap();
        assert_eq!(count_rows(&state, "payment_methods").await, 10);
        assert!(
            create_payment_method(State(state.clone()), auth_u1(), Json(payment_body()))
                .await
                .is_err()
        );
    }

    /// Loop 17: the cap check reads the count inside the
    /// `BEGIN IMMEDIATE` tx, so parallel creates serialise — with one
    /// slot free, exactly one of N concurrent creates wins and the
    /// rest get the clean 400, never an over-cap row or a 500.
    #[tokio::test]
    async fn parallel_creates_cannot_exceed_caps() {
        let (state, _dir) = test_state().await;
        for _ in 0..(MAX_ADDRESSES_PER_USER - 1) {
            let _ = create_address(State(state.clone()), auth_u1(), Json(full_address()))
                .await
                .unwrap();
        }
        let mut handles = Vec::new();
        for _ in 0..8 {
            let s = state.clone();
            handles.push(tokio::spawn(async move {
                create_address(State(s), auth_u1(), Json(full_address())).await
            }));
        }
        let (mut ok, mut capped) = (0, 0);
        for h in handles {
            match h.await.unwrap() {
                Ok(_) => ok += 1,
                Err(ApiError::BadRequest(_)) => capped += 1,
                Err(e) => panic!("unexpected error from parallel create: {e:?}"),
            }
        }
        assert_eq!((ok, capped), (1, 7));
        assert_eq!(count_rows(&state, "addresses").await, 20);

        for _ in 0..(MAX_PAYMENT_METHODS_PER_USER - 1) {
            let _ = create_payment_method(State(state.clone()), auth_u1(), Json(payment_body()))
                .await
                .unwrap();
        }
        let mut handles = Vec::new();
        for _ in 0..6 {
            let s = state.clone();
            handles.push(tokio::spawn(async move {
                create_payment_method(State(s), auth_u1(), Json(payment_body())).await
            }));
        }
        let (mut ok, mut capped) = (0, 0);
        for h in handles {
            match h.await.unwrap() {
                Ok(_) => ok += 1,
                Err(ApiError::BadRequest(_)) => capped += 1,
                Err(e) => panic!("unexpected error from parallel create: {e:?}"),
            }
        }
        assert_eq!((ok, capped), (1, 5));
        assert_eq!(count_rows(&state, "payment_methods").await, 10);
    }

    #[tokio::test]
    async fn address_payment_prefs_write_churn_cap_l20() {
        // Loop 20 (E8 §4): address/payment create+delete cycles and
        // notification-prefs share the 120/min write-churn bucket;
        // the 20/10 row caps never bound a cycle. Unique user ids
        // so the process-global limiter cannot collide.
        let (state, _dir) = test_state().await;
        for (id, email) in [
            ("l20-addr", "l20a@t"),
            ("l20-pay", "l20p@t"),
            ("l20-acct-other", "l20o@t"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'L20', 'buyer')",
            )
            .bind(id)
            .bind(email)
            .execute(&state.pool)
            .await
            .unwrap();
        }
        let mk = |id: &str, email: &str| AuthUser {
            user_id: id.into(),
            email: email.into(),
            role: "buyer".into(),
        };
        let addr_auth = mk("l20-addr", "l20a@t");
        // 60 create+delete cycles = exactly 120 writes.
        for _ in 0..60 {
            let (_, Json(created)) = create_address(
                State(state.clone()),
                addr_auth.clone(),
                Json(full_address()),
            )
            .await
            .unwrap();
            let _ = delete_address(
                State(state.clone()),
                addr_auth.clone(),
                Path(created.data.id),
            )
            .await
            .unwrap();
        }
        // Shared bucket: payment create and prefs are now refused.
        let err = create_payment_method(
            State(state.clone()),
            addr_auth.clone(),
            Json(PaymentMethodBody {
                kind: "bkash".into(),
                label: "Bkash".into(),
                last4: Some("1234".into()),
                is_default: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let prefs = || NotificationPreferencesPatch {
            order_updates: Some(true),
            promotions: None,
            messages: None,
            return_requests: None,
            payout_updates: None,
            weekly_summary: None,
        };
        let err =
            update_notification_preferences(State(state.clone()), addr_auth.clone(), Json(prefs()))
                .await
                .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        // Ownership still answers first: a foreign address is 404,
        // not 429, even with the bucket exhausted.
        let (_, Json(foreign)) = create_address(
            State(state.clone()),
            mk("l20-acct-other", "l20o@t"),
            Json(full_address()),
        )
        .await
        .unwrap();
        let err = delete_address(State(state.clone()), addr_auth, Path(foreign.data.id))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::NotFound(_)));
        // Another user writes normally.
        let _ = update_notification_preferences(
            State(state.clone()),
            mk("l20-acct-other", "l20o@t"),
            Json(prefs()),
        )
        .await
        .unwrap();

        // Payment create+delete cycle on its own user: 60 cycles =
        // 120, the next create is 429 and writes nothing.
        let pay_auth = mk("l20-pay", "l20p@t");
        for _ in 0..60 {
            let (_, Json(created)) = create_payment_method(
                State(state.clone()),
                pay_auth.clone(),
                Json(PaymentMethodBody {
                    kind: "bkash".into(),
                    label: "Bkash".into(),
                    last4: Some("1234".into()),
                    is_default: None,
                }),
            )
            .await
            .unwrap();
            let _ = delete_payment_method(
                State(state.clone()),
                pay_auth.clone(),
                Path(created.data.id),
            )
            .await
            .unwrap();
        }
        let err = create_payment_method(
            State(state.clone()),
            pay_auth,
            Json(PaymentMethodBody {
                kind: "bkash".into(),
                label: "Bkash".into(),
                last4: Some("1234".into()),
                is_default: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        let left: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM payment_methods WHERE user_id = 'l20-pay'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(left, 0);
    }
}
