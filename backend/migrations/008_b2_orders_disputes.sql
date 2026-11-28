-- 008_b2_orders_disputes: slice B2 — orders, disputes, protection, shipping, tracking.
--
-- * orders.tracking_number / orders.carrier: set by the seller when
--   marking an order shipped (was previously only a free-text note in
--   order_status_history). Buyer reads them on their own order.
-- * orders.ship_by: deadline by which the seller must ship (placed_at +
--   3 days, set at checkout). An order still placed/confirmed past
--   ship_by is auto-cancelled by the sweep in routes::orders
--   (check-on-read + POST /api/v1/orders/maintenance/sweep). NULL on
--   legacy rows = no deadline, never auto-cancelled. A shipped (or
--   later) order is never auto-cancelled.
-- * orders.deleted / orders.deleted_at: buyer soft-delete. Deleted
--   orders are hidden from the buyer's list/detail (404) and shown
--   only under ?deleted=true. Deleting never cancels, never restores
--   stock, never refunds coins — it only hides the order from the
--   buyer's own view. The seller still sees the order (fulfilment
--   record); deletion is a buyer-side view flag, not an erasure.
-- * disputes.response_due_at: 5-day seller-response clock, set at
--   creation (created_at + 5 days). Past the deadline with no seller
--   response the dispute is auto-escalated (status 'escalated',
--   escalated_at set) on read / by the maintenance sweep. Escalation
--   moves the dispute to the mediation queue; it moves NO money.
-- * disputes.counter_offer_*: seller-proposed refund amount
--   (counter_offer_amount, set by the seller; counter_offer_by is
--   always 'seller'; counter_offer_status pending|accepted|rejected).
--   The buyer accepts (resolves as a refund of that amount, same
--   stock/coins handling as a seller refund resolution) or rejects
--   (dispute stays open). No real payment moves — demo only, as with
--   every other refund path in this codebase.
-- * disputes.escalated_at: when the dispute entered mediation
--   (buyer escalate endpoint or the auto-escalation rule).

ALTER TABLE orders ADD COLUMN tracking_number TEXT;
ALTER TABLE orders ADD COLUMN carrier TEXT;
ALTER TABLE orders ADD COLUMN ship_by TEXT;
ALTER TABLE orders ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN deleted_at TEXT;
CREATE INDEX IF NOT EXISTS idx_orders_ship_by ON orders(ship_by);
CREATE INDEX IF NOT EXISTS idx_orders_user_deleted ON orders(user_id, deleted);

ALTER TABLE disputes ADD COLUMN response_due_at TEXT;
ALTER TABLE disputes ADD COLUMN counter_offer_amount INTEGER;
ALTER TABLE disputes ADD COLUMN counter_offer_by TEXT;
ALTER TABLE disputes ADD COLUMN counter_offer_status TEXT;
ALTER TABLE disputes ADD COLUMN escalated_at TEXT;
CREATE INDEX IF NOT EXISTS idx_disputes_response_due ON disputes(response_due_at);
