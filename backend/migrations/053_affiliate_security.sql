-- 053_affiliate_security (2026-12-18): affiliate P1 fix batch.
-- Additive only; no live data rewritten.
--
-- * affiliate_clicks.fingerprint_hash: server-side IP+UA hash so
--   visitor-cookie rotation cannot mint fresh unique visitors or
--   bypass the duplicate/velocity click-fraud caps. Hash only.
-- * affiliate_api_tokens.scope: partner tokens are read_only by
--   default (existing tokens downgrade to read_only — they could
--   previously create links with no scope at all, P1 #10);
--   read_write must be minted explicitly.
-- * affiliate_commissions.referral_for_affiliate_id: marks a
--   referral-commission row and the affiliate whose earning it
--   came from, so it matures/reverses with that order. Referral
--   percent itself stays NULL (decision-owed) until an admin
--   sets affiliate_settings.referral_commission_percent.
-- * KYC identity uniqueness is enforced in code (submit + admin
--   approve, inside write transactions), NOT by a unique index:
--   legacy duplicate rows must not fail this migration / boot.

ALTER TABLE affiliate_clicks ADD COLUMN fingerprint_hash TEXT;
CREATE INDEX IF NOT EXISTS idx_affiliate_clicks_fingerprint
    ON affiliate_clicks(fingerprint_hash, link_id, created_at);

ALTER TABLE affiliate_api_tokens ADD COLUMN scope TEXT NOT NULL
    DEFAULT 'read_only' CHECK (scope IN ('read_only', 'read_write'));

ALTER TABLE affiliate_commissions
    ADD COLUMN referral_for_affiliate_id TEXT REFERENCES affiliates(id);
CREATE INDEX IF NOT EXISTS idx_affiliate_commissions_referral_for
    ON affiliate_commissions(referral_for_affiliate_id, status);

CREATE INDEX IF NOT EXISTS idx_affiliate_kyc_nid
    ON affiliate_kyc(nid_number, status);
CREATE INDEX IF NOT EXISTS idx_affiliate_kyc_payout
    ON affiliate_kyc(payment_kind, payment_account, status);
