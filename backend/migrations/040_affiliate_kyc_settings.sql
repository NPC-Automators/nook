-- 040_affiliate_kyc_settings (2026-12-12): affiliate-only additive fixes.
-- No external company involved: KYC is stored for manual admin review
-- (no external KYC provider), and minimum withdrawal stays NULL until
-- CEO/Mahin decide a number (configurable, never invented here).

CREATE TABLE IF NOT EXISTS affiliate_kyc (
    affiliate_id TEXT PRIMARY KEY REFERENCES affiliates(id),
    full_name TEXT NOT NULL,
    nid_number TEXT NOT NULL,
    phone TEXT NOT NULL,
    payment_kind TEXT NOT NULL,
    payment_account TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected')),
    review_note TEXT,
    submitted_at TEXT NOT NULL DEFAULT (datetime('now')),
    reviewed_at TEXT,
    reviewed_by TEXT
);

ALTER TABLE affiliate_settings ADD COLUMN min_withdrawal_taka INTEGER;
