-- 049 affiliate webhook delivery (2026-12-16): real delivery state
-- for the queue created in 048. status already exists
-- ('queued' default); delivery adds 'sending' (claimed),
-- 'delivered' and 'failed' (retries exhausted / permanent error).
-- No secret or payload change: the secret stays server-side and is
-- only ever returned once, at webhook creation.
ALTER TABLE affiliate_webhook_deliveries ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE affiliate_webhook_deliveries ADD COLUMN last_error TEXT;
ALTER TABLE affiliate_webhook_deliveries ADD COLUMN next_retry_at TEXT;
ALTER TABLE affiliate_webhook_deliveries ADD COLUMN delivered_at TEXT;
ALTER TABLE affiliate_webhook_deliveries ADD COLUMN response_status INTEGER;
CREATE INDEX IF NOT EXISTS idx_aff_webhook_deliveries_due
    ON affiliate_webhook_deliveries(status, next_retry_at);
CREATE INDEX IF NOT EXISTS idx_aff_webhook_deliveries_webhook
    ON affiliate_webhook_deliveries(webhook_id, created_at);
