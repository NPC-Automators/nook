-- 006_round2_b3: order-number counter + checkout idempotency keys.
-- B3-13: order numbers are allocated from a dedicated counter row
-- (`UPDATE ... SET n = n + 1`), atomic under the checkout write lock,
-- instead of COUNT(*) + 1 which races under concurrency.
-- B3-06: Idempotency-Key storage for checkout (per user). A replay
-- returns the original orders; the row is written inside the checkout
-- transaction, so a rolled-back checkout leaves no key behind.

CREATE TABLE IF NOT EXISTS order_number_counters (
    day TEXT PRIMARY KEY,
    n INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS idempotency_keys (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    order_ids TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, key)
);
