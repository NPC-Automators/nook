-- 041_affiliate_growth (2026-12-12): additive affiliate growth options.
-- CEO rules: keep everything, remove nothing, self-referral stays,
-- no external company. Per-product commission is NOT decided yet:
-- demo rates below are DEMO ONLY, labeled demo in API and UI, never
-- used to create real commission money. CEO/Mahin replace them with
-- real decisions later. Referral commission and campaign bonus
-- amounts are configurable and NULL/unset until decided.

CREATE TABLE IF NOT EXISTS affiliate_demo_commission_rates (
    category_key TEXT PRIMARY KEY,
    rate_percent REAL NOT NULL CHECK (rate_percent >= 0 AND rate_percent <= 100),
    is_demo INTEGER NOT NULL DEFAULT 1 CHECK (is_demo = 1),
    label_en TEXT NOT NULL DEFAULT 'Demo commission - not decided yet',
    label_bn TEXT NOT NULL DEFAULT 'ডেমো কমিশন - আসল হার এখনো ঠিক হয়নি',
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO affiliate_demo_commission_rates (category_key, rate_percent) VALUES
    ('default', 5), ('electronics', 3), ('fashion', 8),
    ('beauty', 10), ('home', 6), ('grocery', 2), ('health', 7);

ALTER TABLE affiliates ADD COLUMN referral_code TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliates_referral_code
    ON affiliates(referral_code) WHERE referral_code IS NOT NULL;
ALTER TABLE affiliates ADD COLUMN referred_by_affiliate_id TEXT REFERENCES affiliates(id);

CREATE TABLE IF NOT EXISTS affiliate_referrals (
    id TEXT PRIMARY KEY,
    referrer_affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    referred_affiliate_id TEXT NOT NULL UNIQUE REFERENCES affiliates(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined','active','inactive')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_referrals_referrer
    ON affiliate_referrals(referrer_affiliate_id, created_at);

CREATE TABLE IF NOT EXISTS affiliate_campaigns (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    bonus_percent REAL CHECK (bonus_percent IS NULL OR (bonus_percent >= 0 AND bonus_percent <= 100)),
    starts_at TEXT,
    ends_at TEXT,
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','ended')),
    created_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS affiliate_api_tokens (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT 'partner-api',
    token_hash TEXT NOT NULL UNIQUE,
    last_used_at TEXT,
    revoked_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_affiliate_api_tokens_affiliate
    ON affiliate_api_tokens(affiliate_id, created_at);

ALTER TABLE affiliate_settings ADD COLUMN referral_commission_percent REAL
    CHECK (referral_commission_percent IS NULL
        OR (referral_commission_percent >= 0 AND referral_commission_percent <= 100));
