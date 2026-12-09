-- 031_affiliate_center: Affiliate Center links, click events,
-- commissions and withdrawal requests.
--
-- Honesty rules for this slice:
-- * No commission rate is invented here or anywhere else:
--   `affiliates.commission_rate` (010) stays NULL until a campaign
--   sets it, and NO code path in this slice creates commission rows.
--   `affiliate_commissions` exists so the Earnings/Dashboard APIs can
--   report real rows once an order-attribution pipeline (with a real
--   rate decision) starts writing them; until then it is empty and
--   every earnings figure honestly reads 0.
-- * There is no payout rail (no bKash/Nagad/bank gateway, no ledger).
--   `affiliate_withdrawals` records a REQUEST only: rows start
--   'pending' and nothing in this slice moves them to 'paid' or
--   claims money was sent. The payments API reports
--   `payouts_live: false` and `min_withdrawal_taka: NULL` (no
--   threshold has been decided — none is invented).
-- * Clicks are real rows in `affiliate_click_events`, written only
--   by the public track endpoint for an ACTIVE link; the denormalised
--   `affiliate_links.clicks` / `affiliates.clicks` counters are
--   incremented in the same transaction so they cannot drift from
--   the event log. No IP address or user-agent is stored.
-- * Money is INTEGER taka, matching the rest of the schema.

-- One shareable tracking link per row. `code` is the public short
-- code (NK-AF-XXXXXX); the shareable path is
-- /api/v1/affiliate/track/<code>. `product_id` NULL = a general
-- (home) link. Deleting a product keeps the link (SET NULL) — it
-- then redirects home instead of 404ing a shared URL. Orders and
-- commission per link are NOT stored as counters; the API computes
-- them from `affiliate_commissions` so they can never go stale.
CREATE TABLE IF NOT EXISTS affiliate_links (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    code TEXT NOT NULL UNIQUE,
    label TEXT,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),
    clicks INTEGER NOT NULL DEFAULT 0 CHECK (clicks >= 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_links_affiliate
    ON affiliate_links(affiliate_id, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_links_product
    ON affiliate_links(product_id);

-- Append-only click log: the source of truth for dashboard series
-- and per-product click counts. `product_id` is snapshotted from the
-- link at click time (SET NULL if the product is later deleted).
CREATE TABLE IF NOT EXISTS affiliate_click_events (
    id TEXT PRIMARY KEY,
    link_id TEXT NOT NULL REFERENCES affiliate_links(id) ON DELETE CASCADE,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_affiliate_time
    ON affiliate_click_events(affiliate_id, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_link_time
    ON affiliate_click_events(link_id, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_product
    ON affiliate_click_events(product_id);

-- Commission ledger rows (written by a FUTURE attribution pipeline;
-- nothing writes here yet). `order_id` / `link_id` / `product_id`
-- are nullable so a row survives deletion of what it references;
-- `order_ref` / `product_name` are display snapshots for the same
-- reason. Status lifecycle: pending -> approved | rejected.
-- "Total earnings" in the API = pending + approved (rejected rows
-- never earned anything and are reported separately).
CREATE TABLE IF NOT EXISTS affiliate_commissions (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    link_id TEXT REFERENCES affiliate_links(id) ON DELETE SET NULL,
    order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    order_ref TEXT,
    product_name TEXT,
    amount_taka INTEGER NOT NULL CHECK (amount_taka >= 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_affiliate_status
    ON affiliate_commissions(affiliate_id, status);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_affiliate_time
    ON affiliate_commissions(affiliate_id, created_at);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_link
    ON affiliate_commissions(link_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_product
    ON affiliate_commissions(product_id);

-- Withdrawal REQUESTS only — no payout rail exists, so a row stays
-- 'pending' until a future manual/admin process (with a real rail)
-- moves it. `method_label` snapshots the masked label at request
-- time so history survives the payment method being deleted.
-- Available balance = approved commissions minus withdrawals in
-- ('pending', 'approved', 'paid'); a 'rejected' request frees its
-- amount again.
CREATE TABLE IF NOT EXISTS affiliate_withdrawals (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    payment_method_id TEXT REFERENCES payment_methods(id) ON DELETE SET NULL,
    method_label TEXT,
    amount_taka INTEGER NOT NULL CHECK (amount_taka > 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'paid', 'rejected')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    processed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_affiliate_withdrawals_affiliate_time
    ON affiliate_withdrawals(affiliate_id, created_at);
-- Duplicate-pending guard at the DB level (the handler also checks
-- first for a clean 409): at most one open request per affiliate,
-- so two concurrent requests cannot both reserve the balance.
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_withdrawals_one_pending
    ON affiliate_withdrawals(affiliate_id) WHERE status = 'pending';
