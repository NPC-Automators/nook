-- 025_unpublish_loop2_demo_products: unpublish the three Loop 2 demo
-- products (Loop 13 P3).
--
-- "Loop2 Demo Ceramic Mug", "Loop2 Demo Cotton T-Shirt" and "Loop2
-- Demo Running Shoes" were Loop 2 test products that were never
-- removed, and they render on the home Today's Deals rail with green
-- "LOOP2 DEMO PRODUCT" placeholder art. They are UNPUBLISHED only
-- (status -> 'draft'): never hard- or soft-deleted, because two of
-- them have real orders referencing them (the mug sold 2, the shoes
-- sold 3) and the seller product-delete guard exists for exactly that
-- reason. A draft product is never served by any public query
-- (`PUBLIC_PRODUCT` in routes/products.rs requires
-- `deleted = 0 AND status = 'active'`), so the rail, search and store
-- page stop showing them, while the referencing orders keep rendering
-- (order_items points at the product row, which stays intact).
--
-- Scoped by exact product id (verified in the live DB before writing):
-- only these three rows move, and only while they are still active.
-- The other four Loop 2 rows are already drafts (deleted = 1) and are
-- untouched — this UPDATE cannot match them.
UPDATE products SET status = 'draft'
WHERE id IN (
    '5fc492bb-982e-45b5-bd21-2cda89b61609', -- Loop2 Demo Ceramic Mug (sold 2)
    'e4d4eef7-92b8-4cfd-8cb8-5f5e839c55b3', -- Loop2 Demo Cotton T-Shirt (sold 0)
    '7f5596e8-489b-46fc-83cf-996976808542'  -- Loop2 Demo Running Shoes (sold 3)
) AND status = 'active' AND deleted = 0;
