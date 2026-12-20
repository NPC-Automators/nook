//! Live rider tracking V1 + chain of custody — FROZEN spec
//! (2026-12-20, Astra rounds 1-3, `your_files/nook-rider-tracking/
//! MEGA-PLAN.md`). Custody first, map second. Three tables only.
//!
//! Statuses: assigned -> in_custody -> out_for_delivery -> delivered;
//! failed_attempt -> retry / returning -> returned; cancelled.
//! `is_current_stop` is a flag, not a status; there is NO queue
//! position and waiting buyers are never told a stop number.
//! Precise coordinates are returned ONLY to the current-stop buyer
//! (backend withholds; never JS-hide). tracking_session_id rotates on
//! every current-stop activation; location POSTs are per-delivery
//! and session-checked with a conditional forward-only update.
//!
//! OTPs: handover 6d/5min/5att digest bound delivery+rider; buyer
//! optional 6d/30min/5att nonce+HMAC generated at current stop,
//! explicit rider_declared fallback with reason (wrong OTP is a
//! rejected attempt, never a silent fallback); transfer dual-confirm, no OTP, 10min window
//! admin-approved emergency only. Seller-only override is forbidden.
//!
//! State-changing ops accept `Idempotency-Key`: stored on the
//! primary delivery event scoped actor+operation; same key+payload
//! returns the previous result, same key other payload = 409.

use axum::extract::{Path, Request, State};
use axum::http::{HeaderMap, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, patch, post};
use axum::{Json, Router};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{FromRow, SqlitePool};

use crate::auth::{
    derive_buyer_otp, otp_digest, otp_digest_matches, payload_digest, require_role, AuthUser,
};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::ratelimit::check_write_churn;
use crate::state::AppState;

use super::notifications::notify;

/// Feature flag (2026-12-20, Mahin): rider GPS hidden until a
/// logical courier/seller-rider model is decided. Code preserved,
/// NOT commented out. Default OFF; set RIDER_GPS_ENABLED=1 in the
/// backend env + restart to re-enable API (frontend pages must
/// also be un-hidden). While OFF every route below returns
/// 403 feature_disabled before auth/handlers run.
pub fn rider_gps_enabled() -> bool {
    matches!(
        std::env::var("RIDER_GPS_ENABLED").as_deref(),
        Ok("1") | Ok("true") | Ok("TRUE")
    )
}

async fn rider_gps_guard(req: Request, next: Next) -> Response {
    if rider_gps_enabled() {
        next.run(req).await
    } else {
        (
            StatusCode::FORBIDDEN,
            Json(json!({
                "error": {"code": "feature_disabled",
                          "message": "rider live tracking is not available yet"}
            })),
        )
            .into_response()
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        // Seller + membership
        .route("/api/v1/seller/riders/invite", post(invite_store_rider))
        .route("/api/v1/seller/riders", get(list_store_riders))
        .route("/api/v1/seller/riders/:id", patch(patch_store_rider))
        .route(
            "/api/v1/seller/orders/:id/assign-rider",
            post(assign_delivery),
        )
        .route("/api/v1/seller/deliveries", get(list_seller_deliveries))
        .route(
            "/api/v1/seller/deliveries/:id/handover-otp",
            post(generate_handover_otp),
        )
        .route(
            "/api/v1/seller/deliveries/:id/confirm-return",
            post(confirm_return),
        )
        .route(
            "/api/v1/seller/deliveries/:id/cod-receipt",
            post(cod_receipt),
        )
        // Rider
        .route(
            "/api/v1/rider/invitations/:id/accept",
            post(accept_invitation),
        )
        .route("/api/v1/rider/deliveries", get(list_rider_deliveries))
        .route(
            "/api/v1/rider/deliveries/:id/handover",
            post(accept_handover),
        )
        .route("/api/v1/rider/deliveries/:id/current", post(make_current))
        .route("/api/v1/rider/deliveries/:id/location", post(post_location))
        .route(
            "/api/v1/rider/deliveries/:id/complete",
            post(complete_delivery),
        )
        .route("/api/v1/rider/deliveries/:id/fail", post(fail_delivery))
        .route(
            "/api/v1/rider/deliveries/:id/start-return",
            post(start_return),
        )
        .route(
            "/api/v1/rider/deliveries/:id/cod-remittance",
            post(cod_remittance),
        )
        .route(
            "/api/v1/rider/deliveries/:id/accept-transfer",
            post(accept_transfer),
        )
        .route(
            "/api/v1/rider/deliveries/:id/release-transfer",
            post(release_transfer),
        )
        // Buyer (canonical: by order id only)
        .route(
            "/api/v1/buyer/orders/:id/tracking",
            get(buyer_order_tracking),
        )
        .route("/api/v1/buyer/orders/:id/receipt", post(buyer_receipt))
        // Admin
        .route(
            "/api/v1/admin/deliveries/:id/emergency-transfer",
            post(emergency_transfer),
        )
        .route(
            "/api/v1/admin/deliveries/:id/emergency-transfer/cancel",
            post(cancel_emergency_transfer),
        )
        .route(
            "/api/v1/admin/deliveries/:id/override-complete",
            post(admin_override_complete),
        )
        .route("/api/v1/admin/deliveries/:id/timeline", get(admin_timeline))
        .layer(middleware::from_fn(rider_gps_guard))
}

const HANDOVER_OTP_TTL_MS: i64 = 5 * 60 * 1000;
const BUYER_OTP_TTL_MS: i64 = 30 * 60 * 1000;
const TRANSFER_TTL_MS: i64 = 10 * 60 * 1000;
const MAX_OTP_ATTEMPTS: i64 = 5;
const CHECKPOINT_INTERVAL_MS: i64 = 3 * 60 * 1000;
const CUSTODY_STATUSES: [&str; 2] = ["in_custody", "out_for_delivery"];

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}
fn new_id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn random_otp() -> String {
    format!("{:06}", OsRng.next_u32() % 1_000_000)
}
fn not_found() -> ApiError {
    // Foreign ids answer 404: existence is not leaked.
    ApiError::NotFound("record not found".into())
}
fn valid_coords(lat: f64, lng: f64) -> bool {
    lat.is_finite()
        && lng.is_finite()
        && (-90.0..=90.0).contains(&lat)
        && (-180.0..=180.0).contains(&lng)
}

#[derive(Debug, Clone, FromRow)]
struct DeliveryRow {
    id: String,
    order_id: String,
    store_id: String,
    store_rider_id: String,
    rider_user_id: Option<String>,
    status: String,
    is_current_stop: i64,
    tracking_session_id: Option<String>,
    recipient: Option<String>,
    phone: Option<String>,
    address: Option<String>,
    city: Option<String>,
    cod_expected_taka: i64,
    cod_collected_taka: Option<i64>,
    cod_remitted_taka: Option<i64>,
    cod_received_taka: Option<i64>,
    cod_status: String,
    handover_otp_digest: Option<String>,
    handover_otp_expires_at_ms: Option<i64>,
    handover_otp_attempts: i64,
    buyer_otp_nonce: Option<String>,
    buyer_otp_attempts: i64,
    buyer_otp_expires_at_ms: Option<i64>,
    buyer_confirmed_at_ms: Option<i64>,
    delivery_verification: Option<String>,
    failure_reason: Option<String>,
    transfer_release_confirmed_at_ms: Option<i64>,
    transfer_admin_exception_reason: Option<String>,
    transfer_expires_at_ms: Option<i64>,
    pending_store_rider_id: Option<String>,
    pending_rider_user_id: Option<String>,
    last_lat: Option<f64>,
    last_lng: Option<f64>,
    last_accuracy_m: Option<f64>,
    last_location_captured_at_ms: Option<i64>,
    last_location_received_at_ms: Option<i64>,
    last_checkpoint_at_ms: Option<i64>,
    assigned_at_ms: i64,
    picked_up_at_ms: Option<i64>,
    delivered_at_ms: Option<i64>,
    failed_at_ms: Option<i64>,
    returned_at_ms: Option<i64>,
    created_at_ms: i64,
    updated_at_ms: i64,
}

const DELIVERY_COLS: &str = "id, order_id, store_id, store_rider_id, \
    rider_user_id, status, is_current_stop, tracking_session_id, recipient, \
    phone, address, city, cod_expected_taka, cod_collected_taka, \
    cod_remitted_taka, cod_received_taka, cod_status, handover_otp_digest, \
    handover_otp_expires_at_ms, handover_otp_attempts, buyer_otp_nonce, \
    buyer_otp_attempts, buyer_otp_expires_at_ms, buyer_confirmed_at_ms, \
    delivery_verification, failure_reason, \
    transfer_release_confirmed_at_ms, transfer_admin_exception_reason, \
    transfer_expires_at_ms, \
    pending_store_rider_id, pending_rider_user_id, last_lat, last_lng, \
    last_accuracy_m, last_location_captured_at_ms, \
    last_location_received_at_ms, last_checkpoint_at_ms, assigned_at_ms, \
    picked_up_at_ms, delivered_at_ms, failed_at_ms, returned_at_ms, \
    created_at_ms, updated_at_ms";

fn delivery_cols_d() -> String {
    DELIVERY_COLS
        .split(", ")
        .map(|c| format!("d.{}", c.trim()))
        .collect::<Vec<_>>()
        .join(", ")
}

type Tx<'a> = sqlx::Transaction<'a, sqlx::Sqlite>;

async fn fetch_delivery(pool: &SqlitePool, id: &str) -> Result<Option<DeliveryRow>> {
    Ok(sqlx::query_as::<_, DeliveryRow>(&format!(
        "SELECT {DELIVERY_COLS} FROM deliveries WHERE id = ?"
    ))
    .bind(id)
    .fetch_optional(pool)
    .await?)
}
async fn fetch_delivery_tx(tx: &mut Tx<'_>, id: &str) -> Result<Option<DeliveryRow>> {
    Ok(sqlx::query_as::<_, DeliveryRow>(&format!(
        "SELECT {DELIVERY_COLS} FROM deliveries WHERE id = ?"
    ))
    .bind(id)
    .fetch_optional(&mut **tx)
    .await?)
}

/// One ledger event. Idempotency fields are set only on the primary
/// event of a state-changing operation.
#[derive(Default)]
struct Event<'a> {
    actor_type: &'a str,
    from_status: Option<&'a str>,
    to_status: Option<&'a str>,
    lat: Option<f64>,
    lng: Option<f64>,
    accuracy_m: Option<f64>,
    verification_method: Option<&'a str>,
    reason: Option<&'a str>,
    metadata: Option<Value>,
    idempotency: Option<Idem>,
}

#[derive(Clone)]
struct Idem {
    key: String,
    operation: String,
    digest: String,
    result: Value,
}

fn idem_key(headers: &HeaderMap) -> Option<String> {
    headers
        .get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty() && s.len() <= 200)
}

/// If this actor+operation+key already ran: same payload returns the
/// previous result, different payload is a 409. Call inside the tx
/// before mutating.
async fn check_idempotent(
    tx: &mut Tx<'_>,
    state: &AppState,
    actor_user_id: &str,
    operation: &str,
    key: Option<&str>,
    payload: &Value,
) -> Result<Option<Value>> {
    let Some(key) = key else { return Ok(None) };
    let row: Option<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT payload_digest, result_json FROM delivery_events \
         WHERE actor_user_id = ? AND idempotency_operation = ? \
           AND idempotency_key = ?",
    )
    .bind(actor_user_id)
    .bind(operation)
    .bind(key)
    .fetch_optional(&mut **tx)
    .await?;
    match row {
        None => Ok(None),
        Some((digest, result)) => {
            let expected = payload_digest(state, operation, &payload.to_string());
            if digest.as_deref() != Some(expected.as_str()) {
                return Err(ApiError::Conflict(
                    "Idempotency-Key already used with a different payload".into(),
                ));
            }
            Ok(result.and_then(|r| serde_json::from_str(&r).ok()))
        }
    }
}

fn make_idem(
    state: &AppState,
    headers: &HeaderMap,
    operation: &str,
    payload: &Value,
    result: Value,
) -> Option<Idem> {
    idem_key(headers).map(|key| Idem {
        key,
        operation: operation.to_string(),
        digest: payload_digest(state, operation, &payload.to_string()),
        result,
    })
}

async fn insert_event(
    tx: &mut Tx<'_>,
    delivery_id: &str,
    event_type: &str,
    actor_user_id: Option<&str>,
    ev: Event<'_>,
) -> Result<()> {
    let now = now_ms();
    let (idem_key, idem_op, digest, result) = match &ev.idempotency {
        Some(i) => (
            Some(i.key.as_str()),
            Some(i.operation.as_str()),
            Some(i.digest.as_str()),
            Some(i.result.to_string()),
        ),
        None => (None, None, None, None),
    };
    sqlx::query(
        "INSERT INTO delivery_events (id, delivery_id, event_seq, event_type, \
         actor_user_id, actor_type, from_status, to_status, latitude, \
         longitude, accuracy_m, verification_method, reason, metadata_json, \
         idempotency_key, idempotency_operation, payload_digest, result_json, \
         event_at_ms, created_at_ms) \
         VALUES (?, ?, (SELECT COALESCE(MAX(event_seq), 0) + 1 \
                        FROM delivery_events WHERE delivery_id = ?), \
                 ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(new_id())
    .bind(delivery_id)
    .bind(delivery_id)
    .bind(event_type)
    .bind(actor_user_id)
    .bind(if ev.actor_type.is_empty() {
        "system"
    } else {
        ev.actor_type
    })
    .bind(ev.from_status)
    .bind(ev.to_status)
    .bind(ev.lat)
    .bind(ev.lng)
    .bind(ev.accuracy_m)
    .bind(ev.verification_method)
    .bind(ev.reason)
    .bind(ev.metadata.map(|m| m.to_string()))
    .bind(idem_key)
    .bind(idem_op)
    .bind(digest)
    .bind(result)
    .bind(now)
    .bind(now)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

async fn own_store_id(pool: &SqlitePool, user: &AuthUser) -> Result<String> {
    require_role(user, &["seller", "admin"])?;
    let id: Option<String> = sqlx::query_scalar("SELECT id FROM stores WHERE owner_user_id = ?")
        .bind(&user.user_id)
        .fetch_optional(pool)
        .await?;
    id.ok_or_else(|| ApiError::NotFound("no store registered for this account".into()))
}

async fn order_buyer(
    pool: &SqlitePool,
    order_id: &str,
) -> Result<Option<(String, String, String)>> {
    Ok(sqlx::query_as::<_, (String, String, String)>(
        "SELECT user_id, order_number, status FROM orders WHERE id = ?",
    )
    .bind(order_id)
    .fetch_optional(pool)
    .await?)
}

async fn rider_display_name(pool: &SqlitePool, store_rider_id: &str) -> String {
    sqlx::query_scalar::<_, String>("SELECT display_name FROM store_riders WHERE id = ?")
        .bind(store_rider_id)
        .fetch_optional(pool)
        .await
        .ok()
        .flatten()
        .unwrap_or_else(|| "Rider".to_string())
}

#[allow(clippy::too_many_arguments)]
async fn notify_best_effort(
    pool: &SqlitePool,
    user_id: &str,
    title: &str,
    body: &str,
    order_id: Option<&str>,
    target_url: Option<&str>,
    template_key: &str,
    params: Value,
) {
    let _ = notify(
        pool,
        user_id,
        "order",
        title,
        body,
        order_id,
        target_url,
        Some(template_key),
        &params,
    )
    .await;
}

fn cod_discrepancy(d: &DeliveryRow) -> Option<i64> {
    match (d.cod_collected_taka, d.cod_received_taka) {
        (Some(c), Some(r)) => Some(c - r),
        _ => None,
    }
}

fn delivery_view(d: &DeliveryRow, order_number: Option<&str>) -> Value {
    json!({
        "id": d.id,
        "order_id": d.order_id,
        "order_number": order_number,
        "store_id": d.store_id,
        "store_rider_id": d.store_rider_id,
        "status": d.status,
        "is_current_stop": d.is_current_stop == 1,
        "recipient": d.recipient,
        "phone": d.phone,
        "address": d.address,
        "city": d.city,
        "cod_expected_taka": d.cod_expected_taka,
        "cod_amount_taka": d.cod_expected_taka,
        "cod_collected_taka": d.cod_collected_taka,
        "cod_remitted_taka": d.cod_remitted_taka,
        "cod_received_taka": d.cod_received_taka,
        "cod_discrepancy_taka": cod_discrepancy(d),
        "cod_status": d.cod_status,
        "delivery_verification": d.delivery_verification,
        "failure_reason": d.failure_reason,
        "transfer_pending": d.pending_store_rider_id.is_some(),
        "created_at_ms": d.created_at_ms,
        "updated_at_ms": d.updated_at_ms,
        "assigned_at_ms": d.assigned_at_ms,
        "picked_up_at_ms": d.picked_up_at_ms,
        "delivered_at_ms": d.delivered_at_ms,
        "failed_at_ms": d.failed_at_ms,
        "returned_at_ms": d.returned_at_ms,
    })
}

/// Clear current-stop tracking (session + buyer OTP invalidated).
/// Caller sets the new status in the same UPDATE where needed; this
/// helper is for the *previous* current delivery being displaced.
async fn clear_current_tx(
    tx: &mut Tx<'_>,
    prev: &DeliveryRow,
    actor_user_id: &str,
    actor_type: &str,
) -> Result<()> {
    sqlx::query(
        "UPDATE deliveries SET is_current_stop = 0, tracking_session_id = NULL, \
         tracking_stopped_at_ms = ?, buyer_otp_nonce = NULL, \
         buyer_otp_expires_at_ms = NULL, \
         status = CASE WHEN status = 'out_for_delivery' THEN 'in_custody' \
                       ELSE status END, \
         last_lat = NULL, last_lng = NULL, last_accuracy_m = NULL, \
         last_location_captured_at_ms = NULL, \
         last_location_received_at_ms = NULL, updated_at_ms = ? \
         WHERE id = ?",
    )
    .bind(now_ms())
    .bind(now_ms())
    .bind(&prev.id)
    .execute(&mut **tx)
    .await?;
    insert_event(
        tx,
        &prev.id,
        "CURRENT_STOP_STOPPED",
        Some(actor_user_id),
        Event {
            actor_type,
            from_status: Some(&prev.status),
            to_status: Some(if prev.status == "out_for_delivery" {
                "in_custody"
            } else {
                &prev.status
            }),
            ..Default::default()
        },
    )
    .await
}

fn ensure_no_pending_transfer(d: &DeliveryRow) -> Result<()> {
    if d.pending_store_rider_id.is_some() {
        return Err(ApiError::Conflict(
            "an emergency transfer is pending for this delivery".into(),
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Seller: rider membership, assignment, handover OTP, return, COD receipt
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Serialize)]
struct InviteRiderRequest {
    email: String,
    display_name: Option<String>,
    phone: Option<String>,
    vehicle_type: Option<String>,
    vehicle_number: Option<String>,
}

fn valid_email(email: &str) -> bool {
    let mut parts = email.split('@');
    matches!((parts.next(), parts.next(), parts.next()),
        (Some(local), Some(domain), None)
            if !local.is_empty() && domain.contains('.')
               && !email.chars().any(|c| c.is_whitespace()))
}

async fn invite_store_rider(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(req): Json<InviteRiderRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    let email = req.email.trim().to_lowercase();
    if !valid_email(&email) {
        return Err(ApiError::BadRequest(
            "a valid rider email is required".into(),
        ));
    }
    if let Some(v) = req.vehicle_type.as_deref() {
        if !matches!(
            v,
            "motorcycle" | "bicycle" | "car" | "van" | "walking" | "other"
        ) {
            return Err(ApiError::BadRequest("unknown vehicle_type".into()));
        }
    }
    let display_name = req
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| email.split('@').next().unwrap_or("Rider").to_string());
    let linked_user: Option<(String, String)> =
        sqlx::query_as("SELECT id, name FROM users WHERE lower(email) = ?")
            .bind(&email)
            .fetch_optional(&state.pool)
            .await?;

    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let existing: Option<(String, String)> = sqlx::query_as(
        "SELECT id, status FROM store_riders WHERE store_id = ? AND invited_email = ?",
    )
    .bind(&store_id)
    .bind(&email)
    .fetch_optional(&mut *tx)
    .await?;
    let now = now_ms();
    let rider_id = match existing {
        Some((id, status)) if status == "removed" => {
            sqlx::query(
                "UPDATE store_riders SET status = 'invited', user_id = ?, \
                 display_name = ?, phone = ?, vehicle_type = ?, \
                 vehicle_number = ?, invited_by_user_id = ?, \
                 accepted_at_ms = NULL, updated_at_ms = ? WHERE id = ?",
            )
            .bind(linked_user.as_ref().map(|u| &u.0))
            .bind(&display_name)
            .bind(req.phone.as_deref())
            .bind(req.vehicle_type.as_deref())
            .bind(req.vehicle_number.as_deref())
            .bind(&auth.user_id)
            .bind(now)
            .bind(&id)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::Conflict("rider already linked to this store".into()))?;
            id
        }
        Some(_) => {
            return Err(ApiError::Conflict(
                "this email is already a rider of your store".into(),
            ))
        }
        None => {
            let id = new_id();
            sqlx::query(
                "INSERT INTO store_riders (id, store_id, user_id, invited_email, \
                 display_name, phone, vehicle_type, vehicle_number, status, \
                 invited_by_user_id, created_at_ms, updated_at_ms) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'invited', ?, ?, ?)",
            )
            .bind(&id)
            .bind(&store_id)
            .bind(linked_user.as_ref().map(|u| &u.0))
            .bind(&email)
            .bind(&display_name)
            .bind(req.phone.as_deref())
            .bind(req.vehicle_type.as_deref())
            .bind(req.vehicle_number.as_deref())
            .bind(&auth.user_id)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(|_| ApiError::Conflict("rider already linked to this store".into()))?;
            id
        }
    };
    tx.commit().await?;

    if let Some((uid, _)) = &linked_user {
        let store_name: String = sqlx::query_scalar("SELECT name FROM stores WHERE id = ?")
            .bind(&store_id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten()
            .unwrap_or_else(|| "A store".to_string());
        notify_best_effort(
            &state.pool,
            uid,
            &format!("{store_name} invited you to deliver"),
            "Accept the invitation to start receiving deliveries.",
            None,
            Some("/rider.html"),
            "rider_invited",
            json!({"store": store_name}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(json!({
        "id": rider_id, "store_id": store_id, "invited_email": email,
        "display_name": display_name, "status": "invited",
        "account_linked": linked_user.is_some(),
    }))))
}

#[allow(clippy::type_complexity)]
async fn list_store_riders(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let store_id = own_store_id(&state.pool, &auth).await?;
    let rows: Vec<(
        String,
        Option<String>,
        String,
        String,
        Option<String>,
        Option<String>,
        Option<String>,
        String,
    )> = sqlx::query_as(
        "SELECT id, user_id, invited_email, display_name, phone, \
         vehicle_type, vehicle_number, status FROM store_riders \
         WHERE store_id = ? AND status != 'removed' ORDER BY created_at_ms",
    )
    .bind(&store_id)
    .fetch_all(&state.pool)
    .await?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(
            |(id, user_id, email, name, phone, vehicle, plate, status)| {
                json!({"id": id, "user_id": user_id, "invited_email": email,
                   "display_name": name, "phone": phone,
                   "vehicle_type": vehicle, "vehicle_number": plate,
                   "status": status})
            },
        )
        .collect();
    Ok(Json(ApiResponse::new(json!({"items": items}))))
}

#[derive(Debug, Deserialize)]
struct PatchRiderRequest {
    status: Option<String>,
    display_name: Option<String>,
    phone: Option<String>,
    vehicle_type: Option<String>,
    vehicle_number: Option<String>,
}

async fn patch_store_rider(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<PatchRiderRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    if let Some(s) = req.status.as_deref() {
        if !matches!(s, "active" | "suspended" | "removed") {
            return Err(ApiError::BadRequest(
                "status must be active, suspended or removed".into(),
            ));
        }
    }
    if let Some(v) = req.vehicle_type.as_deref() {
        if !matches!(
            v,
            "motorcycle" | "bicycle" | "car" | "van" | "walking" | "other"
        ) {
            return Err(ApiError::BadRequest("unknown vehicle_type".into()));
        }
    }
    // Suspending/removing never erases custody: in-flight deliveries
    // stay with the rider (blocked from new handovers by status).
    let updated = sqlx::query(
        "UPDATE store_riders SET status = COALESCE(?, status), \
         display_name = COALESCE(?, display_name), \
         phone = COALESCE(?, phone), \
         vehicle_type = COALESCE(?, vehicle_type), \
         vehicle_number = COALESCE(?, vehicle_number), updated_at_ms = ? \
         WHERE id = ? AND store_id = ? AND status != 'invited'",
    )
    .bind(req.status.as_deref())
    .bind(
        req.display_name
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty()),
    )
    .bind(req.phone.as_deref())
    .bind(req.vehicle_type.as_deref())
    .bind(req.vehicle_number.as_deref())
    .bind(now_ms())
    .bind(&id)
    .bind(&store_id)
    .execute(&state.pool)
    .await?;
    if updated.rows_affected() == 0 {
        return Err(not_found());
    }
    let row: (String, String) =
        sqlx::query_as("SELECT display_name, status FROM store_riders WHERE id = ?")
            .bind(&id)
            .fetch_one(&state.pool)
            .await?;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "display_name": row.0, "status": row.1,
    }))))
}

#[derive(Debug, Deserialize, Serialize)]
struct AssignDeliveryRequest {
    store_rider_id: String,
}

#[allow(clippy::type_complexity)]
async fn assign_delivery(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(order_id): Path<String>,
    Json(req): Json<AssignDeliveryRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    let payload = json!({"order_id": order_id, "store_rider_id": req.store_rider_id});

    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "assign-rider",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let order: Option<(
        String,
        String,
        String,
        i64,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
        Option<String>,
    )> = sqlx::query_as(
        "SELECT user_id, order_number, status, total, payment_method, \
         recipient, phone, address, city FROM orders \
         WHERE id = ? AND store_id = ? AND deleted = 0",
    )
    .bind(&order_id)
    .bind(&store_id)
    .fetch_optional(&mut *tx)
    .await?;
    let (
        buyer_id,
        order_number,
        order_status,
        total,
        payment_method,
        recipient,
        phone,
        address,
        city,
    ) = order.ok_or_else(not_found)?;
    if !matches!(order_status.as_str(), "confirmed" | "shipped") {
        return Err(ApiError::Conflict(format!(
            "order is {order_status}; a rider can only be assigned to a confirmed or shipped order"
        )));
    }
    let rider: Option<(Option<String>, String, String)> = sqlx::query_as(
        "SELECT user_id, display_name, status FROM store_riders \
         WHERE id = ? AND store_id = ?",
    )
    .bind(&req.store_rider_id)
    .bind(&store_id)
    .fetch_optional(&mut *tx)
    .await?;
    let (rider_user_id, rider_name, rider_status) = rider.ok_or_else(not_found)?;
    if rider_status != "active" {
        return Err(ApiError::Conflict(
            "rider has not accepted the invitation yet".into(),
        ));
    }
    if rider_user_id.as_deref() == Some(buyer_id.as_str()) {
        return Err(ApiError::Conflict(
            "a rider cannot deliver their own order".into(),
        ));
    }
    // Pre-custody reassignment updates the assigned delivery;
    // post-custody reassignment is emergency-transfer only.
    let live: Option<DeliveryRow> = sqlx::query_as::<_, DeliveryRow>(&format!(
        "SELECT {DELIVERY_COLS} FROM deliveries WHERE order_id = ? \
         AND status IN ('assigned','in_custody','out_for_delivery',\
                        'failed_attempt','returning') LIMIT 1"
    ))
    .bind(&order_id)
    .fetch_optional(&mut *tx)
    .await?;
    let now = now_ms();
    let self_delivery = rider_user_id.as_deref() == Some(auth.user_id.as_str());
    let (delivery_id, event_type) = match live {
        Some(d) if d.status == "assigned" => {
            if d.store_rider_id == req.store_rider_id {
                let view = delivery_view(&d, Some(&order_number));
                return Ok(Json(ApiResponse::new(view)));
            }
            sqlx::query(
                "UPDATE deliveries SET store_rider_id = ?, rider_user_id = ?, \
                 handover_otp_digest = NULL, handover_otp_expires_at_ms = NULL, \
                 handover_otp_attempts = 0, assigned_at_ms = ?, \
                 updated_at_ms = ? WHERE id = ?",
            )
            .bind(&req.store_rider_id)
            .bind(rider_user_id.as_deref())
            .bind(now)
            .bind(now)
            .bind(&d.id)
            .execute(&mut *tx)
            .await?;
            (d.id, "RIDER_REASSIGNED")
        }
        Some(_) => {
            return Err(ApiError::Conflict(
                "parcel already in custody; use admin emergency transfer".into(),
            ))
        }
        None => {
            let delivery_id = new_id();
            let cod = if payment_method.as_deref() == Some("cod") {
                total.max(0)
            } else {
                0
            };
            sqlx::query(
                "INSERT INTO deliveries (id, order_id, store_id, store_rider_id, \
                 rider_user_id, status, recipient, phone, address, city, \
                 cod_expected_taka, cod_status, assigned_at_ms, \
                 created_at_ms, updated_at_ms) \
                 VALUES (?, ?, ?, ?, ?, 'assigned', ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            )
            .bind(&delivery_id)
            .bind(&order_id)
            .bind(&store_id)
            .bind(&req.store_rider_id)
            .bind(rider_user_id.as_deref())
            .bind(recipient.as_deref())
            .bind(phone.as_deref())
            .bind(address.as_deref())
            .bind(city.as_deref())
            .bind(cod)
            .bind(if cod > 0 { "pending" } else { "not_applicable" })
            .bind(now)
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await?;
            (delivery_id, "RIDER_ASSIGNED")
        }
    };
    let d = fetch_delivery_tx(&mut tx, &delivery_id)
        .await?
        .ok_or_else(not_found)?;
    let mut view = delivery_view(&d, Some(&order_number));
    view["rider_display_name"] = json!(rider_name);
    insert_event(
        &mut tx,
        &delivery_id,
        event_type,
        Some(&auth.user_id),
        Event {
            actor_type: "seller",
            to_status: Some("assigned"),
            metadata: Some(json!({"store_rider_id": req.store_rider_id,
                                  "seller_self": self_delivery})),
            idempotency: make_idem(&state, &headers, "assign-rider", &payload, view.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;

    if let Some(uid) = &rider_user_id {
        notify_best_effort(
            &state.pool,
            uid,
            &format!("New delivery assigned: order {order_number}"),
            "Open the rider page to accept the parcel from the seller.",
            Some(&order_id),
            Some("/rider.html"),
            "delivery_assigned_rider",
            json!({"order_number": order_number}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(view)))
}

#[allow(clippy::type_complexity)]
async fn list_seller_deliveries(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let store_id = own_store_id(&state.pool, &auth).await?;
    let rows: Vec<(String, String, String, i64, i64, String, String, String)> = sqlx::query_as(
        "SELECT d.id, d.order_id, d.status, d.is_current_stop, \
             d.cod_expected_taka, o.order_number, sr.display_name, d.cod_status \
             FROM deliveries d \
             JOIN orders o ON o.id = d.order_id \
             JOIN store_riders sr ON sr.id = d.store_rider_id \
             WHERE d.store_id = ? ORDER BY d.created_at_ms DESC LIMIT 100",
    )
    .bind(&store_id)
    .fetch_all(&state.pool)
    .await?;
    let items: Vec<Value> = rows
        .into_iter()
        .map(
            |(id, order_id, status, current, cod, number, rider, cod_status)| {
                json!({"id": id, "order_id": order_id, "order_number": number,
                   "status": status, "is_current_stop": current == 1,
                   "cod_expected_taka": cod, "cod_amount_taka": cod,
                   "cod_status": cod_status, "rider_display_name": rider})
            },
        )
        .collect();
    Ok(Json(ApiResponse::new(json!({"items": items}))))
}

async fn generate_handover_otp(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if d.store_id != store_id {
        return Err(not_found());
    }
    if d.status != "assigned" {
        return Err(ApiError::Conflict(
            "handover OTP is only for an assigned delivery awaiting pickup".into(),
        ));
    }
    let otp = random_otp();
    let expires = now_ms() + HANDOVER_OTP_TTL_MS;
    sqlx::query(
        "UPDATE deliveries SET handover_otp_digest = ?, \
         handover_otp_expires_at_ms = ?, handover_otp_attempts = 0, \
         updated_at_ms = ? WHERE id = ?",
    )
    .bind(otp_digest(&state, "handover", &id, &otp))
    .bind(expires)
    .bind(now_ms())
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // Plaintext to the seller only, exactly once (this response).
    Ok(Json(ApiResponse::new(json!({
        "delivery_id": id, "otp": otp, "expires_at_ms": expires,
    }))))
}

#[derive(Debug, Deserialize, Serialize)]
struct ReasonRequest {
    reason: Option<String>,
}

async fn confirm_return(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<ReasonRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let store_id = own_store_id(&state.pool, &auth).await?;
    let payload = json!({"delivery_id": id, "reason": req.reason});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "confirm-return",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if d.store_id != store_id {
        return Err(not_found());
    }
    if d.status != "returning" {
        return Err(ApiError::Conflict(format!(
            "delivery is {}, not returning",
            d.status
        )));
    }
    let now = now_ms();
    sqlx::query(
        "UPDATE deliveries SET status = 'returned', is_current_stop = 0, \
         tracking_session_id = NULL, buyer_otp_nonce = NULL, \
         returned_at_ms = ?, updated_at_ms = ? WHERE id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "returned"});
    insert_event(
        &mut tx,
        &id,
        "PARCEL_RETURNED",
        Some(&auth.user_id),
        Event {
            actor_type: "seller",
            from_status: Some("returning"),
            to_status: Some("returned"),
            reason: req.reason.as_deref(),
            idempotency: make_idem(&state, &headers, "confirm-return", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(result)))
}

#[derive(Debug, Deserialize, Serialize)]
struct CodAmountRequest {
    amount_taka: i64,
    reason: Option<String>,
}

async fn cod_receipt(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<CodAmountRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    if req.amount_taka < 0 {
        return Err(ApiError::BadRequest(
            "amount_taka cannot be negative".into(),
        ));
    }
    let store_id = own_store_id(&state.pool, &auth).await?;
    let payload = json!({"delivery_id": id, "amount_taka": req.amount_taka});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "cod-receipt",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if d.store_id != store_id {
        return Err(not_found());
    }
    if d.status != "delivered" {
        return Err(ApiError::Conflict(
            "COD receipt is only for a delivered parcel".into(),
        ));
    }
    let collected = d.cod_collected_taka.unwrap_or(0);
    let discrepancy = collected - req.amount_taka;
    let cod_status = if discrepancy == 0 {
        "received"
    } else {
        "discrepancy"
    };
    let now = now_ms();
    sqlx::query(
        "UPDATE deliveries SET cod_received_taka = ?, cod_received_at_ms = ?, \
         cod_received_by_user_id = ?, cod_status = ?, updated_at_ms = ? \
         WHERE id = ?",
    )
    .bind(req.amount_taka)
    .bind(now)
    .bind(&auth.user_id)
    .bind(cod_status)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "cod_status": cod_status,
                        "cod_received_taka": req.amount_taka,
                        "cod_discrepancy_taka": discrepancy});
    insert_event(
        &mut tx,
        &id,
        "COD_RECEIVED_CONFIRMED",
        Some(&auth.user_id),
        Event {
            actor_type: "seller",
            reason: req.reason.as_deref(),
            metadata: Some(json!({"expected_taka": d.cod_expected_taka,
                "collected_taka": collected,
                "remitted_taka": d.cod_remitted_taka,
                "received_taka": req.amount_taka,
                "discrepancy_taka": discrepancy})),
            idempotency: make_idem(&state, &headers, "cod-receipt", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    if discrepancy != 0 {
        insert_event(
            &mut tx,
            &id,
            "COD_DISCREPANCY_REPORTED",
            Some(&auth.user_id),
            Event {
                actor_type: "seller",
                metadata: Some(json!({"discrepancy_taka": discrepancy})),
                ..Default::default()
            },
        )
        .await?;
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(result)))
}

// ---------------------------------------------------------------------------
// Rider: invitations, handover, current stop, location, finish, COD,
// emergency-transfer acceptance
// ---------------------------------------------------------------------------

/// Caller's membership owning this delivery, else 404. Suspended
/// mid-custody keeps custody; new handovers check status separately.
async fn rider_delivery(
    tx: &mut Tx<'_>,
    auth: &AuthUser,
    delivery_id: &str,
) -> Result<(DeliveryRow, String)> {
    let d = fetch_delivery_tx(tx, delivery_id)
        .await?
        .ok_or_else(not_found)?;
    let membership: Option<(String, String)> =
        sqlx::query_as("SELECT id, status FROM store_riders WHERE id = ? AND user_id = ?")
            .bind(&d.store_rider_id)
            .bind(&auth.user_id)
            .fetch_optional(&mut **tx)
            .await?;
    let (_, status) = membership.ok_or_else(not_found)?;
    Ok((d, status))
}

async fn accept_invitation(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let row: Option<(String, Option<String>, String, String)> = sqlx::query_as(
        "SELECT invited_email, user_id, status, store_id FROM store_riders WHERE id = ?",
    )
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    let (invited_email, linked_user, status, store_id) = row.ok_or_else(not_found)?;
    if invited_email != auth.email.trim().to_lowercase() {
        return Err(not_found());
    }
    if let Some(uid) = &linked_user {
        if uid != &auth.user_id {
            return Err(not_found());
        }
    }
    if status != "invited" {
        return Err(ApiError::Conflict(format!(
            "invitation is {status}, not pending"
        )));
    }
    let now = now_ms();
    sqlx::query(
        "UPDATE store_riders SET user_id = ?, status = 'active', \
         accepted_at_ms = ?, updated_at_ms = ? WHERE id = ?",
    )
    .bind(&auth.user_id)
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await
    .map_err(|_| ApiError::Conflict("already a rider of this store".into()))?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "id": id, "store_id": store_id, "status": "active",
    }))))
}

async fn list_rider_deliveries(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let invitations: Vec<(String, String, String)> = sqlx::query_as(
        "SELECT sr.id, sr.store_id, s.name FROM store_riders sr \
         JOIN stores s ON s.id = sr.store_id \
         WHERE sr.invited_email = ? AND sr.status = 'invited' \
         ORDER BY sr.created_at_ms",
    )
    .bind(auth.email.trim().to_lowercase())
    .fetch_all(&state.pool)
    .await?;
    // Custody + assigned + failed (retry/return) + delivered awaiting
    // COD remittance + pending emergency transfers TO this rider.
    let rows: Vec<DeliveryRow> = sqlx::query_as::<_, DeliveryRow>(&format!(
        "SELECT {DELIVERY_COLS} FROM deliveries \
         WHERE (rider_user_id = ? AND status IN \
                ('assigned','in_custody','out_for_delivery','failed_attempt',\
                 'returning')) \
            OR (rider_user_id = ? AND status = 'delivered' \
                AND cod_status IN ('collected','discrepancy')) \
            OR pending_rider_user_id = ? \
         ORDER BY is_current_stop DESC, assigned_at_ms"
    ))
    .bind(&auth.user_id)
    .bind(&auth.user_id)
    .bind(&auth.user_id)
    .fetch_all(&state.pool)
    .await?;
    let mut deliveries = Vec::new();
    for d in &rows {
        let order_number = order_buyer(&state.pool, &d.order_id)
            .await
            .ok()
            .flatten()
            .map(|o| o.1);
        let store_name: Option<String> = sqlx::query_scalar("SELECT name FROM stores WHERE id = ?")
            .bind(&d.store_id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten();
        let mut view = delivery_view(d, order_number.as_deref());
        view["store_name"] = json!(store_name);
        // Session id only to the rider who owns the current stop.
        view["tracking_session_id"] = if d.is_current_stop == 1
            && d.rider_user_id.as_deref() == Some(auth.user_id.as_str())
        {
            json!(d.tracking_session_id)
        } else {
            Value::Null
        };
        view["pending_transfer_to_me"] =
            json!(d.pending_rider_user_id.as_deref() == Some(auth.user_id.as_str()));
        view["pending_transfer_from_me"] = json!(
            d.rider_user_id.as_deref() == Some(auth.user_id.as_str())
                && d.pending_rider_user_id.is_some()
                && d.transfer_release_confirmed_at_ms.is_none()
        );
        deliveries.push(view);
    }
    let invitations: Vec<Value> = invitations
        .into_iter()
        .map(|(id, store_id, store_name)| {
            json!({"id": id, "store_id": store_id, "store_name": store_name})
        })
        .collect();
    Ok(Json(ApiResponse::new(json!({
        "invitations": invitations,
        "deliveries": deliveries,
    }))))
}

#[derive(Debug, Deserialize, Serialize)]
struct HandoverRequest {
    otp: String,
    lat: Option<f64>,
    lng: Option<f64>,
    accuracy_m: Option<f64>,
}

async fn accept_handover(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<HandoverRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    if let (Some(lat), Some(lng)) = (req.lat, req.lng) {
        if !valid_coords(lat, lng) {
            return Err(ApiError::BadRequest("invalid coordinates".into()));
        }
    }
    let payload = json!({"delivery_id": id});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "handover",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let (d, membership_status) = rider_delivery(&mut tx, &auth, &id).await?;
    if membership_status != "active" {
        return Err(ApiError::Forbidden("rider membership is not active".into()));
    }
    if d.status != "assigned" {
        return Err(ApiError::Conflict(format!(
            "delivery is {}, not awaiting handover",
            d.status
        )));
    }
    let now = now_ms();
    if d.handover_otp_digest.is_none() {
        return Err(ApiError::Conflict(
            "seller has not generated a handover OTP yet".into(),
        ));
    }
    if d.handover_otp_attempts >= MAX_OTP_ATTEMPTS {
        return Err(ApiError::Conflict(
            "too many wrong attempts; ask the seller to generate a new OTP".into(),
        ));
    }
    if d.handover_otp_expires_at_ms.is_none_or(|e| e < now) {
        return Err(ApiError::Conflict(
            "handover OTP expired; ask the seller to generate a new one".into(),
        ));
    }
    let candidate = otp_digest(&state, "handover", &id, req.otp.trim());
    if !otp_digest_matches(d.handover_otp_digest.as_deref(), &candidate) {
        // Failed attempts persist even though the request errors.
        sqlx::query(
            "UPDATE deliveries SET handover_otp_attempts = handover_otp_attempts + 1, \
             updated_at_ms = ? WHERE id = ?",
        )
        .bind(now)
        .bind(&id)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
        return Err(ApiError::BadRequest("wrong handover OTP".into()));
    }
    // Atomic custody transfer: consume OTP once, in_custody (rider
    // selects current stop separately), order -> shipped, ledger.
    let updated = sqlx::query(
        "UPDATE deliveries SET status = 'in_custody', \
         handover_otp_digest = NULL, handover_otp_expires_at_ms = NULL, \
         picked_up_at_ms = ?, updated_at_ms = ? \
         WHERE id = ? AND status = 'assigned'",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() != 1 {
        return Err(ApiError::Conflict("handover already completed".into()));
    }
    sqlx::query(
        "UPDATE orders SET status = 'shipped', updated_at = datetime('now') \
         WHERE id = ? AND status IN ('confirmed', 'shipped')",
    )
    .bind(&d.order_id)
    .execute(&mut *tx)
    .await?;
    let store_owner: Option<Option<String>> =
        sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
            .bind(&d.store_id)
            .fetch_optional(&mut *tx)
            .await?;
    let self_delivery = store_owner.flatten().as_deref() == Some(auth.user_id.as_str());
    let result = json!({"id": id, "status": "in_custody",
                        "is_current_stop": false});
    insert_event(
        &mut tx,
        &id,
        "HANDOVER_VERIFIED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some("assigned"),
            to_status: Some("in_custody"),
            lat: req.lat,
            lng: req.lng,
            accuracy_m: req.accuracy_m,
            verification_method: Some("handover_otp"),
            metadata: Some(json!({"seller_self": self_delivery})),
            idempotency: make_idem(&state, &headers, "handover", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    if self_delivery {
        insert_event(
            &mut tx,
            &id,
            "SELF_DELIVERY_STARTED",
            Some(&auth.user_id),
            Event {
                actor_type: "rider",
                from_status: Some("assigned"),
                to_status: Some("in_custody"),
                ..Default::default()
            },
        )
        .await?;
    }
    if req.lat.is_some() {
        insert_event(
            &mut tx,
            &id,
            "LOCATION_CHECKPOINT",
            Some(&auth.user_id),
            Event {
                actor_type: "rider",
                lat: req.lat,
                lng: req.lng,
                accuracy_m: req.accuracy_m,
                metadata: Some(json!({"at": "handover"})),
                ..Default::default()
            },
        )
        .await?;
        sqlx::query("UPDATE deliveries SET last_checkpoint_at_ms = ? WHERE id = ?")
            .bind(now)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;

    if let Ok(Some((buyer_id, order_number, _))) = order_buyer(&state.pool, &d.order_id).await {
        let rider = rider_display_name(&state.pool, &d.store_rider_id).await;
        notify_best_effort(
            &state.pool,
            &buyer_id,
            &format!("Your order {order_number} is on the way"),
            &format!("{rider} has received your parcel. Track the delivery live."),
            Some(&d.order_id),
            Some(&format!("/track.html?order={}", d.order_id)),
            "delivery_on_the_way",
            json!({"rider": rider, "order_number": order_number}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(result)))
}

async fn make_current(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let payload = json!({"delivery_id": id});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "current",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let (d, _) = rider_delivery(&mut tx, &auth, &id).await?;
    ensure_no_pending_transfer(&d)?;
    if !matches!(
        d.status.as_str(),
        "in_custody" | "out_for_delivery" | "failed_attempt"
    ) {
        return Err(ApiError::Conflict(
            "only a parcel in your custody can be the current stop".into(),
        ));
    }
    if d.is_current_stop == 1 && d.status == "out_for_delivery" {
        return Ok(Json(ApiResponse::new(json!({
            "id": id, "status": "out_for_delivery", "is_current_stop": true,
            "tracking_session_id": d.tracking_session_id,
        }))));
    }
    // Displace the rider's previous current stop (any store).
    let prev: Option<DeliveryRow> = sqlx::query_as::<_, DeliveryRow>(&format!(
        "SELECT {DELIVERY_COLS} FROM deliveries \
         WHERE rider_user_id = ? AND is_current_stop = 1 AND id != ? LIMIT 1"
    ))
    .bind(&auth.user_id)
    .bind(&id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(prev) = prev {
        clear_current_tx(&mut tx, &prev, &auth.user_id, "rider").await?;
    }
    let now = now_ms();
    let session = new_id();
    let nonce = new_id();
    sqlx::query(
        "UPDATE deliveries SET status = 'out_for_delivery', is_current_stop = 1, \
         tracking_session_id = ?, tracking_started_at_ms = ?, \
         tracking_stopped_at_ms = NULL, buyer_otp_nonce = ?, \
         buyer_otp_attempts = 0, buyer_otp_expires_at_ms = ?, \
         last_lat = NULL, last_lng = NULL, last_accuracy_m = NULL, \
         last_location_captured_at_ms = NULL, \
         last_location_received_at_ms = NULL, updated_at_ms = ? \
         WHERE id = ?",
    )
    .bind(&session)
    .bind(now)
    .bind(&nonce)
    .bind(now + BUYER_OTP_TTL_MS)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "out_for_delivery",
                        "is_current_stop": true,
                        "tracking_session_id": session});
    insert_event(
        &mut tx,
        &id,
        "CURRENT_STOP_STARTED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some(&d.status),
            to_status: Some("out_for_delivery"),
            idempotency: make_idem(&state, &headers, "current", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;

    if let Ok(Some((buyer_id, order_number, _))) = order_buyer(&state.pool, &d.order_id).await {
        let rider = rider_display_name(&state.pool, &d.store_rider_id).await;
        notify_best_effort(
            &state.pool,
            &buyer_id,
            "Your delivery is next",
            &format!("{rider} is now heading to you with order {order_number}."),
            Some(&d.order_id),
            Some(&format!("/track.html?order={}", d.order_id)),
            "delivery_next",
            json!({"rider": rider, "order_number": order_number}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(result)))
}

#[derive(Debug, Deserialize)]
struct LocationRequest {
    lat: f64,
    lng: f64,
    accuracy_m: Option<f64>,
    captured_at_ms: i64,
    tracking_session_id: String,
}

async fn post_location(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<LocationRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    if !valid_coords(req.lat, req.lng) {
        return Err(ApiError::BadRequest("invalid coordinates".into()));
    }
    let accuracy = req.accuracy_m.unwrap_or(999.0);
    if !accuracy.is_finite() || accuracy < 0.0 || accuracy > 10_000.0 {
        return Err(ApiError::BadRequest("invalid accuracy_m".into()));
    }
    let now = now_ms();
    if req.captured_at_ms > now + 5 * 60 * 1000 || req.captured_at_ms < now - 24 * 60 * 60 * 1000 {
        return Err(ApiError::BadRequest("captured_at_ms out of range".into()));
    }
    let quality = if accuracy <= 25.0 {
        "good"
    } else if accuracy <= 75.0 {
        "low"
    } else {
        "poor"
    };
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let (d, _) = rider_delivery(&mut tx, &auth, &id).await?;
    ensure_no_pending_transfer(&d)?;
    // Conditional forward-only update: current stop, live session,
    // newer sample. Anything else is rejected, never stored.
    let updated = sqlx::query(
        "UPDATE deliveries SET last_lat = ?, last_lng = ?, \
         last_accuracy_m = ?, last_location_captured_at_ms = ?, \
         last_location_received_at_ms = ? \
         WHERE id = ? AND rider_user_id = ? \
           AND status = 'out_for_delivery' AND is_current_stop = 1 \
           AND tracking_session_id = ? \
           AND (last_location_captured_at_ms IS NULL \
                OR last_location_captured_at_ms < ?)",
    )
    .bind(req.lat)
    .bind(req.lng)
    .bind(accuracy)
    .bind(req.captured_at_ms)
    .bind(now)
    .bind(&id)
    .bind(&auth.user_id)
    .bind(&req.tracking_session_id)
    .bind(req.captured_at_ms)
    .execute(&mut *tx)
    .await?;
    if updated.rows_affected() == 0 {
        let reason = if d.status != "out_for_delivery" || d.is_current_stop != 1 {
            "not_current_stop"
        } else if d.tracking_session_id.as_deref() != Some(req.tracking_session_id.as_str()) {
            "session_mismatch"
        } else {
            "stale_sample"
        };
        return Ok(Json(ApiResponse::new(json!({
            "accepted": false, "reason": reason, "quality": quality,
            "recommended_interval_seconds": 15,
        }))));
    }
    // Sparse checkpoint evidence ~every 3 minutes.
    let checkpoint_due = d
        .last_checkpoint_at_ms
        .is_none_or(|t| now - t >= CHECKPOINT_INTERVAL_MS);
    if checkpoint_due {
        insert_event(
            &mut tx,
            &id,
            "LOCATION_CHECKPOINT",
            Some(&auth.user_id),
            Event {
                actor_type: "rider",
                lat: Some(req.lat),
                lng: Some(req.lng),
                accuracy_m: Some(accuracy),
                ..Default::default()
            },
        )
        .await?;
        sqlx::query("UPDATE deliveries SET last_checkpoint_at_ms = ? WHERE id = ?")
            .bind(now)
            .bind(&id)
            .execute(&mut *tx)
            .await?;
    }
    tx.commit().await?;
    Ok(Json(ApiResponse::new(json!({
        "accepted": true, "quality": quality,
        "recommended_interval_seconds": 15,
    }))))
}

#[derive(Debug, Deserialize, Serialize)]
struct CompleteRequest {
    otp: Option<String>,
    /// Explicit fallback when the buyer cannot provide the code.
    fallback_reason: Option<String>,
    cod_collected_taka: Option<i64>,
}

async fn complete_delivery(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<CompleteRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    if let Some(cod) = req.cod_collected_taka {
        if cod < 0 {
            return Err(ApiError::BadRequest(
                "cod_collected_taka cannot be negative".into(),
            ));
        }
    }
    // Payload digest excludes the OTP value itself.
    let payload = json!({"delivery_id": id,
                         "cod_collected_taka": req.cod_collected_taka,
                         "has_otp": req.otp.as_deref().map(str::trim)
                             .filter(|s| !s.is_empty()).is_some(),
                         "fallback": req.fallback_reason.is_some()});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "complete",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let (d, _) = rider_delivery(&mut tx, &auth, &id).await?;
    ensure_no_pending_transfer(&d)?;
    if !CUSTODY_STATUSES.contains(&d.status.as_str()) {
        return Err(ApiError::Conflict(
            "only a delivery in your custody can be completed".into(),
        ));
    }
    let buyer: Option<String> = sqlx::query_scalar("SELECT user_id FROM orders WHERE id = ?")
        .bind(&d.order_id)
        .fetch_optional(&mut *tx)
        .await?;
    if buyer.as_deref() == Some(auth.user_id.as_str()) {
        return Err(ApiError::Forbidden(
            "you cannot deliver your own order".into(),
        ));
    }
    let now = now_ms();
    let otp = req.otp.as_deref().map(str::trim).filter(|s| !s.is_empty());
    let verification = match otp {
        Some(code) => {
            let nonce = d.buyer_otp_nonce.as_deref().ok_or_else(|| {
                ApiError::Conflict(
                    "no buyer code is active; select the fallback with a reason".into(),
                )
            })?;
            if d.buyer_otp_attempts >= MAX_OTP_ATTEMPTS {
                return Err(ApiError::Conflict(
                    "too many wrong code attempts; use the fallback with a reason".into(),
                ));
            }
            if d.buyer_otp_expires_at_ms.is_none_or(|e| e < now) {
                return Err(ApiError::Conflict(
                    "buyer code expired; ask the buyer to reopen tracking".into(),
                ));
            }
            if derive_buyer_otp(&state, &id, nonce) != code {
                sqlx::query(
                    "UPDATE deliveries SET buyer_otp_attempts = buyer_otp_attempts + 1, \
                     updated_at_ms = ? WHERE id = ?",
                )
                .bind(now)
                .bind(&id)
                .execute(&mut *tx)
                .await?;
                tx.commit().await?;
                // Wrong OTP is a rejected attempt, never silent fallback.
                return Err(ApiError::BadRequest("wrong buyer code".into()));
            }
            "buyer_otp"
        }
        None if d.buyer_confirmed_at_ms.is_some() => "buyer_confirmed",
        None => {
            let reason = req
                .fallback_reason
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.chars().count() <= 500)
                .ok_or_else(|| {
                    ApiError::BadRequest(
                        "buyer code, buyer confirmation, or an explicit fallback reason is required"
                            .into(),
                    )
                })?;
            let _ = reason;
            "rider_declared"
        }
    };
    let cod_collected = req.cod_collected_taka.unwrap_or(d.cod_expected_taka);
    let cod_status = if d.cod_expected_taka == 0 && cod_collected == 0 {
        "not_applicable"
    } else {
        "collected"
    };
    sqlx::query(
        "UPDATE deliveries SET status = 'delivered', is_current_stop = 0, \
         tracking_session_id = NULL, tracking_stopped_at_ms = ?, \
         buyer_otp_nonce = NULL, buyer_otp_expires_at_ms = NULL, \
         delivered_at_ms = ?, delivery_verification = ?, \
         cod_collected_taka = ?, cod_collected_at_ms = ?, cod_status = ?, \
         updated_at_ms = ? WHERE id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(verification)
    .bind(cod_collected)
    .bind(now)
    .bind(cod_status)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE orders SET status = 'delivered', updated_at = datetime('now') \
         WHERE id = ? AND status IN ('confirmed', 'shipped')",
    )
    .bind(&d.order_id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "delivered",
                        "delivery_verification": verification,
                        "cod_collected_taka": cod_collected,
                        "cod_status": cod_status});
    insert_event(
        &mut tx,
        &id,
        "DELIVERY_DECLARED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some(&d.status),
            to_status: Some("delivered"),
            lat: d.last_lat,
            lng: d.last_lng,
            accuracy_m: d.last_accuracy_m,
            verification_method: Some(verification),
            reason: req.fallback_reason.as_deref(),
            metadata: Some(json!({"cod_collected_taka": cod_collected})),
            idempotency: make_idem(&state, &headers, "complete", &payload, result.clone()),
        },
    )
    .await?;
    if cod_collected > 0 || d.cod_expected_taka > 0 {
        insert_event(
            &mut tx,
            &id,
            "COD_COLLECTED_DECLARED",
            Some(&auth.user_id),
            Event {
                actor_type: "rider",
                metadata: Some(json!({"expected_taka": d.cod_expected_taka,
                                      "collected_taka": cod_collected})),
                ..Default::default()
            },
        )
        .await?;
    }
    tx.commit().await?;

    if let Ok(Some((buyer_id, order_number, _))) = order_buyer(&state.pool, &d.order_id).await {
        notify_best_effort(
            &state.pool,
            &buyer_id,
            &format!("Order {order_number} delivered"),
            "Your parcel has been delivered. Thank you for shopping on Nook.",
            Some(&d.order_id),
            Some(&format!("/track.html?order={}", d.order_id)),
            "delivery_completed",
            json!({"order_number": order_number}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(result)))
}

#[derive(Debug, Deserialize, Serialize)]
struct FailRequest {
    reason: String,
}

async fn fail_delivery(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<FailRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let reason = req.reason.trim().to_string();
    if reason.is_empty() || reason.chars().count() > 500 {
        return Err(ApiError::BadRequest(
            "a failure reason (max 500 chars) is required".into(),
        ));
    }
    let payload = json!({"delivery_id": id, "reason": reason});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "fail",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let (d, _) = rider_delivery(&mut tx, &auth, &id).await?;
    ensure_no_pending_transfer(&d)?;
    if !CUSTODY_STATUSES.contains(&d.status.as_str()) {
        return Err(ApiError::Conflict(
            "only a delivery in your custody can be marked failed".into(),
        ));
    }
    let now = now_ms();
    sqlx::query(
        "UPDATE deliveries SET status = 'failed_attempt', is_current_stop = 0, \
         tracking_session_id = NULL, tracking_stopped_at_ms = ?, \
         buyer_otp_nonce = NULL, buyer_otp_expires_at_ms = NULL, \
         failed_at_ms = ?, failure_reason = ?, updated_at_ms = ? WHERE id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(&reason)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "failed_attempt"});
    insert_event(
        &mut tx,
        &id,
        "DELIVERY_FAILED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some(&d.status),
            to_status: Some("failed_attempt"),
            lat: d.last_lat,
            lng: d.last_lng,
            accuracy_m: d.last_accuracy_m,
            reason: Some(&reason),
            idempotency: make_idem(&state, &headers, "fail", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;

    if let Ok(Some((buyer_id, order_number, _))) = order_buyer(&state.pool, &d.order_id).await {
        notify_best_effort(
            &state.pool,
            &buyer_id,
            &format!("Delivery attempt failed for order {order_number}"),
            "The rider could not complete this delivery. The seller will contact you.",
            Some(&d.order_id),
            Some(&format!("/track.html?order={}", d.order_id)),
            "delivery_failed",
            json!({"order_number": order_number}),
        )
        .await;
    }
    let owner: Option<Option<String>> =
        sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
            .bind(&d.store_id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten();
    if let Some(Some(owner_id)) = owner {
        let _ = notify(
            &state.pool,
            &owner_id,
            "order",
            "Delivery attempt failed",
            &format!("Reason: {reason}"),
            Some(&d.order_id),
            Some("/seller-riders.html"),
            None,
            &json!({}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(result)))
}

async fn start_return(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<ReasonRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let payload = json!({"delivery_id": id, "reason": req.reason});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "start-return",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let (d, _) = rider_delivery(&mut tx, &auth, &id).await?;
    ensure_no_pending_transfer(&d)?;
    if !matches!(
        d.status.as_str(),
        "in_custody" | "out_for_delivery" | "failed_attempt"
    ) {
        return Err(ApiError::Conflict(
            "only a parcel in your custody can start returning".into(),
        ));
    }
    let now = now_ms();
    sqlx::query(
        "UPDATE deliveries SET status = 'returning', is_current_stop = 0, \
         tracking_session_id = NULL, tracking_stopped_at_ms = ?, \
         buyer_otp_nonce = NULL, buyer_otp_expires_at_ms = NULL, \
         updated_at_ms = ? WHERE id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "returning"});
    insert_event(
        &mut tx,
        &id,
        "RETURN_STARTED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some(&d.status),
            to_status: Some("returning"),
            reason: req.reason.as_deref(),
            idempotency: make_idem(&state, &headers, "start-return", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(result)))
}

async fn cod_remittance(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<CodAmountRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    if req.amount_taka < 0 {
        return Err(ApiError::BadRequest(
            "amount_taka cannot be negative".into(),
        ));
    }
    let payload = json!({"delivery_id": id, "amount_taka": req.amount_taka});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "cod-remittance",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let (d, _) = rider_delivery(&mut tx, &auth, &id).await?;
    if d.status != "delivered" {
        return Err(ApiError::Conflict(
            "COD remittance is only for a delivered parcel".into(),
        ));
    }
    let collected = d.cod_collected_taka.unwrap_or(0);
    let cod_status = if req.amount_taka == collected {
        "remitted"
    } else {
        "discrepancy"
    };
    let now = now_ms();
    sqlx::query(
        "UPDATE deliveries SET cod_remitted_taka = ?, cod_remitted_at_ms = ?, \
         cod_remitted_by_user_id = ?, cod_status = ?, updated_at_ms = ? \
         WHERE id = ?",
    )
    .bind(req.amount_taka)
    .bind(now)
    .bind(&auth.user_id)
    .bind(cod_status)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "cod_status": cod_status,
                        "cod_remitted_taka": req.amount_taka});
    insert_event(
        &mut tx,
        &id,
        "COD_REMITTED_DECLARED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            reason: req.reason.as_deref(),
            metadata: Some(json!({"expected_taka": d.cod_expected_taka,
                "collected_taka": collected,
                "remitted_taka": req.amount_taka})),
            idempotency: make_idem(&state, &headers, "cod-remittance", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(result)))
}

/// Outgoing rider confirms physical release to incoming rider.
/// Dual-confirm: no OTP exists, admin never receives a secret.
async fn release_transfer(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let payload = json!({"delivery_id": id});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "release-transfer",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if d.rider_user_id.as_deref() != Some(auth.user_id.as_str())
        || d.pending_rider_user_id.is_none()
    {
        return Err(not_found());
    }
    let now = now_ms();
    if d.transfer_expires_at_ms.is_none_or(|e| e < now) {
        return Err(ApiError::Conflict("transfer window expired".into()));
    }
    sqlx::query(
        "UPDATE deliveries SET transfer_release_confirmed_at_ms = ?, \
        transfer_release_confirmed_by_user_id = ?, updated_at_ms = ? WHERE id = ?",
    )
    .bind(now)
    .bind(&auth.user_id)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "release_confirmed": true});
    insert_event(
        &mut tx,
        &id,
        "EMERGENCY_TRANSFER_RELEASED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some(&d.status),
            to_status: Some(&d.status),
            verification_method: Some("dual_confirm_release"),
            metadata: Some(json!({"pending_rider_user_id": d.pending_rider_user_id})),
            idempotency: make_idem(
                &state,
                &headers,
                "release-transfer",
                &payload,
                result.clone(),
            ),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(result)))
}

/// Incoming rider confirms receipt. Requires outgoing release OR
/// recorded admin exception (outgoing absent).
async fn accept_transfer(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    let payload = json!({"delivery_id": id});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "accept-transfer",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if d.pending_rider_user_id.as_deref() != Some(auth.user_id.as_str()) {
        return Err(not_found());
    }
    let now = now_ms();
    if d.transfer_expires_at_ms.is_none_or(|e| e < now) {
        return Err(ApiError::Conflict("transfer window expired".into()));
    }
    let released = d.transfer_release_confirmed_at_ms.is_some();
    let exception = d.transfer_admin_exception_reason.is_some();
    if !released && !exception {
        return Err(ApiError::Conflict(
            "outgoing rider has not confirmed release yet".into(),
        ));
    }
    let new_store_rider = d.pending_store_rider_id.clone().ok_or_else(not_found)?;
    sqlx::query(
        "UPDATE deliveries SET store_rider_id = ?, rider_user_id = ?, \
         status = 'in_custody', is_current_stop = 0, \
         tracking_session_id = NULL, tracking_stopped_at_ms = ?, \
         buyer_otp_nonce = NULL, buyer_otp_expires_at_ms = NULL, \
         transfer_release_confirmed_at_ms = NULL, \
         transfer_release_confirmed_by_user_id = NULL, \
         transfer_admin_exception_reason = NULL, \
         transfer_expires_at_ms = NULL, pending_store_rider_id = NULL, \
         pending_rider_user_id = NULL, updated_at_ms = ? WHERE id = ?",
    )
    .bind(&new_store_rider)
    .bind(&auth.user_id)
    .bind(now)
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "in_custody", "is_current_stop": false});
    insert_event(
        &mut tx,
        &id,
        "EMERGENCY_TRANSFER_COMPLETED",
        Some(&auth.user_id),
        Event {
            actor_type: "rider",
            from_status: Some(&d.status),
            to_status: Some("in_custody"),
            verification_method: Some(if exception && !released {
                "admin_exception_dual_confirm"
            } else {
                "dual_confirm"
            }),
            metadata: Some(json!({"previous_rider_user_id": d.rider_user_id,
                "new_rider_user_id": auth.user_id,
                "outgoing_release_confirmed": released,
                "admin_exception": exception})),
            idempotency: make_idem(
                &state,
                &headers,
                "accept-transfer",
                &payload,
                result.clone(),
            ),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    if let Ok(Some((buyer_id, order_number, _))) = order_buyer(&state.pool, &d.order_id).await {
        let rider = rider_display_name(&state.pool, &new_store_rider).await;
        notify_best_effort(
            &state.pool,
            &buyer_id,
            &format!("Your order {order_number} is on the way"),
            &format!("{rider} has received your parcel. Track the delivery live."),
            Some(&d.order_id),
            Some(&format!("/track.html?order={}", d.order_id)),
            "delivery_on_the_way",
            json!({"rider": rider, "order_number": order_number}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(result)))
}

// ---------------------------------------------------------------------------
// Buyer: tracking by order (precise GPS only current stop) + receipt
// ---------------------------------------------------------------------------

async fn buyer_latest_delivery(
    pool: &SqlitePool,
    auth: &AuthUser,
    order_id: &str,
) -> Result<DeliveryRow> {
    let row: Option<DeliveryRow> = sqlx::query_as::<_, DeliveryRow>(&format!(
        "SELECT {} FROM deliveries d \
         JOIN orders o ON o.id = d.order_id \
         WHERE d.order_id = ? AND o.user_id = ? \
         ORDER BY d.created_at_ms DESC LIMIT 1",
        delivery_cols_d()
    ))
    .bind(order_id)
    .bind(&auth.user_id)
    .fetch_optional(pool)
    .await?;
    row.ok_or_else(not_found)
}

#[allow(clippy::type_complexity)]
async fn tracking_view(state: &AppState, mut d: DeliveryRow) -> Result<Value> {
    let now = now_ms();
    let current = d.is_current_stop == 1 && d.status == "out_for_delivery";
    // Buyer OTP rotates on read after expiry while current stop.
    if current && d.buyer_otp_expires_at_ms.is_none_or(|e| e < now) {
        let nonce = new_id();
        sqlx::query(
            "UPDATE deliveries SET buyer_otp_nonce = ?, buyer_otp_attempts = 0, \
             buyer_otp_expires_at_ms = ?, updated_at_ms = ? WHERE id = ?",
        )
        .bind(&nonce)
        .bind(now + BUYER_OTP_TTL_MS)
        .bind(now)
        .bind(&d.id)
        .execute(&state.pool)
        .await?;
        d = fetch_delivery(&state.pool, &d.id)
            .await?
            .ok_or_else(not_found)?;
    }
    let (_, order_number, _) = order_buyer(&state.pool, &d.order_id)
        .await?
        .ok_or_else(not_found)?;
    let rider: Option<(String, Option<String>, Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT display_name, phone, vehicle_type, vehicle_number \
             FROM store_riders WHERE id = ?",
    )
    .bind(&d.store_rider_id)
    .fetch_optional(&state.pool)
    .await?;
    let (rider_name, rider_phone, vehicle, plate) =
        rider.unwrap_or_else(|| ("Rider".into(), None, None, None));
    let store_name: Option<String> = sqlx::query_scalar("SELECT name FROM stores WHERE id = ?")
        .bind(&d.store_id)
        .fetch_optional(&state.pool)
        .await?;

    // THE privacy rule: coordinates only for the current-stop buyer.
    let (location, tracking_available, tracking_reason) = if current {
        match (d.last_lat, d.last_lng, d.last_location_captured_at_ms) {
            (Some(lat), Some(lng), Some(captured)) => {
                let age = ((now - captured).max(0)) / 1000;
                let quality = match d.last_accuracy_m {
                    Some(a) if a <= 25.0 => "good",
                    Some(a) if a <= 75.0 => "low",
                    _ => "poor",
                };
                (
                    json!({"lat": lat, "lng": lng,
                           "accuracy_m": d.last_accuracy_m,
                           "quality": quality,
                           "captured_at_ms": captured,
                           "received_at_ms": d.last_location_received_at_ms,
                           "age_seconds": age,
                           "freshness_seconds": age}),
                    true,
                    Value::Null,
                )
            }
            _ => (Value::Null, true, json!("location_unavailable")),
        }
    } else if d.status == "in_custody" {
        (Value::Null, false, json!("waiting_for_turn"))
    } else if d.status == "assigned" {
        (Value::Null, false, json!("waiting_for_pickup"))
    } else {
        (Value::Null, false, json!(d.status))
    };
    let buyer_otp = if current {
        d.buyer_otp_nonce
            .as_deref()
            .map(|nonce| json!(derive_buyer_otp(state, &d.id, nonce)))
            .unwrap_or(Value::Null)
    } else {
        Value::Null
    };
    Ok(json!({
        "delivery_id": d.id,
        "order_id": d.order_id,
        "order_number": order_number,
        "store_name": store_name,
        "status": d.status,
        "is_current_stop": current,
        "tracking_available": tracking_available,
        "tracking_reason": tracking_reason,
        "location": location,
        "rider": {
            "display_name": rider_name,
            "phone": rider_phone,
            "vehicle_type": vehicle,
            "vehicle_number": plate,
        },
        "cod_expected_taka": d.cod_expected_taka,
        "cod_amount_taka": d.cod_expected_taka,
        "cod_status": d.cod_status,
        "buyer_otp": buyer_otp,
        "delivery_otp": buyer_otp,
        "buyer_confirmed": d.buyer_confirmed_at_ms.is_some(),
        "delivery_verification": d.delivery_verification,
        "can_confirm_receipt": matches!(d.status.as_str(),
            "in_custody" | "out_for_delivery" | "delivered")
            && d.buyer_confirmed_at_ms.is_none(),
        "address": d.address,
        "city": d.city,
        "recipient": d.recipient,
        "picked_up_at_ms": d.picked_up_at_ms,
        "delivered_at_ms": d.delivered_at_ms,
        "failure_reason": d.failure_reason,
        "server_time_ms": now,
    }))
}

async fn buyer_order_tracking(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(order_id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    let d = buyer_latest_delivery(&state.pool, &auth, &order_id).await?;
    Ok(Json(ApiResponse::new(tracking_view(&state, d).await?)))
}

#[derive(Debug, Deserialize, Serialize)]
struct ReceiptRequest {
    /// "confirm" | "dispute"
    action: String,
    reason: Option<String>,
}

async fn buyer_receipt(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(order_id): Path<String>,
    Json(req): Json<ReceiptRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    check_write_churn(&auth.user_id)?;
    if !matches!(req.action.as_str(), "confirm" | "dispute") {
        return Err(ApiError::BadRequest(
            "action must be confirm or dispute".into(),
        ));
    }
    let payload = json!({"order_id": order_id, "action": req.action,
                         "reason": req.reason});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "receipt",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = {
        let row: Option<DeliveryRow> = sqlx::query_as::<_, DeliveryRow>(&format!(
            "SELECT {} FROM deliveries d \
             JOIN orders o ON o.id = d.order_id \
             WHERE d.order_id = ? AND o.user_id = ? \
             ORDER BY d.created_at_ms DESC LIMIT 1",
            delivery_cols_d()
        ))
        .bind(&order_id)
        .bind(&auth.user_id)
        .fetch_optional(&mut *tx)
        .await?;
        row.ok_or_else(not_found)?
    };
    let now = now_ms();
    let result = if req.action == "confirm" {
        if !matches!(
            d.status.as_str(),
            "in_custody" | "out_for_delivery" | "delivered"
        ) {
            return Err(ApiError::Conflict(
                "receipt can only be confirmed once the rider has your parcel".into(),
            ));
        }
        if d.buyer_confirmed_at_ms.is_none() {
            sqlx::query(
                "UPDATE deliveries SET buyer_confirmed_at_ms = ?, \
                 delivery_verification = CASE \
                   WHEN status = 'delivered' \
                    AND delivery_verification = 'rider_declared' \
                   THEN 'buyer_confirmed' ELSE delivery_verification END, \
                 updated_at_ms = ? WHERE id = ?",
            )
            .bind(now)
            .bind(now)
            .bind(&d.id)
            .execute(&mut *tx)
            .await?;
        }
        json!({"delivery_id": d.id, "buyer_confirmed": true,
               "status": d.status})
    } else {
        json!({"delivery_id": d.id, "disputed": true, "status": d.status})
    };
    insert_event(
        &mut tx,
        &d.id,
        if req.action == "confirm" {
            "BUYER_CONFIRMED"
        } else {
            "BUYER_DISPUTED"
        },
        Some(&auth.user_id),
        Event {
            actor_type: "buyer",
            from_status: Some(&d.status),
            to_status: Some(&d.status),
            verification_method: if req.action == "confirm" {
                Some("buyer_confirmed")
            } else {
                None
            },
            reason: req.reason.as_deref(),
            idempotency: make_idem(&state, &headers, "receipt", &payload, result.clone()),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    if req.action == "dispute" {
        let owner: Option<Option<String>> =
            sqlx::query_scalar("SELECT owner_user_id FROM stores WHERE id = ?")
                .bind(&d.store_id)
                .fetch_optional(&state.pool)
                .await
                .ok()
                .flatten();
        if let Some(Some(owner_id)) = owner {
            let _ = notify(
                &state.pool,
                &owner_id,
                "order",
                "Buyer disputes delivery",
                req.reason
                    .as_deref()
                    .unwrap_or("Buyer reported non-receipt."),
                Some(&d.order_id),
                Some("/seller-riders.html"),
                None,
                &json!({}),
            )
            .await;
        }
    }
    Ok(Json(ApiResponse::new(result)))
}

// ---------------------------------------------------------------------------
// Admin: emergency transfer, override, timeline
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, Serialize)]
struct EmergencyTransferRequest {
    store_rider_id: String,
    reason: String,
    seller_approved: Option<bool>,
    /// Outgoing rider absent/unreachable: admin exception, reason
    /// mandatory and recorded. No OTP is ever issued to admin.
    outgoing_absent: Option<bool>,
    exception_reason: Option<String>,
}

async fn emergency_transfer(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<EmergencyTransferRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    check_write_churn(&auth.user_id)?;
    let reason = req.reason.trim().to_string();
    if reason.is_empty() || reason.chars().count() > 500 {
        return Err(ApiError::BadRequest(
            "a transfer reason (max 500 chars) is required".into(),
        ));
    }
    let exception_reason = req
        .exception_reason
        .as_deref()
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string);
    if req.outgoing_absent.unwrap_or(false) && exception_reason.is_none() {
        return Err(ApiError::BadRequest(
            "exception_reason is required when outgoing rider is absent".into(),
        ));
    }
    let payload = json!({"delivery_id": id,
                         "store_rider_id": req.store_rider_id,
                         "reason": reason,
                         "outgoing_absent": req.outgoing_absent.unwrap_or(false)});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "emergency-transfer",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if !matches!(
        d.status.as_str(),
        "in_custody" | "out_for_delivery" | "failed_attempt"
    ) {
        return Err(ApiError::Conflict(
            "emergency transfer is only for a parcel in rider custody".into(),
        ));
    }
    if d.pending_store_rider_id.is_some() {
        return Err(ApiError::Conflict(
            "an emergency transfer is already pending".into(),
        ));
    }
    let new_rider: Option<(Option<String>, String)> =
        sqlx::query_as("SELECT user_id, status FROM store_riders WHERE id = ? AND store_id = ?")
            .bind(&req.store_rider_id)
            .bind(&d.store_id)
            .fetch_optional(&mut *tx)
            .await?;
    let (new_user_id, new_status) = new_rider.ok_or_else(not_found)?;
    if new_status != "active" || new_user_id.is_none() {
        return Err(ApiError::Conflict("receiving rider is not active".into()));
    }
    if new_user_id.as_deref() == d.rider_user_id.as_deref() {
        return Err(ApiError::Conflict(
            "receiving rider already has custody".into(),
        ));
    }
    let expires = now_ms() + TRANSFER_TTL_MS;
    sqlx::query(
        "UPDATE deliveries SET transfer_expires_at_ms = ?, \
         transfer_release_confirmed_at_ms = NULL, \
         transfer_release_confirmed_by_user_id = NULL, \
         transfer_admin_exception_reason = ?, \
         pending_store_rider_id = ?, pending_rider_user_id = ?, \
         transfer_initiated_by_user_id = ?, transfer_reason = ?, \
         updated_at_ms = ? WHERE id = ?",
    )
    .bind(expires)
    .bind(if req.outgoing_absent.unwrap_or(false) {
        exception_reason.as_deref()
    } else {
        None
    })
    .bind(&req.store_rider_id)
    .bind(new_user_id.as_deref())
    .bind(&auth.user_id)
    .bind(&reason)
    .bind(now_ms())
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    // No secret exists: dual-confirm release/accept. Result (and
    // idempotent replay) contains no OTP/secret.
    let result = json!({"id": id, "transfer_pending": true,
                        "expires_at_ms": expires,
                        "awaiting_outgoing_release": !req.outgoing_absent.unwrap_or(false),
                        "admin_exception_recorded": req.outgoing_absent.unwrap_or(false),
                        "cod_expected_taka": d.cod_expected_taka});
    insert_event(
        &mut tx,
        &id,
        "EMERGENCY_TRANSFER_INITIATED",
        Some(&auth.user_id),
        Event {
            actor_type: "admin",
            from_status: Some(&d.status),
            to_status: Some(&d.status),
            reason: Some(&reason),
            metadata: Some(json!({
                "previous_rider_user_id": d.rider_user_id,
                "pending_rider_user_id": new_user_id,
                "seller_approved": req.seller_approved.unwrap_or(false),
                "admin_exception": req.outgoing_absent.unwrap_or(false),
            })),
            idempotency: make_idem(
                &state,
                &headers,
                "emergency-transfer",
                &payload,
                result.clone(),
            ),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(result)))
}

async fn cancel_emergency_transfer(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    check_write_churn(&auth.user_id)?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if d.pending_store_rider_id.is_none() {
        return Err(ApiError::Conflict(
            "no emergency transfer is pending".into(),
        ));
    }
    sqlx::query(
        "UPDATE deliveries SET transfer_expires_at_ms = NULL, \
         transfer_release_confirmed_at_ms = NULL, \
         transfer_release_confirmed_by_user_id = NULL, \
         transfer_admin_exception_reason = NULL, \
         pending_store_rider_id = NULL, pending_rider_user_id = NULL, \
         transfer_initiated_by_user_id = NULL, transfer_reason = NULL, \
         updated_at_ms = ? WHERE id = ?",
    )
    .bind(now_ms())
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    insert_event(
        &mut tx,
        &id,
        "EMERGENCY_TRANSFER_CANCELLED",
        Some(&auth.user_id),
        Event {
            actor_type: "admin",
            from_status: Some(&d.status),
            to_status: Some(&d.status),
            ..Default::default()
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(ApiResponse::new(
        json!({"id": id, "transfer_pending": false}),
    )))
}

#[derive(Debug, Deserialize, Serialize)]
struct OverrideRequest {
    reason: String,
    cod_collected_taka: Option<i64>,
}

async fn admin_override_complete(
    State(state): State<AppState>,
    headers: HeaderMap,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(req): Json<OverrideRequest>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    check_write_churn(&auth.user_id)?;
    let reason = req.reason.trim().to_string();
    if reason.is_empty() || reason.chars().count() > 500 {
        return Err(ApiError::BadRequest(
            "an override reason (max 500 chars) is required".into(),
        ));
    }
    if let Some(cod) = req.cod_collected_taka {
        if cod < 0 {
            return Err(ApiError::BadRequest(
                "cod_collected_taka cannot be negative".into(),
            ));
        }
    }
    let payload = json!({"delivery_id": id, "reason": reason,
                         "cod_collected_taka": req.cod_collected_taka});
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if let Some(prev) = check_idempotent(
        &mut tx,
        &state,
        &auth.user_id,
        "override-complete",
        idem_key(&headers).as_deref(),
        &payload,
    )
    .await?
    {
        return Ok(Json(ApiResponse::new(prev)));
    }
    let d = fetch_delivery_tx(&mut tx, &id)
        .await?
        .ok_or_else(not_found)?;
    if !matches!(
        d.status.as_str(),
        "assigned" | "in_custody" | "out_for_delivery" | "failed_attempt"
    ) {
        return Err(ApiError::Conflict(format!(
            "delivery is already {}",
            d.status
        )));
    }
    let now = now_ms();
    // Never manufacture COD: only an explicitly declared amount is
    // recorded; absent declaration leaves collected unset/pending.
    let cod_collected = req.cod_collected_taka;
    sqlx::query(
        "UPDATE deliveries SET status = 'delivered', is_current_stop = 0, \
         tracking_session_id = NULL, tracking_stopped_at_ms = ?, \
         buyer_otp_nonce = NULL, handover_otp_digest = NULL, \
         delivered_at_ms = ?, delivery_verification = 'admin_resolved', \
         cod_collected_taka = COALESCE(?, cod_collected_taka), \
         cod_collected_at_ms = CASE WHEN ? IS NULL \
             THEN cod_collected_at_ms ELSE ? END, \
         cod_status = ?, updated_at_ms = ? WHERE id = ?",
    )
    .bind(now)
    .bind(now)
    .bind(cod_collected)
    .bind(cod_collected)
    .bind(now)
    .bind(
        if d.cod_expected_taka == 0 && cod_collected.unwrap_or(0) == 0 {
            "not_applicable"
        } else if cod_collected.is_some() {
            "collected"
        } else {
            "pending"
        },
    )
    .bind(now)
    .bind(&id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE orders SET status = 'delivered', updated_at = datetime('now') \
         WHERE id = ? AND status IN ('confirmed', 'shipped')",
    )
    .bind(&d.order_id)
    .execute(&mut *tx)
    .await?;
    let result = json!({"id": id, "status": "delivered",
                        "delivery_verification": "admin_resolved",
                        "settlement_held": true});
    insert_event(
        &mut tx,
        &id,
        "DELIVERY_DECLARED",
        Some(&auth.user_id),
        Event {
            actor_type: "admin",
            from_status: Some(&d.status),
            to_status: Some("delivered"),
            lat: d.last_lat,
            lng: d.last_lng,
            accuracy_m: d.last_accuracy_m,
            verification_method: Some("admin_resolved"),
            reason: Some(&reason),
            metadata: Some(json!({"cod_collected_taka": cod_collected,
                                  "settlement_held": true})),
            idempotency: make_idem(
                &state,
                &headers,
                "override-complete",
                &payload,
                result.clone(),
            ),
        },
    )
    .await?;
    tx.commit().await?;

    if let Ok(Some((buyer_id, order_number, _))) = order_buyer(&state.pool, &d.order_id).await {
        notify_best_effort(
            &state.pool,
            &buyer_id,
            &format!("Order {order_number} delivered"),
            "Your parcel has been delivered. Thank you for shopping on Nook.",
            Some(&d.order_id),
            Some(&format!("/track.html?order={}", d.order_id)),
            "delivery_completed",
            json!({"order_number": order_number}),
        )
        .await;
    }
    Ok(Json(ApiResponse::new(result)))
}

#[allow(clippy::type_complexity)]
async fn admin_timeline(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    let d = fetch_delivery(&state.pool, &id)
        .await?
        .ok_or_else(not_found)?;
    let rows: Vec<(
        i64,
        String,
        Option<String>,
        String,
        Option<String>,
        Option<String>,
        Option<f64>,
        Option<f64>,
        Option<f64>,
        Option<String>,
        Option<String>,
        Option<String>,
        i64,
    )> = sqlx::query_as(
        "SELECT event_seq, event_type, actor_user_id, actor_type, \
         from_status, to_status, latitude, longitude, accuracy_m, \
         verification_method, reason, metadata_json, event_at_ms \
         FROM delivery_events WHERE delivery_id = ? ORDER BY event_seq",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    let events: Vec<Value> = rows
        .into_iter()
        .map(
            |(
                seq,
                kind,
                actor,
                actor_type,
                from,
                to,
                lat,
                lng,
                acc,
                verification,
                reason,
                metadata,
                at,
            )| {
                json!({
                    "event_seq": seq, "event_type": kind,
                    "actor_user_id": actor, "actor_type": actor_type,
                    "from_status": from, "to_status": to, "latitude": lat,
                    "longitude": lng, "accuracy_m": acc,
                    "verification_method": verification, "reason": reason,
                    "metadata": metadata
                        .and_then(|m| serde_json::from_str::<Value>(&m).ok()),
                    "event_at_ms": at,
                })
            },
        )
        .collect();
    Ok(Json(ApiResponse::new(json!({
        "delivery": delivery_view(&d, None),
        "events": events,
    }))))
}

// ---------------------------------------------------------------------------
// Tests (frozen scenarios)
// ---------------------------------------------------------------------------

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
    fn auth(id: &str, email: &str, role: &str) -> AuthUser {
        AuthUser {
            user_id: id.into(),
            email: email.into(),
            role: role.into(),
        }
    }
    fn seller() -> AuthUser {
        auth("seller1", "seller@t.test", "seller")
    }
    fn rider() -> AuthUser {
        auth("rider1", "rider@t.test", "buyer")
    }
    fn rider2() -> AuthUser {
        auth("rider2", "rider2@t.test", "buyer")
    }
    fn buyer1() -> AuthUser {
        auth("buyer1", "buyer1@t.test", "buyer")
    }
    fn admin() -> AuthUser {
        auth("admin1", "admin@t.test", "admin")
    }
    fn no_headers() -> HeaderMap {
        HeaderMap::new()
    }
    fn idem_headers(key: &str) -> HeaderMap {
        let mut h = HeaderMap::new();
        h.insert("idempotency-key", key.parse().unwrap());
        h
    }

    async fn setup() -> (AppState, TestDir) {
        let dir = std::env::temp_dir().join(format!("nook-deliv-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url).await.expect("migrations");
        for (id, email, role) in [
            ("seller1", "seller@t.test", "seller"),
            ("buyer1", "buyer1@t.test", "buyer"),
            ("buyer2", "buyer2@t.test", "buyer"),
            ("rider1", "rider@t.test", "buyer"),
            ("rider2", "rider2@t.test", "buyer"),
            ("admin1", "admin@t.test", "admin"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', ?, ?)",
            )
            .bind(id)
            .bind(email)
            .bind(id)
            .bind(role)
            .execute(&pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('store1', 'seller1', 'Test Store', 'test-store', 'active')",
        )
        .execute(&pool)
        .await
        .unwrap();
        for (oid, buyer, number, total) in [
            ("order1", "buyer1", "NK-1001", 1250),
            ("order2", "buyer2", "NK-1002", 800),
        ] {
            sqlx::query(
                "INSERT INTO orders (id, user_id, store_id, order_number, status, \
                 total, recipient, phone, address, city, payment_method) \
                 VALUES (?, ?, 'store1', ?, 'confirmed', ?, 'Buyer', '01', \
                         'House 1, Road 2', 'Dhaka', 'cod')",
            )
            .bind(oid)
            .bind(buyer)
            .bind(number)
            .bind(total)
            .execute(&pool)
            .await
            .unwrap();
        }
        (
            AppState {
                pool,
                jwt_secret: "test-secret".into(),
            },
            TestDir(dir),
        )
    }

    async fn add_rider(state: &AppState, email: &str, who: AuthUser) -> String {
        let res = invite_store_rider(
            State(state.clone()),
            seller(),
            Json(InviteRiderRequest {
                email: email.into(),
                display_name: Some("Rahim".into()),
                phone: Some("01700000000".into()),
                vehicle_type: Some("motorcycle".into()),
                vehicle_number: None,
            }),
        )
        .await
        .unwrap();
        let id = res.0.data["id"].as_str().unwrap().to_string();
        accept_invitation(State(state.clone()), who, Path(id.clone()))
            .await
            .unwrap();
        id
    }

    async fn assigned_pair(state: &AppState) -> (String, String, String) {
        let rider_id = add_rider(state, "rider@t.test", rider()).await;
        let mut ids = Vec::new();
        for oid in ["order1", "order2"] {
            let res = assign_delivery(
                State(state.clone()),
                no_headers(),
                seller(),
                Path(oid.into()),
                Json(AssignDeliveryRequest {
                    store_rider_id: rider_id.clone(),
                }),
            )
            .await
            .unwrap();
            assert_eq!(res.0.data["status"], "assigned");
            ids.push(res.0.data["id"].as_str().unwrap().to_string());
        }
        (rider_id, ids[0].clone(), ids[1].clone())
    }

    async fn handover(state: &AppState, delivery_id: &str) -> Value {
        let res = generate_handover_otp(State(state.clone()), seller(), Path(delivery_id.into()))
            .await
            .unwrap();
        let otp = res.0.data["otp"].as_str().unwrap().to_string();
        accept_handover(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(delivery_id.into()),
            Json(HandoverRequest {
                otp,
                lat: Some(23.81),
                lng: Some(90.41),
                accuracy_m: Some(12.0),
            }),
        )
        .await
        .unwrap()
        .0
        .data
    }

    async fn make_current_ok(state: &AppState, delivery_id: &str) -> String {
        let res = make_current(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(delivery_id.into()),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["is_current_stop"], true);
        res.0.data["tracking_session_id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    #[tokio::test]
    async fn frozen_flow_privacy_session_and_buyer_otp() {
        let (state, _dir) = setup().await;
        let (_rid, d1, d2) = assigned_pair(&state).await;
        // GPS before handover/current: rejected, nothing stored.
        let res = post_location(
            State(state.clone()),
            rider(),
            Path(d1.clone()),
            Json(LocationRequest {
                lat: 23.81,
                lng: 90.41,
                accuracy_m: Some(10.0),
                captured_at_ms: now_ms(),
                tracking_session_id: "x".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["accepted"], false);

        assert_eq!(handover(&state, &d1).await["status"], "in_custody");
        assert_eq!(handover(&state, &d2).await["status"], "in_custody");

        // Waiting buyer: no coords, no stop number.
        let view = buyer_order_tracking(State(state.clone()), buyer1(), Path("order1".into()))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(view["status"], "in_custody");
        assert!(view["location"].is_null());
        assert!(view.get("stop_position").is_none());
        assert!(view.get("stops_ahead").is_none());
        assert_eq!(view["tracking_reason"], "waiting_for_turn");

        let session = make_current_ok(&state, &d1).await;
        // Wrong session rejected.
        let res = post_location(
            State(state.clone()),
            rider(),
            Path(d1.clone()),
            Json(LocationRequest {
                lat: 23.82,
                lng: 90.42,
                accuracy_m: Some(10.0),
                captured_at_ms: now_ms(),
                tracking_session_id: "wrong".into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["reason"], "session_mismatch");
        // Right session accepted; checkpoint event written.
        let res = post_location(
            State(state.clone()),
            rider(),
            Path(d1.clone()),
            Json(LocationRequest {
                lat: 23.82,
                lng: 90.42,
                accuracy_m: Some(10.0),
                captured_at_ms: now_ms(),
                tracking_session_id: session.clone(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["accepted"], true);

        // Current buyer sees coords + OTP; other buyer sees neither.
        let view = buyer_order_tracking(State(state.clone()), buyer1(), Path("order1".into()))
            .await
            .unwrap()
            .0
            .data;
        assert_eq!(view["location"]["lat"], 23.82);
        let otp = view["buyer_otp"].as_str().unwrap().to_string();
        assert_eq!(otp.len(), 6);
        let view2 = buyer_order_tracking(
            State(state.clone()),
            auth("buyer2", "buyer2@t.test", "buyer"),
            Path("order2".into()),
        )
        .await
        .unwrap()
        .0
        .data;
        assert!(view2["location"].is_null());
        assert!(view2["buyer_otp"].is_null());
        // Foreign buyer: 404.
        assert!(
            buyer_order_tracking(State(state.clone()), buyer1(), Path("order2".into()),)
                .await
                .is_err()
        );

        // Wrong buyer OTP: rejected attempt, still out_for_delivery.
        let wrong = if otp == "000000" { "111111" } else { "000000" };
        assert!(complete_delivery(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: Some(wrong.into()),
                fallback_reason: None,
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .is_err());
        let d = fetch_delivery(&state.pool, &d1).await.unwrap().unwrap();
        assert_eq!(d.status, "out_for_delivery");
        assert_eq!(d.buyer_otp_attempts, 1);

        // Correct OTP completes; verification buyer_otp.
        let res = complete_delivery(
            State(state.clone()),
            idem_headers("complete-1"),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: Some(otp),
                fallback_reason: None,
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["delivery_verification"], "buyer_otp");
        // Idempotent retry returns previous result, no double event.
        let events_before: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM delivery_events WHERE delivery_id = ?")
                .bind(&d1)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        let retry = complete_delivery(
            State(state.clone()),
            idem_headers("complete-1"),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: Some("999999".into()),
                fallback_reason: None,
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .unwrap();
        assert_eq!(retry.0.data["status"], "delivered");
        let events_after: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM delivery_events WHERE delivery_id = ?")
                .bind(&d1)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(events_before, events_after);
        // Same key, different payload: 409.
        assert!(complete_delivery(
            State(state.clone()),
            idem_headers("complete-1"),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: None,
                fallback_reason: Some("x".into()),
                cod_collected_taka: Some(1),
            }),
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn fallback_fail_retry_return_confirm_and_cod_discrepancy() {
        let (state, _dir) = setup().await;
        let (_rid, d1, d2) = assigned_pair(&state).await;
        handover(&state, &d1).await;
        handover(&state, &d2).await;
        make_current_ok(&state, &d1).await;
        // No OTP + no fallback reason: rejected.
        assert!(complete_delivery(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: None,
                fallback_reason: None,
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .is_err());
        // Explicit fallback: rider_declared.
        let res = complete_delivery(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: None,
                fallback_reason: Some("buyer phone off".into()),
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["delivery_verification"], "rider_declared");
        // Buyer confirms later -> buyer_confirmed.
        buyer_receipt(
            State(state.clone()),
            no_headers(),
            buyer1(),
            Path("order1".into()),
            Json(ReceiptRequest {
                action: "confirm".into(),
                reason: None,
            }),
        )
        .await
        .unwrap();
        let d = fetch_delivery(&state.pool, &d1).await.unwrap().unwrap();
        assert_eq!(d.delivery_verification.as_deref(), Some("buyer_confirmed"));
        // COD: remit short -> discrepancy; seller receives short.
        let res = cod_remittance(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(CodAmountRequest {
                amount_taka: 1000,
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["cod_status"], "discrepancy");
        let res = cod_receipt(
            State(state.clone()),
            no_headers(),
            seller(),
            Path(d1.clone()),
            Json(CodAmountRequest {
                amount_taka: 1000,
                reason: None,
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["cod_discrepancy_taka"], 250);
        assert_eq!(res.0.data["cod_status"], "discrepancy");

        // d2: fail -> retry current -> fail -> return -> confirm.
        make_current_ok(&state, &d2).await;
        fail_delivery(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d2.clone()),
            Json(FailRequest {
                reason: "buyer absent".into(),
            }),
        )
        .await
        .unwrap();
        let d = fetch_delivery(&state.pool, &d2).await.unwrap().unwrap();
        assert_eq!(d.status, "failed_attempt");
        assert_eq!(d.is_current_stop, 0);
        make_current_ok(&state, &d2).await; // retry
        fail_delivery(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d2.clone()),
            Json(FailRequest {
                reason: "refused".into(),
            }),
        )
        .await
        .unwrap();
        start_return(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d2.clone()),
            Json(ReasonRequest {
                reason: Some("refused".into()),
            }),
        )
        .await
        .unwrap();
        confirm_return(
            State(state.clone()),
            no_headers(),
            seller(),
            Path(d2.clone()),
            Json(ReasonRequest { reason: None }),
        )
        .await
        .unwrap();
        let d = fetch_delivery(&state.pool, &d2).await.unwrap().unwrap();
        assert_eq!(d.status, "returned");
        assert!(d.returned_at_ms.is_some());
    }

    #[tokio::test]
    async fn emergency_transfer_blocks_then_moves_custody() {
        let (state, _dir) = setup().await;
        let (_rid, d1, _d2) = assigned_pair(&state).await;
        let rider2_id = add_rider(&state, "rider2@t.test", rider2()).await;
        handover(&state, &d1).await;
        let session = make_current_ok(&state, &d1).await;
        let res = emergency_transfer(
            State(state.clone()),
            no_headers(),
            admin(),
            Path(d1.clone()),
            Json(EmergencyTransferRequest {
                store_rider_id: rider2_id.clone(),
                reason: "bike broke".into(),
                seller_approved: Some(true),
                outgoing_absent: None,
                exception_reason: None,
            }),
        )
        .await
        .unwrap();
        assert!(
            res.0.data.get("otp").is_none(),
            "admin must not receive OTP"
        );
        // While pending: location + complete blocked.
        assert!(post_location(
            State(state.clone()),
            rider(),
            Path(d1.clone()),
            Json(LocationRequest {
                lat: 23.82,
                lng: 90.42,
                accuracy_m: Some(10.0),
                captured_at_ms: now_ms(),
                tracking_session_id: session,
            }),
        )
        .await
        .is_err());
        assert!(complete_delivery(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(CompleteRequest {
                otp: None,
                fallback_reason: Some("x".into()),
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .is_err());
        // Incoming cannot accept before outgoing release.
        assert!(accept_transfer(
            State(state.clone()),
            no_headers(),
            rider2(),
            Path(d1.clone()),
        )
        .await
        .is_err());
        // Wrong rider cannot release; outgoing can.
        assert!(release_transfer(
            State(state.clone()),
            no_headers(),
            rider2(),
            Path(d1.clone()),
        )
        .await
        .is_err());
        release_transfer(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
        )
        .await
        .unwrap();
        let res = accept_transfer(
            State(state.clone()),
            no_headers(),
            rider2(),
            Path(d1.clone()),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["status"], "in_custody");
        let d = fetch_delivery(&state.pool, &d1).await.unwrap().unwrap();
        assert_eq!(d.rider_user_id.as_deref(), Some("rider2"));
        assert_eq!(d.is_current_stop, 0);
        assert!(d.tracking_session_id.is_none());
        assert!(d.buyer_otp_nonce.is_none());
        // Timeline ordered, contains transfer events.
        let tl = admin_timeline(State(state.clone()), admin(), Path(d1.clone()))
            .await
            .unwrap()
            .0
            .data;
        let kinds: Vec<&str> = tl["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["event_type"].as_str().unwrap())
            .collect();
        assert!(kinds.contains(&"EMERGENCY_TRANSFER_INITIATED"));
        assert!(kinds.contains(&"EMERGENCY_TRANSFER_COMPLETED"));
        assert!(kinds.contains(&"HANDOVER_VERIFIED"));
    }

    #[tokio::test]
    async fn handover_otp_wrong_expired_single_use_and_guards() {
        let (state, _dir) = setup().await;
        let (_rid, d1, _d2) = assigned_pair(&state).await;
        let res = generate_handover_otp(State(state.clone()), seller(), Path(d1.clone()))
            .await
            .unwrap();
        let otp = res.0.data["otp"].as_str().unwrap().to_string();
        // Expiry is 5 minutes (frozen), not 10.
        let ttl = res.0.data["expires_at_ms"].as_i64().unwrap() - now_ms();
        assert!(ttl <= HANDOVER_OTP_TTL_MS && ttl > HANDOVER_OTP_TTL_MS - 10_000);
        let wrong = if otp == "000000" { "111111" } else { "000000" };
        assert!(accept_handover(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(HandoverRequest {
                otp: wrong.into(),
                lat: None,
                lng: None,
                accuracy_m: None,
            }),
        )
        .await
        .is_err());
        // Expire it in DB: correct code now rejected.
        sqlx::query("UPDATE deliveries SET handover_otp_expires_at_ms = ? WHERE id = ?")
            .bind(now_ms() - 1)
            .bind(&d1)
            .execute(&state.pool)
            .await
            .unwrap();
        assert!(accept_handover(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(HandoverRequest {
                otp: otp.clone(),
                lat: None,
                lng: None,
                accuracy_m: None,
            }),
        )
        .await
        .is_err());
        // Regenerate + accept once; second use rejected (status moved).
        let res = generate_handover_otp(State(state.clone()), seller(), Path(d1.clone()))
            .await
            .unwrap();
        let otp2 = res.0.data["otp"].as_str().unwrap().to_string();
        accept_handover(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(HandoverRequest {
                otp: otp2.clone(),
                lat: None,
                lng: None,
                accuracy_m: None,
            }),
        )
        .await
        .unwrap();
        assert!(accept_handover(
            State(state.clone()),
            no_headers(),
            rider(),
            Path(d1.clone()),
            Json(HandoverRequest {
                otp: otp2,
                lat: None,
                lng: None,
                accuracy_m: None,
            }),
        )
        .await
        .is_err());
        // PATCH rider suspend keeps custody.
        let riders = list_store_riders(State(state.clone()), seller())
            .await
            .unwrap()
            .0
            .data;
        let rid = riders["items"][0]["id"].as_str().unwrap().to_string();
        patch_store_rider(
            State(state.clone()),
            seller(),
            Path(rid),
            Json(PatchRiderRequest {
                status: Some("suspended".into()),
                display_name: None,
                phone: None,
                vehicle_type: None,
                vehicle_number: None,
            }),
        )
        .await
        .unwrap();
        let d = fetch_delivery(&state.pool, &d1).await.unwrap().unwrap();
        assert_eq!(d.status, "in_custody");
    }

    #[tokio::test]
    async fn own_order_block_and_admin_override() {
        let (state, _dir) = setup().await;
        // Rider who is also buyer1 cannot take order1.
        let rid = add_rider(&state, "buyer1@t.test", buyer1()).await;
        assert!(assign_delivery(
            State(state.clone()),
            no_headers(),
            seller(),
            Path("order1".into()),
            Json(AssignDeliveryRequest {
                store_rider_id: rid
            }),
        )
        .await
        .is_err());
        let (_r, d1, _d2) = assigned_pair(&state).await;
        handover(&state, &d1).await;
        let res = admin_override_complete(
            State(state.clone()),
            no_headers(),
            admin(),
            Path(d1.clone()),
            Json(OverrideRequest {
                reason: "buyer unreachable, verified by phone".into(),
                cod_collected_taka: Some(1250),
            }),
        )
        .await
        .unwrap();
        assert_eq!(res.0.data["delivery_verification"], "admin_resolved");
        assert_eq!(res.0.data["settlement_held"], true);
        // Override without declared COD must not manufacture it.
        let d2 = _d2.clone();
        handover(&state, &d2).await;
        admin_override_complete(
            State(state.clone()),
            no_headers(),
            admin(),
            Path(d2.clone()),
            Json(OverrideRequest {
                reason: "verified".into(),
                cod_collected_taka: None,
            }),
        )
        .await
        .unwrap();
        let d = fetch_delivery(&state.pool, &d2).await.unwrap().unwrap();
        assert_eq!(d.cod_collected_taka, None);
        assert_eq!(d.cod_status, "pending");
        assert_eq!(d.delivery_verification.as_deref(), Some("admin_resolved"));
    }

    #[tokio::test]
    async fn transfer_admin_exception_when_outgoing_absent() {
        let (state, _dir) = setup().await;
        let (_rid, d1, _d2) = assigned_pair(&state).await;
        let rider2_id = add_rider(&state, "rider2@t.test", rider2()).await;
        handover(&state, &d1).await;
        // Exception without reason rejected.
        assert!(emergency_transfer(
            State(state.clone()),
            no_headers(),
            admin(),
            Path(d1.clone()),
            Json(EmergencyTransferRequest {
                store_rider_id: rider2_id.clone(),
                reason: "rider vanished".into(),
                seller_approved: None,
                outgoing_absent: Some(true),
                exception_reason: None,
            })
        )
        .await
        .is_err());
        let res = emergency_transfer(
            State(state.clone()),
            no_headers(),
            admin(),
            Path(d1.clone()),
            Json(EmergencyTransferRequest {
                store_rider_id: rider2_id,
                reason: "rider vanished".into(),
                seller_approved: None,
                outgoing_absent: Some(true),
                exception_reason: Some("outgoing unreachable 2h, parcel at hub".into()),
            }),
        )
        .await
        .unwrap();
        assert!(res.0.data.get("otp").is_none());
        assert_eq!(res.0.data["admin_exception_recorded"], true);
        // Incoming can accept without outgoing release (exception recorded).
        accept_transfer(
            State(state.clone()),
            no_headers(),
            rider2(),
            Path(d1.clone()),
        )
        .await
        .unwrap();
        let d = fetch_delivery(&state.pool, &d1).await.unwrap().unwrap();
        assert_eq!(d.rider_user_id.as_deref(), Some("rider2"));
    }
}
