//! Authentication: JWT (HS256) + Argon2 password hashing.
//!
//! This module owns ONLY token encode/decode, the [`AuthUser`] extractor
//! and password helpers. The register/login **handlers** belong to a later
//! worker — they should call [`encode_token`] / [`hash_password`] here.
//!
//! ## JWT claims
//! ```json
//! { "sub": "<user id, uuid>", "email": "...", "role": "buyer|seller|admin",
//!   "exp": <unix seconds, issued + 30 days> }
//! ```
//! `Authorization: Bearer <token>` → [`AuthUser`] extractor. The extractor
//! verifies the signature AND checks the user still exists in the DB
//! (a deleted user loses access immediately).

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
use jsonwebtoken::{decode, encode, DecodingKey, EncodingKey, Header, Validation};
use rand_core::OsRng;
use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::config::JWT_TTL_SECS;
use crate::error::ApiError;
use crate::state::AppState;

/// Roles stored in `users.role`. Keep in sync with the DB CHECK constraint.
pub const ROLE_BUYER: &str = "buyer";
pub const ROLE_SELLER: &str = "seller";
pub const ROLE_ADMIN: &str = "admin";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Claims {
    pub sub: String, // user id (uuid string)
    pub email: String,
    pub role: String,
    pub exp: usize,
}

/// Issue a JWT for a user. `ttl_secs` defaults to [`JWT_TTL_SECS`] (30 days)
/// when `None` is passed.
pub fn encode_token(
    user_id: &str,
    email: &str,
    role: &str,
    secret: &str,
    ttl_secs: Option<i64>,
) -> Result<String, ApiError> {
    let exp = Utc::now() + Duration::seconds(ttl_secs.unwrap_or(JWT_TTL_SECS));
    let claims = Claims {
        sub: user_id.to_string(),
        email: email.to_string(),
        role: role.to_string(),
        exp: exp.timestamp() as usize,
    };
    encode(
        &Header::default(),
        &claims,
        &EncodingKey::from_secret(secret.as_bytes()),
    )
    .map_err(ApiError::from)
}

/// Verify a token's signature + expiry and return its claims.
pub fn decode_token(token: &str, secret: &str) -> Result<Claims, ApiError> {
    let data = decode::<Claims>(
        token,
        &DecodingKey::from_secret(secret.as_bytes()),
        &Validation::default(),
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
        // User must still exist; use the live role from the DB, not the token.
        // Runtime query (not query!): builds must not need a live DB.
        let row = sqlx::query("SELECT id, email, role FROM users WHERE id = ?")
            .bind(&claims.sub)
            .fetch_optional(&state.pool)
            .await?;
        match row {
            Some(row) => Ok(AuthUser {
                user_id: row.try_get("id")?,
                email: row.try_get("email")?,
                role: row.try_get("role")?,
            }),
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

    #[test]
    fn jwt_roundtrip_and_expiry() {
        let secret = "test-secret";
        let token = encode_token("user-1", "a@b.test", ROLE_BUYER, secret, Some(3600)).unwrap();
        let claims = decode_token(&token, secret).unwrap();
        assert_eq!(claims.sub, "user-1");
        assert_eq!(claims.email, "a@b.test");
        assert_eq!(claims.role, ROLE_BUYER);
        assert!(decode_token(&token, "wrong-secret").is_err());
        // Already-expired token must be rejected (well past the 60s leeway).
        let expired = encode_token("user-1", "a@b.test", ROLE_BUYER, secret, Some(-3600)).unwrap();
        assert!(decode_token(&expired, secret).is_err());
    }
}
