-- 057 business/notifications (2026-12-18 scan fix).
--
-- 1. Brand registry gains a verified flag + owner store so a
--    registered brand can be tied to the one store allowed to claim
--    it (guard_brand_claim in routes/slice_b4.rs). Existing rows
--    default unverified / no owner: the guard then requires the
--    claiming store to have declared brand authorisation.
-- 2. Store rating backfill: stores.rating was never recomputed.
--    Where live (non-hidden) reviews exist it now equals their
--    average; stores with no reviews keep their stored figure.
-- 3. Index for the notification retention purge
--    (POST /api/v1/admin/notifications/purge).

ALTER TABLE brands ADD COLUMN verified INTEGER NOT NULL DEFAULT 0;
ALTER TABLE brands ADD COLUMN owner_store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_brands_name_lower ON brands(LOWER(name));

UPDATE stores
SET rating = (
    SELECT AVG(r.rating) FROM reviews r
    JOIN products p ON p.id = r.product_id
    WHERE p.store_id = stores.id AND r.hidden = 0
)
WHERE EXISTS (
    SELECT 1 FROM reviews r
    JOIN products p ON p.id = r.product_id
    WHERE p.store_id = stores.id AND r.hidden = 0
);

CREATE INDEX IF NOT EXISTS idx_notifications_read_created
    ON notifications(read, created_at);
