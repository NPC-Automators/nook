-- 001_core: identity, catalogue taxonomy, products.
-- Money is INTEGER taka (৳), matching the frontend — NOT cents.
-- All ids are TEXT uuids (except categories, which reuse the frontend's
-- stable string ids, e.g. "women", "footwear").

CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    phone TEXT,
    role TEXT NOT NULL DEFAULT 'buyer' CHECK (role IN ('buyer', 'seller', 'admin')),
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS stores (
    id TEXT PRIMARY KEY,
    owner_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL UNIQUE,
    type TEXT NOT NULL DEFAULT 'marketplace' CHECK (type IN ('direct', 'marketplace')),
    description TEXT,
    phone TEXT,
    address TEXT,
    payout_method TEXT,
    payout_account TEXT,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'active', 'suspended')),
    rating REAL,
    followers INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- Departments are rows with parent_id NULL; subcategories are rows whose
-- parent_id is the department id. `id` reuses the frontend taxonomy ids.
CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT REFERENCES categories(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_categories_parent ON categories(parent_id);

CREATE TABLE IF NOT EXISTS products (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    category TEXT NOT NULL REFERENCES categories(id),
    sub TEXT,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    price INTEGER NOT NULL CHECK (price >= 0),
    original INTEGER NOT NULL CHECK (original >= 0),
    discount INTEGER NOT NULL DEFAULT 0 CHECK (discount BETWEEN 0 AND 100),
    rating REAL NOT NULL DEFAULT 0,
    reviews_count INTEGER NOT NULL DEFAULT 0,
    sold INTEGER NOT NULL DEFAULT 0,
    stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0),
    brand TEXT,
    choice INTEGER NOT NULL DEFAULT 0,
    free_shipping INTEGER NOT NULL DEFAULT 0,
    max_per_shopper INTEGER,
    -- Bundle pricing from the catalogue (buy `bundle_qty` at `bundle_unit`
    -- taka each). NULL bundle fields = no bundle. Effective-price rules
    -- (scan §1): bundle unit price is the price charged, never retail.
    bundle_qty INTEGER,
    bundle_unit INTEGER,
    bundle_percent INTEGER,
    image_path TEXT,
    video_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_products_category_sub ON products(category, sub);
CREATE INDEX IF NOT EXISTS idx_products_store ON products(store_id);

CREATE TABLE IF NOT EXISTS product_variants (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    price_delta INTEGER NOT NULL DEFAULT 0,
    stock INTEGER NOT NULL DEFAULT 0 CHECK (stock >= 0)
);
CREATE INDEX IF NOT EXISTS idx_variants_product ON product_variants(product_id);

CREATE TABLE IF NOT EXISTS product_attributes (
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (product_id, key)
);

CREATE TABLE IF NOT EXISTS product_images (
    id TEXT PRIMARY KEY,
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    position INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_images_product ON product_images(product_id);

-- Coupons. `kind` percent pays `percent`% (off MUST be 0 for percent
-- coupons — scan §1 bug #4: a baked flat `off` on a percent code underpaid);
-- `kind` flat pays `off` taka. `max_discount` caps a percent coupon
-- (NOOK10: 10% capped at ৳500). Scope: product coupons require that
-- product in the cart; store coupons require an item from that store.
CREATE TABLE IF NOT EXISTS product_coupons (
    id TEXT PRIMARY KEY,
    product_id TEXT REFERENCES products(id) ON DELETE CASCADE,
    store_id TEXT REFERENCES stores(id) ON DELETE CASCADE,
    code TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL CHECK (kind IN ('percent', 'flat')),
    percent INTEGER NOT NULL DEFAULT 0,
    off INTEGER NOT NULL DEFAULT 0,
    min_spend INTEGER NOT NULL DEFAULT 0,
    scope TEXT NOT NULL CHECK (scope IN ('product', 'store', 'sitewide')),
    max_discount INTEGER,
    expires_at TEXT,
    active INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_coupons_product ON product_coupons(product_id);
CREATE INDEX IF NOT EXISTS idx_coupons_store ON product_coupons(store_id);
CREATE INDEX IF NOT EXISTS idx_coupons_code ON product_coupons(code);
