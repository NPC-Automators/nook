-- 039_admin_powers (2026-12-12): admin fix batch per admin-powers report.
-- Additive only. Audit reasons, account/store suspension + strikes,
-- product moderation record, review hide, platform settings,
-- seller payout ledger (record-keeping only), brands registry,
-- support reply/priority/assignment.

ALTER TABLE admin_audit_log ADD COLUMN reason TEXT;

ALTER TABLE users ADD COLUMN suspended_at TEXT;
ALTER TABLE users ADD COLUMN suspension_reason TEXT;

ALTER TABLE stores ADD COLUMN suspension_reason TEXT;
ALTER TABLE stores ADD COLUMN suspended_via_user INTEGER NOT NULL DEFAULT 0;

ALTER TABLE products ADD COLUMN moderation_reason TEXT;
ALTER TABLE products ADD COLUMN moderated_at TEXT;
ALTER TABLE products ADD COLUMN moderated_by TEXT;
ALTER TABLE products ADD COLUMN hidden_by_suspension INTEGER NOT NULL DEFAULT 0;

ALTER TABLE reviews ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;

ALTER TABLE contact_messages ADD COLUMN admin_reply TEXT;
ALTER TABLE contact_messages ADD COLUMN replied_at TEXT;
ALTER TABLE contact_messages ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE contact_messages ADD COLUMN assigned_to TEXT;

CREATE TABLE IF NOT EXISTS account_strikes (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    store_id TEXT,
    action TEXT NOT NULL CHECK (action IN ('warning', 'suspend', 'reactivate')),
    reason TEXT NOT NULL,
    actor_user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_account_strikes_user ON account_strikes(user_id);
CREATE INDEX IF NOT EXISTS idx_account_strikes_store ON account_strikes(store_id);

CREATE TABLE IF NOT EXISTS platform_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO platform_settings (key, value) VALUES
    ('seller_commission_percent', '5'),
    ('free_shipping_threshold', '1500'),
    ('buyer_protection_days', '15'),
    ('non_receipt_days', '90');

-- Record-keeping only: a row means an admin recorded that a seller
-- payable amount was settled outside Nook (e.g. cash/bank by hand).
-- Nook itself never moves money.
CREATE TABLE IF NOT EXISTS seller_payout_ledger (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    gross INTEGER NOT NULL DEFAULT 0,
    commission INTEGER NOT NULL DEFAULT 0,
    refunds INTEGER NOT NULL DEFAULT 0,
    note TEXT,
    recorded_by TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_seller_payout_ledger_store
    ON seller_payout_ledger(store_id);

CREATE TABLE IF NOT EXISTS brands (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Admin dispute replies: dispute_messages.author_role CHECK only
-- allowed buyer|seller (migration 005); rebuild to allow 'admin'.
CREATE TABLE dispute_messages_new (
    id TEXT PRIMARY KEY,
    dispute_id TEXT NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
    author_role TEXT NOT NULL CHECK (author_role IN ('buyer', 'seller', 'admin')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO dispute_messages_new (id, dispute_id, author_role, body, created_at)
    SELECT id, dispute_id, author_role, body, created_at FROM dispute_messages;
DROP TABLE dispute_messages;
ALTER TABLE dispute_messages_new RENAME TO dispute_messages;
CREATE INDEX IF NOT EXISTS idx_dispute_messages_dispute
    ON dispute_messages(dispute_id);
