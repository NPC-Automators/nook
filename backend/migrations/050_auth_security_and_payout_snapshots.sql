-- 050 auth security + payout snapshots (2026-12-16, P1 second wave):
-- formalises the wave-1 auth schema that backend/src/auth.rs
-- ensure_auth_security_schema_conn() creates at runtime, so a fresh
-- deploy has the tables from migrations alone. The DDL below is
-- byte-for-byte the runtime DDL (same columns, defaults, CHECKs and
-- index); CREATE ... IF NOT EXISTS keeps this a no-op on a live DB
-- where the runtime helper already created them.
--
-- * user_email_verification: per-user email-ownership state
--   (verified_at NULL = unverified; no row = grandfathered only for
--   pre-cutoff accounts, see auth.rs).
-- * email_verification_tokens: single-use verify/claim tokens,
--   Argon2id-hashed at rest, 24h expiry.
-- * admin_access_overrides: granted/revoked admin eligibility per
--   email; revoked always wins over the env allowlist.
--
-- Payout snapshots + partner-token expiry (SQLite has no
-- ADD COLUMN IF NOT EXISTS; migrations run once, tracked in
-- _sqlx_migrations, so plain ADD COLUMN is safe — same pattern as
-- 004/049):
-- * seller_withdrawals.payout_account: destination account snapshot
--   at request time, so a later payout-destination change can never
--   redirect (or rewrite the record of) an earlier request. The
--   existing `method` column snapshots the method the same way.
-- * affiliate_withdrawals.payout_account: same snapshot for
--   affiliate requests; the existing `method_label` is only a
--   masked display label, not the destination account.
-- * affiliate_api_tokens.expires_at: partner API tokens (041) had
--   no expiry at all; NULL = no expiry set (existing tokens keep
--   working until a handler stamps one).
CREATE TABLE IF NOT EXISTS user_email_verification (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    email TEXT NOT NULL,
    verified_at TEXT,
    method TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE TABLE IF NOT EXISTS email_verification_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    purpose TEXT NOT NULL DEFAULT 'verify'
        CHECK (purpose IN ('verify', 'claim')),
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_email_verification_tokens_user
    ON email_verification_tokens(user_id);
CREATE TABLE IF NOT EXISTS admin_access_overrides (
    email TEXT PRIMARY KEY,
    state TEXT NOT NULL CHECK (state IN ('granted', 'revoked')),
    actor_user_id TEXT,
    reason TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE seller_withdrawals ADD COLUMN payout_account TEXT;
ALTER TABLE affiliate_withdrawals ADD COLUMN payout_account TEXT;
ALTER TABLE affiliate_api_tokens ADD COLUMN expires_at TEXT;
