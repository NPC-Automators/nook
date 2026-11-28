-- 002_commerce: carts, addresses, demo payment methods, orders, coins.
-- Money is INTEGER taka (৳). Orders are per-store: one order row per store
-- in a checkout (see `orders.store_id`).

CREATE TABLE IF NOT EXISTS carts (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    variant_id TEXT REFERENCES product_variants(id) ON DELETE CASCADE,
    qty INTEGER NOT NULL DEFAULT 1 CHECK (qty >= 1),
    PRIMARY KEY (user_id, product_id, variant_id)
);
CREATE INDEX IF NOT EXISTS idx_carts_user ON carts(user_id);

CREATE TABLE IF NOT EXISTS addresses (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    label TEXT,
    recipient TEXT NOT NULL,
    phone TEXT,
    address_line TEXT NOT NULL,
    city TEXT NOT NULL,
    is_default INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_addresses_user ON addresses(user_id);

-- DEMO ONLY: masked labels / last4 only. Never store real card or wallet
-- numbers here (the frontend is demo-only too).
CREATE TABLE IF NOT EXISTS payment_methods (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('bkash', 'nagad', 'card', 'cod')),
    label TEXT NOT NULL,
    last4 TEXT,
    is_default INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_payment_methods_user ON payment_methods(user_id);

CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    store_id TEXT REFERENCES stores(id) ON DELETE SET NULL,
    order_number TEXT NOT NULL UNIQUE,
    status TEXT NOT NULL DEFAULT 'placed'
        CHECK (status IN ('placed', 'confirmed', 'shipped', 'delivered', 'completed', 'cancelled')),
    subtotal INTEGER NOT NULL DEFAULT 0,
    discount_total INTEGER NOT NULL DEFAULT 0,
    shipping_fee INTEGER NOT NULL DEFAULT 0,
    coins_used INTEGER NOT NULL DEFAULT 0,
    coins_discount INTEGER NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0 CHECK (total >= 0),
    recipient TEXT,
    phone TEXT,
    address TEXT,
    city TEXT,
    shipping_method TEXT NOT NULL DEFAULT 'standard'
        CHECK (shipping_method IN ('standard', 'express', 'economy')),
    payment_method TEXT,
    placed_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_orders_user ON orders(user_id);
CREATE INDEX IF NOT EXISTS idx_orders_store ON orders(store_id);
CREATE INDEX IF NOT EXISTS idx_orders_number ON orders(order_number);

CREATE TABLE IF NOT EXISTS order_items (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    variant_name TEXT,
    unit_price INTEGER NOT NULL,
    qty INTEGER NOT NULL CHECK (qty >= 1),
    line_total INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS order_status_history (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    note TEXT,
    at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_status_history_order ON order_status_history(order_id);

CREATE TABLE IF NOT EXISTS coupons_redemptions (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    coupon_id TEXT NOT NULL REFERENCES product_coupons(id) ON DELETE CASCADE,
    order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
    redeemed_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_redemptions_user ON coupons_redemptions(user_id);
CREATE INDEX IF NOT EXISTS idx_redemptions_coupon ON coupons_redemptions(coupon_id);

-- Coins: 100 coins = ৳10. Daily check-in grants +20 (frontend rule).
-- `balance_after` is the running balance snapshot for audit.
CREATE TABLE IF NOT EXISTS coins_ledger (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    delta INTEGER NOT NULL,
    reason TEXT NOT NULL
        CHECK (reason IN ('checkin', 'order', 'delivery', 'redeem', 'refund', 'bonus')),
    order_id TEXT REFERENCES orders(id) ON DELETE SET NULL,
    balance_after INTEGER NOT NULL,
    at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_coins_user ON coins_ledger(user_id);
