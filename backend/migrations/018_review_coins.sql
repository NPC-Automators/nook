-- 018_review_coins: +5 coins for a submitted product review (Loop 4,
-- F4). SQLite has no ALTER for CHECK constraints, so the table is
-- rebuilt (12-step rename, same pattern as 016): same columns, same
-- indexes, only two changes —
--   1. the reason CHECK gains 'review';
--   2. a nullable `review_id` column, so a review grant can be keyed to
--      the review it pays for (the existing `order_id` column is FK'd to
--      orders and cannot carry a review id). A partial unique index on
--      (user_id, review_id) WHERE reason='review' makes one review pay
--      exactly once, even under a race — editing the same review (PATCH
--      /reviews/:id) never re-grants, and deleting a review never pays.
-- Existing rows are copied verbatim — no reason value changes, no rows
-- added or dropped. Review grants expire 12 months after issue, like
-- check-in and delivery grants.
CREATE TABLE coins_ledger_new (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    delta INTEGER NOT NULL,
    reason TEXT NOT NULL
        CHECK (reason IN ('checkin', 'order', 'delivery', 'redeem', 'refund', 'bonus', 'review')),
    order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
    review_id TEXT,
    balance_after INTEGER NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT
);
INSERT INTO coins_ledger_new
    (id, user_id, delta, reason, order_id, review_id, balance_after, at, expires_at)
    SELECT id, user_id, delta, reason, order_id, NULL, balance_after, at, expires_at
    FROM coins_ledger;
DROP TABLE coins_ledger;
ALTER TABLE coins_ledger_new RENAME TO coins_ledger;
CREATE INDEX IF NOT EXISTS idx_coins_user ON coins_ledger(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coins_checkin_dhaka_day
    ON coins_ledger(user_id, date(at, '+6 hours'))
    WHERE reason = 'checkin';
CREATE INDEX IF NOT EXISTS idx_coins_ledger_expires
    ON coins_ledger(user_id, expires_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_coins_review_once
    ON coins_ledger(user_id, review_id)
    WHERE reason = 'review';
