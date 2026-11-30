-- 023_product_rating_backfill: recompute denormalized catalogue ratings (Loop 12 P2).
--
-- `products.rating` / `reviews_count` were 0 for every product even
-- though real reviews exist, because review create/edit never wrote
-- them (and the catalogue seed never writes them either). From now on
-- `recompute_product_rating` (routes/products.rs) keeps them in step
-- on every review create/edit; this migration backfills the products
-- that already have reviews, from the reviews table only — no
-- invented numbers. Products with no reviews keep rating 0 / count 0.
UPDATE products
SET rating = COALESCE((SELECT AVG(rating) FROM reviews WHERE reviews.product_id = products.id), 0),
    reviews_count = (SELECT COUNT(*) FROM reviews WHERE reviews.product_id = products.id)
WHERE EXISTS (SELECT 1 FROM reviews WHERE reviews.product_id = products.id);
