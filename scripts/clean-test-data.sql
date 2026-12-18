-- Nook Market — delete ALL test data, keep the taxonomy.
-- Removes every row created by smoke-test accounts (email LIKE
-- 'smoke-%@nook.test') and their stores/products/orders, in dependency
-- order. Leaves categories (302) and migrations untouched.
-- Usage (ISOLATED COPY ONLY — never the live DB):
--   cp <db-copy> /tmp/nook-clean-test.db
--   sqlite3 /tmp/nook-clean-test.db < scripts/clean-test-data.sql
-- Scan 2026-12-18 (Ops): the old usage line pointed straight at
-- backend/nook.db; this file DELETEs rows (incl. a full
-- order_number_counters reset), so it must never be run live.
-- Then delete any files under backend/uploads/ (test uploads only).
DELETE FROM dispute_messages WHERE dispute_id IN (SELECT id FROM disputes WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test'));
DELETE FROM disputes WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM order_status_history WHERE order_id IN (SELECT id FROM orders WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test'));
DELETE FROM order_items WHERE order_id IN (SELECT id FROM orders WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test'));
DELETE FROM orders WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM carts WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM wishlists WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM reviews WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM review_helpful WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM addresses WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM payment_methods WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM coins_ledger WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM coupons_redemptions WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
-- Orphan sweep: redemptions left behind by earlier smoke runs whose
-- user/coupon/order rows are already gone (e.g. W7's run).
DELETE FROM coupons_redemptions WHERE user_id NOT IN (SELECT id FROM users) OR coupon_id NOT IN (SELECT id FROM product_coupons);
-- Reset the daily order-number counter so the first real order is -0001.
DELETE FROM order_number_counters;
DELETE FROM idempotency_keys WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM notifications WHERE user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM seller_withdrawals WHERE store_id IN (SELECT id FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%');
DELETE FROM product_coupons WHERE product_id IN (SELECT id FROM products WHERE store_id IN (SELECT id FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%'));
DELETE FROM product_images WHERE product_id IN (SELECT id FROM products WHERE store_id IN (SELECT id FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%'));
DELETE FROM product_variants WHERE product_id IN (SELECT id FROM products WHERE store_id IN (SELECT id FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%'));
DELETE FROM product_attributes WHERE product_id IN (SELECT id FROM products WHERE store_id IN (SELECT id FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%'));
DELETE FROM products WHERE store_id IN (SELECT id FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%');
DELETE FROM seller_drafts WHERE email LIKE 'smoke-%@nook.test' OR user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test');
DELETE FROM stores WHERE owner_user_id IN (SELECT id FROM users WHERE email LIKE 'smoke-%@nook.test') OR slug LIKE 'smoke-store-%';
DELETE FROM users WHERE email LIKE 'smoke-%@nook.test';
