-- 009_slice_b1: auth slice B1 — address fields, password-reset tokens,
-- notification preferences.
--
-- * Addresses gain the AliExpress live-form fields: country/region,
--   state/province, postal_code (ZIP) and the optional address_line_2
--   (apt/suite/unit). Nullable in the DB so pre-existing rows stay valid;
--   the API requires country/state/postal_code on every NEW address
--   (and on PATCH, via the merged-address validation).
-- * password_reset_tokens stores ONLY an Argon2id hash of the token —
--   never the raw token. One active token per user (old unused tokens
--   are replaced on a new request); single-use (used_at) with a 1-hour
--   expiry enforced at confirm time.
-- * notification_preferences persists the server-side toggles for
--   order updates / promotions / messages (defaults all on).

ALTER TABLE addresses ADD COLUMN country TEXT;
ALTER TABLE addresses ADD COLUMN state TEXT;
ALTER TABLE addresses ADD COLUMN postal_code TEXT;
ALTER TABLE addresses ADD COLUMN address_line_2 TEXT;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user
    ON password_reset_tokens(user_id);

CREATE TABLE IF NOT EXISTS notification_preferences (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    order_updates INTEGER NOT NULL DEFAULT 1,
    promotions INTEGER NOT NULL DEFAULT 1,
    messages INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
