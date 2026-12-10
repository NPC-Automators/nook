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
    /// Council Loop 28 (E7 P2-1): every 429 carries its REAL
    /// remaining seconds. The old plain variant hardcoded
    /// `Retry-After: 60` even for the 900 s auth lockout and the
    /// 3600 s hourly windows, so a client obeying the header
    /// retried straight back into the lock. There is deliberately
    /// no default: each producer must supply the seconds until
    /// its own window/lock actually opens.
    #[error("too many requests: {0}")]
    TooManyRequests(String, u64),
    #[error("method not allowed: {0}")]
    MethodNotAllowed(String),
    /// Loop 51 (E7 P3-3): a failed `If-Match` /
    /// `If-Unmodified-Since` precondition on a GET (RFC 9110
    /// §13) — evaluated by the etag middleware, which owns the
    /// current representation's validator.
    #[error("precondition failed: {0}")]
    PreconditionFailed(String),
}

impl ApiError {
    /// The bare inner message, without the Display prefix
    /// ("bad request: …"). Loop 45 (E7 P3): the wire `message`
    /// is ALWAYS this bare form. Handler errors used to carry
    /// the Display prefix while the non-`ApiError` producers
    /// (fallback 404, rejection envelope, rate-limit 429/413)
    /// sent bare text — prefix drift any message-matching
    /// client breaks on. The stable `code` field already names
    /// the class, and every frontend mapper strips the prefix
    /// when present (suite/auth/seller), so bare is the
    /// compatible direction. `Display` keeps the prefix for
    /// server logs.
    pub fn message(&self) -> &str {
        match self {
            ApiError::NotFound(m)
            | ApiError::BadRequest(m)
            | ApiError::Unauthorized(m)
            | ApiError::Forbidden(m)
            | ApiError::Conflict(m)
            | ApiError::Internal(m)
            | ApiError::TooManyRequests(m, _)
            | ApiError::MethodNotAllowed(m)
            | ApiError::PreconditionFailed(m) => m,
        }
    }

    /// A 429 carrying the real remaining seconds until retry can
    /// succeed — see `TooManyRequests`.
    pub fn too_many_requests(message: &str, retry_after_secs: u64) -> Self {
        ApiError::TooManyRequests(message.to_string(), retry_after_secs.max(1))
    }

    pub fn code(&self) -> &'static str {
        match self {
            ApiError::NotFound(_) => "not_found",
            ApiError::BadRequest(_) => "bad_request",
            ApiError::Unauthorized(_) => "unauthorized",
            ApiError::Forbidden(_) => "forbidden",
            ApiError::Conflict(_) => "conflict",
            ApiError::Internal(_) => "internal_error",
            ApiError::TooManyRequests(..) => "too_many_requests",
            ApiError::MethodNotAllowed(_) => "method_not_allowed",
            ApiError::PreconditionFailed(_) => "precondition_failed",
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
            ApiError::TooManyRequests(..) => StatusCode::TOO_MANY_REQUESTS,
            ApiError::MethodNotAllowed(_) => StatusCode::METHOD_NOT_ALLOWED,
            ApiError::PreconditionFailed(_) => StatusCode::PRECONDITION_FAILED,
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
            // Loop 45: bare inner message, no Display prefix —
            // see `ApiError::message`.
            _ => self.message().to_string(),
        };
        let retry_after_secs = match &self {
            ApiError::TooManyRequests(_, secs) => Some((*secs).max(1)),
            _ => None,
        };
        let status = self.status();
        let body = Json(json!({
            "error": { "code": self.code(), "message": message }
        }));
        let mut res = (status, body).into_response();
        // Council Loop 1 (S-BE-2, E15 P3) + Loop 28 (E7 P2-1):
        // every 429 carries Retry-After with the producer's real
        // remaining seconds (auth lockout up to 900, hourly windows
        // up to 3600, write windows up to 60, upload gate 5).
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
        let err = ApiError::TooManyRequests("slow down".into(), 42);
        assert_eq!(err.code(), "too_many_requests");
        assert_eq!(err.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn precondition_failed_is_412() {
        // Loop 51 (E7 P3-3): failed If-Match /
        // If-Unmodified-Since -> 412 envelope.
        let err = ApiError::PreconditionFailed("If-Match precondition failed".into());
        assert_eq!(err.code(), "precondition_failed");
        assert_eq!(err.status(), StatusCode::PRECONDITION_FAILED);
        assert_eq!(err.message(), "If-Match precondition failed");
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
    async fn too_many_requests_carries_its_real_retry_after() {
        // Council Loop 28 (E7 P2-1): the header is the producer's
        // remaining seconds verbatim — a 900 s auth lockout must
        // not claim 60.
        let resp = ApiError::TooManyRequests("slow down".into(), 900).into_response();
        assert_eq!(resp.status(), StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            resp.headers().get(header::RETRY_AFTER).unwrap(),
            HeaderValue::from_static("900")
        );
        // Other errors carry no Retry-After.
        let resp = ApiError::BadRequest("nope".into()).into_response();
        assert!(!resp.headers().contains_key(header::RETRY_AFTER));
    }

    #[tokio::test]
    async fn too_many_requests_constructor_carries_its_own_secs() {
        // Council Loop 18 (BE-C, E8 §12): upload-gate 429s retry
        // in 5 s (FE layer parity).
        let err = ApiError::too_many_requests(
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
    async fn wire_message_is_bare_no_display_prefix() {
        // Loop 45 (E7 P3): every variant's wire `message` is
        // the bare inner text — the same shape the fallback
        // 404 / rejection envelope / rate-limit producers
        // always sent — while Display keeps its prefix for logs.
        for err in [
            ApiError::BadRequest("unknown sort 'x'".into()),
            ApiError::NotFound("product 1 not found".into()),
            ApiError::Unauthorized("invalid token".into()),
            ApiError::Forbidden("requires one of these roles: admin".into()),
            ApiError::Conflict("already checked in today".into()),
            ApiError::TooManyRequests("too many requests; try again later".into(), 30),
            ApiError::MethodNotAllowed("this method is not supported on this route".into()),
        ] {
            let want = err.message().to_string();
            assert!(err.to_string().ends_with(&want));
            let resp = err.into_response();
            let bytes = axum::body::to_bytes(resp.into_body(), usize::MAX)
                .await
                .unwrap();
            let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            assert_eq!(v["error"]["message"], want);
        }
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
