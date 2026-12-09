//! Auth routes, mounted at `/api/v1/auth` (see [`router`]).
//!
//! - `POST /register` — create a buyer account, returns user + JWT (201).
//!   Duplicate email → 409 with a neutral message that does not confirm
//!   whether the email has an account (B1-06).
//! - `POST /login` — email + password, returns user + JWT (200).
//! - `POST /refresh` — authenticated; issues a fresh token, same user,
//!   with a fresh `jti` and the session's original `iat` preserved, so
//!   the 30-day absolute session cap (B1-04) is measured from login.
//!   Tokens live 30 days (`crate::config::JWT_TTL_SECS`).
//! - `GET /me` — authenticated; current user profile.
//! - `PATCH /me` — authenticated; update `name` / `phone` only.
//!   Email change is NOT allowed here.
//! - `POST /change-password` — authenticated; verify current password,
//!   set a new one (8–128 chars, common passwords rejected, must differ
//!   from the current one — B1-09, B1-14). Bumps `users.token_version`,
//!   revoking all existing sessions (B1-03).
//!
//! Brute-force protection (B1-02): login/register failures are counted
//! per email and per IP (when the server supplies connect info); 5
//! failures → 15-minute lockout (429). Unknown-email logins pay a dummy
//! Argon2 verify so their timing matches the wrong-password path (B1-12).
//!
//! All success bodies use the `{"data": ...}` envelope
//! (`crate::models::ApiResponse`). Passwords use the helpers in
//! `crate::auth` (`hash_password` / `verify_password` / `encode_token`);
//! `password_hash` is never returned in any response.

use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, State};
use axum::http::{header::AUTHORIZATION, HeaderMap, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{
    decode_token, dummy_password_hash, encode_token_full, hash_password_async, validate_password,
    verify_password_async, AuthUser, ROLE_BUYER,
};
use crate::config::JWT_MAX_SESSION_SECS;
use crate::error::{ApiError, Result};
use crate::models::seller::valid_bd_phone;
use crate::models::user::{
    AuthResponse, ChangePasswordRequest, ChangePasswordResponse, LoginRequest, RegisterRequest,
    UpdateMeRequest, User,
};
use crate::models::ApiResponse;
use crate::ratelimit::{check_rate_window, check_write_churn, limits::REGISTER_PER_HOUR};
use crate::routes::orders::restore_orders_for_deleted_user;
use crate::routes::products::recompute_product_rating;
use crate::state::AppState;
use crate::uploads::{remove_kyc_store_dir, remove_local_upload};

/// Mount point (wired by the parent in `main.rs`):
/// `.nest("/api/v1/auth", crate::routes::auth::router())`
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/register", post(register))
        .route("/login", post(login))
        .route("/refresh", post(refresh))
        .route("/me", get(get_me).patch(update_me))
        .route("/change-password", post(change_password))
        .route("/password-reset/request", post(request_password_reset))
        .route("/password-reset/confirm", post(confirm_password_reset))
        .route("/account", axum::routing::delete(delete_account))
}

// ---------------------------------------------------------------------------
// Validation helpers (unit-tested below)
// ---------------------------------------------------------------------------

/// Minimal email check: `local@domain.tld`, no spaces, non-empty parts.
pub fn is_valid_email(email: &str) -> bool {
    if email.contains(' ') || email.is_empty() {
        return false;
    }
    let mut parts = email.split('@');
    let (Some(local), Some(domain), None) = (parts.next(), parts.next(), parts.next()) else {
        return false;
    };
    if local.is_empty() || domain.is_empty() {
        return false;
    }
    if domain.starts_with('.') || domain.ends_with('.') || !domain.contains('.') {
        return false;
    }
    domain.split('.').all(|label| !label.is_empty())
}

/// Normalize for storage/lookup: trimmed + lowercased, so
/// `Alice@Example.com` and `alice@example.com` are the same account.
/// (B1-07 buyer side; the seller side is FX-B4's file.)
fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

fn validate_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("name must not be empty".into()));
    }
    Ok(name.to_string())
}

// ---------------------------------------------------------------------------
// Brute-force protection (B1-02): in-memory per-email + per-IP counters
// ---------------------------------------------------------------------------

/// Failures before lockout, and how long the lockout lasts.
const MAX_AUTH_FAILURES: u32 = 5;
const AUTH_LOCKOUT: Duration = Duration::from_secs(15 * 60);
/// Bound on tracked keys so a flood of distinct emails cannot grow
/// the map without limit (Loop 30 P2). At the cap, inserting a NEW
/// key evicts, in order: expired locks / stale partial counters,
/// then the least-recently-failed unlocked record, then (only if
/// every record is locked) the lock expiring soonest. Refusing to
/// track a new key instead would leave that account/IP with NO
/// lockout at all while the map is full of locks — worse than
/// freeing the lock nearest expiry. Existing keys are never
/// evicted by their own failure (the old prune deleted every
/// unlocked record, including the caller's, resetting its count).
const MAX_TRACKED_KEYS: usize = 10_000;

#[derive(Debug, Clone, Copy)]
struct AttemptRecord {
    failures: u32,
    locked_until: Option<Instant>,
    /// Last recorded failure. A partial counter (1..max-1) older
    /// than the lockout window is stale and restarts from zero —
    /// previously 4 failures sat forever and one more months
    /// later tripped a lock. Also the eviction age key.
    last_failure: Instant,
}

/// Failure counter with lockout. Pure logic (no globals) so it is
/// unit-testable; the live handlers share one process-global instance
/// below (`AUTH_ATTEMPTS`).
#[derive(Debug)]
pub struct AttemptTracker {
    records: HashMap<String, AttemptRecord>,
    max_failures: u32,
    lockout: Duration,
}

impl AttemptTracker {
    pub fn new() -> Self {
        Self::with_limits(MAX_AUTH_FAILURES, AUTH_LOCKOUT)
    }

    pub fn with_limits(max_failures: u32, lockout: Duration) -> Self {
        Self {
            records: HashMap::new(),
            max_failures,
            lockout,
        }
    }

    /// Record a failure for `key`. Returns true if this failure trips (or
    /// re-trips) the lockout. A failure after an expired lockout restarts
    /// the counter from zero.
    /// Make room for a new key at the cap (see MAX_TRACKED_KEYS).
    fn evict_for_new_key(&mut self, now: Instant) {
        if self.records.len() < MAX_TRACKED_KEYS {
            return;
        }
        let lockout = self.lockout;
        self.records.retain(|_, r| match r.locked_until {
            Some(until) => until > now,
            None => now.duration_since(r.last_failure) < lockout,
        });
        while self.records.len() >= MAX_TRACKED_KEYS {
            // Oldest unlocked first; if all locked, soonest expiry.
            let victim = self
                .records
                .iter()
                .filter(|(_, r)| r.locked_until.is_none())
                .min_by_key(|(_, r)| r.last_failure)
                .map(|(k, _)| k.clone())
                .or_else(|| {
                    self.records
                        .iter()
                        .min_by_key(|(_, r)| r.locked_until)
                        .map(|(k, _)| k.clone())
                });
            match victim {
                Some(k) => {
                    self.records.remove(&k);
                }
                None => break,
            }
        }
    }

    pub fn record_failure(&mut self, key: &str) -> bool {
        let now = Instant::now();
        if !self.records.contains_key(key) {
            self.evict_for_new_key(now);
        }
        let rec = self
            .records
            .entry(key.to_string())
            .or_insert(AttemptRecord {
                failures: 0,
                locked_until: None,
                last_failure: now,
            });
        match rec.locked_until {
            Some(until) if until <= now => {
                rec.failures = 0;
                rec.locked_until = None;
            }
            // Stale partial counter: failures older than the
            // lockout window no longer count toward a lock.
            None if now.duration_since(rec.last_failure) >= self.lockout => {
                rec.failures = 0;
            }
            _ => {}
        }
        rec.failures += 1;
        rec.last_failure = now;
        if rec.failures >= self.max_failures {
            rec.locked_until = Some(now + self.lockout);
            true
        } else {
            false
        }
    }

    pub fn is_locked(&self, key: &str) -> bool {
        self.locked_remaining_secs(key).is_some()
    }

    /// Loop 28 (E7 P2-1): seconds until `key`'s lock opens, rounded
    /// up (never 0 while still locked), or `None` when not locked.
    /// This is what the 429's `Retry-After` must say — the lock is
    /// 900 s, not the old hardcoded 60.
    pub fn locked_remaining_secs(&self, key: &str) -> Option<u64> {
        let until = self.records.get(key)?.locked_until?;
        let remaining = until.checked_duration_since(Instant::now())?;
        if remaining.is_zero() {
            return None;
        }
        Some((remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0)).max(1))
    }

    pub fn clear(&mut self, key: &str) {
        self.records.remove(key);
    }
}

impl Default for AttemptTracker {
    fn default() -> Self {
        Self::new()
    }
}

static AUTH_ATTEMPTS: LazyLock<Mutex<AttemptTracker>> =
    LazyLock::new(|| Mutex::new(AttemptTracker::new()));

fn auth_key(prefix: &str, value: &str) -> String {
    format!("{prefix}:{value}")
}

fn lock_tracker() -> std::sync::MutexGuard<'static, AttemptTracker> {
    AUTH_ATTEMPTS.lock().unwrap_or_else(|e| e.into_inner())
}

/// 429 when the per-email or the per-IP counter is locked.
fn check_auth_lockout(ip: Option<&str>, email: &str) -> Result<()> {
    // Loop 28 (E7 P2-1): Retry-After is the real remaining
    // lock (max of the account/IP locks — both must open),
    // up to 900 s, never the old hardcoded 60.
    let tracker = lock_tracker();
    let mut remaining: Option<u64> = None;
    remaining = remaining.max(tracker.locked_remaining_secs(&auth_key("email", email)));
    if let Some(ip) = ip {
        remaining = remaining.max(tracker.locked_remaining_secs(&auth_key("ip", ip)));
    }
    match remaining {
        Some(secs) => Err(ApiError::too_many_requests_retry_after(
            "too many failed attempts; try again later",
            secs,
        )),
        None => Ok(()),
    }
}

fn record_auth_failure(ip: Option<&str>, email: &str) {
    let mut tracker = lock_tracker();
    tracker.record_failure(&auth_key("email", email));
    if let Some(ip) = ip {
        tracker.record_failure(&auth_key("ip", ip));
    }
}

fn clear_auth_failures(email: &str) {
    lock_tracker().clear(&auth_key("email", email));
}

// FX4 (full scan 2026-12-06, W01-P2-2): the same per-account /
// per-IP failure budget for password-guessing behind an already
// valid session. `change-password` and account deletion verify the
// current password with Argon2 but previously had NO throttling at
// all, so a stolen token allowed unbounded online guessing of the
// password — and knowing the password survives token revocation, so
// it defeats the `token_version` safety net. 5 wrong guesses →
// 15-minute lockout (same budget as the login lockout); a success
// clears the account key. Keys are the bare IP (no port): the
// trusted-proxy middleware in `main.rs` rewrites `ConnectInfo` to
// the real client IP, and keying on `SocketAddr` (with its ephemeral
// port) would give every connection a fresh key.
fn check_password_action_lockout(ip: Option<&str>, user_id: &str) -> Result<()> {
    // Loop 28 (E7 P2-1): Retry-After is the real remaining
    // lock (max of the account/IP locks — both must open),
    // up to 900 s, never the old hardcoded 60.
    let tracker = lock_tracker();
    let mut remaining: Option<u64> = None;
    remaining = remaining.max(tracker.locked_remaining_secs(&auth_key("pwd-action-user", user_id)));
    if let Some(ip) = ip {
        remaining = remaining.max(tracker.locked_remaining_secs(&auth_key("pwd-action-ip", ip)));
    }
    match remaining {
        Some(secs) => Err(ApiError::too_many_requests_retry_after(
            "too many failed attempts; try again later",
            secs,
        )),
        None => Ok(()),
    }
}

fn record_password_action_failure(ip: Option<&str>, user_id: &str) {
    let mut tracker = lock_tracker();
    tracker.record_failure(&auth_key("pwd-action-user", user_id));
    if let Some(ip) = ip {
        tracker.record_failure(&auth_key("pwd-action-ip", ip));
    }
}

fn clear_password_action_failures(user_id: &str) {
    lock_tracker().clear(&auth_key("pwd-action-user", user_id));
}

// The dummy Argon2 hash for unknown-account paths (B1-12) lives in
// `crate::auth` and is precomputed at startup (Loop 27, E8 P2) so the
// first unknown-email login after a restart does not pay
// hash-generation + verify (~2x) as a one-shot timing tell.

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

async fn fetch_user_by_id(pool: &sqlx::SqlitePool, user_id: &str) -> Result<User> {
    let user = sqlx::query_as::<_, User>(
        "SELECT id, email, name, phone, role, created_at, token_version FROM users WHERE id = ?",
    )
    .bind(user_id)
    .fetch_optional(pool)
    .await?
    .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    Ok(user)
}

/// Row used only by login: the public fields plus the stored hash.
/// Kept private to this module so the hash cannot leak elsewhere.
#[derive(Debug, sqlx::FromRow)]
struct LoginRow {
    id: String,
    email: String,
    name: String,
    phone: Option<String>,
    role: String,
    created_at: String,
    token_version: i64,
    password_hash: String,
}

impl From<LoginRow> for User {
    fn from(r: LoginRow) -> Self {
        User {
            id: r.id,
            email: r.email,
            name: r.name,
            phone: r.phone,
            role: r.role,
            created_at: r.created_at,
            token_version: r.token_version,
        }
    }
}

fn issue_token(state: &AppState, user: &User) -> Result<String> {
    encode_token_full(
        &user.id,
        &user.email,
        &user.role,
        &state.jwt_secret,
        None,
        user.token_version,
        None,
    )
}

/// Refresh issue (B1-04): fresh `jti`, fresh expiry, but the session's
/// original `iat` is preserved so the absolute session cap keeps being
/// measured from the original login.
fn issue_refresh_token(state: &AppState, user: &User, session_iat: i64) -> Result<String> {
    encode_token_full(
        &user.id,
        &user.email,
        &user.role,
        &state.jwt_secret,
        None,
        user.token_version,
        Some(session_iat),
    )
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// POST /register → 201 `{data: {user, token}}`.
/// Role is ALWAYS `buyer` here.
pub async fn register(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<RegisterRequest>,
) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>)> {
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    let email = normalize_email(&req.email);
    check_auth_lockout(ip_str.as_deref(), &email)?;
    // Backend phase, F-04: cap account creation per IP (10/hour).
    // The lockout tracker above only counts failures, so a bot could
    // otherwise mass-create accounts unchecked. Only enforced when
    // the peer IP is known (production via ConnectInfo); direct
    // handler calls in tests pass None and skip it. Attempts count,
    // not just successes — the shared limiter has no peek. Keyed by
    // the IP address WITHOUT the ephemeral port: `SocketAddr`'s
    // `to_string()` includes the port, so every connection would get
    // a fresh key and the cap would never trigger.
    if let Some(addr) = ip.as_ref() {
        check_rate_window(
            "register",
            &addr.0.ip().to_string(),
            REGISTER_PER_HOUR,
            Duration::from_secs(3600),
        )?;
    }
    match register_inner(&state, req, &email).await {
        Ok(ok) => {
            clear_auth_failures(&email);
            Ok(ok)
        }
        Err(err) => {
            // Account-fix 2026-12-09: a duplicate-email 409 is NOT a
            // credential failure and must not feed the 5-failure /
            // 15-minute auth lockout. A slow first register (debug
            // Argon2) made users retry; the retry 409'd, five of
            // those locked the email AND the IP, and then even a
            // correct sign-in was refused — "account creation is
            // broken". The 10/hour per-IP register cap above still
            // bounds duplicate probing; login failures still lock.
            if !matches!(err, ApiError::Conflict(_)) {
                record_auth_failure(ip_str.as_deref(), &email);
            }
            Err(err)
        }
    }
}

async fn register_inner(
    state: &AppState,
    req: RegisterRequest,
    email: &str,
) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>)> {
    if !is_valid_email(email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    validate_password(&req.password)?;
    let name = validate_name(&req.name)?;
    let phone = req
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());
    // FX4 (W23-H2): buyer phone is validated exactly like the seller
    // side (`valid_bd_phone`: 11 digits, 01[3-9]XXXXXXXX) — register
    // used to store any non-empty string ("abc" → 201).
    if let Some(p) = phone {
        if !valid_bd_phone(p) {
            return Err(ApiError::BadRequest(
                "phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }

    // Duplicate check first, for a clear 409 (the UNIQUE constraint is the
    // backstop — its violation also maps to Conflict via ApiError::from).
    // 2026-12-08 owner decision: the message names the real reason.
    // The old generic wording ("Could not create the account…") left a
    // returning user with no idea their account already existed and no
    // path to sign-in. Trade-off accepted: this confirms the email is
    // registered (the 409 status already leaked that anyway).
    let existing: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = ?")
        .bind(email)
        .fetch_optional(&state.pool)
        .await?;
    if existing.is_some() {
        return Err(ApiError::Conflict(
            "An account with this email already exists. Sign in instead.".into(),
        ));
    }

    let id = Uuid::new_v4().to_string();
    let password_hash = hash_password_async(req.password.clone()).await?;
    sqlx::query(
        "INSERT INTO users (id, email, password_hash, name, phone, role) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(email)
    .bind(&password_hash)
    .bind(&name)
    .bind(phone)
    .bind(ROLE_BUYER)
    .execute(&state.pool)
    .await?;

    let user = fetch_user_by_id(&state.pool, &id).await?;
    let token = issue_token(state, &user)?;
    Ok((
        StatusCode::CREATED,
        Json(ApiResponse::new(AuthResponse { user, token })),
    ))
}

/// POST /login → 200 `{data: {user, token}}`.
/// Unknown email and wrong password produce the SAME 401 message, so a
/// caller cannot probe which emails have accounts.
pub async fn login(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<LoginRequest>,
) -> Result<Json<ApiResponse<AuthResponse>>> {
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    let email = normalize_email(&req.email);
    check_auth_lockout(ip_str.as_deref(), &email)?;
    let row = sqlx::query_as::<_, LoginRow>(
        "SELECT id, email, name, phone, role, created_at, token_version, password_hash \
         FROM users WHERE email = ?",
    )
    .bind(&email)
    .fetch_optional(&state.pool)
    .await?;
    // Deliberately identical error for both failure modes.
    const BAD_CREDENTIALS: &str = "invalid email or password";
    let row = match row {
        Some(row) => row,
        None => {
            // B1-12: dummy Argon2 verify so the unknown-email path costs
            // the same as the wrong-password path (no timing oracle for
            // the enumeration the generic 401 prevents).
            let _ = verify_password_async(req.password.clone(), dummy_password_hash().to_string())
                .await;
            record_auth_failure(ip_str.as_deref(), &email);
            return Err(ApiError::Unauthorized(BAD_CREDENTIALS.into()));
        }
    };
    if !verify_password_async(req.password.clone(), row.password_hash.clone()).await? {
        record_auth_failure(ip_str.as_deref(), &email);
        return Err(ApiError::Unauthorized(BAD_CREDENTIALS.into()));
    }
    clear_auth_failures(&email);
    let user: User = row.into();
    let token = issue_token(&state, &user)?;
    Ok(Json(ApiResponse::new(AuthResponse { user, token })))
}

/// POST /refresh (AuthUser) → 200 `{data: {user, token}}`.
/// Issues a fresh token (30-day TTL from now, fresh `jti`) for the same
/// user, preserving the session's original `iat`. The absolute session
/// cap (B1-04): once the token's `iat` is more than 30 days old the
/// refresh is rejected and the user must log in again — a stolen token
/// can no longer be kept alive forever by refreshing it.
/// The `AuthUser` extractor already verified the token and that the user
/// still exists; the profile is re-read so the token carries the live role.
pub async fn refresh(
    auth: AuthUser,
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Json<ApiResponse<AuthResponse>>> {
    let token = headers
        .get(AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .ok_or_else(|| ApiError::Unauthorized("invalid token".into()))?;
    let claims = decode_token(token, &state.jwt_secret)?;
    let age_secs = chrono::Utc::now().timestamp() - claims.iat as i64;
    if age_secs > JWT_MAX_SESSION_SECS {
        return Err(ApiError::Unauthorized("invalid token".into()));
    }
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    let token = issue_refresh_token(&state, &user, claims.iat as i64)?;
    Ok(Json(ApiResponse::new(AuthResponse { user, token })))
}

/// GET /me (AuthUser) → 200 `{data: {id, email, name, phone, role, created_at}}`.
pub async fn get_me(
    auth: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<User>>> {
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(user)))
}

/// PATCH /me (AuthUser) → 200 updated profile.
/// Only `name` and `phone` may change; email change is NOT allowed here.
/// At least one field must be supplied; empty `name` is rejected;
/// `phone: ""` clears the phone number.
pub async fn update_me(
    auth: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<UpdateMeRequest>,
) -> Result<Json<ApiResponse<User>>> {
    if req.name.is_none() && req.phone.is_none() {
        return Err(ApiError::BadRequest(
            "nothing to update: provide name and/or phone".into(),
        ));
    }
    let current = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    let name = match &req.name {
        Some(n) => validate_name(n)?,
        None => current.name.clone(),
    };
    let phone = match &req.phone {
        Some(p) => {
            let p = p.trim();
            if p.is_empty() {
                None
            } else {
                // FX4 (W23-H2): same BD-mobile rule as registration
                // and the seller side — PATCH /me used to store any
                // non-empty string.
                if !valid_bd_phone(p) {
                    return Err(ApiError::BadRequest(
                        "phone must be a BD mobile number (01XXXXXXXXX)".into(),
                    ));
                }
                Some(p.to_string())
            }
        }
        None => current.phone.clone(),
    };
    // Loop 20 (E8 §4): buyer write-churn cap, after auth/ownership.
    check_write_churn(&auth.user_id)?;
    sqlx::query("UPDATE users SET name = ?, phone = ? WHERE id = ?")
        .bind(&name)
        .bind(&phone)
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    Ok(Json(ApiResponse::new(user)))
}

/// POST /change-password (AuthUser) → 200 `{data: {ok: true}}`.
/// Wrong current password → 401; new password must be 8–128 chars, not a
/// common password, and different from the current one (B1-14).
/// On success `users.token_version` is bumped, revoking every existing
/// session token for this user (B1-03).
pub async fn change_password(
    auth: AuthUser,
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<Json<ApiResponse<ChangePasswordResponse>>> {
    validate_password(&req.new_password)?;
    // FX4 (W01-P2-2): throttle password-guessing behind a valid
    // session — 5 wrong current-password guesses lock this account
    // (and IP) out for 15 minutes.
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    check_password_action_lockout(ip_str.as_deref(), &auth.user_id)?;
    let row = sqlx::query("SELECT password_hash FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let stored: String = row.try_get("password_hash")?;
    if !verify_password_async(req.current_password.clone(), stored).await? {
        record_password_action_failure(ip_str.as_deref(), &auth.user_id);
        return Err(ApiError::Unauthorized(
            "current password is incorrect".into(),
        ));
    }
    if req.new_password == req.current_password {
        return Err(ApiError::BadRequest(
            "new password must be different from the current password".into(),
        ));
    }
    let new_hash = hash_password_async(req.new_password.clone()).await?;
    sqlx::query(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
    )
    .bind(&new_hash)
    .bind(&auth.user_id)
    .execute(&state.pool)
    .await?;
    // A successful change proves the password, so the failure budget
    // for this account resets.
    clear_password_action_failures(&auth.user_id);
    Ok(Json(ApiResponse::new(ChangePasswordResponse { ok: true })))
}

// ---------------------------------------------------------------------------
// Password reset (slice B1, migration 009)
// ---------------------------------------------------------------------------

/// Reset tokens live 1 hour from issue.
const RESET_TOKEN_TTL_SECS: i64 = 3600;

/// Rate limit on reset endpoints: 5 requests per email / per IP in a
/// 15-minute window, reusing the login [`AttemptTracker`] (same limits as
/// B1-02). There is no dedicated rate-limit middleware yet — a future
/// `tower_governor` (or similar) limiter would hook in here, at these two
/// handlers, and replace this in-memory counter (see the gap note in
/// BACKEND.md). The counter is process-local and resets on restart.
fn check_reset_limit(ip: Option<&str>, email: &str, kind: &str) -> Result<()> {
    // Loop 28 (E7 P2-1): Retry-After is the real remaining
    // lock (max of the account/IP locks — both must open),
    // up to 900 s, never the old hardcoded 60.
    let tracker = lock_tracker();
    let mut remaining: Option<u64> = None;
    remaining = remaining
        .max(tracker.locked_remaining_secs(&auth_key(&format!("reset-{kind}-email"), email)));
    if let Some(ip) = ip {
        remaining = remaining
            .max(tracker.locked_remaining_secs(&auth_key(&format!("reset-{kind}-ip"), ip)));
    }
    match remaining {
        Some(secs) => Err(ApiError::too_many_requests_retry_after(
            "too many reset attempts; try again later",
            secs,
        )),
        None => Ok(()),
    }
}

fn record_reset_attempt(ip: Option<&str>, email: &str, kind: &str) {
    let mut tracker = lock_tracker();
    tracker.record_failure(&auth_key(&format!("reset-{kind}-email"), email));
    if let Some(ip) = ip {
        tracker.record_failure(&auth_key(&format!("reset-{kind}-ip"), ip));
    }
}

fn clear_reset_attempts(email: &str, kind: &str) {
    lock_tracker().clear(&auth_key(&format!("reset-{kind}-email"), email));
}

/// 256-bit random token, hex-encoded (64 chars). Only its Argon2id hash
/// is ever stored — the raw token is never written to the DB or the logs.
fn generate_reset_token() -> String {
    let mut bytes = [0u8; 32];
    OsRng.fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Deserialize)]
pub struct PasswordResetRequest {
    pub email: String,
}

#[derive(Debug, Serialize)]
pub struct PasswordResetResponse {
    pub message: String,
    /// No email/SMS service exists yet, so no reset link is actually
    /// sent and NO token is returned here (2026-11-29 security audit:
    /// returning the token in the response let anyone who can call the
    /// endpoint take over any account). The token is stored hashed-only
    /// and must be delivered by email once an email service exists.
    /// Until then password reset is effectively unavailable to real
    /// users — see BACKEND.md. The shape is identical for unknown
    /// emails so the response never confirms whether an account exists.
    pub expires_in_secs: i64,
    pub email_delivery: String,
}

#[derive(Debug, Deserialize)]
pub struct PasswordResetConfirm {
    pub email: String,
    pub token: String,
    pub new_password: String,
}

#[derive(Debug, Serialize)]
pub struct PasswordResetConfirmResponse {
    pub ok: bool,
}

/// POST /password-reset/request → 200 (always the same shape).
/// The response is deliberately neutral: it never reveals whether an
/// account exists for the email. When the account exists, any previous
/// unused token for that user is replaced, exactly one active token is
/// stored (as an Argon2id hash only), and it expires after 1 hour.
pub async fn request_password_reset(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<PasswordResetRequest>,
) -> Result<Json<ApiResponse<PasswordResetResponse>>> {
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    let email = normalize_email(&req.email);
    if !is_valid_email(&email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    check_reset_limit(ip_str.as_deref(), &email, "request")?;
    // Every request counts toward the limit, including successful ones.
    record_reset_attempt(ip_str.as_deref(), &email, "request");
    let token = generate_reset_token();
    let user_id: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = ?")
        .bind(&email)
        .fetch_optional(&state.pool)
        .await?;
    // Loop 27 (E8 P2): hash unconditionally, on the blocking pool.
    // Previously only the known-account branch paid the Argon2 cost,
    // so response timing revealed whether the email had an account
    // despite the neutral body. The hash is discarded when there is
    // no account.
    let token_hash = hash_password_async(token).await?;
    if let Some(user_id) = user_id {
        let expires_at =
            (chrono::Utc::now() + chrono::Duration::seconds(RESET_TOKEN_TTL_SECS)).to_rfc3339();
        let mut tx = state.pool.begin().await?;
        // One active token per user: drop any previous unused token.
        sqlx::query("DELETE FROM password_reset_tokens WHERE user_id = ? AND used_at IS NULL")
            .bind(&user_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query(
            "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) \
             VALUES (?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&user_id)
        .bind(&token_hash)
        .bind(&expires_at)
        .execute(&mut *tx)
        .await?;
        tx.commit().await?;
    }
    // The raw token is NEVER returned: it exists only in the caller's
    // head (never stored, never logged) and must reach the user by
    // email once an email service exists. Until then the endpoint
    // stores a valid token nobody can retrieve — reset is unavailable
    // to real users, by design, rather than account-takeover-able.
    Ok(Json(ApiResponse::new(PasswordResetResponse {
        message: "if an account exists for this email, a password reset link has been generated"
            .into(),
        expires_in_secs: RESET_TOKEN_TTL_SECS,
        email_delivery: "not_configured — no email service exists yet, so no reset email is sent; \
             password reset is unavailable until email delivery is added"
            .into(),
    })))
}

/// POST /password-reset/confirm → 200 `{ok: true}`.
/// Looks up the caller's unused tokens (scoped to their email — never
/// any other user's), Argon2-verifies the token, enforces the 1-hour
/// expiry, then sets the new Argon2-hashed password, marks the token
/// used (single-use) and bumps `token_version` so all existing sessions
/// are revoked. Unknown email / bad / expired / already-used token all
/// produce the same 401.
pub async fn confirm_password_reset(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<PasswordResetConfirm>,
) -> Result<Json<ApiResponse<PasswordResetConfirmResponse>>> {
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    let email = normalize_email(&req.email);
    if !is_valid_email(&email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    check_reset_limit(ip_str.as_deref(), &email, "confirm")?;
    validate_password(&req.new_password)?;
    const BAD_TOKEN: &str = "invalid or expired reset token";
    let user: Option<LoginRow> = sqlx::query_as::<_, LoginRow>(
        "SELECT id, email, name, phone, role, created_at, token_version, password_hash \
         FROM users WHERE email = ?",
    )
    .bind(&email)
    .fetch_optional(&state.pool)
    .await?;
    let Some(user) = user else {
        // Same cost as a real verify (no timing oracle) + same 401.
        let _ = verify_password_async(req.token.clone(), dummy_password_hash().to_string()).await;
        record_reset_attempt(ip_str.as_deref(), &email, "confirm");
        return Err(ApiError::Unauthorized(BAD_TOKEN.into()));
    };
    let rows = sqlx::query(
        "SELECT id, token_hash, expires_at FROM password_reset_tokens \
         WHERE user_id = ? AND used_at IS NULL",
    )
    .bind(&user.id)
    .fetch_all(&state.pool)
    .await?;
    let now = chrono::Utc::now();
    let mut matched_id: Option<String> = None;
    let mut paid_verify = false;
    for row in &rows {
        let hash: String = row.try_get("token_hash")?;
        let expires_at: String = row.try_get("expires_at")?;
        let expired = chrono::DateTime::parse_from_rfc3339(&expires_at)
            .map(|exp| exp.with_timezone(&chrono::Utc) <= now)
            .unwrap_or(true);
        if !expired {
            paid_verify = true;
            if verify_password_async(req.token.clone(), hash).await? {
                matched_id = Some(row.try_get("id")?);
                break;
            }
        }
    }
    if matched_id.is_none() && !paid_verify {
        // Loop 27 (E8 P2): known account but no live token (none
        // issued / all expired) previously paid NO Argon2 verify,
        // unlike the unknown-email dummy path above — timing told
        // the two apart. Pay the dummy verify so every confirm
        // failure costs at least one verify.
        let _ = verify_password_async(req.token.clone(), dummy_password_hash().to_string()).await;
    }
    let Some(token_id) = matched_id else {
        record_reset_attempt(ip_str.as_deref(), &email, "confirm");
        return Err(ApiError::Unauthorized(BAD_TOKEN.into()));
    };
    let new_hash = hash_password_async(req.new_password.clone()).await?;
    // Loop 14 BE-5 P3: token single-use must be atomic. The match above
    // ran on the pool, so two parallel confirms with the same token can
    // both reach here. BEGIN IMMEDIATE serialises them (the loser waits
    // on busy_timeout instead of dying with BUSY_SNAPSHOT), and the
    // guarded claim runs FIRST: only the tx that flips used_at from
    // NULL may change the password. rows != 1 -> same 401 as a bad
    // token, tx dropped (rolled back), password/token_version untouched.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let claimed = sqlx::query(
        "UPDATE password_reset_tokens SET used_at = datetime('now')          WHERE id = ? AND used_at IS NULL",
    )
    .bind(&token_id)
    .execute(&mut *tx)
    .await?;
    if claimed.rows_affected() != 1 {
        record_reset_attempt(ip_str.as_deref(), &email, "confirm");
        return Err(ApiError::Unauthorized(BAD_TOKEN.into()));
    }
    sqlx::query(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
    )
    .bind(&new_hash)
    .bind(&user.id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    clear_reset_attempts(&email, "confirm");
    Ok(Json(ApiResponse::new(PasswordResetConfirmResponse {
        ok: true,
    })))
}

// ---------------------------------------------------------------------------
// Self-serve account deletion (slice B1, migration 009)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct DeleteAccountRequest {
    /// Current password, required as a confirmation step so a stolen
    /// session token alone cannot wipe the account.
    pub password: String,
}

#[derive(Debug, Serialize)]
pub struct DeleteAccountResponse {
    pub deleted: bool,
    /// Buyer orders are deleted with the account (the schema has no
    /// anonymised-order retention); see BACKEND.md for the policy.
    pub orders_deleted: i64,
    /// True when the user owned a store that was deleted with them.
    pub store_deleted: bool,
}

/// DELETE /account (AuthUser) → 200 `{deleted: true, ...}`.
/// The token user IS the target — there is no target id in the path or
/// body, so no IDOR is possible: only the caller's own data is touched.
///
/// Policy (safe option, documented in BACKEND.md):
/// * A seller whose store has any non-cancelled order is BLOCKED with
///   409 — deleting the store would orphan live orders. They must wait
///   for those orders to complete/cancel first.
/// * Otherwise the store and its listings are deleted with the account.
/// * The buyer's own orders are deleted (no anonymised retention — the
///   schema does not require keeping them).
/// * SQLite foreign keys ARE enforced by this service (sqlx enables
///   `PRAGMA foreign_keys` by default), so every dependent row is
///   deleted explicitly, in one transaction — and every table that
///   references `users(id)` must either carry an ON DELETE action
///   (CASCADE/SET NULL) or be deleted here. NO ACTION references in
///   the schema (verified against the live DB, Loop 13): only
///   `product_qa.user_id` (migration 020) points at `users(id)` with
///   no action, deleted explicitly below; the other two —
///   `order_coupons.coupon_id` (migration 019, ON DELETE CASCADE
///   since migration 024 — Loop 13 P1: it 500d seller account
///   deletion while a redeemed coupon's row survived on the buyer's
///   kept order) and `products.category` (migration 001, categories
///   are never deleted here) — do not point at `users(id)`.
/// * Files on disk are NOT rows: the seller's stored product images
///   (`uploads/<uuid>.<ext>`) and KYC documents
///   (`uploads/kyc/<store_id>/…`, rows cascade with the store per
///   migration 013) are removed best-effort AFTER the transaction
///   commits, so a filesystem failure can never roll back or block
///   the deletion — a missing file is fine. (Loop 14: both survived
///   account delete until now.)
pub async fn delete_account(
    auth: AuthUser,
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<DeleteAccountRequest>,
) -> Result<Json<ApiResponse<DeleteAccountResponse>>> {
    // FX4 (W01-P2-2): same throttle as change-password — the password
    // check here is the same guessing surface behind a valid session.
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    check_password_action_lockout(ip_str.as_deref(), &auth.user_id)?;
    let row = sqlx::query("SELECT password_hash FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let stored: String = row.try_get("password_hash")?;
    if !verify_password_async(req.password.clone(), stored).await? {
        record_password_action_failure(ip_str.as_deref(), &auth.user_id);
        return Err(ApiError::Unauthorized(
            "current password is incorrect".into(),
        ));
    }
    // Block when any owned store has a live (non-cancelled) order.
    let store_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM stores WHERE owner_user_id = ?")
            .bind(&auth.user_id)
            .fetch_all(&state.pool)
            .await?;
    for store_id in &store_ids {
        let live_orders: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM orders WHERE store_id = ? AND status <> 'cancelled'",
        )
        .bind(store_id)
        .fetch_one(&state.pool)
        .await?;
        if live_orders > 0 {
            return Err(ApiError::Conflict(
                "cannot delete your account while your store has active orders; \
                 wait for them to complete or cancel, then try again"
                    .into(),
            ));
        }
    }

    // Loop 14 BE-5 P3: the live-order guard above ran on the pool, so a
    // checkout committing between it and this tx would leave a live
    // order detached from its deleted store. BEGIN IMMEDIATE takes the
    // write lock up front (no BUSY_SNAPSHOT 500 from the read-first
    // SELECTs below, and no writer can commit mid-delete), and the
    // guard is re-run inside the tx against a fresh store list — a
    // store created after the pre-check is covered too. The shadowed
    // `store_ids` is what the rest of the tx deletes.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let store_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM stores WHERE owner_user_id = ?")
            .bind(&auth.user_id)
            .fetch_all(&mut *tx)
            .await?;
    for store_id in &store_ids {
        let live_orders: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM orders WHERE store_id = ? AND status <> 'cancelled'",
        )
        .bind(store_id)
        .fetch_one(&mut *tx)
        .await?;
        if live_orders > 0 {
            return Err(ApiError::Conflict(
                "cannot delete your account while your store has active orders; \
                 wait for them to complete or cancel, then try again"
                    .into(),
            ));
        }
    }
    // Loop 14: collect the seller's stored file URLs BEFORE their rows
    // are deleted, so the files can be removed from disk after the
    // commit. Remote URLs (e.g. Hugging Face) are ignored by the
    // remover; only local `/uploads/…` files are touched.
    let mut local_files: Vec<String> = Vec::new();
    for store_id in &store_ids {
        let urls: Vec<String> = sqlx::query_scalar(
            "SELECT url FROM product_images WHERE product_id IN \
             (SELECT id FROM products WHERE store_id = ?)",
        )
        .bind(store_id)
        .fetch_all(&mut *tx)
        .await?;
        local_files.extend(urls);
        let thumbs: Vec<String> = sqlx::query_scalar(
            "SELECT image_path FROM products WHERE store_id = ? \
             AND image_path IS NOT NULL AND image_path <> ''",
        )
        .bind(store_id)
        .fetch_all(&mut *tx)
        .await?;
        local_files.extend(thumbs);
    }
    // --- Owned stores + their listings (only reached when no live orders).
    for store_id in &store_ids {
        let product_ids: Vec<String> =
            sqlx::query_scalar("SELECT id FROM products WHERE store_id = ?")
                .bind(store_id)
                .fetch_all(&mut *tx)
                .await?;
        for pid in &product_ids {
            sqlx::query("DELETE FROM product_variants WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM product_images WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM product_attributes WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM product_coupons WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM carts WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
            sqlx::query("DELETE FROM wishlists WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
            sqlx::query(
                "DELETE FROM review_helpful WHERE review_id IN \
                 (SELECT id FROM reviews WHERE product_id = ?)",
            )
            .bind(pid)
            .execute(&mut *tx)
            .await?;
            sqlx::query("DELETE FROM reviews WHERE product_id = ?")
                .bind(pid)
                .execute(&mut *tx)
                .await?;
        }
        // Orders on this store are all cancelled at this point (checked
        // above); leave the rows — they belong to their buyers — but
        // detach them from the store being deleted.
        sqlx::query("UPDATE orders SET store_id = NULL WHERE store_id = ?")
            .bind(store_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE disputes SET store_id = NULL WHERE store_id = ?")
            .bind(store_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM product_coupons WHERE store_id = ?")
            .bind(store_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM seller_withdrawals WHERE store_id = ?")
            .bind(store_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM products WHERE store_id = ?")
            .bind(store_id)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM stores WHERE id = ?")
            .bind(store_id)
            .execute(&mut *tx)
            .await?;
    }
    // --- The user's own orders (buyer side): disputes + line items first.
    let order_ids: Vec<String> = sqlx::query_scalar("SELECT id FROM orders WHERE user_id = ?")
        .bind(&auth.user_id)
        .fetch_all(&mut *tx)
        .await?;
    let orders_deleted = order_ids.len() as i64;
    // FX4 (full scan P0-9 / W20-F1; helper implemented by FX3 in
    // routes::orders): restore stock (+ variant stock, `sold`) for
    // the user's still-open orders BEFORE their `order_items` rows
    // are deleted — the helper reads those rows, so afterwards there
    // is nothing left to restore from. Only placed/confirmed orders
    // restore; shipped/delivered/completed already consumed their
    // stock, cancelled already restored theirs. No coin refund (the
    // coins_ledger rows go with the account). Inside this same
    // transaction, called exactly once.
    restore_orders_for_deleted_user(&mut tx, &auth.user_id).await?;
    for oid in &order_ids {
        sqlx::query(
            "DELETE FROM dispute_messages WHERE dispute_id IN \
             (SELECT id FROM disputes WHERE order_id = ?)",
        )
        .bind(oid)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM disputes WHERE order_id = ?")
            .bind(oid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM order_items WHERE order_id = ?")
            .bind(oid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("DELETE FROM order_status_history WHERE order_id = ?")
            .bind(oid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE coupons_redemptions SET order_id = NULL WHERE order_id = ?")
            .bind(oid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE coins_ledger SET order_id = NULL WHERE order_id = ?")
            .bind(oid)
            .execute(&mut *tx)
            .await?;
        sqlx::query("UPDATE notifications SET order_id = NULL WHERE order_id = ?")
            .bind(oid)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM orders WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    // --- Remaining own rows (disputes not tied to own orders, if any).
    sqlx::query(
        "DELETE FROM dispute_messages WHERE dispute_id IN \
         (SELECT id FROM disputes WHERE user_id = ?)",
    )
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("DELETE FROM disputes WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    for (table, col) in [
        ("carts", "user_id"),
        ("addresses", "user_id"),
        ("payment_methods", "user_id"),
        ("wishlists", "user_id"),
        ("notifications", "user_id"),
        ("coins_ledger", "user_id"),
        ("coupons_redemptions", "user_id"),
        ("idempotency_keys", "user_id"),
        ("password_reset_tokens", "user_id"),
        ("notification_preferences", "user_id"),
        ("seller_withdrawals", "user_id"),
        ("seller_drafts", "user_id"),
    ] {
        sqlx::query(&format!("DELETE FROM {table} WHERE {col} = ?"))
            .bind(&auth.user_id)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM seller_drafts WHERE email = ?")
        .bind(&auth.email)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "DELETE FROM review_helpful WHERE review_id IN \
         (SELECT id FROM reviews WHERE user_id = ?)",
    )
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    // Backend phase, audit P1-1: the denormalized `rating` /
    // `reviews_count` on products are otherwise only recomputed on
    // review create/edit. Deleting the reviewer's rows here would
    // leave them stale, so collect the affected products first and
    // recompute each inside this same transaction, after the delete.
    let reviewed_product_ids: Vec<String> =
        sqlx::query_scalar("SELECT DISTINCT product_id FROM reviews WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_all(&mut *tx)
            .await?;
    sqlx::query("DELETE FROM reviews WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    for product_id in &reviewed_product_ids {
        recompute_product_rating(&mut tx, product_id).await?;
    }
    // Loop 12 P1: the asker's own Q&A questions. `product_qa.user_id`
    // (migration 020) is the `users(id)` reference with no ON DELETE
    // action (see the `delete_account` doc comment for the full
    // NO ACTION list), so deleting the user row 500s with SQLite FK
    // error 787 while any question of theirs survives. (sqlx enables
    // foreign-key enforcement by default, so the old "FKs are NOT
    // enforced" comment below was wrong.) Delete the questions here,
    // before the user row goes; questions on the user's own store
    // products are already gone with the products (014: product_id
    // is ON DELETE CASCADE).
    sqlx::query("DELETE FROM product_qa WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    // Loop 14: remove the seller's files from disk now that their rows
    // are gone. Best-effort — a missing file or a failed removal never
    // fails the deletion (see the doc comment above).
    for url in &local_files {
        remove_local_upload(url);
    }
    for store_id in &store_ids {
        remove_kyc_store_dir(store_id);
    }
    Ok(Json(ApiResponse::new(DeleteAccountResponse {
        deleted: true,
        orders_deleted,
        store_deleted: !store_ids.is_empty(),
    })))
}

// ---------------------------------------------------------------------------
// Tests — temp SQLite file with migrations applied; the real nook.db is
// never touched. Handlers are called directly; the AuthUser extractor is
// exercised via `from_request_parts` for the unauthenticated case.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{decode_token, hash_password, AuthUser};
    use crate::db::connect_and_migrate;
    use axum::extract::FromRequestParts;
    use axum::http::Request;

    /// Password used by most tests here. Must pass `validate_password`
    /// (8–128 chars, not on the common-password denylist).
    const TEST_PASSWORD: &str = "Str0ng-Passw0rd!";
    const TEST_NEW_PASSWORD: &str = "N3w-Str0ng-Pass!";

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
        let dir = std::env::temp_dir().join(format!("nook-auth-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run on temp db");
        let state = AppState {
            pool,
            jwt_secret: "test-secret-for-auth".to_string(),
        };
        (state, TestDir(dir))
    }

    fn state_arg(state: &AppState) -> State<AppState> {
        State(state.clone())
    }

    fn bearer_headers(token: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, format!("Bearer {token}").parse().unwrap());
        headers
    }

    async fn register_user(
        state: &AppState,
        email: &str,
        password: &str,
        name: &str,
    ) -> AuthResponse {
        let (status, Json(body)) = register(
            state_arg(state),
            None,
            Json(RegisterRequest {
                email: email.to_string(),
                password: password.to_string(),
                name: name.to_string(),
                phone: None,
            }),
        )
        .await
        .expect("register must succeed");
        assert_eq!(status, StatusCode::CREATED);
        body.data
    }

    #[test]
    fn email_validation() {
        assert!(is_valid_email("a@b.co"));
        assert!(is_valid_email("first.last+tag@example.com"));
        assert!(!is_valid_email("plainaddress"));
        assert!(!is_valid_email("a@b"));
        assert!(!is_valid_email("a@.com"));
        assert!(!is_valid_email("a@b."));
        assert!(!is_valid_email("a b@c.com"));
        assert!(!is_valid_email("a@@b.com"));
        assert!(!is_valid_email(""));
    }

    #[test]
    fn attempt_tracker_lockout_and_expiry() {
        let mut tracker = AttemptTracker::with_limits(3, Duration::from_millis(50));
        assert!(!tracker.is_locked("a@b.co"));
        assert!(!tracker.record_failure("a@b.co"));
        assert!(!tracker.record_failure("a@b.co"));
        assert!(tracker.record_failure("a@b.co")); // 3rd trips the lockout
        assert!(tracker.is_locked("a@b.co"));
        std::thread::sleep(Duration::from_millis(80));
        assert!(!tracker.is_locked("a@b.co"));
        // A failure after an expired lockout restarts the counter.
        assert!(!tracker.record_failure("a@b.co"));
        assert!(!tracker.is_locked("a@b.co"));
        // Clearing resets the counter.
        tracker.record_failure("a@b.co");
        tracker.record_failure("a@b.co");
        tracker.clear("a@b.co");
        assert!(!tracker.record_failure("a@b.co"));
        assert!(!tracker.is_locked("a@b.co"));
    }

    #[test]
    fn attempt_tracker_map_is_bounded_and_evicts_oldest() {
        // Loop 30 (P2): 10 000 locked records + a new key used to
        // insert past the cap (prune kept every live lock).
        let mut tracker = AttemptTracker::with_limits(1, Duration::from_secs(900));
        for i in 0..MAX_TRACKED_KEYS {
            assert!(tracker.record_failure(&format!("email:u{i}@x.co")));
        }
        assert_eq!(tracker.records.len(), MAX_TRACKED_KEYS);
        // New key is tracked (and locks at max=1); map stays capped
        // by evicting a soonest-expiring lock, never growing.
        assert!(tracker.record_failure("email:new@x.co"));
        assert!(tracker.is_locked("email:new@x.co"));
        assert_eq!(tracker.records.len(), MAX_TRACKED_KEYS);
        // Existing key at cap: no eviction of itself, still capped.
        assert!(tracker.record_failure("email:new@x.co"));
        assert_eq!(tracker.records.len(), MAX_TRACKED_KEYS);
    }

    #[test]
    fn attempt_tracker_stale_partial_counter_restarts() {
        // Loop 30 (P2): failures older than the lockout window no
        // longer count — 2 failures, wait past the window, the next
        // failure is #1 again, not #3 (which would lock at max=3).
        let mut tracker = AttemptTracker::with_limits(3, Duration::from_millis(50));
        assert!(!tracker.record_failure("a@b.co"));
        assert!(!tracker.record_failure("a@b.co"));
        std::thread::sleep(Duration::from_millis(80));
        assert!(!tracker.record_failure("a@b.co"));
        assert!(!tracker.is_locked("a@b.co"));
        // And a fresh run of 3 still locks.
        assert!(!tracker.record_failure("a@b.co"));
        assert!(tracker.record_failure("a@b.co"));
        assert!(tracker.is_locked("a@b.co"));
    }

    #[tokio::test]
    async fn register_validation_failures() {
        let (state, _dir) = test_state().await;
        // Bad email.
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "not-an-email".into(),
                password: TEST_PASSWORD.into(),
                name: "Test".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Short password.
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "a@b.co".into(),
                password: "short".into(),
                name: "Test".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Common password → 400 (B1-09).
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "a@b.co".into(),
                password: "password123".into(),
                name: "Test".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Over-long password (129 chars) → 400 (B1-09).
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "a@b.co".into(),
                password: "a".repeat(129),
                name: "Test".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Empty name.
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "a@b.co".into(),
                password: TEST_PASSWORD.into(),
                name: "   ".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));
        // Nothing was created.
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn register_duplicate_email_conflicts() {
        let (state, _dir) = test_state().await;
        register_user(&state, "dup@nook.test", TEST_PASSWORD, "Dup").await;
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "DUP@nook.test".into(), // case-insensitive duplicate
                password: TEST_PASSWORD.into(),
                name: "Dup 2".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        // 2026-12-08 owner decision: 409 message names the real reason
        // so a returning user is pointed at sign-in instead of a
        // generic failure.
        assert!(
            matches!(err, ApiError::Conflict(ref m) if m == "An account with this email already exists. Sign in instead.")
        );
    }

    #[tokio::test]
    async fn duplicate_register_409s_do_not_lock_out_login() {
        // Account-fix 2026-12-09: duplicate-email 409s used to count
        // as auth failures, so retrying a slow register locked the
        // email (and IP) for 15 minutes and a correct sign-in then
        // 429'd. Six duplicates (> the 5-failure budget) must leave
        // login working.
        let (state, _dir) = test_state().await;
        register_user(&state, "dup-lock@nook.test", TEST_PASSWORD, "Dup").await;
        for _ in 0..6 {
            let err = register(
                state_arg(&state),
                None,
                Json(RegisterRequest {
                    email: "dup-lock@nook.test".into(),
                    password: TEST_PASSWORD.into(),
                    name: "Dup Again".into(),
                    phone: None,
                }),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::Conflict(_)));
        }
        let Json(body) = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "dup-lock@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .expect("correct login must not be locked out by duplicate 409s");
        assert_eq!(body.data.user.email, "dup-lock@nook.test");
    }

    #[tokio::test]
    async fn buyer_phone_must_be_a_bd_mobile() {
        // FX4 (W23-H2): "abc" / short numbers 400 on register and on
        // PATCH /me, exactly like the seller side; a valid 11-digit
        // BD mobile passes both.
        let (state, _dir) = test_state().await;
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "phone@nook.test".into(),
                password: TEST_PASSWORD.into(),
                name: "Phone".into(),
                phone: Some("abc".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(ref m) if m.contains("BD mobile")));
        let created = register_user(&state, "phone2@nook.test", TEST_PASSWORD, "Phone").await;
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        let err = update_me(
            auth.clone(),
            state_arg(&state),
            Json(UpdateMeRequest {
                name: None,
                phone: Some("not-a-number".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(ref m) if m.contains("BD mobile")));
        let ok = update_me(
            auth,
            state_arg(&state),
            Json(UpdateMeRequest {
                name: None,
                phone: Some("01712345678".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(ok.data.phone.as_deref(), Some("01712345678"));
    }

    #[tokio::test]
    async fn email_normalization_register_and_login() {
        // B1-07 (buyer side): trim + lowercase on register AND login.
        let (state, _dir) = test_state().await;
        let auth = register_user(&state, "  Alice@Example.COM ", TEST_PASSWORD, "Alice").await;
        assert_eq!(auth.user.email, "alice@example.com");
        // Login with a different case and surrounding spaces works.
        let Json(body) = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "  ALICE@EXAMPLE.COM".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .expect("normalized login must succeed");
        assert_eq!(body.data.user.id, auth.user.id);
        // The normalized duplicate is a conflict.
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "alice@example.com".into(),
                password: TEST_PASSWORD.into(),
                name: "Alice 2".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn register_always_creates_buyer_and_returns_token() {
        let (state, _dir) = test_state().await;
        let auth = register_user(&state, "buyer@nook.test", TEST_PASSWORD, "Buyer").await;
        assert_eq!(auth.user.role, "buyer");
        assert_eq!(auth.user.email, "buyer@nook.test");
        // Token decodes to the same user; password_hash is never in the JSON.
        let claims = decode_token(&auth.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.sub, auth.user.id);
        assert_eq!(claims.role, "buyer");
        let json = serde_json::to_string(&auth.user).unwrap();
        assert!(!json.contains("password"));
        assert!(!json.contains("hash"));
        assert!(!json.contains("token_version"));
    }

    #[tokio::test]
    async fn login_success_and_failure() {
        let (state, _dir) = test_state().await;
        register_user(&state, "login@nook.test", TEST_PASSWORD, "Login").await;

        // Success.
        let Json(body) = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "login@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .expect("login must succeed");
        assert_eq!(body.data.user.email, "login@nook.test");
        assert!(!body.data.token.is_empty());

        // Wrong password → 401, generic message.
        let err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "login@nook.test".into(),
                password: "wrongpassword".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "invalid email or password"));

        // Unknown email → 401 with the IDENTICAL message (no user probing).
        // (B1-12: this path pays a dummy Argon2 verify first.)
        let err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "nobody@nook.test".into(),
                password: "wrongpassword".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "invalid email or password"));
    }

    #[test]
    fn locked_remaining_secs_reports_real_lock() {
        // Loop 28 (E7 P2-1): a fresh 900 s lock reports ~900, not
        // 60; an unlocked key reports None.
        let mut tracker = AttemptTracker::new();
        assert_eq!(tracker.locked_remaining_secs("email:x@y.co"), None);
        for _ in 0..MAX_AUTH_FAILURES {
            tracker.record_failure("email:x@y.co");
        }
        let remaining = tracker.locked_remaining_secs("email:x@y.co").unwrap();
        assert!(
            (895..=900).contains(&remaining),
            "fresh lock remaining must be ~900, got {remaining}"
        );
        assert!(tracker.is_locked("email:x@y.co"));
        tracker.clear("email:x@y.co");
        assert_eq!(tracker.locked_remaining_secs("email:x@y.co"), None);
    }

    #[tokio::test]
    async fn login_lockout_after_repeated_failures() {
        // B1-02: 5 failures lock the email out; the 6th attempt — even
        // with the right password — is a 429.
        let (state, _dir) = test_state().await;
        register_user(&state, "lockout@nook.test", TEST_PASSWORD, "Lockout").await;
        for _ in 0..5 {
            let err = login(
                state_arg(&state),
                None,
                Json(LoginRequest {
                    email: "lockout@nook.test".into(),
                    password: "wrongpassword".into(),
                }),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::Unauthorized(_)));
        }
        let err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "lockout@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            ApiError::TooManyRequestsRetryAfter(_, seconds)
                if (1..=AUTH_LOCKOUT.as_secs()).contains(&seconds)
        ));
        // A different email is unaffected (per-email scoping).
        register_user(&state, "other@nook.test", TEST_PASSWORD, "Other").await;
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "other@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn token_roundtrip_via_login() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "tok@nook.test", TEST_PASSWORD, "Tok").await;
        let claims = decode_token(&created.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.sub, created.user.id);
        assert_eq!(claims.email, "tok@nook.test");
        // B1-13: issuer, audience, issued-at, token id, token version.
        assert_eq!(claims.iss, "nook");
        assert_eq!(claims.aud, "nook");
        assert_eq!(claims.ver, 0);
        assert!(!claims.jti.is_empty());
        // 30-day TTL (within a minute of tolerance).
        let now = chrono::Utc::now().timestamp() as usize;
        assert!(claims.exp > now + 29 * 24 * 3600);
        assert!(claims.exp <= now + 30 * 24 * 3600 + 60);
        assert!(claims.iat <= now && claims.iat >= now - 60);
        assert!(decode_token(&created.token, "wrong-secret").is_err());
    }

    #[tokio::test]
    async fn me_requires_auth_and_refresh_issues_new_token() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "me@nook.test", TEST_PASSWORD, "Me").await;

        // No Authorization header → AuthUser extractor rejects with 401.
        let req = Request::builder().uri("/me").body(()).unwrap();
        let (mut parts, _) = req.into_parts();
        let err = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));

        // Bad token → 401 as well.
        let req = Request::builder()
            .uri("/me")
            .header("authorization", "Bearer not-a-token")
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let err = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));

        // Valid token → extractor yields the user; /me and /refresh work.
        let req = Request::builder()
            .uri("/me")
            .header("authorization", format!("Bearer {}", created.token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let auth = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .expect("valid token must extract");
        assert_eq!(auth.user_id, created.user.id);

        let Json(me) = get_me(auth.clone(), state_arg(&state)).await.unwrap();
        assert_eq!(me.data.email, "me@nook.test");
        assert_eq!(me.data.role, "buyer");

        let Json(refreshed) = refresh(auth, state_arg(&state), bearer_headers(&created.token))
            .await
            .unwrap();
        assert_eq!(refreshed.data.user.id, created.user.id);
        // B1-04: a refresh mints a fresh jti, so the new token is never
        // byte-identical to the old one; the session iat is preserved.
        let old_claims = decode_token(&created.token, &state.jwt_secret).unwrap();
        let refreshed_claims = decode_token(&refreshed.data.token, &state.jwt_secret).unwrap();
        assert_eq!(refreshed_claims.sub, created.user.id);
        assert_ne!(refreshed_claims.jti, old_claims.jti);
        assert_eq!(refreshed_claims.iat, old_claims.iat);
        assert!(refreshed_claims.exp >= old_claims.exp);
    }

    #[tokio::test]
    async fn refresh_rejects_session_past_absolute_cap() {
        // B1-04: a token whose iat is > 30 days old cannot be refreshed,
        // even though its expiry is still in the future.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "cap@nook.test", TEST_PASSWORD, "Cap").await;
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        let old_iat = chrono::Utc::now().timestamp() - 31 * 24 * 3600;
        let stale = encode_token_full(
            &created.user.id,
            &created.user.email,
            "buyer",
            &state.jwt_secret,
            Some(60 * 24 * 3600), // still valid for ~29 more days
            0,
            Some(old_iat),
        )
        .unwrap();
        // Sanity: the stale token itself still decodes (expiry is fine).
        assert!(decode_token(&stale, &state.jwt_secret).is_ok());
        let err = refresh(auth, state_arg(&state), bearer_headers(&stale))
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "invalid token"));
    }

    #[tokio::test]
    async fn password_change_revokes_old_token() {
        // B1-03: after a password change, the pre-change token is
        // rejected by the extractor; a fresh login token works.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "revoke@nook.test", TEST_PASSWORD, "Revoke").await;
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        let Json(ok) = change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: TEST_PASSWORD.into(),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(ok.data.ok);
        // token_version was bumped in the DB.
        let ver: i64 = sqlx::query_scalar("SELECT token_version FROM users WHERE id = ?")
            .bind(&created.user.id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(ver, 1);
        // Old token → extractor rejects (ver mismatch).
        let req = Request::builder()
            .uri("/me")
            .header("authorization", format!("Bearer {}", created.token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let err = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "invalid token"));
        // Fresh login works and its token extracts fine.
        let Json(body) = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "revoke@nook.test".into(),
                password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        let claims = decode_token(&body.data.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.ver, 1);
        let req = Request::builder()
            .uri("/me")
            .header("authorization", format!("Bearer {}", body.data.token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        assert!(AuthUser::from_request_parts(&mut parts, &state)
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn update_me_and_change_password() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "upd@nook.test", TEST_PASSWORD, "Old Name").await;
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };

        // Empty update → 400; empty name → 400.
        assert!(update_me(
            auth.clone(),
            state_arg(&state),
            Json(UpdateMeRequest {
                name: None,
                phone: None
            }),
        )
        .await
        .is_err());
        assert!(update_me(
            auth.clone(),
            state_arg(&state),
            Json(UpdateMeRequest {
                name: Some("  ".into()),
                phone: None
            }),
        )
        .await
        .is_err());

        // Update name + phone; email untouched.
        let Json(updated) = update_me(
            auth.clone(),
            state_arg(&state),
            Json(UpdateMeRequest {
                name: Some("New Name".into()),
                phone: Some("01700000000".into()),
            }),
        )
        .await
        .unwrap();
        assert_eq!(updated.data.name, "New Name");
        assert_eq!(updated.data.phone.as_deref(), Some("01700000000"));
        assert_eq!(updated.data.email, "upd@nook.test");

        // Wrong current password → 401.
        let err = change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: "nope-nope-nope".into(),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));

        // Short new password → 400.
        let err = change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: TEST_PASSWORD.into(),
                new_password: "short".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));

        // New password equal to the current one → 400 (B1-14).
        let err = change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: TEST_PASSWORD.into(),
                new_password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(ref m) if m.contains("different")));

        // Success → old password stops working, new one works.
        let Json(ok) = change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: TEST_PASSWORD.into(),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(ok.data.ok);
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "upd@nook.test".into(),
                password: TEST_PASSWORD.into()
            }),
        )
        .await
        .is_err());
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "upd@nook.test".into(),
                password: TEST_NEW_PASSWORD.into()
            }),
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn change_password_is_throttled_after_repeated_wrong_guesses() {
        // FX4 (W01-P2-2): 5 wrong current-password guesses lock the
        // account out (429) instead of allowing unbounded guessing
        // behind a valid session. The failures are recorded directly
        // (no Argon2 cost per guess in this test); the handler-level
        // check then trips on the next attempt.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "throttle@nook.test", TEST_PASSWORD, "Throttle").await;
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        for _ in 0..MAX_AUTH_FAILURES {
            record_password_action_failure(None, &auth.user_id);
        }
        let err = change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: TEST_PASSWORD.into(),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            ApiError::TooManyRequestsRetryAfter(_, seconds)
                if (1..=AUTH_LOCKOUT.as_secs()).contains(&seconds)
        ));
    }

    #[tokio::test]
    async fn extractor_rejects_tokens_older_than_the_30_day_cap() {
        // FX4 (P0-10): a token whose iat is 31 days old is rejected
        // by the AuthUser extractor even though its exp is still in
        // the future (refresh used to extend the session to ~60d).
        // A fresh token for the same user passes.
        use crate::auth::encode_token_full;
        use axum::http::Request;
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "oldcap@nook.test", TEST_PASSWORD, "OldCap").await;
        let old_iat = chrono::Utc::now().timestamp() - JWT_MAX_SESSION_SECS - 86_400;
        let old_token = encode_token_full(
            &created.user.id,
            &created.user.email,
            "buyer",
            &state.jwt_secret,
            None,
            created.user.token_version,
            Some(old_iat),
        )
        .unwrap();
        let req = Request::builder()
            .uri("/api/v1/auth/me")
            .header(AUTHORIZATION, format!("Bearer {old_token}"))
            .body(axum::body::Body::empty())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let err = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
        // Fresh token passes the extractor.
        let req = Request::builder()
            .uri("/api/v1/auth/me")
            .header(AUTHORIZATION, format!("Bearer {}", created.token))
            .body(axum::body::Body::empty())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let user = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap();
        assert_eq!(user.user_id, created.user.id);
    }

    async fn request_reset(state: &AppState, email: &str) -> PasswordResetResponse {
        let Json(body) = request_password_reset(
            state_arg(state),
            None,
            Json(PasswordResetRequest {
                email: email.to_string(),
            }),
        )
        .await
        .expect("reset request must succeed");
        body.data
    }

    /// Test-only helper: issue a reset token for a user the way the
    /// endpoint does (hashed-only storage), and return the RAW token
    /// so the test can confirm with it. The API response itself never
    /// carries the token (2026-11-29 security audit), so tests must
    /// not read it from there.
    async fn issue_reset_token(state: &AppState, user_id: &str) -> String {
        let token = generate_reset_token();
        let token_hash = hash_password(&token).unwrap();
        let expires_at =
            (chrono::Utc::now() + chrono::Duration::seconds(RESET_TOKEN_TTL_SECS)).to_rfc3339();
        sqlx::query(
            "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) \
             VALUES (?, ?, ?, ?)",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(user_id)
        .bind(&token_hash)
        .bind(&expires_at)
        .execute(&state.pool)
        .await
        .unwrap();
        token
    }

    #[tokio::test]
    async fn password_reset_request_confirm_and_single_use() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "reset@nook.test", TEST_PASSWORD, "Reset").await;
        let resp = request_reset(&state, "reset@nook.test").await;
        assert_eq!(resp.expires_in_secs, 3600);
        // The response carries NO token (account-takeover vector closed).
        assert!(!serde_json::to_string(&resp)
            .unwrap()
            .contains("reset_token"));
        let token = issue_reset_token(&state, &created.user.id).await;
        // Only a hash is stored — never the raw token.
        let stored: String = sqlx::query_scalar(
            "SELECT token_hash FROM password_reset_tokens \
             WHERE user_id = (SELECT id FROM users WHERE email = 'reset@nook.test')",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert!(stored.starts_with("$argon2id$"));
        assert_ne!(stored, token);
        assert!(!stored.contains(&token));

        // Wrong token → 401.
        let err = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "reset@nook.test".into(),
                token: "00".repeat(32),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));

        // Correct token → password changes, old password stops working.
        let Json(ok) = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "reset@nook.test".into(),
                token: token.clone(),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(ok.data.ok);
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "reset@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .is_err());
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "reset@nook.test".into(),
                password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .is_ok());

        // Single-use: the same token again → 401.
        let err = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "reset@nook.test".into(),
                token,
                new_password: "An0ther-Str0ng!".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
    }

    #[tokio::test]
    async fn password_reset_parallel_double_confirm_single_winner_l14_be5() {
        // Loop 14 BE-5 P3: two parallel confirms with the SAME token
        // both passed the pool-side match and both succeeded (second
        // password won, token_version +2). The guarded in-tx claim must
        // let exactly one win; the loser gets the same 401 as a bad
        // token and token_version moves exactly once.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "race@nook.test", TEST_PASSWORD, "Race").await;
        let token = issue_reset_token(&state, &created.user.id).await;
        let version_before: i64 =
            sqlx::query_scalar("SELECT token_version FROM users WHERE id = ?")
                .bind(&created.user.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        let confirm = |pw: &'static str| {
            confirm_password_reset(
                state_arg(&state),
                None,
                Json(PasswordResetConfirm {
                    email: "race@nook.test".into(),
                    token: token.clone(),
                    new_password: pw.into(),
                }),
            )
        };
        let (a, b) = tokio::join!(confirm(TEST_NEW_PASSWORD), confirm("An0ther-Str0ng!"));
        let wins = [&a, &b].iter().filter(|r| r.is_ok()).count();
        assert_eq!(wins, 1, "exactly one parallel confirm may succeed");
        for r in [&a, &b] {
            if let Err(e) = r {
                assert!(matches!(e, ApiError::Unauthorized(_)));
            }
        }
        let version_after: i64 = sqlx::query_scalar("SELECT token_version FROM users WHERE id = ?")
            .bind(&created.user.id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(version_after, version_before + 1);
        // Exactly one of the two candidate passwords is now live.
        let mut live = 0;
        for pw in [TEST_NEW_PASSWORD, "An0ther-Str0ng!"] {
            if login(
                state_arg(&state),
                None,
                Json(LoginRequest {
                    email: "race@nook.test".into(),
                    password: pw.into(),
                }),
            )
            .await
            .is_ok()
            {
                live += 1;
            }
        }
        assert_eq!(live, 1);
    }

    #[tokio::test]
    async fn password_reset_unknown_email_is_neutral_and_expired_token_rejected() {
        let (state, _dir) = test_state().await;
        // Unknown email: same 200 shape, same message, no row stored.
        let resp = request_reset(&state, "ghost@nook.test").await;
        assert!(resp.message.contains("if an account exists"));
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM password_reset_tokens")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(count, 0);
        // Confirm for the unknown email → same 401 as a bad token.
        let err = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "ghost@nook.test".into(),
                token: "ab".repeat(32),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::Unauthorized(ref m) if m == "invalid or expired reset token")
        );

        // Expired token: issue one, then backdate its expiry.
        let created = register_user(&state, "exp@nook.test", TEST_PASSWORD, "Exp").await;
        let token = issue_reset_token(&state, &created.user.id).await;
        sqlx::query(
            "UPDATE password_reset_tokens SET expires_at = '2000-01-01T00:00:00+00:00' \
             WHERE user_id = ?",
        )
        .bind(&created.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        let err = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "exp@nook.test".into(),
                token,
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
        // Password unchanged.
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "exp@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn password_reset_request_rate_limited() {
        // 5 requests succeed; the 6th (same email) is a 429.
        let (state, _dir) = test_state().await;
        register_user(&state, "rl@nook.test", TEST_PASSWORD, "Rl").await;
        for _ in 0..5 {
            request_reset(&state, "rl@nook.test").await;
        }
        let err = request_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetRequest {
                email: "rl@nook.test".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            ApiError::TooManyRequestsRetryAfter(_, seconds)
                if (1..=AUTH_LOCKOUT.as_secs()).contains(&seconds)
        ));
    }

    #[tokio::test]
    async fn delete_account_removes_own_data_and_revokes_token() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "del@nook.test", TEST_PASSWORD, "Del").await;
        sqlx::query(
            "INSERT INTO addresses (id, user_id, recipient, address_line, city, country, state, postal_code) \
             VALUES ('a1', ?, 'Del', '1 Road', 'Dhaka', 'Bangladesh', 'Dhaka', '1000')",
        )
        .bind(&created.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO notification_preferences (user_id, order_updates, promotions, messages) \
             VALUES (?, 0, 1, 0)",
        )
        .bind(&created.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        // Wrong password → 401, nothing deleted.
        let err = delete_account(
            auth.clone(),
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: "wrongpassword".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));
        let Json(res) = delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
        assert!(!res.data.store_deleted);
        for (table, count_sql) in [
            ("users", "SELECT COUNT(*) FROM users"),
            ("addresses", "SELECT COUNT(*) FROM addresses"),
            (
                "notification_preferences",
                "SELECT COUNT(*) FROM notification_preferences",
            ),
        ] {
            let n: i64 = sqlx::query_scalar(count_sql)
                .fetch_one(&state.pool)
                .await
                .unwrap();
            assert_eq!(n, 0, "{table} must be empty after deletion");
        }
        // Old token no longer extracts (user no longer exists) and login fails.
        let req = Request::builder()
            .uri("/me")
            .header("authorization", format!("Bearer {}", created.token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        assert!(AuthUser::from_request_parts(&mut parts, &state)
            .await
            .is_err());
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "del@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .is_err());
    }

    #[tokio::test]
    async fn delete_account_restores_stock_for_open_orders() {
        // FX4 (full scan P0-9 / W20-F1; helper by FX3): deleting a
        // buyer account used to hard-delete their open orders without
        // restoring stock (live residue: Spykar 41→39, sold 133→135).
        // The restore must run inside delete_account, before the
        // order_items rows are deleted.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "delstock@nook.test", TEST_PASSWORD, "DelStock").await;
        // A product on somebody else's store, with a placed order
        // from the deleting buyer.
        let owner_id = Uuid::new_v4().to_string();
        let hash = hash_password(TEST_PASSWORD).unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
        )
        .bind(&owner_id)
        .bind("delstock-owner@nook.test")
        .bind(&hash)
        .bind("Owner")
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('store-delstock', ?, 'DelStock Store', 'delstock-store', 'active')",
        )
        .bind(&owner_id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO categories (id, name, parent_id) VALUES ('dept-delstock', 'Dept', NULL)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock) \
             VALUES ('prod-delstock', 'store-delstock', 'dept-delstock', 'Widget', 100, 100, 10)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('ord-delstock', ?, 'store-delstock', 'NK-DELSTOCK-1', 'placed', 200, 200)",
        )
        .bind(&created.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_items (id, order_id, product_id, name, unit_price, qty, line_total) \
             VALUES ('item-delstock', 'ord-delstock', 'prod-delstock', 'Widget', 100, 2, 200)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // The stock decrement a checkout performs, applied by hand.
        sqlx::query("UPDATE products SET stock = 8, sold = 2 WHERE id = 'prod-delstock'")
            .execute(&state.pool)
            .await
            .unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        let Json(res) = delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
        assert_eq!(res.data.orders_deleted, 1);
        let stock: i64 =
            sqlx::query_scalar("SELECT stock FROM products WHERE id = 'prod-delstock'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        let sold: i64 = sqlx::query_scalar("SELECT sold FROM products WHERE id = 'prod-delstock'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(stock, 10);
        assert_eq!(sold, 0);
    }

    #[tokio::test]
    async fn delete_account_with_qa_question_succeeds_l12_p1() {
        // Loop 12 P1: a buyer who asked a Q&A question deleted with
        // 500 (SQLite FK error 787) — `product_qa.user_id` (migration
        // 020) is the only `users(id)` reference with no ON DELETE
        // action, and `delete_account` never removed those rows.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "qa-del@nook.test", TEST_PASSWORD, "Qa").await;
        // A product on somebody else's store, with a question from
        // the deleting user.
        let owner_id = Uuid::new_v4().to_string();
        let hash = hash_password(TEST_PASSWORD).unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
        )
        .bind(&owner_id)
        .bind("qa-owner@nook.test")
        .bind(&hash)
        .bind("Owner")
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('store-qa', ?, 'QA Store', 'qa-store', 'active')",
        )
        .bind(&owner_id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO categories (id, name, parent_id) VALUES ('dept-qa', 'Dept', NULL)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock) \
             VALUES ('prod-qa', 'store-qa', 'dept-qa', 'Widget', 100, 100, 5)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_qa (id, product_id, user_id, question, answer) \
             VALUES ('qa-del-1', 'prod-qa', ?, 'Does it ship to Chittagong?', NULL)",
        )
        .bind(&created.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        let Json(res) = delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
        let qa_left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM product_qa WHERE user_id = ?")
            .bind(&created.user.id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(qa_left, 0, "asker's questions must go with the account");
        let user_left: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ?")
            .bind(&created.user.id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(user_left, 0);
    }

    #[tokio::test]
    async fn delete_account_blocked_by_live_store_order_then_allowed() {
        let (state, _dir) = test_state().await;
        // Seller with a store + one live order on it.
        let seller_id = Uuid::new_v4().to_string();
        let hash = hash_password(TEST_PASSWORD).unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
        )
        .bind(&seller_id)
        .bind("seller-del@nook.test")
        .bind(&hash)
        .bind("Seller")
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('store-del', ?, 'Del Store', 'del-store', 'active')",
        )
        .bind(&seller_id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO categories (id, name, parent_id) VALUES ('dept-del', 'Dept', NULL)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock) \
             VALUES ('prod-del', 'store-del', 'dept-del', 'Widget', 100, 100, 5)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('ord-del', ?, 'store-del', 'NK-20261129-0001', 'placed', 100, 100)",
        )
        .bind(&seller_id)
        .execute(&state.pool)
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: seller_id.clone(),
            email: "seller-del@nook.test".into(),
            role: "seller".into(),
        };
        // Live order → 409, seller + store still there.
        let err = delete_account(
            auth.clone(),
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ?")
            .bind(&seller_id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(n, 1);
        // Cancel the order → deletion succeeds and takes the store + product.
        sqlx::query("UPDATE orders SET status = 'cancelled' WHERE id = 'ord-del'")
            .execute(&state.pool)
            .await
            .unwrap();
        let Json(res) = delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
        assert!(res.data.store_deleted);
        assert_eq!(res.data.orders_deleted, 1);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM stores WHERE id = 'store-del'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(n, 0);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM products WHERE id = 'prod-del'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(n, 0);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM orders WHERE id = 'ord-del'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn delete_account_live_order_committing_mid_delete_blocks_l14_be5() {
        // Loop 14 BE-5 P3: the live-order guard ran only pre-tx, so a
        // checkout committing between the check and the delete left a
        // live order detached from its deleted store. Simulate that
        // checkout as a held BEGIN IMMEDIATE tx carrying an uncommitted
        // live order: delete_account's pre-check cannot see it (WAL),
        // its own BEGIN IMMEDIATE waits, and after the checkout commits
        // the in-tx re-check must 409 with seller/store/order intact.
        let (state, _dir) = test_state().await;
        let seller_id = Uuid::new_v4().to_string();
        let hash = hash_password(TEST_PASSWORD).unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
        )
        .bind(&seller_id)
        .bind("seller-race@nook.test")
        .bind(&hash)
        .bind("Seller Race")
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('store-race', ?, 'Race Store', 'race-store', 'active')",
        )
        .bind(&seller_id)
        .execute(&state.pool)
        .await
        .unwrap();
        // The in-flight checkout: live order inserted, not yet committed.
        let mut checkout = state.pool.begin_with("BEGIN IMMEDIATE").await.unwrap();
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total) \
             VALUES ('ord-race', ?, 'store-race', 'NK-RACE-1', 'placed', 100, 100)",
        )
        .bind(&seller_id)
        .execute(&mut *checkout)
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: seller_id.clone(),
            email: "seller-race@nook.test".into(),
            role: "seller".into(),
        };
        let delete = tokio::spawn(delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
            }),
        ));
        // Let delete_account pass its password check + pre-tx guard and
        // block on the write lock, then commit the checkout under it.
        tokio::time::sleep(std::time::Duration::from_millis(1500)).await;
        checkout.commit().await.unwrap();
        let err = delete.await.unwrap().unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
        for (table, id) in [
            ("users", seller_id.as_str()),
            ("stores", "store-race"),
            ("orders", "ord-race"),
        ] {
            let n: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE id = ?"))
                .bind(id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
            assert_eq!(n, 1, "{table} row must survive the blocked delete");
        }
        let store_id: Option<String> =
            sqlx::query_scalar("SELECT store_id FROM orders WHERE id = 'ord-race'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(store_id.as_deref(), Some("store-race"));
    }

    #[tokio::test]
    async fn delete_account_succeeds_when_store_coupon_was_redeemed_l13_p1() {
        // Loop 13 P1: a seller whose store coupon was redeemed on a
        // buyer's order deleted with 500 (SQLite FK error 787) —
        // `order_coupons.coupon_id` (migration 019) had NO ON DELETE
        // action, so `delete_account`'s `DELETE FROM product_coupons`
        // failed while the buyer's kept (cancelled, detached) order
        // still held its `order_coupons` row. Migration 024 gives it
        // ON DELETE CASCADE, matching `coupons_redemptions.coupon_id`
        // (migration 002). The buyer's order itself must survive.
        let (state, _dir) = test_state().await;
        let seller_id = Uuid::new_v4().to_string();
        let buyer_id = Uuid::new_v4().to_string();
        let hash = hash_password(TEST_PASSWORD).unwrap();
        for (uid, email, role) in [
            (seller_id.as_str(), "seller-l13@nook.test", "seller"),
            (buyer_id.as_str(), "buyer-l13@nook.test", "buyer"),
        ] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, ?)",
            )
            .bind(uid)
            .bind(email)
            .bind(&hash)
            .bind("L13")
            .bind(role)
            .execute(&state.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status) \
             VALUES ('store-l13', ?, 'L13 Store', 'l13-store', 'active')",
        )
        .bind(&seller_id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO categories (id, name, parent_id) VALUES ('dept-l13', 'Dept', NULL)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock) \
             VALUES ('prod-l13', 'store-l13', 'dept-l13', 'Widget', 1000, 1000, 5)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_coupons (id, store_id, code, kind, percent, scope) \
             VALUES ('coup-l13', 'store-l13', 'L13TEN', 'percent', 10, 'store')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // Buyer redeems the 10% coupon at checkout (৳1000 -> ৳100 off),
        // then cancels the order — exactly the Loop 13 repro shape.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, discount_total, total) \
             VALUES ('ord-l13', ?, 'store-l13', 'NK-20261130-9999', 'cancelled', 1000, 100, 900)",
        )
        .bind(&buyer_id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO order_coupons (id, order_id, coupon_id, code, amount) \
             VALUES ('oc-l13', 'ord-l13', 'coup-l13', 'L13TEN', 100)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO coupons_redemptions (id, user_id, coupon_id, order_id, amount) \
             VALUES ('red-l13', ?, 'coup-l13', 'ord-l13', 100)",
        )
        .bind(&buyer_id)
        .execute(&state.pool)
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: seller_id.clone(),
            email: "seller-l13@nook.test".into(),
            role: "seller".into(),
        };
        let Json(res) = delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.to_string(),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
        assert!(res.data.store_deleted);
        // Coupon + its order_coupons row are gone (cascade); the
        // buyer's cancelled order survives with its discount total.
        for (table, id) in [
            ("product_coupons", "coup-l13"),
            ("order_coupons", "oc-l13"),
            ("coupons_redemptions", "red-l13"),
        ] {
            let n: i64 = sqlx::query_scalar(&format!("SELECT COUNT(*) FROM {table} WHERE id = ?"))
                .bind(id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
            assert_eq!(n, 0, "{table} row {id} must be gone with the coupon");
        }
        let order: (String, i64) =
            sqlx::query_as("SELECT status, discount_total FROM orders WHERE id = 'ord-l13'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(order.0, "cancelled");
        assert_eq!(order.1, 100);
        let n: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE id = ?")
            .bind(&seller_id)
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(n, 0);
    }

    #[tokio::test]
    async fn update_me_write_churn_cap_l20() {
        // Loop 20 (E8 §4): PATCH /auth/me joins the shared
        // 120/min write-churn bucket. Unique user id so the
        // process-global limiter cannot collide with other tests.
        let (state, _dir) = test_state().await;
        for (id, email) in [("l20-me-user", "l20me@t"), ("l20-me-other", "l20me2@t")] {
            sqlx::query(
                "INSERT INTO users (id, email, password_hash, name, role) \
                 VALUES (?, ?, 'x', 'Start', 'buyer')",
            )
            .bind(id)
            .bind(email)
            .execute(&state.pool)
            .await
            .unwrap();
        }
        let auth = AuthUser {
            user_id: "l20-me-user".into(),
            email: "l20me@t".into(),
            role: "buyer".into(),
        };
        for i in 0..120 {
            let _ = update_me(
                auth.clone(),
                state_arg(&state),
                Json(UpdateMeRequest {
                    name: Some(format!("Name {i}")),
                    phone: None,
                }),
            )
            .await
            .unwrap();
        }
        let err = update_me(
            auth,
            state_arg(&state),
            Json(UpdateMeRequest {
                name: Some("One Too Many".into()),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        // The refused write changed nothing; another user is fine.
        let name: String = sqlx::query_scalar("SELECT name FROM users WHERE id = 'l20-me-user'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(name, "Name 119");
        let _ = update_me(
            AuthUser {
                user_id: "l20-me-other".into(),
                email: "l20me2@t".into(),
                role: "buyer".into(),
            },
            state_arg(&state),
            Json(UpdateMeRequest {
                name: Some("Other".into()),
                phone: None,
            }),
        )
        .await
        .unwrap();
    }
}
