-- Loop 4 council (S4-BE-2, E4): cover the ORDER BY / scans behind the
-- buyer orders + disputes lists, which painted ~2.6s quiet under load.
-- EXPLAIN QUERY PLAN before this migration:
--   orders list page query: SEARCH ... USING INDEX idx_orders_user_deleted
--     + USE TEMP B-TREE FOR ORDER BY
--   disputes COUNT + page query: SCAN disputes + USE TEMP B-TREE FOR
--     ORDER BY (no user_id index existed on disputes at all)
-- Both indexes are pure read-path additions; no semantics change.

-- Buyer orders list: WHERE user_id = ? AND deleted = ? ORDER BY
-- placed_at DESC, order_number DESC.
CREATE INDEX IF NOT EXISTS idx_orders_user_deleted_placed
    ON orders(user_id, deleted, placed_at DESC, order_number DESC);

-- Buyer disputes list: WHERE user_id = ? ORDER BY created_at DESC,
-- rowid DESC (COUNT(*) uses the same leading column). `rowid` cannot
-- be an index column (SQLite: "no such column: rowid"), so the index
-- covers (user_id, created_at DESC); the remaining tiebreak sort
-- ("TEMP B-TREE FOR RIGHT PART OF ORDER BY") only orders rows that
-- share one created_at value — no full scan, no full sort.
CREATE INDEX IF NOT EXISTS idx_disputes_user_created
    ON disputes(user_id, created_at DESC);
