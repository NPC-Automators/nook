-- 043_seller_commission_rules (2026-12-14): CEO Seller Management.
-- Per-seller / per-category commission overrides. Precedence when a
-- commission figure is derived: seller rule > category rule > global
-- platform_settings seller_commission_percent. Rates are basis points
-- (200 = 2%). No rate is seeded: unset means the global rate applies,
-- exactly as before this migration.
CREATE TABLE IF NOT EXISTS seller_commission_rules (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('seller', 'category')),
    scope_id TEXT NOT NULL,
    rate_bp INTEGER NOT NULL CHECK (rate_bp BETWEEN 0 AND 5000),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),
    note TEXT,
    created_by TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (scope, scope_id)
);
CREATE INDEX IF NOT EXISTS idx_seller_commission_rules_scope
    ON seller_commission_rules(scope, scope_id, status);
