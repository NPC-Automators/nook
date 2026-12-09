-- 032_affiliate_attribution: full attribution / conversion /
-- commission pipeline on top of 031. 031 is already applied on the
-- live DB (verified in _sqlx_migrations), so it is NOT edited here;
-- everything expanded lands in this migration, which runs on the
-- next backend start (embedded sqlx migrations in db.rs).
--
-- Honesty rules carried over from 031:
-- * No commission rate is invented. affiliate_commission_rules rows
--   start empty and affiliates.commission_rate stays NULL until an
--   admin sets one; with no rate, a conversion is recorded but NO
--   commission row / money is created.
-- * No payout rail exists. affiliate_payouts mirrors withdrawal
--   REQUESTS; 'paid' is only ever set by an admin recording that a
--   manual payout happened outside the system.
-- * return_period_days defaults to 15, matching the published
--   15-day return window (public/commerce.html returns-policy).
--   attribution/cookie defaults are the ordered 30 days.

-- Admin-configurable singleton settings.
CREATE TABLE IF NOT EXISTS affiliate_settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    attribution_window_days INTEGER NOT NULL DEFAULT 30
        CHECK (attribution_window_days BETWEEN 1 AND 365),
    attribution_model TEXT NOT NULL DEFAULT 'last_click'
        CHECK (attribution_model IN ('last_click', 'first_click')),
    cookie_days INTEGER NOT NULL DEFAULT 30
        CHECK (cookie_days BETWEEN 1 AND 365),
    return_period_days INTEGER NOT NULL DEFAULT 15
        CHECK (return_period_days BETWEEN 0 AND 365),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO affiliate_settings (id) VALUES (1);

-- Canonical click table name (031 created affiliate_click_events).
ALTER TABLE affiliate_click_events RENAME TO affiliate_clicks;
ALTER TABLE affiliate_clicks ADD COLUMN visitor_hash TEXT;
ALTER TABLE affiliate_clicks ADD COLUMN referer TEXT;
ALTER TABLE affiliate_clicks ADD COLUMN utm_source TEXT;
ALTER TABLE affiliate_clicks ADD COLUMN utm_medium TEXT;
ALTER TABLE affiliate_clicks ADD COLUMN utm_campaign TEXT;
ALTER TABLE affiliate_clicks ADD COLUMN is_bot INTEGER NOT NULL DEFAULT 0;
ALTER TABLE affiliate_clicks ADD COLUMN is_unique INTEGER NOT NULL DEFAULT 0;
ALTER TABLE affiliate_clicks ADD COLUMN is_valid INTEGER NOT NULL DEFAULT 1;
ALTER TABLE affiliate_clicks ADD COLUMN invalid_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_visitor
    ON affiliate_clicks(visitor_hash, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_valid_time
    ON affiliate_clicks(affiliate_id, is_valid, created_at);

-- Server-side attribution record per visitor (the cookie only
-- carries the click id; this row is the source of truth and is
-- resolved first/last-click per affiliate_settings at click time).
CREATE TABLE IF NOT EXISTS affiliate_attributions (
    id TEXT PRIMARY KEY,
    visitor_hash TEXT NOT NULL UNIQUE,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    link_id TEXT REFERENCES affiliate_links(id) ON DELETE SET NULL,
    click_id TEXT REFERENCES affiliate_clicks(id) ON DELETE SET NULL,
    first_click_id TEXT REFERENCES affiliate_clicks(id) ON DELETE SET NULL,
    last_click_id TEXT REFERENCES affiliate_clicks(id) ON DELETE SET NULL,
    model TEXT NOT NULL DEFAULT 'last_click'
        CHECK (model IN ('last_click', 'first_click')),
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_attributions_affiliate
    ON affiliate_attributions(affiliate_id);

-- Funnel + lifecycle events. Frontend kinds arrive via
-- POST /affiliate/events; lifecycle kinds are written only by
-- server hooks / lazy order-state sync, never accepted from clients.
CREATE TABLE IF NOT EXISTS affiliate_events (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN (
        'link_click', 'unique_visitor', 'product_view', 'add_to_cart',
        'checkout_started', 'order_placed', 'payment_confirmed',
        'delivered', 'cancelled', 'returned')),
    affiliate_id TEXT REFERENCES affiliates(id) ON DELETE SET NULL,
    link_id TEXT REFERENCES affiliate_links(id) ON DELETE SET NULL,
    click_id TEXT REFERENCES affiliate_clicks(id) ON DELETE SET NULL,
    visitor_hash TEXT,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_events_affiliate_time
    ON affiliate_events(affiliate_id, kind, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_events_order
    ON affiliate_events(order_id, kind);
-- Lifecycle idempotency: one row per (order, lifecycle kind), so
-- hooks + lazy sync can both fire without double-recording.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_order_lifecycle
    ON affiliate_events(order_id, kind)
    WHERE order_id IS NOT NULL AND kind IN
        ('order_placed', 'payment_confirmed', 'delivered',
         'cancelled', 'returned');

-- One conversion per order (UNIQUE order_id = duplicate prevention
-- under checkout retries / hook replays).
CREATE TABLE IF NOT EXISTS affiliate_conversions (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    link_id TEXT REFERENCES affiliate_links(id) ON DELETE SET NULL,
    click_id TEXT REFERENCES affiliate_clicks(id) ON DELETE SET NULL,
    attribution_id TEXT REFERENCES affiliate_attributions(id) ON DELETE SET NULL,
    buyer_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    order_total_taka INTEGER NOT NULL DEFAULT 0 CHECK (order_total_taka >= 0),
    status TEXT NOT NULL DEFAULT 'attributed'
        CHECK (status IN ('attributed', 'self_purchase', 'no_commission_rule',
                          'reversed')),
    is_self_purchase INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_conversions_affiliate_time
    ON affiliate_conversions(affiliate_id, created_at);

-- Commission rules. scope_id = store id for 'seller', product id
-- for 'product', NULL for 'global'. rate_percent NULL = rule exists
-- but no rate decided yet (treated as no rate, never invented).
CREATE TABLE IF NOT EXISTS affiliate_commission_rules (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'seller', 'product')),
    scope_id TEXT,
    rate_percent REAL CHECK (rate_percent IS NULL
        OR (rate_percent >= 0 AND rate_percent <= 100)),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_rules_global
    ON affiliate_commission_rules(scope) WHERE scope = 'global';
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_rules_scoped
    ON affiliate_commission_rules(scope, scope_id) WHERE scope != 'global';

-- Rebuild affiliate_commissions: status gains 'reversed'/'paid',
-- plus conversion/order-item linkage and the rate/base snapshot the
-- amount was calculated from (server-side, auditable).
CREATE TABLE affiliate_commissions_new (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    link_id TEXT REFERENCES affiliate_links(id) ON DELETE SET NULL,
    order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    order_ref TEXT,
    product_name TEXT,
    amount_taka INTEGER NOT NULL CHECK (amount_taka >= 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected',
                          'reversed', 'paid')),
    conversion_id TEXT REFERENCES affiliate_conversions(id) ON DELETE SET NULL,
    order_item_id TEXT REFERENCES order_items(id) ON DELETE SET NULL,
    rate_percent REAL,
    base_amount_taka INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO affiliate_commissions_new
    (id, affiliate_id, link_id, order_id, product_id, order_ref,
     product_name, amount_taka, status, created_at, updated_at)
SELECT id, affiliate_id, link_id, order_id, product_id, order_ref,
       product_name, amount_taka, status, created_at, updated_at
FROM affiliate_commissions;
DROP TABLE affiliate_commissions;
ALTER TABLE affiliate_commissions_new RENAME TO affiliate_commissions;
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_affiliate_status
    ON affiliate_commissions(affiliate_id, status);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_affiliate_time
    ON affiliate_commissions(affiliate_id, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_link
    ON affiliate_commissions(link_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_product
    ON affiliate_commissions(product_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_order
    ON affiliate_commissions(order_id);
-- One commission per (conversion, order item): idempotent pipeline.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_commissions_conversion_item
    ON affiliate_commissions(conversion_id, order_item_id)
    WHERE conversion_id IS NOT NULL AND order_item_id IS NOT NULL;

-- Append-only money ledger for commissions.
CREATE TABLE IF NOT EXISTS affiliate_commission_ledger (
    id TEXT PRIMARY KEY,
    commission_id TEXT REFERENCES affiliate_commissions(id) ON DELETE SET NULL,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN
        ('earn', 'approve', 'reject', 'reverse', 'payout')),
    amount_taka INTEGER NOT NULL,
    ref TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_ledger_affiliate_time
    ON affiliate_commission_ledger(affiliate_id, created_at);
-- earn/approve/reject/reverse happen at most once per commission.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_ledger_once
    ON affiliate_commission_ledger(commission_id, kind)
    WHERE commission_id IS NOT NULL AND kind != 'payout';

-- Payout record mirroring each withdrawal request (no rail; admin
-- records manual payout by moving status to 'paid').
CREATE TABLE IF NOT EXISTS affiliate_payouts (
    id TEXT PRIMARY KEY,
    withdrawal_id TEXT NOT NULL UNIQUE
        REFERENCES affiliate_withdrawals(id) ON DELETE CASCADE,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    amount_taka INTEGER NOT NULL CHECK (amount_taka > 0),
    method_label TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'paid', 'rejected')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_affiliate_payouts_affiliate_time
    ON affiliate_payouts(affiliate_id, created_at);
-- Backfill mirrors for any 031-era withdrawal requests.
INSERT OR IGNORE INTO affiliate_payouts
    (id, withdrawal_id, affiliate_id, amount_taka, method_label,
     status, created_at, processed_at)
SELECT lower(hex(randomblob(16))), id, affiliate_id, amount_taka,
       method_label, status, created_at, processed_at
FROM affiliate_withdrawals;

-- Fraud / admin audit trail.
CREATE TABLE IF NOT EXISTS affiliate_audit_logs (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    affiliate_id TEXT REFERENCES affiliates(id) ON DELETE SET NULL,
    action TEXT NOT NULL,
    entity TEXT,
    entity_id TEXT,
    detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_audit_time
    ON affiliate_audit_logs(created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_audit_affiliate
    ON affiliate_audit_logs(affiliate_id, created_at);
