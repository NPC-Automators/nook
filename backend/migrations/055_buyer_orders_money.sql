-- 055 buyer/orders/money fix wave (full scan 2026-12-18).
--
-- * orders.sold_counted: `products.sold` used to rise at checkout
--   (unpaid placed orders farmed ranking). New orders start 0 and
--   sold is counted once, at buyer confirm-receipt / completion.
--   Every pre-existing non-cancelled order already had sold counted
--   at placement, so it is backfilled 1 — never counted twice, and
--   a later cancel/refund still decrements exactly what was added.
-- * Address snapshot: checkout only copied recipient/phone/line1/
--   city, dropping line2/state/postal/country from the saved
--   address. Snapshot columns keep the full delivery address on
--   the order even if the address book row later changes.
-- * orders.replacement_of_order_id: a dispute `replace` resolution
--   now creates a real replacement order linked to the original
--   instead of only restocking.
-- * order_items.restocked_qty / pending_restock_qty: restock
--   accounting. Cancel-before-shipment restocks immediately
--   (restocked_qty); a delivered-order refund/replace only records
--   pending_restock_qty until the seller confirms goods received,
--   so a refund without returned goods cannot inflate inventory,
--   and refund-then-cancel / replace-then-cancel can never restore
--   a unit twice (restocked + pending is capped at qty in code).
-- * disputes.return_state / goods_received_at /
--   replacement_order_id: clear return state for the buyer/seller
--   (awaiting_goods -> goods_received, or replacement_created).
-- * platform_settings.coupons_enabled = 0: owner decision
--   2026-12-03, platform coupons are OFF. Coin-exchange must not
--   mint an active coupon while OFF, and sitewide platform coupons
--   do not list/validate/redeem. Seller store/product coupons and
--   genuine AFF coupons are separate systems and unaffected.
--   Turning coupons back on is an explicit owner decision: set
--   this to '1'.

ALTER TABLE orders ADD COLUMN sold_counted INTEGER NOT NULL DEFAULT 0;
UPDATE orders SET sold_counted = 1 WHERE status <> 'cancelled';
CREATE INDEX IF NOT EXISTS idx_orders_sold_counted
    ON orders(status, sold_counted);

ALTER TABLE orders ADD COLUMN address_line_2 TEXT;
ALTER TABLE orders ADD COLUMN state TEXT;
ALTER TABLE orders ADD COLUMN postal_code TEXT;
ALTER TABLE orders ADD COLUMN country TEXT;
ALTER TABLE orders ADD COLUMN replacement_of_order_id TEXT
    REFERENCES orders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_orders_replacement_of
    ON orders(replacement_of_order_id);

ALTER TABLE order_items ADD COLUMN restocked_qty INTEGER NOT NULL DEFAULT 0;
ALTER TABLE order_items ADD COLUMN pending_restock_qty INTEGER NOT NULL DEFAULT 0;

ALTER TABLE disputes ADD COLUMN return_state TEXT;
ALTER TABLE disputes ADD COLUMN goods_received_at TEXT;
ALTER TABLE disputes ADD COLUMN replacement_order_id TEXT;

INSERT OR IGNORE INTO platform_settings (key, value) VALUES
    ('coupons_enabled', '0');
