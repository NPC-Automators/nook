-- 056: admin broadcast ledger + FK leading indexes (2026-12-18 scan).
--
-- 1. admin_broadcasts: idempotency/resume ledger for
--    POST /admin/notifications/broadcast. One row per broadcast;
--    (actor, idempotency_key) is unique when a key is supplied,
--    content_hash lets a keyless double-submit inside the dedupe
--    window replay instead of re-sending. Notification rows use
--    deterministic ids "<broadcast_id>:<user_id>" with
--    INSERT OR IGNORE, so a crashed/chunked send can resume
--    without duplicating recipients. Title/body are stored here
--    so the audit trail carries the broadcast content, not only
--    a recipient count.
CREATE TABLE IF NOT EXISTS admin_broadcasts (
    id TEXT PRIMARY KEY,
    actor_user_id TEXT NOT NULL,
    idempotency_key TEXT,
    content_hash TEXT NOT NULL,
    audience TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL,
    sent_count INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'sending'
        CHECK (status IN ('sending', 'sent', 'failed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_broadcasts_actor_key
    ON admin_broadcasts(actor_user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_admin_broadcasts_actor_hash
    ON admin_broadcasts(actor_user_id, content_hash, created_at DESC);

-- 2. 043 redo: idx_seller_payout_ledger_store and
--    idx_account_strikes_user already existed (039, narrower
--    definitions), so 043's CREATE INDEX IF NOT EXISTS for the
--    wider (…, created_at DESC) shapes silently no-opped. Fresh
--    names make the intended indexes actually land.
CREATE INDEX IF NOT EXISTS idx056_seller_payout_ledger_store_created
    ON seller_payout_ledger(store_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx056_account_strikes_user_created
    ON account_strikes(user_id, created_at DESC);

-- 3. FK columns with no leading index (scan: 43 FK columns).
--    Indexes only, IF NOT EXISTS, safe/idempotent on live data.
--    affiliates.user_id is already UNIQUE; affiliate_commissions
--    conversion_id only had a PARTIAL unique index, so plain
--    leading indexes are added for it and order_item_id too.
CREATE INDEX IF NOT EXISTS idx056_aff_attributions_link
    ON affiliate_attributions(link_id);
CREATE INDEX IF NOT EXISTS idx056_aff_attributions_click
    ON affiliate_attributions(click_id);
CREATE INDEX IF NOT EXISTS idx056_aff_attributions_first_click
    ON affiliate_attributions(first_click_id);
CREATE INDEX IF NOT EXISTS idx056_aff_attributions_last_click
    ON affiliate_attributions(last_click_id);
CREATE INDEX IF NOT EXISTS idx056_aff_audit_logs_actor
    ON affiliate_audit_logs(actor_user_id);
CREATE INDEX IF NOT EXISTS idx056_aff_commissions_campaign
    ON affiliate_commissions(campaign_id);
CREATE INDEX IF NOT EXISTS idx056_aff_commissions_conversion
    ON affiliate_commissions(conversion_id);
CREATE INDEX IF NOT EXISTS idx056_aff_commissions_order_item
    ON affiliate_commissions(order_item_id);
CREATE INDEX IF NOT EXISTS idx056_aff_conversions_link
    ON affiliate_conversions(link_id);
CREATE INDEX IF NOT EXISTS idx056_aff_conversions_click
    ON affiliate_conversions(click_id);
CREATE INDEX IF NOT EXISTS idx056_aff_conversions_attribution
    ON affiliate_conversions(attribution_id);
CREATE INDEX IF NOT EXISTS idx056_aff_conversions_buyer
    ON affiliate_conversions(buyer_user_id);
CREATE INDEX IF NOT EXISTS idx056_aff_events_link
    ON affiliate_events(link_id);
CREATE INDEX IF NOT EXISTS idx056_aff_events_click
    ON affiliate_events(click_id);
CREATE INDEX IF NOT EXISTS idx056_aff_events_user
    ON affiliate_events(user_id);
CREATE INDEX IF NOT EXISTS idx056_aff_events_product
    ON affiliate_events(product_id);
CREATE INDEX IF NOT EXISTS idx056_aff_referrals_referred
    ON affiliate_referrals(referred_affiliate_id);
CREATE INDEX IF NOT EXISTS idx056_aff_withdrawals_payment_method
    ON affiliate_withdrawals(payment_method_id);
CREATE INDEX IF NOT EXISTS idx056_affiliates_referred_by
    ON affiliates(referred_by_affiliate_id);
CREATE INDEX IF NOT EXISTS idx056_carts_product
    ON carts(product_id);
CREATE INDEX IF NOT EXISTS idx056_carts_variant
    ON carts(variant_id);
CREATE INDEX IF NOT EXISTS idx056_coin_exchanges_coupon
    ON coin_exchanges(coupon_id);
CREATE INDEX IF NOT EXISTS idx056_coins_ledger_order
    ON coins_ledger(order_id);
CREATE INDEX IF NOT EXISTS idx056_coupon_wallet_coupon
    ON coupon_wallet(coupon_id);
CREATE INDEX IF NOT EXISTS idx056_coupons_redemptions_order
    ON coupons_redemptions(order_id);
CREATE INDEX IF NOT EXISTS idx056_notifications_order
    ON notifications(order_id);
CREATE INDEX IF NOT EXISTS idx056_order_coupons_coupon
    ON order_coupons(coupon_id);
CREATE INDEX IF NOT EXISTS idx056_order_items_product
    ON order_items(product_id);
CREATE INDEX IF NOT EXISTS idx056_order_items_variant
    ON order_items(variant_id);
CREATE INDEX IF NOT EXISTS idx056_review_helpful_review
    ON review_helpful(review_id);
CREATE INDEX IF NOT EXISTS idx056_reviews_user
    ON reviews(user_id);
CREATE INDEX IF NOT EXISTS idx056_seller_drafts_user
    ON seller_drafts(user_id);
CREATE INDEX IF NOT EXISTS idx056_seller_kyc_reviewed_by
    ON seller_kyc(reviewed_by);
CREATE INDEX IF NOT EXISTS idx056_seller_withdrawals_user
    ON seller_withdrawals(user_id);
CREATE INDEX IF NOT EXISTS idx056_wishlists_product
    ON wishlists(product_id);

-- 4. Hot admin/feed orderings that previously sorted whole tables:
--    notification feed per user, audit-log list, broadcast
--    audience / last-admin role scans.
CREATE INDEX IF NOT EXISTS idx056_notifications_user_created
    ON notifications(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx056_admin_audit_log_created
    ON admin_audit_log(created_at DESC);
CREATE INDEX IF NOT EXISTS idx056_admin_audit_log_action_created
    ON admin_audit_log(action, created_at DESC);
CREATE INDEX IF NOT EXISTS idx056_users_role_suspended
    ON users(role, suspended_at);

ANALYZE;
