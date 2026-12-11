-- Owner order 2026-12-10: Nook carries no adult/sex categories.
-- Removes the rows seeded by 017_frontend_taxonomy.sql. Any product
-- still pointing at one is moved to its parent department first
-- (products.category has no ON DELETE action).
UPDATE products SET category = 'beauty', sub = NULL
 WHERE category IN ('beauty-sex-toys', 'beauty-safer-sex-products',
                    'beauty-bdsm-gear-and-apparel');
UPDATE products SET category = 'women', sub = NULL
 WHERE category = 'women-lingerie-sets';
DELETE FROM categories WHERE id IN (
    'beauty-sex-toys',
    'beauty-safer-sex-products',
    'beauty-bdsm-gear-and-apparel',
    'women-lingerie-sets'
);
