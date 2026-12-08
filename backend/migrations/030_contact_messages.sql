-- 030_contact_messages: real Contact inbox (2026-12-08).
--
-- Until now the Contact page (public/market-assets/contact.js) had an
-- honest not-sent form because no endpoint or table existed. This
-- table backs POST /api/v1/contact (public, per-IP rate-limited in
-- routes/contact.rs) and the admin list
-- GET /api/v1/admin/contact-messages. Rows start as 'new'; 'read' /
-- 'resolved' are reserved for a future admin triage UI (no update
-- endpoint exists yet, so nothing writes them today).
-- Length caps mirror the handler validation (name 80, email 200,
-- order_number 40, message 2000 chars) as a DB-level backstop.
CREATE TABLE IF NOT EXISTS contact_messages (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
    email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 200),
    topic TEXT NOT NULL CHECK (topic IN
        ('order', 'return', 'payment', 'account', 'selling', 'other')),
    order_number TEXT CHECK (order_number IS NULL OR length(order_number) <= 40),
    message TEXT NOT NULL CHECK (length(message) BETWEEN 20 AND 2000),
    status TEXT NOT NULL DEFAULT 'new'
        CHECK (status IN ('new', 'read', 'resolved')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_contact_messages_status_created
    ON contact_messages(status, created_at DESC);
