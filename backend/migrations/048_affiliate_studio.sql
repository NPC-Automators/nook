-- 048 affiliate studio: storefront, sub-id, bulk, health, creative,
-- dispute, preferences, goals, academy, safety, partner API, admin.
ALTER TABLE affiliate_links ADD COLUMN sub_id TEXT;
ALTER TABLE affiliate_links ADD COLUMN folder TEXT;
ALTER TABLE affiliate_links ADD COLUMN tag TEXT;
ALTER TABLE affiliate_links ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
ALTER TABLE affiliate_links ADD COLUMN price_snapshot INTEGER;
ALTER TABLE affiliate_links ADD COLUMN stock_snapshot INTEGER;
CREATE INDEX IF NOT EXISTS idx_aff_links_sub ON affiliate_links(affiliate_id, sub_id);
CREATE INDEX IF NOT EXISTS idx_aff_links_folder ON affiliate_links(affiliate_id, folder, archived);

CREATE TABLE IF NOT EXISTS affiliate_storefronts (
 affiliate_id TEXT PRIMARY KEY REFERENCES affiliates(id) ON DELETE CASCADE,
 slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL DEFAULT '', bio TEXT NOT NULL DEFAULT '',
 cover_url TEXT, published INTEGER NOT NULL DEFAULT 1,
 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_collections (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 name TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_collection_items (
 collection_id TEXT NOT NULL REFERENCES affiliate_collections(id) ON DELETE CASCADE,
 product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 sort_order INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(collection_id, product_id));
CREATE TABLE IF NOT EXISTS affiliate_saved_products (
 affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 created_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(affiliate_id, product_id));
CREATE TABLE IF NOT EXISTS affiliate_recent_products (
 affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
 viewed_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(affiliate_id, product_id));
CREATE TABLE IF NOT EXISTS affiliate_disputes (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 order_id TEXT, commission_id TEXT, reason TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','answered','closed')),
 admin_reply TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')),
 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_preferences (
 affiliate_id TEXT PRIMARY KEY REFERENCES affiliates(id) ON DELETE CASCADE,
 notify_order INTEGER NOT NULL DEFAULT 1, notify_approved INTEGER NOT NULL DEFAULT 1,
 notify_campaign INTEGER NOT NULL DEFAULT 1, notify_price INTEGER NOT NULL DEFAULT 1,
 notify_stock INTEGER NOT NULL DEFAULT 1, dark_mode INTEGER NOT NULL DEFAULT 0,
 monthly_goal_taka INTEGER, checklist TEXT NOT NULL DEFAULT '{}',
 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_webhooks (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 url TEXT NOT NULL, events TEXT NOT NULL DEFAULT 'order,commission',
 secret TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_webhook_deliveries (
 id TEXT PRIMARY KEY, webhook_id TEXT NOT NULL REFERENCES affiliate_webhooks(id) ON DELETE CASCADE,
 event TEXT NOT NULL, payload TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_login_history (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 device_label TEXT NOT NULL DEFAULT 'Browser', seen_at TEXT NOT NULL DEFAULT (datetime('now')),
 revoked_at TEXT);
CREATE TABLE IF NOT EXISTS affiliate_account_requests (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 kind TEXT NOT NULL CHECK(kind IN ('export','delete')), status TEXT NOT NULL DEFAULT 'pending',
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_eligibility (
 scope TEXT NOT NULL CHECK(scope IN ('product','category')), scope_id TEXT NOT NULL,
 eligible INTEGER NOT NULL DEFAULT 1, note TEXT,
 updated_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY(scope, scope_id));
CREATE TABLE IF NOT EXISTS affiliate_admin_notes (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 admin_user_id TEXT, note TEXT NOT NULL, tag TEXT,
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_commission_adjustments (
 id TEXT PRIMARY KEY, commission_id TEXT NOT NULL, admin_user_id TEXT,
 kind TEXT NOT NULL CHECK(kind IN ('adjust','freeze','unfreeze')),
 amount_taka INTEGER NOT NULL DEFAULT 0, reason TEXT NOT NULL,
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_kyc_requests (
 id TEXT PRIMARY KEY, affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
 document_kind TEXT NOT NULL, note TEXT, status TEXT NOT NULL DEFAULT 'requested',
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_marketing_materials (
 id TEXT PRIMARY KEY, title TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'banner',
 url TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1,
 created_at TEXT NOT NULL DEFAULT (datetime('now')));
CREATE TABLE IF NOT EXISTS affiliate_program_controls (
 id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 1,
 approval_mode TEXT NOT NULL DEFAULT 'manual' CHECK(approval_mode IN ('manual','auto')),
 max_withdrawal_taka INTEGER, terms_text TEXT NOT NULL DEFAULT '',
 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
INSERT OR IGNORE INTO affiliate_program_controls(id) VALUES(1);
CREATE TABLE IF NOT EXISTS affiliate_fraud_cases (
 id TEXT PRIMARY KEY, affiliate_id TEXT REFERENCES affiliates(id) ON DELETE SET NULL,
 signal TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open'
 CHECK(status IN ('open','reviewing','resolved')), assignee TEXT, note TEXT,
 created_at TEXT NOT NULL DEFAULT (datetime('now')),
 updated_at TEXT NOT NULL DEFAULT (datetime('now')));
ALTER TABLE affiliate_campaigns ADD COLUMN budget_taka INTEGER;
ALTER TABLE affiliate_campaigns ADD COLUMN eligibility TEXT NOT NULL DEFAULT 'all';
ALTER TABLE affiliate_campaigns ADD COLUMN paused INTEGER NOT NULL DEFAULT 0;
