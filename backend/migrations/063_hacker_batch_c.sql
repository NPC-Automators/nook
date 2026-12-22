-- 063_hacker_batch_c (2026-12-22): hacker-test batch C fixes.
--
-- 1. Demo / not-for-sale products get an authoritative server-side
--    flag. Until now "demo" was a frontend-only name check, so a
--    direct API cart/checkout could buy "[DEMO] ... Not for Sale"
--    listings. Backfill by the exact markers the frontend used
--    (name "[DEMO..."/"...Not for Sale", demo store slug/name,
--    demo product ids). No demo row is deleted or unpublished:
--    they stay visible, they just cannot be carted/checked out.
ALTER TABLE products ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0;
UPDATE products SET is_demo = 1
WHERE is_demo = 0 AND (
    id LIKE 'demo-%'
    OR name LIKE '[DEMO%'
    OR lower(name) LIKE '%not for sale%'
    OR store_id IN (
        SELECT id FROM stores
        WHERE slug = 'demo-store'
           OR slug LIKE 'demo-%'
           OR lower(name) LIKE '%demo store%'
    )
);
CREATE INDEX idx_products_is_demo ON products(is_demo);

-- 2. Hero-ad beacon per-IP cap + pruning: store only a salted-style
--    hash of the client IP (never the raw IP) so record_event can
--    cap counted events per IP per window and prune old dedupe rows.
ALTER TABLE hero_ad_events ADD COLUMN ip_hash TEXT;
CREATE INDEX idx_hero_ad_events_ip_created
    ON hero_ad_events(ip_hash, created_at);
CREATE INDEX idx_hero_ad_events_created
    ON hero_ad_events(created_at);

-- 3. Wishlist sharing is opt-in: a share exists only while the
--    owner has minted a token. Only the SHA-256 hash is stored;
--    the raw token is shown to the owner once at mint/rotate time.
--    Deleting the row revokes the link. The old public
--    /wishlist/shared/<user_id> enumeration path is gone.
CREATE TABLE IF NOT EXISTS wishlist_shares (
    user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
