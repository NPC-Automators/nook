-- 035: account types / portal roles (2026-12-10, owner clarification).
--
-- Model (one identity, many portal profiles):
--   users          = the single login identity (email unique,
--                    Argon2id password_hash, name/phone/avatar).
--                    users.role stays as the PRIMARY account type for
--                    JWT/back-compat: 'buyer' | 'seller' | 'admin'.
--   user_roles     = every portal the identity may use:
--                    'buyer' | 'seller' | 'affiliate' | 'admin'.
--                    Source of truth for "what account types is this
--                    person" — a buyer can later become seller and/or
--                    affiliate WITHOUT a second identity or losing
--                    anything.
--   stores         = seller profile (owner_user_id -> users).
--   affiliates     = affiliate profile (user_id -> users, UNIQUE).
--   user_identities= Google/Facebook sign-in identities (034).
--
-- Registration paths:
--   normal register / Google / Facebook -> buyer
--   Sell on Nook                        -> seller (+ store + KYC,
--                                          buyer capability retained)
--   affiliate signup                    -> affiliate profile added
--                                          to the signed-in identity
--
-- Triggers keep user_roles in sync at the DB level so NO creation
-- path (register, social, seller, affiliate, seed, admin tooling)
-- can ever create an account missing its role row.

CREATE TABLE user_roles (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('buyer', 'seller', 'affiliate', 'admin')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, role)
);
CREATE INDEX idx_user_roles_role ON user_roles(role);

-- Backfill from current reality.
INSERT OR IGNORE INTO user_roles (user_id, role)
    SELECT id, role FROM users;
-- Buying is a universal capability for non-admin accounts: sellers
-- and affiliates keep their buyer side.
INSERT OR IGNORE INTO user_roles (user_id, role)
    SELECT id, 'buyer' FROM users WHERE role <> 'admin';
INSERT OR IGNORE INTO user_roles (user_id, role)
    SELECT user_id, 'affiliate' FROM affiliates;
INSERT OR IGNORE INTO user_roles (user_id, role)
    SELECT owner_user_id, 'seller' FROM stores WHERE owner_user_id IS NOT NULL;

-- Every new identity gets its primary role (+ buyer, unless admin).
CREATE TRIGGER user_roles_on_user_insert
AFTER INSERT ON users
BEGIN
    INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (NEW.id, NEW.role);
    INSERT OR IGNORE INTO user_roles (user_id, role)
        SELECT NEW.id, 'buyer' WHERE NEW.role <> 'admin';
END;

-- Primary-role changes (e.g. buyer -> seller upgrade) grant the new
-- role; old roles are never revoked by an upgrade.
CREATE TRIGGER user_roles_on_role_change
AFTER UPDATE OF role ON users
WHEN NEW.role <> OLD.role
BEGIN
    INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (NEW.id, NEW.role);
END;

-- Portal profiles grant their portal role.
CREATE TRIGGER user_roles_on_affiliate_insert
AFTER INSERT ON affiliates
BEGIN
    INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (NEW.user_id, 'affiliate');
END;

CREATE TRIGGER user_roles_on_store_insert
AFTER INSERT ON stores
WHEN NEW.owner_user_id IS NOT NULL
BEGIN
    INSERT OR IGNORE INTO user_roles (user_id, role) VALUES (NEW.owner_user_id, 'seller');
END;
