//! Runtime configuration, read from the environment.
//!
//! | Variable      | Default                         | Notes                          |
//! |---------------|---------------------------------|--------------------------------|
//! | `DATABASE_URL`| `sqlite://nook.db`              | Relative to the backend dir    |
//! | `JWT_SECRET`  | `dev-secret-change-me`          | Set a long random value in prod|
//! | `PORT`        | `3001`                          | Listens on 127.0.0.1           |

use std::env;

/// JWT lifetime for freshly issued tokens: 30 days.
pub const JWT_TTL_SECS: i64 = 30 * 24 * 60 * 60;

#[derive(Debug, Clone)]
pub struct Config {
    pub database_url: String,
    pub jwt_secret: String,
    pub port: u16,
}

impl Config {
    pub fn from_env() -> Self {
        let database_url =
            env::var("DATABASE_URL").unwrap_or_else(|_| "sqlite://nook.db".to_string());
        let jwt_secret = env::var("JWT_SECRET").unwrap_or_else(|_| {
            tracing::warn!(
                "JWT_SECRET not set — using insecure dev default. Set JWT_SECRET before deploying."
            );
            "dev-secret-change-me".to_string()
        });
        let port = env::var("PORT")
            .ok()
            .and_then(|v| v.parse().ok())
            .unwrap_or(3001);
        Self {
            database_url,
            jwt_secret,
            port,
        }
    }
}
