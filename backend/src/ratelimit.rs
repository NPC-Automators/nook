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
use std::net::SocketAddr;
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use std::borrow::Cow;

use axum::body::Body;
use axum::extract::{ConnectInfo, MatchedPath};
use axum::http::{Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;

use crate::error::ApiError;

/// Bound on tracked keys so a flood of distinct keys cannot grow the
/// map without limit (Loop 30 P2). At the cap, EXPIRED windows are
/// evicted first; if every tracked window is still active, a NEW
/// key is refused (429) rather than inserted past the cap or
/// evicting a live window — evicting a live window would reset
/// that key's limit, so a flood could launder its own hourly
/// register/contact window by minting 10 000 throwaway keys.
/// Existing keys are never refused by the cap. Same fail-closed
/// shape as `upload_gate`.
const MAX_TRACKED_KEYS: usize = 10_000;

#[derive(Debug, Clone, Copy)]
struct Window {
    count: u32,
    started: Instant,
    /// This entry's OWN window length. The old prune compared every
    /// entry against the CALLER's window, so a 60 s check at the cap
    /// deleted hourly (and 24 h) windows started >60 s ago —
    /// resetting REGISTER/CONTACT/product-creation caps — while an
    /// hourly check kept dead 60 s windows for an hour (Loop 30 P2,
    /// hourly prune bug).
    window: Duration,
}

#[derive(Debug)]
pub struct RateLimiter {
    windows: HashMap<String, Window>,
}

/// Outcome of a rate check, with the numbers a client needs for
/// `RateLimit-*` / `Retry-After` headers. `remaining` is how many
/// more events the window allows; `reset_secs` is seconds until
/// the window rolls over.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RateCheck {
    pub allowed: bool,
    pub remaining: u32,
    pub reset_secs: u64,
}

/// Buckets minted from unverified bearer material, before auth:
/// anyone can mint these keys at will, so they are the evictable
/// partition of the shared map (Batch A F2).
fn is_unverified_key(key: &str) -> bool {
    key.starts_with("admin-write:tok:")
        || key.starts_with("coupon-validate:tok:")
        || key.starts_with("auth-refresh:sess:")
}

impl RateLimiter {
    pub fn new() -> Self {
        Self {
            windows: HashMap::new(),
        }
    }

    /// Check one event for `key` and report the outcome. A new window
    /// starts when the old one expires.
    pub fn check_info(&mut self, key: &str, limit: u32, window: Duration) -> RateCheck {
        self.check_info_n(key, limit, window, 1)
    }

    /// Report `key`'s current window WITHOUT consuming an event
    /// (Loop 42): the register handler owns the 10/hour cap, so
    /// the middleware peeks after the handler runs to put truthful
    /// `RateLimit-*` headers on success and error alike. An
    /// absent/expired window reports the full allowance.
    pub fn peek_info(&self, key: &str, limit: u32, window: Duration) -> RateCheck {
        let now = Instant::now();
        match self.windows.get(key) {
            Some(entry) if now.duration_since(entry.started) < window => RateCheck {
                allowed: entry.count <= limit,
                remaining: limit.saturating_sub(entry.count),
                reset_secs: window
                    .as_secs()
                    .saturating_sub(now.duration_since(entry.started).as_secs())
                    .max(1),
            },
            _ => RateCheck {
                allowed: true,
                remaining: limit,
                reset_secs: window.as_secs().max(1),
            },
        }
    }

    /// Check `n` events at once (Loop 16, BE-7: one validate-many
    /// request guesses up to 10 coupon codes, so it must cost 10
    /// attempts, not 1). The whole batch is allowed or blocked
    /// together; a blocked batch still consumes its attempts, like a
    /// blocked single check does.
    pub fn check_info_n(&mut self, key: &str, limit: u32, window: Duration, n: u32) -> RateCheck {
        let now = Instant::now();
        if let Err(reset_secs) = self.admit(key, now) {
            return RateCheck {
                allowed: false,
                remaining: 0,
                reset_secs,
            };
        }
        let entry = self.windows.entry(key.to_string()).or_insert(Window {
            count: 0,
            started: now,
            window,
        });
        if now.duration_since(entry.started) >= window {
            entry.count = 0;
            entry.started = now;
        }
        entry.window = window;
        entry.count = entry.count.saturating_add(n.max(1));
        let elapsed_secs = now.duration_since(entry.started).as_secs();
        if entry.count > limit {
            RateCheck {
                allowed: false,
                remaining: 0,
                reset_secs: window.as_secs().saturating_sub(elapsed_secs).max(1),
            }
        } else {
            RateCheck {
                allowed: true,
                remaining: limit - entry.count,
                reset_secs: window.as_secs().saturating_sub(elapsed_secs).max(1),
            }
        }
    }

    /// Evict windows expired by their OWN length. Returns how many
    /// were removed. Only called at the cap, so the O(n) scan is
    /// paid only under a distinct-key flood.
    fn prune_expired(&mut self, now: Instant) -> usize {
        let before = self.windows.len();
        self.windows
            .retain(|_, w| now.duration_since(w.started) < w.window);
        before - self.windows.len()
    }

    /// May `key` be tracked? Existing keys always; new keys only
    /// below the cap (after evicting expired windows). `Err(secs)`
    /// is the soonest any tracked window expires — the honest
    /// Retry-After for a cap refusal.
    fn admit(&mut self, key: &str, now: Instant) -> Result<(), u64> {
        if self.windows.contains_key(key) || self.windows.len() < MAX_TRACKED_KEYS {
            return Ok(());
        }
        self.prune_expired(now);
        if self.windows.len() < MAX_TRACKED_KEYS {
            return Ok(());
        }
        // Batch A (hacker agent-02 F2, map-fill DoS): buckets
        // keyed on UNVERIFIED bearer material (fake-token admin
        // writes, coupon validate, forged refresh sessions) are
        // evictable. A new legitimate key at cap evicts the
        // oldest unverified window instead of fail-closing;
        // a new unverified key at cap is refused rather than
        // evicting legitimate windows. Evicting a live token
        // bucket only resets that session's cap — the per-IP
        // backstops (checked first) still bound the flood.
        if !is_unverified_key(key) {
            let victim = self
                .windows
                .iter()
                .filter(|(k, _)| is_unverified_key(k))
                .min_by_key(|(_, w)| w.started)
                .map(|(k, _)| k.clone());
            if let Some(victim) = victim {
                self.windows.remove(&victim);
                return Ok(());
            }
        }
        let soonest = self
            .windows
            .values()
            .map(|w| w.window.saturating_sub(now.duration_since(w.started)))
            .min()
            .unwrap_or(Duration::from_secs(60));
        Err((soonest.as_secs() + u64::from(soonest.subsec_nanos() > 0)).max(1))
    }

    /// Allow one event for `key` (max `limit` per `window`)? Returns
    /// `Ok(())` when allowed, `Err(TooManyRequests)` (carrying the
    /// window's real remaining seconds) when it is exhausted. A new
    /// window starts when the old one expires.
    pub fn check(&mut self, key: &str, limit: u32, window: Duration) -> Result<(), ApiError> {
        self.check_n(key, limit, window, 1)
    }

    /// Allow `n` events at once for `key` (max `limit` per
    /// `window`)? Council Loop 17 (BE-C, E8 §12): a bulk product
    /// import of 500 must cost 500 against the per-store creation
    /// window, not 1 — otherwise the per-request bulk cap is the
    /// only bound and repeated bulk calls flood the catalogue.
    /// The whole batch is allowed or blocked together, so callers
    /// can pre-flight a batch before writing any of it. Unlike
    /// [`Self::check_info_n`] (guessing friction: a blocked batch
    /// still consumes), a blocked batch here consumes NOTHING:
    /// this is a creation quota, and a seller at 1998/2000 who
    /// tries a 500-import must still be able to import the 2 that
    /// fit instead of being locked out for the rest of the window.
    pub fn check_n(
        &mut self,
        key: &str,
        limit: u32,
        window: Duration,
        n: u32,
    ) -> Result<(), ApiError> {
        self.check_n_info(key, limit, window, n)
            .map(|_| ())
            .map_err(|(err, _)| err)
    }

    /// [`Self::check_n`] plus the [`RateCheck`] numbers, on
    /// success AND on refusal (Loop 45, E7 P3): a handler that
    /// charges in-handler (checkout preview's coupon-oracle
    /// cap) needs them to stamp `RateLimit-*` headers on
    /// whatever response follows — success, a later 400, or
    /// the 429 itself. Semantics are `check_n`'s exactly: a
    /// blocked batch consumes nothing, so `remaining` on
    /// refusal is the allowance still in the window (which a
    /// smaller batch may still fit), not a pinned 0.
    pub fn check_n_info(
        &mut self,
        key: &str,
        limit: u32,
        window: Duration,
        n: u32,
    ) -> Result<RateCheck, (ApiError, RateCheck)> {
        let now = Instant::now();
        if let Err(secs) = self.admit(key, now) {
            return Err((
                ApiError::too_many_requests("too many requests; try again later", secs),
                RateCheck {
                    allowed: false,
                    remaining: 0,
                    reset_secs: secs,
                },
            ));
        }
        let entry = self.windows.entry(key.to_string()).or_insert(Window {
            count: 0,
            started: now,
            window,
        });
        if now.duration_since(entry.started) >= window {
            entry.count = 0;
            entry.started = now;
        }
        entry.window = window;
        if entry.count.saturating_add(n.max(1)) > limit {
            // Loop 28 (E7 P2-1): real remaining seconds in THIS
            // window (60 s write caps, 3600 s hourly caps), rounded
            // up so obeying the header never retries early.
            let remaining = window.saturating_sub(now.duration_since(entry.started));
            let secs = (remaining.as_secs() + u64::from(remaining.subsec_nanos() > 0)).max(1);
            return Err((
                ApiError::too_many_requests("too many requests; try again later", secs),
                RateCheck {
                    allowed: false,
                    remaining: limit.saturating_sub(entry.count),
                    reset_secs: secs,
                },
            ));
        }
        entry.count = entry.count.saturating_add(n.max(1));
        Ok(RateCheck {
            allowed: true,
            remaining: limit - entry.count,
            reset_secs: window
                .as_secs()
                .saturating_sub(now.duration_since(entry.started).as_secs())
                .max(1),
        })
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

/// Key for the process-global limiter.
///
/// Production: the caller's key unchanged.
///
/// Tests: namespaced by the running test's name (libtest names
/// each test thread after its test, and `#[tokio::test]`'s
/// current-thread runtime keeps handler calls on that thread).
/// The limiter is process-global while test fixtures reuse the
/// same user ids / IPs across tests, so without this the whole
/// suite shares e.g. one 30/min checkout bucket for the seed
/// buyer and unrelated tests 429 each other in parallel runs
/// (CI failure 2026-12-25: orders checkout `TooManyRequests`).
/// Within one test the bucket is still shared exactly as in
/// production, so tests that assert a cap trips keep asserting
/// the real limit; only cross-test bleed is removed.
fn global_key(key: &str) -> String {
    #[cfg(test)]
    {
        if let Some(test) = std::thread::current().name() {
            return format!("{key}\u{1f}test:{test}");
        }
    }
    key.to_string()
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
    lock_limiter().check(&global_key(&format!("{scope}:{id}")), limit, window)
}

/// Counted variant of [`check_rate_window`] (Council Loop 17,
/// BE-C): one call costs `n` events against the same window, so a
/// batch endpoint is charged per item, not per request. Existing
/// callers are unaffected — `check_rate_window` is exactly `n = 1`.
pub fn check_rate_window_n(
    scope: &str,
    id: &str,
    limit: u32,
    window: Duration,
    n: u32,
) -> Result<(), ApiError> {
    lock_limiter().check_n(&global_key(&format!("{scope}:{id}")), limit, window, n)
}

/// [`check_rate_window_n`] returning the [`RateCheck`] for
/// `RateLimit-*` headers, on success and refusal alike
/// (Loop 45 — see [`RateLimiter::check_n_info`]).
pub fn check_rate_window_n_info(
    scope: &str,
    id: &str,
    limit: u32,
    window: Duration,
    n: u32,
) -> Result<RateCheck, (ApiError, RateCheck)> {
    lock_limiter().check_n_info(&global_key(&format!("{scope}:{id}")), limit, window, n)
}

/// Write-churn cap (Loop 19, E8 §15): one shared per-user window
/// for the repeatable own-row PATCH family — see
/// [`limits::WRITE_CHURN_PER_MIN`]. Call after auth/ownership, so
/// probing other people's rows keeps its 404 and burns no quota.
pub fn check_write_churn(user_id: &str) -> Result<(), ApiError> {
    check_rate("write-churn", user_id, limits::WRITE_CHURN_PER_MIN)
}

/// Cart write cap (Loop 20, E8 §4): separate, higher per-user window
/// for cart add/update/delete/clear — see
/// [`limits::CART_WRITE_PER_MIN`]. Call after auth.
pub fn check_cart_write(user_id: &str) -> Result<(), ApiError> {
    check_rate("cart-write", user_id, limits::CART_WRITE_PER_MIN)
}

/// Seller heavy-write cap (Loop 19, E8 §15): product PATCH +
/// inventory PATCHes share one per-store window — see
/// [`limits::SELLER_HEAVY_WRITE_PER_MIN`]. Call after ownership.
pub fn check_seller_heavy_write(store_id: &str) -> Result<(), ApiError> {
    check_rate(
        "seller-heavy-write",
        store_id,
        limits::SELLER_HEAVY_WRITE_PER_MIN,
    )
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
    /// Contact-form messages per IP per hour (2026-12-08). The form
    /// is public (no account), so this is the spam ceiling for the
    /// `contact_messages` inbox; a human sends one, maybe two.
    /// Enforced in `routes::contact` after validation, so malformed
    /// submissions never burn the budget.
    pub const CONTACT_PER_HOUR: u32 = 10;
    /// Coupon-code guesses per session per minute (Council Loop 16,
    /// E8 P2 / BE-7). `POST /coupons/validate` costs 1 attempt,
    /// `validate-many` costs one per code in the body (≤10), and
    /// `POST /coupons/:code/collect` is capped per user in its
    /// handler at the same rate. 30/min is far above manual entry or
    /// the checkout auto-apply loop (one validate-many per render),
    /// but makes guessing a 32-bit coin-exchange code (`EXCH-` + 8
    /// hex) hopeless and a 3-char seller code slow. The validate
    /// handlers live in `routes/coupons.rs`; the cap is enforced in
    /// the [`read_rate_limit`] middleware keyed by a hash of the
    /// bearer token (per-session ≈ per-user; the raw token is never
    /// stored or logged) plus the IP backstop below, because the
    /// middleware has no JWT secret to resolve the user id — and
    /// trusting an unverified `sub` claim would let a guesser rotate
    /// fake subs, or exhaust a victim's bucket.
    pub const COUPON_VALIDATE_PER_MIN: u32 = 30;
    /// Coupon-code guesses per client IP per minute, across all
    /// sessions (Loop 16, BE-7 backstop): rotating accounts/tokens
    /// from one address still hits a ceiling, while a shared NAT /
    /// the loopback proxy serving several real buyers stays far
    /// under it in normal use.
    pub const COUPON_VALIDATE_IP_PER_MIN: u32 = 120;
    /// Coupon collects per user per minute (Loop 16, BE-7), enforced
    /// in `slice_b4::collect_coupon` where the authenticated user id
    /// is known. Same guessing bound as validate.
    pub const COUPON_COLLECT_PER_MIN: u32 = 30;
    /// Repeatable own-row write churn per user per minute (Council
    /// Loop 19, E8 §15; buyer family added Loop 20, E8 §4): writes
    /// that rewrite the caller's own rows (seller store/coupon,
    /// buyer review edit, PATCH /auth/me, notification prefs,
    /// wishlist add/remove, store follow/unfollow, notification
    /// read/read-all, address/payment-method create/update/delete/
    /// set-default cycles) had no per-user rate, so one account
    /// could loop them and hold SQLite's single writer against
    /// everyone else. Row caps (20 addresses, 10 payment methods)
    /// do not bound create/delete cycles. Shared bucket across the
    /// family; 120/min = 2/s sustained is far above the
    /// human-paced, sequential frontend forms.
    pub const WRITE_CHURN_PER_MIN: u32 = 120;
    /// Cart writes per user per minute (Loop 20, E8 §4): cart
    /// add/update/delete/clear were uncapped, but cart is the one
    /// buyer write with a legitimate burst shape — quantity
    /// steppers fire one PUT per tap (a 10-PUT inc-burst is normal)
    /// and held-line restore re-adds lines in a loop. Separate
    /// bucket at 300/min = 5/s sustained: a 10-PUT burst uses 1/30
    /// of the window, and even 30 such bursts in a minute pass,
    /// while an add/delete churn loop is bounded. Deliberately NOT
    /// the shared 120/min write-churn bucket, so profile/wishlist
    /// activity can never starve cart taps (or vice versa).
    pub const CART_WRITE_PER_MIN: u32 = 300;
    /// Heaviest seller writes per store per minute (Loop 19, E8
    /// §15): product PATCH (full variant/attribute/image rewrite
    /// in one tx) plus inventory/variant stock PATCHes share this
    /// bucket, keyed by store so staff/admin edits of one store
    /// count together. 60/min = 1/s sustained; the seller UI saves
    /// one product/stock row per human action.
    pub const SELLER_HEAVY_WRITE_PER_MIN: u32 = 60;
    /// `POST /auth/refresh` per session per minute (Loop 19, E8
    /// §15): was an unlimited JWT re-mint + user fetch. The
    /// frontend refreshes proactively near expiry and once on a
    /// 401, deduped per tab, so 60/min never binds legitimate use
    /// (even many tabs), while a refresh loop is bounded. Enforced
    /// in [`read_rate_limit`] middleware — see
    /// `auth_refresh_rate_limit` for the session bucket key.
    pub const AUTH_REFRESH_PER_MIN: u32 = 60;
    /// `POST /auth/login` attempts per client IP per minute
    /// (Loop 42, E7 P3): login had only the failure lockout
    /// (5 failures/15 min per email+IP, in `routes::auth`) and
    /// carried no `RateLimit-*` headers, so a client could not
    /// see any auth budget. This per-IP attempt ceiling is far
    /// above human use (and shared-NAT use) and exists so the
    /// headers on every login response — success, 401, 422 —
    /// report a real, enforced budget. The failure lockout is
    /// unchanged and remains the stricter bound on guessing.
    pub const AUTH_LOGIN_PER_MIN: u32 = 60;
    /// Public read GETs per client IP per endpoint per minute (Council
    /// Loop 1, F17 / E15 P2; Loop 4, S-BE-1: per-ENDPOINT buckets).
    /// 600/min = 10/s sustained on ONE endpoint: a page load fans out
    /// 10–14 API calls (full-catalogue prefetch, F3; search facet
    /// hydration walks up to 10 `/products` pages per render), so a
    /// single load used to trip the old single global bucket — and all
    /// council agents browsing localhost:3000 share the one 127.0.0.1
    /// bucket, so eight agents summed into it. Bucketing per endpoint
    /// keeps a normal load (≤ ~40/min on any one endpoint, even a
    /// 34-tab tour) far below the cap while a scraper hammering one
    /// endpoint still trips it within a minute. The catalogue is
    /// public data, so this is availability friction, not secrecy —
    /// enumeration in ~8 requests was never the leak. `/health` and
    /// `/uploads/*` are NOT counted (watchdog probes and product
    /// images must never be throttled).
    pub const READ_GETS_PER_MIN: u32 = 600;
    /// Admin + affiliate-studio/plus writes per session (or IP
    /// when no bearer token) per minute (2026-12-18 scan,
    /// Backend API: write rate-limit gaps in studio/plus; admin
    /// writes had no cap at all — a compromised/stuck admin
    /// client could loop mutations and hold SQLite's single
    /// writer). 120/min = 2/s sustained is far above human
    /// admin-console use (each action is a deliberate form
    /// submit) and above studio bulk actions (one call per
    /// batch). Enforced in [`read_rate_limit`] middleware by
    /// path prefix, keyed on the bearer-token hash like coupon
    /// validate (raw token never stored), IP as fallback.
    /// Broadcast/backup carry stricter in-handler hourly caps.
    pub const ADMIN_WRITE_PER_MIN: u32 = 120;
    /// Batch A (hacker agent-02 F2): per-IP backstop for
    /// admin/affiliate writes, checked BEFORE the unverified
    /// bearer-token bucket is minted, so rotating fake bearers
    /// from one IP cannot fill the shared limiter map. Generous
    /// for shared NAT with several real admins.
    pub const ADMIN_WRITE_IP_PER_MIN: u32 = 600;
    /// Batch A: per-IP backstop for refresh session buckets
    /// (forged sub+iat mints a key per request), checked first.
    pub const AUTH_REFRESH_IP_PER_MIN: u32 = 240;
}

/// Parameterized GET routes, as templates (Loop 16, E8 P3 / BE-7).
/// The read limiter used to key on the concrete path, so
/// `/coupons/CODE1`, `/coupons/CODE2`, … each got a fresh
/// 600/min bucket and enumeration of id/code routes was effectively
/// unthrottled. Keying on the route template makes every code/id
/// share its endpoint's bucket. Axum's `MatchedPath` would give
/// this for free, but it is inserted during routing — inside this
/// outer middleware — so it is not visible here with the current
/// wiring in `main.rs` (we still prefer it when present, in case
/// the layer ever becomes a `route_layer`). Keep this table and
/// [`READ_STATIC_PATHS`] in sync with the GET routes in
/// `routes/*.rs` + `main.rs`: anything matching neither is an
/// unmatched route and shares the single [`UNMATCHED_TEMPLATE`]
/// bucket per IP (Loop 31 P2-1) — it must NEVER fall back to the
/// concrete path, or a bogus-path walk mints a fresh key per path
/// and fills the shared 10k map, fail-closing every new key.
const READ_ROUTE_TEMPLATES: &[&str] = &[
    "/api/v1/products/:id",
    "/api/v1/products/:id/related",
    "/api/v1/products/:id/qa",
    "/api/v1/products/:id/reviews",
    "/api/v1/departments/:id",
    "/api/v1/stores/:id",
    "/api/v1/stores/:id/products",
    "/api/v1/stores/:id/feedback",
    "/api/v1/stores/:id/feedback-summary",
    "/api/v1/stores/:id/follow-status",
    "/api/v1/coupons/:code",
    "/api/v1/disputes/:id",
    "/api/v1/disputes/:id/messages",
    "/api/v1/orders/:id",
    "/api/v1/orders/:id/invoice",
    "/api/v1/orders/:id/protection",
    "/api/v1/ipr/:ref",
    "/api/v1/wishlist/shared/:token",
    "/api/v1/seller/kyc/documents/:id/file",
    "/api/v1/seller/admin/kyc/:store_id",
    "/api/v1/seller/products/:id",
    "/api/v1/seller/orders/:id",
    "/api/v1/seller/disputes/:id",
    "/api/v1/seller/disputes/:id/messages",
    // routes/gapfix.rs (058)
    "/api/v1/categories/:id/attributes",
    "/api/v1/admin/category-attributes/:id",
    "/api/v1/seller/shipping-templates/:id",
];

/// The one bucket every unmatched read path shares per IP
/// (Loop 31 P2-1). Not a real route template (no leading `/`), so
/// it can never collide with a matched route's key.
const UNMATCHED_TEMPLATE: &str = "__unmatched__";

/// Every static (non-parameterized) GET route under `/api/v1`,
/// full paths as mounted in `main.rs` (nest prefixes applied).
/// These keep their own per-endpoint bucket (Loop 4); the three
/// that would also match a template above (`coupons/public`,
/// `orders/details`, `seller/products/bulk` — the last is
/// POST-only, listed so a GET there cannot drain the
/// `seller/products/:id` bucket) are checked first in
/// [`normalize_read_path`]. GETs on POST-only static paths not
/// listed here (e.g. `/auth/login`) are unmatched-method 405s and
/// deliberately share [`UNMATCHED_TEMPLATE`]. Adding a GET route
/// without adding it here does not mint keys — it merely shares
/// the unmatched bucket until listed — but list it anyway so a
/// bogus-path flood cannot 429 a real endpoint.
const READ_STATIC_PATHS: &[&str] = &[
    // routes/products.rs (nest /api/v1)
    "/api/v1/products",
    "/api/v1/products/facets",
    "/api/v1/departments",
    "/api/v1/search/suggestions",
    "/api/v1/stores",
    // routes/auth.rs (nest /api/v1/auth)
    "/api/v1/auth/me",
    // routes/seller.rs (nest /api/v1/seller)
    "/api/v1/seller/register/draft",
    "/api/v1/seller/store",
    "/api/v1/seller/me",
    "/api/v1/seller/kyc",
    "/api/v1/seller/admin/kyc",
    "/api/v1/seller/dashboard",
    "/api/v1/seller/reviews",
    "/api/v1/seller/qa",
    "/api/v1/seller/products",
    "/api/v1/seller/products/bulk",
    "/api/v1/seller/diagnosis",
    "/api/v1/seller/inventory",
    "/api/v1/seller/orders",
    "/api/v1/seller/disputes",
    "/api/v1/seller/returns",
    "/api/v1/seller/finances",
    "/api/v1/seller/finances/withdrawals",
    "/api/v1/seller/analytics",
    "/api/v1/seller/coupons",
    // merge routers (full paths inside)
    "/api/v1/cart",
    "/api/v1/orders",
    "/api/v1/orders/details",
    "/api/v1/addresses",
    "/api/v1/payment-methods",
    "/api/v1/users/me/notifications",
    "/api/v1/coupons",
    "/api/v1/coupons/public",
    "/api/v1/coins",
    "/api/v1/coins/ledger",
    "/api/v1/wishlist",
    "/api/v1/disputes",
    "/api/v1/notifications",
    "/api/v1/notifications/unread-count",
    "/api/v1/users/me/followed-stores",
    "/api/v1/ipr",
    "/api/v1/admin/ipr",
    "/api/v1/affiliate/me",
    "/api/v1/affiliate/me/stats",
    "/api/v1/public/stats",
    "/api/v1/users/me/service-records",
    "/api/v1/admin/contact-messages",
    // routes/gapfix.rs + seller bulk (058)
    "/api/v1/admin/category-attributes",
    "/api/v1/seller/shipping-templates",
    "/api/v1/seller/products/bulk-template",
];

/// Normalize a concrete read path to its route template for use as
/// a rate-limit bucket key (Loop 16, BE-7; Loop 31 P2-1). Known
/// static paths pass through unchanged (per-endpoint buckets,
/// Loop 4), parameterized paths fold to their template, and
/// EVERYTHING else — bogus paths, case variants, deep/uuid/numeric
/// walks, GETs on write-only paths — folds to the single
/// [`UNMATCHED_TEMPLATE`] bucket, so distinct bogus paths can no
/// longer mint distinct limiter keys. Loop 33 (E7 P3-6): a
/// trailing slash is an axum 404 (no route is registered with
/// one), so it too is unmatched — the old fold-first behaviour
/// let `/products/` drain the real `/products` bucket.
fn normalize_read_path(path: &str) -> Cow<'_, str> {
    if path.len() > 1 && path.ends_with('/') {
        return Cow::Borrowed(UNMATCHED_TEMPLATE);
    }
    if READ_STATIC_PATHS.contains(&path) {
        return Cow::Borrowed(path);
    }
    let segments: Vec<&str> = path.split('/').collect();
    for template in READ_ROUTE_TEMPLATES {
        let t_segments: Vec<&str> = template.split('/').collect();
        if t_segments.len() != segments.len() {
            continue;
        }
        let matches = t_segments
            .iter()
            .zip(&segments)
            .all(|(t, s)| t.starts_with(':') && !s.is_empty() || t == s);
        if matches {
            return Cow::Borrowed(template);
        }
    }
    Cow::Borrowed(UNMATCHED_TEMPLATE)
}

/// FNV-1a hash of the `Authorization` header, for bucketing coupon
/// validate attempts per session without storing the token itself.
/// Bucketing only — collisions merely share a bucket, so a
/// non-cryptographic hash is fine and deterministic across calls
/// (unlike `DefaultHasher`, whose keys are per-process random).
fn auth_bucket_id(req: &Request<Body>) -> Option<u64> {
    let value = req.headers().get(axum::http::header::AUTHORIZATION)?;
    // Hash the token only, normalized the way the auth extractor
    // parses it (scheme is case-insensitive, surrounding whitespace
    // is ignored) — otherwise `bearer  <tok>` vs `Bearer <tok>`
    // would mint a fresh bucket for the same session.
    let value = value.to_str().ok()?.trim();
    let token = match value.split_once(|c: char| c.is_whitespace()) {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("bearer") => rest.trim(),
        _ if value.eq_ignore_ascii_case("bearer") => "",
        _ => value,
    };
    let bytes = token.as_bytes();
    if bytes.is_empty() {
        return None;
    }
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    Some(hash)
}

fn rate_limited_response(limit: u32, check: &RateCheck) -> Response {
    let mut res = (
        StatusCode::TOO_MANY_REQUESTS,
        Json(json!({
            "error": {
                "code": "too_many_requests",
                "message": "too many requests; try again later"
            }
        })),
    )
        .into_response();
    let headers = res.headers_mut();
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", check.remaining.into());
    headers.insert("ratelimit-reset", check.reset_secs.into());
    headers.insert("retry-after", check.reset_secs.into());
    res
}

/// Coupon-code guessing cap for `POST /coupons/validate` and
/// `POST /coupons/validate-many` (Loop 16, E8 P2 / BE-7). These
/// POSTs never passed through the read limiter, so codes could be
/// guessed unthrottled. Enforced here, in middleware, because the
/// handlers live outside this slice's owned files; the identity is
/// a hash of the bearer token (per-session) with a per-IP backstop
/// — see [`limits::COUPON_VALIDATE_PER_MIN`]. `validate-many` costs
/// one attempt per code in its JSON body (the body is buffered,
/// counted, and handed to the handler byte-for-byte; an unparsable
/// body costs the maximum 10, and the handler still answers its
/// usual 400). Collect is capped per user in its own handler.
async fn coupon_validate_rate_limit(req: Request<Body>, next: Next, many: bool) -> Response {
    let (req, weight) = if many {
        let (parts, body) = req.into_parts();
        // Same 2 MiB ceiling Axum's Json extractor applies in the
        // handler, so an oversized body gets the same 413 either way.
        let bytes = match axum::body::to_bytes(body, 2 * 1024 * 1024).await {
            Ok(bytes) => bytes,
            Err(_) => {
                return (
                    StatusCode::PAYLOAD_TOO_LARGE,
                    Json(json!({
                        "error": {
                            "code": "payload_too_large",
                            "message": "request body too large"
                        }
                    })),
                )
                    .into_response();
            }
        };
        let weight = serde_json::from_slice::<serde_json::Value>(&bytes)
            .ok()
            .and_then(|v| v.get("codes").and_then(|c| c.as_array()).map(|a| a.len()))
            .map(|n| n.clamp(1, 10) as u32)
            .unwrap_or(10);
        (Request::from_parts(parts, Body::from(bytes)), weight)
    } else {
        (req, 1)
    };
    let ip = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip());
    let token = auth_bucket_id(&req);
    if ip.is_none() && token.is_none() {
        // Only possible in tests (the server always sets
        // ConnectInfo) — fail open like the read limiter rather
        // than lumping every caller into one shared bucket.
        return next.run(req).await;
    }
    let window = Duration::from_secs(60);
    // Batch A (F2): IP backstop FIRST, before minting the
    // unverified token bucket — rotating fake bearers from one
    // IP now stops at the IP cap instead of filling the map.
    // (Trade-off vs the old order: a session-blocked abuser also
    // drains the shared IP bucket; the IP cap is 4x the session
    // cap and guessing is the abuse being bounded.)
    let mut limit = limits::COUPON_VALIDATE_IP_PER_MIN;
    let mut check: Option<RateCheck> = None;
    if let Some(ip) = ip {
        let c = lock_limiter().check_info_n(
            &global_key(&format!("coupon-validate:ip:{ip}")),
            limits::COUPON_VALIDATE_IP_PER_MIN,
            window,
            weight,
        );
        if !c.allowed {
            return rate_limited_response(limit, &c);
        }
        check = Some(c);
    }
    if let Some(token) = token {
        limit = limits::COUPON_VALIDATE_PER_MIN;
        let c = lock_limiter().check_info_n(
            &global_key(&format!("coupon-validate:tok:{token:016x}")),
            limit,
            window,
            weight,
        );
        if !c.allowed {
            return rate_limited_response(limit, &c);
        }
        check = Some(match check {
            Some(prev) => RateCheck {
                allowed: true,
                remaining: prev.remaining.min(c.remaining),
                reset_secs: c.reset_secs,
            },
            None => c,
        });
    }
    let check = check.expect("ip or token present");
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", check.remaining.into());
    headers.insert("ratelimit-reset", check.reset_secs.into());
    res
}

/// Minimal base64url decoder for reading a JWT payload segment
/// (no padding, `-`/`_` alphabet). Bucketing only — the handler's
/// `AuthUser` extractor still verifies the signature; a forged or
/// malformed payload here can only land in some bucket, never
/// authenticate. Returns `None` on any invalid input.
fn base64url_decode(input: &str) -> Option<Vec<u8>> {
    fn val(b: u8) -> Option<u32> {
        match b {
            b'A'..=b'Z' => Some(u32::from(b - b'A')),
            b'a'..=b'z' => Some(u32::from(b - b'a') + 26),
            b'0'..=b'9' => Some(u32::from(b - b'0') + 52),
            b'-' => Some(62),
            b'_' => Some(63),
            _ => None,
        }
    }
    let bytes = input.trim_end_matches('=').as_bytes();
    if bytes.len() % 4 == 1 {
        return None;
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    for chunk in bytes.chunks(4) {
        let mut acc: u32 = 0;
        for &b in chunk {
            acc = (acc << 6) | val(b)?;
        }
        // Left-align a short final chunk, then emit its whole bytes.
        acc <<= 6 * (4 - chunk.len());
        out.push((acc >> 16) as u8);
        if chunk.len() > 2 {
            out.push((acc >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(acc as u8);
        }
    }
    Some(out)
}

/// Session bucket id for `POST /auth/refresh` (Loop 19, E8 §15).
/// Keying on the token hash (like coupon validate) would be
/// useless here: every refresh mints a fresh token, so a loop
/// that always presents the newest token would mint a fresh
/// bucket each time. Instead bucket on the UNVERIFIED `sub` +
/// `iat` claims: `iat` is the session's original login time,
/// preserved across refreshes (B1-04), so every token of one
/// session shares the bucket, while a forger who knows a victim's
/// user id still cannot exhaust the victim's bucket without also
/// knowing the exact login second (`iat` is not public). The
/// claims are never trusted for identity — only for bucketing;
/// the handler verifies the signature as before. `None` (no /
/// malformed token) passes through: the handler 401s and mints
/// nothing, so there is no churn to bound.
fn refresh_session_bucket_id(req: &Request<Body>) -> Option<u64> {
    let value = req.headers().get(axum::http::header::AUTHORIZATION)?;
    let value = value.to_str().ok()?.trim();
    let token = match value.split_once(|c: char| c.is_whitespace()) {
        Some((scheme, rest)) if scheme.eq_ignore_ascii_case("bearer") => rest.trim(),
        _ => return None,
    };
    let payload = token.split('.').nth(1)?;
    let claims: serde_json::Value = serde_json::from_slice(&base64url_decode(payload)?).ok()?;
    let sub = claims.get("sub")?.as_str()?;
    let iat = claims.get("iat")?.as_u64()?;
    if sub.is_empty() {
        return None;
    }
    // FNV-1a over sub + iat, same bucketing-only rationale as
    // `auth_bucket_id`; the raw user id is not stored as a key.
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in sub.as_bytes().iter().chain(iat.to_le_bytes().iter()) {
        hash ^= u64::from(b);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    Some(hash)
}

/// `POST /auth/refresh` cap (Loop 19, E8 §15): bounds the
/// previously unlimited JWT re-mint + user fetch per session at
/// [`limits::AUTH_REFRESH_PER_MIN`]. Enforced in middleware
/// because the handler lives in `routes/auth.rs`, outside this
/// slice's owned files — same pattern as coupon validate above.
async fn auth_refresh_rate_limit(req: Request<Body>, next: Next) -> Response {
    let Some(session) = refresh_session_bucket_id(&req) else {
        // Loop 42: a malformed/missing token used to get NO
        // rate-limit headers (the only auth POST class without
        // any). It now draws on a per-IP bucket at the same
        // rate, so the handler's 401 carries headers and a
        // malformed-token loop is bounded too. No peer IP
        // (tests only) still fails open.
        let Some(ip) = peer_ip(&req) else {
            return next.run(req).await;
        };
        let limit = limits::AUTH_REFRESH_PER_MIN;
        let check = lock_limiter().check_info(
            &global_key(&format!("auth-refresh:ip:{ip}")),
            limit,
            Duration::from_secs(60),
        );
        if !check.allowed {
            return rate_limited_response(limit, &check);
        }
        let mut res = next.run(req).await;
        insert_rate_headers(&mut res, limit, &check);
        return res;
    };
    // Batch A (F2): per-IP backstop before minting the forged-
    // session bucket.
    if let Some(ip) = peer_ip(&req) {
        let ip_check = lock_limiter().check_info(
            &global_key(&format!("auth-refresh:ip-backstop:{ip}")),
            limits::AUTH_REFRESH_IP_PER_MIN,
            Duration::from_secs(60),
        );
        if !ip_check.allowed {
            return rate_limited_response(limits::AUTH_REFRESH_IP_PER_MIN, &ip_check);
        }
    }
    let limit = limits::AUTH_REFRESH_PER_MIN;
    let check = lock_limiter().check_info(
        &global_key(&format!("auth-refresh:sess:{session:016x}")),
        limit,
        Duration::from_secs(60),
    );
    if !check.allowed {
        return rate_limited_response(limit, &check);
    }
    let mut res = next.run(req).await;
    let headers = res.headers_mut();
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", check.remaining.into());
    headers.insert("ratelimit-reset", check.reset_secs.into());
    res
}

/// Stamp the `RateLimit-*` family (plus `Retry-After` on a
/// 429) — shared by the middleware caps and by handlers that
/// charge in-handler and stamp their own response (Loop 45:
/// checkout preview).
pub(crate) fn insert_rate_headers(res: &mut Response, limit: u32, check: &RateCheck) {
    let is_429 = res.status() == StatusCode::TOO_MANY_REQUESTS;
    let headers = res.headers_mut();
    headers.insert("ratelimit-limit", limit.into());
    headers.insert("ratelimit-remaining", check.remaining.into());
    headers.insert("ratelimit-reset", check.reset_secs.into());
    if is_429 {
        headers.insert("retry-after", check.reset_secs.into());
    }
}

fn peer_ip(req: &Request<Body>) -> Option<std::net::IpAddr> {
    req.extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip())
}

/// `POST /auth/login` attempt cap + headers (Loop 42): see
/// [`limits::AUTH_LOGIN_PER_MIN`]. Counted in middleware so
/// EVERY response class (200/401/422/429) carries the headers;
/// no peer IP (tests only) fails open like the read limiter.
async fn auth_login_rate_limit(req: Request<Body>, next: Next) -> Response {
    let Some(ip) = peer_ip(&req) else {
        return next.run(req).await;
    };
    let limit = limits::AUTH_LOGIN_PER_MIN;
    let check = lock_limiter().check_info(
        &global_key(&format!("auth-login:ip:{ip}")),
        limit,
        Duration::from_secs(60),
    );
    if !check.allowed {
        return rate_limited_response(limit, &check);
    }
    let mut res = next.run(req).await;
    insert_rate_headers(&mut res, limit, &check);
    res
}

/// `POST /auth/register` cap + headers (Loop 42 headers;
/// Loop 43 counting). The [`limits::REGISTER_PER_HOUR`] per-IP
/// cap (key `register:{ip}`) is counted HERE, before the
/// handler — Loop 43 (E7 P3): the handler counted after the
/// JSON extractor, so a malformed body (`{}` → 422) never
/// decremented and invalid-register spam was unbudgeted
/// (remaining pinned 10/10). Every attempt now costs one:
/// success, 409, 400 and 422 alike, and an exhausted window
/// 429s before any handler/Argon2 work. The handler no longer
/// counts (no double-count). No peer IP (tests only) fails
/// open like the read limiter.
async fn auth_register_rate_limit(req: Request<Body>, next: Next) -> Response {
    let Some(ip) = peer_ip(&req) else {
        return next.run(req).await;
    };
    let limit = limits::REGISTER_PER_HOUR;
    let check = lock_limiter().check_info(
        &global_key(&format!("register:{ip}")),
        limit,
        Duration::from_secs(3600),
    );
    if !check.allowed {
        return rate_limited_response(limit, &check);
    }
    let mut res = next.run(req).await;
    insert_rate_headers(&mut res, limit, &check);
    res
}

/// `POST /contact` headers (Loop 43, E7 P3): the handler owns
/// the [`limits::CONTACT_PER_HOUR`] per-IP cap (key
/// `contact:{ip}`, counted after validation so a typo'd form
/// never burns the sender's budget — that semantics is kept).
/// Middleware peeks that bucket after the handler so success,
/// 400, 422 and the handler's own 429 all carry the same
/// `RateLimit-*` family as every other capped POST; before
/// this, contact responses carried no rate-limit headers at
/// all. (Peek, not count: no double-count with the handler.)
async fn contact_rate_headers(req: Request<Body>, next: Next) -> Response {
    let ip = peer_ip(&req);
    let mut res = next.run(req).await;
    if let Some(ip) = ip {
        let limit = limits::CONTACT_PER_HOUR;
        let check = lock_limiter().peek_info(
            &global_key(&format!("contact:{ip}")),
            limit,
            Duration::from_secs(3600),
        );
        insert_rate_headers(&mut res, limit, &check);
    }
    res
}

/// `POST /checkout` + `/checkout/preview` Idempotency-Key
/// validation (Loop 43, E7 P3): a present-but-malformed key
/// (empty, >128 chars, spaces/non-ASCII, duplicated header)
/// is a 400 here, before the JSON extractor — the preview
/// handler never read the header at all, and checkout used to
/// silently drop malformed values, so a client could believe
/// a double-submit was key-protected when it was not. A valid
/// or absent key passes through untouched; checkout re-checks
/// in its handler (direct-call honesty) and owns replay.
async fn checkout_idempotency_key_check(req: Request<Body>, next: Next) -> Response {
    match crate::routes::orders::idempotency_key(req.headers()) {
        Ok(_) => next.run(req).await,
        Err(err) => err.into_response(),
    }
}

/// Per-IP rate limiting for public read GETs (Council Loop 1, F17).
///
/// Axum middleware (`middleware::from_fn`): counts GET/HEAD requests
/// under `/api/v1` per client IP AND endpoint (route template, Loop
/// 16 BE-7 — not the concrete path) in the shared fixed-window
/// limiter (60 s window, [`limits::READ_GETS_PER_MIN`] per
/// endpoint). Writes pass through untouched except coupon
/// validate/validate-many POSTs, capped in
/// [`coupon_validate_rate_limit`] (Loop 16, BE-7), and
/// `POST /auth/refresh`, capped per session in
/// `auth_refresh_rate_limit` (Loop 19, E8 §15). Other writes are
/// capped in their handlers via [`check_rate`] where a cap
/// exists — that coverage is per-endpoint, not universal: the
/// Loop 19 write-churn family (own-row PATCHes) is capped via
/// [`check_write_churn`] / [`check_seller_heavy_write`], and
/// state-machine-bounded writes (one-shot flips, unique rows)
/// rely on those bounds instead. The IP comes from
/// `ConnectInfo`, which the `trusted_proxy_ip` middleware in
/// `main.rs` already rewrites to the real client IP from
/// `X-Forwarded-For` (loopback proxy only), so this layer MUST run
/// after it — see the wiring patch in
/// `scan/council/loop-1/HANDOFFS.md`.
///
/// Loop 4 (S-BE-1): the bucket is per ENDPOINT, not one global
/// per-IP bucket. The old global bucket was tripped by ordinary
/// traffic: one page load fans out across ~10 endpoints, a 34-tab
/// tour is ~600 counted GETs in a minute, and every council agent
/// browsing localhost:3000 shares the single 127.0.0.1 bucket
/// (`server.mjs` appends the loopback peer as the XFF entry). A
/// single BN categories load 429'd `/departments` + `/stores` +
/// `/products` at once (E8 P2-1) — three different endpoints dying
/// together proves the aggregate, not any one endpoint, was the
/// trip. Per-endpoint buckets keep that fan-out under the cap while
/// a scraper hammering one endpoint still trips it.
///
/// Every counted response carries `RateLimit-Limit`,
/// `RateLimit-Remaining` and `RateLimit-Reset` (seconds). An exhausted
/// window answers 429 with the standard `{"error": {...}}` envelope
/// plus a `Retry-After` header (seconds until the window resets, same
/// value as `RateLimit-Reset`). Requests with no peer IP (only
/// possible in tests — the server always sets `ConnectInfo`) fail
/// open rather than lumping every caller into one shared bucket.
pub async fn read_rate_limit(req: Request<Body>, next: Next) -> Response {
    // Loop 16 (BE-7): coupon validate POSTs are capped here too —
    // they are the one write family whose abuse is code guessing,
    // and the read limiter below never saw POSTs. Loop 19 (E8
    // §15): `POST /auth/refresh` is capped here per session.
    // Other writes are capped in their handlers via
    // [`check_rate`] where a cap exists (per-endpoint coverage,
    // not universal — see the doc comment above).
    if *req.method() == Method::POST {
        // Loop 33 (E7 P3-6): exact path only — a trailing-slash
        // POST is a 404 and must not drain the real validate /
        // refresh bucket.
        match req.uri().path() {
            "/api/v1/coupons/validate" => {
                return coupon_validate_rate_limit(req, next, false).await;
            }
            "/api/v1/coupons/validate-many" => {
                return coupon_validate_rate_limit(req, next, true).await;
            }
            "/api/v1/auth/refresh" => {
                return auth_refresh_rate_limit(req, next).await;
            }
            "/api/v1/auth/login" => {
                return auth_login_rate_limit(req, next).await;
            }
            "/api/v1/auth/register" => {
                return auth_register_rate_limit(req, next).await;
            }
            "/api/v1/contact" => {
                return contact_rate_headers(req, next).await;
            }
            "/api/v1/checkout" | "/api/v1/checkout/preview" => {
                return checkout_idempotency_key_check(req, next).await;
            }
            _ => {}
        }
    }
    let is_read = matches!(*req.method(), Method::GET | Method::HEAD)
        && req.uri().path().starts_with("/api/v1");
    if !is_read {
        // 2026-12-18 scan (Backend API write rate-limit gaps):
        // admin mutations and affiliate studio/plus writes had
        // no universal cap (only scattered in-handler checks).
        // Cap every non-read under /api/v1/admin/ plus the
        // studio/plus write surface under /api/v1/affiliate/
        // (partner/storefront/collections/links/preferences/
        // simulator/social/...). Other affiliate writes already
        // carry in-handler caps at or below this rate, so the
        // shared ceiling only binds abuse loops. Keyed per
        // session (token hash) so one admin cannot starve
        // another behind the same proxy IP; IP fallback for
        // unauthenticated probes (handler still 401s). No IP
        // and no token (tests only) fails open like reads.
        let path = req.uri().path();
        // Partner API + click events keep their own handler caps
        // (partner global 1200/min is a deliberate higher
        // ceiling); everything else studio/plus is capped here.
        let capped_write = path.starts_with("/api/v1/admin/")
            || (path.starts_with("/api/v1/affiliate/")
                && !path.starts_with("/api/v1/affiliate/partner/")
                && path != "/api/v1/affiliate/events");
        if capped_write {
            // Batch A (F2): per-IP backstop checked FIRST, so
            // rotating fake bearers from one IP hit the IP cap
            // (600/min) instead of minting 10k token buckets and
            // starving every new limiter key sitewide.
            let token = auth_bucket_id(&req);
            let ip = peer_ip(&req);
            if token.is_some() {
                if let Some(ip) = ip {
                    let ip_check = lock_limiter().check_info(
                        &global_key(&format!("admin-write:ip:{ip}")),
                        limits::ADMIN_WRITE_IP_PER_MIN,
                        Duration::from_secs(60),
                    );
                    if !ip_check.allowed {
                        return rate_limited_response(limits::ADMIN_WRITE_IP_PER_MIN, &ip_check);
                    }
                }
            }
            let key = match token {
                Some(token) => Some(format!("admin-write:tok:{token:016x}")),
                None => ip.map(|ip| format!("admin-write:ip:{ip}")),
            };
            if let Some(key) = key {
                let limit = limits::ADMIN_WRITE_PER_MIN;
                let check =
                    lock_limiter().check_info(&global_key(&key), limit, Duration::from_secs(60));
                if !check.allowed {
                    return rate_limited_response(limit, &check);
                }
                let mut res = next.run(req).await;
                insert_rate_headers(&mut res, limit, &check);
                return res;
            }
        }
        return next.run(req).await;
    }
    let Some(ip) = req
        .extensions()
        .get::<ConnectInfo<SocketAddr>>()
        .map(|c| c.0.ip())
    else {
        return next.run(req).await;
    };
    // Path only, no query: the search facet walk hits /products
    // ?page=1..10 — those are one endpoint's worth of load. The
    // concrete path is normalized to its route template first
    // (Loop 16, BE-7) so /coupons/CODE1 and /coupons/CODE2 share
    // one bucket instead of minting a fresh 600/min each.
    let template = req
        .extensions()
        .get::<MatchedPath>()
        .map(|m| Cow::Borrowed(m.as_str()))
        .unwrap_or_else(|| normalize_read_path(req.uri().path()));
    let check = lock_limiter().check_info(
        &global_key(&format!("read-get:{ip}:{template}")),
        limits::READ_GETS_PER_MIN,
        Duration::from_secs(60),
    );
    let mut res = if check.allowed {
        next.run(req).await
    } else {
        return rate_limited_response(limits::READ_GETS_PER_MIN, &check);
    };
    let headers = res.headers_mut();
    headers.insert("ratelimit-limit", limits::READ_GETS_PER_MIN.into());
    headers.insert("ratelimit-remaining", check.remaining.into());
    headers.insert("ratelimit-reset", check.reset_secs.into());
    if !check.allowed {
        headers.insert("retry-after", check.reset_secs.into());
    }
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn global_key_namespaces_by_test_name() {
        // Cross-test isolation for the process-global limiter:
        // the same caller key in two tests must land in two
        // buckets, while repeated calls inside one test share
        // one bucket (cap assertions stay real).
        let key = global_key("checkout:seed-buyer");
        assert_eq!(key, global_key("checkout:seed-buyer"));
        assert!(
            key.ends_with("test:ratelimit::tests::global_key_namespaces_by_test_name"),
            "key must carry the running test's name, got {key}"
        );
        assert_ne!(key, global_key("checkout:other-buyer"));
    }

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
    fn check_n_charges_per_item_not_per_request() {
        // Loop 17 (BE-C): a batch of 3 against a limit of 5 leaves
        // room for exactly 2 more; a batch that would cross the
        // limit is blocked whole and consumes nothing, so the
        // batch that fits can still go through.
        let mut limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        assert!(limiter.check_n("bulk", 5, window, 3).is_ok());
        // 3 + 3 > 5: blocked even though it is only the 2nd request.
        assert!(limiter.check_n("bulk", 5, window, 3).is_err());
        // The blocked batch burned no headroom: 3 + 2 = 5 fits.
        assert!(limiter.check_n("bulk", 5, window, 2).is_ok());
        assert!(limiter.check_n("bulk", 5, window, 1).is_err());
        // Another key is unaffected, and n = 1 matches check().
        assert!(limiter.check_n("other", 5, window, 5).is_ok());
        assert!(limiter.check("other", 5, window).is_err());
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

    #[test]
    fn map_is_bounded_at_cap_and_new_keys_fail_closed() {
        // Loop 30 (P2): the old prune kept every unexpired entry
        // and then inserted anyway — a distinct-key flood grew the
        // map past MAX_TRACKED_KEYS without bound.
        let mut limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        for i in 0..MAX_TRACKED_KEYS {
            assert!(limiter.check(&format!("k{i}"), 5, window).is_ok());
        }
        assert_eq!(limiter.windows.len(), MAX_TRACKED_KEYS);
        // New key at cap, nothing expired: refused, not inserted.
        assert!(limiter.check("one-more", 5, window).is_err());
        assert!(!limiter.check_info("another", 5, window).allowed);
        assert_eq!(limiter.windows.len(), MAX_TRACKED_KEYS);
        assert!(!limiter.windows.contains_key("one-more"));
        // Existing keys still work at the cap.
        assert!(limiter.check("k0", 5, window).is_ok());
        assert_eq!(limiter.windows.len(), MAX_TRACKED_KEYS);
    }

    #[test]
    fn prune_uses_each_entrys_own_window_not_the_callers() {
        // Loop 30 (P2, hourly prune bug): a 60 s check at the cap
        // must not delete an hourly window started 120 s ago (that
        // reset register/contact caps), and must evict a 60 s
        // window started 120 s ago to admit the new key.
        let mut limiter = RateLimiter::new();
        let now = Instant::now();
        let old = now - Duration::from_secs(120);
        limiter.windows.insert(
            "register:1.2.3.4".to_string(),
            Window {
                count: 9,
                started: old,
                window: Duration::from_secs(3600),
            },
        );
        limiter.windows.insert(
            "read:5.6.7.8".to_string(),
            Window {
                count: 3,
                started: old,
                window: Duration::from_secs(60),
            },
        );
        for i in 0..MAX_TRACKED_KEYS - 2 {
            limiter.windows.insert(
                format!("filler{i}"),
                Window {
                    count: 1,
                    started: now,
                    window: Duration::from_secs(60),
                },
            );
        }
        assert_eq!(limiter.windows.len(), MAX_TRACKED_KEYS);
        // 60 s caller at cap: expired 60 s entry evicted, new key in.
        assert!(limiter.check("new-key", 5, Duration::from_secs(60)).is_ok());
        assert!(limiter.windows.contains_key("new-key"));
        assert!(!limiter.windows.contains_key("read:5.6.7.8"));
        // Hourly entry survived with its count intact: 9 + 1 = 10
        // reaches a limit of 10, the next is blocked.
        assert!(limiter
            .check("register:1.2.3.4", 10, Duration::from_secs(3600))
            .is_ok());
        assert!(limiter
            .check("register:1.2.3.4", 10, Duration::from_secs(3600))
            .is_err());
        assert!(limiter.windows.len() <= MAX_TRACKED_KEYS);
    }

    #[test]
    fn check_n_429_carries_real_window_remaining() {
        // Loop 28 (E7 P2-1): an hourly window's 429 says ~3600,
        // a minute window's says ~60 — never a pinned 60 for both.
        let mut limiter = RateLimiter::new();
        assert!(limiter
            .check_n("hourly", 1, Duration::from_secs(3600), 1)
            .is_ok());
        let err = limiter
            .check_n("hourly", 1, Duration::from_secs(3600), 1)
            .unwrap_err();
        match err {
            ApiError::TooManyRequests(_, secs) => {
                assert!((3595..=3600).contains(&secs), "hourly remaining {secs}")
            }
            other => panic!("expected 429, got {other:?}"),
        }
        assert!(limiter
            .check_n("minute", 1, Duration::from_secs(60), 1)
            .is_ok());
        let err = limiter
            .check_n("minute", 1, Duration::from_secs(60), 1)
            .unwrap_err();
        match err {
            ApiError::TooManyRequests(_, secs) => {
                assert!((55..=60).contains(&secs), "minute remaining {secs}")
            }
            other => panic!("expected 429, got {other:?}"),
        }
    }

    #[test]
    fn check_info_reports_remaining_and_reset() {
        let mut limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        let first = limiter.check_info("u1", 3, window);
        assert!(first.allowed);
        assert_eq!(first.remaining, 2);
        assert!((1..=60).contains(&first.reset_secs));
        assert!(limiter.check_info("u1", 3, window).allowed);
        let last = limiter.check_info("u1", 3, window);
        assert!(last.allowed);
        assert_eq!(last.remaining, 0);
        let blocked = limiter.check_info("u1", 3, window);
        assert!(!blocked.allowed);
        assert_eq!(blocked.remaining, 0);
        assert!((1..=60).contains(&blocked.reset_secs));
        // Another key is unaffected.
        assert!(limiter.check_info("u2", 3, window).allowed);
    }

    #[tokio::test]
    async fn read_rate_limit_middleware_limits_read_gets() {
        use axum::middleware;
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/products", get(ok).post(ok))
            .route("/health", get(ok))
            .layer(middleware::from_fn(read_rate_limit));
        // A fresh TEST-NET IP so this test never shares a bucket with
        // any other test or probe.
        let ip = SocketAddr::from(([203, 0, 113, 201], 1234));
        let get_req = || {
            let mut req = axum::http::Request::builder()
                .method(Method::GET)
                .uri("/api/v1/products")
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        // The full allowance passes, with decreasing Remaining.
        let mut last_remaining = limits::READ_GETS_PER_MIN;
        for _ in 0..limits::READ_GETS_PER_MIN {
            let res = app.clone().oneshot(get_req()).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let remaining: u32 = res
                .headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap()
                .parse()
                .unwrap();
            assert_eq!(remaining, last_remaining - 1);
            assert_eq!(
                res.headers()
                    .get("ratelimit-limit")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                limits::READ_GETS_PER_MIN.to_string()
            );
            assert!(res.headers().contains_key("ratelimit-reset"));
            assert!(!res.headers().contains_key("retry-after"));
            last_remaining = remaining;
        }
        assert_eq!(last_remaining, 0);
        // The next read GET is a 429 with Retry-After + envelope.
        let res = app.clone().oneshot(get_req()).await.unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(res.headers().contains_key("retry-after"));
        assert_eq!(
            res.headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap(),
            "0"
        );
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "too_many_requests");
        // A POST from the same IP is not counted and carries no
        // rate-limit headers.
        let mut post = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/v1/products")
            .body(Body::empty())
            .unwrap();
        post.extensions_mut().insert(ConnectInfo(ip));
        let res = app.clone().oneshot(post).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key("ratelimit-limit"));
        // /health is not counted either.
        let mut health = axum::http::Request::builder()
            .method(Method::GET)
            .uri("/health")
            .body(Body::empty())
            .unwrap();
        health.extensions_mut().insert(ConnectInfo(ip));
        let res = app.oneshot(health).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key("ratelimit-limit"));
    }

    #[tokio::test]
    async fn read_rate_limit_buckets_are_per_ip() {
        // Council Loop 2 (S-BE-1): the E4 429 storm (19× 429 under
        // parallel council load) must be one shared bucket being
        // exhausted, not a global cap — exhausting IP A must leave IP
        // B untouched. Fresh TEST-NET IPs so this never shares a
        // bucket with any other test in the process.
        use axum::middleware;
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/products", get(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip_a = SocketAddr::from(([203, 0, 113, 202], 1234));
        let ip_b = SocketAddr::from(([203, 0, 113, 203], 1234));
        let req_for = |ip: SocketAddr| {
            let mut req = axum::http::Request::builder()
                .method(Method::GET)
                .uri("/api/v1/products")
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        // Burn IP A's whole allowance.
        for _ in 0..limits::READ_GETS_PER_MIN {
            let res = app.clone().oneshot(req_for(ip_a)).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
        }
        let res = app.clone().oneshot(req_for(ip_a)).await.unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(res.headers().contains_key("retry-after"));
        // IP B is a separate bucket: still 200, full allowance left
        // minus this one request.
        let res = app.clone().oneshot(req_for(ip_b)).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap(),
            (limits::READ_GETS_PER_MIN - 1).to_string()
        );
        assert!(!res.headers().contains_key("retry-after"));
    }

    #[tokio::test]
    async fn read_rate_limit_buckets_are_per_endpoint() {
        // Council Loop 4 (S-BE-1, E8 P2-1): one BN categories load
        // 429'd /departments + /stores + /products together — the old
        // single global per-IP bucket was tripped by the load's own
        // fan-out across endpoints. Exhausting /products must leave
        // /departments untouched for the same IP. Fresh TEST-NET IP
        // so this never shares a bucket with any other test.
        use axum::middleware;
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/products", get(ok))
            .route("/api/v1/departments", get(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 204], 1234));
        let req_for = |path: &str| {
            let mut req = axum::http::Request::builder()
                .method(Method::GET)
                .uri(path)
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        // Burn the whole /products allowance for this IP, across
        // several ?page= values — same endpoint, one bucket.
        for page in 1..=10 {
            for _ in 0..(limits::READ_GETS_PER_MIN / 10) {
                let res = app
                    .clone()
                    .oneshot(req_for(&format!("/api/v1/products?page={page}")))
                    .await
                    .unwrap();
                assert_eq!(res.status(), StatusCode::OK);
            }
        }
        let res = app
            .clone()
            .oneshot(req_for("/api/v1/products?page=1"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        // /departments is a separate bucket for the same IP: still
        // 200, full allowance minus this one request.
        let res = app
            .clone()
            .oneshot(req_for("/api/v1/departments"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap(),
            (limits::READ_GETS_PER_MIN - 1).to_string()
        );
        assert!(!res.headers().contains_key("retry-after"));
    }

    #[tokio::test]
    async fn read_rate_limit_fails_open_without_peer_ip() {
        use axum::middleware;
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/products", get(ok))
            .layer(middleware::from_fn(read_rate_limit));
        // No ConnectInfo extension at all: passes through, uncounted.
        let req = axum::http::Request::builder()
            .method(Method::GET)
            .uri("/api/v1/products")
            .body(Body::empty())
            .unwrap();
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key("ratelimit-limit"));
    }

    #[test]
    fn auth_bucket_id_normalizes_scheme_and_whitespace() {
        // Same session, differently-spelled header: one bucket.
        let id_for = |header: &str| {
            let req = axum::http::Request::builder()
                .header("authorization", header)
                .body(Body::empty())
                .unwrap();
            auth_bucket_id(&req)
        };
        let canonical = id_for("Bearer tok-abc");
        assert!(canonical.is_some());
        assert_eq!(id_for("bearer tok-abc"), canonical);
        assert_eq!(id_for("BEARER  tok-abc "), canonical);
        assert_ne!(id_for("Bearer tok-other"), canonical);
        assert_eq!(id_for("Bearer "), None);
    }

    #[test]
    fn check_info_n_costs_the_whole_batch() {
        // Loop 16 (BE-7): a validate-many with 10 codes costs 10.
        let mut limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        let first = limiter.check_info_n("u1", 30, window, 10);
        assert!(first.allowed);
        assert_eq!(first.remaining, 20);
        assert!(limiter.check_info_n("u1", 30, window, 20).allowed);
        let blocked = limiter.check_info_n("u1", 30, window, 1);
        assert!(!blocked.allowed);
        assert_eq!(blocked.remaining, 0);
    }

    #[test]
    fn normalize_read_path_folds_parameterized_routes_to_templates() {
        // Loop 16 (E8 P3 / BE-7): distinct codes/ids, one bucket.
        for (path, template) in [
            ("/api/v1/coupons/CODE1", "/api/v1/coupons/:code"),
            ("/api/v1/coupons/EXCH-AB12CD34", "/api/v1/coupons/:code"),
            ("/api/v1/products/f9204", "/api/v1/products/:id"),
            (
                "/api/v1/products/f9204/related",
                "/api/v1/products/:id/related",
            ),
            ("/api/v1/departments/footwear", "/api/v1/departments/:id"),
            ("/api/v1/stores/urban", "/api/v1/stores/:id"),
            (
                "/api/v1/stores/urban/follow-status",
                "/api/v1/stores/:id/follow-status",
            ),
            (
                "/api/v1/wishlist/shared/u-123",
                "/api/v1/wishlist/shared/:token",
            ),
            (
                "/api/v1/seller/kyc/documents/doc-1/file",
                "/api/v1/seller/kyc/documents/:id/file",
            ),
            ("/api/v1/orders/ord-1/invoice", "/api/v1/orders/:id/invoice"),
            ("/api/v1/ipr/NK-IPR-AB12CD34", "/api/v1/ipr/:ref"),
        ] {
            assert_eq!(normalize_read_path(path), template, "path={path}");
        }
        // Static endpoints keep their own bucket, including the
        // ones that would match a template.
        for path in [
            "/api/v1/products",
            "/api/v1/coupons",
            "/api/v1/coupons/public",
            "/api/v1/orders/details",
            "/api/v1/seller/products/bulk",
            "/api/v1/notifications/unread-count",
        ] {
            assert_eq!(normalize_read_path(path), path, "path={path}");
        }
        // Loop 33 (E7 P3-6): trailing slash is a 404, so it
        // buckets as unmatched and cannot drain the real
        // endpoint's bucket (nor mint a second one).
        for path in [
            "/api/v1/products/",
            "/api/v1/coupons/public/",
            "/api/v1/coupons/CODE1/",
            "/api/v1/products//",
        ] {
            assert_eq!(normalize_read_path(path), UNMATCHED_TEMPLATE, "path={path}");
        }
        // Loop 31 (P2-1): EVERY unmatched shape folds to the one
        // __unmatched__ bucket — bogus names, case variants, deep
        // walks, uuid/numeric segments, GETs on write-only paths.
        // None may mint its own key (the old concrete-path /
        // :param-masking fallback let ~10k bogus paths fill the
        // shared map and fail-close every new key).
        for path in [
            "/api/v1/bogus-e7l31-a",
            "/api/v1/bogus-e7l31-b",
            "/api/v1/BOGUS-E7L31-A",
            "/api/v1/PRODUCTS",
            "/api/v1/future/123e4567-e89b-12d3-a456-426614174000/x",
            "/api/v1/future/42",
            "/api/v1/a/b/c/d/e",
            "/api/v1/auth/login",
            "/api/v1/checkout",
            "/api/v1",
            "/api/v1/",
        ] {
            assert_eq!(normalize_read_path(path), UNMATCHED_TEMPLATE, "path={path}");
        }
    }

    #[tokio::test]
    async fn read_rate_limit_shares_one_bucket_across_unmatched_paths() {
        // Loop 31 (P2-1): distinct bogus paths from one IP draw
        // down ONE bucket (remaining decrements across paths),
        // while a matched endpoint keeps its own full bucket.
        use axum::middleware;
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        // No bogus routes registered: they 404 via the fallback,
        // exactly like production unmatched paths.
        let app = Router::new()
            .route("/api/v1/products", get(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 207], 1234));
        let remaining_for = |app: Router, path: &'static str| async move {
            let mut req = axum::http::Request::builder()
                .method(Method::GET)
                .uri(path)
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            let res = app.oneshot(req).await.unwrap();
            let remaining = res
                .headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap()
                .parse::<u32>()
                .unwrap();
            (res.status(), remaining)
        };
        assert_eq!(
            remaining_for(app.clone(), "/api/v1/bogus-one").await,
            (StatusCode::NOT_FOUND, limits::READ_GETS_PER_MIN - 1)
        );
        assert_eq!(
            remaining_for(app.clone(), "/api/v1/bogus-two").await,
            (StatusCode::NOT_FOUND, limits::READ_GETS_PER_MIN - 2)
        );
        assert_eq!(
            remaining_for(app.clone(), "/api/v1/BOGUS-ONE").await,
            (StatusCode::NOT_FOUND, limits::READ_GETS_PER_MIN - 3)
        );
        // Matched endpoint untouched by the bogus walk.
        assert_eq!(
            remaining_for(app, "/api/v1/products").await,
            (StatusCode::OK, limits::READ_GETS_PER_MIN - 1)
        );
    }

    #[tokio::test]
    async fn read_rate_limit_shares_bucket_across_parameter_values() {
        // Loop 16 (BE-7): CODE1 then CODE2 must draw down ONE
        // /coupons/:code bucket; /products stays separate.
        use axum::middleware;
        use axum::routing::get;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/coupons/:code", get(ok))
            .route("/api/v1/products", get(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 205], 1234));
        let remaining_for = |app: Router, path: &'static str| async move {
            let mut req = axum::http::Request::builder()
                .method(Method::GET)
                .uri(path)
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            let res = app.oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            res.headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap()
                .parse::<u32>()
                .unwrap()
        };
        assert_eq!(
            remaining_for(app.clone(), "/api/v1/coupons/CODE1").await,
            limits::READ_GETS_PER_MIN - 1
        );
        assert_eq!(
            remaining_for(app.clone(), "/api/v1/coupons/CODE2").await,
            limits::READ_GETS_PER_MIN - 2
        );
        assert_eq!(
            remaining_for(app, "/api/v1/products").await,
            limits::READ_GETS_PER_MIN - 1
        );
    }

    #[tokio::test]
    async fn coupon_validate_posts_are_rate_limited_per_session() {
        // Loop 16 (E8 P2 / BE-7): validate guesses are capped per
        // bearer token; another session from the same IP is a
        // separate bucket (until the IP backstop, tested below).
        use axum::middleware;
        use axum::routing::post;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok(body: String) -> String {
            body
        }
        let app = Router::new()
            .route("/api/v1/coupons/validate", post(ok))
            .route("/api/v1/coupons/validate-many", post(ok))
            .route("/api/v1/products", post(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 206], 1234));
        let req_for = |path: &str, token: &str, body: &str| {
            let mut req = axum::http::Request::builder()
                .method(Method::POST)
                .uri(path)
                .header("authorization", format!("Bearer {token}"))
                .body(Body::from(body.to_string()))
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        // The full per-session allowance passes, then 429.
        for _ in 0..limits::COUPON_VALIDATE_PER_MIN {
            let res = app
                .clone()
                .oneshot(req_for(
                    "/api/v1/coupons/validate",
                    "be7-token-a",
                    r#"{"code":"GUESS"}"#,
                ))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers()
                    .get("ratelimit-limit")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                limits::COUPON_VALIDATE_PER_MIN.to_string()
            );
        }
        let res = app
            .clone()
            .oneshot(req_for(
                "/api/v1/coupons/validate",
                "be7-token-a",
                r#"{"code":"GUESS"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(res.headers().contains_key("retry-after"));
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "too_many_requests");
        // A different session from the same IP still validates.
        let res = app
            .clone()
            .oneshot(req_for(
                "/api/v1/coupons/validate",
                "be7-token-b",
                r#"{"code":"GUESS"}"#,
            ))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        // Other POSTs are untouched by the coupon cap.
        let res = app
            .oneshot(req_for("/api/v1/products", "be7-token-a", "{}"))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key("ratelimit-limit"));
    }

    #[tokio::test]
    async fn coupon_validate_many_costs_one_attempt_per_code() {
        // Loop 16 (BE-7): 10 codes = 10 attempts, 1 code = 1, an
        // unparsable body = 10; the handler still receives the
        // exact body bytes.
        use axum::middleware;
        use axum::routing::post;
        use axum::Router;
        use tower::ServiceExt;

        async fn echo(body: String) -> String {
            body
        }
        let app = Router::new()
            .route("/api/v1/coupons/validate-many", post(echo))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 207], 1234));
        let send = |app: Router, body: String| async move {
            let mut req = axum::http::Request::builder()
                .method(Method::POST)
                .uri("/api/v1/coupons/validate-many")
                .header("authorization", "Bearer be7-token-many")
                .body(Body::from(body.clone()))
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            let res = app.oneshot(req).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            let remaining: u32 = res
                .headers()
                .get("ratelimit-remaining")
                .unwrap()
                .to_str()
                .unwrap()
                .parse()
                .unwrap();
            let echoed = axum::body::to_bytes(res.into_body(), usize::MAX)
                .await
                .unwrap();
            assert_eq!(echoed.as_ref(), body.as_bytes(), "body must pass through");
            remaining
        };
        let ten = format!(
            r#"{{"codes":[{}]}}"#,
            (0..10)
                .map(|i| format!("\"C{i}\""))
                .collect::<Vec<_>>()
                .join(",")
        );
        assert_eq!(send(app.clone(), ten).await, 20);
        assert_eq!(send(app.clone(), r#"{"codes":["ONLY"]}"#.into()).await, 19);
        assert_eq!(send(app.clone(), "not json".into()).await, 9);
        // 9 left: one more 10-code batch is blocked whole.
        let ten = format!(
            r#"{{"codes":[{}]}}"#,
            (0..10)
                .map(|i| format!("\"D{i}\""))
                .collect::<Vec<_>>()
                .join(",")
        );
        let mut req = axum::http::Request::builder()
            .method(Method::POST)
            .uri("/api/v1/coupons/validate-many")
            .header("authorization", "Bearer be7-token-many")
            .body(Body::from(ten))
            .unwrap();
        req.extensions_mut().insert(ConnectInfo(ip));
        let res = app.oneshot(req).await.unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(res.headers().contains_key("retry-after"));
    }

    #[test]
    fn write_churn_and_seller_heavy_caps_bound_at_limit() {
        // Loop 19 (E8 §15): the shared buckets allow exactly the
        // limit, then 429; other users/stores and the other scope
        // (same id string) are unaffected. Unique ids so the
        // process-global limiter never collides with other tests.
        for _ in 0..limits::WRITE_CHURN_PER_MIN {
            assert!(check_write_churn("be2-churn-user").is_ok());
        }
        let err = check_write_churn("be2-churn-user").unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        assert!(check_write_churn("be2-churn-other").is_ok());
        for _ in 0..limits::SELLER_HEAVY_WRITE_PER_MIN {
            assert!(check_seller_heavy_write("be2-heavy-store").is_ok());
        }
        let err = check_seller_heavy_write("be2-heavy-store").unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        assert!(check_seller_heavy_write("be2-heavy-other").is_ok());
        // Scopes are independent even for the same id string.
        assert!(check_write_churn("be2-heavy-store").is_ok());
        assert!(check_seller_heavy_write("be2-churn-user").is_ok());
    }

    #[test]
    fn base64url_decode_reads_jwt_payloads() {
        // {"sub":"be2-refresh-user","iat":1700000000,"jti":"a"}
        let payload = base64url_decode(
            "eyJzdWIiOiJiZTItcmVmcmVzaC11c2VyIiwiaWF0IjoxNzAwMDAwMDAwLCJqdGkiOiJhIn0",
        )
        .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(v["sub"], "be2-refresh-user");
        assert_eq!(v["iat"], 1_700_000_000);
        assert_eq!(base64url_decode(""), Some(Vec::new()));
        assert_eq!(base64url_decode("a"), None);
        assert_eq!(base64url_decode("!!!"), None);
    }

    #[tokio::test]
    async fn auth_refresh_posts_are_rate_limited_per_session() {
        // Loop 19 (E8 §15): refresh mints are capped per session.
        // Rotated tokens (fresh jti, same sub+iat — iat is
        // preserved across refreshes) share ONE bucket, so always
        // presenting the newest token cannot reset the cap; a new
        // login (different iat) or another user is a fresh bucket;
        // malformed tokens pass through to the handler's 401.
        use axum::middleware;
        use axum::routing::post;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/auth/refresh", post(ok))
            .route("/api/v1/auth/login", post(ok))
            .layer(middleware::from_fn(read_rate_limit));
        // Fake JWTs: signature segment is never checked here (the
        // handler verifies); payloads are sub/iat/jti as labelled.
        let tok_a = "x.eyJzdWIiOiJiZTItcmVmcmVzaC11c2VyIiwiaWF0IjoxNzAwMDAwMDAwLCJqdGkiOiJhIn0.sig";
        let tok_b = "x.eyJzdWIiOiJiZTItcmVmcmVzaC11c2VyIiwiaWF0IjoxNzAwMDAwMDAwLCJqdGkiOiJiIn0.sig";
        let tok_new_login =
            "x.eyJzdWIiOiJiZTItcmVmcmVzaC11c2VyIiwiaWF0IjoxNzAwMDAzNjAwLCJqdGkiOiJjIn0.sig";
        let tok_other =
            "x.eyJzdWIiOiJiZTItcmVmcmVzaC1vdGhlciIsImlhdCI6MTcwMDAwMDAwMCwianRpIjoiZCJ9.sig";
        let req_for = |path: &str, token: Option<&str>| {
            let mut builder = axum::http::Request::builder()
                .method(Method::POST)
                .uri(path);
            if let Some(token) = token {
                builder = builder.header("authorization", format!("Bearer {token}"));
            }
            builder.body(Body::empty()).unwrap()
        };
        // Alternate the two rotated tokens for the full allowance.
        for i in 0..limits::AUTH_REFRESH_PER_MIN {
            let token = if i % 2 == 0 { tok_a } else { tok_b };
            let res = app
                .clone()
                .oneshot(req_for("/api/v1/auth/refresh", Some(token)))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers()
                    .get("ratelimit-limit")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                limits::AUTH_REFRESH_PER_MIN.to_string()
            );
            assert_eq!(
                res.headers()
                    .get("ratelimit-remaining")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                (limits::AUTH_REFRESH_PER_MIN - 1 - i).to_string()
            );
        }
        // The next refresh in the window is a 429 envelope.
        let res = app
            .clone()
            .oneshot(req_for("/api/v1/auth/refresh", Some(tok_b)))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        assert!(res.headers().contains_key("retry-after"));
        let bytes = axum::body::to_bytes(res.into_body(), usize::MAX)
            .await
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(v["error"]["code"], "too_many_requests");
        // New login (different iat) and another user: fresh buckets.
        for token in [tok_new_login, tok_other] {
            let res = app
                .clone()
                .oneshot(req_for("/api/v1/auth/refresh", Some(token)))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
        }
        // Malformed / missing token: untouched (handler 401s).
        for token in [Some("not-a-jwt"), None] {
            let res = app
                .clone()
                .oneshot(req_for("/api/v1/auth/refresh", token))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert!(!res.headers().contains_key("ratelimit-limit"));
        }
        // Other POSTs are untouched by the refresh cap.
        let res = app
            .oneshot(req_for("/api/v1/auth/login", Some(tok_a)))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert!(!res.headers().contains_key("ratelimit-limit"));
    }

    #[tokio::test]
    async fn auth_posts_carry_rate_limit_headers_l42() {
        // Loop 42 (E7 P3): login/register/refresh success AND
        // error responses carry RateLimit-*; refresh with a
        // malformed token draws on the per-IP bucket.
        use axum::middleware;
        use axum::routing::post;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        async fn unauthorized() -> StatusCode {
            StatusCode::UNAUTHORIZED
        }
        let app = Router::new()
            .route("/api/v1/auth/login", post(unauthorized))
            .route("/api/v1/auth/register", post(ok))
            .route("/api/v1/auth/refresh", post(unauthorized))
            .layer(middleware::from_fn(read_rate_limit));
        // Fresh TEST-NET IP: never shares a bucket with other tests.
        let ip = SocketAddr::from(([203, 0, 113, 242], 1234));
        let req_for = |path: &str| {
            let mut req = axum::http::Request::builder()
                .method(Method::POST)
                .uri(path)
                .body(Body::empty())
                .unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        // Login error (401) carries the login budget, decrementing.
        for remaining in [
            limits::AUTH_LOGIN_PER_MIN - 1,
            limits::AUTH_LOGIN_PER_MIN - 2,
        ] {
            let res = app
                .clone()
                .oneshot(req_for("/api/v1/auth/login"))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
            assert_eq!(
                res.headers()
                    .get("ratelimit-limit")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                limits::AUTH_LOGIN_PER_MIN.to_string()
            );
            assert_eq!(
                res.headers()
                    .get("ratelimit-remaining")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                remaining.to_string()
            );
            assert!(res.headers().contains_key("ratelimit-reset"));
            assert!(!res.headers().contains_key("retry-after"));
        }
        // Register carries the hourly budget, counted in
        // middleware (Loop 43): every attempt decrements,
        // including one whose body would 422 in the extractor —
        // the stub stands in for that rejection here.
        for remaining in [limits::REGISTER_PER_HOUR - 1, limits::REGISTER_PER_HOUR - 2] {
            let res = app
                .clone()
                .oneshot(req_for("/api/v1/auth/register"))
                .await
                .unwrap();
            assert_eq!(res.status(), StatusCode::OK);
            assert_eq!(
                res.headers()
                    .get("ratelimit-limit")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                limits::REGISTER_PER_HOUR.to_string()
            );
            assert_eq!(
                res.headers()
                    .get("ratelimit-remaining")
                    .unwrap()
                    .to_str()
                    .unwrap(),
                remaining.to_string()
            );
        }
        // Refresh with no token: 401 with headers (IP bucket).
        let res = app.oneshot(req_for("/api/v1/auth/refresh")).await.unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED);
        assert_eq!(
            res.headers()
                .get("ratelimit-limit")
                .unwrap()
                .to_str()
                .unwrap(),
            limits::AUTH_REFRESH_PER_MIN.to_string()
        );
        assert!(res.headers().contains_key("ratelimit-remaining"));
        assert!(res.headers().contains_key("ratelimit-reset"));
    }

    #[tokio::test]
    async fn contact_headers_and_checkout_idempotency_key_l43() {
        // Loop 43 (E7 P3): contact responses carry RateLimit-*
        // (peeked handler bucket); a malformed Idempotency-Key
        // on checkout/preview is a 400 before the handler, a
        // valid or absent key passes through.
        use axum::middleware;
        use axum::routing::post;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/contact", post(ok))
            .route("/api/v1/checkout", post(ok))
            .route("/api/v1/checkout/preview", post(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 243], 1234));
        let req_for = |path: &str, key: Option<&str>| {
            let mut builder = axum::http::Request::builder()
                .method(Method::POST)
                .uri(path);
            if let Some(key) = key {
                builder = builder.header("idempotency-key", key);
            }
            let mut req = builder.body(Body::empty()).unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        let res = app
            .clone()
            .oneshot(req_for("/api/v1/contact", None))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        assert_eq!(
            res.headers()
                .get("ratelimit-limit")
                .unwrap()
                .to_str()
                .unwrap(),
            limits::CONTACT_PER_HOUR.to_string()
        );
        assert!(res.headers().contains_key("ratelimit-remaining"));
        assert!(res.headers().contains_key("ratelimit-reset"));
        // Valid (UUID + fallback shapes) and absent keys pass.
        for (path, key) in [
            ("/api/v1/checkout", None),
            (
                "/api/v1/checkout",
                Some("123e4567-e89b-12d3-a456-426614174000"),
            ),
            (
                "/api/v1/checkout/preview",
                Some("nook-m3k2-abc12345-def67890"),
            ),
        ] {
            let res = app.clone().oneshot(req_for(path, key)).await.unwrap();
            assert_eq!(res.status(), StatusCode::OK, "{path} {key:?}");
        }
        // Malformed keys 400 on both checkout paths: empty,
        // space-containing, percent-encoded, over-long.
        let long = "k".repeat(129);
        for (path, key) in [
            ("/api/v1/checkout", ""),
            ("/api/v1/checkout", "has space"),
            ("/api/v1/checkout/preview", "pct%20encoded"),
            ("/api/v1/checkout", long.as_str()),
        ] {
            let res = app.clone().oneshot(req_for(path, Some(key))).await.unwrap();
            assert_eq!(res.status(), StatusCode::BAD_REQUEST, "{path} {key:?}");
        }
    }

    #[tokio::test]
    async fn coupon_validate_ip_backstop_bounds_rotated_sessions() {
        // Loop 16 (BE-7): four sessions × 30 = the 120/min IP
        // ceiling; a fifth fresh session from that IP is blocked,
        // and an unauthenticated caller draws on the IP bucket.
        use axum::middleware;
        use axum::routing::post;
        use axum::Router;
        use tower::ServiceExt;

        async fn ok() -> &'static str {
            "ok"
        }
        let app = Router::new()
            .route("/api/v1/coupons/validate", post(ok))
            .layer(middleware::from_fn(read_rate_limit));
        let ip = SocketAddr::from(([203, 0, 113, 208], 1234));
        let req_for = |token: Option<String>| {
            let mut builder = axum::http::Request::builder()
                .method(Method::POST)
                .uri("/api/v1/coupons/validate");
            if let Some(token) = token {
                builder = builder.header("authorization", format!("Bearer {token}"));
            }
            let mut req = builder.body(Body::empty()).unwrap();
            req.extensions_mut().insert(ConnectInfo(ip));
            req
        };
        for session in 0..4 {
            for _ in 0..limits::COUPON_VALIDATE_PER_MIN {
                let res = app
                    .clone()
                    .oneshot(req_for(Some(format!("be7-rot-{session}"))))
                    .await
                    .unwrap();
                assert_eq!(res.status(), StatusCode::OK);
            }
        }
        let res = app
            .clone()
            .oneshot(req_for(Some("be7-rot-fresh".into())))
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
        // Unauthenticated: IP bucket only, already exhausted here.
        let res = app.oneshot(req_for(None)).await.unwrap();
        assert_eq!(res.status(), StatusCode::TOO_MANY_REQUESTS);
    }

    #[test]
    fn cart_write_cap_bounds_at_300_and_is_independent_l20() {
        // Loop 20 (E8 §4): cart bucket allows exactly 300/min, then
        // 429; it neither draws on nor is starved by write-churn.
        for _ in 0..limits::CART_WRITE_PER_MIN {
            assert!(check_cart_write("l20-cart-user").is_ok());
        }
        let err = check_cart_write("l20-cart-user").unwrap_err();
        assert!(matches!(err, ApiError::TooManyRequests(..)));
        assert!(check_cart_write("l20-cart-other").is_ok());
        assert!(check_write_churn("l20-cart-user").is_ok());
    }

    #[test]
    fn batch_a_fake_bearer_fill_cannot_starve_new_keys() {
        // Hacker F2: 10k rotating fake-bearer keys fill the shared
        // map; a NEW legitimate key (read IP bucket) must still be
        // admitted by evicting an unverified-token window.
        let mut limiter = RateLimiter::new();
        let window = Duration::from_secs(60);
        for i in 0..MAX_TRACKED_KEYS {
            assert!(
                limiter
                    .check_info(&format!("admin-write:tok:{i:016x}"), 120, window)
                    .allowed
            );
        }
        assert!(
            limiter
                .check_info("read-get:203.0.113.9:/api/v1/products", 600, window)
                .allowed,
            "new legitimate key starved by fake-bearer fill"
        );
        assert!(limiter.windows.len() <= MAX_TRACKED_KEYS);
        // A further NEW fake-bearer key at cap is refused instead
        // of evicting legitimate windows.
        assert!(
            !limiter
                .check_info("admin-write:tok:ffffffffffffffff", 120, window)
                .allowed
        );
    }
}
