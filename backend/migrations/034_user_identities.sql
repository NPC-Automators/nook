-- 034: social-account identities + profile completeness (2026-12-10).
--
-- Account-creation audit: Google/Facebook login previously matched
-- accounts by email only and stored no record of WHICH provider
-- account signed in, no avatar, and users had no updated_at. This
-- migration is backward compatible: existing rows keep working,
-- avatar_url starts NULL, updated_at is backfilled from created_at.
--
-- user_identities is the logical home for social sign-in:
--   * UNIQUE(provider, provider_user_id) — one provider account can
--     only ever map to one Nook account (no duplicates, ever).
--   * UNIQUE(user_id, provider) — one Nook account links at most one
--     Google and one Facebook identity.
--   * ON DELETE CASCADE — deleting the user removes its identities.

ALTER TABLE users ADD COLUMN avatar_url TEXT;
ALTER TABLE users ADD COLUMN updated_at TEXT;
UPDATE users SET updated_at = created_at WHERE updated_at IS NULL;

CREATE TABLE user_identities (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    provider TEXT NOT NULL CHECK (provider IN ('google', 'facebook')),
    provider_user_id TEXT NOT NULL,
    email TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (provider, provider_user_id),
    UNIQUE (user_id, provider)
);
CREATE INDEX idx_user_identities_user_id ON user_identities(user_id);

-- Keep updated_at honest on every users UPDATE (profile edits,
-- password change / token_version bump, role change, avatar set).
-- The WHEN guard prevents the trigger's own UPDATE from looping
-- (recursive_triggers is also off by default in SQLite).
CREATE TRIGGER users_set_updated_at
AFTER UPDATE ON users
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
    UPDATE users SET updated_at = datetime('now') WHERE id = NEW.id;
END;

-- New rows inserted without updated_at get created_at mirrored.
CREATE TRIGGER users_set_updated_at_on_insert
AFTER INSERT ON users
WHEN NEW.updated_at IS NULL
BEGIN
    UPDATE users SET updated_at = NEW.created_at WHERE id = NEW.id;
END;
