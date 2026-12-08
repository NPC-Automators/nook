//! Shared API error type. Every handler returns `Result<T, ApiError>`;
//! the `IntoResponse` impl renders the JSON envelope
//! `{"error": {"code": "...", "message": "..."}}`.

use axum::http::{header, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

pub type Result<T> = std::result::Result<T, ApiError>;

#[derive(Debug, thiserror::Error)]
pub enum ApiError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("bad request: {0}")]
    BadRequest(String),
    #[error("unauthorized: {0}")]
    Unauthorized(String),
    #[error("forbidden: {0}")]
    Forbidden(String),
    #[error("conflict: {0}")]
    Conflict(String),
    #[error("internal error: {0}")]
    Internal(String),
    #[error("too many requests: {0}")]
    TooManyRequests(String),
    /// Council Loop 18 (BE-C, E8 §12): a 429 whose Retry-After is
    /// not the shared 60 s write-window value (upload-gate
    /// rejections retry in 5 s, matching the FE proxy layer).
    /// Same code/status/message shape as `TooManyRequests`.
    #[error("too many requests: {0}")]
    TooManyRequestsRetryAfter(String, u64),
    #[error("method not allowed: {0}")]
    MethodNotAllowed(String),
}

impl ApiError {
    /// A 429 carrying an explicit Retry-After (seconds) instead of
    /// the default 60 — see `TooManyRequestsRetryAfter`.
    pub fn too_many_requests_retry_after(message: &str, retry_after_secs: u64) -> Self {
        ApiError::TooManyRequestsRetryAfter(message.to_string(), retry_after_secs)
    }

    pub fn code(&self) -> &'static str {
        match self {
            ApiError::NotFound(_) => "not_found",
            ApiError::BadRequest(_) => "bad_request",
            ApiError::Unauthorized(_) => "unauthorized",
            ApiError::Forbidden(_) => "forbidden",
            ApiError::Conflict(_) => "conflict",
            ApiError::Internal(_) => "internal_error",
            ApiError::TooManyRequests(_) | ApiError::TooManyRequestsRetryAfter(_, _) => {
                "too_many_requests"
            }
            ApiError::MethodNotAllowed(_) => "method_not_allowed",
        }
    }

    pub fn status(&self) -> StatusCode {
        match self {
            ApiError::NotFound(_) => StatusCode::NOT_FOUND,
            ApiError::BadRequest(_) => StatusCode::BAD_REQUEST,
            ApiError::Unauthorized(_) => StatusCode::UNAUTHORIZED,
            ApiError::Forbidden(_) => StatusCode::FORBIDDEN,
            ApiError::Conflict(_) => StatusCode::CONFLICT,
            ApiError::Internal(_) => StatusCode::INTERNAL_SERVER_ERROR,
            ApiError::TooManyRequests(_) | ApiError::TooManyRequestsRetryAfter(_, _) => {
                StatusCode::TOO_MANY_REQUESTS
            }
            ApiError::MethodNotAllowed(_) => StatusCode::METHOD_NOT_ALLOWED,
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        // B1-10: internal failures render as a fixed generic message to
        // the client; the detail stays in the server logs only.
        let message = match &self {
            ApiError::Internal(_) => {
                tracing::error!(error = %self, "internal error");
                "internal error".to_string()
            }
            _ => self.to_string(),
        };
        let retry_after_secs = match &self {
            ApiError::TooManyRequests(_) => Some(60),
            ApiError::TooManyRequestsRetryAfter(_, secs) => Some(*secs),
            _ => None,
        };
        let status = self.status();
        let body = Json(json!({
            "error": { "code": self.code(), "message": message }
        }));
        let mut res = (status, body).into_response();
        // Council Loop 1 (S-BE-2, E15 P3): write-endpoint and
        // auth-lockout 429s carry Retry-After so clients know when
        // to retry. The read limiter sets its own exact value; the
        // per-user write caps all share a 60 s window, so 60 here.
        if let Some(secs) = retry_after_secs {
            if let Ok(value) = HeaderValue::from_str(&secs.to_string()) {
                res.headers_mut().insert(header::RETRY_AFTER, value);
            }
        }
        res
    }
}

// SQLx errors become Internal (never leak DB detail to the client),
// except unique-constraint violations, which are a Conflict.
impl From<sqlx::Error> for ApiError {
    fn from(err: sqlx::Error) -> Self {
        match &err {
            sqlx::Error::Database(db_err)
                if db_err.is_unique_violation()
                    || db_err.message().contains("UNIQUE constraint failed") =>
            {
                ApiError::Conflict("a record with that unique value already exists".into())
            }
            sqlx::Error::RowNotFound => ApiError::NotFound("record not found".into()),
            other => {
                tracing::error!(error = %other, "database error");
                ApiError::Internal("database error".into())
            }
        }
    }
}

// B1-10: JWT failures map to a fixed message — the library's reason
// (ExpiredSignature, InvalidSignature, …) must not reach the client,
// where it would act as a token-state oracle. Detail is logged server-side.
impl From<jsonwebtoken::errors::Error> for ApiError {
    fn from(err: jsonwebtoken::errors::Error) -> Self {
        tracing::debug!(error = %err, "jwt decode failed");
        ApiError::Unauthorized("invalid token".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jwt_failures_map_to_fixed_message() {
        let err =
            jsonwebtoken::errors::Error::from(jsonwebtoken::errors::ErrorKind::ExpiredSignature);
        let api: ApiError = err.into();
        assert!(matches!(api, ApiError::Unauthorized(ref m) if m == "invalid token"));
        let err =
            jsonwebtoken::errors::Error::from(jsonwebtoken::errors::ErrorKind::InvalidSignature);
        let api: ApiError = err.into();
        assert!(matches!(api, ApiError::Unauthorized(ref m) if m == "invalid token"));
    }

    #[test]
    fn too_many_requests_is_429() {
        let err = ApiError::TooManyRequests("slow down".into());
        assert_eq!(err.code(), "too_many_requests");
        assert_eq!(err.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn method_not_allowed_is_405() {
        // Council Loop 5 (S-BE-1, E8-P3-3): wrong-method calls answer
        // the standard envelope with code "method_not_allowed".
        let err = ApiError::MethodNotAllowed("method not allowed".into());
        assert_eq!(err.code(), "method_not_allowed");
        assert_eq!(err.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn too_many_requests_carries_retry_after_60() {
        // Council Loop 1 (S-BE-2, E15 P3): every ApiError 429
        // (write endpoints + auth lockouts) carries Retry-After: 60.
        let resp = ApiError::TooManyRequests("slow down".into()).into_response();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            resp.headers().get(header::RETRY_AFTER).unwrap(),
            HeaderValue::from_static("60")
        );
        // Other errors carry no Retry-After.
        let resp = ApiError::BadRequest("nope".into()).into_response();
        assert!(!resp.headers().contains_key(header::RETRY_AFTER));
    }

    #[tokio::test]
    async fn too_many_requests_retry_after_carries_its_own_secs() {
        // Council Loop 18 (BE-C, E8 §12): upload-gate 429s retry
        // in 5 s (FE layer parity), not the shared 60.
        let err = ApiError::too_many_requests_retry_after(
            "too many uploads in progress; try again in a few seconds",
            5,
        );
        assert_eq!(err.code(), "too_many_requests");
        assert_eq!(
            err.to_string(),
            "too many requests: too many uploads in progress; try again in a few seconds"
        );
        let resp = err.into_response();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            resp.headers().get(header::RETRY_AFTER).unwrap(),
            HeaderValue::from_static("5")
        );
    }

    #[tokio::test]
    async fn internal_error_response_is_generic() {
        let resp = ApiError::Internal("db password exploded: hunter2".into()).into_response();
        assert_eq!(resp.status(), StatusCode::INTERNAL_SERVER_ERROR);
        let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "internal_error");
        assert_eq!(v["error"]["message"], "internal error");
        assert!(!v.to_string().contains("hunter2"));
    }
}
