-- 011_seller_registration_profile: store the seller-registration
-- steps 1–2 fields the frontend collects but the API used to drop
-- (scan S1). All columns are optional: existing stores get NULLs, so
-- this runs cleanly on the seeded DB and on a fresh DB.
--
-- * `stores.country` already exists (migration 010) — it is filled
--   from the registration `country` field here, not re-added.
-- * `seller_type`: 'Individual' | 'Business' (step 1 radio).
-- * `company_name` / `company_address` / `tax_number`: business
--   details (step 1, business sellers only).
-- * `rep_name` / `rep_id`: legal representative name + ID/passport
--   number (step 1, business sellers only).
-- * `brand_auth`: 1 when the seller sells other brands and holds
--   brand authorisation (step 1 checkbox).
-- * `brand_type`: 'Own brand' | 'Other brands' | 'Both' (step 2).
-- * `categories`: JSON array of up to 3 department ids the seller
--   plans to sell in (step 2 category enrollment).

ALTER TABLE stores ADD COLUMN seller_type TEXT;
ALTER TABLE stores ADD COLUMN company_name TEXT;
ALTER TABLE stores ADD COLUMN company_address TEXT;
ALTER TABLE stores ADD COLUMN tax_number TEXT;
ALTER TABLE stores ADD COLUMN rep_name TEXT;
ALTER TABLE stores ADD COLUMN rep_id TEXT;
ALTER TABLE stores ADD COLUMN brand_auth INTEGER NOT NULL DEFAULT 0;
ALTER TABLE stores ADD COLUMN brand_type TEXT;
ALTER TABLE stores ADD COLUMN categories TEXT;
