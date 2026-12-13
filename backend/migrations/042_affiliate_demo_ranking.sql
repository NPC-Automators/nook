-- 042_affiliate_demo_ranking (2026-12-13): CEO direction.
-- Decision items stay DEMO until CEO/Mahin decide: demo minimum
-- withdrawal and demo payout method are display/settings examples,
-- clearly labeled demo, never used to move real money. External
-- company connections (payout gateway, bKash, Nagad, bank, SMS)
-- exist as demo option records only: status stays
-- 'not_connected_demo', no real integration, no fake success.
-- Real keys are added later by CEO/Mahin through a secure process;
-- only non-secret config (merchant/sender id, note) is stored here.

ALTER TABLE affiliate_settings ADD COLUMN demo_min_withdrawal_taka INTEGER
    NOT NULL DEFAULT 500 CHECK (demo_min_withdrawal_taka > 0);
ALTER TABLE affiliate_settings ADD COLUMN demo_payout_method TEXT
    NOT NULL DEFAULT 'bkash'
    CHECK (demo_payout_method IN ('bkash', 'nagad', 'bank'));

CREATE TABLE IF NOT EXISTS affiliate_demo_connections (
    provider_key TEXT PRIMARY KEY
        CHECK (provider_key IN ('payout_gateway', 'bkash', 'nagad', 'bank', 'sms')),
    display_name_en TEXT NOT NULL,
    display_name_bn TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'not_connected_demo'
        CHECK (status = 'not_connected_demo'),
    is_demo INTEGER NOT NULL DEFAULT 1 CHECK (is_demo = 1),
    merchant_id TEXT,
    sender_id TEXT,
    note TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT OR IGNORE INTO affiliate_demo_connections
    (provider_key, display_name_en, display_name_bn) VALUES
    ('payout_gateway', 'Payout gateway (Demo)', 'পেমেন্ট গেটওয়ে (ডেমো)'),
    ('bkash', 'bKash payout (Demo)', 'bKash পেমেন্ট (ডেমো)'),
    ('nagad', 'Nagad payout (Demo)', 'Nagad পেমেন্ট (ডেমো)'),
    ('bank', 'Bank transfer (Demo)', 'ব্যাংক ট্রান্সফার (ডেমো)'),
    ('sms', 'SMS notification (Demo)', 'SMS বিজ্ঞপ্তি (ডেমো)');
