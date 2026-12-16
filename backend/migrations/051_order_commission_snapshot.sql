-- 051 order commission snapshot (2026-12-16, final-gap P1 #4):
-- prospective seller commission. Until now the fee was derived at
-- read time from seller_commission_rules (045, UNIQUE(scope,
-- scope_id), no history) + the global seller_commission_percent,
-- so a rate edit repriced already-completed, unsettled orders on
-- both the seller and admin finance views.
--
-- * seller_commission_bp: effective blended rate (basis points)
--   frozen when the order transitions to `completed` (buyer
--   confirm-receipt, seller status patch, or admin status patch):
--   seller rule > per-item category rule > global, blended over
--   order items and rounded up so the snapshot fee below is never
--   undercut by the refund-scaling cap in the finance formula.
-- * seller_commission_fee_taka: canonical fee at that same moment
--   (rule precedence on the refund-reversed remaining goods total,
--   shipping excluded). Stamped once, only while NULL, in the same
--   transaction as the status flip; never overwritten.
--
-- Finance reads (seller compute_finances both variants, admin
-- commission_expr/settlements) use the snapshot when present:
-- MIN(snapshot_fee, remaining * snapshot_bp / 10000), so a rate
-- edit after completion cannot reprice the order, while a refund
-- after completion still reverses the fee proportionally at the
-- frozen rate. With no post-completion refund the fee is exactly
-- the snapshot fee.
--
-- NO BACKFILL (deliberate): orders already completed before this
-- migration keep NULL and stay on the computed canonical fee
-- (legacy). Backfilling them at migration time would freeze
-- today's rate onto history that was earned under unknown past
-- rates and silently change unsettled balances at deploy; the
-- legacy rows remain disclosed as computed, and admin rule edits
-- still require a reason while such legacy credit orders exist.
-- Every order completing after this migration is prospective.
--
-- SQLite has no ADD COLUMN IF NOT EXISTS; migrations run once,
-- tracked in _sqlx_migrations, so plain ADD COLUMN is safe (same
-- pattern as 004/049/050).
ALTER TABLE orders ADD COLUMN seller_commission_bp INTEGER
    CHECK (seller_commission_bp IS NULL
           OR seller_commission_bp BETWEEN 0 AND 5000);
ALTER TABLE orders ADD COLUMN seller_commission_fee_taka INTEGER
    CHECK (seller_commission_fee_taka IS NULL
           OR seller_commission_fee_taka >= 0);
