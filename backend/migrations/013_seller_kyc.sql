-- 013_seller_kyc: seller verification (KYC) — 2026-11-29.
--
-- One verification record per store (`seller_kyc`) plus one row per
-- uploaded document (`seller_kyc_documents`). Verification is
-- document-image based only: there is NO national-ID-number column and
-- no NID number is accepted anywhere in v1 (a plaintext queryable
-- national-ID column is a breach-scale liability; the NID card photo
-- is the evidence).
--
-- Files live under `backend/uploads/kyc/<store_id>/<uuid>.<ext>`
-- (gitignored via `/uploads`) and are served ONLY through the private
-- `GET /api/v1/seller/kyc/documents/:id/file` endpoint (owner seller
-- or admin); they are never served by `GET /uploads/:file`.
--
-- All tables/columns are nullable-or-defaulted so the migration runs
-- cleanly on a fresh DB and on the seeded DB. Existing stores get NO
-- row from this migration; `GET /kyc` treats a missing row as
-- `pending`. Do NOT mass-approve existing stores here.

CREATE TABLE IF NOT EXISTS seller_kyc (
    store_id TEXT PRIMARY KEY REFERENCES stores(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'under_review', 'approved', 'rejected')),
    rejection_reason TEXT,
    reviewed_by TEXT REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TEXT,
    submitted_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_seller_kyc_status ON seller_kyc(status);

CREATE TABLE IF NOT EXISTS seller_kyc_documents (
    id TEXT PRIMARY KEY,
    store_id TEXT NOT NULL REFERENCES stores(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN
        ('nid_front', 'nid_back', 'owner_photo',
         'verification_video', 'trade_license')),
    file_path TEXT NOT NULL,
    file_name TEXT NOT NULL,
    content_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    is_demo INTEGER NOT NULL DEFAULT 0,
    superseded_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_kyc_docs_store ON seller_kyc_documents(store_id);
CREATE INDEX IF NOT EXISTS idx_kyc_docs_store_kind ON seller_kyc_documents(store_id, kind);
