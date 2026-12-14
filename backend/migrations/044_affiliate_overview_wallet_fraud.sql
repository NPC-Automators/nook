-- 044 (2026-12-14): affiliate admin overview/wallet/fraud +
-- dashboard orders/analytics/campaign-join/store-category links/
-- leaderboard. Additive only, nothing removed. Campaign bonus
-- stays NULL/undecided (Demo) until CEO/Mahin set a real value;
-- a joined active campaign with a decided bonus adds that bonus
-- percent of the commission base on top of the base commission.

-- Category commission rules: widen the scope CHECK.
CREATE TABLE affiliate_commission_rules_new (
    id TEXT PRIMARY KEY,
    scope TEXT NOT NULL CHECK (scope IN ('global', 'seller', 'product', 'category')),
    scope_id TEXT,
    rate_percent REAL CHECK (rate_percent IS NULL
        OR (rate_percent >= 0 AND rate_percent <= 100)),
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'inactive')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO affiliate_commission_rules_new
    (id, scope, scope_id, rate_percent, status, created_at, updated_at)
SELECT id, scope, scope_id, rate_percent, status, created_at, updated_at
FROM affiliate_commission_rules;
DROP TABLE affiliate_commission_rules;
ALTER TABLE affiliate_commission_rules_new RENAME TO affiliate_commission_rules;
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_rules_global
    ON affiliate_commission_rules(scope) WHERE scope = 'global';
CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_rules_scoped
    ON affiliate_commission_rules(scope, scope_id) WHERE scope != 'global';

-- Store / category affiliate links (product links unchanged).
ALTER TABLE affiliate_links ADD COLUMN store_id TEXT REFERENCES stores(id) ON DELETE SET NULL;
ALTER TABLE affiliate_links ADD COLUMN category_id TEXT REFERENCES categories(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_affiliate_links_store ON affiliate_links(store_id);
CREATE INDEX IF NOT EXISTS idx_affiliate_links_category ON affiliate_links(category_id);

-- Campaign participation (join is explicit; bonus only counts
-- for joined affiliates while the campaign is active).
CREATE TABLE IF NOT EXISTS affiliate_campaign_participants (
    id TEXT PRIMARY KEY,
    campaign_id TEXT NOT NULL REFERENCES affiliate_campaigns(id) ON DELETE CASCADE,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'joined' CHECK (status IN ('joined', 'left')),
    joined_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (campaign_id, affiliate_id)
);
CREATE INDEX IF NOT EXISTS idx_affiliate_campaign_participants_affiliate
    ON affiliate_campaign_participants(affiliate_id, status);

-- Campaign bonus snapshot on the commission row it boosted.
ALTER TABLE affiliate_commissions ADD COLUMN campaign_id TEXT REFERENCES affiliate_campaigns(id) ON DELETE SET NULL;
ALTER TABLE affiliate_commissions ADD COLUMN bonus_percent REAL;
ALTER TABLE affiliate_commissions ADD COLUMN bonus_amount_taka INTEGER NOT NULL DEFAULT 0;
