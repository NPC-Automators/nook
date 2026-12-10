-- 033_order_buyer_note: real checkout gift/order note (Loop 44, E7 P3).
--
-- The checkout page has a "Gift message / order note" field, but
-- it was device-only: CheckoutBody had no note field, so any
-- client sending one had it silently dropped by serde and the
-- order detail carried nothing. This column is the persisted
-- home for that note: written at checkout (same value on every
-- per-store order of the checkout), served on the buyer order
-- list/detail and the seller order row/detail. NULL = no note
-- (all pre-existing orders). The 300-char cap mirrors the
-- frontend textarea maxlength and the handler validation
-- (clean_buyer_note) as a DB-level backstop.
ALTER TABLE orders ADD COLUMN buyer_note TEXT
    CHECK (buyer_note IS NULL OR length(buyer_note) <= 300);
