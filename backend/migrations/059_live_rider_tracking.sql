-- 059_live_rider_tracking: FROZEN V1 (2026-12-20, Astra rounds 1-3,
-- MEGA-PLAN.md). Custody first, map second. Three tables only:
-- store_riders (same-account membership), deliveries (custody state
-- machine separate from orders.status), delivery_events (append-only
-- ledger, event_seq ordering, idempotency record on primary event).
--
-- Statuses: assigned -> in_custody -> out_for_delivery -> delivered,
-- failed_attempt -> retry (out_for_delivery) / returning -> returned,
-- cancelled. is_current_stop (not a status, no queue_position): at
-- most one current stop per rider across stores (partial unique
-- index). Precise GPS is returned ONLY to that buyer, backend-side.
-- tracking_session_id rotates on every current-stop activation so a
-- delayed sample from an old session can never move the marker.
--
-- OTPs never stored plaintext: handover is random +
-- HMAC digest; buyer OTP is derived from a stored nonce via server
-- HMAC (auth::derive_buyer_otp), shown only to the owning buyer.
-- Money INTEGER taka, ids TEXT, delivery times INTEGER epoch ms.

CREATE TABLE IF NOT EXISTS store_riders (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    invited_email TEXT NOT NULL,
    display_name TEXT NOT NULL,
    phone TEXT,
    vehicle_type TEXT CHECK (vehicle_type IN
        ('motorcycle', 'bicycle', 'car', 'van', 'walking', 'other')),
    vehicle_number TEXT,
    status TEXT NOT NULL DEFAULT 'invited'
        CHECK (status IN ('invited', 'active', 'suspended', 'removed')),
    invited_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL,
    accepted_at_ms INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_riders_store_user
    ON store_riders(store_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_store_riders_store_email
    ON store_riders(store_id, invited_email);
CREATE INDEX IF NOT EXISTS idx_store_riders_user
    ON store_riders(user_id, status);
CREATE INDEX IF NOT EXISTS idx_store_riders_email
    ON store_riders(invited_email, status);

CREATE TABLE IF NOT EXISTS deliveries (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    store_rider_id TEXT NOT NULL REFERENCES store_riders(id),
    rider_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'assigned'
        CHECK (status IN ('assigned', 'in_custody', 'out_for_delivery',
            'delivered', 'failed_attempt', 'returning', 'returned',
            'cancelled')),
    is_current_stop INTEGER NOT NULL DEFAULT 0 CHECK (is_current_stop IN (0, 1)),
    tracking_session_id TEXT,
    tracking_started_at_ms INTEGER,
    tracking_stopped_at_ms INTEGER,
    -- Address snapshot at assignment; no destination pin in V1.
    recipient TEXT,
    phone TEXT,
    address TEXT,
    city TEXT,
    -- COD structured declarations (expected from order snapshot,
    -- never seller input; collected/remitted/received declared by
    -- rider/rider/seller respectively, corrections are new events).
    cod_expected_taka INTEGER NOT NULL DEFAULT 0 CHECK (cod_expected_taka >= 0),
    cod_collected_taka INTEGER CHECK (cod_collected_taka IS NULL OR cod_collected_taka >= 0),
    cod_collected_at_ms INTEGER,
    cod_remitted_taka INTEGER CHECK (cod_remitted_taka IS NULL OR cod_remitted_taka >= 0),
    cod_remitted_at_ms INTEGER,
    cod_remitted_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    cod_received_taka INTEGER CHECK (cod_received_taka IS NULL OR cod_received_taka >= 0),
    cod_received_at_ms INTEGER,
    cod_received_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    cod_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (cod_status IN ('pending', 'collected', 'remitted',
            'received', 'discrepancy', 'not_applicable')),
    -- Seller -> rider handover OTP: 6 digits, 5 min, 5 attempts.
    handover_otp_digest TEXT,
    handover_otp_expires_at_ms INTEGER,
    handover_otp_attempts INTEGER NOT NULL DEFAULT 0,
    -- Buyer OTP (optional verification): nonce + HMAC derivation,
    -- generated at current-stop activation, 30 min, 5 attempts.
    buyer_otp_nonce TEXT,
    buyer_otp_attempts INTEGER NOT NULL DEFAULT 0,
    buyer_otp_expires_at_ms INTEGER,
    buyer_confirmed_at_ms INTEGER,
    delivery_verification TEXT CHECK (delivery_verification IS NULL OR
        delivery_verification IN
        ('buyer_otp', 'buyer_confirmed', 'rider_declared', 'admin_resolved')),
    failure_reason TEXT,
    -- Admin-approved emergency transfer (pending = blocked ops).
    -- Dual-confirm transfer: outgoing rider releases, incoming
    -- accepts; NO OTP, admin never receives a secret. If outgoing
    -- absent, admin records exception reason at initiation.
    transfer_release_confirmed_at_ms INTEGER,
    transfer_release_confirmed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    transfer_admin_exception_reason TEXT,
    transfer_expires_at_ms INTEGER,
    pending_store_rider_id TEXT REFERENCES store_riders(id),
    pending_rider_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    transfer_initiated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    transfer_reason TEXT,
    -- Latest accepted position of the current stop only.
    last_lat REAL CHECK (last_lat IS NULL OR (last_lat >= -90 AND last_lat <= 90)),
    last_lng REAL CHECK (last_lng IS NULL OR (last_lng >= -180 AND last_lng <= 180)),
    last_accuracy_m REAL,
    last_location_captured_at_ms INTEGER,
    last_location_received_at_ms INTEGER,
    last_checkpoint_at_ms INTEGER,
    assigned_at_ms INTEGER NOT NULL,
    picked_up_at_ms INTEGER,
    delivered_at_ms INTEGER,
    failed_at_ms INTEGER,
    returned_at_ms INTEGER,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_order_live
    ON deliveries(order_id)
    WHERE status IN ('assigned', 'in_custody', 'out_for_delivery',
                     'failed_attempt', 'returning');
-- One precise-GPS audience per rider, across all stores.
CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_one_current_stop
    ON deliveries(rider_user_id)
    WHERE is_current_stop = 1 AND rider_user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_deliveries_order ON deliveries(order_id);
CREATE INDEX IF NOT EXISTS idx_deliveries_store_status
    ON deliveries(store_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_rider_status
    ON deliveries(store_rider_id, status);

CREATE TABLE IF NOT EXISTS delivery_events (
    id TEXT PRIMARY KEY,
    delivery_id TEXT NOT NULL REFERENCES deliveries(id) ON DELETE CASCADE,
    event_seq INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    actor_type TEXT NOT NULL DEFAULT 'system'
        CHECK (actor_type IN ('buyer', 'seller', 'rider', 'admin', 'system')),
    from_status TEXT,
    to_status TEXT,
    latitude REAL,
    longitude REAL,
    accuracy_m REAL,
    verification_method TEXT,
    reason TEXT,
    metadata_json TEXT,
    -- Idempotency: stored on the primary event of a state-changing
    -- operation, scoped to actor + operation. Retry with the same
    -- key+payload returns result_json; same key, other payload = 409.
    idempotency_key TEXT,
    idempotency_operation TEXT,
    payload_digest TEXT,
    result_json TEXT,
    event_at_ms INTEGER NOT NULL,
    created_at_ms INTEGER NOT NULL,
    UNIQUE (delivery_id, event_seq)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_delivery_events_idempotency
    ON delivery_events(actor_user_id, idempotency_operation, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_delivery_events_delivery
    ON delivery_events(delivery_id, event_seq);
