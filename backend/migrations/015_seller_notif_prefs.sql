-- 015 (Loop 3, W4): seller notification preferences.
--
-- The buyer Settings prefs (GET/PATCH /users/me/notifications, slice B1)
-- only had order_updates / promotions / messages. Seller Center's
-- Settings tab has five toggles — new order, new message, return
-- request, payout completed, weekly summary — and saved them to
-- localStorage only, so they did nothing on any other device and
-- nothing server-side ever read them. These three columns extend the
-- same user-scoped preferences row (one row per user, no separate
-- seller table): return_requests and payout_updates default ON like
-- the buyer toggles; weekly_summary defaults OFF, matching the
-- seller UI's previous local default.
ALTER TABLE notification_preferences ADD COLUMN return_requests INTEGER NOT NULL DEFAULT 1;
ALTER TABLE notification_preferences ADD COLUMN payout_updates INTEGER NOT NULL DEFAULT 1;
ALTER TABLE notification_preferences ADD COLUMN weekly_summary INTEGER NOT NULL DEFAULT 0;
