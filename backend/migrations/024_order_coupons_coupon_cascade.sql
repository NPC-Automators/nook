-- 024_order_coupons_coupon_cascade: ON DELETE CASCADE for
-- `order_coupons.coupon_id` (Loop 13 P1).
--
-- A seller whose store coupon was redeemed on a buyer's order could
-- not delete their account: `delete_account` (routes/auth.rs) deletes
-- the store's `product_coupons` rows, but `order_coupons.coupon_id`
-- (migration 019) was the one coupon-referencing FK with NO ACTION —
-- the buyer's kept (cancelled, detached) order still held its
-- `order_coupons` row, so the coupon DELETE failed with SQLite FK
-- error 787 and the whole account deletion 500d. (`coupons_redemptions`
-- was NOT the culprit: its `coupon_id` already has ON DELETE CASCADE
-- since migration 002.)
--
-- SQLite has no ALTER for FK actions, so the table is rebuilt (12-step
-- rename, same pattern as 016/018): same columns, same indexes, only
-- `coupon_id` gains ON DELETE CASCADE. Existing rows are copied
-- verbatim — no amounts, codes or order links change.
--
-- This matches the codebase's own precedent: every other table that
-- references a coupon (`coupons_redemptions.coupon_id` in 002,
-- `user_coupons.coupon_id`) is already ON DELETE CASCADE. Deleting a
-- coupon now also drops its `order_coupons` rows, exactly as it
-- already dropped its redemption rows — the buyer's order keeps its
-- `discount_total`, but its invoice `discounts` list loses that line,
-- the same trade-off the redemptions cascade already accepts. Note
-- `delete_coupon` (routes/seller.rs) only hard-deletes a coupon with
-- zero redemptions, so in practice this cascade fires from
-- `delete_account`, where the affected orders are all cancelled.
CREATE TABLE order_coupons_new (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    coupon_id TEXT NOT NULL REFERENCES product_coupons(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO order_coupons_new
    (id, order_id, coupon_id, code, amount, created_at)
    SELECT id, order_id, coupon_id, code, amount, created_at
    FROM order_coupons;
DROP TABLE order_coupons;
ALTER TABLE order_coupons_new RENAME TO order_coupons;
CREATE INDEX IF NOT EXISTS idx_order_coupons_order ON order_coupons(order_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_coupons_order_coupon
    ON order_coupons(order_id, coupon_id);
