-- 043: logical-scan index-first batch (2026-12-14).
-- Indexes only: no table rebuilds, safe on live data.
CREATE INDEX IF NOT EXISTS idx_stores_owner_user_id ON stores(owner_user_id);
CREATE INDEX IF NOT EXISTS idx_orders_store_status ON orders(store_id, status);
CREATE INDEX IF NOT EXISTS idx_orders_buyer_created ON orders(user_id, placed_at DESC);
CREATE INDEX IF NOT EXISTS idx_products_store_status ON products(store_id, status);
CREATE INDEX IF NOT EXISTS idx_seller_payout_ledger_store ON seller_payout_ledger(store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_account_strikes_user ON account_strikes(user_id, created_at DESC);
ANALYZE;
