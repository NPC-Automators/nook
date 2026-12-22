-- 062_buyer_seller_chat: Fiverr-model buyer-seller chat MVP (2026-12-22).
-- One thread per buyer-store pair. Blocked messages keep seq NULL:
-- invisible to recipient, visible to sender + admin (evidence, no gap).
CREATE TABLE IF NOT EXISTS chat_threads (
    id TEXT PRIMARY KEY,
    buyer_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','restricted','closed')),
    last_seq INTEGER NOT NULL DEFAULT 0,
    last_message_preview TEXT,
    last_message_at TEXT,
    buyer_last_read_seq INTEGER NOT NULL DEFAULT 0,
    seller_last_read_seq INTEGER NOT NULL DEFAULT 0,
    buyer_unread INTEGER NOT NULL DEFAULT 0,
    seller_unread INTEGER NOT NULL DEFAULT 0,
    first_buyer_msg_at TEXT,
    first_seller_reply_at TEXT,
    buyer_blocked INTEGER NOT NULL DEFAULT 0,
    seller_blocked INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(buyer_user_id, store_id)
);
CREATE INDEX IF NOT EXISTS idx_chat_threads_buyer ON chat_threads(buyer_user_id, last_message_at);
CREATE INDEX IF NOT EXISTS idx_chat_threads_store ON chat_threads(store_id, last_message_at);

CREATE TABLE IF NOT EXISTS chat_messages (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    seq INTEGER,
    sender_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    sender_role TEXT NOT NULL CHECK (sender_role IN ('buyer','seller','system')),
    kind TEXT NOT NULL DEFAULT 'text' CHECK (kind IN ('text','context_product','context_order','system')),
    body TEXT NOT NULL DEFAULT '',
    context_product_id TEXT,
    context_order_id TEXT,
    client_msg_id TEXT,
    moderation_state TEXT NOT NULL DEFAULT 'delivered' CHECK (moderation_state IN ('delivered','blocked','held','nudged')),
    moderation_score INTEGER NOT NULL DEFAULT 0,
    moderation_rules_json TEXT,
    pair_state_at_send TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_chat_msg_client ON chat_messages(sender_user_id, client_msg_id) WHERE client_msg_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_chat_msg_thread_seq ON chat_messages(thread_id, seq);
CREATE INDEX IF NOT EXISTS idx_chat_msg_sender_time ON chat_messages(sender_user_id, created_at);

CREATE TABLE IF NOT EXISTS chat_moderation_events (
    id TEXT PRIMARY KEY,
    message_id TEXT REFERENCES chat_messages(id) ON DELETE SET NULL,
    user_id TEXT NOT NULL,
    rule TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'contact',
    severity INTEGER NOT NULL DEFAULT 0,
    evidence_json TEXT,
    action TEXT NOT NULL DEFAULT 'block',
    rule_version TEXT NOT NULL DEFAULT 'v1',
    shadow INTEGER NOT NULL DEFAULT 0,
    reviewer_id TEXT,
    decision TEXT,
    overturned_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_mod_user ON chat_moderation_events(user_id, created_at);
CREATE INDEX IF NOT EXISTS idx_chat_mod_queue ON chat_moderation_events(decision, created_at);

CREATE TABLE IF NOT EXISTS chat_strikes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    category TEXT NOT NULL,
    issued_at TEXT NOT NULL DEFAULT (datetime('now')),
    expires_at TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','overturned','expired')),
    source_event_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_strikes_user ON chat_strikes(user_id, status, expires_at);

CREATE TABLE IF NOT EXISTS chat_restrictions (
    user_id TEXT PRIMARY KEY,
    restricted_until TEXT,
    suspended INTEGER NOT NULL DEFAULT 0,
    reason TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_reports (
    id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL REFERENCES chat_threads(id) ON DELETE CASCADE,
    reporter_id TEXT NOT NULL,
    reported_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','reviewed','dismissed')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_appeals (
    id TEXT PRIMARY KEY,
    event_id TEXT NOT NULL REFERENCES chat_moderation_events(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','upheld','overturned')),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(event_id, user_id)
);

CREATE TABLE IF NOT EXISTS chat_seller_settings (
    store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
    templates_json TEXT,
    availability TEXT NOT NULL DEFAULT 'open' CHECK (availability IN ('open','away','vacation')),
    offline_reply_en TEXT,
    offline_reply_bn TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_admin_audit (
    id TEXT PRIMARY KEY,
    admin_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS chat_notification_outbox (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'unread_digest',
    sent_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_chat_outbox_pending ON chat_notification_outbox(sent_at, created_at);

-- Post-order delivery-contact reveal audit (order page only, never chat).
CREATE TABLE IF NOT EXISTS order_contact_reveals (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    seller_user_id TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
