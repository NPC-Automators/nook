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
use axum::response::IntoResponse;
use axum::routing::{get, post};
use axum::{Json, Router};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::admin_otp::{
    admin_otp_config, OtpMailer, SmtpOtpMailer, ADMIN_OTP_PENDING_AUDIENCE,
    ADMIN_OTP_PENDING_SCOPE, ADMIN_OTP_VERIFIED_SCOPE, OTP_MAX_ATTEMPTS, OTP_PENDING_TTL_SECS,
    OTP_RESEND_COOLDOWN_SECS, OTP_TTL_SECS,
};
use crate::auth::{
    admin_eligible, admin_override_state_conn, decode_token, dummy_password_hash,
    email_is_verified, email_is_verified_conn, encode_token_full, encode_token_scoped,
    ensure_auth_security_schema, ensure_auth_security_schema_conn, hash_password_async,
    reserve_mail_budget, set_email_verification_conn, validate_password, verify_password_async,
    AuthUser, ROLE_ADMIN, ROLE_BUYER,
};
use crate::config::JWT_MAX_SESSION_SECS;
use crate::error::{ApiError, Result};
use crate::models::seller::valid_bd_phone;
use crate::models::user::{
    AuthResponse, ChangePasswordRequest, ChangePasswordResponse, LoginRequest, RegisterRequest,
    UpdateMeRequest, User,
};
use crate::models::ApiResponse;
use crate::ratelimit::check_write_churn;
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
        .route("/google", get(google_start))
        .route("/google/callback", get(google_callback))
        .route("/facebook", get(facebook_start))
        .route("/facebook/callback", get(facebook_callback))
        .route("/admin-otp/verify", post(admin_otp_verify))
        .route("/admin-otp/resend", post(admin_otp_resend))
        .route("/seller-otp/request", post(seller_otp_request))
        .route("/seller-otp/verify", post(seller_otp_verify))
        .route("/refresh", post(refresh))
        .route("/logout", post(logout))
        .route("/account-otp/request", post(account_otp_request))
        .route("/me", get(get_me).patch(update_me))
        .route("/change-password", post(change_password))
        .route("/set-password", post(set_password))
        .route("/password-reset/request", post(request_password_reset))
        .route("/password-reset/confirm", post(confirm_password_reset))
        .route(
            "/email-verification/resend",
            post(resend_email_verification),
        )
        .route(
            "/email-verification/confirm",
            post(confirm_email_verification),
        )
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
    /// In-flight credential checks holding a reserved slot
    /// (logical scan 2026-12-14): check->verify->record let a
    /// concurrent burst all pass the lockout check before any
    /// failure landed (~60 guesses vs the 5 budget). A slot is
    /// reserved BEFORE Argon2 and settled after, so
    /// failures + reserved never exceeds the budget.
    reserved: u32,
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
        self.records.retain(|_, r| {
            r.reserved > 0
                || match r.locked_until {
                    Some(until) => until > now,
                    None => now.duration_since(r.last_failure) < lockout,
                }
        });
        while self.records.len() >= MAX_TRACKED_KEYS {
            // Oldest unlocked first; if all locked, soonest expiry.
            let victim = self
                .records
                .iter()
                .filter(|(_, r)| r.locked_until.is_none() && r.reserved == 0)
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
                reserved: 0,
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

    /// Atomically reserve one in-flight attempt slot for every key
    /// (all-or-nothing under the caller's lock). Err(secs) = the
    /// Retry-After for a 429: real remaining lock, or a short wait
    /// when the budget is merely held by in-flight checks.
    pub fn try_reserve(&mut self, keys: &[String]) -> std::result::Result<(), u64> {
        let now = Instant::now();
        for key in keys {
            if let Some(rec) = self.records.get_mut(key) {
                let lockout = self.lockout;
                // inline refresh (borrow rules)
                match rec.locked_until {
                    Some(until) if until <= now => {
                        rec.failures = 0;
                        rec.locked_until = None;
                    }
                    None if rec.failures > 0 && now.duration_since(rec.last_failure) >= lockout => {
                        rec.failures = 0;
                    }
                    _ => {}
                }
            }
            if let Some(secs) = self.locked_remaining_secs(key) {
                return Err(secs);
            }
            if let Some(rec) = self.records.get(key) {
                if rec.failures + rec.reserved >= self.max_failures {
                    return Err(5);
                }
            }
        }
        for key in keys {
            if !self.records.contains_key(key) {
                self.evict_for_new_key(now);
            }
            let rec = self.records.entry(key.clone()).or_insert(AttemptRecord {
                failures: 0,
                reserved: 0,
                locked_until: None,
                last_failure: now,
            });
            rec.reserved += 1;
        }
        Ok(())
    }

    pub fn release_reservation(&mut self, key: &str) {
        if let Some(rec) = self.records.get_mut(key) {
            rec.reserved = rec.reserved.saturating_sub(1);
            if rec.reserved == 0 && rec.failures == 0 && rec.locked_until.is_none() {
                self.records.remove(key);
            }
        }
    }

    /// Clear the failure budget without dropping other in-flight
    /// reservations on the same key (unlike `clear`).
    pub fn clear_failures(&mut self, key: &str) {
        if let Some(rec) = self.records.get_mut(key) {
            rec.failures = 0;
            rec.locked_until = None;
            if rec.reserved == 0 {
                self.records.remove(key);
            }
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

/// RAII reservation for one in-flight credential check. Dropping
/// without settling releases the slots (DB error, suspended, any
/// early return) so a reservation can never leak and permanently
/// eat the budget; `fail` converts slots to recorded failures;
/// `succeed` clears the account key's budget.
struct AttemptGuard {
    keys: Vec<String>,
    settled: bool,
}

impl AttemptGuard {
    fn fail(mut self) {
        self.settled = true;
        let mut tracker = lock_tracker();
        for key in &self.keys {
            tracker.release_reservation(key);
            tracker.record_failure(key);
        }
    }
    /// Success clears the FIRST reserved key's budget (the
    /// account-scoped key: email, email+IP pair, or pwd-action user).
    fn succeed_first(self) {
        let clear_key = self.keys.first().cloned().unwrap_or_default();
        self.succeed(&clear_key);
    }
    fn succeed(mut self, clear_key: &str) {
        self.settled = true;
        let mut tracker = lock_tracker();
        for key in &self.keys {
            tracker.release_reservation(key);
        }
        tracker.clear_failures(clear_key);
    }
}

impl Drop for AttemptGuard {
    fn drop(&mut self) {
        if !self.settled {
            let mut tracker = lock_tracker();
            for key in &self.keys {
                tracker.release_reservation(key);
            }
        }
    }
}

/// Reserve attempt slots for `keys` or 429. This replaces the old
/// check-then-record pair on every credential-guessing path.
fn reserve_attempts(keys: Vec<String>) -> Result<AttemptGuard> {
    match lock_tracker().try_reserve(&keys) {
        Ok(()) => Ok(AttemptGuard {
            keys,
            settled: false,
        }),
        Err(secs) => Err(ApiError::too_many_requests(
            "too many failed attempts; try again later",
            secs,
        )),
    }
}

fn reserve_auth_attempt(ip: Option<&str>, email: &str) -> Result<AttemptGuard> {
    // Lockout-DoS mitigation (scan 2026-12-18): the account budget is
    // keyed by email+IP PAIR, not email alone, so an attacker burning
    // 5 wrong passwords from their own IP no longer locks the victim
    // out from the victim's IP for 15 minutes (repeatable forever).
    // The per-IP key still caps guessing from any one address across
    // accounts; distributed guessing is bounded per source IP (the
    // accepted trade-off vs. victim lockout — no CAPTCHA exists yet).
    // No IP (internal/test callers): fall back to the email key.
    let mut keys = vec![match ip {
        Some(ip) => auth_key("email-ip", &format!("{email}|{ip}")),
        None => auth_key("email", email),
    }];
    if let Some(ip) = ip {
        keys.push(auth_key("ip", ip));
    }
    reserve_attempts(keys)
}

fn reserve_password_action_attempt(ip: Option<&str>, user_id: &str) -> Result<AttemptGuard> {
    let mut keys = vec![auth_key("pwd-action-user", user_id)];
    if let Some(ip) = ip {
        keys.push(auth_key("pwd-action-ip", ip));
    }
    reserve_attempts(keys)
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

#[cfg(test)]
fn record_password_action_failure(ip: Option<&str>, user_id: &str) {
    let mut tracker = lock_tracker();
    tracker.record_failure(&auth_key("pwd-action-user", user_id));
    if let Some(ip) = ip {
        tracker.record_failure(&auth_key("pwd-action-ip", ip));
    }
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

/// Marker prefix on `password_hash` for accounts created by social
/// login, whose stored hash is of a random unknown password. It
/// lets set-password / delete distinguish "no password was ever
/// set" from a password account that later linked Google/Facebook
/// (logical scan 2026-12-14: social-only users could neither set a
/// password nor delete their account). No schema change needed:
/// the column is TEXT and every verify path goes through
/// `verify_stored_password`, which treats the marker as no-match.
const SOCIAL_ONLY_HASH_PREFIX: &str = "!social-only!";

fn is_social_only_hash(hash: &str) -> bool {
    hash.starts_with(SOCIAL_ONLY_HASH_PREFIX)
}

/// Verify against a stored hash, marker-aware. A malformed stored
/// hash is a no-match here rather than a 500 (the marker is
/// deliberately not a parseable Argon2 hash).
async fn verify_stored_password(password: String, hash: String) -> Result<bool> {
    if is_social_only_hash(&hash) {
        // Still pay an Argon2 verify so timing matches a real check.
        let _ = verify_password_async(password, dummy_password_hash().to_string()).await;
        return Ok(false);
    }
    verify_password_async(password, hash).await
}

/// Is this account social-only (never set a password)? Marker for
/// accounts created after this fix; for pre-fix social accounts
/// (plain random hash, no marker) an identity row created in the
/// same instant as the user row is the tell — a password account
/// that links social later has a much newer identity row.
/// `mark_password_set` moves identity timestamps out of that
/// window once a real password exists, so the heuristic can never
/// re-open the no-password path afterwards.
async fn is_social_only_user(pool: &sqlx::SqlitePool, user_id: &str) -> Result<bool> {
    let hash: Option<String> = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_optional(pool)
        .await?;
    let Some(hash) = hash else { return Ok(false) };
    if is_social_only_hash(&hash) {
        return Ok(true);
    }
    let legacy: i64 = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM user_identities i JOIN users u ON u.id = i.user_id          WHERE i.user_id = ? AND i.created_at <= datetime(u.created_at, '+2 seconds'))",
    )
    .bind(user_id)
    .fetch_one(pool)
    .await?;
    Ok(legacy == 1)
}

/// A real password now exists: move identity rows out of the
/// legacy social-only heuristic window (see above). Best-effort.
async fn mark_password_set(pool: &sqlx::SqlitePool, user_id: &str) {
    let _ = sqlx::query(
        "UPDATE user_identities SET created_at =            MAX(datetime('now'), datetime((SELECT created_at FROM users WHERE id = ?), '+3 seconds'))          WHERE user_id = ? \
           AND created_at <= datetime((SELECT created_at FROM users WHERE id = ?), '+2 seconds')",
    )
    .bind(user_id)
    .bind(user_id)
    .bind(user_id)
    .execute(pool)
    .await;
}

// ---------------------------------------------------------------------------
// Email verification + unverified-account claim (P1-9 / P1-15)
// ---------------------------------------------------------------------------
//
// New password/Facebook accounts are email-UNVERIFIED: they may buy,
// but money-earning roles/benefits stay gated
// (`crate::auth::require_email_verified`) until inbox ownership is
// proven. Proving ownership of an unverified account is a CLAIM: the
// pre-claim credentials (Facebook identity, squatter password,
// sessions) must not survive it, or a squatter who registered the
// victim's email first keeps access forever (pre-hijack).

/// Verification/claim tokens live 24 hours from issue.
const EMAIL_VERIFICATION_TTL_SECS: i64 = 24 * 3600;
/// Minimum gap between token emails for the same user+purpose, so
/// unauthenticated claim triggers cannot spam the inbox owner.
const EMAIL_VERIFICATION_COOLDOWN_SECS: i64 = 60;

/// Issue a verification (`verify`, authenticated owner) or claim
/// (`claim`, unauthenticated register against an unverified account)
/// token. Only the Argon2id hash is stored. Returns the raw token,
/// or `None` when a fresh unused token was issued inside the
/// cooldown (caller must not send another email then).
async fn create_email_verification_token(
    pool: &sqlx::SqlitePool,
    user_id: &str,
    purpose: &str,
) -> Result<Option<String>> {
    ensure_auth_security_schema(pool).await?;
    let recent: i64 = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM email_verification_tokens          WHERE user_id = ? AND purpose = ? AND used_at IS NULL            AND created_at > datetime('now', ?))",
    )
    .bind(user_id)
    .bind(purpose)
    .bind(format!("-{EMAIL_VERIFICATION_COOLDOWN_SECS} seconds"))
    .fetch_one(pool)
    .await?;
    if recent == 1 {
        return Ok(None);
    }
    let token = generate_reset_token();
    let token_hash = hash_password_async(token.clone()).await?;
    let expires_at =
        (chrono::Utc::now() + chrono::Duration::seconds(EMAIL_VERIFICATION_TTL_SECS)).to_rfc3339();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    // One active token per user+purpose.
    sqlx::query(
        "DELETE FROM email_verification_tokens          WHERE user_id = ? AND purpose = ? AND used_at IS NULL",
    )
    .bind(user_id)
    .bind(purpose)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO email_verification_tokens             (id, user_id, token_hash, purpose, expires_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(Uuid::new_v4().to_string())
    .bind(user_id)
    .bind(&token_hash)
    .bind(purpose)
    .bind(&expires_at)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(Some(token))
}

/// Create + email a verification/claim token to the account's own
/// stored email (never request input beyond the account lookup).
/// Best-effort: returns whether the mailer accepted it; callers
/// never fail the primary flow (register) on a mailer outage — the
/// user can resend from their session.
pub(crate) async fn send_email_verification(
    pool: &sqlx::SqlitePool,
    user_id: &str,
    email: &str,
    purpose: &str,
) -> bool {
    let token = match create_email_verification_token(pool, user_id, purpose).await {
        Ok(Some(token)) => token,
        Ok(None) => return false, // cooldown: a fresh email is already out
        Err(_) => return false,
    };
    let content = if purpose == "claim" {
        crate::admin_otp::MailContent {
            heading: "Confirm this email is yours",
            paragraphs: &[
                "Someone tried to create a Nook account with this email, but an unverified account already uses it.",
                "Enter the password you registered with to verify and keep your account and store. Entering a different password claims the account instead: it removes any Facebook sign-in, store and password set before verification.",
            ],
            code: Some(("Verification token", &token)),
            expiry: Some("This token expires in 24 hours and can be used once."),
            ignore_line: Some("Didn't do this? Ignore this email."),
        }
    } else {
        crate::admin_otp::MailContent {
            heading: "Verify your email",
            paragraphs: &[
                "Confirm this email for your Nook account with the token below. Seller, affiliate and money-benefit features need a verified email.",
                "Enter the password you registered with to verify and keep your account and store. Entering a different password claims the account and removes any sign-in and store set before verification.",
            ],
            code: Some(("Verification token", &token)),
            expiry: Some("This token expires in 24 hours and can be used once."),
            ignore_line: Some("Didn't create a Nook account? Ignore this email."),
        }
    };
    // Batch A mail budget (non-admin: stops at 80/day total).
    if reserve_mail_budget(pool, "verify", Some(email))
        .await
        .is_err()
    {
        eprintln!("email_verification send skipped category=mail_budget");
        return false;
    }
    match crate::admin_otp::send_templated_email(email, "Verify your Nook email", &content).await {
        Ok(()) => true,
        Err(category) => {
            eprintln!("email_verification send failed category={category}");
            false
        }
    }
}

/// Delete every outstanding password-reset + email-verification
/// token for the user (caller's transaction). Used whenever the
/// password is (re)set, so a previously emailed token can never
/// outlive the credential change it predates.
async fn revoke_outstanding_tokens_conn(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
) -> Result<()> {
    ensure_auth_security_schema_conn(conn).await?;
    sqlx::query("DELETE FROM password_reset_tokens WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM email_verification_tokens WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Claim cleanup inside the caller's transaction: every credential
/// that existed before inbox ownership was proven dies — social
/// identities (the Facebook pre-hijack), outstanding verification
/// tokens, and money-earning/admin portal roles the squatter may
/// have added. The caller additionally replaces the password hash
/// (or resets it to the social-only marker on a Google claim),
/// resets the primary role and bumps `token_version` so live
/// squatter sessions die too. Account row/data stay with the
/// verified owner. Scan 2026-12-18: the cleanup must not leave the
/// squatter's store/payout/granted-admin behind either — a pre-claim
/// store is detached + suspended with payout cleared and its slug
/// freed (row kept for audit/orders, owner can re-register), a
/// pre-claim affiliate is suspended with partner tokens revoked, a
/// `granted` admin override for the email is deleted (`revoked`
/// stays — it is protective), and seller drafts are dropped.
async fn revoke_preclaim_access_conn(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
) -> Result<()> {
    ensure_auth_security_schema_conn(conn).await?;
    let email: Option<String> = sqlx::query_scalar("SELECT email FROM users WHERE id = ?")
        .bind(user_id)
        .fetch_optional(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM user_identities WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM email_verification_tokens WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query("DELETE FROM password_reset_tokens WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    if let Some(email) = email.as_deref() {
        // Granted-admin must not survive a claim; a revoked override
        // is kept (deleting it could resurrect allowlist admin).
        sqlx::query(
            "DELETE FROM admin_access_overrides \
             WHERE lower(email) = lower(?) AND state = 'granted'",
        )
        .bind(email)
        .execute(&mut *conn)
        .await?;
        sqlx::query("DELETE FROM seller_drafts WHERE user_id = ? OR lower(email) = lower(?)")
            .bind(user_id)
            .bind(email)
            .execute(&mut *conn)
            .await?;
    }
    // Detach + suspend any pre-claim store, clear its payout
    // destination, and free the slug so the verified owner can
    // re-register it (the orphan-store permanent conflict, P1#2).
    // The row/products/orders survive for audit; nobody owns it.
    // Fix-wave-2 orphan residual: rep_id / tax_number / phone are
    // duplicate-identity keys at seller registration — leaving them
    // on the detached store blocked the verified owner from
    // re-registering with their own ID/tax/phone. Clear them with
    // the payout destination.
    sqlx::query(
        "UPDATE stores SET owner_user_id = NULL, status = 'suspended', \
                payout_method = NULL, payout_account = NULL, \
                rep_id = NULL, tax_number = NULL, phone = NULL, \
                slug = slug || '-preclaim-' || substr(id, 1, 8) \
         WHERE owner_user_id = ?",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("UPDATE affiliates SET status = 'suspended' WHERE user_id = ?")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    sqlx::query(
        "UPDATE affiliate_api_tokens SET revoked_at = datetime('now') \
         WHERE revoked_at IS NULL \
           AND affiliate_id IN (SELECT id FROM affiliates WHERE user_id = ?)",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query(
        "DELETE FROM user_roles WHERE user_id = ? AND role IN ('admin', 'seller', 'affiliate')",
    )
    .bind(user_id)
    .execute(&mut *conn)
    .await?;
    sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, 'buyer')")
        .bind(user_id)
        .execute(&mut *conn)
        .await?;
    Ok(())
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
    suspended_at: Option<String>,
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
fn issue_refresh_token(
    state: &AppState,
    user: &User,
    session_iat: i64,
    scope: Option<&str>,
) -> Result<String> {
    // Scope is preserved so an OTP-verified admin session stays
    // verified across refresh (the extractor already rejected any
    // non-verified admin token before this handler ran).
    // Batch A: an admin refresh only gets the REMAINING slice of
    // the 12h session (exp <= iat + 12h), never a fresh 12h/30d.
    let ttl = if scope == Some(ADMIN_OTP_VERIFIED_SCOPE) {
        let age = chrono::Utc::now().timestamp() - session_iat;
        Some((crate::admin_otp::ADMIN_SESSION_TTL_SECS - age).max(0))
    } else {
        None
    };
    encode_token_scoped(
        &user.id,
        &user.email,
        &user.role,
        &state.jwt_secret,
        ttl,
        user.token_version,
        Some(session_iat),
        scope,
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
    // Logical scan 2026-12-14: validation errors must NOT count
    // toward the login lockout (victim DoS: junk register calls
    // with someone else's email locked them out). Validate first,
    // before reserving an attempt slot; only a wrong-password
    // duplicate (409 below) is a credential failure.
    if !is_valid_email(&email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    validate_password(&req.password)?;
    validate_name(&req.name)?;
    if let Some(phone) = req
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        if !valid_bd_phone(phone) {
            return Err(ApiError::BadRequest(
                "phone must be a BD mobile number (01XXXXXXXXX)".into(),
            ));
        }
    }
    // Reserve before the credential check inside register_inner so
    // concurrent wrong-password duplicates cannot bypass the budget.
    let guard = reserve_auth_attempt(ip_str.as_deref(), &email)?;
    // Backend phase, F-04: cap account creation per IP (10/hour).
    // Loop 43: counted in the `ratelimit` middleware BEFORE this
    // handler (key `register:{ip}`), so malformed bodies that
    // 422 in the JSON extractor also decrement — counting here,
    // after extraction, left invalid-register spam unbudgeted.
    // Do not re-add a handler-side check: it would double-count.
    match register_inner(&state, req, &email).await {
        Ok(ok) => {
            mark_password_set(&state.pool, &ok.1.data.user.id).await;
            guard.succeed_first();
            Ok(ok)
        }
        Err(err) => {
            // Google-style existing-account flow (2026-12-13): a
            // duplicate email with the CORRECT password signs in
            // (register_inner), so a 409 here means the password did
            // not verify — that is a credential failure and counts
            // toward the same lockout as login, otherwise register
            // would be a lockout-free password-guessing path. Any
            // other error (validation already passed above; DB)
            // just releases the reservation via Drop.
            if matches!(err, ApiError::Conflict(_)) {
                guard.fail();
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
    // Email/password/name/phone already validated by `register`
    // (before the lockout reservation, so validation errors never
    // count as credential failures).
    let name = validate_name(&req.name)?;
    let phone = req
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());

    // Google-style existing-account flow (owner order 2026-12-13):
    // creating an account with an email that already has one must
    // not dead-end. If the password verifies against the existing
    // account, sign that account in (200, same token as login; the
    // form's name/phone never overwrite the stored profile). If it
    // does not verify, 409 points at sign-in and the frontend
    // switches to the sign-in form with the email prefilled.
    // Suspended accounts never sign in through this path either.
    let existing = sqlx::query_as::<_, LoginRow>(
        "SELECT id, email, name, phone, role, created_at, token_version, password_hash, \
                suspended_at \
         FROM users WHERE email = ?",
    )
    .bind(email)
    .fetch_optional(&state.pool)
    .await?;
    if let Some(row) = existing {
        if verify_stored_password(req.password.clone(), row.password_hash.clone()).await? {
            if row.suspended_at.is_some() && row.role != ROLE_ADMIN {
                return Err(ApiError::Forbidden(
                    "your account is suspended; contact support".into(),
                ));
            }
            // Fail-closed admin OTP (P1-11): password sign-in can
            // never mint an admin session, here or at /login.
            if row.role == ROLE_ADMIN {
                return Err(ApiError::Forbidden(
                    "admin sign-in requires Google and the emailed OTP code".into(),
                ));
            }
            let user: User = row.into();
            let token = issue_token(state, &user)?;
            return Ok((
                StatusCode::OK,
                Json(ApiResponse::new(AuthResponse { user, token })),
            ));
        }
        // P1-9 claim path: the existing account's email was never
        // verified (Facebook squat or unverified password signup),
        // so the inbox owner must not dead-end at 409 while the
        // squatter keeps access. Email a single-use claim token to
        // that inbox; confirming it (with a new password) unlinks
        // pre-claim identities and replaces the password. A
        // verified account keeps the plain sign-in conflict.
        if !email_is_verified(&state.pool, &row.id).await? {
            send_email_verification(&state.pool, &row.id, email, "claim").await;
            return Err(ApiError::Conflict(
                "An unverified account with this email already exists. We emailed a claim token to this address; use it to claim the account and set your password, or sign in if it is yours."
                    .into(),
            ));
        }
        return Err(ApiError::Conflict(
            "An account with this email already exists. Sign in instead.".into(),
        ));
    }

    let id = Uuid::new_v4().to_string();
    let password_hash = hash_password_async(req.password.clone()).await?;
    // P1-15: a new password account starts email-UNVERIFIED (buyer
    // use is unaffected; seller/affiliate/money benefits gate on
    // verification). User + verification row land atomically so no
    // creation path can leave a row-less post-cutoff account that
    // looks grandfathered.
    let mut tx = state.pool.begin().await?;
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
    .execute(&mut *tx)
    .await?;
    set_email_verification_conn(&mut tx, &id, email, false, "password_unverified").await?;
    tx.commit().await?;
    // Best-effort verification email; a mailer outage must not fail
    // registration (resend endpoint exists for the signed-in user).
    send_email_verification(&state.pool, &id, email, "verify").await;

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
    // Reserve the attempt slot BEFORE Argon2 (logical scan
    // 2026-12-14): concurrent guesses can no longer all pass the
    // lockout check before the first failure is recorded.
    let guard = reserve_auth_attempt(ip_str.as_deref(), &email)?;
    let row = sqlx::query_as::<_, LoginRow>(
        "SELECT id, email, name, phone, role, created_at, token_version, password_hash, \
                suspended_at \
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
            guard.fail();
            return Err(ApiError::Unauthorized(BAD_CREDENTIALS.into()));
        }
    };
    if !verify_stored_password(req.password.clone(), row.password_hash.clone()).await? {
        guard.fail();
        // Google-created accounts have a random unknown password
        // hash, so password sign-in can never succeed for them and
        // the generic error left the owner stuck (2026-12-13).
        // Point at the Google button when a Google identity exists.
        let has_google: Option<String> = sqlx::query_scalar(
            "SELECT id FROM user_identities WHERE user_id = ? AND provider = 'google'",
        )
        .bind(&row.id)
        .fetch_optional(&state.pool)
        .await?;
        if has_google.is_some() {
            return Err(ApiError::Unauthorized(
                "password did not match; if you signed up with Google, use the Google button"
                    .into(),
            ));
        }
        return Err(ApiError::Unauthorized(BAD_CREDENTIALS.into()));
    }
    // Admin suspension (migration 039): checked only AFTER the
    // password verifies, so a wrong password learns nothing.
    if row.suspended_at.is_some() && row.role != ROLE_ADMIN {
        return Err(ApiError::Forbidden(
            "your account is suspended; contact support".into(),
        ));
    }
    // Fail-closed admin OTP (P1-11): even a correct admin password
    // never mints a session — admin sign-in is Google + emailed
    // OTP only (portal separation). Checked after the password
    // verifies so a wrong guess learns nothing.
    if row.role == ROLE_ADMIN {
        return Err(ApiError::Forbidden(
            "admin sign-in requires Google and the emailed OTP code".into(),
        ));
    }
    guard.succeed_first();
    // Password proven: a legacy social-only heuristic match (see
    // is_social_only_user) must not survive a real password login.
    mark_password_set(&state.pool, &row.id).await;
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
    if claims.scope.as_deref() == Some(crate::admin_otp::SELLER_OTP_VERIFIED_SCOPE) {
        // Short seller session never refreshes; email OTP again.
        return Err(ApiError::Unauthorized("seller otp required".into()));
    }
    if claims.scope.as_deref() == Some(ADMIN_OTP_VERIFIED_SCOPE)
        && age_secs > crate::admin_otp::ADMIN_SESSION_TTL_SECS
    {
        // Batch A: admin session absolute cap 12h from OTP verify.
        return Err(ApiError::Unauthorized("admin otp required".into()));
    }
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    let token = issue_refresh_token(&state, &user, claims.iat as i64, claims.scope.as_deref())?;
    Ok(Json(ApiResponse::new(AuthResponse { user, token })))
}

/// POST /logout (AuthUser) -> 200 `{data:{ok:true}}`.
/// Batch A (hacker F2): server-side revocation. Logout was
/// client-only, so a stolen token stayed valid up to 30 days
/// after sign-out. This bumps `users.token_version`, which the
/// extractor checks on every request, so the presented token
/// (and every other live token for the account) dies at once.
/// Least-breaking choice vs a jti denylist: reuses the existing
/// revocation mechanism, no new table/expiry sweep. Trade-off,
/// deliberate: logout is ALL-DEVICES — signing out on the phone
/// also signs out the desktop (same effect as a password
/// change). Per-device logout would need the jti denylist;
/// revisit if multi-device sessions become a product need.
/// Frontend must call this on sign-out (other agent owns UI).
pub async fn logout(
    auth: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<ChangePasswordResponse>>> {
    sqlx::query("UPDATE users SET token_version = token_version + 1 WHERE id = ?")
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(ChangePasswordResponse { ok: true })))
}

/// GET /me (AuthUser) → 200 `{data: {id, email, name, phone, role, created_at}}`.
pub async fn get_me(
    auth: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<serde_json::Value>>> {
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    // Account-type model: `account_type` is the primary portal
    // (users.role, also the JWT role); `roles` lists every portal
    // this one identity may use (buyer/seller/affiliate/admin).
    // user_roles is insert-only (triggers never revoke), so a
    // demoted admin kept 'admin' here and frontend gating lied
    // (logical scan 2026-12-14). Never report admin unless it is
    // still the primary role; full revocation on demote belongs
    // to the admin role-patch path.
    let roles: Vec<String> = sqlx::query_scalar(
        "SELECT role FROM user_roles WHERE user_id = ? AND (role <> 'admin' OR ? = 'admin') \
         ORDER BY CASE role WHEN 'buyer' THEN 0 WHEN 'seller' THEN 1 \
         WHEN 'affiliate' THEN 2 ELSE 3 END",
    )
    .bind(&auth.user_id)
    .bind(&user.role)
    .fetch_all(&state.pool)
    .await?;
    let mut value = serde_json::to_value(&user)
        .map_err(|_| ApiError::Internal("profile serialisation failed".into()))?;
    // Profile picture (Google/Facebook) for the header avatar.
    let avatar_url: Option<String> =
        sqlx::query_scalar("SELECT avatar_url FROM users WHERE id = ?")
            .bind(&auth.user_id)
            .fetch_optional(&state.pool)
            .await?
            .flatten();
    let email_verified = email_is_verified(&state.pool, &auth.user_id).await?;
    if let Some(obj) = value.as_object_mut() {
        obj.insert("email_verified".into(), serde_json::json!(email_verified));
        obj.insert(
            "account_type".into(),
            serde_json::Value::String(user.role.clone()),
        );
        obj.insert("roles".into(), serde_json::json!(roles));
        obj.insert("avatar_url".into(), serde_json::json!(avatar_url));
    }
    Ok(Json(ApiResponse::new(value)))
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
    let guard = reserve_password_action_attempt(ip_str.as_deref(), &auth.user_id)?;
    let row = sqlx::query("SELECT password_hash FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let stored: String = row.try_get("password_hash")?;
    // Social-only accounts have no current password to verify:
    // an empty current password sets the first one (same as
    // POST /set-password). A non-empty guess still must verify.
    let social_only =
        req.current_password.is_empty() && is_social_only_user(&state.pool, &auth.user_id).await?;
    if social_only {
        // Batch A (agent-01 F4): empty current password + bearer
        // token alone must not set a password. Fresh emailed OTP.
        if let Err(e) = require_account_otp(&state, &auth.user_id, req.otp_code.as_deref()).await {
            guard.fail();
            return Err(e);
        }
    }
    if !social_only && !verify_stored_password(req.current_password.clone(), stored).await? {
        guard.fail();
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
    // Scan 2026-12-18: a password change must also revoke every
    // outstanding reset/verify token — otherwise a token emailed
    // before the change (possibly to a squatter-triggered inbox
    // flow) still resets the account afterwards.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
    )
    .bind(&new_hash)
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    revoke_outstanding_tokens_conn(&mut tx, &auth.user_id).await?;
    tx.commit().await?;
    // A successful change proves the password, so the failure budget
    // for this account resets.
    mark_password_set(&state.pool, &auth.user_id).await;
    guard.succeed_first();
    Ok(Json(ApiResponse::new(ChangePasswordResponse { ok: true })))
}

#[derive(Debug, Deserialize)]
pub struct SetPasswordRequest {
    pub new_password: String,
    /// Batch A: fresh emailed OTP (social-only re-auth).
    #[serde(default)]
    pub otp_code: Option<String>,
}

/// POST /set-password (AuthUser) — first password for a
/// social-only account (Google/Facebook signup, random unknown
/// hash). Accounts that already have a password must use
/// /change-password with the current one: a stolen session token
/// alone must not be able to replace a real password. Bumps
/// token_version like change-password.
pub async fn set_password(
    auth: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<SetPasswordRequest>,
) -> Result<Json<ApiResponse<ChangePasswordResponse>>> {
    validate_password(&req.new_password)?;
    if !is_social_only_user(&state.pool, &auth.user_id).await? {
        return Err(ApiError::Conflict(
            "a password is already set; use change-password".into(),
        ));
    }
    // Batch A (agent-01 F4): fresh emailed OTP re-auth.
    require_account_otp(&state, &auth.user_id, req.otp_code.as_deref()).await?;
    let new_hash = hash_password_async(req.new_password.clone()).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    sqlx::query(
        "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
    )
    .bind(&new_hash)
    .bind(&auth.user_id)
    .execute(&mut *tx)
    .await?;
    revoke_outstanding_tokens_conn(&mut tx, &auth.user_id).await?;
    tx.commit().await?;
    mark_password_set(&state.pool, &auth.user_id).await;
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
/// Batch A (agent-02 F5): CONFIRM lockout is keyed email+IP
/// PAIR (like login), so 5 wrong confirms from an attacker's IP
/// no longer lock the victim's legit confirm from their own IP.
/// REQUEST stays per-email + per-IP (that cap is the anti-spam
/// bound, now backed by the per-recipient daily mail cap).
/// No IP (internal/test callers): fall back to the email key.
fn reset_keys(ip: Option<&str>, email: &str, kind: &str) -> Vec<String> {
    if kind.contains("confirm") {
        return vec![match ip {
            Some(ip) => auth_key(&format!("reset-{kind}-email-ip"), &format!("{email}|{ip}")),
            None => auth_key(&format!("reset-{kind}-email"), email),
        }];
    }
    let mut keys = vec![auth_key(&format!("reset-{kind}-email"), email)];
    if let Some(ip) = ip {
        keys.push(auth_key(&format!("reset-{kind}-ip"), ip));
    }
    keys
}

fn check_reset_limit(ip: Option<&str>, email: &str, kind: &str) -> Result<()> {
    // Loop 28 (E7 P2-1): Retry-After is the real remaining
    // lock (max of the account/IP locks — both must open),
    // up to 900 s, never the old hardcoded 60.
    let tracker = lock_tracker();
    let mut remaining: Option<u64> = None;
    for key in reset_keys(ip, email, kind) {
        remaining = remaining.max(tracker.locked_remaining_secs(&key));
    }
    match remaining {
        Some(secs) => Err(ApiError::too_many_requests(
            "too many reset attempts; try again later",
            secs,
        )),
        None => Ok(()),
    }
}

fn record_reset_attempt(ip: Option<&str>, email: &str, kind: &str) {
    let mut tracker = lock_tracker();
    for key in reset_keys(ip, email, kind) {
        tracker.record_failure(&key);
    }
}

fn clear_reset_attempts(ip: Option<&str>, email: &str, kind: &str) {
    let mut tracker = lock_tracker();
    for key in reset_keys(ip, email, kind) {
        tracker.clear(&key);
    }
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
    /// NO token is ever returned here (2026-11-29 security audit:
    /// returning the token let anyone take over any account). The
    /// raw token goes only into the email sent via
    /// `crate::admin_otp::send_email` (Resend/SMTP, same sender as
    /// admin OTP); only its hash is stored.
    pub expires_in_secs: i64,
    /// Always `false` (scan 2026-12-18): reporting whether the
    /// mailer accepted an email for a real account was an
    /// account-enumeration oracle. Kept in the shape for API
    /// compatibility; `email_delivery` is likewise constant.
    pub email_sent: bool,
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
/// account exists for the email. When the account exists (and the
/// daily mail budget allows), a token is stored (Argon2id hash
/// only, 1-hour expiry); up to 3 active tokens coexist so a new
/// request cannot invalidate a prior emailed token (Batch A).
pub async fn request_password_reset(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<PasswordResetRequest>,
) -> Result<Json<ApiResponse<PasswordResetResponse>>> {
    request_password_reset_core(&state, ip, req, |to, text, html| async move {
        crate::admin_otp::send_email_html(&to, "Nook password reset", &text, &html).await
    })
    .await
}

/// Core with injectable sender (tests capture instead of mailing).
async fn request_password_reset_core<F, Fut>(
    state: &AppState,
    ip: Option<ConnectInfo<SocketAddr>>,
    req: PasswordResetRequest,
    send: F,
) -> Result<Json<ApiResponse<PasswordResetResponse>>>
where
    F: FnOnce(String, String, String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = std::result::Result<(), &'static str>> + Send + 'static,
{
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
    let token_hash = hash_password_async(token.clone()).await?;
    // Batch A (agent-02 F5): mail budget first (global non-admin
    // 80/day + 5/day per recipient). Budget spent -> store
    // nothing, send nothing, same neutral response; any prior
    // token stays valid.
    let mut may_send = false;
    if let Some(ref user_id) = user_id {
        if reserve_mail_budget(&state.pool, "reset", Some(&email))
            .await
            .is_ok()
        {
            may_send = true;
            let expires_at =
                (chrono::Utc::now() + chrono::Duration::seconds(RESET_TOKEN_TTL_SECS)).to_rfc3339();
            let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
            // Batch A: a new request no longer invalidates the
            // prior token (anyone could kill a victim's just-
            // emailed token by re-requesting). Keep up to 3
            // active tokens; prune expired/used and the oldest
            // beyond that. Confirm already tries every live row
            // and a successful confirm revokes all the rest.
            sqlx::query(
                "DELETE FROM password_reset_tokens WHERE user_id = ? \
                 AND (used_at IS NOT NULL OR expires_at <= ?)",
            )
            .bind(user_id)
            .bind(chrono::Utc::now().to_rfc3339())
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "DELETE FROM password_reset_tokens WHERE user_id = ? AND id IN \
                 (SELECT id FROM password_reset_tokens WHERE user_id = ? \
                  ORDER BY created_at DESC LIMIT -1 OFFSET 2)",
            )
            .bind(user_id)
            .bind(user_id)
            .execute(&mut *tx)
            .await?;
            sqlx::query(
                "INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at) \
                 VALUES (?, ?, ?, ?)",
            )
            .bind(Uuid::new_v4().to_string())
            .bind(user_id)
            .bind(&token_hash)
            .bind(&expires_at)
            .execute(&mut *tx)
            .await?;
            tx.commit().await?;
        }
    }
    // Deliver the raw token by email to the account's own address
    // (the stored email, which is the normalized request email).
    // Scan 2026-12-18 enumeration oracle: the send runs in the
    // background and the response is byte-identical whether or not
    // the account exists / the mailer accepted it — neither the
    // body nor mailer latency may reveal account existence.
    if may_send {
        let content = crate::admin_otp::MailContent {
            heading: "Reset your password",
            paragraphs: &[
                "Someone requested a password reset for your Nook account. Use the token below to set a new password.",
            ],
            code: Some(("Reset token", &token)),
            expiry: Some("This token expires in 1 hour and can be used once."),
            ignore_line: Some(
                "Didn't request this? Ignore this email — your password is unchanged.",
            ),
        };
        let text = crate::admin_otp::render_mail_text(&content);
        let html = crate::admin_otp::render_mail_html(&content);
        tokio::spawn(async move {
            if let Err(category) = send(email, text, html).await {
                eprintln!("password_reset send failed category={category}");
            }
        });
    }
    Ok(Json(ApiResponse::new(PasswordResetResponse {
        message: "if an account exists for this email, a password reset email has been sent".into(),
        expires_in_secs: RESET_TOKEN_TTL_SECS,
        email_sent: false,
        email_delivery: "queued_if_account_exists".into(),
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
        "SELECT id, email, name, phone, role, created_at, token_version, password_hash, \
                suspended_at \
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
    // P1-9: a reset proves inbox ownership. On an UNVERIFIED
    // account that is a claim — pre-claim identities (Facebook
    // squat), portal roles and the old password must not survive,
    // and the primary role resets to buyer. On a verified account
    // this is an ordinary reset: linked identities/role stay.
    let was_verified = email_is_verified_conn(&mut tx, &user.id).await?;
    if !was_verified {
        revoke_preclaim_access_conn(&mut tx, &user.id).await?;
        set_email_verification_conn(&mut tx, &user.id, &email, true, "password_reset").await?;
        sqlx::query(
            "UPDATE users SET password_hash = ?, role = ?,                     token_version = token_version + 1 WHERE id = ?",
        )
        .bind(&new_hash)
        .bind(ROLE_BUYER)
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    } else {
        sqlx::query(
            "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
        )
        .bind(&new_hash)
        .bind(&user.id)
        .execute(&mut *tx)
        .await?;
    }
    // The reset consumed one token; every other outstanding
    // reset/verify token dies with the password change.
    revoke_outstanding_tokens_conn(&mut tx, &user.id).await?;
    tx.commit().await?;
    mark_password_set(&state.pool, &user.id).await;
    clear_reset_attempts(ip_str.as_deref(), &email, "confirm");
    Ok(Json(ApiResponse::new(PasswordResetConfirmResponse {
        ok: true,
    })))
}

// ---------------------------------------------------------------------------
// Email verification endpoints (P1-9 / P1-15)
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize)]
pub struct EmailVerificationResendResponse {
    pub ok: bool,
    pub email_verified: bool,
    /// True only when the mailer accepted a fresh token email.
    pub email_sent: bool,
}

/// POST /email-verification/resend (AuthUser) — email a fresh
/// `verify` token to the signed-in user's own stored address.
/// Already-verified users get a no-op success. Rate-limited with
/// the reset tracker; the token cooldown also applies.
pub async fn resend_email_verification(
    auth: AuthUser,
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
) -> Result<Json<ApiResponse<EmailVerificationResendResponse>>> {
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    check_reset_limit(ip_str.as_deref(), &auth.email, "email-verify")?;
    record_reset_attempt(ip_str.as_deref(), &auth.email, "email-verify");
    if email_is_verified(&state.pool, &auth.user_id).await? {
        return Ok(Json(ApiResponse::new(EmailVerificationResendResponse {
            ok: true,
            email_verified: true,
            email_sent: false,
        })));
    }
    let email_sent =
        send_email_verification(&state.pool, &auth.user_id, &auth.email, "verify").await;
    Ok(Json(ApiResponse::new(EmailVerificationResendResponse {
        ok: true,
        email_verified: false,
        email_sent,
    })))
}

#[derive(Debug, Deserialize)]
pub struct EmailVerificationConfirm {
    pub email: String,
    pub token: String,
    /// On an UNVERIFIED account this decides verify-vs-claim
    /// (fix-wave-2): the account's CURRENT password proves the
    /// registrant is confirming their own inbox — plain verify, no
    /// cleanup, store/roles/session kept. A DIFFERENT password is
    /// a claim: pre-claim credentials/store are revoked and this
    /// becomes the account password. Required while unverified;
    /// optional once verified (supplying a different one then
    /// resets the password).
    #[serde(default)]
    pub new_password: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct EmailVerificationConfirmResponse {
    pub ok: bool,
    pub email_verified: bool,
    /// True when this was a claim: pre-claim identities/password/
    /// sessions were revoked and the new password now applies.
    pub claimed: bool,
    /// True when the password was (re)set and every prior session
    /// was revoked — the client must drop its token and sign in
    /// again. False for an owner verify (current password): the
    /// session, store and roles all survive.
    pub password_changed: bool,
}

/// POST /email-verification/confirm {email, token, new_password?}.
/// The token (emailed to the account's inbox, Argon2-hashed at
/// rest, single-use, 24h) proves inbox ownership:
/// - Account ALREADY verified (incl. grandfathered): mark verified;
///   identities/password stay unless a new password was supplied.
/// - Account UNVERIFIED (either token purpose — scan 2026-12-18
///   P1#1, refined fix-wave-2): a `verify` token is issued to a
///   possibly-squatter session (register/resend), so the token
///   ALONE must never merely mark the account verified — that left
///   the squatter's password/identity alive and closed the claim
///   window forever. The supplied password decides: matching the
///   current hash proves the registrant owns both inbox and
///   account, so it is a plain OWNER VERIFY (no cleanup — a new
///   seller keeps their store/role/session and KYC can proceed).
///   A different password is a CLAIM: revoke pre-claim identities,
///   portal roles, store/payout and sessions, reset primary role
///   to buyer, and set the claimant's new password. A password is
///   required either way while unverified.
///   Unknown email / bad / expired / used token: one neutral 401.
pub async fn confirm_email_verification(
    State(state): State<AppState>,
    ip: Option<ConnectInfo<SocketAddr>>,
    Json(req): Json<EmailVerificationConfirm>,
) -> Result<Json<ApiResponse<EmailVerificationConfirmResponse>>> {
    let ip_str = ip.as_ref().map(|c| c.0.ip().to_string());
    let email = normalize_email(&req.email);
    if !is_valid_email(&email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    check_reset_limit(ip_str.as_deref(), &email, "email-verify-confirm")?;
    if let Some(pw) = req.new_password.as_deref() {
        validate_password(pw)?;
    }
    const BAD_TOKEN: &str = "invalid or expired verification token";
    ensure_auth_security_schema(&state.pool).await?;
    let user_row: Option<(String, String)> =
        sqlx::query_as("SELECT id, password_hash FROM users WHERE email = ?")
            .bind(&email)
            .fetch_optional(&state.pool)
            .await?;
    let Some((user_id, current_hash)) = user_row else {
        let _ = verify_password_async(req.token.clone(), dummy_password_hash().to_string()).await;
        record_reset_attempt(ip_str.as_deref(), &email, "email-verify-confirm");
        return Err(ApiError::Unauthorized(BAD_TOKEN.into()));
    };
    let rows = sqlx::query(
        "SELECT id, token_hash, purpose, expires_at FROM email_verification_tokens          WHERE user_id = ? AND used_at IS NULL",
    )
    .bind(&user_id)
    .fetch_all(&state.pool)
    .await?;
    let now = chrono::Utc::now();
    let mut matched: Option<(String, String)> = None;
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
                matched = Some((row.try_get("id")?, row.try_get("purpose")?));
                break;
            }
        }
    }
    if matched.is_none() && !paid_verify {
        let _ = verify_password_async(req.token.clone(), dummy_password_hash().to_string()).await;
    }
    let Some((token_id, purpose)) = matched else {
        record_reset_attempt(ip_str.as_deref(), &email, "email-verify-confirm");
        return Err(ApiError::Unauthorized(BAD_TOKEN.into()));
    };
    // P1#1 + fix-wave-2: purpose alone must not decide. Token +
    // current password = owner verify (the seller who just
    // registered keeps their store); token + a different password
    // on an unverified account = claim with full cleanup, `verify`
    // tokens included — a squatter-triggered resend token in the
    // real owner's inbox still cannot bless the squatter, because
    // the owner does not know the squatter's password and any
    // password they choose claims instead. Social-only accounts
    // have no current password to match (dummy verify inside
    // `verify_stored_password`), so they claim — or set a password
    // first from their session, then owner-verify with it.
    let was_verified = email_is_verified(&state.pool, &user_id).await?;
    let owner_proof = match req.new_password.as_deref() {
        Some(pw) => verify_stored_password(pw.to_string(), current_hash).await?,
        None => false,
    };
    let claimed = (purpose == "claim" || !was_verified) && !owner_proof;
    if claimed && req.new_password.is_none() {
        return Err(ApiError::BadRequest(
            "new_password is required: enter your current password to verify, or set a new password to claim this account".into(),
        ));
    }
    // Owner verify keeps the existing hash/session — no rehash.
    let new_hash = match req.new_password.as_deref() {
        Some(pw) if !owner_proof => Some(hash_password_async(pw.to_string()).await?),
        _ => None,
    };
    // Atomic single-use claim of the token first (same pattern as
    // password-reset confirm): only the winning tx mutates.
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let claimed_row = sqlx::query(
        "UPDATE email_verification_tokens SET used_at = datetime('now')          WHERE id = ? AND used_at IS NULL",
    )
    .bind(&token_id)
    .execute(&mut *tx)
    .await?;
    if claimed_row.rows_affected() != 1 {
        record_reset_attempt(ip_str.as_deref(), &email, "email-verify-confirm");
        return Err(ApiError::Unauthorized(BAD_TOKEN.into()));
    }
    // Re-check inside the write tx: if a concurrent Google claim
    // verified the account first, this confirm is a plain verify —
    // never re-revoke the just-claimed owner's credentials. (The
    // new_password requirement above already ran on the pre-tx
    // state; supplying one here still just sets that password.)
    let claimed = claimed && !email_is_verified_conn(&mut tx, &user_id).await?;
    let password_changed = claimed || new_hash.is_some();
    if claimed {
        // Revoke first (this also deletes the just-used token row
        // and every other outstanding token), then set the
        // claimant's password + buyer role and kill old sessions.
        revoke_preclaim_access_conn(&mut tx, &user_id).await?;
        sqlx::query(
            "UPDATE users SET password_hash = ?, role = ?,                     token_version = token_version + 1 WHERE id = ?",
        )
        .bind(new_hash.as_deref().expect("claim requires new_password"))
        .bind(ROLE_BUYER)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
    } else if let Some(hash) = new_hash.as_deref() {
        sqlx::query(
            "UPDATE users SET password_hash = ?, token_version = token_version + 1 WHERE id = ?",
        )
        .bind(hash)
        .bind(&user_id)
        .execute(&mut *tx)
        .await?;
        revoke_outstanding_tokens_conn(&mut tx, &user_id).await?;
    } else {
        // Owner verify (or bare verify once verified): password,
        // roles, store and live sessions stay; outstanding
        // verify/claim/reset tokens die so none can be replayed
        // against the now-verified account.
        revoke_outstanding_tokens_conn(&mut tx, &user_id).await?;
    }
    set_email_verification_conn(
        &mut tx,
        &user_id,
        &email,
        true,
        if claimed {
            "email_claim"
        } else {
            "email_token"
        },
    )
    .await?;
    tx.commit().await?;
    clear_reset_attempts(ip_str.as_deref(), &email, "email-verify-confirm");
    Ok(Json(ApiResponse::new(EmailVerificationConfirmResponse {
        ok: true,
        email_verified: true,
        claimed,
        password_changed,
    })))
}

// ---------------------------------------------------------------------------
// Self-serve account deletion (slice B1, migration 009)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct DeleteAccountRequest {
    /// Current password, required as a confirmation step so a stolen
    /// session token alone cannot wipe the account. May be empty
    /// ONLY for social-only accounts, which have no password
    /// (logical scan 2026-12-14: they could never delete).
    #[serde(default)]
    pub password: String,
    /// Batch A: fresh emailed OTP, required when `password` is
    /// empty (social-only account).
    #[serde(default)]
    pub otp_code: Option<String>,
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
    let guard = reserve_password_action_attempt(ip_str.as_deref(), &auth.user_id)?;
    let row = sqlx::query("SELECT password_hash, role FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let stored: String = row.try_get("password_hash")?;
    let social_only =
        req.password.is_empty() && is_social_only_user(&state.pool, &auth.user_id).await?;
    if social_only {
        // Batch A (agent-01 F4): fresh emailed OTP re-auth.
        if let Err(e) = require_account_otp(&state, &auth.user_id, req.otp_code.as_deref()).await {
            guard.fail();
            return Err(e);
        }
    }
    if !social_only && !verify_stored_password(req.password.clone(), stored).await? {
        guard.fail();
        return Err(ApiError::Unauthorized(
            "current password is incorrect".into(),
        ));
    }
    // Password (or social-only status) proven; release the slot
    // without recording a failure. The guard's Drop does that.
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
    // Last-admin guard (logical scan 2026-12-14): the final admin
    // deleting themselves strands the platform with no admin.
    // Checked inside the write tx so two admins deleting at once
    // cannot both pass. (Demotion guard lives in admin.rs role
    // patch — outside this file; see fix report.)
    let my_role: String = sqlx::query_scalar("SELECT role FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_one(&mut *tx)
        .await?;
    if my_role == ROLE_ADMIN {
        let admins: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin'")
            .fetch_one(&mut *tx)
            .await?;
        if admins <= 1 {
            return Err(ApiError::Conflict(
                "cannot delete the last admin account; promote another admin first".into(),
            ));
        }
    }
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
    // Affiliate rows (logical scan 2026-12-14): affiliates.user_id
    // cascades, but affiliate_kyc.affiliate_id (040) and other
    // affiliates' referred_by_affiliate_id (041) are NO ACTION, so
    // deleting an affiliate with KYC/referrals 500'd on FK 787.
    // Detach referrals pointing at me, drop my KYC row, then my
    // affiliate row (its links/commissions/referrals cascade).
    let affiliate_ids: Vec<String> =
        sqlx::query_scalar("SELECT id FROM affiliates WHERE user_id = ?")
            .bind(&auth.user_id)
            .fetch_all(&mut *tx)
            .await?;
    for affiliate_id in &affiliate_ids {
        sqlx::query(
            "UPDATE affiliates SET referred_by_affiliate_id = NULL \
             WHERE referred_by_affiliate_id = ?",
        )
        .bind(affiliate_id)
        .execute(&mut *tx)
        .await?;
        sqlx::query("DELETE FROM affiliate_kyc WHERE affiliate_id = ?")
            .bind(affiliate_id)
            .execute(&mut *tx)
            .await?;
    }
    sqlx::query("DELETE FROM affiliates WHERE user_id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    sqlx::query("DELETE FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .execute(&mut *tx)
        .await?;
    // Fix-wave-2 (mirrors delete_product's P1 #12 guard): a local
    // file is removed ONLY when zero other LIVE references remain
    // after this account's rows are gone. A shared /uploads/ URL
    // (pre-guard rows, another store's product image/thumbnail)
    // must survive this account's deletion. Counted inside the
    // write tx so no new reference can commit mid-check.
    let mut removable_files: Vec<String> = Vec::new();
    for url in &local_files {
        if !url.starts_with("/uploads/") || removable_files.contains(url) {
            continue;
        }
        let refs: i64 = sqlx::query_scalar(
            "SELECT (SELECT COUNT(*) FROM product_images pi \
                     JOIN products p ON p.id = pi.product_id \
                     WHERE pi.url = ? AND p.deleted = 0) \
                  + (SELECT COUNT(*) FROM products \
                     WHERE image_path = ? AND deleted = 0)",
        )
        .bind(url)
        .bind(url)
        .fetch_one(&mut *tx)
        .await?;
        if refs == 0 {
            removable_files.push(url.clone());
        }
    }
    tx.commit().await?;
    // Loop 14: remove the seller's files from disk now that their rows
    // are gone. Best-effort — a missing file or a failed removal never
    // fails the deletion (see the doc comment above).
    for url in &removable_files {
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
// Social login: Google + Facebook OAuth 2.0 (authorization-code flow)
//
// - `GET /google` / `GET /facebook` — 302 to the provider consent page.
//   When the provider's env credentials are unset: 503
//   `{"error":"social_login_not_configured"}` (no redirect).
// - `GET /google/callback` / `GET /facebook/callback` — verify the
//   stateless signed `state`, exchange the code server-to-server, read
//   the profile email, find-or-create the user by (verified) email and
//   issue the SAME JWT as password login (`issue_token`). The browser is
//   then 302-redirected to the storefront with the token in the URL
//   *fragment* (`#auth_token=<jwt>` — fragments are never sent to
//   servers or written to access logs); failures redirect with
//   `#auth_error=<short_code>` and leak no provider details.
//
// Account linking decision: an existing account is linked/logged in
// only on a VERIFIED email. Google requires `email_verified=true`;
// Facebook asserts no verified email, so it never links by email and
// a Facebook-first account starts email-unverified — the real inbox
// owner can claim it (verified Google / emailed claim token /
// password reset), which revokes the Facebook identity (P1-9).
// New social users get role `buyer` and a hash of a random unknown
// password (`password_hash` is NOT NULL), so password login stays
// impossible until they set one.
//
// Secrets, authorization codes and provider tokens are never logged.
// ---------------------------------------------------------------------------

/// Storefront origin social callbacks redirect back to. Fixed (never
/// request-derived) so the callback can never become an open redirect.
const FRONTEND_ORIGIN: &str = "https://nook.npcautomators.com";
/// Signed-state lifetime: 10 minutes.
const OAUTH_STATE_TTL_SECS: i64 = 600;
/// Audience claim distinguishing state tokens from session JWTs, so a
/// state token can never be replayed as a login token (or vice versa).
const OAUTH_STATE_AUDIENCE: &str = "nook-oauth-state";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OAuthProvider {
    Google,
    Facebook,
}

impl OAuthProvider {
    fn as_str(self) -> &'static str {
        match self {
            OAuthProvider::Google => "google",
            OAuthProvider::Facebook => "facebook",
        }
    }
}

/// Provider credentials from the environment. `None` when either half of
/// the pair is missing/empty — the start endpoint then answers 503.
#[derive(Debug, Clone)]
struct OAuthConfig {
    client_id: String,
    client_secret: String,
    redirect_uri: String,
}

fn oauth_config_from(
    provider: OAuthProvider,
    get: impl Fn(&str) -> Option<String>,
) -> Option<OAuthConfig> {
    let (id_var, secret_var, uri_var, default_uri) = match provider {
        OAuthProvider::Google => (
            "GOOGLE_CLIENT_ID",
            "GOOGLE_CLIENT_SECRET",
            "GOOGLE_REDIRECT_URI",
            "https://nook.npcautomators.com/api/v1/auth/google/callback",
        ),
        OAuthProvider::Facebook => (
            "FACEBOOK_APP_ID",
            "FACEBOOK_APP_SECRET",
            "FACEBOOK_REDIRECT_URI",
            "https://nook.npcautomators.com/api/v1/auth/facebook/callback",
        ),
    };
    let non_empty = |v: Option<String>| v.map(|s| s.trim().to_string()).filter(|s| !s.is_empty());
    Some(OAuthConfig {
        client_id: non_empty(get(id_var))?,
        client_secret: non_empty(get(secret_var))?,
        redirect_uri: non_empty(get(uri_var)).unwrap_or_else(|| default_uri.to_string()),
    })
}

fn oauth_config(provider: OAuthProvider) -> Option<OAuthConfig> {
    oauth_config_from(provider, |k| std::env::var(k).ok())
}

/// Stateless CSRF `state`: an HS256 JWT (HMAC over the payload with the
/// existing JWT secret) carrying provider + random nonce + 10-minute
/// expiry. Scan 2026-12-18 (login CSRF): the nonce is ALSO set as an
/// HttpOnly cookie by the start endpoint and required to match on
/// callback, binding the flow to the browser that started it — a
/// signed state alone could be minted by an attacker and replayed
/// into a victim's browser. The cookie is scoped to the parent
/// domain because portal starts (admin-nook/affiliate-nook) call
/// back on nook.npcautomators.com; SameSite=Lax still sends it on
/// the provider's top-level GET redirect. The Node proxy forwards
/// Set-Cookie on 3xx and Cookie upstream (server.mjs), verified
/// before relying on this.
const OAUTH_NONCE_COOKIE: &str = "nook_oauth_nonce";
#[derive(Debug, Serialize, Deserialize)]
struct OAuthStateClaims {
    provider: String,
    /// Post-login return target: `Some("admin")` or `Some("affiliate")`
    /// only, set when the flow started from that portal's gate so the
    /// token lands on that origin (localStorage is per-origin). Never a
    /// URL — the callback maps it to a fixed origin, no open redirect.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    return_to: Option<String>,
    nonce: String,
    exp: usize,
    iat: usize,
    iss: String,
    aud: String,
}

fn sign_oauth_state(
    provider: OAuthProvider,
    secret: &str,
    now: i64,
    return_to: Option<&str>,
    nonce: &str,
) -> Result<String> {
    let claims = OAuthStateClaims {
        provider: provider.as_str().to_string(),
        return_to: return_to.map(str::to_string),
        nonce: nonce.to_string(),
        exp: (now + OAUTH_STATE_TTL_SECS) as usize,
        iat: now as usize,
        iss: crate::auth::TOKEN_ISSUER.to_string(),
        aud: OAUTH_STATE_AUDIENCE.to_string(),
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(ApiError::from)
}

fn verify_oauth_state(
    provider: OAuthProvider,
    state: &str,
    secret: &str,
    now: i64,
) -> std::result::Result<(Option<String>, String), ()> {
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
    validation.set_issuer(&[crate::auth::TOKEN_ISSUER]);
    validation.set_audience(&[OAUTH_STATE_AUDIENCE]);
    validation.set_required_spec_claims(&["exp", "iss", "aud"]);
    // Expiry is checked manually against the injected `now` so the
    // boundary is unit-testable (jsonwebtoken would use the wall clock
    // plus a default 60 s leeway, silently stretching the 10 minutes).
    validation.validate_exp = false;
    let claims = jsonwebtoken::decode::<OAuthStateClaims>(
        state,
        &jsonwebtoken::DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map_err(|_| ())?
    .claims;
    if claims.provider != provider.as_str() || (claims.exp as i64) <= now {
        return Err(());
    }
    Ok((claims.return_to, claims.nonce))
}

/// The nonce cookie value from a callback request, if present.
fn oauth_nonce_cookie(headers: &HeaderMap) -> Option<String> {
    let raw = headers.get(axum::http::header::COOKIE)?.to_str().ok()?;
    raw.split(';').find_map(|pair| {
        let (name, value) = pair.trim().split_once('=')?;
        (name == OAUTH_NONCE_COOKIE).then(|| value.to_string())
    })
}

/// Constant-time equality for the nonce check (lengths are public:
/// both sides are UUIDs when well-formed).
fn nonce_matches(expected: &str, presented: Option<&str>) -> bool {
    let Some(presented) = presented else {
        return false;
    };
    if expected.len() != presented.len() {
        return false;
    }
    expected
        .bytes()
        .zip(presented.bytes())
        .fold(0u8, |acc, (a, b)| acc | (a ^ b))
        == 0
}

/// Fixed post-login origin for a verified state's return target.
fn oauth_return_origin(return_to: Option<&str>) -> &'static str {
    match return_to {
        Some("admin") => "https://admin-nook.npcautomators.com",
        Some("affiliate") => "https://affiliate-nook.npcautomators.com",
        Some("seller") => "https://seller-nook.npcautomators.com",
        _ => FRONTEND_ORIGIN,
    }
}

/// Minimal RFC 3986 percent-encoding for query values.
fn percent_encode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for b in value.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

fn redirect_302(location: String) -> axum::response::Response {
    axum::response::Response::builder()
        .status(StatusCode::FOUND)
        .header(axum::http::header::LOCATION, location)
        .body(axum::body::Body::empty())
        .expect("static redirect response")
}

fn auth_error_redirect(code: &str) -> axum::response::Response {
    // Code only, never provider details/tokens/emails. Added
    // 2026-12-13: a Google return failed with no log line at all,
    // so the failing stage could not be identified.
    eprintln!("oauth_callback auth_error code={code}");
    redirect_302(format!("{FRONTEND_ORIGIN}/#auth_error={code}"))
}

/// Provider consent URL for the start endpoints.
fn oauth_authorize_url(provider: OAuthProvider, cfg: &OAuthConfig, state: &str) -> String {
    match provider {
        // prompt=select_account: always show the Google account
        // chooser so a browser signed into someone else's Gmail
        // never silently logs that account in (2026-12-14: admin
        // OTP went to the browser's existing account, not the
        // admin trying to sign in). Portal logins stay separate.
        OAuthProvider::Google => format!(
            "https://accounts.google.com/o/oauth2/v2/auth?client_id={}&redirect_uri={}\
             &response_type=code&scope={}&state={}&prompt=select_account",
            percent_encode(&cfg.client_id),
            percent_encode(&cfg.redirect_uri),
            percent_encode("openid email profile"),
            percent_encode(state),
        ),
        OAuthProvider::Facebook => format!(
            "https://www.facebook.com/v21.0/dialog/oauth?client_id={}&redirect_uri={}\
             &response_type=code&scope={}&state={}",
            percent_encode(&cfg.client_id),
            percent_encode(&cfg.redirect_uri),
            percent_encode("email,public_profile"),
            percent_encode(state),
        ),
    }
}

/// Start-endpoint logic, factored out of the handlers for unit tests:
/// unconfigured provider → 503 JSON; configured → 302 to the provider.
fn oauth_start_response(
    provider: OAuthProvider,
    cfg: Option<OAuthConfig>,
    secret: &str,
    now: i64,
    return_to: Option<&str>,
) -> axum::response::Response {
    let Some(cfg) = cfg else {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(serde_json::json!({"error": "social_login_not_configured"})),
        )
            .into_response();
    };
    let nonce = Uuid::new_v4().to_string();
    match sign_oauth_state(provider, secret, now, return_to, &nonce) {
        Ok(state) => axum::response::Response::builder()
            .status(StatusCode::FOUND)
            .header(
                axum::http::header::LOCATION,
                oauth_authorize_url(provider, &cfg, &state),
            )
            .header(
                axum::http::header::SET_COOKIE,
                format!(
                    "{OAUTH_NONCE_COOKIE}={nonce}; Domain=.npcautomators.com; \
                     Path=/api/v1/auth; Max-Age={OAUTH_STATE_TTL_SECS}; \
                     HttpOnly; Secure; SameSite=Lax"
                ),
            )
            .body(axum::body::Body::empty())
            .expect("static redirect response"),
        Err(_) => auth_error_redirect("server_error"),
    }
}

#[derive(Debug, Deserialize)]
pub struct OAuthStartQuery {
    pub next: Option<String>,
}

pub async fn google_start(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<OAuthStartQuery>,
) -> axum::response::Response {
    // Only fixed return targets are honoured; anything else is
    // ignored (never reflected into a redirect).
    let return_to = match query.next.as_deref() {
        Some("admin") => Some("admin"),
        Some("affiliate") => Some("affiliate"),
        Some("seller") => Some("seller"),
        _ => None,
    };
    oauth_start_response(
        OAuthProvider::Google,
        oauth_config(OAuthProvider::Google),
        &state.jwt_secret,
        chrono::Utc::now().timestamp(),
        return_to,
    )
}

pub async fn facebook_start(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<OAuthStartQuery>,
) -> axum::response::Response {
    let return_to = match query.next.as_deref() {
        Some("affiliate") => Some("affiliate"),
        Some("seller") => Some("seller"),
        _ => None,
    };
    oauth_start_response(
        OAuthProvider::Facebook,
        oauth_config(OAuthProvider::Facebook),
        &state.jwt_secret,
        chrono::Utc::now().timestamp(),
        return_to,
    )
}

#[derive(Debug, Deserialize)]
pub struct OAuthCallbackQuery {
    pub code: Option<String>,
    pub state: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Deserialize)]
struct OAuthTokenResponse {
    access_token: String,
}

#[derive(Debug, Deserialize)]
struct GoogleUserInfo {
    /// Stable Google account id ("subject") — stored in
    /// user_identities so the same Google account always maps to the
    /// same Nook account even if its email changes later.
    sub: Option<String>,
    email: Option<String>,
    /// Google returns a JSON boolean here.
    email_verified: Option<bool>,
    name: Option<String>,
    picture: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FacebookPicture {
    data: Option<FacebookPictureData>,
}

#[derive(Debug, Deserialize)]
struct FacebookPictureData {
    url: Option<String>,
}

#[derive(Debug, Deserialize)]
struct FacebookProfile {
    /// Stable Facebook account id — see GoogleUserInfo::sub.
    id: Option<String>,
    name: Option<String>,
    email: Option<String>,
    picture: Option<FacebookPicture>,
}

/// Normalised social profile: what account creation/linking needs.
struct SocialProfile {
    email: String,
    /// Provider asserted the email is verified. Google: only set when
    /// `email_verified == true` (unverified is rejected earlier).
    /// Facebook: always false — no verified-email assertion, so it can
    /// never satisfy the admin allowlist.
    email_verified: bool,
    name: Option<String>,
    provider_user_id: Option<String>,
    avatar_url: Option<String>,
}

/// Safe reqwest error category for server logs: kind + HTTP status
/// only. NEVER the error Display (it embeds the request URL, whose
/// query string carries the client secret on the Facebook exchange)
/// and never provider bodies, codes, tokens or emails.
fn reqwest_error_category(err: &reqwest::Error) -> String {
    let kind = if err.is_connect() {
        "connect"
    } else if err.is_timeout() {
        "timeout"
    } else if err.is_decode() {
        "decode"
    } else if err.is_request() {
        "request"
    } else {
        "other"
    };
    match err.status() {
        Some(status) => format!("{kind}/{}", status.as_u16()),
        None => kind.to_string(),
    }
}

/// HTTP client for provider calls. Root cause of the 2026-12-10
/// Google-login failure: this VM's only egress is a TLS-intercepting
/// proxy (direct egress is blocked) whose CA lives in the bundle
/// named by SSL_CERT_FILE. reqwest's bundled webpki roots do not
/// trust that CA, so every token exchange died with
/// "invalid peer certificate: UnknownIssuer" before any user row
/// could be created. Loading the env CA bundle (when present) as
/// ADDITIONAL roots fixes it here and is a no-op elsewhere.
fn social_http_client() -> std::result::Result<reqwest::Client, &'static str> {
    let mut builder = reqwest::Client::builder().timeout(Duration::from_secs(10));
    if let Ok(path) = std::env::var("SSL_CERT_FILE") {
        if let Ok(pem) = std::fs::read(&path) {
            if let Ok(certs) = reqwest::Certificate::from_pem_bundle(&pem) {
                for cert in certs {
                    builder = builder.add_root_certificate(cert);
                }
            }
        }
    }
    builder.build().map_err(|_| "server_error")
}

/// The Google accounts allowed to become admin, from
/// `ADMIN_GOOGLE_EMAIL` (set in .live-env, loaded by the watchdog
/// on every backend start): a comma-separated list, e.g.
/// `a@gmail.com,b@gmail.com` (a single address still works).
/// Unset/empty/any invalid entry = nobody is granted admin via
/// social login (fail closed). This is the ONLY social path to
/// admin: password registration/login and Facebook can never
/// grant it.
fn parse_admin_allowlist(raw: Option<&str>) -> Vec<String> {
    // Single implementation in crate::auth so the extractor's
    // per-request eligibility re-check (Batch A) can never drift
    // from the login path.
    crate::auth::parse_admin_allowlist(raw)
}

pub(crate) fn admin_google_emails() -> Vec<String> {
    parse_admin_allowlist(std::env::var("ADMIN_GOOGLE_EMAIL").ok().as_deref())
}

fn is_admin_allowlisted(
    provider: OAuthProvider,
    profile: &SocialProfile,
    allowlist: &[String],
) -> bool {
    provider == OAuthProvider::Google
        && profile.email_verified
        && allowlist
            .iter()
            .any(|allowed| allowed == &normalize_email(&profile.email))
}

/// Effective admin eligibility for a social login (P1-11): only a
/// verified Google email can be admin; a `revoked` override (role-
/// patch demotion) beats the env allowlist forever, a `granted`
/// override (role-patch promotion) admits a non-allowlisted admin.
/// Overrides are checked for both the profile email and the stored
/// account email (they can differ after a provider email change);
/// revoked on either wins.
async fn effective_admin_eligible_conn(
    conn: &mut sqlx::SqliteConnection,
    provider: OAuthProvider,
    profile: &SocialProfile,
    admin_allowlist: &[String],
    account_email: &str,
) -> Result<bool> {
    if provider != OAuthProvider::Google || !profile.email_verified {
        return Ok(false);
    }
    let profile_email = normalize_email(&profile.email);
    let mut granted = false;
    for email in [&profile_email, &normalize_email(account_email)] {
        match admin_override_state_conn(conn, email).await?.as_deref() {
            Some("revoked") => return Ok(false),
            Some("granted") => granted = true,
            _ => {}
        }
    }
    if granted {
        return Ok(true);
    }
    Ok(admin_eligible(
        is_admin_allowlisted(provider, profile, admin_allowlist),
        None,
    ))
}

/// Strip admin from an account whose verified Google login is no
/// longer eligible (demoted via role patch, or removed from the
/// allowlist with no granted override): primary role back to
/// buyer, `user_roles` admin row deleted, sessions revoked. This
/// is what makes demotion durable — the allowlist can never
/// resurrect it because the revoked override is checked first.
async fn strip_admin_role(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
) -> Result<User> {
    sqlx::query("UPDATE users SET role = ?, token_version = token_version + 1 WHERE id = ?")
        .bind(ROLE_BUYER)
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("DELETE FROM user_roles WHERE user_id = ? AND role = 'admin'")
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, 'buyer')")
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    Ok(sqlx::query_as::<_, User>(
        "SELECT id, email, name, phone, role, created_at, token_version \
         FROM users WHERE id = ?",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?)
}

/// Find-or-create the Nook account for a social profile, atomically:
/// the user row (when new) and its user_identities row land in ONE
/// transaction, so a failure can never leave a half-created account.
///
/// Resolution order (never duplicates, never merges on an
/// unverified email):
///   1. Known (provider, provider_user_id) identity -> that user,
///      even if the provider email changed since linking.
///   2. Existing account with the same VERIFIED email -> link the
///      identity to it and log it in. If that account's email was
///      never verified, this is a CLAIM (P1-9): pre-claim
///      identities (Facebook squat), password, portal roles and
///      sessions are revoked before the verified identity links,
///      so the squatter keeps no access.
///   3. Otherwise create a fresh `buyer` (random unknown password
///      hash; `password_hash` is NOT NULL) + identity. A Facebook-
///      first account is email-UNVERIFIED (P1-15 gate applies);
///      it does not claim/squat the email against the real owner,
///      who can claim it via verified Google or an emailed claim
///      token / password reset.
///
/// Admin (P1-11): granted only when effectively eligible
/// (allowlisted or role-patch-granted, never revoked); an admin
/// account that is no longer eligible is stripped on verified
/// Google login instead of being silently re-granted.
async fn find_or_create_social_user(
    state: &AppState,
    provider: OAuthProvider,
    profile: &SocialProfile,
    admin_allowlist: &[String],
) -> Result<User> {
    let email = normalize_email(&profile.email);
    let provider_name = provider.as_str();
    ensure_auth_security_schema(&state.pool).await?;
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;

    // 1. Known identity wins.
    let mut resolved: Option<User> = None;
    if let Some(provider_user_id) = profile.provider_user_id.as_deref() {
        let linked: Option<String> = sqlx::query_scalar(
            "SELECT user_id FROM user_identities \
             WHERE provider = ? AND provider_user_id = ?",
        )
        .bind(provider_name)
        .bind(provider_user_id)
        .fetch_optional(&mut *tx)
        .await?;
        if let Some(user_id) = linked {
            resolved = Some(
                sqlx::query_as::<_, User>(
                    "SELECT id, email, name, phone, role, created_at, token_version \
                     FROM users WHERE id = ?",
                )
                .bind(&user_id)
                .fetch_one(&mut *tx)
                .await?,
            );
        }
    }

    // 2. Existing account by email.
    let mut is_new = false;
    if resolved.is_none() {
        let existing: Option<User> = sqlx::query_as::<_, User>(
            "SELECT id, email, name, phone, role, created_at, token_version \
             FROM users WHERE email = ?",
        )
        .bind(&email)
        .fetch_optional(&mut *tx)
        .await?;
        match existing {
            Some(user) => {
                // Never link/login an existing account on an
                // UNVERIFIED provider email (Facebook asserts
                // none) — whoever controls a Facebook account
                // claiming that email would take over the Nook
                // account. Known-identity logins above are
                // unaffected (that identity was linked when it
                // was created/verified).
                if !profile.email_verified {
                    return Err(ApiError::Conflict(
                        "an account with this email already exists; sign in with your password or Google instead"
                            .into(),
                    ));
                }
                resolved = Some(user);
            }
            None => {
                // 3. Fresh buyer account.
                is_new = true;
                let display_name = profile
                    .name
                    .as_deref()
                    .map(str::trim)
                    .filter(|n| !n.is_empty())
                    .map(str::to_string)
                    .unwrap_or_else(|| {
                        email
                            .split('@')
                            .next()
                            .filter(|p| !p.is_empty())
                            .unwrap_or("Nook User")
                            .to_string()
                    });
                // 256-bit random password nobody knows; only its
                // Argon2id hash is stored, marker-prefixed so
                // set-password/delete know no real password exists
                // yet (see SOCIAL_ONLY_HASH_PREFIX).
                let password_hash = format!(
                    "{SOCIAL_ONLY_HASH_PREFIX}{}",
                    hash_password_async(generate_reset_token()).await?
                );
                let id = Uuid::new_v4().to_string();
                sqlx::query(
                    "INSERT INTO users (id, email, password_hash, name, phone, role, avatar_url) \
                     VALUES (?, ?, ?, ?, NULL, ?, ?)",
                )
                .bind(&id)
                .bind(&email)
                .bind(&password_hash)
                .bind(&display_name)
                .bind(ROLE_BUYER)
                .bind(&profile.avatar_url)
                .execute(&mut *tx)
                .await?;
                // Verification state at creation: Google-verified
                // email is verified; Facebook (unverified) is not
                // and stays gated until the owner proves the inbox.
                set_email_verification_conn(
                    &mut tx,
                    &id,
                    &email,
                    profile.email_verified,
                    if profile.email_verified {
                        "google"
                    } else if provider == OAuthProvider::Facebook {
                        "facebook_unverified"
                    } else {
                        "social_unverified"
                    },
                )
                .await?;
                resolved = Some(
                    sqlx::query_as::<_, User>(
                        "SELECT id, email, name, phone, role, created_at, token_version \
                         FROM users WHERE id = ?",
                    )
                    .bind(&id)
                    .fetch_one(&mut *tx)
                    .await?,
                );
            }
        }
    }
    let user = resolved.expect("resolved above");

    // Claim / verification bookkeeping. Only a verified provider
    // email that MATCHES the stored account email proves ownership
    // of that inbox.
    let email_matches = normalize_email(&user.email) == email;
    if profile.email_verified && email_matches && !is_new {
        if email_is_verified_conn(&mut tx, &user.id).await? {
            // Already verified (incl. grandfathered): ordinary
            // link/login, credentials untouched. Record the method
            // only if no row exists yet — set_* never downgrades.
            set_email_verification_conn(&mut tx, &user.id, &email, true, "google").await?;
        } else {
            // CLAIM of an unverified account (P1-9): revoke every
            // pre-claim credential before linking the verified
            // identity below — Facebook identity, squatter
            // password, portal roles, live sessions.
            revoke_preclaim_access_conn(&mut tx, &user.id).await?;
            let password_hash = format!(
                "{SOCIAL_ONLY_HASH_PREFIX}{}",
                hash_password_async(generate_reset_token()).await?
            );
            sqlx::query(
                "UPDATE users SET password_hash = ?, role = ?, \
                        token_version = token_version + 1 WHERE id = ?",
            )
            .bind(&password_hash)
            .bind(ROLE_BUYER)
            .bind(&user.id)
            .execute(&mut *tx)
            .await?;
            set_email_verification_conn(&mut tx, &user.id, &email, true, "google_claim").await?;
        }
    }

    // Record the identity (idempotent for repeat logins; after a
    // claim this re-links only the verified identity). The
    // UNIQUE(provider, provider_user_id) / UNIQUE(user_id, provider)
    // constraints are the backstop against races and cross-account
    // linking; a violation rolls the whole transaction back.
    if let Some(provider_user_id) = profile.provider_user_id.as_deref() {
        sqlx::query(
            "INSERT INTO user_identities (id, user_id, provider, provider_user_id, email) \
             VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(user_id, provider) DO NOTHING",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&user.id)
        .bind(provider_name)
        .bind(provider_user_id)
        .bind(&email)
        .execute(&mut *tx)
        .await?;
        // Backfill avatar only when the account has none yet.
        if let Some(avatar) = profile.avatar_url.as_deref() {
            sqlx::query(
                "UPDATE users SET avatar_url = ? \
                 WHERE id = ? AND (avatar_url IS NULL OR avatar_url = '')",
            )
            .bind(avatar)
            .bind(&user.id)
            .execute(&mut *tx)
            .await?;
        }
    }

    // Admin grant/strip (P1-11 single source of truth).
    let eligible =
        effective_admin_eligible_conn(&mut tx, provider, profile, admin_allowlist, &user.email)
            .await?;
    let current = sqlx::query_as::<_, User>(
        "SELECT id, email, name, phone, role, created_at, token_version \
         FROM users WHERE id = ?",
    )
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    let user = if eligible {
        grant_admin_role(&mut tx, &user.id).await?
    } else if current.role == ROLE_ADMIN
        && provider == OAuthProvider::Google
        && profile.email_verified
    {
        // Demoted / no longer eligible: strip, never resurrect.
        strip_admin_role(&mut tx, &user.id).await?
    } else {
        current
    };
    tx.commit().await?;
    Ok(user)
}

/// Promote a user to admin inside the caller's transaction: primary
/// role becomes `admin` (JWT + /auth/me account_type), and user_roles
/// gains both `admin` and `buyer` (buyer portal access is kept).
/// Idempotent; returns the re-read user.
async fn grant_admin_role(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    user_id: &str,
) -> Result<User> {
    sqlx::query("UPDATE users SET role = ? WHERE id = ?")
        .bind(ROLE_ADMIN)
        .bind(user_id)
        .execute(&mut **tx)
        .await?;
    for role in [ROLE_ADMIN, ROLE_BUYER] {
        sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, ?)")
            .bind(user_id)
            .bind(role)
            .execute(&mut **tx)
            .await?;
    }
    Ok(sqlx::query_as::<_, User>(
        "SELECT id, email, name, phone, role, created_at, token_version \
         FROM users WHERE id = ?",
    )
    .bind(user_id)
    .fetch_one(&mut **tx)
    .await?)
}

/// Exchange the code and fetch the social profile from the provider.
/// Returns a short public error code on any failure; provider response
/// bodies (which may echo request details) are never logged or
/// surfaced. Failures ARE logged server-side with provider + public
/// code + reqwest error category/status only (see
/// `reqwest_error_category`) so the next failure is diagnosable.
async fn fetch_social_profile(
    provider: OAuthProvider,
    cfg: &OAuthConfig,
    code: &str,
) -> std::result::Result<SocialProfile, &'static str> {
    let client = social_http_client()?;
    let log_err = |stage: &str, public: &'static str, err: &reqwest::Error| {
        eprintln!(
            "oauth_fetch provider={} stage={} error={} category={}",
            provider.as_str(),
            stage,
            public,
            reqwest_error_category(err)
        );
        public
    };
    match provider {
        OAuthProvider::Google => {
            let token: OAuthTokenResponse = client
                .post("https://oauth2.googleapis.com/token")
                .form(&[
                    ("code", code),
                    ("client_id", cfg.client_id.as_str()),
                    ("client_secret", cfg.client_secret.as_str()),
                    ("redirect_uri", cfg.redirect_uri.as_str()),
                    ("grant_type", "authorization_code"),
                ])
                .send()
                .await
                .map_err(|e| log_err("token", "token_exchange_failed", &e))?
                .error_for_status()
                .map_err(|e| log_err("token", "token_exchange_failed", &e))?
                .json()
                .await
                .map_err(|e| log_err("token", "token_exchange_failed", &e))?;
            let info: GoogleUserInfo = client
                .get("https://openidconnect.googleapis.com/v1/userinfo")
                .bearer_auth(&token.access_token)
                .send()
                .await
                .map_err(|e| log_err("profile", "profile_fetch_failed", &e))?
                .error_for_status()
                .map_err(|e| log_err("profile", "profile_fetch_failed", &e))?
                .json()
                .await
                .map_err(|e| log_err("profile", "profile_fetch_failed", &e))?;
            let email = info
                .email
                .map(|e| e.trim().to_string())
                .filter(|e| is_valid_email(e))
                .ok_or("email_missing")?;
            if info.email_verified != Some(true) {
                return Err("email_unverified");
            }
            Ok(SocialProfile {
                email,
                email_verified: true,
                name: info.name,
                provider_user_id: info.sub,
                avatar_url: info.picture,
            })
        }
        OAuthProvider::Facebook => {
            let token: OAuthTokenResponse = client
                .get("https://graph.facebook.com/v21.0/oauth/access_token")
                .query(&[
                    ("client_id", cfg.client_id.as_str()),
                    ("client_secret", cfg.client_secret.as_str()),
                    ("redirect_uri", cfg.redirect_uri.as_str()),
                    ("code", code),
                ])
                .send()
                .await
                .map_err(|e| log_err("token", "token_exchange_failed", &e))?
                .error_for_status()
                .map_err(|e| log_err("token", "token_exchange_failed", &e))?
                .json()
                .await
                .map_err(|e| log_err("token", "token_exchange_failed", &e))?;
            let profile: FacebookProfile = client
                .get("https://graph.facebook.com/me")
                .query(&[("fields", "id,name,email,picture")])
                .bearer_auth(&token.access_token)
                .send()
                .await
                .map_err(|e| log_err("profile", "profile_fetch_failed", &e))?
                .error_for_status()
                .map_err(|e| log_err("profile", "profile_fetch_failed", &e))?
                .json()
                .await
                .map_err(|e| log_err("profile", "profile_fetch_failed", &e))?;
            let email = profile
                .email
                .map(|e| e.trim().to_string())
                .filter(|e| is_valid_email(e))
                .ok_or("email_missing")?;
            Ok(SocialProfile {
                email,
                email_verified: false,
                name: profile.name,
                provider_user_id: profile.id,
                avatar_url: profile.picture.and_then(|p| p.data).and_then(|d| d.url),
            })
        }
    }
}

async fn oauth_callback(
    provider: OAuthProvider,
    state: AppState,
    query: OAuthCallbackQuery,
    headers: HeaderMap,
) -> axum::response::Response {
    if query.error.is_some() {
        // User declined consent (or provider-side error): no details.
        eprintln!(
            "oauth_callback provider={} error=access_denied",
            provider.as_str()
        );
        return auth_error_redirect("access_denied");
    }
    let Some(cfg) = oauth_config(provider) else {
        return auth_error_redirect("not_configured");
    };
    let (Some(code), Some(state_token)) = (query.code.as_deref(), query.state.as_deref()) else {
        return auth_error_redirect("invalid_request");
    };
    let (return_to, nonce) = match verify_oauth_state(
        provider,
        state_token,
        &state.jwt_secret,
        chrono::Utc::now().timestamp(),
    ) {
        Ok(pair) => pair,
        Err(()) => return auth_error_redirect("invalid_state"),
    };
    // Browser binding (login CSRF): the callback must present the
    // nonce cookie the start endpoint set in THIS browser.
    if !nonce_matches(&nonce, oauth_nonce_cookie(&headers).as_deref()) {
        return auth_error_redirect("invalid_state");
    }
    let origin = oauth_return_origin(return_to.as_deref());
    let profile = match fetch_social_profile(provider, &cfg, code).await {
        Ok(profile) => profile,
        Err(code) => {
            eprintln!(
                "oauth_callback provider={} error={}",
                provider.as_str(),
                code
            );
            eprintln!("oauth_callback auth_error code={code}");
            return redirect_302(format!("{origin}/#auth_error={code}"));
        }
    };
    let allowlist = admin_google_emails();
    let user = match find_or_create_social_user(&state, provider, &profile, &allowlist).await {
        Ok(user) => user,
        Err(ApiError::Conflict(_)) => {
            // Unverified provider email matching an existing account.
            return redirect_302(format!("{origin}/#auth_error=email_already_registered"));
        }
        Err(_) => {
            eprintln!(
                "oauth_callback provider={} error=server_error stage=find_or_create",
                provider.as_str()
            );
            return auth_error_redirect("server_error");
        }
    };
    // Admin suspension (migration 039): no token (and no OTP
    // challenge) is issued to a suspended account via OAuth either.
    // NOTE: query the boolean, not the nullable column — the
    // Option<String> scalar pattern decoded NULL as Some("")
    // here (verified live 2026-12-13), which suspended every
    // Google/Facebook login for non-admins.
    let suspended: i64 =
        sqlx::query_scalar("SELECT suspended_at IS NOT NULL FROM users WHERE id = ?")
            .bind(&user.id)
            .fetch_optional(&state.pool)
            .await
            .ok()
            .flatten()
            .unwrap_or(0);
    if suspended == 1 && user.role != ROLE_ADMIN {
        eprintln!("oauth_callback auth_error code=account_suspended");
        return redirect_302(format!("{origin}/#auth_error=account_suspended"));
    }
    // Admin OTP second factor, FAIL-CLOSED (P1-11): ANY admin-role
    // login is challenged — allowlisted or role-patch-promoted —
    // regardless of origin, so a storefront login cannot skip it.
    // If the mailer is not configured, or the provider is not a
    // verified Google email (Facebook), admin sign-in is refused
    // outright: no full token is ever minted without OTP.
    let is_admin_login = user.role == ROLE_ADMIN;
    let is_verified_google = provider == OAuthProvider::Google && profile.email_verified;
    let otp_cfg = admin_otp_config();
    if admin_login_step(is_admin_login, is_verified_google, otp_cfg.is_some())
        == AdminLoginStep::Deny
    {
        let code = if is_verified_google {
            "otp_not_configured"
        } else {
            "admin_login_requires_google"
        };
        eprintln!("oauth_callback auth_error code={code}");
        return redirect_302(format!(
            "https://admin-nook.npcautomators.com/#auth_error={code}"
        ));
    }
    if admin_login_step(is_admin_login, is_verified_google, otp_cfg.is_some())
        == AdminLoginStep::OtpChallenge
    {
        let cfg = otp_cfg.expect("checked by admin_login_step");
        let mailer = SmtpOtpMailer::new(cfg);
        let now = chrono::Utc::now().timestamp();
        // Code goes to this admin's OWN verified Google email.
        // A cooldown refusal means a code was issued <60s ago and
        // is still live (issue checks run before invalidation):
        // proceed to the pending challenge so the admin can enter
        // that code instead of dead-ending. Every other failure
        // (mailer down, cumulative lockout, issue cap) stays
        // fail-closed with no pending token.
        match issue_admin_otp(&state, &mailer, &user.id, &profile.email, now).await {
            Ok(()) => {}
            Err(ApiError::TooManyRequests(msg, _)) if msg == "otp resend cooldown" => {}
            Err(_) => {
                return redirect_302(
                    "https://admin-nook.npcautomators.com/#auth_error=otp_send_failed".to_string(),
                );
            }
        }
        return match sign_admin_otp_pending(&state, &user, now) {
            Ok(pending) => redirect_302(format!(
                "https://admin-nook.npcautomators.com/#admin_otp_pending={pending}"
            )),
            Err(_) => auth_error_redirect("server_error"),
        };
    }
    match issue_token(&state, &user) {
        // Fragment, not query: never sent to servers / access logs. The
        // frontend stores it under the same localStorage key as password
        // login (`nook-token`) and strips the fragment from the URL.
        Ok(token) => redirect_302(format!("{origin}/#auth_token={token}")),
        Err(_) => auth_error_redirect("server_error"),
    }
}

pub async fn google_callback(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<OAuthCallbackQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    oauth_callback(OAuthProvider::Google, state, query, headers).await
}

pub async fn facebook_callback(
    State(state): State<AppState>,
    axum::extract::Query(query): axum::extract::Query<OAuthCallbackQuery>,
    headers: HeaderMap,
) -> axum::response::Response {
    oauth_callback(OAuthProvider::Facebook, state, query, headers).await
}

// ---------------------------------------------------------------------------
// Admin login OTP second factor (2026-12-11, owner order)
//
// Only allowlisted admin Google logins are challenged, and the
// code goes ONLY to that admin's own verified Google email
// (see crate::admin_otp for gating). The pending token below has a
// different JWT audience + scope, so it is rejected by decode_token
// and therefore by every bearer-authenticated API.
// ---------------------------------------------------------------------------

#[derive(Debug, Serialize, Deserialize)]
struct AdminOtpPendingClaims {
    sub: String,
    email: String,
    scope: String,
    exp: usize,
    iat: usize,
    iss: String,
    aud: String,
    jti: String,
    ver: i64,
}

fn sign_admin_otp_pending(state: &AppState, user: &User, now: i64) -> Result<String> {
    let claims = AdminOtpPendingClaims {
        sub: user.id.clone(),
        email: user.email.clone(),
        scope: ADMIN_OTP_PENDING_SCOPE.to_string(),
        exp: (now + OTP_PENDING_TTL_SECS) as usize,
        iat: now as usize,
        iss: crate::auth::TOKEN_ISSUER.to_string(),
        aud: ADMIN_OTP_PENDING_AUDIENCE.to_string(),
        jti: Uuid::new_v4().to_string(),
        ver: user.token_version,
    };
    jsonwebtoken::encode(
        &jsonwebtoken::Header::default(),
        &claims,
        &jsonwebtoken::EncodingKey::from_secret(state.jwt_secret.as_bytes()),
    )
    .map_err(ApiError::from)
}

fn verify_admin_otp_pending(
    state: &AppState,
    token: &str,
    now: i64,
) -> Result<AdminOtpPendingClaims> {
    let mut validation = jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256);
    validation.set_issuer(&[crate::auth::TOKEN_ISSUER]);
    validation.set_audience(&[ADMIN_OTP_PENDING_AUDIENCE]);
    validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    validation.validate_exp = false; // manual, like the OAuth state
    let claims = jsonwebtoken::decode::<AdminOtpPendingClaims>(
        token,
        &jsonwebtoken::DecodingKey::from_secret(state.jwt_secret.as_bytes()),
        &validation,
    )
    .map_err(|_| ApiError::Unauthorized("invalid otp session".into()))?
    .claims;
    if claims.scope != ADMIN_OTP_PENDING_SCOPE || (claims.exp as i64) <= now {
        return Err(ApiError::Unauthorized("otp session expired".into()));
    }
    Ok(claims)
}

/// 6-digit code from the OS CSPRNG. Modulo bias over 2^32 is
/// negligible for a 5-attempt / 5-minute code.
fn generate_otp_code() -> String {
    let mut bytes = [0u8; 4];
    OsRng.fill_bytes(&mut bytes);
    format!("{:06}", u32::from_le_bytes(bytes) % 1_000_000)
}

/// Cumulative OTP lockout (scan 2026-12-18): wrong-code attempts
/// are summed across ALL codes issued in a rolling hour, so a
/// fresh Google login no longer resets the guessing budget.
/// 15 failures/hour = three fully burned codes; guessing a
/// 6-digit code at that rate is negligible, and a legitimate
/// admin who mistypes is locked for at most the window remainder.
const OTP_CUMULATIVE_MAX_FAILURES: i64 = 15;
const OTP_CUMULATIVE_WINDOW_SECS: i64 = 3600;
/// Codes issued per user per rolling hour (fresh logins + resends):
/// bounds mail-quota burn from repeated Google logins.
const OTP_MAX_ISSUES_PER_WINDOW: i64 = 20;

async fn otp_cumulative_failures_conn(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    now: i64,
) -> Result<i64> {
    let failures: i64 = sqlx::query_scalar(
        "SELECT COALESCE(SUM(failed_attempts), 0) FROM admin_login_otps \
         WHERE user_id = ? AND created_at > ?",
    )
    .bind(user_id)
    .bind(now - OTP_CUMULATIVE_WINDOW_SECS)
    .fetch_one(&mut *conn)
    .await?;
    Ok(failures)
}

/// Issue a fresh code for `user_id` and email it to `recipient`
/// — always the logging-in admin's own verified email, derived
/// server-side (verified Google profile at login, pending-token
/// user on resend), never request input. Previous unconsumed
/// codes are invalidated
/// first. If sending fails the new code is invalidated too — a
/// code nobody received must never be verifiable. The code value
/// is never logged or returned.
async fn issue_admin_otp(
    state: &AppState,
    mailer: &dyn OtpMailer,
    user_id: &str,
    recipient: &str,
    now: i64,
) -> Result<()> {
    issue_admin_otp_inner(state, mailer, user_id, recipient, now, true).await
}

/// `enforce_cooldown`: the cooldown/cumulative checks and the new
/// row land in ONE BEGIN IMMEDIATE transaction, so concurrent
/// issues cannot both pass the checks and spam codes (logical scan
/// 2026-12-14 resend race). Enforced on EVERY issue since the
/// 2026-12-18 scan — a fresh Google login previously bypassed the
/// cooldown, reset the attempt budget, and burned a mail send.
async fn issue_admin_otp_inner(
    state: &AppState,
    mailer: &dyn OtpMailer,
    user_id: &str,
    recipient: &str,
    now: i64,
    enforce_cooldown: bool,
) -> Result<()> {
    let recipient = normalize_email(recipient);
    if !is_valid_email(&recipient) {
        return Err(ApiError::Internal("otp email could not be sent".into()));
    }
    let code = generate_otp_code();
    let code_hash = hash_password_async(code.clone()).await?;
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    if enforce_cooldown {
        // Cumulative lockout + hourly issue cap, checked before the
        // previous code is invalidated so a refused issue leaves
        // the live code untouched.
        if otp_cumulative_failures_conn(&mut tx, user_id, now).await? >= OTP_CUMULATIVE_MAX_FAILURES
        {
            return Err(ApiError::TooManyRequests(
                "otp locked after too many failed attempts".into(),
                OTP_CUMULATIVE_WINDOW_SECS as u64,
            ));
        }
        let issued_in_window: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_login_otps \
             WHERE user_id = ? AND created_at > ?",
        )
        .bind(user_id)
        .bind(now - OTP_CUMULATIVE_WINDOW_SECS)
        .fetch_one(&mut *tx)
        .await?;
        if issued_in_window >= OTP_MAX_ISSUES_PER_WINDOW {
            return Err(ApiError::TooManyRequests(
                "otp issue limit reached".into(),
                OTP_CUMULATIVE_WINDOW_SECS as u64,
            ));
        }
        let last_created: Option<i64> =
            sqlx::query_scalar("SELECT MAX(created_at) FROM admin_login_otps WHERE user_id = ?")
                .bind(user_id)
                .fetch_one(&mut *tx)
                .await?;
        if let Some(last) = last_created {
            let wait = OTP_RESEND_COOLDOWN_SECS - (now - last);
            if wait > 0 {
                return Err(ApiError::TooManyRequests(
                    "otp resend cooldown".into(),
                    wait as u64,
                ));
            }
        }
    }
    sqlx::query(
        "UPDATE admin_login_otps SET consumed_at = ? \
         WHERE user_id = ? AND consumed_at IS NULL",
    )
    .bind(now)
    .bind(user_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO admin_login_otps \
         (id, user_id, code_hash, attempts, expires_at, consumed_at, created_at) \
         VALUES (?, ?, ?, 0, ?, NULL, ?)",
    )
    .bind(&id)
    .bind(user_id)
    .bind(&code_hash)
    .bind(now + OTP_TTL_SECS)
    .bind(now)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    // Batch A mail budget: admin may use the full 100/day
    // (non-admin kinds stop at 80, reserving 20 for admin).
    if let Err(e) = reserve_mail_budget(&state.pool, "admin", Some(&recipient)).await {
        let _ = sqlx::query(
            "UPDATE admin_login_otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        )
        .bind(now)
        .bind(&id)
        .execute(&state.pool)
        .await;
        return Err(e);
    }
    if let Err(category) = mailer.send_otp(&recipient, &code).await {
        eprintln!("admin_otp send failed category={category}");
        let _ = sqlx::query(
            "UPDATE admin_login_otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        )
        .bind(now)
        .bind(&id)
        .execute(&state.pool)
        .await;
        return Err(ApiError::Internal("otp email could not be sent".into()));
    }
    Ok(())
}

/// Check a submitted code against the live row. Single-use,
/// 5-minute expiry, 5 wrong attempts lock the code. Distinct
/// messages so the UI can say wrong vs expired vs locked.
async fn verify_admin_otp_code(
    state: &AppState,
    user_id: &str,
    code: &str,
    now: i64,
) -> Result<()> {
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::BadRequest("invalid otp code".into()));
    }
    let row: Option<(String, String, i64, i64)> = sqlx::query_as(
        "SELECT id, code_hash, attempts, expires_at FROM admin_login_otps \
         WHERE user_id = ? AND consumed_at IS NULL \
         ORDER BY created_at DESC LIMIT 1",
    )
    .bind(user_id)
    .fetch_optional(&state.pool)
    .await?;
    let Some((id, code_hash, attempts, expires_at)) = row else {
        return Err(ApiError::Unauthorized("invalid otp code".into()));
    };
    if expires_at <= now {
        let _ = sqlx::query(
            "UPDATE admin_login_otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
        )
        .bind(now)
        .bind(&id)
        .execute(&state.pool)
        .await;
        return Err(ApiError::Unauthorized("otp code expired".into()));
    }
    if attempts >= OTP_MAX_ATTEMPTS {
        return Err(ApiError::TooManyRequests(
            "too many otp attempts".into(),
            (expires_at - now).max(1) as u64,
        ));
    }
    // Cumulative budget across codes (scan 2026-12-18): even a
    // fresh code with attempts=0 is dead once the rolling-hour
    // failure sum is spent. Consume it so it cannot be retried
    // when the window slides (a new login issues a new code).
    {
        let mut conn = state.pool.acquire().await?;
        if otp_cumulative_failures_conn(&mut conn, user_id, now).await?
            >= OTP_CUMULATIVE_MAX_FAILURES
        {
            drop(conn);
            let _ = sqlx::query(
                "UPDATE admin_login_otps SET consumed_at = ? \
                 WHERE id = ? AND consumed_at IS NULL",
            )
            .bind(now)
            .bind(&id)
            .execute(&state.pool)
            .await;
            return Err(ApiError::TooManyRequests(
                "otp locked after too many failed attempts".into(),
                OTP_CUMULATIVE_WINDOW_SECS as u64,
            ));
        }
    }
    // Atomically claim one attempt BEFORE verifying (logical scan
    // 2026-12-14): the old read-check-verify-write let concurrent
    // guesses all pass with attempts < 5. Only OTP_MAX_ATTEMPTS
    // claims can ever succeed on this row.
    let claimed = sqlx::query(
        "UPDATE admin_login_otps SET attempts = attempts + 1 \
         WHERE id = ? AND consumed_at IS NULL AND expires_at > ? AND attempts < ?",
    )
    .bind(&id)
    .bind(now)
    .bind(OTP_MAX_ATTEMPTS)
    .execute(&state.pool)
    .await?;
    if claimed.rows_affected() != 1 {
        return Err(ApiError::TooManyRequests(
            "too many otp attempts".into(),
            (expires_at - now).max(1) as u64,
        ));
    }
    if !verify_password_async(code.to_string(), code_hash).await? {
        let _ = sqlx::query(
            "UPDATE admin_login_otps SET failed_attempts = failed_attempts + 1 WHERE id = ?",
        )
        .bind(&id)
        .execute(&state.pool)
        .await;
        if attempts + 1 >= OTP_MAX_ATTEMPTS {
            let _ = sqlx::query(
                "UPDATE admin_login_otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
            )
            .bind(now)
            .bind(&id)
            .execute(&state.pool)
            .await;
            return Err(ApiError::TooManyRequests(
                "too many otp attempts".into(),
                OTP_RESEND_COOLDOWN_SECS as u64,
            ));
        }
        return Err(ApiError::Unauthorized("invalid otp code".into()));
    }
    // Single-use: exactly one concurrent verify can consume the row.
    let consumed = sqlx::query(
        "UPDATE admin_login_otps SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL",
    )
    .bind(now)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    if consumed.rows_affected() != 1 {
        return Err(ApiError::Unauthorized("invalid otp code".into()));
    }
    Ok(())
}

/// Pending-token jtis already spent on a SUCCESSFUL verify
/// (logical scan 2026-12-14: the pending token was reusable —
/// after verifying, the same token could resend fresh codes and
/// verify again for its whole 10-minute life). Process-local like
/// the attempt tracker; the OTP row itself is also consumed, so a
/// restart cannot replay the same code, only (within 10 min)
/// resend with a spent pending token. Entries prune on expiry.
static SPENT_OTP_PENDING: LazyLock<Mutex<HashMap<String, i64>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn otp_pending_is_spent(jti: &str, now: i64) -> bool {
    let mut spent = SPENT_OTP_PENDING.lock().unwrap_or_else(|e| e.into_inner());
    spent.retain(|_, exp| *exp > now);
    spent.contains_key(jti)
}

fn spend_otp_pending(jti: &str, exp: i64, now: i64) {
    let mut spent = SPENT_OTP_PENDING.lock().unwrap_or_else(|e| e.into_inner());
    spent.retain(|_, e| *e > now);
    spent.insert(jti.to_string(), exp);
}

/// Resolve a pending token to its admin user, re-checking every
/// invariant server-side: user exists, primary role is admin,
/// token_version matches, and the email is STILL admin-eligible
/// (allowlisted or role-patch-granted, never revoked — P1-11).
/// Anything else is a plain 401.
async fn admin_otp_pending_user(
    state: &AppState,
    pending_token: &str,
    allowlist: &[String],
    now: i64,
) -> Result<User> {
    let claims = verify_admin_otp_pending(state, pending_token, now)?;
    if otp_pending_is_spent(&claims.jti, now) {
        return Err(ApiError::Unauthorized("invalid otp session".into()));
    }
    let user = fetch_user_by_id(&state.pool, &claims.sub)
        .await
        .map_err(|_| ApiError::Unauthorized("invalid otp session".into()))?;
    let allowlisted = allowlist
        .iter()
        .any(|allowed| allowed == &normalize_email(&user.email));
    let mut conn = state.pool.acquire().await?;
    let override_state = admin_override_state_conn(&mut conn, &user.email).await?;
    let still_eligible = admin_eligible(allowlisted, override_state.as_deref());
    if user.role != ROLE_ADMIN
        || user.token_version != claims.ver
        || normalize_email(&user.email) != normalize_email(&claims.email)
        || !still_eligible
    {
        return Err(ApiError::Unauthorized("invalid otp session".into()));
    }
    Ok(user)
}

/// Verify core (handler + tests): pending token + code → full
/// admin JWT carrying the OTP-verified scope.
async fn admin_otp_verify_core(
    state: &AppState,
    pending_token: &str,
    code: &str,
    allowlist: &[String],
    now: i64,
) -> Result<AuthResponse> {
    let user = admin_otp_pending_user(state, pending_token, allowlist, now).await?;
    verify_admin_otp_code(state, &user.id, code.trim(), now).await?;
    // Single-use: this pending token can never verify or resend again.
    let claims = verify_admin_otp_pending(state, pending_token, now)?;
    spend_otp_pending(&claims.jti, claims.exp as i64, now);
    // P1-5 (2026-12-29): audit every admin OTP verification;
    // the down-alert hook watches this marker and tells Mahin.
    eprintln!("admin_otp_verified user_id={}", user.id);
    let token = encode_token_scoped(
        &user.id,
        &user.email,
        &user.role,
        &state.jwt_secret,
        // Batch A: 12h admin session, not the 30-day default.
        Some(crate::admin_otp::ADMIN_SESSION_TTL_SECS),
        user.token_version,
        None,
        Some(ADMIN_OTP_VERIFIED_SCOPE),
    )?;
    Ok(AuthResponse { user, token })
}

/// Resend core: 60 s server-side cooldown from the last issue,
/// then a fresh code to the same admin's own email (the pending
/// token's user, re-checked allowlisted; old code invalidated by
/// `issue_admin_otp`). No recipient is ever taken from input.
async fn admin_otp_resend_core(
    state: &AppState,
    mailer: &dyn OtpMailer,
    pending_token: &str,
    allowlist: &[String],
    now: i64,
) -> Result<()> {
    let user = admin_otp_pending_user(state, pending_token, allowlist, now).await?;
    issue_admin_otp_inner(state, mailer, &user.id, &user.email, now, true).await
}

#[derive(Debug, Deserialize)]
pub struct AdminOtpVerifyRequest {
    pub pending_token: String,
    pub code: String,
}

#[derive(Debug, Deserialize)]
pub struct AdminOtpResendRequest {
    pub pending_token: String,
}

#[derive(Debug, Serialize)]
pub struct AdminOtpResendResponse {
    pub ok: bool,
    pub cooldown_secs: i64,
}

/// POST /admin-otp/verify → full admin AuthResponse.
pub async fn admin_otp_verify(
    State(state): State<AppState>,
    Json(req): Json<AdminOtpVerifyRequest>,
) -> Result<Json<ApiResponse<AuthResponse>>> {
    let allowlist = admin_google_emails();
    let auth = admin_otp_verify_core(
        &state,
        &req.pending_token,
        &req.code,
        &allowlist,
        chrono::Utc::now().timestamp(),
    )
    .await?;
    Ok(Json(ApiResponse::new(auth)))
}

/// POST /admin-otp/resend → fresh code to the admin's own email.
pub async fn admin_otp_resend(
    State(state): State<AppState>,
    Json(req): Json<AdminOtpResendRequest>,
) -> Result<Json<ApiResponse<AdminOtpResendResponse>>> {
    let Some(cfg) = admin_otp_config() else {
        return Err(ApiError::Internal("otp not configured".into()));
    };
    let mailer = SmtpOtpMailer::new(cfg);
    let allowlist = admin_google_emails();
    admin_otp_resend_core(
        &state,
        &mailer,
        &req.pending_token,
        &allowlist,
        chrono::Utc::now().timestamp(),
    )
    .await?;
    Ok(Json(ApiResponse::new(AdminOtpResendResponse {
        ok: true,
        cooldown_secs: OTP_RESEND_COOLDOWN_SECS,
    })))
}

/// What a social login gets next. Pure so the gating is
/// unit-tested, FAIL-CLOSED (P1-11): an admin-role login gets an
/// OTP challenge only via a verified Google email with a
/// configured mailer; every other admin login is denied (never a
/// full token). Non-admin logins are unaffected.
#[derive(Debug, PartialEq, Eq)]
enum AdminLoginStep {
    FullToken,
    OtpChallenge,
    Deny,
}

fn admin_login_step(
    is_admin_login: bool,
    is_verified_google: bool,
    otp_configured: bool,
) -> AdminLoginStep {
    if !is_admin_login {
        AdminLoginStep::FullToken
    } else if is_verified_google && otp_configured {
        AdminLoginStep::OtpChallenge
    } else {
        AdminLoginStep::Deny
    }
}

// ---------------------------------------------------------------------------
// Seller email OTP step-up (2026-12-20, owner approved; Gmail/email OTP,
// no SMS cost). Buyer/main token -> request code to account email ->
// verify -> short 2h seller-scoped session. Extractor rejects
// non-seller-scoped tokens on /api/v1/seller/* (register exempt).
// ---------------------------------------------------------------------------
// Batch A (hacker agent-02 F1 + agent-01 F4): seller step-up and
// account re-auth share ONE atomic issue/verify path. Issue is
// BEGIN IMMEDIATE around cumulative-failure + hourly/daily caps
// + cooldown + invalidate + insert (the old seller path did
// plain pool reads then separate UPDATE/INSERT, so 20 parallel
// requests all passed the 60s cooldown and burned mail quota).
// Verify checks the cumulative-failure budget too (old seller
// verify never did, so pre-minted codes multiplied guesses).
// Table name is a closed match, never request input.
const SELLER_OTP_MAX_ISSUES_PER_HOUR: i64 = 10;
const SELLER_OTP_MAX_ISSUES_PER_DAY: i64 = 30;
const ACCOUNT_OTP_MAX_ISSUES_PER_HOUR: i64 = 5;
const ACCOUNT_OTP_MAX_ISSUES_PER_DAY: i64 = 10;

fn otp_table(name: &str) -> &'static str {
    match name {
        "account" => "account_login_otps",
        _ => "seller_login_otps",
    }
}

async fn ensure_otp_schema(state: &AppState, kind: &str) -> Result<()> {
    let table = otp_table(kind);
    sqlx::query(&format!("CREATE TABLE IF NOT EXISTS {table} (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, code_hash TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, failed_attempts INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL, consumed_at INTEGER, created_at INTEGER NOT NULL)"))
        .execute(&state.pool).await?;
    Ok(())
}

#[cfg(test)]
async fn ensure_seller_otp_schema(state: &AppState) -> Result<()> {
    ensure_otp_schema(state, "seller").await
}

/// Issue + email a code. `send(email, subject, text)` is
/// injectable for tests. Mail-budget reservation happens after
/// the issue tx commits (a second BEGIN IMMEDIATE inside the
/// first would self-deadlock on SQLite's single writer); if the
/// daily budget is spent the fresh code is consumed and a clear
/// 429 returned — fail soft, nothing sends, admin reserve kept.
#[allow(clippy::too_many_arguments)]
async fn issue_email_otp_core<F, Fut>(
    state: &AppState,
    kind: &str, // "seller" | "account"
    user: &User,
    mail_kind: &str,
    hourly_cap: i64,
    daily_cap: i64,
    subject: &str,
    heading: &str,
    intro: &str,
    ignore_line: &str,
    send: F,
) -> Result<()>
where
    F: FnOnce(String, String, String, String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = std::result::Result<(), &'static str>> + Send + 'static,
{
    ensure_otp_schema(state, kind).await?;
    let table = otp_table(kind);
    let now = chrono::Utc::now().timestamp();
    // Seller attack-test 2026-12-29: Argon2 hash ran BEFORE the
    // cooldown/cap checks, so looping otp/request burned the shared
    // Argon2 semaphore and starved login platform-wide even though
    // every request 429'd. Cheap pre-check first; the tx below
    // re-checks authoritatively.
    {
        let failures: i64 = sqlx::query_scalar(&format!(
            "SELECT COALESCE(SUM(failed_attempts),0) FROM {table} WHERE user_id=? AND created_at>?"
        ))
        .bind(&user.id)
        .bind(now - OTP_CUMULATIVE_WINDOW_SECS)
        .fetch_one(&state.pool)
        .await?;
        if failures >= OTP_CUMULATIVE_MAX_FAILURES {
            return Err(ApiError::TooManyRequests(
                "otp locked after too many failed attempts".into(),
                OTP_CUMULATIVE_WINDOW_SECS as u64,
            ));
        }
        let last: Option<i64> = sqlx::query_scalar(&format!(
            "SELECT MAX(created_at) FROM {table} WHERE user_id=?"
        ))
        .bind(&user.id)
        .fetch_one(&state.pool)
        .await?;
        if let Some(last) = last {
            let wait = OTP_RESEND_COOLDOWN_SECS - (now - last);
            if wait > 0 {
                return Err(ApiError::TooManyRequests(
                    "otp resend cooldown".into(),
                    wait as u64,
                ));
            }
        }
    }
    let code = generate_otp_code();
    let hash = hash_password_async(code.clone()).await?;
    let id = Uuid::new_v4().to_string();
    let mut tx = state.pool.begin_with("BEGIN IMMEDIATE").await?;
    let failures: i64 = sqlx::query_scalar(&format!(
        "SELECT COALESCE(SUM(failed_attempts),0) FROM {table} WHERE user_id=? AND created_at>?"
    ))
    .bind(&user.id)
    .bind(now - OTP_CUMULATIVE_WINDOW_SECS)
    .fetch_one(&mut *tx)
    .await?;
    if failures >= OTP_CUMULATIVE_MAX_FAILURES {
        return Err(ApiError::TooManyRequests(
            "otp locked after too many failed attempts".into(),
            OTP_CUMULATIVE_WINDOW_SECS as u64,
        ));
    }
    for (window, cap, msg) in [
        (
            3600i64,
            hourly_cap,
            "otp issue limit reached; try again later",
        ),
        (
            86_400i64,
            daily_cap,
            "otp daily limit reached; try again tomorrow",
        ),
    ] {
        let issued: i64 = sqlx::query_scalar(&format!(
            "SELECT COUNT(*) FROM {table} WHERE user_id=? AND created_at>?"
        ))
        .bind(&user.id)
        .bind(now - window)
        .fetch_one(&mut *tx)
        .await?;
        if issued >= cap {
            return Err(ApiError::TooManyRequests(msg.into(), window as u64));
        }
    }
    let last: Option<i64> = sqlx::query_scalar(&format!(
        "SELECT MAX(created_at) FROM {table} WHERE user_id=?"
    ))
    .bind(&user.id)
    .fetch_one(&mut *tx)
    .await?;
    if let Some(last) = last {
        let wait = OTP_RESEND_COOLDOWN_SECS - (now - last);
        if wait > 0 {
            return Err(ApiError::TooManyRequests(
                "otp resend cooldown".into(),
                wait as u64,
            ));
        }
    }
    sqlx::query(&format!(
        "UPDATE {table} SET consumed_at=? WHERE user_id=? AND consumed_at IS NULL"
    ))
    .bind(now)
    .bind(&user.id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(&format!("INSERT INTO {table} (id,user_id,code_hash,attempts,failed_attempts,expires_at,consumed_at,created_at) VALUES (?,?,?,0,0,?,NULL,?)"))
        .bind(&id).bind(&user.id).bind(&hash).bind(now+OTP_TTL_SECS).bind(now).execute(&mut *tx).await?;
    tx.commit().await?;
    // Global mail budget with admin reserve (non-admin stops at
    // 80/day). On refusal the code nobody received is consumed.
    if let Err(e) = reserve_mail_budget(&state.pool, mail_kind, Some(&user.email)).await {
        let _ = sqlx::query(&format!("UPDATE {table} SET consumed_at=? WHERE id=?"))
            .bind(now)
            .bind(&id)
            .execute(&state.pool)
            .await;
        return Err(e);
    }
    let content = crate::admin_otp::MailContent {
        heading,
        paragraphs: &[intro],
        code: Some(("Login code", &code)),
        expiry: Some("This code expires in 5 minutes and can be used once."),
        ignore_line: Some(ignore_line),
    };
    let text = crate::admin_otp::render_mail_text(&content);
    let html = crate::admin_otp::render_mail_html(&content);
    if send(user.email.clone(), subject.to_string(), text, html)
        .await
        .is_err()
    {
        let _ = sqlx::query(&format!("UPDATE {table} SET consumed_at=? WHERE id=?"))
            .bind(now)
            .bind(&id)
            .execute(&state.pool)
            .await;
        return Err(ApiError::Internal("otp email could not be sent".into()));
    }
    Ok(())
}

/// Verify + consume a code (single-use, 5 attempts, cumulative
/// hourly failure budget checked here as well as at issue).
async fn verify_email_otp(state: &AppState, kind: &str, user_id: &str, code: &str) -> Result<()> {
    ensure_otp_schema(state, kind).await?;
    let table = otp_table(kind);
    let code = code.trim();
    if code.len() != 6 || !code.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ApiError::BadRequest("invalid otp code".into()));
    }
    let now = chrono::Utc::now().timestamp();
    // Cumulative budget first: a stack of pre-minted codes cannot
    // multiply guesses past 15/hour.
    let failures: i64 = sqlx::query_scalar(&format!(
        "SELECT COALESCE(SUM(failed_attempts),0) FROM {table} WHERE user_id=? AND created_at>?"
    ))
    .bind(user_id)
    .bind(now - OTP_CUMULATIVE_WINDOW_SECS)
    .fetch_one(&state.pool)
    .await?;
    if failures >= OTP_CUMULATIVE_MAX_FAILURES {
        return Err(ApiError::TooManyRequests(
            "otp locked after too many failed attempts".into(),
            OTP_CUMULATIVE_WINDOW_SECS as u64,
        ));
    }
    let row: Option<(String, String, i64, i64)> = sqlx::query_as(&format!("SELECT id,code_hash,attempts,expires_at FROM {table} WHERE user_id=? AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1"))
        .bind(user_id).fetch_optional(&state.pool).await?;
    let Some((id, hash, attempts, expires_at)) = row else {
        return Err(ApiError::Unauthorized("invalid otp code".into()));
    };
    if expires_at <= now {
        let _ = sqlx::query(&format!("UPDATE {table} SET consumed_at=? WHERE id=?"))
            .bind(now)
            .bind(&id)
            .execute(&state.pool)
            .await;
        return Err(ApiError::Unauthorized("otp code expired".into()));
    }
    if attempts >= OTP_MAX_ATTEMPTS {
        // Consume burned rows so they never resurface (agent-02 F9).
        let _ = sqlx::query(&format!("UPDATE {table} SET consumed_at=? WHERE id=?"))
            .bind(now)
            .bind(&id)
            .execute(&state.pool)
            .await;
        return Err(ApiError::TooManyRequests(
            "too many otp attempts".into(),
            (expires_at - now).max(1) as u64,
        ));
    }
    let claimed = sqlx::query(&format!("UPDATE {table} SET attempts=attempts+1 WHERE id=? AND consumed_at IS NULL AND expires_at>? AND attempts<?"))
        .bind(&id).bind(now).bind(OTP_MAX_ATTEMPTS).execute(&state.pool).await?;
    if claimed.rows_affected() != 1 {
        return Err(ApiError::TooManyRequests(
            "too many otp attempts".into(),
            60,
        ));
    }
    if !verify_password_async(code.to_string(), hash).await? {
        let _ = sqlx::query(&format!(
            "UPDATE {table} SET failed_attempts=failed_attempts+1 WHERE id=?"
        ))
        .bind(&id)
        .execute(&state.pool)
        .await;
        if attempts + 1 >= OTP_MAX_ATTEMPTS {
            let _ = sqlx::query(&format!("UPDATE {table} SET consumed_at=? WHERE id=?"))
                .bind(now)
                .bind(&id)
                .execute(&state.pool)
                .await;
        }
        return Err(ApiError::Unauthorized("invalid otp code".into()));
    }
    let consumed = sqlx::query(&format!(
        "UPDATE {table} SET consumed_at=? WHERE id=? AND consumed_at IS NULL"
    ))
    .bind(now)
    .bind(&id)
    .execute(&state.pool)
    .await?;
    if consumed.rows_affected() != 1 {
        return Err(ApiError::Unauthorized("invalid otp code".into()));
    }
    Ok(())
}

async fn seller_otp_user(state: &AppState, auth: &AuthUser) -> Result<User> {
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    let has_store: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM stores WHERE owner_user_id = ?)")
            .bind(&user.id)
            .fetch_one(&state.pool)
            .await?;
    if !has_store && user.role != "seller" && user.role != ROLE_ADMIN {
        return Err(ApiError::Forbidden(
            "no seller account for this email".into(),
        ));
    }
    Ok(user)
}

async fn seller_otp_request_core<F, Fut>(
    auth: &AuthUser,
    state: &AppState,
    send: F,
) -> Result<Json<ApiResponse<AdminOtpResendResponse>>>
where
    F: FnOnce(String, String, String, String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = std::result::Result<(), &'static str>> + Send + 'static,
{
    let user = seller_otp_user(state, auth).await?;
    issue_email_otp_core(
        state,
        "seller",
        &user,
        "seller",
        SELLER_OTP_MAX_ISSUES_PER_HOUR,
        SELLER_OTP_MAX_ISSUES_PER_DAY,
        "Nook Seller Center code",
        "Your Seller Center code",
        "Use this code to open your Nook Seller Center. Never share it with anyone.",
        "Didn't try to open Seller Center? Ignore this email and change your password.",
        send,
    )
    .await?;
    Ok(Json(ApiResponse::new(AdminOtpResendResponse {
        ok: true,
        cooldown_secs: OTP_RESEND_COOLDOWN_SECS,
    })))
}

pub async fn seller_otp_request(
    auth: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<AdminOtpResendResponse>>> {
    if admin_otp_config().is_none() {
        return Err(ApiError::Internal("otp not configured".into()));
    }
    seller_otp_request_core(&auth, &state, |to, subject, text, html| async move {
        crate::admin_otp::send_email_html(&to, &subject, &text, &html).await
    })
    .await
}

/// POST /account-otp/request (AuthUser) — Batch A (agent-01 F4):
/// fresh emailed code to the account's OWN email, required to
/// set/change password or delete the account when there is no
/// current password to prove (social-only). A stolen bearer
/// token alone can no longer convert into permanent takeover.
pub async fn account_otp_request(
    auth: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<AdminOtpResendResponse>>> {
    if admin_otp_config().is_none() {
        return Err(ApiError::Internal("otp not configured".into()));
    }
    account_otp_request_core(&auth, &state, |to, subject, text, html| async move {
        crate::admin_otp::send_email_html(&to, &subject, &text, &html).await
    })
    .await
}

async fn account_otp_request_core<F, Fut>(
    auth: &AuthUser,
    state: &AppState,
    send: F,
) -> Result<Json<ApiResponse<AdminOtpResendResponse>>>
where
    F: FnOnce(String, String, String, String) -> Fut + Send + 'static,
    Fut: std::future::Future<Output = std::result::Result<(), &'static str>> + Send + 'static,
{
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    issue_email_otp_core(
        state,
        "account",
        &user,
        "account",
        ACCOUNT_OTP_MAX_ISSUES_PER_HOUR,
        ACCOUNT_OTP_MAX_ISSUES_PER_DAY,
        "Nook account confirmation code",
        "Confirm it's you",
        "Use this code to confirm a password or account-deletion change on your Nook account. Never share it with anyone.",
        "Didn't request this? Ignore this email and sign out everywhere.",
        send,
    )
    .await?;
    Ok(Json(ApiResponse::new(AdminOtpResendResponse {
        ok: true,
        cooldown_secs: OTP_RESEND_COOLDOWN_SECS,
    })))
}

/// Require + consume a fresh account OTP (social-only re-auth).
async fn require_account_otp(
    state: &AppState,
    user_id: &str,
    otp_code: Option<&str>,
) -> Result<()> {
    let Some(code) = otp_code.map(str::trim).filter(|c| !c.is_empty()) else {
        return Err(ApiError::Unauthorized(
            "email otp confirmation required: request a code and enter it to continue".into(),
        ));
    };
    verify_email_otp(state, "account", user_id, code).await
}

#[derive(Debug, Deserialize)]
pub struct SellerOtpVerifyRequest {
    pub code: String,
}
pub async fn seller_otp_verify(
    auth: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<SellerOtpVerifyRequest>,
) -> Result<Json<ApiResponse<AuthResponse>>> {
    let user = seller_otp_user(&state, &auth).await?;
    verify_email_otp(&state, "seller", &user.id, &req.code).await?;
    let token = encode_token_scoped(
        &user.id,
        &user.email,
        &user.role,
        &state.jwt_secret,
        Some(crate::admin_otp::SELLER_SESSION_TTL_SECS),
        user.token_version,
        None,
        Some(crate::admin_otp::SELLER_OTP_VERIFIED_SCOPE),
    )?;
    Ok(Json(ApiResponse::new(AuthResponse { user, token })))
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
                password: "WrongPassword123!".into(),
                name: "Dup 2".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        // P1-9: the duplicate account is email-UNVERIFIED, so the
        // 409 offers the emailed claim path instead of dead-ending
        // the inbox owner while a squatter holds the account.
        assert!(
            matches!(err, ApiError::Conflict(ref m) if m.contains("claim token")),
            "{err:?}"
        );
        // Once verified, the plain sign-in conflict returns
        // (2026-12-08 owner decision: message names the real reason).
        let user_id: String =
            sqlx::query_scalar("SELECT id FROM users WHERE email = 'dup@nook.test'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        let mut conn = state.pool.acquire().await.unwrap();
        set_email_verification_conn(&mut conn, &user_id, "dup@nook.test", true, "email_token")
            .await
            .unwrap();
        drop(conn);
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "dup@nook.test".into(),
                password: TEST_NEW_PASSWORD.into(),
                name: "Dup 3".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::Conflict(ref m) if m == "An account with this email already exists. Sign in instead."),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn login_wrong_password_google_account_points_at_google() {
        let (state, _dir) = test_state().await;
        let auth = register_user(&state, "gonly@nook.test", TEST_PASSWORD, "G").await;
        sqlx::query(
            "INSERT INTO user_identities (id, user_id, provider, provider_user_id, email) \
             VALUES (?, ?, 'google', 'g-1', 'gonly@nook.test')",
        )
        .bind(Uuid::new_v4().to_string())
        .bind(&auth.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        let err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "gonly@nook.test".into(),
                password: "WrongPassword123!".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::Unauthorized(ref m) if m.contains("Google button")),
            "got {err:?}"
        );
    }

    #[tokio::test]
    async fn register_existing_email_correct_password_signs_in() {
        // Google-style flow: create-account with an existing email +
        // correct password returns the existing account (200), never
        // a duplicate, and never overwrites the stored name.
        let (state, _dir) = test_state().await;
        register_user(&state, "again@nook.test", TEST_PASSWORD, "Original").await;
        let (status, Json(body)) = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "AGAIN@nook.test".into(),
                password: TEST_PASSWORD.into(),
                name: "Changed".into(),
                phone: None,
            }),
        )
        .await
        .expect("existing email + correct password signs in");
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body.data.user.email, "again@nook.test");
        assert_eq!(body.data.user.name, "Original");
        assert!(!body.data.token.is_empty());
        let count: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(count, 1);
    }

    #[tokio::test]
    async fn duplicate_register_wrong_password_counts_toward_lockout() {
        // Google-style flow 2026-12-13: duplicate + correct password
        // signs in, so a duplicate 409 means a wrong password and
        // must count toward the login lockout (no guessing bypass).
        let (state, _dir) = test_state().await;
        register_user(&state, "dup-lock@nook.test", TEST_PASSWORD, "Dup").await;
        for _ in 0..6 {
            let err = register(
                state_arg(&state),
                None,
                Json(RegisterRequest {
                    email: "dup-lock@nook.test".into(),
                    password: "WrongPassword123!".into(),
                    name: "Dup Again".into(),
                    phone: None,
                }),
            )
            .await
            .unwrap_err();
            // First failures 409; once the budget is spent the
            // lockout check at the top returns 429 instead.
            assert!(matches!(
                err,
                ApiError::Conflict(_) | ApiError::TooManyRequests(..)
            ));
        }
        let err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "dup-lock@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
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
        // The normalized duplicate with a wrong password is a conflict.
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "alice@example.com".into(),
                password: "WrongPassword123!".into(),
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
            ApiError::TooManyRequests(_, seconds)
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
    async fn seller_otp_step_up_buyer_token_rejected_seller_token_ok() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "sellerotp@nook.test", TEST_PASSWORD, "S").await;
        sqlx::query("INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES ('st1', ?, 'Shop', 'shop-otp', 'marketplace', 'active')")
            .bind(&created.user.id).execute(&state.pool).await.unwrap();
        // Buyer/main token on seller API -> 401 seller otp required
        let req = Request::builder()
            .uri("/api/v1/seller/dashboard")
            .header("authorization", format!("Bearer {}", created.token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let err = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "seller otp required"));
        // Insert OTP row (as request handler would after emailing)
        ensure_seller_otp_schema(&state).await.unwrap();
        let now = chrono::Utc::now().timestamp();
        let hash = hash_password_async("123456".to_string()).await.unwrap();
        sqlx::query("INSERT INTO seller_login_otps (id,user_id,code_hash,attempts,failed_attempts,expires_at,created_at) VALUES ('o1',?,?,0,0,?,?)")
            .bind(&created.user.id).bind(&hash).bind(now+300).bind(now).execute(&state.pool).await.unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        // Wrong code rejected
        assert!(seller_otp_verify(
            auth.clone(),
            state_arg(&state),
            Json(SellerOtpVerifyRequest {
                code: "000000".into()
            })
        )
        .await
        .is_err());
        let Json(ok) = seller_otp_verify(
            auth,
            state_arg(&state),
            Json(SellerOtpVerifyRequest {
                code: "123456".into(),
            }),
        )
        .await
        .unwrap();
        let claims = decode_token(&ok.data.token, &state.jwt_secret).unwrap();
        assert_eq!(
            claims.scope.as_deref(),
            Some(crate::admin_otp::SELLER_OTP_VERIFIED_SCOPE)
        );
        // exp-iat (not exp-now): Argon2 verifies under parallel
        // test load can take >5s between `now` and minting.
        assert!(
            claims.exp as i64 - claims.iat as i64 <= crate::admin_otp::SELLER_SESSION_TTL_SECS + 5
        );
        // Seller token passes extractor on seller API; single-use code dead
        let req = Request::builder()
            .uri("/api/v1/seller/dashboard")
            .header("authorization", format!("Bearer {}", ok.data.token))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        assert!(AuthUser::from_request_parts(&mut parts, &state)
            .await
            .is_ok());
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
        assert_eq!(me.data["email"], "me@nook.test");
        assert_eq!(me.data["role"], "buyer");
        assert_eq!(me.data["account_type"], "buyer");
        assert_eq!(me.data["roles"], serde_json::json!(["buyer"]));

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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(
            err,
            ApiError::TooManyRequests(_, seconds)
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
            ApiError::TooManyRequests(_, seconds)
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
                otp_code: None,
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
                otp_code: None,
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
    async fn delete_account_keeps_shared_image_file() {
        // Fix-wave-2: account delete must only remove local files
        // with zero other live references — a shared /uploads/ URL
        // still used by another store's product survives; a solo
        // file is removed.
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "delimg@nook.test", TEST_PASSWORD, "DelImg").await;
        let other_id = Uuid::new_v4().to_string();
        let hash = hash_password(TEST_PASSWORD).unwrap();
        sqlx::query(
            "INSERT INTO users (id, email, password_hash, name, role) VALUES (?, ?, ?, ?, 'seller')",
        )
        .bind(&other_id)
        .bind("delimg-other@nook.test")
        .bind(&hash)
        .bind("Other")
        .execute(&state.pool)
        .await
        .unwrap();
        for (store_id, owner, slug) in [
            ("store-delimg", created.user.id.as_str(), "delimg-store"),
            (
                "store-delimg-other",
                other_id.as_str(),
                "delimg-other-store",
            ),
        ] {
            sqlx::query(
                "INSERT INTO stores (id, owner_user_id, name, slug, status) VALUES (?, ?, ?, ?, 'active')",
            )
            .bind(store_id)
            .bind(owner)
            .bind(slug)
            .bind(slug)
            .execute(&state.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO categories (id, name, parent_id) VALUES ('dept-delimg', 'Dept', NULL)",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        let shared_name = format!("shared-{}.png", Uuid::new_v4());
        let solo_name = format!("solo-{}.png", Uuid::new_v4());
        let shared_url = format!("/uploads/{shared_name}");
        let solo_url = format!("/uploads/{solo_name}");
        std::fs::create_dir_all(crate::uploads::UPLOAD_DIR).unwrap();
        let shared_path = std::path::Path::new(crate::uploads::UPLOAD_DIR).join(&shared_name);
        let solo_path = std::path::Path::new(crate::uploads::UPLOAD_DIR).join(&solo_name);
        std::fs::write(&shared_path, b"x").unwrap();
        std::fs::write(&solo_path, b"x").unwrap();
        // Deleting seller's product: shared thumbnail + solo image.
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, image_path) \
             VALUES ('prod-delimg', 'store-delimg', 'dept-delimg', 'Mine', 100, 100, 1, ?)",
        )
        .bind(&shared_url)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO product_images (id, product_id, url, position) VALUES ('img-solo', 'prod-delimg', ?, 0)",
        )
        .bind(&solo_url)
        .execute(&state.pool)
        .await
        .unwrap();
        // Other store's live product references the shared file.
        sqlx::query(
            "INSERT INTO products (id, store_id, category, name, price, original, stock, image_path) \
             VALUES ('prod-delimg-other', 'store-delimg-other', 'dept-delimg', 'Theirs', 100, 100, 1, ?)",
        )
        .bind(&shared_url)
        .execute(&state.pool)
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "seller".into(),
        };
        let Json(res) = delete_account(
            auth,
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
                otp_code: None,
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted && res.data.store_deleted);
        assert!(shared_path.exists(), "shared file must survive");
        assert!(!solo_path.exists(), "solo file must be removed");
        std::fs::remove_file(&shared_path).ok();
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
        // Legacy order: sold was counted at placement, so
        // sold_counted = 1 (migration 055 backfill for pre-existing
        // non-cancelled orders) and the restore must decrement it.
        sqlx::query(
            "INSERT INTO orders (id, user_id, store_id, order_number, status, subtotal, total, sold_counted) \
             VALUES ('ord-delstock', ?, 'store-delstock', 'NK-DELSTOCK-1', 'placed', 200, 200, 1)",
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
                otp_code: None,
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
    // --- Social login (Google/Facebook OAuth) ---------------------------

    #[test]
    fn oauth_state_sign_verify_roundtrip() {
        let secret = "test-secret-at-least-32-chars-long!!";
        let now = 1_700_000_000;
        let state =
            sign_oauth_state(OAuthProvider::Google, secret, now, None, "test-nonce").unwrap();
        assert!(verify_oauth_state(OAuthProvider::Google, &state, secret, now).is_ok());
        assert!(verify_oauth_state(
            OAuthProvider::Google,
            &state,
            secret,
            now + OAUTH_STATE_TTL_SECS - 1
        )
        .is_ok());
    }

    #[test]
    fn oauth_state_rejects_expired_tampered_wrong_provider_and_wrong_secret() {
        let secret = "test-secret-at-least-32-chars-long!!";
        let now = 1_700_000_000;
        let state =
            sign_oauth_state(OAuthProvider::Google, secret, now, None, "test-nonce").unwrap();
        // Expired (at and past the 10-minute boundary).
        assert!(verify_oauth_state(
            OAuthProvider::Google,
            &state,
            secret,
            now + OAUTH_STATE_TTL_SECS
        )
        .is_err());
        // A Google state must not validate on the Facebook callback.
        assert!(verify_oauth_state(OAuthProvider::Facebook, &state, secret, now).is_err());
        // Wrong secret.
        assert!(verify_oauth_state(
            OAuthProvider::Google,
            &state,
            "another-secret-at-least-32-chars-long",
            now
        )
        .is_err());
        // Tampered payload (flip a character in the middle segment).
        let mut parts: Vec<&str> = state.split('.').collect();
        let payload = parts[1].to_string();
        let flipped = format!(
            "{}{}",
            if payload.starts_with('A') { "B" } else { "A" },
            &payload[1..]
        );
        parts[1] = &flipped;
        let tampered = parts.join(".");
        assert!(verify_oauth_state(OAuthProvider::Google, &tampered, secret, now).is_err());
        // Garbage.
        assert!(verify_oauth_state(OAuthProvider::Google, "not-a-token", secret, now).is_err());
    }

    #[test]
    fn oauth_config_requires_both_credentials() {
        let none = |_: &str| None;
        assert!(oauth_config_from(OAuthProvider::Google, none).is_none());
        assert!(oauth_config_from(OAuthProvider::Facebook, none).is_none());
        // ID only / secret only / blank values → still unconfigured.
        let id_only = |k: &str| (k == "GOOGLE_CLIENT_ID").then(|| "id".to_string());
        assert!(oauth_config_from(OAuthProvider::Google, id_only).is_none());
        let blank = |_: &str| Some("   ".to_string());
        assert!(oauth_config_from(OAuthProvider::Facebook, blank).is_none());
        // Both set → configured, default redirect URI applied.
        let both = |k: &str| match k {
            "FACEBOOK_APP_ID" => Some("app-id".to_string()),
            "FACEBOOK_APP_SECRET" => Some("app-secret".to_string()),
            _ => None,
        };
        let cfg = oauth_config_from(OAuthProvider::Facebook, both).unwrap();
        assert_eq!(
            cfg.redirect_uri,
            "https://nook.npcautomators.com/api/v1/auth/facebook/callback"
        );
    }

    #[tokio::test]
    async fn oauth_start_unconfigured_is_503_json() {
        let resp = oauth_start_response(
            OAuthProvider::Google,
            None,
            "test-secret-at-least-32-chars-long!!",
            1_700_000_000,
            None,
        );
        assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
        let body = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        assert_eq!(
            String::from_utf8(body.to_vec()).unwrap(),
            r#"{"error":"social_login_not_configured"}"#
        );
    }

    #[test]
    fn oauth_start_configured_redirects_to_provider_without_secret() {
        let cfg = OAuthConfig {
            client_id: "client-123".into(),
            client_secret: "super-secret-value".into(),
            redirect_uri: "https://nook.npcautomators.com/api/v1/auth/google/callback".into(),
        };
        let resp = oauth_start_response(
            OAuthProvider::Google,
            Some(cfg),
            "test-secret-at-least-32-chars-long!!",
            1_700_000_000,
            None,
        );
        assert_eq!(resp.status(), StatusCode::FOUND);
        let location = resp
            .headers()
            .get(axum::http::header::LOCATION)
            .unwrap()
            .to_str()
            .unwrap()
            .to_string();
        assert!(location.starts_with("https://accounts.google.com/o/oauth2/v2/auth?"));
        assert!(location.contains("client_id=client-123"));
        assert!(location.contains("response_type=code"));
        assert!(location.contains("scope=openid%20email%20profile"));
        assert!(location.contains("state="));
        assert!(!location.contains("super-secret-value"));
        // Browser-bound state: nonce cookie is set HttpOnly.
        let cookie = resp
            .headers()
            .get(axum::http::header::SET_COOKIE)
            .expect("oauth start must set the nonce cookie")
            .to_str()
            .unwrap()
            .to_string();
        assert!(cookie.starts_with("nook_oauth_nonce="), "{cookie}");
        assert!(cookie.contains("HttpOnly"), "{cookie}");
        assert!(cookie.contains("SameSite=Lax"), "{cookie}");
    }

    #[tokio::test]
    async fn social_user_find_or_create_links_by_email() {
        let (state, _dir) = test_state().await;
        // First social login creates a buyer account + identity row.
        let profile = SocialProfile {
            email: "Social@Example.com".into(),
            email_verified: true,
            name: Some("Social User".into()),
            provider_user_id: Some("google-sub-1".into()),
            avatar_url: Some("https://example.com/a.png".into()),
        };
        let created = find_or_create_social_user(&state, OAuthProvider::Google, &profile, &[])
            .await
            .unwrap();
        assert_eq!(created.email, "social@example.com");
        assert_eq!(created.role, ROLE_BUYER);
        assert_eq!(created.name, "Social User");
        let (avatar, updated_at): (Option<String>, Option<String>) =
            sqlx::query_as("SELECT avatar_url, updated_at FROM users WHERE id = ?")
                .bind(&created.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(avatar.as_deref(), Some("https://example.com/a.png"));
        assert!(updated_at.is_some(), "updated_at backfilled on insert");
        let identities: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_identities WHERE user_id = ? AND provider = 'google' \
             AND provider_user_id = 'google-sub-1'",
        )
        .bind(&created.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(identities, 1);
        // Second social login (same identity, changed email/name)
        // returns the SAME account — identity wins, no duplicate.
        let profile2 = SocialProfile {
            email: "renamed@example.com".into(),
            email_verified: true,
            name: Some("Other Name".into()),
            provider_user_id: Some("google-sub-1".into()),
            avatar_url: None,
        };
        let again = find_or_create_social_user(&state, OAuthProvider::Google, &profile2, &[])
            .await
            .unwrap();
        assert_eq!(again.id, created.id);
        assert_eq!(again.email, "social@example.com");
        assert_eq!(again.name, "Social User");
        let user_count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE email LIKE '%@example.com'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(user_count, 1);
        // Logical scan 2026-12-14: an existing password account must
        // NOT be linked/logged in via an UNVERIFIED Facebook email.
        let registered = register_user(&state, "linked@nook.test", TEST_PASSWORD, "Linked").await;
        let fb = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &SocialProfile {
                email: "linked@nook.test".into(),
                email_verified: false,
                name: Some("Linked".into()),
                provider_user_id: Some("fb-id-1".into()),
                avatar_url: None,
            },
            &[],
        )
        .await;
        assert!(matches!(fb, Err(ApiError::Conflict(_))), "{fb:?}");
        // A VERIFIED email (Google) still links the same account.
        let linked = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "linked@nook.test".into(),
                email_verified: true,
                name: Some("Linked".into()),
                provider_user_id: Some("google-linked-1".into()),
                avatar_url: None,
            },
            &[],
        )
        .await
        .unwrap();
        assert_eq!(linked.id, registered.user.id);
        // Facebook with a NEW email still creates its own account.
        let fb_new = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &SocialProfile {
                email: "fbnew@nook.test".into(),
                email_verified: false,
                name: Some("Fb New".into()),
                provider_user_id: Some("fb-id-2".into()),
                avatar_url: None,
            },
            &[],
        )
        .await
        .unwrap();
        assert_eq!(fb_new.email, "fbnew@nook.test");
        // P1-9 claim semantics: the password account was email-
        // UNVERIFIED, so the verified Google login claimed it and
        // the pre-claim password no longer works (a password
        // squatter must not survive the owner's Google claim). The
        // owner can set a fresh password from the Google session.
        let login_err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "linked@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(login_err, ApiError::Unauthorized(_)),
            "{login_err:?}"
        );
        assert!(email_is_verified(&state.pool, &registered.user.id)
            .await
            .unwrap());
        // The issued social JWT is the normal session token shape.
        let token = issue_token(&state, &created).unwrap();
        let claims = decode_token(&token, &state.jwt_secret).unwrap();
        assert_eq!(claims.sub, created.id);
        assert_eq!(claims.role, ROLE_BUYER);
    }

    #[tokio::test]
    async fn admin_allowlist_google_verified_becomes_admin() {
        let (state, _dir) = test_state().await;
        let allow = vec!["boss@nook.test".to_string()];
        // Brand-new allowlisted Google user: admin + buyer roles,
        // JWT carries admin.
        let profile = SocialProfile {
            email: " Boss@Nook.Test ".into(),
            email_verified: true,
            name: Some("Boss".into()),
            provider_user_id: Some("google-boss".into()),
            avatar_url: None,
        };
        let created = find_or_create_social_user(&state, OAuthProvider::Google, &profile, &allow)
            .await
            .unwrap();
        assert_eq!(created.role, ROLE_ADMIN);
        let roles: Vec<String> =
            sqlx::query_scalar("SELECT role FROM user_roles WHERE user_id = ? ORDER BY role")
                .bind(&created.id)
                .fetch_all(&state.pool)
                .await
                .unwrap();
        assert_eq!(roles, vec!["admin".to_string(), "buyer".to_string()]);
        let token = issue_token(&state, &created).unwrap();
        assert_eq!(
            decode_token(&token, &state.jwt_secret).unwrap().role,
            ROLE_ADMIN
        );
        // Repeat login via known identity stays admin, no duplicate.
        let again = find_or_create_social_user(&state, OAuthProvider::Google, &profile, &allow)
            .await
            .unwrap();
        assert_eq!(again.id, created.id);
        assert_eq!(again.role, ROLE_ADMIN);

        // Existing password account with the allowlisted email is
        // promoted on verified Google login (same account, not a dup).
        let reg = register_user(&state, "second@nook.test", TEST_PASSWORD, "Second").await;
        assert_eq!(reg.user.role, ROLE_BUYER);
        let promoted = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "second@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-second".into()),
                avatar_url: None,
            },
            &vec!["second@nook.test".to_string()],
        )
        .await
        .unwrap();
        assert_eq!(promoted.id, reg.user.id);
        assert_eq!(promoted.role, ROLE_ADMIN);
    }

    #[tokio::test]
    async fn admin_allowlist_rejects_others_unverified_and_facebook() {
        let (state, _dir) = test_state().await;
        let allow = vec!["boss@nook.test".to_string()];
        // Non-allowlisted verified Google user stays buyer.
        let other = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "other@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-other".into()),
                avatar_url: None,
            },
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(other.role, ROLE_BUYER);
        // Allowlisted email but UNVERIFIED: no admin.
        let unverified = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "boss@nook.test".into(),
                email_verified: false,
                name: None,
                provider_user_id: Some("google-unverified".into()),
                avatar_url: None,
            },
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(unverified.role, ROLE_BUYER);
        // Facebook with the allowlisted email: never admin.
        let fb = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &SocialProfile {
                email: "boss2@nook.test".into(),
                email_verified: false,
                name: None,
                provider_user_id: Some("fb-boss".into()),
                avatar_url: None,
            },
            &vec!["boss2@nook.test".to_string()],
        )
        .await
        .unwrap();
        assert_eq!(fb.role, ROLE_BUYER);
        // No allowlist configured: nobody becomes admin.
        let none = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "boss3@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-boss3".into()),
                avatar_url: None,
            },
            &[],
        )
        .await
        .unwrap();
        assert_eq!(none.role, ROLE_BUYER);
        let admins: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM users WHERE role = 'admin'")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(admins, 0);
    }

    #[test]
    fn oauth_state_return_to_admin_roundtrip() {
        let secret = "test-secret-at-least-32-chars-long!!";
        let now = 1_700_000_000;
        let state = sign_oauth_state(
            OAuthProvider::Google,
            secret,
            now,
            Some("admin"),
            "test-nonce",
        )
        .unwrap();
        assert_eq!(
            verify_oauth_state(OAuthProvider::Google, &state, secret, now)
                .unwrap()
                .0,
            Some("admin".to_string())
        );
        assert_eq!(
            oauth_return_origin(Some("admin")),
            "https://admin-nook.npcautomators.com"
        );
        assert_eq!(
            oauth_return_origin(Some("affiliate")),
            "https://affiliate-nook.npcautomators.com"
        );
        // Anything else falls back to the storefront origin.
        assert_eq!(
            oauth_return_origin(Some("https://evil.example")),
            FRONTEND_ORIGIN
        );
        assert_eq!(oauth_return_origin(None), FRONTEND_ORIGIN);
        let plain =
            sign_oauth_state(OAuthProvider::Google, secret, now, None, "test-nonce").unwrap();
        assert_eq!(
            verify_oauth_state(OAuthProvider::Google, &plain, secret, now)
                .unwrap()
                .0,
            None
        );
    }

    // ---- Admin OTP second factor (2026-12-11) ----

    #[derive(Default)]
    struct MockMailer {
        sent: Mutex<Vec<(String, String)>>,
        fail: bool,
    }

    #[async_trait::async_trait]
    impl OtpMailer for MockMailer {
        async fn send_otp(
            &self,
            recipient: &str,
            code: &str,
        ) -> std::result::Result<(), &'static str> {
            if self.fail {
                return Err("otp_mail_send_failed");
            }
            self.sent
                .lock()
                .unwrap()
                .push((recipient.to_string(), code.to_string()));
            Ok(())
        }
    }

    async fn otp_admin_user(state: &AppState) -> User {
        find_or_create_social_user(
            state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "namikazeminato11318@gmail.com".into(),
                email_verified: true,
                name: Some("Admin".into()),
                provider_user_id: Some("google-admin-otp".into()),
                avatar_url: None,
            },
            &vec!["namikazeminato11318@gmail.com".to_string()],
        )
        .await
        .unwrap()
    }

    #[test]
    fn admin_allowlist_parses_comma_list() {
        assert_eq!(
            parse_admin_allowlist(Some(
                " NamikazeMinato11318@Gmail.com , myeasin985@gmail.com "
            )),
            vec![
                "namikazeminato11318@gmail.com".to_string(),
                "myeasin985@gmail.com".to_string()
            ]
        );
        // Single address (old env format) still works.
        assert_eq!(
            parse_admin_allowlist(Some("boss@nook.test")),
            vec!["boss@nook.test".to_string()]
        );
        // Unset/empty/invalid entry: nobody (fail closed).
        assert!(parse_admin_allowlist(None).is_empty());
        assert!(parse_admin_allowlist(Some("  ")).is_empty());
        assert!(parse_admin_allowlist(Some("boss@nook.test,not-an-email")).is_empty());
    }

    #[tokio::test]
    async fn second_allowlisted_admin_otp_goes_to_own_email() {
        let (state, _dir) = test_state().await;
        let allow =
            parse_admin_allowlist(Some("namikazeminato11318@gmail.com,myeasin985@gmail.com"));
        let admin = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: " Myeasin985@Gmail.com ".into(),
                email_verified: true,
                name: Some("Myeasin".into()),
                provider_user_id: Some("google-myeasin".into()),
                avatar_url: None,
            },
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(admin.role, ROLE_ADMIN);
        let mailer = MockMailer::default();
        let now = chrono::Utc::now().timestamp();
        issue_admin_otp(&state, &mailer, &admin.id, &admin.email, now)
            .await
            .unwrap();
        let sent = mailer.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "myeasin985@gmail.com");
        assert_ne!(sent[0].0, "npcautomators007@gmail.com");
        // Resend also lands in the same admin's own inbox.
        let pending = sign_admin_otp_pending(&state, &admin, now).unwrap();
        admin_otp_resend_core(
            &state,
            &mailer,
            &pending,
            &allow,
            now + OTP_RESEND_COOLDOWN_SECS + 1,
        )
        .await
        .unwrap();
        let sent = mailer.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 2);
        assert!(sent.iter().all(|(to, _)| to == "myeasin985@gmail.com"));
        // And the resent code verifies for this admin.
        assert!(admin_otp_verify_core(
            &state,
            &pending,
            &sent[1].1,
            &allow,
            now + OTP_RESEND_COOLDOWN_SECS + 2,
        )
        .await
        .is_ok());
        // A non-allowlisted verified Google user is not admin and
        // gets no OTP challenge step.
        let other = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "stranger@gmail.com".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-stranger".into()),
                avatar_url: None,
            },
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(other.role, ROLE_BUYER);
    }

    #[test]
    fn admin_login_step_gating() {
        // Admin + verified Google + configured OTP -> challenge.
        assert_eq!(
            admin_login_step(true, true, true),
            AdminLoginStep::OtpChallenge
        );
        // FAIL-CLOSED (P1-11): admin + no mailer config -> denied,
        // never a full token.
        assert_eq!(admin_login_step(true, true, false), AdminLoginStep::Deny);
        // Admin via Facebook/unverified -> denied even with mailer.
        assert_eq!(admin_login_step(true, false, true), AdminLoginStep::Deny);
        assert_eq!(admin_login_step(true, false, false), AdminLoginStep::Deny);
        // Everyone else is never challenged.
        assert_eq!(
            admin_login_step(false, true, true),
            AdminLoginStep::FullToken
        );
        assert_eq!(
            admin_login_step(false, false, false),
            AdminLoginStep::FullToken
        );
    }

    #[tokio::test]
    async fn admin_otp_issue_verify_and_recipient_is_own_email() {
        let (state, _dir) = test_state().await;
        let admin = otp_admin_user(&state).await;
        assert_eq!(admin.role, ROLE_ADMIN);
        let mailer = MockMailer::default();
        let now = chrono::Utc::now().timestamp();
        issue_admin_otp(&state, &mailer, &admin.id, &admin.email, now)
            .await
            .unwrap();
        let sent = mailer.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        // ONLY the admin's own email — never the old shared inbox.
        assert_eq!(sent[0].0, "namikazeminato11318@gmail.com");
        assert_ne!(sent[0].0, "npcautomators007@gmail.com");
        let code = sent[0].1.clone();
        assert_eq!(code.len(), 6);
        // DB holds a hash, never the code.
        let stored: String =
            sqlx::query_scalar("SELECT code_hash FROM admin_login_otps WHERE user_id = ?")
                .bind(&admin.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_ne!(stored, code);
        assert!(stored.starts_with("$argon2"));

        let pending = sign_admin_otp_pending(&state, &admin, now).unwrap();
        // Pending token is NOT a bearer token: wrong audience.
        assert!(decode_token(&pending, &state.jwt_secret).is_err());

        let auth = admin_otp_verify_core(
            &state,
            &pending,
            &code,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + 10,
        )
        .await
        .unwrap();
        assert_eq!(auth.user.id, admin.id);
        let claims = decode_token(&auth.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.role, ROLE_ADMIN);
        assert_eq!(claims.scope.as_deref(), Some(ADMIN_OTP_VERIFIED_SCOPE));

        // Single-use: replaying the same code fails.
        let replay = admin_otp_verify_core(
            &state,
            &pending,
            &code,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + 20,
        )
        .await;
        assert!(replay.is_err(), "consumed code must not verify twice");
    }

    #[tokio::test]
    async fn admin_otp_wrong_attempts_lock_and_expiry() {
        let (state, _dir) = test_state().await;
        let admin = otp_admin_user(&state).await;
        let mailer = MockMailer::default();
        let now = chrono::Utc::now().timestamp();
        issue_admin_otp(&state, &mailer, &admin.id, &admin.email, now)
            .await
            .unwrap();
        let code = mailer.sent.lock().unwrap()[0].1.clone();
        let wrong = if code == "000000" { "111111" } else { "000000" };
        let pending = sign_admin_otp_pending(&state, &admin, now).unwrap();
        for i in 0..OTP_MAX_ATTEMPTS {
            let err = admin_otp_verify_core(
                &state,
                &pending,
                wrong,
                &vec!["namikazeminato11318@gmail.com".to_string()],
                now + i,
            )
            .await
            .unwrap_err();
            if i + 1 == OTP_MAX_ATTEMPTS {
                assert!(
                    matches!(err, ApiError::TooManyRequests(..)),
                    "5th wrong attempt locks: {err:?}"
                );
            }
        }
        // Even the correct code is dead after the lock.
        assert!(admin_otp_verify_core(
            &state,
            &pending,
            &code,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + 30,
        )
        .await
        .is_err());

        // Expiry: fresh code, verified after its 5 minutes.
        let mailer2 = MockMailer::default();
        issue_admin_otp(&state, &mailer2, &admin.id, &admin.email, now + 100)
            .await
            .unwrap();
        let code2 = mailer2.sent.lock().unwrap()[0].1.clone();
        let pending2 = sign_admin_otp_pending(&state, &admin, now + 100).unwrap();
        let err = admin_otp_verify_core(
            &state,
            &pending2,
            &code2,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + 100 + OTP_TTL_SECS + 1,
        )
        .await
        .unwrap_err();
        assert!(format!("{err:?}").contains("expired"), "{err:?}");
    }

    #[tokio::test]
    async fn admin_otp_resend_cooldown_and_invalidates_old() {
        let (state, _dir) = test_state().await;
        let admin = otp_admin_user(&state).await;
        let mailer = MockMailer::default();
        let now = chrono::Utc::now().timestamp();
        issue_admin_otp(&state, &mailer, &admin.id, &admin.email, now)
            .await
            .unwrap();
        let old_code = mailer.sent.lock().unwrap()[0].1.clone();
        let pending = sign_admin_otp_pending(&state, &admin, now).unwrap();
        // Inside the 60 s cooldown: 429, nothing sent.
        let err = admin_otp_resend_core(
            &state,
            &mailer,
            &pending,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + 10,
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)), "{err:?}");
        assert_eq!(mailer.sent.lock().unwrap().len(), 1);
        // After cooldown: new code to the same admin's own email.
        admin_otp_resend_core(
            &state,
            &mailer,
            &pending,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + OTP_RESEND_COOLDOWN_SECS + 1,
        )
        .await
        .unwrap();
        let sent = mailer.sent.lock().unwrap().clone();
        assert_eq!(sent.len(), 2);
        assert!(sent
            .iter()
            .all(|(to, _)| to == "namikazeminato11318@gmail.com"));
        let new_code = sent[1].1.clone();
        // Old code invalidated (unless the RNG repeated it).
        if old_code != new_code {
            assert!(admin_otp_verify_core(
                &state,
                &pending,
                &old_code,
                &vec!["namikazeminato11318@gmail.com".to_string()],
                now + OTP_RESEND_COOLDOWN_SECS + 2,
            )
            .await
            .is_err());
        }
        assert!(admin_otp_verify_core(
            &state,
            &pending,
            &new_code,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + OTP_RESEND_COOLDOWN_SECS + 3,
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn admin_otp_pending_rejected_and_send_failure_invalidates() {
        let (state, _dir) = test_state().await;
        let admin = otp_admin_user(&state).await;
        let now = chrono::Utc::now().timestamp();
        let pending = sign_admin_otp_pending(&state, &admin, now).unwrap();
        // Extractor path: pending as Bearer must not authenticate.
        let req = Request::builder()
            .header(AUTHORIZATION, format!("Bearer {pending}"))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        assert!(
            AuthUser::from_request_parts(&mut parts, &state)
                .await
                .is_err(),
            "pending token must never authenticate an API call"
        );
        // Expired pending / wrong allowlist are rejected too.
        assert!(admin_otp_pending_user(
            &state,
            &pending,
            &vec!["namikazeminato11318@gmail.com".to_string()],
            now + OTP_PENDING_TTL_SECS + 1,
        )
        .await
        .is_err());
        assert!(admin_otp_pending_user(
            &state,
            &pending,
            &vec!["other@nook.test".to_string()],
            now
        )
        .await
        .is_err());
        assert!(admin_otp_pending_user(&state, &pending, &[], now)
            .await
            .is_err());
        // Send failure: no verifiable code is left behind.
        let failing = MockMailer {
            sent: Mutex::new(Vec::new()),
            fail: true,
        };
        assert!(
            issue_admin_otp(&state, &failing, &admin.id, &admin.email, now)
                .await
                .is_err()
        );
        let live: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_login_otps WHERE user_id = ? AND consumed_at IS NULL",
        )
        .bind(&admin.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(live, 0);
    }

    #[tokio::test]
    async fn non_admin_login_unaffected_by_otp() {
        let (state, _dir) = test_state().await;
        let buyer = register_user(&state, "buyer@nook.test", TEST_PASSWORD, "Buyer").await;
        let claims = decode_token(&buyer.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.role, ROLE_BUYER);
        assert_eq!(claims.scope, None);
        let live_otps: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM admin_login_otps")
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert_eq!(live_otps, 0);
    }
    #[test]
    fn attempt_tracker_reservation_blocks_concurrent_burst() {
        // Logical scan 2026-12-14: 5 in-flight reservations exhaust
        // the budget; the 6th concurrent guess is refused before
        // any failure is recorded.
        let mut tracker = AttemptTracker::with_limits(5, Duration::from_secs(900));
        let keys = vec!["email:burst@nook.test".to_string()];
        for _ in 0..5 {
            assert!(tracker.try_reserve(&keys).is_ok());
        }
        assert!(tracker.try_reserve(&keys).is_err());
        // Settling one as a failure keeps the budget spent.
        tracker.release_reservation(&keys[0]);
        tracker.record_failure(&keys[0]);
        assert!(tracker.try_reserve(&keys).is_err());
        // Releasing the rest + clearing failures frees it again.
        for _ in 0..4 {
            tracker.release_reservation(&keys[0]);
        }
        tracker.clear_failures(&keys[0]);
        assert!(tracker.try_reserve(&keys).is_ok());
    }

    #[tokio::test]
    async fn register_validation_errors_do_not_lock_out_victim() {
        let (state, _dir) = test_state().await;
        register_user(&state, "victim@nook.test", TEST_PASSWORD, "Victim").await;
        // 6 junk register calls with the victim's email (bad password
        // policy / bad phone / empty name): none may count.
        for _ in 0..6 {
            let err = register(
                state_arg(&state),
                None,
                Json(RegisterRequest {
                    email: "victim@nook.test".into(),
                    password: "short".into(),
                    name: "Junk".into(),
                    phone: Some("abc".into()),
                }),
            )
            .await
            .unwrap_err();
            assert!(matches!(err, ApiError::BadRequest(_)));
        }
        // Victim can still log in with the correct password.
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "victim@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn password_reset_response_is_not_an_enumeration_oracle() {
        let (state, _dir) = test_state().await;
        register_user(&state, "mailreset@nook.test", TEST_PASSWORD, "Mail").await;
        // Known account: response is the constant neutral shape
        // (scan 2026-12-18 — email_sent was an enumeration oracle);
        // the token goes only in the email body, and it works.
        let captured: std::sync::Arc<Mutex<Vec<(String, String)>>> =
            std::sync::Arc::new(Mutex::new(Vec::new()));
        let cap = captured.clone();
        let Json(body) = request_password_reset_core(
            &state,
            None,
            PasswordResetRequest {
                email: "mailreset@nook.test".into(),
            },
            move |to, text, _html| {
                let cap = cap.clone();
                async move {
                    cap.lock().unwrap().push((to, text));
                    Ok(())
                }
            },
        )
        .await
        .unwrap();
        assert!(!body.data.email_sent);
        assert_eq!(body.data.email_delivery, "queued_if_account_exists");
        // Send runs in the background now; wait for capture.
        for _ in 0..100 {
            if !captured.lock().unwrap().is_empty() {
                break;
            }
            tokio::task::yield_now().await;
        }
        let sent = captured.lock().unwrap().clone();
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0].0, "mailreset@nook.test");
        let token = sent[0]
            .1
            .split("Reset token: ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .to_string();
        assert!(!serde_json::to_string(&body.data).unwrap().contains(&token));
        let Json(ok) = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "mailreset@nook.test".into(),
                token,
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(ok.data.ok);
        // Unknown email: identical shape, sender never called.
        let Json(body) = request_password_reset_core(
            &state,
            None,
            PasswordResetRequest {
                email: "nobody-reset@nook.test".into(),
            },
            |_, _, _| async { panic!("must not send for unknown email") },
        )
        .await
        .unwrap();
        assert!(!body.data.email_sent);
        assert_eq!(body.data.email_delivery, "queued_if_account_exists");
        // Mailer failure: same neutral shape (no oracle either way).
        let Json(body) = request_password_reset_core(
            &state,
            None,
            PasswordResetRequest {
                email: "mailreset@nook.test".into(),
            },
            |_, _, _| async { Err("mail_send_failed") },
        )
        .await
        .unwrap();
        assert!(!body.data.email_sent);
        assert_eq!(body.data.email_delivery, "queued_if_account_exists");
    }

    #[tokio::test]
    async fn social_only_set_password_and_delete_paths() {
        let (state, _dir) = test_state().await;
        let social = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "socialonly@nook.test".into(),
                email_verified: true,
                name: Some("Social Only".into()),
                provider_user_id: Some("google-social-only".into()),
                avatar_url: None,
            },
            &[],
        )
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: social.id.clone(),
            email: social.email.clone(),
            role: "buyer".into(),
        };
        // Batch A: bearer token alone cannot set a password.
        assert!(set_password(
            auth.clone(),
            state_arg(&state),
            Json(SetPasswordRequest {
                new_password: TEST_PASSWORD.into(),
                otp_code: None,
            }),
        )
        .await
        .is_err());
        // With a fresh emailed OTP it works, then password login works.
        seed_account_otp(&state, &social.id, "123456").await;
        set_password(
            auth.clone(),
            state_arg(&state),
            Json(SetPasswordRequest {
                new_password: TEST_PASSWORD.into(),
                otp_code: Some("123456".into()),
            }),
        )
        .await
        .unwrap();
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "socialonly@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .is_ok());
        // Second set-password refused; empty-password delete refused now.
        assert!(set_password(
            auth.clone(),
            state_arg(&state),
            Json(SetPasswordRequest {
                new_password: TEST_NEW_PASSWORD.into(),
                otp_code: None,
            }),
        )
        .await
        .map(|_| ())
        .is_err());
        assert!(delete_account(
            auth.clone(),
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: String::new(),
                otp_code: None,
            }),
        )
        .await
        .map(|_| ())
        .is_err());
        // A fresh social-only account CAN delete with OTP re-auth.
        let social2 = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "socialdel@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-social-del".into()),
                avatar_url: None,
            },
            &[],
        )
        .await
        .unwrap();
        // Batch A: no-password delete needs a fresh emailed OTP.
        assert!(delete_account(
            AuthUser {
                user_id: social2.id.clone(),
                email: social2.email.clone(),
                role: "buyer".into(),
            },
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: String::new(),
                otp_code: None,
            }),
        )
        .await
        .is_err());
        seed_account_otp(&state, &social2.id, "123456").await;
        let Json(res) = delete_account(
            AuthUser {
                user_id: social2.id.clone(),
                email: social2.email.clone(),
                role: "buyer".into(),
            },
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: String::new(),
                otp_code: Some("123456".into()),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
    }

    #[tokio::test]
    async fn delete_account_affiliate_with_kyc_and_referrals() {
        let (state, _dir) = test_state().await;
        let me = register_user(&state, "affdel@nook.test", TEST_PASSWORD, "Aff").await;
        let other = register_user(&state, "affother@nook.test", TEST_PASSWORD, "Other").await;
        for (id, uid, code) in [
            ("aff-me", me.user.id.as_str(), "NK-AF-ME"),
            ("aff-other", other.user.id.as_str(), "NK-AF-OTHER"),
        ] {
            sqlx::query(
                "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
                 VALUES (?, ?, 'A', 'a@nook.test', 'fb', ?, 'approved')",
            )
            .bind(id)
            .bind(uid)
            .bind(code)
            .execute(&state.pool)
            .await
            .unwrap();
        }
        sqlx::query(
            "INSERT INTO affiliate_kyc (affiliate_id, full_name, nid_number, phone, payment_kind, payment_account) \
             VALUES ('aff-me', 'Aff', '123', '01712345678', 'bkash', '01712345678')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "UPDATE affiliates SET referred_by_affiliate_id = 'aff-me' WHERE id = 'aff-other'",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliate_referrals (id, referrer_affiliate_id, referred_affiliate_id) \
             VALUES ('ref-1', 'aff-me', 'aff-other')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        // Previously FK 787 -> 500.
        let Json(res) = delete_account(
            AuthUser {
                user_id: me.user.id.clone(),
                email: me.user.email.clone(),
                role: "buyer".into(),
            },
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: TEST_PASSWORD.into(),
                otp_code: None,
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
        let referred_by: Option<String> = sqlx::query_scalar(
            "SELECT referred_by_affiliate_id FROM affiliates WHERE id = 'aff-other'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(referred_by, None);
    }

    #[tokio::test]
    async fn last_admin_cannot_delete_self() {
        let (state, _dir) = test_state().await;
        let allow = vec!["onlyadmin@nook.test".to_string()];
        let admin = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "onlyadmin@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-only-admin".into()),
                avatar_url: None,
            },
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(admin.role, ROLE_ADMIN);
        seed_account_otp(&state, &admin.id, "123456").await;
        let err = delete_account(
            AuthUser {
                user_id: admin.id.clone(),
                email: admin.email.clone(),
                role: "admin".into(),
            },
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: String::new(),
                otp_code: Some("123456".into()),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)), "{err:?}");
        // With a second admin present, deletion is allowed.
        let allow2 = vec!["secondadmin@nook.test".to_string()];
        find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "secondadmin@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-second-admin".into()),
                avatar_url: None,
            },
            &allow2,
        )
        .await
        .unwrap();
        seed_account_otp(&state, &admin.id, "123456").await;
        let Json(res) = delete_account(
            AuthUser {
                user_id: admin.id.clone(),
                email: admin.email.clone(),
                role: "admin".into(),
            },
            state_arg(&state),
            None,
            Json(DeleteAccountRequest {
                password: String::new(),
                otp_code: Some("123456".into()),
            }),
        )
        .await
        .unwrap();
        assert!(res.data.deleted);
    }

    #[tokio::test]
    async fn admin_otp_pending_single_use_and_concurrent_attempts_capped() {
        let (state, _dir) = test_state().await;
        let admin = otp_admin_user(&state).await;
        let allow = vec!["namikazeminato11318@gmail.com".to_string()];
        let mailer = MockMailer::default();
        let now = chrono::Utc::now().timestamp();
        issue_admin_otp(&state, &mailer, &admin.id, &admin.email, now)
            .await
            .unwrap();
        let code = mailer.sent.lock().unwrap()[0].1.clone();
        let wrong = if code == "000000" { "111111" } else { "000000" };
        let pending = sign_admin_otp_pending(&state, &admin, now).unwrap();
        // 10 concurrent wrong guesses: attempts never exceed the cap.
        let mut handles = Vec::new();
        for _ in 0..10 {
            let st = state.clone();
            let pend = pending.clone();
            let allow_c = allow.clone();
            handles.push(tokio::spawn(async move {
                admin_otp_verify_core(&st, &pend, wrong, &allow_c, now + 1).await
            }));
        }
        for h in handles {
            assert!(h.await.unwrap().is_err());
        }
        let attempts: i64 =
            sqlx::query_scalar("SELECT MAX(attempts) FROM admin_login_otps WHERE user_id = ?")
                .bind(&admin.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(attempts, OTP_MAX_ATTEMPTS);
        // Fresh code + pending: verify once, then the SAME pending
        // token can neither resend nor verify again.
        let mailer2 = MockMailer::default();
        issue_admin_otp(&state, &mailer2, &admin.id, &admin.email, now + 100)
            .await
            .unwrap();
        let code2 = mailer2.sent.lock().unwrap()[0].1.clone();
        let pending2 = sign_admin_otp_pending(&state, &admin, now + 100).unwrap();
        assert!(
            admin_otp_verify_core(&state, &pending2, &code2, &allow, now + 101)
                .await
                .is_ok()
        );
        assert!(admin_otp_resend_core(
            &state,
            &mailer2,
            &pending2,
            &allow,
            now + 100 + OTP_RESEND_COOLDOWN_SECS + 1,
        )
        .await
        .is_err());
        assert!(
            admin_otp_verify_core(&state, &pending2, &code2, &allow, now + 102)
                .await
                .is_err()
        );
    }

    // ---- P1-9 / P1-11 / P1-15 (security scan 2026-12-16) ----

    fn fb_profile(email: &str, id: &str) -> SocialProfile {
        SocialProfile {
            email: email.into(),
            email_verified: false,
            name: Some("Fb User".into()),
            provider_user_id: Some(id.into()),
            avatar_url: None,
        }
    }

    fn google_profile(email: &str, id: &str) -> SocialProfile {
        SocialProfile {
            email: email.into(),
            email_verified: true,
            name: Some("Google User".into()),
            provider_user_id: Some(id.into()),
            avatar_url: None,
        }
    }

    #[tokio::test]
    async fn facebook_squat_google_claim_unlinks_facebook() {
        let (state, _dir) = test_state().await;
        // Attacker Facebook-first squats the victim's email.
        let squat = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &fb_profile("victim@nook.test", "fb-attacker"),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(squat.role, ROLE_BUYER);
        assert!(
            !email_is_verified(&state.pool, &squat.id).await.unwrap(),
            "FB-first account must be email-unverified"
        );
        assert!(
            crate::auth::require_email_verified(&state.pool, &squat.id)
                .await
                .is_err(),
            "unverified account must fail the money-role gate"
        );
        // Real owner arrives with verified Google: claim, same
        // account row, Facebook identity revoked.
        let claimed = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &google_profile("victim@nook.test", "google-victim"),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(claimed.id, squat.id);
        assert!(email_is_verified(&state.pool, &claimed.id).await.unwrap());
        let fb_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_identities WHERE user_id = ? AND provider = 'facebook'",
        )
        .bind(&claimed.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(fb_rows, 0, "FB identity must not survive the claim");
        // Attacker FB login no longer works: identity gone and the
        // unverified-email link path conflicts.
        let relogin = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &fb_profile("victim@nook.test", "fb-attacker"),
            &[],
        )
        .await;
        assert!(matches!(relogin, Err(ApiError::Conflict(_))), "{relogin:?}");
        // Owner Google login still works (known identity).
        let again = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &google_profile("victim@nook.test", "google-victim"),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(again.id, claimed.id);
    }

    #[tokio::test]
    async fn facebook_squat_register_claim_token_unlinks_facebook() {
        let (state, _dir) = test_state().await;
        let squat = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &fb_profile("claimme@nook.test", "fb-squatter-2"),
            &[],
        )
        .await
        .unwrap();
        // Owner tries to register: not a dead-end 409 — a claim
        // token is emailed to the inbox (mailer unconfigured in
        // tests, token row still issued).
        let err = register(
            state_arg(&state),
            None,
            Json(RegisterRequest {
                email: "claimme@nook.test".into(),
                password: TEST_PASSWORD.into(),
                name: "Owner".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        match &err {
            ApiError::Conflict(msg) => assert!(msg.contains("claim"), "{msg}"),
            other => panic!("expected claim conflict, got {other:?}"),
        }
        let claim_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM email_verification_tokens              WHERE user_id = ? AND purpose = 'claim' AND used_at IS NULL",
        )
        .bind(&squat.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(claim_rows, 1);
        // Confirm with a fresh raw token (the emailed one is hashed
        // at rest; tests mint their own through the same issuer).
        sqlx::query("DELETE FROM email_verification_tokens WHERE user_id = ?")
            .bind(&squat.id)
            .execute(&state.pool)
            .await
            .unwrap();
        let raw = create_email_verification_token(&state.pool, &squat.id, "claim")
            .await
            .unwrap()
            .expect("token issued");
        // Claim without a new password is refused.
        let err = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "claimme@nook.test".into(),
                token: raw.clone(),
                new_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let out = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "claimme@nook.test".into(),
                token: raw.clone(),
                new_password: Some(TEST_NEW_PASSWORD.into()),
            }),
        )
        .await
        .unwrap();
        assert!(out.0.data.claimed && out.0.data.email_verified);
        let fb_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_identities WHERE user_id = ? AND provider = 'facebook'",
        )
        .bind(&squat.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(fb_rows, 0, "FB identity must not survive the claim");
        // Token is single-use.
        let replay = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "claimme@nook.test".into(),
                token: raw,
                new_password: Some(TEST_PASSWORD.into()),
            }),
        )
        .await;
        assert!(
            matches!(replay, Err(ApiError::Unauthorized(_))),
            "{replay:?}"
        );
        // Owner password login works; attacker FB login does not.
        let logged = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "claimme@nook.test".into(),
                password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert_eq!(logged.0.data.user.id, squat.id);
        let relogin = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &fb_profile("claimme@nook.test", "fb-squatter-2"),
            &[],
        )
        .await;
        assert!(matches!(relogin, Err(ApiError::Conflict(_))), "{relogin:?}");
    }

    #[tokio::test]
    async fn email_verification_gate_grandfather_and_confirm() {
        let (state, _dir) = test_state().await;
        // New password registration: unverified, gate closed.
        let created = register_user(&state, "gate@nook.test", TEST_PASSWORD, "Gate").await;
        assert!(!email_is_verified(&state.pool, &created.user.id)
            .await
            .unwrap());
        assert!(
            crate::auth::require_email_verified(&state.pool, &created.user.id)
                .await
                .is_err()
        );
        // Verify-token confirm on an UNVERIFIED account is a claim
        // (scan 2026-12-18 P1#1): new password required, pre-claim
        // credentials revoked, gate opens for the claimant.
        sqlx::query("DELETE FROM email_verification_tokens WHERE user_id = ?")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        let raw = create_email_verification_token(&state.pool, &created.user.id, "verify")
            .await
            .unwrap()
            .unwrap();
        let out = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "gate@nook.test".into(),
                token: raw,
                new_password: Some(TEST_NEW_PASSWORD.into()),
            }),
        )
        .await
        .unwrap();
        assert!(out.0.data.claimed && out.0.data.email_verified);
        crate::auth::require_email_verified(&state.pool, &created.user.id)
            .await
            .unwrap();
        let _ = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "gate@nook.test".into(),
                password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        // Grandfathered: pre-cutoff account with no row = verified
        // (the existing live users).
        let old = register_user(&state, "old@nook.test", TEST_PASSWORD, "Old").await;
        sqlx::query("DELETE FROM user_email_verification WHERE user_id = ?")
            .bind(&old.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE users SET created_at = '2026-12-01 00:00:00' WHERE id = ?")
            .bind(&old.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        assert!(email_is_verified(&state.pool, &old.user.id).await.unwrap());
        // Post-cutoff account with no row = unverified (fail
        // closed for creation paths that forget the row).
        let future = register_user(&state, "future@nook.test", TEST_PASSWORD, "Future").await;
        sqlx::query("DELETE FROM user_email_verification WHERE user_id = ?")
            .bind(&future.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query("UPDATE users SET created_at = '2027-01-01 00:00:00' WHERE id = ?")
            .bind(&future.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        assert!(!email_is_verified(&state.pool, &future.user.id)
            .await
            .unwrap());
    }

    #[tokio::test]
    async fn verify_token_confirm_on_unverified_is_claim_and_cleans_up() {
        // Scan 2026-12-18 P1#1: squatter (Facebook) triggers a
        // `verify` token; the inbox owner confirming it must CLAIM —
        // squatter identity/store/payout/granted-admin must not
        // survive, and the slug must be freed for re-registration.
        let (state, _dir) = test_state().await;
        let squat = find_or_create_social_user(
            &state,
            OAuthProvider::Facebook,
            &fb_profile("verifyclaim@nook.test", "fb-squatter-verify"),
            &[],
        )
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status, payout_method, payout_account, rep_id, tax_number, phone) \
             VALUES ('store-preclaim', ?, 'Squat Store', 'squat-store', 'active', 'bkash', '01700000000', 'REP-1', 'TAX-1', '01700000000')",
        )
        .bind(&squat.id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO affiliates (id, user_id, name, email, channel, code, status) \
             VALUES ('aff-preclaim', ?, 'Squat', 'verifyclaim@nook.test', 'yt', 'SQUATCODE', 'approved')",
        )
        .bind(&squat.id)
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO admin_access_overrides (email, state) VALUES ('verifyclaim@nook.test', 'granted')",
        )
        .execute(&state.pool)
        .await
        .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, 'seller')")
            .bind(&squat.id)
            .execute(&state.pool)
            .await
            .unwrap();
        let raw = create_email_verification_token(&state.pool, &squat.id, "verify")
            .await
            .unwrap()
            .expect("verify token issued");
        // No new password: refused (a bare verify would keep the
        // squatter's credentials alive).
        let err = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "verifyclaim@nook.test".into(),
                token: raw.clone(),
                new_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        let out = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "verifyclaim@nook.test".into(),
                token: raw,
                new_password: Some(TEST_NEW_PASSWORD.into()),
            }),
        )
        .await
        .unwrap();
        assert!(out.0.data.claimed && out.0.data.email_verified);
        let fb_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_identities WHERE user_id = ? AND provider = 'facebook'",
        )
        .bind(&squat.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(
            fb_rows, 0,
            "FB identity must not survive a verify-confirm claim"
        );
        let (owner, status, payout, slug): (Option<String>, String, Option<String>, String) =
            sqlx::query_as(
                "SELECT owner_user_id, status, payout_account, slug FROM stores WHERE id = 'store-preclaim'",
            )
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert!(owner.is_none() && status == "suspended" && payout.is_none());
        assert_ne!(slug, "squat-store", "slug must be freed for the owner");
        // Fix-wave-2 orphan residual: duplicate-identity keys are
        // cleared so the owner can re-register with their own
        // rep_id / tax number / phone.
        let (rep_id, tax_number, phone): (Option<String>, Option<String>, Option<String>) =
            sqlx::query_as(
                "SELECT rep_id, tax_number, phone FROM stores WHERE id = 'store-preclaim'",
            )
            .fetch_one(&state.pool)
            .await
            .unwrap();
        assert!(rep_id.is_none() && tax_number.is_none() && phone.is_none());
        let aff_status: String =
            sqlx::query_scalar("SELECT status FROM affiliates WHERE id = 'aff-preclaim'")
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(aff_status, "suspended");
        let granted: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM admin_access_overrides WHERE email = 'verifyclaim@nook.test' AND state = 'granted'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(granted, 0, "granted-admin must not survive a claim");
        // Owner signs in with the password they just set.
        assert!(login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "verifyclaim@nook.test".into(),
                password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .is_ok());
    }

    #[tokio::test]
    async fn owner_verify_with_current_password_keeps_store_and_session() {
        // Fix-wave-2: a new password seller confirming the emailed
        // token with the password they registered with is an OWNER
        // VERIFY — no claim cleanup, store/role/session survive,
        // and the email gate opens (KYC approval unblocked).
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "ownerverify@nook.test", TEST_PASSWORD, "Seller").await;
        assert!(!email_is_verified(&state.pool, &created.user.id)
            .await
            .unwrap());
        sqlx::query("UPDATE users SET role = 'seller' WHERE id = ?")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query("INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (?, 'seller')")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO stores (id, owner_user_id, name, slug, status, payout_account, rep_id) \
             VALUES ('store-owner', ?, 'Owner Store', 'owner-store', 'active', '01700000000', 'REP-9')",
        )
        .bind(&created.user.id)
        .execute(&state.pool)
        .await
        .unwrap();
        let version_before: i64 =
            sqlx::query_scalar("SELECT token_version FROM users WHERE id = ?")
                .bind(&created.user.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        sqlx::query("DELETE FROM email_verification_tokens WHERE user_id = ?")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        let raw = create_email_verification_token(&state.pool, &created.user.id, "verify")
            .await
            .unwrap()
            .expect("verify token issued");
        // No password at all while unverified: still refused (the
        // token alone must not bless a possible squatter).
        let err = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "ownerverify@nook.test".into(),
                token: raw.clone(),
                new_password: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)), "{err:?}");
        // Current password: owner verify.
        let out = confirm_email_verification(
            state_arg(&state),
            None,
            Json(EmailVerificationConfirm {
                email: "ownerverify@nook.test".into(),
                token: raw,
                new_password: Some(TEST_PASSWORD.into()),
            }),
        )
        .await
        .unwrap();
        assert!(out.0.data.email_verified);
        assert!(!out.0.data.claimed, "owner verify must not claim");
        assert!(!out.0.data.password_changed, "session must survive");
        crate::auth::require_email_verified(&state.pool, &created.user.id)
            .await
            .unwrap();
        let (owner, status, payout, rep_id): (
            Option<String>,
            String,
            Option<String>,
            Option<String>,
        ) = sqlx::query_as(
            "SELECT owner_user_id, status, payout_account, rep_id FROM stores WHERE id = 'store-owner'",
        )
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(owner.as_deref(), Some(created.user.id.as_str()));
        assert_eq!(status, "active");
        assert!(payout.is_some() && rep_id.is_some(), "store untouched");
        let (role, version_after): (String, i64) =
            sqlx::query_as("SELECT role, token_version FROM users WHERE id = ?")
                .bind(&created.user.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(role, "seller");
        assert_eq!(version_after, version_before, "no session revocation");
        let seller_roles: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_roles WHERE user_id = ? AND role = 'seller'",
        )
        .bind(&created.user.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(seller_roles, 1);
    }

    #[tokio::test]
    async fn admin_otp_cumulative_lockout_across_fresh_logins() {
        // Scan 2026-12-18: three burned codes (15 wrong attempts)
        // inside an hour lock further issues — a fresh Google login
        // must not reset the budget.
        let (state, _dir) = test_state().await;
        let admin = otp_admin_user(&state).await;
        let allow = vec!["namikazeminato11318@gmail.com".to_string()];
        let now = chrono::Utc::now().timestamp();
        for round in 0..3i64 {
            let issued_at = now + round * 100;
            let mailer = MockMailer::default();
            issue_admin_otp(&state, &mailer, &admin.id, &admin.email, issued_at)
                .await
                .unwrap();
            let code = mailer.sent.lock().unwrap()[0].1.clone();
            let wrong = if code == "000000" { "111111" } else { "000000" };
            let pending = sign_admin_otp_pending(&state, &admin, issued_at).unwrap();
            for i in 0..OTP_MAX_ATTEMPTS {
                let _ =
                    admin_otp_verify_core(&state, &pending, wrong, &allow, issued_at + 1 + i).await;
            }
        }
        let mailer = MockMailer::default();
        let err = issue_admin_otp(&state, &mailer, &admin.id, &admin.email, now + 400)
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::TooManyRequests(..)),
            "cumulative lockout must refuse a fresh code: {err:?}"
        );
        assert!(
            mailer.sent.lock().unwrap().is_empty(),
            "no mail burned while locked"
        );
    }

    #[tokio::test]
    async fn admin_revoked_not_resurrected_promoted_granted_otp_ok() {
        let (state, _dir) = test_state().await;
        let allow = vec!["boss@nook.test".to_string()];
        let boss = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &google_profile("boss@nook.test", "google-boss-11"),
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(boss.role, ROLE_ADMIN);
        // Role-patch demotion writes `revoked` (admin.rs); the next
        // allowlisted Google login must NOT resurrect admin.
        let mut conn = state.pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(
            &mut conn,
            "boss@nook.test",
            "revoked",
            Some("other-admin"),
            Some("left the team"),
        )
        .await
        .unwrap();
        drop(conn);
        let demoted = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &google_profile("boss@nook.test", "google-boss-11"),
            &allow,
        )
        .await
        .unwrap();
        assert_eq!(demoted.role, ROLE_BUYER, "demotion must be durable");
        let admin_rows: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM user_roles WHERE user_id = ? AND role = 'admin'",
        )
        .bind(&boss.id)
        .fetch_one(&state.pool)
        .await
        .unwrap();
        assert_eq!(admin_rows, 0);
        // Promoted non-allowlist admin: `granted` override admits
        // Google login as admin and the OTP pending check passes
        // with an empty allowlist.
        let promoted = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &google_profile("promoted@nook.test", "google-promoted"),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(promoted.role, ROLE_BUYER);
        let mut conn = state.pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(
            &mut conn,
            "promoted@nook.test",
            "granted",
            Some("boss"),
            Some("promotion"),
        )
        .await
        .unwrap();
        drop(conn);
        let promoted = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &google_profile("promoted@nook.test", "google-promoted"),
            &[],
        )
        .await
        .unwrap();
        assert_eq!(promoted.role, ROLE_ADMIN);
        let now = chrono::Utc::now().timestamp();
        let pending = sign_admin_otp_pending(&state, &promoted, now).unwrap();
        admin_otp_pending_user(&state, &pending, &[], now)
            .await
            .expect("granted admin must pass OTP pending check");
        // Revoking after promotion kills the pending session too.
        let mut conn = state.pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(
            &mut conn,
            "promoted@nook.test",
            "revoked",
            Some("boss"),
            Some("demotion"),
        )
        .await
        .unwrap();
        drop(conn);
        assert!(
            admin_otp_pending_user(&state, &pending, &[], now)
                .await
                .is_err(),
            "revoked admin pending token must be rejected"
        );
    }

    #[tokio::test]
    async fn admin_password_login_denied_and_scopeless_token_rejected() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "pwadmin@nook.test", TEST_PASSWORD, "Pw").await;
        sqlx::query("UPDATE users SET role = 'admin' WHERE id = ?")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        // Correct password still cannot mint an admin session.
        let err = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "pwadmin@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Forbidden(_)), "{err:?}");
        // Fail-closed extractor: a scope-less admin token is
        // rejected regardless of mailer configuration.
        let admin = fetch_user_by_id(&state.pool, &created.user.id)
            .await
            .unwrap();
        let token = issue_token(&state, &admin).unwrap();
        let req = Request::builder()
            .uri("/me")
            .header("authorization", format!("Bearer {token}"))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        let err = AuthUser::from_request_parts(&mut parts, &state)
            .await
            .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)), "{err:?}");
    }

    // ---- Batch A hacker-fix reproduction tests (2026-12-22) ----
    async fn batch_a_admin(state: &AppState, email: &str) -> User {
        let u = register_user(state, email, TEST_PASSWORD, "Adm").await;
        sqlx::query("UPDATE users SET role='admin' WHERE id=?")
            .bind(&u.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        fetch_user_by_id(&state.pool, &u.user.id).await.unwrap()
    }
    fn batch_a_admin_token(state: &AppState, u: &User, iat: i64) -> String {
        encode_token_scoped(
            &u.id,
            &u.email,
            "admin",
            &state.jwt_secret,
            Some(30 * 24 * 3600),
            u.token_version,
            Some(iat),
            Some(ADMIN_OTP_VERIFIED_SCOPE),
        )
        .unwrap()
    }
    async fn batch_a_extract(
        state: &AppState,
        method: &str,
        uri: &str,
        token: &str,
    ) -> Result<AuthUser> {
        let req = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {token}"))
            .body(())
            .unwrap();
        let (mut parts, _) = req.into_parts();
        AuthUser::from_request_parts(&mut parts, state).await
    }
    #[tokio::test]
    async fn batch_a_admin_token_ttl_capped_12h() {
        let (state, _dir) = test_state().await;
        let admin = batch_a_admin(&state, "batcha-ttl@nook.test").await;
        let token = encode_token_scoped(
            &admin.id,
            &admin.email,
            "admin",
            &state.jwt_secret,
            None,
            admin.token_version,
            None,
            Some(ADMIN_OTP_VERIFIED_SCOPE),
        )
        .unwrap();
        let c = decode_token(&token, &state.jwt_secret).unwrap();
        assert!(
            c.exp as i64 - c.iat as i64 <= 12 * 3600,
            "admin exp-iat {} > 12h",
            c.exp - c.iat
        );
    }
    #[tokio::test]
    async fn batch_a_admin_session_age_and_fresh_step_up() {
        let (state, _dir) = test_state().await;
        let admin = batch_a_admin(&state, "batcha-fresh@nook.test").await;
        let mut conn = state.pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(
            &mut conn,
            &admin.email,
            "granted",
            None,
            Some("test"),
        )
        .await
        .unwrap();
        drop(conn);
        let now = chrono::Utc::now().timestamp();
        // 13h-old admin session: dead even for a plain read.
        let old = batch_a_admin_token(&state, &admin, now - 13 * 3600);
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/admin/overview", &old)
                .await
                .is_err(),
            "13h admin session must be rejected"
        );
        // 20-min-old: plain admin read ok, sensitive actions need fresh OTP.
        let stale = batch_a_admin_token(&state, &admin, now - 20 * 60);
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/admin/overview", &stale)
                .await
                .is_ok()
        );
        for (m, uri) in [
            ("PUT", "/api/v1/admin/settings"),
            ("POST", "/api/v1/admin/coupons"),
            ("PATCH", "/api/v1/admin/coupons/c1"),
            ("PATCH", "/api/v1/admin/withdrawals/w1"),
            ("GET", "/api/v1/admin/backup/download/nook-backup-x.db"),
            ("PATCH", "/api/v1/admin/users/u1/role"),
            ("PATCH", "/api/v1/admin/users/u1/suspension"),
        ] {
            let err = batch_a_extract(&state, m, uri, &stale).await.unwrap_err();
            assert!(
                matches!(err,ApiError::Unauthorized(ref msg) if msg.contains("reverify")),
                "sensitive {m} {uri} must need fresh otp, got {err:?}"
            );
        }
        // Fresh (just verified) sensitive action passes extractor.
        let fresh = batch_a_admin_token(&state, &admin, now);
        assert!(
            batch_a_extract(&state, "PUT", "/api/v1/admin/settings", &fresh)
                .await
                .is_ok()
        );
    }
    #[tokio::test]
    async fn batch_a_allowlist_removal_revokes_live_admin() {
        let (state, _dir) = test_state().await;
        let admin = batch_a_admin(&state, "batcha-revoke@nook.test").await;
        let now = chrono::Utc::now().timestamp();
        let token = batch_a_admin_token(&state, &admin, now);
        // No granted override and not on env allowlist (unset in tests):
        // eligibility re-check must refuse the live session.
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/admin/overview", &token)
                .await
                .is_err(),
            "ineligible admin token must be rejected"
        );
        let mut conn = state.pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(
            &mut conn,
            &admin.email,
            "granted",
            None,
            Some("test"),
        )
        .await
        .unwrap();
        drop(conn);
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/admin/overview", &token)
                .await
                .is_ok()
        );
        let mut conn = state.pool.acquire().await.unwrap();
        crate::auth::set_admin_override_conn(
            &mut conn,
            &admin.email,
            "revoked",
            None,
            Some("test"),
        )
        .await
        .unwrap();
        drop(conn);
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/admin/overview", &token)
                .await
                .is_err(),
            "revoked admin token must die immediately"
        );
    }
    #[tokio::test]
    async fn batch_a_reset_new_request_keeps_prior_token() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "batcha-reset@nook.test", TEST_PASSWORD, "R").await;
        // Capture emailed tokens via core sender.
        let sent = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        for _ in 0..2 {
            let sent2 = sent.clone();
            request_password_reset_core(
                &state,
                None,
                PasswordResetRequest {
                    email: "batcha-reset@nook.test".into(),
                },
                move |_to, text, _html| {
                    let s = sent2.clone();
                    async move {
                        s.lock().unwrap().push(text);
                        Ok(())
                    }
                },
            )
            .await
            .unwrap();
            // background send
            for _ in 0..50 {
                if sent.lock().unwrap().len() >= 1 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
        for _ in 0..100 {
            if sent.lock().unwrap().len() >= 2 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let texts = sent.lock().unwrap().clone();
        assert_eq!(texts.len(), 2, "both reset emails captured");
        let extract = |t: &str| {
            t.split("Reset token: ")
                .nth(1)
                .unwrap()
                .split_whitespace()
                .next()
                .unwrap()
                .to_string()
        };
        let first = extract(&texts[0]);
        // Prior token still confirms after a newer request was made.
        let ok = confirm_password_reset(
            state_arg(&state),
            None,
            Json(PasswordResetConfirm {
                email: "batcha-reset@nook.test".into(),
                token: first,
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await;
        assert!(
            ok.is_ok(),
            "prior reset token must survive a newer request: {ok:?}"
        );
        let _ = created;
    }

    async fn seed_account_otp(state: &AppState, user_id: &str, code: &str) {
        ensure_otp_schema(state, "account").await.unwrap();
        let now = chrono::Utc::now().timestamp();
        // Backdate past cooldown so a re-seed after consumption works.
        sqlx::query("UPDATE account_login_otps SET created_at=? WHERE user_id=?")
            .bind(now - 3600)
            .bind(user_id)
            .execute(&state.pool)
            .await
            .unwrap();
        let hash = hash_password_async(code.to_string()).await.unwrap();
        sqlx::query("INSERT INTO account_login_otps (id,user_id,code_hash,attempts,failed_attempts,expires_at,created_at) VALUES (?,?,?,0,0,?,?)")
            .bind(Uuid::new_v4().to_string()).bind(user_id).bind(&hash).bind(now+300).bind(now)
            .execute(&state.pool).await.unwrap();
    }

    #[tokio::test]
    async fn batch_a_seller_otp_parallel_cooldown_and_caps() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "batcha-seller@nook.test", TEST_PASSWORD, "S").await;
        sqlx::query("INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES ('st-ba', ?, 'Shop', 'shop-ba', 'marketplace', 'active')")
            .bind(&created.user.id).execute(&state.pool).await.unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        // 20 parallel requests: exactly 1 sends, 19 cooldown 429.
        let sent = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..20 {
            let (st, au, sent2) = (state.clone(), auth.clone(), sent.clone());
            handles.push(tokio::spawn(async move {
                seller_otp_request_core(&au, &st, move |_to, _subj, _text, _html| {
                    let s = sent2.clone();
                    async move {
                        s.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                        Ok(())
                    }
                })
                .await
                .map(|_| ())
            }));
        }
        let mut ok = 0;
        let mut cooldown = 0;
        for h in handles {
            match h.await.unwrap() {
                Ok(()) => ok += 1,
                Err(ApiError::TooManyRequests(ref m, _)) if m.contains("cooldown") => cooldown += 1,
                Err(e) => panic!("unexpected {e:?}"),
            }
        }
        assert_eq!((ok, cooldown), (1, 19));
        assert_eq!(sent.load(std::sync::atomic::Ordering::SeqCst), 1);
        let rows: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM seller_login_otps WHERE user_id=?")
                .bind(&created.user.id)
                .fetch_one(&state.pool)
                .await
                .unwrap();
        assert_eq!(rows, 1);
        // Hourly cap: 10 issues in the last hour (cooldown passed).
        let now = chrono::Utc::now().timestamp();
        sqlx::query("DELETE FROM seller_login_otps WHERE user_id=?")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        for i in 0..SELLER_OTP_MAX_ISSUES_PER_HOUR {
            sqlx::query("INSERT INTO seller_login_otps (id,user_id,code_hash,attempts,failed_attempts,expires_at,consumed_at,created_at) VALUES (?,?,?,0,0,?,?,?)")
                .bind(format!("h{i}")).bind(&created.user.id).bind("x").bind(now+300).bind(now-120).bind(now-120)
                .execute(&state.pool).await.unwrap();
        }
        let err = seller_otp_request_core(&auth, &state, |_t, _s, _x, _h| async { Ok(()) })
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::TooManyRequests(ref m,_) if m.contains("issue limit")),
            "{err:?}"
        );
        // Daily cap: 30 in last day, none in last hour.
        sqlx::query("DELETE FROM seller_login_otps WHERE user_id=?")
            .bind(&created.user.id)
            .execute(&state.pool)
            .await
            .unwrap();
        for i in 0..SELLER_OTP_MAX_ISSUES_PER_DAY {
            sqlx::query("INSERT INTO seller_login_otps (id,user_id,code_hash,attempts,failed_attempts,expires_at,consumed_at,created_at) VALUES (?,?,?,0,0,?,?,?)")
                .bind(format!("d{i}")).bind(&created.user.id).bind("x").bind(now+300).bind(now-7200).bind(now-7200)
                .execute(&state.pool).await.unwrap();
        }
        let err = seller_otp_request_core(&auth, &state, |_t, _s, _x, _h| async { Ok(()) })
            .await
            .unwrap_err();
        assert!(
            matches!(err, ApiError::TooManyRequests(ref m,_) if m.contains("daily limit")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn batch_a_seller_otp_verify_cumulative_failure_lock() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "batcha-cum@nook.test", TEST_PASSWORD, "S").await;
        sqlx::query("INSERT INTO stores (id, owner_user_id, name, slug, type, status) VALUES ('st-cum', ?, 'Shop', 'shop-cum', 'marketplace', 'active')")
            .bind(&created.user.id).execute(&state.pool).await.unwrap();
        ensure_seller_otp_schema(&state).await.unwrap();
        let now = chrono::Utc::now().timestamp();
        // 15 cumulative failures this hour + a fresh correct code.
        sqlx::query("INSERT INTO seller_login_otps (id,user_id,code_hash,attempts,failed_attempts,expires_at,consumed_at,created_at) VALUES ('old',?,?,5,15,?,?,?)")
            .bind(&created.user.id).bind("x").bind(now+300).bind(now-60).bind(now-60)
            .execute(&state.pool).await.unwrap();
        let hash = hash_password_async("123456".to_string()).await.unwrap();
        sqlx::query("INSERT INTO seller_login_otps (id,user_id,code_hash,attempts,failed_attempts,expires_at,created_at) VALUES ('live',?,?,0,0,?,?)")
            .bind(&created.user.id).bind(&hash).bind(now+300).bind(now)
            .execute(&state.pool).await.unwrap();
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        let err = seller_otp_verify(
            auth,
            state_arg(&state),
            Json(SellerOtpVerifyRequest {
                code: "123456".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(err, ApiError::TooManyRequests(ref m,_) if m.contains("locked")),
            "{err:?}"
        );
    }

    #[tokio::test]
    async fn batch_a_mail_budget_admin_reserve_and_reset_cap() {
        let (state, _dir) = test_state().await;
        let day = chrono::Utc::now().format("%Y-%m-%d").to_string();
        // Seed 80 non-admin sends today (table via one reserve).
        reserve_mail_budget(&state.pool, "seller", Some("a@nook.test"))
            .await
            .unwrap();
        sqlx::query("UPDATE mail_send_budget SET sends=80 WHERE day=?")
            .bind(&day)
            .execute(&state.pool)
            .await
            .unwrap();
        // Non-admin kinds stop at 80...
        for kind in ["seller", "reset", "verify", "account"] {
            let err = reserve_mail_budget(&state.pool, kind, Some("b@nook.test"))
                .await
                .unwrap_err();
            assert!(
                matches!(err, ApiError::TooManyRequests(ref m,_) if m.contains("daily email limit")),
                "{kind} {err:?}"
            );
        }
        // ...admin reserve still works until 100.
        reserve_mail_budget(&state.pool, "admin", Some("boss@nook.test"))
            .await
            .unwrap();
        sqlx::query("UPDATE mail_send_budget SET sends=100 WHERE day=? AND kind='admin'")
            .bind(&day)
            .execute(&state.pool)
            .await
            .unwrap();
        // total now 180 > 100: admin also refused.
        assert!(
            reserve_mail_budget(&state.pool, "admin", Some("boss@nook.test"))
                .await
                .is_err()
        );
        // Reset per-recipient cap on a fresh budget.
        sqlx::query("DELETE FROM mail_send_budget")
            .execute(&state.pool)
            .await
            .unwrap();
        for _ in 0..5 {
            reserve_mail_budget(&state.pool, "reset", Some("victim@nook.test"))
                .await
                .unwrap();
        }
        assert!(
            reserve_mail_budget(&state.pool, "reset", Some("victim@nook.test"))
                .await
                .is_err()
        );
        assert!(
            reserve_mail_budget(&state.pool, "reset", Some("other@nook.test"))
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn batch_a_logout_revokes_token_server_side() {
        let (state, _dir) = test_state().await;
        let created = register_user(&state, "batcha-logout@nook.test", TEST_PASSWORD, "L").await;
        let auth = AuthUser {
            user_id: created.user.id.clone(),
            email: created.user.email.clone(),
            role: "buyer".into(),
        };
        logout(auth, state_arg(&state)).await.unwrap();
        // Old token dead at the extractor.
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/auth/me", &created.token)
                .await
                .is_err()
        );
        // Fresh login still works.
        let Json(body) = login(
            state_arg(&state),
            None,
            Json(LoginRequest {
                email: "batcha-logout@nook.test".into(),
                password: TEST_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
        assert!(
            batch_a_extract(&state, "GET", "/api/v1/auth/me", &body.data.token)
                .await
                .is_ok()
        );
    }

    #[tokio::test]
    async fn batch_a_social_change_password_needs_otp() {
        let (state, _dir) = test_state().await;
        let social = find_or_create_social_user(
            &state,
            OAuthProvider::Google,
            &SocialProfile {
                email: "batcha-social@nook.test".into(),
                email_verified: true,
                name: None,
                provider_user_id: Some("google-ba-social".into()),
                avatar_url: None,
            },
            &[],
        )
        .await
        .unwrap();
        let auth = AuthUser {
            user_id: social.id.clone(),
            email: social.email.clone(),
            role: "buyer".into(),
        };
        // Empty current password, no OTP -> refused.
        assert!(change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: String::new(),
                new_password: TEST_PASSWORD.into(),
                otp_code: None,
            })
        )
        .await
        .is_err());
        // Capture a real account OTP via the request core.
        let sent = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let sent2 = sent.clone();
        account_otp_request_core(&auth, &state, move |_to, _subj, text, _html| {
            let s = sent2.clone();
            async move {
                s.lock().unwrap().push(text);
                Ok(())
            }
        })
        .await
        .unwrap();
        let text = sent.lock().unwrap()[0].clone();
        let code = text
            .split("Login code: ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .to_string();
        // Wrong code refused, right code sets the password.
        let wrong = if code == "000000" { "111111" } else { "000000" };
        assert!(change_password(
            auth.clone(),
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: String::new(),
                new_password: TEST_PASSWORD.into(),
                otp_code: Some(wrong.into()),
            })
        )
        .await
        .is_err());
        change_password(
            auth,
            state_arg(&state),
            None,
            Json(ChangePasswordRequest {
                current_password: String::new(),
                new_password: TEST_PASSWORD.into(),
                otp_code: Some(code),
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn batch_a_reset_confirm_lockout_is_email_plus_ip() {
        let (state, _dir) = test_state().await;
        register_user(&state, "batcha-confirm@nook.test", TEST_PASSWORD, "C").await;
        let sent = std::sync::Arc::new(Mutex::new(Vec::<String>::new()));
        let sent2 = sent.clone();
        request_password_reset_core(
            &state,
            None,
            PasswordResetRequest {
                email: "batcha-confirm@nook.test".into(),
            },
            move |_to, text, _html| {
                let s = sent2.clone();
                async move {
                    s.lock().unwrap().push(text);
                    Ok(())
                }
            },
        )
        .await
        .unwrap();
        for _ in 0..100 {
            if !sent.lock().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        let text = sent.lock().unwrap()[0].clone();
        let token = text
            .split("Reset token: ")
            .nth(1)
            .unwrap()
            .split_whitespace()
            .next()
            .unwrap()
            .to_string();
        let ip_a = Some(ConnectInfo(SocketAddr::from(([203, 0, 113, 10], 1234))));
        let ip_b = Some(ConnectInfo(SocketAddr::from(([203, 0, 113, 11], 1234))));
        for _ in 0..5 {
            assert!(confirm_password_reset(
                state_arg(&state),
                ip_a,
                Json(PasswordResetConfirm {
                    email: "batcha-confirm@nook.test".into(),
                    token: "wrong-token".into(),
                    new_password: TEST_NEW_PASSWORD.into(),
                })
            )
            .await
            .is_err());
        }
        // Attacker IP locked even with the right token...
        let err = confirm_password_reset(
            state_arg(&state),
            ip_a,
            Json(PasswordResetConfirm {
                email: "batcha-confirm@nook.test".into(),
                token: token.clone(),
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)), "{err:?}");
        // ...victim IP confirms fine.
        confirm_password_reset(
            state_arg(&state),
            ip_b,
            Json(PasswordResetConfirm {
                email: "batcha-confirm@nook.test".into(),
                token,
                new_password: TEST_NEW_PASSWORD.into(),
            }),
        )
        .await
        .unwrap();
    }

    #[tokio::test]
    async fn batch_a_admin_refresh_remaining_ttl_only() {
        let (state, _dir) = test_state().await;
        let admin = batch_a_admin(&state, "batcha-refresh@nook.test").await;
        let auth = AuthUser {
            user_id: admin.id.clone(),
            email: admin.email.clone(),
            role: "admin".into(),
        };
        let now = chrono::Utc::now().timestamp();
        let token = batch_a_admin_token(&state, &admin, now - 11 * 3600);
        let Json(body) = refresh(auth.clone(), state_arg(&state), bearer_headers(&token))
            .await
            .unwrap();
        let c = decode_token(&body.data.token, &state.jwt_secret).unwrap();
        assert_eq!(c.iat as i64, now - 11 * 3600);
        assert!(
            c.exp as i64 <= c.iat as i64 + 12 * 3600,
            "exp {} beyond iat+12h",
            c.exp
        );
        let dead = batch_a_admin_token(&state, &admin, now - 13 * 3600);
        assert!(refresh(auth, state_arg(&state), bearer_headers(&dead))
            .await
            .is_err());
    }

    #[test]
    fn batch_a_admin_sensitive_action_list() {
        use crate::auth::admin_sensitive_action as f;
        for (m, p) in [
            ("PUT", "/api/v1/admin/settings"),
            ("POST", "/api/v1/admin/coupons"),
            ("PATCH", "/api/v1/admin/coupons/x"),
            ("DELETE", "/api/v1/admin/coupons/x"),
            ("PATCH", "/api/v1/admin/withdrawals/x"),
            ("POST", "/api/v1/admin/finance/payout-ledger"),
            ("PATCH", "/api/v1/admin/affiliate-commissions/x"),
            ("POST", "/api/v1/admin/seller-commission-rules"),
            ("PUT", "/api/v1/admin/seller-commission-rules/x"),
            ("POST", "/api/v1/admin/backup"),
            ("GET", "/api/v1/admin/backup/download/nook-backup-x.db"),
            ("PATCH", "/api/v1/admin/users/x/role"),
            ("PATCH", "/api/v1/admin/users/x/suspension"),
            ("PATCH", "/api/v1/admin/stores/x/suspension"),
        ] {
            assert!(f(m, p), "{m} {p} must be sensitive");
        }
        for (m, p) in [
            ("GET", "/api/v1/admin/overview"),
            ("GET", "/api/v1/admin/settings"),
            ("GET", "/api/v1/admin/coupons"),
            ("POST", "/api/v1/admin/categories"),
            ("PATCH", "/api/v1/admin/orders/x/status"),
            ("GET", "/api/v1/admin/backup/status"),
            ("PUT", "/api/v1/seller/store"),
        ] {
            assert!(!f(m, p), "{m} {p} must not be sensitive");
        }
    }
}
