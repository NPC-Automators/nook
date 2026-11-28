-- 007_b3_coupons_coins: server-side 1+1+1 coupon stacking (PK-E C-17),
-- coins -> coupon exchange, and coin expiry.
--
-- * `product_coupons.is_select` marks a coupon as a Select /
--   category-scoped coupon. The stacking bucket of a coupon is derived
--   from (scope, is_select): sitewide + not Select = platform, store +
--   not Select = store, Select flag OR product scope = Select. No
--   existing coupon carries the flag (all rows default to 0) — there
--   are no Select coupons in the data yet, only the type.
-- * `coins_ledger.expires_at` (NULL = non-expiring, grandfathered):
--   new grants expire 12 months after they are earned (see
--   BACKEND.md "Coin expiry policy"). Spend/refund rows are NULL.
-- * `coin_exchanges` records every coins -> coupon exchange.
-- * `user_coupons` binds an exchanged coupon to exactly one user:
--   UNIQUE(coupon_id) so an exchanged coupon can never be redeemed
--   by anyone else; checkout/validate enforce the binding.
--   NOTE: this is NOT slice B4's `coupon_wallet` (migration 010) —
--   that table records coupons a user COLLECTED, and any user may
--   collect any active code there; collection grants no redemption
--   right, so it cannot serve as the ownership binding.

ALTER TABLE product_coupons
    ADD COLUMN is_select INTEGER NOT NULL DEFAULT 0 CHECK (is_select IN (0, 1));

ALTER TABLE coins_ledger ADD COLUMN expires_at TEXT;

CREATE TABLE IF NOT EXISTS coin_exchanges (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    coupon_id TEXT NOT NULL REFERENCES product_coupons(id) ON DELETE CASCADE,
    coins_spent INTEGER NOT NULL CHECK (coins_spent > 0),
    coupon_value INTEGER NOT NULL CHECK (coupon_value > 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_coin_exchanges_user ON coin_exchanges(user_id);

CREATE TABLE IF NOT EXISTS user_coupons (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    coupon_id TEXT NOT NULL REFERENCES product_coupons(id) ON DELETE CASCADE,
    issued_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, coupon_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_user_coupons_coupon_unique
    ON user_coupons(coupon_id);

CREATE INDEX IF NOT EXISTS idx_coins_ledger_expires
    ON coins_ledger(user_id, expires_at);
