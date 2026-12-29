//! Authentication: JWT (HS256) + Argon2 password hashing.
//!
//! This module owns ONLY token encode/decode, the [`AuthUser`] extractor
//! and password helpers. The register/login **handlers** belong to a later
//! worker — they should call [`encode_token`] / [`hash_password`] here.
//!
//! ## JWT claims
//! ```json
//! { "sub": "<user id, uuid>", "email": "...", "role": "buyer|seller|admin",
//!   "exp": <unix seconds, issued + 30 days>, "iss": "nook", "aud": "nook",
//!   "iat": <unix seconds, session start — preserved across refreshes>,
//!   "jti": "<random uuid, fresh on every issue/refresh>",
//!   "ver": <users.token_version at issue time> }
//! ```
//! `Authorization: Bearer <token>` → [`AuthUser`] extractor. The extractor
//! verifies the signature AND checks the user still exists in the DB
//! (a deleted user loses access immediately) AND that the token's `ver`
//! matches the live `users.token_version` — bumping it (e.g. on password
//! change) revokes all of the user's sessions at once (B1-03). `iss`/`aud`
//! are validated on decode (B1-13); `iat` is the session's original login
//! time and is preserved across refreshes so the 30-day absolute session
//! cap (B1-04) is measured from login, not from the last refresh.

use argon2::password_hash::{PasswordHash, PasswordHasher, PasswordVerifier, SaltString};
use argon2::Argon2;
use async_trait::async_trait;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::RequestPartsExt;
use axum_extra::headers::authorization::Bearer;
use axum_extra::headers::Authorization;
use axum_extra::TypedHeader;
use chrono::{Duration, Utc};
use jsonwebtoken::{decode, encode, Algorithm, DecodingKey, EncodingKey, Header, Validation};
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::config::{JWT_MAX_SESSION_SECS, JWT_TTL_SECS};
use crate::error::ApiError;
use crate::state::AppState;

/// Roles stored in `users.role`. Keep in sync with the DB CHECK constraint.
pub const ROLE_BUYER: &str = "buyer";
pub const ROLE_SELLER: &str = "seller";
pub const ROLE_ADMIN: &str = "admin";

/// JWT issuer and audience (B1-13). Tokens minted by any other service —
/// even one sharing the secret — are rejected unless they carry these.
pub const TOKEN_ISSUER: &str = "nook";
pub const TOKEN_AUDIENCE: &str = "nook";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String, // user id (uuid string)
    pub email: String,
    pub role: String,
    pub exp: usize,
    pub iss: String,
    pub aud: String,
    /// Session start (unix seconds). Set at login and PRESERVED across
    /// refreshes (B1-04), so the absolute session cap is measured from
    /// the original login, not from the last refresh.
    pub iat: usize,
    /// Random per token; a fresh `jti` is minted on every issue/refresh,
    /// so two tokens are never byte-identical (B1-04).
    pub jti: String,
    /// `users.token_version` at issue time (B1-03). The [`AuthUser`]
    /// extractor rejects tokens whose `ver` != the live value.
    pub ver: i64,
    /// Admin OTP second factor (2026-12-11): `Some("admin_otp_verified")`
    /// only on admin tokens minted after an OTP verification (and
    /// preserved across refresh). Absent on every other token,
    /// including pre-OTP admin sessions. The extractor always
    /// (fail-closed, P1-11) rejects admin tokens without it,
    /// regardless of mailer configuration.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
}

/// Issue a JWT for a user. `ttl_secs` defaults to [`JWT_TTL_SECS`] (30 days)
/// when `None` is passed.
///
/// Kept with this signature for existing callers that create a brand-new
/// user (e.g. seller registration), whose `token_version` is 0. Callers
/// issuing tokens for an existing user must use [`encode_token_full`] with
/// the live `token_version` so session revocation works.
pub fn encode_token(
    user_id: &str,
    email: &str,
    role: &str,
    secret: &str,
    ttl_secs: Option<i64>,
) -> Result<String, ApiError> {
    encode_token_full(user_id, email, role, secret, ttl_secs, 0, None)
}

/// Full token issuer: explicit `token_version`, and an optional
/// `iat_override` (unix seconds) for refresh, which preserves the
/// session's original login time instead of resetting it (B1-04).
pub fn encode_token_full(
    user_id: &str,
    email: &str,
    role: &str,
    secret: &str,
    ttl_secs: Option<i64>,
    token_version: i64,
    iat_override: Option<i64>,
) -> Result<String, ApiError> {
    encode_token_scoped(
        user_id,
        email,
        role,
        secret,
        ttl_secs,
        token_version,
        iat_override,
        None,
    )
}

/// [`encode_token_full`] plus an explicit `scope` claim (admin OTP).
#[allow(clippy::too_many_arguments)]
pub fn encode_token_scoped(
    user_id: &str,
    email: &str,
    role: &str,
    secret: &str,
    ttl_secs: Option<i64>,
    token_version: i64,
    iat_override: Option<i64>,
    scope: Option<&str>,
) -> Result<String, ApiError> {
    let now = Utc::now().timestamp();
    // Batch A (hacker F1): admin-scoped tokens are capped at
    // ADMIN_SESSION_TTL_SECS (12h) at mint, whatever TTL the
    // caller asked for — a future caller passing None/30d can
    // no longer recreate the 30-day super-admin token. The
    // extractor age cap covers tokens minted before this fix.
    let ttl = ttl_secs.unwrap_or(JWT_TTL_SECS);
    let ttl = if scope == Some(crate::admin_otp::ADMIN_OTP_VERIFIED_SCOPE) {
        ttl.min(crate::admin_otp::ADMIN_SESSION_TTL_SECS)
    } else {
        ttl
    };
    let exp = Utc::now() + Duration::seconds(ttl);
    let claims = Claims {
        sub: user_id.to_string(),
        email: email.to_string(),
        role: role.to_string(),
        exp: exp.timestamp() as usize,
        iss: TOKEN_ISSUER.to_string(),
        aud: TOKEN_AUDIENCE.to_string(),
        iat: iat_override.unwrap_or(now) as usize,
        jti: Uuid::new_v4().to_string(),
        ver: token_version,
        scope: scope.map(str::to_string),
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(ApiError::from)
}

/// Verify a token's signature + expiry + issuer/audience and return its
/// claims. Failures map to a fixed `"invalid token"` (see `error.rs`,
/// B1-10) — callers never learn whether a token was expired, forged, or
/// minted for another issuer/audience.
pub fn decode_token(token: &str, secret: &str) -> Result<Claims, ApiError> {
    let mut validation = Validation::new(Algorithm::HS256);
    validation.set_issuer(&[TOKEN_ISSUER]);
    validation.set_audience(&[TOKEN_AUDIENCE]);
    validation.set_required_spec_claims(&["exp", "iss", "aud", "sub"]);
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &validation,
    )
    .map_err(ApiError::from)?;
    Ok(data.claims)
}

/// Authenticated user, extracted from `Authorization: Bearer <token>`.
/// The user id/role come from the verified claims, but the extractor also
/// confirms the user still exists in `users` (and re-reads the live role).
#[derive(Debug, Clone)]
pub struct AuthUser {
    pub user_id: String,
    pub email: String,
    pub role: String,
}

impl AuthUser {
    /// True when the user has one of the given roles.
    pub fn has_role(&self, roles: &[&str]) -> bool {
        roles.contains(&self.role.as_str())
    }
}

#[async_trait]
impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let TypedHeader(Authorization(bearer)) = parts
            .extract::<TypedHeader<Authorization<Bearer>>>()
            .await
            .map_err(|_| {
                ApiError::Unauthorized("missing or malformed Authorization header".into())
            })?;
        let claims = decode_token(bearer.token(), &state.jwt_secret)?;
        // FX4 (full scan 2026-12-06, P0-10): absolute 30-day session
        // cap, enforced at USE time, not only at refresh. Refresh
        // preserves the original `iat` and mints 30 more days, so a
        // refresh at `iat + 30d - eps` used to yield a token valid
        // until ~`iat + 60d`; the extractor now rejects any token
        // whose `iat` is older than `JWT_MAX_SESSION_SECS`, so the
        // effective lifetime is 30 days from login, whatever `exp`
        // says. A token minted before this fix with an old `iat` is
        // rejected the same way (fail closed).
        if Utc::now().timestamp() - claims.iat as i64 > JWT_MAX_SESSION_SECS {
            return Err(ApiError::Unauthorized("invalid token".into()));
        }
        // User must still exist; use the live role from the DB, not the token.
        // Runtime query (not query!): builds must not need a live DB.
        let row = sqlx::query(
            "SELECT id, email, role, token_version, suspended_at FROM users WHERE id = ?",
        )
        .bind(&claims.sub)
        .fetch_optional(&state.pool)
        .await?;
        match row {
            Some(row) => {
                // B1-03: a token issued before the latest password change
                // (or any other token_version bump) is revoked, even
                // though its signature and expiry are still valid.
                let token_version: i64 = row.try_get("token_version")?;
                if token_version != claims.ver {
                    return Err(ApiError::Unauthorized("invalid token".into()));
                }
                // Admin OTP second factor, FAIL-CLOSED (P1-11 fix
                // 2026-12-16): an admin token is only honoured if it
                // was minted after an OTP verification, regardless
                // of whether the mailer is currently configured.
                // A missing/broken SMTP_* config must never turn
                // admin access back into single-factor — it locks
                // admin sign-in until the mailer is fixed instead.
                // This closes every bypass at once — pre-OTP
                // sessions, password-login admin tokens, storefront
                // Google logins — because they all lack the scope
                // claim. Non-admin users are unaffected.
                let live_role: String = row.try_get("role")?;
                // Admin suspension (migration 039): a suspended
                // account's live tokens die immediately, not only at
                // next login. Admins are exempt here (an admin can
                // never be suspended through the API; if the row was
                // set directly, an admin must still be able to sign
                // in and undo it).
                let suspended_at: Option<String> = row.try_get("suspended_at")?;
                if suspended_at.is_some() && live_role != ROLE_ADMIN {
                    return Err(ApiError::Forbidden(
                        "your account is suspended; contact support".into(),
                    ));
                }
                if live_role == ROLE_ADMIN
                    && claims.scope.as_deref() != Some(crate::admin_otp::ADMIN_OTP_VERIFIED_SCOPE)
                {
                    return Err(ApiError::Unauthorized("admin otp required".into()));
                }
                if live_role == ROLE_ADMIN {
                    // Batch A (hacker F1): 12h absolute admin
                    // session from OTP verification (`iat`,
                    // preserved across refresh). Kills pre-fix
                    // 30-day admin tokens at 12h too.
                    let age = Utc::now().timestamp() - claims.iat as i64;
                    if age > crate::admin_otp::ADMIN_SESSION_TTL_SECS {
                        return Err(ApiError::Unauthorized("admin otp required".into()));
                    }
                    // Allowlist removal revokes: eligibility is
                    // re-checked on EVERY admin request, not
                    // only at login. Granted override admits,
                    // revoked always refuses, otherwise the
                    // live env allowlist decides.
                    let live_email: String = row.try_get("email")?;
                    let allowlisted = admin_allowlist_from_env()
                        .iter()
                        .any(|a| a == &live_email.trim().to_lowercase());
                    // Fast path: direct SELECT (no CREATE IF NOT
                    // EXISTS write statements on this hot path);
                    // a missing table means no overrides exist.
                    let override_state: Option<String> = match sqlx::query_scalar(
                        "SELECT state FROM admin_access_overrides WHERE email = ?",
                    )
                    .bind(live_email.trim().to_lowercase())
                    .fetch_optional(&state.pool)
                    .await
                    {
                        Ok(v) => v,
                        Err(e) if e.to_string().contains("no such table") => None,
                        Err(e) => return Err(ApiError::from(e)),
                    };
                    if !admin_eligible(allowlisted, override_state.as_deref()) {
                        return Err(ApiError::Unauthorized("admin otp required".into()));
                    }
                    // Fresh-OTP step-up for sensitive actions.
                    if admin_sensitive_action(parts.method.as_str(), parts.uri.path())
                        && age > crate::admin_otp::ADMIN_SENSITIVE_FRESH_SECS
                    {
                        return Err(ApiError::Unauthorized("admin otp reverify required".into()));
                    }
                }
                // Seller step-up (2026-12-20): buyer/main token never
                // opens seller APIs. Seller paths need the short
                // email-OTP seller session (or admin OTP session).
                // Register/draft stay open (new seller onboarding);
                // admin KYC paths are admin-scope governed above.
                let path = parts.uri.path();
                let seller_path = path.starts_with("/api/v1/seller/")
                    && !path.starts_with("/api/v1/seller/register")
                    && !path.starts_with("/api/v1/seller/admin/");
                if seller_path
                    && claims.scope.as_deref() != Some(crate::admin_otp::SELLER_OTP_VERIFIED_SCOPE)
                    && claims.scope.as_deref() != Some(crate::admin_otp::ADMIN_OTP_VERIFIED_SCOPE)
                {
                    return Err(ApiError::Unauthorized("seller otp required".into()));
                }
                // Sensitive actions: fresh OTP (<=15 min) re-verify.
                if seller_path
                    && claims.scope.as_deref() == Some(crate::admin_otp::SELLER_OTP_VERIFIED_SCOPE)
                {
                    let method = parts.method.as_str();
                    // Seller attack-test 2026-12-29: a stolen 2h
                    // seller token kept money/destructive powers
                    // past the 15-min fresh window. Cover dispute
                    // money decisions, KYC evidence swap, withdrawal
                    // cancel, bulk price/stock rewrite and delivery
                    // COD/handover actions too.
                    let sensitive = (method == "POST"
                        && path == "/api/v1/seller/finances/withdraw")
                        || (method == "PATCH" && path == "/api/v1/seller/store")
                        || (method == "DELETE" && path.starts_with("/api/v1/seller/products/"))
                        || (method == "DELETE"
                            && path.starts_with("/api/v1/seller/finances/withdrawals/"))
                        || (method == "POST"
                            && (path.starts_with("/api/v1/seller/disputes/")
                                && (path.ends_with("/resolve")
                                    || path.ends_with("/counter-offer"))))
                        || (method == "POST"
                            && (path == "/api/v1/seller/kyc/documents"
                                || path == "/api/v1/seller/kyc/resubmit"
                                || path == "/api/v1/seller/products/bulk-update"))
                        || (method != "GET" && path.starts_with("/api/v1/seller/deliveries/"));
                    if sensitive
                        && Utc::now().timestamp() - claims.iat as i64
                            > crate::admin_otp::SELLER_SENSITIVE_FRESH_SECS
                    {
                        return Err(ApiError::Unauthorized(
                            "seller otp reverify required".into(),
                        ));
                    }
                }
                Ok(AuthUser {
                    user_id: row.try_get("id")?,
                    email: row.try_get("email")?,
                    role: live_role,
                })
            }
            None => Err(ApiError::Unauthorized("user no longer exists".into())),
        }
    }
}

/// Batch A (hacker F1, 2026-12-22): admin actions that need a
/// FRESH OTP (verified <= ADMIN_SENSITIVE_FRESH_SECS ago), on top
/// of the 12h admin session. `iat` is the OTP-verification time
/// and is preserved across refresh, so freshness cannot be
/// laundered by refreshing. Covered: settings PUT (incl. money
/// settings), coupon create/patch/delete, payout approval
/// (withdrawals PATCH, payout-ledger POST, affiliate-commission
/// PATCH), seller commission rules (money), DB backup create +
/// download, user role/suspension, store suspension, broadcast.
/// NOT covered (left for RBAC batch, plan note below): category/
/// brand/product/order/dispute/review/ipr/contact mutations and
/// all admin reads except backup download — those stay on the
/// 12h session only.
///
/// RBAC plan note (not built in Batch A): no admin sub-roles
/// exist in the data model and the report scopes RBAC at 3-5d
/// with product decisions owed (which roles: support / finance /
/// super?). Minimal feasible step when Mahin decides: an
/// `admin_roles(user_id, role)` table + this same extractor
/// chokepoint checking role per path family (finance paths
/// above = finance/super, role/suspension/settings/backup =
/// super only), defaulting existing admins to super so nobody
/// is locked out on deploy.
pub fn admin_sensitive_action(method: &str, path: &str) -> bool {
    let seg: Vec<&str> = path.split('/').filter(|x| !x.is_empty()).collect();
    // seg: ["api","v1","admin", ...]
    if seg.len() < 4 || seg[0] != "api" || seg[1] != "v1" || seg[2] != "admin" {
        return false;
    }
    match (method, seg[3]) {
        ("PUT", "settings") => seg.len() == 4,
        ("POST", "coupons") => seg.len() == 4,
        ("PATCH" | "DELETE", "coupons") => seg.len() == 5,
        ("PATCH", "withdrawals") => seg.len() == 5,
        ("POST", "finance") => seg.len() == 5 && seg[4] == "payout-ledger",
        ("PATCH", "affiliate-commissions") => seg.len() == 5,
        ("POST", "seller-commission-rules") => seg.len() == 4,
        ("PUT" | "DELETE", "seller-commission-rules") => seg.len() == 5,
        ("POST", "backup") => seg.len() == 4,
        ("GET", "backup") => seg.len() == 6 && seg[4] == "download",
        ("PATCH", "users") => seg.len() == 6 && (seg[5] == "role" || seg[5] == "suspension"),
        ("PATCH", "stores") => seg.len() == 6 && seg[5] == "suspension",
        ("POST", "notifications") => seg.len() == 5 && seg[4] == "broadcast",
        _ => false,
    }
}

/// Parse `ADMIN_GOOGLE_EMAIL` (comma-separated). Strict, same
/// contract as the login path: unset/empty/any invalid entry =
/// empty list (fail closed). Lives here so the extractor can
/// re-check eligibility on every admin request (Batch A:
/// removing an email from the env allowlist now revokes live
/// admin sessions, not just future logins); `routes::auth`
/// delegates to this.
pub fn parse_admin_allowlist(raw: Option<&str>) -> Vec<String> {
    let Some(raw) = raw else { return Vec::new() };
    let mut out: Vec<String> = Vec::new();
    for entry in raw.split(',') {
        let email = entry.trim().to_lowercase();
        if email.is_empty() {
            continue;
        }
        if !crate::routes::auth::is_valid_email(&email) {
            return Vec::new();
        }
        if !out.contains(&email) {
            out.push(email);
        }
    }
    out
}

/// Live env allowlist (read per admin request; the watchdog
/// reloads .live-env on backend restart, so an allowlist edit
/// takes effect for live sessions at the next restart).
pub fn admin_allowlist_from_env() -> Vec<String> {
    parse_admin_allowlist(std::env::var("ADMIN_GOOGLE_EMAIL").ok().as_deref())
}

// ---------------------------------------------------------------------------
// Global daily mail budget (Batch A, hacker agent-02 F1)
// ---------------------------------------------------------------------------
//
// Resend free quota is 100/day shared by admin OTP, seller OTP,
// password reset and email verification, with no budget in code:
// one seller could burn it and lock admins out (fail-closed).
// Counter table (in-code schema, same pattern as the P1-9/11
// tables): one row per (UTC day, kind, recipient). A send must
// RESERVE a slot atomically (BEGIN IMMEDIATE) before sending;
// the slot is counted on attempt, not only on success — a
// rejected/failed attempt is exactly the quota-burn shape, and
// counting it bounds retry loops too. Non-admin kinds stop at
// 80/day total, reserving 20 for admin OTP; admin stops at 100.
// Password-reset mail additionally caps at 5/day per recipient
// (agent-02 F5 victim-spam). Fail soft: callers turn the 429
// into their existing neutral/clear error; nothing sends.

pub const MAIL_DAILY_TOTAL: i64 = 100;
pub const MAIL_NON_ADMIN_DAILY: i64 = 80;
pub const MAIL_RESET_PER_RECIPIENT_DAILY: i64 = 5;

async fn ensure_mail_budget_schema_conn(conn: &mut sqlx::SqliteConnection) -> Result<(), ApiError> {
    sqlx::query(
        "CREATE TABLE IF NOT EXISTS mail_send_budget (\
            day TEXT NOT NULL, kind TEXT NOT NULL, \
            recipient TEXT NOT NULL DEFAULT '', \
            sends INTEGER NOT NULL DEFAULT 0, \
            PRIMARY KEY (day, kind, recipient))",
    )
    .execute(&mut *conn)
    .await?;
    Ok(())
}

fn secs_to_utc_midnight(now: i64) -> u64 {
    let day = 86_400i64;
    (day - now.rem_euclid(day)).max(1) as u64
}

/// Reserve one mail slot for `kind`
/// ("admin"|"seller"|"reset"|"verify"|"account") to `recipient`
/// (account's own stored email; used for the reset per-recipient
/// cap). Err(429) when the daily budget (or reset recipient cap)
/// is spent — caller must NOT send.
pub async fn reserve_mail_budget(
    pool: &sqlx::SqlitePool,
    kind: &str,
    recipient: Option<&str>,
) -> Result<(), ApiError> {
    let now = Utc::now().timestamp();
    let day = Utc::now().format("%Y-%m-%d").to_string();
    let recipient = recipient
        .map(|r| r.trim().to_lowercase())
        .unwrap_or_default();
    let mut tx = pool.begin_with("BEGIN IMMEDIATE").await?;
    ensure_mail_budget_schema_conn(&mut tx).await?;
    let total: i64 =
        sqlx::query_scalar("SELECT COALESCE(SUM(sends),0) FROM mail_send_budget WHERE day = ?")
            .bind(&day)
            .fetch_one(&mut *tx)
            .await?;
    let limit = if kind == "admin" {
        MAIL_DAILY_TOTAL
    } else {
        MAIL_NON_ADMIN_DAILY
    };
    if total >= limit {
        return Err(ApiError::TooManyRequests(
            "daily email limit reached; try again tomorrow".into(),
            secs_to_utc_midnight(now),
        ));
    }
    if kind == "reset" && !recipient.is_empty() {
        let per_recipient: i64 = sqlx::query_scalar(
            "SELECT COALESCE(SUM(sends),0) FROM mail_send_budget \
             WHERE day = ? AND kind = 'reset' AND recipient = ?",
        )
        .bind(&day)
        .bind(&recipient)
        .fetch_one(&mut *tx)
        .await?;
        if per_recipient >= MAIL_RESET_PER_RECIPIENT_DAILY {
            return Err(ApiError::TooManyRequests(
                "daily email limit reached; try again tomorrow".into(),
                secs_to_utc_midnight(now),
            ));
        }
    }
    sqlx::query(
        "INSERT INTO mail_send_budget (day, kind, recipient, sends) VALUES (?, ?, ?, 1) \
         ON CONFLICT(day, kind, recipient) DO UPDATE SET sends = sends + 1",
    )
    .bind(&day)
    .bind(kind)
    .bind(&recipient)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(())
}

/// Require the authenticated user to have one of `roles`.
/// Usage in a handler: `require_role(&auth_user, &["seller", "admin"])?;`
pub fn require_role(user: &AuthUser, roles: &[&str]) -> Result<(), ApiError> {
    if user.has_role(roles) {
        Ok(())
    } else {
        Err(ApiError::Forbidden(format!(
            "requires one of these roles: {}",
            roles.join(", ")
        )))
    }
}

// ---------------------------------------------------------------------------
// Email verification + admin-access overrides (P1-9 / P1-11 / P1-15,
// security scan 2026-12-16)
// ---------------------------------------------------------------------------
//
// These three tables are created idempotently here because this fix
// batch may not add a migration file. A formal migration should adopt
// exactly this schema with `CREATE TABLE IF NOT EXISTS` (so it is a
// no-op on a DB where the in-code creation already ran):
//
//   user_email_verification(user_id PK FK users CASCADE, email,
//     verified_at NULL = explicitly unverified, method, created_at,
//     updated_at)
//   email_verification_tokens(id PK, user_id FK users CASCADE,
//     token_hash, purpose 'verify'|'claim', expires_at, used_at,
//     created_at) + index on user_id
//   admin_access_overrides(email PK, state 'granted'|'revoked',
//     actor_user_id, reason, created_at, updated_at)
//
// Email-verified semantics: an explicit row wins (`verified_at` set =
// verified, NULL = unverified). No row = grandfathered ONLY for
// accounts created before the cutoff below (the 3 live users and any
// pre-fix account); a post-cutoff account with no row (e.g. created
// by a path that forgot to record verification state) is treated as
// UNVERIFIED, fail-closed for money-earning gates. Every account
// creation path must record a row: Google = verified, password
// register / Facebook = unverified until the emailed token (or a
// verified Google claim / password reset) proves inbox ownership.

/// Accounts created before this UTC instant with no verification row
/// are grandfathered as verified (existing live users). New accounts
/// always get an explicit row at creation, so this only covers
/// pre-fix rows.
pub const EMAIL_VERIFICATION_GRANDFATHER_CUTOFF: &str = "2026-12-17 00:00:00";

/// Create the P1-9/11/15 tables if absent. Idempotent; safe to call
/// on every relevant request (three `IF NOT EXISTS` statements).
pub async fn ensure_auth_security_schema_conn(
    conn: &mut sqlx::SqliteConnection,
) -> Result<(), ApiError> {
    for stmt in [
        "CREATE TABLE IF NOT EXISTS user_email_verification (\
            user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE, \
            email TEXT NOT NULL, \
            verified_at TEXT, \
            method TEXT, \
            created_at TEXT NOT NULL DEFAULT (datetime('now')), \
            updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
        "CREATE TABLE IF NOT EXISTS email_verification_tokens (\
            id TEXT PRIMARY KEY, \
            user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, \
            token_hash TEXT NOT NULL, \
            purpose TEXT NOT NULL DEFAULT 'verify' \
                CHECK (purpose IN ('verify', 'claim')), \
            expires_at TEXT NOT NULL, \
            used_at TEXT, \
            created_at TEXT NOT NULL DEFAULT (datetime('now')))",
        "CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user \
            ON email_verification_tokens(user_id)",
        "CREATE TABLE IF NOT EXISTS admin_access_overrides (\
            email TEXT PRIMARY KEY, \
            state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')), \
            actor_user_id TEXT, \
            reason TEXT, \
            created_at TEXT NOT NULL DEFAULT (datetime('now')), \
            updated_at TEXT NOT NULL DEFAULT (datetime('now')))",
    ] {
        sqlx::query(stmt).execute(&mut *conn).await?;
    }
    Ok(())
}

/// Pool wrapper for [`ensure_auth_security_schema_conn`].
pub async fn ensure_auth_security_schema(pool: &sqlx::SqlitePool) -> Result<(), ApiError> {
    let mut conn = pool.acquire().await?;
    ensure_auth_security_schema_conn(&mut conn).await
}

/// Is this user's email proven owned? Explicit row wins; no row is
/// grandfathered only for pre-cutoff accounts (see module note).
pub async fn email_is_verified_conn(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
) -> Result<bool, ApiError> {
    ensure_auth_security_schema_conn(conn).await?;
    let row: Option<(Option<String>, String)> = sqlx::query_as(
        "SELECT v.verified_at, u.created_at FROM users u \
         LEFT JOIN user_email_verification v ON v.user_id = u.id \
         WHERE u.id = ?",
    )
    .bind(user_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(match row {
        // Unknown user: not verified (fail closed).
        None => false,
        Some((Some(_), _)) => true,
        Some((None, created_at)) => {
            // Distinguish "row exists, verified_at NULL" from "no
            // row": both decode as None above, so re-check row
            // presence only in the ambiguous case.
            let has_row: i64 = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM user_email_verification WHERE user_id = ?)",
            )
            .bind(user_id)
            .fetch_one(&mut *conn)
            .await?;
            has_row == 0 && created_at.as_str() < EMAIL_VERIFICATION_GRANDFATHER_CUTOFF
        }
    })
}

/// Pool wrapper for [`email_is_verified_conn`].
pub async fn email_is_verified(pool: &sqlx::SqlitePool, user_id: &str) -> Result<bool, ApiError> {
    let mut conn = pool.acquire().await?;
    email_is_verified_conn(&mut conn, user_id).await
}

/// Gate for money-earning roles/benefits (seller/affiliate
/// activation, per-user money benefits): unverified accounts are
/// refused until they prove inbox ownership. Seller/affiliate/coin/
/// coupon handlers must call this before activation/claim.
pub async fn require_email_verified(
    pool: &sqlx::SqlitePool,
    user_id: &str,
) -> Result<(), ApiError> {
    if email_is_verified(pool, user_id).await? {
        Ok(())
    } else {
        Err(ApiError::Forbidden(
            "email verification required: verify your email before using seller, affiliate or money-benefit features"
                .into(),
        ))
    }
}

/// Record verification state. Marking unverified never downgrades an
/// already-verified row (a later Facebook login must not un-verify a
/// Google-verified email); marking verified always wins.
pub async fn set_email_verification_conn(
    conn: &mut sqlx::SqliteConnection,
    user_id: &str,
    email: &str,
    verified: bool,
    method: &str,
) -> Result<(), ApiError> {
    ensure_auth_security_schema_conn(conn).await?;
    sqlx::query(
        "INSERT INTO user_email_verification (user_id, email, verified_at, method) \
         VALUES (?, ?, CASE WHEN ? THEN datetime('now') END, ?) \
         ON CONFLICT(user_id) DO UPDATE SET \
            email = excluded.email, \
            verified_at = CASE WHEN excluded.verified_at IS NOT NULL \
                               THEN excluded.verified_at \
                               ELSE user_email_verification.verified_at END, \
            method = CASE WHEN excluded.verified_at IS NOT NULL \
                               OR user_email_verification.verified_at IS NULL \
                          THEN excluded.method \
                          ELSE user_email_verification.method END, \
            updated_at = datetime('now')",
    )
    .bind(user_id)
    .bind(email)
    .bind(verified)
    .bind(method)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Admin-access override for an email: `Some("granted")`,
/// `Some("revoked")` or `None` (fall back to the env allowlist).
/// This row is the single source of truth that role-patch writes:
/// demotion writes `revoked` (allowlist can never resurrect it),
/// promotion writes `granted` (non-allowlist admin can sign in).
pub async fn admin_override_state_conn(
    conn: &mut sqlx::SqliteConnection,
    email: &str,
) -> Result<Option<String>, ApiError> {
    ensure_auth_security_schema_conn(conn).await?;
    Ok(
        sqlx::query_scalar("SELECT state FROM admin_access_overrides WHERE email = ?")
            .bind(email.trim().to_lowercase())
            .fetch_optional(&mut *conn)
            .await?,
    )
}

/// Write the admin-access override for an email (role-patch path).
pub async fn set_admin_override_conn(
    conn: &mut sqlx::SqliteConnection,
    email: &str,
    state: &str,
    actor_user_id: Option<&str>,
    reason: Option<&str>,
) -> Result<(), ApiError> {
    ensure_auth_security_schema_conn(conn).await?;
    sqlx::query(
        "INSERT INTO admin_access_overrides (email, state, actor_user_id, reason) \
         VALUES (?, ?, ?, ?) \
         ON CONFLICT(email) DO UPDATE SET state = excluded.state, \
            actor_user_id = excluded.actor_user_id, \
            reason = excluded.reason, updated_at = datetime('now')",
    )
    .bind(email.trim().to_lowercase())
    .bind(state)
    .bind(actor_user_id)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Effective admin eligibility (P1-11): revoked always wins; granted
/// (role-patch promotion) or env-allowlisted admits. `users.role`
/// alone never admits — a demoted/env-removed admin whose role row
/// still says `admin` is stripped at next verified Google login.
pub fn admin_eligible(allowlisted: bool, override_state: Option<&str>) -> bool {
    match override_state {
        Some("revoked") => false,
        Some("granted") => true,
        _ => allowlisted,
    }
}

/// Maximum password length, in characters (B1-09). Length is measured in
/// `chars()`, not bytes, so the limit means the same thing for multibyte
/// input.
pub const MAX_PASSWORD_CHARS: usize = 128;

/// Small built-in denylist of the most common passwords (B1-09). Compared
/// case-insensitively. This is a floor, not a breach database — a password
/// not on this list can still be weak.
const COMMON_PASSWORDS: &[&str] = &[
    "password",
    "password123",
    "12345678",
    "123456789",
    "1234567890",
    "1234567",
    "qwerty123",
    "qwertyuiop",
    "letmein1",
    "welcome1",
    "admin123",
    "nook1234",
    "demo1234",
    "11111111",
    "aaaaaaaa",
    "abc12345",
    "iloveyou1",
    "monkey123",
];

/// Shared password policy (B1-09) for the buyer path here and — via FX-B4 —
/// seller registration: 8–128 characters, and the most common passwords
/// are rejected.
pub fn validate_password(password: &str) -> Result<(), ApiError> {
    let len = password.chars().count();
    if len < 8 {
        return Err(ApiError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }
    if len > MAX_PASSWORD_CHARS {
        return Err(ApiError::BadRequest(
            "password must be at most 128 characters".into(),
        ));
    }
    // Loop 53 (E3 P3-1): an all-whitespace password (8 spaces)
    // passed length + common-list checks — trivially guessable
    // and near-impossible to reproduce deliberately at login.
    // Reject trim-empty; spaces around real content stay legal
    // (passphrases).
    if password.trim().is_empty() {
        return Err(ApiError::BadRequest(
            "password must not be only whitespace".into(),
        ));
    }
    if COMMON_PASSWORDS.contains(&password.to_lowercase().as_str()) {
        return Err(ApiError::BadRequest(
            "password is too common; choose a less predictable password".into(),
        ));
    }
    Ok(())
}

/// Hash a plaintext password with Argon2id (argon2 crate defaults:
/// m=19456 KiB, t=2, p=1, random salt). Returns the PHC string for storage.
pub fn hash_password(password: &str) -> Result<String, ApiError> {
    let salt = SaltString::generate(&mut OsRng);
    Argon2::default()
        .hash_password(password.as_bytes(), &salt)
        .map(|h| h.to_string())
        .map_err(|e| ApiError::Internal(format!("password hashing failed: {e}")))
}

/// Verify a plaintext password against a stored PHC hash.
/// Returns Ok(false) (not an error) on a plain mismatch; an unparsable
/// stored hash is an internal error.
pub fn verify_password(password: &str, hash: &str) -> Result<bool, ApiError> {
    let parsed = PasswordHash::new(hash)
        .map_err(|e| ApiError::Internal(format!("stored password hash is invalid: {e}")))?;
    Ok(Argon2::default()
        .verify_password(password.as_bytes(), &parsed)
        .is_ok())
}

// ---------------------------------------------------------------------------
// Async Argon2 (Council Loop 27, E8 P2)
// ---------------------------------------------------------------------------
//
// Argon2id at the crate defaults is deliberately expensive
// (~30–100 ms of pure CPU + ~19 MiB per operation in release).
// Running it inline in an async handler pins a Tokio worker thread
// for the whole operation, so a burst of logins/registers stalls
// every unrelated request sharing the runtime. All handler paths
// therefore go through the `*_async` wrappers below, which run the
// work on Tokio's blocking pool behind a bounded semaphore: at most
// [`MAX_CONCURRENT_ARGON2`] operations execute at once (bounding CPU
// and the ~19 MiB-per-op memory), further callers queue as cheap
// async waiters instead of occupying worker or blocking threads.
// The synchronous helpers above remain for startup/seed/test code
// that is not on the async runtime's hot path.
//
// Timing parity: known-account and unknown-account (dummy) verifies
// take the identical semaphore + spawn_blocking path, so moving off
// the worker does not reopen the enumeration timing oracle (B1-12).

/// Max Argon2 hash/verify operations executing concurrently.
/// 4 × ~19 MiB ≈ 76 MiB worst case; this host has ~1.5 shared CPUs,
/// so more parallelism would only queue on CPU anyway.
const MAX_CONCURRENT_ARGON2: usize = 4;

static ARGON2_SEMAPHORE: std::sync::LazyLock<std::sync::Arc<tokio::sync::Semaphore>> =
    std::sync::LazyLock::new(|| {
        std::sync::Arc::new(tokio::sync::Semaphore::new(MAX_CONCURRENT_ARGON2))
    });

/// Run one Argon2 operation on the blocking pool, bounded by
/// [`ARGON2_SEMAPHORE`]. The permit is held across the await and
/// released when the operation finishes (or the caller is dropped —
/// the blocking task itself still runs to completion, which is
/// unavoidable for CPU work and harmless).
async fn run_argon2<T, F>(op: F) -> Result<T, ApiError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, ApiError> + Send + 'static,
{
    let _permit = ARGON2_SEMAPHORE
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::Internal("password hashing unavailable".into()))?;
    tokio::task::spawn_blocking(op)
        .await
        .map_err(|e| ApiError::Internal(format!("password hashing task failed: {e}")))?
}

/// [`hash_password`] on the blocking pool. Use from async handlers.
pub async fn hash_password_async(password: String) -> Result<String, ApiError> {
    run_argon2(move || hash_password(&password)).await
}

/// [`verify_password`] on the blocking pool. Use from async handlers.
pub async fn verify_password_async(password: String, hash: String) -> Result<bool, ApiError> {
    run_argon2(move || verify_password(&password, &hash)).await
}

/// Fixed dummy Argon2 hash for the unknown-account paths (B1-12):
/// unknown-email login and password-reset confirm verify against
/// this so they cost the same as the real-hash path. Generated once
/// per process; its plaintext is never a real password. Same Argon2
/// parameters as real hashes (crate defaults via [`hash_password`]).
static DUMMY_PASSWORD_HASH: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    hash_password("nook-dummy-password-never-used").expect("dummy hash")
});

pub fn dummy_password_hash() -> &'static str {
    &DUMMY_PASSWORD_HASH
}

/// Precompute the dummy hash at startup (Loop 27, E8 P2). Without
/// this, the FIRST unknown-email login after a restart pays
/// hash-generation + verify (~2× the steady-state cost) — a one-shot
/// timing tell distinguishing unknown emails. Called from `main`
/// before the listener accepts traffic; the ~one-hash cost lands on
/// startup, where it is invisible.
pub fn prewarm_dummy_password_hash() {
    std::sync::LazyLock::force(&DUMMY_PASSWORD_HASH);
}

// ---------------------------------------------------------------------------
// Delivery OTPs (live rider tracking V1, migration 059)
// ---------------------------------------------------------------------------
//
// The JWT secret is the server secret and, per `state.rs`, is only ever
// read inside this module — so the OTP helpers take `&AppState` and the
// secret never crosses into route code.
//
// Two OTP kinds, deliberately different:
// * Handover OTP (seller -> rider): random 6 digits, 10-minute expiry,
//   single use. Only its keyed digest is stored.
// * Buyer delivery OTP: DERIVED deterministically as
//   HMAC(secret, "delivery-otp:v1:{delivery_id}:{generation}") mod 10^6.
//   The buyer tracking response must be able to show the code, and a
//   plaintext column would let any DB reader complete deliveries; with
//   derivation only the digest is stored and the plaintext is recomputed
//   for the authenticated buyer alone. Rotating `generation` (on expiry)
//   rotates the code. Anyone holding the server secret can derive codes
//   — that is already true of session forgery, so this adds no new
//   secret-holder capability class.

fn hmac_sha256_hex(secret: &str, message: &str) -> String {
    use hmac::{Hmac, Mac};
    let mut mac = Hmac::<sha2::Sha256>::new_from_slice(secret.as_bytes())
        .expect("HMAC accepts any key length");
    mac.update(message.as_bytes());
    mac.finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Keyed digest of an OTP for storage/comparison. `kind` is
/// "handover" or "delivery"; binding delivery id + kind means a digest
/// can never be replayed across deliveries or OTP kinds.
pub fn otp_digest(state: &AppState, kind: &str, delivery_id: &str, otp: &str) -> String {
    hmac_sha256_hex(
        &state.jwt_secret,
        &format!("otp-digest:v1:{kind}:{delivery_id}:{otp}"),
    )
}

/// The buyer delivery OTP plaintext for a delivery+nonce (frozen V1:
/// random nonce stored on the delivery, code derived by HMAC bound to
/// delivery id + purpose + nonce; plaintext never stored, only ever
/// returned to the buyer who owns the order).
pub fn derive_buyer_otp(state: &AppState, delivery_id: &str, nonce: &str) -> String {
    let hex = hmac_sha256_hex(
        &state.jwt_secret,
        &format!("buyer-otp:v1:{delivery_id}:{nonce}"),
    );
    let n = u32::from_str_radix(&hex[..8], 16).unwrap_or(0) % 1_000_000;
    format!("{n:06}")
}

/// Keyed digest of an idempotency payload (actor/operation scoping is
/// in the delivery_events unique index, not the digest).
pub fn payload_digest(state: &AppState, operation: &str, payload: &str) -> String {
    hmac_sha256_hex(&state.jwt_secret, &format!("idem:v1:{operation}:{payload}"))
}

/// Constant-time-ish digest comparison (digests are fixed-length hex).
pub fn otp_digest_matches(stored: Option<&str>, candidate: &str) -> bool {
    match stored {
        Some(s) if s.len() == candidate.len() => {
            s.bytes()
                .zip(candidate.bytes())
                .fold(0u8, |acc, (a, b)| acc | (a ^ b))
                == 0
        }
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn password_roundtrip() {
        let hash = hash_password("Demo1234").unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password("Demo1234", &hash).unwrap());
        assert!(!verify_password("wrong-password", &hash).unwrap());
    }

    #[tokio::test]
    async fn password_roundtrip_async_and_dummy_prewarm() {
        // Loop 27 (E8 P2): the async wrappers handlers use must behave
        // exactly like the sync helpers, and the dummy hash must be a
        // real Argon2id hash with the same parameters (so the
        // unknown-account verify costs the same as a real one).
        let hash = hash_password_async("Demo1234".to_string()).await.unwrap();
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify_password_async("Demo1234".to_string(), hash.clone())
            .await
            .unwrap());
        assert!(!verify_password_async("wrong-password".to_string(), hash)
            .await
            .unwrap());
        prewarm_dummy_password_hash();
        let dummy = dummy_password_hash();
        assert!(dummy.starts_with("$argon2id$"));
        // Same cost parameters as a fresh hash (m/t/p in the PHC string).
        let params = |h: &str| h.split('$').nth(3).unwrap_or("").to_string();
        assert_eq!(params(dummy), params(&hash_password("x").unwrap()));
        assert!(
            !verify_password_async("Demo1234".to_string(), dummy.to_string())
                .await
                .unwrap()
        );
    }

    #[test]
    fn jwt_roundtrip_and_expiry() {
        let secret = "test-secret";
        let token = encode_token("user-1", "a@b.test", ROLE_BUYER, secret, Some(3600)).unwrap();
        let claims = decode_token(&token, secret).unwrap();
        assert_eq!(claims.sub, "user-1");
        assert_eq!(claims.email, "a@b.test");
        assert_eq!(claims.role, ROLE_BUYER);
        // B1-13: issuer, audience, issued-at, token id, token version.
        assert_eq!(claims.iss, TOKEN_ISSUER);
        assert_eq!(claims.aud, TOKEN_AUDIENCE);
        assert_eq!(claims.ver, 0);
        assert!(!claims.jti.is_empty());
        let now = Utc::now().timestamp() as usize;
        assert!(claims.iat <= now && claims.iat >= now - 60);
        assert!(decode_token(&token, "wrong-secret").is_err());
        // Two tokens minted back-to-back are never identical (fresh jti).
        let token2 = encode_token("user-1", "a@b.test", ROLE_BUYER, secret, Some(3600)).unwrap();
        assert_ne!(token, token2);
        // Already-expired token must be rejected (well past the 60s leeway).
        let expired = encode_token("user-1", "a@b.test", ROLE_BUYER, secret, Some(-3600)).unwrap();
        assert!(decode_token(&expired, secret).is_err());
    }

    #[test]
    fn jwt_rejects_wrong_issuer_audience_and_missing_claims() {
        let secret = "test-secret";
        let now = Utc::now().timestamp();
        let mut claims = Claims {
            sub: "user-1".to_string(),
            email: "a@b.test".to_string(),
            role: ROLE_BUYER.to_string(),
            exp: (now + 3600) as usize,
            iss: TOKEN_ISSUER.to_string(),
            aud: TOKEN_AUDIENCE.to_string(),
            iat: now as usize,
            jti: Uuid::new_v4().to_string(),
            ver: 0,
            scope: None,
        };
        let mint = |c: &Claims| {
            encode(
                &Header::default(),
                c,
                &EncodingKey::from_secret(secret.as_bytes()),
            )
            .unwrap()
        };
        assert!(decode_token(&mint(&claims), secret).is_ok());
        // Wrong issuer / audience → rejected.
        claims.iss = "evil".to_string();
        assert!(decode_token(&mint(&claims), secret).is_err());
        claims.iss = TOKEN_ISSUER.to_string();
        claims.aud = "other-service".to_string();
        assert!(decode_token(&mint(&claims), secret).is_err());
        claims.aud = TOKEN_AUDIENCE.to_string();
        // Token without the new claims at all (pre-fix shape) → rejected.
        let legacy = serde_json::json!({
            "sub": "user-1", "email": "a@b.test", "role": "buyer",
            "exp": now + 3600,
        });
        let legacy_token = encode(
            &Header::default(),
            &legacy,
            &EncodingKey::from_secret(secret.as_bytes()),
        )
        .unwrap();
        assert!(decode_token(&legacy_token, secret).is_err());
    }

    #[test]
    fn admin_eligibility_revoked_wins_granted_admits() {
        // P1-11: demotion (revoked) beats the env allowlist forever;
        // promotion (granted) admits a non-allowlisted admin.
        assert!(!admin_eligible(true, Some("revoked")));
        assert!(!admin_eligible(false, Some("revoked")));
        assert!(admin_eligible(false, Some("granted")));
        assert!(admin_eligible(true, Some("granted")));
        assert!(admin_eligible(true, None));
        assert!(!admin_eligible(false, None));
    }

    #[test]
    fn password_policy() {
        // Too short / too long (chars, not bytes).
        assert!(validate_password("short").is_err());
        assert!(validate_password(&"a".repeat(129)).is_err());
        assert!(validate_password(&"a".repeat(128)).is_ok());
        assert!(validate_password(&"é".repeat(129)).is_err());
        assert!(validate_password(&"é".repeat(128)).is_ok());
        // Most common passwords, case-insensitively.
        for common in [
            "password",
            "12345678",
            "qwerty123",
            "nook1234",
            "Password123",
            "DEMO1234",
        ] {
            assert!(
                validate_password(common).is_err(),
                "{common} must be rejected"
            );
        }
        // Loop 53 (E3 P3-1): all-whitespace rejected (spaces,
        // tabs/newlines, mixed); whitespace around real content
        // is a legitimate passphrase and still passes.
        for ws in ["        ", "\t\t\t\t\t\t\t\t", " \t\n \t\n \t\n"] {
            assert!(validate_password(ws).is_err(), "{ws:?} must be rejected");
        }
        assert!(validate_password("  correct horse  ").is_ok());
        // A normal strong password passes.
        assert!(validate_password("Str0ng-Passw0rd!").is_ok());
    }
}
