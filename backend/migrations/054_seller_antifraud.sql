-- 054 seller anti-fraud (2026-12-18, full-scan P1 #3/#12/#14/#15):
--
-- * product_price_history: append-only price/original change log.
--   A "was" price deeper than 2x the selling price is only honoured
--   when the product actually sold at that level before (a history
--   row at that price at least 7 days old — see routes/seller.rs),
--   so a seller cannot declare a fake 10x original and instantly
--   qualify for SuperDeals (discount >= 25% in the catalogue view).
--   Existing products are seeded from their current row with
--   recorded_at = products.created_at and price = MAX(price,
--   original), grandfathering the was-price claim already live
--   (e.g. the AZ store product): a long-lived listing keeps its
--   current claim and stays editable; nothing already published
--   is repriced or unpublished here. New claims after this
--   migration must earn their history.
--
-- * Lookup indexes for the duplicate-identity guard (same rep_id /
--   tax_number / payout account / store phone on two stores).
--   Deliberately NON-unique: live data may already contain
--   duplicates (that is the bug being closed), and a UNIQUE index
--   would fail this migration on that data and block startup.
--   Enforcement is code-level, inside BEGIN IMMEDIATE transactions
--   in routes/seller.rs (register + PATCH /store). Same reason
--   there is no UNIQUE(owner_user_id) on stores here: parallel
--   upgrade may already have created a second store for one owner
--   on live; the register path now rechecks owner+slug under the
--   write lock instead. Add the unique indexes only after a live
--   dedupe audit proves the data clean.
--
-- All statements are IF NOT EXISTS / INSERT OR IGNORE: safe on a
-- fresh DB, on the live DB, and on re-run.

CREATE TABLE IF NOT EXISTS product_price_history (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    price INTEGER NOT NULL,
    original INTEGER NOT NULL,
    -- Listing status when the price was set: only a price carried
    -- while ACTIVE (actually offered to buyers) can sustain a
    -- later was-price claim; aging a draft at a high price cannot.
    status TEXT NOT NULL DEFAULT 'draft',
    recorded_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_price_history_product
    ON product_price_history(product_id, recorded_at);

INSERT OR IGNORE INTO product_price_history (id, product_id, price, original, status, recorded_at)
SELECT 'seed-' || id, id, MAX(price, original), original, status, created_at FROM products;

CREATE INDEX IF NOT EXISTS idx_stores_rep_id ON stores(rep_id);
CREATE INDEX IF NOT EXISTS idx_stores_tax_number ON stores(tax_number);
CREATE INDEX IF NOT EXISTS idx_stores_payout_account ON stores(payout_account);
CREATE INDEX IF NOT EXISTS idx_stores_phone ON stores(phone);
