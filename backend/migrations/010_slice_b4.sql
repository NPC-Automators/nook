-- 010_slice_b4: store profile fields, follows, coupon wallet, IPR
-- reports, affiliate pilot.
--
-- Slice B4 (2026-11-29). Version 010 is used (not 007) so parallel
-- slices landing 007-009 do not collide; gaps in migration numbers
-- are fine — sqlx applies files in filename order.
--
-- Honesty rules for this slice:
-- * `stores.tier` / `since` / `country` are NULL for every existing
--   store. No values are invented; a NULL tier means "no tier/badge".
-- * The `reviews` table carries NO per-dimension (DSR) scores, so no
--   DSR column is added here — the API reports those dimensions as
--   "not rated" instead of inventing numbers.
-- * Affiliate `commission_rate` is NULL until a campaign sets it;
--   clicks/orders/commissions counters start at 0 and only move on
--   real tracked traffic (no click-tracking endpoint exists yet).

-- Store profile fields (PK-G2 blocked list).
ALTER TABLE stores ADD COLUMN tier TEXT;
ALTER TABLE stores ADD COLUMN since INTEGER;
ALTER TABLE stores ADD COLUMN country TEXT;

-- Per-user store follows (private; one row per user+store).
CREATE TABLE IF NOT EXISTS store_follows (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, store_id)
);
CREATE INDEX IF NOT EXISTS idx_store_follows_store ON store_follows(store_id);
CREATE INDEX IF NOT EXISTS idx_store_follows_user ON store_follows(user_id);

-- Coupon wallet: coupons a user has collected (distinct from
-- `coupons_redemptions`, which checkout writes when a coupon is USED).
-- A collected coupon is not a redemption; single-use is still enforced
-- at checkout via the (user_id, coupon_id) unique index there.
CREATE TABLE IF NOT EXISTS coupon_wallet (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    coupon_id TEXT NOT NULL REFERENCES product_coupons(id) ON DELETE CASCADE,
    collected_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, coupon_id)
);
CREATE INDEX IF NOT EXISTS idx_coupon_wallet_user ON coupon_wallet(user_id);

-- IPR infringement reports. Evidence is URLs only — no file upload in
-- this endpoint. `ref` is the public reference (NK-IPR-XXXXXXXX);
-- `status` starts at 'received'. Only the reporter (or an admin) may
-- read a report; lookups by a non-owner return 404, never 403, so a
-- reference number cannot be used as an existence oracle.
CREATE TABLE IF NOT EXISTS ipr_reports (
    id TEXT PRIMARY KEY,
    ref TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    right_type TEXT NOT NULL CHECK (right_type IN ('trademark', 'copyright', 'patent')),
    holder_name TEXT NOT NULL,
    contact_email TEXT NOT NULL,
    listing TEXT NOT NULL,
    description TEXT NOT NULL,
    evidence_urls TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL DEFAULT 'received'
        CHECK (status IN ('received', 'under_review', 'action_taken', 'rejected', 'closed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_ipr_user ON ipr_reports(user_id);
CREATE INDEX IF NOT EXISTS idx_ipr_ref ON ipr_reports(ref);

-- Affiliate pilot (invite-only). One record per user. `status` is
-- 'pending' on signup; approval is MANUAL (no auto-approve, no
-- invite-code check) until a product decision adds an approval flow.
-- `commission_rate` is NULL until set per campaign — no % is invented.
-- `clicks` / `orders` / `commissions` are real counters, all 0 until
-- real tracked traffic exists; there is no click-tracking endpoint yet,
-- so nothing here can inflate them.
CREATE TABLE IF NOT EXISTS affiliates (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    email TEXT NOT NULL,
    channel TEXT NOT NULL,
    note TEXT,
    code TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'suspended')),
    commission_rate REAL,
    clicks INTEGER NOT NULL DEFAULT 0 CHECK (clicks >= 0),
    orders INTEGER NOT NULL DEFAULT 0 CHECK (orders >= 0),
    commissions INTEGER NOT NULL DEFAULT 0 CHECK (commissions >= 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliates_code ON affiliates(code);
