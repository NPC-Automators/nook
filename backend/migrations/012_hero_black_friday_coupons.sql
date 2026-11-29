-- 012_hero_black_friday_coupons: the sale-hero codes NOOKBF500 /
-- NOOKBF370 (public/market-assets/market.js HERO_COUPONS) were
-- advertised but did not exist in the backend, so validate returned
-- "coupon not found" and checkout could never apply them. Create
-- them as real platform (sitewide) flat coupons with the advertised
-- amounts and minimums.
--
-- Expiry is the hero "Sale Ends" copy: Dec 4, 2026, 13:59 (GMT+6).
-- `expires_at` is stored naive and parsed as UTC (see
-- `pricing::parse_expires_at`), so 13:59 GMT+6 is stored as
-- 07:59 UTC: '2026-12-04 07:59:00'.
--
-- INSERT OR IGNORE: a code created by hand under the same id/code
-- must not fail the migration.

INSERT OR IGNORE INTO product_coupons
    (id, product_id, store_id, code, kind, percent, off, min_spend, scope, max_discount, expires_at, active)
VALUES
    ('coupon-nookbf500', NULL, NULL, 'NOOKBF500', 'flat', 0, 500, 3100, 'sitewide', NULL, '2026-12-04 07:59:00', 1),
    ('coupon-nookbf370', NULL, NULL, 'NOOKBF370', 'flat', 0, 370, 1850, 'sitewide', NULL, '2026-12-04 07:59:00', 1);
