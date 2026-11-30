-- 016_withdrawal_cancelled: add 'cancelled' to the seller_withdrawals
-- status CHECK (L3-B-8). A seller-cancelled withdrawal was stored as
-- 'failed', which misreports it in the withdrawals list. SQLite has no
-- ALTER for CHECK constraints, so the table is rebuilt (12-step
-- rename): same columns, same UNIQUE(reference), same index, only the
-- CHECK gains 'cancelled'. Existing rows are copied verbatim — no
-- status value changes, no rows added or dropped. The finance sums
-- already count only pending/completed, so a cancelled row is excluded
-- from withdrawn/pending totals exactly like a failed one.
CREATE TABLE seller_withdrawals_new (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL CHECK (amount > 0),
    method TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
    reference TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO seller_withdrawals_new
    (id, store_id, user_id, amount, method, status, reference, created_at)
    SELECT id, store_id, user_id, amount, method, status, reference, created_at
    FROM seller_withdrawals;
DROP TABLE seller_withdrawals;
ALTER TABLE seller_withdrawals_new RENAME TO seller_withdrawals;
CREATE INDEX IF NOT EXISTS idx_withdrawals_store ON seller_withdrawals(store_id);
