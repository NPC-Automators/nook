//! User model: the public shape of a `users` row.
//!
//! The password hash is NEVER serialized — there is no `password_hash`
//! field on [`User`] at all, so no handler can leak it by accident.
//! Auth request/response payloads shared by the auth routes live here too.

use serde::{Deserialize, Serialize};

/// Public user profile, as returned by `/me` and inside auth responses.
/// Field order mirrors the `users` table (minus `password_hash`).
#[derive(Debug, Clone, Serialize, sqlx::FromRow)]
pub struct User {
    pub id: String,
    pub email: String,
    pub name: String,
    pub phone: Option<String>,
    pub role: String,
    pub created_at: String,
    /// Session revocation counter (migration 005, B1-03). Bumped on
    /// password change; tokens carrying an older `ver` are rejected by
    /// the `AuthUser` extractor. Internal only — never serialized.
    #[serde(skip)]
    pub token_version: i64,
}

/// Auth success payload: `{ "user": {...}, "token": "<jwt>" }`.
/// Tokens live 30 days (`crate::config::JWT_TTL_SECS`).
#[derive(Debug, Clone, Serialize)]
pub struct AuthResponse {
    pub user: User,
    pub token: String,
}

/// `POST /api/v1/auth/register` body. `role` is never accepted here —
/// registration always creates a `buyer` (seller comes from seller
/// registration; admin is never self-assigned).
#[derive(Debug, Clone, Deserialize)]
pub struct RegisterRequest {
    pub email: String,
    pub password: String,
    pub name: String,
    pub phone: Option<String>,
}

/// `POST /api/v1/auth/login` body.
#[derive(Debug, Clone, Deserialize)]
pub struct LoginRequest {
    pub email: String,
    pub password: String,
}

/// `PATCH /api/v1/auth/me` body. Email change is NOT allowed here.
/// `phone: ""` clears the phone number; omitted fields are left unchanged.
#[derive(Debug, Clone, Deserialize)]
pub struct UpdateMeRequest {
    pub name: Option<String>,
    pub phone: Option<String>,
}

/// `POST /api/v1/auth/change-password` body.
#[derive(Debug, Clone, Deserialize)]
pub struct ChangePasswordRequest {
    pub current_password: String,
    pub new_password: String,
    /// Batch A: fresh emailed OTP, required only when
    /// `current_password` is empty (social-only account with no
    /// password to prove). Ignored when the current password
    /// verifies. Request via POST /auth/account-otp/request.
    #[serde(default)]
    pub otp_code: Option<String>,
}

/// `POST /api/v1/auth/change-password` success payload.
#[derive(Debug, Clone, Serialize)]
pub struct ChangePasswordResponse {
    pub ok: bool,
}
