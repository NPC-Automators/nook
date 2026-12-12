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
    /// including pre-OTP admin sessions. When OTP is configured the
    /// extractor rejects admin tokens without it.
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
    let exp = Utc::now() + Duration::seconds(ttl_secs.unwrap_or(JWT_TTL_SECS));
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
                // Admin OTP second factor: once OTP is configured,
                // an admin token is only honoured if it was minted
                // after an OTP verification. This closes every
                // bypass at once — pre-OTP sessions, password-login
                // admin tokens, storefront Google logins — because
                // they all lack the scope claim. Non-admin users
                // and the not-yet-configured state are unaffected.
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
                    && crate::admin_otp::admin_otp_enforced()
                    && claims.scope.as_deref() != Some(crate::admin_otp::ADMIN_OTP_VERIFIED_SCOPE)
                {
                    return Err(ApiError::Unauthorized("admin otp required".into()));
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
