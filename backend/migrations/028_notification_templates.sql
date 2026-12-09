-- 028_notification_templates: i18n for the notifications feed
-- (Loop 2, S-BE-2 — E4 P3).
--
-- Notification title/body were rendered into English at creation time
-- and stored verbatim, so a Bangla UI still showed English
-- notifications. New rows store the template key + JSON params
-- alongside the English fallback text; the list endpoint renders the
-- key in the requested language at read time. Old rows (template_key
-- NULL) keep rendering their stored title/body verbatim.
ALTER TABLE notifications ADD COLUMN template_key TEXT;
ALTER TABLE notifications ADD COLUMN params TEXT NOT NULL DEFAULT '{}';
