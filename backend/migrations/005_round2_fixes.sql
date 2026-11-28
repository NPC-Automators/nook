-- 005_round2_fixes: schema support for round-2 scan fixes.
-- All statements are backwards compatible; runs cleanly on a fresh DB and
-- on the seeded DB (which has no redemptions / disputes / check-ins yet).
-- Written by the round-2 coordinator so all fix workers code against one
-- known schema. Do NOT edit after it has been applied anywhere; add 006.

-- B1-03: token version, bumped on password change; AuthUser extractor
-- rejects tokens whose ver != users.token_version.
ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0;

-- B1-07 / B4-14: case-insensitive email uniqueness (seed has no
-- case-variant duplicates, so this applies cleanly).
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower
    ON users(LOWER(email));

-- B3-01 / B5-01: coupon single-use backstop. Checkout must also check
-- before inserting (the index turns a race into a 400, not a 500).
CREATE UNIQUE INDEX IF NOT EXISTS idx_redemptions_user_coupon_unique
    ON coupons_redemptions(user_id, coupon_id);

-- B3-09: per-order, per-coupon amount for correct invoice breakdowns.
ALTER TABLE coupons_redemptions ADD COLUMN amount INTEGER;

-- B3-11: variant stock restore by id instead of best-effort by name.
ALTER TABLE order_items ADD COLUMN variant_id TEXT
    REFERENCES product_variants(id) ON DELETE SET NULL;

-- B3-14 / B5-04: one check-in per user per DHAKA day, enforced by the DB.
-- The check-in rule is date(at, '+6 hours') (Asia/Dhaka, UTC+6).
CREATE UNIQUE INDEX IF NOT EXISTS idx_coins_checkin_dhaka_day
    ON coins_ledger(user_id, date(at, '+6 hours'))
    WHERE reason = 'checkin';

-- B5-07: at most one open dispute per order.
CREATE UNIQUE INDEX IF NOT EXISTS idx_disputes_one_open
    ON disputes(order_id)
    WHERE status IN ('open', 'waiting_seller', 'escalated');

-- B5-08: dispute message thread (buyer + seller replies, timestamped),
-- replacing the single appended seller_reply string for new messages.
CREATE TABLE IF NOT EXISTS dispute_messages (
    id TEXT PRIMARY KEY,
    dispute_id TEXT NOT NULL REFERENCES disputes(id) ON DELETE CASCADE,
    author_role TEXT NOT NULL CHECK (author_role IN ('buyer', 'seller')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_dispute_messages_dispute
    ON dispute_messages(dispute_id);

-- B2-07: indexes for the columns the product list filters/sorts on.
CREATE INDEX IF NOT EXISTS idx_products_price ON products(price);
CREATE INDEX IF NOT EXISTS idx_products_rating ON products(rating);
CREATE INDEX IF NOT EXISTS idx_products_sold ON products(sold);
CREATE INDEX IF NOT EXISTS idx_products_brand ON products(brand);

-- B5-19: notifications can link to the thing they are about.
ALTER TABLE notifications ADD COLUMN order_id TEXT
    REFERENCES orders(id) ON DELETE SET NULL;
ALTER TABLE notifications ADD COLUMN target_url TEXT;

-- B2-14: per-user helpful votes (one vote per user per review).
CREATE TABLE IF NOT EXISTS review_helpful (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE CASCADE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, review_id)
);

-- B5-26: wishlist recency (list can order by most-recently-saved).
ALTER TABLE wishlists ADD COLUMN created_at TEXT NOT NULL DEFAULT (datetime('now'));
