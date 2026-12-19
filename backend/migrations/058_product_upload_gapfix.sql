-- 058_product_upload_gapfix (2026-12-20): dynamic category attributes,
-- variation matrix + seller SKU, server-side shipping templates/package
-- fields, warranty, QC status (pending_review/rejected), slug/SEO and
-- phase-3 product fields. See
-- your_files/nook-vs-marketplaces-product-upload-gap-report.md.
--
-- products is rebuilt (SQLite cannot ALTER a CHECK) so status can hold
-- 'pending_review'/'rejected' and the new columns land in one shape.
-- Existing rows copy verbatim; demo products stay 'active'.
-- sqlx-sqlite 0.8 always wraps a migration in a transaction and
-- ignores `-- no-transaction`, and PRAGMA foreign_keys is a no-op
-- inside a transaction, so db::connect_and_migrate runs the
-- migrator on a dedicated connection with foreign_keys OFF
-- (SQLite's documented table-rebuild procedure) and verifies
-- foreign_key_check afterwards. Without that, DROP TABLE products
-- would cascade-delete product_variants/product_images/... rows.
CREATE TABLE products_new (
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
    bundle_qty INTEGER,
    bundle_unit INTEGER,
    bundle_percent INTEGER,
    image_path TEXT,
    video_url TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    deleted INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'draft', 'pending_review', 'rejected')),
    updated_at TEXT,
    moderation_reason TEXT,
    moderated_at TEXT,
    moderated_by TEXT,
    hidden_by_suspension INTEGER NOT NULL DEFAULT 0,
    -- 058 additions
    seller_sku TEXT,
    slug TEXT,
    search_keywords TEXT,
    condition TEXT CHECK (condition IS NULL OR condition IN ('new','used','refurbished','open_box')),
    model_number TEXT,
    origin_country TEXT,
    sale_start TEXT,
    sale_end TEXT,
    warranty_type TEXT NOT NULL DEFAULT 'none'
        CHECK (warranty_type IN ('none','seller','brand','nook')),
    warranty_months INTEGER,
    warranty_policy TEXT,
    package_weight_g INTEGER,
    package_length_cm REAL,
    package_width_cm REAL,
    package_height_cm REAL,
    processing_days INTEGER,
    shipping_template_id TEXT,
    reject_reason TEXT
);
INSERT INTO products_new
    (id, store_id, category, sub, name, description, price, original,
     discount, rating, reviews_count, sold, stock, brand, choice,
     free_shipping, max_per_shopper, bundle_qty, bundle_unit,
     bundle_percent, image_path, video_url, created_at, deleted,
     status, updated_at, moderation_reason, moderated_at, moderated_by,
     hidden_by_suspension)
    SELECT id, store_id, category, sub, name, description, price,
     original, discount, rating, reviews_count, sold, stock, brand,
     choice, free_shipping, max_per_shopper, bundle_qty, bundle_unit,
     bundle_percent, image_path, video_url, created_at, deleted,
     status, updated_at, moderation_reason, moderated_at, moderated_by,
     hidden_by_suspension
    FROM products;
DROP TABLE products;
ALTER TABLE products_new RENAME TO products;
CREATE INDEX idx_products_category_sub ON products(category, sub);
CREATE INDEX idx_products_store ON products(store_id);
CREATE INDEX idx_products_price ON products(price);
CREATE INDEX idx_products_rating ON products(rating);
CREATE INDEX idx_products_sold ON products(sold);
CREATE INDEX idx_products_brand ON products(brand);
CREATE INDEX idx_products_store_lifecycle
    ON products(store_id, deleted, status, created_at);
CREATE INDEX idx_products_store_status ON products(store_id, status);
CREATE UNIQUE INDEX idx_products_slug ON products(slug) WHERE slug IS NOT NULL;
CREATE UNIQUE INDEX idx_products_store_seller_sku
    ON products(store_id, seller_sku)
    WHERE seller_sku IS NOT NULL AND deleted = 0;
CREATE TRIGGER products_touch_updated_at
AFTER UPDATE ON products
WHEN NEW.updated_at IS OLD.updated_at
BEGIN
    UPDATE products SET updated_at = datetime('now') WHERE id = NEW.id;
END;

-- Variation matrix columns (legacy name/price_delta/stock keep working).
ALTER TABLE product_variants ADD COLUMN sku TEXT;
ALTER TABLE product_variants ADD COLUMN image_path TEXT;
ALTER TABLE product_variants ADD COLUMN options_json TEXT;
ALTER TABLE product_variants ADD COLUMN weight_g INTEGER;
CREATE UNIQUE INDEX idx_product_variants_product_sku
    ON product_variants(product_id, sku) WHERE sku IS NOT NULL;

-- Dynamic category attributes. category_id is a department OR
-- subcategory id (text, no FK: admin may define attributes for a
-- category before/without a taxonomy row, and seeds below only land
-- where the category exists).
CREATE TABLE category_attributes (
    id TEXT PRIMARY KEY,
    category_id TEXT NOT NULL,
    code TEXT NOT NULL,
    label_en TEXT NOT NULL,
    label_bn TEXT,
    input_type TEXT NOT NULL DEFAULT 'text'
        CHECK (input_type IN ('text','number','select','multiselect','boolean')),
    required INTEGER NOT NULL DEFAULT 0,
    filterable INTEGER NOT NULL DEFAULT 0,
    searchable INTEGER NOT NULL DEFAULT 0,
    unit TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT,
    UNIQUE(category_id, code)
);
CREATE INDEX idx_category_attributes_category
    ON category_attributes(category_id, sort_order);
CREATE TABLE attribute_options (
    id TEXT PRIMARY KEY,
    attribute_id TEXT NOT NULL REFERENCES category_attributes(id) ON DELETE CASCADE,
    value_en TEXT NOT NULL,
    value_bn TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    UNIQUE(attribute_id, value_en)
);
CREATE INDEX idx_attribute_options_attribute
    ON attribute_options(attribute_id, sort_order);
CREATE TABLE product_attribute_values (
    product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    attribute_id TEXT NOT NULL REFERENCES category_attributes(id) ON DELETE CASCADE,
    value_text TEXT NOT NULL,
    PRIMARY KEY (product_id, attribute_id)
);
CREATE INDEX idx_product_attribute_values_attr
    ON product_attribute_values(attribute_id, value_text);

-- Server-side shipping templates (seller-owned, bound per product).
CREATE TABLE shipping_templates (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    base_fee INTEGER NOT NULL DEFAULT 0 CHECK (base_fee >= 0),
    per_kg_fee INTEGER NOT NULL DEFAULT 0 CHECK (per_kg_fee >= 0),
    free_over INTEGER CHECK (free_over IS NULL OR free_over >= 0),
    eta_days_min INTEGER,
    eta_days_max INTEGER,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT
);
CREATE INDEX idx_shipping_templates_store ON shipping_templates(store_id);

-- QC defaults: publish goes to pending_review until an admin
-- approves; qc_auto_approve=1 (or qc_required=0) restores the old
-- publish-straight-to-active flow. Existing/demo products untouched.
INSERT OR IGNORE INTO platform_settings (key, value) VALUES
    ('qc_required', '1'),
    ('qc_auto_approve', '0');

-- Seeded attributes for top departments (only where the category row exists).
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-women-size', 'women', 'size', 'Size', 'সাইজ', 'select', 1, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'women');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-0', 'attr-women-size', 'XS', 'XS', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-1', 'attr-women-size', 'S', 'S', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-2', 'attr-women-size', 'M', 'M', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-3', 'attr-women-size', 'L', 'L', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-4', 'attr-women-size', 'XL', 'XL', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-5', 'attr-women-size', 'XXL', 'XXL', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-6', 'attr-women-size', '3XL', '3XL', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-size-7', 'attr-women-size', 'Free Size', 'Free Size', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-women-color', 'women', 'color', 'Color', 'রং', 'multiselect', 1, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'women');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-0', 'attr-women-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-1', 'attr-women-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-2', 'attr-women-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-3', 'attr-women-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-4', 'attr-women-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-5', 'attr-women-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-6', 'attr-women-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-7', 'attr-women-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-8', 'attr-women-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-9', 'attr-women-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-10', 'attr-women-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-color-11', 'attr-women-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-women-fabric', 'women', 'fabric', 'Fabric', 'কাপড়ের ধরন', 'select', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'women');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-0', 'attr-women-fabric', 'Cotton', 'কটন', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-1', 'attr-women-fabric', 'Polyester', 'পলিয়েস্টার', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-2', 'attr-women-fabric', 'Linen', 'লিনেন', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-3', 'attr-women-fabric', 'Silk', 'সিল্ক', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-4', 'attr-women-fabric', 'Wool', 'উল', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-5', 'attr-women-fabric', 'Denim', 'ডেনিম', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-6', 'attr-women-fabric', 'Georgette', 'জর্জেট', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-7', 'attr-women-fabric', 'Chiffon', 'শিফন', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fabric-8', 'attr-women-fabric', 'Blended', 'মিশ্র', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fabric');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-women-gender', 'women', 'gender', 'Gender', 'লিঙ্গ', 'select', 0, 1, 0, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'women');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-gender-0', 'attr-women-gender', 'Men', 'পুরুষ', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-gender-1', 'attr-women-gender', 'Women', 'মহিলা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-gender-2', 'attr-women-gender', 'Boys', 'ছেলে', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-gender-3', 'attr-women-gender', 'Girls', 'মেয়ে', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-gender-4', 'attr-women-gender', 'Unisex', 'সবার জন্য', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-gender');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-women-fit', 'women', 'fit', 'Fit', 'ফিট', 'select', 0, 1, 0, NULL, 4 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'women');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fit-0', 'attr-women-fit', 'Regular', 'রেগুলার', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fit-1', 'attr-women-fit', 'Slim', 'স্লিম', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-women-fit-2', 'attr-women-fit', 'Loose', 'ঢিলা', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-women-fit');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-men-size', 'men', 'size', 'Size', 'সাইজ', 'select', 1, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'men');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-0', 'attr-men-size', 'XS', 'XS', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-1', 'attr-men-size', 'S', 'S', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-2', 'attr-men-size', 'M', 'M', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-3', 'attr-men-size', 'L', 'L', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-4', 'attr-men-size', 'XL', 'XL', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-5', 'attr-men-size', 'XXL', 'XXL', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-6', 'attr-men-size', '3XL', '3XL', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-size-7', 'attr-men-size', 'Free Size', 'Free Size', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-men-color', 'men', 'color', 'Color', 'রং', 'multiselect', 1, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'men');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-0', 'attr-men-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-1', 'attr-men-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-2', 'attr-men-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-3', 'attr-men-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-4', 'attr-men-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-5', 'attr-men-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-6', 'attr-men-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-7', 'attr-men-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-8', 'attr-men-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-9', 'attr-men-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-10', 'attr-men-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-color-11', 'attr-men-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-men-fabric', 'men', 'fabric', 'Fabric', 'কাপড়ের ধরন', 'select', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'men');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-0', 'attr-men-fabric', 'Cotton', 'কটন', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-1', 'attr-men-fabric', 'Polyester', 'পলিয়েস্টার', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-2', 'attr-men-fabric', 'Linen', 'লিনেন', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-3', 'attr-men-fabric', 'Silk', 'সিল্ক', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-4', 'attr-men-fabric', 'Wool', 'উল', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-5', 'attr-men-fabric', 'Denim', 'ডেনিম', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-6', 'attr-men-fabric', 'Georgette', 'জর্জেট', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-7', 'attr-men-fabric', 'Chiffon', 'শিফন', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fabric-8', 'attr-men-fabric', 'Blended', 'মিশ্র', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fabric');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-men-gender', 'men', 'gender', 'Gender', 'লিঙ্গ', 'select', 0, 1, 0, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'men');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-gender-0', 'attr-men-gender', 'Men', 'পুরুষ', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-gender-1', 'attr-men-gender', 'Women', 'মহিলা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-gender-2', 'attr-men-gender', 'Boys', 'ছেলে', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-gender-3', 'attr-men-gender', 'Girls', 'মেয়ে', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-gender-4', 'attr-men-gender', 'Unisex', 'সবার জন্য', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-gender');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-men-fit', 'men', 'fit', 'Fit', 'ফিট', 'select', 0, 1, 0, NULL, 4 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'men');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fit-0', 'attr-men-fit', 'Regular', 'রেগুলার', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fit-1', 'attr-men-fit', 'Slim', 'স্লিম', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-men-fit-2', 'attr-men-fit', 'Loose', 'ঢিলা', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-men-fit');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-girls-size', 'girls', 'size', 'Size', 'সাইজ', 'select', 1, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'girls');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-0', 'attr-girls-size', '0-6M', '0-6M', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-1', 'attr-girls-size', '6-12M', '6-12M', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-2', 'attr-girls-size', '1-2Y', '1-2Y', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-3', 'attr-girls-size', '2-3Y', '2-3Y', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-4', 'attr-girls-size', '3-4Y', '3-4Y', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-5', 'attr-girls-size', '4-5Y', '4-5Y', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-6', 'attr-girls-size', '5-6Y', '5-6Y', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-7', 'attr-girls-size', '6-8Y', '6-8Y', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-8', 'attr-girls-size', '8-10Y', '8-10Y', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-size-9', 'attr-girls-size', '10-12Y', '10-12Y', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-girls-color', 'girls', 'color', 'Color', 'রং', 'multiselect', 1, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'girls');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-0', 'attr-girls-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-1', 'attr-girls-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-2', 'attr-girls-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-3', 'attr-girls-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-4', 'attr-girls-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-5', 'attr-girls-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-6', 'attr-girls-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-7', 'attr-girls-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-8', 'attr-girls-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-9', 'attr-girls-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-10', 'attr-girls-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-color-11', 'attr-girls-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-girls-fabric', 'girls', 'fabric', 'Fabric', 'কাপড়ের ধরন', 'select', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'girls');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-0', 'attr-girls-fabric', 'Cotton', 'কটন', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-1', 'attr-girls-fabric', 'Polyester', 'পলিয়েস্টার', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-2', 'attr-girls-fabric', 'Linen', 'লিনেন', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-3', 'attr-girls-fabric', 'Silk', 'সিল্ক', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-4', 'attr-girls-fabric', 'Wool', 'উল', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-5', 'attr-girls-fabric', 'Denim', 'ডেনিম', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-6', 'attr-girls-fabric', 'Georgette', 'জর্জেট', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-7', 'attr-girls-fabric', 'Chiffon', 'শিফন', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fabric-8', 'attr-girls-fabric', 'Blended', 'মিশ্র', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fabric');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-girls-gender', 'girls', 'gender', 'Gender', 'লিঙ্গ', 'select', 0, 1, 0, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'girls');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-gender-0', 'attr-girls-gender', 'Men', 'পুরুষ', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-gender-1', 'attr-girls-gender', 'Women', 'মহিলা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-gender-2', 'attr-girls-gender', 'Boys', 'ছেলে', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-gender-3', 'attr-girls-gender', 'Girls', 'মেয়ে', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-gender-4', 'attr-girls-gender', 'Unisex', 'সবার জন্য', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-gender');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-girls-fit', 'girls', 'fit', 'Fit', 'ফিট', 'select', 0, 1, 0, NULL, 4 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'girls');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fit-0', 'attr-girls-fit', 'Regular', 'রেগুলার', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fit-1', 'attr-girls-fit', 'Slim', 'স্লিম', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-girls-fit-2', 'attr-girls-fit', 'Loose', 'ঢিলা', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-girls-fit');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-boys-size', 'boys', 'size', 'Size', 'সাইজ', 'select', 1, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'boys');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-0', 'attr-boys-size', '0-6M', '0-6M', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-1', 'attr-boys-size', '6-12M', '6-12M', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-2', 'attr-boys-size', '1-2Y', '1-2Y', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-3', 'attr-boys-size', '2-3Y', '2-3Y', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-4', 'attr-boys-size', '3-4Y', '3-4Y', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-5', 'attr-boys-size', '4-5Y', '4-5Y', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-6', 'attr-boys-size', '5-6Y', '5-6Y', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-7', 'attr-boys-size', '6-8Y', '6-8Y', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-8', 'attr-boys-size', '8-10Y', '8-10Y', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-size-9', 'attr-boys-size', '10-12Y', '10-12Y', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-boys-color', 'boys', 'color', 'Color', 'রং', 'multiselect', 1, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'boys');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-0', 'attr-boys-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-1', 'attr-boys-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-2', 'attr-boys-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-3', 'attr-boys-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-4', 'attr-boys-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-5', 'attr-boys-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-6', 'attr-boys-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-7', 'attr-boys-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-8', 'attr-boys-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-9', 'attr-boys-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-10', 'attr-boys-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-color-11', 'attr-boys-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-boys-fabric', 'boys', 'fabric', 'Fabric', 'কাপড়ের ধরন', 'select', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'boys');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-0', 'attr-boys-fabric', 'Cotton', 'কটন', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-1', 'attr-boys-fabric', 'Polyester', 'পলিয়েস্টার', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-2', 'attr-boys-fabric', 'Linen', 'লিনেন', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-3', 'attr-boys-fabric', 'Silk', 'সিল্ক', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-4', 'attr-boys-fabric', 'Wool', 'উল', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-5', 'attr-boys-fabric', 'Denim', 'ডেনিম', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-6', 'attr-boys-fabric', 'Georgette', 'জর্জেট', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-7', 'attr-boys-fabric', 'Chiffon', 'শিফন', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fabric-8', 'attr-boys-fabric', 'Blended', 'মিশ্র', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fabric');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-boys-gender', 'boys', 'gender', 'Gender', 'লিঙ্গ', 'select', 0, 1, 0, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'boys');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-gender-0', 'attr-boys-gender', 'Men', 'পুরুষ', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-gender-1', 'attr-boys-gender', 'Women', 'মহিলা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-gender-2', 'attr-boys-gender', 'Boys', 'ছেলে', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-gender-3', 'attr-boys-gender', 'Girls', 'মেয়ে', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-gender-4', 'attr-boys-gender', 'Unisex', 'সবার জন্য', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-gender');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-boys-fit', 'boys', 'fit', 'Fit', 'ফিট', 'select', 0, 1, 0, NULL, 4 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'boys');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fit-0', 'attr-boys-fit', 'Regular', 'রেগুলার', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fit-1', 'attr-boys-fit', 'Slim', 'স্লিম', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fit');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-boys-fit-2', 'attr-boys-fit', 'Loose', 'ঢিলা', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-boys-fit');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-footwear-shoe_size', 'footwear', 'shoe_size', 'Shoe Size (EU)', 'জুতার সাইজ (EU)', 'select', 1, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'footwear');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-0', 'attr-footwear-shoe_size', '35', '35', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-1', 'attr-footwear-shoe_size', '36', '36', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-2', 'attr-footwear-shoe_size', '37', '37', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-3', 'attr-footwear-shoe_size', '38', '38', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-4', 'attr-footwear-shoe_size', '39', '39', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-5', 'attr-footwear-shoe_size', '40', '40', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-6', 'attr-footwear-shoe_size', '41', '41', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-7', 'attr-footwear-shoe_size', '42', '42', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-8', 'attr-footwear-shoe_size', '43', '43', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-9', 'attr-footwear-shoe_size', '44', '44', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-10', 'attr-footwear-shoe_size', '45', '45', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-shoe_size-11', 'attr-footwear-shoe_size', '46', '46', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-shoe_size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-footwear-color', 'footwear', 'color', 'Color', 'রং', 'multiselect', 1, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'footwear');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-0', 'attr-footwear-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-1', 'attr-footwear-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-2', 'attr-footwear-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-3', 'attr-footwear-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-4', 'attr-footwear-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-5', 'attr-footwear-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-6', 'attr-footwear-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-7', 'attr-footwear-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-8', 'attr-footwear-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-9', 'attr-footwear-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-10', 'attr-footwear-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-color-11', 'attr-footwear-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-footwear-material', 'footwear', 'material', 'Material', 'উপাদান', 'select', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'footwear');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-material-0', 'attr-footwear-material', 'Leather', 'চামড়া', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-material-1', 'attr-footwear-material', 'Synthetic', 'সিনথেটিক', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-material-2', 'attr-footwear-material', 'Canvas', 'ক্যানভাস', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-material-3', 'attr-footwear-material', 'Mesh', 'মেশ', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-material-4', 'attr-footwear-material', 'Rubber', 'রাবার', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-material');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-footwear-gender', 'footwear', 'gender', 'Gender', 'লিঙ্গ', 'select', 0, 1, 0, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'footwear');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-gender-0', 'attr-footwear-gender', 'Men', 'পুরুষ', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-gender-1', 'attr-footwear-gender', 'Women', 'মহিলা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-gender-2', 'attr-footwear-gender', 'Boys', 'ছেলে', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-gender-3', 'attr-footwear-gender', 'Girls', 'মেয়ে', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-footwear-gender-4', 'attr-footwear-gender', 'Unisex', 'সবার জন্য', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-footwear-gender');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-tech-ram', 'tech', 'ram', 'RAM', 'র‍্যাম', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'tech');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-0', 'attr-tech-ram', '2GB', '2GB', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-1', 'attr-tech-ram', '3GB', '3GB', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-2', 'attr-tech-ram', '4GB', '4GB', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-3', 'attr-tech-ram', '6GB', '6GB', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-4', 'attr-tech-ram', '8GB', '8GB', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-5', 'attr-tech-ram', '12GB', '12GB', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-6', 'attr-tech-ram', '16GB', '16GB', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-ram-7', 'attr-tech-ram', '32GB', '32GB', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-ram');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-tech-storage', 'tech', 'storage', 'Storage', 'স্টোরেজ', 'select', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'tech');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-0', 'attr-tech-storage', '16GB', '16GB', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-1', 'attr-tech-storage', '32GB', '32GB', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-2', 'attr-tech-storage', '64GB', '64GB', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-3', 'attr-tech-storage', '128GB', '128GB', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-4', 'attr-tech-storage', '256GB', '256GB', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-5', 'attr-tech-storage', '512GB', '512GB', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-6', 'attr-tech-storage', '1TB', '1TB', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-storage-7', 'attr-tech-storage', '2TB', '2TB', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-storage');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-tech-screen_size', 'tech', 'screen_size', 'Screen Size', 'স্ক্রিন সাইজ', 'number', 0, 1, 1, 'inch', 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'tech');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-tech-battery_capacity', 'tech', 'battery_capacity', 'Battery Capacity', 'ব্যাটারি ক্ষমতা', 'number', 0, 1, 1, 'mAh', 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'tech');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-tech-connectivity', 'tech', 'connectivity', 'Connectivity', 'সংযোগ', 'multiselect', 0, 1, 1, NULL, 4 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'tech');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-connectivity-0', 'attr-tech-connectivity', 'Wi-Fi', 'Wi-Fi', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-connectivity');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-connectivity-1', 'attr-tech-connectivity', 'Bluetooth', 'Bluetooth', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-connectivity');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-connectivity-2', 'attr-tech-connectivity', 'USB-C', 'USB-C', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-connectivity');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-connectivity-3', 'attr-tech-connectivity', 'HDMI', 'HDMI', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-connectivity');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-tech-connectivity-4', 'attr-tech-connectivity', 'NFC', 'NFC', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-tech-connectivity');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-phones-ram', 'phones', 'ram', 'RAM', 'র‍্যাম', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'phones');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-0', 'attr-phones-ram', '2GB', '2GB', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-1', 'attr-phones-ram', '3GB', '3GB', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-2', 'attr-phones-ram', '4GB', '4GB', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-3', 'attr-phones-ram', '6GB', '6GB', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-4', 'attr-phones-ram', '8GB', '8GB', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-5', 'attr-phones-ram', '12GB', '12GB', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-6', 'attr-phones-ram', '16GB', '16GB', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-ram-7', 'attr-phones-ram', '32GB', '32GB', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-ram');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-phones-storage', 'phones', 'storage', 'Storage', 'স্টোরেজ', 'select', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'phones');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-0', 'attr-phones-storage', '16GB', '16GB', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-1', 'attr-phones-storage', '32GB', '32GB', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-2', 'attr-phones-storage', '64GB', '64GB', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-3', 'attr-phones-storage', '128GB', '128GB', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-4', 'attr-phones-storage', '256GB', '256GB', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-5', 'attr-phones-storage', '512GB', '512GB', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-6', 'attr-phones-storage', '1TB', '1TB', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-storage-7', 'attr-phones-storage', '2TB', '2TB', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-storage');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-phones-screen_size', 'phones', 'screen_size', 'Screen Size', 'স্ক্রিন সাইজ', 'number', 0, 1, 1, 'inch', 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'phones');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-phones-battery_capacity', 'phones', 'battery_capacity', 'Battery Capacity', 'ব্যাটারি ক্ষমতা', 'number', 0, 1, 1, 'mAh', 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'phones');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-phones-network', 'phones', 'network', 'Network', 'নেটওয়ার্ক', 'select', 0, 1, 1, NULL, 4 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'phones');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-network-0', 'attr-phones-network', '2G', '2G', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-network');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-network-1', 'attr-phones-network', '3G', '3G', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-network');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-network-2', 'attr-phones-network', '4G', '4G', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-network');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-network-3', 'attr-phones-network', '5G', '5G', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-network');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-phones-color', 'phones', 'color', 'Color', 'রং', 'multiselect', 0, 1, 1, NULL, 5 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'phones');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-0', 'attr-phones-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-1', 'attr-phones-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-2', 'attr-phones-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-3', 'attr-phones-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-4', 'attr-phones-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-5', 'attr-phones-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-6', 'attr-phones-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-7', 'attr-phones-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-8', 'attr-phones-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-9', 'attr-phones-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-10', 'attr-phones-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-phones-color-11', 'attr-phones-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-phones-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-computers-ram', 'computers', 'ram', 'RAM', 'র‍্যাম', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'computers');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-0', 'attr-computers-ram', '2GB', '2GB', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-1', 'attr-computers-ram', '3GB', '3GB', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-2', 'attr-computers-ram', '4GB', '4GB', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-3', 'attr-computers-ram', '6GB', '6GB', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-4', 'attr-computers-ram', '8GB', '8GB', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-5', 'attr-computers-ram', '12GB', '12GB', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-6', 'attr-computers-ram', '16GB', '16GB', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-ram-7', 'attr-computers-ram', '32GB', '32GB', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-ram');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-computers-storage', 'computers', 'storage', 'Storage', 'স্টোরেজ', 'select', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'computers');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-0', 'attr-computers-storage', '16GB', '16GB', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-1', 'attr-computers-storage', '32GB', '32GB', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-2', 'attr-computers-storage', '64GB', '64GB', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-3', 'attr-computers-storage', '128GB', '128GB', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-4', 'attr-computers-storage', '256GB', '256GB', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-5', 'attr-computers-storage', '512GB', '512GB', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-6', 'attr-computers-storage', '1TB', '1TB', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-computers-storage-7', 'attr-computers-storage', '2TB', '2TB', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-computers-storage');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-computers-processor', 'computers', 'processor', 'Processor', 'প্রসেসর', 'text', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'computers');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-computers-screen_size', 'computers', 'screen_size', 'Screen Size', 'স্ক্রিন সাইজ', 'number', 0, 1, 1, 'inch', 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'computers');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-beauty-skin_type', 'beauty', 'skin_type', 'Skin Type', 'ত্বকের ধরন', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'beauty');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-beauty-skin_type-0', 'attr-beauty-skin_type', 'All', 'সব ধরনের', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-beauty-skin_type');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-beauty-skin_type-1', 'attr-beauty-skin_type', 'Dry', 'শুষ্ক', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-beauty-skin_type');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-beauty-skin_type-2', 'attr-beauty-skin_type', 'Oily', 'তৈলাক্ত', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-beauty-skin_type');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-beauty-skin_type-3', 'attr-beauty-skin_type', 'Combination', 'মিশ্র', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-beauty-skin_type');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-beauty-skin_type-4', 'attr-beauty-skin_type', 'Sensitive', 'সংবেদনশীল', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-beauty-skin_type');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-beauty-volume', 'beauty', 'volume', 'Volume', 'পরিমাণ', 'number', 0, 1, 1, 'ml', 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'beauty');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-beauty-shade', 'beauty', 'shade', 'Shade', 'শেড', 'text', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'beauty');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-beauty-expiry_date', 'beauty', 'expiry_date', 'Expiry Date', 'মেয়াদ শেষের তারিখ', 'text', 0, 0, 0, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'beauty');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-grocery-weight', 'grocery', 'weight', 'Weight', 'ওজন', 'number', 1, 1, 1, 'g', 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'grocery');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-grocery-pack_size', 'grocery', 'pack_size', 'Pack Size', 'প্যাকের আকার', 'text', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'grocery');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-grocery-expiry_date', 'grocery', 'expiry_date', 'Expiry Date', 'মেয়াদ শেষের তারিখ', 'text', 0, 0, 0, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'grocery');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-grocery-organic', 'grocery', 'organic', 'Organic', 'জৈব', 'boolean', 0, 1, 1, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'grocery');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-home-material', 'home', 'material', 'Material', 'উপাদান', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'home');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-0', 'attr-home-material', 'Plastic', 'প্লাস্টিক', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-1', 'attr-home-material', 'Metal', 'ধাতু', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-2', 'attr-home-material', 'Wood', 'কাঠ', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-3', 'attr-home-material', 'Glass', 'কাচ', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-4', 'attr-home-material', 'Ceramic', 'সিরামিক', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-5', 'attr-home-material', 'Leather', 'চামড়া', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-6', 'attr-home-material', 'Fabric', 'কাপড়', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-material-7', 'attr-home-material', 'Steel', 'স্টিল', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-material');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-home-color', 'home', 'color', 'Color', 'রং', 'multiselect', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'home');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-0', 'attr-home-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-1', 'attr-home-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-2', 'attr-home-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-3', 'attr-home-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-4', 'attr-home-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-5', 'attr-home-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-6', 'attr-home-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-7', 'attr-home-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-8', 'attr-home-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-9', 'attr-home-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-10', 'attr-home-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-home-color-11', 'attr-home-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-home-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-home-dimensions', 'home', 'dimensions', 'Dimensions', 'মাত্রা', 'text', 0, 0, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'home');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-appliances-capacity', 'appliances', 'capacity', 'Capacity', 'ক্ষমতা', 'text', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'appliances');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-appliances-power_watt', 'appliances', 'power_watt', 'Power', 'শক্তি', 'number', 0, 1, 1, 'W', 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'appliances');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-appliances-energy_rating', 'appliances', 'energy_rating', 'Energy Rating', 'শক্তি রেটিং', 'select', 0, 1, 0, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'appliances');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-energy_rating-0', 'attr-appliances-energy_rating', '1 Star', '1 Star', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-energy_rating');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-energy_rating-1', 'attr-appliances-energy_rating', '2 Star', '2 Star', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-energy_rating');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-energy_rating-2', 'attr-appliances-energy_rating', '3 Star', '3 Star', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-energy_rating');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-energy_rating-3', 'attr-appliances-energy_rating', '4 Star', '4 Star', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-energy_rating');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-energy_rating-4', 'attr-appliances-energy_rating', '5 Star', '5 Star', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-energy_rating');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-appliances-color', 'appliances', 'color', 'Color', 'রং', 'multiselect', 0, 1, 1, NULL, 3 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'appliances');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-0', 'attr-appliances-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-1', 'attr-appliances-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-2', 'attr-appliances-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-3', 'attr-appliances-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-4', 'attr-appliances-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-5', 'attr-appliances-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-6', 'attr-appliances-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-7', 'attr-appliances-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-8', 'attr-appliances-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-9', 'attr-appliances-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-10', 'attr-appliances-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-appliances-color-11', 'attr-appliances-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-appliances-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-accessories-material', 'accessories', 'material', 'Material', 'উপাদান', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'accessories');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-0', 'attr-accessories-material', 'Plastic', 'প্লাস্টিক', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-1', 'attr-accessories-material', 'Metal', 'ধাতু', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-2', 'attr-accessories-material', 'Wood', 'কাঠ', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-3', 'attr-accessories-material', 'Glass', 'কাচ', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-4', 'attr-accessories-material', 'Ceramic', 'সিরামিক', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-5', 'attr-accessories-material', 'Leather', 'চামড়া', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-6', 'attr-accessories-material', 'Fabric', 'কাপড়', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-material-7', 'attr-accessories-material', 'Steel', 'স্টিল', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-material');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-accessories-color', 'accessories', 'color', 'Color', 'রং', 'multiselect', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'accessories');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-0', 'attr-accessories-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-1', 'attr-accessories-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-2', 'attr-accessories-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-3', 'attr-accessories-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-4', 'attr-accessories-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-5', 'attr-accessories-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-6', 'attr-accessories-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-7', 'attr-accessories-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-8', 'attr-accessories-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-9', 'attr-accessories-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-10', 'attr-accessories-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-color-11', 'attr-accessories-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-accessories-gender', 'accessories', 'gender', 'Gender', 'লিঙ্গ', 'select', 0, 1, 0, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'accessories');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-gender-0', 'attr-accessories-gender', 'Men', 'পুরুষ', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-gender-1', 'attr-accessories-gender', 'Women', 'মহিলা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-gender-2', 'attr-accessories-gender', 'Boys', 'ছেলে', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-gender-3', 'attr-accessories-gender', 'Girls', 'মেয়ে', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-gender');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-accessories-gender-4', 'attr-accessories-gender', 'Unisex', 'সবার জন্য', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-accessories-gender');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-sports-size', 'sports', 'size', 'Size', 'সাইজ', 'select', 0, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'sports');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-0', 'attr-sports-size', 'XS', 'XS', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-1', 'attr-sports-size', 'S', 'S', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-2', 'attr-sports-size', 'M', 'M', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-3', 'attr-sports-size', 'L', 'L', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-4', 'attr-sports-size', 'XL', 'XL', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-5', 'attr-sports-size', 'XXL', 'XXL', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-6', 'attr-sports-size', '3XL', '3XL', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-size-7', 'attr-sports-size', 'Free Size', 'Free Size', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-sports-material', 'sports', 'material', 'Material', 'উপাদান', 'select', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'sports');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-0', 'attr-sports-material', 'Plastic', 'প্লাস্টিক', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-1', 'attr-sports-material', 'Metal', 'ধাতু', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-2', 'attr-sports-material', 'Wood', 'কাঠ', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-3', 'attr-sports-material', 'Glass', 'কাচ', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-4', 'attr-sports-material', 'Ceramic', 'সিরামিক', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-5', 'attr-sports-material', 'Leather', 'চামড়া', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-6', 'attr-sports-material', 'Fabric', 'কাপড়', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-material-7', 'attr-sports-material', 'Steel', 'স্টিল', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-material');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-sports-color', 'sports', 'color', 'Color', 'রং', 'multiselect', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'sports');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-0', 'attr-sports-color', 'Black', 'কালো', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-1', 'attr-sports-color', 'White', 'সাদা', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-2', 'attr-sports-color', 'Red', 'লাল', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-3', 'attr-sports-color', 'Blue', 'নীল', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-4', 'attr-sports-color', 'Green', 'সবুজ', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-5', 'attr-sports-color', 'Yellow', 'হলুদ', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-6', 'attr-sports-color', 'Pink', 'গোলাপি', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-7', 'attr-sports-color', 'Grey', 'ধূসর', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-8', 'attr-sports-color', 'Brown', 'বাদামি', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-9', 'attr-sports-color', 'Navy', 'নেভি', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-10', 'attr-sports-color', 'Maroon', 'মেরুন', 10 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-sports-color-11', 'attr-sports-color', 'Multicolor', 'বহুরঙা', 11 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-sports-color');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-baby-age_range', 'baby', 'age_range', 'Age Range', 'বয়সের সীমা', 'select', 1, 1, 1, NULL, 0 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'baby');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-0', 'attr-baby-age_range', '0-6M', '0-6M', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-1', 'attr-baby-age_range', '6-12M', '6-12M', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-2', 'attr-baby-age_range', '1-2Y', '1-2Y', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-3', 'attr-baby-age_range', '2-3Y', '2-3Y', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-4', 'attr-baby-age_range', '3-4Y', '3-4Y', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-5', 'attr-baby-age_range', '4-5Y', '4-5Y', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-6', 'attr-baby-age_range', '5-6Y', '5-6Y', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-7', 'attr-baby-age_range', '6-8Y', '6-8Y', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-8', 'attr-baby-age_range', '8-10Y', '8-10Y', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-age_range-9', 'attr-baby-age_range', '10-12Y', '10-12Y', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-age_range');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-baby-size', 'baby', 'size', 'Size', 'সাইজ', 'select', 0, 1, 1, NULL, 1 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'baby');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-0', 'attr-baby-size', '0-6M', '0-6M', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-1', 'attr-baby-size', '6-12M', '6-12M', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-2', 'attr-baby-size', '1-2Y', '1-2Y', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-3', 'attr-baby-size', '2-3Y', '2-3Y', 3 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-4', 'attr-baby-size', '3-4Y', '3-4Y', 4 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-5', 'attr-baby-size', '4-5Y', '4-5Y', 5 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-6', 'attr-baby-size', '5-6Y', '5-6Y', 6 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-7', 'attr-baby-size', '6-8Y', '6-8Y', 7 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-8', 'attr-baby-size', '8-10Y', '8-10Y', 8 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-size-9', 'attr-baby-size', '10-12Y', '10-12Y', 9 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-size');
INSERT OR IGNORE INTO category_attributes (id, category_id, code, label_en, label_bn, input_type, required, filterable, searchable, unit, sort_order) SELECT 'attr-baby-material', 'baby', 'material', 'Material', 'উপাদান', 'select', 0, 1, 1, NULL, 2 WHERE EXISTS (SELECT 1 FROM categories WHERE id = 'baby');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-material-0', 'attr-baby-material', 'Cotton', 'কটন', 0 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-material-1', 'attr-baby-material', 'Plastic', 'প্লাস্টিক', 1 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-material');
INSERT OR IGNORE INTO attribute_options (id, attribute_id, value_en, value_bn, sort_order) SELECT 'opt-baby-material-2', 'attr-baby-material', 'Silicone', 'সিলিকন', 2 WHERE EXISTS (SELECT 1 FROM category_attributes WHERE id = 'attr-baby-material');

PRAGMA foreign_key_check;

