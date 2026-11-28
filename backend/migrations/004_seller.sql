-- 004_seller: seller-side tables/columns (all backwards compatible).
-- Adds no new required data: existing rows get defaults, so this runs
-- cleanly on the seeded DB and on a fresh DB.
--
-- * seller_drafts: step-wise registration drafts, keyed by the
--   (unauthenticated, pre-registration) account e-mail + step.
-- * seller_withdrawals: payout requests. DEMO ONLY — no real money moves;
--   a row is a "withdrawal requested" record (status pending) against the
--   computed available balance.
-- * products.deleted / products.status: soft delete + draft/active listing
--   status (the frontend has Draft/Published; the DB previously had neither).
-- * orders.refund_total: taka refunded on an order via a resolved dispute.
-- * disputes.resolution / resolution_note / refund_amount / resolved_at:
--   seller-side dispute resolution (SELLER-SPEC §9).

CREATE TABLE IF NOT EXISTS seller_drafts (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
    step INTEGER NOT NULL CHECK (step BETWEEN 1 AND 5),
    data TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_seller_drafts_email_step
    ON seller_drafts(email, step);

CREATE TABLE IF NOT EXISTS seller_withdrawals (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    amount INTEGER NOT NULL CHECK (amount > 0),
    method TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'completed', 'failed')),
    reference TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_store ON seller_withdrawals(store_id);

-- SQLite has no IF NOT EXISTS for ADD COLUMN; migrations run once (tracked
-- in _sqlx_migrations), so plain ADD COLUMN is safe here.
ALTER TABLE products ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE products ADD COLUMN status TEXT NOT NULL DEFAULT 'active'
    CHECK (status IN ('active', 'draft'));
ALTER TABLE orders ADD COLUMN refund_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE disputes ADD COLUMN resolution TEXT;
ALTER TABLE disputes ADD COLUMN resolution_note TEXT;
ALTER TABLE disputes ADD COLUMN refund_amount INTEGER;
ALTER TABLE disputes ADD COLUMN resolved_at TEXT;
