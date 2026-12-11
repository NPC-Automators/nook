-- 038: admin login email OTP second factor (2026-12-11, owner order).
--
-- When the allowlisted admin Google account signs in and OTP is
-- configured (ADMIN_OTP_EMAIL + SMTP_* in .live-env), a 6-digit code
-- is emailed to the FIXED ADMIN_OTP_EMAIL inbox only. Only the
-- Argon2id hash of the code is stored here — never the code itself.
-- One live row per user: issuing a new code consumes/invalidates
-- every previous unconsumed row for that user (enforced in
-- routes::auth, this table just holds the state).
-- Times are unix seconds so expiry/cooldown math needs no parsing.

CREATE TABLE admin_login_otps (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX idx_admin_login_otps_user
    ON admin_login_otps(user_id, created_at DESC);
