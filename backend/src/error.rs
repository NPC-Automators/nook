//! Shared API error type. Every handler returns `Result<T, ApiError>`;
//! the `IntoResponse` impl renders the JSON envelope
//! `{"error": {"code": "...", "message": "..."}}`.

use axum::http::StatusCode;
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
}

impl ApiError {
    pub fn code(&self) -> &'static str {
        match self {
            ApiError::NotFound(_) => "not_found",
            ApiError::BadRequest(_) => "bad_request",
            ApiError::Unauthorized(_) => "unauthorized",
            ApiError::Forbidden(_) => "forbidden",
            ApiError::Conflict(_) => "conflict",
            ApiError::Internal(_) => "internal_error",
            ApiError::TooManyRequests(_) => "too_many_requests",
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
            ApiError::TooManyRequests(_) => StatusCode::TOO_MANY_REQUESTS,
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
        let body = Json(json!({
            "error": { "code": self.code(), "message": message }
        }));
        (self.status(), body).into_response()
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
