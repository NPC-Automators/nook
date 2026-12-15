-- Affiliate plus (2026-12-15, CEO request): social connect fields on
-- signup, support tickets with replies, and seller-controlled small
-- affiliate coupon discount. Confirmation rate / trending / payout
-- calendar / fraud alerts are computed from existing tables.

ALTER TABLE affiliates ADD COLUMN facebook_page TEXT;
ALTER TABLE affiliates ADD COLUMN instagram TEXT;
ALTER TABLE affiliates ADD COLUMN youtube TEXT;
ALTER TABLE affiliates ADD COLUMN website TEXT;
ALTER TABLE affiliates ADD COLUMN followers INTEGER;

CREATE TABLE IF NOT EXISTS affiliate_support_tickets (
    id TEXT PRIMARY KEY,
    affiliate_id TEXT NOT NULL REFERENCES affiliates(id) ON DELETE CASCADE,
    subject TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open'
        CHECK (status IN ('open', 'answered', 'closed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_aff_tickets_affiliate
    ON affiliate_support_tickets(affiliate_id, created_at);

CREATE TABLE IF NOT EXISTS affiliate_support_messages (
    id TEXT PRIMARY KEY,
    ticket_id TEXT NOT NULL REFERENCES affiliate_support_tickets(id) ON DELETE CASCADE,
    sender TEXT NOT NULL CHECK (sender IN ('affiliate', 'admin')),
    body TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_aff_ticket_msgs
    ON affiliate_support_messages(ticket_id, created_at);

-- Seller-controlled affiliate coupon: the seller of a store decides
-- whether affiliates get a discount coupon for that store and how
-- small it is. Hard cap 5% so buyers do not chase coupons and the
-- seller margin stays protected (CEO concern, 2026-12-15).
-- Default row absence = off. Commission is calculated on the
-- discounted order total by the existing attribution pipeline.
CREATE TABLE IF NOT EXISTS affiliate_coupon_settings (
    store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
    discount_percent INTEGER NOT NULL DEFAULT 0
        CHECK (discount_percent BETWEEN 0 AND 5),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
