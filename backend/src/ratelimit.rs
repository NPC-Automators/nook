//! Small in-process fixed-window rate limiter (2026-11-29 security audit).
//!
//! The auth/reset endpoints already have the per-email + per-IP
//! `AttemptTracker` lockout, but every other write endpoint (checkout,
//! reviews, coin exchange, IPR reports, affiliate signup) had NO abuse
//! limit at all — a single account could hammer them without bound.
//! This fills that gap without a new dependency: one shared limiter,
//! keyed per user (or per IP where there is no user), generous limits
//! that normal use never hits.
//!
//! Limits are per 60-second window. Like the auth tracker this is
//! process-local and resets on restart — it is abuse friction, not a
//! distributed quota. A `tower_governor`-style middleware would replace
//! it if the service ever runs multi-process.

use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use crate::error::ApiError;

/// Bound on tracked keys so a flood of distinct keys cannot grow the
/// map without limit; when full, expired windows are pruned.
const MAX_TRACKED_KEYS: usize = 10_000;

#[derive(Debug, Clone, Copy)]
struct Window {
    count: u32,
    started: Instant,
}

#[derive(Debug)]
pub struct RateLimiter {
    windows: HashMap<String, Window>,
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            windows: HashMap::new(),
        }
    }

    /// Allow one event for `key` (max `limit` per `window`)? Returns
    /// `Ok(())` when allowed, `Err(TooManyRequests)` when the window
    /// is exhausted. A new window starts when the old one expires.
    pub fn check(&mut self, key: &str, limit: u32, window: Duration) -> Result<(), ApiError> {
        if self.windows.len() >= MAX_TRACKED_KEYS {
            let now = Instant::now();
            self.windows
                .retain(|_, w| now.duration_since(w.started) < window);
        }
        let now = Instant::now();
        let entry = self.windows.entry(key.to_string()).or_insert(Window {
            count: 0,
            started: now,
        });
        if now.duration_since(entry.started) >= window {
            entry.count = 0;
            entry.started = now;
        }
        entry.count += 1;
        if entry.count > limit {
            return Err(ApiError::TooManyRequests(
                "too many requests; try again later".into(),
            ));
        }
        Ok(())
    }
}

impl Default for RateLimiter {
    fn default() -> Self {
        Self::new()
    }
}

static LIMITER: LazyLock<Mutex<RateLimiter>> = LazyLock::new(|| Mutex::new(RateLimiter::new()));

fn lock_limiter() -> std::sync::MutexGuard<'static, RateLimiter> {
    LIMITER.lock().unwrap_or_else(|e| e.into_inner())
}

/// Shared-limiter check: `scope` names the endpoint family, `id` is the
/// caller (user id). Limits are deliberately generous — normal use never
/// hits them; only automated abuse does.
pub fn check_rate(scope: &str, id: &str, limit: u32) -> Result<(), ApiError> {
    check_rate_window(scope, id, limit, Duration::from_secs(60))
}

/// Same check with an explicit window (registration caps are per hour,
/// not per minute).
pub fn check_rate_window(
    scope: &str,
    id: &str,
    limit: u32,
    window: Duration,
) -> Result<(), ApiError> {
    lock_limiter().check(&format!("{scope}:{id}"), limit, window)
}

/// Per-minute caps for the write endpoints that previously had none.
pub mod limits {
    /// Checkout attempts per user per minute.
    pub const CHECKOUT_PER_MIN: u32 = 30;
    /// Review posts per user per minute.
    pub const REVIEW_PER_MIN: u32 = 20;
    /// Coin→coupon exchanges per user per minute.
    pub const COIN_EXCHANGE_PER_MIN: u32 = 10;
    /// IPR reports per user per minute.
    pub const IPR_PER_MIN: u32 = 10;
    /// Affiliate signups per user per minute.
    pub const AFFILIATE_PER_MIN: u32 = 10;
    /// Product-question posts per user per minute.
    pub const QA_PER_MIN: u32 = 10;
    /// Account / seller-store creations per IP per hour (backend
    /// phase, F-04). Normal use is one; only mass creation hits it.
    pub const REGISTER_PER_HOUR: u32 = 10;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn window_allows_up_to_limit_then_blocks() {
        let mut limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        for _ in 0..5 {
            assert!(limiter.check("u1", 5, window).is_ok());
        }
        assert!(limiter.check("u1", 5, window).is_err());
        // Another key is unaffected.
        assert!(limiter.check("u2", 5, window).is_ok());
    }

    #[test]
    fn expired_window_resets() {
        let mut limiter = RateLimiter::new();
        let window = Duration::from_millis(1);
        assert!(limiter.check("u1", 1, window).is_ok());
        assert!(limiter.check("u1", 1, window).is_err());
        std::thread::sleep(Duration::from_millis(2));
        assert!(limiter.check("u1", 1, window).is_ok());
    }
}
