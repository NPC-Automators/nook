-- 019_order_coupons: per-order coupon application (Loop 5, P1).
--
-- A multi-store checkout splits one cart into one order per store, and
-- a sitewide coupon's discount is split across those orders
-- (orders.rs step 5, `store_discount`). Single-use is enforced by
-- exactly ONE `coupons_redemptions` row per (user, coupon) (Loop 4 P0,
-- step 7), which sits on the FIRST discounted store-order — so the
-- 2nd+ store-order's invoice had `discounts: []` while its
-- `discount_total` already reflected its share: the buyer saw
-- "Discounts —" with a total that already included an unexplained
-- discount. `order_coupons` records the per-order share for EVERY
-- order (one row per (order, coupon) with amount > 0), and the
-- invoice builder reads it; the redemption row is untouched, so
-- single-use enforcement (build_breakdown_in_tx check + the 005
-- UNIQUE(user_id, coupon_id) backstop) is unchanged.
CREATE TABLE IF NOT EXISTS order_coupons (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    coupon_id TEXT NOT NULL REFERENCES product_coupons(id),
    code TEXT NOT NULL,
    amount INTEGER NOT NULL CHECK (amount > 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_order_coupons_order ON order_coupons(order_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_order_coupons_order_coupon
    ON order_coupons(order_id, coupon_id);
