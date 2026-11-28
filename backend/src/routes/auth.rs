//! Auth routes, mounted at `/api/v1/auth` (see [`router`]).
//!
//! - `POST /register` — create a buyer account, returns user + JWT (201).
//! - `POST /login` — email + password, returns user + JWT (200).
//! - `POST /refresh` — authenticated; issues a fresh token, same user.
//!   Tokens live 30 days (`crate::config::JWT_TTL_SECS`).
//! - `GET /me` — authenticated; current user profile.
//! - `PATCH /me` — authenticated; update `name` / `phone` only.
//!   Email change is NOT allowed here.
//! - `POST /change-password` — authenticated; verify current password,
//!   set a new one (min 8 chars).
//!
//! All success bodies use the `{"data": ...}` envelope
//! (`crate::models::ApiResponse`). Passwords use the helpers in
//! `crate::auth` (`hash_password` / `verify_password` / `encode_token`);
//! `password_hash` is never returned in any response.

use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use axum::{Json, Router};
use sqlx::Row;
use uuid::Uuid;

use crate::auth::{encode_token, hash_password, verify_password, AuthUser, ROLE_BUYER};
use crate::error::{ApiError, Result};
use crate::models::user::{
    AuthResponse, ChangePasswordRequest, ChangePasswordResponse, LoginRequest, RegisterRequest,
    UpdateMeRequest, User,
};
use crate::models::ApiResponse;
use crate::state::AppState;

/// Mount point (wired by the parent in `main.rs`):
/// `.nest("/api/v1/auth", crate::routes::auth::router())`
pub fn router() -> Router<AppState> {
    Router::new()
        .route("/register", post(register))
        .route("/login", post(login))
        .route("/refresh", post(refresh))
        .route("/me", get(get_me).patch(update_me))
        .route("/change-password", post(change_password))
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
fn normalize_email(email: &str) -> String {
    email.trim().to_lowercase()
}

fn validate_password(password: &str) -> Result<()> {
    if password.len() < 8 {
        return Err(ApiError::BadRequest(
            "password must be at least 8 characters".into(),
        ));
    }
    Ok(())
}

fn validate_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(ApiError::BadRequest("name must not be empty".into()));
    }
    Ok(name.to_string())
}

// ---------------------------------------------------------------------------
// DB helpers
// ---------------------------------------------------------------------------

async fn fetch_user_by_id(pool: &sqlx::SqlitePool, user_id: &str) -> Result<User> {
    let user = sqlx::query_as::<_, User>(
        "SELECT id, email, name, phone, role, created_at FROM users WHERE id = ?",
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
        }
    }
}

fn issue_token(state: &AppState, user: &User) -> Result<String> {
    encode_token(&user.id, &user.email, &user.role, &state.jwt_secret, None)
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// POST /register → 201 `{data: {user, token}}`.
/// Role is ALWAYS `buyer` here.
pub async fn register(
    State(state): State<AppState>,
    Json(req): Json<RegisterRequest>,
) -> Result<(StatusCode, Json<ApiResponse<AuthResponse>>)> {
    let email = normalize_email(&req.email);
    if !is_valid_email(&email) {
        return Err(ApiError::BadRequest("invalid email address".into()));
    }
    validate_password(&req.password)?;
    let name = validate_name(&req.name)?;
    let phone = req
        .phone
        .as_deref()
        .map(str::trim)
        .filter(|p| !p.is_empty());

    // Duplicate check first, for a clear 409 (the UNIQUE constraint is the
    // backstop — its violation also maps to Conflict via ApiError::from).
    let existing: Option<String> = sqlx::query_scalar("SELECT id FROM users WHERE email = ?")
        .bind(&email)
        .fetch_optional(&state.pool)
        .await?;
    if existing.is_some() {
        return Err(ApiError::Conflict(
            "an account with that email already exists".into(),
        ));
    }

    let id = Uuid::new_v4().to_string();
    let password_hash = hash_password(&req.password)?;
    sqlx::query(
        "INSERT INTO users (id, email, password_hash, name, phone, role) \
         VALUES (?, ?, ?, ?, ?, ?)",
    )
    .bind(&id)
    .bind(&email)
    .bind(&password_hash)
    .bind(&name)
    .bind(phone)
    .bind(ROLE_BUYER)
    .execute(&state.pool)
    .await?;

    let user = fetch_user_by_id(&state.pool, &id).await?;
    let token = issue_token(&state, &user)?;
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
    Json(req): Json<LoginRequest>,
) -> Result<Json<ApiResponse<AuthResponse>>> {
    let email = normalize_email(&req.email);
    let row = sqlx::query_as::<_, LoginRow>(
        "SELECT id, email, name, phone, role, created_at, password_hash \
         FROM users WHERE email = ?",
    )
    .bind(&email)
    .fetch_optional(&state.pool)
    .await?;
    // Deliberately identical error for both failure modes.
    const BAD_CREDENTIALS: &str = "invalid email or password";
    let row = match row {
        Some(row) => row,
        None => return Err(ApiError::Unauthorized(BAD_CREDENTIALS.into())),
    };
    if !verify_password(&req.password, &row.password_hash)? {
        return Err(ApiError::Unauthorized(BAD_CREDENTIALS.into()));
    }
    let user: User = row.into();
    let token = issue_token(&state, &user)?;
    Ok(Json(ApiResponse::new(AuthResponse { user, token })))
}

/// POST /refresh (AuthUser) → 200 `{data: {user, token}}`.
/// Issues a fresh token (30-day TTL from now) for the same user.
/// The `AuthUser` extractor already verified the token and that the user
/// still exists; the profile is re-read so the token carries the live role.
pub async fn refresh(
    auth: AuthUser,
    State(state): State<AppState>,
) -> Result<Json<ApiResponse<AuthResponse>>> {
    let user = fetch_user_by_id(&state.pool, &auth.user_id).await?;
    let token = issue_token(&state, &user)?;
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
                Some(p.to_string())
            }
        }
        None => current.phone.clone(),
    };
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
/// Wrong current password → 401; new password must be min 8 chars.
pub async fn change_password(
    auth: AuthUser,
    State(state): State<AppState>,
    Json(req): Json<ChangePasswordRequest>,
) -> Result<Json<ApiResponse<ChangePasswordResponse>>> {
    validate_password(&req.new_password)?;
    let row = sqlx::query("SELECT password_hash FROM users WHERE id = ?")
        .bind(&auth.user_id)
        .fetch_optional(&state.pool)
        .await?
        .ok_or_else(|| ApiError::NotFound("user not found".into()))?;
    let stored: String = row.try_get("password_hash")?;
    if !verify_password(&req.current_password, &stored)? {
        return Err(ApiError::Unauthorized(
            "current password is incorrect".into(),
        ));
    }
    let new_hash = hash_password(&req.new_password)?;
    sqlx::query("UPDATE users SET password_hash = ? WHERE id = ?")
        .bind(&new_hash)
        .bind(&auth.user_id)
        .execute(&state.pool)
        .await?;
    Ok(Json(ApiResponse::new(ChangePasswordResponse { ok: true })))
}

// ---------------------------------------------------------------------------
// Tests — temp SQLite file with migrations applied; the real nook.db is
// never touched. Handlers are called directly; the AuthUser extractor is
// exercised via `from_request_parts` for the unauthenticated case.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::auth::{decode_token, AuthUser};
    use crate::db::connect_and_migrate;
    use axum::extract::FromRequestParts;
    use axum::http::Request;

    async fn test_state() -> AppState {
        let dir = std::env::temp_dir().join(format!("nook-auth-test-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let url = format!("sqlite://{}/test.db?mode=rwc", dir.display());
        let pool = connect_and_migrate(&url)
            .await
            .expect("migrations must run on temp db");
        AppState {
            pool,
            jwt_secret: "test-secret-for-auth".to_string(),
        }
    }

    fn state_arg(state: &AppState) -> State<AppState> {
        State(state.clone())
    }

    async fn register_user(
        state: &AppState,
        email: &str,
        password: &str,
        name: &str,
    ) -> AuthResponse {
        let (status, Json(body)) = register(
            state_arg(state),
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

    #[tokio::test]
    async fn register_validation_failures() {
        let state = test_state().await;
        // Bad email.
        let err = register(
            state_arg(&state),
            Json(RegisterRequest {
                email: "not-an-email".into(),
                password: "password123".into(),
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
        // Empty name.
        let err = register(
            state_arg(&state),
            Json(RegisterRequest {
                email: "a@b.co".into(),
                password: "password123".into(),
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
        let state = test_state().await;
        register_user(&state, "dup@nook.test", "password123", "Dup").await;
        let err = register(
            state_arg(&state),
            Json(RegisterRequest {
                email: "DUP@nook.test".into(), // case-insensitive duplicate
                password: "password123".into(),
                name: "Dup 2".into(),
                phone: None,
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Conflict(_)));
    }

    #[tokio::test]
    async fn register_always_creates_buyer_and_returns_token() {
        let state = test_state().await;
        let auth = register_user(&state, "buyer@nook.test", "password123", "Buyer").await;
        assert_eq!(auth.user.role, "buyer");
        assert_eq!(auth.user.email, "buyer@nook.test");
        // Token decodes to the same user; password_hash is never in the JSON.
        let claims = decode_token(&auth.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.sub, auth.user.id);
        assert_eq!(claims.role, "buyer");
        let json = serde_json::to_string(&auth.user).unwrap();
        assert!(!json.contains("password"));
        assert!(!json.contains("hash"));
    }

    #[tokio::test]
    async fn login_success_and_failure() {
        let state = test_state().await;
        register_user(&state, "login@nook.test", "password123", "Login").await;

        // Success.
        let Json(body) = login(
            state_arg(&state),
            Json(LoginRequest {
                email: "login@nook.test".into(),
                password: "password123".into(),
            }),
        )
        .await
        .expect("login must succeed");
        assert_eq!(body.data.user.email, "login@nook.test");
        assert!(!body.data.token.is_empty());

        // Wrong password → 401, generic message.
        let err = login(
            state_arg(&state),
            Json(LoginRequest {
                email: "login@nook.test".into(),
                password: "wrongpassword".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "invalid email or password"));

        // Unknown email → 401 with the IDENTICAL message (no user probing).
        let err = login(
            state_arg(&state),
            Json(LoginRequest {
                email: "nobody@nook.test".into(),
                password: "wrongpassword".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(ref m) if m == "invalid email or password"));
    }

    #[tokio::test]
    async fn token_roundtrip_via_login() {
        let state = test_state().await;
        let created = register_user(&state, "tok@nook.test", "password123", "Tok").await;
        let claims = decode_token(&created.token, &state.jwt_secret).unwrap();
        assert_eq!(claims.sub, created.user.id);
        assert_eq!(claims.email, "tok@nook.test");
        // 30-day TTL (within a minute of tolerance).
        let now = chrono::Utc::now().timestamp() as usize;
        assert!(claims.exp > now + 29 * 24 * 3600);
        assert!(claims.exp <= now + 30 * 24 * 3600 + 60);
        assert!(decode_token(&created.token, "wrong-secret").is_err());
    }

    #[tokio::test]
    async fn me_requires_auth_and_refresh_issues_new_token() {
        let state = test_state().await;
        let created = register_user(&state, "me@nook.test", "password123", "Me").await;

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

        let Json(refreshed) = refresh(auth, state_arg(&state)).await.unwrap();
        assert_eq!(refreshed.data.user.id, created.user.id);
        // A refresh issued in the same second is byte-identical (same claims,
        // same exp) — that is correct, not a bug. What matters is it decodes
        // to the same user with a fresh 30-day expiry.
        let refreshed_claims = decode_token(&refreshed.data.token, &state.jwt_secret).unwrap();
        assert_eq!(refreshed_claims.sub, created.user.id);
        assert!(
            refreshed_claims.exp >= decode_token(&created.token, &state.jwt_secret).unwrap().exp
        );
    }

    #[tokio::test]
    async fn update_me_and_change_password() {
        let state = test_state().await;
        let created = register_user(&state, "upd@nook.test", "password123", "Old Name").await;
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
            Json(ChangePasswordRequest {
                current_password: "nope-nope-nope".into(),
                new_password: "newpassword123".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::Unauthorized(_)));

        // Short new password → 400.
        let err = change_password(
            auth.clone(),
            state_arg(&state),
            Json(ChangePasswordRequest {
                current_password: "password123".into(),
                new_password: "short".into(),
            }),
        )
        .await
        .unwrap_err();
        assert!(matches!(err, ApiError::BadRequest(_)));

        // Success → old password stops working, new one works.
        let Json(ok) = change_password(
            auth.clone(),
            state_arg(&state),
            Json(ChangePasswordRequest {
                current_password: "password123".into(),
                new_password: "newpassword123".into(),
            }),
        )
        .await
        .unwrap();
        assert!(ok.data.ok);
        assert!(login(
            state_arg(&state),
            Json(LoginRequest {
                email: "upd@nook.test".into(),
                password: "password123".into()
            }),
        )
        .await
        .is_err());
        assert!(login(
            state_arg(&state),
            Json(LoginRequest {
                email: "upd@nook.test".into(),
                password: "newpassword123".into()
            }),
        )
        .await
        .is_ok());
    }
}
