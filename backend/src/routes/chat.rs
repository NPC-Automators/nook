//! Buyer–seller chat (Fiverr model, board report 2026-12-22).
//! Buyer: /api/v1/chat/* · Seller: /api/v1/seller/chat/* (OTP scope
//! enforced by AuthUser extractor) · Admin: /api/v1/admin/chat/*.
//! Text-only MVP. Detection synchronous on send; blocked = seq NULL.

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::{get, post, put};
use axum::{Json, Router};
use serde::Deserialize;
use serde_json::{json, Value};
use sqlx::Row;
use tokio::sync::mpsc;
use uuid::Uuid;

use crate::auth::{require_role, AuthUser};
use crate::chat_detect::{analyze, Band};
use crate::error::{ApiError, Result};
use crate::models::ApiResponse;
use crate::ratelimit::check_rate;
use crate::state::AppState;

const SHADOW: bool = false; // enforce from day 1 (educational blocks); strikes need intent
const RULE_VERSION: &str = "v1";

// ---------- WS hub (in-memory; sockets never hold DB pool) ----------
struct Hub {
    sockets: HashMap<String, Vec<mpsc::UnboundedSender<String>>>,
    tickets: HashMap<String, (String, String, Instant)>, // ticket -> (user, mode, expiry)
    presence: HashMap<String, Instant>,
}
fn hub() -> &'static Mutex<Hub> {
    static H: OnceLock<Mutex<Hub>> = OnceLock::new();
    H.get_or_init(|| {
        Mutex::new(Hub {
            sockets: HashMap::new(),
            tickets: HashMap::new(),
            presence: HashMap::new(),
        })
    })
}
fn publish(user_id: &str, payload: &str) {
    if let Ok(mut h) = hub().lock() {
        if let Some(list) = h.sockets.get_mut(user_id) {
            list.retain(|tx| tx.send(payload.to_string()).is_ok());
        }
    }
}

pub fn router() -> Router<AppState> {
    Router::new()
        // buyer
        .route(
            "/api/v1/chat/threads",
            get(list_threads_buyer).post(open_thread),
        )
        .route(
            "/api/v1/chat/threads/:id/messages",
            get(list_messages_buyer).post(send_buyer),
        )
        .route("/api/v1/chat/threads/:id/read", post(read_buyer))
        .route("/api/v1/chat/threads/:id/report", post(report_thread))
        .route("/api/v1/chat/threads/:id/block-user", post(block_user))
        .route("/api/v1/chat/messages/:id/appeal", post(appeal))
        .route("/api/v1/chat/unread-count", get(unread_buyer))
        .route("/api/v1/chat/ws-ticket", post(ws_ticket_buyer))
        .route("/api/v1/chat/ws", get(ws_upgrade))
        .route("/api/v1/chat/stores/:store_id/badge", get(store_badge))
        // seller (OTP scope via extractor path rule)
        .route("/api/v1/seller/chat/threads", get(list_threads_seller))
        .route(
            "/api/v1/seller/chat/threads/:id/messages",
            get(list_messages_seller).post(send_seller),
        )
        .route("/api/v1/seller/chat/threads/:id/read", post(read_seller))
        .route("/api/v1/seller/chat/unread-count", get(unread_seller))
        .route("/api/v1/seller/chat/ws-ticket", post(ws_ticket_seller))
        .route(
            "/api/v1/seller/chat/templates",
            get(get_templates).put(put_templates),
        )
        .route("/api/v1/seller/chat/availability", put(put_availability))
        // admin
        .route("/api/v1/admin/chat/queue", get(admin_queue))
        .route("/api/v1/admin/chat/events/:id/decide", post(admin_decide))
        .route(
            "/api/v1/admin/chat/appeals/:id/decide",
            post(admin_appeal_decide),
        )
        .route("/api/v1/admin/chat/threads/:id", get(admin_thread))
        .route(
            "/api/v1/admin/chat/users/:id/restrict",
            post(admin_restrict),
        )
}

async fn store_of_seller(state: &AppState, user_id: &str) -> Result<String> {
    let row =
        sqlx::query("SELECT id FROM stores WHERE owner_user_id = ? ORDER BY created_at LIMIT 1")
            .bind(user_id)
            .fetch_optional(&state.pool)
            .await?;
    row.map(|r| r.get::<String, _>("id"))
        .ok_or_else(|| ApiError::Forbidden("no store for this account".into()))
}

/// Seller canned text (offline auto-reply, templates) is delivered by
/// Nook itself, so it must pass the same detection as a chat message
/// (agent-08 F1: unchecked auto-reply was a leakage billboard).
fn check_canned_text(text: &str, max_chars: usize, what: &str) -> Result<()> {
    if text.chars().count() > max_chars {
        return Err(ApiError::BadRequest(format!(
            "{what} must be at most {max_chars} characters"
        )));
    }
    let v = analyze(text, &[]);
    if matches!(v.band, Band::Block | Band::BlockStrike) {
        return Err(ApiError::BadRequest(format!(
            "{what} cannot contain phone numbers, payment requests or external links. {}",
            v.reason_en
        )));
    }
    Ok(())
}

fn collect_strings(v: &Value, out: &mut Vec<String>) {
    match v {
        Value::String(t) => out.push(t.clone()),
        Value::Array(a) => a.iter().for_each(|x| collect_strings(x, out)),
        Value::Object(o) => o.values().for_each(|x| collect_strings(x, out)),
        _ => {}
    }
}

fn is_demo_name(name: &str) -> bool {
    name.contains("[DEMO") || name.contains("Not for Sale")
}

#[derive(Deserialize)]
struct OpenThread {
    store_id: Option<String>,
    product_id: Option<String>,
}

async fn open_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(body): Json<OpenThread>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    check_rate("chat_open", &auth.user_id, 30)?;
    let mut store_id = body.store_id.clone();
    let mut product: Option<Value> = None;
    if let Some(pid) = &body.product_id {
        let row =
            sqlx::query("SELECT id, store_id, name, price, image_path FROM products WHERE id = ?")
                .bind(pid)
                .fetch_optional(&state.pool)
                .await?
                .ok_or_else(|| ApiError::NotFound("product not found".into()))?;
        let name: String = row.get("name");
        if is_demo_name(&name) {
            return Err(ApiError::Forbidden(
                "demo product: chat is disabled for demo listings".into(),
            ));
        }
        store_id = Some(row.get("store_id"));
        product = Some(json!({"id": row.get::<String,_>("id"), "name": name,
            "price": row.get::<i64,_>("price"), "image_path": row.get::<Option<String>,_>("image_path")}));
    }
    let store_id =
        store_id.ok_or_else(|| ApiError::BadRequest("store_id or product_id required".into()))?;
    let store = sqlx::query("SELECT id, name, owner_user_id, status FROM stores WHERE id = ?")
        .bind(&store_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("store not found".into()))?;
    if store.get::<String, _>("status") == "suspended" {
        return Err(ApiError::Forbidden(
            "this store is suspended; chat is unavailable".into(),
        ));
    }
    if store.get::<Option<String>, _>("owner_user_id").as_deref() == Some(auth.user_id.as_str()) {
        return Err(ApiError::BadRequest(
            "you cannot chat with your own store".into(),
        ));
    }
    let existing =
        sqlx::query("SELECT id FROM chat_threads WHERE buyer_user_id = ? AND store_id = ?")
            .bind(&auth.user_id)
            .bind(&store_id)
            .fetch_optional(&state.pool)
            .await?;
    let thread_id = if let Some(r) = existing {
        r.get::<String, _>("id")
    } else {
        let id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO chat_threads (id, buyer_user_id, store_id) VALUES (?, ?, ?)")
            .bind(&id)
            .bind(&auth.user_id)
            .bind(&store_id)
            .execute(&state.pool)
            .await?;
        id
    };
    if let Some(p) = &product {
        // Pin product context in-flow (dedupe: skip if last context is same product)
        let last = sqlx::query("SELECT context_product_id FROM chat_messages WHERE thread_id = ? AND kind = 'context_product' ORDER BY created_at DESC LIMIT 1")
            .bind(&thread_id).fetch_optional(&state.pool).await?;
        let same = last
            .and_then(|r| r.get::<Option<String>, _>("context_product_id"))
            .as_deref()
            == p["id"].as_str();
        if !same {
            insert_system(
                &state,
                &thread_id,
                "context_product",
                &p.to_string(),
                p["id"].as_str(),
                None,
            )
            .await?;
        }
    }
    Ok((
        StatusCode::OK,
        Json(ApiResponse::new(json!({
        "thread_id": thread_id, "store_id": store_id,
        "store_name": store.get::<String,_>("name"), "product": product }))),
    ))
}

async fn insert_system(
    state: &AppState,
    thread_id: &str,
    kind: &str,
    body: &str,
    product_id: Option<&str>,
    order_id: Option<&str>,
) -> Result<()> {
    let seq: i64 = sqlx::query(
        "UPDATE chat_threads SET last_seq = last_seq + 1 WHERE id = ? RETURNING last_seq",
    )
    .bind(thread_id)
    .fetch_one(&state.pool)
    .await?
    .get("last_seq");
    sqlx::query("INSERT INTO chat_messages (id, thread_id, seq, sender_user_id, sender_role, kind, body, context_product_id, context_order_id) \
                 SELECT ?, ?, ?, buyer_user_id, 'system', ?, ?, ?, ? FROM chat_threads WHERE id = ?")
        .bind(Uuid::new_v4().to_string()).bind(thread_id).bind(seq).bind(kind).bind(body)
        .bind(product_id).bind(order_id).bind(thread_id).execute(&state.pool).await?;
    Ok(())
}

async fn thread_row(state: &AppState, thread_id: &str) -> Result<sqlx::sqlite::SqliteRow> {
    sqlx::query("SELECT t.*, s.name AS store_name, s.owner_user_id AS seller_user_id, s.status AS store_status \
                 FROM chat_threads t JOIN stores s ON s.id = t.store_id WHERE t.id = ?")
        .bind(thread_id).fetch_optional(&state.pool).await?
        .ok_or_else(|| ApiError::NotFound("thread not found".into()))
}

fn thread_json(r: &sqlx::sqlite::SqliteRow, viewer: &str) -> Value {
    let buyer: String = r.get("buyer_user_id");
    json!({
        "id": r.get::<String,_>("id"), "store_id": r.get::<String,_>("store_id"),
        "store_name": r.get::<String,_>("store_name"),
        "role": if viewer == buyer { "buyer" } else { "seller" },
        "status": r.get::<String,_>("status"),
        "last_message_preview": r.get::<Option<String>,_>("last_message_preview"),
        "last_message_at": r.get::<Option<String>,_>("last_message_at"),
        "unread": if viewer == buyer { r.get::<i64,_>("buyer_unread") } else { r.get::<i64,_>("seller_unread") },
        "created_at": r.get::<String,_>("created_at"),
    })
}

async fn list_threads_buyer(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let rows = sqlx::query(
        "SELECT t.*, s.name AS store_name, s.owner_user_id AS seller_user_id \
        FROM chat_threads t JOIN stores s ON s.id = t.store_id WHERE t.buyer_user_id = ? \
        ORDER BY COALESCE(t.last_message_at, t.created_at) DESC LIMIT 100",
    )
    .bind(&auth.user_id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(
        json!({ "threads": rows.iter().map(|r| thread_json(r, &auth.user_id)).collect::<Vec<_>>() }),
    )))
}

async fn list_threads_seller(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let store_id = store_of_seller(&state, &auth.user_id).await?;
    let rows = sqlx::query("SELECT t.*, s.name AS store_name, s.owner_user_id AS seller_user_id, u.name AS buyer_name \
        FROM chat_threads t JOIN stores s ON s.id = t.store_id JOIN users u ON u.id = t.buyer_user_id \
        WHERE t.store_id = ? ORDER BY COALESCE(t.last_message_at, t.created_at) DESC LIMIT 100")
        .bind(&store_id).fetch_all(&state.pool).await?;
    let threads: Vec<Value> = rows
        .iter()
        .map(|r| {
            let mut v = thread_json(r, &auth.user_id);
            v["buyer_name"] = json!(r.get::<String, _>("buyer_name"));
            v
        })
        .collect();
    Ok(Json(ApiResponse::new(json!({ "threads": threads }))))
}

#[derive(Deserialize)]
struct MsgQuery {
    after_seq: Option<i64>,
}

async fn list_messages(
    state: &AppState,
    auth: &AuthUser,
    thread_id: &str,
    after: i64,
    as_seller: bool,
) -> Result<Json<ApiResponse<Value>>> {
    let t = thread_row(state, thread_id).await?;
    let buyer: String = t.get("buyer_user_id");
    let seller: Option<String> = t.get("seller_user_id");
    let is_buyer = auth.user_id == buyer;
    let is_seller = seller.as_deref() == Some(auth.user_id.as_str());
    if as_seller && !is_seller {
        return Err(ApiError::NotFound("thread not found".into()));
    }
    if !as_seller && !is_buyer {
        return Err(ApiError::NotFound("thread not found".into()));
    }
    // Delivered/nudged visible to both; blocked visible only to sender.
    let rows = sqlx::query(
        "SELECT * FROM chat_messages WHERE thread_id = ? AND \
        ((seq IS NOT NULL AND seq > ?) OR (moderation_state = 'blocked' AND sender_user_id = ?)) \
        ORDER BY COALESCE(seq, 999999999), created_at LIMIT 200",
    )
    .bind(thread_id)
    .bind(after)
    .bind(&auth.user_id)
    .fetch_all(&state.pool)
    .await?;
    let msgs: Vec<Value> = rows
        .iter()
        .map(|r| {
            json!({
                "id": r.get::<String,_>("id"), "seq": r.get::<Option<i64>,_>("seq"),
                "sender_role": r.get::<String,_>("sender_role"), "kind": r.get::<String,_>("kind"),
                "body": r.get::<String,_>("body"),
                "mine": r.get::<String,_>("sender_user_id") == auth.user_id,
                "moderation_state": r.get::<String,_>("moderation_state"),
                "created_at": r.get::<String,_>("created_at"),
            })
        })
        .collect();
    Ok(Json(ApiResponse::new(
        json!({ "thread": thread_json(&t, &auth.user_id), "messages": msgs }),
    )))
}

async fn list_messages_buyer(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<MsgQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    list_messages(&state, &auth, &id, q.after_seq.unwrap_or(0), false).await
}
async fn list_messages_seller(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Query(q): Query<MsgQuery>,
) -> Result<Json<ApiResponse<Value>>> {
    list_messages(&state, &auth, &id, q.after_seq.unwrap_or(0), true).await
}

#[derive(Deserialize)]
struct SendBody {
    body: String,
    client_msg_id: Option<String>,
}

async fn restriction_check(state: &AppState, user_id: &str) -> Result<()> {
    let row =
        sqlx::query("SELECT restricted_until, suspended FROM chat_restrictions WHERE user_id = ?")
            .bind(user_id)
            .fetch_optional(&state.pool)
            .await?;
    if let Some(r) = row {
        if r.get::<i64, _>("suspended") == 1 {
            return Err(ApiError::Forbidden(
                "chat suspended; contact support".into(),
            ));
        }
        if let Some(until) = r.get::<Option<String>, _>("restricted_until") {
            let now: String = sqlx::query("SELECT datetime('now') AS n")
                .fetch_one(&state.pool)
                .await?
                .get("n");
            if until > now {
                return Err(ApiError::Forbidden(format!(
                    "chat restricted until {until}"
                )));
            }
        }
    }
    Ok(())
}

async fn send_message(
    state: &AppState,
    auth: &AuthUser,
    thread_id: &str,
    body: &SendBody,
    as_seller: bool,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    check_rate("chat_send", &auth.user_id, 30)?;
    let text = body.body.trim();
    if text.is_empty() || text.chars().count() > 2000 {
        return Err(ApiError::BadRequest(
            "message must be 1-2000 characters".into(),
        ));
    }
    restriction_check(state, &auth.user_id).await?;
    let t = thread_row(state, thread_id).await?;
    let buyer: String = t.get("buyer_user_id");
    let seller: Option<String> = t.get("seller_user_id");
    let (role, recipient): (&str, Option<String>) = if as_seller {
        if seller.as_deref() != Some(auth.user_id.as_str()) {
            return Err(ApiError::NotFound("thread not found".into()));
        }
        ("seller", Some(buyer.clone()))
    } else {
        if auth.user_id != buyer {
            return Err(ApiError::NotFound("thread not found".into()));
        }
        ("buyer", seller.clone())
    };
    if t.get::<String, _>("store_status") == "suspended" {
        return Err(ApiError::Forbidden(
            "this store is suspended; chat is unavailable".into(),
        ));
    }
    if (role == "buyer" && t.get::<i64, _>("seller_blocked") == 1)
        || (role == "seller" && t.get::<i64, _>("buyer_blocked") == 1)
    {
        return Err(ApiError::Forbidden("this conversation is blocked".into()));
    }
    // Idempotency
    if let Some(cid) = &body.client_msg_id {
        let dup = sqlx::query("SELECT id, seq, moderation_state FROM chat_messages WHERE sender_user_id = ? AND client_msg_id = ?")
            .bind(&auth.user_id).bind(cid).fetch_optional(&state.pool).await?;
        if let Some(d) = dup {
            return Ok((
                StatusCode::OK,
                Json(ApiResponse::new(json!({
                "id": d.get::<String,_>("id"), "seq": d.get::<Option<i64>,_>("seq"),
                "moderation_state": d.get::<String,_>("moderation_state"), "duplicate": true }))),
            ));
        }
    }
    // Recent same-sender bodies for split-number detection: last 20
    // delivered/nudged across ALL threads within 60 min (agent-08 F3:
    // same-thread last-5 was evaded by filler-aging and cross-thread
    // splits; blocked bodies were never seen by the recipient).
    let recent_rows = sqlx::query(
        "SELECT body FROM chat_messages WHERE sender_user_id = ? \
        AND kind = 'text' AND moderation_state != 'blocked' \
        AND created_at > datetime('now','-60 minutes') ORDER BY created_at DESC LIMIT 20",
    )
    .bind(&auth.user_id)
    .fetch_all(&state.pool)
    .await?;
    let recent: Vec<String> = recent_rows
        .iter()
        .rev()
        .map(|r| r.get::<String, _>("body"))
        .collect();
    let verdict = analyze(text, &recent);
    let msg_id = Uuid::new_v4().to_string();
    let blocked = matches!(verdict.band, Band::Block | Band::BlockStrike) && !SHADOW;

    if blocked {
        sqlx::query("INSERT INTO chat_messages (id, thread_id, seq, sender_user_id, sender_role, kind, body, client_msg_id, moderation_state, moderation_score, moderation_rules_json) \
                     VALUES (?, ?, NULL, ?, ?, 'text', ?, ?, 'blocked', ?, ?)")
            .bind(&msg_id).bind(thread_id).bind(&auth.user_id).bind(role).bind(text)
            .bind(&body.client_msg_id).bind(verdict.score)
            .bind(serde_json::to_string(&verdict.rules).unwrap_or_default())
            .execute(&state.pool).await?;
        let event_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO chat_moderation_events (id, message_id, user_id, rule, category, severity, action, rule_version) \
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
            .bind(&event_id).bind(&msg_id).bind(&auth.user_id)
            .bind(verdict.rules.first().copied().unwrap_or("block")).bind(verdict.category)
            .bind(verdict.score)
            .bind(if verdict.band == Band::BlockStrike { "block_strike" } else { "block" })
            .bind(RULE_VERSION).execute(&state.pool).await?;
        let mut strike_issued = false;
        if verdict.band == Band::BlockStrike {
            strike_issued = apply_strike(state, &auth.user_id, verdict.category, &event_id).await?;
        }
        return Ok((
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(ApiResponse::new(json!({
            "blocked": true, "message_id": msg_id, "event_id": event_id,
            "category": verdict.category, "strike_issued": strike_issued,
            "reason_en": verdict.reason_en, "reason_bn": verdict.reason_bn }))),
        ));
    }

    let seq: i64 = sqlx::query("UPDATE chat_threads SET last_seq = last_seq + 1, \
        last_message_preview = ?, last_message_at = datetime('now'), \
        buyer_unread = buyer_unread + ?, seller_unread = seller_unread + ?, \
        first_buyer_msg_at = CASE WHEN ? = 'buyer' AND first_buyer_msg_at IS NULL THEN datetime('now') ELSE first_buyer_msg_at END, \
        first_seller_reply_at = CASE WHEN ? = 'seller' AND first_seller_reply_at IS NULL AND first_buyer_msg_at IS NOT NULL THEN datetime('now') ELSE first_seller_reply_at END \
        WHERE id = ? RETURNING last_seq")
        .bind(text.chars().take(80).collect::<String>())
        .bind(if role == "seller" { 1 } else { 0 })
        .bind(if role == "buyer" { 1 } else { 0 })
        .bind(role).bind(role).bind(thread_id)
        .fetch_one(&state.pool).await?.get("last_seq");
    let mod_state = if verdict.band == Band::Nudge {
        "nudged"
    } else {
        "delivered"
    };
    sqlx::query("INSERT INTO chat_messages (id, thread_id, seq, sender_user_id, sender_role, kind, body, client_msg_id, moderation_state, moderation_score, moderation_rules_json) \
                 VALUES (?, ?, ?, ?, ?, 'text', ?, ?, ?, ?, ?)")
        .bind(&msg_id).bind(thread_id).bind(seq).bind(&auth.user_id).bind(role).bind(text)
        .bind(&body.client_msg_id).bind(mod_state).bind(verdict.score)
        .bind(serde_json::to_string(&verdict.rules).unwrap_or_default())
        .execute(&state.pool).await?;
    if verdict.band == Band::Nudge {
        let event_id = Uuid::new_v4().to_string();
        sqlx::query("INSERT INTO chat_moderation_events (id, message_id, user_id, rule, category, severity, action, rule_version) \
                     VALUES (?, ?, ?, ?, ?, ?, 'nudge', ?)")
            .bind(&event_id).bind(&msg_id).bind(&auth.user_id)
            .bind(verdict.rules.first().copied().unwrap_or("nudge")).bind(verdict.category)
            .bind(verdict.score).bind(RULE_VERSION).execute(&state.pool).await?;
    }
    // Offline auto-reply (seller away/vacation), labelled, once per thread per day
    let mut auto_reply = false;
    if role == "buyer" && t.get::<i64, _>("buyer_blocked") == 0 {
        let store_id: String = t.get("store_id");
        if let Some(s) = sqlx::query(
            "SELECT availability, offline_reply_en FROM chat_seller_settings WHERE store_id = ?",
        )
        .bind(&store_id)
        .fetch_optional(&state.pool)
        .await?
        {
            if s.get::<String, _>("availability") != "open" {
                let recent_auto: i64 = sqlx::query("SELECT COUNT(*) AS c FROM chat_messages WHERE thread_id = ? AND kind = 'system' AND body LIKE 'AUTO:%' AND created_at > datetime('now','-1 day')")
                    .bind(thread_id).fetch_one(&state.pool).await?.get("c");
                if recent_auto == 0 {
                    let stored = s
                        .get::<Option<String>, _>("offline_reply_en")
                        .unwrap_or_else(|| {
                            "The shop is away right now and will reply soon.".into()
                        });
                    // Re-check at send time: rows saved before detection
                    // existed (or by any other path) must not leak.
                    let txt = if check_canned_text(&stored, 300, "offline reply").is_ok() {
                        stored
                    } else {
                        "The shop is away right now and will reply soon.".into()
                    };
                    insert_system(
                        state,
                        thread_id,
                        "system",
                        &format!("AUTO:{txt}"),
                        None,
                        None,
                    )
                    .await?;
                    auto_reply = true;
                }
            }
        }
    }
    if let Some(recip) = &recipient {
        publish(
            recip,
            &json!({"type":"message.created","thread_id":thread_id,"seq":seq,
            "sender_role":role,"preview":text.chars().take(80).collect::<String>()})
            .to_string(),
        );
        // Email digest outbox (coalesced by worker rule: 1/thread/4h checked at send time in admin digest job)
        let _ = sqlx::query(
            "INSERT INTO chat_notification_outbox (id, user_id, thread_id) VALUES (?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(recip)
        .bind(thread_id)
        .execute(&state.pool)
        .await;
    }
    Ok((
        StatusCode::OK,
        Json(ApiResponse::new(json!({
        "id": msg_id, "seq": seq, "moderation_state": mod_state,
        "nudge": if verdict.band == Band::Nudge { json!({"reason_en": verdict.reason_en, "reason_bn": verdict.reason_bn}) } else { Value::Null },
        "auto_reply": auto_reply }))),
    ))
}

/// Strike ladder: warning(90d) -> 2nd same category = 7d restriction ->
/// 3rd/severe = 30d restriction. Ban/suspend only by human (admin).
async fn apply_strike(
    state: &AppState,
    user_id: &str,
    category: &str,
    event_id: &str,
) -> Result<bool> {
    let active: i64 = sqlx::query(
        "SELECT COUNT(*) AS c FROM chat_strikes WHERE user_id = ? AND category = ? \
        AND status = 'active' AND expires_at > datetime('now')",
    )
    .bind(user_id)
    .bind(category)
    .fetch_one(&state.pool)
    .await?
    .get("c");
    sqlx::query(
        "INSERT INTO chat_strikes (id, user_id, category, expires_at, source_event_id) \
                 VALUES (?, ?, ?, datetime('now','+90 days'), ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(category)
    .bind(event_id)
    .execute(&state.pool)
    .await?;
    let restrict_days = match active + 1 {
        2 => Some(7),
        n if n >= 3 => Some(30),
        _ => None,
    };
    if let Some(days) = restrict_days {
        sqlx::query("INSERT INTO chat_restrictions (user_id, restricted_until, reason) VALUES (?, datetime('now', ?), ?) \
                     ON CONFLICT(user_id) DO UPDATE SET restricted_until = excluded.restricted_until, reason = excluded.reason, updated_at = datetime('now')")
            .bind(user_id).bind(format!("+{days} days")).bind(format!("chat strikes: {category}"))
            .execute(&state.pool).await?;
    }
    Ok(true)
}

async fn send_buyer(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<SendBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    send_message(&state, &auth, &id, &b, false).await
}
async fn send_seller(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<SendBody>,
) -> Result<(StatusCode, Json<ApiResponse<Value>>)> {
    send_message(&state, &auth, &id, &b, true).await
}

async fn mark_read(
    state: &AppState,
    auth: &AuthUser,
    thread_id: &str,
    as_seller: bool,
) -> Result<Json<ApiResponse<Value>>> {
    check_rate("chat_read", &auth.user_id, 120)?;
    let t = thread_row(state, thread_id).await?;
    let buyer: String = t.get("buyer_user_id");
    let seller: Option<String> = t.get("seller_user_id");
    if as_seller && seller.as_deref() != Some(auth.user_id.as_str()) {
        return Err(ApiError::NotFound("thread not found".into()));
    }
    if !as_seller && auth.user_id != buyer {
        return Err(ApiError::NotFound("thread not found".into()));
    }
    let last_seq: i64 = t.get("last_seq");
    if as_seller {
        sqlx::query(
            "UPDATE chat_threads SET seller_unread = 0, seller_last_read_seq = ? WHERE id = ?",
        )
        .bind(last_seq)
        .bind(thread_id)
        .execute(&state.pool)
        .await?;
    } else {
        sqlx::query(
            "UPDATE chat_threads SET buyer_unread = 0, buyer_last_read_seq = ? WHERE id = ?",
        )
        .bind(last_seq)
        .bind(thread_id)
        .execute(&state.pool)
        .await?;
    }
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}
async fn read_buyer(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    mark_read(&state, &auth, &id, false).await
}
async fn read_seller(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    mark_read(&state, &auth, &id, true).await
}

async fn unread_buyer(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let c: i64 = sqlx::query(
        "SELECT COALESCE(SUM(buyer_unread),0) AS c FROM chat_threads WHERE buyer_user_id = ?",
    )
    .bind(&auth.user_id)
    .fetch_one(&state.pool)
    .await?
    .get("c");
    Ok(Json(ApiResponse::new(json!({ "unread": c }))))
}
async fn unread_seller(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    // Count only, no content (board D3 recommendation).
    let store_id = store_of_seller(&state, &auth.user_id).await?;
    let c: i64 = sqlx::query(
        "SELECT COALESCE(SUM(seller_unread),0) AS c FROM chat_threads WHERE store_id = ?",
    )
    .bind(&store_id)
    .fetch_one(&state.pool)
    .await?
    .get("c");
    Ok(Json(ApiResponse::new(json!({ "unread": c }))))
}

#[derive(Deserialize)]
struct ReportBody {
    reason: String,
}
async fn report_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<ReportBody>,
) -> Result<Json<ApiResponse<Value>>> {
    check_rate("chat_report", &auth.user_id, 5)?;
    let t = thread_row(&state, &id).await?;
    let buyer: String = t.get("buyer_user_id");
    let seller: Option<String> = t.get("seller_user_id");
    let reported = if auth.user_id == buyer {
        seller.clone()
    } else if seller.as_deref() == Some(auth.user_id.as_str()) {
        Some(buyer)
    } else {
        return Err(ApiError::NotFound("thread not found".into()));
    };
    let open: i64 = sqlx::query("SELECT COUNT(*) AS c FROM chat_reports WHERE thread_id = ? AND reporter_id = ? AND status = 'open'")
        .bind(&id).bind(&auth.user_id).fetch_one(&state.pool).await?.get("c");
    if open > 0 {
        return Ok(Json(ApiResponse::new(
            json!({ "ok": true, "duplicate": true }),
        )));
    }
    sqlx::query("INSERT INTO chat_reports (id, thread_id, reporter_id, reported_id, reason) VALUES (?, ?, ?, ?, ?)")
        .bind(Uuid::new_v4().to_string()).bind(&id).bind(&auth.user_id)
        .bind(reported.unwrap_or_default()).bind(b.reason.chars().take(500).collect::<String>())
        .execute(&state.pool).await?;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}

async fn block_user(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    check_rate("chat_block", &auth.user_id, 10)?;
    let t = thread_row(&state, &id).await?;
    let buyer: String = t.get("buyer_user_id");
    if auth.user_id == buyer {
        sqlx::query("UPDATE chat_threads SET buyer_blocked = 1 WHERE id = ?")
            .bind(&id)
            .execute(&state.pool)
            .await?;
    } else if t.get::<Option<String>, _>("seller_user_id").as_deref() == Some(auth.user_id.as_str())
    {
        sqlx::query("UPDATE chat_threads SET seller_blocked = 1 WHERE id = ?")
            .bind(&id)
            .execute(&state.pool)
            .await?;
    } else {
        return Err(ApiError::NotFound("thread not found".into()));
    }
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}

#[derive(Deserialize)]
struct AppealBody {
    note: Option<String>,
}
async fn appeal(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(msg_id): Path<String>,
    Json(b): Json<AppealBody>,
) -> Result<Json<ApiResponse<Value>>> {
    check_rate("chat_appeal", &auth.user_id, 5)?;
    let ev = sqlx::query("SELECT id FROM chat_moderation_events WHERE message_id = ? AND user_id = ? ORDER BY created_at DESC LIMIT 1")
        .bind(&msg_id).bind(&auth.user_id).fetch_optional(&state.pool).await?
        .ok_or_else(|| ApiError::NotFound("no moderation event for this message".into()))?;
    sqlx::query(
        "INSERT OR IGNORE INTO chat_appeals (id, event_id, user_id, note) VALUES (?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(ev.get::<String, _>("id"))
    .bind(&auth.user_id)
    .bind(
        b.note
            .unwrap_or_default()
            .chars()
            .take(500)
            .collect::<String>(),
    )
    .execute(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}

/// Response-time badge: median first reply over threads with both stamps.
async fn store_badge(
    State(state): State<AppState>,
    Path(store_id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    let exists = sqlx::query("SELECT id FROM stores WHERE id = ?")
        .bind(&store_id)
        .fetch_optional(&state.pool)
        .await?;
    if exists.is_none() {
        return Err(ApiError::NotFound("store not found".into()));
    }
    let rows = sqlx::query("SELECT (julianday(first_seller_reply_at) - julianday(first_buyer_msg_at)) * 24.0 AS hrs \
        FROM chat_threads WHERE store_id = ? AND first_buyer_msg_at IS NOT NULL AND first_seller_reply_at IS NOT NULL \
        AND first_buyer_msg_at > datetime('now','-30 days')")
        .bind(&store_id).fetch_all(&state.pool).await?;
    let mut hrs: Vec<f64> = rows
        .iter()
        .map(|r| r.get::<f64, _>("hrs"))
        .filter(|h| *h >= 0.0)
        .collect();
    hrs.sort_by(|a, b| a.partial_cmp(b).unwrap());
    let n = hrs.len();
    let median = if n == 0 { None } else { Some(hrs[n / 2]) };
    let label = match (n, median) {
        (n, Some(m)) if n >= 5 && m <= 1.0 => Some("Usually replies within 1 hour"),
        (n, Some(m)) if n >= 5 && m <= 6.0 => Some("Usually replies within a few hours"),
        (n, Some(m)) if n >= 5 && m <= 24.0 => Some("Usually replies within a day"),
        _ => None,
    };
    // Bucketed median only; exact float + counts were an enumeration oracle.
    let median_bucket = match median {
        Some(m) if n >= 5 && m <= 1.0 => Some(1.0),
        Some(m) if n >= 5 && m <= 6.0 => Some(6.0),
        Some(m) if n >= 5 && m <= 24.0 => Some(24.0),
        _ => None,
    };
    Ok(Json(ApiResponse::new(
        json!({ "conversations": if n >= 5 { n } else { 0 }, "median_hours": median_bucket,
        "label_en": label, "fast_responder": matches!((n, median), (n, Some(m)) if n >= 10 && m <= 1.0) }),
    )))
}

// ---------- WS ticket + socket ----------
fn mint_ticket(user_id: &str, mode: &str) -> Result<String> {
    check_rate("chat_ws_ticket", user_id, 10)?;
    let ticket = Uuid::new_v4().to_string();
    if let Ok(mut h) = hub().lock() {
        h.tickets.retain(|_, (_, _, exp)| *exp > Instant::now());
        let outstanding = h.tickets.values().filter(|(u, _, _)| u == user_id).count();
        if outstanding >= 5 {
            return Err(ApiError::TooManyRequests(
                "too many outstanding chat tickets".into(),
                60,
            ));
        }
        h.tickets.insert(
            ticket.clone(),
            (
                user_id.to_string(),
                mode.to_string(),
                Instant::now() + Duration::from_secs(60),
            ),
        );
    }
    Ok(ticket)
}
async fn ws_ticket_buyer(
    State(_s): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    Ok(Json(ApiResponse::new(
        json!({ "ticket": mint_ticket(&auth.user_id, "buyer")? }),
    )))
}
async fn ws_ticket_seller(
    State(_s): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    Ok(Json(ApiResponse::new(
        json!({ "ticket": mint_ticket(&auth.user_id, "seller")? }),
    )))
}

#[derive(Deserialize)]
struct WsQuery {
    ticket: String,
}
async fn ws_upgrade(
    State(state): State<AppState>,
    ws: WebSocketUpgrade,
    Query(q): Query<WsQuery>,
) -> impl IntoResponse {
    let claim = hub().lock().ok().and_then(|mut h| {
        let v = h.tickets.remove(&q.ticket)?;
        if v.2 < Instant::now() {
            None
        } else {
            Some((v.0, v.1))
        }
    });
    match claim {
        Some((user_id, _mode)) => ws
            .max_message_size(16 * 1024)
            .on_upgrade(move |socket| ws_session(socket, user_id, state))
            .into_response(),
        None => (StatusCode::UNAUTHORIZED, "invalid ticket").into_response(),
    }
}

async fn ws_session(mut socket: WebSocket, user_id: String, state: AppState) {
    let (tx, mut rx) = mpsc::unbounded_channel::<String>();
    if let Ok(mut h) = hub().lock() {
        let list = h.sockets.entry(user_id.clone()).or_default();
        list.retain(|t| !t.is_closed());
        if list.len() >= 5 {
            return; // per-user socket cap (agent-08 F7)
        }
        list.push(tx);
        h.presence.insert(user_id.clone(), Instant::now());
    }
    // Typing relay guard: only to the other participant of a real
    // thread, max 30 frames/min per socket. thread -> recipient cache.
    let mut typing_cache: HashMap<String, Option<String>> = HashMap::new();
    let mut typing_window = Instant::now();
    let mut typing_count = 0u32;
    let mut heartbeat = tokio::time::interval(Duration::from_secs(25));
    loop {
        tokio::select! {
            _ = heartbeat.tick() => {
                if socket.send(Message::Ping(vec![])).await.is_err() { break; }
            }
            Some(payload) = rx.recv() => {
                if socket.send(Message::Text(payload)).await.is_err() { break; }
            }
            msg = socket.recv() => {
                match msg {
                    Some(Ok(Message::Text(t))) => {
                        // typing relay only; body never trusted for content
                        if let Ok(v) = serde_json::from_str::<Value>(&t) {
                            if v["type"] == "typing" {
                                if typing_window.elapsed() > Duration::from_secs(60) {
                                    typing_window = Instant::now();
                                    typing_count = 0;
                                }
                                typing_count += 1;
                                if typing_count <= 30 {
                                    if let Some(thread_id) = v["thread_id"].as_str() {
                                        let recipient = match typing_cache.get(thread_id) {
                                            Some(r) => r.clone(),
                                            None => {
                                                let row = sqlx::query(
                                                    "SELECT t.buyer_user_id AS buyer, s.owner_user_id AS seller \
                                                     FROM chat_threads t JOIN stores s ON s.id = t.store_id WHERE t.id = ?")
                                                    .bind(thread_id).fetch_optional(&state.pool).await
                                                    .ok().flatten();
                                                let r = row.and_then(|row| {
                                                    let buyer: String = row.get("buyer");
                                                    let seller: Option<String> = row.get("seller");
                                                    if user_id == buyer { seller }
                                                    else if seller.as_deref() == Some(user_id.as_str()) { Some(buyer) }
                                                    else { None }
                                                });
                                                if typing_cache.len() < 64 {
                                                    typing_cache.insert(thread_id.to_string(), r.clone());
                                                }
                                                r
                                            }
                                        };
                                        if let Some(to) = recipient {
                                            publish(&to, &json!({"type":"typing","thread_id":thread_id}).to_string());
                                        }
                                    }
                                }
                            }
                        }
                    }
                    Some(Ok(Message::Close(_))) | None => break,
                    Some(Err(_)) => break,
                    _ => {}
                }
            }
        }
    }
    if let Ok(mut h) = hub().lock() {
        h.presence.remove(&user_id);
    }
}

// ---------- seller templates / availability ----------
async fn get_templates(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    let store_id = store_of_seller(&state, &auth.user_id).await?;
    let row = sqlx::query(
        "SELECT templates_json, availability FROM chat_seller_settings WHERE store_id = ?",
    )
    .bind(&store_id)
    .fetch_optional(&state.pool)
    .await?;
    let (templates, availability) = match row {
        Some(r) => (
            r.get::<Option<String>, _>("templates_json"),
            r.get::<String, _>("availability"),
        ),
        None => (None, "open".to_string()),
    };
    Ok(Json(ApiResponse::new(json!({
        "templates": templates.and_then(|t| serde_json::from_str::<Value>(&t).ok()).unwrap_or(json!([])),
        "availability": availability }))))
}
#[derive(Deserialize)]
struct TemplatesBody {
    templates: Value,
}
async fn put_templates(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(b): Json<TemplatesBody>,
) -> Result<Json<ApiResponse<Value>>> {
    check_rate("chat_templates", &auth.user_id, 10)?;
    let serialized = b.templates.to_string();
    if serialized.len() > 8192 {
        return Err(ApiError::BadRequest(
            "templates are too large (max 8 KB)".into(),
        ));
    }
    let mut strings = Vec::new();
    collect_strings(&b.templates, &mut strings);
    if strings.len() > 40 {
        return Err(ApiError::BadRequest(
            "too many template fields (max 40)".into(),
        ));
    }
    for t in &strings {
        check_canned_text(t, 500, "template")?;
    }
    // Split-across-fields leakage must not pass either.
    check_canned_text(&strings.join(" "), 8192, "template")?;
    let store_id = store_of_seller(&state, &auth.user_id).await?;
    sqlx::query("INSERT INTO chat_seller_settings (store_id, templates_json) VALUES (?, ?) \
                 ON CONFLICT(store_id) DO UPDATE SET templates_json = excluded.templates_json, updated_at = datetime('now')")
        .bind(&store_id).bind(serialized).execute(&state.pool).await?;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}
#[derive(Deserialize)]
struct AvailabilityBody {
    availability: String,
    offline_reply_en: Option<String>,
    offline_reply_bn: Option<String>,
}
async fn put_availability(
    State(state): State<AppState>,
    auth: AuthUser,
    Json(b): Json<AvailabilityBody>,
) -> Result<Json<ApiResponse<Value>>> {
    check_rate("chat_availability", &auth.user_id, 10)?;
    if !["open", "away", "vacation"].contains(&b.availability.as_str()) {
        return Err(ApiError::BadRequest(
            "availability must be open|away|vacation".into(),
        ));
    }
    if let Some(t) = &b.offline_reply_en {
        check_canned_text(t, 300, "offline reply")?;
    }
    if let Some(t) = &b.offline_reply_bn {
        check_canned_text(t, 300, "offline reply")?;
    }
    let store_id = store_of_seller(&state, &auth.user_id).await?;
    sqlx::query("INSERT INTO chat_seller_settings (store_id, availability, offline_reply_en, offline_reply_bn) VALUES (?, ?, ?, ?) \
                 ON CONFLICT(store_id) DO UPDATE SET availability = excluded.availability, \
                 offline_reply_en = excluded.offline_reply_en, offline_reply_bn = excluded.offline_reply_bn, updated_at = datetime('now')")
        .bind(&store_id).bind(&b.availability).bind(&b.offline_reply_en).bind(&b.offline_reply_bn)
        .execute(&state.pool).await?;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}

/// After a strike is overturned, recompute the restriction from the
/// remaining active strikes (agent-08 F6: a successful appeal left
/// the 7-day restriction in place). Admin-imposed suspension and
/// admin-action restrictions are never touched here.
async fn recompute_restriction(state: &AppState, user_id: &str) {
    let row = sqlx::query(
        "SELECT COALESCE(MAX(c),0) AS m FROM (\
        SELECT COUNT(*) AS c FROM chat_strikes WHERE user_id = ? \
        AND status = 'active' AND expires_at > datetime('now') GROUP BY category)",
    )
    .bind(user_id)
    .fetch_optional(&state.pool)
    .await
    .ok()
    .flatten();
    let max_active: i64 = row.map(|r| r.get("m")).unwrap_or(0);
    if max_active < 2 {
        let _ = sqlx::query(
            "UPDATE chat_restrictions SET restricted_until = NULL, \
            updated_at = datetime('now') WHERE user_id = ? AND suspended = 0 \
            AND reason LIKE 'chat strikes:%'",
        )
        .bind(user_id)
        .execute(&state.pool)
        .await;
    }
}

// ---------- admin ----------
async fn admin_queue(
    State(state): State<AppState>,
    auth: AuthUser,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    let events = sqlx::query(
        "SELECT e.*, m.body AS body, m.thread_id AS thread_id, u.email AS user_email \
        FROM chat_moderation_events e LEFT JOIN chat_messages m ON m.id = e.message_id \
        LEFT JOIN users u ON u.id = e.user_id WHERE e.decision IS NULL AND e.action != 'nudge' \
        ORDER BY e.severity DESC, e.created_at DESC LIMIT 100",
    )
    .fetch_all(&state.pool)
    .await?;
    let appeals = sqlx::query("SELECT a.*, e.rule, e.category, e.severity FROM chat_appeals a \
        JOIN chat_moderation_events e ON e.id = a.event_id WHERE a.status = 'open' ORDER BY a.created_at DESC LIMIT 100")
        .fetch_all(&state.pool).await?;
    let reports = sqlx::query(
        "SELECT * FROM chat_reports WHERE status = 'open' ORDER BY created_at DESC LIMIT 100",
    )
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(json!({
        "events": events.iter().map(|r| json!({
            "id": r.get::<String,_>("id"), "user_id": r.get::<String,_>("user_id"),
            "user_email": r.get::<Option<String>,_>("user_email"),
            "rule": r.get::<String,_>("rule"), "category": r.get::<String,_>("category"),
            "severity": r.get::<i64,_>("severity"), "action": r.get::<String,_>("action"),
            "body": r.get::<Option<String>,_>("body"), "thread_id": r.get::<Option<String>,_>("thread_id"),
            "created_at": r.get::<String,_>("created_at") })).collect::<Vec<_>>(),
        "appeals": appeals.iter().map(|r| json!({
            "id": r.get::<String,_>("id"), "event_id": r.get::<String,_>("event_id"),
            "user_id": r.get::<String,_>("user_id"), "note": r.get::<Option<String>,_>("note"),
            "rule": r.get::<String,_>("rule"), "created_at": r.get::<String,_>("created_at") })).collect::<Vec<_>>(),
        "reports": reports.iter().map(|r| json!({
            "id": r.get::<String,_>("id"), "thread_id": r.get::<String,_>("thread_id"),
            "reporter_id": r.get::<String,_>("reporter_id"), "reported_id": r.get::<String,_>("reported_id"),
            "reason": r.get::<String,_>("reason"), "created_at": r.get::<String,_>("created_at") })).collect::<Vec<_>>(),
    }))))
}

#[derive(Deserialize)]
struct DecideBody {
    decision: String,
} // uphold | overturn
async fn admin_decide(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<DecideBody>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    if !["uphold", "overturn"].contains(&b.decision.as_str()) {
        return Err(ApiError::BadRequest(
            "decision must be uphold|overturn".into(),
        ));
    }
    let ev = sqlx::query("SELECT user_id FROM chat_moderation_events WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("moderation event not found".into()))?;
    sqlx::query("UPDATE chat_moderation_events SET decision = ?, reviewer_id = ?, \
                 overturned_at = CASE WHEN ? = 'overturn' THEN datetime('now') ELSE overturned_at END WHERE id = ?")
        .bind(&b.decision).bind(&auth.user_id).bind(&b.decision).bind(&id).execute(&state.pool).await?;
    if b.decision == "overturn" {
        sqlx::query("UPDATE chat_strikes SET status = 'overturned' WHERE source_event_id = ?")
            .bind(&id)
            .execute(&state.pool)
            .await?;
        recompute_restriction(&state, &ev.get::<String, _>("user_id")).await;
    }
    audit(&state, &auth.user_id, "chat_event_decide", &id).await;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}
async fn admin_appeal_decide(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
    Json(b): Json<DecideBody>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    let status = match b.decision.as_str() {
        "overturn" => "overturned",
        "uphold" => "upheld",
        _ => {
            return Err(ApiError::BadRequest(
                "decision must be uphold|overturn".into(),
            ))
        }
    };
    let row = sqlx::query("SELECT event_id, user_id FROM chat_appeals WHERE id = ?")
        .bind(&id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("appeal not found".into()))?;
    sqlx::query("UPDATE chat_appeals SET status = ? WHERE id = ?")
        .bind(status)
        .bind(&id)
        .execute(&state.pool)
        .await?;
    if status == "overturned" {
        let event_id: String = row.get("event_id");
        sqlx::query("UPDATE chat_moderation_events SET decision = 'overturn', reviewer_id = ?, overturned_at = datetime('now') WHERE id = ?")
            .bind(&auth.user_id).bind(&event_id).execute(&state.pool).await?;
        sqlx::query("UPDATE chat_strikes SET status = 'overturned' WHERE source_event_id = ?")
            .bind(&event_id)
            .execute(&state.pool)
            .await?;
        recompute_restriction(&state, &row.get::<String, _>("user_id")).await;
    }
    audit(&state, &auth.user_id, "chat_appeal_decide", &id).await;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}

async fn admin_thread(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(id): Path<String>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    // Access only when flagged/reported (board D8), audit-logged.
    let flagged: i64 = sqlx::query("SELECT (SELECT COUNT(*) FROM chat_reports WHERE thread_id = ?) + \
        (SELECT COUNT(*) FROM chat_moderation_events e JOIN chat_messages m ON m.id = e.message_id WHERE m.thread_id = ?) AS c")
        .bind(&id).bind(&id).fetch_one(&state.pool).await?.get("c");
    if flagged == 0 {
        return Err(ApiError::Forbidden(
            "admin chat access requires a report or moderation flag".into(),
        ));
    }
    audit(&state, &auth.user_id, "chat_thread_read", &id).await;
    let rows = sqlx::query(
        "SELECT * FROM chat_messages WHERE thread_id = ? ORDER BY created_at LIMIT 300",
    )
    .bind(&id)
    .fetch_all(&state.pool)
    .await?;
    Ok(Json(ApiResponse::new(
        json!({ "messages": rows.iter().map(|r| json!({
        "id": r.get::<String,_>("id"), "sender_role": r.get::<String,_>("sender_role"),
        "kind": r.get::<String,_>("kind"), "body": r.get::<String,_>("body"),
        "moderation_state": r.get::<String,_>("moderation_state"),
        "created_at": r.get::<String,_>("created_at") })).collect::<Vec<_>>() }),
    )))
}

#[derive(Deserialize)]
struct RestrictBody {
    days: Option<i64>,
    suspend: Option<bool>,
}
async fn admin_restrict(
    State(state): State<AppState>,
    auth: AuthUser,
    Path(user_id): Path<String>,
    Json(b): Json<RestrictBody>,
) -> Result<Json<ApiResponse<Value>>> {
    require_role(&auth, &["admin"])?;
    // Human-confirmed ban/restriction only.
    let days = b.days.unwrap_or(0).clamp(0, 365);
    sqlx::query("INSERT INTO chat_restrictions (user_id, restricted_until, suspended, reason) \
                 VALUES (?, CASE WHEN ? > 0 THEN datetime('now', ?) ELSE NULL END, ?, 'admin action') \
                 ON CONFLICT(user_id) DO UPDATE SET restricted_until = excluded.restricted_until, \
                 suspended = excluded.suspended, updated_at = datetime('now')")
        .bind(&user_id).bind(days).bind(format!("+{days} days"))
        .bind(if b.suspend.unwrap_or(false) { 1 } else { 0 })
        .execute(&state.pool).await?;
    audit(&state, &auth.user_id, "chat_user_restrict", &user_id).await;
    Ok(Json(ApiResponse::new(json!({ "ok": true }))))
}

async fn audit(state: &AppState, admin_id: &str, action: &str, target: &str) {
    let _ = sqlx::query(
        "INSERT INTO chat_admin_audit (id, admin_id, action, target) VALUES (?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(admin_id)
    .bind(action)
    .bind(target)
    .execute(&state.pool)
    .await;
}
