-- 027_admin_audit_log: append-only record of admin review actions
-- (FX4, full scan 2026-12-06, W02-P2-1).
--
-- A KYC / IPR decision previously recorded only `reviewed_by` /
-- `reviewed_at` on the reviewed row — no before/after values, no
-- actor IP, no listable trail, so a mistaken or malicious approval
-- could not be reconstructed afterwards. Every admin review now
-- appends one row here (written in the same transaction as the
-- decision itself, so the two can never diverge).
--
-- Columns are deliberately plain text (no FKs): the log must survive
-- the deletion of the actor / target rows it describes.
CREATE TABLE IF NOT EXISTS admin_audit_log (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    before_status TEXT,
    after_status TEXT,
    ip_address TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_target
    ON admin_audit_log(target_type, target_id);
CREATE INDEX IF NOT EXISTS idx_admin_audit_log_actor
    ON admin_audit_log(actor_user_id);
