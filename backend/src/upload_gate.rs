//! Council Loop 18 (BE-C, E8 §12): parallel-upload semaphore.
//!
//! The hourly upload caps bound volume, not memory: one store could
//! put its whole hourly allowance in flight at once (20 KYC × 50 MiB
//! ≈ 1 GiB buffered in this process, multi-store unbounded). This
//! gate bounds *concurrency* with try-acquire only — never queue, a
//! queue holds sockets and invites slow-drip slot parking; reject
//! fast with the same 429 envelope the FE proxy layer returns.
//!
//! Limits (frontend uploads one file per call, sequentially, so
//! legitimate use never approaches these):
//! * KYC: 4 global / 2 per store (≤ 4 × 50 MiB buffered).
//! * Product image: 12 global / 4 per store (≤ 12 × 5 MiB buffered).
//!
//! Per-store is acquired first, then global, so one seller can hold
//! at most half the KYC global (a third of the image global) and
//! cannot starve the rest. If the global acquire fails, the
//! per-store permit drops with the error return.
//!
//! Statics follow the `ratelimit.rs` `LazyLock` precedent, avoiding
//! touching every `AppState { … }` construction site. The std
//! `Mutex` guarding the per-store map is never held across an
//! `.await` (`try_acquire_owned` is synchronous). The map is capped
//! at 10 000 keys like `ratelimit::MAX_TRACKED_KEYS`; at the cap,
//! idle entries (all permits available, `Arc` held only by the map)
//! are pruned before a new key is admitted.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use tokio::sync::{OwnedSemaphorePermit, Semaphore};

use crate::error::ApiError;

pub const KYC_GLOBAL_LIMIT: usize = 4;
pub const KYC_PER_STORE_LIMIT: usize = 2;
pub const IMAGE_GLOBAL_LIMIT: usize = 12;
pub const IMAGE_PER_STORE_LIMIT: usize = 4;
/// Bound on tracked per-store keys so a flood of distinct stores
/// cannot grow the map without limit (mirrors the rate limiter).
const MAX_TRACKED_STORES: usize = 10_000;
/// Multipart-consumption deadlines: without them the semaphore
/// would just convert memory-DoS into slot-parking by slow-drip
/// clients. The frontend already allows 120 s for a 50 MiB KYC
/// video on a slow tunnel.
pub const KYC_UPLOAD_DEADLINE: Duration = Duration::from_secs(150);
pub const IMAGE_UPLOAD_DEADLINE: Duration = Duration::from_secs(60);
/// Retry-After for gate/deadline 429s, identical on the FE layer.
pub const UPLOAD_RETRY_AFTER_SECS: u64 = 5;

/// The 429 both layers return. `ApiError`'s Display adds the
/// "too many requests: " prefix, so the rendered message is
/// "too many requests: too many uploads in progress; try again in
/// a few seconds" — byte-identical to the FE proxy envelope.
fn too_many_uploads() -> ApiError {
    ApiError::too_many_requests_retry_after(
        "too many uploads in progress; try again in a few seconds",
        UPLOAD_RETRY_AFTER_SECS,
    )
}

/// RAII guard holding both permits; dropping it (handler return,
/// any `?` error path, panic unwind) releases both slots. Bind it
/// to a named variable — `let _ = …` would drop it immediately.
#[derive(Debug)]
pub struct UploadPermits {
    _per_store: OwnedSemaphorePermit,
    _global: OwnedSemaphorePermit,
}

struct Gate {
    global: Arc<Semaphore>,
    per_store_limit: usize,
    max_tracked_stores: usize,
    per_store: Mutex<HashMap<String, Arc<Semaphore>>>,
}

impl Gate {
    fn new(global_limit: usize, per_store_limit: usize, max_tracked_stores: usize) -> Self {
        Self {
            global: Arc::new(Semaphore::new(global_limit)),
            per_store_limit,
            max_tracked_stores,
            per_store: Mutex::new(HashMap::new()),
        }
    }

    fn try_acquire(&self, store_id: &str) -> Result<UploadPermits, ApiError> {
        let store_sem = {
            let mut map = self.per_store.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(sem) = map.get(store_id) {
                Arc::clone(sem)
            } else {
                if map.len() >= self.max_tracked_stores {
                    // Prune idle entries: every permit back and the
                    // map holds the only Arc (no acquire in flight —
                    // a cloned Arc between lookup and try-acquire
                    // keeps the count above 1, so live entries are
                    // never pruned from under a caller).
                    let limit = self.per_store_limit;
                    map.retain(|_, sem| {
                        !(sem.available_permits() == limit && Arc::strong_count(sem) == 1)
                    });
                }
                if map.len() >= self.max_tracked_stores {
                    return Err(too_many_uploads());
                }
                let sem = Arc::new(Semaphore::new(self.per_store_limit));
                map.insert(store_id.to_string(), Arc::clone(&sem));
                sem
            }
        };
        // Per-store first, then global (see module docs). Both are
        // synchronous try-acquires; the map lock is already dropped.
        let per_store = store_sem
            .try_acquire_owned()
            .map_err(|_| too_many_uploads())?;
        let global = Arc::clone(&self.global)
            .try_acquire_owned()
            .map_err(|_| too_many_uploads())?;
        Ok(UploadPermits {
            _per_store: per_store,
            _global: global,
        })
    }
}

static KYC_GATE: LazyLock<Gate> =
    LazyLock::new(|| Gate::new(KYC_GLOBAL_LIMIT, KYC_PER_STORE_LIMIT, MAX_TRACKED_STORES));
static IMAGE_GATE: LazyLock<Gate> = LazyLock::new(|| {
    Gate::new(
        IMAGE_GLOBAL_LIMIT,
        IMAGE_PER_STORE_LIMIT,
        MAX_TRACKED_STORES,
    )
});

/// Try to take one KYC upload slot for `store_id` (2 per store,
/// 4 global). Call after auth + ownership, before the hourly rate
/// window, so a concurrency rejection burns no hourly quota.
pub fn try_acquire_kyc(store_id: &str) -> Result<UploadPermits, ApiError> {
    KYC_GATE.try_acquire(store_id)
}

/// Try to take one product-image upload slot for `store_id`
/// (4 per store, 12 global). Same call-site rules as KYC.
pub fn try_acquire_image(store_id: &str) -> Result<UploadPermits, ApiError> {
    IMAGE_GATE.try_acquire(store_id)
}

/// Run multipart consumption under `deadline`; on expiry return
/// the same 429 as a gate rejection (message distinguishes via
/// context, and no new `ApiError` variant is needed). Dropping
/// the future on expiry frees its buffered bytes, and the
/// caller's `UploadPermits` guard drops at handler return.
pub async fn with_upload_deadline<T, F>(deadline: Duration, fut: F) -> Result<T, ApiError>
where
    F: Future<Output = Result<T, ApiError>>,
{
    match tokio::time::timeout(deadline, fut).await {
        Ok(result) => result,
        Err(_elapsed) => Err(too_many_uploads()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn assert_gate_429(err: &ApiError) {
        assert_eq!(err.code(), "too_many_requests");
        assert_eq!(err.status(), axum::http::StatusCode::TOO_MANY_REQUESTS);
        assert_eq!(
            err.to_string(),
            "too many requests: too many uploads in progress; try again in a few seconds"
        );
    }

    #[test]
    fn kyc_global_limit_4_then_429_and_drop_frees() {
        // Distinct stores so only the global limit binds (2/store).
        let gate = Gate::new(KYC_GLOBAL_LIMIT, KYC_PER_STORE_LIMIT, MAX_TRACKED_STORES);
        let held: Vec<_> = (0..KYC_GLOBAL_LIMIT)
            .map(|i| gate.try_acquire(&format!("store-{i}")).unwrap())
            .collect();
        assert_gate_429(&gate.try_acquire("store-other").unwrap_err());
        drop(held);
        assert!(gate.try_acquire("store-other").is_ok());
    }

    #[test]
    fn kyc_per_store_limit_2_other_store_unaffected() {
        let gate = Gate::new(KYC_GLOBAL_LIMIT, KYC_PER_STORE_LIMIT, MAX_TRACKED_STORES);
        let _a1 = gate.try_acquire("store-a").unwrap();
        let _a2 = gate.try_acquire("store-a").unwrap();
        assert_gate_429(&gate.try_acquire("store-a").unwrap_err());
        // Store B still has its own slots (global has 2 left).
        assert!(gate.try_acquire("store-b").is_ok());
    }

    #[test]
    fn image_limits_12_global_4_per_store() {
        let gate = Gate::new(
            IMAGE_GLOBAL_LIMIT,
            IMAGE_PER_STORE_LIMIT,
            MAX_TRACKED_STORES,
        );
        let held: Vec<_> = (0..IMAGE_PER_STORE_LIMIT)
            .map(|_| gate.try_acquire("store-a").unwrap())
            .collect();
        assert_gate_429(&gate.try_acquire("store-a").unwrap_err());
        drop(held);
        // Fill the global across distinct stores: 12 ok, 13th 429.
        let held: Vec<_> = (0..IMAGE_GLOBAL_LIMIT)
            .map(|i| gate.try_acquire(&format!("store-{i}")).unwrap())
            .collect();
        assert_gate_429(&gate.try_acquire("store-other").unwrap_err());
        drop(held);
        assert!(gate.try_acquire("store-other").is_ok());
    }

    #[test]
    fn global_rejection_releases_per_store_permit() {
        // Global 1: store A holds it; store B's acquire takes its
        // per-store permit, fails global, and must give the
        // per-store permit back — once A drops, B can take both
        // of its per-store slots (global raised via a fresh gate
        // would not prove this, so reuse the same gate: B's first
        // success after A drops, then B is at global 1 again).
        let gate = Gate::new(1, KYC_PER_STORE_LIMIT, MAX_TRACKED_STORES);
        let a = gate.try_acquire("store-a").unwrap();
        assert_gate_429(&gate.try_acquire("store-b").unwrap_err());
        // B's per-store semaphore must be back to full.
        {
            let map = gate.per_store.lock().unwrap();
            assert_eq!(
                map["store-b"].available_permits(),
                KYC_PER_STORE_LIMIT,
                "failed global acquire must not leak the per-store permit"
            );
        }
        drop(a);
        assert!(gate.try_acquire("store-b").is_ok());
    }

    #[test]
    fn map_cap_prunes_idle_entries() {
        // Cap 2: two stores come and go (idle entries), a third is
        // admitted by pruning instead of growing past the cap.
        let gate = Gate::new(KYC_GLOBAL_LIMIT, KYC_PER_STORE_LIMIT, 2);
        drop(gate.try_acquire("store-a").unwrap());
        drop(gate.try_acquire("store-b").unwrap());
        assert!(gate.try_acquire("store-c").is_ok());
        assert!(gate.per_store.lock().unwrap().len() <= 2);
    }

    #[test]
    fn map_cap_never_prunes_active_entries() {
        // Cap 2 with both entries actively held: a third store is
        // rejected 429 rather than evicting a live entry (which
        // would reset that store's per-store limit).
        let gate = Gate::new(KYC_GLOBAL_LIMIT, KYC_PER_STORE_LIMIT, 2);
        let _a = gate.try_acquire("store-a").unwrap();
        let _b = gate.try_acquire("store-b").unwrap();
        assert_gate_429(&gate.try_acquire("store-c").unwrap_err());
        assert_eq!(gate.per_store.lock().unwrap().len(), 2);
    }

    #[tokio::test]
    async fn deadline_expiry_is_same_429_and_fast_path_passes() {
        assert_eq!(KYC_UPLOAD_DEADLINE, Duration::from_secs(150));
        assert_eq!(IMAGE_UPLOAD_DEADLINE, Duration::from_secs(60));
        let slow = with_upload_deadline(Duration::from_millis(10), async {
            tokio::time::sleep(Duration::from_secs(60)).await;
            Ok::<(), ApiError>(())
        })
        .await;
        assert_gate_429(&slow.unwrap_err());
        let fast = with_upload_deadline(Duration::from_secs(60), async { Ok::<u32, ApiError>(7) })
            .await
            .unwrap();
        assert_eq!(fast, 7);
    }
}
