-- 060 seller email OTP step-up (2026-12-20, owner approved; email only, no SMS cost)
CREATE TABLE IF NOT EXISTS seller_login_otps (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    failed_attempts INTEGER NOT NULL DEFAULT 0,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_seller_login_otps_user
    ON seller_login_otps(user_id, created_at DESC);
