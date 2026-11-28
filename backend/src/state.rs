//! Shared application state handed to every handler via `State<AppState>`.
//!
//! Contract for other workers: handlers take `State<AppState>` and use
//! `state.pool` for SQLx queries and `state.jwt_secret` only through
//! `crate::auth` helpers — never read the secret directly.

use sqlx::SqlitePool;

pub use crate::models::{Paginated, Pagination};

#[derive(Debug, Clone)]
pub struct AppState {
    pub pool: SqlitePool,
    pub jwt_secret: String,
}
