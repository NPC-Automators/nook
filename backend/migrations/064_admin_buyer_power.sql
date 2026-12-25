-- 064_admin_buyer_power (2026-12-25): admin buyer-management powers.
-- Additive only. cod_advance_required: admin flag that this buyer must
-- pay the delivery charge in advance on COD orders (refusal risk).
-- admin_note: private admin-only note on the account (never buyer-facing).
ALTER TABLE users ADD COLUMN cod_advance_required INTEGER NOT NULL DEFAULT 0;
ALTER TABLE users ADD COLUMN admin_note TEXT;
