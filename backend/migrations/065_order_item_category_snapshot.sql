-- Seller attack-test 2026-12-29: commission category was read from
-- the product's CURRENT category at completion, so a seller could
-- move a sold product into a 0%-rule category before completion and
-- erase the fee. Snapshot the category on the order item at
-- placement; finance/affiliate reads prefer the snapshot.
ALTER TABLE order_items ADD COLUMN category_snapshot TEXT;
